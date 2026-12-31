// Overlay a fresh, private --fast SF build. Never edit the pinned input.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { skyline, type FastPointer, type Lot, type ReconRealm, type Solid } from './far.ts'
import { latLon, place } from '../../runtime/utm.ts'
import type { PlacesPayload } from '../../page/places-data.ts'
import type { ReleaseLevel, ReleaseManifest } from '../../sf/place-rules.ts'
import type { Vec3 } from '../../sf/shapes.ts'

/** A packed building in `audit.json`: the file it came from, its number among the landmarks, and the box of cells (x, y, z) that check_pack.ts compares. */
export interface AuditEntry { file: string; sort: number; origin: Vec3; size: Vec3 }

const [folder, source, out] = process.argv.slice(2)
assert(out && !existsSync(out), 'usage: node pack.ts solids fast-dist NEW-private-folder')
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const pointer: FastPointer = json(join(source, 'sf/current.json'))
const html = readFileSync(join(source, 'sf/index.html'), 'utf8')
const tag = /(<script type="application\/json" id="realm">)(.*?)(<\/script>)/s
const realm: ReconRealm = JSON.parse(html.match(tag)![2]) // every built page has the record
assert.equal(realm.pinned.release, pointer.release)
const bay = join(source, 'bay')
const pinned = 'rules-' + pointer.rulesSha256 + '.bin'
const manifest = join(source, 'sf', pointer.manifest)
const level: ReleaseLevel = (json(manifest) as ReleaseManifest).levels[0]
const files = readdirSync(folder).filter(name => name.endsWith('.json')).sort()
assert(files.length, 'no solid descriptions')
const entries: AuditEntry[] = [], data: string[] = [], lots: Lot[] = []
const existing = realm.bay.heroes.filter((h) => h.only !== 'night')
data.push(String(existing.length))
for (const h of existing) {
  const at = place(...h.at), toward = place(...h.toward)
  const turn = Math.atan2(toward.z - at.z, toward.x - at.x)
  data.push([h.sort, Math.round(at.x), Math.round(at.z), Math.round(turn * 1e6)].join(' '))
}
const places: PlacesPayload = json(join(bay, 'places.json'))
function position(x: number, z: number): [lat: number, lon: number] {
  // latLon rounds to a millionth of a degree, about one cell: step off it until it names this very cell, and by a
  // margin (2e-8 degrees, 2 mm), as another browser's sines end in other last digits.
  const { lat, lon } = latLon(x, z, '10n4250')! // null only for a frame it cannot read
  for (const a of [0, -4e-7, 4e-7]) for (const b of [0, -4e-7, 4e-7]) {
    const at: [lat: number, lon: number] = [lat + a, lon + b]
    if ([[0, 0], [2e-8, 2e-8], [2e-8, -2e-8], [-2e-8, 2e-8], [-2e-8, -2e-8]].every(([c, d]) => {
      const check = place(at[0] + c, at[1] + d)
      return check.x === x && check.z === z
    })) return at
  }
  assert.fail('anchor lost precision')
}
for (const file of files) {
  const { lot, base, plan, guessed, runs, release }: Solid = json(join(folder, file))
  lots.push({ lot, plan })
  if (release) assert.equal(release, pointer.release)
  assert.equal(runs.length % 5, 0)
  const rows = guessed
  for (let i = 0; i < runs.length; i += 5) {
    const [a, b, y, z, k] = runs.slice(i, i + 5)
    rows.push([a, b, y, y + 1, z, k])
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
  const origin = low.map(v => Math.floor(v / 16) * 16) as Vec3 // `map` keeps the three
  const size = high.map((v, i) => Math.ceil(v / 16) * 16 - origin[i]) as Vec3
  const [x, y, z] = origin
  const tiles: number[] = []
  for (let i = Math.floor(x / level.size); i * level.size < x + size[0]; i++) {
    for (let j = Math.floor(z / level.size); j * level.size < z + size[2]; j++) {
      assert(level.tiles[i + '_' + j], 'missing fine tile')
      tiles.push(i, j)
    }
  }
  // Directory signs, props and shop entrances are independent of the tile.
  // Test just inside the original shop wall, along its inward normal.
  places.shops = places.shops.filter((shop) => {
    const x = Math.floor(shop.x * 10 - shop.nx * 2)
    const z = Math.floor(shop.z * 10 - shop.nz * 2)
    return x < lot[0] || x >= lot[2] || z < lot[1] || z >= lot[3] ||
      !plan.some(([a, b, w]) => w === z && a <= x && x < b)
  })
  const sort = 10000 + entries.length
  realm.bay.heroes.push({ name: 'Reconstruction ' + sort, sort, foot: y / 10, at: position(x, z), toward: position(x + 100, z) })
  entries.push({ file, sort, origin, size })
  data.push([sort, ...lot, base, ...origin, ...size, plan.length, ...plan.flat(), rows.length].join(' '),
    rows.map((row) => row.join(' ')).join('\n'), [tiles.length / 2, ...tiles].join(' '))
}

mkdirSync(out, { recursive: true })
const baker = resolve(import.meta.dirname, '../../sf/landmark-baker/Cargo.toml')
const result = spawnSync('cargo', ['run', '--quiet', '--release', '--manifest-path', baker, '--bin', 'recon', '--',
  out, join(bay, pinned), join(bay, 'landmarks.bin'), join(bay, 'kerbs.bin'), resolve(manifest, '../tiles/0')],
{ input: data.join('\n'), stdio: ['pipe', 'inherit', 'inherit'] })
if (result.error) throw result.error
assert.equal(result.status, 0, 'reconstruction rejected')
writeFileSync(join(out, 'audit.json'), JSON.stringify(entries))
const dist = join(out, 'dist')
cpSync(source, dist, { recursive: true, dereference: true, mode: constants.COPYFILE_FICLONE })
function install(name: string, bytes: Buffer) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const row = pointer.offline.objects.find((r) => r.path === 'bay/' + name)
  if (row) Object.assign(row, { bytes: bytes.length, wire: bytes.length, sha256 })
  writeFileSync(join(dist, 'bay', name), bytes)
}
install('landmarks.bin', readFileSync(join(out, 'landmarks.bin')))
install('places.json', Buffer.from(JSON.stringify(places)))
install('heroes.json', Buffer.from(JSON.stringify(realm.bay.heroes)))
skyline(out, realm, pointer, lots)
writeFileSync(join(dist, 'sf/current.json'), JSON.stringify(pointer))
writeFileSync(join(dist, 'sf/index.html'), html.replace(tag, (_, start: string, body: string, end: string) => start + JSON.stringify(realm).replaceAll('<', '\\u003c') + end).replaceAll(realm.pinned.release, pointer.release))
console.log(dist)
