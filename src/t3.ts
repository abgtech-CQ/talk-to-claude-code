import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

/**
 * Access to T3 Code threads, for driving them by voice.
 *
 * Writes (start, send) and per-thread reads go through the T3 CLI, which talks
 * to the running T3 server and is the supported way in. The CLI starts Electron
 * on every call and was measured at 13-32 s per call under load, and it has no
 * "list projects" command, so the reads it cannot do inside a voice call's
 * budget (project and thread names to ids, the list across every project, and
 * recent messages) come from T3's own state database, opened read-only.
 *
 * Ids still work without the database. A T3 upgrade that drops or renames a
 * table or column makes name lookup fail with a clear error. A renamed key
 * inside a JSON payload column does not: `settledAt`,
 * `lineage.relationshipToParent` and the message `text` then read as missing,
 * so list would include settled or child threads and show would say there is
 * no reply yet, with no error. Check those keys after a T3 upgrade.
 *
 *   T3_CLI        the CLI to run (default ~/.t3/bin/t3.cmd on Windows)
 *   T3CODE_HOME   T3's data directory (default ~/.t3)
 *   T3_STATE_DB   the state database (default <T3CODE_HOME>/userdata/statev2.sqlite)
 */

export function t3Cli(): string {
  return process.env.T3_CLI ?? path.join(os.homedir(), '.t3', 'bin', process.platform === 'win32' ? 't3.cmd' : 't3')
}

export function t3StateDb(): string {
  if (process.env.T3_STATE_DB) return process.env.T3_STATE_DB
  const home = process.env.T3CODE_HOME ?? path.join(os.homedir(), '.t3')
  return path.join(home, 'userdata', 'statev2.sqlite')
}

/**
 * Characters that can escape a double-quoted token on a cmd.exe command line,
 * or break it. A `.cmd` file cannot be spawned without cmd.exe, so every
 * argument is checked against this before it is placed on one. The message,
 * which is free text, never goes on the command line at all: it is sent on
 * stdin and the CLI is given `-`.
 */
const CMD_UNSAFE = /["%^&|<>!\u0000-\u001f\u007f]/

/**
 * Ids, branch names, provider and model slugs. The first character is a letter
 * or digit, so no value can be read by the CLI as a flag.
 */
const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9:._/@=-]*$/

export function checkId(value: string, what: string): string {
  if (!ID_SHAPE.test(value)) throw new Error(`That ${what} has characters T3 does not use in one: ${JSON.stringify(value)}.`)
  return value
}

/**
 * A thread title, made safe to pass as one quoted argument. A trailing
 * backslash would escape the closing quote, so trailing backslashes go.
 */
export function safeTitle(title: string): string {
  return title
    .replace(new RegExp(CMD_UNSAFE.source, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/[\s\\]+$/, '')
}

/** Chromium's crashpad prints a harmless error line on every CLI start. */
const NOISE = /^\[\d{4}\/\d{6}\.\d+:[A-Z]+:/

function meaningfulLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !NOISE.test(line))
}

export interface CliResult {
  stdout: string
  ms: number
  /** Still running when the wait ran out; its outcome goes to `onLate`. */
  timedOut?: boolean
}

export type LateOutcome = { ok: true; stdout: string; ms: number } | { ok: false; error: string; ms: number }

/** A detached CLI run that never ends is killed after this long. */
const DETACHED_LIMIT_MS = 5 * 60_000

/**
 * Lower cap on how long one CLI call may hold a tool call, for tests. The
 * real limit is what is left of the voice call's ceiling.
 */
export function cliWaitCap(): number {
  const configured = Number(process.env.T3_CLI_TIMEOUT_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : Infinity
}

/**
 * Run the T3 CLI with `args`, feeding `stdin` if given. Rejects on a nonzero
 * exit with the CLI's own message.
 *
 * After `timeoutMs` a read is killed and rejected. A write is left to finish
 * (pass `onLate`): killing it could cut it off halfway with no way to tell
 * whether it landed. The promise then resolves with `timedOut`, and `onLate`
 * gets the real outcome when the CLI exits.
 */
export function runCli(
  args: string[],
  options: { stdin?: string; timeoutMs: number; onLate?: (outcome: LateOutcome) => void },
): Promise<CliResult> {
  const cli = t3Cli()
  for (const arg of [cli, ...args]) {
    if (CMD_UNSAFE.test(arg)) throw new Error(`Refusing to pass ${JSON.stringify(arg)} to the T3 CLI: it holds a shell character.`)
  }
  const startedAt = Date.now()
  const windows = process.platform === 'win32'
  const child = windows
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"${[cli, ...args].map(arg => `"${arg}"`).join(' ')}"`], {
        windowsVerbatimArguments: true,
        windowsHide: true,
      })
    : spawn(cli, args, { windowsHide: true })

  const kill = () => {
    if (windows && child.pid !== undefined) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {})
    } else {
      child.kill('SIGKILL')
    }
  }

  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let finished = false
    let detached = false
    let hardStop: NodeJS.Timeout | undefined
    child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk))

    const timer = setTimeout(() => {
      if (finished) return
      finished = true
      if (options.onLate) {
        detached = true
        hardStop = setTimeout(kill, DETACHED_LIMIT_MS)
        hardStop.unref()
        resolve({ stdout, ms: Date.now() - startedAt, timedOut: true })
        return
      }
      kill()
      reject(new Error(`T3 did not answer within ${Math.round(options.timeoutMs / 1000)} seconds.`))
    }, options.timeoutMs)

    const late = (outcome: LateOutcome) => {
      if (hardStop) clearTimeout(hardStop)
      try {
        options.onLate?.(outcome)
      } catch {
        // Reporting a late outcome must never throw into the event loop.
      }
    }

    child.on('error', err => {
      const message = `Could not run the T3 CLI (${cli}): ${err.message}`
      if (detached) return late({ ok: false, error: message, ms: Date.now() - startedAt })
      if (finished) return
      finished = true
      clearTimeout(timer)
      reject(new Error(message))
    })
    child.on('close', code => {
      const ms = Date.now() - startedAt
      const said = code === 0 ? '' : `T3 said: ${meaningfulLines(`${stdout}\n${stderr}`)[0] ?? `exit code ${code}`}`
      if (detached) {
        detached = false
        return late(code === 0 ? { ok: true, stdout, ms } : { ok: false, error: said, ms })
      }
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, ms })
      else reject(new Error(said))
    })

    child.stdin.on('error', () => {})
    child.stdin.end(options.stdin ?? '')
  })
}

/** The JSON value a `--json` command printed, skipping any noise before it. */
export function parseJson(stdout: string): unknown {
  const lines = meaningfulLines(stdout)
  const body = lines.join('\n')
  try {
    return JSON.parse(body)
  } catch {
    // Fall through: something else was printed around the JSON.
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.startsWith('{') && !line.startsWith('[')) continue
    try {
      return JSON.parse(lines.slice(i).join('\n'))
    } catch {
      try {
        return JSON.parse(line)
      } catch {
        // Keep looking further up.
      }
    }
  }
  throw new Error(`T3 answered with something that is not JSON: ${body.slice(0, 200)}`)
}

// ---------------------------------------------------------------------------
// Read-only lookups in T3's state database.

export interface T3Project {
  id: string
  title: string
  root: string
}

export interface T3Thread {
  id: string
  projectId: string
  projectTitle: string
  title: string
  /** Status of the latest run, or undefined for a thread that never ran. */
  status: string | undefined
  /** Questions or approvals the thread is waiting on the user for. */
  pendingRequests: number
  updatedAt: string
}

type Row = Record<string, unknown>

async function withDb<T>(use: (query: (sql: string, ...params: (string | number)[]) => Row[]) => T): Promise<T> {
  const file = t3StateDb()
  let sqlite: typeof import('node:sqlite')
  try {
    sqlite = await import('node:sqlite')
  } catch {
    throw new Error('This Node has no built-in SQLite (node:sqlite), so T3 names cannot be looked up. Use ids.')
  }
  let db: InstanceType<typeof sqlite.DatabaseSync>
  try {
    db = new sqlite.DatabaseSync(file, { readOnly: true })
  } catch (err) {
    throw new Error(`Could not open T3's state database at ${file}: ${err instanceof Error ? err.message : err}`)
  }
  try {
    return use((sql, ...params) => db.prepare(sql).all(...params) as Row[])
  } catch (err) {
    throw new Error(`Could not read T3's state database at ${file}: ${err instanceof Error ? err.message : err}`)
  } finally {
    db.close()
  }
}

export function listProjects(): Promise<T3Project[]> {
  return withDb(query =>
    query(
      'select project_id as id, title, workspace_root as root from projection_projects ' +
        'where deleted_at is null and archived_at is null order by title',
    ).map(row => ({ id: String(row.id), title: String(row.title ?? ''), root: String(row.root ?? '') })),
  )
}

const THREAD_COLUMNS =
  'select t.thread_id as id, t.project_id as projectId, p.title as projectTitle, t.title as title, ' +
  't.updated_at as updatedAt, ' +
  '(select r.status from orchestration_v2_projection_runs r where r.thread_id = t.thread_id ' +
  'order by r.ordinal desc limit 1) as status, ' +
  "(select count(*) from orchestration_v2_projection_runtime_requests q where q.thread_id = t.thread_id and q.status = 'pending') as pending " +
  'from orchestration_v2_projection_threads t ' +
  'left join projection_projects p on p.project_id = t.project_id '

function toThread(row: Row): T3Thread {
  return {
    id: String(row.id),
    projectId: String(row.projectId),
    projectTitle: String(row.projectTitle ?? ''),
    title: String(row.title ?? ''),
    status: row.status === null || row.status === undefined ? undefined : String(row.status),
    pendingRequests: Number(row.pending ?? 0),
    updatedAt: String(row.updatedAt ?? ''),
  }
}

/**
 * Open top-level threads, newest first: not archived, deleted or settled, and
 * not a subagent or delegate child of another thread.
 */
export function listThreads(projectId?: string): Promise<T3Thread[]> {
  return withDb(query =>
    query(
      THREAD_COLUMNS +
        'where t.deleted_at is null and t.archived_at is null ' +
        "and json_extract(t.payload_json, '$.settledAt') is null " +
        "and json_extract(t.payload_json, '$.lineage.relationshipToParent') is null " +
        (projectId ? 'and t.project_id = ? ' : '') +
        'order by t.updated_at desc',
      ...(projectId ? [projectId] : []),
    ).map(toThread),
  )
}

/** One thread by id, whatever its state. Undefined when the database does not know it or cannot be read. */
export async function threadById(id: string): Promise<T3Thread | undefined> {
  try {
    const rows = await withDb(query => query(`${THREAD_COLUMNS}where t.thread_id = ?`, id))
    return rows[0] ? toThread(rows[0]) : undefined
  } catch {
    return undefined
  }
}

export interface T3Message {
  role: string
  text: string
}

/**
 * The last `limit` messages of a thread, oldest first, as the thread shows
 * them: the user's messages and the agent's replies, without its thinking.
 */
export function readMessages(threadId: string, limit: number): Promise<T3Message[]> {
  return withDb(query =>
    query(
      'select role, payload_json as payload from orchestration_v2_projection_messages ' +
        "where thread_id = ? and instr(coalesce(json_extract(payload_json, '$.id'), ''), '%3Athinking%3A') = 0 " +
        'order by created_at desc limit ?',
      threadId,
      limit,
    )
      .map(row => {
        let text = ''
        try {
          const payload = JSON.parse(String(row.payload ?? '{}')) as { text?: unknown }
          text = typeof payload.text === 'string' ? payload.text : ''
        } catch {
          // A payload this relay cannot read is skipped, not guessed at.
        }
        return { role: String(row.role ?? ''), text }
      })
      .filter(message => message.text.trim().length > 0)
      .reverse(),
  )
}

// ---------------------------------------------------------------------------
// Names to ids. A voice user says names, never ids.

const normalise = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/** Exact match, then a unique prefix, then a unique substring. */
function pick<T>(items: T[], ref: string, keys: (item: T) => string[]): { match?: T; candidates: T[] } {
  const wanted = normalise(ref)
  if (!wanted) return { candidates: [] }
  const tests = [
    (key: string) => key === wanted,
    (key: string) => key.startsWith(wanted),
    (key: string) => key.includes(wanted),
  ]
  for (const test of tests) {
    const hits = items.filter(item => keys(item).some(key => test(normalise(key))))
    if (hits.length === 1) return { match: hits[0], candidates: hits }
    if (hits.length > 1) return { candidates: hits }
  }
  return { candidates: [] }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function names(values: string[], cap = 10): string {
  const shown = values.slice(0, cap).map(v => `"${v}"`).join(', ')
  return values.length > cap ? `${shown} and ${values.length - cap} more` : shown
}

export async function resolveProject(ref: string): Promise<T3Project> {
  const projects = await listProjects()
  if (UUID.test(ref)) {
    const byId = projects.find(p => p.id.toLowerCase() === ref.toLowerCase())
    if (byId) return byId
  }
  const { match, candidates } = pick(projects, ref, p => [p.title, path.basename(p.root)])
  if (match) return match
  if (candidates.length > 1) {
    throw new Error(`"${ref}" matches several projects: ${names(candidates.map(p => p.title))}. Say which one.`)
  }
  throw new Error(`No T3 project is called "${ref}". Projects: ${names(projects.map(p => p.title))}.`)
}

export interface ResolvedThread {
  id: string
  /** The best name available for speaking; "the thread" when none is known. */
  title: string
  status: string | undefined
  /** The database's record of it; undefined when the database does not know the id. */
  known?: T3Thread
}

/** A T3 thread id: a UUID, or `prefix:token` with no whitespace. */
const isIdShaped = (ref: string) => UUID.test(ref) || (/^[^:\s]+:\S+$/.test(ref) && ID_SHAPE.test(ref))

/**
 * A thread by title or id. Titles come first: a reference is taken as an id
 * only when it is shaped like one and no open thread has it as its title, so
 * "Fix: login bug" and "bug:login" are found by name. An id goes to the CLI as
 * is, without a database match, so ids keep working whatever happens to the
 * database.
 */
export async function resolveThread(ref: string, projectId?: string): Promise<ResolvedThread> {
  const trimmed = ref.trim()
  const idShaped = isIdShaped(trimmed)
  let threads: T3Thread[]
  try {
    threads = await listThreads(projectId)
  } catch (err) {
    if (!idShaped) throw err
    threads = []
  }
  if (idShaped && !threads.some(t => normalise(t.title) === normalise(trimmed))) {
    const id = checkId(trimmed, 'thread id')
    const known = await threadById(id)
    return { id, title: known?.title || 'the thread', status: known?.status, known }
  }
  const { match, candidates } = pick(threads, trimmed, t => [t.title])
  if (match) return { id: checkId(match.id, 'thread id'), title: match.title, status: match.status, known: match }
  if (candidates.length > 1) {
    throw new Error(
      `"${ref}" matches several threads: ${names(candidates.map(t => `${t.title}" in "${t.projectTitle}`))}. Say which one.`,
    )
  }
  throw new Error(`No open T3 thread is called "${ref}"${projectId ? ' in that project' : ''}.`)
}

// ---------------------------------------------------------------------------
// Speaking.

/** How a run status sounds out loud. */
export function statusWord(status: string | undefined, pendingRequests = 0): string {
  if (pendingRequests > 0) return 'needs an answer'
  switch (status) {
    case 'running':
    case 'preparing':
      return 'working'
    case 'completed':
      return 'done'
    case 'failed':
      return 'failed'
    case 'queued':
      return 'queued'
    case 'interrupted':
    case 'cancelled':
      return 'stopped'
    case undefined:
    case null:
    case '':
      return 'idle'
    default:
      return status
  }
}

export function isBusy(status: string | undefined): boolean {
  return status === 'running' || status === 'preparing' || status === 'queued'
}

/** One speakable line from a reply: its first line, plain, short. */
export function say(value: string, max = 160): string {
  const line = value.split('\n').map(l => l.trim()).find(l => l.length > 0) ?? ''
  const plain = line
    .replace(/[*`#]/g, '')
    .replace(/\s*—\s*/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain
}
