// Hero mesh WGSL shaders (beauty/PBR, crash deformation, shadow pass) and CPU pick-move mirror (#1500).
import { HERO_PART_ID, HERO_SUBROLE_WGSL, HERO_SUBROLES, MAX_HERO_SUBROLE, MODULAR_PART_START } from "../hero-limits.mjs"
import { GLOBALS, NIGHT_LIFT, NIGHT_LIFT_FALLOFF, SUNLIT } from "../march.ts"
import { HERO_NIGHT_GLOW, HERO_NIGHT_LIFT, HERO_NIGHT_NO_GI, HERO_NIGHT_NO_PROBE, NIGHT_GLOW, NIGHT_GLOW_PALE, STYLE_C } from "../style.ts"
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from "../lights.ts"
import { TUBE_LIGHTS_STRUCT, TUBE_LIGHTS_EVAL_WGSL } from "../tube-lights.ts"
import { WORKBENCH_KNOBS_STRUCT } from "../workbench-knobs.ts"
import { SHADER_PROBE_STRUCTS_WGSL, SHADER_PROBE_FIND_WGSL } from "../shader-probe.ts"
import { SKY_IRRADIANCE_WGSL, SKY_VIEW_SAMPLE_WGSL } from "../sky-lut.ts"
import { DYN_SHADOW_STRUCTS_WGSL } from "../march-shade-wgsl.ts"
import { CRASH_SHADING_WGSL, crashCpuCounts, crashGridShown, sampleCrashGrid, type CrashGridShown, type DeformState } from "../crash-field.ts"
import { LAMP_AUX_WHITE, LAMP_HEAD, LAMP_HEAD_SHIFT, LAMP_NO_BROW, LAMP_TAIL, LAMP_TAIL_SHIFT, LIVERY_BARE_MOUNTS, LIVERY_BLANK_PLATES, LIVERY_GRILLE, LIVERY_GRILLE_SHIFT, LIVERY_ON, LIVERY_SECONDARY } from "../hero-livery.ts"
import { HERO_SOOT } from "../hero-constants.ts"
import { CRASH_RIG_NONE, HERO_BODY_PANEL_MASK, HERO_CUT_CORE, PATROL_AMBER, PATROL_BLUE, PATROL_RED, type V3 } from "./format.ts"
import { HERO_LAYER_ID, OEM_MATERIAL_WGSL, HAS_PAINT_MATERIAL, PAINT_MATERIAL_SHIFT, HAS_PAINT_TINT, HAS_ALBEDO_ATLAS, OPAQUE_GLASS, WRECKED, STROBES_OFF, COARSE_SKIN } from "./materials.ts"
import { CAMERA_NEAR_DITHER_WGSL, VEHICLE_NEAR_FADE_END, VEHICLE_NEAR_FADE_START } from "../husk-materials.ts"

import { VEHICLE_FINISHES } from '../vehicle-finishes.ts'
import { VEHICLE_DETAIL } from '../vehicle-surface.ts'

export const HERO_CRASH_MOVE_WGSL = /* wgsl */ `
fn octNormal(o: vec2f) -> vec3f {
  var n = vec3f(o, 1.0 - abs(o.x) - abs(o.y));
  if (n.z < 0.0) { n = vec3f((1.0 - abs(o.yx)) * select(vec2f(-1.0), vec2f(1.0), o >= vec2f(0.0)), n.z); }
  return normalize(n);
}
// #584 crash field: an undamaged car binds a 1x1x1 dummy and keeps the analytic dents.
fn crashActive() -> bool {
  return obj.crashInfo.y > 0.5 && textureDimensions(crashGrid).x > 1u;
}
// (dx, dy, dz, strain) at a rest point, displacement in the struck mesh's own fine cells.
fn crashAt(p: vec3f) -> vec4f {
  let local = (p - obj.crash.xyz) / obj.crash.w;
  let uvw = local / (obj.crashInfo.x * vec3f(textureDimensions(crashGrid)));
  return textureSampleLevel(crashGrid, crashSampler, uvw, 0.0);
}
// Moves p by the grid and carries n through the local deformation gradient F = I + J (central differences half a
// texel apart): n' is the cofactor of F applied to n, so a fold turns the normal as sharply as the grid bends.
// Shadow passes set CRASH_POS_ONLY = true to skip the 6 finite-difference normal fetches while keeping exact position parity.
fn crashBend(p: vec3f, n: vec3f) -> DeformResult {
  let here = crashAt(p);
  if (CRASH_POS_ONLY) {
    return DeformResult(p + here.xyz * obj.crash.w, n, clamp(here.w, 0.0, 1.0), 0.0);
  }
  let h = 0.5 * obj.crashInfo.x * obj.crash.w;
  let k = obj.crash.w / (2.0 * h);
  let f0 = vec3f(1, 0, 0) + (crashAt(p + vec3f(h, 0, 0)).xyz - crashAt(p - vec3f(h, 0, 0)).xyz) * k;
  let f1 = vec3f(0, 1, 0) + (crashAt(p + vec3f(0, h, 0)).xyz - crashAt(p - vec3f(0, h, 0)).xyz) * k;
  let f2 = vec3f(0, 0, 1) + (crashAt(p + vec3f(0, 0, h)).xyz - crashAt(p - vec3f(0, 0, h)).xyz) * k;
  let c0 = cross(f1, f2);
  let turned = n.x * c0 + n.y * cross(f2, f0) + n.z * cross(f0, f1);
  let flip = select(1.0, -1.0, dot(f0, c0) < 0.0);
  let len2 = dot(turned, turned);
  let norm = select(n, normalize(turned) * flip, len2 > 1e-12);
  return DeformResult(p + here.xyz * obj.crash.w, norm, clamp(here.w, 0.0, 1.0), 0.0);
}
// #584 stage 2: which rigid group (crash_field.rs Field::rig) a vertex moves with and how wholly: (group or -1,
// weight). The kidneys are the front bumper's chrome, each to its nearer centre, its matte trim (the dark slats,
// the frame's inner ring, the backing) inside a kidney's box, and the bumper paint just outside the opening so no
// dark flank wedge opens beside the chrome surround. Both trim and bumper paint fade smoothly to the field over
// 1.5 texels past the box so adjacent bumper triangles stretch smoothly instead of tearing. The headlamps are the
// front lamp subroles 1 and 2.
fn rigGroup(q: vec3f, tags: vec4u) -> vec2f {
  if (tags.w == ${HERO_PART_ID.FRONT_BUMPER}u && (tags.x == CHROME_METAL || tags.x == TRIM_MATTE || tags.x == BODY_PAINT)) {
    var best = -1;
    var bestD = 1e9;
    var weight = 0.0;
    let texel = obj.crashInfo.x;
    for (var g = 0; g < 2; g++) {
      let b = u32(g) * 4u;
      if (obj.rig[b + 3u].w < 0.5) { continue; }
      let c = vec3f(obj.rig[b].w, obj.rig[b + 1u].w, obj.rig[b + 2u].w);
      let outside = abs(q - c) - obj.rig[20u + u32(g)].xyz;
      var w = 1.0;
      if (tags.x == TRIM_MATTE) {
        w = 1.0 - smoothstep(0.5 * texel, 1.5 * texel, max(max(outside.x, outside.y), outside.z));
      } else if (tags.x == BODY_PAINT) {
        w = 1.0 - smoothstep(0.0, 1.5 * texel, max(max(outside.x, outside.y), outside.z));
      }
      if (w <= 0.0) { continue; }
      let d = length(q - c);
      if (d < bestD) { bestD = d; best = g; weight = w; }
    }
    return vec2f(f32(best), weight);
  }
  if (tags.w == ${HERO_PART_ID.LAMPS_FRONT}u && tags.x == LAMP && (tags.z == SUB_LAMP_FL || tags.z == SUB_LAMP_FR)) {
    let g = i32(tags.z) + 1;
    if (obj.rig[u32(g) * 4u + 3u].w > 0.5) { return vec2f(f32(g), 1.0); }
  }
  return vec2f(-1.0, 0.0);
}
// Rigid group g's move of the rest point q (field cells) and normal n.
fn rigMove(g: u32, q: vec3f, n: vec3f) -> DeformResult {
  let b = g * 4u;
  let c = vec3f(obj.rig[b].w, obj.rig[b + 1u].w, obj.rig[b + 2u].w);
  let r = mat3x3f(obj.rig[b].xyz, obj.rig[b + 1u].xyz, obj.rig[b + 2u].xyz);
  let moved = c + obj.rig[b + 3u].xyz + r * (q - c);
  return DeformResult(obj.crash.xyz + moved * obj.crash.w, r * n, 0.0, 0.0);
}
// The crash field's move of one vertex, with stage 2's rigid parts, hood hinge and seams on top. Both the current
// and the previous position come from here, so a part held rigid never smears under TAA.
fn crashMove(p: vec3f, n: vec3f, tags: vec4u) -> DeformResult {
  let w = obj.crash.w;
  let q = (p - obj.crash.xyz) / w;
  let rigid = rigGroup(q, tags);
  var whole = DeformResult(p, n, 0.0, 0.0);
  if (rigid.x >= 0.0) {
    whole = rigMove(u32(rigid.x), q, n);
    if (rigid.x < 1.5 && obj.rig[3].w > 0.5 && obj.rig[7].w > 0.5) {
      // The two kidneys meet at the grille's bridge: within a texel of their bisector a vertex takes a blend of both
      // moves, so the bridge's chrome and backing stretch a little instead of tearing between two rigid parts.
      let c0 = vec3f(obj.rig[0].w, obj.rig[1].w, obj.rig[2].w);
      let c1 = vec3f(obj.rig[4].w, obj.rig[5].w, obj.rig[6].w);
      let side = dot(q - 0.5 * (c0 + c1), normalize(c1 - c0));
      let s = smoothstep(-obj.crashInfo.x, obj.crashInfo.x, side);
      if (s > 0.0 && s < 1.0) {
        let m0 = rigMove(0u, q, n);
        let m1 = rigMove(1u, q, n);
        whole = DeformResult(mix(m0.pos, m1.pos, s), select(normalize(mix(m0.norm, m1.norm, s)), n, CRASH_POS_ONLY), 0.0, 0.0);
      }
    }
    if (!CRASH_POS_ONLY) { whole.scuff = clamp(crashAt(p).w, 0.0, 1.0); }
    if (rigid.y >= 1.0) { return whole; }
  }
  var bent = crashBend(p, n);
  let seam = obj.rig[18];
  let moved = (bent.pos - p) / w;
  let len = length(moved);
  let isDoor = tags.w >= ${HERO_PART_ID.DOOR_FL}u && tags.w <= ${HERO_PART_ID.DOOR_RR}u;
  let isFender = tags.w == ${HERO_PART_ID.FENDER_FL}u || tags.w == ${HERO_PART_ID.FENDER_FR}u;
  let isFrontEnd = tags.w == ${HERO_PART_ID.FRONT_BUMPER}u || tags.w == ${HERO_PART_ID.HOOD}u
    || tags.w == ${HERO_PART_ID.LAMPS_FRONT}u || tags.w == ${HERO_PART_ID.ENGINE_BAY}u;
  // The cabin between the fenders' and the doors' rear edges (sill, pillars, roof, glass, mirrors) follows the doors.
  let isCabin = !isDoor && !isFender && !isFrontEnd && obj.rig[19].w > 1.5;
  if ((isDoor || (isFender && obj.rig[19].w > 0.5) || isCabin) && seam.w > seam.z) {
    // An unstruck door ignores the fender's bleed, so its shut line holds; a struck one takes its whole dent. A
    // fender's rear strip and the cabin around the doors hand over to the same rule, so every edge beside a door that
    // holds still stays flush with it: no sill or pillar opens a notch at a shut line.
    var keep = smoothstep(seam.z, seam.w, len);
    if (!isDoor) {
      let code = u32(obj.rig[17].z + 0.5);
      let along = select(1.0, -1.0, (code & 1u) == 1u) * select(q.x, q.z, code >= 2u);
      let feather = max(obj.rig[19].y, 1.0);
      var free = smoothstep(0.0, 1.0, (along - obj.rig[19].x) / feather);
      if (isCabin) { free = max(free, smoothstep(0.0, 1.0, (obj.rig[19].z - along) / feather)); }
      keep = mix(keep, 1.0, free);
    }
    bent.pos = p + (bent.pos - p) * keep;
    if (!CRASH_POS_ONLY) {
      bent.norm = normalize(mix(n, bent.norm, keep));
      bent.scuff *= keep;
    }
  } else if (tags.w == ${HERO_PART_ID.FRONT_BUMPER}u) {
    // The cover springs back out of its clips against the crush: a step at the fender and the grille. Position only,
    // never along the vertex normal, so the split vertices of a crease (the intake surround) move as one.
    bent.pos -= (bent.pos - p) * min(seam.y, seam.x / max(len, 1e-4));
    // Trim just past a kidney's box: part rigid, part this sprung-back field move, so nothing jumps where it fades.
    if (rigid.x >= 0.0) {
      return DeformResult(mix(bent.pos, whole.pos, rigid.y), normalize(mix(bent.norm, whole.norm, rigid.y)), bent.scuff, bent.crease);
    }
  } else if (tags.w == ${HERO_PART_ID.HOOD}u && obj.rig[17].w > 0.5) {
    // The hood turns about its cowl hinge: nothing at the hinge, each front corner's lift at the lip.
    let hood = obj.rig[16];
    let code = u32(obj.rig[17].z + 0.5);
    let sgn = select(1.0, -1.0, (code & 1u) == 1u);
    let along = sgn * select(q.x, q.z, code >= 2u);
    let lat = select(q.z, q.x, code >= 2u);
    let span = max(hood.y - hood.x, 1.0);
    let wide = max(obj.rig[17].y - obj.rig[17].x, 1.0);
    let t = clamp((along - hood.x) / span, 0.0, 1.0);
    let s = clamp((lat - obj.rig[17].x) / wide, 0.0, 1.0);
    let lift = t * mix(hood.z, hood.w, s);
    bent.pos.y += lift * w;
    if (!CRASH_POS_ONLY) {
      // The lid tilts with it: its slope along (towards the lip) and across (towards the higher corner).
      let slopeAlong = mix(hood.z, hood.w, s) / span * sgn;
      let slopeLat = t * (hood.w - hood.z) / wide;
      let grad = select(vec3f(slopeAlong, 0.0, slopeLat), vec3f(slopeLat, 0.0, slopeAlong), code >= 2u);
      bent.norm = normalize(bent.norm - grad * bent.norm.y);
    }
  }
  return bent;
}
`
const smooth01 = (e0: number, e1: number, x: number) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t) }
/**
 * `crashMove`'s position (`HERO_CRASH_MOVE_WGSL` with `CRASH_POS_ONLY`, which the shadow passes draw) on the CPU, for
 * picking (#1147): rest point `p` of a vertex tagged `layer`, `subrole` and `part`, moved by the grid on screen and its
 * rig, where `origin` and `scale` place the field's fine cells in rest space (`deformOrigin`, `deformScale`). Keep the
 * two in step: `test/crash-cpu.mjs` holds this against the grid's texels.
 */
export function heroCrashMovePos(g: CrashGridShown, p: V3, layer: number, subrole: number, part: number, origin: V3, scale: number): V3 {
  const R = g.rig ?? CRASH_RIG_NONE, w = scale, texel = g.texel
  const q: V3 = [(p[0] - origin[0]) / w, (p[1] - origin[1]) / w, (p[2] - origin[2]) / w]
  const centre = (b: number): V3 => [R[b * 4 + 3], R[b * 4 + 7], R[b * 4 + 11]]
  const rigMove = (group: number): V3 => {
    const b = group * 4, c = centre(b), d = [q[0] - c[0], q[1] - c[1], q[2] - c[2]]
    const at = (a: number) => origin[a] + (c[a] + R[(b + 3) * 4 + a] + R[b * 4 + a] * d[0] + R[(b + 1) * 4 + a] * d[1] + R[(b + 2) * 4 + a] * d[2]) * w
    return [at(0), at(1), at(2)]
  }
  // rigGroup: the front bumper's chrome, trim and paint by kidney; the front headlamps by subrole.
  let group = -1, weight = 0
  const L = HERO_LAYER_ID
  if (part === HERO_PART_ID.FRONT_BUMPER && (layer === L.CHROME_METAL || layer === L.TRIM_MATTE || layer === L.BODY_PAINT)) {
    let bestD = 1e9
    for (let k = 0; k < 2; k++) {
      const b = k * 4
      if (R[(b + 3) * 4 + 3] < 0.5) continue
      const c = centre(b), h = 20 + k
      const outside = Math.max(Math.abs(q[0] - c[0]) - R[h * 4], Math.abs(q[1] - c[1]) - R[h * 4 + 1], Math.abs(q[2] - c[2]) - R[h * 4 + 2])
      const wk = layer === L.TRIM_MATTE ? 1 - smooth01(0.5 * texel, 1.5 * texel, outside) : layer === L.BODY_PAINT ? 1 - smooth01(0, 1.5 * texel, outside) : 1
      if (wk <= 0) continue
      const d = Math.hypot(q[0] - c[0], q[1] - c[1], q[2] - c[2])
      if (d < bestD) { bestD = d; group = k; weight = wk }
    }
  } else if (part === HERO_PART_ID.LAMPS_FRONT && layer === L.LAMP && (subrole === HERO_SUBROLES.LAMP.FL || subrole === HERO_SUBROLES.LAMP.FR)) {
    const k = subrole + 1
    if (R[(k * 4 + 3) * 4 + 3] > 0.5) { group = k; weight = 1 }
  }
  let whole: V3 = p
  if (group >= 0) {
    whole = rigMove(group)
    if (group < 1.5 && R[3 * 4 + 3] > 0.5 && R[7 * 4 + 3] > 0.5) {
      const c0 = centre(0), c1 = centre(4), axis = [c1[0] - c0[0], c1[1] - c0[1], c1[2] - c0[2]]
      const len = Math.hypot(axis[0], axis[1], axis[2]) || 1
      const side = ((q[0] - 0.5 * (c0[0] + c1[0])) * axis[0] + (q[1] - 0.5 * (c0[1] + c1[1])) * axis[1] + (q[2] - 0.5 * (c0[2] + c1[2])) * axis[2]) / len
      const s = smooth01(-texel, texel, side)
      if (s > 0 && s < 1) { const m0 = rigMove(0), m1 = rigMove(1); whole = [m0[0] + (m1[0] - m0[0]) * s, m0[1] + (m1[1] - m0[1]) * s, m0[2] + (m1[2] - m0[2]) * s] }
    }
    if (weight >= 1) return whole
  }
  const here = sampleCrashGrid(g, q)
  const bent: [number, number, number] = [p[0] + here[0] * w, p[1] + here[1] * w, p[2] + here[2] * w]
  const seamZ = R[18 * 4 + 2], seamW = R[18 * 4 + 3]
  const moved = Math.hypot(here[0], here[1], here[2])
  const P = HERO_PART_ID
  const isDoor = part >= P.DOOR_FL && part <= P.DOOR_RR, isFender = part === P.FENDER_FL || part === P.FENDER_FR
  const isFrontEnd = part === P.FRONT_BUMPER || part === P.HOOD || part === P.LAMPS_FRONT || part === P.ENGINE_BAY
  const isCabin = !isDoor && !isFender && !isFrontEnd && R[19 * 4 + 3] > 1.5
  const code = Math.trunc(R[17 * 4 + 2] + 0.5), sgn = code & 1 ? -1 : 1
  if ((isDoor || (isFender && R[19 * 4 + 3] > 0.5) || isCabin) && seamW > seamZ) {
    let keep = smooth01(seamZ, seamW, moved)
    if (!isDoor) {
      const along = sgn * (code >= 2 ? q[2] : q[0]), feather = Math.max(R[19 * 4 + 1], 1)
      let free = smooth01(0, 1, (along - R[19 * 4]) / feather)
      if (isCabin) free = Math.max(free, smooth01(0, 1, (R[19 * 4 + 2] - along) / feather))
      keep = keep + (1 - keep) * free
    }
    for (let a = 0; a < 3; a++) bent[a] = p[a] + (bent[a] - p[a]) * keep
  } else if (part === P.FRONT_BUMPER) {
    const back = Math.min(R[18 * 4 + 1], R[18 * 4] / Math.max(moved, 1e-4))
    for (let a = 0; a < 3; a++) bent[a] -= (bent[a] - p[a]) * back
    if (group >= 0) return [bent[0] + (whole[0] - bent[0]) * weight, bent[1] + (whole[1] - bent[1]) * weight, bent[2] + (whole[2] - bent[2]) * weight]
  } else if (part === P.HOOD && R[17 * 4 + 3] > 0.5) {
    const hood = 16 * 4, along = sgn * (code >= 2 ? q[2] : q[0]), lat = code >= 2 ? q[0] : q[2]
    const span = Math.max(R[hood + 1] - R[hood], 1), wide = Math.max(R[17 * 4 + 1] - R[17 * 4], 1)
    const t = Math.min(1, Math.max(0, (along - R[hood]) / span)), s = Math.min(1, Math.max(0, (lat - R[17 * 4]) / wide))
    bent[1] += t * (R[hood + 2] + (R[hood + 3] - R[hood + 2]) * s) * w
  }
  return bent
}
/** Where picking finds a vertex at rest point `p` (rest space), as the renderer draws it: `heroCrashMovePos` on the grid
 * on screen, else rest `p` unchanged (zero legacy 6-dent fallback, #1147). */
export function heroPickMove(deform: DeformState | undefined, p: V3, layer: number, subrole: number, part: number, origin: V3, scale: number): V3 {
  const g = crashGridShown(deform)
  if (g) { crashCpuCounts.field++; return heroCrashMovePos(g, p, layer, subrole, part, origin, scale) }
  return [p[0], p[1], p[2]]
}

// Driver glass swings with DOOR_FL but the wreck can lose its glass
// independently of that panel. Apply the same test in every render pass.
export const HERO_PART_VISIBLE = /* wgsl */ `
fn partVisible(tags: vec4u, mask: u32) -> bool {
  let panel = 1u << min(tags.w, 31u);
  let pane = tags.x == ${HERO_LAYER_ID.GLASS}u && tags.w == ${HERO_PART_ID.DOOR_FL}u;
  let required = panel | select(0u, ${1 << HERO_PART_ID.GLASS_FIXED}u, pane);
  return (mask & required) == required;
}
`

export const HERO_SHADER = /* wgsl */ `
${CRASH_SHADING_WGSL}
${TUBE_LIGHTS_STRUCT}
${TUBE_LIGHTS_EVAL_WGSL}
${WORKBENCH_KNOBS_STRUCT}
${SHADER_PROBE_STRUCTS_WGSL}
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}
${OEM_MATERIAL_WGSL}
${VEHICLE_FINISHES}
${VEHICLE_DETAIL}
${HERO_SUBROLE_WGSL}
${CAMERA_NEAR_DITHER_WGSL}

struct View {
  vp: mat4x4f, prevVP: mat4x4f, jitterSize: vec4f, eye: vec4f,
  sun: vec4f, sunColour: vec4f, ambient: vec4f, tubeAnchor: vec4f, skySunExposure: vec4f,
  envProbe: vec4f, localLampFrame: vec4f,${STYLE_C ? ' night: vec4f,' : ''}
}
struct Instance {
  worldMat: mat4x4f, prevWorldMat: mat4x4f, planes: array<vec4f,4>,
  paintTint: vec4f, lampMask: vec4f, state: vec4f,
  crop: vec4i, sizeMode: vec4u, crackCenter: vec4f, parts: vec4u,
  // #584 crash field: rest = local*crash.w + crash.xyz; crashInfo = (fine cells a texel, grid on, noise detail on, 0).
  crash: vec4f, crashInfo: vec4f,
  // #584 stage 2, crash_field.rs Field::rig in the field's cells: rigid groups 0..3 at [4g..4g+3] (rotation columns with
  // the centre in w, then translation and presence), the hood at [16..17], the seams at [18], the fender feather at
  // [19], half extents at [20..23].
  rig: array<vec4f, 24>,
  // #957: conservative carved-occupancy AABB in rest cells (+-6 cell pad for backing/cowl/3x3x3 offsets; w > 0.5 valid).
  liveDirtyLo: vec4f, liveDirtyHi: vec4f,
  // #1141: HMS1 rest-grid dimensions (xyz, w = 1/y), live occupancy origin (xyz, w = coarse flag), and scale (xyz = occ/rest, w = rest/occ).
  restSize: vec4f, occOrigin: vec4f, occScale: vec4f,
  // #1137: per-mesh measured windscreen frit perimeter: (yFoot, yHeader, halfWFoot, halfWHeader) and (alongMin, alongMax, rake, 0).
  windscreen0: vec4f, windscreen1: vec4f,
  // #1279: driver front-left door hinge pivot in rest cells (xyz) and swing-open angle in radians (w >= 0).
  doorFL: vec4f,
  surface: vec4f, // heat, speed / 120 km/h, road grime, rain
}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> tubeLights: TubeLights;
@group(0) @binding(2) var<uniform> knobs: WorkbenchKnobs;
@group(0) @binding(3) var<uniform> g: Globals;
@group(0) @binding(4) var sunMap: texture_2d_array<f32>;
@group(0) @binding(5) var<uniform> localLights: LocalLights;
@group(0) @binding(6) var skyViewTex: texture_2d<f32>;
@group(0) @binding(7) var skyViewSampler: sampler;
@group(0) @binding(8) var<uniform> skySh: array<vec4f,9>;
@group(0) @binding(9) var detailAtlas: texture_2d<f32>;
@group(0) @binding(10) var envProbeTex: texture_cube<f32>;
@group(0) @binding(11) var envProbeSampler: sampler;
${SKY_VIEW_SAMPLE_WGSL}
${SKY_IRRADIANCE_WGSL}
${SUNLIT}
${localLightsEval()}
@group(1) @binding(0) var atlas: texture_2d<f32>;
@group(1) @binding(1) var atlasSampler: sampler;
@group(1) @binding(3) var surfaceMask: texture_2d<f32>;
@group(2) @binding(0) var<uniform> obj: Instance;
@group(2) @binding(1) var occupancy: texture_3d<u32>;
@group(2) @binding(2) var heatGrid: texture_3d<f32>;
@group(2) @binding(3) var crashGrid: texture_3d<f32>;
@group(2) @binding(4) var crashSampler: sampler;
@group(3) @binding(0) var<uniform> probeQuery: ProbeQuery;
@group(3) @binding(1) var<storage, read_write> probeOut: array<ProbeSample>;
@group(3) @binding(2) var finalDepth: texture_depth_2d;
${SHADER_PROBE_FIND_WGSL}
override DEBUG: u32 = 0u;
override PREVIOUS: bool = false;
override CAP: bool = false;
override SCENE_LIGHTING: bool = false;
override PANE_SIDE: u32 = 0u;
// See-through glass composites with hardware blending, no copy of the scene behind it (#1155): stage 1 multiplies the
// target by the pane's per-channel transmittance, stage 2 adds its reflection and glint (src0 + src1 * dst in two draws).
override GLASS_STAGE: u32 = 0u;
override DETAIL_ATLAS: bool = false;
const CUT_CORE = ${HERO_CUT_CORE}u;
const PI = 3.14159265;

struct SurfaceVertex {
  @builtin(position) position: vec4f,
  @location(0) rest: vec3f,
  @location(1) world: vec3f,
  @location(2) normal: vec3f,
  @location(3) uv: vec2f,
  @location(4) current: vec4f,
  @location(5) previous: vec4f,
  @location(6) @interpolate(flat) tags: vec4u,
  @location(7) @interpolate(flat) rect: vec4f,
  @location(8) supportScuff: vec4f,
  @location(9) restNormal: vec3f,
  @location(10) bakedAO: f32,
}
const CRASH_POS_ONLY: bool = false;
${HERO_CRASH_MOVE_WGSL}
// The fragment's test for the same (the grid is bound to the vertex stage only): the page sets it only with a grid.
fn crashShaded() -> bool {
  return obj.crashInfo.y > 0.5;
}
// Wrinkle and scratch noise on compressed metal: always with the dents, never on a phone's field.
fn crashDetail() -> bool {
  return obj.crashInfo.y < 0.5 || obj.crashInfo.z > 0.5;
}
fn vertexAt(p: vec3f, n: vec3f, uv: vec2f, tags: vec4u, rect: vec4f, supportP: vec3f, bakedAO: f32) -> SurfaceVertex {
  var bent = DeformResult(p, n, 0.0, 0.0);
  if (crashActive()) { bent = crashMove(p, n, tags); }
  if (tags.w == ${HERO_PART_ID.DOOR_FL}u && obj.doorFL.w > 0.005) {
    let c = cos(-obj.doorFL.w);
    let s = sin(-obj.doorFL.w);
    let rel = bent.pos - obj.doorFL.xyz;
    bent.pos = obj.doorFL.xyz + vec3f(rel.x * c + rel.z * s, rel.y, -rel.x * s + rel.z * c);
    bent.norm = normalize(vec3f(bent.norm.x * c + bent.norm.z * s, bent.norm.y, -bent.norm.x * s + bent.norm.z * c));
  }
  let world = obj.worldMat * vec4f(bent.pos, 1);
  let cur = view.vp * world;
  var prev = vec4f(0);
  if (PREVIOUS && obj.state.x > 0.5 && tags.x != CUT_CORE) {
    // The crash grid has no previous frame: a crash frame's own bend reads as still, never as a dent-shaped jump.
    prev = view.prevVP * (obj.prevWorldMat * vec4f(bent.pos, 1));
  }
  let clip = vec4f(cur.xy - view.jitterSize.xy * cur.w, cur.zw);
  return SurfaceVertex(clip, p, world.xyz, (obj.worldMat * vec4f(bent.norm, 0)).xyz,
    uv, cur, prev, tags, rect, vec4f(supportP, bent.scuff), n, bakedAO);
}
${HERO_PART_VISIBLE}
@vertex fn meshVertex(@location(0) p: vec4f, @location(1) n: vec2f, @location(2) uv: vec2f,
                     @location(3) tags: vec4u, @location(4) rect: vec4f) -> SurfaceVertex {
  let rn = octNormal(n);
  // #1141: bits 4..7 of tags.y hold the precomputed inward backing depth (0..15 in 0.25-grid-cell steps).
  let depth = f32(tags.y >> 4u) * 0.25 * obj.occScale.w;
  var out = vertexAt(p.xyz, rn, uv, tags, rect, p.xyz - rn * depth, p.w);
  // Every corner of a triangle carries its part, so a hidden part leaves the
  // whole triangle outside the clip volume.
  if (!partVisible(tags, obj.parts.x)) { out.position = vec4f(2.0, 2.0, 2.0, 1.0); }
  return out;
}
@vertex fn capVertex(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) supportP: vec3f) -> SurfaceVertex {
  return vertexAt(p, n, vec2f(0), vec4u(CUT_CORE,0,0,0), vec4f(0,0,1,1), supportP, 1.0);
}

fn sampleOcc(cell: vec3i, dim: vec3i) -> u32 {
  if (any(cell < vec3i(0)) || any(cell >= dim)) { return 0u; }
  return textureLoad(occupancy, cell, 0).r;
}
// #584 stage 2: front panels a crash field opens (the lifted hood, the popped bumper, the fenders, the lamps). Their
// inner faces draw as dark primed steel wherever a gap shows them, instead of letting the eye through the car.
fn crashOpened(in: SurfaceVertex) -> bool {
  let part = in.tags.w;
  return crashShaded() && in.tags.x != 1u && in.tags.x != CUT_CORE && (part == ${HERO_PART_ID.HOOD}u
    || part == ${HERO_PART_ID.FRONT_BUMPER}u || part == ${HERO_PART_ID.FENDER_FL}u || part == ${HERO_PART_ID.FENDER_FR}u
    || part == ${HERO_PART_ID.LAMPS_FRONT}u);
}
// Coarse-core mesh cars (#1141, occOrigin.w > 0.5) have zero 2.5 cm voxel faces behind their exterior shell.
// Whenever a Cleave plane, coarse carve, or detached body panel opens the shell, retain interior backfaces
// and shade them as primed stamped steel so openings never show empty road through the hull.
fn shellOpened() -> bool {
  return obj.doorFL.w > 0.005 || (obj.occOrigin.w > 0.5 && (obj.crop.w > 0 || (obj.sizeMode.w & 1u) != 0u
    || (obj.parts.x & ${HERO_BODY_PANEL_MASK}u) != ${HERO_BODY_PANEL_MASK}u));
}
fn faceRimMask(v: u32) -> u32 {
  return select(0u, v >> 2u, (v & 3u) == 2u);
}
// #1146: continuous distance (w, in coarse 10 cm cells) and outward-into-hole direction (xyz, rest/grid space)
// from a rim fragment to the nearest non-planar carved-away coarse cell boundary.
// Encoding in alive occupancy bytes:
//   1                 = intact alive cell
//   2 | (faceMask<<2) = 6-face carved rim neighbor (faceMask bits 0..5 = -X,+X,-Y,+Y,-Z,+Z)
//   3 | (diagMask<<2) = diagonal-only 26-connected rim neighbor (diagMask bits 0..5 = axis signs toward carved diagonals)
// Convex 2- or 3-face staircase corners are rounded into a C1-tangent quarter-circle arc of radius 0.5 coarse cells,
// matching makeCarveCaps on the CPU so the 3D torn-metal collar seats flush with the carved silhouette.
fn carvedRimDist(q: vec3f, cell: vec3i, occVal: u32, dim: vec3i) -> vec4f {
  let f = clamp(q - vec3f(cell), vec3f(0.0), vec3f(1.0));
  let mask = faceRimMask(occVal);
  if (mask != 0u) {
    let dNX = select(2.0, f.x, (mask & 1u) != 0u);
    let dPX = select(2.0, 1.0 - f.x, (mask & 2u) != 0u);
    let dNY = select(2.0, f.y, (mask & 4u) != 0u);
    let dPY = select(2.0, 1.0 - f.y, (mask & 8u) != 0u);
    let dNZ = select(2.0, f.z, (mask & 16u) != 0u);
    let dPZ = select(2.0, 1.0 - f.z, (mask & 32u) != 0u);
    let dX = min(dNX, dPX);
    let dY = min(dNY, dPY);
    let dZ = min(dNZ, dPZ);
    var d = min(min(dX, dY), dZ);
    // Quarter-circle corner rounding (r = 0.5): exact d on single-face walls, C1-tangent arc across 2+/3-face teeth.
    let cVec = max(vec3f(0.5) - vec3f(dX, dY, dZ), vec3f(0.0));
    let cLen = length(cVec);
    if (cLen > 0.0001) {
      d = 0.5 - cLen;
    }
    var hDir = vec3f(0.0);
    if ((mask & 1u) != 0u) { hDir.x -= 1.0 / (dNX + 0.08); }
    if ((mask & 2u) != 0u) { hDir.x += 1.0 / (dPX + 0.08); }
    if ((mask & 4u) != 0u) { hDir.y -= 1.0 / (dNY + 0.08); }
    if ((mask & 8u) != 0u) { hDir.y += 1.0 / (dPY + 0.08); }
    if ((mask & 16u) != 0u) { hDir.z -= 1.0 / (dNZ + 0.08); }
    if ((mask & 32u) != 0u) { hDir.z += 1.0 / (dPZ + 0.08); }
    let hLen = length(hDir);
    return vec4f(select(vec3f(0.0, 1.0, 0.0), hDir / max(hLen, 1e-5), hLen > 1e-5), d);
  }
  // Diagonal-only 26-connected rim cell ((occVal & 3u) == 3u): evaluate all 12 diagonal edges from the 6 face neighbors
  // (no midpoint f < 0.5 jump), then fall back to the packed diagMask for pure 3D corners and sparse 1-cell shells.
  let fx0 = f.x; let fx1 = 1.0 - f.x;
  let fy0 = f.y; let fy1 = 1.0 - f.y;
  let fz0 = f.z; let fz1 = 1.0 - f.z;
  let mNX = faceRimMask(sampleOcc(cell + vec3i(-1, 0, 0), dim));
  let mPX = faceRimMask(sampleOcc(cell + vec3i( 1, 0, 0), dim));
  let mNY = faceRimMask(sampleOcc(cell + vec3i( 0,-1, 0), dim));
  let mPY = faceRimMask(sampleOcc(cell + vec3i( 0, 1, 0), dim));
  let mNZ = faceRimMask(sampleOcc(cell + vec3i( 0, 0,-1), dim));
  let mPZ = faceRimMask(sampleOcc(cell + vec3i( 0, 0, 1), dim));
  var dBest = 2.0;
  var hDir = vec3f(0.0);
  if (((mNX & 4u) | (mNY & 1u)) != 0u) { let d = length(vec2f(fx0, fy0)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0, -fy0, 0.0); } }
  if (((mPX & 4u) | (mNY & 2u)) != 0u) { let d = length(vec2f(fx1, fy0)); if (d < dBest) { dBest = d; hDir = vec3f( fx1, -fy0, 0.0); } }
  if (((mNX & 8u) | (mPY & 1u)) != 0u) { let d = length(vec2f(fx0, fy1)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0,  fy1, 0.0); } }
  if (((mPX & 8u) | (mPY & 2u)) != 0u) { let d = length(vec2f(fx1, fy1)); if (d < dBest) { dBest = d; hDir = vec3f( fx1,  fy1, 0.0); } }
  if (((mNX & 16u) | (mNZ & 1u)) != 0u) { let d = length(vec2f(fx0, fz0)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0, 0.0, -fz0); } }
  if (((mPX & 16u) | (mNZ & 2u)) != 0u) { let d = length(vec2f(fx1, fz0)); if (d < dBest) { dBest = d; hDir = vec3f( fx1, 0.0, -fz0); } }
  if (((mNX & 32u) | (mPZ & 1u)) != 0u) { let d = length(vec2f(fx0, fz1)); if (d < dBest) { dBest = d; hDir = vec3f(-fx0, 0.0,  fz1); } }
  if (((mPX & 32u) | (mPZ & 2u)) != 0u) { let d = length(vec2f(fx1, fz1)); if (d < dBest) { dBest = d; hDir = vec3f( fx1, 0.0,  fz1); } }
  if (((mNY & 16u) | (mNZ & 4u)) != 0u) { let d = length(vec2f(fy0, fz0)); if (d < dBest) { dBest = d; hDir = vec3f(0.0, -fy0, -fz0); } }
  if (((mPY & 16u) | (mNZ & 8u)) != 0u) { let d = length(vec2f(fy1, fz0)); if (d < dBest) { dBest = d; hDir = vec3f(0.0,  fy1, -fz0); } }
  if (((mNY & 32u) | (mPZ & 4u)) != 0u) { let d = length(vec2f(fy0, fz1)); if (d < dBest) { dBest = d; hDir = vec3f(0.0, -fy0,  fz1); } }
  if (((mPY & 32u) | (mPZ & 8u)) != 0u) { let d = length(vec2f(fy1, fz1)); if (d < dBest) { dBest = d; hDir = vec3f(0.0,  fy1,  fz1); } }
  if (dBest > 1.5 && (occVal & 3u) == 3u) {
    let diagMask = occVal >> 2u;
    if (diagMask != 0u) {
      let hasX = (diagMask & 3u) != 0u;
      let hasY = (diagMask & 12u) != 0u;
      let hasZ = (diagMask & 48u) != 0u;
      let dNX = select(2.0, fx0, (diagMask & 1u) != 0u);
      let dPX = select(2.0, fx1, (diagMask & 2u) != 0u);
      let dNY = select(2.0, fy0, (diagMask & 4u) != 0u);
      let dPY = select(2.0, fy1, (diagMask & 8u) != 0u);
      let dNZ = select(2.0, fz0, (diagMask & 16u) != 0u);
      let dPZ = select(2.0, fz1, (diagMask & 32u) != 0u);
      let vx = select(0.0, select(dPX, -dNX, dNX <= dPX), hasX);
      let vy = select(0.0, select(dPY, -dNY, dNY <= dPY), hasY);
      let vz = select(0.0, select(dPZ, -dNZ, dNZ <= dPZ), hasZ);
      let dv = vec3f(vx, vy, vz);
      let dl = length(dv);
      if (dl < dBest) { dBest = dl; hDir = dv; }
    }
  }
  let hLen = length(hDir);
  return vec4f(select(vec3f(0.0, 1.0, 0.0), hDir / max(hLen, 1e-5), hLen > 1e-5), dBest);
}
// #1141, #1146: carved/clipped coverage status (0 = discard, 1 = alive intact cell, (v & 2u) != 0u = alive non-planar carved crater rim with 6-face mask in bits 2..7).
// Uses at most 2 coarse occupancy loads + analytic cut planes (replaces the 27-297 tap fine baseline lookup).
fn occStatus(in: SurfaceVertex, front: bool) -> u32 {
  if (in.world.y < view.tubeAnchor.w) { return 0u; }
  let layer = in.tags.x;
  if (layer != CUT_CORE && !partVisible(in.tags, obj.parts.x)) { return 0u; }
  if (layer == 1u && ((PANE_SIDE == 1u && front) || (PANE_SIDE == 2u && !front))) { return 0u; }
  if (!front && layer != 1u && layer != 5u && layer != CUT_CORE && (obj.sizeMode.w & 4u) == 0u && (in.tags.y & 4u) == 0u
      && !shellOpened() && !crashOpened(in)) { return 0u; }
  for (var i = 0; i < obj.crop.w; i++) {
    if (dot(obj.planes[i], vec4f(in.rest, 1)) < -0.0001) { return 0u; }
  }
  // CUT_CORE sheared-steel cross-section caps are clipped strictly by planes and hull bounds,
  // never discarded on cropped occupancy misses on support.
  if (layer == CUT_CORE) {
    let dim = obj.restSize.xyz;
    if (any(in.rest < vec3f(-0.5)) || any(in.rest > dim + vec3f(0.5))) { return 0u; }
    if ((obj.sizeMode.w & 1u) != 0u) {
      let own = in.rest * obj.occScale.xyz - obj.occOrigin.xyz;
      let pad = select(2.0, 0.75, obj.occOrigin.w > 0.5);
      if (any(own < vec3f(-pad)) || any(own > vec3f(obj.sizeMode.xyz) + vec3f(pad))) { return 0u; }
    }
    return 1u;
  }
  // Ejected breakaway panels with an explicit subset partMask render as complete crisp automotive panels
  // without discarding triangles on coarse cropped occupancy misses.
  if ((obj.sizeMode.w & 4u) != 0u && obj.parts.x != 0xffffffffu) {
    return 1u;
  }
  if ((obj.sizeMode.w & 1u) == 0u) { return 1u; }
  // Recessed, interior and modular parts sit away from exterior shell voxels: the engine bay deep in
  // the hollow hood cavity, the cockpit, the recessed grille backing (TRIM_MATTE sub 9), wheel-arch
  // liners (flags & 4) and standalone modular sub-meshes (ids 16..=31). partVisible, clip planes and
  // the surviving chunk's coarse occupancy crop bounds decide whether they belong to this piece.
  if (in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u || in.tags.w == ${HERO_PART_ID.COCKPIT}u || in.tags.w >= ${MODULAR_PART_START}u
      || (layer == TRIM_MATTE && in.tags.z == SUB_TRIM_MATTE_GRILLE_INTAKE) || (in.tags.y & 4u) != 0u) {
    let own = vec3i(floor(in.rest * obj.occScale.xyz - obj.occOrigin.xyz));
    return select(0u, 1u, all(own >= vec3i(0)) && all(own < vec3i(obj.sizeMode.xyz)));
  }
  if (obj.liveDirtyLo.w > 0.5 && (any(in.rest < obj.liveDirtyLo.xyz) || any(in.rest > obj.liveDirtyHi.xyz))) {
    return 1u;
  }
  let q = in.supportScuff.xyz * obj.occScale.xyz - obj.occOrigin.xyz;
  let occDim = vec3i(obj.sizeMode.xyz);
  let c0 = vec3i(floor(q));
  var hitV = sampleOcc(c0, occDim);
  var hitQ = q;
  var hitC = c0;
  if (hitV == 0u) {
    // One inward boundary nudge for fragments straddling an integer cell face.
    let q1 = q - in.restNormal * 0.25;
    let c1 = vec3i(floor(q1));
    if (any(c1 != c0)) {
      hitV = sampleOcc(c1, occDim);
      hitQ = q1;
      hitC = c1;
    }
  }
  if (hitV == 0u) { return 0u; }
  // #1146: round off sharp 90-degree voxel staircase teeth on non-planar carved boundaries into an organic torn edge
  // (backed by the 3D torn-metal collar generated in makeCarveCaps).
  if ((hitV & 3u) == 2u && (hitV >> 2u) != 0u && layer != 1u) {
    let rim = carvedRimDist(hitQ, hitC, hitV, occDim);
    let rip = (deformNoise(in.rest * 1.15) - 0.5) * 0.06 + (deformNoise(in.rest * 2.8) - 0.5) * 0.03;
    if (rim.w + rip < 0.0) { return 0u; }
  }
  return hitV;
}
fn charAt(p: vec3f) -> f32 {
  if ((obj.sizeMode.w & 2u) == 0u) { return 0.0; }
  let dim = vec3i(textureDimensions(heatGrid));
  let q = clamp(p * obj.liveDirtyHi.w - vec3f(0.5), vec3f(0.0), vec3f(dim - vec3i(1)));
  let i0 = vec3i(floor(q));
  let i1 = min(i0 + vec3i(1), dim - vec3i(1));
  let f = q - vec3f(i0);
  let c000 = textureLoad(heatGrid, vec3i(i0.x, i0.y, i0.z), 0).r;
  let c100 = textureLoad(heatGrid, vec3i(i1.x, i0.y, i0.z), 0).r;
  let c010 = textureLoad(heatGrid, vec3i(i0.x, i1.y, i0.z), 0).r;
  let c110 = textureLoad(heatGrid, vec3i(i1.x, i1.y, i0.z), 0).r;
  let c001 = textureLoad(heatGrid, vec3i(i0.x, i0.y, i1.z), 0).r;
  let c101 = textureLoad(heatGrid, vec3i(i1.x, i0.y, i1.z), 0).r;
  let c011 = textureLoad(heatGrid, vec3i(i0.x, i1.y, i1.z), 0).r;
  let c111 = textureLoad(heatGrid, vec3i(i1.x, i1.y, i1.z), 0).r;
  let h = mix(mix(mix(c000, c100, f.x), mix(c010, c110, f.x), f.y),
              mix(mix(c001, c101, f.x), mix(c011, c111, f.x), f.y), f.z);
  return smoothstep(0.20, 0.85, h * obj.state.z * knobs.fx1.x);
}
fn motion(in: SurfaceVertex) -> vec2f {
  if (min(in.previous.w, in.current.w) <= 0.0001) { return vec2f(2); }
  return (in.previous.xy / in.previous.w - in.current.xy / in.current.w) * vec2f(0.5, -0.5);
}

fn aaEdge(d: f32, footprint: f32) -> f32 {
  let w = max(footprint*0.75, 0.0001);
  return 1.0 - smoothstep(-w, w, d);
}
fn boxDist(p: vec2f, s: vec2f) -> f32 {
  let d = abs(p) - s;
  return length(max(d, vec2f(0))) + min(max(d.x,d.y),0.0);
}
fn lineDist(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let d = b-a;
  return length(p-a-d*clamp(dot(p-a,d)/max(dot(d,d),1e-7),0,1));
}
const FRONT_ASPECT = vec2f(2.15, 1.0);
fn frontSegment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  return lineDist(p, a * FRONT_ASPECT, b * FRONT_ASPECT);
}
struct FrontOptics {
  visor: f32,
  visorRib: f32,
  brow: f32,
  browCore: f32,
  drl: f32,
  drlCore: f32,
  drlGlow: f32,
  shelf: f32,
  projDome: f32,
  blueAccent: f32,
  gasket: f32,
}
// BMW G01 LCI Adaptive LED optics: dual asymmetric angular L/U DRL blades,
// continuous smooth amber upper eyebrow beneath a finely ribbed matte-black visor,
// and tangent-space parallax recessed bi-LED projectors with chrome shelves.
fn frontOptics(uv: vec2f, outward: f32, parallax: vec2f, footprint: vec2f) -> FrontOptics {
  let x = outward;
  let y = uv.y;
  let frontAA = max(footprint.x * FRONT_ASPECT.x, footprint.y);
  let p = vec2f(x, y) * FRONT_ASPECT;

  // Continuous smooth amber upper eyebrow following the upper eyelid slope (no dashes).
  let browY = 0.63 + 0.27 * x - 0.04 * x * x;
  let browSpan = smoothstep(0.055, 0.105, x) * (1.0 - smoothstep(0.895, 0.945, x));
  let browDy = abs(y - browY);
  let brow = aaEdge(browDy - 0.023, footprint.y) * browSpan;
  let browCore = aaEdge(browDy - 0.010, footprint.y) * browSpan;

  // Finely ribbed matte-black louvered upper visor tucked above the amber eyebrow.
  let visor = smoothstep(browY + 0.020, browY + 0.042, y) * smoothstep(0.04, 0.12, x);
  let visorRib = 0.5 + 0.5 * sin(x * 112.0 - y * 34.0);

  // Inner angular L/J DRL blade kicking cleanly inward toward the kidney grille,
  // stopping at outward=0.455 so a crisp dark vertical divider separates it from the outer blade.
  let dIn0 = frontSegment(p, vec2f(0.09, 0.24), vec2f(0.19, 0.17));
  let dIn1 = frontSegment(p, vec2f(0.19, 0.17), vec2f(0.40, 0.20));
  let dIn2 = frontSegment(p, vec2f(0.40, 0.20), vec2f(0.455, 0.35));
  let dIn3 = frontSegment(p, vec2f(0.455, 0.35), vec2f(0.42, 0.51));
  let dInner = min(min(dIn0, dIn1), min(dIn2, dIn3));

  // Outer angular U/L DRL cradle wrapping the outer projector and sweeping high toward the fender,
  // starting at outward=0.555 (0.10 outward / 0.215 aspect gap from inner blade — zero X-crossing).
  let dOut0 = frontSegment(p, vec2f(0.585, 0.54), vec2f(0.555, 0.38));
  let dOut1 = frontSegment(p, vec2f(0.555, 0.38), vec2f(0.60, 0.23));
  let dOut2 = frontSegment(p, vec2f(0.60, 0.23), vec2f(0.80, 0.27));
  let dOut3 = frontSegment(p, vec2f(0.80, 0.27), vec2f(0.90, 0.46));
  let dOut4 = frontSegment(p, vec2f(0.90, 0.46), vec2f(0.85, 0.68));
  let dOuter = min(min(min(dOut0, dOut1), min(dOut2, dOut3)), dOut4);

  let dDrl = min(dInner, dOuter);
  // Crisp light-guide blades: narrow body, hot core, short halo (the two L shapes stay separate).
  let drl = aaEdge(dDrl - 0.022, frontAA);
  let drlCore = aaEdge(dDrl - 0.010, frontAA);
  let drlGlow = exp(-max(dDrl - 0.022, 0.0) * 42.0) * (1.0 - visor);

  // View-dependent interior parallax planes recessed behind the outer polycarbonate coat.
  let shelfUV = vec2f(x, y) - parallax * 0.050;
  let deepUV = vec2f(x, y) - parallax * 0.068;
  let pShelf = shelfUV * FRONT_ASPECT;
  let pDeep = deepUV * FRONT_ASPECT;

  // Dual recessed dark bi-LED projector domes tucked strictly inside each DRL cradle.
  let rIn = length((pDeep - vec2f(0.29, 0.37) * FRONT_ASPECT) * vec2f(1.02, 1.24));
  let rOut = length((pDeep - vec2f(0.72, 0.44) * FRONT_ASPECT) * vec2f(0.98, 1.18));
  let projDome = max(aaEdge(rIn - 0.115, frontAA), aaEdge(rOut - 0.125, frontAA)) * (1.0 - visor) * (1.0 - drl);

  // Dark brushed-gunmetal internal reflector shelves & projector shrouds tucked strictly inside each cradle.
  let shelfIn = aaEdge(boxDist(pShelf - vec2f(0.29, 0.30) * FRONT_ASPECT, vec2f(0.15, 0.020)), frontAA);
  let shelfOut = aaEdge(boxDist(pShelf - vec2f(0.72, 0.37) * FRONT_ASPECT, vec2f(0.16, 0.022)), frontAA);
  let shroudIn = aaEdge(abs(rIn - 0.125) - 0.012, frontAA) * step(0.30, deepUV.y);
  let shroudOut = aaEdge(abs(rOut - 0.135) - 0.012, frontAA) * step(0.37, deepUV.y);
  let midTab = aaEdge(boxDist(pShelf - vec2f(0.505, 0.36) * FRONT_ASPECT, vec2f(0.016, 0.095)), frontAA);
  let shelf = max(max(max(shelfIn, shelfOut), max(shroudIn, shroudOut)), midTab) * (1.0 - visor) * (1.0 - drl);

  // Subtle BMW Adaptive LED / Laserlight cobalt-blue horizontal accent strips tucked beside the shelves.
  let blueIn = aaEdge(boxDist(pShelf - vec2f(0.29, 0.335) * FRONT_ASPECT, vec2f(0.11, 0.010)), frontAA);
  let blueOut = aaEdge(boxDist(pShelf - vec2f(0.72, 0.410) * FRONT_ASPECT, vec2f(0.12, 0.011)), frontAA);
  let blueAccent = max(blueIn, blueOut) * (1.0 - visor) * (1.0 - drl);

  // Clean dark perimeter rubber gasket framing the lens bezel.
  let edgeD = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  let gasket = aaEdge(edgeD - 0.032, max(footprint.x, footprint.y));

  return FrontOptics(visor, visorRib, brow, browCore, drl, drlCore, drlGlow, shelf, projDome, blueAccent, gasket);
}
// A round lamp (the registry's ring head, #584): four light-guide points round one rectangular projector, inside a
// bright reflector ring under a dark rim. q is lens space, one unit per lens height, centred; aspect the lens's own.
fn ringOptics(uv: vec2f, outward: f32, aspect: f32, parallax: vec2f, footprint: vec2f) -> FrontOptics {
  let aa = max(footprint.x * aspect, footprint.y);
  let q = (vec2f(outward, uv.y) - vec2f(0.5)) * vec2f(aspect, 1.0);
  let deep = q - parallax * 0.05 * vec2f(aspect, 1.0);
  let rim = 0.5 * min(aspect, 1.0);
  let r = length(q);
  let gasket = 1.0 - aaEdge(r - rim * 0.95, aa);
  let ring = aaEdge(abs(r - rim * 0.86) - 0.022, aa);
  let projDome = aaEdge(boxDist(deep - vec2f(0.0, -0.02) * rim * 2.0, vec2f(0.13, 0.09) * rim * 2.0) - 0.03 * rim * 2.0, aa);
  let slot = aaEdge(boxDist(deep - vec2f(0.0, 0.33) * rim * 2.0, vec2f(0.07, 0.022) * rim * 2.0), aa);
  var petal = 1e3;
  for (var k = 0; k < 4; k++) {
    let a = 0.785398 + 1.570796 * f32(k);
    let dir = vec2f(cos(a), sin(a));
    let local = deep - dir * rim * 0.56;
    // Each point is a short lozenge across the ring's radius, as the reference's four petals sit.
    let along = vec2f(dot(local, vec2f(-dir.y, dir.x)), dot(local, dir));
    petal = min(petal, boxDist(along, vec2f(0.085, 0.030) * rim * 2.0) - 0.022 * rim * 2.0);
  }
  let outline = aaEdge(abs(petal) - 0.012, aa);
  let fill = aaEdge(petal, aa);
  // A lit outline over a faint body: a solid bright fill blooms across the small lens and reads milky, where the
  // reference's interior stays smoked between the points.
  let drl = max(outline, fill * 0.22);
  let drlCore = aaEdge(abs(petal) - 0.005, aa);
  let drlGlow = exp(-max(petal, 0.0) * 90.0) * 0.4;
  let shelf = max(ring, slot) * (1.0 - drl) * (1.0 - projDome);
  return FrontOptics(0.0, 0.0, 0.0, 0.0, drl, drlCore, drlGlow, shelf, projDome * (1.0 - drl), 0.0, gasket);
}
// A slim lamp (the registry's strip head): one projector bowl in a reflector shroud over a light-guide strip along
// the lens's lower edge that turns up at its outer end. Lens space as ringOptics.
fn stripOptics(uv: vec2f, outward: f32, aspect: f32, parallax: vec2f, footprint: vec2f) -> FrontOptics {
  let aa = max(footprint.x * aspect, footprint.y);
  let p = vec2f(outward * aspect, uv.y);
  let d = min(lineDist(p, vec2f(0.03 * aspect, 0.27), vec2f(0.80 * aspect, 0.20)),
    lineDist(p, vec2f(0.80 * aspect, 0.20), vec2f(0.95 * aspect, 0.64)));
  let drl = aaEdge(d - 0.05, aa);
  let drlCore = aaEdge(d - 0.022, aa);
  let drlGlow = exp(-max(d - 0.05, 0.0) * 30.0);
  let deep = p - parallax * 0.06 * vec2f(aspect, 1.0);
  let c = vec2f(clamp(0.64 * aspect, 0.3, max(aspect - 0.3, 0.3)), 0.6);
  let rP = length(deep - c);
  let projDome = aaEdge(rP - 0.17, aa) * (1.0 - drl);
  let shroud = aaEdge(abs(rP - 0.21) - 0.025, aa);
  let shelf = max(shroud, aaEdge(boxDist(deep - vec2f(c.x * 0.45, 0.58), vec2f(c.x * 0.3, 0.025)), aa)) * (1.0 - drl) * (1.0 - projDome);
  let edgeD = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  let gasket = aaEdge(edgeD - 0.032, max(footprint.x, footprint.y));
  return FrontOptics(0.0, 0.0, 0.0, 0.0, drl, drlCore, drlGlow, shelf, projDome, 0.0, gasket);
}
// The car's own headlamp signature (instance parts.y, page/hero-livery.ts packLamps): blade (0, the look every
// hero drew before cars carried one), ring or strip, with or without the amber brow.
fn headOptics(uv: vec2f, outward: f32, aspect: f32, parallax: vec2f, footprint: vec2f) -> FrontOptics {
  let style = (obj.parts.y >> ${LAMP_HEAD_SHIFT}u) & 3u;
  if (style == ${LAMP_HEAD.ring}u) { return ringOptics(uv, outward, aspect, parallax, footprint); }
  if (style == ${LAMP_HEAD.strip}u) { return stripOptics(uv, outward, aspect, parallax, footprint); }
  var o = frontOptics(uv, outward, parallax, footprint);
  if ((obj.parts.y & ${LAMP_NO_BROW}u) != 0u) { o.brow = 0.0; o.browCore = 0.0; }
  return o;
}
const REAR_ASPECT = vec2f(2.2,1);
fn rearSegment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  return lineDist(p,a*REAR_ASPECT,b*REAR_ASPECT);
}
// Separate tailgate blades feed the raised pincer and its outer return.
fn rearGuideDist(p: vec2f) -> f32 {
  // Dip the upper tip into the tapered end of the baked lens.
  let innerShoulder = vec2f(.16,.548);
  let innerUpper = min(rearSegment(p,vec2f(.07,.463),innerShoulder),
    rearSegment(p,innerShoulder,vec2f(.53,.65)));
  let innerLower = rearSegment(p,vec2f(.125,.35),vec2f(.53,.38));
  let upperPeak = vec2f(.74,.87);
  let upperCorner = vec2f(.84,.83);
  let lowerTrough = vec2f(.74,.17);
  let lowerCorner = vec2f(.85,.20);
  let outerTop = vec2f(.90,.66);
  let outerBottom = vec2f(.90,.34);
  let upper = min(rearSegment(p,vec2f(.58,.66),upperPeak),
    min(rearSegment(p,upperPeak,upperCorner),rearSegment(p,upperCorner,outerTop)));
  let lower = min(rearSegment(p,vec2f(.58,.37),lowerTrough),
    min(rearSegment(p,lowerTrough,lowerCorner),rearSegment(p,lowerCorner,outerBottom)));
  let outer = min(min(upper,lower),rearSegment(p,outerTop,outerBottom));
  return min(min(innerUpper,innerLower),outer);
}
// Stroke distances for the plate's DIN-style numerals and capitals in
// character space. The 8 and 5 have round bowls and the 1 has a flag.
fn ovalStroke(p: vec2f, radii: vec2f) -> f32 {
  return abs(length(p/radii)-1.0)*min(radii.x,radii.y);
}
fn plateGlyph(p: vec2f, letter: i32) -> f32 {
  switch letter {
    case 0: {
      return min(ovalStroke((p-vec2f(0,.202)),vec2f(.17,.165)),
        ovalStroke((p+vec2f(0,.181)),vec2f(.195,.199)));
    }
    case 1: {
      return lineDist(vec2f(abs(p.x),p.y),vec2f(0,-.37),vec2f(.22,.37));
    }
    case 2: {
      return lineDist(abs(p),vec2f(0),vec2f(.21,.37));
    }
    case 3: {
      return min(lineDist(p,vec2f(-.17,.37),vec2f(-.17,-.37)),
        lineDist(p,vec2f(-.17,-.37),vec2f(.21,-.37)));
    }
    case 4: {
      return min(lineDist(p,vec2f(.13,.37),vec2f(-.22,-.10)),
        min(lineDist(p,vec2f(-.22,-.10),vec2f(.24,-.10)),lineDist(p,vec2f(.13,.37),vec2f(.13,-.37))));
    }
    case 5: {
      return min(lineDist(p,vec2f(-.14,.24),vec2f(.02,.37)),
        lineDist(p,vec2f(.02,.37),vec2f(.02,-.37)));
    }
    default: {
      let stem = min(lineDist(p,vec2f(.19,.37),vec2f(-.16,.37)),
        min(lineDist(p,vec2f(-.16,.37),vec2f(-.19,.04)),lineDist(p,vec2f(-.19,.04),vec2f(.08,.04))));
      let bowlP = p-vec2f(.015,-.165);
      let bowl = max(ovalStroke(bowlP,vec2f(.183,.211)),-bowlP.x+bowlP.y*.7);
      return min(stem,min(bowl,lineDist(p,vec2f(.04,-.37),vec2f(-.18,-.32))));
    }
  }
}
fn liveryBox(packed: u32, p: vec2f) -> bool {
  let lo = vec2f(f32(packed & 255u), f32((packed >> 16u) & 255u));
  let hi = vec2f(f32((packed >> 8u) & 255u), f32(packed >> 24u));
  return hi.x > lo.x && all(p >= lo) && all(p <= hi);
}
/**
 * Whether a painted fragment takes the livery's second colour (#584): its part is listed (the full skin), it lies in
 * the door box facing sideways (the coarse skin, which has one part), or it lies in the roof box facing up.
 */
fn liverySecondary(in: SurfaceVertex, mode: u32) -> bool {
  let part = in.tags.w;
  let coarse = (mode & ${COARSE_SKIN}u) != 0u;
  if (!coarse && part < 16u && ((obj.parts.y >> part) & 1u) != 0u) { return true; }
  if (coarse && abs(in.restNormal.z) > .45 && liveryBox(obj.parts.w, in.rest.xy)) { return true; }
  return in.restNormal.y > .55 && liveryBox(obj.parts.z, in.rest.xy);
}
fn plateColour(uv: vec2f, footprint: vec2f, paper: vec3f) -> vec3f {
  let x = (uv.x - .095) * 7.0 / .81;
  let aa = max(footprint.x * 7.0 / .81, footprint.y * 1.85);
  let ink = aaEdge(plateGlyph(vec2f(fract(x) - .5, (uv.y - .46) * 1.85), i32(floor(x))) - .040, aa)
    * step(0.0, x) * step(x, 7.0);
  let border = aaEdge(abs(boxDist(uv - .5, vec2f(.48, .45))) - .012, max(footprint.x, footprint.y));
  return mix(paper, vec3f(.015, .024, .057), max(ink, border * .46));
}
struct Roundel { colour: vec3f, metal: f32, rough: f32, ring: f32, disc: f32 }
fn roundel(uv: vec2f, aa: f32) -> Roundel {
  let p = (uv - .5) * 2.5;
  let r = length(p);
  let outerRing = aaEdge(abs(r - .900) - .056, aa);
  let innerRing = aaEdge(abs(r - .755) - .026, aa);
  let ring = max(outerRing, innerRing);
  let bevelGroove = max(
    aaEdge(abs(r - .845) - .016, aa),
    max(aaEdge(abs(r - .718) - .014, aa), aaEdge(abs(r - .305) - .014, aa)),
  );
  // Both front hood and rear hatch badge charts have +u pointing screen-left; placing the cutout at +p.x
  // puts the thick cobalt crescent on screen-right and opens to screen-left (matching Ref-1).
  let crescent = aaEdge(r - .70, aa) * (1.0 - aaEdge(length(p + vec2f(-.20, .015)) - .65, aa));
  let hub = aaEdge(r - .29, aa);
  // Radial CNC machining sheen across the anodized enamel and concentric brushed chrome rings.
  let polar = p / max(r, .01);
  let spun = .76 + .24 * (polar.x * polar.x);
  let lathe = .90 + .10 * abs(polar.y * .75 + polar.x * .66);
  let darkAnod = vec3f(.024, .030, .038) * (1.0 - .45 * bevelGroove);
  let cobalt = vec3f(.038, .21, .78) * spun;
  let ruby = vec3f(.74, .028, .048) * spun;
  let chrome = vec3f(.97, .98, 1.0) * lathe;
  var colour = mix(darkAnod, cobalt, crescent);
  colour = mix(colour, ruby, hub);
  colour = mix(colour, chrome, ring);
  return Roundel(colour, mix(.14, .97, ring), mix(.26, .10, ring), ring, aaEdge(r - .955, aa));
}
fn crackMask(p: vec2f, scale: f32, seed: f32, aa: f32) -> f32 {
  let q = p * 0.72;
  let r = length(q);
  let a = atan2(q.y, q.x + 1e-6);
  let bullseye = aaEdge(r - 0.017, aa) * 0.96;
  let innerCore = aaEdge(r - 0.042, aa) * 0.44;
  let stress = a + .047 * sin(7.0*a+seed) + .025 * sin(13.0*a-seed);
  let phase = stress * 9.0 + 0.28 * sin(r * 38.0 + seed) + 0.14 * cos(r * 74.0 - seed * 1.7);
  let spoke = aaEdge(abs(sin(phase)) * max(r, 0.018) / 9.0 - 0.0015, aa);
  let phase2 = stress * 15.0 + 0.35 * cos(r * 52.0 + seed * 2.1);
  let subSpoke = aaEdge(abs(sin(phase2)) * max(r, 0.022) / 15.0 - 0.001, aa) * (1.0 - smoothstep(0.14, 0.40, r)) * 0.85;
  let stagger = deformHash(vec3f(floor((a + PI) * 2.86), seed, 1.0));
  let ring = r * (49.0 + 12.0 * stagger) + stagger * 2.8 + .48*sin(5.0*a) + .24*sin(17.0*a);
  let bridge = deformHash(vec3f(floor((stress+PI)*2.86),floor(ring/PI+.5),seed));
  let arc = aaEdge(abs(sin(ring)) * .018 - .0012, aa) * smoothstep(.26,.62,bridge);
  let web = max(max(spoke, subSpoke), arc * .85) * (1.0 - smoothstep(0.16, 0.68, r));
  return clamp(max(max(bullseye, innerCore), web) * scale, 0.0, 1.0);
}

// #584 stage 2: a smashed headlamp lens in its own (outward, up) coordinates: (crack line 0..1, the shard's hash,
// 1 where the shard fell out, a second hash). Voronoi shards, smaller towards the blow at the outer lower corner,
// plus five radial cracks from it. LAMP_CELLS is the shard count across and up, before the blow's crowding.
const LAMP_CELLS = vec2f(11.0, 4.4);
fn lampShards(q: vec2f, aa: f32) -> vec4f {
  let blow = vec2f(0.94, 0.28);
  let rel = (q - blow) * vec2f(2.6, 1.0);
  let near = 1.0 - smoothstep(0.0, 0.9, length(rel));
  let p = vec2f(q.x * LAMP_CELLS.x, q.y * LAMP_CELLS.y) * (1.0 + 0.6 * near);
  let cell = floor(p);
  let f = p - cell;
  var d1 = 9.0;
  var nearest = vec2f(0.0);
  var nearCell = vec2f(0.0);
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let o = vec2f(f32(x), f32(y));
      let c = cell + o;
      let h = vec2f(deformHash(vec3f(c, 3.1)), deformHash(vec3f(c, 7.7)));
      let r = o + 0.15 + 0.7 * h - f;
      let d = dot(r, r);
      if (d < d1) { d1 = d; nearest = r; nearCell = c; }
    }
  }
  // Distance to the nearest border (the bisector with each neighbour), so the crack lines stay one width.
  var edge = 9.0;
  for (var y = -2; y <= 2; y++) {
    for (var x = -2; x <= 2; x++) {
      let o = vec2f(f32(x), f32(y));
      let c = cell + o;
      if (all(c == nearCell)) { continue; }
      let h = vec2f(deformHash(vec3f(c, 3.1)), deformHash(vec3f(c, 7.7)));
      let r = o + 0.15 + 0.7 * h - f;
      let diff = r - nearest;
      if (dot(diff, diff) > 1e-6) { edge = min(edge, dot(0.5 * (nearest + r), normalize(diff))); }
    }
  }
  let scale = LAMP_CELLS.x * (1.0 + 0.6 * near);
  // Hairlines in polycarbonate, a little wider where the blow landed.
  let width = 0.0018 + 0.0015 * near;
  // Crazing is dense at the blow and fades across the lens, so its far side reads as one clear pane with a few lines.
  let veins = aaEdge(edge / scale - width, aa) * (0.55 + 0.45 * near);
  let angle = atan2(rel.y, rel.x);
  let spokes = aaEdge(abs(sin(angle * 2.5 + 0.7)) * length(rel) * 0.4 - 0.004, aa) * (1.0 - smoothstep(0.25, 0.95, length(rel)));
  let id = deformHash(vec3f(nearCell, 11.3));
  let id2 = deformHash(vec3f(nearCell, 17.9));
  // A shard falls out more often near the blow, never at the frame's lip.
  let lip = min(min(q.x, 1.0 - q.x), min(q.y, 1.0 - q.y));
  let gone = step(id2, 0.10 + 0.32 * near) * smoothstep(0.06, 0.12, lip);
  return vec4f(clamp(max(veins, spokes), 0.0, 1.0), id, gone, id2);
}
struct Material {
  albedo: vec3f, emission: vec3f, dispersion: vec3f, rough: f32, metal: f32,
  coat: f32, ao: f32, reactive: f32, optics: f32, normal: vec3f, tangent: vec3f, dielectric: f32, coatRough: f32, atlasSample: vec4f,
  flopColor: vec3f, flopPower: f32,
  coatTint: vec3f, iridescence: f32, iridescenceThicknessNm: f32, iridescenceIor: f32, anisotropy: f32, gratingPeriodNm: f32,
  charAmt: f32, flake: f32, footprint: f32, bead: f32,
}
fn heroAtlas(uv: vec2f, x: vec2f, y: vec2f) -> vec4f {
  // Keep footprints within the two-texel base chart gutters, at this atlas's own side (128 or 256).
  let scale = min(1.0, (2.0/f32(textureDimensions(atlas).x)) / max(max(length(x),length(y)),1e-7));
  return textureSampleGrad(atlas,atlasSampler,uv,x*scale,y*scale);
}
fn material(in: SurfaceVertex, front: bool) -> Material {
  // recordGlass only submits validated GLASS ranges. Specialize both blended
  // passes so the driver can remove the paint, trim and lamp programs entirely.
  let layer = select(in.tags.x,GLASS,GLASS_STAGE != 0u);
  let sub = in.tags.z;
  let uv = (in.uv - in.rect.xy) / max(in.rect.zw, vec2f(0.00001));
  let n = normalize(in.normal) * select(-1.0,1.0,front);
  let dpX = dpdx(in.world);
  let dpY = dpdy(in.world);
  let du = dpdx(uv);
  let dv = dpdy(uv);
  // Cotangent chart basis; a UV fold retains its chart handedness.
  let determinant = du.x*dv.y - dv.x*du.y;
  let t0 = (dpX*dv.y - dpY*du.y) * sign(determinant);
  let b0 = (dpY*du.x - dpX*dv.x) * sign(determinant);
  let t = t0 - n*dot(n,t0);
  let b = b0 - n*dot(n,b0);
  let atlasDx = dpdx(in.uv);
  let atlasDy = dpdy(in.uv);
  var texel = vec4f(0);
  if (DEBUG == 3u && !CAP && layer != CUT_CORE) { texel = heroAtlas(in.uv,atlasDx,atlasDy); }
  let localX = dpdx(in.rest);
  let localY = dpdy(in.rest);
  let aa = length(du)+length(dv);
  let mode = obj.sizeMode.w;
  // Exterior paint and plain trim read the per-pixel surface mask (#584): A says the pixel lies in a mask chart,
  // R how much of it is black trim, G a shut line, B piano-black trim. A masked face shades as paint and blends
  // to trim by R, so the border follows the 4K source instead of the coarse triangles. No mask keeps the layer.
  let maskFace = (layer == BODY_PAINT || layer == TRIM_MATTE) && sub == 0u && (in.tags.y & 4u) == 0u
    && in.tags.w != ${HERO_PART_ID.ENGINE_BAY}u && !CAP;
  var surfaceTexel = vec4f(0);
  if (maskFace) {
    // Drop 2x2 quad-seam UV discontinuities straight to mip 0 so a chart seam never pulls mip 2+ shut lines or
    // trim across 16 texels into clean paint, and cap smooth footprints at 1.5 texels (inside the 2 px phone gutter).
    let texelSize = 1.0 / f32(textureDimensions(surfaceMask).x);
    let gradMax = max(length(atlasDx), length(atlasDy));
    let footprint = select(min(1.0, (1.5 * texelSize) / max(gradMax, 1e-7)), 0.0, gradMax > 6.0 * texelSize);
    surfaceTexel = textureSampleGrad(surfaceMask, atlasSampler, in.uv, atlasDx * footprint, atlasDy * footprint);
  }
  let masked = GLASS_STAGE == 0u && surfaceTexel.a > .001;
  // Mip and bilinear footprints at a chart edge average in the empty gutter (all zero): undo that weight.
  let maskCoverage = surfaceTexel.a;
  let maskInv = 1.0 / max(maskCoverage, 1e-3);
  // Paint is near white and trim near black, so a tenth of either reads as grey: resolve R to a narrow edge.
  let trimAmt = select(0.0, mix(select(0.0,1.0,layer == TRIM_MATTE), smoothstep(.3, .7, surfaceTexel.r*maskInv), maskCoverage), masked);
  let shadeLayer = select(layer,BODY_PAINT,masked);
  let semantic = min(shadeLayer,BADGE_PLATE);
  let roundelPaint = layer == BADGE_PLATE && sub == SUB_BADGE_PLATE_ROUNDEL;
  let painted = shadeLayer == BODY_PAINT || roundelPaint;
  let materialLayer = select(semantic,BODY_PAINT,roundelPaint);
  let materialId = select(OEM_LAYER_MATERIAL_ID[materialLayer], (mode >> ${PAINT_MATERIAL_SHIFT}u) & 255u,
    painted && (mode & ${HAS_PAINT_MATERIAL}u) != 0u);
  let preset = unpackOem(OEM_MATERIALS[materialId]);
  var coatRough = preset.coatRoughness;
  if (layer == LAMP) { coatRough = OEM_MATERIALS[OEM_LAYER_MATERIAL_ID[GLASS]].roughness; }
  if (painted && knobs.paint0.w >= 0) { coatRough = clamp(knobs.paint0.w,.03,1); }
  let nx = dpdx(n);
  let ny = dpdy(n);
  let variance = max(dot(nx,nx),dot(ny,ny))*.25;
  let filteredCoat = sqrt(sqrt(coatRough*coatRough*coatRough*coatRough + variance));
  var m = Material(preset.baseColor,vec3f(0),vec3f(0),preset.roughness,preset.metallic,preset.coatWeight,
    1,LAYER_REACTIVE[semantic],0,n,t,.04,filteredCoat,texel,preset.flopColor,preset.flopPower,
    preset.coatTint,preset.iridescence,preset.iridescenceThicknessNm,preset.iridescenceIor,preset.anisotropy,preset.gratingPeriodNm,0.0,0.0,max(length(localX),length(localY)),0.0);
  if (painted) {
    if ((mode & ${HAS_PAINT_TINT}u) != 0u) {
      let ratio = obj.paintTint.rgb / max(preset.baseColor, vec3f(0.0001));
      m.albedo = obj.paintTint.rgb;
      m.flopColor = clamp(preset.flopColor * ratio, vec3f(0.0), vec3f(1.0));
      // Custom-tinted metallic pearl keeps subtle pearlescence without overpowering the chosen OEM hue with rainbow shift.
      if (preset.iridescence > 0.0) {
        m.iridescence *= 0.18;
        m.flopColor = obj.paintTint.rgb * vec3f(0.30, 0.35, 0.52);
        m.flopPower = 2.4;
      }
    }
    if (materialId <= 1u && !roundelPaint) {
      m.flake = 1.0 - trimAmt;
      if (materialId == 1u && (mode & ${HAS_PAINT_TINT}u) != 0u) {
        let nv = clamp(dot(n, normalize(view.eye.xyz - in.world)),0,1);
        m.albedo = fn_pearl(m.albedo, nv, m.flake);
        m.flopColor = fn_pearl(m.flopColor, nv, m.flake);
      }
    }
    // The legacy dents' scuff roughens the paint broadly. The crash field's strain does not: buckled lacquer stays
    // glossy so the folds catch highlights, and only its scrape streaks below lose the coat.
    if ((obj.parts.y & ${LIVERY_ON}u) != 0u && liverySecondary(in, mode)) {
      m.albedo = vec3f(${LIVERY_SECONDARY.slice(0, 3).join(',')});
      m.flopColor = m.albedo;
      m.iridescence = 0.0;
    }
    m.rough = preset.roughness*knobs.paint0.x + knobs.paint0.y + select(in.supportScuff.w*.4, 0.0, crashShaded());
    m.metal = clamp(m.metal * knobs.paint1.x,0,1);
    m.coat = clamp(m.coat * obj.paintTint.w * knobs.paint0.z,0,1);
  }
  switch shadeLayer {
    case BODY_PAINT: {
      if (sub == SUB_BODY_PAINT_SHUTLINE) {
        let seam = abs(uv.x-0.5);
        let width = abs(du.x) + abs(dv.x);
        let shut = aaEdge(seam-.018,width);
        let bevel = sign(uv.x-0.5)*(aaEdge(seam-.035,width)-shut);
        // A panel gap reads as a thin dark line; a strong bevel tilt lit it up as a pale stripe instead.
        let darkening = 1.0 - clamp(.62 * knobs.paint1.z,0,.9) * shut;
        m.albedo *= darkening;
        m.flopColor *= darkening;
        m.ao -= .22 * shut;
        m.coat *= 1.0 - .7 * shut;
        m.normal = normalize(n + .05*bevel*t*inverseSqrt(max(dot(t,t),1e-14)));
      }
      if (front && in.supportScuff.w > 0.12 && crashDetail()) {
        // The crash field's geometry carries its own folds and its strain sits on them, so its wrinkle is a fine
        // texture only where the sheet bent hard, with no grey crease shadow; the legacy dents keep the old look.
        let field = crashShaded();
        // Masked trim takes the trim material below, so it takes neither the paint's wrinkle nor its scrapes.
        let paintShare = 1.0 - trimAmt;
        let foldAmt = select(smoothstep(0.10, 0.52, in.supportScuff.w), 0.35 * smoothstep(0.30, 0.80, in.supportScuff.w), field) * paintShare;
        // Sharp creased sheet-metal buckling folds catching crisp specular highlights along crumple ridges.
        let crinkleA = deformNoise(in.rest * vec3f(0.16, 0.24, 0.18)) - 0.5;
        let crinkleB = deformNoise(in.rest * vec3f(0.32, 0.44, 0.34) + vec3f(4.7, 2.1, 8.3)) - 0.5;
        let ridge = abs(crinkleA * 2.0) - 0.5;
        let tLen = inverseSqrt(max(dot(t, t), 1e-12));
        let bLen = inverseSqrt(max(dot(b, b), 1e-12));
        m.normal = normalize(m.normal + (t * tLen * (crinkleA * 0.62 + ridge * 0.24 + crinkleB * 0.22) + b * bLen * (crinkleB * 0.42 - crinkleA * 0.34)) * foldAmt);
        // Directional horizontal scrape streaks + tight folded impact crease (zero polka-dot spots). On the field
        // they are tighter and only they lose the clearcoat; the folded lacquer round them stays glossy.
        // On the crash field, bend strain peaks on fold crests (0.36..0.58) and contact patches (0.65..0.85) while
        // flat faces stay under 0.12: draw thin horizontal ridge scratches (not wide blobs) in neutral primer/satin steel.
        let scrapeCore = select(smoothstep(0.54, 0.88, in.supportScuff.w), smoothstep(0.38, 0.82, in.supportScuff.w), field) * paintShare;
        if (scrapeCore > 0.001) {
          let streakCoord = in.rest * vec3f(0.085, 1.40, 0.72);
          let streakA = deformNoise(streakCoord + vec3f(1.3, 0.7, 2.9));
          let streakB = deformNoise(streakCoord * vec3f(1.6, 2.8, 1.9) + vec3f(7.1, 3.4, 5.2));
          let streakField = streakA * 0.62 + streakB * 0.38;
          // Thin horizontal ridge scratches wrapping from front bumper around the corner onto the fender.
          let scratchA = 1.0 - abs(deformNoise(in.rest * vec3f(0.11, 3.60, 0.14) + vec3f(1.3, 0.7, 2.9)) * 2.0 - 1.0);
          let scratchB = 1.0 - abs(deformNoise(in.rest * vec3f(0.17, 6.20, 0.22) + vec3f(7.1, 3.4, 5.2)) * 2.0 - 1.0);
          let patchGate = smoothstep(0.34, 0.66, deformNoise(in.rest * vec3f(0.22, 0.55, 0.24) + vec3f(3.1, 1.7, 5.4)));
          let scratchLine = max(scratchA * 0.72 + scratchB * 0.28, scratchB) * patchGate;
          // Broken edges of the scrape expose nested, successively smaller patches.
          let chips = finishHash(floor(panelUV(in.rest,in.restNormal) * vec2f(2.5,6.0))).z;
          let depth = clamp((scratchLine * .86 + streakField * .32 + .26 * (chips-.56)) * scrapeCore,0,1);
          let exposed = fn_peel(depth);
          let fieldPrimer = exposed.y * .92;
          let primerStreak = select(smoothstep(0.66, 0.74, streakField) * scrapeCore * 0.56, fieldPrimer, field);
          let steelStreak = select(smoothstep(0.75, 0.82, streakField) * smoothstep(0.62, 0.90, in.supportScuff.w) * 0.84, exposed.z * .94, field) * paintShare;
          let creaseShadow = select(smoothstep(0.62, 0.88, abs(crinkleA * 2.0)) * scrapeCore * 0.36, 0.0, field);
          let primerCol = select(vec3f(0.16, 0.17, 0.19), vec3f(0.14, 0.14, 0.15), field);
          let bareSteel = select(mix(vec3f(0.50, 0.53, 0.58), vec3f(0.68, 0.71, 0.76), streakB), mix(vec3f(0.42, 0.43, 0.45), vec3f(0.56, 0.57, 0.59), scratchB), field);
          m.albedo = mix(m.albedo, primerCol, primerStreak);
          m.albedo = mix(m.albedo, bareSteel, steelStreak);
          m.albedo *= (1.0 - creaseShadow);
          m.flopColor = mix(m.flopColor, primerCol, primerStreak);
          m.flopColor = mix(m.flopColor, bareSteel, steelStreak);
          m.rough = mix(m.rough, select(0.64, 0.70, field), primerStreak);
          m.rough = mix(m.rough, select(0.28, 0.44, field), steelStreak);
          m.metal = mix(m.metal, select(0.14, 0.06, field), primerStreak);
          m.metal = mix(m.metal, select(0.84, 0.45, field), steelStreak);
          m.coat *= 1.0 - max(exposed.x, max(primerStreak * 0.85, steelStreak));
          m.iridescence *= (1.0 - max(primerStreak, steelStreak));
          m.coatTint = mix(m.coatTint, vec3f(1.0), max(primerStreak, steelStreak));
          m.ao *= (1.0 - creaseShadow * 0.45);
        }
      }
      if (!front) {
        m.albedo = vec3f(.16,.17,.18); m.flopColor = m.albedo; m.metal = .78; m.rough = .46;
        m.coat = 0; m.flopPower = 0; m.coatTint = vec3f(1.0); m.iridescence = 0; m.anisotropy = 0;
      }
    }
    case GLASS: {
      if ((mode & ${OPAQUE_GLASS}u) != 0u) {
        // A coarse far skin has no cabin behind its panes: dark smoked privacy glass that only reflects.
        m.optics = 0.0; m.albedo = vec3f(0.014, 0.017, 0.022); m.flopColor = m.albedo; m.flopPower = 0.0;
        m.rough = 0.04; m.metal = 0.0; m.coat = 1.0; m.coatRough = 0.03; m.dielectric = 0.06;
      } else {
        m.optics = 1;
        let size = obj.restSize.xyz;
        let longitudinal = select(in.rest.x/size.x,in.rest.z/size.z,obj.state.w > .5);
        let towardRear = select(longitudinal,1.0-longitudinal,(mode & 8u) == 0u);
        // OEM glazing: a light green-grey solar tint on the windscreen and front doors, and privacy glass that steps in
        // at the B-pillar (about 54% back from the nose) over the rear doors, quarter lights and hatch.
        let smoked = mix(vec3f(.60,.66,.64),vec3f(.17,.18,.20),smoothstep(.51,.56,towardRear));
        m.dispersion = select(vec3f(.96,.97,.98),smoked,front);
        // Raked windshield reads as laminated glass with a stronger sky sheen than the side panes.
        let axialN = select(in.restNormal.x,in.restNormal.z,obj.state.w > .5);
        let forwardN = select(axialN,-axialN,(mode & 8u) != 0u);
        m.dielectric = mix(.048,.072,smoothstep(.28,.5,forwardN));
        m.dispersion = mix(vec3f(1),m.dispersion,knobs.glass0.x);
        // OEM ceramic frit: an opaque gloss-black band round each car's own measured windscreen perimeter
        // (~10 cm along the glass at the cowl, 8 cm at the header, 6 cm down each A-pillar) fading smoothly
        // inward over a dot-matrix band, with no hard normal threshold that can clip raked roofs (#1137).
        if (obj.windscreen1.z > 0.0) {
          let wide = obj.state.w > .5;
          let alongAxis = select(in.rest.x, in.rest.z, wide);
          let along = select(alongAxis, select(size.x, size.z, wide) - alongAxis, (mode & 8u) != 0u);
          let sideN = abs(select(in.restNormal.z, in.restNormal.x, wide));
          let wsMask = smoothstep(.04, .14, forwardN) * smoothstep(.55, .35, sideN)
            * smoothstep(obj.windscreen1.x - 2.0, obj.windscreen1.x + 1.0, along);
          if (wsMask > 0.0) {
            let lateral = abs(select(in.rest.z - size.z*.5, in.rest.x - size.x*.5, wide));
            let yFoot = obj.windscreen0.x;
            let yHeader = obj.windscreen0.y;
            let tY = clamp((in.rest.y - yFoot) / max(yHeader - yFoot, 1.0), 0.0, 1.0);
            let halfW = mix(obj.windscreen0.z, obj.windscreen0.w, tY);
            let rake = obj.windscreen1.z;
            let edge = min(min((in.rest.y - yFoot) * rake / 4.0, (yHeader - in.rest.y) * rake / 3.2), (halfW - lateral) / 2.4);
            let dotsUV = vec2f(lateral, (in.rest.y - yFoot) * rake) * 2.6;
            let radius = .45 * (1.0 - smoothstep(.88,1.70,edge));
            let dx = vec2f(select(localX.z,localX.x,wide),localX.y*rake);
            let dy = vec2f(select(localY.z,localY.x,wide),localY.y*rake);
            let dots = fritCoverage(dotsUV,radius,2.6*max(length(dx),length(dy)));
            let frit = max(1.0 - smoothstep(.91,1.0,edge),dots) * wsMask;
            m.dispersion = mix(m.dispersion, vec3f(.012), frit);
            m.albedo = mix(m.albedo, vec3f(.012), frit);
          }
        }
      }
      if (obj.state.y > 0.0) {
        let delta = in.rest-obj.crackCenter.xyz;
        // Project the strike onto the pane in rest cells. A chart seam must not restart the web.
        let wide = obj.state.w > .5;
        let side = abs(select(in.restNormal.z,in.restNormal.x,wide)) > .62;
        var offset = vec2f(select(delta.z,delta.x,side != wide),delta.y);
        if (!side && obj.windscreen1.z > 0.0) {
          let foot = obj.windscreen0.x;
          let height = max(1.0,obj.windscreen0.y-foot);
          let hit = clamp(obj.crackCenter.y,foot+.24*height,foot+.78*height);
          offset.y = (in.rest.y-hit)*obj.windscreen1.z;
          let span = .78 * min(obj.windscreen0.z,obj.windscreen0.w);
          let u = select(in.rest.z,in.rest.x,wide) - .5 * select(obj.restSize.z,obj.restSize.x,wide);
          offset.x = u - clamp(u-offset.x,-span,span);
        }
        let crackP = offset * .045;
        let crackAA = min(.009,m.footprint*.0225);
        let crack = crackMask(crackP,obj.state.y,obj.crackCenter.w,crackAA);
        // The two sides of a radial fracture catch different parts of the sky.
        let stress = fractureSlope(crackP,crack);
        let tilt = t * stress.x * inverseSqrt(max(dot(t,t),1e-8)) + b * stress.y * inverseSqrt(max(dot(b,b),1e-8));
        m.normal = normalize(m.normal + tilt);
        m.albedo = mix(m.albedo,vec3f(.84,.88,.92),crack*.90);
        m.dispersion *= (1.0-0.84*crack);
        m.rough = clamp(m.rough + crack*.52, .04, .92);
        m.emission = vec3f(.44,.47,.51)*crack;
        m.reactive = .90;
      }
    }
    case TRIM_MATTE: {
      let size = obj.restSize.xyz;
      let halfW = size.z * 0.5;
      let nx = in.rest.x / max(size.x, 1.0);
      let ny = in.rest.y / max(size.y, 1.0);
      let ndz = abs(in.rest.z - halfW) / max(size.z, 1.0);
      if (sub == SUB_TRIM_MATTE_FRIT) {
        let edge = min(min(uv.x,1-uv.x),min(uv.y,1-uv.y));
        let dots = aaEdge(length(fract(uv*vec2f(19,23))-.5)-.20,aa*23.0);
        let frit = max(aaEdge(edge-0.32,aa),aaEdge(edge-0.45,aa)*dots);
        m.albedo = mix(m.albedo,vec3f(.009,.011,.013),frit);
        m.rough = mix(preset.roughness,.29,frit);
      } else if (sub == SUB_TRIM_MATTE_GRILLE_INTAKE && ((obj.parts.y >> ${LIVERY_GRILLE_SHIFT}u) & 15u) == ${LIVERY_GRILLE.honeycomb}u) {
        // #584 a wide honeycomb grille (style 1): a fine hex mesh on the forward faces, satin black around it.
        let facing = smoothstep(.35, .62, abs(in.restNormal.x));
        let hp = vec2f(in.rest.z * 0.62, in.rest.y * 0.95);
        let rowShift = floor(hp.y) * 0.5;
        let cell = abs(fract(vec2f(hp.x + rowShift, hp.y)) - vec2f(0.5));
        let hexD = max(cell.x * 1.15 + cell.y * 0.55, cell.y);
        // Filtered by the pixel's footprint in hex cells: where the bar turns away (or is far) a cell spans a few
        // pixels or less, and the unfiltered ribs alias into a row of bright glyphs. There it fades to satin.
        let hexFoot = length(vec2f(localX.z * 0.62, localX.y * 0.95)) + length(vec2f(localY.z * 0.62, localY.y * 0.95));
        let resolved = 1.0 - smoothstep(0.18, 0.42, hexFoot);
        let sharp = smoothstep(0.30 - hexFoot * 0.5, 0.40 + hexFoot * 0.5, hexD);
        let rib = mix(1.0, mix(0.55, sharp, resolved), facing);
        m.albedo = mix(vec3f(0.004, 0.005, 0.006), vec3f(0.020, 0.022, 0.026), rib);
        m.flopColor = m.albedo;
        m.rough = mix(0.86, 0.44, rib);
        m.metal = 0.03;
        m.coat = 0.2 * rib * facing * resolved;
        m.ao *= mix(0.40, 0.92, rib);
      } else if (sub == SUB_TRIM_MATTE_GRILLE_INTAKE) {
        // Crisp procedural dark recessed horizontal louver / honeycomb shading for front intakes & grille shutters.
        // Normalized ratios of baseline size so upper grille, lower intake, splitter bar, and side curtains scale to any car.
        let isUpperGrille = ny >= 0.354286 && ndz < 0.183333;
        let isCenterLower = ndz < 0.194444 && ny < 0.328571;
        let tLen = inverseSqrt(max(dot(t, t), 1e-12));
        let bLen = inverseSqrt(max(dot(b, b), 1e-12));
        if (isUpperGrille) {
          // Deep recessed dark horizontal radiator / active shutter slats behind 3D kidney bars.
          let slatPhase = fract(in.rest.y * 0.85);
          let slatFace = smoothstep(0.14, 0.30, slatPhase) * (1.0 - smoothstep(0.68, 0.84, slatPhase));
          // Matte black plastic, as on the real grille: no coat, so the studio tubes do not streak across the slats.
          m.albedo = mix(vec3f(0.005, 0.006, 0.008), vec3f(0.015, 0.017, 0.021), slatFace);
          m.rough = mix(0.88, 0.72, slatFace);
          m.metal = 0.02;
          m.coat = 0.0;
          m.ao *= mix(0.45, 0.85, slatFace);
        } else if (isCenterLower) {
          // Recessed lower center honeycomb mesh + crisp horizontal structural splitter bar.
          let hp = vec2f(in.rest.z * 0.72, in.rest.y * 1.15);
          let rowShift = floor(hp.y) * 0.5;
          let cell = abs(fract(vec2f(hp.x + rowShift, hp.y)) - vec2f(0.5));
          let hexD = max(cell.x * 1.15 + cell.y * 0.55, cell.y);
          let rib = smoothstep(0.32, 0.42, hexD);
          let hBar = 1.0 - smoothstep(0.35, 0.58, abs(ny - 0.26) * size.y);
          let solid = max(rib, hBar);
          m.albedo = mix(vec3f(0.005, 0.006, 0.008), vec3f(0.018, 0.020, 0.024), solid);
          m.rough = mix(0.82, 0.24, solid);
          m.metal = 0.04;
          m.coat = 0.35 * solid;
          m.ao *= mix(0.42, 0.90, solid);
          m.normal = normalize(n + b * bLen * (0.14 * hBar));
        } else {
          // Corner air-curtain intakes: gloss-black outer frame + crisp dark recessed horizontal louver fins.
          let louverP = fract(in.rest.y * 0.52);
          let finLip = smoothstep(0.16, 0.28, louverP) * (1.0 - smoothstep(0.54, 0.68, louverP));
          let finTilt = (louverP - 0.38) * finLip;
          m.albedo = mix(vec3f(0.007, 0.008, 0.011), vec3f(0.022, 0.024, 0.029), finLip);
          m.rough = mix(0.68, 0.20, finLip);
          m.metal = 0.04;
          m.coat = 0.45 * finLip;
          m.ao *= mix(0.55, 0.92, finLip);
          m.normal = normalize(n + (b * bLen * (0.18 * finTilt) + t * tLen * 0.04));
        }
      } else if ((in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u || (in.tags.y & 4u) != 0u) && (obj.sizeMode.w & ${HAS_ALBEDO_ATLAS}u) == 0u) {
        // Dark matte rubberized undercoating for inner wheel-arch aprons & engine bay cavities (zero blue sky gloss).
        m.albedo = vec3f(0.020, 0.022, 0.025);
        m.rough = 0.90;
        m.metal = 0.04;
        m.coat = 0.0;
        m.dielectric = 0.02;
        if (in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u && nx > 0.912234 && abs(n.x) > 0.62) {
          // Recessed dark anodized horizontal aluminum radiator cooling fins.
          let fin = smoothstep(0.22, 0.72, abs(fract(in.rest.y * 2.2) - 0.5) * 2.0);
          let rib = 1.0 - smoothstep(0.08, 0.16, abs(fract(in.rest.z * 0.18) - 0.5));
          let coreVal = max(fin * 0.85, rib);
          m.albedo = mix(vec3f(0.009, 0.010, 0.012), vec3f(0.030, 0.032, 0.036), coreVal);
          m.rough = mix(0.94, 0.64, coreVal);
          m.metal = mix(0.04, 0.22, coreVal);
        }
        if (in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u) {
          if (sub == SUB_TRIM_MATTE_BAY_COVER) {
            // Satin graphite engine cover and airbox with a faint cast grain.
            let grain = deformNoise(in.rest * 1.7);
            m.albedo = mix(vec3f(0.050, 0.052, 0.056), vec3f(0.072, 0.074, 0.079), grain);
            m.rough = 0.46;
            m.coat = 0.0;
            m.dielectric = 0.04;
          } else if (sub == SUB_TRIM_MATTE_BAY_CAP) {
            // Service caps: oil filler, dipstick, coolant and brake fluid in OEM yellow.
            m.albedo = vec3f(0.78, 0.55, 0.04);
            m.rough = 0.38;
            m.metal = 0.0;
            m.dielectric = 0.045;
          } else if (sub == SUB_TRIM_MATTE_BAY_FRAME) {
            // Firewall, cowl lip and frame rails in body-shell grey primer.
            m.albedo = vec3f(0.11, 0.112, 0.118);
            m.rough = 0.62;
            m.dielectric = 0.04;
          } else if (sub == SUB_TRIM_MATTE_BAY_TANK) {
            // Translucent off-white fluid reservoirs.
            m.albedo = vec3f(0.50, 0.49, 0.45);
            m.rough = 0.34;
            m.dielectric = 0.045;
          }
        }
      }
    }
    case CHROME_METAL: {
      // Smoked dark chrome (a patrol car's exhaust tips): a dim, still-mirror metal.
      if (sub == SUB_CHROME_METAL_DARK_CHROME) {
        m.albedo *= vec3f(0.28, 0.285, 0.30);
        m.flopColor = m.albedo;
        m.rough = max(m.rough, 0.18);
      }
    }
    case LAMP: {
      m.optics = 2;
      m.dielectric = .05054;
      m.coat = 1;
      let rear = sub >= SUB_LAMP_RL;
      let outward = select(uv.x,1.0-uv.x,sub == SUB_LAMP_FL || sub == SUB_LAMP_RR);
      let footprint = abs(du)+abs(dv);
      let lampAA = max(.56*footprint.y,footprint.x);
      // The lens's own width over height, from the chart's tangents (world length per unit of u and of v).
      let lensAspect = clamp(length(t) / max(length(b), 1e-6), 0.25, 8.0);
      if (sub == 0u) {
        let size = obj.restSize.xyz;
        let frontZ = obj.state.w > 0.5;
        let longitudinal = select(in.rest.x/size.x,in.rest.z/size.z,frontZ);
        let frontHalf = (longitudinal >= .5) != ((obj.sizeMode.w & 8u) != 0u);
        m.albedo = select(vec3f(.32,.009,.016),vec3f(.64,.20,.015),frontHalf);
        m.rough = .14;
        if (frontHalf && (obj.parts.y & ${LAMP_AUX_WHITE}u) != 0u) {
          // The car's other front lenses are running lights (registry lamps.aux white): a clear lens over a frosted
          // guide that lights white with the headlamps' running gain. Amber stays for a car whose are indicators.
          m.albedo = vec3f(.58,.60,.64);
          m.flopColor = m.albedo;
          m.rough = .22;
          let gain = max(max(obj.lampMask[0], obj.lampMask[1]), 0.0) * knobs.lamps0.x * select(1.0, 0.0, (obj.sizeMode.w & ${4 | WRECKED}u) != 0u);
          m.emission = vec3f(8.2, 8.7, 9.5) * 0.6 * gain * knobs.lamps0.y;
        }
      } else if (sub > SUB_LAMP_RR) {
        // #584 patrol strobes (sf/hero-equipment.mjs): red, blue and amber lenses glowing low and flashing in
        // double pulses, red and blue and each side out of phase.
        let lens = select(select(vec3f(${PATROL_AMBER}),vec3f(${PATROL_BLUE}),sub == SUB_LAMP_STROBE_BLUE),vec3f(${PATROL_RED}),sub == SUB_LAMP_STROBE_RED);
        m.albedo = lens*.22 + vec3f(.006);
        m.flopColor = m.albedo;
        m.rough = .12;
        let phase = u32(in.rest.z < obj.restSize.z * .5) + 2u*u32(sub == SUB_LAMP_STROBE_BLUE);
        let flash = f32((u32(view.localLampFrame.w) >> phase) & 1u);
        // An ejected panel (mode bit 4), a wreck (WRECKED), or switched-off strobes (STROBES_OFF) stay dark.
        let live = select(1.0, 0.0, (obj.sizeMode.w & ${4 | WRECKED | STROBES_OFF}u) != 0u);
        m.emission = lens*(.55 + 5.5*flash)*knobs.lamps0.x*live;
      } else if (sub <= SUB_LAMP_RR) {
        let rawLamp = select(obj.lampMask[sub-SUB_LAMP_FL],0.0,(obj.sizeMode.w&4u)!=0u);
        let shattered = rawLamp < -0.5;
        let gain = max(rawLamp, 0.0) * knobs.lamps0.x;
        if (shattered && !rear) {
          // #584 stage 2: a smashed headlamp. The lens stays in its frame as cracked smoked polycarbonate: shards that
          // each catch the sky at their own tilt, stress-whitened crack lines between them, radial cracks from the
          // blow at the outer lower corner, and a few shards gone, showing the dark housing. Behind it the reflector
          // shelves and projector shrouds are dull and broken and the DRL guide survives in pieces.
          m.optics = 0.0;
          m.emission = vec3f(0.0);
          let vDir = normalize(view.eye.xyz - in.world);
          let tUnit = t * inverseSqrt(max(dot(t, t), 1e-12));
          let bUnit = b * inverseSqrt(max(dot(b, b), 1e-12));
          let outDir = select(tUnit, -tUnit, sub == SUB_LAMP_FL);
          let vz = max(dot(vDir, n), 0.32);
          let parallax = clamp(vec2f(dot(vDir, outDir), dot(vDir, bUnit)) / vz, vec2f(-0.75), vec2f(0.75));
          let optics = headOptics(uv, outward, lensAspect, parallax, footprint);
          let shards = lampShards(vec2f(outward, uv.y), lampAA);
          let gone = shards.z;
          let crack = shards.x;
          // Behind the lens: dulled, broken reflector chrome and dark projector bowls in a sooty housing.
          let shelfKept = step(0.38, shards.y);
          var inner = vec3f(0.010, 0.011, 0.014);
          inner = mix(inner, vec3f(0.018, 0.020, 0.026), optics.projDome);
          inner = mix(inner, vec3f(0.30, 0.31, 0.33), optics.shelf * shelfKept);
          inner = mix(inner, vec3f(0.42, 0.44, 0.47), optics.drl * step(0.5, shards.y) * 0.8);
          inner = mix(inner, vec3f(0.006, 0.007, 0.009), optics.gasket);
          let innerMetal = optics.shelf * shelfKept * 0.85;
          // The lens over it: smoked where a shard holds, nothing where it fell out, white along each crack.
          let smoked = inner * 0.78 + vec3f(0.006, 0.007, 0.009);
          let hole = inner * 0.45;
          m.albedo = mix(smoked, hole, gone);
          m.albedo = mix(m.albedo, vec3f(0.58, 0.59, 0.61), crack * (1.0 - gone));
          m.flopColor = m.albedo;
          m.metal = mix(innerMetal * 0.6, innerMetal * 0.4, gone) * (1.0 - crack);
          m.rough = mix(mix(0.30, 0.55, gone), 0.34, crack);
          m.coat = 0.75 * (1.0 - gone) * (1.0 - crack) * (1.0 - optics.gasket * 0.65);
          let coatRough2 = 0.03 * 0.03;
          m.coatRough = sqrt(sqrt(coatRough2 * coatRough2 + variance));
          m.ao = mix(1.0, 0.45, gone);
          // Each shard sits at its own tilt, so the sky breaks into facets across the lens.
          let tilt = (shards.yw - vec2f(0.5)) * 0.18 * (1.0 - gone);
          m.normal = normalize(m.normal + tUnit * tilt.x + bUnit * tilt.y);
        } else if (shattered) {
          // Knocked-out smashed headlamp cavity: deep dark recessed housing, crooked broken dual-projector metal buckets,
          // and asymmetric cracked polycarbonate shards clinging only to two corners (zero cartoon starburst!).
          m.optics = 0.0;
          m.coat = 0.0;
          m.emission = vec3f(0.0);
          let cavityNoise = deformNoise(in.rest * 0.95);
          // Crooked recessed broken dual-projector rings inside the smashed housing
          let pA = vec2f((outward - 0.33) * 0.95 + (uv.y - 0.44) * 0.30, (uv.y - 0.44) * 0.95 - (outward - 0.33) * 0.30);
          let pB = vec2f((outward - 0.68) * 0.92 - (uv.y - 0.54) * 0.38, (uv.y - 0.54) * 0.92 + (outward - 0.68) * 0.38);
          let rA = length(pA * vec2f(1.35, 1.95));
          let rB = length(pB * vec2f(1.35, 1.95));
          let brokenRing = max(aaEdge(abs(rA - 0.17) - 0.024, lampAA), aaEdge(abs(rB - 0.16) - 0.022, lampAA) * step(0.0, pB.y + 0.04));
          let innerBowl = max(aaEdge(rA - 0.15, lampAA), aaEdge(rB - 0.14, lampAA)) * 0.45;
          // Asymmetric corner shards only (upper-inner corner & outer tip), bounded by sharp straight fracture planes
          let cornerA = aaEdge((outward * 0.92 + (1.0 - uv.y) * 1.15) - 0.42 - 0.04 * sin(outward * 18.0), lampAA);
          let cornerB = aaEdge(((1.0 - outward) * 1.05 + uv.y * 0.85) - 0.38 - 0.03 * cos(uv.y * 16.0), lampAA);
          let outerLip = aaEdge(min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y)) - 0.045, lampAA);
          let shard = max(max(cornerA, cornerB), outerLip * 0.55);
          let crackLine = max(
            aaEdge(abs((outward - 0.18) * 1.3 + (uv.y - 0.82) * 0.7) - 0.012, lampAA) * cornerA,
            aaEdge(abs((outward - 0.84) * 0.8 - (uv.y - 0.22) * 1.2) - 0.012, lampAA) * cornerB,
          );
          let cavityCol = mix(vec3f(0.012, 0.014, 0.018), vec3f(0.034, 0.037, 0.043), cavityNoise * 0.6);
          let reflCol = vec3f(0.16, 0.18, 0.21);
          let shardCol = mix(vec3f(0.46, 0.50, 0.55), vec3f(0.84, 0.88, 0.92), crackLine);
          m.albedo = mix(cavityCol, vec3f(0.045, 0.052, 0.062), innerBowl);
          m.albedo = mix(m.albedo, reflCol, brokenRing * 0.82);
          m.albedo = mix(m.albedo, shardCol, shard * 0.84);
          m.metal = mix(mix(0.16, 0.65, brokenRing), 0.14, shard);
          m.rough = mix(mix(0.84, 0.38, brokenRing), 0.22, shard);
          m.coat = shard * 0.72;
          m.ao = mix(0.30, 0.92, max(shard, brokenRing * 0.65));
          let tLen = inverseSqrt(max(dot(t, t), 1e-12));
          let bLen = inverseSqrt(max(dot(b, b), 1e-12));
          m.normal = normalize(m.normal + (t * tLen * (cornerA - cornerB) * 0.24 + b * bLen * (brokenRing * 0.22 - crackLine * 0.28)));
        } else if (rear) {
          // The car's own tail signature (packLamps): the pincer (0, the look every hero drew before), two rounded
          // rings with ribbed reflectors inside, or one guide along the lens's middle.
          let eyeRay = normalize(view.eye.xyz - in.world);
          let ray = clamp(vec2f(dot(eyeRay,t)/max(length(t),1e-6),dot(eyeRay,b)/max(length(b),1e-6)) / max(dot(eyeRay,n),.32),vec2f(-.85),vec2f(.85));
          let reflector = lampReturn(uv * vec2f(lensAspect,1.0) * 1.65, ray, lampAA * 1.65);
          let tailStyle = (obj.parts.y >> ${LAMP_TAIL_SHIFT}u) & 3u;
          var p = vec2f(outward,uv.y)*REAR_ASPECT;
          var rearAA = max(footprint.x*REAR_ASPECT.x,footprint.y);
          var panel = 1.0-aaEdge(abs(outward-.555)-.013,footprint.x);
          var d = rearGuideDist(p)-.048;
          var reverseDist = min(rearSegment(p,vec2f(.14,.45),vec2f(.53,.51)),
            rearSegment(p,vec2f(.58,.52),vec2f(.77,.52)));
          var wrap = aaEdge(boxDist(p-vec2f(.97,.51)*REAR_ASPECT,vec2f(.022,.16)),rearAA);
          var reverseBar = 0.0;
          if (tailStyle == ${LAMP_TAIL.rings}u) {
            p = vec2f(outward*lensAspect,uv.y);
            rearAA = max(footprint.x*lensAspect,footprint.y);
            panel = 1.0;
            wrap = 0.0;
            let half = vec2f(max(.25*lensAspect-.06,.05), .30);
            let a = boxDist(p-vec2f(.25*lensAspect,.5),half-vec2f(.16))-.16;
            let c = boxDist(p-vec2f(.75*lensAspect,.5),half-vec2f(.16))-.16;
            d = min(abs(a),abs(c))-.045;
            // Ribbed reflectors fill each ring, inside the guide.
            let inner = aaEdge(min(a,c)+.11,rearAA);
            let rib = smoothstep(.35,.65,abs(fract(uv.y*7.0)-.5)*2.0);
            reverseBar = inner*mix(.45,.85,rib);
            reverseDist = 1e3;
          } else if (tailStyle == ${LAMP_TAIL.bar}u) {
            p = vec2f(outward*lensAspect,uv.y);
            rearAA = max(footprint.x*lensAspect,footprint.y);
            panel = 1.0;
            wrap = 0.0;
            d = lineDist(p,vec2f(.03*lensAspect,.5),vec2f(.97*lensAspect,.5))-.09;
            reverseDist = 1e3;
          }
          let ribbon = aaEdge(d,rearAA);
          let core = aaEdge(d+.023,rearAA);
          reverseBar = max(reverseBar, aaEdge(reverseDist-.024,rearAA)*panel);
          let ruby = max(ribbon*panel,wrap*.40);
          m.albedo = mix(vec3f(.010,.012,.016),vec3f(.26,.008,.014),ruby);
          m.albedo = mix(m.albedo,vec3f(.20,.22,.24),reverseBar);
          m.albedo += vec3f(.115,.004,.006) * reflector * ruby * (1.0 - reverseBar);
          m.metal = .25*reverseBar;
          m.rough = mix(.14,.22,reverseBar);
          let coatRough2 = .04*.04;
          m.coatRough = sqrt(sqrt(coatRough2*coatRough2+variance));
          let scatter = .14*exp(-max(d,0.0)*18.0)*(1.0-reverseBar);
          let guide = mix(vec3f(3.8,.035,.025)*ribbon,vec3f(6.5,.78,.10),core);
          m.emission = ((guide+vec3f(scatter,.01*scatter,.01*scatter))*panel
            + vec3f(.16,.005,.004)*wrap)*gain;
        } else {
          // Deep gloss-black smoked polycarbonate headlight housing matching rear LCI depth.
          let vDir = normalize(view.eye.xyz - in.world);
          let tUnit = t * inverseSqrt(max(dot(t, t), 1e-12));
          let bUnit = b * inverseSqrt(max(dot(b, b), 1e-12));
          let outDir = select(tUnit, -tUnit, sub == SUB_LAMP_FL);
          let vz = max(dot(vDir, n), 0.32);
          let parallax = clamp(vec2f(dot(vDir, outDir), dot(vDir, bUnit)) / vz, vec2f(-0.75), vec2f(0.75));
          let optics = headOptics(uv, outward, lensAspect, parallax, footprint);
          let reflector = lampReturn(vec2f(outward*lensAspect,uv.y)*1.5,parallax,lampAA*1.5);
          var housingCol = vec3f(0.008, 0.010, 0.014) + vec3f(.035,.042,.05)*reflector;
          var housingRough = 0.14;
          var housingMetal = 0.0;
          // Recessed dark bi-LED projector domes.
          housingCol = mix(housingCol, vec3f(0.012, 0.016, 0.028), optics.projDome);
          housingRough = mix(housingRough, 0.08, optics.projDome);
          // Bright vacuum-metallised silver reflector shelves & projector shrouds behind the smoked lens.
          housingCol = mix(housingCol, vec3f(0.62, 0.65, 0.70), optics.shelf);
          housingMetal = mix(housingMetal, 0.94, optics.shelf);
          housingRough = mix(housingRough, 0.16, optics.shelf);
          // Subtle Adaptive LED cobalt-blue accent strips.
          housingCol = mix(housingCol, vec3f(0.05, 0.26, 0.85), optics.blueAccent);
          housingMetal = mix(housingMetal, 0.65, optics.blueAccent);
          // Finely ribbed matte-black louvered upper visor above the amber bar.
          let visorCol = mix(vec3f(0.012, 0.014, 0.018), vec3f(0.036, 0.040, 0.046), optics.visorRib);
          housingCol = mix(housingCol, visorCol, optics.visor);
          housingRough = mix(housingRough, 0.56, optics.visor);
          housingMetal *= (1.0 - optics.visor);
          // Frosted acrylic white DRL light-guide body (visible even when unpowered).
          housingCol = mix(housingCol, vec3f(0.76, 0.80, 0.86), optics.drl * 0.82);
          housingRough = mix(housingRough, 0.24, optics.drl);
          // Clean dark perimeter rubber bezel gasket.
          housingCol = mix(housingCol, vec3f(0.004, 0.005, 0.007), optics.gasket);
          housingRough = mix(housingRough, 0.42, optics.gasket);
          housingMetal *= (1.0 - optics.gasket);
          m.albedo = housingCol;
          m.flopColor = housingCol;
          m.rough = housingRough;
          m.metal = housingMetal;
          m.coat = 1.0 - optics.gasket * 0.65;
          let coatRough2 = 0.032 * 0.032;
          m.coatRough = sqrt(sqrt(coatRough2 * coatRough2 + variance));
          let amber = mix(vec3f(3.8, 1.15, 0.09), vec3f(5.4, 2.05, 0.22), optics.browCore) * optics.brow;
          let drlEmit = (vec3f(9.2, 9.3, 9.5) * optics.drl
            + vec3f(3.8, 3.9, 4.0) * optics.drlCore
            + vec3f(0.45, 0.46, 0.48) * optics.drlGlow * (1.0 - optics.drl)) * knobs.lamps0.y;
          let projector = vec3f(1.65, 1.70, 1.82) * optics.projDome * smoothstep(0.65, 1.0, gain);
          m.emission = (amber + drlEmit) * gain + projector;
        }
      }
      if (dot(m.emission,m.emission)>1e-6) { m.reactive = .90; }
    }
    case CABIN_SHELL: {
      m.normal = n;
    }
    case BADGE_PLATE: {
      if (sub == SUB_BADGE_PLATE_ROUNDEL) {
        let mark = roundel(uv,aa);
        m.albedo = mix(m.albedo,mark.colour,mark.disc);
        m.flopColor = mix(m.flopColor,mark.colour,mark.disc);
        m.metal = mix(m.metal,mark.metal,mark.disc);
        m.rough = mix(m.rough,mark.rough,mark.disc);
        m.coat = mix(m.coat,mix(.82,.25,mark.ring),mark.disc);
        m.coatTint = mix(m.coatTint,vec3f(1.0),mark.disc);
        m.iridescence *= 1.0-mark.disc;
        m.anisotropy *= 1.0-mark.disc;
        m.flopPower *= 1.0-mark.disc;
      } else if (sub == SUB_BADGE_PLATE_PLATE_FRONT || sub == SUB_BADGE_PLATE_PLATE_REAR) {
        // An exempt car's blank white plates (the livery's blankPlates) carry no characters. Both plates' charts run u
        // against the reading direction seen from outside (the front plate, first drawn on the pious, read mirrored).
        let blankPlate = (obj.parts.y & ${LIVERY_BLANK_PLATES}u) != 0u;
        let bare = (obj.parts.y & ${LIVERY_BARE_MOUNTS}u) != 0u;
        let plate = select(plateColour(vec2f(1.0-uv.x,uv.y),abs(du)+abs(dv),vec3f(.76,.78,.75)),vec3f(.80,.81,.80),blankPlate);
        // Two pairs of recessed mounting holes in the exposed bumper trim.
        let hole = length((abs(uv-.5)-vec2f(.32,.29))*vec2f(2.0,1.0));
        let aa = max(.005,length(abs(du)+abs(dv)));
        let trim = vec3f(.031,.034,.039)*mix(.24,1.0,smoothstep(.045-aa,.045+aa,hole));
        m.albedo = select(plate,trim,bare);
        m.flopColor = m.albedo;
        m.metal = 0;
        m.rough = select(.38,.68,bare);
        m.coat = 0;
        m.coatTint = vec3f(1.0);
        m.iridescence = 0;
        m.anisotropy = 0;
      }
    }
    default: {
      // CUT_CORE is generated geometry. Its material never takes an atlas or exterior projection.
      let recessed = smoothstep(2.0, 3.2, length(in.rest - in.supportScuff.xyz));
      let shear = 0.07 * (deformNoise(in.rest * vec3f(4.0, 22.0, 4.0)) - 0.5);
      let brightSteel = clamp(vec3f(0.56, 0.59, 0.63) + vec3f(shear), vec3f(0.46), vec3f(0.70));
      let darkSteel = clamp(vec3f(0.055, 0.060, 0.068) + vec3f(shear * 0.25), vec3f(0.038), vec3f(0.092));
      let steelCol = mix(brightSteel, darkSteel, recessed);
      m = Material(steelCol,vec3f(0),vec3f(0),mix(.48,.84,recessed),mix(.64,.24,recessed),0,mix(1.0,0.45,recessed),.90,0,n,t,.04,1,vec4f(steelCol,1),steelCol,0,
        vec3f(1.0),0,400.0,1.5,0,0,0.0,0.0,0.0,0.0);
    }
  }
  if (masked) {
    let gloss = clamp(surfaceTexel.b*maskInv, 0.0, 1.0);
    let shut = clamp(surfaceTexel.g*maskInv, 0.0, 1.0) * maskCoverage * (1.0 - trimAmt);
    let trimPreset = unpackOem(OEM_MATERIALS[OEM_LAYER_MATERIAL_ID[TRIM_MATTE]]);
    // Satin-gloss Shadowline window surround, pillar trim and breather; satin arch, sill and bumper trim. A mirror
    // coat drew the studio's strips as ragged white glare along the roof rail and window arch.
    let trimAlbedo = mix(trimPreset.baseColor, vec3f(.010,.011,.013), gloss);
    let trimCoat = pow(mix(trimPreset.coatRoughness, .14, gloss), 4.0);
    m.albedo = mix(m.albedo, trimAlbedo, trimAmt);
    m.flopColor = mix(m.flopColor, trimAlbedo, trimAmt);
    m.flopPower *= 1.0 - trimAmt;
    m.rough = mix(m.rough, mix(trimPreset.roughness, .28, gloss), trimAmt);
    m.metal = mix(m.metal, trimPreset.metallic, trimAmt);
    m.coat = mix(m.coat, mix(trimPreset.coatWeight, .35, gloss), trimAmt);
    m.coatRough = mix(m.coatRough, sqrt(sqrt(trimCoat + variance)), trimAmt);
    m.coatTint = mix(m.coatTint, trimPreset.coatTint, trimAmt);
    m.iridescence = mix(m.iridescence, trimPreset.iridescence, trimAmt);
    m.anisotropy = mix(m.anisotropy, trimPreset.anisotropy, trimAmt);
    m.reactive = mix(m.reactive, LAYER_REACTIVE[TRIM_MATTE], trimAmt);
    // The panel gap along the source's own shut line, darkened as the traced seam strip was.
    let darkening = 1.0 - clamp(.62 * knobs.paint1.z,0,.9) * shut;
    m.albedo *= darkening;
    m.flopColor *= darkening;
    m.ao -= .22 * shut;
    m.coat *= 1.0 - .7 * shut;
  }
  if ((obj.sizeMode.w & ${HAS_ALBEDO_ATLAS}u) != 0u && !CAP && layer != CUT_CORE) {
    // Textured modular sub-mesh: the atlas holds its own sRGB albedo + roughness in 2x2 per-triangle-pair
    // blocks whose corner UVs sit on texel centres. Sample mip 0 with zero gradients (textureSampleGrad is
    // valid in non-uniform control flow) so the bilinear blend stays inside one block.
    let subTex = textureSampleGrad(atlas, atlasSampler, in.uv, vec2f(0.0), vec2f(0.0));
    let subAlbedo = pow(max(subTex.rgb, vec3f(0.0)), vec3f(2.2));
    m.albedo = subAlbedo;
    m.flopColor = subAlbedo;
    m.flopPower = 0.0;
    m.rough = clamp(subTex.a, 0.08, 0.96);
    m.metal = select(0.04, 0.84, layer == CHROME_METAL);
    m.coat = select(0.0, 0.25, layer == BODY_PAINT);
    m.dielectric = 0.04;
    m.optics = 0.0;
    m.emission = vec3f(0.0);
    m.iridescence = 0.0;
    m.anisotropy = 0.0;
    m.atlasSample = subTex;
  }
  if (DETAIL_ATLAS && !CAP && layer != CUT_CORE) {
    // Procedural LAMP optics (sub 1..4) and procedural front intakes (TRIM_MATTE sub 9)
    // NEVER sample detailAtlas so blurry AI-GLB textures cannot ghost underneath them.
    var zone = vec2f(0);
    var tile = vec2f(0);
    var scale = vec2f(.5);
    var focal = false;
    if (layer == CABIN_SHELL && sub == SUB_CABIN_SHELL_COCKPIT_DISPLAY) {
      zone = vec2f(.5,0);
      focal = true;
    } else if (layer == BADGE_PLATE && (sub == SUB_BADGE_PLATE_PLATE_FRONT || sub == SUB_BADGE_PLATE_PLATE_REAR) && (obj.parts.y & ${LIVERY_BLANK_PLATES}u) == 0u) {
      zone = vec2f(.5,.5);
      tile = vec2f(f32(sub-SUB_BADGE_PLATE_PLATE_FRONT)*.25,0);
      scale = vec2f(.25,.5);
      focal = true;
    }
    if (focal) {
      let inset = .5/vec2f(textureDimensions(detailAtlas));
      let span = scale - 2.0*inset;
      let detailSample = textureSampleGrad(detailAtlas,atlasSampler,zone+tile+inset+clamp(uv,vec2f(0),vec2f(1))*span,du*span,dv*span);
      if (detailSample.a > .001) { m.albedo = mix(m.albedo,detailSample.rgb,detailSample.a); }
    }
  }
  let exterior = !CAP && (mode & ${HAS_ALBEDO_ATLAS | COARSE_SKIN}u) == 0u && (in.tags.y & 4u) == 0u
    && in.tags.w != ${HERO_PART_ID.ENGINE_BAY}u;
  let panel = panelUV(in.rest,in.restNormal);
  if (exterior && front && (maskFace || layer == GLASS)) {
    let paint = select(0.0,1.0-trimAmt,shadeLayer == BODY_PAINT);
    // A dry pane has no paint normal. Minified lacquer has already faded to zero.
    let wet = obj.surface.w > .001;
    if (m.footprint < .5 && (wet || (paint > 0.0 && m.footprint < .29))) {
      var slope = vec2f(0);
      if (GLASS_STAGE == 0u && paint > 0.0 && m.footprint < .29) {
        slope = lacquerSlope(panel,m.footprint) * paint * m.coat;
      }
      if (wet) {
        let drop = rainSlope(panel,m.footprint,obj.surface.y,obj.surface.w);
        if (layer == GLASS) {
          m.bead = beadRim(drop);
          slope += wetPaneSlope(drop,dot(n,normalize(view.eye.xyz - in.world)));
        } else { slope += drop * paint; }
      }
      m.normal = panelTilt(m.normal,in.restNormal,obj.worldMat,slope);
    }
    // Alternating warp and weft on low exterior trim, excluding liners and seals.
    let trim = select(trimAmt,1.0,shadeLayer == TRIM_MATTE);
    if (trim > .5 && in.rest.y * obj.restSize.w < .22 && m.footprint < .35) {
      let q = vec2f(panel.x + panel.y,panel.y - panel.x) * 2.2;
      let warp = fract((floor(q.x)+floor(q.y))*.5) == 0.0;
      let arc = abs(fract(select(q.x,q.y,warp))-.5);
      let resolved = trim * (1.0 - smoothstep(.10,.35,m.footprint));
      m.albedo *= 1.0 + (.34 - 1.25*arc)*resolved;
      m.flopColor = m.albedo;
      m.tangent = select(t+b,t-b,warp);
      m.anisotropy = .78 * resolved;
      m.rough = mix(m.rough,.36,resolved);
    }
    if (obj.surface.z > .001 && layer != GLASS) {
      let wide = obj.state.w > .5;
      let dirt = roadDirt(select(in.rest,in.rest.zyx,wide),select(obj.restSize.xyz,obj.restSize.zyx,wide),obj.surface.z);
      m.albedo = mix(m.albedo,vec3f(.12,.092,.062),dirt);
      m.flopColor = mix(m.flopColor,vec3f(.12,.092,.062),dirt);
      m.rough = mix(m.rough,.86,dirt);
      m.coat *= 1.0 - dirt;
    }
  }
  if (obj.surface.x > .01 && !CAP && (layer == CHROME_METAL || layer == TRIM_MATTE)) {
    // Older packs fold the centre pipes into the bumper's trim. Keep the fallback on
    // the low, projecting lips and their curved walls, away from the plate and diffuser.
    let wide = obj.state.w > .5;
    let axial = select(in.rest.x / obj.restSize.x,in.rest.z / obj.restSize.z,wide);
    let fromRear = select(axial,1.0-axial,(mode & 8u) != 0u);
    let lateral = abs(select(in.rest.z / obj.restSize.z,in.rest.x / obj.restSize.x,wide) - .5);
    let y = in.rest.y * obj.restSize.w;
    let pipe = in.tags.w == ${HERO_PART_ID.BOLT_EXHAUST}u;
    let chrome = layer == CHROME_METAL && fromRear < .085 && y < .38;
    let lip = in.tags.w == ${HERO_PART_ID.REAR_BUMPER}u && layer == TRIM_MATTE && sub == 0u
      && fromRear < .022 && lateral < .11 && y > .20 && y < .34 && (in.tags.y & 4u) == 0u;
    if (pipe || chrome || lip) {
      let heat = obj.surface.x * select(1.0-5.0*fromRear,1.0,pipe);
      let blend = smoothstep(.10,.48,heat);
      let oxide = fn_temper(heat);
      m.albedo = mix(m.albedo,max(m.albedo,vec3f(.32))*oxide,blend);
      m.flopColor = m.albedo;
      m.metal = mix(m.metal,.88,blend);
      m.rough = mix(m.rough,.24,blend);
    }
  }
  let char = charAt(in.rest);
  m.charAmt = char;
  if (char > 0.001) {
    let macroN = deformNoise(in.rest * 0.08);
    let midN = deformNoise(in.rest * 0.24 + vec3f(4.3, 1.7, 6.2));
    let fineN = deformNoise(in.rest * 0.65 + vec3f(11.1, 7.4, 3.9));
    let tone = macroN * 0.50 + midN * 0.35 + fineN * 0.15;
    if (exterior && maskFace && m.footprint < .45) {
      let seed = finishHash(floor(panel * 1.8));
      let bubble = fract(panel * 1.8) - .5 - .24 * (seed.xy-.5);
      let radius = .08 + .27 * seed.z;
      let shell = 1.0 - smoothstep(.0,.085,abs(length(bubble) - radius));
      let blister = shell * char * (1.0 - smoothstep(.18,.45,m.footprint));
      m.normal = panelTilt(m.normal,in.restNormal,obj.worldMat,bubble * blister * .72);
      m.albedo *= 1.0 - .38 * blister;
    }
    let bluePatch = smoothstep(0.48, 0.78, midN);
    let ashPatch = smoothstep(0.58, 0.82, macroN * 0.65 + midN * 0.35) * smoothstep(0.15, 0.65, max(m.normal.y, 0.0));
    let darkPart = layer == TRIM_MATTE || layer == CABIN_SHELL || in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u;
    var charCol = mix(vec3f(0.064, 0.066, 0.072), vec3f(0.132, 0.136, 0.144), tone);
    charCol = mix(charCol, vec3f(0.082, 0.090, 0.106), bluePatch * 0.14);
    charCol = mix(charCol, vec3f(0.158, 0.154, 0.150), ashPatch * 0.54);
    var charMetal = mix(mix(0.20, 0.34, fineN), 0.05, ashPatch);
    var charRough = mix(mix(0.66, 0.84, 1.0 - midN), 0.90, ashPatch);
    if (darkPart) {
      // Dark trim, cabin liner, wheel arches, and recessed engine bay char to deep blackened soot
      // (never brightened to pale grey/beige under firelight).
      let isBay = in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u;
      charCol = select(
        mix(vec3f(0.020, 0.021, 0.024), vec3f(0.048, 0.047, 0.046), tone),
        mix(vec3f(0.014, 0.015, 0.017), vec3f(0.036, 0.035, 0.034), tone),
        isBay,
      );
      charMetal = select(mix(0.06, 0.14, fineN), mix(0.04, 0.09, fineN), isBay);
      charRough = select(mix(0.84, 0.94, 1.0 - midN), mix(0.90, 0.96, 1.0 - midN), isBay);
    }
    m.albedo = mix(m.albedo, charCol, char);
    m.flopColor = mix(m.flopColor, charCol, char);
    m.flopPower *= 1.0 - char;
    m.rough = clamp(mix(m.rough, charRough, char), 0.04, 1.0);
    m.metal = mix(m.metal, charMetal, char);
    m.coat *= 1.0 - char;
    m.coatTint = mix(m.coatTint, vec3f(1.0), char);
    m.iridescence *= 1.0 - char;
    m.anisotropy *= 1.0 - char;
    m.emission *= 1.0 - char;
    m.dispersion *= 1.0 - char;
  }
  m.ao = mix(1,m.ao,knobs.paint1.w);
  if (obj.state.x < .5 || obj.state.x > 1.5 || char > 0.0) { m.reactive = .90; }
  return m;
}

fn schlick(f0: vec3f, c: f32) -> vec3f {
  let x = 1.0-clamp(c,0,1);
  let x2 = x*x;
  return f0+(1.0-f0)*(x2*x2*x);
}
fn specularOcclusion(nv: f32, aoEff: f32, rough: f32) -> f32 {
  return clamp(pow(nv + aoEff, exp2(-16.0*rough - 1.0)) - 1.0 + aoEff, 0.0, 1.0);
}
fn specular(rough: f32, nv: f32, nl: f32, nh: f32) -> f32 {
  let a = rough*rough;
  let a2 = a*a;
  let nh2 = nh*nh;
  let d = (1.0-nh2)+a2*nh2;
  let gV = nl*sqrt(nv*nv*(1.0-a2)+a2);
  let gL = nv*sqrt(nl*nl*(1.0-a2)+a2);
  return a2/(PI*d*d)*0.5/max(gV+gL,1e-5);
}
struct LightTerms { hdr: vec3f, diffuse: vec3f, coat: vec3f, env: vec3f, trans: vec3f, opacity: f32 }
fn shade(in: SurfaceVertex, mIn: Material, front: bool) -> LightTerms {
  var m = mIn;
  // Inner backfaces of ejected breakaway panels and heavily charred surfaces shade as dark matte
  // stamped charred/primed steel with zero clearcoat and zero sky-blue mirror reflection.
  let openedBack = !front && in.tags.x != 1u && in.tags.x != 5u && in.tags.x != CUT_CORE
    && (crashOpened(in) || shellOpened());
  let matteBack = !front && ((obj.sizeMode.w & 4u) != 0u || m.charAmt > 0.5 || openedBack);
  if (matteBack) {
    let grain = deformNoise(in.rest * 0.45);
    let backCol = mix(vec3f(0.035, 0.037, 0.040), vec3f(0.050, 0.052, 0.056), grain);
    m.albedo = backCol;
    m.flopColor = backCol;
    m.flopPower = 0.0;
    m.rough = 0.85;
    m.metal = 0.14;
    m.coat = 0.0;
    m.iridescence = 0.0;
    m.anisotropy = 0.0;
    m.coatTint = vec3f(1.0);
    // A gap into the crushed nose: the panel's primed grey steel edge, in its own soft shadow but still catching the
    // grazing light, never a flat black slot.
    if (openedBack) {
      let primer = mix(vec3f(0.085, 0.088, 0.094), vec3f(0.11, 0.113, 0.12), grain);
      m.albedo = primer;
      m.flopColor = primer;
      m.metal = 0.35;
      m.rough = 0.6;
      m.ao *= 0.7;
    }
  }
  let n = m.normal;
  let v = normalize(view.eye.xyz-in.world);
  let l = view.sun.xyz;
  let h0 = v+l;
  let h = h0*inverseSqrt(max(dot(h0,h0),1e-12));
  let nl = max(dot(n,l),0.0);
  let nv = max(dot(n,v),.001);
  let nh = clamp(dot(n,h),0,1);
  let vh = max(dot(v,h),0.0);

  // Orthonormal material tangent frame (+X tangent, +Z normal) for EPFL RGL dual-lobe GGX evaluator.
  let tRaw = m.tangent - n * dot(n, m.tangent);
  let tLen2 = dot(tRaw, tRaw);
  let fallbackRef = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.92);
  let T = select(normalize(cross(fallbackRef, n)), tRaw * inverseSqrt(tLen2), tLen2 > 1e-8);
  let B = cross(n, T);
  let vTan = vec3f(dot(v, T), dot(v, B), nv);
  let lTan = vec3f(dot(l, T), dot(l, B), dot(l, n));

  let coatR = max(m.coatRough, 0.03);
  let oemP = OemMaterialPreset(
    m.albedo, m.metal, max(m.rough, 0.03), m.coat, coatR,
    m.flopColor, m.flopPower, m.coatTint, m.iridescence,
    m.iridescenceThicknessNm, m.iridescenceIor, m.anisotropy, m.gratingPeriodNm,
  );
  let flop = select(0.0, pow(clamp(1.0 - nv, 0.0, 1.0), m.flopPower), m.flopPower > 0.0);
  let baseCol = mix(m.albedo, m.flopColor, flop);
  let f0 = mix(vec3f(m.dielectric), baseCol, m.metal);
  let reflectGain = knobs.paint1.y;
  let studio = 1.0 - min(tubeLights.header.w,1.0)*.90;
  let anchorP = in.world-view.tubeAnchor.xyz;
  var visibility = 1.0;
  if (SCENE_LIGHTING && nl > 0.0 && studio > .11 && view.sun.w > 0.0) {
    let shadow = sunlit(anchorP,n,0u);
    visibility = select(shadow,1.0,shadow < 0.0);
  }
  // The scene supplies the overlay sun in diffuse-light units. GGX and
  // Lambert here use incident irradiance, so undo the diffuse 1/pi.
  let solar = view.sunColour.rgb * view.sun.w * knobs.lighting0.y * PI;
  let sunIrrad = solar * studio * visibility;
  let reflectionDir = reflect(-v,n);
  let rough2 = m.rough*m.rough;
  var fill = view.ambient.xyz;
  var reflectedSky = fill;
  var reflectedCoat = fill;
  var specAO = 1.0;
  var coatAO = 1.0;
  if (SCENE_LIGHTING && studio > .11) {
    // Asphalt is a dark Lambertian reflector under the same incident light.
    let groundAlbedo = .058;
    let blend = view.eye.w;
    // The backdrop's exposure is set for direct viewing. Match its IBL
    // intensity to the scene's directional light before applying the BRDF.
    let skyExposure = view.skySunExposure.w * .45;
    let up = vec3f(0,1,0);
    let hemi = n.y*.5+.5;
    var skyUp = fill;
    var skyDiffuse = fill*hemi;
    if (blend > 0.0) {
      skyUp = mix(fill,evalSkyIrradianceSH(up)*(skyExposure/PI),blend);
      skyDiffuse = mix(skyDiffuse,evalSkyIrradianceSH(n)*(skyExposure/PI),blend);
    }
    let height = in.rest.y * obj.restSize.w;
    let hasProbe = view.envProbe.x > 0.01;
    let chassisVisibility = select(
      mix(select(.40, .62, hasProbe), 1.0, smoothstep(select(.12, .04, hasProbe), select(.68, .32, hasProbe), height)),
      0.92,
      in.tags.x == CUT_CORE,
    );
    let aoEff = clamp(in.bakedAO*m.ao*chassisVisibility,0.0,1.0);
    let rawSpecAO = specularOcclusion(nv,aoEff,m.rough);
    let rawCoatAO = specularOcclusion(nv,aoEff,coatR);
    specAO = select(rawSpecAO, mix(.50, 1.0, rawSpecAO), hasProbe);
    coatAO = select(rawCoatAO, mix(.68, 1.0, rawCoatAO), hasProbe);
    let ground = groundAlbedo*(skyUp + solar*max(l.y,0.0)/PI);
    let building = .18*(skyUp*.50 + solar*(.35+.20*length(l.xz))/PI);
    fill = skyDiffuse + ground*(1.0-hemi) + building*(1.0-abs(n.y))*.40;
    reflectedSky = select(ground, max(ground, skyUp * 0.42 + building * 0.35), in.tags.x == CUT_CORE);
    reflectedCoat = ground;
    if (hasProbe) {
      let probeWeight = clamp(view.envProbe.x, 0.0, 1.0);
      let maxMip = view.envProbe.y;
      let probeExpo = view.envProbe.z;
      let baseMip = clamp(m.rough * maxMip, 0.0, maxMip);
      let coatMip = clamp(coatR * maxMip, 0.0, maxMip);
      let probeBase = textureSampleLevel(envProbeTex, envProbeSampler, reflectionDir, baseMip).rgb * probeExpo;
      let probeCoat = textureSampleLevel(envProbeTex, envProbeSampler, reflectionDir, coatMip).rgb * probeExpo;
      let probeDiff = textureSampleLevel(envProbeTex, envProbeSampler, n, maxMip).rgb * probeExpo;
      reflectedSky = mix(reflectedSky, probeBase, probeWeight);
      reflectedCoat = mix(reflectedCoat, probeCoat, probeWeight);
      fill = mix(fill, probeDiff * 0.65 + fill * 0.35, probeWeight * 0.45);
    } else if (reflectionDir.y >= 0.0) {
      var radiance = view.ambient.xyz;
      if (blend > 0.0) {
        radiance = mix(radiance,sampleSkyView(reflectionDir,view.skySunExposure.xyz)*skyExposure,blend);
      }
      // Near the street horizon, nearby façades replace the distant sky.
      let horizonBounce = mix(ground,building,smoothstep(0.0,.12,reflectionDir.y));
      let skyVisibility = smoothstep(.18,.85,reflectionDir.y) * chassisVisibility;
      let hemispherical = mix(horizonBounce,skyUp,chassisVisibility);
      reflectedSky = mix(horizonBounce,mix(radiance,hemispherical,clamp(m.rough*1.35,0.0,1.0)),skyVisibility);
      reflectedCoat = mix(horizonBounce,mix(radiance,hemispherical,clamp(coatR*1.35,0.0,1.0)),skyVisibility);
    }
  }
  var amb = fill * knobs.lighting0.z * studio;${STYLE_C ? `
  if (SCENE_LIGHTING) {
    // Style C night fill (#1117 round 4, style.ts HERO_NIGHT_LIFT): a share of the march's cobalt night lift and the street glow.
    let nightA = dot(max(baseCol, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
    let nightK = clamp(1.0 - g.day / 0.35, 0.0, 1.0);
    let nightSide = 1.0 - clamp(n.y, 0.0, 1.0);
    let nightAmb = vec3f(${NIGHT_LIFT.map((v) => (v * HERO_NIGHT_LIFT).toFixed(4)).join(', ')}) + vec3f(${NIGHT_GLOW.map((v) => (v * HERO_NIGHT_GLOW).toFixed(4)).join(', ')}) * (nightSide * (1.0 - smoothstep(${NIGHT_GLOW_PALE.map((v) => v.toFixed(2)).join(', ')}, nightA)));
    // Round 5: HERO_NIGHT_NO_GI lifts warm/neutral flank fill where the frame draws no voxel GI (view.night.x 0, Medium and below),
    // while keeping blue gain subdued (especially on upward hood/roof faces) so blue paint stays natural cobalt instead of electric blue.
    let nightNoGi = select(${HERO_NIGHT_NO_GI.toFixed(2)}, 1.0, view.night.x > 0.5);
    let nightGain = vec3f(nightNoGi, nightNoGi, mix(1.0, nightNoGi, 0.25 + 0.20 * nightSide));
    amb += nightAmb * nightGain * (nightK * nightK * studio * select(${HERO_NIGHT_NO_PROBE.toFixed(2)}, 1.0, view.envProbe.x > 0.01) / (1.0 + ${NIGHT_LIFT_FALLOFF.toFixed(1)} * nightA * nightA));
  }` : ''}
  if ((obj.sizeMode.w & ${HAS_ALBEDO_ATLAS}u) != 0u && in.tags.x != CUT_CORE) {
    // Indoor fill for textured cockpit / bay assemblies: neutral, a little dimmer than the open sky.
    amb = mix(vec3f(dot(amb, vec3f(0.2126, 0.7152, 0.0722))), amb, 0.35) * 0.9;
  }
  let environmentGain = knobs.lamps0.w;
  var sky = reflectedSky*specAO*studio*environmentGain;
  var skyCoat = reflectedCoat*coatAO*studio*environmentGain;
  if (matteBack) {
    let skyLum = dot(sky, vec3f(0.2126, 0.7152, 0.0722));
    sky = vec3f(skyLum) * 0.18;
    skyCoat = vec3f(0.0);
  } else if (m.charAmt > 0.5) {
    let skyLum = dot(sky, vec3f(0.2126, 0.7152, 0.0722));
    sky = mix(sky, vec3f(skyLum), 0.72 * smoothstep(0.5, 0.9, m.charAmt));
  }
  if ((obj.sizeMode.w & ${HAS_ALBEDO_ATLAS}u) != 0u && in.tags.x != CUT_CORE) {
    // Textured modular sub-meshes sit inside the body: the engine bay deep in a shadowed cavity (keep its
    // painted contrast, mute the sky to a grey sheen), the cockpit under the roof (no outdoor blue sky in the
    // leather, a soft neutral sheen on brushed trim).
    let subLum = dot(sky, vec3f(0.2126, 0.7152, 0.0722));
    let inBay = in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u;
    let subMetal = select(select(0.30, 0.22, inBay), select(0.70, 0.55, inBay), m.metal > 0.5);
    sky = mix(sky, vec3f(subLum), 0.85) * subMetal;
    skyCoat *= 0.15;
  } else if ((in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u || (in.tags.y & 4u) != 0u) && in.tags.x != CUT_CORE) {
    // Engine bay components and rubberized inner wheel-arch aprons sit deep inside shadowed cavities,
    // occluded from open blue sky IBL so cleaved fenders never show bright sky-blue reflections.
    let bayLum = dot(sky, vec3f(0.2126, 0.7152, 0.0722));
    // Chrome/metal bay parts (caps, brace, pipes) keep a soft bright highlight instead of turning to soot.
    let bayMetal = select(select(0.18, 0.42, in.tags.w == ${HERO_PART_ID.ENGINE_BAY}u && in.tags.z != 0u), 0.62, m.metal > 0.5);
    sky = mix(sky, vec3f(bayLum), 0.78) * bayMetal;
    skyCoat *= 0.12;
  }
  if (tubeLights.header.w > 1.2) {
    sky = evalZebraDome(reflectionDir,rough2)*environmentGain;
    skyCoat = evalZebraDome(reflectionDir,coatR*coatR)*environmentGain;
  } else if (tubeLights.header.y > 0.15) {
    let sbGain = view.envProbe.w * environmentGain * knobs.lighting0.w;
    let sbBase = evalStudioSoftboxes(anchorP, reflectionDir, m.rough) * sbGain;
    let sbCoat = evalStudioSoftboxes(anchorP, reflectionDir, coatR) * sbGain;
    sky += sbBase * mix(0.65, 1.0, specAO);
    skyCoat += sbCoat * mix(0.75, 1.0, coatAO);
  }
  let exposure = view.ambient.w * knobs.lighting0.x;

  // Dual-lobe RGL environment IBL Fresnel, iridescence, and Beer clearcoat transmittance.
  var baseF = oemF(nv, f0);
  if (oemP.iridescence > 0.0) {
    var opdIbl = 2.0 * oemP.iridescenceThicknessNm * sqrt(oemP.iridescenceIor * oemP.iridescenceIor - 1.0 + nv * nv);
    if (oemP.gratingPeriodNm > 0.0) {
      opdIbl = 2.0 * oemP.gratingPeriodNm * nv * sqrt(max(0.0, 1.0 - nv * nv));
    }
    baseF = mix(baseF, oemF(nv, oemInterference(opdIbl, oemP.iridescenceIor, f0)), oemP.iridescence);
  }
  let dielectricCoat = vec3f(0.04);
  let coatV = oemF(nv, dielectricCoat).r * m.coat;
  var coatTransSpec = vec3f(1.0);
  var coatTransDiff = vec3f(1.0);
  if (m.coat > 0.0) {
    let exitT = 1.0 - coatV;
    let entryTDiff = 1.0 - m.coat * oemF(0.7, dielectricCoat).r;
    coatTransSpec = vec3f(exitT * exitT);
    coatTransDiff = vec3f(exitT * entryTDiff);
    if (any(oemP.coatTint != vec3f(1.0))) {
      let pathSpec = 3.0 * inverseSqrt(1.25 + nv * nv);
      let pathDiff = 1.5 * inverseSqrt(1.25 + nv * nv) + 1.5 * inverseSqrt(1.25 + 0.49);
      let safeTint = max(oemP.coatTint, vec3f(0.001));
      coatTransSpec *= pow(safeTint, vec3f(pathSpec * m.coat));
      coatTransDiff *= pow(safeTint, vec3f(pathDiff * m.coat));
    }
  }

  // Direct sunlight via exact EPFL RGL dual-lobe GGX oemReflect(), cleanly split for shader probe inspection.
  var directDiff = vec3f(0.0);
  var directBaseSpec = vec3f(0.0);
  var directCoat = vec3f(0.0);
  if (lTan.z > 0.0 && any(sunIrrad > vec3f(0.0))) {
    let oemTotal = oemReflect(oemP, vTan, lTan);
    let hTan = normalize(vTan + lTan);
    let vhTan = clamp(dot(vTan, hTan), 0.0, 1.0);
    if (oemP.coatWeight > 0.0) {
      directCoat = oemP.coatWeight * oemF(vhTan, dielectricCoat) * oemGgx(vTan, lTan, hTan, vec2f(coatR * coatR));
    }
    let directBase = max(oemTotal - directCoat, vec3f(0.0));
    let sunCol = mix(oemP.baseColor, oemP.flopColor, pow(1.0 - vhTan, oemP.flopPower));
    let sunF0 = mix(dielectricCoat, sunCol, oemP.metallic);
    var sunF = oemF(vhTan, sunF0);
    if (oemP.iridescence > 0.0) {
      var opdD = 2.0 * oemP.iridescenceThicknessNm * sqrt(oemP.iridescenceIor * oemP.iridescenceIor - 1.0 + vhTan * vhTan);
      if (oemP.gratingPeriodNm > 0.0) { opdD = 2.0 * oemP.gratingPeriodNm * vhTan * length(hTan.xy); }
      sunF = mix(sunF, oemF(vhTan, oemInterference(opdD, oemP.iridescenceIor, sunF0)), oemP.iridescence);
    }
    var tDir = vec3f(1.0);
    if (oemP.coatWeight > 0.0) {
      tDir = vec3f((1.0 - oemP.coatWeight * oemF(vTan.z, dielectricCoat).r) * (1.0 - oemP.coatWeight * oemF(lTan.z, dielectricCoat).r));
      if (any(oemP.coatTint != vec3f(1.0))) {
        let pathD = 1.5 * inverseSqrt(1.25 + vTan.z * vTan.z) + 1.5 * inverseSqrt(1.25 + lTan.z * lTan.z);
        tDir *= pow(max(oemP.coatTint, vec3f(0.001)), vec3f(pathD * oemP.coatWeight));
      }
    }
    let rawDiff = tDir * (1.0 - sunF) * (1.0 - oemP.metallic) * sunCol * (lTan.z / PI);
    directDiff = min(rawDiff, directBase) * sunIrrad;
    directBaseSpec = (directBase - min(rawDiff, directBase)) * sunIrrad;
    if (GLASS_STAGE == 0u) {
      let glint = flakeSun(panelUV(in.rest,in.restNormal),m.footprint,nh,m.flake * m.coat);
      directBaseSpec += glint * tDir * mix(baseCol,vec3f(1.0),.48) * nl * sunIrrad;
    }
    directCoat *= sunIrrad;
  }

  var diffuse = (directDiff + baseCol * (1.0 - m.metal) * amb * m.ao * (1.0 - baseF) * coatTransDiff) * exposure;
  var env = (directBaseSpec + sky * baseF * coatTransSpec) * reflectGain * exposure;
  env += evalTubeLights(anchorP, n, -v, baseCol, m.rough, m.metal, 0.0, 0.0)
    * coatTransDiff * knobs.lighting0.w * select(1.0, .32, SCENE_LIGHTING) * exposure;
  var coat = vec3f(0.0);
  // Coated paints (m.coat > 0) and glossy dielectric lacquers (Solid gloss) catch crisp studio tube ribbons,
  // with gentle highlight taming on bright white paint so studio contours never clip.
  let albedoLum = dot(baseCol, vec3f(0.2126, 0.7152, 0.0722));
  let glossLacquerRibbon = oemF(nv, dielectricCoat).r * (1.0 - m.coat) * (1.0 - m.metal)
    * (1.0 - smoothstep(0.14, 0.26, m.rough)) * mix(0.85, 0.42, smoothstep(0.35, 0.85, albedoLum));
  if (m.coat > 0.0 || glossLacquerRibbon > 0.001) {
    let studioCoat = evalTubeGlass(anchorP, n, -v, coatV + glossLacquerRibbon) * knobs.lighting0.w;
    coat = (directCoat + skyCoat * (coatV + glossLacquerRibbon * 0.45) + studioCoat) * reflectGain * exposure;
  }
  if (SCENE_LIGHTING && localLights.info.x > 0u) {
    // Glossy solid paints (m.coat == 0, low rough) also catch clearcoat streetlamp ribbons at night,
    // and clearcoated surfaces keep full grazing specular instead of dimming through coatTransDiff.
    let localCoat = max(m.coat, select(0.0, 0.65, m.metal < 0.5 && m.rough < 0.25));
    let coatKeep = mix(coatTransDiff, vec3f(1.0), clamp(localCoat + glossLacquerRibbon, 0.0, 1.0));
    diffuse += evalLocalLights(in.world + view.localLampFrame.xyz, n, -v, baseCol, m.rough, localCoat, 0.0) * coatKeep * knobs.lighting1.x * exposure;
  }
  var trans = vec3f(0);
  var opacity = 1.0;
  if (m.optics > 0.5) {
    let lens = schlick(vec3f(m.dielectric),nv).r;
    if (m.optics == 1.0) {
      let reflected = clamp(lens*knobs.glass0.z,0,1);
      opacity = clamp(select(reflected,knobs.glass0.y,knobs.glass0.y>=0),0,1);
      // The pane's per-channel transmittance (the solar tint): the blend multiplies what is behind by it (#1155).
      trans = (1.0-opacity) * m.dispersion * knobs.glass0.w;
      // Front glass reflects crisp city cubemap or broad studio softboxes; inside face reflects cabin.
      let glassSky = select(vec3f(dot(amb,vec3f(.2126,.7152,.0722)))*.08,skyCoat,front);
      let sunGlint = sunIrrad*nl*specular(m.rough,nv,nl,nh)*schlick(f0,vh)*knobs.glass0.z;
      env = (sunGlint + amb*m.bead + glassSky*reflected + evalTubeGlass(anchorP,n,-v,reflected)*knobs.lighting0.w)*exposure;
      diffuse = m.albedo*amb*(1.0-max(max(m.dispersion.r,m.dispersion.g),m.dispersion.b))*exposure;
    } else {
      env = env*(1.0-lens) + (skyCoat+evalTubeGlass(anchorP,n,-v,1.0)*knobs.lighting0.w)*lens*knobs.lamps0.z*exposure;
    }
  }
  // A see-through pane's trans is a transmittance, not light: it never adds into what the pane emits.
  let emitted = diffuse+coat+env+m.emission*exposure+select(trans,vec3f(0),m.optics == 1.0);
  return LightTerms(emitted,diffuse,coat,env,trans,opacity);
}
fn display(in: SurfaceVertex,m: Material,front: bool) -> vec4f {
  // Stage 1 clears whatever is not a see-through pane (dst * 0), so stage 2's add lays it down opaque.
  if (GLASS_STAGE == 1u && DEBUG != 0u) { return vec4f(0); }
  switch DEBUG {
    case 1u: {
      let col = array<vec3f,8>(vec3f(.85,.21,.24),vec3f(.08,.65,.76),vec3f(.23,.37,.71),vec3f(.54,.57,.65),
        vec3f(1,.67,.13),vec3f(.38,.24,.16),vec3f(.84,.18,.50),vec3f(.34,.32,.30));
      return vec4f(col[in.tags.x],1);
    }
    case 2u: { return vec4f(m.albedo,1); }
    case 3u: { return m.atlasSample; }
    case 4u: { return vec4f(m.normal*.5+.5,1); }
    case 5u: { return vec4f(in.supportScuff.w,clamp(length(in.world-(obj.worldMat*vec4f(in.rest,1)).xyz),0,1),0,1); }
    default: {
      let terms = shade(in,m,front);
      if (m.optics == 1.0) {
        // Alpha keeps coverage over what is behind (coverage + dst.a * (1 - coverage)) through the same two blends.
        let coverage = max(.06,terms.opacity);
        if (GLASS_STAGE == 1u) { return vec4f(terms.trans,1.0-coverage); }
        return vec4f(terms.hdr,coverage);
      }
      if (GLASS_STAGE == 1u) { return vec4f(0); }
      return vec4f(terms.hdr,1);
    }
  }
}
// #1141, #1146: distance-driven torn-metal lip, normal curl, and charred scorch collar on non-planar carved rims.
fn applyCarvedRim(in: SurfaceVertex, mIn: Material, status: u32) -> Material {
  var m = mIn;
  if (in.tags.x == CUT_CORE || in.tags.x == GLASS) { return m; }
  let occDim = vec3i(obj.sizeMode.xyz);
  var q = in.supportScuff.xyz * obj.occScale.xyz - obj.occOrigin.xyz;
  var cell = vec3i(floor(q));
  if (sampleOcc(cell, occDim) == 0u) {
    q = q - in.restNormal * 0.25;
    cell = vec3i(floor(q));
  }
  let rim = carvedRimDist(q, cell, status, occDim);
  let dRaw = rim.w;
  if (dRaw >= 0.995) { return m; }
  let nCoarse = deformNoise(in.rest * 0.72);
  let nFine = deformNoise(in.rest * 2.15 + vec3f(7.3, 3.1, 11.7));
  let ripNoise = ((nCoarse - 0.5) * 0.16 + (nFine - 0.5) * 0.08) * smoothstep(0.96, 0.15, dRaw);
  let d = max(dRaw + ripNoise, 0.0);
  // Zone 1 (0..1.8 cm): bright raw sheared/torn sheet-steel lip with bent-metal normal curl toward the carved hole.
  let lipW = 1.0 - smoothstep(0.05, 0.20, d);
  // Zone 2 (1.5..6.8 cm): blistered oxidized charcoal-steel & scorched primer.
  let charW = (1.0 - smoothstep(0.24, 0.74, d)) * (0.84 + 0.16 * nCoarse);
  // Zone 3 (5.0..9.8 cm): feathered heat-scorch halo fading smoothly to 0 before the outer coarse cell boundary.
  let haloW = (1.0 - smoothstep(0.45, 0.98, d)) * (0.55 + 0.45 * nCoarse);
  let coatKill = clamp(max(max(lipW, charW), haloW * 0.75), 0.0, 1.0);
  let sootCol = mix(vec3f(0.032, 0.034, 0.038), vec3f(0.115, 0.120, 0.130), nCoarse * 0.65 + nFine * 0.35);
  let lipCol = mix(vec3f(0.30, 0.32, 0.35), vec3f(0.50, 0.53, 0.57), nFine);
  var col = mix(m.albedo, sootCol, clamp(charW + haloW * 0.32, 0.0, 1.0));
  col = peeledEdge(col,lipCol,d,lipW);
  m.albedo = col;
  m.flopColor = col;
  m.flopPower *= (1.0 - coatKill);
  let charredRough = mix(m.rough, mix(0.76, 0.90, 1.0 - nCoarse), clamp(charW + haloW * 0.40, 0.0, 1.0));
  m.rough = mix(charredRough, mix(0.36, 0.50, nCoarse), lipW);
  let charredMetal = mix(m.metal, mix(0.18, 0.44, nFine), charW);
  m.metal = mix(charredMetal, 0.82, lipW);
  m.coat *= (1.0 - coatKill);
  m.iridescence *= (1.0 - coatKill);
  m.charAmt = max(m.charAmt, charW * 0.90);
  m.ao *= (1.0 - 0.36 * charW - 0.10 * haloW);
  if (lipW > 0.01) {
    let holeWorldRaw = (obj.worldMat * vec4f(rim.xyz, 0.0)).xyz;
    let holeTan = holeWorldRaw - m.normal * dot(holeWorldRaw, m.normal);
    let hLen = length(holeTan);
    if (hLen > 1e-4) {
      let curlDir = holeTan / hLen;
      let curled = m.normal + curlDir * (lipW * 0.68 * (0.75 + 0.5 * nFine));
      m.normal = normalize(curled);
    }
  }
  return m;
}
struct WithVelocity { @location(0) colour: vec4f, @location(1) velocity: vec2f }
// #1141: Early-Z-preserving entry points for intact and crumpled-only mesh cars (zero discard, zero occupancy fetch).
@fragment fn colourSolid(in: SurfaceVertex, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let m = material(in, front);
  return display(in, m, front);
}
@fragment fn colourVelSolid(in: SurfaceVertex, @builtin(front_facing) front: bool) -> WithVelocity {
  let m = material(in, front);
  return WithVelocity(display(in, m, front), motion(in));
}
@fragment fn auxSolid(in: SurfaceVertex, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let m = material(in, front);
  let optic = in.tags.x==1u || m.metal>=.6 || in.tags.x==CUT_CORE || dot(m.emission,m.emission)>1e-6;
  return vec4f(select(clamp(m.albedo,vec3f(.25),vec3f(1)),vec3f(1),optic),m.reactive);
}
// Carved/cleaved/reflected entry points with analytic cut planes, coarse 10 cm occupancy culling, and camera-near dither fade.
@fragment fn colour(in: SurfaceVertex,@builtin(front_facing) front: bool) -> @location(0) vec4f {
  let status = occStatus(in,front);
  var m = material(in,front);
  if (status == 0u || cameraNearDitherDiscard(in.position.xy, length(in.world - view.eye.xyz), ${VEHICLE_NEAR_FADE_END.toFixed(1)}, ${VEHICLE_NEAR_FADE_START.toFixed(1)})) { discard; }
  if ((status & 2u) != 0u) { m = applyCarvedRim(in, m, status); }
  return display(in,m,front);
}
@fragment fn colourVel(in: SurfaceVertex,@builtin(front_facing) front: bool) -> WithVelocity {
  let status = occStatus(in,front);
  var m = material(in,front);
  if (status == 0u || cameraNearDitherDiscard(in.position.xy, length(in.world - view.eye.xyz), ${VEHICLE_NEAR_FADE_END.toFixed(1)}, ${VEHICLE_NEAR_FADE_START.toFixed(1)})) { discard; }
  if ((status & 2u) != 0u) { m = applyCarvedRim(in, m, status); }
  return WithVelocity(display(in,m,front),motion(in));
}
@fragment fn aux(in: SurfaceVertex,@builtin(front_facing) front: bool) -> @location(0) vec4f {
  let status = occStatus(in,front);
  var m = material(in,front);
  if (status == 0u || cameraNearDitherDiscard(in.position.xy, length(in.world - view.eye.xyz), ${VEHICLE_NEAR_FADE_END.toFixed(1)}, ${VEHICLE_NEAR_FADE_START.toFixed(1)})) { discard; }
  if ((status & 2u) != 0u) { m = applyCarvedRim(in, m, status); }
  let optic = in.tags.x==1u || m.metal>=.6 || in.tags.x==CUT_CORE || dot(m.emission,m.emission)>1e-6;
  return vec4f(select(clamp(m.albedo,vec3f(.25),vec3f(1)),vec3f(1),optic),m.reactive);
}
@fragment fn probe(in: SurfaceVertex,@builtin(front_facing) front: bool) {
  let status = occStatus(in,front);
  var m = material(in,front);
  let slot = findProbeSlot(in.position.xy);
  if (slot < 0 || status == 0u) { return; }
  if ((status & 2u) != 0u) { m = applyCarvedRim(in, m, status); }
  let depth = textureLoad(finalDepth,vec2i(in.position.xy),0);
  if (abs(depth-in.position.z)>max(0.00000018,depth*1e-5)) { return; }
  let terms = shade(in,m,front);
  let source = select(5.0,6.0,in.tags.x==1u);
  probeOut[slot] = ProbeSample(vec4f(m.albedo,m.rough),vec4f(terms.diffuse,source),
    vec4f(terms.coat,m.coat),vec4f(terms.env,1),vec4f(terms.trans,terms.opacity),vec4f(terms.hdr,0),
    vec4f(1,0,f32(in.tags.x),f32(in.tags.z)),vec4f(motion(in),in.position.z,0));
}
`



export const HERO_SHADOW_WGSL = /* wgsl */ `
${DYN_SHADOW_STRUCTS_WGSL}
${CRASH_SHADING_WGSL}
${HERO_SUBROLE_WGSL}
${Object.entries(HERO_LAYER_ID).map(([k, v]) => `const ${k} = ${v}u;`).join('\n')}
const CUT_CORE = ${HERO_CUT_CORE}u;

struct HeroShadowCascade {
  offset: vec3f,
  index: u32,
}

struct HeroShadowObj {
  worldMat: mat4x4f,
  planes: array<vec4f, 4>,
  // x: planeCount, y: mode (bit 0 = hasLiveOcc), z: partMask, w: frontZ (0/1)
  planeMode: vec4u,
  // xyz: deformOrigin, w: deformScale
  crash: vec4f,
  // x: texel, y: hasCrashGrid (0/1), zw: pad
  crashInfo: vec4f,
  rig: array<vec4f, 24>,
  liveDirtyLo: vec4f,
  liveDirtyHi: vec4f,
  occOrigin: vec4f,
  occScale: vec4f,
  doorFL: vec4f,
}

@group(0) @binding(0) var<uniform> dynShadow: DynShadowUniforms;
@group(0) @binding(1) var<uniform> cascadeSel: HeroShadowCascade;

@group(1) @binding(0) var<uniform> obj: HeroShadowObj;
@group(1) @binding(1) var crashGrid: texture_3d<f32>;
@group(1) @binding(2) var crashSampler: sampler;
@group(1) @binding(3) var liveOcc: texture_3d<u32>;

const CRASH_POS_ONLY: bool = true;
${HERO_CRASH_MOVE_WGSL}

fn shadowMovePos(p: vec3f, tags: vec4u) -> vec3f {
  var moved = p;
  if (crashActive()) {
    moved = crashMove(p, vec3f(0.0, 1.0, 0.0), tags).pos;
  }
  if (tags.w == ${HERO_PART_ID.DOOR_FL}u && obj.doorFL.w > 0.005) {
    let c = cos(-obj.doorFL.w);
    let s = sin(-obj.doorFL.w);
    let rel = moved - obj.doorFL.xyz;
    moved = obj.doorFL.xyz + vec3f(rel.x * c + rel.z * s, rel.y, -rel.x * s + rel.z * c);
  }
  return moved;
}

fn shadowProjectClip(localWorldPos: vec3f) -> vec4f {
  let c = dynShadow.cascades[cascadeSel.index];
  let rel = localWorldPos + cascadeSel.offset;
  let ndcX = dot(rel, c.axisUTexel.xyz) * c.originInvR.w;
  let ndcY = dot(rel, c.axisVInvDepth.xyz) * c.originInvR.w;
  let depth = max((c.axisSDepthHalf.w - dot(rel, c.axisSDepthHalf.xyz)) * c.axisVInvDepth.w, 0.0);
  return vec4f(ndcX, ndcY, depth, 1.0);
}

${HERO_PART_VISIBLE}

// Early-Z depth-only vertex shader for intact, crumpled, and panel-detached HMS1 cars (no fragment stage, #1141).
@vertex fn vs_shadow_solid(
  @location(0) p: vec4f,
  @location(3) tags: vec4u,
) -> @builtin(position) vec4f {
  if (!partVisible(tags, obj.planeMode.z)) { return vec4f(2.0, 2.0, 2.0, 1.0); }
  let moved = shadowMovePos(p.xyz, tags);
  let worldPos = (obj.worldMat * vec4f(moved, 1.0)).xyz;
  return shadowProjectClip(worldPos);
}

@vertex fn vs_shadow_cap(
  @location(0) p: vec3f,
) -> @builtin(position) vec4f {
  let moved = shadowMovePos(p, vec4u(CUT_CORE, 0u, 0u, 0u));
  let worldPos = (obj.worldMat * vec4f(moved, 1.0)).xyz;
  return shadowProjectClip(worldPos);
}

struct ShadowCarvedV {
  @builtin(position) position: vec4f,
  @location(0) rest: vec3f,
  @location(1) support: vec3f,
  @location(2) restNormal: vec3f,
  @location(3) @interpolate(flat) layer: u32,
}

@vertex fn vs_shadow_carved(
  @location(0) p: vec4f,
  @location(1) n: vec2f,
  @location(3) tags: vec4u,
) -> ShadowCarvedV {
  let rn = octNormal(n);
  let depth = f32(tags.y >> 4u) * 0.25 * obj.occScale.w;
  let support = p.xyz - rn * depth;
  if (!partVisible(tags, obj.planeMode.z)) {
    return ShadowCarvedV(vec4f(2.0, 2.0, 2.0, 1.0), p.xyz, support, rn, tags.x);
  }
  let moved = shadowMovePos(p.xyz, tags);
  let worldPos = (obj.worldMat * vec4f(moved, 1.0)).xyz;
  return ShadowCarvedV(shadowProjectClip(worldPos), p.xyz, support, rn, tags.x);
}

fn shadowCarvedRimD(q: vec3f, cell: vec3i, mask: u32) -> f32 {
  let f = clamp(q - vec3f(cell), vec3f(0.0), vec3f(1.0));
  let dNX = select(2.0, f.x, (mask & 1u) != 0u);
  let dPX = select(2.0, 1.0 - f.x, (mask & 2u) != 0u);
  let dNY = select(2.0, f.y, (mask & 4u) != 0u);
  let dPY = select(2.0, 1.0 - f.y, (mask & 8u) != 0u);
  let dNZ = select(2.0, f.z, (mask & 16u) != 0u);
  let dPZ = select(2.0, 1.0 - f.z, (mask & 32u) != 0u);
  let dX = min(dNX, dPX);
  let dY = min(dNY, dPY);
  let dZ = min(dNZ, dPZ);
  var d = min(min(dX, dY), dZ);
  let cVec = max(vec3f(0.5) - vec3f(dX, dY, dZ), vec3f(0.0));
  let cLen = length(cVec);
  if (cLen > 0.0001) { d = 0.5 - cLen; }
  return d;
}

@fragment fn fs_shadow_carved(in: ShadowCarvedV) {
  let pc = obj.planeMode.x;
  for (var i = 0u; i < pc; i++) {
    if (dot(obj.planes[i], vec4f(in.rest, 1.0)) < -0.0001) { discard; }
  }
  if ((obj.planeMode.y & 1u) != 0u && !((obj.planeMode.y & 2u) != 0u && obj.planeMode.z != 0xffffffffu)) {
    var checkOcc = true;
    if (obj.liveDirtyLo.w > 0.5) {
      if (any(in.rest < obj.liveDirtyLo.xyz) || any(in.rest > obj.liveDirtyHi.xyz)) {
        checkOcc = false;
      }
    }
    if (checkOcc) {
      let dim = vec3i(textureDimensions(liveOcc));
      let q = in.support * obj.occScale.xyz - obj.occOrigin.xyz;
      let c0 = vec3i(floor(q));
      var hitV = 0u;
      var hitQ = q;
      var hitC = c0;
      if (all(c0 >= vec3i(0)) && all(c0 < dim)) {
        hitV = textureLoad(liveOcc, c0, 0).r;
      }
      if (hitV == 0u) {
        let q1 = q - in.restNormal * 0.25;
        let c1 = vec3i(floor(q1));
        if (any(c1 != c0) && all(c1 >= vec3i(0)) && all(c1 < dim)) {
          hitV = textureLoad(liveOcc, c1, 0).r;
          hitQ = q1;
          hitC = c1;
        }
      }
      if (hitV == 0u) { discard; }
      if ((hitV & 3u) == 2u && (hitV >> 2u) != 0u && in.layer != 1u) {
        let dRim = shadowCarvedRimD(hitQ, hitC, hitV >> 2u);
        let rip = (deformNoise(in.rest * 1.15) - 0.5) * 0.06 + (deformNoise(in.rest * 2.8) - 0.5) * 0.03;
        if (dRim + rip < 0.0) { discard; }
      }
    }
  }
}
`

