// The sky column and rain puddles the traces read (#1603: split from march-trace.ts).
import { SURFACE_WETNESS_WGSL } from '../material/wetness.ts'
import { ROAD_WATER } from '../road-runoff.ts'

/**
 * Shared WGSL helpers for physically dry rain shadows (vertical 64-tree sky visibility),
 * world-locked rainwater puddles + animated concentric raindrop ripples on upward horizontal faces (`faceIdx == 3`),
 * and 2x2 Bayer / R2-rotated GGX microfacet reflection lobe sampling (#601).
 * Shared between `reflCode` (`march-trace.ts`) and `shadeCode` (`march-shade.ts`) so one rule owns both paths.
 */
export const SKY_COLUMN = /* wgsl */ `
fn verticalSkyColumn(p: vec3f, level0: u32) -> f32 {
  var vis = 1.0;
  var L = level0;
  let maxL = min(g.levels, 3u);
  var yOff = 0.25 / g.level[min(level0, g.levels - 1u)].scale;
  for (var iter = 0u; iter < 28u; iter++) {
    if (L >= maxL || yOff >= 320.0) { break; }
    let lvScale = g.level[L].scale;
    let lvBoxMin = g.level[L].boxMin;
    let pTest = vec3f(p.x, p.y + yOff, p.z);
    let q = (pTest - lvBoxMin) * lvScale;
    let c = vec3i(floor(q));
    if (any(c < vec3i(0)) || any(c >= vec3i(g.level[L].boxSize))) {
      L += 1u;
      continue;
    }
    let kSec = c >> vec3u(6u);
    let lg = levelGrid(L);
    let w = wrapSec(vec3u(kSec), g.level[L].wrap, lg);
    let base = levelBase(L);
    let roofTop = bitcast<i32>(top[base + levelRoofs(L) + w.x + lg.x * w.z]) - g.level[L].cells.y;
    if (c.y >= roofTop) {
      L += 1u;
      continue;
    }
    let sup = w >> vec3u(2u);
    let at = base + levelSlots(L) + 2u * (sup.x + (lg.x >> 2u) * (sup.z + (lg.z >> 2u) * sup.y));
    let supLo = top[at];
    let supHi = top[at + 1u];
    var nextCellY = (kSec.y + 1) * 64;
    if ((supLo | supHi) == 0u) {
      let supY = (kSec.y - i32(w.y & 3u) + 4) * 64;
      nextCellY = max(nextCellY, supY);
    } else if (has(supLo, supHi, (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) {
      let entry = top[base + w.x + lg.x * (w.z + lg.z * w.y)];
      if ((entry & UNIFORM) != 0u) {
        let st = entry & 15u;
        if (st != 0u) {
          if (st == 13u) { vis = min(vis, 0.18); }
          else { vis = 0.0; break; }
        }
      } else {
        let rootLo = pool[entry];
        let rootHi = pool[entry + 1u];
        let rootChild = entry + (pool[entry + 2u] & 0xfffffu);
        let kMid = c >> vec3u(4u);
        let cm = vec3u(kMid) & vec3u(3u);
        let mbit = cm.x + 4u * cm.z + 16u * cm.y;
        nextCellY = (kMid.y + 1) * 16;
        if (has(rootLo, rootHi, mbit)) {
          let mNode = rootChild + 4u * before(rootLo, rootHi, mbit);
          let mInfo = pool[mNode + 3u];
          if ((mInfo & UNIFORM) != 0u) {
            let st = mInfo & 15u;
            if (st != 0u) {
              if (st == 13u) { vis = min(vis, 0.18); }
              else { vis = 0.0; break; }
            }
          } else {
            let midLo = pool[mNode];
            let midHi = pool[mNode + 1u];
            let midChild = entry + (pool[mNode + 2u] & 0xfffffu);
            let kLeaf = c >> vec3u(2u);
            let cl = vec3u(kLeaf) & vec3u(3u);
            let lbit = cl.x + 4u * cl.z + 16u * cl.y;
            nextCellY = (kLeaf.y + 1) * 4;
            if (has(midLo, midHi, lbit)) {
              let lNode = leafNode(midChild, before(midLo, midHi, lbit));
              let lInfo = pool[lNode + 3u];
              if ((lInfo & UNIFORM) != 0u) {
                let st = lInfo & 15u;
                if (st != 0u) {
                  if (st == 13u) { vis = min(vis, 0.18); }
                  else { vis = 0.0; break; }
                }
              } else {
                let leafLo = pool[lNode];
                let leafHi = pool[lNode + 1u];
                let ccx = u32(c.x) & 3u;
                let ccz = u32(c.z) & 3u;
                var hitSolid = false;
                for (var cy = u32(c.y) & 3u; cy < 4u; cy++) {
                  let cbit = ccx + 4u * ccz + 16u * cy;
                  if (has(leafLo, leafHi, cbit)) {
                    if (leafOpaque(lInfo)) { vis = 0.0; hitSolid = true; break; }
                    let kv = pagedKind(lNode, cbit);
                    let st = kv & 15u;
                    if (st == 13u) { vis = min(vis, 0.18); }
                    else if (st != 0u) { vis = 0.0; hitSolid = true; break; }
                  }
                }
                if (hitSolid) { break; }
              }
            }
          }
        }
      }
    }
    let invScale = 1.0 / lvScale;
    let jumpOff = (f32(nextCellY) * invScale + lvBoxMin.y) - p.y + 0.02 * invScale;
    yOff = max(yOff + invScale, jumpOff);
  }
  return vis;
}

`
/**
 * Shared pure Lagarde porosity wetness & puddle-field helpers (zero globals, zero bindings, single-exit for Metal).
 * Included by `RAIN_PUDDLE_WGSL` (`march-shade` + `march-trace/refl`) and `car-reflections.ts` so road, paving,
 * kerbs, wettable tops, reflections, and car reflections share one pool mask, damp-margin, roughness, and F0 rule (#2648).
 */
export const WET_POOL_WGSL = SURFACE_WETNESS_WGSL + /* wgsl */ `
struct WetPoolEval {
  damp: f32,
  film: f32,
  pool: f32,
  dampMargin: f32,
}

fn wetPorosity(stuff: u32) -> f32 {
  var p = 0.0;
  if (stuff == 6u) { p = 0.70; }
  else if (stuff == 7u) { p = 0.65; }
  else if (stuff == 8u || stuff == 14u) { p = 0.60; }
  else if (stuff == 2u || stuff == 9u || stuff == 10u) { p = 0.55; }
  return p;
}

fn wetPoolFootprint(wide: f32) -> f32 {
  return clamp(0.05 / max(wide, 0.25), 0.0, 0.18);
}

fn wetPoolHeight(p: vec3f, stuff: u32, retention: f32, patPuddle: vec4f, patLip: vec2f, localRunoff: bool) -> f32 {
  let low = noise2(p.xz * 0.023 + patPuddle.xy);
  let mid = noise2(p.xz * 0.071 + patPuddle.zw);
  // A pool ends where the road rises out of it, within a hand's width: a soft edge made the whole street one dull mirror.
  let lip = noise2(p.xz * 0.37 + patLip);
  let bias = select(0.0, 0.12, stuff == 6u && localRunoff);
  return low * 0.68 + mid * 0.32 + (lip - 0.5) * 0.05 + retention - bias;
}

fn wetPoolEval(p: vec3f, stuff: u32, retention: f32, wet: f32, wide: f32,
               patPuddle: vec4f, patLip: vec2f, localRunoff: bool) -> WetPoolEval {
  let damp = fn_wet_damp(wet);
  let film = fn_wet_film(wet);
  let h = wetPoolHeight(p, stuff, retention, patPuddle, patLip, localRunoff);
  let edge = 0.56 - 0.12 * wet;
  let fp = wetPoolFootprint(wide);
  let pool = fn_wet_pool(h, edge, fp, film) * select(0.58, 1.0, stuff == 6u || stuff == 7u);
  let dampMargin = fn_wet_damp_margin(h, edge, fp, damp);
  return WetPoolEval(damp, film, pool, dampMargin);
}
`

export const RAIN_PUDDLE_WGSL = SKY_COLUMN + ROAD_WATER + WET_POOL_WGSL + /* wgsl */ `
// Vertical sky openness with 15 cm inward rain-splash edge feather under overhang lips (fast O(1) exit on open streets).
fn rainSkyVisibility(p: vec3f, level: u32, packed: u32) -> f32 {
  // At an awning, a hard 10 cm shadow cuts square holes into a continuous
  // reflection. Interpolate four sky columns on a world-aligned splash
  // footprint. The 40 cm spacing divides a sector, including after a rebase.
  // Anywhere else, the column over the point, softened by the best of its four neighbours.
  // One loop over both footprints holds the walk up a column once: written out, its six copies were 40 KiB of the
  // reflection trace's code (#2855).
  let paving = asphWetPaving(packed);
  let spacing = 4.0 * ROAD_UNIT;
  let f = fract(p.xz / spacing - 0.5);
  let stepXZ = 1.6 / g.level[min(level, g.levels - 1u)].scale;
  let columns = select(5u, 4u, paving);
  var visibility = 0.0;
  var around = 0.0;
  for (var i = 0u; i < columns; i++) {
    let corner = vec2f(f32(i & 1u), f32(i >> 1u));
    let w = mix(1.0 - f, f, corner);
    let reach = select(-stepXZ, stepXZ, (i & 1u) != 0u);
    let beside = select(vec2f(0.0, reach), vec2f(reach, 0.0), i < 3u) * f32(min(i, 1u));
    let d = select(beside, (corner - f) * spacing, paving);
    let sky = verticalSkyColumn(p + vec3f(d.x, 0.0, d.y), level);
    if (paving) {
      visibility += w.x * w.y * sky;
    } else if (i > 0u) {
      around = max(around, sky);
    } else {
      visibility = sky;
      if ((packed & 15u) == 6u) { break; }
      if (sky >= 0.99) { visibility = 1.0; break; }
    }
  }
  if (!paving && (packed & 15u) != 6u && visibility < 0.99) { visibility = clamp(visibility * 0.72 + around * 0.28, 0.0, 1.0); }
  return visibility;
}

fn surfaceWater(p: vec3f, level: u32, packed: u32, checkRainSky: bool) -> vec2f {
  var water = vec2f(g.weather.y, 0.0);
  if ((packed & 15u) == 6u && shadeExtra.skyReflect.w > 0.0) { water = roadWaterAt(p); }
  if (checkRainSky && water.x > 0.01) { water.x *= rainSkyVisibility(p, level, packed); }
  return water;
}

// Whether the rain wets a place at all, where \`wet\` would fall in the open: \`surfaceWater(...).x > 0.01\` without the rest of
// it. On an open street the first of the four sky columns answers; which pixels reflect is asked of every one of them.
fn rainWets(p: vec3f, level: u32, packed: u32, wet: f32) -> bool {
  if (!asphWetPaving(packed)) { return rainSkyVisibility(p, level, packed) * wet > 0.01; }
  let spacing = 4.0 * ROAD_UNIT;
  let f = fract(p.xz / spacing - 0.5);
  let nearest = u32(f.x > 0.5) | (u32(f.y > 0.5) << 1u);
  var visibility = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let k = nearest ^ i;
    let corner = vec2f(f32(k & 1u), f32(k >> 1u));
    let w = mix(1.0 - f, f, corner);
    let d = (corner - f) * spacing;
    visibility += w.x * w.y * verticalSkyColumn(p + vec3f(d.x, 0.0, d.y), level);
    if (visibility * wet > 0.01) { return true; }
  }
  return false;
}

fn canWet(stuff: u32, faceIdx: u32) -> bool {
  return faceIdx == 3u && (stuff == 6u || stuff == 7u || stuff == 2u || stuff == 8u
    || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u);
}

struct WetSample {
  localWet: f32,
  puddle: f32,
  rough: f32,
  night: f32,
  rippleN: vec3f,
  damp: f32,
  film: f32,
  dampMargin: f32,
  porosity: f32,
}

// Primary lighting already needed the film for the binder and lamps. Reuse it after the
// final material normal and roughness are known, without another sky column.
const WET_PRIMARY = 0u;
const WET_TRACE = 1u;
const WET_CLASSIFY = 2u;
const WET_DENOISE = 3u;

// Call after canWet. The road pair is vis1.yz (retention offset and surface metadata).
fn surfaceWet(point: vec3f, n: vec3f, packed: u32, stuff: u32, road: vec2f, wide: f32,
              baseRough: f32, mode: u32, primaryFilm: f32) -> WetSample {
  let level = (packed >> 16u) & 15u;
  let at = roadRayPoint(point, packed, road.y, ROAD_UNIT);
  var localWet = primaryFilm;
  if (mode != WET_PRIMARY) { localWet = surfaceWater(at, level, packed, mode == WET_TRACE).x; }

  // Classification and denoising use open-street roughness, without ripple normals.
  // Only the worklist tests whether enough rain reaches the surface to trace a ray.
  let classifying = mode == WET_CLASSIFY || mode == WET_DENOISE;
  let por = wetPorosity(stuff);
  var res = WetSample(0.0, 0.0, baseRough, 0.0, n, 0.0, 0.0, 0.0, por);
  if (localWet > 0.01 && (classifying || n.y > 0.5) && (mode != WET_CLASSIFY || rainWets(at, level, packed, localWet))) {
    let p = select(at, point, classifying);
    let retention = select(0.0, 1.0 + road.x, refinedRoad(packed, road.y));
    let pe = wetPoolEval(p, stuff, retention, localWet, wide, shadeExtra.patPuddle, shadeExtra.patRipple.zw, shadeExtra.skyReflect.w > 0.0);
    let puddle = pe.pool;
    let night = asphWetStreet(packed, stuff, localWet, g.day);
    let rough = asphWetRough(fn_wet_roughness(baseRough, pe.damp, pe.film, pe.dampMargin, puddle), night);
    res = WetSample(localWet, puddle, rough, night, n, pe.damp, pe.film, pe.dampMargin, por);
    if (!classifying) {
      var outN = n;
      let microWet = (vec2f(noise2(p.xz * 0.23 + shadeExtra.patWet.xy), noise2(p.zx * 0.29 + shadeExtra.patWet.zw)) - vec2f(0.5))
        * (0.024 * pe.damp * (1.0 - puddle * 0.85));
      outN = vec3f(outN.x + microWet.x, outN.y, outN.z + microWet.y);
      var ripVec = vec3f(0.0);
      if (shadeExtra.skyReflect.w >= 0.0 && g.weather.x > 0.01 && puddle > 0.04 && localWet > 0.08 && wide > 0.65) {
        let ripFade = smoothstep(0.65, 2.2, wide) * min(g.weather.x, localWet);
        let r0 = p.xz * 0.25 + shadeExtra.patRipple.xy;
        let ci0 = vec2i(floor(r0)) & vec2i(2047);
        let cf0 = fract(r0);
        let h0a = hash2i(ci0);
        let h0b = hash2i((ci0 + vec2i(137, 293)) & vec2i(2047));
        let h0c = hash2i((ci0 + vec2i(521, 71)) & vec2i(2047));
        let age0 = fract(g.time * 1.15 + h0a);
        let off0 = cf0 - vec2f(0.32 + 0.36 * h0b, 0.32 + 0.36 * h0c);
        let dist0 = length(off0);
        let wave0 = sin((dist0 - age0 * 0.42) * 38.0) * exp(-abs(dist0 - age0 * 0.42) * 14.0)
          * (1.0 - age0) * smoothstep(0.0, 0.08, age0) * (1.0 - smoothstep(0.14, 0.32, dist0));

        let r1 = p.xz * 0.37 + shadeExtra.patRipple.zw;
        let ci1 = vec2i(floor(r1)) & vec2i(2047);
        let cf1 = fract(r1);
        let h1a = hash2i((ci1 + vec2i(409, 613)) & vec2i(2047));
        let h1b = hash2i((ci1 + vec2i(733, 191)) & vec2i(2047));
        let h1c = hash2i((ci1 + vec2i(89, 887)) & vec2i(2047));
        let age1 = fract(g.time * 1.45 + h1a);
        let off1 = cf1 - vec2f(0.32 + 0.36 * h1b, 0.32 + 0.36 * h1c);
        let dist1 = length(off1);
        let wave1 = sin((dist1 - age1 * 0.40) * 42.0) * exp(-abs(dist1 - age1 * 0.40) * 15.0)
          * (1.0 - age1) * smoothstep(0.0, 0.08, age1) * (1.0 - smoothstep(0.14, 0.32, dist1));

        let ripGrad = (off0 / max(dist0, 1e-4)) * wave0 + (off1 / max(dist1, 1e-4)) * wave1 * 0.75;
        ripVec = vec3f(ripGrad.x * 0.068 * ripFade, 0.0, ripGrad.y * 0.068 * ripFade);
      }
      res.rippleN = fn_wet_normal(outN, puddle, ripVec);
    }
  }
  return res;
}

// Spatio-temporal R2 + spatial-hash low-discrepancy GGX microfacet reflection ray sampler.
fn ggxSampleDir(rd: vec3f, n: vec3f, rough: f32, coord: vec2u, frameIdx: u32) -> vec3f {
  if (rough < 0.08) { return reflect(rd, n); }
  var h0 = (coord.x * 374761393u) ^ (coord.y * 668265263u) ^ 0x9e3779b9u;
  h0 = (h0 ^ (h0 >> 15u)) * 0x2c1b3c6du;
  let seed0 = f32((h0 ^ (h0 >> 13u)) >> 8u) / 16777216.0;
  var h1 = (coord.x * 2246822519u) ^ (coord.y * 3266489917u) ^ 0x85ebca6bu;
  h1 = (h1 ^ (h1 >> 15u)) * 0x297a2d39u;
  let seed1 = f32((h1 ^ (h1 >> 13u)) >> 8u) / 16777216.0;
  let fi = f32(frameIdx & 63u);
  let u1 = fract(seed0 + fi * 0.7548776662) * 0.80;
  let u2 = fract(seed1 + fi * 0.5698402910);
  let a = clamp(rough * rough, 0.004, 0.45);
  let a2 = a * a;
  let cosT = sqrt(clamp((1.0 - u1) / max(1.0 + (a2 - 1.0) * u1, 1e-4), 0.0, 1.0));
  let sinT = sqrt(max(1.0 - cosT * cosT, 0.0));
  let phi = 6.2831853 * u2;
  let upRef = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.9);
  let tanX = normalize(cross(upRef, n));
  let tanY = cross(n, tanX);
  let halfVec = normalize(tanX * (cos(phi) * sinT) + tanY * (sin(phi) * sinT) + n * cosT);
  var dir = reflect(rd, halfVec);
  let dn = dot(dir, n);
  if (dn < 0.04) {
    dir = normalize(dir + n * (0.04 - dn));
  }
  return dir;
}
`
