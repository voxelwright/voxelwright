// The shade pass WGSL, split from march-shade.ts (#1603). `shadeCode` joins the chunks back into one module.
import { localLightsEval } from '../lights.ts'
import { NIGHT_SURFACE_WGSL, SKY_BASE_PHYS_WGSL } from '../march-shade-wgsl.ts'
import { WET_LAMP_WGSL } from '../lamp-reflections.ts'
import type { ShaderWorldSpec } from '../march-trace/common.ts'
import type { ShadeCodeDeps } from '../march-shade.ts'

/**
 * Pure CPU mirror of `canopyLeafDapple`'s wind-synced two-octave leaf-gap pattern in `shadeSunSkyWgsl` (#2647).
 * Uses the exact same period-128 integer lattice hash, 2*PI/512 toroidal wind wave frequencies, 40 cm + 18 cm
 * rotated octaves, smoothstep(0.56, 0.86, gap), and distance/height/overcast/penumbra fades.
 */
export function evalCanopyDapplePattern(
  uCells: number,
  vCells: number,
  windTime: number,
  opts: {
    readonly windDirU?: number
    readonly windDirV?: number
    readonly windSpeedMs?: number
    readonly windGust?: number
    readonly burstEnergy?: number
    readonly sunVis?: number
    readonly hitT?: number
    readonly sunBlock?: number
    readonly overcast?: number
  } = {},
): { readonly gap: number; readonly fleck: number; readonly sunVis: number } {
  const hash128 = (ix: number, iy: number): number => {
    const wx = ix & 127
    const wy = iy & 127
    let h = (Math.imul(wx, 73856093) ^ Math.imul(wy, 83492791)) >>> 0
    h = Math.imul(h ^ (h >>> 13), 0x5bd1e995) >>> 0
    return ((h ^ (h >>> 15)) >>> 8) / 16777216
  }
  const noise128 = (px: number, py: number): number => {
    const ix = Math.floor(px)
    const iy = Math.floor(py)
    const fx = px - ix
    const fy = py - iy
    const ux = fx * fx * (3 - 2 * fx)
    const uy = fy * fy * (3 - 2 * fy)
    const a = hash128(ix, iy)
    const b = hash128(ix + 1, iy)
    const c = hash128(ix, iy + 1)
    const d = hash128(ix + 1, iy + 1)
    const ab = a + (b - a) * ux
    const cd = c + (d - c) * ux
    return ab + (cd - ab) * uy
  }
  const clamp = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x))
  const smoothstep = (e0: number, e1: number, x: number): number => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)
  }
  const windSpd = clamp(
    0.25 + (opts.windSpeedMs ?? 3.5) * 0.1 + (opts.windGust ?? 0.3) * 0.28 + (opts.burstEnergy ?? 0) * 0.4,
    0.2,
    1.5,
  )
  const waveA = Math.sin(windTime * 1.35 + uCells * 0.08590292 + vCells * 0.07363108)
  const waveB = Math.cos(windTime * 1.92 - uCells * 0.06135923 + vCells * 0.09817477)
  const wU = opts.windDirU ?? 0.84
  const wV = opts.windDirV ?? 0.54
  const wLen2 = wU * wU + wV * wV
  const invLen = wLen2 > 0.04 ? 1 / Math.sqrt(wLen2) : 0
  const swayDirU = wLen2 > 0.04 ? wU * invLen : 0.84
  const swayDirV = wLen2 > 0.04 ? wV * invLen : 0.54
  const uWind = uCells + swayDirU * (waveA * 0.95 * windSpd) - swayDirV * (waveB * 0.45 * windSpd)
  const vWind = vCells + swayDirV * (waveA * 0.95 * windSpd) + swayDirU * (waveB * 0.45 * windSpd)
  const nCoarse = noise128(uWind * 0.25, vWind * 0.25)
  const nFine = noise128(uWind * 0.5 + vWind * 0.25 + 17.3, -uWind * 0.25 + vWind * 0.5 + 9.1)
  const gap = clamp(((nCoarse * 0.62 + nFine * 0.38) - 0.5) * 1.18 + 0.5, 0, 1)
  const fleck = smoothstep(0.56, 0.86, gap)
  const sunVisIn = opts.sunVis ?? 0
  const hitT = opts.hitT ?? 120
  const sunBlock = opts.sunBlock ?? 65
  const overcast = opts.overcast ?? 0
  const distFade = smoothstep(800, 450, hitT)
  const heightFade = smoothstep(12, 22, sunBlock) * smoothstep(300, 240, sunBlock)
  const clearFade = 1 - overcast * 0.65
  const shadowFade = smoothstep(0.85, 0.25, sunVisIn)
  const lift = fleck * 0.58 * distFade * heightFade * clearFade * shadowFade
  return { gap, fleck, sunVis: clamp(sunVisIn + (1 - sunVisIn) * lift, 0, 1) }
}

/** Sunlight and sky: shadow-map taps, soft sun, micro-bevel normals, clouds, the physical sky and the wall steps the sky looks past. */
export function shadeSunSkyWgsl(world: ShaderWorldSpec, deps: ShadeCodeDeps, useF16: boolean): string {
  return /* wgsl */ `fn sunTileWord(L: u32, tile: u32) -> u32 {
  let wIdx = tile >> 5u;
  let v = select(g.sunLevel[L].drawn0, g.sunLevel[L].drawn1, wIdx >= 4u);
  let c = wIdx & 3u;
  return select(select(v.x, v.y, c == 1u), select(v.z, v.w, c == 3u), c >= 2u);
}
fn sunMapTap(L: u32, uvCenter: vec2f, atCenter: vec2i, centerTile: u32, dBase: f32, slopeTexel: vec2f, maxDd: f32, graded: bool, off: vec2f) -> vec2f {
  let wrap = vec2i(${deps.SUN_SIDE - 1});
  let at = (vec2i(floor(uvCenter + off)) + ${deps.SUN_SIDE}) & wrap;
  let tile = u32(at.x >> ${Math.log2(deps.SUN_TILE)}u) + ${deps.SUN_SIDE / deps.SUN_TILE}u * u32(at.y >> ${Math.log2(deps.SUN_TILE)}u);
  var useAt = at;
  if (tile != centerTile) {
    let word = sunTileWord(L, tile);
    if (((word >> (tile & 31u)) & 1u) == 0u) { useAt = atCenter; }
  }
  let r = textureLoad(sunMap, useAt, L, 0).r;
  // A texel tests its centre. On a reconstructed grade, using the
  // requested disk offset instead gives a different plane for each tap.
  let delta = select(off, off + 0.5 - fract(uvCenter + off), graded);
  let dd = clamp(dot(delta, slopeTexel), -maxDd, maxDd);
  let dTap = dBase + dd;
  let lit = step(r, dTap);
  let bDist = select(0.0, max(r - dTap, 0.0), r > dTap);
  return vec2f(lit, bDist);
}

// A street on a hill is terraces a cell high (the ground's posts every half metre, rounded to cells), and each
// riser shades the cell or two of tread below it when the sun comes from up the hill: dark lines across both lanes
// every metre or two on any grade (#704). The real street is one smooth slope, which the sun lights whole while it
// stands higher than the grade. So a tread that the sun's maps call shaded asks whether what is towards the sun is
// only the next terrace: the ground one cell higher, of the same stuff as the tread, with air over it, within the
// reach of that cell's shadow. A kerb (other stuff), a car, a wall or a stair two cells high is none of those and
// keeps its shadow. Asked only for treads already found shaded whose sunward-most blocker rises no more than two cells
// and a half over them (sunBlock; the probe itself refuses a step of two cells): a lit road, and a road in the shade of
// a building, a pole or a car, pay nothing.
fn terraceUpSun(c: vec3i, level: u32, stuff: u32) -> bool {
  let across = length(g.sun.xz);
  if (g.sun.y <= 0.0 || across < 1e-4) { return false; }
  let way = g.sun.xz / across;
  let reach = min(ceil(across / g.sun.y) + 1.0, 6.0);
  for (var k = 1.0; k <= reach; k += 1.0) {
    let o = vec2i(round(way * k));
    let next = c + vec3i(o.x, 1, o.y);
    let kind = kindNear(next, level);
    if (kind == 0u) { continue; }
    return (kind & 15u) == stuff && !solidNear(next + vec3i(0, 1, 0), level);
  }
  return false;
}

// How far (world units: 10 cm cells at the finest level) the sunward-most solid thing on the last sun line sunlitSoft
// read lies from the point it was asked about, along the sun; times the sun's height it is how far that thing rises
// over the point. A terrace rises a cell, a car or a wall or a stair two cells high more (terraceUpSun's gate).
var<private> sunBlock: f32 = 1e9;
var<private> sunBlockLevel: u32 = 0u;

fn sunlitSoft(p: vec3f, nFace: vec3f, level: u32, px: vec2i, v0Center: vec4u, graded: bool) -> f32 {
  let wrap = vec2i(${deps.SUN_SIDE - 1});
  let pU = dot(p, g.sunU);
  let pV = dot(p, g.sunV);
  let pS = dot(p, g.sun) + g.sunFar;
  let nU = dot(nFace, g.sunU);
  let nV = dot(nFace, g.sunV);
  let nS = dot(nFace, g.sun);
  let eU = dot(g.eye, g.sunU);
  let eV = dot(g.eye, g.sunV);
  for (var L = level; L < g.levels; L++) {
    let scale = g.level[L].scale;
    let proud = sunProud(nFace, scale / g.level[level].scale);
    let off = select(0.6, 0.0, proud > 0.0);
    let uv = vec2f(pU * scale + off * nU, pV * scale + off * nV);
    let eye = vec2f(eU * scale, eV * scale);
    if (any(abs(uv - eye) > vec2f(${deps.SUN_AROUND * deps.SUN_TILE - 2}.0))) { continue; }
    let uvBase = uv + g.sunLevel[L].base;
    let at = (vec2i(floor(uvBase)) + ${deps.SUN_SIDE}) & wrap;
    let tile = u32(at.x >> ${Math.log2(deps.SUN_TILE)}u) + ${deps.SUN_SIDE / deps.SUN_TILE}u * u32(at.y >> ${Math.log2(deps.SUN_TILE)}u);
    let word = sunTileWord(L, tile);
    if (((word >> (tile & 31u)) & 1u) == 0u) { continue; }
    let texel = 1.0 / scale;
    let d = pS + select(0.6 * nS + 0.35, proud / max(nS, 0.05), proud > 0.0) * texel;
    // (A flat top follows its plane too: under a sun lower than 31 degrees a texel's step along it is more than the offset, and
    // roofs and squares shaded themselves in lines.)
    let slope = select(vec2f(0.0), vec2f(nU, nV) * (-texel / max(nS, 0.05)), proud > 0.0 || graded || nFace.y > 0.5);
    let between = uvBase - 0.5;
    let low = vec2i(floor(between)) + ${deps.SUN_SIDE};
    let f = fract(between);
    let d00 = d - dot(slope, f);
    let d10 = d00 + slope.x;
    let d01 = d00 + slope.y;
    let d11 = d10 + slope.y;
    if ((SHADE_CUT & 8192u) != 0u) { tally += 4u; }
    let r00 = textureLoad(sunMap, low & wrap, L, 0).r;
    let r10 = textureLoad(sunMap, (low + vec2i(1, 0)) & wrap, L, 0).r;
    let r01 = textureLoad(sunMap, (low + vec2i(0, 1)) & wrap, L, 0).r;
    let r11 = textureLoad(sunMap, (low + vec2i(1, 1)) & wrap, L, 0).r;
    sunBlock = max(max(r00 - d00, r10 - d10), max(r01 - d01, r11 - d11));
    sunBlockLevel = L;
${world.options.fineSun ? `    if (((((bitcast<u32>(r00) & u32(d00 < r00)) | (bitcast<u32>(r10) & u32(d10 < r10)) | (bitcast<u32>(r01) & u32(d01 < r01)) | (bitcast<u32>(r11) & u32(d11 < r11)))) & 1u) != 0u) { return -2.0; }\n` : ''}    let s00 = step(r00, d00);
    let s10 = step(r10, d10);
    let s01 = step(r01, d01);
    let s11 = step(r11, d11);
    let baseVis = mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
    // Night moonlight is 8% intensity (MOON_DIRECT): return after updating sunBlock so terraceUpSun stays intact while skipping 12 Vogel/edge loads (#1797).
    if (L > 2u || (SHADE_CUT & 256u) != 0u || g.day <= 0.01) { return baseVis; }

    if ((SHADE_CUT & 8192u) != 0u) { tally += 4u; }
    let invNds = -texel / max(nS, 0.18);
    let slopeTexel = select(vec2f(nU * invNds, nV * invNds), slope, proud > 0.0 || graded);
    let maxDd = 6.0 * texel;

    // Coarse diamond probe at +-3.0 texels detects penumbra zones while fast-exiting deep lit/umbra regions.
    // When all 4 +-3 texel neighbors lie inside the already-validated sun tile (~66% of pixels), skip floor/sunTileWord (#2855).
    var c0 = vec2f(0.0);
    var c1 = vec2f(0.0);
    var c2 = vec2f(0.0);
    var c3 = vec2f(0.0);
    let tileMask = ${deps.SUN_TILE - 1};
    let inTileX = (at.x & tileMask) >= 3 && (at.x & tileMask) <= ${deps.SUN_TILE - 4};
    let inTileY = (at.y & tileMask) >= 3 && (at.y & tileMask) <= ${deps.SUN_TILE - 4};
    if (inTileX && inTileY) {
      let gOff = select(vec2f(0.0), vec2f(0.5) - fract(uvBase), graded);
      let dOffX = clamp(dot(vec2f(3.0, 0.0) + gOff, slopeTexel), -maxDd, maxDd);
      let dOffNX = clamp(dot(vec2f(-3.0, 0.0) + gOff, slopeTexel), -maxDd, maxDd);
      let dOffY = clamp(dot(vec2f(0.0, 3.0) + gOff, slopeTexel), -maxDd, maxDd);
      let dOffNY = clamp(dot(vec2f(0.0, -3.0) + gOff, slopeTexel), -maxDd, maxDd);
      let rC0 = textureLoad(sunMap, at + vec2i(3, 0), L, 0).r;
      let rC1 = textureLoad(sunMap, at + vec2i(-3, 0), L, 0).r;
      let rC2 = textureLoad(sunMap, at + vec2i(0, 3), L, 0).r;
      let rC3 = textureLoad(sunMap, at + vec2i(0, -3), L, 0).r;
      let dC0 = d + dOffX;
      let dC1 = d + dOffNX;
      let dC2 = d + dOffY;
      let dC3 = d + dOffNY;
      c0 = vec2f(step(rC0, dC0), max(rC0 - dC0, 0.0));
      c1 = vec2f(step(rC1, dC1), max(rC1 - dC1, 0.0));
      c2 = vec2f(step(rC2, dC2), max(rC2 - dC2, 0.0));
      c3 = vec2f(step(rC3, dC3), max(rC3 - dC3, 0.0));
    } else {
      c0 = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, graded, vec2f(3.0, 0.0));
      c1 = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, graded, vec2f(-3.0, 0.0));
      c2 = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, graded, vec2f(0.0, 3.0));
      c3 = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, graded, vec2f(0.0, -3.0));
    }
    let coarseLit = c0.x + c1.x + c2.x + c3.x;
    if (baseVis >= 0.999 && coarseLit >= 3.99) { return 1.0; }
    if (baseVis <= 0.001 && coarseLit <= 0.01) { return 0.0; }

    // Blocker-distance estimation from occluded base + coarse taps.
    var bSum = c0.y + c1.y + c2.y + c3.y;
    var bCnt = (1.0 - c0.x) + (1.0 - c1.x) + (1.0 - c2.x) + (1.0 - c3.x);
    if (r00 > d00) { bSum += r00 - d00; bCnt += 1.0; }
    if (r10 > d10) { bSum += r10 - d10; bCnt += 1.0; }
    if (r01 > d01) { bSum += r01 - d01; bCnt += 1.0; }
    if (r11 > d11) { bSum += r11 - d11; bCnt += 1.0; }
    let avgBlocker = bSum / max(bCnt, 1.0);
    var penR = clamp(avgBlocker * 0.024 * scale, 0.65, 5.2);

    // visSurfTag edge-aware clamp: keep penumbras crisp along plane boundaries & thin walls so shadows never bleed across.
    let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
    let eL = sameVoxelPlane(v0Center, textureLoad(vis0Tex, clamp(px + vec2i(-1, 0), vec2i(0), maxFull), 0));
    let eR = sameVoxelPlane(v0Center, textureLoad(vis0Tex, clamp(px + vec2i(1, 0), vec2i(0), maxFull), 0));
    let eU = sameVoxelPlane(v0Center, textureLoad(vis0Tex, clamp(px + vec2i(0, -1), vec2i(0), maxFull), 0));
    let eD = sameVoxelPlane(v0Center, textureLoad(vis0Tex, clamp(px + vec2i(0, 1), vec2i(0), maxFull), 0));
    let onPlane = min(min(eL, eR), min(eU, eD));
    penR *= mix(0.32, 1.0, onPlane);

    // 8-tap golden-angle Vogel disk PCF weighted smoothly with continuous bilinear center tap.
    if ((SHADE_CUT & 8192u) != 0u) { tally += 8u; }
    let wBase = mix(2.2, 0.75, smoothstep(0.75, 2.4, penR));
    var sumLit = baseVis * wBase;
    var sumW = wBase;
    for (var k = 0; k < 8; k++) {
      let off = SUN_VOGEL_8[k] * penR;
      let tap = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, graded, off);
      // Downweight shallow self-shadow taps on offset probes when center is lit to prevent thin-wall leak.
      let thinGuard = select(1.0, 0.25, tap.x < 0.5 && baseVis > 0.75 && tap.y < 1.2 * texel);
      sumLit += tap.x * thinGuard;
      sumW += thinGuard;
    }
    return clamp(sumLit / max(sumW, 1e-4), 0.0, 1.0);
  }
  return -1.0;
}

// Period-128 integer lattice hash for world-locked dappled leaf shadows (#2647).
// Period 128 divides both SUN_SIDE=512 (512 * 0.25 = 128) and SUN_SIDE=1024 (1024 * 0.25 = 256),
// so adding g.sunLevel[0].base stays continuous across 64-cell anchor hops and toroidal wraps.
fn canopyDappleHash(c: vec2i) -> f32 {
  let w = vec2u(c & vec2i(127));
  var h = (w.x * 73856093u) ^ (w.y * 83492791u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) * (1.0 / 16777216.0);
}

fn canopyDappleNoise(p: vec2f) -> f32 {
  let i0 = vec2i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = canopyDappleHash(i0);
  let b = canopyDappleHash(i0 + vec2i(1, 0));
  let c = canopyDappleHash(i0 + vec2i(0, 1));
  let d = canopyDappleHash(i0 + vec2i(1, 1));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Wind-synced dappled leaf shadows cast by foliage canopies onto sidewalks, roads, dirt and grass (#2647).
// Strictly single-exit for fast Apple Silicon Metal compilation; probes at most 2 cells via kindNear
// and applies ONLY when the sun-map blocker is genuine foliage ((bKind & 15u) == 13u && (bKind & 128u) == 0u),
// leaving buildings, poles, awnings, cars, and dynamic trunk shadow boxes untouched.
fn canopyLeafDapple(p: vec3f, nFace: vec3f, level: u32, lvCells: vec3i, sunVis: f32, hitT: f32, stuff: u32) -> f32 {
  var outVis = sunVis;
  let isGround = stuff == 1u || stuff == 3u || stuff == 4u || stuff == 6u || stuff == 7u;
  if (isGround && g.day > 0.05 && g.sun.y > 0.08 && abs(nFace.y) > 0.5 && nFace.y > 0.0
      && sunVis < 0.85 && hitT < 800.0 && sunBlock > 12.0 && sunBlock < 300.0 && (SHADE_CUT & 256u) == 0u) {
    let maxL = max(g.levels, 1u) - 1u;
    let sbL = min(sunBlockLevel, maxL);
    let texel = 1.0 / g.level[sbL].scale;
    // Exact sunMap ray exit minus 0.5 texel lands inside the sunward-most blocker cell (matching sunlitSoft's 0.6*nFace + 0.35 bias).
    let bp = p + nFace * (0.6 * texel) + g.sun * (sunBlock - 0.15 * texel);
    let capL = min(2u, maxL);
    var probeL = min(max(level, sbL), capL);
    var lv = g.level[probeL];
    var rel = (bp - lv.boxMin) * lv.scale;
    if ((any(rel < vec3f(0.0)) || any(rel >= lv.boxSize)) && probeL < capL) {
      probeL += 1u;
      lv = g.level[probeL];
      rel = (bp - lv.boxMin) * lv.scale;
    }
    var bKind = kindNear(vec3i(floor(rel)), probeL);
    if (bKind == 0u) {
      // On curved crown edges, sunBlock = max(r00..r11) can sit 1-2 texels above the center ray's exit: step back into the crown.
      let bpBack = bp - g.sun * (1.5 * texel);
      bKind = kindNear(vec3i(floor((bpBack - lv.boxMin) * lv.scale)), probeL);
    }
    // Strictly foliage LEAVES (13u) and never polished awning cloth (bit 128u), buildings, poles, or cars.
    if ((bKind & 15u) == 13u && (bKind & 128u) == 0u) {
      // World-locked sun-perpendicular plane coordinates (in 10 cm cells, wrapped mod SUN_SIDE via f64 CPU sunLevel[0].base).
      let uv = vec2f(dot(bp, g.sunU), dot(bp, g.sunV)) + g.sunLevel[0].base;
      let windTime = shadeExtra.windState.x;
      let windSpd = clamp(0.25 + shadeExtra.windInfo.z * 0.10 + shadeExtra.windInfo.w * 0.28 + shadeExtra.windState.z * 0.40, 0.20, 1.50);
      // Spatial frequencies are exact multiples of 2*PI / 512 so toroidal wraps are seamless.
      let waveA = sin(windTime * 1.35 + uv.x * 0.08590292 + uv.y * 0.07363108);
      let waveB = cos(windTime * 1.92 - uv.x * 0.06135923 + uv.y * 0.09817477);
      let windDir3 = vec3f(shadeExtra.windInfo.x, 0.0, shadeExtra.windInfo.y);
      let wU = dot(windDir3, g.sunU);
      let wV = dot(windDir3, g.sunV);
      let wLen2 = wU * wU + wV * wV;
      let swayDir = select(vec2f(0.84, 0.54), vec2f(wU, wV) * inverseSqrt(max(wLen2, 1e-4)), wLen2 > 0.04);
      let swayCross = vec2f(-swayDir.y, swayDir.x);
      let uvWind = uv + swayDir * (waveA * 0.95 * windSpd) + swayCross * (waveB * 0.45 * windSpd);

      // Two-octave organic leaf-gap pattern: 40 cm primary clusters + 26.6-deg rotated 18 cm leaf gaps.
      // Both lattices map 512-cell shifts to exact multiples of 128 (zero anchor-hop seams).
      let nCoarse = canopyDappleNoise(uvWind * 0.25);
      let uvFine = vec2f(uvWind.x * 0.50 + uvWind.y * 0.25, -uvWind.x * 0.25 + uvWind.y * 0.50) + vec2f(17.3, 9.1);
      let nFine = canopyDappleNoise(uvFine);
      let gap = clamp(((nCoarse * 0.62 + nFine * 0.38) - 0.5) * 1.18 + 0.5, 0.0, 1.0);
      let fleck = smoothstep(0.56, 0.86, gap);

      let distFade = smoothstep(800.0, 450.0, hitT);
      let heightFade = smoothstep(12.0, 22.0, sunBlock) * smoothstep(300.0, 240.0, sunBlock);
      let clearFade = 1.0 - shadeExtra.skyOvercast.x * 0.65;
      let shadowFade = smoothstep(0.85, 0.25, sunVis);
      let lift = fleck * 0.58 * distFade * heightFade * clearFade * shadowFade;
      outVis = clamp(sunVis + (1.0 - sunVis) * lift, 0.0, 1.0);
    }
  }
  return outVis;
}

// Material-aware analytic sub-cell micro-bevel chamfer normal perturbation (#601, #1560).
// Smoothly widens and fades against pixel footprint (wide) so far edges never shimmer.
// When v2Bevel is false (?bricksurf=0), matches the baseline uniform 0.16-cell / 0.56 bevel exactly.
fn microBevelNormal(n: vec3f, rd: vec3f, cellLocal: vec3i, level: u32, qc: vec3f, wide: f32, stuff: u32, v2Bevel: bool) -> vec3f {
  let bevelFade = select(smoothstep(2.0, 6.0, wide), smoothstep(1.6, 5.5, wide), v2Bevel);
  var bn = n;
  if (bevelFade > 0.001) {
    // Material-calibrated chamfer width (in cell fractions, 1 cell = 10 cm) and strength:
    // metal = crisp machined bevel; brick/stone = worn masonry arris; concrete = cast chamfer; wood/plaster = clean trim.
    var effW = 0.16;
    var str = 0.56 * bevelFade;
    if (v2Bevel) {
      var baseW = 0.14;
      var baseStr = 0.52;
      if (stuff == 12u) { baseW = 0.11; baseStr = 0.72; }
      else if (stuff == 8u || stuff == 2u) { baseW = 0.17; baseStr = 0.58; }
      else if (stuff == 7u) { baseW = 0.14; baseStr = 0.54; }
      else if (stuff == 10u || stuff == 9u || stuff == 14u) { baseW = 0.13; baseStr = 0.46; }
      // Anti-alias chamfer width against screen pixel footprint to prevent sub-pixel edge shimmer.
      effW = max(baseW, min(0.28, 0.85 / max(wide, 1.0)));
      str = baseStr * (baseW / effW) * bevelFade;
    }

    var uAxis = vec3i(1, 0, 0);
    var vAxis = vec3i(0, 0, 1);
    if (abs(n.x) > 0.5) { uAxis = vec3i(0, 1, 0); vAxis = vec3i(0, 0, 1); }
    else if (abs(n.z) > 0.5) { uAxis = vec3i(1, 0, 0); vAxis = vec3i(0, 1, 0); }
    let fu = clamp(dot(qc, vec3f(uAxis)), 0.0, 1.0);
    let fv = clamp(dot(qc, vec3f(vAxis)), 0.0, 1.0);
    let du = min(fu, 1.0 - fu);
    let dv = min(fv, 1.0 - fv);
    if (du < effW || dv < effW) {
      let nInt = vec3i(round(n));
      var tilt = vec3f(0.0);
      if (du < effW) {
        let su = select(-1, 1, fu >= 0.5);
        let dirU = uAxis * su;
        if (!solidNear(cellLocal + dirU, level) && !solidNear(cellLocal + dirU + nInt, level)) {
          let t = 1.0 - smoothstep(0.0, effW, du);
          let s = t * t * (3.0 - 2.0 * t);
          tilt += vec3f(dirU) * (s * str);
        }
      }
      if (dv < effW) {
        let sv = select(-1, 1, fv >= 0.5);
        let dirV = vAxis * sv;
        if (!solidNear(cellLocal + dirV, level) && !solidNear(cellLocal + dirV + nInt, level)) {
          let t = 1.0 - smoothstep(0.0, effW, dv);
          let s = t * t * (3.0 - 2.0 * t);
          tilt += vec3f(dirV) * (s * str);
        }
      }
      if (dot(tilt, tilt) > 1e-6) {
        var cand = normalize(n + tilt);
        let ndv = dot(cand, -rd);
        if (ndv < 0.06) {
          let baseNdv = dot(n, -rd);
          let fracKeep = clamp((baseNdv - 0.06) / max(baseNdv - ndv, 1e-4), 0.0, 1.0);
          cand = normalize(mix(n, cand, fracKeep));
        }
        bn = cand;
      }
    }
  }
  return bn;
}

// Shared cell-thickness traversal along sun direction for backlit foliage canopy & fabric awning SSS (#601).
// Returns traversed cell count in [1..maxSteps] if exiting into open air, or -1.0 if blocked by opaque/thick geometry.
fn cellThickness(cellLocal: vec3i, dir: vec3f, level: u32, wantStuff: u32, maxSteps: i32) -> f32 {
  var thick = -1.0;
  for (var step = 1; step <= maxSteps; step++) {
    let probe = cellLocal + vec3i(round(dir * f32(step)));
    let kv = kindNear(probe, level);
    if (kv == 0u) {
      thick = f32(step);
      break;
    }
    if ((kv & 15u) != wantStuff) {
      thick = -1.0;
      break;
    }
  }
  return thick;
}

fn cloud(p: vec2f) -> f32 {
  var q = p;
  var sum = 0.0;
  var weight = 0.5;
  for (var o = 0; o < 4; o++) {
    sum += noise2(q) * weight;
    q = q * 2.03 + vec2f(17.3, 9.1);
    weight *= 0.5;
  }
  return sum;
}
${SKY_BASE_PHYS_WGSL}
// Style C Bay water sky reflection (#1159): matches march-trace's reflSkyWaterBasePhys so open Bay water has
// zero step seam at the reflection trace cutoff and split/inline paths agree.
fn skyWaterBasePhys(rd: vec3f) -> vec3f {
  let liftRd = normalize(vec3f(rd.x, max(rd.y, 0.14), rd.z));
  let analytic = skyBaseRaw(liftRd) * g.skyGain.y * 0.90;
  let lutBlend = shadeExtra.atmoInfo.x;
  if (lutBlend <= 0.001) { return analytic; }
  let physSun = shadeExtra.skySunDir.xyz;
  let expo = shadeExtra.skyExposures.y * 0.90;
  var phys = sampleSkyView(liftRd, physSun) * expo;
  phys = phys / (vec3f(1.0) + max(phys - vec3f(2.2), vec3f(0.0)) * 0.38);
  let dayFade = shadeExtra.skyOvercast.w;
  let lum = dot(phys, vec3f(0.2126, 0.7152, 0.0722));
  phys = mix(phys, vec3f(lum * 0.80, lum * 1.02, lum * 1.14), 0.24 * dayFade);
  let ov = shadeExtra.skyOvercast.x;
  if (ov > 0.001) {
    let grey = mix(vec3f(0.022, 0.028, 0.044), vec3f(0.50, 0.57, 0.67), dayFade);
    phys = mix(phys, mix(vec3f(lum), grey, 0.78), ov * 0.90);
  }
  let up = clamp(liftRd.y, 0.0, 1.0);
  let nightFloor = mix(vec3f(0.020, 0.030, 0.054), vec3f(0.004, 0.007, 0.020), pow(up, 0.55));
  phys = max(phys, nightFloor * (1.0 - dayFade * 0.92));
  return mix(analytic, phys, lutBlend);
}

// Analytical backlit translucent magenta V-wall cyclorama standing on the podium floor in nfs-neon (garage ref B).
// Evaluates cleanly BOTH above and below the horizon so the wall reaches y = 0.0 seamlessly with zero mid-air cutoff!
fn evalNeonVWall(ro: vec3f, rd: vec3f, maxT: f32) -> vec4f {
  if (tubeLights.header.y <= 0.5 || tubeLights.header.x < 8.0) { return vec4f(0.0); }
  if (tubeLights.tubes[0].col.r <= 0.85 || tubeLights.tubes[0].col.b <= 0.30 || tubeLights.tubes[0].col.g >= 0.25) { return vec4f(0.0); }
  if (rd.x <= 0.05) { return vec4f(0.0); }
  let sc = tubeLights.stage.xyz;
  let tWall = (sc.x + 38.0 - ro.x) / rd.x;
  if (tWall <= 0.0 || tWall >= maxT) { return vec4f(0.0); }
  let wp = ro + rd * tWall - sc;
  if (wp.y < 0.0 || wp.y > 76.0) { return vec4f(0.0); }
  // Inner backlit V-portal + right outer backlit translucent cyclorama panel, both grounded cleanly at wp.y = 0.0!
  let vCenter = abs(wp.z - 1.0) - wp.y * 0.69;
  let vInner = smoothstep(2.0, -3.0, vCenter) * smoothstep(0.0, 5.0, wp.y);
  let vRight = smoothstep(28.0, 38.0, wp.z - wp.y * 0.24) * smoothstep(0.0, 3.0, wp.y);
  let panelGlow = clamp(vInner * 0.72 + vRight * 0.72, 0.0, 0.94);
  if (panelGlow <= 0.002) { return vec4f(0.0); }
  let neonGain = select(1.0, wbKnobs.lighting1.w, wbKnobs.fx1.y > 0.5);
  let col = vec3f(1.58, 0.22, 0.62) * (panelGlow * (0.48 + 0.52 * smoothstep(0.0, 38.0, wp.y)) * neonGain);
  return vec4f(col, 1.0);
}

fn sky(rd: vec3f, cloudWeight: f32) -> vec3f {
  ${useF16 ? 'var col = vec3<f16>(min(max(skyBasePhys(rd), vec3f(0.0)), vec3f(60000.0)));' : 'var col = skyBasePhys(rd);'}
  let toward = max(dot(rd, g.sun), 0.0);
  if (g.day > 0.0) {
    let haloScale = mix(1.0, mix(0.26, 0.12, g.low), shadeExtra.atmoInfo.x);
    let discScale = mix(1.0, mix(0.55, 0.22, g.low), shadeExtra.atmoInfo.x);
    let horizonBand = 1.0 - smoothstep(0.02, 0.36, max(rd.y, 0.0));
    let goldenAureole = pow(toward, 10.0) * 0.20 * g.low * (1.0 - shadeExtra.skyOvercast.x) * horizonBand;
    let sunGlow = min((g.lightSun.rgb * (pow(toward, 900.0) * g.cloudTintSun.a * discScale + pow(toward, 60.0) * 0.35 * haloScale) + g.lightSun.rgb * vec3f(1.06, 0.85, 0.58) * goldenAureole) * g.day, vec3f(60000.0));
    ${useF16 ? 'col += vec3<f16>(sunGlow);' : 'col += sunGlow;'}
  }
  let moonVis = shadeExtra.gtaoInfo.w;
  if (g.day < 1.0 && g.moon.w >= 0.0 && moonVis > 0.0) {
    let r = (1.0 + g.air.w) * (1.0 + g.air.w);
    var disc = smoothstep(1.0 - 0.00025 * r, 1.0 - 0.0002 * r, toward);
    var halo = pow(toward, 400.0 / r) * 0.06;
    if (g.moon.w > 0.0) {
      let across = (rd - g.sun * toward) / (0.02 * (1.0 + g.air.w));
      let n = across - g.sun * sqrt(max(0.0, 1.0 - dot(across, across)));
      disc *= mix(0.05, 1.0, smoothstep(-0.04, 0.04, dot(n, g.moon.xyz)));
      halo *= 0.5 - 0.5 * dot(g.sun, g.moon.xyz);
    }
    let moonAdd = vec3f(0.8, 0.86, 1.0) * (disc * 0.9 + halo) * (1.0 - g.day) * moonVis;
    ${useF16 ? 'col += vec3<f16>(moonAdd);' : 'col += moonAdd;'}
  }
  if (g.day < 0.98 && rd.y > 0.0) {
    let cell = rd * 220.0;
    let square = vec3i(floor(cell));
    var star = hash3i(square, 19u);
    if (star > 0.9965) { star *= 1.0 - smoothstep(0.6, 1.4, length(cell - normalize(vec3f(square) + 0.5) * 220.0) / (220.0 * g.pixel)); }
    let starAdd = vec3f(0.9, 0.93, 1.0) * smoothstep(0.9965, 1.0, star) * (1.0 - g.day) * smoothstep(0.02, 0.3, rd.y) * 0.9 * clamp(1.0 - (g.skyZenith.g - 0.012) * 40.0, 0.0, 1.0);
    ${useF16 ? 'col += vec3<f16>(starAdd);' : 'col += starAdd;'}
  }
  // A storm by night is seen by the town under it: broad bellies of one steel blue, lighter where the deck is thin.
  // The sky's own colour is shaped, so nothing here lights the street.
  let storm = g.weather.x * clamp(1.0 - g.day / 0.35, 0.0, 1.0);
  if (storm > 0.01 && rd.y > 0.0) {
    let eye = shadeExtra.anchorInfo.xyz + g.eye;
    let at = (eye.xz + rd.xz * ((9000.0 - eye.y) / (rd.y + 0.10))) / 9000.0 + vec2f(g.time * 0.006, g.time * 0.002);
    // (Two octaves bend the deck as well as four; 0.094 is the mean of the two left out.)
    let bent = at * 0.6 + vec2f(4.1, 8.7);
    let body = cloud(at + 0.35 * (0.094 + 0.5 * noise2(bent) + 0.25 * noise2(bent * 2.03 + vec2f(17.3, 9.1))));
    let shape = mix(1.0, mix(0.45, 2.1, smoothstep(0.30, 0.68, body)), storm * smoothstep(0.0, 0.12, rd.y));
    ${useF16 ? 'col *= vec3<f16>(shape * stormSky(rd.y));' : 'col *= shape * stormSky(rd.y);'}
  } else if (g.air.y > 0.001 && cloudWeight > 0.001 && rd.y > 0.015) {
    // The 2D cloud deck is fixed to the world, not the march's 64-cell corner (#407).
    let eye = shadeExtra.anchorInfo.xyz + g.eye;
    let far = (15000.0 - eye.y) / rd.y;
    let at = (eye.xz + rd.xz * far) / 9000.0 + vec2f(g.time * 0.004, g.time * 0.0015);
    let thick = cloud(at);
    // Soften reflected legacy clouds when volumetric clouds drive the primary sky so glass reflections
    // harmonize naturally without harsh 2D cloud band cutouts.
    let softReflect = shadeExtra.atmoInfo.y > 0.5;
    let cover = smoothstep(select(0.45, 0.40, softReflect), select(0.64, 0.74, softReflect), thick) * smoothstep(0.015, 0.16, rd.y) * g.air.y;
    if (cover > 0.0) {
      var body = mix(vec3f(1.0, 0.98, 0.94), vec3f(0.6, 0.65, 0.76), smoothstep(0.54, 0.78, thick));
      if (g.low > 0.0 || g.day < 1.0) { body *= mix(g.cloudTint.rgb, g.cloudTintSun.rgb, toward); }
      let cloudCol = min(body * mix(1.25, 1.85, g.day), vec3f(60000.0));
      ${useF16 ? 'col = mix(col, vec3<f16>(cloudCol), f16(cover * 0.92 * cloudWeight));' : 'col = mix(col, cloudCol, cover * 0.92 * cloudWeight);'}
    }
  }
  if (USE_STUDIO_PODIUM) {
    let studioDark = tubeLights.header.y;
    if (studioDark > 0.001) {
      var darkSky = vec3f(0.0002, 0.0003, 0.0005);
      let vw = evalNeonVWall(g.eye, rd, 1e9);
      darkSky += vw.rgb;
      return mix(vec3f(col), darkSky, studioDark);
    }
  }
  return vec3f(col);
}

// A wall askew to the cells is steps: long faces that look one way, and where it steps a riser a cell or two wide
// that looks another. Lit a face at a time, a riser takes the sun its wall does not, and a tower turned nine degrees
// from the grid was striped down its height (the Pyramid from Columbus Ave, #255). This is the way the wall looks
// that the face n of the cell c is a step in: the way the riser's open end looks, where the riser is one cell wide or
// two and the wall's face goes on behind that end for longer than the riser is wide. A wall's own corner (both
// faces go on) and a post or a fin (neither does) are lit as they stand.
fn stepWall(c: vec3i, n: vec3i, L: u32) -> vec3i {
  let t = vec3i(n.z, 0, n.x);
  let a = c + t;
  let b = c - t;
  let openA = !solidNear(a, L);
  let openB = !solidNear(b, L);
  var outA = false;
  var outB = false;
  if (!openA && !openB) { outA = solidNear(a + n, L); outB = solidNear(b + n, L); }
  // The riser's cell at its open end, the way that end looks, and how wide the riser is.
  var end = c;
  var n2 = t;
  var wide = 1;
  if (openA != openB) {
    n2 = select(-t, t, openA);
    if (solidNear(c - n2, L) && !solidNear(c - n2 + n, L)) {
      if (solidNear(c - n2 * 2, L) && !solidNear(c - n2 * 2 + n, L)) { return n; }
      wide = 2;
    }
  } else {
    // The inner cell of a riser two wide: the wall steps out on one side of it, and two cells the other way is open.
    if (openA || outA == outB) { return n; }
    n2 = select(t, -t, outA);
    if (solidNear(c + n2 * 2, L)) { return n; }
    end = c + n2;
    wide = 2;
  }
  for (var k = 1; k <= wide; k++) {
    if (!solidNear(end - n * k, L) || solidNear(end - n * k + n2, L)) { return n; }
  }
  return n2;
}

fn worldSolid(q: vec3f) -> bool {
  let lv1 = g.level[1];
  let rel1 = (q - lv1.boxMin) * lv1.scale;
  if (all(rel1 >= vec3f(0.0)) && all(rel1 < lv1.boxSize)) { return solidAt(vec3i(floor(rel1)), 1u); }
  return false;
}
fn worldClear(p: vec3f, n: vec3f, lPos: vec3f) -> f32 {
  let a = p + n * 2.5 + vec3f(0.0, 2.5, 0.0);
  let b = lPos + vec3f(0.0, 1.5, 0.0);
  var vis = 1.0;
  if (worldSolid(mix(a, b, 0.36))) { vis -= 0.7; }
  if (worldSolid(mix(a, b, 0.68))) { vis -= 0.7; }
  return max(vis, 0.0);
}
${localLightsEval({ withOcclusion: true, withWet: true })}
${NIGHT_SURFACE_WGSL}

${WET_LAMP_WGSL}

// 512-light 3D frustum-clustered local-light evaluator using unified GGX + multiscattering PBR,
// unified attenuation/spot cone, and separated diffuse/specular HDR compression (#1492).
// (lights.ts scales cluster radiance by dHalf^2 and stores dHalf in extra.x, shadow in extra.y, focus in extra.w).
`
}
