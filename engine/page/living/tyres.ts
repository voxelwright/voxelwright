// What the tyres of the car being driven do, as the core's own wheels say it (`WHEELS`, #2017, vehicle.rs
// `WheelDyn::told`). Tyre sound, smoke, marks, rumble and the drawn wheels read this. Before, each was guessed from how
// the body moved and which keys were held, so a wheel spinning on the spot, a locked one and one in the air all looked
// like the same slide.

const WHEELS = 4, HEAD = 2, EACH = 3
/** Words of one car in a `WHEELS` record (test/ffi-abi.mjs holds it against the core). */
export const WHEELS_WORDS = HEAD + WHEELS * EACH

/** Four wheels, in the order of the motor's feet. Filled in place: nothing is made while driving. */
export interface Wheels {
  /** How many of the four the car has, and how many of all its wheels are on the ground. */
  feet: number
  on: number
  /** 1 on the ground. */
  readonly down: Uint8Array
  readonly abs: Uint8Array
  /** 1 knocked or cut off. */
  readonly gone: Uint8Array
  /** 0 road, 1 kerb or stone, 2 off the road, 3 water. */
  readonly surface: Uint8Array
  /** The largest slip ratio since the last answer: over 0 it spins faster than the road goes by, -1 is locked. */
  readonly ratio: Float32Array
  /** The largest slip angle (radians). */
  readonly angle: Float32Array
  /** Slip over the slip the tyre grips best at. Past 1 it lets go. */
  readonly over: Float32Array
  /** How fast the tyre slid over the road (cells a second). */
  readonly slide: Float32Array
  /** What it carries over what it carries standing still: 0 in the air, 4 at most. */
  readonly load: Float32Array
  /** The rim's own speed (cells a second, under 0 backwards). */
  readonly rim: Float32Array
  /** How fast it met the ground if it landed since the last answer (cells a second), else 0. */
  readonly land: Float32Array
  /** How far its spring is pressed, 0 to 1 of its reach. */
  readonly press: Float32Array
  /** The share of its torque traction control took. */
  readonly cut: Float32Array
}

export const createWheels = (): Wheels => ({
  feet: 0, on: 0,
  down: new Uint8Array(WHEELS), abs: new Uint8Array(WHEELS), gone: new Uint8Array(WHEELS), surface: new Uint8Array(WHEELS),
  ratio: new Float32Array(WHEELS), angle: new Float32Array(WHEELS), over: new Float32Array(WHEELS),
  slide: new Float32Array(WHEELS), load: new Float32Array(WHEELS), rim: new Float32Array(WHEELS),
  land: new Float32Array(WHEELS), press: new Float32Array(WHEELS), cut: new Float32Array(WHEELS),
})

const signed = (word: number, low: number): number => (word << (24 - low)) >> 24

/** Reads one car's words of a `WHEELS` record into `out`. */
export function readWheels(words: ArrayLike<number>, out: Wheels): void {
  out.feet = Math.min(WHEELS, words[1] & 255)
  out.on = words[1] >>> 8
  for (let i = 0; i < WHEELS; i++) {
    const k = HEAD + i * EACH, a = words[k], b = words[k + 1], c = words[k + 2], flags = a >>> 24
    out.ratio[i] = signed(a, 0) / 63
    out.angle[i] = signed(a, 8) / 80
    out.load[i] = ((a >>> 16) & 255) / 63
    out.down[i] = flags & 1
    out.abs[i] = (flags >>> 1) & 1
    out.gone[i] = (flags >>> 3) & 1
    out.rim[i] = ((b << 16) >> 16) / 16
    out.slide[i] = (b >>> 16) & 255
    out.land[i] = b >>> 24
    out.over[i] = (c & 255) / 32
    out.press[i] = ((c >>> 8) & 255) / 255
    out.cut[i] = ((c >>> 16) & 255) / 255
    out.surface[i] = c >>> 24
  }
}

/** What is heard, seen and felt of the tyres of the car someone drives: `Wheels`, made into cues once a frame. */
export interface Tyres {
  /** The core has told of this car's wheels since it was got into. Until it has, there is nothing here to go by. */
  heard: boolean
  /** An answer came since the last frame. Two answers in one frame are joined, so a short slide is not lost. */
  unread: boolean
  readonly now: Wheels
  readonly next: Wheels
  /** How hard each tyre slides, 0 to 1: what it carries, how far it is past its grip and how fast it rubs, together. */
  readonly each: Float32Array
  /** The part of `each` that goes sideways. A burnout has none. */
  readonly across: Float32Array
  /** The part of `each` past the tyre's grip, which leaves rubber. ABS holds a tyre short of it. */
  readonly marks: Float32Array
  /** The most of any wheel, and the most any rear wheel goes sideways. */
  slip: number
  side: number
  /** How fast the driven rims turn (cells a second): what the engine turns with, whatever the road does. */
  spin: number
  /** There is a driven wheel to read `spin` of: not all are gone, or past the four told. */
  geared: boolean
  /** How fast the car met the road, in the one frame it landed (cells a second). */
  land: number
  /** Every wheel has left the ground; the hardest any met it since; and a landing no frame has taken yet. */
  aloft: boolean
  fall: number
  landed: number
  /** The share of the engine's torque traction control takes. */
  cut: number
}

export const createTyres = (): Tyres => ({
  heard: false, unread: false, now: createWheels(), next: createWheels(),
  each: new Float32Array(WHEELS), across: new Float32Array(WHEELS), marks: new Float32Array(WHEELS),
  slip: 0, side: 0, spin: 0, geared: false, land: 0, aloft: false, fall: 0, landed: 0, cut: 0,
})

/** Another car, or the same one put down elsewhere: nothing of before is heard. */
export function resetTyres(t: Tyres): void {
  t.heard = t.unread = t.geared = t.aloft = false
  t.each.fill(0); t.across.fill(0); t.marks.fill(0)
  t.slip = t.side = t.spin = t.land = t.fall = t.landed = t.cut = 0
}

/** The core moved the world and said nothing of the car: it sleeps, and its wheels stand. No fall is still to end. */
export function restTyres(t: Tyres): void {
  const w = t.now
  t.aloft = false; t.fall = 0
  w.slide.fill(0); w.over.fill(0); w.rim.fill(0); w.ratio.fill(0); w.angle.fill(0); w.cut.fill(0)
}

/** Takes in one answer's words. What an unread one before it peaked at stays. */
export function hearTyres(t: Tyres, words: ArrayLike<number>): void {
  const is = t.unread ? t.next : t.now
  readWheels(words, is)
  // It lands when two wheels are down after all were up, told by answer: both can come between two frames.
  if (is.on === 0) t.aloft = true
  if (t.aloft) {
    for (let i = 0; i < is.feet; i++) t.fall = Math.max(t.fall, is.land[i])
    if (is.on > 1) { t.landed = Math.max(t.landed, t.fall); t.aloft = false; t.fall = 0 }
  }
  if (t.unread) {
    const was = t.now
    was.feet = is.feet; was.on = is.on
    was.down.set(is.down); was.abs.set(is.abs); was.gone.set(is.gone); was.surface.set(is.surface); was.load.set(is.load); was.rim.set(is.rim); was.press.set(is.press)
    for (let i = 0; i < WHEELS; i++) {
      if (Math.abs(is.ratio[i]) > Math.abs(was.ratio[i])) was.ratio[i] = is.ratio[i]
      if (Math.abs(is.angle[i]) > Math.abs(was.angle[i])) was.angle[i] = is.angle[i]
      was.over[i] = Math.max(was.over[i], is.over[i])
      was.slide[i] = Math.max(was.slide[i], is.slide[i])
      was.land[i] = Math.max(was.land[i], is.land[i])
      was.cut[i] = Math.max(was.cut[i], is.cut[i])
    }
  }
  t.heard = t.unread = true
}

/**
 * A tyre is quiet to half its best slip and gives all it has by 1.2 of it. The core reads near 0 for a car that grips
 * (full lock at 110 km/h on a saloon: 0.1), 0.8 for one braking with ABS, 1 and over for one that slides.
 */
const QUIET = 0.5, FULL = 0.7
/** It starts to leave rubber at this much of its best slip, and leaves all it can `SMEAR` further. */
const LETS_GO = 0.9, SMEAR = 0.3
/** Rubber smears hot: none comes off a tyre that rubs slower than this (cells a second), all of it at twice that. So the last metre of a stop, where ABS lets the wheels lock, leaves no line. */
const SCORCH = 35
/** Rubbing slower than this (cells a second) is a tyre rolling. At `HOWL` more it is as loud as it gets. */
const RUB = 4, HOWL = 110

const unit = (v: number): number => Math.max(0, Math.min(1, v))

/** Makes this frame's cues from what was heard. `feet` are the motor's, in the order the wheels are told in. */
export function feelTyres(t: Tyres, feet: ArrayLike<{ steers?: boolean; drives?: boolean }>, dt: number): void {
  const w = t.now
  let slip = 0, side = 0, spin = 0, driven = 0, cut = 0
  for (let i = 0; i < w.feet && i < feet.length; i++) {
    const carries = w.down[i] ? Math.sqrt(Math.min(1.6, w.load[i])) : 0
    const want = unit(carries * unit((w.over[i] - QUIET) / FULL) * Math.min(1, (Math.max(0, w.slide[i] - RUB) / HOWL) ** 0.7))
    t.each[i] += (want - t.each[i]) * (1 - Math.exp(-dt * (want > t.each[i] ? 40 : 14)))
    t.marks[i] = t.each[i] * unit((w.over[i] - LETS_GO) / SMEAR) * unit(w.slide[i] / SCORCH - 1)
    const aside = Math.abs(Math.tan(Math.min(1.5, Math.abs(w.angle[i])))), along = Math.abs(w.ratio[i])
    t.across[i] = aside > 0 ? t.each[i] * (aside / Math.hypot(aside, along)) : 0
    slip = Math.max(slip, t.each[i])
    if (!feet[i].steers) side = Math.max(side, t.across[i])
    if (feet[i].drives && !w.gone[i]) { spin += w.rim[i]; driven++ }
    cut = Math.max(cut, w.cut[i])
  }
  t.slip = slip; t.side = side; t.geared = driven > 0; t.spin = driven ? spin / driven : 0; t.cut = cut
  t.land = t.landed
  t.landed = 0
  t.unread = false
}
