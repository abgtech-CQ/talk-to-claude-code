#!/usr/bin/env node
// Regression check for how the relay paces a voice client, run against a fake
// session so it needs no live Claude Code:
//   - get_reply returns on the first new step, and quietly when there is none,
//     and nothing tells the client to chain calls or hold its turn open;
//   - ask and send_message refuse a new send, whatever its wording, while the
//     relay's previous send is unfinished and under ten minutes old, and log
//     the refusal; an older send no longer blocks;
//   - interrupt=true and a send after the session finished still go through,
//     including after a send that was queued when it went out.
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
// way the CLI does, so the relay can anchor on it. With `holdNext` set, the
// next frame stays out of the transcript, as if queued behind earlier work.
const delivered = []
let holdNext = false
const inbox = net.createServer(socket => {
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => (buffer += chunk))
  socket.on('end', () => {
    for (const line of buffer.split('\n').filter(Boolean)) {
      const frame = JSON.parse(line)
      if (frame.type !== 'user') continue
      delivered.push(frame)
      if (holdNext) {
        holdNext = false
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
  // Nothing the client reads may tell it to chain calls or keep its turn open.
  const banned = [/\bchain/i, /YOUR TURN IS NOT OVER/i, /straight away/i, /unbroken/i, /in a loop/i, /call it repeatedly/i, /Repeat that call/i, /keep polling/i]
  const { tools } = await client.listTools()
  const surfaces = [client.getInstructions() ?? '', ...tools.map(t => JSON.stringify(t))].join('\n')
  const hits = banned.filter(re => re.test(surfaces)).map(String)
  check(hits.length === 0, 'instructions and tool descriptions carry no chaining wording', hits.join(', '))

  const quiet = { confirm: false, plain_questions: false }
  const first = await call('send_message', { message: 'What businesses has the acquisition strategy found so far?', ...quiet })
  const cursor = cursorOf(first.text)
  check(delivered.length === 1 && /state=sent/.test(first.text), 'first send_message is delivered', first.text)

  const again = await call('ask', { message: 'Which businesses did the acquisition search turn up?', ...quiet })
  check(delivered.length === 1, 'a reworded ask while the first is unfinished sends nothing', again.text)
  check(/^SPEAK: /m.test(again.text) && again.text.includes(`since="${cursor}"`), 'the refusal gives a SPEAK line and the get_reply cursor', again.text)

  const other = await call('send_message', { message: 'Also list their revenue.', ...quiet })
  check(delivered.length === 1 && other.text.includes(`since="${cursor}"`), 'a different send_message while unfinished is refused too', other.text)

  await sleep(300)
  const log = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const refusals = log.filter(e => e.tool === 'ask.refused' || e.tool === 'send_message.refused')
  check(
    refusals.length === 2 && refusals.every(e => typeof e.durationMs === 'number' && e.session && e.message === undefined),
    'refusals are logged with session and duration, without the message text',
    JSON.stringify(refusals),
  )

  // A step lands a second into the call: it must come back then, not at the ceiling.
  setTimeout(() => say('Searching the broker listings.', ['WebSearch']), 1000)
  const step = await call('get_reply', { since: cursor, wait_seconds: 15 })
  check(step.ms < 5000 && /state=working/.test(step.text), `get_reply returns on the first new step (${step.ms}ms)`, step.text)
  check(/^SPEAK: .*WebSearch/m.test(step.text) && /ONE MORE CHECK/.test(step.text), 'a step result has a SPEAK line and the one-check directive', step.text)

  const none = await call('get_reply', { since: cursorOf(step.text), wait_seconds: 5 })
  check(!/^SPEAK:/m.test(none.text) && /Nothing new/.test(none.text) && /ONE MORE CHECK/.test(none.text), 'with nothing new it returns quietly, with no SPEAK line', none.text)

  const stop = await call('send_message', { message: 'Stop that.', interrupt: true, ...quiet })
  check(delivered.length === 2 && delivered[1].priority === 'now', 'interrupt=true still goes through', stop.text)

  say('Found three businesses. All done.')
  setStatus('idle')
  const done = await call('get_reply', { since: cursorOf(stop.text), wait_seconds: 15 })
  check(/state=finished/.test(done.text), 'get_reply reports the finish', done.text)

  const next = await call('send_message', { message: 'Now draft an email to the first one.', ...quiet })
  check(delivered.length === 3 && /state=sent/.test(next.text), 'a new instruction after the finish goes through', next.text)

  const soon = await call('ask', { message: 'And the second one?', ...quiet })
  check(delivered.length === 3 && /^SPEAK: /m.test(soon.text), 'a send right after another, while the session still reads idle, is refused', soon.text)

  say('Drafted it.')
  const drafted = await call('get_reply', { since: cursorOf(next.text), wait_seconds: 15 })
  check(/state=finished/.test(drafted.text), 'get_reply reports that one finished too', drafted.text)

  // A prompt queued behind earlier work, which then runs and finishes without
  // another check: the next request must not be refused.
  setStatus('busy')
  holdNext = true
  const queued = await call('send_message', { message: 'Then file the notes.', ...quiet })
  check(delivered.length === 4 && /state=queued/.test(queued.text), 'a send to a busy session is queued', queued.text)
  setStatus('idle')
  await sleep(12_500)
  const after = await call('send_message', { message: 'Now book a call with them.', ...quiet })
  check(delivered.length === 5 && /state=sent/.test(after.text), 'once the queued prompt is done and the session idle, a new send goes through', after.text)

  // A session that stays busy may never be seen to finish: a send older than
  // the window must stop blocking, while a fresh one still blocks.
  setStatus('busy')
  const fresh = await call('ask', { message: 'Is the call booked?', ...quiet })
  check(delivered.length === 5 && /^SPEAK: .*still working on your last request/m.test(fresh.text), 'a fresh unfinished send still blocks a new one', fresh.text)
  const realNow = Date.now
  let late
  try {
    Date.now = () => realNow() + 11 * 60_000
    late = await call('send_message', { message: 'What else is on the list today?', ...quiet })
  } finally {
    Date.now = realNow
  }
  check(delivered.length === 6 && !/REFUSED/.test(late.text), 'a send older than the window no longer blocks, though the session is still busy', late.text)
  const afterLate = await call('ask', { message: 'And after that?', ...quiet })
  check(delivered.length === 6 && /REFUSED/.test(afterLate.text), 'the send that got through blocks the next one in turn', afterLate.text)
} finally {
  await client.close()
  inbox.close()
  rmSync(dir, { recursive: true, force: true })
}

console.log(failed === 0 ? 'ok - relay pacing and resend guard' : `${failed} failing`)
process.exit(failed === 0 ? 0 : 1)
