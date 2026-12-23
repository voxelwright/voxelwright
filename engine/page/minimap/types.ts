// Minimap & fullscreen world map public/internal types (#1500).
import type { MapCamera } from "../map-gpu.ts"
import type { GpsRoute, GpsStop, MultiStopRoute, RouteProgress } from "../gps.ts"
import type { MapData, MapPlace } from "../nav-data.ts"
import type { SheetSnap } from "../world-map-ui.ts"
import type { PlacesPayload } from "../places-data.ts"
import type { Input } from "../input.ts"
import type { Hud } from "../hud.ts"
import type { MapCar, MapPerson } from "./people.ts"
export type { MapCar, MapPerson } from "./people.ts"

export interface MapDiveState {
  cam: MapCamera
  /** Overlay opacity (0..1): 1 = full stylized 3D map, 0 = fully dissolved into live voxel world. */
  opacity: number
  /** Optional target marker drawn cleanly over the diving 3D map. */
  target?: { x: number; z: number; name?: string }
}

export interface MapCameraSnapshot {
  cx: number
  cz: number
  yaw: number
  tilt: number
  span: number
  extrude: number
}

export interface EntryPickTarget {
  /** World metres (x east, z south). */
  x: number
  z: number
  /** Display name shown on the pin and Start card. */
  name: string
  /** Optional subtitle shown under the name in the Start card. */
  subtitle?: string
  /** Optional preferred street facing yaw (radians). */
  yaw?: number
}

export interface EntryPickOptions {
  initial: EntryPickTarget
  /** Called whenever the visitor selects a different spot on the map (to pre-warm that location). */
  onSelect?(target: EntryPickTarget): void
  /** Called when the visitor confirms Start from the map. */
  onStart(target: EntryPickTarget, cam: MapCameraSnapshot): void
  /** Called if the visitor closes/cancels the map back to the first view. */
  onCancel(): void
}

export interface MapSystemOptions {
  readonly garages?: readonly import('../map-search.ts').MapGarage[]
  device: GPUDevice
  format: GPUTextureFormat
  input: Input
  hud: Hud
  /** Current player position & heading in world metres / radians (0 = North/-z, +pi/2 = East/+x), plus horizontal speed (m/s) and optional live driving state. */
  player(): { x: number; y: number; z: number; yaw: number; speed: number; driving: boolean; flying: boolean; drifting?: boolean; slip?: number }
  /** Current daylight level (0 = night, 1 = day). */
  day(): number
  /** Whether the visitor has entered the world (false during first-view landing screen). */
  engaged(): boolean
  /** Whether main engine rendering is paused (e.g. during GPU benchmarks). */
  paused(): boolean
  /** Called once when the visitor first engages (triggers lazy MAP1 load with zero cold-load bytes). */
  onEngage?(): void
  /** Called right before the fullscreen map opens (lets an active optical dive cancel cleanly). */
  onOpen?(): void
  /** Optional fast-travel handler: lets the visitor dive straight to the chosen destination from the map camera. */
  onVisit?(x: number, z: number, name: string, cam: MapCameraSnapshot): Promise<boolean | void> | boolean | void
  /**
   * Draws a layer of its own over the corner map's picture, under its pins and the player's arrow (a race's route,
   * checkpoints and rivals, features/racing.ts). `project` puts a world place (metres) on the canvas in CSS pixels, or
   * null behind the camera.
   */
  layer?: (ctx: CanvasRenderingContext2D, map: {
    project(x: number, z: number): readonly [number, number, ...number[]] | null
    pxPerMetre: number; bounds: null
    /** The clipped map in CSS pixels, and its heading for off-map bearings. */
    width: number; height: number; yaw: number
    /** Compass centre so a layer can keep rim markers clear of it. */
    northX: number; northY: number
    /** A short, centred badge legend on the layer, using the compass sprite cache. */
    label(text: string, x: number, y: number): void
  }) => void
  /**
   * Places of a kind the player can use, pinned on both maps (#711: the garages, features/garages.ts): a round badge
   * with a glyph, kept at the corner map's edge when off it, named on the full map.
   */
  markers?: () => readonly MapMarker[]
  /**
   * The other players as they are drawn now (#2447), marked on both maps in their own colour. Read each frame: nobody else
   * here is an empty list, and then nothing about the maps changes.
   */
  people?: () => readonly MapPerson[]
  /** The player's own car where it stands, once they have got out of it; null while they drive it, or have none. */
  myCar?: () => MapCar | null
  /** Setting the player down beside another: why it cannot be done now, in words for the player, or null; and doing it, from the map's camera. */
  goTo?: { why(by: string): string | null; go(by: string, cam: MapCameraSnapshot): void }
  /** Optional DoorSmash delivery shift predicate; when active, prepends the dynamic DoorSmash filter chip (#1340). */
  shiftActive?: () => boolean
}

/** A pin on both maps (`markers`): where (metres), its name, its badge's colour and glyph (an SVG path in a 24-unit box). A `board` is one of many to find, so the corner map does not hold it at its edge. */
export interface MapMarker { x: number; z: number; name: string; colour: string; glyph: string; kind?: 'store' | 'board' }

export type MapWaypoint = GpsStop

export type DestMeta = {
  categoryId?: string
  categoryLabel?: string
  address?: string
  neighborhood?: string
  kind?: string
  isGarage?: boolean
  /** A drop-off with its own physical trigger keeps guiding past the curb. */
  manualArrival?: boolean
  isDoorSmash?: boolean
  /** Another player (`MapPerson.by`): the route goes on to wherever they go (friends.ts). */
  friend?: string
}

export interface MapSystem {
  readonly open: boolean
  /** True when the fullscreen map is open in pre-entry starting-location picker mode. */
  readonly picking: boolean
  /** True when the fullscreen map completely covers the viewport (lets main loop skip world raymarch). */
  readonly opaque: boolean
  readonly ready: boolean
  readonly mode: '2d' | '3d'
  readonly destination: { x: number; z: number; name: string } | null
  readonly waypoints: readonly MapWaypoint[]
  readonly multiRoute: MultiStopRoute | null
  readonly route: GpsRoute | null
  readonly progress: RouteProgress | null
  readonly places: readonly MapPlace[]
  readonly stats: { nodes: number; edges: number; buildings: number; places: number; renderMs: number; span: number; zoom: number; lookAhead: number }
  readonly searchState: { open: boolean; query: string; categoryId: string | null; count: number; total: number; clusters: number; pois: number }
  /** True when an active DoorSmash delivery shift is detected (prepends the dynamic DoorSmash chip). */
  readonly shiftActive: boolean
  /** Current mobile bottom destination sheet snap state (`dismissed` | `peek` | `half`). */
  readonly sheetState: SheetSnap
  /** Current parsed map data (null until MAP1 has loaded). */
  readonly data: MapData | null
  /** Live 3D WebGPU minimap canvas (for in-car CarPlay dashboard blitting). */
  readonly canvas: HTMLCanvasElement
  /** The live minimap's last frame as a texture of the page's device, for the car's screen to draw without leaving the GPU (map-gpu.ts `kept`); null until one is drawn after the first ask. */
  readonly kept: { view: GPUTextureView; w: number; h: number } | null
  /** Live 2D minimap overlay canvas (player chevron, North compass, destination pins). */
  readonly overlayCanvas: HTMLCanvasElement
  /** True when the corner `#minimap` widget is docked onto the vehicle's 3D CarPlay screen. */
  readonly carPlayDocked: boolean
  /** Hides the corner `#minimap` DOM container while keeping its live canvases rendering every frame for CarPlay. */
  setCarPlayDocked(docked: boolean): void
  /** Current fullscreen map camera state (for seamless Map-to-Reality dives). */
  camera(): MapCameraSnapshot
  /** Drives `#world-map` directly during an optical 3D Map-to-Reality dive (pass `null` to end). */
  setDive(state: MapDiveState | null): void
  /** Opens the fullscreen map immediately in pre-entry picker mode with a default scenic spot selected. */
  openForEntry(options: EntryPickOptions): void
  /** Closes pre-entry picker mode programmatically without firing onCancel. */
  closeEntry(): void
  toggle(open?: boolean): void
  setMode(mode: '2d' | '3d'): void
  setDestination(x: number, z: number, name?: string, meta?: DestMeta): GpsRoute | null
  clearDestination(): void
  /** Another player chosen on the full map, as a tap on their mark does; null lets go of them. */
  pickFriend(by: string | null): void
  /** Starts the route that follows them (`Route to them`); false if they are not here. */
  routeToFriend(by: string): boolean
  /** Where the last drawn corner map has each mark, CSS px from its own top left, and the full map's marks and names: for checks. */
  readonly marks: { readonly corner: readonly CornerMark[]; readonly full: readonly FullMark[] }
  /** Sets an ordered multi-stop GPS route (Apple Maps / Google Maps style) with numbered pins & reorder UI. */
  setWaypoints(stops: readonly MapWaypoint[], opts?: { onReorder?: (stops: MapWaypoint[]) => void }): MultiStopRoute | null
  /** Reorders an active multi-stop GPS queue and recomputes the route immediately. */
  reorderWaypoints(fromIndex: number, toIndex: number): MultiStopRoute | null
  clearWaypoints(): void
  centerOnPlayer(): void
  /** Run an Apple Maps-style quick POI search (free text or category id). */
  search(query: string, opts?: { categoryId?: string | null }): void
  /** Close & clear any active quick search results. */
  clearSearch(): void
  /** Explicitly toggle DoorSmash shift status (`null` restores automatic runtime detection). */
  setShiftActive(active: boolean | null): void
  /** Programmatically snap the mobile destination sheet (`dismissed` | `peek` | `half`). */
  setSheetState(snap: SheetSnap): void
  setMapData(map: MapData): void
  /** Supply compiled SF businesses & plazas (`bay/places.json`) to power full POI search. */
  setPlacesData(places: PlacesPayload): void
  frame(dt: number): void
}

export interface StreetLabel {
  name: string
  ax: number
  az: number
  bx: number
  bz: number
  mx: number
  mz: number
  tier: number
}


/** A mark as it was last drawn on the corner map: a player by their id, or the player's own car (`by` null). */
export interface CornerMark { by: string | null; x: number; y: number; rim: boolean; out: number; turn: number }
/** A mark on the full map with its name's place there. */
export interface FullMark { by: string | null; name: string; x: number; y: number; box: readonly [number, number, number, number] }

export const TOAST_MS = 2600
