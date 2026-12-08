#!/usr/bin/env node
// Checks the voice-mode timing budget: every tool call must return in under 20s,
// and writes outside CLAUDE_REMOTE_MCP_ALLOW must be refused.
//
//   CLAUDE_REMOTE_MCP_ALLOW=voice-test node scripts/e2e-timing.mjs voice-test <blocked-session>
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const [target, blocked] = process.argv.slice(2)
if (!target || !blocked) {
  console.error('usage: node scripts/e2e-timing.mjs <allowed-session> <blocked-session>')
  process.exit(1)
}
const LIMIT_MS = 20_000

const client = new Client({ name: 'timing-probe', version: '0.0.1' })
await client.connect(
  new StdioClientTransport({
    command: 'node',
    args: [path.join(root, 'dist', 'index.js')],
    env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: '' },
  }),
)

let worst = 0
let failed = false
const call = async (name, args) => {
  const t0 = Date.now()
  const res = await client.callTool({ name, arguments: args })
  const ms = Date.now() - t0
  worst = Math.max(worst, ms)
  const over = ms >= LIMIT_MS
  if (over) failed = true
  const out = res.content[0].text
  console.log(`${name.padEnd(14)} ${String(ms).padStart(6)}ms ${over ? 'OVER LIMIT' : 'ok'}  ${out.split('\n')[0].slice(0, 110)}`)
  return out
}

// 1. A write to a session outside the allow list must be refused.
const refused = await call('send_message', { session: blocked, message: 'policy check: this must be refused' })
if (!/not allowed|refus|read-only|denied|ALLOW/i.test(refused)) {
  console.log('POLICY FAIL: write to a blocked session was not refused')
  failed = true
} else console.log('policy        refused as expected')

// 2. set_delay above the cap must be rejected by the schema.
const tooLong = await client.callTool({ name: 'set_delay', arguments: { seconds: 30 } }).catch(e => ({ isError: true, e }))
console.log(`set_delay(30)  ${tooLong.isError ? 'rejected as expected' : 'ACCEPTED (cap missing)'}`)
if (!tooLong.isError) failed = true

// 3. A task that runs ~40s: ask must hand back a cursor in time, and each get_reply too.
const asked = await call('ask', {
  session: target,
  message: 'Run the shell command `sleep 40` (on Windows: `powershell -c Start-Sleep 40`), then reply with just the word done.',
  confirm: false,
  timeout_seconds: 15,
})
let cursor = /cursor="([^"]+)"/.exec(asked)?.[1]
for (let round = 1; round <= 8 && cursor && !asked.includes('state=finished'); round++) {
  const out = await call('get_reply', { session: target, since: cursor, wait_seconds: 15 })
  if (out.includes('state=finished') || out.includes('needs_answer')) break
  cursor = /cursor="([^"]+)"/.exec(out)?.[1] ?? cursor
}

console.log(`\nworst call: ${worst}ms (limit ${LIMIT_MS}ms) -> ${failed ? 'FAIL' : 'PASS'}`)
await client.close()
process.exit(failed ? 1 : 0)
