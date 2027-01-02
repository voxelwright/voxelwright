// Shared avatar and rendering contracts for the page, Studio and skinned renderers.
import type { DrawnBody } from './ragdoll-bridge.ts'
import type { Offscreen } from '../probe/gpu.ts'
import type { CharacterAsset } from './character-format.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import type { Emote } from './emotes.ts'
import type { GhostDraw } from './ghost-look.ts'
import type { VoxelGIPass } from './gi.ts'
import type { OverlayTemporal, View } from './march.ts'
import type { Person } from './people.ts'
import type { Takes } from './traverse.ts'
import type { SfSpecialistSkin } from './sf-resident-roster.ts'

/** What is asked of somebody the eye may be too near to (`Person.nearEye`): `close` while it is near enough to ask, and the answer: how much of them is drawn, and `hidden` for none of it. */
export interface NearEye { close: boolean; hidden: boolean; fade: number; /** Whether what they wear and carry is drawn, which has no fade of its own, and since when enough of them has been for it to come back (seconds), NaN while it has not. */ gear: boolean; enough: number; /** When it last came back, and how long there must be enough of them for it to (seconds). */ geared: number; gearWait: number; /** Whether the near edge of the picture would cut them, or would have a moment ago. */ cut: boolean; /** Since when nothing has been near the eye's edge (seconds), NaN while something is. */ clear: number; /** When they were last shown again, and how long they must be clear to be (seconds). */ shown: number; wait: number; /** When they last came back into sight (seconds), and how far the eye is from their head (cells). */ back: number; off: number }
/** The eye of a picture, for near-eye.ts. */
export interface EyeView { eye: ArrayLike<number>; right: ArrayLike<number>; up: ArrayLike<number>; forward: ArrayLike<number>; tanHalf: number; /** How wide the picture is for its height. */ aspect: number }


export interface CharacterClipOverride {
  /** Exact clip name or canonical key (`'idle'`, `'walk'`, `'run'`, `'sprint'`, `'jump'`, `'wave'`, `'drive'`, `'rifleAim'`, ...). */
  clip: string | null
  /** Playback speed multiplier (default `1`). */
  speed?: number
  /** Pause playback at current or fixed `time`. */
  paused?: boolean
  /** Fixed seek time in seconds (when defined, overrides clock advance). */
  time?: number
}

export interface CharacterModelInfo {
  readonly id: string
  readonly name: string
  readonly source: string
  readonly vertices: number
  readonly triangles: number
  readonly joints: number
  readonly clips: readonly string[]
  readonly clipAliases: CharacterAsset['clipAliases']
  readonly bytes: number
  readonly uploadMs: number
  readonly heightCells: number
}

/** Places on a drawn body (world cells). */
export type DrawnJoints = Readonly<Record<'hips' | 'crown' | 'palmL' | 'palmR' | 'ankleL' | 'ankleR', readonly [number, number, number]>>

export interface CharacterRendererStats {
  readonly loadedModels: readonly CharacterModelInfo[]
  readonly playerAvatar: string | null
  readonly npcDefaultAvatar: string | null
  readonly npcAssignments: number
  readonly drawnInstances: number
  readonly drawnTriangles: number
  /** Skinned bodies drawn into the dynamic sun shadow map this frame (0 with `?charShadows=0`). */
  readonly shadowCasters: number
  /** Skinned bodies lit by their own GI ambient probe this frame (0 where GI did not run, or with `?charGi=0`). */
  readonly giProbed: number
  readonly activePlayerClip: string | null
  readonly activePlayerUpperClip: string | null
  readonly activePlayerTime: number
  readonly override: CharacterClipOverride | null
  readonly lastError: string | null
  /**
   * Last frame's declined claims for people who have a character (the player, the city's roster) by reason (#1059):
   * each is a person not drawn this frame (#1097: never the voxel figure instead). `far` and `slots` are budget, the
   * rest are faults to remove.
   */
  readonly declined: Readonly<Record<string, number>>
  /** This frame's draw radius for non-player characters (cells): the least of the range, the size on screen and the crowd budget. */
  readonly drawRadius: number
  /** Last frame: the farthest non-player character drawn, and the nearest one with a character left out for range or slots (cells, -1 for none). */
  readonly farthestDrawn: number
  readonly nearestLeftOut: number
}

/** How `claim` places a person this frame: drawn skinned, or hidden until a rigged character claims them. */
export type CharacterPlacement = 'skinned' | 'hidden'

/** The rods a body is given as in `CharacterRenderer.selfLit`, and the floats they and the place it stands on take. */
export const SELF_LIT_LIMBS = 13
export const SELF_LIT_FLOATS = 4 + SELF_LIT_LIMBS * 8

/** Maximum resident GPU character models kept on phones before LRU eviction of idle skins (#544). */
export const PHONE_MAX_CHAR_MODELS = 8

/** Inactivity/stall timeout (ms) for `.chr` fetches: aborts when zero headers/bytes arrive for this window, reset on headers and every non-empty chunk (#3252, #3286). */
export const CHAR_FETCH_STALL_TIMEOUT_MS = 15_000

/** Outer safety cap (ms) across a single `.chr` fetch+read so an adversarial trickle cannot hang forever while healthy 1.6 Mbps links (~56 s) finish cleanly (#3286). */
export const CHAR_FETCH_MAX_TOTAL_MS = 180_000

/** Default pack fetch inactivity/stall timeout (ms) on both phone and desktop (#3252, #3286). */
export const DEFAULT_CHAR_FETCH_TIMEOUT_MS = CHAR_FETCH_STALL_TIMEOUT_MS

export interface CharacterLoadOptions {
  readonly force?: boolean
  /** Optional inactivity/stall timeout (ms) for this load (reset on response headers and every non-empty chunk; defaults to `CHAR_FETCH_STALL_TIMEOUT_MS`, #3286). */
  readonly timeoutMs?: number
  /** Optional outer safety cap (ms) across the entire fetch+read (defaults to `CHAR_FETCH_MAX_TOTAL_MS`, #3286). */
  readonly maxTotalMs?: number
  /** Optional external abort signal for cancelling a load cleanly. */
  readonly signal?: AbortSignal
  /**
   * Controls phone serialization via `withPhoneCharLoadSlot`:
   * - `'full'` (default): holds the phone slot across fetch + decode + GPU upload.
   * - `'decode-only'`: lets slow network fetches run without blocking backup/nearby downloads while still serializing CPU parse & GPU upload one pack at a time (#3286).
   */
  readonly slotMode?: 'full' | 'decode-only'
}

export interface CharacterRenderer {
  /** Resolves the avatar id that should draw this `Person`, or `null` when none is loaded/assigned yet. */
  avatarFor(p: Person): string | null
  /** Resolves the preferred avatar id this `Person` wants to wear even before it has finished loading (#3286). */
  preferredAvatarFor?(p: Person): string | null
  /** Active clip donor slugs (`sfDonorSkins`) that `stepLoans` keeps pinned in GPU memory (#3286). */
  donorSlugs?(): readonly string[]
  /** Character ids currently downloading/decoding in-flight so preload budgeting never overshoots phone caps (#3286). */
  inFlightIds?(): readonly string[]
  /** Timestamp (`performance.now()`, ms) of the last response header or non-empty body chunk received for an in-flight load of `id`, or `null` if idle / no bytes yet (#3286). */
  lastProgressAt?(id: string): number | null
  /** True when any id in `ids` is currently in-flight and received headers or body bytes within the last `withinMs` ms (#3286). */
  hasActiveProgress?(ids: readonly string[], withinMs: number): boolean
  /** True when `p` has a loaded skin AND all clips required right now so `claim(p)` can draw skinned without declining (#3286). */
  canDrawNow?(p: Person): boolean
  /** Synchronously bakes immediately-needed borrowed clips (`phoneRead`, `sit`, `drive`, `walk`) for nearby spawn pedestrians behind the loader (#3286). */
  prepareInitialClips?(people: readonly Person[]): void
  /** Loads (or returns cached) a character model from a URL (`.chr` or `.glb`) or manifest name. Pass `{ force: true }` to bypass cache on re-import. */
  load(nameOrUrl: string, opts?: CharacterLoadOptions): Promise<CharacterModelInfo>
  /** Loads a character model directly from raw bytes (`.chr` or `.glb`), e.g. from drag-and-drop. */
  loadBuffer(id: string, buffer: ArrayBuffer, source?: string): Promise<CharacterModelInfo>
  /** Sets the local player's avatar (pass `null` to clear). */
  setPlayerAvatar(nameOrUrl: string | null, opts?: { force?: boolean }): Promise<CharacterModelInfo | null>
  /** Pins a preloaded animated backup avatar so LRU eviction on phone never discards it during gameplay (#3286). */
  setBackupAvatar?(avatarId: string | null): void
  /** Overrides default pack fetch timeout (ms) for renderer-initiated loads such as clip donor loans (#3286). */
  setFetchTimeoutMs?(ms: number): void
  /** The recordings the player's body can climb by (traverse.ts): empty until a character is equipped. */
  playerTakes(): Takes
  /** How often a shoe of the player's has come down so far: NaN while they are not drawn, or by clips that do not say. */
  playerTreads(): number
  /** Sets an optional default avatar for all NPCs (pass `null` to clear). */
  setNpcDefaultAvatar(nameOrUrl: string | null, opts?: { force?: boolean }): Promise<CharacterModelInfo | null>
  /** Assigns a specific loaded avatar id to a single NPC seed (`null` clears). */
  setNpcAvatar(seed: number, avatarId: string | null): void
  /** Assigns the city's resident roster. Models load when the camera gets close enough to use them. */
  setResidentRoster(slugs: readonly string[], specialists?: readonly SfSpecialistSkin[]): void
  /** Forces/previews a specific animation clip on the player (or `null` for automatic gameplay locomotion). */
  setClipOverride(override: CharacterClipOverride | null): void
  /** Holds one NPC (by seed) in a clip, as `setClipOverride` does the player (`null` returns it to its own locomotion). */
  setNpcClip(seed: number, override: CharacterClipOverride | null): void
  /**
   * Begins collecting skinned persons for the current frame (called by `people.ts` at start of `prepare`); `tanHalf` is
   * the view's, which sets how far a body stays big enough on screen to draw.
   */
  beginFrame(anchor: readonly [number, number, number], seconds: number, tanHalf?: number): void
  /**
   * Places a `Person` for this frame (`distCells` = distance from camera eye). Every person renders skinned or,
   * past the draw radius, crowd budget, or while loading, stays hidden (#1097/#3252); canopies hang over the
   * skinned body (#2405: `people.ts` `drawCanopy`).
   * `from`: the eye of the picture, for one it may be too near to (`Person.nearEye`).
   */
  claim(p: Person, distCells?: number, from?: EyeView): CharacterPlacement
  /** The body of `seed` as it was drawn in this frame or the last, or null if it was not: what a fall starts from (#1405). */
  drawnBody(seed: number | 'own'): DrawnBody | null
  /** Where the hands, feet and head of `seed` (or the player) were drawn in this frame or the last, for the checks. */
  drawnJoints(seed: number | 'own'): DrawnJoints | null
  /** Uploads instance & joint palettes for all claimed characters and prepares pipelines. */
  prepare(to: Offscreen, view: View, temporal?: OverlayTemporal): boolean
  /** Records skinned character draws into the shared TBDR overlay render pass. */
  record(pass: GPURenderPassEncoder): void
  /** Adds the people in passive mode, which `record` leaves out: ghost-look.ts `drawGhosts`. */
  ghosts?(out: GhostDraw[]): void
  /** Records albedo-demodulation aux pass for TSR (`march.surfaceAuxView`). */
  recordAux(pass: GPURenderPassEncoder): void
  /** Whether skinned people cast their own bodies into the dynamic sun shadow map (`?charShadows=0` turns it off). */
  readonly castsOwnShadows: boolean
  /**
   * Readies this frame's skinned casters for `shadows`' cascades (after `shadows.updateView`, before `render`).
   * Returns true when there is anything to draw with `recordShadow`.
   */
  castShadows(shadows: DynamicShadows): boolean
  /** Draws this frame's skinned bodies, depth only, into one cascade pass of the dynamic sun shadow map. */
  recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1): void
  /**
   * The bodies of this frame whose own surfaces already answer for the sun on them (#2498), nearest first, as rods with
   * round ends measured from `eye` (cells): `SELF_LIT_FLOATS` each into `out`, laid out as character-limbs.ts
   * `writeLimbs` says. Returns how many. The screen's contact shadows leave them alone, since that pass knows only
   * their flat triangles. Ask only in a frame that has prepared its people.
   */
  selfLit?(eye: readonly number[], out: Float32Array): number
  /**
   * Everyone whose own pixels are in this frame's picture, in the same form and order: whatever their pack says of its
   * surfaces, up to the second level of detail. Left out are people inside an enclosed car, from the moment its door has
   * shut on them (its body covers them). A blended ghost is in it: the depth there is theirs, and the colour is theirs
   * over what stands behind. What car-reflections.ts reflects (#3140).
   */
  reflected?(eye: readonly number[], out: Float32Array): number
  /** Says whether this frame's dynamic sun shadow map was drawn (so the colour pass samples it, never a stale one). */
  setDynamicShadowLive(live: boolean): void
  /**
   * Traces this frame's bodies' ambient probes through the voxel GI's radiance cache (#1066). Call after the march's
   * GI inject and before the overlay pass, with the GI pass only when it ran this frame (`march.giRan`); with `null`
   * the bodies keep the scene-wide ambient and night fill. The probe pipeline is built on first use.
   */
  recordGiProbe(encoder: GPUCommandEncoder, gi: VoxelGIPass | null): void
  /** Sets the active Track C character PBR LOD tier (`'low' | 'med' | 'high'`, #1600). */
  setPbrLod(lod: 'low' | 'med' | 'high'): void
  /** The emotes the donor pack holds (#1968): empty until it has loaded. */
  readonly emotes: readonly Emote[]
  /** Current status & diagnostics. */
  stats(): CharacterRendererStats
  /** Unloads a cached character model by id (or all models if omitted). */
  unload(id?: string): void
  /** Releases all GPU buffers, textures, and cached character models for device teardown/recovery. */
  destroy?(): void
}
