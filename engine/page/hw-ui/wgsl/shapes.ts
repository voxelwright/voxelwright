export const SHAPES_WGSL = /* wgsl */ `
// ---------- shapes ----------

/** Rounded box of half size b and corner radius r, cut by 45-degree chamfers of length ch. */
fn sdShape(q: vec2f, b: vec2f, r: f32, ch: f32) -> f32 {
  let d = abs(q) - b + vec2f(r);
  let box = length(max(d, vec2f(0.0))) + min(max(d.x, d.y), 0.0) - r;
  let cut = (abs(q.x) + abs(q.y) - (b.x + b.y - ch)) * 0.70710678;
  return select(box, max(box, cut), ch > 0.0);
}

/** Analytic derivative of the same rounded box and diagonal cut as sdShape.
 * Four extra distance evaluations on every shoulder used to dominate small keys. */
fn sdGrad(q: vec2f, b: vec2f, r: f32, ch: f32) -> vec2f {
  let d = abs(q) - b + vec2f(r);
  let roundQ = max(d, vec2f(0.0));
  let rad = length(roundQ);
  let axis = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), d.x > d.y);
  let grad = select(axis, roundQ / max(rad, 1e-5), rad > 1e-5);
  let box = rad + min(max(d.x, d.y), 0.0) - r;
  let cut = (abs(q.x) + abs(q.y) - (b.x + b.y - ch)) * 0.70710678;
  return sign(q) * select(grad, vec2f(0.70710678), ch > 0.0 && cut > box);
}

/** Normal of a raised bevel of width w (inside, at depth -sd), tilting outward toward the edge. */
fn bevelNormal(g: vec2f, sd: f32, w: f32, steepest: f32) -> vec3f {
  let t = clamp(-sd / max(w, 0.5), 0.0, 1.0);
  let s = (1.0 - t) * (1.0 - t) * steepest;
  return normalize(vec3f(g * s, 1.0));
}

fn coverage(sd: f32) -> f32 { return clamp(0.5 - sd, 0.0, 1.0); }

fn hash21(p: vec2f) -> f32 {
  var q = fract(p * 0.1031);
  q += vec2f(dot(q, q.yx + 33.33));
  return fract((q.x + q.y) * q.x);
}

fn hwLuma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
`
