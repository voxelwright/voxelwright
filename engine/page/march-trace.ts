// Pass 0 (1/4-res conservative beam pre-pass), Pass 1 (compute primary geometry + glass visibility pass),
// and sun-map tile pass for Voxelwright's deferred visibility-buffer marcher (#165).
//
// Splitting pure octree traversal out of lighting/shading cuts register pressure dramatically on Apple Silicon
// Metal, eliminates 2x2 fragment helper-quad waste on silhouette edges, skips empty sky/air at 1/16th pixel cost,
// and keeps Metal shader compilation well under 1 s across every mode permutation.
// The passes live in march-trace/; this file re-exports them so callers keep one import path (#1603).
export { STREET_IN_GLASS_WGSL, VIS_PACK_WGSL, VIS_SURF_TAG_WGSL, OCTANT_SKIP, treeCommonWgsl, fineCellWgsl } from './march-trace/common.ts'
export type { TraceCodeDeps, ShaderWorldSpec } from './march-trace/common.ts'
export { glassClassWgsl, SASH_GAP_WGSL } from './march-trace/core.ts'
export { beamCode, visCode, visPodiumCode } from './march-trace/vis.ts'
export { halfGbufCode, restirOcclusionWgsl, patchVelocityCode } from './march-trace/gbuffer.ts'
export { SKY_COLUMN, RAIN_PUDDLE_WGSL } from './march-trace/sky.ts'
export { reflCode } from './march-trace/refl.ts'
export type { ReflCodeDeps } from './march-trace/refl.ts'
export { sunTraceWgsl, sunCode } from './march-trace/sun.ts'
