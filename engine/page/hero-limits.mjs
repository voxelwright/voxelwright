// HMS1 wire limits. The offline Rust codec enforces the same bounds.
// 60K tris fit u16 indices (<= 65,536 vertices); 2.0 MB covers 20-byte vertices + indices + atlas.
export const MAX_HMS_BYTES = 2_000_000
export const MAX_HMS_TRIANGLES = 60_000
/** Vertex byte 19 names the authored part that owns a triangle. Parts index a
 * 32-bit per-instance visibility mask, so the codec accepts 0..=31. */
export const MAX_HERO_PART_ID = 31
export const HERO_PART_ID = Object.freeze({
  BODY: 0, FRONT_BUMPER: 1, REAR_BUMPER: 2, HOOD: 3, TAILGATE: 4,
  DOOR_FL: 5, DOOR_FR: 6, DOOR_RL: 7, DOOR_RR: 8,
  ENGINE_BAY: 9, COCKPIT: 10, GLASS_FIXED: 11, LAMPS_FRONT: 12, LAMPS_REAR: 13,
  FENDER_FL: 14, FENDER_FR: 15,
  // Modular standalone sub-mesh slots (cockpit kit, engine bay insert, hero rims, mirrors).
  MOD_COCKPIT_DASH: 16, MOD_STEERING_WHEEL: 17, MOD_SEAT_FL: 18, MOD_SEAT_FR: 19,
  MOD_ENGINE_BAY: 20, MOD_RIM: 21, MOD_MIRROR_L: 22, MOD_MIRROR_R: 23,
})
/** First modular part id. Ids 16..=31 are standalone sub-meshes, never exterior shell. */
export const MODULAR_PART_START = 16
export const HERO_ALL_PARTS = 0xffffffff
