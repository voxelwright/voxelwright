// The skinned characters' WGSL: instancing, skinning compute, shadows, the GI probe and the lit surface (#1603: split from characters.ts).
import { CAMERA_NEAR_DITHER_WGSL, CHAR_NEAR_FADE_END, CHAR_NEAR_FADE_START } from '../../engine/page/husk-materials.ts'
import { GHOST_WGSL } from '../../engine/page/ghost-look.ts'
import { DYN_SHADOW_STRUCTS_WGSL, dynamicShadowBindings, DYNAMIC_SHADOW_WGSL } from '../../engine/page/march-shade-wgsl.ts'
import { giSpecularBindings, GI_SPECULAR_WGSL } from '../../engine/page/gi.ts'
import { GLOBALS, SUNLIT, LIGHT } from '../../engine/page/march.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from '../../engine/page/lights.ts'
import { CHARACTER_LIGHTING } from '../../engine/page/character-lighting.ts'
import { PEOPLE_LAMPLIGHT_WGSL } from '../../engine/page/people.ts'

/** Faces of a body's ambient cube: +x, -x, +y, -y, +z, -z. */
export const GI_PROBE_FACES = 6
/**
 * How high above the feet a body's ambient probe sits (cells): the waist of a 17.6-cell person, so the -y face sees
 * the ground it stands on and the +y face the sky or awning over it.
 */
export const GI_PROBE_HEIGHT = 9
/** Each face is five cones: the axis and four tilted 45 degrees from it, each this tangent of a half-angle (30 deg). */
export const GI_PROBE_CONE_TAN = 0.577
export const CHAR_INST_WGSL = /* wgsl */ `
struct CharInst {
  model: mat4x4f,
  prevModel: mat4x4f,
  jointOffset: u32,
  jointCount: u32,
  feetY: f32,
  // 1 when the model carries a baked per-vertex ambient occlusion (#1066), else the height ramp stands in for it
  hasAo: f32,
  // How much of the body is drawn: 1 whole, falling to 0 over the outer band of the draw radius (#1097), dithered
  fade: f32,
  turn: f32, wear: f32, exposure: f32,
  // How far they are gone into passive mode, 0 to 1: drawn see-through (ghost-look.ts)
  ghost: f32, _g0: f32, _g1: f32, _g2: f32,
}
`
export const CHAR_COMMON_WGSL = /* wgsl */ `
struct FrameU {
  vp: mat4x4f,
  prevVp: mat4x4f,
  eye: vec3f, hasPrevCam: f32,
  ndcJitter: vec2f, res: vec2f,
  block: vec2f, lamps: f32,
  // 1: draw only the ambient occlusion term (?charDebug=ao), to look at the bake on its own
  debugAo: f32,
  // xyz: the anchor that every position here is relative to (absolute cells), w: dynamic sun shadow map is live
  anchor: vec3f, dynOn: f32,
  // x: this frame's GI ambient probes are live (1) or not (0), y: the march's GI gain, z: phone or minimum quality, w: ghost-look.ts ghostPhase
  giOn: f32, giGain: f32, low: f32, ghostPhase: f32,
}
${CHAR_INST_WGSL}
${CAMERA_NEAR_DITHER_WGSL}
${GHOST_WGSL}
// Screen-door dither for a fading body: delegates to shared temporally-stable blue-noise IGN (#1557).
fn fadeDither(pix: vec2f) -> f32 {
  return blueNoiseDither(pix);
}
@group(0) @binding(0) var<uniform> u: FrameU;
@group(0) @binding(1) var<storage, read> instances: array<CharInst>;
@group(0) @binding(2) var<storage, read> currJoints: array<mat4x4f>;
@group(0) @binding(3) var<storage, read> prevJoints: array<mat4x4f>;

fn skinMatrix(base: u32, jCount: u32, j: vec4<u32>, w: vec4f, usePrev: bool) -> mat4x4f {
  let wSum = w.x + w.y + w.z + w.w;
  if (wSum < 0.0001 || jCount == 0u) {
    return mat4x4f(vec4f(1, 0, 0, 0), vec4f(0, 1, 0, 0), vec4f(0, 0, 1, 0), vec4f(0, 0, 0, 1));
  }
  let inv = 1.0 / wSum;
  let wn = w * inv;
  let maxJ = jCount - 1u;
  let j0 = base + min(j.x, maxJ);
  let j1 = base + min(j.y, maxJ);
  let j2 = base + min(j.z, maxJ);
  let j3 = base + min(j.w, maxJ);
  if (usePrev) {
    return prevJoints[j0] * wn.x + prevJoints[j1] * wn.y + prevJoints[j2] * wn.z + prevJoints[j3] * wn.w;
  }
  return currJoints[j0] * wn.x + currJoints[j1] * wn.y + currJoints[j2] * wn.z + currJoints[j3] * wn.w;
}
`
/**
 * Depth-only skinned caster into one dynamic sun shadow cascade (#1066): the same joint palette as the colour pass,
 * projected the way `dynamic-shadows.ts` projects its boxes. `sel.delta` is the people anchor minus the cascade's
 * snapped origin, subtracted in f64 on the CPU so no absolute coordinate reaches f32.
 */
export const CHAR_SHADOW_WGSL = /* wgsl */ `
${CHAR_COMMON_WGSL}
${DYN_SHADOW_STRUCTS_WGSL}
struct ShadowSel { delta: vec4f }
@group(1) @binding(0) var<uniform> dynShadow: DynShadowUniforms;
@group(1) @binding(1) var<uniform> sel: ShadowSel;

@vertex fn vs_shadow(
  @builtin(instance_index) instIdx: u32,
  @location(0) p: vec3f,
  @location(4) joints: vec4<u32>,
  @location(5) weights: vec4f,
) -> @builtin(position) vec4f {
  let inst = instances[instIdx];
  let sm = skinMatrix(inst.jointOffset, inst.jointCount, joints, weights, false);
  let worldP = (inst.model * vec4f((sm * vec4f(p, 1.0)).xyz, 1.0)).xyz;
  let c = dynShadow.cascades[u32(sel.delta.w)];
  let rel = worldP + sel.delta.xyz;
  let ndcX = dot(rel, c.axisUTexel.xyz) * c.originInvR.w;
  let ndcY = dot(rel, c.axisVInvDepth.xyz) * c.originInvR.w;
  let depth = max((c.axisSDepthHalf.w - dot(rel, c.axisSDepthHalf.xyz)) * c.axisVInvDepth.w, 0.0);
  return vec4f(ndcX, ndcY, depth, 1.0);
}
`
/**
 * One ambient cube per drawn body from the voxel GI's radiance cache (#1066): six faces, each the cosine-weighted mean
 * of five cones through the cascades (`GI_SPECULAR_WGSL` `giSpecCone`), so a face holds what `giTex` holds for a wall
 * facing that way (irradiance over pi). Probe positions are absolute cells in f32, as `giSpecCone` keeps its cascade
 * origins: in San Francisco that is 0.06 cells of error against 8-cell voxels, which trilinear filtering hides.
 * Fixed cone directions and no history: instance slots are reassigned every frame, so a blend would bleed between
 * people, and the filtered cascades already change smoothly as a body walks through them.
 */
export const CHAR_GI_PROBE_WGSL = /* wgsl */ `
${CHAR_INST_WGSL}
struct ProbeU {
  // xyz: the anchor instance positions are relative to (absolute cells), w: bodies to probe
  anchor: vec3f, count: u32,
}
@group(0) @binding(0) var<uniform> pu: ProbeU;
@group(0) @binding(1) var<storage, read> instances: array<CharInst>;
@group(0) @binding(2) var<storage, read_write> probes: array<vec4f>;
${giSpecularBindings(1, 0)}
${GI_SPECULAR_WGSL}

fn probeAxis(face: u32) -> vec3f {
  let s = select(-1.0, 1.0, (face & 1u) == 0u);
  if (face < 2u) { return vec3f(s, 0.0, 0.0); }
  if (face < 4u) { return vec3f(0.0, s, 0.0); }
  return vec3f(0.0, 0.0, s);
}

@compute @workgroup_size(64) fn cs_probe(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= pu.count * ${GI_PROBE_FACES}u) { return; }
  let inst = instances[idx / ${GI_PROBE_FACES}u];
  let axis = probeAxis(idx % ${GI_PROBE_FACES}u);
  let at = vec3f(inst.model[3].x, inst.feetY + ${GI_PROBE_HEIGHT.toFixed(1)}, inst.model[3].z) + pu.anchor;
  let helper = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(axis.y) > 0.5);
  let t = normalize(cross(helper, axis));
  let b = cross(axis, t);
  let centre = giSpecCone(at, axis, ${GI_PROBE_CONE_TAN}, 0.5);
  var sum = centre.rgb;
  var weight = 1.0;
  let tilt = 0.70710678;
  for (var k = 0u; k < 4u; k++) {
    let ang = f32(k) * 1.57079633;
    let dir = normalize(axis * tilt + (t * cos(ang) + b * sin(ang)) * tilt);
    sum += giSpecCone(at, dir, ${GI_PROBE_CONE_TAN}, 0.5).rgb * tilt;
    weight += tilt;
  }
  let mean = sum / weight;
  // NaN fails the comparison and becomes 0, as in sampleSpecularGI.
  probes[idx] = vec4f(min(select(vec3f(0.0), mean, mean >= vec3f(0.0)), vec3f(60000.0)), centre.a);
}
`
// Three tightly packed records per vertex, shared by vertex and compute
// skinning. Keep position and history in f32 for subpixel TAA velocity.
export const SKIN_VERTEX = /* wgsl */ `
struct Posed { p: vec4f, prev: vec4f, tangent: vec4f }
fn poseVertex(inst: CharInst, p: vec3f, n: vec3f, t: vec3f, j: vec4u, w: vec4f) -> Posed {
  let sm = skinMatrix(inst.jointOffset, inst.jointCount, j, w, false);
  let prev = skinMatrix(inst.jointOffset, inst.jointCount, j, w, true);
  let normal = (sm * vec4f(n, 0.0)).xyz;
  return Posed(vec4f((sm * vec4f(p, 1.0)).xyz, normal.x),
    vec4f((prev * vec4f(p, 1.0)).xyz, normal.y), vec4f((sm * vec4f(t, 0.0)).xyz, normal.z));
}
`
export const CHAR_COMPUTE_WGSL = /* wgsl */ `
${CHAR_COMMON_WGSL}
${SKIN_VERTEX}
@group(1) @binding(0) var<storage, read> mesh: array<vec4f>;
@group(1) @binding(1) var<storage, read> skin: array<vec4u>;
@group(1) @binding(2) var<storage, read> jobs: array<vec2u>;
@group(2) @binding(0) var<storage, read_write> posed: array<Posed>;

@compute @workgroup_size(64) fn cs_skin(@builtin(global_invocation_id) id: vec3u) {
  let v = id.x;
  if (v >= arrayLength(&skin)) { return; }
  let job = jobs[id.y];
  let a = mesh[3u*v];
  let b = mesh[3u*v+1u];
  let c = mesh[3u*v+2u];
  let s = skin[v];
  let j = vec4u(s.x & 65535u, s.x >> 16u, s.y & 65535u, s.y >> 16u);
  let w = vec4f(unpack2x16unorm(s.z), unpack2x16unorm(s.w));
  posed[job.y + v] = poseVertex(instances[job.x], a.xyz, vec3f(a.w, b.xy), vec3f(b.zw, c.x), j, w);
}
`
export const CHAR_WGSL = /* wgsl */ `
${CHAR_COMMON_WGSL}
${SKIN_VERTEX}
struct MatU {
  baseColor: vec4f,
  emissive: vec3f, metallic: f32,
  roughness: f32, alphaCutoff: f32, hasNormalMap: f32, isMask: f32,
  bindModel: mat4x4f,
  eyes: vec4f,
  // x: the roughness map's red channel is ambient occlusion (#2498)
  maps: vec4f,
}
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
@group(1) @binding(2) var panes: texture_2d<f32>;
@group(1) @binding(3) var<uniform> localLights: LocalLights;
${dynamicShadowBindings(1, 4)}
@group(1) @binding(7) var<storage, read> giProbes: array<vec4f>;
${DYNAMIC_SHADOW_WGSL}
${SUNLIT}
${LIGHT}
${localLightsEval()}

@group(2) @binding(0) var<uniform> mat: MatU;
@group(2) @binding(1) var baseTex: texture_2d<f32>;
@group(2) @binding(2) var normalTex: texture_2d<f32>;
@group(2) @binding(3) var mrTex: texture_2d<f32>;
@group(2) @binding(4) var texSampler: sampler;

@group(1) @binding(8) var skinTable: texture_2d<f32>;
${CHARACTER_LIGHTING}

const NIGHT_FILL = vec3f(0.62, 0.64, 0.74);
const NIGHT_EDGE = vec3f(0.040, 0.048, 0.066);

struct VertOut {
  @builtin(position) pos: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) worldNrm: vec3f,
  @location(2) worldTan: vec4f,
  @location(3) uv: vec2f,
  @location(4) currClip: vec4f,
  @location(5) prevClip: vec4f,
  @location(6) @interpolate(flat) slot: u32,
  @location(7) surface: vec4f,
  @location(8) bindPos: vec3f,
}

@vertex fn vs(
  @builtin(instance_index) instIdx: u32,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) t: vec4f,
  @location(3) uv: vec2f,
  @location(4) joints: vec4<u32>,
  @location(5) weights: vec4f,
  @location(6) aoIn: vec4f,
) -> VertOut {
  return projectVertex(instIdx, p, t.w, uv, aoIn, poseVertex(instances[instIdx], p, n, t.xyz, joints, weights));
}

@vertex fn vs_cached(
  @builtin(instance_index) instIdx: u32,
  @location(0) p: vec3f, @location(2) t: vec4f, @location(3) uv: vec2f,
  @location(4) local: vec4f, @location(5) prev: vec4f, @location(6) aoIn: vec4f, @location(7) tangent: vec4f,
) -> VertOut {
  return projectVertex(instIdx, p, t.w, uv, aoIn, Posed(local, prev, tangent));
}

fn projectVertex(instIdx: u32, p: vec3f, signT: f32, uv: vec2f, aoIn: vec4f, pose: Posed) -> VertOut {
  let inst = instances[instIdx];
  let worldP = (inst.model * vec4f(pose.p.xyz, 1.0)).xyz;
  let prevWorldP = (inst.prevModel * vec4f(pose.prev.xyz, 1.0)).xyz;
  let worldN = (inst.model * vec4f(pose.p.w, pose.prev.w, pose.tangent.w, 0.0)).xyz;
  let worldT = (inst.model * vec4f(pose.tangent.xyz, 0.0)).xyz;

  let currClip = u.vp * vec4f(worldP, 1.0);
  let prevClip = u.prevVp * vec4f(prevWorldP, 1.0);

  var out: VertOut;
  out.pos = vec4f(currClip.x - u.ndcJitter.x * currClip.w, currClip.y - u.ndcJitter.y * currClip.w, currClip.z, currClip.w);
  out.worldPos = worldP;
  out.worldNrm = worldN;
  out.worldTan = vec4f(worldT, signT);
  out.uv = uv;
  out.currClip = currClip;
  out.prevClip = prevClip;
  out.surface = aoIn;
  out.slot = instIdx;
  out.bindPos = (mat.bindModel * vec4f(p, 1.0)).xyz;
  return out;
}

${PEOPLE_LAMPLIGHT_WGSL}

// The sun's map holds a body in texels of 2 to 4 cm, coarser than a sleeve's folds. So a named body reads it a little
// off its own skin, over a disc turned by the camera's jitter (TAA makes eight reads into many), and leaves the last
// of the turn away from the sun to its own normals, where a map this coarse draws bars.
fn bodySunShadow(at: vec3f, n: vec3f, pix: vec2f) -> f32 {
  let c = dynShadow.cascades[0];
  let texel = c.axisUTexel.w;
  let start = at + n * texel * 0.9 + g.sun * texel * 0.8;
  let turn = 6.2831853 * fract(blueNoiseDither(pix) + dot(u.ndcJitter * u.res, vec2f(3.7321, 2.2361)));
  var sum = 0.0;
  for (var k = 0u; k < 8u; k++) {
    let a = turn + f32(k) * 2.3999632;
    let r = sqrt((f32(k) + 0.5) / 8.0) * 1.5 * texel;
    sum += sampleDynamicSunShadow(start + (c.axisUTexel.xyz * cos(a) + c.axisVInvDepth.xyz * sin(a)) * r, n);
  }
  return mix(1.0, sum * 0.125, smoothstep(0.02, 0.32, dot(n, g.sun)));
}

// The centre ray of the upward ambient probe already measures sky
// visibility. Use it for untagged roofs, including above the local player.
fn characterRain(in: VertOut) -> f32 {
  var wet = saturate(g.weather.y) * instances[in.slot].exposure;
  if (u.giOn > 0.5 && wet > 0.0) {
    wet *= smoothstep(0.22, 0.78, giProbes[in.slot * ${GI_PROBE_FACES}u + 2u].a);
  }
  return wet;
}

/** Whether a pixel is left out because the figure is close to the eye, or at the edge of what is drawn. */
fn fadedOut(in: VertOut) -> bool {
  let shown = instances[in.slot].fade * cameraNearDitherFade(max(length(in.worldPos - u.eye), 0.001), ${CHAR_NEAR_FADE_END.toFixed(1)}, ${CHAR_NEAR_FADE_START.toFixed(1)});
  return shown < 1.0 && shown <= blueNoiseDither(in.pos.xy);
}
/** Whether a cut-out's pixel is left out. Hair's edge is a dither that moves with the camera's jitter, so TAA draws it as soft as it is. */
fn cutAway(in: VertOut, alpha: f32, alphaWidth: f32, uvWidth: vec2f) -> bool {
  if (mat.isMask < 0.5) { return false; }
  if (madeOf(in.surface) != 3u) { return alpha < mat.alphaCutoff; }
  let texels = max(uvWidth.x, uvWidth.y) * f32(textureDimensions(baseTex).x);
  let cover = cutCover(alpha, mat.alphaCutoff, alphaWidth, texels);
  let turn = dot(u.ndcJitter * u.res, vec2f(3.7321, 2.2361));
  return cover < 0.02 || cover < fract(blueNoiseDither(in.pos.xy) + turn);
}
fn evalCharacter(in: VertOut, front: bool) -> vec4f {
  // Sample all textures in uniform control flow before any discard or per-fragment branch (WGSL uniformity).
  let baseSample = textureSample(baseTex, texSampler, in.uv) * mat.baseColor;
  let mrSample = textureSample(mrTex, texSampler, in.uv);
  let nrmSample = textureSample(normalTex, texSampler, in.uv);
  let uvWidth = fwidth(in.uv);
  let bindWidth = fwidth(in.bindPos);
  let alphaWidth = fwidth(baseSample.a);
  // The screen Y axis points down. Recover the posed triangle plane before any discard.
  let plane = cross(dpdy(in.worldPos), dpdx(in.worldPos));
  let faceN = plane * inverseSqrt(max(dot(plane, plane), 1e-24));
  if (cutAway(in, baseSample.a, alphaWidth, uvWidth)) { discard; }
  let seen = in.worldPos - u.eye;
  let dist = max(length(seen), 0.001);
  if (fadedOut(in)) { discard; }
  if (ghostGone(in.pos.xy, instances[in.slot].ghost, in.worldNrm, seen, u.ghostPhase)) { discard; }
  var rough = clamp(mrSample.g * mat.roughness, 0.08, 0.98);
  let metal = clamp(mrSample.b * mat.metallic, 0.0, 1.0);
  var albedo = baseSample.rgb * (1.0 - metal * 0.45);

  let rd = seen / dist;
  let low = u.low > 0.75;
  let lod = characterLod(dist, u.low);
  let rain = characterRain(in);

  let made = madeOf(in.surface);
  let named = select(0.0, 1.0, made > 0u);
  // A card of hair is lit as the head it lies on from either side.
  let facing = select(select(-1.0, 1.0, front), 1.0, made == 3u);
  var n = normalize(in.worldNrm) * facing;
  var along = vec3f(0.0);
  if (mat.hasNormalMap > 0.5) {
    let tLen = length(in.worldTan.xyz);
    if (tLen > 0.0001) {
      let tVec = normalize(in.worldTan.xyz - n * dot(in.worldTan.xyz, n));
      let bVec = cross(n, tVec) * in.worldTan.w;
      along = bVec;
      let ts = nrmSample.xyz * 2.0 - 1.0;
      n = normalize(tVec * ts.x + bVec * ts.y + n * max(ts.z, 0.05));
    }
  }

  // The generated characters arrive as one painted material, with no roughness map.
  // Keep authored PBR materials untouched. Bound the colour cues by the rig so a
  // tan coat never shades as skin and dark trousers do not take a hair highlight.
  var skin = 0.0;
  var hair = 0.0;
  let painted = in.surface.w;
  let body = max(painted, named);
  if (made == 1u) { skin = 1.0; }
  if (made == 3u) { hair = 1.0; }
  if (painted > 0.5) {
    let peak = max(albedo.r, max(albedo.g, albedo.b));
    let chroma = (peak - min(albedo.r, min(albedo.g, albedo.b))) / max(peak, 0.01);
    let warm = smoothstep(0.02, 0.28, (albedo.r - albedo.b) / max(peak, 0.01));
    skin = in.surface.y * warm * smoothstep(0.018, 0.095, peak);
    hair = in.surface.z * (1.0 - smoothstep(0.03, 0.14, peak)) * (1.0 - skin);
    let satin = smoothstep(0.38, 0.82, chroma) * smoothstep(0.055, 0.32, peak);
    rough = mix(mix(mix(0.81, 0.56, satin), 0.68, skin), 0.52, hair);

    // Keep broad folds planar, easing back on faces and at a distance. A surviving
    // vertex can carry a source normal well outside the simplified triangle.
    let near = 1.0 - smoothstep(28.0, 90.0, dist);
    let repair = 1.0 - smoothstep(-0.3, 0.5, dot(n, faceN));
    let weight = mix(0.24, 0.83, repair) * (1.0 - 0.76 * skin) * near;
    n = normalize(mix(n, faceN, weight));
    let grey = dot(albedo, vec3f(0.2126, 0.7152, 0.0722));
    albedo = max(vec3f(0.0), mix(vec3f(grey), albedo, 1.0 + 0.23 * satin * (1.0 - skin)));
  }

  let nl = dot(n, g.sun);
  let nv = saturate(dot(n, -rd));
  var visibility = 0.0;
  if (nl > 0.0 || (skin * lod.x > 0.0 && nl > -0.95)) {
    visibility = 1.0;
    let sunny = sunlit(in.worldPos, n, 0u);
    if (sunny >= 0.0) { visibility = sunny; }
    // Moving things (cars, other people, this body's own limbs) from the dynamic cascades (#1066). The normal
    // offset uses the interpolated surface normal, not the normal map's, so the bias follows the real surface.
    if (u.dynOn > 0.5 && visibility > 0.0) {
      let geomN = normalize(in.worldNrm) * facing;
      // Absolute cells, as dynamic-shadows.ts keeps its cascade origins (f32 spacing is 0.06 cells at SF's far corner,
      // 0.3 of an Ultra texel). If those origins become anchor-relative, pass in.worldPos alone.
      if (named > 0.5 && lod.x > 0.0 && !low) {
        visibility *= bodySunShadow(in.worldPos + u.anchor, geomN, in.pos.xy);
      } else {
        visibility *= sampleDynamicSunShadow(in.worldPos + u.anchor, geomN);
      }
    }
  }
  var direct = max(nl, 0.0) * visibility;
  var sheen = 0.0;
  var eye = vec3f(0.0);
  if (painted > 0.5) {
    let cloth = 1.0 - saturate(in.surface.y);
    var pattern = 0.0;
    var nh = 0.0;
    var th = 0.0;
    if (lod.x > 0.0) {
      let sum = g.sun - rd;
      let h = sum * inverseSqrt(max(dot(sum, sum), 1e-6));
      nh = saturate(dot(n, h));
      if (cloth > 0.0) {
        pattern = lod.x * textile(in.uv, uvWidth, in.bindPos.y, bindWidth.y, instances[in.slot].wear, low);
      }
      if (hair > 0.0) {
        let strand = cross(n, in.worldTan.xyz);
        th = dot(strand, h) * inverseSqrt(max(dot(strand, strand), 1e-6));
      }
      if (in.surface.z > 0.5 && mat.eyes.z > 0.0) {
        eye = cornea(in.bindPos, n, h, -rd, visibility, max(bindWidth.x, bindWidth.y)) * lod.x;
      }
    }
    let surface = character_eval(CharacterIn(albedo, rough, cloth, instances[in.slot].turn, instances[in.slot].wear,
      pattern, in.bindPos.y, rain, lod.x, nh, nv, saturate(nl), th, hair * (1.0 - eye.x)), CharacterParams());
    albedo = max(surface.albedo, vec3f(0.0));
    rough = mix(surface.roughness, 0.26, eye.x);
    sheen = surface.sheen;
  }
  // Ambient occlusion: the pack's bind-pose bake (armpits, collars, under brims, between the legs), with only a small
  // darkening where the feet meet the ground; a model without the bake keeps the old height ramp.
  let aboveFeet = in.worldPos.y - instances[in.slot].feetY;
  var open = clamp(0.65 + 0.025 * aboveFeet + 0.2 * n.y, 0.48, 1.0);
  if (instances[in.slot].hasAo > 0.5) {
    open = clamp(in.surface.x, 0.0, 1.0) * mix(0.75, 1.0, smoothstep(0.0, 3.0, aboveFeet));
  }
  // The folds' own occlusion, painted at the maps' resolution, over the bake's broad one.
  open *= mix(1.0, mrSample.r, mat.maps.x);
  // The surfaces a pack names (#2498): water on each, fibres' sheen, hair's bands, a wet eye, and folds that shade themselves.
  var bands = vec2f(0.0);
  if (made > 0u) {
    let weave = weaveOf(made);
    albedo *= 1.0 - weave.y * rain;
    rough = mix(rough, min(rough, weave.z), rain);
    let crease = mix(1.0, mrSample.r, mat.maps.x) * in.surface.x;
    if (isHair(made)) {
      rough = 0.85;
      // Light goes some way into hair before it is stopped, so its shade begins later than a wall's.
      direct = saturate((nl + 0.35) / 1.35) * visibility * mix(0.55, 1.0, crease);
    } else if (!isEye(made)) {
      direct *= mix(1.0, foldShadow(crease, max(nl, 0.0)), 0.75);
    } else {
      rough = select(0.16, 0.07, made == 12u);
    }
    if (lod.x > 0.0) {
      let sum = g.sun - rd;
      let h = sum * inverseSqrt(max(dot(sum, sum), 1e-6));
      if (weave.x > 0.0) {
        sheen = lod.x * weave.x * (1.0 - rain) * fn_charlie(saturate(dot(n, h)), nv, saturate(nl), rough);
      }
      if (made == 3u) {
        let shift = (dot(baseSample.rgb, vec3f(0.3333)) - 0.08) * 0.9;
        bands = strandLight(along, n, h, shift) * lod.x;
      }
    }
  }
  // Scaled into the picture's exposure so 1 reads light grey and the folds read dark, not all clipped to white.
  if (u.debugAo > 0.5) { return vec4f(vec3f(open * 0.22), 1.0); }
  // Ambient light from the world's voxel GI at this body (#1066): its ambient cube, blended by the normal, goes through
  // the march's own rule (giOverride in ambientLight: the GI replaces sky, bounce and room light, floored by nightFill
  // and GI_FLOOR; giOpenness dims the sky reflection under cover), in the march's units and gain.
  if (u.giOn > 0.5) {
    let pb = in.slot * ${GI_PROBE_FACES}u;
    let nn = n * n;
    let cube = nn.x * select(giProbes[pb + 1u].rgb, giProbes[pb].rgb, n.x >= 0.0)
      + nn.y * select(giProbes[pb + 3u].rgb, giProbes[pb + 2u].rgb, n.y >= 0.0)
      + nn.z * select(giProbes[pb + 5u].rgb, giProbes[pb + 4u].rgb, n.z >= 0.0);
    giOverride = vec4f(min(max(cube, vec3f(0.0)) * u.giGain, vec3f(60000.0)), 1.0);
  }
  // Fade to diffuse direct + the same ambient cube. Keep the exposure,
  // shadow and GI conventions of the full BRDF on both sides of the blend.
  let gain = 1.0 - painted * (0.41 + 0.17 * skin) * g.day;
  let key = direct * gain;
  let exposure = giOpenness(g.lightFill.rgb, nv);
  let crowd = lod.y * body;
  var col = vec3f(0.0);
  if (crowd < 1.0) {
    let clear = open * (1.0 - 0.44 * eye.y);
    let round = select(vec3f(clear), creaseTint(clear, albedo), made > 0u);
    col = shadePbrAo(albedo, n, rd, g.sun, key, clear, round, clear * clear * named + clear * (1.0 - named), rough, 0.0, metal * named);
  }
  if (crowd > 0.0) {
    let ambient = ambientLight(n, nv, g.sun, key).irrad;
    let diffuse = albedo * (ambient * open + g.lightSun.rgb * key * 3.6 * (0.75 + 0.25 * open));
    col = mix(col, diffuse, crowd);
  }
  col += albedo * vec3f(0.21, 0.18, 0.16) * skin * g.day * open * exposure * (1.0 - direct);
  if (lod.x > 0.0 && body > 0.5) {
    if (skin > 0.0 && visibility > 0.0) {
      col += albedo * skinDiffusion(nl) * g.lightSun.rgb * (3.6 * gain * skin * lod.x * visibility * open);
    }
    col += g.lightSun.rgb * (sheen * visibility * open) * mix(vec3f(1.0), 0.35 + 0.65 * albedo / max(max(albedo.r, max(albedo.g, albedo.b)), 0.02), named);
    col += g.lightFill.rgb * (eye.z * exposure * open);
    if (made == 1u) {
      // Red goes furthest under the skin, so a shadow's edge on it is warm.
      let rim = max(nl, 0.0) * (sqrt(visibility) - visibility);
      col += albedo * vec3f(1.0, 0.22, 0.10) * g.lightSun.rgb * (3.6 * 0.6 * rim * open);
    }
    if (made == 3u) {
      let lit = saturate(nl * 0.6 + 0.4) * visibility * open * (1.0 + 0.8 * rain);
      let tint = albedo / max(max(albedo.r, max(albedo.g, albedo.b)), 0.02);
      col += g.lightSun.rgb * lit * (vec3f(0.16) * bands.x + tint * 0.10 * bands.y);
      // The sky's own band, over the crown, and the sun through the strands at the edge of a head against it.
      let up = normalize(vec3f(0.0, 1.0, 0.0) - rd);
      let over = strandLight(along, n, up, 0.0);
      col += g.lightFill.rgb * exposure * open * (0.05 * over.x + tint * 0.05 * over.y) * saturate(0.5 + 0.5 * n.y);
      let through = pow(saturate(dot(rd, g.sun)), 6.0) * pow(1.0 - nv, 2.0);
      col += g.lightSun.rgb * tint * (0.5 * through * open);
    }
  }
  giOverride = vec4f(0.0);

  // Add material emissive if present
  col += mat.emissive * 1.5;

  // Town street-lamp pools at night (matching people.ts)
  if (g.weather.z > 0.0 && u.lamps > 0.0) {
    let field = lampField(in.worldPos, n, instances[in.slot].feetY);
    let pool = min(field.w, 1.3);
    let lamp = mix(pool * 1.5, pool * (0.42 + 0.68 * pool) * open * (1.0 - 0.65 * u.giOn), body);
    // A warm reflection follows the nearest lamps over the shoulders as the
    // body turns. The squared falloff keeps distant lamps out of the highlight.
    let energy = length(field.xyz);
    let sum = field.xyz / max(energy, 1e-5) - rd;
    let h = sum * inverseSqrt(max(dot(sum, sum), 1e-6));
    let wet = rain * (1.0 - 0.6 * skin);
    let highlight = pow(saturate(dot(n, h)), 22.0 - 9.0 * wet) * min(energy, 1.0);
    // Light reflected up from the wet pavement reaches the undersides of
    // cuffs and the chin. Keep its falloff tied to the actual lamp pool.
    let reflected = wet * body * pool * open * g.weather.z * smoothstep(0.65, 1.5, 1.0 - n.y);
    col += vec3f(1.0, 0.62, 0.36) * (albedo * 0.48 + vec3f(0.045)) * reflected;
    col += vec3f(1.0, 0.68, 0.38) * highlight * (1.0 + 2.0 * wet) * (1.0 - rough) * open * body * g.weather.z;
    col += albedo * vec3f(1.0, 0.78, 0.48) * lamp * g.weather.z;
    col += albedo * vec3f(0.9, 0.8, 0.7) * 0.06 * g.weather.z;
  }

  // Night visibility fill + rim (matching people.ts so player & NPCs read clearly at night). Where the GI ambient is
  // live the fill is gone: it was ten times the world's nightFill on top of it, so a body glowed against a black wall
  // and read the same under a lamp as under neon (#1066). The faint rim stays for the silhouette.
  let night = 1.0 - smoothstep(0.1, 0.5, g.day);
  if (night > 0.0) {
    let toEye = saturate(dot(n, -rd));
    let bright = max(albedo.r, max(albedo.g, albedo.b));
    col += albedo / (1.0 + 3.0 * bright) * NIGHT_FILL * (1.0 - 0.18 * body) * (0.4 + 0.6 * toEye) * open * night * (1.0 - u.giOn);
    col += (NIGHT_EDGE + albedo / (1.0 + 3.0 * bright) * 0.25) * pow(1.0 - toEye, 2.0 + body * 0.5) * (0.6 + 0.4 * max(n.y, 0.0)) * night;
  }

  if (localLights.info.x > 0u) {
    col += evalLocalLights(in.worldPos, n, rd, albedo, rough, 0.0, 0.0);
  }

  // Sky sheen on fibres and hair. A narrow grazing band picks out folds against
  // the street. Keep it off undersides and out of occluded creases.
  if (body > 0.5) {
    let edge = 1.0 - saturate(dot(n, -rd));
    let wetEdge = night * rain;
    let sheen = edge * (edge + wetEdge) * smoothstep(-0.45, 0.65, n.y) * open * exposure;
    let sky = mix(vec3f(0.23, 0.42, 0.88), g.lightFill.rgb, g.day);
    col += sky * sheen * (1.0 - rough + 0.35 * wetEdge) * (1.0 - 0.6 * skin);
  }

  // Behind-glass attenuation (storefront windows, vehicle glass)
  let pane = textureLoad(panes, vec2i(in.pos.xy), 0);
  col = max(col, vec3f(0.0)) * select(vec3f(1.0), pane.rgb, pane.a > 0.0 && dist > pane.a);
  return vec4f(col, 1.0);
}

struct VelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }

@fragment fn fs(in: VertOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  return evalCharacter(in, front);
}

fn velocityOf(in: VertOut) -> vec2f {
  var vel = vec2f(0.0);
  if (u.hasPrevCam >= 0.5 && min(in.prevClip.w, in.currClip.w) > 0.0001) {
    vel = (in.prevClip.xy / in.prevClip.w - in.currClip.xy / in.currClip.w) * vec2f(0.5, -0.5);
  }
  return vel;
}
@fragment fn fs_vel(in: VertOut, @builtin(front_facing) front: bool) -> VelOut {
  return VelOut(evalCharacter(in, front), velocityOf(in));
}

// A ghost (ghost-look.ts): first its depth alone, then its nearest surface once, blended over what stands behind.
@fragment fn fs_under(in: VertOut) {
  let alpha = textureSample(baseTex, texSampler, in.uv).a * mat.baseColor.a;
  if (cutAway(in, alpha, fwidth(alpha), fwidth(in.uv))) { discard; }
  // (As their colour is left out close to the eye and at the edge of what is drawn: or their depth stands there with nothing in it.)
  if (fadedOut(in)) { discard; }
}
fn ghostly(colour: vec4f, in: VertOut) -> vec4f { return vec4f(colour.rgb, ghostCover(-instances[in.slot].ghost, in.worldNrm, in.worldPos - u.eye)); }
@fragment fn fs_ghost(in: VertOut, @builtin(front_facing) front: bool) -> @location(0) vec4f { return ghostly(evalCharacter(in, front), in); }
@fragment fn fs_ghost_vel(in: VertOut, @builtin(front_facing) front: bool) -> VelOut {
  return VelOut(ghostly(evalCharacter(in, front), in), velocityOf(in));
}

@fragment fn fs_aux(in: VertOut) -> @location(0) vec4f {
  let baseSample = textureSample(baseTex, texSampler, in.uv) * mat.baseColor;
  if (cutAway(in, baseSample.a, fwidth(baseSample.a), fwidth(in.uv))) { discard; }
  if (fadedOut(in)) { discard; }
  if (ghostGone(in.pos.xy, instances[in.slot].ghost, in.worldNrm, in.worldPos - u.eye, u.ghostPhase)) { discard; }
  // Demodulate against the same low-frequency pigment as the colour pass.
  var base = baseSample.rgb;
  if (in.surface.w > 0.5) {
    base = character_eval(CharacterIn(base, 1.0, 1.0 - saturate(in.surface.y), instances[in.slot].turn, instances[in.slot].wear,
      0.0, in.bindPos.y, characterRain(in), 0.0, 0.0, 0.0, 0.0, 0.0, 0.0), CharacterParams()).albedo;
  }
  return vec4f(clamp(base, vec3f(0.25), vec3f(1.0)), 0.0);
}
`
