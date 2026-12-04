// HMS1 wire limits. The offline Rust codec enforces the same bounds.
// 60K tris fit u16 indices (<= 65,536 vertices); 2.0 MB covers 20-byte vertices + indices + atlas.
export const MAX_HMS_BYTES = 2_000_000
export const MAX_HMS_TRIANGLES = 60_000
/** Coarse far exterior (`record.heroLod1`, #584): exterior shell only, no cabin, bay, liners, grille or rims, so
 * 8-12 rival and police cars fit a race's budget beyond `HERO_LOD1_DIST`. */
export const MAX_HERO_LOD1_TRIANGLES = 10_000
/** Square RGBA8 atlas sides (header words 20 and 24, equal). Exteriors and detail look-ups use 128; a large
 * albedo-atlas sub-mesh (#584) may use 256 for up to 16,384 2x2 blocks. `hero_format.rs` keeps the same list. */
export const HMS1_ATLAS_SIDES = Object.freeze([128, 256])
/** Vertex byte 19 names the authored part that owns a triangle. Parts index a
 * 32-bit per-instance visibility mask, so the codec accepts 0..=31. */
export const MAX_HERO_PART_ID = 31
export const HERO_PART_ID = Object.freeze({
  BODY: 0, FRONT_BUMPER: 1, REAR_BUMPER: 2, HOOD: 3, TAILGATE: 4,
  DOOR_FL: 5, DOOR_FR: 6, DOOR_RL: 7, DOOR_RR: 8,
  ENGINE_BAY: 9, COCKPIT: 10, GLASS_FIXED: 11, LAMPS_FRONT: 12, LAMPS_REAR: 13,
  FENDER_FL: 14, FENDER_FR: 15,
  // Tiny exterior bolt-ons only. Big assemblies (cockpit, engine bay, hero rim) are independent
  // `heroSubMeshes` HMS1 buffers with their own u16 vertex space, never packed into the exterior.
  BOLT_MIRROR_L: 16, BOLT_MIRROR_R: 17, BOLT_SPOILER: 18, BOLT_ROOF_RAIL_L: 19,
  BOLT_ROOF_RAIL_R: 20, BOLT_ANTENNA: 21, BOLT_EXHAUST: 22, BOLT_BADGE: 23,
})
/** First modular part id. Ids 16..=31 never belong to the exterior shell (16..=23 are bolt-ons). */
export const MODULAR_PART_START = 16
export const HERO_ALL_PARTS = 0xffffffff
/** Vertex byte 17 (`tags[1]`) flag bits. ALBEDO_ATLAS: on a sub-mesh whose every vertex carries it, the atlas
 * holds sRGB albedo + roughness instead of the exterior's detail look-up (the exterior reuses bit 1 for crease
 * vertices, so the renderer decides per mesh, never per vertex). SEAM: panel seam trim. DOUBLE_SIDED:
 * double-sided and exempt from exterior support culling (liners, rims, every sub-mesh). */
export const HERO_FLAG_ALBEDO_ATLAS = 1
export const HERO_FLAG_SEAM = 2
export const HERO_FLAG_DOUBLE_SIDED = 4
