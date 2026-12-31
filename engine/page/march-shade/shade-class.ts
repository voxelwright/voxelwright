// Which of five shading classes a primary pixel is (WS1 §3.1, #2646): `sky`, `ground`, `wall`, `soft` or `clear`. The rule
// reads the packed surface word (`vis0.w`) and nothing else: no texture load, no walk down the tree. The class picture
// (`CLASS_VIEW` in march-shade.ts) and the class pipelines' filter (`CLASS`, below) use it, and tiled class shading would build
// its lists with the same function.
// The TypeScript half gives the same answers and is what test/shade-class-census.mjs checks the GPU against.

/** 0 is kept for the shader that draws every class (the monolith): no pixel is ever of it. */
export const CLASS_ALL = 0, CLASS_SKY = 1, CLASS_GROUND = 2, CLASS_WALL = 3, CLASS_SOFT = 4, CLASS_CLEAR = 5
export const SHADE_CLASS_NAMES = ['all', 'sky', 'ground', 'wall', 'soft', 'clear'] as const

/**
 * The class of each material (`kind & 15`), in the order of `materials()` (march/materials.ts). A material is of one class
 * whatever it is built into, so a concrete wall counts as ground and a wooden door as soft.
 */
export const SHADE_CLASS_OF_STUFF: readonly number[] = [
  CLASS_WALL, // 0 nothing: no hit is made of it
  CLASS_SOFT, // 1 earth
  CLASS_SOFT, // 2 rock
  CLASS_SOFT, // 3 grass
  CLASS_SOFT, // 4 sand
  CLASS_CLEAR, // 5 water
  CLASS_GROUND, // 6 asphalt
  CLASS_GROUND, // 7 concrete: pavements and kerbs
  CLASS_WALL, // 8 brick
  CLASS_WALL, // 9 plaster
  CLASS_SOFT, // 10 wood
  CLASS_CLEAR, // 11 glass
  CLASS_WALL, // 12 steel
  CLASS_SOFT, // 13 leaves
  CLASS_WALL, // 14 roofing
  CLASS_WALL, // 15 lamps and signs
]

/** The class picture's colours: every channel 0 or 1, which every colour target stores exactly. */
export const SHADE_CLASS_COLOURS: readonly (readonly [number, number, number])[] = [
  [1, 0, 1], [0, 0, 1], [0, 1, 0], [1, 0, 0], [1, 1, 0], [0, 1, 1],
]

/** A pane looked through is shaded even with sky behind it, so it comes before the miss. */
export function shadeClassOf(packed: number, hitT: number, hasPane: boolean): number {
  const hit = ((packed >>> 23) & 1) !== 0 && hitT >= 0
  return hasPane ? CLASS_CLEAR : hit ? SHADE_CLASS_OF_STUFF[packed & 15] : CLASS_SKY
}

/** Eight materials' classes in one word, four bits each. */
const classWord = (from: number) => `0x${SHADE_CLASS_OF_STUFF.slice(from, from + 8).reduceRight((word, c) => word * 16 + c, 0).toString(16)}u`
const SHADE_CLASS_LO = classWord(0), SHADE_CLASS_HI = classWord(8)
const COLOURS = SHADE_CLASS_COLOURS.map((c) => `vec3f(${c.map((v) => v.toFixed(1)).join(', ')})`).join(', ')

export const SHADE_CLASS_WGSL = /* wgsl */ `
const CLASS_ALL = 0u;
const CLASS_SKY = 1u;
const CLASS_GROUND = 2u;
const CLASS_WALL = 3u;
const CLASS_SOFT = 4u;
const CLASS_CLEAR = 5u;
const SHADE_CLASS_LO = ${SHADE_CLASS_LO};
const SHADE_CLASS_HI = ${SHADE_CLASS_HI};
const SHADE_CLASS_COLOUR = array<vec3f, 6>(${COLOURS});
fn shadeClassOf(packed: u32, hitT: f32, hasPane: bool) -> u32 {
  let stuff = packed & 15u;
  let solid = (select(SHADE_CLASS_LO, SHADE_CLASS_HI, stuff >= 8u) >> (4u * (stuff & 7u))) & 15u;
  let hit = ((packed >> 23u) & 1u) != 0u && hitT >= 0.0;
  return select(select(CLASS_SKY, solid, hit), CLASS_CLEAR, hasPane);
}
`

/**
 * The parts of the shade that only some classes need (WS1 slice S6). Each is an `override` worked out from `CLASS`, so a
 * class pipeline compiles the others out, and all of them are true in the monolith.
 *
 * `keeps` is the split the plan asks for. `reached` lists the classes left out of it whose own pixels can still get to the
 * part: a sandy path takes footprints, a concrete tower has lit windows, and anything at all may stand behind a pane. A
 * class pipeline without them is cheaper than an honest one and draws those pixels wrong. `CLASS_EXACT` puts them back.
 * A class in neither list can't reach the part.
 */
export const SHADE_CLASS_GATES = {
  /** Asphalt, pavements and kerbs: their fits, painted marks, coating and wet film. */
  HAS_ROAD: { keeps: [CLASS_GROUND], reached: [CLASS_CLEAR] },
  /** The steps ground climbs in, lit as a slope. */
  HAS_TREADS: { keeps: [CLASS_GROUND, CLASS_SOFT], reached: [CLASS_CLEAR] },
  /** Brick, plaster and stone cladding, and light through an awning. */
  HAS_MASONRY: { keeps: [CLASS_WALL], reached: [CLASS_CLEAR] },
  /** Hillsides, lawns, leaves and boards. */
  HAS_SOFT: { keeps: [CLASS_SOFT], reached: [CLASS_CLEAR] },
  /** A surveyed wall's cladding of any material, and the steps of a far one. */
  HAS_OPAQUE: { keeps: [CLASS_GROUND, CLASS_WALL, CLASS_SOFT], reached: [CLASS_CLEAR] },
  /** Water, glass, and the pane a pixel is seen through. */
  HAS_CLEAR: { keeps: [CLASS_CLEAR], reached: [] },
  /** Tyre marks and footprints. */
  HAS_TRAILS: { keeps: [CLASS_GROUND], reached: [CLASS_WALL, CLASS_SOFT, CLASS_CLEAR] },
  /** Puddles, their ripples and the mirror of a wet floor. */
  HAS_PUDDLES: { keeps: [CLASS_GROUND, CLASS_SOFT, CLASS_CLEAR], reached: [CLASS_WALL] },
  /** Lit letters and what they light, and the windows of far fronts by night. */
  HAS_NIGHT_FRONT: { keeps: [CLASS_WALL, CLASS_CLEAR], reached: [CLASS_GROUND, CLASS_SOFT] },
} as const satisfies Record<string, { keeps: readonly number[]; reached: readonly number[] }>

const isAnyOf = (classes: readonly number[]) => classes.map((c) => `CLASS == CLASS_${SHADE_CLASS_NAMES[c]!.toUpperCase()}`).join(' || ')

/** Needs SHADE_CLASS_WGSL and the `CLASS` and `CLASS_EXACT` lines of march-shade.ts. */
export const SHADE_CLASS_GATES_WGSL = [
  ...Object.entries(SHADE_CLASS_GATES).map(([name, { keeps, reached }]) =>
    `override ${name}: bool = ${isAnyOf([CLASS_ALL, ...keeps])}${reached.length ? ` || (CLASS_EXACT && (${isAnyOf(reached)}))` : ''};`),
  // Single-hit opaque/coated window glass (`stuff == 11u`, `!hasPane`), water (`stuff == 5u`, `!hasPane`), and
  // surveyed-wall cladding (`stuff == 7u/10u`) decoupled from multi-pane `HAS_CLEAR` and road/soft gates (#2855).
  `override HAS_GLASS: bool = HAS_CLEAR;`,
  `override HAS_WATER: bool = HAS_CLEAR;`,
  `override HAS_SURVEYED: bool = CLASS == CLASS_ALL || (CLASS_EXACT && CLASS == CLASS_CLEAR);`,
].join('\n')

/**
 * What a class pipeline adds to the shade's `constants`: every class is made from the one shader module. Nothing for the
 * monolith, whose pipelines are described as they were before there were classes.
 */
export function shadeClassConstants(cls: number): Record<string, number> {
  if (!SHADE_CLASS_NAMES[cls]) throw new RangeError(`${cls} is no shading class`)
  return cls === CLASS_ALL ? {} : { CLASS: cls }
}

/**
 * Fragment specialization constants for a disjoint 16x16 tiled class bucket (`0..5`, WS1 slice S7a, #2646, #2855):
 * - bucket `0`: mixed/multi-pane monolith (`CLASS = 0`),
 * - buckets `1, 2, 4`: pure sky / ground / soft with `CLASS_EXACT = 1`, `CLASS_CHECK_DISCARD = 0`,
 * - bucket `3`: wall, `wall + surveyed`, single-hit glass, or single-hit water (`CLASS = CLASS_WALL`, `HAS_GLASS = 1`, `HAS_SURVEYED = 1`, `HAS_WATER = 1`),
 * - bucket `5`: pure surveyed walls (`TILE_SURVEYED = 1` -> compile-time `onWall = true`, `HAS_GLASS = 1`, `HAS_SURVEYED = 1`, `HAS_TRAILS = 0`, `HAS_PUDDLES = 0`).
 */
export function shadeTiledClassConstants(bucket: number): Record<string, number> {
  if (!Number.isInteger(bucket) || bucket < 0 || bucket >= 6) {
    throw new RangeError(`${bucket} is no tiled shading bucket`)
  }
  if (bucket === CLASS_ALL) return { CLASS: CLASS_ALL, CLASS_EXACT: 0, CLASS_CHECK_DISCARD: 0 }
  if (bucket === CLASS_WALL) return { CLASS: CLASS_WALL, CLASS_EXACT: 1, CLASS_CHECK_DISCARD: 0, HAS_GLASS: 1, HAS_SURVEYED: 1, HAS_WATER: 1 }
  if (bucket === 5) return { CLASS: CLASS_WALL, CLASS_EXACT: 1, CLASS_CHECK_DISCARD: 0, TILE_SURVEYED: 1, HAS_GLASS: 1, HAS_SURVEYED: 1, HAS_TRAILS: 0, HAS_PUDDLES: 0 }
  return { CLASS: bucket, CLASS_EXACT: 1, CLASS_CHECK_DISCARD: 0 }
}
