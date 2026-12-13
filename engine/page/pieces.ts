import { createHeroFaceCoverer, hasHeroCockpit, hasHeroEngineBay, releaseWornHero, type WornHero } from './hero-vehicle.ts'
// A body on its way (#140, #146). While it moves it is not cells of the world, so the rays do
// not see it: it is drawn as its outside faces, rows of them merged in the core, over the
// marched picture and tested against its depth. The faces are sent to the GPU once; each frame
// only says where the body is and how it is turned. It is lit as the world is and stands in the
// world's shadows (the sun's maps); it casts none of its own. Its glass is seen through (#163): drawn after what is
// solid, it lets what is behind it show, tinted, with what it mirrors on it. Its glass faces are kept apart from the
// solid ones when it is made, so the solid faces are drawn as they were and the glass passes draw only glass. With
// mirrors off it is still seen through, tinted, and mirrors nothing (#74: a pale face there, as the world's glass
// is, made every window of a car opaque from its own seat on the Low and Medium presets). A thing of finer cells may carry a smooth word a face (#38,
// fine.ts `facesWithSmooth`): its outside is then lit by a normal from the shape round it, darkened in its hollows,
// and its paint and glass mirror as a car's do, where a face lit by its square normal showed each step of a curve.
// A vehicle that has been struck (#37, #1147, crash-field.ts) is drawn bent by its 3D crash displacement field,
// its paint is scuffed to primer and bare steel in them, and its glass cracks near them. Only rows whose bounding box
// overlaps an active dent sphere or torn opening are split into 1-cell unit faces so bent faces meet without exploding
// undamaged regions; pieces are frustum- and backface-culled so off-screen and back-facing quads pay nothing.
import type { CrashOpening } from './crash-opening.ts'
import { DEPTH, FAR, NEAR, shader, type Target } from '../probe/gpu.ts'
import { getTextureCompressor } from './tex-compress.ts'
import { writeLitViewProj } from './oracle-glb.ts'
import {
  buildCrashField, CRASH_SHADING_WGSL, crashGridShown, crashSettings, crashSettingsRevision, hideCrashGrid, showCrashGrid,
  type CrashGridShown, type DeformState,
} from './crash-field.ts'
import { writeFrustumPlanesFromCamera, type GpuCamera } from './gpu-particles.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import { GLASS, GLOBALS, LIGHT, PAINT, SUNLIT, VELOCITY_FORMAT, materials, palette, type Marcher, type OverlayTemporal, type View } from './march.ts'
import type { HiZSnapshot } from './hiz-cull.ts'
import {
  createPieceIndirectCuller, PIECE_FRAME_BYTES, PIECE_INDIRECT_STRUCTS_WGSL, PIECE_REC_WORDS,
  PREC_AABB_MAX, PREC_AABB_MIN, PREC_C0_REV, PREC_C1_HEAD, PREC_C2_AXIS, PREC_CELLS_GHOST, PREC_CENTER_RADIUS,
  PREC_COM_BRAKE, PREC_CRACKS, PREC_DETAIL_SPAN, PREC_FACE_SPAN, PREC_FLAG_OPAQUE_GLASS, PREC_FLAG_SKIP_ANG_CULL,
  PREC_LAMP_MASK, PREC_MID_FRONT, PREC_POS_CELL, PREC_PREV_C0, PREC_PREV_C1, PREC_PREV_C2, PREC_PREV_POS_HAS,
  PREC_SMOOTH_DETAIL, PREC_TEX_OFF_CHAR, type PieceIndirectCuller,
} from './pieces-indirect.ts'
import { DEVICE } from './bay.ts'
import { LIGHT_EXTRA, LOCAL_LIGHTS_STRUCT, VEHICLE_LAMP_GLOW_WGSL, localLightsEval, type LocalLightSink } from './lights.ts'
import { TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_STRUCT } from './tube-lights.ts'
import { WORKBENCH_KNOBS_STRUCT } from './workbench-knobs.ts'
import { SHADER_PROBE_FIND_WGSL, SHADER_PROBE_STRUCTS_WGSL } from './shader-probe.ts'
import type { Born } from './told.ts'
import { releaseBuffer } from './wasm.ts'
import { sortFaces, sortFacesJob, type SortFacesJob, type SortFacesScratch, type SortedFaces } from './sort-faces.ts'
import { createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

export { sortFaces, type SortFacesScratch, type SortedFaces }

const pieceCode = (probe: boolean, indirect = false) => /* wgsl */ `
struct U {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, midX: f32,
  forward: vec3f, midY: f32,
  sun: vec3f, midZ: f32,
  // The body's middle of mass from the anchor, and in its own cells; where its low corner was in the world when
  // it came loose (its cells keep their shades); and how it is turned, as the three columns of a matrix.
  // cell: how big one of the body's cells is, in the world's (1 for what came loose from it; less for a thing made finer).
  pos: vec3f, cell: f32,
  // ghost: not 0 for a thing not yet made, drawn pale and seen through (the ask bar's ghost, #220).
  cells: vec3i, ghost: i32,
  com: vec3f, lampBrake: f32,
  c0: vec3f, lampRev: f32,
  c1: vec3f, lampHead: f32,
  c2: vec3f, lampAxis: f32,
  // Whether smooth words are heeded (#38): 0 draws every face by its square normal, as before them; 1 lights it by
  // its smooth one; 2 moves its corners onto the surface too (#257). mirrors: 0 is
  // the M key's mirrors off, under which glass is seen through, tinted, and mirrors nothing (#74).
  // detail: not 0 for a look with a detail atlas (#257): its layer plus one, times 64, plus how many of the atlas's
  // texels lie along one of this look's cells.
  smoothOn: f32, mirrors: f32, frontZ: f32, detail: f32,
  // Crash field (#1147): (texel, gridOn, health, maxGlassCrack).
  crashInfo: vec4f,
  // Per-window crack origins (#61): front, rear, left, right; each (originX, originY, originZ, strength).
  cracks: array<vec4f, 4>,
  // Per-corner lamp mask [FL, FR, RL, RR] (0 = dead, 1 = healthy, #584).
  lampMask: vec4f,
  // Crop offset into the full-car detail atlas (xyz in fine cells) + charred soot amount (w in 0..1).
  texOffChar: vec4f,
  // Original full-car fine grid size (xyz; 0 => use mid*2) + w > 0.5 bypasses detail depth occlusion.
  detailSpan: vec4f,
  // Previous frame rigid transform relative to current anchor + frame Halton NDC jitter + previous camera VP.
  prevPos: vec3f, hasPrevObj: f32,
  prevC0: vec3f, jitterX: f32,
  prevC1: vec3f, jitterY: f32,
  prevC2: vec3f, hasPrevCam: f32,
  prevViewProj: mat4x4f,
}
struct Material { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, pad: f32 }
struct Looks { palette: array<vec4f, 256>, material: array<Material, 16> }
${indirect ? `${PIECE_INDIRECT_STRUCTS_WGSL}
@group(0) @binding(0) var<uniform> frameU: PieceFrameU;
@group(0) @binding(1) var<storage, read> looks: Looks;
@group(0) @binding(2) var detailTex: texture_2d_array<f32>;
@group(0) @binding(3) var detailSamp: sampler;
@group(0) @binding(4) var<storage, read> pieceRecs: array<PieceRec>;
@group(0) @binding(5) var<storage, read> megaFaces: array<u32>;
@group(0) @binding(6) var<storage, read> visibleFaces: array<vec2u>;
var<private> u: U;
fn loadPieceU(pieceIdx: u32, forVertex: bool) {
  let pr = pieceRecs[pieceIdx];
  u.eye = frameU.eyeTanHalf.xyz; u.tanHalf = frameU.eyeTanHalf.w;
  u.right = frameU.rightAspect.xyz; u.aspect = frameU.rightAspect.w;
  u.up = frameU.upMirrors.xyz; u.midX = pr.midFront.x;
  u.forward = frameU.forwardHasPrevCam.xyz; u.midY = pr.midFront.y;
  u.sun = frameU.sunPad.xyz; u.midZ = pr.midFront.z;
  u.pos = pr.posCell.xyz; u.cell = pr.posCell.w;
  u.cells = pr.cellsGhost.xyz; u.ghost = pr.cellsGhost.w;
  u.com = pr.comLampBrake.xyz; u.lampBrake = pr.comLampBrake.w;
  u.c0 = pr.c0LampRev.xyz; u.lampRev = pr.c0LampRev.w;
  u.c1 = pr.c1LampHead.xyz; u.lampHead = pr.c1LampHead.w;
  u.c2 = pr.c2LampAxis.xyz; u.lampAxis = pr.c2LampAxis.w;
  u.smoothOn = pr.smoothDetail.x; u.mirrors = frameU.upMirrors.w; u.frontZ = pr.midFront.w; u.detail = pr.smoothDetail.y;
  u.crashInfo = vec4f(1.0, 0.0, pr.smoothDetail.z, pr.smoothDetail.w);
  u.lampMask = pr.lampMask;
  u.texOffChar = pr.texOffChar;
  u.detailSpan = pr.detailSpan;
  u.hasPrevObj = pr.prevPosHas.w;
  u.hasPrevCam = frameU.forwardHasPrevCam.w;
  if (forVertex) {
    u.prevPos = pr.prevPosHas.xyz;
    u.prevC0 = pr.prevC0.xyz; u.jitterX = frameU.jitterDebug.x;
    u.prevC1 = pr.prevC1.xyz; u.jitterY = frameU.jitterDebug.y;
    u.prevC2 = pr.prevC2.xyz;
    u.prevViewProj = frameU.prevViewProj;
  } else {
    u.cracks = pr.cracks;
  }
}` : `@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<uniform> looks: Looks;
@group(0) @binding(2) var detailTex: texture_2d_array<f32>;
@group(0) @binding(3) var detailSamp: sampler;
@group(0) @binding(4) var crashGrid: texture_3d<f32>;
@group(0) @binding(5) var crashSampler: sampler;`}
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
${TUBE_LIGHTS_STRUCT}
${WORKBENCH_KNOBS_STRUCT}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
// Where the march looked through a pane of the world's glass: what it lets through, and how far off it is (march.ts panes).
@group(1) @binding(2) var panes: texture_2d<f32>;
@group(1) @binding(3) var<uniform> localLights: LocalLights;
@group(1) @binding(4) var<uniform> tubeLights: TubeLights;
@group(1) @binding(5) var<uniform> wbKnobs: WorkbenchKnobs;
${probe ? `${SHADER_PROBE_STRUCTS_WGSL}
@group(2) @binding(0) var<uniform> probeQuery: ProbeQuery;
@group(2) @binding(1) var<storage, read_write> probeOut: array<ProbeSample>;
@group(2) @binding(2) var probeDepthTex: texture_depth_2d;
${SHADER_PROBE_FIND_WGSL}
` : ''}
${SUNLIT}
${LIGHT}
${localLightsEval()}
${VEHICLE_LAMP_GLOW_WGSL}
${TUBE_LIGHTS_EVAL_WGSL}
// Procedural-town street lamps (city.rs 1280x800 block grid, within 3.5 km of HOME); in San Francisco real lamps arrive
// via localLights. The world's rule for the same lamps (march-shade.ts): the pool squared, so it falls off between them,
// and mostly on what faces up (#255: summed straight and on every side, it lit a car's flanks mid-block as bright as paint
// by day, and the road beside it stayed dark).
fn pieceTownLamps(at: vec3f, n: vec3f) -> f32 {
  let worldXZ = at.xz + vec2f(g.fog.w, g.fogTint.a);
  let out = (floor(worldXZ / vec2f(1280.0, 800.0)) + 0.5) * vec2f(1280.0, 800.0) - vec2f(700.0, 4070.0);
  if (dot(out, out) >= 35000.0 * 35000.0) { return 0.0; }
  let block = worldXZ - floor(worldXZ / vec2f(1280.0, 800.0)) * vec2f(1280.0, 800.0);
  var pool = 0.0;
  for (var k = 0; k < 9; k++) {
    let lamp = array<vec2f, 9>(vec2f(23.0, 9.0), vec2f(131.0, 23.0), vec2f(9.0, 117.0), vec2f(117.0, 131.0), vec2f(369.0, 35.0), vec2f(673.0, 105.0), vec2f(977.0, 35.0), vec2f(35.0, 361.0), vec2f(105.0, 581.0))[k];
    var d = abs(block - lamp);
    d = min(d, vec2f(1280.0, 800.0) - d);
    pool += 1.0 / (1.0 + dot(d, d) / 6400.0);
  }
  return min(pool * pool, 1.2) * (0.12 + 0.88 * max(n.y, 0.0));
}
${GLASS}
${CRASH_SHADING_WGSL}
${indirect ? `fn pieceCrashActive() -> bool { return false; }
fn pieceCrashBend(p: vec3f, n: vec3f) -> DeformResult { return DeformResult(p, n, 0.0, 0.0); }` : `fn pieceCrashActive() -> bool {
  return u.crashInfo.y > 0.5 && textureDimensions(crashGrid).x > 1u;
}
fn pieceCrashAt(q: vec3f) -> vec4f {
  let dim = vec3f(textureDimensions(crashGrid));
  return textureSampleLevel(crashGrid, crashSampler, q / (dim * u.crashInfo.x), 0.0);
}
fn pieceCrashBend(p: vec3f, n: vec3f) -> DeformResult {
  if (!pieceCrashActive()) { return DeformResult(p, n, 0.0, 0.0); }
  let here = pieceCrashAt(p);
  let h = max(u.crashInfo.x * 0.5, 0.5);
  let dx = (pieceCrashAt(p + vec3f(h, 0.0, 0.0)).xyz - pieceCrashAt(p - vec3f(h, 0.0, 0.0)).xyz) / (2.0 * h);
  let dy = (pieceCrashAt(p + vec3f(0.0, h, 0.0)).xyz - pieceCrashAt(p - vec3f(0.0, h, 0.0)).xyz) / (2.0 * h);
  let dz = (pieceCrashAt(p + vec3f(0.0, 0.0, h)).xyz - pieceCrashAt(p - vec3f(0.0, 0.0, h)).xyz) / (2.0 * h);
  let fx = vec3f(1.0, 0.0, 0.0) + dx;
  let fy = vec3f(0.0, 1.0, 0.0) + dy;
  let fz = vec3f(0.0, 0.0, 1.0) + dz;
  let cof = mat3x3f(cross(fy, fz), cross(fz, fx), cross(fx, fy));
  let raw = cof * n;
  let norm = select(n, normalize(raw), dot(raw, raw) > 1e-8);
  let strain = clamp(here.w, 0.0, 1.0);
  return DeformResult(p + here.xyz, norm, strain, strain);
}`}
// Specialize ghost stipple discard out of normal solid pipelines (#957) so Apple Silicon TBDR keeps hardware Early-Z,
// and early-reject rigid back-facing solid quads before projection/prevClip work (off for double-sided glass passes).
override GHOST: bool = false;
override SOLID_CULL: bool = true;
struct Out {
  // (Invariant: the glass's nearest-layer pass and the passes that draw it must reach the very same depth.)
  @builtin(position) @invariant pos: vec4f,
  @location(0) at: vec3f,
  // The face's own square normal, in the piece's cells (n) and in the world (facing): what its cell is, which end of
  // a vehicle it is at, which side of a pane is seen, and how the sun's maps are read.
  @location(1) @interpolate(flat) n: vec3f,
  @location(2) @interpolate(flat) kind: u32,
  @location(3) @interpolate(flat) facing: vec3f,
  @location(4) seen: vec3f,
  // What it is lit by (#38): its smooth normal in the world (its square one where it has none), how open it is
  // (1 where it has none), each blended across it from its corners; and whether it has them.
  @location(5) lit: vec3f,
  @location(6) open: f32,
  @location(7) @interpolate(flat) hasSmooth: u32,
  // How scuffed and how creased it is here by its dents (#37): 0 on a piece never struck.
  @location(8) wear: vec2f,
  // Where it is in the piece's cells and which way its smooth normal looks there, for its detail atlas (#257).
  @location(9) tex: vec3f,
  @location(10) own: vec3f,
  // Whether the face is the inside of a smooth thing's skin: no smooth words on a thing that has them.
  @location(11) @interpolate(flat) inner: u32,
  @location(12) curClip: vec4f,
  @location(13) prevClip: vec4f,
  ${indirect ? '@location(14) @interpolate(flat) pieceIdx: u32,' : ''}
}
const NEAR = 1.0;
const FAR = 100000.0;
// A smooth word's normal (fine.ts fold): folded flat onto an octahedron, ten bits each way, 0..1022 for -1..1.
fn unfold(word: u32) -> vec3f {
  let f = vec2f(f32(word & 1023u), f32((word >> 10u) & 1023u)) / 1022.0 * 2.0 - 1.0;
  var n = vec3f(f, 1.0 - abs(f.x) - abs(f.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}
// A face is six words: where its row starts in the piece; how long it is, which way it looks and its kind; and its
// four corners' smooth words (along its row and across it: 0 0, 1 0, 0 1, 1 1; 0: none, lit by its square normal).
${indirect
  ? `@vertex fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) inst: u32) -> Out {
  let entry = visibleFaces[inst];
  let fb = entry.x * 6u;
  let a = megaFaces[fb];
  let b = megaFaces[fb + 1u];
  let words = vec4u(megaFaces[fb + 2u], megaFaces[fb + 3u], megaFaces[fb + 4u], megaFaces[fb + 5u]);
  loadPieceU(entry.y, true);`
  : `@vertex fn vs(@builtin(vertex_index) v: u32, @location(0) a: u32, @location(1) b: u32, @location(2) words: vec4u) -> Out {`}
  let start = vec3f(f32(a & 1023u), f32((a >> 10u) & 1023u), f32((a >> 20u) & 1023u));
  let long = f32(b & 255u);
  let axis = (b >> 8u) & 3u;
  let side = f32((b >> 10u) & 1u);
  let signN = side * 2.0 - 1.0;
  var n = vec3f(0.0);
  if (axis == 1u) { n = vec3f(0.0, signN, 0.0); }
  else if (axis == 2u) { n = vec3f(0.0, 0.0, signN); }
  else { n = vec3f(signN, 0.0, 0.0); }
  let turned = mat3x3f(u.c0, u.c1, u.c2);
  let worldN = select(select(u.c0, u.c1, axis == 1u), u.c2, axis == 2u) * signN;
  // Early backface reject for rigid flat solid quads (#957): dot(worldN, baseWorld) is identical across all 4 corners
  // of a planar face, so back-facing quads skip crash sampling, projection, prevWorld and prevClip completely.
  if (SOLID_CULL && u.crashInfo.y < 0.5 && (u.smoothOn <= 1.5 || ((words.x | words.y | words.z | words.w) & 0x80000000u) == 0u)) {
    let planePt = start + select(vec3f(0.0), n, side > 0.5);
    let baseWorld = u.pos + turned * ((planePt - u.com) * u.cell) - u.eye;
    if (dot(worldN, baseWorld) >= 0.0) {
      var cullOut: Out;
      cullOut.pos = vec4f(2.0, 2.0, 2.0, 1.0);
      return cullOut;
    }
  }
  // Orient all six face directions consistently CCW outward so hardware backface culling drops back-facing quads.
  let flip = select(side > 0.5, side < 0.5, axis == 2u);
  let vi = select(v, v ^ 1u, flip);
  let cu = f32(vi & 1u);
  let cv = f32((vi >> 1u) & 1u);
  var p = start;
  if (axis == 1u) { p += vec3f(cu * long, side, cv); }
  else if (axis == 2u) { p += vec3f(cu * long, cv, side); }
  else { p += vec3f(side, cv, cu * long); }
  var out: Out;
  out.open = 1.0;
  // (Only on things finer than the world's cells: the core's bodies, a held block of the world, stay as they were.)
  let word = words[vi & 3u];
  // (smoothOn: 0 for a thing with no smooth words, under 0 for one whose smooth faces are turned off, else 1 or 2.)
  out.hasSmooth = select(0u, word >> 31u, u.smoothOn > 0.0 && u.cell < 1.0);
  out.inner = select(0u, 1u - (word >> 31u), u.smoothOn != 0.0 && u.cell < 1.0);
  var lit = n;
  var shaped = p;
  if (out.hasSmooth != 0u) {
    // Lit by its smooth normal, from 0.38 shut in to 1 in the open; and its corner moved along that normal onto the
    // surface its cells were cut from (fine.ts: steps of 3/64 of a cell, a cell and a half at most), so that a stair is a slope.
    lit = unfold(word);
    out.open = mix(0.38, 1.0, f32((word >> 26u) & 31u) / 31.0);
    if (u.smoothOn > 1.5) { shaped = p + lit * ((f32((word >> 20u) & 63u) - 32.0) * 0.046875); }
  }
  // Bent by its crash field (#584, #1147; at once back for an undamaged piece).
  let bent = pieceCrashBend(shaped, lit);
  let world = u.pos + turned * ((bent.pos - u.com) * u.cell) - u.eye;
  let d = dot(world, u.forward);
  let clip = vec4f(dot(world, u.right) / (u.tanHalf * u.aspect), dot(world, u.up) / u.tanHalf, NEAR, d);
  out.curClip = clip;
  out.pos = vec4f(clip.x - u.jitterX * clip.w, clip.y - u.jitterY * clip.w, clip.z, clip.w);
  let prevWorld = select(
    world + u.eye,
    u.prevPos + mat3x3f(u.prevC0, u.prevC1, u.prevC2) * ((bent.pos - u.com) * u.cell),
    u.hasPrevObj > 1.5,
  );
  out.prevClip = u.prevViewProj * vec4f(prevWorld, 1.0);
  out.at = p;
  out.tex = shaped + u.texOffChar.xyz;
  out.own = lit;
  out.n = n;
  out.seen = world;
  out.kind = b >> 16u;
  out.lit = turned * bent.norm;
  // A face lit by its square normal is lit by it bent.
  out.facing = select(out.lit, turned * n, out.hasSmooth != 0u);
  out.wear = vec2f(bent.scuff, bent.crease);
  ${indirect ? 'out.pieceIdx = entry.y;' : ''}
  return out;
}
// Whether a face is lit smooth: it has smooth words, and its smooth normal looks at the eye. On smooth exterior
// shells seen from outside, keep smooth shading active down to grazing angles so curved horizontal bevel treads never
// snap back to raw square axis normals. From inside the cabin, faces pointing away from the eye (outside of A-pillars
// and roof edge seen through the glass) stay square so they never mirror the sky (#255, #731).
fn smoothSeen(in: Out, rd: vec3f) -> bool {
  if (in.hasSmooth == 0u) { return false; }
  if (u.cell < 1.0 && !eyeInsidePiece() && in.inner == 0u) { return dot(in.lit, -rd) > -0.35; }
  return dot(in.lit, -rd) > 0.0;
}
// The normal a smooth face is lit by: on smooth exterior faces, gently bend grazing normals slightly toward the eye
// instead of snapping back to raw square in.facing (eliminating bright-sky sawtooth fangs along curved horizontal
// bumper, tailgate, and lamp creases, #262).
fn litBy(in: Out, rd: vec3f) -> vec3f {
  let nRaw = normalize(in.lit);
  let flipCab = eyeInsidePiece() && (in.inner != 0u || (in.kind & 15u) == 14u) && dot(nRaw, -rd) < 0.0;
  let n = select(nRaw, -nRaw, flipCab);
  if (u.cell < 1.0 && in.inner == 0u && !eyeInsidePiece()) {
    let nd = dot(n, -rd);
    return select(n, normalize(n - rd * (0.08 - nd)), nd < 0.08);
  }
  let w = select(smoothstep(0.0, 0.06, dot(n, -rd)), max(0.75, smoothstep(-0.22, 0.06, dot(n, -rd))), u.cell < 1.0 && ((in.inner != 0u) || ((in.kind & 15u) == 14u) || ((in.kind & 128u) != 0u)) && eyeInsidePiece());
  return normalize(mix(in.facing, n, w));
}
${PAINT}
// A vehicle's paint (#450: the library's paint role, marked polished by street.ts; kinds.rs POLISHED): a clear coat
// over the colour. It mirrors the sky as the hour colours it, a little face on and more at a glance (Schlick, from
// 0.04), the street where it looks down, and the sun in it is a sheen. Only this body's own faces are asked: nothing
// of the world, so it costs a few multiplies a pixel. Hubs, poles and brass are not paint, and stay as they were.
// In cells finer than the world's a curved panel is a stair of small faces, half of them seen nearly along: the
// glance counts for no more than at 57 degrees, as a pane's does, or a door would be bands of sky.
fn carPaint(col: vec3f, n: vec3f, rd: vec3f, direct: f32) -> vec3f {
  let glance = min(1.0 - clamp(dot(-rd, n), 0.0, 1.0), select(1.0, 0.45, u.cell < 1.0));
  var f = 0.04 + 0.96 * pow(glance, 5.0);
  var envGain = 1.0;
  var coatGain = 1.0;
  if (wbKnobs.fx1.y > 0.5) {
    f = clamp(f * wbKnobs.paint1.y, 0.0, 1.0);
    envGain = wbKnobs.lamps0.w;
    coatGain = wbKnobs.paint0.z;
  }
  let back = reflect(rd, n);
  let sky = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(clamp(back.y, 0.0, 1.0), g.skyZenith.a));
  let seen = select(sky, sky * 0.2, back.y < 0.0) * envGain;
  let sunScale = g.lightSun.rgb * mix(0.25, 1.25, g.day);
  let sheen = sunScale * (pow(max(dot(back, u.sun), 0.0), 60.0) * direct * 1.2);
  return col * (1.0 - f * clamp(coatGain, 0.0, 1.0)) + (seen * f + sheen) * coatGain;
}
// What a smooth panel of glass or clear coat mirrors (#38): the sky as the hour colours it, a bright band along the
// horizon (the line down a car's flank), and below it the street: warm with light thrown up from the road near the
// horizon, dark asphalt beneath. Only this body's own faces are asked, as above.
fn streetEnv(back: vec3f, open: f32, edge: f32) -> vec3f {
  let up = clamp(back.y, 0.0, 1.0);
  // Crisp high-contrast automotive sky-to-asphalt reflection environment with gentle sky-cloud luminance variation
  // so upward-facing sunlit hoods & roofs read unmistakably as glossy lacquered metal rather than flat matte clay.
  let cloudVar = 0.90 + 0.22 * sin(back.x * 3.4 + back.z * 2.3) * cos(back.z * 2.7 - back.x * 1.9) * smoothstep(0.06, 0.55, up);
  var sky = mix(g.skyHorizon.rgb * 1.22, g.skyZenith.rgb * 1.15, pow(up, g.skyZenith.a)) * mix(1.0, cloudVar, g.day);
  sky = mix(sky, vec3f(dot(sky, vec3f(0.2126, 0.7152, 0.0722))), 0.22);
  sky += g.skyHorizon.rgb * 0.48 * smoothstep(0.0, max(0.022, edge), back.y) * (1.0 - smoothstep(0.04, 0.22, back.y));
  let near = g.skyHorizon.rgb * vec3f(0.26, 0.23, 0.20);
  let road = g.skyHorizon.rgb * vec3f(0.028, 0.027, 0.029);
  let ground = mix(road, near, smoothstep(-0.16, 0.0, back.y)) * mix(0.62, 1.0, open);
  return mix(ground, sky, smoothstep(-edge, edge, back.y)) * (1.0 - min(tubeLights.header.w, 1.0) * 0.94);
}
// Crisp horizon transition so curved fenders and doors catch an unmistakable liquid clearcoat horizon reflection line.
fn street(back: vec3f, open: f32) -> vec3f { return streetEnv(back, open, 0.026); }
// A smooth car's paint: the clear coat mirrors as Schlick says, the colour under it has a metal's sheen, and the sun is
// a hard small spot in the coat. At a glance the coat mirrors no more than about a third (#255): the chase camera sees the
// roof nearly along it, where Schlick's whole mirror of a blue sky turned a red roof lilac; and what it mirrors there is
// the sky's light more than its blue, so the paint under it keeps its own colour, as a red car's roof does in a photograph (#731).
fn clearCoat(col: vec3f, albedo: vec3f, n: vec3f, rd: vec3f, direct: f32, open: f32, nSpread: f32) -> vec3f {
  let ndv = clamp(dot(-rd, n), 0.0, 1.0);
  var f = 0.04 + 0.35 * pow(1.0 - ndv, 5.0);
  var envGain = 1.0;
  var coatGain = 1.0;
  var coatExp = 190.0;
  if (wbKnobs.fx1.y > 0.5) {
    f = clamp(f * wbKnobs.paint1.y, 0.0, 1.0);
    envGain = wbKnobs.lamps0.w;
    coatGain = wbKnobs.paint0.z;
    if (wbKnobs.paint0.w >= 0.0) {
      coatExp = mix(360.0, 22.0, clamp(wbKnobs.paint0.w, 0.0, 1.0));
    }
  }
  let back = reflect(rd, n);
  let env = street(back, open) * envGain;
  let luma = vec3f(dot(env, vec3f(0.2126, 0.7152, 0.0722)));
  let mirrored = mix(env, luma, 0.8);
  let toSun = max(dot(back, u.sun), 0.0);
  let sunScale = g.lightSun.rgb * mix(0.25, 1.50, g.day);
  // Specular anti-aliasing on high-curvature edges (A-pillars, mirror rims, fender creases) so sharp clearcoat
  // sun glints stay glossy on broad panels without aliasing into harsh white stair-step sparkles.
  let specAA = 1.0 / (1.0 + nSpread * nSpread * 14.0);
  let sheen = sunScale * (pow(toSun, 26.0) * direct * 0.56 * mix(vec3f(1.0), albedo, 0.42) * (0.40 + 0.60 * specAA));
  let coat = sunScale * (pow(toSun, coatExp) * direct * 3.4 * specAA);
  return col * (1.0 - f * clamp(coatGain, 0.0, 1.0)) + (mirrored * f * mix(0.7, 1.0, open) + sheen + coat) * coatGain;
}
// The colour of a smooth car's paint: as made, with a flake in it a fine cell across, not the town's blotches of wear.
fn factoryPaint(kind: u32, fine: vec3f) -> vec3f {
  let ci = (kind >> 8u) & 255u;
  var base = looks.material[kind & 15u].colour;
  if (ci != 0u) { base = looks.palette[ci].rgb; }
  return base * (1.0 + (hash3i(vec3i(floor(fine)), 17u) - 0.5) * 0.04);
}
// What is behind a pane of the world's glass that the march looked through is seen through it, tinted in linear space.
fn behindPane(in: Out) -> vec3f {
  let pane = textureLoad(panes, vec2i(in.pos.xy), 0);
  return select(vec3f(1.0), pane.rgb, pane.a > 0.0 && length(in.seen) > pane.a);
}
struct LampFrame { along: f32, across: f32, faceFwd: f32, rightSide: bool }
fn vehicleLampFrame(in: Out) -> LampFrame {
  let ax = i32(round(u.lampAxis));
  var fwd = vec3f(1.0, 0.0, 0.0);
  if (ax == 2) { fwd = vec3f(-1.0, 0.0, 0.0); }
  else if (ax == 3) { fwd = vec3f(0.0, 0.0, 1.0); }
  else if (ax == 4) { fwd = vec3f(0.0, 0.0, -1.0); }
  let lat = vec3f(-fwd.z, 0.0, fwd.x);
  let mid = select(vec3f(u.midX, u.midY, u.midZ), u.detailSpan.xyz * 0.5, u.detailSpan.x > 0.5);
  let rel = (in.at + u.texOffChar.xyz - in.n * 0.5) - mid;
  let halfLen = max(abs(dot(mid, fwd)), 1.0);
  let halfWide = max(abs(dot(mid, lat)), 1.0);
  let latCoord = dot(rel, lat);
  return LampFrame(dot(rel, fwd) / halfLen, abs(latCoord) / halfWide, dot(in.n, fwd), latCoord >= 0.0);
}
fn cornerMaskOf(lf: LampFrame) -> f32 {
  if (lf.along > 0.35 && lf.faceFwd > -0.5) {
    return select(u.lampMask.x, u.lampMask.y, lf.rightSide);
  }
  if (lf.along < -0.35 && lf.faceFwd < 0.5) {
    let corner = select(u.lampMask.z, u.lampMask.w, lf.rightSide);
    return select(corner, max(u.lampMask.z, u.lampMask.w), lf.across <= 0.16);
  }
  return select(select(u.lampMask.z, u.lampMask.w, lf.rightSide), select(u.lampMask.x, u.lampMask.y, lf.rightSide), lf.along >= 0.0);
}
// Dynamic vehicle lamp emissive (#26): front headlights (warm white, low/high beam), rear tail/brake lamps (crimson,
// blazing >1.0 HDR into glow.ts when braking/handbraking), and crisp white reverse lamps when gear == -1.
fn vehicleLamp(in: Out, albedo: vec3f, lf: LampFrame, cornerMask: f32) -> vec3f {
  let along = lf.along;
  let across = lf.across;
  let faceFwd = lf.faceFwd;
  let head = max(u.lampHead, 0.0) * cornerMask;
  let brake = max(u.lampBrake, 0.0) * cornerMask;
  let rev = max(u.lampRev, 0.0) * cornerMask;
  // Negative u.lampRev drives 4-way amber hazard blinkers (works in broad daylight even when headlights are off).
  let hazard = max(-u.lampRev, 0.0) * cornerMask;
  // Autonomous sensor status cyan/mint LEDs stay crisply lit regardless of headlight mode.
  let cyan = albedo.b > albedo.r * 1.4 && albedo.g > albedo.r * 1.3;
  if (cyan) { return albedo * (1.45 + min(head, 1.0) * 0.6); }
  // Front lamps: rich golden-amber Ref-6 top brow + signal-orange hazard blinkers + crisp non-blown-out white DRLs/projectors.
  if (along > 0.35 && faceFwd > -0.5) {
    let amber = albedo.r > albedo.g * 1.38 && albedo.g > albedo.b * 2.0;
    if (amber) {
      let amp = max(min(head, 0.92), hazard * 4.5);
      if (amp <= 0.01) { return vec3f(0.0); }
      return vec3f(2.4, 0.72, 0.04) * amp;
    }
    return headLampGlow(head);
  }
  // Rear lamps: dedicated white reverse lenses, deep orange-amber hazard blinkers, inner reverse zone on red clusters when reversing, steady crimson tails, blazing crimson brakes.
  if (along < -0.35 && faceFwd < 0.5) {
    let whiteLens = albedo.g > albedo.r * 0.65 && albedo.b > albedo.r * 0.55;
    if (whiteLens) { return vec3f(0.95, 0.98, 1.0) * (rev * 7.6); }
    let amber = albedo.g > albedo.r * 0.25 && albedo.b < albedo.r * 0.25;
    if (amber) {
      let amp = max(min(head, 0.65), hazard * 4.8);
      if (amp <= 0.01) { return vec3f(0.0); }
      return vec3f(1.3, 0.10, 0.002) * amp;
    }
    // (Not the middle: a high brake lamp stays red.)
    if (rev > 0.05 && across > 0.25 && across < 0.62) { return vec3f(0.95, 0.98, 1.0) * (rev * 7.6); }
    return tailLampGlow(head, brake);
  }
  // Side-mirror amber hazard repeaters & side/roof marker lamps.
  if (hazard > 0.05 && albedo.r > albedo.g * 1.4 && albedo.g > albedo.b * 2.2) {
    return vec3f(1.3, 0.10, 0.002) * (hazard * 4.5);
  }
  if (head > 0.05) { return albedo * (1.8 * min(head, 1.0)); }
  return vec3f(0.0);
}
// A look's detail atlas (#257): the five parallel views a kept car was made from (its right and left sides, top, front
// and rear), each laid over the look's own box at four texels to one of its finest cells, so that a texel is where a
// cell is and nothing but the layer and the cell's size need be told. A face takes the view its smooth normal looks
// along (a square normal would change views at every step of a stair), blended where two views meet. A texel says how
// far it replaces the cells' own colour: wholly on a lamp, a grille, a badge, a handle, and on a pane where a cell that
// is not glass stands in the picture's glass; partly, darkening, on a seam in the paint; not at all on paint (the
// engine's own, which a repaint changes) and wheels. Kept premultiplied and as it is seen (sRGB), so that its edges
// blend without a dark fringe. Where its lamps and panes are is kept in the corner the views leave free, the whole
// layout again at a texel to a cell (sf/detail.mjs; red a lamp, green a pane, blue how far in the view first meets the
// look): a lamp shines where that says one is, as the picture draws it, a pane mirrors the street as the car's own
// glass does, and a view lies only on what it sees.
const DETAIL_LAYER = vec2f(1416.0, 1040.0);
const DETAIL_LAMPS = vec2f(1032.0, 656.0);
struct Detail { colour: vec4f, lamp: f32, pane: f32, band: f32 }
// One view at a place across it, and how far the view sees the face there (the fourth of what it gives back): a view
// is one picture of the whole car from one side, and lies only on what it shows, the first of the look it meets (kept
// in the blue of its map, in cells). Laid on by place alone it went through the car: the mirror's picture lay on the
// door behind the mirror too. (A face may lie a cell or two deeper than the view's first, its corners moved.)
fn detailView(at: vec2f, lo: vec2f, span: vec2f, layer: i32, dx: vec2f, dy: vec2f, deep: f32) -> array<vec4f, 2> {
  let q = lo + clamp(at, vec2f(0.5), span - 0.5);
  let lamps = DETAIL_LAMPS + (lo + clamp(at, vec2f(2.0), span - 2.0)) * 0.25;
  let what = textureSampleLevel(detailTex, detailSamp, lamps / DETAIL_LAYER, layer, 0.0);
  let seen = select(1.0 - smoothstep(3.5, 5.5, deep - what.b * 255.0), 1.0, u.detailSpan.w > 0.5);
  return array<vec4f, 2>(textureSampleGrad(detailTex, detailSamp, q / DETAIL_LAYER, layer, dx / DETAIL_LAYER, dy / DETAIL_LAYER), vec4f(what.r, what.g, 0.0, seen));
}
fn detailAt(tex: vec3f, own: vec3f, dx: vec3f, dy: vec3f) -> Detail {
  let code = u32(u.detail);
  let layer = i32(code >> 6u) - 1;
  let per = f32(code & 63u);
  let p = tex * per;
  let px = dx * per;
  let py = dy * per;
  let n = normalize(own);
  let w = vec4f(pow(abs(n.z), 6.0), pow(max(n.y, 0.0), 6.0), pow(max(n.x, 0.0), 6.0), pow(max(-n.x, 0.0), 6.0));
  let sum = w.x + w.y + w.z + w.w;
  if (sum < 0.0001) { return Detail(vec4f(0.0), 0.0, 0.0, 0.0); }
  // How deep the face lies in the look from each side, in its finest cells (four texels each).
  let fullSize = select(vec3f(u.midX, u.midY, u.midZ) * 2.0, u.detailSpan.xyz, u.detailSpan.x > 0.5);
  let far = fullSize * per;
  var got = vec4f(0.0);
  var what = vec2f(0.0);
  var all = 0.0;
  if (w.x > 0.02 * sum) { let v = detailView(p.xy, select(vec2f(0.0, 328.0), vec2f(0.0), n.z > 0.0), vec2f(1024.0, 320.0), layer, px.xy, py.xy, select(p.z, far.z - p.z, n.z > 0.0) * 0.25); let by = w.x * v[1].w; got += by * v[0]; what += by * v[1].xy; all += by; }
  if (w.y > 0.02 * sum) { let v = detailView(p.xz, vec2f(0.0, 656.0), vec2f(1024.0, 384.0), layer, px.xz, py.xz, (far.y - p.y) * 0.25); let by = w.y * v[1].w; got += by * v[0]; what += by * v[1].xy; all += by; }
  if (w.z > 0.02 * sum) { let v = detailView(p.zy, vec2f(1032.0, 0.0), vec2f(384.0, 320.0), layer, px.zy, py.zy, (far.x - p.x) * 0.25); let by = w.z * v[1].w; got += by * v[0]; what += by * v[1].xy; all += by; }
  if (w.w > 0.02 * sum) { let v = detailView(p.zy, vec2f(1032.0, 328.0), vec2f(384.0, 320.0), layer, px.zy, py.zy, p.x * 0.25); let by = w.w * v[1].w; got += by * v[0]; what += by * v[1].xy; all += by; }
  // (No view sees it: it is drawn as its cells are.)
  if (all < 0.02 * sum) { return Detail(vec4f(0.0), 0.0, 0.0, 0.0); }
  got /= all;
  what /= all;
  if (got.a < 0.004) { return Detail(vec4f(0.0), 0.0, 0.0, 0.0); }
  // Out of premultiplied sRGB into the light the picture is worked in. A pane's black band is told from the rest of
  // the pane by its green (sf/detail.mjs PANE and CLEAR: 10 and 50 of 255).
  let seen = got.rgb / got.a;
  return Detail(vec4f(pow(seen, vec3f(2.2)), got.a), what.x, what.y, clamp((0.196 - seen.g) / 0.157, 0.0, 1.0));
}
// How far a face of the car's own glass lies in the black band the picture has round its pane (0: clear glass). The
// band is drawn on the cells that are not glass too (fs), so that it is one band, its outer edge the picture's pane's
// and its inner edge the picture's too, over the stair where glass and what is not glass meet.
fn paneBand(in: Out, dx: vec3f, dy: vec3f) -> f32 {
  if (u.detail < 64.0 || in.hasSmooth == 0u) { return 0.0; }
  let dt = detailAt(in.tex, in.own, dx, dy);
  return dt.band * smoothstep(0.5, 0.9, dt.pane) * dt.colour.a;
}
struct ProcBadge { hit: f32, albedo: vec3f, rough: f32 }
fn evalRichterRoundel(tex: vec3f, own: vec3f, dx: vec3f, dy: vec3f) -> ProcBadge {
  let code = u32(u.detail);
  let layer = i32(code >> 6u) - 1;
  let per = f32(code & 63u);
  let p = tex * per;
  let n = normalize(own);
  let isFront = n.x > 0.12;
  let isRear = n.x < -0.20;
  if (!isFront && !isRear) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  let slotX = select(1036, 1032, isFront);
  let m0 = textureLoad(detailTex, vec2i(slotX, 1038), layer, 0) * 255.0;
  if (m0.r < 0.5) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  let rad = max(m0.g * select(0.132, 0.162, isFront), 2.0);
  let m1 = textureLoad(detailTex, vec2i(slotX + 1, 1038), layer, 0) * 255.0;
  let m2 = textureLoad(detailTex, vec2i(slotX + 2, 1038), layer, 0) * 255.0;
  let m3 = textureLoad(detailTex, vec2i(slotX + 3, 1038), layer, 0) * 255.0;
  let bN2 = normalize(vec2f(m0.b / 255.0 * 2.0 - 1.0, m1.r / 255.0 * 2.0 - 1.0));
  let bN = vec3f(bN2.x, bN2.y, 0.0);
  if (dot(n, bN) < 0.22) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  let center = vec3f(round(m1.g) * 256.0 + round(m1.b), round(m2.r) * 256.0 + round(m2.g), round(m2.b) * 256.0 + round(m3.r));
  let d = p - center;
  if (abs(dot(d, bN)) > rad * 1.45) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  // Tangent plane basis: viewer looking at front sees -z on right, rear sees +z on right; v runs upward along hood/tailgate!
  let uAxis = vec3f(0.0, 0.0, select(1.0, -1.0, isFront));
  let vAxis = select(vec3f(bN2.y, -bN2.x, 0.0), vec3f(-bN2.y, bN2.x, 0.0), isFront);
  let cp = vec2f(dot(d, uAxis), dot(d, vAxis)) / rad;
  let cr = length(cp);
  let dpx = max(length(dx * per), length(dy * per)) / rad;
  let aa = clamp(dpx * 1.25, 0.010, 0.12);
  let outerMask = 1.0 - smoothstep(0.985 - aa, 0.985 + aa, cr);
  if (outerMask <= 0.001) { return ProcBadge(0.0, vec3f(0.0), 0.25); }
  // Ref-1 Richter CNC metallic roundel: tight dark anodized outer groove, razor-sharp double concentric brushed-silver
  // rings, dark gunmetal satin field, luminous anodized cobalt crescent, and radial-brushed metallic crimson cone!
  let ang = atan2(cp.y, cp.x);
  let sheen = 0.5 + 0.5 * clamp((cp.x * 0.72 + cp.y * 0.92), -1.0, 1.0);
  let radialAniso = 0.62 + 0.38 * pow(abs(sin(ang * 2.0 + 0.62)), 1.6);
  let brush = 0.94 + 0.06 * sin(cr * 68.0);
  var col = mix(vec3f(0.024, 0.030, 0.040), vec3f(0.088, 0.102, 0.128), sheen * radialAniso) * brush;
  let outerArc = 1.0 - smoothstep(0.73 - aa, 0.73 + aa, cr);
  let innerCut = smoothstep(0.60 - aa, 0.60 + aa, length(cp - vec2f(-0.155, 0.0)));
  let rightSide = smoothstep(-0.34, -0.08, cp.x);
  let crescent = outerArc * innerCut * rightSide;
  let blueCol = mix(vec3f(0.06, 0.28, 0.86), vec3f(0.28, 0.64, 1.00), sheen * 0.62 + radialAniso * 0.38);
  col = mix(col, blueCol, crescent);
  let redRim = 1.0 - smoothstep(0.365 - aa, 0.365 + aa, cr);
  let redCore = 1.0 - smoothstep(0.32 - aa, 0.32 + aa, cr);
  let coneHighlight = pow(abs(sin(ang * 2.0 + 0.58)), 2.2);
  let redSheen = (0.36 + 0.64 * coneHighlight) * (0.68 + 0.32 * sheen);
  let redCol = mix(vec3f(0.36, 0.018, 0.016), vec3f(1.00, 0.11, 0.075), redSheen);
  col = mix(col, vec3f(0.008, 0.009, 0.012), redRim);
  col = mix(col, redCol, redCore);
  let ringOut = (1.0 - smoothstep(0.945 - aa, 0.945 + aa, cr)) * smoothstep(0.865 - aa, 0.865 + aa, cr);
  let ringIn = (1.0 - smoothstep(0.82 - aa, 0.82 + aa, cr)) * smoothstep(0.755 - aa, 0.755 + aa, cr);
  let chromeCol = mix(vec3f(0.58, 0.62, 0.68), vec3f(1.00, 1.00, 1.00), sheen * 0.60 + radialAniso * 0.40);
  let rings = max(ringOut, ringIn * 0.96);
  col = mix(col, chromeCol, rings);
  let darkEdge = smoothstep(0.938 - aa, 0.972 + aa, cr);
  col = mix(col, vec3f(0.012, 0.014, 0.018), darkEdge * 0.92);
  return ProcBadge(outerMask, col, mix(0.13, 0.06, rings));
}
fn evalFrontProjectorGlow(tex: vec3f, own: vec3f) -> f32 {
  let code = u32(u.detail);
  let layer = i32(code >> 6u) - 1;
  let per = f32(code & 63u);
  let n = normalize(own);
  if (n.x < 0.25) { return 0.0; }
  let m0 = textureLoad(detailTex, vec2i(1040, 1038), layer, 0) * 255.0;
  if (m0.r < 0.5) { return 0.0; }
  let m1 = textureLoad(detailTex, vec2i(1041, 1038), layer, 0) * 255.0;
  let m2 = textureLoad(detailTex, vec2i(1042, 1038), layer, 0) * 255.0;
  let p = tex * per;
  let halfW = m0.g;
  let rx = max(m0.b * 0.25, 1.5);
  let ry = max(m1.r * 0.25, 1.5);
  let du = abs(p.z - halfW);
  let d1 = length(vec2f((du - m1.g) / rx, (p.y - m1.b) / ry));
  let d2 = length(vec2f((du - m2.r) / rx, (p.y - m2.g) / ry));
  let d = min(d1, d2);
  let core = 1.0 - smoothstep(0.32, 0.95, d);
  let halo = 1.0 - smoothstep(0.75, 1.48, d);
  return core * 0.85 + halo * 0.30;
}
fn materialFalseColour(stuff: u32) -> vec3f {
  switch (stuff) {
    case 1u: { return vec3f(0.28, 0.70, 0.24); }
    case 2u: { return vec3f(0.62, 0.44, 0.26); }
    case 3u: { return vec3f(0.54, 0.54, 0.58); }
    case 6u: { return vec3f(0.72, 0.50, 0.24); }
    case 7u: { return vec3f(0.76, 0.74, 0.70); }
    case 9u: { return vec3f(0.22, 0.68, 0.96); }
    case 11u: { return vec3f(0.06, 0.90, 0.80); }
    case 12u: { return vec3f(0.92, 0.20, 0.22); }
    case 14u: { return vec3f(0.62, 0.16, 0.74); }
    case 15u: { return vec3f(1.00, 0.84, 0.08); }
    default: { return vec3f(0.94, 0.52, 0.16); }
  }
}
fn atlasViewColour(own: vec3f) -> vec3f {
  let n = normalize(own);
  let wx = abs(n.x);
  let wy = max(n.y, 0.0);
  let wz = abs(n.z);
  if (wx >= wy && wx >= wz) {
    return select(vec3f(0.98, 0.54, 0.10), vec3f(0.95, 0.20, 0.16), n.x >= 0.0);
  }
  if (wy >= wz) {
    return vec3f(0.98, 0.86, 0.12);
  }
  return select(vec3f(0.18, 0.48, 0.98), vec3f(0.16, 0.86, 0.34), n.z >= 0.0);
}
fn pieceVel(in: Out) -> vec2f {
  if (u.hasPrevCam < 0.5) { return vec2f(0.0); }
  if (u.hasPrevObj < 0.5 || (u.ghost & 1) != 0 || in.curClip.w <= 1e-4 || in.prevClip.w <= 1e-4) {
    return vec2f(2.0, 2.0);
  }
  let curNdc = in.curClip.xy / in.curClip.w;
  let prevNdc = in.prevClip.xy / in.prevClip.w;
  let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return prevUV - curUV;
}
struct PieceVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
fn evalSolid(in: Out) -> vec4f {
  let texDx = dpdx(in.tex);
  let texDy = dpdy(in.tex);
  let stuff = in.kind & 15u;
  let m = looks.material[stuff];
  // The cell as it was in the world when the body came loose, and the face as it then looked.
  // Paint goes by the world's cells: a finer thing's boards and bricks are the size the town's are.
  let inside = (in.at - in.n * 0.5) * u.cell;
  let rd = normalize(in.seen);
  let polished = (in.kind & 128u) != 0u;
  let soft = smoothSeen(in, rd);
  var albedo: vec3f;
  if (polished && soft) { albedo = factoryPaint(in.kind, in.at - in.n * 0.5); }
  else { albedo = paint(in.kind, vec3i(floor(inside)) + u.cells, in.n, 1.0, fract(inside), 1.0 / (max(length(in.seen), 1.0) * u.tanHalf * 0.0022)); }
  // Paint is on a car's outside. A face of a painted cell (or any upper-greenhouse pillar/trim cell above the engine
  // bay) with no smooth words looks into the cabin: the inside of its skin, which is its dark matte lining (#262).
  // On cleaved/cropped chunks (detailSpan.x > 0.5), outward-facing exterior hood/fender faces whose smooth corner word
  // was stripped by filterCarvedSurface keep their body paint, while sheared cut cross-section edges read as raw bare
  // galvanized sheet steel instead of harsh 1-voxel black outline borders!
  let fullX = in.at.x + u.texOffChar.x;
  let cleavedExteriorPaint = u.detailSpan.x > 0.5 && polished && (
    in.n.y > 0.5 ||
    (fullX > u.detailSpan.x * 0.58 && abs(in.n.z) > 0.5) ||
    (fullX > u.detailSpan.x * 0.86 && in.n.x > 0.5)
  );
  let inGreenhouse = u.detail >= 64.0 && in.at.y > u.midY * 1.05 && (u.detailSpan.x < 0.5 || fullX < u.detailSpan.x * 0.72);
  let cleavedCutSteel = u.detailSpan.x > 0.5 && in.inner != 0u && polished && !cleavedExteriorPaint && !inGreenhouse && fullX > u.detailSpan.x * 0.44;
  let lining = in.inner != 0u && !cleavedExteriorPaint && !cleavedCutSteel && (polished || (inGreenhouse && stuff != 15u));
  if (lining) { albedo = vec3f(0.010, 0.011, 0.013); }
  else if (cleavedCutSteel) { albedo = vec3f(0.30, 0.32, 0.35); }
  // Its detail over its cells' own colour, and how far the picture has a lamp here.
  // Far coarse pieces draw their glass faces opaque inside the solid pass (#957), shaded via the glazed path below.
  var lens = 0.0;
  var glazed = select(0.0, 1.0, stuff == 11u);
  var detailCover = 0.0;
  var procBadgeHit = 0.0;
  var procBadgeRough = 0.20;
  let pictured = u.detail >= 64.0 && in.hasSmooth != 0u && !lining && stuff != 14u;
  if (pictured) {
    let dt = detailAt(in.tex, in.own, texDx, texDy);
    albedo = mix(albedo, dt.colour.rgb, dt.colour.a);
    detailCover = dt.colour.a;
    lens = smoothstep(0.25, 0.6, dt.lamp) * dt.colour.a;
    glazed = smoothstep(0.25, 0.6, dt.pane) * dt.colour.a;
    let pb = evalRichterRoundel(in.tex, in.own, texDx, texDy);
    if (pb.hit > 0.001) {
      albedo = mix(albedo, pb.albedo, pb.hit);
      detailCover = max(detailCover, pb.hit);
      procBadgeHit = pb.hit;
      procBadgeRough = pb.rough;
    }
  }
  let lamp = stuff == 15u || lens > 0.5;
  let n = select(in.facing, litBy(in, rd), soft);
  let nSpread = max(length(dpdx(n)), length(dpdy(n)));
  var rough = m.rough;
  // Non-paint detail-atlas trim (black rubber A-pillar seals, frit borders, matte grilles, mirror stalks, lamp rims)
  // over a glossy steel paint cell is matte trim, not low-roughness metal: raising roughness prevents grazing
  // Fresnel white halos and GGX spikes from crusting black trim edges.
  // Bright neutral detail (chrome strips, grille surrounds, badges) is satin metal, not matte; and a lamp's lens is
  // clear polycarbonate, glossy (#262: made matte here, the headlamps were chalky plastic).
  let detailLum = dot(albedo, vec3f(0.3, 0.6, 0.1));
  let chrome = smoothstep(0.22, 0.45, detailLum) * (1.0 - smoothstep(0.12, 0.3, (max(albedo.r, max(albedo.g, albedo.b)) - min(albedo.r, min(albedo.g, albedo.b))) / max(max(albedo.r, max(albedo.g, albedo.b)), 0.001)));
  if (pictured && polished) {
    rough = mix(rough, mix(0.78, 0.42, chrome), detailCover * (1.0 - glazed) * (1.0 - lens));
    rough = mix(rough, 0.18, lens);
    rough = mix(rough, procBadgeRough, procBadgeHit);
  }
  // Geometric specular anti-aliasing: broaden microfacet roughness across high-curvature smooth edges so GGX
  // specular stays silky on curved A-pillars, mirror housings, lens borders, and fender ridges instead of sparkling white.
  if (soft) { rough = min(1.0, sqrt(rough * rough + min(nSpread * nSpread * 1.4, 0.36))); }
  // From the driver's seat looking at grazing angles across the car's own hood, tame extreme Fresnel sky glare
  // so dark hoods read as calm painted metal rather than a blinding silver foil strip along the windshield base,
  // and keep cabin lining strictly matte.
  let fromSeat = u.cell < 1.0 && eyeInsidePiece();
  // Interior-facing backsides of a car's outer shell (A/B/C-pillar inner walls, roof headliner, cowl back) seen
  // either from the driver's seat or through the windshields are dark matte cabin trim, never exterior car paint (#262).
  // Strictly exclude protruding exterior wing mirrors (abs(z - midZ) >= midZ * 0.78) and exterior roof rails (y >= midY * 1.78)
  // so downward/inward faces on mirror undersides and roof rails never turn into black checkerboard patches!
  let onWingMirror = abs(in.at.z - u.midZ) > u.midZ * 0.78 && in.at.y < u.midY * 1.38 && in.at.x > u.midX * 1.00 && in.at.x < u.midX * 1.36;
  let insideCabinBounds = !onWingMirror && abs(in.at.z - u.midZ) < u.midZ * 0.88 && in.at.y < u.midY * 1.84;
  let fromCenter = normalize(in.at - vec3f(u.midX, u.midY, u.midZ) + vec3f(1e-4));
  // Outside the car (!fromSeat), never overwrite smooth exterior B/C-pillar, mirror-stalk, or door-handle faces
  // (in.inner == 0u) with pitch-black cabin headliner — only genuinely inward interior back-faces qualify!
  let smoothInward = in.hasSmooth != 0u && dot(normalize(in.own), fromCenter) < select(-0.38, 0.14, fromSeat);
  let greenhouseBack = in.at.y > u.midY * 1.08 && in.at.x > u.midX * 0.24 && in.at.x < u.midX * 1.50 && dot(in.n, fromCenter) < select(-0.42, -0.12, fromSeat);
  let inGreenhouseInner = in.inner != 0u && in.at.y > u.midY * 1.08 && in.at.x < u.midX * 1.50;
  let inCabinShell = !cleavedCutSteel && u.detail >= 64.0 && insideCabinBounds && in.at.y > u.midY * 0.88 && in.at.x > u.midX * 0.22 && in.at.x < u.midX * 1.54 && (
    (fromSeat && in.n.y < -0.5) ||
    (fromSeat && abs(in.n.z) > 0.5 && in.n.z * (in.at.z - u.midZ) < 0.0) ||
    smoothInward ||
    greenhouseBack ||
    inGreenhouseInner ||
    (fromSeat && (in.inner != 0u || in.hasSmooth == 0u || in.n.x < -0.5))
  );
  if (inCabinShell || lining) {
    albedo = vec3f(0.020, 0.022, 0.026);
    rough = 0.92;
    glazed = 0.0;
    lens = 0.0;
  } else if (cleavedCutSteel) {
    rough = 0.36;
  } else if (fromSeat && stuff == 14u) { rough = max(rough, 0.88); }
  else if (fromSeat && polished && !lining) { rough = max(rough, 0.56); }
  // On smooth car paint, lift shallow stair-step openness (0.78..1.0 along gentle hood/roof slopes) toward 1.0 so
  // individual 2.5 cm treads do not cast dark horizontal AO stripes, while keeping deep wheel wells & grilles shaded.
  var open = select(in.open, mix(0.38, 1.0, smoothstep(0.0, 0.78, (in.open - 0.38) / 0.62)), soft && polished && !inCabinShell && !lining);
  if (wbKnobs.fx1.y > 0.5) {
    open = clamp(mix(1.0, open, wbKnobs.paint1.w), 0.0, 1.0);
    rough = clamp(rough * wbKnobs.paint0.x + wbKnobs.paint0.y, 0.02, 1.0);
  }
  var coat = select(1.0, 0.0, inCabinShell || lining || cleavedCutSteel);
  // Subtle analytical 1-pixel anti-aliased stamped automotive panel shutlines (hood-to-fender + door seams) so exterior
  // body panels read as real stamped coachwork instead of a monolithic clay shell.
  let shutFullS = select(vec3f(u.midX, u.midY, u.midZ) * 2.0, u.detailSpan.xyz, u.detailSpan.x > 0.5);
  let sx = (in.at.x + u.texOffChar.x) / max(shutFullS.x, 1.0);
  let sy = (in.at.y + u.texOffChar.y) / max(shutFullS.y, 1.0);
  let sz = abs((in.at.z + u.texOffChar.z) - shutFullS.z * 0.5) / max(shutFullS.z * 0.5, 1.0);
  let fwX = max(fwidth(sx), 0.0014);
  let fwZ = max(fwidth(sz), 0.0022);
  if (u.detail >= 64.0 && polished && soft && !inCabinShell && !lining && !cleavedCutSteel && !fromSeat && detailCover < 0.18 && in.wear.x < 0.05) {
    let hoodBand = smoothstep(0.67, 0.70, sx) * (1.0 - smoothstep(0.93, 0.96, sx)) * smoothstep(0.45, 0.52, sy) * smoothstep(0.35, 0.65, in.own.y);
    let hoodSeam = (1.0 - smoothstep(0.0024, 0.0024 + fwZ * 1.15, abs(sz - 0.77))) * hoodBand;
    let sideFace = smoothstep(0.58, 0.82, abs(in.own.z));
    let doorY = smoothstep(0.15, 0.19, sy) * (1.0 - smoothstep(0.56, 0.60, sy));
    let frontDoorLine = (1.0 - smoothstep(0.0015, 0.0015 + fwX * 1.15, abs(sx - 0.655))) * doorY * sideFace;
    let midDoorLine = (1.0 - smoothstep(0.0015, 0.0015 + fwX * 1.15, abs(sx - 0.425))) * doorY * sideFace;
    let rearDoorX = 0.245 + 0.035 * smoothstep(0.24, 0.52, sy);
    let rearDoorLine = (1.0 - smoothstep(0.0015, 0.0015 + fwX * 1.15, abs(sx - rearDoorX))) * smoothstep(0.24, 0.28, sy) * (1.0 - smoothstep(0.56, 0.60, sy)) * sideFace;
    let shutline = max(max(hoodSeam, frontDoorLine), max(midDoorLine, rearDoorLine)) * (1.0 - smoothstep(24.0, 58.0, length(in.seen)));
    if (shutline > 0.005) {
      let shutGain = select(1.0, wbKnobs.paint1.z, wbKnobs.fx1.y > 0.5);
      let sEff = clamp(shutline * shutGain, 0.0, 1.0);
      albedo = mix(albedo, albedo * 0.14 + vec3f(0.004, 0.004, 0.005), clamp(sEff * 0.82, 0.0, 1.0));
      rough = mix(rough, 0.82, clamp(sEff * 0.75, 0.0, 1.0));
      coat *= 1.0 - clamp(sEff * 0.85, 0.0, 1.0);
    }
  }
  var brokenLamp = 0.0;
  let hasLampAxis = u.lampAxis != 0.0;
  var lf = LampFrame(0.0, 0.0, 0.0, false);
  var cornerMask = 1.0;
  if (hasLampAxis) {
    lf = vehicleLampFrame(in);
    cornerMask = cornerMaskOf(lf);
  }
  let lampPowered = select(1.0, cornerMask, hasLampAxis);
  if (lamp) {
    if (in.hasSmooth != 0u && in.wear.x > 0.001) {
      brokenLamp = deformLamp(in.wear.x);
    }
    // Only shatter the housing when the vehicle itself suffered impact damage (not on a cleanly cleaved unpowered nose clip!).
    if (hasLampAxis && (u.detailSpan.x < 0.5 || in.wear.x > 0.04)) {
      brokenLamp = max(brokenLamp, smoothstep(0.15, 0.02, cornerMask));
    }
    if (brokenLamp > 0.001) {
      // Clean recessed shattered automotive headlight housing: deep black optical cavity + bold angled glass/chrome shards.
      let crackA = abs(fract(in.tex.z * 0.30 + in.tex.y * 0.44) - 0.5);
      let crackB = abs(fract(in.tex.z * 0.42 - in.tex.y * 0.28 + 0.35) - 0.5);
      let shardEdge = 1.0 - smoothstep(0.008, 0.024, min(crackA, crackB));
      let cavityBand = smoothstep(0.28, 0.78, deformNoise(in.tex * 0.32));
      let chromeShard = smoothstep(0.68, 0.84, deformNoise(in.tex * 0.26 + vec3f(1.4, 2.8, 0.6))) * smoothstep(0.35, 0.65, cavityBand);
      let deadCavity = mix(vec3f(0.004, 0.005, 0.008), vec3f(0.018, 0.021, 0.028), cavityBand);
      let brokenRefl = mix(deadCavity, vec3f(0.56, 0.60, 0.68), chromeShard * 0.82);
      let shardCol = mix(brokenRefl, vec3f(0.78, 0.84, 0.92), shardEdge * 0.62);
      albedo = mix(albedo, shardCol, brokenLamp);
      rough = mix(rough, mix(0.55, 0.10, max(shardEdge, chromeShard)), brokenLamp);
    }
  } else if (in.hasSmooth != 0u && in.wear.x > 0.001 && polished) {
      let detail = 1.0 - smoothstep(40.0, 95.0, length(in.seen));
      let worn = deformPaintSeen(albedo, in.wear.x, in.wear.y, in.tex * 0.12, detail);
      albedo = worn.albedo;
      rough = min(1.0, rough + worn.roughBoost);
      coat = worn.clearcoatKeep;
  }
  let ch = clamp(u.texOffChar.w * select(1.0, wbKnobs.fx1.x, wbKnobs.fx1.y > 0.5), 0.0, 1.0);
  if (ch > 0.001) {
    // Variegated oxidized charcoal-steel burnt wreck surface matched with hero-mesh.ts:
    // legible dark charcoal-steel, subtle heat-blued temper sheen, and matte pale calcined ash on upward faces.
    let macroN = deformNoise(in.tex * 0.08);
    let midN = deformNoise(in.tex * 0.24 + vec3f(4.3, 1.7, 6.2));
    let fineN = deformNoise(in.tex * 0.65 + vec3f(11.1, 7.4, 3.9));
    let tone = macroN * 0.50 + midN * 0.35 + fineN * 0.15;
    let bluePatch = smoothstep(0.48, 0.78, midN);
    let ashPatch = smoothstep(0.58, 0.82, macroN * 0.65 + midN * 0.35) * smoothstep(0.15, 0.65, max(n.y, 0.0));
    var scorchCol = mix(vec3f(0.064, 0.066, 0.072), vec3f(0.132, 0.136, 0.144), tone);
    scorchCol = mix(scorchCol, vec3f(0.082, 0.094, 0.122), bluePatch * 0.36);
    scorchCol = mix(scorchCol, vec3f(0.158, 0.154, 0.150), ashPatch * 0.54);
    let charEff = max(ch, select(0.0, 0.88, ch > 0.5));
    albedo = mix(albedo, scorchCol, charEff);
    rough = mix(rough, mix(mix(0.48, 0.68, 1.0 - midN), 0.86, ashPatch), charEff);
    coat *= (1.0 - charEff);
    glazed *= clamp(1.0 - charEff * 3.0, 0.0, 1.0);
    brokenLamp = max(brokenLamp, charEff);
  }
  let dbg = (u32(u.ghost) >> 1u) & 7u;
  if (dbg != 0u) {
    let dbgShade = 0.55 + 0.45 * max(dot(n, u.sun), 0.0);
    if (dbg == 1u) {
      var roleCol = vec3f(0.95, 0.50, 0.14);
      if (lining || stuff == 14u) { roleCol = vec3f(0.62, 0.14, 0.72); }
      else if (stuff == 11u || glazed > 0.25) { roleCol = vec3f(0.05, 0.92, 0.78); }
      else if (stuff == 15u || lens > 0.25) { roleCol = vec3f(1.00, 0.84, 0.06); }
      else if (detailCover > 0.25 && lens <= 0.25 && glazed <= 0.25) { roleCol = vec3f(0.12, 0.45, 0.98); }
      else if (polished) { roleCol = vec3f(0.92, 0.14, 0.18); }
      else if (stuff == 9u) { roleCol = vec3f(0.24, 0.72, 0.96); }
      else if (stuff == 12u) { roleCol = vec3f(0.22, 0.88, 0.30); }
      return vec4f(roleCol * dbgShade, 1.0);
    }
    if (dbg == 2u) {
      let mc = materialFalseColour(stuff) * select(0.75, 1.15, polished);
      return vec4f(mc * dbgShade, 1.0);
    }
    if (dbg == 3u) {
      let baseCol = select(vec3f(0.22, 0.24, 0.28), atlasViewColour(in.own), pictured) * select(0.25, 0.25 + 0.75 * detailCover, pictured);
      return vec4f(baseCol * dbgShade, 1.0);
    }
    if (dbg == 4u) {
      return vec4f(n * 0.5 + 0.5, 1.0);
    }
    var defCol = vec3f(0.08, 0.09, 0.12) * dbgShade;
    defCol = mix(defCol, vec3f(0.95, 0.18, 0.10), clamp(in.wear.x * 1.4, 0.0, 1.0));
    defCol = mix(defCol, vec3f(1.00, 0.86, 0.10), clamp((in.wear.x - 0.55) * 2.2, 0.0, 1.0));
    defCol = mix(defCol, vec3f(0.05, 0.90, 0.96), clamp(in.wear.y * 1.3, 0.0, 1.0));
    defCol = mix(defCol, vec3f(0.88, 0.14, 0.86), clamp(u.texOffChar.w, 0.0, 1.0) * 0.75);
    return vec4f(defCol, 1.0);
  }
  let worldP = in.seen + u.eye;
  var direct = max(dot(n, u.sun), 0.0);
  if (direct > 0.0) {
    // In the world's shadow where the sun's maps say so; where they cannot say, in the sun. (Read by the square normal:
    // the maps are offset along it, and a smooth one along a stair would read them inside the step.)
    let sunny = sunlit(worldP, in.facing, 0u);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  let dynLamp = lamp && hasLampAxis;
  let envDim = min(tubeLights.header.w, 1.0);
  let zebraMode = smoothstep(1.2, 1.8, tubeLights.header.w);
  let studioEnvKeep = 1.0 - envDim * 0.90;
  let inSeatCabin = fromSeat && u.detail < 64.0 && u.cell < 0.2;
  let seatInteriorDim = select(1.0, 0.52, inSeatCabin);
  let sunGain = select(1.0, wbKnobs.lighting0.y, wbKnobs.fx1.y > 0.5);
  let ambGain = select(1.0, wbKnobs.lighting0.z, wbKnobs.fx1.y > 0.5);
  direct *= studioEnvKeep * select(1.0, 0.16, inCabinShell || lining) * seatInteriorDim * sunGain;
  let shadeOpen = select(open, open * ambGain, wbKnobs.fx1.y > 0.5);
  var col = shade(albedo, n, rd, u.sun, direct, shadeOpen, select(rough, 0.18, dynLamp), select(m.glow * (1.0 - brokenLamp), 0.0, dynLamp)) * studioEnvKeep;
  ${probe ? 'var pDiffuse = col; var pClearcoat = vec3f(0.0); var pCoatFactor = 0.0; var pEnv = vec3f(0.0);' : ''}
  // Soft diffused sky light through the front windscreen + subtle leather/alcantara wrap inside the driver cabin
  // (covering both the fine cabin interior piece AND the dark A-pillar/header shell lining seen from the seat!).
  if (inSeatCabin || (fromSeat && (inCabinShell || lining))) {
    let skyDay = mix(0.22, 1.0, g.day) * studioEnvKeep;
    let windWrap = max(dot(n, normalize(vec3f(0.35, 0.85, -0.15))) * 0.5 + 0.5, 0.0);
    let rimView = pow(1.0 - clamp(dot(n, -rd), 0.0, 1.0), 2.4);
    if (inSeatCabin) {
      let leatherSheen = vec3f(0.11, 0.12, 0.14) * (0.35 + 0.65 * windWrap) * rimView * skyDay;
      col += albedo * vec3f(0.46, 0.50, 0.56) * (0.38 + 0.62 * windWrap) * skyDay + leatherSheen;
    } else {
      // Lift dark A-pillar & windshield header lining from crushed #000 to soft matte anthracite headliner fabric.
      let linerBase = max(albedo, vec3f(0.045, 0.048, 0.054));
      col += linerBase * vec3f(0.42, 0.46, 0.52) * (0.45 + 0.55 * windWrap) * skyDay;
    }
  }
  // A lamp the picture draws shines as the picture has it: a tail lamp where it is red, brightest where it is.
  // Preserve distinct Ref-6 amber brow + twin projector/DRL hotspots at night and crisp crimson BMW L-blade tails.
  if (dynLamp) {
    var shine = vehicleLamp(in, albedo, lf, cornerMask) * (1.0 - brokenLamp);
    if (pictured) {
      let lampVis = max(lens, select(0.0, 0.85, stuff == 15u));
      let headLampVis = smoothstep(0.32, 0.82, lampVis);
      let lum = dot(albedo, vec3f(0.3, 0.6, 0.1));
      let isAmberBrow = albedo.r > albedo.g * 1.38 && albedo.g > albedo.b * 2.0;
      let headMod = headLampVis * select(mix(0.08, 1.0, smoothstep(0.04, 0.28, lum)), 1.0, isAmberBrow);
      let redPipe = smoothstep(0.56, 0.90, albedo.r);
      let isRedRear = shine.g < shine.r * 0.2;
      let redScale = mix(0.032, select(0.20, 0.34, shine.r > 5.0), redPipe);
      let rearMod = lampVis * smoothstep(0.02, 0.18, lum) * select(1.0, redScale, isRedRear);
      shine *= select(rearMod, headMod, lf.along >= 0.0);
      // Ignite BOTH dual circular optical projector lenses inside Ref-6 headlights cleanly without blooming away the U-DRLs & amber brow!
      if (lf.along > 0.35 && u.lampHead > 0.05) {
        let proj = evalFrontProjectorGlow(in.tex, in.own) * headLampVis * lampPowered * (1.0 - brokenLamp);
        if (proj > 0.001) {
          shine = max(shine, vec3f(0.94, 0.97, 1.08) * (proj * (3.3 + 2.0 * min(u.lampHead, 1.6))));
        }
      }
    }
    if (wbKnobs.fx1.y > 0.5) { shine *= wbKnobs.lamps0.x; }
    col += shine;
  }
  // Non-paint detail-atlas features (matte rubber A-pillar seals, frit borders, dark grilles, mirror stalks, lamp rims)
  // have detailCover > 0 over a painted cell and must not receive glossy clearcoat glare, except metallic badges!
  let paintCoat = coat * (1.0 - detailCover * 0.90 * (1.0 - lens) * (1.0 - procBadgeHit * 0.85)) * select(1.0, 0.18, fromSeat);
  if (polished && !lining && paintCoat > 0.001) {
    let coated = select(carPaint(col, in.facing, rd, direct), clearCoat(col, albedo, n, rd, direct, open, nSpread), soft);
    let nextCol = mix(col, coated, paintCoat);
    ${probe ? 'pClearcoat += max(nextCol - col, vec3f(0.0)); pCoatFactor = paintCoat * select(1.0, wbKnobs.paint0.z, wbKnobs.fx1.y > 0.5); pEnv += max(nextCol - col, vec3f(0.0));' : ''}
    col = nextCol;
  }
  // A lamp the picture draws is under a curved glossy clear polycarbonate cover (#262): strong Fresnel reflections of
  // sky and studio LEDs + crisp specular highlight; DRL/brow emission strictly requires electrical power (lampPowered > 0.5)
  // so severed nose clips and smashed corners go immediately dark!
  if (pictured && lens > 0.05 && !lining && !fromSeat && ch <= 0.5 && brokenLamp < 0.95) {
    let facingEye = clamp(dot(-rd, n), 0.0, 1.0);
    let lensFresGain = select(1.0, wbKnobs.lamps0.z, wbKnobs.fx1.y > 0.5);
    let envGain = select(1.0, wbKnobs.lamps0.w, wbKnobs.fx1.y > 0.5);
    let drlGain = select(1.0, wbKnobs.lamps0.y, wbKnobs.fx1.y > 0.5);
    let fres = clamp((0.09 + 0.72 * pow(1.0 - facingEye, 3.0)) * lensFresGain, 0.0, 1.0);
    let specAA = 1.0 / (1.0 + nSpread * nSpread * 16.0);
    let lensEnv = streetEnv(reflect(rd, n), open, 0.025) * studioEnvKeep * envGain;
    col = mix(col, lensEnv, fres * lens * (1.0 - brokenLamp));
    let lensSpec = vec3f(pow(max(dot(n, normalize(u.sun - rd)), 0.0), 220.0) * direct * 2.1 * specAA * lens * (1.0 - brokenLamp) * lensFresGain);
    col += lensSpec;
    ${probe ? 'pEnv += lensEnv * (fres * lens * (1.0 - brokenLamp)) + lensSpec; pClearcoat += lensSpec;' : ''}
    let powerOn = smoothstep(0.10, 0.60, lampPowered) * (1.0 - brokenLamp);
    let hi = max(albedo.r, max(albedo.g, albedo.b));
    let neutral = 1.0 - smoothstep(0.12, 0.3, (hi - min(albedo.r, min(albedo.g, albedo.b))) / max(hi, 0.001));
    let studioDark = smoothstep(0.35, 0.80, envDim);
    let drlBoost = mix(0.38, 1.40, studioDark) * drlGain;
    col += albedo * (smoothstep(0.42, 0.72, detailLum) * neutral * lens * drlBoost * powerOn);
    if (studioDark > 0.01 && u.lampHead <= 0.05 && hasLampAxis && powerOn > 0.01) {
      let amberBrow = smoothstep(0.28, 0.60, albedo.r) * smoothstep(1.30, 1.85, albedo.r / max(albedo.g, 0.005)) * smoothstep(2.0, 4.0, albedo.g / max(albedo.b, 0.003));
      if (lf.along > 0.35 && amberBrow > 0.01) {
        col += vec3f(1.38, 0.36, 0.018) * (amberBrow * lens * studioDark * powerOn * drlGain);
      }
      if (lf.along < -0.35) {
        let redPipe = smoothstep(0.40, 0.85, albedo.r) * smoothstep(2.0, 4.5, albedo.r / max(albedo.g, 0.005));
        col += vec3f(1.0, 0.025, 0.012) * ((0.18 + 1.15 * redPipe) * lens * studioDark * powerOn * drlGain);
      }
    }
  }
  // Subtle night rear license-plate lamp illumination so CA plate stays readable without glowing like a backlit screen.
  if (pictured && u.lampHead > 0.05 && hasLampAxis && lf.along < -0.68 && lf.across < 0.30 && lf.faceFwd < -0.45 && detailCover > 0.45 && detailLum > 0.28 && ch <= 0.5) {
    col += albedo * (0.18 * min(u.lampHead, 1.0));
  }
  // A pane the picture draws on a cell that is not glass: dark, and mirroring the street as the glass beside it does.
  if (glazed > 0.0) {
    let pn = litBy(in, rd);
    let glass = looks.material[11];
    let gReflGain = select(1.0, wbKnobs.glass0.z, wbKnobs.fx1.y > 0.5);
    let envGain = select(1.0, wbKnobs.lamps0.w, wbKnobs.fx1.y > 0.5);
    let gMir = clamp(paneMirror(rd, pn, true) * gReflGain, 0.0, 1.0);
    let glassStudioMir = clamp(mix(gMir, mix(0.28, 0.92, pow(1.0 - clamp(dot(-rd, pn), 0.0, 1.0), 3.0)) * gReflGain, smoothstep(0.2, 0.8, envDim)), 0.0, 1.0);
    let gEnv = streetEnv(reflect(rd, pn), open, 0.045) * gMir * studioEnvKeep * envGain + evalTubeGlass(worldP, pn, rd, glassStudioMir);
    let seenIn = albedo * 0.2 * studioEnvKeep + shade(glass.colour, pn, rd, u.sun, direct * studioEnvKeep, shadeOpen, glass.rough, 0.0) * (0.1 * studioEnvKeep) + gEnv;
    col = mix(col, seenIn, glazed);
    ${probe ? 'pEnv = mix(pEnv, gEnv, glazed);' : ''}
  }
  if (g.weather.z > 0.0 && envDim < 0.95) {
    let townPool = pieceTownLamps(worldP, n);
    if (townPool > 0.0) {
      let townAdd = albedo * vec3f(1.0, 0.78, 0.48) * townPool * g.weather.z * 1.5 * (1.0 - envDim);
      col += townAdd;
      ${probe ? 'pDiffuse += townAdd;' : ''}
    }
  }
  if (localLights.info.x > 0u) {
    let charDamp = select(1.0, 1.0 - ch * 0.52, ch > 0.25);
    let ptGain = select(1.0, wbKnobs.lighting1.x, wbKnobs.fx1.y > 0.5);
    let localAdd = evalLocalLights(worldP, n, rd, albedo, rough, select(0.0, paintCoat, polished), 0.0) * (charDamp * ptGain);
    col += localAdd;
    ${probe ? 'pDiffuse += localAdd;' : ''}
  }
  if (tubeLights.header.x > 0.5 && !lining && !inCabinShell && !inSeatCabin) {
    let coatGain = select(1.0, wbKnobs.paint0.z, wbKnobs.fx1.y > 0.5);
    let metGain = select(1.0, wbKnobs.paint1.x, wbKnobs.fx1.y > 0.5);
    let tubeCoat = (select(0.0, paintCoat, polished) + select(0.0, lens * 0.92 * (1.0 - brokenLamp), pictured && lens > 0.05 && !fromSeat)) * coatGain;
    let tubeMet = clamp(select(0.0, 0.78, (stuff == 12u || stuff == 13u) && lens <= 0.05) * metGain, 0.0, 1.0);
    let tubeRough = select(rough, 0.14, pictured && lens > 0.05);
    let tubeAdd = evalTubeLights(worldP, n, rd, albedo, tubeRough, tubeMet, clamp(tubeCoat, 0.0, 2.5), nSpread);
    col += tubeAdd;
    ${probe ? 'pEnv += tubeAdd; pClearcoat += tubeAdd * clamp(tubeCoat, 0.0, 1.0); pCoatFactor = max(pCoatFactor, clamp(tubeCoat, 0.0, 2.5));' : ''}
  }
  // True Class-A automotive Zebra surfacing dome (zebra-tunnel preset): crisp high-contrast contour bands over paint & lenses!
  if (zebraMode > 0.01 && !lining && !inCabinShell && (polished || (pictured && lens > 0.05))) {
    let zBand = evalZebraDome(reflect(rd, n), nSpread);
    let zWeight = zebraMode * select(0.86, 0.94, paintCoat > 0.5);
    col = mix(col, zBand, zWeight * (1.0 - detailCover * 0.65 * (1.0 - lens)));
  }
  let lin = max(col, vec3f(0.0));
  if (GHOST && (u.ghost & 1) != 0) {
    // Every other pixel, in a grain that drifts upward, and paler: the world shows through.
    let p = vec2u(in.pos.xy);
    ${probe ? '' : 'if (((p.x + p.y + u32(in.at.y * u.cell * 4.0)) & 1u) == 0u) { discard; }'}
    return vec4f(mix(lin, vec3f(0.85, 1.15, 1.45), 0.45) * behindPane(in), 1.0);
  }
  let finalHdr = lin * behindPane(in);
  ${probe ? `let pSlot = findProbeSlot(in.pos.xy);
  if (pSlot >= 0) {
    let zBuf = textureLoad(probeDepthTex, vec2i(in.pos.xy), 0);
    if (abs(in.pos.z - zBuf) <= max(1e-6, zBuf * 2e-3)) {
      let ps = u32(pSlot);
      probeOut[ps].albedoRough = vec4f(albedo, rough);
      probeOut[ps].diffuseSource = vec4f(pDiffuse, 3.0);
      probeOut[ps].clearcoat = vec4f(pClearcoat, pCoatFactor);
      probeOut[ps].envContact = vec4f(pEnv, 1.0);
      probeOut[ps].transOpacity = vec4f(0.0, 0.0, 0.0, 1.0);
      probeOut[ps].hdrVoid = vec4f(finalHdr, 0.0);
      probeOut[ps].info = vec4f(1.0, f32(in.kind), in.pos.z, 0.0);
    }
  }` : ''}
  return vec4f(finalHdr, 1.0);
}
@fragment fn fs(in: Out) -> @location(0) vec4f {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return evalSolid(in);
}
@fragment fn fs_vel(in: Out) -> PieceVelOut {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return PieceVelOut(evalSolid(in), pieceVel(in));
}
// A pane of a body's glass, the face of it that looks at the eye (one face a pane, from inside or out). Two passes,
// so that panes need no order among themselves: what is already drawn behind is multiplied by what comes through
// (fs_tint), then what the pane adds of itself goes on top (fs_glint). Both in the picture's own terms, after tone().
// Glass is drawn unculled, and which of its faces is a pane is said here.
// Of a thing of finer cells seen from outside it, the panes are its smooth faces, those that look out of it, from
// whichever side they are seen (#257): they are drawn where their moved corners put them, so that which way one looks
// is not its square normal's to say (at a glance half the steps of a pane's stair look away by that, and the pane was
// slats, every other step of it tinted). Its inner faces are a stair as it was cut, and are panes only from within it:
// from the seat the glass is seen by them (in.inner, whether smooth faces are on or off), and the outer ones are not drawn twice.
// A piece of the world's glass, and a finer thing before its smooth faces are made, has one face a pane, the one that
// looks at the eye.
// Whether a smooth face lies folded over its skin: the way it lies (its winding, as drawn) the other way from the way
// its smooth normal looks.
fn folded(in: Out, front: bool) -> bool { return in.hasSmooth != 0u && front != (dot(in.lit, in.seen) < 0.0); }
// On smooth exterior glass seen from outside, test the smooth normal facing the camera (instead of raw voxel-stair
// face winding), so curved windshield ±Z risers and sloped rear-window +Y treads stay 100% watertight with
// zero vertical/horizontal sky holes while fs_near + less-equal guarantees every pixel tints exactly once (#262).
fn glassCulled(in: Out, front: bool) -> bool {
  if (in.hasSmooth == 0u) { return false; }
  if (!eyeInsidePiece()) { return in.inner != 0u || dot(in.lit, in.seen) >= 0.0; }
  return folded(in, front);
}
fn pane(in: Out) -> bool {
  if ((in.kind & 15u) != 11u) { return false; }
  let towards = dot(in.facing, in.seen) < 0.0;
  if (u.cell >= 1.0) { return towards; }
  if (eyeInsidePiece()) { return (u.smoothOn == 0.0 || in.inner != 0u) && towards; }
  // On a smooth fine piece seen from outside, only smooth outer skin faces are panes (never raw inner stair back-faces).
  if (u.smoothOn > 0.0) { return in.hasSmooth != 0u; }
  return (u.smoothOn == 0.0 || in.inner == 0u) && towards && dot(in.n, in.at - vec3f(u.midX, u.midY, u.midZ)) > 0.0;
}
// Only the pane nearest the eye is drawn at a pixel (#255): its depth is laid first, and the tint and the glint are
// drawn only where a face is at it. A curved pane of finer cells is a stair that is jagged across it too, and the
// faces of every step, and of the far windows seen through the near one, each tinted the picture and each added its
// mirror again: white dashes and the cabin's far glass glowing through a car's rear window. Only from outside the
// piece: a pane's depth in front of the world tells the TAA (march patchVelocity) a moving thing is there, which keeps
// no history, and from the seat the whole street through the windscreen shimmered.
@fragment fn fs_near(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  if (!pane(in) || glassCulled(in, front) || eyeInsidePiece()) { discard; }
  return vec4f(0.0);
}
@fragment fn fs_near_vel(in: Out, @builtin(front_facing) front: bool) -> PieceVelOut {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  if (!pane(in) || glassCulled(in, front) || eyeInsidePiece()) { discard; }
  return PieceVelOut(vec4f(0.0), pieceVel(in));
}
// How much a pane mirrors. In cells finer than the world's a sloping pane is a stair of small faces, half of them seen
// nearly along: each mirrored the sky hard and a windscreen was bands of blue. There the look along a face counts for
// no more than a look at 53 degrees, so every step of the stair mirrors alike.
// A smooth pane (#38) has no stair: it mirrors as glass does, but for at most a little over half at a glance (its
// corners still turn cell by cell, and every turn of a mirror at a glance was a bright fleck).
fn paneMirror(rd: vec3f, n: vec3f, soft: bool) -> f32 {
  if (soft) { return min(glassMirror(rd, n), 0.72 * looks.material[11].mirror); }
  if (u.cell >= 1.0) { return glassMirror(rd, n); }
  let facing = min(1.0 - clamp(dot(-rd, n), 0.0, 1.0), 0.4);
  return looks.material[11].mirror * (0.08 + 0.92 * pow(facing, 5.0));
}
// Glass broken into pieces (#37, #62): Voronoi cell edges near the impact bullseye, with
// distance-adaptive anti-aliasing (px) and a per-shard facet seed for crystalline sky glints.
fn crackNet(p: vec2f, px: f32) -> vec2f {
  let q = p / 2.2;
  let c = floor(q);
  let f = fract(q);
  var d1 = 8.0;
  var d2 = 8.0;
  var cellId = 0.0;
  for (var j = -1; j <= 1; j++) {
    for (var i = -1; i <= 1; i++) {
      let o = vec2f(f32(i), f32(j));
      let h = vec2f(deformHash(vec3f(c + o, 3.0)), deformHash(vec3f(c + o, 9.0)));
      let d = length(o + h - f);
      if (d < d1) { d2 = d1; d1 = d; cellId = h.x - 0.5; } else if (d < d2) { d2 = d; }
    }
  }
  let w = 0.035;
  let edge = (1.0 - smoothstep(w, w + max(0.055, px * 0.55), d2 - d1)) * (0.09 / (0.09 + px * 0.45));
  return vec2f(edge, cellId);
}
// Shattered laminated auto-glass (#37, #61, #62): evaluates each struck window (front, rear, left,
// right) from its own per-window origin u.cracks[w], returning (crackIntensity, facetTilt).
// Compact crushed impact bullseye + piecewise-straight jagged radial rays + straight-chord cobweb
// arcs + tight shatter mosaic near the core, clipped to each window plane and distance anti-aliased.
// The camera and window share the same local coordinate frame.
fn eyeInsidePiece() -> bool {
  let eye = u.com + transpose(mat3x3f(u.c0,u.c1,u.c2)) * (u.eye-u.pos) / u.cell;
  let mid = vec3f(u.midX,u.midY,u.midZ);
  return all(abs(eye-mid) < mid);
}
fn paneCrack(in: Out) -> vec2f {
  if (u.crashInfo.w <= 0.01) { return vec2f(0.0); }
  let viewDist = length(in.seen);
  let px = max(viewDist * u.tanHalf * 0.022, 0.018);
  var bestTotal = 0.0;
  var bestTilt = 0.0;
  for (var w = 0u; w < 4u; w++) {
    let cr = u.cracks[w];
    let crack = cr.w;
    if (crack <= 0.01) { continue; }
    let origin = cr.xyz;
    // In cells of 2.5 cm, whatever the piece's own: a web is as fine on a cabin of 1.25 cm cells.
    let p = (in.at - origin) * u.cell * 4.0;
    let maxReach = 19.2 + 30.4 * crack;
    if (length(p) >= maxReach) { continue; }
    // Unwrap around the cabin. A side blow can crack the edge of the windshield:
    // projecting that pane along the impact direction collapsed the web into horizontal lines.
    let mid = max(vec2f(u.midX, u.midZ), vec2f(1.0));
    let radial = (origin.xz - mid) / mid;
    let here = (in.at.xz - mid) / mid;
    let arc = atan2(radial.x * here.y - radial.y * here.x, dot(radial, here));
    let span = max(1.0, length(radial.yx * mid));
    let across = vec2f(arc * span * u.cell * 4.0, p.y * 1.22);
    let dist = length(across);
    if (dist >= maxReach) { continue; }
    let angle = atan2(across.y, across.x);
    let rayCount = 11.0;
    let sectorSpan = 6.2831853 / rayCount;
    let uAngle = angle + 3.14159265;
    let sector = floor(uAngle / sectorSpan);
    let rayReach = maxReach * (0.58 + 0.42 * deformHash(vec3f(sector, 2.0 + f32(w), 5.0)));
    let amount = clamp(crack * 1.40, 0.30, 1.0) * (1.0 - smoothstep(rayReach * 0.38, rayReach, dist));
    if (amount <= 0.005) { continue; }
    // 1. Compact crushed laminated impact bullseye core (bolder outside, smaller inside cabin -> no lens-flare starburst).
    let bullNoise = (deformHash(vec3f(sector, 9.0, 3.0 + f32(w))) - 0.5) * 0.9;
    let insideEye = eyeInsidePiece();
    let bullRadius = (select(1.85, 1.3, insideEye) + select(2.35, 1.8, insideEye) * crack) * select(0.75, 1.0, in.hasSmooth != 0u);
    let bullseye = (1.0 - smoothstep(bullRadius * 0.40, bullRadius + px * 1.2, dist + bullNoise)) * clamp(crack * select(1.65, 1.45, insideEye), 0.42, 0.95);
    // 2. Piecewise-straight jagged radial fracture rays tapering finely so nearby cars stay legible.
    let seg = floor(dist / 4.2);
    let segF = fract(dist / 4.2);
    let k0 = (deformHash(vec3f(sector, seg, 7.0 + f32(w))) - 0.5) * 0.19;
    let k1 = (deformHash(vec3f(sector, seg + 1.0, 7.0 + f32(w))) - 0.5) * 0.19;
    let jag = mix(k0, k1, segF);
    let localA = fract(uAngle / sectorSpan + jag) - 0.5;
    let rayDist = abs(localA) * max(dist, 1.5) * sectorSpan;
    let fineScale = select(0.78, 1.0, in.hasSmooth != 0u);
    let extBold = select(1.18, 0.72, insideEye);
    let rayWidth = mix(0.11 * extBold, 0.022 * extBold, clamp(dist / rayReach, 0.0, 1.0)) * fineScale;
    let rayVis = max(rayWidth / (rayWidth + px * 0.24), select(0.52, 0.30, insideEye));
    let rays = (1.0 - smoothstep(rayWidth, rayWidth + px * 0.85, rayDist)) * rayVis * clamp(amount * 1.35, 0.0, 0.94);
    // 3. Straight-chord staggered cobweb cross-cracks between adjacent radial rays.
    let chordDist = dist * cos(localA * sectorSpan);
    let ringOffset = deformHash(vec3f(sector, 6.0, 1.0 + f32(w))) * 2.8;
    let ringSpace = 3.5 + 0.14 * dist;
    let ringDist = abs(fract((chordDist + ringOffset) / ringSpace) - 0.5) * ringSpace;
    let ringWidth = 0.045 * extBold * fineScale;
    let ringEnv = smoothstep(bullRadius * 0.7, bullRadius * 1.5, dist) * (1.0 - smoothstep(rayReach * 0.35, rayReach * 0.84, dist));
    let ringVis = max(ringWidth / (ringWidth + px * 0.32), select(0.38, 0.28, insideEye));
    let rings = (1.0 - smoothstep(ringWidth, ringWidth + px * 0.88, ringDist)) * ringVis * ringEnv * clamp(amount * 1.20, 0.0, 0.84);
    // 4. Fine Voronoi shatter mosaic + milky laminated PVB crush haze concentrated tightly near the impact core.
    let netMask = 1.0 - smoothstep(bullRadius * 1.1, bullRadius * 3.8, dist);
    var net = vec2f(0.0);
    if (netMask > 0.01) { net = crackNet(across * 1.25, px); }
    let mosaic = net.x * netMask * clamp(crack * 1.38, 0.0, 0.88);
    let milkyHaze = (1.0 - smoothstep(bullRadius * 0.20, bullRadius * 2.35, dist + bullNoise * 0.6)) * select(0.46, 0.16, insideEye) * clamp(crack * 1.25, 0.0, 1.0);
    var total = max(max(bullseye, rays), max(rings, mosaic));
    total = max(total, bullseye * 0.72 + milkyHaze + netMask * crack * 0.14);
    if (total > bestTotal) {
      bestTotal = total;
      bestTilt = net.y * netMask * clamp(crack * 1.2, 0.0, 1.0);
    }
  }
  // Seen from inside, keep the narrow forward road corridor clear of glare.
  if (bestTotal > 0.0 && eyeInsidePiece()) {
    let rd = normalize(in.seen);
    let centerCone = smoothstep(0.955, 0.992, dot(rd, u.forward));
    bestTotal *= mix(1.0, 0.28, centerCone);
  }
  return vec2f(clamp(bestTotal, 0.0, 1.0), bestTilt);
}
// A vehicle's glass (one with lamps, street.ts and living.ts: lampAxis is its front, lit or not) is tinted, grey with
// a little green (#255). Through a rear window from the chase camera a cabin is dark, as a photograph shows it: a grey
// kind of glass was no tint at all, and the seats showed through it nearly as bright as in the open. From the seat the
// eye looks through the windscreen, which lets most light through, as a real one must. A lantern's glass, a gem, a
// house front's panes stay as they were.
fn carGlass() -> vec3f {
  if (u.lampAxis == 0.0 || u.cell >= 1.0) { return vec3f(1.0); }
  // Smoked factory automotive privacy glass seen from outside: deep glossy tint showing subtle interior silhouette
  // without harsh bright-sky cutouts, while keeping first-person driver visibility crystal-clear from the seat (#255, #262).
  return select(vec3f(0.042, 0.052, 0.056), vec3f(0.82, 0.86, 0.85), eyeInsidePiece());
}
fn evalTint(in: Out, front: bool) -> vec4f {
  let band = select(paneBand(in, dpdx(in.tex), dpdy(in.tex)), 0.0, eyeInsidePiece());
  if (!pane(in)) { discard; }
  // A smooth pane is one skin, and tints once: where a step of its stair is drawn shut, the sliver left of its riser
  // looks the other way from the skin round it and lies over it, and tinted too it was a dot at every step of a
  // window. Also discard raw unsmoothed inner-wall voxel faces of glass when viewed from outside the car so curved
  // side windows never draw vertical stair-step stripes behind the front windshield.
  if (in.inner != 0u && !eyeInsidePiece()) { discard; }
  if (glassCulled(in, front)) { discard; }
  let dbg = (u32(u.ghost) >> 1u) & 7u;
  if (dbg != 0u) {
    return vec4f(0.14, 0.14, 0.16, 1.0);
  }
  let rd = normalize(in.seen);
  // (A picture already toned: what lets a share through of the light lets about that share's root through of the picture.)
  let soft = smoothSeen(in, rd);
  let n = select(in.facing, litBy(in, rd), soft);
  // A crack scatters light and lets less through; interior cabin glass keeps dark fracture contrast while staying drivable.
  let cracked = paneCrack(in).x;
  let block = select(0.74, 0.48, cracked > 0.0 && eyeInsidePiece());
  let through = 1.0 - block * cracked;
  // (From the seat of a finer thing its glass is seen by the stair of its inner faces, each mirroring by its own
  // square normal: bars across the windscreen. Seen from within it lets the light through evenly and mirrors nothing.)
  let within = u.cell < 1.0 && eyeInsidePiece();
  let mirrored = select(0.0, paneMirror(rd, n, soft), u.mirrors > 0.5 && !within);
  // Tinted glass (a pane painted a grey, on a thing of finer cells) is dark from outside, as a car's is by day: the
  // cabin behind it is dim. From the seat it is seen through as clear glass is; glass of its own colour (0) is clear
  // both ways, and a loose piece of the world's glass is as it was.
  let ci = (in.kind >> 8u) & 255u;
  var dim = 1.0;
  if (ci != 0u && u.cell < 1.0 && !eyeInsidePiece()) {
    let c = looks.palette[ci].rgb;
    dim = mix(0.05, 1.0, pow(clamp(pow(max(max(c.r, c.g), c.b), 1.0 / 2.2) / 0.86, 0.0, 1.0), 1.5));
  }
  var tintCol = glassTint(in.kind, u.cell + 0.5) * min(vec3f(dim), carGlass()) * 0.94 * (1.0 - mirrored) * through * (1.0 - band);
  if (wbKnobs.fx1.y > 0.5) {
    tintCol = clamp(tintCol * wbKnobs.glass0.x * wbKnobs.glass0.w, vec3f(0.0), vec3f(1.0));
    if (wbKnobs.glass0.y >= 0.0) {
      let transMag = 1.0 - clamp(wbKnobs.glass0.y, 0.0, 1.0);
      tintCol = glassTint(in.kind, u.cell + 0.5) * (transMag * through * (1.0 - band));
    }
  }
  return vec4f(tintCol, 1.0);
}
@fragment fn fs_tint(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return evalTint(in, front);
}
@fragment fn fs_tint_vel(in: Out, @builtin(front_facing) front: bool) -> PieceVelOut {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return PieceVelOut(evalTint(in, front), vec2f(0.0));
}
fn evalGlint(in: Out, front: bool) -> vec4f {
  if (!pane(in)) { discard; }
  // (A smooth pane seen from behind lets the light through, and mirrors nothing to this side; nor does a sliver of
  // it that looks the other way from its skin, nor raw unsmoothed inner glass treads seen through the windshield.)
  if (in.inner != 0u && !eyeInsidePiece()) { discard; }
  if (glassCulled(in, front)) { discard; }
  let rd = normalize(in.seen);
  let m = looks.material[11];
  let soft = smoothSeen(in, rd);
  var n = select(in.facing, litBy(in, rd), soft);
  let crackInfo = paneCrack(in);
  let cracked = crackInfo.x;
  let tilt = crackInfo.y;
  let dbg = (u32(u.ghost) >> 1u) & 7u;
  if (dbg != 0u) {
    let dbgShade = 0.55 + 0.45 * max(dot(n, u.sun), 0.0);
    if (dbg == 1u) { return vec4f(vec3f(0.05, 0.92, 0.78) * dbgShade, 0.0); }
    if (dbg == 2u) { return vec4f(materialFalseColour(in.kind & 15u) * dbgShade, 0.0); }
    if (dbg == 3u) {
      let hasPic = u.detail >= 64.0 && in.hasSmooth != 0u;
      return vec4f(select(vec3f(0.22, 0.24, 0.28), atlasViewColour(in.own), hasPic) * 0.85 * dbgShade, 0.0);
    }
    if (dbg == 4u) { return vec4f(n * 0.5 + 0.5, 0.0); }
    return vec4f(mix(vec3f(0.06, 0.08, 0.10), vec3f(0.15, 0.92, 0.96), clamp(cracked, 0.0, 1.0)), 0.0);
  }
  // Slightly tilt reflected sky on shattered exterior glass facets for crystalline broken-glass sparkle.
  if (in.hasSmooth != 0u && abs(tilt) > 0.01) {
    let side = normalize(cross(n, select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.9)));
    n = normalize(n + side * (tilt * 0.22));
  }
  // What it mirrors: the sky as the hour colours it, lighter towards the horizon (a body's glass does not ask the
  // world); a smooth pane, the street below the horizon too, with a softer horizon edge so grazing curved windshields
  // don't strobe across adjacent voxel steps (#155).
  let back = reflect(rd, n);
  let envDim = min(tubeLights.header.w, 1.0);
  let zebraMode = smoothstep(1.2, 1.8, tubeLights.header.w);
  let envKeep = 1.0 - envDim * 0.94;
  let envGain = select(1.0, wbKnobs.lamps0.w, wbKnobs.fx1.y > 0.5);
  let gReflGain = select(1.0, wbKnobs.glass0.z, wbKnobs.fx1.y > 0.5);
  let sky = select(mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(clamp(back.y, 0.0, 1.0), g.skyZenith.a)) * envKeep, streetEnv(back, in.open, 0.045) * envKeep, soft) * envGain;
  var direct = max(dot(n, u.sun), 0.0);
  if (direct > 0.0) { let sunny = sunlit(in.seen + u.eye, in.facing, 0u); if (sunny >= 0.0) { direct *= sunny; } }
  if (wbKnobs.fx1.y > 0.5) { direct *= wbKnobs.lighting0.y; }
  // Its own faint film, and the sun's glint off it.
  let own = shade(m.colour, n, rd, u.sun, direct * envKeep, in.open, m.rough, 0.0) * envKeep;
  // Crisp laminated frosted glass fracture glints on exterior impacts, staying strictly below bloom inside cabin.
  let crackFres = 0.45 + 0.55 * pow(1.0 - clamp(dot(-rd, n), 0.0, 1.0), 1.6);
  let crackStrength = select(0.92 * crackFres, 0.28, cracked > 0.0 && eyeInsidePiece());
  let litCrack = shade(vec3f(0.62, 0.72, 0.82), n, rd, u.sun, max(direct, 0.42), max(in.open, 0.82), 0.20, 0.0);
  let transmitted = vec3f(0.70, 0.80, 0.90) * max(g.lightSun.a, 0.48);
  let crackLight = select(min(max(litCrack, transmitted), vec3f(0.64)), min(max(litCrack, transmitted), vec3f(1.18)), in.hasSmooth != 0u);
  // (From the seat it mirrors nothing: see fs_tint.)
  let mir = clamp(paneMirror(rd, n, soft) * gReflGain, 0.0, 1.0);
  let glassStudioMir = clamp(mix(mir, mix(0.28, 0.94, pow(1.0 - clamp(dot(-rd, n), 0.0, 1.0), 3.0)) * gReflGain, smoothstep(0.2, 0.8, envDim)), 0.0, 1.0);
  var tubeGlass = evalTubeGlass(in.seen + u.eye, n, rd, glassStudioMir);
  if (zebraMode > 0.01) {
    tubeGlass = mix(tubeGlass, evalZebraDome(back, 0.05) * 0.85, zebraMode);
  }
  let add = (own * 0.1 + sky * mir + tubeGlass) * select(1.0, 0.0, u.cell < 1.0 && eyeInsidePiece()) + crackLight * cracked * crackStrength;
  return vec4f(max(add, vec3f(0.0)), 0.0);
}
@fragment fn fs_glint(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return evalGlint(in, front);
}
@fragment fn fs_glint_vel(in: Out, @builtin(front_facing) front: bool) -> PieceVelOut {
  ${indirect ? 'loadPieceU(in.pieceIdx, false);' : ''}
  return PieceVelOut(evalGlint(in, front), vec2f(0.0));
}
${probe ? `fn evalProbeGlass(in: Out, front: bool) -> vec4f {
  let tint = evalTint(in, front).rgb;
  let glint = evalGlint(in, front).rgb;
  let pSlot = findProbeSlot(in.pos.xy);
  if (pSlot >= 0) {
    let zBuf = textureLoad(probeDepthTex, vec2i(in.pos.xy), 0);
    if (abs(in.pos.z - zBuf) <= max(1e-6, zBuf * 2e-3)) {
      let ps = u32(pSlot);
      let m = looks.material[11];
      let prevHdr = probeOut[ps].hdrVoid.xyz;
      let opacity = clamp(1.0 - max(tint.r, max(tint.g, tint.b)), 0.0, 1.0);
      probeOut[ps].albedoRough = vec4f(m.colour, m.rough);
      probeOut[ps].diffuseSource = vec4f(probeOut[ps].diffuseSource.xyz * tint, 4.0);
      probeOut[ps].clearcoat = vec4f(glint, m.mirror);
      probeOut[ps].envContact = vec4f(glint, probeOut[ps].envContact.w);
      probeOut[ps].transOpacity = vec4f(tint, opacity);
      probeOut[ps].hdrVoid = vec4f(prevHdr * tint + glint, 0.0);
      probeOut[ps].info = vec4f(1.0, f32(in.kind), in.pos.z, 0.0);
    }
  }
  return vec4f(0.0);
}
@fragment fn fs_probe_glass(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return evalProbeGlass(in, front);
}
` : ''}`
const CODE = pieceCode(false, false)
/** GPU-driven mega-slab + storage-buffer material table indirect render shader (#1495). */
export const PIECE_INDIRECT_WGSL = pieceCode(false, true)

/** One body as the GPU holds it. */
/**
 * A detail atlas's picture from its PNG as a kept car's library has it (base64, sf/detail.mjs): as it is stored, not
 * made ready for a screen, and premultiplied, as `Pieces.detail` takes it.
 */
export async function detailImage(png: string): Promise<ImageBitmap> {
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0))
  return createImageBitmap(new Blob([bytes], { type: 'image/png' }), { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' })
}

export interface Piece {
  born: Born
  /** A living look keeps its intact fine skin for a local break and repair. */
  skin?: Uint16Array
  hero?: WornHero
  opening?: CrashOpening
  /** Its middle of mass in the world's finest cells, and its turn (x, y, z, w). */
  pos: [number, number, number]
  rot: [number, number, number, number]
  /** How big one of its cells is, in the world's cells. */
  cell: number
  /** A thing not yet made, drawn pale and seen through. */
  ghost?: boolean
  /**
   * Its hero mesh is drawn in its place (a sleeping street car of a mesh model, street-mesh.ts, #584): left out of
   * the colour, glass and probe passes, still a shadow caster and still lit by its own lamps.
   */
  meshDrawn?: boolean
  /** Its lamps have no current: its lamp cells light nothing (a street lamp that was knocked down, street-furniture.ts). */
  unlit?: boolean
  /**
   * Dynamic vehicle lamp state (#26): `[brake, reverse, headlight, frontAxis]`.
   * `brake` 0..1.5 (1 braking, >1 handbrake), `reverse` 0..1, `headlight` 0..2 (1 low beam, >1 high beam),
   * `frontAxis` 1:+x, 2:-x, 3:+z, 4:-z (0 or omitted: inactive static lamp material).
   */
  lamps?: [number, number, number, number]
  /** True when this vehicle is parked / engine off so hero running DRLs and tail lamps stay dark. */
  parked?: boolean
  /** False when a patrol vehicle's emergency lightbar and strobes are switched off (e.g. parked). */
  strobes?: boolean
  /** Its detail atlas (#257): what `Pieces.detail` answered for it, plus how many of the atlas's texels lie along one of its cells (4 for a look of 2.5 cm, 8 for one of 5 cm). None: its cells' own colours. */
  detail?: number
  /** Its crash-field impacts, scuffs and cracks (#37, #1147, crash-field.ts), kept by whoever records what struck it; none or zero impacts draws it as made. */
  deform?: DeformState
  /** Per-window crack origins `[front, rear, left, right]` in this piece's own cells (#61). None: glass is whole. */
  cracks?: (readonly [number, number, number] | null)[]
  /** Per-corner lamp mask `[FL, FR, RL, RR]` in `0..1` (`0` = dead, `1` = healthy, #584). */
  lampMask?: readonly [number, number, number, number]
  /** Offset from cropped skin coordinates back into the full vehicle fine grid (in fine cells, #584). */
  texOffset?: readonly [number, number, number]
  /** Full uncropped fine grid size `[w, h, d]` when rendering a cropped skin piece (#584). */
  detailSpan?: readonly [number, number, number]
  /** Bypasses detail-atlas depth occlusion for thin detached/cropped panels (#584). */
  croppedDetail?: boolean
  /** Charred soot factor in `0..1` for burned vehicle hulks (#584). */
  charred?: number
  /** Front-left (driver) door swing angle in radians (`0` closed, positive = swung outward, #1279). */
  doorFL?: number
  destroy(): void
}

/** Per-frame culling telemetry for `pieces.ts` (#165, #1495). */
export interface PiecesStats {
  total: number
  visible: number
  culled: number
  faces: number
  glassPieces: number
  lastPrepareMs: number
  indirectCandidates: number
  indirectDraws: number
  directDraws: number
  hizActive: boolean
  megaSlabFaces: number
  megaSlabCap: number
}

export type PieceDebugView = 'beauty' | 'role' | 'material' | 'atlas' | 'normal' | 'deform'

const DEBUG_VIEW_CODES: Record<PieceDebugView, number> = {
  beauty: 0,
  role: 1,
  material: 2,
  atlas: 3,
  normal: 4,
  deform: 5,
}

export interface Pieces {
  /** share: its faces may be drawn from one buffer with every other piece made from the same `born.faces`. */
  add(born: Born, share?: boolean): Piece
  /** Read-only snapshot of live Piece handles currently managed by this renderer (#630). */
  list(): readonly Piece[]
  /** Takes a look's detail atlas (#257, sf/detail.mjs: 1416 x 1040, premultiplied), once a key (or replacing an existing layer when `replace` is true), and answers what a piece's `detail` is to be before the texels a cell are added. */
  detail(key: string, image: ImageBitmap, replace?: boolean): number
  /**
   * Gives a piece made unshared new faces (and smooth words) for the same look: its square faces once its smooth ones
   * are made (#38). Nothing for one destroyed. `sorted` is those faces already sorted (`sortFaces` with no dents,
   * openings or hero, by the worker that made them, #958); without it they are sorted on this thread.
   */
  refit(piece: Piece, faces: Uint32Array<ArrayBuffer>, smooth?: Uint32Array<ArrayBuffer>, sorted?: SortedFaces): void
  /** Culls visible pieces (6-plane sphere + tight AABB, zero-GC) and writes per-piece uniform/deformed-mesh buffers before a render pass begins. Optional `minYCells` skips pieces below an elevation floor (e.g. outdoor street props while inside a sky-elevated interior). Optional `ring` selects a dynamic-offset ring slot & tube-lights buffer so reflection + main passes share one submit (#1495). Returns true when at least one piece will draw. */
  prepare(
    to: Target,
    view: View,
    sun: readonly [number, number, number],
    mirrors?: boolean,
    encoder?: GPUCommandEncoder,
    minYCells?: number,
    temporal?: OverlayTemporal,
    advanceHistory?: boolean,
    ring?: { readonly append?: boolean; readonly tubeLights?: GPUBuffer },
  ): boolean
  /** Dispatches GPU compute frustum + angular + Reversed-Z Hi-Z occlusion culling and visible-face compaction for prepared mega-slab pieces (#1495). */
  dispatchCull(encoder: GPUCommandEncoder, hiz?: HiZSnapshot | null): boolean
  /** Records the prepared solid faces into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Records the prepared glass into the same pass, after everything solid that may be seen through it (people, signs, crumbs): its nearest pane's depth is written. */
  recordGlass(pass: GPURenderPassEncoder): void
  /** True when at least one visible piece requires transparent multi-pass voxel glass in `recordGlass` (#957). */
  readonly hasGlass: boolean
  /** Diagnostic toggle for A/B benchmarking direct vs GPU-driven indirect culling (default true). */
  gpuIndirectEnabled: boolean
  /** Workbench-only lazy shader probe for solid piece faces matching `depthView`. */
  probeSolid(pass: GPURenderPassEncoder, queryBuf: GPUBuffer, outBuf: GPUBuffer, depthView: GPUTextureView): void
  /** Workbench-only lazy shader probe for nearest glass panes matching `depthView`. */
  probeGlass(pass: GPURenderPassEncoder, queryBuf: GPUBuffer, outBuf: GPUBuffer, depthView: GPUTextureView): void
  /** mirrors: false is the M key's mirrors off, under which glass is seen through, tinted, mirroring nothing. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, sun: readonly [number, number, number], timing?: GPURenderPassTimestampWrites, mirrors?: boolean, sharedPass?: GPURenderPassEncoder): void
  /** Returns latest culling telemetry snapshot (zero-GC). */
  stats(): PiecesStats
  /** Automatically emits local lights for every non-vehicle piece containing LAMP (material 15) voxels (robotaxi LiDAR domes, traffic signals, depot canopies, conjured lamps). */
  emitLights(sink: LocalLightSink): void
  /** Queues active nearby non-ghost pieces as dynamic directional shadow casters (exact merged faces for closest hero pieces in Cascade 0, OBB boxes for mid-range pieces). Returns true when exact mesh draws are queued. */
  castShadows(shadows: DynamicShadows, view: View): boolean
  /** Records exact merged-face shadow draws prepared by `castShadows()` into a dynamic-shadow cascade render pass. */
  recordShadowMeshes(pass: GPURenderPassEncoder, cascade: 0 | 1): void
  readonly count: number
  /** How many faces are drawn a frame. */
  readonly faces: number
  /** Whether faces with smooth words are lit by them (#38); off draws every face by its square normal. */
  smooth: boolean
  /** Whether a smooth face's corners are moved onto the surface its cells were cut from (#257); off leaves its stairs as they are, lit smooth. */
  shaped: boolean
  /** False-color inspection mode (`'beauty'`, `'role'`, `'material'`, `'atlas'`, `'normal'`, `'deform'`) (#630). */
  debugView: PieceDebugView
  /** Diagnostic (`engine.off` `fineFar`, #957): pieces whose middle is farther than this from the eye, in world cells, are not drawn. Infinity draws all. */
  farCut: number
  /** Releases all GPU buffers, textures, slabs, and piece resources owned by this renderer (#1495). */
  destroy(): void
  warm?(): Promise<void>
}

/** One local-space light cluster automatically extracted from a Born's LAMP (material 15) faces. */
interface PieceEmitter {
  lx: number; ly: number; lz: number
  nx: number; ny: number; nz: number
  directional: boolean
  r: number; g: number; b: number
  area: number
  vivid: boolean
}
let cachedPalette: Float32Array | null = null
const lampRgb = (ci: number): [number, number, number, boolean] => {
  if (ci === 0 || ci === 46) return [1.0, 0.78, 0.48, false]
  const pal = (cachedPalette ??= palette())
  const o = (ci & 255) * 4
  let r = pal[o], g = pal[o + 1], b = pal[o + 2]
  const avg = (r + g + b) / 3
  const sat = Math.max(r, g, b) - Math.min(r, g, b)
  // Boost chromatic LEDs/signals/signs gently just as march.ts does, keeping white/warm lamps natural.
  if (sat > 0.06) {
    r = Math.max(r + (r - avg) * 1.35, 0)
    g = Math.max(g + (g - avg) * 1.35, 0)
    b = Math.max(b + (b - avg) * 1.35, 0)
  }
  const peak = Math.max(r, g, b, 0.001)
  return [r / peak, g / peak, b / peak, sat > 0.08]
}
const bornEmitters = new WeakMap<Born, readonly PieceEmitter[]>()
const EMPTY_EMITTERS: readonly PieceEmitter[] = []
/** Scans a Born's exterior faces once and clusters any LAMP (material 15) faces into up to 4 local-light emitters. */
function emittersOf(born: Born): readonly PieceEmitter[] {
  const hit = bornEmitters.get(born)
  if (hit) return hit
  const faces = born.faces
  const total = faces.length >>> 1
  const clusters: { ci: number; sx: number; sy: number; sz: number; nx: number; ny: number; nz: number; area: number }[] = []
  const span = Math.max(born.size[0], born.size[1], born.size[2])
  const mergeR = Math.max(12, span * 0.24)
  const mergeR2 = mergeR * mergeR
  for (let i = 0; i < total; i++) {
    const b = faces[i * 2 + 1]
    const kind = b >>> 16
    if ((kind & 15) !== 15) continue
    const a = faces[i * 2]
    const sx = a & 1023, sy = (a >>> 10) & 1023, sz = (a >>> 20) & 1023
    const long = (b & 255) || 1
    const axis = (b >>> 8) & 3
    const side = (b >>> 10) & 1
    const sign = side * 2 - 1
    let fx = sx, fy = sy, fz = sz, nx = 0, ny = 0, nz = 0
    if (axis === 1) { fx += long * 0.5; fy += side; fz += 0.5; ny = sign }
    else if (axis === 2) { fx += long * 0.5; fy += 0.5; fz += side; nz = sign }
    else { fx += side; fy += 0.5; fz += long * 0.5; nx = sign }
    const ci = (kind >>> 8) & 255
    let merged = false
    for (let c = 0; c < clusters.length; c++) {
      const cl = clusters[c]
      if (cl.ci !== ci) continue
      const inv = 1 / cl.area
      const dx = fx - cl.sx * inv, dy = fy - cl.sy * inv, dz = fz - cl.sz * inv
      if (dx * dx + dy * dy + dz * dz <= mergeR2) {
        cl.sx += fx * long; cl.sy += fy * long; cl.sz += fz * long
        cl.nx += nx * long; cl.ny += ny * long; cl.nz += nz * long
        cl.area += long
        merged = true
        break
      }
    }
    if (!merged && clusters.length < 16) {
      clusters.push({ ci, sx: fx * long, sy: fy * long, sz: fz * long, nx: nx * long, ny: ny * long, nz: nz * long, area: long })
    }
  }
  if (!clusters.length) {
    bornEmitters.set(born, EMPTY_EMITTERS)
    return EMPTY_EMITTERS
  }
  if (clusters.length > 4) {
    clusters.sort((a, b) => b.area - a.area)
    clusters.length = 4
  }
  const out: PieceEmitter[] = []
  for (let i = 0; i < clusters.length; i++) {
    const cl = clusters[i]
    const inv = 1 / cl.area
    const nLen = Math.hypot(cl.nx, cl.ny, cl.nz)
    const dirCoherence = nLen * inv
    const directional = dirCoherence > 0.58
    const dnx = nLen > 1e-4 ? cl.nx / nLen : 0
    const dny = nLen > 1e-4 ? cl.ny / nLen : -1
    const dnz = nLen > 1e-4 ? cl.nz / nLen : 0
    const push = directional ? 1.2 : 0
    const [r, g, b, vivid] = lampRgb(cl.ci)
    out.push({
      lx: cl.sx * inv + dnx * push,
      ly: cl.sy * inv + dny * push,
      lz: cl.sz * inv + dnz * push,
      nx: dnx, ny: dny, nz: dnz,
      directional,
      r, g, b,
      area: cl.area,
      vivid,
    })
  }
  bornEmitters.set(born, out)
  return out
}

/** A piece's own numbers (struct U): twelve rows of four, crashInfo, four window crack origins, lampMask, texOffChar, detailSpan, then previous frame + VP temporal state. */
const OWN = 192, CRASH_INFO_BYTES = 16, CRASH_INFO_AT = OWN / 4, CRACKS_BYTES = 16 * 4, CRACKS_AT = (OWN + CRASH_INFO_BYTES) / 4
const LAMP_MASK_AT = CRACKS_AT + 16, TEX_OFF_CHAR_AT = LAMP_MASK_AT + 4, DETAIL_SPAN_AT = TEX_OFF_CHAR_AT + 4
const TEMPORAL_AT = DETAIL_SPAN_AT + 4, TEMPORAL_BYTES = 32 * 4
const UNIFORMS = OWN + CRASH_INFO_BYTES + CRACKS_BYTES + 48 + TEMPORAL_BYTES // 448 bytes (fits uniformStride=512)

/** Drawn frames between publication of a bent mesh and the next sort for new blows (#958). */
export const BENT_GAP = 4
/** Work per sort slice: one unit per row and one per cell in it. */
const FACE_SORT_UNITS = 24_000

/** Hero visuals handle new blows in their crash field and skip rebuilding the voxel mesh (#929). */
export function bentMeshStale(
  bent: { readonly state?: DeformState; readonly revision?: number; readonly hero?: WornHero; readonly nose?: CrashOpening },
  hero: WornHero | undefined,
  state: DeformState | undefined,
  nose: CrashOpening | undefined,
): boolean {
  if (bent.hero !== hero) return true
  if (hero) return false
  return bent.nose !== nose || bent.state !== state || bent.revision !== state?.revision
}

export async function pieces(device: GPUDevice, format: GPUTextureFormat, march: Marcher, options?: { defer?: boolean }): Promise<Pieces> {
  const looks = march.looks
  // One layout for the solid faces and the glass, with dynamic uniform offsets so all visible pieces share one
  // uniform buffer and one bind group updated via a single `queue.writeBuffer` per frame.
  const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
  const align = Math.max(256, device.limits?.minUniformBufferOffsetAlignment ?? 256)
  const uniformStride = Math.ceil(UNIFORMS / align) * align
  const uniformFloats = uniformStride >>> 2
  const own = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: both, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: UNIFORMS } },
      { binding: 1, visibility: both, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 4, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 5, visibility: GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
    ],
  })
  const dummyCrashTex = device.createTexture({ label: 'pieces-dummy-crash', size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: dummyCrashTex }, new Uint16Array(4), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 1])
  const dummyCrashView = dummyCrashTex.createView({ dimension: '3d' })
  const crashSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' })
  // The looks' detail atlases (#257): one layer each of one array, made again a layer longer when a new one comes
  // (a kept car's, a handful in all). One texel of nothing until the first.
  const DETAIL_SIZE = [1416, 1040] as const, DETAIL_MIPS = 4
  const detailCompressor = getTextureCompressor(device)
  const detailSpec = { ...detailCompressor.choose(DETAIL_SIZE[0], DETAIL_SIZE[1], false, 'detail'), mipLevelCount: DETAIL_MIPS }
  const detailSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4 })
  const detailHeld: { key: string }[] = []
  let detailTexture = device.createTexture({ label: 'pieces detail', size: [1, 1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
  const detailView = () => detailTexture.createView({ dimension: '2d-array' })
  const shared = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: both, buffer: {} }, { binding: 1, visibility: both, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } }, { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }, { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: {} }, { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: {} }, { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: {} }] })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [own, shared] })
  // Storage-buffer material table (`palette[256]` + `material[16]`, 4,608 B) and GPU-driven indirect layout (#1495).
  const PIECE_MATERIALS_BYTES = 256 * 16 + 16 * 32
  const pieceMaterialsBuf = device.createBuffer({
    label: 'pieces-material-table',
    size: PIECE_MATERIALS_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  {
    const pal = palette()
    const mats = materials()
    device.queue.writeBuffer(pieceMaterialsBuf, 0, pal, 0, pal.length)
    device.queue.writeBuffer(pieceMaterialsBuf, 256 * 16, mats, 0, mats.length)
  }
  const indirectOwn = device.createBindGroupLayout({
    label: 'pieces-indirect-own-bgl',
    entries: [
      { binding: 0, visibility: both, buffer: { type: 'uniform', minBindingSize: PIECE_FRAME_BYTES } },
      { binding: 1, visibility: both, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 4, visibility: both, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  })
  const indirectLayout = device.createPipelineLayout({ label: 'pieces-indirect-layout', bindGroupLayouts: [indirectOwn, shared] })
  const indirectCuller: PieceIndirectCuller = createPieceIndirectCuller(device)
  const drawnIndirect = (mod: GPUShaderModule, entryPoint: string, glass?: GPUBlendComponent, near = false, writeVel = false, velWriteMask = true, targetFormat = format): GPURenderPipelineDescriptor => ({
    label: `pieces-indirect ${entryPoint}`,
    layout: indirectLayout,
    vertex: {
      module: mod,
      entryPoint: 'vs',
      ...(glass || near ? { constants: { SOLID_CULL: 0 } } : {}),
      buffers: [],
    },
    fragment: {
      module: mod,
      entryPoint,
      targets: [
        { format: targetFormat, ...(near ? { writeMask: 0 } : glass ? { blend: { color: glass, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } } } : {}) },
        ...(writeVel ? [{ format: VELOCITY_FORMAT, ...(velWriteMask ? {} : { writeMask: 0 }) }] : []),
      ],
    },
    primitive: { topology: 'triangle-strip', cullMode: glass || near ? 'none' : 'back' },
    depthStencil: { format: DEPTH, depthWriteEnabled: !glass || near, depthCompare: glass && !near ? 'greater-equal' : 'greater' },
  })
  const drawn = (mod: GPUShaderModule, entryPoint: string, glass?: GPUBlendComponent, near = false, writeVel = false, velWriteMask = true, targetFormat = format, ghost = false): GPURenderPipelineDescriptor => ({
    label: `pieces ${entryPoint}${ghost ? ' ghost' : ''}`, layout,
    vertex: {
      module: mod,
      entryPoint: 'vs',
      ...(glass || near ? { constants: { SOLID_CULL: 0 } } : {}),
      buffers: [{ arrayStride: 24, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'uint32' }, { shaderLocation: 1, offset: 4, format: 'uint32' }, { shaderLocation: 2, offset: 8, format: 'uint32x4' }] }],
    },
    fragment: {
      module: mod,
      entryPoint,
      ...(ghost ? { constants: { GHOST: 1 } } : {}),
      targets: [
        { format: targetFormat, ...(near ? { writeMask: 0 } : glass ? { blend: { color: glass, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } } } : {}) },
        ...(writeVel ? [{ format: VELOCITY_FORMAT, ...(velWriteMask ? {} : { writeMask: 0 }) }] : []),
      ],
    },
    primitive: { topology: 'triangle-strip', cullMode: glass || near ? 'none' : 'back' },
    // The glass after everything solid: its nearest pane's depth laid (near), then tinted and lit at that depth only.
    depthStencil: { format: DEPTH, depthWriteEnabled: !glass || near, depthCompare: glass && !near ? 'greater-equal' : 'greater' },
  })
  let piecesMod: GPUShaderModule | null = null
  let pipeline: GPURenderPipeline | null = null
  let ghostPipeline: GPURenderPipeline | null = null
  let ghostPipelineVel: GPURenderPipeline | null = null
  let ghostAlphaPipeline: GPURenderPipeline | null = null
  const ensureGhostPipe = (writeVel: boolean, alpha: boolean): GPURenderPipeline | null => {
    if (!piecesMod) return null
    if (alpha) return (ghostAlphaPipeline ??= createRenderPipeline(device, drawn(piecesMod, 'fs', undefined, false, false, true, 'rgba16float', true), { warmPhase: 'first5m', allowSync: true }))
    if (writeVel) return (ghostPipelineVel ??= createRenderPipeline(device, drawn(piecesMod, 'fs_vel', undefined, false, true, true, format, true), { warmPhase: 'first5m', allowSync: true }))
    return (ghostPipeline ??= createRenderPipeline(device, drawn(piecesMod, 'fs', undefined, false, false, true, format, true), { warmPhase: 'first5m', allowSync: true }))
  }
  let nearest: GPURenderPipeline | null = null
  let tint: GPURenderPipeline | null = null
  let glint: GPURenderPipeline | null = null
  let pipelineVel: GPURenderPipeline | null = null
  let nearestVel: GPURenderPipeline | null = null
  let tintVel: GPURenderPipeline | null = null
  let glintVel: GPURenderPipeline | null = null
  let indPipeline: GPURenderPipeline | null = null
  let indNearest: GPURenderPipeline | null = null
  let indTint: GPURenderPipeline | null = null
  let indGlint: GPURenderPipeline | null = null
  let indPipelineVel: GPURenderPipeline | null = null
  let indNearestVel: GPURenderPipeline | null = null
  let indTintVel: GPURenderPipeline | null = null
  let indGlintVel: GPURenderPipeline | null = null
  let alphaPipes: readonly GPURenderPipeline[] | undefined
  let warming: Promise<void> | null = null
  let indirectWarming: Promise<void> | null = null
  let indirectFailed = false
  const warmIndirect = (): Promise<void> => {
    if (indPipeline && indirectCuller.ready) return Promise.resolve()
    if (indirectFailed) return Promise.resolve()
    return (indirectWarming ??= Promise.all([
      shader(device, 'pieces-indirect', PIECE_INDIRECT_WGSL),
      indirectCuller.warm(),
    ]).then(([indMod]) => {
      const compileInd = (entryPoint: string, glass?: GPUBlendComponent, near = false, writeVel = false, velWriteMask = true) =>
        createRenderPipelineAsync(device, drawnIndirect(indMod, entryPoint, glass, near, writeVel, velWriteMask, format), { warmPhase: 'first5m' })
      return Promise.all([
        compileInd('fs'),
        compileInd('fs_near', undefined, true),
        compileInd('fs_tint', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }),
        compileInd('fs_glint', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }),
        compileInd('fs_vel', undefined, false, true, true),
        compileInd('fs_near_vel', undefined, true, true, true),
        compileInd('fs_tint_vel', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, false, true, false),
        compileInd('fs_glint_vel', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, false, true, false),
      ])
    }).then(
      ([ip, inr, itn, igl, ipv, inrv, itnv, iglv]) => {
        indPipeline = ip; indNearest = inr; indTint = itn; indGlint = igl
        indPipelineVel = ipv; indNearestVel = inrv; indTintVel = itnv; indGlintVel = iglv
      },
      (e) => {
        indirectFailed = true
        indirectWarming = null
        console.warn('pieces indirect pipeline failed, keeping direct fallback', e)
      },
    ))
  }
  const inBrowser = typeof requestAnimationFrame === 'function'
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent ?? '') : ''
  const isWebKitBrowser = inBrowser && /AppleWebKit/i.test(ua) && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//i.test(ua)
  const yieldPieceCompile = (): Promise<void> => new Promise<void>((resolve) => {
    if (!inBrowser) { resolve(); return }
    requestAnimationFrame(() => setTimeout(resolve, 16))
  })
  const warm = (): Promise<void> => {
    const directReady = Boolean(pipeline && nearest && tint && glint && pipelineVel && nearestVel && tintVel && glintVel)
    const skipIndirect = isWebKitBrowser
    if (directReady && (skipIndirect || (indPipeline && indirectCuller.ready) || indirectFailed)) return Promise.resolve()
    const directP = directReady ? Promise.resolve() : (warming ??= shader(device, 'pieces', CODE).then(async (mod) => {
      piecesMod = mod
      const compile = (entryPoint: string, glass?: GPUBlendComponent, near = false, writeVel = false, velWriteMask = true, targetFormat = format) =>
        createRenderPipelineAsync(device, drawn(mod, entryPoint, glass, near, writeVel, velWriteMask, targetFormat), { warmPhase: 'first5m' })
      const specs: readonly [string, GPUBlendComponent | undefined, boolean, boolean, boolean][] = [
        ['fs', undefined, false, false, true],
        ['fs_near', undefined, true, false, true],
        ['fs_tint', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, false, false, true],
        ['fs_glint', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, false, false, true],
        ['fs_vel', undefined, false, true, true],
        ['fs_near_vel', undefined, true, true, true],
        ['fs_tint_vel', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, false, true, false],
        ['fs_glint_vel', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, false, true, false],
      ]
      let pipes: GPURenderPipeline[]
      if (isWebKitBrowser) {
        // Compile sequentially on WebKit so 8+ 120 KB Metal compiles never pile onto the serial WebGPU queue (#1573).
        pipes = []
        for (let i = 0; i < specs.length; i++) {
          const [ep, g, nr, wv, vm] = specs[i]
          pipes.push(await compile(ep, g, nr, wv, vm))
          if (i + 1 < specs.length) await yieldPieceCompile()
        }
        // Keep the 4 rgba16float reflection/alpha pipelines prewarmed sequentially (1-at-a-time) on WebKit so
        // drawing into an rgba16float reflection target never triggers 4 synchronous compiles in one frame (#1573).
        if (format !== 'rgba16float' && !alphaPipes) {
          void (async () => {
            try {
              const ap: GPURenderPipeline[] = []
              for (let i = 0; i < 4; i++) {
                await yieldPieceCompile()
                const [ep, g, nr, wv, vm] = specs[i]
                ap.push(await compile(ep, g, nr, wv, vm, 'rgba16float'))
              }
              if (!alphaPipes) alphaPipes = ap
            } catch { /* fallback in draw handles unavailable alpha pipes */ }
          })()
        }
      } else {
        pipes = await Promise.all(specs.map(([ep, g, nr, wv, vm]) => compile(ep, g, nr, wv, vm)))
        // Pre-warm rgba16float reflection/alpha pipelines off the main frame loop when sceneFormat is rg11b10ufloat.
        if (format !== 'rgba16float' && !alphaPipes) {
          void Promise.all([
            compile('fs', undefined, false, false, true, 'rgba16float'),
            compile('fs_near', undefined, true, false, true, 'rgba16float'),
            compile('fs_tint', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, false, false, true, 'rgba16float'),
            compile('fs_glint', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, false, false, true, 'rgba16float'),
          ]).then((ap) => { if (!alphaPipes) alphaPipes = ap }, () => {})
        }
      }
      return pipes
    }).then(
      ([p, nr, tn, gl, pv, nrv, tnv, glv]) => {
        pipeline = p; nearest = nr; tint = tn; glint = gl
        pipelineVel = pv; nearestVel = nrv; tintVel = tnv; glintVel = glv
      },
      (e) => { warming = null; console.error('pieces pipeline failed', e) },
    ))
    // On WebKit, skip the duplicate 120 KB `pieces-indirect` shader module during boot (direct fallback stays active).
    if (skipIndirect) return directP
    // Warm direct and indirect sets independently so an indirect/compute compile failure never prevents direct pieces from drawing.
    return Promise.all([directP, warmIndirect()]).then(() => undefined)
  }
  if (!options?.defer) await warm()
  let preparedAlpha = false
  let litMain: { panes: GPUTextureView; tubes: GPUBuffer; group: GPUBindGroup } | null = null
  let litRefl: { panes: GPUTextureView; tubes: GPUBuffer; group: GPUBindGroup } | null = null
  let preparedTubes: GPUBuffer = march.tubeLights.buffer
  let uniformRingCursor = 0
  const litFor = (panes: GPUTextureView, tubes: GPUBuffer = preparedTubes) => {
    const isMain = tubes === march.tubeLights.buffer
    const cached = isMain ? litMain : litRefl
    if (cached && cached.panes === panes && cached.tubes === tubes) return cached.group
    const next = {
      panes,
      tubes,
      group: device.createBindGroup({
        layout: shared,
        entries: [
          { binding: 0, resource: { buffer: march.globals } },
          { binding: 1, resource: march.sun.all },
          { binding: 2, resource: panes },
          { binding: 3, resource: { buffer: march.localLights.buffer } },
          { binding: 4, resource: { buffer: tubes } },
          { binding: 5, resource: { buffer: march.knobs.buffer } },
        ],
      }),
    }
    if (isMain) litMain = next
    else litRefl = next
    return next.group
  }

  // Lazily initialized workbench shader probe pipelines (zero compile cost outside `workbench.pick`).
  let probeBgl2: GPUBindGroupLayout | null = null
  let probeSolidPipe: GPURenderPipeline | null = null
  let probeGlassPipe: GPURenderPipeline | null = null
  const ensureProbePipelines = () => {
    if (probeSolidPipe) return
    const pMod = device.createShaderModule({ label: 'pieces-probe', code: pieceCode(true) })
    probeBgl2 = device.createBindGroupLayout({
      label: 'pieces-probe-bgl2',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      ],
    })
    const pLayout = device.createPipelineLayout({ bindGroupLayouts: [own, shared, probeBgl2] })
    const vState: GPUVertexState = {
      module: pMod,
      entryPoint: 'vs',
      buffers: [{ arrayStride: 24, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'uint32' }, { shaderLocation: 1, offset: 4, format: 'uint32' }, { shaderLocation: 2, offset: 8, format: 'uint32x4' }] }],
    }
    const makeProbe = (entryPoint: string, glass: boolean) => createRenderPipeline(device, {
      label: `pieces-probe-${entryPoint}`,
      layout: pLayout,
      vertex: glass ? { ...vState, constants: { SOLID_CULL: 0 } } : vState,
      fragment: {
        module: pMod,
        entryPoint,
        targets: [{ format, writeMask: 0 }],
      },
      primitive: { topology: 'triangle-strip', cullMode: glass ? 'none' : 'back' },
    }, { warmPhase: 'studio', allowSync: true })
    probeSolidPipe = makeProbe('fs', false)
    probeGlassPipe = makeProbe('fs_probe_glass', true)
  }

  const deferDestroy = (buf: GPUBuffer) => {
    const done = device.queue.onSubmittedWorkDone?.()
    if (done) void done.then(() => buf.destroy(), () => buf.destroy())
    else buf.destroy()
  }

  // Growable single dynamic-offset uniform slab shared by every piece.
  let uniformCap = 256
  let uniformBuf = device.createBuffer({ label: 'pieces uniforms', size: uniformCap * uniformStride, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const bindOwn = (crashView: GPUTextureView = dummyCrashView) => device.createBindGroup({
    layout: own,
    entries: [
      { binding: 0, resource: { buffer: uniformBuf, offset: 0, size: UNIFORMS } },
      { binding: 1, resource: { buffer: looks } },
      { binding: 2, resource: detailView() },
      { binding: 3, resource: detailSampler },
      { binding: 4, resource: crashView },
      { binding: 5, resource: crashSampler },
    ],
  })
  let ownBind = bindOwn()
  let ownBindGen = 0
  interface PieceCrashEntry {
    texture: GPUTexture | null
    view: GPUTextureView | null
    dims: readonly [number, number, number] | null
    revision: number
    repairEpoch: number
    settings: number
    texel: number
    seen: number
    built: number
    cpu: CrashGridShown | null
    bind: GPUBindGroup | null
    bindGen: number
  }
  /** Pace subsequent per-car crash-field rebuilds to at most once every 4 drawn frames (matching `hero-mesh.ts` `CRASH_FIELD_GAP`). */
  const PIECE_CRASH_GAP = 4
  const pieceCrashGrids = new Map<DeformState, PieceCrashEntry>()
  const pieceCrashFor = (state: DeformState | undefined, publishCpu: boolean): PieceCrashEntry | null => {
    if (!state || !state.impactCount) return null
    let entry = pieceCrashGrids.get(state)
    const settingsRev = crashSettingsRevision()
    const repEpoch = state.repairEpoch ?? 0
    const needsRebuild = !entry || entry.settings !== settingsRev || entry.repairEpoch !== repEpoch
      || (entry.revision !== state.revision && drawnFrame - entry.built >= PIECE_CRASH_GAP)
    if (needsRebuild) {
      const built = buildCrashField(state, crashSettings().halfRes)
      let texture: GPUTexture | null = null
      let view: GPUTextureView | null = null
      let dims: readonly [number, number, number] | null = null
      let texel = 1
      let cpu: CrashGridShown | null = null
      if (built) {
        dims = [built.dims[0], built.dims[1], built.dims[2]]
        const canReuse = entry?.texture && entry.dims
          && entry.dims[0] === dims[0] && entry.dims[1] === dims[1] && entry.dims[2] === dims[2]
        if (canReuse) {
          texture = entry!.texture
          view = entry!.view
        } else {
          if (entry?.texture) {
            const oldTex = entry.texture
            const done = device.queue.onSubmittedWorkDone?.()
            if (done) void done.then(() => oldTex.destroy(), () => oldTex.destroy())
            else oldTex.destroy()
          }
          texture = device.createTexture({
            label: 'pieces-crash-field',
            size: built.dims,
            dimension: '3d',
            format: 'rgba16float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          })
          view = texture.createView({ dimension: '3d' })
        }
        device.queue.writeTexture({ texture: texture! }, built.view, { bytesPerRow: built.dims[0] * 8, rowsPerImage: built.dims[1] }, built.dims)
        texel = built.texel
        // Hero pieces share `piece.deform` with `hero-mesh.ts`, which owns the rigged `showCrashGrid` entry (#1147).
        // Only non-hero voxel pieces publish or hide the CPU-visible grid so hero picking never loses its stage-2 rig.
        cpu = publishCpu ? showCrashGrid(state, built) : null
      } else if (entry?.texture && entry.repairEpoch === repEpoch) {
        texture = entry.texture
        view = entry.view
        dims = entry.dims
        texel = entry.texel
        cpu = entry.cpu
      } else {
        if (entry?.texture) {
          const oldTex = entry.texture
          const done = device.queue.onSubmittedWorkDone?.()
          if (done) void done.then(() => oldTex.destroy(), () => oldTex.destroy())
          else oldTex.destroy()
        }
        if (publishCpu) hideCrashGrid(state, entry?.cpu ?? null)
      }
      const reusedBind = entry?.view === view && entry?.bindGen === ownBindGen ? entry.bind : null
      entry = { texture, view, dims, revision: state.revision, repairEpoch: repEpoch, settings: settingsRev, texel, seen: drawnFrame, built: drawnFrame, cpu, bind: reusedBind, bindGen: ownBindGen }
      pieceCrashGrids.set(state, entry)
    }
    if (!entry) return null
    entry.seen = drawnFrame
    // A grid the core refused leaves the piece in its rest pose (legacy 6-dent fallback retired in #1147).
    if (!entry.view) return null
    if (!entry.bind || entry.bindGen !== ownBindGen) {
      entry.bind = bindOwn(entry.view)
      entry.bindGen = ownBindGen
    }
    return entry
  }
  /** A detail atlas onto its layer, with its mips drawn down (premultiplied) and GPU-compressed (ASTC 4x4 / BC7, #1613). */
  const detailUpload = (image: ImageBitmap, layer: number) => {
    for (let level = 0; level < DETAIL_MIPS; level++) {
      const w = DETAIL_SIZE[0] >> level, h = DETAIL_SIZE[1] >> level
      const canvas = new OffscreenCanvas(w, h), ctx = canvas.getContext('2d', { willReadFrequently: true })!
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(image, 0, 0, image.width, image.height, 0, 0, image.width >> level, image.height >> level)
      if (detailSpec.compressed) {
        const band = Math.max(detailSpec.blockH, Math.floor(131_072 / Math.max(1, w) / detailSpec.blockH) * detailSpec.blockH)
        try {
          for (let y = 0; y < h; y += band) {
            detailCompressor.encodeBand(canvas, detailTexture, detailSpec, level, y, Math.min(band, h - y), layer, true)
          }
          continue
        } catch {
          // Fall through to raw pixel premultiply if external canvas import fails on adapter.
        }
      }
      const target: GPUCopyExternalImageDestInfo = { texture: detailTexture, mipLevel: level, origin: [0, 0, layer], premultipliedAlpha: true }
      try {
        if (!detailSpec.compressed) {
          device.queue.copyExternalImageToTexture({ source: canvas }, target, [w, h])
        } else {
          const pixels = ctx.getImageData(0, 0, w, h).data
          for (let i = 0; i < pixels.length; i += 4) {
            const alpha = pixels[i + 3] / 255
            pixels[i] *= alpha; pixels[i + 1] *= alpha; pixels[i + 2] *= alpha
          }
          detailCompressor.encodeRawLevels([new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength)], detailTexture, { ...detailSpec, width: w, height: h, mipLevelCount: 1 }, layer, 131_072, level)
        }
      } catch {
        // Some WebGPU adapters cannot import a canvas. Upload the same premultiplied atlas bytes.
        const pixels = ctx.getImageData(0, 0, w, h).data
        for (let i = 0; i < pixels.length; i += 4) {
          const alpha = pixels[i + 3] / 255
          pixels[i] *= alpha
          pixels[i + 1] *= alpha
          pixels[i + 2] *= alpha
        }
        device.queue.writeTexture(target, pixels, { bytesPerRow: w * 4 }, [w, h])
      }
    }
    if (detailSpec.compressed) detailCompressor.trim()
  }
  let uniformStage = new ArrayBuffer(uniformCap * uniformStride)
  let uniformF32 = new Float32Array(uniformStage)
  let uniformI32 = new Int32Array(uniformStage)
  const ensureUniformCap = (needed: number) => {
    if (needed <= uniformCap) return
    let next = uniformCap
    while (next < needed) next *= 2
    const oldBuf = uniformBuf
    uniformCap = next
    uniformBuf = device.createBuffer({ label: 'pieces uniforms', size: uniformCap * uniformStride, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    ownBind = bindOwn()
    ownBindGen++
    uniformStage = new ArrayBuffer(uniformCap * uniformStride)
    uniformF32 = new Float32Array(uniformStage)
    uniformI32 = new Int32Array(uniformStage)
    deferDestroy(oldBuf)
  }

  // Consolidated growable Mega Face Slab (24 bytes/face, VERTEX | STORAGE | COPY_DST | COPY_SRC, #1495):
  // holds all transient debris AND shared pieces <= SLAB_MAX_PIECE in one GPU buffer so compute-culled
  // `drawIndirect` renders every standard piece in a single draw call with zero per-piece vertex-buffer switches.
  // Oversized refitted meshes (> SLAB_MAX_PIECE, e.g. 60-90K smooth car refits) keep dedicated sliced buffers (#958).
  const SLAB_INITIAL_FACES = DEVICE === 'phone' ? 16_384 : 65_536
  const SLAB_MAX_FACES = DEVICE === 'phone' ? 131_072 : 524_288
  const SLAB_MAX_PIECE = 32_768
  interface FaceSlab { buffer: GPUBuffer; free: { at: number; size: number }[]; used: number; cap: number; isMega: boolean }
  const megaSlab: FaceSlab = {
    buffer: device.createBuffer({
      label: 'piece mega face slab',
      size: SLAB_INITIAL_FACES * 24,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    }),
    free: [{ at: 0, size: SLAB_INITIAL_FACES }],
    used: 0,
    cap: SLAB_INITIAL_FACES,
    isMega: true,
  }
  let megaSlabVersion = 1
  const slabs: FaceSlab[] = [megaSlab]
  const growMegaSlab = (needExtra: number): boolean => {
    const canCopy = typeof device.createCommandEncoder === 'function' && typeof device.queue.submit === 'function'
    if (!canCopy) return false
    const minCap = megaSlab.cap + needExtra
    if (minCap > SLAB_MAX_FACES) return false
    let nextCap = megaSlab.cap
    while (nextCap < minCap) nextCap = Math.min(SLAB_MAX_FACES, nextCap * 2)
    if (nextCap <= megaSlab.cap) return false
    const oldBuf = megaSlab.buffer
    const oldCap = megaSlab.cap
    const newBuf = device.createBuffer({
      label: 'piece mega face slab',
      size: nextCap * 24,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    })
    const enc = device.createCommandEncoder({ label: 'piece-mega-slab-grow' })
    enc.copyBufferToBuffer(oldBuf, 0, newBuf, 0, oldCap * 24)
    device.queue.submit([enc.finish()])
    megaSlab.buffer = newBuf
    megaSlab.cap = nextCap
    megaSlabVersion++
    // Append newly grown free tail and coalesce with any trailing free run.
    const added = { at: oldCap, size: nextCap - oldCap }
    const tail = megaSlab.free.length ? megaSlab.free[megaSlab.free.length - 1] : null
    if (tail && tail.at + tail.size === added.at) tail.size += added.size
    else megaSlab.free.push(added)
    // Refresh buffer pointers on all live pieces referencing the mega slab.
    for (let i = 0; i < liveList.length; i++) {
      const p = liveList[i]
      if (p.held.slab === megaSlab) {
        p.held.faces = newBuf
        p.faces = newBuf
      }
      if (p.bent && p.bent.mesh.slab === megaSlab) {
        p.bent.mesh.faces = newBuf
      }
    }
    deferDestroy(oldBuf)
    return true
  }
  const allocSlab = (count: number): { slab: FaceSlab; first: number; size: number } | null => {
    const size = (count + 3) & ~3
    if (size <= 0 || size > SLAB_MAX_PIECE) return null
    for (let attempt = 0; attempt < 2; attempt++) {
      for (let i = 0; i < megaSlab.free.length; i++) {
        const run = megaSlab.free[i]
        if (run.size < size) continue
        const first = run.at
        if (run.size === size) megaSlab.free.splice(i, 1)
        else { run.at += size; run.size -= size }
        megaSlab.used += size
        return { slab: megaSlab, first, size }
      }
      if (attempt === 0 && growMegaSlab(size)) continue
      break
    }
    return null
  }
  const freeSlab = (slab: FaceSlab, at: number, size: number) => {
    slab.used -= size
    let i = 0
    while (i < slab.free.length && slab.free[i].at < at) i++
    slab.free.splice(i, 0, { at, size })
    const here = slab.free[i], next = slab.free[i + 1], before = slab.free[i - 1]
    if (next && here.at + here.size === next.at) { here.size += next.size; slab.free.splice(i + 1, 1) }
    if (before && before.at + before.size === here.at) { before.size += here.size; slab.free.splice(i, 1) }
  }

  /** count: all its faces; first: base instance offset in `faces`; glass: how many of them, the last ones, are glass. */
  interface Faces { faces: GPUBuffer; first: number; count: number; glass: number; hasLamp: boolean; slab?: FaceSlab; slabSize?: number }
  interface Shared extends Faces { users: number }
  interface Held extends Piece {
    bent?: {
      state?: DeformState
      revision?: number
      repairEpoch?: number
      hero?: WornHero
      nose?: CrashOpening
      mesh: Faces
      sharedHero?: { map: Map<string, Shared>; key: string; held: Shared }
      usedAt: number
      /** The drawn frame its faces were sorted on (`BENT_GAP`). */
      sorted: number
    }
    faces: GPUBuffer
    first: number
    count: number
    glass: number
    hasLamp: boolean
    held: Shared
    slot: number
    prevPos: [number, number, number]
    prevRot: [number, number, number, number]
    hasPrev: boolean
  }
  // Bounded reusable upload staging buffers for `sortFaces` (`queue.writeBuffer` copies synchronously per WebGPU spec, #544).
  const MAX_SORT_WORDS = DEVICE === 'phone' ? 524_288 : 1_048_576
  const MAX_MASK_BYTES = DEVICE === 'phone' ? 262_144 : 524_288
  let sortWords = new Uint32Array(0)
  let sortMask = new Uint8Array(0)
  const unpooledMasks: Uint8Array<ArrayBuffer>[] = []
  const sortScratch: SortFacesScratch = {
    words(need) {
      if (need > MAX_SORT_WORDS) return new Uint32Array(need)
      if (need > sortWords.length) {
        let cap = Math.max(4096, sortWords.length)
        while (cap < need) cap *= 2
        sortWords = new Uint32Array(Math.min(cap, MAX_SORT_WORDS))
      }
      return sortWords
    },
    mask(need) {
      if (need > MAX_MASK_BYTES) {
        const m = new Uint8Array(need)
        unpooledMasks.push(m)
        return m
      }
      if (need > sortMask.length) {
        let cap = Math.max(4096, sortMask.length)
        while (cap < need) cap *= 2
        sortMask = new Uint8Array(Math.min(cap, MAX_MASK_BYTES))
      }
      return sortMask
    },
  }
  /** Sorted faces on the GPU: in a debris slab when asked and they fit, else in a buffer of their own. */
  const toGpu = (res: SortedFaces, torn: boolean, useSlab = false): Faces => {
    const { sorted, count, glass, hasLamp } = res
    if (useSlab && count > 0 && count <= SLAB_MAX_PIECE) {
      const alloc = allocSlab(count)
      if (alloc) {
        device.queue.writeBuffer(alloc.slab.buffer, alloc.first * 24, sorted)
        return { faces: alloc.slab.buffer, first: alloc.first, count, glass, hasLamp, slab: alloc.slab, slabSize: alloc.size }
      }
    }
    const faces = device.createBuffer({ label: torn ? 'torn body mesh' : 'piece faces', size: Math.max(24, sorted.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    if (sorted.byteLength > 0) device.queue.writeBuffer(faces, 0, sorted)
    return { faces, first: 0, count, glass, hasLamp }
  }
  /** A look's faces on the GPU: the solid ones first, then the glass, each with its corners' smooth words. */
  const upload = (born: Born, deform?: DeformState, openings: readonly CrashOpening[] = [], useSlab = false): Faces => {
    unpooledMasks.length = 0
    let sorted: Uint32Array<ArrayBuffer> | null = null
    try {
      const res = sortFaces(born, deform, openings, sortScratch)
      sorted = res.sorted
      return toGpu(res, openings.length > 0, useSlab)
    } finally {
      if (sorted && sorted.buffer !== sortWords.buffer) releaseBuffer(sorted.buffer)
      for (const m of unpooledMasks) releaseBuffer(m.buffer)
      unpooledMasks.length = 0
    }
  }
  const release = (held: Faces) => {
    if (held.slab && held.slabSize) freeSlab(held.slab, held.first, held.slabSize)
    // Defer destruction past the current frame's synchronous `queue.submit` and GPU completion so a buffer
    // bound earlier in the same encoder (e.g. `castShadows` before `prepare`) is never destroyed before submit (#544).
    else queueMicrotask(() => deferDestroy(held.faces))
  }
  /**
   * A refitted look's sorted words, one for every piece refitted to the same faces: sorted once, by the worker that
   * made them (smoother.ts) or here when the first of its pieces' turn comes, and let go when the last has them.
   */
  interface RefitLook {
    faces: Uint32Array<ArrayBuffer>
    smooth: Uint32Array<ArrayBuffer> | undefined
    res: SortedFaces | null
    sort?: SortFacesJob
    users: number
  }
  const refitLooks = new Map<Uint32Array, RefitLook>()
  /** Takes a hold on the look of these faces, with the worker's sorted words when they are whole and its own are not yet. */
  const holdLook = (faces: Uint32Array<ArrayBuffer>, smooth: Uint32Array<ArrayBuffer> | undefined, sorted: SortedFaces | undefined): RefitLook => {
    let look = refitLooks.get(faces)
    if (!look || look.smooth !== smooth) refitLooks.set(faces, look = { faces, smooth, res: null, users: 0 })
    // Words that are not one sorted copy of these faces (an older worker, a detached buffer) are not used: sorted here.
    if (!look.res && sorted && sorted.count * 2 === faces.length && sorted.sorted.length === sorted.count * 6 && sorted.glass <= sorted.count) {
      look.res = sorted
      look.sort = undefined
    }
    look.users++
    return look
  }
  const letLook = (look: RefitLook) => {
    if (--look.users > 0) return
    if (refitLooks.get(look.faces) === look) refitLooks.delete(look.faces)
    if (look.res) releaseBuffer(look.res.sorted.buffer)
    look.res = null
  }
  /** A refit's faces on their way to the GPU: written a slab a frame to a buffer nothing draws yet. */
  interface Refitting {
    piece: Held
    /** What the piece was drawing when asked: the swap is made only if it still is. */
    from: Shared
    look: RefitLook
    buffer: GPUBuffer | null
    /** Bytes written so far. */
    at: number
  }
  const refitting: Refitting[] = []
  /** Shared by crash rebuilds and refits. A 2 MB face write held the page 40–48 ms on a busy GPU (#958). */
  const FACE_BYTES_PER_FRAME = DEVICE === 'phone' ? 49_152 : 196_608
  const writeFaceSlab = (buffer: GPUBuffer, at: number, sorted: Uint32Array<ArrayBuffer>, budget: number): number => {
    const bytes = Math.min(sorted.byteLength - at, budget)
    if (bytes > 0) device.queue.writeBuffer(buffer, at, sorted, at / 4, bytes / 4)
    return bytes
  }
  const dropRefit = (r: Refitting) => {
    const buffer = r.buffer
    if (buffer) queueMicrotask(() => deferDestroy(buffer))
    r.buffer = null
    letLook(r.look)
  }
  const cancelRefit = (piece: Held) => {
    const i = refitting.findIndex((r) => r.piece === piece)
    if (i < 0) return
    dropRefit(refitting[i])
    refitting.splice(i, 1)
  }
  /**
   * Writes up to the remaining frame budget and swaps in each refit that is whole. When the worker did not
   * provide sorted words, advance one sort slice before writing anything for that look.
   */
  const pumpRefits = (budget: number) => {
    let sortedNow = false
    while (budget > 0 && refitting.length) {
      const r = refitting[0]
      if (!live.has(r.piece) || r.piece.held !== r.from) { refitting.shift(); dropRefit(r); continue }
      const look = r.look
      if (!look.res) {
        if (sortedNow) break
        sortedNow = true
        look.sort ??= sortFacesJob(look, undefined, [])
        look.res = look.sort.step(FACE_SORT_UNITS)
        if (!look.res) break
        look.sort = undefined
      }
      const res = look.res
      if (!r.buffer) r.buffer = device.createBuffer({ label: 'piece faces', size: Math.max(24, res.sorted.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
      const written = writeFaceSlab(r.buffer, r.at, res.sorted, budget)
      r.at += written
      budget -= written
      if (r.at < res.sorted.byteLength) break
      refitting.shift()
      const piece = r.piece
      release(piece.held)
      piece.held = { faces: r.buffer, first: 0, count: res.count, glass: res.glass, hasLamp: res.hasLamp, users: 1 }
      piece.faces = piece.held.faces; piece.first = 0; piece.count = res.count; piece.glass = res.glass; piece.hasLamp = res.hasLamp
      piece.hasPrev = false
      r.buffer = null
      letLook(look)
    }
  }
  const releaseBent = (piece: Held) => {
    const bent = piece.bent
    if (!bent) return
    piece.bent = undefined
    if (bent.sharedHero) {
      const { map, key, held } = bent.sharedHero
      if (--held.users === 0) {
        release(held)
        if (map.get(key) === held) map.delete(key)
      }
      return
    }
    release(bent.mesh)
  }
  /** Intact hero-filtered face buffers shared across cars of the same model/config (`(orig.kinds, born.faces, key)`). */
  const commonHero = new WeakMap<Uint16Array, WeakMap<Uint32Array, Map<string, Shared>>>()
  const heroShareKey = (piece: Held, hero: WornHero): string | null => {
    if (hero.hulk || hero.ejected || hero.planes.length > 0 || hero.live) return null
    const to = piece.texOffset
    return `${hasHeroEngineBay(hero) ? 1 : 0}:${hasHeroCockpit(hero) ? 1 : 0}:${Math.round((hero.original.cabinSill ?? 0) * 100)}:${to ? `${to[0]},${to[1]},${to[2]}` : '0,0,0'}`
  }
  const heroShareMap = (kinds: Uint16Array, faces: Uint32Array): Map<string, Shared> => {
    let byFaces = commonHero.get(kinds)
    if (!byFaces) commonHero.set(kinds, (byFaces = new WeakMap()))
    let byKey = byFaces.get(faces)
    if (!byKey) byFaces.set(faces, (byKey = new Map()))
    return byKey
  }
  /** Frames drawn (`prepare` with `advanceHistory`): the clock `BENT_GAP` goes by. */
  let drawnFrame = 0
  /** One replacement mesh at a time. Keep the previous visible mesh until the last byte has been written. */
  let bentJob: {
    readonly piece: Held
    readonly hero?: WornHero
    readonly faces: Uint32Array
    readonly state?: DeformState
    readonly revision?: number
    readonly repairEpoch?: number
    readonly nose?: CrashOpening
    readonly sharing?: { key: string; map: Map<string, Shared> }
    sort: SortFacesJob | null
    res: SortedFaces | null
    buffer: GPUBuffer | null
    at: number
  } | null = null
  const cancelBentJob = () => {
    const buffer = bentJob?.buffer
    if (buffer) queueMicrotask(() => deferDestroy(buffer))
    if (bentJob?.res) releaseBuffer(bentJob.res.sorted.buffer)
    bentJob = null
  }
  const pumpBent = (nowMs: number): number => {
    const job = bentJob
    if (!job) return FACE_BYTES_PER_FRAME
    const { piece, hero, state, revision, repairEpoch, nose, sharing } = job
    if (!live.has(piece) || !piece.cell || piece.meshDrawn || piece.hero !== hero || piece.born.faces !== job.faces
      || (!hero && (piece.deform !== state || state?.repairEpoch !== repairEpoch || !state?.impactCount))
      || ((piece.deform?.hoodDamage ?? 0) >= 0.35 ? piece.opening : undefined) !== nose) {
      cancelBentJob()
      return FACE_BYTES_PER_FRAME
    }
    if (job.sort) {
      job.res = job.sort.step(FACE_SORT_UNITS)
      if (!job.res) return FACE_BYTES_PER_FRAME
      job.sort = null
    }
    const res = job.res!
    job.buffer ??= device.createBuffer({ label: nose ? 'torn body mesh' : 'piece faces', size: Math.max(24, res.sorted.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    const written = writeFaceSlab(job.buffer, job.at, res.sorted, FACE_BYTES_PER_FRAME)
    job.at += written
    if (job.at === res.sorted.byteLength) {
      releaseBent(piece)
      const mesh: Shared = { faces: job.buffer, first: 0, count: res.count, glass: res.glass, hasLamp: res.hasLamp, users: 1 }
      const sharedHero = sharing && { ...sharing, held: mesh }
      sharedHero?.map.set(sharedHero.key, mesh)
      piece.bent = { state, revision, repairEpoch, hero, nose, mesh, sharedHero, usedAt: nowMs, sorted: drawnFrame }
      releaseBuffer(res.sorted.buffer)
      bentJob = null
    }
    return FACE_BYTES_PER_FRAME - written
  }
  /** Use the current faces in all views. Only the main draw requests new work. */
  const facesOf = (piece: Held, request = false, nowMs = performance.now()): Faces => {
    const state = piece.deform, hero = piece.hero
    if (piece.meshDrawn || piece.born.faces.length === 0 || (!state?.impactCount && !hero)) {
      if (piece.bent) releaseBent(piece)
      return piece
    }
    const nose = (state?.hoodDamage ?? 0) >= 0.35 ? piece.opening : undefined
    if (piece.bent && (piece.bent.hero !== hero
      || (!hero && (piece.bent.state !== state || piece.bent.repairEpoch !== state?.repairEpoch)))) releaseBent(piece)
    const bent = piece.bent
    if ((!bent || (bentMeshStale(bent, hero, state, nose) && drawnFrame - bent.sorted >= BENT_GAP)) && request) {
      const key = hero && !nose ? heroShareKey(piece, hero) : null
      const map = hero && key !== null ? heroShareMap(hero.original.kinds, piece.born.faces) : null
      const shared = key !== null ? map?.get(key) : undefined
      if (shared && map && key !== null) {
        shared.users++
        piece.bent = { state, revision: state?.revision, hero, nose, mesh: shared, sharedHero: { map, key, held: shared }, usedAt: nowMs, sorted: drawnFrame }
        return shared
      }
      if (!bentJob) {
        // The displayed grid can lag fresh impacts. Keep the revision of the bounds this sort actually uses.
        const revision = crashGridShown(state)?.revision ?? state?.revision
        bentJob = {
          piece, hero, state, revision, repairEpoch: state?.repairEpoch, nose, faces: piece.born.faces,
          sharing: key !== null && map ? { key, map } : undefined,
          sort: sortFacesJob(piece.born, key !== null ? undefined : state, nose ? [nose] : [], hero ? createHeroFaceCoverer(piece) : undefined),
          res: null, buffer: null, at: 0,
        }
      }
    }
    if (bent) {
      if (request) bent.usedAt = nowMs
      return bent.mesh
    }
    return hero ? { faces: piece.faces, first: 0, count: 0, glass: 0, hasLamp: false } : piece
  }

  const live = new Set<Held>()
  /** Dense swap-remove array of live pieces for zero-allocation indexed iteration during big debris collapses. */
  const liveList: Held[] = []
  /** Faces already on the GPU, by the array they came from: many pieces of one look (the street's cars, #450) draw from one buffer. */
  const common = new WeakMap<Uint32Array, Shared>()
  // Pre-allocated parallel arrays for visible pieces (zero per-frame `{ piece, faces }` allocations).
  const visiblePieces: Held[] = []
  const visibleFaces: Faces[] = []
  const visibleOffsets: number[] = []
  const visibleBinds: GPUBindGroup[] = []
  const visibleOpaqueGlass: boolean[] = []
  let visibleCount = 0
  // Pre-allocated parallel arrays for dynamic directional shadow hero meshes (zero per-frame allocations).
  const MAX_SHADOW_HERO_PIECES = 16
  const MAX_SHADOW_HERO_FACES = 120_000
  const shadowHeroPieces: Held[] = []
  const shadowHeroFaces: Faces[] = []
  const shadowHeroDistSq = new Float64Array(MAX_SHADOW_HERO_PIECES)
  let shadowHeroCount = 0
  let shadowActiveTarget: DynamicShadows | null = null
  // Pre-allocated 6-plane frustum buffer + anchor-relative camera wrapper (shared math with `createIndirectCuller`).
  const frustumPlanes = new Float32Array(new ArrayBuffer(24 * 4))
  const curVpScratch = new Float32Array(16)
  const prevVpScratch = new Float32Array(16)
  const cullEye: [number, number, number] = [0, 0, 0]
  const cullCam: GpuCamera = {
    eye: cullEye,
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 1,
  }
  const telemetry: PiecesStats = {
    total: 0,
    visible: 0,
    culled: 0,
    faces: 0,
    glassPieces: 0,
    lastPrepareMs: 0,
    indirectCandidates: 0,
    indirectDraws: 0,
    directDraws: 0,
    hizActive: false,
    megaSlabFaces: 0,
    megaSlabCap: SLAB_INITIAL_FACES,
  }
  let gpuIndirectEnabled = true
  let indirectPrepared = false
  let indirectDispatched = false
  let indirectCandidateCount = 0
  let indirectSolidFaces = 0
  let indirectGlassFaces = 0
  let indirectSolidBg: GPUBindGroup | null = null
  let indirectGlassBg: GPUBindGroup | null = null
  let indirectBgVersion = -1
  let indirectBgDetailGen = -1
  let indirectBgSlabVersion = -1
  const ensureIndirectBinds = () => {
    if (
      indirectSolidBg && indirectGlassBg
      && indirectBgVersion === indirectCuller.bufferVersion
      && indirectBgDetailGen === ownBindGen
      && indirectBgSlabVersion === megaSlabVersion
    ) return
    indirectBgVersion = indirectCuller.bufferVersion
    indirectBgDetailGen = ownBindGen
    indirectBgSlabVersion = megaSlabVersion
    const dv = detailView()
    indirectSolidBg = device.createBindGroup({
      label: 'pieces-indirect-solid-bg',
      layout: indirectOwn,
      entries: [
        { binding: 0, resource: { buffer: indirectCuller.frameBuffer, offset: 0, size: PIECE_FRAME_BYTES } },
        { binding: 1, resource: { buffer: pieceMaterialsBuf } },
        { binding: 2, resource: dv },
        { binding: 3, resource: detailSampler },
        { binding: 4, resource: { buffer: indirectCuller.pieceRecsBuffer } },
        { binding: 5, resource: { buffer: megaSlab.buffer } },
        { binding: 6, resource: { buffer: indirectCuller.visibleSolidFacesBuffer } },
      ],
    })
    indirectGlassBg = device.createBindGroup({
      label: 'pieces-indirect-glass-bg',
      layout: indirectOwn,
      entries: [
        { binding: 0, resource: { buffer: indirectCuller.frameBuffer, offset: 0, size: PIECE_FRAME_BYTES } },
        { binding: 1, resource: { buffer: pieceMaterialsBuf } },
        { binding: 2, resource: dv },
        { binding: 3, resource: detailSampler },
        { binding: 4, resource: { buffer: indirectCuller.pieceRecsBuffer } },
        { binding: 5, resource: { buffer: megaSlab.buffer } },
        { binding: 6, resource: { buffer: indirectCuller.visibleGlassFacesBuffer } },
      ],
    })
  }

  /** Exact 6-plane sphere + tight world AABB frustum test matching `gpu-particles.ts` `testFrustumSphereAabb`. */
  const testFrustum6 = (
    cx: number, cy: number, cz: number, rad: number,
    minX: number, minY: number, minZ: number,
    maxX: number, maxY: number, maxZ: number,
  ): boolean => {
    for (let p = 0; p < 24; p += 4) {
      const nx = frustumPlanes[p], ny = frustumPlanes[p + 1], nz = frustumPlanes[p + 2], d = frustumPlanes[p + 3]
      if (nx * cx + ny * cy + nz * cz + d < -rad) return false
      const px = nx >= 0 ? maxX : minX
      const py = ny >= 0 ? maxY : minY
      const pz = nz >= 0 ? maxZ : minZ
      if (nx * px + ny * py + nz * pz + d < 0) return false
    }
    return true
  }

  let preparedPanes: GPUTextureView | null = null
  let preparedMirrors = true
  let preparedGlass = false
  let preparedWriteVel = false
  const prevCamEye: [number, number, number] = [0, 0, 0]
  const prevCamWrap = { eye: prevCamEye, forward: [0, 0, -1] as readonly [number, number, number], right: [1, 0, 0] as readonly [number, number, number], up: [0, 1, 0] as readonly [number, number, number], tanHalf: 1 }
  let smooth = true
  let shaped = true
  let debugView: PieceDebugView = 'beauty'
  let farCut = Infinity
  const self: Pieces = {
    detail(key, image, replace = false) {
      let layer = detailHeld.findIndex((d) => d.key === key)
      if (layer >= 0 && replace) {
        detailUpload(image, layer)
        image.close()
      } else if (layer >= 0) {
        image.close()
      }
      if (layer < 0) {
        const prevCount = detailHeld.length
        layer = prevCount
        detailHeld.push({ key })
        const old = detailTexture
        detailTexture = device.createTexture({
          label: 'pieces detail',
          size: [detailSpec.width, detailSpec.height, detailHeld.length],
          mipLevelCount: DETAIL_MIPS,
          format: detailSpec.format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | (detailSpec.compressed ? 0 : GPUTextureUsage.RENDER_ATTACHMENT),
        })
        if (prevCount > 0) {
          const enc = device.createCommandEncoder({ label: 'pieces-detail-grow' })
          for (let level = 0; level < DETAIL_MIPS; level++) {
            const mw = Math.max(1, detailSpec.width >> level)
            const mh = Math.max(1, detailSpec.height >> level)
            const cw = detailSpec.compressed ? Math.ceil(mw / detailSpec.blockW) * detailSpec.blockW : mw
            const ch = detailSpec.compressed ? Math.ceil(mh / detailSpec.blockH) * detailSpec.blockH : mh
            enc.copyTextureToTexture(
              { texture: old, mipLevel: level, origin: [0, 0, 0] },
              { texture: detailTexture, mipLevel: level, origin: [0, 0, 0] },
              [cw, ch, prevCount],
            )
          }
          device.queue.submit([enc.finish()])
        }
        detailUpload(image, layer)
        image.close()
        ownBind = bindOwn()
        ownBindGen++
        const done = device.queue.onSubmittedWorkDone?.()
        if (done) void done.then(() => old.destroy(), () => old.destroy())
        else old.destroy()
      }
      return (layer + 1) * 64
    },
    get smooth() { return smooth },
    set smooth(on: boolean) { smooth = on },
    get shaped() { return shaped },
    set shaped(on: boolean) { shaped = on },
    get debugView() { return debugView },
    set debugView(mode: PieceDebugView) { debugView = mode in DEBUG_VIEW_CODES ? mode : 'beauty' },
    get farCut() { return farCut },
    set farCut(cells: number) { farCut = cells > 0 ? cells : Infinity },
    get gpuIndirectEnabled() { return gpuIndirectEnabled },
    set gpuIndirectEnabled(on: boolean) { gpuIndirectEnabled = Boolean(on) },
    list() { return liveList },
    get count() { return liveList.length },
    get faces() { let n = 0; for (let i = 0; i < liveList.length; i++) n += facesOf(liveList[i], false).count; return n },
    stats() { return telemetry },
    add(born, share = false) {
      let made = share ? common.get(born.faces) : undefined
      if (!made) {
        // Pack BOTH transient debris and shared pieces (<= SLAB_MAX_PIECE) into the consolidated Mega Face Slab (#1495).
        made = { ...upload(born, undefined, [], true), users: 0 }
        if (share) common.set(born.faces, made)
      }
      made.users++
      const held = made
      const piece: Held = {
        born,
        pos: [born.low[0] + born.com[0], born.low[1] + born.com[1], born.low[2] + born.com[2]],
        rot: [0, 0, 0, 1],
        cell: 1,
        faces: held.faces,
        first: held.first,
        count: held.count,
        glass: held.glass,
        hasLamp: held.hasLamp,
        held,
        slot: liveList.length,
        prevPos: [born.low[0] + born.com[0], born.low[1] + born.com[1], born.low[2] + born.com[2]],
        prevRot: [0, 0, 0, 1],
        hasPrev: false,
        destroy() {
          if (!live.delete(piece)) return
          const last = liveList.pop()!
          if (last !== piece) {
            liveList[piece.slot] = last
            last.slot = piece.slot
          }
          piece.slot = -1
          cancelRefit(piece)
          if (bentJob?.piece === piece) cancelBentJob()
          releaseWornHero(piece.hero)
          piece.hero = undefined
          piece.skin = undefined
          piece.opening = undefined
          piece.cracks = undefined
          if (piece.bent) releaseBent(piece)
          if (--piece.held.users === 0) {
            release(piece.held)
            if (common.get(piece.born.faces) === piece.held) common.delete(piece.born.faces)
          }
        },
      }
      live.add(piece)
      liveList.push(piece)
      return piece
    },
    refit(p, faces, smooth, sorted) {
      const piece = p as Held
      if (!live.has(piece) || piece.held.users !== 1 || common.get(piece.born.faces) === piece.held) return
      if (piece.bent) releaseBent(piece)
      if (bentJob?.piece === piece) cancelBentJob()
      piece.born.faces = faces
      piece.born.smooth = smooth
      // The new faces are written to a buffer of their own a slab a frame (`pumpRefits`, #958); the old ones keep
      // drawing until the last byte is there. A car's smooth faces are 2 MB, which one call held for 48 ms. They come
      // sorted from the worker that made them; sorting them here took 128 ms in one frame on an Ally.
      const look = holdLook(faces, smooth, sorted)
      cancelRefit(piece)
      refitting.push({ piece, from: piece.held, look, buffer: null, at: 0 })
    },
    warm,
    prepare(to, view, sun, mirrors = true, encoder, minYCells, temporal, advanceHistory = true, ring) {
      const t0 = performance.now()
      preparedTubes = ring?.tubeLights ?? march.tubeLights.buffer
      const ringBase = ring?.append ? uniformRingCursor : 0
      indirectPrepared = false
      indirectDispatched = false
      indirectCandidateCount = 0
      indirectSolidFaces = 0
      indirectGlassFaces = 0
      if (advanceHistory) {
        drawnFrame++
        pumpRefits(pumpBent(t0))
      }
      const crashSweepMask = DEVICE === 'phone' ? 31 : 63
      const crashIdleFrames = DEVICE === 'phone' ? 120 : 600
      if ((drawnFrame & crashSweepMask) === 0 && pieceCrashGrids.size) {
        for (const [st, entry] of pieceCrashGrids) {
          if (drawnFrame - entry.seen < crashIdleFrames) continue
          if (entry.texture) {
            const oldTex = entry.texture
            const done = device.queue.onSubmittedWorkDone?.()
            if (done) void done.then(() => oldTex.destroy(), () => oldTex.destroy())
            else oldTex.destroy()
          }
          hideCrashGrid(st, entry.cpu)
          pieceCrashGrids.delete(st)
        }
      }
      const n = liveList.length
      if (!n || !pipeline || !pipelineVel || !piecesMod || !nearest || !tint || !glint || !nearestVel || !tintVel || !glintVel) {
        visibleCount = 0
        preparedGlass = false
        if (visiblePieces.length) { visiblePieces.length = 0; visibleFaces.length = 0; visibleOffsets.length = 0; visibleBinds.length = 0 }
        telemetry.total = n; telemetry.visible = 0; telemetry.culled = 0
        telemetry.faces = 0; telemetry.glassPieces = 0
        telemetry.indirectCandidates = 0; telemetry.indirectDraws = 0; telemetry.directDraws = 0
        telemetry.hizActive = false; telemetry.megaSlabFaces = megaSlab.used; telemetry.megaSlabCap = megaSlab.cap
        telemetry.lastPrepareMs = performance.now() - t0
        if (n) void warm()
        return false
      }
      preparedAlpha = format !== 'rgba16float' && to.format === 'rgba16float'
      if (preparedAlpha && !alphaPipes) alphaPipes = [
        createRenderPipeline(device, drawn(piecesMod, 'fs', undefined, false, false, true, 'rgba16float'), { warmPhase: 'first5m', allowSync: true }),
        createRenderPipeline(device, drawn(piecesMod, 'fs_near', undefined, true, false, true, 'rgba16float'), { warmPhase: 'first5m', allowSync: true }),
        createRenderPipeline(device, drawn(piecesMod, 'fs_tint', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, false, false, true, 'rgba16float'), { warmPhase: 'first5m', allowSync: true }),
        createRenderPipeline(device, drawn(piecesMod, 'fs_glint', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, false, false, true, 'rgba16float'), { warmPhase: 'first5m', allowSync: true }),
      ]
      visibleCount = 0
      preparedGlass = false
      preparedWriteVel = Boolean(temporal?.writeVelocity)
      const useGpuIndirect = Boolean(
        gpuIndirectEnabled && encoder && !preparedAlpha && advanceHistory && !ring?.append
        && indirectCuller.ready && indPipeline && indPipelineVel && indNearest && indTint && indGlint
        && indNearestVel && indTintVel && indGlintVel,
      )
      const jx = temporal?.ndcJitter[0] ?? 0
      const jy = temporal?.ndcJitter[1] ?? 0
      const aspect = to.size[0] / to.size[1]
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      const anchorX = Math.floor(ex / 64) * 64, anchorY = Math.floor(ey / 64) * 64, anchorZ = Math.floor(ez / 64) * 64
      const rx = view.right[0], ry = view.right[1], rz = view.right[2]
      const ux = view.up[0], uy = view.up[1], uz = view.up[2]
      const fx = view.forward[0], fy = view.forward[1], fz = view.forward[2]

      const prevView = temporal?.prevView ?? null
      const hasPrevCam = prevView !== null
      let prevVP: Float32Array | null = null
      if (hasPrevCam) {
        prevCamEye[0] = prevView.eye[0] - anchorX
        prevCamEye[1] = prevView.eye[1] - anchorY
        prevCamEye[2] = prevView.eye[2] - anchorZ
        prevCamWrap.forward = prevView.forward
        prevCamWrap.right = prevView.right
        prevCamWrap.up = prevView.up
        prevCamWrap.tanHalf = prevView.tanHalf
        prevVP = writeLitViewProj(prevVpScratch, prevCamWrap.eye, prevCamWrap, temporal!.prevAspect, NEAR, FAR)
      }

      // Extract 6 inward-pointing frustum planes in anchor-relative space (zero GC).
      cullEye[0] = ex - anchorX; cullEye[1] = ey - anchorY; cullEye[2] = ez - anchorZ
      cullCam.forward = view.forward; cullCam.right = view.right; cullCam.up = view.up; cullCam.tanHalf = view.tanHalf
      writeFrustumPlanesFromCamera(frustumPlanes, 0, cullCam, aspect, NEAR, FAR)
      const eye0 = cullEye[0], eye1 = cullEye[1], eye2 = cullEye[2], tanHalf = view.tanHalf
      const sun0 = sun[0], sun1 = sun[1], sun2 = sun[2]
      const smoothF = smooth ? (shaped ? 2 : 1) : 0, mirrorsF = mirrors ? 1 : 0
      const debugCode = DEBUG_VIEW_CODES[debugView] ?? 0

      if (useGpuIndirect) {
        indirectCuller.ensureCapacity(n, 0, 0)
        const ff = indirectCuller.frameF32
        const fu = indirectCuller.frameU32
        ff[0] = eye0; ff[1] = eye1; ff[2] = eye2; ff[3] = tanHalf
        ff[4] = rx; ff[5] = ry; ff[6] = rz; ff[7] = aspect
        ff[8] = ux; ff[9] = uy; ff[10] = uz; ff[11] = mirrorsF
        ff[12] = fx; ff[13] = fy; ff[14] = fz; ff[15] = hasPrevCam ? 1 : 0
        ff[16] = sun0; ff[17] = sun1; ff[18] = sun2; ff[19] = 0
        ff[20] = jx; ff[21] = jy; ff[22] = debugCode; ff[23] = 0 // hizEnabled set in dispatchCull
        fu[24] = 1; fu[25] = 1; fu[26] = 0; fu[27] = 0 // hizDims + candidateCount
        const curVP = writeLitViewProj(curVpScratch, cullEye, cullCam, aspect, NEAR, FAR)
        ff.set(curVP, 28)
        if (prevVP) ff.set(prevVP, 44)
        else ff.fill(0, 44, 60)
        ff.set(frustumPlanes, 60)
      }

      ensureUniformCap(ringBase + n)
      const f = uniformF32, i32 = uniformI32
      const rf = useGpuIndirect ? indirectCuller.pieceRecsF32() : uniformF32
      const ri = useGpuIndirect ? indirectCuller.pieceRecsI32() : uniformI32
      const ru = useGpuIndirect ? indirectCuller.pieceRecsU32() : null

      let activeTotal = 0
      let culled = 0
      let drawnFaces = 0
      let glassPieces = 0

      const sweepBent = DEVICE === 'phone' && minYCells === undefined
      const phoneBentIdleMs = 1_500
      for (let idx = 0; idx < n; idx++) {
        const piece = liveList[idx]
        // A piece of no size or no faces is not drawn: a living thing's own cells while it wears a finer look (living.ts), or what is held out of sight.
        if (!piece.cell || !piece.count || piece.meshDrawn) {
          if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= phoneBentIdleMs) releaseBent(piece)
          continue
        }
        if (minYCells !== undefined && piece.pos[1] < minYCells) {
          culled++
          continue
        }
        if (farCut !== Infinity) {
          const fdx = piece.pos[0] - ex, fdy = piece.pos[1] - ey, fdz = piece.pos[2] - ez
          if (fdx * fdx + fdy * fdy + fdz * fdz > farCut * farCut) {
            if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= phoneBentIdleMs) releaseBent(piece)
            culled++
            continue
          }
        }
        activeTotal++
        const [x, y, z, w] = piece.rot, b = piece.born, cell = piece.cell
        const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
        const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
        const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
        // Anchor-relative bounding sphere + tight rotated-OBB AABB bounds.
        const midX = b.size[0] * 0.5, midY = b.size[1] * 0.5, midZ = b.size[2] * 0.5
        const deformPad = piece.deform?.impactCount ? 2.0 : 0.0
        const hx = midX * cell + deformPad, hy = midY * cell + deformPad, hz = midZ * cell + deformPad
        const ox = (midX - b.com[0]) * cell, oy = (midY - b.com[1]) * cell, oz = (midZ - b.com[2]) * cell
        const cx = piece.pos[0] + m00 * ox + m01 * oy + m02 * oz - anchorX
        const cy = piece.pos[1] + m10 * ox + m11 * oy + m12 * oz - anchorY
        const cz = piece.pos[2] + m20 * ox + m21 * oy + m22 * oz - anchorZ
        const exA = Math.abs(m00) * hx + Math.abs(m01) * hy + Math.abs(m02) * hz
        const eyA = Math.abs(m10) * hx + Math.abs(m11) * hy + Math.abs(m12) * hz
        const ezA = Math.abs(m20) * hx + Math.abs(m21) * hy + Math.abs(m22) * hz
        const minX = cx - exA, minY = cy - eyA, minZ = cz - ezA
        const maxX = cx + exA, maxY = cy + eyA, maxZ = cz + ezA
        const rad = Math.hypot(hx, hy, hz)

        if (!testFrustum6(cx, cy, cz, rad, minX, minY, minZ, maxX, maxY, maxZ)) {
          if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= phoneBentIdleMs) releaseBent(piece)
          culled++
          continue
        }
        // Render-scale-independent angular size cull (#957): skip non-emissive pieces whose entire bounding sphere
        // projects to < 0.4% of viewport height (~2.9 px at 720p), or heavy fine-voxel pieces (< 1.2%, ~8.6 px at 720p).
        const depthAlong = (cx - eye0) * fx + (cy - eye1) * fy + (cz - eye2) * fz
        if (depthAlong > rad && !piece.ghost && !piece.hasLamp && !(piece.lamps && piece.lamps.length > 0)) {
          const ang = rad / (depthAlong * tanHalf)
          if (ang < 0.004 || (cell < 0.9 && piece.count > 2000 && ang < 0.012)) {
            if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= phoneBentIdleMs) releaseBent(piece)
            culled++
            continue
          }
        }

        const crash = piece.deform?.impactCount ? pieceCrashFor(piece.deform, !piece.hero) : null
        const faces = facesOf(piece, advanceHistory, t0)
        const inMegaSlab = (faces === piece ? piece.held.slab : faces.slab) === megaSlab

        // GPU-driven indirect path (#1495): mega-slab standard pieces batch into `PieceRec` and are Hi-Z occluded +
        // expanded on GPU into 1 `drawIndirect` call (capped at 65,535 pieces to stay within WebGPU's 1D workgroup limit).
        if (useGpuIndirect && ru && inMegaSlab && !crash && !piece.ghost && faces.count > 0 && indirectCandidateCount < 65_535) {
          const distSq = (cx - eye0) * (cx - eye0) + (cy - eye1) * (cy - eye1) + (cz - eye2) * (cz - eye2)
          const opaqueCut = 260 + rad
          const opaqueGlass = mirrors && faces.glass > 0 && cell >= 1 && distSq > opaqueCut * opaqueCut
          const solidCnt = opaqueGlass ? faces.count : faces.count - faces.glass
          const glassCnt = opaqueGlass ? 0 : faces.glass
          if (glassCnt > 0) { preparedGlass = true; glassPieces++ }
          indirectSolidFaces += solidCnt
          indirectGlassFaces += glassCnt
          drawnFaces += faces.count

          const o = indirectCandidateCount * PIECE_REC_WORDS
          const lamps = piece.lamps
          rf[o + PREC_POS_CELL] = piece.pos[0] - anchorX
          rf[o + PREC_POS_CELL + 1] = piece.pos[1] - anchorY
          rf[o + PREC_POS_CELL + 2] = piece.pos[2] - anchorZ
          rf[o + PREC_POS_CELL + 3] = cell
          rf[o + PREC_COM_BRAKE] = b.com[0]; rf[o + PREC_COM_BRAKE + 1] = b.com[1]; rf[o + PREC_COM_BRAKE + 2] = b.com[2]
          rf[o + PREC_COM_BRAKE + 3] = lamps ? lamps[0] : 0
          rf[o + PREC_C0_REV] = m00; rf[o + PREC_C0_REV + 1] = m10; rf[o + PREC_C0_REV + 2] = m20
          rf[o + PREC_C0_REV + 3] = lamps ? lamps[1] : 0
          rf[o + PREC_C1_HEAD] = m01; rf[o + PREC_C1_HEAD + 1] = m11; rf[o + PREC_C1_HEAD + 2] = m21
          rf[o + PREC_C1_HEAD + 3] = lamps ? lamps[2] : 0
          rf[o + PREC_C2_AXIS] = m02; rf[o + PREC_C2_AXIS + 1] = m12; rf[o + PREC_C2_AXIS + 2] = m22
          rf[o + PREC_C2_AXIS + 3] = lamps ? lamps[3] : 0
          ri[o + PREC_CELLS_GHOST] = b.low[0]; ri[o + PREC_CELLS_GHOST + 1] = b.low[1]; ri[o + PREC_CELLS_GHOST + 2] = b.low[2]
          ri[o + PREC_CELLS_GHOST + 3] = debugCode << 1
          rf[o + PREC_MID_FRONT] = midX; rf[o + PREC_MID_FRONT + 1] = midY; rf[o + PREC_MID_FRONT + 2] = midZ
          rf[o + PREC_MID_FRONT + 3] = (piece.deform?.front ?? 0) >= 2 ? 1 : 0
          const gc = piece.deform?.glassCrack
          const maxGlassCrack = gc ? Math.max(gc[0], gc[1], gc[2], gc[3]) : 0
          rf[o + PREC_SMOOTH_DETAIL] = piece.born.smooth ? smoothF || -1 : 0
          rf[o + PREC_SMOOTH_DETAIL + 1] = piece.detail ?? 0
          rf[o + PREC_SMOOTH_DETAIL + 2] = piece.deform?.health ?? 1
          rf[o + PREC_SMOOTH_DETAIL + 3] = maxGlassCrack
          const lm = piece.lampMask
          if (lm) { rf[o + PREC_LAMP_MASK] = lm[0]; rf[o + PREC_LAMP_MASK + 1] = lm[1]; rf[o + PREC_LAMP_MASK + 2] = lm[2]; rf[o + PREC_LAMP_MASK + 3] = lm[3] }
          else { rf[o + PREC_LAMP_MASK] = 1; rf[o + PREC_LAMP_MASK + 1] = 1; rf[o + PREC_LAMP_MASK + 2] = 1; rf[o + PREC_LAMP_MASK + 3] = 1 }
          const toOff = piece.texOffset
          if (toOff) { rf[o + PREC_TEX_OFF_CHAR] = toOff[0]; rf[o + PREC_TEX_OFF_CHAR + 1] = toOff[1]; rf[o + PREC_TEX_OFF_CHAR + 2] = toOff[2] }
          else { rf[o + PREC_TEX_OFF_CHAR] = 0; rf[o + PREC_TEX_OFF_CHAR + 1] = 0; rf[o + PREC_TEX_OFF_CHAR + 2] = 0 }
          rf[o + PREC_TEX_OFF_CHAR + 3] = piece.charred ?? 0
          const ds = piece.detailSpan
          if (ds) { rf[o + PREC_DETAIL_SPAN] = ds[0]; rf[o + PREC_DETAIL_SPAN + 1] = ds[1]; rf[o + PREC_DETAIL_SPAN + 2] = ds[2] }
          else { rf[o + PREC_DETAIL_SPAN] = 0; rf[o + PREC_DETAIL_SPAN + 1] = 0; rf[o + PREC_DETAIL_SPAN + 2] = 0 }
          rf[o + PREC_DETAIL_SPAN + 3] = piece.croppedDetail ? 1 : 0
          const cracks = piece.cracks
          for (let k = 0; k < 4; k++) {
            const c = cracks?.[k], strength = gc ? gc[k] : 0, co = o + PREC_CRACKS + k * 4
            if (c && strength > 0) { rf[co] = c[0]; rf[co + 1] = c[1]; rf[co + 2] = c[2]; rf[co + 3] = strength }
            else { rf[co] = 0; rf[co + 1] = 0; rf[co + 2] = 0; rf[co + 3] = 0 }
          }
          const pdx = piece.pos[0] - piece.prevPos[0], pdy = piece.pos[1] - piece.prevPos[1], pdz = piece.pos[2] - piece.prevPos[2]
          const objValid = piece.hasPrev && (pdx * pdx + pdy * pdy + pdz * pdz) <= 200 * 200
          const [pxq, pyq, pzq, pwq] = piece.prevRot
          const objMoved = objValid && (pdx !== 0 || pdy !== 0 || pdz !== 0 || x !== pxq || y !== pyq || z !== pzq || w !== pwq)
          rf[o + PREC_PREV_POS_HAS] = piece.prevPos[0] - anchorX
          rf[o + PREC_PREV_POS_HAS + 1] = piece.prevPos[1] - anchorY
          rf[o + PREC_PREV_POS_HAS + 2] = piece.prevPos[2] - anchorZ
          rf[o + PREC_PREV_POS_HAS + 3] = objValid ? (objMoved ? 2 : 1) : 0
          rf[o + PREC_PREV_C0] = 1 - 2 * (pyq * pyq + pzq * pzq); rf[o + PREC_PREV_C0 + 1] = 2 * (pxq * pyq + pzq * pwq); rf[o + PREC_PREV_C0 + 2] = 2 * (pxq * pzq - pyq * pwq); rf[o + PREC_PREV_C0 + 3] = 0
          rf[o + PREC_PREV_C1] = 2 * (pxq * pyq - pzq * pwq); rf[o + PREC_PREV_C1 + 1] = 1 - 2 * (pxq * pxq + pzq * pzq); rf[o + PREC_PREV_C1 + 2] = 2 * (pyq * pzq + pxq * pwq); rf[o + PREC_PREV_C1 + 3] = 0
          rf[o + PREC_PREV_C2] = 2 * (pxq * pzq + pyq * pwq); rf[o + PREC_PREV_C2 + 1] = 2 * (pyq * pzq - pxq * pwq); rf[o + PREC_PREV_C2 + 2] = 1 - 2 * (pxq * pxq + pyq * pyq); rf[o + PREC_PREV_C2 + 3] = 0
          rf[o + PREC_CENTER_RADIUS] = cx; rf[o + PREC_CENTER_RADIUS + 1] = cy; rf[o + PREC_CENTER_RADIUS + 2] = cz; rf[o + PREC_CENTER_RADIUS + 3] = rad
          rf[o + PREC_AABB_MIN] = minX; rf[o + PREC_AABB_MIN + 1] = minY; rf[o + PREC_AABB_MIN + 2] = minZ; rf[o + PREC_AABB_MIN + 3] = 0
          rf[o + PREC_AABB_MAX] = maxX; rf[o + PREC_AABB_MAX + 1] = maxY; rf[o + PREC_AABB_MAX + 2] = maxZ; rf[o + PREC_AABB_MAX + 3] = 0
          const skipAng = piece.hasLamp || (lamps !== undefined && lamps.length > 0)
          ru[o + PREC_FACE_SPAN] = faces.first >>> 0
          ru[o + PREC_FACE_SPAN + 1] = (faces.count - faces.glass) >>> 0
          ru[o + PREC_FACE_SPAN + 2] = faces.glass >>> 0
          ru[o + PREC_FACE_SPAN + 3] = (opaqueGlass ? PREC_FLAG_OPAQUE_GLASS : 0) | (skipAng ? PREC_FLAG_SKIP_ANG_CULL : 0)
          indirectCandidateCount++
          continue
        }

        const base = visibleCount * uniformFloats
        const lamps = piece.lamps
        f[base + 0] = eye0; f[base + 1] = eye1; f[base + 2] = eye2; f[base + 3] = tanHalf
        f[base + 4] = rx; f[base + 5] = ry; f[base + 6] = rz; f[base + 7] = aspect
        f[base + 8] = ux; f[base + 9] = uy; f[base + 10] = uz; f[base + 11] = midX
        f[base + 12] = fx; f[base + 13] = fy; f[base + 14] = fz; f[base + 15] = midY
        f[base + 16] = sun0; f[base + 17] = sun1; f[base + 18] = sun2; f[base + 19] = midZ
        f[base + 20] = piece.pos[0] - anchorX
        f[base + 21] = piece.pos[1] - anchorY
        f[base + 22] = piece.pos[2] - anchorZ
        f[base + 23] = cell
        i32[base + 24] = b.low[0]; i32[base + 25] = b.low[1]; i32[base + 26] = b.low[2]
        i32[base + 27] = (piece.ghost ? 1 : 0) | (debugCode << 1)
        f[base + 28] = b.com[0]; f[base + 29] = b.com[1]; f[base + 30] = b.com[2]
        f[base + 31] = lamps ? lamps[0] : 0
        // The turn as a matrix, a column at a time.
        f[base + 32] = m00; f[base + 33] = m10; f[base + 34] = m20; f[base + 35] = lamps ? lamps[1] : 0
        f[base + 36] = m01; f[base + 37] = m11; f[base + 38] = m21; f[base + 39] = lamps ? lamps[2] : 0
        f[base + 40] = m02; f[base + 41] = m12; f[base + 42] = m22; f[base + 43] = lamps ? lamps[3] : 0
        // (Smooth only once its smooth words have come: until then every face of it is as it was cut.)
        f[base + 44] = piece.born.smooth ? smoothF || -1 : 0
        f[base + 45] = mirrorsF
        f[base + 46] = (piece.deform?.front ?? 0) >= 2 ? 1 : 0
        f[base + 47] = piece.detail ?? 0
        const gc = piece.deform?.glassCrack
        const maxGlassCrack = gc ? Math.max(gc[0], gc[1], gc[2], gc[3]) : 0
        f[base + CRASH_INFO_AT] = crash?.texel ?? 1
        f[base + CRASH_INFO_AT + 1] = crash ? 1 : 0
        f[base + CRASH_INFO_AT + 2] = piece.deform?.health ?? 1
        f[base + CRASH_INFO_AT + 3] = maxGlassCrack
        const cracks = piece.cracks
        for (let k = 0; k < 4; k++) {
          const c = cracks?.[k], strength = gc ? gc[k] : 0, o = base + CRACKS_AT + k * 4
          if (c && strength > 0) { f[o] = c[0]; f[o + 1] = c[1]; f[o + 2] = c[2]; f[o + 3] = strength }
          else { f[o] = 0; f[o + 1] = 0; f[o + 2] = 0; f[o + 3] = 0 }
        }
        const lm = piece.lampMask, lo = base + LAMP_MASK_AT
        if (lm) { f[lo] = lm[0]; f[lo + 1] = lm[1]; f[lo + 2] = lm[2]; f[lo + 3] = lm[3] }
        else { f[lo] = 1; f[lo + 1] = 1; f[lo + 2] = 1; f[lo + 3] = 1 }
        const toOff = piece.texOffset, xo = base + TEX_OFF_CHAR_AT
        if (toOff) { f[xo] = toOff[0]; f[xo + 1] = toOff[1]; f[xo + 2] = toOff[2] }
        else { f[xo] = 0; f[xo + 1] = 0; f[xo + 2] = 0 }
        f[xo + 3] = piece.charred ?? 0
        const ds = piece.detailSpan, so = base + DETAIL_SPAN_AT
        if (ds) { f[so] = ds[0]; f[so + 1] = ds[1]; f[so + 2] = ds[2] }
        else { f[so] = 0; f[so + 1] = 0; f[so + 2] = 0 }
        f[so + 3] = piece.croppedDetail ? 1 : 0
        const tOff = base + TEMPORAL_AT
        const pdx = piece.pos[0] - piece.prevPos[0], pdy = piece.pos[1] - piece.prevPos[1], pdz = piece.pos[2] - piece.prevPos[2]
        const objValid = piece.hasPrev && (pdx * pdx + pdy * pdy + pdz * pdz) <= 200 * 200
        const [pxq, pyq, pzq, pwq] = piece.prevRot
        const objMoved = objValid && (pdx !== 0 || pdy !== 0 || pdz !== 0 || x !== pxq || y !== pyq || z !== pzq || w !== pwq)
        const pm00 = 1 - 2 * (pyq * pyq + pzq * pzq), pm10 = 2 * (pxq * pyq + pzq * pwq), pm20 = 2 * (pxq * pzq - pyq * pwq)
        const pm01 = 2 * (pxq * pyq - pzq * pwq), pm11 = 1 - 2 * (pxq * pxq + pzq * pzq), pm21 = 2 * (pyq * pzq + pxq * pwq)
        const pm02 = 2 * (pxq * pzq + pyq * pwq), pm12 = 2 * (pyq * pzq - pxq * pwq), pm22 = 1 - 2 * (pxq * pxq + pyq * pyq)
        f[tOff + 0] = piece.prevPos[0] - anchorX; f[tOff + 1] = piece.prevPos[1] - anchorY; f[tOff + 2] = piece.prevPos[2] - anchorZ; f[tOff + 3] = objValid ? (objMoved ? 2 : 1) : 0
        f[tOff + 4] = pm00; f[tOff + 5] = pm10; f[tOff + 6] = pm20; f[tOff + 7] = jx
        f[tOff + 8] = pm01; f[tOff + 9] = pm11; f[tOff + 10] = pm21; f[tOff + 11] = jy
        f[tOff + 12] = pm02; f[tOff + 13] = pm12; f[tOff + 14] = pm22; f[tOff + 15] = hasPrevCam ? 1 : 0
        if (prevVP) f.set(prevVP, tOff + 16)
        else f.fill(0, tOff + 16, tOff + 32)
        // Far coarse voxel pieces (near edge > 26 m, matching HERO_LOD1_DIST = 260, cell >= 1, non-ghost) draw glass
        // faces opaque in the single solid pass (#957) instead of 3 separate transparent glass passes, matching distant
        // hero cars' `opaqueGlass` rule while keeping smooth curved fine windows (#262) on the unculled glass pipeline.
        const distSq = (cx - eye0) * (cx - eye0) + (cy - eye1) * (cy - eye1) + (cz - eye2) * (cz - eye2)
        const opaqueCut = 260 + rad
        const opaqueGlass = mirrors && faces.glass > 0 && cell >= 1 && !piece.ghost && distSq > opaqueCut * opaqueCut
        if (faces.glass && !opaqueGlass) { preparedGlass = true; glassPieces++ }
        drawnFaces += faces.count
        visiblePieces[visibleCount] = piece
        visibleFaces[visibleCount] = faces
        visibleOffsets[visibleCount] = (ringBase + visibleCount) * uniformStride
        visibleBinds[visibleCount] = crash?.bind ?? ownBind
        visibleOpaqueGlass[visibleCount] = opaqueGlass
        visibleCount++
      }
      // On phones, cap live `piece.bent` GPU buffers to at most 4 by evicting the oldest non-current entries (#544).
      if (sweepBent && (drawnFrame & 15) === 0) {
        const PHONE_MAX_BENT = 4
        let bentCount = 0
        for (let idx = 0; idx < n; idx++) if (liveList[idx].bent) bentCount++
        while (bentCount > PHONE_MAX_BENT) {
          let victim: Held | null = null
          for (let idx = 0; idx < n; idx++) {
            const p = liveList[idx]
            if (!p.bent || p.bent.usedAt === t0) continue
            if (!victim || p.bent.usedAt < victim.bent!.usedAt) victim = p
          }
          if (!victim) break
          releaseBent(victim)
          bentCount--
        }
      }
      // Clear trailing slots so destroyed pieces and their `skin`/mesh buffers are never pinned across frames (#544).
      if (visiblePieces.length > visibleCount) {
        visiblePieces.length = visibleCount
        visibleFaces.length = visibleCount
        visibleOffsets.length = visibleCount
        visibleBinds.length = visibleCount
        visibleOpaqueGlass.length = visibleCount
      }

      if (visibleCount > 0) {
        device.queue.writeBuffer(uniformBuf, ringBase * uniformStride, uniformStage, 0, visibleCount * uniformStride)
      }
      uniformRingCursor = ringBase + visibleCount

      if (useGpuIndirect && indirectCandidateCount > 0) {
        indirectCuller.ensureCapacity(indirectCandidateCount, indirectSolidFaces, indirectGlassFaces)
        indirectCuller.frameU32[27] = indirectCandidateCount >>> 0
        indirectPrepared = true
      }

      telemetry.total = activeTotal
      telemetry.visible = visibleCount + indirectCandidateCount
      telemetry.culled = culled
      telemetry.faces = drawnFaces
      telemetry.glassPieces = glassPieces
      telemetry.indirectCandidates = indirectCandidateCount
      telemetry.indirectDraws = 0
      telemetry.directDraws = visibleCount
      telemetry.hizActive = false
      telemetry.megaSlabFaces = megaSlab.used
      telemetry.megaSlabCap = megaSlab.cap
      telemetry.lastPrepareMs = performance.now() - t0

      if (advanceHistory) for (let idx = 0; idx < n; idx++) {
        const piece = liveList[idx]
        if (!piece.cell || !piece.count || piece.meshDrawn) { piece.hasPrev = false; continue }
        piece.prevPos[0] = piece.pos[0]; piece.prevPos[1] = piece.pos[1]; piece.prevPos[2] = piece.pos[2]
        piece.prevRot[0] = piece.rot[0]; piece.prevRot[1] = piece.rot[1]; piece.prevRot[2] = piece.rot[2]; piece.prevRot[3] = piece.rot[3]
        piece.hasPrev = true
      }

      if (!visibleCount && !indirectCandidateCount) return false
      preparedPanes = march.panes(to.allocSize ?? to.size)
      preparedMirrors = mirrors
      return true
    },
    dispatchCull(encoder, hiz = null) {
      if (!indirectPrepared || indirectCandidateCount <= 0) return false
      const ff = indirectCuller.frameF32
      const fu = indirectCuller.frameU32
      if (hiz) {
        ff[23] = 1
        fu[24] = hiz.width >>> 0
        fu[25] = hiz.height >>> 0
        fu[26] = hiz.maxMip >>> 0
      } else {
        ff[23] = 0
        fu[24] = 1; fu[25] = 1; fu[26] = 0
      }
      fu[27] = indirectCandidateCount >>> 0
      indirectCuller.upload(indirectCandidateCount)
      const ran = indirectCuller.dispatch(encoder, indirectCandidateCount, indirectGlassFaces > 0, hiz)
      indirectDispatched = ran
      telemetry.hizActive = Boolean(ran && hiz)
      if (ran) ensureIndirectBinds()
      return ran
    },
    get hasGlass() { return preparedGlass },
    record(pass) {
      if ((!visibleCount && !indirectDispatched) || !preparedPanes) return
      if (!pipeline || !pipelineVel) return
      let indDraws = 0
      let dirDraws = 0
      const litBg = litFor(preparedPanes)
      pass.setBindGroup(1, litBg)
      if (indirectDispatched && indirectSolidFaces > 0 && indirectSolidBg && indPipeline && indPipelineVel) {
        pass.setPipeline(preparedWriteVel ? indPipelineVel : indPipeline)
        pass.setBindGroup(0, indirectSolidBg)
        pass.drawIndirect(indirectCuller.solidDrawArgsBuffer, 0)
        indDraws++
      }
      if (visibleCount > 0) {
        const solidPipe = preparedAlpha && alphaPipes ? alphaPipes[0] : preparedWriteVel ? pipelineVel : pipeline
        let activePipe: GPURenderPipeline = solidPipe
        pass.setPipeline(activePipe)
        let boundVbo: GPUBuffer | null = null
        for (let i = 0; i < visibleCount; i++) {
          const faces = visibleFaces[i], opaqueGlass = visibleOpaqueGlass[i]
          const count = opaqueGlass ? faces.count : faces.count - faces.glass
          if (count > 0) {
            const wantPipe = visiblePieces[i].ghost ? (ensureGhostPipe(preparedWriteVel, preparedAlpha) ?? solidPipe) : solidPipe
            if (wantPipe !== activePipe) { pass.setPipeline(wantPipe); activePipe = wantPipe }
            pass.setBindGroup(0, visibleBinds[i], [visibleOffsets[i]])
            if (faces.faces !== boundVbo) {
              pass.setVertexBuffer(0, faces.faces)
              boundVbo = faces.faces
            }
            pass.draw(4, count, 0, faces.first)
            dirDraws++
          }
        }
      }
      telemetry.indirectDraws = indDraws
      telemetry.directDraws = dirDraws
    },
    recordGlass(pass) {
      if ((!visibleCount && !indirectDispatched) || !preparedPanes) return
      // The glass of those that have any: its nearest pane's depth, what is behind it tinted, then what it adds of
      // itself. With mirrors off it is still seen through (#74): a pale face there was a car's every window opaque
      // from its own seat.
      if (preparedGlass && nearest && tint && glint && nearestVel && tintVel && glintVel) {
        pass.setBindGroup(1, litFor(preparedPanes))
        if (indirectDispatched && indirectGlassFaces > 0 && indirectGlassBg && indNearest && indTint && indGlint && indNearestVel && indTintVel && indGlintVel) {
          const indPipes = preparedWriteVel
            ? (preparedMirrors ? [indNearestVel, indTintVel, indGlintVel] : [indNearestVel, indTintVel])
            : (preparedMirrors ? [indNearest, indTint, indGlint] : [indNearest, indTint])
          pass.setBindGroup(0, indirectGlassBg)
          for (let pi = 0; pi < indPipes.length; pi++) {
            pass.setPipeline(indPipes[pi])
            pass.drawIndirect(indirectCuller.glassDrawArgsBuffer, 0)
            telemetry.indirectDraws++
          }
        }
        if (visibleCount > 0) {
          const pipes = preparedAlpha && alphaPipes ? alphaPipes.slice(1, preparedMirrors ? 4 : 3) : preparedWriteVel
            ? (preparedMirrors ? [nearestVel, tintVel, glintVel] : [nearestVel, tintVel])
            : (preparedMirrors ? [nearest, tint, glint] : [nearest, tint])
          for (const panes of pipes) {
            pass.setPipeline(panes)
            let boundVbo: GPUBuffer | null = null
            for (let i = 0; i < visibleCount; i++) {
              const faces = visibleFaces[i]
              if (!faces.glass || visibleOpaqueGlass[i]) continue
              pass.setBindGroup(0, visibleBinds[i], [visibleOffsets[i]])
              if (faces.faces !== boundVbo) {
                pass.setVertexBuffer(0, faces.faces)
                boundVbo = faces.faces
              }
              pass.draw(4, faces.glass, 0, faces.first + faces.count - faces.glass)
              telemetry.directDraws++
            }
          }
        }
      }
    },
    probeSolid(pass, queryBuf, outBuf, depthView) {
      if (!visibleCount || !preparedPanes) return
      ensureProbePipelines()
      if (!probeBgl2 || !probeSolidPipe) return
      const bg2 = device.createBindGroup({
        layout: probeBgl2,
        entries: [
          { binding: 0, resource: { buffer: queryBuf } },
          { binding: 1, resource: { buffer: outBuf } },
          { binding: 2, resource: depthView },
        ],
      })
      pass.setPipeline(probeSolidPipe)
      pass.setBindGroup(1, litFor(preparedPanes))
      pass.setBindGroup(2, bg2)
      let boundVbo: GPUBuffer | null = null
      for (let i = 0; i < visibleCount; i++) {
        const faces = visibleFaces[i], solid = visibleOpaqueGlass[i] ? faces.count : faces.count - faces.glass
        if (solid > 0) {
          pass.setBindGroup(0, visibleBinds[i], [visibleOffsets[i]])
          if (faces.faces !== boundVbo) {
            pass.setVertexBuffer(0, faces.faces)
            boundVbo = faces.faces
          }
          pass.draw(4, solid, 0, faces.first)
        }
      }
    },
    probeGlass(pass, queryBuf, outBuf, depthView) {
      if (!visibleCount || !preparedPanes || !preparedGlass) return
      ensureProbePipelines()
      if (!probeBgl2 || !probeGlassPipe) return
      const bg2 = device.createBindGroup({
        layout: probeBgl2,
        entries: [
          { binding: 0, resource: { buffer: queryBuf } },
          { binding: 1, resource: { buffer: outBuf } },
          { binding: 2, resource: depthView },
        ],
      })
      pass.setPipeline(probeGlassPipe)
      pass.setBindGroup(1, litFor(preparedPanes))
      pass.setBindGroup(2, bg2)
      let boundVbo: GPUBuffer | null = null
      for (let i = 0; i < visibleCount; i++) {
        const faces = visibleFaces[i]
        if (!faces.glass || visibleOpaqueGlass[i]) continue
        pass.setBindGroup(0, visibleBinds[i], [visibleOffsets[i]])
        if (faces.faces !== boundVbo) {
          pass.setVertexBuffer(0, faces.faces)
          boundVbo = faces.faces
        }
        pass.draw(4, faces.glass, 0, faces.first + faces.count - faces.glass)
      }
    },
    draw(encoder, to, view, sun, timing, mirrors = true, sharedPass) {
      const ready = self.prepare(to, view, sun, mirrors, sharedPass ? undefined : encoder)
      if (!ready && !(timing && liveList.length)) return
      if (ready && !sharedPass && indirectPrepared && !indirectDispatched) {
        self.dispatchCull(encoder, null)
      }
      if (sharedPass && !timing) { if (ready) { self.record(sharedPass); self.recordGlass(sharedPass) } return }
      const pass = encoder.beginRenderPass({
        label: 'pieces',
        colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
        ...(timing ? { timestampWrites: timing } : {}),
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      if (ready) { self.record(pass); self.recordGlass(pass) }
      pass.end()
    },
    emitLights(sink) {
      const n = liveList.length
      if (!n || sink.dark <= 0.02) return
      const darkScale = Math.min(1, sink.dark * 1.35)
      const isLow = sink.quality === 'low'
      const maxReach = sink.quality === 'high' ? 1050 : sink.quality === 'medium' ? 750 : 450
      const maxReach2 = maxReach * maxReach
      for (let pIdx = 0; pIdx < n; pIdx++) {
        const piece = liveList[pIdx]
        if (!piece.hasLamp || piece.unlit || !piece.cell || !piece.count || piece.ghost) continue
        // Vehicles with dynamic `piece.lamps` are emitted explicitly with full dual-lobe optics by street.ts / living.ts.
        if (piece.lamps && piece.lamps[3] !== 0) continue
        const dx0 = piece.pos[0] - sink.eyeX, dy0 = piece.pos[1] - sink.eyeY, dz0 = piece.pos[2] - sink.eyeZ
        if (dx0 * dx0 + dy0 * dy0 + dz0 * dz0 > maxReach2) continue
        const emitters = emittersOf(piece.born)
        if (!emitters.length) continue
        const [x, y, z, w] = piece.rot, b = piece.born, cell = piece.cell
        const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
        const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
        const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
        const cell2 = cell * cell
        const px0 = piece.pos[0], py0 = piece.pos[1], pz0 = piece.pos[2]
        const com0 = b.com[0], com1 = b.com[1], com2 = b.com[2]
        for (let i = 0; i < emitters.length; i++) {
          const e = emitters[i]
          const areaW = e.area * cell2
          // On Low preset, skip small accent beacons (e.g. spinning LiDAR domes) to preserve budget for headlights/street lamps.
          if (isLow && areaW < 12) continue
          const ox = (e.lx - com0) * cell, oy = (e.ly - com1) * cell, oz = (e.lz - com2) * cell
          const wx = px0 + m00 * ox + m01 * oy + m02 * oz
          const wy = py0 + m10 * ox + m11 * oy + m12 * oz
          const wz = pz0 + m20 * ox + m21 * oy + m22 * oz
          const rad = Math.sqrt(Math.max(areaW, 0.5))
          // Small warm decorative bulbs (plaza festoon string lights, pergola bulbs) emit gentle cozy pools
          // rather than stacking 10+ full-strength point lights that wash out entire courtyards at night.
          const isSmallDecorative = !e.vivid && areaW < 6
          const basePower = isSmallDecorative
            ? 0.42 + Math.min(0.68, areaW * 0.12)
            : Math.min(2.35, Math.max(1.45, 1.35 + Math.log2(1 + areaW) * 0.26))
          const power = basePower * darkScale
          const cr = e.r * power, cg = e.g * power, cb = e.b * power
          if (e.directional) {
            let dnx = m00 * e.nx + m01 * e.ny + m02 * e.nz
            let dny = m10 * e.nx + m11 * e.ny + m12 * e.nz
            let dnz = m20 * e.nx + m21 * e.ny + m22 * e.nz
            // Horizontally aimed directional lamps (traffic signals, rotating LiDAR apertures, signs) tilt gently downward so
            // their cone splashes naturally onto crosswalks, car hoods, and pedestrians below.
            const horiz = Math.abs(dny) < 0.35
            if (horiz) dny -= 0.22
            const range = Math.min(210, Math.max(78, (horiz && e.vivid ? 95 : 58) + rad * 24))
            const dHalf = range * 0.34
            const cosOuter = horiz ? (areaW < 3 ? 0.42 : 0.14) : -0.05
            const cosInner = horiz ? (areaW < 3 ? 0.88 : 0.72) : 0.58
            const prio = areaW >= 18 ? 60 : e.vivid ? 52 : 46
            sink.addSpot(wx, wy, wz, dnx, dny, dnz, cr, cg, cb, range, dHalf, cosOuter, cosInner, 0.25, 0.0, 1.05, prio, LIGHT_EXTRA)
          } else {
            // Omnidirectional emitters (spinning robotaxi LiDAR dome rings, active charging bay halos, glowing orbs/lanterns).
            const range = isSmallDecorative
              ? Math.min(72, Math.max(36, 32 + rad * 14))
              : Math.min(145, Math.max(68, 52 + rad * 18))
            const dHalf = range * (isSmallDecorative ? 0.28 : 0.33)
            const prio = e.vivid ? 54 : isSmallDecorative ? 32 : 48
            sink.addPoint(wx, wy, wz, cr, cg, cb, range, dHalf, isSmallDecorative ? 0.65 : 1.0, prio, LIGHT_EXTRA)
          }
        }
      }
    },
    castShadows(shadows, view) {
      shadowHeroCount = 0
      shadowActiveTarget = shadows
      const n = liveList.length
      if (!n) {
        if (shadowHeroPieces.length) { shadowHeroPieces.length = 0; shadowHeroFaces.length = 0 }
        return false
      }
      const c0R = shadows.cascadeRadii[0]
      const c1R = shadows.cascadeRadii[1]
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      let heroFaceTotal = 0

      for (let idx = 0; idx < n; idx++) {
        const piece = liveList[idx]
        // Mesh-drawn cars (`piece.hero` HMS1 and `piece.meshDrawn` HSK1) cast shadows from their LOD poly meshes
        // via HeroRenderer / HuskStreet instead of voxel `drawPieceFaces` or proxy boxes (#1141).
        if (!piece.cell || !piece.count || piece.ghost || piece.meshDrawn || piece.hero) continue
        const [x, y, z, w] = piece.rot, b = piece.born, cell = piece.cell
        const midX = b.size[0] * 0.5, midY = b.size[1] * 0.5, midZ = b.size[2] * 0.5
        const hx = midX * cell, hy = midY * cell, hz = midZ * cell
        const rad = Math.hypot(hx, hy, hz)
        if (rad < 0.8) continue
        // Fast coarse reject before computing the 3x3 rotation matrix (debris far outside Cascade 1 skips work).
        const cdx = piece.pos[0] - ex, cdy = piece.pos[1] - ey, cdz = piece.pos[2] - ez
        const rCoarse = c1R + rad * 2.5
        if (cdx * cdx + cdy * cdy + cdz * cdz > rCoarse * rCoarse) continue
        const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
        const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
        const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
        const ox = (midX - b.com[0]) * cell, oy = (midY - b.com[1]) * cell, oz = (midZ - b.com[2]) * cell
        const wx = piece.pos[0] + m00 * ox + m01 * oy + m02 * oz
        const wy = piece.pos[1] + m10 * ox + m11 * oy + m12 * oz
        const wz = piece.pos[2] + m20 * ox + m21 * oy + m22 * oz
        const dx = wx - ex, dy = wy - ey, dz = wz - ez
        const d2 = dx * dx + dy * dy + dz * dz
        const r1 = c1R + rad
        if (d2 > r1 * r1) continue
        // Skip tiny first-person held blocks right in front of the camera lens, never cars.
        if (d2 < 36 && rad < 6) continue

        const r0 = c0R + rad
        const faces = facesOf(piece, false)
        const solidCount = faces.count - faces.glass
        if (solidCount > 0 && d2 <= r0 * r0 && heroFaceTotal + solidCount <= MAX_SHADOW_HERO_FACES) {
          if (shadowHeroCount < MAX_SHADOW_HERO_PIECES) {
            shadowHeroPieces[shadowHeroCount] = piece
            shadowHeroFaces[shadowHeroCount] = faces
            shadowHeroDistSq[shadowHeroCount] = d2
            shadowHeroCount++
            heroFaceTotal += solidCount
            continue
          }
          // Replace the farthest hero piece if this piece is closer, demoting the evicted piece to an OBB box.
          let farIdx = 0
          for (let k = 1; k < shadowHeroCount; k++) {
            if (shadowHeroDistSq[k] > shadowHeroDistSq[farIdx]) farIdx = k
          }
          if (d2 < shadowHeroDistSq[farIdx]) {
            const ev = shadowHeroPieces[farIdx]
            const evFaces = shadowHeroFaces[farIdx]
            heroFaceTotal -= (evFaces.count - evFaces.glass)
            const [exq, eyq, ezq, ewq] = ev.rot, eb = ev.born, ecell = ev.cell
            const emx = eb.size[0] * 0.5, emy = eb.size[1] * 0.5, emz = eb.size[2] * 0.5
            const ehx = emx * ecell, ehy = emy * ecell, ehz = emz * ecell
            const eox = (emx - eb.com[0]) * ecell, eoy = (emy - eb.com[1]) * ecell, eoz = (emz - eb.com[2]) * ecell
            const em00 = 1 - 2 * (eyq * eyq + ezq * ezq), em10 = 2 * (exq * eyq + ezq * ewq), em20 = 2 * (exq * ezq - eyq * ewq)
            const em01 = 2 * (exq * eyq - ezq * ewq), em11 = 1 - 2 * (exq * exq + ezq * ezq), em21 = 2 * (eyq * ezq + exq * ewq)
            const em02 = 2 * (exq * ezq + eyq * ewq), em12 = 2 * (eyq * ezq - exq * ewq), em22 = 1 - 2 * (exq * exq + eyq * eyq)
            shadows.addBoxCasterRaw(
              ev.pos[0] + em00 * eox + em01 * eoy + em02 * eoz,
              ev.pos[1] + em10 * eox + em11 * eoy + em12 * eoz,
              ev.pos[2] + em20 * eox + em21 * eoy + em22 * eoz,
              ehx * 0.92, ehy * 0.92, ehz * 0.92,
              exq, eyq, ezq, ewq,
            )
            shadowHeroPieces[farIdx] = piece
            shadowHeroFaces[farIdx] = faces
            shadowHeroDistSq[farIdx] = d2
            heroFaceTotal += solidCount
            continue
          }
        }
        shadows.addBoxCasterRaw(wx, wy, wz, hx * 0.92, hy * 0.92, hz * 0.92, x, y, z, w)
      }
      // Clear trailing shadow-hero slots so destroyed pieces and their `skin`/mesh buffers are never pinned (#544).
      if (shadowHeroPieces.length > shadowHeroCount) {
        shadowHeroPieces.length = shadowHeroCount
        shadowHeroFaces.length = shadowHeroCount
      }
      return shadowHeroCount > 0
    },
    recordShadowMeshes(pass, _cascade) {
      if (!shadowHeroCount || !shadowActiveTarget) return
      for (let i = 0; i < shadowHeroCount; i++) {
        const piece = shadowHeroPieces[i]
        const faces = shadowHeroFaces[i]
        const solidCount = faces.count - faces.glass
        if (solidCount <= 0) continue
        shadowActiveTarget.drawPieceFaces(pass, faces.faces, solidCount, piece.pos, piece.rot, piece.born.com, piece.cell, faces.first)
      }
    },
    destroy() {
      cancelBentJob()
      for (let i = liveList.length - 1; i >= 0; i--) {
        try { liveList[i].destroy() } catch { /* already destroyed */ }
      }
      for (const [, entry] of pieceCrashGrids) {
        try { entry.texture?.destroy() } catch { /* ignore */ }
      }
      pieceCrashGrids.clear()
      for (const slab of slabs) {
        try { slab.buffer.destroy() } catch { /* ignore */ }
      }
      slabs.length = 0
      indirectCuller.destroy()
      try { pieceMaterialsBuf.destroy() } catch { /* ignore */ }
      try { uniformBuf.destroy() } catch { /* ignore */ }
      try { dummyCrashTex.destroy() } catch { /* ignore */ }
      try { detailTexture.destroy() } catch { /* ignore */ }
      indirectSolidBg = null
      indirectGlassBg = null
      litMain = null
      litRefl = null
      visibleCount = 0
      indirectCandidateCount = 0
      indirectPrepared = false
      indirectDispatched = false
    },
  }
  return self
}
