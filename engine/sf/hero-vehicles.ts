// The hero vehicles (#584): the one table of what each curve-sliced car is, read by everything that bakes, serves,
// drives or checks one. Model new cars directly in Blender (engine/factory/sculpt/). Existing records refer to a cut spec (sf/cars/<id>-cuts.mjs), its
// reviewed masks (sf/masks/<id>/), its source GLB and its reference pack. Every other table a hero used to need a
// line in reads this one: the cut specs and modular packs (sf/hero-bake.mjs), the cabin colours (sf/cabin.ts
// `CABINS`), the drawn wheels (sf/bake-mesh.mjs `WHEEL_PRESETS`), the paints (sf/paints.ts), the handling
// (sf/fleet.ts `HANDLING`), the kept library's lines (sf/cars.ts `heroKeptLines`) and the workbench's suites and
// crops (sf/workbench-suites.ts). A registered car missing a required field throws here, at load, naming the car
// and the field. Importing it loads no wasm.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { specFaults, wheelLook } from '../page/wheel-spec.ts'
import { cabinKind as k, grey, hue } from './cabin-kinds.ts'
import { CITY_SHOTS, PODIUM_SHOTS, TRACKB_SHOTS } from './workbench-shots.ts'
import type { WheelLook } from '../page/living/types.ts'
import type { HeroLamps, HeroPose, HeroSeals, HeroVehicle, ShotCrop, WorkbenchShot } from './shapes.ts'

// The `as readonly WorkbenchShot[]` below: workbench-shots.ts freezes its shots through `map(Object.freeze)`, which
// gives `unknown`. They can go when that file says what its lists are.

const BENCH = join(homedir(), '.village', 'engine', 'asset-bench')

/**
 * The A-pillar / door-card / sill seals the cabin tucks behind the dash endcaps on each side, so the driver camera
 * never sees a street slit (sf/hero-cabin.mjs): five columns from the front back, each its top `[x, y, dz]` and its
 * foot, in fine cells of the rest grid, `dz` the distance out from the centreline (mirrored to both sides). They
 * stand at least 2.8 fine cells inside the door skin.
 */
const RICHTER_SEALS = Object.freeze<HeroSeals>({
  top: [[130.0, 45.2, 24.5], [125.0, 45.2, 29.2], [115.0, 44.8, 31.6], [98.0, 44.4, 32.0], [80.0, 44.2, 32.0]],
  foot: [[129.0, 33.0, 24.5], [124.0, 33.0, 29.0], [114.5, 33.0, 31.4], [98.0, 33.0, 31.8], [80.0, 33.0, 31.8]],
})

/** The Richter K3's 4x crops (`ROI_REF_SIZE` 1280 x 720), by shot name. */
const RICHTER_CROPS = {
  'city-day-3q': [{ roi: 'day-bumper', x: 640, y: 440, w: 180, h: 110, scale: 4 }],
  'podium-white-front': [
    { roi: 'front-bumper', x: 335, y: 335, w: 610, h: 285, scale: 4 },
    { roi: 'headlight-l', x: 345, y: 350, w: 155, h: 105, scale: 4 },
    { roi: 'grille', x: 475, y: 375, w: 330, h: 130, scale: 4 },
  ],
  'podium-headlight': [
    { roi: 'headlight-l-3q', x: 470, y: 295, w: 175, h: 90, scale: 4 },
  ],
  'podium-wheel': [{ roi: 'wheel-corner', x: 620, y: 340, w: 260, h: 170, scale: 4 }],
  'podium-white-side': [{ roi: 'side-paint', x: 340, y: 270, w: 600, h: 220, scale: 4 }],
  'podium-white-rear': [
    { roi: 'rear-paint', x: 380, y: 200, w: 520, h: 320, scale: 4 },
    { roi: 'taillight-l', x: 295, y: 290, w: 210, h: 105, scale: 4 },
  ],
  'podium-neon-rear': [{ roi: 'neon-glass', x: 760, y: 170, w: 200, h: 140, scale: 4 }],
  'driver-seat': [
    { roi: 'seat-left', x: 0, y: 120, w: 240, h: 260, scale: 4 },
    { roi: 'seat-wheel', x: 180, y: 310, w: 460, h: 410, scale: 4 },
    { roi: 'seat-right', x: 1020, y: 380, w: 260, h: 340, scale: 4 },
  ],
  'podium-badge-front': [{ roi: 'badge-front', x: 480, y: 200, w: 320, h: 320, scale: 4 }],
  'podium-badge-rear': [{ roi: 'badge-rear', x: 480, y: 200, w: 320, h: 320, scale: 4 }],
  'city-night-front': [{ roi: 'night-road', x: 240, y: 320, w: 800, h: 360, scale: 4 }],
  'trackb-crashed-fl': [{ roi: 'b-crash', x: 360, y: 220, w: 560, h: 320, scale: 4 }],
  'trackb-sliced-engine': [{ roi: 'b-slice', x: 340, y: 210, w: 600, h: 320, scale: 4 }],
  'trackb-wreck-front': [{ roi: 'b-wfront', x: 180, y: 210, w: 920, h: 420, scale: 4 }],
  'trackb-wreck-rear': [{ roi: 'b-wrear', x: 220, y: 210, w: 860, h: 420, scale: 4 }],
}

/** The Caliber Interceptor in its Bay Highway Patrol livery (variant `patrol`, light bar and strobes on). */
const PATROL_LIVERY_SHOTS: WorkbenchShot[] = [
  { name: 'patrol-livery-3q', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'three-quarter', variant: 'patrol' },
  { name: 'patrol-livery-front', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'front', variant: 'patrol' },
  { name: 'patrol-livery-rear', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'rear', variant: 'patrol' },
  { name: 'patrol-livery-side', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'side', variant: 'patrol' },
  { name: 'patrol-city-noon', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'pristine', preset: 'three-quarter', variant: 'patrol' },
  // Both colours of the strobes lit, one frame each (#584): the strobe gate reads these two.
  { name: 'patrol-night-front', env: 'city', scenario: 'night-front', preset: 'night-front', variant: 'patrol', strobe: 'red' },
  { name: 'patrol-night-front-blue', env: 'city', scenario: 'night-front', preset: 'night-front', variant: 'patrol', strobe: 'blue' },
]
/** A car in civilian gloss black on the podium, where dented-looking reflections show first (#584 B2). */
const blackShots = (): WorkbenchShot[] => ['3q', 'front', 'rear', 'side'].map((view) => ({
  ...(PODIUM_SHOTS as readonly WorkbenchShot[]).find((s) => s.name === `podium-white-${view}`)!, name: `podium-black-${view}`, variant: 'black',
}))
const PATROL_BLACK_SHOTS = blackShots()
/**
 * The Interceptor's own 4x crops, read off its frames (car2-patrol-109be2bb, 1280 x 720): the long low coupe frames
 * differently from the Richter, whose wheel-corner box showed its splitter and neon-glass box its spoiler. The livery
 * views frame as the white ones, so they take the same boxes under a `livery-` name, plus the light bar and door.
 */
const PATROL_WHITE_CROPS = {
  'podium-white-front': [
    { roi: 'front-bumper', x: 330, y: 355, w: 620, h: 250, scale: 4 },
    { roi: 'headlight-l', x: 350, y: 345, w: 160, h: 80, scale: 4 },
    { roi: 'grille', x: 440, y: 380, w: 420, h: 180, scale: 4 },
  ],
  'podium-white-side': [{ roi: 'side-paint', x: 330, y: 255, w: 520, h: 220, scale: 4 }],
  'podium-white-rear': [
    { roi: 'rear-paint', x: 300, y: 230, w: 690, h: 300, scale: 4 },
    { roi: 'taillight-l', x: 295, y: 275, w: 200, h: 80, scale: 4 },
  ],
}
const livery = (crops: ShotCrop[]) => crops.map((c) => ({ ...c, roi: `livery-${c.roi}` }))
const PATROL_CROPS = {
  ...PATROL_WHITE_CROPS,
  'podium-headlight': [{ roi: 'headlight-l-3q', x: 470, y: 295, w: 175, h: 70, scale: 4 }],
  'podium-wheel': [{ roi: 'wheel-corner', x: 420, y: 190, w: 260, h: 240, scale: 4 }],
  'podium-neon-rear': [{ roi: 'neon-glass', x: 430, y: 185, w: 220, h: 110, scale: 4 }],
  'city-day-3q': [{ roi: 'day-bumper', x: 760, y: 340, w: 320, h: 200, scale: 4 }],
  'patrol-livery-front': [...livery(PATROL_WHITE_CROPS['podium-white-front']), { roi: 'livery-lightbar', x: 430, y: 150, w: 420, h: 120, scale: 4 }],
  'patrol-livery-rear': livery(PATROL_WHITE_CROPS['podium-white-rear']),
  'patrol-livery-side': [...livery(PATROL_WHITE_CROPS['podium-white-side']), { roi: 'livery-door', x: 420, y: 230, w: 420, h: 260, scale: 4 }],
}
/**
 * The Steiner's own 4x crops (1280 x 720): the patrol's boxes moved onto its high wing lamps and three-opening front
 * bumper, checked against its first steiner-all frames.
 */
const STEINER_CROPS = {
  'podium-white-front': [
    { roi: 'front-bumper', x: 330, y: 360, w: 620, h: 220, scale: 4 },
    { roi: 'headlight-l', x: 330, y: 285, w: 180, h: 120, scale: 4 },
    { roi: 'grille', x: 400, y: 410, w: 480, h: 130, scale: 4 },
  ],
  'podium-white-side': [{ roi: 'side-paint', x: 330, y: 255, w: 560, h: 220, scale: 4 }],
  'podium-white-rear': [
    { roi: 'rear-paint', x: 300, y: 230, w: 690, h: 300, scale: 4 },
    { roi: 'taillight-l', x: 300, y: 300, w: 240, h: 80, scale: 4 },
  ],
  'podium-headlight': [{ roi: 'headlight-l-3q', x: 470, y: 280, w: 200, h: 110, scale: 4 }],
  'podium-wheel': [{ roi: 'wheel-corner', x: 420, y: 190, w: 260, h: 240, scale: 4 }],
}

/** The Pious's 4x crops (1280 x 720), read off its first pious-all frames: the blade headlamps, the low intake, the lower doors' crease. */
const PIOUS_CROPS = {
  'podium-white-front': [
    { roi: 'front-bumper', x: 360, y: 440, w: 570, h: 160, scale: 4 },
    { roi: 'headlight-l', x: 360, y: 330, w: 200, h: 100, scale: 4 },
    { roi: 'grille', x: 430, y: 500, w: 440, h: 90, scale: 4 },
  ],
  'podium-white-side': [{ roi: 'side-paint', x: 300, y: 300, w: 560, h: 190, scale: 4 }],
  'podium-white-rear': [
    { roi: 'rear-paint', x: 330, y: 220, w: 620, h: 340, scale: 4 },
    { roi: 'taillight-l', x: 350, y: 250, w: 280, h: 60, scale: 4 },
  ],
  'podium-headlight': [{ roi: 'headlight-l-3q', x: 490, y: 270, w: 160, h: 100, scale: 4 }],
  'podium-wheel': [{ roi: 'wheel-corner', x: 450, y: 190, w: 280, h: 260, scale: 4 }],
}

/** The Rove's 4x crops (1280 x 720), read off its first rove-all frames: both headlamps' corner, the grille and skid plate, the doors and sill. */
const ROVE_CROPS = {
  'podium-white-front': [
    { roi: 'front-bumper', x: 350, y: 380, w: 580, h: 230, scale: 4 },
    { roi: 'headlight-l', x: 360, y: 310, w: 200, h: 100, scale: 4 },
    { roi: 'grille', x: 440, y: 385, w: 400, h: 95, scale: 4 },
  ],
  'podium-white-side': [{ roi: 'side-paint', x: 280, y: 250, w: 560, h: 220, scale: 4 }],
  'podium-white-rear': [
    { roi: 'rear-paint', x: 290, y: 220, w: 700, h: 340, scale: 4 },
    { roi: 'taillight-l', x: 290, y: 225, w: 200, h: 85, scale: 4 },
  ],
  'podium-headlight': [{ roi: 'headlight-l-3q', x: 440, y: 250, w: 160, h: 100, scale: 4 }],
  'podium-wheel': [{ roi: 'wheel-corner', x: 430, y: 230, w: 240, h: 240, scale: 4 }],
}

/** The Toro Furia's 4x crops (`ROI_REF_SIZE` 1280 x 720), read off its first frames (2026-12-05). */
const FURIA_CROPS = {
  'podium-white-front': [
    { roi: 'front-bumper', x: 315, y: 430, w: 640, h: 170, scale: 4 },
    { roi: 'headlight-l', x: 320, y: 440, w: 150, h: 90, scale: 4 },
    { roi: 'grille', x: 430, y: 495, w: 420, h: 90, scale: 4 },
  ],
  'podium-white-side': [{ roi: 'side-paint', x: 460, y: 270, w: 440, h: 190, scale: 4 }],
  'podium-white-rear': [
    { roi: 'rear-paint', x: 255, y: 195, w: 750, h: 330, scale: 4 },
    { roi: 'taillight-l', x: 280, y: 275, w: 160, h: 85, scale: 4 },
  ],
  'podium-headlight': [{ roi: 'headlight-l-3q', x: 540, y: 355, w: 140, h: 75, scale: 4 }],
  'podium-wheel': [{ roi: 'wheel-corner', x: 490, y: 190, w: 240, h: 220, scale: 4 }],
}

/** The Marconi Polygon's 4x crops (1280 x 720): the full dark lower bumper and honeycomb intake below the light strip. */
const POLYGON_CROPS = {
  ...STEINER_CROPS,
  'podium-white-front': [
    { roi: 'front-bumper', x: 310, y: 430, w: 660, h: 160, scale: 4 },
    { roi: 'headlight-l', x: 315, y: 440, w: 190, h: 80, scale: 4 },
    { roi: 'grille', x: 340, y: 470, w: 600, h: 110, scale: 4 },
  ],
}

/** A car's civilian frames: the podium shots (less the badge close-ups on a car with no badges) and the noon city shot, in `paint`. */
const civilian = (paint: string, { badges = true }: { badges?: boolean } = {}): WorkbenchShot[] => [
  ...(PODIUM_SHOTS as readonly WorkbenchShot[]).filter((s) => badges || !s.name.startsWith('podium-badge')),
  (CITY_SHOTS as readonly WorkbenchShot[]).find((s) => s.name === 'city-day-3q')!,
].map((s) => ({ ...s, variant: paint }))

/**
 * One hero. Required (`REQUIRED`): `id`, `name`; `pose` (what `bakeGlbToCar` poses the source with and the reviewed
 * mask's `projection.pose` is bound to); `cuts` (its cut spec, `(landmarks) => spec`); `cabin` (`look`, the colours
 * cabin.ts lays its voxel cabin in; `panes`, the glass sockets the hero cabin returns; `dPillarBaffles`; `seals`, see
 * `RICHTER_SEALS`; optional `windscreenApron`, false to keep a raked windscreen's side returns out of the side
 * view); `wheels` (its wheel spec, page/wheel-spec.ts: tyre sizes, kinds, rims and finishes per axle, from which its
 * drawn wheels, `heroWheels` and foot reach derive); `handling` (its motor, sf/fleet.ts's form);
 * `colours` (its variants); `glbs` (file names `sf/cars.ts --baked <dir>` looks for); `glb` (the workbench's default
 * source); `refs` (the reference pack whose `manifest.json` `--refs` compares against); `workbench` (`suites`, built-in
 * suite name to shots, and `crops`, shot name to 4x crop boxes at `ROI_REF_SIZE`).
 * Optional: `shelf` (its kept shelf record, else it is baked only from its GLB and left out where `--baked` has
 * none), `modules` (its modular GLB pack), `paints` (its own paint names, each to the colour its voxel looks take),
 * `tail`, `powertrain`, `badges` (false: none), `panoramicRoof`, `bakeHandlingTraits` (false: its bake keeps no sport
 * or heavy trait), `sourceFix` (`from`, the generated GLB, and the `erase` boxes and `fair` options
 * `source-fair.ts --id <id>` turns it into `glb` with), `lamps` (the drawn lamp signature, `HERO_LAMP_STYLES`; left
 * out, `DEFAULT_HERO_LAMPS`), `parts` (what the reference has that the bake must still show, `HERO_PART_LAYERS`: a
 * list of `{ name, layer, minArea, side?, zone? }` the parts output gate `sf/gates/parts.ts` looks for; left out, the
 * gate is `unmeasured` for the car).
 */
/**
 * The lamp signatures hero-mesh.ts draws inside a car's lenses (#584), by shape: `head` the headlamp's light guides
 * (`blade`: two angular L blades round twin projectors; `ring`: a round lamp's four light-guide points round one
 * projector, inside a bright ring; `strip`: one projector over a light-guide strip along the lens's lower edge that
 * turns up at its outer end), `brow` an amber strip across its top, `aux` the colour of the other front lamp lenses
 * (bumper and intake strips, side markers: `white` daytime-running guides, `amber` indicators), and `tail` the tail
 * lamp's guides (`pincer`: two raised blades and their outer return; `rings`: two rounded loops side by side; `bar`:
 * one guide along the lens's middle).
 */
export const HERO_LAMP_STYLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  head: Object.freeze(['blade', 'ring', 'strip']),
  aux: Object.freeze(['white', 'amber']),
  tail: Object.freeze(['pincer', 'rings', 'bar']),
})
/**
 * The layers a registry `parts` entry may name: the HMS1 layers `sf/gates/shell.ts` `LAYER_NAME` lists, by name. A part
 * is `{ name, layer, minArea, side?, zone? }`: `minArea` square cells (fine cells, 2.5 cm each on a 4.6 m car) of that
 * layer seen from the side inside `zone`, on `side` ('left' or 'right', else each of the two); `zone` is `{ x, y, z }`,
 * each a `[from, to]` share of the shell: `x` of its length from the rear, `y` of its height from the sill, `z` of the
 * half width from the mid plane (default `[0.6, 1]`, the outer wall). Trim is seen through the paint/trim surface mask,
 * which draws a rocker's black strip on paint triangles. `minArea` is half the reference's own area.
 */
export const HERO_PART_LAYERS = Object.freeze(['paint', 'glass', 'trim', 'chrome', 'lamp', 'badge'])

/** A car with no `lamps`: plain shapes that suit most lenses, white running lights, no brow. */
export const DEFAULT_HERO_LAMPS: Readonly<HeroLamps> = Object.freeze({ head: 'strip', brow: false, aux: 'white', tail: 'bar' })

/** Hero `id`'s lamp signature (`record.heroLamps`): its entry's `lamps` over `DEFAULT_HERO_LAMPS`, or null for no hero. */
export function heroLamps(id: string): HeroLamps | null {
  const h = heroVehicle(id)
  return h ? { ...DEFAULT_HERO_LAMPS, ...h.lamps } : null
}

const HEROES: Record<string, HeroVehicle> = {
  suv: {
    id: 'suv',
    name: 'Richter K3',
    pose: { long: 184, pad: 2, fitTall: 0.357, fitWide: 0.4013, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 },
    // Rich dark-anthracite leather, a sculpted dash with a brushed silver strip, an instrument binnacle behind a
    // three-spoke sport wheel (the high-res roundel on its hub in carplay.ts), and a widescreen dash display.
    cabin: {
      look: {
        seat: k(grey(11)), bolster: k(grey(12)), seam: k(grey(8)), base: k(grey(12)),
        dashTop: k(grey(13)), dashFace: k(grey(12)), strip: k(grey(6)), slot: k(grey(14)), lower: k(grey(13)),
        card: k(grey(13)), cap: k(grey(14)), insert: k(grey(12)), armrest: k(grey(13)), floor: k(grey(13)),
        rim: k(grey(14)), spoke: k(grey(11)), hub: k(grey(13)), accent: k(grey(6)),
        screen: 'richter', spokes: 'three', headrest: 'apart',
      },
      panes: 8,
      dPillarBaffles: true,
      seals: RICHTER_SEALS,
    },
    // Bright machined double-spoke Y wheels with cobalt calipers and crimson centre caps.
    // Real car (the references, a mid-size performance SUV; the model is `oem.car`) on 20 in staggered performance
    // tyres, 245/45R20 and 275/40R20 (the maker's spec); its side reference reads .333 (sf/gates/tyres.ts), the front tyre .334. Both fit the
    // split's arches (+3.8%, wheel-fit.ts). Offsets nominal.
    wheels: {
      wheelId: 'richter_k3',
      front: { tyre: '245/45R20', kind: 'performance', rim: 'split-5', finish: 'machined-silver', offset: 27 },
      rear: { tyre: '275/40R20', kind: 'performance', rim: 'split-5', finish: 'machined-silver', offset: 43 },
      caliper: [0.05, 0.20, 0.58], cap: [0.58, 0.12, 0.16],
      oem: { car: 'BMW X3 M40i (G01 LCI)', front: '245/45R20', rear: '275/40R20', source: 'https://www.goodyear.com/en-us/vehicles/BMW/X3/2023/M40i (also michelinman.com 2022 X3 M40i, original equipment 245/45R20 + 275/40R20); photos: web/g01-lci-m40i-3q.jpg, the 20 in staggered M40i fitment' },
    },
    // Twin angular blades and an amber brow; its corner lenses are indicators; the raised pincer tail lamps.
    lamps: { head: 'blade', brow: true, aux: 'amber', tail: 'pincer' },
    // Its reference's black sill (richter-refs/generated/side-profile-studio.jpg, 6.5 px a cell): 4,960 near-black pixels in
    // the zone between the axles' 360 x 22 px box, 117 square cells; half of it is the floor.
    parts: [{ name: 'sill', layer: 'trim', minArea: 58, zone: { x: [0.32, 0.62], y: [0, 0.17] } }],
    // A confident, high-grip hill climber (151 km/h).
    handling: { power: 96, top: 420, grip: 1.48, steer: 0.54, tough: 460, sport: 0.15, heavy: 0.25, mass: 2250 },
    // Its baked motor has carried no sport or heavy trait since #262 (only its shelf build does); kept so.
    bakeHandlingTraits: false,
    panoramicRoof: false,
    tail: 'loop',
    colours: ['white', 'black', 'green', 'beige', 'navy', 'red'],
    shelf: '3fa7e950af55009f59480a4c.json',
    glbs: ['richter-k3-lci.glb', 'richter-k3.glb', 'suv.glb', 'bmw-views2-colour.glb', 'bmw-views2.glb'],
    glb: join(BENCH, 'richter-k3-v2', 'out', 'richter-k3-lci.glb'),
    refs: join(BENCH, 'richter-refs'),
    workbench: {
      suites: {
        'richter-podium': PODIUM_SHOTS as readonly WorkbenchShot[],
        'richter-city': CITY_SHOTS as readonly WorkbenchShot[],
        'richter-trackb': TRACKB_SHOTS as readonly WorkbenchShot[],
        'richter-all': [...(PODIUM_SHOTS as readonly WorkbenchShot[]), ...(CITY_SHOTS as readonly WorkbenchShot[]), ...(TRACKB_SHOTS as readonly WorkbenchShot[])],
      },
      crops: RICHTER_CROPS,
    },
  },
  // Car #2: the Caliber Interceptor, a two-door V8 muscle coupe, by default in Bay Highway Patrol black-and-white.
  patrol: {
    id: 'patrol',
    name: 'Caliber Interceptor',
    pose: { long: 191, pad: 2, fitTall: 0.282, fitWide: 0.397, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 },
    // An all-black patrol cockpit, charcoal cloth seats with darker bolsters, a matte dash with a dark-red strip, the
    // Richter-style wide screen and a three-spoke wheel, one-piece sport headrests.
    cabin: {
      look: {
        seat: k(grey(12)), bolster: k(grey(13)), seam: k(grey(10)), base: k(grey(13)),
        dashTop: k(grey(14)), dashFace: k(grey(13)), strip: k(hue(0, 6)), slot: k(grey(14)), lower: k(grey(14)),
        card: k(grey(13)), cap: k(grey(14)), insert: k(grey(12)), armrest: k(grey(13)), floor: k(grey(14)),
        rim: k(grey(14)), spoke: k(grey(12)), hub: k(grey(13)), accent: k(grey(8)),
        screen: 'richter', spokes: 'three', headrest: 'one-piece',
      },
      // A coupe's four panes (windscreen, backlight, two door glasses); its roof needs none of the Richter's
      // D-pillar baffles, and its seals stand 7.2 cells lower, under the 39-cell beltline, so they never show
      // through the door glass.
      panes: 4,
      dPillarBaffles: false,
      seals: {
        top: [[130.0, 38.0, 24.5], [125.0, 38.0, 29.2], [115.0, 37.6, 31.6], [98.0, 37.2, 32.0], [80.0, 37.0, 32.0]],
        foot: [[129.0, 25.8, 24.5], [124.0, 25.8, 29.0], [114.5, 25.8, 31.4], [98.0, 25.8, 31.8], [80.0, 25.8, 31.8]],
      },
    },
    // Split five-spoke Y wheels in satin black paint over red calipers.
    // Real car: a front-engine V8 muscle coupe (track package, facelift; the model is `oem.car`), read off the source's
    // own views: the large black front splitter, the black rear spoiler with end flags, black split-spoke 20 in wheels
    // over red calipers. Its factory tyres are 285/30R20 front and 305/30R20 rear; the fit below says whether the arches
    // clear them (wheel-fit.ts patrol). Offsets nominal. (The photos/ were of a rival muscle coupe, the wrong car; an
    // earlier pass took their 255/40R19 and 275/40R19, which are not this car's.)
    wheels: {
      wheelId: 'caliber_hawk',
      front: { tyre: '285/30R20', kind: 'performance', rim: 'split-5', finish: 'satin-black', offset: 23 },
      rear: { tyre: '305/30R20', kind: 'performance', rim: 'split-5', finish: 'satin-black', offset: 43 },
      caliper: [0.66, 0.07, 0.05], cap: [0.030, 0.031, 0.034],
      oem: { car: 'Chevrolet Camaro SS 1LE (2019-, facelift)', front: '285/30R20', rear: '305/30R20', source: 'https://www.goodyear.com/en-us/vehicles/Chevrolet/Camaro/2019/SS-with-1LE-Package (SS with 1LE Package: front 285/30R20, rear 305/30R20; tiresize.com 2019 SS 1LE Track Package agrees)' },
    },
    // A slim lamp with its guide along the lower edge; white running hooks in the bumper; twin-ring tail lamps.
    lamps: { head: 'strip', brow: false, aux: 'white', tail: 'rings' },
    // From its reference (ref-left.jpg, 5.86 px a cell): the tall red reflector on each rear flank, 182 red pixels, 5.3
    // square cells (the baked one is a 1.7 cell dot on one side only); half of it is the floor. The m10 sill is not listed:
    // the reference's skirt is a pale body-colour moulding with a shadowed underside (157 near-black pixels, 4.6 cells), not
    // a black strip, so presence of "black trim" is not what the reference shows.
    parts: [{ name: 'rear side marker', layer: 'lamp', minArea: 2.6, zone: { x: [0.06, 0.22], y: [0.1, 0.45], z: [0.9, 1] } }],
    // A rear-drive V8 pursuit coupe: the fastest, a touch heavier (216 km/h).
    handling: { power: 150, top: 600, grip: 1.30, steer: 0.58, tough: 460, sport: 0.85, heavy: 0.10, mass: 1780 },
    panoramicRoof: false,
    powertrain: 'combustion',
    badges: false,
    // The Bay Highway Patrol livery's own black (the hero draws its white doors and roof; voxel looks stay black).
    paints: { patrol: 'black' },
    colours: ['patrol', 'black', 'white', 'red', 'blue', 'silver'],
    glbs: ['patrol-v1-fair.glb', 'patrol.glb'],
    glb: join(BENCH, 'patrol-v1', 'out', 'patrol-v1-fair.glb'),
    // `glb` is made from the Tripo split by `node engine/sf/source-fair.ts --id patrol`: paint normals faired (the
    // source's crumple read as dented bodywork on black) and the second door handle the generator put under each
    // mirror, at the hinge end, flattened and painted over. Boxes are posed fine cells, mirrored across mid z.
    sourceFix: {
      from: join(BENCH, 'patrol-v1', 'out', 'patrol-v1-split.glb'),
      erase: [[112.5, 125, 31.3, 35.8, 70, 79, true]],
    },
    refs: join(BENCH, 'patrol-refs'),
    workbench: {
      suites: {
        'patrol-livery': PATROL_LIVERY_SHOTS,
        // The livery, then the pearl-white civilian paint (no livery, no kit) on the podium and the noon street, and from its driver's seat.
        'patrol-all': [...PATROL_LIVERY_SHOTS, ...civilian('white', { badges: false }), { ...(CITY_SHOTS as readonly WorkbenchShot[]).find((s) => s.name === 'driver-seat')!, variant: 'white' }, ...PATROL_BLACK_SHOTS],
      },
      crops: PATROL_CROPS,
    },
  },
  // Car #3: the Steiner 990 Turbo (working name), a two-door rear-engine sports coupe. Off by default like the patrol:
  // no shelf record, so it joins the fleet only when `--baked` holds its GLB.
  steiner: {
    id: 'steiner',
    name: 'Steiner 990 Turbo',
    pose: { long: 181, pad: 2, fitTall: 0.287, fitWide: 0.419, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 },
    // Black leather sports cockpit, slate stitching, a thin dark-silver dash strip, three-spoke wheel, one-piece
    // bucket headrests.
    cabin: {
      look: {
        seat: k(grey(13)), bolster: k(grey(14)), seam: k(grey(9)), base: k(grey(13)),
        dashTop: k(grey(14)), dashFace: k(grey(13)), strip: k(grey(7)), slot: k(grey(14)), lower: k(grey(14)),
        card: k(grey(13)), cap: k(grey(14)), insert: k(grey(12)), armrest: k(grey(13)), floor: k(grey(14)),
        rim: k(grey(14)), spoke: k(grey(12)), hub: k(grey(13)), accent: k(grey(8)),
        screen: 'richter', spokes: 'three', headrest: 'one-piece',
      },
      // A coupe's four panes. Its seals are measured off the exterior, 2.8 cells inside the skin: the patrol's hand
      // numbers, copied, stood 2.1-2.3 cells outside this car's narrower door top at x 76-93 (a black wedge under the
      // quarter glass).
      panes: 4,
      dPillarBaffles: false,
      seals: {
        columns: [[125.0, 36.0, 24.0], [120.0, 36.0, 24.0], [110.0, 35.6, 24.0], [93.0, 35.2, 24.0], [76.0, 35.0, 24.0]],
        inset: 2.8,
      },
    },
    // Ten thin graphite spokes in five pairs over yellow calipers.
    // Real car: a rear-engine turbo sports coupe (the model is `oem.car`) on 255/35ZR20 and 315/30ZR21. Both are worn as they are: the rear
    // clears its arch by 10.1 mm though it is 7.9% taller than the split's wheel (wheel-fit.ts).
    wheels: {
      wheelId: 'steiner_990',
      front: { tyre: '255/35R20', kind: 'performance', rim: 'split-5', finish: 'graphite', offset: 50 },
      rear: { tyre: '315/30R21', kind: 'performance', rim: 'split-5', finish: 'graphite', offset: 54 },
      caliper: [0.85, 0.66, 0.05], cap: [0.03, 0.031, 0.034],
      oem: { car: 'Porsche 911 Turbo S (992)', front: '255/35ZR20', rear: '315/30ZR21', source: 'https://www.goodyear.com/en-us/vehicles/Porsche/911/2022/Turbo-S (also tirerack.com/tires/porsche/911-turbo-s; Porsche bulletin lists rear 315/30 ZR 21 for the Turbo S)' },
      dims: { length: 4535, width: 1900, height: 1303, wheelbase: 2450, trackFront: 1583, trackRear: 1600, source: 'https://newsroom.porsche.com/dam/jcr:8b531ae3-48f0-4d00-bfb9-c29f2676959b/Copy%20of%20U.S.%20Technical%20Specifications%202021%20911%20Turbo%20S%20Coupe%20and%20Cabriolet.pdf (Porsche Cars North America, 2021 911 Turbo S Coupe: width without mirrors, height on standard PASM; the 992.2 of 2025 is 4,551 long with a 1,588 rear track; ground clearance and overhangs not published)' },
    },
    // Round lamps with four light-guide points; white blades over the intakes; one light bar across the tail.
    lamps: { head: 'ring', brow: false, aux: 'white', tail: 'bar' },
    // Rear-engine, all-wheel grip, the quickest off the line (209 km/h).
    handling: { power: 160, top: 580, grip: 1.52, steer: 0.62, tough: 400, sport: 0.95, heavy: 0.0, mass: 1540 },
    panoramicRoof: false,
    powertrain: 'combustion',
    badges: false,
    colours: ['white', 'black', 'silver', 'blue', 'red', 'green'],
    glbs: ['steiner-v1-erased.glb', 'steiner-v1-fair.glb'],
    glb: join(BENCH, 'steiner-v1', 'out', 'steiner-v1-erased.glb'),
    // `glb` is the Tripo split faired by `node engine/sf/source-fair.ts --id steiner` (paint normals), with the second
    // door handle the generator put under each mirror flattened (a 0.2-0.3-cell bump at x 103.5-112, y 28-29.8; the
    // real car has one flush handle by the rear shut line, which stays). Boxes are posed fine cells, mirrored.
    sourceFix: { from: join(BENCH, 'steiner-v1', 'out', 'steiner-v1-split.glb'), erase: [[102.5, 113, 27.6, 30.3, 5.5, 8.5, true]] },
    refs: join(BENCH, 'steiner-refs'),
    workbench: {
      suites: {
        'steiner-all': [...civilian('white', { badges: false }), ...blackShots()],
      },
      crops: STEINER_CROPS,
    },
  },
  // Car #4: the Kensho Pious (working name), a low five-door hybrid hatchback. Off by default like the patrol and the
  // steiner: no shelf record, so it joins the fleet only when `--baked` holds its GLB.
  pious: {
    id: 'pious',
    name: 'Kensho Pious',
    pose: { long: 184, pad: 2, fitTall: 0.311, fitWide: 0.387, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 },
    // A dark-grey cloth cabin with a pale-grey dash strip, a two-spoke wheel and split headrests.
    cabin: {
      look: {
        seat: k(grey(11)), bolster: k(grey(12)), seam: k(grey(9)), base: k(grey(12)),
        dashTop: k(grey(13)), dashFace: k(grey(12)), strip: k(grey(5)), slot: k(grey(14)), lower: k(grey(13)),
        card: k(grey(12)), cap: k(grey(13)), insert: k(grey(11)), armrest: k(grey(12)), floor: k(grey(13)),
        rim: k(grey(14)), spoke: k(grey(11)), hub: k(grey(13)), accent: k(grey(7)),
        screen: 'richter', spokes: 'three', headrest: 'apart',
      },
      // Six panes (the small rear quarter lights share the rear door glass's socket). Its windscreen is long and
      // raked, its side edges beside the driver's head: the Richter-tuned apron on their returns dropped into the
      // view out of the driver's door glass (cabin clearance 5/6 panes), so it is off.
      panes: 6,
      dPillarBaffles: false,
      windscreenApron: false,
      seals: {
        columns: [[125.0, 36.5, 24.5], [120.0, 36.5, 24.5], [111.0, 36.2, 24.5], [100.0, 36.0, 24.5], [90.0, 35.8, 24.5]],
        inset: 2.8,
      },
    },
    // Ten machined spokes in five pairs, dark pockets, grey calipers.
    // Real car: a hybrid liftback (2023; the model is `oem.car`) on 195/50R19 all-season tyres, 6.8% taller than the split's wheel and clearing
    // its arches by 13.6 and 20.8 mm, so worn as they are (wheel-fit.ts).
    wheels: {
      wheelId: 'kensho_pious',
      front: { tyre: '195/50R19', kind: 'all-season', rim: 'split-5', finish: 'machined-silver', offset: 40 },
      caliper: [0.20, 0.21, 0.22], cap: [0.03, 0.031, 0.034],
      oem: { car: 'Toyota Prius Limited (2023, XW60)', front: '195/50R19', rear: '195/50R19', source: 'https://www.goodyear.com/en-us/vehicles/Toyota/Prius/2023/Limited (also mavis.com 2023 Limited; the 19 in wheel is the Limited, the photo-front-3q car)' },
      dims: { length: 4599, width: 1782, height: 1430, wheelbase: 2750, trackFront: 1563, trackRear: 1580, overhangFront: 974, overhangRear: 875, clearance: 144, source: 'https://media.toyota.co.uk/wp-content/uploads/sites/5/pdf/240830-PriusTechSpecs.pdf (Toyota GB technical specification, 2024: the UK car is the plug-in, the same XW60 body on the same 195/50R19; height, rear track and clearance are its 19 in figures; Toyota USA publishes no track)' },
    },
    // A light front-drive hybrid hatch: gentle power, sure-footed (137 km/h).
    handling: { power: 72, top: 380, grip: 1.30, steer: 0.56, tough: 380, sport: 0.10, heavy: 0.0, mass: 1420 },
    panoramicRoof: false,
    powertrain: 'combustion',
    badges: false,
    colours: ['white', 'silver', 'black', 'red', 'blue', 'green'],
    // Its references show a thin slit headlamp whose one guide turns at its outer end (strip is the nearest style; its guide runs along the top), no amber, and a full-width tail bar.
    lamps: { head: 'strip', brow: false, aux: 'white', tail: 'bar' },
    glbs: ['pious-v1-housed.glb', 'pious-v1-fair.glb'],
    glb: join(BENCH, 'pious-v1', 'out', 'pious-v1-housed.glb'),
    // `glb` is the Tripo split faired by `node engine/sf/source-fair.ts --id pious` (paint normals), with each door
    // mirror's flat 3-4 cm blade thickened about its mid-plane to a 5-cell (12 cm) housing like the real car's; the
    // blade read as a snapped-off mirror at traffic distance (#584). The fade keeps its stalk welded to the door.
    sourceFix: {
      from: join(BENCH, 'pious-v1', 'out', 'pious-v1-split.glb'),
      erase: [],
      thicken: [{ box: [111, 122.5, 36.4, 39.6, 0.5, 8.5], mirror: true, axis: 'y', factor: 3.6, fade: { axis: 'z', full: 6.5, none: 8.2 } }],
    },
    refs: join(BENCH, 'pious-refs'),
    workbench: {
      suites: {
        'pious-all': [...civilian('white', { badges: false }), ...blackShots()],
      },
      crops: PIOUS_CROPS,
    },
  },
  // Car #5: the Kensho Rove (working name), a compact five-door SUV with a black roof. Off by default: no shelf
  // record, so it joins the fleet only when `--baked` holds its GLB.
  rove: {
    id: 'rove',
    name: 'Kensho Rove',
    pose: { long: 184, pad: 2, fitTall: 0.366, fitWide: 0.403, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 },
    // A black cloth cabin with a dark-grey dash strip, a three-spoke wheel and split headrests.
    cabin: {
      look: {
        seat: k(grey(12)), bolster: k(grey(13)), seam: k(grey(9)), base: k(grey(12)),
        dashTop: k(grey(13)), dashFace: k(grey(12)), strip: k(grey(8)), slot: k(grey(14)), lower: k(grey(13)),
        card: k(grey(12)), cap: k(grey(13)), insert: k(grey(11)), armrest: k(grey(12)), floor: k(grey(13)),
        rim: k(grey(14)), spoke: k(grey(11)), hub: k(grey(13)), accent: k(grey(8)),
        screen: 'richter', spokes: 'three', headrest: 'apart',
      },
      panes: 6,
      dPillarBaffles: true,
      seals: {
        columns: [[130.0, 44.0, 32.0], [125.0, 44.0, 32.0], [115.0, 43.6, 32.0], [100.0, 43.2, 32.0], [88.0, 43.0, 32.0]],
        inset: 2.8,
      },
    },
    // Five split spokes in gloss black over black calipers.
    // Real car: a hybrid compact crossover (2019-; the model is `oem.car`) on 225/60R18 all-season tyres, 5.2% taller than the split's wheel and clearing
    // its arches by 41 mm or more, so worn as they are (wheel-fit.ts).
    wheels: {
      wheelId: 'kensho_rove',
      front: { tyre: '225/60R18', kind: 'all-season', rim: 'split-5', finish: 'gloss-black', offset: 35 },
      caliper: [0.05, 0.05, 0.055], cap: [0.03, 0.031, 0.034],
      oem: { car: 'Toyota RAV4 Hybrid XSE (XA50, 2019-)', front: '225/60R18', rear: '225/60R18', source: 'https://www.goodyear.com/en-us/vehicles/Toyota/RAV4/2019/Hybrid-XSE (the two-tone roof and 18 in multi-spoke alloys of photo-front-3q; the XLE is on 225/65R17, so the old XLE label was wrong)' },
      // No `archPhoto`: photo-side is the only real side photograph and is not square-on (#952: wheelbase over length reads
      // 1085/1800 px = 0.603 in it against the published 0.585, 3%), so its arch gap (about 0.2 of the tyre's radius) is not used.
      dims: { length: 4595, width: 1855, height: 1701, wheelbase: 2690, trackFront: 1600, trackRear: 1619, clearance: 206, source: 'https://media.toyota.ca/en/specifications/2019/2019-toyota-rav4-hybrid-specifications.html (Toyota Canada, 2019 RAV4 Hybrid, April 24, 2019: one figure for the LE, XLE and Limited Hybrid; the XSE is not a column there but shares the body; overhangs not published)' },
    },
    // A tall all-wheel-drive hybrid: steady, tough, a little heavy (144 km/h).
    handling: { power: 80, top: 400, grip: 1.32, steer: 0.52, tough: 440, sport: 0.05, heavy: 0.20, mass: 1730 },
    panoramicRoof: false,
    powertrain: 'combustion',
    badges: false,
    colours: ['white', 'silver', 'red', 'blue', 'green', 'beige'],
    // Its references show angular guides round twin projectors, an amber indicator at the headlamp's outer corner, and two tail blades joined at their outer end.
    lamps: { head: 'blade', brow: false, aux: 'amber', tail: 'pincer' },
    glbs: ['rove-v1-fair.glb'],
    glb: join(BENCH, 'rove-v1', 'out', 'rove-v1-fair.glb'),
    // `glb` is the Tripo split faired by `node engine/sf/source-fair.ts --id rove` (paint normals only).
    sourceFix: { from: join(BENCH, 'rove-v1', 'out', 'rove-v1-split.glb'), erase: [] },
    refs: join(BENCH, 'rove-refs'),
    workbench: {
      suites: {
        // No black shots: a black body would hide the black roof, so black is not one of its colours.
        'rove-all': civilian('white', { badges: false }),
      },
      crops: ROVE_CROPS,
    },
  },
  // Car #4: the Marconi Polygon (working name), an angular four-door electric pickup in bare stainless steel. Off by
  // default like the patrol: no shelf record, so it joins the fleet only when `--baked` holds its GLB.
  polygon: {
    id: 'polygon',
    name: 'Marconi Polygon',
    pose: { long: 224, pad: 2, fitTall: 0.315, fitWide: 0.358, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 },
    // A grey-and-black minimalist cabin: one wide screen, a two-spoke yoke drawn as the three-spoke wheel.
    cabin: {
      look: {
        seat: k(grey(13)), bolster: k(grey(14)), seam: k(grey(9)), base: k(grey(13)),
        dashTop: k(grey(14)), dashFace: k(grey(13)), strip: k(grey(7)), slot: k(grey(14)), lower: k(grey(14)),
        card: k(grey(13)), cap: k(grey(14)), insert: k(grey(12)), armrest: k(grey(13)), floor: k(grey(14)),
        rim: k(grey(14)), spoke: k(grey(12)), hub: k(grey(13)), accent: k(grey(8)),
        screen: 'richter', spokes: 'three', headrest: 'one-piece',
      },
      panes: 6,
      dPillarBaffles: false,
      seals: { columns: [[163.0, 48.5, 31.0], [158.0, 48.5, 31.0], [148.0, 48.1, 31.0], [130.0, 47.7, 31.0], [112.0, 47.5, 31.0]], inset: 2.8 },
    },
    // Satin black aero wheels over dark calipers.
    // Real car: a faceted stainless electric pickup (the model is `oem.car`) on 285/65R20 all-terrain tyres, 10.9% taller than the split's
    // wheel and clearing its arches by 34 mm, so worn as they are (wheel-fit.ts).
    wheels: {
      wheelId: 'marconi_polygon',
      front: { tyre: '285/65R20', kind: 'all-terrain', rim: 'aero-6', finish: 'satin-black', offset: 40 },
      caliper: [0.10, 0.10, 0.11], cap: [0.030, 0.031, 0.034],
      oem: { car: 'Tesla Cybertruck Foundation Series', front: '285/65R20', rear: '285/65R20', source: 'https://www.tesla.cn/ownersmanual/cybertruck/en_ae/GUID-9284C9F2-A2F2-4604-83BF-6599F47766B7.html (20x9.0J ET58.5 all variants; 285/65R20 per shop.teslarati.com wheel and tyre guide)' },
    },
    // A heavy, quick electric truck (180 km/h).
    handling: { power: 150, top: 500, grip: 1.25, steer: 0.48, tough: 620, sport: 0.3, heavy: 0.7, mass: 3050 },
    panoramicRoof: false,
    powertrain: 'electric',
    // The refs: a thin full-width white bar across the nose, white strips at the bumper's top corners, a full-width red
    // tail bar.
    lamps: { head: 'strip', brow: false, aux: 'white', tail: 'bar' },
    badges: false,
    // Bare stainless: its own paint, drawn in silver on the voxel looks; the hero finishes it as brushed metal.
    paints: { steel: 'silver' },
    colours: ['steel', 'black', 'white', 'silver', 'blue', 'red'],
    glbs: ['polygon-v1-fair.glb'],
    glb: join(BENCH, 'polygon-v1', 'out', 'polygon-v1-fair.glb'),
    // `glb` is the Tripo split faired by `node engine/sf/source-fair.ts --id polygon` (paint normals only).
    sourceFix: { from: join(BENCH, 'polygon-v1', 'out', 'polygon-v1-split.glb'), erase: [] },
    refs: join(BENCH, 'polygon-refs'),
    workbench: {
      suites: {
        'polygon-all': [...civilian('steel', { badges: false }), ...blackShots()],
      },
      crops: POLYGON_CROPS,
    },
  },
  // Car #5: the Toro Furia (working name), a two-door mid-engine wedge supercar with its pop-up lamps closed. Off by
  // default like the patrol.
  furia: {
    id: 'furia',
    name: 'Toro Furia',
    pose: { long: 178, pad: 2, fitTall: 0.248, fitWide: 0.457, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 },
    cabin: {
      look: {
        seat: k(grey(13)), bolster: k(grey(14)), seam: k(grey(9)), base: k(grey(13)),
        dashTop: k(grey(14)), dashFace: k(grey(13)), strip: k(grey(7)), slot: k(grey(14)), lower: k(grey(14)),
        card: k(grey(13)), cap: k(grey(14)), insert: k(grey(12)), armrest: k(grey(13)), floor: k(grey(14)),
        rim: k(grey(14)), spoke: k(grey(12)), hub: k(grey(13)), accent: k(grey(8)),
        screen: 'richter', spokes: 'three', headrest: 'one-piece',
      },
      panes: 3, // windscreen and two door glasses: the engine cover is louvred, not glazed
      dPillarBaffles: false,
      seals: { columns: [[131.0, 25.5, 19.0], [126.0, 26.0, 19.0], [116.0, 26.8, 19.0], [100.0, 28.2, 19.0], [84.0, 29.6, 19.0]], inset: 2.8 },
    },
    // Black five-spoke wheels with a polished lip over red calipers.
    // Real car: a 1990s mid-engine V12 wedge supercar (the model is `oem.car`) on 245/40ZR17 and 335/35ZR17, 5.8% and 9.5% taller than the split's
    // wheels, clearing the arches by 11.4 and 21.8 mm, so worn as they are (wheel-fit.ts).
    wheels: {
      wheelId: 'toro_furia',
      front: { tyre: '245/40R17', kind: 'performance', rim: 'star-5', finish: 'black', offset: 30 },
      rear: { tyre: '335/35R17', kind: 'performance', rim: 'star-5', finish: 'black', offset: 45 },
      caliper: [0.66, 0.07, 0.05], cap: [0.030, 0.031, 0.034],
      oem: { car: 'Lamborghini Diablo SV (1998)', front: '245/40ZR17', rear: '335/35ZR17', source: 'https://tiresize.com/tires/Lamborghini/Diablo/1998/SV/ (Goodyear and BFGoodrich fitment give 245/40ZR17; tiresize.com says 235/40R17, the original size; rear 335/35ZR17 everywhere; the 18 in sizes are the 1999 MY, the photos are a 1998 SV)' },
    },
    // A mid-engine V12 wedge: the fastest top end, a handful to steer (225 km/h).
    handling: { power: 165, top: 625, grip: 1.45, steer: 0.56, tough: 380, sport: 1.0, heavy: 0.05, mass: 1590 },
    panoramicRoof: false,
    powertrain: 'combustion',
    // The refs (pop-ups closed): plain clear inboard sections beside amber indicators in the nose, twin round tail lamps
    // each side.
    lamps: { head: 'strip', brow: false, aux: 'amber', tail: 'rings' },
    badges: false,
    colours: ['red', 'white', 'black', 'silver', 'blue', 'green'],
    glbs: ['furia-v1-fair.glb'],
    glb: join(BENCH, 'furia-v1', 'out', 'furia-v1-fair.glb'),
    sourceFix: { from: join(BENCH, 'furia-v1', 'out', 'furia-v1-split.glb'), erase: [] },
    refs: join(BENCH, 'furia-refs'),
    workbench: {
      suites: {
        'furia-all': [...civilian('white', { badges: false }), ...blackShots()],
      },
      crops: FURIA_CROPS,
    },
  },
  // Car #6: the Adler V8 GT (working name), a two-door front-engine GT coupe. Off by default like the patrol.
  adler: {
    id: 'adler',
    name: 'Adler V8 GT',
    pose: { long: 182, pad: 2, fitTall: 0.283, fitWide: 0.427, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 },
    cabin: {
      // Its interior references (adler-refs/interior-*.png, drawn for it): black leather seats and dash with grey
      // stitching, a brushed aluminium strip across the dash and bright rings round the vents and on the wheel's spokes.
      look: {
        seat: k(grey(14)), bolster: k(grey(14)), seam: k(grey(9)), base: k(grey(13)),
        dashTop: k(grey(14)), dashFace: k(grey(13)), strip: k(grey(5)), slot: k(grey(14)), lower: k(grey(14)),
        card: k(grey(13)), cap: k(grey(14)), insert: k(grey(12)), armrest: k(grey(13)), floor: k(grey(14)),
        rim: k(grey(14)), spoke: k(grey(12)), hub: k(grey(13)), accent: k(grey(5)),
        screen: 'richter', spokes: 'three', headrest: 'one-piece',
      },
      panes: 6,
      dPillarBaffles: false,
      seals: { columns: [[110.0, 35.0, 23.0], [105.0, 35.0, 23.0], [95.0, 34.8, 23.0], [80.0, 34.5, 23.0], [64.0, 34.2, 23.0]], inset: 2.8 },
    },
    // Black ten-spoke wheels over red calipers.
    // Real car: a front-mid-engine V8 grand tourer coupe (2019-; the model is `oem.car`) on 255/40ZR20 and 295/35ZR20, 4.8% and 5.2% taller than the split's
    // wheels, clearing the arches by 19.9 and 23.6 mm, so worn as they are (wheel-fit.ts).
    wheels: {
      wheelId: 'adler_v8',
      front: { tyre: '255/40R20', kind: 'performance', rim: 'split-5', finish: 'black', offset: 41 },
      rear: { tyre: '295/35R20', kind: 'performance', rim: 'split-5', finish: 'black', offset: 61 },
      caliper: [0.66, 0.07, 0.05], cap: [0.030, 0.031, 0.034],
      oem: { car: 'Aston Martin Vantage (2018-, V8 coupe)', front: '255/40ZR20', rear: '295/35ZR20', source: 'https://www.goodyear.com/en-us/vehicles/Aston-Martin/Vantage/2022 (also tiresize.com 2022 V8; the F1 Edition 21 in is a different trim; photos are a 2022 coupe)' },
    },
    // A front-engine V8 grand tourer: strong and planted (212 km/h).
    handling: { power: 150, top: 590, grip: 1.40, steer: 0.55, tough: 440, sport: 0.8, heavy: 0.15, mass: 1630 },
    panoramicRoof: false,
    powertrain: 'combustion',
    // The refs: smoked teardrops with a hooked guide along the upper and outer edges round small projectors, slim swept
    // tail lamps.
    lamps: { head: 'blade', brow: false, aux: 'white', tail: 'bar' },
    badges: false,
    colours: ['white', 'black', 'silver', 'red', 'blue', 'green'],
    glbs: ['adler-v1-fair.glb'],
    glb: join(BENCH, 'adler-v1', 'out', 'adler-v1-fair.glb'),
    sourceFix: { from: join(BENCH, 'adler-v1', 'out', 'adler-v1-split.glb'), erase: [] },
    refs: join(BENCH, 'adler-refs'),
    workbench: {
      suites: {
        'adler-all': [...civilian('white', { badges: false }), ...blackShots()],
      },
      // First boxes are the Steiner's; each is moved onto this car's parts after its first frames.
      crops: STEINER_CROPS,
    },
  },
}

/** Fields every hero must have; a nested name is a field of that object. */
export const REQUIRED = Object.freeze([
  'id', 'name', 'pose', 'cabin', 'cabin.look', 'cabin.panes', 'cabin.dPillarBaffles', 'cabin.seals',
  'wheels', 'handling', 'handling.power', 'handling.top', 'handling.grip',
  'handling.steer', 'handling.tough', 'colours', 'glbs', 'glb', 'refs', 'workbench', 'workbench.suites', 'workbench.crops',
])

const deepFreeze = <T>(v: T): T => {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const x of Object.values(v)) deepFreeze(x)
  }
  return v
}

/**
 * Checks and freezes a table of heroes: throws `Hero vehicle "<id>" is missing required field "<field>"` for the
 * first required field a car lacks, and on an id that is not its key, a cut spec that is not a function, seals that
 * are not five `[x, y, dz]` columns each, a crop for a shot none of its suites has, or a suite name two cars share.
 * The type is what a right table is; the checks are for an entry that is not, so they ask for more than it says.
 */
export function defineHeroVehicles(table: Record<string, HeroVehicle>): Readonly<Record<string, HeroVehicle>> {
  const suites = new Map<string, string>()
  for (const [key, hero] of Object.entries(table)) {
    for (const field of REQUIRED) {
      const value = field.split('.').reduce<unknown>((o, f) => (o && typeof o === 'object' && Object.hasOwn(o, f) ? (o as Record<string, unknown>)[f] : undefined), hero)
      if (value === undefined || value === null) throw new Error(`Hero vehicle "${key}" is missing required field "${field}"`)
    }
    const fail = (why: string) => new Error(`Hero vehicle "${key}": ${why}`)
    if (hero.id !== key) throw fail(`its id is "${hero.id}"`)
    // Hand-numbered seals (`top`/`foot`: five [x, y, dz]) or `columns` (five [x, yTop, yFoot]) measured off the bake's
    // exterior (`deriveHeroSeals`), never both.
    const five = (cols: unknown) => Array.isArray(cols) && cols.length === 5 && cols.every((c: unknown) => Array.isArray(c) && c.length === 3 && c.every(Number.isFinite))
    const { seals } = hero.cabin
    if (seals.columns !== undefined) {
      if (seals.top !== undefined || seals.foot !== undefined) throw fail('"cabin.seals" has both measured columns and hand numbers')
      if (!five(seals.columns)) throw fail('"cabin.seals.columns" is not five [x, yTop, yFoot] columns')
    } else {
      for (const end of ['top', 'foot'] as const) if (!five(seals[end])) throw fail(`"cabin.seals.${end}" is not five [x, y, dz] columns`)
    }
    const shots = new Set()
    for (const [suite, list] of Object.entries(hero.workbench.suites)) {
      if (suites.has(suite)) throw fail(`suite "${suite}" is also "${suites.get(suite)}"'s`)
      suites.set(suite, key)
      for (const s of list) shots.add(s.name)
    }
    for (const shot of Object.keys(hero.workbench.crops)) if (!shots.has(shot)) throw fail(`crops for shot "${shot}", which none of its suites has`)
    const wheelFaults = specFaults(hero.wheels)
    if (wheelFaults.length) throw fail(`"wheels": ${wheelFaults.join('; ')}`)
    if (hero.lamps !== undefined) {
      const lamps = hero.lamps
      if (!lamps || typeof lamps !== 'object') throw fail('"lamps" is not an object')
      for (const [field, value] of Object.entries(lamps)) {
        if (field === 'brow' ? typeof value !== 'boolean' : !HERO_LAMP_STYLES[field]?.includes(value as string)) throw fail(`"lamps.${field}" is not one of its styles`)
      }
    }
    if (hero.parts !== undefined) {
      if (!Array.isArray(hero.parts) || !hero.parts.length) throw fail('"parts" is not a non-empty list')
      const named = new Set()
      for (const part of hero.parts) {
        if (!part || typeof part.name !== 'string' || !part.name) throw fail('a "parts" entry has no name')
        if (named.has(part.name)) throw fail(`"parts" names "${part.name}" twice`)
        named.add(part.name)
        if (!HERO_PART_LAYERS.includes(part.layer)) throw fail(`part "${part.name}" has layer "${part.layer}", not one of ${HERO_PART_LAYERS.join(', ')}`)
        if (!(part.minArea > 0)) throw fail(`part "${part.name}" has no positive minArea`)
        if (part.side !== undefined && part.side !== 'left' && part.side !== 'right') throw fail(`part "${part.name}" has side "${part.side}" (left, right or left out)`)
        for (const [axis, range] of Object.entries(part.zone ?? {})) {
          if (!['x', 'y', 'z'].includes(axis) || !Array.isArray(range) || range.length !== 2 || !(range[0] >= 0 && range[0] < range[1] && range[1] <= 1)) throw fail(`part "${part.name}" has a zone "${axis}" that is not a [from, to] share of 0..1`)
        }
      }
    }
  }
  return deepFreeze(table)
}

export const HERO_VEHICLES = defineHeroVehicles(HEROES)

/** Drawn wheel presets derived from `HERO_VEHICLES` (formerly in retired `sf/bake-mesh.mjs`). */
export const WHEEL_PRESETS = Object.freeze<Record<string, WheelLook>>({
  saloon: Object.freeze<WheelLook>({ spokes: 10, swept: 0.4, wide: 0.085, rim: [0.76, 0.77, 0.8], caliper: [0.66, 0.07, 0.05], cap: [0.16, 0.16, 0.17], size: 0.72 }),
  ...Object.fromEntries(Object.values(HERO_VEHICLES).map((h) => [h.id, wheelLook(h.wheels)])),
})

/** The hero entry for `id`, or null for a car that is not a hero. */
export const heroVehicle = (id: string): HeroVehicle | null => (Object.hasOwn(HERO_VEHICLES, id) ? HERO_VEHICLES[id] : null)

/** What a hero or a style asks of the bake. */
export interface HeroBakeOptions extends HeroPose {
  hero: true
  name: string
  /** Whose cabin and drawn wheels: a key of cabin.ts `CABINS`. */
  cabin: string
  panoramicRoof: boolean
  colours: string[]
  tail?: string
  powertrain?: string
  /** Whose handling: a key of fleet.ts `HANDLING`. */
  handling?: string
  badges?: false
}

/**
 * `bakeGlbToCar` options for hero `id` (its pose, cabin, paints, name, tail, powertrain, handling and badges), or
 * null for a car that is not a hero. Its cabin and drawn wheels are looked up by the `cabin` key (its id). Callers
 * spread their own overrides after it.
 */
export function heroBakeOptions(id: string): HeroBakeOptions | null {
  const h = heroVehicle(id)
  if (!h) return null
  return {
    hero: true,
    name: h.name,
    ...h.pose,
    cabin: h.id,
    panoramicRoof: h.panoramicRoof ?? false,
    colours: [...h.colours],
    ...(h.tail ? { tail: h.tail } : {}),
    ...(h.powertrain ? { powertrain: h.powertrain } : {}),
    ...(h.bakeHandlingTraits === false ? {} : { handling: h.id }),
    ...(h.badges === false ? { badges: false } : {}),
  }
}

/** Bake presets for cars baked in a style that is no hero's (serve.mjs's workbench bake). */
const STYLE_PRESETS: Readonly<Record<string, Readonly<Partial<Omit<HeroBakeOptions, 'colours'>> & { colours: readonly string[] }>>> = Object.freeze({
  saloon: Object.freeze({ long: 184, fitTall: 0.307, fitWide: 0.3945, cabin: 'saloon', bilateralIters: 3, panoramicRoof: true, colours: Object.freeze(['white', 'black', 'red', 'navy', 'silver']) }),
})

/**
 * The bake options a workbench bake of asset `id` in `style` starts from: hero `id`'s own entry; else the shape,
 * cabin, paints, tail and handling of the hero or preset named `style`, without becoming that hero (no `hero` flag, no
 * name); else none. A custom asset baked in the `suv` style takes the Richter K3's proportions and paints this way.
 */
export function bakeDefaults(id: string, style: string): Partial<HeroBakeOptions> {
  const own = heroBakeOptions(id)
  if (own) return own
  const shaped = heroBakeOptions(style)
  if (shaped) {
    const { hero: _hero, name: _name, ...shape } = shaped
    return shape
  }
  if (!Object.hasOwn(STYLE_PRESETS, style)) return {}
  const { colours, ...preset } = STYLE_PRESETS[style]
  return { ...preset, colours: [...colours] }
}
