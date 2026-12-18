import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Append-only record of every tool call.
 *
 * Without it there is no way to see what a hosted client actually invoked —
 * only what it was supposed to. Writes to <project>/.run/calls.log by default;
 * set CLAUDE_REMOTE_MCP_LOG to relocate it, or to "off" to disable.
 */
const configured = process.env.CLAUDE_REMOTE_MCP_LOG
const target =
  configured === 'off'
    ? undefined
    : (configured ??
      path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), '.run', 'calls.log'))

let ready: Promise<void> | undefined

/**
 * Keys whose short code-like values (states, statuses, routes) are kept as
 * text. Every other string a log site passes is reduced to its length, so a
 * caller's words, names, paths or patterns cannot reach the log by accident.
 */
const CODE_KEYS = new Set(['state', 'status', 'source', 'scope', 'method', 'route', 'delivery', 'mcpSession', 'errorType', 'kind'])
const CODE = /^[A-Za-z0-9_.:/-]{0,64}$/
/** Keys that name a thread, session or point in time: kept only as an opaque id or a timestamp. */
const ID_KEYS = new Set(['thread', 'sessionId', 'cursor', 'since'])
/** The whole value is an id: an optional T3 prefix (mcp: or mcp:launch:), then one UUID or hex run. */
const OPAQUE_ID = /^(?:mcp:(?:launch:)?)?(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32,128})$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const opaque = (value: string) => TIMESTAMP.test(value) || OPAQUE_ID.test(value)

export function scrub(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(detail)) {
    if (value === undefined) continue
    if (value === null || typeof value === 'number' || typeof value === 'boolean') out[key] = value
    else if (typeof value === 'string') {
      if ((CODE_KEYS.has(key) && CODE.test(value)) || (ID_KEYS.has(key) && opaque(value))) out[key] = value
      else out[`${key}Chars`] = value.length
    } else if (Array.isArray(value)) out[`${key}Count`] = value.length
    else out[`${key}Fields`] = typeof value === 'object' ? Object.keys(value).length : 0
  }
  return out
}

/** A structured failure code for the log: never the message, which can quote titles or paths. */
export function errorType(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' && CODE.test(code) ? code : err.name
  }
  return 'Error'
}

export function logCall(tool: string, detail: Record<string, unknown>): void {
  if (!target) return
  const line = `${JSON.stringify({ ts: new Date().toISOString(), tool, ...scrub(detail) })}\n`
  ready ??= mkdir(path.dirname(target), { recursive: true }).then(() => {})
  void ready.then(() => appendFile(target, line)).catch(() => {})
}

/**
 * What the log keeps of free text the user wrote or spoke: its length only.
 * Messages carry personal content, so their words never reach the log.
 */
export function size(value: unknown): number {
  return typeof value === 'string' ? value.length : 0
}

/** Trim long free text so the log stays readable. */
export function brief(value: unknown, max = 160): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (text === undefined) return ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export const logPath = target
