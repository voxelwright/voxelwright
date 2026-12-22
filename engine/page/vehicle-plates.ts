// Which license plate each car wears (#2326). One register holds every serial on the street, so no two cars a player can
// see at once carry the same one: a serial stays with its car until that car has been out of sight for minutes, and two
// bodies that claim one car's plate in the same frame get two. No GPU here; `vehicle-pbr-plate.ts` draws the record.

/** Atlas order of `PLATE_ATLAS.chars`. */
const CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'
/** California leaves I, O and Q out of the first and third letters. */
const OUTER = 'ABCDEFGHJKLMNPRSTUVWXYZ'
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
/** Three-letter groups the state does not issue, or a passer-by would take for a word it should not. */
const REFUSED = new Set((
  'ANL ARS ASS CLT CNT COC COK COX CUM CUN DCK DIC DIE DIK DYK FAG FBI FCK FKU FUC FUK FUX GAY GEY GOD GOK HIV HOE JAP JEW JIZ KIK KKK ' +
  'KUM KUN LSD NAZ NGR NIG PIS POT PUS RAP SEX SHT SLT SUK SUX TIT TWT VAG WTF XXX'
).split(' '))

export type PlateKind = 'standard' | 'exempt'

export interface PlateRecord {
  readonly serial: string
  readonly kind: PlateKind
  /** The stickers: the month (1..12) and year the registration runs out. */
  readonly month: number
  readonly year: number
  /** `SculptedPose.plate`: four floats, each a whole number the shader takes apart (the last is 1 + dirt). */
  readonly packed: readonly [number, number, number, number]
}

/** What a drawn car says about itself; `HuskCarPose` has these. */
export interface PlatedCar {
  /** The body drawn: a living thing's id, or a sleeping street car's negative one. */
  readonly key: number
  /** Whose plate it wears when that is not `key`: the same car asleep and awake, or a car made again. Null: bare mounts. */
  readonly plate?: number | string | null
  /** A parked car made anew on its spot has a new id and its old seed. */
  readonly cabinSeed?: number
}

interface Entry extends PlateRecord {
  owner: number | string
  readonly model: string
  readonly spot: string | null
  /** The last frame it was drawn, and the body that wore it. */
  frame: number
  body: number
  /** On a twin: the plate its body claimed, and the frame it was given this one instead. */
  readonly claim: number | string | null
  readonly since: number
}

/** Frames a record must go undrawn before another car may take its serial, or a car on the same spot its whole plate. */
const FORGET_AFTER = 7200
const VACATED_AFTER = 8
/** With nothing old enough to forget, frames until the next look. */
const LOOK_AGAIN = 600
const MAX_RECORDS = 20_000

const mix = (a: number, b: number): number => {
  let h = Math.imul(a ^ (b + 0x9e3779b9 + (a << 6) + (a >>> 2)), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}
const hashText = (s: string): number => {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
  return h >>> 0
}
/** A small stream of whole numbers below `n`, the same for the same seed on every machine. */
const dice = (seed: number): ((n: number) => number) => {
  let s = seed >>> 0
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0
    return mix(s, s >>> 7) % n
  }
}
const digits = (n: number, len: number): string => String(n).padStart(len, '0')

/**
 * One serial of the kind on the road in California in 2026. Most cars wear 1ABC123, nearly all with an 8 or 9 in front now;
 * the newest wear the mirrored 123ABC1 that took over in March 2026 and had reached 443CEY1 by December. City, county and
 * state vehicles wear seven digits.
 */
export function plateSerial(kind: PlateKind, roll: (n: number) => number): string {
  if (kind === 'exempt') return digits(1_000_000 + roll(680_000), 7)
  for (;;) {
    if (roll(100) < 8) {
      const letters = 'AABBBC'[roll(6)] + LETTERS[roll(26)] + OUTER[roll(OUTER.length)]
      if (REFUSED.has(letters) || letters >= 'CEY') continue
      return digits(roll(1000), 3) + letters + '1'
    }
    const age = roll(100)
    const first = age < 46 ? '9' : age < 86 ? '8' : age < 96 ? '7' : '6'
    // The dmv.ca.gov plate drawn here starts at 6TPW000.
    const letters = (first === '6' ? 'UVWXYZ'[roll(6)] : OUTER[roll(OUTER.length)]) + LETTERS[roll(26)] + OUTER[roll(OUTER.length)]
    if (!REFUSED.has(letters)) return first + letters + digits(roll(1000), 3)
  }
}

export class PlateRegister {
  /** Every live record by its serial; by its owner; and a street car's by its spot. */
  readonly #serials = new Map<string, Entry>()
  readonly #owners = new Map<number | string, Entry>()
  readonly #spots = new Map<string, Entry>()
  /** Bodies that met another body wearing their plate, by `key`, with the plate they were given instead. */
  readonly #twins = new Map<number, Entry>()
  readonly #today: () => Date
  readonly #cap: number
  #frame = 0
  /** The last frame that looked for records to forget, and whether there were any. */
  #lookedAt = -LOOK_AGAIN
  #found = false

  constructor(opts: { readonly today?: () => Date; readonly maxRecords?: number } = {}) {
    this.#today = opts.today ?? (() => new Date())
    this.#cap = opts.maxRecords ?? MAX_RECORDS
  }

  get size(): number { return this.#serials.size }

  /** Call once before a frame's cars are staged. */
  beginFrame(): void { this.#frame++ }

  /** The plate of a car being drawn now, or null on one with bare mounts. */
  wear(car: PlatedCar, model: string, kind: PlateKind = 'standard'): PlateRecord | null {
    if (car.plate === null) return null
    const owner = car.plate ?? car.key
    // Ids are used again: a car of another model is another car.
    const ofModel = (e: Entry | undefined): Entry | undefined => (e?.model === model ? e : undefined)
    const claimed = ofModel(this.#owners.get(owner))
    let twin = ofModel(this.#twins.get(car.key))
    // The body's id was another car's before.
    if (twin && twin.claim !== owner) twin = undefined
    // The car made again just as the old one went: the old one is gone by the next frame, so this is it after all.
    if (twin && claimed && twin.since === this.#frame - 1 && claimed.frame < this.#frame - 1) {
      this.#drop(twin)
      twin = undefined
    }
    let entry = twin ?? claimed ?? this.#onSpot(car, model) ?? this.#issue(owner, car, model, kind)
    // A named plate stays with the body that wore it last frame, whichever is drawn first now. A street car's number
    // is one car, which changes bodies as it wakes and sleeps.
    const taken = entry.frame === this.#frame || (typeof owner === 'string' && entry.frame === this.#frame - 1)
    if (taken && entry.body !== car.key) entry = this.#issue(null, car, model, kind)
    entry.frame = this.#frame
    entry.body = car.key
    return entry
  }

  /** Writes `SculptedPose.plate`; zeros on a car with bare mounts, which folds its plate away. */
  write(out: Float32Array, at: number, car: PlatedCar, model: string, kind?: PlateKind): void {
    const record = this.wear(car, model, kind)
    for (let i = 0; i < 4; i++) out[at + i] = record ? record.packed[i] : 0
  }

  /** The plate last seen on this parking spot, if its car went out of sight there and was not driven away. */
  #onSpot(car: PlatedCar, model: string): Entry | undefined {
    if (car.cabinSeed === undefined) return undefined
    const old = this.#spots.get(`${model}:${car.cabinSeed}`)
    if (!old || old.body >= 0 || old.frame >= this.#frame - VACATED_AFTER) return undefined
    if (this.#owners.get(old.owner) === old) this.#owners.delete(old.owner)
    old.owner = car.plate ?? car.key
    this.#owners.set(old.owner, old)
    return old
  }

  /** A new record. `owner` null is a body that needs a plate apart from the car it claims to be. */
  #issue(owner: number | string | null, car: PlatedCar, model: string, kind: PlateKind): Entry {
    const wait = this.#found ? 0 : this.#serials.size >= this.#cap * 2 ? 1 : LOOK_AGAIN
    if (this.#serials.size >= this.#cap && this.#frame >= this.#lookedAt + wait) this.#forget()
    const spot = owner !== null && car.cabinSeed !== undefined ? `${model}:${car.cabinSeed}` : null
    const name = owner === null ? car.key : car.cabinSeed ?? (typeof owner === 'number' ? owner : hashText(owner))
    const seed = mix(name | 0, hashText(model))
    const roll = dice(seed)
    let serial = plateSerial(kind, roll)
    while (this.#serials.has(serial)) serial = plateSerial(kind, roll)

    const now = this.#today()
    const thisMonth = now.getMonth() + 1
    // Valid for up to a year ahead; one in twenty-five is a month or two behind.
    let month = 1 + roll(12)
    let year = now.getFullYear() + (month < thisMonth ? 1 : 0)
    if (roll(25) === 0) {
      const late = now.getFullYear() * 12 + now.getMonth() - 1 - roll(3)
      month = late % 12 + 1
      year = Math.floor(late / 12)
    }
    const dirt = (roll(1000) / 1000) ** 2 * 0.75
    const code = [...serial].map((c) => CHARS.indexOf(c))
    const entry: Entry = {
      owner: owner ?? car.key, model, spot, serial, kind, month, year,
      frame: -1,
      body: car.key,
      claim: owner === null ? car.plate ?? car.key : null,
      since: this.#frame,
      packed: [
        code[0] | code[1] << 6 | code[2] << 12 | code[3] << 18,
        code[4] | code[5] << 6 | code[6] << 12 | (kind === 'exempt' ? 1 : 0) << 18,
        month | (year % 100) << 4 | roll(1 << 14) << 10,
        1 + dirt,
      ],
    }
    this.#serials.set(serial, entry)
    if (owner === null) this.#twins.set(car.key, entry)
    else this.#owners.set(owner, entry)
    if (spot) this.#spots.set(spot, entry)
    return entry
  }

  #drop(e: Entry): void {
    this.#serials.delete(e.serial)
    if (this.#owners.get(e.owner) === e) this.#owners.delete(e.owner)
    if (this.#twins.get(e.body) === e) this.#twins.delete(e.body)
    if (e.spot && this.#spots.get(e.spot) === e) this.#spots.delete(e.spot)
  }

  /**
   * Frees the serials of cars long out of sight, the oldest first. Nothing seen in the last two minutes goes, unless
   * there are twice the records there should be: then any car not in view may.
   */
  #forget(): void {
    const before = this.#frame - (this.#serials.size >= this.#cap * 2 ? 1 : FORGET_AFTER)
    const old = [...this.#serials.values()].filter((e) => e.frame < before).sort((a, b) => a.frame - b.frame)
    for (const e of old.slice(0, Math.max(1, this.#cap >> 2))) this.#drop(e)
    this.#lookedAt = this.#frame
    this.#found = old.length > 0
  }
}

/** The page's one register: the street, its reflections and the podium all draw from it. */
export const plates = new PlateRegister()
