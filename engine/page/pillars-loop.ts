// Wave 2C-3 live orchestration for all 11 pillars (#601):
// Keeps `main.ts` surgical (preserving all `guide/bindings.json` doc-bound lines) while wiring:
//   - 1A/1C: Stylised Look Themes, McGuire Motion Blur, Halo-Free DoF, Frame Interp & Cinema Photo Mode
//   - 1B:    Real-time Voxel-Raytraced Acoustics (`createWasmAcoustics`)
//   - 2A:    Creation Tools (`pickVis0` hover highlight, lazy `SdfSculpt` clay & bake, `scaleGun`, `materialPaint`)
//   - 2B:    Multi-View Mirrors, CarPlay Dashcam/Backup Camera & Portals (`cameraFeeds` + `renderAuxView`)
//   - 2C:    Orographic SF Fog Wakes, Deferred World Decals, Thermal Updrafts/Steam Bursts, Time Bubbles & 10s TimeClone
//   - 3A:    Lazy 2-Level GPU Voxel BVH, Skyline Video Radiance/Gobos, Emissive GI (`voxelizer`) & Water Caustics
//   - 4A:    Systemic Physics Event Drain (`world.onPillarEvents`), Contraptions (`ContraptionController`) & PD-Reflex Ragdolls
//   - 5A/6A: Eyewitness City Radio Bulletins, Co-Player/Extraction, Mini-Game Rules, `#snap=` Snapshots & Director-Drone
//   - 6B:    Live Studio `captureBuffers()` Buffer-QA Hook
//
// Idle discipline: zero GPU allocations when pillars are unused, zero per-frame JS heap allocations in the steady-state
// hot loop, and `pillarsUi` remains strictly hidden at idle (zero DOM overlap over the viewport or player body).
import { shareGame } from './pwa-play.ts'
import type { Gpu, V3 } from '../probe/gpu.ts'
import type { BufferCapture, BufferFrame } from './buffer-qa.ts'
import { materialPaint, scaleGun, stampEdit, type CreationGun } from './build-tools.ts'
import type { CarPlay } from './carplay.ts'
import { cockpitMirrorViews, mountCockpitMirror, type CockpitMirrorPlane } from './cockpit.ts'
import { readDirectorCommand, sendDirectorCommand, type DirectorCommand } from './connect.ts'
import {
  ContraptionController,
  createWasmContraptionBackend,
  type ContraptionBackend,
  type DrainedPillarEvents,
  type PillarWasmCore,
} from './contraptions.ts'
import { DECAL_FACE_MASK_ALL, type TireSkidStamp, type WorldDecalInput } from './decals.ts'
import type { Edit } from './edits.ts'
import type { FroxelFogUpdateParams, FroxelOrographicParams } from './froxel-fog.ts'
import type { GlowSource } from './glow.ts'
import type { Hud } from './hud.ts'
import { inDialog, written } from './input.ts'
import type { Link } from './link.ts'
import type { Living } from './living.ts'
import {
  getLookTheme,
  isLookThemeId,
  LOOK_THEME_IDS,
  prefersReducedMotion,
  type DofSettings,
  type GlowLookInput,
  type LookThemeId,
} from './looks.ts'
import { MIRRORS, SHADOWS, type Marcher, type PortalRenderTarget, type SkylineRadianceFeed, type View } from './march.ts'
import type { Piece } from './pieces.ts'
import { createPillarsUi, type PillarsState } from './pillars-ui.ts'
import type { PortalJunction } from './portal.ts'
import {
  canBrace,
  createWasmRagdollCallbacks,
  type RagdollLiveController,
  type RagdollMoverCallbacks,
  type RagdollWasmCore,
} from './ragdoll-live.ts'
import type { RealmLookOptions } from './realm-ui.ts'
import {
  snapshotFromHash,
  type MiniGameRule,
  type SnapshotPortal,
  type WorldSnapshot,
} from './realms.ts'
import type { Rewind, TimeBubbleMode, TimeCloneInput, TimeClonePose } from './rewind.ts'
import { cameraFeeds, type CameraDescriptor, type CameraFeed, type Screen } from './screens.ts'
import { bakeSdfToCellRuns, SdfSculpt, type ClayStroke, type GpuSdfSculpt } from './sdf-sculpt.ts'
import { createWasmAcoustics, type AcousticProbe, type AcousticsCore } from './sound/acoustics.ts'
import type { Patch } from './sound/patch.ts'
import type { CityBulletin, Radio } from './sound/radio.ts'
import type { Sound } from './sound/sound.ts'
import type { hearing } from './sound/world.ts'
import type { ThermalUpdraftInput } from './smoke-grid.ts'
import type { VisHit, Wand } from './wand.ts'
import type { Flowing, FlowingPoolBounds } from './water.ts'
import type { World } from './world.ts'
import {
  createSkylineRadianceSampler,
  type SkylineRadianceSampler,
  type SkylineScreenPlacement,
} from './youtube-skyline.ts'

const M = 10
const MAX_PENDING_BULLETINS = 16
const MAX_BLAST_FLASHES = 8
const CLAY_KIND = 8 | (30 << 8)
const RAMP_KIND = 7

/** Procedural sound patches for coupled systemic hazards (4A). */
const STEAM_HISS_PATCH: Patch = {
  how: 'struck', hard: 0.12, rough: 1, shape: 'lump', pitch: 640, ring: 0.08, damp: 0.9,
  air: { from: 4200, to: 1400, for: 0.55, gain: 0.85, q: 1.6 }, gain: 0.42,
}
const ELECTRIC_ARC_PATCH: Patch = {
  how: 'struck', hard: 0.92, rough: 0.95, shape: 'wire', pitch: 980, ring: 0.12, damp: 0.72,
  air: { from: 6800, to: 2100, for: 0.18, gain: 0.9, q: 3.2 }, gain: 0.55,
}
const CABLE_SNAP_PATCH: Patch = {
  how: 'struck', hard: 0.88, rough: 0.55, shape: 'wire', pitch: 420, ring: 0.24, damp: 0.55,
  air: { from: 3200, to: 420, for: 0.22, gain: 0.65, q: 2.0 }, gain: 0.62,
}
const STRESS_CREAK_PATCH: Patch = {
  how: 'struck', hard: 0.4, rough: 0.82, shape: 'beam', pitch: 135, ring: 0.35, damp: 0.68,
  air: { from: 460, to: 180, for: 0.32, gain: 0.45, q: 2.4 }, gain: 0.44,
}

type PillarsTool = NonNullable<PillarsState['tool']>
type ClayUiSettings = Parameters<Parameters<typeof createPillarsUi>[0]['clay']>[0]

interface BlastFlash {
  x: number
  y: number
  z: number
  radius: number
  age: number
  ttl: number
}

interface ScaleTrack {
  baseCell: number
  scale: number
  target: number
}

interface ScreenCameraBinding {
  screen: Screen
  camera: CameraDescriptor
}

export interface PillarsLoopDeps {
  readonly gpu: Gpu
  readonly world: World
  readonly march: Marcher
  readonly core: PillarWasmCore & Partial<AcousticsCore> & Partial<RagdollWasmCore> & {
    world_kind(x: number, y: number, z: number): number
    ground_at(x: number, z: number): number
  }
  readonly hud: Hud
  readonly staff: Wand
  readonly alive: Living
  readonly moving: ReadonlyMap<number, Piece>
  readonly smoke: {
    readonly smokeGrid: {
      addUpdraft(input: ThermalUpdraftInput): number
      triggerSteamBurst(wx: number, wy: number, wz: number, intensity?: number, radius?: number): number
    } | null
    glint(at: readonly [number, number, number], radius: number): void
    dust(at: readonly [number, number, number], radius: number, count: number, color: [number, number, number]): void
  }
  readonly debris: {
    spark(at: readonly [number, number, number], count: number, opts?: { speed?: number; lasts?: number; size?: number }): void
    burst(at: readonly [number, number, number], radius: number, count: number, color: [number, number, number], spread?: number, ttl?: number, size?: number): void
  }
  readonly water: Flowing
  readonly ragdolls: RagdollLiveController
  readonly limbs: RagdollMoverCallbacks
  readonly limp: { has(seed: number): boolean }
  readonly folkSeen: ReadonlyMap<number, { readonly seed: number; readonly at: readonly [number, number, number]; readonly yaw?: number; readonly inCar?: boolean; readonly gettingUp?: unknown; readonly ragdollPose?: unknown }>
  readonly pose: { x: number; y: number; z: number; yaw: number; pitch: number }
  readonly tempo: { rate: number }
  readonly query: URLSearchParams
  readonly phone: boolean
  readonly bayOn: boolean
  readonly far: Link | null
  readonly view: () => View
  readonly canvasSize: () => readonly [number, number]
  readonly getEars: () => ReturnType<typeof hearing> | null
  readonly getCarPlay: () => CarPlay | null
  readonly getFlames: () => Float32Array
  readonly getPortalToggle: () => (() => void) | null
  readonly getGpuSdfSculpt?: () => GpuSdfSculpt | null
  readonly ensureGpuSdfSculpt?: () => Promise<void> | void
  readonly jumpEye: (to: Partial<{ x: number; y: number; z: number; yaw: number; pitch: number }>) => void
  readonly make: (edit: Edit, at: [number, number, number]) => void
  readonly applySnapshotEdits: (edits: readonly Edit[]) => void
  readonly flagsNow: () => number
  readonly resetTemporal: () => void
  readonly onReset: (fn: () => void) => void
}

export interface PillarsLoop {
  /** Real-time voxel-raytraced acoustic probe (1B), or null when `core.wasm` lacks acoustics exports. */
  readonly acoustics: AcousticProbe | null
  /** Options spread into `realmControls(...)` for Look Themes, Motion Blur, DoF, Frame Interp, Cinema Photo & Snapshots (1A/1C/6A). */
  readonly realmLookOptions: RealmLookOptions
  /** Live WASM contraption backend & controller (4A). */
  readonly contraptionBackend: ContraptionBackend
  readonly contraptions: ContraptionController
  /** Optional direct WASM ragdoll callback adapter (4A). */
  readonly wasmRagdolls: RagdollMoverCallbacks | null
  /** Active look theme shortcut. */
  readonly lookTheme: LookThemeId
  setLookTheme(theme: LookThemeId, persist?: boolean): LookThemeId
  setDof(dof: DofSettings | boolean | null): void
  setFrameInterp(enabled: boolean): void
  /** Captures and downloads a supersampled Cinema Photo PNG with HUD progress feedback (1C). */
  captureCinemaPhoto(opts?: { width?: number; height?: number; samples?: number; download?: boolean }): Promise<Blob | null>
  /** Live Studio Buffer-QA readback hook (`globalThis.engine.captureBuffers`) (6B). */
  captureBuffers(): Promise<BufferCapture | null>
  /** Resolves an auxiliary camera feed texture view for `CarPlay` or world `Screen`s (2B). */
  cameraFeed(id: string): CameraFeed | null
  /** Enables or disables the CarPlay exterior dashcam (2B). */
  setDashcam(enabled: boolean): void
  /** Registers or unregisters a live `Screen.feed` camera binding (2B). */
  setScreenCamera(id: string, binding: ScreenCameraBinding | null): void
  /** Registers or clears an active portal junction (2B). */
  setPortalJunction(junction: PortalJunction | null): void
  /** Opens/switches or closes the contextual Pillars creation/time tool panel (stays hidden at idle) (2A/2C). */
  setTool(tool: PillarsTool | null): void
  /** Opens or closes the World Snapshot share/fork modal (6A). */
  openSnapshots(): void
  closeSnapshots(): void
  /** Attaches the `Rewind` controller once `spellsReady` completes (2C). */
  attachRewind(rewind: Rewind): void
  /** Called once `startSound()` finishes so queued eyewitness radio bulletins flush into `radio` (5A). */
  onSoundReady(ears: ReturnType<typeof hearing>): void
  /** Queues or delivers an eyewitness radio bulletin into `radio.receiveBulletin` (5A). */
  receiveBulletin(bulletin: CityBulletin): boolean
  /** Connects or clears a WebRTC `director-drone` data channel (6A). */
  setDirectorChannel(channel: RTCDataChannel | null): void
  /** Dispatches a validated `DirectorCommand` over the active director-drone channel (6A). */
  sendDirector(command: DirectorCommand): boolean
  /** Executes an incoming `DirectorCommand` locally (6A). */
  executeDirectorCommand(command: DirectorCommand): boolean
  /** Applies a `DrainedPillarEvents` batch (4A; also wired to `world.onPillarEvents`). */
  handlePillarEvents(events: DrainedPillarEvents): void
  /** Returns `GlowLookInput` for `blit(...)`, or `null` at default idle Natural look for zero overhead (1A). */
  glowLookForFrame(seconds: number): GlowLookInput | null
  /** Optional optical-flow-free frame interpolation pass after TSR/TAA resolve (1A). */
  applyFrameInterp(
    encoder: GPUCommandEncoder,
    blitSrc: GlowSource,
    renderSize: readonly [number, number],
    allocSize: readonly [number, number],
    outputSize: readonly [number, number],
    taaReset: boolean,
  ): GlowSource
  /** Updates attached `FroxelFogPass` with orographic SF parameters via `march.updateFroxelFog` (2C). */
  updateFroxelFog(encoder: GPUCommandEncoder, params: Omit<FroxelFogUpdateParams, 'orographic'>): boolean
  /** Called inside `updateLocalLights` before `finishFrame()` to sync skyline video lights & gobos (3A). */
  syncLocalLights(): void
  /** Called once per frame before `march.draw(...)` to step all active pillars with zero idle overhead. */
  beforeDraw(dt: number, view: View, seconds: number, giActive: boolean, froxelFogActive: boolean): {
    readonly waterCausticsPool: FlowingPoolBounds | null
  }
  /** Called once per frame AFTER the main command encoder is submitted so `renderAuxView` never aliases uniforms (2B). */
  afterSubmit(nowMs: number, view: View, flags: number, seconds: number): void
  /** Notification hooks from blasts, bullets, rockets, lasers, vehicle skids, and resets (2C/3A/4A). */
  onBlast(at: readonly [number, number, number], radius: number, normal?: V3): void
  onBulletHit(pos: V3, normal: V3, material?: number | string, caliber?: number): void
  onRocketHit(pos: V3, normal: V3, radius?: number): void
  onLaserHit(from: V3, to: V3, normal: V3): void
  onVehicleSkid(from: V3, to: V3, normal: V3, strength?: number): void
  /** Lays tyre rubber that lasts lap after lap (decals.ts `addTireSkid`), making the decal system on first use. */
  onTireSkid(stamp: TireSkidStamp): void
  /** Restores `#snap=` or `#world=` from `location.hash` once initial world state is ready (6A). */
  restoreHashSnapshot(): Promise<boolean>
  /** Active snapshot portal dropped by the player, if any. */
  readonly lastSnapshotPortal: SnapshotPortal | null
  /** Current contextual UI visibility state (for QA/tests). */
  readonly uiVisible: boolean
  /** Releases lazy GPU resources and DOM listeners. */
  dispose(): void
}

/** Returns the next Look Theme in picker order, wrapping at the end. */
export function nextLookTheme(current: LookThemeId): LookThemeId {
  const idx = LOOK_THEME_IDS.indexOf(current)
  return LOOK_THEME_IDS[(idx >= 0 ? idx + 1 : 0) % LOOK_THEME_IDS.length]
}

function isEditableNode(el: unknown): boolean {
  if (!el || typeof el !== 'object') return false
  const node = el as { tagName?: unknown; isContentEditable?: unknown }
  if (node.isContentEditable === true) return true
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function isInOpenDialog(el: unknown): boolean {
  if (!el || typeof el !== 'object') return false
  const node = el as { tagName?: unknown; open?: unknown; closest?: (selector: string) => unknown }
  if (typeof node.tagName === 'string' && node.tagName.toUpperCase() === 'DIALOG' && node.open === true) return true
  return typeof node.closest === 'function' && Boolean(node.closest('dialog[open]'))
}

/** True when desktop pillar hotkeys must be ignored (focus in text/select/contentEditable or inside/under an open `<dialog>`). */
export function isPillarHotkeyBlocked(
  target: EventTarget | null,
  doc?: Pick<Document, 'activeElement' | 'querySelector'> | null,
): boolean {
  const d = doc !== undefined ? doc : (typeof document !== 'undefined' ? document : null)
  if (isEditableNode(target) || isInOpenDialog(target)) return true
  if (d) {
    if (isEditableNode(d.activeElement) || isInOpenDialog(d.activeElement)) return true
    if (typeof d.querySelector === 'function' && d.querySelector('dialog[open]')) return true
  }
  return false
}

export interface PillarHotkeyActions {
  cycleLook(): void
  toggleSnapshots(): void
  toggleCreationBar(): void
  capturePhoto(): void
}

/** Binds desktop `Shift+L / Shift+K / Shift+B / Shift+P` hotkeys in capture phase and returns an unregister function. */
export function bindPillarHotkeys(
  actions: PillarHotkeyActions,
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null,
  doc?: Pick<Document, 'activeElement' | 'querySelector'> | null,
): () => void {
  const host = target !== undefined ? target : (typeof window !== 'undefined' ? window : null)
  if (!host) return () => {}
  const onKeyDown = (ev: Event) => {
    const e = ev as KeyboardEvent
    if (e.repeat || e.defaultPrevented || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return
    if (written(e.target) || inDialog(e.target) || isPillarHotkeyBlocked(e.target, doc)) return
    let matched = true
    if (e.code === 'KeyL') actions.cycleLook()
    else if (e.code === 'KeyK') actions.toggleSnapshots()
    else if (e.code === 'KeyB') actions.toggleCreationBar()
    else if (e.code === 'KeyP') actions.capturePhoto()
    else matched = false
    if (matched) {
      e.preventDefault?.()
      e.stopImmediatePropagation?.()
    }
  }
  host.addEventListener('keydown', onKeyDown, true)
  return () => { host.removeEventListener('keydown', onKeyDown, true) }
}

function hasAcousticsExports(core: Partial<AcousticsCore>): core is AcousticsCore {
  return Boolean(
    core.memory &&
    typeof core.acoustics_room_ptr === 'function' &&
    typeof core.acoustics_room_len === 'function' &&
    typeof core.acoustics_probe_room === 'function' &&
    typeof core.acoustics_path_ptr === 'function' &&
    typeof core.acoustics_path_len === 'function' &&
    typeof core.acoustics_probe_path === 'function',
  )
}

function hasRagdollExports(core: Partial<RagdollWasmCore>): core is RagdollWasmCore {
  return typeof core.ragdoll_spawn === 'function' && typeof core.ragdoll_hit === 'function'
}

/** Default vehicle cockpit mirror planes in vehicle-local cells (rear-view + left/right side mirrors). */
const DEFAULT_COCKPIT_MIRRORS: readonly CockpitMirrorPlane[] = [
  { id: 'cockpit:rear-view', kind: 'rear-view', at: [0, 12.5, 4.5], normal: [0, -0.06, -1] },
  { id: 'cockpit:left-mirror', kind: 'left-mirror', at: [-9.8, 9.2, 5.2], normal: [-0.28, 0, -0.96] },
  { id: 'cockpit:right-mirror', kind: 'right-mirror', at: [9.8, 9.2, 5.2], normal: [0.28, 0, -0.96] },
]

/** Default downtown SF skyline screen placement (world cells) when an egg/YouTube skyline is active. */
function skylinePlacementFromView(view: View): SkylineScreenPlacement {
  const dist = 1600
  return {
    center: [
      view.eye[0] + view.forward[0] * dist,
      Math.max(view.eye[1] + 240, 420),
      view.eye[2] + view.forward[2] * dist,
    ],
    right: [view.right[0], view.right[1], view.right[2]],
    up: [0, 1, 0],
    normal: [-view.forward[0], 0, -view.forward[2]],
    halfWidth: 420,
    halfHeight: 240,
    reach: 2800,
  }
}

export function createPillarsLoop(deps: PillarsLoopDeps): PillarsLoop {
  const {
    gpu, world, march, core, hud, staff, alive, moving, smoke, debris, water,
    ragdolls, limbs, limp, folkSeen, pose, tempo, query, phone, bayOn, far,
  } = deps
  const { device } = gpu

  // ── 1A/1C: Looks, Motion Blur, DoF, Frame Interp & Reduced Motion ───────
  const urlTheme = query.get('theme')?.trim().toLowerCase() ?? ''
  if (urlTheme && isLookThemeId(urlTheme)) {
    march.setLookTheme(urlTheme, false)
  }

  let reduced = prefersReducedMotion()
  march.setReducedMotion(reduced)
  const motionQuery = typeof globalThis.matchMedia === 'function'
    ? globalThis.matchMedia('(prefers-reduced-motion: reduce)')
    : null
  const onReducedMotionChange = (e: MediaQueryListEvent) => {
    reduced = e.matches
    march.setReducedMotion(reduced)
    if (reduced && march.motionBlur > 0) march.setMotionBlur(0)
  }
  motionQuery?.addEventListener?.('change', onReducedMotionChange)

  let dofWanted = false
  let lastPhoto: File | null = null
  let photoBusy = false

  // Lazy previous-frame linear HDR buffer used ONLY when frame interpolation is enabled (0 VRAM at idle).
  let interpPrevTex: GPUTexture | null = null
  let interpPrevView: GPUTextureView | null = null
  let interpPrevW = 0
  let interpPrevH = 0
  let interpHasPrev = false
  const interpGlowSrc: { texture: GPUTexture; color: GPUTextureView; size: [number, number]; allocSize: [number, number] } = {
    texture: null as unknown as GPUTexture,
    color: null as unknown as GPUTextureView,
    size: [1, 1],
    allocSize: [1, 1],
  }

  const ensureInterpPrev = (w: number, h: number): boolean => {
    if (interpPrevTex && interpPrevW >= w && interpPrevH >= h) return true
    interpPrevTex?.destroy()
    interpPrevW = Math.max(1, w)
    interpPrevH = Math.max(1, h)
    interpPrevTex = device.createTexture({
      label: 'pillars-interp-prev',
      size: [interpPrevW, interpPrevH],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
    interpPrevView = interpPrevTex.createView()
    interpHasPrev = false
    return true
  }

  const setLookTheme = (theme: LookThemeId, persist = true): LookThemeId => {
    const applied = march.setLookTheme(theme, persist)
    return applied
  }


  const setDof = (dof: DofSettings | boolean | null) => {
    if (dof === false || dof === null) {
      dofWanted = false
      march.setDof(null)
      return
    }
    dofWanted = true
    if (dof === true) {
      march.setDof({ enabled: true, focusDepth: 120, aperture: 8, anamorphicRatio: 1.6, bokehBoost: 1.8 })
    } else {
      march.setDof(dof)
    }
  }

  const setFrameInterp = (enabled: boolean) => {
    const on = Boolean(enabled)
    march.setFrameInterp(on)
    if (!on) interpHasPrev = false
  }

  const captureCinemaPhoto = async (
    opts?: { width?: number; height?: number; samples?: number; download?: boolean },
  ): Promise<Blob | null> => {
    if (photoBusy) return null
    photoBusy = true
    const shouldDownload = opts?.download !== false
    const samples = Math.max(1, Math.min(64, Math.round(opts?.samples ?? (phone ? 8 : 16))))
    hud.notice(`Rendering ${samples}x cinema photo…`, 4000)
    let ldrTex: GPUTexture | null = null
    let readBuf: GPUBuffer | null = null
    try {
      const [cw, ch] = deps.canvasSize()
      const maxW = phone ? 1280 : 1920
      const maxH = phone ? 720 : 1080
      const w = Math.max(64, Math.min(maxW, Math.round(opts?.width ?? cw)))
      const h = Math.max(64, Math.min(maxH, Math.round(opts?.height ?? ch)))

      ldrTex = device.createTexture({
        label: 'pillars-cinema-photo-ldr',
        size: [w, h],
        format: gpu.format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      })
      const ldrView = ldrTex.createView()
      await march.capturePhoto({
        view: deps.view(),
        size: [w, h],
        flags: deps.flagsNow() | SHADOWS | MIRRORS,
        config: { targetSamples: samples, theme: march.lookTheme },
        presentTo: ldrView,
      })

      const bytesPerRow = Math.ceil((w * 4) / 256) * 256
      readBuf = device.createBuffer({
        label: 'pillars-cinema-photo-read',
        size: bytesPerRow * h,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      })
      const copyEnc = device.createCommandEncoder({ label: 'pillars-cinema-photo-copy' })
      copyEnc.copyTextureToBuffer({ texture: ldrTex }, { buffer: readBuf, bytesPerRow }, [w, h])
      device.queue.submit([copyEnc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const raw = new Uint8Array(readBuf.getMappedRange())
      const rgba = new Uint8ClampedArray(w * h * 4)
      const swapBR = gpu.format === 'bgra8unorm'
      for (let y = 0; y < h; y++) {
        const srcRow = y * bytesPerRow
        const dstRow = y * w * 4
        for (let x = 0; x < w; x++) {
          const s = srcRow + x * 4
          const d = dstRow + x * 4
          if (swapBR) {
            rgba[d] = raw[s + 2]
            rgba[d + 1] = raw[s + 1]
            rgba[d + 2] = raw[s]
            rgba[d + 3] = 255
          } else {
            rgba[d] = raw[s]
            rgba[d + 1] = raw[s + 1]
            rgba[d + 2] = raw[s + 2]
            rgba[d + 3] = 255
          }
        }
      }
      readBuf.unmap()

      let blob: Blob | null = null
      if (typeof OffscreenCanvas !== 'undefined') {
        const off = new OffscreenCanvas(w, h)
        const ctx = off.getContext('2d')
        if (ctx) {
          ctx.putImageData(new ImageData(rgba, w, h), 0, 0)
          blob = await off.convertToBlob({ type: 'image/png' })
        }
      } else if (typeof document !== 'undefined') {
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const ctx = c.getContext('2d')
        if (ctx) {
          ctx.putImageData(new ImageData(rgba, w, h), 0, 0)
          blob = await new Promise<Blob | null>((resolve) => c.toBlob(resolve, 'image/png'))
        }
      }

      if (blob && shouldDownload && typeof document !== 'undefined' && typeof URL.createObjectURL === 'function') {
        lastPhoto = new File([blob], `voxelwright-photo-${Date.now()}.png`, { type: 'image/png' })
        const url = URL.createObjectURL(blob)
        try {
          const a = document.createElement('a')
          a.href = url
          a.download = lastPhoto.name
          a.click()
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 4000)
        }
      }
      hud.notice(blob ? 'Cinema photo saved.' : 'Cinema photo rendered.', 3500)
      return blob
    } catch (err) {
      console.warn('pillars: cinema photo failed:', err)
      hud.notice('Cinema photo failed.', 4000)
      return null
    } finally {
      readBuf?.destroy()
      ldrTex?.destroy()
      photoBusy = false
    }
  }

  // ── 1B: Real-Time Voxel-Raytraced Acoustics ─────────────────────────────
  const acoustics: AcousticProbe | null = hasAcousticsExports(core)
    ? createWasmAcoustics(core, { rays: phone ? 32 : 48, maxDist: 320 })
    : null

  // ── 2A: Creation Tools (`pickVis0`, SDF Clay, Scale Gun, Material Paint) ─
  staff.pickVisibility = () => march.pickVis0(0.5, 0.5)

  let activeTool: PillarsTool | null = null
  let snapshotsOpen = false
  let sdfSculpt: SdfSculpt | null = null
  let latestClayStroke: ClayStroke | null = null
  let toolHoverHit: VisHit | null = null
  let hoverPickPending = false
  let lastHoverPickMs = -1e9
  let hoverHighlighted = false

  const scaledPieces = new WeakMap<Piece, ScaleTrack>()
  const activeScaled = new Set<Piece>()

  const ensureSdfSculpt = (): SdfSculpt => {
    if (!sdfSculpt) sdfSculpt = new SdfSculpt(device)
    return sdfSculpt
  }

  const clayAnchorPoint = (): [number, number, number] => {
    const hit = staff.hoverHit ?? toolHoverHit
    if (hit && hit.level === 0) {
      return [hit.cell[0], hit.cell[1], hit.cell[2]]
    }
    const v = deps.view()
    const reach = 40
    return [
      Math.round(v.eye[0] + v.forward[0] * reach),
      Math.round(v.eye[1] + v.forward[1] * reach),
      Math.round(v.eye[2] + v.forward[2] * reach),
    ]
  }

  const buildClayStroke = (settings: ClayUiSettings, center: [number, number, number]): ClayStroke => {
    const shape: ClayStroke['shape'] = settings.shape === 'box'
      ? { type: 'box', halfSize: [5, 5, 5] }
      : settings.shape === 'capsule'
        ? { type: 'capsule', radius: 4, halfLength: 5 }
        : { type: 'sphere', radius: 6 }
    return {
      center,
      shape,
      operation: settings.operation,
      smooth: Math.max(0, settings.smooth * 4),
      bend: settings.bend * 0.04,
      twist: settings.twist * 0.08,
      inflate: settings.inflate * 3,
    }
  }

  const findNearestDynamicPiece = (hit: VisHit): Piece | null => {
    const v = deps.view()
    const hx = hit.level === 0 ? hit.cell[0] : v.eye[0] + v.forward[0] * hit.hitT
    const hy = hit.level === 0 ? hit.cell[1] : v.eye[1] + v.forward[1] * hit.hitT
    const hz = hit.level === 0 ? hit.cell[2] : v.eye[2] + v.forward[2] * hit.hitT
    let best: Piece | null = null
    let bestD2 = 80 * 80
    for (const p of moving.values()) {
      if (p.cell <= 0) continue
      const dx = p.pos[0] - hx, dy = p.pos[1] - hy, dz = p.pos[2] - hz
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 < bestD2) {
        bestD2 = d2
        best = p
      }
    }
    return best
  }

  const handleGunCast = (gun: CreationGun, hit: VisHit) => {
    if (gun.mode === 'scale') {
      const piece = findNearestDynamicPiece(hit)
      if (!piece) {
        hud.notice('Aim at a loose object or car to scale it.', 2200)
        return
      }
      let track = scaledPieces.get(piece)
      if (!track) {
        track = { baseCell: piece.cell || 1, scale: 1, target: gun.targetScale }
        scaledPieces.set(piece, track)
      }
      track.target = gun.targetScale
      const step = scaleGun(track.scale, track.target, 1 / 20)
      track.scale = step.scale
      piece.cell = track.baseCell * step.scale
      activeScaled.add(piece)
      deps.getEars()?.voice.play(STRESS_CREAK_PATCH, {
        at: piece.pos,
        force: 0.35,
        pitch: Math.max(80, Math.min(1200, 260 * step.audioPitch)),
        travels: false,
      })
      return
    }
    if (gun.mode === 'material') {
      if (hit.level !== 0 || hit.faceIdx < 1 || hit.faceIdx > 6) {
        hud.notice('Move closer to paint a voxel surface.', 2200)
        return
      }
      try {
        const painted = materialPaint((x, y, z) => core.world_kind(x, y, z), hit, gun.material, 6)
        if (painted.runs.length > 0) {
          deps.make(painted.edit, [hit.cell[0], hit.cell[1], hit.cell[2]])
        }
      } catch (err) {
        console.warn('pillars: materialPaint failed:', err)
      }
    }
  }
  staff.onGunCast = handleGunCast

  // ── 2B: Multi-View Mirrors, Dashcam & Portals ───────────────────────────
  let feeds: ReturnType<typeof cameraFeeds> | null = null
  const screenCameras = new Map<string, ScreenCameraBinding>()
  let activePortalJunction: PortalJunction | null = null
  let portalTargetsAssigned = false
  const mountedMirrorsBuf: CockpitMirrorPlane[] = []
  const activeCamerasBuf: CameraDescriptor[] = []
  const activePortalTargetsBuf: PortalRenderTarget[] = []

  const ensureFeeds = () => {
    if (!feeds) {
      feeds = cameraFeeds(gpu, {
        maxFeeds: phone ? 2 : 6,
        maxPixels: phone ? 512 * 512 : 1536 * 1536,
      })
    }
    return feeds
  }

  // ── 2C: Orographic Fog Wakes, Deferred Decals, Updrafts, Time Bubbles & Clone ─
  if (bayOn) {
    march.setOrographicFog({
      strength: 0.75,
      coastalSlope: 45,
      crestSpill: 0.75,
      buildingWrap: 0.65,
      windShear: 0.55,
    })
  }

  let decalsInitPromise: Promise<void> | null = null
  const stampWorldDecal = (input: WorldDecalInput) => {
    const cap = phone ? 64 : 256
    if (march.decalSystem) {
      march.decalSystem.add(input)
      return
    }
    decalsInitPromise ??= march.ensureDecalSystem(cap).then(
      () => {},
      (e: unknown) => { console.warn('pillars: decal system init failed:', e); decalsInitPromise = null },
    )
    void decalsInitPromise.then(() => { march.decalSystem?.add(input) })
  }

  let rewind: Rewind | null = null
  let lastVehicleWakeMs = -1e9
  let lastFireUpdraftMs = -1e9
  let lastCloneUiMs = -1e9
  let lastLaserDecalMs = -1e9
  let lastLaserHit: { pos: V3; normal: V3; atMs: number } | null = null
  let lastSkidDecalMs = -1e9

  // Scratch pose & input objects for zero-GC TimeClone recording.
  const clonePosScratch: [number, number, number] = [0, 0, 0]
  const clonePoseScratch: TimeClonePose = { pos: clonePosScratch, yaw: 0, pitch: 0 }
  const cloneInputScratch: TimeCloneInput = { moveX: 0, moveY: 0, rise: 0, yaw: 0, pitch: 0, buttons: 0 }

  // ── 3A: Skyline Radiance, Emissive GI & Water Caustics ──────────────────
  let skylineSampler: SkylineRadianceSampler | null = null
  let skylineActive = false
  let skylineFeedCache: SkylineRadianceFeed | null = null
  let causticsState = false
  const blastFlashes: BlastFlash[] = []

  // ── 4A: Systemic Physics Events, Contraptions & PD-Reflex Ragdolls ──────
  const contraptionBackend = createWasmContraptionBackend(core)
  const contraptions = new ContraptionController(contraptionBackend)
  const wasmRagdolls: RagdollMoverCallbacks | null = hasRagdollExports(core)
    ? createWasmRagdollCallbacks(core, { combatAudio: limbs.combatAudio })
    : null

  // Live ragdolls live in the `mover` worker, so `limbs` carries the mover-backed PD-reflex hooks directly (#859).
  // Do not overwrite `limbs` with main-thread `core` or terrain-worker `world.runPillars` calls that own no ragdolls.

  let lastSteamAudioMs = -1e9
  let lastArcAudioMs = -1e9
  let lastCreakAudioMs = -1e9

  const handlePillarEvents = (events: DrainedPillarEvents) => {
    const now = performance.now()
    const ears = deps.getEars()
    const voice: Sound | null = ears?.voice ?? null
    const grid = smoke.smokeGrid

    for (let i = 0; i < events.steam.length; i++) {
      const s = events.steam[i]
      grid?.triggerSteamBurst(s.pos[0], s.pos[1], s.pos[2], s.intensity)
      if (voice && now - lastSteamAudioMs > 180) {
        lastSteamAudioMs = now
        voice.play(STEAM_HISS_PATCH, { at: s.pos, force: Math.min(1, 0.35 + s.intensity * 0.45), reach: 18, travels: false })
      }
    }

    for (let i = 0; i < events.electricArcs.length; i++) {
      const arc = events.electricArcs[i]
      const count = Math.max(4, Math.min(20, Math.round(6 + arc.intensity * 10)))
      debris.spark(arc.pos, count, { speed: 55 + arc.intensity * 45, lasts: 0.35, size: 0.16 })
      smoke.glint(arc.pos, 3.5 + arc.intensity * 3.5)
      if (voice && now - lastArcAudioMs > 120) {
        lastArcAudioMs = now
        voice.play(ELECTRIC_ARC_PATCH, { at: arc.pos, force: Math.min(1, 0.45 + arc.intensity * 0.5), reach: 22, travels: false })
      }
    }

    for (let i = 0; i < events.cableSnaps.length; i++) {
      const snap = events.cableSnaps[i]
      debris.spark(snap.pos, snap.energized ? 18 : 8, { speed: 75, lasts: 0.45, size: 0.18 })
      if (snap.energized) smoke.glint(snap.pos, 6.5)
      if (voice) {
        voice.play(CABLE_SNAP_PATCH, { at: snap.pos, force: snap.energized ? 0.95 : 0.7, reach: 28, travels: false })
      }
    }

    const creakPos: readonly [number, number, number] | null = events.creaks.length > 0
      ? events.creaks[0].pos
      : (events.jointCreaks.length > 0 || events.jointYields.length > 0)
        ? [pose.x * M, pose.y * M, pose.z * M]
        : null
    if (creakPos && voice && now - lastCreakAudioMs > 280) {
      lastCreakAudioMs = now
      const stress = events.creaks[0]?.stress ?? events.jointCreaks[0]?.stressRatio ?? 0.65
      voice.play(STRESS_CREAK_PATCH, { at: creakPos, force: Math.min(1, 0.35 + stress * 0.55), reach: 24, travels: false })
    }

    for (let i = 0; i < events.pancakes.length; i++) {
      const p = events.pancakes[i]
      const r = Math.min(48, Math.max(12, 8 + p.stages * 6))
      smoke.dust(p.pos, r * 0.7, Math.min(12, 4 + p.stages * 2), [0.58, 0.55, 0.50])
      debris.burst(p.pos, r * 0.5, Math.min(40, 8 + p.stages * 8), [0.45, 0.42, 0.38], 1.1, 30, 0.35)
      ears?.blast(p.pos, Math.min(24, 8 + p.stages * 4))
    }

    for (let i = 0; i < events.updrafts.length; i++) {
      const u = events.updrafts[i]
      grid?.addUpdraft({
        kind: 'fire',
        x: u.origin[0],
        y: u.origin[1],
        z: u.origin[2],
        radius: u.radius,
        height: u.height,
        strength: u.strength,
      })
    }
  }
  world.onPillarEvents = handlePillarEvents

  // ── 5A/6A: Radio Bulletins, Extraction, Mini-Games, Snapshots & Director-Drone ─
  const pendingBulletins: CityBulletin[] = []
  let activeRules: MiniGameRule[] = []
  let activeExtraction: { phase: string; deadline: number | null } | null = null
  let activeGame: { rule: MiniGameRule; score: number; remaining: number } | null = null
  let directorChannel: RTCDataChannel | null = null
  let lastSnapshotPortal: SnapshotPortal | null = null
  let lastChipTickMs = -1e9

  const deliverBulletin = (radio: Radio, item: CityBulletin): boolean => {
    radio.receiveBulletin(item)
    return true
  }

  const receiveBulletin = (item: CityBulletin): boolean => {
    const radio = deps.getEars()?.radio
    if (radio) return deliverBulletin(radio, item)
    if (pendingBulletins.length >= MAX_PENDING_BULLETINS) pendingBulletins.shift()
    pendingBulletins.push(item)
    return false
  }

  const onSoundReady = (ears: ReturnType<typeof hearing>) => {
    while (pendingBulletins.length > 0) {
      const next = pendingBulletins.shift()
      if (next) deliverBulletin(ears.radio, next)
    }
  }

  const buildPillarsUiState = (): PillarsState => {
    const next: PillarsState = {}
    if (activeTool) next.tool = activeTool
    if (snapshotsOpen) next.snapshots = true
    if (activeTool === 'clone' && rewind) next.clone = rewind.timeClone
    if (activeGame) next.game = activeGame
    if (activeExtraction) {
      const rem = activeExtraction.deadline !== null ? Math.max(0, (activeExtraction.deadline - Date.now()) / 1000) : 0
      next.extraction = { phase: activeExtraction.phase, remaining: rem }
    }
    if (directorChannel && directorChannel.readyState === 'open') {
      const v = deps.view()
      next.director = {
        channel: directorChannel,
        target: {
          x: Math.round((v.eye[0] + v.forward[0] * 80) / M),
          z: Math.round((v.eye[2] + v.forward[2] * 80) / M),
          yaw: pose.yaw,
          signal: 0,
        },
      }
    }
    return next
  }

  const isPillarsUiStateEmpty = (st: PillarsState): boolean =>
    !st.tool && !st.snapshots && !st.game && !st.extraction && !st.director && !st.companion

  let uiVisible = false
  const syncPillarsUi = () => {
    const st = buildPillarsUiState()
    uiVisible = !isPillarsUiStateEmpty(st)
    pillarsUi.update(st)
  }

  const applySnapshot = (snapshot: WorldSnapshot) => {
    if (snapshot.edits.length > 0) {
      deps.applySnapshotEdits(world.editsFromSnapshot(snapshot.edits))
    }
    if (isLookThemeId(snapshot.look)) {
      setLookTheme(snapshot.look, false)
    }
    if (Number.isFinite(snapshot.physics.timeScale) && snapshot.physics.timeScale > 0) {
      tempo.rate = Math.max(0.05, Math.min(4, snapshot.physics.timeScale))
    }
    activeRules = [...snapshot.rules]
    if (activeRules.length > 0) {
      const firstRule = activeRules[0]
      activeGame = {
        rule: firstRule,
        score: 0,
        remaining: firstRule.kind === 'extraction' ? firstRule.seconds : 60,
      }
      if (far) void far.minigame(activeRules).catch(() => {})
    }
    deps.resetTemporal()
    syncPillarsUi()
  }

  const executeDirectorCommand = (command: DirectorCommand): boolean => {
    const validated = readDirectorCommand(command)
    if (!validated) return false
    switch (validated.kind) {
      case 'camera':
        deps.jumpEye({
          x: validated.x,
          y: validated.y,
          z: validated.z,
          yaw: validated.yaw,
          pitch: validated.pitch,
        })
        return true
      case 'spawn-ramp': {
        const cx = Math.round(validated.x * M)
        const cz = Math.round(validated.z * M)
        const gy = core.ground_at(cx, cz) + 1
        const edit = stampEdit('stairs', [cx, gy, cz], { mode: 'add', kind: RAMP_KIND, yaw: validated.yaw })
        deps.make(edit, [cx, gy, cz])
        hud.notice('Director placed a ramp.', 2500)
        return true
      }
      case 'flip-signal':
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('voxelwright:director-signal', { detail: { signal: validated.signal } }))
        }
        hud.notice(`Director flipped signal #${validated.signal}.`, 2500)
        return true
      case 'time-bubble': {
        if (!rewind) return false
        const bx = Math.round(validated.x * M)
        const bz = Math.round(validated.z * M)
        const by = core.ground_at(bx, bz) + 15
        rewind.spawnBubble({
          center: [bx, by, bz],
          radius: Math.max(15, validated.radius * M),
          mode: 'slow',
          ttl: validated.seconds,
        })
        hud.notice('Director dropped a time bubble.', 2500)
        return true
      }
      case 'open-portal-ahead': {
        const toggle = deps.getPortalToggle()
        if (toggle) toggle()
        else hud.notice(`Director requested portal ${validated.metres} m ahead.`, 2500)
        return true
      }
    }
  }

  const pillarsUi = createPillarsUi({
    clay(settings) {
      const sculpt = ensureSdfSculpt()
      const stroke = buildClayStroke(settings, clayAnchorPoint())
      latestClayStroke = stroke
      sculpt.set(0, stroke)
      // Mirror live stroke into 120 fps GPU compute SDF brickmap sculptor (#1568).
      const gSdf = deps.getGpuSdfSculpt?.() ?? null
      const applyLive = (s: GpuSdfSculpt) => {
        // Pass live hover stroke strictly as previewBrush (not duplicated into stroke 0) and disable legacy march clay
        // while the GPU brickmap preview is active so the clay is never double-drawn or k/4-inflated (#1568).
        s.setPreviewBrush(stroke)
        march.setSdfSculpt(null)
      }
      if (gSdf) {
        applyLive(gSdf)
      } else {
        march.setSdfSculpt(sculpt)
        const p = deps.ensureGpuSdfSculpt?.()
        if (p) {
          void p.then(() => {
            const ready = deps.getGpuSdfSculpt?.() ?? null
            if (ready && latestClayStroke === stroke) applyLive(ready)
          })
        }
      }
    },
    bake(settings) {
      const center = latestClayStroke
        ? [Math.round(latestClayStroke.center[0]), Math.round(latestClayStroke.center[1]), Math.round(latestClayStroke.center[2])] as [number, number, number]
        : clayAnchorPoint()
      const stroke = latestClayStroke ?? buildClayStroke(settings, center)
      const half = 12
      const box: readonly [number, number, number, number, number, number] = [
        center[0] - half, center[1] - half, center[2] - half,
        center[0] + half, center[1] + half, center[2] + half,
      ]
      try {
        const baked = bakeSdfToCellRuns(
          [stroke],
          box,
          CLAY_KIND,
          (x, y, z) => (core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)) ? -1 : 1),
        )
        if (baked.runs.length > 0) {
          deps.make(baked.edit, center)
          hud.notice('Clay baked into voxels.', 2500)
        }
        sdfSculpt?.truncate(0)
        const gSdf = deps.getGpuSdfSculpt?.() ?? null
        if (gSdf) {
          gSdf.truncate(0)
          gSdf.setPreviewBrush(null)
          gSdf.markWorldDirty()
        }
        latestClayStroke = null
      } catch (err) {
        console.warn('pillars: bakeSdfToCellRuns failed:', err)
      }
    },
    gun(settings) {
      staff.gun = settings
      if (!staff.held) staff.held = true
    },
    bubble(action, mode: TimeBubbleMode) {
      if (!rewind) {
        hud.notice('Time tools are still loading…', 2000)
        return
      }
      if (action === 'clear') {
        rewind.clearBubbles()
        return
      }
      const v = deps.view()
      const center: [number, number, number] = [
        v.eye[0] + v.forward[0] * 60,
        v.eye[1] + v.forward[1] * 60,
        v.eye[2] + v.forward[2] * 60,
      ]
      rewind.spawnBubble({ center, radius: 45, mode, ttl: 14 })
    },
    clone(action) {
      if (!rewind) {
        hud.notice('Time tools are still loading…', 2000)
        return
      }
      const tc = rewind.timeClone
      if (action === 'record') {
        if (tc.state === 'recording') tc.stopRecording()
        else tc.startRecording()
      } else if (action === 'play') {
        if (tc.state === 'playing') tc.stopPlayback()
        else tc.startPlayback({ loop: true })
      } else {
        tc.clear()
      }
      syncPillarsUi()
    },
    capture(): WorldSnapshot {
      return {
        edits: world.done(),
        look: march.lookTheme,
        physics: { gravityScale: 1, restitution: 0.3, timeScale: tempo.rate },
        rules: activeRules,
      }
    },
    fork(snapshot) {
      applySnapshot(snapshot)
      snapshotsOpen = false
      syncPillarsUi()
      hud.notice('World snapshot forked.', 3000)
    },
    portal(snapPortal) {
      lastSnapshotPortal = snapPortal
      try {
        if (typeof history !== 'undefined' && typeof location !== 'undefined') {
          history.replaceState(null, '', `#snap=${snapPortal.payload}`)
        }
      } catch { /* ignore sandboxed history */ }
      snapshotsOpen = false
      syncPillarsUi()
      hud.notice('Snapshot portal placed.', 3000)
    },
    closeSnapshots() {
      snapshotsOpen = false
      syncPillarsUi()
    },
    selectTool(tool) {
      setTool(tool)
    },
  })

  // Wire shared-world (`far`) live callbacks for 5A & 6A.
  if (far) {
    const prevBulletin = far.onbulletin
    far.onbulletin = (item) => {
      prevBulletin?.(item)
      receiveBulletin(item)
    }
    const prevExtraction = far.onextraction
    far.onextraction = (state) => {
      prevExtraction?.(state)
      if (!state.phase || state.phase === 'idle' || state.phase === 'stopped' || state.phase === 'ended') {
        activeExtraction = null
      } else {
        activeExtraction = { phase: state.phase, deadline: state.deadline }
      }
      syncPillarsUi()
    }
    const prevMiniGame = far.onminigame
    far.onminigame = (update) => {
      prevMiniGame?.(update)
      if (update.rules) activeRules = [...update.rules]
      if (!activeRules.length) {
        activeGame = null
      } else {
        let score = activeGame?.score ?? 0
        let remaining = activeGame?.remaining ?? 60
        for (const eff of update.effects) {
          if (eff.kind === 'score') score += eff.points
          else if (eff.kind === 'extract') remaining = 0
        }
        activeGame = { rule: activeRules[0], score, remaining }
      }
      syncPillarsUi()
    }
    const prevDirector = far.ondirector
    far.ondirector = (cmd) => {
      prevDirector?.(cmd)
      executeDirectorCommand(cmd)
    }
  }

  const setTool = (tool: PillarsTool | null) => {
    activeTool = tool
    if (tool === 'clay') {
      const gSdf = deps.getGpuSdfSculpt?.() ?? null
      if (gSdf && gSdf.active) {
        march.setSdfSculpt(null)
      } else {
        march.setSdfSculpt(ensureSdfSculpt())
      }
    } else {
      march.setSdfSculpt(null)
      deps.getGpuSdfSculpt?.()?.setPreviewBrush(null)
    }
    if (tool === 'scale') {
      staff.gun = { mode: 'scale', targetScale: 1 }
    } else if (tool === 'material') {
      staff.gun = { mode: 'material', material: 'concrete' }
    } else if (staff.gun) {
      staff.gun = null
    }
    syncPillarsUi()
  }

  const openSnapshots = () => {
    snapshotsOpen = true
    syncPillarsUi()
  }

  const closeSnapshots = () => {
    snapshotsOpen = false
    syncPillarsUi()
  }

  const unbindHotkeys = bindPillarHotkeys({
    cycleLook() {
      const next = nextLookTheme(march.lookTheme)
      const applied = setLookTheme(next, true)
      hud.notice(`Look: ${getLookTheme(applied).label}`, 2200)
    },
    toggleSnapshots() {
      if (snapshotsOpen) closeSnapshots()
      else openSnapshots()
    },
    toggleCreationBar() {
      setTool(activeTool ? null : 'clay')
    },
    capturePhoto() {
      void captureCinemaPhoto({ samples: 32 })
    },
  })

  const setDirectorChannel = (channel: RTCDataChannel | null) => {
    directorChannel = channel
    if (channel) {
      channel.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return
        try {
          const parsed = readDirectorCommand(JSON.parse(ev.data))
          if (parsed) executeDirectorCommand(parsed)
        } catch { /* ignore malformed channel message */ }
      })
    }
    syncPillarsUi()
  }

  const restoreHashSnapshot = async (): Promise<boolean> => {
    if (typeof location === 'undefined') return false
    const rawHash = location.hash || ''
    if (!rawHash.startsWith('#snap=') && !rawHash.startsWith('#world=')) return false
    const normalized = rawHash.replace(/^#snap=/, '#world=')
    const pending = snapshotFromHash(normalized)
    if (!pending) return false
    try {
      const snap = await pending
      applySnapshot(snap)
      hud.notice('World snapshot restored.', 3000)
      return true
    } catch (err) {
      console.warn('pillars: failed to decode hash snapshot:', err)
      return false
    }
  }

  // ── Reset Cleanup ───────────────────────────────────────────────────────
  deps.onReset(() => {
    march.decalSystem?.clear()
    march.voxelBvh?.clearAll()
    activeScaled.clear()
    blastFlashes.length = 0
    lastLaserHit = null
    sdfSculpt?.truncate(0)
    const gSdfReset = deps.getGpuSdfSculpt?.() ?? null
    if (gSdfReset) {
      gSdfReset.truncate(0)
      gSdfReset.setPreviewBrush(null)
    }
    latestClayStroke = null
    interpHasPrev = false
    if (hoverHighlighted) {
      march.setHoverHighlight(null)
      hoverHighlighted = false
    }
  })

  // ── Per-Frame Orchestration Hooks ───────────────────────────────────────
  const realmLookOptions: RealmLookOptions = {
    onLookTheme: (theme) => { setLookTheme(theme, true) },
    get dof() { return dofWanted },
    get frameInterp() { return march.frameInterp },
    onDof: (on) => setDof(on),
    onFrameInterp: (on) => setFrameInterp(on),
    photo: () => { void captureCinemaPhoto() },
    sharePhoto: async () => {
      if (!lastPhoto || photoBusy) { hud.notice(photoBusy ? 'Still rendering your photo.' : 'Take a cinema photo first.'); return }
      const result = await shareGame({ files: [lastPhoto], title: 'Voxels.World', text: 'My cinema photo', url: new URL('/', location.href).href })
      if (result === 'fallback') hud.notice('Share the PNG from your downloads.')
    },
    snapshot: () => openSnapshots(),
  }

  const glowLookForFrame = (seconds: number): GlowLookInput | null => {
    if (march.lookTheme === 'natural' && march.motionBlur <= 0 && !march.dof?.enabled) {
      return null
    }
    return march.buildGlowLook({ time: seconds })
  }

  const applyFrameInterp = (
    encoder: GPUCommandEncoder,
    blitSrc: GlowSource,
    renderSize: readonly [number, number],
    allocSize: readonly [number, number],
    outputSize: readonly [number, number],
    taaReset: boolean,
  ): GlowSource => {
    if (!march.frameInterp || reduced) {
      interpHasPrev = false
      return blitSrc
    }
    const outW = Math.max(1, outputSize[0])
    const outH = Math.max(1, outputSize[1])
    ensureInterpPrev(outW, outH)
    let result = blitSrc
    if (interpHasPrev && interpPrevView && !taaReset && !march.cameraCut) {
      const interpView = march.interpolateFrame(encoder, {
        prevColor: interpPrevView,
        currColor: blitSrc.color,
        renderSize,
        allocSize,
        outputSize,
        alpha: 0.5,
      })
      if (interpView) {
        interpGlowSrc.texture = blitSrc.texture
        interpGlowSrc.color = interpView
        interpGlowSrc.size[0] = outW
        interpGlowSrc.size[1] = outH
        interpGlowSrc.allocSize[0] = blitSrc.allocSize?.[0] ?? outW
        interpGlowSrc.allocSize[1] = blitSrc.allocSize?.[1] ?? outH
        result = interpGlowSrc
      }
    }
    if (interpPrevTex && blitSrc.texture) {
      encoder.copyTextureToTexture(
        { texture: blitSrc.texture },
        { texture: interpPrevTex },
        [Math.min(outW, blitSrc.texture.width, interpPrevW), Math.min(outH, blitSrc.texture.height, interpPrevH)],
      )
      interpHasPrev = true
    }
    return result
  }

  const updateFroxelFog = (encoder: GPUCommandEncoder, params: Omit<FroxelFogUpdateParams, 'orographic'>): boolean =>
    march.updateFroxelFog(encoder, params)

  const syncLocalLights = () => {
    if (skylineActive && skylineFeedCache) {
      march.syncSkylineLights(skylineFeedCache)
    }
  }

  const beforeDraw = (
    dt: number,
    view: View,
    seconds: number,
    giActive: boolean,
    froxelFogActive: boolean,
  ): { readonly waterCausticsPool: FlowingPoolBounds | null } => {
    const now = performance.now()

    // 2A: Creation tool hover highlight + smooth scale gun progression.
    const creationActive = staff.held || activeTool === 'clay' || activeTool === 'scale' || activeTool === 'material'
    if (creationActive) {
      const hit = staff.hoverHit ?? toolHoverHit
      if (hit) {
        march.setHoverHighlight(hit)
        hoverHighlighted = true
      } else if (hoverHighlighted) {
        march.setHoverHighlight(null)
        hoverHighlighted = false
      }
      if (!staff.held && !hoverPickPending && now - lastHoverPickMs >= 80) {
        lastHoverPickMs = now
        hoverPickPending = true
        void march.pickVis0(0.5, 0.5).then(
          (res) => { toolHoverHit = res },
          () => { toolHoverHit = null },
        ).finally(() => { hoverPickPending = false })
      }
    } else if (hoverHighlighted) {
      march.setHoverHighlight(null)
      hoverHighlighted = false
      toolHoverHit = null
    }

    if (activeScaled.size > 0) {
      for (const piece of activeScaled) {
        const track = scaledPieces.get(piece)
        if (!track || Math.abs(track.target - track.scale) < 0.002) {
          activeScaled.delete(piece)
          continue
        }
        const next = scaleGun(track.scale, track.target, dt)
        track.scale = next.scale
        piece.cell = track.baseCell * next.scale
      }
    }

    // 2C: Deferred world decals eye-relative sync (only when active decals exist).
    if (march.decalSystem && march.decalSystem.count > 0) {
      march.decalSystem.sync(view.eye, march.rain, seconds)
    }

    // 2C: Froxel fog vehicle wake (only when froxel fog is active and driving).
    if (froxelFogActive && alive.riding && now - lastVehicleWakeMs >= 100) {
      const tel = alive.telemetry
      if (tel && tel.kmh > 18) {
        const w = alive.where(alive.riding)
        if (w) {
          lastVehicleWakeMs = now
          march.pushFogWake({
            kind: 'vehicle',
            position: w.at,
            direction: w.front,
            radius: 28,
            halfLength: 22,
            carveStrength: 0.78,
            swirlStrength: 0.85,
            ttl: 3.8,
          })
        }
      }
    }

    // 2C: Active fire thermal updraft in SmokeGrid (throttled ~2 Hz when fires burn).
    const flames = deps.getFlames()
    if (flames.length >= 3 && smoke.smokeGrid && now - lastFireUpdraftMs >= 500) {
      lastFireUpdraftMs = now
      smoke.smokeGrid.addUpdraft({
        kind: 'fire',
        x: flames[0],
        y: flames[1],
        z: flames[2],
        radius: 26,
        height: 96,
        strength: 120,
        ttl: 1.5,
      })
    }

    // 2C: 10-second TimeClone recording / playback step.
    if (rewind) {
      const tc = rewind.timeClone
      if (tc.state === 'recording') {
        clonePosScratch[0] = view.eye[0]
        clonePosScratch[1] = view.eye[1]
        clonePosScratch[2] = view.eye[2]
        clonePoseScratch.yaw = pose.yaw
        clonePoseScratch.pitch = pose.pitch
        cloneInputScratch.yaw = pose.yaw
        cloneInputScratch.pitch = pose.pitch
        tc.recordSample(dt, clonePoseScratch, cloneInputScratch)
        if (activeTool === 'clone' && now - lastCloneUiMs >= 100) {
          lastCloneUiMs = now
          syncPillarsUi()
        }
      } else if (tc.state === 'playing') {
        const localScale = rewind.timeScaleAt(view.eye)
        tc.stepPlayback(dt, localScale)
        if (activeTool === 'clone' && now - lastCloneUiMs >= 100) {
          lastCloneUiMs = now
          syncPillarsUi()
        }
      }
    }

    // 3A: GPU Voxel BVH live build/upload removed (#1491): no shader currently binds or traces it,
    // while `march.initVoxelBvh` / `voxel-bvh.ts` stay intact for future ray tracing and ABI checks.

    // 3A: Skyscraper YouTube/video skyline radiance & gobo sync (zero work when skyline screen is off).
    if (march.screen.up > 0.01) {
      if (!skylineSampler) skylineSampler = createSkylineRadianceSampler()
      const videoEl = typeof document !== 'undefined'
        ? document.querySelector<HTMLVideoElement>('video:not([data-vw-ignore])')
        : null
      const rad = videoEl && videoEl.readyState >= 2 && !videoEl.paused
        ? skylineSampler.sampleVideo(videoEl, dt)
        : skylineSampler.sampleIframeFallback({ playing: true, paused: false, videoId: 'sf-skyline' }, seconds, dt)
      skylineFeedCache = {
        radiance: rad,
        placement: skylinePlacementFromView(view),
        gain: Math.min(2.0, march.screen.up * 1.4),
      }
      march.setSkylineRadiance(skylineFeedCache)
      skylineActive = true
    } else if (skylineActive) {
      skylineActive = false
      skylineFeedCache = null
      skylineSampler?.reset()
      march.setSkylineRadiance(null)
    }

    // 3A: Dynamic emissive GI emitters (driven vehicle headlights + decaying blast flashes).
    const vox = march.voxelizer
    if (giActive && vox) {
      vox.clearEmitters()
      if (alive.riding && march.lights > 0.05) {
        const w = alive.where(alive.riding)
        if (w) {
          const px = w.at[0] + w.front[0] * 18
          const py = w.at[1] + 8
          const pz = w.at[2] + w.front[2] * 18
          vox.addHeadlight(px, py, pz, w.front[0], w.front[1] - 0.08, w.front[2], 3.8, 3.4, 2.7, 260, 0.72, 0.92)
        }
      }
      for (let i = blastFlashes.length - 1; i >= 0; i--) {
        const bf = blastFlashes[i]
        bf.age += dt
        if (bf.age >= bf.ttl) {
          blastFlashes.splice(i, 1)
          continue
        }
        const fade = Math.max(0, 1 - bf.age / bf.ttl)
        vox.addBlast(bf.x, bf.y, bf.z, 9.0 * fade, 4.2 * fade, 1.4 * fade, bf.radius * 4.0, fade * fade)
      }
    } else if (blastFlashes.length > 0) {
      for (let i = blastFlashes.length - 1; i >= 0; i--) {
        blastFlashes[i].age += dt
        if (blastFlashes[i].age >= blastFlashes[i].ttl) blastFlashes.splice(i, 1)
      }
    }

    // 3A: Water caustics gating (disabled on phones; enabled lazily only near illuminated water).
    const pool = water.poolBounds
    const wantCaustics = !phone && march.day > 0.05 && (
      pool.active ||
      water.columns > 0 ||
      (bayOn && pose.y < 42 && core.ground_at(Math.round(pose.x * M), Math.round(pose.z * M)) <= 45)
    )
    if (wantCaustics !== causticsState) {
      causticsState = wantCaustics
      march.setWaterCaustics(wantCaustics)
    }

    // 5A/6A: Refresh active extraction / mini-game countdown chips (strictly no-op when idle!).
    if ((activeExtraction || activeGame) && now - lastChipTickMs >= 250) {
      lastChipTickMs = now
      if (activeGame) activeGame.remaining = Math.max(0, activeGame.remaining - 0.25)
      syncPillarsUi()
    }

    return { waterCausticsPool: pool.active ? pool : null }
  }

  const afterSubmit = (nowMs: number, view: View, flags: number, seconds: number) => {
    activeCamerasBuf.length = 0

    // 1. CarPlay exterior cameras (dashcam / automatic reverse backup camera).
    const cp = deps.getCarPlay()
    if (cp) {
      const cpViews = cp.cameraViews()
      for (let i = 0; i < cpViews.length; i++) activeCamerasBuf.push(cpViews[i])
    }

    // 2. Cockpit rear-view & side mirrors while seated inside a vehicle (desktop / non-phone).
    if (!phone && alive.inside && alive.riding) {
      const piece = moving.get(alive.riding.id)
      if (piece) {
        mountedMirrorsBuf.length = 0
        for (let i = 0; i < DEFAULT_COCKPIT_MIRRORS.length; i++) {
          mountedMirrorsBuf.push(mountCockpitMirror(DEFAULT_COCKPIT_MIRRORS[i], piece.pos, piece.rot))
        }
        const mirrorCams = cockpitMirrorViews(view, mountedMirrorsBuf)
        for (let i = 0; i < mirrorCams.length; i++) activeCamerasBuf.push(mirrorCams[i])
      }
    }

    // 3. Any explicit world Screen camera feeds.
    if (screenCameras.size > 0) {
      for (const binding of screenCameras.values()) {
        if (!binding.screen.hidden) activeCamerasBuf.push(binding.camera)
      }
    }

    if (activeCamerasBuf.length === 0 && !activePortalJunction) {
      if (portalTargetsAssigned) {
        march.setPortalTargets(null)
        portalTargetsAssigned = false
      }
      return
    }

    const pool = ensureFeeds()
    const refSize = deps.canvasSize()
    const auxFlags = flags & (SHADOWS | MIRRORS)
    activePortalTargetsBuf.length = 0

    for (let i = 0; i < activeCamerasBuf.length; i++) {
      const cam = activeCamerasBuf[i]
      pool.capture(cam, nowMs, refSize, (target, descriptor) => {
        // Submit each auxiliary view in its own command encoder/submission so shared uniforms never alias (`march.ts`).
        const auxEnc = device.createCommandEncoder({ label: `pillars-aux-${descriptor.id}` })
        march.renderAuxView(auxEnc, target, descriptor.view, auxFlags, seconds, {
          ...(descriptor.clip ? { clip: descriptor.clip } : {}),
        })
        device.queue.submit([auxEnc.finish()])
        activePortalTargetsBuf.push({
          id: descriptor.id,
          target,
          view: descriptor.view,
          camera: descriptor,
          ...(descriptor.clip ? { clip: descriptor.clip } : {}),
          ...(activePortalJunction ? { junction: activePortalJunction } : {}),
          flags: auxFlags,
          theme: march.lookTheme,
        })
        return true
      })
      const bound = screenCameras.get(cam.id)
      if (bound) bound.screen.feed = pool.read(cam.id)
    }

    if (activePortalTargetsBuf.length > 0) {
      march.setPortalTargets(activePortalTargetsBuf)
      portalTargetsAssigned = true
    }
  }

  const onBlast = (at: readonly [number, number, number], radius: number, normal?: V3) => {
    // 2C: Fog wake cavity, blast scorch decal & thermal updraft.
    march.pushFogWake({
      kind: 'explosion',
      position: [at[0], at[1], at[2]],
      radius: Math.max(24, radius * 2.4),
      carveStrength: 0.92,
      swirlStrength: 1.25,
      expandRate: 30,
      ttl: 5.5,
    })
    stampWorldDecal({
      kind: 'scorch',
      position: [at[0], at[1], at[2]],
      normal: normal ? [normal[0], normal[1], normal[2]] : [0, 1, 0],
      halfWidth: Math.max(8, radius * 1.4),
      depth: Math.max(6, radius * 0.8),
      emissive: 1.4,
      coolRate: 0.35,
      ttl: 120,
      faceMask: DECAL_FACE_MASK_ALL,
    })
    if (radius >= 8) {
      smoke.smokeGrid?.addUpdraft({
        kind: 'fire',
        x: at[0],
        y: at[1],
        z: at[2],
        radius: Math.max(18, radius * 1.8),
        height: Math.max(80, radius * 5),
        strength: 165,
        ttl: 4.5,
      })
    }
    // 3A: Dynamic emissive GI blast flash.
    if (blastFlashes.length >= MAX_BLAST_FLASHES) blastFlashes.shift()
    blastFlashes.push({ x: at[0], y: at[1], z: at[2], radius, age: 0, ttl: 0.65 })
    // 4A: Nearby active ragdolls / outer shock-ring NPCs trigger PD blast-cover reflex.
    const innerR = radius * 3 + 20
    const outerR = radius * 7 + 80
    let braced = 0
    for (const p of folkSeen.values()) {
      if (!canBrace(p, ragdolls, limp)) continue
      if (braced >= 6) break
      const dist = Math.hypot(p.at[0] - at[0], p.at[1] + 9 - at[1], p.at[2] - at[2])
      if (dist <= innerR || dist > outerR) continue
      const intensity = Math.max(0.2, Math.min(1, 1 - (dist - innerR) / Math.max(1, outerR - innerR)))
      braced++
      void ragdolls.onNearbyBlast(p.seed, p.at, at, intensity, limbs, p.yaw).catch(() => {})
    }
  }

  const onBulletHit = (pos: V3, normal: V3, material?: number | string, caliber = 1) => {
    let mat = -1
    if (typeof material === 'number') {
      mat = material & 15
    } else if (typeof material === 'string') {
      switch (material) {
        case 'water': mat = 5; break
        case 'glass': mat = 11; break
        case 'leaves': mat = 13; break
        case 'steel': mat = 12; break
        case 'wood': mat = 10; break
        case 'brick': mat = 8; break
        case 'plaster': mat = 9; break
        case 'concrete': mat = 7; break
        case 'asphalt': mat = 6; break
        case 'rock': mat = 2; break
        case 'lamp': mat = 15; break
        case 'flesh':
        case 'headshot':
          return
      }
    }
    // Water, foliage, and shattered glass do not keep static bullet-hole decals.
    if (mat === 5 || mat === 11 || mat === 13) return
    const cal = Number.isFinite(caliber) ? caliber : 1
    const halfW = cal >= 2 ? 2.4 : cal === 0 ? 1.1 : 1.5
    let kind: WorldDecalInput['kind'] = 'concreteSpall'
    let halfH = halfW
    let color: V3 = [0.052, 0.049, 0.045]
    let opacity = 0.92
    let emissive = 0.45
    let coolRate = 0.55
    let washResist = 0.62
    if (mat === 12) {
      kind = 'metalSlag'
      color = [0.024, 0.028, 0.036]
      opacity = 0.94
      emissive = cal >= 2 ? 2.25 : cal === 0 ? 1.45 : 1.85
      coolRate = 0.68
      washResist = 0.84
    } else if (mat === 10) {
      kind = 'woodSplinter'
      color = [0.048, 0.032, 0.018]
      halfH = halfW * 0.62
      opacity = 0.92
      emissive = 0.14
      coolRate = 1.6
      washResist = 0.58
    } else if (mat === 8 || mat === 9) {
      kind = 'concreteSpall'
      color = [0.072, 0.044, 0.036]
      opacity = 0.90
      emissive = 0.52
      coolRate = 0.50
      washResist = 0.55
    }
    stampWorldDecal({
      kind,
      position: [pos[0], pos[1], pos[2]],
      normal: [normal[0], normal[1], normal[2]],
      halfWidth: kind === 'woodSplinter' ? halfW * 1.45 : halfW,
      halfHeight: halfH,
      depth: 2.2,
      color,
      opacity,
      emissive,
      coolRate,
      washResist,
      ttl: 110,
    })
  }

  const onRocketHit = (pos: V3, normal: V3, radius = 12) => {
    const r = Math.max(9, radius * 1.35)
    stampWorldDecal({
      kind: 'scorch',
      position: [pos[0], pos[1], pos[2]],
      normal: [normal[0], normal[1], normal[2]],
      halfWidth: r,
      halfHeight: r,
      depth: Math.max(5.5, radius * 0.65),
      opacity: 0.95,
      emissive: 2.0,
      coolRate: 0.35,
      ttl: 150,
      faceMask: DECAL_FACE_MASK_ALL,
    })
  }

  const onLaserHit = (from: V3, to: V3, normal: V3) => {
    const now = performance.now()
    if (now - lastLaserDecalMs < 110) return
    lastLaserDecalMs = now
    const nLen = Math.hypot(normal[0], normal[1], normal[2])
    const n: V3 = nLen > 1e-4 ? [normal[0] / nLen, normal[1] / nLen, normal[2] / nLen] : [0, 1, 0]
    const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2]
    const len = Math.hypot(dx, dy, dz)
    const alongN = Math.abs(dx * n[0] + dy * n[1] + dz * n[2])
    // If `from -> to` is already a short surface-coplanar scar segment, stamp it directly;
    // otherwise `from` is the off-surface beam origin, so stamp on the struck surface at `to`
    // and connect continuous sweeping hits along the same plane (#862).
    if (len > 0.5 && len <= 40 && alongN <= 2.5) {
      const mid: V3 = [(from[0] + to[0]) * 0.5, (from[1] + to[1]) * 0.5, (from[2] + to[2]) * 0.5]
      stampWorldDecal({
        kind: 'laserBurn',
        position: mid,
        normal: n,
        tangent: [dx / len, dy / len, dz / len],
        halfWidth: Math.max(2.6, len * 0.5 + 1.5),
        halfHeight: 2.4,
        depth: 4.5,
        emissive: 2.4,
        coolRate: 0.55,
        ttl: 60,
      })
      lastLaserHit = { pos: [to[0], to[1], to[2]], normal: n, atMs: now }
      return
    }
    const prev = lastLaserHit
    if (prev && now - prev.atMs <= 350) {
      const sx = to[0] - prev.pos[0], sy = to[1] - prev.pos[1], sz = to[2] - prev.pos[2]
      const segLen = Math.hypot(sx, sy, sz)
      const samePlane = prev.normal[0] * n[0] + prev.normal[1] * n[1] + prev.normal[2] * n[2] > 0.7
      const segAlongN = Math.abs(sx * n[0] + sy * n[1] + sz * n[2])
      if (samePlane && segLen > 0.5 && segLen <= 28 && segAlongN <= 2.5) {
        const mid: V3 = [(prev.pos[0] + to[0]) * 0.5, (prev.pos[1] + to[1]) * 0.5, (prev.pos[2] + to[2]) * 0.5]
        stampWorldDecal({
          kind: 'laserBurn',
          position: mid,
          normal: n,
          tangent: [sx / segLen, sy / segLen, sz / segLen],
          halfWidth: Math.max(2.4, segLen * 0.5 + 1.4),
          halfHeight: 2.2,
          depth: 4.5,
          emissive: 2.4,
          coolRate: 0.55,
          ttl: 60,
        })
        lastLaserHit = { pos: [to[0], to[1], to[2]], normal: n, atMs: now }
        return
      }
    }
    stampWorldDecal({
      kind: 'laserBurn',
      position: [to[0], to[1], to[2]],
      normal: n,
      halfWidth: 2.4,
      halfHeight: 2.2,
      depth: 4.5,
      emissive: 2.4,
      coolRate: 0.55,
      ttl: 60,
    })
    lastLaserHit = { pos: [to[0], to[1], to[2]], normal: n, atMs: now }
  }

  const onVehicleSkid = (from: V3, to: V3, normal: V3, strength = 0.85) => {
    const now = performance.now()
    if (now - lastSkidDecalMs < 180) return
    lastSkidDecalMs = now
    const mid: V3 = [(from[0] + to[0]) * 0.5, (from[1] + to[1]) * 0.5, (from[2] + to[2]) * 0.5]
    const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2]
    const len = Math.hypot(dx, dy, dz)
    stampWorldDecal({
      kind: 'wallSkid',
      position: mid,
      normal,
      tangent: len > 1e-3 ? [dx / len, dy / len, dz / len] : undefined,
      halfWidth: Math.max(4, len * 0.5 + 2),
      halfHeight: 2.6,
      depth: 4.0,
      opacity: Math.max(0.2, Math.min(1, strength)),
      ttl: 90,
    })
  }

  const onTireSkid = (stamp: TireSkidStamp) => {
    if (march.decalSystem) { march.decalSystem.ring.addTireSkid(stamp); return }
    decalsInitPromise ??= march.ensureDecalSystem(phone ? 64 : 256).then(
      () => {},
      (e: unknown) => { console.warn('pillars: decal system init failed:', e); decalsInitPromise = null },
    )
    void decalsInitPromise.then(() => { march.decalSystem?.ring.addTireSkid(stamp) })
  }

  let lastCapturedFrame: BufferFrame | null = null
  const captureBuffers = async (): Promise<BufferCapture | null> => {
    try {
      const frame = await march.captureBuffers()
      const prev = lastCapturedFrame
      lastCapturedFrame = frame
      return prev ? { ...frame, previous: prev } : frame
    } catch {
      return null
    }
  }

  return {
    acoustics,
    realmLookOptions,
    contraptionBackend,
    contraptions,
    wasmRagdolls,
    get lookTheme() { return march.lookTheme },
    setLookTheme,
    setDof,
    setFrameInterp,
    captureCinemaPhoto,
    captureBuffers,
    cameraFeed: (id) => feeds?.read(id) ?? null,
    setDashcam: (enabled) => { deps.getCarPlay()?.dashcam(Boolean(enabled)) },
    setScreenCamera: (id, binding) => {
      if (!binding) {
        const prev = screenCameras.get(id)
        if (prev) prev.screen.feed = null
        screenCameras.delete(id)
        feeds?.release(id)
        return
      }
      screenCameras.set(id, binding)
    },
    setPortalJunction: (junction) => { activePortalJunction = junction },
    setTool,
    openSnapshots,
    closeSnapshots,
    attachRewind(rw) {
      rewind = rw
      march.setTimeBubbles(rw)
      march.setExternalPasses({ rewind: rw })
    },
    onSoundReady,
    receiveBulletin,
    setDirectorChannel,
    sendDirector: (command) => Boolean(directorChannel && sendDirectorCommand(directorChannel, command)),
    executeDirectorCommand,
    handlePillarEvents,
    glowLookForFrame,
    applyFrameInterp,
    updateFroxelFog,
    syncLocalLights,
    beforeDraw,
    afterSubmit,
    onBlast,
    onBulletHit,
    onRocketHit,
    onLaserHit,
    onVehicleSkid,
    onTireSkid,
    restoreHashSnapshot,
    get lastSnapshotPortal() { return lastSnapshotPortal },
    get uiVisible() { return uiVisible },
    dispose() {
      unbindHotkeys()
      motionQuery?.removeEventListener?.('change', onReducedMotionChange)
      pillarsUi.dispose()
      feeds?.destroy()
      feeds = null
      sdfSculpt?.destroy()
      sdfSculpt = null
      interpPrevTex?.destroy()
      interpPrevTex = null
      interpPrevView = null
      world.onPillarEvents = null
      if (hoverHighlighted) {
        march.setHoverHighlight(null)
        hoverHighlighted = false
      }
    },
  }
}
