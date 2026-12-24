// The shade pass WGSL, split from march-shade.ts (#1603). `shadeCode` joins the chunks back into one module.
/** Track C inputs read at full resolution (#1603): GTAO, the half-res GI/ReSTIR targets and split reflections, each upsampled with depth- and normal-aware bilateral weights. Every caller sits behind an `override` (USE_GTAO, USE_GI, USE_RESTIR, SPLIT_REFL). */
export function shadeTrackCWgsl(): string {
  return /* wgsl */ `// S3 (#2646): the half-size weights are solved once, before the AO, and GTAO is read with them wherever GI or ReSTIR
// wants them too. False is GTAO with weights of its own (scripts/frame-ledger.mjs --paired wgsl:SHARED_UPSAMPLE=false).
const SHARED_UPSAMPLE: bool = true;

fn pow6(x: f32) -> f32 {
  let x2 = x * x;
  return x2 * x2 * x2;
}

struct GtaoSample {
  ao: f32,
  p: vec4f,
  b0: vec2i,
  b1: vec2i,
  frac: vec2f,
  hasHalf: bool,
}

// Single-exit branchless 4-tap bilateral GTAO upsample; exports its 4 vis0Tex voxel-plane weights
// so half-res GI & ReSTIR reuse them with zero extra vis0Tex loads and zero SIMD parity divergence (#1597).
fn sampleGtaoWithPlanes(px: vec2i, linearZ: f32, v0Center: vec4u) -> GtaoSample {
  var out = GtaoSample(1.0, vec4f(1.0), vec2i(0), vec2i(0), vec2f(0.0), false);
  let aoDim = vec2i(shadeExtra.gtaoInfo.xy);
  let maxAo = max(aoDim - vec2i(1), vec2i(0));
  if (shadeExtra.gtaoInfo.z < 0.5) {
    out.ao = clamp(textureLoad(gtaoTex, clamp(px, vec2i(0), maxAo), 0).r, 0.0, 1.0);
  } else {
    let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
    let f = vec2f(px) * 0.5;
    let b0 = clamp(vec2i(floor(f)), vec2i(0), maxAo);
    let b1 = min(b0 + vec2i(1), maxAo);
    let frac = clamp(f - vec2f(b0), vec2f(0.0), vec2f(1.0));
    let c10 = vec2i(b1.x, b0.y);
    let c01 = vec2i(b0.x, b1.y);
    let t00 = textureLoad(gtaoTex, b0, 0);
    let t10 = textureLoad(gtaoTex, c10, 0);
    let t01 = textureLoad(gtaoTex, c01, 0);
    let t11 = textureLoad(gtaoTex, b1, 0);
    let p00 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(b0 * 2, maxFull), 0));
    let p10 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(c10 * 2, maxFull), 0));
    let p01 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(c01 * 2, maxFull), 0));
    let p11 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(b1 * 2, maxFull), 0));
    let invSig = 1.0 / max(linearZ * 0.06, 0.5);
    let omx = 1.0 - frac.x;
    let omy = 1.0 - frac.y;
    let w00 = omx * omy * exp(-abs(t00.g - linearZ) * invSig) * p00;
    let w10 = frac.x * omy * exp(-abs(t10.g - linearZ) * invSig) * p10;
    let w01 = omx * frac.y * exp(-abs(t01.g - linearZ) * invSig) * p01;
    let w11 = frac.x * frac.y * exp(-abs(t11.g - linearZ) * invSig) * p11;
    let wSum = w00 + w10 + w01 + w11;
    let aoVal = select(t00.r, (t00.r * w00 + t10.r * w10 + t01.r * w01 + t11.r * w11) / max(wSum, 1e-5), wSum > 1e-5);
    out = GtaoSample(clamp(aoVal, 0.0, 1.0), vec4f(p00, p10, p01, p11), b0, b1, frac, true);
  }
  return out;
}

fn sampleGtao(px: vec2i, linearZ: f32, v0Center: vec4u) -> f32 {
  return sampleGtaoWithPlanes(px, linearZ, v0Center).ao;
}

struct HalfBilateral {
  b0: vec2i,
  b1: vec2i,
  w: vec4f,
}

// Single-exit branchless 4-tap depth + normal + voxel plane-ID bilateral weight solver (#1597).
// Reuses vis0Tex plane weights from sampleGtaoWithPlanes when half-res dimensions match (0 extra vis0Tex loads)
// and executes straight-line with zero SIMD parity divergence across 8x4 pixel quads.
fn computeHalfBilateral(px: vec2i, n: vec3f, linearZ: f32, v0Center: vec4u, gtaoCache: GtaoSample) -> HalfBilateral {
  let hDim = vec2i(shadeExtra.moonshotInfo.xy);
  let maxH = max(hDim - vec2i(1), vec2i(0));
  var b0 = gtaoCache.b0;
  var b1 = gtaoCache.b1;
  var frac = gtaoCache.frac;
  var p4 = gtaoCache.p;
  if (!gtaoCache.hasHalf || any(vec2i(shadeExtra.gtaoInfo.xy) != hDim)) {
    let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
    let f = vec2f(px) * 0.5;
    b0 = clamp(vec2i(floor(f)), vec2i(0), maxH);
    b1 = min(b0 + vec2i(1), maxH);
    frac = clamp(f - vec2f(b0), vec2f(0.0), vec2f(1.0));
    p4 = vec4f(
      sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(b0 * 2, maxFull), 0)),
      sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(vec2i(b1.x, b0.y) * 2, maxFull), 0)),
      sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(vec2i(b0.x, b1.y) * 2, maxFull), 0)),
      sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(b1 * 2, maxFull), 0)),
    );
  }
  let c10 = vec2i(b1.x, b0.y);
  let c01 = vec2i(b0.x, b1.y);
  let g00 = textureLoad(halfGeomTex, b0, 0);
  let g10 = textureLoad(halfGeomTex, c10, 0);
  let g01 = textureLoad(halfGeomTex, c01, 0);
  let g11 = textureLoad(halfGeomTex, b1, 0);
  let invSig = 1.0 / max(linearZ * 0.08, 1.0);
  let omx = 1.0 - frac.x;
  let omy = 1.0 - frac.y;
  let w00 = select(0.0, omx * omy * exp(-abs(g00.w - linearZ) * invSig) * pow6(max(dot(g00.xyz, n), 0.0)) * p4.x, g00.w > 0.0);
  let w10 = select(0.0, frac.x * omy * exp(-abs(g10.w - linearZ) * invSig) * pow6(max(dot(g10.xyz, n), 0.0)) * p4.y, g10.w > 0.0);
  let w01 = select(0.0, omx * frac.y * exp(-abs(g01.w - linearZ) * invSig) * pow6(max(dot(g01.xyz, n), 0.0)) * p4.z, g01.w > 0.0);
  let w11 = select(0.0, frac.x * frac.y * exp(-abs(g11.w - linearZ) * invSig) * pow6(max(dot(g11.xyz, n), 0.0)) * p4.w, g11.w > 0.0);
  let wSum = w00 + w10 + w01 + w11;
  var outW = vec4f(w00, w10, w01, w11) / max(wSum, 1e-5);
  if (wSum <= 1e-5) {
    let d00 = select(1e9, abs(g00.w - linearZ) + select(50.0, 0.0, p4.x > 0.5), g00.w > 0.0);
    let d10 = select(1e9, abs(g10.w - linearZ) + select(50.0, 0.0, p4.y > 0.5), g10.w > 0.0);
    let d01 = select(1e9, abs(g01.w - linearZ) + select(50.0, 0.0, p4.z > 0.5), g01.w > 0.0);
    let d11 = select(1e9, abs(g11.w - linearZ) + select(50.0, 0.0, p4.w > 0.5), g11.w > 0.0);
    var bestD = d00;
    outW = vec4f(1.0, 0.0, 0.0, 0.0);
    if (d10 < bestD) { bestD = d10; outW = vec4f(0.0, 1.0, 0.0, 0.0); }
    if (d01 < bestD) { bestD = d01; outW = vec4f(0.0, 0.0, 1.0, 0.0); }
    if (d11 < bestD) { outW = vec4f(0.0, 0.0, 0.0, 1.0); }
  }
  return HalfBilateral(b0, b1, outW);
}

// Whether GTAO's texels are the very ones the half-size surfaces have (both texel k at full-size pixel 2k). The sizes
// are compared, not gtaoInfo.z alone: AO of any other size keeps sampleGtaoWithPlanes and its own coordinates.
fn gtaoOnHalfGrid() -> bool {
  return shadeExtra.gtaoInfo.z > 0.5 && all(vec2i(shadeExtra.gtaoInfo.xy) == vec2i(shadeExtra.moonshotInfo.xy));
}

// GTAO with weights already solved: four loads, no exponentials. Only where gtaoOnHalfGrid.
fn sampleGtaoShared(hb: HalfBilateral) -> f32 {
  let four = vec4f(
    textureLoad(gtaoTex, hb.b0, 0).r,
    textureLoad(gtaoTex, vec2i(hb.b1.x, hb.b0.y), 0).r,
    textureLoad(gtaoTex, vec2i(hb.b0.x, hb.b1.y), 0).r,
    textureLoad(gtaoTex, hb.b1, 0).r,
  );
  return clamp(dot(four, hb.w), 0.0, 1.0);
}

fn sampleHalfWithWeights(tex: texture_2d<f32>, hb: HalfBilateral) -> vec4f {
  let v00 = textureLoad(tex, hb.b0, 0);
  let v10 = textureLoad(tex, vec2i(hb.b1.x, hb.b0.y), 0);
  let v01 = textureLoad(tex, vec2i(hb.b0.x, hb.b1.y), 0);
  let v11 = textureLoad(tex, hb.b1, 0);
  return v00 * hb.w.x + v10 * hb.w.y + v01 * hb.w.z + v11 * hb.w.w;
}

struct HalfPair {
  a: vec4f,
  b: vec4f,
}

fn sampleHalfPairWithWeights(texArr: texture_2d_array<f32>, hb: HalfBilateral) -> HalfPair {
  let c10 = vec2i(hb.b1.x, hb.b0.y);
  let c01 = vec2i(hb.b0.x, hb.b1.y);
  let a00 = textureLoad(texArr, hb.b0, 0, 0);
  let a10 = textureLoad(texArr, c10, 0, 0);
  let a01 = textureLoad(texArr, c01, 0, 0);
  let a11 = textureLoad(texArr, hb.b1, 0, 0);
  let b00 = textureLoad(texArr, hb.b0, 1, 0);
  let b10 = textureLoad(texArr, c10, 1, 0);
  let b01 = textureLoad(texArr, c01, 1, 0);
  let b11 = textureLoad(texArr, hb.b1, 1, 0);
  return HalfPair(
    a00 * hb.w.x + a10 * hb.w.y + a01 * hb.w.z + a11 * hb.w.w,
    b00 * hb.w.x + b10 * hb.w.y + b01 * hb.w.z + b11 * hb.w.w,
  );
}

// 4-tap depth + normal + voxel plane-ID bilateral upsample from half-res GI / ReSTIR-DI targets.
fn sampleHalfBilateral(tex: texture_2d<f32>, px: vec2i, n: vec3f, linearZ: f32, v0Center: vec4u, gtaoCache: GtaoSample) -> vec4f {
  return sampleHalfWithWeights(tex, computeHalfBilateral(px, n, linearZ, v0Center, gtaoCache));
}

// 4-tap depth + visSurfTag voxel plane-ID bilateral upsample from compacted half-res reflTex (#601).
// It never takes a HalfBilateral: its taps sit on the frame's Bayer subpixel, so its texels and fractions are its own.
fn reflBayerOff(phase: u32) -> vec2i {
  let k = phase & 3u;
  if (k == 0u) { return vec2i(0, 0); }
  if (k == 1u) { return vec2i(1, 1); }
  if (k == 2u) { return vec2i(1, 0); }
  return vec2i(0, 1);
}
fn sampleReflBilateral(px: vec2i, hitT: f32, v0Center: vec4u) -> vec4f {
  let rDim = max(vec2i(shadeExtra.jitter.zw), vec2i(1));
  let maxR = rDim - vec2i(1);
  let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
  let bOff = reflBayerOff(u32(shadeExtra.info.w));
  let f = (vec2f(px) - vec2f(0.5)) * 0.5;
  let b0 = clamp(vec2i(floor(f)), vec2i(0), maxR);
  let b1 = min(b0 + vec2i(1), maxR);
  let frac = clamp(f - vec2f(b0), vec2f(0.0), vec2f(1.0));
  let c00 = b0;
  let c10 = vec2i(b1.x, b0.y);
  let c01 = vec2i(b0.x, b1.y);
  let c11 = b1;
  let r00 = textureLoad(reflTex, c00, 0);
  let r10 = textureLoad(reflTex, c10, 0);
  let r01 = textureLoad(reflTex, c01, 0);
  let r11 = textureLoad(reflTex, c11, 0);
  let fc00 = min(c00 * 2 + bOff, maxFull);
  let fc10 = min(c10 * 2 + bOff, maxFull);
  let fc01 = min(c01 * 2 + bOff, maxFull);
  let fc11 = min(c11 * 2 + bOff, maxFull);
  let p00 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, fc00, 0));
  let p10 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, fc10, 0));
  let p01 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, fc01, 0));
  let p11 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, fc11, 0));
  let t00 = textureLoad(vis1Tex, fc00, 0).x;
  let t10 = textureLoad(vis1Tex, fc10, 0).x;
  let t01 = textureLoad(vis1Tex, fc01, 0).x;
  let t11 = textureLoad(vis1Tex, fc11, 0).x;
  let invSig = 1.0 / max(hitT * 0.08, 1.5);
  let w00 = select(0.0, (1.0 - frac.x) * (1.0 - frac.y) * p00 * exp(-abs(t00 - hitT) * invSig), r00.a >= 0.0 && t00 >= 0.0);
  let w10 = select(0.0, frac.x * (1.0 - frac.y) * p10 * exp(-abs(t10 - hitT) * invSig), r10.a >= 0.0 && t10 >= 0.0);
  let w01 = select(0.0, (1.0 - frac.x) * frac.y * p01 * exp(-abs(t01 - hitT) * invSig), r01.a >= 0.0 && t01 >= 0.0);
  let w11 = select(0.0, frac.x * frac.y * p11 * exp(-abs(t11 - hitT) * invSig), r11.a >= 0.0 && t11 >= 0.0);
  let wSum = w00 + w10 + w01 + w11;
  if (wSum > 1e-5) {
    let col = (r00.rgb * w00 + r10.rgb * w10 + r01.rgb * w01 + r11.rgb * w11) / wSum;
    let outT = (r00.a * w00 + r10.a * w10 + r01.a * w01 + r11.a * w11) / wSum;
    return vec4f(col, outT);
  }
  let ownCoord = clamp(px >> vec2u(1u), vec2i(0), maxR);
  let rOwn = textureLoad(reflTex, ownCoord, 0);
  if (rOwn.a >= 0.0) {
    let v0Own = textureLoad(vis0Tex, min(ownCoord * 2 + bOff, maxFull), 0);
    let ownStuff = v0Own.w & 15u;
    let ownHit = ((v0Own.w >> 23u) & 1u) != 0u;
    let ownMaybeRefl = ownHit && (ownStuff == 11u || ownStuff == 5u || ownStuff == 12u || (v0Own.w & 128u) != 0u || (g.weather.y > 0.01 && ((v0Own.w >> 20u) & 7u) == 3u));
    if (sameVoxelPlane(v0Center, v0Own) > 0.1 || !ownMaybeRefl) {
      return rOwn;
    }
  }
  return vec4f(0.0, 0.0, 0.0, -1.0);
}

// Coarse-to-edge variable-penumbra sun shadow lookup (#601):
//   1. Runs base 2x2 bilinear sunMap check + 4-tap coarse diamond probe (receiver-plane slope-biased).
//   2. Fast early-exit on deep sunlit (1.0) and deep umbra (0.0) pixels with zero extra taps.
//   3. On shadow edges, estimates blocker distance (r - d) from sunMap depths, scales an 8-tap golden-angle
//      Vogel PCF kernel proportionally to blocker distance, and clamps radius along visSurfTag plane edges
//      so penumbras soften cleanly without leaking across distinct voxel planes or thin walls.
`
}
