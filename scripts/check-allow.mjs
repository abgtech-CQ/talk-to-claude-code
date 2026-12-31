#!/usr/bin/env node
// Check the session allow list: names and ids, plus the T3 threads file matched
// by thread id through T3's state database.
//
//   npm run build && node scripts/check-allow.mjs
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dir = mkdtempSync(path.join(os.tmpdir(), 'allow-check-'))
const dbFile = path.join(dir, 'statev2.sqlite')
const file = path.join(dir, 'managers.txt')
const db = new DatabaseSync(dbFile)
db.exec('create table orchestration_v2_projection_provider_threads (thread_id text, payload_json text)')
const add = db.prepare('insert into orchestration_v2_projection_provider_threads values (?, ?)')
for (const [thread, session] of [['mcp:launch:manager', 'sess-manager'], ['mcp:worker', 'sess-worker'], ['mcp:late', 'sess-late']]) {
  add.run(thread, JSON.stringify({ nativeThreadRef: { nativeId: session } }))
}
db.close()
writeFileSync(file, '# managers\nmcp:launch:manager # Manager - A\n')

process.env.T3_STATE_DB = dbFile
for (const name of Object.keys(process.env)) if (name.startsWith('CLAUDE_REMOTE_MCP_') || name === 'CLAUDE_CODE_MESSAGING_SOCKET') delete process.env[name]
const { t3StateDb } = await import('../dist/t3.js')
const { assertWritable } = await import('../dist/policy.js')

let failed = 0
const allowed = async (sessionId, name, expected, what) => {
  const got = await assertWritable({ sessionId, name, pid: 1, label: name }).then(() => true, () => false)
  if (got !== expected) failed++
  console.log(`${got === expected ? 'ok' : 'FAIL'} - ${what}`)
}
try {
  if (t3StateDb() !== dbFile) throw new Error('the check is not reading its own database')
  await allowed('sess-worker', 'worker', true, 'no list configured: everything accepted')
  process.env.CLAUDE_REMOTE_MCP_ALLOW_THREADS_FILE = file
  await allowed('sess-manager', 'any new name', true, 'a listed thread is accepted whatever it is called')
  await allowed('sess-worker', 'Manager - A', false, 'an unlisted thread is refused, even under a listed title')
  await allowed('sess-unknown', 'x', false, 'a session with no T3 thread is refused')
  await allowed('sess-late', 'late', false, 'not listed yet')
  writeFileSync(file, 'mcp:late\n')
  await allowed('sess-late', 'late', true, 'an edit to the file applies at once')
  await allowed('sess-manager', 'm', false, 'a removed entry is refused at once')
  process.env.CLAUDE_REMOTE_MCP_ALLOW_THREADS_FILE = path.join(dir, 'missing')
  await allowed('sess-manager', 'm', false, 'an unreadable file allows nothing')
  process.env.CLAUDE_REMOTE_MCP_ALLOW = 'sess-worker'
  await allowed('sess-worker', 'w', true, 'the name and id list still works')

  const { pick, say } = await import('../dist/t3.js')
  const spoken = say("Nothing after [Master-Orchestrator](t3-thread://v2/ab-12/mcp:e08f)'s order, see https://x.test/a/b.")
  if (spoken !== "Nothing after Master-Orchestrator's order, see a link.") failed++
  console.log(`${spoken === "Nothing after Master-Orchestrator's order, see a link." ? 'ok' : 'FAIL'} - a link is spoken as its text`)
  const bare = say(`Started mcp:3907144c-06a7-469f-9bbe-3eddfdcdc4d1 and mcp:launch:${'ab'.repeat(32)} at 10:30.`)
  if (bare !== 'Started an id and an id at 10:30.') failed++
  console.log(`${bare === 'Started an id and an id at 10:30.' ? 'ok' : 'FAIL'} - a bare id is not read out`)
  const titles = ['Master-Orchestrator', 'Manager - Ollie', 'rememberwren manager', 'manager-rememberwren', 'Manager - Rarechange', 'where2hunt manager', 'Ollie V2 Review']
  for (const [said, want] of [
    ['the Ollie manager', 'Manager - Ollie'],
    ['Olly manager', 'Manager - Ollie'],
    ['Olly', 'Manager - Ollie'],
    ['the Olly thread', 'Manager - Ollie'],
    ['rare manager', 'Manager - Rarechange'],
    ['rem manager', undefined],
    ['rare change manager', 'Manager - Rarechange'],
    ['master thread', 'Master-Orchestrator'],
    ['where to hunt manager', 'where2hunt manager'],
    ['where 2 hunt manager', 'where2hunt manager'],
    ['where to hunt', 'where2hunt manager'],
    ['Ollie V2', 'Ollie V2 Review'],
    ['the master orchestrator', 'Master-Orchestrator'],
    ['manager-rememberwren', 'manager-rememberwren'],
    ['remember wren manager', undefined],
  ]) {
    const got = pick(titles, said, t => [t])
    const ok = got.match === want && (want !== undefined || got.candidates.length === 2)
    if (!ok) failed++
    console.log(`${ok ? 'ok' : 'FAIL'} - "${said}" ${want ? `is ${want}` : 'asks which'}`)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
process.exit(failed === 0 ? 0 : 1)
