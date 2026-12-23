// What a dedicated server runs can run in a page too (#2447): a page that hosts a city bundles the same files for a
// Worker, and nothing is written twice. Two bundles, as esbuild makes them for a browser: the world's process, and what
// stands round it (its host, the routes, the door). Every name they still take from Node is on the lists below with why:
// it is what a hosting page has to answer in Node's place. Anything else fails: a new one belongs with serve.mjs, which
// hands it over (as `onDisk` and the threads are), or on the list, with a reason, once a page can answer it.
//
//   node test/host-bundle.mjs            needs no core
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'esbuild'
import ts from 'typescript'
import { here } from './kit.mjs'

/** The files of each bundle, and what is left in it of Node: file, module, names, why. */
const BUNDLES = {
  'the world': { files: ['world.mjs'], node: [
    ['world.mjs', 'node:worker_threads', 'parentPort workerData', 'how its host speaks to it, and what it is started with'],
    ['world.mjs', 'node:fs', 'readFileSync', "the ground's index and squares, and the roster, where they are files"],
    ['world.mjs', 'node:fs', 'openSync readSync closeSync', "the head of a figure's file, for its size"],
    ['world.mjs', 'node:fs', 'existsSync mkdirSync writeFileSync renameSync', 'fine cells, kept where `fineDir` says'],
    ['world.mjs', 'node:fs/promises', 'readFile', 'the core, where it is told as a path'],
    ['world.mjs', 'node:path', 'join', 'where fine cells are kept'],
    ['world.mjs', 'node:crypto', 'createHash', 'what fine cells are called: by what is in them'],
    ['world.mjs', 'node:zlib', 'gzipSync', 'fine cells, packed as they are kept'],
    ['world.mjs', 'node:url', 'fileURLToPath', 'a file of the ground, by its address'],
    ['rules/run.mjs', 'node:worker_threads', 'Worker', "each rule's own thread"],
    ['ground.mjs', 'node:fs', 'existsSync mkdirSync readFileSync readdirSync renameSync rmSync writeFileSync', 'a release, kept on disk as it is read'],
    ['ground.mjs', 'node:path', 'dirname join normalize resolve sep', 'where a release is kept'],
    ['ground.mjs', 'node:url', 'fileURLToPath pathToFileURL', 'where a release is kept'],
    ['ground.mjs', 'node:os', 'homedir', 'where a release is kept'],
    ['ground.mjs', 'node:crypto', 'createHash', 'a release is what it says it is'],
    ['sf/landmarks.mjs', 'node:fs', 'existsSync readFileSync', 'the landmarks, where they are not handed over'],
    ['sf/landmarks.mjs', 'node:path', 'dirname join', 'where they are'],
    ['sf/landmarks.mjs', 'node:url', 'fileURLToPath', 'where they are'],
    ['sf/landmarks.mjs', 'node:zlib', 'brotliDecompressSync', 'the landmarks, unpacked'],
    ['sf/place-rules.mjs', 'node:fs', 'readFileSync', 'where no shop stands, where it is not handed over'],
    ['plugins.mjs', 'node:fs', 'existsSync readFileSync readdirSync statSync', "a server's plugins; a page has none"],
    ['plugins.mjs', 'node:path', 'join', "a server's plugins"],
    ['plugins.mjs', 'node:url', 'pathToFileURL', "a server's plugins"],
    ['plugins.mjs', 'node:crypto', 'createHash', "a server's plugins"],
    ['make/model.mjs', 'node:child_process', 'spawn', 'the maker, run as a program; a page has none'],
    ['make/model.mjs', 'node:fs/promises', 'mkdtemp rm', 'the maker'],
    ['make/model.mjs', 'node:os', 'tmpdir userInfo', 'the maker'],
    ['make/model.mjs', 'node:path', 'join', 'the maker'],
    ['make/rules.mjs', 'node:child_process', 'spawn', 'the maker, trying a rule on a world of its own'],
    ['make/rules.mjs', 'node:crypto', 'randomBytes', 'the maker'],
    ['make/rules.mjs', 'node:fs/promises', 'appendFile mkdir mkdtemp rm', 'the maker'],
    ['make/rules.mjs', 'node:os', 'homedir tmpdir', 'the maker'],
    ['make/rules.mjs', 'node:path', 'dirname join', 'the maker'],
    ['make/rules.mjs', 'node:url', 'fileURLToPath', 'the maker'],
    ['make/director.mjs', 'node:url', 'fileURLToPath', 'the maker, run by hand'],
  ] },
  'its host and the door': { files: ['serve/world-host.mjs', 'serve/world-routes.mjs', 'door.mjs'], node: [
    ['serve/protocol.mjs', 'node:fs', 'readFileSync', 'the rule by which people answer, read as it starts'],
    ['rules/run.mjs', 'node:worker_threads', 'Worker', "each rule's own thread (the host takes a list of names from here)"],
    ['mind/door.mjs', 'node:crypto', 'randomBytes', "a visiting mind's key"],
    ['door.mjs', 'node-datachannel', 'setSctpSettings', 'how much a line holds; a browser says for itself'],
    ['door.mjs', 'node-datachannel/polyfill', 'RTCPeerConnection', "a visitor's line; a page has its own"],
    ['door.mjs', 'node:crypto', 'createPublicKey verify', "a hello's signature, where `signedBy` is left out"],
    ['door.mjs', 'node:crypto', 'createHmac randomBytes scrypt timingSafeEqual', 'its secret, who is who, and passwords'],
    ['door.mjs', 'node:dns/promises', 'lookup', "a STUN server's address"],
    ['door.mjs', 'node:fs', 'existsSync readFileSync renameSync writeFileSync', 'its bans and settings, kept beside the world'],
    ['door.mjs', 'node:net', 'isIP', 'what an address is'],
    ['door.mjs', 'node:util', 'promisify', 'scrypt, awaited'],
  ] },
}

/** What a file's own words take from each module: names, `default`, `*`. */
function taken(file, words) {
  const out = []
  for (const s of ts.createSourceFile(file, words, ts.ScriptTarget.Latest).statements) {
    if (!(ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) || !s.moduleSpecifier) continue
    const from = s.moduleSpecifier.text, clause = s.importClause, named = clause ? clause.namedBindings : s.exportClause
    if (clause?.name) out.push([from, 'default'])
    if (named?.elements) for (const e of named.elements) out.push([from, (e.propertyName ?? e.name).text])
    else if (named || !clause) out.push([from, '*'])
  }
  return out
}
/** Bundles files as a page would, and answers what is wrong with what they take from Node. `added` is put before a file's own words. */
async function wrong({ files, node }, added = {}) {
  const words = (file) => (added[file] ?? '') + readFileSync(join(here, file), 'utf8')
  let made
  try {
    made = await build({
      absWorkingDir: here, stdin: { contents: files.map((f, i) => `export * as m${i} from './${f}'`).join('\n'), resolveDir: here },
      bundle: true, write: false, metafile: true, logLevel: 'silent', platform: 'browser', format: 'esm', target: 'es2022',
      external: ['node:*', 'node-datachannel', 'node-datachannel/*'],
      plugins: [{ name: 'added', setup(b) { b.onLoad({ filter: /\.mjs$/ }, (a) => { const file = Object.keys(added).find((f) => join(here, f) === a.path); return file && { contents: words(file), loader: 'js' } }) } }],
    })
  } catch (e) { return e.errors?.map((x) => `${x.location?.file ?? 'the bundle'}: ${x.text}`) ?? [String(e)] }
  const listed = new Set(node.flatMap(([file, from, names]) => names.split(' ').map((n) => `${file}: ${n} of ${from}`))), found = new Set()
  for (const [file, { imports }] of Object.entries(made.metafile.inputs)) {
    const outside = imports.filter((i) => i.external)
    if (!outside.length) continue
    const its = taken(file, words(file))
    // (One that no import at the top of the file explains is asked for as it runs: import(), require().)
    for (const { path, kind } of outside) for (const n of kind === 'import-statement' ? its.filter(([from]) => from === path).map(([, n]) => n) : [kind]) found.add(`${file}: ${n} of ${path}`)
  }
  return [...[...found].filter((x) => !listed.has(x)).map((x) => `${x} is not on the list`), ...[...listed].filter((x) => !found.has(x)).map((x) => `${x} is on the list, and no longer taken`)]
}

let failed = 0
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }
for (const [what, bundle] of Object.entries(BUNDLES)) {
  const no = await wrong(bundle)
  check(!no.length, `${what} bundles for a browser's Worker, with nothing of Node but what is listed (${bundle.node.length} lines)${no.map((x) => `\n         ${x}`).join('')}`)
  // The check itself: whatever way somebody takes one more thing from Node, in any of the files, it is seen.
  for (const file of bundle.files) {
    const missed = []
    for (const more of ["import fs from 'node:fs'\n", "import * as fs from 'node:fs'\n", "import { rmdirSync } from 'node:fs'\n", "import 'node:fs'\n", "export * from 'node:fs'\n", "import fs from 'fs'\n", "void import('node:fs')\n"]) if (!(await wrong(bundle, { [file]: more })).some((x) => !no.includes(x))) missed.push(more.trim())
    check(!missed.length, `${file} with one more import of Node's does not${missed.map((x) => `\n         missed: ${x}`).join('')}`)
  }
}
console.log(failed ? `host-bundle: ${failed} FAILED` : 'host-bundle: ok')
process.exit(failed ? 1 : 0)
