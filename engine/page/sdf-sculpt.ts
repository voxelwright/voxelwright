// Clay coordinates and distances are in finest (10 cm) cells. A brush can be bent in XY,
// twisted around Y, and inflated before it is blended into or carved out of the clay.
import { boxOf, type Box, type Vec3 } from './build-tools.ts'
import { rows } from './edits.ts'

export interface ClayStroke {
  center: Vec3
  shape: { type: 'sphere'; radius: number } | { type: 'box'; halfSize: Vec3 } |
    { type: 'capsule'; radius: number; halfLength: number }
  operation: 'union' | 'carve'
  smooth?: number
  /** Offset in X by bend * localY squared. Twist is a half-angle tangent per cell of height. */
  bend?: number
  twist?: number
  inflate?: number
}

const CAPACITY = 128, STRIDE = 12
function pack(stroke: ClayStroke) {
  const { shape } = stroke
  const sizes = shape.type === 'box' ? shape.halfSize :
    [shape.radius, shape.type === 'capsule' ? shape.halfLength : 0, 0]
  const data = Float32Array.of(...stroke.center, shape.type === 'sphere' ? 0 : shape.type === 'box' ? 1 : 2,
    ...sizes, stroke.operation === 'carve' ? 1 : 0, stroke.smooth ?? 0, stroke.bend ?? 0, stroke.twist ?? 0, stroke.inflate ?? 0)
  if (!data.every(Number.isFinite) || sizes.some(v => v < 0) || data[8] < 0) throw new RangeError('Invalid clay stroke')
  return data
}

/** Bind buffer as read-only storage. The shader binding declaration belongs to the integrating pipeline:
 * var<storage, read> sculpt: SculptList; prepend the structs below before that declaration. */
export const SDF_SCULPT_WGSL = /* wgsl */ `
struct SculptStroke { centerShape: vec4f, sizeOp: vec4f, modifiers: vec4f }
struct SculptList { header: vec4u, strokes: array<SculptStroke> }

fn sculptBrush(p: vec3f, s: SculptStroke) -> f32 {
  var q = p - s.centerShape.xyz;
  q.x -= s.modifiers.y * q.y * q.y;
  let t = s.modifiers.z * q.y;
  let c = (1.0 - t*t) / (1.0 + t*t);
  let sn = 2.0*t / (1.0 + t*t);
  q = vec3f(c*q.x - sn*q.z, q.y, sn*q.x + c*q.z);
  var d: f32;
  switch u32(s.centerShape.w) {
    case 1u: {
      let b = abs(q) - s.sizeOp.xyz;
      d = length(max(b, vec3f(0))) + min(max(b.x, max(b.y, b.z)), 0.0);
    }
    case 2u: {
      q.y -= clamp(q.y, -s.sizeOp.y, s.sizeOp.y);
      d = length(q) - s.sizeOp.x;
    }
    default: { d = length(q) - s.sizeOp.x; }
  }
  return d - s.modifiers.w;
}
fn sculptField(p: vec3f, baseDistance: f32) -> f32 {
  var d = baseDistance;
  for (var i = 0u; i < sculpt.header.x; i++) {
    let s = sculpt.strokes[i];
    let signOp = select(1.0, -1.0, s.sizeOp.w == 1.0);
    let a = d * signOp;
    let b = sculptBrush(p, s);
    let k = s.modifiers.x;
    let h = max(k - abs(a-b), 0.0);
    var blended = min(a,b);
    if (k > 0.0) { blended -= 0.25*h*(h/k); }
    d = signOp * blended;
  }
  return d;
}
`

/** A bounded live list. Replacing the active stroke uploads just its 48 bytes. */
export class SdfSculpt {
  readonly buffer: GPUBuffer
  private device: GPUDevice
  private strokes: Float32Array<ArrayBuffer>[] = []

  constructor(device: GPUDevice) {
    this.device = device
    this.buffer = device.createBuffer({ size: 16 + CAPACITY * STRIDE * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  }

  get count() { return this.strokes.length }

  set(index: number, stroke: ClayStroke) {
    if (!Number.isInteger(index) || index < 0 || index > this.count || index >= CAPACITY) throw new RangeError('Clay stroke index out of range')
    const data = pack(stroke), append = index === this.count
    this.device.queue.writeBuffer(this.buffer, 16 + index * STRIDE * 4, data)
    this.strokes[index] = data
    if (append) this.device.queue.writeBuffer(this.buffer, 0, Uint32Array.of(this.count))
  }

  truncate(count: number) {
    if (!Number.isInteger(count) || count < 0 || count > this.count) throw new RangeError('Invalid clay stroke count')
    this.strokes.length = count
    this.device.queue.writeBuffer(this.buffer, 0, Uint32Array.of(count))
  }

  bake(box: Box, kind: number, base?: ClayBase) { return bake(this.strokes, box, kind, base) }
  destroy() { this.buffer.destroy() }
}

function distance(strokes: readonly Float32Array[], x: number, y: number, z: number, base: number) {
  let d = base
  for (const s of strokes) {
    const dy = y - s[1], dx = x - s[0] - s[9] * dy * dy, dz = z - s[2]
    const t = s[10] * dy, c = (1 - t*t) / (1 + t*t), sn = 2*t / (1 + t*t)
    const qx = c*dx - sn*dz, qz = sn*dx + c*dz
    let b: number
    if (s[3] === 1) {
      const bx = Math.abs(qx) - s[4], by = Math.abs(dy) - s[5], bz = Math.abs(qz) - s[6]
      b = Math.sqrt(Math.max(0,bx)**2 + Math.max(0,by)**2 + Math.max(0,bz)**2) + Math.min(0, Math.max(bx,by,bz))
    } else {
      const qy = s[3] === 2 ? Math.max(0, Math.abs(dy) - s[5]) : dy
      b = Math.sqrt(qx*qx + qy*qy + qz*qz) - s[4]
    }
    b -= s[11]
    const sign = s[7] ? -1 : 1, a = sign*d, k = s[8]
    const h = Math.max(0, k - Math.abs(a-b))
    d = sign * (Math.min(a,b) - (k > 0 ? 0.25*h*(h/k) : 0))
  }
  return d
}

/** Sample original signed distance at the cell center. Without a base, bake a standalone clay object. */
export type ClayBase = (x: number, y: number, z: number) => number

function bake(strokes: readonly Float32Array[], box: Box, kind: number, base?: ClayBase) {
  if (!box.every(n => Number.isInteger(n) && (n | 0) === n) ||
      [0,1,2].some(i => box[i+3] < box[i] || box[i+3] - box[i] > 32)) throw new RangeError('Bake in tiles of at most 32 cells per side')
  if (!Number.isInteger(kind) || kind < 1 || kind > 65535) throw new RangeError('Invalid clay kind')
  const out: number[] = []
  for (let y = box[1]; y < box[4]; y++) for (let z = box[2]; z < box[5]; z++) {
    for (let x = box[0]; x < box[3]; x++) {
      const cx = x+0.5, cy = y+0.5, cz = z+0.5
      const before = base?.(cx, cy, cz) ?? 1e20
      const inside = distance(strokes, cx, cy, cz, before) <= 0
      if (inside === (before <= 0)) continue
      const value = inside ? kind : 0, last = out.length - 5
      if (last >= 0 && out[last+1] === x && out[last+2] === y && out[last+3] === z && out[last+4] === value) out[last+1]++
      else out.push(x, x+1, y, z, value)
    }
  }
  const runs = Int32Array.from(out)
  return { runs, edit: rows(runs, boxOf(runs)) }
}

/** Deterministic cell-center bake. Use the same base field as the preview when carving existing clay. */
export function bakeSdfToCellRuns(strokes: readonly ClayStroke[], box: Box, kind: number, base?: ClayBase) {
  if (strokes.length > CAPACITY) throw new RangeError('Clay stroke capacity exceeded')
  return bake(strokes.map(pack), box, kind, base)
}
