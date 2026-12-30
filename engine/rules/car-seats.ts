// @ts-nocheck
// The seats of a car by name (#2447): which a living thing has, and where the feet of whoever sits in each go. The
// world's process and the pages both ask here, so everyone puts the same person in the same seat.
//
// A record says where its seats are and not what they are called, and no two makers list them alike (a car's rear pair
// comes after its front one, a boat's rows run from the stern). So the names go by where a seat is beside the first,
// which is the driver's: `front` is next to it, `rearLeft` and `rearRight` are the ends of the nearest row behind it.
// Places are cells from the thing's low corner, as the record's `seats` are.

import type { CarRadio } from '../page/link.ts'

/** Seconds without a position before both the world and the door release a page's seat. */
export const PAGE_STAYS = 5

/** Every seat that has a name. The first is whoever steers. */
export const SEATS = ['driver', 'front', 'rearLeft', 'rearRight']

/** Which way a thing's front points in its own cells, by its motor's `front`. */
const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
/** Seats this near along the car are one row; nearer across than `APART`, two people would sit in each other (cells). */
const ROW = 6, APART = 4
/** A car this long, wide and high has a seat beside the driver when its record names none, and from this long and high a row behind (cells). */
const TWO = [34, 14, 9], FOUR = [44, 14]
/** Where they are then: the front row behind the middle and the rear row behind that, how far off the middle line, and how high over the car's floor. */
const FRONT_ROW = 0.5, REAR_ROW = 9.5, OFF = 0.19, HIGH = 0.3

const dot = (a: number[], b: readonly number[] | number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/**
 * The named seats of a living thing: `{seat, n, at}`, the driver's first. `n` is its place in the record's own list, or
 * past the end of it for a seat worked out from the size.
 * @param {{ scheme?: string, seats?: readonly (readonly number[])[], size?: readonly number[], motor?: { front?: number } }} of
 * @returns {{ seat: string, n: number, at: [number, number, number] }[]}
 */
export function seatsOf(of: { scheme?: string; seats?: readonly (readonly number[])[]; size?: readonly number[]; motor?: { front?: number } }): { seat: string; n: number; at: [number, number, number] }[] {
  const size = of.size, kept = of.seats ?? [], front = FRONTS[of.motor?.front ?? 0] ?? FRONTS[0], right = [-front[2], 0, front[0]]
  if (!size) return [{ seat: 'driver', n: 0, at: [0, 0, 0] }]
  const middle = [size[0] / 2, size[1] / 2, size[2] / 2]
  const long = Math.abs(dot(front, size)), wide = Math.abs(dot(right, size)), high = size[1], car = (of.scheme ?? 'drive') === 'drive'
  const at = (ahead: number, across: number, up: number) => [middle[0] + front[0] * ahead + right[0] * across, up, middle[2] + front[2] * ahead + right[2] * across]
  const roomy = car && long >= TWO[0] && wide >= TWO[1] && high >= TWO[2]
  const all = kept.map((p, n) => ({ n, at: [p[0], p[1], p[2]] }))
  if (!all.length) {
    if (!roomy) return [{ seat: 'driver', n: 0, at: [middle[0], middle[1] - 3, middle[2]] }]
    const up = high * HIGH, off = wide * OFF, ahead = FRONT_ROW
    all.push({ n: 0, at: at(ahead, -off, up) }, { n: 1, at: at(ahead, off, up) })
    if (long >= FOUR[0] && high >= FOUR[1]) all.push({ n: 2, at: at(ahead - REAR_ROW, -off, up) }, { n: 3, at: at(ahead - REAR_ROW, off, up) })
  }
  const driver = all[0], out = [{ seat: 'driver', ...driver }]
  // One seat, to one side of a car: the other side has one too.
  if (all.length === 1 && roomy) {
    const across = dot([driver.at[0] - middle[0], 0, driver.at[2] - middle[2]], right)
    if (Math.abs(across) >= APART / 2) all.push({ n: 1, at: [driver.at[0] - 2 * across * right[0], driver.at[1], driver.at[2] - 2 * across * right[2]] })
  }
  const by = (s: { at: number[] }) => { const d = [s.at[0] - driver.at[0], 0, s.at[2] - driver.at[2]]; return { s, ahead: dot(d, front), across: dot(d, right) } }
  const rest = all.slice(1).map(by)
  const beside = rest.filter((r) => Math.abs(r.ahead) < ROW && Math.abs(r.across) >= APART).sort((a, b) => Math.abs(a.across) - Math.abs(b.across))[0]
  if (beside) out.push({ seat: 'front', ...beside.s })
  const behind = rest.filter((r) => r.ahead <= -ROW).sort((a, b) => b.ahead - a.ahead)
  const row = behind.filter((r) => behind[0].ahead - r.ahead < ROW / 2).sort((a, b) => a.across - b.across)
  if (row.length === 1) {
    const side = dot([row[0].s.at[0] - middle[0], 0, row[0].s.at[2] - middle[2]], right)
    out.push({ seat: side < -1 ? 'rearLeft' : 'rearRight', ...row[0].s })
  } else if (row.length && row[row.length - 1].across - row[0].across >= APART) out.push({ seat: 'rearLeft', ...row[0].s }, { seat: 'rearRight', ...row[row.length - 1].s })
  return out
}

/** One seat of a thing by its name, or undefined where it has none of that name. @param {Parameters<typeof seatsOf>[0]} of @param {string} seat */
export const seatOf = (of: Parameters<typeof seatsOf>[0], seat: string) => seatsOf(of).find((s) => s.seat === seat)

/** Which side of the car a seat is got into from: -1 the driver's (left), 1 the other. @param {string} seat */
export const sideOf = (seat: string) => (seat === 'driver' || seat === 'rearLeft' ? -1 : 1)

/** Where the rear pair of a car with rear doors goes when its record has only the front one: behind each front seat, a little higher (cells). */
const REAR_UP = 0.35
/**
 * The seats a maker writes into a car's record: its own, and behind two front ones the rear pair of a model with rear doors.
 * @param {Parameters<typeof seatsOf>[0]} of @param {boolean} rearDoors
 * @returns {[number, number, number][] | undefined}
 */
export function recordSeats(of: Parameters<typeof seatsOf>[0], rearDoors: boolean): [number, number, number][] | undefined {
  const kept = (of.seats ?? []).slice(0, 8).map((p) => /** @type {[number, number, number]} */ ([p[0], p[1], p[2]]))
  // A car that says nothing of its seats has those its size has room for.
  if (!kept.length) { const all = seatsOf(of); return all.length > 1 ? all.map((s) => s.at) : undefined }
  const front = FRONTS[of.motor?.front ?? 0] ?? FRONTS[0]
  if (rearDoors && kept.length === 2 && seatOf(of, 'front')) for (const p of [kept[0], kept[1]]) kept.push([p[0] - front[0] * REAR_ROW, p[1] + REAR_UP, p[2] - front[2] * REAR_ROW])
  return kept
}

/**
 * What a car's radio plays, as its driver's page says it to the others in the car: the station's id, which of its tracks,
 * and when that track began on the server's clock (ms), so that every page is in the same bar. Null where it is not that.
 * @param {unknown} v @returns {{ station: string, track: number, from: number } | null}
 */
export function radioOf(v: CarRadio | undefined): { station: string; track: number; from: number } | null {
  if (!v || typeof v !== 'object') return null
  const { station, track, from } = /** @type {{ station?: unknown, track?: unknown, from?: unknown }} */ (v)
  return typeof station === 'string' && /^[a-z0-9][a-z0-9-]{0,23}$/.test(station) && Number.isInteger(track) && /** @type {number} */ (track) >= 0 && /** @type {number} */ (track) < 1000 && Number.isSafeInteger(from)
    ? { station, track: /** @type {number} */ (track), from: /** @type {number} */ (from) } : null
}

/** How near a car's body someone must be to take a passenger seat, and how fast it may go meanwhile (cells, cells a second). */
export const SEAT_REACH = 45, SEAT_SPEED = 30
/**
 * Whether someone standing at `from` is near enough to a car, and it slow enough, to get into a passenger seat.
 * @param {{ size?: readonly number[] }} of @param {{ at: readonly number[] }} pose @param {number} speed @param {readonly number[]} from
 */
export function canBoard(of: { size?: readonly number[] }, pose: { at: readonly number[] }, speed: number, from: readonly number[]) {
  const half = of.size ? Math.hypot(of.size[0], of.size[2]) / 2 : 10
  const flat = Math.hypot(from[0] - pose.at[0], from[2] - pose.at[2])
  if (!(flat <= half + SEAT_REACH && Math.abs(from[1] - pose.at[1]) <= SEAT_REACH)) return 'too far from that seat'
  return Math.abs(speed) <= SEAT_SPEED ? '' : 'too fast for a seat to be taken'
}
