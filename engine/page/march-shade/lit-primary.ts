// The shade pass WGSL, split from march-shade.ts (#1603). `shadeCode` joins the chunks back into one module.
import { STEP_WALLS, STYLE_C_HILL } from './common.ts'
import { BARE_WOOD, LEAF_LAMP } from '../march/materials.ts'
import { STYLE_C, styleCWallWgsl, nightGlowAtWgsl } from '../style.ts'
import { wgslF32 } from '../march-shade-wgsl.ts'
import { BRICK_SURF_TUNE } from '../brick-surface-wgsl.ts'
import { UPPER_WINDOW_CI_MIN } from '../upper-window.ts'
import type { World } from '../world.ts'

/** `litPrimary`: the colour of what the eye sees first, from material, sun, sky, local lights, GI and weather. */
export function litPrimaryWgsl(world: World, useF16: boolean, probe: boolean, canGroundTrails: boolean): string {
  return /* wgsl */ `fn litPrimary(ro: vec3f, rd: vec3f, hit: Hit, shadows: u32, px: vec2i, screenUv: vec2f, v0Center: vec4u, roadMeta: f32) -> PrimaryLit {
  let rawStuff = hit.kind & 15u;
  let p = ro + rd * hit.t;
  let seawallWater = rawStuff == 5u && (abs(hit.n.y) < 0.5 || !waterFace(hit.kind, p.y - g.sea));
  let stuff = select(rawStuff, 7u, seawallWater);
  var m = looks.material[stuff];
  // Phase 5 (#1767): Unpack full 32-bit SurfaceAttr once per visible pixel (RGB565 linear albedo,
  // sqrt(r) roughness, metallic, HDR emissive, materialClass, flags) without collapsing to 8-bit palette.
  var pagedHit = vec2u(0u, 0u);
  var pagedSurf = PagedSurface(vec3f(0.0), m.rough, m.metallic, m.glow, stuff, false, false, false);
  if ((hit.kind & 64u) == 0u && !seawallWater) {
    pagedHit = pagedSurfaceHitAt(hit.cell - g.level[hit.level].cells, hit.level);
    let unpacked = pagedUnpackSurface(pagedHit.x);
    if (unpacked.valid && unpacked.materialClass == stuff) {
      pagedSurf = unpacked;
      m.rough = unpacked.roughness;
      m.metallic = unpacked.metallic;
      m.glow = unpacked.emissive;
    }
  }
  let paintKind = select(hit.kind, 7u, seawallWater);
  var at = p;
  var n = hit.n;
  let faced = dot(n, n) >= 0.5;
  if (!faced) { n = -rd; }
  let lvScale = g.level[hit.level].scale;
  let lvInvScale = 1.0 / lvScale;
  let lvCells = g.level[hit.level].cells;
  let qc = clamp((p - g.level[hit.level].boxMin) * lvScale - vec3f(hit.cell - lvCells), vec3f(0.0), vec3f(0.999));
  var face = n;
  // Drawn on the wall's own plane (wall-surface.ts): nothing below may read a step's face, terrace or bevel into it.
  let onWall = ${world.options.surveyedWalls ? 'refinedWall(v0Center.w, roadMeta)' : 'false'};
  let ground = !onWall && (rawStuff == 1u || rawStuff == 3u || rawStuff == 4u || rawStuff == 6u || rawStuff == 7u);
  var slope = onWall;
  if (onWall) { at = p + n * (0.95 * lvInvScale); }
  var kerbFace = false;
  // A ground tread (or a riser lit as one, below) whose shade may be only the next terrace's (terraceUpSun).
  var tread = ground && faced && hit.n.y > 0.5 && hit.level <= 2u;
  // All ground risers need the top normal, even on Min. Otherwise the road
  // paint ends partway up hills and grass and pavement break into stripes.
  if ((SHADE_CUT & 2u) == 0u && ground && faced && shadows == 1u && abs(n.y) < 0.5) {
    let c = hit.cell - lvCells;
    let kerb = ${world.options.surveyedWalls ? 'stuff == 7u && ((kindNear(c + vec3i(n) - vec3i(0, 1, 0), hit.level) & 15u) == 6u || (kindNear(c + vec3i(n) * 2 - vec3i(0, 1, 0), hit.level) & 15u) == 6u)' : 'false'};
    // (In far cells the ground before a step is three cells deep at least: a hill of one in three. A tower that
    // draws in as it rises is a ledge a cell or two deep every few storeys: lit as ground, each was a bright line
    // across a wall in shade, #255.)
    let ledge = ${world.options.surveyedWalls && STEP_WALLS ? 'hit.level > 2u && !(solidNear(c + vec3i(n) * 2 - vec3i(0, 1, 0), hit.level) && solidNear(c + vec3i(n) * 3 - vec3i(0, 1, 0), hit.level))' : 'false'};
    let aboveK = kindNear(c + vec3i(0, 1, 0), hit.level);
    // On a fine-carved curb or graded road column, the cell above holds the fine curb/road top, not a wall over the road (#1114).
    let clearAbove = aboveK == 0u || ((hit.kind & 64u) != 0u && stuff == 6u && (aboveK & 64u) != 0u && ((aboveK & 15u) == 6u || (aboveK & 15u) == 7u));
    if (!kerb && !ledge && clearAbove && solidNear(c + vec3i(n) - vec3i(0, 1, 0), hit.level)) {
      at = select((vec3f(c) + vec3f(0.5, 1.0, 0.5)) * lvInvScale + g.level[hit.level].boxMin, p + vec3f(0.0, 0.15 * lvInvScale, 0.0), (hit.kind & 64u) != 0u && stuff == 6u);
      n = vec3f(0.0, 1.0, 0.0);
      face = n;
      slope = true;
      tread = hit.level <= 2u;
    }
    ${world.options.surveyedWalls ? `kerbFace = !slope && kerb && hit.level <= 1u;
    if (!FAST_SHADE && !slope && stuff == 7u && hit.level <= 1u && (kerb || (hit.kind & 64u) != 0u)) {
      // Smooth curved/diagonal kerb normal from the road/sidewalk ground band two cells below, immune to street slope (#1114).
      var kOut = vec2f(0.0);
      var kRoad = false;
      var kPave = false;
      for (var i = 0u; i < 8u; i++) {
        let mk = kindNear(c + vec3i(KRING_OFF[i].x, -2, KRING_OFF[i].y), hit.level) & 15u;
        if (mk == 6u) { kOut += KRING_DIR[i]; kRoad = true; }
        else if (mk == 7u) { kOut -= KRING_DIR[i]; kPave = true; }
      }
      let atEdge = kRoad && kPave && length(kOut) > 1.2;
      kerbFace = kerbFace || atEdge;
      if (atEdge && dot(kOut, n.xz) > 0.0) {
        let kn = normalize(kOut);
        n = vec3f(kn.x, 0.0, kn.y);
        face = n;
        at = p + n * (0.25 * lvInvScale);
        slope = true;
      }
    }` : ''}
  }
  ${world.options.surveyedWalls ? `if (!FAST_SHADE && (SHADE_CUT & 2u) == 0u && ground && faced && hit.level <= 1u && (hit.kind & 64u) == 0u && !refinedRoad(v0Center.w, roadMeta)) {
    let c = hit.cell - lvCells;
    let up = vec3i(0, 1, 0);
    var step = false;
    if (abs(hit.n.y) < 0.5) {
      let back = -vec3i(hit.n);
      step = solidNear(c + back + up, hit.level) && solidNear(c + back * 2 + up * 2, hit.level);
    } else if (!solidNear(c + up, hit.level)) {
      for (var i = 0u; i < 4u && !step; i++) {
        step = solidNear(c + BESIDE4[i] + up, hit.level) && solidNear(c + BESIDE4[i] * 2 + up * 2, hit.level)
          && !solidNear(c + BESIDE4[i] + up * 4, hit.level);
      }
    }
    if (step) {
      // (One side of the cell, then the other: neighbours in one block of sixteen are asked one after another.)
      var rear = 0u;
      var fore = 0u;
      for (var i = 0u; i < 13u; i++) { rear |= u32(solidNear(c - AROUND13[i], hit.level)) << i; }
      for (var i = 0u; i < 13u; i++) { fore |= u32(solidNear(c + AROUND13[i], hit.level)) << i; }
      var grad = vec3f(0.0);
      for (var i = 0u; i < 13u; i++) {
        grad += vec3f(AROUND13[i]) * (f32((rear >> i) & 1u) - f32((fore >> i) & 1u));
      }
      if (grad.y > 0.0) {
        n = normalize(grad);
        at = p + n * lvInvScale;
        slope = true;
      }
    }
  }` : ''}
  ${world.options.surveyedWalls ? `if (!FAST_SHADE && (SHADE_CUT & 2u) == 0u && !onWall && faced && abs(n.y) < 0.5 && (stuff == 8u || stuff == 9u || (stuff == 7u && !slope)) && hit.level <= 2u) {
    let c = hit.cell - lvCells;
    var inward = 0u;
    var outside = 0u;
    for (var i = 0u; i < 8u; i++) { inward |= u32(solidNear(c - vec3i(RING_OFF[i].x, 0, RING_OFF[i].y), hit.level)) << i; }
    for (var i = 0u; i < 8u; i++) { outside |= u32(solidNear(c + vec3i(RING_OFF[i].x, 0, RING_OFF[i].y), hit.level)) << i; }
    var outward = vec2f(0.0);
    for (var i = 0u; i < 8u; i++) {
      let delta = i32((inward >> i) & 1u) - i32((outside >> i) & 1u);
      outward += RING_DIR[i] * f32(delta);
    }
    if (length(outward) > 3.3 && dot(outward,n.xz) > 0.0) {
      let plan = normalize(outward);
      n = vec3f(plan.x,0.0,plan.y);
      face = n;
      at += n * (0.85 * lvInvScale);
      slope = true;
    }
  }` : ''}
  // Past the near fit's reach (cells of 80 cm and more) a step's riser is lit as the wall it is a step in (stepWall).
  // A cell met with no face (the ray was already in it where its level's box begins, which at 410 m is the Pyramid
  // from Columbus Ave) was lit as if it looked at the eye, a bright speck on a wall in shade: it is given the face it
  // shows the eye, its top where that is open and the eye over it, else the open side nearest the eye.
  // Whatever a building is made of: a tower that draws in as it rises has a row of roofing at every ledge.
  // By day only: it is the sun that tells the faces apart. Not at a level's very edge, past which a cell reads as air.
  var stepped = false;
  ${world.options.surveyedWalls && STEP_WALLS ? `if (!FAST_SHADE && (SHADE_CUT & 2u) == 0u && !slope && hit.level > 2u && g.sun.y > 0.0 && (hit.kind & 64u) == 0u && (stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u) && (!faced || abs(hit.n.y) < 0.5)) {
    let c = hit.cell - lvCells;
    if (all(c >= vec3i(1)) && all(c < vec3i(g.level[hit.level].boxSize) - vec3i(1))) {
      var met = vec3i(hit.n);
      if (!faced) {
        let ax = vec3i(select(1, -1, rd.x > 0.0), 0, 0);
        let az = vec3i(0, 0, select(1, -1, rd.z > 0.0));
        let nearer = abs(rd.x) >= abs(rd.z);
        if (-rd.y > max(abs(rd.x), abs(rd.z)) && !solidNear(c + vec3i(0, 1, 0), hit.level)) { met = vec3i(0, 1, 0); }
        else if (!solidNear(c + select(az, ax, nearer), hit.level)) { met = select(az, ax, nearer); }
        else if (!solidNear(c + select(ax, az, nearer), hit.level)) { met = select(ax, az, nearer); }
      }
      if (met.y == 0 && any(met != vec3i(0))) { met = stepWall(c, met, hit.level); }
      if (any(met != vec3i(hit.n)) && any(met != vec3i(0))) {
        n = vec3f(met);
        face = n;
        stepped = true;
      }
    }
  }` : ''}
  var albedo = vec3f(0.0);
  var dirSggxRough = 0.045;
  var dirRecess = 0.0;
  var dirEmissive = pagedSurf.emissive;
  var dirEmissiveTint = pagedSurf.albedo;
  var dirMipUsed = false;
  // (Not a bridge's deck, all of the far cells that are laid smooth: a brick's mean has its painted lines in it, which are
  // drawn where they are, march/span.ts.)
  if (!FAST_SHADE && pagedSurf.valid && hit.level >= 1u && !refinedRoad(v0Center.w, roadMeta) && shadeExtra.pagedMipInfo.y >= 16u && shadeExtra.pagedMipInfo.z > 0u) {
    let dm = sampleDirectionalMip(hit.cell, hit.level, n, shadeExtra.pagedMipInfo.x, shadeExtra.pagedMipInfo.y, shadeExtra.pagedMipInfo.w);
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
  if (g.weather.y > 0.01) {
    if ((stuff == 6u || stuff == 7u) && n.y > 0.5) {
      primaryWater = surfaceWater(roadRayPoint(p, v0Center.w, roadMeta, ROAD_UNIT), hit.level, v0Center.w, true);
    } else if (hit.n.y > 0.5 && USE_LAYERED_ASPHALT && !FAST_SHADE && shadeExtra.skyReflect.w >= 0.0 && (stuff == 2u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u)) {
      primaryWater.x *= rainSkyVisibility(roadRayPoint(p, v0Center.w, roadMeta, ROAD_UNIT), hit.level, v0Center.w);
    }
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
  let wide = lvInvScale / (max(hit.t, 1.0) * g.pixel);
  let geomN = face;
  // Brickmap-v2 smooth/bent normals, incremental crevice AO, micro-bevels, triplanar PBR detail, and weathering (#1560).
  // All #1560 shading additions are gated cleanly by the brick-surface enable flag (?bricksurf=0 / off.has('brickSurface')).
  // Skip ground treads, kerbs, refined roads, and sidewalk paving (0x0607) so sloped SF hill terraces never show step seams.
  var brickSurfCfg = 0u;
  if (USE_BRICK_SURFACE && !FAST_SHADE) { brickSurfCfg = brickSurfaceConfig(); }
  let brickSurfOn = USE_BRICK_SURFACE && !FAST_SHADE && brickSurfCfg != 0u;
  let archEligible = isArchKind(paintKind) && !tread && !kerbFace && !refinedRoad(v0Center.w, roadMeta);
  var brickPacked = vec2u(0u, 0u);
  if (USE_BRICK_SURFACE && brickSurfOn && hit.level == 0u && !bwSmooth && (g.flags & 32u) == 0u && archEligible) {
    brickPacked = sampleBrickPacked(hit.cell, brickSurfCfg);
    // Smooth 3x3x3 occupancy normal softens harsh 90-degree flat shading on non-onWall/fractured voxels
    // while keeping intact wall-surface planes razor-flat.
    if (brickPacked.x != 0u && !onWall && !slope && faced && ((brickPacked.x >> 14u) & 63u) < 62u) {
      let bentN0 = brickOctDecode(brickPacked.x & 0x3fffu);
      if (dot(bentN0, geomN) > 0.35) {
        let smoothW = select(${BRICK_SURF_TUNE.smoothNormalBlend.toFixed(3)}, ${BRICK_SURF_TUNE.rockNormalBlend.toFixed(3)}, stuff == 2u) * bitcast<f32>(brickPacked.y);
        var sn = normalize(mix(n, bentN0, smoothW));
        let ndvS = dot(sn, -rd);
        if (ndvS < 0.06) {
          let baseNdv = dot(n, -rd);
          let fracKeep = clamp((baseNdv - 0.06) / max(baseNdv - ndvS, 1e-4), 0.0, 1.0);
          sn = normalize(mix(n, sn, fracKeep));
        }
        n = sn;
      }
    }
  }
  // Skip asphalt roads (stuff == 6u): convex edges on a sloped carriageway are 10 cm terrain terrace steps,
  // and beveling them under satin asphalt roughness creates bright stitched glints and creases across crosswalks (#810).
  let canBevel = stuff == 2u || stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u;
  let bevelMinWide = select(2.0, 1.6, brickSurfOn);
  if (!FAST_SHADE && (SHADE_CUT & 4u) == 0u && faced && !slope && !bwSmooth && !refinedRoad(v0Center.w, roadMeta) && hit.level == 0u && canBevel && wide > bevelMinWide) {
    n = microBevelNormal(n, rd, hit.cell - lvCells, hit.level, qc, wide, stuff, brickSurfOn);
  }
  // Sub-cm triplanar PBR surface detail keyed on wrapped integer cell coordinates (#1560).
  var archRoughDelta = 0.0;
  if (USE_BRICK_SURFACE && brickSurfOn && (SHADE_CUT & 4u) == 0u && faced && !bwSmooth && (g.flags & 32u) == 0u && hit.level <= 1u && archEligible) {
    let archScale = f32(1u << hit.level);
    let archSharp = 1.0 / (max(hit.t, 1.0) * g.pixel);
    let ciArch = select((hit.kind >> 8u) & 255u, 0u, seawallWater);
    let archDet = archTriplanarDetail(hit.cell * i32(1u << hit.level), qc * archScale, geomN, stuff, ciArch, archSharp, onWall);
    albedo *= archDet.albedoMul;
    archRoughDelta = archDet.roughDelta;
    if (dot(archDet.normalTilt, archDet.normalTilt) > 1e-7) {
      var dn = n + archDet.normalTilt;
      dn *= 1.5 - 0.5 * dot(dn, dn);
      let ndvD = dot(dn, -rd);
      if (ndvD < 0.06) {
        let baseNdv = dot(n, -rd);
        let fracKeep = clamp((baseNdv - 0.06) / max(baseNdv - ndvD, 1e-4), 0.0, 1.0);
        dn = normalize(mix(n, dn, fracKeep));
      }
      n = dn;
    }
  }
  // Soft dappled leaf cluster normals & gentle wind shimmer (#1561): dissolves the 10 cm cube look of voxel canopies
  // while combining cleanly with Pass 1 ray-warped cluster normals packed into roadMeta.
  var leafDapple = 0.5;
  if (USE_FOLIAGE_SHADE && stuff == 13u && hit.level <= 1u && farHillW < 0.5 && (g.flags & 32u) == 0u) {
    let hasWarp = isFoliageMeta(v0Center.w, roadMeta);
    let warpN = select(n, unpackFoliageNormal(roadMeta), hasWarp);
    if (!FAST_SHADE) {
      let leafDet = evalLeafClusterDetail(hit.cell * i32(1u << hit.level), qc, n, rd, hit.t, hasWarp, warpN, shadeExtra.windInfo, shadeExtra.windState);
      n = leafDet.normal;
      albedo *= leafDet.albedoMul;
      archRoughDelta += leafDet.roughDelta;
      leafDapple = leafDet.dapple;
    } else {
      // Mobile/Low trunk-rigid gentle leaf breeze shimmer (zero ray-warp cost).
      let wpL = vec3f((hit.cell * i32(1u << hit.level)) & vec3i(2047));
      let fl = sin(dot(wpL.xz, shadeExtra.windInfo.xy) * 0.22 - shadeExtra.windState.x * 2.2) * 0.14;
      n = normalize(n + vec3f(shadeExtra.windInfo.x * fl, 0.12, shadeExtra.windInfo.y * fl));
    }
  }
  // Wind-rippled normal perturbation on thin overhead storefront awnings (#1561): gated strictly to downward-facing
  // awning undersides within 22 m so vertical plaster walls pay zero extra tree lookups.
  if (USE_FOLIAGE_SHADE && !FAST_SHADE && stuff == 9u && hit.level == 0u && hit.t < 220.0 && geomN.y < -0.5 && (g.flags & 32u) == 0u && !onWall && shadeExtra.windInfo.z > 0.2) {
    let cAwn = hit.cell - lvCells;
    if (!solidNear(cAwn + vec3i(0, 2, 0), 0u)) {
      n = evalAwningWindNormal(hit.cell, qc, n, rd, hit.t, shadeExtra.windInfo, shadeExtra.windState);
    }
  }
  var asphRough = -1.0;
  var stoneGlint = 0.0;
  ${world.options.surveyedWalls ? `if (stuff == 6u && !bwSmooth && n.y > 0.5) {
    if (USE_LAYERED_ASPHALT && !FAST_SHADE) {
      let skin = finishRoad(albedo, m.rough, n, p, rd, hit, roadMeta, primaryWater, ${world.options.roadMaterial ?
        'roadFinish(roadRayPoint(p, v0Center.w, roadMeta, ROAD_UNIT), hit.level, v0Center.w, dot(n, -rd))' : '1.0'});
      albedo = skin.albedo;
      n = skin.n;
      asphRough = skin.rough;
      stoneGlint = skin.glint;
    } else {
      var leanAlbedo = albedo;
      var leanRough = mix(m.rough, markFinish.rough, markFinish.gloss);
      if (hit.out < 0.0) {
        let lScale = 1u << hit.level;
        let lCorner = hit.cell * i32(lScale);
        let lCell = roadCorner(lCorner, i32(ROAD_UNIT));
        let lResidual = lCorner - lCell * i32(ROAD_UNIT);
        let lq = ((p - g.level[hit.level].boxMin) - vec3f(hit.cell - lvCells) * f32(lScale) + vec3f(lResidual)) / ROAD_UNIT;
        leanAlbedo = exposedCourse(leanAlbedo, -roadMeta, lCell, lq);
        leanRough = 0.94;
      }
      let deferWet = pagedSurf.valid && shadeExtra.deferredParams0.z > 0.001;
      asphRough = select(mix(leanRough, 0.32, primaryWater.x), leanRough, deferWet);
      albedo = select(leanAlbedo * (1.0 - 0.26 * primaryWater.x), leanAlbedo, deferWet);
    }
  }` : `if (stuff == 6u && n.y > 0.5) {
    let deferWet = pagedSurf.valid && shadeExtra.deferredParams0.z > 0.001;
    if (!deferWet) {
      asphRough = mix(m.rough, 0.32, primaryWater.x);
      albedo *= 1.0 - 0.26 * primaryWater.x;
    }
  }`}
  var trailAo = 1.0;
  var trailRough = -1.0;
  var trailMirror = 0.0;
  var trailSparkle = stoneGlint;
  var trailWet = 0.0;
  ${canGroundTrails ? `if (USE_GROUND_TRAILS && !FAST_SHADE && !onWall && !bwSmooth && n.y > 0.5 && farHillW < 0.5) {
    let ciTrail = select((hit.kind >> 8u) & 255u, 0u, seawallWater);
    let rSeed = select(select(select(m.rough, min(m.rough, bwRough), bwRough > 0.0), min(m.rough, 0.22), (hit.kind & 128u) != 0u), asphRough, asphRough >= 0.0);
    let gt = evalGroundTrail(p, n, rd, albedo, rSeed, stuff, ciTrail, hit.t);
    albedo = gt.albedo;
    n = gt.n;
    trailAo = gt.ao;
    trailRough = gt.rough;
    trailMirror = gt.mirror;
    trailSparkle += gt.sparkle;
    trailWet = gt.wet;
  }` : ''}
  if (farHillW > 0.0) {
    let blendedN = mix(n, hillFoldN, farHillW);
    n = select(hillFoldN, normalize(blendedN), dot(blendedN, blendedN) > 1e-4);
  }
  var direct = max(dot(n, g.sun), 0.0);
  var sunVisOut = 1.0;
  if ((SHADE_CUT & 8u) == 0u && shadows > 0u && direct > 0.0 && farHillW < 0.999) {
    var sunny = -1.0;
    ${world.options.bricks && !world.options.fineSun ? 'at += g.sun * (1.8 * f32((hit.kind >> 6u) & 1u));' : ''}
    sunBlock = 1e9;
    if (g.sunMaps != 0u) {
      let receiver = roadSunPoint(at, v0Center.w, roadMeta, geomN, f32(hit.cell.y + 1) + g.sea, ROAD_UNIT);
      if (FAST_SHADE) { sunny = sunlit(receiver, geomN, hit.level); }
      else { sunny = sunlitSoft(receiver, geomN, hit.level, px, v0Center); }
    }
    // No map holds this point yet (a tile not drawn since the sun turned or the eye jumped): lit until one does.
    if ((!SUN_SHADOW_TRACE || (SHADE_CUT & 512u) != 0u) && sunny < 0.0) { sunny = 1.0; }
    if (SUN_SHADOW_TRACE && (SHADE_CUT & 512u) == 0u && sunny < 0.0 && (shadows == 1u || g.sunMaps == 0u)) {
      let o = roadRayPoint(at, v0Center.w, roadMeta, ROAD_UNIT) + geomN * (0.05 * lvInvScale);
      var past = 0.0;
      var level = hit.level;
      sunny = 1.0;
      for (var k = 0; k < 24; k++) {
        let s = shadeTrace(o, g.sun, past, level, 96u, hit.t * g.pixel * 2.0, 0.04, true, false);
        if (s.t < 0.0) { break; }
        if ((((s.kind & 15u) != 11u || s.level > 1u) && ((s.kind & 79u) != 76u || s.level > 2u)) || k == 23) { sunny = 0.0; break; }
        past = leavingShadow(o, g.sun, s);
        level = s.level;
      }
    }
    // A ground tread whose shade rises no more than two cells and a half over it, from what the sun map says, and whose
    // next terrace towards the sun is all that is there (terraceUpSun), is lit. No second query: nothing to unroll.
    if (TERRACE_SUN && tread && sunny >= 0.0 && sunny < 0.999 && sunBlock * g.sun.y <= 2.5 * lvInvScale && terraceUpSun(hit.cell - lvCells, hit.level, rawStuff)) { sunny = 1.0; }
    var sunVis = max(sunny, 0.0);
    if (sunVis > 0.001 && shadeExtra.atmoInfo.z > 0.5) {
      let dynVis = sampleDynamicSunShadow(select(p, at, bwSmooth) + shadeExtra.anchorInfo.xyz, geomN);
      sunVis = min(sunVis, dynVis);
    }
    if (sunVis > 0.001 && wireShadow.params.x > 0.001) {
      let wireVis = sampleCatenaryWireShadow(select(p, at, bwSmooth), geomN);
      sunVis *= wireVis;
    }
    if (sunVis > 0.001 && !FAST_SHADE && shadeExtra.cloudShadow0.z > 0.001) {
      sunVis *= evalRollingCloudGroundShadow(select(p, at, bwSmooth));
    }
    // Style C (#1159): fade coarse-level sun-map self-occlusion on distant hillsides; the macro folds carry the shade.
    sunVis = mix(sunVis, 1.0, farHillW);
    sunVisOut = sunVis;
    direct *= sunVis;
  }
  var trimAo = 1.0;
  if (onWall) {
    let shade = wallShade(roadMeta);
    trimAo = shade.x;
    sunVisOut *= shade.y;
    direct *= shade.y;
  }
  let linZPrimary = max(hit.t * dot(rd, g.forward), NEAR);
  var gtaoCache = GtaoSample(1.0, vec4f(1.0), vec2i(0), vec2i(0), vec2f(0.0), false);
  var directOpen = 1.0;
  var ambientAo = vec3f(1.0);
  var specAo = 1.0;
  var aoScalar = 1.0;
  if (farHillW < 0.999) {
    if (USE_GTAO) {
      if (shadows == 1u && (g.flags & 32u) == 0u && stuff != 5u && stuff != 15u) {
        var ao = bwAo;
        if (!bwSmooth) {
          gtaoCache = sampleGtaoWithPlanes(px, linZPrimary, v0Center);
          ao = gtaoCache.ao;
        }
        if (kerbFace && !bwSmooth) { ao = kerbVisibility(ao, abs(dot(rd, n))); }
        // Compose incremental brickmap crevice AO via soft-min so 10 cm voxel corners stay crisp
        // without double-darkening seams alongside GTAO or #1557 screen-space contact shadows (#1560).
        if (USE_BRICK_SURFACE && brickPacked.x != 0u && !bwSmooth) {
          let cAo = mix(1.0, f32((brickPacked.x >> 14u) & 63u) * (1.0 / 63.0), bitcast<f32>(brickPacked.y));
          ao = mix(min(ao, cAo), ao * cAo, ${BRICK_SURF_TUNE.creviceGtaoCouple.toFixed(3)});
        }
        aoScalar = ao;
        ambientAo = max(gtaoMultiBounce(ao, albedo), vec3f(0.16));
        specAo = mix(ao, 1.0, 0.25);
      }
    } else {
      if (!FAST_SHADE && shadows == 1u && faced && !slope && (g.flags & 32u) == 0u && wide > 1.5${world.options.bricks ? ' && (hit.kind & 64u) == 0u' : ''}) {
        let o = openness(p, hit.n, hit, ground && hit.n.y > 0.5);
        directOpen = mix(1.0, 0.1 + 0.9 * o * o, clamp(wide - 1.5, 0.0, 1.0));
      }
      var baseAo = select(directOpen, bwAo, bwSmooth);
      if (USE_BRICK_SURFACE && brickPacked.x != 0u && !bwSmooth) {
        let cAo = mix(1.0, f32((brickPacked.x >> 14u) & 63u) * (1.0 / 63.0), bitcast<f32>(brickPacked.y));
        baseAo = mix(min(baseAo, cAo), baseAo * cAo, ${BRICK_SURF_TUNE.creviceGtaoCouple.toFixed(3)});
      }
      aoScalar = baseAo;
      ambientAo = vec3f(aoScalar);
      specAo = aoScalar;
    }
    if (farHillW > 0.0) {
      // Screen-space AO at ~6 km reads coarse voxel steps as speckle; distant Style C hillsides keep only macro shade.
      ambientAo = mix(ambientAo, vec3f(1.0), farHillW);
      specAo = mix(specAo, 1.0, farHillW);
      aoScalar = mix(aoScalar, 1.0, farHillW);
      directOpen = mix(directOpen, 1.0, farHillW);
    }
  }
  ambientAo *= trimAo * trailAo;
  specAo *= trimAo * trailAo;
  // Subtle GTAO-driven crevice grime on porous masonry/pavement joints (#601).
  var grimeRough = 0.0;
  let canGrime = stuff == 2u || stuff == 6u || stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 14u;
  if (shadows == 1u && (g.flags & 32u) == 0u && !bwSmooth && !onWall && canGrime && aoScalar < 0.74) {
    let crevice = smoothstep(0.74, 0.24, aoScalar);
    let grimeNoise = 0.65 + 0.35 * hash3i(hit.cell, 83u);
    let grimeAmt = crevice * grimeNoise * 0.24;
    albedo = mix(albedo, albedo * vec3f(0.54, 0.53, 0.49), grimeAmt);
    grimeRough = grimeAmt * 0.7;
  }
  let ci = select((hit.kind >> 8u) & 255u, 0u, seawallWater);
  let sign = stuff == 15u && ci != 46u;
  let baseRoughRaw = select(select(m.rough, min(m.rough, bwRough), bwRough > 0.0), min(m.rough, 0.22), (hit.kind & 128u) != 0u);
  let baseRoughAsph = select(baseRoughRaw, asphRough, asphRough >= 0.0);
  let baseRough = select(baseRoughAsph, trailRough, trailRough >= 0.0);
  var surfRough = clamp(max(baseRough, mix(baseRough, 0.94, grimeRough)) + archRoughDelta, 0.045, 1.0);
  var surfMet = select(select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((hit.kind & 128u) != 0u) || ci == 0u)), pagedSurf.metallic, pagedSurf.valid);
  var surfGlow = max(select(m.glow, 0.0, sign), bwEmit);
  var pagedEmiColor = vec3f(0.0);
  var authoredEmi = false;
  if (pagedSurf.valid && !bwSmooth) {
    // Evaluate compiled .vxshader Pass 2 deferred surface layers only when at least one layer's
    // guard can activate on this pixel; skips hash3i/mortarM/struct setup on ~85% of pixels (#1797).
    let dp0 = shadeExtra.deferredParams0;
    let dp1 = shadeExtra.deferredParams1;
    let detFade = select(
      0.0,
      clamp((1.0 / (max(hit.t, 1.0) * g.pixel) - 1.5) / 4.5, 0.0, 1.0),
      !FAST_SHADE && hit.level == 0u && faced && !onWall,
    );
    let needMicro = !FAST_SHADE && dp0.x > 0.0 && detFade > 0.01 && !pagedSurf.rubble
      && (stuff == 2u || stuff == 7u || stuff == 8u || stuff == 9u);
    let dsWet = select(0.0, primaryWater.x, !FAST_SHADE && stuff == 6u && n.y > 0.5${world.options.surveyedWalls ? ' && !(USE_LAYERED_ASPHALT && !FAST_SHADE)' : ''});
    let roadMark = ${world.options.surveyedWalls ? 'select(0.0, max(markProtected, markFinish.beads), !FAST_SHADE && stuff == 6u && hit.out >= 0.0)' : '0.0'};
    let needWetAsph = !FAST_SHADE && dp0.z > 0.0 && stuff == 6u && n.y > 0.5 && dsWet > 0.03 && roadMark < 0.5;
    let needGlass = dp0.w > 0.0 && (pagedSurf.translucent || stuff == 11u);
    let needWeather = !FAST_SHADE && dp0.y > 0.0 && !pagedSurf.translucent && USE_BRICK_SURFACE && brickPacked.x != 0u;
    let needRecess = !FAST_SHADE && dp1.x > 0.0 && dirRecess > 0.01;
    let needEmi = dirEmissive > 0.001;
    if (needMicro || needWetAsph || needGlass || needWeather || needRecess || needEmi) {
      var gA = 0.0;
      var gB = 0.0;
      var mortarM = 0.0;
      if (needMicro) {
        let wCell = hit.cell * i32(1u << hit.level);
        gA = hash3i(wCell & vec3i(2047), 11u);
        gB = hash3i((wCell >> vec3u(1u)) & vec3i(2047), 23u);
        let wallFace = abs(geomN.y) < 0.5;
        if (wallFace && stuff == 8u) {
          let fa = select(qc.x, qc.z, abs(geomN.x) > 0.5);
          let fu = qc.y;
          let alongI = select(wCell.x, wCell.z, abs(geomN.x) > 0.5);
          let starts = ((alongI + (wCell.y & 1)) & 1) == 0;
          mortarM = max(step(fu, 0.16), select(0.0, step(fa, 0.11), starts));
        } else if (wallFace && stuff == 9u) {
          mortarM = select(0.0, 1.0, (wCell.y & 1) != 0 && qc.y > 0.80);
        }
      }
      var wRain = 0.0;
      var wDamp = 0.0;
      var wSun = 0.0;
      if (needWeather) {
        let bwW = bitcast<f32>(brickPacked.y);
        wRain = f32((brickPacked.x >> 20u) & 15u) * (1.0 / 15.0) * bwW;
        wDamp = f32((brickPacked.x >> 24u) & 15u) * (1.0 / 15.0) * bwW;
        wSun = f32((brickPacked.x >> 28u) & 15u) * (1.0 / 15.0) * bwW;
      }
      let dsIn = DeferredSurfaceIn(
        albedo,
        clamp(max(surfRough, dirSggxRough), 0.045, 1.0),
        clamp(surfMet, 0.0, 1.0),
        dirEmissive,
        f32(pagedSurf.materialClass),
        select(0.0, 1.0, pagedSurf.rubble),
        select(0.0, 1.0, pagedSurf.translucent),
        clamp(dot(n, -rd), 0.0, 1.0),
        clamp(n.y, 0.0, 1.0),
        detFade,
        gA,
        gB,
        mortarM,
        dsWet,
        roadMark,
        wRain,
        wDamp,
        wSun,
        dirRecess,
        dirEmissiveTint,
      );
      let dp2 = shadeExtra.deferredParams2;
      let dsParams = DeferredSurfaceParams(
        dp0.x, dp0.y, dp0.z, dp0.w,
        dp1.x, dp1.y, dp1.z, dp1.w,
        dp2.x, dp2.y, dp2.z, dp2.w,
      );
      let dsOut = deferred_surface_eval(dsIn, dsParams);
      albedo = dsOut.albedo;
      surfRough = clamp(max(dsOut.roughness, dirSggxRough), 0.045, 1.0);
      surfMet = dsOut.metallic;
      authoredEmi = !(stuff == 15u && ci == 46u) && select(pagedSurf.emissive > 0.005, dirEmissive > 0.005, dirMipUsed);
      surfGlow = max(select(dsOut.emissive, 0.0, sign && !authoredEmi), bwEmit);
      pagedEmiColor = dsOut.emissive_color;
    } else {
      surfRough = clamp(max(surfRough, dirSggxRough), 0.045, 1.0);
      surfMet = clamp(surfMet, 0.0, 1.0);
      authoredEmi = false;
      surfGlow = max(select(dirEmissive, 0.0, sign), bwEmit);
    }
  } else if (USE_BRICK_SURFACE && brickPacked.x != 0u && !bwSmooth) {
    let weathered = applyBrickWeatheringPacked(albedo, surfRough, brickPacked, stuff);
    albedo = weathered.rgb;
    surfRough = weathered.a;
  }
  // A crown gives back little of a lamp's light (march/materials.ts LEAF_LAMP, #2504), whichever way the lamps are summed.
  // A kerb's face takes the lamps of the walk over it (march-trace/gbuffer.ts), and stands steeper to them than that.
  let kerbLip = stuff == 7u && roadMeta <= -5.0;
  let lampAlbedo = select(albedo, albedo * ${wgslF32(LEAF_LAMP)}, stuff == 13u) * select(1.0, 0.7, kerbLip);
  // Single-site half-res bilateral solve shared by GI and ReSTIR-DI (#1597):
  // kills gtaoCache's 12-VGPR live range before shadePbrAo and avoids a second inlined computeHalfBilateral at night.
  ${useF16 ? 'var restirPreAdd = vec3<f16>(0.0h);' : 'var restirPreAdd = vec3f(0.0);'}
  let giMix = select(0.0, indirectWeight(hit.t, kerbFace), USE_GI && !bwSmooth && shadows > 0u && (g.flags & 32u) == 0u && stuff != 5u && stuff != 15u && shadeExtra.moonshotInfo.z > 0.001);
  let wantGi = USE_GI && giMix > 0.001;
  let wantRestir = NIGHT && USE_RESTIR && !bwSmooth && stuff != 5u && shadeExtra.anchorInfo.w < 0.5 && shadeExtra.moonshotInfo.w > 0.5 && hit.t < 4000.0;
  if (wantGi || wantRestir) {
    // A kerb's face is level ground in the half-size surfaces, so it asks for them as that.
    let hb = computeHalfBilateral(px, select(n, vec3f(0.0, 1.0, 0.0), kerbLip), linZPrimary, v0Center, gtaoCache);
    if (wantGi) {
      let giRaw = sampleHalfWithWeights(giTex, hb);
      var giIrr = max(giRaw.rgb, vec3f(0.0)) * shadeExtra.moonshotInfo.z;
      ${world.options.surveyedWalls && STYLE_C ? 'if (onWall) { giIrr = wallLight(giIrr); }' : ''}
      giOverride = vec4f(min(giIrr, vec3f(60000.0)), giMix);
      // Soften GTAO slightly when combined with 80 cm voxel GI so fine contact creases stay crisp without double-darkening corners.
      ambientAo = mix(ambientAo, mix(vec3f(1.0), ambientAo, 0.76), giMix);
    }
    if (wantRestir) {
      let rs = sampleHalfPairWithWeights(restirTex, hb);
      let ptGainPre = select(1.0, wbKnobs.lighting1.x, USE_STUDIO_PODIUM && wbKnobs.fx1.y > 0.5);
      let localPre = compressLocalLightHdr(lampAlbedo * max(rs.a.rgb, vec3f(0.0)), max(rs.b.rgb, vec3f(0.0))) * ptGainPre;
      ${useF16 ? 'restirPreAdd = vec3<f16>(min(max(localPre, vec3f(0.0)), vec3f(60000.0)));' : 'restirPreAdd = localPre;'}
    }
  }
  var effDirect = direct;
  var effAmbientAo = ambientAo;
  var effSpecAo = specAo;
  if (USE_STUDIO_PODIUM && wbKnobs.fx1.y > 0.5) {
    effDirect = direct * wbKnobs.lighting0.y;
    effAmbientAo = mix(vec3f(1.0), ambientAo, wbKnobs.paint1.w) * wbKnobs.lighting0.z;
    effSpecAo = mix(1.0, specAo, wbKnobs.paint1.w) * wbKnobs.lighting0.z;
  }
  // Steer directional sky SH ambient irradiance with the 3x3x3 bent normal on curved/occluded voxels (#1560).
  // Flat unoccluded walls (ao6 >= 62u) have bentN == geomN, so skipping oct decode saves EM inverseSqrt on ~75% of wall pixels.
  var ambN = n;
  if (USE_BRICK_SURFACE && brickPacked.x != 0u && ((brickPacked.x >> 14u) & 63u) < 62u) {
    let bentN = brickOctDecode(brickPacked.x & 0x3fffu);
    if (dot(bentN, n) > 0.15) {
      ambN = normalize(mix(n, bentN, ${BRICK_SURF_TUNE.bentAmbientBlend.toFixed(3)} * bitcast<f32>(brickPacked.y)));
    }
  }
  skyShIrr = surfaceSkySH(ambN);
  ${world.options.surveyedWalls && STYLE_C ? 'if (onWall) { skyShIrr = vec4f(wallLight(skyShIrr.rgb), skyShIrr.a); }' : ''}
  ${STYLE_C ? `// Style C street glow (#1117 round 4): full on the lower storeys, gone up high; the street is taken as a little below the eye.
  nightGlowW = ${nightGlowAtWgsl('p', 10 * (1 << (world.options.fine ?? 0)), 'rainSpill(hit.cell * i32(1u << hit.level))')};
  ` : ''}let pbrGlow = select(surfGlow, bwEmit, authoredEmi && dot(pagedEmiColor, vec3f(1.0)) > 0.001);
  ${useF16 ? 'var col = vec3<f16>(min(max(shadePbrAo(albedo, n, rd, g.sun, effDirect, directOpen, effAmbientAo, effSpecAo, surfRough, pbrGlow, surfMet), vec3f(0.0)), vec3f(60000.0)));' : 'var col = shadePbrAo(albedo, n, rd, g.sun, effDirect, directOpen, effAmbientAo, effSpecAo, surfRough, pbrGlow, surfMet);'}
  if (authoredEmi && dot(pagedEmiColor, vec3f(1.0)) > 0.001) {
    // Authored HDR emission (at L0 or L1..L5 directional mips) emits undiluted chromaticity once,
    // mutually exclusive with legacy palette sign/lamp emission so it is never suppressed or doubled.
    let emiAdd = pagedEmiColor * 3.2;
    ${useF16 ? 'col += vec3<f16>(min(max(emiAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += max(emiAdd, vec3f(0.0));'}
  }
  giOverride = vec4f(0.0);${STYLE_C ? ' nightGlowW = vec2f(0.0);' : ''}
  skyShIrr = vec4f(0.0);
  if (trailSparkle > 0.001 && effDirect > 0.01 && g.day > 0.05) {
    let sparkAdd = g.lightSun.rgb * vec3f(0.95, 0.98, 1.04) * (trailSparkle * effDirect * g.day);
    ${useF16 ? 'col += vec3<f16>(min(max(sparkAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += max(sparkAdd, vec3f(0.0));'}
  }
  ${probe ? 'probeDiffuse = vec3f(col); probeClearcoat = vec3f(0.0); probeCoatFactor = 0.0; probeEnv = vec3f(0.0); probeRoughVal = surfRough;' : ''}
  if (USE_WATER_CAUSTICS && stuff != 5u && stuff != 15u && (g.flags & (4u | 8u | 16u | 32u)) == 0u) {
    let causticsIrr = evalWaterCaustics(p, n, sunVisOut, hit.t, max(hit.t, 1.0) * g.pixel);
    ${useF16 ? 'col += vec3<f16>(min(albedo * causticsIrr, vec3f(60000.0)));' : 'col += albedo * causticsIrr;'}
  }
  // Cell-thickness backlit subsurface scattering glow on foliage canopies and thin fabric awnings (#601).
  if (!FAST_SHADE && g.day > 0.05 && g.sun.y > 0.04) {
    let cLocal = hit.cell - lvCells;
    if (stuff == 13u && hit.level <= 2u) {
      let thick = cellThickness(cLocal, g.sun, hit.level, 13u, 5);
      if (thick > 0.0) {
        let exitP = p + g.sun * ((thick + 0.6) * lvInvScale);
        var exitSun = 1.0;
        if (shadows > 0u && g.sunMaps != 0u) {
          let es = sunlit(exitP, g.sun, hit.level);
          if (es >= 0.0) { exitSun = es; }
        }
        let trans = exp(-thick * 0.42) * exitSun;
        let vds = clamp(dot(rd, g.sun), 0.0, 1.0);
        let viewBack = vds * vds * vds;
        let backLobe = viewBack * 1.38 + 0.30 + 0.28 * max(-dot(geomN, g.sun), 0.0);
        // Dappled sunlit chlorophyll glow peaks on thin outer leaf clusters when backlit by the sun (#1561).
        let dappleGlow = 0.78 + 0.48 * leafDapple;
        let sssTint = mix(vec3f(1.38, 1.62, 0.42), vec3f(1.20, 1.34, 0.68), shadeExtra.skyReflect.z);
        let sssAdd = g.lightSun.rgb * (albedo * sssTint) * trans * backLobe * dappleGlow * g.day * 1.12;
        ${useF16 ? 'col += vec3<f16>(min(max(sssAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += max(sssAdd, vec3f(0.0));'}
      } else {
        // Porous multi-bounce backlit chlorophyll glow through deeper sunlit canopy clusters (#1561).
        let viewBackDeep = pow(clamp(dot(rd, g.sun), 0.0, 1.0), 2.5);
        if (viewBackDeep > 0.02) {
          let sssTint = mix(vec3f(1.28, 1.54, 0.38), vec3f(1.16, 1.32, 0.62), shadeExtra.skyReflect.z);
          let deepAdd = g.lightSun.rgb * (albedo * sssTint) * viewBackDeep * (0.14 + 0.16 * leafDapple) * max(effAmbientAo.g, 0.35) * g.day;
          ${useF16 ? 'col += vec3<f16>(min(max(deepAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += max(deepAdd, vec3f(0.0));'}
        }
      }
    } else if (stuff == 9u && hit.level <= 1u && dot(geomN, g.sun) < 0.15 && geomN.y < 0.5) {
      let openBelow = geomN.y < -0.5 || !solidNear(cLocal - vec3i(0, 1, 0), hit.level);
      let thinOverhead = !solidNear(cLocal + vec3i(0, 2, 0), hit.level);
      if (openBelow && thinOverhead) {
        let thick = cellThickness(cLocal, g.sun, hit.level, 9u, 3);
        if (thick > 0.0 && thick <= 2.5) {
          let exitP = p + g.sun * ((thick + 0.6) * lvInvScale);
          var exitSun = 1.0;
          if (shadows > 0u && g.sunMaps != 0u) {
            let es = sunlit(exitP, g.sun, hit.level);
            if (es >= 0.0) { exitSun = es; }
          }
          let trans = exp(-thick * 0.55) * exitSun;
          let backLobe = pow(clamp(dot(rd, g.sun), 0.0, 1.0), 2.5) * 0.72 + 0.30;
          let sssAdd = g.lightSun.rgb * (albedo * vec3f(1.22, 1.10, 0.92)) * trans * backLobe * g.day * 0.85;
          ${useF16 ? 'col += vec3<f16>(min(max(sssAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += max(sssAdd, vec3f(0.0));'}
        }
      }
    }
  }
  var outAlpha = 1.0;
  let portalOn = g.portal.z > g.portal.x && g.air.z > 0.0;
  if ((SHADE_CUT & 16u) == 0u && NIGHT && (g.weather.z > 0.0 || portalOn)) {
    let dark = g.weather.z;
    let letters = lettered(p, n, stuff == 15u && ci == 6u);
    let board = letters.board;
    var nightAdd = vec3f(0.0);
    if (sign && !letters.own && !authoredEmi) { nightAdd += max(albedo + (albedo - vec3f(dot(albedo, vec3f(0.333)))) * 5.0, vec3f(0.0)) * 3.2 * dark; }
    if (letters.own) {
      let c32 = mix(vec3f(col), letters.light, clamp(dot(letters.light, vec3f(1.0)), 0.0, 1.0));
      ${useF16 ? 'col = vec3<f16>(min(max(c32, vec3f(0.0)), vec3f(60000.0)));' : 'col = c32;'}
    } else { nightAdd += albedo * letters.light; }
    if (board && !letters.own && n.y > -0.5 && looks.letters[1].w > 0.0) {
      let up = clamp((p.y - looks.keep0.y) / max(looks.keep1.y - looks.keep0.y, 1.0), 0.0, 1.0);
      nightAdd += albedo * vec3f(1.0, 0.92, 0.78) * (1.5 + 1.5 * up) * clamp(dark * 3.0, 0.0, 1.0);
    }
    let boardsOff = looks.letters[1].w < 0.0 && looks.keep1.w > 0.0 && all(p >= looks.keep0.xyz) && all(p <= looks.keep1.xyz);
    if (stuff == 15u && !sign && !boardsOff && !authoredEmi) { nightAdd += vec3f(1.0, 0.85, 0.60) * 10.5 * dark; }
    let fine = hit.cell * i32(1u << hit.level);
    let block = inBlock(fine);
    let lot = (block.x >= 140.0 && block.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'};
    if (windowGlass(hit.kind) && lot && !(USE_UPPER_WINDOW && UPPER_PARALLAX_ENABLED && isSealedUpperWindow(hit.kind))) {
      let wg = windowGlow(ci, fine);
      let paneMod = nightPanePattern(p, n, fine, hit.t, ci);
      let vGrad = select(1.0 - 0.33 * f32(fine.y % 30) / 30.0, 0.92, ci >= ${UPPER_WINDOW_CI_MIN}u);
      if (portalOn) {
        let inPortal = screenUv.x >= g.portal.x && screenUv.x <= g.portal.z && screenUv.y >= g.portal.y && screenUv.y <= g.portal.w;
        let hole = select(0.0, g.air.z * 0.9, inPortal);
        outAlpha = min(outAlpha, 1.0 - hole);
        nightAdd += wg.tint * wg.power * dark * mix(1.5, PANE_LIGHT, smoothstep(1.5, 5.0, wide)) * vGrad * paneMod * (1.0 - hole);
      } else {
        let pic = screenOf(p);
        nightAdd += wg.tint * wg.power * dark * mix(1.5, PANE_LIGHT, smoothstep(1.5, 5.0, wide)) * vGrad * paneMod * (1.0 - pic.a) + pic.rgb * 0.8;
      }
    }${world.options.surveyedWalls ? `
    if (faced && abs(n.y) < 0.5 && !slope && !board && hit.level >= 2u && (stuff == 7u || stuff == 8u || stuff == 9u || (stuff == 10u && ${BARE_WOOD.map((paint) => `ci != ${paint}u`).join(' && ')})) && !spanBare(p)) {
      let s = f32(1u << hit.level);
      let q = (vec3f(fine) + qc * s) * 0.1;
      let fx = select(q.x, q.z, abs(n.x) > abs(n.z)) / 1.6;
      let fy = q.y / 3.1;
      let wBay = max(hit.t, 1.0) * g.pixel * 0.1 / 1.6;
      let inPane = smoothstep(0.24, 0.26, fract(fx)) * (1.0 - smoothstep(0.74, 0.76, fract(fx))) * smoothstep(0.24, 0.26, fract(fy)) * (1.0 - smoothstep(0.76, 0.78, fract(fy)));
      let blur = smoothstep(0.3, 0.8, wBay);
      let seed = u32(hash2i(vec2i(floor(q.xz / 40.0)) + vec2i(i32(n.x * 7.0), i32(n.z * 13.0))) * 65535.0);
      let wall = nightWall(fx, fy, wBay, wBay * 1.6 / 3.1, 0.5, 0.25, 0.52, seed, 0.0);
      if (portalOn) {
        let inPortal = screenUv.x >= g.portal.x && screenUv.x <= g.portal.z && screenUv.y >= g.portal.y && screenUv.y <= g.portal.w;
        let hole = select(0.0, clamp(mix(inPane, 0.55, blur), 0.0, 1.0) * g.air.z * 0.92, inPortal);
        outAlpha = min(outAlpha, 1.0 - hole);
        nightAdd += wall.rgb * wall.a * clamp(dark * 3.0, 0.0, 1.0) * mix(mix(2.4, PANE_LIGHT, smoothstep(1.5, 4.0, 0.5 / max(wBay, 0.001))), 1.5, blur) * (1.0 - hole);
      } else {
        var pic = vec4f(0.0);
        if (g.air.z > 0.0) {
          let mid = (floor(vec2f(fx, fy)) + 0.5 - vec2f(fx, fy)) * vec2f(16.0, 31.0);
          pic = screenOf(p + select(vec3f(mid.x, mid.y, 0.0), vec3f(0.0, mid.y, mid.x), abs(n.x) > abs(n.z)));
        }
        nightAdd += wall.rgb * wall.a * clamp(dark * 3.0, 0.0, 1.0) * mix(mix(2.4, PANE_LIGHT, smoothstep(1.5, 4.0, 0.5 / max(wBay, 0.001))), 1.5, blur) * (1.0 - pic.a) + pic.rgb * mix(inPane * 1.6, 0.26 * 2.4, blur);
      }
    }` : `
    let out = (floor(vec2f(fine.xz) / vec2f(1280.0, 800.0)) + 0.5) * vec2f(1280.0, 800.0) - vec2f(700.0, 4070.0);
    let lamps = stuff != 5u && fine.y >= 0 && dot(out, out) < 35000.0 * 35000.0;
    var poolL = 0.0;
    let wet = select(0.0, primaryWater.x, (stuff == 6u || stuff == 7u) && n.y > 0.5);
    let back = reflect(rd, vec3f(0.0, 1.0, 0.0));
    let side = normalize(vec2f(-rd.z, rd.x) + vec2f(0.00001, 0.0));
    var streak = 0.0;
    for (var k = 0; k < 9 && lamps; k++) {
      let lamp = array<vec2f, 9>(vec2f(23.0, 9.0), vec2f(131.0, 23.0), vec2f(9.0, 117.0), vec2f(117.0, 131.0), vec2f(369.0, 35.0), vec2f(673.0, 105.0), vec2f(977.0, 35.0), vec2f(35.0, 361.0), vec2f(105.0, 581.0))[k];
      var d = abs(block - lamp);
      d = min(d, vec2f(1280.0, 800.0) - d);
      poolL += 1.0 / (1.0 + dot(d, d) / 6400.0);
      if (wet > 0.0) {
        var to = lamp - block;
        to -= round(to / vec2f(1280.0, 800.0)) * vec2f(1280.0, 800.0);
        let off = back - normalize(vec3f(to.x, 68.0, to.y));
        let across = dot(off.xz, side);
        streak += exp(-across * across * 700.0 - max(dot(off, off) - across * across, 0.0) * 9.0) / (1.0 + dot(d, d) / 90000.0);
      }
    }
    if (streak > 0.0) {
      let rgh = 0.45 + 1.1 * noise2(vec2f(fine.xz) * 0.31) * noise2(vec2f(fine.zx) * 0.07);
      nightAdd += vec3f(1.0, 0.72, 0.4) * streak * rgh * wet * dark * 2.6;
    }
    nightAdd += lampAlbedo * vec3f(1.0, 0.78, 0.48) * min(poolL * poolL, 1.2) * dark * (0.12 + 0.88 * max(n.y, 0.0)) * 1.5;`}
    if (stuff == 13u) {
      // The lamps' stand-in comes in where the frame's own lamps end, so a crown neither jumps nor is lit twice.
      let lampEnd = select(580.0, 4000.0, USE_RESTIR || USE_CLUSTER_LIGHTS);
      nightAdd += leafNight(albedo, n, p, smoothstep(lampEnd * 0.6, lampEnd, hit.t)) * clamp(dark * 3.0, 0.0, 1.0) * 0.6;
    }
    let own = landmarkLight(p, max(hit.t, 1.0) * g.pixel * 0.1);
    if (own.r + own.g + own.b > 0.0) {
      if (portalOn) {
        let inPortal = screenUv.x >= g.portal.x && screenUv.x <= g.portal.z && screenUv.y >= g.portal.y && screenUv.y <= g.portal.w;
        let hole = select(0.0, min(own.g, 1.0) * 0.88 * g.air.z, inPortal);
        outAlpha = min(outAlpha, 1.0 - hole);
        nightAdd += own * clamp(dark * 3.0, 0.0, 1.0) * (1.0 - hole);
      } else {
        let shown = screenOf(p);
        nightAdd += own * clamp(dark * 3.0, 0.0, 1.0) * (1.0 - shown.a) + shown.rgb * min(own.g, 1.0) * 0.5;
      }
    }
    nightAdd += landmarkLamp(p) * clamp(dark * 3.0, 0.0, 1.0);
    nightAdd += spanLight(p, n, albedo, 1.0) * clamp(dark * 1.25, 0.0, 1.0);
    ${useF16 ? 'col += vec3<f16>(min(max(nightAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += nightAdd;'}
  }
  if (USE_STUDIO_PODIUM) {
    let studioDark = tubeLights.header.y;
    let studioGloss = tubeLights.header.z;
    if (studioDark <= 0.001 && studioGloss > 0.04 && studioGloss < 0.45 && n.y > 0.5) {
      // Sleek outdoor architectural poured-concrete turntable plinth (replaces sterile 1m debug-grid tiles on sunlight/golden-hour/overcast podium!).
      // Applied BEFORE NIGHT/localLights so car headlights & brake lights still illuminate the plinth cleanly at twilight/night (#262, #630).
      let wxz = p.xz + shadeExtra.anchorInfo.xz;
      let dStage = length((p - tubeLights.stage.xyz).xz);
      let g0 = noise2(wxz * 0.08) * 0.55 + noise2(wxz * 0.35 + vec2f(13.7, 7.2)) * 0.45;
      let grain = noise2(wxz * 1.45 + vec2f(51.3, 29.1));
      let innerDeck = 1.0 - smoothstep(46.0, 96.0, dStage);
      let deckTone = mix(vec3f(0.25, 0.26, 0.28), vec3f(0.32, 0.33, 0.35), g0 * 0.7 + grain * 0.3);
      let outerTone = mix(vec3f(0.19, 0.20, 0.22), vec3f(0.26, 0.27, 0.29), g0 * 0.7 + grain * 0.3);
      let archAlbedo = mix(outerTone, deckTone, innerDeck);
      let litDeck = shadePbrAo(archAlbedo, n, rd, g.sun, effDirect, directOpen, effAmbientAo, effSpecAo, mix(0.66, 0.48, innerDeck), 0.0, 0.0);
      ${useF16 ? 'col = vec3<f16>(min(max(litDeck, vec3f(0.0)), vec3f(60000.0)));' : 'col = litDeck;'}
      ${probe ? 'probeDiffuse = litDeck; probeRoughVal = mix(0.66, 0.48, innerDeck);' : ''}
    }
  }
  if (NIGHT && stuff != 5u) {
    let wetSurf = max(select(0.0, primaryWater.x, (stuff == 6u || stuff == 7u) && n.y > 0.5), trailWet);
    // The film's gleam of a lamp is wetLightSheen. A lamp's own highlight stays the dry road's, as ReSTIR has it (it reads
    // the material's roughness): with the film's roughness too, the film counted twice and a lamp blew out white (#2504).
    let lampRough = mix(surfRough, max(surfRough, baseRoughRaw), min(wetSurf * 5.0, 1.0));
    let ptGain = select(1.0, wbKnobs.lighting1.x, USE_STUDIO_PODIUM && wbKnobs.fx1.y > 0.5);
    if (USE_RESTIR && !bwSmooth) {
      if (wantRestir) {
        ${useF16 ? 'col += restirPreAdd;' : 'col += restirPreAdd;'}
        ${probe ? 'probeDiffuse += vec3f(restirPreAdd);' : ''}
      }
    } else if (USE_CLUSTER_LIGHTS) {
      if (shadeExtra.anchorInfo.w < 0.5 && clusterParams.counts.x > 0u && hit.t < 4000.0) {
        let localAdd = evalClusteredLocalLights(select(p, at, bwSmooth), n, rd, lampAlbedo, lampRough, surfMet, 0.0, wetSurf, shadows == 1u && !bwSmooth, hit.t, screenUv, linZPrimary) * ptGain;
        ${useF16 ? 'col += vec3<f16>(min(max(localAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += localAdd;'}
        ${probe ? 'probeDiffuse += localAdd;' : ''}
      }
    } else if (shadeExtra.anchorInfo.w < 0.5 && localLights.info.x > 0u && hit.t < 1600.0) {
      let localAdd = evalLocalLights(select(p, at, bwSmooth), n, rd, lampAlbedo, lampRough, 0.0, wetSurf, shadows == 1u && !bwSmooth, hit.t) * ptGain;
      ${useF16 ? 'col += vec3<f16>(min(max(localAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += localAdd;'}
      ${probe ? 'probeDiffuse += localAdd;' : ''}
    }
  }
  var neonVWallHit = false;
  var outLit = PrimaryLit(vec3f(0.0), n, surfRough, outAlpha, albedo, surfMet, trailMirror);
  if (USE_STUDIO_PODIUM) {
    let studioDark = tubeLights.header.y;
    let studioGloss = tubeLights.header.z;
    if (studioDark > 0.001 || studioGloss > 0.001 || tubeLights.header.x > 0.5) {
      if (studioDark > 0.001) {
        // In darkroom studio presets, suppress world ambient & 1m floor tick marks cleanly so wet concrete reflects ONLY the studio tubes.
        let floorDarkKeep = select(1.0 - studioDark * 0.92, 1.0 - studioDark * 0.992, n.y > 0.5);
        ${useF16 ? 'col *= f16(floorDarkKeep);' : 'col *= floorDarkKeep;'}
      }
      if (studioDark > 0.5 && n.y > 0.5) {
        // If the camera ray hits the physical backlit nfs-neon V-wall BEFORE the floor behind it, draw the glowing
        // cyclorama wall cleanly all the way down to y = 0.0 with zero mid-air horizon cutoff (garage ref B)!
        let wallHit = evalNeonVWall(g.eye, rd, hit.t);
        if (wallHit.a > 0.5) {
          outLit = PrimaryLit(wallHit.rgb, vec3f(-1.0, 0.0, 0.0), 0.9, outAlpha, wallHit.rgb, 0.0, 0.0);
          neonVWallHit = true;
        }
      }
      if (!neonVWallHit) {
        var tubeN = n;
        var tubeAlbedo = albedo;
        var tubeRough = surfRough;
        var tubeMet = surfMet;
        var tubeCoat = 0.0;
        if (studioGloss > 0.001 && n.y > 0.5) {
          let wxz = p.xz + shadeExtra.anchorInfo.xz;
          let m0 = noise2(wxz * 0.032);
          let m1 = noise2(wxz * 0.095 + vec2f(17.3, 9.1));
          let m2 = noise2(wxz * 0.32 + vec2f(41.7, 23.4));
          let puddle = smoothstep(0.26, 0.74, m0 * 0.62 + m1 * 0.38);
          let mottle = clamp(puddle * 0.74 + m2 * 0.26, 0.0, 1.0);
          // Damp troweled dark concrete matching garage refs A & B: organic wet streaks alternating with satin damp concrete.
          let epTone = mix(vec3f(0.012, 0.013, 0.016), vec3f(0.040, 0.043, 0.050), m2 * 0.65 + m1 * 0.35);
          let baseFloor = select(albedo, vec3f(0.11, 0.115, 0.13), studioDark > 0.5);
          tubeAlbedo = mix(baseFloor, baseFloor * epTone, studioDark * 0.96);
          let rFloorMin = select(0.045, wbKnobs.floorVoid.x, wbKnobs.floorVoid.x >= 0.0);
          let rFloorMax = select(0.42, wbKnobs.floorVoid.y, wbKnobs.floorVoid.y >= 0.0);
          tubeRough = mix(surfRough, mix(rFloorMin, rFloorMax, mottle), studioGloss);
          tubeCoat = studioGloss * mix(0.88, 0.16, mottle);
          ${probe ? 'probeRoughVal = tubeRough; probeCoatFactor = tubeCoat;' : ''}
          tubeMet = select(max(surfMet, select(0.0, 0.25, stuff == 12u)), 0.0, studioDark > 0.5);
          // Keep the studio floor normal perfectly flat (no normal-bump squiggles); modulate wet/dry sheen via smooth roughness mottle only.
          tubeN = n;
        }
        if (tubeLights.header.x > 0.5) {
          var tubeAdd = evalTubeLights(p, tubeN, rd, tubeAlbedo, tubeRough, tubeMet, tubeCoat, 0.0);
          if (studioDark > 0.5 && n.y > 0.5) {
            // Reflect the backlit nfs-neon V-wall softly across the wet concrete floor in front of it!
            let rWall = evalNeonVWall(p, reflect(rd, tubeN), 1e9);
            if (rWall.a > 0.5) {
              let omR = 1.0 - clamp(-rd.y, 0.0, 1.0);
              let fresFloor = 0.16 + 0.68 * (omR * omR * omR);
              tubeAdd += rWall.rgb * (fresFloor * tubeCoat * 0.42);
            }
          }
          ${useF16 ? 'col += vec3<f16>(min(max(tubeAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += tubeAdd;'}
          ${probe ? 'probeEnv += tubeAdd; probeClearcoat += tubeAdd * tubeCoat;' : ''}
        }
      }
    }
  }
  if (!neonVWallHit) {
    // One call site for both the ReSTIR and the clustered paths (both keep the cluster lists current).
    if (USE_CLUSTER_LIGHTS && retro > 0.004 && shadeExtra.anchorInfo.w < 0.5 && hit.t < 4000.0) {
      let retroAdd = retroLocalLights(select(p, at, bwSmooth), n, rd, albedo, retro, screenUv, linZPrimary);
      ${useF16 ? 'col += vec3<f16>(min(max(retroAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += retroAdd;'}
    }
    outLit = PrimaryLit(vec3f(col), n, surfRough, outAlpha, albedo, surfMet, trailMirror);
  }
  return outLit;
}

// Lightweight glass-pane own-light evaluator (avoids duplicating litPrimary for the front pane of transparent glass).
`
}
