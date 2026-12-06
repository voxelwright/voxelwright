// B4, a duplicate feature on the baked output (#584): two handle-like recesses on one door side where the other side
// has one. The source gate (`sf/source-gate.mjs`) reads this off the source GLB's side views; this runs the same method
// (`findHandles`: a door-handle sized bump in the side view's normal field) on the baked shell: its triangles posed into
// the source gate's frame and drawn into its five views by the same `gate_raster` (core.wasm). The baked car has its own
// frame, so three of the source's numbers are the bake's own (`BAKED_LIMITS`, measured on the eight bakes):
//   - the band's height runs from .33 of the body, not .40: the patrol's handle centre sits at .41 and the source's edge
//     cut it, so its second handle was never counted;
//   - the band stops at the front door's front edge (the bake's door parts 5-8): the cowl and mirror seat beside it read
//     as a handle;
//   - a handle's blob fills at least a third of its box (`MIN_FILL`): the bake's handles read .37-.68 (the Steiner's thin
//     6.4 x 1.3 ones .60, the Patrol's 9.5 x 3.1 .44), a streak of belt line that passes the size test reads .27.
// A side has at most one bump per door (the bake's door parts on that side, a coupe's one, a hatchback's two). The source
// gate's mirror rule is not used: a handle merged into a belt line is missed on one side and the other is not a fault.
// Needs core.wasm (`npm run core`); without it, or on a bake with no door parts, the gate is `unmeasured`, never a pass.
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { GATE_LIMITS, doorBand, findHandles, poseSource, rasterSource } from '../source-gate.mjs'
import { readBake } from './hms-read.mjs'
import { gateOutPath, shellTriangles } from './shell.mjs'

/** Fine cells per record unit (a voxel is 4 fine cells: `looks[].per`). */
const FINE_PER_VOXEL = 4
/** Points round each pseudo wheel outline. */
const WHEEL_POINTS = 24

/**
 * The shell as the source gate's body, and the four wheels from the record's feet as outlines the source gate's
 * `measureWheel` reads. `null` where the record has no four wheel feet (the gate then falls back to the middle half).
 */
export function bakedAsSource(mesh, record) {
  const keep = shellTriangles(mesh), idx = []
  for (let t = 0; t < mesh.triangles; t++) if (keep[t]) idx.push(mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2])
  const feet = record.motor?.feet ?? [], radius = (record.heroWheels?.[0]?.radius ?? 0) * FINE_PER_VOXEL
  const wheels = feet.length === 4 && radius > 0 ? feet.map((f, i) => {
    const [x, y, z] = f.at.map((v) => v * FINE_PER_VOXEL), p = new Float32Array(WHEEL_POINTS * 3)
    for (let k = 0; k < WHEEL_POINTS; k++) p.set([x + Math.cos((k / WHEEL_POINTS) * 2 * Math.PI) * radius, y + Math.sin((k / WHEEL_POINTS) * 2 * Math.PI) * radius, z], k * 3)
    return { tag: `w${i}`, positions: p }
  }) : []
  return { body: { positions: mesh.positions, normals: mesh.normals, uvs: mesh.uvs, indices: Uint32Array.from(idx) }, wheels }
}

/** Door parts of the exterior (HERO_PART_ID DOOR_FL..DOOR_RR). */
const DOOR_PARTS = [5, 6, 7, 8]
/** The source gate's limits with the bake's own band height and handle size (see the header). */
export const BAKED_LIMITS = Object.freeze({
  ...GATE_LIMITS.features,
  band: Object.freeze([0.33, 0.65]),
})
/** The least share of its box a handle's blob fills. */
export const MIN_FILL = 0.33

/** How many door parts each side has, and the posed x of the front edge of the frontmost door. */
export function doorSpan(mesh, body, posed, shell) {
  const s = posed.cellsPerUnit, P = mesh.positions
  const v0 = body.indices[0] * 3, offX = posed.body.positions[v0] - P[v0] * s
  let z0 = Infinity, z1 = -Infinity
  for (let t = 0; t < mesh.triangles; t++) if (shell[t]) for (let k = 0; k < 3; k++) { const z = P[mesh.indices[t * 3 + k] * 3 + 2]; if (z < z0) z0 = z; if (z > z1) z1 = z }
  const mid = (z0 + z1) / 2, parts = { right: new Set(), left: new Set() }
  let front = -Infinity
  for (let t = 0; t < mesh.triangles; t++) {
    if (!shell[t] || !DOOR_PARTS.includes(mesh.triPart[t])) continue
    const i = mesh.indices[t * 3]
    parts[P[i * 3 + 2] > mid ? 'right' : 'left'].add(mesh.triPart[t])
    for (let k = 0; k < 3; k++) front = Math.max(front, P[mesh.indices[t * 3 + k] * 3] * s + offX)
  }
  return { doors: { right: parts.right.size, left: parts.left.size }, front }
}

/**
 * The handle-sized bumps on a baked car's two sides: `{ faults, handles: { right, left }, doors: { right, left } }`, where
 * `handles` lists `{ x, y, w, h, area }` (posed cells) and `faults` the sides with more bumps than doors.
 */
export async function measureHandles(mesh, record, { debug = null } = {}) {
  const source = bakedAsSource(mesh, record), posed = poseSource(source)
  const { doors, front } = doorSpan(mesh, source.body, posed, shellTriangles(mesh))
  if (!doors.right || !doors.left) return { faults: [], handles: null, doors, unmeasured: 'the bake has no door parts (HERO_PART_ID 5-8) on both sides' }
  const views = await rasterSource(posed)
  const band = doorBand(posed, BAKED_LIMITS)
  band.x1 = Math.min(band.x1, front)
  const found = await findHandles(views, band, { debug }, BAKED_LIMITS)
  const handles = Object.fromEntries(Object.entries(found).map(([side, list]) => [side, list.filter((h) => h.area / (h.w * h.h) >= MIN_FILL)]))
  const faults = []
  for (const side of ['right', 'left']) {
    if (handles[side].length > doors[side]) faults.push(`${handles[side].length} handle-sized bumps on the ${side} side for ${doors[side]} door${doors[side] === 1 ? '' : 's'}: ${handles[side].map((h) => `x ${h.x}, y ${h.y}`).join('; ')}`)
  }
  return { faults, handles, doors }
}

export const gate = {
  id: 'door-handles',
  defects: ['B4'],
  reads: 'bake',
  async run({ id, bakeDir }) {
    const bake = readBake(bakeDir, id)
    const limit = { handlesPerDoor: 1, handle: BAKED_LIMITS.handle, minFill: MIN_FILL, band: BAKED_LIMITS.band }
    if (!bake) return { status: 'unmeasured', measure: null, limit, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    let r
    try { r = await measureHandles(bake.mesh, bake.record) } catch (e) { return { status: 'unmeasured', measure: null, limit, where: null, note: `the source gate's raster is not available: ${e.message}` } }
    if (r.unmeasured) return { status: 'unmeasured', measure: null, limit, where: null, note: r.unmeasured }
    const measure = { right: r.handles.right.map((h) => [h.x, h.y]), left: r.handles.left.map((h) => [h.x, h.y]), doors: r.doors }
    if (!r.faults.length) return { status: 'pass', measure, limit, where: null, note: '' }
    const dir = join(dirname(await gateOutPath('x')), `door-handles-${id}`)
    mkdirSync(dir, { recursive: true })
    await measureHandles(bake.mesh, bake.record, { debug: dir })
    return { status: 'fail', measure, limit, where: join(dir, r.handles.left.length > r.handles.right.length ? 'features-left.png' : 'features-right.png'), note: r.faults.join('; ') }
  },
}
