export const WHEEL_WGSL = /* wgsl */ `
// One octant in the same 208-unit coordinate system as the semantic
// wheel. Fold into the nearest sector, then evaluate its four cuts, rounded
// corners, light guide and two mounting screws in that local frame.
fn shadeWheel(p: Prim, amb: vec3f) -> Shaded {
  let unit = min(p.b.x, p.b.y) / 104.0;
  let q = p.q / unit;
  let a = abs(q);
  let diagonal = (a.x + a.y) * 0.70710678;
  let card = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), a.x > a.y);
  let axis = sign(q) * select(card, vec2f(0.70710678), diagonal > max(a.x, a.y));
  let right = vec2f(-axis.y, axis.x);
  let v = dot(q, axis);
  let u = dot(q, right);
  let aim = (p.value * 8.0 - 1.0) * 0.78539816;
  let selected = select(0.0, 1.0, p.value > 0.0 && dot(axis, vec2f(sin(aim), -cos(aim))) > 0.99);
  let outer = v - 104.0;
  let hub = v - 38.4;
  let along = v - 67.9 - selected * 0.65;
  let face = abs(along) - 22.3;
  let seam = abs(u) * 0.92387953 - v * 0.38268343 + 4.25;
  let cut = vec2f(face, seam) + vec2f(4.1);
  let d = length(max(cut, vec2f(0.0))) + min(max(cut.x, cut.y), 0.0) - 4.1;
  let side = right * (sign(u) * 0.92387953) - axis * 0.38268343;
  let g = select(side, axis * sign(along), face > seam);
  let lip = 1.0 - smoothstep(0.12, 1.45, abs(d));
  let cavity = 1.0 - smoothstep(-0.2, 0.25, d);
  let shoulder = 1.0 - smoothstep(0.0, 2.6, abs(d + 0.3));
  let n = normalize(vec3f(g * clamp(-d * 1.6, -1.0, 1.0) * shoulder + axis * smoothstep(-2.0, 0.0, outer), 1.0));
  let edge = (1.0 - smoothstep(0.15, 0.78, abs(d + 0.97)));
  let frameBase = T.plate.rgb * (1.85 - dot(q, vec2f(0.002, 0.006)));
  var col = litDielectric(frameBase, n, 0.45, 1.0, p.px, 14.0 * unit, amb);
  let sceneSoft = pyrAt(p.px, 2.25);
  let diffuse = sceneSoft / (1.0 + 1.5 * hwLuma(sceneSoft) * F.exposure);
  if (TRANSLUCENT && T.plate.a > 0.5) {
    let thickness = mix(T.optics.w, T.optics.z, cavity * (1.0 - shoulder));
    let resin = glass(p.px, n, T.optics.x, thickness, 4.0 * unit, 0.45, T.sigma.rgb);
    let field = mix(diffuse, resin.col, 0.35 + 0.65 * shoulder);
    col = mix(col * 0.52, field, 0.20 + 0.15 * cavity) + T.plate.rgb * 0.16;
  } else {
    // The smoked inserts stay dark under the white ceramic frame too.
    let smoke = mix(col, vec3f(0.019), T.capSigma.a);
    col = mix(col, mix(smoke, diffuse, 0.14), cavity);
  }
  let rimReflected = max(amb * 0.55, envSpec(p.px, n, 0.24, unit * 16.0, amb));
  col *= (1.0 - 0.91 * lip) * (1.0 - 0.46 * cavity);
  col += rimReflected * (edge * 0.065 + 0.05 * shoulder + 0.28 * smoothstep(-1.2, -0.4, outer));
  let metal = select(vec3f(0.08), T.metal.rgb, T.plate.a > 0.5);
  let boss = vec2f(abs(u) - 35.0, v - 97.0);
  if (dot(boss, boss) < 7.0) {
    let r = length(boss);
    let screwN = normalize(vec3f(right * sign(u) * boss.x + axis * boss.y, 0.8));
    let screw = litMetal(metal, screwN, T.metal.a, 1.0, p.px, unit * 8.0, amb, 0.52);
    col = mix(col, screw * smoothstep(0.41, 1.0, r), 1.0 - smoothstep(1.2, 2.25, r));
  }
  // The lens never disappears when its current goes to zero.
  let slot = length(vec2f(max(abs(u) - 26.0, 0.0), v - 97.0)) - 1.65;
  let led = ledColor(vec4f(0.0), 0u, p.px) * selected;
  let lens = col * 0.26 + vec3f(0.004) + led * (0.44 + 0.94 * exp(-abs(v - 97.0)));
  col = mix(col + rimReflected * 0.20 * (1.0 - smoothstep(0.1, 0.6, abs(slot - 0.3))), lens, coverage(slot * unit));
  // Light concentrated along the normal of each polished return. The
  // unlit centre is separated from the wall by the depth of the socket.
  let tangent = select(along, u, face > seam);
  let pool = exp(-tangent * tangent / 124.0);
  let spill = exp(-abs(d + 1.3) * 0.32) * (0.007 + 0.065 * pool);
  col += led * (0.19 * exp(-max(0.0, slot) * 0.39) + cavity * (0.009 + spill + (0.05 + 0.18 * pool) * edge));
  // A dark glass window with its own bright inner chamfer, even in porcelain.
  let bevel = 1.0 - smoothstep(0.0, 1.9, abs(hub));
  let bezel = normalize(vec3f(-axis * bevel, 1.0));
  let stripe = 1.0 - smoothstep(-1.0, 0.55, q.x + q.y * 0.87 + 3.8);
  let reflected = pyrAt(p.px + vec2f(-24.0, -32.0) * unit, 3.1);
  let well = vec3f(0.009) + min(diffuse * 0.11, vec3f(0.024))
    + stripe * min(amb * 0.05 + reflected * 0.035, vec3f(0.029));
  let returnLip = 1.0 - smoothstep(0.0, 1.4, abs(hub - 3.2));
  col *= 1.0 - 0.81 * (1.0 - smoothstep(0.0, 1.4, abs(hub - 1.8)));
  col = mix(col, well, coverage(hub * unit));
  col += envSpec(p.px, bezel, 0.22, unit * 18.0, amb) * (bevel * 0.34 + returnLip * 0.13);
  return Shaded(col, coverage(outer * unit), vec3f(0.0), castShadow(outer * unit, p.depth * 2.0, 0.48));
}
`
