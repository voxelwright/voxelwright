import type { Target } from '../../probe/gpu.ts'
import type { DeformState } from '../crash-field.ts'
import type { CrashOpening } from '../crash-opening.ts'
import type { DynamicShadows } from '../dynamic-shadows.ts'
import type { WornHero } from '../hero-vehicle.ts'
import type { HiZSnapshot } from '../hiz-cull.ts'
import type { LocalLightSink } from '../lights.ts'
import type { OverlayTemporal, View } from '../march.ts'
import type { SortedFaces } from '../sort-faces.ts'
import type { Born } from '../told.ts'

/** One body as the GPU holds it. */
export interface Piece {
  born: Born
  /** A living look keeps its intact fine skin for a local break and repair. */
  skin?: Uint16Array
  hero?: WornHero
  opening?: CrashOpening
  /** Its middle of mass in the world's finest cells, and its turn (x, y, z, w). */
  pos: [number, number, number]
  rot: [number, number, number, number]
  /** How big one of its cells is, in the world's cells. */
  cell: number
  /** A thing not yet made, drawn pale and seen through. */
  ghost?: boolean
  /**
   * Its hero mesh is drawn in its place (a sleeping street car of a mesh model, street-mesh.ts, #584): left out of
   * the colour, glass and probe passes, still a shadow caster. Its lamp cells light nothing: the mesh's own lamps do.
   */
  meshDrawn?: boolean
  /** With `meshDrawn`: its mesh casts no shadow of its own, and its cells go on casting theirs (a felled tree, fallen-trees.ts). */
  cellsCast?: boolean
  /** True when this dynamic body is rendered directly by the Phase 4A/4C tile-binned GPU Dynamic SBV renderer (#1778). */
  sbvDrawn?: boolean
  /** Its lamps have no current: its lamp cells light nothing (a street lamp that was knocked down, street-furniture.ts). */
  unlit?: boolean
  /**
   * Dynamic vehicle lamp state (#26): `[brake, reverse, headlight, frontAxis]`.
   * `brake` 0..1.5 (1 braking, >1 handbrake), `reverse` 0..1, `headlight` 0..2 (1 low beam, >1 high beam),
   * `frontAxis` 1:+x, 2:-x, 3:+z, 4:-z (0 or omitted: inactive static lamp material).
   */
  lamps?: [number, number, number, number]
  /** True when this vehicle is parked / engine off so hero running DRLs and tail lamps stay dark. */
  parked?: boolean
  /** False when a patrol vehicle's emergency lightbar and strobes are switched off (e.g. parked). */
  strobes?: boolean
  /** Its detail atlas (#257): what `Pieces.detail` answered for it, plus how many of the atlas's texels lie along one of its cells (4 for a look of 2.5 cm, 8 for one of 5 cm). None: its cells' own colours. */
  detail?: number
  /** Its crash-field impacts, scuffs and cracks (#37, #1147, crash-field.ts), kept by whoever records what struck it; none or zero impacts draws it as made. */
  deform?: DeformState
  /** Per-window crack origins `[front, rear, left, right]` in this piece's own cells (#61). None: glass is whole. */
  cracks?: (readonly [number, number, number] | null)[]
  /** Per-corner lamp mask `[FL, FR, RL, RR]` in `0..1` (`0` = dead, `1` = healthy, #584). */
  lampMask?: readonly [number, number, number, number]
  /** Offset from cropped skin coordinates back into the full vehicle fine grid (in fine cells, #584). */
  texOffset?: readonly [number, number, number]
  /** Full uncropped fine grid size `[w, h, d]` when rendering a cropped skin piece (#584). */
  detailSpan?: readonly [number, number, number]
  /** Bypasses detail-atlas depth occlusion for thin detached/cropped panels (#584). */
  croppedDetail?: boolean
  /** Charred soot factor in `0..1` for burned vehicle hulks (#584). */
  charred?: number
  /** Front-left (driver) door swing angle in radians (`0` closed, positive = swung outward, #1279). */
  doorFL?: number
  destroy(): void
}

/** Per-frame culling telemetry for `pieces.ts` (#165, #1495). */
export interface PiecesStats {
  total: number
  visible: number
  culled: number
  faces: number
  glassPieces: number
  lastPrepareMs: number
  indirectCandidates: number
  indirectDraws: number
  directDraws: number
  hizActive: boolean
  megaSlabFaces: number
  megaSlabCap: number
}

export type PieceDebugView = 'beauty' | 'role' | 'material' | 'atlas' | 'normal' | 'deform'

export interface Pieces {
  /** share: its faces may be drawn from one buffer with every other piece made from the same `born.faces`. */
  add(born: Born, share?: boolean): Piece
  /** Read-only snapshot of live Piece handles currently managed by this renderer (#630). */
  list(): readonly Piece[]
  /** Takes a look's detail atlas (#257, sf/detail.mjs: 1416 x 1040, premultiplied), once a key (or replacing an existing layer when `replace` is true), and answers what a piece's `detail` is to be before the texels a cell are added. */
  detail(key: string, image: ImageBitmap, replace?: boolean): number
  /**
   * Gives a piece made unshared new faces (and smooth words) for the same look: its square faces once its smooth ones
   * are made (#38). Nothing for one destroyed. `sorted` is those faces already sorted (`sortFaces` with no dents,
   * openings or hero, by the worker that made them, #958); without it they are sorted on this thread.
   */
  refit(piece: Piece, faces: Uint32Array<ArrayBuffer>, smooth?: Uint32Array<ArrayBuffer>, sorted?: SortedFaces): void
  /** Culls visible pieces (6-plane sphere + tight AABB, zero-GC) and writes per-piece uniform/deformed-mesh buffers before a render pass begins. Optional `ring` selects a dynamic-offset ring slot & tube-lights buffer so reflection + main passes share one submit (#1495). Returns true when at least one piece will draw. */
  prepare(
    to: Target,
    view: View,
    sun: readonly [number, number, number],
    mirrors?: boolean,
    encoder?: GPUCommandEncoder,
    temporal?: OverlayTemporal,
    advanceHistory?: boolean,
    ring?: { readonly append?: boolean; readonly tubeLights?: GPUBuffer },
  ): boolean
  /** Dispatches GPU compute frustum + angular + Reversed-Z Hi-Z occlusion culling and visible-face compaction for prepared mega-slab pieces (#1495). */
  dispatchCull(encoder: GPUCommandEncoder, hiz?: HiZSnapshot | null): boolean
  /** Records the prepared solid faces into an active `(to.color, to.depth)` render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Records the prepared glass into the same pass, after everything solid that may be seen through it (people, signs, crumbs): its nearest pane's depth is written. */
  recordGlass(pass: GPURenderPassEncoder): void
  /** True when at least one visible piece requires transparent multi-pass voxel glass in `recordGlass` (#957). */
  readonly hasGlass: boolean
  /** Diagnostic toggle for A/B benchmarking direct vs GPU-driven indirect culling (default true). */
  gpuIndirectEnabled: boolean
  /** Workbench-only lazy shader probe for solid piece faces matching `depthView`. */
  probeSolid(pass: GPURenderPassEncoder, queryBuf: GPUBuffer, outBuf: GPUBuffer, depthView: GPUTextureView): void
  /** Workbench-only lazy shader probe for nearest glass panes matching `depthView`. */
  probeGlass(pass: GPURenderPassEncoder, queryBuf: GPUBuffer, outBuf: GPUBuffer, depthView: GPUTextureView): void
  /** mirrors: false is the M key's mirrors off, under which glass is seen through, tinted, mirroring nothing. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, sun: readonly [number, number, number], timing?: GPURenderPassTimestampWrites, mirrors?: boolean, sharedPass?: GPURenderPassEncoder): void
  /** Returns latest culling telemetry snapshot (zero-GC). */
  stats(): PiecesStats
  /** Automatically emits local lights for every non-vehicle piece containing LAMP (material 15) voxels (robotaxi LiDAR domes, traffic signals, depot canopies, conjured lamps). */
  emitLights(sink: LocalLightSink): void
  /** Queues active nearby non-ghost pieces as dynamic directional shadow casters (exact merged faces for closest hero pieces in Cascade 0, OBB boxes for mid-range pieces). Returns true when exact mesh draws are queued. */
  castShadows(shadows: DynamicShadows, view: View): boolean
  /** Records exact merged-face shadow draws prepared by `castShadows()` into a dynamic-shadow cascade render pass. */
  recordShadowMeshes(pass: GPURenderPassEncoder, cascade: 0 | 1): void
  readonly count: number
  /** How many faces are drawn a frame. */
  readonly faces: number
  /** Whether faces with smooth words are lit by them (#38); off draws every face by its square normal. */
  smooth: boolean
  /** Whether a smooth face's corners are moved onto the surface its cells were cut from (#257); off leaves its stairs as they are, lit smooth. */
  shaped: boolean
  /** False-color inspection mode (`'beauty'`, `'role'`, `'material'`, `'atlas'`, `'normal'`, `'deform'`) (#630). */
  debugView: PieceDebugView
  /** Diagnostic (`engine.off` `fineFar`, #957): pieces whose middle is farther than this from the eye, in world cells, are not drawn. Infinity draws all. */
  farCut: number
  /** Releases all GPU buffers, textures, slabs, and piece resources owned by this renderer (#1495). */
  destroy(): void
  warm?(): Promise<void>
  /** Keep colour rendering until the velocity attachments for a requested TSR switch are ready. */
  ensureVelocity?(): boolean
  warmReflection(): Promise<void>
  /** Exercises compiled solid + glass (`fs_near`, `fs_tint`, `fs_glint`, and `_vel`) pipelines on hidden targets (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly velocityView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly deferDestroy: (resource: { destroy(): void }) => void
    },
  ): boolean
}

// Renderer-private storage. Public handles always point at the same Held object.
export interface FaceSlab { buffer: GPUBuffer; free: { at: number; size: number }[]; used: number; cap: number; isMega: boolean }
/** count: all its faces; first: base instance offset in `faces`; glass: how many of them, the last ones, are glass. */
export interface Faces { faces: GPUBuffer; first: number; count: number; glass: number; hasLamp: boolean; slab?: FaceSlab; slabSize?: number }
export interface Shared extends Faces { users: number }
export interface Held extends Piece {
  bent?: {
    state?: DeformState
    revision?: number
    repairEpoch?: number
    hero?: WornHero
    nose?: CrashOpening
    mesh: Faces
    sharedHero?: { map: Map<string, Shared>; key: string; held: Shared }
    usedAt: number
    /** The drawn frame its faces were sorted on (`BENT_GAP`). */
    sorted: number
  }
  faces: GPUBuffer
  first: number
  count: number
  glass: number
  hasLamp: boolean
  held: Shared
  slot: number
  prevPos: [number, number, number]
  prevRot: [number, number, number, number]
  hasPrev: boolean
}
