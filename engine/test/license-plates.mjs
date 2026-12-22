// License plates (#2326): what each car wears, that no two cars drawn together wear the same, and how the plate is made.
//
//   node engine/test/license-plates.mjs     (CPU only; the last part needs the release's car files and is skipped without them)
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { decodeSculptedGlb, decodeSculptedVlod } from '../page/sculpted-car-decode.ts'
import { SCULPTED_OPTICAL_ROLE_CODES, listSculptedCarManifests, getSculptedCarManifest, validateSculptedCarManifest } from '../page/sculpted-car-manifest.ts'
import { SCULPTED_POSE_LAYOUT } from '../page/sculpted-car-rig.ts'
import { PLATE_ATLAS_DATA } from '../page/plate-atlas-data.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'
import { PLATE_LAYOUT, PLATE_YEAR_COLOURS, VEHICLE_PBR_PLATE_WGSL } from '../page/vehicle-pbr-plate.ts'
import { PLATE_ATLAS, PLATE_ATLAS_LEVELS, plateAtlasMips, unpackPlateAtlas } from '../page/vehicle-plate-atlas.ts'
import { PLATE_HEIGHT_IN, PLATE_VERTEX_ROLE, PLATE_WIDTH_IN, appendPlateGeometry, appendPlateMaterials, plateFrame } from '../page/vehicle-plate-mesh.ts'
import { PlateRegister, plateSerial } from '../page/vehicle-plates.ts'

let passed = 0
const ok = (msg) => { passed++; console.log(`  ok   ${msg}`) }
const TODAY = new Date(2026, 11, 21)
const register = (opts = {}) => new PlateRegister({ today: () => TODAY, ...opts })
const step = (reg, frames) => { for (let i = 0; i < frames; i++) reg.beginFrame() }

// ── 1. No two cars in one frame wear the same plate ─────────────────────────
{
  // City vehicles draw from the smallest pool, so chance alone repeats a plate among this many.
  const cars = Array.from({ length: 4000 }, (_, i) => ({ key: -1 - i, plate: -1 - i, cabinSeed: 7 + i * 3 }))
  const alone = cars.map((car) => { const r = register(); r.beginFrame(); return r.wear(car, 'bus', 'exempt').serial })
  assert.ok(new Set(alone).size < alone.length, 'this many cars must collide by chance, or the check proves nothing')
  const reg = register()
  for (let frame = 0; frame < 3; frame++) {
    reg.beginFrame()
    const worn = cars.map((car) => reg.wear(car, 'bus', 'exempt').serial)
    assert.equal(new Set(worn).size, cars.length, 'every bus has its own plate')
  }
  ok(`4,000 cars in view wear 4,000 plates, where chance alone repeats ${alone.length - new Set(alone).size}`)
}
{
  // A long drive: cars come and go, fall asleep, wake, are made again on their spot, and one is sent for twice.
  const reg = register({ maxRecords: 600 })
  let seed = 1
  const roll = (n) => (seed = (seed * 48271) % 2147483647) % n
  const models = ['suv', 'pious', 'saloon', 'steiner']
  for (let frame = 0; frame < 20_000; frame++) {
    reg.beginFrame()
    if (frame % 40) continue
    const worn = new Map()
    const from = Math.floor(frame / 40) * 3
    for (let i = 0; i < 90; i++) {
      const id = from + i
      const awake = roll(3) === 0
      const car = { key: awake ? 100_000 + id : -1 - id, plate: -1 - id, cabinSeed: id % 500 }
      const { serial } = reg.wear(car, models[id % 4])
      assert.ok(!worn.has(serial), `frame ${frame}: ${serial} on two cars`)
      worn.set(serial, car.key)
    }
    for (const key of [1, 2, 3]) {
      const { serial } = reg.wear({ key, plate: 'own:suv' }, 'suv')
      assert.ok(!worn.has(serial), `frame ${frame}: ${serial} on the player's car and another`)
      worn.set(serial, key)
    }
  }
  assert.ok(reg.size <= 900, `the register forgets old cars (${reg.size} records)`)
  ok(`20,000 frames of traffic never repeat a plate in view; ${reg.size} records kept`)
}

// ── 2. A car keeps its plate ────────────────────────────────────────────────
{
  const reg = register()
  reg.beginFrame()
  const parked = { key: -8, plate: -8, cabinSeed: 41 }
  const first = reg.wear(parked, 'suv')
  assert.equal(reg.wear(parked, 'suv'), first, 'both halves of a detail cross-fade agree')
  step(reg, 500)
  assert.equal(reg.wear({ key: 9001, plate: -8, cabinSeed: 41 }, 'suv'), first, 'a car that wakes keeps its plate')
  reg.beginFrame()
  assert.equal(reg.wear(parked, 'suv'), first, 'and when it sleeps again')
  step(reg, 100)
  assert.equal(reg.wear({ key: -99, plate: -99, cabinSeed: 41 }, 'suv'), first, 'a car made again on its spot is the same car')

  // Driven off its spot: the next car parked there is another car.
  const taken = reg.wear({ key: -20, plate: -20, cabinSeed: 77 }, 'suv')
  reg.beginFrame()
  reg.wear({ key: 9002, plate: -20, cabinSeed: 77 }, 'suv')
  step(reg, 100)
  assert.notEqual(reg.wear({ key: -21, plate: -21, cabinSeed: 77 }, 'suv').serial, taken.serial)

  // Two bodies that claim one car, together: each settles on its own.
  const mine = reg.wear({ key: 1, plate: 'own:suv' }, 'suv')
  const other = reg.wear({ key: 2, plate: 'own:suv' }, 'suv')
  assert.notEqual(mine.serial, other.serial)
  for (let i = 0; i < 5; i++) {
    reg.beginFrame()
    assert.equal(reg.wear({ key: 2, plate: 'own:suv' }, 'suv'), other)
    assert.equal(reg.wear({ key: 1, plate: 'own:suv' }, 'suv'), mine)
  }
  // The body drawn first changes as cars come into view; the car already in view keeps its plate.
  {
    const r = register()
    r.beginFrame()
    const seen = r.wear({ key: 2, plate: 'own:suv' }, 'suv')
    for (let i = 0; i < 5; i++) {
      r.beginFrame()
      const came = r.wear({ key: 1, plate: 'own:suv' }, 'suv')
      assert.equal(r.wear({ key: 2, plate: 'own:suv' }, 'suv').serial, seen.serial, 'a car in view keeps its plate')
      assert.notEqual(came.serial, seen.serial)
    }
    // Body 1 is gone, and its id is now a street car's that wakes.
    const asleep = r.wear({ key: -50, plate: -50 }, 'suv')
    r.beginFrame()
    assert.equal(r.wear({ key: 1, plate: -50 }, 'suv').serial, asleep.serial, 'a waking car keeps its plate on a used id')
    // Made again with no frame between: its own plate from the second frame on.
    r.beginFrame()
    r.wear({ key: 7, plate: 'own:pious' }, 'pious')
    const own = r.wear({ key: 7, plate: 'own:pious' }, 'pious').serial
    r.beginFrame()
    r.wear({ key: 8, plate: 'own:pious' }, 'pious')
    r.beginFrame()
    assert.equal(r.wear({ key: 8, plate: 'own:pious' }, 'pious').serial, own, 'a car made again at once is the same car')
  }
  // The podium turns from car to car and back.
  {
    const r = register()
    const on = (id) => r.wear({ key: -7, plate: `podium:${id}` }, id).serial
    const suv = on('suv')
    on('saloon')
    assert.equal(on('suv'), suv)
    assert.equal(r.size, 2)
  }
  // However fast cars are made, the records are bounded.
  {
    const r = register({ maxRecords: 50 })
    for (let i = 0; i < 4000; i++) { if (i % 5 === 0) r.beginFrame(); r.wear({ key: i }, 'suv') }
    assert.ok(r.size <= 105, `${r.size} records for a cap of 50`)
  }
  step(reg, 3)
  assert.equal(reg.wear({ key: 3, plate: 'own:suv' }, 'suv'), mine, 'the car sent for again is the same car')

  const again = register()
  again.beginFrame()
  assert.equal(again.wear(parked, 'suv').serial, first.serial, 'another player sees the same plate on it')

  const out = new Float32Array(4).fill(9)
  reg.write(out, 0, { key: 5, plate: null }, 'suv')
  assert.deepEqual([...out], [0, 0, 0, 0])
  ok('a plate stays through sleep, waking, remaking and cross-fades; bare mounts stay bare')
}

// ── 3. Serials and stickers are ones California issues ──────────────────────
{
  const reg = register()
  reg.beginFrame()
  let mirrored = 0, late = 0
  const months = new Set()
  for (let i = 0; i < 20_000; i++) {
    const r = reg.wear({ key: i }, 'suv')
    const m = /^([6-9])([A-Z])([A-Z])([A-Z])\d{3}$/.exec(r.serial) ?? /^\d{3}(([A-C])([A-Z])([A-Z]))1$/.exec(r.serial)
    assert.ok(m, `${r.serial} is not a passenger serial`)
    if (/^\d{3}/.test(r.serial)) { mirrored++; assert.ok(m[1] < 'CEY', `${r.serial} is not issued yet`) }
    else assert.ok(!/[IOQ]/.test(r.serial[1] + r.serial[3]), `${r.serial} has I, O or Q in an outer letter`)
    // Registered for up to a year from today, or lately run out.
    const ahead = (r.year - TODAY.getFullYear()) * 12 + r.month - 1 - TODAY.getMonth()
    assert.ok(ahead >= -4 && ahead <= 11, `${r.month}/${r.year}`)
    if (ahead < 0) late++
    months.add(r.month)
    // The four floats read back as the shader reads them.
    const [x, y, z, w] = Float32Array.from(r.packed)
    const code = [0, 6, 12, 18].map((s) => (x >>> s) & 63).concat([0, 6, 12].map((s) => (y >>> s) & 63))
    assert.equal(code.map((c) => PLATE_ATLAS.chars[c]).join(''), r.serial)
    assert.equal((y >>> 18) & 1, 0)
    assert.deepEqual([z & 15, (z >>> 4) & 63], [r.month, r.year % 100])
    assert.ok(w >= 1 && w < 2)
  }
  assert.equal(months.size, 12)
  assert.ok(mirrored > 1200 && mirrored < 2000 && late > 500 && late < 1100, `${mirrored} mirrored, ${late} late`)
  const exempt = reg.wear({ key: -3 }, 'bus', 'exempt')
  assert.match(exempt.serial, /^1\d{6}$/)
  assert.equal((Math.fround(exempt.packed[1]) >>> 18) & 1, 1)
  // A roll that spells a refused word is thrown again.
  const words = new Set()
  let s = 5
  for (let i = 0; i < 60_000; i++) words.add(plateSerial('standard', (n) => (s = (s * 48271) % 2147483647) % n).replace(/\d/g, ''))
  for (const word of ['ASS', 'FUK', 'KKK', 'SEX', 'NGR']) assert.ok(!words.has(word), word)
  // 2024 blue, 2025 yellow, 2026 red, 2027 green, 2028 orange, then round again.
  const [r, g, b] = PLATE_YEAR_COLOURS[(27 + 1) % 5]
  assert.ok(g > r && g > b, '2027 is green')
  assert.ok(PLATE_YEAR_COLOURS[(26 + 1) % 5][0] > 0.5 && PLATE_YEAR_COLOURS[(24 + 1) % 5][2] > 0.5, '2026 is red, 2024 blue')
  ok('serials, refused words, sticker dates and colours, and the packed floats')
}

// ── 4. Who carries plates, and where ────────────────────────────────────────
const all = listSculptedCarManifests().map((m) => m.id)
const plated = all.filter((id) => getSculptedCarManifest(id).plates)
{
  const bare = all.filter((id) => !plated.includes(id))
  assert.deepEqual([...plated].sort(), ['bus', 'caliber_hawk', 'caliber_hawk_patrol', 'hoshi_wrt', 'jager_t_pose', 'paymo', 'pious', 'polygon', 'saloon', 'steiner', 'suv', 'toro_furia_60', 'trolley', 'valor_duelist'])
  assert.deepEqual([...bare].sort(), ['cable-car', 'scooter', 'streetcar'], 'a new road car needs a plate mount; only rail cars and the scooter have none')
  for (const id of plated) {
    const { plates } = getSculptedCarManifest(id)
    assert.equal(plates.kind ?? 'standard', ['bus', 'trolley', 'caliber_hawk_patrol'].includes(id) ? 'exempt' : 'standard')
    // No sculpt has a place made for a front plate. One that does gets a mount and an entry here.
    assert.equal(plates.front, undefined, `${id}: a front plate needs its own place on the sculpt`)
  }
  const suv = getSculptedCarManifest('suv')
  const errors = (plates) => validateSculptedCarManifest({ ...suv, plates }).length
  assert.equal(errors(suv.plates), 0)
  assert.ok(errors({ rear: { atMeters: [2, 1, 0] } }) && errors({}) && errors({ rear: { atMeters: [-2, 1, 0], scale: 0.5 } }) && errors({ rear: { atMeters: [-2, 1, 0], panel: 'hood' } }))
  ok(`${plated.length} cars carry a rear plate and none a front one; bad mounts are refused`)
}

// ── 5. The lettering atlas ──────────────────────────────────────────────────
{
  const py = readFileSync(new URL('../factory/plates/bake.py', import.meta.url), 'utf8')
  const calc = (s) => s.split('/').map(Number).reduce((a, b) => a / b)
  const size = /^W, H, SPREAD = (\d+), (\d+), (\d+)/m.exec(py).slice(1).map(Number)
  assert.deepEqual(size, [PLATE_ATLAS.width, PLATE_ATLAS.height, PLATE_ATLAS.spread])
  for (const name of ['die', 'sans', 'word', 'site', 'exempt']) {
    const args = new RegExp(`^${name.toUpperCase()} = dict\\((.*)\\)`, 'm').exec(py)[1]
    const baked = Object.fromEntries(args.split(', ').map((kv) => kv.split('=')).map(([k, v]) => [k, calc(v)]))
    assert.deepEqual(baked, { ...PLATE_ATLAS[name] }, `${name} is drawn where it was baked`)
  }
  assert.equal(/^CHARS = '(\w+)'/m.exec(py)[1], PLATE_ATLAS.chars)

  const field = await unpackPlateAtlas(PLATE_ATLAS_DATA)
  const { width, die, sans, word, site, exempt } = PLATE_ATLAS
  const inked = (x, y, w, h) => { let n = 0; for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) n += field[j * width + i] > 127; return n / (w * h) }
  const rim = (x, y, w, h) => { let top = 0; for (let i = x; i < x + w; i++) top = Math.max(top, field[y * width + i], field[(y + h - 1) * width + i]); return top }
  const seen = new Set()
  for (let i = 0; i < 36; i++) {
    const at = [die.x + (i % die.cols) * die.w, die.y + Math.floor(i / die.cols) * die.h, die.w, die.h]
    assert.ok(inked(...at) > 0.08 && inked(...at) < 0.5 && rim(...at) < 128, `die ${PLATE_ATLAS.chars[i]}`)
    seen.add(field.filter((_, k) => { const x = k % width, y = Math.floor(k / width); return x >= at[0] && x < at[0] + at[2] && y >= at[1] && y < at[1] + at[3] }).join())
    assert.ok(inked(sans.x + i * sans.w, sans.y, sans.w, sans.h) > 0.05, `sans ${PLATE_ATLAS.chars[i]}`)
  }
  assert.equal(seen.size, 36, 'thirty-six different characters: O is not 0, I is not 1')
  for (const c of [word, site, exempt]) assert.ok(inked(c.x, c.y, c.w, c.h) > 0.05)
  const mips = plateAtlasMips(field)
  assert.deepEqual(mips.map((m) => m.length), Array.from({ length: PLATE_ATLAS_LEVELS }, (_, l) => (width >> l) * (PLATE_ATLAS.height >> l)))
  ok('the atlas is laid out as it was baked, with every character in its own cell')
}

// ── 6. The plate as geometry ────────────────────────────────────────────────
const STRIDE = 44
const read = (geo, i) => {
  const f = new Float32Array(geo, i * STRIDE, 3), n = new Int16Array(geo, i * STRIDE + 12, 8), uv = new Float32Array(geo, i * STRIDE + 28, 2), ids = new Uint8Array(geo, i * STRIDE + 40, 4)
  return { p: [...f], n: [...n].slice(0, 3).map((c) => c / 32767), t: [...n].slice(4, 7).map((c) => c / 32767), uv: [...uv], bone: ids[0], mat: ids[1], role: ids[2], part: ids[3] }
}
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const sub = (a, b) => a.map((c, i) => c - b[i])
const dot = (a, b) => a.reduce((s, c, i) => s + c * b[i], 0)
{
  const body = { partRanges: [{ partId: 0, paneId: 0, first: 0, count: 3 }, { partId: 2, paneId: 0, first: 3, count: 3 }] }
  const tier = { geo: new ArrayBuffer(3 * STRIDE), indices: Uint32Array.of(0, 1, 2, 0, 1, 2), batches: [{ first: 0, count: 6, ...body }], shadowCount: 6 }
  // No car has a front mount today; a sculpt with a place for one can ask for it.
  const spec = {
    rear: { atMeters: [-2, 0.5, 0], leanDegrees: 10, panel: 'rear_bumper' },
    front: { atMeters: [2, 0.4, 0], panel: 'front_bumper' },
  }
  for (const detail of [1, 2]) {
    const out = appendPlateGeometry(tier, spec, 7, detail)
    const batch = out.batches.at(-1)
    assert.ok(batch.plate && batch.first === 6 && batch.first + batch.count === out.indices.length)
    assert.equal(out.shadowCount, 6, 'a plate adds nothing to the shadow pass')
    assert.deepEqual([...out.indices.slice(0, 6)], [...tier.indices])
    assert.deepEqual(batch.partRanges.map((r) => r.partId), [2, 0], 'a tier with no separate front bumper keeps that plate on its body')
    for (let i = batch.first; i < out.indices.length; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => read(out.geo, out.indices[i + k]))
      assert.equal(a.role, PLATE_VERTEX_ROLE)
      assert.ok(dot(cross(sub(b.p, a.p), sub(c.p, a.p)), a.n) > 0, 'faces wind towards their normal')
      // A tangent along the normal has no direction left in the surface: the shader would light that edge with NaN.
      assert.ok(Math.abs(dot(a.n, a.t)) < 1e-3 && Math.abs(Math.hypot(...a.t) - 1) < 1e-3, 'every tangent lies in its surface')
    }
    // Read from in front of either end, u runs to the right and v runs down.
    for (const mount of [spec.rear, spec.front]) {
      const { out: way, up } = plateFrame(mount)
      const right = cross(up, way)
      const verts = Array.from({ length: (out.geo.byteLength - tier.geo.byteLength) / STRIDE }, (_, i) => read(out.geo, 3 + i))
        .filter((v) => v.mat !== 9 && Math.sign(v.p[0]) === Math.sign(mount.atMeters[0]))
      for (const v of verts) {
        const d = sub(v.p, mount.atMeters)
        assert.ok(Math.abs(dot(d, right) / 0.0254 + PLATE_WIDTH_IN / 2 - v.uv[0]) < 1e-3 && Math.abs(PLATE_HEIGHT_IN / 2 - dot(d, up) / 0.0254 - v.uv[1]) < 1e-3)
      }
    }
    assert.ok(batch.count / 3 < (detail === 2 ? 420 : 60), `${batch.count / 3} triangles for two plates`)
  }
  assert.equal(appendPlateGeometry(tier, spec, 7, 0), tier)
  const { mats, materials, first } = appendPlateMaterials(new Float32Array(64), [{}, {}])
  assert.deepEqual([first, materials.length, mats.length], [2, 5, 160])
  assert.deepEqual([2, 3, 4].map((m) => mats[m * 32 + 23]), [SCULPTED_OPTICAL_ROLE_CODES.license_plate, SCULPTED_OPTICAL_ROLE_CODES.license_plate, 0])
  assert.deepEqual([2, 3].map((m) => mats[m * 32 + 28]), [0, 1], 'only the rear plate carries stickers')
  ok('plate geometry winds, reads and folds the right way, after every index the car had')
}

// ── 7. The shader ───────────────────────────────────────────────────────────
{
  assert.ok(!/\bdiscard\b/.test(VEHICLE_PBR_PLATE_WGSL))
  assert.ok(!VEHICLE_PBR_PLATE_WGSL.includes('${') && !VEHICLE_PBR_PLATE_WGSL.includes('`') && !VEHICLE_PBR_PLATE_WGSL.includes('undefined') && !VEHICLE_PBR_PLATE_WGSL.includes('NaN'))
  // Screen derivatives come before the branch on the material.
  assert.ok(VEHICLE_PBR_PLATE_WGSL.indexOf('dpdy(in.uv)') < VEHICLE_PBR_PLATE_WGSL.indexOf('m.flags.w == PLATE_ROLE'))
  const { color, shadow } = composeSculptedCarShaders()
  for (const wgsl of [color, shadow]) assert.ok(wgsl.includes('plate: vec4f'))
  assert.ok(color.includes('vehiclePbrPlateSurface(in, m, surf, bulbs)') && color.includes(`ids.z == ${PLATE_VERTEX_ROLE}u`))
  assert.equal(SCULPTED_POSE_LAYOUT.TOTAL_WORDS, SCULPTED_POSE_LAYOUT.PLATE_OFFSET + 4)
  assert.ok(PLATE_LAYOUT.serialX * 2 + PLATE_LAYOUT.serialPitch * 7 === PLATE_WIDTH_IN, 'seven characters fill the plate evenly')
  // The holder shares the plate's draw, so the one-channel atlas is bound to it as its colour picture: it must not be read there.
  const base = /fn sculptedBase\([\s\S]*?\n}/.exec(composeSculptedCarShaders().color)[0]
  assert.match(base, new RegExp(`select\\(tex, vec4f\\(1\\.0\\), in\\.ids\\.z == ${PLATE_VERTEX_ROLE}u\\)`), 'neither the plate nor its holder takes its colour from the atlas')
  ok('the plate surface is in the composed colour shader')
}

// ── 8. Every mount against the car's own surface ────────────────────────────
{
  const pin = JSON.parse(readFileSync(new URL('../sf/pilot/current.json', import.meta.url), 'utf8'))
  const cars = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin.release, 'cars')
  const missing = plated.filter((id) => !existsSync(join(cars, `${id}.json`)))
  if (missing.length) console.log(`  skip mounts against the sculpts: no car files here (${missing.join(', ')})`)
  else {
    const NU = 40, NV = 24
    for (const id of plated) {
      const manifest = getSculptedCarManifest(id)
      const { sculpted } = JSON.parse(readFileSync(join(cars, `${id}.json`), 'utf8'))
      const bytes = (a) => new Uint8Array(readFileSync(join(cars, basename(a.url)))).buffer
      const rig = { materials: manifest.materials, rig: manifest.rig, display: manifest.display, expectedWheelbaseMeters: manifest.wheelbaseMeters }
      const hero = await decodeSculptedGlb(bytes(sculpted.hi), { ...rig, tierKind: 'hero' })
      const tiers = [['L0', hero]]
      if (sculpted.base) for (const t of (await decodeSculptedVlod(bytes(sculpted.base))).tiers) if (t.level < 3) tiers.push([`L${t.level}`, t])
      const mount = manifest.plates.rear
      const { right, up, out, scale } = plateFrame(mount)
      const margin = (mount.holderMarginMm ?? [0, 0]).map((mm) => Math.max(mm, 0) / 1000)
      const w = 0.1524 * scale, h = 0.0762 * scale, back = -((mount.holderMm ?? 12) / 1000 + 0.004)
      const reach = margin[0] + 0.012
      for (const [name, tier] of tiers) {
        // The body's nearest surface to the reader, on a grid over the plate and a little to its sides.
        const f = new Float32Array(tier.geo), near = new Float64Array(NU * NV).fill(-Infinity)
        const U = (i) => ((i + 0.5) / NU * 2 - 1) * (w + reach), V = (j) => ((j + 0.5) / NV * 2 - 1) * h * 0.97
        for (const batch of tier.batches) {
          if (batch.cabin) continue
          for (let i = batch.first; i < batch.first + batch.count; i += 3) {
            const tri = [0, 1, 2].map((k) => { const v = tier.indices[i + k] * 11; const d = [f[v] - mount.atMeters[0], f[v + 1] - mount.atMeters[1], f[v + 2] - mount.atMeters[2]]; return [dot(d, right), dot(d, up), dot(d, out)] })
            const [a, b, c] = tri
            const lo = [0, 1].map((k) => Math.min(a[k], b[k], c[k])), hi = [0, 1].map((k) => Math.max(a[k], b[k], c[k]))
            if (hi[0] < -w - reach || lo[0] > w + reach || hi[1] < -h || lo[1] > h) continue
            const area = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])
            if (Math.abs(area) < 1e-12) continue
            for (let q = 0; q < NV; q++) for (let p = 0; p < NU; p++) {
              const x = U(p), y = V(q)
              if (x < lo[0] || x > hi[0] || y < lo[1] || y > hi[1]) continue
              const s = ((x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (y - a[1])) / area
              const t = ((b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1])) / area
              if (s < 0 || t < 0 || s + t > 1) continue
              const d = a[2] + s * (b[2] - a[2]) + t * (c[2] - a[2])
              if (d > near[q * NU + p]) near[q * NU + p] = d
            }
          }
        }
        let on = 0, held = 0
        for (let q = 0; q < NV; q++) for (let p = 0; p < NU; p++) {
          const x = Math.abs(U(p)), d = near[q * NU + p]
          if (x < w) {
            on++
            assert.ok(d < 0.0005, `${id} ${name}: the body comes ${(d * 1000).toFixed(1)} mm through the plate at ${U(p).toFixed(3)}, ${V(q).toFixed(3)}`)
            if (d >= back - 0.002) held++
          } else if (margin[0] > 0 && x > w + margin[0]) {
            assert.ok(d < back + 0.002, `${id} ${name}: something of the sculpt's own shows ${((d - back) * 1000).toFixed(1)} mm past the edge of the plate's holder`)
          }
        }
        assert.ok(held / on > 0.9, `${id} ${name}: only ${(100 * held / on).toFixed(0)}% of the plate has the body within reach of its holder`)
      }
    }
    ok(`${plated.length} plates stand on their cars, neither sunk in nor floating, beside the car and in traffic`)
  }
}

console.log(`${passed} license plate checks passed`)
