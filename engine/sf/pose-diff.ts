// @ts-nocheck
// Compares one shot's camera in two workbench runs (#584), usually the same shot on two hosts:
//   node sf/pose-diff.ts <manifestA.json> <manifestB.json> [shot=driver-seat]
// A shot depends on the car and its spec alone, so the eye, its angles and its lens must agree to within a hair
// whatever the viewport, pixel ratio or GPU; exit 1 when they do not. The viewports are printed, not compared.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tiltAngle } from '../page/workbench-camera.ts'

/** The most the eye may differ (metres), its angles (radians) and its lens (degrees). */
export const POSE_TOLERANCE = Object.freeze({ metres: 0.02, radians: 0.002, degrees: 0.01 })

const KEYS = [['x', 'metres'], ['y', 'metres'], ['z', 'metres'], ['yaw', 'radians'], ['pitch', 'radians'], ['fov', 'degrees']]

/** `{ ok, deltas, problems }` for shot `name` in two manifests' parsed contents. */
export function comparePoses(a, b, name = 'driver-seat') {
  const pick = (m) => (m?.shots ?? []).find((s: { name: string }) => s.name === name)
  const [sa, sb] = [pick(a), pick(b)]
  const problems: string[] = []
  for (const [label, s] of [['A', sa], ['B', sb]]) if (!s?.camera) problems.push(`run ${label} has no recorded camera for "${name}"`)
  if (problems.length) return { ok: false, deltas: {}, problems }
  const deltas = {}
  for (const [k, unit] of KEYS) {
    let d = Math.abs(sa.camera[k] - sb.camera[k])
    if (k === 'yaw') d = Math.min(d % (2 * Math.PI), 2 * Math.PI - (d % (2 * Math.PI)))
    deltas[k] = d
    if (!(d <= POSE_TOLERANCE[unit])) problems.push(`${k} differs by ${d.toPrecision(3)} ${unit} (limit ${POSE_TOLERANCE[unit]})`)
  }
  // The car's tilt turns the whole picture in the seat: two hosts that agree on the eye and not on this are framed differently.
  deltas.tilt = tiltAngle(sa.camera.tilt, sb.camera.tilt)
  if (!(deltas.tilt <= POSE_TOLERANCE.radians)) problems.push(`tilt differs by ${deltas.tilt.toPrecision(3)} radians (limit ${POSE_TOLERANCE.radians})`)
  return { ok: problems.length === 0, deltas, problems, viewports: [sa.camera.viewport ?? null, sb.camera.viewport ?? null] }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [fa, fb, name] = process.argv.slice(2)
  if (!fa || !fb) throw new Error('usage: node sf/pose-diff.ts <manifestA.json> <manifestB.json> [shot]')
  const r = comparePoses(JSON.parse(readFileSync(fa, 'utf8')), JSON.parse(readFileSync(fb, 'utf8')), name)
  console.log(JSON.stringify(r, null, 2))
  process.exitCode = r.ok ? 0 : 1
}
