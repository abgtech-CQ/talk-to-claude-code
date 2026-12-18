#!/usr/bin/env node
// Checks the per-request HTTP log: one line per request, a fixed route template,
// and no secret (in any spelling) or caller-chosen text in the log.
//   node scripts/check-request-log.mjs   (after npm run build)
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(os.tmpdir(), 'request-log-check-'))
const logFile = path.join(dir, 'calls.log')
process.env.CLAUDE_REMOTE_MCP_LOG = logFile
process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')

const { serveHttp } = await import('../dist/http.js')
const TOKEN = 'tok-5ecret-0123456789abcdef'
const MARK = 'PRIVATE-MARKER-xyz'
const server = await serveHttp({ host: '127.0.0.1', port: 0, path: '/mcp', token: TOKEN })
const base = `http://127.0.0.1:${server.address().port}`

let failed = 0
const check = (ok, what, extra) => {
  console.log(`${ok ? 'ok   ' : 'FAIL '} ${what}`)
  if (!ok) { failed++; if (extra !== undefined) console.log(`      ${extra}`) }
}
const settle = () => new Promise(r => setTimeout(r, 150))
const lines = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
const httpLines = () => lines().filter(l => l.tool === 'http')

const init = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'log-check', version: '1' } },
}
const mcpHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }

// A normal response gives exactly one line.
await fetch(`${base}/healthz`).then(r => r.text())
await settle()
check(httpLines().length === 1 && httpLines()[0].route === '/healthz' && httpLines()[0].status === 200 && typeof httpLines()[0].ms === 'number',
  'a healthz request logs one line with route, status and ms', JSON.stringify(lines()))

const initRes = await fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', headers: mcpHeaders, body: JSON.stringify(init) })
const sessionId = initRes.headers.get('mcp-session-id')
await initRes.text()
await settle()
const initLine = httpLines().at(-1)
check(initRes.status === 200 && initLine.route === '/mcp/:secret' && initLine.status === 200, 'an initialize logs the template route', JSON.stringify(initLine))

// Secrets in other spellings, rejected or not, and caller-chosen text.
const encoded = TOKEN.replace('5', '%35')
await fetch(`${base}/mcp/${encoded}`, { method: 'POST', headers: mcpHeaders, body: JSON.stringify(init) }).then(r => r.text())
await fetch(`${base}/mcp?token=${TOKEN}`, { method: 'POST', headers: mcpHeaders, body: JSON.stringify(init) }).then(r => r.text())
await fetch(`${base}/voice/${MARK}/${TOKEN}`).then(r => r.text())
await fetch(`${base}/${MARK}`).then(r => r.text())
await fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', headers: { ...mcpHeaders, 'mcp-session-id': MARK }, body: '{}' }).then(r => r.text())
await fetch(`${base}/mcp/${TOKEN}?q=${MARK}`, { method: 'POST', headers: mcpHeaders, body: JSON.stringify({ ...init, params: { ...init.params, clientInfo: { name: MARK, version: '1' } } }) }).then(r => r.text())
await settle()
const raw = readFileSync(logFile, 'utf8')
check(!raw.includes(TOKEN) && !raw.includes(encoded) && !raw.includes('5ecret') && !raw.includes('%35ecret'), 'no spelling of the secret reaches the log')
check(!raw.includes(MARK), 'no caller-chosen path, query or header text reaches the log')
check(httpLines().length === 8, 'every request gave exactly one line', String(httpLines().length))
const routes = httpLines().map(l => l.route)
check(routes.includes('/voice/:unknown') && routes.includes('/:unknown') && routes.includes('/mcp'), 'unknown routes log as fixed templates', routes.join(' '))

// A malformed request still logs.
await new Promise(resolve => {
  const s = net.connect(server.address().port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nHost: bad host[\r\n\r\n'))
  s.on('data', () => s.end()); s.on('close', resolve); s.on('error', resolve)
})
await settle()
const bad = httpLines().at(-1)
check(bad.route === '/:unparsed' && bad.status === 400, 'a malformed URL logs as /:unparsed with 400', JSON.stringify(bad))

// A known session is tagged; an SSE stream the client drops still logs, once, as aborted.
const before = httpLines().length
const ac = new AbortController()
const sse = await fetch(`${base}/mcp/${TOKEN}`, { headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' }, signal: ac.signal })
ac.abort()
await sse.body?.cancel().catch(() => {})
await new Promise(r => setTimeout(r, 400))
const dropped = httpLines().slice(before)
check(dropped.length === 1 && dropped[0].aborted === true && dropped[0].mcpSession === sessionId.slice(0, 8),
  'a dropped SSE stream logs one aborted line with the session prefix', JSON.stringify(dropped))

server.close()
server.closeAllConnections?.()
rmSync(dir, { recursive: true, force: true })
console.log(failed ? `${failed} failing` : 'ok - request log')
process.exit(failed ? 1 : 0)
