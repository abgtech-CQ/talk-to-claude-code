#!/usr/bin/env node
// Check for the project file tools (read_file, list_files, search_files), run
// against a temp folder as the files root:
//   - paths inside the root work, relative or absolute, in any case on Windows;
//   - nothing outside the root can be read, listed or searched: ../ escapes,
//     absolute paths elsewhere, a sibling folder whose name starts with the
//     root's, another drive, UNC and device paths, and a junction or file
//     symlink inside the root that points outside;
//   - a walk from the root never follows a link, so it never shows what is
//     behind one;
//   - reads are capped and refuse binaries; lists and searches are capped and
//     skip .git and node_modules unless asked;
//   - the tools are marked read-only and still work in read-only mode.
//
//   npm run build && node scripts/check-files.mjs
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const IS_WIN = process.platform === 'win32'
const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'files-check-')))
const root = path.join(base, 'root')
const other = path.join(base, 'root-other')
const outside = path.join(base, 'outside')
const logFile = path.join(base, 'calls.log')
const TOKEN = 'OUTSIDE-TOKEN-7f3a'

const put = (file, body) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, body)
}
put(path.join(outside, 'secret.txt'), `${TOKEN}\n`)
put(path.join(other, 'secret.txt'), `${TOKEN}\n`)
put(path.join(root, 'a.txt'), Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
put(path.join(root, 'src', 'x.ts'), 'const needle = 1\nconst Needle = 2\nfoo(a.b)\n')
put(path.join(root, '.git', 'HEAD'), 'needle in git\n')
put(path.join(root, 'node_modules', 'm', 'index.js'), 'needle in modules\n')
put(path.join(root, 'bin.dat'), Buffer.concat([Buffer.from('needle'), Buffer.from([0, 1, 2]), Buffer.from('needle\n')]))
put(path.join(root, 'big.txt'), Array.from({ length: 6000 }, (_, i) => `row ${i + 1} ${'x'.repeat(60)}`).join('\n') + '\n')
put(path.join(root, 'hits.txt'), Array.from({ length: 250 }, (_, i) => `hit ${i + 1}`).join('\n') + '\n')
put(path.join(root, 'oneline.txt'), 'y'.repeat(300 * 1024) + 'farneedle')
put(path.join(root, 'redos', 'r.txt'), 'a'.repeat(40) + 'b\n')
for (let i = 0; i < 520; i++) put(path.join(root, 'many', `f${String(i).padStart(3, '0')}.txt`), 'x\n')

// A junction needs no admin rights on Windows (a plain directory symlink elsewhere).
symlinkSync(outside, path.join(root, 'jx'), 'junction')
let fileLink = true
try {
  symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'fl.txt'), 'file')
} catch (err) {
  if (err.code !== 'EPERM') throw err
  fileLink = false
  console.log('note - file symlinks need Developer Mode or admin here (EPERM): the file symlink case is skipped')
}

process.env.TTCC_FILES_ROOT = root
process.env.CLAUDE_REMOTE_MCP_LOG = logFile
delete process.env.CLAUDE_REMOTE_MCP_READONLY

const { createServer } = await import('../dist/server.js')
const { isInside } = await import('../dist/files.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
await createServer().connect(serverSide)
const client = new Client({ name: 'check-files', version: '0.0.0' })
await client.connect(clientSide)

let failed = 0
let passed = 0
const check = (ok, label, detail) => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL  ${label}${detail === undefined ? '' : `\n      ${String(detail).slice(0, 600)}`}`)
  }
}
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args })
  return { text: result.content.map(c => c.text).join('\n'), isError: result.isError === true }
}
// A refusal may echo what the caller typed and name the files root, but nothing else about the disk.
const leaks = (text, typed = '') => {
  const rest = (typed ? text.replaceAll(typed, '') : text).replaceAll(root, '')
  return rest.includes(TOKEN) || rest.includes(outside) || rest.includes(other) || rest.includes(base)
}

try {
  // The tools are registered, marked read-only, and never open the world.
  const { tools } = await client.listTools()
  for (const name of ['read_file', 'list_files', 'search_files']) {
    const tool = tools.find(t => t.name === name)
    check(tool?.annotations?.readOnlyHint === true && tool?.annotations?.destructiveHint === false, `${name} is marked read-only`, JSON.stringify(tool?.annotations))
    check(!/\u2014/.test(tool?.description ?? ''), `${name} description has no em dash`)
  }

  // Inside the root: relative, absolute, either separator, any case on Windows.
  const inside = ['a.txt', path.join(root, 'a.txt'), './src/../a.txt']
  if (IS_WIN) inside.push(path.join(root, 'a.txt').toUpperCase(), path.join(root, 'a.txt').toLowerCase(), root.replaceAll('\\', '/') + '/a.txt')
  for (const p of inside) {
    const r = await call('read_file', { path: p })
    check(!r.isError && /^\s*1\tline 1$/m.test(r.text), `read inside the root: ${p}`, r.text)
  }
  const srcBoth = [await call('read_file', { path: 'src/x.ts' }), await call('read_file', { path: 'src\\x.ts' })]
  check(srcBoth.every(r => !r.isError && r.text.includes('const needle = 1')) || !IS_WIN, 'either separator works on Windows', srcBoth.map(r => r.text).join(' | '))
  const listRoot = await call('list_files', {})
  check(!listRoot.isError && /^a\.txt$/m.test(listRoot.text) && /^src\/$/m.test(listRoot.text), 'list defaults to the root', listRoot.text)

  // Everything outside the root is refused by all three tools, and says nothing about what is there.
  const rootDrive = IS_WIN ? root[0].toUpperCase() : ''
  const otherDrive = IS_WIN ? (rootDrive === 'Q' ? 'R' : 'Q') : ''
  const escapes = [
    '../outside/secret.txt',
    '..\\outside\\secret.txt',
    'src/../../outside/secret.txt',
    path.join(outside, 'secret.txt'),
    path.join(other, 'secret.txt'),
    '../root-other/secret.txt',
    other,
    outside,
    base,
    path.dirname(base),
    '\\\\server\\share\\secret.txt',
    '//server/share/secret.txt',
    '\\/server/share/secret.txt',
    `\\\\?\\${path.join(root, 'a.txt')}`,
    `\\\\.\\${path.join(root, 'a.txt')}`,
    `\\\\?\\${path.join(outside, 'secret.txt')}`,
    'jx/secret.txt',
    'jx',
    path.join(root, 'jx', 'secret.txt'),
  ]
  if (IS_WIN) escapes.push(`${otherDrive}:\\secret.txt`, `${otherDrive}:secret.txt`, `${otherDrive}:/`, 'a.txt:stream', `${root}-other\\secret.txt`.toUpperCase())
  else escapes.push('/etc/passwd', '/')
  if (fileLink) escapes.push('fl.txt')
  for (const p of escapes) {
    const read = await call('read_file', { path: p })
    check(read.isError && !leaks(read.text, p), `read refuses ${p}`, read.text)
    const list = await call('list_files', { path: p, recursive: true })
    check(list.isError && !leaks(list.text, p), `list refuses ${p}`, list.text)
    const search = await call('search_files', { pattern: TOKEN, path: p })
    check(search.isError && !leaks(search.text, p), `search refuses ${p}`, search.text)
  }

  // A nonexistent path is a plain error; one outside the root is refused as outside, not as missing.
  const missing = await call('read_file', { path: 'nope.txt' })
  check(missing.isError && /not a file or folder under the files root/i.test(missing.text) && !leaks(missing.text), 'a missing file is a plain error', missing.text)
  const missingOut = await call('read_file', { path: '../outside/missing.txt' })
  check(missingOut.isError && /outside the files root/.test(missingOut.text) && !/not a file or folder/i.test(missingOut.text), 'a missing file outside is refused as outside', missingOut.text)

  // A link inside the root cannot tell what exists outside: an existing and a
  // missing target behind the junction give the same answer.
  for (const tool of ['read_file', 'list_files', 'search_files']) {
    const args = p => (tool === 'search_files' ? { pattern: 'x', path: p } : { path: p })
    const there = await call(tool, args('jx/secret.txt'))
    const gone = await call(tool, args('jx/missing.txt'))
    check(
      there.isError && gone.isError && there.text.replace('jx/secret.txt', '#') === gone.text.replace('jx/missing.txt', '#'),
      `${tool} answers the same for an existing and a missing path behind a link`,
      `${there.text} | ${gone.text}`,
    )
  }

  // A walk from the root never follows a link, so the junction's content never shows.
  const walk = await call('list_files', { recursive: true, include_ignored: true })
  check(!walk.isError && !leaks(walk.text) && !/jx\/secret/.test(walk.text) && /^jx@$/m.test(walk.text), 'a recursive list names the junction but never enters it', walk.text.slice(0, 400))
  const hunt = await call('search_files', { pattern: TOKEN, include_ignored: true })
  check(!hunt.isError && !leaks(hunt.text, TOKEN) && !/secret/.test(hunt.text) && /no matches/i.test(hunt.text), 'a search from the root never reads through a link', hunt.text)

  // The guard itself: the realpath check is exact, so a case-distinct sibling is outside.
  if (IS_WIN) {
    check(isInside('C:\\GIT\\x', 'C:\\git', true), 'lexical check folds case on Windows')
    check(!isInside('C:\\work\\projects\\s.txt', 'C:\\work\\Projects', false), 'realpath check does not fold case')
    check(!isInside('C:\\git-other\\x', 'C:\\git', true), 'a sibling prefix is outside')
    check(isInside('C:\\x', 'C:\\', false) && isInside('C:\\', 'C:\\', false), 'a drive root holds its folders')
  } else {
    check(!isInside('/srv/git-other/x', '/srv/git', false), 'a sibling prefix is outside')
    check(isInside('/srv/git/x', '/srv/git', false) && isInside('/x', '/', false), 'inside paths are inside')
  }

  // read_file: offset and limit, line numbers, the size cap and binaries.
  const window = await call('read_file', { path: 'a.txt', offset: 10, limit: 3 })
  check(!window.isError && /^\s*10\tline 10$/m.test(window.text) && /^\s*12\tline 12$/m.test(window.text) && !/line 13/.test(window.text) && !/line 9$/m.test(window.text), 'offset and limit pick lines 10-12', window.text)
  check(/lines 10-12 of 50/.test(window.text), 'the header says which lines of how many', window.text.split('\n')[0])
  const past = await call('read_file', { path: 'a.txt', offset: 500 })
  check(!past.isError && /only 50 lines/i.test(past.text), 'an offset past the end says how long the file is', past.text)
  const big = await call('read_file', { path: 'big.txt' })
  check(!big.isError && /first 256 KB/.test(big.text) && Buffer.byteLength(big.text) < 300 * 1024 && !/row 6000/.test(big.text), 'a large file is cut at 256 KB with a note', big.text.split('\n')[0])
  const lastShown = big.text.trim().split('\n').at(-1)
  check(/^\s*\d+\trow \d+ x{60}$/.test(lastShown), 'the cut drops a partial last line', lastShown)
  const bin = await call('read_file', { path: 'bin.dat' })
  check(bin.isError && /binary/i.test(bin.text), 'a binary file is refused', bin.text)
  const dirRead = await call('read_file', { path: 'src' })
  check(dirRead.isError && /folder/i.test(dirRead.text), 'reading a folder says to list it', dirRead.text)

  // list_files: skips, glob, cap.
  check(!/^\.git\/$/m.test(listRoot.text) && !/^node_modules\/$/m.test(listRoot.text), 'list skips .git and node_modules by default', listRoot.text)
  const withIgnored = await call('list_files', { include_ignored: true })
  check(/^\.git\/$/m.test(withIgnored.text) && /^node_modules\/$/m.test(withIgnored.text), 'include_ignored lists them', withIgnored.text)
  const ts = await call('list_files', { recursive: true, glob: '*.ts' })
  check(!ts.isError && /^src\/x\.ts$/m.test(ts.text) && !/a\.txt/.test(ts.text), 'a glob filters a recursive list', ts.text)
  const deep = await call('list_files', { path: 'src', glob: '**/*.ts', recursive: true })
  check(/^src\/x\.ts$/m.test(deep.text), 'a ** glob matches at any depth', deep.text)
  const many = await call('list_files', { path: 'many' })
  const manyRows = many.text.split('\n').filter(l => /^many\/f\d{3}\.txt$/.test(l))
  check(manyRows.length === 500 && /truncated/i.test(many.text), 'a list stops at 500 entries and says so', `${manyRows.length} rows; ${many.text.split('\n')[0]}`)
  const fileList = await call('list_files', { path: 'a.txt' })
  check(fileList.isError && /not a folder/i.test(fileList.text), 'listing a file says it is not a folder', fileList.text)

  // search_files: results, flags, skips and caps.
  const needle = await call('search_files', { pattern: 'needle' })
  check(!needle.isError && /^src\/x\.ts:1:const needle = 1$/m.test(needle.text), 'search returns path:line:text', needle.text)
  check(!/Needle = 2/.test(needle.text), 'search is case-sensitive by default', needle.text)
  check(!/\.git|node_modules|bin\.dat/.test(needle.text.split('\n').filter(l => l.includes(':')).join('\n')), 'search skips .git, node_modules and binaries', needle.text)
  const anyCase = await call('search_files', { pattern: 'needle', ignore_case: true, path: 'src' })
  check(/^src\/x\.ts:2:const Needle = 2$/m.test(anyCase.text), 'ignore_case matches either case', anyCase.text)
  const ignored = await call('search_files', { pattern: 'needle', include_ignored: true })
  check(/^\.git\/HEAD:1:needle in git$/m.test(ignored.text) && /^node_modules\/m\/index\.js:1:/m.test(ignored.text), 'include_ignored searches .git and node_modules', ignored.text)
  const badRegex = await call('search_files', { pattern: 'foo(' })
  check(badRegex.isError && /regular expression/i.test(badRegex.text), 'an invalid regex is a plain error', badRegex.text)
  const markedRegex = await call('search_files', { pattern: 'PATTERNMARK(' })
  check(markedRegex.isError && !/PATTERNMARK/.test(markedRegex.text), 'an invalid regex error does not repeat the pattern', markedRegex.text)
  const literal = await call('search_files', { pattern: 'foo(', literal: true })
  check(!literal.isError && /^src\/x\.ts:3:foo\(a\.b\)$/m.test(literal.text), 'literal search takes the pattern as text', literal.text)
  const oneFile = await call('search_files', { pattern: 'hit', path: 'hits.txt' })
  const hitRows = oneFile.text.split('\n').filter(l => /^hits\.txt:\d+:hit \d+$/.test(l))
  check(hitRows.length === 200 && /truncated/i.test(oneFile.text), 'search stops at 200 matches and says so', `${hitRows.length} rows; ${oneFile.text.split('\n')[0]}`)
  const globbed = await call('search_files', { pattern: 'needle', glob: '*.js', include_ignored: true })
  check(/node_modules\/m\/index\.js:1:/.test(globbed.text) && !/x\.ts/.test(globbed.text), 'a glob limits which files are searched', globbed.text)

  // A pattern that backtracks without end is stopped, and other tools answer meanwhile.
  const slowStart = Date.now()
  const slow = call('search_files', { pattern: '(a+)+$', path: 'redos' })
  const readStart = Date.now()
  const quick = await call('read_file', { path: 'a.txt', limit: 1 })
  const readMs = Date.now() - readStart
  check(!quick.isError && readMs < 2000, 'read_file answers while a slow search runs', `${readMs}ms`)
  const slowResult = await slow
  const slowMs = Date.now() - slowStart
  check(slowResult.isError && /too long/.test(slowResult.text) && slowMs < 15000, 'a runaway pattern is stopped at the limit', `${slowMs}ms: ${slowResult.text}`)

  // A match past column 10,000 is still found.
  const farLine = await call('search_files', { pattern: 'farneedle', path: 'oneline.txt' })
  check(!farLine.isError && /^oneline\.txt:1:/m.test(farLine.text), 'a match past column 10,000 is found', farLine.text.slice(0, 200))

  // A file with no line break in its first 256 KB says so, not that it is empty.
  const oneLine = await call('read_file', { path: 'oneline.txt' })
  check(!/is empty/.test(oneLine.text) && /no line break/.test(oneLine.text), 'a long single line is not called empty', oneLine.text)

  // Read-only mode does not touch the file tools: they never write.
  process.env.CLAUDE_REMOTE_MCP_READONLY = '1'
  const ro = await call('read_file', { path: 'a.txt', limit: 1 })
  check(!ro.isError && /line 1/.test(ro.text), 'the file tools work in read-only mode', ro.text)
  delete process.env.CLAUDE_REMOTE_MCP_READONLY

  await new Promise(resolve => setTimeout(resolve, 300))
  const log = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const logged = new Set(log.map(e => e.tool))
  check(!readFileSync(logFile, 'utf8').includes('PATTERNMARK'), 'the log never holds a search pattern')
  check(['read_file', 'read_file.result', 'read_file.error', 'list_files.result', 'search_files.result', 'search_files.error'].every(t => logged.has(t)), 'calls, results and errors are logged', [...logged].join(', '))
  // When the configured root is itself a junction, an absolute path under its
  // configured name still reads, and the link target stays the only root.
  const rootLink = path.join(base, 'root-link')
  symlinkSync(root, rootLink, 'junction')
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const f = await import(${JSON.stringify(new URL('../dist/files.js', import.meta.url).href)});
       const a = await f.readFile({ path: process.argv[1], limit: 1 });
       let out = 'no';
       try { await f.readFile({ path: process.argv[2] }) } catch (e) { out = e.message }
       console.log(JSON.stringify({ a: a.text, out }))`,
      path.join(rootLink, 'a.txt'),
      path.join(outside, 'secret.txt'),
    ],
    { env: { ...process.env, TTCC_FILES_ROOT: rootLink }, encoding: 'utf8' },
  )
  const viaLink = child.status === 0 ? JSON.parse(child.stdout.trim().split('\n').pop()) : { a: child.stderr, out: '' }
  check(/line 1/.test(viaLink.a) && /outside the files root/.test(viaLink.out), 'a root that is a junction reads absolute paths under its name', JSON.stringify(viaLink))
} finally {
  await client.close()
  rmSync(base, { recursive: true, force: true })
}

console.log(failed === 0 ? `ok - file tools (${passed} checks)` : `${failed} failing`)
process.exit(failed === 0 ? 0 : 1)
