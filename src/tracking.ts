import { randomBytes } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { isInside, lexicalCandidate, type ToolOutput } from './files.js'
import { refuseRetired, TRACKING_LABEL } from './retired.js'

export { TRACKING_LABEL }

/**
 * Writes and deletes, locked to one folder: the tracking folder.
 *
 * Every path goes through resolveTracking, the one guard. After the lexical
 * check shared with the read tools, it walks the path one segment at a time
 * from the root with lstat and refuses any symlink or junction it meets, even
 * one pointing back inside: nothing is written or deleted through a link. It
 * never resolves a link, so no answer depends on what exists outside the
 * folder. The native realpath of the deepest existing segment must then be
 * that same path, which also catches a reparse point Node does not flag as a
 * link. Missing folders are created one at a time and checked again; the
 * parent folder is checked again right before a rename or unlink. Calls run
 * one at a time, so two appends cannot both pass the size cap. The retired
 * tracking files (see retired.ts) are refused before anything else.
 *
 *   TTCC_TRACKING_ROOT   the tracking folder (default C:\git\AgenticBizGenerator\tracking)
 */
const IS_WIN = process.platform === 'win32'

const WRITE_CAP = 1024 * 1024
const APPEND_RESULT_CAP = 10 * 1024 * 1024

// Resolved once, at startup. A missing folder makes these tools fail plainly;
// the rest of the server still runs.
const rootReady: Promise<string | Error> = realpath(TRACKING_LABEL).then(
  async real => ((await stat(real)).isDirectory() ? real : notAvailable()),
  notAvailable,
)

function notAvailable(): Error {
  return new Error(`The tracking folder (${TRACKING_LABEL}) is not available on this machine.`)
}

export async function trackingRoot(): Promise<string> {
  const root = await rootReady
  if (root instanceof Error) throw root
  return root
}

const fold = (p: string) => (IS_WIN ? path.normalize(p).toLowerCase() : path.normalize(p))
const toRel = (root: string, real: string) => path.relative(root, real).split(path.sep).join('/') || '.'

interface Target {
  raw: string
  root: string
  /** The path to write or delete, with on-disk case for the part that exists. */
  real: string
  rel: string
  /** The target's lstat when it exists. */
  info?: Stats
  /** Real path of the deepest existing folder or file on the way. */
  existing: string
  /** Segments below `existing` that do not exist yet. */
  missing: string[]
  isRoot: boolean
}

interface Refusals {
  unavailable: () => Error
  linked: () => Error
}

const refusals = (raw: string): Refusals => ({
  // One answer for anything the disk says inside the folder, never naming a real path.
  unavailable: () => new Error(`"${raw}" is not available in the tracking folder.`),
  linked: () => new Error(`"${raw}" is or goes through a link (symlink, junction or hard link), so it is not written or deleted.`),
})

/**
 * The real path of `p`, which must be exactly `p` (case aside on Windows):
 * no link anywhere on the way, and inside the root.
 */
async function confirmed(p: string, root: string, r: Refusals): Promise<string> {
  let real: string
  try {
    real = await realpath(p)
  } catch {
    throw r.unavailable()
  }
  if (fold(real) !== fold(p) || !isInside(real, root, false)) throw r.linked()
  return real
}

/** The one guard for writes and deletes. */
async function resolveTracking(input: string): Promise<Target> {
  const root = await trackingRoot()
  const raw = input || '.'
  const r = refusals(raw)
  const outside = () =>
    new Error(`"${raw}" is outside the tracking folder (${root}). Only files in it can be written or deleted.`)
  const candidate = lexicalCandidate(raw, root, TRACKING_LABEL, outside)
  await refuseRetired(candidate)

  const segments = path.relative(root, candidate).split(path.sep).filter(Boolean)
  let existing = root
  let info: Stats | undefined
  let depth = 0
  for (; depth < segments.length; depth++) {
    const next = path.join(existing, segments[depth]!)
    let st: Stats
    try {
      st = await lstat(next)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break
      throw r.unavailable()
    }
    if (st.isSymbolicLink()) throw r.linked()
    if (depth < segments.length - 1 && !st.isDirectory()) throw r.unavailable()
    existing = next
    info = st
  }
  const missing = segments.slice(depth)
  let existingReal: string
  try {
    existingReal = await confirmed(existing, root, r)
  } catch (err) {
    // An alias such as an 8.3 short name fails the link check; a retired target still gets the retired answer.
    const aliased = await realpath(existing).catch(() => undefined)
    if (aliased) await refuseRetired(path.join(aliased, ...missing))
    throw err
  }
  const real = path.join(existingReal, ...missing)
  if (!isInside(real, root, false)) throw outside()
  await refuseRetired(real)
  return {
    raw,
    root,
    real,
    rel: toRel(root, real),
    info: missing.length === 0 ? info : undefined,
    existing: existingReal,
    missing,
    isRoot: segments.length === 0,
  }
}

/** Run mutations one at a time, so no two calls interleave their checks and writes. */
let queue: Promise<unknown> = Promise.resolve()
function oneAtATime<T>(body: () => Promise<T>): Promise<T> {
  const run = queue.then(body, body)
  queue = run.catch(() => undefined)
  return run
}

const kb = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`

export type WriteMode = 'overwrite' | 'append' | 'create_only'

export function writeFile(args: { path: string; content: string; mode?: WriteMode }): Promise<ToolOutput> {
  return oneAtATime(() => write(args))
}

export function deleteFile(args: { path: string }): Promise<ToolOutput> {
  return oneAtATime(() => remove(args))
}

/** Create the folders a target is missing, one at a time, each checked as it is made. */
async function makeParents(t: Target, r: Refusals): Promise<string> {
  let dir = t.existing
  for (const segment of t.missing.slice(0, -1)) {
    dir = path.join(dir, segment)
    try {
      await mkdir(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw r.unavailable()
    }
    const st = await lstat(dir).catch(() => undefined)
    if (!st || st.isSymbolicLink()) throw r.linked()
    if (!st.isDirectory()) throw r.unavailable()
  }
  return t.missing.length > 0 ? dir : path.dirname(t.real)
}

/** The target's lstat now, or undefined when it is gone. */
const lstatNow = (p: string) => lstat(p).catch(() => undefined)

async function write(args: { path: string; content: string; mode?: WriteMode }): Promise<ToolOutput> {
  const mode = args.mode ?? 'overwrite'
  const bytes = Buffer.from(args.content, 'utf8')
  if (bytes.length > WRITE_CAP) {
    throw new Error(`That content is ${kb(bytes.length)}; at most 1 MB can be written in one call.`)
  }
  if (bytes.includes(0)) throw new Error('That content has a NUL character. Only text can be written.')

  const t = await resolveTracking(args.path)
  const r = refusals(t.raw)
  if (t.isRoot) throw new Error(`"${t.raw}" is the tracking folder itself. Name a file in it.`)
  if (t.info?.isDirectory()) throw new Error(`"${t.rel}" is a folder. Name a file to write.`)
  if (t.info && !t.info.isFile()) throw new Error(`"${t.rel}" is not a regular file.`)

  const parent = await makeParents(t, r)
  await confirmed(parent, t.root, r)
  const done = (how: string, size: number) => ({
    text: `Wrote ${bytes.length} bytes to ${t.rel} (${how}; the file is now ${size} bytes).`,
    state: how,
    extra: { bytes: bytes.length, size, mode },
  })

  if (mode === 'create_only') {
    let handle
    try {
      // wx is O_CREAT|O_EXCL: it never follows a link and never replaces a file.
      handle = await open(t.real, 'wx')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`"${t.rel}" already exists, so create_only leaves it as it is.`)
      throw r.unavailable()
    }
    try {
      await handle.writeFile(bytes)
    } finally {
      await handle.close()
    }
    return done('created', bytes.length)
  }

  if (mode === 'append') {
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0)
    let handle
    try {
      handle = await open(t.real, flags)
    } catch {
      throw r.unavailable()
    }
    try {
      // The opened file must be the one at the path, not something behind a link,
      // and must have no other name: a hard link may be outside the folder.
      const opened = await handle.stat({ bigint: true })
      const atPath = await lstat(t.real, { bigint: true }).catch(() => undefined)
      if (!atPath || atPath.isSymbolicLink() || !opened.isFile() || opened.ino !== atPath.ino || opened.dev !== atPath.dev) {
        throw r.linked()
      }
      if (opened.nlink > 1n) throw r.linked()
      const size = Number(opened.size)
      if (size + bytes.length > APPEND_RESULT_CAP) {
        throw new Error(`Appending to "${t.rel}" would make it larger than 10 MB (it is ${kb(size)}), so nothing was added.`)
      }
      await handle.write(bytes)
      return done(t.info ? 'appended' : 'created', size + bytes.length)
    } finally {
      await handle.close()
    }
  }

  // Overwrite: write a temp file next to the target, then rename it over the
  // target, so a reader sees the old file or the new one, never half of either.
  const temp = path.join(parent, `.${path.basename(t.real)}.${randomBytes(6).toString('hex')}.tmp`)
  let handle
  try {
    handle = await open(temp, 'wx')
  } catch {
    throw r.unavailable()
  }
  try {
    try {
      await handle.writeFile(bytes)
    } finally {
      await handle.close()
    }
    await confirmed(parent, t.root, r)
    const now = await lstatNow(t.real)
    if (now?.isSymbolicLink()) throw r.linked()
    if (now && !now.isFile()) throw new Error(`"${t.rel}" is not a regular file.`)
    await rename(temp, t.real)
    return done(now ? 'replaced' : 'created', bytes.length)
  } catch (err) {
    await unlink(temp).catch(() => undefined)
    throw err
  }
}

async function remove(args: { path: string }): Promise<ToolOutput> {
  const t = await resolveTracking(args.path)
  const r = refusals(t.raw)
  if (t.isRoot) throw new Error(`"${t.raw}" is the tracking folder itself. Only single files in it can be deleted.`)
  if (!t.info) throw r.unavailable()
  if (t.info.isDirectory()) throw new Error(`"${t.rel}" is a folder. Only single files can be deleted.`)
  if (!t.info.isFile()) throw new Error(`"${t.rel}" is not a regular file.`)

  await confirmed(path.dirname(t.real), t.root, r)
  const now = await lstatNow(t.real)
  if (!now) throw r.unavailable()
  if (now.isSymbolicLink()) throw r.linked()
  if (!now.isFile()) throw new Error(`"${t.rel}" is not a regular file.`)
  try {
    await unlink(t.real)
  } catch {
    throw r.unavailable()
  }
  return { text: `Deleted ${t.rel}.`, state: 'deleted', extra: { size: now.size } }
}
