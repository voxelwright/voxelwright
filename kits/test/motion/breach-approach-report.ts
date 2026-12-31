// World cells (10/m). The two faces are boundaries, not cell centres.
import { breachBand } from './breach-path.ts'

type Point = [number, number, number]
export type Approach = { target: Point; start: Point; sign: number }
export type Volume = { low: Point; size: Point; rows: string[] }
export type Step = {
  ms: number; tickBefore: number; substeps: number; simSeconds: number
  at: Point | null; speed: number | null; displayed: number | null; groundedFeet: number | null
}
type Run = {
  start: Point; startTick: number; endTick: number; fireTick: number | null
  steps: Step[]; reverse: number | null; fireMs: number | null; blastMs: number | null
  fired: number; blasts: number; launched: boolean; strikes: { at?: Point }[]; lostInput: boolean
}

// SF desktop accepts up to 100 ms. Fractional time carries to the next
// answer, so only completed 120 Hz substeps give the rigid body's travel time.
function continuous(step: Step, previous: Point | null, tick: number) {
  const { at, substeps, simSeconds, groundedFeet } = step
  if (!previous || !at || !Number.isFinite(step.ms) || !Number.isFinite(step.speed)) return false
  if (groundedFeet !== 0 && groundedFeet !== 1) return false
  if (!Number.isSafeInteger(tick) || tick < 0 || step.tickBefore !== tick) return false
  if (!Number.isInteger(substeps) || substeps < 1 || substeps > 12) return false
  if (!Number.isFinite(simSeconds) || simSeconds <= 0 || simSeconds > 0.100001 ||
      Math.abs(simSeconds * 120 - substeps) > 1.00001) return false
  // ON_FOOT tops out at 70 cells/s. Allow a shove up to the 15 cells/s
  // reel threshold and 1/8 cell for two world-space f32 endpoints in SF.
  return Math.hypot(at[0] - previous[0], at[1] - previous[1], at[2] - previous[2]) <= 85 * substeps / 120 + 0.125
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
function passage(leg: Step[], sign: number, { front, far }: { front: number; far: number },
  backwards: boolean, startZ: number, intact: boolean) {
  const speed = (step: Step) => step.speed! * (backwards ? -1 : 1)
  const zone = leg.filter(s => s.at && Number.isFinite(s.speed) &&
    sign * (s.at[0] - front) >= -10 && sign * (s.at[0] - far) <= 10)
  if (!zone.length) return null
  const slowest = zone.reduce((low, s) => speed(s) < speed(low) ? s : low)
  const firstBelowRun = zone.find(s => speed(s) < 40) ?? null
  const belowWalk = zone.filter(s => speed(s) < 10)
  // Attribute each batch to its endpoint. Recovery may be beyond the zone,
  // but only a later reply on this leg can establish it.
  const endTick = (s: Step) => s.tickBefore + s.substeps
  const recovered = intact && firstBelowRun && leg.find(s => s.tickBefore >= endTick(firstBelowRun) && speed(s) >= 40)
  const outside = leg.at(backwards ? -1 : 0)?.at
  const inside = leg.at(backwards ? 0 : -1)?.at
  return {
    coversZone: !!outside && !!inside && sign * (outside[0] - front) <= -10 && sign * (inside[0] - far) >= 10,
    slowest, minMps: speed(slowest) / 10,
    firstBelowRun, firstBelowWalk: belowWalk[0] ?? null,
    belowWalkMs: intact ? belowWalk.reduce((ticks, s) => ticks + s.substeps, 0) * 1000 / 120 : null,
    recoveryMs: firstBelowRun && recovered ? (endTick(recovered) - endTick(firstBelowRun)) * 1000 / 120 : null,
    peakLateralM: Math.max(...zone.map(s => Math.abs(s.at![2] - startZ))) / 10,
    groundedSamples: zone.filter(s => s.groundedFeet === 1).length, samples: zone.length,
  }
}

export function report(setup: Approach, run: Run, before: Volume, after: Volume, pageErrors: number) {
  const { sign, target: [x], start: [, , z] } = setup
  const { steps, fireMs, blastMs, reverse, strikes } = run
  const strike = strikes.length === 1 && strikes[0].at
  const wall = strike && storefront(setup, before)[strike[1]]
  const limit = 'The later volume is taken at the end of travel and can include settlement.'
  if (!strike || !wall || Math.abs(strike[0] - x) > 9 || Math.abs(strike[0] - wall.front) > 2 || Math.abs(strike[2] - z) > 4)
    return { trip: false, sprint: false, reasons: ['No single strike on the intended storefront'], limit }

  if (Array.from(steps).some(step => !step))
    return { trip: false, sprint: false, reasons: ['Missing solver reply'], limit }

  const { front, far, band } = wall
  const original = lookup(before), later = lookup(after)
  // Leave every sample available for diagnostics. Never interpolate a
  // crossing across an unaccounted interval, even during a standstill.
  const path = steps.map((step, i) => {
    const prev = steps[i - 1]
    const tick = prev ? prev.tickBefore + prev.substeps : run.startTick
    return step.ms >= (prev?.ms ?? 0) && continuous(step, prev ? prev.at : run.start, tick) ? step.at : null
  })
  // Share the last solver reply before the key change between both legs.
  const turn = reverse ?? steps.length, backFrom = reverse === null ? steps.length : reverse - 1
  const inward = steps.slice(0, turn), outward = steps.slice(backFrom)
  const forward = breachBand(path.slice(0, turn), sign > 0 ? '+x' : '-x', band, original, later)
  const back = breachBand(path.slice(backFrom), sign > 0 ? '-x' : '+x', band.toReversed(), original, later)
  const inside = inward.find(s => s.at && sign * (s.at[0] - far) >= 20)
  const outside = inside && outward.find(s => s.ms > inside.ms && s.at && sign * (s.at[0] - front) <= -10)
  const arrival = inward.find(s => s.at && sign * (s.at[0] - front) >= -2)
  const shot = run.fired === 1 && run.blasts === 1 && run.launched && fireMs !== null && blastMs !== null &&
    fireMs <= blastMs && arrival && blastMs <= arrival.ms
  const reasons: string[] = []
  if (!shot) reasons.push('Unconfirmed or late rocket')
  const last = steps.at(-1)
  const intact = !!last && last.tickBefore + last.substeps === run.endTick && !path.includes(null)
  if (!intact) reasons.push('Missing or discontinuous solver evidence')
  const firing = fireMs === null ? undefined : inward.findLast(s => s.ms <= fireMs)
  if (fireMs === null || !firing?.at || firing.tickBefore + firing.substeps !== run.fireTick ||
      (firing.speed ?? 0) < 60 || fireMs - firing.ms > 100)
    reasons.push('No forward sprint of at least 6 m/s at fire')
  if (run.lostInput) reasons.push('Lost held input')
  if (pageErrors) reasons.push('Page error')
  if (!inside) reasons.push('Did not reach two metres inside')
  else if (!outside) reasons.push('Did not return one metre outside')
  if (forward.outcome !== 'cleared') reasons.push('Inward ' + forward.outcome)
  if (back.outcome !== 'cleared') reasons.push('Outward ' + back.outcome)
  const entry = passage(inward, sign, wall, false, run.start[2], intact)
  const exit = passage(outward, sign, wall, true, run.start[2], intact)
  const trip = reasons.length === 0
  const sprint = trip && [entry, exit].every(p => p?.coversZone && p.minMps >= 4)
  return { trip, sprint, reasons, limit, wall, insideMs: inside?.ms ?? null, outsideMs: outside?.ms ?? null, forward, back, entry, exit }
}
