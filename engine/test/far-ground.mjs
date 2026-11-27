// The far model is the survey's squares and the landmarks (#60): past its handover the world leaves a coarse column
// empty only where the far faces draw the whole of it, and makes every other. From the Golden Gate's shore camera the
// Marin Headlands behind the north tower are past the survey, and the page had left them empty air: open sea where
// the hills are. The bridge's own far tiles hold its faces and none of the ground under its Marin end.
//
// With no GPU: the world's choice for a column, with its workers and the GPU stubbed, and the far listing's
// `drawsWhole`. With `--far <far.json or a release manifest>`, the same choices against that release's own listing.
//
//   node test/far-ground.mjs [--far ~/Developer/voxelwright/engine/dist-sf/sf/releases/<sha>/manifest.json]
import { readFileSync } from 'node:fs'
import { arg } from './kit.mjs'

globalThis.GPUBufferUsage ??= { STORAGE: 128, COPY_DST: 8, UNIFORM: 64 }
const sent = []
globalThis.Worker = class { postMessage(m) { if (m && 'level' in m && 'sx' in m) sent.push(m) } terminate() {} }
const { World, SIDE } = await import('../page/world.ts')
const { drawsWhole, grounded } = await import('../page/far.ts')

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const READY = 3

// Places in the world's cells (10 cm, x east and z south of 500,000 E and 4,250,000 N, UTM 10N).
const SHORE = [462314, 650, 653797] // sf/landmark-views.json: the Golden Gate Bridge from the shore
const MARIN = [451360, 614800] // Wolfback Ridge over Sausalito, 4 km past the north tower: no survey square
const UNDER = [458000, 629000] // the bridge's Marin end, in its own far tile (91_125)
const TOWN = [536300, 680200] // Salesforce Tower
const PALACE = [486523, 659290] // the Palace of Fine Arts, 2.6 km east of the shore camera

// A far listing as pack.mjs writes it: a block of tiles of the survey, and the bridge's tiles that hold only its faces.
const listing = { version: 1, size: 5000, bands: [4, 1, 0], lods: [], tiles: {}, landmarks: ['91_125', '91_126', '91_127', '91_128'] }
for (let x = 92; x < 118; x++) for (let z = 128; z < 146; z++) listing.tiles[`${x}_${z}`] = [null]
for (const key of listing.landmarks) listing.tiles[key] = [null]
const tileOf = ([x, z]) => `${Math.floor(x / 5000)}_${Math.floor(z / 5000)}`

console.log('far listing')
const owned = grounded(listing), whole = drawsWhole(listing)
check(!owned.has(tileOf(UNDER)) && owned.has(tileOf(TOWN)), "the bridge's own tiles are not grounded; the survey's are")
check(!whole(MARIN[0], MARIN[1], MARIN[0] + 5000, MARIN[1] + 5000), 'a tile of Marin past the listing is not drawn whole')
check(!whole(UNDER[0], UNDER[1], UNDER[0] + 100, UNDER[1] + 100), 'nor is ground under the bridge, whose tile holds only its faces')
check(whole(TOWN[0] - 20000, TOWN[1] - 20000, TOWN[0] + 20000, TOWN[1] + 20000), 'four kilometres round Salesforce Tower are drawn whole')
check(!whole(455000, TOWN[1], 465000, TOWN[1] + 5000), 'a box that straddles the listing\'s edge is not')
check(drawsWhole({ ...listing, landmarks: undefined })(UNDER[0], UNDER[1], UNDER[0] + 100, UNDER[1] + 100), 'a listing without `landmarks` (an older release) hands over every listed tile, as before')

console.log('world past the handover')
// Boxes of 4 sectors a side, ten of them: the ninth is 6.6 km across, and holds Marin and the Marina from the shore.
const device = { createBuffer: () => ({ destroy() {} }), queue: { writeBuffer() {} } }
const world = new World(device, { grid: [4, 4, 4], levels: 10, poolWords: 1 << 16, workers: 120 })
world.farFrom = 5
world.farDraws = whole
world.update(SHORE)
/** The state of a column at `level` holding (x, z): made empty (READY) or asked (any other). */
const column = (level, [x, z]) => {
  const l = world.levels[level], size = SIDE << level, sx = Math.floor(x / size), sz = Math.floor(z / size)
  const ys = Array.from({ length: l.grid[1] }, (_, i) => l.origin[1] + i)
  if (!l.holds(sx, ys[0], sz)) return 'outside'
  return ys.every((sy) => l.state[l.slot(sx, sy, sz)] === READY) ? 'empty' : sent.some((m) => m.level === level && m.sx === sx && m.sz === sz) ? 'asked' : 'queued'
}
for (const level of [8, 9]) {
  check(column(level, MARIN) === 'asked', `level ${level}: Marin's column is made from its tiles (${column(level, MARIN)})`)
  check(column(level, UNDER) === 'asked', `level ${level}: the column under the bridge's Marin end is made (${column(level, UNDER)})`)
}
check(column(8, PALACE) === 'empty', `level 8: the Palace of Fine Arts' column, inside the far faces, is left empty unasked (${column(8, PALACE)})`)
check(sent.every((m) => m.level < world.farFrom || !whole(m.sx * (SIDE << m.level), m.sz * (SIDE << m.level), (m.sx + 1) * (SIDE << m.level), (m.sz + 1) * (SIDE << m.level))), 'past the handover nothing the far faces draw whole is asked for')

const real = arg('far', null)
if (real) {
  console.log(`the listing of ${real}`)
  const read = JSON.parse(readFileSync(real, 'utf8')), far = read.far ?? read, drawn = drawsWhole(far)
  check(!drawn(MARIN[0], MARIN[1], MARIN[0] + 1, MARIN[1] + 1), 'Wolfback Ridge is not drawn by far faces')
  check(drawn(TOWN[0], TOWN[1], TOWN[0] + 1, TOWN[1] + 1), 'Salesforce Tower is')
  console.log(`    ${Object.keys(far.tiles).length} tiles listed, ${far.landmarks?.length ?? 0} of them only landmarks' (${(far.landmarks ?? []).join(' ') || 'an older listing'})`)
}
console.log(failures.length ? `${failures.length} failed` : 'all ok')
process.exit(failures.length ? 1 : 0)
