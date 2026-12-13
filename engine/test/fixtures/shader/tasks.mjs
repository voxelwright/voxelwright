// Synthetic v1 inputs. Each turn starts at the same approved checkpoint for both arms.
export const baseline = 'f6825ae1d845c673e8d6c4933b3d615f016502f8'

export function tasks(split = 'practice') {
  if (!['practice', 'reserved'].includes(split)) throw new Error('Unknown split')
  const [power, gain, rough, dark, tilt] = split === 'practice'
    ? ['6.0', '0.25', '0.18', '0.65', 0.3]
    : ['9.0', '0.42', '0.26', '0.72', 0.94]
  const cases = []
  for (const language of ['vxshader', 'wgsl']) {
    const vx = language === 'vxshader'
    const context = vx
      ? 'One line only. ndotv is the normal-view cosine. color(r,g,b) is linear RGB. mix needs a unit weight. saturate converts float to unit. invert(u) is 1 minus u. pow takes a base and exponent.'
      : 'One line only. Uniform defaults to 1. Surface fields are rgb (vec3f), rough, mask, marking, nv (normal-view cosine) and metal (all f32). Use linear RGB and a mix weight in [0,1].'
    const panel = vx ? `shader body_coat {
  input { albedo: color paint_mask: unit ndotv: unit metallic: unit }
  param { gain: unit = 1.0 }
  output { albedo: color }
  layer rim when (paint_mask > 0.5) {
    let peak: unit = 0.5
    let power: float = 2.0
    // add effect
  }
}` : `@group(0) @binding(0) var<uniform> gain: f32;
fn evaluate(s: Surface) -> vec4f {
  var albedo = s.rgb;
  if (s.mask > 0.5) {
    let peak: f32 = 0.5;
    let power: f32 = 2.0;
    // add effect
  }
  return vec4f(albedo, s.rough);
}`
    const slab = vx ? `shader wet_surface {
  input { albedo: color roughness: unit wet_mask: unit marking_mask: unit ndotv: unit }
  param { amount: unit = 1.0 }
  output { albedo: color roughness: unit }
  layer wet when (wet_mask > 0.05 && marking_mask < 0.5) {
    albedo = albedo * amount
    roughness = 0.4
  }
}` : `@group(0) @binding(0) var<uniform> amount: f32;
fn evaluate(s: Surface) -> vec4f {
  var albedo = s.rgb;
  var roughness = s.rough;
  if (s.mask > 0.05 && s.marking < 0.5) {
    albedo = albedo * amount;
    roughness = 0.4;
  }
  return vec4f(albedo, roughness);
}`
    function turn(id, source, edit, replacement, request, previous = null) {
      const paint = source.includes('gain')
      const protectedPixels = vx
        ? (paint ? 'paint_mask <= 0.5' : 'wet_mask <= 0.05 or marking_mask >= 0.5')
        : (paint ? 's.mask <= 0.5' : 's.mask <= 0.05 or s.marking >= 0.5')
      const reference = source.replace(edit, replacement)
      cases.push({
        baseline, split, language, id, previous, context, source, edit, reference,
        request: `${request} Replace only "${edit}". Preserve all approved edits and pixels where ${protectedPixels}.`,
        surface: paint ? 'body_coat' : 'wet_surface', protectedPixels,
        pose: { tilt, light: [0.4, 0.6, 1] },
        // Handwritten uniform at binding 0 (one f32 padded to 16 bytes).
        uniform: 1,
      })
      return reference
    }
    const rim = turn('create', panel, '// add effect', vx
      ? 'albedo = mix(albedo, color(1.0, 1.0, 1.0), saturate(pow(invert(ndotv), power)) * peak * gain)'
      : 'albedo = mix(albedo, vec3f(1.0), pow(1.0 - s.nv, power) * peak * gain);',
    'Add a white rim highlight. Blend toward white by peak times gain times (1 minus normal-view cosine) raised to power.')
    const narrow = turn('shrink', rim, '2.0', power,
      `Shrink the approved highlight by setting its exponent to ${power}. Keep trim untouched.`, 'create')
    turn('fade', narrow, ' = 0.5', ` = ${gain}`,
      `Reduce peak blend to ${gain}. Keep the narrower highlight and trim.`, 'shrink')
    turn('markings', slab, 'albedo * amount', `albedo * amount * ${dark}`,
      `Multiply wet stone RGB by another ${dark}. Keep roughness, dry stone and markings unchanged.`)
    const bad = vx ? 'color(0.4, 0.4, 0.4)' : 'vec3f(0.4)'
    turn('type', slab.replace('= 0.4', '= ' + bad), bad, rough,
      `Fix the type error by setting wet roughness to the scalar ${rough}.`)
  }
  return cases
}
