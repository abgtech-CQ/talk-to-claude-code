#!/usr/bin/env node
// Regression check for how the relay paces a voice client, run against a fake
// session so it needs no live Claude Code:
//   - get_reply returns on the first new step, and quietly when there is none,
//     and nothing tells the client to chain calls or hold its turn open;
//   - ask and send_message deliver every message at once as a new request,
//     however recent or similar the previous one: no refusal and no dedup;
//   - the voice-client guidance says to check with get_reply, not to resend.
//
//   npm run build && node scripts/check-relay.mjs
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(os.tmpdir(), 'relay-check-'))
const logFile = path.join(dir, 'calls.log')
const sessionId = randomUUID()
const pipe =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\LOCAL\\cc-test-${randomBytes(8).toString('hex')}`
    : path.join(dir, 'inbox.sock')
const record = path.join(dir, 'sessions', `${process.pid}.json`)
const transcript = path.join(dir, 'projects', 'test', `${sessionId}.jsonl`)
mkdirSync(path.dirname(record), { recursive: true })
mkdirSync(path.dirname(transcript), { recursive: true })
writeFileSync(transcript, '')

// Everything the server reads hangs off these; set them before it loads.
process.env.CLAUDE_CONFIG_DIR = dir
process.env.CLAUDE_REMOTE_MCP_LOG = logFile
for (const name of ['CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_REMOTE_MCP_ALLOW', 'CLAUDE_REMOTE_MCP_DENY', 'CLAUDE_REMOTE_MCP_READONLY']) {
  delete process.env[name]
}

const setStatus = status =>
  writeFileSync(
    record,
    JSON.stringify({ pid: process.pid, sessionId, cwd: dir, name: 'fake', status, messagingSocketPath: pipe }),
  )
const append = entry => appendFileSync(transcript, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`)
const say = (text, tools = []) =>
  append({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }, ...tools.map(name => ({ type: 'tool_use', name, id: randomUUID(), input: {} }))],
    },
  })

// The fake inbox: record every user frame and land it in the transcript the
// way the CLI does, so the relay can anchor on it. While `hold` is set, frames
// stay out of the transcript in `held`, as if queued behind earlier work, until
// `pickUp` lands the oldest one.
const delivered = []
let hold = false
const held = []
const pickUp = () => {
  const frame = held.shift()
  append({ type: 'user', origin: { kind: 'peer' }, message: { role: 'user', content: frame.message.content } })
}
const inbox = net.createServer(socket => {
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => (buffer += chunk))
  socket.on('end', () => {
    for (const line of buffer.split('\n').filter(Boolean)) {
      const frame = JSON.parse(line)
      if (frame.type !== 'user') continue
      delivered.push(frame)
      if (hold) {
        held.push(frame)
        continue
      }
      append({ type: 'user', origin: { kind: 'peer' }, message: { role: 'user', content: frame.message.content } })
    }
    socket.end()
  })
})
await new Promise(resolve => inbox.listen(pipe, resolve))
setStatus('busy')

const { createServer } = await import('../dist/server.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
await createServer().connect(serverSide)
const client = new Client({ name: 'relay-check', version: '0.0.1' })
await client.connect(clientSide)

let failed = 0
const check = (ok, what, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}${ok || !detail ? '' : `\n      ${String(detail).split('\n').join('\n      ')}`}`)
}
const call = async (name, args) => {
  const t0 = Date.now()
  const res = await client.callTool({ name, arguments: { session: 'fake', ...args } })
  return { text: res.content[0].text, ms: Date.now() - t0 }
}
const cursorOf = text => /cursor="([^"]+)"/.exec(text)?.[1]
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

try {
  writeFileSync(record, JSON.stringify({ pid: process.pid, sessionId, cwd: dir, name: 'fake', status: 'busy' }))
  const summary = (await call('list_sessions', {})).text
  check(summary.startsWith('1 Claude Code session is running.') && !summary.includes('fake') &&
    summary.includes('direct messaging is unavailable') && summary.includes('t3_thread_send'),
    'voice lists the running count and explains messaging limits', summary)
  const named = (await call('list_sessions', { include_unreachable: true })).text
  check(named.includes('fake') && named.includes('read_transcript'), 'name readable sessions on request', named)
  setStatus('busy')

  // Nothing the client reads may tell it to chain calls or keep its turn open.
  const banned = [/refus/i, /\bchain/i, /YOUR TURN IS NOT OVER/i, /straight away/i, /unbroken/i, /in a loop/i, /call it repeatedly/i, /Repeat that call/i, /keep polling/i]
  const { tools } = await client.listTools()
  const surfaces = [client.getInstructions() ?? '', ...tools.map(t => JSON.stringify(t))].join('\n')
  const hits = banned.filter(re => re.test(surfaces)).map(String)
  check(hits.length === 0, 'instructions and tool descriptions carry no chaining or refusal wording', hits.join(', '))
  check(
    /only call get_reply with the cursor/i.test(surfaces) && /never resend or reword/i.test(surfaces),
    'the guidance says to check with get_reply and never resend or reword a question',
  )

  const quiet = { confirm: false, plain_questions: false }
  const first = await call('send_message', { message: 'What businesses has the acquisition strategy found so far?', ...quiet })
  const cursor = cursorOf(first.text)
  check(delivered.length === 1 && /state=sent/.test(first.text), 'first send_message is delivered', first.text)

  const again = await call('ask', { message: 'Which businesses did the acquisition search turn up?', ...quiet })
  check(delivered.length === 2 && !/REFUSED|ALREADY DELIVERED/.test(again.text), 'a reworded ask while the first is unfinished is delivered', again.text)

  const other = await call('send_message', { message: 'Also list their revenue.', ...quiet })
  check(delivered.length === 3 && /state=(sent|queued)/.test(other.text), 'a different send_message while unfinished is delivered', other.text)

  // An exact repeat, held in the queue: it must not be taken for the earlier copy.
  hold = true
  const repeat = await call('send_message', { message: 'Also list their revenue.', ...quiet })
  check(delivered.length === 4 && /state=(sent|queued)/.test(repeat.text), 'an exact repeat is delivered too: no dedup', repeat.text)
  check(/state=queued/.test(repeat.text), 'the queued repeat is not anchored on the earlier copy', repeat.text)
  hold = false
  pickUp()
  check(
    /only check with get_reply/i.test(repeat.text) && /do not resend or reword/i.test(repeat.text),
    'the send result says to check with get_reply, not to resend',
    repeat.text,
  )

  await sleep(300)
  const log = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const blocked = log.filter(e => /\.(refused|duplicate)$/.test(e.tool))
  check(blocked.length === 0, 'nothing is logged as refused or duplicate', JSON.stringify(blocked))

  // A step lands a second into the call: it must come back then, not at the ceiling.
  setTimeout(() => say('Searching the broker listings.', ['WebSearch']), 1000)
  const step = await call('get_reply', { since: cursorOf(repeat.text), wait_seconds: 15 })
  check(step.ms < 5000 && /state=working/.test(step.text), `get_reply returns on the first new step (${step.ms}ms)`, step.text)
  check(/^SPEAK: .*WebSearch/m.test(step.text) && /ONE MORE CHECK/.test(step.text), 'a step result has a SPEAK line and the one-check directive', step.text)

  const none = await call('get_reply', { since: cursorOf(step.text), wait_seconds: 5 })
  check(!/^SPEAK:/m.test(none.text) && /Nothing new/.test(none.text) && /ONE MORE CHECK/.test(none.text), 'with nothing new it returns quietly, with no SPEAK line', none.text)

  const stop = await call('send_message', { message: 'Stop that.', interrupt: true, ...quiet })
  check(delivered.length === 5 && delivered[4].priority === 'now', 'interrupt=true still goes through', stop.text)

  say('Found three businesses. All done.')
  setStatus('idle')
  const done = await call('get_reply', { since: cursorOf(stop.text), wait_seconds: 15 })
  check(/state=finished/.test(done.text), 'get_reply reports the finish', done.text)

  const next = await call('send_message', { message: 'Now draft an email to the first one.', ...quiet })
  check(delivered.length === 6 && /state=sent/.test(next.text), 'a new instruction after the finish goes through', next.text)

  const soon = await call('ask', { message: 'And the second one?', ...quiet })
  check(delivered.length === 7 && !/REFUSED/.test(soon.text), 'a send right after another goes straight through', soon.text)

  setStatus('busy')
  hold = true
  const queued = await call('send_message', { message: 'Then file the notes.', ...quiet })
  check(delivered.length === 8 && /state=queued/.test(queued.text), 'a send to a busy session is queued', queued.text)
  const queued2 = await call('send_message', { message: 'And update the tracker.', ...quiet })
  check(delivered.length === 9 && /state=queued/.test(queued2.text), 'a second send queues behind it', queued2.text)

  // The first queued prompt is picked up and starts work; the second still waits.
  pickUp()
  await sleep(20) // a turn in the same millisecond as the pickup would read as part of it
  say('Filing the notes now.', ['Write'])
  const firstQueued = await call('get_reply', { since: cursorOf(queued.text), wait_seconds: 5 })
  check(/state=working/.test(firstQueued.text) && /Write/.test(firstQueued.text), 'get_reply on the first cursor reports the first prompt, not "queued"', firstQueued.text)
  const second = await call('get_reply', { since: cursorOf(queued2.text), wait_seconds: 5 })
  check(/state=queued/.test(second.text), 'get_reply on the second cursor still reports it queued', second.text)

  // Two queued copies of the same text: each is matched to its own delivery.
  const same1 = await call('send_message', { message: 'Run the report.', ...quiet })
  const same2 = await call('send_message', { message: 'Run the report.', ...quiet })
  check(/state=queued/.test(same1.text) && /state=queued/.test(same2.text), 'two identical sends both queue', `${same1.text}\n${same2.text}`)
  pickUp() // the second send above
  pickUp() // the first copy
  await sleep(20) // a turn in the same millisecond as the pickup would read as part of it
  say('Running the report.', ['Bash'])
  const copy1 = await call('get_reply', { since: cursorOf(same1.text), wait_seconds: 5 })
  check(/state=working/.test(copy1.text) && /Bash/.test(copy1.text), 'the first copy reports its own work', copy1.text)
  const copy2 = await call('get_reply', { since: cursorOf(same2.text), wait_seconds: 5 })
  check(/state=queued/.test(copy2.text), 'the second copy is not taken for the first copy\'s delivery', copy2.text)

  // Two asks queued behind busy work each get their own cursor and stay apart.
  const askA = await call('ask', { message: 'How is part A going?', timeout_seconds: 5, ...quiet })
  const askB = await call('ask', { message: 'How is part B going?', timeout_seconds: 5, ...quiet })
  check(
    /state=queued/.test(askA.text) && /state=queued/.test(askB.text) && cursorOf(askA.text) !== cursorOf(askB.text),
    'two queued asks report queued, each with its own cursor',
    `${askA.text}\n${askB.text}`,
  )
  pickUp() // the second copy
  pickUp() // ask A
  await sleep(20) // a turn in the same millisecond as the pickup would read as part of it
  say('Part A is done.', ['Read'])
  const partA = await call('get_reply', { since: cursorOf(askA.text), wait_seconds: 5 })
  check(/state=working/.test(partA.text) && /Read/.test(partA.text), 'get_reply on the first ask reports its work', partA.text)
  const partB = await call('get_reply', { since: cursorOf(askB.text), wait_seconds: 5 })
  check(/state=queued/.test(partB.text), 'get_reply on the second ask still reports it queued', partB.text)

  // Sends in the same moment still get distinct cursors.
  const [c1, c2] = await Promise.all([
    call('send_message', { message: 'Check item one.', ...quiet }),
    call('send_message', { message: 'Check item two.', ...quiet }),
  ])
  check(cursorOf(c1.text) !== cursorOf(c2.text), 'simultaneous sends get distinct cursors', `${c1.text}\n${c2.text}`)
  hold = false

  // A session that belongs to a T3 thread is reached through T3, not the socket.
  const t3Db = path.join(dir, 'state.sqlite')
  const db = new (await import('node:sqlite')).DatabaseSync(t3Db)
  db.exec('create table orchestration_v2_projection_provider_threads (thread_id text, payload_json text)')
  db.prepare('insert into orchestration_v2_projection_provider_threads values (?, ?)').run(
    'mcp:boss',
    JSON.stringify({ nativeThreadRef: { nativeId: sessionId } }),
  )
  db.close()
  const cli = path.join(dir, 'fake-t3.mjs')
  writeFileSync(
    cli,
    `#!${process.execPath}
import { appendFileSync } from 'node:fs'
let text = ''
for await (const chunk of process.stdin) text += chunk
appendFileSync(${JSON.stringify(transcript)}, JSON.stringify({ type: 'user', promptSource: 'sdk', timestamp: new Date().toISOString(),
  message: { role: 'user', content: [{ type: 'text', text: '[T3 Code: header]\\n\\n' + text }] } }) + '\\n')
console.log('{"ok":true}')
`,
    { mode: 0o755 },
  )
  process.env.T3_STATE_DB = t3Db
  process.env.T3_CLI = cli
  const socketCount = delivered.length
  const viaT3 = await call('send_message', { message: 'Line one.\nLine two.', ...quiet })
  check(
    /state=sent/.test(viaT3.text) && delivered.length === socketCount,
    'a T3 thread session is sent through T3 and anchored',
    viaT3.text,
  )
  const cut = await call('send_message', { message: 'Stop.', interrupt: true, ...quiet })
  check(/Nothing was sent/.test(cut.text), 'interrupt on a T3 thread is refused, not dropped', cut.text)

  // An open question: the message is its answer, sent without the relay notes.
  append({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'q1',
      input: { questions: [{ question: 'Reboot now?', header: 'r', options: [{ label: 'Yes' }, { label: 'No' }] }] } }] },
  })
  const answer = await call('send_message', { message: 'Yes' })
  check(/went in as the answer/.test(answer.text) && !/state=queued/.test(answer.text), 'a message to a waiting T3 thread is reported as its answer', answer.text)
  append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q1', content: 'Yes' }] } })

  // Two threads answer to the spoken name, one of them asleep: ask, never pick.
  const two = new (await import('node:sqlite')).DatabaseSync(t3Db)
  two.exec(`create table projection_projects (project_id text, title text);
    create table orchestration_v2_projection_threads (thread_id text, project_id text, title text, updated_at text,
      archived_at text, deleted_at text, payload_json text);
    create table orchestration_v2_projection_runs (thread_id text, ordinal integer, status text);
    create table orchestration_v2_projection_runtime_requests (thread_id text, status text);`)
  for (const [id, title] of [['mcp:a', 'fake manager'], ['mcp:b', 'manager-fake']]) {
    two.prepare("insert into orchestration_v2_projection_threads values (?, 'p', ?, '2026', null, null, ?)").run(id, title,
      JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: null }))
  }
  two.close()
  const which = await call('send_message', { session: 'the fake manager', message: 'Hello.', ...quiet })
  check(/matches several threads/.test(which.text), 'a name two managers answer to sends nothing and asks which', which.text)

  // A send T3 is slow with is not called delivered, and a late failure is reported.
  writeFileSync(cli, `#!${process.execPath}\nsetTimeout(() => process.exit(1), 2500)\nprocess.stdin.resume()\n`, { mode: 0o755 })
  process.env.T3_CLI_TIMEOUT_MS = '500'
  const slow = await call('send_message', { message: 'Slow one.', ...quiet })
  check(/state=pending/.test(slow.text) && !/delivered/i.test(slow.text), 'a slow T3 send is pending, not delivered', slow.text)
  await sleep(3500)
  const after = await call('get_reply', { since: cursorOf(slow.text), wait_seconds: 5 })
  check(/state=failed/.test(after.text), 'a late T3 failure is reported by get_reply', after.text)
} finally {
  await client.close()
  inbox.close()
  rmSync(dir, { recursive: true, force: true })
}

console.log(failed === 0 ? 'ok - relay pacing, every send delivered' : `${failed} failing`)
process.exit(failed === 0 ? 0 : 1)
