// The workbench's shared shot framings (#584): the podium, city and Track B shots every hero's built-in suites are
// made of (sf/hero-vehicles.ts `workbench`, gathered by sf/workbench-suites.ts). Names match the presets,
// scenarios and lights in `engine/page/workbench-vehicle.ts` and `engine/page/workbench-lights.ts`. A leaf module, so
// the hero table can build its suites from them.
import type { WorkbenchShot } from './shapes.ts'

type Shots = readonly Readonly<WorkbenchShot>[]

export const PODIUM_SHOTS: Shots = Object.freeze(([
  { name: 'podium-white-3q', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'three-quarter' },
  { name: 'podium-white-front', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'front' },
  { name: 'podium-white-rear', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'rear' },
  { name: 'podium-white-side', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'side' },
  { name: 'podium-neon-rear', env: 'podium', light: 'nfs-neon', scenario: 'pristine', preset: 'close-rear' },
  { name: 'podium-headlight', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'close-front' },
  { name: 'podium-badge-front', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'close-badge-front' },
  { name: 'podium-badge-rear', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'close-badge-rear' },
  { name: 'podium-wheel', env: 'podium', light: 'nfs-white', scenario: 'pristine', preset: 'close-wheel' },
] satisfies WorkbenchShot[]).map<Readonly<WorkbenchShot>>(Object.freeze))

export const CITY_SHOTS: Shots = Object.freeze(([
  { name: 'city-day-3q', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'pristine', preset: 'three-quarter' },
  { name: 'city-night-front', env: 'city', scenario: 'night-front', preset: 'night-front' },
  { name: 'city-night-braking', env: 'city', scenario: 'night-braking', preset: 'night-braking' },
  { name: 'driver-seat', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'driver-seat', preset: 'seat' },
] satisfies WorkbenchShot[]).map<Readonly<WorkbenchShot>>(Object.freeze))

/**
 * The night lamp shots the output gates read (#584, sf/gates/night-lamps.ts, night-spill.mjs): on the car's axis, so
 * the left and right lamps are as far from the camera as each other, each lit and then the same view with the lamps
 * off (scenario `pristine` at the preset's night hour), the pair a spill is measured against. A car in a livery
 * takes `variant` (`nightShots`).
 */
export const NIGHT_SHOTS: Shots = Object.freeze(([
  { name: 'night-head-on', env: 'city', scenario: 'night-front', preset: 'night-front-axis', strobe: 'off' },
  { name: 'night-head-off', env: 'city', scenario: 'pristine', preset: 'night-front-axis', strobe: 'off' },
  { name: 'night-tail-on', env: 'city', scenario: 'night-braking', preset: 'night-rear-axis', strobe: 'off' },
  { name: 'night-tail-off', env: 'city', scenario: 'pristine', preset: 'night-rear-axis', strobe: 'off' },
] satisfies WorkbenchShot[]).map<Readonly<WorkbenchShot>>(Object.freeze))

/**
 * A livery car's strobes (#584), each colour pinned lit in its own frame on the car's axis: the strobe gate
 * (sf/gates/night-spill.ts) reads these, so it never depends on when the frame was taken. The lamp pairs above pin
 * them dark, so strobe light never lands in the road bands their spill is measured in.
 */
export const NIGHT_STROBE_SHOTS: Shots = Object.freeze(([
  { name: 'night-strobe-red', env: 'city', scenario: 'night-front', preset: 'night-front-axis', strobe: 'red' },
  { name: 'night-strobe-blue', env: 'city', scenario: 'night-front', preset: 'night-front-axis', strobe: 'blue' },
] satisfies WorkbenchShot[]).map<Readonly<WorkbenchShot>>(Object.freeze))

/** `NIGHT_SHOTS` for one car, each wearing `variant` when it has one (the patrol's livery carries the light bar, and its strobe shots). */
export const nightShots = (variant?: string): WorkbenchShot[] => [...NIGHT_SHOTS, ...(variant ? NIGHT_STROBE_SHOTS : [])].map((s) => ({ ...s, ...(variant ? { variant } : {}) }))

export const TRACKB_SHOTS: Shots = Object.freeze(([
  { name: 'trackb-crashed-fl', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'crashed-fl', preset: 'close-front-left' },
  { name: 'trackb-sliced-engine', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'sliced-engine', preset: 'engine-bay' },
  { name: 'trackb-wreck-front', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'wreck', preset: 'wreck-front' },
  { name: 'trackb-wreck-rear', env: 'city', light: 'sunlight', hour: 12.5, scenario: 'wreck', preset: 'wreck-rear' },
] satisfies WorkbenchShot[]).map<Readonly<WorkbenchShot>>(Object.freeze))

/** The size crop boxes are written at (`crops` in a hero's `workbench`); a capture of another size scales them. */
export const ROI_REF_SIZE: readonly [width: number, height: number] = Object.freeze([1280, 720])
