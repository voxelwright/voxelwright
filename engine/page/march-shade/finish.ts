// The shade pass WGSL, split from march-shade.ts (#1603). `shadeCode` joins the chunks back into one module.
import { LIT_PANE_SURFACE } from '../style.ts'
import { UPPER_WINDOW_CI_MIN } from '../upper-window.ts'
import { SHOP_WINDOWS } from '../storefront-layout.ts'
import { wgslF32, BAY_WATER_REFL } from '../march-shade-wgsl.ts'
import { SHADE_TILE_BUCKETS, SHADE_TILE_LAMP_ANY, SHADE_TILE_LAMP_LIT, SHADE_TILE_LAMP_SHIFT, SHADE_TILE_LAMP_UNLIT, SHADE_TILE_SIZE } from './tile-lists.ts'
import type { ShaderWorldSpec } from '../march-trace/common.ts'

/** Panes, reflections, motion vectors and the shade pass's entry points. */
export function shadeFinishWgsl(world: ShaderWorldSpec, probe: boolean): string {
  return /* wgsl */ `fn litPane(rd: vec3f, p: vec3f, n: vec3f, kind: u32, level: u32, cell: vec3i, t: f32, shadows: u32, screenUv: vec2f, pSurf: PagedSurface, coloured: bool) -> vec3f {
  let m = looks.material[11u];
  let ci = (kind >> 8u) & 255u;
  let lvh = g.level[level];
  let qc = clamp((p - lvh.boxMin) * lvh.scale - vec3f(cell - lvh.cells), vec3f(0.0), vec3f(0.999));
  var albedo = m.colour;
  var paneRough = m.rough;
  var paneMet = 0.0;
  var paneGlow = 0.0;
  var panePaged = false;
  if (pSurf.valid && pSurf.materialClass == 11u) {
    panePaged = true;
    albedo = select(m.colour, pSurf.albedo, coloured);
    paneRough = pSurf.roughness;
    paneMet = pSurf.metallic;
    paneGlow = pSurf.emissive;
  }
  if (!panePaged) {
    albedo = paint(kind, cell * i32(1u << level), n, select(0.0, 1.0, level == 0u), qc, select(0.0, 1.0 / (max(t, 1.0) * g.pixel), level == 0u));
  }
  var direct = max(dot(n, g.sun), 0.0);
  if (shadows > 0u && direct > 0.0 && g.sunMaps != 0u) {
    let sunny = sunlit(p, n, level);
    if (sunny >= 0.0) { direct *= sunny; paneSun = sunny; }
  }
  var col = shadePbr(albedo, n, rd, g.sun, direct, 1.0, paneRough, paneGlow, paneMet);
  var paneSurface = 1.0;
  if (NIGHT && g.weather.z > 0.0) {
    let dark = g.weather.z;
    let fine = cell * i32(1u << level);
    let block = inBlock(fine);
    let lot = (block.x >= 140.0 && block.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'};
    if (lot) {
      let scale = g.level[level].scale;
      let wide = 1.0 / (scale * max(t, 1.0) * g.pixel);
      let wg = windowGlow(ci, fine);
      let pic = select(screenOf(p), vec4f(0.0, 0.0, 0.0, g.air.z * 0.9), g.portal.z > g.portal.x);
      let paneMod = nightPanePattern(p, n, fine, t, ci);
      let vGrad = select(1.0 - 0.33 * f32(fine.y % 30) / 30.0, 0.92, ci >= ${UPPER_WINDOW_CI_MIN}u);
      // Style C (#1117): a lit pane is a light. Its surface shading (the sky in smooth glass, the night fill, the street
      // lamps) added a pale blue-white on top of the amber and washed every lit window to cream.
      let nightT = clamp(1.0 - g.day / 0.35, 0.0, 1.0);
      if (wg.power > 0.0) { paneSurface = 1.0 - ${(1 - LIT_PANE_SURFACE).toFixed(2)} * nightT * nightT; col *= paneSurface; }
      col += wg.tint * wg.power * dark * mix(1.5, PANE_LIGHT, smoothstep(1.5, 5.0, wide)) * vGrad * paneMod * (1.0 - pic.a) + pic.rgb * 0.8;
    }
  }
  if (NIGHT) {
    if (USE_CLUSTER_LIGHTS) {
      if (shadeExtra.anchorInfo.w < 0.5 && clusterParams.counts.x > 0u && t < 4000.0) {
        let linZ = max(t * dot(rd, g.forward), NEAR);
        col += evalClusteredLocalLights(p, n, rd, albedo, paneRough, paneMet, 0.0, 0.0, shadows == 1u, t, screenUv, linZ) * paneSurface;
      }
    } else if (shadeExtra.anchorInfo.w < 0.5 && localLights.info.x > 0u && t < 1600.0) {
      col += evalLocalLights(p, n, rd, albedo, paneRough, paneMet, 0.0, shadows == 1u, t) * paneSurface;
    }
  }
  return col;
}

// Lean reflection hit evaluator: no openness(), no diagonal/slope normal search, no road marks, no LOCAL_OCCLUDE,
// keeping MIRRORS x NIGHT shader IR small and compilation fast on Apple Silicon Metal.
fn litReflect(ro: vec3f, rd: vec3f, hit: Hit, shadows: u32) -> vec3f {
  let stuff = hit.kind & 15u;
  let m = looks.material[stuff];
  let p = ro + rd * hit.t;
  var n = hit.n;
  if (dot(n, n) < 0.5) { n = -rd; }
  let ci = (hit.kind >> 8u) & 255u;
  var albedo = m.colour;
  var surfRough = select(m.rough, min(m.rough, 0.22), (hit.kind & 128u) != 0u);
  var surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((hit.kind & 128u) != 0u) || ci == 0u));
  var surfGlow = m.glow;
  var authoredEmi = false;
  var emiTint = albedo;
  if ((hit.kind & 64u) == 0u) {
    let sh = pagedSurfaceHitAt(hit.cell - g.level[hit.level].cells, hit.level);
    let ps = pagedUnpackSurface(sh.x);
    if (ps.valid && ps.materialClass == stuff) {
      if (stuff != 11u || paneHasColour(ci, sh.x)) {
        albedo = ps.albedo;
      }
      surfRough = ps.roughness;
      surfMet = ps.metallic;
      surfGlow = ps.emissive;
      emiTint = ps.albedo;
      authoredEmi = ps.emissive > 0.005 && !(stuff == 15u && ci == 46u);
      if (hit.level >= 1u && shadeExtra.pagedMipInfo.y >= 16u && shadeExtra.pagedMipInfo.z > 0u) {
        let dm = sampleDirectionalMip(hit.cell, hit.level, n, shadeExtra.pagedMipInfo.x, shadeExtra.pagedMipInfo.y, shadeExtra.pagedMipInfo.w);
        if (dm.valid) {
          albedo = dm.albedo;
          if (shadeExtra.pagedMipInfo.z >= 2u) { surfRough = max(surfRough, dm.sggxRough); }
          if (dm.emissive > 0.005) {
            surfGlow = max(surfGlow, dm.emissive);
            emiTint = dm.emissiveTint;
            authoredEmi = !(stuff == 15u && ci == 46u);
          }
        }
      }
    }
  } else if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) {
    albedo = looks.palette[ci].rgb;
  }
  var direct = max(dot(n, g.sun), 0.0);
  if (shadows > 0u && direct > 0.0 && g.sunMaps != 0u) {
    let sunny = sunlit(p, n, hit.level);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  let sign = stuff == 15u && ci != 46u;
  let reflPbrGlow = select(select(surfGlow, 0.0, sign), 0.0, authoredEmi);
  var col = shadePbr(albedo, n, rd, g.sun, direct, 1.0, surfRough, reflPbrGlow, surfMet);
  if (authoredEmi) { col += emiTint * (surfGlow * 3.2); }
  // This evaluator also shades primary submerged hits. Keep the nearby
  // light list there without tracing a second set of shadow rays.
  if (UNDERWATER && NIGHT && stuff != 5u && shadeExtra.anchorInfo.w < 0.5 && hit.t < 1600.0) {
    col += evalLocalLights(p, n, rd, albedo, surfRough, 0.0, 0.0, false, hit.t);
  }
  if (NIGHT && g.weather.z > 0.0) {
    let dark = g.weather.z;
    if (sign && !authoredEmi) { col += max(albedo + (albedo - vec3f(dot(albedo, vec3f(0.333)))) * 5.0, vec3f(0.0)) * 3.2 * dark; }
    if (stuff == 15u && !sign && !authoredEmi) { col += vec3f(1.0, 0.85, 0.60) * 10.5 * dark; }
    let fine = hit.cell * i32(1u << hit.level);
    let block = inBlock(fine);
    let lot = (block.x >= 140.0 && block.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'};
    if (windowGlass(hit.kind) && lot) {
      let wg = windowGlow(ci, fine);
      let paneMod = nightPanePattern(p, n, fine, hit.t, ci);
      col += wg.tint * wg.power * dark * PANE_LIGHT * paneMod;
    }
    let own = landmarkLight(p, max(hit.t, 1.0) * g.pixel * 0.1);
    col += (own + landmarkLamp(p)) * clamp(dark * 3.0, 0.0, 1.0) + spanLight(p, n, albedo, select(0.0, 1.0, UNDERWATER && hit.t < 1600.0)) * clamp(dark * 1.25, 0.0, 1.0);
  }
  return col;
}

fn net(at: vec2f) -> f32 {
  let a = noise2(at * 0.034 + shadeExtra.patDeep0.xy);
  let b = noise2(at * 0.047 + shadeExtra.patDeep0.zw);
  return pow(clamp(1.0 - abs(a - b) * 3.2, 0.0, 1.0), 5.0);
}
fn deep(rd: vec3f, hit: Hit, shadows: u32) -> vec3f {
  let M = 0.1;
  let down = (g.sea - g.eye.y) * M;
  var out = 1e9;
  if (rd.y > 0.0) { out = (g.sea - g.eye.y) / rd.y; }
  let sun = normalize(vec3f(g.sun.x * 0.75, sqrt(1.0 - dot(g.sun.xz, g.sun.xz) * 0.5625), g.sun.z * 0.75));
  let strength = max(g.lightSun.r, max(g.lightSun.g, g.lightSun.b));
  let glow = mix(vec3f(0.0, 0.1, 0.19), vec3f(0.02, 0.66, 0.8), pow(smoothstep(-0.55, 1.0, rd.y), 1.6)) * exp(-down * 0.02) * (0.3 + 0.7 * strength);
  var col: vec3f;
  var far = min(out, 6000.0);
  if (hit.t >= 0.0) {
    far = hit.t;
    let p = g.eye + rd * hit.t;
    let under = max(g.sea - p.y, 0.0);
    // Keep authored albedo, roughness, daylight shadows and emissive
    // materials without bringing surface detailing or AO rays into deep().
    let bed = litReflect(g.eye, rd, hit, shadows);
    col = bed * (1.05 + 1.1 * net(p.xz + sun.xz * (under / sun.y)) * (0.15 + 0.85 * max(hit.n.y, 0.0)));
    col *= exp(-vec3f(0.075, 0.024, 0.02) * (under * M + hit.t * M * 0.4));
    col += vec3f(0.01, 0.3, 0.36) * exp(-down * 0.02) * (0.3 + 0.7 * strength) * select(0.2, 0.36, abs(hit.n.y) < 0.5);
  } else {
    let at = g.eye.xz + rd.xz * out;
    let ripple = vec2f(noise2(at * 0.09 + shadeExtra.patDeep1.xy), noise2(at.yx * 0.11 + shadeExtra.patDeep1.zw)) - 0.5;
    let window = smoothstep(0.6, 0.74, rd.y + (ripple.x + ripple.y) * 0.22);
    let flat = vec2f(rd.x, rd.z) * 1.33 + ripple * 0.35;
    let bent = normalize(vec3f(flat.x, sqrt(max(1.0 - dot(flat, flat), 0.01)), flat.y));
    let wa = noise2(at * 0.13 + shadeExtra.patDeep2.xy);
    let wb = noise2(at * 0.19 + shadeExtra.patDeep2.zw);
    let waves = pow(clamp(1.0 - abs(wa - wb) * 2.6, 0.0, 1.0), 2.0) * (0.45 + 0.55 * noise2(at * 0.023 + shadeExtra.patDeep3.xy));
    let glint = sqrt(waves) * smoothstep(0.35, 0.7, noise2(at * 0.045 + shadeExtra.patDeep3.zw));
    let mirror = glow * 0.7 + vec3f(0.3, 0.85, 0.82) * strength * waves * 0.5 + vec3f(0.55, 0.95, 0.95) * strength * glint * 0.8;
    col = mix(mirror, sky(bent, select(1.0, 0.38, shadeExtra.atmoInfo.y > 0.5)) * vec3f(0.5, 0.72, 0.78) + g.lightSun.rgb * (net(at) * 0.4 + waves * 0.22), window);
  }
  col = mix(col, glow, 1.0 - exp(-far * M * 0.021));
  col *= 0.8;
  let towards = dot(rd, sun);
  let across = rd - sun * towards;
  let u = normalize(cross(sun, vec3f(1.0, 0.0, 0.0)));
  let round = normalize(vec2f(dot(across, u), dot(across, cross(sun, u))) + vec2f(1e-5, 0.0));
  let gathered = (noise2(round * 9.0 + g.eye.xz * 0.006 + shadeExtra.patDeep4.xy) * 0.7 + noise2(round * 23.0 - vec2f(g.time * 0.04, g.time * 0.06)) * 0.3) * (0.55 + 0.9 * noise2(round * 2.3 - vec2f(g.time * 0.03, 0.0) + vec2f(4.1, 9.2)));
  let shafts = smoothstep(0.42, 0.68, gathered) * (1.0 - exp(-far * M * 0.05)) * smoothstep(-0.35, 0.25, towards) * exp(-down * 0.03) * smoothstep(-0.55, 0.35, rd.y);
  col += g.lightSun.rgb * vec3f(0.25, 0.88, 0.95) * (shafts * 0.62 + pow(max(towards, 0.0), 6.0) * 0.25);
  return col;
}

// Analytic screen-space motion vector (prevUV - jitUV) from anchor-relative world position (or sky direction when visT < 0).
// Because rd passes through the jittered screen coordinate jitUV while prevViewProj is unjittered,
// subtracting jitUV cancels Halton(2, 3) jitter exactly so static world/sky pixels produce velocity == (0, 0).
fn motionVectorSway(rd: vec3f, visT: f32, jitUV: vec2f, swayDeltaXZ: vec2f) -> vec2f {
  if (shadeExtra.info.x < 0.5) { return vec2f(0.0); }
  let prevWorld = g.eye + rd * visT - vec3f(swayDeltaXZ.x, 0.0, swayDeltaXZ.y);
  let prevClip = select(shadeExtra.prevViewProj * vec4f(rd, 0.0), shadeExtra.prevViewProj * vec4f(prevWorld, 1.0), visT >= 0.0);
  if (prevClip.w <= 1e-3) { return vec2f(2.0, 2.0); }
  let prevNdc = prevClip.xy / prevClip.w;
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  let v = prevUV - jitUV;
  let ok = abs(v.x) < 1.45 && abs(v.y) < 1.45;
  return select(vec2f(2.0, 2.0), v, ok);
}
fn motionVector(rd: vec3f, visT: f32, jitUV: vec2f) -> vec2f {
  return motionVectorSway(rd, visT, jitUV, vec2f(0.0));
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}

// Disjoint 16x16 tiled horizontal-span vertex entry point (WS1 slices S7a/S7b, #2646, #2855): expands one 6-vertex quad
// per scanline-ordered span from \`shadeTileLists[bucket * bucketStride + iid]\` matching WebGPU's top-left viewport.
@vertex fn vsTile(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> @builtin(position) vec4f {
  let bucketStride = arrayLength(&shadeTileLists) / ${SHADE_TILE_BUCKETS}u;
  let bucket = select(TILE_BUCKET, CLASS_ALL, TILE_BUCKET >= ${SHADE_TILE_BUCKETS}u);
  let idx = bucket * bucketStride + iid;
  var outPos = vec4f(2.0, 2.0, 0.5, 1.0);
  if (bucketStride > 0u && idx < arrayLength(&shadeTileLists) && g.res.x > 0.0 && g.res.y > 0.0) {
    let packed = shadeTileLists[idx];
    let tx0 = packed & 1023u;
    let spanLen = ((packed >> 10u) & 1023u) + 1u;
    let ty = (packed >> 20u) & 1023u;
    // By day the lit tiles are the night set's and the others the day set's (lamp-tiles.ts); otherwise 0, and all are drawn.
    let drawnBy = packed >> ${SHADE_TILE_LAMP_SHIFT}u;
    let ours = drawnBy == ${SHADE_TILE_LAMP_ANY}u || drawnBy == select(${SHADE_TILE_LAMP_UNLIT}u, ${SHADE_TILE_LAMP_LIT}u, NIGHT);
    let x0 = f32(tx0 * ${SHADE_TILE_SIZE}u);
    let x1 = min(f32((tx0 + spanLen) * ${SHADE_TILE_SIZE}u), g.res.x);
    let y0 = f32(ty * ${SHADE_TILE_SIZE}u);
    let y1 = min(y0 + ${SHADE_TILE_SIZE}.0, g.res.y);
    if (ours && x1 > x0 && y1 > y0) {
      let ndcX0 = (x0 / g.res.x) * 2.0 - 1.0;
      let ndcX1 = (x1 / g.res.x) * 2.0 - 1.0;
      let ndcY0 = 1.0 - (y0 / g.res.y) * 2.0;
      let ndcY1 = 1.0 - (y1 / g.res.y) * 2.0;
      let isRight = (vid == 1u) || (vid == 4u) || (vid == 5u);
      let isBottom = (vid == 2u) || (vid == 3u) || (vid == 5u);
      outPos = vec4f(select(ndcX0, ndcX1, isRight), select(ndcY0, ndcY1, isBottom), 0.5, 1.0);
    }
  }
  return outPos;
}

// MRT layout stays <= 32 bytes/sample (24 B with rg11b10ufloat color):
//   @location(0) colour     : sceneFormat (rg11b10ufloat / rgba16float / rgba8unorm)
//   @location(1) velocity   : rg16float (analytic prevUV - jitUV motion vectors)
//   @location(2) surfaceAux : rgba16float (demodulation albedo rgb, reactive weight a; shares visNormalView after GTAO)
//   @location(3) panes      : rgba16float (attached only when MIRRORS is true)
struct Drawn {
  @location(0) colour: vec4f,
  @location(1) velocity: vec2f,
  @location(2) surfaceAux: vec4f,
  @location(3) panes: vec4f,
  @builtin(frag_depth) depth: f32,
}

fn depthOf(t: f32, rd: vec3f) -> f32 {
  if (t < 0.0) { return 0.0; }
  return clamp(NEAR / max(t * dot(rd, g.forward), NEAR), 0.0, 1.0);
}

@fragment fn fs(@builtin(position) at: vec4f) -> ${probe ? '@location(0) vec4f' : 'Drawn'} {
  ${probe ? 'let probeSlot = findProbeSlot(at.xy); if (probeSlot < 0) { discard; }' : ''}
  let px = vec2i(at.xy);
  let jitUV = (at.xy + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  var rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  rd = select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
  let shadows = g.flags & 1u;

  let v0 = textureLoad(vis0Tex, px, 0);
  let v1 = textureLoad(vis1Tex, px, 0);
  let packed = v0.w;
  let hitValid = ((packed >> 23u) & 1u) != 0u;
  let hasPane = HAS_CLEAR && MIRRORS && (((packed >> 24u) & 1u) != 0u) && v1.y >= 0.0;
  work = u32(max(v1.w, 0.0));
  if ((SHADE_CUT & 28672u) != 0u) { work = 0u; }

  var hit: Hit;
  hit.t = select(-1.0, v1.x, hitValid);
  hit.kind = packed & 0xffffu;
  hit.level = (packed >> 16u) & 15u;
  hit.n = surfaceNormal(packed, v1.z);
  hit.cell = bitcast<vec3i>(v0.xyz);
  hit.left = !hitValid;
  hit.out = 0.0;
  ${world.options.surveyedWalls ? `if (!hasPane && (hit.kind & 15u) == 6u && hit.level == 0u) {
    if (v1.z < 0.0) { hit.out = -1.0; }
  }` : ''}

  if ((g.flags & 16u) != 0u) {
    var v = 0u;
    if (hit.t >= 0.0) { v = (u32(clamp(hit.t, 0.0, 131071.0) * 8.0) & 0xfffffu) | ((hit.kind & 15u) << 20u) | (((hit.kind >> 8u) & 255u) << 24u); }
    let d = depthOf(hit.t, rd);
    return ${probe ? 'vec4f(0.0)' : 'Drawn(vec4f(f32(v & 255u), f32((v >> 8u) & 255u), f32((v >> 16u) & 255u), f32(v >> 24u)) / 255.0, vec2f(0.0), vec4f(0.0), vec4f(0.0), d)'};
  }

  ${probe ? '' : `if ((CLASS_CHECK_DISCARD && CLASS != CLASS_ALL) || SHADE_ONLY != CLASS_ALL) {
    // Another class's pixel. The pane is asked for again, as a class without HAS_CLEAR has no hasPane.
    let paneMet = MIRRORS && ((packed >> 24u) & 1u) != 0u && v1.y >= 0.0;
    if (shadeClassOf(packed, hit.t, paneMet) != select(CLASS, SHADE_ONLY, SHADE_ONLY != CLASS_ALL)) {
      // (A discarded pixel may run on as a helper of its neighbours: the return ends its work.)
      discard;
      return Drawn(vec4f(0.0), vec2f(0.0), vec4f(0.0), vec4f(0.0), 0.0);
    }
  }`}

  // drawMarch selects this specialization only for submerged views. A
  // second, uniform test would keep the entire surface path alive too.
  if (UNDERWATER) {
    // Rising underwater rays that miss seabed geometry hit the water ceiling at g.sea:
    // write its depth so above-water rasterized passes (cars, people, billboards, far city)
    // are occluded by the surface instead of bleeding cleanly through from above.
    var depthT = hit.t;
    if (depthT < 0.0 && rd.y > 0.0) {
      depthT = max((g.sea - g.eye.y) / rd.y, 0.0);
    }
    let d = depthOf(depthT, rd);
    let dp = deep(rd, hit, shadows);
    let vel = motionVector(rd, depthT, jitUV);
    let deepAux = vec4f(1.0, 1.0, 1.0, 0.65);
    if ((g.flags & 4u) != 0u) {
      let h = f32(work) / 128.0;
      return ${probe ? 'vec4f(0.0)' : 'Drawn(vec4f(h * 2.0, h * h * 2.0, pow(h, 4.0) * 2.0, 1.0), vel, deepAux, vec4f(0.0), d)'};
    }
    if ((g.flags & 8u) != 0u) { return ${probe ? 'vec4f(0.0)' : 'Drawn(vec4f(f32(work & 255u) / 255.0, f32(work >> 8u) / 255.0, 0.0, 1.0), vel, deepAux, vec4f(0.0), d)'}; }
    return ${probe ? 'vec4f(0.0)' : 'Drawn(vec4f(max(dp, vec3f(0.0)), 1.0), vel, deepAux, vec4f(0.0), d)'};
  }

  ${probe ? '' : `if ((SHADE_CUT & 1u) != 0u) {
    let kc = vec3f(f32(hit.kind & 15u) / 15.0, f32((hit.kind >> 8u) & 255u) / 255.0, select(0.0, 0.5, hitValid));
    return Drawn(vec4f(kc, 1.0), motionVector(rd, hit.t, jitUV), vec4f(1.0, 1.0, 1.0, 0.0), vec4f(0.0), select(0.0, depthOf(max(hit.t, 0.0), rd), hitValid));
  }`}
  ${probe ? '' : `if (CLASS_VIEW) {
    return Drawn(vec4f(SHADE_CLASS_COLOUR[shadeClassOf(packed, hit.t, hasPane)], 1.0), motionVector(rd, hit.t, jitUV), vec4f(1.0, 1.0, 1.0, 0.0), vec4f(0.0), select(0.0, depthOf(max(hit.t, 0.0), rd), hitValid));
  }`}
  ${probe ? '' : `if ((SHADE_CUT & 1024u) != 0u) {
    // The near probes' audit (test/march-cuts.mjs): every cell within five of the one met (four down to four up) is
    // asked both ways, a block at a time and from the top of the tree. Red where any answer differs, green where none.
    var differ = 0u;
    if (hitValid) {
      let cAudit = hit.cell - g.level[hit.level].cells;
      for (var az = -5; az <= 5; az++) { for (var ay = -4; ay <= 4; ay++) { for (var ax = -5; ax <= 5; ax++) {
        let q = cAudit + vec3i(ax, ay, az);
        if (solidNear(q, hit.level) != solidAt(q, hit.level)) { differ += 1u; }
        if (kindNear(q, hit.level) != kindAt(q, hit.level)) { differ += 1u; }
      } } }
    }
    let shown = select(vec3f(0.0, select(0.0, 0.3, hitValid), 0.0), vec3f(0.3, 0.0, 0.0), differ > 0u);
    return Drawn(vec4f(shown, 1.0), vec2f(0.0), vec4f(1.0, 1.0, 1.0, 0.0), vec4f(0.0), select(0.0, depthOf(max(hit.t, 0.0), rd), hitValid));
  }`}
  // Fast pure-sky early exit (zero material/lighting/reflection work; folds volumetric clouds inline behind USE_VOL_CLOUDS, #1182).
  // Also handles sky pixels inside sky+solid mixed tiles (buckets 2..5, CLASS_CHECK_DISCARD=false) so rooflines and tree crowns escape the monolith (#2855).
  if (CLASS == CLASS_SKY || ((!CLASS_CHECK_DISCARD || CLASS == CLASS_ALL) && !hasPane && hit.t < 0.0)) {
    var col = sky(rd, select(1.0, 0.0, shadeExtra.atmoInfo.y > 0.5));
    if (FOGGY) { col = inFog(col, rd, 1e7); }
    if (USE_VOL_CLOUDS && shadeExtra.atmoInfo.y > 0.5) {
      col = compositeVolumetricCloudsSky(col, at.xy / g.res, shadeExtra.skyOvercast.z, rd.y);
    }
    ${probe ? `let ps = u32(probeSlot);
    let skyCol = max(col, vec3f(0.0));
    let pRow = i32(ps);
    textureStore(probeWorldTex, vec2i(0, pRow), vec4f(skyCol, 1.0));
    textureStore(probeWorldTex, vec2i(1, pRow), vec4f(0.0, 0.0, 0.0, 2.0));
    textureStore(probeWorldTex, vec2i(2, pRow), vec4f(0.0));
    textureStore(probeWorldTex, vec2i(3, pRow), vec4f(skyCol, 1.0));
    textureStore(probeWorldTex, vec2i(4, pRow), vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(probeWorldTex, vec2i(5, pRow), vec4f(skyCol, tubeLights.header.y));
    textureStore(probeWorldTex, vec2i(6, pRow), vec4f(1.0, 0.0, 0.0, 0.0));
    return vec4f(0.0);` : `let vel = motionVector(rd, -1.0, jitUV);
    let skyAux = vec4f(1.0, 1.0, 1.0, 0.0);
    if ((g.flags & 4u) != 0u) {
      let h = f32(work) / 128.0;
      return Drawn(vec4f(h * 2.0, h * h * 2.0, pow(h, 4.0) * 2.0, 1.0), vel, skyAux, vec4f(0.0), 0.0);
    }
    if ((g.flags & 8u) != 0u) { return Drawn(vec4f(f32(work & 255u) / 255.0, f32(work >> 8u) / 255.0, 0.0, 1.0), vel, skyAux, vec4f(0.0), 0.0); }
    return Drawn(vec4f(max(col, vec3f(0.0)), 1.0), vel, skyAux, vec4f(0.0), 0.0);`}
  }

  var col = vec3f(0.0);
  var outAlpha = 1.0;
  var keep = vec3f(1.0);
  // Whether the pane is seen through, and whether out again through the room's far one: \`keep\` is the first pane's share
  // until the surface behind is lit, so that the panes target's copy of it need not wait beside it (#2855).
  var paneSeen = false;
  var paneOut = false;
  var first = hit.t;
  var visT = hit.t;
  var demodAlbedo = vec3f(1.0);
  var reactive = 0.0;
  // Style C (#1159): share of the pixel's far Bay water that pales toward the horizon after aerial perspective.
  var waterPaleW = 0.0;
  var useReflVel = false;
  var reflVirtT = -1.0;
  var lights = shadows;
  roomLit = 1.0;
  skyLit = 1.0;
  hungAtGlass = 0.0;
  paneSun = 1.0;
  rainReach = 1.0 - g.weather.w;

  var probeAlbedoOut = vec3f(0.0);
  var probeVoidOut = 0.0;
  var probeTransOut = vec4f(0.0, 0.0, 0.0, 1.0);
  // Optional front glass pane looked through (discovered in Pass 1 when MIRRORS is active).
  var shadeBehind = true;
  if (hasPane) {
    let pane1T = v1.y;
    first = pane1T;
    let pMeta = u32(v1.z);
    let pCi = pMeta & 255u;
    let pKf = (pMeta >> 8u) & 15u;
    let pThick = paneThick(pMeta);
    let pane1Kind = 11u | (pKf << 4u) | (pCi << 8u);
    let pane1Level = (packed >> 25u) & 15u;
    let lv1 = g.level[pane1Level];
    let p1 = g.eye + rd * pane1T;
    let pane1Cell = vec3i(floor((g.eye + rd * (pane1T + 0.001 / lv1.scale) - lv1.boxMin) * lv1.scale)) + lv1.cells;
    var n1 = paneNormal(pMeta);
    if (dot(n1, n1) < 0.5) { n1 = -rd; }
    var paneAttr = pagedSurfaceAt(pane1Cell - lv1.cells, pane1Level);
    // (A pane in quarter cells has its building's coating on the cell they are of, if on anything.)
    if ((pane1Kind & 64u) != 0u && !paneHasCoat(pane1Kind, paneAttr)) { paneAttr = 0u; }
    let pane1Surf = pagedUnpackSurface(paneAttr);
    let coloured = pane1Surf.valid && pane1Surf.materialClass == 11u && paneHasColour(pCi, paneAttr);
    var own1 = litPane(rd, p1, n1, pane1Kind, pane1Level, pane1Cell, pane1T, shadows, jitUV, pane1Surf, coloured);
    var lamp1 = 0.0;
    if (NIGHT && g.weather.z > 0.0) {
      let fine1 = pane1Cell * i32(1u << pane1Level);
      let lot1 = inBlock(fine1);
      if (((lot1.x >= 140.0 && lot1.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'}) && windowGlow(pCi, fine1).power > 0.0) {
        lamp1 = clamp(g.weather.z * 3.0, 0.0, 1.0);
      }
      if (g.air.z > 0.0) { lamp1 = max(lamp1, screenOf(p1).a); }
    }
    ${world.options.surveyedWalls ? `// A lit display would otherwise replace the entire view through the pane with amber.
    // Tint the lamp light by the actual fittings just behind the glass. The charcoal
    // plaster backboard (bay/frontage.rs) gets a diffuse wash from the pendants.
    if (NIGHT && pCi >= 254u && lamp1 > 0.0 && hit.t > pane1T && hit.t - pane1T < 6.0 / lv1.scale) {
      let surface = hit.kind & 15u;
      let pigment = (hit.kind >> 8u) & 255u;
      let tint = vec3f(0.10) + 0.85 * looks.palette[pigment].rgb;
      let backlight = 0.26 + 0.12 * (14.0 - f32(pigment));
      let display = select(tint, vec3f(backlight), surface == 9u && pigment >= 11u && pigment <= 14u);
      own1 *= mix(vec3f(1.0), display, lamp1);
    }` : ''}
    var mir1 = sashMirror(pane1Kind, rd, n1) * (1.0 - lamp1);
    let paneLight = own1;
    own1 *= mix(0.1, 1.0, lamp1);
    var add1 = own1;
    if (mir1 > 0.0) {
      let back1 = reflect(rd, n1);
      let safe1 = select(back1, vec3f(0.00001), abs(back1) < vec3f(0.00001));
      add1 += acrossStreet(safe1, sky(safe1, select(1.0, 0.38, shadeExtra.atmoInfo.y > 0.5))) * 0.8 * mir1;
    }
    var paneThroughCol = glassTint(pane1Kind, pThick + 0.5);
    if (coloured) {
      let absorb = max(vec3f(1.0) - clamp(pane1Surf.albedo, vec3f(0.04), vec3f(0.98)), vec3f(0.02));
      paneThroughCol = exp(-absorb * (pThick + 0.5) * 0.45);
    }
    var through1 = paneThroughCol * 0.94 * (1.0 - mir1) * (1.0 - lamp1);
    let across1 = 1.0 / (lv1.scale * max(pane1T, 1.0) * g.pixel);
    let q1 = (p1 - lv1.boxMin) * lv1.scale;
    let side1 = min(q1, lv1.boxSize - q1);
    let edge1 = select(1e9, min(side1.x, min(side1.y, side1.z)), pane1Level == 1u);
    let fade1 = smoothstep(GLASS_THROUGH, GLASS_THROUGH * 1.5, across1 / glassFar(pane1Kind)) * smoothstep(0.0, 48.0, edge1) * smoothstep(0.33, 0.26, mir1);
    ${SHOP_WINDOWS ? `// The clear, unlit shop sash has no painted sky or room of its own.
    // Highlight exposed cut edges where the adjacent ray goes through a hole.
    if (displayPane(pane1Kind) && pane1Level == 0u) {
      add1 = own1 * 0.25 + vec3f(0.060, 0.085, 0.105) * mir1;
      through1 = vec3f(0.93 * (1.0 - mir1));
      if (across1 > 4.0) {
        let stepPx = i32(clamp(round(across1 * 0.12), 1.0, 3.0));
        for (var i = 0; i < 4; i++) {
          let d = select(vec2i(0, select(-1, 1, i == 2)), vec2i(select(-1, 1, i == 0), 0), i < 2);
          let neighbour = px + d * stepPx;
          if (!onScreenPane(neighbour, vec2i(g.res))) { continue; }
          let other = textureLoad(vis1Tex, neighbour, 0);
          if (other.y < 0.0 && (other.x < 0.0 || other.x > pane1T + 1.0)) {
            // Catch the light on short facets of the cut. Anchor them to
            // the pane so the highlights stay put as the camera moves.
            let at = q1 + vec3f(lv1.cells & vec3i(2047));
            let facet = noise2(vec2f(at.x + at.z, at.y) * 4.0);
            add1 += cutGlint(paneLight, facet) * select(0.65, 1.0, d.y < 0);
            break;
          }
        }
      }
    }` : ''}
    if (fade1 < 1.0) {
      let room1 = (g.lightFill.rgb * 0.3 + g.lightSun.rgb * g.lightSun.a * 0.12) * 0.35 * INDOORS;
      add1 += through1 * (1.0 - fade1) * room1;
      through1 *= fade1;
    }
    col += add1;
    keep = through1;
    reactive = max(reactive, clamp(mir1 * 0.55 + 0.25, 0.20, 0.65));
    if (fade1 > 0.0 && max(keep.r, max(keep.g, keep.b)) >= 0.02) {
      paneSeen = true;
      lights = shadows * 2u;
      roomLit = 0.0;
      // What hangs in the window itself, a blind or a curtain, has the sky in front of it and the sun that falls on the
      // pane, and not a room's light.
      hungAtGlass = 1.0 - smoothstep(AT_GLASS.x, AT_GLASS.y, hit.t - pane1T);
      skyLit = mix(mix(INDOORS, AT_GLASS.z, hungAtGlass), 1.0, g.weather.w);
      rainReach = g.weather.w;
      ${SHOP_WINDOWS ? 'if (displayPane(pane1Kind)) { skyLit = 1.0; roomLit = 1.0; }' : ''}
      if (paneOutAgain(pMeta)) {
        // Through the far side of the room, and its pane, into the street behind.
        hungAtGlass = 0.0;
        paneOut = true;
        lights = shadows;
        skyLit = 1.0;
        roomLit = 1.0;
        rainReach = 1.0 - g.weather.w;
      }
    } else {
      shadeBehind = false;
      visT = pane1T;
    }
  }

  // What the room's far pane keeps of what lies beyond it.
  let paneFar = select(1.0, 0.8, paneOut);
  // Primary opaque surface (or surface behind the first transparent glass pane).
  if (shadeBehind) {
    if (HAS_CLEAR && hit.t < 0.0) {
      col += keep * paneFar * sky(rd, select(1.0, 0.35, shadeExtra.atmoInfo.y > 0.5));
      visT = -1.0;
    } else {
      let p = g.eye + rd * hit.t;
      let rawStuff = hit.kind & 15u;
      let seawallWater = HAS_WATER && rawStuff == 5u && (abs(hit.n.y) < 0.5 || !waterFace(hit.kind, p.y - g.sea));
      let stuff = select(rawStuff, 7u, seawallWater);
      // Polished coloured glass is dense stock. Trace already stops on it,
      // so shade its pigment and specular instead of transmitting a second sky.
      let glass = HAS_GLASS && windowGlass(hit.kind) && MIRRORS;
      let lp = litPrimary(g.eye, rd, hit, select(lights, lights * 2u, glass), px, jitUV, v0, v1.z);
      // (Read here, not before the lighting, which would hold them in registers all the way.)
      let scale = g.level[hit.level].scale;
      let m = looks.material[stuff];
      probeAlbedoOut = lp.albedo;
      var own = lp.col;
      outAlpha = min(outAlpha, lp.alpha);
      var n = lp.n;
      let across = 1.0 / (scale * max(hit.t, 1.0) * g.pixel);
      var mirror = m.mirror;
      var ask = false;
      var lamp = 0.0;
      // (Polished leaves are cloth, and cloth is matte: no mirror, #2648.)
      // (Nor is a shop's pane polished: the bit tells it from other glass. It was a mirror wherever the ray stopped at it, #2580.)
      let polished = (hit.kind & 128u) != 0u && !glassStock(hit.kind) && stuff != 13u && !displayPane(hit.kind);
      if (glassStock(hit.kind)) { mirror = 0.0; }
      // What of the light a mirror throws back, by colour: all alike but on coated glass.
      var throws = vec3f(1.0);
      let isWater = HAS_WATER && !glass && stuff == 5u && hit.n.y > 0.5 && waterFace(hit.kind, p.y - g.sea);
      var wp = WetSample(0.0, 0.0, lp.rough, 0.0, n, 0.0, 0.0, 0.0, 0.0);
      var wetFilmW = 0.0;
      // Style C night on wet streets. Zero by day or with the style off.
      var wetNight = 0.0;
      var effRough = lp.rough;
      let onPodiumFloor = USE_STUDIO_PODIUM && !glass && !isWater && hit.n.y > 0.5 && (tubeLights.header.y > 0.001 || (tubeLights.header.z > 0.04 && tubeLights.header.z < 0.45));
      let isRoughSpec = !glass && !isWater && !onPodiumFloor && (polished || (stuff == 12u && hit.t < 2400.0)) && across >= 2.0;
      let waterStyle = select(0.0, shadeExtra.skyReflect.y, isWater);
      let waterDay = waterStyle * clamp(g.day * 1.4, 0.0, 1.0);
      var waterCrest = 0.0;
      var waterSpark = 0.0;
      var upperParallax = false;
      var upperWg = WindowGlow(0.0, vec3f(0.0));
      if (glass) {
        let fine = hit.cell * i32(1u << hit.level);
        let lot = inBlock(fine);
        let ciG = (hit.kind >> 8u) & 255u;
        // Hard #1443 gate: parallax ray-box runs ONLY on sealed upper-story glass (ci 242..247, !POLISHED, !hasPane).
        upperParallax = USE_UPPER_WINDOW && UPPER_PARALLAX_ENABLED && !hasPane && isSealedUpperWindow(hit.kind);
        if (NIGHT && g.weather.z > 0.0 && ((lot.x >= 140.0 && lot.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'})) {
          upperWg = windowGlow(ciG, fine);
          if (upperWg.power > 0.0) { lamp = clamp(g.weather.z * 3.0, 0.0, 1.0); }
        }
        if (NIGHT && g.air.z > 0.0) { lamp = max(lamp, screenOf(p).a); }
        if (NIGHT && g.weather.z > 0.0) {
          let crownOwn = landmarkLight(p, max(hit.t, 1.0) * g.pixel * 0.1);
          if (crownOwn.r + crownOwn.g + crownOwn.b > 0.0) { lamp = max(lamp, clamp(g.weather.z * 3.0, 0.0, 1.0)); }
        }
        mirror = glassMirror(rd, n);
        let coated = visCoated(packed) && lp.panePaint != 0u;
        if (coated) {
          let back = coatMirror(rd, n, pagedAlbedoLinear(lp.panePaint));
          mirror = max(back.r, max(back.g, back.b));
          throws = back / mirror;
        }
        if (polished) { mirror = max(mirror, 0.62); }
        mirror *= select(1.0 - lamp, 1.0, upperParallax);
        own *= mix(0.1, 1.0, select(lamp, 0.0, upperParallax));
        effRough = 0.045;
        ask = across >= PANE_ASK && mirror * max(keep.r, max(keep.g, keep.b)) * paneFar > 0.12;
      } else {
        if (onPodiumFloor) { mirror = 0.0; }
        else {
          if (polished) { mirror = max(mirror, 0.62); }
          if (lp.trailMirror > 0.001) { mirror = max(mirror, lp.trailMirror); }
        }
        if (HAS_PUDDLES && !isWater && shadeExtra.skyReflect.w >= 0.0 && g.weather.y > 0.01 && hit.n.y > 0.5) {
          if (USE_LAYERED_ASPHALT && !FAST_SHADE) {
            if (canWet(stuff, 3u)) {
              let wetBaseRough = select(
                select(m.rough, min(m.rough, 0.22), polished),
                ${world.options.surveyedWalls ? 'mix(m.rough, markFinish.rough, markFinish.gloss)' : 'm.rough'},
                stuff == 6u,
              );
              wp = surfaceWet(p, n, packed, stuff, v1.yz, across, wetBaseRough, WET_PRIMARY, primaryWater.x);
            }
            if (wp.localWet > 0.01) {
              n = wp.rippleN;
              wetFilmW = wp.film;
              // Base Lagarde porous darkening already ran in surfaceOf/roadLayer before lighting;
              // apply only the extra damp-margin rim darkening around pools without double-darkening.
              let marginMark = ${world.options.surveyedWalls ? 'select(0.0, max(markProtected, markFinish.beads), stuff == 6u && hit.out >= 0.0)' : '0.0'};
              if (wp.dampMargin > 0.001 && wp.film > 0.001 && wp.porosity > 0.0 && marginMark < 0.5) {
                let pBase = clamp(0.80 * wp.porosity * wp.damp, 0.0, 0.85);
                let pFull = clamp(pBase + 0.05 * wp.porosity * wp.dampMargin * wp.film, 0.0, 0.85);
                let rimAlb = clamp(lp.albedo, vec3f(0.0), vec3f(1.0));
                let rimRatio = ((1.0 - pFull) * (vec3f(1.0) + rimAlb * pFull)) / max((1.0 - pBase) * (vec3f(1.0) + rimAlb * pBase), vec3f(0.05));
                own *= mix(vec3f(1.0), rimRatio, 1.0 - marginMark);
              }
              wetNight = wp.night;
              effRough = wp.rough;
              let wetMirror = wp.localWet * (0.24 + 0.72 * wp.puddle) + asphWetMirrorLift(wp.localWet, wp.puddle, wetNight);
              let grit = select(1.0, mix(asphGrit, 1.0, wp.puddle), stuff == 6u);
              mirror = max(mirror, wetMirror * grit);
              own *= mix(1.0, 0.45 + 0.55 * min(grit, 2.2), wetNight);
              ${world.options.surveyedWalls ? `if (HAS_ROAD && stuff == 6u && markFinish.coating > 0.0) {
                let film = coatingFilm(markFinish.coating, wp.localWet, wp.puddle);
                own *= film.x;
                mirror = min(1.0, mirror + film.y);
              }` : ''}
            }
          } else if (canWet(stuff, 3u)) {
            let simpleWet = primaryWater.x;
            if (simpleWet > 0.01) {
              let sDamp = fn_wet_damp(simpleWet);
              let sFilm = fn_wet_film(simpleWet);
              let dryR = select(m.rough, min(m.rough, 0.22), polished);
              effRough = fn_wet_roughness(dryR, sDamp, sFilm, 0.0, 0.0);
              wetFilmW = sFilm;
              mirror = max(mirror, sDamp * (0.12 + 0.16 * sFilm));
            }
          }
        }
        if (isWater) {
          if (waterStyle > 0.001) {
            let ws = evalStyleCWater(p, n, hit.t);
            n = stillWater(hit.kind, ws.normal);
            waterCrest = ws.crest;
            waterSpark = ws.spark;
            effRough = 0.06;
          } else {
            let ripple = vec2f(noise2(p.xz * 0.11 + shadeExtra.patWater0.xy), noise2(p.zx * 0.13 + shadeExtra.patWater0.zw)) - 0.5
              + (vec2f(noise2(p.xz * 0.37 + shadeExtra.patWater1.xy), noise2(p.zx * 0.41 + shadeExtra.patWater1.zw)) - 0.5) * 0.5;
            n = stillWater(hit.kind, normalize(n + vec3f(ripple.x, 0.0, ripple.y) * 0.16 * clamp(600.0 / hit.t, 0.0, 1.0)));
            effRough = 0.06;
          }
        }
        let wetF0Val = select(0.04, fn_wet_f0(0.04, wetFilmW, lp.metallic), !isWater && wetFilmW > 0.0);
        let omV = 1.0 - max(dot(-rd, n), 0.0);
        let omV2 = omV * omV;
        let fresnel = wetF0Val + (1.0 - wetF0Val) * (omV2 * omV2 * omV);
        mirror = clamp(mirror * asphWetFace(fresnel, wp.puddle, wetNight), 0.0, 1.0);
        if (waterDay > 0.001) {
          // Painterly coastal turquoise-to-azure depth/angle gradient (C-02/DR-03/W-01: calm turquoise water, zero mottling).
          let ndvFlat = clamp(-rd.y, 0.0, 1.0);
          let depthGrad = clamp(smoothstep(250.0, 4800.0, hit.t) * 0.64 + (1.0 - smoothstep(0.04, 0.36, ndvFlat)) * 0.36, 0.0, 1.0);
          let nearTurq = vec3f(0.056, 0.172, 0.200);
          let farAzure = vec3f(0.048, 0.130, 0.198);
          let baseBody = mix(nearTurq, farAzure, depthGrad);
          let litScale = clamp(dot(own, vec3f(0.2126, 0.7152, 0.0722)) / max(dot(lp.albedo, vec3f(0.2126, 0.7152, 0.0722)), 0.02), 0.18, 4.5);
          let waveSlope = 0.68 + 0.64 * smoothstep(-0.48, 0.48, waterCrest);
          let styledOwn = baseBody * waveSlope * litScale;
          own = mix(own, styledOwn, waterDay);
          mirror = mix(mirror, clamp(0.22 + 0.34 * fresnel, 0.22, 0.54), waterDay);
          // Gentle horizon paling (applied after aerial perspective below): stays active even when mirrors are disabled (C-02/DR-03).
          let farDistW = smoothstep(2400.0, 11000.0, hit.t);
          let horizonGrazW = smoothstep(0.048, 0.010, max(-rd.y, 0.0)) * smoothstep(1600.0, 3400.0, hit.t);
          waterPaleW = max(waterPaleW, max(farDistW, horizonGrazW * 0.80) * waterDay * dot(keep * paneFar, vec3f(0.3333)));
        }
        ask = (isWater && hit.t < select(6000.0, ${wgslF32(BAY_WATER_REFL.askEnd)}, waterStyle > 0.001))
          || (!isWater && wp.localWet > 0.01 && across >= 1.2 && hit.t < 3200.0)
          || (!isWater && (mirror > 0.0 || isRoughSpec) && across >= 2.0);
      }
      var add = own;
      var reflT = -1.0;
      if ((SHADE_CUT & 64u) == 0u && (mirror > 0.0 || isRoughSpec) && MIRRORS) {
        var back = reflect(rd, n);
        if (isWater && back.y < 0.02) { back = normalize(vec3f(back.x, 0.02, back.z)); }
        var safe = select(back, vec3f(0.00001), abs(back) < vec3f(0.00001));
        if (isWater) { safe = vec3f(abs(safe.x) * select(-1.0, 1.0, rd.x > 0.0), safe.y, abs(safe.z) * select(-1.0, 1.0, rd.z > 0.0)); }
        let reflectCloud = select(1.0, 0.38, shadeExtra.atmoInfo.y > 0.5);
        var seen = vec3f(0.0);
        // (#704) The sky a mirror shows is worked out only where nothing traced takes its place: a pixel that has a
        // traced reflection paid for the sky's colour and threw it away.
        var skyShown = true;
        if (SPLIT_REFL) {
          // Material-split path: read pre-traced & plane-ID denoised half-res reflTex with zero inline trace registers.
          if (ask) {
            let rs = sampleReflBilateral(px, hit.t, v0);
            if (rs.a >= 0.0) {
              seen = rs.rgb;
              reflT = select(-1.0, rs.a, rs.a < 59000.0);
              skyShown = false;
            }
          }
        } else if (INLINE_REFL && ask && !FAST_SHADE) { skyShown = false; }
        if (skyShown || !LAZY_MIRROR_SKY) {
          if (waterDay >= 0.999) {
            seen = max(skyWaterBasePhys(safe), vec3f(0.0));
          } else {
            seen = sky(safe, reflectCloud) * 0.8;
            if (glass) { seen = acrossStreet(safe, seen); }
            if (waterDay > 0.001) { seen = mix(seen, max(skyWaterBasePhys(safe), vec3f(0.0)), waterDay); }
          }
        }
        if (!SPLIT_REFL && INLINE_REFL && ask && !FAST_SHADE) {
          let traceDir = select(safe, select(ggxSampleDir(rd, n, effRough, vec2u(px), 0u), safe, effRough < 0.08), !isWater && !glass);
          let safeDir = select(traceDir, vec3f(0.00001), abs(traceDir) < vec3f(0.00001));
          let coarse = select(select(2.0, 3.0 + effRough * 22.0, effRough >= 0.08), 6.0, isWater);
          let roughTrace = isWater || effRough >= 0.14;
          let stepCap = select(select(64u, 48u, effRough >= 0.14 && !isWater), ${BAY_WATER_REFL.stepCap}u, isWater && waterStyle > 0.001);
          let startR = roadRayPoint(p, packed, v1.z, ROAD_UNIT) + n * (mirrorLift(packed, glass, n) / scale);
          let farHit = shadeTrace(startR, safeDir, 0.0, hit.level, stepCap, hit.t * g.pixel * coarse, g.pixel * coarse, roughTrace, isWater);
          var skySeen = vec3f(0.0);
          if (waterDay >= 0.999) {
            skySeen = max(skyWaterBasePhys(safeDir), vec3f(0.0));
          } else {
            skySeen = sky(safeDir, reflectCloud);
            if (waterDay > 0.001) { skySeen = mix(skySeen, max(skyWaterBasePhys(safeDir), vec3f(0.0)), waterDay); }
          }
          seen = skySeen;
          if (glass) { seen = select(streetInGlass(), overStreet(safeDir, skySeen), farHit.left); }
          if (farHit.t >= 0.0) {
            reflT = farHit.t;
            let reflCol = air(litReflect(startR, safeDir, farHit, shadows * 2u), safeDir, farHit.t);
            if (isWater) {
              let styleWater = waterStyle > 0.001;
              let distEnd = select(5600.0, ${wgslF32(BAY_WATER_REFL.distEnd)}, styleWater);
              let hitEnd = select(7200.0, ${wgslF32(BAY_WATER_REFL.hitEnd)}, styleWater);
              let waterFade = (1.0 - smoothstep(select(1800.0, ${wgslF32(BAY_WATER_REFL.distFrom)}, styleWater), distEnd, hit.t)) * (1.0 - smoothstep(select(2400.0, ${wgslF32(BAY_WATER_REFL.hitFrom)}, styleWater), hitEnd, farHit.t));
              seen = mix(skySeen, reflCol, waterFade);
            } else {
              seen = reflCol;
            }
          }
          if (NIGHT && wetNight > 0.0 && shadeExtra.anchorInfo.w < 0.5) {
            let lamp = wetLampHeads(startR, safeDir, farHit.t, effRough, g.pixel, hit.t);
            let signs = wetLitSigns(startR, safeDir, farHit.t, effRough, g.pixel);
            seen += lamp.rgb + signs.rgb;
            reflT = select(max(lamp.w, signs.w), min(lamp.w, signs.w), lamp.w >= 0.0 && signs.w >= 0.0);
          }
        }
        // The lit bridge, drawn out down the bay (span-light.ts). Near, the trace has met its cells: the brighter of the two.
        if (NIGHT && isWater && g.weather.z > 0.0) {
          let lights = spanMirror(p, rd, n) * clamp(g.weather.z * 1.25, 0.0, 1.0);
          // (A wave that shows the lamps does not show the sky.)
          seen = select(seen * (1.0 - 0.8 * clamp(lights.r, 0.0, 1.0)) + lights, max(seen, lights), reflT >= 0.0);
        }
        if (glass) {
          add += seen * throws * mirror;
          ${probe ? 'probeEnv += seen * throws * mirror;' : ''}
        } else if (isWater || wp.localWet > 0.01) {
          // Keep mirror weight continuous across reflection boundaries (no sharp diagonal step at shed rooflines) while modulating ripples cleanly.
          let waveMod = select(1.0, 0.68 + 0.64 * smoothstep(-0.38, 0.40, waterCrest), isWater && waterDay > 0.001);
          if (wetNight > 0.0) {
            // Style C wet night (#1082): the overcast sky and haze a soaked road mirrors are dimmed against the open sky in
            // the same direction, the lights it mirrors are lifted, and its own lamp sheens are not buried under the
            // mirror. Same on every path (split, inline, sky only past the trace's 320 m), so nothing steps at a cutoff.
            // A pixel with no traced hit (reflT < 0) shows sky, whichever sky function drew it (the split pass's
            // reflSky is whitened and on the reflected exposure), so it is its own reference: always the sky's share.
            let lumWet = vec3f(0.2126, 0.7152, 0.0722);
            var wetSkyLum = dot(seen, lumWet);
            if (reflT >= 0.0) { wetSkyLum = dot(sky(safe, reflectCloud), lumWet); }
            seen = asphWetSeen(seen, wetSkyLum, wetNight, wp.puddle);
            add = own * asphWetOwn(mirror, wp.puddle, wetNight) + seen * waveMod * mirror;
          } else {
            add = mix(own, seen * waveMod, mirror);
          }
          if (isWater && waterDay > 0.001) {
            // Style C (#1159, #1288): reflections of piers, wharves, bridge footings and towers read darker and stronger,
            // weighted by how much darker the reflection is than the open sky in the same direction (continuous: no
            // reflT >= 0 edge). Soft within ~30 m (the shed's edge at the eye), strong past ~120 m of the water's or the
            // reflected thing's distance (a Bay Bridge tower 2 km off, seen in water near the eye), gone where traces end.
            let lumW = vec3f(0.2126, 0.7152, 0.0722);
            var openSky = max(dot(seen, lumW), 1e-4);
            if (!(skyShown && waterDay >= 0.999)) {
              openSky = max(dot(max(skyWaterBasePhys(safe), vec3f(0.0)), lumW), 1e-4);
            }
            let occluded = clamp(1.0 - dot(seen, lumW) / openSky, 0.0, 1.0);
            let occDist = max(hit.t, reflT);
            let occW = mix(${wgslF32(BAY_WATER_REFL.occludedNear)}, ${wgslF32(BAY_WATER_REFL.occludedFar)}, smoothstep(${wgslF32(BAY_WATER_REFL.occludedFrom)}, ${wgslF32(BAY_WATER_REFL.occludedTo)}, occDist))
              * (1.0 - smoothstep(${wgslF32(BAY_WATER_REFL.occludedFadeFrom)}, ${wgslF32(BAY_WATER_REFL.occludedFadeTo)}, hit.t));
            add = mix(add, seen * waveMod * 0.86, occluded * occW * waterDay);
          }
          ${probe ? 'probeEnv += seen * mirror;' : ''}
        } else if (isRoughSpec) {
          let rF0 = mix(vec3f(0.04), lp.albedo, lp.metallic);
          let omV = 1.0 - max(dot(-rd, n), 0.0);
          let omV2 = omV * omV;
          let rFres = rF0 + (max(vec3f(1.0 - effRough), rF0) - rF0) * (omV2 * omV2 * omV);
          let roughFade = smoothstep(2.0, 4.0, across) * (1.0 - smoothstep(1800.0, 2400.0, hit.t));
          let rWeight = clamp((1.0 - effRough * 0.72) * roughFade, 0.0, 0.85);
          add = mix(own, own * (vec3f(1.0) - rFres * 0.55) + seen * rFres, rWeight);
          ${probe ? 'probeEnv += seen * rFres * rWeight;' : ''}
        } else {
          add = mix(own, seen, mirror);
          ${probe ? 'probeEnv += seen * mirror;' : ''}
        }
        if (isWater) {
          let flat = reflect(rd, vec3f(0.0, 1.0, 0.0));
          let toward = dot(normalize(flat.xz + vec2f(0.0001, 0.0)), vec2f(g.skyHorizonSun.a, g.cloudTint.a));
          let rise = flat.y - g.sun.y;
          let glint = 0.35 + 1.3 * noise2(p.xz * 0.05 + shadeExtra.patGlint.xy) * noise2(p.zx * 0.21 + shadeExtra.patGlint.zw);
          add += mix(vec3f(0.8, 0.86, 1.0) * 0.25 * shadeExtra.gtaoInfo.w, g.lightSun.rgb * 3.6, g.day) * pow(max(toward, 0.0), 300.0) * exp(-rise * rise * 5.0) * glint;
          if (waterDay > 0.001) {
            // Style C (#1159): separated crisp sun-glint highlights on fine sunlit wave crests (matching C-02 & DR-03).
            let clearDay = waterDay * (1.0 - shadeExtra.skyOvercast.x * 0.85);
            let distFadeW = 1.0 - smoothstep(2600.0, 7200.0, hit.t);
            let Hw = normalize(g.sun - rd);
            let ndhW = max(dot(n, Hw), 0.0);
            let sunDirXZ = normalize(g.sun.xz + vec2f(0.0001, 0.0));
            let viewDirXZ = normalize(rd.xz + vec2f(0.0001, 0.0));
            let sunLane = 0.28 + 0.72 * smoothstep(-0.18, 0.42, dot(viewDirXZ, sunDirXZ));
            let crestMask = smoothstep(0.04, 0.36, waterCrest);
            let facetGlint = smoothstep(0.46, 0.88, ndhW) * waterSpark;
            let sunGlint = facetGlint * 1.95 * (0.40 + 0.60 * crestMask) * sunLane * clearDay * distFadeW;
            let directSpec = pow(ndhW, 48.0) * 1.85 * (0.12 + 1.55 * waterSpark) * (0.30 + 0.70 * crestMask) * clearDay * distFadeW;
            add += g.lightSun.rgb * vec3f(1.0, 0.98, 0.94) * min(sunGlint + directSpec, 1.85);
          }
        }
        if (!hasPane && ((glass && mirror > 0.55 && lamp < 0.25) || (!glass && wp.puddle > 0.45 && mirror > 0.45))) {
          useReflVel = true;
          reflVirtT = select(-1.0, hit.t + reflT, reflT >= 0.0);
        }
      }
      if (glass) {
        var glass2Col = glassTint(hit.kind, 1.5);
        if (lp.panePaint != 0u) {
          let absorb2 = max(vec3f(1.0) - clamp(pagedAlbedoLinear(lp.panePaint), vec3f(0.04), vec3f(0.98)), vec3f(0.02));
          glass2Col = exp(-absorb2 * 1.5 * 0.45);
        }
        let through2 = glass2Col * 0.94 * (1.0 - mirror) * select(1.0 - lamp, 1.0, upperParallax);
        var room2 = (g.lightFill.rgb * 0.3 + g.lightSun.rgb * g.lightSun.a * 0.12) * 0.35 * INDOORS;
        if (upperParallax) {
          let fineU = hit.cell * i32(1u << hit.level);
          let lvhU = g.level[hit.level];
          let qcU = clamp((p - lvhU.boxMin) * lvhU.scale - vec3f(hit.cell - lvhU.cells), vec3f(0.0), vec3f(0.999));
          let ciU = (hit.kind >> 8u) & 255u;
          let darkU = select(0.0, g.weather.z, NIGHT && g.weather.z > 0.0);
          var wgU = upperWg;
          if (!(NIGHT && g.weather.z > 0.0)) { wgU = windowGlow(ciU, fineU); }
          room2 = upperRoomParallax(rd, n, fineU, qcU, ciU, v1.y, v1.z, wgU.power, wgU.tint, darkU);
        }
        // Glass a long way behind a pane is the window across the room, with the day in it. Glass close behind it is the same
        // window over again, cut coarser, and what is in there is the room: a shop past 30 m was a slab of sky (#2580).
        let dayBehind = hasPane && hit.t - v1.y > WINDOW_ACROSS;
        add += through2 * select(room2, overStreet(rd, skyBasePhys(vec3f(rd.x, max(rd.y, 0.02) * 0.3, rd.z))) * 0.7, dayBehind);
        probeTransOut = vec4f(through2, clamp(1.0 - max(through2.r, max(through2.g, through2.b)), 0.0, 1.0));
      }
      if (hasPane) {
        add = mix(add, hazeColour(rd), 1.0 - (1.0 - haze(rd, hit.t)) / max(1.0 - haze(rd, first), 0.0001));
      }
      col += keep * paneFar * add;
      visT = hit.t;

      // Voxel property-driven reactive weight + demodulation albedo for TSR (Pillar C/D).
      if (isWater) {
        reactive = max(reactive, 0.70);
      } else if (stuff == 15u || lamp > 0.15) {
        reactive = max(reactive, 0.45);
      } else if (glass) {
        reactive = max(reactive, select(clamp(mirror * (1.0 - mirror) * 2.4 + 0.12, 0.12, 0.55), 0.15, useReflVel));
      } else if (stuff == 13u) {
        reactive = max(reactive, 0.18);
      } else if (wp.localWet > 0.01) {
        reactive = max(reactive, clamp(mirror * 0.50 + wp.puddle * 0.22, 0.0, 0.65));
      }

      let isMetal = !onPodiumFloor && stuff == 12u && (((hit.kind & 128u) != 0u) || ((hit.kind >> 8u) & 255u) == 0u);
      if (!onPodiumFloor && !hasPane && !glass && !isWater && !isMetal && stuff != 15u && lamp < 0.05 && mirror < 0.22 && first < 16000.0) {
        var atmT = haze(rd, first);
        if (FOGGY) { atmT = clamp(atmT + fogged(rd, first).x, 0.0, 1.0); }
        let distFade = 1.0 - smoothstep(8000.0, 16000.0, first);
        let demodMix = (1.0 - smoothstep(0.10, 0.45, atmT)) * (1.0 - smoothstep(0.05, 0.22, mirror)) * distFade;
        demodAlbedo = mix(vec3f(1.0), clamp(lp.albedo, vec3f(0.25), vec3f(1.0)), demodMix);
      }
    }
  }

  let studioDarkFs = select(0.0, tubeLights.header.y, USE_STUDIO_PODIUM);
  if ((SHADE_CUT & 128u) == 0u && first >= 0.0) {
    if (USE_STUDIO_PODIUM && studioDarkFs > 0.001) {
      let pFirst = g.eye + rd * first;
      let dStage = length((pFirst - tubeLights.stage.xyz).xz);
      let rOut = max(tubeLights.stage.w, 80.0);
      let vfStart = select(0.18, wbKnobs.floorVoid.z, wbKnobs.floorVoid.z >= 0.0);
      let vfEnd = select(0.72, wbKnobs.floorVoid.w, wbKnobs.floorVoid.w >= 0.0);
      let v0f = smoothstep(rOut * vfStart, rOut * max(vfEnd, vfStart + 0.01), dStage);
      let voidFade = (v0f * (1.45 - 0.45 * v0f)) * studioDarkFs;
      probeVoidOut = voidFade;
      let voidCol = vec3f(0.0002, 0.0003, 0.0005);
      let atmoScale = 1.0 - studioDarkFs;
      if (atmoScale > 0.001) {
        col = mix(col, hazeColour(rd), haze(rd, first) * atmoScale);
      }
      col = mix(col, voidCol, voidFade);
      // Composite physical backlit nfs-neon V-wall cyclorama AFTER voidFade so it stands seamlessly on the podium floor
      // all the way down to y = 0.0 with zero horizontal horizon cutoff (garage ref B)!
      let wallHitFs = evalNeonVWall(g.eye, rd, first);
      if (wallHitFs.a > 0.5) {
        col = wallHitFs.rgb;
      }
    } else {
      col = surfaceAirLazy(col, rd, first, jitUV);
      if (waterPaleW > 0.0) {
        let paleL = dot(col, vec3f(0.2126, 0.7152, 0.0722));
        let mistTarget = mix(vec3f(paleL), col, 0.44) * 1.05 + vec3f(0.006, 0.012, 0.018);
        col = mix(col, mistTarget, waterPaleW * 0.38);
      }
    }
  }
  if ((SHADE_CUT & 128u) == 0u && FOGGY && studioDarkFs < 0.99) { col = mix(col, inFog(col, rd, select(1e7, first, first >= 0.0)), 1.0 - studioDarkFs); }
  ${probe ? `let ps = u32(probeSlot);
  let hdrOut = max(col, vec3f(0.0));
  let pRow = i32(ps);
  textureStore(probeWorldTex, vec2i(0, pRow), vec4f(probeAlbedoOut, probeRoughVal));
  textureStore(probeWorldTex, vec2i(1, pRow), vec4f(probeDiffuse, select(2.0, 1.0, hitValid)));
  textureStore(probeWorldTex, vec2i(2, pRow), vec4f(probeClearcoat, probeCoatFactor));
  textureStore(probeWorldTex, vec2i(3, pRow), vec4f(probeEnv, 1.0));
  textureStore(probeWorldTex, vec2i(4, pRow), probeTransOut);
  textureStore(probeWorldTex, vec2i(5, pRow), vec4f(hdrOut, probeVoidOut));
  textureStore(probeWorldTex, vec2i(6, pRow), vec4f(1.0, f32(hit.kind), 0.0, 0.0));
  return vec4f(0.0);` : `let depth = depthOf(visT, rd);
  let velT = select(visT, reflVirtT, useReflVel);
  let isSwayLeaf = HAS_SOFT && USE_FOLIAGE_SHADE && !useReflVel && isFoliageMeta(packed, v1.z);
  let swayDelta = select(vec2f(0.0), unpackFoliageDeltaXZ(v1.z), isSwayLeaf);
  let vel = motionVectorSway(rd, velT, jitUV, swayDelta);
  if (isSwayLeaf) { reactive = max(reactive, clamp(length(swayDelta) * 1.25, 0.0, 0.22)); }
  let surfAux = vec4f(demodAlbedo, clamp(reactive, 0.0, 0.90));
  // (\`first\` is where the ray met the pane.)
  let seenThrough = select(vec4f(0.0), vec4f(keep, first), paneSeen);

  if ((g.flags & 4u) != 0u) {
    let h = f32(work) / 128.0;
    return Drawn(vec4f(h * 2.0, h * h * 2.0, pow(h, 4.0) * 2.0, 1.0), vel, surfAux, seenThrough, depth);
  }
  if ((g.flags & 8u) != 0u) {
    if ((SHADE_CUT & 28672u) != 0u) { work = tally; }
    return Drawn(vec4f(f32(work & 255u) / 255.0, f32(work >> 8u) / 255.0, 0.0, 1.0), vel, surfAux, seenThrough, depth);
  }
  if (hitValid && (g.flags & (4u | 8u | 16u)) == 0u) {
    col = hoverHighlight(col, v0, shadeExtra.hover);
  }
  return Drawn(vec4f(max(col, vec3f(0.0)), outAlpha), vel, surfAux, seenThrough, depth);`}
}
`
}
