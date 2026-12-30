// The racing mix, heard without ears: the priority ducking matrix of `page/sound/mixer.ts` driving the
// real synthesiser (`page/sound/dsp.ts`) through a fixed ten-second race, with each tier's rendered sound measured.
//
//   node engine/ears/race-mix.ts [--out dir]       (--out keeps race-mix.json and the mix as a WAV)
//
// The ten seconds: cruise in the open (0 to 2 s), fast (2 s), a tunnel's mouth (2.5 s) with its reverb, a near miss (3.5 s),
// the Zone's slow motion (4.2 to 6 s), a pursuit breaker smashed (5 s: a crash on the player's tier, a boom and bricks on
// the world's), then out of the Zone, out of the tunnel (7 s), slowing (7.5 s) and the radio coming back.
//
// What is asserted is read from the rendered audio, never from the mixer's own numbers: the synthesiser's four tiers are
// copied out after ducking and before the room (`Synth.stems`), and each is compared with the same race rendered with
// the matrix switched off. The room, the beds and every note are the same in both, so what differs is the matrix alone.
//   1. the player's tier is the same sample for sample (it is never ducked)
//   2. the radio, the city and the world are ducked as deep as the matrix says, in the order the tiers say
//   3. attack and release of each flag, measured from a steady tone on each tier, are inside bounds
//   4. the low-pass takes the top off a lower tier and leaves its body, and does not touch the player's
//   5. a crash in a tunnel keeps the room's reverb tail and early reflections whether the matrix is on or off
//   6. no clipping: the loudest sample stays under the ceiling, nothing was dropped, nothing reset, no sample is not a number
//   7. the same race rendered twice is the same samples; with the matrix neutral the output is the old output
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BUS, CEILING, DUCK, SET, Synth, TIER } from '../page/sound/dsp.ts'
import { FLAGS, MATRIX, fast, mixer, OPEN_HZ, tunnel, type RacingFlag } from '../page/sound/mixer.ts'
import { hearing, type Scene } from '../page/sound/world.ts'
import { applyRoomAcoustics, openAirRoom, type AcousticProbe, type RoomAcoustics } from '../page/sound/acoustics.ts'
import { compile, type Patch } from '../page/sound/patch.ts'
import { BREAK, WORLD } from '../page/sound/kinds.ts'
import * as ears from '../test/ears.mjs'
import { arg } from '../test/kit.mjs'
import { stage, type Setting } from './bench.ts'
import type { Sound } from '../page/sound/sound.ts'

const SR = 48000, FPS = 60, SECONDS = 10
/** Something that happens in a race: a flag set, or one pulsed (for `seconds`, or as long as the matrix holds it). */
type Cue = readonly [t: number, how: 'set', flag: RacingFlag, on: boolean] | readonly [t: number, how: 'pulse', flag: RacingFlag, seconds?: number]
/** What the mixer decided at a frame: each tier's gain and cutoff, and how far in each flag is. */
interface Decided { t: number; gain: number[]; cutoff: number[]; level: number[] }
interface RaceHow { on: boolean; matrix?: typeof MATRIX; script?: readonly Cue[]; seconds?: number; withStems?: boolean }
interface Race { l: Float32Array<ArrayBuffer>; r: Float32Array<ArrayBuffer>; stats: Synth['stats']; stems: Synth['stems']; log: Decided[]; mono: Float32Array<ArrayBuffer> }

const TIERS = ['player', 'world', 'radio', 'ambience']
const failures: string[] = []
const check = (ok: boolean, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const fix = (v: number, n = 1) => (Number.isFinite(v) ? v.toFixed(n) : String(v))

/** A tunnel as `acoustics.rs` measures a concrete one (the checks in test/acoustics.mjs give the ranges): closed, long, bright, slapping. */
const tunnelRoom = () => {
  const room = openAirRoom()
  Object.assign(room, { enclosure: 0.86, meanFreePath: 4.2, rt60: 2.4, hfDamping: 0.2, wetGain: 0.46, erGain: 0.62, slapEcho: 0.7 })
  room.taps = [{ delay: 0.0176, gain: 0.62, pan: -0.82 }, { delay: 0.0176, gain: 0.62, pan: 0.82 }, { delay: 0.052, gain: 0.34, pan: -0.3 }, { delay: 0.087, gain: 0.26, pan: 0.3 }]
  return room
}

/** What the race does, as [seconds, 'set' | 'pulse', flag, on]. */
const RACE: readonly Cue[] = [
  [2.0, 'set', 'highSpeed', true],
  [2.5, 'set', 'inTunnel', true],
  [3.5, 'pulse', 'nearMiss'],
  [4.2, 'set', 'zoneSlowMo', true],
  [5.0, 'pulse', 'pursuitBreakerSmash'],
  [6.0, 'set', 'zoneSlowMo', false],
  [7.0, 'set', 'inTunnel', false],
  [7.5, 'set', 'highSpeed', false],
]

/** The mixer run over a script at the page's frame rate, giving the six `DUCK` numbers the page hands the synthesiser (only when they move, as `sound.ts` does) and a log of what the mixer decided. */
function ducks(script: readonly Cue[], seconds: number, matrix = MATRIX) {
  const mx = mixer(matrix), sets: Setting[] = [], log: Decided[] = [], seen = new Float64Array(6).fill(-1), at = [...script].sort((a, b) => a[0] - b[0])
  const targets = [DUCK.world, DUCK.radio, DUCK.ambience, DUCK.worldLp, DUCK.radioLp, DUCK.ambienceLp]
  let next = 0
  for (let f = 0; f < seconds * FPS; f++) {
    const t = f / FPS
    while (next < at.length && at[next][0] <= t + 1e-9) { const [, how, flag, on] = at[next++]; if (how === 'pulse') mx.pulse(flag, on); else mx.set(flag, on) }
    mx.step(1 / FPS)
    const v = [mx.gain[1], mx.gain[2], mx.gain[3], mx.cutoff[1], mx.cutoff[2], mx.cutoff[3]]
    for (let k = 0; k < 6; k++) if (v[k] !== seen[k]) { seen[k] = v[k]; sets.push([t, targets[k], v[k]]) }
    log.push({ t, gain: [...mx.gain], cutoff: [...mx.cutoff], level: [...mx.level] })
  }
  return { sets, log, mx }
}

/** `x` in windows of `size` samples every `hop`: the level of each in dB. */
const levels = (x: Float32Array<ArrayBufferLike>, size: number, hop = size) => { const out: number[] = []; for (let i = 0; i + size <= x.length; i += hop) out.push(ears.db(ears.rms(x, i, i + size))); return out }
const median3 = (a: number[]) => a.map((_, i) => [a[Math.max(0, i - 1)], a[i], a[Math.min(a.length - 1, i + 1)]].sort((p, q) => p - q)[1])
/** Short-term loudness of a mono stem, per `win` seconds. */
const lufsCurve = (x: Float32Array<ArrayBufferLike>, win = 0.5) => { const n = Math.round(win * SR), out: number[] = []; for (let i = 0; i + n <= x.length; i += n) out.push(ears.lufs(x.subarray(i, i + n), x.subarray(i, i + n), SR)); return out }
const peakDb = (x: Float32Array<ArrayBufferLike>, from: number, to: number) => { let m = 0; for (let i = from; i < to; i++) { const a = Math.abs(x[i]); if (a > m) m = a } return ears.db(m) }

/** The race: music and city for 10 seconds, with what happens in it. `on` is whether the racing mix is told what the race is doing. */
function race(how: RaceHow & { withStems?: true }): Race & { stems: Float32Array[] }
function race(how: RaceHow): Race
function race({ on, matrix = MATRIX, script = RACE, seconds = SECONDS, withStems = true }: RaceHow): Race {
  const st = stage(7), synth = st.synth
  if (withStems) synth.stems = [0, 1, 2, 3].map(() => new Float32Array(SR * seconds))
  const sets: Setting[] = []
  const at = (t: number, which: number, v: number) => sets.push([t, which, v])
  // The beds: a car at speed on a wet road, with the city behind it. Eased in over the first second.
  for (const [w, v] of [[SET.engineRpm, 0.55], [SET.engineLoad, 0.5], [SET.engineTone, 0.5], [SET.roadRoll, 0.5], [SET.roadRough, 0.3], [SET.tireSlip, 0.1], [SET.rain, 0.4], [SET.wind, 0.32], [SET.surf, 0.25], [SET.fire, 0.15], [SET.master, 1], [SET.world, 1], [SET.music, 1]]) at(0, w, v)
  const open = openAirRoom(), tunnel = tunnelRoom()
  applyRoomAcoustics((w, v) => at(0, w, v), open)
  applyRoomAcoustics((w, v) => at(2.5, w, v), tunnel)
  applyRoomAcoustics((w, v) => at(7.0, w, v), open)
  // The radio: a station's worth of the town's music, from 0.2 s.
  st.music('town', 0.2, 6, 21)
  // The world: steps beside the road would be on foot; this is a car, so footsteps are left out. A near miss, on the player's tier.
  const whoosh: Patch = { how: 'struck', hard: 0.1, rough: 1, shape: 'lump', pitch: 95, ring: 0.04, damp: 0.95, air: { from: 1800, to: 220, for: 0.28, gain: 0.9, q: 1.1 }, gain: 0.55 }
  st.play(whoosh, 3.5, { bus: BUS.impact, far: 2, reach: 16, travels: false, force: 0.85, size: 1.15 })
  // The pursuit breaker: the car's impact on the player's tier; the boom, the bricks and the rubble on the world's.
  st.play(WORLD.carBump, 5.0, { bus: BUS.impact, far: 2.5, reach: 16, travels: false, force: 0.95, size: 1.3 })
  st.play(WORLD.carCrunch, 5.0, { bus: BUS.impact, far: 2.5, reach: 18, travels: false, force: 0.9, size: 1.1 })
  st.play(BREAK.glass, 5.02, { bus: BUS.impact, far: 2.5, reach: 16, travels: false, force: 0.8 })
  st.play(WORLD.boom, 5.05, { bus: BUS.world, far: 22, reach: 60, force: 0.9, size: 0.9 })
  st.play(BREAK.brick, 5.08, { bus: BUS.world, far: 8, reach: 20, force: 0.85, size: 1.8 })
  at(5.0, SET.rumble, 0.4); at(6.5, SET.rumble, 0.05); at(8.5, SET.rumble, 0)
  const d = ducks(on ? script : [], seconds, matrix)
  const { l, r, stats } = st.render(seconds, [...sets, ...d.sets])
  return { l, r, stats, stems: synth.stems, log: d.log, mono: (() => { const m = new Float32Array(l.length); for (let i = 0; i < l.length; i++) m[i] = 0.5 * (l[i] + r[i]); return m })() }
}

console.log('race-mix: ten seconds of racing through the priority ducking matrix')
const t0 = Date.now()
const A = race({ on: true }), B = race({ on: false }), A2 = race({ on: true, withStems: false })
console.log(`  rendered 3 races of ${SECONDS} s at ${SR} Hz in ${((Date.now() - t0) / 1000).toFixed(1)} s`)

// ── The curves ──────────────────────────────────────────────────────────────────────────────────────────────────
const windows = SECONDS * 2, win = Math.round(0.5 * SR)
const lufsA = A.stems.map((s) => lufsCurve(s)), lufsB = B.stems.map((s) => lufsCurve(s))
const depthAt = (k: number, w: number) => { const a = ears.rms(A.stems[k], w * win, (w + 1) * win), b = ears.rms(B.stems[k], w * win, (w + 1) * win); return b > 1e-7 ? ears.db(a) - ears.db(b) : NaN }
const flagsAt = (t: number) => FLAGS.filter((f) => { const i = Math.min(A.log.length - 1, Math.round(t * FPS)); return A.log[i].level[FLAGS.indexOf(f)] > 0.5 }).map((f) => ({ zoneSlowMo: 'zone', inTunnel: 'tunnel', nearMiss: 'near', pursuitBreakerSmash: 'smash', highSpeed: 'fast' })[f]).join('+') || '-'
const curve: { t: number; flags: string; lufs: number[]; peakDb: number[]; duck: number[]; mixer: number[] }[] = []
console.log('\n  t(s)   flags              loudness per tier, 0.5 s windows (player world radio city)      duck dB vs matrix off (world radio city)   mixer says')
for (let w = 0; w < windows; w++) {
  const t = w * 0.5, mid = Math.min(A.log.length - 1, Math.round((t + 0.25) * FPS))
  const row = { t, flags: flagsAt(t + 0.25), lufs: lufsA.map((c) => c[w]), peakDb: A.stems.map((s) => peakDb(s, w * win, (w + 1) * win)), duck: [1, 2, 3].map((k) => depthAt(k, w)), mixer: [1, 2, 3].map((k) => 20 * Math.log10(A.log[mid].gain[k])) }
  curve.push(row)
  console.log(`  ${t.toFixed(1).padStart(4)}   ${row.flags.padEnd(18)} ${row.lufs.map((v) => fix(v).padStart(7)).join(' ')}      ${row.duck.map((v) => fix(v).padStart(7)).join(' ')}      ${row.mixer.map((v) => fix(v).padStart(6)).join(' ')}`)
}
const mixLufs = ears.lufs(A.l, A.r, SR), mixPeak = Math.max(ears.peak(A.l), ears.peak(A.r))
console.log(`\n  whole mix: ${fix(mixLufs)} LUFS, peak ${fix(ears.db(mixPeak))} dBFS (ceiling ${fix(ears.db(CEILING))}), with the matrix off ${fix(ears.lufs(B.l, B.r, SR))} LUFS, peak ${fix(ears.db(Math.max(ears.peak(B.l), ears.peak(B.r))))} dBFS`)

// ── 1. The player's tier is never ducked ────────────────────────────────────────────────────────────────────────
console.log('\n1. priority: the player stands')
{
  let worst = 0
  for (let i = 0; i < A.stems[0].length; i++) { const d = Math.abs(A.stems[0][i] - B.stems[0][i]); if (d > worst) worst = d }
  check(worst < 1e-6, `the player tier (engine, tyres, road, crash, whoosh) is the same sample for sample with the matrix on and off (largest difference ${worst.toExponential(1)})`)
  const loud = ears.db(ears.rms(A.stems[0], Math.round(5.0 * SR), Math.round(5.6 * SR)))
  check(loud > -60, `the player tier is sounding at the crash (${fix(loud)} dB rms)`)
}

// ── 2. Depth, and order ─────────────────────────────────────────────────────────────────────────────────────────
console.log('\n2. ducking depth, as rendered')
{
  const at = (t: number) => A.log[Math.round(t * FPS)]
  const tone = (k: number, from: number, to: number) => ears.db(ears.rms(A.stems[k], Math.round(from * SR), Math.round(to * SR))) - ears.db(ears.rms(B.stems[k], Math.round(from * SR), Math.round(to * SR)))
  // Cruise, before anything: the matrix does nothing.
  for (const k of [1, 2, 3]) check(Math.abs(tone(k, 0.8, 1.9)) < 0.5, `${TIERS[k]} is untouched in the open at cruise (${fix(tone(k, 0.8, 1.9), 2)} dB)`)
  // Under the smash, everything on: 5.4 to 5.9 s (Zone, tunnel, fast and the breaker all in).
  const deep = { radio: tone(2, 5.4, 5.9), city: tone(3, 5.4, 5.9), world: tone(1, 5.4, 5.9) }
  const said = [1, 2, 3].map((k) => 20 * Math.log10(at(5.65).gain[k]))
  console.log(`     under the smash (5.4 to 5.9 s): world ${fix(deep.world)} radio ${fix(deep.radio)} city ${fix(deep.city)} dB   (mixer: ${said.map((v) => fix(v)).join(' ')})`)
  check(deep.radio < -9 && deep.radio > -31, `the radio is ducked at least 9 dB under the smash and no more than the floor (${fix(deep.radio)} dB)`)
  check(deep.city < -14 && deep.city > -31, `the city's ambience is ducked at least 14 dB under the smash (${fix(deep.city)} dB)`)
  check(deep.world < -2 && deep.world > -12, `the world's debris is ducked a little and stays heard (${fix(deep.world)} dB)`)
  check(deep.city <= deep.radio && deep.radio <= deep.world + 0.5, `the order of the tiers holds: city (${fix(deep.city)}) at or under radio (${fix(deep.radio)}) at or under world (${fix(deep.world)}) at or under player (0)`)
  // What was heard follows what the mixer said (the music is sparse, so the tolerance is wide).
  for (const [k, name, tol] of [[1, 'world', 3], [2, 'radio', 5], [3, 'city', 3]] satisfies [number, string, number][]) { const m = said[k - 1], g = tone(k, 5.4, 5.9); check(Math.abs(g - m) <= tol, `${name}: rendered ${fix(g)} dB against the mixer's ${fix(m)} dB, within ${tol} dB`) }
  // Recovery: from 9.0 s on, 1.5 s after the last flag went out, the radio is back to what it was.
  const back = tone(2, 9.0, 10.0), cityBack = tone(3, 9.0, 10.0)
  check(Math.abs(back) < 1.0, `the radio has recovered by 9 s (${fix(back, 2)} dB from where it would have been)`)
  check(Math.abs(cityBack) < 1.0, `the city has recovered by 9 s (${fix(cityBack, 2)} dB)`)
  // The radio comes back before the weather does.
  const r8 = tone(2, 7.7, 8.1), c8 = tone(3, 7.7, 8.1)
  console.log(`     at 7.7 to 8.1 s (tunnel and Zone out, 'fast' just out): radio ${fix(r8)} dB, city ${fix(c8)} dB`)
  check(r8 > c8, `the radio comes back before the city does (${fix(r8)} against ${fix(c8)} dB at 7.9 s)`)
}

// ── 3. Attack and release, flag by flag, from a steady tone on each tier ─────────────────────────────────────────
console.log('\n3. attack and release, from a steady tone on each tier')
/** Render a 150 Hz tone held on each tier's bus and the flag on at 0.6 s and off 2.4 s later (3 s for the slow ones), with and without the matrix. */
function ballistics(flag: RacingFlag, { tone = 150, seconds = 7, onAt = 0.6, offAt = 3.2 }: { tone?: number; seconds?: number; onAt?: number; offAt?: number } = {}) {
  const run = (on: boolean) => {
    const s = new Synth(SR), id = 1, p = compile({ how: 'blown', hard: 0.6, rough: 0.05, shape: 'tube', pitch: tone, ring: 0.1, damp: 0.3, gain: 0.35 })
    s.define(id, p)
    s.stems = [0, 1, 2, 3].map(() => new Float32Array(SR * seconds))
    // one steady tone on each bus: the player's (impact), the world's, the radio's (music) and the city's (ambient)
    s.notes([BUS.impact, BUS.world, BUS.music, BUS.ambient].flatMap((bus) => [0, id, tone, 1, 0.8, seconds + 1, 0.5, 0.5, 0, 0, bus, 0]))
    const d = ducks(on ? [[onAt, 'set', flag, true], [offAt, 'set', flag, false]] : [], seconds)
    let sets = d.sets.slice()
    const L = new Float32Array(SR * seconds), R = new Float32Array(L.length)
    let at = 0
    const moments = sets.map(([t, which, v]) => [Math.round(t * SR), which, v]).sort((a, b) => a[0] - b[0])
    for (const [f, which, v] of [...moments, [L.length, -1, 0]]) {
      const to = Math.min(L.length, Math.max(at, f - (f % 128)))
      if (to > at) s.render(L.subarray(at, to), R.subarray(at, to))
      at = to
      if (which >= 0) s.set(which, v)
    }
    return { stems: s.stems, stats: s.stats }
  }
  return [run(true), run(false)]
}
/** The time (s) after `from` the duck takes to cover 90% of the way to `final` dB (both negative), from a curve of dB per `hop` seconds. */
const t90 = (curve: number[], hop: number, from: number, final: number) => { const i0 = Math.round(from / hop); for (let i = i0; i < curve.length; i++) if (curve[i] <= 0.9 * final) return (i - i0) * hop; return Infinity }
const t90up = (curve: number[], hop: number, from: number, deep: number) => { const i0 = Math.round(from / hop); for (let i = i0; i < curve.length; i++) if (curve[i] >= 0.1 * deep) return (i - i0) * hop; return Infinity }
const attackMax = { zoneSlowMo: 0.3, inTunnel: 0.6, nearMiss: 0.1, pursuitBreakerSmash: 0.06, highSpeed: 1.2 }
const measured: Record<string, { attack: number; release: number; releaseMax: number; follow: number }> = {}
// A window of exactly one period of the 150 Hz tone (320 samples), so a steady tone reads as steady.
const PERIOD = SR / 150, hop = PERIOD / SR
for (const flag of FLAGS) {
  const [on, off] = ballistics(flag)
  const row = MATRIX[flag], log = ducks([[0.6, 'set', flag, true], [3.2, 'set', flag, false]], 7).log
  const out = { attack: [] as number[], release: [] as number[] }
  let worstFollow = 0
  for (const k of [1, 2, 3]) {
    const c = median3(levels(on.stems[k], PERIOD).map((v, i) => v - levels(off.stems[k], PERIOD)[i]))
    const final = c[Math.round(3.0 / hop)] // just before it goes out
    const want = row.depth[k - 1]
    if (want === 0) { check(Math.max(...c.map(Math.abs)) < 0.5, `${flag}: ${TIERS[k]} is left alone (largest move ${fix(Math.max(...c.map(Math.abs)), 2)} dB)`); continue }
    check(Math.abs(final - want) < 1.2, `${flag}: ${TIERS[k]} ducked ${fix(final)} dB where the matrix says ${want}`)
    // What the synthesiser did against what the mixer decided, frame by frame (the block's ramp and the frame's size allow a little).
    let sq = 0, n = 0
    for (let i = Math.round(0.4 / hop); i < Math.round(6.5 / hop); i++) { const t = i * hop, fr = log[Math.min(log.length - 1, Math.floor(t * FPS))], said = fr.level.reduce((sum, lv, j) => sum + lv * MATRIX[FLAGS[j]].depth[k - 1], 0); sq += (c[i] - said) ** 2; n++ }
    worstFollow = Math.max(worstFollow, Math.sqrt(sq / n))
    // The timing is read only where the duck is deep enough to be told from the ripple of a window.
    if (Math.abs(want) >= 5) { out.attack[k] = t90(c, hop, 0.6, final); out.release[k] = t90up(c, hop, 3.2, final) }
  }
  const ks = [1, 2, 3].filter((k) => out.attack[k] !== undefined)
  const attack = Math.max(...ks.map((k) => out.attack[k])), release = Math.min(...ks.map((k) => out.release[k])), releaseMax = Math.max(...ks.map((k) => out.release[k]))
  measured[flag] = { attack, release, releaseMax, follow: worstFollow }
  console.log(`     ${flag.padEnd(20)} attack ${(attack * 1000).toFixed(0).padStart(4)} ms (matrix ${row.attack * 1000}), release ${(release * 1000).toFixed(0).padStart(4)} to ${(releaseMax * 1000).toFixed(0)} ms (matrix ${row.release * 1000}); follows the mixer to ${fix(worstFollow, 2)} dB rms`)
  check(attack <= attackMax[flag], `${flag}: attack to 90% in ${(attack * 1000).toFixed(0)} ms, bound ${attackMax[flag] * 1000} ms`)
  check(release >= 0.3 && releaseMax <= 2.2, `${flag}: release to 90% in ${(release * 1000).toFixed(0)} to ${(releaseMax * 1000).toFixed(0)} ms, bounds 300 to 2200 ms: it does not snap back or hang on`)
  // A mixer steps once a frame, so an attack faster than a frame (a breaker's 15 ms) is heard as a frame: the bound is the row's, or a frame, whichever is longer.
  check(attack <= Math.max(row.attack, 1 / FPS) * 1.35 + 0.012 && release >= row.release * 0.65 - 0.03 && releaseMax <= row.release * 1.35 + 0.03, `${flag}: the heard curve is the matrix's (attack ${(attack * 1000).toFixed(0)} ms for ${row.attack * 1000}, release ${(release * 1000).toFixed(0)} to ${(releaseMax * 1000).toFixed(0)} ms for ${row.release * 1000})`)
  check(worstFollow < 0.8, `${flag}: the synthesiser follows what the mixer decided, frame by frame (${fix(worstFollow, 2)} dB rms)`)
}

// ── 4. The low-pass ─────────────────────────────────────────────────────────────────────────────────────────────
console.log('\n4. the low-pass')
{
  const [lowOn, lowOff] = ballistics('pursuitBreakerSmash', { tone: 150 }), [highOn, highOff] = ballistics('pursuitBreakerSmash', { tone: 4000 })
  const at = (r: ReturnType<typeof ballistics>[number], k: number) => ears.db(ears.rms(r.stems[k], Math.round(2.4 * SR), Math.round(3.1 * SR)))
  for (const k of [2, 3]) {
    const lowDuck = at(lowOn, k) - at(lowOff, k), highDuck = at(highOn, k) - at(highOff, k), cut = MATRIX.pursuitBreakerSmash.cut[k - 1]
    console.log(`     ${TIERS[k]} under the breaker (cutoff ${cut} Hz): 150 Hz ${fix(lowDuck)} dB, 4 kHz ${fix(highDuck)} dB`)
    check(highDuck < lowDuck - 15, `${TIERS[k]}: a 4 kHz tone loses at least 15 dB more than a 150 Hz one (dulled to ${cut} Hz; ${fix(highDuck - lowDuck)} dB apart)`)
  }
  const player = at(highOn, 0) - at(highOff, 0)
  check(Math.abs(player) < 0.1, `the player's tier keeps its top under the same flag (4 kHz moved ${fix(player, 2)} dB)`)
  const world = at(highOn, 1) - at(highOff, 1)
  check(Math.abs(world - MATRIX.pursuitBreakerSmash.depth[0]) < 1.2, `the world's tier is not dulled by the breaker, only brought down (${fix(world)} dB for ${MATRIX.pursuitBreakerSmash.depth[0]})`)
}

// ── 5. The room is the room's ───────────────────────────────────────────────────────────────────────────────────
console.log('\n5. a crash in the tunnel keeps the tunnel')
{
  const crash = (room: RoomAcoustics, flagsOn: boolean) => {
    const st = stage(11), s = st.synth
    s.stems = null
    const sets: Setting[] = []
    applyRoomAcoustics((w, v) => sets.push([0, w, v]), room)
    st.play(WORLD.carCrunch, 2.0, { bus: BUS.impact, far: 2.5, reach: 18, travels: false, force: 1, size: 1.1 })
    const script: Cue[] = flagsOn ? [[0.2, 'set', 'inTunnel', true], [0.2, 'set', 'highSpeed', true], [0.2, 'set', 'zoneSlowMo', true], [1.9, 'pulse', 'pursuitBreakerSmash', 3]] : []
    const d = ducks(script, 5)
    const { l, r, stats } = st.render(5, [...sets, ...d.sets])
    const mono = new Float32Array(l.length); for (let i = 0; i < l.length; i++) mono[i] = 0.5 * (l[i] + r[i])
    return { mono, stats }
  }
  /** The reverb's decay rate, as an RT60: the slope of the level (100 ms windows) from 0.45 s to 1.65 s after the crash, a line fitted through them. */
  const rt60 = (x: Float32Array<ArrayBuffer>) => {
    const pts: number[][] = []
    for (let t = 0.45; t < 1.65; t += 0.1) pts.push([t, ears.db(ears.rms(x, Math.round((2.0 + t) * SR), Math.round((2.1 + t) * SR)))])
    const n = pts.length, mt = pts.reduce((a, p) => a + p[0], 0) / n, ml = pts.reduce((a, p) => a + p[1], 0) / n
    const slope = pts.reduce((a, p) => a + (p[0] - mt) * (p[1] - ml), 0) / pts.reduce((a, p) => a + (p[0] - mt) ** 2, 0)
    return slope < 0 ? -60 / slope : Infinity
  }
  const early = (x: Float32Array<ArrayBuffer>) => ears.db(ears.rms(x, Math.round(2.015 * SR), Math.round(2.12 * SR)))
  const late = (x: Float32Array<ArrayBuffer>) => ears.db(ears.rms(x, Math.round(2.4 * SR), Math.round(3.4 * SR)))
  const open = crash(openAirRoom(), false), tOff = crash(tunnelRoom(), false), tOn = crash(tunnelRoom(), true)
  const R = tunnelRoom().rt60
  console.log(`     reverb RT60 read from the crash's tail: tunnel ${fix(rt60(tOff.mono), 2)} s (the room says ${R}), tunnel with the matrix on ${fix(rt60(tOn.mono), 2)} s`)
  console.log(`     early reflections (15 to 120 ms): open ${fix(early(open.mono))} dB, tunnel ${fix(early(tOff.mono))} dB, tunnel with matrix ${fix(early(tOn.mono))} dB; tail (0.4 to 1.4 s): ${fix(late(open.mono))} / ${fix(late(tOff.mono))} / ${fix(late(tOn.mono))} dB`)
  check(late(tOff.mono) > late(open.mono) + 30, `the tunnel rings: its tail is ${fix(late(tOff.mono) - late(open.mono))} dB over the open air's`)
  check(Math.abs(rt60(tOff.mono) - R) < 0.35 * R, `the tail's RT60 is the room's (${fix(rt60(tOff.mono), 2)} s against ${R} s)`)
  check(Math.abs(rt60(tOn.mono) - rt60(tOff.mono)) <= 0.1 * rt60(tOff.mono), `the matrix leaves the room's RT60 alone (${fix(rt60(tOn.mono), 2)} against ${fix(rt60(tOff.mono), 2)} s)`)
  check(Math.abs(early(tOn.mono) - early(tOff.mono)) < 1.0, `the matrix leaves the early reflections alone (${fix(early(tOn.mono) - early(tOff.mono), 2)} dB)`)
  check(Math.abs(late(tOn.mono) - late(tOff.mono)) < 1.5, `the matrix leaves the reverb tail alone (${fix(late(tOn.mono) - late(tOff.mono), 2)} dB)`)
}

// The ducked tiers send less to the room too: a radio note and a city sound in the tunnel, with and without the matrix.
{
  const lower = (flagsOn: boolean) => {
    const st = stage(13), sets: Setting[] = []
    applyRoomAcoustics((w, v) => sets.push([0, w, v]), tunnelRoom())
    for (const bus of [BUS.music, BUS.ambient, BUS.world]) st.play(WORLD.carCrunch, 2.0, { bus, room: 0.5, gain: 0.8, force: 1 })
    const d = ducks(flagsOn ? [[0.2, 'set', 'inTunnel', true], [0.2, 'set', 'zoneSlowMo', true], [0.2, 'pulse', 'pursuitBreakerSmash', 4]] : [], 5)
    const { l, r } = st.render(5, [...sets, ...d.sets])
    const m = new Float32Array(l.length); for (let i = 0; i < l.length; i++) m[i] = 0.5 * (l[i] + r[i])
    return ears.db(ears.rms(m, Math.round(2.5 * SR), Math.round(3.5 * SR)))
  }
  const off = lower(false), on = lower(true)
  console.log(`     tunnel tail (0.5 to 1.5 s) of a radio, a city and a world sound: ${fix(off)} dB without the matrix, ${fix(on)} dB with it`)
  check(on < off - 8, `what a ducked tier sends to the room goes down with it (the tail falls ${fix(off - on)} dB)`)
}

// ── 6. Clipping ─────────────────────────────────────────────────────────────────────────────────────────────────
console.log('\n6. clipping')
{
  const bad = (x: Float32Array<ArrayBuffer>) => { let n = 0; for (const v of x) if (!Number.isFinite(v)) n++; return n }
  check(mixPeak < CEILING - 1e-4, `the loudest sample of the mix is ${fix(ears.db(mixPeak), 2)} dBFS, under the ceiling's ${fix(ears.db(CEILING), 2)} (the ceiling is a hard stop: reaching it is clipping)`)
  check(bad(A.l) + bad(A.r) === 0, 'every sample is a number')
  check(A.stats.reset === 0 && A.stats.dropped === 0, `nothing was reset (${A.stats.reset}) or dropped (${A.stats.dropped}) in the race`)
  check(A.stats.peak < CEILING - 1e-4, `the synthesiser's own peak is ${fix(ears.db(A.stats.peak), 2)} dBFS and its limiter held back to ${fix(A.stats.held, 3)} at most`)
  const duckedPeak = Math.max(...A.stems.map((s) => ears.peak(s)))
  check(duckedPeak < 1, `no tier is over full scale before the limiter (${fix(ears.db(duckedPeak), 1)} dBFS)`)
}

// ── 7. Deterministic, and neutral is the old sound ──────────────────────────────────────────────────────────────
console.log('\n7. determinism and the neutral case')
{
  let same = true
  for (let i = 0; i < A.l.length && same; i++) if (A.l[i] !== A2.l[i] || A.r[i] !== A2.r[i]) same = false
  check(same, 'the race rendered twice is the same samples')
  // With no flag ever on, nothing but neutral numbers reach the synthesiser: the output is the old output.
  const neutral = (() => { const d = ducks([], 2); return d.sets.every(([, which, v]) => (which <= DUCK.ambience ? v === 1 : v === OPEN_HZ)) })()
  check(neutral, 'with no flag on, the mixer hands the synthesiser only neutral numbers (gain 1, cutoff open)')
  const mx = mixer(); for (let i = 0; i < 30; i++) mx.step(1 / FPS)
  check(mx.neutral && mx.gain[TIER.player] === 1 && mx.gain[1] === 1 && mx.gain[2] === 1 && mx.gain[3] === 1, 'a mixer that was told nothing is neutral')
  // An event flag lets go by itself.
  const p = mixer(); p.pulse('nearMiss'); let peak = 1, at = -1, done = -1
  for (let i = 0; i < 8 * FPS; i++) { p.step(1 / FPS); peak = Math.min(peak, p.gain[TIER.ambience]); if (at < 0 && i > 5 && p.gain[TIER.ambience] > 0.944) at = i / FPS; if (done < 0 && i > 5 && p.neutral) done = i / FPS }
  check(peak < 0.6 && at > MATRIX.nearMiss.hold && at < 2.0 && done > 0 && done < 4, `a near miss ducks the city to ${fix(20 * Math.log10(peak))} dB and lets go by itself: within 0.5 dB after ${fix(at, 2)} s, neutral after ${fix(done, 2)} s`)
}

// ── 8. The page's wiring: what `world.ts` reads and what it hears of the page ───────────────────────────────────────
console.log('\n8. the flags, as the page raises them')
{
  check(!fast(false, 129) && fast(false, 130) && fast(true, 111) && !fast(true, 109), 'highSpeed has a gap: on at 130 km/h, off under 110, not flickering between')
  const open = openAirRoom(), closed = tunnelRoom()
  check(!tunnel(false, open) && tunnel(false, closed) && tunnel(true, { enclosure: 0.5, rt60: 0.8 }) && !tunnel(true, { enclosure: 0.4, rt60: 0.8 }) && !tunnel(false, null), 'inTunnel is read from the room acoustics.rs measured (enclosure and RT60), with a gap, and never without a probe')
  /** Node's globals with the page's events, which hearing() listens to. */
  type Page = typeof globalThis & Pick<EventTarget, 'addEventListener' | 'removeEventListener'>
  // The real hearing() against a stub voice that has a mixer: a driven car at speed in a tunnel, then out, and the events.
  const bus = new EventTarget(), keep = { add: (globalThis as Page).addEventListener, remove: (globalThis as Page).removeEventListener }
  ;(globalThis as Page).addEventListener = (...a) => bus.addEventListener(...a); (globalThis as Page).removeEventListener = (...a) => bus.removeEventListener(...a)
  const mx = mixer(), sets = new Map<number, number>()
  const voice = { context: { currentTime: 0 }, out: {}, running: true, told: null, spent: 0, mixer: mx, set(w: number, v: number) { sets.set(w, v) }, setAcoustics() {}, listen() {}, flush() {}, hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0, far: 4 }), play: () => true, head: () => true, hold: () => 0, release() {}, glide() {}, place: () => 0, forget() {}, hush() {} }
  let room = closed, kmh = 150
  const probe: AcousticProbe = { probeRoom: () => room, probePath: () => ({ transmission: 1, occlusion: 0, diffraction: 0, cutoffHz: 20000, directTransmission: 1, apparentDir: [0, 0, -1] }) }
  const scene = { ground: () => 0, paving: () => 8, rain: () => 0, under: () => false, flames: () => new Float32Array(0), bodies: () => 0, hour: () => 12, making: () => false, kind: () => 0, acoustics: probe, driving: () => ({ at: [0, 8, 0], yaw: 0, kmh }) } satisfies Scene
  try {
    const h = hearing(voice as unknown as Sound /* A stand-in: all that hearing() asks of a voice here, but no Web Audio behind it. */, scene, { music: false })
    for (let i = 0; i < 3; i++) h.frame([0, 8, 0], 0, 1 / 60)
    check(mx.racing.highSpeed && mx.racing.inTunnel, `hearing() raises highSpeed (${kmh} km/h) and inTunnel (RT60 ${closed.rt60} s) from the driven car and the probed room`)
    // (the room is probed at least twice a second, so a stopped car learns it has left the tunnel within half a second)
    room = open; kmh = 60
    for (let i = 0; i < 40; i++) h.frame([0, 8, 0], 0, 1 / 60)
    check(!mx.racing.highSpeed && !mx.racing.inTunnel, 'and lowers them again in the open at 60 km/h')
    bus.dispatchEvent(new CustomEvent('voxelwright:nearmiss', { detail: { speedKmh: 120 } }))
    bus.dispatchEvent(new CustomEvent('voxelwright:pursuit-breaker-smash'))
    bus.dispatchEvent(new CustomEvent('voxelwright:zone', { detail: { active: true } }))
    check(mx.racing.nearMiss && mx.racing.pursuitBreakerSmash && mx.racing.zoneSlowMo, "the page's events (near miss, breaker smashed, Zone entered) reach the mixer")
    bus.dispatchEvent(new CustomEvent('voxelwright:zone', { detail: { active: false } }))
    check(!mx.racing.zoneSlowMo, 'and the Zone ending lets it go')
    h.racing('inTunnel', true)
    check(mx.racing.inTunnel, 'hearing().racing() sets a flag by hand for a page that has its own source')
  } finally { (globalThis as Page).addEventListener = keep.add; (globalThis as Page).removeEventListener = keep.remove }
}

// ── 9. The real sound.ts, on a stand-in for Web Audio ───────────────────────────────────────────────────────────────
console.log('\n9. sound.ts: what the page hands the synthesiser and the sample layer')
{
  // A stand-in for the browser: every Web Audio node is a do-nothing object; the worklet's port keeps what it is sent.
  interface Idle { (): Idle; new (): Idle; [key: string | symbol]: unknown }
  const any = (): Idle => new Proxy(function () {} as unknown as Idle /* What is asked of it, the traps below answer. */, { get: (t, k) => (k === 'then' ? undefined : k === Symbol.toPrimitive ? () => 0 : k in t ? t[k] : (t[k] = any())), apply: () => any(), construct: () => any(), set: (t, k, v) => { t[k] = v; return true } })
  /** What the worklet is sent: `set` is pairs of which and value. */
  const posted: { set?: ArrayLike<number> }[] = []
  class Ctx {
    currentTime = 0; sampleRate = SR; state = 'running'; audioWorklet = { addModule: async () => {} }; destination = any()
    constructor() { return new Proxy(this, { get: (t, k) => (k in t ? t[k as keyof Ctx] : typeof k === 'string' && k.startsWith('create') ? () => any() : any()) }) }
  }
  const def = (k: string, v: unknown) => Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  def('AudioContext', Ctx); def('AudioWorkletNode', class { port = { postMessage: (m: { set?: ArrayLike<number> }) => posted.push(m), onmessage: null }; connect() {} })
  def('navigator', { userActivation: { hasBeenActive: true } })
  def('document', { addEventListener() {}, hidden: false, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], documentElement: { dataset: {} } })
  def('location', { search: '', href: 'http://localhost/', hostname: 'localhost' }); def('localStorage', { getItem: () => null, setItem() {}, removeItem() {} }); def('addEventListener', () => {})
  const { sound, SET: SETS, DUCK: DUCKS } = await import('../page/sound/sound.ts')
  const session = async (before: (voice: Sound) => void, smash = true) => {
    posted.length = 0
    const voice = await sound({ aiMode: 'synth' }) as Sound & Required<Pick<Sound, 'ai' | 'mixer'>> /* (sound() always has both; a test's double may not) */, ai: [which: number, value: number][] = []
    voice.ai.set = (w, v) => { ai.push([w, v]); return false }
    const lp: Record<string, number> = {}
    voice.ai.lowpass = (tier, hz) => { lp[tier] = hz }
    before(voice)
    if (smash) voice.mixer.set('pursuitBreakerSmash', true)
    for (let i = 0; i < 90; i++) { voice.context.currentTime += 1 / FPS; voice.listen([0, 0, 0], 0) }
    /** (What was never sent is undefined: a check against it fails, as it should.) */
    const duck = new Map() as { get(which: number): number; set(which: number, value: number): unknown }; for (const m of posted) if (m.set) for (let i = 0; i < m.set.length; i += 2) duck.set(m.set[i], m.set[i + 1])
    const last = (w: number) => ai.filter(([x]) => x === w).at(-1)?.[1] as number // (as `duck`)
    return { voice, duck, last, calls: ai.length, lp }
  }
  const a = await session((v) => { v.set(SETS.rain, 0.5); v.set(SETS.music, 1) })
  const g = a.voice.mixer.gain, c = a.voice.mixer.cutoff
  check(Math.abs(a.duck.get(DUCKS.radio) - g[TIER.radio]) < 0.004 && Math.abs(a.duck.get(DUCKS.ambience) - g[TIER.ambience]) < 0.004 && Math.abs(a.duck.get(DUCKS.ambienceLp) - c[TIER.ambience]) < 6 && Math.abs(a.duck.get(DUCKS.radioLp) - c[TIER.radio]) < 6, `the synthesiser is handed the mixer's gains and cutoffs (radio ${fix(20 * Math.log10(a.duck.get(DUCKS.radio)))} dB at ${fix(a.duck.get(DUCKS.radioLp), 0)} Hz, city ${fix(20 * Math.log10(a.duck.get(DUCKS.ambience)))} dB at ${fix(a.duck.get(DUCKS.ambienceLp), 0)} Hz)`)
  check(Math.abs(a.last(SETS.rain) - 0.5 * g[TIER.ambience]) < 0.004 && Math.abs(a.last(SETS.music) - g[TIER.radio]) < 0.004, `the sample layer is asked for the city's rain and the radio scaled by their tiers (rain ${fix(a.last(SETS.rain), 3)} of 0.5, music ${fix(a.last(SETS.music), 3)} of 1)`)
  check(Math.abs(a.lp.radio - c[TIER.radio]) < 6 && Math.abs(a.lp.ambience - c[TIER.ambience]) < 6 && a.lp.radio < 1300 && a.lp.ambience < 1100, `the sample layer's music bus and city beds are dulled by the same cutoffs (radio ${fix(a.lp.radio, 0)} Hz, city ${fix(a.lp.ambience, 0)} Hz)`)
  const quiet = await session(() => {}, false)
  check(quiet.lp.radio === undefined && quiet.lp.ambience === undefined, 'and not touched while nothing is on')
  const b = await session(() => {})
  check(Math.abs(b.last(SETS.music) - 0.95 * g[TIER.radio]) < 0.004, `a sample-layer radio nobody has set the volume of is ducked from its own default (${fix(b.last(SETS.music), 3)} of 0.95)`)
  check(posted.length > 0, 'the control messages reached the worklet port')
}

const out: string = arg('out', '')
if (out) {
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'race-mix.json'), JSON.stringify({ sampleRate: SR, seconds: SECONDS, tiers: TIERS, race: RACE, matrix: MATRIX, curve, mixLufs, mixPeakDb: ears.db(mixPeak), flags: measured }, null, 1))
  ears.wav(join(out, 'race-mix.wav'), A.l, A.r, SR)
  ears.wav(join(out, 'race-mix.matrix-off.wav'), B.l, B.r, SR)
  console.log(`\n  kept ${join(out, 'race-mix.json')} and the mix as WAV`)
}
if (failures.length) { console.log(`\nrace-mix: FAIL (${failures.length})`); for (const f of failures) console.log(`  - ${f}`); process.exit(1) }
console.log('\nrace-mix: ok')
