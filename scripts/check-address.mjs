import assert from 'node:assert/strict'
import { connectorAddress } from '../dist/address.js'

const report = (current, previous) => connectorAddress({
  CLAUDE_REMOTE_MCP_PUBLIC_URL: current,
  CLAUDE_REMOTE_MCP_PREVIOUS_PUBLIC_URL: previous,
  CLAUDE_REMOTE_MCP_HOST: 'private',
  HTTP_X_FORWARDED_HOST: 'spoof.example.com',
})
const url = 'https://voice.example.com/mcp'
assert.match(report(url), /voice\.example\.com\/mcp.*unknown\.$/)
assert.match(report(url, 'https://VOICE.example.com:443/'), /: no\.$/)
assert.match(report(url, 'https://voice.example.com:8443'), /: yes\.$/)
for (const bad of [undefined, 'http://example.com', 'https://localhost', 'https://10.0.0.1',
  'https://192.168.1.10.example.com', 'https://ip-10-0-0-1.example.com',
  'https://[::1]', 'https://box.ts.net', 'https://box.local', 'https://10-0-0-1.sslip.io',
  'https://secret@example.com', url + '/secret', url + '?secret', url + '#secret',
  url + '/secret/..', url + '\n']) {
  assert.equal(report(bad, url), 'Configured public address: unknown. Changed since previous configuration: unknown.')
  assert.equal(report(url, bad), report(url))
}
