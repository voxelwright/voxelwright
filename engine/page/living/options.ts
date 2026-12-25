import type { CameraOccludersFn } from "../camera-occluders.ts"
import type { PanelCrumbHeat } from "../crumbs.ts"
import type { Hud } from "../hud.ts"
import type { Input } from "../input.ts"
import type { Ask } from "../mover.ts"
import type { Piece } from "../pieces.ts"
import type { Aboard, Link, Seat } from "../link.ts"
import type { Things } from "../things.ts"
import type { Powertrain, Thing } from "./types.ts"

export interface LivingOptions {
  /** Optional ambient vehicle cap override (defaults to `BUDGET.maxLiving`, #255). */
  maxAmbient?: number
  send(ask: Ask): void
  /** Says that something is to move, so that the solver is asked for steps again. */
  wake(): void
  piece(id: number): Piece | undefined
  /** Last solver pose, including non-tick replies such as repairs. Both tuples are borrowed. */
  reported?(piece: Piece): { toPos: Piece['pos']; toRot: Piece['rot'] } | undefined
  /** The page's keys and pointer (input.ts): riding is a mode of its own there. */
  input: Input
  /** What is shown over the picture (hud.ts): the cue beside a thing, the card while riding. */
  hud: Hud
  /** The eye: metres, and which way it looks; `tilt` turns its whole frame (main.ts `view`), as it does in the seat. */
  pose: { x: number; y: number; z: number; yaw: number; pitch: number; tilt?: [number, number, number, number] }
  /** Draws a block of finer cells as a piece (pieces.ts), for a thing's fine look: placed each frame where the body is. */
  look?: (kinds: Uint16Array, size: [number, number, number], opts?: { smooth?: boolean; fallback?: Uint16Array; surface?: Uint32Array; meshOnly?: boolean }) => Piece
  /** Updates an existing fine-look Piece in place after local skin destruction or repair (#584). */
  refitLook?: (piece: Piece, kinds: Uint16Array, size: [number, number, number], surface?: Uint32Array) => void
  /** How high the ground is at a place (metres). */
  ground(x: number, z: number): number
  /** Where the person's own body is when they are on foot (cells, at the height of their chest), or null: what is near is near that. */
  body?: () => [number, number, number] | null
  /** Whether a solver body id belongs to a person's figure on foot (never dents cars or throws metal crash sparks). */
  person?: (id: number) => boolean
  /** Optional physical car-entry hook (#1279): returns true when an animated entry sequence owns mounting `thing`. */
  onEnter?: (thing: Thing) => boolean
  /**
   * The same for a passenger's seat (#2447), once the world has given it: `seat` of `thing`, got into from its `side` (-1 left,
   * 1 right). True when a sequence owns the way in and ends in `mount(thing, { seat, granted: true })`. And out of one: true
   * when a sequence owns the way out and ends in `mount(null)`. 'busy': they are at something else, or down, and the seat is
   * given back.
   */
  onEnterSeat?: (thing: Thing, seat: Seat, side: -1 | 1) => boolean | 'busy'
  onLeaveSeat?: (thing: Thing, seat: Seat) => boolean
  /** The world gave the seat they are on their way to in a thing (its record's id) to somebody else. True when they were. */
  onLostSeat?: (ref: string) => boolean
  /** A voluntary exit only. Wrecks and scripted dismounts must still release immediately. */
  onExit?: (thing: Thing) => boolean
  /**
   * What the driver who asked to get out does in the seat first: brakes to a stop, or lets the car run while they make
   * ready to jump. False: nothing, they go now. `now` is asked in a hurry (the key again, or the wheels off the ground).
   */
  exitWaits?: (thing: Thing, now: boolean) => 'brake' | 'coast' | false
  /** The wish to get out ended before they did: the game put the car elsewhere, or took them out of it. */
  exitDropped?: () => void
  /** Suppresses the enter-vehicle prompt while an entry sequence is already underway (#1279). */
  suppressEnter?: () => boolean
  /** What a cell of the world is made of (0: nothing), as this page has it: for keeping the eye that rides out of what stands. */
  kind?: (x: number, y: number, z: number) => number
  /** Single-call Wasm camera clearance ray (`core.world_clear_way`), returning `< 0` when unavailable to fall back to `kind`. */
  clearWay?: (hx: number, hy: number, hz: number, ox: number, oy: number, oz: number) => number
  /** Nearby dynamic camera occluders (street traffic cars, fallen street furniture/poles, broken rigid bodies, #2590). */
  cameraOccluders?: CameraOccludersFn
  /** In a shared world: the page's line to it, and the made things it knows. The world's own process moves every living thing; this page only says what a rider asks. */
  world?: Link | null
  /** The page's person gets on a thing (true) or is set down off it (false): a body on foot is taken up and put down. */
  ridden?: (on: boolean, eye?: { readonly x: number; readonly y: number; readonly z: number }, keepHeld?: boolean) => void
  made?: () => Things
  /** In a shared world: what this page's own fleet knows of a mesh car by its id, which a record does not tell (where its wheels are, and the box its mesh rests in). Null for a car it has not. */
  fleetOf?: (id: string) => Promise<Pick<Thing, 'ownWheels' | 'coarseMesh'> | null>
  /** A body taken out of the solver with nothing told of it (`vanish`): whoever keeps its piece lets it go. */
  dropped?: (id: number) => void
  /**
   * Whether the eye may be put in the seat at all (Experimental Settings toggle or `?seat=1`). Off by default: from
   * the seat the car's own flat gauge hood filled the lower picture, its A-pillar drew as loose cubes (its inside
   * lies against the glass, and a face is made only onto air) and its side mirror floated; the view is kept as an
   * opt-in experimental toggle for its work to go on.
   */
  seat?: boolean
  /** Dynamic camera lens effects while driving: extra FOV (degrees), roll (radians), speed-energy (0..1), and signed lateral drift blur (-1..1). */
  lens?: (fovAdd: number, rollAdd: number, energy: number, driftBlur?: number) => void
  /** Current world time scale (default 1); tyre smoke and boost exhaust spawn on it, so slow motion and a frozen world do not emit at wall-clock speed (#414). Engine smoke is put on world time by puffs.ts. */
  rate?: () => number
  /** Driving visual FX: tire smoke, exhaust pops, persistent skidmarks, sparks, and weather/surface reads. */
  fx?: {
    smoke(at: readonly [number, number, number], vel: readonly [number, number, number], intensity: number, colour?: readonly [number, number, number] | readonly [number, number, number, number]): void
    exhaust(at: readonly [number, number, number], dir: readonly [number, number, number], pop?: boolean, boost?: boolean): void
    /** Velocity-scaled rain tire rooster-tail spray off a grounded tire on wet asphalt (#1567). */
    roosterTail?(at: readonly [number, number, number], carVel: readonly [number, number, number], rightAxis: readonly [number, number, number], speedKmh: number, rainWet: number): void
    /** Volumetric 3D froxel drift-smoke wake lit from inside by red taillights & streetlamps (#1567). */
    driftWake?(at: readonly [number, number, number], vel: readonly [number, number, number], intensity: number): void
    track(wheel: number, at: readonly [number, number, number], strength: number, colour?: readonly [number, number, number]): void
    lift(wheel?: number): void
    /** Rubber that lasts lap after lap (decals.ts `tireSkid`), laid by a wheel sliding sideways past `RUBBER_SLIP` on a paved road; `slip` is its lateral slip 0..1. */
    rubber?(wheel: number, at: readonly [number, number, number], slip: number): void
    /** The wheel's rubber stops (it gripped again or left the ground): the next mark starts afresh. */
    rubberLift?(wheel: number): void
    sparks(at: readonly [number, number, number], strength: number): void
    /** A hard crash (#37): dust, chips of the paint it was struck on (`kind`), and shards of glass if a window cracked. */
    crash?(at: readonly [number, number, number], strength: number, kind: number, glass: boolean, panel?: PanelCrumbHeat): void
    /** Reflective window glass shatter shards triggered at real glass cluster centroids (#584). */
    shatterGlass?(at: readonly [number, number, number], strength: number): void
    /** A damaged engine under the bonnet (#37, #584, #2188), for one frame of `dt` seconds: steam, then dark smoke, then flames as `level` goes from 0.25 to 1. */
    engine?(at: readonly [number, number, number], level: number, dt: number, source?: Piece, outDir?: readonly [number, number, number]): void
    rain(): number
    day(): number
    surface(x: number, z: number): number
  }
  /** Driving audio hooks: continuous engine/motor/tire/road beds, powertrain-aware one-shot events, horn/bell, and car radio. */
  audio?: {
    drive(v: { rpm: number; load: number; tone: number; slip: number; roll: number; rough: number; boost?: number; kind?: Powertrain; car?: string } | null): void
    event(kind: 'door' | 'start' | 'shift' | 'pop' | 'thump' | 'exit' | 'handbrake' | 'stop' | 'window' | 'seatbelt' | 'trunk' | 'wiper', force?: number, powertrain?: Powertrain): void
    horn(on: boolean, powertrain?: Powertrain): void
    siren?(info: { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null): void
    radio?(action: 'cycle' | 'next' | 'prev' | 'open' | 'enter' | 'exit', car?: { carId?: number; ambient?: boolean }): void
    /** Each frame in a shared car: the one radio everyone in it hears (sound/car-radio.ts). Null: out of it. */
    sharedRadio?(car: { id: string; driving: boolean; others: () => readonly Aboard[] } | null, dt: number): void
    radioKey?(code: string, e?: KeyboardEvent): boolean
    bindRadioButton?(el: HTMLElement): () => void
  }
}
