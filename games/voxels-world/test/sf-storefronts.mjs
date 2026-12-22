// Check every existing food and grocery doorway against the released SF tiles.
// npm --prefix engine run sf -- --only sf-storefronts --dist <built SF directory>
// npm --prefix engine run sf -- --only sf-storefronts --style-c --dist <built SF directory>
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hasStoreInterior, rawShopToMeta } from '../places/sf/delivery.ts'
import { DISPLAY_PANE, fittedStorefront, storefrontId } from '../../../engine/page/storefront-layout.ts'
import { fasciaSpec, plainWall } from '../../../engine/page/sign-slots.ts'
import { synthesizeInteriorBlueprint } from '../../../engine/page/interior-blueprint.ts'
import { createWalkInManager, buildWalkInShellEdit, fitBlueprintToWalkIn, fitWalkInFootprint, walkInLocalToWorld } from '../../../engine/page/walkin-interiors.ts'
import { RUN, RUN_FLOATS, shopJoinery as localJoinery } from '../../../engine/page/shop-joinery.ts'
import { numbers } from '../../../engine/page/living.ts'
import { BODY, ON_FOOT } from '../../../engine/page/person.ts'
import { read } from '../../../engine/page/told.ts'
import { writeCoreEdits, writeWorldEdit } from '../../../engine/page/wasm.ts'
import { decodeWorldSnapshot, encodeWorldSnapshot } from '../../../engine/page/realms.ts'
import { boxes, moverEdit } from '../../../engine/page/edits.ts'
import { arg, here } from '../../../engine/test/kit.mjs'
import { loadLandmarksInto } from '../../../engine/sf/landmarks.mjs'
import { insideHero, loadHeroExclusions } from '../../../engine/sf/places.mjs'
import { noShops, placeRulesBin, rulesFile } from '../../../engine/sf/place-rules.mjs'

const styleC = process.argv.includes('--style-c')
const dist = resolve(here, arg('dist', 'dist-sf'))
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const payload = json(join(dist, 'bay/places.json'))
const release = json(join(dist, 'sf/current.json'))
const manifestPath = join(dist, 'sf', release.manifest)
// The pinned release, so a failure against an old linked build says so (#1671).
const pin = json(resolve(here, 'sf/pilot/current.json')).release
const isPin = release.release === pin
const releaseNote = isPin ? `release ${pin.slice(0, 12)} (the pin)` : `release ${release.release.slice(0, 12)}, but the pin is ${pin.slice(0, 12)}: rebuild ${dist} (node sf/build.mjs --fast --out <dir>) before trusting a failure`
console.log(releaseNote)
// Coordinate wall overrides (Vallejo's upper setback) moved from the core into the streamed WRL1 rules pack (#1524).
// The pinned release must ship the listed rules pack; older builds before that pack fall back to the repository's rules.
const rulesPath = join(dist, 'bay', rulesFile(release))
const hasRules = existsSync(rulesPath)
if (isPin) assert.ok(hasRules, `pinned release ${pin.slice(0, 12)} is missing ${rulesPath}`)
const rules = hasRules ? readFileSync(rulesPath) : placeRulesBin()
if (!hasRules) console.log(`no bay/rules.bin in ${dist}: loading the repository's WRL1 rules`)
const level = json(manifestPath).levels.find(level => level.level === 0)
const module = new WebAssembly.Module(readFileSync(resolve(here, arg('wasm', 'page/core.wasm'))))
const stores = payload.shops.filter(s => hasStoreInterior(s.c)).map(s => rawShopToMeta(s, payload))
assert.ok(stores.length, 'SF storefront catalog is empty')
const tileOf = value => Math.floor(value * 10 / level.size)
const tiles = Map.groupBy(stores, s => tileOf(s.x) + '_' + tileOf(s.z))
const overlays = [
  ['bay_marks', 'marks-squares.bin'], ['bay_kerbs', 'kerbs.bin'], ['bay_bridges', 'bridges.bin'],
].map(([load, file]) => [load, readFileSync(join(dist, 'bay', file))])
// These two doors previously passed interior clearance but stopped a real player on the
// sidewalk: one had projecting trim, the other faced a wall across a narrow gap.
const approachRegressions = new Set(['ZENSHI Handcrafted Sushi', 'Beach Chalet Brewery & Restaurant'])
let walked = 0
const missing = []
function crossThreshold(core, fit, store) {
  const cx = Math.round((fit.doorX + 3 * fit.nx) * 10), cz = Math.round((fit.doorZ + 3 * fit.nz) * 10)
  core.living_figure(cx - 2, fit.floorYCells + 5, cz - 1, ...BODY)
  const id = core.living_last(), motor = numbers(ON_FOOT)
  const ptr = core.edits_room(motor.length)
  new Float32Array(core.memory.buffer, ptr, motor.length).set(motor)
  core.living_motor(id, motor.length)
  let pos
  const move = (speed, ticks) => {
    for (let i = 0; i < ticks; i++) {
      core.living_walk(id, Math.atan2(-fit.nz, -fit.nx), speed, 0, 0, 0)
      const words = core.bodies_advance(1 / 60)
      const update = read(new Uint32Array(core.memory.buffer, core.bodies_words(), words)).moves.find(m => m.id === id)
      if (update) pos = update.pos
    }
    assert.ok(pos, store.id)
    return -(pos[0] / 10 - fit.doorX) * fit.nx - (pos[2] / 10 - fit.doorZ) * fit.nz
  }
  assert.ok(move(0, 60) < 0 && move(0.33, 240) > 0.25, 'failed to walk in: ' + store.id)
  assert.ok(Math.abs(pos[1] - fit.floorYCells) < 22, 'body left the floor: ' + store.id)
  assert.ok(move(-0.33, 360) < 0, 'failed to walk out: ' + store.id)
  walked++
}
function loadNeighborhood(key, style = false) {
  const core = new WebAssembly.Instance(module, {}).exports
  core.bay_begin()
  core.bay_style(style ? 1 : 0)
  const loadBytes = (method, bytes) => {
    const ptr = core.bay_room(bytes.length)
    new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
    assert.ok(core[method]() >= 0, method)
  }
  loadBytes('world_rules_load', rules)
  for (const [load, bytes] of overlays) loadBytes(load, bytes)
  const [cx, cz] = key.split('_').map(Number)
  const neighbors = []
  for (let x = cx - 1; x <= cx + 1; x++) {
    for (let z = cz - 1; z <= cz + 1; z++) {
      const k = x + '_' + z, tile = level.tiles[k]
      if (tile) loadBytes('bay_load', readFileSync(join(dirname(manifestPath), tile.path)))
      if (tiles.has(k)) neighbors.push(...tiles.get(k))
    }
  }
  return { core, neighbors }
}

function checkFrontage(core, bp, fit, name) {
  const axis = fit.nx === 0 || fit.nz === 0
  const W = Math.round(fit.widthM * 10)
  const door = Math.max(12, Math.min(W - 13, Math.round(fit.doorLocalX * 10)))
  const doorH = Math.min(Math.round(fit.heightM * 10) - 5, 23)
  const recess = Math.round((fit.recessM ?? 0) * 10)
  const [x0, , z0, x1, , z1] = fit.box
  // The rotated site already has a facade. Seed one backing layer for the synthetic square site.
  const y = fit.floorYCells
  if (axis) writeCoreEdits(core, boxes(new Int32Array([x0, x1, y + 12, y + 13, z0, z1, bp.theme.trimKind]), [x0, y + 12, z0, x1, y + 13, z1]).words)
  writeCoreEdits(core, buildWalkInShellEdit(bp, fit).words)
  let glass = 0, frameIntrusions = 0, uncut = 0, leaf = 0, sill = 0, doorBlocks = 0
  for (let z = z0; z < z1; z++) {
    for (let x = x0; x < x1; x++) {
      const dx = axis ? x - Math.round(fit.doorX * 10) : x + 0.5 - fit.doorX * 10
      const dz = axis ? z - Math.round(fit.doorZ * 10) : z + 0.5 - fit.doorZ * 10
      const across = dx * -fit.nz + dz * fit.nx
      const depth = dx * -fit.nx + dz * -fit.nz
      const lx = axis ? door + across : Math.floor(fit.doorLocalX * 10 + across)
      const lz = Math.floor(depth)
      const inWindow = [[4, door - 11], [door + 12, W - 4]].some(([lo, hi]) => hi - lo >= 4 && lx >= lo && lx < hi)
      if (inWindow && lz >= -12 - recess && lz <= 0) {
        for (const ly of [9, 12, 16, doorH]) {
          const cell = core.world_kind(x, y + ly, z)
          if (lz === 0 && (cell & 15) === 11) glass++
          else if (lz === 0) frameIntrusions++
          else if (cell !== 0) uncut++
        }
      }
      if (lx === door + 10 && lz >= 2 && lz < 9 && (core.world_kind(x, y + 15, z) & 15) === 11) leaf++
      if (Math.abs(lx - door) <= 4 && lz >= -2 - recess && lz <= 1) {
        if (core.world_kind(x, y, z) === bp.theme.trimKind) sill++
        for (const ly of [3, 12, 18]) if (core.world_solid(x, y + ly, z)) doorBlocks++
      }
    }
  }
  assert.ok(glass > 30, name + ': both sides have substantial display glazing')
  assert.equal(frameIntrusions + uncut, 0, name + ': no sash or backing in front of or within the display glazing')
  assert.ok(leaf >= 4, name + ': glazed door leaf is mounted along the jamb')
  assert.ok(sill >= 24, name + ': threshold extends through the entrance')
  assert.equal(doorBlocks, 0, name + ': door and threshold leave the central approach walkable')
}

// Exercise the actual reported rotated shop and an axis-aligned, recessed storefront.
const grocer = stores.find(s => Math.hypot(s.x - 52548.1, s.z - 66294.1) < 0.15 && s.category === 'supermarket')
assert.ok(grocer, 'Neighborhood Grocer is present')
const key = tileOf(grocer.x) + '_' + tileOf(grocer.z)
const { core: grocerCore, neighbors: grocerNeighbors } = loadNeighborhood(key, styleC)
const fit = fitWalkInFootprint(grocer, grocerCore, grocerNeighbors)
assert.ok(fit && fit.nx !== 0 && fit.nz !== 0, 'Neighborhood Grocer uses the angled writer')
const bp = synthesizeInteriorBlueprint(grocer)
checkFrontage(grocerCore, bp, fit, 'Neighborhood Grocer')
const square = new WebAssembly.Instance(module, {}).exports
checkFrontage(square, bp, {
  doorX: 120, doorZ: 100, nx: 0, nz: 1, floorYCells: 450,
  widthM: 8, depthM: 4, heightM: 3.2, doorLocalX: 4, recessM: 1.2,
  box: [1159, 446, 958, 1242, 483, 1026],
}, 'axis-aligned recessed storefront')
console.log('2 storefront frontages: single glazing, open glazed door leaf, flush sill and clear approach')

for (const style of [false, true]) {
  const { core } = loadNeighborhood('210_265', style)
  for (const x of [525_600, 525_605, 525_610]) {
    for (const y of [240, 250, 270, 290]) {
      const cell = core.world_kind(x, y, 662_955)
      assert.equal(cell & 15, 9, 'Vallejo upper setback is still plaster; ' + releaseNote)
      assert.equal(cell >> 8, 5, 'Vallejo upper setback no longer inherits the green podium wall (WRL1 rules pack); ' + releaseNote)
    }
  }
  const podium = core.world_kind(525_605, 212, 662_940)
  assert.ok((podium >> 8) >= 106 && (podium >> 8) <= 115, 'the lower wing retains its siding')
  assert.equal(core.world_solid(525_605, 250, 662_940), 0, 'the low roof stays below the upper setback')
}
console.log('2 Vallejo palette modes: neutral upper setback and intact low podium')

// The renderer uploads positions in a local frame. Compare them with
// surveyed landmarks in double precision and inspect the actual vertex axes.
function shopJoinery(...args) {
  const { data, originX, originZ } = localJoinery(...args)
  const panels = Float64Array.from(data)
  for (let i = 0; i < panels.length; i += 20) {
    panels[i] += originX
    panels[i+2] += originZ
    const [nx,ny,nz] = panels.subarray(i+12,i+15)
    for (const k of [i+4, i+8]) {
      assert.ok(Math.abs(nx*panels[k] + ny*panels[k+1] + nz*panels[k+2]) < 0.0001, 'normal is not perpendicular to the panel')
    }
    assert.ok(Math.abs(Math.hypot(nx,ny,nz)-1) < 1e-5)
    if (panels[i+3] === -16) {
      assert.ok(Math.abs(panels[i+16]-2*Math.hypot(panels[i+4],panels[i+6])) < 1e-4)
      assert.ok(Math.abs(panels[i+18]-2*panels[i+9]) < 1e-4)
    }
  }
  return panels
}

// Probe the daytime road sightline, not just the cells inside the fit.
// The old recessed shelves passed the latter while hidden behind a wall.
if (styleC) {
  const { core } = loadNeighborhood('207_264', true)
  const x = 519478, z = 662073
  const stores = payload.shops.filter(s => Math.hypot(s.x - x/10, s.z - z/10) < 105)
    .map(s => rawShopToMeta(s, payload))
  const grocer = stores.find(p => p.category === 'grocery' && Math.hypot(p.x - 51963.3, p.z - 66195.6) < 3)
  const ptr = core.bay_street_faces_local(x, z)
  const runs = new Float32Array(core.memory.buffer, ptr, core.bay_street_face_count() * RUN_FLOATS).slice()
  let run
  for (let i = 0; i < runs.length; i += RUN_FLOATS) {
    if (runs[i+RUN.form] !== 0) continue
    if (Math.hypot(x + runs[i] - grocer.x*10, z + runs[i+2] - grocer.z*10) < 20) run = runs.slice(i, i+RUN_FLOATS)
  }
  assert.ok(run)
  let sequence = 0, blueprints = 0
  const manager = createWalkInManager({
    shopWindows: true, land: core, hud: { panel: () => ({}), notice() {} },
    pieces: { add: () => ({ destroy() {} }) }, shellRetained: () => true,
    blueprintFor(place, q) { blueprints++; return synthesizeInteriorBlueprint(place, q) },
    lay(e) { writeWorldEdit(core, { ...e, walkInShell: true }); return ++sequence },
  })
  for (let i = 0; i < 120; i++) manager.frame(1/60, {
    x: x/10, y: 27.4, z: z/10, yaw: 80 * Math.PI / 180, onFoot: false, driving: false,
  }, stores)
  const [dx, grade, dz, width, nx, nz] = run
  assert.equal(blueprints, 0, 'road view requested a room')
  const room = manager.placementFor(grocer.id)
  const raw = payload.shops.find(s => storefrontId(s) === grocer.id)
  const shifted = fittedStorefront(raw, room)
  assert.ok(Math.hypot(shifted.x*10 - x - dx, shifted.z*10 - z - dz) < 1, 'sign misses the fitted span')
  const visible = new Map()
  for (let u = -width/2; u < width/2; u += 0.5) {
    let pane = false
    for (let depth = -16; depth < 10; depth += 0.25) {
      const scale = 1 + depth / -(nx*dx + nz*dz)
      const at = [Math.floor(x + (dx - nz*u) * scale), grade+16, Math.floor(z + (dz + nx*u) * scale)]
      const kind = core.world_kind(...at)
      if (!kind) continue
      if (kind === DISPLAY_PANE) { pane = at; continue }
      if (pane && depth > 1 && depth < 9 && (kind & 15) === 11) visible.set(Math.floor(u), { at, kind, pane })
      break
    }
  }
  assert.ok(visible.size >= 2, 'no shelf labels visible through real street glass')
  const lights = () => {
    const lamps = []
    manager.lights({ addSpot: (...light) => lamps.push(light), addPoint() {} })
    return lamps.filter(([a, , c]) => Math.hypot(a - x - dx, c - z - dz) < width/2)
  }
  const lamps = lights()
  assert.ok(lamps.some(([, b, , ax, dy, az, r, g, blue]) =>
    b > grade+19 && dy < 0 && ax*nx + az*nz < 0 && r > g && g > blue), 'no warm light at the shelf')
  const cut = ([x, y, z]) => writeCoreEdits(core,
    boxes(Int32Array.of(x,x+1,y,y+1,z,z+1,0), [x,y,z,x+1,y+1,z+1]).words)
  const { pane } = visible.values().next().value
  cut(pane)
  assert.deepEqual(lights(), lamps, 'the chip turned off a surviving light')
  manager.ensureShop(grocer)
  assert.ok(manager.isWalkInReady(grocer.id))
  assert.equal(core.world_kind(...pane), 0, 'opening the room replaced the chipped pane')
  for (const { at, kind } of visible.values()) assert.equal(core.world_kind(...at), kind, 'stock changed on approach')
  assert.deepEqual(lights(), lamps, 'the room moved a display light')
  crossThreshold(core, room, grocer)
  const [a, b, c] = lamps[0]
  cut([a + nx * 1.1, b + 2, c + nz * 1.1].map(Math.floor))
  assert.equal(lights().length, lamps.length - 1, 'a broken header left its light on')
  console.log('Columbus road: physical stock visible behind lit glass')
}

// A retail pin in a shared wall landed over a front door on the
// Union training panel. Check the written cells and the actual trim.
if (styleC) {
  const { core } = loadNeighborhood('208_264', true)
  const stores = payload.shops.filter(s => Math.hypot(s.x - 52164.5, s.z - 66135.9) < 90)
    .map(s => rawShopToMeta(s, payload))
  const florist = stores.find(s => s.category === 'florist' && Math.hypot(s.x - 52176.6, s.z - 66124.7) < 6)
  assert.ok(florist)
  const [ax, az] = [521778, 661245], length = Math.hypot(66, 11)
  const u = (x, z) => ((x - ax) * -66 + (z - az) * 11) / length
  const v = (x, z) => ((x - ax) * 11 + (z - az) * 66) / length
  const portal = doors => {
    const panels = shopJoinery(core, 521645, 661359, [], doors), found = []
    for (let i = 0; i < panels.length; i += 20) {
      const a = u(panels[i], panels[i+2]), b = v(panels[i], panels[i+2])
      if (panels[i+3] === -17 && a >= 0 && a < 35 && Math.abs(b) < 4) found.push(...panels.slice(i, i+20))
    }
    return found
  }
  const entrance = portal([])
  assert.equal(entrance.length, 20)
  const edits = []
  const manager = createWalkInManager({
    shopWindows: true, land: core, hud: { panel: () => ({}), notice() {} },
    blueprintFor: () => assert.fail('the drive requested a room'), shellRetained: () => true,
    lay(e) { writeWorldEdit(core, { ...e, walkInShell: true }); return edits.push(e) },
  })
  for (let i = 0; i < 140; i++) manager.frame(1/60, {
    x: 52164.5, y: 36.6, z: 66135.9, yaw: 34 * Math.PI / 180, onFoot: false, driving: true,
  }, stores)
  const fit = manager.placementFor(florist.id)
  assert.ok(fit && manager.shopStats().active.some(s => s.id === florist.id && s.tier === 'bay'))
  const raw = payload.shops.find(s => storefrontId(s) === florist.id)
  const shifted = fittedStorefront(raw, fit)
  const sign = fasciaSpec(shifted, {}, plainWall(shifted))
  const signCenter = u(sign.at[0], sign.at[2]), signHalf = Math.hypot(sign.hu[0], sign.hu[2])
  assert.ok(signCenter - signHalf >= 35 && signCenter + signHalf <= length, 'sign over the home door')
  assert.equal(fittedStorefront(raw), raw, 'ordinary storefronts keep their directory position')
  let reserved = 0, stock = 0, trench = 0
  for (const { words: w } of edits) {
    assert.equal(w[0], 1)
    for (let i = 2; i < w.length; i += 5) {
      const z = w[i+3] + 0.5
      for (let x = w[i] + 0.5; x < w[i+1]; x++) {
        const along = u(x, z), out = v(x, z)
        if (Math.abs(out) > 15 || along < 0 || along > length) continue
        if (w[i+4] === 0 && out > 2 && along >= 35 && w[i+2] <= fit.floorYCells + 6) {
          const ground = core.ground_at(Math.floor(x), Math.floor(z))
          const kerb = core.feet_at(Math.floor(x), Math.floor(z)) - 1
          if (kerb <= ground + 5 && w[i+2] <= kerb) trench++
        }
        if (along < 35) reserved++
        else if (out < -2 && out >= -9 && w[i+2] >= fit.floorYCells + 8 && w[i+2] <= fit.floorYCells + 20 &&
          Math.abs(along - u(fit.doorX * 10, fit.doorZ * 10)) < fit.widthM * 4) {
          // Coloured bottle glass or foliage in the stock band. A bare
          // wooden rack, plaster return or projecting sash cannot pass.
          const kind = w[i+4], mat = kind & 15
          if (mat === 13 || (mat === 11 && kind !== DISPLAY_PANE && (kind >> 8) >= 16)) stock++
        }
      }
    }
  }
  assert.equal(reserved, 0, 'the display edits the reserved home entrance')
  assert.equal(trench, 0, 'the window cuts a trench in the sidewalk')
  assert.ok(stock > 0, 'no physical stock beside the entrance')
  assert.deepEqual(portal([fit]), entrance, 'lost the residential entry panels')
  console.log('Union mixed frontage: entrance untouched, stock inside the display span')
}

if (styleC) {
  const memory = new WebAssembly.Memory({initial: 1})
  const example = new Float32Array(memory.buffer, 0, RUN_FLOATS)
  example.set([10.02,120,4,12,0,1,5,24,0,11,18,0])
  const source = { memory, bay_street_faces_local: () => 0, bay_street_face_count: () => 1 }
  const sash = localJoinery(source, 664000.03, 500000, [], [])
  const relative = x => sash.data[0] - Math.fround(x - sash.originX)
  assert.ok(Math.abs(relative(664000.03)-9.99)<1e-5 && Math.abs(relative(664000.04)-9.98)<1e-5)
  const panels = shopJoinery(source, 664000.03, 500000, [], [])
  const heights = []
  for (let i=0;i<panels.length;i+=20) if (panels[i+3] === -16) heights.push(Math.round(100*panels[i+18]))
  assert.deepEqual(heights, [456,1080], 'apron shader needs both physical heights')
  for (const form of [10, 11]) {
    example[RUN.form] = form
    const at = distance => {
      example[RUN.z] = distance
      const { data } = localJoinery(source, 0, 0, [], [])
      const materials = Array.from(data.filter((_, i) => i % 20 === 3))
      assert.equal(materials.filter(m => m === -21).length, 2, 'each sash requires both casing returns')
      return materials
    }
    assert.deepEqual(at(360), at(340), 'sash returns disappear at 35 m')
  }

  // A located door already divides the voxel glazing. A second, seed-based
  // door at the end of the display would cover the real one.
  const materialsFor = (flags, bladeHit = 0) => {
    example.set([0,100,0,60,0,1,4,1,flags,0,39,4])
    const data = shopJoinery({ ...source, world_kind: () => 9, bay_street_blade_edited: () => bladeHit }, 0, 0, [], [])
    return Array.from(data.filter((_, i) => i % 20 === 3))
  }
  const ordinary = materialsFor(0)
  assert.ok(ordinary.includes(-1) && ordinary.includes(-2) && ordinary.includes(-9))
  assert.deepEqual(materialsFor(4), ordinary.filter(m => m !== -1))
  assert.deepEqual(materialsFor(4 | 1), [])
  for (const hit of [0, 1]) {
    const panels = materialsFor(4 | 2, hit)
    assert.equal(panels.includes(-9), hit === 0)
    assert.ok(!panels.includes(-1))
  }

  // A second sign blocks a proposed move down to the nearer fascia.
  // Leave the ornament in place and allow a later band to use the name.
  const two = new Float32Array(memory.buffer, 0, 2 * RUN_FLOATS)
  two.set([0,100,0,60,0,1,4,1,0,0,39,0, 1,121,0,60,0,1,5,1,0,0,39,0])
  const sign = { id: 'deli', title: 'Deli', kind: 'fascia', at: [0,160,4], normal: [0,0,1], hu: [10,0,0], hv: [0,2,0], style: {} }
  const signs = [sign, { ...sign, id: 'other', kind: 'plaza', at: [0,135,4] }]
  const { data: fitted, fascias } = localJoinery({ ...source, world_kind: () => 9, bay_street_face_count: () => 2 }, 0, 0, signs, [])
  const bands = []
  for (let i=0;i<fitted.length;i+=20) if (fitted[i+3] === -2) bands.push(i+19)
  assert.deepEqual(bands.map(i => fitted[i]), [0,0], 'both bands keep ornaments before lettering arrives')
  assert.equal(fascias.get('deli'), bands[1], 'only the second band holds the sign reservation')
  assert.equal(signs[0].at[0], 1)

}

if (styleC) {
  // The actual angled deli was a row of disconnected windows and a strip of
  // floating trim. It must have a single pitched cover over the whole shop.
  const { core, neighbors } = loadNeighborhood('208_265', true)
  const deli = stores.find(s => s.name === 'Molinari Delicatessen')
  assert.ok(deli)
  const x = Math.round(deli.x * 10), z = Math.round(deli.z * 10)
  const ptr = core.bay_street_faces_local(x, z)
  const runs = Float64Array.from(new Float32Array(core.memory.buffer, ptr, core.bay_street_face_count() * RUN_FLOATS))
  const fronts = []
  for (let i = 0; i < runs.length; i += RUN_FLOATS) {
    runs[i] += x
    runs[i + RUN.z] += z
    if (runs[i + RUN.form] === 0 && Math.hypot(runs[i] - x, runs[i + RUN.z] - z) < 18) fronts.push(runs.slice(i, i + RUN_FLOATS))
  }
  assert.equal(fronts.length, 1)
  const run = fronts[0], g = run[RUN.ground], rx = run[RUN.nz], rz = -run[RUN.nx]
  assert.ok(run[RUN.width] >= 50 && run[RUN.canopy], 'the deli has a full-width canopy')
  function nearby(doors, land = core) {
    const panels = shopJoinery(land, x, z, [], doors)
    const here = []
    for (let i = 0; i < panels.length; i += 20) {
      if (Math.hypot(panels[i] - run[0], panels[i + 2] - run[2]) < 16) here.push(panels.slice(i, i + 20))
    }
    return here
  }
  const all = shopJoinery(core, x, z, [], [])
  const jambs = []
  for (let k = 0; k < all.length; k += 20) {
    if (all[k+3] === -5 && all[k+9] > 10 && Math.hypot(all[k]-run[0], all[k+2]-run[2]) < run[RUN.width]*0.55) jambs.push(all[k+1]+all[k+9])
  }
  const closed = nearby([])
  const fascia = closed.find(q => q[3] === -3)
  assert.ok(fascia && jambs.length >= 2 && jambs.every(y => y <= fascia[1]+fascia[9]), 'shop ends protrude through the cap')
  const cover = closed.filter(q => q[3] === -6)
  assert.equal(cover.length, 1)
  assert.ok(Math.hypot(cover[0][4], cover[0][6]) * 2 >= run[RUN.width] - 2.01)
  const joined = []
  for (let i = 0; i < all.length; i += 20) {
    if (all[i+3] !== -6 || Math.hypot(all[i]-run[0], all[i+2]-run[2]) > run[RUN.width]+2) continue
    if (all[i+12]*run[RUN.nx]+all[i+14]*run[RUN.nz] > 0.99 * Math.hypot(all[i+12], all[i+14])) joined.push(all[i+17])
  }
  assert.equal(joined.length, 2)
  assert.equal(joined[0], joined[1], 'canvas changes colour mid-frontage')
  const lining = closed.find(q => q[3] === -22)
  assert.ok(lining && Math.hypot(lining[4], lining[6]) * 2 >= run[RUN.width] - 0.01,
    'a gap below the canopy exposes its ends from the sidewalk')
  assert.ok(closed.some(q => q[3] === -1))
  const room = fitWalkInFootprint(deli, core, neighbors)
  assert.ok(room)
  const fitted = fitBlueprintToWalkIn(synthesizeInteriorBlueprint(deli), room)
  assert.deepEqual(fitted.signs.map(s => s.id).sort(), ['exit-sign', 'market-banner'], 'overlapping department signs in the deli')
  assert.ok(fitted.npcs.some(n => n.role === 'worker'), 'missing deli staff')
  for (const n of fitted.npcs) {
    assert.ok(Math.abs(n.x - room.doorLocalX) - 0.28 >= 0.95 || n.z - 0.28 >= 2.05,
      n.id + ' blocks the approach behind the deli door')
  }
  const shell = buildWalkInShellEdit(fitted, room, deli)
  const before = nearby([room])
  const revision = core.bay_street_revision()
  nearby([room])
  assert.equal(core.bay_street_revision(), revision, 'a static street was invalidated')
  assert.ok(before.some(q => q[3] === -2), 'fascia missing before opening')
  const snapshot = await encodeWorldSnapshot({
    look: 'day', physics: { gravityScale: 1, restitution: 0.5, timeScale: 1 }, rules: [],
    edits: [shell, { ...shell, walkInShell: true }],
  })
  const { edits: [ordinary, edit] } = await decodeWorldSnapshot(snapshot)
  assert.ok(!ordinary.walkInShell && edit.walkInShell, 'only the opened room keeps its role after restore')
  writeWorldEdit(core, edit)
  assert.notEqual(core.bay_street_revision(), revision, 'opening a shop did not invalidate the street')
  const open = nearby([room])
  assert.ok(open.some(q => q[3] === -2), 'the fascia survives when the real shop opens')
  assert.ok(open.every(q => q[1] - Math.abs(q[9]) >= room.floorYCells + 24), 'the open door and display glass remain visible')
  assert.deepEqual(open, before, 'building the room changed its overhead trim')
  const replacement = loadNeighborhood('208_265', true).core
  const restored = moverEdit(edit, 0)
  writeCoreEdits(replacement, restored.edit, restored.after, undefined, restored.walkInShell)
  assert.deepEqual(nearby([room], replacement), open, 'replaying the room in a new core lost its trim')
  // Use a separate replay for the impact. The first cut through the glass
  // used to drop a whole upper storey, blocking the real doorway (#1443).
  const stock = across => {
    const at = walkInLocalToWorld(room, room.doorLocalX + across, 1.65, 0.45)
    return replacement.world_kind(...at.map(Math.floor))
  }
  const neighbour = stock(2.35)
  assert.equal(neighbour & 15, 11, 'adjacent bottle is glass')
  assert.ok((stock(1.85) >> 8) >= 16 && (stock(1.85) & 15) === 11, 'coloured glass behind the window')
  for (const depth of [0.05, 0.45]) {
    const at = walkInLocalToWorld(room, room.doorLocalX + 1.85, 1.65, depth)
    let neck = false
    const inspect = n => {
      if (!n) return
      for (const cut of read(new Uint32Array(replacement.memory.buffer, replacement.bodies_words(), n)).edits) {
        if (cut.displayCut && cut.box[1] >= room.floorYCells + 18 && cut.box[4] > room.floorYCells + 20) neck = true
      }
    }
    inspect(replacement.bodies_blast(...at.map(Math.floor), 1, -1, 0))
    for (let tick = 0; tick < 90; tick++) inspect(replacement.bodies_advance(1 / 60))
    assert.equal(neck, depth > 0.1, 'only the bottle hit leaves a permanent cut at the neck')
    assert.equal(stock(2.35), neighbour, 'adjacent stock changed')
    assert.equal(stock(1.85) === 0, depth > 0.1, 'only a direct hit breaks the bottle')
    assert.deepEqual(nearby([room], replacement), open, 'window hit stripped the canopy')
  }
  // Each trial starts with the intact deli. A low hit also clips the timber
  // below the glass. At the top, the blast's broad-phase box reaches the trim.
  for (const [across, height, depth, material] of [
    [1.85, 1.45, 0.45, 11], [1.85, 0.75, 0.45, 10], [1.85, 0.85, 0.45, 0],
    [1.95, 0.85, 0.45, 11], [1.85, 2.15, 0.05, 11], [1.85, 2.25, 0.05, 11],
  ]) {
    const trial = loadNeighborhood('208_265', true).core
    writeCoreEdits(trial, restored.edit, restored.after, undefined, restored.walkInShell)
    const at = walkInLocalToWorld(room, room.doorLocalX + across, height, depth).map(Math.floor)
    assert.equal(trial.world_kind(...at) & 15, material, 'unexpected material at ' + height + ' m')
    const inspect = n => {
      if (!n) return
      for (const cut of read(new Uint32Array(trial.memory.buffer, trial.bodies_words(), n)).edits) {
        assert.ok(cut.box[4] <= room.floorYCells + 24, 'upper storey fell after hit at ' + height + ' m')
      }
    }
    inspect(trial.bodies_blast(...at, 1, -1, 0))
    for (let tick = 0; tick < 90; tick++) inspect(trial.bodies_advance(1 / 60))
    assert.deepEqual(nearby([room], trial), open, 'lost trim after hit at ' + height + ' m')
  }
  crossThreshold(replacement, room, deli)
  const px = Math.floor(run[0] + rx * 8), pz = Math.floor(run[2] + rz * 8)
  const chip = [px, px + 1, g + 16, g + 17, pz, pz + 1, 0]
  writeCoreEdits(core, boxes(Int32Array.from(chip), [px, g + 16, pz, px + 1, g + 17, pz + 1]).words)
  assert.deepEqual(nearby([room]), open, 'a chip in a walk-in window removed the canopy')
  const hole = [px, px + 2, g + 33, g + 37, pz, pz + 2, 0]
  writeCoreEdits(core, boxes(new Int32Array(hole), [px, g + 33, pz, px + 2, g + 37, pz + 2]).words)
  assert.ok(nearby([room]).every(p => p[3] < -9), 'a walk-in fascia covers a cut in its backing')
  core.world_forget()
  // Two remote cuts share a bounding box that spans the whole deli.
  const cx = Math.floor(run[0]), cz = Math.floor(run[2])
  const distant = [cx - 120, cx + 120].flatMap(t => [t, t+1, g, g+1, cz, cz+1, 0])
  writeCoreEdits(core, boxes(Int32Array.from(distant), [cx-120,g,cz,cx+121,g+1,cz+1]).words)
  assert.deepEqual(nearby([]), closed, 'empty space between cuts stripped the deli')
  core.world_forget()
  writeCoreEdits(core, boxes(Int32Array.of(cx,cx+1,g-3,g-2,cz,cz+1,0), [cx,g-3,cz,cx+1,g-2,cz+1]).words)
  assert.ok(nearby([]).every(p => p[3] < -9), 'the downhill shop panel survived a cut below grade')
  core.world_forget()
  // A small cut between the mounting points must expose the underlying cells.
  const a = Math.floor(run[0] + rx * 8 - run[RUN.nx] * 5), b = Math.floor(run[2] + rz * 8 - run[RUN.nz] * 5)
  const cut = [a, a + 2, g + 10, g + 12, b, b + 2, 0]
  writeCoreEdits(core, boxes(new Int32Array(cut), [a, g + 10, b, a + 2, g + 12, b + 2]).words)
  assert.ok(nearby([]).every(p => p[3] < -9), 'joinery covers a hole in the display')
  console.log('Columbus deli: one canopy, real door and windows exposed, damaged panels retired')

  // At the orange hillside corner, test the ends of the rendered rails, not
  // just the source vertices. A pair of square cuts leaves a diagonal gap.
  const { core: homes } = loadNeighborhood('204_263', true)
  const street = shopJoinery(homes, 510918, 659950, [], [])
  const returns = new Map()
  for (let i = 0; i < street.length; i += 20) {
    if (street[i + 3] !== -15 || street[i + 16] < 60) continue
    for (const side of [-1, 1]) {
      const x = street[i] + side * street[i + 4], z = street[i + 2] + side * street[i + 6]
      if (Math.hypot(x - 510786, z - 659846) > 13) continue
      const level = Math.round(street[i + 1])
      if (!returns.has(level)) returns.set(level, [])
      returns.get(level).push({ x, z })
    }
  }
  for (const level of [877, 908, 939, 969]) {
    const ends = returns.get(level)
    assert.equal(ends?.length, 2, 'missing corner rail at ' + level)
    assert.ok(Math.hypot(ends[0].x - ends[1].x, ends[0].z - ends[1].z) < 0.5, 'open mitre at ' + level)
  }
  const closePanels = (data, material, px, pz, radius) => {
    const hit = []
    for (let i = 0; i < data.length; i += 20) {
      if (data[i+3] === -material && Math.hypot(data[i]-px, data[i+2]-pz) < radius) hit.push(data.slice(i,i+20))
    }
    return hit
  }
  // At the skyline-street camera the far yellow shop and the shop
  // opposite must still fit once every nearer sash gets its returns.
  core.world_forget()
  const columbus = shopJoinery(core, 521300, 663620, [], [])
  for (const [ax, az] of [[522013, 663982], [521888, 664203]]) {
    assert.equal(closePanels(columbus, 6, ax, az, 2).length, 1, 'window trim displaced a distant canopy')
  }
  // Three faces from the support to the crown, with narrower sashes
  // and unbroken painted posts between them on every storey.
  const tower = closePanels(street, 26, 510764, 659860, 16)
  assert.equal(tower.length, 3, 'missing continuous bay cheeks or centre')
  const lights = closePanels(street, 11, 510764, 659860, 16)
  assert.equal(lights.length, 9)
  const aprons = closePanels(street, 16, 510764, 659860, 16)
  assert.equal(aprons.length, lights.length, 'an upper apron extends across the sashes below')
  for (const apron of aprons) assert.ok(apron[9] < 3, 'the recessed panel exceeds the sill height')
  for (const panel of tower) {
    assert.ok(panel[1]-panel[9] <= 879 && panel[1]+panel[9] >= 963, 'paint stops between storeys')
    const sashes = lights.filter(q => q[12]*panel[12]+q[14]*panel[14] > 0.99)
    assert.equal(sashes.length, 3)
    // The old cosmetic siding was almost flush with the outer sash.
    // Leave the actual lit voxel posts exposed between opening and liner.
    for (const q of sashes) {
      const reveal = (q[0]-panel[0])*panel[12] + (q[2]-panel[2])*panel[14]
      assert.ok(reveal >= 1.5 && reveal <= 2, 'the liner occludes the painted voxel posts')
      assert.ok(Math.hypot(q[4], q[6]) + 1.4 < Math.hypot(panel[4], panel[6]), 'painted posts lost beside glass')
    }
  }
  assert.equal(closePanels(street, 13, 510764, 659860, 17).length, 3, 'crown must wrap all three bay faces')
  // The downhill basement used to punch a door through the base with
  // barely two visible cells above grade. It is too short to be a doorway.
  assert.ok(closePanels(street, 24, 510759, 659746, 40).some(q =>
    Math.abs((q[0]-510759)*q[14] - (q[2]-659746)*q[12]) < Math.hypot(q[4],q[6])),
    'a buried basement door splits the stone base')
  const portico = closePanels(street, 17, 510766, 659849, 3)
  assert.equal(portico.length, 1)
  assert.ok(portico[0][1]-portico[0][9] >= 854, 'the door sinks into the top landing')
  // The lintel rises 2.55 cells above the transom and overhangs both posts.
  const head = Math.round(portico[0][1] + portico[0][9])
  const cap = closePanels(street, 15, 510766, 659849, 10)
    .find(q => Math.abs(q[1] + q[9] - head - 2.55) < 0.01 && q[17] === portico[0][17])
  assert.ok(cap, 'missing portico cap')
  for (const end of [0, -0.99, 0.99]) {
    const x = Math.floor(cap[0] + end * cap[4]), z = Math.floor(cap[2] + end * cap[6])
    for (const y of [head + 3, head + 2]) {
      writeCoreEdits(homes, boxes(new Int32Array([x,x+1,y,y+1,z,z+1,0]), [x,y,z,x+1,y+1,z+1]).words)
      const cut = shopJoinery(homes, 510918, 659950, [], [])
      assert.equal(closePanels(cut, 17, 510766, 659849, 3).length, Number(y > head + 2), 'wrong portal cap edit bounds')
      homes.world_forget()
    }
  }
  const plinth = closePanels(street, 24, 510786, 659846, 69)
  for (const q of closePanels(street, 24, 510693, 659862, 115)) {
    const depth = (q[0]-510693.5)*q[12] + (q[2]-659861.9)*q[14]
    if (Math.abs(depth) > 4) continue
    const along = (q[0]-510693.5)*q[14] - (q[2]-659861.9)*q[12]
    assert.ok(Math.abs(along) > Math.hypot(q[4], q[6]) + 14, 'the stone base cuts across the garage')
  }
  assert.ok(plinth.length >= 2)
  const endPlinths = plinth.filter(q => Math.hypot(q[0]-510786, q[2]-659846) < Math.hypot(q[4],q[6])+2)
  assert.equal(endPlinths.length, 2, 'missing corner of the stone base')
  assert.equal(endPlinths[0][1]+endPlinths[0][9], endPlinths[1][1]+endPlinths[1][9], 'stone base must turn the corner at the same height')
  const tips = endPlinths.map(q => [-1, 1].map(sign => [q[0]+sign*q[4], q[2]+sign*q[6]])
    .sort((a, b) => Math.hypot(a[0]-510786, a[1]-659846)-Math.hypot(b[0]-510786, b[1]-659846))[0])
  assert.ok(Math.hypot(tips[0][0]-tips[1][0], tips[0][1]-tips[1][1]) < 0.5, 'wrong plinth end mitred')
  assert.equal(closePanels(street, 25, 510693, 659862, 3).length, 1)
  assert.equal(homes.world_kind(510693, 847, 659860) & 15, 10, 'garage panel needs a real timber backing')
  assert.equal(homes.world_kind(510693, 867, 659860) & 15, 9, 'missing garage lintel')
  console.log('Hillside corner: portico, plinth, garage and four mitres aligned')

  const { core: grant } = loadNeighborhood('209_266', true)
  const grantPanels = () => shopJoinery(grant, 522505, 667326, [], [])
  const intact = grantPanels()
  const art = closePanels(intact, 20, 522824, 667745, 5)
  assert.equal(art.length, 1, 'Grant party wall must carry one mural across the surveyed seams')
  assert.ok(art[0][16] > 300 && art[0][1]+art[0][9] < 521, 'bridge painting must span the wall below the coping')
  const cutCell = (a, b, c) => {
    const [x, y, z] = [a, b, c].map(Math.floor)
    writeCoreEdits(grant, boxes(new Int32Array([x,x+1,y,y+1,z,z+1,0]), [x,y,z,x+1,y+1,z+1]).words)
    const panels = grantPanels()
    grant.world_forget()
    return panels
  }
  const [mural] = art
  for (const offset of [10, 0]) {
    const after = cutCell(mural[0] + offset * mural[12], mural[1], mural[2] + offset * mural[14])
    assert.equal(closePanels(after, 20, mural[0], mural[2], 5).length, offset ? 1 : 0, 'mural edit depth')
  }
  console.log('Grant: continuous painted wall across three survey edges')
  // Cut the outer tip of an actual enamel blade and the back of its upper
  // fixing separately. The undamaged shop underneath must remain fitted.
  const blade = closePanels(intact, 9, 522505, 667326, 840)[0]
  assert.ok(blade, 'missing Grant blade')
  const fittings = data => closePanels(data, 5, blade[0], blade[2], 13)
    .filter(q => q[9] === Math.fround(0.45) && q[17] === blade[17])
  const brackets = fittings(intact)
  assert.equal(brackets.length, 2)
  const fasciaBelow = data => closePanels(data, 2, blade[0], blade[2], blade[16])
    .find(q => q[17] === blade[17])
  const band = fasciaBelow(intact)
  assert.ok(band)
  const side = Math.sign((band[0]-blade[0])*blade[12] + (band[2]-blade[2])*blade[14]) || 1
  const miss = cutCell(band[0] + 6.9*band[12] + side*0.33*blade[16]*blade[12], blade[1],
    band[2] + 6.9*band[14] + side*0.33*blade[16]*blade[14])
  assert.equal(fittings(miss).length, 2, 'an edit at the opposite pier removed the blade')
  for (const [q, end, rise] of [[blade, 0, -9.25], [blade, 0.99, 7.5], [brackets[1], -0.99, 0]]) {
    const x = Math.floor(q[0]+end*q[4]), y = Math.floor(q[1]+rise), z = Math.floor(q[2]+end*q[6])
    writeCoreEdits(grant, boxes(new Int32Array([x,x+1,y,y+1,z,z+1,0]), [x,y,z,x+1,y+1,z+1]).words)
    const cut = grantPanels()
    assert.equal(closePanels(cut, 9, blade[0], blade[2], 1).length, 0, 'a damaged blade remains visible')
    assert.equal(fittings(cut).length, 0, 'unsupported brackets remain')
    assert.deepEqual(fasciaBelow(cut), fasciaBelow(intact), 'an upper cut strips the shop fascia')
    grant.world_forget()
  }
}

// City Hall wore a parade of shops over its own stone (#2318). No landmark keeps trim from the surveyed buildings it
// replaced. The last block has none and must keep its shops, so an empty street cannot pass this.
if (styleC) {
  const heroes = json(resolve(here, 'sf/heroes.json')), boxes = loadHeroExclusions()
  const landmarks = readFileSync(join(dist, 'bay/landmarks.bin'))
  const trimAt = (x, z, reach, inside, hero, form) => {
    const core = new WebAssembly.Instance(module, {}).exports
    core.bay_begin()
    core.bay_style(1)
    const load = (method, bytes) => {
      const ptr = core.bay_room(bytes.length)
      new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes)
      assert.ok(core[method]() >= 0, method)
    }
    load('world_rules_load', rules)
    loadLandmarksInto(core, landmarks)
    if (hero) assert.equal(core.bay_hero(...hero), 1)
    const tile = v => Math.floor(v / level.size)
    for (let i = tile(x - reach); i <= tile(x + reach); i++) for (let j = tile(z - reach); j <= tile(z + reach); j++) {
      const at = level.tiles[i + '_' + j]
      if (at) load('bay_load', readFileSync(join(dirname(manifestPath), at.path)))
    }
    let count = 0
    for (let ex = -reach; ex <= reach; ex += 500) for (let ez = -reach; ez <= reach; ez += 500) {
      const ptr = core.bay_street_faces_local(x + ex, z + ez), n = core.bay_street_face_count()
      const rows = new Float32Array(core.memory.buffer, ptr, n * RUN_FLOATS)
      for (let i = 0; i < rows.length; i += RUN_FLOATS) {
        if (form !== undefined && rows[i + RUN.form] !== form) continue
        if (inside((x + ex + rows[i + RUN.x]) / 10, (z + ez + rows[i + RUN.z]) / 10)) count++
      }
    }
    return count
  }
  let clear = 0
  for (const h of heroes) {
    const own = boxes.filter(b => b.name === h.name)
    if (h.only === 'night' || !own.length) continue
    const [{ hx, hz, ax, az }] = own
    const x = Math.round(hx * 10), z = Math.round(hz * 10)
    const n = trimAt(x, z, 1000, (a, b) => insideHero(own, a, b), [h.sort, x, z, Math.round(h.foot * 10), Math.round(Math.atan2(az, ax) * 1e6)])
    assert.equal(n, 0, n + ' pieces of building trim on ' + h.name)
    clear++
  }
  assert.ok(clear >= 10, 'only ' + clear + ' landmarks checked')
  assert.ok(trimAt(521300, 663620, 500, () => true) > 100, 'Columbus Avenue lost its trim')
  console.log(clear + ' landmarks free of building trim')

  // A holiday rental on Prospect Avenue wore a shop front for its registration alone (#2319). Every outline on the list
  // loses its shops, sampled here across the city, and the listed shops of Valencia Street stay.
  const listed = noShops(), records = new DataView(listed.buffer, listed.byteOffset, listed.length)
  let bare = 0
  for (let i = 0; i < listed.length; i += 16 * 97) {
    const [x0, z0] = [records.getInt32(i, true), records.getInt32(i + 4, true)]
    const [w, d] = [records.getUint16(i + 8, true), records.getUint16(i + 10, true)]
    const x = x0 + (w >> 1), z = z0 + (d >> 1)
    // A neighbour's shop can stand inside the bounds of a turned building, so look only at its middle half.
    const own = (a, b) => Math.abs(a * 10 - x) < w / 4 && Math.abs(b * 10 - z) < d / 4
    assert.equal(trimAt(x, z, 0, own, undefined, 0), 0, `a shop front with no evidence at ${x}, ${z}`)
    bare++
  }
  assert.equal(trimAt(524110, 719740, 0, (a, b) => Math.hypot(a - 52411, b - 71974) < 8, undefined, 0), 0, 'the rental kept its shop front')
  console.log(bare + ' unproven shop fronts sampled, none drawn')
}

if (process.argv.includes('--fixtures-only')) process.exit(0)

// Nothing is drawn across a room the player can walk into (#2318). Put every trim panel in the room's own frame and
// hold it against the doorway and its display glass, from the floor to under the lintel. The room's own frame is 4 cells
// wide, and a neighbour's end return on an angled corner can lap one more.
function acrossOpening(core, fit) {
  const x = fit.doorX * 10, z = fit.doorZ * 10, { nx, nz } = fit
  const panels = shopJoinery(core, Math.round(x), Math.round(z), [], [fit]), parts = []
  const left = -fit.doorLocalX * 10, right = left + fit.widthM * 10
  for (let i = 0; i < panels.length; i += 20) {
    const [px, py, pz, material] = panels.subarray(i, i + 4)
    const reach = (a, b, c) => [i+4, i+8].reduce((sum, k) => sum + Math.abs(panels[k]*a + panels[k+1]*b + panels[k+2]*c), 0)
    const u = (pz - z) * nx - (px - x) * nz, out = (px - x) * nx + (pz - z) * nz, up = py - fit.floorYCells
    const wide = reach(-nz, 0, nx), deep = reach(nx, 0, nz), tall = reach(0, 1, 0)
    if (out - deep > 15 || out + deep < -(fit.recessM ?? 0) * 10 - 4 || up - tall > 22 || up + tall < 1.5) continue
    if (u + wide > left + 6 && u - wide < right - 6) parts.push(-material)
  }
  return parts
}

const covered = []
for (const [key, group] of tiles) {
  const { core, neighbors } = loadNeighborhood(key, styleC)
  for (const store of group) {
    const fit = fitWalkInFootprint(store, core, neighbors)
    if (!fit) { missing.push(store.id); continue }
    const shell = buildWalkInShellEdit(synthesizeInteriorBlueprint(store), fit, styleC && store.category === 'grocery' ? store : undefined)
    const parts = styleC ? acrossOpening(core, fit) : []
    if (parts.length) covered.push(store.id + ' by trim ' + [...new Set(parts)])
    writeCoreEdits(core, shell.words)
    for (const lateral of [-0.25, 0.25]) {
      for (let depth = -0.5 - (fit.recessM ?? 0); depth <= 1.6; depth += 0.25) {
        for (const height of [0.3, 0.95, 1.8]) {
          const point = walkInLocalToWorld(fit, fit.doorLocalX + lateral, height, depth).map(Math.round)
          assert.equal(core.world_solid(...point), 0, 'blocked doorway at ' + store.id + ' ' + point)
        }
      }
    }
    if (approachRegressions.has(store.name)) crossThreshold(core, fit, store)
    core.world_forget()
  }
}
assert.deepEqual(missing, [], 'storefronts without rooms')
assert.deepEqual(covered, [], 'trim drawn across a walk-in room')
assert.ok(walked >= approachRegressions.size, 'missing historic SF doorway fixtures')
console.log(walked + ' on-foot round trips')
console.log(stores.length + (styleC ? ' Style C' : '') + ' SF storefronts fitted and checked for walkable doorway clearance')
