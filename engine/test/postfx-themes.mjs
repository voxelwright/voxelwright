// Real headless Chrome WebGPU verification for surface-locked Look Themes, albedo-preserving bloom,
// McGuire velocity-tile per-object motion blur, halo-free DoF & bright-lamp anamorphic bokeh,
// silhouette-guided EASU AA, optical-flow-free frame interpolation, and 32x-64x Cinema Photo Mode (#601).
//
//   node engine/test/postfx-themes.mjs
import { start } from './kit.mjs'

const { url, page: open, check, failures, finish } = await start()

try {
  const page = await open({ size: [800, 600], dpr: 1 })
  const harnessUrl = `${url}/postfx-themes-harness.html`
  await page.route(harnessUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><meta charset="utf-8"><title>Voxelwright PostFX & Themes WebGPU Test</title>',
    }),
  )
  await page.goto(harnessUrl)

  const report = await page.evaluate(async () => {
    /** @type {any} */
    const gpuMod = await import('/probe/gpu.ts')
    /** @type {any} */
    const looksMod = await import('/page/looks.ts')
    /** @type {any} */
    const glowMod = await import('/page/glow.ts')
    /** @type {any} */
    const taaMod = await import('/page/taa.ts')
    /** @type {any} */
    const photoMod = await import('/page/photo.ts')

    const gpu = await gpuMod.openGpu()
    const { device } = gpu

    const W = 384
    const H = 256

    // IEEE-754 float16 -> float32 decoder preserving NaN/Inf/sign.
    /** @param {number} h */
    const f16ToF32 = (h) => {
      const sign = (h & 0x8000) !== 0 ? -1 : 1
      const exp = (h >> 10) & 0x1f
      const frac = h & 0x3ff
      if (exp === 0) return frac === 0 ? sign * 0 : sign * Math.pow(2, -14) * (frac / 1024)
      if (exp === 31) return frac === 0 ? sign * Infinity : NaN
      return sign * Math.pow(2, exp - 15) * (1 + frac / 1024)
    }

    const rowBytesU8 = Math.ceil((W * 4) / 256) * 256
    const rowBytesF16 = Math.ceil((W * 8) / 256) * 256
    const readBufU8 = device.createBuffer({ size: rowBytesU8 * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const readBufF16 = device.createBuffer({ size: rowBytesF16 * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

    /** @param {GPUTexture} tex */
    const readRgba8 = async (tex) => {
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: readBufU8, bytesPerRow: rowBytesU8, rowsPerImage: H }, [W, H])
      device.queue.submit([enc.finish()])
      await readBufU8.mapAsync(GPUMapMode.READ)
      const mapped = new Uint8Array(readBufU8.getMappedRange())
      const out = new Uint8Array(W * H * 4)
      for (let y = 0; y < H; y++) {
        out.set(mapped.subarray(y * rowBytesU8, y * rowBytesU8 + W * 4), y * W * 4)
      }
      readBufU8.unmap()
      return out
    }

    /** @param {GPUTexture} tex */
    const readRgba16f = async (tex) => {
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: readBufF16, bytesPerRow: rowBytesF16, rowsPerImage: H }, [W, H])
      device.queue.submit([enc.finish()])
      await readBufF16.mapAsync(GPUMapMode.READ)
      const mapped = new Uint16Array(readBufF16.getMappedRange())
      const out = new Float32Array(W * H * 4)
      const rowU16 = rowBytesF16 >> 1
      for (let y = 0; y < H; y++) {
        const s = y * rowU16
        const d = y * W * 4
        for (let x = 0; x < W * 4; x++) out[d + x] = f16ToF32(mapped[s + x])
      }
      readBufF16.unmap()
      return out
    }

    // Channel mapping: gpu.format may be bgra8unorm or rgba8unorm; map R,G,B consistently!
    const isBgra = gpu.format === 'bgra8unorm'
    const cR = isBgra ? 2 : 0
    const cG = 1
    const cB = isBgra ? 0 : 2

    // Synthetic G-buffer scene generator covering all test modes:
    //   mode 0: Architectural brick facade (plane 10, face 1) with smooth horizontal lighting ramp + 90-deg adjacent plane (plane 20, face 5)
    //           + bright neon lamp emitter + open sky + camera shift parameter for 3D world-lock check.
    //   mode 1: McGuire motion blur scene: static checkerboard left half + moving vertical bar right half (velX = +16 px).
    //   mode 2: Halo-free DoF + anamorphic bokeh scene: sharp crimson foreground (z = 50) beside blurred blue background (z = 400) with bright lamp.
    //   mode 3: Silhouette-guided EASU scene: slanted 18-deg isoluminant building silhouette between plane 10 and plane 24.
    //   mode 4: Frame interpolation scene: translating foreground box at shiftX with exact analytic velocity.
    //   mode 5: 32x-64x Cinema Photo Mode high-frequency slanted architectural grid (supports Halton jitter and 4x4 reference).
    //   mode 6: high-frequency detail at three depths, broad bars at the lens rim. shiftX offsets the focus depth in cells.
    const GEN_WGSL = /* wgsl */ `
struct GenU {
  // x: mode, y: shiftX (px), z: shiftY (px), w: velXpx
  p0: vec4f,
  // xy: W, H, zw: jitterX, jitterY
  p1: vec4f,
}
@group(0) @binding(0) var<uniform> gu: GenU;
@group(0) @binding(1) var colorOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var vis0Out: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(3) var vis1Out: texture_storage_2d<rgba32float, write>;
@group(0) @binding(4) var surfOut: texture_storage_2d<rgba16float, write>;

struct QuadOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> QuadOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: QuadOut;
  o.pos = vec4f(p * 2.0 - 1.0, 0.5, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}

fn normDepth(z: f32) -> f32 {
  if (z >= 1.0e5) { return 0.0; }
  return clamp(1.0 / max(z, 1.0), 0.0, 1.0);
}

struct Sample {
  col: vec3f,
  albedo: vec3f,
  reactive: f32,
  vel: vec2f,
  z: f32,
  face: u32,
  cell: vec3i,
  valid: bool,
}

fn evalMode(fx: f32, fy: f32) -> Sample {
  let mode = u32(gu.p0.x + 0.5);
  let sx = gu.p0.y;
  let sy = gu.p0.z;
  let velPx = gu.p0.w;
  let Wf = gu.p1.x;
  let Hf = gu.p1.y;
  var s: Sample;
  s.col = vec3f(0.32, 0.52, 0.84);
  s.albedo = vec3f(1.0);
  s.reactive = 0.0;
  s.vel = vec2f(0.0);
  s.z = 1.0e6;
  s.face = 0u;
  s.cell = vec3i(0);
  s.valid = false;

  if (mode == 0u) {
    // Architectural street scene:
    //   Left/center building (plane 10, face 1, x in [40..240] + sx, y in [40..220] + sy):
    //     - Upper band (y - sy in [40..150]): brick/mortar checkerboard albedo * smooth horizontal lighting ramp (0.20..2.20)
    //     - Lower band (y - sy in [150..220]): uniform stucco albedo (0.72) * same smooth horizontal lighting ramp (tests cel steps!)
    //   Right adjacent 90-degree corner building (plane 20, face 5, x in [240..330] + sx, y in [40..220] + sy, same depth z=80):
    //     - Warm sunlit plaster wall + bright red/amber neon lamp sign inside [272..292, 95..115]
    //   Rest: open sky (marched = false).
    let lx = fx - sx;
    let ly = fy - sy;
    if (lx >= 40.0 && lx < 240.0 && ly >= 40.0 && ly < 220.0) {
      s.valid = true;
      s.z = 80.0;
      s.face = 1u;
      // World-locked cell coords stay tied to (lx, ly) even when camera shifts by (sx, sy)!
      s.cell = vec3i(10, i32(floor(ly * 0.5)), i32(floor(lx * 0.5)));
      let rampT = clamp((lx - 40.0) / 200.0, 0.0, 1.0);
      let light = mix(0.22, 2.35, rampT);
      if (ly < 150.0) {
        // Fine architectural brick-and-mortar albedo variation inside a SINGLE visSurfTag plane:
        // alternating terracotta brick [0.64, 0.30, 0.24] vs warm lighter brick [0.74, 0.44, 0.36]
        // (close enough in luma that naive non-demodulated cel crushes them into one band, while demodulated cel keeps them crisp!).
        let isAlt = ((i32(floor(lx)) % 4) < 2) == ((i32(floor(ly)) % 4) < 2);
        s.albedo = select(vec3f(0.56, 0.26, 0.20), vec3f(0.78, 0.48, 0.38), isAlt);
      } else {
        s.albedo = vec3f(0.72, 0.70, 0.66);
      }
      s.col = s.albedo * vec3f(light, light * 0.96, light * 0.90);
      s.vel = vec2f(velPx / Wf, 0.0);
    } else if (lx >= 240.0 && lx < 330.0 && ly >= 40.0 && ly < 220.0) {
      s.valid = true;
      s.z = 80.0; // exact same depth as plane 10 so ONLY visSurfTag distinguishes the 90-degree architectural corner!
      s.face = 5u;
      s.cell = vec3i(i32(floor((lx - 240.0) * 0.5)), i32(floor(ly * 0.5)), 20);
      if (lx >= 272.0 && lx < 292.0 && ly >= 95.0 && ly < 115.0) {
        // Bright saturated crimson/amber neon lamp emitter (surfaceAux.a = 0.55).
        s.albedo = vec3f(1.0);
        s.reactive = 0.55;
        s.col = vec3f(7.2, 1.1, 0.35);
      } else {
        s.albedo = vec3f(0.76, 0.68, 0.58);
        s.col = s.albedo * vec3f(1.15, 1.05, 0.92);
      }
    }
  } else if (mode == 1u) {
    // McGuire motion blur test:
    //   Left half (x < 160): static crisp vertical bars (period 8 px), z = 45, vel = 0.
    //   Right half (x >= 160): dark static background (z = 240, vel = 0) with a bright moving vertical bar
    //     at x in [250..274] (z = 40, velX = velPx px/frame).
    s.valid = true;
    if (fx < 160.0) {
      let stripe = (i32(floor(fx / 4.0)) & 1) == 0;
      s.col = select(vec3f(0.14, 0.16, 0.20), vec3f(0.86, 0.84, 0.78), stripe);
      s.albedo = s.col;
      s.z = 45.0;
      s.vel = vec2f(0.0);
      s.face = 1u;
      s.cell = vec3i(10, i32(fy), i32(fx));
    } else if (fx >= 250.0 && fx < 274.0 && fy >= 48.0 && fy < 208.0) {
      s.col = vec3f(1.45, 0.55, 0.18);
      s.albedo = vec3f(0.9, 0.4, 0.2);
      s.z = 40.0;
      s.vel = vec2f(velPx / Wf, 0.0);
      s.face = 1u;
      s.cell = vec3i(22, i32(fy), i32(fx));
    } else {
      s.col = vec3f(0.08, 0.10, 0.14);
      s.albedo = vec3f(0.3, 0.3, 0.35);
      s.z = 240.0;
      s.vel = vec2f(0.0);
      s.face = 3u;
      s.cell = vec3i(i32(fx), 4, i32(fy));
    }
  } else if (mode == 2u) {
    // Halo-free DoF & Bright-Lamp Anamorphic Bokeh test:
    //   Focus plane at z = 50.
    //   Sharp foreground crimson/magenta block: x in [60..170], y in [48..208], z = 50 (in-focus, coc = 0).
    //   Far out-of-focus cool-blue background: z = 420 (large positive coc), with high-frequency vertical blue/cyan stripes
    //     at x in [210..340] (to verify background blurs cleanly) and a bright lamp dot at (280, 128) (surfaceAux.a = 0.55).
    s.valid = true;
    if (fx >= 60.0 && fx < 170.0 && fy >= 48.0 && fy < 208.0) {
      s.col = vec3f(1.60, 0.06, 0.12);
      s.albedo = vec3f(0.90, 0.10, 0.12);
      s.z = 50.0;
      s.face = 1u;
      s.cell = vec3i(15, i32(fy), i32(fx));
    } else {
      s.z = 420.0;
      s.face = 5u;
      s.cell = vec3i(i32(fx), i32(fy), 60);
      let dLamp = length(vec2f(fx - 280.0, fy - 128.0));
      if (dLamp < 3.5) {
        s.col = vec3f(8.5, 7.2, 4.2);
        s.albedo = vec3f(1.0);
        s.reactive = 0.55;
      } else if (fx >= 200.0 && fx < 250.0) {
        let st = (i32(floor(fx / 2.0)) & 1) == 0;
        s.col = select(vec3f(0.06, 0.20, 0.52), vec3f(0.28, 0.62, 0.96), st);
        s.albedo = vec3f(0.4, 0.6, 0.9);
      } else {
        s.col = vec3f(0.05, 0.24, 0.62);
        s.albedo = vec3f(0.25, 0.45, 0.85);
      }
    }
  } else if (mode == 3u) {
    // Silhouette-guided EASU test: slanted ~18 deg building silhouette in normalized screen space
    // (nearly isoluminant warm terracotta vs cool blue-slate wall, distinct visSurfTag!).
    let uvX = fx / Wf;
    let uvY = fy / Hf;
    let edgeU = 0.48 + (uvY - 0.5) * 0.22;
    s.valid = true;
    if (uvX < edgeU) {
      s.col = vec3f(0.76, 0.44, 0.28); // luma ~ 0.488
      s.albedo = s.col;
      s.z = 40.0;
      s.face = 1u;
      s.cell = vec3i(12, i32(floor(uvY * 256.0)), i32(floor(uvX * 384.0)));
    } else {
      s.col = vec3f(0.28, 0.56, 0.72); // luma ~ 0.512 (nearly isoluminant with warm wall!)
      s.albedo = s.col;
      s.z = 140.0;
      s.face = 5u;
      s.cell = vec3i(i32(floor(uvX * 384.0)), i32(floor(uvY * 256.0)), 42);
    }
  } else if (mode == 4u) {
    // Frame interpolation test: moving bright warm box centered at (160 + sx, 128) on clean textured slate bg.
    let cx = 160.0 + sx;
    s.valid = true;
    if (abs(fx - cx) <= 28.0 && abs(fy - 128.0) <= 36.0) {
      s.col = vec3f(0.95, 0.68, 0.24);
      s.albedo = s.col;
      s.z = 35.0;
      s.vel = vec2f(-velPx / Wf, 0.0); // prevUV - currUV: box moved +velPx right -> prev is -velPx left!
      s.face = 1u;
      s.cell = vec3i(18, i32(fy), i32(fx));
    } else {
      s.col = vec3f(0.14, 0.18, 0.26);
      s.albedo = s.col;
      s.z = 160.0;
      s.vel = vec2f(0.0);
      s.face = 3u;
      s.cell = vec3i(i32(fx), 2, i32(fy));
    }
  } else if (mode == 6u) {
    s.valid = true;
    let nearPatch = abs(fx - 134.0) < 12.0;
    let farPatch = abs(fx - 238.0) < 12.0;
    let stripe = select(10.0, 2.0, nearPatch || farPatch || abs(fx - 192.0) < 28.0);
    s.col = vec3f(select(0.04, 0.8, fract(fx / (2.0 * stripe)) < 0.5));
    s.albedo = s.col;
    s.z = select(select(300.0 + sx, 1000.0, farPatch), 25.0, nearPatch);
    if (fx < 80.0 && fy < 80.0) { s.z = 250.0 + 3.0 * fy; } // underside of a deck
  } else {
    // Mode 5: Cinema Photo Mode high-frequency slanted grid (~18 deg) for 32x-64x Halton supersampling proof.
    let ca = 0.9510565;
    let sa = 0.3090170;
    let rot = vec2f(fx * ca - fy * sa, fx * sa + fy * ca);
    let period = 7.0;
    let gx = abs(fract(rot.x / period + 0.5) - 0.5) * period;
    let gy = abs(fract(rot.y / period + 0.5) - 0.5) * period;
    let dLine = min(gx, gy);
    let lineMask = 1.0 - smoothstep(0.35, 0.55, dLine);
    let diag = abs(fract((fx * 0.848 + fy * 0.530) / 5.5 + 0.5) - 0.5) * 5.5;
    let diagMask = 1.0 - smoothstep(0.30, 0.45, diag);
    s.col = mix(vec3f(0.16, 0.20, 0.28), vec3f(0.92, 0.88, 0.78), max(lineMask, diagMask * 0.75));
    s.albedo = s.col;
    s.z = 60.0;
    s.valid = true;
    s.face = 1u;
    s.cell = vec3i(10, i32(fy), i32(fx));
  }
  return s;
}

@compute @workgroup_size(8, 8)
fn cs_gen(@builtin(global_invocation_id) gid: vec3u) {
  let dim = vec2u(gu.p1.xy);
  if (gid.x >= dim.x || gid.y >= dim.y) { return; }
  let px = vec2i(gid.xy);
  let fx = f32(px.x) + 0.5 + gu.p1.z;
  let fy = f32(px.y) + 0.5 + gu.p1.w;
  let s = evalMode(fx, fy);
  let d = normDepth(s.z);
  let w = select(0u, (1u << 23u) | (s.face << 20u), s.valid);
  textureStore(colorOut, px, vec4f(s.col, 1.0));
  textureStore(vis0Out, px, vec4u(bitcast<u32>(s.cell.x), bitcast<u32>(s.cell.y), bitcast<u32>(s.cell.z), w));
  textureStore(vis1Out, px, vec4f(select(-1.0, s.z, s.valid), -1.0, 0.0, d));
  textureStore(surfOut, px, vec4f(s.albedo, s.reactive));
}

@compute @workgroup_size(8, 8)
fn cs_gen_ref(@builtin(global_invocation_id) gid: vec3u) {
  let dim = vec2u(gu.p1.xy);
  if (gid.x >= dim.x || gid.y >= dim.y) { return; }
  let px = vec2i(gid.xy);
  var acc = vec3f(0.0);
  for (var sy = 0; sy < 4; sy++) {
    for (var sx = 0; sx < 4; sx++) {
      let fx = f32(px.x) + (f32(sx) + 0.5) * 0.25;
      let fy = f32(px.y) + (f32(sy) + 0.5) * 0.25;
      acc += evalMode(fx, fy).col;
    }
  }
  textureStore(colorOut, px, vec4f(acc * (1.0 / 16.0), 1.0));
}

struct DvOut {
  @location(0) vel: vec2f,
  @builtin(frag_depth) depth: f32,
}
@fragment fn fs_dv(in: QuadOut) -> DvOut {
  let fx = in.uv.x * gu.p1.x + gu.p1.z;
  let fy = in.uv.y * gu.p1.y + gu.p1.w;
  let s = evalMode(fx, fy);
  return DvOut(s.vel, normDepth(s.z));
}
`
    const genMod = await gpuMod.shader(device, 'postfx-gen', GEN_WGSL)
    const genCsLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    const genDvLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
    })
    const [genCsPipe, genRefPipe, genDvPipe] = await Promise.all([
      device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [genCsLayout] }), compute: { module: genMod, entryPoint: 'cs_gen' } }),
      device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [genCsLayout] }), compute: { module: genMod, entryPoint: 'cs_gen_ref' } }),
      device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [genDvLayout] }),
        vertex: { module: genMod, entryPoint: 'vs' },
        fragment: { module: genMod, entryPoint: 'fs_dv', targets: [{ format: 'rg16float' }] },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
      }),
    ])

    const makeTex = (label, format, usage, size = [W, H]) => device.createTexture({ label, size, format, usage })
    const RW_TEX = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    const colorTex = makeTex('gen-col', 'rgba16float', RW_TEX)
    const color2Tex = makeTex('gen-col2', 'rgba16float', RW_TEX)
    const refTex = makeTex('gen-ref', 'rgba16float', RW_TEX)
    const vis0Tex = makeTex('gen-vis0', 'rgba32uint', RW_TEX)
    const vis1Tex = makeTex('gen-vis1', 'rgba32float', RW_TEX)
    const surfTex = makeTex('gen-surf', 'rgba16float', RW_TEX)
    const velTex = makeTex('gen-vel', 'rg16float', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING)
    const depthTex = makeTex('gen-depth', 'depth32float', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING)
    const prevDepthTex = makeTex('gen-prev-depth', 'depth32float', GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING)
    const outTex = makeTex('glow-out', gpu.format, GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC)

    const colorView = colorTex.createView()
    const color2View = color2Tex.createView()
    const refView = refTex.createView()
    const vis0View = vis0Tex.createView()
    const vis1View = vis1Tex.createView()
    const surfView = surfTex.createView()
    const velView = velTex.createView()
    const depthView = depthTex.createView()
    const prevDepthView = prevDepthTex.createView()
    const outView = outTex.createView()

    const genUbo = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const makeGenBind = (colOutView) => device.createBindGroup({
      layout: genCsLayout,
      entries: [
        { binding: 0, resource: { buffer: genUbo } },
        { binding: 1, resource: colOutView },
        { binding: 2, resource: vis0View },
        { binding: 3, resource: vis1View },
        { binding: 4, resource: surfView },
      ],
    })
    const genBindA = makeGenBind(colorView)
    const genBindB = makeGenBind(color2View)
    const genBindRef = makeGenBind(refView)
    const genDvBind = device.createBindGroup({ layout: genDvLayout, entries: [{ binding: 0, resource: { buffer: genUbo } }] })

    const renderScene = (mode, opts = {}) => {
      const { shiftX = 0, shiftY = 0, velPx = 0, jitter = [0, 0], target = 'a', depthTarget = depthView, rw = W, rh = H } = opts
      device.queue.writeBuffer(genUbo, 0, new Float32Array([mode, shiftX, shiftY, velPx, rw, rh, jitter[0], jitter[1]]))
      const enc = device.createCommandEncoder()
      const cp = enc.beginComputePass()
      cp.setPipeline(genCsPipe)
      cp.setBindGroup(0, target === 'b' ? genBindB : genBindA)
      cp.dispatchWorkgroups(Math.ceil(rw / 8), Math.ceil(rh / 8))
      cp.end()
      const rp = enc.beginRenderPass({
        colorAttachments: [{ view: velView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
        depthStencilAttachment: { view: depthTarget, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      rp.setViewport(0, 0, rw, rh, 0, 1)
      rp.setScissorRect(0, 0, rw, rh)
      rp.setPipeline(genDvPipe)
      rp.setBindGroup(0, genDvBind)
      rp.draw(3)
      rp.end()
      device.queue.submit([enc.finish()])
    }

    const renderRef = async (mode) => {
      device.queue.writeBuffer(genUbo, 0, new Float32Array([mode, 0, 0, 0, W, H, 0, 0]))
      const enc = device.createCommandEncoder()
      const cp = enc.beginComputePass()
      cp.setPipeline(genRefPipe)
      cp.setBindGroup(0, genBindRef)
      cp.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8))
      cp.end()
      device.queue.submit([enc.finish()])
      return readRgba16f(refTex)
    }

    const blit = await glowMod.glow(gpu)
    const warmedLook = await blit.warmLook()
    const taa = await taaMod.createTaa(device, [W, H])
    const photo = await photoMod.createPhotoMode(device, [W, H])

    const srcA = { texture: colorTex, color: colorView, size: [W, H], allocSize: [W, H] }
    const buffers = { vis0: vis0View, vis1: vis1View, surfaceAux: surfView, velocity: velView, depth: depthView, renderSize: [W, H], allocSize: [W, H] }

    // ── Test 1: All Look Themes render cleanly (0 faults/NaNs) & produce distinct outputs ────────
    renderScene(0, { velPx: 8 })
    // The harness page has no `?tonemap=`, so the default curve is the calibrated one; four renders of the same HDR
    // texture through a second pass. (The curve is read once per page in glow/tonemap.ts since #1603, so a
    // `glow.ts?query` re-import would share it and could not prove the default.)
    const tonemapMod = await import('/page/glow/tonemap.ts')
    const gt7 = await glowMod.glow(gpu)
    const captureGt7 = async (day, lowSun, pass = gt7) => {
      const enc = device.createCommandEncoder()
      pass(enc, srcA, outView, 0, 0, [1, 0], 1 - day, undefined, 0, 0, null, null, null, null, day, 1, lowSun)
      device.queue.submit([enc.finish()])
      return readRgba8(outTex)
    }
    const noon = await captureGt7(1, 0), horizon = await captureGt7(1, 1)
    const midnight = await captureGt7(0, 0), moon = await captureGt7(0, 1)
    const daylightDrop = horizon.reduce((sum, value, i) => sum + value - noon[i], 0) / (W * H * 3)
    const nightEqual = midnight.every((v, i) => v === moon[i])
    const defaultNoon = await captureGt7(1, 0, blit)
    const defaultIsGt7 = !new URLSearchParams(location.search).has('tonemap') && tonemapMod.GT7 && !tonemapMod.TONEMAP_ACES
      && /displayColor\(x: vec3f\) -> vec3f \{ return tonemapGt7\(x\); \}/.test(tonemapMod.DISPLAY)
      && noon.every((v, i) => v === defaultNoon[i])
    gt7.destroy()
    /** @type {Record<string, Uint8Array>} */
    const themePixels = {}
    const themeLumas = {}
    for (const id of looksMod.LOOK_THEME_IDS) {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: id,
        buffers,
        albedoPreserveBloom: true,
      })
      device.queue.submit([enc.finish()])
      const px = await readRgba8(outTex)
      themePixels[id] = px
      let sum = 0
      for (let i = 0; i < px.length; i += 4) {
        sum += (0.2126 * px[i + cR] + 0.7152 * px[i + cG] + 0.0722 * px[i + cB]) / 255
      }
      themeLumas[id] = sum / (W * H)
    }
    // Check pairwise distinctiveness across all themes
    let minPairDiff = Infinity
    let minPairNames = ''
    for (let a = 0; a < looksMod.LOOK_THEME_IDS.length; a++) {
      for (let b = a + 1; b < looksMod.LOOK_THEME_IDS.length; b++) {
        const idA = looksMod.LOOK_THEME_IDS[a]
        const idB = looksMod.LOOK_THEME_IDS[b]
        const pA = themePixels[idA]
        const pB = themePixels[idB]
        let diff = 0
        for (let i = 0; i < pA.length; i += 4) {
          diff += (Math.abs(pA[i + cR] - pB[i + cR]) + Math.abs(pA[i + cG] - pB[i + cG]) + Math.abs(pA[i + cB] - pB[i + cB])) / (3 * 255)
        }
        diff /= (W * H)
        if (diff < minPairDiff) {
          minPairDiff = diff
          minPairNames = `${idA} vs ${idB}`
        }
      }
    }

    // At this focal length the sun straddles the roof at row 40. Turn the camera
    // halfway round: open sky changes, but the wall under the same disc stays solid.
    const retroViews = []
    for (const facing of [-1, 1]) {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1, 0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'retrowave', buffers,
        view: { eye: [0, 0, 0], forward: [0, 0, facing], right: [-facing, 0, 0], up: [0, 1, 0], tanHalf: 0.28 },
      })
      device.queue.submit([enc.finish()])
      retroViews.push(await readRgba8(outTex))
    }
    const redAt = (pixels, y) => pixels[(y * W + 315) * 4 + cR]
    const sunChange = redAt(retroViews[0], 30) - redAt(retroViews[1], 30)
    const lamp = (105 * W + 282) * 4
    const lampRedOverGreen = retroViews[0][lamp + cR] - retroViews[0][lamp + cG]
    const wallChange = redAt(retroViews[0], 56) - redAt(retroViews[1], 56)

    // Also verify backward-compat plain glow call (no `look` argument) matches natural cleanly!
    {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1])
      device.queue.submit([enc.finish()])
    }
    const plainPx = await readRgba8(outTex)
    let plainNonZero = 0
    for (let i = 0; i < plainPx.length; i += 4) {
      if (plainPx[i + cR] + plainPx[i + cG] + plainPx[i + cB] > 0) plainNonZero++
    }

    // ── Test 2: Spider-Verse & Ghibli cel quantization preserves brick albedo sharpness across shading steps ──
    const measureBrickContrast = (px) => {
      // Measure alternating 2x2 brick tile albedo sharpness across the smooth horizontal lighting ramp (x in [50..230], y in [50..140]).
      let diffSum = 0
      let count = 0
      for (let y = 50; y < 140; y += 4) {
        for (let x = 52; x < 228; x += 4) {
          const iA = (y * W + x) * 4       // tile A
          const iB = (y * W + (x + 2)) * 4 // adjacent tile B
          const d = (Math.abs(px[iA + cR] - px[iB + cR]) + Math.abs(px[iA + cG] - px[iB + cG]) + Math.abs(px[iA + cB] - px[iB + cB])) / (3 * 255)
          diffSum += d
          count++
        }
      }
      return diffSum / Math.max(1, count)
    }
    // Also verify lighting cel quantization actually created stepped plateaus on the smooth stucco band (y=185, x=55..225).
    const measurePlateauFrac = (px) => {
      let flat = 0
      let total = 0
      const y = 185
      for (let x = 55; x < 225; x++) {
        const i0 = (y * W + x) * 4
        const i1 = (y * W + x + 1) * 4
        const l0 = (0.2126 * px[i0 + cR] + 0.7152 * px[i0 + cG] + 0.0722 * px[i0 + cB]) / 255
        const l1 = (0.2126 * px[i1 + cR] + 0.7152 * px[i1 + cG] + 0.0722 * px[i1 + cB]) / 255
        if (Math.abs(l1 - l0) < 0.004) flat++
        total++
      }
      return flat / Math.max(1, total)
    }
    const brickContrastNatural = measureBrickContrast(themePixels.natural)
    const brickContrastSpider = measureBrickContrast(themePixels.spiderverse)
    const brickContrastGhibli = measureBrickContrast(themePixels.ghibli)
    // Run Spider-Verse WITHOUT surfaceAux (naive non-demodulated cel) for comparison proof!
    {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'spiderverse',
        buffers: { vis0: vis0View, vis1: vis1View, depth: depthView, renderSize: [W, H], allocSize: [W, H] },
      })
      device.queue.submit([enc.finish()])
    }
    const spiderNoDemodPx = await readRgba8(outTex)
    const brickContrastSpiderNoDemod = measureBrickContrast(spiderNoDemodPx)
    const spiderPlateau = measurePlateauFrac(themePixels.spiderverse)

    // ── Test 3: visSurfTag 1-px architectural ink outlines trigger strictly on plane edges ─────────
    // Inspect at y = 180 (uniform stucco band, zero brick noise) across the 90-deg corner x = 239 (plane 10 edge) vs x = 240 (plane 20)
    // and interior x = 236 (un-inked stucco). Also verify sky silhouette at x = 40 vs x = 39 (sky) and x = 42 (interior).
    const lumaAt = (px, x, y) => {
      const i = (y * W + x) * 4
      return (0.2126 * px[i + cR] + 0.7152 * px[i + cG] + 0.0722 * px[i + cB]) / 255
    }
    const spCornerInk = lumaAt(themePixels.spiderverse, 239, 180)
    const spInteriorL = lumaAt(themePixels.spiderverse, 236, 180)
    const spInteriorR = lumaAt(themePixels.spiderverse, 242, 180)
    const spSkyEdgeInk = lumaAt(themePixels.spiderverse, 40, 180)
    const spSkyOutside = lumaAt(themePixels.spiderverse, 39, 180)
    const spOnePxCheck = lumaAt(themePixels.spiderverse, 238, 180) // 1 px inside from corner edge -> must NOT be inked!

    const bpCornerInk = lumaAt(themePixels.blueprint, 239, 180)
    const bpInteriorL = lumaAt(themePixels.blueprint, 236, 180)
    const bpOnePxCheck = lumaAt(themePixels.blueprint, 238, 180)

    // ── Test 4: World-locked grain/halftone sticks to 3D buildings across camera shift ─────────────
    renderScene(0, { shiftX: 17, shiftY: 9, velPx: 0 })
    const encShift = device.createCommandEncoder()
    blit(encShift, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
      theme: 'ghibli',
      buffers,
      reducedMotion: true,
    })
    device.queue.submit([encShift.finish()])
    const ghibliShiftedPx = await readRgba8(outTex)
    // Re-render unshifted Ghibli with reducedMotion=true & velPx=0 for exact surface-lock comparison.
    renderScene(0, { shiftX: 0, shiftY: 0, velPx: 0 })
    const encUnshift = device.createCommandEncoder()
    blit(encUnshift, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
      theme: 'ghibli',
      buffers,
      reducedMotion: true,
    })
    device.queue.submit([encUnshift.finish()])
    const ghibliBasePx = await readRgba8(outTex)
    // Compare same 3D building interior point (x, y) in base vs (x + 17, y + 9) in shifted!
    let worldLockDiff = 0
    let worldLockCount = 0
    for (let y = 160; y < 200; y++) {
      for (let x = 80; x < 200; x++) {
        const i0 = (y * W + x) * 4
        const i1 = ((y + 9) * W + (x + 17)) * 4
        worldLockDiff += (Math.abs(ghibliBasePx[i0 + cR] - ghibliShiftedPx[i1 + cR]) + Math.abs(ghibliBasePx[i0 + cG] - ghibliShiftedPx[i1 + cG]) + Math.abs(ghibliBasePx[i0 + cB] - ghibliShiftedPx[i1 + cB])) / (3 * 255)
        worldLockCount++
      }
    }
    worldLockDiff /= Math.max(1, worldLockCount)

    // Albedo-preserving bloom chroma check around crimson neon lamp at (282, 105) at dusk/night (night = 0.85):
    // Halo pixel 6 px outside lamp at (298, 105) must preserve saturated crimson chroma (R >> G and R >> B)!
    {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0.85, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'natural',
        buffers,
        albedoPreserveBloom: true,
      })
      device.queue.submit([enc.finish()])
    }
    const nightBloomPx = await readRgba8(outTex)
    const haloI = (105 * W + 298) * 4
    const bloomHaloR = nightBloomPx[haloI + cR] / 255
    const bloomHaloG = nightBloomPx[haloI + cG] / 255
    const bloomHaloB = nightBloomPx[haloI + cB] / 255

    // Render-resolution bloom sizing (#704): bloom scratch allocates at bloomAllocSize (render backing cap)
    // and blooms at bloomSize while still compositing onto full output size with intact crimson lamp halo.
    let fullBloomBytes = 0
    let scaledBloomBytes = 0
    let scaledHaloR = 0, scaledHaloG = 0, scaledHaloB = 0
    {
      const gFull = await glowMod.glow(gpu)
      const b0 = gpu.ledger.snapshot().textureBytes
      const enc0 = device.createCommandEncoder()
      gFull(enc0, { ...srcA, bloomSize: [W, H], bloomAllocSize: [W, H] }, outView, 0, 0, [1.0, 0.0], 0.85, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'natural',
        buffers,
        albedoPreserveBloom: true,
      })
      device.queue.submit([enc0.finish()])
      fullBloomBytes = gpu.ledger.snapshot().textureBytes - b0
      gFull.destroy()

      const gScaled = await glowMod.glow(gpu)
      const b1 = gpu.ledger.snapshot().textureBytes
      const enc1 = device.createCommandEncoder()
      gScaled(enc1, { ...srcA, bloomSize: [W >> 1, H >> 1], bloomAllocSize: [W >> 1, H >> 1] }, outView, 0, 0, [1.0, 0.0], 0.85, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'natural',
        buffers,
        albedoPreserveBloom: true,
      })
      device.queue.submit([enc1.finish()])
      scaledBloomBytes = gpu.ledger.snapshot().textureBytes - b1
      const scaledBloomPx = await readRgba8(outTex)
      scaledHaloR = scaledBloomPx[haloI + cR] / 255
      scaledHaloG = scaledBloomPx[haloI + cG] / 255
      scaledHaloB = scaledBloomPx[haloI + cB] / 255
      gScaled.destroy()
    }

    // ── Test 5: True McGuire Velocity-Tile Per-Object Motion Blur + Reduced-Motion / Cut Guards ────
    renderScene(1, { velPx: 18 })
    // 5a: Motion blur OFF baseline
    {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'natural',
        buffers,
        motionBlur: 0,
      })
      device.queue.submit([enc.finish()])
    }
    const mbOffPx = await readRgba8(outTex)

    // 5b: Motion blur ON (strength 0.95)
    {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'natural',
        buffers,
        motionBlur: 0.95,
        motionBlurMaxPx: 24,
      })
      device.queue.submit([enc.finish()])
    }
    const mbOnPx = await readRgba8(outTex)

    // 5c: Reduced-motion guard & camera-cut guard MUST suppress blur completely
    {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'natural',
        buffers,
        motionBlur: 0.95,
        reducedMotion: true,
      })
      device.queue.submit([enc.finish()])
    }
    const mbReducedPx = await readRgba8(outTex)

    {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'natural',
        buffers,
        motionBlur: 0.95,
        cameraCut: true,
      })
      device.queue.submit([enc.finish()])
    }
    const mbCutPx = await readRgba8(outTex)

    // Measure static region crispness (left half x in [20..120], y in [60..200])
    let mbStaticMaxDiff = 0
    for (let y = 60; y < 200; y++) {
      for (let x = 20; x < 120; x++) {
        const i = (y * W + x) * 4
        const d = Math.max(Math.abs(mbOnPx[i + cR] - mbOffPx[i + cR]), Math.abs(mbOnPx[i + cG] - mbOffPx[i + cG]), Math.abs(mbOnPx[i + cB] - mbOffPx[i + cB])) / 255
        if (d > mbStaticMaxDiff) mbStaticMaxDiff = d
      }
    }
    // Measure moving trail immediately beside the bar (x in [275..281], y in [80..176]): must brighten significantly!
    let mbTrailOff = 0
    let mbTrailOn = 0
    let mbTrailCnt = 0
    for (let y = 80; y < 176; y++) {
      for (let x = 275; x <= 281; x++) {
        const i = (y * W + x) * 4
        mbTrailOff += mbOffPx[i + cR] / 255
        mbTrailOn += mbOnPx[i + cR] / 255
        mbTrailCnt++
      }
    }
    mbTrailOff /= mbTrailCnt
    mbTrailOn /= mbTrailCnt

    let mbReducedMaxDiff = 0
    let mbCutMaxDiff = 0
    for (let i = 0; i < mbOffPx.length; i += 4) {
      const dr = Math.abs(mbReducedPx[i + cR] - mbOffPx[i + cR]) / 255
      const dc = Math.abs(mbCutPx[i + cR] - mbOffPx[i + cR]) / 255
      if (dr > mbReducedMaxDiff) mbReducedMaxDiff = dr
      if (dc > mbCutMaxDiff) mbCutMaxDiff = dc
    }

    // ── Test 6: Halo-Free DoF & Bright-Lamp Anamorphic Bokeh ───────────────────────────────────────
    renderScene(2)
    // 6a: DoF OFF baseline
    {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'natural',
        buffers,
      })
      device.queue.submit([enc.finish()])
    }
    const dofOffPx = await readRgba8(outTex)

    // 6b: DoF ON with anamorphic bokeh (focusDepth = 50, aperture = 10, anamorphicRatio = 2.2)
    {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, {
        theme: 'natural',
        buffers,
        dof: { enabled: true, focusDepth: 50, aperture: 10, focusRange: 4, anamorphicRatio: 2.2, bokehBoost: 2.2 },
      })
      device.queue.submit([enc.finish()])
    }
    const dofOnPx = await readRgba8(outTex)

    // Check 6a: Background pixels immediately outside sharp red foreground (x in [171..177], y in [80..176])
    // MUST NOT suffer red foreground bleed! (Compare R channel of dofOn vs dofOff.)
    let maxFgRedBleed = 0
    for (let y = 80; y < 176; y++) {
      for (let x = 171; x <= 177; x++) {
        const i = (y * W + x) * 4
        const bleed = (dofOnPx[i + cR] - dofOffPx[i + cR]) / 255
        if (bleed > maxFgRedBleed) maxFgRedBleed = bleed
      }
    }
    // Check 6b: Sharp foreground interior (x in [80..150], y in [80..176]) stays crisp & unchanged!
    let maxFgSharpDiff = 0
    for (let y = 80; y < 176; y++) {
      for (let x = 80; x < 150; x++) {
        const i = (y * W + x) * 4
        const d = Math.abs(dofOnPx[i + cR] - dofOffPx[i + cR]) / 255
        if (d > maxFgSharpDiff) maxFgSharpDiff = d
      }
    }
    // Check 6c: Background high-frequency stripes (x in [205..245], y in [80..176]) DO blur (horizontal contrast drops strongly!)
    const stripeContrast = (px) => {
      let s = 0, c = 0
      for (let y = 80; y < 176; y += 2) {
        for (let x = 206; x < 244; x += 2) {
          const i0 = (y * W + x) * 4
          const i1 = (y * W + x + 2) * 4
          s += Math.abs(px[i0 + cB] - px[i1 + cB]) / 255
          c++
        }
      }
      return s / c
    }
    const dofBgContrastOff = stripeContrast(dofOffPx)
    const dofBgContrastOn = stripeContrast(dofOnPx)

    // Check 6d: Bright lamp at (280, 128) produces luminous oval bokeh + horizontal anamorphic streak at (296, 128)
    const streakOffLuma = lumaAt(dofOffPx, 296, 128)
    const streakOnLuma = lumaAt(dofOnPx, 296, 128)

    // ── Test 7: Silhouette-Guided EASU AA (`taa.ts` `cs_easu` with `vis0`/`vis1`) ──────────────────
    const lowW = Math.round(W * 0.55)
    const lowH = Math.round(H * 0.55)
    const silRef = await renderRef(3)
    renderScene(3, { rw: lowW, rh: lowH })
    // EASU with vis0/vis1 silhouette guidance
    {
      const enc = device.createCommandEncoder()
      taa.resolve(enc, {
        color: colorView, depth: depthView, velocity: velView,
        vis0: vis0View, vis1: vis1View,
        renderSize: [lowW, lowH], allocSize: [W, H], outputSize: [W, H],
        jitter: [0, 0], sharpness: 0, mode: 'easu',
      })
      device.queue.submit([enc.finish()])
    }
    const easuVisPx = await readRgba16f(taa.texture)
    // EASU without vis0 (luma-only baseline on isoluminant silhouette)
    {
      const enc = device.createCommandEncoder()
      taa.resolve(enc, {
        color: colorView, depth: depthView, velocity: velView,
        renderSize: [lowW, lowH], allocSize: [W, H], outputSize: [W, H],
        jitter: [0, 0], sharpness: 0, mode: 'easu',
      })
      device.queue.submit([enc.finish()])
    }
    const easuPlainPx = await readRgba16f(taa.texture)

    const rmseBand = (buf, ref, x0, y0, x1, y1) => {
      let sq = 0, n = 0, nonFinite = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * W + x) * 4
          for (let c = 0; c < 3; c++) {
            const v = buf[i + c]
            if (!Number.isFinite(v)) nonFinite++
            const d = v - ref[i + c]
            sq += d * d
            n++
          }
        }
      }
      return { rmse: Math.sqrt(sq / Math.max(1, n)), nonFinite }
    }
    const easuVisStats = rmseBand(easuVisPx, silRef, 130, 30, 240, 226)
    const easuPlainStats = rmseBand(easuPlainPx, silRef, 130, 30, 240, 226)

    // ── Test 8: Optical-Flow-Free Frame Interpolation (`taa.ts` `interpolateFrame`) ────────────────
    // Frame N-1: box at shiftX = 0 (stored in colorView + prevDepthView).
    // Frame N:   box at shiftX = +16 (stored in color2View + depthView + velView with velX = -16/W).
    // Mid-frame ground truth: box at shiftX = +8.
    renderScene(4, { shiftX: 8, velPx: 0, target: 'a' })
    const midTruthPx = await readRgba16f(colorTex)
    renderScene(4, { shiftX: 0, velPx: 0, target: 'a', depthTarget: prevDepthView })
    const prevBoxPx = await readRgba16f(colorTex)
    renderScene(4, { shiftX: 16, velPx: 16, target: 'b', depthTarget: depthView })
    const currBoxPx = await readRgba16f(color2Tex)

    {
      const enc = device.createCommandEncoder()
      taa.interpolateFrame(enc, {
        prevColor: colorView,
        currColor: color2View,
        velocity: velView,
        depth: depthView,
        prevDepth: prevDepthView,
        renderSize: [W, H],
        allocSize: [W, H],
        outputSize: [W, H],
        alpha: 0.5,
      })
      device.queue.submit([enc.finish()])
    }
    const interpMidPx = await readRgba16f(taa.interpTexture)

    // Naive 50/50 crossfade baseline for comparison
    const crossfadePx = new Float32Array(prevBoxPx.length)
    for (let i = 0; i < prevBoxPx.length; i++) crossfadePx[i] = 0.5 * (prevBoxPx[i] + currBoxPx[i])

    const interpStats = rmseBand(interpMidPx, midTruthPx, 100, 70, 240, 186)
    const crossfadeStats = rmseBand(crossfadePx, midTruthPx, 100, 70, 240, 186)

    // Also verify reset=true returns currColor cleanly
    {
      const enc = device.createCommandEncoder()
      taa.interpolateFrame(enc, {
        prevColor: colorView,
        currColor: color2View,
        velocity: velView,
        depth: depthView,
        prevDepth: prevDepthView,
        renderSize: [W, H],
        allocSize: [W, H],
        outputSize: [W, H],
        alpha: 0.5,
        reset: true,
      })
      device.queue.submit([enc.finish()])
    }
    const interpResetPx = await readRgba16f(taa.interpTexture)
    const interpResetStats = rmseBand(interpResetPx, currBoxPx, 100, 70, 240, 186)

    // ── Test 9: 32x-64x Cinema Photo Mode (`photo.ts`) aliasing reduction + full finishing ─────────
    const photoRef = await renderRef(5)
    photo.begin({
      targetSamples: 32,
      theme: 'spiderverse',
      dof: { enabled: true, focusDepth: 60, aperture: 4.0, focusRange: 10, anamorphicRatio: 1.6, bokehBoost: 1.5 },
      letterbox: 2.39,
    })
    /** @type {Float32Array | null} */
    let photo1Px = null
    for (let s = 0; s < 32; s++) {
      const sample = photo.nextJitter(W, H)
      renderScene(5, { jitter: sample.jitter })
      const enc = device.createCommandEncoder()
      photo.accumulate(enc, {
        color: colorView,
        renderSize: [W, H],
        allocSize: [W, H],
        outputSize: [W, H],
      })
      device.queue.submit([enc.finish()])
      if (s === 0) photo1Px = await readRgba16f(photo.texture)
    }
    const photo32Px = await readRgba16f(photo.texture)
    const photoStats = photo.stats()
    const photo1Err = rmseBand(photo1Px, photoRef, 20, 20, W - 20, H - 20)
    const photo32Err = rmseBand(photo32Px, photoRef, 20, 20, W - 20, H - 20)
    const photoRmseDropPct = ((photo1Err.rmse - photo32Err.rmse) / Math.max(1e-6, photo1Err.rmse)) * 100

    // Finish photo.source through glow with photo.buildLookOptions(buffers) (letterbox + DoF + Spider-Verse)
    {
      const enc = device.createCommandEncoder()
      blit(enc, photo.source, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], 0, 0, null, depthView, null, photo.buildLookOptions(buffers))
      device.queue.submit([enc.finish()])
    }
    const photoFinishedPx = await readRgba8(outTex)
    // Verify letterbox bar at row y=2 is strictly black [0,0,0] while center row y=128 is non-black!
    const letterboxTopSum = photoFinishedPx[(2 * W + 192) * 4] + photoFinishedPx[(2 * W + 192) * 4 + 1] + photoFinishedPx[(2 * W + 192) * 4 + 2]
    const letterboxMidSum = photoFinishedPx[(128 * W + 192) * 4] + photoFinishedPx[(128 * W + 192) * 4 + 1] + photoFinishedPx[(128 * W + 192) * 4 + 2]

    // GPU timing measurement via timestamp-query (median of 6 runs for frame interpolation & photo accum)
    let interpGpuMs = null
    if (gpu.canTime) {
      const qs = device.createQuerySet({ type: 'timestamp', count: 2 })
      const rb = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      const mb = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const times = []
      for (let i = 0; i < 6; i++) {
        const enc = device.createCommandEncoder()
        taa.interpolateFrame(
          enc,
          { prevColor: colorView, currColor: color2View, velocity: velView, depth: depthView, prevDepth: prevDepthView, renderSize: [W, H], allocSize: [W, H], outputSize: [W, H], alpha: 0.5 },
          { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
        )
        enc.resolveQuerySet(qs, 0, 2, rb, 0)
        enc.copyBufferToBuffer(rb, 0, mb, 0, 16)
        device.queue.submit([enc.finish()])
        await mb.mapAsync(GPUMapMode.READ)
        const [t0, t1] = new BigUint64Array(mb.getMappedRange().slice(0))
        mb.unmap()
        if (t1 > t0) times.push(Number(t1 - t0) / 1e6)
      }
      qs.destroy(); rb.destroy(); mb.destroy()
      if (times.length) {
        times.sort((a, b) => a - b)
        interpGpuMs = times[times.length >> 1]
      }
    }

    // ── Test 10: No legacy 8-tap radial/drift blur in glow.ts when Motion Blur is off ────────────
    renderScene(0, { velPx: 0 })
    const capturePlain = async (drive, drift) => {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, 0, 0, [1.0, 0.0], 0, [1, 1, 1], drive, drift)
      device.queue.submit([enc.finish()])
      return readRgba8(outTex)
    }
    const pxRest = await capturePlain(0, 0)
    const pxDrift = await capturePlain(0, 1)
    const pxDrive = await capturePlain(0.85, 1)
    let driftMaxDiff = 0
    for (let i = 0; i < pxRest.length; i += 4) {
      const d = Math.max(
        Math.abs(pxRest[i + cR] - pxDrift[i + cR]),
        Math.abs(pxRest[i + cG] - pxDrift[i + cG]),
        Math.abs(pxRest[i + cB] - pxDrift[i + cB]),
      )
      if (d > driftMaxDiff) driftMaxDiff = d
    }
    const brickContrastRest = measureBrickContrast(pxRest)
    const brickContrastDrive = measureBrickContrast(pxDrive)

    await device.queue.onSubmittedWorkDone()

    // #1427. Read actual composite pixels. The optical axis stays fixed, the
    // outer bars bow and separate in color, and detail off the focus plane softens.
    renderScene(6)
    const captureLens = async (scope, look = null, sheltered = false) => {
      const enc = device.createCommandEncoder()
      blit(enc, srcA, outView, sheltered ? 1 : 0, 0, [1, 0], 0, [1, 1, 1], 0, 0, null, depthView, null, look, 1, 1, 0, 0, scope ? [W, H] : undefined, null, sheltered ? [W, H] : undefined)
      device.queue.submit([enc.finish()])
      return readRgba8(outTex)
    }
    const flat = await captureLens(false)
    // The same view from under an overpass. Foreground stays clear and
    // background rain still crosses the open street.
    let nearDrops = 0, farDrops = 0, ceilingDrops = 0
    for (let i = 0; i < 40 && !farDrops; i++) {
      const rain = await captureLens(false, null, true)
      for (let j = 0; j < flat.length; j += 4) {
        if (rain[j] <= flat[j] + 4) continue
        const x = (j / 4) % W
        if (x < 76 && j / 4 < W * 76) ceilingDrops++
        if (Math.abs(x - 134) < 10) nearDrops++
        if (Math.abs(x - 238) < 10) farDrops++
      }
      if (!farDrops) await new Promise(r => setTimeout(r, 10))
    }
    let glass
    // As with rain, the first draw requests the specialised pipeline asynchronously.
    for (let i = 0; i < 40; i++) {
      glass = await captureLens(true)
      if (glass.some((v, j) => Math.abs(v - flat[j]) > 5)) break
      await new Promise(r => setTimeout(r, 10))
    }
    const after = await captureLens(false)
    const pixel = (img, x, y, c = cG) => img[(y * W + x) * 4 + c]
    const contrast = (img, x) => Math.abs(pixel(img, x, 128) - pixel(img, x + 2, 128))
    let centerDelta = 0, bend = 0, fringe = 0
    for (let x = 166; x < 218; x++) {
      centerDelta = Math.max(centerDelta, Math.abs(pixel(glass, x, 128) - pixel(flat, x, 128)))
    }
    for (let x = 306; x < 336; x++) {
      bend = Math.max(bend, Math.abs(pixel(glass, x, 128) - pixel(flat, x, 128)))
      fringe = Math.max(fringe, Math.abs(pixel(glass, x, 128, cR) - pixel(glass, x, 128, cB)))
    }
    // Same stripe pattern at 100 m with focus at 30 m and at 60 m.
    renderScene(6, { shiftX: 300 })
    const distant = await captureLens(true)
    // Generated skies overwrite scene color. Look down to keep the procedural
    // horizon out of these sky pixels and compare the darkest texels off-grid.
    renderScene(0)
    const skyRatios = []
    for (const theme of ['blueprint', 'retrowave']) {
      const look = { theme, buffers, view: { eye: [0, 0, 0], forward: [0, -1, 0], right: [1, 0, 0], up: [0, 0, -1], tanHalf: 0.28 } }
      const sky = img => Math.min(...Array.from({ length: 16 }, (_, i) => pixel(img, 22 + i, 10, cB)))
      const normal = sky(await captureLens(false, look))
      let through = normal
      for (let i = 0; i < 40; i++) {
        const themed = await captureLens(true, look)
        through = sky(themed)
        if (through < normal * 0.9) break
        await new Promise(r => setTimeout(r, 10))
      }
      skyRatios.push(through / normal)
    }
    const lens = { centerDelta, bend, fringe, skyRatios,
      far: contrast(glass, 236), distant: contrast(distant, 236), farSharp: contrast(flat, 236),
      near: contrast(glass, 132), sharp: contrast(flat, 132),
      restored: after.every((v, i) => v === flat[i]) }

    // Clean teardown
    photo.destroy()
    taa.destroy()
    blit.destroy()
    colorTex.destroy(); color2Tex.destroy(); refTex.destroy()
    vis0Tex.destroy(); vis1Tex.destroy(); surfTex.destroy()
    velTex.destroy(); depthTex.destroy(); prevDepthTex.destroy(); outTex.destroy()
    genUbo.destroy(); readBufU8.destroy(); readBufF16.destroy()

    return {
      nearDrops, farDrops, ceilingDrops, lens, defaultIsGt7, daylightDrop, nightEqual, warmedLook, sunChange, wallChange, lampRedOverGreen,
      themeLumas,
      minPairDiff,
      minPairNames,
      plainNonZero,
      brickContrastNatural,
      brickContrastSpider,
      brickContrastGhibli,
      brickContrastSpiderNoDemod,
      spiderPlateau,
      ink: { spCornerInk, spInteriorL, spInteriorR, spSkyEdgeInk, spSkyOutside, spOnePxCheck, bpCornerInk, bpInteriorL, bpOnePxCheck },
      worldLockDiff,
      bloomHalo: { r: bloomHaloR, g: bloomHaloG, b: bloomHaloB },
      renderResBloom: { fullBytes: fullBloomBytes, scaledBytes: scaledBloomBytes, r: scaledHaloR, g: scaledHaloG, b: scaledHaloB },
      motionBlur: { mbStaticMaxDiff, mbTrailOff, mbTrailOn, mbReducedMaxDiff, mbCutMaxDiff },
      dof: { maxFgRedBleed, maxFgSharpDiff, dofBgContrastOff, dofBgContrastOn, streakOffLuma, streakOnLuma },
      easu: { visRmse: easuVisStats.rmse, plainRmse: easuPlainStats.rmse, nonFinite: easuVisStats.nonFinite },
      interp: { midRmse: interpStats.rmse, crossfadeRmse: crossfadeStats.rmse, nonFinite: interpStats.nonFinite, resetRmse: interpResetStats.rmse, gpuMs: interpGpuMs },
      photo: { rmse1: photo1Err.rmse, rmse32: photo32Err.rmse, dropPct: photoRmseDropPct, nonFinite: photo32Err.nonFinite, stats: photoStats, letterboxTopSum, letterboxMidSum },
      noLegacyBlur: { driftMaxDiff, brickContrastRest, brickContrastDrive },
      faults: [...gpu.faults],
    }
  })

  console.log('\nSurface-Locked Themes, McGuire Motion Blur, Halo-Free DoF, Silhouette EASU, Frame Interp & Cinema Photo Mode (#601):')

  check(
    report.warmedLook && report.minPairDiff > 0.015 && report.plainNonZero > 384 * 256 * 0.9,
    `Test 1 (7 look themes & plain compat): warmed=${report.warmedLook}, minPairDiff=${report.minPairDiff.toFixed(4)} (${report.minPairNames}), lumas=${JSON.stringify(Object.fromEntries(Object.entries(report.themeLumas).map(([k, v]) => [k, Number(v.toFixed(3))])))}`,
  )

  const lens = report.lens
  check(lens.centerDelta <= 1 && lens.bend > 40 && lens.fringe > 8 && lens.near < lens.sharp * 0.75 && lens.restored,
    `Scope glass keeps center detail, bends and fringes outer bars, defocuses nearer objects and clears on release (${JSON.stringify(lens)})`)
  check(lens.far < lens.farSharp * 0.8 && lens.distant < lens.farSharp * 0.96 && lens.distant > lens.far,
    'Detail at 100 m softens when focused at 30 m and less at 60 m')
  check(lens.skyRatios.every(r => r > 0 && r < 0.9), 'Blueprint and Retrowave skies retain lens falloff')
  check(report.defaultIsGt7, 'With no ?tonemap= the composite compiles the calibrated default curve, and a second pass matches it pixel for pixel')
  check(report.daylightDrop > 1 && report.nightEqual,
    `GT7 daylight calibration darkens the fixture by ${report.daylightDrop.toFixed(2)} code values and preserves midnight: ${report.nightEqual}`)
  check(report.lampRedOverGreen > 125,
    `Retrowave preserves the red core of an HDR sign (red minus green=${report.lampRedOverGreen})`)
  check(report.sunChange > 120 && report.wallChange === 0,
    `Retrowave sunset follows the camera bearing and is occluded by the building (sky delta=${report.sunChange}, wall delta=${report.wallChange})`)

  check(
    report.brickContrastSpider > report.brickContrastNatural * 0.85 &&
    report.brickContrastGhibli > report.brickContrastNatural * 0.85 &&
    Math.abs(report.brickContrastSpider - report.brickContrastNatural) < Math.abs(report.brickContrastSpiderNoDemod - report.brickContrastNatural) &&
    report.spiderPlateau > 0.55,
    `Test 2 (demodulated cel preserves brick albedo): spider=${report.brickContrastSpider.toFixed(4)} vs naive=${report.brickContrastSpiderNoDemod.toFixed(4)}, ghibli=${report.brickContrastGhibli.toFixed(4)}, natural=${report.brickContrastNatural.toFixed(4)}, celPlateau=${(report.spiderPlateau * 100).toFixed(1)}%`,
  )

  const ink = report.ink
  check(
    ink.spCornerInk < ink.spInteriorL * 0.45 &&
    ink.spOnePxCheck > ink.spInteriorL * 0.85 &&
    ink.spSkyEdgeInk < ink.spSkyOutside * 0.55 &&
    ink.bpCornerInk > ink.bpInteriorL + 0.25 &&
    Math.abs(ink.bpOnePxCheck - ink.bpInteriorL) < 0.12,
    `Test 3 (1-px visSurfTag plane ink): spider corner=${ink.spCornerInk.toFixed(3)} vs inner1px=${ink.spOnePxCheck.toFixed(3)} vs int=${ink.spInteriorL.toFixed(3)}, skyEdge=${ink.spSkyEdgeInk.toFixed(3)}; blueprint corner=${ink.bpCornerInk.toFixed(3)} vs int=${ink.bpInteriorL.toFixed(3)}`,
  )

  check(
    report.worldLockDiff < 0.025 &&
    report.bloomHalo.r > report.bloomHalo.g * 1.15 &&
    report.bloomHalo.r > report.bloomHalo.b * 1.20,
    `Test 4 (3D world-locked grain & albedo-preserving bloom): ghibli shiftDiff=${report.worldLockDiff.toFixed(4)}, bloomHaloRGB=[${report.bloomHalo.r.toFixed(3)},${report.bloomHalo.g.toFixed(3)},${report.bloomHalo.b.toFixed(3)}]`,
  )

  const rb = report.renderResBloom
  check(
    rb.fullBytes > 0 &&
    rb.scaledBytes > 0 &&
    rb.scaledBytes <= rb.fullBytes * 0.40 &&
    rb.r > rb.g * 1.15 &&
    rb.r > rb.b * 1.20,
    `Test 4b (render-res bloom sizing, #704): scaledBytes=${rb.scaledBytes} vs fullBytes=${rb.fullBytes} (${(rb.scaledBytes / Math.max(1, rb.fullBytes)).toFixed(2)}x), haloRGB=[${rb.r.toFixed(3)},${rb.g.toFixed(3)},${rb.b.toFixed(3)}]`,
  )

  const mb = report.motionBlur
  check(
    mb.mbTrailOn > mb.mbTrailOff + 0.08 &&
    mb.mbStaticMaxDiff < 0.005 &&
    mb.mbReducedMaxDiff === 0 &&
    mb.mbCutMaxDiff === 0,
    `Test 5 (McGuire velocity-tile motion blur & guards): trail ${mb.mbTrailOff.toFixed(3)} -> ${mb.mbTrailOn.toFixed(3)}, staticMaxDiff=${mb.mbStaticMaxDiff.toFixed(4)}, reducedDiff=${mb.mbReducedMaxDiff.toFixed(4)}, cutDiff=${mb.mbCutMaxDiff.toFixed(4)}`,
  )

  const dof = report.dof
  check(
    dof.maxFgRedBleed < 0.02 &&
    dof.maxFgSharpDiff < 0.02 &&
    dof.dofBgContrastOn < dof.dofBgContrastOff * 0.45 &&
    dof.streakOnLuma > dof.streakOffLuma + 0.03,
    `Test 6 (halo-free DoF & anamorphic bokeh): fgRedBleed=${dof.maxFgRedBleed.toFixed(4)}, fgSharpDiff=${dof.maxFgSharpDiff.toFixed(4)}, bgStripeContrast ${dof.dofBgContrastOff.toFixed(3)} -> ${dof.dofBgContrastOn.toFixed(3)}, anamorphicStreak ${dof.streakOffLuma.toFixed(3)} -> ${dof.streakOnLuma.toFixed(3)}`,
  )

  check(
    report.easu.nonFinite === 0 && report.easu.visRmse <= report.easu.plainRmse + 0.005 && report.easu.visRmse < 0.06,
    `Test 7 (silhouette-guided EASU AA): withVisRMSE=${report.easu.visRmse.toFixed(4)} vs plainEasuRMSE=${report.easu.plainRmse.toFixed(4)}, nonFinite=${report.easu.nonFinite}`,
  )

  check(
    report.interp.nonFinite === 0 &&
    report.interp.midRmse < report.interp.crossfadeRmse * 0.60 &&
    report.interp.resetRmse < 0.005,
    `Test 8 (optical-flow-free frame interp): midRMSE=${report.interp.midRmse.toFixed(4)} vs crossfade=${report.interp.crossfadeRmse.toFixed(4)}, resetRMSE=${report.interp.resetRmse.toFixed(5)}, nonFinite=${report.interp.nonFinite}${report.interp.gpuMs !== null ? `, gpu=${report.interp.gpuMs.toFixed(3)}ms` : ''}`,
  )

  const ph = report.photo
  check(
    ph.nonFinite === 0 &&
    ph.stats.converged &&
    ph.stats.samplesAccumulated === 32 &&
    ph.dropPct > 45 &&
    ph.letterboxTopSum === 0 &&
    ph.letterboxMidSum > 30,
    `Test 9 (32x Cinema Photo Mode): RMSE ${ph.rmse1.toFixed(4)} -> ${ph.rmse32.toFixed(4)} (-${ph.dropPct.toFixed(1)}%), samples=${ph.stats.samplesAccumulated}/32, letterboxTop=${ph.letterboxTopSum}, mid=${ph.letterboxMidSum}`,
  )

  check(report.nearDrops === 0 && report.ceilingDrops === 0 && report.farDrops > 0, `sheltered rain pixels ceiling ${report.ceilingDrops}, near ${report.nearDrops}, distant ${report.farDrops}`)
  const nb = report.noLegacyBlur
  check(
    nb.driftMaxDiff === 0 && nb.brickContrastDrive >= nb.brickContrastRest * 0.88,
    `Test 10 (no legacy 8-tap drift/speed smear when Motion Blur is off): driftMaxDiff=${nb.driftMaxDiff} (expected 0), brickContrast ${nb.brickContrastRest.toFixed(4)} -> ${nb.brickContrastDrive.toFixed(4)}`,
  )

  check(
    report.faults.length === 0,
    report.faults.length === 0 ? 'WebGPU device faults: 0' : `WebGPU faults: ${report.faults.join(' | ')}`,
  )
} catch (e) {
  failures.push(String(e))
}

await finish('postfx-themes')
