// Overlay a fresh, private --fast SF build. Never edit the pinned input.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { skyline } from './far.mjs'
import { latLon, place } from '../../runtime/utm.ts'
import { parseNames } from '../../page/placements.ts'

const [folder, source, out, mode] = process.argv.slice(2)
assert(out && (mode === '--check-skin' || mode === '--diagnose' || (!mode && !existsSync(out))),
  'usage: node pack.mjs solids fast-dist NEW-private-folder | existing-folder --check-skin | - --diagnose')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const pointer = json(join(source, 'sf/current.json'))
const html = readFileSync(join(source, 'sf/index.html'), 'utf8')
const tag = /(<script type="application\/json" id="realm">)(.*?)(<\/script>)/s
const realm = JSON.parse(html.match(tag)[2])
assert.equal(realm.pinned.release, pointer.release)
const bay = join(source, 'bay')
const pinned = 'rules-' + pointer.rulesSha256 + '.bin'
const manifest = join(source, 'sf', pointer.manifest)
const level = json(manifest).levels[0]
const files = readdirSync(folder).filter(name => name.endsWith('.json')).sort()
assert(files.length, 'no solid descriptions')
const entries = [], data = [], lots = []
const existing = realm.bay.heroes.filter(h => h.only !== 'night')
data.push(String(existing.length))
for (const h of existing) {
  const at = place(...h.at), toward = place(...h.toward)
  const turn = Math.atan2(toward.z - at.z, toward.x - at.x)
  data.push([h.sort, Math.round(at.x), Math.round(at.z), Math.round(turn * 1e6)].join(' '))
}
const places = json(join(bay, 'places.json'))
function position(x, z) {
  // latLon rounds to a millionth of a degree, about one cell: step off it until it names this very cell, and by a
  // margin (2e-8 degrees, 2 mm), as another browser's sines end in other last digits.
  const { lat, lon } = latLon(x, z, '10n4250')
  for (const a of [0, -4e-7, 4e-7]) for (const b of [0, -4e-7, 4e-7]) {
    const at = [lat + a, lon + b]
    if ([[0, 0], [2e-8, 2e-8], [2e-8, -2e-8], [-2e-8, 2e-8], [-2e-8, -2e-8]].every(([c, d]) => {
      const check = place(at[0] + c, at[1] + d)
      return check.x === x && check.z === z
    })) return at
  }
  assert.fail('anchor lost precision')
}
for (const file of files) {
  const { lot, base, plan, guessed, runs, walls, doorways = [], supports = [], frontGuesses = [], levels, release,
    wallFinishes = walls?.map(() => 1), frontSources, answers, paints = [], ...unknown } = json(join(folder, file))
  assert.deepEqual(Object.keys(unknown), [], file + ': unknown solid fields')
  assert(Array.isArray(wallFinishes) && wallFinishes.length === walls?.length &&
    wallFinishes.every(f => Number.isInteger(f) && f >= 0 && f <= 3), file + ': expected a finish (0..3) per wall')
  assert(Array.isArray(paints) && paints.every(([tint, code], i) => Number.isInteger(tint) && tint < 256 && tint > (paints[i - 1]?.[0] ?? 0) &&
    Number.isInteger(code) && code >= 0 && code < 2 ** 30), file + ': expected ascending tints, each with a paint of 30 bits')
  lots.push({ lot, plan })
  if (release) assert.equal(release, pointer.release)
  assert.equal(runs.length % 5, 0)
  assert(Array.isArray(frontGuesses) && frontGuesses.every((n, i) =>
    Number.isInteger(n) && n >= 0 && n < runs.length / 5 && (!i || n > frontGuesses[i - 1])), file + ': invalid guessed run')
  const validKind = k => Number.isInteger(k) && k >= 0 && k < 65536
  assert(guessed.every(row => row.length === 6 && validKind(row[5])) &&
    runs.every((k, i) => i % 5 !== 4 || validKind(k)), file + ': invalid packed cell')
  // Bit 16 is confined to this pipe. It never reaches the packed cell.
  const rows = guessed.map(([a, b, c, d, z, k]) => [a, b, c, d, z, k + 65536])
  let guess = 0
  for (let i = 0; i < runs.length; i += 5) {
    const [a, b, y, z, k] = runs.slice(i, i + 5)
    const inferred = frontGuesses[guess] === i / 5
    if (inferred) guess++
    rows.push([a, b, y, y + 1, z, inferred ? k + 65536 : k])
  }
  const low = [lot[0], base - 24, lot[1]], high = [lot[2], base, lot[3]]
  for (const [a, b, c, d, z] of rows) {
    low[0] = Math.min(low[0], a)
    low[1] = Math.min(low[1], c)
    low[2] = Math.min(low[2], z)
    high[0] = Math.max(high[0], b)
    high[1] = Math.max(high[1], d)
    high[2] = Math.max(high[2], z + 1)
  }
  const origin = low.map(v => Math.floor(v / 16) * 16)
  const size = high.map((v, i) => Math.ceil(v / 16) * 16 - origin[i])
  const [x, y, z] = origin
  assert(walls?.length, 'missing wall planes, regenerate solids with solid.py or block.py')
  // The baker reads integers. Keep subcell precision relative to the pack,
  // before rounding large world coordinates to single precision.
  // The baker seats the lowest floor on concrete down to the terrain.
  // The measured front may rise past the estimated roof. Only extend the
  // outer intervals, never a shop plane into a projecting upper storey.
  const planes = walls.map(([a, b, c, d, bottom, top]) => {
    const lo = bottom === base ? 0 : bottom - y
    const hi = (top === levels.at(-1) ? high[1] : top) - y
    return [a - x, b - z, c - x, d - z, lo, hi].map(v => Math.round(v * 10000))
  })
  const tiles = []
  for (let i = Math.floor(x / level.size); i * level.size < x + size[0]; i++) {
    for (let j = Math.floor(z / level.size); j * level.size < z + size[2]; j++) {
      assert(level.tiles[i + '_' + j], 'missing fine tile')
      tiles.push(i, j)
    }
  }
  // Directory signs, props and shop entrances are independent of the tile.
  // Test just inside the original shop wall, along its inward normal.
  places.shops = places.shops.filter(shop => {
    const x = Math.floor(shop.x * 10 - shop.nx * 2)
    const z = Math.floor(shop.z * 10 - shop.nz * 2)
    return x < lot[0] || x >= lot[2] || z < lot[1] || z >= lot[3] ||
      !plan.some(([a, b, w]) => w === z && a <= x && x < b)
  })
  const sort = 10000 + entries.length
  realm.bay.heroes.push({ name: 'Reconstruction ' + sort, sort, foot: y / 10, at: position(x, z), toward: position(x + 100, z) })
  entries.push({ file, sort, origin, size })
  // Use the dominant grid axis from the read cells into the lot. The
  // baker uses this only to set interior posts behind a stepped shop.
  let dx = 0, dz = 0
  for (let i = 0; i < runs.length; i += 5) {
    dx += lot[0] + lot[2] - runs[i] - runs[i + 1]
    dz += lot[1] + lot[3] - 2 * runs[i + 3] - 1
  }
  const inward = Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) || 1 : Math.sign(dz) * 2
  data.push([sort, ...lot, base, inward, levels[1], ...origin, ...size, plan.length, ...plan.flat(), rows.length].join(' '),
    rows.map(row => row.join(' ')).join('\n'), [doorways.length, ...doorways.flat()].join(' '),
    [supports.length, ...supports.flat()].join(' '), [planes.length, ...planes.flat()].join(' '), [tiles.length / 2, ...tiles].join(' '),
    [wallFinishes.length, ...wallFinishes].join(' '), [paints.length, ...paints.flat()].join(' '))
}

if (mode === '--check-skin') assert.deepEqual(json(join(out, 'audit.json')), entries, 'different placements')
if (!mode) mkdirSync(out, { recursive: true })
if (mode) for (const { sort, file } of entries) console.log(sort, file)
const pavement = join(folder, 'tiles')
const tiles = existsSync(pavement) ? pavement : resolve(manifest, '../tiles/0')
const baker = resolve(import.meta.dirname, '../../sf/landmark-baker/Cargo.toml')
const result = spawnSync('cargo', ['run', '--quiet', '--release', '--manifest-path', baker, '--bin', 'recon', '--',
  out, join(bay, pinned), join(bay, 'landmarks.bin'), join(bay, 'kerbs.bin'), tiles, ...(mode ? [mode] : [])],
{ input: data.join('\n'), stdio: ['pipe', 'inherit', 'inherit'] })
if (result.error) throw result.error
assert.equal(result.status, 0, 'reconstruction rejected')
if (mode) process.exit(0)
// Reserve exactly the appended wall survey words this bundle can supply.
realm.bay.wallFinishWords = Number(readFileSync(join(out, 'finish-words'), 'utf8'))
realm.bay.wallPaintWords = Number(readFileSync(join(out, 'paint-words'), 'utf8'))
writeFileSync(join(out, 'audit.json'), JSON.stringify(entries))
const dist = join(out, 'dist')
cpSync(source, dist, { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE })
function install(name, bytes) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const row = pointer.offline.objects.find(r => r.path === 'bay/' + name)
  if (row) Object.assign(row, { bytes: bytes.length, wire: bytes.length, sha256 })
  writeFileSync(join(dist, 'bay', name), bytes)
}
install('landmarks.bin', readFileSync(join(out, 'landmarks.bin')))
install('places.json', Buffer.from(JSON.stringify(places)))
install('heroes.json', Buffer.from(JSON.stringify(realm.bay.heroes)))
// The shops' own names (learn/signs.py), if the street has them: the list, its pictures and the word in the realm that shows them.
const hung = resolve(folder, '../names')
if (existsSync(join(hung, 'names.json'))) {
  const { version, names } = json(join(hung, 'names.json'))
  const { refused } = parseNames({ version, names })
  assert.deepEqual(refused, [], 'shop names')
  mkdirSync(join(dist, 'sf/names'), { recursive: true })
  for (const { picture } of names) copyFileSync(join(hung, picture), join(dist, 'sf/names', picture))
  writeFileSync(join(dist, 'sf/names/names.json'), JSON.stringify({ version, names }))
  realm.names = 'names/names.json'
}
skyline(out, realm, pointer, lots, existsSync(pavement) ? pavement : null)
writeFileSync(join(dist, 'sf/current.json'), JSON.stringify(pointer))
writeFileSync(join(dist, 'sf/index.html'), html.replace(tag, (_, start, body, end) => start + JSON.stringify(realm).replaceAll('<', '\\u003c') + end).replaceAll(realm.pinned.release, pointer.release))
console.log(dist)
