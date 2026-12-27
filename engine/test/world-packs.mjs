// A shared world stands on the whole of its release (#2580): the landmarks, tunnels and place rules that ground.mjs read
// reach the core in the world's process, by the way a server really takes: serve.mjs, serve/world-host.mjs, the
// worker's workerData, world.mjs, bay.ts `hold` and `prepare`. Two small made-up releases of one tile: one has a
// tunnel, a landmark and a rules pack that repaints its building, the other has none of them. The world is asked what its cells
// are; no page and no GPU. The core must be built (npm run core).
//
//   node test/world-packs.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ground } from '../ground.mjs'
import { place } from '../runtime/utm.ts'
import { groundHanded } from '../serve/world-host.mjs'
import { encodePlaceRules, SF_PLACE_RULES } from '../sf/place-rules.mjs'
import { encodeTunnels, SF_TUNNELS } from '../sf/tunnels.mjs'
import { serve } from './kit.mjs'

const scratch = mkdtempSync(join(tmpdir(), 'engine-world-packs-')), sha = (b) => createHash('sha256').update(b).digest('hex')
let passed = 0
const check = (ok, what) => { assert.ok(ok, what); passed++; console.log(`  ok   ${what}`) }

// ── One tile of flat ground, with one building on it ─────────────────────
const SIZE = 2500, GROUND = 600, ROOF = 900, WALL = 8 | (3 << 8), PAINT = 166
/** The landmark, from the engine's own list; the tile is the one it stands on. */
const HERO = JSON.parse(readFileSync(new URL('../sf/heroes.json', import.meta.url), 'utf8')).find((h) => h.sort === 1)
const heroAt = place(...HERO.at), tx = Math.floor(heroAt.x / SIZE), tz = Math.floor(heroAt.z / SIZE), X = tx * SIZE, Z = tz * SIZE
const low = [X + 1900, Z + 300], high = [X + 2100, Z + 460]
function tile() {
  const gstep = 50, gw = 51, tstep = 20, tw = 126, out = []
  const i32 = (...v) => out.push(Buffer.from(new Int32Array(v).buffer)), i16 = (v, n) => out.push(Buffer.from(new Int16Array(n).fill(v).buffer))
  i32(0x31594142, X, Z, SIZE, gstep, gw, X, Z, tstep, tw, X, Z, 1, 4, 0, 0)
  i16(GROUND, gw * gw); i16(-32768, tw * tw)
  out.push(Buffer.alloc(tw * tw), Buffer.alloc(tw * tw))
  i32(0, 4, WALL, WALL, 30 | (26 << 8) | (1 << 16), ROOF)
  i32(low[0], low[1], 3, high[0], low[1], 3, high[0], high[1], 3, low[0], high[1], 7)
  return Buffer.concat(out)
}
/** A level tunnel 20 m under the ground, along x. */
const TUNNEL = { ...SF_TUNNELS[0], px_i: X + 200, pz_i: Z + 2100, px_f: 0, pz_f: 0, ux: 1, uz: 0, vx: 0, vz: 1, len: 1600, knots: [{ d: 0, y: 400, slope: 0 }, { d: 1600, y: 400, slope: 0 }] }
const RULES = Buffer.from(encodePlaceRules({ ...SF_PLACE_RULES, wallOverrides: [{ minX: low[0], maxX: high[0], minZ: low[1], maxZ: high[1], minY: GROUND, minRoof: GROUND + 50, bldgLow: low, bldgHigh: high, colour: PAINT }] }))

/** Writes a release as a folder has one; `beside` is what lies in its bay/. */
function release(name, beside, said = {}) {
  const dir = join(scratch, name), body = tile(), path = `tiles/0/${tx}_${tz}.bay`
  const buildings = said.buildings ? { version: 1, source: sha('survey'), rulesSha256: said.rulesSha256 } : undefined
  const manifest = JSON.stringify({ version: 1, buildings, frame: '10n4250', names: {}, credits: [], levels: [{ level: 0, size: SIZE, gstep: 10, sea: [], tiles: { [`${tx}_${tz}`]: { path, bytes: body.length, sha256: sha(body) } } }] })
  const id = sha(manifest), root = join(dir, 'sf', 'releases', id)
  mkdirSync(join(root, 'tiles', '0'), { recursive: true }); mkdirSync(join(dir, 'bay'))
  writeFileSync(join(root, path), body); writeFileSync(join(root, 'manifest.json'), manifest)
  writeFileSync(join(dir, 'sf', 'current.json'), JSON.stringify({ version: 1, release: id, manifest: `releases/${id}/manifest.json`, ...said }))
  // Marks of no road at all: without them a server makes the city's from whatever graphs this machine has.
  for (const [file, bytes] of Object.entries({ 'marks-squares.bin': Buffer.from(new Int32Array([0x4b52414d, 0, 0]).buffer), ...beside })) writeFileSync(join(dir, 'bay', file), bytes)
  return dir
}

/** What a world of its own, on a real server, says some cells are. */
async function cells(name, dir) {
  const server = await serve('/dev/null', ['--world', join(scratch, `${name}.log`), '--release', dir, '--release-cache', join(scratch, 'kept'), '--arrive', `${X + 1250},${GROUND + 1},${Z + 1250},0`, '--ground-wait', '30000'])
  try {
    const at = async (x, y, z) => { const r = await fetch(`${server.url}/world/at?x=${Math.round(x)}&y=${y}&z=${Math.round(z)}`); assert.equal(r.status, 200, await r.clone().text()); return r.json() }
    return { wall: await at(low[0] + 100, GROUND + 100, low[1] + 80), bore: await at(X + 1000, 410, Z + 2148), rock: await at(X + 1000, 410, Z + 1700), tower: await at(heroAt.x, GROUND + 1000, heroAt.z) }
  } finally { server.stop() }
}

try {
  // A pack the worker reads and the host does not name is lost without a word: every one of them is named.
  const reads = new Set([...readFileSync(new URL('../world.mjs', import.meta.url), 'utf8').matchAll(/\bGROUND\??\.(\w+)/g)].map((m) => m[1]))
  const hands = groundHanded({}, { wait: 1, most: 1, players: 1 })
  assert.deepEqual([...reads].filter((k) => !(k in hands)), [], 'world.mjs reads these of its ground and the host does not hand them over')
  check(reads.size > 10, `the host names all ${reads.size} things world.mjs reads of its ground`)
  assert.equal(groundHanded(null, {}), null, 'a generated town is handed no ground')

  const has = await cells('has', release('has', { [`rules-${sha(RULES)}.bin`]: RULES, 'tunnels.bin': encodeTunnels([TUNNEL]), 'heroes.json': JSON.stringify([HERO]) }, { buildings: 1, rulesSha256: sha(RULES) }))
  const not = await cells('not', release('not', { 'heroes.json': '[]' }))
  console.log(`       with: ${JSON.stringify(has)}\n       without: ${JSON.stringify(not)}`)
  check(has.wall.ground === GROUND && not.wall.ground === GROUND && not.rock.material !== 0 && has.rock.kind === not.rock.kind, 'both worlds hold the same tile')
  check(not.wall.kind === WALL && has.wall.kind === ((WALL & 15) | (PAINT << 8)), `the release's own rules paint the building's wall (${not.wall.kind} without them, ${has.wall.kind} with)`)
  check(not.bore.material !== 0 && has.bore.kind === 0, 'its tunnel is open under the ground, and solid earth where it has none')
  check(not.tower.kind === 0 && has.tower.material !== 0, 'its landmark stands 100 m up, and air is there where it has none')

  // Rules that are not the ones the pointer names never reach a world: the server's start fails (ground.mjs).
  const named = { rulesSha256: sha(RULES) }, refused = /place rules do not match release/
  await assert.rejects(ground(release('missing', {}, named)), refused)
  await assert.rejects(ground(release('cut', { [`rules-${sha(RULES)}.bin`]: RULES.subarray(0, 40) }, named)), refused)
  check(true, 'a rules pack the pointer names that is missing or cut short stops the start')
  console.log(`world-packs: ok (${passed} checks)`)
} finally { rmSync(scratch, { recursive: true, force: true }) }
