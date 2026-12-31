/** Full nearby traffic detail through 30 m, including low resolution phone views. */
export const NEAR_CAR_CELLS = 300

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

/** HMS1 layer bytes (vertex byte 16), in the order hero-mesh.ts's `OEM_LAYER_MATERIAL_ID` lists them. */
export const HERO_LAYER_BYTE = Object.freeze({ BODY_PAINT: 0, GLASS: 1, TRIM_MATTE: 2, CHROME_METAL: 3, LAMP: 4, CABIN_SHELL: 5, BADGE_PLATE: 6 })
export type HeroLayer = keyof typeof HERO_LAYER_BYTE
/** The largest sub-role (vertex byte 18) HMS1 accepts; `hero_format.rs` keeps the same bound. */
export const MAX_HERO_SUBROLE = 9
/**
 * Sub-roles (vertex byte 18), the one table the bake writes and the shader reads (`HERO_SUBROLE_WGSL`). A sub-role
 * means something only on its own layer (5 is a red strobe on LAMP and the roundel on BADGE_PLATE), so each layer has
 * its own names and no two of one layer share a number; 0 is a layer's plain surface. The TRIM_MATTE `BAY_*` roles
 * shade only on the engine bay's part.
 */
export const HERO_SUBROLES = Object.freeze({
  BODY_PAINT: Object.freeze({ SHUTLINE: 9 }),
  GLASS: Object.freeze({}),
  TRIM_MATTE: Object.freeze({ BAY_COVER: 1, BAY_CAP: 2, BAY_FRAME: 3, BAY_TANK: 4, FRIT: 8, GRILLE_INTAKE: 9 }),
  // Smoked dark chrome (a patrol car's exhaust tips).
  CHROME_METAL: Object.freeze({ DARK_CHROME: 2 }),
  // The car's own lamps (front left/right, rear left/right) and the livery kit's strobe lenses.
  LAMP: Object.freeze({ FL: 1, FR: 2, RL: 3, RR: 4, STROBE_RED: 5, STROBE_BLUE: 6, STROBE_AMBER: 7 }),
  CABIN_SHELL: Object.freeze({ COCKPIT_DISPLAY: 8 }),
  BADGE_PLATE: Object.freeze({ ROUNDEL: 5, PLATE_FRONT: 6, PLATE_REAR: 7 }),
})
{
  for (const [layer, roles] of Object.entries(HERO_SUBROLES)) {
    if (!Object.hasOwn(HERO_LAYER_BYTE, layer)) throw new Error(`HERO_SUBROLES layer ${layer} is no HMS1 layer`)
    const seen = new Map<number, string>()
    for (const [name, n] of Object.entries(roles)) {
      if (!Number.isInteger(n) || n < 1 || n > MAX_HERO_SUBROLE) throw new Error(`HERO_SUBROLES.${layer}.${name} is ${n} (1..${MAX_HERO_SUBROLE})`)
      if (seen.has(n)) throw new Error(`HERO_SUBROLES.${layer}.${name} and .${seen.get(n)} are both ${n}`)
      seen.set(n, name)
    }
  }
  // The shader and the atlas count on these ranges: lamps are 1..4 (`lampMask[sub - 1]`), right follows left
  // (`FL + right`), rear from RL on (`sub >= RL`), strobes after the lamps (`sub >= STROBE_RED`), the rear plate
  // after the front (`sub - PLATE_FRONT` picks its tile).
  const { LAMP: L, BADGE_PLATE: B } = HERO_SUBROLES
  if (!(L.FL === 1 && L.FR === L.FL + 1 && L.RL === L.FR + 1 && L.RR === L.RL + 1 && L.RR === 4
    && L.STROBE_RED > L.RR && L.STROBE_BLUE > L.RR && L.STROBE_AMBER > L.RR && B.PLATE_REAR === B.PLATE_FRONT + 1)) {
    throw new Error('HERO_SUBROLES breaks the lamp or plate ranges the shader counts on')
  }
}
/** The sub-role for `role` on layer byte `layer` (a reviewed mask's mark), or undefined when that layer has none. */
export function heroSubrole(layer: number, role: string): number | undefined {
  const name = Object.keys(HERO_LAYER_BYTE).find((n) => HERO_LAYER_BYTE[n as HeroLayer] === layer)
  const roles: Readonly<Record<string, number>> | undefined = name ? HERO_SUBROLES[name as HeroLayer] : undefined
  return roles && Object.hasOwn(roles, role) ? roles[role] : undefined
}
/** WGSL constants `SUB_<LAYER>_<ROLE>` for every sub-role, so the shader never writes a sub-role's number. */
export const HERO_SUBROLE_WGSL = Object.entries<Readonly<Record<string, number>>>(HERO_SUBROLES)
  .flatMap(([layer, roles]) => Object.entries(roles).map(([name, n]) => `const SUB_${layer}_${name} = ${n}u;`)).join('\n')

/**
 * The looks of a kept car's record that a page wears: its fine outside (per 4) and its cabin (per 8 or 9). The coarser
 * per-2 and per-1 levels are kept for the shelf and are never worn. The page (main.ts, street.ts, the workbench), the
 * site build and the shots pick with this, and the bake (sf/bake-mesh.mjs `assertPageDrawsLooks`) counts these looks,
 * and only these, against living.ts `lookWithin`, so the two never disagree on which cells count (#584). Here, with no
 * imports, so that Node tools can read it without loading the page.
 */
export const FINE_LOOK_PER = 4
export const isWornLook = (l: { per: number }) => l.per >= FINE_LOOK_PER
export const wornLooks = <T extends { per: number }>(looks: readonly T[]): T[] => looks.filter(isWornLook)
