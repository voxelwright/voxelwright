import type { SignStyle } from './storefront-signs.ts'

export interface RawShop {
  n: string
  c: string
  t: string
  x: number
  z: number
  nx: number
  nz: number
  w: number
  sw: number
  h: number
  s: number
  p: string
  bl: number
  br?: string
  po?: number
  out?: number
  /** Street address or street name from open-data extract (for map search & location disambiguation). */
  a?: string
  /** Full display name when longer than the storefront sign short label `n`. */
  fn?: string
  /** The fascia's width its neighbours on the wall leave it, metres; 0: it has none (sign-slots.ts `settleSlots`). */
  fw?: number
  /** Its name goes on the board its building hangs there (`tenancies`), at this place in cells, and it hangs none itself. */
  board?: readonly [number, number, number]
  /** Untenanted orthogonal wraparound board(s) of the same corner shop unit, which carry the corner tenant's name too (#3231). */
  wrapBoards?: readonly (readonly [number, number, number])[]
  /** How far along its wall its blade hangs then, metres: at a post of its front, clear of the board. */
  ba?: number
}

export interface PlazaConfig {
  pav: number
  arch: number
  lit: number
  deck: number
  stalls: number
  tables: number
  planters: number
  bollards: number
  lib: number
  fnt: number
  crowd: number
  perf: number
  acc: string
  bg: string
  ink: string
}

export interface RawPlaza {
  id: string
  n: string
  label: string
  sub: string
  t: string
  x: number
  z: number
  ex: number
  ez: number
  nx: number
  nz: number
  lu: number
  lv: number
  a: number
  p: [number, number][]
  k?: [number, number, number][]
  bn?: [number, number][]
  bk?: [number, number][]
  fn?: [number, number][]
  wt?: [number, number][]
  mk?: number
  cfg: PlazaConfig
  hero?: number
}

export interface PlacesPayload {
  version: number
  frame: string
  credits?: string
  styles: [string, string, string, string, SignStyle['font'], number][]
  shops: RawShop[]
  plazas: RawPlaza[]
}

export interface NeighborhoodLand {
  memory?: WebAssembly.Memory
  world_trim_edited?(x: number, y: number, z: number, u: number, v: number, w: number): number
  bay_street_faces_local?(x: number, z: number): number
  bay_street_face_count?(): number
  bay_street_blade_edited?(index: number, pier: number, x: number, z: number): number
  bay_street_revision?(): bigint
  whole_house?(i: number, which: number): number
  whole_house_count?(): number
  whole_house_lot_sig?(): bigint
  whole_house_front?(i: number, k: number, which: number): number
  houses_near?(x: number, z: number, radius: number): number
  houses_near_ptr?(): number
  /** The top solid cell. What stands there stands on `surface4_at`, a cell or two higher. */
  ground_at(x: number, z: number): number
  /** The visible surface, in quarter cells. */
  surface4_at?(x: number, z: number): number
  feet_at(x: number, z: number): number
  top_at(x: number, z: number): number
  world_kind(x: number, y: number, z: number): number
}

/** The height of the ground people see in a column, in cells: what a thing stands on. `ground_at` is the top solid cell
 *  under it, a cell lower on open ground and two on a pavement behind its kerb. */
export const pavementAt = (land: Pick<NeighborhoodLand, 'ground_at' | 'surface4_at'>, x: number, z: number): number =>
  land.surface4_at ? land.surface4_at(x, z) / 4 : land.ground_at(x, z) + 1
