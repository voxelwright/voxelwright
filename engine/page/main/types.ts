// Shared page-level contracts and tiny stateless helpers used across `engine/page/main/*.ts`.
import type { Offscreen } from '../../probe/gpu.ts'
import type { postFx } from '../glow.ts'
import type { link as linkFn } from '../link.ts'
import { FINE_ASKED, type View } from '../march.ts'
import type { Piece } from '../pieces.ts'
import type { DisplayCore } from '../wasm.ts'
import type { WheelVehicle } from '../wheels.ts'

/** Cells in a metre. */
export const M = 10

/**
 * `?fine=1` or `2` (#259, an experiment): the world's finest cells are 5 or 2.5 cm, in one or two more boxes round the
 * eye that hold the core's cells written out finer. Only the march knows: nothing else drawn or done is scaled.
 */
export const FINE = 1 << FINE_ASKED

export const POLISHED_BIT = 128

/** Quaternion rotating a vehicle face index (`front` 0..3) onto world `heading` radians around +Y. */
export const headingQuat = (front: number, heading: number): [number, number, number, number] => {
  const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][front] ?? 0
  return [0, Math.sin((own - heading) * 0.5), 0, Math.cos((own - heading) * 0.5)]
}

/** Nearest posed item to `eye` in Euclidean distance squared. */
export const nearestPosed = <T extends { pos: readonly number[] }>(posed: readonly T[], eye: readonly number[]): T | undefined => {
  let best: T | undefined
  let bestD = Infinity
  for (const p of posed) {
    const d = (p.pos[0] - eye[0]) ** 2 + (p.pos[1] - eye[1]) ** 2 + (p.pos[2] - eye[2]) ** 2
    if (d < bestD) { bestD = d; best = p }
  }
  return best
}

/** Main-thread WebAssembly core exports read by `page/main.ts` and its submodules. */
export interface Core extends DisplayCore {
  memory: WebAssembly.Memory
  world_trim_edited?(x: number, y: number, z: number, u: number, v: number, w: number): number
  bay_street_faces_local?(x: number, z: number): number
  bay_street_face_count?(): number
  bay_street_blade_edited?(index: number, pier: number, x: number, z: number): number
  bay_street_revision?(): bigint
  town_shop_front(x: number, z: number, shop: number): number
  hero_night(sort: number, which: number): number
  hero_reach(sort: number, which: number): number
  bay_road_epoch?(): number
  bay_wall_field?(x: number, z: number): number
  bay_wall_field_words?(): number
  bay_road_field?(x: number, z: number): number
  bay_road_field_words?(): number
  bay_sidewalks?(x: number, z: number): number
  bay_sidewalk_words?(): number
  bay_road_finish?(): number
  bay_marks_room?(bytes: number): number
  world_road_step?(x: number, z: number, y: number, rain: number): number
  world_road_top?(x: number, z: number, top: number): number
  ground_at(x: number, z: number): number
  /** Where the ground's surface is, in quarter cells (core/src/lib.rs). */
  surface4_at?(x: number, z: number): number
  top_at(x: number, z: number): number
  feet_at(x: number, z: number): number
  bay_bridge_y?(x: number, z: number, layer: number): number
  bay_tunnel_y?(x: number, z: number): number
  world_edit(after: number): void
  world_edit_transient?(after: number, group: number): void
  world_retire_edits?(groupCount: number): void
  world_set_focus?(x: number, z: number): void
  world_forget(): void
  world_podium?(on: number): void
  world_memory_budget?(keeps: number): void
  world_budget?(tier: number, keeps: number, maxBodies: number, maxFires: number): void
  world_regrow?(x0: number, z0: number, x1: number, z1: number): void
  core_mem_stat?(which: number): number
  paving_at(x: number, z: number): number
  world_kind(x: number, y: number, z: number): number
  world_solid?(x: number, y: number, z: number): number
  world_stops?(x: number, y: number, z: number): number
  world_solid_box?(ox: number, oy: number, oz: number, step: number, nx: number, ny: number, nz: number): number
  world_under?(x: number, y: number, z: number, depth: number): number
  rubble_tile?(x0: number, z0: number, step: number, n: number, fromY: number, depth: number, up: number): number
  edits_room(words: number): number
  merge_rows(lod: number, x0: number, x1: number, z0: number, z1: number): number
  merged_words(): number
  fine_cells(on: number): void
  fine_refused(): number
  make_sector(sx: number, sy: number, sz: number, lod: number): number
}

/** Live Tier 2 simulation hooks wired into `frame()`, `updateLocalLights()`, and `startSound()` once loaded. */
export interface PlayHooks {
  readonly alive: ReturnType<typeof import('../living.ts').living>
  readonly me: ReturnType<typeof import('../person.ts').person>
  readonly carEntry?: { readonly active: boolean; frame(dt: number): boolean }
  readonly beforeStunts?: (dt: number, interrupted: boolean) => void
  readonly stuntHud: ReturnType<typeof import('../stunts.ts').stunts>
  readonly gathering: ReturnType<typeof import('../gather.ts').gather>
  readonly grip: ReturnType<typeof import('../hands.ts').hands>
  readonly moving: Map<number, Piece>
  readonly shades: () => readonly { at: readonly [number, number, number]; yaw: number; half: readonly [number, number]; high: number; lift: number; scorch?: number }[]
  readonly wheelVehicles: () => WheelVehicle[]
  readonly groundUnder: (x: number, y: number, z: number) => number
  readonly groundSample: (x: number, z: number) => { y: number; kind: number }
  readonly drawAhead: (now: number) => void
  readonly fallOn: (dt: number) => void
  readonly stepSpells: (dt: number) => void
  readonly stepFight: (dt: number, v: View, rate: number) => void
  readonly drawSpells: (enc: GPUCommandEncoder, to: Offscreen, v: View, t: number) => ReturnType<typeof postFx> | null
  readonly syncWeapon: (dt: number, v: View, rate: number) => void
  readonly ownHold: (v: View) => void
  readonly worldPace: () => number
  readonly getMagic: () => { step(dt: number): void } | null
  readonly getMade: () => ReturnType<typeof import('../things.ts').things>
  readonly getWishes: () => { readonly busy: number }
  readonly getFar: () => ReturnType<typeof linkFn> | null
  readonly getOthers: () => { where(by: string): readonly [number, number, number] | null } | null
}

/** Moving piece's last two solver poses with double-buffered draw tuples for zero-alloc extrapolation (#330). */
export interface Went {
  hasFrom: boolean
  fromPos: [number, number, number]
  fromRot: [number, number, number, number]
  toPos: [number, number, number]
  toRot: [number, number, number, number]
  drawPosA: [number, number, number]
  drawPosB: [number, number, number]
  drawRotA: [number, number, number, number]
  drawRotB: [number, number, number, number]
  flip: boolean
  at: number
  took: number
  step: number
}

export type Signboards = Awaited<ReturnType<typeof import('../boards.ts').boards>>
