// Which of five shading classes a primary pixel is (WS1 §3.1, #2646): `sky`, `ground`, `wall`, `soft` or `clear`. The rule
// reads the packed surface word (`vis0.w`) and nothing else: no texture load, no walk down the tree. The class picture
// (`CLASS_VIEW` in march-shade.ts) uses it today, and tiled class shading would build its lists with the same function.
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
