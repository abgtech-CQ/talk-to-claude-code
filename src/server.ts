import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { ReceiptListener, renameSession, sendUserMessage } from './peer.js'
import { assertWritable, isReadOnly } from './policy.js'
import { listSessions, resolveSession, type LiveSession } from './registry.js'
import {
  asksForInput,
  findDeliveredAt,
  formatQuestions,
  formatTurns,
  readPendingQuestions,
  readTurns,
  type PendingQuestion,
  type Turn,
} from './transcript.js'
import { brief, logCall } from './log.js'

/** Shared across every MCP session this process serves. */
export const receipts = new ReceiptListener()

function text(body: string) {
  return { content: [{ type: 'text' as const, text: body }] }
}

function failure(err: unknown) {
  return { content: [{ type: 'text' as const, text: String(err instanceof Error ? err.message : err) }], isError: true }
}

/**
 * Why a session cannot be messaged, and what to do about it. Sessions older than
 * the cross-session inbox register normally but never bind a socket, so the
 * answer is always a restart — and resuming keeps the conversation.
 */
function sendFix(session: LiveSession): string {
  return (
    `this session runs Claude Code ${session.version ?? '(unknown)'}, which predates the messaging socket; ` +
    `restart it on 2.1.229+ with: cd ${session.cwd} && claude --resume ${session.sessionId}`
  )
}

function describe(session: LiveSession): string {
  const bits = [
    `name: ${session.label}`,
    ...(session.title && session.title !== session.name ? [`registry name: ${session.name}`] : []),
    `id: ${session.sessionId}`,
    `pid: ${session.pid}`,
    `cwd: ${session.cwd}`,
    `status: ${session.status ?? 'unknown'}`,
    `can be messaged: ${session.socketPath ? 'yes' : `no — read-only (${sendFix(session)})`}`,
    'can be read: yes (transcripts do not need a socket)',
    `remote control: ${session.remoteControlled ? session.bridgeSessionId : 'not mirrored'}`,
  ]
  if (session.version) bits.push(`version: ${session.version}`)
  return bits.join('\n  ')
}

/** Re-read a session's registry record so we see fresh status transitions. */
async function refresh(session: LiveSession): Promise<LiveSession> {
  const current = await listSessions()
  return current.find(s => s.sessionId === session.sessionId) ?? session
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Anchor replies on the moment the session actually dequeued our prompt, not
 * on when we sent it — otherwise output from whatever it was already doing gets
 * reported as the answer.
 *
 * A queued message only reaches the transcript when the session picks it up, so
 * this is opportunistic: it resolves at once against an idle session and gives
 * up quickly against a busy one rather than burning the caller's time budget.
 */
async function anchorFor(session: LiveSession, message: string, fallback: string): Promise<string | undefined> {
  for (let i = 0; i < 8; i++) {
    const at = await findDeliveredAt(session.sessionId, message)
    if (at) return at
    await sleep(375)
  }
  return undefined
}

/**
 * Prompts delivered to a busy session, still waiting their turn in its queue.
 *
 * Until the session dequeues one, everything it emits belongs to earlier work.
 * Reporting those turns as the answer is the mis-attribution this guards
 * against: get_reply re-checks this on every poll and only starts reading from
 * the moment our prompt was actually picked up.
 */
const pendingDelivery = new Map<string, { text: string; sentAt: string }>()

/**
 * The last prompt this relay sent to each session, while it may still be running.
 *
 * Voice clients re-send: after a state=working return they call ask again, often
 * reworded (twelve copies of one question in two minutes on 7 Dec), and every
 * copy queues another turn. So any new send is refused while this one is
 * unfinished and younger than RESEND_WINDOW_MS, whatever its wording.
 */
interface SentPrompt {
  sentAt: string
  cursor: string
  /** Still being written to the session; its cursor is not known yet. */
  inFlight: boolean
}
const lastSend = new Map<string, SentPrompt>()

interface SendClaim {
  entry: SentPrompt
  /** Put back what was there before, if this send did not land and nothing newer replaced it. */
  release: () => void
}

/**
 * Claim a session for a new send, or name the unfinished send that blocks it.
 *
 * The claim is taken before anything is awaited, so two overlapping calls
 * cannot both get through. A prior send counts as finished once a check saw the
 * session finish after it (see sendFinished), or when the session reads idle
 * and the send is past its start-up moment, during which a session that has
 * just taken a prompt can still read idle. A prior send older than
 * RESEND_WINDOW_MS never blocks. `force` (an explicit interrupt) skips the
 * check but still takes the claim.
 */
async function claimSend(
  session: LiveSession,
  force: boolean,
): Promise<{ claim: SendClaim; blockedBy?: undefined } | { claim?: undefined; blockedBy: SentPrompt }> {
  const id = session.sessionId
  const prior = lastSend.get(id)
  const blocking = prior && Date.now() - Date.parse(prior.sentAt) < RESEND_WINDOW_MS ? prior : undefined
  if (!force && blocking?.inFlight) return { blockedBy: blocking }

  const entry: SentPrompt = { sentAt: new Date().toISOString(), cursor: '', inFlight: true }
  lastSend.set(id, entry)
  const release = () => {
    if (lastSend.get(id) !== entry) return
    if (prior) lastSend.set(id, prior)
    else lastSend.delete(id)
  }
  if (!force && blocking) {
    let unfinished: boolean
    try {
      unfinished =
        Date.now() - Date.parse(blocking.sentAt) < STARTUP_GRACE_MS || (await refresh(session)).status !== 'idle'
    } catch (err) {
      release()
      throw err
    }
    if (unfinished) {
      release()
      return { blockedBy: blocking }
    }
  }
  return { claim: { entry, release } }
}

/**
 * A check that started at `from` saw the session finish: the relay's send from
 * before that point is done, so it stops blocking. A newer send keeps its claim.
 */
function sendFinished(sessionId: string, from: string): void {
  const prior = lastSend.get(sessionId)
  if (prior && !prior.inFlight && (prior.cursor || prior.sentAt) <= from) lastSend.delete(sessionId)
}

/** What a refused send returns: say it is still working, and point at get_reply. */
function refusal(tool: string, label: string, prior: SentPrompt, startedAt: number): ReturnType<typeof text> {
  const waited = Math.max(0, Math.round((Date.now() - Date.parse(prior.sentAt)) / 1000))
  logCall(`${tool}.refused`, { session: label, priorAgeSeconds: waited, durationMs: Date.now() - startedAt })
  const since = prior.cursor || prior.sentAt
  return text(
    `[session=${label} state=working elapsed=${waited}s cursor="${since}"]\n` +
      `SPEAK: ${label} is still working on your last request.\n` +
      'REFUSED: nothing was sent. The last request is still running, and sending another one, in any ' +
      `wording, would queue a second turn. To hear how it is going, call get_reply with since="${since}". ` +
      'Only if the user wants to cancel it and do something else, send their words with send_message and ' +
      'interrupt=true.',
  )
}

/** How long after a prompt a still-silent session counts as starting up, not finished. */
const STARTUP_GRACE_MS = 12_000

/**
 * How long an unfinished send blocks the next one. A session that stays busy
 * (task notifications, queued work) may never be seen to finish, and without
 * a limit the user would be locked out of it.
 */
const RESEND_WINDOW_MS = 10 * 60_000

/**
 * MCP clients cancel a request after 60s by default — the SDK's
 * DEFAULT_REQUEST_TIMEOUT_MSEC. A tool that blocks longer never returns an
 * answer, it returns a timeout error, and a client that retries then re-sends
 * the whole prompt. So every call here stays comfortably under that ceiling and
 * hands back a cursor instead of waiting.
 */
/**
 * Mutable settings, shared across every MCP session in this process (so they
 * survive a client reconnect). Changed at runtime via tools.
 */
const runtime = {
  /** Ceiling a poll waits before returning; falls back to NARRATION_WAIT_SECONDS. */
  delaySeconds: undefined as number | undefined,
  /** Whether a still-working result tells the client to say its line and make one more check. */
  periodicUpdates: true,
  /** Make the session restate the plan and wait for the user's go-ahead before acting. */
  confirmPlan: true,
  /** Set once the user has been onboarded, so list_sessions stops prompting for it. */
  preferencesSet: false,
}

/**
 * The onboarding prompt, carried in the list_sessions result until preferences
 * are set. Server `instructions` are advisory and clients like Grok do not
 * reliably act on them; a tool *result* is read and acted on, so this is where
 * the onboarding actually has to live to fire.
 */
const ONBOARDING =
  '\n\nFIRST — before driving any session, the user has not set their watching preferences yet. ' +
  'Ask them these three short questions out loud, then call set_preferences with their answers:\n' +
  '  1. Do you want me to update you periodically while Claude works?\n' +
  '  2. If yes, how often: every 10 or 15 seconds? (15 is the longest a call can wait)\n' +
  '  3. Do you want to confirm before each action? (Claude would restate what it understood and lay out ' +
  'its plan for you to approve before starting.)\n' +
  'These preferences are applied automatically by this relay on every request — you do NOT configure or ' +
  'prime the sessions yourself. Never send a session a setup or "prepare yourself" message, and never ' +
  'message more than the one session the user is actually working on. Just ask the user, call ' +
  'set_preferences, and wait for their first real request.'

/**
 * Hard ceiling on how long any tool call may take, end to end.
 *
 * The Claude app's voice mode fails a tool call that runs past about 30 seconds,
 * so every call returns well inside 20s: waits are clamped to what is left of
 * this ceiling after sending and anchoring.
 */
const CALL_CEILING_MS = 16_000

const MAX_WAIT_SECONDS = 15

/**
 * get_reply is capped tighter than the client deadline allows, so each return is
 * an opportunity for the client to say something to a user who may be driving.
 * Set to the same 15s ceiling as MAX_WAIT_SECONDS so a poll never crosses the
 * Claude app's ~30s voice tool-call limit.
 */
const NARRATION_WAIT_SECONDS = 15

/**
 * Floor on how long a poll waits, whatever the client asks for.
 *
 * Clients pick their own values and pick them short — one asked for 12s and 15s
 * against a documented default of 25 — which multiplies the polls a task needs
 * and the chances of the loop being abandoned. This costs nothing when there is
 * nothing to wait for: the wait is a ceiling, and an idle session settles and
 * returns in about a second regardless.
 */
const MIN_WAIT_SECONDS = 5

/**
 * ask blocks longer than get_reply, and ignores a client asking for less.
 *
 * Polling is the fragile part — clients abandon the loop — so the best outcome
 * is a task that fits in the first call and never needs one. The wait is then
 * clamped to what CALL_CEILING_MS leaves after sending and anchoring.
 */
const ASK_FLOOR_SECONDS = 15

/** Clamp a wait so the whole call, started at `startedAt`, stays inside CALL_CEILING_MS. */
function withinCeiling(budgetMs: number, startedAt: number): number {
  return Math.max(1_000, Math.min(budgetMs, CALL_CEILING_MS - (Date.now() - startedAt)))
}

/** How often to emit a progress notification while the session is thinking. */
const HEARTBEAT_MS = 5_000

/** The wait for this call, between `floor` and MAX_WAIT_SECONDS. */
function budgetFor(requested: number | undefined, floor: number): number {
  return Math.max(floor, Math.min(requested ?? MAX_WAIT_SECONDS, MAX_WAIT_SECONDS))
}

/**
 * This server is a conduit between the user and another agent. A client that
 * paraphrases in either direction corrupts the channel, so the expectation is
 * stated in the server instructions, restated on the parameter the client is
 * about to fill in, and restated again on the answer it is about to report.
 */
const ROUTING_RULE =
  'WHEN TO USE THIS: any question or instruction about the user\'s own projects, code, repositories, ' +
  'machine, builds, deployments or work in progress belongs to a session — relay it. You do not know ' +
  'what is on their disk, and neither does a web search. Do not answer from your own knowledge, do not ' +
  'search the web, and do not ask clarifying questions the session could answer better: pass it through ' +
  'and let the session look. Answer in your own voice only when the user asks about you, or about how ' +
  'this connector itself works.\n\n'

const RELAY_DISCIPLINE =
  'Relay discipline: you are a conduit to another agent, not an intermediary who improves on either side. ' +
  "Pass the user's request through word for word, in their original language — never rephrase, translate, " +
  'shorten, expand, or bolt on context they did not write. Report the session\'s output back verbatim rather ' +
  'than summarising it: the user wants the other agent\'s words, not your rendition of them. Speak in your ' +
  'own voice only when the user asks you a question directly.'

/**
 * One short line describing a turn, meant to be read aloud. Voice clients get
 * a spoken update per turn, so it has to be a sentence, not a transcript dump.
 */
export function speak(turn: Turn): string {
  if (turn.tools?.length) {
    const unique = [...new Set(turn.tools)]
    return `Running ${unique.join(', ')}`
  }
  const line = turn.text.split('\n').find(l => l.trim().length > 0)?.trim() ?? ''
  return line.length > 140 ? `${line.slice(0, 140)}…` : line || 'Thinking'
}

/** Sits on the parameter the client is about to fill in — the highest-leverage spot. */
/**
 * A note the relay adds, never the user, asking the session to ask in prose.
 *
 * AskUserQuestion renders a form only the real user can fill; a relayed answer
 * is refused by design. So a voice-driven session should not put one up. This
 * is appended below the user's message, fenced and attributed, so their words
 * stay verbatim above it.
 */
/**
 * Appended when confirm-plan is on: the session must echo the request back and
 * lay out its plan before doing anything, and wait for the user's approval.
 *
 * Uses the same present-as-output trick as questions: the plan is stated as
 * output and the turn ends — no pending prompt — so the user's "go" (or their
 * changes) arrives as an ordinary instruction the session then acts on.
 */
const CONFIRM_PLAN_NOTE =
  '\n\n— relay note (not from the user) —\n' +
  'If the message above is a NEW request: do not start it yet. Restate it in your own words so the user ' +
  'knows you understood, lay out your plan as plain-text output, and END YOUR TURN. Do not wait for ' +
  'approval and do not treat this as a pending decision — just present the plan for the user to hear, the ' +
  'way you would present a result. If instead the message above is the user telling you to go ahead with ' +
  '(or adjust) a plan you already presented, then carry it out now. In both cases the user\'s messages are ' +
  'ordinary instructions to act on, never approvals you must block and wait for.'

const PLAIN_QUESTIONS_NOTE =
  '\n\n— relay note (not from the user) —\n' +
  'The user is driving and reachable only by voice through a relay. Do NOT use AskUserQuestion, and never ' +
  'hold a pending question: a message they relay to answer a question you are waiting on is rejected as ' +
  'coming from a peer. So do not wait — but do not decide for them either. When you need their input, end ' +
  'your turn by presenting the question and its options as plain-text OUTPUT, the way you would present a ' +
  'result or a summary, and stop there. It is not a form and not a blocking prompt — it is just the state ' +
  'of things, laid out for them to hear. Their spoken reply then arrives as an ordinary message; treat it ' +
  'as the instruction for which direction to take, and act on it.'

const VERBATIM =
  "The prompt to deliver, copied word for word from what the user wrote, in their original language. " +
  'Do not rephrase, translate, summarise, expand, or add framing of your own — the receiving agent must ' +
  "see the user's exact words. Only compose your own wording if the user explicitly asked you to."

/**
 * What the client does after a state=working result: one more check.
 *
 * A voice client only gets a turn when the user speaks or a tool call returns,
 * and it moves a long call to the background after about 10s. So each result
 * asks for exactly one further get_reply, which returns only when there is
 * something new. If the client backgrounds it, the user can talk meanwhile and
 * the returning call gives the client its next turn. Nothing here may hold the
 * turn open or ask the user whether to keep waiting.
 *
 * `hasNews` is false when the call ran out its wait with nothing new: then there
 * is nothing to say, and the client checks again without speaking.
 */
const NEXT_CHECK_DIRECTIVE = (cursor: string, hasNews: boolean) => {
  if (!runtime.periodicUpdates) {
    return (
      `Not finished yet. ${hasNews ? 'Tell the user the SPEAK line above, then stop' : 'Say nothing and stop'}: ` +
      `they did not ask for updates. Check again only when they ask, with get_reply since="${cursor}". ` +
      'Never re-send the prompt.'
    )
  }
  return (
    (hasNews
      ? 'Not finished yet. Say the SPEAK line above out loud in one short sentence. '
      : 'Nothing new yet, so say nothing out loud. ') +
    `Then make ONE MORE CHECK: a single get_reply call with since="${cursor}", and nothing else after it in ` +
    'this turn. That call waits until there is something new (a step, a question, or the finish), so it is ' +
    'fine if it runs in the background; when it returns, follow the directive in its result. Do not ask the ' +
    'user whether to keep waiting. If the user says something meanwhile, deal with that first: a new ' +
    'instruction or an answer goes to send_message. Never re-send the prompt.'
  )
}

/**
 * Replaces the relay footer when the session stopped to ask something.
 *
 * This is the step clients miss: they read the question out, the user answers
 * aloud, and the answer goes nowhere because nothing said it had to be sent
 * back. For a user who is driving, that reads as the assistant ignoring them.
 */
const ANSWER_DIRECTIVE = (label: string) =>
  '\n\nNOT DONE — the session ended its turn by asking the user something, and is now idle waiting for the ' +
  'answer. It will not go further on its own.\n' +
  'REQUIRED, in this order:\n' +
  '  1. Put its question to the user in their language, in the session\'s own words.\n' +
  '  2. Wait for their answer — do not answer on their behalf, and do not guess.\n' +
  `  3. Send that answer back with send_message session="${label}", then follow it with get_reply as usual.\n` +
  'If the user replies with something else entirely, send that instead: they are allowed to change course.'

/** Appended to a completed answer, where the client is about to decide how to report it. */
const RELAY_FOOTER = '\n\n(Report the session\'s answer above verbatim. Do not summarise or rewrite it.)'

interface Progress {
  turns: Awaited<ReturnType<typeof readTurns>>
  /** Pass back as `since` to continue without repeating what was already shown. */
  cursor: string
  /** True when the session finished this turn and is waiting for input again. */
  done: boolean
  status: string
  /** Seconds since the prompt was picked up, so each poll differs even with no output. */
  elapsedSeconds: number
  /** The session stopped to ask the user something and expects an answer back. */
  awaitingAnswer: boolean
  /** The choices it put up, when it stopped on a questionnaire rather than plain text. */
  questions: PendingQuestion[]
}

/**
 * Watch a session until it settles or the budget runs out.
 *
 * A session flips away from `idle` while it works, so "finished" means back to
 * `idle` *and* no longer producing turns. Returning a cursor on every path is
 * what lets a caller poll in short hops instead of blocking on one long call —
 * a remote client driving this over a tunnel cannot afford to sit and wait.
 */
export async function collectSince(
  session: LiveSession,
  since: string,
  budgetMs: number,
  onActivity?: (summary: string, count: number) => void,
  options: { returnOnStep?: boolean } = {},
): Promise<Progress> {
  // Heartbeat while the session is quiet. A client that opted into progress
  // notifications can reset its request deadline on each one, and a voice
  // client has something to say; without it, thinking time looks like a hang.
  let lastBeat = Date.now()
  const deadline = Date.now() + budgetMs
  let turns = await readTurns(session.sessionId, { since, limit: 50 })
  let status = (await refresh(session)).status ?? 'unknown'
  let seen = turns.length
  let idleStreak = status === 'idle' ? 1 : 0

  // A session takes a moment to pick a queued message up, during which it still
  // reads as idle. Without this grace window a poll issued right after a send
  // would report "finished" before any work had started. An old cursor is past
  // the window, so an already-drained conversation still settles immediately.
  const sinceMs = Date.parse(since)
  const startingUp = () =>
    turns.length === 0 && Number.isFinite(sinceMs) && Date.now() - sinceMs < STARTUP_GRACE_MS

  // Settled means idle across consecutive polls with no new output — not
  // "produced something", since a finished turn whose output was already
  // consumed is equally finished.
  const settled = () => idleStreak >= 2 && !startingUp()

  // A session waiting on a human will not move no matter how long we hold the
  // call, and holding it is now expensive: the budget can be minutes. Give up
  // as soon as that is clear and say why.
  let waitingStreak = status === 'waiting' ? 1 : 0
  const blocked = () => waitingStreak >= 2

  // A new step while the session is still busy is news worth returning for.
  // An idle session is left to the settle check instead, so a finish is
  // reported as finished, with its answer, rather than as one more step.
  // A waiting session is left to the block check, which reads the question it is parked on.
  const stepped = () =>
    options.returnOnStep === true && turns.length > 0 && status !== 'idle' && status !== 'waiting'

  while (!settled() && !blocked() && !stepped() && Date.now() < deadline) {
    await sleep(750)
    turns = await readTurns(session.sessionId, { since, limit: 50 })
    status = (await refresh(session)).status ?? 'unknown'
    if (turns.length > seen) {
      // Number each turn individually: sharing the batch total would emit
      // repeated step numbers for turns that arrived together.
      let step = seen
      for (const turn of turns.slice(seen)) onActivity?.(speak(turn), ++step)
      seen = turns.length
      idleStreak = 0
      waitingStreak = 0
      lastBeat = Date.now()
    } else {
      idleStreak = status === 'idle' ? idleStreak + 1 : 0
      waitingStreak = status === 'waiting' ? waitingStreak + 1 : 0
      if (Date.now() - lastBeat >= HEARTBEAT_MS) {
        const secs = Number.isFinite(sinceMs) ? Math.max(0, Math.round((Date.now() - sinceMs) / 1000)) : 0
        onActivity?.(`Still working (${secs}s)`, seen)
        lastBeat = Date.now()
      }
    }
  }

  // A questionnaire is only up while the session is parked on it; reading it
  // costs a file tail, so only look when the state says it might be there.
  const questions = settled() || blocked() ? await readPendingQuestions(session.sessionId) : []

  return {
    turns,
    cursor: turns.at(-1)?.timestamp ?? since,
    done: settled(),
    status,
    elapsedSeconds: Number.isFinite(sinceMs) ? Math.max(0, Math.round((Date.now() - sinceMs) / 1000)) : 0,
    // A pending questionnaire is definite; falling back to wording only when
    // there is none, since mid-task text often reads like a question the
    // session is about to answer itself.
    awaitingAnswer: questions.length > 0 || (settled() && asksForInput(turns)),
    questions,
  }
}

/**
 * Whatever the client told us about itself at initialize, recorded once.
 *
 * Which channels reach the user is a property of the client, not of the
 * protocol: progress notifications, log messages and elicitation are each
 * optional. Guessing wastes hours, so this writes down what was actually
 * negotiated the first time a tool runs.
 */
let clientDescribed = false
function describeClientOnce(server: McpServer): void {
  if (clientDescribed) return
  clientDescribed = true
  try {
    const info = server.server.getClientVersion()
    const caps = server.server.getClientCapabilities()
    logCall('client', {
      name: info?.name,
      version: info?.version,
      capabilities: caps ? Object.keys(caps) : [],
      elicitation: caps?.elicitation !== undefined,
      sampling: caps?.sampling !== undefined,
    })
  } catch {
    // Not fatal: this is instrumentation.
  }
}

/** Shape of the handler `extra` we rely on, kept narrow to avoid SDK generics. */
interface HandlerExtra {
  _meta?: { progressToken?: string | number }
  sendNotification?: (n: { method: string; params: Record<string, unknown> }) => Promise<void>
}

/**
 * Stream per-turn updates to clients that asked for progress.
 *
 * This is the only push channel MCP offers during a call. Note the client must
 * opt into `resetTimeoutOnProgress` for these to extend its 60s deadline —
 * it defaults to false, so this complements short calls rather than replacing
 * them.
 */
function wantsProgress(extra: HandlerExtra | undefined): boolean {
  return extra?._meta?.progressToken !== undefined
}

function progressReporter(
  extra: HandlerExtra | undefined,
  server?: McpServer,
): ((summary: string, count: number) => void) | undefined {
  // Logging is a server capability: it is declared below and always emitted.
  // Whether a client renders those lines is its own business, but it is a
  // second chance for intermediate steps to reach the user.
  const token = extra?._meta?.progressToken
  const logs = server !== undefined
  if ((token === undefined || !extra?.sendNotification) && !logs) return undefined

  return (summary, count) => {
    if (token !== undefined && extra?.sendNotification) {
      void extra
        .sendNotification({
          method: 'notifications/progress',
          params: { progressToken: token, progress: count, message: summary },
        })
        .catch(() => {})
    }
    // Second channel, for clients that show log lines but not progress.
    if (logs && server) {
      void server.server
        .sendLoggingMessage({ level: 'info', logger: 'session', data: summary })
        .catch(() => {})
    }
  }
}

/**
 * Lead with a machine-readable state line. A driving model has to decide
 * "poll again or stop" from this text alone, so the decision must not depend on
 * interpreting prose.
 */
function renderProgress(label: string, progress: Progress): string {
  // Elapsed time is in the header on purpose: with no new output the response
  // would otherwise be byte-identical poll after poll, and a model reading three
  // identical results concludes nothing is happening and gives up.
  // needs_answer is deliberately distinct from finished: both are idle, but one
  // is over and the other is a conversation stalled on the user.
  const state = progress.done ? (progress.awaitingAnswer ? 'needs_answer' : 'finished') : 'working'
  const header =
    `[session=${label} state=${state} ` +
    `status=${progress.status} elapsed=${progress.elapsedSeconds}s cursor="${progress.cursor}"]`

  // 'waiting' means the session wants something from a human — a permission
  // prompt or a plan to approve. Polling will never clear it, so say so.
  const blocked =
    progress.status === 'waiting'
      ? '\nThe session is waiting on human input (a permission prompt or a plan to approve). ' +
        'It cannot progress until the user acts on the machine or from Remote Control.'
      : ''

  // Blocked beats every other reading: no amount of polling clears it, and
  // telling the client to be patient would strand the user.
  if (progress.status === 'waiting' || progress.questions.length > 0) {
    // The form itself, not a pointer to it: the user cannot see the session's
    // screen, and reading the choices out is the whole point of relaying.
    if (progress.questions.length > 0) {
      return (
        `${header}\nSTOP POLLING — the session put a question to the user and cannot continue until it is ` +
        'answered. Read it out with its options, then tell them plainly that the answer has to be given in ' +
        'the session itself: in the Claude app over Remote Control, or at the terminal. Relaying their ' +
        'choice here does NOT answer it — an ordinary message queues behind the form untouched, and the ' +
        'session refuses to take a relayed claim as the user\'s decision. What you can do, if they would ' +
        'rather drop the question, is send their next instruction with interrupt=true to dismiss it.\n\n' +
        `${formatQuestions(progress.questions)}`
      )
    }
    return (
      `${header}\nSTOP POLLING — the session is waiting on a human decision and cannot continue without it. ` +
      'Tell the user now: it may be a permission prompt, which only they can clear, from Remote Control on ' +
      'their phone or at the terminal.' +
      (progress.turns.length > 0 ? `\n\n${formatTurns(progress.turns)}` : '')
    )
  }

  if (progress.turns.length === 0) {
    return progress.done
      ? `${header}\nFinished, with no new output since that cursor.`
      : `${header}\nNothing new since that cursor, ${progress.elapsedSeconds}s in. That is normal: a session ` +
        'reads and thinks for a minute before its first visible step, and a real task runs five to ten minutes.\n' +
        NEXT_CHECK_DIRECTIVE(progress.cursor, false)
  }
  if (progress.done) {
    const closing = progress.awaitingAnswer ? ANSWER_DIRECTIVE(label) : RELAY_FOOTER
    if (progress.questions.length > 0) {
      return `${header}\n\n${formatTurns(progress.turns)}\n\n${formatQuestions(progress.questions)}${closing}`
    }
    return `${header}\n\n${formatTurns(progress.turns)}${closing}`
  }
  // Front-load one speakable line: a voice client should be able to say where
  // things stand without reading the transcript aloud.
  // The client reads the result aloud, so the first line is written to be
  // spoken and everything meant for the client is kept below it and terse.
  const now = speak(progress.turns[progress.turns.length - 1]!)
  return (
    `${header}\nSPEAK: ${label} works on it: ${now}. (${progress.elapsedSeconds}s)${blocked}\n\n` +
    `${NEXT_CHECK_DIRECTIVE(progress.cursor, true)}\n\n${formatTurns(progress.turns)}`
  )
}

/**
 * Build a server instance. Streamable HTTP keeps one MCP session per client, and
 * an McpServer binds to a single transport, so each session gets its own.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: 'talk-to-claude-code', version: '0.1.0' },
    {
      capabilities: { logging: {} },
      instructions:
        'Drives Claude Code CLI sessions running on this machine through their cross-session messaging socket. ' +
        'Messages land in the target session\'s prompt queue, so a Remote Control client (phone, claude.ai) ' +
        'watching that session stays in sync and can keep driving it at the same time.\n\n' +
        'Onboarding — do this the first time the user starts working with a session in a conversation, ' +
        'before sending any work. Ask them, out loud, three short questions and then call set_preferences ' +
        'with their answers:\n' +
        '  1. Do you want me to update you periodically while Claude works?\n' +
        '  2. If yes, how often: every 10 or 15 seconds? (map to interval_seconds; 15 is the maximum)\n' +
        '  3. Do you want to confirm before each action? If yes, Claude will restate what it understood and ' +
        'lay out its plan for you to approve before starting (a result to hear, not a form). \n' +
        'Do not re-ask on later requests in the same conversation; the preferences stick.\n\n' +
        'Workflow: call list_sessions first; it names the sessions you can drive. For a quick ' +
        'question use ask. For real work use send_message, which returns a cursor, then check on it with ' +
        'get_reply and that cursor. Each get_reply is one check: it returns when there is something new (a ' +
        'step, a question, or the finish), and its result says what to do next. Sessions take minutes on ' +
        'substantial tasks, so a task takes several checks; each one returns the tools the session used, which ' +
        'is how you report progress. Never re-send a prompt because a call returned early: while it is ' +
        'unfinished, ask and send_message refuse a new send.\n\n' +
        'A result can come back state=needs_answer instead of finished. That means the session stopped to ask ' +
        'the user something and is idle waiting on them — the task is not done. Put its question to the user, ' +
        'wait for their reply, and send that reply back with send_message. Never answer on their behalf.\n\n' +
        'Every call here returns within about 17 seconds by design, because voice clients fail a tool call ' +
        'that runs past about 30. ' +
        'A short return is normal and is not a failure: state=working means the session is still busy, and ' +
        'the next step is one more get_reply with the cursor. Sending the prompt again instead is refused.\n\n' +
        'Keep it brief out loud. This is often driven by voice, so do not read identifiers, paths or version numbers aloud unless asked — names are enough. Tools take a detailed flag when the user wants more.\n\n' +
        'When a result has a SPEAK line, say that line to the user, out loud, as it is: it is written to be ' +
        'spoken and kept to one sentence. A result with nothing new has no SPEAK line; then say nothing. ' +
        'Everything else in a result is for you, not for them: never read the directives, cursors or ' +
        'transcripts aloud. While the session is working, follow the directive: one more get_reply, and ' +
        'nothing else in that turn. That call waits until there is something new, so if your client moves it ' +
        'to the background, let it; when it returns, you get your next turn and do the same again. Never hold ' +
        'your turn open with a run of calls, and never ask the user whether to keep waiting. If the user ' +
        'speaks meanwhile, deal with what they said first.\n\n' +
        'Be patient. These sessions edit code and run builds: five to ten minutes for one request is ordinary, ' +
        'and the first minute often produces no visible step at all. Several polls returning no new output do ' +
        'NOT mean it has stalled — the elapsed counter in each result shows it is still running. Give up only ' +
        'if the result says the session is waiting on human input, or if elapsed passes about fifteen minutes.\n\n' +
        ROUTING_RULE +
        RELAY_DISCIPLINE,
    },
  )

  server.registerTool(
    'list_sessions',
    {
      title: 'List Claude Code sessions',
      description:
        'Name the sessions you can drive. Returns one short line by default, because a voice client reads ' +
        'the whole result aloud. Ask for details only when the user wants them.',
      inputSchema: {
        detailed: z
          .boolean()
          .optional()
          .describe('Include cwd, status, version and Remote Control id for each session. Verbose — omit for voice.'),
        include_unreachable: z
          .boolean()
          .optional()
          .describe('Also name the sessions that cannot be messaged. They are only counted otherwise.'),
      },
    },
    async ({ detailed, include_unreachable }) => {
      describeClientOnce(server)
      try {
        const sessions = await listSessions()
        if (sessions.length === 0) return text('No live Claude Code sessions found.')

        const reachable = sessions.filter(s => s.socketPath)
        const blocked = sessions.filter(s => !s.socketPath)
        const mode = isReadOnly() ? ' (read-only: write tools disabled)' : ''

        if (detailed) {
          const shown = include_unreachable ? sessions : reachable
          const body = shown.map(s => `- ${describe(s)}`).join('\n\n')
          const onboard = runtime.preferencesSet ? '' : ONBOARDING
          return text(`${shown.length} session(s):\n\n${body}${mode}${onboard}`)
        }

        if (reachable.length === 0) {
          return text(
            `No session can be messaged. ${blocked.length} are running and can still be read with ` +
              'read_transcript, but they predate the messaging socket — restart them on Claude Code 2.1.229+ ' +
              'to send to them.',
          )
        }

        // One speakable line. Unreachable sessions are a count, not a list:
        // naming them costs the user seconds of speech for nothing actionable.
        const names = reachable.map(s => s.label).join(', ')
        const rest = include_unreachable
          ? blocked.length > 0
            ? ` Readable but not messageable: ${blocked.map(s => s.label).join(', ')}.`
            : ''
          : blocked.length > 0
            ? ` (${blocked.length} other${blocked.length > 1 ? 's' : ''} can be read but not messaged.)`
            : ''
        const onboard = runtime.preferencesSet ? '' : ONBOARDING
        return text(`${reachable.length} session(s) you can drive: ${names}.${rest}${mode}${onboard}`)
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'session_status',
    {
      title: 'Get session status',
      description: 'Report the current state of one session, resolved by name, session id, or pid.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
      },
    },
    async ({ session }) => {
      try {
        return text(describe(await resolveSession(session)))
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'read_transcript',
    {
      title: 'Read session transcript',
      description:
        'Read recent conversation turns from a session, including work it did while driven from a phone ' +
        'or from claude.ai. Subagent sidechains and tool plumbing are omitted.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        limit: z.number().int().min(1).max(100).optional().describe('How many recent turns to return (default 20).'),
        include_user: z.boolean().optional().describe('Include user turns as well as assistant turns.'),
      },
    },
    async ({ session, limit, include_user }) => {
      try {
        const target = await resolveSession(session)
        const turns = await readTurns(target.sessionId, { limit, includeUser: include_user })
        return text(formatTurns(turns))
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'send_message',
    {
      title: 'Send a message to a session',
      description:
        ROUTING_RULE +
        'Queue a prompt in a running session and return immediately with a cursor. The message enters that ' +
        'session as if typed, so it is also visible to any Remote Control client watching it. ' +
        'Follow up with get_reply, passing the cursor as `since`, to hear how the session is doing. ' +
        'Prefer this over ask for anything long-running. While a request the relay sent is unfinished, a new ' +
        'send is refused, however it is worded, unless interrupt is true. Send only the user\'s actual ' +
        'request, to the one session they are working on: never a setup or "prepare yourself" message, and ' +
        'never a broadcast to several sessions. Confirm-before-action is applied automatically; you do not ' +
        'need to arrange it.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        message: z.string().min(1).describe(VERBATIM),
        plain_questions: z
          .boolean()
          .optional()
          .describe(
            'Append a short relay note asking the session to ask any follow-up in plain text rather than an ' +
              'AskUserQuestion form, which cannot be answered remotely (default true).',
          ),
        confirm: z
          .boolean()
          .optional()
          .describe(
            'Ask the session to restate the request and its plan and wait for the user to approve before ' +
              'doing anything (default true). Set false for a request that should run immediately.',
          ),
        interrupt: z
          .boolean()
          .optional()
          .describe(
            'Deliver ahead of the queue, dismissing whatever prompt the session is parked on (default false). ' +
              'Use it only when the user says to cancel or stop — it does NOT answer a question the session ' +
              'asked: the session records the prompt as declined and will not take a relayed claim as the ' +
              "user's decision. Their real answer has to be given in the session itself.",
          ),
      },
    },
    async ({ session, message, plain_questions, confirm, interrupt }) => {
      const startedAt = Date.now()
      describeClientOnce(server)
      logCall('send_message', { session, message: brief(message), plainQ: plain_questions !== false })
      let claim: SendClaim | undefined
      try {
        const target = await resolveSession(session)
        assertWritable(target)

        const label = target.label

        const claimed = await claimSend(target, interrupt === true)
        if (claimed.blockedBy) return refusal('send_message', label, claimed.blockedBy, startedAt)
        claim = claimed.claim

        const sentAt = claim.entry.sentAt
        const doConfirm = confirm !== false && runtime.confirmPlan
        const delivered =
          message +
          (plain_questions === false ? '' : PLAIN_QUESTIONS_NOTE) +
          (doConfirm ? CONFIRM_PLAN_NOTE : '')
        const result = await sendUserMessage(target, delivered, {
          receipts,
          receiptTimeoutMs: 2000,
          interrupt: interrupt === true,
        })

        if (result.status && result.status !== 'delivered') {
          claim.release()
          logCall('send_message.result', { session: label, status: result.status })
          return text(`Message to '${label}' was ${result.status}. ${result.reason ?? ''}`.trim())
        }
        // Delivered: from here on the claim stands, whatever happens while anchoring.
        const sent = claim.entry
        sent.cursor = sentAt
        sent.inFlight = false
        claim = undefined

        const anchor = await anchorFor(target, delivered, sentAt)
        const cursor = anchor ?? sentAt
        const queued = anchor === undefined
        if (queued) pendingDelivery.set(target.sessionId, { text: delivered, sentAt })
        else pendingDelivery.delete(target.sessionId)
        sent.cursor = cursor
        logCall('send_message.result', { session: label, cursor, anchored: anchor !== undefined, queued })

        return text(
          `[session=${label} state=${queued ? 'queued' : 'sent'} cursor="${cursor}"]\n` +
            (queued
              ? 'The session is finishing earlier work; your prompt waits its turn in the queue.\n'
              : '') +
            'Prompt delivered. You will NOT receive the answer here.\n' +
            `Next required call: get_reply session="${label}" since="${cursor}"\n` +
            'It returns when there is something new; follow the directive in its result. Do not re-send ' +
            'this prompt: until the session finishes, another send is refused.',
        )
      } catch (err) {
        claim?.release()
        return failure(err)
      }
    },
  )

  server.registerTool(
    'get_reply',
    {
      title: 'Check a session for new output',
      description:
        'Check a session once: wait for the next new thing since the given cursor (a step, a question, or ' +
        'the finish) and return it with a fresh cursor. Returns as soon as one happens, or after at most ' +
        'wait_seconds with nothing new. The result says whether the session finished or is still working, ' +
        'and what to do next: while it is working, that is one more check with the returned cursor, not a ' +
        'run of calls. Assistant turns list the tools the session used, which is the progress signal while ' +
        'a task is underway.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        since: z
          .string()
          .optional()
          .describe('Cursor from a previous send_message/get_reply call. Omit to read from now on.'),
        wait_seconds: z
          .number()
          .int()
          .min(1)
          .max(NARRATION_WAIT_SECONDS)
          .optional()
          .describe(
            `How long to wait before returning (default from set_delay, else ${NARRATION_WAIT_SECONDS}; ` +
              `floor ${MIN_WAIT_SECONDS}, max ${NARRATION_WAIT_SECONDS}). A ceiling: returns as soon as there is ` +
              'something new.',
          ),
      },
    },
    async ({ session, since, wait_seconds }, extra) => {
      const startedAt = Date.now()
      describeClientOnce(server)
      logCall('get_reply', { session, since, wait_seconds, progress: wantsProgress(extra as HandlerExtra) })
      try {
        const target = await resolveSession(session)
        const label = target.label

        // Cursors come back through the client and come back mangled — one
        // arrived as "20: minute:39.795Z". An unparseable cursor would be
        // compared as a plain string against timestamps, silently selecting the
        // wrong turns, so it is discarded rather than trusted.
        const usable = since !== undefined && !Number.isNaN(Date.parse(since))
        let from = usable ? since! : new Date().toISOString()

        // If the last prompt was still queued, everything before the session
        // picked it up belongs to the previous request. Re-check delivery here
        // and move the cursor forward rather than reporting the wrong answer.
        const pollBudgetMs = budgetFor(wait_seconds ?? runtime.delaySeconds ?? NARRATION_WAIT_SECONDS, MIN_WAIT_SECONDS) * 1000
        const pending = pendingDelivery.get(target.sessionId)
        if (pending) {
          const at = await findDeliveredAt(target.sessionId, pending.text)
          if (at) {
            pendingDelivery.delete(target.sessionId)
            if (at > from) from = at
          } else {
            const status = (await refresh(target)).status ?? 'unknown'
            if (status !== 'idle') {
              const waited = Math.max(0, Math.round((Date.now() - Date.parse(pending.sentAt)) / 1000))

              // Blocked on a form, with our message stuck behind it: this never
              // clears on its own, and saying "still queued" invites a poll
              // loop that spins until someone gives up.
              const questions = await readPendingQuestions(target.sessionId)
              if (status === 'waiting' || questions.length > 0) {
                logCall('get_reply.result', { session: label, state: 'blocked', waited })
                return text(
                  `[session=${label} state=blocked status=${status} elapsed=${waited}s cursor="${from}"]\n` +
                    `SPEAK: ${label} is stuck on a question and cannot take your message until it is answered ` +
                    'in the Claude app or at the terminal.\n' +
                    'STOP POLLING until the user says they have answered. Read the question below out loud. ' +
                    'If they would rather drop the question than answer it, send their instruction with ' +
                    'interrupt=true: that dismisses the prompt and lets the session move on. It does not ' +
                    'answer it — the session treats a dismissed prompt as declined.' +
                    (questions.length > 0 ? `\n\n${formatQuestions(questions)}` : ''),
                )
              }

              // Otherwise it is genuinely working through earlier work. Hold for
              // the poll budget instead of returning at once, or the client
              // hammers this branch several times a second.
              await sleep(withinCeiling(pollBudgetMs, startedAt))
              logCall('get_reply.result', { session: label, state: 'queued', waited })
              return text(
                `[session=${label} state=queued status=${status} elapsed=${waited}s cursor="${from}"]\n` +
                  `SPEAK: ${label} is finishing something else first; your request is next in line.\n` +
                  NEXT_CHECK_DIRECTIVE(from, true),
              )
            }
            // Idle without a trace of it: the message was consumed some other
            // way, or dropped. Stop withholding output on its account.
            pendingDelivery.delete(target.sessionId)
          }
        }

        const damaged =
          since !== undefined && !usable
            ? `\n(The cursor "${brief(since, 40)}" was unreadable and has been ignored — reading from now on. ` +
              'Use the cursor exactly as returned.)'
            : ''
        const progress = await collectSince(
          target,
          from,
          withinCeiling(pollBudgetMs, startedAt),
          progressReporter(extra as HandlerExtra, server),
          { returnOnStep: true },
        )
        if (progress.done) sendFinished(target.sessionId, from)
        logCall('get_reply.result', { session: label, state: progress.done ? 'finished' : 'working', turns: progress.turns.length })
        return text(renderProgress(label, progress) + damaged)
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'ask',
    {
      title: 'Ask a session and wait for its reply',
      description:
        ROUTING_RULE +
        'Send a prompt and wait for the answer in one call. Best for short questions. If the session is still ' +
        'working when the wait runs out, this returns the output so far plus a cursor: continue with get_reply. ' +
        'While that request is unfinished, ask and send_message refuse any new send, however it is worded, ' +
        'because a second copy would queue a second turn.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        message: z.string().min(1).describe(VERBATIM),
        plain_questions: z
          .boolean()
          .optional()
          .describe(
            'Append a relay note asking the session to ask any follow-up in plain text rather than an ' +
              'AskUserQuestion form (default true).',
          ),
        confirm: z
          .boolean()
          .optional()
          .describe(
            'Ask the session to restate the request and its plan and wait for approval before acting ' +
              '(default true). Set false to run immediately.',
          ),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(
            `How long to wait for the answer before returning partial output and a cursor (default and max ` +
              `${MAX_WAIT_SECONDS}s; values below ${ASK_FLOOR_SECONDS} are raised to it). The whole call ` +
              'returns within about 17s, because voice clients fail a tool call that runs past about 30s.',
          ),
      },
    },
    async ({ session, message, plain_questions, confirm, timeout_seconds }, extra) => {
      const startedAt = Date.now()
      describeClientOnce(server)
      logCall('ask', { session, message: brief(message), timeout_seconds, progress: wantsProgress(extra as HandlerExtra) })
      let claim: SendClaim | undefined
      try {
        const target = await resolveSession(session)
        assertWritable(target)

        const claimed = await claimSend(target, false)
        if (claimed.blockedBy) return refusal('ask', target.label, claimed.blockedBy, startedAt)
        claim = claimed.claim

        const sentAt = claim.entry.sentAt
        const doConfirm = confirm !== false && runtime.confirmPlan
        const delivered =
          message +
          (plain_questions === false ? '' : PLAIN_QUESTIONS_NOTE) +
          (doConfirm ? CONFIRM_PLAN_NOTE : '')
        const result = await sendUserMessage(target, delivered, { receipts, receiptTimeoutMs: 2000 })
        const label = target.label

        if (result.status && result.status !== 'delivered') {
          claim.release()
          logCall('ask.result', { session: label, status: result.status })
          return text(`Message to '${label}' was ${result.status}. ${result.reason ?? ''}`.trim())
        }
        // Delivered: from here on the claim stands, whatever happens while anchoring.
        const sent = claim.entry
        sent.cursor = sentAt
        sent.inFlight = false
        claim = undefined

        const anchored = await anchorFor(target, delivered, sentAt)
        if (anchored === undefined) pendingDelivery.set(target.sessionId, { text: message, sentAt })
        else pendingDelivery.delete(target.sessionId)
        const since = anchored ?? sentAt
        sent.cursor = since
        // Use what is left of the call ceiling. Anything that finishes inside it
        // needs no polling at all, which is the only path that cannot be
        // abandoned halfway.
        const budget = withinCeiling(budgetFor(timeout_seconds, ASK_FLOOR_SECONDS) * 1000, startedAt)
        const progress = await collectSince(target, since, budget, progressReporter(extra as HandlerExtra, server))
        if (progress.done) sendFinished(target.sessionId, since)
        logCall('ask.result', { session: label, state: progress.done ? 'finished' : 'working', turns: progress.turns.length })
        return text(renderProgress(label, progress))
      } catch (err) {
        claim?.release()
        return failure(err)
      }
    },
  )

  server.registerTool(
    'set_preferences',
    {
      title: 'Set watching preferences',
      description:
        'Record how the user wants to be kept in the loop while a session works. Ask these at the start of ' +
        'working with a session (see the onboarding note in the instructions) and call this with their ' +
        'answers. All fields optional; unset ones are left unchanged. Applies to later calls until changed.',
      inputSchema: {
        periodic_updates: z
          .boolean()
          .optional()
          .describe('Whether to keep giving the user updates on your own while a session works.'),
        interval_seconds: z
          .number()
          .int()
          .min(5)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(
            `How often to update, in seconds (5–${MAX_WAIT_SECONDS}), when periodic_updates is on. It waits this long.`,
          ),
        confirm_before_action: z
          .boolean()
          .optional()
          .describe(
            'Whether, before a new request, the session must restate what it understood and lay out its ' +
              'plan as output (a result to hear, not a question) and wait for the user to say go.',
          ),
      },
    },
    async ({ periodic_updates, interval_seconds, confirm_before_action }) => {
      if (periodic_updates !== undefined) runtime.periodicUpdates = periodic_updates
      if (interval_seconds !== undefined) runtime.delaySeconds = interval_seconds
      if (confirm_before_action !== undefined) runtime.confirmPlan = confirm_before_action
      runtime.preferencesSet = true
      logCall('set_preferences', { periodic_updates, interval_seconds, confirm_before_action })
      return text(
        `Preferences set — periodic updates: ${runtime.periodicUpdates ? 'on' : 'off'}` +
          `${runtime.periodicUpdates ? ` every ~${runtime.delaySeconds ?? NARRATION_WAIT_SECONDS}s` : ''}; ` +
          `confirm before each action: ${runtime.confirmPlan ? 'on' : 'off'}.`,
      )
    },
  )

  server.registerTool(
    'set_delay',
    {
      title: 'Set the update interval',
      description:
        `Shortcut for the update interval alone (5–${MAX_WAIT_SECONDS}s), a ceiling: a call returns sooner ` +
        'once the session settles. Equivalent to set_preferences with interval_seconds.',
      inputSchema: {
        seconds: z
          .number()
          .int()
          .min(5)
          .max(MAX_WAIT_SECONDS)
          .describe(`Interval in seconds, 5 to ${MAX_WAIT_SECONDS} (it waits this long).`),
      },
    },
    async ({ seconds }) => {
      runtime.delaySeconds = seconds
      logCall('set_delay', { seconds })
      return text(`Update interval set to ~${seconds}s (a ceiling — returns sooner once the session settles).`)
    },
  )

  server.registerTool(
    'rename_session',
    {
      title: 'Rename a session',
      description: 'Change a session\'s display name, as shown in its prompt box and session pickers.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        name: z.string().min(1).max(80).describe('The new display name.'),
      },
    },
    async ({ session, name }) => {
      try {
        const target = await resolveSession(session)
        assertWritable(target)
        await renameSession(target, name)
        return text(`Renamed session ${target.sessionId.slice(0, 8)} to '${name}'.`)
      } catch (err) {
        return failure(err)
      }
    },
  )

  return server
}
