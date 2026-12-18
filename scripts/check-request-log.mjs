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
check(initLine.mcpSession === sessionId.slice(0, 8), 'an initialize logs the session prefix it issued', JSON.stringify(initLine))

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

// Tool calls: the client's self-description, selectors, session names, paths
// and error messages are caller-chosen, so none of their text reaches the log.
const toolInit = await fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', headers: mcpHeaders,
  body: JSON.stringify({ ...init, params: { ...init.params, clientInfo: { name: MARK, version: `${MARK}-v` }, capabilities: { [MARK]: {} } } }) })
const toolSession = toolInit.headers.get('mcp-session-id')
await toolInit.text()
const sessionHeaders = { ...mcpHeaders, 'mcp-session-id': toolSession, 'mcp-protocol-version': '2025-06-18' }
await fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', headers: sessionHeaders, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }).then(r => r.text())
let callId = 10
const callTool = (name, args) => fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', headers: sessionHeaders,
  body: JSON.stringify({ jsonrpc: '2.0', id: callId++, method: 'tools/call', params: { name, arguments: args } }) }).then(r => r.text())
await callTool('get_reply', { session: MARK, since: MARK })
await callTool('send_message', { session: MARK, message: MARK })
await callTool('t3_thread_show', { thread: MARK })
await callTool('read_file', { path: `${MARK}/notes.txt` })
await callTool('list_files', { path: MARK, glob: `*${MARK}*` })
await new Promise(r => setTimeout(r, 500))
const toolTools = lines().map(l => l.tool)
check(toolTools.includes('client') && toolTools.includes('get_reply') && toolTools.includes('t3_thread_show') && toolTools.includes('read_file'),
  'the tool calls and the client description were logged', toolTools.join(' '))
check(!readFileSync(logFile, 'utf8').includes(MARK), 'no client name, selector, session name, path, glob or error text reaches the log',
  readFileSync(logFile, 'utf8').split('\n').filter(l => l.includes(MARK)).join('\n'))

// The scrubber itself: codes and opaque ids stay, all other text becomes a length.
const { scrub } = await import('../dist/log.js')
const scrubbed = scrub({ state: 'finished', status: 'has spaces in it', thread: 'mcp:e08f451e-f46d-4ac7-a6a3-c862c17a982c',
  sessionId: 'Budget review', cursor: '2026-12-19T01:02:03.456Z', ms: 5, ok: true, title: 'Budget', list: [1, 2], obj: { a: 1 } })
check(JSON.stringify(scrubbed) === JSON.stringify({ state: 'finished', statusChars: 16, thread: 'mcp:e08f451e-f46d-4ac7-a6a3-c862c17a982c',
  sessionIdChars: 13, cursor: '2026-12-19T01:02:03.456Z', ms: 5, ok: true, titleChars: 6, listCount: 2, objFields: 1 }), 'scrub keeps codes and ids, reduces text to lengths', JSON.stringify(scrubbed))

const UUID = 'e08f451e-f46d-4ac7-a6a3-c862c17a982c'
const wrapped = scrub({ thread: `Budget review ${UUID}`, since: `note-${UUID}`, sessionId: `Clinton:${UUID}`, cursor: '2026-12-19T01:02:03.456Z extra',
  kept: undefined })
check(JSON.stringify(wrapped) === JSON.stringify({ threadChars: 50, sinceChars: 41, sessionIdChars: 44, cursorChars: 30 }),
  'text around an id or a timestamp is never kept', JSON.stringify(wrapped))
const ids = scrub({ thread: `mcp:launch:${'a'.repeat(64)}`, sessionId: UUID, since: '2026-12-19T01:02:03Z' })
check(ids.thread === `mcp:launch:${'a'.repeat(64)}` && ids.sessionId === UUID && ids.since === '2026-12-19T01:02:03Z', 'real ids and timestamps are kept', JSON.stringify(ids))
await callTool('t3_thread_show', { thread: `${MARK} ${UUID}` })
await callTool('get_reply', { session: UUID, since: `${MARK}-${UUID}` })
await new Promise(r => setTimeout(r, 300))
check(!readFileSync(logFile, 'utf8').includes(MARK), 'a selector or cursor wrapped around an id does not reach the log')

const delRes = await fetch(`${base}/mcp/${TOKEN}`, { method: 'DELETE', headers: { 'mcp-session-id': toolSession, 'mcp-protocol-version': '2025-06-18' } })
await delRes.text()
await settle()
const delLine = httpLines().at(-1)
check(delLine.method === 'DELETE' && delLine.mcpSession === toolSession.slice(0, 8), 'a session DELETE logs the session prefix', JSON.stringify(delLine))

server.close()
server.closeAllConnections?.()
rmSync(dir, { recursive: true, force: true })
console.log(failed ? `${failed} failing` : 'ok - request log')
process.exit(failed ? 1 : 0)
