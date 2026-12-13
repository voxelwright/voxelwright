import { rainMaterial } from '../../../kits/weather/material.ts'

// The two noise phases are rebased with the world's puddles. Protect the
// entire finish (including recessed steel, reflectors and thin paint).
export const roadMaterial = rainMaterial('dense') + `
// Unit transmittance keeps the original finish. Evaluate the neutral
// binder to get its transmittance before applying the road's grain.
fn roadFinish(at: vec3f, level: u32, packed: u32, nv: f32) -> f32 {
  var result = 1.0;
  let paint = max(markProtected, markFinish.beads);
  if (g.weather.y > 0.0 && paint == 0.0) {
    let pooling = noise2(at.xz * 0.023 + shadeExtra.patPuddle.xy) * 0.68
              + noise2(at.xz * 0.071 + shadeExtra.patPuddle.zw) * 0.32;
    let retention = smoothstep(0.32, 0.68, pooling + 0.12 * markFinish.water);
    let rain = g.weather.y * rainSkyVisibility(at, level, packed);
    result = applyRain(vec3f(1.0), 1.0, rain, retention, paint, nv).r;
  }
  return result;
}`
