// Street furniture and shop signs draw after the voxel trace. Test standing mesh lenses and lit sign faces
// on the very same ray as the road reflection, before temporal filtering.
import { MAX_SIGN_FACES } from './lights.ts'
import { LENS_DEPTH } from './street-furniture-mesh.ts'

export const WET_LAMP_WGSL = /* wgsl */ `
// rgb: reflected radiance, w: distance to the first lens or surface (-1 for sky).
fn wetLampHeads(p: vec3f, dir: vec3f, hitT: f32, rough: f32, pixel: f32, eyeT: f32) -> vec4f {
  var nearest = hitT;
  if (localLights.info.w == 0u) { return vec4f(0.0, 0.0, 0.0, nearest); }
  let grid = localLights.lampGrid;
  let lens = vec3f(1.85, ${LENS_DEPTH}, 1.85);
  let spread = vec3f(1.6 * pixel) + rough * vec3f(0.055, 0.34, 0.055);
  // Clip to the heights of the actual heads, including lamps up or down
  // a hill. The highlight can straddle a grid boundary, even on a flat road.
  var endT = select(eyeT + 4.0 / grid.z + 1.0, hitT, hitT >= 0.0);
  if (dir.y > spread.y) { endT = min(endT, (localLights.lampTint.w + lens.y - p.y) / (dir.y - spread.y)); }
  if (dir.y < -spread.y) { endT = min(endT, (grid.w - lens.y - p.y) / (dir.y + spread.y)); }
  if (endT <= 0.0) { return vec4f(0.0, 0.0, 0.0, nearest); }

  // Visit only the columns the widened segment crosses in each row.
  let start = (p.xz - grid.xy) * grid.z;
  let end = start + dir.xz * (endT * grid.z);
  let a = select(start, end, start.y > end.y);
  let b = select(end, start, start.y > end.y);
  let pad = (lens.x + endT * spread.x) * grid.z;
  let last = min(7, i32(floor(b.y + pad)));
  var glow = 0.0;
  for (var row = max(0, i32(floor(a.y - pad))); row <= last; row++) {
    let edges = vec2f(f32(row) - pad, f32(row + 1) + pad);
    let along = clamp((edges - a.y) / max(1e-6, b.y - a.y), vec2f(0.0), vec2f(1.0));
    let x = a.x + along * (b.x - a.x);
    let right = min(7, i32(floor(max(x.x, x.y) + pad)));
    for (var col = max(0, i32(floor(min(x.x, x.y) - pad))); col <= right; col++) {
      let cell = u32(row * 8 + col);
      var i = localLights.lampBuckets[cell >> 2u][cell & 3u];
      while (i > 0u && i <= localLights.info.w) {
        let lamp = localLights.lampHeads[i - 1u];
        i = u32(lamp.w);
        let head = lamp.xyz - p;
        let t = dot(head, dir);
        if (t <= 0.0 || t > endT) { continue; }
        let radius = lens + t * spread;
        let miss = (head - dir * t) / radius;
        let weight = 1.0 - dot(miss, miss);
        if (weight <= 0.0) { continue; }
        // A wider ellipse spreads the same light. Its squared falloff
        // averages 1/3 and the diffuser emits about four times the pool.
        let coverage = (lens.x * lens.y) / (radius.x * radius.y);
        glow += weight * weight * min(1.0, 12.0 * coverage);
        nearest = select(t, min(t, nearest), nearest >= 0.0);
      }
    }
  }
  return vec4f(localLights.lampTint.rgb * glow, nearest);
}
// How much of a strip (half as wide as wide) a blur (half as wide as blur) sees when its middle is off by off.
fn stripSeen(off: f32, wide: f32, blur: f32) -> f32 {
  return clamp((min(wide, off + blur) - max(-wide, off - blur)) / (2.0 * blur), 0.0, 1.0);
}
// The lit signs in the same mirror (#2504): a neon blade is as much a light of the street as the window beside it, which
// is cells and in the trace. Each is a flat face with one light, the mean of what is painted on it, blurred as wide as the
// wet road blurs a lamp: the blur spreads its light and adds none, so a streak is never brighter than the sign.
fn wetLitSigns(p: vec3f, dir: vec3f, hitT: f32, rough: f32, pixel: f32) -> vec4f {
  var nearest = hitT;
  var glow = vec3f(0.0);
  let count = min(localLights.info.z >> 8u, ${MAX_SIGN_FACES}u);
  for (var i = 0u; i < count; i++) {
    let face = localLights.signFaces[i];
    let wide = face.way.xy;
    let toward = dir.z * wide.x - dir.x * wide.y;
    // Seen on edge, or a board from behind.
    if (abs(toward) < 0.03 || face.way.w * toward > 0.0) { continue; }
    let to = face.at.xyz - p;
    let t = (to.z * wide.x - to.x * wide.y) / toward;
    // (A board lies on its wall: the wall the ray met is not in front of it.)
    if (t <= 0.0 || (hitT >= 0.0 && t > hitT + 2.0)) { continue; }
    let off = vec2f(dot(dir.xz * t - to.xz, wide), dir.y * t - to.y);
    let blur = max(t * (vec2f(1.6 * pixel) + rough * vec2f(0.055, 0.34)), vec2f(0.05));
    let seen = stripSeen(off.x, face.at.w, blur.x) * stripSeen(off.y, face.way.z, blur.y);
    if (seen <= 0.0) { continue; }
    glow += face.rgb.rgb * seen;
    nearest = select(t, min(t, nearest), nearest >= 0.0);
  }
  return vec4f(glow, nearest);
}
`
