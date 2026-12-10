#!/usr/bin/env node
// Check for the T3 Code thread tools, run against a fake T3 CLI and a temp
// copy of T3's state database, so it needs no live T3:
//   - names resolve to ids, and the SPEAK line carries names, not ids;
//   - reads (list, show) come from the database and never wait on the CLI;
//   - a write the CLI is slow with returns pending, is not cut off, and its
//     late outcome is logged;
//   - the message only ever travels on stdin, byte for byte, never on a
//     cmd.exe command line; a title with spaces stays one argument;
//   - a worktree start takes a second call with a one-time code;
//   - read-only mode refuses start and send; every call is logged.
//
//   npm run build && node scripts/check-t3.mjs
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dir = mkdtempSync(path.join(os.tmpdir(), 't3-check-'))
const logFile = path.join(dir, 'calls.log')
const callsFile = path.join(dir, 'cli-calls.jsonl')
const dbFile = path.join(dir, 'statev2.sqlite')

// The fake CLI: records argv and stdin, prints canned JSON after the crashpad
// noise line the real one prints.
const fakeJs = path.join(dir, 'fake-t3.mjs')
writeFileSync(
  fakeJs,
  `import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
let stdin = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) stdin += chunk
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, stdin }) + '\\n')
console.log('[1210/205634.823:ERROR:third_party\\\\crashpad\\\\registration_protocol_win.cc:108] CreateFile: noise')
const delay = Number(process.env.T3_FAKE_DELAY_MS || 0)
if (delay) await new Promise(resolve => setTimeout(resolve, delay))
const [group, verb] = args
const last = args.at(-1)
if (group === 'thread' && verb === 'list') {
  console.log(JSON.stringify([
    { threadId: 'thr-a1', title: 'Fix login bug', status: 'running', settled: false, parentThreadId: null },
    { threadId: 'thr-a2', title: 'Write release notes', status: 'completed', settled: false, parentThreadId: null },
    { threadId: 'thr-child', title: 'A delegate', status: 'running', settled: false, parentThreadId: 'thr-a1' },
  ]))
} else if (group === 'thread' && verb === 'start') {
  if (process.env.T3_FAKE_START_PLAIN) console.log('Started a thread.')
  else console.log(JSON.stringify({ threadId: 'thr-new' }))
} else if (group === 'thread' && verb === 'send') {
  if (args.includes('missing:thread')) { console.log('Thread missing:thread was not found.'); process.exit(1) }
  console.log(JSON.stringify({ ok: true }))
} else if (group === 'thread' && verb === 'show') {
  console.log(JSON.stringify({
    thread: { threadId: last, title: 'Fix login bug', status: 'completed', pendingRequestCount: 0 },
    messages: [
      { role: 'user', text: 'fix the login bug' },
      { role: 'assistant', text: '**Fixed** the login bug \u2014 tests pass.\\nDetails follow.' },
      { role: 'user', text: 'thanks' },
      { role: 'user', text: 'one more thing' },
    ],
    error: null,
  }))
} else {
  console.log('unknown command'); process.exit(1)
}
`,
)
let fakeCli
if (process.platform === 'win32') {
  fakeCli = path.join(dir, 'fake-t3.cmd')
  writeFileSync(fakeCli, `@"${process.execPath}" "${fakeJs}" %*\r\n`)
} else {
  fakeCli = path.join(dir, 'fake-t3')
  writeFileSync(fakeCli, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, { mode: 0o755 })
}

// A state database with the tables and columns the relay reads.
{
  const db = new DatabaseSync(dbFile)
  db.exec(`
    create table projection_projects (project_id text, title text, workspace_root text, deleted_at text, archived_at text);
    create table orchestration_v2_projection_threads (thread_id text, project_id text, title text, updated_at text,
      archived_at text, deleted_at text, payload_json text);
    create table orchestration_v2_projection_runs (run_id text, thread_id text, ordinal integer, status text);
    create table orchestration_v2_projection_runtime_requests (runtime_request_id text, thread_id text, status text);
    create table orchestration_v2_projection_messages (message_id text, thread_id text, role text, created_at text,
      payload_json text);
  `)
  const project = db.prepare('insert into projection_projects values (?, ?, ?, null, null)')
  project.run('11111111-1111-4111-8111-111111111111', 'Alpha App', path.join(dir, 'git', 'alpha-app'))
  project.run('22222222-2222-4222-8222-222222222222', 'Beta Site', path.join(dir, 'git', 'beta'))
  const thread = db.prepare('insert into orchestration_v2_projection_threads values (?, ?, ?, ?, null, null, ?)')
  const top = JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: null })
  thread.run('thr-a1', '11111111-1111-4111-8111-111111111111', 'Fix login bug', '2026-12-10T10:00:03Z', top)
  thread.run('thr-a2', '11111111-1111-4111-8111-111111111111', 'Write release notes', '2026-12-10T10:00:02Z', top)
  thread.run('thr-b1', '22222222-2222-4222-8222-222222222222', 'Redesign homepage', '2026-12-10T10:00:01Z', top)
  thread.run('thr-settled', '22222222-2222-4222-8222-222222222222', 'Old work', '2026-12-10T09:00:00Z',
    JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: '2026-12-09T00:00:00Z' }))
  thread.run('thr-sub', '22222222-2222-4222-8222-222222222222', 'A subagent', '2026-12-10T10:00:04Z',
    JSON.stringify({ lineage: { relationshipToParent: 'delegate' }, settledAt: null }))
  const run = db.prepare('insert into orchestration_v2_projection_runs values (?, ?, ?, ?)')
  run.run('r1', 'thr-a1', 1, 'completed')
  run.run('r2', 'thr-a1', 2, 'running')
  run.run('r3', 'thr-a2', 1, 'completed')
  run.run('r4', 'thr-b1', 1, 'running')
  db.prepare("insert into orchestration_v2_projection_runtime_requests values ('q1', 'thr-b1', 'pending')").run()
  db.prepare("insert into orchestration_v2_projection_runtime_requests values ('q2', 'thr-a2', 'resolved')").run()
  const msg = db.prepare('insert into orchestration_v2_projection_messages values (?, ?, ?, ?, ?)')
  const add = (n, role, text, kind = 'text') =>
    msg.run(`m${n}`, 'thr-a2', role, `2026-12-10T10:00:0${n}Z`, JSON.stringify({ id: `message:provider:x%3A${kind}%3A0`, role, text }))
  add(1, 'user', 'write the release notes')
  add(2, 'assistant', '**Done** \u2014 notes are in RELEASE.md.\nMore detail below.')
  add(3, 'assistant', 'Thinking about whether to add more.', 'thinking')
  add(4, 'user', 'thanks')
  add(5, 'user', 'one more thing')
  db.close()
}

process.env.T3_CLI = fakeCli
process.env.T3_STATE_DB = dbFile
process.env.CLAUDE_REMOTE_MCP_LOG = logFile
delete process.env.CLAUDE_REMOTE_MCP_READONLY

const { createServer } = await import('../dist/server.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
await createServer().connect(serverSide)
const client = new Client({ name: 't3-check', version: '0.0.1' })
await client.connect(clientSide)

let failed = 0
const check = (ok, what, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}${ok || !detail ? '' : `\n      ${String(detail).split('\n').join('\n      ')}`}`)
}
const call = async (name, args) => {
  const res = await client.callTool({ name, arguments: args })
  return { text: res.content[0].text, isError: res.isError === true }
}
const cliCalls = () =>
  existsSync(callsFile)
    ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    : []
const lastCli = () => cliCalls().at(-1)
const speakOf = text => /^SPEAK: (.*)$/m.exec(text)?.[1] ?? ''

try {
  // List across every project: from the database, no CLI call.
  const all = await call('t3_thread_list', {})
  const allSpeak = speakOf(all.text)
  check(
    /3 open threads/.test(allSpeak) && /Fix login bug \(working, Alpha App\)/.test(allSpeak) && /Redesign homepage \(needs an answer, Beta Site\)/.test(allSpeak),
    'list across projects names the open top-level threads with status and project',
    all.text,
  )
  check(!/thr-|1111|2222/.test(allSpeak), 'the spoken line carries no ids', allSpeak)
  check(!/Old work|A subagent/.test(all.text), 'settled threads and child threads are left out', all.text)
  check(/needs an answer/.test(allSpeak) && !/Write release notes \(needs/.test(allSpeak), 'only a pending request reads as needing an answer', allSpeak)

  // List one project, by its folder name.
  const one = await call('t3_thread_list', { project: 'alpha-app' })
  check(/2 open threads in Alpha App: Fix login bug \(working\); Write release notes \(done\)/.test(speakOf(one.text)), 'per-project list speaks its threads by name', one.text)
  check(cliCalls().length === 0, 'listing makes no CLI call')

  const nope = await call('t3_thread_list', { project: 'gamma' })
  check(nope.isError && /No T3 project is called "gamma"/.test(nope.text) && /Alpha App/.test(nope.text), 'an unknown project is an error naming the real ones', nope.text)

  // Start without a worktree: message on stdin, `-` as the argument, title one argument.
  const message = 'Fix "quotes" & pipes | 100% ^caret <tags> !bang\nsecond line'
  const started = await call('t3_thread_start', { project: 'Alpha App', message, title: 'Budget review' })
  const startCall = lastCli()
  check(started.text.includes('state=started thread=thr-new') && /Started "Budget review" in Alpha App/.test(started.text), 'start returns the new thread and a spoken line', started.text)
  check(startCall?.stdin === message, 'the message reaches the CLI byte-identical on stdin', JSON.stringify(startCall))
  check(
    startCall?.args.at(-1) === '-' && startCall?.args.includes('Budget review') && !startCall?.args.some(a => a.includes('quotes')),
    'the CLI gets "-" for the message, and the title as one argument',
    JSON.stringify(startCall?.args),
  )

  // A title ending in a backslash cannot escape its closing quote.
  await call('t3_thread_start', { project: 'Alpha App', message: 'x', title: 'Notes\\' })
  const slashCall = lastCli()
  check(
    slashCall?.args.includes('Notes') && slashCall?.args.at(-1) === '-' && slashCall?.args.at(-2) === '11111111-1111-4111-8111-111111111111',
    'a title ending in a backslash loses it and stays one argument',
    JSON.stringify(slashCall?.args),
  )

  // Start output with no id: no guessed id is reported.
  process.env.T3_FAKE_START_PLAIN = '1'
  const plain = await call('t3_thread_start', { project: 'Alpha App', message: 'x', title: 'Plain start' })
  delete process.env.T3_FAKE_START_PLAIN
  check(
    /\[t3 state=started\]/.test(plain.text) && !/Started a thread/.test(plain.text) && /t3_thread_list/.test(plain.text),
    'start output with no id reports started without an id and points to the list',
    plain.text,
  )

  // A value starting with "-" could be read as a flag.
  const dash = await call('t3_thread_start', { project: 'Alpha App', message: 'x', worktree: '-rf' })
  check(dash.isError && /worktree base/.test(dash.text), 'a value starting with "-" is refused', dash.text)

  // Worktree: the first call starts nothing.
  const before = cliCalls().length
  const ask = await call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main' })
  const code = /code=([0-9a-f]+)/.exec(ask.text)?.[1]
  check(/state=confirm_worktree/.test(ask.text) && code && /Say yes to confirm/.test(ask.text), 'a worktree start asks first and returns a code', ask.text)
  check(cliCalls().length === before, 'the asking call does not run the CLI')

  const wrong = await call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main', confirm: 'deadbeef' })
  check(wrong.isError && cliCalls().length === before, 'a wrong code is refused and starts nothing', wrong.text)

  const changed = await call('t3_thread_start', { project: 'Alpha App', message: 'something else', worktree: 'main', confirm: code })
  check(changed.isError && /different start/.test(changed.text) && cliCalls().length === before, 'a code given with different arguments is refused', changed.text)

  const ask2 = await call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main' })
  const code2 = /code=([0-9a-f]+)/.exec(ask2.text)?.[1]
  const [yes, twice] = await Promise.all([
    call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main', confirm: code2 }),
    call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main', confirm: code2 }),
  ])
  const worktreeCalls = cliCalls().filter(c => c.args.includes('--worktree'))
  check(
    [yes, twice].filter(r => /state=started/.test(r.text)).length === 1 && worktreeCalls.length === 1,
    'the right code starts the thread once; the same code used twice at once is refused the second time',
    `${yes.text}\n---\n${twice.text}`,
  )
  check(worktreeCalls[0]?.args.join(' ').includes('--worktree main'), 'the confirmed start passes --worktree <base>', JSON.stringify(worktreeCalls[0]?.args))

  // Send by title, and by an id the database does not know.
  const sent = await call('t3_thread_send', { thread: 'login bug', message })
  check(
    /Sent to Fix login bug\. It's busy/.test(sent.text) &&
      JSON.stringify(lastCli()?.args) === JSON.stringify(['thread', 'send', '--json', 'thr-a1', '-']) &&
      lastCli()?.stdin === message,
    'send resolves a title, says the thread is busy, and passes the message on stdin',
    `${sent.text}\n${JSON.stringify(lastCli())}`,
  )
  const byId = await call('t3_thread_send', { thread: 'mcp:not-in-db', message: 'hi' })
  check(/state=sent thread=mcp:not-in-db/.test(byId.text) && lastCli()?.args.includes('mcp:not-in-db'), 'an id goes straight to the CLI without a database match', byId.text)
  const missing = await call('t3_thread_send', { thread: 'missing:thread', message: 'hi' })
  check(missing.isError && /was not found/.test(missing.text), "a CLI failure comes back as an error with the CLI's message", missing.text)
  // Titles with colons, and a non-Latin title, are matched by name.
  {
    const db = new DatabaseSync(dbFile)
    const top = JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: null })
    const thread = db.prepare('insert into orchestration_v2_projection_threads values (?, ?, ?, ?, null, null, ?)')
    thread.run('thr-c1', '22222222-2222-4222-8222-222222222222', 'Review: PR 4', '2026-12-10T08:00:03Z', top)
    thread.run('thr-c2', '22222222-2222-4222-8222-222222222222', 'bug:triage', '2026-12-10T08:00:02Z', top)
    thread.run('thr-c3', '22222222-2222-4222-8222-222222222222', '設計レビュー', '2026-12-10T08:00:01Z', top)
    db.close()
  }
  const spaced = await call('t3_thread_send', { thread: 'Review: PR 4', message: 'hi' })
  check(!spaced.isError && /Sent to Review: PR 4/.test(spaced.text) && lastCli()?.args.includes('thr-c1'), 'a colon title with a space is found by name', spaced.text)
  const tight = await call('t3_thread_send', { thread: 'bug:triage', message: 'hi' })
  check(!tight.isError && lastCli()?.args.includes('thr-c2'), 'a colon title with no space is found by name, not sent as an id', `${tight.text}
${JSON.stringify(lastCli())}`)
  const tightShow = await call('t3_thread_show', { thread: 'bug:triage' })
  check(!tightShow.isError && /SPEAK: bug:triage/.test(tightShow.text), 'show finds a colon title by name', tightShow.text)
  const kanji = await call('t3_thread_send', { thread: '設計レビュー', message: 'hi' })
  check(!kanji.isError && lastCli()?.args.includes('thr-c3'), 'a non-Latin title is found by name', kanji.text)

  const ambiguous = await call('t3_thread_send', { thread: 'e', message: 'hi' })
  check(ambiguous.isError && /several threads/.test(ambiguous.text), 'an ambiguous title is an error naming the candidates', ambiguous.text)

  // Show, from the database: the last reply behind newer user messages, never its thinking.
  const showCalls = cliCalls().length
  const shown = await call('t3_thread_show', { thread: 'release notes', messages: 2 })
  check(
    /SPEAK: Write release notes is done\. Last reply: Done - notes are in RELEASE\.md\.$/m.test(shown.text),
    'show speaks the status and the last reply, plain and on one line',
    shown.text,
  )
  check(!/Thinking about/.test(shown.text), 'show leaves the thinking out', shown.text)
  check(/\[user\] thanks/.test(shown.text) && /\[user\] one more thing/.test(shown.text) && !/\[assistant\]/.test(shown.text), 'show lists only the requested number of recent messages', shown.text)
  check(cliCalls().length === showCalls, 'show of a thread the database knows makes no CLI call')
  const quiet = await call('t3_thread_show', { thread: 'Redesign homepage' })
  check(/SPEAK: Redesign homepage needs an answer\. No reply yet\./.test(quiet.text), 'show reports a pending question and no reply yet', quiet.text)

  // Show for an id the database does not know asks the CLI.
  const viaCli = await call('t3_thread_show', { thread: 'mcp:elsewhere' })
  check(
    JSON.stringify(lastCli()?.args) === JSON.stringify(['thread', 'show', '--messages', '50', '--json', 'mcp:elsewhere']) &&
      /Last reply: Fixed the login bug - tests pass\./.test(viaCli.text),
    'show for an unknown id reads a 50-message window from the CLI',
    `${viaCli.text}\n${JSON.stringify(lastCli())}`,
  )

  // A slow CLI: the write returns pending inside the cap and still lands.
  process.env.T3_CLI_TIMEOUT_MS = '1500'
  process.env.T3_FAKE_DELAY_MS = '3000'
  const t0 = Date.now()
  const slow = await call('t3_thread_send', { thread: 'Fix login bug', message: 'slow one' })
  const slowMs = Date.now() - t0
  delete process.env.T3_CLI_TIMEOUT_MS
  delete process.env.T3_FAKE_DELAY_MS
  check(!slow.isError && /state=pending/.test(slow.text) && /still on its way/.test(slow.text) && slowMs < 2500, `a slow send returns pending at the cap (${slowMs}ms)`, slow.text)
  // The fake CLI sleeps 3 s after node starts; a loaded machine adds more, so wait for the entry.
  let lateLog
  for (let waited = 0; !lateLog && waited < 20_000; waited += 250) {
    await new Promise(resolve => setTimeout(resolve, 250))
    lateLog = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(e => e.tool === 't3_thread_send.late')
  }
  check(lastCli()?.stdin === 'slow one' && lateLog?.ok === true, 'the slow send was not cut off, and its outcome is logged late', JSON.stringify(lateLog))

  // Read-only refuses writes but still reads.
  process.env.CLAUDE_REMOTE_MCP_READONLY = '1'
  const callsBefore = cliCalls().length
  const roStart = await call('t3_thread_start', { project: 'Alpha App', message: 'x' })
  const roSend = await call('t3_thread_send', { thread: 'Fix login bug', message: 'x' })
  const roList = await call('t3_thread_list', {})
  check(roStart.isError && roSend.isError && /read-only/.test(roStart.text) && cliCalls().length === callsBefore, 'read-only refuses start and send without running the CLI')
  check(!roList.isError, 'read-only still lists')
  delete process.env.CLAUDE_REMOTE_MCP_READONLY

  await new Promise(resolve => setTimeout(resolve, 300))
  const log = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const tools = new Set(log.map(e => e.tool))
  check(
    ['t3_thread_list', 't3_thread_list.result', 't3_thread_start.result', 't3_thread_send.result', 't3_thread_send.error', 't3_thread_show.result'].every(t => tools.has(t)),
    'calls, results and errors are logged',
    [...tools].join(', '),
  )
} finally {
  await client.close()
  rmSync(dir, { recursive: true, force: true })
}

console.log(failed === 0 ? 'ok - T3 thread tools' : `${failed} failing`)
process.exit(failed === 0 ? 0 : 1)
