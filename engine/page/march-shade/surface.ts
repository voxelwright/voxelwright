// Base material of the primary hit. The fitted geometry comes from litPrimary (#2646).
import { STYLE_C_HILL } from './common.ts'
import { STYLE_C, styleCWallWgsl } from '../style.ts'
import { wgslF32 } from '../march-shade-wgsl.ts'
import { UPPER_WINDOW_CI_MIN } from '../upper-window.ts'
import type { World } from '../world.ts'

export function surfaceWgsl(world: World): string {
  return /* wgsl */ `
// The fitted normal can differ from the face used by paint and shadows on a slope.
struct SurfaceGeometry {
  at: vec3f, n: vec3f, face: vec3f, slope: bool,
  faced: bool, onWall: bool, kerbFace: bool,
}

struct SurfaceFlags { paged: bool, rubble: bool, translucent: bool }

struct Surface {
  albedo: vec3f, n: vec3f, geoN: vec3f,
  rough: f32, metallic: f32, f0: vec3f, ao: f32, emissive: f32,
  wet: f32, puddle: f32, cls: u32, stuff: u32, flags: SurfaceFlags,

  // Keep the authored surface separate from the directional mip for deferred layers.
  dirMipUsed: bool, dirSggxRough: f32, dirRecess: f32,
  dirEmissive: f32, dirEmissiveTint: vec3f,
  at: vec3f, slope: bool, farHillW: f32, hillFoldN: vec3f,
  bwSmooth: bool, bwRough: f32, bwEmit: f32, retro: f32,
}

// One exit keeps Metal's inlined struct return cheap to compile.
fn surfaceOf(ro: vec3f, rd: vec3f, hit: Hit, p: vec3f, v0Center: vec4u, roadMeta: f32,
             stuff: u32, paintKind: u32, seawallWater: bool, qc: vec3f, lvInvScale: f32,
             geo: SurfaceGeometry) -> Surface {
  var at = geo.at;
  var n = geo.n;
  var face = geo.face;
  var slope = geo.slope;
  let faced = geo.faced;
  let onWall = geo.onWall;
  let kerbFace = geo.kerbFace;
  let m = looks.material[stuff];
  // Phase 5 (#1767): Unpack full 32-bit SurfaceAttr once per visible pixel (RGB565 linear albedo,
  // sqrt(r) roughness, metallic, HDR emissive, materialClass, flags) without collapsing to 8-bit palette.
  var pagedSurf = PagedSurface(vec3f(0.0), m.rough, m.metallic, m.glow, stuff, false, false, false);
  if ((hit.kind & 64u) == 0u && !seawallWater) {
    let pagedHit = pagedSurfaceHitAt(hit.cell - g.level[hit.level].cells, hit.level);
    let unpacked = pagedUnpackSurface(pagedHit.x);
    if (unpacked.valid && unpacked.materialClass == stuff) {
      pagedSurf = unpacked;
    }
  }
  var albedo = vec3f(0.0);
  var dirSggxRough = 0.045;
  var dirRecess = 0.0;
  var dirEmissive = pagedSurf.emissive;
  var dirEmissiveTint = pagedSurf.albedo;
  var dirMipUsed = false;
  let dm = primaryDirectionalMip(hit, n, v0Center, roadMeta, pagedSurf.valid);
  if (dm.valid) {
    dirMipUsed = true;
    albedo = dm.albedo;
    if (shadeExtra.pagedMipInfo.z >= 2u) { dirSggxRough = dm.sggxRough; }
    if (shadeExtra.pagedMipInfo.z >= 3u) { dirRecess = dm.recessContrast; }
    if (dm.emissive > 0.005) {
      dirEmissive = max(dirEmissive, dm.emissive);
      dirEmissiveTint = dm.emissiveTint;
    }
  }
  ${world.options.surveyedWalls ? `if (onWall && !FAST_SHADE) {
    let tint = (paintKind >> 8u) & 255u;
    let plain = select(select(m.colour, looks.palette[tint].rgb${STYLE_C ? ` * ${styleCWallWgsl('stuff', 'tint')}` : ''}, tint != 0u), pagedSurf.albedo${STYLE_C ? ` * ${styleCWallWgsl('stuff', 'tint')}` : ''}, pagedSurf.valid);
    let pixel = hit.t * g.pixel / ROAD_UNIT;
    let lean = vec2f(abs(dot(rd, n)), sqrt(max(1.0 - rd.y * rd.y, 0.0)));
    albedo = wallFinish(paintKind, plain, vec3f(p.x, p.y - g.sea, p.z) / ROAD_UNIT, n, vec2f(pixel) / max(lean, vec2f(0.12)));
  } else if (stuff == 6u && n.y > 0.5 && (paintKind & 16u) == 0u && !FAST_SHADE) {
    // The old colour varied by whole block and re-seeded whenever the road
    // climbed a cell. Keep the material tint and get wear from continuous XZ.
    let tint = (paintKind >> 8u) & 255u;
    albedo = select(select(m.colour, looks.palette[tint].rgb, tint != 0u), select(pagedSurf.albedo, albedo, dirMipUsed), pagedSurf.valid);
  } else if (pagedSurf.valid) {
    let tint = (paintKind >> 8u) & 255u;
    let richBase = select(pagedSurf.albedo, albedo, dirMipUsed);
    albedo = select(richBase${STYLE_C ? ` * ${styleCWallWgsl('stuff', 'tint')}` : ''}, m.colour, stuff == 11u && tint >= ${UPPER_WINDOW_CI_MIN}u);
  } else if (FAST_SHADE) {
    // Palette fallback for cells without an authored surface. Leave out procedural grain.
    albedo = paintBase(paintKind);
  } else {
    albedo = paint(paintKind, hit.cell * i32(1u << hit.level), face, select(0.0, 1.0, hit.level == 0u && faced), qc, select(0.0, 1.0 / (max(hit.t, 1.0) * g.pixel), hit.level == 0u && faced));
  }` : `if (pagedSurf.valid) {
    let tint = (paintKind >> 8u) & 255u;
    let richBase = select(pagedSurf.albedo, albedo, dirMipUsed);
    albedo = select(richBase${STYLE_C ? ` * ${styleCWallWgsl('stuff', 'tint')}` : ''}, m.colour, stuff == 11u && tint >= ${UPPER_WINDOW_CI_MIN}u);
  } else {
    albedo = paint(paintKind, hit.cell * i32(1u << hit.level), face, select(0.0, 1.0, hit.level == 0u && faced), qc, select(0.0, 1.0 / (max(hit.t, 1.0) * g.pixel), hit.level == 0u && faced));
  }`}
  // Style C (#1159, #1288): distant hillside terrain is shaded by broad world-space macro folds instead of coarse voxel
  // faces, their 16.7 m albedo patches (warmA) and their sun-map self-shadow speckle (W-01, C-03). Two bands, combined
  // by max: by day from 3.2 km (Angel Island at ~6 km, unchanged), and at every hour from ${STYLE_C_HILL.midFrom / 10} m to
  // ${STYLE_C_HILL.midTo / 10} m (the Marin ridge behind the north approach in fog-dawn read as alternating dark-teal
  // and olive rectangles). Nothing nearer than ${STYLE_C_HILL.midFrom / 10} m is touched: street and park trees keep their own shading.
  let hillDetail = !FAST_SHADE && shadeExtra.skyReflect.z > 0.001;
  var farHillW = 0.0;
  var hillFold = 0.5;
  var hillFoldN = vec3f(0.0, 1.0, 0.0);
  if (hillDetail && hit.t > ${wgslF32(STYLE_C_HILL.midFrom)} && (stuff == 1u || stuff == 2u || stuff == 3u || stuff == 4u || stuff == 13u)) {
    let dayHillW = smoothstep(32000.0, 48000.0, hit.t) * smoothstep(0.25, 0.65, g.day);
    let midHillW = smoothstep(${wgslF32(STYLE_C_HILL.midFrom)}, ${wgslF32(STYLE_C_HILL.midTo)}, hit.t);
    farHillW = max(dayHillW, midHillW) * shadeExtra.skyReflect.z;
    let wq = (p.xz + shadeExtra.anchorInfo.xz) * 0.00042;
    let fold0 = noise2(wq) * 0.7 + noise2(wq * 2.3 + vec2f(5.1, 2.7)) * 0.3;
    let foldX = noise2(wq + vec2f(0.3, 0.0)) * 0.7 + noise2((wq + vec2f(0.3, 0.0)) * 2.3 + vec2f(5.1, 2.7)) * 0.3;
    let foldZ = noise2(wq + vec2f(0.0, 0.3)) * 0.7 + noise2((wq + vec2f(0.0, 0.3)) * 2.3 + vec2f(5.1, 2.7)) * 0.3;
    hillFold = smoothstep(0.30, 0.70, fold0);
    hillFoldN = normalize(vec3f(-(foldX - fold0) * 2.2, 1.0, -(foldZ - fold0) * 2.2));
  }
  if (stuff == 3u && hillDetail) {
    // Style C (#1159): smooth hillside lawn with stationary irregular sunlit olive patches (no per-cell stippling, matching C-03).
    let warmA = noise2(p.xz * 0.006 + shadeExtra.patDeep4.zw);
    let warmB = noise2(p.xz * 0.023 + shadeExtra.patPuddle.xy);
    let warmG = smoothstep(0.28, 0.78, warmA * 0.65 + warmB * 0.35);
    let patchG = noise2(p.xz * 0.023 + shadeExtra.patPuddle.xy + vec2f(7.3, 1.9)) - 0.5;
    let tuftG = noise2(p.xz * 0.071 + shadeExtra.patPuddle.zw) - 0.5;
    let coolHill = vec3f(0.105, 0.195, 0.046);
    let warmOlive = vec3f(0.255, 0.300, 0.068);
    var cleanGrass = mix(coolHill, warmOlive, clamp(warmG * 0.76 + patchG * 0.32 + 0.10, 0.0, 1.0)) * (0.94 + patchG * 0.12 + tuftG * 0.05);
    // Converge distant hillside grass (>800 m, e.g. Angel Island) into broad warm-olive sunlit folds and cooler olive shade (W-01).
    let farHillG = smoothstep(8000.0, 22000.0, hit.t);
    let hillFoldG = mix(smoothstep(0.28, 0.74, warmA), hillFold, farHillW);
    let hillOliveG = mix(vec3f(0.042, 0.095, 0.022), vec3f(0.150, 0.215, 0.024), hillFoldG);
    cleanGrass = mix(cleanGrass, hillOliveG, farHillG * 0.94);
    albedo = mix(albedo, max(cleanGrass, vec3f(0.035, 0.072, 0.018)), shadeExtra.skyReflect.z);
    // Soften vertical 10 cm grass terrace risers so low dawn sun never paints diagonal rows of bright yellow dots on slopes,
    // and flatten coarse >2 km hillside step normals so distant slopes show broad olive folds without blue shadow flecks.
    if (n.y < 0.88) {
      let riserTilt = mix(0.84, 0.98, farHillG);
      n = normalize(mix(n, vec3f(0.0, 1.0, 0.0), riserTilt * shadeExtra.skyReflect.z));
    }
  } else if (stuff == 13u && hillDetail) {
    // Style C (#1159): warm natural olive-leaf greens without vivid lime peaks or crushed near-black undersides (W-01/C-03).
    let olive = vec3f(albedo.r * 1.24 + albedo.g * 0.10, albedo.g * 0.93, albedo.b * 0.78);
    let leafLum = dot(olive, vec3f(0.2126, 0.7152, 0.0722));
    var balanced = max(mix(olive, vec3f(leafLum), 0.16), vec3f(0.042, 0.082, 0.024));
    // Converge distant hillside canopy (>800 m) toward broad warm-olive sunlit folds and deeper shaded folds.
    let farHillL = smoothstep(8000.0, 22000.0, hit.t);
    let hillFoldL = mix(smoothstep(0.28, 0.74, noise2(p.xz * 0.006 + shadeExtra.patDeep4.zw)), hillFold, farHillW);
    let hillOliveL = mix(vec3f(0.034, 0.078, 0.018), vec3f(0.125, 0.185, 0.022), hillFoldL);
    balanced = mix(balanced, hillOliveL, farHillL * 0.94);
    albedo = mix(albedo, balanced, shadeExtra.skyReflect.z);
    if (farHillL > 0.01 && n.y < 0.88) {
      n = normalize(mix(n, vec3f(0.0, 1.0, 0.0), 0.98 * farHillL * shadeExtra.skyReflect.z));
    }
  } else if ((stuff == 1u || stuff == 2u || stuff == 4u) && hillDetail && hit.t > 14000.0) {
    // Distant bare/rock/soil hillside coarse faces (>1.4 km, e.g. Angel Island): blend stray flecks into broad olive hillside folds.
    let farHillE = smoothstep(14000.0, 24000.0, hit.t) * shadeExtra.skyReflect.z;
    let hillFoldE = mix(smoothstep(0.28, 0.74, noise2(p.xz * 0.006 + shadeExtra.patDeep4.zw)), hillFold, farHillW);
    let hillOliveE = mix(vec3f(0.040, 0.088, 0.020), vec3f(0.140, 0.200, 0.024), hillFoldE);
    albedo = mix(albedo, hillOliveE, farHillE * 0.92);
    if (n.y < 0.88) {
      n = normalize(mix(n, vec3f(0.0, 1.0, 0.0), 0.98 * farHillE));
    }
  }
  // (test/autotile.mjs switches the trims off by this line's first words: keep them.)
  if (AUTOTILE && !slope && (SHADE_CUT & 4u) == 0u && faced && hit.level == 0u) { albedo = autotile(albedo, paintKind, hit.cell, hit.level, n, qc, 1.0 / (max(hit.t, 1.0) * g.pixel)); }
  if (seawallWater) { albedo *= 0.84; }
  if ((hit.kind & 16u) != 0u) { albedo = max(albedo, vec3f(0.16)); }
  var bwRough = 0.0;
  var bwSmooth = false;
  var bwAo = 1.0;
  var bwEmit = 0.0;
  // The binder, beads, local lights and mirror share one exposure.
  // Compute rainSkyVisibility at this single site for all wettable top faces so fs() never inlines a second verticalSkyColumn (#1597).
  primaryWater = vec2f(g.weather.y, 0.0);
  // Ground risers can shade as treads. Other materials use the original hit normal.
  let paving = stuff == 6u || stuff == 7u;
  let wetTop = select(hit.n.y, n.y, paving) > 0.5;
  if (g.weather.y > 0.01 && canWet(stuff, select(0u, 3u, wetTop))
      && (paving || (USE_LAYERED_ASPHALT && !FAST_SHADE && shadeExtra.skyReflect.w >= 0.0))) {
    primaryWater = surfaceWater(roadRayPoint(p, v0Center.w, roadMeta, ROAD_UNIT), hit.level, v0Center.w, true);
  }
  // Retroreflection share (see retroLocalLights): 1 for sign sheeting, RETRO_PAINT for beaded lane paint.
  var retro = 0.0;
  ${world.options.surveyedWalls ? `if ((SHADE_CUT & 32u) == 0u) {
  let bw = bwSurface(albedo, n, stuff, ro, rd, hit.t, p.y - g.sea, hit.level);
  albedo = bw.albedo;
  if (bw.smoothed) { n = bw.n; face = n; slope = true; at = p + n * (1.5 * lvInvScale); bwSmooth = true; bwAo = bw.ao; }
  bwRough = bw.rough;
  bwEmit = bw.emit;
  // The Broadway Tunnel's sign legend is sheeting; its own glow (bw.emit) is only the night floor under the lobe.
  if (stuff == 12u && bwSmooth && bwEmit > 0.0) { retro = 1.0; }
  if ((paintKind & 0xff1fu) == 0x0607u && !bw.skipMarks && n.y > -0.1 &&
      (refinedRoad(v0Center.w, roadMeta) || roadMeta <= -5.0 || kerbFace || hit.level == 1u)) {
    let walk = sidewalkLook(albedo, ro, rd, hit.t, n, roadMeta, FAST_SHADE);
    albedo = walk.colour;
    n = walk.face;
    face = n;
    // The surveyed line has settled which way this face looks, so no step of the stair under it is bevelled (#2591).
    if (n.y < 0.5) { slope = true; }
  }
  if (((stuff == 6u && hit.out >= 0.0 && n.y > 0.5) || (stuff == 7u && n.y > 0.5 && (hit.kind & 16u) == 0u)) && !bw.skipMarks) {
    let railsOnly = stuff == 7u;
    let markings = marked(albedo, ro, rd, hit.t, railsOnly);
    albedo = markings.rgb;
    if (!railsOnly) {
      // Paint is the beads' light against the pixel's own, so a thin far line returns its share and steel returns none;
      // beads flooded by rain return less.
      let paint = markFinish.beads;
      retro = RETRO_PAINT * paint * (1.0 - 0.6 * primaryWater.x);
      // The inset lenses stand above the water film and return headlights
      // like sign sheeting. Without an aligned light they stay dark.
      retro = max(retro, markings.a);
    }
  }
  }` : ''}

  var result: Surface;
  result.albedo = albedo;
  result.n = n;
  result.geoN = face;
  result.rough = pagedSurf.roughness;
  result.metallic = pagedSurf.metallic;
  result.f0 = mix(vec3f(0.04), albedo, pagedSurf.metallic);
  result.ao = bwAo;
  result.emissive = pagedSurf.emissive;
  // The finish pass still calls surfaceWet with the final normal and roughness.
  // primaryWater.y carries parking cover, not puddle coverage.
  result.wet = primaryWater.x;
  result.puddle = 0.0;
  result.cls = pagedSurf.materialClass;
  result.stuff = stuff;
  result.flags = SurfaceFlags(pagedSurf.valid, pagedSurf.rubble, pagedSurf.translucent);
  result.dirMipUsed = dirMipUsed;
  result.dirSggxRough = dirSggxRough;
  result.dirRecess = dirRecess;
  result.dirEmissive = dirEmissive;
  result.dirEmissiveTint = dirEmissiveTint;
  result.at = at;
  result.slope = slope;
  result.farHillW = farHillW;
  result.hillFoldN = hillFoldN;
  result.bwSmooth = bwSmooth;
  result.bwRough = bwRough;
  result.bwEmit = bwEmit;
  result.retro = retro;
  return result;
}

// Lightweight glass-pane own-light evaluator (avoids duplicating litPrimary for the front pane of transparent glass).
`
}
