// Analytic overhead catenary wire renderer (#836).
// Replaces jagged, stair-stepped 10 cm voxel overhead trolley/utility wires with smooth, depth-tested,
// screen-space anti-aliased catenary ribbons drawn directly into the linear HDR scene buffer inside the
// shared `overlay-tbdr` pass (before froxel fog, TAA, and bloom), with anchor-relative f64->f32 precision,
// minimum pixel half-width floor (Phone Wire AA), sunlit golden-hour cylindrical rim, atmospheric haze
// attenuation, and exact camera motion vectors for ghost-free TSR/TAA accumulation.
import { FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'

/** Subdivisions along each pole-to-pole / hanger-to-hanger catenary span (`2 * (N + 1)` strip verts/span). */
export const CATENARY_SEGMENTS = 12
export const CATENARY_STRIP_VERTS = 2 * (CATENARY_SEGMENTS + 1)
/** Maximum instanced wire spans rendered in one frame (32 bytes/span -> 128 KB GPU buffer). */
export const MAX_CATENARY_SPANS = 4096
const INSTANCE_FLOATS = 8 // 2 x vec4f (32 bytes)
const UNIFORM_FLOATS = 56 // 224 bytes (16-byte aligned)

/** Default visual tuning constants (pixels / cells) exposed for tests and calibration. */
export const CATENARY_DEFAULTS = {
  /** Minimum core half-width in render pixels so thin wires stay crisp without bloating in the far corridor. */
  minHalfPx: 0.58,
  /** Soft anti-aliasing fringe added outside `coreHalfPx` in render pixels. */
  aaPadPx: 0.50,
  /** Distance (cells, 10 cm) where far overhead wires begin tapering smoothly into skyline haze (150 m). */
  fadeStart: 1500,
  /** Distance (cells, 10 cm) where far overhead wires finish fading out inside the loaded L0 tile boundary (275 m). */
  maxDist: 2750,
  /** Maximum atmospheric fog blend applied to distant wires (`froxelFog` also runs after `overlay-tbdr`, so cap low to keep dark silhouettes crisp in golden-hour/morning light). */
  fogMax: 0.18,
} as const

/** Pure CPU evaluation of a catenary span at parameter `t` in `[0, 1]` (matches WGSL vertex shader exactly). */
export function evalCatenaryPoint(
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  sagCells: number,
  t: number,
): [number, number, number] {
  const s = Math.max(0, Math.min(1, t))
  const drop = 4 * s * (1 - s) * sagCells
  return [
    ax + (bx - ax) * s,
    ay + (by - ay) * s - drop,
    az + (bz - az) * s,
  ]
}

/** Default parabolic catenary sag (cells) for a horizontal span of `lengthCells` (10 cm cells). */
export function catenarySagForLength(lengthCells: number): number {
  return Math.max(0.12, Math.min(3.2, lengthCells * lengthCells * 0.000025))
}

export interface CatenaryLighting {
  /** Unit direction toward the sun (or moon at night). */
  readonly sunDir: readonly [number, number, number]
  /** Linear HDR direct sun colour (from `march.overlaySun`). */
  readonly sunColor: readonly [number, number, number]
  /** Linear HDR ambient sky colour (from `march.overlayAmbient`). */
  readonly ambientColor: readonly [number, number, number]
  /** Linear HDR horizon / fog in-scatter colour matching the scene's sky & froxel haze. */
  readonly hazeColor: readonly [number, number, number]
  /** Atmospheric extinction coefficient per cell (10 cm). */
  readonly hazeDensity: number
  /** Fog/haze onset distance in cells (10 cm), matching `froxelFog` `nearDist`. */
  readonly hazeNear: number
  /** Daylight factor `0..1`. */
  readonly day: number
  /** Golden-hour low-sun factor `0..1`. */
  readonly goldenLow: number
  /** Optional override for minimum screen-space half-width in pixels (default `0.78`). */
  readonly minHalfPx?: number
  /** Optional override for far fade start/end distances in cells. */
  readonly fadeStart?: number
  readonly maxDist?: number
}

export interface CatenaryWiresStats {
  readonly spans: number
  readonly segments: number
  readonly active: boolean
  readonly uploads: number
}

export interface CatenaryWires {
  /**
   * Updates the anchored GPU instance buffer from a flat stride-8 span array
   * `[ax, ay, az, bx, by, bz, sagCells, radiusCells, ...]` in world cells (10 cm).
   * Subtracts `anchor` in f64 before writing f32 GPU instances so SF coordinates never jitter.
   */
  setSpans(spans: readonly number[], anchor: readonly [number, number, number]): number
  /** Uploads camera, lighting, and temporal uniforms before `overlay-tbdr` begins; returns true when spans will draw. */
  prepare(
    to: Target,
    view: View,
    lighting: CatenaryLighting,
    faced?: GPUTextureView | null,
    temporal?: OverlayTemporal,
  ): boolean
  /** Records the single instanced triangle-strip draw call into an active `(to.color, to.depth[, velocity])` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Standalone draw helper for unit tests and isolated GPU harnesses. */
  draw(
    encoder: GPUCommandEncoder,
    to: Target,
    view: View,
    lighting: CatenaryLighting,
    faced?: GPUTextureView | null,
    velocityView?: GPUTextureView | null,
    temporal?: OverlayTemporal,
  ): void
  readonly count: number
  stats(): CatenaryWiresStats
  clear(): void
  destroy(): void
}

export const CATENARY_WIRES_WGSL = /* wgsl */ `
struct CatenaryU {
  eyeRel: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, day: f32,
  forward: vec3f, goldenLow: f32,
  sunDir: vec3f, hasPrevCam: f32,
  sunColor: vec3f, hazeNear: f32,
  ambientColor: vec3f, hazeDensity: f32,
  hazeColor: vec3f, maxDist: f32,
  viewport: vec2f, jitter: vec2f,
  minHalfPx: f32, aaPadPx: f32, fadeStart: f32, fogMax: f32,
  prevViewProj: mat4x4f,
}
@group(0) @binding(0) var<uniform> u: CatenaryU;
@group(0) @binding(1) var faced: texture_depth_2d;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) edgePx: f32,
  @location(1) coreHalfPx: f32,
  @location(2) coverage: f32,
  @location(3) dist: f32,
  @location(4) tanW: vec3f,
  @location(5) sideDir: vec3f,
  @location(6) viewDir: vec3f,
  @location(7) curClip: vec4f,
  @location(8) prevClip: vec4f,
}

const NEAR_Z = ${NEAR}.0;
const FAR_Z = ${FAR}.0;
const SEGMENTS = ${CATENARY_SEGMENTS}u;

@vertex fn vs(
  @builtin(vertex_index) vid: u32,
  @location(0) aSag: vec4f,
  @location(1) bRad: vec4f,
) -> Out {
  let segIdx = vid >> 1u;
  let side = select(-1.0, 1.0, (vid & 1u) != 0u);
  let t = f32(segIdx) / f32(SEGMENTS);

  let sag = aSag.w;
  let p = mix(aSag.xyz, bRad.xyz, t) - vec3f(0.0, 4.0 * t * (1.0 - t) * sag, 0.0);
  let tanRaw = (bRad.xyz - aSag.xyz) - vec3f(0.0, 4.0 * (1.0 - 2.0 * t) * sag, 0.0);
  let tanLen = length(tanRaw);
  let tanW = select(vec3f(1.0, 0.0, 0.0), tanRaw / tanLen, tanLen > 1e-4);

  let rel = p - u.eyeRel;
  let dist = max(length(rel), 1.0);
  let viewDir = rel / dist;
  let dCenter = dot(rel, u.forward);

  let perpRaw = cross(tanW, viewDir);
  let perpLen = length(perpRaw);
  let fbRaw = cross(tanW, u.up);
  let fbLen = length(fbRaw);
  let sideDir = select(
    select(u.right, fbRaw / max(fbLen, 1e-5), fbLen > 1e-4),
    perpRaw / max(perpLen, 1e-5),
    perpLen > 1e-4,
  );

  // Phone-wire AA: enforce a solid opaque core in the foreground/midground so bright HDR sunlit
  // parapets (4-6 linear) cannot bleed through, while progressively thinning screen-space width
  // with distance so parallel pairs stay delicate hairlines instead of merging into a heavy band.
  let safeD = max(dCenter, NEAR_Z);
  let pixelWorld = (2.0 * safeD * u.tanHalf) / max(u.viewport.y, 1.0);
  let physHalfPx = bRad.w / max(pixelWorld, 1e-5);
  let distFade = 1.0 - smoothstep(u.fadeStart, u.maxDist, dist);
  let distThin = smoothstep(450.0, 2200.0, dist);
  let effMinHalfPx = mix(u.minHalfPx, u.minHalfPx * 0.62, distThin);
  let coreHalfPx = max(physHalfPx, effMinHalfPx);
  let drawHalfPx = coreHalfPx + mix(u.aaPadPx, u.aaPadPx * 0.76, distThin);
  let worldHalf = drawHalfPx * pixelWorld;
  let coverage = distFade;

  let pCorner = p + sideDir * (side * worldHalf);
  let relCorner = pCorner - u.eyeRel;
  let d = dot(relCorner, u.forward);
  let clip = vec4f(
    dot(relCorner, u.right) / (u.tanHalf * u.aspect),
    dot(relCorner, u.up) / u.tanHalf,
    FAR_Z / (FAR_Z - NEAR_Z) * (d - NEAR_Z),
    d,
  );

  var out: Out;
  out.curClip = clip;
  out.pos = vec4f(clip.x - u.jitter.x * clip.w, clip.y - u.jitter.y * clip.w, clip.z, clip.w);
  out.prevClip = u.prevViewProj * vec4f(pCorner, 1.0);
  out.edgePx = side * drawHalfPx;
  out.coreHalfPx = coreHalfPx;
  out.coverage = coverage;
  out.dist = dist;
  out.tanW = tanW;
  out.sideDir = sideDir;
  out.viewDir = viewDir;
  return out;
}

fn evalWireFs(in: Out) -> vec4f {
  // Respect reversed-Z farModel depth when a distant skyline tower occludes the wire.
  let fsize = textureDimensions(faced);
  if (fsize.x > 1u) {
    let behind = textureLoad(faced, min(vec2u(in.pos.xy), fsize - 1u), 0);
    if (behind > in.pos.w * 1.004) { discard; }
  }
  let distPx = abs(in.edgePx);
  // Crisp hairline AA: keep centerline fully opaque while tapering cleanly to zero across the fringe.
  let aaEdge = 1.0 - smoothstep(max(0.0, in.coreHalfPx - 0.10), in.coreHalfPx + 0.50, distPx);
  let alpha = clamp(aaEdge * in.coverage, 0.0, 1.0);
  if (alpha < 0.008) { discard; }

  let vDir = normalize(in.viewDir);
  let tDir = normalize(in.tanW);
  let sDir = normalize(in.sideDir);
  let uCross = clamp(in.edgePx / max(in.coreHalfPx, 0.5), -1.0, 1.0);
  let zCyl = sqrt(max(0.0, 1.0 - uCross * uCross));
  let nCyl = normalize(sDir * uCross - vDir * zCyl);
  let ndl = max(dot(nCyl, u.sunDir), 0.0);

  // Dark weathered steel/oxidized copper overhead cable shaded in linear HDR on the scene's shared
  // light scale. Keep the core dark so backlit morning & golden-hour wires stay crisp graphic
  // silhouettes against bright facades and haze, with only a delicate sunlit edge rim.
  let upFace = clamp(nCyl.y * 0.5 + 0.5, 0.0, 1.0);
  let baseAlbedo = vec3f(0.014, 0.015, 0.018);
  var col = baseAlbedo * (u.ambientColor * (0.45 + 0.55 * upFace) + u.sunColor * (0.15 + 0.85 * ndl) * 0.42);

  // Delicate grazing specular + edge-only golden-hour rim (zero washout on the cable core).
  let halfVec = normalize(u.sunDir - vDir);
  let th = dot(tDir, halfVec);
  let sinTH = sqrt(max(0.0, 1.0 - th * th));
  let edgeMask = pow(abs(uCross), 2.0);
  let specCyl = pow(sinTH, 36.0) * (0.045 + 0.055 * u.goldenLow);
  let sunAlign = pow(max(dot(vDir, u.sunDir), 0.0), 5.0);
  let rim = edgeMask * (specCyl + 0.032 * sunAlign * u.goldenLow);
  col += u.sunColor * rim + u.ambientColor * (0.012 * upFace * edgeMask);

  // Restrained aerial perspective lift (froxelFog also runs after overlay-tbdr, so avoid washing
  // backlit morning/golden-hour mid-distance wires out to pale tan).
  let hazeDist = max(0.0, in.dist - u.hazeNear);
  let fogT = clamp(1.0 - exp(-hazeDist * u.hazeDensity), 0.0, u.fogMax);
  col = mix(col, u.hazeColor, fogT);

  // Premultiplied alpha for smooth coverage AA over linear HDR sky and buildings.
  return vec4f(col * alpha, alpha);
}

struct WireVelOut {
  @location(0) colour: vec4f,
  @location(1) velocity: vec2f,
}

@fragment fn fs(in: Out) -> @location(0) vec4f {
  return evalWireFs(in);
}

@fragment fn fs_vel(in: Out) -> WireVelOut {
  let col = evalWireFs(in);
  if (u.hasPrevCam < 0.5) { return WireVelOut(col, vec2f(0.0)); }
  if (in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) { return WireVelOut(col, vec2f(2.0, 2.0)); }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return WireVelOut(col, prevUV - curUV);
}
`

export async function createCatenaryWires(device: GPUDevice, format: GPUTextureFormat): Promise<CatenaryWires> {
  const module = await shader(device, 'catenary-wires', CATENARY_WIRES_WGSL)
  const bgl = device.createBindGroupLayout({
    label: 'catenary-wires-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const pipelineLayout = device.createPipelineLayout({ label: 'catenary-wires-layout', bindGroupLayouts: [bgl] })
  const vertexState: GPUVertexState = {
    module,
    entryPoint: 'vs',
    buffers: [
      {
        arrayStride: INSTANCE_FLOATS * 4,
        stepMode: 'instance',
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x4' },
          { shaderLocation: 1, offset: 16, format: 'float32x4' },
        ],
      },
    ],
  }
  const colorTarget: GPUColorTargetState = {
    format,
    blend: {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
    },
  }
  const depthStencil: GPUDepthStencilState = {
    format: 'depth24plus',
    depthWriteEnabled: false,
    depthCompare: 'less',
  }
  const [pipeline, pipelineVel] = await Promise.all([
    device.createRenderPipelineAsync({
      label: 'catenary-wires',
      layout: pipelineLayout,
      vertex: vertexState,
      fragment: { module, entryPoint: 'fs', targets: [colorTarget] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
      depthStencil,
    }),
    device.createRenderPipelineAsync({
      label: 'catenary-wires-vel',
      layout: pipelineLayout,
      vertex: vertexState,
      fragment: { module, entryPoint: 'fs_vel', targets: [colorTarget, { format: VELOCITY_FORMAT }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
      depthStencil,
    }),
  ])

  const uniformBuf = device.createBuffer({
    label: 'catenary-wires-u',
    size: UNIFORM_FLOATS * 4,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const instanceBuf = device.createBuffer({
    label: 'catenary-wires-inst',
    size: MAX_CATENARY_SPANS * INSTANCE_FLOATS * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })
  const dummyDepthTex = device.createTexture({
    label: 'catenary-wires-dummy-depth',
    size: [1, 1],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const dummyDepthView = dummyDepthTex.createView()

  const uData = new Float32Array(UNIFORM_FLOATS)
  const instData = new Float32Array(MAX_CATENARY_SPANS * INSTANCE_FLOATS)
  const bindCache = new WeakMap<GPUTextureView, GPUBindGroup>()
  const getBindGroup = (depthView: GPUTextureView): GPUBindGroup => {
    let bg = bindCache.get(depthView)
    if (!bg) {
      bg = device.createBindGroup({
        label: 'catenary-wires-bg',
        layout: bgl,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: depthView },
        ],
      })
      bindCache.set(depthView, bg)
    }
    return bg
  }

  let spanAnchor: [number, number, number] = [0, 0, 0]
  let spanCount = 0
  let uploads = 0
  let prepared = false
  let preparedWriteVel = false
  let preparedBg: GPUBindGroup | null = null

  const prepare: CatenaryWires['prepare'] = (to, view, lighting, faced = null, temporal) => {
    if (spanCount <= 0) {
      prepared = false
      return false
    }
    const aspect = to.size[0] / Math.max(1, to.size[1])
    // Subtract spanAnchor in f64 so San Francisco coordinates stay sub-millimetre accurate in f32.
    const ex = view.eye[0] - spanAnchor[0]
    const ey = view.eye[1] - spanAnchor[1]
    const ez = view.eye[2] - spanAnchor[2]
    const slen = Math.hypot(lighting.sunDir[0], lighting.sunDir[1], lighting.sunDir[2]) || 1

    uData[0] = ex; uData[1] = ey; uData[2] = ez; uData[3] = view.tanHalf
    uData[4] = view.right[0]; uData[5] = view.right[1]; uData[6] = view.right[2]; uData[7] = aspect
    uData[8] = view.up[0]; uData[9] = view.up[1]; uData[10] = view.up[2]; uData[11] = lighting.day
    uData[12] = view.forward[0]; uData[13] = view.forward[1]; uData[14] = view.forward[2]; uData[15] = lighting.goldenLow
    uData[16] = lighting.sunDir[0] / slen; uData[17] = lighting.sunDir[1] / slen; uData[18] = lighting.sunDir[2] / slen
    uData[19] = temporal?.prevView ? 1 : 0
    uData[20] = lighting.sunColor[0]; uData[21] = lighting.sunColor[1]; uData[22] = lighting.sunColor[2]; uData[23] = lighting.hazeNear
    uData[24] = lighting.ambientColor[0]; uData[25] = lighting.ambientColor[1]; uData[26] = lighting.ambientColor[2]; uData[27] = lighting.hazeDensity
    uData[28] = lighting.hazeColor[0]; uData[29] = lighting.hazeColor[1]; uData[30] = lighting.hazeColor[2]; uData[31] = lighting.maxDist ?? CATENARY_DEFAULTS.maxDist
    uData[32] = to.size[0]; uData[33] = to.size[1]
    uData[34] = temporal?.ndcJitter[0] ?? 0; uData[35] = temporal?.ndcJitter[1] ?? 0
    uData[36] = lighting.minHalfPx ?? CATENARY_DEFAULTS.minHalfPx
    uData[37] = CATENARY_DEFAULTS.aaPadPx
    uData[38] = lighting.fadeStart ?? CATENARY_DEFAULTS.fadeStart
    uData[39] = CATENARY_DEFAULTS.fogMax

    if (temporal?.prevView) {
      const pv = temporal.prevView
      const prevLocal: View = {
        ...pv,
        eye: [pv.eye[0] - spanAnchor[0], pv.eye[1] - spanAnchor[1], pv.eye[2] - spanAnchor[2]],
      }
      uData.set(viewProjection(prevLocal, temporal.prevAspect, NEAR, FAR), 40)
    } else {
      uData.fill(0, 40, 56)
    }

    device.queue.writeBuffer(uniformBuf, 0, uData)
    preparedWriteVel = Boolean(temporal?.writeVelocity)
    preparedBg = getBindGroup(faced ?? dummyDepthView)
    prepared = true
    return true
  }

  const record: CatenaryWires['record'] = (pass) => {
    if (!prepared || spanCount <= 0 || !preparedBg) return
    pass.setPipeline(preparedWriteVel ? pipelineVel : pipeline)
    pass.setBindGroup(0, preparedBg)
    pass.setVertexBuffer(0, instanceBuf, 0, spanCount * INSTANCE_FLOATS * 4)
    pass.draw(CATENARY_STRIP_VERTS, spanCount)
  }

  return {
    setSpans(spans, anchor) {
      const ax0 = anchor[0], ay0 = anchor[1], az0 = anchor[2]
      spanAnchor = [ax0, ay0, az0]
      const n = Math.min(MAX_CATENARY_SPANS, Math.floor(spans.length / INSTANCE_FLOATS))
      for (let i = 0; i < n; i++) {
        const s = i * INSTANCE_FLOATS
        instData[s] = spans[s] - ax0
        instData[s + 1] = spans[s + 1] - ay0
        instData[s + 2] = spans[s + 2] - az0
        instData[s + 3] = spans[s + 6] // sagCells
        instData[s + 4] = spans[s + 3] - ax0
        instData[s + 5] = spans[s + 4] - ay0
        instData[s + 6] = spans[s + 5] - az0
        instData[s + 7] = spans[s + 7] // radiusCells
      }
      spanCount = n
      if (n > 0) {
        device.queue.writeBuffer(instanceBuf, 0, instData.subarray(0, n * INSTANCE_FLOATS))
        uploads++
      }
      return n
    },
    prepare,
    record,
    draw(encoder, to, view, lighting, faced = null, velocityView = null, temporal) {
      const effTemporal = velocityView && temporal ? temporal : temporal ? { ...temporal, writeVelocity: false } : undefined
      if (!prepare(to, view, lighting, faced, effTemporal)) return
      const colorAttachments: GPURenderPassColorAttachment[] = [{ view: to.color, loadOp: 'load', storeOp: 'store' }]
      if (velocityView && effTemporal?.writeVelocity) {
        colorAttachments.push({ view: velocityView, loadOp: 'load', storeOp: 'store' })
      }
      const pass = encoder.beginRenderPass({
        label: 'catenary-wires-pass',
        colorAttachments,
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      record(pass)
      pass.end()
    },
    get count() { return spanCount },
    stats() {
      return {
        spans: spanCount,
        segments: spanCount * CATENARY_SEGMENTS,
        active: prepared && spanCount > 0,
        uploads,
      }
    },
    clear() {
      spanCount = 0
      prepared = false
    },
    destroy() {
      uniformBuf.destroy()
      instanceBuf.destroy()
      dummyDepthTex.destroy()
    },
  }
}
