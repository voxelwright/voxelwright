// Vehicle-agnostic glTF 2.0 PBR WGSL shader exports for sculpted cars (#2162, #2163).
// Composed deterministically from modular Wave 1–3 PBR/damage hook files via `vehicle-pbr-compose.ts`.
// Zero per-car shaders and zero vehicle-specific coordinates or constants live here.
import {
  composeSculptedCarShaders,
  SCULPTED_BINDINGS,
  SCULPTED_MATERIAL_WGSL,
  SCULPTED_POSE_WGSL,
} from './vehicle-pbr-compose.ts'

export { SCULPTED_BINDINGS, SCULPTED_MATERIAL_WGSL, SCULPTED_POSE_WGSL }

const composed = composeSculptedCarShaders()

export const SCULPTED_CAR_COLOR_WGSL = composed.color
export const SCULPTED_CAR_SHADOW_WGSL = composed.shadow
