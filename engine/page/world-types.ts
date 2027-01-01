// Shared types, constants, and pure column-ranking helpers for `engine/page/world.ts` (#140, #1883).
import type { Edit } from './edits.ts'
import { releaseBuffer } from './wasm.ts'
import type { Level } from './world-slots.ts'

export const WORLD_SIDE = 64
export const UNIFORM = 0x80000000
/**
 * What the shader reads for a slot whose sector is not made yet (MISSING, QUEUED or FLYING, #1616): a uniform sector of
 * kind 0. Every reader that decodes a word takes that for air (kind 0 is air), and no made sector has it (an all-air
 * sector's word is 0 with its mask bit clear, and a uniform answer of kind 0 is shown as that). Its mask bit is set and
 * its column's roof is the box's top, so the march (march-trace/core.ts) always comes to read it and goes on in the next
 * coarser box for that sector alone. Only the march, its beam and shading's neighbour probes look past `whole`.
 */
export const UNREADY = 0x80000000
/**
 * The longest a column that keeps failing (`{ failed }`) waits before it is asked again, ms (#330). It is waited for
 * 1, 2, 4, 8, 16 s and then this, for as long as it fails, never given up: out of memory is the commonest failure,
 * and a fresh worker often makes it. One given up on was a hole in the city and a world never whole.
 */
export const MOST_HOLD_OFF = 30_000

/**
 * How far a column is for asking, in its box's sectors (#704): the nearer of its distance from the eye (`ex, ez`) and
 * from where the eye is heading (`lx, lz`: the eye shifted along its velocity, held inside the box). `cx, cz` is the
 * column's middle, all in cells. A box that moves gains a whole face of columns at once; when the makers cannot make
 * them all before the eye is there (on Course 1 a metre of travel asks for about nine columns, at about 13 ms each),
 * the ones the eye is heading for are asked first, so the road ahead is whole while the face's far corners wait. With no lead
 * (`lx = ex, lz = ez`: standing, walking, or `leadAsks` off) it is the distance from the eye, as it was.
 */
export function askAway(cx: number, cz: number, ex: number, ez: number, lx: number, lz: number, size: number): number {
  const d = Math.hypot(cx - ex, cz - ez), a = Math.hypot(cx - lx, cz - lz)
  return (a < d ? a : d) / size
}

export interface ColumnAskRankInput {
  readonly far: number
  readonly levelIndex: number
  readonly inFrustum: boolean
  readonly inDriveCone: boolean
  readonly movingFast: boolean
  readonly farFrom: number
  readonly stale: boolean
  /** True when inside the next 200 m (2000 cells) forward driving cone at L0..L2 (#1613). */
  readonly forwardNear200m?: boolean
  /** True for L0 columns within the 28 m 360-deg immediate safety ring around the eye (#1659). */
  readonly nearL0Ring?: boolean
  /** True for L0 columns inside the active 30-deg forward driving cone (#1654). */
  readonly inCone30?: boolean
  readonly corridor?: number
  readonly skirt?: boolean
  readonly interior?: boolean
  /** True when a coarse column `>= farFrom` lies inside the near `farReachCells` fallback guard (#3200). */
  readonly inFarGuard?: boolean
}

/**
 * Guard radius (world cells) around the eye within which coarse levels `>= farFrom` stay populated
 * rather than being skipped to empty air by `farCovered` (#3200): `farModel` does not draw inside
 * `farReachCells`, so rays falling through `UNREADY` sectors in `farFrom - 1` (or below its vertical
 * span at high altitude) would otherwise drop straight to the analytic sea plane (`orSea`).
 */
export function farGuardRadiusCells(farReachCells: number, farFrom: number, fineScale = 1): number {
  if (!(farReachCells > 0)) return 0
  return farReachCells + ((WORLD_SIDE << Math.max(0, farFrom - 1)) * 2) / fineScale
}

/**
 * True when a coarse column `[colX0..colX1] × [colZ0..colZ1]` (world cells) at `levelIndex >= farFrom`
 * must stay populated as an `UNREADY` / high-altitude coarsening fallback instead of being skipped to
 * empty air by `farCovered` (#3200).
 */
export function inFarGuard(
  levelIndex: number,
  levelsLength: number,
  farFrom: number,
  farReachCells: number,
  fineScale: number,
  eye: readonly [number, number, number] | null,
  colX0: number,
  colZ0: number,
  colX1: number,
  colZ1: number,
): boolean {
  if (!(farReachCells > 0) || levelIndex < farFrom) return false
  if (levelIndex === levelsLength - 1) return true
  if (!eye) return false
  const guard = farGuardRadiusCells(farReachCells, farFrom, fineScale)
  const ex = eye[0] / fineScale
  const ez = eye[2] / fineScale
  const dx = ex < colX0 ? colX0 - ex : ex > colX1 ? ex - colX1 : 0
  const dz = ez < colZ0 ? colZ0 - ez : ez > colZ1 ? ez - colZ1 : 0
  return dx * dx + dz * dz <= guard * guard
}

export function columnAskRank(input: ColumnAskRankInput): number {
  if (input.stale) return -1
  if (input.nearL0Ring) {
    return input.inFrustum ? 0.05 * Math.max(0, input.far) : 1.1 + 0.08 * Math.max(0, input.far)
  }
  if (input.inCone30) return 0.15 + 0.12 * Math.max(0, input.far)
  if (input.corridor) return 0.15 * Math.max(0, input.far) + 6 * (1 - input.corridor)
  if (input.skirt) return 1.8 + Math.max(0, input.far) * 0.12
  const inForward = input.movingFast && input.inFrustum && input.inDriveCone
  const levelBias = inForward ? input.levelIndex * 0.15 : -input.levelIndex * 0.05
  // Keep all non-stale ranks >= 0 so `stale` (-1) always wins, while prioritizing L0/L1/L2 inside the next 200 m forward cone (#1613).
  const near200Penalty = input.forwardNear200m
    ? (input.levelIndex === 0 ? 0 : input.levelIndex === 1 ? 3.0 : 4.5)
    : 6.0
  const conePenalty = input.movingFast && !input.inDriveCone ? 6 : 0
  return (input.interior ? 15 : 0) + Math.max(0, input.far + levelBias) + near200Penalty + conePenalty + (input.inFrustum ? 0 : 25) + (input.levelIndex >= input.farFrom && !input.inFarGuard ? 100 : 0)
}

/** A column's key in the maps of what to hold off and retry: a number, so a replan makes no string for each column. */
export const columnKey = (level: number, sx: number, sz: number) => level * 4294967296 + (sx & 0xffff) * 65536 + (sz & 0xffff)

/** Camera horizontal frustum for frustum-first sector scheduling and `seen.near` readiness (#840). */
export interface WorldFrustum {
  /** Camera eye in finest cells. */
  readonly eye: readonly [number, number, number]
  /** Camera unit forward vector. */
  readonly forward: readonly [number, number, number]
  /** Camera unit right vector. */
  readonly right: readonly [number, number, number]
  /** Camera horizontal half-FOV tangent (`tanHalf * aspect`). */
  readonly tanHalfX: number
}

export interface WorldOptions {
  /** Sectors a side of every box: across, up, deep. Multiples of 4. */
  grid: readonly [number, number, number]
  /** Optional per-level box dimensions (multiples of 4); overrides `grid` for each level index when provided (#1654). */
  levelGrids?: readonly (readonly [number, number, number])[]
  levels: number
  /** How many words of trees the GPU keeps. */
  poolWords: number
  /** Optional compiled roadFinish function supplied by the game. */
  roadMaterial?: string
  /** Surveyed facades can run diagonally across the cell grid. */
  surveyedWalls?: boolean
  workers: number
  /** How many times finer than the core's own the finest cells here are (#259, an experiment; worker.ts). */
  fine?: number
  /** Whether cells may hold cells a quarter their size (#259, an experiment): the marcher then walks them (march-trace/common.ts `fineCellWgsl`). */
  bricks?: boolean
  /** In how many of the finest boxes a generated building's cells may hold quarters: 0, 1 or 2. Unsaid, as the pool has room (paged-bricks.ts `houseQuartersFor`, #2844). */
  houseQuarters?: number
  /** @deprecated Removed in #1876 (Zero Legacy P1a); kept as `false` only until march-trace/common.ts drops its read. */
  readonly brickmap?: false
  /** BMD2 receiver module for the paged Sparse Brick Volume world. */
  pagedCore?: WebAssembly.Module
  /** With `bricks`, unless `finesun=0`: the sun's maps say where a cell of finer cells is, so that its shadow is asked of the world at its own grain (march.ts `sunlitText`). */
  fineSun?: boolean
  /** Not yet `bricks`, and to become so by itself when the first edit of finer cells comes (#372): `fineSun` is then set to this. A world with nothing finer in it pays nothing for the switch. */
  bricksLater?: { fineSun: boolean }
  /** Edits, one after another, as one edit of rows that leaves the column from x0, z0 to x1, z1 the same in the copy `lod` times coarser when put after their balls and blasts (the core's `merge_rows`). */
  merge(edits: readonly Edit[], lod: number, x0: number, x1: number, z0: number, z1: number): Edit
  /** Maximum total `Edit.words` byte budget kept in `World.edits` before retiring oldest distant `Runs`/`Rows` edits (#544). Defaults to 3 MiB on phone, Infinity otherwise. */
  maxEditsBytes?: number
  /** Maximum WASM linear memory (bytes) a maker worker may reach before lossless idle retirement & replacement (#544). Defaults to 24 MiB on phone, Infinity otherwise. */
  maxWorkerWasmBytes?: number
  /** Minimum ms between lossless maker worker recycles (#544). Defaults to 10_000 ms on phone, 20_000 ms otherwise. */
  recycleCooldownMs?: number
  /** Enables compact phone 8×8 L0 symmetric centering (#1659). Defaults to `DEVICE === 'phone'`. */
  compactL0?: boolean
  /** Pure Studio Podium world mode (#630): flat floor + turntable with zero buildings/roads. */
  podium?: boolean
  /** The street's lamps, signs and poles are cells in this picture: whoever draws it has no shapes of its own for them (#1450). */
  furnitureAsCells?: boolean
}

/** A column the plan wants made: sectors `y0..y1` of column `sx, sz` of box `level`. */
export interface ColumnAsk { level: number; sx: number; sz: number; y0: number; y1: number; rank: number }

export function isRim(l: Level, x: number, y: number, z: number): boolean {
  const o = l.origin, g = l.grid
  return x === o[0] || x === o[0] + g[0] - 1 || y === o[1] || y === o[1] + g[1] - 1 || z === o[2] || z === o[2] + g[2] - 1
}

/** One number for a column of sectors. */
export const column = (sx: number, sz: number) => (sx + 0x200000) * 0x400000 + (sz + 0x200000)

/** Structured reason for the most recent sector-maker loss (#392). */
export interface MakerFailure {
  cause: 'failed' | 'error' | 'stalled' | 'silent'
  message: string
  stack?: string
  level?: number
  sx?: number
  sz?: number
}

export interface WorldStats {
  ready: number
  wanted: number
  /** Sectors shown as they were while they are made again after an edit. */
  stale: number
  flying: number
  poolUsed: number
  poolWords: number
  made: number
  makeMs: number
  full: number
  /** How many times a sector made here refused an edit of finer cells whole (#259): the switch is off, or the sector's limits (the core's scratch.rs). The edit is still in the list, and other sectors may show it. */
  refused: number
  /** Makers of sectors that failed and were hired again (#450). */
  crashed: number
  /** Cause, message, optional stack and column of the latest maker loss (#392). */
  lastFailure: MakerFailure | null
  /** Columns made while a tile they need had not come: each is made again later. */
  lacking: number
  wholeLevels: number
  /** For each box: sectors made, the workers' time making them (ms), and the words of trees it now keeps. */
  boxes: { made: number; ms: number; words: number }[]
  /** Columns' edits sent to a maker to be merged (`tidyOnMakers`, #704), the merges kept, and those let go (the column's edits changed meanwhile, or the maker failed). */
  tidiesAway: number
  tidiesKept: number
  tidiesDropped: number
  /** Count of near-frustum L0 columns encountered un-uploaded after `seen.near` (#1613). */
  lateSectorInFrustum: number
  /** Hot GPU sectors restored directly from the 10-15 s breadcrumb cache on U-turn with zero re-baking (#1617). */
  breadcrumbHits: number
  /** Stale queued asks cancelled when they swung behind the camera during a turn burst (#1617). */
  turnBurstCancelled: number
}

/** A maker of sectors as the world keeps it: how many asks it has in hand, which, when each was sent, its last reported WASM bytes, whether it is draining to recycle, and how to let it go. */
export interface Maker {
  worker: Worker
  busy: number
  asked: Set<number>
  askedAt: Map<number, number>
  askedInfo: Map<number, { level: number; sx: number; sz: number }>
  pillarIds: Set<number>
  wasmBytes: number
  baseWasmBytes: number
  consecutiveHardRecycles: number
  retiring: boolean
  lastTrimAt: number
  softDeferStartAt: number
  lastTiles: [string, string, string]
  lose: (failure?: MakerFailure, wait?: number) => void
}

/** Queued retry record for a column built while a Bay tile was still missing (#450). */
export interface AgainEntry {
  level: number
  sx: number
  sz: number
  y0: number
  y1: number
  id: number
  due: number
}

// Even a small hit can be structural. Keep the whole support volume
// until the mover classifies it. The wide pass snaps to 64-cell sectors
// and can continue into higher storeys.
export function needsSupportCheck([x0, y0, z0, x1, y1, z1]: Edit['box'], hit: Edit): boolean {
  const [, x, y, z, radius] = hit.words
  const wide = radius >= 12
  const side = wide ? 192 : 80
  const below = wide ? 128 : 48
  return x - side < x1 && x + side > x0 && y - below < y1 && (wide || y + 176 > y0) &&
    z - side < z1 && z + side > z0
}

/** Shared zero-run words buffer replacing pruned distant `Runs`/`Rows` edits on phone while preserving each tombstone's `box` so `world.swap([])` and `sun.spoil()` still invalidate every resident GPU sector and shadow tile (#544). */
export const PRUNED_WORDS = Int32Array.of(2, 0)
export const RETIRED_EDIT: Edit = { words: PRUNED_WORDS, box: [0, 0, 0, 0, 0, 0] }

/** Releases an exclusively owned `Edit.words` backing store synchronously on retirement/pruning (#544). */
export function releaseOwnedEditWords(edit: Edit): void {
  const w = edit.words
  if (w !== PRUNED_WORDS && w.byteLength > 0 && w.byteOffset === 0 && w.byteLength === w.buffer.byteLength) {
    releaseBuffer(w.buffer)
  }
}
