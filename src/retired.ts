import { realpath } from 'node:fs/promises'
import path from 'node:path'

/**
 * The retired tracking files. AgenticBizGenerator moved thread state to T3,
 * and these files must not be read, written or deleted through the connector
 * any more: open-items.md, done.md, usage-log.md and t3-state.json at the top
 * of the tracking folder, and briefs/ with everything under it.
 *
 * Both path guards (resolveInside for reads, resolveTracking for writes and
 * deletes) ask isRetired about the resolved path, before and after realpath,
 * so no spelling slips past: relative or absolute, either slash, any case on
 * Windows, .. detours, trailing dots and spaces, and 8.3 short names. Walks
 * skip these entries, so a list hides them and a search never reads them.
 *
 * This module imports neither guard, since both import it.
 */
const IS_WIN = process.platform === 'win32'

export const TRACKING_LABEL = path.resolve(process.env.TTCC_TRACKING_ROOT || 'C:\\git\\AgenticBizGenerator\\tracking')

export const RETIRED_MESSAGE =
  'Retired by Clinton on 15 Dec 2026. Do not read or write the old tracking files. Get thread state live with ' +
  't3_thread_list and t3_thread_show. Waiting-on-Clinton items are the files in AgenticBizGenerator/tracking/status ' +
  '(skip README.md); confirm each with t3_thread_show before reporting it. Settle a thread only when t3_thread_show ' +
  'shows it done. Write no files. Report anything needing Clinton in your channel.'

export class RetiredError extends Error {
  constructor() {
    super(RETIRED_MESSAGE)
    this.name = 'RetiredError'
  }
}

const RETIRED_FILES = new Set(['open-items.md', 'done.md', 'usage-log.md', 't3-state.json'])
const RETIRED_FOLDER = 'briefs'

// The tracking folder as configured and as it really is, resolved once.
const roots: Promise<string[]> = realpath(TRACKING_LABEL).then(
  real => (real === TRACKING_LABEL ? [real] : [TRACKING_LABEL, real]),
  () => [TRACKING_LABEL],
)

/** Windows ignores case and a name's trailing dots and spaces. */
const segmentKey = (s: string) => (IS_WIN ? s.replace(/[. ]+$/, '').toLowerCase() : s)

/** Is the absolute path `p` a retired tracking file, or briefs/ or anything under it? */
export async function isRetired(p: string): Promise<boolean> {
  for (const root of await roots) {
    const rel = path.relative(IS_WIN ? root.toLowerCase() : root, IS_WIN ? path.resolve(p).toLowerCase() : path.resolve(p))
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue
    const segments = rel.split(path.sep).map(segmentKey).filter(Boolean)
    if (segments[0] === RETIRED_FOLDER) return true
    if (segments.length === 1 && RETIRED_FILES.has(segments[0]!)) return true
  }
  return false
}

/** Throw RetiredError when any of these absolute paths is retired. */
export async function refuseRetired(...paths: string[]): Promise<void> {
  for (const p of paths) if (await isRetired(p)) throw new RetiredError()
}
