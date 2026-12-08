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
// A vehicle that has been struck (#37, deform.ts) is drawn bent: up to six dents move its corners and turn its normals,
// its paint is scuffed to primer and bare steel in them, and its glass cracks near them. Only rows whose bounding box
// overlaps an active dent sphere or torn opening are split into 1-cell unit faces so bent faces meet without exploding
// undamaged regions; pieces are frustum- and backface-culled so off-screen and back-facing quads pay nothing.
import type { CrashOpening } from './crash-opening.ts'
import { FAR, NEAR, shader, viewProjection, type Target } from '../probe/gpu.ts'
import { DEFORM_BYTES, DEFORM_STRUCT, DEFORM_WGSL, packDeformUniforms, type DeformState } from './deform.ts'
import { createIndirectCuller, writeFrustumPlanesFromCamera, type GpuCamera, type IndirectCuller } from './gpu-particles.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import { GLASS, GLOBALS, LIGHT, PAINT, SUNLIT, VELOCITY_FORMAT, palette, type Marcher, type OverlayTemporal, type View } from './march.ts'
import { DEVICE, shareCore, WASM_SHARED_QUERY } from './bay.ts'
import { LIGHT_EXTRA, LOCAL_LIGHTS_STRUCT, localLightsEval, type LocalLightSink } from './lights.ts'
import { TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_STRUCT } from './tube-lights.ts'
import { WORKBENCH_KNOBS_STRUCT } from './workbench-knobs.ts'
import { SHADER_PROBE_FIND_WGSL, SHADER_PROBE_STRUCTS_WGSL } from './shader-probe.ts'
import type { Born } from './told.ts'
import type { PieceLodAnswer, PieceLodAsk } from './piece-lod.ts'
import { releaseBuffer } from './wasm.ts'

const pieceCode = (probe: boolean) => /* wgsl */ `
${DEFORM_STRUCT}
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
  // Its dents (#37): none for a piece that was never struck, and then nothing of them is worked out.
  deform: Deform,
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
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<uniform> looks: Looks;
@group(0) @binding(2) var detailTex: texture_2d_array<f32>;
@group(0) @binding(3) var detailSamp: sampler;
// Whether it is a thing of cells finer than the world's: smooth, polished and lit as one. A fine piece's far level
// (#957) keeps this though its coarse cells may be a world cell or more across (bit 8 of ghost).
fn fineCells() -> bool { return u.cell < 1.0 || (u.ghost & 256) != 0; }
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
${DEFORM_WGSL}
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
@vertex fn vs(@builtin(vertex_index) v: u32, @location(0) a: u32, @location(1) b: u32, @location(2) words: vec4u) -> Out {
  let start = vec3f(f32(a & 1023u), f32((a >> 10u) & 1023u), f32((a >> 20u) & 1023u));
  let long = f32(b & 255u);
  let axis = (b >> 8u) & 3u;
  let side = f32((b >> 10u) & 1u);
  // Orient all six face directions consistently CCW outward so hardware backface culling drops back-facing quads.
  let flip = select(side > 0.5, side < 0.5, axis == 2u);
  let vi = select(v, v ^ 1u, flip);
  let cu = f32(vi & 1u);
  let cv = f32((vi >> 1u) & 1u);
  var p = start;
  var n = vec3f(0.0);
  if (axis == 1u) { p += vec3f(cu * long, side, cv); n = vec3f(0.0, side * 2.0 - 1.0, 0.0); }
  else if (axis == 2u) { p += vec3f(cu * long, cv, side); n = vec3f(0.0, 0.0, side * 2.0 - 1.0); }
  else { p += vec3f(side, cv, cu * long); n = vec3f(side * 2.0 - 1.0, 0.0, 0.0); }
  let turned = mat3x3f(u.c0, u.c1, u.c2);
  var out: Out;
  out.open = 1.0;
  // (Only on things finer than the world's cells: the core's bodies, a held block of the world, stay as they were.)
  let word = words[vi & 3u];
  // (smoothOn: 0 for a thing with no smooth words, under 0 for one whose smooth faces are turned off, else 1 or 2.)
  out.hasSmooth = select(0u, word >> 31u, u.smoothOn > 0.0 && fineCells());
  out.inner = select(0u, 1u - (word >> 31u), u.smoothOn != 0.0 && fineCells());
  var lit = n;
  var shaped = p;
  if (out.hasSmooth != 0u) {
    // Lit by its smooth normal, from 0.38 shut in to 1 in the open; and its corner moved along that normal onto the
    // surface its cells were cut from (fine.ts: steps of 3/64 of a cell, a cell and a half at most), so that a stair is a slope.
    lit = unfold(word);
    out.open = mix(0.38, 1.0, f32((word >> 26u) & 31u) / 31.0);
    if (u.smoothOn > 1.5) { shaped = p + lit * ((f32((word >> 20u) & 63u) - 32.0) * 0.046875); }
  }
  // Bent by its dents (#37, #62; at once back for a piece never struck). Where the cell is, for its paint and its lamps,
  // stays where it was made: a bent panel keeps its own paint.
  let bent = deformPoint(shaped, lit, u.deform, u.frontZ > 0.5);
  let world = u.pos + turned * ((bent.pos - u.com) * u.cell) - u.eye;
  let d = dot(world, u.forward);
  let clip = vec4f(dot(world, u.right) / (u.tanHalf * u.aspect), dot(world, u.up) / u.tanHalf, FAR / (FAR - NEAR) * (d - NEAR), d);
  out.curClip = clip;
  out.pos = vec4f(clip.x - u.jitterX * clip.w, clip.y - u.jitterY * clip.w, clip.z, clip.w);
  let prevTurned = mat3x3f(u.prevC0, u.prevC1, u.prevC2);
  let prevWorld = u.prevPos + prevTurned * ((bent.pos - u.com) * u.cell);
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
  return out;
}
// Whether a face is lit smooth: it has smooth words, and its smooth normal looks at the eye. On smooth exterior
// shells seen from outside, keep smooth shading active down to grazing angles so curved horizontal bevel treads never
// snap back to raw square axis normals. From inside the cabin, faces pointing away from the eye (outside of A-pillars
// and roof edge seen through the glass) stay square so they never mirror the sky (#255, #731).
fn smoothSeen(in: Out, rd: vec3f) -> bool {
  if (in.hasSmooth == 0u) { return false; }
  if (fineCells() && !eyeInsidePiece() && in.inner == 0u) { return dot(in.lit, -rd) > -0.35; }
  return dot(in.lit, -rd) > 0.0;
}
// The normal a smooth face is lit by: on smooth exterior faces, gently bend grazing normals slightly toward the eye
// instead of snapping back to raw square in.facing (eliminating bright-sky sawtooth fangs along curved horizontal
// bumper, tailgate, and lamp creases, #262).
fn litBy(in: Out, rd: vec3f) -> vec3f {
  let nRaw = normalize(in.lit);
  let flipCab = eyeInsidePiece() && (in.inner != 0u || (in.kind & 15u) == 14u) && dot(nRaw, -rd) < 0.0;
  let n = select(nRaw, -nRaw, flipCab);
  if (fineCells() && in.inner == 0u && !eyeInsidePiece()) {
    let nd = dot(n, -rd);
    return select(n, normalize(n - rd * (0.08 - nd)), nd < 0.08);
  }
  let w = select(smoothstep(0.0, 0.06, dot(n, -rd)), max(0.75, smoothstep(-0.22, 0.06, dot(n, -rd))), fineCells() && ((in.inner != 0u) || ((in.kind & 15u) == 14u) || ((in.kind & 128u) != 0u)) && eyeInsidePiece());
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
  let glance = min(1.0 - clamp(dot(-rd, n), 0.0, 1.0), select(1.0, 0.45, fineCells()));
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
    if (head <= 0.01) { return vec3f(0.0); }
    let hi = clamp(head - 1.0, 0.0, 1.0);
    let tint = mix(vec3f(0.96, 0.97, 1.02), vec3f(1.0, 0.99, 0.96), hi);
    return tint * (min(head, 1.0) * 2.65 + hi * 4.5);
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
    let tail = min(head, 1.0) * 2.5;
    let stop = brake * 10.5;
    let redPower = max(tail, stop);
    if (redPower <= 0.01) { return vec3f(0.0); }
    let hot = clamp(brake, 0.0, 1.0);
    return vec3f(1.0, 0.004 + hot * 0.003, 0.001 + hot * 0.001) * redPower;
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
  var lens = 0.0;
  var glazed = 0.0;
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
  let fromSeat = fineCells() && eyeInsidePiece();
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
      // Only the closest contact leaves a transfer mark. The strike direction and
      // its sideways tangent give a bent panel the same scar from every camera.
      var nearest = 2.0;
      var contact = 0u;
      for (var i = 0u; i < min(u32(u.deform.status.x), 6u); i++) {
        let zone = u.deform.posR[i];
        let q = (in.at - zone.xyz) / max(zone.w, 0.001);
        let gap = dot(q, q);
        if (gap < nearest) { nearest = gap; contact = i; }
      }
      let rel = (in.at - u.deform.posR[contact].xyz) * u.cell;
      let dir = u.deform.dirD[contact].xyz;
      let side = normalize(select(vec3f(dir.z, 0.0, -dir.x), vec3f(1,0,0), abs(dir.y) > 0.95));
      let across = dot(rel, side);
      let inward = dot(rel, dir);
      // The horizontal bumper crosses the vertical door and rolls over the shoulders.
      let frontZ = u.frontZ > 0.5;
      let lateral = abs(select(dir.z, dir.x, frontZ));
      // Across a quarter panel the bumper rubs the upper flank of the crease.
      // At a low hit the contact centre can be in the empty wheel opening.
      let sideHit = smoothstep(0.55, 0.85, lateral);
      let radius = u.deform.posR[contact].w * u.cell;
      let markHeight = mix(1.55, 0.44 * radius, sideHit);
      let materialAt = vec3f(across, rel.y + inward * 0.50 + across * mix(0.16,-0.28,sideHit) - markHeight, inward);
      let detail = 1.0 - smoothstep(40.0, 95.0, length(in.seen));
      let worn = deformPaintSeen(albedo, in.wear.x, in.wear.y, materialAt, detail);
      albedo = worn.albedo;
      rough = min(1.0, rough + worn.roughBoost);
      coat = worn.clearcoatKeep;
      // On a hard side strike, render a clean, anti-aliased torn sheet-metal split along
      // the buckled arch shoulder instead of carving a stepped voxel staircase (#92).
      let depthRatio = u.deform.dirD[contact].w / max(u.deform.posR[contact].w, 0.001);
      let splitStrength = sideHit * smoothstep(0.11, 0.17, depthRatio) * smoothstep(0.15, 0.45, in.wear.x) * detail;
      if (splitStrength > 0.01) {
        let sx = (across - 0.15) / 2.25;
        let span = max(0.0, 1.0 - sx * sx);
        let curve = 0.09 * sin(across * 1.8) + 0.06 * (deformNoise(vec3f(across * 1.6, 2.0, 1.0)) - 0.5);
        let sd = materialAt.y - curve;
        let aa = max(length(in.seen) * u.tanHalf * 0.0032, 0.012);
        let halfGap = 0.068 * span * splitStrength;
        let seam = (1.0 - smoothstep(halfGap - aa, halfGap + aa, abs(sd))) * span * splitStrength;
        let lipBand = (smoothstep(halfGap - aa, halfGap + aa, abs(sd)) * (1.0 - smoothstep(halfGap + 0.08 * span, halfGap + 0.08 * span + aa, abs(sd)))) * span * splitStrength;
        let upperLip = smoothstep(-aa, aa, sd);
        let lipCol = mix(vec3f(0.14, 0.13, 0.12), vec3f(0.46, 0.47, 0.50), upperLip);
        albedo = mix(albedo, lipCol, lipBand * 0.85);
        albedo = mix(albedo, vec3f(0.016, 0.017, 0.020), seam * 0.96);
        rough = mix(rough, mix(0.62, 0.34, upperLip), lipBand * 0.85);
        rough = mix(rough, 0.94, seam);
        coat *= (1.0 - lipBand * 0.82) * (1.0 - seam);
      }
      // On a hard frontal/corner crash, add a crisp dark popped hood-lip gap & chipped bare-steel crease strictly
      // inside the impact scar (in.wear.y > 0.08 keeps test/deform.mjs outsideContact == 0!) so crushed noses read unmistakably.
      let frontCrash = (1.0 - sideHit) * smoothstep(0.11, 0.18, depthRatio) * smoothstep(0.16, 0.42, in.wear.y) * detail;
      if (frontCrash > 0.01) {
        let scrapeNoise = deformNoise(vec3f(across * 2.2, rel.y * 5.0, inward * 2.4));
        let ridgeChip = smoothstep(0.54, 0.78, scrapeNoise) * smoothstep(0.22, 0.52, in.wear.x) * frontCrash;
        let bareSteel = mix(vec3f(0.16, 0.17, 0.19), vec3f(0.52, 0.54, 0.58), smoothstep(0.64, 0.84, scrapeNoise));
        albedo = mix(albedo, bareSteel, ridgeChip * 0.78);
        rough = mix(rough, 0.38, ridgeChip * 0.65);
        coat *= 1.0 - ridgeChip * 0.80;
        // Dark popped front hood-lip crease line across the buckled impact front
        let hoodSeamY = 0.08 * sin(across * 1.4) + 0.04 * (scrapeNoise - 0.5);
        let hDist = abs(materialAt.y - hoodSeamY);
        let aaH = max(length(in.seen) * u.tanHalf * 0.0032, 0.012);
        let hoodGap = (1.0 - smoothstep(0.048 - aaH, 0.048 + aaH, hDist)) * smoothstep(0.24, 0.55, in.wear.y) * frontCrash;
        albedo = mix(albedo, vec3f(0.014, 0.015, 0.018), hoodGap * 0.92);
        rough = mix(rough, 0.94, hoodGap);
        coat *= 1.0 - hoodGap;
      }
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
  if ((u.ghost & 1) != 0) {
    // Every other pixel, in a grain that drifts upward, and paler: the world shows through.
    let p = vec2u(in.pos.xy);
    ${probe ? '' : 'if (((p.x + p.y + u32(in.at.y * u.cell * 4.0)) & 1u) == 0u) { discard; }'}
    return vec4f(mix(lin, vec3f(0.85, 1.15, 1.45), 0.45) * behindPane(in), 1.0);
  }
  let finalHdr = lin * behindPane(in);
  ${probe ? `let pSlot = findProbeSlot(in.pos.xy);
  if (pSlot >= 0) {
    let zBuf = textureLoad(probeDepthTex, vec2i(in.pos.xy), 0);
    if (abs(in.pos.z - zBuf) <= 2e-4) {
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
  return evalSolid(in);
}
@fragment fn fs_vel(in: Out) -> PieceVelOut {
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
  if (!fineCells()) { return towards; }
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
  if (!pane(in) || glassCulled(in, front) || eyeInsidePiece()) { discard; }
  return vec4f(0.0);
}
@fragment fn fs_near_vel(in: Out, @builtin(front_facing) front: bool) -> PieceVelOut {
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
  if (!fineCells()) { return glassMirror(rd, n); }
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
  if (u.deform.status.w <= 0.01) { return vec2f(0.0); }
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
  if (u.lampAxis == 0.0 || !fineCells()) { return vec3f(1.0); }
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
  let within = fineCells() && eyeInsidePiece();
  let mirrored = select(0.0, paneMirror(rd, n, soft), u.mirrors > 0.5 && !within);
  // Tinted glass (a pane painted a grey, on a thing of finer cells) is dark from outside, as a car's is by day: the
  // cabin behind it is dim. From the seat it is seen through as clear glass is; glass of its own colour (0) is clear
  // both ways, and a loose piece of the world's glass is as it was.
  let ci = (in.kind >> 8u) & 255u;
  var dim = 1.0;
  if (ci != 0u && fineCells() && !eyeInsidePiece()) {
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
  return evalTint(in, front);
}
@fragment fn fs_tint_vel(in: Out, @builtin(front_facing) front: bool) -> PieceVelOut {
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
  let add = (own * 0.1 + sky * mir + tubeGlass) * select(1.0, 0.0, fineCells() && eyeInsidePiece()) + crackLight * cracked * crackStrength;
  return vec4f(max(add, vec3f(0.0)), 0.0);
}
@fragment fn fs_glint(in: Out, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return evalGlint(in, front);
}
@fragment fn fs_glint_vel(in: Out, @builtin(front_facing) front: bool) -> PieceVelOut {
  return PieceVelOut(evalGlint(in, front), vec2f(0.0));
}
${probe ? `fn evalProbeGlass(in: Out, front: bool) -> vec4f {
  let tint = evalTint(in, front).rgb;
  let glint = evalGlint(in, front).rgb;
  let pSlot = findProbeSlot(in.pos.xy);
  if (pSlot >= 0) {
    let zBuf = textureLoad(probeDepthTex, vec2i(in.pos.xy), 0);
    if (abs(in.pos.z - zBuf) <= 2e-4) {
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
const CODE = pieceCode(false)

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
  /** Its dents, scuffs and cracks (#37, deform.ts), kept by whoever records what struck it; none or no dents draws it as made. */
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
  destroy(): void
}

/** Per-frame culling and GPU indirect-culler telemetry for `pieces.ts` (#165). */
export interface PiecesStats {
  total: number
  visible: number
  culled: number
  faces: number
  glassPieces: number
  gpuCullerReady: boolean
  gpuCullerSubgroups: boolean
  gpuCullerDispatches: number
  lastStagedCount: number
  lastPrepareMs: number
  /** Pieces drawn at a far level this frame (#957), and the faces that spared. */
  far: number
  farSpared: number
  /** Far levels kept on the GPU, their bytes, and how many are being made. */
  farLevels: number
  farBytes: number
  farAsked: number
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
  /** Gives a piece made unshared new faces (and smooth words) for the same look: its square faces once its smooth ones are made (#38). Nothing for one destroyed. */
  refit(piece: Piece, faces: Uint32Array<ArrayBuffer>, smooth?: Uint32Array<ArrayBuffer>): void
  /** Culls visible pieces (6-plane sphere + tight AABB, zero-GC) and writes per-piece uniform/deformed-mesh buffers before a render pass begins; when `encoder` is supplied, also dispatches `createIndirectCuller` on the GPU. Optional `minYCells` skips pieces below an elevation floor (e.g. outdoor street props while inside a sky-elevated interior). Returns true when at least one piece will draw. */
  prepare(to: Target, view: View, sun: readonly [number, number, number], mirrors?: boolean, encoder?: GPUCommandEncoder, minYCells?: number, temporal?: OverlayTemporal, advanceHistory?: boolean): boolean
  /** Records the prepared solid faces into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Records the prepared glass into the same pass, after everything solid that may be seen through it (people, signs, crumbs): its nearest pane's depth is written. */
  recordGlass(pass: GPURenderPassEncoder): void
  /** Workbench-only lazy shader probe for solid piece faces matching `depthView`. */
  probeSolid(pass: GPURenderPassEncoder, queryBuf: GPUBuffer, outBuf: GPUBuffer, depthView: GPUTextureView): void
  /** Workbench-only lazy shader probe for nearest glass panes matching `depthView`. */
  probeGlass(pass: GPURenderPassEncoder, queryBuf: GPUBuffer, outBuf: GPUBuffer, depthView: GPUTextureView): void
  /** mirrors: false is the M key's mirrors off, under which glass is seen through, tinted, mirroring nothing. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, sun: readonly [number, number, number], timing?: GPURenderPassTimestampWrites, mirrors?: boolean, sharedPass?: GPURenderPassEncoder): void
  /** Uploads all active piece bounds and dispatches GPU compute 6-plane frustum culling via `createIndirectCuller` (returns staged instance count). */
  cull(encoder: GPUCommandEncoder, to: Target, view: View): number
  /** Returns latest culling & GPU indirect-culler telemetry snapshot (zero-GC). */
  stats(): PiecesStats
  /** Underlying GPU compute frustum culler (`createIndirectCuller` from `gpu-particles.ts`) when compute is available. */
  readonly culler: IndirectCuller | null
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

/** A piece's own numbers (struct U): twelve rows of four, its dents, four window crack origins, lampMask, texOffChar, detailSpan, then previous frame + VP temporal state. */
const OWN = 192, DEFORM_AT = OWN / 4, CRACKS_BYTES = 16 * 4, CRACKS_AT = (OWN + DEFORM_BYTES) / 4
const LAMP_MASK_AT = CRACKS_AT + 16, TEX_OFF_CHAR_AT = LAMP_MASK_AT + 4, DETAIL_SPAN_AT = TEX_OFF_CHAR_AT + 4
const TEMPORAL_AT = DETAIL_SPAN_AT + 4, TEMPORAL_BYTES = 32 * 4
const UNIFORMS = OWN + DEFORM_BYTES + CRACKS_BYTES + 48 + TEMPORAL_BYTES // 640 bytes (fits uniformStride=768)

/**
 * A look's faces as the GPU takes them, six words a face: the solid ones first, then the glass, each with its corners'
 * smooth words (#38), 0 where it has none. When `deform` is supplied, only merged rows whose bounding box overlaps an
 * active dent sphere (with conservative displacement margin) or a torn opening are split into 1-cell unit faces (#37);
 * undamaged regions stay merged, cutting dented-vehicle vertex load several-fold with identical geometry.
 */
/** Optional bounded scratch buffers for `sortFaces` so repeated uploads reuse backing stores without V8 external-memory churn (#544). */
export interface SortFacesScratch {
  words(need: number): Uint32Array<ArrayBuffer>
  mask(need: number): Uint8Array<ArrayBuffer>
}

export function sortFaces(born: Born, deform: DeformState | undefined, openings: readonly CrashOpening[], scratch?: SortFacesScratch, heroPiece?: Piece) {
  const all = born.faces, smooth = born.smooth, total = all.length / 2
  const spheres: number[] = []
  if (deform?.dentCount) {
    const n = Math.min(deform.dentCount, deform.dents.length)
    for (let i = 0; i < n; i++) {
      const d = deform.dents[i]
      if (d.radius <= 0.0001) continue
      const r = d.radius + 1.2 * d.depth + 2.0
      spheres.push(d.center[0], d.center[1], d.center[2], r * r)
    }
  }
  const boxes: number[] = []
  for (const op of openings) {
    if (!op.removed.size) continue
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
    for (const where of op.removed) {
      const x = where & 1023, y = (where >>> 10) & 1023, z = (where >>> 20) & 1023
      if (x < x0) x0 = x; if (x > x1) x1 = x
      if (y < y0) y0 = y; if (y > y1) y1 = y
      if (z < z0) z0 = z; if (z > z1) z1 = z
    }
    boxes.push(x0, y0, z0, x1, y1, z1)
  }
  const coverer = heroPiece ? createHeroFaceCoverer(heroPiece) : null
  if (coverer?.allCovered && openings.length === 0) {
    return { sorted: new Uint32Array(0), count: 0, glass: 0, hasLamp: false }
  }
  const hasSplit = coverer !== null || spheres.length > 0 || boxes.length > 0
  const needsSplit = (a: number, b: number): boolean => {
    const long = (b & 255) || 1
    if (coverer !== null) return true
    if (long <= 1 && !boxes.length) return false
    const sx = a & 1023, sy = (a >>> 10) & 1023, sz = (a >>> 20) & 1023
    const axis = (b >>> 8) & 3
    // Cell-coordinate bounding box of the row's cells [x0..x1] x [y0..y1] x [z0..z1] (inclusive cell indices).
    const x1 = axis === 0 ? sx : sx + long - 1
    const z1 = axis === 0 ? sz + long - 1 : sz
    for (let i = 0; i < boxes.length; i += 6) {
      if (x1 >= boxes[i] && sx <= boxes[i + 3] && sy >= boxes[i + 1] && sy <= boxes[i + 4] && z1 >= boxes[i + 2] && sz <= boxes[i + 5]) return true
    }
    if (long <= 1) return false
    // Vertex-coordinate AABB of the quad row for dent sphere overlap test.
    const vx1 = x1 + 1, vy1 = sy + 1, vz1 = z1 + 1
    for (let i = 0; i < spheres.length; i += 4) {
      const cx = spheres[i], cy = spheres[i + 1], cz = spheres[i + 2], r2 = spheres[i + 3]
      const dx = cx < sx ? sx - cx : cx > vx1 ? cx - vx1 : 0
      const dy = cy < sy ? sy - cy : cy > vy1 ? cy - vy1 : 0
      const dz = cz < sz ? sz - cz : cz > vz1 ? cz - vz1 : 0
      if (dx * dx + dy * dy + dz * dz <= r2) return true
    }
    return false
  }
  let splitMask: Uint8Array | null = null
  let ownSplitMask = false
  let size = total
  if (hasSplit) {
    if (scratch) {
      splitMask = scratch.mask(total)
      splitMask.fill(0, 0, total)
    } else {
      splitMask = new Uint8Array(total)
      ownSplitMask = true
    }
    size = 0
    for (let f = 0; f < total; f++) {
      const a = all[f * 2], b = all[f * 2 + 1]
      if (needsSplit(a, b)) {
        splitMask[f] = 1
        size += (b & 255) || 1
      } else {
        size++
      }
    }
  }
  const neededWords = (size + openings.reduce((sum, opening) => sum + opening.walls.length / 2, 0)) * 6
  const sorted = scratch ? scratch.words(neededWords) : new Uint32Array(neededWords)
  let at = 0, glass = 0, hasLamp = false
  try {
  for (const glassy of [false, true]) {
    // Interior walls are solid and draw before the glass. Their square normals
    // catch light on the recessed edge of the broken lamp surround.
    if (glassy) for (const opening of openings) for (let w = 0; w < opening.walls.length; w += 2) {
      const wb = opening.walls[w + 1]
      if (((wb >>> 16) & 15) === 15) hasLamp = true
      sorted[at * 6] = opening.walls[w]
      sorted[at * 6 + 1] = wb
      sorted[at * 6 + 2] = 0; sorted[at * 6 + 3] = 0; sorted[at * 6 + 4] = 0; sorted[at * 6 + 5] = 0
      at++
    }
    for (let f = 0; f < total; f++) {
      const a = all[f * 2], b = all[f * 2 + 1]
      const mat = (b >>> 16) & 15
      if ((mat === 11) !== glassy) continue
      if (mat === 15) hasLamp = true
      const split = splitMask !== null && splitMask[f] === 1
      if (!split) {
        sorted[at * 6] = a; sorted[at * 6 + 1] = b
        if (smooth) {
          sorted[at * 6 + 2] = smooth[f * 4]; sorted[at * 6 + 3] = smooth[f * 4 + 1]
          sorted[at * 6 + 4] = smooth[f * 4 + 2]; sorted[at * 6 + 5] = smooth[f * 4 + 3]
        } else {
          sorted[at * 6 + 2] = 0; sorted[at * 6 + 3] = 0; sorted[at * 6 + 4] = 0; sorted[at * 6 + 5] = 0
        }
        at++
        if (glassy) glass++
        continue
      }
      const long = (b & 255) || 1, axis = (b >>> 8) & 3
      for (let k = 0; k < long; k++) {
        // Along x for faces that look along y or z, along z for those that look along x (pieces.ts `vs`).
        const start = axis === 0 ? a + (k << 20) : a + k
        if (coverer !== null && (coverer.allCovered || coverer.covered(start & 1023, (start >>> 10) & 1023, (start >>> 20) & 1023, axis, (b >>> 10) & 1, mat))) continue
        if (openings[0]?.removed.has(start) || openings[1]?.removed.has(start)) continue
        sorted[at * 6] = start >>> 0; sorted[at * 6 + 1] = ((b & ~255) | 1) >>> 0
        if (smooth) {
          sorted[at * 6 + 2] = smooth[f * 4]; sorted[at * 6 + 4] = smooth[f * 4 + 2]
          const last = k === long - 1
          sorted[at * 6 + 3] = smooth[f * 4 + (last ? 1 : 0)]; sorted[at * 6 + 5] = smooth[f * 4 + (last ? 3 : 2)]
        } else {
          sorted[at * 6 + 2] = 0; sorted[at * 6 + 3] = 0; sorted[at * 6 + 4] = 0; sorted[at * 6 + 5] = 0
        }
        at++
        if (glassy) glass++
      }
    }
  }
  return { sorted: at * 6 < sorted.length ? sorted.subarray(0, at * 6) : sorted, count: at, glass, hasLamp }
  } finally {
    if (ownSplitMask && splitMask) releaseBuffer(splitMask.buffer)
  }
}

/**
 * Whether a cached `piece.bent` mesh must be rebuilt: while `piece.hero` is active and handling the vehicle
 * visual, collisions only update the hero crash-field/deform uniforms, so skip rebuilding `bent.mesh` on
 * `state`/`revision` changes unless voxel fallback (`hero === undefined`) is active (#929).
 */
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

// ── Far levels (#957) ──
// A fine piece small on screen is drawn from its shell two or four times coarser (fine.rs `shell_lod`, made on a
// worker, piece-lod.ts), chosen by how big one of its own cells is on the picture: a level is drawn once its coarse
// cell is under half a render pixel, and kept until it is over 0.6, so a piece moving along the switch does not
// flicker between them. In a night chase most fine faces are street cars 200 m off, a few pixels long, each face far
// under a pixel.
/** A level's coarse cell, in render pixels, under which it is drawn; over which it is left (hysteresis); and under which it is made ahead. */
export const FAR_ENTER_PX = 0.5, FAR_LEAVE_PX = 0.6, FAR_ASK_PX = 0.7
/** How much coarser each far level is, coarsest first. */
export const FAR_LEVELS = [4, 2] as const
/** A piece with fewer faces than this is drawn as it is: its far level would spare less than it costs to keep. */
export const FAR_MIN_FACES = 1200
/** Far levels kept on the GPU at most (bytes; least lately drawn go first), and how long one undrawn is kept. */
const FAR_BYTES_CAP = DEVICE === 'phone' ? 8 << 20 : 32 << 20
const FAR_IDLE_MS = 20_000
/** The far worker is ended after this long with nothing asked, so its core's memory goes back. */
const FAR_WORKER_REST_MS = 10_000

/** How big one of a piece's own cells is on the picture, in render pixels: its cell (in world cells), how far its middle is (world cells), the view's tangent of half its height, the picture's height. */
export function pieceCellPx(cell: number, dist: number, tanHalf: number, height: number): number {
  return (cell / (Math.max(dist, 1) * tanHalf)) * height * 0.5
}

/** Which level a piece is to be drawn at (1: as it is, else how much coarser), from its cell's size on the picture and the level it is drawn at now. */
export function farLevel(cellPx: number, now: number): number {
  for (const by of FAR_LEVELS) if (cellPx * by <= (by <= now ? FAR_LEAVE_PX : FAR_ENTER_PX)) return by
  return 1
}

/** The smooth words' reach for a look's level `by` times coarser (street.ts asks `max(2, round(5 per / 4))` of a look of `per` cells to the world's). */
export function farReach(cell: number, by: number): number {
  return Math.min(16, Math.max(2, Math.round(5 / (4 * cell * by))))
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
    ],
  })
  // The looks' detail atlases (#257): one layer each of one array, made again a layer longer when a new one comes
  // (a kept car's, a handful in all). One texel of nothing until the first.
  const DETAIL_SIZE = [1416, 1040] as const, DETAIL_MIPS = 4
  const detailSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4 })
  const detailHeld: { key: string; image: ImageBitmap }[] = []
  let detailTexture = device.createTexture({ label: 'pieces detail', size: [1, 1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
  const detailView = () => detailTexture.createView({ dimension: '2d-array' })
  const shared = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: both, buffer: {} }, { binding: 1, visibility: both, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } }, { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } }, { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: {} }, { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: {} }, { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: {} }] })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [own, shared] })
  const drawn = (mod: GPUShaderModule, entryPoint: string, glass?: GPUBlendComponent, near = false, writeVel = false, velWriteMask = true, targetFormat = format): GPURenderPipelineDescriptor => ({
    label: `pieces ${entryPoint}`, layout,
    vertex: { module: mod, entryPoint: 'vs', buffers: [{ arrayStride: 24, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'uint32' }, { shaderLocation: 1, offset: 4, format: 'uint32' }, { shaderLocation: 2, offset: 8, format: 'uint32x4' }] }] },
    fragment: {
      module: mod,
      entryPoint,
      targets: [
        { format: targetFormat, ...(near ? { writeMask: 0 } : glass ? { blend: { color: glass, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } } } : {}) },
        ...(writeVel ? [{ format: VELOCITY_FORMAT, ...(velWriteMask ? {} : { writeMask: 0 }) }] : []),
      ],
    },
    primitive: { topology: 'triangle-strip', cullMode: glass || near ? 'none' : 'back' },
    // The glass after everything solid: its nearest pane's depth laid (near), then tinted and lit at that depth only.
    depthStencil: { format: 'depth24plus', depthWriteEnabled: !glass || near, depthCompare: glass && !near ? 'less-equal' : 'less' },
  })
  let piecesMod: GPUShaderModule | null = null
  let pipeline: GPURenderPipeline | null = null
  let nearest: GPURenderPipeline | null = null
  let tint: GPURenderPipeline | null = null
  let glint: GPURenderPipeline | null = null
  let pipelineVel: GPURenderPipeline | null = null
  let nearestVel: GPURenderPipeline | null = null
  let tintVel: GPURenderPipeline | null = null
  let glintVel: GPURenderPipeline | null = null
  let culler: IndirectCuller | null = null
  let onCullerReady: ((c: IndirectCuller | null) => void) | null = null
  let alphaPipes: readonly GPURenderPipeline[] | undefined
  let warming: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (pipeline && nearest && tint && glint && pipelineVel && nearestVel && tintVel && glintVel) return Promise.resolve()
    return (warming ??= Promise.all([
      shader(device, 'pieces', CODE).then((mod) => {
        piecesMod = mod
        const compile = (entryPoint: string, glass?: GPUBlendComponent, near = false, writeVel = false, velWriteMask = true, targetFormat = format) =>
          device.createRenderPipelineAsync(drawn(mod, entryPoint, glass, near, writeVel, velWriteMask, targetFormat))
        return Promise.all([
          compile('fs'),
          compile('fs_near', undefined, true),
          compile('fs_tint', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }),
          compile('fs_glint', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }),
          compile('fs_vel', undefined, false, true, true),
          compile('fs_near_vel', undefined, true, true, true),
          compile('fs_tint_vel', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, false, true, false),
          compile('fs_glint_vel', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, false, true, false),
        ]).then((mainPipes) => {
          // Pre-warm rgba16float reflection/alpha pipelines off the main frame loop when sceneFormat is rg11b10ufloat.
          if (format !== 'rgba16float' && !alphaPipes) {
            void Promise.all([
              compile('fs', undefined, false, false, true, 'rgba16float'),
              compile('fs_near', undefined, true, false, true, 'rgba16float'),
              compile('fs_tint', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, false, false, true, 'rgba16float'),
              compile('fs_glint', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, false, false, true, 'rgba16float'),
            ]).then((ap) => { if (!alphaPipes) alphaPipes = ap }, () => {})
          }
          return mainPipes
        })
      }),
      typeof device.createComputePipelineAsync === 'function'
        ? createIndirectCuller(device, { maxInstances: 4096, maxBuckets: 64, defaultVertexCount: 4 }).catch(() => null)
        : Promise.resolve(null),
    ]).then(
      ([[p, nr, tn, gl, pv, nrv, tnv, glv], c]) => {
        pipeline = p; nearest = nr; tint = tn; glint = gl
        pipelineVel = pv; nearestVel = nrv; tintVel = tnv; glintVel = glv
        culler = c
        onCullerReady?.(c)
      },
      (e) => { warming = null; console.error('pieces pipeline failed', e) },
    ))
  }
  if (!options?.defer) await warm()
  let preparedAlpha = false
  let lit: { panes: GPUTextureView; group: GPUBindGroup } | null = null
  const litFor = (panes: GPUTextureView) => {
    if (lit?.panes !== panes) lit = { panes, group: device.createBindGroup({ layout: shared, entries: [{ binding: 0, resource: { buffer: march.globals } }, { binding: 1, resource: march.sun.all }, { binding: 2, resource: panes }, { binding: 3, resource: { buffer: march.localLights.buffer } }, { binding: 4, resource: { buffer: march.tubeLights.buffer } }, { binding: 5, resource: { buffer: march.knobs.buffer } }] }) }
    return lit.group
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
    const makeProbe = (entryPoint: string, glass: boolean) => device.createRenderPipeline({
      label: `pieces-probe-${entryPoint}`,
      layout: pLayout,
      vertex: vState,
      fragment: {
        module: pMod,
        entryPoint,
        targets: [{ format, writeMask: 0 }],
      },
      primitive: { topology: 'triangle-strip', cullMode: glass ? 'none' : 'back' },
    })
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
  const bindOwn = () => device.createBindGroup({
    layout: own,
    entries: [
      { binding: 0, resource: { buffer: uniformBuf, offset: 0, size: UNIFORMS } },
      { binding: 1, resource: { buffer: looks } },
      { binding: 2, resource: detailView() },
      { binding: 3, resource: detailSampler },
    ],
  })
  let ownBind = bindOwn()
  /** A detail atlas onto its layer, with its mips drawn down (premultiplied, as a canvas keeps it). */
  const detailUpload = (image: ImageBitmap, layer: number) => {
    for (let level = 0; level < DETAIL_MIPS; level++) {
      const w = DETAIL_SIZE[0] >> level, h = DETAIL_SIZE[1] >> level
      const canvas = new OffscreenCanvas(w, h), ctx = canvas.getContext('2d', { willReadFrequently: true })!
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(image, 0, 0, image.width, image.height, 0, 0, image.width >> level, image.height >> level)
      const target: GPUCopyExternalImageDestInfo = { texture: detailTexture, mipLevel: level, origin: [0, 0, layer], premultipliedAlpha: true }
      try {
        device.queue.copyExternalImageToTexture({ source: canvas }, target, [w, h])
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
    uniformStage = new ArrayBuffer(uniformCap * uniformStride)
    uniformF32 = new Float32Array(uniformStage)
    uniformI32 = new Int32Array(uniformStage)
    deferDestroy(oldBuf)
  }

  // Pooled vertex-buffer slabs for transient small/medium debris faces (24 bytes/face): avoids creating/destroying
  // hundreds of GPUBuffers per blast and collapses per-piece `setVertexBuffer` state changes in `record()`.
  // Smaller slabs on phones + excluding large long-lived pieces (`> SLAB_MAX_PIECE`) prevent vehicles/billboards from pinning whole slabs (#255).
  const SLAB_FACES = DEVICE === 'phone' ? 16_384 : 65_536
  const SLAB_MAX_PIECE = 8_192
  interface FaceSlab { buffer: GPUBuffer; free: { at: number; size: number }[]; used: number; cap: number }
  const slabs: FaceSlab[] = []
  const allocSlab = (count: number): { slab: FaceSlab; first: number; size: number } | null => {
    const size = (count + 3) & ~3
    if (size <= 0 || size > SLAB_FACES) return null
    for (let s = 0; s < slabs.length; s++) {
      const slab = slabs[s]
      for (let i = 0; i < slab.free.length; i++) {
        const run = slab.free[i]
        if (run.size < size) continue
        const first = run.at
        if (run.size === size) slab.free.splice(i, 1)
        else { run.at += size; run.size -= size }
        slab.used += size
        return { slab, first, size }
      }
    }
    const slab: FaceSlab = {
      buffer: device.createBuffer({ label: 'piece faces slab', size: SLAB_FACES * 24, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }),
      free: size < SLAB_FACES ? [{ at: size, size: SLAB_FACES - size }] : [],
      used: size,
      cap: SLAB_FACES,
    }
    slabs.push(slab)
    return { slab, first: 0, size }
  }
  const freeSlab = (slab: FaceSlab, at: number, size: number) => {
    slab.used -= size
    let i = 0
    while (i < slab.free.length && slab.free[i].at < at) i++
    slab.free.splice(i, 0, { at, size })
    const here = slab.free[i], next = slab.free[i + 1], before = slab.free[i - 1]
    if (next && here.at + here.size === next.at) { here.size += next.size; slab.free.splice(i + 1, 1) }
    if (before && before.at + before.size === here.at) { before.size += here.size; slab.free.splice(i, 1) }
    if (slab.used === 0 && slabs.length > 1) {
      const idx = slabs.indexOf(slab)
      if (idx >= 0) { slabs.splice(idx, 1); deferDestroy(slab.buffer) }
    }
  }

  /** count: all its faces; first: base instance offset in `faces`; glass: how many of them, the last ones, are glass. */
  interface Faces { faces: GPUBuffer; first: number; count: number; glass: number; hasLamp: boolean; slab?: FaceSlab; slabSize?: number }
  interface Shared extends Faces { users: number }
  interface Held extends Piece {
    bent?: {
      state?: DeformState
      revision?: number
      hero?: WornHero
      nose?: CrashOpening
      mesh: Faces
      sharedHero?: { map: Map<string, Shared>; key: string; held: Shared }
      usedAt: number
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
    /** The far level it was drawn at last (1: as it is). */
    farBy: number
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
  /** A look's faces on the GPU: the solid ones first, then the glass, each with its corners' smooth words. */
  const upload = (born: Born, deform?: DeformState, openings: readonly CrashOpening[] = [], useSlab = false, heroPiece?: Piece): Faces => {
    unpooledMasks.length = 0
    let sorted: Uint32Array<ArrayBuffer> | null = null
    try {
      const res = sortFaces(born, deform, openings, sortScratch, heroPiece)
      sorted = res.sorted
      const { count, glass, hasLamp } = res
      if (useSlab && count > 0 && count <= SLAB_MAX_PIECE) {
        const alloc = allocSlab(count)
        if (alloc) {
          device.queue.writeBuffer(alloc.slab.buffer, alloc.first * 24, sorted)
          return { faces: alloc.slab.buffer, first: alloc.first, count, glass, hasLamp, slab: alloc.slab, slabSize: alloc.size }
        }
      }
      const faces = device.createBuffer({ label: openings.length ? 'torn body mesh' : 'piece faces', size: Math.max(24, sorted.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
      if (sorted.byteLength > 0) device.queue.writeBuffer(faces, 0, sorted)
      return { faces, first: 0, count, glass, hasLamp }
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
  /** The faces a piece is drawn from now: rows overlapping active dents or torn openings are split to 1 cell, undamaged rows stay merged. */
  const facesOf = (piece: Held, allowUpload = true, nowMs = performance.now(), budget?: { remaining: number }): Faces => {
    const state = piece.deform
    if (!state?.dentCount && !piece.hero) {
      if (piece.bent) releaseBent(piece)
      return piece
    }
    const nose = (state?.hoodDamage ?? 0) >= 0.35 ? piece.opening : undefined
    if (piece.bent && bentMeshStale(piece.bent, piece.hero, state, nose)) {
      releaseBent(piece)
    }
    if (!piece.bent) {
      const hero = piece.hero
      if (hero && !nose) {
        const key = heroShareKey(piece, hero)
        if (key !== null) {
          const map = heroShareMap(hero.original.kinds, piece.born.faces)
          let shared = map.get(key)
          if (shared) {
            shared.users++
            piece.bent = { state, revision: state?.revision, hero, nose, mesh: shared, sharedHero: { map, key, held: shared }, usedAt: nowMs }
            return shared
          }
          if (!allowUpload || (budget && budget.remaining <= 0)) {
            return { faces: piece.faces, first: 0, count: 0, glass: 0, hasLamp: false }
          }
          if (budget) budget.remaining--
          shared = { ...upload(piece.born, undefined, [], false, piece), users: 1 }
          map.set(key, shared)
          piece.bent = { state, revision: state?.revision, hero, nose, mesh: shared, sharedHero: { map, key, held: shared }, usedAt: nowMs }
          return shared
        }
      }
      if (!allowUpload || (budget && budget.remaining <= 0)) {
        return hero ? { faces: piece.faces, first: 0, count: 0, glass: 0, hasLamp: false } : piece
      }
      if (budget) budget.remaining--
      piece.bent = { state, revision: state?.revision, hero, nose, mesh: upload(piece.born, state, nose ? [nose] : [], false, hero ? piece : undefined), usedAt: nowMs }
    } else if (allowUpload) {
      piece.bent.usedAt = nowMs
    }
    return piece.bent.mesh
  }

  /** Minimum live piece count before auto-staging/dispatching the GPU indirect culler during `prepare()` / `draw()`. */
  const CULLER_BATCH_THRESHOLD = 16

  const live = new Set<Held>()
  /** Dense swap-remove array of live pieces for zero-allocation indexed iteration during big debris collapses. */
  const liveList: Held[] = []
  /** Faces already on the GPU, by the array they came from: many pieces of one look (the street's cars, #450) draw from one buffer. */
  const common = new WeakMap<Uint32Array, Shared>()
  // A look's far levels, kept with its faces on the GPU (`Shared`), made once for all pieces of it.
  interface FarLevel extends Faces { bytes: number }
  interface FarSet { source: Uint32Array; levels: Map<number, FarLevel | 'asked' | 'failed'>; usedAt: number }
  const farSets = new Map<Shared, FarSet>()
  const farOn = !/[?&]pieceLod=0(&|$)/.test(globalThis.location?.search ?? '')
  let farBytes = 0, farWorker: Worker | null = null, farRest: ReturnType<typeof setTimeout> | null = null, farKey = 0, farSweptAt = 0
  const farAsks = new Map<number, { set: FarSet; by: number }>()
  const dropLevel = (set: FarSet, by: number) => {
    const level = set.levels.get(by)
    set.levels.delete(by)
    if (level && typeof level === 'object') { farBytes -= level.bytes; release(level) }
  }
  const dropFar = (held: Shared) => {
    const set = farSets.get(held)
    if (!set) return
    farSets.delete(held)
    for (const by of [...set.levels.keys()]) dropLevel(set, by)
  }
  const restFarWorker = () => {
    if (farRest) clearTimeout(farRest)
    farRest = setTimeout(() => {
      farRest = null
      if (farAsks.size || !farWorker) return
      farWorker.terminate()
      farWorker = null
    }, FAR_WORKER_REST_MS)
  }
  const farFailed = (why: string) => {
    for (const { set, by } of farAsks.values()) set.levels.set(by, 'failed')
    farAsks.clear()
    farWorker?.terminate()
    farWorker = null
    console.warn(`pieces: far levels are off: ${why}`)
  }
  const takeFar = (answer: PieceLodAnswer) => {
    const asked = farAsks.get(answer.key)
    if (!asked) return
    farAsks.delete(answer.key)
    if (!farAsks.size) restFarWorker()
    const { set, by } = asked
    // Dropped while it was made (its look gone, or an older ask): nothing to keep.
    if (set.levels.get(by) !== 'asked') return
    if ('error' in answer || !answer.faces.length) { set.levels.set(by, 'failed'); return }
    const count = answer.faces.length >>> 1, words = new Uint32Array(count * 6)
    let hasLamp = false
    for (let f = 0; f < count; f++) {
      const b = answer.faces[f * 2 + 1]
      if (((b >>> 16) & 15) === 15) hasLamp = true
      words[f * 6] = answer.faces[f * 2]; words[f * 6 + 1] = b
      words[f * 6 + 2] = answer.smooth[f * 4]; words[f * 6 + 3] = answer.smooth[f * 4 + 1]
      words[f * 6 + 4] = answer.smooth[f * 4 + 2]; words[f * 6 + 5] = answer.smooth[f * 4 + 3]
    }
    const faces = device.createBuffer({ label: 'piece far level', size: words.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(faces, 0, words)
    set.levels.set(by, { faces, first: 0, count, glass: 0, hasLamp, bytes: words.byteLength })
    farBytes += words.byteLength
  }
  /** Asks the worker for a look's level `by` times coarser; false when two are being made already. */
  const askFar = (set: FarSet, born: Born, cell: number, by: number): boolean => {
    if (farAsks.size >= 2) return false
    if (!farWorker) {
      try {
        farWorker = shareCore(new Worker(new URL(`./piece-lod.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' }))
      } catch (e) {
        farFailed(e instanceof Error ? e.message : String(e))
        return false
      }
      farWorker.onmessage = (e: MessageEvent<PieceLodAnswer>) => takeFar(e.data)
      farWorker.onerror = (e) => farFailed(`worker error: ${e.message || 'unknown'}`)
    }
    if (farRest) { clearTimeout(farRest); farRest = null }
    const key = ++farKey
    const faces = born.faces.slice()
    set.levels.set(by, 'asked')
    farAsks.set(key, { set, by })
    farWorker.postMessage({ key, faces, size: born.size, by, reach: farReach(cell, by) } satisfies PieceLodAsk, [faces.buffer])
    return true
  }
  /** Once a second: levels not drawn for a while go, and the least lately drawn while over the cap. */
  const sweepFar = (now: number) => {
    if (now - farSweptAt < 1000) return
    farSweptAt = now
    for (const [held, set] of farSets) if (now - set.usedAt > FAR_IDLE_MS) dropFar(held)
    if (farBytes <= FAR_BYTES_CAP) return
    const byAge = [...farSets].sort((a, b) => a[1].usedAt - b[1].usedAt)
    for (const [held] of byAge) {
      if (farBytes <= FAR_BYTES_CAP) break
      dropFar(held)
    }
  }
  /** Whether a piece may be drawn at a far level: a plain fine look, unbroken, made of enough faces, not a cropped or hero one. */
  const farFits = (piece: Held): boolean =>
    farOn && piece.cell < 4 && piece.count >= FAR_MIN_FACES && piece.held.count === piece.count && !piece.hero && !piece.bent && !piece.ghost
    && !piece.deform?.dentCount && !piece.opening && !piece.texOffset && !piece.detailSpan && !piece.croppedDetail
    && !!piece.born.smooth && piece.born.size[0] <= 1024 && piece.born.size[1] <= 1024 && piece.born.size[2] <= 1024
  /** The level a visible piece is drawn at this frame (asking for the levels it will want soon), and that level's faces; `piece.farBy` is set. */
  const farFaces = (piece: Held, cellPx: number, now: number): FarLevel | null => {
    if (!farFits(piece)) { piece.farBy = 1; return null }
    // (Nothing to make or keep for a piece that will not want a level soon.)
    if (cellPx * FAR_LEVELS[FAR_LEVELS.length - 1] > FAR_ASK_PX && piece.farBy === 1) return null
    let set = farSets.get(piece.held)
    if (set && set.source !== piece.born.faces) { dropFar(piece.held); set = undefined }
    if (!set) farSets.set(piece.held, (set = { source: piece.born.faces, levels: new Map(), usedAt: now }))
    set.usedAt = now
    for (const by of FAR_LEVELS) if (cellPx * by <= FAR_ASK_PX && !set.levels.has(by) && !askFar(set, piece.born, piece.cell, by)) break
    const want = farLevel(cellPx, piece.farBy)
    // The coarsest made that is no coarser than wanted; as it is until one is.
    for (const by of FAR_LEVELS) {
      if (by > want) continue
      const level = set.levels.get(by)
      if (level && typeof level === 'object') { piece.farBy = by; return level }
    }
    piece.farBy = 1
    return null
  }
  // Pre-allocated parallel arrays for visible pieces (zero per-frame `{ piece, faces }` allocations).
  const visiblePieces: Held[] = []
  const visibleFaces: Faces[] = []
  const visibleOffsets: number[] = []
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
  const cullEye: [number, number, number] = [0, 0, 0]
  const cullCam: GpuCamera = {
    eye: cullEye,
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 1,
  }
  const initCuller = culler as IndirectCuller | null
  const telemetry: PiecesStats = {
    total: 0,
    visible: 0,
    culled: 0,
    faces: 0,
    glassPieces: 0,
    gpuCullerReady: initCuller !== null,
    gpuCullerSubgroups: initCuller?.usesSubgroups ?? false,
    gpuCullerDispatches: 0,
    lastStagedCount: 0,
    lastPrepareMs: 0,
    far: 0,
    farSpared: 0,
    farLevels: 0,
    farBytes: 0,
    farAsked: 0,
  }
  onCullerReady = (c) => {
    telemetry.gpuCullerReady = c !== null
    telemetry.gpuCullerSubgroups = c?.usesSubgroups ?? false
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
        const prev = detailHeld[layer].image
        detailHeld[layer].image = image
        detailUpload(image, layer)
        if (prev && prev !== image) {
          const done = device.queue.onSubmittedWorkDone?.()
          if (done) void done.then(() => prev.close(), () => prev.close())
          else prev.close()
        }
      }
      if (layer < 0) {
        layer = detailHeld.length
        detailHeld.push({ key, image })
        const old = detailTexture
        detailTexture = device.createTexture({ label: 'pieces detail', size: [DETAIL_SIZE[0], DETAIL_SIZE[1], detailHeld.length], mipLevelCount: DETAIL_MIPS, format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
        detailHeld.forEach((d, i) => detailUpload(d.image, i))
        ownBind = bindOwn()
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
    list() { return liveList },
    get count() { return liveList.length },
    get culler() { return culler },
    get faces() { let n = 0; for (let i = 0; i < liveList.length; i++) n += facesOf(liveList[i], false).count; return n },
    stats() { return telemetry },
    add(born, share = false) {
      let made = share ? common.get(born.faces) : undefined
      if (!made) {
        made = { ...upload(born, undefined, [], !share), users: 0 }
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
        farBy: 1,
        destroy() {
          if (!live.delete(piece)) return
          const last = liveList.pop()!
          if (last !== piece) {
            liveList[piece.slot] = last
            last.slot = piece.slot
          }
          piece.slot = -1
          releaseWornHero(piece.hero)
          piece.hero = undefined
          piece.skin = undefined
          piece.opening = undefined
          piece.cracks = undefined
          if (piece.bent) releaseBent(piece)
          if (--piece.held.users === 0) {
            dropFar(piece.held)
            release(piece.held)
            if (common.get(piece.born.faces) === piece.held) common.delete(piece.born.faces)
          }
        },
      }
      live.add(piece)
      liveList.push(piece)
      return piece
    },
    refit(p, faces, smooth) {
      const piece = p as Held
      if (!live.has(piece) || piece.held.users !== 1 || common.get(piece.born.faces) === piece.held) return
      release(piece.held)
      if (piece.bent) releaseBent(piece)
      piece.born.faces = faces
      piece.born.smooth = smooth
      piece.held = { ...upload(piece.born, undefined, [], false), users: 1 }
      piece.faces = piece.held.faces; piece.first = piece.held.first; piece.count = piece.held.count; piece.glass = piece.held.glass; piece.hasLamp = piece.held.hasLamp
      piece.hasPrev = false
    },
    cull(encoder, to, view) {
      if (!culler || !liveList.length) {
        telemetry.lastStagedCount = 0
        return 0
      }
      const aspect = to.size[0] / to.size[1]
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      const anchorX = Math.floor(ex / 64) * 64, anchorY = Math.floor(ey / 64) * 64, anchorZ = Math.floor(ez / 64) * 64
      cullEye[0] = ex - anchorX; cullEye[1] = ey - anchorY; cullEye[2] = ez - anchorZ
      cullCam.forward = view.forward; cullCam.right = view.right; cullCam.up = view.up; cullCam.tanHalf = view.tanHalf

      const n = liveList.length
      const maxSlots = culler.maxInstances
      let staged = 0
      for (let idx = 0; idx < n && staged < maxSlots; idx++) {
        const piece = liveList[idx]
        if (!piece.cell || !piece.count || piece.meshDrawn) continue
        const [x, y, z, w] = piece.rot, b = piece.born, cell = piece.cell
        const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
        const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
        const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
        const midX = b.size[0] * 0.5, midY = b.size[1] * 0.5, midZ = b.size[2] * 0.5
        const deformPad = piece.deform?.dentCount ? 2.0 : 0.0
        const hx = midX * cell + deformPad, hy = midY * cell + deformPad, hz = midZ * cell + deformPad
        const ox = (midX - b.com[0]) * cell, oy = (midY - b.com[1]) * cell, oz = (midZ - b.com[2]) * cell
        const cx = piece.pos[0] + m00 * ox + m01 * oy + m02 * oz - anchorX
        const cy = piece.pos[1] + m10 * ox + m11 * oy + m12 * oz - anchorY
        const cz = piece.pos[2] + m20 * ox + m21 * oy + m22 * oz - anchorZ
        const exA = Math.abs(m00) * hx + Math.abs(m01) * hy + Math.abs(m02) * hz
        const eyA = Math.abs(m10) * hx + Math.abs(m11) * hy + Math.abs(m12) * hz
        const ezA = Math.abs(m20) * hx + Math.abs(m21) * hy + Math.abs(m22) * hz
        const rad = Math.hypot(hx, hy, hz)
        const bucket = piece.glass > 0 ? 1 : 0
        culler.setInstance(
          staged,
          cx, cy, cz, rad,
          cx - exA, cy - eyA, cz - ezA,
          cx + exA, cy + eyA, cz + ezA,
          4, 0, idx, bucket,
        )
        staged++
      }
      telemetry.lastStagedCount = staged
      if (staged > 0) {
        culler.upload(staged)
        culler.dispatch(encoder, {
          instanceCount: staged,
          camera: cullCam,
          aspect,
          near: NEAR,
          far: FAR,
          testAabb: true,
          writeMultiDraw: true,
          updateBuckets: true,
        })
        telemetry.gpuCullerDispatches++
      }
      return staged
    },
    warm,
    prepare(to, view, sun, mirrors = true, encoder, minYCells, temporal, advanceHistory = true) {
      const t0 = performance.now()
      const n = liveList.length
      if (!n || !pipeline || !pipelineVel || !piecesMod || !nearest || !tint || !glint || !nearestVel || !tintVel || !glintVel) {
        visibleCount = 0
        preparedGlass = false
        if (visiblePieces.length) { visiblePieces.length = 0; visibleFaces.length = 0; visibleOffsets.length = 0 }
        telemetry.total = n; telemetry.visible = 0; telemetry.culled = 0
        telemetry.faces = 0; telemetry.glassPieces = 0; telemetry.lastStagedCount = 0
        telemetry.lastPrepareMs = performance.now() - t0
        if (n) void warm()
        return false
      }
      preparedAlpha = format !== 'rgba16float' && to.format === 'rgba16float'
      if (preparedAlpha && !alphaPipes) alphaPipes = [
        device.createRenderPipeline(drawn(piecesMod, 'fs', undefined, false, false, true, 'rgba16float')),
        device.createRenderPipeline(drawn(piecesMod, 'fs_near', undefined, true, false, true, 'rgba16float')),
        device.createRenderPipeline(drawn(piecesMod, 'fs_tint', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, false, false, true, 'rgba16float')),
        device.createRenderPipeline(drawn(piecesMod, 'fs_glint', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, false, false, true, 'rgba16float')),
      ]
      visibleCount = 0
      preparedGlass = false
      preparedWriteVel = Boolean(temporal?.writeVelocity)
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
        prevVP = viewProjection(prevCamWrap, temporal!.prevAspect, NEAR, FAR)
      }

      // Extract 6 inward-pointing frustum planes in anchor-relative space (exact match with `createIndirectCuller`, zero GC).
      cullEye[0] = ex - anchorX; cullEye[1] = ey - anchorY; cullEye[2] = ez - anchorZ
      cullCam.forward = view.forward; cullCam.right = view.right; cullCam.up = view.up; cullCam.tanHalf = view.tanHalf
      writeFrustumPlanesFromCamera(frustumPlanes, 0, cullCam, aspect, NEAR, FAR)
      ensureUniformCap(n)
      const f = uniformF32, i32 = uniformI32
      const eye0 = cullEye[0], eye1 = cullEye[1], eye2 = cullEye[2], tanHalf = view.tanHalf
      const sun0 = sun[0], sun1 = sun[1], sun2 = sun[2]
      const smoothF = smooth ? (shaped ? 2 : 1) : 0, mirrorsF = mirrors ? 1 : 0
      const debugCode = DEBUG_VIEW_CODES[debugView] ?? 0

      const stageGpuCull = culler !== null && encoder !== undefined && n >= CULLER_BATCH_THRESHOLD
      const maxCullSlots = culler ? culler.maxInstances : 0
      let staged = 0
      let activeTotal = 0
      let culled = 0
      let drawnFaces = 0
      let glassPieces = 0
      let farPieces = 0, farSpared = 0
      const pxHigh = to.size[1]
      if (farSets.size) sweepFar(t0)

      const sweepBent = DEVICE === 'phone' && minYCells === undefined
      const uploadBudget = { remaining: 1 }
      for (let idx = 0; idx < n; idx++) {
        const piece = liveList[idx]
        // A piece of no size or no faces is not drawn: a living thing's own cells while it wears a finer look (living.ts), or what is held out of sight.
        if (!piece.cell || !piece.count || piece.meshDrawn) {
          if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= 3_000) releaseBent(piece)
          continue
        }
        if (minYCells !== undefined && piece.pos[1] < minYCells) {
          culled++
          continue
        }
        if (farCut !== Infinity) {
          const fdx = piece.pos[0] - ex, fdy = piece.pos[1] - ey, fdz = piece.pos[2] - ez
          if (fdx * fdx + fdy * fdy + fdz * fdz > farCut * farCut) { culled++; continue }
        }
        activeTotal++
        const [x, y, z, w] = piece.rot, b = piece.born, cell = piece.cell
        const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
        const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
        const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
        // Anchor-relative bounding sphere + tight rotated-OBB AABB bounds (matches `createIndirectCuller`).
        const midX = b.size[0] * 0.5, midY = b.size[1] * 0.5, midZ = b.size[2] * 0.5
        const deformPad = piece.deform?.dentCount ? 2.0 : 0.0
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

        if (stageGpuCull && staged < maxCullSlots) {
          culler!.setInstance(
            staged,
            cx, cy, cz, rad,
            minX, minY, minZ,
            maxX, maxY, maxZ,
            4, 0, idx, piece.glass > 0 ? 1 : 0,
          )
          staged++
        }

        if (!testFrustum6(cx, cy, cz, rad, minX, minY, minZ, maxX, maxY, maxZ)) {
          if (sweepBent && piece.bent && t0 - piece.bent.usedAt >= 3_000) releaseBent(piece)
          culled++
          continue
        }

        // Its far level (#957), by how big one of its cells is on the picture.
        const far = farFaces(piece, pieceCellPx(cell, Math.hypot(cx - eye0, cy - eye1, cz - eye2), view.tanHalf, pxHigh), t0)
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
        packDeformUniforms(piece.deform, f, base + DEFORM_AT)
        const cracks = piece.cracks, gc = piece.deform?.glassCrack
        for (let k = 0; k < 4; k++) {
          const c = cracks?.[k], strength = gc ? gc[k] : 0, o = base + CRACKS_AT + k * 4
          if (c && strength > 0) { f[o] = c[0]; f[o + 1] = c[1]; f[o + 2] = c[2]; f[o + 3] = strength }
          else { f[o] = 0; f[o + 1] = 0; f[o + 2] = 0; f[o + 3] = 0 }
        }
        const lm = piece.lampMask, lo = base + LAMP_MASK_AT
        if (lm) { f[lo] = lm[0]; f[lo + 1] = lm[1]; f[lo + 2] = lm[2]; f[lo + 3] = lm[3] }
        else { f[lo] = 1; f[lo + 1] = 1; f[lo + 2] = 1; f[lo + 3] = 1 }
        const to = piece.texOffset, xo = base + TEX_OFF_CHAR_AT
        if (to) { f[xo] = to[0]; f[xo + 1] = to[1]; f[xo + 2] = to[2] }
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
        const pm00 = 1 - 2 * (pyq * pyq + pzq * pzq), pm10 = 2 * (pxq * pyq + pzq * pwq), pm20 = 2 * (pxq * pzq - pyq * pwq)
        const pm01 = 2 * (pxq * pyq - pzq * pwq), pm11 = 1 - 2 * (pxq * pxq + pzq * pzq), pm21 = 2 * (pyq * pzq + pxq * pwq)
        const pm02 = 2 * (pxq * pzq + pyq * pwq), pm12 = 2 * (pyq * pzq - pxq * pwq), pm22 = 1 - 2 * (pxq * pxq + pyq * pyq)
        f[tOff + 0] = piece.prevPos[0] - anchorX; f[tOff + 1] = piece.prevPos[1] - anchorY; f[tOff + 2] = piece.prevPos[2] - anchorZ; f[tOff + 3] = objValid ? 1 : 0
        f[tOff + 4] = pm00; f[tOff + 5] = pm10; f[tOff + 6] = pm20; f[tOff + 7] = jx
        f[tOff + 8] = pm01; f[tOff + 9] = pm11; f[tOff + 10] = pm21; f[tOff + 11] = jy
        f[tOff + 12] = pm02; f[tOff + 13] = pm12; f[tOff + 14] = pm22; f[tOff + 15] = hasPrevCam ? 1 : 0
        if (prevVP) f.set(prevVP, tOff + 16)
        else f.fill(0, tOff + 16, tOff + 32)
        let faces = facesOf(piece, true, t0, uploadBudget)
        if (far) {
          // The same piece in cells `by` times bigger: its middle, its middle of mass and its detail atlas's texels a
          // cell in those, and still lit as a fine thing (fineCells) where it is one.
          const by = piece.farBy, inv = 1 / by
          f[base + 11] = midX * inv; f[base + 15] = midY * inv; f[base + 19] = midZ * inv
          f[base + 23] = cell * by
          f[base + 28] = b.com[0] * inv; f[base + 29] = b.com[1] * inv; f[base + 30] = b.com[2] * inv
          if (cell < 1) i32[base + 27] |= 256
          const detail = piece.detail ?? 0, texels = detail & 63
          f[base + 47] = detail >= 64 && texels * by < 64 ? detail - texels + texels * by : 0
          farPieces++
          farSpared += faces.count - far.count
          faces = far
        }
        if (faces.glass) { preparedGlass = true; glassPieces++ }
        drawnFaces += faces.count
        visiblePieces[visibleCount] = piece
        visibleFaces[visibleCount] = faces
        visibleOffsets[visibleCount] = visibleCount * uniformStride
        visibleCount++
      }
      // Clear trailing slots so destroyed pieces and their `skin`/mesh buffers are never pinned across frames (#544).
      if (visiblePieces.length > visibleCount) {
        visiblePieces.length = visibleCount
        visibleFaces.length = visibleCount
        visibleOffsets.length = visibleCount
      }

      if (visibleCount > 0) {
        device.queue.writeBuffer(uniformBuf, 0, uniformStage, 0, visibleCount * uniformStride)
      }

      if (encoder && culler && staged > 0) {
        culler.upload(staged)
        culler.dispatch(encoder, {
          instanceCount: staged,
          camera: cullCam,
          aspect,
          near: NEAR,
          far: FAR,
          testAabb: true,
          writeMultiDraw: true,
          updateBuckets: true,
        })
        telemetry.gpuCullerDispatches++
      }

      telemetry.total = activeTotal
      telemetry.visible = visibleCount
      telemetry.culled = culled
      telemetry.faces = drawnFaces
      telemetry.glassPieces = glassPieces
      telemetry.lastStagedCount = staged
      telemetry.far = farPieces
      telemetry.farSpared = farSpared
      telemetry.farLevels = 0
      for (const set of farSets.values()) for (const level of set.levels.values()) if (typeof level === 'object') telemetry.farLevels++
      telemetry.farBytes = farBytes
      telemetry.farAsked = farAsks.size
      telemetry.lastPrepareMs = performance.now() - t0

      if (advanceHistory) for (let idx = 0; idx < n; idx++) {
        const piece = liveList[idx]
        if (!piece.cell || !piece.count || piece.meshDrawn) { piece.hasPrev = false; continue }
        piece.prevPos[0] = piece.pos[0]; piece.prevPos[1] = piece.pos[1]; piece.prevPos[2] = piece.pos[2]
        piece.prevRot[0] = piece.rot[0]; piece.prevRot[1] = piece.rot[1]; piece.prevRot[2] = piece.rot[2]; piece.prevRot[3] = piece.rot[3]
        piece.hasPrev = true
      }

      if (!visibleCount) return false
      preparedPanes = march.panes(to.allocSize ?? to.size)
      preparedMirrors = mirrors
      return true
    },
    record(pass) {
      if (!visibleCount || !preparedPanes) return
      if (!pipeline || !pipelineVel) return
      pass.setPipeline(preparedAlpha && alphaPipes ? alphaPipes[0] : preparedWriteVel ? pipelineVel : pipeline)
      pass.setBindGroup(1, litFor(preparedPanes))
      let boundVbo: GPUBuffer | null = null
      for (let i = 0; i < visibleCount; i++) {
        const faces = visibleFaces[i], solid = faces.count - faces.glass
        // The solid faces.
        if (solid > 0) {
          pass.setBindGroup(0, ownBind, [visibleOffsets[i]])
          if (faces.faces !== boundVbo) {
            pass.setVertexBuffer(0, faces.faces)
            boundVbo = faces.faces
          }
          pass.draw(4, solid, 0, faces.first)
        }
      }
    },
    recordGlass(pass) {
      if (!visibleCount || !preparedPanes) return
      // The glass of those that have any: its nearest pane's depth, what is behind it tinted, then what it adds of
      // itself. With mirrors off it is still seen through (#74): a pale face there was a car's every window opaque
      // from its own seat.
      if (preparedGlass && nearest && tint && glint && nearestVel && tintVel && glintVel) {
        pass.setBindGroup(1, litFor(preparedPanes))
        const pipes = preparedAlpha && alphaPipes ? alphaPipes.slice(1, preparedMirrors ? 4 : 3) : preparedWriteVel
          ? (preparedMirrors ? [nearestVel, tintVel, glintVel] : [nearestVel, tintVel])
          : (preparedMirrors ? [nearest, tint, glint] : [nearest, tint])
        for (const panes of pipes) {
          pass.setPipeline(panes)
          let boundVbo: GPUBuffer | null = null
          for (let i = 0; i < visibleCount; i++) {
            const faces = visibleFaces[i]
            if (!faces.glass) continue
            pass.setBindGroup(0, ownBind, [visibleOffsets[i]])
            if (faces.faces !== boundVbo) {
              pass.setVertexBuffer(0, faces.faces)
              boundVbo = faces.faces
            }
            pass.draw(4, faces.glass, 0, faces.first + faces.count - faces.glass)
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
        const faces = visibleFaces[i], solid = faces.count - faces.glass
        if (solid > 0) {
          pass.setBindGroup(0, ownBind, [visibleOffsets[i]])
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
        if (!faces.glass) continue
        pass.setBindGroup(0, ownBind, [visibleOffsets[i]])
        if (faces.faces !== boundVbo) {
          pass.setVertexBuffer(0, faces.faces)
          boundVbo = faces.faces
        }
        pass.draw(4, faces.glass, 0, faces.first + faces.count - faces.glass)
      }
    },
    draw(encoder, to, view, sun, timing, mirrors = true, sharedPass) {
      // Never start a compute pass when already inside an active `sharedPass`; otherwise dispatch GPU indirect culler for large debris batches.
      const cullEncoder = !sharedPass && liveList.length >= CULLER_BATCH_THRESHOLD ? encoder : undefined
      const ready = self.prepare(to, view, sun, mirrors, cullEncoder)
      if (!ready && !(timing && liveList.length)) return
      if (sharedPass && !timing) { if (ready) { self.record(sharedPass); self.recordGlass(sharedPass) } return }
      const pass = encoder.beginRenderPass({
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
        if (!piece.hasLamp || !piece.cell || !piece.count || piece.ghost) continue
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
        if (!piece.cell || !piece.count || piece.ghost) continue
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
  }
  return self
}
