import { CHARACTER_SURFACE } from './character-surface.ts'

// Painted eye centres in the normalized bind mesh (cells), measured on the
// frontal projection. +X eye, -X eye, height, front depth. No eye joints in
// these rigs. Skip opaque glasses, closed lids and unknown/imported skins.
const eyes: Record<string, readonly number[]> = {
  'style-c': [0.35, -0.338, 16.113, -0.92],
  'npc-s02-sfpd-motorcycle': [0.25, -0.438, 15.862, -0.99],
  'npc-s03-doorsmash-rider': [0.312, -0.375, 16.025, -0.98],
  'npc-s04-coffee-barista': [0.287, -0.388, 16.012, -0.72],
  'npc-s05-street-chef': [0.312, -0.362, 16.062, -0.90],
  'npc-s06-bodega-clerk': [0.287, -0.438, 16.075, -1.04],
  'resident-01-tech-founder': [0.325, -0.338, 16.113, -0.96],
  'resident-02-ai-engineer': [0.325, -0.35, 15.925, -0.94],
  'resident-03-marina-runner': [0.263, -0.438, 15.787, -0.91],
  'resident-04-fidi-executive': [0.237, -0.412, 16.162, -0.97],
  'resident-05-dog-walker': [0.037, -0.637, 15.875, -0.93],
  'resident-06-mission-muralist': [0.325, -0.425, 16.05, -0.88],
  'resident-08-ocean-beach-surfer': [0.275, -0.388, 16.087, -0.94],
  'resident-09-bike-messenger': [0.263, -0.388, 15.95, -0.97],
  'resident-11-north-beach-writer': [0.438, -0.30, 16.162, -0.89],
  'resident-12-streetwear-sneakerhead': [0.263, -0.425, 16.075, -0.97],
  'resident-13-pier39-tourist': [0.287, -0.388, 16.137, -0.88],
  'resident-14-college-student': [0.362, -0.35, 16.062, -0.94],
  'resident-15-muni-commuter': [0.312, -0.375, 16.113, -0.70],
}
export function eyeCentres(name: string): readonly number[] {
  return Object.hasOwn(eyes, name) ? eyes[name] : [0, 0, 0, 0]
}

// Integrate clamped Lambert over a curved patch. Red travels farther
// through tissue. Store RGB with equal energy at normal incidence.
const WIDTH = 64
export function skinLut(device: GPUDevice): GPUTexture {
  const data = new Uint8Array(WIDTH * 4)
  for (const [channel, sigma] of [0.46, 0.22, 0.145].entries()) {
    for (let i = 0; i < WIDTH; i++) {
      const angle = Math.acos(2 * i / (WIDTH - 1) - 1)
      let sum = 0, norm = 0
      for (let j = -32; j <= 32; j++) {
        const a = j * Math.PI / 64
        const w = Math.exp(-0.5 * (a / sigma) ** 2)
        sum += w * Math.max(0, Math.cos(angle + a))
        norm += w * Math.cos(a)
      }
      data[i * 4 + channel] = Math.round(255 * sum / norm)
    }
  }
  const tex = device.createTexture({ label: 'char-skin-lut', size: [WIDTH, 1], format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: WIDTH * 4 }, [WIDTH, 1])
  return tex
}

export const CHARACTER_LIGHTING = /* wgsl */ `
${CHARACTER_SURFACE}

fn characterLod(dist: f32, lodLevel: f32) -> vec2f {
  // lodLevel: 0.0 = high (25 m detail / 38–50 m crowd), 0.5 = med (18.5 m / 31–43 m), 1.0 = low (12 m / 24–36 m) (#1600).
  let end = mix(250.0, 120.0, clamp(lodLevel, 0.0, 1.0));
  let crowdStart = mix(380.0, 240.0, clamp(lodLevel, 0.0, 1.0));
  return vec2f(1.0 - smoothstep(0.72 * end, end, dist), smoothstep(crowdStart, crowdStart + 120.0, dist));
}

fn skinDiffusion(nl: f32) -> vec3f {
  let x = (saturate(nl * 0.5 + 0.5) * ${WIDTH - 1}.0 + 0.5) / ${WIDTH}.0;
  return textureSampleLevel(skinTable, texSampler, vec2f(x, 0.5), 0.0).rgb - max(nl, 0.0);
}

// Bind-space stripes stay attached as the pose changes. Let both thread
// directions disappear before they cross Nyquist, including in a portrait.
fn textile(uv: vec2f, width: vec2f, y: f32, dy: f32, wear: f32, low: bool) -> f32 {
  let freq = 1.2 + 0.9 * wear;
  var tint = 0.065 * smoothstep(0.45, 0.8, wear) * cos(y * freq * 6.283185)
    * (1.0 - smoothstep(0.18, 0.5, dy * freq));
  if (!low) {
    let threads = 360.0;
    let visible = 1.0 - smoothstep(0.15, 0.5, max(width.x, width.y) * threads);
    if (visible > 0.0) {
      let weave = cos(uv * (threads * 6.283185));
      tint += 0.10 * visible * weave.x * weave.y;
    }
  }
  return tint;
}

// A shallow corneal dome over the painted iris reflects the sky window
// and the sun. Model-space xy follows the head through skinning.
fn cornea(bind: vec3f, n: vec3f, h: vec3f, view: vec3f, visibility: f32, footprint: f32) -> vec3f {
  let c = mat.eyes;
  let x = select(c.y, c.x, bind.x > 0.5 * (c.x + c.y));
  let p = vec2f(bind.x - x, bind.y - c.z);
  let lid = length(p / vec2f(0.158, 0.061));
  let mask = (1.0 - smoothstep(0.68, 1.12, lid)) * (1.0 - smoothstep(0.15, 0.26, abs(bind.z - c.w)))
    * (1.0 - smoothstep(0.035, 0.12, footprint));
  let side = cross(vec3f(0.0, 1.0, 0.0), n);
  let dome = normalize(n + (side * p.x + cross(n, side) * p.y) * 6.0);
  let sky = normalize(view + vec3f(0.0, 0.72, 0.0));
  let glint = pow(saturate(dot(dome, sky)), 190.0);
  let sun = pow(saturate(dot(dome, h)), 240.0);
  return vec3f(mask, mask * smoothstep(-0.025, 0.052, p.y),
    mask * (glint * 0.64 + sun * visibility * 1.9));
}
`
