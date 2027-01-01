import type { Target } from '../probe/gpu.ts'
import type { View } from './march.ts'
import type { LocalLightSink } from './lights.ts'
import type { BulletImpactMaterial, CombatSound } from './sound/combat.ts'
import type { WeaponAction } from './weapon-pose.ts'
import type { WeaponMount, WeaponToolName } from './weapon-mesh.ts'
import type { BoneId } from './ragdoll-bridge.ts'
import type { ShooterTelemetry, ZoomStage } from './hud-shell.ts'

export type Vec3 = readonly [number, number, number]
export type ToolName = WeaponToolName
export interface MovementSample {
  /** Horizontal on-foot speed (cells/s). */
  readonly speed: number
  /** Whether the character has no foot on ground. */
  readonly airborne: boolean
  /** Whether crouch is held on foot. */
  readonly crouching: boolean
}

export interface WeaponTelemetry extends ShooterTelemetry {
  /** Full deterministic angular recoil offset `[pitchDeg, yawDeg]` applied to bullets (degrees). */
  readonly recoilDeg: readonly [number, number]
  readonly recoilIndex: number
  readonly maxMoveSpeed: number
  readonly boltProgress: number
  readonly reloading: boolean
  readonly reloadProgress: number
}

import type { CoreSubset } from './core-abi.d.ts'

export type MeleeExports = CoreSubset<
  | 'melee_reset' | 'melee_set_ground' | 'melee_spawn' | 'melee_remove' | 'melee_count'
  | 'melee_ignite' | 'melee_set_color' | 'melee_set_hand' | 'melee_step' | 'melee_drive_hand'
  | 'melee_events_ptr' | 'melee_events_len' | 'melee_glow_ptr' | 'melee_glow_count'
  | 'melee_pose_room' | 'melee_pose' | 'melee_blade'
>

// ── What the tools ask of the world ─────────────────────────────────────────

export interface RayHit {
  /** Where the ray met something, in cells. */
  pos: Vec3
  /** The surface's unit normal there. */
  normal: Vec3
  dist: number
  /** A body's id if it met a loose body (`0` or absent: the world's own cells). */
  bodyId?: number
  /** Glass or a mirror: a laser reflects off it. */
  mirror?: boolean
  /** Hard enough for a grazing bullet to ricochet, as with steel or stone. */
  hard?: boolean
  /** Seed of an NPC (`folkSeen`) if the ray met a pedestrian. */
  npcSeed?: number
  /** Exact bone known for firearm impacts along the muzzle ray. */
  npcBone?: BoneId
  npcAlreadyRagdoll?: boolean
  /** Street vehicle metadata if the ray met a vehicle in `streetLife`. */
  car?: { id: number; kind: 'parked' | 'traffic' | 'cable' | 'tram'; living: boolean; emergency?: 'police' | 'ambulance' }
  /** Core material id (0..15) or semantic impact material for per-material hit audio (#861). */
  material?: number | BulletImpactMaterial
}

export interface BeamSegment { a: Vec3; b: Vec3; reflected?: boolean }

/** One end of a cable: a point in the world, on a loose body (`bodyId`) or on the static world (`0`). */
export interface CableAnchor { pos: Vec3; bodyId: number }

/**
 * Third-person character holding the equipped weapon when the player's own figure is visible.
 * Returning null (first-person view, flying camera, vehicle, or headless tests) keeps first-person
 * eye-relative weapon placement.
 */
export interface WeaponHolder {
  /** World-space position of the character's feet (cells). */
  feet: Vec3
  /** World-space `handR` attachment origin on the character's right forearm (cells). */
  handPos: Vec3
  /** World-space unit basis of `handR`: right (+X), up (+Y, toward elbow), back (+Z). Forward out of hand is `-handUp`. */
  handRight: Vec3
  handUp: Vec3
  handBack: Vec3
  /** Character facing yaw (radians, 0 north / -Z). */
  yaw: number
  /** The hand as it is drawn in this frame (`Person.handDrawn`: 12 floats as `handR`), where that is not the one above. Flash and tracer leave its gun; the round does not. */
  drawn?: ArrayLike<number> | null
}

/** What the rifle's vehicle probes found for one round, resolved once before damage and effects (#2266). */
export interface VehicleShotResolution {
  /** A punctured tire consumed the round before the glass probe. */
  readonly tire?: 'hit'
  /** `'hit'`: a mounted pane took the round (already applied); `'miss'`: probed, body steel; absent: not probed. */
  readonly glass?: 'hit' | 'miss'
}

export interface CombatToolCallbacks {
  /** Third-person holder when the player's character figure is drawn; null in first-person or flying mode. */
  holder?(): WeaponHolder | null
  /** The page can draw saber and racket meshes in the explicit on-foot first-person view. */
  viewWeaponMesh?(): boolean
  /** The core instance that hosts the melee arena (the page's or a worker's). Without it the saber is drawn but cuts nothing. */
  melee?: MeleeExports | WebAssembly.Instance | null
  /** Where the arena's blades meet the world (default `world`: the solver's cells in that instance). `plane` asks `groundAt`. */
  meleeGround?: 'none' | 'plane' | 'world'
  combatAudio?: Partial<CombatSound> | null
  emitSparks?(at: Vec3, dir: Vec3, count: number, color: Vec3): void
  /** Spawns soft depth-faded forward-scattering impact dust/smoke clouds on firearm hits (#1566). */
  emitImpactDust?(at: Vec3, normal: Vec3, material: number | BulletImpactMaterial | undefined, caliber: 0 | 1 | 2): void
  /** First thing along a ray within `maxDist` cells. Without it shots fly to their range and lasers go straight. */
  raycast?(origin: Vec3, dir: Vec3, maxDist: number): RayHit | null
  /** Firearm impact query with exact bone hits and cover occlusion. Defaults to the ordinary raycast. */
  firearmRaycast?(origin: Vec3, dir: Vec3, maxDist: number): RayHit | null
  /**
   * What the sight is on behind what it met first: whoever is seen sitting in a car, whose side the ray meets. The barrel
   * is beside the eye, so a round sent to where the sight meets the side goes past them. Null if it is on nobody there.
   */
  sightWithin?(eye: Vec3, dir: Vec3, met: RayHit): Vec3 | null
  /** Height of the ground's top (cells) at a column, for `meleeGround: 'plane'`. */
  groundAt?(x: number, z: number): number
  /** Cells a blade carved out of the world (x, y, z triplets): the page edits them out. */
  carveCells?(cells: Int32Array): void
  /** The swept blade this frame, for loose bodies it passes through (core `bodies_carve_capsule`). */
  carveCapsule?(a: Vec3, b: Vec3, radius: number): void
  igniteCell?(cell: Vec3): void
  /**
   * Launches the physical round and hands the host the same contact used for tracer and impact foley.
   * `shot` says what the vehicle probes already resolved for this contact (#2266): a glass hit was
   * applied once already, so the host must not dent the body for the same round.
   */
  ballisticsFire?(caliber: number, origin: Vec3, dir: Vec3, hit: RayHit | null, shot?: VehicleShotResolution): number
  /**
   * Optional vehicle tire-puncture probe called when a firearm ray hits a vehicle (`bodyId` or `car`, #2168).
   * Return the struck tire's world hit position and outward air-puff direction when the bullet punctures
   * a rubber tire annulus (suppressing metallic ricochet & triggering air-escape hiss SFX + dust puff).
   */
  probeVehicleTire?(hit: RayHit, origin: Vec3, dir: Vec3): { readonly hitWorld: Vec3; readonly puffDir: Vec3; readonly footIndex: number } | null
  /**
   * Optional vehicle glass-pane probe called when a firearm ray hits a vehicle (`bodyId` or `car`, #2266).
   * Return the struck pane hit when the bullet hits a mounted, unshattered glass pane (shattering tempered
   * side/rear panes via #2186 or opening a laminated windscreen hole + crack web, suppressing steel sparks).
   */
  probeVehicleGlass?(hit: RayHit, origin: Vec3, dir: Vec3): { readonly hitWorld: Vec3; readonly normalWorld: Vec3; readonly glassType: 'laminated' | 'tempered'; readonly shattered: boolean; /** A parked car's pane, read from its street pose: the wake applies it, so the round is not yet resolved (#2266). */ readonly deferred?: boolean } | null
  /** core `shockwave_blast`. */
  shockwaveBlast?(at: Vec3, radius: number, pressure: number, shrapnel: number): number
  /** Called when a rocket detonates against a raycast hit (`hit`, incoming `dir`). */
  onRocketHit?(hit: RayHit, dir: Vec3): void
  /** core `beams_fire`: its segment count, or the segments themselves when the host can read them. */
  beamsFire?(origin: Vec3, dir: Vec3, power: number, dt: number): number | readonly BeamSegment[] | void
  /** core `joints_add_rope`. Returns the joint id, `0` if refused. */
  jointsAddRope?(a: CableAnchor, b: CableAnchor, maxLen: number, breakForce: number): number
  /** core `joints_remove`. Removes an evicted or cleared rope joint from the solver. */
  jointsRemove?(jointId: number): number | boolean | void
  /** core `joints_set_winch` (cells/s, positive reels in). */
  jointsSetWinch?(jointId: number, speed: number): number | boolean
  /** Where an anchor is now (it moves with its body). Without it an anchor stays where it was set. */
  anchorAt?(anchor: CableAnchor): Vec3 | null
}

export interface CombatToolsOptions {
  /** Plasma colour of the saber (linear RGB; brightness is added by the renderer). */
  saberColor?: Vec3
  /** World cell scale relative to 10 cm cells (`1` normally). */
  cellScale?: number
  /** Deterministic PRNG seed for firearm spread dispersion (default `0x5eeda11`). */
  seed?: number
  /** Whether stochastic spread dispersion is added atop angular recoil (default `true`). */
  spreadEnabled?: boolean
}

export interface CombatToolsState {
  tool: ToolName | null
  saber: { id: number; physics: boolean; ignited: boolean; extension: number; tipSpeed: number; swinging: boolean; carved: number; clashes: number }
  rifle: { shots: number; tracers: number; ricochets: number }
  /** Live firearm telemetry when a firearm is equipped, else null (#863). */
  firearm: WeaponTelemetry | null
  /** Normalized barrel heat (0..1) of the active firearm for shimmer & thermal signatures (#1566). */
  barrelHeat: number
  rocket: { fired: number; inFlight: number; blasts: number }
  laser: { firing: boolean; segments: number; reflections: number }
  grapple: { phase: 'idle' | 'anchored' ; cables: number; refused: number; pending: Vec3 | null; winch: number }
  glowCells: number
}

export interface CombatHeatWake {
  readonly a: readonly [number, number, number]
  readonly b: readonly [number, number, number]
  readonly radius: number
  readonly strength: number
}

export interface CombatReticleTarget {
  readonly origin: readonly [number, number, number]
  readonly pos: readonly [number, number, number]
  readonly normal: readonly [number, number, number]
  readonly dir: readonly [number, number, number]
  readonly dist: number
  readonly spreadRad: number
  readonly onHostile: boolean
}

export interface CombatOpticsFeed {
  readonly barrelHeat: number
  readonly barrelPos: readonly [number, number, number] | null
  readonly barrelDir: readonly [number, number, number] | null
  readonly wakes: readonly CombatHeatWake[]
  readonly reticle: CombatReticleTarget | null
  readonly adsActive: boolean
  readonly reducedFlash: boolean
}

export interface CombatTools {
  readonly tool: ToolName | null
  select(tool: ToolName | null): void
  /** Primary input: a click (down) and its release (up). What it does depends on the tool. */
  primary(eye: Vec3, dir: Vec3, down: boolean): void
  /** Holding aim narrows the view. Only a dedicated scope replaces the shoulder camera. */
  setAim(held: boolean): boolean
  zoomBy(direction: 1 | -1): boolean
  readonly raised: boolean
  readonly shoulderZoom: number
  /** Tap input: saber on/off, AWP 2-stage scope cycle, grapple cancel. */
  secondary(eye: Vec3, dir: Vec3): void
  /** Starts reloading the active firearm (`KeyR`); returns true if a reload began. */
  reload(): boolean
  /** Cycles scope zoom stage (`0 -> 1 -> 2 -> 0`) for scoped firearms (AWP) and returns the new stage. */
  cycleZoom(): ZoomStage
  /** Feeds live on-foot movement state (speed in cells/s, airborne, crouching) into firearm inaccuracy (#863). */
  setMovement(sample: Partial<MovementSample>): void
  /** Live firearm telemetry (spread, recoil, zoom, mag/reserve, accuracy threshold) for shooter HUD & viewkick. */
  telemetry(): WeaponTelemetry | null
  /** Scroll or keys: reels the newest cable in (positive) or out. */
  reel(amount: number): void
  ignite(on?: boolean): void
  swing(): void
  fireRifle(eye: Vec3, dir: Vec3): void
  /** Adds a world-space bullet tracer streak (e.g. for police/NPC shootouts). */
  addTracer(from: Vec3, to: Vec3, opts?: { speed?: number; ricochet?: boolean }): void
  /** Someone else's laser, by whose it is: drawn for `ms` from now, or until the next word of it. */
  addBeam(by: string, from: Vec3, to: Vec3, ms: number): void
  fireRocket(eye: Vec3, dir: Vec3): void
  fireLaser(eye: Vec3, dir: Vec3, dt: number): void
  stopLaser(): void
  grappleClick(eye: Vec3, dir: Vec3): 'anchored' | 'linked' | 'missed' | 'refused'
  /** Advances every tool by `dt` seconds with the eye where it is now. */
  update(dt: number, eye: Vec3, dir: Vec3): void
  /** What would be drawn now: `count` primitives of `PRIM_FLOATS` each, relative to `eye`. */
  drawList(eye: Vec3, forward: Vec3): { data: Float32Array; count: number }
  /** Preview the eye-relative prop at the next combat step without advancing simulation. */
  viewWeapon(eye: Vec3, forward: Vec3, dt: number): WeaponMount | null
  /** Uploads instance/uniform data; returns true when primitives are ready for `record(pass)`. */
  prepare(to: Target, view: View, time?: number): boolean
  /** Records prepared combat tool primitives into an active colour-only (or colour + reactive) render pass. */
  record(pass: GPURenderPassEncoder, withReactive?: boolean): void
  draw(encoder: GPUCommandEncoder, to: Target, view: View, time?: number): void
  /** Emits bounded 2-frame dynamic muzzle-flash bounce lights into `LocalLights` (#1566). */
  emitLights(sink: LocalLightSink): void
  /** Enables or disables WCAG-safe reduced-flash mode (disables muzzle bounce lights & damps flash spikes). */
  setReducedFlash(on: boolean): void
  readonly reducedFlash: boolean
  /** Zero-GC snapshot of barrel heat, tracer heat wakes, and the aim hit (ADS focus) for `combat-optics.ts` (#1566). */
  opticsFeed(eye: Vec3, forward: Vec3): CombatOpticsFeed
  /** Live weapon action snapshot for animating a third-person character (`peekDt` previews the upcoming step). */
  action(peekDt?: number): WeaponAction
  /** Empties live projectiles, cables, sparks, flashes and visual state (on world Reset). Pass `removeJoints = true` to also call `jointsRemove` for each cable. */
  clear(removeJoints?: boolean): void
  state(): CombatToolsState
  destroy(): void
}

export interface CombatModule {
  hasMeleeExports(x: unknown): x is MeleeExports
  createCombatTools(device: GPUDevice | null, format: GPUTextureFormat, callbacks?: CombatToolCallbacks, options?: CombatToolsOptions): Promise<CombatTools>
}
