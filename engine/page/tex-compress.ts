/**
 * GPU compute texture compressor for Apple Silicon ASTC (`texture-compression-astc`) and desktop/Deck BC7
 * (`texture-compression-bc`) (#1613).
 *
 * Cuts car, character, and prop texture VRAM by 4x (BC7 / ASTC 4x4) to 9x (ASTC 6x6) with zero CPU blocking and
 * < 2 MiB reusable scratch VRAM (released automatically when idle).
 */

import { createComputePipeline, createComputePipelineAsync } from './pipeline-registry.ts'

export type CompressedQuality = 'albedo' | 'detail'

export interface CompressedSpec {
  readonly format: GPUTextureFormat
  readonly blockW: number
  readonly blockH: number
  readonly bytesPerBlock: number
  /** Texture width at mip 0 (always a multiple of `blockW` when compressed). */
  readonly width: number
  /** Texture height at mip 0 (always a multiple of `blockH` when compressed). */
  readonly height: number
  readonly mipLevelCount: number
  readonly compressed: boolean
  readonly codec: 'none' | 'astc-6x6' | 'astc-4x4' | 'bc7'
}

type Codec = CompressedSpec['codec']

export interface TextureCompressor {
  readonly canAstc: boolean
  readonly canBc: boolean
  /** Compiles the codec's encoder off the page's thread; the first band otherwise compiles it in the frame it is written in (#2269). */
  ready(codec: Codec): Promise<void>
  /** Picks the best supported texture format & mip-0 dimensions for a source `(width, height)`. */
  choose(width: number, height: number, srgb: boolean, quality?: CompressedQuality): CompressedSpec
  /**
   * Encodes a band of destination rows `[dstY, dstY + dstRows)` of `mipLevel` from an `ImageBitmap` or
   * `OffscreenCanvas` (whose full size is `source.width x source.height`) into `dstTex`.
   * When `spec.compressed` is false, falls back directly to `copyExternalImageToTexture`.
   */
  encodeBand(
    source: ImageBitmap | OffscreenCanvas,
    dstTex: GPUTexture,
    spec: CompressedSpec,
    mipLevel: number,
    dstY: number,
    dstRows: number,
    dstLayer?: number,
    premultipliedAlpha?: boolean,
  ): void
  /** Encodes a raw RGBA8 `Uint8Array` mip chain into `dstTex` in bounded GPU bands (#1613). */
  encodeRawLevels(
    levels: readonly Uint8Array[],
    dstTex: GPUTexture,
    spec: CompressedSpec,
    dstLayer?: number,
    maxBandPixels?: number,
    baseMipLevel?: number,
  ): void
  /**
   * Encodes one band of rows of one raw RGBA8 level: what `encodeRawLevels` does for each band in turn, for a caller
   * that spreads them over frames (sliced-upload.ts, #2269). `y0` and `rows` are whole blocks (`rawBandRows`), except
   * at the level's end.
   */
  encodeRawBand(
    data: Uint8Array,
    dstTex: GPUTexture,
    spec: CompressedSpec,
    level: number,
    y0: number,
    rows: number,
    dstLayer?: number,
    dstMip?: number,
  ): void
  /** Convenience helper encoding every mip level of a decoded mip chain. */
  encodeMipChain(
    bitmaps: readonly (ImageBitmap | OffscreenCanvas)[],
    dstTex: GPUTexture,
    spec: CompressedSpec,
    maxBandPixels?: number,
  ): void
  /** Releases reusable scratch staging textures and buffers (called automatically after idle). */
  trim(): void
  /** Destroys all owned GPU resources. */
  destroy(): void
}

const BYTES_PER_ROW_ALIGN = 256
const IDLE_TRIM_MS = 2000

const alignUp = (n: number, a: number) => Math.ceil(n / a) * a

/** What each band writes beside its pixels: the encoder's uniforms. */
export const RAW_BAND_UNIFORM_BYTES = 48

/** Rows of one band of a level `mipW` wide: at most `maxBandPixels`, in whole blocks, one block row at least. */
export function rawBandRows(spec: CompressedSpec, mipW: number, maxBandPixels = 131_072): number {
  return Math.max(spec.blockH, Math.floor(maxBandPixels / Math.max(1, mipW) / spec.blockH) * spec.blockH)
}

/** Computes the exact GPU byte size of a compressed or uncompressed mip chain. */
export function compressedMipChainBytes(spec: CompressedSpec): number {
  let total = 0
  for (let m = 0; m < spec.mipLevelCount; m++) {
    const mw = Math.max(1, spec.width >> m)
    const mh = Math.max(1, spec.height >> m)
    if (spec.compressed) {
      total += Math.ceil(mw / spec.blockW) * Math.ceil(mh / spec.blockH) * spec.bytesPerBlock
    } else {
      total += mw * mh * 4
    }
  }
  return total
}

/** Picks compressed format & valid mip-0 size without needing a compressor instance. */
export function chooseCompressedSpec(
  device: GPUDevice,
  width: number,
  height: number,
  srgb: boolean,
  quality: CompressedQuality = 'detail',
): CompressedSpec {
  const canAstc = device.features?.has?.('texture-compression-astc') ?? false
  const canBc = device.features?.has?.('texture-compression-bc') ?? false
  const w = Math.max(1, Math.floor(width))
  const h = Math.max(1, Math.floor(height))
  // Tiny textures (< 16px) stay uncompressed: negligible bytes and avoids padding edge artifacts.
  if (w < 16 || h < 16 || (!canAstc && !canBc)) {
    return {
      format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
      blockW: 1, blockH: 1, bytesPerBlock: 4,
      width: w, height: h,
      mipLevelCount: Math.floor(Math.log2(Math.max(w, h))) + 1,
      compressed: false,
      codec: 'none',
    }
  }
  if (canAstc) {
    // Albedo textures >= 64px use ASTC 6x6 (3.56 bpp = 9x smaller VRAM); sharp masks/materials/normals use ASTC 4x4 (8 bpp = 4x smaller).
    if (quality === 'albedo' && w >= 64 && h >= 64) {
      const dw = Math.max(6, Math.floor(w / 6) * 6)
      const dh = Math.max(6, Math.floor(h / 6) * 6)
      return {
        format: srgb ? 'astc-6x6-unorm-srgb' : 'astc-6x6-unorm',
        blockW: 6, blockH: 6, bytesPerBlock: 16,
        width: dw, height: dh,
        mipLevelCount: Math.floor(Math.log2(Math.max(dw, dh))) + 1,
        compressed: true,
        codec: 'astc-6x6',
      }
    }
    const dw = Math.max(4, Math.floor(w / 4) * 4)
    const dh = Math.max(4, Math.floor(h / 4) * 4)
    return {
      format: srgb ? 'astc-4x4-unorm-srgb' : 'astc-4x4-unorm',
      blockW: 4, blockH: 4, bytesPerBlock: 16,
      width: dw, height: dh,
      mipLevelCount: Math.floor(Math.log2(Math.max(dw, dh))) + 1,
      compressed: true,
      codec: 'astc-4x4',
    }
  }
  const dw = Math.max(4, Math.floor(w / 4) * 4)
  const dh = Math.max(4, Math.floor(h / 4) * 4)
  return {
    format: srgb ? 'bc7-rgba-unorm-srgb' : 'bc7-rgba-unorm',
    blockW: 4, blockH: 4, bytesPerBlock: 16,
    width: dw, height: dh,
    mipLevelCount: Math.floor(Math.log2(Math.max(dw, dh))) + 1,
    compressed: true,
    codec: 'bc7',
  }
}

// Shared uniform & helpers for all three compute encoders (ASTC 4x4, ASTC 6x6, BC7 Mode 6).
const COMMON_WGSL = /* wgsl */ `
struct EncodeU {
  // x: dstMipW, y: dstMipH, z: dstBandY (multiple of blockH), w: dstBandRows (clamped to mipH - dstBandY)
  dst: vec4u,
  // x: srcFullW, y: srcFullH, z: srcBandY0, w: srcBandRows
  src: vec4u,
  // x: blocksX, y: blocksY, z: rowStrideU32 (aligned bytesPerRow / 4), w: flags (bit 0 = exact1to1)
  grid: vec4u,
}

@group(0) @binding(0) var<uniform> eu: EncodeU;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var linSamp: sampler;
@group(0) @binding(3) var<storage, read_write> outBlocks: array<u32>;

// Samples source texel corresponding to destination mip coordinate (dx, dy) in [0..dstMipW-1, dstBandY..dstBandY+dstBandRows-1].
// Returns raw [0..255] channel values in the texture's encoded space (sRGB bytes when source is rgba8unorm).
fn sampleDstPixel(dx: f32, dy: f32) -> vec4f {
  let cx = clamp(dx, 0.0, f32(eu.dst.x) - 1.0);
  let cy = clamp(dy, 0.0, f32(eu.dst.y) - 1.0);
  if ((eu.grid.w & 1u) != 0u) {
    let ix = i32(clamp(floor(cx + 0.5), 0.0, f32(eu.src.x) - 1.0));
    let iy = i32(clamp(floor(cy + 0.5) - f32(eu.src.z), 0.0, f32(eu.src.w) - 1.0));
    return clamp(textureLoad(srcTex, vec2i(ix, iy), 0), vec4f(0.0), vec4f(1.0)) * 255.0;
  }
  let stageDims = vec2f(textureDimensions(srcTex));
  let srcX = clamp((cx + 0.5) * (f32(eu.src.x) / f32(eu.dst.x)), 0.5, f32(eu.src.x) - 0.5);
  let srcY = clamp((cy + 0.5) * (f32(eu.src.y) / f32(eu.dst.y)) - f32(eu.src.z), 0.5, f32(eu.src.w) - 0.5);
  return clamp(textureSampleLevel(srcTex, linSamp, vec2f(srcX, srcY) / stageDims, 0.0), vec4f(0.0), vec4f(1.0)) * 255.0;
}

// Writes up to 8 bits at arbitrary bit position [0..127] in a 4x u32 little-endian 128-bit block.
fn setBits128(blk: ptr<function, vec4u>, pos: u32, count: u32, val: u32) {
  let mask = (1u << count) - 1u;
  let v = val & mask;
  let w = pos >> 5u;
  let b = pos & 31u;
  (*blk)[w] |= (v << b);
  if (b + count > 32u) {
    (*blk)[w + 1u] |= (v >> (32u - b));
  }
}

// Writes one ASTC reversed weight bit: weight stream bit idx goes to block bit (127 - idx).
fn setRevBit128(blk: ptr<function, vec4u>, streamBit: u32, bitVal: u32) {
  let pos = 127u - streamBit;
  let w = pos >> 5u;
  let b = pos & 31u;
  (*blk)[w] |= ((bitVal & 1u) << b);
}

fn writeBlock(bx: u32, by: u32, blk: vec4u) {
  let base = by * eu.grid.z + bx * 4u;
  outBlocks[base + 0u] = blk.x;
  outBlocks[base + 1u] = blk.y;
  outBlocks[base + 2u] = blk.z;
  outBlocks[base + 3u] = blk.w;
}
`

// ASTC 4x4 encoder:
// - Opaque block (minA >= 254.5): BlockMode 0x53 (4x4 grid, 3-bit weights = 48b) + CEM 8 (LDR RGB direct, 6x8b = 48b).
// - Alpha block (minA < 254.5):   BlockMode 0x42 (4x4 grid, 2-bit weights = 32b) + CEM 12 (LDR RGBA direct, 8x8b = 64b).
const ASTC_4X4_WGSL = COMMON_WGSL + /* wgsl */ `
const ASTC_W3 = array<f32, 8>(0.0, 9.0, 18.0, 27.0, 37.0, 46.0, 55.0, 64.0);
const ASTC_W2 = array<f32, 4>(0.0, 21.0, 43.0, 64.0);

@compute @workgroup_size(8, 8, 1)
fn cs_astc_4x4(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= eu.grid.x || id.y >= eu.grid.y) { return; }
  let ox = f32(id.x * 4u);
  let oy = f32(eu.dst.z + id.y * 4u);

  var px: array<vec4f, 16>;
  var lo = vec4f(255.0);
  var hi = vec4f(0.0);
  var mean = vec4f(0.0);
  for (var y = 0u; y < 4u; y++) {
    for (var x = 0u; x < 4u; x++) {
      let c = sampleDstPixel(ox + f32(x), oy + f32(y));
      px[y * 4u + x] = c;
      lo = min(lo, c);
      hi = max(hi, c);
      mean += c;
    }
  }
  mean *= (1.0 / 16.0);
  let opaque = lo.a >= 254.5;

  // Principal axis via signed diagonal relative to dominant channel (fast, captures cross-channel anticorrelation).
  var span = hi - lo;
  if (opaque) { span.a = 0.0; }
  var axis = span;
  var cov = vec4f(0.0);
  let dom = select(
    select(2u, 1u, span.g >= span.b),
    select(0u, 3u, !opaque && span.a > span.r),
    span.r >= span.g && span.r >= span.b
  );
  for (var i = 0u; i < 16u; i++) {
    let d = px[i] - mean;
    cov += d * d[dom];
  }
  axis = vec4f(
    select(-span.r, span.r, cov.r >= 0.0),
    select(-span.g, span.g, cov.g >= 0.0),
    select(-span.b, span.b, cov.b >= 0.0),
    select(0.0, select(-span.a, span.a, cov.a >= 0.0), !opaque)
  );
  let axisLen2 = dot(axis, axis);

  var e0 = lo;
  var e1 = hi;
  if (axisLen2 > 1e-3) {
    var tMin = 1e30;
    var tMax = -1e30;
    for (var i = 0u; i < 16u; i++) {
      let t = dot(px[i] - mean, axis);
      if (t < tMin) { tMin = t; e0 = px[i]; }
      if (t > tMax) { tMax = t; e1 = px[i]; }
    }
  } else {
    e0 = mean;
    e1 = mean;
  }

  var blk = vec4u(0u);
  if (opaque) {
    // 1-step least-squares endpoint refinement over 3-bit weights (0..7).
    var dir = e1.rgb - e0.rgb;
    var d2 = dot(dir, dir);
    var aa = 0.0; var ab = 0.0; var bb = 0.0;
    var r0 = vec3f(0.0); var r1 = vec3f(0.0);
    for (var i = 0u; i < 16u; i++) {
      let t = select(0.0, clamp(dot(px[i].rgb - e0.rgb, dir) / d2, 0.0, 1.0), d2 > 1e-3);
      let q = u32(clamp(floor(t * 7.0 + 0.5), 0.0, 7.0));
      let w = ASTC_W3[q] * (1.0 / 64.0);
      let iw = 1.0 - w;
      aa += iw * iw; ab += iw * w; bb += w * w;
      r0 += iw * px[i].rgb; r1 += w * px[i].rgb;
    }
    let det = aa * bb - ab * ab;
    if (det > 1e-4) {
      let invDet = 1.0 / det;
      e0 = vec4f(clamp((bb * r0 - ab * r1) * invDet, vec3f(0.0), vec3f(255.0)), 255.0);
      e1 = vec4f(clamp((aa * r1 - ab * r0) * invDet, vec3f(0.0), vec3f(255.0)), 255.0);
    }
    var q0 = vec3u(clamp(floor(e0.rgb + 0.5), vec3f(0.0), vec3f(255.0)));
    var q1 = vec3u(clamp(floor(e1.rgb + 0.5), vec3f(0.0), vec3f(255.0)));
    // ASTC CEM 8 (LDR RGB direct): if sum(q1) < sum(q0), hardware swaps endpoints & applies blue contraction.
    if (q1.r + q1.g + q1.b < q0.r + q0.g + q0.b) {
      let tmp = q0; q0 = q1; q1 = tmp;
    }
    let f0 = vec3f(q0);
    let f1 = vec3f(q1);
    dir = f1 - f0;
    d2 = dot(dir, dir);

    // Block mode 0x53 (4x4 grid, 3-bit weights), 1 partition (00), CEM 8 (LDR RGB direct).
    setBits128(&blk, 0u, 11u, 0x53u);
    setBits128(&blk, 11u, 2u, 0u);
    setBits128(&blk, 13u, 4u, 8u);
    setBits128(&blk, 17u, 8u, q0.r);
    setBits128(&blk, 25u, 8u, q1.r);
    setBits128(&blk, 33u, 8u, q0.g);
    setBits128(&blk, 41u, 8u, q1.g);
    setBits128(&blk, 49u, 8u, q0.b);
    setBits128(&blk, 57u, 8u, q1.b);
    for (var i = 0u; i < 16u; i++) {
      let t = select(0.0, clamp(dot(px[i].rgb - f0, dir) / d2, 0.0, 1.0), d2 > 1e-3);
      let q = u32(clamp(floor(t * 7.0 + 0.5), 0.0, 7.0));
      let baseBit = i * 3u;
      setRevBit128(&blk, baseBit + 0u, q & 1u);
      setRevBit128(&blk, baseBit + 1u, (q >> 1u) & 1u);
      setRevBit128(&blk, baseBit + 2u, (q >> 2u) & 1u);
    }
  } else {
    // 1-step least-squares endpoint refinement over 2-bit weights (0..3) in full RGBA.
    var dir = e1 - e0;
    var d2 = dot(dir, dir);
    var aa = 0.0; var ab = 0.0; var bb = 0.0;
    var r0 = vec4f(0.0); var r1 = vec4f(0.0);
    for (var i = 0u; i < 16u; i++) {
      let t = select(0.0, clamp(dot(px[i] - e0, dir) / d2, 0.0, 1.0), d2 > 1e-3);
      let q = u32(clamp(floor(t * 3.0 + 0.5), 0.0, 3.0));
      let w = ASTC_W2[q] * (1.0 / 64.0);
      let iw = 1.0 - w;
      aa += iw * iw; ab += iw * w; bb += w * w;
      r0 += iw * px[i]; r1 += w * px[i];
    }
    let det = aa * bb - ab * ab;
    if (det > 1e-4) {
      let invDet = 1.0 / det;
      e0 = clamp((bb * r0 - ab * r1) * invDet, vec4f(0.0), vec4f(255.0));
      e1 = clamp((aa * r1 - ab * r0) * invDet, vec4f(0.0), vec4f(255.0));
    }
    var q0 = vec4u(clamp(floor(e0 + 0.5), vec4f(0.0), vec4f(255.0)));
    var q1 = vec4u(clamp(floor(e1 + 0.5), vec4f(0.0), vec4f(255.0)));
    // ASTC CEM 12 (LDR RGBA direct): if RGB sum(q1) < sum(q0), hardware swaps endpoints & applies blue contraction.
    if (q1.r + q1.g + q1.b < q0.r + q0.g + q0.b) {
      let tmp = q0; q0 = q1; q1 = tmp;
    }
    let f0 = vec4f(q0);
    let f1 = vec4f(q1);
    dir = f1 - f0;
    d2 = dot(dir, dir);

    // Block mode 0x42 (4x4 grid, 2-bit weights), 1 partition (00), CEM 12 (LDR RGBA direct).
    setBits128(&blk, 0u, 11u, 0x42u);
    setBits128(&blk, 11u, 2u, 0u);
    setBits128(&blk, 13u, 4u, 12u);
    setBits128(&blk, 17u, 8u, q0.r);
    setBits128(&blk, 25u, 8u, q1.r);
    setBits128(&blk, 33u, 8u, q0.g);
    setBits128(&blk, 41u, 8u, q1.g);
    setBits128(&blk, 49u, 8u, q0.b);
    setBits128(&blk, 57u, 8u, q1.b);
    setBits128(&blk, 65u, 8u, q0.a);
    setBits128(&blk, 73u, 8u, q1.a);
    for (var i = 0u; i < 16u; i++) {
      let t = select(0.0, clamp(dot(px[i] - f0, dir) / d2, 0.0, 1.0), d2 > 1e-3);
      let q = u32(clamp(floor(t * 3.0 + 0.5), 0.0, 3.0));
      let baseBit = i * 2u;
      setRevBit128(&blk, baseBit + 0u, q & 1u);
      setRevBit128(&blk, baseBit + 1u, (q >> 1u) & 1u);
    }
  }
  writeBlock(id.x, id.y, blk);
}
`

// ASTC 6x6 encoder (3.56 bpp = 9x smaller VRAM than RGBA8):
// - Opaque block: BlockMode 0xE2 (5x5 weight grid, 2-bit weights = 50b) + CEM 8 (LDR RGB direct, 6x8b = 48b).
// - Alpha block:  BlockMode 0x42 (4x4 weight grid, 2-bit weights = 32b) + CEM 12 (LDR RGBA direct, 8x8b = 64b).
const ASTC_6X6_WGSL = COMMON_WGSL + /* wgsl */ `
const ASTC_W2 = array<f32, 4>(0.0, 21.0, 43.0, 64.0);

@compute @workgroup_size(8, 8, 1)
fn cs_astc_6x6(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= eu.grid.x || id.y >= eu.grid.y) { return; }
  let ox = f32(id.x * 6u);
  let oy = f32(eu.dst.z + id.y * 6u);

  // Sample 5x5 grid mapped linearly over the 6x6 texel footprint (step = 5/4 = 1.25 texels).
  // Hardware ASTC bilinearly upsamples the 5x5 weight grid back onto the 6x6 block.
  var px: array<vec4f, 25>;
  var lo = vec4f(255.0);
  var hi = vec4f(0.0);
  var mean = vec4f(0.0);
  for (var y = 0u; y < 5u; y++) {
    let sy = oy + f32(y) * 1.25;
    for (var x = 0u; x < 5u; x++) {
      let sx = ox + f32(x) * 1.25;
      let c = sampleDstPixel(sx, sy);
      px[y * 5u + x] = c;
      lo = min(lo, c);
      hi = max(hi, c);
      mean += c;
    }
  }
  mean *= (1.0 / 25.0);
  let opaque = lo.a >= 254.5;

  var span = hi - lo;
  if (opaque) { span.a = 0.0; }
  var cov = vec4f(0.0);
  let dom = select(
    select(2u, 1u, span.g >= span.b),
    select(0u, 3u, !opaque && span.a > span.r),
    span.r >= span.g && span.r >= span.b
  );
  for (var i = 0u; i < 25u; i++) {
    let d = px[i] - mean;
    cov += d * d[dom];
  }
  let axis = vec4f(
    select(-span.r, span.r, cov.r >= 0.0),
    select(-span.g, span.g, cov.g >= 0.0),
    select(-span.b, span.b, cov.b >= 0.0),
    select(0.0, select(-span.a, span.a, cov.a >= 0.0), !opaque)
  );
  var e0 = lo;
  var e1 = hi;
  if (dot(axis, axis) > 1e-3) {
    var tMin = 1e30;
    var tMax = -1e30;
    for (var i = 0u; i < 25u; i++) {
      let t = dot(px[i] - mean, axis);
      if (t < tMin) { tMin = t; e0 = px[i]; }
      if (t > tMax) { tMax = t; e1 = px[i]; }
    }
  } else {
    e0 = mean;
    e1 = mean;
  }

  var blk = vec4u(0u);
  if (opaque) {
    var dir = e1.rgb - e0.rgb;
    var d2 = dot(dir, dir);
    var aa = 0.0; var ab = 0.0; var bb = 0.0;
    var r0 = vec3f(0.0); var r1 = vec3f(0.0);
    for (var i = 0u; i < 25u; i++) {
      let t = select(0.0, clamp(dot(px[i].rgb - e0.rgb, dir) / d2, 0.0, 1.0), d2 > 1e-3);
      let q = u32(clamp(floor(t * 3.0 + 0.5), 0.0, 3.0));
      let w = ASTC_W2[q] * (1.0 / 64.0);
      let iw = 1.0 - w;
      aa += iw * iw; ab += iw * w; bb += w * w;
      r0 += iw * px[i].rgb; r1 += w * px[i].rgb;
    }
    let det = aa * bb - ab * ab;
    if (det > 1e-4) {
      let invDet = 1.0 / det;
      e0 = vec4f(clamp((bb * r0 - ab * r1) * invDet, vec3f(0.0), vec3f(255.0)), 255.0);
      e1 = vec4f(clamp((aa * r1 - ab * r0) * invDet, vec3f(0.0), vec3f(255.0)), 255.0);
    }
    var q0 = vec3u(clamp(floor(e0.rgb + 0.5), vec3f(0.0), vec3f(255.0)));
    var q1 = vec3u(clamp(floor(e1.rgb + 0.5), vec3f(0.0), vec3f(255.0)));
    // ASTC CEM 8 (LDR RGB direct): if sum(q1) < sum(q0), hardware swaps endpoints & applies blue contraction.
    if (q1.r + q1.g + q1.b < q0.r + q0.g + q0.b) {
      let tmp = q0; q0 = q1; q1 = tmp;
    }
    let f0 = vec3f(q0);
    let f1 = vec3f(q1);
    dir = f1 - f0;
    d2 = dot(dir, dir);

    // Block mode 0xE2 (5x5 weight grid, 2-bit weights = 50 bits), 1 partition (00), CEM 8 (LDR RGB direct = 48 bits).
    setBits128(&blk, 0u, 11u, 0xE2u);
    setBits128(&blk, 11u, 2u, 0u);
    setBits128(&blk, 13u, 4u, 8u);
    setBits128(&blk, 17u, 8u, q0.r);
    setBits128(&blk, 25u, 8u, q1.r);
    setBits128(&blk, 33u, 8u, q0.g);
    setBits128(&blk, 41u, 8u, q1.g);
    setBits128(&blk, 49u, 8u, q0.b);
    setBits128(&blk, 57u, 8u, q1.b);
    for (var i = 0u; i < 25u; i++) {
      let t = select(0.0, clamp(dot(px[i].rgb - f0, dir) / d2, 0.0, 1.0), d2 > 1e-3);
      let q = u32(clamp(floor(t * 3.0 + 0.5), 0.0, 3.0));
      let baseBit = i * 2u;
      setRevBit128(&blk, baseBit + 0u, q & 1u);
      setRevBit128(&blk, baseBit + 1u, (q >> 1u) & 1u);
    }
  } else {
    // Alpha block: resample onto 4x4 weight grid (step = 5/3) and pack CEM 12 (LDR RGBA direct, 8x8b = 64b) + 32b weights.
    var gpx: array<vec4f, 16>;
    for (var y = 0u; y < 4u; y++) {
      let sy = oy + f32(y) * (5.0 / 3.0);
      for (var x = 0u; x < 4u; x++) {
        gpx[y * 4u + x] = sampleDstPixel(ox + f32(x) * (5.0 / 3.0), sy);
      }
    }
    var dir = e1 - e0;
    var d2 = dot(dir, dir);
    var aa = 0.0; var ab = 0.0; var bb = 0.0;
    var r0 = vec4f(0.0); var r1 = vec4f(0.0);
    for (var i = 0u; i < 16u; i++) {
      let t = select(0.0, clamp(dot(gpx[i] - e0, dir) / d2, 0.0, 1.0), d2 > 1e-3);
      let q = u32(clamp(floor(t * 3.0 + 0.5), 0.0, 3.0));
      let w = ASTC_W2[q] * (1.0 / 64.0);
      let iw = 1.0 - w;
      aa += iw * iw; ab += iw * w; bb += w * w;
      r0 += iw * gpx[i]; r1 += w * gpx[i];
    }
    let det = aa * bb - ab * ab;
    if (det > 1e-4) {
      let invDet = 1.0 / det;
      e0 = clamp((bb * r0 - ab * r1) * invDet, vec4f(0.0), vec4f(255.0));
      e1 = clamp((aa * r1 - ab * r0) * invDet, vec4f(0.0), vec4f(255.0));
    }
    var q0 = vec4u(clamp(floor(e0 + 0.5), vec4f(0.0), vec4f(255.0)));
    var q1 = vec4u(clamp(floor(e1 + 0.5), vec4f(0.0), vec4f(255.0)));
    // ASTC CEM 12 (LDR RGBA direct): if RGB sum(q1) < sum(q0), hardware swaps endpoints & applies blue contraction.
    if (q1.r + q1.g + q1.b < q0.r + q0.g + q0.b) {
      let tmp = q0; q0 = q1; q1 = tmp;
    }
    let f0 = vec4f(q0);
    let f1 = vec4f(q1);
    dir = f1 - f0;
    d2 = dot(dir, dir);

    setBits128(&blk, 0u, 11u, 0x42u);
    setBits128(&blk, 11u, 2u, 0u);
    setBits128(&blk, 13u, 4u, 12u);
    setBits128(&blk, 17u, 8u, q0.r);
    setBits128(&blk, 25u, 8u, q1.r);
    setBits128(&blk, 33u, 8u, q0.g);
    setBits128(&blk, 41u, 8u, q1.g);
    setBits128(&blk, 49u, 8u, q0.b);
    setBits128(&blk, 57u, 8u, q1.b);
    setBits128(&blk, 65u, 8u, q0.a);
    setBits128(&blk, 73u, 8u, q1.a);
    for (var i = 0u; i < 16u; i++) {
      let t = select(0.0, clamp(dot(gpx[i] - f0, dir) / d2, 0.0, 1.0), d2 > 1e-3);
      let q = u32(clamp(floor(t * 3.0 + 0.5), 0.0, 3.0));
      let baseBit = i * 2u;
      setRevBit128(&blk, baseBit + 0u, q & 1u);
      setRevBit128(&blk, baseBit + 1u, (q >> 1u) & 1u);
    }
  }
  writeBlock(id.x, id.y, blk);
}
`

// BC7 Mode 6 encoder (desktop / Steam Deck, 8 bpp = 4x smaller VRAM, 16 weight levels, full 8-bit RGBA endpoints).
const BC7_MODE6_WGSL = COMMON_WGSL + /* wgsl */ `
const BC7_W4 = array<f32, 16>(0.0, 4.0, 9.0, 13.0, 17.0, 21.0, 26.0, 30.0, 34.0, 38.0, 43.0, 47.0, 51.0, 55.0, 60.0, 64.0);

fn quantizeEndpointP(e: vec4f, p: u32) -> vec4u {
  // Rounds each channel to the nearest value whose LSB equals p: v = (q7 << 1) | p.
  let pf = f32(p);
  let q7 = clamp(floor((e - pf) * 0.5 + 0.5), vec4f(0.0), vec4f(127.0));
  return vec4u(q7);
}

fn bestEndpointPair(e: vec4f) -> vec4u {
  let q0 = quantizeEndpointP(e, 0u);
  let q1 = quantizeEndpointP(e, 1u);
  let err0 = dot(vec4f(q0 * 2u) - e, vec4f(q0 * 2u) - e);
  let err1 = dot(vec4f(q1 * 2u + 1u) - e, vec4f(q1 * 2u + 1u) - e);
  return select(vec4u(q0.r, q0.g, q0.b, (q0.a << 1u) | 0u), vec4u(q1.r, q1.g, q1.b, (q1.a << 1u) | 1u), err1 < err0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_bc7_mode6(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= eu.grid.x || id.y >= eu.grid.y) { return; }
  let ox = f32(id.x * 4u);
  let oy = f32(eu.dst.z + id.y * 4u);

  var px: array<vec4f, 16>;
  var lo = vec4f(255.0);
  var hi = vec4f(0.0);
  var mean = vec4f(0.0);
  for (var y = 0u; y < 4u; y++) {
    for (var x = 0u; x < 4u; x++) {
      let c = sampleDstPixel(ox + f32(x), oy + f32(y));
      px[y * 4u + x] = c;
      lo = min(lo, c);
      hi = max(hi, c);
      mean += c;
    }
  }
  mean *= (1.0 / 16.0);
  let span = hi - lo;
  let dom = select(
    select(2u, 1u, span.g >= span.b),
    select(0u, 3u, span.a > span.r),
    span.r >= span.g && span.r >= span.b
  );
  var cov = vec4f(0.0);
  for (var i = 0u; i < 16u; i++) {
    let d = px[i] - mean;
    cov += d * d[dom];
  }
  let axis = vec4f(
    select(-span.r, span.r, cov.r >= 0.0),
    select(-span.g, span.g, cov.g >= 0.0),
    select(-span.b, span.b, cov.b >= 0.0),
    select(-span.a, span.a, cov.a >= 0.0)
  );
  var e0 = lo;
  var e1 = hi;
  if (dot(axis, axis) > 1e-3) {
    var tMin = 1e30;
    var tMax = -1e30;
    for (var i = 0u; i < 16u; i++) {
      let t = dot(px[i] - mean, axis);
      if (t < tMin) { tMin = t; e0 = px[i]; }
      if (t > tMax) { tMax = t; e1 = px[i]; }
    }
  } else {
    e0 = mean;
    e1 = mean;
  }

  // 1-step least-squares refinement over 4-bit weights.
  var dir = e1 - e0;
  var d2 = dot(dir, dir);
  var aa = 0.0; var ab = 0.0; var bb = 0.0;
  var r0 = vec4f(0.0); var r1 = vec4f(0.0);
  for (var i = 0u; i < 16u; i++) {
    let t = select(0.0, clamp(dot(px[i] - e0, dir) / d2, 0.0, 1.0), d2 > 1e-3);
    let q = u32(clamp(floor(t * 15.0 + 0.5), 0.0, 15.0));
    let w = BC7_W4[q] * (1.0 / 64.0);
    let iw = 1.0 - w;
    aa += iw * iw; ab += iw * w; bb += w * w;
    r0 += iw * px[i]; r1 += w * px[i];
  }
  let det = aa * bb - ab * ab;
  if (det > 1e-4) {
    let invDet = 1.0 / det;
    e0 = clamp((bb * r0 - ab * r1) * invDet, vec4f(0.0), vec4f(255.0));
    e1 = clamp((aa * r1 - ab * r0) * invDet, vec4f(0.0), vec4f(255.0));
  }

  let pk0 = bestEndpointPair(e0);
  let pk1 = bestEndpointPair(e1);
  var p0 = pk0.w & 1u;
  var p1 = pk1.w & 1u;
  var q0 = vec4u(pk0.r, pk0.g, pk0.b, pk0.w >> 1u);
  var q1 = vec4u(pk1.r, pk1.g, pk1.b, pk1.w >> 1u);
  var f0 = vec4f(q0 * 2u + p0);
  var f1 = vec4f(q1 * 2u + p1);
  dir = f1 - f0;
  d2 = dot(dir, dir);

  var idx: array<u32, 16>;
  for (var i = 0u; i < 16u; i++) {
    let t = select(0.0, clamp(dot(px[i] - f0, dir) / d2, 0.0, 1.0), d2 > 1e-3);
    idx[i] = u32(clamp(floor(t * 15.0 + 0.5), 0.0, 15.0));
  }
  // Anchor index 0 MSB must be 0: swap endpoints and invert all indices if idx[0] >= 8.
  if (idx[0] >= 8u) {
    let tq = q0; q0 = q1; q1 = tq;
    let tp = p0; p0 = p1; p1 = tp;
    for (var i = 0u; i < 16u; i++) { idx[i] = 15u - idx[i]; }
  }

  var blk = vec4u(0u);
  setBits128(&blk, 0u, 7u, 64u);
  setBits128(&blk, 7u, 7u, q0.r);
  setBits128(&blk, 14u, 7u, q1.r);
  setBits128(&blk, 21u, 7u, q0.g);
  setBits128(&blk, 28u, 7u, q1.g);
  setBits128(&blk, 35u, 7u, q0.b);
  setBits128(&blk, 42u, 7u, q1.b);
  setBits128(&blk, 49u, 7u, q0.a);
  setBits128(&blk, 56u, 7u, q1.a);
  setBits128(&blk, 63u, 1u, p0);
  setBits128(&blk, 64u, 1u, p1);
  setBits128(&blk, 65u, 3u, idx[0]);
  for (var i = 1u; i < 16u; i++) {
    setBits128(&blk, 68u + (i - 1u) * 4u, 4u, idx[i]);
  }
  writeBlock(id.x, id.y, blk);
}
`

const deviceCompressors = new WeakMap<GPUDevice, TextureCompressor>()
/** Each codec's shader: label, text, entry point. (`none` never gets here: such a spec is not compressed.) */
const ENCODERS: Readonly<Record<Codec, readonly [string, string, string]>> = {
  'astc-4x4': ['tex-compress-astc4', ASTC_4X4_WGSL, 'cs_astc_4x4'],
  'astc-6x6': ['tex-compress-astc6', ASTC_6X6_WGSL, 'cs_astc_6x6'],
  bc7: ['tex-compress-bc7', BC7_MODE6_WGSL, 'cs_bc7_mode6'],
  none: ['tex-compress-bc7', BC7_MODE6_WGSL, 'cs_bc7_mode6'],
}

/** Returns a shared per-device GPU texture compressor (ASTC 6x6/4x4 on Apple Silicon, BC7 on desktop). */
export function getTextureCompressor(device: GPUDevice): TextureCompressor {
  const existing = deviceCompressors.get(device)
  if (existing) return existing
  const canAstc = device.features?.has?.('texture-compression-astc') ?? false
  const canBc = device.features?.has?.('texture-compression-bc') ?? false

  let bgl: GPUBindGroupLayout | null = null
  let layout: GPUPipelineLayout | null = null
  let sampler: GPUSampler | null = null
  let uniformBuf: GPUBuffer | null = null
  const uData = new Uint32Array(12)

  const encoders = new Map<Codec, GPUComputePipeline>()
  const compiling = new Map<Codec, Promise<void>>()

  // Reusable bounded scratch staging texture & block output buffer (destroyed after IDLE_TRIM_MS).
  let stageTex: GPUTexture | null = null
  let stageW = 0
  let stageH = 0
  let outBuf: GPUBuffer | null = null
  let outBytes = 0
  let trimTimer: ReturnType<typeof setTimeout> | null = null
  let destroyed = false

  function scheduleTrim() {
    if (trimTimer !== null) clearTimeout(trimTimer)
    trimTimer = setTimeout(() => { trimTimer = null; trim() }, IDLE_TRIM_MS)
  }

  function retire(res: { destroy(): void } | null) {
    if (!res) return
    void device.queue.onSubmittedWorkDone().then(() => { try { res.destroy() } catch { /* ignore */ } }, () => { try { res.destroy() } catch { /* ignore */ } })
  }

  function trim() {
    if (trimTimer !== null) { clearTimeout(trimTimer); trimTimer = null }
    retire(stageTex); stageTex = null; stageW = 0; stageH = 0
    retire(outBuf); outBuf = null; outBytes = 0
  }

  function ensureShared() {
    if (bgl) return
    bgl = device.createBindGroupLayout({
      label: 'tex-compress-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    layout = device.createPipelineLayout({ label: 'tex-compress-layout', bindGroupLayouts: [bgl] })
    sampler = device.createSampler({
      label: 'tex-compress-samp',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    })
    uniformBuf = device.createBuffer({
      label: 'tex-compress-u',
      size: RAW_BAND_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
  }

  const encoderDesc = (codec: Codec): GPUComputePipelineDescriptor => {
    ensureShared()
    const [name, code, entryPoint] = ENCODERS[codec]
    return { label: name, layout: layout!, compute: { module: device.createShaderModule({ label: name, code }), entryPoint } }
  }
  function pipelineFor(codec: Codec): GPUComputePipeline {
    let pipe = encoders.get(codec)
    if (!pipe) encoders.set(codec, pipe = createComputePipeline(device, encoderDesc(codec), { warmPhase: 'lazy', allowSync: true }))
    return pipe
  }
  function ready(codec: Codec): Promise<void> {
    if (encoders.has(codec) || destroyed) return Promise.resolve()
    let on = compiling.get(codec)
    // (One that fails is compiled where it is used, which then says what is wrong with it.)
    if (!on) compiling.set(codec, on = createComputePipelineAsync(device, encoderDesc(codec), { warmPhase: 'lazy' })
      .then((pipe) => { if (!encoders.has(codec)) encoders.set(codec, pipe) }, () => {}).finally(() => { compiling.delete(codec) }))
    return on
  }

  function ensureStage(w: number, h: number): GPUTexture {
    if (stageTex && stageW >= w && stageH >= h) return stageTex
    retire(stageTex)
    stageW = Math.max(stageW, w)
    stageH = Math.max(stageH, h)
    stageTex = device.createTexture({
      label: 'tex-compress-stage',
      size: [stageW, stageH],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    return stageTex
  }

  function ensureOut(bytes: number): GPUBuffer {
    if (outBuf && outBytes >= bytes) return outBuf
    retire(outBuf)
    outBytes = alignUp(Math.max(256, bytes), 4096)
    outBuf = device.createBuffer({
      label: 'tex-compress-out',
      size: outBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    return outBuf
  }

  const compressor: TextureCompressor = {
    canAstc,
    canBc,
    ready,
    choose(width, height, srgb, quality = 'detail') {
      return chooseCompressedSpec(device, width, height, srgb, quality)
    },
    encodeBand(source, dstTex, spec, mipLevel, dstY, dstRows, dstLayer = 0, premultipliedAlpha = false) {
      if (destroyed) return
      const mipW = Math.max(1, spec.width >> mipLevel)
      const mipH = Math.max(1, spec.height >> mipLevel)
      const y0 = Math.max(0, Math.min(mipH, dstY))
      const rows = Math.max(0, Math.min(mipH - y0, dstRows))
      if (rows <= 0) return

      if (!spec.compressed) {
        device.queue.copyExternalImageToTexture(
          { source, origin: [0, y0] },
          { texture: dstTex, mipLevel, origin: [0, y0, dstLayer], ...(premultipliedAlpha ? { premultipliedAlpha: true } : {}) },
          [mipW, rows],
        )
        return
      }

      const srcW = Math.max(1, source.width)
      const srcH = Math.max(1, source.height)
      const exact1to1 = spec.codec !== 'astc-6x6' && srcW === mipW && srcH === mipH
      const srcY0 = exact1to1 ? y0 : Math.max(0, Math.floor((y0 * srcH) / mipH))
      const srcY1 = exact1to1
        ? Math.min(srcH, y0 + rows)
        : Math.min(srcH, Math.ceil(((y0 + rows) * srcH) / mipH) + 1)
      const srcRows = Math.max(1, srcY1 - srcY0)

      const stage = ensureStage(srcW, srcRows)
      device.queue.copyExternalImageToTexture(
        { source, origin: [0, srcY0] },
        { texture: stage, origin: [0, 0], ...(premultipliedAlpha ? { premultipliedAlpha: true } : {}) },
        [srcW, srcRows],
      )

      const blocksX = Math.ceil(mipW / spec.blockW)
      const blocksY = Math.ceil(rows / spec.blockH)
      const bytesPerRow = alignUp(blocksX * spec.bytesPerBlock, BYTES_PER_ROW_ALIGN)
      const totalBytes = bytesPerRow * blocksY
      const out = ensureOut(totalBytes)
      const pipe = pipelineFor(spec.codec)

      uData[0] = mipW
      uData[1] = mipH
      uData[2] = y0
      uData[3] = rows
      uData[4] = srcW
      uData[5] = srcH
      uData[6] = srcY0
      uData[7] = srcRows
      uData[8] = blocksX
      uData[9] = blocksY
      uData[10] = bytesPerRow >> 2
      uData[11] = exact1to1 ? 1 : 0
      device.queue.writeBuffer(uniformBuf!, 0, uData)

      const bg = device.createBindGroup({
        label: 'tex-compress-bg',
        layout: bgl!,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf! } },
          { binding: 1, resource: stage.createView() },
          { binding: 2, resource: sampler! },
          { binding: 3, resource: { buffer: out, offset: 0, size: totalBytes } },
        ],
      })

      const enc = device.createCommandEncoder({ label: `tex-compress-${spec.codec}` })
      const pass = enc.beginComputePass({ label: `tex-compress-${spec.codec}` })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bg)
      pass.dispatchWorkgroups(Math.ceil(blocksX / 8), Math.ceil(blocksY / 8))
      pass.end()

      // WebGPU requires compressed copySize to be a multiple of the block size (rounded up to physical mip dims).
      const copyW = blocksX * spec.blockW
      const copyH = blocksY * spec.blockH
      enc.copyBufferToTexture(
        { buffer: out, offset: 0, bytesPerRow, rowsPerImage: blocksY },
        { texture: dstTex, mipLevel, origin: [0, y0, dstLayer] },
        [copyW, copyH, 1],
      )
      device.queue.submit([enc.finish()])
      scheduleTrim()
    },
    encodeRawLevels(levels, dstTex, spec, dstLayer = 0, maxBandPixels = 131_072, baseMipLevel = 0) {
      if (destroyed) return
      const mipCount = Math.min(levels.length, spec.mipLevelCount)
      for (let level = 0; level < mipCount; level++) {
        const dstMip = baseMipLevel + level
        const data = levels[level]
        const mipW = Math.max(1, spec.width >> level)
        const mipH = Math.max(1, spec.height >> level)
        if (!spec.compressed) {
          device.queue.writeTexture(
            { texture: dstTex, mipLevel: dstMip, origin: [0, 0, dstLayer] },
            data as Uint8Array<ArrayBuffer>,
            { bytesPerRow: mipW * 4 },
            [mipW, mipH],
          )
          continue
        }
        const bandRows = rawBandRows(spec, mipW, maxBandPixels)
        for (let y0 = 0; y0 < mipH; y0 += bandRows) {
          this.encodeRawBand(data, dstTex, spec, level, y0, Math.min(bandRows, mipH - y0), dstLayer, dstMip)
        }
      }
      scheduleTrim()
    },
    encodeRawBand(data, dstTex, spec, level, y0, rows, dstLayer = 0, dstMip = level) {
      if (destroyed) return
      const mipW = Math.max(1, spec.width >> level)
      const mipH = Math.max(1, spec.height >> level)
      const stage = ensureStage(mipW, rows)
      device.queue.writeTexture(
        { texture: stage, origin: [0, 0] },
        data as Uint8Array<ArrayBuffer>,
        { offset: y0 * mipW * 4, bytesPerRow: mipW * 4 },
        [mipW, rows],
      )
      const blocksX = Math.ceil(mipW / spec.blockW)
      const blocksY = Math.ceil(rows / spec.blockH)
      const bytesPerRow = alignUp(blocksX * spec.bytesPerBlock, BYTES_PER_ROW_ALIGN)
      const totalBytes = bytesPerRow * blocksY
      const out = ensureOut(totalBytes)
      const pipe = pipelineFor(spec.codec)

      uData[0] = mipW
      uData[1] = mipH
      uData[2] = y0
      uData[3] = rows
      uData[4] = mipW
      uData[5] = mipH
      uData[6] = y0
      uData[7] = rows
      uData[8] = blocksX
      uData[9] = blocksY
      uData[10] = bytesPerRow >> 2
      uData[11] = 1
      device.queue.writeBuffer(uniformBuf!, 0, uData)

      const bg = device.createBindGroup({
        label: 'tex-compress-bg',
        layout: bgl!,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf! } },
          { binding: 1, resource: stage.createView() },
          { binding: 2, resource: sampler! },
          { binding: 3, resource: { buffer: out, offset: 0, size: totalBytes } },
        ],
      })

      const enc = device.createCommandEncoder({ label: `tex-compress-${spec.codec}` })
      const pass = enc.beginComputePass({ label: `tex-compress-${spec.codec}` })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, bg)
      pass.dispatchWorkgroups(Math.ceil(blocksX / 8), Math.ceil(blocksY / 8))
      pass.end()

      enc.copyBufferToTexture(
        { buffer: out, offset: 0, bytesPerRow, rowsPerImage: blocksY },
        { texture: dstTex, mipLevel: dstMip, origin: [0, y0, dstLayer] },
        [blocksX * spec.blockW, blocksY * spec.blockH, 1],
      )
      device.queue.submit([enc.finish()])
      scheduleTrim()
    },
    encodeMipChain(bitmaps, dstTex, spec, maxBandPixels = 131_072) {
      const levels = Math.min(bitmaps.length, spec.mipLevelCount)
      for (let level = 0; level < levels; level++) {
        const bmp = bitmaps[level]
        const mipW = Math.max(1, spec.width >> level)
        const mipH = Math.max(1, spec.height >> level)
        const rawBand = Math.max(spec.blockH, Math.floor(maxBandPixels / Math.max(1, mipW)))
        const bandRows = spec.compressed
          ? Math.max(spec.blockH, Math.floor(rawBand / spec.blockH) * spec.blockH)
          : rawBand
        for (let y = 0; y < mipH; y += bandRows) {
          this.encodeBand(bmp, dstTex, spec, level, y, Math.min(bandRows, mipH - y))
        }
      }
    },
    trim,
    destroy() {
      destroyed = true
      if (trimTimer !== null) { clearTimeout(trimTimer); trimTimer = null }
      stageTex?.destroy(); stageTex = null; stageW = 0; stageH = 0
      outBuf?.destroy(); outBuf = null; outBytes = 0
      uniformBuf?.destroy(); uniformBuf = null
      deviceCompressors.delete(device)
    },
  }

  deviceCompressors.set(device, compressor)
  return compressor
}
