// Real-time voxel-raytraced acoustics & AudioWorklet DSP verification (#601).
// Loads the compiled `engine/page/core.wasm`, builds real 10 cm voxel environments in live `Ground`,
// runs `createWasmAcoustics` + `applyRoomAcoustics` + `applyPathToHear` + `hearing()`, and renders
// audio directly through `engine/page/sound/dsp.ts`'s `Synth` at 44.1 kHz and 48 kHz.
//
//   node engine/test/acoustics.mjs
import { readFileSync } from 'node:fs'
import { ACOUSTIC, BUS, CEILING, SET, Synth, VehicleAcoustics } from '../page/sound/dsp.ts'
import {
  PATH_FLOATS,
  ROOM_FLOATS,
  applyPathToHear,
  applyRoomAcoustics,
  createWasmAcoustics,
} from '../page/sound/acoustics.ts'
import { EASE_S, KEPT_S, createKeptPaths } from '../page/sound/kept-paths.ts'
import { vehicleProbe } from '../page/sound/vehicle-probe.ts'
import { compile } from '../page/sound/patch.ts'
import { HIT, WORLD } from '../page/sound/kinds.ts'
import { hearing } from '../page/sound/world.ts'
import * as ears from './ears.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const wasmBytes = readFileSync(new URL('../page/core.wasm', import.meta.url))
const { instance } = await WebAssembly.instantiate(wasmBytes, {})
const core = instance.exports

const CONCRETE = 7
const WOOD = 10
const LEAVES = 13

/** Pushes wire-encoded edits into `core`'s live `Ground`. */
function pushEdits(words) {
  const ptr = core.edits_room(words.length)
  new Int32Array(core.memory.buffer, ptr, words.length).set(words)
  core.world_edit(-1)
}

/** Stamps an axis-aligned box `[x0..x1, y0..y1, z0..z1]` of `kind` into `core`'s live `Ground`. */
function pushBoxes(boxes) {
  const words = [5, boxes.length]
  for (const b of boxes) words.push(b[0], b[1], b[2], b[3], b[4], b[5], b[6])
  pushEdits(words)
}

/** Stamps a spherical blast (`kind = 0`) or ball into `core`'s live `Ground`. */
function pushBall(cx, cy, cz, radius, kind = 0) {
  pushEdits([0, cx, cy, cz, radius, kind])
}

/** Renders a short impulse-like hit through `dsp.ts` `Synth` with a given `RoomAcoustics` signature. */
function renderInRoom(room, { sr = 48000, secs = 1.6, roomGainOverride = null, erGainOverride = null, patch = HIT.brick } = {}) {
  const s = new Synth(sr)
  s.define(1, compile(patch))
  s.acoustics(room.raw)
  if (roomGainOverride !== null) s.set(SET.roomGain, roomGainOverride)
  if (erGainOverride !== null) s.set(ACOUSTIC.erGain, erGainOverride)
  // Settle target smoothing over 0.25 s before triggering the dry impulse so RT60/taps are at target.
  const warm = Math.round(0.25 * sr)
  const wl = new Float32Array(warm), wr = new Float32Array(warm)
  s.render(wl, wr)
  s.notes([s.frame, 1, 0, 1, 0.9, 0, 0.65, 0.65, 20000, 0.65, BUS.world, 0])
  const n = Math.round(sr * secs)
  const l = new Float32Array(n), r = new Float32Array(n)
  s.render(l, r)
  return { l, r, sr, s }
}

console.log('Wasm FFI & live Ground voxel-raytraced room signatures')
const probe = createWasmAcoustics(core, { rays: 48, maxDist: 320 })
check(core.acoustics_room_len() === ROOM_FLOATS && core.acoustics_path_len() === PATH_FLOATS, `zero-copy FFI sizes match (${core.acoustics_room_len()} room floats, ${core.acoustics_path_len()} path floats)`)

// Choose a quiet street coordinate and work well above the tallest city towers so surrounding geometry never interferes.
core.world_forget()
const bx = 60, bz = 1820
const skyY = core.ground_at(bx, bz) + 2000

const openRoom = structuredClone(probe.probeRoom([bx + 0.5, skyY + 0.5, bz + 0.5], 0, { rays: 64 }))
check(openRoom.enclosure < 0.05 && openRoom.rt60 <= 0.25 && openRoom.erGain < 0.05, `open sky is dry and open (enclosure=${openRoom.enclosure.toFixed(2)}, rt60=${openRoom.rt60.toFixed(2)}s, er=${openRoom.erGain.toFixed(2)})`)

// Build a 6 m wide x 5 m tall x 36 m long concrete tunnel centered at (bx, skyY, bz).
pushBoxes([
  [bx - 34, bx - 30, skyY - 16, skyY + 38, bz - 180, bz + 180, CONCRETE],
  [bx + 30, bx + 34, skyY - 16, skyY + 38, bz - 180, bz + 180, CONCRETE],
  [bx - 34, bx + 34, skyY - 16, skyY - 12, bz - 180, bz + 180, CONCRETE],
  [bx - 34, bx + 34, skyY + 34, skyY + 38, bz - 180, bz + 180, CONCRETE],
])
const tunnelRoom = structuredClone(probe.probeRoom([bx + 0.5, skyY + 0.5, bz + 0.5], 0, { rays: 64 }))
check(
  tunnelRoom.enclosure > 0.70 && tunnelRoom.slapEcho > 0.45 && tunnelRoom.rt60 > openRoom.rt60 * 4 && tunnelRoom.hfDamping < 0.25,
  `concrete tunnel has slap-echo, brightness & long RT60 (enc=${tunnelRoom.enclosure.toFixed(2)}, slap=${tunnelRoom.slapEcho.toFixed(2)}, rt60=${tunnelRoom.rt60.toFixed(2)}s, damp=${tunnelRoom.hfDamping.toFixed(2)})`,
)
check(
  tunnelRoom.taps[0].gain > 0.35 && tunnelRoom.taps[1].gain > 0.35 && tunnelRoom.taps[0].pan < -0.3 && tunnelRoom.taps[1].pan > 0.3,
  `tunnel early reflections pan L/R at wall round-trip delay (L=${(tunnelRoom.taps[0].delay * 1000).toFixed(1)}ms pan=${tunnelRoom.taps[0].pan.toFixed(2)}, R=${(tunnelRoom.taps[1].delay * 1000).toFixed(1)}ms pan=${tunnelRoom.taps[1].pan.toFixed(2)})`,
)

// Build a sealed 8 m x 4.4 m x 8 m foliage-lined room vs concrete room for material damping comparison.
core.world_forget()
const makeHollowBox = (ox, oy, oz, w, h, d, t, mat) => [
  [ox, ox + w, oy, oy + t, oz, oz + d, mat],         // floor
  [ox, ox + w, oy + h - t, oy + h, oz, oz + d, mat], // ceiling
  [ox, ox + t, oy, oy + h, oz, oz + d, mat],         // -X wall
  [ox + w - t, ox + w, oy, oy + h, oz, oz + d, mat], // +X wall
  [ox, ox + w, oy, oy + h, oz, oz + t, mat],         // -Z wall
  [ox, ox + w, oy, oy + h, oz + d - t, oz + d, mat], // +Z wall
]

pushBoxes(makeHollowBox(bx, skyY, bz, 80, 44, 80, 4, LEAVES))
const foliageRoom = structuredClone(probe.probeRoom([bx + 40.5, skyY + 16.5, bz + 40.5], 0))
core.world_forget()
pushBoxes(makeHollowBox(bx, skyY, bz, 80, 44, 80, 4, WOOD))
const woodRoom = structuredClone(probe.probeRoom([bx + 40.5, skyY + 16.5, bz + 40.5], 0))
core.world_forget()
pushBoxes(makeHollowBox(bx, skyY, bz, 80, 44, 80, 4, CONCRETE))
const concreteSealed = structuredClone(probe.probeRoom([bx + 40.5, skyY + 16.5, bz + 40.5], 0))

check(
  concreteSealed.rt60 > woodRoom.rt60 * 1.5 && woodRoom.rt60 > foliageRoom.rt60 * 1.3 && concreteSealed.hfDamping < woodRoom.hfDamping && woodRoom.hfDamping < foliageRoom.hfDamping,
  `material tables separate RT60 & HF damping (concrete ${concreteSealed.rt60.toFixed(2)}s/${concreteSealed.hfDamping.toFixed(2)}, wood ${woodRoom.rt60.toFixed(2)}s/${woodRoom.hfDamping.toFixed(2)}, foliage ${foliageRoom.rt60.toFixed(2)}s/${foliageRoom.hfDamping.toFixed(2)})`,
)

console.log('Destructible wall breach floods outside sound into room')
const listener = [bx + 40.5, skyY + 16.5, bz + 40.5]
const outsideDirect = [bx - 28.5, skyY + 16.5, bz + 40.5]
const outsideOffset = [bx - 28.5, skyY + 16.5, bz + 74.5]

const directBefore = structuredClone(probe.probePath(outsideDirect, listener, 400))
const offsetBefore = structuredClone(probe.probePath(outsideOffset, listener, 400))
check(
  directBefore.transmission < 0.45 && directBefore.cutoffHz < 3500 && offsetBefore.diffraction < 0.05,
  `sealed concrete wall muffles outside sound (direct trans=${directBefore.transmission.toFixed(2)} lp=${directBefore.cutoffHz.toFixed(0)}Hz, offset diff=${offsetBefore.diffraction.toFixed(2)})`,
)

// Blast a real charge hole (`radius = 20` -> ~1.35 m radius breach in concrete) through the -X wall in live `Ground`!
pushBall(bx + 2, skyY + 16, bz + 40, 20, 0)

const concreteBreached = structuredClone(probe.probeRoom(listener, 0))
const directAfter = structuredClone(probe.probePath(outsideDirect, listener, 400))
const offsetAfter = structuredClone(probe.probePath(outsideOffset, listener, 400))

check(
  directAfter.transmission > 0.95 && directAfter.cutoffHz > 18000,
  `blasted breach floods direct outside sound in (trans ${directBefore.transmission.toFixed(2)} -> ${directAfter.transmission.toFixed(2)}, lp ${directBefore.cutoffHz.toFixed(0)} -> ${directAfter.cutoffHz.toFixed(0)}Hz)`,
)
check(
  offsetAfter.transmission > offsetBefore.transmission + 0.25 && offsetAfter.diffraction > 0.20 && offsetAfter.cutoffHz > offsetBefore.cutoffHz * 1.8,
  `offset outside sound diffracts through carved breach (trans ${offsetBefore.transmission.toFixed(2)} -> ${offsetAfter.transmission.toFixed(2)}, diff=${offsetAfter.diffraction.toFixed(2)}, lp ${offsetBefore.cutoffHz.toFixed(0)} -> ${offsetAfter.cutoffHz.toFixed(0)}Hz)`,
)
check(
  concreteBreached.enclosure < concreteSealed.enclosure - 0.02 && concreteBreached.rt60 < concreteSealed.rt60,
  `breach opens room acoustics (enclosure ${concreteSealed.enclosure.toFixed(3)} -> ${concreteBreached.enclosure.toFixed(3)}, rt60 ${concreteSealed.rt60.toFixed(2)} -> ${concreteBreached.rt60.toFixed(2)}s)`,
)

console.log('AudioWorklet Synth (dsp.ts) early reflections, RT60 shift, HF damping & breach delta')
// 1. Early reflections isolated (roomGain = 0): tunnel slap-echo produces distinct energy in 15..120 ms
//    after a crisp 10 ms dry click dies away.
{
  const click = { how: 'struck', hard: 1, rough: 0, shape: 'bar', pitch: 1200, ring: 0.01, damp: 0.5, gain: 0.9 }
  const dry = renderInRoom(openRoom, { secs: 0.3, roomGainOverride: 0, erGainOverride: 0, patch: click })
  const slap = renderInRoom(tunnelRoom, { secs: 0.3, roomGainOverride: 0, erGainOverride: 0.9, patch: click })
  const sr = 48000
  const dryLate = ears.rms(dry.l, Math.round(0.015 * sr), Math.round(0.12 * sr))
  const slapLate = ears.rms(slap.l, Math.round(0.015 * sr), Math.round(0.12 * sr))
  check(
    slapLate > dryLate * 4.0 && slapLate > 1e-3,
    `early-reflection tap engine adds distinct slap-echo energy in 15..120 ms (open ${ears.db(dryLate).toFixed(1)} dB vs tunnel ${ears.db(slapLate).toFixed(1)} dB)`,
  )
}

// 2. RT60 and HF damping shift in real rendered audio (open sky vs concrete room vs foliage room).
{
  const sr = 48000
  const openWav = renderInRoom(openRoom, { sr, secs: 2.0, patch: HIT.brick })
  const concWav = renderInRoom(concreteSealed, { sr, secs: 2.0, patch: HIT.brick })
  const leafWav = renderInRoom(foliageRoom, { sr, secs: 2.0, patch: HIT.brick })
  const openTail = ears.rms(openWav.l, Math.round(0.25 * sr), Math.round(1.1 * sr))
  const concTail = ears.rms(concWav.l, Math.round(0.25 * sr), Math.round(1.1 * sr))
  const concCent = ears.centroid(concWav.l, sr, Math.round(0.12 * sr), 8192)
  const leafCent = ears.centroid(leafWav.l, sr, Math.round(0.12 * sr), 8192)
  check(
    concTail > openTail * 4.0,
    `concrete room tail greatly outlasts open sky in 0.25..1.1 s (open ${ears.db(openTail).toFixed(1)} dB vs concrete ${ears.db(concTail).toFixed(1)} dB, +${ears.db(concTail / (openTail || 1e-9)).toFixed(1)} dB)`,
  )
  check(
    concCent > leafCent * 1.15,
    `concrete room reverb tail is brighter than foliage-damped room (${concCent.toFixed(0)} Hz vs ${leafCent.toFixed(0)} Hz)`,
  )
}

// 3. Rendered wall-breach transmission delta through Synth (sealed concrete vs breached hole).
{
  const sr = 48000
  const base = { gain: 0.72, pan: -0.6, lp: 18500, late: 0, far: 7 }
  const hSealed = applyPathToHear(base, offsetBefore, [1, 0])
  const hBreach = applyPathToHear(base, offsetAfter, [1, 0])
  const renderHeard = (h) => {
    const s = new Synth(sr)
    s.define(1, compile(WORLD.crack))
    s.set(SET.roomGain, 0)
    const gl = h.gain * Math.sqrt(0.5 * (1 - h.pan)) * 1.25
    const gr = h.gain * Math.sqrt(0.5 * (1 + h.pan)) * 1.25
    s.notes([0, 1, 0, 1, 0.95, 0, gl, gr, h.lp, 0, BUS.world, 0])
    const l = new Float32Array(sr), r = new Float32Array(sr)
    s.render(l, r)
    return { l, r }
  }
  const wavSealed = renderHeard(hSealed)
  const wavBreach = renderHeard(hBreach)
  const rmsSealed = ears.rms(wavSealed.l, 0, 24000)
  const rmsBreach = ears.rms(wavBreach.l, 0, 24000)
  const centSealed = ears.centroid(wavSealed.l, sr, 0, 8192)
  const centBreach = ears.centroid(wavBreach.l, sr, 0, 8192)
  check(
    rmsBreach > rmsSealed * 1.6 && centBreach > centSealed * 1.15,
    `blasting a wall hole audibly floods outside sound into rendered audio (+${ears.db(rmsBreach / rmsSealed).toFixed(1)} dB louder, centroid ${centSealed.toFixed(0)} -> ${centBreach.toFixed(0)} Hz)`,
  )
}

// 4. End-to-end `hearing()` (`world.ts`) hookup check.
{
  const sets = new Map()
  let attachedProbe = null
  const fakeVoice = {
    context: { currentTime: 0 },
    out: {},
    running: true,
    told: null,
    spent: 0,
    set(w, v) { sets.set(w, v) },
    setAcoustics(p) { attachedProbe = p },
    listen() {},
    flush() {},
    hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0, far: 4 }),
    play: () => true,
    head: () => true,
    hold: () => 0,
    release() {},
    glide() {},
    place: () => 0,
    forget() {},
    hush() {},
  }
  const scene = {
    ground: () => skyY - 10,
    paving: () => 8,
    rain: () => 0,
    under: () => false,
    flames: () => new Float32Array(0),
    bodies: () => 0,
    hour: () => 12,
    making: () => false,
    kind: () => 0,
    acoustics: probe,
  }
  const h = hearing(fakeVoice, scene, { music: false })
  h.frame(listener, 0, 1 / 60)
  check(
    attachedProbe === probe && h.room !== null && sets.has(SET.roomTime) && sets.has(ACOUSTIC.roomDamp) && sets.has(ACOUSTIC.erGain),
    `hearing() wires Scene.acoustics probe and pushes room + early-reflection parameters (rt60=${sets.get(SET.roomTime)?.toFixed(2)}s, damp=${sets.get(ACOUSTIC.roomDamp)?.toFixed(2)}, er=${sets.get(ACOUSTIC.erGain)?.toFixed(2)})`,
  )
  // The probe may come after the hearing (the arrival starts the sound behind its held loader, before the pillars, #1063).
  attachedProbe = null
  sets.clear()
  let late = null
  const later = hearing(fakeVoice, { ...scene, get acoustics() { return late } }, { music: false })
  later.frame(listener, 0, 1 / 60)
  const before = attachedProbe
  late = probe
  later.frame(listener, 1, 1 / 60)
  check(before === null && attachedProbe === probe && later.room !== null && sets.has(SET.roomTime), 'a probe that comes after hearing() is given to the voice and its room is heard')
}

console.log('A look or a search made over several frames answers as one made at once (#2590)')
{
  const at = [40, 30, 40]
  let rooms = 0, ways = 0, frames = 0
  for (let k = 0; k < 24; k++) {
    const eye = [at[0] + k * 17, at[1] + (k % 5) * 6, at[2] - k * 9], from = [eye[0] + 180 - k * 11, eye[1] + 14, eye[2] + 90 + k * 7]
    const whole = Array.from(probe.probeRoom(eye, k * 0.4).raw), look = probe.lookRoom(eye, k * 0.4)
    let seen = null
    for (let i = 0; i < 64 && !seen; i++) { frames = Math.max(frames, i + 1); seen = look() }
    if (seen && whole.every((v, i) => v === seen.raw[i])) rooms++
    const one = { ...probe.probePath(from, eye) }, oneDir = [...one.apparentDir], s = probe.searchPath(from, eye)
    for (let i = 0; i < 64 && !s.done; i++) s.step()
    if (s.done && s.path.transmission === one.transmission && s.path.cutoffHz === one.cutoffHz && s.path.diffraction === one.diffraction && s.path.apparentDir.every((v, i) => v === oneDir[i])) ways++
  }
  check(rooms === 24 && ways === 24 && frames >= 4, `${rooms} of 24 rooms and ${ways} of 24 ways are the same to the bit, a room over ${frames} frames`)
}

console.log('Sounds that go on: the way to the ear is kept between askings (#2590)')
{
  // A siren drives past at 25 m/s while a hum creeps along: two seconds at 60 frames a second.
  // Four searches of five frames each come round in a third of a second; then the ear is eased there.
  const kept = createKeptPaths(), SETTLED = 1 + 2 * 24 / 60 + EASE_S * 3
  const way = (transmission) => ({ transmission, occlusion: 1 - transmission, diffraction: 0, cutoffHz: 20000 * transmission, directTransmission: transmission, apparentDir: [0, 0, -1] })
  // Each search takes five frames, as one in the core does.
  const search = (path) => { let left = 5; return { path, get done() { return left <= 0 }, step() { left--; steps++ } } }
  const hums = [0, 0, 0]
  let asked = 0, steps = 0, most = 0, behind = 0, jumpiest = 0, was = null
  for (let i = 0; i < 120; i++) {
    const t = i / 60, before = asked + steps
    kept.frame(t)
    // The siren goes behind a house after one second.
    const h = kept.path('siren', [i * 4.2, 10, 0], t, () => { asked++; return search(way(t < 1 ? 1 : 0.2)) })
    for (let k = 0; k < 3; k++) kept.path(`hum ${k}`, [i * 0.3, 10, 40 * k], t, () => { hums[k]++; asked++; return search(way(0.6)) })
    if (i > 1) most = Math.max(most, asked + steps - before)
    if (was !== null) jumpiest = Math.max(jumpiest, Math.abs(h.transmission - was))
    was = h.transmission
    if (t >= SETTLED) behind = Math.max(behind, Math.abs(h.transmission - 0.2))
  }
  check(asked <= 4 * (2 / KEPT_S) && most === 1, `four sounds that move every frame ask ${asked} times in 120 frames (480 before), at most one step of one search in a frame (${most})`)
  check(Math.min(...hums) >= 3 && Math.max(...hums) - Math.min(...hums) <= 2, `none waits for ever behind another: asked ${hums.join(', ')} times`)
  check(behind < 0.05 && jumpiest < 0.25, `going behind a house is heard within ${(SETTLED - 1).toFixed(2)} s, without a step (off by ${behind.toFixed(3)}, largest change a frame ${jumpiest.toFixed(3)})`)
  let again = 0
  kept.path('siren', [4000, 10, 0], 2, () => { again++; return search(way(1)) })
  check(again === 1, 'a sound that is suddenly somewhere else is asked about at once')
  kept.frame(9)
  check(kept.size === 0, 'sounds nobody places any more are forgotten')
}

console.log('Safety, sample-rate independence (44.1 / 48 kHz), CEILING & timing')
{
  let worst = 0, bad = 0, resets = 0
  for (const sr of [44100, 48000]) {
    const s = new Synth(sr)
    s.define(1, compile(HIT.steel))
    s.define(2, compile(WORLD.boom))
    applyRoomAcoustics((w, v) => s.set(w, v), tunnelRoom)
    for (let k = 0; k < 20; k++) {
      s.notes([k * 200, 1, 220 + k * 40, 1, 1, 0, 1, 1, 20000, 1, BUS.world, 0])
      s.notes([k * 200, 2, 0, 1, 1, 0, 1, 1, 20000, 1, BUS.world, 0])
    }
    const l = new Float32Array(sr), r = new Float32Array(sr)
    s.render(l, r)
    for (let i = 0; i < l.length; i++) {
      if (!Number.isFinite(l[i]) || !Number.isFinite(r[i])) bad++
      worst = Math.max(worst, Math.abs(l[i]), Math.abs(r[i]))
    }
    resets += s.stats.reset

    // Malformed / non-finite acoustic updates must never produce NaN or exceed CEILING.
    s.acoustics([NaN, Infinity, -Infinity, 1e9, -5, 999, NaN, NaN, -1, 1e9, 99, 1e9, -99, NaN, 0, 1e9, -99, NaN, 1e9, 99])
    const l2 = new Float32Array(sr / 2), r2 = new Float32Array(sr / 2)
    s.render(l2, r2)
    for (let i = 0; i < l2.length; i++) {
      if (!Number.isFinite(l2[i]) || !Number.isFinite(r2[i])) bad++
      worst = Math.max(worst, Math.abs(l2[i]), Math.abs(r2[i]))
    }
  }
  check(bad === 0 && resets === 0 && worst <= CEILING + 1e-6, `44.1 & 48 kHz stress + malformed inputs: zero NaNs, 0 resets, peak ${ears.db(worst).toFixed(2)} dB <= CEILING (${ears.db(CEILING).toFixed(2)} dB)`)
}

// Measure Wasm acoustic solver cost (warm median) and Synth block cost with active early reflections.
{
  for (let i = 0; i < 40; i++) {
    probe.probeRoom(listener, 0, { rays: 48 })
    probe.probePath(outsideOffset, listener, 400)
  }
  const roomMs = [], pathMs = []
  for (let i = 0; i < 200; i++) {
    let t0 = performance.now()
    probe.probeRoom(listener, 0, { rays: 48 })
    roomMs.push(performance.now() - t0)
    t0 = performance.now()
    probe.probePath(outsideOffset, listener, 400)
    pathMs.push(performance.now() - t0)
  }
  roomMs.sort((a, b) => a - b)
  pathMs.sort((a, b) => a - b)
  const rMed = roomMs[roomMs.length >> 1]
  const pMed = pathMs[pathMs.length >> 1]
  check(rMed < 2.0 && pMed < 1.0, `Wasm acoustic query speed: room(48 rays) median ${(rMed * 1000).toFixed(1)} us, breach path median ${(pMed * 1000).toFixed(1)} us`)
}

// Exercise the same five rays against edited Wasm cells and measure the
// incremental DSP over seven quanta (a conservative 60 Hz frame at 48 kHz).
{
  const source = [bx + 0.5, skyY + 300.5, bz + 0.5]
  const [x,y,z] = source.map(Math.floor)
  const probe = vehicleProbe(core.world_kind)
  const extent = (x1,x2,y1,y2,z1,z2,material) => [x+x1,x+x2,y+y1,y+y2,z+z1,z+z2,material]
  pushBoxes([extent(30,31,-10,36,-100,100,7), extent(-31,-30,-10,36,-100,100,8), extent(-31,31,35,36,-100,100,12)])
  const sig = probe(source, source, 0, 0, 1).slice()
  check(sig[1] === 1 && Math.abs(sig[2] - 59/3430) < 1e-6 && sig[4] > 0.99 && sig[8] < -0.99 && sig[9] < sig[5], 'tunnel has bilateral image sources, face-accurate delay and material damping')
  pushBoxes([extent(30,31,-10,36,-100,100,13)])
  check(probe(source, source, 0, 0, 0)[1] === 0 && probe(source, source, 0, 0, 0)[3] === 0, 'foliage replacing concrete removes the right reflection and tunnel')
  const rate = 48000, block = 128
  const tone = Float32Array.from({length: block}, (_,i) => 0.25 * Math.sin(2 * Math.PI * i / 64))
  const l = new Float32Array(block), r = l.slice(), fx = new VehicleAcoustics(rate)
  let previous = 0, jump = 0
  for (let k = 0; k < 450; k++) {
    if (k % 50 === 0) {
      sig[0] = Number(k % 100 === 0)
      sig[2] = k % 100 === 0 ? 0.013 : 0.09
      sig[3] = k % 150 === 0 ? 0 : 0.25
      fx.update(sig)
    }
    l.fill(0); r.fill(0)
    fx.mix(tone,tone,l,r,block)
    for (const sample of l) {
      jump = Math.max(jump,Math.abs(sample - previous))
      previous = sample
    }
  }
  check(jump < 0.05, `camera/window switches, lost wall and 77 ms delay jumps on a 750 Hz tone: largest sample step ${jump.toFixed(4)} FS`)

  // Analyze just the reflection by subtracting the unchanged dry carrier.
  for (const sign of [-1, 1]) {
    const moving = new VehicleAcoustics(rate), path = new Float32Array(22)
    const quantum = 800, samples = Float32Array.from({length:quantum},(_,i) => 0.2*Math.sin(2*Math.PI*i/48))
    const left = new Float32Array(quantum), right = left.slice()
    let crossings = 0, last = 0
    for (let frame = 0; frame < 100; frame++) {
      path.set([0.08 + sign*frame*0.0005, 0.3, 0, 7000], 2)
      moving.update(path)
      for (let i = 0; i < quantum; i++) samples[i] = 0.2*Math.sin(2*Math.PI*(frame*quantum+i)/48)
      left.fill(0); right.fill(0)
      moving.mix(samples,samples,left,right,quantum)
      for (let i = 0; i < quantum; i++) {
        const wet = left[i] - samples[i]
        if (frame >= 40 && wet > 0 && last <= 0) crossings++
        last = wet
      }
    }
    check(Math.abs(crossings - (1000 - 30*sign)) <= 2, `1 kHz moving image, path slope ${sign*0.03}: reflected ${crossings} Hz`)
  }

  sig.set([0.042,0.16,0.4,7200],10)
  sig[0] = sig[1] = 1
  fx.update(sig)
  const costs = [], scans = []
  for (let i = 0; i < 1200; i++) {
    const t = performance.now()
    probe(source,source,0,0,1)
    const mid = performance.now()
    for (let k = 0; k < 7; k++) {
      l.fill(0); r.fill(0); fx.mix(tone,tone,l,r,block)
    }
    if (i >= 200) { costs.push(performance.now()-mid); scans.push(mid-t) }
  }
  const p95 = a => a.sort((a,b) => a-b)[Math.floor(a.length*0.95)]
  const scan = p95(scans), audio = p95(costs)
  check(scan + audio < 0.5, `vehicle CPU p95 (1000 frames): Wasm scan ${scan.toFixed(3)} ms + 896 DSP samples ${audio.toFixed(3)} ms`)
}

// 5. #2855: sound.ts spatial one-shot cache reuses resolved diffraction across repeated nearby impacts
//    without shifting acoustic travel time (`late`) and invalidates when the listener moves > 16 cells.
{
  const { sound } = await import('../page/sound/sound.ts')
  let probePathCalls = 0
  let searchPathCalls = 0
  const spyProbe = {
    probeRoom: () => ({ ...openRoom }),
    probePath: (src, ear, maxDist) => { probePathCalls++; return probe.probePath(src, ear, maxDist) },
    searchPath: (src, ear, maxDist) => { searchPathCalls++; return probe.searchPath(src, ear, maxDist) },
  }
  const fakeParam = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} })
  const fakeNode = () => ({
    connect() {}, disconnect() {}, gain: fakeParam(), pan: fakeParam(), frequency: fakeParam(), Q: fakeParam(),
    port: { postMessage() {}, onmessage: null },
  })
  const fakeCtx = {
    state: 'running', sampleRate: 48000, currentTime: 1, destination: fakeNode(),
    addEventListener() {}, removeEventListener() {}, resume: async () => {},
    createGain: fakeNode, createBiquadFilter: fakeNode, createStereoPanner: fakeNode, createWaveShaper: fakeNode,
    createDynamicsCompressor: () => ({ ...fakeNode(), threshold: fakeParam(), knee: fakeParam(), ratio: fakeParam(), attack: fakeParam(), release: fakeParam() }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(128) }),
    createBufferSource: () => ({ ...fakeNode(), playbackRate: fakeParam(), start() {}, stop() {} }),
    audioWorklet: { addModule: async () => {} },
  }
  const prevAWN = globalThis.AudioWorkletNode
  const prevCtx = globalThis.AudioContext
  const prevAdd = globalThis.addEventListener
  const prevRem = globalThis.removeEventListener
  const prevDoc = globalThis.document
  globalThis.AudioWorkletNode = class { constructor() { return fakeNode() } }
  globalThis.AudioContext = class { constructor() { return fakeCtx } }
  globalThis.addEventListener = () => {}
  globalThis.removeEventListener = () => {}
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  try {
    const voice = await sound({ acoustics: spyProbe, ai: 'off' })
    voice.listen(listener, [1, 0], [0, -1])
    const h1 = voice.hear(outsideOffset, 12)
    const h2 = voice.hear([outsideOffset[0] + 2, outsideOffset[1], outsideOffset[2] - 1], 12)
    check(
      probePathCalls === 1 && searchPathCalls === 0 && h1.transmission === h2.transmission && Math.abs(h1.late - h2.late) < 0.01,
      `one-shot spatial cache reuses probePath within 2.4 m cell (probePath=${probePathCalls}, searchPath=${searchPathCalls})`,
    )
    // Moving the listener > 16 cells invalidates the cache and triggers a fresh probe.
    voice.listen([listener[0] + 25, listener[1], listener[2]], [1, 0], [0, -1])
    voice.hear(outsideOffset, 12)
    check(
      probePathCalls === 2,
      `listener movement > 16 cells invalidates one-shot path cache (probePath=${probePathCalls})`,
    )

    // #2855: sustained driving speed (>= 3 fast frames) routes one-shots to searchPath and caps searchPath <= 3/frame.
    const origNow = performance.now
    let fakeMs = 10_000
    performance.now = () => fakeMs
    try {
      voice.setAcoustics(spyProbe)
      probePathCalls = 0
      searchPathCalls = 0
      for (let f = 0; f < 5; f++) {
        fakeMs += 16
        voice.listen([listener[0] + f * 12, listener[1], listener[2]], 0)
      }
      for (let b = 0; b < 8; b++) {
        voice.hear([outsideOffset[0] + b * 40, outsideOffset[1], outsideOffset[2]], 20)
      }
      check(
        probePathCalls === 0 && searchPathCalls > 0 && searchPathCalls <= 3,
        `driving-speed burst uses bounded searchPath without full probePath (probePath=${probePathCalls}, searchPath=${searchPathCalls})`,
      )
    } finally {
      performance.now = origNow
    }
  } finally {
    if (prevAWN === undefined) delete globalThis.AudioWorkletNode; else globalThis.AudioWorkletNode = prevAWN
    if (prevCtx === undefined) delete globalThis.AudioContext; else globalThis.AudioContext = prevCtx
    if (prevAdd === undefined) delete globalThis.addEventListener; else globalThis.addEventListener = prevAdd
    if (prevRem === undefined) delete globalThis.removeEventListener; else globalThis.removeEventListener = prevRem
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc
  }
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('acoustics: ok')
