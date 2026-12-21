export const LED_WGSL = /* wgsl */ `
fn shadeLed(p: Prim, amb: vec3f, isRound: bool) -> Shaded {
  var o: Shaded;
  let rr = select(p.r, min(p.b.x, p.b.y), isRound);
  let sd = sdShape(p.q, p.b, rr, 0.0);
  let g = sdGrad(p.q, p.b, rr, 0.0);
  let lc = ledColor(p.color, p.flags, p.px);
  // A milled channel: always there, dark when off.
  let across = select(abs(p.q.y) / max(p.b.y, 0.5), abs(p.q.x) / max(p.b.x, 0.5), p.b.y > p.b.x);
  let core = select(exp(-across * across * 3.0), exp(-dot(p.q, p.q) / max(rr * rr * 0.6, 0.25)), isRound);
  var col = shadeSocket(p, sd, g, amb, 0.0) * 0.26;
  // A smoked diffuser and one polished cut remain with the power off.
  let edge = smoothstep(0.45, 0.95, across);
  col += vec3f(0.020 + 0.007 * core) * (1.0 - edge) / max(F.exposure, 1e-3);
  col += vec3f(0.085) * (1.0 - smoothstep(0.0, 0.9, abs(sd + 0.55))) * max(0.0, g.y + 0.45 * g.x);
  if (isRound) {
    // An unpowered pinhole still catches the softbox on its domed lens.
    let uv = p.q / max(rr, 0.5);
    let glint = uv + vec2f(0.29, 0.38);
    col += (vec3f(0.016 + 0.026 * core) + vec3f(0.21 * exp(-dot(glint, glint) * 15.0))) * keyLevel(amb);
  }
  // Wide diffusers spread the current across the entire rectangular lens.
  let broad = !isRound && min(p.b.x, p.b.y) > 5.0 * p.scale;
  let drive = select(mix(0.13, 0.74, core), mix(0.24, 0.38, core), broad);
  let intensity = min(1.0, hwLuma(lc));
  // A deep channel has a dark retaining wall even under power.
  let slot = !isRound && p.b.y > 2.5 * p.b.x;
  let diffuser = select(1.0, 1.0 - smoothstep(0.58, select(1.06, 1.18, TRANSLUCENT), across), slot);
  let phosphor = select(0.09, 0.48, slot && TRANSLUCENT);
  if (slot && TRANSLUCENT) {
    // Smoked dark glass capsule when unlit; bright creamy white-gold core
    // into rich tangerine edges when powered.
    let power = clamp(intensity * p.led, 0.0, 1.0);
    let smokedBody = vec3f(0.022, 0.025, 0.026) * (0.86 + 0.22 * (1.0 - edge)) / max(F.exposure, 1e-3);
    col = mix(smokedBody, col * 0.36, power);
    // Tiny crisp specular bead on the top cap of the unlit smoked glass lens.
    let topCap = 1.0 - smoothstep(0.0, 0.72, abs((p.q.y + p.b.y) / p.scale - 0.95));
    col += vec3f(0.045, 0.054, 0.058) * topCap * (1.0 - power) * (1.0 - edge) / max(F.exposure, 1e-3);
    // Warm amber diffuser body with saturated tangerine edges.
    col += lc * vec3f(0.26, 0.23, 0.12) * p.led * diffuser;
  }
  let filament = select(core * core, core * core * core, slot && TRANSLUCENT);
  col += (lc * p.led * drive * select(vec3f(1.0), vec3f(0.32, 0.26, 0.11), slot && TRANSLUCENT) + select(vec3f(1.0, 0.84, 0.40), vec3f(1.0, 0.94, 0.74), slot && TRANSLUCENT) * (phosphor * filament * p.led * intensity)) * diffuser;
  let glint = 1.0 - smoothstep(0.0, 0.85, abs(sd + 0.8));
  col += vec3f(0.024 * glint * max(0.0, -g.x - g.y));
  o.col = col;
  o.cov = coverage(sd);
  // Local bounce onto the walls and plate round the groove.
  // finishSurface weights the spill by uncovered area. A second hard cutoff at
  // the lens boundary leaves a dark line when it crosses a pixel centre.
  if (slot && TRANSLUCENT) {
    // Sleek recessed pocket rim around the smoked capsule; soft amber diffusion when lit.
    let ring = 1.0 - smoothstep(0.0, 0.56, sd / p.scale);
    let bevel = 1.0 - smoothstep(0.0, 0.55, abs(sd / p.scale - 0.48));
    let power = clamp(intensity * p.led, 0.0, 1.0);
    let collarOff = vec3f(0.008, 0.013, 0.013) + vec3f(0.022, 0.032, 0.032) * bevel * max(0.0, g.y + 0.4 * g.x);
    let collarOn = lc * p.led * vec3f(0.22, 0.16, 0.08);
    let collar = mix(collarOff, collarOn, power);
    let coreCov = 1.0 - smoothstep(-0.65, 0.30, sd / p.scale);
    o.col = mix(collar, col, coreCov);
    o.cov = max(o.cov, ring * mix(0.76, 0.56, power));
  }
  o.glow = lc * p.led * T.led2.a * select(0.30, 0.19, slot && TRANSLUCENT) * exp(-max(sd, 0.0) / (select(2.05, 2.4, slot && TRANSLUCENT) * p.scale)) * (1.0 - smoothstep(3.6, 7.6, sd / p.scale));
  o.shade = 0.0;
  return o;
}
`
