// World cells (10/m). The two faces are boundaries, not cell centres.
import { breachBand } from '../../kits/test/motion/breach-path.ts'

type Point = [number, number, number]
export type Approach = { target: Point; start: Point; sign: number }
export type Volume = { low: Point; size: Point; rows: string[] }
export type Step = { ms: number; at: Point | null; speed: number | null; displayed: number | null; groundedFeet: number | null }
type Run = {
  steps: Step[]; reverse: number | null; fireMs: number | null; blastMs: number | null
  fired: number; blasts: number; launched: boolean; strikes: { at?: Point }[]; lostInput: boolean
}

export function lookup({ low: [x, y, z], size: [width, height, depth], rows }: Volume) {
  return (i: number, j: number, k: number) => {
    if (i < x || i >= x + width || j < y || j >= y + height || k < z || k >= z + depth) return null
    const cell = rows[(k - z) * height + j - y]?.[i - x]
    if (!cell || !/[0-9a-v]/.test(cell)) return null
    const value = parseInt(cell, 32)
    return { material: value & 15, solid: Boolean(value & 16) }
  }
}

// Freeze the possible shot lines before launch. The recorder gives the
// rounded impact height during play. Two extra planes cover facade steps.
export function storefront({ target: [x, y], start: [, , z], sign }: Approach, before: Volume) {
  if (Math.abs(sign) !== 1) throw RangeError('Expected a storefront facing along x')
  const cell = lookup(before)
  const walls: Record<number, { front: number; far: number; band: number[] }> = {}
  for (let h = y - 9; h <= y + 9; h++) {
    let i = x - 9 * sign
    while (Math.abs(i - x) <= 9 && cell(i, h, z)?.material === 0) i += sign
    if (Math.abs(i - x) > 9 || !cell(i, h, z)?.solid || cell(i - sign, h, z)?.material !== 0) continue
    const first = i
    while (cell(i, h, z)?.solid) i += sign
    if (cell(i, h, z)?.material !== 0) continue // clipped or unknown thickness
    const front = first + (sign < 0 ? 1 : 0), n = Math.abs(i - first)
    walls[h] = { front, far: front + sign * n, band: Array.from({ length: n + 4 }, (_, j) => first + sign * (j - 2)) }
  }
  return walls
}

// The motor reports speed along the runner's heading, including negative
// speeds while backing up. Keep each original sample and its contacts.
function passage(leg: Step[], sign: number, front: number, far: number, backwards: boolean) {
  const speed = (step: Step) => step.speed! * (backwards ? -1 : 1)
  const zone = leg.filter(s => s.at && s.speed !== null &&
    sign * (s.at[0] - front) >= -10 && sign * (s.at[0] - far) <= 10)
  if (!zone.length) return null
  const slowest = zone.reduce((low, s) => speed(s) < speed(low) ? s : low)
  return {
    slowest, minMps: speed(slowest) / 10,
    firstBelowRun: zone.find(s => speed(s) < 40) ?? null,
    firstBelowWalk: zone.find(s => speed(s) < 10) ?? null,
  }
}

export function report(setup: Approach, run: Run, before: Volume, after: Volume, pageErrors: number) {
  const { sign, target: [x], start: [, , z] } = setup
  const { steps, fireMs, blastMs, reverse, strikes } = run
  const strike = strikes.length === 1 && strikes[0].at
  const wall = strike && storefront(setup, before)[strike[1]]
  const limit = 'The later volume is taken at the end of travel and can include settlement.'
  if (!strike || !wall || Math.abs(strike[0] - x) > 9 || Math.abs(strike[0] - wall.front) > 2 || Math.abs(strike[2] - z) > 4)
    return { trip: false, reasons: ['No single strike on the intended storefront'], limit }

  const { front, far, band } = wall
  const original = lookup(before), later = lookup(after)
  // Split at the last solver reply before the key change. Include that
  // point in both legs so no interval disappears at the turn.
  const inward = steps.slice(0, reverse ?? steps.length)
  const outward = reverse === null ? [] : steps.slice(reverse - 1)
  const feet = (step: Step) => step.at
  const forward = breachBand(inward.map(feet), sign > 0 ? '+x' : '-x', band, original, later)
  const back = breachBand(outward.map(feet), sign > 0 ? '-x' : '+x', band.toReversed(), original, later)
  const inside = inward.find(s => s.at && sign * (s.at[0] - far) >= 20)
  const outside = inside && outward.find(s => s.ms > inside.ms && s.at && sign * (s.at[0] - front) <= -10)
  const arrival = inward.find(s => s.at && sign * (s.at[0] - front) >= -2)
  const shot = run.fired === 1 && run.blasts === 1 && run.launched && fireMs !== null && blastMs !== null &&
    fireMs <= blastMs && arrival && blastMs <= arrival.ms
  const reasons: string[] = []
  if (!shot) reasons.push('Unconfirmed or late rocket')
  if (run.lostInput) reasons.push('Lost held input')
  if (pageErrors) reasons.push('Page error')
  if (!inside) reasons.push('Did not reach two metres inside')
  else if (!outside) reasons.push('Did not return one metre outside')
  if (forward.outcome !== 'cleared') reasons.push('Inward ' + forward.outcome)
  if (back.outcome !== 'cleared') reasons.push('Outward ' + back.outcome)
  const entry = passage(inward, sign, front, far, false)
  const exit = passage(outward, sign, front, far, true)
  return { trip: reasons.length === 0, reasons, limit, wall, insideMs: inside?.ms ?? null, outsideMs: outside?.ms ?? null, forward, back, entry, exit }
}
