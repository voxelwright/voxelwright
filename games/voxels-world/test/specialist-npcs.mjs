// Headless verification of contextual specialist NPC model assignment (#1297):
//   1. Every store, cafe, and restaurant blueprint spawns at least one worker behind/by the counter,
//      and maps coffee/cafe -> npc-s04-coffee-barista, restaurants/food -> npc-s05-street-chef,
//      bodegas/groceries/retail -> npc-s06-bodega-clerk, delivery riders -> npc-s03-doorsmash-rider.
//   2. `createInteriorSystem.folk()` assigns contextual `sfSpecialist` for workers & couriers,
//      and `sfResident: true` (never specialist) for patrons & shoppers.
//   3. `createDeliveryEngine.folk()` enriches `walkIn.folk()` NPCs across coffee, cafe, restaurant,
//      pizza, burger, supermarket, corner_store, and bodega walk-in stores, as well as street hangouts
//      and pickup queues, while dropoff customers remain `sfResident: true`.
//   4. `createNeighborhood` plaza market stalls spawn a `npc-s06-bodega-clerk` vendor while plaza
//      sitters/browsers/chatters/performers and patio patrons remain `sfResident: true`.
//   5. `sfPackedRoster` keeps specialist packs strictly separate from the street resident roster.
//
//   node games/voxels-world/test/specialist-npcs.mjs
import assert from 'node:assert/strict'
import { createDeliveryEngine, enrichWalkInPerson, rawShopToMeta } from '../places/sf/delivery.ts'
import { createInteriorSystem, synthesizeInteriorBlueprint } from '../../../engine/page/interiors.ts'
import { createNeighborhood } from '../src/neighborhood.ts'
import {
  SF_SPECIALIST_SKINS,
  sfPackedRoster,
  sfRoleForInteriorNpc,
  sfSpecialistForVenueWorker,
} from '../../../engine/page/sf-resident-roster.ts'
import { createWalkInManager, fitBlueprintToWalkIn } from '../../../engine/page/walkin-interiors.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const mockDevice = (() => {
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 }
  return {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipelineAsync: async () => ({}),
    createSampler: () => ({}),
    createTexture: () => ({ createView: () => ({}) }),
    createBuffer: () => ({}),
    createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }),
    queue: { submit() {} },
  }
})()

const stubElement = () => ({
  hidden: false,
  className: '',
  textContent: '',
  innerHTML: '',
  style: {},
  dataset: {},
  children: [],
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  append(...els) { this.children.push(...els) },
  appendChild(el) { this.children.push(el); return el },
  replaceChildren(...els) { this.children = [...els] },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  remove() {},
})

const mockHud = {
  panel: () => stubElement(),
  cue: () => ({ remove() {} }),
  notice() {},
}
const mockInput = { push: () => () => {}, always: () => () => {}, held: () => false }
const mockPieces = {
  add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} }),
  refit() {},
}

// ── 1. Venue-to-specialist mapping & blueprint worker guarantees ─────────────
console.log('1. Venue-to-specialist mapping & blueprint worker coverage')
{
  const venueExpectations = [
    ['coffee', SF_SPECIALIST_SKINS.barista],
    ['cafe', SF_SPECIALIST_SKINS.barista],
    ['espresso', SF_SPECIALIST_SKINS.barista],
    ['tea', SF_SPECIALIST_SKINS.barista],
    ['bakery', SF_SPECIALIST_SKINS.barista],
    ['restaurant', SF_SPECIALIST_SKINS.chef],
    ['pizza', SF_SPECIALIST_SKINS.chef],
    ['burger', SF_SPECIALIST_SKINS.chef],
    ['deli', SF_SPECIALIST_SKINS.chef],
    ['ice_cream', SF_SPECIALIST_SKINS.chef],
    ['bar', SF_SPECIALIST_SKINS.chef],
    ['supermarket', SF_SPECIALIST_SKINS.clerk],
    ['grocery', SF_SPECIALIST_SKINS.clerk],
    ['corner_store', SF_SPECIALIST_SKINS.clerk],
    ['bodega', SF_SPECIALIST_SKINS.clerk],
    ['convenience_store', SF_SPECIALIST_SKINS.clerk],
    ['market', SF_SPECIALIST_SKINS.clerk],
    ['retail', SF_SPECIALIST_SKINS.clerk],
    ['books', SF_SPECIALIST_SKINS.clerk],
    ['florist', SF_SPECIALIST_SKINS.clerk],
    ['pharmacy', SF_SPECIALIST_SKINS.clerk],
    ['hardware', SF_SPECIALIST_SKINS.clerk],
    ['boutique', SF_SPECIALIST_SKINS.clerk],
  ]

  for (const [category, wantSkin] of venueExpectations) {
    const direct = sfSpecialistForVenueWorker(category)
    check(direct === wantSkin, `sfSpecialistForVenueWorker("${category}") -> ${direct} (expected ${wantSkin})`)

    for (const widthM of [7.2, 10.5]) {
      const bp = synthesizeInteriorBlueprint({
        id: `test-${category}-${widthM}`,
        name: `Test ${category}`,
        category,
        x: 51600,
        z: 66400,
        widthM,
        heightM: 9,
      }, 2)
      const workers = bp.npcs.filter((n) => n.role === 'worker')
      check(workers.length >= 1, `${category} (w=${widthM}m) blueprint spawns >= 1 counter worker (${workers.length})`)
      const mainWorker = workers[0]
      const mainRole = sfRoleForInteriorNpc(mainWorker, bp.category, bp.archetype)
      check(
        mainRole.sfSpecialist === wantSkin && !mainRole.sfResident,
        `${category} (w=${widthM}m) primary counter worker "${mainWorker.id}" -> ${mainRole.sfSpecialist}`,
      )
      if (category === 'coffee' || category === 'cafe') {
        check(
          workers.every((w) => sfRoleForInteriorNpc(w, bp.category, bp.archetype).sfSpecialist === SF_SPECIALIST_SKINS.barista),
          `${category} (w=${widthM}m) assigns barista to all ${workers.length} counter workers`,
        )
      }
      if (category === 'bodega' || category === 'corner_store' || category === 'retail' || category === 'books' || category === 'florist') {
        check(
          workers.every((w) => sfRoleForInteriorNpc(w, bp.category, bp.archetype).sfSpecialist === SF_SPECIALIST_SKINS.clerk),
          `${category} (w=${widthM}m) assigns clerk to all ${workers.length} store workers (never chef)`,
        )
      }
      const drivers = bp.npcs.filter((n) => n.role === 'delivery_driver')
      check(
        drivers.length >= 1 && drivers.every((d) => sfRoleForInteriorNpc(d, bp.category, bp.archetype).sfSpecialist === SF_SPECIALIST_SKINS.courier),
        `${category} (w=${widthM}m) delivery drivers (${drivers.length}) -> ${SF_SPECIALIST_SKINS.courier}`,
      )
      const others = bp.npcs.filter((n) => n.role === 'patron_sit' || n.role === 'shopper')
      check(
        others.every((o) => !sfRoleForInteriorNpc(o, bp.category, bp.archetype).sfSpecialist && sfRoleForInteriorNpc(o, bp.category, bp.archetype).sfResident === true),
        `${category} (w=${widthM}m) patrons/shoppers (${others.length}) stay sfResident without specialist skin`,
      )
    }
  }
}

// ── 2. `createInteriorSystem.folk()` emits contextual skins per room ────────
console.log('2. createInteriorSystem.folk() contextual assignment')
{
  const pose = { x: 51600, y: 18, z: 66400, yaw: 0, pitch: 0 }
  const interiors = createInteriorSystem({
    device: mockDevice,
    format: 'rgba16float',
    pieces: mockPieces,
    hud: mockHud,
    input: mockInput,
    pose,
    land: { ground_at: () => 180, top_at: () => 7, world_kind: () => 0 },
  })
  const view = { eye: [516000, 4217, 664000], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }

  for (const [category, wantWorkerSkin] of [
    ['coffee', SF_SPECIALIST_SKINS.barista],
    ['cafe', SF_SPECIALIST_SKINS.barista],
    ['restaurant', SF_SPECIALIST_SKINS.chef],
    ['pizza', SF_SPECIALIST_SKINS.chef],
    ['corner_store', SF_SPECIALIST_SKINS.clerk],
    ['bodega', SF_SPECIALIST_SKINS.clerk],
    ['supermarket', SF_SPECIALIST_SKINS.clerk],
    ['books', SF_SPECIALIST_SKINS.clerk],
  ]) {
    interiors.enter({
      place: { id: `int-${category}`, name: `Test ${category}`, category, x: 51600, z: 66400, nx: 0, nz: 1, widthM: 10.5, heightM: 9 },
      returnPose: { x: 51600, y: 18, z: 66402, yaw: 0 },
      driverQueueCount: 2,
    })
    const people = interiors.folk(view, 5)
    const workers = people.filter((p) => p.look?.wear?.some((w) => w.startsWith('apron')))
    const drivers = people.filter((p) => p.look?.wear?.some((w) => w.startsWith('helmet')))
    const nonStaff = people.filter((p) => !p.look)
    check(
      workers.length >= 1 && workers.every((w) => w.sfSpecialist === wantWorkerSkin),
      `interior (${category}) emits ${workers.length} worker(s) with sfSpecialist=${wantWorkerSkin}`,
    )
    check(
      drivers.length >= 1 && drivers.every((d) => d.sfSpecialist === SF_SPECIALIST_SKINS.courier),
      `interior (${category}) emits ${drivers.length} pickup courier(s) with sfSpecialist=${SF_SPECIALIST_SKINS.courier}`,
    )
    check(
      nonStaff.every((p) => p.sfResident === true && !p.sfSpecialist),
      `interior (${category}) keeps ${nonStaff.length} patrons/shoppers as sfResident`,
    )
    interiors.exit()
  }
}

// ── 3. `createDeliveryEngine.folk()` enriches `walkIn.folk()` + street riders ─
console.log('3. Delivery engine enriches walk-in interiors & street delivery riders')
{
  const bldgLand = {
    ground_at: () => 400,
    top_at: () => 7,
    world_kind(cx, cy, cz) {
      if (cx >= 515900 && cx <= 516100 && cz >= 663880 && cz <= 664020 && cy >= 400 && cy <= 500) return 8
      return 0
    },
  }
  const pose = { x: 51600, y: 40, z: 66400, yaw: 0, pitch: 0 }
  const interiors = createInteriorSystem({
    device: mockDevice,
    format: 'rgba16float',
    pieces: mockPieces,
    hud: mockHud,
    input: mockInput,
    pose,
    land: bldgLand,
  })
  const walkIn = createWalkInManager({
    device: mockDevice,
    format: 'rgba16float',
    pieces: mockPieces,
    hud: mockHud,
    input: mockInput,
    land: bldgLand,
    lay: () => 1,
    shellRetained: () => true,
    blueprintFor: (place, q) => interiors.blueprintFor(place, q),
  })

  const walkInPlaces = [
    { id: 'wi-coffee', name: 'Sightglass Roasters', category: 'coffee', x: 51600, z: 66402, nx: 0, nz: 1, widthM: 10, heightM: 9 },
    { id: 'wi-cafe', name: 'Mission Cafe', category: 'cafe', x: 51600, z: 66402, nx: 0, nz: 1, widthM: 10, heightM: 9 },
    { id: 'wi-pizza', name: 'North Beach Pizza', category: 'pizza', x: 51600, z: 66402, nx: 0, nz: 1, widthM: 10, heightM: 9 },
    { id: 'wi-bodega', name: '24th St Bodega', category: 'corner_store', x: 51600, z: 66402, nx: 0, nz: 1, widthM: 10, heightM: 9 },
  ]
  const expectedByCat = {
    coffee: SF_SPECIALIST_SKINS.barista,
    cafe: SF_SPECIALIST_SKINS.barista,
    pizza: SF_SPECIALIST_SKINS.chef,
    corner_store: SF_SPECIALIST_SKINS.clerk,
  }

  // A places payload for one store, and the store as the game names it: the delivery engine only knows
  // a hydrated walk-in's roles when its id is the one `rawShopToMeta` gives the payload's shop.
  const storeFrom = (spec) => {
    const payload = {
      version: 1,
      frame: 'sf',
      styles: [['#1c2432', '#f8f5ec', '#f59e0b', '#0f141d', 'bold', 1]],
      shops: [{ n: spec.name, c: spec.category, t: spec.category, x: spec.x, z: spec.z, nx: spec.nx, nz: spec.nz, w: spec.widthM, sw: 3, h: spec.heightM, s: 0, p: 'none', bl: 0 }],
      plazas: [],
    }
    return { payload, place: rawShopToMeta(payload.shops[0], payload) }
  }
  const deliveryAt = (place, payload) => createDeliveryEngine({
    land: bldgLand,
    alive: { things: [], riding: null, where: () => null, struck: [], spawn: async () => ({ alive: false }), mount() {} },
    hud: mockHud,
    pieces: mockPieces,
    phone: {
      registerApp() {},
      openPhone() {},
      closePhone() {},
      notify() {},
      setStatusChip() {},
      get open() { return false },
    },
    interiors,
    walkIn,
    map: () => null,
    street: () => null,
    places: () => payload,
    player: () => ({ x: place.x, y: 40, z: place.z + 2, yaw: 0, driving: false, onFoot: true }),
    engaged: () => true,
    hour: () => 13,
    wallet: { balance: 100, earned: 0, spent: 0, credit() {}, debit: () => true, subscribe: () => () => {} },
  })
  const viewAt = (place) => ({ eye: [place.x * 10, 417, (place.z + 2) * 10], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 })

  for (const spec of walkInPlaces) {
    const { payload, place } = storeFrom(spec)
    walkIn.reset()
    const fit = walkIn.ensureShop(place, 2)
    check(!!fit, `walkIn.ensureShop(${place.category}) fitted physical storefront`)
    const del = deliveryAt(place, payload)
    del.frame(0.016, 1)
    const folk = del.folk(viewAt(place), 2)
    const workers = folk.filter((p) => p.look?.wear?.some((w) => w.startsWith('apron')))
    const couriers = folk.filter((p) => p.look?.wear?.some((w) => w.startsWith('helmet')))
    const patrons = folk.filter((p) => !p.look)
    const want = expectedByCat[place.category]
    check(
      workers.length >= 1 && workers.every((w) => w.sfSpecialist === want),
      `walkIn via delivery.folk(${place.category}) assigns ${want} to ${workers.length} counter worker(s)`,
    )
    check(
      couriers.length >= 1 && couriers.every((c) => c.sfSpecialist === SF_SPECIALIST_SKINS.courier),
      `walkIn via delivery.folk(${place.category}) assigns ${SF_SPECIALIST_SKINS.courier} to ${couriers.length} pickup courier(s)`,
    )
    check(
      patrons.every((p) => p.sfResident === true && !p.sfSpecialist),
      `walkIn via delivery.folk(${place.category}) marks ${patrons.length} seated/shopping patrons as sfResident`,
    )
  }

  // A bakery's two workers differ only by blueprint id (the cook is a chef), which the look and the
  // nearest-store fallback cannot tell apart: this passes only when roles come from the hydrated store's seeds.
  {
    const { payload, place } = storeFrom({ name: 'Sourdough Bakehouse', category: 'bakery', x: 51600, z: 66402, nx: 0, nz: 1, widthM: 10, heightM: 9 })
    walkIn.reset()
    walkIn.ensureShop(place, 2)
    const del = deliveryAt(place, payload)
    del.frame(0.016, 1)
    const skins = del.folk(viewAt(place), 2).filter((p) => p.look?.wear?.some((w) => w.startsWith('apron'))).map((p) => p.sfSpecialist).sort()
    check(
      skins.join() === [SF_SPECIALIST_SKINS.barista, SF_SPECIALIST_SKINS.chef].sort().join(),
      `walkIn bakery keeps a barista and a chef by blueprint role (got ${skins.join(', ')})`,
    )

    // The room is let go, an authored blueprint turns the counter worker into a courier, and it is made again.
    const workerSeed = interiors.blueprintFor(place, 2).npcs.find((n) => n.id === 'worker-main').seed
    walkIn.reset()
    del.folk(viewAt(place), 3)
    const bp = interiors.blueprintFor(place, 2)
    interiors.registerOverride(place.id, { ...bp, npcs: bp.npcs.map((n) => (n.id === 'worker-main' ? { ...n, role: 'delivery_driver' } : n)) })
    walkIn.ensureShop(place, 2)
    const again = del.folk(viewAt(place), 4).find((p) => p.seed === workerSeed)
    check(
      again?.sfSpecialist === SF_SPECIALIST_SKINS.courier,
      `a rebuilt walk-in takes its roles from the new blueprint (got ${again?.sfSpecialist})`,
    )

    // The first blueprint comes back and the room is made again with no frame in between to see it gone.
    walkIn.reset()
    interiors.registerOverride(place.id, bp)
    walkIn.ensureShop(place, 2)
    const back = del.folk(viewAt(place), 5).find((p) => p.seed === workerSeed)
    check(
      back?.sfSpecialist === SF_SPECIALIST_SKINS.barista,
      `a walk-in remade between two frames takes its roles from the new blueprint (got ${back?.sfSpecialist})`,
    )
  }

  // Fallback enrichment when seed is unknown in `seedRoles`
  const emptySeeds = new Map()
  const fallbackWorker = enrichWalkInPerson(
    { at: [516000, 400, 664020], yaw: 0, seed: 999999, look: { wear: ['shirt #f4f4f0', 'apron #1f2937', 'cap #111827'] } },
    emptySeeds,
    [{ x: 51600, z: 66402, category: 'coffee' }],
  )
  const fallbackRider = enrichWalkInPerson(
    { at: [516000, 400, 664020], yaw: 0, seed: 999998, look: { wear: ['jacket', 'helmet #111827', 'vest #eab308'], carry: 'phone' } },
    emptySeeds,
    [],
  )
  check(fallbackWorker.sfSpecialist === SF_SPECIALIST_SKINS.barista, 'fallback enrichment resolves uncached worker near coffee shop to barista')
  check(fallbackRider.sfSpecialist === SF_SPECIALIST_SKINS.courier, 'fallback enrichment resolves uncached delivery driver look to courier')

  // Verify fitBlueprintToWalkIn always retains >= 1 counter worker even in a compact 6.0 m x 5.5 m storefront
  const compactFit = {
    doorX: 51600, doorZ: 66402, floorYCells: 400, nx: 0, nz: 1,
    widthM: 6.0, depthM: 5.5, heightM: 3.4, doorLocalX: 3.0,
    box: [515970, 397, 663960, 516030, 434, 664020],
  }
  for (const category of ['coffee', 'pizza', 'corner_store']) {
    const fitted = fitBlueprintToWalkIn(synthesizeInteriorBlueprint({ id: `cmp-${category}`, name: category, category, x: 51600, z: 66402 }, 2), compactFit)
    check(fitted.npcs.some((n) => n.role === 'worker'), `compact walk-in fit (${category}) retains at least 1 counter worker`)
  }

  // Street hangout delivery riders resolve to npc-s03-doorsmash-rider
  walkIn.reset()
  const streetDel = createDeliveryEngine({
    land: bldgLand,
    alive: { things: [], riding: null, where: () => null, struck: [], spawn: async () => ({ alive: false }), mount() {} },
    hud: mockHud,
    pieces: mockPieces,
    phone: { registerApp() {}, openPhone() {}, closePhone() {}, notify() {}, setStatusChip() {}, get open() { return false } },
    interiors,
    walkIn,
    map: () => null,
    street: () => null,
    places: () => null,
    player: () => ({ x: 51920, y: 40, z: 66090, yaw: 0, driving: false, onFoot: true }),
    engaged: () => true,
    hour: () => 13,
    wallet: { balance: 100, earned: 0, spent: 0, credit() {}, debit: () => true, subscribe: () => () => {} },
  })
  const hangoutFolk = streetDel.folk({ eye: [519200, 417, 660900], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }, 2)
  check(
    hangoutFolk.length >= 3 && hangoutFolk.every((p) => p.sfSpecialist === SF_SPECIALIST_SKINS.courier),
    `street DoorSmash hangout spawns ${hangoutFolk.length} delivery riders with ${SF_SPECIALIST_SKINS.courier}`,
  )
}

// ── 4. Neighborhood plaza market stalls vs ambient crowd ─────────────────────
console.log('4. Neighborhood plaza market stall vendors vs ambient sfResident crowd')
{
  const plaza = {
    id: 'test-market-plaza',
    n: 'TEST MARKET SQUARE',
    label: 'Test Market Square',
    sub: 'FARMERS MARKET',
    t: 'market_plaza',
    x: 51600,
    z: 66391,
    ex: 51600,
    ez: 66405,
    nx: 0,
    nz: 1,
    lu: 32,
    lv: 28,
    a: 896,
    p: [[51584, 66377], [51616, 66377], [51616, 66405], [51584, 66405]],
    bn: [[51613, 66382], [51613, 66386], [51613, 66390], [51613, 66394]],
    cfg: { pav: 0, arch: 0, lit: 0, deck: 0, stalls: 2, tables: 1, planters: 0, bollards: 0, lib: 0, fnt: 0, crowd: 6, perf: 0, acc: '#fff', bg: '#111', ink: '#fff' },
  }
  const neighborhood = await createNeighborhood({
    device: mockDevice,
    format: 'rgba16float',
    pieces: mockPieces,
    land: { ground_at: () => 180, feet_at: () => 180, top_at: () => 7, world_kind: () => 0 },
    hour: () => 12,
    rain: () => 0,
    clock: () => 100,
    shocks: [],
    load: async () => null,
    loadPayload: async () => ({ version: 1, frame: 'sf', styles: [], shops: [], plazas: [plaza] }),
  })
  const view = { eye: [516000, 197, 664050] }
  neighborhood.frame(view)
  await Promise.resolve()
  neighborhood.frame(view)
  const crowd = neighborhood.folk(view, 1)
  const vendors = crowd.filter((p) => p.sfSpecialist === SF_SPECIALIST_SKINS.clerk)
  const nonVendors = crowd.filter((p) => !p.sfSpecialist)
  check(vendors.length === 2, `market plaza spawns ${vendors.length} stall vendors with ${SF_SPECIALIST_SKINS.clerk}`)
  check(
    nonVendors.length >= 4 && nonVendors.every((p) => p.sfResident === true),
    `plaza shoppers, diners, and chatters (${nonVendors.length}) keep sfResident without specialist skins`,
  )
}

// ── 5. Street resident roster strictly excludes specialist skins ─────────────
console.log('5. Street resident roster excludes specialist skins')
{
  const manifest = {
    characters: [
      { name: 'resident-01-tech-founder', file: 'resident-01-tech-founder.chr' },
      { name: 'resident-02-ai-engineer', file: 'resident-02-ai-engineer.chr' },
      { name: SF_SPECIALIST_SKINS.courier, file: `${SF_SPECIALIST_SKINS.courier}.chr` },
      { name: SF_SPECIALIST_SKINS.barista, file: `${SF_SPECIALIST_SKINS.barista}.chr` },
      { name: SF_SPECIALIST_SKINS.chef, file: `${SF_SPECIALIST_SKINS.chef}.chr` },
      { name: SF_SPECIALIST_SKINS.clerk, file: `${SF_SPECIALIST_SKINS.clerk}.chr` },
    ],
  }
  const { residents, specialists } = sfPackedRoster(manifest)
  check(
    residents.length === 2 && !residents.some((r) => specialists.includes(r)),
    `sfPackedRoster separates residents (${residents.join(', ')}) from specialists (${specialists.join(', ')})`,
  )
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\npassed')
