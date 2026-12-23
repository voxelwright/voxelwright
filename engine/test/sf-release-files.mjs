// The realm's build hard-links the city's files and their Brotli copies out of ~/.village where the disk cannot share
// blocks (sf/release-files.mjs, #2423), so a write in place to its output would change the owner's originals. Here a
// small release is placed as the build places it, then written over as the build writes, and the originals are read
// back: (a) their bytes are the same after every such write; (b) a write in place, which this cannot stop, is found by
// `changed()`, which fails the build; (c) links are followed, dot names left out, and a refused way falls to the next;
// (d) the threads' sums name the same Brotli copies as one hash in line; (e) a job aside returns what it makes in line,
// and its error.
//
//   node test/sf-release-files.mjs
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aside } from '../sf/build-aside.mjs'
import { kerbsBytes, kerbsIn } from '../sf/kerbs.mjs'
import { releaseFiles, sumFiles, writeApart } from '../sf/release-files.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (statSync(join(dir, e.name)).isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))
const hash = (file, tail = '') => createHash('sha256').update(readFileSync(file)).update(tail).digest('hex')
const bytesOf = (dir) => JSON.stringify(files(dir).sort().map((f) => [f, hash(f)]))
const root = mkdtempSync(join(tmpdir(), 'sf-release-files-'))
try {
  const village = join(root, 'village'), src = join(village, 'release'), shared = join(village, 'shared'), br = join(village, 'br')
  const put = (path, text) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
  put(join(src, 'manifest.json'), '{"levels":[]}')
  put(join(src, 'tiles/0/1_2.bay'), 'a tile of cells')
  put(join(src, 'packs/landing.pack'), 'a pack the stage had already')
  put(join(src, 'wire.json'), 'sizes the stage had already')
  put(join(src, '.bay-store/object'), 'the store')
  put(join(shared, 'names/1_2.json'), '["Pine"]')
  put(join(br, 'tile.br'), 'the copy')
  put(join(br, 'other.br'), 'another copy')
  symlinkSync(join(shared, 'names'), join(src, 'names'))
  symlinkSync(join(shared, 'names/1_2.json'), join(src, 'one-name.json'))
  utimesSync(join(src, 'tiles/0/1_2.bay'), 1e9, 1e9) // (Old, as a release is: a clock tick must not hide a write.)
  const before = bytesOf(village)

  console.log('placed by hard links, then written over as the build writes')
  {
    const out = join(root, 'linked'), placed = releaseFiles(['link', 'copy'])
    placed.placeTree(src, out)
    const tile = join(out, 'tiles/0/1_2.bay')
    check(statSync(tile).ino === statSync(join(src, 'tiles/0/1_2.bay')).ino, 'a tile is the original, not a copy')
    check(!existsSync(join(out, '.bay-store')), 'not what the stage keeps for itself')
    check(lstatSync(join(out, 'one-name.json')).isFile() && readFileSync(join(out, 'names/1_2.json'), 'utf8') === '["Pine"]', 'a link in the stage comes as the file it names')
    placed.place(join(br, 'tile.br'), `${tile}.br`)
    placed.place(join(br, 'other.br'), `${tile}.br`)
    check(readFileSync(`${tile}.br`, 'utf8') === 'another copy', 'a name placed twice holds the last')
    writeApart(join(out, 'packs/landing.pack'), 'this build\'s pack')
    writeApart(join(out, 'wire.json'), '{}')
    writeApart(join(out, 'packs/new.pack'), 'new')
    check(readFileSync(join(out, 'packs/landing.pack'), 'utf8') === 'this build\'s pack' && readFileSync(join(out, 'wire.json'), 'utf8') === '{}', 'the output holds what was written')
    check(bytesOf(village) === before, 'every original has the bytes it had')
    check(placed.changed().length === 0, 'and none is reported')
    rmSync(out, { recursive: true })
    check(bytesOf(village) === before, 'nor does clearing the output touch one')
  }

  console.log('a write in place')
  {
    const out = join(root, 'spoiled'), placed = releaseFiles(['link'])
    placed.placeTree(src, out)
    writeFileSync(join(out, 'tiles/0/1_2.bay'), 'a tile of CELLS')
    check(placed.changed().join() === join(src, 'tiles/0/1_2.bay'), 'is reported by its original\'s name, same length or not')
    writeFileSync(join(src, 'tiles/0/1_2.bay'), 'a tile of cells')
  }

  console.log('the ways')
  {
    const placed = releaseFiles(), out = join(root, 'any')
    placed.placeTree(src, out)
    check(Object.values(placed.counts).reduce((a, b) => a + b) === 6, `each file one way (${placed.said()})`)
    check(files(out).every((f) => readFileSync(f).equals(readFileSync(join(src, f.slice(out.length + 1))))), 'with its bytes')
    const copied = releaseFiles(['copy'])
    copied.placeTree(src, join(root, 'copied'))
    writeFileSync(join(root, 'copied/tiles/0/1_2.bay'), 'mine')
    check(bytesOf(village) === before && copied.counts.copy === 6, 'a copy is the output\'s own')
    let threw = null
    try { placed.place(join(src, 'missing'), join(out, 'missing')) } catch (error) { threw = error.code }
    check(threw === 'ENOENT', 'a missing original is an error')
  }

  console.log('threads')
  {
    const list = Array.from({ length: 53 }, (_, i) => { const f = join(root, 'sums', String(i)); put(f, `file ${i % 40}`); return f })
    const sums = await sumFiles(list, 'q11', 3)
    check(sums.length === 53 && list.every((f, i) => sums[i] === hash(f, 'q11')), 'each sum is its own file\'s, in order')
    check((await sumFiles([], 'q11', 3)).length === 0, 'none for no files')
    let threw = null
    try { await sumFiles([...list, join(root, 'gone')], 'q11', 3) } catch (error) { threw = error.code }
    check(threw === 'ENOENT', 'a file that cannot be read is an error')
    const graphs = join(root, 'graphs')
    mkdirSync(graphs)
    const { bytes } = await aside('kerbs', { graphs })
    check(Buffer.isBuffer(bytes) && bytes.equals(kerbsBytes(kerbsIn(graphs))), 'a job aside makes what it makes in line')
    threw = null
    try { await aside('kerbs', { graphs: join(root, 'no-graphs') }) } catch (error) { threw = error.code }
    check(threw === 'ENOENT', 'and its error comes back')
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failures.length) { console.log(`\nsf-release-files: ${failures.length} failed`); process.exit(1) }
console.log('\nsf-release-files: all passed')
