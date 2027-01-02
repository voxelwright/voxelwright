// Verifies the systemic SF neighborhood character pipeline (#93):
//   1. Configurable GTA-style parody branding (`sf/brands.json`) replaces trademarked chains
//      (Whole Foods, Target, Starbucks, Walgreens, Chase, etc.) while preserving independent local shops.
//   2. Editing `brands.json` or adding a per-place override deterministically regenerates `bay/places.json`
//      and `bay/map.bin` POI labels with zero code edits.
//   3. Open-data raw catalog (`sf/places-raw.json.br`) covers Noe Valley Town Square + 24th Street
//      (pizzeria, burger joint, ice cream, coffee, books, florist, corner store, Whole Foods parody)
//      as well as major SF neighborhoods citywide (North Beach, Castro, Mission, Hayes Valley, Chinatown, Richmond).
//   4. Procedural 3D voxel prop kit (`page/neighborhood-props.ts`) builds valid non-empty meshes.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPlaces, compileBrandRules, DEFAULT_BRANDS, DEFAULT_HEROES, DEFAULT_PLAZAS, DEFAULT_RAW, insideHero, isTransitStopPoi, loadHeroExclusions } from '../../../engine/sf/places.ts'
import { bladeAlong } from '../../../engine/page/sign-slots.ts'
import { neighborhoodPropKit } from '../../../engine/page/neighborhood-props.ts'
import { createNeighborhood } from '../src/neighborhood.ts'
import { patioStands } from '../src/prop-breakage.ts'
import { footprintsMeet, storefrontId } from '../../../engine/page/storefront-layout.ts'
import { CHR_STATIC_FLOATS } from '../../../engine/page/character-format.ts'
import { NAMED } from '../../../engine/page/moves.ts'
import { chance } from '../../../engine/page/residents.ts'
import { createAnimInstance, crowdVariety, stepCharacterAnim } from '../../../kits/characters/character-anim.ts'
import { borrowClips } from '../../../kits/characters/character-borrow.ts'
import { donors, player, roster } from '../../../kits/test/motion/cast.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

// The neighborhood stops building when a frame's few milliseconds are up and goes on in the next frame. The clock stands
// still in here, so that what one frame builds is the same on a slow machine as on a fast one.
const still = performance.now()
performance.now = () => still

// 1. Unit checks on brand parody matcher & configurability
{
  const cfg = JSON.parse(readFileSync(DEFAULT_BRANDS, 'utf8'))
  const rules = compileBrandRules(cfg)

  const wf = rules.resolve({ n: 'Whole Foods Market', b: 'Whole Foods Market', c: 'supermarket', x: 50240, z: 71580 })
  assert.equal(wf.name, 'Whole Moods Market')
  assert.equal(wf.brandId, 'whole-foods')
  assert.equal(wf.parodyOf, 'Whole Foods Market')

  const tgt = rules.resolve({ n: 'Target', b: 'Target', c: 'supermarket', x: 51000, z: 70000 })
  assert.equal(tgt.name, 'Bullseye Mart')
  assert.equal(tgt.brandId, 'target')

  const sbux = rules.resolve({ n: 'Starbucks', b: 'Starbucks', c: 'coffee', x: 50200, z: 71600 })
  assert.equal(sbux.name, 'Starbuxx Coffee')

  const carbon = rules.resolve({ n: 'Carbon Health', b: 'Carbon Health', c: 'urgent_care', x: 50522, z: 69570 })
  assert.equal(carbon.name, 'Carbonic Health')
  assert.equal(carbon.short, 'CARBONIC HEALTH')
  assert.equal(carbon.brandId, 'carbon-health')
  assert.equal(carbon.category, 'urgent_care')

  const gohealth = rules.resolve({ n: 'Ucsf Health-gohealth Urgent Care', c: 'urgent_care', x: 49963, z: 70134 })
  assert.equal(gohealth.name, 'GoWell Urgent Care')
  assert.equal(gohealth.brandId, 'gohealth')
  assert.equal(gohealth.category, 'urgent_care')

  const minute = rules.resolve({ n: 'Minuteclinic At Cvs', c: 'urgent_care', x: 46100, z: 71500 })
  assert.equal(minute.brandId, 'minuteclinic')
  assert.equal(minute.category, 'urgent_care')

  const indep = rules.resolve({ n: 'Haystack Pizza', c: 'pizza', x: 50290, z: 71590 })
  assert.equal(indep.name, 'Haystack Pizza')
  assert.equal(indep.parodyOf, null)
  assert.equal(indep.brandId, null)

  // Word-boundary safety: short brand tokens like "gap" or "amc" must NOT match inside unrelated words
  const agave = rules.resolve({ n: 'Agave Cafe', c: 'coffee', x: 50100, z: 71500 })
  assert.equal(agave.name, 'Agave Cafe')
  assert.equal(agave.parodyOf, null)

  const scam = rules.resolve({ n: 'Camcorders Plus', c: 'boutique', x: 50100, z: 71500 })
  assert.equal(scam.parodyOf, null)
}

// 2. Full city build check on committed SF open-data catalog
const built = buildPlaces()
assert.ok(built.stats.shops >= 8000, `expected >= 8000 citywide storefronts, got ${built.stats.shops}`)
assert.ok(built.stats.plazas >= 200, `expected >= 200 SF plazas/parks, got ${built.stats.plazas}`)
assert.ok(built.stats.parodyShops >= 300, `expected >= 300 parody chain storefronts, got ${built.stats.parodyShops}`)
assert.ok(built.stats.parodyBrandsMatched >= 30, `expected >= 30 distinct chains matched, got ${built.stats.parodyBrandsMatched}`)
assert.ok(built.stats.mapPlaces >= 40, `expected >= 40 map POIs, got ${built.stats.mapPlaces}`)

// Every shop must have a valid outward unit normal and positive facade width
for (const s of built.data.shops) {
  const nLen = Math.hypot(s.nx, s.nz)
  assert.ok(Math.abs(nLen - 1) < 0.02, `non-unit wall normal on ${s.n}: (${s.nx}, ${s.nz})`)
  assert.ok(s.w >= 2.0, `degenerate facade width on ${s.n}: ${s.w}`)
  assert.ok(s.sw >= 0, `negative sidewalk clearance on ${s.n}: ${s.sw}`)
}

// 3. Showcase verification: Noe Valley Town Square + 24th Street corridor
const nvx = 50299.5, nvz = 71596.7
const nvPlaza = built.data.plazas.find((p) => p.id === 'noe-valley-town-square')
assert.ok(nvPlaza, 'Noe Valley Town Square must exist in compiled plazas')
assert.equal(nvPlaza.t, 'town_square')
assert.ok(Math.hypot(nvPlaza.x - nvx, nvPlaza.z - nvz) < 40, 'Noe Valley Town Square centroid should match real square')
assert.ok(nvPlaza.cfg.pav === 1 && nvPlaza.cfg.lit === 1 && nvPlaza.cfg.arch === 1 && nvPlaza.cfg.crowd >= 16, 'Noe Valley Town Square should have pavilion, string lights, archway & lively crowd')
assert.ok(built.mapPlaces.some((m) => m.name === 'Noe Valley Town Square'), 'Noe Valley Town Square must appear in map POIs')

const nvShops = built.data.shops.filter((s) => Math.hypot(s.x - nvx, s.z - nvz) < 260)
const nvCats = new Set(nvShops.map((s) => s.c))
for (const want of ['pizza', 'burger', 'ice_cream', 'coffee', 'books', 'florist', 'supermarket']) {
  assert.ok(nvCats.has(want), `Noe Valley 24th St missing category "${want}" (found: ${[...nvCats].join(', ')})`)
}
assert.ok(
  nvShops.some((s) => s.br === 'whole-foods' && s.n === 'WHOLE MOODS'),
  'Whole Foods on 24th St must compile with configured GTA-style parody name',
)
const corner24th = nvShops.find((s) => s.n === 'Trad Bone Broth')
assert.ok(corner24th, '3903 24th St corner storefront must exist in compiled Noe Valley storefronts')
assert.ok(
  corner24th.nz < -0.9 && Math.hypot(corner24th.x - 50230.5, corner24th.z - 71604.7) < 5,
  `3903 24th St corner storefront must face 24th Street (got x=${corner24th.x}, z=${corner24th.z}, nx=${corner24th.nx}, nz=${corner24th.nz})`,
)

// 3b. Urgent care clinics across San Francisco, including Market & Buchanan (1998 Market St) (#135)
const urgentCare = built.data.shops.filter((s) => s.c === 'urgent_care')
assert.ok(urgentCare.length >= 12, `expected >= 12 citywide urgent care clinics, got ${urgentCare.length}`)
const mbx = 50522.1, mbz = 69570.5
const marketBuchananClinic = urgentCare.find((s) => Math.hypot(s.x - mbx, s.z - mbz) < 40)
assert.ok(marketBuchananClinic, 'Market & Buchanan (1998 Market St) urgent care clinic must exist in compiled storefronts')
assert.equal(marketBuchananClinic.br, 'carbon-health')
assert.equal(marketBuchananClinic.n, 'CARBONIC HEALTH')
assert.ok(urgentCare.some((s) => s.br === 'gohealth'), 'GoHealth urgent care clinics must compile with configured parody brand')
assert.ok(
  built.mapPlaces.some((m) => m.name === 'CARBONIC HEALTH' && Math.hypot(m.x / 10 - mbx, m.z / 10 - mbz) < 50),
  'Market & Buchanan urgent care clinic should appear in map POIs',
)

// 4. Systemic citywide coverage across multiple SF neighborhoods
const hoods = [
  ['North Beach / Washington Sq', 51946, 66130],
  ['Hayes Valley / Patricia\'s Green', 50703, 68829],
  ['Castro / Jane Warner Plaza', 49780, 70396],
  ['Mission / Valencia St', 50976, 70698],
  ['Chinatown / Portsmouth Sq', 52365, 66797],
  ['Inner Richmond / Clement St', 47228, 68142],
]
for (const [label, hx, hz] of hoods) {
  const nearby = built.data.shops.filter((s) => Math.hypot(s.x - hx, s.z - hz) < 260)
  assert.ok(nearby.length >= 15, `${label} should have >= 15 storefronts within 260 m, got ${nearby.length}`)
}

// 4b. Spatial separation from authored #60 landmarks (heroes.json)
const heroBoxes = loadHeroExclusions(DEFAULT_HEROES)
assert.ok(heroBoxes.length >= 13, `expected >= 13 ground-level landmark exclusion boxes, got ${heroBoxes.length}`)
for (const s of built.data.shops) {
  const hit = insideHero(heroBoxes, s.x, s.z, 2)
  assert.equal(hit, null, `shop "${s.n}" overlaps landmark "${hit?.name}"`)
}
for (const pl of built.data.plazas) {
  if (pl.hero) continue
  const cHit = insideHero(heroBoxes, pl.x, pl.z, 4)
  assert.equal(cHit, null, `non-hero plaza "${pl.label}" center overlaps landmark "${cHit?.name}"`)
  if (pl.ex != null && pl.ez != null) {
    const eHit = insideHero(heroBoxes, pl.ex, pl.ez, 4)
    assert.equal(eHit, null, `non-hero plaza "${pl.label}" entrance overlaps landmark "${eHit?.name}"`)
  }
}
for (const keepId of ['noe-valley-town-square', 'alamo-square', 'ferry-plaza', 'embarcadero-plaza']) {
  assert.ok(built.data.plazas.some((p) => p.id === keepId), `expected hero plaza "${keepId}" to remain present`)
}

// 4c. Transit-stop POI filter (#3236): MUNI/Metro/Transit stops leaked into places-raw.json.br must never compile
// as fake storefronts, while legitimate transit-themed shops & neighborhood anchors stay intact.
{
  assert.ok(
    (built.stats.skippedTransitShops ?? 0) >= 70,
    `expected >= 70 transit-stop POIs filtered from committed raw catalog, got ${built.stats.skippedTransitShops}`,
  )
  const leakedTransit = built.data.shops.filter((s) => {
    const full = `${s.n} ${s.fn ?? ''}`
    return /\b(?:sf\s+)?muni\b/i.test(full)
      || /\bsfmta\b/i.test(full)
      || /\bsan francisco municipal transportation agency\b/i.test(full)
      || /\b(?:muni|metro|transit)\s+stop\b/i.test(full)
      || /\bsalesforce transit center\b/i.test(full)
      || /\btransbay terminal\b/i.test(full)
  })
  assert.equal(
    leakedTransit.length,
    0,
    `transit stops must not compile as storefronts, found: ${leakedTransit.slice(0, 10).map((s) => `${s.n} [${s.c}]`).join(', ')}`,
  )
  for (const dropName of [
    '37th & Balboa',
    '9th and Judah',
    "Bauer's Intelligent Transportation",
    'Mv Transportation',
    'GOGO Charters San Francisco',
  ]) {
    assert.ok(
      !built.data.shops.some((s) => s.n === dropName || s.fn === dropName),
      `transit/charter entry "${dropName}" must not compile as a storefront`,
    )
  }
  const castro24th = built.data.shops.filter((s) => Math.hypot(s.x - 49864.1, s.z - 71642.5) < 40)
  assert.ok(
    !castro24th.some((s) => /muni/i.test(`${s.n} ${s.fn ?? ''}`)),
    '1300 Castro St must not have a MUNI Bus Stop storefront',
  )
  assert.ok(
    castro24th.some((s) => s.n === 'Memento SF'),
    'legitimate storefront "Memento SF" at 1305 Castro St must remain intact',
  )
  for (const keepName of [
    "Gus's Community Market",
    'Wok Station',
    'SFSU Station Cafe',
    'Bus Stop Pizza',
    'Bus Stop Liquors',
    'Woods Polk Station',
    'Glen Park Station',
    'The Peaks',
    'Rickshaw Stop',
    '17th & Noe Market',
  ]) {
    assert.ok(
      built.data.shops.some((s) => s.n === keepName || s.fn === keepName),
      `legitimate shop "${keepName}" must not be falsely dropped by transit filter`,
    )
  }
  // "21st & Irving" (Citibank at 2000 Irving St -> parodied to CITIVAULT) must survive the intersection-stop guard.
  assert.equal(isTransitStopPoi({ n: '21st & Irving', b: 'Citibank', c: 'bank', a: '2000 Irving St' }), false)
  assert.ok(
    built.data.shops.some((s) => s.a === '2000 Irving St' && s.c === 'bank'),
    'legitimate intersection-named bank "21st & Irving" (2000 Irving St) must survive transit filter',
  )
  // Bare "Bus Stop" bar at 1901 Union St must survive, while bare "Bus Stop" transit POI at 1162 Leavenworth St is dropped.
  assert.ok(
    built.data.shops.some((s) => s.n === 'Bus Stop' && /1901\s+union/i.test(s.a ?? '')),
    'legitimate bar "Bus Stop" at 1901 Union St must survive transit filter',
  )
  assert.ok(
    !built.data.shops.some((s) => s.n === 'Bus Stop' && /1162\s+leavenworth/i.test(s.a ?? '')),
    'transit stop "Bus Stop" at 1162 Leavenworth St must be filtered out',
  )
  assert.equal(isTransitStopPoi({ n: 'The Bus Stop Barbershop', c: 'salon' }), false)
}

// 5. Config-driven regeneration proof: editing brands.json updates BOTH places.json AND map.bin POIs!
const tmp = mkdtempSync(join(tmpdir(), 'vw-brands-'))
try {
  const customBrands = JSON.parse(readFileSync(DEFAULT_BRANDS, 'utf8'))
  const wfEntry = customBrands.brands.find((b) => b.id === 'whole-foods')
  wfEntry.parody = 'Organic Paycheck'
  wfEntry.short = 'ORGANIC PAYCHECK'
  customBrands.overrides.push({
    match: 'Haystack Pizza',
    name: 'Noe Crust Pizzeria',
    short: 'NOE CRUST',
  })
  const customBrandsPath = join(tmp, 'brands.json')
  writeFileSync(customBrandsPath, JSON.stringify(customBrands))

  const rebuilt = buildPlaces({ rawPath: DEFAULT_RAW, brandsPath: customBrandsPath, plazasPath: DEFAULT_PLAZAS })
  assert.ok(
    rebuilt.data.shops.some((s) => s.br === 'whole-foods' && s.n === 'ORGANIC PAYCHECK'),
    'changing brands.json must regenerate storefront sign titles',
  )
  assert.ok(
    !rebuilt.data.shops.some((s) => s.n === 'WHOLE MOODS'),
    'old parody name must disappear after config change',
  )
  assert.ok(
    rebuilt.mapPlaces.some((m) => m.name === 'ORGANIC PAYCHECK'),
    'changing brands.json must also regenerate map POI names',
  )
  assert.ok(
    rebuilt.data.shops.some((s) => s.n === 'NOE CRUST'),
    'per-place overrides in brands.json must take precedence',
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

// 6. Voxel prop kit integrity check (every prop builds valid non-empty merged face buffers)
const kit = neighborhoodPropKit()
const assets = [
  ['bench', kit.bench],
  ['pavilion', kit.pavilion],
  ['archway', kit.archway],
  ['festoon', kit.festoon],
  ['planter', kit.planter],
  ['littleLibrary', kit.littleLibrary],
  ['fountain', kit.fountain],
  ['waterFountain', kit.waterFountain],
  ['picnicTable', kit.picnicTable],
  ['bollard', kit.bollard],
  ['deckPad', kit.deckPad],
  ['aframe', kit.aframe],
  ['postBox', kit.postBox],
  ['basket', kit.basket],
  ['floristStand', kit.floristStand],
  ['bookCart', kit.bookCart],
  ['groceryCrates', kit.groceryCrates],
  ['bladeBracket', kit.bladeBracket],
  ...kit.marketStalls.map((a, i) => [`marketStall[${i}]`, a]),
  ...kit.cafePatios.map((a, i) => [`cafePatio[${i}]`, a]),
]
for (const [name, asset] of assets) {
  assert.ok(asset.born.cells > 0, `${name} has 0 voxels`)
  assert.ok(asset.born.faces.length > 0, `${name} has 0 merged faces`)
  assert.ok(asset.cell > 0 && asset.cell <= 1, `${name} has invalid cell scale ${asset.cell}`)
}
// Each end of the post box and each outer face of the board must
// carry real enamel/chalk geometry visible to a walker on either side.
for (const [asset, axis] of [[kit.postBox, 0], [kit.aframe, 2]]) {
  const light = [0, 0]
  const faces = asset.born.faces
  for (let i = 1; i < faces.length; i += 2) {
    const f = faces[i]
    if (((f >> 8) & 3) === axis && (f >>> 24) === (axis === 0 ? 47 : 2)) light[(f >> 10) & 1] += f & 255
  }
  assert.ok(light.every(n => n >= 10), 'plain blank face toward the sidewalk')
}
// Inspect the actual outside rail. The old nine treads stood out beside
// the chalk art at arm's length. Keep the drop below a palm's width.
{
  const { born, cell } = kit.aframe
  const steps = new Map()
  for (let i = 0; i < born.faces.length; i += 2) {
    const [p, f] = [born.faces[i], born.faces[i + 1]]
    if ((p & 1023) !== 0 || ((f >> 8) & 7) !== 2) continue
    const y = (p >> 10) & 1023, z = p >>> 20
    steps.set(y, Math.min(steps.get(y) ?? Infinity, z))
  }
  assert.equal(steps.size, born.size[1])
  let run = 0
  for (let y = 0; y < born.size[1]; y++) {
    run = steps.get(y - 1) === steps.get(y) ? run + 1 : 1
    assert.ok(run * cell <= 0.7, 'menu frame has a step over 7 cm high')
  }
}
// Festoon string lights must use 5 cm voxels (cell = 0.5 world cells, per = 2) so the sagging catenary wire never drops voxels between hanging bulbs.
assert.equal(kit.festoon.cell, 0.5, `festoon must use 5 cm (cell=0.5 world cells) grid, got ${kit.festoon.cell}`)
assert.ok(kit.festoon.born.cells >= 300, `festoon cable + bulbs should be continuous (>= 300 voxels), got ${kit.festoon.born.cells}`)

// Walk towards sidewalk furniture on an angled storefront at SF-scale coordinates.
const device = (() => {
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 }
  return {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createRenderPipelineAsync: async () => ({}),
    createSampler: () => ({}), createTexture: () => ({ createView: () => ({}) }), createBuffer: () => ({}),
    createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }),
    queue: { submit() {} },
  }
})()
{
  const yaw = Math.PI / 5
  const nx = Math.sin(yaw), nz = Math.cos(yaw)
  const shop = { n: 'Market', c: 'grocery', x: 51600, z: 66400, nx, nz, w: 10, sw: 3, h: 8, p: 'grocery', s: 0, bl: 0 }
  let ground = 180
  const shocks = []
  let blocked = 'none'
  let crate = null, fitted
  const neighborhood = await createNeighborhood({
    device, format: 'rgba16float',
    pieces: { add(born) {
      const piece = { pos: [0, 0, 0], destroy() { if (crate === piece) crate = null } }
      if (born === kit.groceryCrates.born) crate = piece
      return piece
    } },
    land: { ground_at: () => ground - 1, top_at: () => 7, world_kind: () => 0 },
    keepClear: (x, z) => blocked === 'both' || (blocked === 'right' && (x - shop.x) * nz - (z - shop.z) * nx > 0),
    hour: () => 12, shocks,
    placementFor: id => id === storefrontId(shop) ? fitted : undefined,
    loadPayload: async () => ({ shops: [shop], plazas: [] }),
  })
  const frameAt = (x, z) => neighborhood.frame({ eye: [x * 10, ground + 17, z * 10] })
  frameAt(shop.x, shop.z)
  await Promise.resolve()
  frameAt(shop.x, shop.z)
  assert.ok(crate, 'the grocery shop streams a visible produce display')
  const [cx, cy, cz] = crate.pos
  const scratch = [0, 0, 0]
  const contact = (across, out, feet = cy + 1) =>
    neighborhood.pushOutFoot?.(cx + nz * across + nx * out, feet, cz - nx * across + nz * out, 3.5, scratch) ?? null
  for (let out = 0; out <= 30; out++) {
    const x = shop.x * 10 + nx * out, z = shop.z * 10 + nz * out
    assert.equal(neighborhood.pushOutFoot?.(x, cy + 1, z, 3.5, scratch) ?? null, null, 'a player can approach the doorway directly')
  }
  assert.equal(contact(0, 8), null, 'sidewalk clear in front of the display')
  assert.equal(contact(0, 5), scratch, 'walking into the visible display meets a solid footprint')
  assert.ok(Math.abs(scratch[0] - nx * 1.5) < 1e-8 && Math.abs(scratch[2] - nz * 1.5) < 1e-8, 'contact pushes back along the rotated outer face')
  assert.equal(contact(0, 6.51), null, 'contact ends outside the footprint plus the player radius')
  assert.equal(contact(12, 0), null, 'walking around the end remains clear')
  assert.equal(contact(0, 0, cy + 10), null, 'another level above the display remains clear')
  assert.equal(contact(0, 0, cy - 20), null, 'another level below the display remains clear')
  frameAt(shop.x + 150, shop.z)
  assert.equal(crate, null, 'streaming away removes the rendered display')
  assert.equal(contact(0, 5), null, 'streaming away clears the collision footprint')
  frameAt(shop.x, shop.z)
  assert.equal(contact(0, 5), scratch, 'returning to the shop restores collision')
  ground += 20
  shocks.push({})
  frameAt(shop.x, shop.z)
  assert.equal(crate?.pos[1], ground, 'a terrain change reseats the display')
  assert.equal(contact(0, 5), null, 'rebuilding removes collision at the old level')
  assert.equal(contact(0, 5, ground + 1), scratch, 'rebuilding registers collision at the new level')
  ground = cy
  neighborhood.reset()
  assert.equal(crate, null, 'reset removes the rendered display')
  assert.equal(contact(0, 5), null, 'reset clears the collision footprint')
  blocked = 'right'
  frameAt(shop.x, shop.z)
  assert.ok(crate && (crate.pos[0] / 10 - shop.x) * nz - (crate.pos[2] / 10 - shop.z) * nx < 0, 'the display uses the other side when the first side must stay clear')
  blocked = 'both'
  neighborhood.reset()
  frameAt(shop.x, shop.z)
  assert.equal(crate, null, 'no display is placed when both sides must stay clear')
  blocked = 'none'
  neighborhood.reset()
  frameAt(shop.x, shop.z)
  assert.ok(crate)
  fitted = { doorX: crate.pos[0] / 10 - nx, doorZ: crate.pos[2] / 10 - nz, nx, nz, widthM: 10, doorLocalX: 5 }
  assert.ok(neighborhood.built, 'everything round the eye is built before the door is measured')
  neighborhood.entranceFitted(fitted)
  assert.equal(crate, null, 'the old stand is removed immediately when the door is measured')
  assert.equal(neighborhood.built, false, 'and the neighborhood says so until the shop is built again')
  frameAt(shop.x, shop.z)
  assert.ok(neighborhood.built, 'built again once the shop is back')
  assert.equal(neighborhood.pushOutFoot((fitted.doorX + nx) * 10, cy + 1, (fitted.doorZ + nz) * 10, 3.5, scratch), null, 'an already-streamed produce stand moves clear of a newly fitted, shifted doorway')
  assert.ok(crate, 'room exists on the opposite side of the doorway')
  fitted = undefined
  shop.p = 'grocery'
  shop.w = 4.1
  neighborhood.reset()
  frameAt(shop.x, shop.z)
  assert.ok(crate, 'a narrow shop can place the display end-on')
  assert.ok(Math.abs(crate.rot[1] - Math.sin((yaw + Math.PI / 2) / 2)) < 1e-8, 'the rendered display turns across the sidewalk')
  assert.equal(neighborhood.pushOutFoot(crate.pos[0], cy + 1, crate.pos[2], 3.5, scratch), scratch, 'the turned display remains solid')
  console.log('PASS produce stands: rotated contact, mapped and shifted doorways, unload, reload and reset')
}

// A tall cabinet (#2504, cabinet-signs.ts) hangs by arms 4 to 7 m up. Blast that wall and leave the shop front whole,
// and it comes down at the next refresh; with a bay window in its place it never goes up.
{
  const shop = { n: 'Lee Restaurant', c: 'restaurant', t: '', x: 52269, z: 66845, nx: 0, nz: 1, w: 9, sw: 1, h: 14, p: 'none', s: 0, bl: 2 }
  const across = bladeAlong(shop) * 10
  let gone = false, bay = false
  const live = new Set(), shocks = []
  const neighborhood = await createNeighborhood({
    device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => 0, shocks,
    pieces: { add(born) { const piece = { born, pos: [0, 0, 0], destroy() { live.delete(piece) } }; live.add(piece); return piece } },
    land: { ground_at: () => 180, top_at: () => 7, world_kind(x, y, z) {
      const up = y - 180, out = z - shop.z * 10
      if (up < 0 || up > 140) return 0
      if (gone && up >= 40 && up <= 76) return 0
      if (bay && up > 45 && out < 9 && out > -20 && Math.abs(x - shop.x * 10 - across) < 8) return 8
      return out <= 0 && out > -20 ? 8 : 0
    } },
    loadPayload: async () => ({ shops: [shop], plazas: [] }),
  })
  const view = { eye: [shop.x * 10, 197, shop.z * 10 + 60] }
  const refresh = async () => { shocks.push({ x: 0, y: 0, z: 0, r: 0, t: 0, at: 0 }); neighborhood.frame(view); await Promise.resolve(); neighborhood.frame(view) }
  const signs = () => neighborhood.visibleSigns().map(s => s.kind).sort()
  const brackets = () => [...live].filter(p => p.born === kit.bladeBracket.born).length
  await refresh()
  assert.deepEqual(signs(), ['blade', 'fascia'], 'the cabinet hangs over its fascia')
  assert.equal(brackets(), 0, 'by its own arms, with no small bracket beside it')
  gone = true
  await refresh()
  assert.deepEqual(signs(), ['fascia'], 'the wall behind its arms is gone and so is the cabinet; the fascia below stays')
  gone = false
  await refresh()
  assert.deepEqual(signs(), ['blade', 'fascia'], 'the wall is back and so is the cabinet')
  bay = true
  neighborhood.reset()
  await refresh()
  assert.deepEqual(signs(), ['fascia'], 'none is hung through a bay window')
  console.log('PASS cabinets: up on a whole wall, down when it is blasted, never through a bay window')
}

// The neighboring tenant's door rules out one of two preferred patio positions.
{
  const patio = kit.cafePatios[0]
  const cafe = { n: 'Bistro', c: 'coffee', x: 52321.2, z: 66419.2, nx: 0, nz: 1, w: 10, sw: 4, h: 8, p: 'patio', s: 0, bl: 0 }
  const neighbor = { ...cafe, x: cafe.x + 2.3, n: 'Next Door', p: 'none' }
  const live = new Set()
  let feet = null
  const neighborhood = await createNeighborhood({
    device, format: 'rgba16float',
    pieces: { add(born) {
      const piece = { born, pos: [0, 0, 0], destroy() { live.delete(piece) } }
      live.add(piece)
      return piece
    } },
    land: { ground_at: () => 180, top_at: () => 7, world_kind: () => 0 },
    playerFeet: () => feet,
    hour: () => 12, rain: () => 0, clock: () => 0, shocks: [],
    loadPayload: async () => ({ shops: [cafe, neighbor], plazas: [] }),
  })
  const view = { eye: [cafe.x * 10, 197, cafe.z * 10] }
  neighborhood.frame(view)
  await Promise.resolve()
  neighborhood.frame(view)
  const tables = [...live].filter(p => p.born === patioStands(patio).middle.born)
  assert.equal(tables.length, 1, 'a patio fits on the free side only')
  assert.ok(tables[0].pos[0] < cafe.x * 10, 'the patio uses the frontage away from the neighboring entrance')
  for (const [prop, height] of [[patio.chair, [8, 9.5]], [patio.table, [7, 7.8]]]) {
    assert.ok(prop.height >= height[0] && prop.height <= height[1], 'furniture height matches an adult avatar (cells)')
    assert.ok(prop.halfWidth >= 2.2 && prop.halfWidth <= 3.6, 'furniture width accommodates an adult avatar')
  }
  assert.equal(patio.born.size[1] * patio.cell, 25, 'umbrella canopy leaves standing headroom')
  const [tx, ty, tz] = tables[0].pos
  const halfWidth = patio.born.size[0] * patio.cell / 2
  for (const door of [cafe, neighbor]) {
    assert.ok(Math.abs(tx - door.x * 10) - halfWidth > 12.5, 'the full rendered patio set clears the approach')
  }
  const scratch = [0, 0, 0]
  const push = (x, y, z, player = false) => neighborhood[player ? 'pushOutPlayer' : 'pushOutFoot'](x, y, z, 3.5, scratch)
  for (const door of [cafe, neighbor]) {
    for (const side of [-8, 0, 8]) {
      for (let d = 0; d <= 40; d++) assert.equal(push(door.x * 10 + side, ty + 1, door.z * 10 + d), null, 'entire doorway approach is clear')
    }
  }
  assert.equal(push(tx, ty + 1, tz + 4), scratch, 'the tabletop has a solid footprint')
  assert.equal(push(tx + patio.seats[0], ty + 1, tz + 2), scratch, 'the chair has a solid footprint')
  // A pedestrian caught between the table and chair (local x = ±4, radius = 3.05) must get a correction
  // that clears BOTH the table and the chairs instead of being pushed back into the table.
  for (const offsetX of [-4, 4]) {
    const corr = neighborhood.pushOutFoot(tx + offsetX, ty + 1, tz, 3.05, scratch)
    assert.equal(corr, scratch, `pedestrian between table and chair (offsetX=${offsetX}) receives a push-out correction`)
    const destX = tx + offsetX + corr[0], destZ = tz + corr[2]
    assert.equal(neighborhood.pushOutFoot(destX, ty + 1, destZ, 3.05, [0, 0, 0]), null, `patio push-out from offsetX=${offsetX} lands completely clear of table and chairs`)
  }
  assert.equal(push(tx, ty + 12, tz), scratch, 'the umbrella pole is solid above the table')
  assert.equal(push(tx, ty + 26, tz), null, 'the patio has no collision on the floor above')
  const spots = neighborhood.spots(cafe.x, cafe.z, 10).filter(s => s.kind === 'patio')
  assert.equal(spots.length, 2, 'both actual chairs are offered')
  const patrons = () => neighborhood.folk(view, 1)
  const chosen = spots.find(s => patrons().some(p => p.at[0] === s.x && p.at[2] === s.z))
  assert.ok(chosen, 'fixture includes a patron on a claimable chair')
  const occupied = () => patrons().some(p => p.at[0] === chosen.x && p.at[2] === chosen.z)
  assert.ok(occupied())
  feet = [chosen.x, chosen.y, chosen.z]
  neighborhood.claim(chosen)
  assert.equal(occupied(), false, 'claim prevents the NPC from occupying the same chair')
  assert.equal(push(chosen.x, ty + 1, chosen.z, true), null, 'the seated player is not pushed out of their own chair')
  assert.equal(push(chosen.x, ty + 1, chosen.z), scratch, 'the chair remains solid to a pedestrian')
  neighborhood.claim(null)
  assert.equal(occupied(), false, 'standing up does not release the chair under the player')
  assert.equal(push(chosen.x, ty + 1, chosen.z, true), scratch, 'the standing player meets the chair')
  feet = [chosen.x, chosen.y, chosen.z + 10]
  assert.equal(occupied(), true, 'the patron can return once the player leaves')
  neighborhood.reset()
  assert.equal(push(tx, ty + 1, tz + 4), null, 'reset removes patio collision')
  console.log('PASS patios: neighboring entrance clearance, furniture proportions and collision, exclusive chair through stand-up')
}

// Flat ground, with every piece kept: where the furniture stands and who sits on it (#2364).
const furnish = async (shops, plazas, at, keepClear, land = { ground_at: () => 180, top_at: () => 7, world_kind: () => 0 }) => {
  const live = new Set()
  const scene = await createNeighborhood({
    device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => 0, shocks: [],
    pieces: { add(born) {
      const piece = { born, pos: [0, 0, 0], rot: [0, 0, 0, 1], destroy() { live.delete(piece) } }
      live.add(piece)
      return piece
    } },
    land, keepClear,
    loadPayload: async () => ({ shops, plazas }),
  })
  const view = { eye: [at.x * 10, 197, at.z * 10] }
  scene.frame(view)
  await Promise.resolve()
  for (let i = 0; i < 200 && !scene.built; i++) scene.spots(at.x, at.z, 60)
  assert.ok(scene.built, 'the whole fixture streams in')
  return { scene, live, folk: scene.folk(view, 1), spots: scene.spots(at.x, at.z, 200) }
}
const isPatio = piece => kit.cafePatios.some(a => a.born === piece.born || patioStands(a).middle.born === piece.born)
const areaOf = piece => {
  const yaw = 2 * Math.atan2(piece.rot[1], piece.rot[3]), [w, , d] = piece.born.size
  return { x: piece.pos[0] / 10, z: piece.pos[2] / 10, cos: Math.cos(yaw), sin: Math.sin(yaw), halfWidth: w * piece.cell / 20, halfDepth: d * piece.cell / 20 }
}
const clashes = pieces => {
  const areas = pieces.map(areaOf)
  return areas.flatMap((a, i) => areas.slice(i + 1).filter(b => footprintsMeet(a, b)))
}
// Two cafés on one wall whose catalogued fronts run into each other, as many in the city do.
for (const gap of [5, 6.8, 9, 12]) {
  const cafe = { n: 'Bistro', c: 'coffee', x: 52321.2, z: 66419.2, nx: 0, nz: 1, w: 14, sw: 5.8, h: 8, p: 'patio', s: 0, bl: 0 }
  const { live } = await furnish([cafe, { ...cafe, n: 'Trattoria', x: cafe.x + gap, sw: 7.4 }], [], cafe)
  const sets = [...live].filter(isPatio)
  assert.ok(sets.length >= 1, `a café ${gap} m from the next still sets out a table`)
  assert.equal(clashes(sets).length, 0, `two cafés ${gap} m apart stand their patio sets through each other`)
}
{
  const betty = built.data.shops.find(s => s.n === "Betty Lou's")
  // Its other side runs out at the street corner, so both its tables go towards the pizza place, as in the city.
  const corner = (x, z) => (x - betty.x) * betty.nz - (z - betty.z) * betty.nx < -1
    && Math.abs((x - betty.x) * betty.nx + (z - betty.z) * betty.nz) < 8 && Math.hypot(x - betty.x, z - betty.z) < 9
  const { live } = await furnish(built.data.shops.filter(s => Math.hypot(s.x - betty.x, s.z - betty.z) < 60), [], betty, corner)
  const sets = [...live].filter(isPatio)
  assert.ok(sets.length >= 4, `the block round Betty Lou's keeps its patios, got ${sets.length}`)
  assert.equal(clashes(sets).length, 0, `${clashes(sets).length} pairs of patio sets overlap round Betty Lou's`)
  console.log(`PASS patios of neighbouring shops: ${sets.length} sets round Betty Lou's, none overlapping`)
}

// The posed skin of whoever sits, against the furniture's own drawn faces: hips over the seat and down on it, the back in
// front of the chair back and near it, feet on the ground. Read from the mesh, not from the numbers that placed them.
{
  const WOOD = 10, STEEL = 12
  /** Faces of a piece in its own frame (cells): `at` the plane, `lo`..`hi` across it along x and z. */
  const facesOf = (piece, axis, side) => {
    const { faces, size } = piece.born, out = []
    for (let i = 0; i < faces.length; i += 2) {
      const p = faces[i], f = faces[i + 1]
      if (((f >> 8) & 3) !== axis || ((f >> 10) & 1) !== side) continue
      const x = p & 1023, y = (p >> 10) & 1023, z = p >>> 20, n = f & 255, c = piece.cell
      out.push({
        x0: (x - size[0] / 2) * c, x1: (x + (axis === 0 ? 1 : n) - size[0] / 2) * c, y0: y * c, y1: (y + 1) * c,
        z0: (z - size[2] / 2) * c, z1: (z + (axis === 0 ? n : 1) - size[2] / 2) * c, material: (f >>> 16) & 255,
      })
    }
    return out
  }
  const cast = new Map([...roster].map(a => [a.name, a.clipAliases.sit === undefined ? borrowClips(a, donors, ['sit']) : a]))
  const residents = [...cast.keys()].filter(n => n.startsWith('resident-')).sort()
  // The rule in neighborhood.ts names outfits by the number the renderer draws them by: keep the two together.
  assert.match(readFileSync(new URL('../../../kits/characters/characters.ts', import.meta.url), 'utf8'),
    /residentRoster\[Math\.floor\(chance\(p\.seed, 1037\) \* residentRoster\.length\)\]/, 'the renderer still picks a resident by this draw')
  const wears = seed => residents[Math.floor(chance(seed, 1037) * residents.length)]
  const worst = {}
  const note = (k, v, who) => { const w = worst[k] ??= { min: v, max: v }; if (v <= w.min) Object.assign(w, { min: v, low: who }); if (v >= w.max) Object.assign(w, { max: v, high: who }) }
  const faults = []
  const judge = (piece, sitter, name, own = false) => {
    const yaw = 2 * Math.atan2(piece.rot[1], piece.rot[3]), cos = Math.cos(yaw), sin = Math.sin(yaw)
    const local = (dx, dz) => [dx * cos - dz * sin, dx * sin + dz * cos]
    // Behind the sitter, in the piece's frame: along x at a café table, along z on a bench or at a picnic table.
    const [bx, bz] = local(-Math.sin(sitter.yaw), Math.cos(sitter.yaw))
    const across = Math.abs(bx) > 0.5, dir = Math.sign(across ? bx : bz)
    assert.ok(Math.abs(across ? bx : bz) > 0.999, 'a sitter faces square off the seat')
    const back = (x, z) => dir * (across ? x : z), off = (x, z) => across ? z : x
    const mine = f => back((f.x0 + f.x1) / 2, (f.z0 + f.z1) / 2)
    const pan = facesOf(piece, 1, 1).filter(f => f.material === WOOD && f.y1 > 3 && f.y1 < 6 && (piece.born === kit.bench.born || mine(f) > 0))
    const span = pan.flatMap(f => [back(f.x0, f.z0), back(f.x1, f.z1)])
    const seat = { top: Math.max(...pan.map(f => f.y1)), front: Math.min(...span), rear: Math.max(...span) }
    // The faces of the chair back that look at the sitter's back. A picnic bench has none.
    const rest = piece.born === kit.picnicTable.born ? [] : facesOf(piece, across ? 0 : 2, dir > 0 ? 0 : 1)
      .filter(f => f.y0 >= seat.top && f.material === (across ? STEEL : WOOD) && mine(f) > seat.rear - 1.5)
    const plane = rest.length ? Math.min(...rest.map(f => across ? back(dir > 0 ? f.x0 : f.x1, 0) : back(0, dir > 0 ? f.z0 : f.z1))) : Infinity
    const restTop = Math.max(...rest.map(f => f.y1)), wide = rest.length ? Math.max(...rest.map(f => across ? f.z1 : f.x1)) : 0

    const asset = cast.get(name), inst = createAnimInstance(asset, crowdVariety(sitter.seed, name, own))
    const person = { at: sitter.at, yaw: sitter.yaw, seed: sitter.seed, time: 0, move: { move: NAMED.sit, t: 5 } }
    for (const t of [0, 1, 2]) stepCharacterAnim(inst, person, piece.pos, t)
    const m = inst.model, J = inst.currJoints, V = asset.staticVertices, pt = [0, 0, 0]
    const place = (x, y, z) => {
      const [lx, lz] = local(m[0] * x + m[4] * y + m[8] * z + m[12], m[2] * x + m[6] * y + m[10] * z + m[14])
      pt[0] = back(lx, lz); pt[1] = m[1] * x + m[5] * y + m[9] * z + m[13]; pt[2] = off(lx, lz)
      return pt
    }
    const h = asset.bones.hips * 16 + 12
    const [hipBack, , side] = place(inst.worldMats[h], inst.worldMats[h + 1], inst.worldMats[h + 2])
    const lap = Array.from(asset.jointNodes, n => /hips|upleg/i.test(asset.nodes[n].name))
    let under = Infinity, feet = Infinity, rear = -Infinity
    for (let v = 0; v < asset.vertexCount; v++) {
      const s = v * CHR_STATIC_FLOATS
      let x = 0, y = 0, z = 0, sum = 0, onLap = 0
      for (let k = v * 4; k < v * 4 + 4; k++) {
        const w = asset.skinWeights[k], j = asset.skinJoints[k] * 16
        if (!w) continue
        sum += w
        if (lap[j / 16]) onLap += w
        x += w * (J[j] * V[s] + J[j + 4] * V[s + 1] + J[j + 8] * V[s + 2] + J[j + 12])
        y += w * (J[j + 1] * V[s] + J[j + 5] * V[s + 1] + J[j + 9] * V[s + 2] + J[j + 13])
        z += w * (J[j + 2] * V[s] + J[j + 6] * V[s + 1] + J[j + 10] * V[s + 2] + J[j + 14])
      }
      const [b, up, o] = place(x / sum, y / sum, z / sum)
      feet = Math.min(feet, up)
      if (onLap > sum / 2 && Math.abs(b - hipBack) < 1.5) under = Math.min(under, up)
      if (up > seat.top && up < restTop && Math.abs(o - side) < wide) rear = Math.max(rear, b)
    }
    const what = across ? 'café' : rest.length ? 'bench' : 'picnic', who = `${name} at a ${what}`
    const hips = hipBack - (seat.front + seat.rear) / 2
    note(`${what} hips to seat middle`, hips, name); note(`${what} lap over seat`, under - seat.top, name); note(`${what} feet`, feet, name)
    if (Math.abs(hips) > 1.2) faults.push(`${who}: hips ${(hips * 10).toFixed(0)} cm from the middle of the seat`)
    // Skin and cloth sink a little: a short body's thighs by up to 9 cm, on one chair height for all.
    if (under < seat.top - 0.9 || under > seat.top + 0.5) faults.push(`${who}: lap ${((under - seat.top) * 10).toFixed(0)} cm from the seat's top`)
    if (Math.abs(feet) > 0.5) faults.push(`${who}: feet ${(feet * 10).toFixed(0)} cm off the ground`)
    if (rest.length) {
      note(`${what} room before the back`, plane - rear, name)
      if (rear > plane) faults.push(`${who}: ${((rear - plane) * 10).toFixed(0)} cm through the chair back`)
      if (rear < plane - 1.2) faults.push(`${who}: ${((plane - rear) * 10).toFixed(0)} cm clear of the chair back`)
    }
  }

  const worn = new Set(), judged = { cafe: 0, plaza: 0 }
  const seated = ({ live, folk, spots }) => {
    // (A café set is judged whole: its table and its chairs are drawn from one origin, and here the ground is flat.)
    const furniture = [...live].filter(p => isPatio(p) || p.born === kit.bench.born || p.born === kit.picnicTable.born)
      .map(p => isPatio(p) ? { ...p, born: kit.cafePatios.find(a => patioStands(a).middle.born === p.born).born } : p)
    const by = at => furniture.map(p => ({ p, d: Math.hypot(p.pos[0] - at[0], p.pos[2] - at[2]) })).sort((a, b) => a.d - b.d)[0].p
    const sitters = folk.filter(p => p.move?.move === NAMED.sit)
    for (const p of sitters) {
      const name = wears(p.seed), piece = by(p.at)
      worn.add(name)
      judged[isPatio(piece) ? 'cafe' : 'plaza']++
      judge(piece, { ...p, at: [p.at[0], piece.pos[1], p.at[2]] }, name)
    }
    // The player takes the same places (homecoming.ts).
    for (const s of spots.filter(s => s.kind !== 'shop').slice(0, 2)) judge(by([s.x, 0, s.z]), { at: [s.x, s.y, s.z], yaw: s.yaw, seed: 1 }, player.name, true)
  }
  for (let i = 0; i < 60; i++) {
    const turn = i * 0.7
    const cafe = { n: `Café ${i}`, c: 'cafe', x: 52321.2, z: 66419.2, nx: Math.sin(turn), nz: Math.cos(turn), w: 12, sw: 5, h: 8, p: 'patio', s: 0, bl: 0 }
    seated(await furnish([cafe], [], cafe))
  }
  for (const plaza of built.data.plazas.filter(p => p.cfg.tables > 0).slice(0, 12).concat(nvPlaza)) seated(await furnish([], [plaza], plaza))
  assert.ok(judged.cafe > 100 && judged.plaza > 40, `enough seats were judged: ${JSON.stringify(judged)}`)
  assert.ok(worn.size >= 9, `seats still show a mixed crowd, got ${worn.size} outfits`)
  for (const [k, w] of Object.entries(worst)) console.log(`  ${k}: ${(w.min * 10).toFixed(1)} cm (${w.low}) to ${(w.max * 10).toFixed(1)} cm (${w.high})`)
  assert.equal(faults.length, 0, `${faults.length} seating faults:\n${[...new Set(faults)].slice(0, 40).join('\n')}`)
  console.log(`PASS seats: ${judged.cafe} café and ${judged.plaza} plaza sitters in ${worn.size} outfits, and the player, rest on their seats`)
}

// Reuse the angled frontage where the catalogue is wider than the walk.
// A real road must border the fixture, and the whole box is walkable around.
for (const [width, blocked, expected] of [[3.8, false, true], [2.1, false, false], [3.8, true, false], [12, false, false]]) {
  const shop = { n: "Duster's", c: 'bar', x: 52160.2, z: 66358.5, nx: -0.164, nz: -0.987, w: 14, sw: 5.5, h: 12, p: 'aframe', s: 0, bl: 0 }
  const out = (x, z) => (x - shop.x) * shop.nx + (z - shop.z) * shop.nz
  let box
  const scene = await createNeighborhood({
    device, format: 'rgba16float', hour: () => 12, shocks: [],
    pieces: { add(born) {
      const piece = { pos: [0, 0, 0], destroy() { if (box === piece) box = null } }
      if (born === kit.postBox.born) box = piece
      return piece
    } },
    land: { ground_at: () => 180, top_at: (x, z) => out(x / 10, z / 10) < width ? 0x0607 : 6, world_kind: () => 0 },
    keepClear: (x, z) => blocked && out(x, z) > 1.5,
    loadPayload: async () => ({ shops: [shop], plazas: [] }),
  })
  const frame = () => scene.frame({ eye: [shop.x * 10, 197, shop.z * 10] })
  frame()
  await Promise.resolve()
  frame()
  assert.equal(!!box, expected, 'only on an open sidewalk with an actual curb and room to walk')
  if (box) {
    const [x, y, z] = box.pos
    assert.ok(out(x / 10, z / 10) < width - 0.32)
    assert.ok(scene.pushOutFoot(x, y + 1, z, 3.5, [0, 0, 0]), 'visible collection box has contact')
    assert.equal(scene.pushOutFoot(x - 12 * shop.nx, y + 1, z - 12 * shop.nz, 3.5, [0, 0, 0]), null, 'pass behind the box')
  }
  scene.reset()
}

// What stands on the street stands on the ground people see (#2504). As on San Francisco's pavements that lies up to two
// cells over the top solid cell `ground_at` gives, and on a hill it falls under one set of table and chairs.
{
  const mounted = new Set([kit.bladeBracket.born, kit.festoon.born])
  /** The undersides of a piece's lowest cells, each at a place and a height in the world. */
  const feetOf = piece => {
    const { faces, com } = piece.born, c = piece.cell, under = []
    let low = Infinity
    for (let i = 0; i < faces.length; i += 2) {
      const at = faces[i], f = faces[i + 1], y = (at >> 10) & 1023
      if (((f >> 8) & 3) !== 1 || (f >> 10) & 1 || y > low) continue
      if (y < low) { low = y; under.length = 0 }
      for (let n = 0; n < (f & 255); n++) under.push([(at & 1023) + n + 0.5, (at >>> 20) + 0.5])
    }
    const yaw = 2 * Math.atan2(piece.rot[1], piece.rot[3]), cos = Math.cos(yaw), sin = Math.sin(yaw)
    return under.map(([x, z]) => { const u = (x - com[0]) * c, v = (z - com[2]) * c; return [piece.pos[0] + u * cos + v * sin, piece.pos[1] + (low - com[1]) * c, piece.pos[2] - u * sin + v * cos] })
  }
  const base = { x: 52321.2, z: 66419.2, nx: 0, nz: 1, w: 14, sw: 5.8, h: 8, s: 0, bl: 0 }
  const plaza = built.data.plazas.reduce((a, b) => a.a > b.a ? a : b)
  const sets = new Set(kit.cafePatios.flatMap(a => [patioStands(a).middle.born, ...patioStands(a).chairs.map(c => c.born)]))
  let stood = 0, deepest = 0, ofSets = 0
  for (const [along, across] of [[0, 0], [0.05, 0.02], [0.1, 0], [0.16, 0.02], [-0.16, -0.02]]) {
    const seen = (x, z) => 200 + (x - base.x * 10) * along + (z - base.z * 10) * across
    const land = { ground_at: (x, z) => Math.floor(seen(x, z)) - 2, surface4_at: (x, z) => Math.round(seen(x, z) * 4), top_at: () => 7, world_kind: () => 0 }
    const where = `on a ${(Math.hypot(along, across) * 100).toFixed(0)}% slope`
    const kinds = ['patio', 'florist', 'books', 'grocery', 'planter', 'aframe']
    for (const p of [...kinds, null]) {
      // (A square is levelled where it lies: only a street's own furniture is asked of the steep ones.)
      if (!p && Math.abs(along) > 0.05) continue
      const at = p ? base : { ...plaza }, on = p ? land : { ...land, ground_at: (x, z) => land.ground_at(x - plaza.x * 10 + base.x * 10, z - plaza.z * 10 + base.z * 10), surface4_at: (x, z) => land.surface4_at(x - plaza.x * 10 + base.x * 10, z - plaza.z * 10 + base.z * 10) }
      const { live, spots } = await furnish(p ? [{ ...base, n: 'Corner', c: p === 'patio' ? 'coffee' : 'shop', p }] : [], p ? [] : [plaza], at, undefined, on)
      const things = [...live].filter(q => !mounted.has(q.born) && Math.max(q.born.size[0], q.born.size[2]) * q.cell <= 30)
      assert.ok(things.length, `${p ?? 'a square'} ${where} has something out`)
      for (const thing of things) {
        const gaps = feetOf(thing).map(([x, y, z]) => y - on.surface4_at(Math.floor(x), Math.floor(z)) / 4), high = Math.max(...gaps), deep = -Math.min(...gaps)
        const lift = p ? 0 : 0.5 // a deck's boards under a bench
        assert.ok(high <= 0.4 + lift, `${p ?? 'a square'} ${where}: a foot hangs ${(high * 10).toFixed(0)} cm over the pavement`)
        assert.ok(high >= -0.4, `${p ?? 'a square'} ${where}: it stands ${(-high * 10).toFixed(0)} cm in the pavement`)
        if (sets.has(thing.born)) assert.ok(deep <= 1, `a café ${where}: a leg goes ${(deep * 10).toFixed(0)} cm into the pavement`)
        stood++; deepest = Math.max(deepest, deep)
        if (sets.has(thing.born)) ofSets++
      }
      for (const s of spots.filter(s => s.kind === 'patio')) {
        const gap = s.y - on.surface4_at(Math.floor(s.x), Math.floor(s.z)) / 4
        assert.ok(Math.abs(gap) < 0.8, `whoever sits ${where} has the pavement ${(gap * 10).toFixed(0)} cm under their feet`)
      }
    }
  }
  assert.ok(ofSets >= 15, 'a table and its chairs on every one of the slopes')
  console.log(`PASS on the pavement that is seen: ${stood} things on flat and steep streets, an uphill side at most ${(deepest * 10).toFixed(0)} cm in it`)
}

// Item 7 (#2580): same-signature house core swap rebinds houseCore, lodger tenancy is eye-independent,
// and changed front coordinates/width invalidate existing shops even on unchanged flat ground.
{
  const makeHouseCore = (frontX, frontW, sig = 42n) => {
    let frontCalls = 0
    return {
      get frontCalls() { return frontCalls },
      resetCalls() { frontCalls = 0 },
      whole_house(i, which) {
        if (i !== 0) return Number.NaN
        // Lot [100..180] m in X, [-10..10] m in Z, let_out = 1
        return [0, 1000, 180, -100, 0, 800, 200, 1][which]
      },
      whole_house_count: () => 1,
      whole_house_lot_sig: () => sig,
      whole_house_front(i, k, which) {
        frontCalls++
        if (i !== 0 || k !== 0) return Number.NaN
        // Local coordinates relative to (100, -10) m: front at (frontX, 0) m, outward (0, 1)
        return [frontX - 100, 10, 0, 1, frontW][which]
      },
    }
  }
  const flatLand = (hc) => ({
    ...hc,
    ground_at: () => 180,
    top_at: () => 7,
    world_kind: () => 0,
  })
  const makeShop = (n, x, p = 'grocery') => {
    return { n, c: 'grocery', x, z: 0, nx: 0, nz: 1, w: 8, sw: 4, h: 8, p, s: 0, bl: 0 }
  }

  // 7a + 7c: swapping rules with identical lot signature rebinds houseCore and invalidates moved/resized fronts,
  // even when > 8 other shops stand closer to the eye (beyond REVALIDATE_SHOPS_PER_REFRESH).
  {
    const core1 = makeHouseCore(140, 8, 42n)
    const core2 = makeHouseCore(142, 6, 42n)
    const targetShop = makeShop('Target Market', 115)
    const fillers = Array.from({ length: 12 }, (_, i) => makeShop(`Filler ${i}`, 20 + i * 5))
    const crates = new Set()
    const shocks = []
    const hood = await createNeighborhood({
      device, format: 'rgba16float', hour: () => 12, shocks,
      pieces: { add(born) {
        const piece = { born, pos: [0, 0, 0], destroy() { crates.delete(piece) } }
        if (born === kit.groceryCrates.born) crates.add(piece)
        return piece
      } },
      land: flatLand(core1),
      loadPayload: async () => ({ shops: [targetShop, ...fillers], plazas: [] }),
    })
    const frameAt = (x) => hood.frame({ eye: [x * 10, 197, 0] })
    frameAt(40)
    await Promise.resolve()
    // Build all 13 shops (budget 4 per refresh)
    for (let t = 0; t < 5; t++) { shocks.push(t); frameAt(40) }
    const targetCrateX = () => [...crates].map(p => p.pos[0] / 10).find(x => x > 120)
    const xBefore = targetCrateX()
    assert.ok(xBefore !== undefined && Math.abs(xBefore - 140) < 4, `expected target shop near x=140 before swap, got ${xBefore}`)
    assert.ok(core1.frontCalls > 0, 'core1 must be queried before swap')

    core1.resetCalls()
    core2.resetCalls()
    hood.refreshHouseLots(core2)
    frameAt(40)
    assert.equal(core1.frontCalls, 0, 'stale core1 must not be queried after same-signature refreshHouseLots(core2)')
    assert.ok(core2.frontCalls > 0, 'new core2 must be queried after same-signature refreshHouseLots(core2)')
    const xAfter = targetCrateX()
    assert.ok(xAfter !== undefined && Math.abs(xAfter - xBefore) > 0.5,
      `moving/resizing front from x=140,w=8 to x=142,w=6 must invalidate & move active shop (before=${xBefore}, after=${xAfter})`)
    // Moving 40 m after swap must also keep querying core2 and never touch core1.
    frameAt(80)
    assert.equal(core1.frontCalls, 0, 'stale core1 must stay unreferenced after eye moves')
    hood.reset()
  }

  // 7b: two shops at x=111 and x=169 competing for a front at x=140 (w=8 -> shared x=142/138, w=4)
  // must get the same assignment whether the eye starts at x=0 or moves 35 m to x=35.
  {
    const runFrom = async (startX, thenX) => {
      const core = makeHouseCore(140, 8, 99n)
      const shopA = makeShop('West Grocer', 111, 'aframe')
      const shopB = makeShop('East Grocer', 169, 'aframe')
      const boards = new Set()
      const hood = await createNeighborhood({
        device, format: 'rgba16float', hour: () => 12, shocks: [],
        pieces: { add(born) {
          const piece = { born, pos: [0, 0, 0], destroy() { boards.delete(piece) } }
          boards.add(piece)
          return piece
        } },
        land: flatLand(core),
        loadPayload: async () => ({ shops: [shopA, shopB], plazas: [] }),
      })
      hood.frame({ eye: [startX * 10, 197, 0] })
      await Promise.resolve()
      hood.frame({ eye: [startX * 10, 197, 0] })
      const atStart = [...boards].map(p => p.pos[0] / 10).sort((a, b) => a - b)
      if (thenX !== null) {
        hood.frame({ eye: [thenX * 10, 197, 0] })
        const atThen = [...boards].map(p => p.pos[0] / 10).sort((a, b) => a - b)
        hood.reset()
        return { atStart, atThen }
      }
      hood.reset()
      return { atStart, atThen: atStart }
    }
    const moved = await runFrom(0, 35)
    const direct = await runFrom(35, null)
    assert.ok(moved.atStart.length >= 1, `expected Shop A board at eye=0, got ${moved.atStart}`)
    assert.ok(Math.abs(moved.atStart[0] - moved.atThen[0]) < 0.05,
      `Shop A placement must not jump when eye moves 35 m (at eye=0: ${moved.atStart}, at eye=35: ${moved.atThen})`)
    assert.ok(Math.abs(moved.atStart[0] - direct.atStart[0]) < 0.05,
      `Shop A placement at eye=0 (${moved.atStart}) must match starting directly at eye=35 (${direct.atStart})`)
  }
  console.log('PASS stale_shop_core_swap_eye_invariance_and_sig_invalidation')
}

console.log(`PASS neighborhood: ${built.summary} (${assets.length} voxel prop kits verified)`)
void root
