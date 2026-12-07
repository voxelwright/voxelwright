// Pure hero-vehicle visual constants shared by main.ts, crumbs.ts, and hero-mesh.ts
// without pulling hero-mesh.ts's WebGPU pipelines and WGSL into the initial boot bundle.

export const HERO_SOOT = [0.082, 0.084, 0.090] as const

export function patrolPulseMask(seconds: number): number {
  let mask = 0
  for (let phase = 0; phase < 4; phase++) {
    const beat = (seconds * 1.25 + phase * 0.25) % 1
    if (beat <= 0.12 || Math.abs(beat - 0.2) <= 0.06) mask |= 1 << phase
  }
  return mask
}
