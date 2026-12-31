// Only an operator-declared public endpoint is evidence. Never consult the
// listener, tunnel logs, client headers or authenticated connection URL.
function endpoint(value?: string): string | undefined {
  if (!value || value.length > 270) return
  const match = /^https:\/\/([a-z0-9.-]+)(?::(443|8443))?(?:\/mcp)?\/?$/i.exec(value)
  if (!match) return
  const host = match[1]!.toLowerCase()
  const labels = host.split('.')
  if (host.length > 253 || labels.length < 2 ||
      /(?:^|[.-])(?:\d{1,3}[.-]){3}\d{1,3}(?:[.-]|$)/.test(host) ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/^(com|net|org|au|io|dev|app|cloud|me|co|xyz|uk|nz|tech|ai)$/.test(labels.at(-1)!) ||
      /(^|\.)(ts\.net|nip\.io|sslip\.io|localtest\.me|localhost|internal|local)(\.|$)/.test(host)) return
  return `https://${host}${match[2] === '8443' ? ':8443' : ''}/mcp`
}

export function connectorAddress(env: NodeJS.ProcessEnv): string {
  const current = endpoint(env.CLAUDE_REMOTE_MCP_PUBLIC_URL)
  const previous = endpoint(env.CLAUDE_REMOTE_MCP_PREVIOUS_PUBLIC_URL)
  const changed = current && previous ? (current === previous ? 'no' : 'yes') : 'unknown'
  return `Configured public address: ${current ?? 'unknown'}. Changed since previous configuration: ${changed}.`
}
