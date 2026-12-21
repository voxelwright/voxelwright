import { HW_KIND as K } from '../primitives.ts'

// Convert interpolants to a primitive and finish direct or baked fragments.
export const FRAGMENTS_WGSL = /* wgsl */ `
fn primitive(i: VOut) -> Prim {
  var p: Prim;
  p.px = i.px;
  p.b = i.rect.zw * 0.5;
  p.q = i.px - (i.rect.xy + p.b);
  p.r = i.shape.x;
  p.ch = i.shape.y;
  p.depth = i.shape.z;
  p.press = i.shape.w;
  p.value = i.state.x;
  p.led = i.state.y;
  p.emitterY = i.state.w;
  p.scale = max(i.state.z, 0.5);
  p.color = i.color;
  p.flags = i.info.y;
  p.finish = i.info.z;
  return p;
}

fn control(i: VOut, p: Prim) -> Shaded {
  let amb = i.amb;
  var s: Shaded;
  if (BAKE) {
    switch i.info.x {
      case ${K.fader}u: { s = shadeFader(p, amb); }
      case ${K.aperture}u: { s = shadeAperture(p, amb); }
      default: { s.col = vec3f(0.0); s.cov = 0.0; s.glow = vec3f(0.0); s.shade = 0.0; }
    }
    return s;
  }
  switch i.info.x {
    case ${K.knob}u: { s = shadeKnob(p, amb); }
    case ${K.metalToggle}u: { s = shadeToggle(p, amb); }
    case ${K.fader}u: { s = shadeFader(p, amb); }
    case ${K.roller}u: { s = shadeRoller(p, amb); }
    case ${K.paintChip}u: { s = shadeChip(p, amb); }
    case ${K.aperture}u: { s = shadeAperture(p, amb); }
    case ${K.sceneWindow}u: { s = shadeSceneWindow(p); }
    case ${K.touchGlass}u: { s = shadeTouchGlass(p, amb); }
    default: { s.col = vec3f(0.0); s.cov = 0.0; s.glow = vec3f(0.0); s.shade = 0.0; }
  }
  return s;
}

fn finishNoGlow(i: VOut, s: Shaded) -> vec4f {
  let inClip = step(i.clip.x, i.px.x) * step(i.px.x, i.clip.z) * step(i.clip.y, i.px.y) * step(i.px.y, i.clip.w);
  let cov = clamp(s.cov, 0.0, 1.0) * inClip;
  let shade = clamp(s.shade, 0.0, 1.0) * inClip * (1.0 - cov);
  var surface = vec3f(0.0);
  if (cov > 0.0) {
    surface = displayColor(max(s.col, vec3f(0.0)) * max(F.exposure, 1e-4));
  }
  return vec4f(surface * cov, cov + shade);
}

fn finishSurface(i: VOut, s: Shaded) -> vec4f {
  let inClip = step(i.clip.x, i.px.x) * step(i.px.x, i.clip.z) * step(i.clip.y, i.px.y) * step(i.px.y, i.clip.w);
  let cov = clamp(s.cov, 0.0, 1.0) * inClip;
  let shade = clamp(s.shade, 0.0, 1.0) * inClip * (1.0 - cov);
  let e = max(F.exposure, 1e-4);
  var surface = vec3f(0.0);
  if (cov > 0.0) {
    surface = displayColor(max(s.col, vec3f(0.0)) * e);
  }
  var glow = vec3f(0.0);
  if (cov < 1.0 && any(s.glow > vec3f(0.0))) {
    let zero = displayColor(vec3f(0.0));
    glow = max(displayColor(max(s.glow, vec3f(0.0)) * e) - zero, vec3f(0.0)) * inClip * (1.0 - cov);
  }
  // Premultiplied: the surface replaces what is behind by its cover, the shadow darkens, the bounce adds.
  return vec4f(surface * cov + glow, cov + shade);
}

struct Baked {
  @location(0) surface: vec4f,
  @location(1) optics: vec4f,
};

fn layers(surface: vec4f, coverageWeight: f32) -> Baked {
  let a = surface.a;
  let weight = min(a, coverageWeight);
  // The zero slope lies exactly on byte 128. Rounding 0.5 to 128
  // would otherwise shift every ray on a flat face by a fraction of a pixel.
  return Baked(surface, vec4f((128.0 / 255.0) * a + opticalOffset * (0.249 * weight), transmissionWeight * weight, a));
}
`
