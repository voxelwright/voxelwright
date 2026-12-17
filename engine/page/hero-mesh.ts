// Barrel re-export for hero-mesh modules (#1500).
export {
  HERO_INSTANCE_BYTES, HERO_SHADOW_BYTES, HERO_VIEW_BYTES, HERO_CUT_CORE,
  HERO_SOOT, patrolPulseMask, HERO_COWL_BACKING, HERO_BACKING_OFFSETS,
  HERO_GPU_FLAG_BASELINE_SUPPORTED, CRASH_FIELD_GAP,
  HERO_DEBUG_VIEWS, heroDebugMode,
  MAX_SURFACE_MASK_BYTES, MAX_SURFACE_MASK_SIDE, PHONE_SURFACE_MASK_SIDE,
  setHeroSurfaceMask, heroSurfaceMaskOn, setHeroSurfaceMaskTier,
  decodeMesh, heroLampSources, heroCrashRig, heroCrashRigsFound,
  heroWindscreenFrit, heroDoorFLHinge, heroDoorFLPivot, driverDoorOf, attachDriverGlass,
  heroOccupancyWrites, crashRigLocal, crashRigLocalOf, crashRigInput, crashGridStale,
  type HeroPlane, type ShaderDebugView, type HeroDescriptor, type HeroSurfaceMaskDescriptor,
  type HeroChart, type HeroGrid, type HeroCrop, type HeroAssetInput, type HeroLamp, type HeroWindscreenFrit, type HeroGet,
} from "./hero-mesh/format.ts"
export {
  heroSurfaceOccupancy, vertexOcclusion, encodeBackingDepth, heroBackingStep,
  heroSupportCovered, heroCropExempt, heroSkinBacking, heroBaselineOccupancy,
  markBaselineSupported, surfaceMaskLevels, loadSurfaceMask, decodeSurfaceMask,
  heroBaselineTextureCount, heroCacheStats,
  type HeroArchetypeBytes, type HeroSkinBacking,
} from "./hero-mesh/occupancy.ts"
export {
  OEM_MATERIALS_PACKED, OEM_MATERIALS, OEM_LAYER_MATERIAL_ID,
  type OemMaterialPacked, type OemMaterial,
} from "./hero-mesh/materials.ts"
export {
  HERO_CRASH_MOVE_WGSL, heroCrashMovePos, heroPickMove, HERO_SHADER, HERO_SHADOW_WGSL,
} from "./hero-mesh/shaders.ts"
export { type HeroHit } from "./hero-mesh/carve.ts"
export { HeroHeat, HEAT_OWED_FRAMES, settleHeroHeat } from "./hero-mesh/heat.ts"
export {
  GLASS_BLEND, createHeroRenderer, warmHeroShadowPipelines,
  type HeroWarmOptions,
  type HeroSkin, type HeroInstance, type HeroView, type HeroTarget, type HeroTemporal,
  type HeroFrame, type HeroShadowCaster, type HeroShadowStats, type HeroRenderer,
} from "./hero-mesh/renderer.ts"
