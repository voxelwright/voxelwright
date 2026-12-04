// HMS1 wire limits. The offline Rust codec enforces the same bounds.
export const MAX_HMS_BYTES = 750_000
export const MAX_HMS_TRIANGLES = 28_000
/** Vertex byte 19 names the authored part that owns a triangle. Parts index a
 * 32-bit per-instance visibility mask, so the codec accepts 0..=31. */
export const MAX_HERO_PART_ID = 31
export const HERO_PART_ID = Object.freeze({
  BODY: 0, FRONT_BUMPER: 1, REAR_BUMPER: 2, HOOD: 3, TAILGATE: 4,
  DOOR_FL: 5, DOOR_FR: 6, DOOR_RL: 7, DOOR_RR: 8,
  ENGINE_BAY: 9, COCKPIT: 10, GLASS_FIXED: 11, LAMPS_FRONT: 12, LAMPS_REAR: 13,
  FENDER_FL: 14, FENDER_FR: 15,
})
export const HERO_ALL_PARTS = 0xffffffff
