// Shared page-level contracts and tiny stateless helpers used across `engine/page/main/*.ts`.
import type { Offscreen } from '../../probe/gpu.ts'
import type { CombatOpticsInput } from '../combat-optics.ts'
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

import type { CoreSubset } from '../core-abi.d.ts'

/** Main-thread WebAssembly core exports read by `page/main.ts` and its submodules. */
export type Core = DisplayCore & CoreSubset<
  | 'town_shop_front' | 'hero_night' | 'hero_reach' | 'hero_line' | 'hero_mark' | 'hero_light' | 'hero_lamp' | 'whole_house' | 'whole_house_front' | 'ground_at' | 'top_at' | 'feet_at' | 'roof_at'
  | 'world_edit' | 'world_forget' | 'paving_at' | 'world_kind' | 'edits_room'
  | 'merge_rows' | 'merged_words' | 'fine_cells' | 'fine_refused' | 'make_sector',
  | 'paged_room' | 'paged_confirm' | 'paged_predict_blast' | 'paged_predict_ack' | 'paged_predict_rollback'
  | 'world_trim_edited' | 'bay_street_faces_local' | 'bay_street_face_count'
  | 'bay_street_blade_edited' | 'bay_street_revision' | 'bay_road_epoch'
  | 'bay_wall_field' | 'bay_wall_field_words' | 'bay_far_wall_field' | 'bay_far_wall_begin' | 'bay_far_wall_step' | 'bay_far_wall_field_ptr' | 'bay_far_wall_field_words' | 'bay_bridge_field' | 'bay_bridge_field_words' | 'bay_road_field' | 'bay_road_field_words'
  | 'bay_upper_window_at' | 'bay_upper_window_ptr'
  | 'bay_sidewalks' | 'bay_sidewalk_words' | 'bay_tree_well' | 'bay_road_finish' | 'bay_marks_room'
  | 'world_road_step' | 'world_road_top' | 'surface4_at' | 'bay_bridge_y' | 'bay_tunnel_y'
  | 'world_edit_transient' | 'world_retire_edits' | 'world_set_focus' | 'world_podium'
  | 'world_memory_budget' | 'world_budget' | 'world_regrow' | 'core_mem_stat'
  | 'bay_room' | 'world_rules_load' | 'whole_house_count' | 'whole_house_lot_sig' | 'houses_near' | 'houses_near_ptr'
  | 'world_solid' | 'world_stops' | 'world_solid_box' | 'world_under' | 'world_los' | 'world_clear_way' | 'world_columns' | 'world_axis_hit' | 'rubble_tile'
>

/** Live Tier 2 simulation hooks wired into `frame()`, `updateLocalLights()`, and `startSound()` once loaded. */
export interface PlayHooks {
  readonly alive: import('../living.ts').Living
  readonly me: ReturnType<typeof import('../person.ts').person>
  /** The worker that moves what is loose, for the motion probe's timing (#1924); null in a shared world. */
  readonly moverWorker?: () => Worker | null
  /** How many times the world was put back: an answer of another age is not this world's. */
  readonly moverAge?: () => number
  readonly carEntry?: { readonly active: boolean; frame(dt: number): boolean }
  readonly beforeStunts?: (dt: number, interrupted: boolean) => void
  /** The notice of a car just delivered, once the frame has chosen the car F is for and moved the camera (summon.ts `sync`). */
  readonly sayDelivered?: () => void
  readonly stuntHud: ReturnType<typeof import('../stunts.ts').stunts>
  readonly gathering: ReturnType<typeof import('../gather.ts').gather>
  readonly grip: ReturnType<typeof import('../hands.ts').hands>
  readonly moving: Map<number, Piece>
  readonly getLying?: () => readonly { readonly piece: Piece; readonly shown: number }[]
  readonly shades: () => readonly import('../under.ts').Shade[]
  readonly wheelVehicles: () => WheelVehicle[]
  readonly groundUnder: (x: number, y: number, z: number) => number
  readonly groundSample: (x: number, z: number, out?: { y: number; kind: number }) => { y: number; kind: number }
  readonly drawAhead: (now: number) => void
  readonly fallOn: (dt: number) => void
  readonly stepSpells: (dt: number) => void
  readonly stepFight: (dt: number, v: View, rate: number) => void
  readonly drawSpells: (enc: GPUCommandEncoder, to: Offscreen, v: View, t: number) => ReturnType<typeof postFx> | null
  readonly combatOptics?: (to: Offscreen, v: View, t: number, night: number) => CombatOpticsInput | null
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
