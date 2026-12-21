import { createRenderPipelineAsync } from './pipeline-registry.ts'
// A car's tangent-space normal map as octahedral two-channel values (#976): the one owner of the convention, shared by
// the pack (the retired HSK1 packer wrote it, #2239) and the page (husk-view.ts and oracle-glb.ts upload it, LIT_WGSL decodes it).
//
// Why: an 8-bit RGB normal map draws every reflection line on paint as a ladder of steps (zebra stray 27.1 / 19.5 mm on
// the Rove); octahedral at 12 bits is as clean as float (5.9 / 14.1 mm), 10 bits is not (10.7 mm).
//
// Convention. A tangent-space unit normal n (x along T, y along B, z along N, glTF: +Y is image-up) maps to the
// octahedron |x| + |y| + |z| = 1 and is unfolded onto the square [-1, 1]²: (x, y) / (|x| + |y| + |z|), with the lower
// hemisphere folded over the diamond's edges. A tangent-space map's normals point out of the surface (z > 0), so they
// sit inside the diamond |u| + |v| <= 1 where the map is continuous and bilinear filtering of (u, v) is sound.
//
// Pack section (`<part>.normalOct`, the part's meta `normalMap` = NormalOctMeta): each of u and v quantised to
// NORMAL_OCT_BITS as a signed value `round(u * Q) + Q` (Q = 2^(bits-1) - 1, so 0 and ±1 are exact and the flat normal
// is (0, 0, 1) exactly), stored as u16. Rows top to bottom; each value is replaced by its difference from the value
// above it (mod 2^16, PNG's "Up"), and the bytes are split into planes (all low bytes of u, then of v, then all high
// bytes of u, then of v) so a general-purpose compressor sees long runs. Measured on the Rove (2048²), see the PR.
//
// GPU: `rg16float` holding (u, v) with a full mip chain, 4 bytes a texel as the `rgba8unorm` it replaces. Mip 0 is
// converted on the GPU from an `rg16uint` staging texture; each further mip decodes its four (up to nine) parents,
// averages the unit vectors, renormalises and re-encodes. `rg16float` is core and filterable; `rg16unorm` is not core.
// A legacy 8-bit RGB PNG normal map (old HSK1 packs, ORC1) goes the same way through an `rgba8unorm` staging texture,
// so the lit shader has one decode (`nrmOctDecode`).

export const NORMAL_OCT_BITS = 12
/** The pack's section encoding name: octahedral, NORMAL_OCT_BITS bits a channel, Up row deltas, byte planes. */
export const NORMAL_OCT_ENCODING = 'oct12-up-planes'
export const NORMAL_OCT_FORMAT: GPUTextureFormat = 'rg16float'
const Q = (1 << (NORMAL_OCT_BITS - 1)) - 1

/** What a part's meta records about its `.normalOct` section. */
export interface NormalOctMeta { encoding: typeof NORMAL_OCT_ENCODING; bits: number; width: number; height: number }

/** A unit (or any non-zero) vector to its octahedral (u, v) in [-1, 1]² (unquantised). */
export function octEncode(x: number, y: number, z: number): [number, number] {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z)
  if (!(s > 0)) return [0, 0]
  let u = x / s, v = y / s
  if (z < 0) {
    const ou = u
    u = (1 - Math.abs(v)) * (ou >= 0 ? 1 : -1)
    v = (1 - Math.abs(ou)) * (v >= 0 ? 1 : -1)
  }
  return [u, v]
}

/** Octahedral (u, v) back to a unit vector. The WGSL `nrmOctDecode` is this, line for line. */
export function octDecode(u: number, v: number): [number, number, number] {
  const z = 1 - Math.abs(u) - Math.abs(v)
  const t = Math.max(-z, 0)
  const x = u + (u >= 0 ? -t : t), y = v + (v >= 0 ? -t : t)
  const l = Math.hypot(x, y, z)
  return [x / l, y / l, z / l]
}

/** A stored value (0 .. 2Q) to its octahedral coordinate. */
export const octFromStored = (q: number) => (q - Q) / Q
const stored = (o: number) => Math.round(Math.max(-1, Math.min(1, o)) * Q) + Q

/**
 * A unit vector quantised to the stored pair, choosing among the four neighbouring grid points the one that decodes
 * closest to it ("precise" octahedral: plain rounding of each axis can pick a point further away on the sphere).
 */
export function octQuantise(x: number, y: number, z: number): [number, number] {
  const [u, v] = octEncode(x, y, z)
  const l = Math.hypot(x, y, z) || 1
  const fu = Math.floor((Math.max(-1, Math.min(1, u)) + 1) * Q), fv = Math.floor((Math.max(-1, Math.min(1, v)) + 1) * Q)
  let best = [stored(u), stored(v)] as [number, number], bestDot = -2
  for (let a = 0; a < 2; a++) {
    for (let b = 0; b < 2; b++) {
      const qu = Math.min(2 * Q, fu + a), qv = Math.min(2 * Q, fv + b)
      const d = octDecode(octFromStored(qu), octFromStored(qv))
      const dot = (d[0] * x + d[1] * y + d[2] * z) / l
      if (dot > bestDot) { bestDot = dot; best = [qu, qv] }
    }
  }
  return best
}

/** Unit normals (xyz per texel) to stored pairs (uv per texel). */
export function quantiseNormals(normals: Float32Array, count: number): Uint16Array {
  const out = new Uint16Array(count * 2)
  for (let i = 0; i < count; i++) {
    const [qu, qv] = octQuantise(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2])
    out[i * 2] = qu; out[i * 2 + 1] = qv
  }
  return out
}

/** Stored pairs (uv per texel, rows top to bottom) to the pack's section bytes: Up deltas, then byte planes. */
export function encodeNormalOctSection(pairs: Uint16Array, width: number, height: number): Uint8Array {
  const n = width * height, row = width * 2
  if (pairs.length !== n * 2) throw new Error(`normal oct: ${pairs.length} values for ${width}x${height}`)
  const out = new Uint8Array(n * 4)
  for (let y = 0; y < height; y++) {
    for (let k = 0; k < row; k++) {
      const i = y * row + k
      const d = (pairs[i] - (y ? pairs[i - row] : 0)) & 0xffff
      const texel = i >> 1, ch = i & 1
      out[ch * n + texel] = d & 0xff
      out[(2 + ch) * n + texel] = d >> 8
    }
  }
  return out
}

/**
 * Reads a section back a band of rows at a time (the page undoes it in slices so no frame stalls). `next(rows)`
 * returns the next band as stored pairs (uv per texel), or null when every row is out.
 */
export function normalOctRows(bytes: Uint8Array, width: number, height: number) {
  const n = width * height, row = width * 2
  if (bytes.byteLength !== n * 4) throw new Error(`normal oct section is ${bytes.byteLength} bytes, ${width}x${height} wants ${n * 4}`)
  const prev = new Uint16Array(row)
  let y = 0
  return {
    get y() { return y },
    next(rows: number): { y: number; rows: number; data: Uint16Array<ArrayBuffer> } | null {
      if (y >= height) return null
      const take = Math.min(height - y, Math.max(1, Math.floor(rows)))
      const data = new Uint16Array(take * row)
      for (let r = 0; r < take; r++) {
        const base = (y + r) * width
        for (let x = 0; x < width; x++) {
          const t = base + x
          const u = (prev[x * 2] + (bytes[t] | bytes[2 * n + t] << 8)) & 0xffff
          const v = (prev[x * 2 + 1] + (bytes[n + t] | bytes[3 * n + t] << 8)) & 0xffff
          prev[x * 2] = u; prev[x * 2 + 1] = v
          data[r * row + x * 2] = u; data[r * row + x * 2 + 1] = v
        }
      }
      const out = { y, rows: take, data }
      y += take
      return out
    },
  }
}

/** The whole section back to stored pairs (tests and tools; the page uses `normalOctRows`). */
export function decodeNormalOctSection(bytes: Uint8Array, width: number, height: number): Uint16Array {
  const r = normalOctRows(bytes, width, height).next(height)
  return r ? r.data : new Uint16Array(0)
}

/**
 * The shader's half: `nrmOctDecode`, `nrmOctEncode` (the mip builder's), and `nrmOctSample` (the lit shader's
 * fold-safe trilinear filter). Hardware filtering of octahedral `(u, v)` before decoding reverses normals up to 180 deg
 * when adjacent texels cross the lower-hemisphere fold (`z < 0`), so `nrmOctSample` decodes each of the 4 bilinear
 * corners to a unit 3D vector first, then blends and normalises across the two mip levels (#976).
 * `nrmOctDecode` matches `octDecode` above.
 */
export const NORMAL_OCT_WGSL = /* wgsl */ `
fn nrmOctDecode(e: vec2f) -> vec3f {
  let z = 1.0 - abs(e.x) - abs(e.y);
  let t = max(-z, 0.0);
  let x = e.x + select(t, -t, e.x >= 0.0);
  let y = e.y + select(t, -t, e.y >= 0.0);
  return normalize(vec3f(x, y, z));
}
fn nrmOctSampleMip(tex: texture_2d<f32>, uv: vec2f, mip: i32) -> vec3f {
  let dim = vec2i(textureDimensions(tex, mip));
  let p = fract(uv) * vec2f(dim) - 0.5;
  let f = fract(p);
  let i0 = vec2i(floor(p));
  let x0 = ((i0.x % dim.x) + dim.x) % dim.x;
  let y0 = ((i0.y % dim.y) + dim.y) % dim.y;
  let x1 = (x0 + 1) % dim.x;
  let y1 = (y0 + 1) % dim.y;
  let n00 = nrmOctDecode(textureLoad(tex, vec2i(x0, y0), mip).xy);
  let n10 = nrmOctDecode(textureLoad(tex, vec2i(x1, y0), mip).xy);
  let n01 = nrmOctDecode(textureLoad(tex, vec2i(x0, y1), mip).xy);
  let n11 = nrmOctDecode(textureLoad(tex, vec2i(x1, y1), mip).xy);
  let nx0 = mix(n00, n10, f.x);
  let nx1 = mix(n01, n11, f.x);
  let n = mix(nx0, nx1, f.y);
  let l2 = dot(n, n);
  return select(n00, n * inverseSqrt(max(l2, 1e-12)), l2 > 1e-12);
}
fn nrmOctSample(tex: texture_2d<f32>, uv: vec2f) -> vec3f {
  return nrmOctFiltered(tex, uv, 0.0);
}
fn nrmOctFiltered(tex: texture_2d<f32>, uv: vec2f, bias: f32) -> vec3f {
  let dim0 = vec2f(textureDimensions(tex, 0));
  let dx = dpdx(uv) * dim0;
  let dy = dpdy(uv) * dim0;
  let rho = max(dot(dx, dx), dot(dy, dy));
  let maxMip = i32(textureNumLevels(tex)) - 1;
  let lod = clamp(0.5 * log2(max(rho, 1e-12)) + bias, 0.0, f32(maxMip));
  let m0 = i32(floor(lod));
  let m1 = min(m0 + 1, maxMip);
  let frac = lod - f32(m0);
  let a = nrmOctSampleMip(tex, uv, m0);
  if (frac <= 1e-3 || m0 == m1) { return a; }
  let b = nrmOctSampleMip(tex, uv, m1);
  let n = mix(a, b, frac);
  let l2 = dot(n, n);
  return select(a, n * inverseSqrt(max(l2, 1e-12)), l2 > 1e-12);
}
fn nrmOctEncode(n: vec3f) -> vec2f {
  let s = abs(n.x) + abs(n.y) + abs(n.z);
  if (s <= 0.0) { return vec2f(0.0); }
  let p = n.xy / s;
  let sg = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  return select(p, (1.0 - abs(p.yx)) * sg, n.z < 0.0);
}
`

/** The GPU's half of the upload: mip 0 from an `rg16uint` or `rgba8unorm` staging texture, and each further mip. */
export const NORMAL_OCT_BUILD_WGSL = /* wgsl */ `
${NORMAL_OCT_WGSL}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}
@group(0) @binding(0) var octSrc: texture_2d<u32>;
@fragment fn fs_oct(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let q = vec2f(textureLoad(octSrc, vec2u(at.xy), 0).xy);
  return vec4f(clamp((q - ${Q}.0) / ${Q}.0, vec2f(-1.0), vec2f(1.0)), 0.0, 1.0);
}
@group(0) @binding(1) var rgbSrc: texture_2d<f32>;
@fragment fn fs_rgb(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let c = textureLoad(rgbSrc, vec2u(at.xy), 0).xyz * 2.0 - 1.0;
  let l = length(c);
  let n = select(vec3f(0.0, 0.0, 1.0), c / l, l > 1e-6);
  return vec4f(nrmOctEncode(n), 0.0, 1.0);
}
// Each source has its own binding, so every pipeline's 'auto' group 0 holds only its own.
@group(0) @binding(2) var mipSrc: texture_2d<f32>;
// One texel of the next mip: the parents it covers (2 x 2, or 3 on an odd side weighted by exact footprint overlap) decoded, averaged, renormalised, re-encoded.
@fragment fn fs_mip(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let src = textureDimensions(mipSrc, 0);
  let dst = max(src / 2u, vec2u(1u));
  let p = vec2u(at.xy);
  let lo = p * src / dst;
  let hi = min(max(((p + 1u) * src + dst - 1u) / dst, lo + 1u), src);
  let a = vec2f(p) * vec2f(src) / vec2f(dst);
  let b = vec2f(p + 1u) * vec2f(src) / vec2f(dst);
  var sum = vec3f(0.0);
  for (var y = lo.y; y < hi.y; y++) {
    let wy = max(0.0, min(b.y, f32(y + 1u)) - max(a.y, f32(y)));
    for (var x = lo.x; x < hi.x; x++) {
      let wx = max(0.0, min(b.x, f32(x + 1u)) - max(a.x, f32(x)));
      sum += (wx * wy) * nrmOctDecode(textureLoad(mipSrc, vec2u(x, y), 0).xy);
    }
  }
  let l = length(sum);
  let n = select(vec3f(0.0, 0.0, 1.0), sum / l, l > 1e-6);
  return vec4f(nrmOctEncode(n), 0.0, 1.0);
}
`

export type NormalSource =
  | { readonly kind: 'oct'; readonly bytes: Uint8Array; readonly width: number; readonly height: number }
  | { readonly kind: 'png'; readonly bytes: Uint8Array }

/** One normal map going to the GPU: `step` does a band of at most `texels` and returns true while more is left. */
export interface NormalUpload { readonly texture: GPUTexture; readonly width: number; readonly height: number; step(texels: number): boolean; cancel(): void }

const pngSize = (b: Uint8Array) => ({ width: (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0, height: (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0 })
/** Width and height of a normal source without decoding it. */
export const normalSourceSize = (s: NormalSource) => (s.kind === 'oct' ? { width: s.width, height: s.height } : pngSize(s.bytes))
export const normalMips = (width: number, height: number) => Math.floor(Math.log2(Math.max(width, height))) + 1

/** Exact GPU byte size of a full mip chain for a `width x height` texture at `bpp` bytes per texel (default 4). */
export function mipChainBytes(width: number, height: number, bpp = 4): number {
  let bytes = 0
  let w = Math.max(1, width | 0), h = Math.max(1, height | 0)
  for (;;) {
    bytes += w * h * bpp
    if (w === 1 && h === 1) break
    w = Math.max(1, w >> 1)
    h = Math.max(1, h >> 1)
  }
  return bytes
}

interface NormalOctPipelines { readonly oct: GPURenderPipeline; readonly rgb: GPURenderPipeline; readonly mip: GPURenderPipeline }

/**
 * The three build pipelines, once a device (#1878). They were made per `createNormalOctGpu` on the first car's normal
 * map, after the loader, as `lazy` compiles: on an iPhone `fs_oct`, `fs_rgb` and `fs_mip` each showed up as a late
 * compile. The warmup now makes them behind the loader and every later instance reuses them.
 */
const normalOctMemo = new WeakMap<GPUDevice, Promise<NormalOctPipelines>>()

const normalOctResolved = new WeakMap<GPUDevice, NormalOctPipelines>()

function normalOctPipelinesFor(device: GPUDevice): Promise<NormalOctPipelines> {
  let made = normalOctMemo.get(device)
  if (!made) {
    made = (async () => {
      const module = device.createShaderModule({ label: 'normal-oct-build', code: NORMAL_OCT_BUILD_WGSL })
      const make = (entryPoint: string) => createRenderPipelineAsync(device, {
        label: `normal-oct-${entryPoint}`, layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint, targets: [{ format: NORMAL_OCT_FORMAT }] },
        primitive: { topology: 'triangle-list' },
      }, { warmPhase: 'first5m' })
      const [oct, rgb, mip] = await Promise.all([make('fs_oct'), make('fs_rgb'), make('fs_mip')])
      const pipes = { oct, rgb, mip }
      normalOctResolved.set(device, pipes)
      return pipes
    })()
    normalOctMemo.set(device, made)
    // A failed build is forgotten so the next caller can try again.
    const failed = made
    failed.catch(() => { if (normalOctMemo.get(device) === failed) normalOctMemo.delete(device) })
  }
  return made
}

/** Compiles the normal map build pipelines behind the loader so the first car's normal map compiles nothing (#1878). */
export async function warmNormalOctPipelines(device: GPUDevice): Promise<void> {
  await normalOctPipelinesFor(device)
}

/**
 * Exercises already-compiled `normal-oct-fs_oct`, `normal-oct-fs_rgb`, and `normal-oct-fs_mip` on a tiny 2x2
 * temporary target during hidden warmup so Metal finalizes their PSOs before loader dismiss (#1658, #1924).
 */
export function warmDrawNormalOctPipelines(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  deferDestroy: (resource: { destroy(): void }) => void,
): boolean {
  const p = normalOctResolved.get(device)
  if (!p) return false
  const target = device.createTexture({
    label: 'warmup-normal-oct-dst',
    size: [2, 2],
    format: NORMAL_OCT_FORMAT,
    mipLevelCount: 2,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const octSrc = device.createTexture({
    label: 'warmup-normal-oct-src',
    size: [2, 2],
    format: 'rg16uint',
    usage: GPUTextureUsage.TEXTURE_BINDING,
  })
  const rgbSrc = device.createTexture({
    label: 'warmup-normal-rgb-src',
    size: [2, 2],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING,
  })
  deferDestroy(target)
  deferDestroy(octSrc)
  deferDestroy(rgbSrc)
  const mip0View = target.createView({ baseMipLevel: 0, mipLevelCount: 1 })
  const mip1View = target.createView({ baseMipLevel: 1, mipLevelCount: 1 })
  const drawOne = (label: string, pipe: GPURenderPipeline, binding: number, src: GPUTextureView, dst: GPUTextureView) => {
    const pass = encoder.beginRenderPass({
      label,
      colorAttachments: [{ view: dst, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    })
    pass.setPipeline(pipe)
    pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding, resource: src }] }))
    pass.draw(3)
    pass.end()
  }
  drawOne('warmup-normal-oct-fs_oct', p.oct, 0, octSrc.createView(), mip0View)
  drawOne('warmup-normal-oct-fs_rgb', p.rgb, 1, rgbSrc.createView(), mip0View)
  drawOne('warmup-normal-oct-fs_mip', p.mip, 2, mip0View, mip1View)
  return true
}

/**
 * The page's one route for a car's normal map to the GPU (husk-view.ts and oracle-glb.ts both use it). `texture`
 * makes the `rg16float` target with its full chain; `begin` fills it from a pack section or a legacy PNG, a band of
 * rows a `step`, then converts mip 0 and builds the chain on the GPU in one submit and frees the staging texture.
 */
export function createNormalOctGpu(device: GPUDevice) {
  // Made once a device, asynchronously, by the loader's warmup (`warmNormalOctPipelines`) or, failing that, on the first
  // `begin` (which callers await off the frame's path): a first pipeline from unseen shader text can take a second in
  // Safari (raw-webgpu), which must not land inside a frame's upload step.
  let pipes: NormalOctPipelines | null = null
  const ready = () => normalOctPipelinesFor(device).then((made) => { pipes = made })
  /** The target: `rg16float`, its full chain. `extraUsage` is for checks that read it back (`COPY_SRC`). */
  const texture = (label: string, width: number, height: number, extraUsage = 0) => device.createTexture({
    label, size: [width, height], format: NORMAL_OCT_FORMAT, mipLevelCount: normalMips(width, height),
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | extraUsage,
  })
  /** Draws mip 0 from the staging texture and every further mip from the one above it, then frees the staging. */
  const build = (target: GPUTexture, staging: GPUTexture, fromOct: boolean) => {
    const p = pipes
    if (!p) throw new Error('normal oct pipelines are not ready')
    const enc = device.createCommandEncoder({ label: 'normal-oct-build' })
    const draw = (pipe: GPURenderPipeline, binding: number, src: GPUTextureView, level: number) => {
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: target.createView({ baseMipLevel: level, mipLevelCount: 1 }), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding, resource: src }] }))
      pass.draw(3)
      pass.end()
    }
    draw(fromOct ? p.oct : p.rgb, fromOct ? 0 : 1, staging.createView(), 0)
    for (let level = 1; level < target.mipLevelCount; level++) draw(p.mip, 2, target.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }), level)
    device.queue.submit([enc.finish()])
    // Destroying after the submit is safe: the texture goes once the work already queued on it is done.
    staging.destroy()
  }
  async function begin(target: GPUTexture, source: NormalSource): Promise<NormalUpload> {
    const { width, height } = normalSourceSize(source)
    if (target.width !== width || target.height !== height) throw new Error(`normal map is ${width}x${height}, its texture ${target.width}x${target.height}`)
    await ready()
    if (source.kind === 'oct') {
      const rows = normalOctRows(source.bytes, width, height)
      const staging = device.createTexture({ label: `${target.label}-oct-staging`, size: [width, height], format: 'rg16uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      let done = false
      return {
        texture: target, width, height,
        step(texels) {
          if (done) return false
          const band = rows.next(Math.max(1, Math.floor(texels / width)))
          if (band) device.queue.writeTexture({ texture: staging, origin: [0, band.y] }, band.data, { bytesPerRow: width * 4 }, [width, band.rows])
          if (rows.y < height) return true
          build(target, staging, true)
          done = true
          return false
        },
        cancel() { if (!done) { done = true; staging.destroy() } },
      }
    }
    const bitmap = await createImageBitmap(new Blob([source.bytes.slice()], { type: 'image/png' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
    const staging = device.createTexture({ label: `${target.label}-rgb-staging`, size: [width, height], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
    let y = 0, done = false
    return {
      texture: target, width, height,
      step(texels) {
        if (done) return false
        const rows = Math.min(height - y, Math.max(1, Math.floor(texels / width)))
        if (rows > 0) device.queue.copyExternalImageToTexture({ source: bitmap, origin: [0, y] }, { texture: staging, origin: [0, y] }, [width, rows])
        y += rows
        if (y < height) return true
        bitmap.close()
        build(target, staging, false)
        done = true
        return false
      },
      cancel() { if (!done) { done = true; bitmap.close(); staging.destroy() } },
    }
  }
  /** A 1 x 1 flat normal (0, 0, 1): (u, v) = (0, 0), for parts without a map. */
  const flat = (label: string, extraUsage = 0) => {
    const tex = device.createTexture({ label, size: [1, 1], format: NORMAL_OCT_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | extraUsage })
    device.queue.writeTexture({ texture: tex }, new Uint16Array([0, 0]), { bytesPerRow: 4 }, [1, 1])
    return tex
  }
  return { texture, begin, flat }
}
export type NormalOctGpu = ReturnType<typeof createNormalOctGpu>
