import { open, opendir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { isRetired, refuseRetired, RETIRED_MESSAGE, RetiredError } from './retired.js'

/**
 * Read-only access to project files, locked to one folder: the files root.
 *
 * Every path these tools open goes through resolveInside, the one guard: the
 * path a caller names, and every folder and file a walk meets on the way down.
 * The guard follows symlinks and junctions with the native realpath and then
 * checks where they really land, so a link inside the root that points
 * outside is refused. A walk never follows a link at all. Nothing here
 * writes, deletes or runs anything. A search runs in a worker thread that is
 * stopped at a hard limit, so a pattern that backtracks without end cannot
 * hold the server's event loop. The retired tracking files (see retired.ts)
 * are refused by the guard and skipped by every walk.
 *
 *   TTCC_FILES_ROOT   the files root (default C:\git)
 */
const IS_WIN = process.platform === 'win32'

export const ROOT_LABEL = path.resolve(process.env.TTCC_FILES_ROOT || 'C:\\git')

const READ_CAP = 256 * 1024
const LIST_CAP = 500
const VISIT_CAP = 20_000
const MATCH_CAP = 200
const FILE_CAP = 5_000
const SCAN_BYTES_CAP = 32 * 1024 * 1024
const PER_FILE_CAP = 1024 * 1024
const LINE_TEXT_CAP = 300
const WALK_BUDGET_MS = 10_000
const SEARCH_KILL_MS = WALK_BUDGET_MS + 2_000
const IGNORED = new Set(['.git', 'node_modules'])

// Resolved once, at startup. A missing root makes the tools fail plainly; the
// rest of the server still runs.
const rootReady: Promise<string | Error> = realpath(ROOT_LABEL).then(
  real => real,
  () => new Error(`The files root (${ROOT_LABEL}) is not available on this machine.`),
)

export async function filesRoot(): Promise<string> {
  const root = await rootReady
  if (root instanceof Error) throw root
  return root
}

/**
 * Is `p` the root or inside it? `fold` ignores case on Windows, for the
 * lexical pre-check only: the final check compares two native realpath
 * results, which both carry on-disk case, so a case-sensitive Windows folder
 * that differs from the root only in case stays outside.
 */
export function isInside(p: string, root: string, fold: boolean): boolean {
  const key = (s: string) => (fold && IS_WIN ? s.toLowerCase() : s)
  const target = key(p)
  const base = key(root)
  return target === base || target.startsWith(base.endsWith(path.sep) ? base : base + path.sep)
}

export interface Inside {
  /** The real path, after symlinks and junctions: the one to open. */
  real: string
  /** Root-relative, with forward slashes; '.' for the root itself. */
  rel: string
}

const toRel = (root: string, real: string) => path.relative(root, real).split(path.sep).join('/') || '.'

/**
 * The lexical stage every path guard starts with; it never touches the disk.
 * Returns the absolute path `raw` names under the real `root` (configured as
 * `label`), or throws `outside()`.
 */
export function lexicalCandidate(raw: string, root: string, label: string, outside: () => Error): string {
  if (raw.includes('\0')) throw new Error('That path is not valid.')
  // UNC shares, \\?\ and \\.\ device paths, //server: refused before the disk is touched.
  if (/^[\\/]{2}/.test(raw)) throw outside()
  // A colon anywhere but a drive letter is a drive-relative path or an alternate data stream.
  if (IS_WIN && raw.indexOf(':', /^[a-zA-Z]:/.test(raw) ? 2 : 0) !== -1) throw outside()

  let candidate = path.resolve(root, raw)
  // When the configured root is itself a link, an absolute path under its
  // configured name means the same place under the real root.
  if (!isInside(candidate, root, true) && isInside(candidate, label, true)) {
    candidate = path.join(root, path.relative(label, candidate))
  }
  if (!isInside(candidate, root, true)) throw outside()
  return candidate
}

/** The one guard. Throws a plain error for anything not under the files root. */
export async function resolveInside(input: string | undefined): Promise<Inside> {
  const root = await filesRoot()
  const raw = input || '.'
  const outside = () => new Error(`"${raw}" is outside the files root (${root}). Only files under it can be read.`)
  // One answer whether the path is missing, unreadable or a link leading out,
  // so a link inside the root cannot be used to probe what exists outside it.
  const unavailable = () => new Error(`"${raw}" is not a file or folder under the files root.`)

  const candidate = lexicalCandidate(raw, root, ROOT_LABEL, outside)
  // Before the disk is touched, so a retired name gets the same answer whether it exists or not.
  await refuseRetired(candidate)

  let real: string
  try {
    real = await realpath(candidate)
  } catch {
    throw unavailable()
  }
  if (!isInside(real, root, false)) throw unavailable()
  // Again on the real path: an 8.3 short name or other alias is only known here.
  await refuseRetired(real)
  return { real, rel: toRel(root, real) }
}

/** Read at most `cap` bytes; `truncated` when the file had more. */
async function readCapped(file: string, cap: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(cap + 1)
    let got = 0
    while (got < buffer.length) {
      const { bytesRead } = await handle.read(buffer, got, buffer.length - got, got)
      if (bytesRead === 0) break
      got += bytesRead
    }
    return { bytes: buffer.subarray(0, Math.min(got, cap)), truncated: got > cap }
  } finally {
    await handle.close()
  }
}

function splitLines(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

const kb = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export interface ToolOutput {
  text: string
  state: string
  extra?: Record<string, unknown>
}

export async function readFile(args: { path: string; offset?: number; limit?: number }): Promise<ToolOutput> {
  const target = await resolveInside(args.path)
  const info = await stat(target.real)
  if (info.isDirectory()) throw new Error(`"${target.rel}" is a folder. Use list_files to see what is in it.`)
  if (!info.isFile()) throw new Error(`"${target.rel}" is not a regular file.`)

  const { bytes, truncated } = await readCapped(target.real, READ_CAP)
  if (bytes.includes(0)) throw new Error(`"${target.rel}" looks like a binary file, so it is not shown.`)
  let text = bytes.toString('utf8')
  // A cut file ends mid-line: drop the partial line rather than show half of it.
  if (truncated) text = text.slice(0, text.lastIndexOf('\n') + 1)
  const lines = splitLines(text)
  const known = truncated ? `in its first ${kb(READ_CAP)}` : 'in all'
  if (lines.length === 0) {
    const what = truncated ? `has no line break in its first ${kb(READ_CAP)}, so no whole line can be shown` : 'is empty'
    return { text: `${target.rel} ${what}.`, state: 'read', extra: { lines: 0, truncated } }
  }

  const first = args.offset ?? 1
  if (first > lines.length) {
    return {
      text: `${target.rel} has only ${plural(lines.length, 'line')} ${known}; nothing at line ${first}.`,
      state: 'read',
      extra: { lines: 0 },
    }
  }
  const shown = lines.slice(first - 1, args.limit === undefined ? undefined : first - 1 + args.limit)
  const last = first + shown.length - 1
  const width = String(last).length
  const header = truncated
    ? `${target.rel} (lines ${first}-${last}; only the first ${kb(READ_CAP)} of this ${kb(info.size)} file can be read)`
    : `${target.rel} (lines ${first}-${last} of ${lines.length})`
  const body = shown.map((line, i) => `${String(first + i).padStart(width)}\t${line}`).join('\n')
  return { text: `${header}\n${body}`, state: 'read', extra: { lines: shown.length, truncated } }
}

interface Entry {
  rel: string
  name: string
  real: string
  kind: 'dir' | 'file' | 'link'
}

interface WalkStats {
  visited: number
  links: number
  unreadable: number
  /** Retired tracking entries skipped (see retired.ts). */
  retired: number
  stopped?: string
}

/**
 * Walk a folder under the root. Links (symlinks and junctions) are reported
 * but never followed; every folder descended into goes through the guard
 * again. Entries are streamed, so the visit cap and the time budget hold even
 * in a huge folder.
 */
async function* walk(
  start: Inside,
  opts: { recursive: boolean; includeIgnored: boolean; deadline: number },
  stats: WalkStats,
): AsyncGenerator<Entry> {
  const pending: Inside[] = [start]
  while (pending.length > 0) {
    const dir = pending.pop()!
    let handle
    try {
      handle = await opendir(dir.real)
    } catch {
      if (dir === start) throw new Error(`"${start.rel}" cannot be opened.`)
      stats.unreadable++
      continue
    }
    const subdirs: string[] = []
    for await (const dirent of handle) {
      if (++stats.visited > VISIT_CAP) {
        stats.stopped = `stopped after looking at ${VISIT_CAP} entries`
        return
      }
      if (Date.now() > opts.deadline) {
        stats.stopped = `stopped after ${WALK_BUDGET_MS / 1000} s`
        return
      }
      if (!opts.includeIgnored && IGNORED.has(dirent.name)) continue
      const rel = dir.rel === '.' ? dirent.name : `${dir.rel}/${dirent.name}`
      const real = path.join(dir.real, dirent.name)
      if (await isRetired(real)) {
        stats.retired++
        continue
      }
      if (dirent.isSymbolicLink()) {
        stats.links++
        yield { rel, name: dirent.name, real, kind: 'link' }
      } else if (dirent.isDirectory()) {
        yield { rel, name: dirent.name, real, kind: 'dir' }
        if (opts.recursive) subdirs.push(rel)
      } else if (dirent.isFile()) {
        yield { rel, name: dirent.name, real, kind: 'file' }
      }
    }
    // Depth-first, in name order. Each folder is checked by the guard before
    // it is opened, in case it is a link Node did not flag as one.
    for (const rel of subdirs.sort().reverse()) {
      try {
        pending.push(await resolveInside(rel))
      } catch {
        stats.unreadable++
      }
    }
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** `*`, `**`, `?` and `{a,b}`. A pattern with no slash matches the name alone. */
function globMatcher(glob: string | undefined): ((rel: string, name: string) => boolean) | undefined {
  if (!glob) return undefined
  const pattern = glob.replaceAll('\\', '/')
  let source = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        source += '(?:.*/)?'
        i += 2
      } else {
        source += '.*'
        i += 1
      }
    } else if (c === '*') source += '[^/]*'
    else if (c === '?') source += '[^/]'
    else if (c === '{' && pattern.indexOf('}', i) > i) {
      const end = pattern.indexOf('}', i)
      source += `(?:${pattern.slice(i + 1, end).split(',').map(escapeRegExp).join('|')})`
      i = end
    } else source += escapeRegExp(c)
  }
  const re = new RegExp(`^${source}$`, IS_WIN ? 'i' : '')
  const byName = !pattern.includes('/')
  return (rel, name) => re.test(byName ? name : rel)
}

/** The path of an entry relative to the folder a call started in. */
const relFrom = (start: Inside, rel: string) => (start.rel === '.' ? rel : rel.slice(start.rel.length + 1))

function notes(parts: Array<string | false | undefined>): string {
  const kept = parts.filter(Boolean)
  return kept.length > 0 ? ` (${kept.join('; ')})` : ''
}

export async function listFiles(args: {
  path?: string
  recursive?: boolean
  glob?: string
  include_ignored?: boolean
}): Promise<ToolOutput> {
  const start = await resolveInside(args.path)
  if (!(await stat(start.real)).isDirectory()) throw new Error(`"${start.rel}" is not a folder. Use read_file to read it.`)

  const matches = globMatcher(args.glob)
  const stats: WalkStats = { visited: 0, links: 0, unreadable: 0, retired: 0 }
  const rows: string[] = []
  const walker = walk(
    start,
    { recursive: args.recursive === true, includeIgnored: args.include_ignored === true, deadline: Date.now() + WALK_BUDGET_MS },
    stats,
  )
  for await (const entry of walker) {
    if (matches && !matches(relFrom(start, entry.rel), entry.name)) continue
    if (rows.length === LIST_CAP) {
      stats.stopped = `stopped at ${LIST_CAP} entries`
      break
    }
    rows.push(entry.kind === 'dir' ? `${entry.rel}/` : entry.kind === 'link' ? `${entry.rel}@` : entry.rel)
  }
  rows.sort()

  const where = start.rel === '.' ? 'the files root' : `${start.rel}/`
  const header =
    `${plural(rows.length, 'entry', 'entries')} in ${where}` +
    notes([
      stats.stopped && `truncated: ${stats.stopped}`,
      stats.links > 0 && `${plural(stats.links, 'link')} marked @, not followed`,
      stats.unreadable > 0 && `${plural(stats.unreadable, 'folder')} could not be opened`,
      stats.retired > 0 && `${plural(stats.retired, 'retired tracking entry', 'retired tracking entries')} hidden`,
      !args.include_ignored && '.git and node_modules skipped',
    ])
  return {
    text: rows.length > 0 ? `${header}\n${rows.join('\n')}` : header,
    state: 'listed',
    extra: { entries: rows.length, truncated: stats.stopped !== undefined },
  }
}

export interface SearchArgs {
  pattern: string
  literal?: boolean
  path?: string
  glob?: string
  ignore_case?: boolean
  include_ignored?: boolean
}

/**
 * Search in a worker thread. The pattern comes from the client, and a
 * regular expression that backtracks without end would otherwise hold the
 * event loop every other tool shares; the worker is stopped at a hard limit.
 */
export function searchFiles(args: SearchArgs): Promise<ToolOutput> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { search: args } })
    const done = () => {
      clearTimeout(timer)
      void worker.terminate()
    }
    const timer = setTimeout(() => {
      done()
      reject(
        new Error(
          `The search was stopped after ${SEARCH_KILL_MS / 1000} s because the pattern takes too long to run. ` +
            'Try a simpler pattern, literal, or a narrower path.',
        ),
      )
    }, SEARCH_KILL_MS)
    worker.once('message', (reply: { ok: ToolOutput } | { error: string }) => {
      done()
      if ('ok' in reply) resolve(reply.ok)
      // The class does not cross the thread; the message does.
      else reject(reply.error === RETIRED_MESSAGE ? new RetiredError() : new Error(reply.error))
    })
    worker.once('error', err => {
      done()
      reject(err)
    })
    worker.once('exit', () => {
      // After a message or the limit this settles nothing; otherwise the worker died.
      clearTimeout(timer)
      reject(new Error('The search stopped before it finished.'))
    })
  })
}

const job = isMainThread ? undefined : (workerData as { search?: SearchArgs } | null)?.search
if (job && parentPort) {
  const port = parentPort
  searchInWorker(job).then(
    ok => port.postMessage({ ok }),
    err => port.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  )
}

async function searchInWorker(args: SearchArgs): Promise<ToolOutput> {
  let re: RegExp
  try {
    re = new RegExp(args.literal ? escapeRegExp(args.pattern) : args.pattern, args.ignore_case ? 'i' : '')
  } catch (err) {
    // Node's message repeats the pattern ("Invalid regular expression: /(/: Unterminated group"):
    // keep only the reason after the last colon, so the pattern never reaches the call log.
    const reason = (err instanceof Error ? err.message : String(err)).split(': ').pop()
    throw new Error(
      `That pattern is not a valid regular expression (${reason}). ` +
        'Set literal to search for it as plain text.',
    )
  }

  const start = await resolveInside(args.path)
  const deadline = Date.now() + WALK_BUDGET_MS
  const stats: WalkStats = { visited: 0, links: 0, unreadable: 0, retired: 0 }
  const matches = globMatcher(args.glob)

  async function* candidates(): AsyncGenerator<{ rel: string }> {
    if ((await stat(start.real)).isFile()) {
      yield { rel: start.rel }
      return
    }
    for await (const entry of walk(start, { recursive: true, includeIgnored: args.include_ignored === true, deadline }, stats)) {
      if (entry.kind !== 'file') continue
      if (matches && !matches(relFrom(start, entry.rel), entry.name)) continue
      yield entry
    }
  }

  const found: string[] = []
  let files = 0
  let bytesScanned = 0
  let tooBig = 0
  let binary = 0
  search: for await (const candidate of candidates()) {
    if (files >= FILE_CAP) {
      stats.stopped = `stopped after ${FILE_CAP} files`
      break
    }
    if (Date.now() > deadline) {
      stats.stopped = `stopped after ${WALK_BUDGET_MS / 1000} s`
      break
    }
    let file: Inside
    try {
      file = await resolveInside(candidate.rel)
    } catch {
      stats.unreadable++
      continue
    }
    let read
    try {
      if ((await stat(file.real)).size > PER_FILE_CAP) {
        tooBig++
        continue
      }
      // Bounded by the handle, not by the stat, so a file growing meanwhile cannot pass either cap.
      const budget = Math.min(PER_FILE_CAP, SCAN_BYTES_CAP - bytesScanned)
      read = await readCapped(file.real, budget)
      bytesScanned += read.bytes.length
      if (read.truncated) {
        if (budget === PER_FILE_CAP) {
          tooBig++
          continue
        }
        stats.stopped = `stopped after scanning ${kb(SCAN_BYTES_CAP)}`
        break
      }
    } catch {
      stats.unreadable++
      continue
    }
    if (read.bytes.includes(0)) {
      binary++
      continue
    }
    files++
    const lines = splitLines(read.bytes.toString('utf8'))
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      if (!re.test(line)) continue
      if (found.length === MATCH_CAP) {
        stats.stopped = `stopped at ${MATCH_CAP} matches`
        break search
      }
      const shown = line.length > LINE_TEXT_CAP ? `${line.slice(0, LINE_TEXT_CAP)}...` : line
      found.push(`${file.rel}:${i + 1}:${shown}`)
    }
  }

  const where = start.rel === '.' ? 'the files root' : start.rel
  const detail = notes([
    stats.stopped && `truncated: ${stats.stopped}`,
    `${plural(files, 'file')} searched`,
    binary > 0 && `${binary} binary skipped`,
    tooBig > 0 && `${tooBig} over ${kb(PER_FILE_CAP)} skipped`,
    stats.links > 0 && `${plural(stats.links, 'link')} not followed`,
    stats.unreadable > 0 && `${stats.unreadable} could not be opened`,
    stats.retired > 0 && `${plural(stats.retired, 'retired tracking entry', 'retired tracking entries')} skipped`,
    !args.include_ignored && '.git and node_modules skipped',
  ])
  const header =
    found.length === 0
      ? `No matches in ${where}${detail}`
      : `${plural(found.length, 'match', 'matches')} in ${where}${detail}`
  return {
    text: found.length > 0 ? `${header}\n${found.join('\n')}` : header,
    state: 'searched',
    extra: { matches: found.length, files, truncated: stats.stopped !== undefined },
  }
}
