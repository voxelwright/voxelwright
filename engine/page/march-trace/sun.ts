// The sun's shadow-map trace (#1603: split from march-trace.ts).
import type { ShaderWorldSpec } from './common.ts'
import { type TraceCodeDeps, treeCommonWgsl } from './common.ts'
import { marchTraceCoreWgsl } from './core.ts'

/**
 * Generates the shared `g: Globals` + `trace(..., through = true)` WGSL prefix used by
 * `sun-compute.ts` (`createComputeSunUpdater`) to update dirty sun-map tiles in one compute dispatch.
 */
export function sunTraceWgsl(world: ShaderWorldSpec, deps: TraceCodeDeps): string {
  return /* wgsl */ `
${deps.GLOBALS}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;

${treeCommonWgsl(world)}
${marchTraceCoreWgsl(world, deps, false, true)}
`
}
/**
 * Generates the dedicated legacy Sun-Map Tile shader module (`vs` + `fs_sun`, `?sun_compute=0` fallback).
 * Kept separate from shading/lighting/far-model so it compiles in a few milliseconds.
 */
export function sunCode(world: ShaderWorldSpec, deps: TraceCodeDeps): string {
  return /* wgsl */ `
${sunTraceWgsl(world, deps)}
struct SunTile { corner: vec2f, texel: f32, level: u32, origin: vec2f, pad: vec2f }
@group(1) @binding(0) var<uniform> sunTile: SunTile;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}

@fragment fn fs_sun(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let uv = sunTile.corner + (at.xy - sunTile.origin - 0.5) * sunTile.texel;
  let o = g.sunU * uv.x + g.sunV * uv.y + g.sun * dot(g.eye, g.sun);
  let lv = g.level[sunTile.level];
  let a = (lv.boxMin - o) / g.sun;
  let b = (lv.boxMin + lv.boxSize / lv.scale - o) / g.sun;
  let near = min(a, b);
  let far = max(a, b);
  let come = max(near.x, max(near.y, near.z));
  if (come >= min(far.x, min(far.y, far.z))) { return vec4f(-1e30, 0.0, 0.0, 1.0); }
  let hit = trace(o, g.sun, come + 0.01 * sunTile.texel, sunTile.level, 768u, 0.0, 0.0, false, true, false);
  if (hit.kind == 0u) { return vec4f(-1e30, 0.0, 0.0, 1.0); }
  ${world.options.fineSun ? `let inside = vec3i(floor((o + g.sun * (hit.t - 0.01 / lv.scale) - lv.boxMin) * lv.scale));
  let marked = fineWord(sectorOf(inside, sunTile.level), inside) != 0u;
  return vec4f(bitcast<f32>((bitcast<u32>(dot(o, g.sun) + hit.t + g.sunFar) & 0xfffffffeu) | u32(marked)), 0.0, 0.0, 1.0);` : 'return vec4f(dot(o, g.sun) + hit.t + g.sunFar, 0.0, 0.0, 1.0);'}
}
`
}
