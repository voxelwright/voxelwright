import { GARAGE_SITES } from '../places/sf/garage-sites.ts'
// Verifies the Apple Maps-style quick POI search engine (page/map-search.ts, sf/places.mjs, sf/map.mjs):
//   1. Full SF catalog indexing combines storefronts, plazas, curated landmarks, parks, hospitals, neighborhoods & streets.
//   2. Category search ("barbershop", "coffee", "hospitals", "parks", "gas", "fast_food", etc.) returns real SF POIs
//      strictly ranked by proximity and fixes the raw "barber" -> "bar" misclassification.
//   3. Specific place queries ("hi way burger") normalize hyphens/punctuation, match across name + category/tagline,
//      and rank multiple branches by proximity to the user's location (Noe Valley vs North Beach).
//   4. Autocomplete suggests both category searches and location-ranked individual places.
//   5. Screen-space pin clustering merges nearby pins into numbered clusters with lead labels and preserves isolated pins.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildPlaces, latLonToWorldM } from '../../../engine/sf/places.mjs'
import {
  SEARCH_CATEGORIES,
  buildSearchIndex,
  clusterSearchPins,
  getCategory,
  matchCategoryQuery,
  normalizeQuery,
} from '../../../engine/page/map-search.ts'
import {
  BAYOS_MAP_TOKENS,
  buildQuickJumpRows,
  chevronsOnSegment,
  clampSheetDragOffset,
  detectShiftActive,
  formatCompactDistance,
  formatRouteEta,
  formatRouteStatus,
  isVirtualKeyboardOpen,
  orderQuickJumpPlaces,
  resolveDestinationDetails,
  resolveSheetSnap,
} from '../../../engine/page/world-map-ui.ts'
import { computeRoute, snapTargetRoad } from '../../../engine/page/gps.ts'
import { parseMap } from '../../../engine/page/nav-data.ts'

// Build real SF places payload from committed open-data catalog
const built = buildPlaces()
const placesPayload = built.data

// Synthesize representative MapData with SF neighborhoods, landmarks, hospitals, parks & named streets
const mkPlace = (name, lat, lon, kind) => {
  const [x, z] = latLonToWorldM(lat, lon)
  return { name, x, z, kind }
}
const mockMap = {
  x0: 42000,
  z0: 62000,
  spanX: 16000,
  spanZ: 18000,
  rw: 1,
  rh: 1,
  raster: new Uint8Array(2),
  nNodes: 4,
  nodes: Float32Array.from([50290, 71590, 50360, 71590, 52080, 66330, 52140, 66360]),
  nEdges: 2,
  edgeA: Uint32Array.from([0, 2]),
  edgeB: Uint32Array.from([1, 3]),
  edgeName: Uint16Array.from([0, 1]),
  edgeFlags: Uint8Array.from([3 | (2 << 2), 3 | (2 << 2)]),
  adjOff: Uint32Array.from([0, 1, 2, 3, 4]),
  adjTo: Uint32Array.from([1, 0, 3, 2]),
  adjEdge: Uint32Array.from([0, 0, 1, 1]),
  adjDir: Uint8Array.from([1, 1, 1, 1]),
  names: ['24th Street', 'Columbus Avenue'],
  roadGrid: { cell: 80, gx0: 0, gz0: 0, nx: 1, nz: 1, off: new Uint32Array(2), list: new Uint32Array(0) },
  nBldgs: 0,
  bldgFirst: new Uint32Array(0),
  bldgCount: new Uint8Array(0),
  bldgColor: new Uint8Array(0),
  bldgFlags: new Uint16Array(0),
  bldgBase: new Float32Array(0),
  bldgHeight: new Float32Array(0),
  bldgVerts: new Float32Array(0),
  places: [
    mkPlace('Coit Tower', 37.80241, -122.40582, 'landmark'),
    mkPlace('Ferry Building', 37.7955, -122.3937, 'landmark'),
    mkPlace('Golden Gate Bridge', 37.8078, -122.4748, 'landmark'),
    mkPlace('Mission Dolores Park', 37.7596, -122.4269, 'park'),
    mkPlace('UCSF Medical Center (Parnassus)', 37.7631, -122.4586, 'hospital'),
    mkPlace('Zuckerberg SF General Hospital', 37.7555, -122.4044, 'hospital'),
    mkPlace('Kaiser Permanente SF Medical Center', 37.7827, -122.4426, 'hospital'),
    mkPlace('Noe Valley', 37.7502, -122.4337, 'hood'),
    mkPlace('North Beach', 37.8035, -122.4095, 'hood'),
    mkPlace('Mission District', 37.7599, -122.4148, 'hood'),
    mkPlace('Castro', 37.7609, -122.4350, 'hood'),
    mkPlace('Central Station', 37.798645, -122.409863, 'police'),
  ],
  title: 'San Francisco',
}

const idx = buildSearchIndex(mockMap, placesPayload, GARAGE_SITES)
// Police stations are in the map for recovery to find. They are not searchable places.
assert.ok(!idx.pois.some((p) => p.name === 'Central Station'), 'a police station in the map must not be indexed for search')
assert.ok(idx.pois.length >= 13_000, `expected >= 13,000 indexed SF POIs, got ${idx.pois.length}`)

// 1. Normalization & category alias detection
assert.equal(normalizeQuery("Hi-Way Burger's!"), 'hi way burgers')
assert.equal(matchCategoryQuery('barbershop')?.id, 'barbershop')
assert.equal(matchCategoryQuery('barber')?.id, 'barbershop')
assert.equal(matchCategoryQuery('coffee')?.id, 'coffee')
assert.equal(matchCategoryQuery('hospital')?.id, 'hospitals')
assert.equal(matchCategoryQuery('fast food')?.id, 'fast_food')
assert.equal(matchCategoryQuery('gas station')?.id, 'gas')
assert.equal(matchCategoryQuery('hi way burger'), null)

// 2. Barbershop search: must find real SF barbershops (including the 62 previously misclassified as `bar`)
const [noeX, noeZ] = latLonToWorldM(37.7515, -122.4317)
const barbers = idx.search({ query: 'barbershop', anchorX: noeX, anchorZ: noeZ })
assert.equal(barbers.resolvedCategory?.id, 'barbershop')
assert.ok(barbers.total >= 90, `expected >= 90 SF barbershops, got ${barbers.total}`)
// Distances must be strictly non-decreasing (nearest first)
for (let i = 1; i < barbers.items.length; i++) {
  assert.ok(barbers.items[i].distM >= barbers.items[i - 1].distM - 1e-6, 'barbershop results must be sorted nearest-first')
}
// Every barbershop must NOT appear under Bars category!
const barsRes = idx.search({ categoryId: 'bars', anchorX: noeX, anchorZ: noeZ, limit: 2000 })
assert.ok(
  !barsRes.items.some((it) => /\bbarber/i.test(it.poi.name)),
  'barbershops must not leak into Bars category',
)

// 3. Specific multi-branch place query: "hi way burger" ranked by user location!
const [nbX, nbZ] = latLonToWorldM(37.8005, -122.4091) // North Beach / Columbus Ave
const hiWayFromNoe = idx.suggest('hi way burger', noeX, noeZ, 8)
const hiWayPoisNoe = hiWayFromNoe.filter((s) => s.kind === 'poi' && s.poi.name.toLowerCase().includes('hi-way'))
assert.ok(hiWayPoisNoe.length >= 2, `expected both SF Hi-Way branches for "hi way burger", got ${hiWayPoisNoe.length}`)
assert.ok(
  !hiWayFromNoe.some((s) => s.kind === 'poi' && s.poi.name === "Sam's"),
  'word-start matching must prevent "hi" in "Chinatown" + "way" in "Broadway" false positives',
)
assert.ok(
  hiWayPoisNoe[0].poi.address.includes('24th'),
  `from Noe Valley, 24th St Hi-Way should rank first (got: ${hiWayPoisNoe[0].poi.address})`,
)
assert.ok(
  hiWayPoisNoe[1].poi.address.includes('Columbus'),
  `from Noe Valley, Columbus Ave Hi-Way should rank second (got: ${hiWayPoisNoe[1].poi.address})`,
)

const hiWayFromNb = idx.suggest('hi way burger', nbX, nbZ, 8)
const hiWayPoisNb = hiWayFromNb.filter((s) => s.kind === 'poi' && s.poi.name.toLowerCase().includes('hi-way'))
assert.ok(hiWayPoisNb.length >= 2)
assert.ok(
  hiWayPoisNb[0].poi.address.includes('Columbus'),
  `from North Beach, Columbus Ave Hi-Way should rank first (got: ${hiWayPoisNb[0].poi.address})`,
)

// 4. Autocomplete for "barber" suggests both the Barbershops category AND specific barbershops
const barberSug = idx.suggest('barber', noeX, noeZ, 8)
assert.equal(barberSug[0]?.kind, 'category')
assert.equal(barberSug[0]?.category?.id, 'barbershop')
assert.ok(barberSug.some((s) => s.kind === 'poi'), 'barber autocomplete should also include specific nearby barbershops')

// 5. Every default quick-suggestion category pill has real SF POIs
for (const cat of SEARCH_CATEGORIES.filter((c) => c.pill)) {
  const c = idx.countForCategory(cat.id)
  assert.ok(c >= 3, `category pill "${cat.label}" (${cat.id}) should have >= 3 real SF POIs, got ${c}`)
}

// 6. Suggested nearby places returns diverse nearby highlights
const nearby = idx.suggestedNearby(noeX, noeZ, 6)
assert.equal(nearby.length, 6)
assert.ok(nearby.every((n) => n.distM < 4500))

// 7. Screen-space pin clustering merges nearby pins & preserves distant isolated pins
const dummyItem = (id, x, z) => ({
  poi: {
    id,
    name: id,
    x,
    z,
    categoryId: 'barbershop',
    categoryLabel: 'Barber Shop',
    rawCategory: 'salon',
    address: '',
    neighborhood: '',
    tagline: '',
    source: 'shop',
    color: '#d9a432',
    icon: 'scissors',
    priority: 6,
    nameNorm: id,
    hayNorm: id,
  },
  distM: 100,
  score: 100,
})
const clustered = clusterSearchPins(
  [
    { item: dummyItem('a', 10, 10), x: 100, y: 100 },
    { item: dummyItem('b', 20, 20), x: 112, y: 108 },
    { item: dummyItem('c', 30, 30), x: 105, y: 115 },
    { item: dummyItem('far', 500, 500), x: 420, y: 310 },
  ],
  36,
  50,
)
assert.equal(clustered.items.length, 2, '3 close pins + 1 far pin should form 1 cluster + 1 single')
assert.equal(clustered.items[0].kind, 'cluster')
assert.equal(clustered.items[0].count, 3)
assert.equal(clustered.items[0].lead.poi.id, 'a')
assert.equal(clustered.items[1].kind, 'single')
assert.equal(clustered.items[1].lead.poi.id, 'far')

// Verify parseMap promotes legacy 'MARKET ST' edges to Market Street tier=3 (yellow) and computes mainComp so
// computeRoute does not get trapped snapping to a disconnected 1-edge island (#930).
{
  const nNodes = 5, nEdges = 3
  const namesBuf = Buffer.from('Main St\0MARKET ST', 'utf8')
  const namesPad = (namesBuf.length + 3) & ~3
  const headerSize = 64
  const total = headerSize + 4 + nNodes * 4 + nEdges * 8 + namesPad
  const buf = new ArrayBuffer(total)
  const dv = new DataView(buf)
  dv.setInt32(0, 0x3150414d, true)
  dv.setInt32(4, 1, true)
  dv.setInt32(8, 0, true); dv.setInt32(12, 0, true)
  dv.setInt32(16, 10000, true); dv.setInt32(20, 10000, true)
  dv.setInt32(24, 1, true); dv.setInt32(28, 1, true)
  dv.setUint32(32, nNodes, true); dv.setUint32(36, nEdges, true)
  dv.setUint32(44, namesBuf.length, true)
  let off = 64 + 4
  const q = (m) => Math.round((m / 1000) * 65535)
  // nodes 0, 1, 2 form main connected road; nodes 3, 4 form an isolated 150 m MARKET ST island nearby
  for (const [x, z] of [[100, 100], [300, 100], [500, 100], [300, 110], [450, 110]]) {
    dv.setUint16(off, q(x), true); dv.setUint16(off + 2, q(z), true); off += 4
  }
  dv.setUint16(off, 0, true); dv.setUint16(off + 2, 1, true); dv.setUint16(off + 4, 0, true); dv.setUint8(off + 6, 3 | (2 << 2)); off += 8
  dv.setUint16(off, 1, true); dv.setUint16(off + 2, 2, true); dv.setUint16(off + 4, 0, true); dv.setUint8(off + 6, 3 | (2 << 2)); off += 8
  dv.setUint16(off, 3, true); dv.setUint16(off + 2, 4, true); dv.setUint16(off + 4, 1, true); dv.setUint8(off + 6, 3 | (1 << 2)); off += 8
  new Uint8Array(buf, off, namesBuf.length).set(namesBuf)
  const parsed = parseMap(buf, 'Test')
  assert.ok(parsed)
  assert.equal(parsed.names[1], 'Market Street', 'legacy MARKET ST normalized to Market Street')
  assert.equal((parsed.edgeFlags[2] >> 2) & 3, 3, 'legacy MARKET ST promoted to yellow tier 3')
  // Clicking right on the disconnected island from main road snaps to Main St in mainComp instead of failing with routed=false
  const r = computeRoute(parsed, 100, 100, 305, 110)
  assert.equal(r.routed, true, 'computeRoute skips disconnected island and routes via main connected component')
  // Two points sharing the same smaller road component route directly on that component without detouring,
  // and hover target selection matches routing selection policy (#930).
  const rLocal = computeRoute(parsed, 305, 110, 445, 110)
  assert.equal(rLocal.routed, true, 'computeRoute routes within smaller component when both endpoints share it')
  assert.ok(rLocal.totalM < 160, `same-component route stays direct (got ${rLocal.totalM})`)
  assert.equal(snapTargetRoad(parsed, 305, 110, 445, 110, 90)?.street, 'Market Street', 'hover/target preserves shared smaller component')
  assert.equal(snapTargetRoad(parsed, 100, 100, 305, 110, 90)?.street, 'Main St', 'hover/target falls back to mainComp when origin is in mainComp')
}

// ── 8. UI v1 BayOS World Map (#1340): Garages, dynamic DoorSmash chip, Quick-Jump, 2-phase sheet & keyboard helpers ──
{
  // Garages category pill is first and backed by real SF body shops & repair garages
  const pillCats = SEARCH_CATEGORIES.filter((c) => c.pill)
  assert.deepEqual(
    pillCats.slice(0, 4).map((c) => c.pillLabel ?? c.label),
    ['Garages', 'Coffee', 'Restaurants', 'Landmarks'],
    'leading filter chips follow BayOS Navigation order: Garages · Coffee · Restaurants · Landmarks',
  )
  const garagesRes = idx.search({ categoryId: 'garages', anchorX: noeX, anchorZ: noeZ })
  assert.ok(garagesRes.total >= 50, `expected >= 50 SF garages indexed, got ${garagesRes.total}`)
  assert.equal(getCategory('garages')?.color, '#FF9F2E')
  assert.equal(getCategory('garages')?.icon, 'wrench')

  // DoorSmash is dynamic (pill: false) so it never renders off-shift, yet resolves real SF pickup hotspots on shift
  const dsCat = getCategory('doorsmash')
  assert.ok(dsCat && dsCat.pill === false, 'DoorSmash category must stay pill:false so it only prepends during active shifts')
  assert.equal(dsCat.color, '#FF5533')
  assert.ok(idx.countForCategory('doorsmash') >= 500, 'DoorSmash shift filter matches real SF pickup restaurants/cafes/markets')

  // BayOS visual tokens & compact route status formatting
  assert.equal(BAYOS_MAP_TOKENS.surface, 'rgba(18, 18, 21, 0.88)')
  assert.equal(BAYOS_MAP_TOKENS.ink, '#F4F1EA')
  assert.equal(BAYOS_MAP_TOKENS.inkDim, '#A3A09A')
  assert.equal(BAYOS_MAP_TOKENS.accent, '#FF5533')
  assert.equal(BAYOS_MAP_TOKENS.green, '#2EE578')
  assert.equal(BAYOS_MAP_TOKENS.amber, '#FF9F2E')
  assert.equal(formatCompactDistance(965), '0.6 mi')
  assert.equal(formatCompactDistance(90), '300 ft')
  assert.equal(formatRouteEta(965), '2 min')
  assert.equal(formatRouteStatus(965), 'Route active · 0.6 mi · 2 min')

  // Quick-Jump flagship ordering & live tabular distance rows
  const samplePlaces = [
    { name: 'Coit Tower', x: 52000, z: 66000, kind: 'landmark', featured: true },
    { name: 'Pier 39', x: 51800, z: 65300, kind: 'landmark', featured: true },
    { name: 'Salesforce Tower', x: 53100, z: 67300, kind: 'landmark', featured: true },
    { name: 'Golden Gate Bridge', x: 45900, z: 64100, kind: 'landmark', featured: true },
    { name: 'Transamerica Pyramid', x: 52580, z: 66740, kind: 'landmark', featured: true },
  ]
  assert.deepEqual(
    orderQuickJumpPlaces(samplePlaces).slice(0, 4).map((p) => p.name),
    ['Golden Gate Bridge', 'Transamerica Pyramid', 'Salesforce Tower', 'Pier 39'],
  )
  const qjRows = buildQuickJumpRows(samplePlaces, 52000, 66000, 4)
  assert.equal(qjRows.length, 4)
  assert.equal(qjRows[0].name, 'Golden Gate Bridge')
  assert.match(qjRows[0].distLabel, /^\d+\.\d mi$/)

  // Semantic destination metadata & service tags
  const garageDet = resolveDestinationDetails({ name: 'Pacific Auto Repair', address: 'South Van Ness Ave', categoryId: 'garages' })
  assert.equal(garageDet.icon, 'wrench')
  assert.equal(garageDet.accent, '#FF9F2E')
  assert.deepEqual(garageDet.tags.map((t) => t.label), ['Free Respray', 'Clear Wanted Heat'])
  const parkDet = resolveDestinationDetails({ name: 'Washington Square', kind: 'park', neighborhood: 'North Beach' })
  assert.equal(parkDet.icon, 'tree')
  assert.equal(parkDet.accent, '#2EE578')

  // Strict 2-phase swipe snap physics across Dismissed <-> Peek <-> ~52% Half-Sheet
  assert.equal(clampSheetDragOffset(42, 'peek', true), 42, 'phase-1 downward drag tracks 1:1')
  assert.equal(clampSheetDragOffset(-80, 'peek', true), -80, 'phase-1 upward drag from peek tracks 1:1')
  assert.ok(clampSheetDragOffset(-100, 'half', true) > -100 && clampSheetDragOffset(-100, 'half', true) < 0, 'phase-1 over-drag above half applies rubberBand resistance')
  assert.deepEqual(resolveSheetSnap({ state: 'peek', dy: -60, vy: -0.4, moved: true, hasDestination: true }), { snap: 'half', clearSelection: false })
  assert.deepEqual(resolveSheetSnap({ state: 'peek', dy: 80, vy: 0.4, moved: true, hasDestination: true }), { snap: 'dismissed', clearSelection: true })
  assert.deepEqual(resolveSheetSnap({ state: 'half', dy: 65, vy: 0.2, moved: true, hasDestination: true }), { snap: 'peek', clearSelection: false })
  assert.deepEqual(resolveSheetSnap({ state: 'half', dy: 195, vy: 0.8, moved: true, hasDestination: true }), { snap: 'dismissed', clearSelection: true })
  assert.deepEqual(resolveSheetSnap({ state: 'dismissed', dy: -45, vy: -0.3, moved: true, hasDestination: false }), { snap: 'half', clearSelection: false })
  assert.deepEqual(resolveSheetSnap({ state: 'peek', dy: 0, vy: 0, moved: false, hasDestination: true }), { snap: 'half', clearSelection: false })

  // Keyboard-aware visualViewport detection
  assert.equal(isVirtualKeyboardOpen({ baseHeight: 844, viewportHeight: 420, searchFocused: true, mobileLayout: true }), true)
  assert.equal(isVirtualKeyboardOpen({ baseHeight: 844, viewportHeight: 844, searchFocused: true, mobileLayout: true }), false)
  assert.equal(isVirtualKeyboardOpen({ baseHeight: 844, viewportHeight: 420, searchFocused: false, mobileLayout: true }), false)
  assert.equal(isVirtualKeyboardOpen({ baseHeight: 720, viewportHeight: 400, searchFocused: true, mobileLayout: false }), false)

  // Route chevrons: every 64 px along an on-screen segment, the spacing carried into the next one, and none of the
  // thousands that would fall off the picture when a point near the camera projects millions of px away.
  const near = chevronsOnSegment(0, 100, 200, 100, 24, 64, 1280, 720)
  assert.deepEqual(near.at.map(([x]) => x), [24, 88, 152])
  assert.equal(near.next, 16)
  const far = chevronsOnSegment(640, 360, 2_310_000, 360, 24, 64, 1280, 720)
  assert.ok(far.at.length <= 11 && far.at.every(([x]) => x <= 1288), `${far.at.length} chevrons drawn`)
  assert.ok(far.next > 0 && far.next <= 64)
  assert.deepEqual(chevronsOnSegment(-500, -500, -100, -500, 0, 64, 1280, 720).at, [])

  // Dynamic DoorSmash shift detection
  assert.equal(detectShiftActive({ override: null, waypoints: [], phoneChipText: '$25', engineOnShift: false }), false)
  assert.equal(detectShiftActive({ override: true, waypoints: [], phoneChipText: null, engineOnShift: false }), true)
  assert.equal(detectShiftActive({ override: false, waypoints: [{ id: '1', x: 0, z: 0, name: 'Pickup', kind: 'pickup' }], phoneChipText: 'DoorSmash · On shift · $40', engineOnShift: true }), false)
  assert.equal(detectShiftActive({ override: null, waypoints: [{ id: '1', x: 0, z: 0, name: 'Pickup', kind: 'pickup' }], phoneChipText: null, engineOnShift: false }), false, 'stops kept after signing off are not a shift')
  assert.equal(detectShiftActive({ override: null, waypoints: [{ id: '1', x: 0, z: 0, name: 'Pickup', kind: 'pickup' }], phoneChipText: null }), true)
  assert.equal(detectShiftActive({ override: null, waypoints: [], phoneChipText: 'DoorSmash · On shift · $40' }), true)
  assert.deepEqual(resolveDestinationDetails({ name: 'The Body Shop', categoryId: 'shopping', isGarage: false }).tags, [], 'a known shop is not a garage by its name')
  assert.deepEqual(resolveDestinationDetails({ name: 'Van Ness Auto Store', categoryLabel: 'Auto Store', isGarage: false }).tags, [], 'a store pin has no respray')

  // BayOS CSS & isolation contracts in engine/page/minimap.ts
  const mmSrc = readFileSync(join(import.meta.dirname, '../../../engine', 'page', 'minimap', 'minimap.css'), 'utf8') + readFileSync(join(import.meta.dirname, '../../../engine', 'page', 'minimap', 'system.ts'), 'utf8')
  assert.match(mmSrc, /data-vx-surface['",\s]+software/)
  assert.match(mmSrc, /data-vx-modal-open/)
  assert.match(mmSrc, /rgba\(18, 18, 21, 0\.88\)/)
  assert.match(mmSrc, /backdrop-filter:\s*var\(--wm-blur\)/)
  assert.match(mmSrc, /#FF5533/i)
  assert.match(mmSrc, /#2EE578/i)
  assert.match(mmSrc, /#FF9F2E/i)
  assert.match(mmSrc, /@media\s*\(prefers-reduced-transparency:\s*reduce\)/)
}

console.log(
  `PASS map-search: ${idx.pois.length} SF POIs indexed (${barbers.total} barbershops, ${idx.countForCategory('garages')} garages, ${idx.countForCategory('coffee')} coffee, ${idx.countForCategory('hospitals')} hospitals, ${idx.countForCategory('parks')} parks, ${idx.countForCategory('gas')} gas stations)`,
)
