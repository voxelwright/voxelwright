// Primary material and shading normal, starting from the geometry fitted by litPrimary (#2646).
import { HILL_FOLDS } from './common.ts'
import { wgslF32 } from '../march-shade-wgsl.ts'
import { BRICK_SURF_TUNE } from '../brick-surface-wgsl.ts'
import { WALL_RAIN } from '../material/wall-rain.ts'
import type { ShaderWorldSpec } from '../march-trace/common.ts'

export function surfaceWgsl(world: ShaderWorldSpec, canGroundTrails: boolean): string {
  return /* wgsl */ `
// The fitted normal can differ from the face used by paint and shadows on a slope.
struct SurfaceGeometry {
  at: vec3f, n: vec3f, face: vec3f, slope: bool,
  faced: bool, onWall: bool, kerbFace: bool, tread: bool, lvCells: vec3i,
}

struct Surface {
  albedo: vec3f, n: vec3f, geoN: vec3f,
  // The authored surface's own word (0: none) and the directional mip's, kept packed: \`surfaceMatter\` and
  // \`surfaceMip\` unpack them where they are read, so two words live across the marks and the sun and not sixteen (#2855).
  attr: u32, dirMipUsed: bool, dirWord: u32, dirEmissive: f32,
  rough: f32, ao: f32, wet: f32, panePaint: u32,
  at: vec3f, slope: bool, farHillW: f32, wide: f32,
  bwSmooth: bool, bwRough: f32, bwEmit: f32, retro: f32,
  brickSurfOn: bool, brickPacked: vec2u, archRoughDelta: f32, leafDapple: f32,
  // Rain on an upright face, 0..1. The ground's is wet.
  wallWet: f32,
  curbShadow: vec2f, asphRough: f32, trailAo: f32, trailRough: f32,
  trailMirror: f32, trailSparkle: f32, trailWet: f32,
  // What the wall's own joints leave of the ambient light. 1 off the surveyed walls.
  cavity: f32,
  // Dry upright-wall paint luminance before rain splash / base weathering, or -1 off upright walls (#2648).
  dryLuma: f32,
}

// The material of a cell from its packed surface, or from its stuff's own where it has none.
fn surfaceMatter(attr: u32, stuff: u32) -> PagedSurface {
  let m = looks.material[stuff];
  if (attr == 0u) { return PagedSurface(vec3f(0.0), m.rough, m.metallic, m.glow, stuff, false, false, false); }
  return pagedUnpackSurface(attr);
}

// What the deferred layers take of the directional mip, laid over the authored surface.
struct SurfaceMip { sggxRough: f32, recess: f32, emissive: f32, tint: vec3f }
fn surfaceMip(matter: PagedSurface, used: bool, word: u32, emissive: f32) -> SurfaceMip {
  var mip = SurfaceMip(0.045, 0.0, matter.emissive, matter.albedo);
  if (used) {
    if (shadeExtra.pagedMipInfo.z >= 2u) { mip.sggxRough = clamp(0.045 + f32((word >> 16u) & 255u) * (0.955 / 255.0), 0.045, 1.0); }
    if (shadeExtra.pagedMipInfo.z >= 3u) { mip.recess = f32((word >> 28u) & 15u) * (1.0 / 15.0); }
    if (emissive > 0.005) {
      mip.emissive = max(matter.emissive, emissive);
      mip.tint = dirMipDecodeRgb565(word & 65535u);
    }
  }
  return mip;
}

fn hillFoldAt(wq: vec2f) -> f32 { return noise2(wq) * 0.7 + noise2(wq * 2.3 + vec2f(5.1, 2.7)) * 0.3; }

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
  let tread = geo.tread;
  let lvCells = geo.lvCells;
  let m = looks.material[stuff];
  // The walks down the tree come first, while the pixel holds only its place: the trim's neighbours, then the sky over a
  // wet face. Asked further down, each kept the whole surface waiting in registers or spilled it (#2855).
  // (test/autotile.mjs switches the trims off by this line's first words: keep them.)
  var tileTrim = TileTrim(0.0, 0.0, 1.0, 0.0, 0u);
  if (AUTOTILE && !slope && (SHADE_CUT & 4u) == 0u && faced && hit.level == 0u) { tileTrim = autotileAsk(paintKind, hit.cell, hit.level, n, qc, 1.0 / (max(hit.t, 1.0) * g.pixel)); }
  nearForget();
  // The binder, beads, local lights and mirror share one exposure.
  // Compute rainSkyVisibility at this single site for all wettable top faces so fs() never inlines a second verticalSkyColumn (#1597).
  primaryWater = vec2f(g.weather.y, 0.0);
  // Ground risers can shade as treads. Other materials use the original hit normal.
  // (The far hills' folds below turn earth, grass and leaves only, so a paved face's normal is already its own.)
  let paving = stuff == 6u || stuff == 7u;
  let wetTop = select(hit.n.y, n.y, paving) > 0.5;
  if (g.weather.y > 0.01 && canWet(stuff, select(0u, 3u, wetTop))
      && (paving || (USE_LAYERED_ASPHALT && !FAST_SHADE && shadeExtra.skyReflect.w >= 0.0))) {
    primaryWater = surfaceWater(roadRayPoint(p, v0Center.w, roadMeta, ROAD_UNIT), hit.level, v0Center.w, true);
  }
  // A moulding, a sash or a shelf cut in quarter cells: no courses, laps or planks are laid over it (#2580).
  let quarterCell = (hit.kind & 64u) != 0u;
  let quarterTrim = quarterCell && (stuff == 8u || stuff == 9u || stuff == 10u || stuff == 14u);
  // Polished leaves are cloth (kinds.rs LEAVES | POLISHED): it hangs still and is matte.
  let cloth = stuff == 13u && (hit.kind & 128u) != 0u;
  // The finish the wall's cladding or the cloth gives in place of the material's own (#2648).
  var classRough = select(-1.0, SURFACE_CANVAS.baseRough, cloth);
  var wallTilt = vec2f(0.0);
  var cavity = 1.0;
  var rainPorosity = wallPorosity(paintKind);
  // Phase 5 (#1767): Unpack full 32-bit SurfaceAttr once per visible pixel (RGB565 linear albedo,
  // sqrt(r) roughness, metallic, HDR emissive, materialClass, flags) without collapsing to 8-bit palette.
  // Analytic bridge deck paint/barriers (#2839) override kind in Pass 1: use paintKind's exact palette
  // colour instead of the underlying voxel cell's AttrPool albedo or directional brick mip.
  let bridgeDeck = ${world.options.surveyedWalls ? 'refinedRoad(v0Center.w, roadMeta) && stuff == 7u && (paintKind & 0xff1fu) != 0x0607u && (v0Center.w & GROUND_BIT) == 0u' : 'false'};
  let bridgeWall = ${world.options.surveyedWalls ? 'onWall && (wallPlain(roadMeta) || wallDown(roadMeta)) && stuff == 7u' : 'false'};
  var attr = 0u;
  var panePaint = 0u;
  if ((hit.kind & 64u) == 0u && !seawallWater && !bridgeDeck && !bridgeWall) {
    let pagedHit = pagedSurfaceHitAt(hit.cell - lvCells, hit.level);
    let unpacked = pagedUnpackSurface(pagedHit.x);
    if (unpacked.valid && unpacked.materialClass == stuff) {
      attr = pagedHit.x;
      if (stuff == 11u && paneHasColour((paintKind >> 8u) & 255u, pagedHit.x)) {
        panePaint = pagedHit.x;
      }
    }
  }
  if ((hit.kind & 64u) != 0u && stuff == 11u) {
    let coat = pagedSurfaceAt(hit.cell - lvCells, hit.level);
    if (paneHasCoat(paintKind, coat)) { panePaint = coat; }
  }
  let pagedSurf = surfaceMatter(attr, stuff);
  var albedo = vec3f(0.0);
  var dirWord = 0u;
  var dirEmissive = 0.0;
  var dirMipUsed = false;
  let dm = primaryDirectionalMip(hit, n, v0Center, roadMeta, pagedSurf.valid);
  if (dm.valid) {
    dirMipUsed = true;
    albedo = dm.albedo;
    dirWord = primaryDirectionalMipWord(hit);
    dirEmissive = dm.emissive;
  }
  ${world.options.surveyedWalls ? `if (onWall && roadMeta > 0.0 && !FAST_SHADE) {
    let tint = (paintKind >> 8u) & 255u;
    let plain = select(select(m.colour, looks.palette[tint].rgb, tint != 0u), pagedSurf.albedo, pagedSurf.valid);
    let trim = quarterCell || wallPlain(roadMeta);
    if (!HAS_OPAQUE || trim || wallIndoor(roadMeta)) {
      // Trim, and a wall that looks into a room: plain paint, with no cladding or weather.
      albedo = plain;
      if (!trim) { classRough = SURFACE_STUCCO.baseRough; }
    } else {
      let pixel = hit.t * g.pixel / ROAD_UNIT;
      let lean = vec2f(abs(dot(rd, n)), sqrt(max(1.0 - rd.y * rd.y, 0.0)));
      let cladding = wallDetail(paintKind, plain, vec3f(p.x, p.y - g.sea, p.z) / ROAD_UNIT, n, vec2f(pixel) / max(lean, vec2f(0.12)));
      albedo = cladding.albedo;
      classRough = cladding.rough;
      wallTilt = cladding.tilt;
      cavity = surfaceCavity(cladding.joint);
      rainPorosity = cladding.porosity;
    }
  } else if (HAS_ROAD && stuff == 6u && n.y > 0.5 && (paintKind & 16u) == 0u && !FAST_SHADE) {
    // The old colour varied by whole block and re-seeded whenever the road
    // climbed a cell. Keep the material tint and get wear from continuous XZ.
    let tint = (paintKind >> 8u) & 255u;
    albedo = select(select(m.colour, looks.palette[tint].rgb, tint != 0u), select(pagedSurf.albedo, albedo, dirMipUsed), pagedSurf.valid);
  } else if (HAS_ROAD && stuff == 7u && !bridgeDeck && n.y > 0.5 && (paintKind & 0xb0u) == 0u && !FAST_SHADE && refinedRoad(v0Center.w, roadMeta)) {
    albedo = groundPour(paintBase(paintKind), ro, rd, hit.t);
  } else if (bridgeDeck || bridgeWall) {
    albedo = paintBase(paintKind);
  } else if (pagedSurf.valid) {
    let richBase = select(pagedSurf.albedo, albedo, dirMipUsed);
    albedo = select(richBase, m.colour, stuff == 11u && panePaint == 0u);
  } else if (FAST_SHADE) {
    // Palette fallback for cells without an authored surface. Leave out procedural grain.
    albedo = paintBase(paintKind);
  } else {
    albedo = paint(paintKind, hit.cell * i32(1u << hit.level), face, select(0.0, 1.0, hit.level == 0u && faced && !quarterTrim), qc, select(0.0, 1.0 / (max(hit.t, 1.0) * g.pixel), hit.level == 0u && faced));
  }` : `if (pagedSurf.valid) {
    let richBase = select(pagedSurf.albedo, albedo, dirMipUsed);
    albedo = select(richBase, m.colour, stuff == 11u && panePaint == 0u);
  } else {
    albedo = paint(paintKind, hit.cell * i32(1u << hit.level), face, select(0.0, 1.0, hit.level == 0u && faced && !quarterTrim), qc, select(0.0, 1.0 / (max(hit.t, 1.0) * g.pixel), hit.level == 0u && faced));
  }`}
  if (panePaint != 0u) { albedo = pagedAlbedoLinear(panePaint); }
  // Style C (#1159, #1288): distant hillside terrain is shaded by broad world-space macro folds instead of coarse voxel
  // faces, their 16.7 m albedo patches (warmA) and their sun-map self-shadow speckle (W-01, C-03). Two bands, combined
  // by max: by day from 3.2 km (Angel Island at ~6 km, unchanged), and at every hour from ${HILL_FOLDS.midFrom / 10} m to
  // ${HILL_FOLDS.midTo / 10} m (the Marin ridge behind the north approach in fog-dawn read as alternating dark-teal
  // and olive rectangles). Nothing nearer than ${HILL_FOLDS.midFrom / 10} m is touched: street and park trees keep their own shading.
  let hillDetail = HAS_SOFT && !FAST_SHADE && shadeExtra.skyReflect.z > 0.001;
  var farHillW = 0.0;
  var hillFold = 0.5;
  if (hillDetail && hit.t > ${wgslF32(HILL_FOLDS.midFrom)} && (stuff == 1u || stuff == 2u || stuff == 3u || stuff == 4u || stuff == 13u)) {
    let dayHillW = smoothstep(32000.0, 48000.0, hit.t) * smoothstep(0.25, 0.65, g.day);
    let midHillW = smoothstep(${wgslF32(HILL_FOLDS.midFrom)}, ${wgslF32(HILL_FOLDS.midTo)}, hit.t);
    farHillW = max(dayHillW, midHillW) * shadeExtra.skyReflect.z;
    hillFold = smoothstep(0.30, 0.70, hillFoldAt((p.xz + shadeExtra.anchorInfo.xz) * 0.00042));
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
  if (AUTOTILE) { albedo = autotilePaint(albedo, paintKind, tileTrim); }
  if (seawallWater) { albedo *= 0.84; }
  if ((hit.kind & 16u) != 0u) { albedo = max(albedo, vec3f(0.16)); }
  var walkRough = -1.0;
  var bwRough = 0.0;
  var bwSmooth = false;
  var bwAo = 1.0;
  var bwEmit = 0.0;
  // Retroreflection share (see retroLocalLights): 1 for sign sheeting, RETRO_PAINT for beaded lane paint.
  var retro = 0.0;
  ${world.options.surveyedWalls ? `if ((SHADE_CUT & 32u) == 0u) {
  var bwSkipMarks = false;
  if ((HAS_ROAD || HAS_MASONRY) && !TILE_SURVEYED) {
    let bw = bwSurface(albedo, n, stuff, ro, rd, hit.t, p.y - g.sea, hit.level);
    albedo = bw.albedo;
    if (bw.smoothed) { n = bw.n; face = n; slope = true; at = p + n * (1.5 * lvInvScale); bwSmooth = true; bwAo = bw.ao; }
    bwRough = bw.rough;
    bwEmit = bw.emit;
    bwSkipMarks = bw.skipMarks;
    // The Broadway Tunnel's sign legend is sheeting; its own glow (bw.emit) is only the night floor under the lobe.
    if (HAS_MASONRY && stuff == 12u && bwSmooth && bwEmit > 0.0) { retro = 1.0; }
  }
  if (HAS_ROAD && !onWall && (paintKind & 0xff1fu) == 0x0607u && !bwSkipMarks && n.y > -0.1 &&
      (refinedRoad(v0Center.w, roadMeta) || roadMeta <= -5.0 || kerbFace || (roadMeta == 0.0 && tread && hit.level <= 1u))) {
    let walk = sidewalkLook(albedo, ro, rd, hit.t, n, roadMeta, FAST_SHADE);
    albedo = walk.colour;
    n = walk.normal;
    face = walk.face;
    // The survey already supplies the bevel. Never shade a voxel riser
    // under a fitted top or turn a reveal back into a tread.
    if (walk.rough >= 0.0) {
      slope = true;
      walkRough = walkRoughness(walk, select(pagedSurf.roughness, classRough, classRough >= 0.0 && !bwSmooth));
    }
  }
  if (HAS_ROAD && ((stuff == 6u && hit.out >= 0.0 && n.y > 0.5) || (stuff == 7u && n.y > 0.5 && (hit.kind & 16u) == 0u)) && !bwSkipMarks) {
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
  result.geoN = face;
  result.rough = select(pagedSurf.roughness, classRough, classRough >= 0.0 && !bwSmooth);
  if (walkRough >= 0.0) { result.rough = walkRough; }
  result.ao = bwAo;
  // The finish pass still calls surfaceWet with the final normal and roughness.
  // primaryWater.y carries parking cover, not puddle coverage.
  result.wet = primaryWater.x;
  result.attr = attr;
  result.panePaint = panePaint;
  result.dirMipUsed = dirMipUsed;
  result.dirWord = dirWord;
  result.dirEmissive = dirEmissive;
  result.at = at;
  result.slope = slope;
  result.farHillW = farHillW;
  result.bwSmooth = bwSmooth;
  result.bwRough = bwRough;
  result.bwEmit = bwEmit;
  result.retro = retro;

  // Detail changes the shading normal and albedo. Keep the fitted face and base F0 above.
  let geomN = result.geoN;
  let wide = lvInvScale / (max(hit.t, 1.0) * g.pixel);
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
  // A joint is a groove: its lower lip looks up and catches the light, its upper lip looks down. Tilt is (along, up).
  if (dot(wallTilt, wallTilt) > 1e-7 && !bwSmooth) {
    var wn = normalize(n + vec3f(n.z * wallTilt.x, wallTilt.y, -n.x * wallTilt.x));
    let ndvW = dot(wn, -rd);
    if (ndvW < 0.06) {
      let baseNdv = dot(n, -rd);
      let fracKeep = clamp((baseNdv - 0.06) / max(baseNdv - ndvW, 1e-4), 0.0, 1.0);
      wn = normalize(mix(n, wn, fracKeep));
    }
    n = wn;
  }
  // Sub-cm triplanar PBR surface detail keyed on wrapped integer cell coordinates (#1560).
  // A surveyed wall has its units' own relief and roughness above, so noise is not laid over them.
  var archRoughDelta = 0.0;
  if (USE_BRICK_SURFACE && brickSurfOn && (SHADE_CUT & 4u) == 0u && faced && !onWall && !bwSmooth && (g.flags & 32u) == 0u && hit.level <= 1u && archEligible) {
    let archScale = f32(1u << hit.level);
    let archSharp = 1.0 / (max(hit.t, 1.0) * g.pixel);
    let ciArch = select((hit.kind >> 8u) & 255u, 0u, seawallWater);
    // (Its last argument leaves out mortar and laps: quarter cells keep only the fine grain.)
    let archDet = archTriplanarDetail(hit.cell * i32(1u << hit.level), qc * archScale, geomN, stuff, ciArch, archSharp, quarterCell);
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
  if (HAS_SOFT && USE_FOLIAGE_SHADE && stuff == 13u && !cloth && hit.level <= 1u && farHillW < 0.5 && (g.flags & 32u) == 0u) {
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
  if (HAS_MASONRY && USE_FOLIAGE_SHADE && !FAST_SHADE && stuff == 9u && hit.level == 0u && hit.t < 220.0 && geomN.y < -0.5 && (g.flags & 32u) == 0u && !onWall && shadeExtra.windInfo.z > 0.2) {
    let cAwn = hit.cell - lvCells;
    if (!solidNear(cAwn + vec3i(0, 2, 0), 0u)) {
      n = evalAwningWindNormal(hit.cell, qc, n, rd, hit.t, shadeExtra.windInfo, shadeExtra.windState);
    }
  }
  nearForget();
  var asphRough = -1.0;
  var stoneGlint = 0.0;
  ${world.options.surveyedWalls ? `if (HAS_ROAD && stuff == 6u && !bwSmooth && n.y > 0.5) {
    if (USE_LAYERED_ASPHALT && !FAST_SHADE) {
      let skin = finishRoad(albedo, result.rough, n, p, rd, hit, roadMeta, primaryWater, ${world.options.roadMaterial ?
        'roadFinish(roadRayPoint(p, v0Center.w, roadMeta, ROAD_UNIT), hit.level, v0Center.w, dot(n, -rd))' : '1.0'});
      albedo = skin.albedo;
      n = skin.n;
      asphRough = skin.rough;
      stoneGlint = skin.glint;
    } else {
      var leanAlbedo = albedo;
      var leanRough = mix(result.rough, markFinish.rough, markFinish.gloss);
      if (hit.out < 0.0) {
        let lScale = 1u << hit.level;
        let lCorner = hit.cell * i32(lScale);
        let lCell = roadCorner(lCorner, i32(ROAD_UNIT));
        let lResidual = lCorner - lCell * i32(ROAD_UNIT);
        let lq = ((p - g.level[hit.level].boxMin) - vec3f(hit.cell - lvCells) * f32(lScale) + vec3f(lResidual)) / ROAD_UNIT;
        leanAlbedo = exposedCourse(leanAlbedo, -roadMeta, lCell, lq);
        leanRough = 0.94;
      }
      let deferWet = !FAST_SHADE && attr != 0u && shadeExtra.deferredParams0.z > 0.001;
      if (!deferWet && result.wet > 0.01) {
        let markKeep = select(max(markProtected, markFinish.beads), 0.0, hit.out < 0.0);
        let wDamp = fn_wet_damp(result.wet) * (1.0 - markKeep);
        let wFilm = fn_wet_film(result.wet) * (1.0 - markKeep);
        asphRough = fn_wet_roughness(leanRough, wDamp, wFilm, 0.0, 0.0);
        albedo = fn_wet_albedo(leanAlbedo, 0.70, wDamp, 0.0, wFilm);
      } else {
        asphRough = leanRough;
        albedo = leanAlbedo;
      }
    }
    if ((v0Center.w & 0x10000000u) != 0u && hit.t < 365.0 * ROAD_UNIT && !FAST_SHADE) {
      let pan = walkGutter(p, rd, hit.t, geomN);
      result.curbShadow = pan.shadow;
      let channel = pan.material;
      let coverage = channel.a * (1.0 - max(markProtected, markFinish.beads));
      let wet = fn_wet_film(result.wet);
      let gutter = fn_wet_albedo(channel.rgb, 0.76, fn_wet_damp(result.wet), 0.0, wet);
      albedo = mix(albedo, gutter, coverage);
      asphRough = mix(asphRough, mix(0.81, 0.23, wet), coverage);
      n = normalize(mix(n, geomN, coverage * 0.88));
      stoneGlint *= 1.0 - coverage;
    }
  } else if (wetTop && n.y > 0.5 && canWet(stuff, 3u) && result.wet > 0.01) {
    let wDamp = fn_wet_damp(result.wet);
    let wFilm = fn_wet_film(result.wet);
    albedo = fn_wet_albedo(albedo, wetPorosity(stuff), wDamp, 0.0, wFilm);
    asphRough = fn_wet_roughness(result.rough, wDamp, wFilm, 0.0, 0.0);
  }` : `if (HAS_ROAD && stuff == 6u && n.y > 0.5) {
    let deferWet = !FAST_SHADE && attr != 0u && shadeExtra.deferredParams0.z > 0.001;
    if (!deferWet && result.wet > 0.01) {
      let wDamp = fn_wet_damp(result.wet);
      let wFilm = fn_wet_film(result.wet);
      asphRough = fn_wet_roughness(result.rough, wDamp, wFilm, 0.0, 0.0);
      albedo = fn_wet_albedo(albedo, 0.70, wDamp, 0.0, wFilm);
    }
  } else if (wetTop && n.y > 0.5 && canWet(stuff, 3u) && result.wet > 0.01) {
    let wDamp = fn_wet_damp(result.wet);
    let wFilm = fn_wet_film(result.wet);
    albedo = fn_wet_albedo(albedo, wetPorosity(stuff), wDamp, 0.0, wFilm);
    asphRough = fn_wet_roughness(result.rough, wDamp, wFilm, 0.0, 0.0);
  }`}
  // Dry upright-wall paint luminance before rain splash & brick base weathering so nightLift/nightGlow stay calibrated to the dry wall (#2648).
  let dryLuma = select(-1.0, dot(max(albedo, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)), abs(geomN.y) < 0.5 && faced && !bwSmooth && wallTakesRain(stuff));
  // Rain on an upright face (#2648): a splash band at its foot, water running down it, and a thin damp over the rest. It
  // darkens, smooths and takes the lamps' sheen, and traces no reflection: classifyPixel never asks for one.
  var wallWet = 0.0;
  if (g.weather.x > 0.01 && rainReach > 0.001 && abs(geomN.y) < 0.5 && faced && !bwSmooth && (cloth || wallTakesRain(stuff))) {
    ${world.options.surveyedWalls ? `// A belt or cornice overhead keeps the weather off; a wall that looks into a room gets none.
    let open = select(1.0, select(wallShade(roadMeta).x, 0.0, wallIndoor(roadMeta)), onWall);
    let sheltered = onWall && wallIndoor(roadMeta);` : `let open = 1.0;
    let sheltered = false;`}
    // Both patterns fade out with the brickmap (25 m), so past it only kerbs keep their splash.
    let seen = select(0.0, bitcast<f32>(brickPacked.y), brickPacked.x != 0u);
    let streak = f32((brickPacked.x >> 20u) & 15u) / 15.0 * seen * mix(0.82, 1.0, qc.y);
    let damp = f32((brickPacked.x >> 24u) & 15u) / 15.0 * seen;
    let kerb = kerbFace || (!onWall && stuff == 7u && roadMeta <= -5.0);
    let height = select(wallHeightFromDamp(damp, qc.y), 0.0, kerb);
    var runoff = 0.0;
    if (max(streak, damp) > 0.0) {
      let wrap = ${WALL_RAIN.wrapCells} * i32(ROAD_UNIT) - 1;
      let along = select(p.x + f32(i32(g.fog.w) & wrap), p.z + f32(i32(g.fogTint.a) & wrap), abs(geomN.x) > abs(geomN.z)) / ROAD_UNIT;
      let cellPx = ROAD_UNIT / (max(hit.t, 1.0) * g.pixel) * abs(dot(rd, geomN));
      runoff = max(streak, damp) * wallRunoffColumn(along, (p.y - g.sea) / ROAD_UNIT, g.time, smoothstep(0.4, 1.2, cellPx));
    }
    let fade = 1.0 - smoothstep(${wgslF32(WALL_RAIN.fadeFrom)}, ${wgslF32(WALL_RAIN.fadeTo)}, hit.t / ROAD_UNIT);
    wallWet = select(fn_wall_rain_cover(g.weather.x, height, runoff, open) * rainReach * fade, 0.0, sheltered);
    if (wallWet > 0.001) {
      let wDamp = fn_wet_damp(wallWet);
      let wFilm = fn_wet_film(wallWet);
      let dryRough = select(select(result.rough, min(result.rough, bwRough), bwRough > 0.0), min(result.rough, 0.22), (hit.kind & 128u) != 0u && !cloth);
      albedo = fn_wet_albedo(albedo, rainPorosity, wDamp, 0.0, wFilm);
      asphRough = fn_wet_roughness(dryRough, wDamp, wFilm, 0.0, 0.0);
    }
  }
  var trailAo = 1.0;
  var trailRough = -1.0;
  var trailMirror = 0.0;
  var trailSparkle = stoneGlint;
  var trailWet = 0.0;
  ${canGroundTrails ? `if (HAS_TRAILS && USE_GROUND_TRAILS && !FAST_SHADE && !onWall && !bwSmooth && n.y > 0.5 && farHillW < 0.5) {
    let ciTrail = select((hit.kind >> 8u) & 255u, 0u, seawallWater);
    let rSeed = select(select(select(result.rough, min(result.rough, bwRough), bwRough > 0.0), min(result.rough, 0.22), (hit.kind & 128u) != 0u && !cloth), asphRough, asphRough >= 0.0);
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
    // (Worked out here and not with the fold's colour above: a far hill's normal waited out the road's marks, #2855.)
    let wq = (p.xz + shadeExtra.anchorInfo.xz) * 0.00042;
    let fold0 = hillFoldAt(wq);
    let hillFoldN = normalize(vec3f(-(hillFoldAt(wq + vec2f(0.3, 0.0)) - fold0) * 2.2, 1.0, -(hillFoldAt(wq + vec2f(0.0, 0.3)) - fold0) * 2.2));
    let blendedN = mix(n, hillFoldN, farHillW);
    n = select(hillFoldN, normalize(blendedN), dot(blendedN, blendedN) > 1e-4);
  }

  result.albedo = albedo;
  result.n = n;
  result.wide = wide;
  result.brickSurfOn = brickSurfOn;
  result.brickPacked = brickPacked;
  result.archRoughDelta = archRoughDelta;
  result.leafDapple = leafDapple;
  result.wallWet = wallWet;
  result.asphRough = asphRough;
  result.trailAo = trailAo;
  result.trailRough = trailRough;
  result.trailMirror = trailMirror;
  result.trailSparkle = trailSparkle;
  result.trailWet = trailWet;
  result.cavity = select(cavity, 1.0, bwSmooth);
  result.dryLuma = dryLuma;
  return result;
}

// Lightweight glass-pane own-light evaluator (avoids duplicating litPrimary for the front pane of transparent glass).
`
}
