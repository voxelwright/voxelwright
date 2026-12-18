// Tire skidmarks drawn over the marched ground. Depth-tested against the scene without writing depth, with zero GPU
// work when no marks are active. (The vehicle light pools it once had were never called, #414: removed.)
import { DEPTH, shader, type Target } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'

const SKID_CODE = /* wgsl */ `
struct U { right: vec3f, tanHalf: f32, up: vec3f, aspect: f32, forward: vec3f, pad: f32, ndcJitter: vec2f, pad1: vec2f }
@group(0) @binding(0) var<uniform> u: U;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f, @location(1) col: vec4f }
const NEAR = 1.0;
const FAR = 100000.0;
@vertex fn vs(@location(0) at: vec3f, @location(1) uv: vec2f, @location(2) col: vec4f) -> Out {
  let d = dot(at, u.forward);
  let clip = vec4f(dot(at, u.right) / (u.tanHalf * u.aspect), dot(at, u.up) / u.tanHalf, NEAR, d);
  var out: Out;
  out.pos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.uv = uv;
  out.col = col;
  return out;
}
fn evalFs(in: Out) -> vec4f {
  // Twin subtle tread ribs across the tire width, soft feathered edges.
  let edge = 1.0 - smoothstep(0.62, 1.0, abs(in.uv.x));
  let rib = 0.86 + 0.14 * cos(in.uv.x * 12.566);
  let a = in.col.a * edge * rib;
  if (a < 0.005) { discard; }
  let linA = 1.0 - pow(1.0 - clamp(a, 0.0, 0.95), 1.8);
  return vec4f(pow(max(in.col.rgb, vec3f(0.0)), vec3f(2.2)), linA);
}
struct VelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalFs(in);
}
@fragment fn fs_vel(in: Out) -> VelOut {
  return VelOut(evalFs(in), vec2f(0.0));
}
`

export interface Tracks {
  /** Extends a continuous tire mark ribbon for `wheel` (0..7) at world position `at` (cells). */
  mark(wheel: number, at: readonly [number, number, number], strength: number, colour?: readonly [number, number, number], width?: number): void
  /** Lifts a wheel ribbon so the next mark starts a fresh stroke. */
  lift(wheel?: number): void
  /** Advances mark lifetimes and clears expired marks. */
  step(dt: number): void
  /** Clears all marks (e.g. on world reset). */
  clear(): void
  /** Uploads active skidmarks before a render pass begins; returns true when geometry is ready to draw. */
  prepare(to: Target, view: View, ground: (x: number, y: number, z: number) => number, temporal?: OverlayTemporal): boolean
  /** Records the prepared skidmarks into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Draws active skidmarks. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, ground: (x: number, y: number, z: number) => number, sharedPass?: GPURenderPassEncoder): void
  /** Exercises compiled skid pipelines on a hidden warmup target without creating persistent marks (#1658, #1924). */
  warmDraw?(encoder: GPUCommandEncoder, ctx: { readonly colorView: GPUTextureView; readonly velocityView: GPUTextureView; readonly depthView: GPUTextureView }): boolean
  readonly count: number
  warm?(): Promise<void>
  destroy?(): void
}

const MAX_SEGS = 1024
/** Quads drawn at most: a mark across risers is drawn in a piece per tread. */
const MAX_QUADS = MAX_SEGS * 3
const FLOATS = 9 // x, y, z, u, v, r, g, b, a
const LIFE = 18

interface Seg {
  ax: number; ay: number; az: number
  bx: number; by: number; bz: number
  nx: number; nz: number
  half: number
  r: number; g: number; b: number
  a0: number; a1: number
  age: number
  /** Cached (from, to, y0, y1) spans. Empty for a straight grade. */
  pieces: number[] | null
}

export async function tracks(device: GPUDevice, format: GPUTextureFormat, options?: { defer?: boolean }): Promise<Tracks> {
  const attrs: GPUVertexAttribute[] = [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 1, offset: 12, format: 'float32x2' },
    { shaderLocation: 2, offset: 20, format: 'float32x4' },
  ]
  const bgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: {} }] })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
  const colorTarget: GPUColorTargetState = { format, blend: { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }
  let skidPipe: GPURenderPipeline | null = null
  let skidPipeVel: GPURenderPipeline | null = null
  let warming: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (skidPipe && skidPipeVel) return Promise.resolve()
    return (warming ??= shader(device, 'tracks-skid', SKID_CODE).then((skidMod) => {
      const vertexState: GPUVertexState = { module: skidMod, entryPoint: 'vs', buffers: [{ arrayStride: FLOATS * 4, attributes: attrs }] }
      return Promise.all([
        createRenderPipelineAsync(device, {
          label: 'tracks-skid', layout: pipelineLayout,
          vertex: vertexState,
          fragment: { module: skidMod, entryPoint: 'fs', targets: [colorTarget] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
        }, { warmPhase: 'first5m' }),
        createRenderPipelineAsync(device, {
          label: 'tracks-skid-vel', layout: pipelineLayout,
          vertex: vertexState,
          fragment: { module: skidMod, entryPoint: 'fs_vel', targets: [colorTarget, { format: VELOCITY_FORMAT, writeMask: 0 }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
        }, { warmPhase: 'first5m' }),
      ])
    }).then(
      ([p, pv]) => { skidPipe = p; skidPipeVel = pv },
      (e) => { warming = null; console.error('tracks pipeline failed', e) },
    ))
  }
  if (!options?.defer) await warm()
  const uniforms = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const skidBuf = device.createBuffer({ size: MAX_QUADS * 6 * FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const skidBind = device.createBindGroup({ layout: bgl, entries: [{ binding: 0, resource: { buffer: uniforms } }] })

  const segs: Seg[] = []
  const heights = new Float64Array(46) // one sample per cell, segments up to 45 cells
  let writeAt = 0
  const tails = new Map<number, { x: number; y: number; z: number; a: number }>()
  const skidData = new Float32Array(MAX_QUADS * 6 * FLOATS)
  const uData = new Float32Array(16)
  let preparedSkid = 0
  let preparedWriteVel = false

  const self: Tracks = {
    get count() { return segs.length },
    mark(wheel, at, strength, colour = [0.04, 0.04, 0.045], width = 3.0) {
      const a = Math.max(0, Math.min(0.75, strength * 0.72))
      if (a < 0.03) { tails.delete(wheel); return }
      const prev = tails.get(wheel)
      if (!prev) { tails.set(wheel, { x: at[0], y: at[1], z: at[2], a }); return }
      const dx = at[0] - prev.x, dz = at[2] - prev.z, dist = Math.hypot(dx, dz)
      if (dist < 1.4) return
      if (dist > 45) { tails.set(wheel, { x: at[0], y: at[1], z: at[2], a }); return }
      const nx = -dz / dist, nz = dx / dist
      // A road climbs in steps of a cell: a mark from one tread to the next, laid straight between them, passes under
      // the higher tread before the riser and is cut there (a dashed mark up a hill); laid over the higher end it floats
      // a cell over the lower tread and, seen low, jogs off the road. Across a step it is drawn in two, each half on its
      // own tread, split where the ground says the riser is (`prepare`, #414).
      const seg: Seg = {
        ax: prev.x, ay: prev.y, az: prev.z,
        bx: at[0], by: at[1], bz: at[2],
        nx, nz, half: width * 0.5,
        r: colour[0], g: colour[1], b: colour[2],
        a0: prev.a, a1: a, age: 0,
        pieces: null,
      }
      if (segs.length < MAX_SEGS) segs.push(seg)
      else { segs[writeAt] = seg; writeAt = (writeAt + 1) % MAX_SEGS }
      tails.set(wheel, { x: at[0], y: at[1], z: at[2], a })
    },
    lift(wheel) {
      if (wheel === undefined) tails.clear()
      else tails.delete(wheel)
    },
    step(dt) {
      for (let i = segs.length - 1; i >= 0; i--) {
        segs[i].age += dt
        if (segs[i].age >= LIFE) {
          segs.splice(i, 1)
          if (writeAt > i) writeAt--
          if (writeAt >= segs.length) writeAt = 0
        }
      }
    },
    clear() {
      segs.length = 0
      writeAt = 0
      tails.clear()
      preparedSkid = 0
    },
    warm,
    warmDraw(encoder, ctx) {
      if (!skidPipe || !skidPipeVel) return false
      uData[0] = 1; uData[1] = 0; uData[2] = 0; uData[3] = 1
      uData[4] = 0; uData[5] = 1; uData[6] = 0; uData[7] = 1
      uData[8] = 0; uData[9] = 0; uData[10] = -1; uData[11] = 0
      uData[12] = 0; uData[13] = 0; uData[14] = 0; uData[15] = 0
      device.queue.writeBuffer(uniforms, 0, uData)
      const velPass = encoder.beginRenderPass({
        label: 'warmup-tracks-skid-vel',
        colorAttachments: [
          { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
          { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
        ],
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      velPass.setPipeline(skidPipeVel)
      velPass.setBindGroup(0, skidBind)
      velPass.setVertexBuffer(0, skidBuf)
      velPass.draw(3)
      velPass.end()
      const colPass = encoder.beginRenderPass({
        label: 'warmup-tracks-skid',
        colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      colPass.setPipeline(skidPipe)
      colPass.setBindGroup(0, skidBind)
      colPass.setVertexBuffer(0, skidBuf)
      colPass.draw(3)
      colPass.end()
      return true
    },
    prepare(to, view, ground, temporal) {
      if (!segs.length || !skidPipe || !skidPipeVel) {
        preparedSkid = 0
        if (segs.length) void warm()
        return false
      }
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      let nSkid = 0
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      const quad = (s: Seg, ax: number, ay: number, az: number, bx: number, by: number, bz: number, a0: number, a1: number) => {
        const ox = s.nx * s.half, oz = s.nz * s.half
        const p0x = ax - ox - ex, p0y = ay + 0.35 - ey, p0z = az - oz - ez
        const p1x = ax + ox - ex, p1y = ay + 0.35 - ey, p1z = az + oz - ez
        const p2x = bx + ox - ex, p2y = by + 0.35 - ey, p2z = bz + oz - ez
        const p3x = bx - ox - ex, p3y = by + 0.35 - ey, p3z = bz - oz - ez
        const o = nSkid * 6 * FLOATS
        skidData[o + 0] = p0x; skidData[o + 1] = p0y; skidData[o + 2] = p0z; skidData[o + 3] = -1; skidData[o + 4] = 0; skidData[o + 5] = s.r; skidData[o + 6] = s.g; skidData[o + 7] = s.b; skidData[o + 8] = a0
        skidData[o + 9] = p1x; skidData[o + 10] = p1y; skidData[o + 11] = p1z; skidData[o + 12] = 1; skidData[o + 13] = 0; skidData[o + 14] = s.r; skidData[o + 15] = s.g; skidData[o + 16] = s.b; skidData[o + 17] = a0
        skidData[o + 18] = p2x; skidData[o + 19] = p2y; skidData[o + 20] = p2z; skidData[o + 21] = 1; skidData[o + 22] = 1; skidData[o + 23] = s.r; skidData[o + 24] = s.g; skidData[o + 25] = s.b; skidData[o + 26] = a1
        skidData[o + 27] = p0x; skidData[o + 28] = p0y; skidData[o + 29] = p0z; skidData[o + 30] = -1; skidData[o + 31] = 0; skidData[o + 32] = s.r; skidData[o + 33] = s.g; skidData[o + 34] = s.b; skidData[o + 35] = a0
        skidData[o + 36] = p2x; skidData[o + 37] = p2y; skidData[o + 38] = p2z; skidData[o + 39] = 1; skidData[o + 40] = 1; skidData[o + 41] = s.r; skidData[o + 42] = s.g; skidData[o + 43] = s.b; skidData[o + 44] = a1
        skidData[o + 45] = p3x; skidData[o + 46] = p3y; skidData[o + 47] = p3z; skidData[o + 48] = -1; skidData[o + 49] = 1; skidData[o + 50] = s.r; skidData[o + 51] = s.g; skidData[o + 52] = s.b; skidData[o + 53] = a1
        nSkid++
      }
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i]
        const fade = s.age > LIFE - 5 ? Math.max(0, (LIFE - s.age) / 5) : 1
        const a0 = s.a0 * fade, a1 = s.a1 * fade
        if (a0 < 0.01 && a1 < 0.01) continue
        if (nSkid >= MAX_QUADS) break
        if (!s.pieces) {
          // Its treads, found once: the ground every cell along it, and each change of tread halved down to where the
          // riser is. A fast car on a steep hill crosses several risers between two marks.
          const probe = Math.max(s.ay, s.by) + 6, len = Math.hypot(s.bx - s.ax, s.bz - s.az)
          const at = (t: number) => ground(s.ax + (s.bx - s.ax) * t, probe, s.az + (s.bz - s.az) * t)
          const n = Math.max(2, Math.ceil(len)), pieces: number[] = []
          // Sample even when both ends have the same height. A crest
          // can otherwise hide the middle of the mark under the road.
          heights[0] = s.ay
          let continuous = true
          for (let k = 1; k <= n; k++) {
            heights[k] = k === n ? s.by : at(k / n)
            if (Math.abs(heights[k] - heights[k - 1]) > 0.55) continuous = false
          }
          if (continuous) {
            // Split only where the chord leaves the pavement by over 1 cm.
            const fit = (lo: number, hi: number) => {
              let worst = 0.1, split = -1
              const slope = (heights[hi] - heights[lo]) / (hi - lo)
              for (let k = lo + 1; k < hi; k++) {
                const error = Math.abs(heights[k] - heights[lo] - slope * (k - lo))
                if (error > worst) { worst = error; split = k }
              }
              if (split >= 0) { fit(lo, split); fit(split, hi) }
              else if (lo || hi < n) pieces.push(lo / n, hi / n, heights[lo], heights[hi])
            }
            fit(0, n)
          } else {
            let from = 0, height = s.ay, tread = Math.floor(s.ay)
            for (let k = 1; k <= n; k++) {
              const h = heights[k]
              if (Math.floor(h) === tread) continue
              let lo = (k - 1) / n, hi = k / n
              for (let j = 0; j < 6; j++) { const m = (lo + hi) / 2; if (Math.floor(at(m)) === tread) lo = m; else hi = m }
              const cut = (lo + hi) / 2
              pieces.push(from, cut, height, height)
              from = cut; height = h; tread = Math.floor(h)
            }
            pieces.push(from, 1, s.by, s.by)
          }
          s.pieces = pieces
        }
        const p = s.pieces
        if (!p.length) { quad(s, s.ax, s.ay, s.az, s.bx, s.by, s.bz, a0, a1); continue }
        for (let k = 0; k < p.length && nSkid < MAX_QUADS; k += 4) {
          const t0 = p[k], t1 = p[k + 1]
          quad(s, s.ax + (s.bx - s.ax) * t0, p[k + 2], s.az + (s.bz - s.az) * t0, s.ax + (s.bx - s.ax) * t1, p[k + 3], s.az + (s.bz - s.az) * t1, a0 + (a1 - a0) * t0, a0 + (a1 - a0) * t1)
        }
      }

      preparedSkid = nSkid
      if (!nSkid) return false
      uData[0] = view.right[0]; uData[1] = view.right[1]; uData[2] = view.right[2]; uData[3] = view.tanHalf
      uData[4] = view.up[0]; uData[5] = view.up[1]; uData[6] = view.up[2]; uData[7] = to.size[0] / to.size[1]
      uData[8] = view.forward[0]; uData[9] = view.forward[1]; uData[10] = view.forward[2]; uData[11] = 0
      uData[12] = temporal?.ndcJitter[0] ?? 0; uData[13] = temporal?.ndcJitter[1] ?? 0; uData[14] = 0; uData[15] = 0
      device.queue.writeBuffer(uniforms, 0, uData)
      device.queue.writeBuffer(skidBuf, 0, skidData, 0, nSkid * 6 * FLOATS)
      return true
    },
    record(pass) {
      if (preparedSkid && skidPipe && skidPipeVel) {
        pass.setPipeline(preparedWriteVel ? skidPipeVel : skidPipe)
        pass.setBindGroup(0, skidBind)
        pass.setVertexBuffer(0, skidBuf)
        pass.draw(preparedSkid * 6)
      }
    },
    draw(encoder, to, view, ground, sharedPass) {
      if (!self.prepare(to, view, ground)) return
      if (sharedPass) { self.record(sharedPass); return }
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' } })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      self.record(pass)
      pass.end()
    },
    destroy() {
      try { uniforms.destroy() } catch { /* ignore */ }
      try { skidBuf.destroy() } catch { /* ignore */ }
    },
  }
  return self
}
