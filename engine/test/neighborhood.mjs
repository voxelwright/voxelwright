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
import { buildPlaces, compileBrandRules, DEFAULT_BRANDS, DEFAULT_HEROES, DEFAULT_PLAZAS, DEFAULT_RAW, insideHero, loadHeroExclusions } from '../sf/places.mjs'
import { neighborhoodPropKit } from '../page/neighborhood-props.ts'
import { createNeighborhood } from '../page/neighborhood.ts'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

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
// Festoon string lights must use 5 cm voxels (cell = 0.5 world cells, per = 2) so the sagging catenary wire never drops voxels between hanging bulbs.
assert.equal(kit.festoon.cell, 0.5, `festoon must use 5 cm (cell=0.5 world cells) grid, got ${kit.festoon.cell}`)
assert.ok(kit.festoon.born.cells >= 300, `festoon cable + bulbs should be continuous (>= 300 voxels), got ${kit.festoon.born.cells}`)

// Walk towards a produce display on an angled storefront at SF-scale coordinates.
{
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 }
  const device = {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createRenderPipelineAsync: async () => ({}),
    createSampler: () => ({}), createTexture: () => ({ createView: () => ({}) }), createBuffer: () => ({}),
    createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }),
    queue: { submit() {} },
  }
  const yaw = Math.PI / 5
  const nx = Math.sin(yaw), nz = Math.cos(yaw)
  const shop = { n: 'Market', c: 'grocery', x: 51600, z: 66400, nx, nz, w: 10, sw: 3, h: 8, p: 'grocery', s: 0, bl: 0 }
  let ground = 180
  const shocks = []
  let blocked = 'none'
  let crate = null
  const neighborhood = await createNeighborhood({
    device, format: 'rgba16float',
    pieces: { add(born) {
      const piece = { pos: [0, 0, 0], destroy() { if (crate === piece) crate = null } }
      if (born === kit.groceryCrates.born) crate = piece
      return piece
    } },
    land: { ground_at: () => ground, top_at: () => 7, world_kind: () => 0 },
    keepClear: (x, z) => blocked === 'both' || (blocked === 'right' && (x - shop.x) * nz - (z - shop.z) * nx > 0),
    hour: () => 12, shocks,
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
  console.log('PASS storefront collision: rotated contact, doorway and sidewalk clearance, unload, reload and reset')
}

console.log(`PASS neighborhood: ${built.summary} (${assets.length} voxel prop kits verified)`)
void root
