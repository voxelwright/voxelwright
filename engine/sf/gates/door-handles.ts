// B4, a duplicate feature on the baked output (#584): two handle-like recesses on one door side where the other side
// has one. The source gate (`sf/source-gate.ts`) reads this off the source GLB's side views; this runs the same method
// (`findHandles`: a door-handle sized bump in the side view's normal field) on the baked shell: its triangles posed into
// the source gate's frame and drawn into its five views by the same `gate_raster` (core.wasm). The baked car has its own
// frame, so three of the source's numbers are the bake's own (`BAKED_LIMITS`, measured on the eight bakes):
//   - the band's height runs from .33 of the body, not .40: the patrol's handle centre sits at .41 and the source's edge
//     cut it, so its second handle was never counted; it reaches back to the rearmost door's rear edge, since the Rove's
//     rear-door handle sits behind the rear wheel's band;
//   - the band stops at the front door's front edge (the bake's door parts 5-8): the cowl and mirror seat beside it read
//     as a handle;
//   - a handle's blob fills at least a third of its box (`MIN_FILL`): the bake's handles read .37-.68 (the Steiner's thin
//     6.4 x 1.3 ones .60, the Patrol's 9.5 x 3.1 .44), a streak of belt line that passes the size test reads .27 (the
//     patrol's left beltline at x 76, y 41, 13.8 x 2.5: a thin streak along the glass edge, not a recess).
// A door has at most one bump (a handle is assigned to the door part whose box holds it) and a side at most one per door
// (a bump outside every door box counts against its side), so two handles on a four-door car's front door fail. The source
// gate's mirror rule is not used: a handle merged into a belt line is missed on one side and the other is not a fault.
// Needs core.wasm (`npm run core`); without it, or on a bake with no door parts, the gate is `unmeasured`, never a pass.
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { GATE_LIMITS, doorBand, findHandles, poseSource, rasterSource } from '../source-gate.ts'
import type { HandleBump } from '../source-gate.ts'
import { readBake } from './hms-read.ts'
import { gateOutPath, shellTriangles } from './shell.ts'
import type { BakedCarRecord, HmsMesh, PosedCar, SplitCar, SplitWheel } from '../shapes.ts'
import type { CarSide } from './paint-view.ts'
import type { Gate } from './run.ts'

/** Fine cells per record unit (a voxel is 4 fine cells: `looks[].per`). */
const FINE_PER_VOXEL = 4
/** Points round each pseudo wheel outline. */
const WHEEL_POINTS = 24

/**
 * The shell as the source gate's body, and the four wheels from the record's feet as outlines the source gate's
 * `measureWheel` reads. `null` where the record has no four wheel feet (the gate then falls back to the middle half).
 */
export function bakedAsSource(mesh: HmsMesh, record: Pick<BakedCarRecord, 'motor' | 'heroWheels'>): Pick<SplitCar, 'body' | 'wheels'> {
  const keep = shellTriangles(mesh), idx: number[] = []
  for (let t = 0; t < mesh.triangles; t++) if (keep[t]) idx.push(mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2])
  const feet = record.motor?.feet ?? [], radius = (record.heroWheels?.[0]?.radius ?? 0) * FINE_PER_VOXEL
  const wheels: SplitWheel[] = feet.length === 4 && radius > 0 ? feet.map((f, i) => {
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
  band: Object.freeze([0.33, 0.65] as const),
})
/** The least share of its box a handle's blob fills. */
export const MIN_FILL = 0.33

/** A door on one side: its part, and where it is along. Posed cells. */
export interface DoorBox { part: number; x0: number; x1: number }
/** Posed cells. Without a door `front` and `rear` are not finite. */
export interface DoorSpan { doors: Record<CarSide, DoorBox[]>; front: number; rear: number }

/** Each side's door boxes in the posed frame, `{ right: [{ part, x0, x1 }], left: [...] }` from the bake's door parts, and the frontmost door edge. */
export function doorSpan(mesh: HmsMesh, body: Pick<SplitCar['body'], 'indices'>, posed: Pick<PosedCar, 'cellsPerUnit' | 'body'>, shell: ArrayLike<number>): DoorSpan {
  const s = posed.cellsPerUnit, P = mesh.positions
  const v0 = body.indices[0] * 3, offX = posed.body.positions[v0] - P[v0] * s
  let z0 = Infinity, z1 = -Infinity
  for (let t = 0; t < mesh.triangles; t++) if (shell[t]) for (let k = 0; k < 3; k++) { const z = P[mesh.indices[t * 3 + k] * 3 + 2]; if (z < z0) z0 = z; if (z > z1) z1 = z }
  const mid = (z0 + z1) / 2, boxes = { right: new Map<number, DoorBox>(), left: new Map<number, DoorBox>() }
  for (let t = 0; t < mesh.triangles; t++) {
    const part = mesh.triPart[t]
    if (!shell[t] || !DOOR_PARTS.includes(part)) continue
    const side = P[mesh.indices[t * 3] * 3 + 2] > mid ? 'right' : 'left'
    let b = boxes[side].get(part)
    if (!b) boxes[side].set(part, b = { part, x0: Infinity, x1: -Infinity })
    for (let k = 0; k < 3; k++) { const x = P[mesh.indices[t * 3 + k] * 3] * s + offX; if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x }
  }
  const doors = { right: [...boxes.right.values()], left: [...boxes.left.values()] }
  const all = [...doors.right, ...doors.left]
  return { doors, front: Math.max(...all.map((d) => d.x1)), rear: Math.min(...all.map((d) => d.x0)) }
}

/** `door` is the part whose box holds it. */
export interface BakedHandle extends HandleBump { door: number | null }
/** How many doors a side has. */
export type DoorCounts = Record<CarSide, number>
/** The bumps of both sides, or why there are none to read. That reason is never empty, so a test of it tells the two apart. */
export type HandleMeasure =
  | { faults: string[]; handles: Record<CarSide, BakedHandle[]>; doors: DoorCounts; unmeasured?: undefined }
  | { faults: string[]; handles: null; doors: DoorCounts; unmeasured: `the bake has ${string}` }

/**
 * The handle-sized bumps on a baked car's two sides: `{ faults, handles: { right, left }, doors: { right, left } }`, where
 * `handles` lists `{ x, y, w, h, area, door }` (posed cells; `door` the part whose box holds it, else null) and `faults`
 * the doors with more than one and the sides with more bumps than doors.
 */
export async function measureHandles(mesh: HmsMesh, record: Pick<BakedCarRecord, 'motor' | 'heroWheels'>, { debug = null }: { debug?: string | null } = {}): Promise<HandleMeasure> {
  const source = bakedAsSource(mesh, record), posed = poseSource(source)
  const { doors, front, rear } = doorSpan(mesh, source.body, posed, shellTriangles(mesh))
  if (!doors.right.length || !doors.left.length) return { faults: [], handles: null, doors: { right: doors.right.length, left: doors.left.length }, unmeasured: 'the bake has no door parts (HERO_PART_ID 5-8) on both sides' }
  const views = await rasterSource(posed)
  const band = doorBand(posed, BAKED_LIMITS)
  band.x0 = Math.min(band.x0, rear)
  band.x1 = Math.min(band.x1, front)
  const found = await findHandles(views, band, { debug }, BAKED_LIMITS)
  // The loop fills in both sides.
  const handles = {} as Record<CarSide, BakedHandle[]>, faults: string[] = []
  for (const side of ['right', 'left'] as const) {
    handles[side] = found[side].filter((h) => h.area / (h.w * h.h) >= MIN_FILL).map((h) => ({ ...h, door: doors[side].find((d) => h.x >= d.x0 && h.x <= d.x1)?.part ?? null }))
    for (const d of doors[side]) {
      const here = handles[side].filter((h) => h.door === d.part)
      if (here.length > 1) faults.push(`${here.length} handle-sized bumps on one door of the ${side} side (part ${d.part}): ${here.map((h) => `x ${h.x}, y ${h.y}`).join('; ')}`)
    }
    if (handles[side].length > doors[side].length) faults.push(`${handles[side].length} handle-sized bumps on the ${side} side for ${doors[side].length} door${doors[side].length === 1 ? '' : 's'}: ${handles[side].map((h) => `x ${h.x}, y ${h.y}`).join('; ')}`)
  }
  return { faults, handles, doors: { right: doors.right.length, left: doors.left.length } }
}

/** Where the bumps of each side are, along and up (posed cells), and how many doors it has. */
export interface HandlePlaces { right: number[][]; left: number[][]; doors: DoorCounts }

export const gate: Gate<'bake', HandlePlaces> = {
  id: 'door-handles',
  defects: ['B4'],
  reads: 'bake',
  // Blocking: fails the old patrol and the old Steiner bakes, both real; the current cars pass.
  blocking: true,
  async run({ id, bakeDir }) {
    const bake = readBake(bakeDir, id)
    const limit = { handlesPerDoor: 1, handle: BAKED_LIMITS.handle, minFill: MIN_FILL, band: BAKED_LIMITS.band }
    if (!bake) return { status: 'unmeasured', measure: null, limit, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    let r: HandleMeasure
    try { r = await measureHandles(bake.mesh, bake.record) } catch (e) { return { status: 'unmeasured', measure: null, limit, where: null, note: `the source gate's raster is not available: ${(e as Error).message}` } }
    if (r.unmeasured) return { status: 'unmeasured', measure: null, limit, where: null, note: r.unmeasured }
    const measure = { right: r.handles.right.map((h) => [h.x, h.y]), left: r.handles.left.map((h) => [h.x, h.y]), doors: r.doors }
    if (!r.faults.length) return { status: 'pass', measure, limit, where: null, note: '' }
    const dir = join(dirname(await gateOutPath('x')), `door-handles-${id}`)
    mkdirSync(dir, { recursive: true })
    await measureHandles(bake.mesh, bake.record, { debug: dir })
    return { status: 'fail', measure, limit, where: join(dir, r.handles.left.length > r.handles.right.length ? 'features-left.png' : 'features-right.png'), note: r.faults.join('; ') }
  },
}
