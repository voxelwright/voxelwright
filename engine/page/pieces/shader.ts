import { CRASH_SHADING_WGSL } from '../crash-field.ts'
import { GLASS, GLOBALS, LIGHT, SUNLIT } from '../march.ts'
import { PIECE_INDIRECT_STRUCTS_WGSL } from '../pieces-indirect.ts'
import { LOCAL_LIGHTS_STRUCT, VEHICLE_LAMP_GLOW_WGSL, localLightsEval } from '../lights.ts'
import { TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_STRUCT } from '../tube-lights.ts'
import { WORKBENCH_KNOBS_STRUCT } from '../workbench-knobs.ts'
import { SHADER_PROBE_FIND_WGSL, SHADER_PROBE_STRUCTS_WGSL } from '../shader-probe.ts'
import { pieceLitWgsl } from './lit.ts'
import { pieceSolidWgsl } from './solid.ts'
import { pieceGlassWgsl } from './glass.ts'

export const pieceCode = (probe: boolean, indirect = false) => /* wgsl */ `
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
  textureScale: f32,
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
  u.textureScale = frameU.sunPad.w;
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
`
    + pieceLitWgsl()
    + pieceSolidWgsl(probe, indirect)
    + pieceGlassWgsl(probe, indirect)
export const CODE = pieceCode(false, false)
/** GPU-driven mega-slab + storage-buffer material table indirect render shader (#1495). */
export const PIECE_INDIRECT_WGSL = pieceCode(false, true)
