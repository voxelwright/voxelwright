// GTA VI-style 3D Minimap HUD + Full-Screen Interactive 2D/3D Map + GPS Navigation System.
// Renders on the engine's existing GPUDevice via MapGpu (4x MSAA WebGPU) with a razor-sharp 2D Canvas
// overlay for border-gliding compass & destination pips, directional player arrow, street/landmark labels,
// and interactive click-to-route GPS navigation.
import { actions } from './actions.ts'
import { getActiveAppHsm } from './runtime/app-hsm.ts'
import { MapGpu, cameraMatrices, projectMapPoint, unprojectToGround, type MapCamera } from './map-gpu.ts'
import { computeMultiStopRoute, computeRoute, describeSpot, formatDistance, snapTargetRoad, snapToRoad, trackRoute, type GpsRoute, type GpsStop, type MultiStopRoute, type RouteProgress } from './gps.ts'
import { MOMENTUM_DECAY, projectMomentum, rubberBand } from '../kit/src/core/motion.js'
import { generalStreet, gpsHeaderView, hudZoom, HUD_PREFS_EVENT, isWorstData, loadSpeedUnit, nextTurn, WORST_DATA, type SpeedUnit } from './hud-shell.ts'
import {
  SEARCH_CATEGORIES,
  buildSearchIndex,
  clearRecents,
  clusterSearchPins,
  drawPinGlyph,
  getCategory,
  iconSvg,
  loadRecents,
  saveRecent,
  type PinClusterItem,
  type SearchCategory,
  type SearchIndex,
  type SearchPoi,
  type SearchRecent,
  type SearchResultItem,
  type SearchSuggestion,
} from './map-search.ts'
import {
  BAYOS_MAP_TOKENS,
  buildQuickJumpRows,
  chevronsOnSegment,
  clampSheetDragOffset,
  detectShiftActive,
  formatCompactDistance,
  formatRouteStatus,
  isVirtualKeyboardOpen,
  orderQuickJumpPlaces,
  resolveDestinationDetails,
  resolveSheetSnap,
  uiIconSvg,
  type SheetSnap,
} from './world-map-ui.ts'
import type { MapData, MapPlace } from './nav-data.ts'
import type { PlacesPayload } from './neighborhood.ts'
import type { Input } from './input.ts'
import type { Hud } from './hud.ts'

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
  /** Optional DoorSmash delivery shift predicate; when active, prepends the dynamic DoorSmash filter chip (#1340). */
  shiftActive?: () => boolean
}

/** A pin on both maps (`markers`): where (metres), its name, its badge's colour and glyph (an SVG path in a 24-unit box). */
export interface MapMarker { x: number; z: number; name: string; colour: string; glyph: string; kind?: 'store' }

const markerGlyphs = new Map<string, Path2D>()
/**
 * Draws `markers` (a badge each, `r` px, its glyph white), named if `named` where its name has room (no two names over
 * each other: the nearer the middle is named first). With `edge`, the nearest one off the canvas (the way to it from
 * the middle) is kept at its edge, so one of a kind is always in reach and a city of them is not a ring round it.
 */
function drawMarkers(
  ctx: CanvasRenderingContext2D,
  markers: readonly MapMarker[],
  project: (x: number, z: number) => readonly number[] | null,
  w: number,
  h: number,
  r: number,
  edge: boolean,
  named: boolean,
  outHits?: { marker: MapMarker; x: number; y: number }[],
) {
  const seen: { m: MapMarker; x: number; y: number; off: boolean; d: number }[] = []
  let nearestOff: (typeof seen)[number] | null = null
  for (const m of markers) {
    const p = project(m.x, m.z)
    if (!p) continue
    const [x, y] = p, off = x < r || y < r || x > w - r || y > h - r, d = Math.hypot(x - w / 2, y - h / 2)
    if (!off) seen.push({ m, x, y, off, d })
    else if (edge && (!nearestOff || d < nearestOff.d)) nearestOff = { m, x, y, off, d }
  }
  if (nearestOff) seen.push(nearestOff)
  seen.sort((a, b) => a.d - b.d)
  // Where each pin's badge is drawn (on the full map it stands on a stem above its place). A pin whose badge would
  // cover a nearer one's is left out until the map is zoomed in far enough to part them (#733: two shops a door apart).
  const kept: { m: MapMarker; x: number; y: number; off: boolean }[] = []
  for (const { m, off, ...at } of seen) {
    let { x, y } = at
    if (off) { x = Math.max(r + 2, Math.min(w - r - 2, x)); y = Math.max(r + 2, Math.min(h - r - 2, y)) }
    const by = named ? y - (r + 7) : y
    if (named && kept.some((k) => Math.hypot(k.x - x, k.y - by) < r * 2 + 2)) continue
    kept.push({ m, x, y: by, off })
    if (outHits && !off) outHits.push({ marker: m, x, y: by })
  }
  // The pins first, then their names over them all, so no pin's stem or badge is drawn across a name.
  for (const { m, x, y, off } of kept) {
    ctx.save()
    ctx.globalAlpha = off ? 0.82 : 1
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)'
    ctx.shadowBlur = 6
    // On the full map a pin stands over its place on a stem, so the player's arrow there does not hide it.
    const pinColour = named && m.colour.toLowerCase() === '#f97316' ? BAYOS_MAP_TOKENS.amber : m.colour
    if (named) {
      const foot = y + r + 7
      ctx.beginPath()
      ctx.moveTo(x - r * 0.55, foot - r - 4)
      ctx.lineTo(x + r * 0.55, foot - r - 4)
      ctx.lineTo(x, foot)
      ctx.closePath()
      ctx.fillStyle = pinColour
      ctx.fill()
    }
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fillStyle = pinColour
    ctx.fill()
    ctx.shadowBlur = 0
    ctx.lineWidth = 1.8
    ctx.strokeStyle = BAYOS_MAP_TOKENS.ink
    ctx.stroke()
    let glyph = markerGlyphs.get(m.glyph)
    if (!glyph) { glyph = new Path2D(m.glyph); markerGlyphs.set(m.glyph, glyph) }
    const s = (r * 1.25) / 24
    ctx.translate(x - 12 * s, y - 12 * s)
    ctx.scale(s, s)
    ctx.fillStyle = '#ffffff'
    ctx.fill(glyph)
    ctx.restore()
  }
  if (!named) return
  // A name goes to the right of its pin, or to its left where the right has no room on the canvas; never over
  // another name or another pin (its badge and stem), the nearer the middle named first.
  const pins = kept.map(({ x, y }): [number, number, number, number] => [x - r, y - r, x + r, y + r * 2 + 7])
  const labels: [number, number, number, number][] = []
  const hits = (box: readonly number[], own: number) => box[0] < 2 || box[2] > w - 2 || box[1] < 2 || box[3] > h - 2
    || labels.some((b) => b[0] < box[2] && box[0] < b[2] && b[1] < box[3] && box[1] < b[3])
    || pins.some((b, i) => i !== own && b[0] < box[2] && box[0] < b[2] && b[1] < box[3] && box[1] < b[3])
  ctx.save()
  ctx.font = '700 11.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
  ctx.textBaseline = 'middle'
  kept.forEach(({ m, x, y, off }, i) => {
    if (off) return
    const tw = ctx.measureText(m.name).width
    const right: [number, number, number, number] = [x + r + 3, y - 8, x + r + 7 + tw, y + 8]
    const left: [number, number, number, number] = [x - r - 7 - tw, y - 8, x - r - 3, y + 8]
    const box = !hits(right, i) ? right : !hits(left, i) ? left : null
    if (!box) return
    labels.push(box)
    const tx = box === right ? x + r + 5 : x - r - 5
    // (On a dark plate, so the map's own marks, a one-way arrow or a tree, never show between its words.)
    ctx.fillStyle = 'rgba(18, 18, 21, 0.84)'
    ctx.beginPath()
    ctx.roundRect(box[0], box[1] + 1, box[2] - box[0], box[3] - box[1] - 2, 5)
    ctx.fill()
    ctx.textAlign = box === right ? 'left' : 'right'
    ctx.fillStyle = BAYOS_MAP_TOKENS.ink
    ctx.fillText(m.name, tx, y)
  })
  ctx.restore()
}

export type MapWaypoint = GpsStop

type DestMeta = {
  categoryId?: string
  categoryLabel?: string
  address?: string
  neighborhood?: string
  kind?: string
  isGarage?: boolean
  /** A drop-off with its own physical trigger keeps guiding past the curb. */
  manualArrival?: boolean
  isDoorSmash?: boolean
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

const STYLE = /* css */ `
/* ── Surface 3: Slim Bolted Voxelmorphism 2.0 Corner Minimap (#812) ── */
/* The desktop footprint (#1329): a 2:1 map, 216x108 in the HUD's 730 px layout, under a header bar of --mm-head-h
   in the same machined chassis. Times --hud-scale the map is 14.8% of the window's height at 1080p, 1440p and 4K,
   inside the 1/7 to 1/5 a map must be to read from a sofa (#1184, test/hud-scale.mjs), and the whole chassis 17.8%.
   Touch layouts seat the header inside the existing footprint. Whatever stands on the map adds --mm-head-h to --mm-h. */
:root { --mm-w: min(216px, calc(100vw - 250px)); --mm-h: calc(var(--mm-w) / 2); --mm-head-h: 0px; }
@media (pointer: fine) { :root { --mm-head-h: 22px; } }
#minimap {
  position: fixed;
  left: max(18px, env(safe-area-inset-left));
  bottom: max(18px, env(safe-area-inset-bottom));
  width: var(--mm-w);
  height: var(--mm-h);
  box-sizing: border-box;
  padding: 3px;
  border-radius: 7px;
  background: var(--vx-hw-bezel, linear-gradient(180deg, #52636e 0%, #3a4a54 7%, #2e3b44 93%, #1e272e 100%));
  box-shadow:
    0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30)) inset,
    0 -1px 0 var(--vx-hw-rim-lo, rgb(7 11 14 / 0.84)) inset,
    0 8px 22px rgb(0 0 0 / 0.48),
    0 1px 4px rgb(0 0 0 / 0.34);
  backdrop-filter: var(--vx-hw-blur, none);
  -webkit-backdrop-filter: var(--vx-hw-blur, none);
  z-index: 6;
  cursor: pointer;
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
  touch-action: manipulation;
  transition: opacity 0.24s ease-out, transform 0.18s cubic-bezier(0.23, 1, 0.32, 1);
}
#minimap[hidden] { display: none !important; }
html.first #minimap { display: none !important; }
html.map-open #minimap { opacity: 0; pointer-events: none; }
#minimap.carplay-docked { opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; }
html[data-hud="quiet"].away #minimap { opacity: 0 !important; pointer-events: none !important; }
/* Lift the minimap on desktop when the legacy #tools bar is visible, or to seat the always-visible health bar beneath it.
   (The bar is visible when it holds a button and realm-ui has not retired it with [hidden]. Not [style*=…]: inside a
   :has() on html it made every inline style write on the page restyle about sixty elements, #974; nor :empty, which
   would do the same for text. test/hud-mutations.mjs keeps both out.) */
@media (pointer: fine) {
  html:not([data-hud]):not(.riding):has(body:not(.wand) #tools:not([hidden]) > button) #minimap { bottom: calc(max(14px, env(safe-area-inset-bottom)) + 52px); }
}

/* One continuous housing under the map and its street header. On a
   desktop the header extends above the map. On touch it sits inside.
   Only this backing participates in the hardware pass. The cartography,
   directions and hit target keep their own resolution and behaviour. */
#minimap .mm-housing { position: absolute; inset: 0; border-radius: 7px; pointer-events: none; }
@media (pointer: fine) {
  html.mm-headed:not(.first):not(.scoped) #minimap .mm-housing { top: calc(-1 * var(--mm-head-h)); }
}
#minimap:has(> .mm-housing[data-vx-gpu]),
#minimap:has(> .mm-housing[data-vx-gpu]) .mm-head {
  background: transparent !important;
  backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
}
#minimap:has(> .mm-housing[data-vx-gpu]):not(.police-wanted, .police-searching),
#minimap:has(> .mm-housing[data-vx-gpu]) .mm-head { box-shadow: none !important; }
#minimap:has(> .mm-housing[data-vx-gpu])::before { content: none !important; }
html[data-vx-enclosure="glazed-ceramic"] #minimap:has(> .mm-housing[data-vx-gpu]) .mm-head { color: #2a2824; }

/* ── The header bar (#1329): the same smoked, bolted chassis carried up over the map. It says the street in general
   and its neighbourhood, or, driving a route with the next turn under 500 ft, the turn, its distance and a mint-teal
   arrow. On touch the header shares the existing map footprint. ── */
#minimap .mm-head {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 100%;
  height: var(--mm-head-h);
  box-sizing: border-box;
  display: none;
  align-items: center;
  gap: 6px;
  padding: 3px 8px 0;
  border-radius: 7px 7px 0 0;
  background: var(--vx-hw-bezel, linear-gradient(180deg, #52636e 0%, #3a4a54 7%, #2e3b44 93%, #1e272e 100%));
  box-shadow: 0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30)) inset, 0 -8px 18px rgb(0 0 0 / 0.32);
  color: var(--vx-hw-ink, #ede7dc);
  font: 700 10.5px/1 var(--vx-font-ui, system-ui, sans-serif);
  letter-spacing: 0.07em;
  text-transform: uppercase;
  white-space: nowrap;
  pointer-events: none;
  z-index: 5;
}
#minimap .mm-head::before, #minimap .mm-head::after {
  content: "";
  position: absolute;
  top: 3px;
  width: 3.5px;
  height: 3.5px;
  border-radius: 50%;
  background: var(--vx-hw-screw, linear-gradient(135deg, #748894, #28333a));
}
#minimap .mm-head::before { left: 2px; }
#minimap .mm-head::after { right: 2px; }
#minimap .mm-words { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; text-shadow: 0 1px 1px rgb(0 0 0 / 0.6); }
#minimap .mm-dist { flex: none; font: 700 10.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--vx-nav-teal, #3ee6c4); }
#minimap .mm-turn { flex: none; display: none; width: 16px; height: 14px; place-items: center; border-radius: 3px; background: var(--vx-nav-teal, #3ee6c4); color: #06211b; box-shadow: 0 0 6px rgb(62 230 196 / 0.45); }
#minimap .mm-turn svg { width: 11px; height: 11px; display: block; }
#minimap .mm-head.left .mm-turn svg { transform: scaleX(-1); }
#minimap .mm-head:not(.uturn) .mm-turn .tu, #minimap .mm-head.uturn .mm-turn .tr { display: none; }
#minimap .mm-head.turn .mm-turn { display: grid; }
#minimap .mm-head:not(.turn) .mm-dist { display: none; }
@media (pointer: fine) {
  html.mm-headed:not(.first) #minimap { border-top-left-radius: 0; border-top-right-radius: 0; }
  html.mm-headed:not(.first) #minimap .mm-head { display: flex; }
  /* One housing, header and map (#1376): the street's line is seated inside the top of the frame, and the frame round
     the map is one even thickness on its sides and foot. The seam between them goes (the map's top highlight and the
     header's own shadow), and one shadow and one top highlight wrap the whole chassis. The M keycap goes on the desk
     too: the map's key is said in its name and its tooltip. */
  html.mm-headed:not(.first) #minimap { box-shadow: 0 -1px 0 var(--vx-hw-rim-lo, rgb(7 11 14 / 0.84)) inset; }
  html.mm-headed:not(.first):not(.scoped) #minimap::before { content: ""; position: absolute; inset: calc(-1 * var(--mm-head-h)) 0 0; border-radius: 7px; box-shadow: 0 8px 22px rgb(0 0 0 / 0.48), 0 1px 4px rgb(0 0 0 / 0.34); pointer-events: none; z-index: -1; }
  html.mm-headed:not(.first) #minimap .mm-head { padding: 2px 9px 0; box-shadow: 0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30)) inset; font: 600 11px/1 var(--vx-font-ui, system-ui, sans-serif); letter-spacing: 0.02em; text-transform: none; }
  html.mm-headed:not(.first) #minimap .mm-head.turn { font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; }
  html.mm-headed #minimap .mm-key { display: none; }
  /* (Glazed ceramic's housing is ivory: its header reads in dark ink, with no shadow under the letters. Opaque, for
     reduced transparency, the housing is the enclosure's dark solid, and the ink is light again.) */
  html[data-hud][data-vx-enclosure="glazed-ceramic"]:not([data-vx-solid="1"]) #minimap .mm-head { color: #2a2824; }
  html[data-hud][data-vx-enclosure="glazed-ceramic"]:not([data-vx-solid="1"]) #minimap .mm-words { text-shadow: none; }
  @media (prefers-reduced-transparency: reduce) {
    html[data-hud][data-vx-enclosure="glazed-ceramic"] #minimap .mm-head { color: var(--vx-hw-ink, #ede7dc); }
    html[data-hud][data-vx-enclosure="glazed-ceramic"] #minimap .mm-words { text-shadow: 0 1px 1px rgb(0 0 0 / 0.6); }
  }
  /* (The header says the street now: the street's line over the map stays out of the way on the desk, wherever the
     header itself shows. With no map up, as when it did not load, the line stays. The sources' credit line under it,
     when the page puts it there, stays.) */
  html.mm-headed:not(.first):not(.map-open):not(.carplay-docked):not([data-hud="quiet"].away):has(#minimap:not([hidden])) #where > :first-child { opacity: 0 !important; }
}
@media (pointer: fine) and (hover: hover) {
  html.mm-headed:not(.first) #minimap:hover { transform: none; }
}

#minimap .mm-screw {
  position: absolute;
  width: 3.5px;
  height: 3.5px;
  border-radius: 50%;
  background: var(--vx-hw-screw, linear-gradient(135deg, #748894, #28333a));
  box-shadow: 0 0.5px 1px rgb(0 0 0 / 0.72) inset, 0 0.5px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30));
  pointer-events: none;
  z-index: 3;
}
#minimap .mm-screw::after {
  content: "";
  position: absolute;
  left: 0.7px;
  right: 0.7px;
  top: 1.4px;
  height: 0.7px;
  background: rgb(0 0 0 / 0.62);
  transform: rotate(-32deg);
}
#minimap .mm-screw.tl { top: 2px; left: 2px; }
#minimap .mm-screw.tr { top: 2px; right: 2px; }
#minimap .mm-screw.bl { bottom: 2px; left: 2px; }
#minimap .mm-screw.br { bottom: 2px; right: 2px; }

#minimap .mm-clip {
  position: absolute;
  inset: 3px;
  border-radius: 4px;
  background: var(--vx-hw-well, #101519);
  box-shadow: 0 1.5px 5px rgb(0 0 0 / 0.78) inset;
}
#minimap .mm-gpu { border-radius: inherit; }
#minimap .mm-rim {
  position: absolute;
  inset: 0;
  border-radius: 4px;
  border: 1px solid rgb(0 0 0 / 0.45);
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.08) inset, 0 -1px 0 rgb(0 0 0 / 0.45) inset;
  pointer-events: none;
  transition: border-color 0.16s ease-out;
}
#minimap canvas, #world-map canvas {
  position: absolute !important;
  inset: 0 !important;
  width: 100% !important;
  height: 100% !important;
  display: block;
}
/* Overlay extends 6 px past the slim bezel so border-gliding N and destination pips sit cleanly on the edge. */
#minimap .mm-ov {
  inset: -6px !important;
  width: calc(100% + 12px) !important;
  height: calc(100% + 12px) !important;
  pointer-events: none;
  z-index: 4;
}
#minimap .mm-key {
  position: absolute;
  right: 6px;
  bottom: 6px;
  padding: 1.5px 5px;
  border-radius: 3.5px;
  background: rgb(16 21 25 / 0.84);
  border: 1px solid var(--vx-hw-rule, rgb(180 206 222 / 0.18));
  color: #ede7dc;
  font: 600 9.5px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
  letter-spacing: 0.04em;
  pointer-events: none;
  opacity: 0.74;
  z-index: 5;
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.55);
  transition: opacity 0.16s ease-out;
}
#minimap:focus-visible {
  outline: 2px solid #5eead4;
  outline-offset: 2px;
}
@media (hover: hover) and (pointer: fine) {
  #minimap:hover { transform: translateY(-1px); }
  #minimap:hover .mm-rim { border-color: rgb(237 231 220 / 0.34); }
  #minimap:hover .mm-key { opacity: 1; }
}

/* ── The district toast (#1376): entering a neighbourhood, its name in a slim bezel top centre for a few seconds, then it
   fades and the sky is clear again. The same machined housing as the corner strips, and their height; it wears the
   chosen enclosure with them (play-hud.ts). Desk only; it stands aside for the intro, the arrival and its title, the
   open map, the scope, an interior, the phone, the time-stop key, which shares its place, and any notice: the top centre
   is the notice's. ── */
#hood-toast {
  position: fixed;
  left: 50%;
  top: var(--vx-hud-edge-top, 9px);
  translate: -50% 0;
  z-index: 6;
  box-sizing: border-box;
  block-size: var(--hud-strip-h, 28px);
  display: none;
  align-items: center;
  padding: 0 18px;
  color: var(--vx-hw-ink, #e2ebf0);
  background: var(--vx-hw-glass, rgb(26 31 38 / 0.72));
  backdrop-filter: var(--vx-hw-glass-blur, blur(14px));
  -webkit-backdrop-filter: var(--vx-hw-glass-blur, blur(14px));
  clip-path: polygon(4px 0, calc(100% - 4px) 0, 100% 4px, 100% calc(100% - 4px), calc(100% - 4px) 100%, 4px 100%, 0 calc(100% - 4px), 0 4px);
  box-shadow: 0 0 0 1px var(--vx-hw-rule, rgb(180 206 222 / 0.14)) inset, 0 1px 0 var(--vx-hw-rim-hi, rgb(196 222 236 / 0.30)) inset, 0 -1px 0 var(--vx-hw-rim-lo, rgb(7 11 14 / 0.84)) inset;
  font: 700 12.5px/1 var(--vx-font-ui, system-ui, sans-serif);
  letter-spacing: 0.16em;
  text-transform: uppercase;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.6s ease-out;
}
#hood-toast::before, #hood-toast::after { content: ""; position: absolute; top: 50%; width: 3.5px; height: 3.5px; margin-top: -1.75px; border-radius: 50%; background: var(--vx-hw-screw, linear-gradient(135deg, #748894, #28333a)); box-shadow: 0 0.5px 1px rgb(0 0 0 / 0.7) inset; }
#hood-toast::before { left: 6px; }
#hood-toast::after { right: 6px; }
#hood-toast.on { opacity: 1; transition-duration: 0.2s; }
@media (pointer: fine) { #hood-toast { display: flex; zoom: var(--hud-scale, 1); } }
html:is(.first, .arriving, .map-open, .scoped, .in-interior, .phone-open, .drawer) #hood-toast,
html:has(#realm .time-stop-pill:not([hidden]), #ask.open, #notices p, #entry-title.on, [data-panel="bay-run"]:not([hidden]), [data-panel="north-beach"]:not([hidden]), #garage-goal:not([hidden])) #hood-toast { visibility: hidden; }
@media (prefers-reduced-motion: reduce) { #hood-toast { transition: none; } }
html[data-vx-motion="reduce"] #hood-toast { transition: none; }
@media (prefers-reduced-transparency: reduce) { #hood-toast { backdrop-filter: none; -webkit-backdrop-filter: none; background: rgb(22 27 33); } }
html[data-vx-solid="1"] #hood-toast { backdrop-filter: none; -webkit-backdrop-filter: none; background: var(--dh-enc-solid, rgb(22 27 33)); }

/* Touch layouts: keep bottom-left free for the hollow thumb gimbal and place slim minimap at top-left. */
@media (pointer: coarse) {
  #minimap .mm-key { display: none; }
  html.mm-headed:not(.first):not(.map-open):not(.carplay-docked) #minimap {
    --mm-head-h: 15px;
  }
  html.mm-headed:not(.first):not(.map-open):not(.carplay-docked) #minimap .mm-head {
    display: flex; top: 0; bottom: auto; padding: 0 7px; gap: 3px;
    font-size: 9px; letter-spacing: 0; text-transform: none; border-radius: 6px 6px 0 0;
  }
  html.mm-headed:not(.first):not(.map-open):not(.carplay-docked) #minimap .mm-clip { top: var(--mm-head-h); }
  #minimap .mm-turn { width: 11px; height: 11px; }
  html:where(.mm-headed:not(.first):not(.map-open):not(.carplay-docked):not([data-hud="quiet"].away):has(#minimap:not([hidden]))) #where > :first-child {
    visibility: hidden;
  }
  html.drawer,
  html:has(#realm.choosing, #realm .egg-line:not([hidden]), #ask.open, #choice:not([hidden]), #ai-line:not([hidden])) {
    & #where > :first-child { visibility: inherit; }
    & #minimap {
      opacity: 0 !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }
  }
}
@media (pointer: coarse) and (orientation: portrait) {
  #minimap {
    top: calc(env(safe-area-inset-top, 0px) + 14px);
    bottom: auto;
    left: max(14px, calc(env(safe-area-inset-left) + 14px));
    width: 104px;
    height: 64px;
    padding: 2.5px;
    border-radius: 6px;
  }
  #minimap .mm-clip { inset: 2.5px; border-radius: 3.5px; }
  #minimap .mm-rim { border-radius: 3.5px; }
  #minimap .mm-screw { width: 3px; height: 3px; }
  #minimap .mm-screw.tl { top: 1.5px; left: 1.5px; }
  #minimap .mm-screw.tr { top: 1.5px; right: 1.5px; }
  #minimap .mm-screw.bl { bottom: 1.5px; left: 1.5px; }
  #minimap .mm-screw.br { bottom: 1.5px; right: 1.5px; }
  #minimap .mm-ov {
    inset: -5px !important;
    width: calc(100% + 10px) !important;
    height: calc(100% + 10px) !important;
  }
}
@media (pointer: coarse) and (orientation: landscape) {
  #minimap {
    top: calc(env(safe-area-inset-top, 0px) + 14px);
    bottom: auto;
    left: max(14px, calc(env(safe-area-inset-left) + 14px));
    width: 110px;
    height: 66px;
    padding: 2.5px;
    border-radius: 6px;
  }
  #minimap .mm-clip { inset: 2.5px; border-radius: 3.5px; }
  #minimap .mm-rim { border-radius: 3.5px; }
  #minimap .mm-screw { width: 3px; height: 3px; }
  #minimap .mm-screw.tl { top: 1.5px; left: 1.5px; }
  #minimap .mm-screw.tr { top: 1.5px; right: 1.5px; }
  #minimap .mm-screw.bl { bottom: 1.5px; left: 1.5px; }
  #minimap .mm-screw.br { bottom: 1.5px; right: 1.5px; }
  #minimap .mm-ov {
    inset: -5px !important;
    width: calc(100% + 10px) !important;
    height: calc(100% + 10px) !important;
  }
}

/* Global modal HUD suppression (#1338, #1340): cleanly hides #minimap and live HUD chrome while full-screen World Map is open. */
html[data-vx-modal-open="1"] :is(#minimap, #hud, #aim, #tools, #boom, #where, #lobby-tag, [data-panel="drive-hud"], [data-panel="stunts"], [data-panel="living"], [data-panel="summon"], [data-panel="phone-trigger"], [data-panel="radio-trigger"], [data-panel="radio-toast"], [data-panel="radio-yt"], [data-panel="phone-toast"], [data-panel="ammo-vitals"], [data-panel="wand-take"], [data-panel="awp-scope"], [data-panel="hitmarker"], #card, #ask, #notices, #said, #cues) {
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
}

/* ── Full-Screen BayOS Navigation World Map (#1340) — Software Exception ── */
#world-map {
  --wm-bg: #121215;
  --wm-surface: rgba(18, 18, 21, 0.88);
  --wm-surface-hi: rgba(22, 22, 26, 0.94);
  --wm-well: rgba(28, 28, 33, 0.90);
  --wm-border: rgba(244, 241, 234, 0.12);
  --wm-border-hi: rgba(244, 241, 234, 0.24);
  --wm-ink: #F4F1EA;
  --wm-ink-dim: #A3A09A;
  --wm-ink-faint: rgba(163, 160, 154, 0.72);
  --wm-accent: #FF5533;
  --wm-accent-hi: #FF6B4A;
  --wm-accent-lo: #E04322;
  --wm-accent-soft: rgba(255, 85, 51, 0.16);
  --wm-accent-border: rgba(255, 85, 51, 0.45);
  --wm-green: #2EE578;
  --wm-amber: #FF9F2E;
  --wm-blur: blur(16px);
  --wm-ease: cubic-bezier(0.23, 1, 0.32, 1);
  --wm-sheet-ease: var(--vx-sheet-ease, cubic-bezier(0.32, 0.72, 0, 1));
  position: fixed;
  inset: 0;
  z-index: 40;
  background: var(--wm-bg);
  opacity: 0;
  transform: scale(0.988);
  pointer-events: none;
  transition: opacity 0.18s ease-out, transform 0.2s var(--wm-ease);
  user-select: none;
  -webkit-user-select: none;
  font: 500 13px/1.35 -apple-system, BlinkMacSystemFont, "SF Pro Text", "IBM Plex Sans", system-ui, sans-serif;
  color: var(--wm-ink);
  outline: none;
}
#world-map * { box-sizing: border-box; }
@keyframes wm-open {
  from { opacity: 0.04; transform: scale(0.99); }
  to { opacity: 1; transform: scale(1); }
}
#world-map[hidden] { display: none !important; }
#world-map.open {
  opacity: 1;
  transform: scale(1);
  pointer-events: auto;
  transition: none;
  animation: wm-open 0.16s var(--wm-ease) both;
}
#world-map.dive {
  background: transparent;
  transform: none;
  transition: none;
  pointer-events: none;
}
#world-map.dive .wm-head,
#world-map.dive .wm-close-wrap,
#world-map.dive .wm-tools,
#world-map.dive .wm-route-card,
#world-map.dive .wm-qj-pill,
#world-map.dive .wm-dock,
#world-map.dive .wm-search-here {
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.14s ease-out;
}
#world-map .wm-stage {
  position: absolute;
  inset: 0;
  cursor: crosshair;
  touch-action: none;
}
#world-map .wm-stage.dragging { cursor: grabbing; }
#world-map .wm-ov { pointer-events: none; }

/* Expanded invisible >=44x44px hitboxes on touch controls without visually bloating chrome. */
@media (pointer: coarse) {
  #world-map .vx-hit-44 { position: relative; }
  #world-map .vx-hit-44::before {
    content: "";
    position: absolute;
    inset: min(0px, calc((100% - 44px) / 2));
    min-width: 44px;
    min-height: 44px;
  }
}

/* ── Top-Left BayOS Navigation Stack (Search + Filter Chips + Contextual Location Card) ── */
#world-map .wm-head {
  position: absolute;
  top: max(16px, calc(env(safe-area-inset-top) + 10px));
  left: max(16px, calc(env(safe-area-inset-left) + 10px));
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(378px, calc(100vw - 160px));
  max-height: calc(100dvh - max(32px, calc(env(safe-area-inset-top) + env(safe-area-inset-bottom) + 28px)));
  pointer-events: none;
  z-index: 6;
}
#world-map .wm-search {
  display: flex;
  flex-direction: column;
  gap: 9px;
  pointer-events: none;
  min-width: 0;
  min-height: 0;
}
#world-map .wm-search-grab {
  display: none;
  width: 100%;
  height: 18px;
  border: 0;
  padding: 0;
  margin: -2px 0 -2px;
  background: transparent;
  cursor: grab;
  touch-action: none;
  place-items: center;
  pointer-events: auto;
}
#world-map .wm-search-grab:active { cursor: grabbing; }
#world-map .wm-search-grab::after {
  content: "";
  display: block;
  width: 36px;
  height: 4px;
  border-radius: 999px;
  background: rgba(244, 241, 234, 0.30);
}
#world-map .wm-search-row {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 44px;
  padding: 0 10px 0 13px;
  border-radius: 14px;
  background: var(--wm-surface);
  border: 1px solid var(--wm-border);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42), 0 1px 0 rgba(255, 255, 255, 0.05) inset;
  pointer-events: auto;
  transition: background-color 0.14s ease-out, border-color 0.14s ease-out, box-shadow 0.14s ease-out;
}
#world-map .wm-search-row:focus-within {
  background: var(--wm-surface-hi);
  border-color: var(--wm-accent-border);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 0 0 2px rgba(255, 85, 51, 0.18);
}
#world-map .wm-search-box {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 9px;
  height: 100%;
  background: transparent;
  border: 0;
  padding: 0;
}
#world-map .wm-search-mag {
  flex: none;
  color: var(--wm-ink-dim);
  display: grid;
  place-items: center;
}
/* Strictly 16px unconditionally to eliminate iOS Safari auto-zoom on focus. */
#world-map .wm-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--wm-ink);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "IBM Plex Sans", system-ui, sans-serif;
  font-size: 16px;
  font-weight: 400;
  line-height: 1.25;
  padding: 0;
  caret-color: var(--wm-accent);
  user-select: text;
  -webkit-user-select: text;
}
#world-map .wm-search-input::placeholder { color: var(--wm-ink-dim); opacity: 0.84; }
#world-map .wm-search-input::-webkit-search-cancel-button { display: none; }
#world-map .wm-search-kbd {
  flex: none;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  border-radius: 6px;
  background: rgba(244, 241, 234, 0.08);
  border: 1px solid var(--wm-border);
  color: var(--wm-ink-dim);
  font: 600 11px/20px ui-monospace, SFMono-Regular, Menlo, monospace;
  text-align: center;
  pointer-events: none;
}
#world-map .wm-search-row:focus-within .wm-search-kbd,
#world-map .wm-search.has-text .wm-search-kbd { display: none; }
#world-map .wm-search-clear {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 1px solid var(--wm-border);
  background: rgba(244, 241, 234, 0.12);
  color: var(--wm-ink);
  font: 600 15px/1 system-ui, sans-serif;
  cursor: pointer;
  display: grid;
  place-items: center;
  padding: 0;
  transition: background-color 0.14s ease-out, border-color 0.14s ease-out, transform 0.12s var(--wm-ease);
}
#world-map .wm-search-clear:active { transform: scale(0.94); }
#world-map .wm-search-clear[hidden] { display: none; }
/* Integrated right-aligned Close button inside unified top search bar (shown on mobile, hidden on desktop). */
#world-map .wm-bar-sep,
#world-map .wm-bar-close { display: none; }

/* Horizontal frosted-obsidian category filter chips — touch-action: pan-x prevents map pan/scroll bleed */
#world-map .wm-cat-strip {
  flex: none;
  display: flex;
  gap: 7px;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  touch-action: pan-x;
  scrollbar-width: none;
  padding: 1px 18px 2px 1px;
  margin: 0 -1px;
  -webkit-overflow-scrolling: touch;
  pointer-events: auto;
  mask-image: linear-gradient(to right, #000 0%, #000 calc(100% - 18px), transparent 100%);
  -webkit-mask-image: linear-gradient(to right, #000 0%, #000 calc(100% - 18px), transparent 100%);
}
#world-map .wm-cat-strip::-webkit-scrollbar { display: none; }
#world-map .wm-cat-strip[hidden] { display: none; }
#world-map .wm-cat-pill {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 31px;
  padding: 0 12px 0 9px;
  border-radius: 999px;
  border: 1px solid var(--wm-border);
  background: var(--wm-surface);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.30);
  color: var(--wm-ink);
  font: 500 12px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  white-space: nowrap;
  cursor: pointer;
  touch-action: pan-x;
  transition: background-color 0.14s ease-out, border-color 0.14s ease-out, color 0.14s ease-out, transform 0.12s var(--wm-ease);
}
#world-map .wm-cat-pill:active { transform: scale(0.97); }
#world-map .wm-cat-pill.on {
  background: var(--wm-accent);
  border-color: transparent;
  color: #ffffff;
  font-weight: 600;
  box-shadow: 0 4px 16px rgba(255, 85, 51, 0.36);
}
#world-map .wm-cat-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--dot-col, var(--wm-ink-dim));
  box-shadow: 0 0 6px var(--dot-col, transparent);
}
#world-map .wm-cat-pill.on .wm-cat-dot {
  background: #ffffff;
  box-shadow: none;
}
#world-map .wm-cat-ico {
  width: 15px;
  height: 15px;
  display: none;
  place-items: center;
  color: var(--wm-ink);
  flex: none;
}
#world-map .wm-cat-pill.on .wm-cat-ico { color: #ffffff; }
#world-map .wm-cat-pill.wm-cat-doorsmash {
  border-color: rgba(255, 85, 51, 0.38);
}

/* Expanded search panel dropdown */
#world-map .wm-search-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  min-height: 0;
  max-height: min(390px, calc(100dvh - 250px));
  padding: 10px;
  border-radius: 16px;
  background: var(--wm-surface-hi);
  border: 1px solid var(--wm-border);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.54), 0 1px 0 rgba(255, 255, 255, 0.06) inset;
  pointer-events: auto;
}
#world-map .wm-search-body[hidden] { display: none; }
#world-map .wm-filter-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  touch-action: pan-x;
  scrollbar-width: none;
}
#world-map .wm-filter-bar::-webkit-scrollbar { display: none; }
#world-map .wm-filter-bar[hidden] { display: none; }
#world-map .wm-filter-pill {
  flex: none;
  height: 27px;
  padding: 0 11px;
  border-radius: 999px;
  border: 1px solid var(--wm-border);
  background: var(--wm-well);
  color: var(--wm-ink-dim);
  font: 600 11.5px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  cursor: pointer;
  white-space: nowrap;
  touch-action: pan-x;
  transition: background-color 0.14s ease-out, color 0.14s ease-out, border-color 0.14s ease-out;
}
#world-map .wm-filter-pill.on {
  background: var(--wm-ink);
  color: #121215;
  border-color: transparent;
}
#world-map .wm-filter-count {
  margin-left: auto;
  font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--wm-ink-dim);
  white-space: nowrap;
  padding-right: 2px;
  font-variant-numeric: tabular-nums;
}

#world-map .wm-search-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 2px 8px 0;
  scrollbar-width: thin;
  scrollbar-color: rgba(244, 241, 234, 0.20) transparent;
}
#world-map .wm-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px 0;
}
#world-map .wm-sec-title {
  font: 600 11px/1.2 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--wm-ink-dim);
}
#world-map .wm-sec-action {
  border: 0;
  background: transparent;
  color: var(--wm-accent);
  font: 600 11.5px/1 -apple-system, system-ui, sans-serif;
  cursor: pointer;
  padding: 3px 6px;
  border-radius: 6px;
  transition: background-color 0.14s ease-out;
}
#world-map .wm-list-group {
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  background: rgba(28, 28, 33, 0.72);
  border: 1px solid var(--wm-border);
  overflow: hidden;
}
#world-map .wm-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border: 0;
  border-bottom: 1px solid rgba(244, 241, 234, 0.07);
  background: transparent;
  color: var(--wm-ink);
  text-align: left;
  cursor: pointer;
  width: 100%;
  min-width: 0;
  font: inherit;
  transition: background-color 0.12s ease-out;
}
#world-map .wm-row:last-child { border-bottom: 0; }
#world-map .wm-row.hi { background: rgba(244, 241, 234, 0.08); }
#world-map .wm-row.sel { background: var(--wm-accent-soft); }
#world-map .wm-row-ico {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  flex: none;
  background: rgba(18, 18, 21, 0.92);
  border: 1px solid var(--wm-border-hi);
  color: var(--wm-ink);
}
#world-map .wm-row.sel .wm-row-ico {
  background: var(--wm-accent);
  border-color: transparent;
  color: #ffffff;
}
#world-map .wm-row-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
#world-map .wm-row-name {
  font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  color: var(--wm-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-row-sub {
  font-size: 11.5px;
  line-height: 1.25;
  color: var(--wm-ink-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-row-addr {
  font-size: 11px;
  line-height: 1.25;
  color: var(--wm-ink-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-row-dist {
  flex: none;
  font: 600 11.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--wm-ink-dim);
  font-variant-numeric: tabular-nums;
}
#world-map .wm-empty {
  padding: 16px 12px;
  text-align: center;
  color: var(--wm-ink-dim);
  font-size: 12.5px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
#world-map .wm-empty-btn {
  border: 1px solid var(--wm-border-hi);
  background: var(--wm-well);
  color: var(--wm-ink);
  font: 600 12px/1 -apple-system, system-ui, sans-serif;
  padding: 7px 12px;
  border-radius: 999px;
  cursor: pointer;
  transition: background-color 0.14s ease-out;
}

/* Subtle hover status chip below search when collapsed — strict ellipsis truncation */
#world-map .wm-hover-pill {
  align-self: flex-start;
  max-width: 100%;
  min-width: 0;
  padding: 5px 11px;
  border-radius: 999px;
  background: var(--wm-surface);
  border: 1px solid var(--wm-border);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  color: var(--wm-ink-dim);
  font-size: 11.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
}
#world-map .wm-hover-pill[hidden] { display: none; }

/* Floating "Search here" pill when panned away during active search */
#world-map .wm-search-here {
  position: absolute;
  left: 50%;
  top: max(16px, calc(env(safe-area-inset-top) + 10px));
  transform: translateX(-50%);
  z-index: 7;
  height: 34px;
  padding: 0 16px;
  border-radius: 999px;
  border: 1px solid var(--wm-accent-border);
  background: var(--wm-surface-hi);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  color: var(--wm-ink);
  font: 600 12.5px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
  cursor: pointer;
  pointer-events: auto;
  transition: background-color 0.14s ease-out, transform 0.14s var(--wm-ease);
}
#world-map .wm-search-here:active { transform: translateX(-50%) scale(0.97); }
#world-map .wm-search-here[hidden] { display: none; }

/* Top-Right Compact Close Pill (Desktop: × Close [M]) */
#world-map .wm-close-wrap {
  position: absolute;
  top: max(16px, calc(env(safe-area-inset-top) + 10px));
  right: max(16px, calc(env(safe-area-inset-right) + 10px));
  z-index: 7;
  pointer-events: auto;
}
#world-map .wm-close {
  border: 1px solid var(--wm-border);
  border-radius: 12px;
  height: 40px;
  padding: 0 12px;
  background: var(--wm-surface);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  color: var(--wm-ink);
  font: 600 13px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.40), 0 1px 0 rgba(255, 255, 255, 0.05) inset;
  touch-action: manipulation;
  transition: background-color 0.14s ease-out, border-color 0.14s ease-out;
}
#world-map .wm-close-x {
  display: inline-grid;
  place-items: center;
  color: var(--wm-ink-dim);
}
#world-map .wm-close kbd {
  min-width: 22px;
  height: 22px;
  padding: 0 5px;
  border-radius: 6px;
  background: rgba(244, 241, 234, 0.09);
  border: 1px solid var(--wm-border);
  font: 600 11px/20px ui-monospace, SFMono-Regular, monospace;
  color: var(--wm-ink-dim);
  text-align: center;
}

/* Bottom-Right Vertical Frosted-Obsidian Control Capsule (3D / 2D · Recenter · + / −) */
#world-map .wm-tools {
  position: absolute;
  right: max(16px, calc(env(safe-area-inset-right) + 10px));
  bottom: max(16px, calc(env(safe-area-inset-bottom) + 10px));
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 5px;
  gap: 3px;
  border-radius: 14px;
  background: var(--wm-surface);
  border: 1px solid var(--wm-border);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.44), 0 1px 0 rgba(255, 255, 255, 0.05) inset;
  pointer-events: auto;
  z-index: 6;
}
#world-map .wm-rail-sep {
  width: 22px;
  height: 1px;
  background: var(--wm-border);
  margin: 2px 0;
  pointer-events: none;
}
#world-map .wm-btn {
  border: 0;
  border-radius: 9px;
  width: 34px;
  height: 32px;
  padding: 0;
  background: transparent;
  color: var(--wm-ink-dim);
  font: 600 12px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  touch-action: manipulation;
  transition: background-color 0.14s ease-out, color 0.14s ease-out, box-shadow 0.14s ease-out;
}
#world-map .wm-btn.wm-zoom-in,
#world-map .wm-btn.wm-zoom-out {
  font-size: 18px;
  font-weight: 400;
}
#world-map .wm-btn.wm-center { color: var(--wm-ink); }
#world-map .wm-btn.on {
  background: var(--wm-accent);
  color: #ffffff;
  font-weight: 700;
  box-shadow: 0 2px 10px rgba(255, 85, 51, 0.42);
}

/* Contextual Selected Location Card (Desktop: Top-Left under filter chips, stationary; Mobile: Swipeable Bottom Sheet) */
#world-map .wm-route-card {
  position: relative;
  width: min(296px, 100%);
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 16px;
  background: var(--wm-surface);
  border: 1px solid var(--wm-border);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.50), 0 1px 0 rgba(255, 255, 255, 0.06) inset;
  pointer-events: auto;
  z-index: 7;
  transition: opacity 180ms ease-out;
}
#world-map .wm-route-card[hidden] { display: none; }
#world-map.search-open .wm-route-card:not(.entry-keep) { display: none; }
@media (min-width: 681px) and (min-height: 461px) {
  /* A result picked from a kept list: its card and Fast Travel stand under the list, which gives them the room. */
  #world-map.search-open.search-results:not(.entry-pick) .wm-route-card:not([hidden]) { display: flex; flex: none; }
  #world-map.search-open.search-results:not(.entry-pick):has(.wm-route-card:not([hidden])) .wm-search-body { max-height: max(120px, calc(100dvh - 440px)); }
}
#world-map .wm-sheet-grab {
  display: none;
  width: 100%;
  height: 18px;
  border: 0;
  padding: 0;
  margin: -6px 0 -2px;
  background: transparent;
  cursor: grab;
  touch-action: none;
  place-items: center;
}
#world-map .wm-sheet-grab:active { cursor: grabbing; }
#world-map .wm-sheet-grab::after {
  content: "";
  display: block;
  width: 38px;
  height: 4px;
  border-radius: 999px;
  background: rgba(244, 241, 234, 0.28);
}
#world-map .wm-route-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}
#world-map .wm-route-badge {
  display: none;
  width: 42px;
  height: 42px;
  border-radius: 50%;
  flex: none;
  place-items: center;
  background: var(--badge-col, var(--wm-accent));
  color: #ffffff;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.34);
}
#world-map .wm-route-info {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
#world-map .wm-route-name {
  font-weight: 600;
  font-size: 15px;
  line-height: 1.25;
  letter-spacing: -0.01em;
  color: var(--wm-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-route-sub {
  display: none;
  font-size: 12.5px;
  line-height: 1.3;
  color: var(--wm-ink-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-route-status {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
#world-map .wm-route-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--wm-green);
  box-shadow: 0 0 8px rgba(46, 229, 120, 0.72);
}
#world-map .wm-route-meta {
  font-size: 12px;
  line-height: 1.3;
  color: var(--wm-ink-dim);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-service-tags {
  display: none;
  flex-wrap: wrap;
  gap: 7px;
}
#world-map .wm-service-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 11px;
  border-radius: 999px;
  background: rgba(244, 241, 234, 0.08);
  border: 1px solid var(--wm-border);
  color: var(--wm-ink);
  font: 500 12px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  white-space: nowrap;
}
#world-map .wm-route-acts {
  display: grid;
  grid-template-columns: 1fr;
  gap: 7px;
  margin-top: 2px;
}
#world-map .wm-visit {
  height: 40px;
  padding: 0 14px;
  border-radius: 10px;
  border: 0;
  background: linear-gradient(180deg, var(--wm-accent-hi) 0%, var(--wm-accent) 100%);
  color: #ffffff;
  font: 700 13px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  letter-spacing: 0.04em;
  cursor: pointer;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  box-shadow: 0 1px 0 rgba(255, 255, 255, 0.22) inset, 0 4px 16px rgba(255, 85, 51, 0.36);
  transition: filter 0.14s ease-out, transform 0.12s var(--wm-ease);
}
#world-map .wm-visit:active { transform: scale(0.98); }
#world-map .wm-visit[hidden] { display: none; }
#world-map .wm-visit-ico {
  display: inline-grid;
  place-items: center;
  flex: none;
}
#world-map .wm-route-acts:has(.wm-visit[hidden]) { display: none; }
#world-map .wm-clear {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: 1px solid var(--wm-border);
  background: rgba(244, 241, 234, 0.09);
  color: var(--wm-ink-dim);
  font: 600 15px/1 system-ui, sans-serif;
  cursor: pointer;
  display: grid;
  place-items: center;
  padding: 0;
  transition: background-color 0.14s ease-out, color 0.14s ease-out, border-color 0.14s ease-out;
}
#world-map .wm-sheet-extra { display: none; }
#world-map .wm-qj-head {
  font: 600 11px/1.2 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--wm-ink-dim);
  padding: 4px 2px 6px;
}
#world-map .wm-qj-list {
  display: flex;
  flex-direction: column;
}
#world-map .wm-qj-row {
  display: flex;
  align-items: center;
  gap: 11px;
  width: 100%;
  padding: 11px 4px;
  border: 0;
  border-top: 1px solid rgba(244, 241, 234, 0.08);
  background: transparent;
  color: var(--wm-ink);
  font: 500 14px/1.25 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.12s ease-out;
}
#world-map .wm-qj-row:first-child { border-top: 0; }
#world-map .wm-qj-row-ico {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  color: var(--wm-ink-dim);
  flex: none;
}
#world-map .wm-qj-row-name {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-qj-row-dist {
  flex: none;
  font: 500 13px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  color: var(--wm-ink-dim);
  font-variant-numeric: tabular-nums;
}

/* Mobile Dismissed Quick-Jump Peek Pill (hidden on desktop) */
#world-map .wm-qj-pill {
  display: none;
  position: fixed;
  left: 50%;
  bottom: max(14px, calc(env(safe-area-inset-bottom) + 8px));
  transform: translateX(-50%);
  z-index: 7;
  height: 36px;
  padding: 0 16px;
  border-radius: 999px;
  border: 1px solid var(--wm-border);
  background: var(--wm-surface);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  color: var(--wm-ink);
  font: 600 12.5px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
  cursor: pointer;
  pointer-events: auto;
  align-items: center;
  gap: 6px;
  touch-action: none;
  transition: transform 0.14s var(--wm-ease), background-color 0.14s ease-out;
}
#world-map .wm-qj-pill[hidden] { display: none !important; }
#world-map .wm-qj-chev { display: inline-grid; place-items: center; color: var(--wm-ink-dim); }

/* Pre-entry starting-location picker preserves centered Play here placement & >=48px CTA */
#world-map .wm-entry-hint { display: none; }
#world-map.entry-pick .wm-route-card:not([hidden]) {
  position: static;
  width: auto;
  display: grid;
  gap: 10px;
  flex: none;
  padding: 14px;
  border-radius: 16px;
  background: var(--wm-surface-hi);
}
#world-map.entry-pick .wm-route-dot,
#world-map.entry-pick .wm-route-badge,
#world-map.entry-pick .wm-route-sub,
#world-map.entry-pick .wm-service-tags,
#world-map.entry-pick .wm-sheet-extra,
#world-map.entry-pick .wm-sheet-grab,
#world-map.entry-pick .wm-qj-pill,
#world-map.entry-pick .wm-clear,
#world-map.entry-pick .wm-hint,
#world-map.entry-pick.search-open .wm-dock { display: none !important; }
#world-map.entry-pick .wm-route-name {
  font-size: 22px;
  line-height: 1.15;
  white-space: normal;
  overflow-wrap: anywhere;
}
#world-map.entry-pick .wm-route-meta {
  margin-top: 3px;
  color: var(--wm-ink-dim);
  font-size: 13px;
}
#world-map.entry-pick .wm-route-meta:empty { display: none; }
#world-map.entry-pick .wm-visit {
  min-height: 48px;
  height: auto;
  border-radius: 11px;
  padding: 10px 16px;
  background: linear-gradient(180deg, var(--wm-accent-hi) 0%, var(--wm-accent-lo) 100%);
  font-size: 17px;
  font-weight: 700;
  letter-spacing: 0.01em;
  line-height: 1.2;
  box-shadow: 0 1px 0 rgba(255, 255, 255, 0.24) inset, 0 4px 16px rgba(255, 85, 51, 0.36);
}
#world-map.entry-pick .wm-entry-hint {
  display: block;
  margin: 0;
  color: var(--wm-ink-dim);
  font-size: 12.5px;
  text-align: center;
}
@media (min-width: 681px) and (min-height: 481px) and (pointer: fine) {
  #world-map.entry-pick .wm-route-card {
    position: fixed;
    top: calc(50% + 20px);
    left: 50%;
    bottom: auto;
    transform: translateX(-50%);
    width: 320px;
  }
}
@media (681px <= width <= 1080px) and (min-height: 481px) and (pointer: fine) {
  #world-map.entry-pick.search-open .wm-route-card {
    left: auto;
    right: 16px;
    transform: none;
    width: min(320px, calc(100vw - 404px));
  }
}

#world-map .wm-loading {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 10px 16px;
  border-radius: 999px;
  background: var(--wm-surface-hi);
  border: 1px solid var(--wm-border);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  color: var(--wm-ink);
  font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42);
  pointer-events: none;
}
#world-map .wm-loading[hidden] { display: none; }
#world-map .wm-spin {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid rgba(244, 241, 234, 0.22);
  border-top-color: var(--wm-accent);
  animation: wm-spin 0.75s linear infinite;
}
@keyframes wm-spin { to { transform: rotate(360deg); } }

/* Desktop Bottom-Center Unclipped Quick-Jump Landmark Bar + Compact Interaction Hint */
#world-map .wm-dock {
  position: absolute;
  left: 50%;
  bottom: max(16px, calc(env(safe-area-inset-bottom) + 10px));
  transform: translateX(-50%);
  max-width: min(980px, calc(100vw - 160px));
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  pointer-events: none;
  z-index: 5;
}
#world-map .wm-places {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 5px 8px;
  border-radius: 14px;
  background: var(--wm-surface);
  border: 1px solid var(--wm-border);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.40), 0 1px 0 rgba(255, 255, 255, 0.05) inset;
  max-width: 100%;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  touch-action: pan-x;
  scrollbar-width: none;
  pointer-events: auto;
}
#world-map .wm-places::-webkit-scrollbar { display: none; }
#world-map .wm-chip-sep {
  flex: none;
  color: rgba(244, 241, 234, 0.34);
  font-size: 11px;
  padding: 0 1px;
  pointer-events: none;
}
#world-map .wm-chip {
  flex: none;
  border: 0;
  border-radius: 9px;
  padding: 6px 10px;
  background: transparent;
  color: var(--wm-ink);
  font: 500 12.5px/1.2 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  white-space: nowrap;
  cursor: pointer;
  touch-action: pan-x;
  transition: background-color 0.14s ease-out, color 0.14s ease-out;
}
#world-map .wm-chip.on {
  background: var(--wm-accent);
  color: #ffffff;
  font-weight: 600;
}
#world-map .wm-hint {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
  padding: 5px 13px;
  border-radius: 10px;
  background: rgba(18, 18, 21, 0.80);
  border: 1px solid var(--wm-border);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  color: var(--wm-ink-dim);
  font-size: 11.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-hint-ico {
  display: inline-grid;
  place-items: center;
  color: var(--wm-ink-dim);
  opacity: 0.82;
  flex: none;
}

/* Multi-Stop GPS Reorderable Stop List */
#world-map .wm-stops {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 9px 10px;
  border-radius: 14px;
  background: var(--wm-surface-hi);
  border: 1px solid var(--wm-border);
  backdrop-filter: var(--wm-blur);
  -webkit-backdrop-filter: var(--wm-blur);
  pointer-events: auto;
  max-height: 210px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
#world-map .wm-stops[hidden] { display: none; }
#world-map .wm-stops-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font: 600 10.5px/1.2 -apple-system, system-ui, sans-serif;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--wm-ink-dim);
  padding-bottom: 2px;
}
#world-map .wm-stop-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 9px;
  background: var(--wm-well);
  border: 1px solid rgba(244, 241, 234, 0.08);
  min-width: 0;
}
#world-map .wm-stop-num {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font: 700 11px/1 ui-monospace, SFMono-Regular, monospace;
  color: #121215;
  flex: none;
}
#world-map .wm-stop-copy { min-width: 0; flex: 1; }
#world-map .wm-stop-name {
  font: 600 12px/1.2 -apple-system, system-ui, sans-serif;
  color: var(--wm-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-stop-sub {
  font: 500 10.5px/1.2 -apple-system, system-ui, sans-serif;
  color: var(--wm-ink-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#world-map .wm-stop-btns { display: flex; gap: 4px; flex: none; }
#world-map .wm-stop-mv {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  border: 1px solid var(--wm-border);
  background: rgba(244, 241, 234, 0.06);
  color: var(--wm-ink);
  font: 600 11px/1 -apple-system, system-ui, sans-serif;
  cursor: pointer;
  transition: background-color 0.12s ease-out;
}
#world-map .wm-stop-mv:disabled { opacity: 0.3; cursor: default; }

/* Keyboard focus indicators (>= 3:1 contrast against worst backdrop) */
#world-map :is(button, input):focus-visible {
  outline: 2px solid var(--wm-ink);
  outline-offset: 2px;
}
#world-map .wm-search-input:focus-visible { outline: none; }

/* Fine-pointer hover states strictly gated */
@media (hover: hover) and (pointer: fine) {
  #world-map .wm-search-clear:hover { background: rgba(244, 241, 234, 0.22); border-color: var(--wm-border-hi); }
  #world-map .wm-cat-pill:hover { background: rgba(34, 34, 40, 0.94); border-color: var(--wm-border-hi); }
  #world-map .wm-cat-pill.on:hover { background: var(--wm-accent-hi); border-color: transparent; }
  #world-map .wm-filter-pill:hover { background: rgba(40, 40, 46, 0.94); color: var(--wm-ink); }
  #world-map .wm-filter-pill.on:hover { background: #ffffff; color: #121215; }
  #world-map .wm-sec-action:hover { background: var(--wm-accent-soft); }
  #world-map .wm-row:hover { background: rgba(244, 241, 234, 0.08); }
  #world-map .wm-row.sel:hover { background: rgba(255, 85, 51, 0.24); }
  #world-map .wm-empty-btn:hover { background: rgba(40, 40, 46, 0.94); }
  #world-map .wm-search-here:hover { background: rgba(30, 30, 36, 0.96); transform: translateX(-50%) translateY(-1px); }
  #world-map .wm-close:hover { background: rgba(30, 30, 36, 0.96); border-color: var(--wm-border-hi); }
  #world-map .wm-btn:hover { background: rgba(244, 241, 234, 0.10); color: var(--wm-ink); }
  #world-map .wm-btn.on:hover { background: var(--wm-accent-hi); color: #ffffff; }
  #world-map .wm-visit:hover { filter: brightness(1.07); }
  #world-map .wm-clear:hover { background: rgba(255, 85, 51, 0.24); border-color: var(--wm-accent-border); color: var(--wm-ink); }
  #world-map .wm-chip:hover { background: rgba(244, 241, 234, 0.10); color: var(--wm-ink); }
  #world-map .wm-chip.on:hover { background: var(--wm-accent-hi); color: #ffffff; }
  #world-map .wm-stop-mv:hover:not(:disabled) { background: rgba(244, 241, 234, 0.16); }
  #world-map .wm-qj-row:hover { background: rgba(244, 241, 234, 0.06); }
}

@media (pointer: coarse) {
  #world-map .wm-search-kbd { display: none; }
  #world-map .wm-close kbd { display: none; }
  #world-map .wm-row { padding: 10px 12px; }
}

/* ── Mobile Portrait & Landscape Adaptive BayOS Layout (#1340) ── */
@media (max-width: 680px), (max-height: 460px) {
  #world-map .wm-close-wrap { display: none; }
  #world-map .wm-dock { display: none; }
  #world-map .wm-hover-pill { display: none; }

  #world-map .wm-head {
    top: max(12px, calc(env(safe-area-inset-top) + 8px));
    left: max(12px, env(safe-area-inset-left));
    right: max(12px, env(safe-area-inset-right));
    width: auto;
    max-height: none;
    gap: 8px;
  }
  #world-map .wm-search-row {
    height: 46px;
    padding: 0 6px 0 13px;
    border-radius: 14px;
  }
  #world-map .wm-bar-sep {
    display: block;
    width: 1px;
    height: 20px;
    background: var(--wm-border-hi);
    flex: none;
    margin: 0 2px;
  }
  #world-map .wm-bar-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    height: 36px;
    padding: 0 11px;
    border: 0;
    border-radius: 10px;
    background: transparent;
    color: var(--wm-ink);
    font: 600 14px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
    cursor: pointer;
    touch-action: manipulation;
  }
  #world-map .wm-cat-pill {
    height: 35px;
    padding: 0 13px 0 10px;
    border-radius: 12px;
    font-size: 13px;
    gap: 7px;
  }
  #world-map .wm-cat-dot { display: none; }
  #world-map .wm-cat-ico { display: grid; }

  /* Right-Edge Compact Control Capsule cleanly below search bar + filter chips */
  #world-map .wm-tools {
    top: calc(max(12px, calc(env(safe-area-inset-top) + 8px)) + 100px);
    bottom: auto;
    right: max(12px, env(safe-area-inset-right));
    padding: 5px;
    gap: 4px;
    border-radius: 14px;
  }
  #world-map .wm-btn {
    width: 38px;
    height: 36px;
    font-size: 12.5px;
  }
  #world-map .wm-btn.wm-zoom-in,
  #world-map .wm-btn.wm-zoom-out { font-size: 19px; }

  /* Mobile Dismissed Quick-Jump Peek Pill */
  #world-map:not(.entry-pick):not(.search-open):not(.kbd-open) .wm-qj-pill {
    display: inline-flex;
  }

  /* Swipeable Bottom Destination Sheet (Dismissed / Compact Peek / ~52% Half-Sheet) */
  #world-map:not(.entry-pick) .wm-route-card {
    position: fixed;
    left: max(0px, env(safe-area-inset-left));
    right: max(0px, env(safe-area-inset-right));
    bottom: 0;
    width: auto;
    border-radius: 22px 22px 0 0;
    border-bottom: 0;
    padding: 10px 16px max(16px, calc(env(safe-area-inset-bottom) + 12px));
    gap: 12px;
    background: var(--wm-surface-hi);
    box-shadow: 0 -10px 36px rgba(0, 0, 0, 0.56), 0 1px 0 rgba(244, 241, 234, 0.14) inset;
    transition: transform 240ms var(--wm-sheet-ease), max-height 240ms var(--wm-sheet-ease), opacity 180ms ease-out;
    will-change: transform;
    z-index: 8;
  }
  #world-map:not(.entry-pick) .wm-sheet-grab { display: grid; }
  #world-map:not(.entry-pick) .wm-route-badge { display: grid; }
  #world-map:not(.entry-pick) .wm-route-name { font-size: 17px; }
  #world-map:not(.entry-pick) .wm-route-sub:not([hidden]) { display: block; }
  #world-map:not(.entry-pick) .wm-route-meta { font-size: 12.5px; color: var(--wm-green); }
  #world-map:not(.entry-pick) .wm-clear { width: 32px; height: 32px; font-size: 17px; }
  #world-map:not(.entry-pick) .wm-visit { height: 46px; border-radius: 12px; font-size: 14px; }

  /* Half-Sheet (~52% viewport) reveals service tags + QUICK JUMP landmark list with live tabular distances */
  #world-map:not(.entry-pick) .wm-route-card[data-sheet="half"] {
    max-height: 54dvh;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  #world-map:not(.entry-pick) .wm-route-card[data-sheet="half"] .wm-service-tags:not([hidden]) {
    display: flex;
  }
  #world-map:not(.entry-pick) .wm-route-card[data-sheet="half"] .wm-sheet-extra:not([hidden]) {
    display: block;
  }
  #world-map:not(.entry-pick) .wm-route-card[data-no-dest="1"] .wm-route-head,
  #world-map:not(.entry-pick) .wm-route-card[data-no-dest="1"] .wm-service-tags,
  #world-map:not(.entry-pick) .wm-route-card[data-no-dest="1"] .wm-route-acts {
    display: none;
  }

  /* Entry picker on portrait phone */
  #world-map.entry-pick:not(.search-open) .wm-cat-strip { display: none; }
  #world-map.entry-pick .wm-route-card {
    position: fixed;
    left: max(10px, env(safe-area-inset-left));
    right: max(10px, env(safe-area-inset-right));
    bottom: max(10px, env(safe-area-inset-bottom));
    width: auto;
    z-index: 8;
  }

  /* Committed Search Results Bottom Sheet on Portrait Phone (keeps top half clear for pins) */
  #world-map.search-open.search-results:not(.kbd-open) .wm-search {
    position: fixed;
    left: max(8px, env(safe-area-inset-left));
    right: max(8px, env(safe-area-inset-right));
    bottom: max(8px, env(safe-area-inset-bottom));
    z-index: 9;
    padding: 8px 10px 10px;
    border-radius: 20px;
    background: var(--wm-surface-hi);
    border: 1px solid var(--wm-border);
    backdrop-filter: var(--wm-blur);
    -webkit-backdrop-filter: var(--wm-blur);
    box-shadow: 0 -8px 34px rgba(0, 0, 0, 0.56);
    max-height: 44dvh;
    pointer-events: auto;
    transition: transform 240ms var(--wm-sheet-ease), max-height 220ms var(--wm-sheet-ease);
  }
  #world-map.search-open.search-results.search-tall:not(.kbd-open) .wm-search { max-height: 70dvh; }
  #world-map.search-open.search-results:not(.kbd-open) .wm-search-grab { display: grid; }
  #world-map.search-open.search-results:not(.kbd-open) .wm-search-row {
    background: var(--wm-well);
    box-shadow: none;
    height: 40px;
  }
  #world-map.search-open.search-results:not(.kbd-open) .wm-search-body {
    background: transparent;
    border: 0;
    box-shadow: none;
    padding: 2px 0 0;
    max-height: calc(44dvh - 90px);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  #world-map.search-open.search-results.search-tall:not(.kbd-open) .wm-search-body {
    max-height: calc(70dvh - 96px);
  }
  #world-map.search-open .wm-search-here {
    top: calc(max(12px, calc(env(safe-area-inset-top) + 8px)) + 54px);
  }
}

/* Landscape Phone (e.g. 844x390): tight vertical spacing so right rail & sheet never clip */
@media (max-height: 460px) and (min-width: 560px) {
  #world-map .wm-head {
    top: max(8px, calc(env(safe-area-inset-top) + 6px));
    left: max(12px, env(safe-area-inset-left));
    right: max(12px, env(safe-area-inset-right));
    gap: 6px;
  }
  #world-map .wm-search-row { height: 38px; }
  #world-map .wm-cat-pill { height: 30px; font-size: 12px; }
  #world-map .wm-tools {
    top: calc(max(8px, calc(env(safe-area-inset-top) + 6px)) + 80px);
    padding: 4px;
    gap: 2px;
  }
  #world-map .wm-btn { width: 32px; height: 30px; font-size: 11px; }
  #world-map:not(.entry-pick) .wm-route-card {
    left: max(12px, env(safe-area-inset-left));
    right: auto;
    width: min(360px, 52vw);
    bottom: max(8px, env(safe-area-inset-bottom));
    border-radius: 18px;
    border-bottom: 1px solid var(--wm-border);
    padding: 8px 13px 12px;
    gap: 8px;
  }
  #world-map:not(.entry-pick) .wm-route-card[data-sheet="half"] { max-height: 68dvh; }
  #world-map:not(.entry-pick) .wm-visit { height: 38px; font-size: 13px; }
  #world-map.search-open.search-results:not(.kbd-open) .wm-search {
    left: max(12px, env(safe-area-inset-left));
    right: auto;
    width: min(360px, 52vw);
    max-height: 76dvh;
  }
  #world-map.search-open.search-results:not(.kbd-open) .wm-search-body { max-height: calc(76dvh - 82px); }
}

/* Compact-height / landscape mobile: hide floating "Search here" pill while search drawer is open so it never overlaps results. */
@media (max-height: 460px) {
  #world-map.search-open .wm-search-here { display: none; }
}

/* Portrait / full-width mobile bottom sheet: hide right-edge control capsule while half-sheet is open so safe-area insets never overlap it. */
@media (max-width: 559px), (max-width: 680px) and (min-height: 461px) {
  #world-map.sheet-half:not(.entry-pick) .wm-tools { display: none; }
}

/* Keyboard-Aware Mobile Search: when visualViewport shrinks on mobile search focus, hide bottom sheet & map controls */
#world-map.kbd-open .wm-route-card,
#world-map.kbd-open .wm-qj-pill,
#world-map.kbd-open .wm-tools,
#world-map.kbd-open .wm-dock,
#world-map.kbd-open .wm-search-here {
  display: none !important;
}
#world-map.kbd-open .wm-head {
  position: fixed;
  top: calc(var(--wm-vv-top, 0px) + max(8px, env(safe-area-inset-top)));
  left: max(10px, env(safe-area-inset-left));
  right: max(10px, env(safe-area-inset-right));
  width: auto;
  max-height: calc(var(--wm-vv-h, 100dvh) - max(16px, env(safe-area-inset-top)) - 8px);
  z-index: 10;
}
#world-map.kbd-open .wm-search {
  max-height: 100%;
}
#world-map.kbd-open .wm-search-body {
  max-height: calc(var(--wm-vv-h, 100dvh) - max(16px, env(safe-area-inset-top)) - 108px);
}

/* Accessibility: reduced transparency (media query + user toggle html[data-vx-solid="1"]) */
@media (prefers-reduced-transparency: reduce) {
  #minimap {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
  }
  #minimap .mm-key { background: #101519; }
  #world-map {
    --wm-surface: #121215;
    --wm-surface-hi: #16161A;
    --wm-well: #1C1C21;
    --wm-blur: none;
  }
  #world-map :is(.wm-search-row, .wm-search-body, .wm-cat-pill, .wm-route-card, .wm-qj-pill, .wm-tools, .wm-close, .wm-places, .wm-hint, .wm-stops, .wm-hover-pill, .wm-search-here, .wm-loading) {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
  }
}
html[data-vx-solid="1"] #minimap {
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}
html[data-vx-solid="1"][data-vx-finish="smoke"] #minimap {
  background: linear-gradient(180deg, #323842 0%, #1a1e24 100%);
}
html[data-vx-solid="1"][data-vx-finish="opal"] #minimap {
  background: linear-gradient(180deg, #eef3f7 0%, #cbd7e0 100%);
}
html[data-vx-solid="1"] #minimap .mm-key { background: #101519; }
html[data-vx-solid="1"] #world-map {
  --wm-surface: #121215;
  --wm-surface-hi: #16161A;
  --wm-well: #1C1C21;
  --wm-blur: none;
}
html[data-vx-solid="1"] #world-map :is(.wm-search-row, .wm-search-body, .wm-cat-pill, .wm-route-card, .wm-qj-pill, .wm-tools, .wm-close, .wm-places, .wm-hint, .wm-stops, .wm-hover-pill, .wm-search-here, .wm-loading) {
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}

/* Accessibility: higher contrast */
@media (prefers-contrast: more) {
  #minimap {
    box-shadow: 0 0 0 1.5px rgb(255 255 255 / 0.6) inset, 0 8px 20px rgb(0 0 0 / 0.72);
  }
  #minimap .mm-key {
    border-color: rgb(255 255 255 / 0.55);
    opacity: 1;
  }
  #world-map {
    --wm-border: rgba(244, 241, 234, 0.44);
    --wm-border-hi: rgba(244, 241, 234, 0.72);
    --wm-ink-dim: rgba(244, 241, 234, 0.88);
    --wm-ink-faint: rgba(244, 241, 234, 0.72);
  }
}

/* Accessibility: reduced motion (media query + user toggle html[data-vx-motion="reduce"]) */
@media (prefers-reduced-motion: reduce) {
  #minimap,
  #minimap .mm-rim,
  #minimap .mm-key,
  #world-map,
  #world-map .wm-search,
  #world-map .wm-route-card,
  #world-map .wm-qj-pill,
  #world-map .wm-spin {
    transition-duration: 0.001ms !important;
    animation: none !important;
  }
}
html[data-vx-motion="reduce"] #minimap,
html[data-vx-motion="reduce"] #minimap .mm-rim,
html[data-vx-motion="reduce"] #minimap .mm-key,
html[data-vx-motion="reduce"] #world-map,
html[data-vx-motion="reduce"] #world-map .wm-search,
html[data-vx-motion="reduce"] #world-map .wm-route-card,
html[data-vx-motion="reduce"] #world-map .wm-qj-pill,
html[data-vx-motion="reduce"] #world-map .wm-spin {
  transition-duration: 0.001ms !important;
  animation: none !important;
}
`

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)
const wrapAngle = (a: number) => {
  let d = ((a + Math.PI) % (Math.PI * 2))
  if (d < 0) d += Math.PI * 2
  return d - Math.PI
}

/**
 * Intersects a ray starting at `(ox, oy)` in unit direction `(dx, dy)` with the perimeter of a rounded rectangle
 * `[0..w] x [0..h]` with corner radius `r`. Used so the N compass badge and pink destination pip glide seamlessly
 * along the rounded-rect minimap border (exact GTA VI look!).
 */
function rayOnRoundedRect(ox: number, oy: number, dx: number, dy: number, w: number, h: number, r: number): [number, number] {
  const rr = Math.min(r, w * 0.45, h * 0.45)
  // First intersect axis-aligned outer box.
  const tx = dx > 1e-6 ? (w - ox) / dx : dx < -1e-6 ? -ox / dx : Infinity
  const ty = dy > 1e-6 ? (h - oy) / dy : dy < -1e-6 ? -oy / dy : Infinity
  let t = Math.min(tx, ty)
  if (!Number.isFinite(t) || t < 0) return [w * 0.5, 0]
  let px = ox + dx * t, py = oy + dy * t

  // If the hit falls inside one of the 4 corner cut-out squares, intersect with that corner's quarter circle!
  const cx = px < rr ? rr : px > w - rr ? w - rr : -1
  const cy = py < rr ? rr : py > h - rr ? h - rr : -1
  if (cx >= 0 && cy >= 0) {
    const mx = ox - cx, my = oy - cy
    const b = mx * dx + my * dy
    const c = mx * mx + my * my - rr * rr
    const disc = b * b - c
    if (disc >= 0) {
      const tc = -b + Math.sqrt(disc)
      if (tc > 0) { px = ox + dx * tc; py = oy + dy * tc }
    }
  }
  return [px, py]
}

interface StreetLabel {
  name: string
  ax: number
  az: number
  bx: number
  bz: number
  mx: number
  mz: number
  tier: number
}

/** Picks clean representative mid-block segments for each named street so fullscreen street labels stay sharp & readable. */
function buildStreetLabels(map: MapData): StreetLabel[] {
  const { nEdges, edgeA, edgeB, edgeName, edgeFlags, nodes, names } = map
  // Group candidate segments by street name, spacing labels ~380 m apart along long arterials.
  const byName = new Map<number, { ei: number; tier: number; len: number; mx: number; mz: number; ax: number; az: number; bx: number; bz: number }[]>()
  for (let i = 0; i < nEdges; i++) {
    const ni = edgeName[i]
    if (ni >= names.length || !names[ni]) continue
    const tier = (edgeFlags[i] >> 2) & 3
    if (tier < 1) continue
    const a = edgeA[i], b = edgeB[i]
    const ax = nodes[a * 2], az = nodes[a * 2 + 1], bx = nodes[b * 2], bz = nodes[b * 2 + 1]
    const len = Math.hypot(bx - ax, bz - az)
    if (len < 22) continue
    let arr = byName.get(ni)
    if (!arr) byName.set(ni, (arr = []))
    arr.push({ ei: i, tier, len, mx: (ax + bx) * 0.5, mz: (az + bz) * 0.5, ax, az, bx, bz })
  }
  const out: StreetLabel[] = []
  for (const [ni, segs] of byName) {
    // Prefer higher-tier, longer straight segments.
    segs.sort((p, q) => (q.tier - p.tier) || (q.len - p.len))
    const chosen: typeof segs = []
    for (const s of segs) {
      const minGap = s.tier >= 2 ? 420 : 520
      if (chosen.some((c) => Math.hypot(c.mx - s.mx, c.mz - s.mz) < minGap)) continue
      chosen.push(s)
      out.push({ name: names[ni], ax: s.ax, az: s.az, bx: s.bx, bz: s.bz, mx: s.mx, mz: s.mz, tier: s.tier })
      if (chosen.length >= 6) break
    }
  }
  // Major roads first so collision culling keeps highways & avenues over side streets.
  out.sort((a, b) => b.tier - a.tier)
  return out
}

/**
 * Text drawn from sprites painted on an OffscreenCanvas (#974). Setting `font` on a canvas in the page makes the browser
 * bring the page's pending style changes up to date first, in the middle of the frame; one off the page does not. A
 * glyph is painted once for each place it falls within a device pixel (to a quarter), and drawn at whole device pixels,
 * so it lands where `fillText` with `textAlign` centre and `textBaseline` middle would put it, to an eighth of a pixel.
 * `draw` returns false where there is no OffscreenCanvas (the caller sets the font itself, as before).
 */
/** How long the district toast stays up on entering a neighbourhood, ms, before it fades (#1376: about 2 to 3 s). */
export const TOAST_MS = 2600

/**
 * The cross street of the street line (bay.ts writes `street · nearest address`): the address's street without its house
 * number, when it is another street (`Columbus Ave · 626 Vallejo St` → `Vallejo St`), else null. The minimap's header
 * shows it after the street, so the header is the street and its cross street in general, never an address (#1376).
 */
export function crossStreet(line: string): string | null {
  const parts = (line ?? '').split('·')
  if (parts.length < 2) return null
  const street = generalStreet(parts[0]), cross = generalStreet(parts[1])
  return cross && cross.toLowerCase() !== street.toLowerCase() ? cross : null
}

export function glyphSprites(make: ((w: number, h: number) => OffscreenCanvas) | null = typeof OffscreenCanvas === 'function' ? (w, h) => new OffscreenCanvas(w, h) : null) {
  const sprites = new Map<string, { canvas: OffscreenCanvas; half: number }>()
  /** The last glyph drawn, so a repaint of the same one looks nothing up (no string made a repaint). */
  const last: { text: string; font: string; colour: string; dpr: number; fx: number; fy: number; sprite: { canvas: OffscreenCanvas; half: number } | null } = { text: '', font: '', colour: '', dpr: 0, fx: 0, fy: 0, sprite: null }
  return {
    /** How many sprites were painted (each a font set off the page): for checks. */
    get painted() { return sprites.size },
    draw(ctx: CanvasRenderingContext2D, text: string, font: string, colour: string, x: number, y: number, dpr: number): boolean {
      if (!make) return false
      const cx = x * dpr, cy = y * dpr
      let ix = Math.floor(cx), iy = Math.floor(cy), fx = Math.round((cx - ix) * 4) / 4, fy = Math.round((cy - iy) * 4) / 4
      if (fx === 1) { ix++; fx = 0 }
      if (fy === 1) { iy++; fy = 0 }
      let s = last.sprite
      if (!s || last.text !== text || last.font !== font || last.colour !== colour || last.dpr !== dpr || last.fx !== fx || last.fy !== fy) {
        const key = `${text}|${font}|${colour}|${dpr}|${fx}|${fy}`
        s = sprites.get(key) ?? null
        Object.assign(last, { text, font, colour, dpr, fx, fy, sprite: null })
      }
      if (!s) {
        if (sprites.size >= 256) { sprites.clear(); last.sprite = null }
        const half = Math.ceil(16 * dpr), canvas = make(half * 2, half * 2), g = canvas.getContext('2d', { willReadFrequently: true })
        if (!g) return false
        g.setTransform(dpr, 0, 0, dpr, 0, 0)
        g.font = font
        g.fillStyle = colour
        g.textAlign = 'center'
        g.textBaseline = 'middle'
        g.fillText(text, (half + fx) / dpr, (half + fy) / dpr)
        s = { canvas, half }
        sprites.set(`${text}|${font}|${colour}|${dpr}|${fx}|${fy}`, s)
      }
      last.sprite = s
      ctx.save()
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.drawImage(s.canvas, ix - s.half, iy - s.half)
      ctx.restore()
      return true
    },
  }
}

export function createMapSystem(opts: MapSystemOptions): MapSystem {
  const styleEl = document.createElement('style')
  styleEl.textContent = STYLE
  document.head.append(styleEl)

  const gpu = new MapGpu(opts.device, opts.format)
  const coarse = matchMedia('(pointer: coarse)')
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const html = document.documentElement

  // ── Minimap HUD DOM ──
  const mmRoot = document.createElement('div')
  mmRoot.id = 'minimap'
  mmRoot.setAttribute('role', 'button')
  mmRoot.setAttribute('tabindex', '0')
  mmRoot.setAttribute('aria-label', 'Open interactive map (M)')
  mmRoot.hidden = true
  mmRoot.innerHTML = /* html */ `
    <i class="mm-housing" data-vx-surface="hardware" data-vx-gpu-ready data-vx-hw="panel" data-vx-depth="3" data-vx-flush aria-hidden="true"></i>
    <i class="mm-screw tl" aria-hidden="true"></i>
    <i class="mm-screw tr" aria-hidden="true"></i>
    <i class="mm-screw bl" aria-hidden="true"></i>
    <i class="mm-screw br" aria-hidden="true"></i>
    <div class="mm-clip">
      <canvas class="mm-gpu"></canvas>
      <div class="mm-rim"></div>
      <canvas class="mm-ov"></canvas>
    </div>
    <span class="mm-key" aria-hidden="true">M</span>
    <div class="mm-head" aria-hidden="true"><b class="mm-turn"><svg viewBox="0 0 12 12" fill="currentColor"><path class="tr" d="M2 11V6.5Q2 4 4.5 4H8V1.5L11 5 8 8.5V6H4.5Q4 6 4 6.5V11Z"/><path class="tu" d="M3 11V5a3 3 0 0 1 6 0v2h2l-3 4-3-4h2V5a1 1 0 0 0-2 0v6Z"/></svg></b><span class="mm-words"></span><span class="mm-dist"></span></div>
  `
  document.body.append(mmRoot)
  // The map and its indicators use the same inner rectangle, below the street header on touch.
  const mmClip = mmRoot.querySelector<HTMLElement>('.mm-clip')!
  const mmGpu = mmRoot.querySelector<HTMLCanvasElement>('.mm-gpu')!
  const mmOv = mmRoot.querySelector<HTMLCanvasElement>('.mm-ov')!
  const mmKey = mmRoot.querySelector<HTMLElement>('.mm-key')!
  // ── The header bar (#1329): written into kept text nodes, and only when its words change (#974). ──
  const mmHead = mmRoot.querySelector<HTMLElement>('.mm-head')!
  const mmHeadWords = mmHead.querySelector('.mm-words')!.appendChild(document.createTextNode(''))
  const mmHeadDist = mmHead.querySelector('.mm-dist')!.appendChild(document.createTextNode(''))
  let headUnit: SpeedUnit = loadSpeedUnit()
  if (typeof addEventListener === 'function') addEventListener(HUD_PREFS_EVENT, () => { headUnit = loadSpeedUnit(); headAt = -1e9 })
  let headAt = -1e9, headKey = '', hoodName: string | null = null, hoodAt = -1e9
  // ── The district toast (#1376): a neighbourhood's name top centre for TOAST_MS on entering it. Written into a kept text
  // node (#974); a new neighbourhood counts once two looks in a row agree, so a walk along a border does not flicker it. ──
  const toast = document.createElement('div')
  toast.id = 'hood-toast'
  toast.setAttribute('role', 'status')
  const toastText = toast.appendChild(document.createTextNode(''))
  document.body.append(toast)
  // (It goes by its own timer, not the header's update: that stops while the map is docked in the car's screen or hidden.)
  let toastHood: string | null = null, hoodSeen: string | null = null, toastTimer: ReturnType<typeof setTimeout> | null = null
  const showToast = (name: string) => {
    if (toastText.data !== name) toastText.data = name
    toast.classList.add('on')
    if (toastTimer !== null) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { toastTimer = null; toast.classList.remove('on') }, TOAST_MS)
  }
  html.classList.add('mm-headed')
  const nearestHood = (x: number, z: number): string | null => {
    let best: string | null = null, d2 = 1600 * 1600
    for (const p of map?.places ?? []) {
      if (p.kind !== 'hood') continue
      const d = (p.x - x) ** 2 + (p.z - z) ** 2
      if (d < d2) { d2 = d; best = p.name }
    }
    return best
  }
  const updateHead = (nowMs: number, px: number, pz: number, driving: boolean) => {
    if (nowMs - headAt < 250) return
    headAt = nowMs
    if (nowMs - hoodAt > 2000) {
      hoodAt = nowMs
      const seen = nearestHood(px, pz)
      hoodName = seen
      if (seen && seen === hoodSeen && seen !== toastHood) { toastHood = seen; showToast(seen) }
      hoodSeen = seen
    }
    const leg = multiRoute?.legs[0] ?? route
    const turn = destination && leg && progress && !progress.arrived ? nextTurn(leg.points, leg.cum, progress.alongM) : null
    const line = document.getElementById('where')?.firstElementChild?.textContent ?? ''
    // (The street and its cross street, `Columbus Ave · Vallejo St`, never a house number; the neighbourhood is the toast's.)
    const v = gpsHeaderView({ street: line, hood: crossStreet(line), driving, turn, unit: headUnit })
    const words = v.kind === 'none' ? '' : v.words, dist = v.kind === 'turn' ? v.distance : ''
    const key = `${v.kind}|${v.kind === 'turn' ? v.dir : ''}|${words}|${dist}`
    if (key === headKey) return
    headKey = key
    if (mmHeadWords.data !== words) mmHeadWords.data = words
    if (mmHeadDist.data !== dist) mmHeadDist.data = dist
    mmHead.classList.toggle('turn', v.kind === 'turn')
    mmHead.classList.toggle('left', v.kind === 'turn' && v.dir === 'left')
    mmHead.classList.toggle('uturn', v.kind === 'turn' && v.dir === 'uturn')
  }
  // Painted in memory: the car's screen draws this canvas on its own paper, which is in memory too (screens.ts), and a
  // canvas the GPU holds drawn on one in memory is read back from the GPU while the page's thread waits (#942).
  const mmCtx = mmOv.getContext('2d', { willReadFrequently: true })!
  // Cached layout & visibility for the corner HUD minimap to avoid per-frame `getComputedStyle` / `clientWidth` reflows.
  let mmCssW = 0, mmCssH = 0, mmVisOk = false, mmLayoutAt = -1e9
  const invalidateMmLayout = () => { mmLayoutAt = -1e9 }
  const hasResizeObserver = typeof ResizeObserver === 'function'
  if (hasResizeObserver) {
    const ro = new ResizeObserver((entries) => {
      const e = entries[0]
      if (!e) return
      mmCssW = Math.round(e.contentRect.width)
      mmCssH = Math.round(e.contentRect.height)
      mmLayoutAt = -1e9
    })
    ro.observe(mmClip)
  }
  if (typeof addEventListener === 'function') addEventListener('resize', invalidateMmLayout, { passive: true })
  const readMmLayout = (docked: boolean, nowMs: number): { w: number; h: number; visible: boolean } => {
    const refreshMs = hasResizeObserver && mmCssW >= 10 && mmCssH >= 10 ? 2000 : 120
    if (nowMs - mmLayoutAt >= refreshMs || (mmCssW < 10 && !mmRoot.hidden)) {
      mmLayoutAt = nowMs
      mmCssW = mmClip.clientWidth
      mmCssH = mmClip.clientHeight
      if (docked) {
        mmVisOk = true
      } else if (mmCssW >= 10 && mmCssH >= 10) {
        const cs = getComputedStyle(mmRoot)
        mmVisOk = cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) >= 0.02
      } else {
        mmVisOk = false
      }
    }
    const w = mmCssW || (docked ? 244 : 0)
    const h = mmCssH || (docked ? 150 : 0)
    return { w, h, visible: docked ? (w >= 10 && h >= 10) : (w >= 10 && h >= 10 && mmVisOk) }
  }
  const mmCamScratch: MapCamera = {
    cx: 0, cz: 0, yaw: 0, tilt: 0.88, span: 132, style: 0, extrude: 0.92, targetOffsetY: -0.24,
    playerX: 0, playerZ: 0, routeAlong: 0, routeFadeLen: 18, time: 0, destActive: false, destX: 0, destZ: 0, night: 0,
  }
  let lastMmRenderAt = -1e9
  let lastMmW = 0, lastMmH = 0, lastMmPx = NaN, lastMmPz = NaN, lastMmYaw = NaN, lastMmPYaw = NaN
  let lastMmSpan = NaN, lastMmAhead = NaN, lastMmTilt = NaN, lastMmNight = NaN, lastMmRoute = NaN
  let lastMmSpd = NaN, lastMmDrift = NaN, lastMmDest = false, lastMmDocked = false
  let lastMmRouteOn = false, lastMmMarkerHash = NaN
  const lastMmVp = new Float32Array(16)
  let hasLastMmVp = false

  // ── Fullscreen Interactive BayOS World Map DOM (#1340) ──
  const wmRoot = document.createElement('div')
  wmRoot.id = 'world-map'
  wmRoot.tabIndex = -1
  wmRoot.setAttribute('data-vx-surface', 'software')
  wmRoot.setAttribute('role', 'dialog')
  wmRoot.setAttribute('aria-modal', 'true')
  wmRoot.setAttribute('aria-label', 'City map and GPS navigation')
  wmRoot.hidden = true
  wmRoot.innerHTML = /* html */ `
    <div class="wm-stage">
      <canvas class="wm-gpu"></canvas>
      <canvas class="wm-ov"></canvas>
      <div class="wm-loading" hidden><span class="wm-spin" aria-hidden="true"></span><span>Loading San Francisco map…</span></div>
    </div>
    <div class="wm-head">
      <div class="wm-search">
        <button class="wm-search-grab" type="button" aria-label="Drag to resize or dismiss search sheet"></button>
        <div class="wm-search-row">
          <div class="wm-search-box">
            <span class="wm-search-mag" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7.5"/><path d="m20 20-3.6-3.6"/></svg>
            </span>
            <input class="wm-search-input" type="search" autocomplete="off" spellcheck="false" placeholder="Search San Francisco…" aria-label="Search places, categories, or streets" />
            <span class="wm-search-kbd" aria-hidden="true">/</span>
            <button class="wm-search-clear vx-hit-44" type="button" aria-label="Clear search" hidden>&times;</button>
          </div>
          <span class="wm-bar-sep" aria-hidden="true"></span>
          <button class="wm-bar-close vx-hit-44" type="button" aria-label="Close map">Close</button>
        </div>
        <div class="wm-cat-strip" role="list" aria-label="Category suggestions"></div>
        <div class="wm-search-body" hidden>
          <div class="wm-filter-bar" hidden>
            <button class="wm-filter-pill wm-f-near on" type="button" aria-pressed="true">Nearest</button>
            <button class="wm-filter-pill wm-f-view" type="button" aria-pressed="false">In View</button>
            <span class="wm-filter-count"></span>
          </div>
          <div class="wm-search-scroll vx-fade-y" role="listbox" aria-label="Search results"></div>
        </div>
      </div>
      <div class="wm-route-card" data-sheet="dismissed" hidden>
        <button class="wm-sheet-grab" type="button" aria-label="Drag to expand or dismiss destination sheet"></button>
        <div class="wm-route-head">
          <span class="wm-route-badge" aria-hidden="true"></span>
          <div class="wm-route-info">
            <div class="wm-route-name"></div>
            <div class="wm-route-sub" hidden></div>
            <div class="wm-route-status">
              <span class="wm-route-dot" aria-hidden="true"></span>
              <span class="wm-route-meta"></span>
            </div>
          </div>
          <button class="wm-clear vx-hit-44" type="button" title="Clear GPS route (Backspace)" aria-label="Clear GPS route">&times;</button>
        </div>
        <div class="wm-service-tags" hidden></div>
        <div class="wm-route-acts">
          <button class="wm-visit" type="button" title="Fast travel to destination (Space)"><span class="wm-visit-ico" aria-hidden="true">${uiIconSvg('bolt', 14)}</span><span>FAST TRAVEL</span></button>
        </div>
        <div class="wm-sheet-extra" hidden>
          <div class="wm-qj-head">QUICK JUMP</div>
          <div class="wm-qj-list" role="list" aria-label="Quick jump landmarks"></div>
        </div>
        <p class="wm-entry-hint">Pick another spot on the map or search.</p>
      </div>
      <div class="wm-hover-pill" hidden></div>
      <div class="wm-stops" hidden></div>
    </div>
    <button class="wm-qj-pill vx-hit-44" type="button" aria-label="Open Quick Jump landmarks" hidden><span>Quick Jump</span><span class="wm-qj-chev" aria-hidden="true">${uiIconSvg('chevron-up', 14)}</span></button>
    <button class="wm-search-here" type="button" hidden>Search here</button>
    <div class="wm-close-wrap">
      <button class="wm-close vx-hit-44" type="button" aria-label="Close map"><span class="wm-close-x" aria-hidden="true">${uiIconSvg('close', 13)}</span><span>Close</span><kbd>M</kbd></button>
    </div>
    <div class="wm-tools" role="group" aria-label="Map controls">
      <button class="wm-btn wm-3d vx-hit-44" type="button" aria-pressed="false">3D</button>
      <button class="wm-btn wm-2d on vx-hit-44" type="button" aria-pressed="true">2D</button>
      <span class="wm-rail-sep" aria-hidden="true"></span>
      <button class="wm-btn wm-center vx-hit-44" type="button" title="Center on player" aria-label="Center on player">${uiIconSvg('recenter', 16)}</button>
      <span class="wm-rail-sep" aria-hidden="true"></span>
      <button class="wm-btn wm-zoom-in vx-hit-44" type="button" title="Zoom in (+)" aria-label="Zoom in">+</button>
      <button class="wm-btn wm-zoom-out vx-hit-44" type="button" title="Zoom out (-)" aria-label="Zoom out">&minus;</button>
    </div>
    <div class="wm-dock">
      <div class="wm-places"></div>
      <div class="wm-hint"></div>
    </div>
  `
  document.body.append(wmRoot)
  const wmStage = wmRoot.querySelector<HTMLElement>('.wm-stage')!
  const wmGpu = wmRoot.querySelector<HTMLCanvasElement>('.wm-gpu')!
  const wmOv = wmRoot.querySelector<HTMLCanvasElement>('.wm-ov')!
  const wmLoading = wmRoot.querySelector<HTMLElement>('.wm-loading')!
  const wmCtx = wmOv.getContext('2d')!
  const wmHead = wmRoot.querySelector<HTMLElement>('.wm-head')!
  const wmSearchCard = wmRoot.querySelector<HTMLElement>('.wm-search')!
  const wmSearchGrab = wmRoot.querySelector<HTMLButtonElement>('.wm-search-grab')!
  const wmSearchInput = wmRoot.querySelector<HTMLInputElement>('.wm-search-input')!
  const wmSearchClear = wmRoot.querySelector<HTMLButtonElement>('.wm-search-clear')!
  const wmBarClose = wmRoot.querySelector<HTMLButtonElement>('.wm-bar-close')!
  const wmCatStrip = wmRoot.querySelector<HTMLElement>('.wm-cat-strip')!
  const wmSearchBody = wmRoot.querySelector<HTMLElement>('.wm-search-body')!
  const wmFilterBar = wmRoot.querySelector<HTMLElement>('.wm-filter-bar')!
  const wmFilterNear = wmRoot.querySelector<HTMLButtonElement>('.wm-f-near')!
  const wmFilterView = wmRoot.querySelector<HTMLButtonElement>('.wm-f-view')!
  const wmFilterCount = wmRoot.querySelector<HTMLElement>('.wm-filter-count')!
  const wmSearchScroll = wmRoot.querySelector<HTMLElement>('.wm-search-scroll')!
  const wmHoverPill = wmRoot.querySelector<HTMLElement>('.wm-hover-pill')!
  const wmSearchHereBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-search-here')!
  const wmRouteCard = wmRoot.querySelector<HTMLElement>('.wm-route-card')!
  const wmSheetGrab = wmRoot.querySelector<HTMLButtonElement>('.wm-sheet-grab')!
  const wmRouteHead = wmRoot.querySelector<HTMLElement>('.wm-route-head')!
  const wmRouteBadge = wmRoot.querySelector<HTMLElement>('.wm-route-badge')!
  const wmRouteName = wmRoot.querySelector<HTMLElement>('.wm-route-name')!
  const wmRouteSub = wmRoot.querySelector<HTMLElement>('.wm-route-sub')!
  const wmRouteMeta = wmRoot.querySelector<HTMLElement>('.wm-route-meta')!
  const wmServiceTags = wmRoot.querySelector<HTMLElement>('.wm-service-tags')!
  const wmSheetExtra = wmRoot.querySelector<HTMLElement>('.wm-sheet-extra')!
  const wmQjList = wmRoot.querySelector<HTMLElement>('.wm-qj-list')!
  const wmQjPill = wmRoot.querySelector<HTMLButtonElement>('.wm-qj-pill')!
  const wmVisitBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-visit')!
  const wmClearBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-clear')!
  wmVisitBtn.hidden = !opts.onVisit
  const wmBtn2d = wmRoot.querySelector<HTMLButtonElement>('.wm-2d')!
  const wmBtn3d = wmRoot.querySelector<HTMLButtonElement>('.wm-3d')!
  const wmZoomIn = wmRoot.querySelector<HTMLButtonElement>('.wm-zoom-in')!
  const wmZoomOut = wmRoot.querySelector<HTMLButtonElement>('.wm-zoom-out')!
  const wmCenterBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-center')!
  const wmCloseBtn = wmRoot.querySelector<HTMLButtonElement>('.wm-close')!
  const wmPlacesEl = wmRoot.querySelector<HTMLElement>('.wm-places')!
  const wmHintEl = wmRoot.querySelector<HTMLElement>('.wm-hint')!

  // ── State ──
  let map: MapData | null = null
  let placesPayload: PlacesPayload | null = null
  let searchIndex: SearchIndex | null = null
  let categoryPillsDirty = true
  const getSearchIndex = (): SearchIndex => (searchIndex ??= buildSearchIndex(map, placesPayload))
  let streetLabels: StreetLabel[] = []
  let featuredPlaces: MapPlace[] = []
  let engagedOnce = false
  let isOpen = false
  let modalOwned = false
  let mapOpener: HTMLElement | null = null
  let entrySession: EntryPickOptions | null = null
  let entryTarget: EntryPickTarget | null = null
  let entryOpener: HTMLElement | null = null
  let diveState: MapDiveState | null = null
  let diveDrawn = false
  let openedAt = 0
  let hideTimer: ReturnType<typeof setTimeout> | null = null
  let leaveInput: (() => void) | null = null
  let viewMode: '2d' | '3d' = '2d'
  let time = 0
  let renderMs = 0
  let shiftOverride: boolean | null = null
  let lastRenderedShift = false
  let sheetState: SheetSnap = 'dismissed'
  let baseViewportH = typeof innerHeight === 'number' ? innerHeight : 0
  let destMeta: DestMeta | null = null

  const isMobileLayout = () => (typeof innerWidth === 'number' && innerWidth <= 680) || (typeof innerHeight === 'number' && innerHeight <= 460)

  let leaveMapModal: (() => void) | null = null
  const setModalOpen = (on: boolean) => {
    const hsm = getActiveAppHsm()
    if (on) {
      leaveMapModal ??= hsm.pushModal({
        id: 'map',
        kind: 'map',
        priority: 10,
        pausesSim: false,
        opaque: () => !diveState && isOpen && !!map && performance.now() - openedAt > 220,
        releasesPointerLock: true,
        blocksSettingsEscape: true,
        onEscape: () => {
          if (!isOpen) return false
          if (searchOpen || searchCommitted) closeSearch(true)
          else if (entrySession) cancelEntry()
          else toggle(false)
          return true
        },
      })
    } else {
      leaveMapModal?.()
      leaveMapModal = null
    }
    if (on) {
      if (html.getAttribute('data-vx-modal-open') !== '1') {
        html.setAttribute('data-vx-modal-open', '1')
        modalOwned = true
      }
    } else if (modalOwned) {
      html.removeAttribute('data-vx-modal-open')
      modalOwned = false
    }
  }

  const readShiftActive = (): boolean => {
    const eng = (globalThis as { engine?: { delivery?: { onShift?: boolean } } }).engine
    const phoneChipText = typeof document !== 'undefined' ? document.querySelector('[data-panel="phone"] .ph-chip')?.textContent : null
    return detectShiftActive({
      override: shiftOverride,
      callback: opts.shiftActive,
      waypoints,
      phoneChipText,
      engineOnShift: eng?.delivery ? Boolean(eng.delivery.onShift) : undefined,
    })
  }

  const setCloseButtonContent = (label: string, keyLabel: string) => {
    const xSpan = document.createElement('span')
    xSpan.className = 'wm-close-x'
    xSpan.setAttribute('aria-hidden', 'true')
    xSpan.innerHTML = uiIconSvg('close', 13)
    const textSpan = document.createElement('span')
    textSpan.textContent = label
    const kbd = document.createElement('kbd')
    kbd.textContent = keyLabel
    wmCloseBtn.replaceChildren(xSpan, textSpan, kbd)
    wmBarClose.textContent = label
  }

  // ── Quick Search State ──
  let searchOpen = false
  let searchCommitted = false
  let searchQuery = ''
  let searchCategoryId: string | null = null
  let searchInViewOnly = false
  let searchResults: SearchResultItem[] = []
  let searchTotal = 0
  let searchSuggestions: SearchSuggestion[] = []
  let searchAnchor: { x: number; z: number } | null = null
  let searchCamAnchor: { x: number; z: number } | null = null
  let selectedSearchPoiId: string | null = null
  let hoveredSearchPoiId: string | null = null
  let activeRowIndex = -1
  let renderedClusters: PinClusterItem[] = []
  let hoveredCluster: PinClusterItem | null = null
  let recents: SearchRecent[] = loadRecents()

  const updateHint = () => {
    const ico = document.createElement('span')
    ico.className = 'wm-hint-ico'
    ico.setAttribute('aria-hidden', 'true')
    ico.innerHTML = uiIconSvg('mouse', 13)
    const txt = document.createElement('span')
    txt.textContent = coarse.matches
      ? 'Tap anywhere to route · Drag to pan · Pinch to zoom'
      : 'Click anywhere to route · Drag to pan · Scroll to zoom'
    wmHintEl.replaceChildren(ico, txt)
  }
  const syncMapKeyLabels = () => {
    const g = actions.glyph('map', 'keyboard')
    mmRoot.setAttribute('aria-label', `Open interactive map (${g})`)
    mmKey.textContent = g
    updateHint()
    if (!entrySession) {
      setCloseButtonContent('Close', g)
    }
  }
  syncMapKeyLabels()
  actions.onChange(syncMapKeyLabels)
  coarse.addEventListener('change', updateHint)

  // Active GPS state
  let destination: { x: number; z: number; name: string } | null = null
  let waypoints: MapWaypoint[] = []
  let multiRoute: MultiStopRoute | null = null
  let onWaypointsReorder: ((stops: MapWaypoint[]) => void) | null = null
  let route: GpsRoute | null = null
  let progress: RouteProgress | null = null
  let lastRerouteAt = 0
  let pinDropAt = -10
  const wmStopsEl = wmRoot.querySelector<HTMLElement>('.wm-stops')!

  const stopColor = (kind?: MapWaypoint['kind'], accent?: string) => {
    if (accent) return accent
    if (kind === 'pickup') return '#d47245'
    if (kind === 'shop') return '#5eead4'
    if (kind === 'dropoff') return '#6ee7b7'
    if (kind === 'hangout') return '#e5c07b'
    return '#ede7dc'
  }

  const syncStopsPanel = () => {
    if (entrySession || waypoints.length === 0) {
      wmStopsEl.hidden = true
      return
    }
    wmStopsEl.hidden = false
    wmStopsEl.replaceChildren()
    const hdr = document.createElement('div')
    hdr.className = 'wm-stops-hdr'
    hdr.innerHTML = `<span>Multi-Stop Route (${waypoints.length})</span><span>Reorder ↑↓</span>`
    wmStopsEl.append(hdr)
    waypoints.forEach((st, idx) => {
      const row = document.createElement('div')
      row.className = 'wm-stop-row'
      const legM = multiRoute?.legDistancesM[idx]
      const col = stopColor(st.kind, st.accent)
      row.innerHTML = `
        <span class="wm-stop-num" style="background:${col}">${idx + 1}</span>
        <div class="wm-stop-copy">
          <div class="wm-stop-name"></div>
          <div class="wm-stop-sub"></div>
        </div>
        <div class="wm-stop-btns">
          <button type="button" class="wm-stop-mv wm-up" title="Move stop earlier" aria-label="Move stop up" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="wm-stop-mv wm-dn" title="Move stop later" aria-label="Move stop down" ${idx === waypoints.length - 1 ? 'disabled' : ''}>↓</button>
        </div>
      `
      row.querySelector('.wm-stop-name')!.textContent = st.name
      const subParts = [st.subtitle, legM !== undefined ? formatDistance(legM) : ''].filter(Boolean)
      row.querySelector('.wm-stop-sub')!.textContent = subParts.join(' · ')
      row.querySelector('.wm-up')!.addEventListener('click', (e) => {
        e.stopPropagation()
        if (idx > 0) reorderWaypoints(idx, idx - 1)
      })
      row.querySelector('.wm-dn')!.addEventListener('click', (e) => {
        e.stopPropagation()
        if (idx < waypoints.length - 1) reorderWaypoints(idx, idx + 1)
      })
      wmStopsEl.append(row)
    })
  }

  // Smooth speed-reactive 3D minimap chase camera state
  const BASE_SPAN = 132
  const MAX_DRIVE_ZOOM = 1.85
  let mmYaw = 0
  let mmSpan = BASE_SPAN
  let mmLookAhead = 0
  let mmTilt = 0.88
  let mmSpeedNorm = 0
  let mmDriftNorm = 0
  let mmYawInit = false

  // Smooth fullscreen interactive camera state (current + target + pan velocity)
  const wmCam = {
    cx: 0, cz: 0, yaw: 0, tilt: 0.002, span: 900, extrude: 0.08,
    tCx: 0, tCz: 0, tYaw: 0, tTilt: 0.002, tSpan: 900, tExtrude: 0.08,
    vx: 0, vz: 0,
    init: false,
  }
  const wmHeld = new Set<string>()
  let hoveredPlace: MapPlace | null = null
  let hoveredText = ''
  let lastHoverAt = 0
  let lastWmVP: Float32Array | null = null
  const projectedPlaces: { place: MapPlace; x: number; y: number }[] = []
  const projectedMarkers: { marker: MapMarker; x: number; y: number }[] = []
  let northBtnPos: { x: number; y: number; r: number } | null = null

  const renderFastTravelButton = () => {
    wmVisitBtn.innerHTML = `<span class="wm-visit-ico" aria-hidden="true">${uiIconSvg('bolt', 14)}</span><span>FAST TRAVEL</span>`
    wmVisitBtn.title = 'Fast travel to destination (Space)'
    wmVisitBtn.setAttribute('aria-label', 'Fast Travel')
    wmVisitBtn.hidden = !opts.onVisit
  }

  const rebuildQuickJumpSheet = () => {
    if (entrySession) {
      wmSheetExtra.hidden = true
      return
    }
    const p = opts.player()
    const rows = buildQuickJumpRows(featuredPlaces, p.x, p.z, 6)
    wmQjList.replaceChildren()
    for (const row of rows) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'wm-qj-row'
      btn.setAttribute('role', 'listitem')
      const ico = document.createElement('span')
      ico.className = 'wm-qj-row-ico'
      ico.setAttribute('aria-hidden', 'true')
      ico.innerHTML = iconSvg(row.icon, 15)
      const nm = document.createElement('span')
      nm.className = 'wm-qj-row-name'
      nm.textContent = row.name
      const ds = document.createElement('span')
      ds.className = 'wm-qj-row-dist'
      ds.textContent = row.distLabel
      btn.append(ico, nm, ds)
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        setDestination(row.x, row.z, row.name, { kind: row.kind, categoryId: row.kind === 'park' ? 'parks' : 'landmarks' })
        frameRouteOrPoint(row.x, row.z)
      })
      wmQjList.append(btn)
    }
    wmSheetExtra.hidden = rows.length === 0
  }

  const syncSheetVisibility = () => {
    if (entrySession) {
      wmQjPill.hidden = true
      wmRouteCard.dataset.sheet = 'peek'
      wmRouteCard.removeAttribute('data-no-dest')
      wmRoot.classList.remove('sheet-half')
      return
    }
    const hasDest = Boolean(destination && route)
    if (!hasDest && sheetState === 'peek') sheetState = 'dismissed'
    wmRouteCard.dataset.sheet = sheetState
    if (hasDest) {
      wmRouteCard.removeAttribute('data-no-dest')
      wmRouteCard.hidden = false
      wmQjPill.hidden = true
    } else if (sheetState === 'half' && isMobileLayout()) {
      wmRouteCard.dataset.noDest = '1'
      wmRouteCard.hidden = false
      wmQjPill.hidden = true
      rebuildQuickJumpSheet()
    } else {
      wmRouteCard.removeAttribute('data-no-dest')
      wmRouteCard.hidden = true
      wmQjPill.hidden = !isOpen || searchOpen || searchCommitted || featuredPlaces.length === 0
    }
    wmRoot.classList.toggle('sheet-half', sheetState === 'half' && !wmRouteCard.hidden)
  }

  const setSheetState = (next: SheetSnap) => {
    sheetState = next
    if (next === 'half') rebuildQuickJumpSheet()
    syncSheetVisibility()
  }

  let lastCardKey = ''
  const syncRouteCard = () => {
    if (entrySession && entryTarget) {
      lastCardKey = ''
      wmRouteName.textContent = entryTarget.name
      wmRouteMeta.textContent = entryTarget.subtitle ?? ''
      wmRouteSub.hidden = true
      wmServiceTags.hidden = true
      wmSheetExtra.hidden = true
      wmVisitBtn.textContent = 'Play here'
      wmVisitBtn.title = 'Play here (Enter)'
      wmVisitBtn.setAttribute('aria-label', `Play here, ${entryTarget.name}`)
      wmVisitBtn.hidden = false
      wmRouteCard.hidden = false
      wmQjPill.hidden = true
      for (const b of wmPlacesEl.querySelectorAll<HTMLButtonElement>('.wm-chip')) {
        b.classList.toggle('on', b.dataset.name === entryTarget.name)
      }
      return
    }
    if (!destination || !route) {
      lastCardKey = ''
      syncSheetVisibility()
      for (const b of wmPlacesEl.querySelectorAll('.wm-chip')) b.classList.remove('on')
      return
    }
    const rem = progress ? progress.remainingM : route.totalM
    const statusText = formatRouteStatus(rem)
    const det = resolveDestinationDetails({
      name: destination.name,
      ...(destMeta ?? {}),
    })
    const key = `${destination.name}|${statusText}|${det.subtitle}|${det.icon}|${det.accent}|${det.tags.map((t) => t.label).join(',')}|${opts.onVisit ? 1 : 0}|${sheetState}`
    if (key !== lastCardKey) {
      lastCardKey = key
      wmRouteName.textContent = destination.name
      wmRouteMeta.textContent = statusText
      wmRouteSub.textContent = det.subtitle
      wmRouteSub.hidden = !det.subtitle
      wmRouteBadge.style.setProperty('--badge-col', det.accent)
      wmRouteBadge.innerHTML = iconSvg(det.icon, 20)
      wmServiceTags.replaceChildren()
      for (const tag of det.tags) {
        const chip = document.createElement('span')
        chip.className = 'wm-service-tag'
        chip.innerHTML = `${uiIconSvg(tag.icon, 13)}<span></span>`
        chip.lastElementChild!.textContent = tag.label
        wmServiceTags.append(chip)
      }
      wmServiceTags.hidden = det.tags.length === 0
      renderFastTravelButton()
      if (sheetState === 'half') rebuildQuickJumpSheet()
    }
    syncSheetVisibility()
    syncStopsPanel()
    for (const b of wmPlacesEl.querySelectorAll<HTMLButtonElement>('.wm-chip')) {
      b.classList.toggle('on', b.dataset.name === destination.name)
    }
  }

  const selectEntrySpot = (next: EntryPickTarget, pan = false) => {
    if (!entrySession) return
    entryTarget = { ...next }
    pinDropAt = time
    if (pan) {
      wmCam.tCx = next.x
      wmCam.tCz = next.z
      wmCam.tSpan = clamp(wmCam.tSpan, 360, 820)
      wmCam.vx = 0; wmCam.vz = 0
      clampTargetToMap()
    }
    syncRouteCard()
    entrySession.onSelect?.(entryTarget)
  }

  const rebuildChips = () => {
    wmPlacesEl.replaceChildren()
    const items: { name: string; x: number; z: number; kind?: MapPlace['kind']; subtitle?: string; yaw?: number }[] = []
    const seen = new Set<string>()
    if (entrySession) {
      const init = entrySession.initial
      items.push({ name: init.name, x: init.x, z: init.z, subtitle: init.subtitle, yaw: init.yaw })
      seen.add(init.name)
    }
    for (const p of orderQuickJumpPlaces(featuredPlaces)) {
      if (seen.has(p.name)) continue
      seen.add(p.name)
      items.push({ name: p.name, x: p.x, z: p.z, kind: p.kind })
    }
    items.forEach((p, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span')
        sep.className = 'wm-chip-sep'
        sep.setAttribute('aria-hidden', 'true')
        sep.textContent = '·'
        wmPlacesEl.append(sep)
      }
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'wm-chip'
      btn.dataset.name = p.name
      btn.textContent = p.name
      btn.addEventListener('click', () => {
        if (entrySession) {
          selectEntrySpot({ x: p.x, z: p.z, name: p.name, subtitle: p.subtitle, yaw: p.yaw }, true)
        } else {
          setDestination(p.x, p.z, p.name, { kind: p.kind ?? 'landmark', categoryId: p.kind === 'park' ? 'parks' : 'landmarks' })
          frameRouteOrPoint(p.x, p.z)
        }
      })
      wmPlacesEl.append(btn)
    })
    rebuildQuickJumpSheet()
    syncRouteCard()
  }

  const clampTargetToMap = () => {
    if (!map) return
    const padX = map.spanX * 0.12, padZ = map.spanZ * 0.12
    wmCam.tCx = clamp(wmCam.tCx, map.x0 - padX, map.x0 + map.spanX + padX)
    wmCam.tCz = clamp(wmCam.tCz, map.z0 - padZ, map.z0 + map.spanZ + padZ)
    const maxSpan = Math.max(map.spanX, map.spanZ) * 0.65
    wmCam.tSpan = clamp(wmCam.tSpan, 110, Math.max(1800, maxSpan))
  }

  const frameRouteOrPoint = (dx: number, dz: number) => {
    const p = opts.player()
    const mx = (p.x + dx) * 0.5, mz = (p.z + dz) * 0.5
    const sw = wmStage.clientWidth || innerWidth, sh = wmStage.clientHeight || innerHeight
    const aspect = Math.max(0.4, sw / Math.max(1, sh))
    const needV = Math.abs(dz - p.z) * 0.85 + 220
    const needH = (Math.abs(dx - p.x) * 0.85 + 200) / aspect
    wmCam.tCx = mx
    wmCam.tCz = mz
    wmCam.tSpan = clamp(Math.max(needV, needH), 260, 2800)
    wmCam.vx = 0; wmCam.vz = 0
    clampTargetToMap()
  }

  const setDestination = (x: number, z: number, name?: string, meta?: DestMeta): GpsRoute | null => {
    if (!map) return null
    waypoints = []
    multiRoute = null
    onWaypointsReorder = null
    const p = opts.player()
    const computed = computeRoute(map, p.x, p.z, x, z, name)
    // Details are kept only for a reroute to the same spot: another destination never wears the last one's.
    const same = destination?.x === x && destination.z === z
    destMeta = meta ?? (same ? destMeta : null)
    destination = { x, z, name: computed.destName }
    if (!destMeta) {
      const idx = searchIndex
      const nearPoi = idx?.pois.find((poi) => Math.hypot(poi.x - x, poi.z - z) < 35 && (!name || poi.name === name))
      const hood = idx ? idx.nearestNeighborhood(x, z) : (nearestHood(x, z) ?? '')
      if (nearPoi) {
        destMeta = {
          categoryId: nearPoi.categoryId,
          categoryLabel: nearPoi.categoryLabel,
          address: nearPoi.address,
          neighborhood: nearPoi.neighborhood || hood,
          isGarage: nearPoi.categoryId === 'garages',
        }
      } else {
        destMeta = { neighborhood: hood || 'San Francisco' }
      }
    }
    route = computed
    progress = trackRoute(map, computed, p.x, p.z)
    lastRerouteAt = performance.now()
    pinDropAt = time
    if (sheetState === 'dismissed' || sheetState === 'half') sheetState = 'peek'
    gpu.setRoute(computed)
    syncRouteCard()
    return computed
  }

  const clearDestination = () => {
    destination = null
    destMeta = null
    waypoints = []
    multiRoute = null
    onWaypointsReorder = null
    route = null
    progress = null
    sheetState = 'dismissed'
    gpu.setRoute(null)
    syncStopsPanel()
    syncRouteCard()
  }

  const recomputeWaypoints = (): MultiStopRoute | null => {
    if (!waypoints.length) {
      multiRoute = null
      destination = null
      route = null
      progress = null
      gpu.setRoute(null)
      syncStopsPanel()
      syncRouteCard()
      return null
    }
    const first = waypoints[0]
    destination = { x: first.x, z: first.z, name: first.name }
    const isDsStop = first.kind === 'pickup' || first.kind === 'dropoff' || first.kind === 'shop'
    destMeta = isDsStop
      ? {
          categoryId: 'doorsmash',
          categoryLabel: first.kind === 'dropoff' ? 'Drop-off Zone' : first.kind === 'shop' ? 'Supermarket Pickup' : 'Pickup Restaurant',
          address: first.subtitle,
          isDoorSmash: true,
        }
      : { address: first.subtitle }
    if (readShiftActive() !== lastRenderedShift) rebuildCategoryPills()
    if (!map) {
      syncStopsPanel()
      syncRouteCard()
      return null
    }
    const p = opts.player()
    const mr = computeMultiStopRoute(map, p.x, p.z, waypoints)
    multiRoute = mr
    if (mr) {
      route = mr.combined
      destination = { x: first.x, z: first.z, name: mr.combined.destName }
      progress = trackRoute(map, mr.legs[0] ?? mr.combined, p.x, p.z)
      lastRerouteAt = performance.now()
      pinDropAt = time
      if (sheetState === 'dismissed') sheetState = 'peek'
      gpu.setRoute(mr.combined)
    }
    syncStopsPanel()
    syncRouteCard()
    return mr
  }

  const setWaypoints = (stops: readonly MapWaypoint[], wOpts?: { onReorder?: (stops: MapWaypoint[]) => void }): MultiStopRoute | null => {
    waypoints = stops.map((s) => ({ ...s }))
    if (wOpts && 'onReorder' in wOpts) onWaypointsReorder = wOpts.onReorder ?? null
    return recomputeWaypoints()
  }

  const reorderWaypoints = (fromIndex: number, toIndex: number): MultiStopRoute | null => {
    if (fromIndex < 0 || fromIndex >= waypoints.length || toIndex < 0 || toIndex >= waypoints.length || fromIndex === toIndex) {
      return multiRoute
    }
    const next = [...waypoints]
    const [moved] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, moved)
    waypoints = next
    const mr = recomputeWaypoints()
    onWaypointsReorder?.(waypoints.map((s) => ({ ...s })))
    return mr
  }

  const clearWaypoints = () => {
    clearDestination()
  }

  const centerOnPlayer = () => {
    if (entrySession && entryTarget) {
      wmCam.tCx = entryTarget.x
      wmCam.tCz = entryTarget.z
      wmCam.tSpan = clamp(wmCam.tSpan, 360, 820)
      wmCam.vx = 0; wmCam.vz = 0
      clampTargetToMap()
      return
    }
    const p = opts.player()
    wmCam.tCx = p.x
    wmCam.tCz = p.z
    wmCam.tSpan = clamp(wmCam.tSpan, 240, 1100)
    wmCam.vx = 0; wmCam.vz = 0
    clampTargetToMap()
  }

  const setMode = (mode: '2d' | '3d') => {
    viewMode = mode
    wmBtn2d.classList.toggle('on', mode === '2d')
    wmBtn3d.classList.toggle('on', mode === '3d')
    wmBtn2d.setAttribute('aria-pressed', String(mode === '2d'))
    wmBtn3d.setAttribute('aria-pressed', String(mode === '3d'))
    if (mode === '3d') {
      wmCam.tTilt = 0.84
      wmCam.tExtrude = 1.0
      if (wmCam.tSpan > 1400) wmCam.tSpan = 950
    } else {
      wmCam.tTilt = 0.002
      wmCam.tExtrude = 0.07
      wmCam.tYaw = 0
    }
  }

  const snapEntryCamera = (target: EntryPickTarget) => {
    viewMode = '3d'
    wmBtn2d.classList.remove('on')
    wmBtn3d.classList.add('on')
    wmBtn2d.setAttribute('aria-pressed', 'false')
    wmBtn3d.setAttribute('aria-pressed', 'true')
    wmCam.tCx = wmCam.cx = target.x
    wmCam.tCz = wmCam.cz = target.z
    wmCam.tYaw = wmCam.yaw = 0.35
    wmCam.tTilt = wmCam.tilt = 0.78
    wmCam.tExtrude = wmCam.extrude = 1.0
    wmCam.tSpan = wmCam.span = 680
    wmCam.vx = 0; wmCam.vz = 0
    wmCam.init = true
    clampTargetToMap()
  }

  const releaseWm = () => {
    gpu.release(wmGpu)
    wmOv.width = 0
    wmOv.height = 0
  }

  const teardownEntryDom = () => {
    isOpen = false
    entrySession = null
    entryTarget = null
    entryOpener = null
    wmHeld.clear()
    closeSearch(true)
    wmRoot.classList.remove('open', 'entry-pick', 'kbd-open')
    wmRoot.removeAttribute('data-kbd')
    wmRoot.setAttribute('aria-label', 'City map and GPS navigation')
    wmSearchCard.after(wmRouteCard)
    html.classList.remove('map-open')
    setModalOpen(false)
    wmLoading.hidden = true
    setCloseButtonContent('Close', actions.glyph('map', 'keyboard'))
    wmCloseBtn.setAttribute('aria-label', 'Close map')
    wmBarClose.setAttribute('aria-label', 'Close map')
    wmCenterBtn.title = 'Center on player'
    wmCenterBtn.setAttribute('aria-label', 'Center on player')
    wmHoverPill.hidden = true
    leaveInput?.(); leaveInput = null
    updateHint()
    rebuildChips()
    if (!diveState) hideTimer = setTimeout(() => { if (!isOpen && !diveState) { wmRoot.hidden = true; releaseWm() } }, 200)
  }

  const confirmEntryStart = () => {
    if (!entrySession || !entryTarget) return
    const session = entrySession
    const chosen = { ...entryTarget }
    const snap: MapCameraSnapshot = { cx: wmCam.cx, cz: wmCam.cz, yaw: wmCam.yaw, tilt: wmCam.tilt, span: wmCam.span, extrude: wmCam.extrude }
    teardownEntryDom()
    session.onStart(chosen, snap)
  }

  const cancelEntry = () => {
    if (!entrySession) return
    const session = entrySession
    const opener = entryOpener
    teardownEntryDom()
    session.onCancel()
    opener?.focus({ preventScroll: true })
  }

  const closeEntry = () => {
    if (!entrySession) return
    teardownEntryDom()
  }

  const triggerFastTravel = () => {
    if (entrySession) {
      confirmEntryStart()
      return
    }
    if (!destination || !opts.onVisit) return
    const { x, z, name } = destination
    const snap: MapCameraSnapshot = { cx: wmCam.cx, cz: wmCam.cz, yaw: wmCam.yaw, tilt: wmCam.tilt, span: wmCam.span, extrude: wmCam.extrude }
    clearDestination()
    // Close interactive map controls cleanly (if onVisit initiates an optical dive, setDive keeps wmRoot live without a flash).
    toggle(false)
    void opts.onVisit(x, z, name, snap)
  }

  const handleWorldMapKey = (code: string, e: KeyboardEvent): boolean => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return false
    if (code === 'Slash' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      focusSearch()
      return true
    }
    if (code === 'Escape') {
      e.preventDefault()
      if (searchOpen || searchCommitted) closeSearch(true)
      else if (entrySession) cancelEntry()
      else toggle(false)
      return true
    }
    if ((actions.matches('map', code) || code === 'KeyB') && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
      e.preventDefault()
      if (entrySession) cancelEntry()
      else toggle(false)
      return true
    }
    if (entrySession) {
      if ((code === 'Enter' || code === 'NumpadEnter') && !e.repeat) {
        e.preventDefault()
        if (!searchOpen && !searchCommitted) confirmEntryStart()
        return true
      }
    } else {
      if (code === 'Space' && !e.repeat && destination && opts.onVisit) {
        const focused = document.activeElement
        if (!(focused instanceof HTMLButtonElement) || focused === wmVisitBtn) {
          e.preventDefault()
          triggerFastTravel()
          return true
        }
      }
      if ((code === 'Backspace' || code === 'Delete') && !e.repeat) {
        if (destination) {
          e.preventDefault()
          clearDestination()
          opts.hud.notice('GPS route cleared', 2200)
        }
        return true
      }
    }
    if (code === 'Equal' || code === 'NumpadAdd') { wmCam.tSpan *= 0.78; clampTargetToMap(); return true }
    if (code === 'Minus' || code === 'NumpadSubtract') { wmCam.tSpan *= 1.28; clampTargetToMap(); return true }
    if (code === 'Digit2') { setMode('2d'); return true }
    if (code === 'Digit3') { setMode('3d'); return true }
    if (
      ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(code) ||
      actions.matches('moveForward', code) ||
      actions.matches('moveBack', code) ||
      actions.matches('moveLeft', code) ||
      actions.matches('moveRight', code)
    ) {
      wmHeld.add(code)
      return true
    }
    return true
  }

  const openForEntry = (options: EntryPickOptions) => {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    diveState = null
    wmRoot.classList.remove('dive')
    html.classList.remove('map-dive')
    wmRoot.style.removeProperty('opacity')
    entrySession = options
    entryTarget = { ...options.initial }
    entryOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    isOpen = true
    openedAt = performance.now()
    pinDropAt = time
    getActiveAppHsm().releasePointerLock('map-entry')
    html.classList.add('map-open')
    setModalOpen(true)
    wmRoot.classList.add('entry-pick')
    wmRoot.setAttribute('aria-label', 'Choose where to start')
    wmHead.prepend(wmRouteCard)
    wmRoot.hidden = false
    wmLoading.hidden = !!map
    wmHoverPill.hidden = true
    setCloseButtonContent('Back', 'Esc')
    wmCloseBtn.setAttribute('aria-label', 'Back to first view')
    wmBarClose.setAttribute('aria-label', 'Back to first view')
    wmCenterBtn.title = 'Center on selected spot'
    wmCenterBtn.setAttribute('aria-label', 'Center on selected spot')
    snapEntryCamera(entryTarget)
    closeSearch(true)
    updateHint()
    rebuildChips()
    if (categoryPillsDirty || readShiftActive() !== lastRenderedShift) rebuildCategoryPills()
    syncRouteCard()
    void wmRoot.offsetWidth
    wmRoot.classList.add('open')
    wmHeld.clear()
    leaveInput?.()
    leaveInput = opts.input.push({
      name: 'map',
      solid: true,
      every: true,
      key: handleWorldMapKey,
      wheel() { return true },
      use() { return true },
    })
    wmVisitBtn.focus({ preventScroll: true })
  }

  const toggle = (next?: boolean) => {
    if (entrySession) {
      if (next === false || next === undefined) cancelEntry()
      return
    }
    const want = next ?? !isOpen
    if (want === isOpen) return
    if (want && !opts.engaged()) return
    if (want) opts.onOpen?.()
    isOpen = want
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    if (isOpen) {
      mapOpener = document.activeElement instanceof HTMLElement && !wmRoot.contains(document.activeElement) ? document.activeElement : null
      diveState = null
      wmRoot.classList.remove('dive', 'entry-pick', 'kbd-open')
      wmRoot.removeAttribute('data-kbd')
      html.classList.remove('map-dive')
      wmRoot.style.removeProperty('opacity')
      wmLoading.hidden = !!map
      openedAt = performance.now()
      getActiveAppHsm().releasePointerLock('map')
      html.classList.add('map-open')
      setModalOpen(true)
      wmRoot.hidden = false
      const p = opts.player()
      if (destination && route) {
        frameRouteOrPoint(destination.x, destination.z)
        if (sheetState === 'dismissed') sheetState = 'peek'
      } else {
        wmCam.tCx = p.x
        wmCam.tCz = p.z
        wmCam.tSpan = map ? clamp(Math.min(map.spanX, map.spanZ) * 0.24, 380, 1050) : 750
        sheetState = 'dismissed'
      }
      if (!wmCam.init) {
        wmCam.cx = wmCam.tCx; wmCam.cz = wmCam.tCz; wmCam.span = wmCam.tSpan
        wmCam.yaw = wmCam.tYaw; wmCam.tilt = wmCam.tTilt; wmCam.extrude = wmCam.tExtrude
        wmCam.init = true
      } else {
        // Snap gently close so opening feels instantaneous yet fluid.
        wmCam.cx = wmCam.cx + (wmCam.tCx - wmCam.cx) * 0.65
        wmCam.cz = wmCam.cz + (wmCam.tCz - wmCam.cz) * 0.65
        wmCam.span = wmCam.span + (wmCam.tSpan - wmCam.span) * 0.65
      }
      wmCam.vx = 0; wmCam.vz = 0
      if (categoryPillsDirty || readShiftActive() !== lastRenderedShift) rebuildCategoryPills()
      rebuildQuickJumpSheet()
      syncRouteCard()
      if (isWorstData() && !searchOpen && !searchCommitted) {
        wmHoverPill.textContent = WORST_DATA.street
        wmHoverPill.hidden = false
      }
      void wmRoot.offsetWidth
      wmRoot.classList.add('open')
      wmHeld.clear()
      leaveInput = opts.input.push({
        name: 'map',
        solid: true,
        every: true,
        key: handleWorldMapKey,
        wheel() { return true },
        use() { return true },
      })
      wmRoot.focus({ preventScroll: true })
    } else {
      wmHeld.clear()
      wmSearchInput.blur()
      wmHoverPill.hidden = true
      wmRoot.classList.remove('open', 'kbd-open')
      wmRoot.removeAttribute('data-kbd')
      wmRoot.style.removeProperty('--wm-vv-h')
      wmRoot.style.removeProperty('--wm-vv-top')
      html.classList.remove('map-open')
      setModalOpen(false)
      leaveInput?.(); leaveInput = null
      const restore = mapOpener
      mapOpener = null
      if (restore && restore.isConnected) restore.focus({ preventScroll: true })
      if (!diveState) hideTimer = setTimeout(() => { if (!isOpen && !diveState) { wmRoot.hidden = true; releaseWm() } }, 200)
    }
  }

  addEventListener('keyup', (e) => wmHeld.delete(e.code))
  addEventListener('blur', () => wmHeld.clear())

  // ── Minimap HUD click / tap to open fullscreen map ──
  mmRoot.addEventListener('pointerdown', (e) => { e.stopPropagation() })
  mmRoot.addEventListener('click', (e) => {
    e.stopPropagation()
    e.preventDefault()
    toggle(true)
  })
  mmRoot.addEventListener('keydown', (e) => {
    if (e.code === 'Enter' || e.code === 'Space') { e.preventDefault(); toggle(true) }
  })

  // ── Toolbar buttons ──
  wmBtn2d.addEventListener('click', () => setMode('2d'))
  wmBtn3d.addEventListener('click', () => setMode('3d'))
  wmZoomIn.addEventListener('click', () => { wmCam.tSpan *= 0.72; clampTargetToMap() })
  wmZoomOut.addEventListener('click', () => { wmCam.tSpan *= 1.38; clampTargetToMap() })
  wmCenterBtn.addEventListener('click', () => centerOnPlayer())
  wmVisitBtn.addEventListener('keydown', (e) => {
    if (entrySession && e.repeat && e.key === 'Enter') e.preventDefault()
  })
  wmVisitBtn.addEventListener('click', () => triggerFastTravel())
  wmClearBtn.addEventListener('click', () => clearDestination())
  const closeWorldMap = () => { if (entrySession) cancelEntry(); else toggle(false) }
  wmCloseBtn.addEventListener('click', closeWorldMap)
  wmBarClose.addEventListener('click', (e) => { e.stopPropagation(); closeWorldMap() })

  // 2-phase direct-manipulation snap-point sheet physics (1:1 tracking + rubberBand + projectMomentum).
  const bindSnapSheet = (
    sheetEl: HTMLElement,
    grabEl: HTMLElement,
    handlers: {
      isMid: () => boolean
      canDismiss: () => boolean
      onSnap: (snap: 'collapsed' | 'mid') => void
      onDismiss: () => void
    },
  ) => {
    let activeId: number | null = null
    let startY = 0
    let lastY = 0
    let lastT = 0
    let vy = 0
    let moved = false
    const isReduced = () => reducedMotion.matches || html.dataset.vxMotion === 'reduce'

    grabEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return
      e.stopPropagation()
      activeId = e.pointerId
      startY = lastY = e.clientY
      lastT = performance.now()
      vy = 0
      moved = false
      grabEl.setPointerCapture?.(e.pointerId)
      sheetEl.style.transition = 'none'
    })

    grabEl.addEventListener('pointermove', (e) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      const now = performance.now()
      const dy = e.clientY - startY
      const dtMs = Math.max(4, now - lastT)
      vy = vy * 0.55 + ((e.clientY - lastY) / dtMs) * 0.45
      lastY = e.clientY
      lastT = now
      if (Math.abs(dy) > 5) moved = true
      const upLimit = handlers.isMid() ? 0 : -28
      let visualY = dy
      if (dy < upLimit) visualY = upLimit + rubberBand(dy - upLimit, 160, 0.55)
      else if (!handlers.canDismiss() && dy > 24) visualY = 24 + rubberBand(dy - 24, 140, 0.55)
      sheetEl.style.transform = `translate3d(0, ${visualY.toFixed(1)}px, 0)`
    })

    const finish = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      const dy = e.clientY - startY
      activeId = null
      sheetEl.style.transition = isReduced() ? 'none' : ''
      sheetEl.style.transform = ''
      if (!moved) {
        handlers.onSnap(handlers.isMid() ? 'collapsed' : 'mid')
        return
      }
      const projected = projectMomentum(dy, vy, MOMENTUM_DECAY)
      if (handlers.canDismiss() && (projected > 108 || dy > 86) && (!handlers.isMid() || projected > 190)) {
        handlers.onDismiss()
      } else if (projected > 42 || dy > 36) {
        handlers.onSnap('collapsed')
      } else if (projected < -44 || dy < -32) {
        handlers.onSnap('mid')
      } else {
        handlers.onSnap(handlers.isMid() ? 'mid' : 'collapsed')
      }
    }
    grabEl.addEventListener('pointerup', finish)
    grabEl.addEventListener('pointercancel', finish)
  }

  bindSnapSheet(wmSearchCard, wmSearchGrab, {
    isMid: () => wmRoot.classList.contains('search-tall'),
    canDismiss: () => true,
    onSnap: (snap) => { wmRoot.classList.toggle('search-tall', snap === 'mid') },
    onDismiss: () => { closeSearch(true) },
  })

  // Mobile Swipeable Bottom Destination Sheet (strict 2-phase 1:1 tracking + velocity projection across Dismissed / Peek / ~52% Half-Sheet).
  // Completely inactive on desktop (>680px wide & >460px tall) where the top-left Selected Location Card stays stationary.
  {
    let activeId: number | null = null
    let startY = 0
    let lastY = 0
    let lastT = 0
    let vy = 0
    let moved = false
    const isReduced = () => reducedMotion.matches || html.dataset.vxMotion === 'reduce'

    let startDest = ''
    const destKey = () => (destination ? `${destination.x},${destination.z}` : '')

    const startSheetDrag = (e: PointerEvent, targetEl: HTMLElement) => {
      if (entrySession || !isMobileLayout()) return
      if (e.button !== 0 && e.pointerType === 'mouse') return
      if (e.target instanceof HTMLElement && e.target.closest('button') && e.target.closest('button') !== wmSheetGrab) return
      e.stopPropagation()
      activeId = e.pointerId
      startY = lastY = e.clientY
      lastT = performance.now()
      vy = 0
      moved = false
      startDest = destKey()
      targetEl.setPointerCapture?.(e.pointerId)
      wmRouteCard.style.transition = 'none'
    }
    const moveSheetDrag = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      const now = performance.now()
      const dy = e.clientY - startY
      const dtMs = Math.max(4, now - lastT)
      vy = vy * 0.55 + ((e.clientY - lastY) / dtMs) * 0.45
      lastY = e.clientY
      lastT = now
      if (Math.abs(dy) > 5) moved = true
      const visualY = clampSheetDragOffset(dy, sheetState, true)
      wmRouteCard.style.transform = `translate3d(0, ${visualY.toFixed(1)}px, 0)`
    }
    const endSheetDrag = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      const dy = e.clientY - startY
      const releaseVy = performance.now() - lastT > 80 ? 0 : vy
      activeId = null
      wmRouteCard.style.transition = isReduced() ? 'none' : ''
      wmRouteCard.style.transform = ''
      const res = resolveSheetSnap({
        state: sheetState,
        dy,
        vy: releaseVy,
        moved,
        hasDestination: Boolean(destination && route),
      })
      if (res.clearSelection) {
        if (destKey() === startDest) clearDestination()
      } else {
        setSheetState(res.snap)
      }
    }
    const cancelSheetDrag = (e: PointerEvent) => {
      if (activeId !== e.pointerId) return
      e.stopPropagation()
      activeId = null
      wmRouteCard.style.transition = isReduced() ? 'none' : ''
      wmRouteCard.style.transform = ''
    }
    for (const handle of [wmSheetGrab, wmRouteHead]) {
      handle.addEventListener('pointerdown', (e) => startSheetDrag(e, handle))
      handle.addEventListener('pointermove', moveSheetDrag)
      handle.addEventListener('pointerup', endSheetDrag)
      handle.addEventListener('pointercancel', cancelSheetDrag)
    }

    // Dismissed state "Quick Jump ⌃" pill: tap or swipe upward opens ~52% Half-Sheet.
    let pillId: number | null = null
    let pillStartY = 0
    let pillLastY = 0
    let pillLastT = 0
    let pillVy = 0
    let pillMoved = false
    wmQjPill.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return
      e.stopPropagation()
      pillId = e.pointerId
      pillStartY = pillLastY = e.clientY
      pillLastT = performance.now()
      pillVy = 0
      pillMoved = false
      wmQjPill.setPointerCapture?.(e.pointerId)
      wmQjPill.style.transition = 'none'
    })
    wmQjPill.addEventListener('pointermove', (e) => {
      if (pillId !== e.pointerId) return
      e.stopPropagation()
      const now = performance.now()
      const dy = e.clientY - pillStartY
      const dtMs = Math.max(4, now - pillLastT)
      pillVy = pillVy * 0.55 + ((e.clientY - pillLastY) / dtMs) * 0.45
      pillLastY = e.clientY
      pillLastT = now
      if (Math.abs(dy) > 5) pillMoved = true
      const pull = Math.min(0, dy)
      wmQjPill.style.transform = `translate3d(-50%, ${pull.toFixed(1)}px, 0)`
    })
    const endPillDrag = (e: PointerEvent) => {
      if (pillId !== e.pointerId) return
      e.stopPropagation()
      const dy = e.clientY - pillStartY
      pillId = null
      wmQjPill.style.transition = isReduced() ? 'none' : ''
      wmQjPill.style.transform = ''
      const res = resolveSheetSnap({ state: 'dismissed', dy, vy: pillVy, moved: pillMoved, hasDestination: false })
      if (res.snap === 'half') setSheetState('half')
    }
    wmQjPill.addEventListener('pointerup', endPillDrag)
    wmQjPill.addEventListener('pointercancel', (e) => {
      if (pillId !== e.pointerId) return
      e.stopPropagation()
      pillId = null
      wmQjPill.style.transition = isReduced() ? 'none' : ''
      wmQjPill.style.transform = ''
    })
    wmQjPill.addEventListener('click', (e) => {
      e.stopPropagation()
      if (!pillMoved) setSheetState('half')
    })
  }

  // Keyboard-Aware Mobile Search: hide bottom sheet & right control capsule when visualViewport shrinks on mobile search focus.
  const syncVirtualKeyboard = () => {
    const vv = window.visualViewport
    const vvH = vv ? vv.height : innerHeight
    const vvTop = vv ? vv.offsetTop : 0
    const focused = document.activeElement === wmSearchInput
    if (!focused || vvH > baseViewportH) baseViewportH = Math.max(innerHeight, vvH)
    const kbdOpen = isOpen && isVirtualKeyboardOpen({
      baseHeight: baseViewportH,
      viewportHeight: vvH,
      searchFocused: focused,
      mobileLayout: isMobileLayout(),
    })
    wmRoot.classList.toggle('kbd-open', kbdOpen)
    wmRoot.dataset.kbd = kbdOpen ? '1' : '0'
    if (kbdOpen) {
      wmRoot.style.setProperty('--wm-vv-h', `${Math.round(vvH)}px`)
      wmRoot.style.setProperty('--wm-vv-top', `${Math.round(vvTop)}px`)
    } else {
      wmRoot.style.removeProperty('--wm-vv-h')
      wmRoot.style.removeProperty('--wm-vv-top')
    }
  }
  window.visualViewport?.addEventListener('resize', syncVirtualKeyboard)
  window.visualViewport?.addEventListener('scroll', syncVirtualKeyboard)
  addEventListener('resize', () => {
    if (document.activeElement !== wmSearchInput) baseViewportH = Math.max(innerHeight, window.visualViewport?.height ?? innerHeight)
    syncVirtualKeyboard()
    syncSheetVisibility()
    updateSearchHereVisibility()
  }, { passive: true })

  // ── Apple Maps-style Quick POI Search & Category Suggestions ──
  const getSearchAnchor = (useMapCenter = false): { x: number; z: number } => {
    if (useMapCenter && wmCam.init) return { x: wmCam.cx, z: wmCam.cz }
    if (entrySession && entryTarget) return { x: entryTarget.x, z: entryTarget.z }
    const p = opts.player()
    if (Number.isFinite(p.x) && Number.isFinite(p.z) && map) {
      if (p.x >= map.x0 - 2000 && p.x <= map.x0 + map.spanX + 2000 && p.z >= map.z0 - 2000 && p.z <= map.z0 + map.spanZ + 2000) {
        return { x: p.x, z: p.z }
      }
    }
    return { x: wmCam.cx, z: wmCam.cz }
  }

  const getViewportWorldBounds = () => {
    const r = wmStage.getBoundingClientRect()
    const w = r.width || innerWidth, h = r.height || innerHeight
    const camNow = buildWmCamera()
    const corners = [
      unprojectToGround(camNow, 0, 0, w, h),
      unprojectToGround(camNow, w, 0, w, h),
      unprojectToGround(camNow, 0, h, w, h),
      unprojectToGround(camNow, w, h, w, h),
    ].filter((c): c is [number, number] => Boolean(c))
    if (corners.length < 2) {
      const s = wmCam.span * 1.25
      return { x0: wmCam.cx - s, x1: wmCam.cx + s, z0: wmCam.cz - s, z1: wmCam.cz + s }
    }
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity
    for (const [cx, cz] of corners) {
      if (cx < x0) x0 = cx; if (cx > x1) x1 = cx
      if (cz < z0) z0 = cz; if (cz > z1) z1 = cz
    }
    return { x0, x1, z0, z1 }
  }

  const updateSearchHereVisibility = () => {
    const ref = searchCamAnchor ?? searchAnchor
    const compactHeight = typeof innerHeight === 'number' && innerHeight <= 460
    if (!searchCommitted || !ref || !isOpen || compactHeight) {
      wmSearchHereBtn.hidden = true
      return
    }
    const moved = Math.hypot(wmCam.cx - ref.x, wmCam.cz - ref.z)
    wmSearchHereBtn.hidden = moved < Math.max(180, wmCam.span * 0.26)
  }

  const frameSearchResults = (items: readonly SearchResultItem[], anchor: { x: number; z: number }) => {
    if (!items.length) return
    // Frame the nearest cluster of up to 8 hits so pins spread nicely across the visible map!
    const sample = items.slice(0, Math.min(8, items.length))
    let x0 = anchor.x, x1 = anchor.x, z0 = anchor.z, z1 = anchor.z
    for (const it of sample) {
      if (it.poi.x < x0) x0 = it.poi.x
      if (it.poi.x > x1) x1 = it.poi.x
      if (it.poi.z < z0) z0 = it.poi.z
      if (it.poi.z > z1) z1 = it.poi.z
    }
    const sw = wmStage.clientWidth || innerWidth, sh = wmStage.clientHeight || innerHeight
    const aspect = Math.max(0.45, sw / Math.max(1, sh))
    const spanZ = Math.max(240, (z1 - z0) * 0.72 + 180)
    const spanX = Math.max(240, ((x1 - x0) * 0.72 + 180) / aspect)
    const span = clamp(Math.max(spanZ, spanX), 340, 1450)
    let cx = (x0 + x1) * 0.5
    const cz = (z0 + z1) * 0.5
    // On desktop/landscape, bias map center slightly left so pins sit cleanly to the right of the floating left search card!
    if (sw > 680 && Math.abs(wrapAngle(wmCam.tYaw)) < 0.35) {
      cx -= span * 0.24
    }
    wmCam.tCx = cx
    wmCam.tCz = cz
    wmCam.tSpan = span
    wmCam.vx = 0; wmCam.vz = 0
    clampTargetToMap()
  }

  const selectSearchPoi = (poi: SearchPoi, fromList = true) => {
    selectedSearchPoiId = poi.id
    const subtitleParts = [poi.categoryLabel]
    if (poi.address) subtitleParts.push(poi.address)
    else if (poi.neighborhood) subtitleParts.push(poi.neighborhood)
    recents = saveRecent({
      kind: 'poi',
      label: poi.name,
      subtitle: subtitleParts.join(' · '),
      query: poi.name,
      x: poi.x,
      z: poi.z,
      icon: poi.icon,
      color: poi.color,
    })
    if (entrySession) {
      selectEntrySpot({ x: poi.x, z: poi.z, name: poi.name, subtitle: subtitleParts.join(' · ') }, true)
    } else {
      setDestination(poi.x, poi.z, poi.name, {
        categoryId: poi.categoryId,
        categoryLabel: poi.categoryLabel,
        address: poi.address,
        neighborhood: poi.neighborhood,
        kind: poi.source,
        isGarage: poi.categoryId === 'garages',
        isDoorSmash: searchCategoryId === 'doorsmash' || poi.categoryId === 'doorsmash',
      })
      if (fromList) frameRouteOrPoint(poi.x, poi.z)
    }
    // On mobile (narrow portrait or compact landscape) or when picking an autocomplete suggestion,
    // collapse search cleanly so the routed sheet (`sheet="peek"`) and FAST TRAVEL CTA appear immediately.
    if (!searchCommitted || isMobileLayout()) {
      closeSearch(isMobileLayout())
    } else {
      // On desktop, keep the committed results list open beside the selected location card.
      wmRoot.classList.remove('search-tall')
      renderSearchList()
    }
    if (entrySession) wmVisitBtn.focus({ preventScroll: true })
  }

  const rebuildCategoryPills = () => {
    categoryPillsDirty = false
    const idx = getSearchIndex()
    const onShift = readShiftActive()
    lastRenderedShift = onShift
    wmCatStrip.replaceChildren()
    const appendPill = (cat: SearchCategory, extraClass?: string) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = extraClass ? `wm-cat-pill ${extraClass}` : 'wm-cat-pill'
      btn.dataset.cat = cat.id
      btn.setAttribute('role', 'listitem')
      const dot = document.createElement('span')
      dot.className = 'wm-cat-dot'
      dot.setAttribute('aria-hidden', 'true')
      dot.style.setProperty('--dot-col', cat.dotColor ?? cat.color)
      const ico = document.createElement('span')
      ico.className = 'wm-cat-ico'
      ico.innerHTML = iconSvg(cat.icon, 14)
      const lbl = document.createElement('span')
      lbl.textContent = cat.pillLabel ?? cat.label
      btn.append(dot, ico, lbl)
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        if (searchCommitted && searchCategoryId === cat.id) {
          closeSearch(true)
          return
        }
        runSearch(cat.label, { categoryId: cat.id, useMapCenter: false, frame: true })
      })
      wmCatStrip.append(btn)
    }
    // Dynamic DoorSmash filter chip: prepended ONLY while an active DoorSmash delivery shift is running (#1340).
    if (onShift && !entrySession) {
      const dsCat = getCategory('doorsmash')
      if (dsCat) appendPill(dsCat, 'wm-cat-doorsmash')
    }
    for (const cat of SEARCH_CATEGORIES) {
      if (!cat.pill) continue
      const count = idx.countForCategory(cat.id)
      // Once places are loaded (or on non-SF towns), hide empty categories so every pill always delivers real hits!
      if (map && count === 0) continue
      appendPill(cat)
    }
    syncCategoryPillStates()
  }

  const syncCategoryPillStates = () => {
    for (const b of wmCatStrip.querySelectorAll<HTMLButtonElement>('.wm-cat-pill')) {
      const on = searchCommitted && b.dataset.cat === searchCategoryId
      b.classList.toggle('on', on)
      b.setAttribute('aria-pressed', String(on))
    }
  }

  const makeListRow = (optsRow: {
    icon: Parameters<typeof iconSvg>[0]
    color: string
    name: string
    sub: string
    addr?: string
    dist?: string
    selected?: boolean
    highlighted?: boolean
    poiId?: string
    onClick: () => void
    onHover?: (on: boolean) => void
  }) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'wm-row'
    if (optsRow.selected) btn.classList.add('sel')
    if (optsRow.highlighted) btn.classList.add('hi')
    if (optsRow.poiId) btn.dataset.poiId = optsRow.poiId
    btn.setAttribute('role', 'option')
    btn.setAttribute('aria-selected', String(Boolean(optsRow.selected)))

    const ico = document.createElement('span')
    ico.className = 'wm-row-ico'
    ico.innerHTML = iconSvg(optsRow.icon, 14)

    const info = document.createElement('span')
    info.className = 'wm-row-info'
    const nm = document.createElement('span')
    nm.className = 'wm-row-name'
    nm.textContent = optsRow.name
    const sub = document.createElement('span')
    sub.className = 'wm-row-sub'
    sub.textContent = optsRow.sub
    info.append(nm, sub)
    if (optsRow.addr) {
      const ad = document.createElement('span')
      ad.className = 'wm-row-addr'
      ad.textContent = optsRow.addr
      info.append(ad)
    }
    btn.append(ico, info)
    if (optsRow.dist) {
      const ds = document.createElement('span')
      ds.className = 'wm-row-dist'
      ds.textContent = optsRow.dist
      btn.append(ds)
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      optsRow.onClick()
    })
    if (optsRow.onHover) {
      btn.addEventListener('pointerenter', () => optsRow.onHover!(true))
      btn.addEventListener('pointerleave', () => optsRow.onHover!(false))
    }
    return btn
  }

  const renderSearchList = () => {
    wmSearchScroll.replaceChildren()
    if (!searchOpen && !searchCommitted) return

    const anchor = searchAnchor ?? getSearchAnchor(false)

    // 1. Committed results view (e.g. "Barbershops" or submitted "hi way burger")
    if (searchCommitted) {
      wmFilterBar.hidden = false
      wmFilterNear.classList.toggle('on', !searchInViewOnly)
      wmFilterView.classList.toggle('on', searchInViewOnly)
      wmFilterNear.setAttribute('aria-pressed', String(!searchInViewOnly))
      wmFilterView.setAttribute('aria-pressed', String(searchInViewOnly))
      wmFilterCount.textContent = searchTotal === 1 ? '1 place' : `${searchTotal} places`

      if (searchResults.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'wm-empty'
        const msg = document.createElement('div')
        msg.textContent = searchInViewOnly ? 'No matching places in this map view.' : `No places found for “${searchQuery}”.`
        empty.append(msg)
        if (searchInViewOnly) {
          const resetBtn = document.createElement('button')
          resetBtn.type = 'button'
          resetBtn.className = 'wm-empty-btn'
          resetBtn.textContent = 'Search all of San Francisco'
          resetBtn.addEventListener('click', (e) => {
            e.stopPropagation()
            searchInViewOnly = false
            runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: false, frame: true })
          })
          empty.append(resetBtn)
        }
        wmSearchScroll.append(empty)
        return
      }

      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      const shown = searchResults.slice(0, 60)
      for (let i = 0; i < shown.length; i++) {
        const item = shown[i]
        const p = item.poi
        const subParts = [p.categoryLabel]
        if (p.neighborhood) subParts.push(p.neighborhood)
        const cleanAddr = p.address && p.address.toLowerCase() !== p.neighborhood.toLowerCase() ? p.address : undefined
        grp.append(
          makeListRow({
            icon: p.icon,
            color: p.color,
            name: p.name,
            sub: subParts.join(' · '),
            addr: cleanAddr,
            dist: formatDistance(item.distM),
            selected: selectedSearchPoiId === p.id,
            highlighted: activeRowIndex === i || hoveredSearchPoiId === p.id,
            poiId: p.id,
            onClick: () => selectSearchPoi(p, true),
            onHover: (on) => { hoveredSearchPoiId = on ? p.id : (hoveredSearchPoiId === p.id ? null : hoveredSearchPoiId) },
          }),
        )
      }
      wmSearchScroll.append(grp)
      return
    }

    // 2. Live autocomplete while typing
    wmFilterBar.hidden = true
    const q = searchQuery.trim()
    if (q.length > 0) {
      searchSuggestions = getSearchIndex().suggest(q, anchor.x, anchor.z, 9)
      if (searchSuggestions.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'wm-empty'
        empty.textContent = `No matches for “${q}”. Try a category like Barbershop, Coffee, or Park.`
        wmSearchScroll.append(empty)
        return
      }
      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      for (let i = 0; i < searchSuggestions.length; i++) {
        const sug = searchSuggestions[i]
        if (sug.kind === 'category' && sug.category) {
          const cat = sug.category
          grp.append(
            makeListRow({
              icon: cat.icon,
              color: cat.color,
              name: cat.label,
              sub: `Search Nearby · ${sug.categoryCount ?? 0} places`,
              highlighted: activeRowIndex === i,
              onClick: () => runSearch(cat.label, { categoryId: cat.id, useMapCenter: false, frame: true }),
            }),
          )
        } else if (sug.kind === 'poi' && sug.poi) {
          const p = sug.poi
          const subParts = [p.categoryLabel]
          if (p.neighborhood) subParts.push(p.neighborhood)
          const cleanAddr = p.address && p.address.toLowerCase() !== p.neighborhood.toLowerCase() ? p.address : undefined
          grp.append(
            makeListRow({
              icon: p.icon,
              color: p.color,
              name: p.name,
              sub: subParts.join(' · '),
              addr: cleanAddr,
              dist: sug.distM !== undefined ? formatDistance(sug.distM) : undefined,
              highlighted: activeRowIndex === i || hoveredSearchPoiId === p.id,
              poiId: p.id,
              onClick: () => selectSearchPoi(p, true),
              onHover: (on) => { hoveredSearchPoiId = on ? p.id : (hoveredSearchPoiId === p.id ? null : hoveredSearchPoiId) },
            }),
          )
        }
      }
      wmSearchScroll.append(grp)
      return
    }

    // 3. Empty focused sheet: Recents + Suggested Places nearby (Apple Maps IMG_6798 & IMG_6799)
    searchSuggestions = []
    if (recents.length > 0) {
      const head = document.createElement('div')
      head.className = 'wm-sec-head'
      const title = document.createElement('span')
      title.className = 'wm-sec-title'
      title.textContent = 'Recents'
      const clr = document.createElement('button')
      clr.type = 'button'
      clr.className = 'wm-sec-action'
      clr.textContent = 'Clear'
      clr.addEventListener('click', (e) => {
        e.stopPropagation()
        clearRecents()
        recents = []
        renderSearchList()
      })
      head.append(title, clr)
      wmSearchScroll.append(head)

      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      for (const rec of recents) {
        grp.append(
          makeListRow({
            icon: rec.icon,
            color: rec.color,
            name: rec.label,
            sub: rec.subtitle,
            onClick: () => {
              if (rec.kind === 'category' && rec.categoryId) {
                runSearch(rec.label, { categoryId: rec.categoryId, useMapCenter: false, frame: true })
              } else if (rec.kind === 'poi' && typeof rec.x === 'number' && typeof rec.z === 'number') {
                const match = getSearchIndex().pois.find((p) => p.name === rec.label && Math.hypot(p.x - rec.x!, p.z - rec.z!) < 15)
                if (match) {
                  selectSearchPoi(match, true)
                } else {
                  if (entrySession) selectEntrySpot({ x: rec.x, z: rec.z, name: rec.label, subtitle: rec.subtitle }, true)
                  else { setDestination(rec.x, rec.z, rec.label); frameRouteOrPoint(rec.x, rec.z) }
                  closeSearch(isMobileLayout())
                }
              } else {
                runSearch(rec.query, { useMapCenter: false, frame: true })
              }
            },
          }),
        )
      }
      wmSearchScroll.append(grp)
    }

    const nearby = getSearchIndex().suggestedNearby(anchor.x, anchor.z, 6)
    if (nearby.length > 0) {
      const head = document.createElement('div')
      head.className = 'wm-sec-head'
      const title = document.createElement('span')
      title.className = 'wm-sec-title'
      title.textContent = 'Suggested Places'
      head.append(title)
      wmSearchScroll.append(head)

      const grp = document.createElement('div')
      grp.className = 'wm-list-group'
      for (const item of nearby) {
        const p = item.poi
        const subParts = [p.categoryLabel]
        if (p.neighborhood) subParts.push(p.neighborhood)
        const cleanAddr = p.address && p.address.toLowerCase() !== p.neighborhood.toLowerCase() ? p.address : undefined
        grp.append(
          makeListRow({
            icon: p.icon,
            color: p.color,
            name: p.name,
            sub: subParts.join(' · '),
            addr: cleanAddr,
            dist: formatDistance(item.distM),
            poiId: p.id,
            onClick: () => selectSearchPoi(p, true),
            onHover: (on) => { hoveredSearchPoiId = on ? p.id : (hoveredSearchPoiId === p.id ? null : hoveredSearchPoiId) },
          }),
        )
      }
      wmSearchScroll.append(grp)
    }
  }

  const syncSearchUi = () => {
    const active = searchOpen || searchCommitted
    const hasText = wmSearchInput.value.length > 0
    wmRoot.classList.toggle('search-open', active)
    wmRoot.classList.toggle('search-results', searchCommitted)
    wmSearchCard.classList.toggle('open', active)
    wmSearchCard.classList.toggle('has-text', hasText)
    wmSearchClear.hidden = !active && !hasText
    wmSearchClear.setAttribute('aria-label', hasText ? 'Clear search' : 'Close search')
    wmSearchBody.hidden = !active
    // Show category pills when idle or typing/empty; tuck them while browsing committed results (like Apple Maps IMG_6797)
    wmCatStrip.hidden = searchCommitted
    if (active) wmHoverPill.hidden = true
    syncCategoryPillStates()
    updateSearchHereVisibility()
    syncSheetVisibility()
    syncVirtualKeyboard()
    if (active) renderSearchList()
  }

  const runSearch = (
    query: string,
    options: { categoryId?: string | null; useMapCenter?: boolean; frame?: boolean } = {},
  ) => {
    const q = query.trim()
    const anchor = getSearchAnchor(Boolean(options.useMapCenter))
    searchAnchor = anchor
    const bounds = searchInViewOnly ? getViewportWorldBounds() : null
    const res = getSearchIndex().search({
      query: q,
      categoryId: options.categoryId ?? null,
      anchorX: anchor.x,
      anchorZ: anchor.z,
      bounds,
      limit: 220,
    })
    let items = res.items
    let total = res.total
    const resolvedId = options.categoryId ?? res.resolvedCategory?.id ?? null
    if (resolvedId === 'doorsmash' && waypoints.length > 0) {
      // Prepend active DoorSmash pickup & drop-off stops ahead of general SF pickup surge hotspots.
      const stopItems: SearchResultItem[] = waypoints.map((st, idx) => ({
        poi: {
          id: `ds:stop:${st.id || idx}`,
          name: st.name,
          x: st.x,
          z: st.z,
          categoryId: 'doorsmash',
          categoryLabel: st.kind === 'dropoff' ? 'Drop-off Zone' : st.kind === 'shop' ? 'Supermarket Pickup' : 'Pickup Restaurant',
          rawCategory: st.kind ?? 'pickup',
          address: st.subtitle ?? '',
          neighborhood: getSearchIndex().nearestNeighborhood(st.x, st.z),
          tagline: 'ACTIVE DOORSMASH SHIFT',
          source: 'shop',
          color: st.kind === 'dropoff' ? BAYOS_MAP_TOKENS.green : BAYOS_MAP_TOKENS.accent,
          icon: 'bag',
          priority: 30,
          nameNorm: st.name.toLowerCase(),
          hayNorm: st.name.toLowerCase(),
        },
        distM: Math.hypot(st.x - anchor.x, st.z - anchor.z),
        score: 2000 - idx,
      }))
      items = [...stopItems, ...items]
      total += stopItems.length
    }
    searchQuery = q || res.resolvedCategory?.label || ''
    wmSearchInput.value = searchQuery
    searchCategoryId = resolvedId
    searchResults = items
    searchTotal = total
    searchCommitted = true
    searchOpen = true
    activeRowIndex = -1
    wmRoot.classList.remove('search-tall')

    // Save to recents
    if (searchCategoryId) {
      const cat = getCategory(searchCategoryId)
      if (cat) {
        recents = saveRecent({
          kind: 'category',
          label: cat.label,
          subtitle: map?.title || 'San Francisco',
          query: cat.label,
          categoryId: cat.id,
          icon: cat.icon,
          color: cat.color,
        })
      }
    } else if (searchQuery.length >= 2) {
      recents = saveRecent({
        kind: 'query',
        label: searchQuery,
        subtitle: `${searchTotal} place${searchTotal === 1 ? '' : 's'} · ${map?.title || 'San Francisco'}`,
        query: searchQuery,
        icon: 'pin',
        color: '#202833',
      })
    }

    if (options.frame && items.length > 0) {
      frameSearchResults(items, anchor)
      searchCamAnchor = { x: wmCam.tCx, z: wmCam.tCz }
    } else {
      searchCamAnchor = { x: wmCam.cx, z: wmCam.cz }
    }
    wmSearchInput.blur()
    syncSearchUi()
  }

  const closeSearch = (clearResults = true, fromSearchUi = false) => {
    const restorePlayFocus = isOpen && entrySession && (fromSearchUi || wmSearchCard.contains(document.activeElement))
    searchOpen = false
    wmRoot.classList.remove('search-tall')
    wmSearchInput.blur()
    if (clearResults) {
      searchCommitted = false
      searchQuery = ''
      wmSearchInput.value = ''
      searchCategoryId = null
      searchInViewOnly = false
      searchResults = []
      searchTotal = 0
      searchSuggestions = []
      searchAnchor = null
      searchCamAnchor = null
      selectedSearchPoiId = null
      hoveredSearchPoiId = null
      renderedClusters = []
      hoveredCluster = null
      activeRowIndex = -1
    }
    syncSearchUi()
    if (restorePlayFocus) wmVisitBtn.focus({ preventScroll: true })
  }

  const focusSearch = () => {
    searchOpen = true
    if (!searchCommitted) {
      searchAnchor = getSearchAnchor(false)
    }
    syncSearchUi()
    wmSearchInput.focus()
    wmSearchInput.select()
  }

  // Stop map pan/zoom events from leaking through the floating map UI chrome
  for (const ev of ['pointerdown', 'pointermove', 'wheel'] as const) {
    wmSearchCard.addEventListener(ev, (e) => e.stopPropagation())
    wmRouteCard.addEventListener(ev, (e) => e.stopPropagation())
    wmSearchHereBtn.addEventListener(ev, (e) => e.stopPropagation())
    wmQjPill.addEventListener(ev, (e) => e.stopPropagation())
  }
  wmSearchInput.addEventListener('focus', () => {
    if (!searchOpen) {
      searchOpen = true
      if (!searchCommitted) searchAnchor = getSearchAnchor(false)
      syncSearchUi()
    } else {
      syncVirtualKeyboard()
    }
  })
  wmSearchInput.addEventListener('blur', () => {
    syncVirtualKeyboard()
  })
  wmSearchInput.addEventListener('input', () => {
    searchQuery = wmSearchInput.value
    searchCommitted = false
    searchCategoryId = null
    searchResults = []
    searchTotal = 0
    renderedClusters = []
    searchOpen = true
    activeRowIndex = -1
    searchAnchor = getSearchAnchor(false)
    syncSearchUi()
  })
  wmSearchInput.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.code === 'Escape') {
      e.preventDefault()
      closeSearch(true)
      return
    }
    if (e.code === 'ArrowDown' || e.code === 'ArrowUp') {
      const count = searchCommitted ? Math.min(60, searchResults.length) : searchSuggestions.length
      if (count > 0) {
        e.preventDefault()
        const delta = e.code === 'ArrowDown' ? 1 : -1
        activeRowIndex = activeRowIndex < 0 ? (delta > 0 ? 0 : count - 1) : (activeRowIndex + delta + count) % count
        renderSearchList()
        const rows = wmSearchScroll.querySelectorAll<HTMLElement>('.wm-row')
        rows[activeRowIndex]?.scrollIntoView({ block: 'nearest' })
      }
      return
    }
    if (e.code === 'Enter' || e.code === 'NumpadEnter') {
      e.preventDefault()
      if (!searchCommitted && activeRowIndex >= 0 && activeRowIndex < searchSuggestions.length) {
        const sug = searchSuggestions[activeRowIndex]
        if (sug.kind === 'category' && sug.category) {
          runSearch(sug.category.label, { categoryId: sug.category.id, useMapCenter: false, frame: true })
        } else if (sug.kind === 'poi' && sug.poi) {
          selectSearchPoi(sug.poi, true)
        }
        return
      }
      if (searchCommitted && activeRowIndex >= 0 && activeRowIndex < searchResults.length) {
        selectSearchPoi(searchResults[activeRowIndex].poi, true)
        return
      }
      const q = wmSearchInput.value.trim()
      if (q) runSearch(q, { useMapCenter: false, frame: true })
    }
  })
  wmSearchClear.addEventListener('click', (e) => {
    e.stopPropagation()
    closeSearch(true, true)
  })
  wmFilterNear.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!searchInViewOnly) return
    searchInViewOnly = false
    runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: false, frame: false })
  })
  wmFilterView.addEventListener('click', (e) => {
    e.stopPropagation()
    if (searchInViewOnly) return
    searchInViewOnly = true
    runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: true, frame: false })
  })
  wmSearchHereBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: true, frame: false })
  })
  rebuildCategoryPills()

  // ── Fullscreen Interactive Pan / Zoom / Tilt / Pinch / Click-to-Navigate ──
  const buildWmCamera = (): MapCamera => {
    const p = opts.player()
    const pin = entrySession ? entryTarget : destination
    return {
      cx: wmCam.cx,
      cz: wmCam.cz,
      yaw: wmCam.yaw,
      tilt: wmCam.tilt,
      span: wmCam.span,
      style: 1,
      extrude: wmCam.extrude,
      targetOffsetY: 0,
      playerX: p.x,
      playerZ: p.z,
      // On the BayOS fullscreen map, draw the glowing Golden Gate Vermilion GPS route & chevrons on the crisp 2D overlay
      // canvas (`drawFullscreenOverlay`), suppressing the GPU shader's legacy neon-pink ribbon and beacon cleanly.
      routeAlong: 1e9,
      routeFadeLen: 0,
      time,
      destActive: false,
      destX: pin?.x ?? 0,
      destZ: pin?.z ?? 0,
      night: clamp(1 - opts.day(), 0, 1),
    }
  }

  const activePointers = new Map<number, { x: number; y: number }>()
  let drag: {
    id: number
    startX: number
    startY: number
    lastX: number
    lastY: number
    lastT: number
    moved: boolean
    orbit: boolean
  } | null = null
  let pinch: { dist: number; cx: number; cy: number; span0: number } | null = null

  const handleMapClick = (clientX: number, clientY: number) => {
    if (!map) return
    const r = wmStage.getBoundingClientRect()
    const px = clientX - r.left, py = clientY - r.top
    // Click on rotated compass rose snaps North-up cleanly!
    if (northBtnPos && Math.hypot(px - northBtnPos.x, py - northBtnPos.y) <= northBtnPos.r + 6) {
      wmCam.tYaw = 0
      return
    }
    // If search panel is open without committed results (just browsing recents/suggested), tapping map stage collapses it cleanly.
    if (searchOpen && !searchCommitted && wmSearchInput.value.trim() === '') {
      closeSearch(false)
    }
    // Check if user clicked an active search result pin or cluster badge first!
    if (renderedClusters.length > 0) {
      let bestCl: PinClusterItem | null = null, bestD = 24
      for (const cl of renderedClusters) {
        const d = Math.hypot(cl.x - px, cl.y - py)
        if (d < bestD) { bestD = d; bestCl = cl }
      }
      if (bestCl) {
        if (bestCl.kind === 'cluster') {
          wmCam.tCx = bestCl.cx
          wmCam.tCz = bestCl.cz
          wmCam.tSpan = clamp(wmCam.span * 0.42, 130, 850)
          wmCam.vx = 0; wmCam.vz = 0
          clampTargetToMap()
        } else {
          selectSearchPoi(bestCl.lead.poi, false)
        }
        return
      }
    }
    // Check if user clicked near a rendered Garage / Store marker pin (24 px hit radius) for instant auto-routing!
    if (!entrySession && projectedMarkers.length > 0) {
      let pickedMarker: MapMarker | null = null, bestMd = 24
      for (const pm of projectedMarkers) {
        const d = Math.hypot(pm.x - px, pm.y - py)
        if (d < bestMd) { bestMd = d; pickedMarker = pm.marker }
      }
      if (pickedMarker) {
        const idx = getSearchIndex()
        const matched = idx.pois.find((poi) => poi.name === pickedMarker!.name && Math.hypot(poi.x - pickedMarker!.x, poi.z - pickedMarker!.z) < 40)
        const store = pickedMarker.kind === 'store'
        setDestination(pickedMarker.x, pickedMarker.z, pickedMarker.name, {
          categoryId: store ? matched?.categoryId : 'garages',
          categoryLabel: store ? 'Auto Store' : 'Body Shop & Respray',
          address: matched?.address ?? '',
          neighborhood: matched?.neighborhood ?? idx.nearestNeighborhood(pickedMarker.x, pickedMarker.z),
          isGarage: !store,
        })
        return
      }
    }
    // Check if user clicked near a rendered landmark pin (24 px hit radius) for crisp landmark snapping!
    let pickedPlace: MapPlace | null = null, bestD = 24
    for (const pp of projectedPlaces) {
      const d = Math.hypot(pp.x - px, pp.y - py)
      if (d < bestD) { bestD = d; pickedPlace = pp.place }
    }
    if (pickedPlace) {
      if (entrySession) {
        selectEntrySpot({ x: pickedPlace.x, z: pickedPlace.z, name: pickedPlace.name })
      } else {
        setDestination(pickedPlace.x, pickedPlace.z, pickedPlace.name, {
          kind: pickedPlace.kind,
          categoryId: pickedPlace.kind === 'park' ? 'parks' : pickedPlace.kind === 'hospital' ? 'hospitals' : 'landmarks',
          neighborhood: nearestHood(pickedPlace.x, pickedPlace.z) ?? 'San Francisco',
        })
      }
      return
    }
    // If clicking right on the active destination pin (within 18 px), toggle-clear it cleanly (in-game GPS only).
    if (!entrySession && destination && lastWmVP) {
      const dp = projectMapPoint(lastWmVP, destination.x, 1, destination.z, r.width, r.height)
      if (dp && Math.hypot(dp[0] - px, dp[1] - py) < 18) {
        clearDestination()
        return
      }
    }
    const ground = unprojectToGround(buildWmCamera(), px, py, r.width, r.height)
    if (!ground) return
    const [wx, wz] = ground
    // Clamp clicks inside the map area + slight shore margin.
    const cx = clamp(wx, map.x0, map.x0 + map.spanX)
    const cz = clamp(wz, map.z0, map.z0 + map.spanZ)
    if (entrySession) {
      const snap = snapToRoad(map, cx, cz, 120)
      const label = snap?.street || describeSpot(map, cx, cz)
      const sub = snap?.street ? describeSpot(map, cx, cz) : 'Custom starting spot'
      selectEntrySpot({ x: cx, z: cz, name: label, subtitle: sub !== label ? sub : 'Custom starting spot' })
    } else {
      setDestination(cx, cz)
    }
  }

  wmStage.addEventListener('contextmenu', (e) => e.preventDefault())

  wmStage.addEventListener('pointerdown', (e) => {
    e.stopPropagation()
    wmStage.setPointerCapture(e.pointerId)
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (activePointers.size === 2) {
      const [a, b] = [...activePointers.values()]
      pinch = { dist: Math.hypot(b.x - a.x, b.y - a.y) || 1, cx: (a.x + b.x) * 0.5, cy: (a.y + b.y) * 0.5, span0: wmCam.tSpan }
      drag = null
      wmCam.vx = 0; wmCam.vz = 0
      return
    }
    if (activePointers.size === 1) {
      const orbit = e.button === 2 || e.shiftKey
      drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, lastT: performance.now(), moved: false, orbit }
      wmCam.vx = 0; wmCam.vz = 0
    }
  })

  wmStage.addEventListener('pointermove', (e) => {
    e.stopPropagation()
    if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })

    // Two-finger pinch zoom & pan on touchscreens.
    if (pinch && activePointers.size === 2) {
      const [a, b] = [...activePointers.values()]
      const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1
      const cx = (a.x + b.x) * 0.5, cy = (a.y + b.y) * 0.5
      const r = wmStage.getBoundingClientRect()
      const ratio = pinch.dist / dist
      wmCam.tSpan = pinch.span0 * ratio
      const mPerPx = (wmCam.tSpan * 2) / Math.max(1, r.height)
      const dx = cx - pinch.cx, dy = cy - pinch.cy
      const cosY = Math.cos(wmCam.yaw), sinY = Math.sin(wmCam.yaw)
      wmCam.tCx -= (dx * cosY - dy * sinY) * mPerPx
      wmCam.tCz -= (dx * sinY + dy * cosY) * mPerPx
      pinch.cx = cx; pinch.cy = cy
      clampTargetToMap()
      return
    }

    if (drag && drag.id === e.pointerId) {
      const dx = e.clientX - drag.lastX, dy = e.clientY - drag.lastY
      if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 6) {
        drag.moved = true
        wmStage.classList.add('dragging')
      }
      if (drag.moved) {
        if (drag.orbit) {
          wmCam.tYaw = wrapAngle(wmCam.tYaw + dx * 0.006)
          wmCam.tTilt = clamp(wmCam.tTilt - dy * 0.005, 0.002, 1.02)
          wmCam.tExtrude = wmCam.tTilt > 0.14 ? clamp((wmCam.tTilt - 0.1) / 0.55, 0.08, 1.0) : 0.07
          const is3d = wmCam.tTilt > 0.25
          if ((is3d ? '3d' : '2d') !== viewMode) {
            viewMode = is3d ? '3d' : '2d'
            wmBtn2d.classList.toggle('on', !is3d); wmBtn3d.classList.toggle('on', is3d)
          }
        } else {
          const r = wmStage.getBoundingClientRect()
          // Exact ground-plane drag: project previous & current cursor positions onto y=0 for 1:1 grab even in 3D!
          const camNow = buildWmCamera()
          const g0 = unprojectToGround(camNow, drag.lastX - r.left, drag.lastY - r.top, r.width, r.height)
          const g1 = unprojectToGround(camNow, e.clientX - r.left, e.clientY - r.top, r.width, r.height)
          const now = performance.now()
          const dtDrag = Math.max(0.008, (now - drag.lastT) / 1000)
          if (g0 && g1) {
            const moveX = clamp(g0[0] - g1[0], -wmCam.span * 1.2, wmCam.span * 1.2)
            const moveZ = clamp(g0[1] - g1[1], -wmCam.span * 1.2, wmCam.span * 1.2)
            wmCam.tCx += moveX; wmCam.tCz += moveZ
            wmCam.cx += moveX; wmCam.cz += moveZ
            wmCam.vx = wmCam.vx * 0.55 + (moveX / dtDrag) * 0.45
            wmCam.vz = wmCam.vz * 0.55 + (moveZ / dtDrag) * 0.45
          }
          drag.lastT = now
          clampTargetToMap()
        }
      }
      drag.lastX = e.clientX; drag.lastY = e.clientY
      return
    }

    // Hover feedback (throttled to ~20 Hz): highlight search pins/clusters or landmarks and show subtle hover pill.
    if (e.pointerType === 'mouse' && map && performance.now() - lastHoverAt > 45) {
      lastHoverAt = performance.now()
      const r = wmStage.getBoundingClientRect()
      const px = e.clientX - r.left, py = e.clientY - r.top
      let hitCl: PinClusterItem | null = null, bestCl = 22
      for (const cl of renderedClusters) {
        const d = Math.hypot(cl.x - px, cl.y - py)
        if (d < bestCl) { bestCl = d; hitCl = cl }
      }
      hoveredCluster = hitCl
      if (hitCl) {
        hoveredPlace = null
        hoveredSearchPoiId = hitCl.kind === 'single' ? hitCl.lead.poi.id : null
        wmStage.style.cursor = 'pointer'
        hoveredText = hitCl.kind === 'cluster'
          ? `${hitCl.lead.poi.name} +${hitCl.count - 1} more · Click to zoom in`
          : `${hitCl.lead.poi.name} · ${hitCl.lead.poi.categoryLabel}`
      } else {
        hoveredSearchPoiId = null
        let hit: MapPlace | null = null, best = 24
        for (const pp of projectedPlaces) {
          const d = Math.hypot(pp.x - px, pp.y - py)
          if (d < best) { best = d; hit = pp.place }
        }
        hoveredPlace = hit
        if (hit) {
          wmStage.style.cursor = 'pointer'
          hoveredText = entrySession ? hit.name : `${hit.name} · Click to route`
        } else {
          const g = unprojectToGround(buildWmCamera(), px, py, r.width, r.height)
          if (g && g[0] >= map.x0 && g[0] <= map.x0 + map.spanX && g[1] >= map.z0 && g[1] <= map.z0 + map.spanZ) {
            const snap = entrySession
              ? snapToRoad(map, g[0], g[1], 90)
              : (() => { const p = opts.player(); return snapTargetRoad(map, p.x, p.z, g[0], g[1], 90) })()
            wmStage.style.cursor = snap || !entrySession ? 'pointer' : ''
            hoveredText = snap?.street
              ? (entrySession ? snap.street : `${snap.street} · Click to set waypoint`)
              : (entrySession ? '' : describeSpot(map, g[0], g[1]))
          } else {
            wmStage.style.cursor = ''
            hoveredText = ''
          }
        }
      }
      if (hoveredText && !searchOpen && !searchCommitted) {
        wmHoverPill.textContent = hoveredText
        wmHoverPill.hidden = false
      } else {
        wmHoverPill.hidden = true
      }
    }
  })

  const endPointer = (e: PointerEvent) => {
    activePointers.delete(e.pointerId)
    if (activePointers.size < 2) pinch = null
    if (drag && drag.id === e.pointerId) {
      const wasMoved = drag.moved, wasOrbit = drag.orbit
      drag = null
      wmStage.classList.remove('dragging')
      if (!wasMoved && !wasOrbit && e.button === 0) handleMapClick(e.clientX, e.clientY)
      else if (!wasMoved && e.button === 2 && destination) clearDestination()
    }
  }
  wmStage.addEventListener('pointerup', endPointer)
  wmStage.addEventListener('pointercancel', endPointer)

  wmStage.addEventListener('wheel', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const r = wmStage.getBoundingClientRect()
    const px = e.clientX - r.left, py = e.clientY - r.top
    const camBefore = buildWmCamera()
    const before = unprojectToGround(camBefore, px, py, r.width, r.height)
    const factor = Math.pow(1.0018, clamp(e.deltaY, -240, 240))
    const nextSpan = clamp(wmCam.tSpan * factor, 110, Math.max(1800, map ? Math.max(map.spanX, map.spanZ) * 0.65 : 4000))
    wmCam.tSpan = nextSpan
    if (before) {
      const camAfter: MapCamera = { ...camBefore, span: nextSpan }
      const after = unprojectToGround(camAfter, px, py, r.width, r.height)
      if (after) {
        wmCam.tCx += before[0] - after[0]
        wmCam.tCz += before[1] - after[1]
      }
    }
    clampTargetToMap()
  }, { passive: false })

  // ── 2D Overlay Drawing: GTA VI Minimap ──
  let carPlayDocked = false
  const setCarPlayDocked = (docked: boolean) => {
    const next = !!docked
    if (carPlayDocked === next) return
    carPlayDocked = next
    mmRoot.classList.toggle('carplay-docked', next)
    html.classList.toggle('carplay-docked', next)
  }
  const glyphs = glyphSprites()
  const drawMinimapOverlay = (vp: Float32Array, cam: MapCamera, playerYaw: number, speedGlow: number, driftGlow: number, cssWArg?: number, cssHArg?: number) => {
    const cssW = cssWArg ?? (mmClip.clientWidth || (carPlayDocked ? 244 : 0))
    const cssH = cssHArg ?? (mmClip.clientHeight || (carPlayDocked ? 150 : 0))
    if (cssW < 10 || cssH < 10) return
    const pad = cssW < 130 ? 5 : 6
    const ovW = cssW + pad * 2, ovH = cssH + pad * 2
    // Backing pixels follow the HUD zoom too (#1184): clientWidth is in the minimap's own unzoomed px.
    const dpr = Math.min(2.5, (devicePixelRatio || 1) * hudZoom(mmRoot))
    const pw = Math.round(ovW * dpr), ph = Math.round(ovH * dpr)
    if (mmOv.width !== pw || mmOv.height !== ph) { mmOv.width = pw; mmOv.height = ph }

    const ctx = mmCtx
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, mmOv.width, mmOv.height)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const radius = cssW < 130 ? 6 : 7
    const [nx0, ny0] = rayOnRoundedRect(cssW * 0.5, cssH * 0.5, -Math.sin(cam.yaw), -Math.cos(cam.yaw), cssW, cssH, radius)
    const nr = cssW < 130 ? 5.8 : 6.8
    const inset = nr + 1.5
    const nx = clamp(nx0, inset, cssW - inset), ny = clamp(ny0, inset, cssH - inset)
    if (opts.layer) {
      const a = projectMapPoint(vp, cam.playerX, 0, cam.playerZ, cssW, cssH), b = projectMapPoint(vp, cam.playerX + 10, 0, cam.playerZ, cssW, cssH)
      const pxPerMetre = a && b ? Math.hypot(b[0] - a[0], b[1] - a[1]) / 10 : 1
      const clipR = cssW < 130 ? 3.5 : 4
      ctx.save()
      ctx.translate(pad, pad)
      ctx.beginPath()
      ctx.roundRect(0, 0, cssW, cssH, clipR)
      ctx.clip()
      try {
        opts.layer(ctx, {
          project: (x, z) => projectMapPoint(vp, x, 1, z, cssW, cssH), pxPerMetre, bounds: null,
          width: cssW, height: cssH, yaw: cam.yaw,
          northX: nx, northY: ny,
          label(text, x, y) {
            const font = 'bold 10px system-ui, sans-serif'
            if (!glyphs.draw(ctx, text, font, '#f4f1ea', x + pad, y + pad, dpr)) {
              ctx.font = font
              ctx.fillStyle = '#f4f1ea'
              ctx.textAlign = 'center'
              ctx.textBaseline = 'middle'
              ctx.fillText(text, x, y)
            }
          },
        })
      } catch (e) { console.warn('minimap layer failed', e) }
      ctx.restore()
    }
    const marked = opts.markers?.()
    if (marked?.length) drawMarkers(ctx, marked, (x, z) => projectMapPoint(vp, x, 1, z, cssW, cssH), cssW, cssH, cssW < 130 ? 7 : 8.5, true, false)
    const pProj = projectMapPoint(vp, cam.playerX, 0.8, cam.playerZ, cssW, cssH)
    const px = pProj ? clamp(pProj[0], 14, cssW - 14) : cssW * 0.5
    const py = pProj ? clamp(pProj[1], 14, cssH - 14) : cssH * 0.68

    const navPill = !carPlayDocked && destination && route ? (() => {
      const rem = progress ? progress.remainingM : route.totalM
      const distStr = formatDistance(rem)
      const sub = cssW >= 156 ? (destination.name.length > 16 ? `${destination.name.slice(0, 15)}…` : destination.name) : ''
      const mainFont = `700 ${cssW < 130 ? 10 : 11.5}px ui-monospace, SFMono-Regular, Menlo, monospace`
      const subFont = '500 9.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
      ctx.font = mainFont
      const mainW = ctx.measureText(distStr).width
      let subW = 0
      if (sub) {
        ctx.font = subFont
        subW = ctx.measureText(sub).width
      }
      const x = 5, y = 5
      const w = Math.min(cssW - 10, Math.max(mainW, subW) + 12)
      const h = sub ? 31 : 19
      return { distStr, sub, mainFont, subFont, x, y, w, h }
    })() : null

    // 1. Active destination: in-frame pin OR terracotta border pip gliding smoothly around the bezel rim.
    if (destination) {
      const dProj = projectMapPoint(vp, destination.x, 1.0, destination.z, cssW, cssH)
      const inFrame = dProj && dProj[0] > 8 && dProj[0] < cssW - 8 && dProj[1] > 8 && dProj[1] < cssH - 8
      if (inFrame && dProj) {
        const dx = dProj[0] + pad, dy = dProj[1] + pad
        const pulse = (time * 1.1) % 1
        ctx.save()
        if (!reducedMotion.matches && html.dataset.vxMotion !== 'reduce') {
          ctx.beginPath()
          ctx.arc(dx, dy, 5 + pulse * 9, 0, Math.PI * 2)
          ctx.strokeStyle = `rgba(212, 114, 69, ${(1 - pulse) * 0.85})`
          ctx.lineWidth = 1.8
          ctx.stroke()
        }
        ctx.shadowColor = 'rgba(212, 114, 69, 0.72)'
        ctx.shadowBlur = 8
        ctx.beginPath()
        ctx.arc(dx, dy, 4.8, 0, Math.PI * 2)
        ctx.fillStyle = '#d47245'
        ctx.fill()
        ctx.lineWidth = 1.6
        ctx.strokeStyle = '#ede7dc'
        ctx.stroke()
        ctx.restore()
      } else {
        const bearing = Math.atan2(destination.x - cam.playerX, -(destination.z - cam.playerZ)) - cam.yaw
        const dirX = Math.sin(bearing), dirY = -Math.cos(bearing)
        let [bx, by] = rayOnRoundedRect(px, py, dirX, dirY, cssW, cssH, radius)
        if (navPill && bx < navPill.x + navPill.w + 8 && by < navPill.y + navPill.h + 8) {
          if (by <= radius) {
            bx = Math.min(cssW - radius, navPill.x + navPill.w + 9)
            by = 0
          } else {
            bx = 0
            by = Math.min(cssH - radius, navPill.y + navPill.h + 9)
          }
        }
        ctx.save()
        ctx.shadowColor = 'rgba(212, 114, 69, 0.8)'
        ctx.shadowBlur = 8
        ctx.beginPath()
        ctx.arc(bx + pad, by + pad, cssW < 130 ? 4.5 : 5.2, 0, Math.PI * 2)
        ctx.fillStyle = '#d47245'
        ctx.fill()
        ctx.lineWidth = 1.4
        ctx.strokeStyle = '#ede7dc'
        ctx.stroke()
        ctx.restore()
      }
    }

    // 1b. Secondary multi-stop numbered markers on the minimap overlay (stops #2, #3, ...)
    if (waypoints.length > 1) {
      for (let i = 1; i < waypoints.length; i++) {
        const st = waypoints[i]
        const sp = projectMapPoint(vp, st.x, 1.0, st.z, cssW, cssH)
        if (!sp || sp[0] < 6 || sp[0] > cssW - 6 || sp[1] < 6 || sp[1] > cssH - 6) continue
        ctx.save()
        ctx.beginPath()
        ctx.arc(sp[0] + pad, sp[1] + pad, 6, 0, Math.PI * 2)
        ctx.fillStyle = stopColor(st.kind, st.accent)
        ctx.fill()
        ctx.lineWidth = 1.4
        ctx.strokeStyle = '#12161d'
        ctx.stroke()
        ctx.fillStyle = '#12161d'
        ctx.font = '700 8px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(String(i + 1), sp[0] + pad, sp[1] + pad + 0.5)
        ctx.restore()
      }
    }

    // 2. Clean recessed 'N' North compass pip gliding along the slim machined bezel.
    {
      ctx.save()
      ctx.shadowColor = 'rgba(0, 0, 0, 0.72)'
      ctx.shadowBlur = 4
      ctx.beginPath()
      ctx.arc(nx + pad, ny + pad, nr, 0, Math.PI * 2)
      ctx.fillStyle = '#101519'
      ctx.fill()
      ctx.lineWidth = 1.2
      ctx.strokeStyle = 'rgba(237, 231, 220, 0.72)'
      ctx.stroke()
      ctx.shadowBlur = 0
      const nFont = `700 ${cssW < 130 ? 7.5 : 8.5}px ui-monospace, SFMono-Regular, Menlo, monospace`
      // (From a sprite painted off the page, #974: a font set on this canvas, which is in the page, made the browser
      // bring every pending style change up to date first, 0.75 ms a repaint on a ROG Ally.)
      if (!glyphs.draw(ctx, 'N', nFont, '#ede7dc', nx + pad, ny + pad + 0.5, dpr)) {
        ctx.fillStyle = '#ede7dc'
        ctx.font = nFont
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText('N', nx + pad, ny + pad + 0.5)
      }
      ctx.restore()
    }

    // 3. Recessed dark-disc + warm-cream chevron player reticle with subtle mint-cyan speed / terracotta drift pulse.
    {
      const cx = px + pad, cy = py + pad
      const relYaw = wrapAngle(playerYaw - cam.yaw)
      const r = cssW < 130 ? 6.2 : 7.6
      const activeGlow = Math.max(speedGlow, driftGlow)
      ctx.save()
      ctx.translate(cx, cy)

      if (activeGlow > 0.02) {
        const dMix = clamp(driftGlow * 1.15, 0, 1)
        const gr = Math.round(94 + (212 - 94) * dMix)
        const gg = Math.round(234 + (114 - 234) * dMix)
        const gb = Math.round(212 + (69 - 212) * dMix)

        const auraR = r * (1.7 + activeGlow * 0.42)
        const aura = ctx.createRadialGradient(0, 0, r * 0.72, 0, 0, auraR)
        aura.addColorStop(0, `rgba(${gr}, ${gg}, ${gb}, ${(0.20 + activeGlow * 0.30).toFixed(3)})`)
        aura.addColorStop(1, `rgba(${gr}, ${gg}, ${gb}, 0)`)
        ctx.beginPath()
        ctx.arc(0, 0, auraR, 0, Math.PI * 2)
        ctx.fillStyle = aura
        ctx.fill()

        if (!reducedMotion.matches && html.dataset.vxMotion !== 'reduce') {
          const pulseFreq = 1.15 + speedGlow * 0.75 + driftGlow * 0.55
          const pT = (time * pulseFreq) % 1
          const ringR = r + 1 + pT * (r * (0.9 + activeGlow * 0.4))
          const ringAlpha = (1 - pT) * (1 - pT) * (0.34 + activeGlow * 0.44)
          ctx.beginPath()
          ctx.arc(0, 0, ringR, 0, Math.PI * 2)
          ctx.strokeStyle = `rgba(${gr}, ${gg}, ${gb}, ${ringAlpha.toFixed(3)})`
          ctx.lineWidth = 1.4 + driftGlow * 0.4
          ctx.stroke()
        } else {
          ctx.beginPath()
          ctx.arc(0, 0, r + 2.2, 0, Math.PI * 2)
          ctx.strokeStyle = `rgba(${gr}, ${gg}, ${gb}, ${(0.28 + activeGlow * 0.30).toFixed(3)})`
          ctx.lineWidth = 1.3
          ctx.stroke()
        }
      }

      ctx.shadowColor = activeGlow > 0.05
        ? (driftGlow > 0.2 ? `rgba(212, 114, 69, ${(0.52 + driftGlow * 0.32).toFixed(2)})` : `rgba(94, 234, 212, ${(0.42 + speedGlow * 0.32).toFixed(2)})`)
        : 'rgba(0, 0, 0, 0.68)'
      ctx.shadowBlur = activeGlow > 0.05 ? 7 + activeGlow * 3 : 5
      ctx.beginPath()
      ctx.arc(0, 0, r, 0, Math.PI * 2)
      ctx.fillStyle = '#101519'
      ctx.fill()
      ctx.lineWidth = 1.6
      ctx.strokeStyle = driftGlow > 0.25 ? '#d47245' : '#5eead4'
      ctx.stroke()
      ctx.shadowBlur = 0
      ctx.rotate(relYaw)
      ctx.beginPath()
      ctx.moveTo(0, -r * 0.56)
      ctx.lineTo(r * 0.44, r * 0.42)
      ctx.lineTo(0, r * 0.16)
      ctx.lineTo(-r * 0.44, r * 0.42)
      ctx.closePath()
      ctx.fillStyle = '#ede7dc'
      ctx.fill()
      ctx.restore()
    }

    // 4. Compact dark-slate distance readout pill when navigating
    if (navPill) {
      const px0 = pad + navPill.x, py0 = pad + navPill.y
      ctx.save()
      ctx.beginPath()
      ctx.roundRect(px0, py0, navPill.w, navPill.h, 5)
      ctx.fillStyle = 'rgba(18, 22, 29, 0.86)'
      ctx.fill()
      ctx.lineWidth = 1
      ctx.strokeStyle = 'rgba(237, 231, 220, 0.16)'
      ctx.stroke()
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.font = navPill.mainFont
      ctx.fillStyle = '#ede7dc'
      ctx.fillText(navPill.distStr, px0 + 6, py0 + 3.5)
      if (navPill.sub) {
        ctx.font = navPill.subFont
        ctx.fillStyle = '#5eead4'
        ctx.fillText(navPill.sub, px0 + 6, py0 + 17.5)
      }
      ctx.restore()
    }
  }

  // ── 2D Overlay Drawing: Full-Screen Interactive Map ──
  const drawFullscreenOverlay = (vp: Float32Array, cam: MapCamera, playerYaw: number) => {
    const cssW = wmStage.clientWidth, cssH = wmStage.clientHeight
    if (cssW < 10 || cssH < 10 || !map) return
    const dpr = Math.min(2, devicePixelRatio || 1)
    const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr)
    if (wmOv.width !== pw || wmOv.height !== ph) { wmOv.width = pw; wmOv.height = ph }

    const ctx = wmCtx
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cssW, cssH)

    // Simple screen-space bounding-box occupancy list to keep labels 100% crisp and collision-free.
    // Pre-seed with floating UI chrome cards AND the active destination/entry pin tag so labels never collide with them!
    const used: [number, number, number, number][] = []
    const stageR = wmStage.getBoundingClientRect()
    let leftChromeRight = 14
    for (const el of wmRoot.querySelectorAll<HTMLElement>('.wm-search, .wm-route-card, .wm-qj-pill, .wm-tools, .wm-close-wrap, .wm-dock, .wm-search-here')) {
      if (el.hidden || !el.offsetParent) continue
      const r = el.getBoundingClientRect()
      if (r.width > 2 && r.height > 2) {
        const x0 = r.left - stageR.left - 8, y0 = r.top - stageR.top - 8
        const x1 = r.right - stageR.left + 8, y1 = r.bottom - stageR.top + 8
        used.push([x0, y0, x1, y1])
        if (el.classList.contains('wm-search') && cssW > 680 && x1 < cssW * 0.55) {
          leftChromeRight = Math.max(leftChromeRight, x1 + 6)
        }
      }
    }
    const activePinForOcc = entrySession ? entryTarget : (destination && route ? destination : null)
    if (activePinForOcc) {
      const dp = projectMapPoint(vp, activePinForOcc.x, 1.5, activePinForOcc.z, cssW, cssH)
      if (dp) {
        ctx.font = '600 12px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
        const rem = !entrySession && route ? (progress ? progress.remainingM : route.totalM) : 0
        const tag = entrySession ? activePinForOcc.name : `${activePinForOcc.name} · ${formatDistance(rem)}`
        const tw = ctx.measureText(tag).width + 24
        used.push([dp[0] - tw * 0.5 - 6, dp[1] - 62, dp[0] + tw * 0.5 + 6, dp[1] + 10])
      }
    }
    const fits = (x0: number, y0: number, x1: number, y1: number) => {
      if (x0 < 12 || y0 < 16 || x1 > cssW - 12 || y1 > cssH - 16) return false
      for (const b of used) if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false
      used.push([x0, y0, x1, y1])
      return true
    }

    const hasSearchPins = searchCommitted && searchResults.length > 0

    // Pre-compute search clusters & reserve their pin + label occupancy BEFORE street labels so search pins always stay readable!
    renderedClusters = []
    let searchDots: { x: number; y: number; color: string }[] = []
    const searchLabelPlacements: { cl: PinClusterItem; label: string; sub: string; lx: number; ly: number; show: boolean }[] = []
    if (hasSearchPins) {
      const visProj: { item: SearchResultItem; x: number; y: number }[] = []
      const elev = cam.extrude > 0.3 ? 12 : 2
      const bottomLimit = cssW <= 680 ? cssH * 0.57 : cssH - 42
      for (const item of searchResults) {
        const pr = projectMapPoint(vp, item.poi.x, elev, item.poi.z, cssW, cssH)
        if (!pr) continue
        if (pr[0] < Math.max(18, leftChromeRight) || pr[0] > cssW - 18 || pr[1] < 54 || pr[1] > bottomLimit) continue
        visProj.push({ item, x: pr[0], y: pr[1] })
      }
      const resCl = clusterSearchPins(visProj, 38, 52)
      renderedClusters = resCl.items
      searchDots = resCl.dots
      // Reserve pin circles first, then claim label boxes in priority order
      for (const cl of renderedClusters) {
        const r = cl.kind === 'cluster' ? 15 : 13
        used.push([cl.x - r, cl.y - r, cl.x + r, cl.y + r])
      }
      ctx.font = '700 11.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
      for (const cl of renderedClusters) {
        const poi = cl.lead.poi
        const isSel = cl.kind === 'single' && (poi.id === selectedSearchPoiId || destination?.name === poi.name)
        const isHov = cl === hoveredCluster || (cl.kind === 'single' && poi.id === hoveredSearchPoiId)
        const r = cl.kind === 'cluster' ? (isHov ? 15.5 : 14) : (isHov || isSel ? 14.5 : 12)
        const label = poi.name.length > 22 ? `${poi.name.slice(0, 21)}…` : poi.name
        const sub = cl.kind === 'cluster' ? `+${cl.count - 1} more` : ''
        const tw = Math.max(ctx.measureText(label).width, sub ? ctx.measureText(sub).width : 0)
        const lx = cl.x + r + 6
        const ly = sub ? cl.y - 5.5 : cl.y
        const boxH = sub ? 26 : 16
        const show = isHov || isSel || fits(lx - 2, ly - 9, lx + tw + 4, ly - 9 + boxH)
        searchLabelPlacements.push({ cl, label, sub, lx, ly, show })
      }
    }

    // 0. Glowing animated Golden Gate Vermilion (#FF5533) GPS route line + travelling directional chevrons (#1340).
    if (!entrySession && route && route.points.length >= 4) {
      const pts = route.points
      const cum = route.cum
      const nv = pts.length >> 1
      const startAlong = progress ? Math.max(0, progress.alongM - 2) : 0
      const screenPts: [number, number][] = []
      for (let i = 0; i < nv; i++) {
        if (i + 1 < nv && cum[i + 1] < startAlong) continue
        let wx = pts[i * 2], wz = pts[i * 2 + 1]
        if (cum[i] < startAlong && i + 1 < nv && cum[i + 1] > cum[i]) {
          const t = (startAlong - cum[i]) / (cum[i + 1] - cum[i])
          wx += (pts[(i + 1) * 2] - wx) * t
          wz += (pts[(i + 1) * 2 + 1] - wz) * t
        }
        const pr = projectMapPoint(vp, wx, 1.2, wz, cssW, cssH)
        if (!pr) continue
        const prev = screenPts[screenPts.length - 1]
        if (!prev || Math.hypot(pr[0] - prev[0], pr[1] - prev[1]) >= 1.5) {
          screenPts.push([pr[0], pr[1]])
        }
      }
      if (screenPts.length >= 2) {
        const strokePoly = () => {
          ctx.beginPath()
          ctx.moveTo(screenPts[0][0], screenPts[0][1])
          for (let i = 1; i < screenPts.length; i++) ctx.lineTo(screenPts[i][0], screenPts[i][1])
          ctx.stroke()
        }
        ctx.save()
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        // Wide Vermilion bloom halo
        ctx.shadowColor = 'rgba(255, 85, 51, 0.62)'
        ctx.shadowBlur = 14
        ctx.lineWidth = 14
        ctx.strokeStyle = 'rgba(255, 85, 51, 0.24)'
        strokePoly()
        // Subtle dark obsidian casing for high contrast over bright sunlit streets
        ctx.shadowBlur = 0
        ctx.lineWidth = 8.5
        ctx.strokeStyle = 'rgba(18, 18, 21, 0.56)'
        strokePoly()
        // Core Golden Gate Vermilion ribbon
        ctx.lineWidth = 5.8
        ctx.strokeStyle = BAYOS_MAP_TOKENS.accent
        strokePoly()
        // Warm sunlit filament
        ctx.lineWidth = 2.2
        ctx.strokeStyle = '#FFC8A8'
        strokePoly()

        // Animated travelling directional chevrons pointing toward destination (static under reduced motion).
        const reduce = reducedMotion.matches || html.dataset.vxMotion === 'reduce'
        const spacing = 64
        const phase = reduce ? 0 : (time * 42) % spacing
        let due = 24 + phase
        ctx.lineWidth = 1.9
        ctx.strokeStyle = '#FFF5EC'
        for (let i = 1; i < screenPts.length; i++) {
          const [ax, ay] = screenPts[i - 1], [bx, by] = screenPts[i]
          const { at, next } = chevronsOnSegment(ax, ay, bx, by, due, spacing, cssW, cssH)
          due = next
          const ang = Math.atan2(by - ay, bx - ax)
          for (const [cx, cy] of at) {
            ctx.save()
            ctx.translate(cx, cy)
            ctx.rotate(ang)
            ctx.beginPath()
            ctx.moveTo(-4, -3.5)
            ctx.lineTo(1.5, 0)
            ctx.lineTo(-4, 3.5)
            ctx.stroke()
            ctx.restore()
          }
        }
        ctx.restore()
      }
    }

    // 1. Road street names when zoomed in (< 1050 m span), aligned along street angles!
    if (cam.span < 1050 && streetLabels.length > 0) {
      ctx.save()
      ctx.font = '600 10.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.lineJoin = 'round'
      let drawn = 0
      for (const s of streetLabels) {
        if (cam.span > 620 && s.tier < 2) continue
        const pM = projectMapPoint(vp, s.mx, 0.5, s.mz, cssW, cssH)
        if (!pM || pM[0] < 40 || pM[0] > cssW - 40 || pM[1] < 80 || pM[1] > cssH - 96) continue
        const pA = projectMapPoint(vp, s.ax, 0.5, s.az, cssW, cssH)
        const pB = projectMapPoint(vp, s.bx, 0.5, s.bz, cssW, cssH)
        if (!pA || !pB) continue
        const segPx = Math.hypot(pB[0] - pA[0], pB[1] - pA[1])
        if (segPx < 36) continue
        const tw = ctx.measureText(s.name).width + 10
        if (!fits(pM[0] - tw * 0.5, pM[1] - 9, pM[0] + tw * 0.5, pM[1] + 9)) continue
        let ang = Math.atan2(pB[1] - pA[1], pB[0] - pA[0])
        if (ang > Math.PI * 0.5) ang -= Math.PI
        if (ang < -Math.PI * 0.5) ang += Math.PI
        ctx.save()
        ctx.translate(pM[0], pM[1])
        ctx.rotate(ang)
        ctx.lineWidth = 3.2
        ctx.strokeStyle = cam.night > 0.5 ? 'rgba(12, 18, 26, 0.88)' : 'rgba(245, 247, 250, 0.92)'
        ctx.strokeText(s.name, 0, 0)
        ctx.fillStyle = cam.night > 0.5 ? 'rgba(222, 232, 242, 0.92)' : 'rgba(28, 36, 46, 0.9)'
        ctx.fillText(s.name, 0, 0)
        ctx.restore()
        if (++drawn >= 26) break
      }
      ctx.restore()
    }

    // 2. Neighborhood headers (subtle cartographic uppercase)
    ctx.save()
    ctx.font = '700 10.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    for (const p of map.places) {
      if (p.kind !== 'hood') continue
      const pr = projectMapPoint(vp, p.x, 4, p.z, cssW, cssH)
      if (!pr) continue
      const label = p.name.toUpperCase()
      const tw = ctx.measureText(label).width + 12
      if (!fits(pr[0] - tw * 0.5, pr[1] - 10, pr[0] + tw * 0.5, pr[1] + 10)) continue
      ctx.lineWidth = 3.5
      ctx.strokeStyle = 'rgba(10, 20, 32, 0.72)'
      ctx.strokeText(label, pr[0], pr[1])
      ctx.fillStyle = 'rgba(244, 248, 252, 0.92)'
      ctx.fillText(label, pr[0], pr[1])
    }
    ctx.restore()

    // 3. Featured landmark and park pins. Search results take priority while a filter is active.
    projectedPlaces.length = 0
    ctx.save()
    ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    for (const p of featuredPlaces) {
      const elev = cam.extrude > 0.3 ? 18 : 2
      const pr = projectMapPoint(vp, p.x, elev, p.z, cssW, cssH)
      if (!pr || pr[0] < 14 || pr[0] > cssW - 14 || pr[1] < 60 || pr[1] > cssH - 76) continue
      const activePin = entrySession ? entryTarget : destination
      const isDest = activePin?.name === p.name
      const isHover = hoveredPlace === p
      if (hasSearchPins && !isDest && !isHover) continue
      projectedPlaces.push({ place: p, x: pr[0], y: pr[1] })
      const tw = ctx.measureText(p.name).width
      const pillW = tw + 22, pillH = 22
      const bx = pr[0] - 8, by = pr[1] - pillH * 0.5
      const showLabel = isDest || isHover || fits(bx, by, bx + pillW, by + pillH)
      // Signal Green (#2EE578) park pin badge or calm warm-bone landmark dot
      if (p.kind === 'park' && !isDest) {
        const prR = isHover ? 11 : 9.5
        ctx.save()
        ctx.shadowColor = 'rgba(0, 0, 0, 0.45)'
        ctx.shadowBlur = 5
        ctx.beginPath()
        ctx.moveTo(pr[0] - prR * 0.52, pr[1] - 4)
        ctx.lineTo(pr[0] + prR * 0.52, pr[1] - 4)
        ctx.lineTo(pr[0], pr[1] + 2)
        ctx.closePath()
        ctx.fillStyle = BAYOS_MAP_TOKENS.green
        ctx.fill()
        ctx.beginPath()
        ctx.arc(pr[0], pr[1] - prR - 2, prR, 0, Math.PI * 2)
        ctx.fillStyle = BAYOS_MAP_TOKENS.green
        ctx.fill()
        ctx.shadowBlur = 0
        ctx.lineWidth = 1.6
        ctx.strokeStyle = BAYOS_MAP_TOKENS.ink
        ctx.stroke()
        ctx.translate(pr[0], pr[1] - prR - 2)
        drawPinGlyph(ctx, 'tree', prR, '#121215')
        ctx.restore()
      } else {
        ctx.beginPath()
        ctx.arc(pr[0], pr[1], isHover || isDest ? 5.2 : 4, 0, Math.PI * 2)
        ctx.fillStyle = isDest ? BAYOS_MAP_TOKENS.accent : BAYOS_MAP_TOKENS.ink
        ctx.fill()
        ctx.lineWidth = 1.6
        ctx.strokeStyle = BAYOS_MAP_TOKENS.bg
        ctx.stroke()
      }
      if (showLabel && !isDest) {
        const lx = pr[0] + (p.kind === 'park' ? 14 : 9), ly = p.kind === 'park' ? pr[1] - 11 : pr[1]
        ctx.fillStyle = isHover ? 'rgba(22, 22, 26, 0.94)' : 'rgba(18, 18, 21, 0.86)'
        ctx.beginPath()
        ctx.roundRect(lx - 4, ly - 10, tw + 10, 20, 6)
        ctx.fill()
        ctx.strokeStyle = isHover ? 'rgba(255, 85, 51, 0.55)' : 'rgba(244, 241, 234, 0.14)'
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.fillStyle = BAYOS_MAP_TOKENS.ink
        ctx.fillText(p.name, lx + 1, ly + 0.5)
      }
    }
    ctx.restore()

    // 3b. Monochrome dark-slate Search Result Pins & Numbered Cluster Badges
    if (hasSearchPins) {
      ctx.save()
      // Subtle slate dots for dense overflow POIs
      for (const d of searchDots) {
        ctx.beginPath()
        ctx.arc(d.x, d.y, 3, 0, Math.PI * 2)
        ctx.fillStyle = '#1e2632'
        ctx.fill()
        ctx.lineWidth = 1
        ctx.strokeStyle = 'rgba(237, 231, 220, 0.55)'
        ctx.stroke()
      }

      // Draw clusters & single category pins (selected/hovered drawn last on top)
      const ordered = [...searchLabelPlacements].sort((a, b) => {
        const aTop = (a.cl === hoveredCluster || a.cl.lead.poi.id === selectedSearchPoiId || a.cl.lead.poi.id === hoveredSearchPoiId) ? 1 : 0
        const bTop = (b.cl === hoveredCluster || b.cl.lead.poi.id === selectedSearchPoiId || b.cl.lead.poi.id === hoveredSearchPoiId) ? 1 : 0
        return aTop - bTop
      })

      ctx.lineJoin = 'round'
      for (const { cl, label, sub, lx, ly, show } of ordered) {
        const poi = cl.lead.poi
        const isSel = cl.kind === 'single' && (poi.id === selectedSearchPoiId || destination?.name === poi.name)
        const isHov = cl === hoveredCluster || (cl.kind === 'single' && poi.id === hoveredSearchPoiId)
        const r = cl.kind === 'cluster' ? (isHov ? 15 : 13.5) : (isHov || isSel ? 14 : 11.5)

        // Semantic BayOS halo & pin fill (Amber Garages, Signal Green Parks, Vermilion DoorSmash/selected)
        const isGaragePin = poi.categoryId === 'garages'
        const isParkPin = poi.categoryId === 'parks'
        const isDsPin = searchCategoryId === 'doorsmash' || poi.categoryId === 'doorsmash'
        const semanticFill = isSel
          ? BAYOS_MAP_TOKENS.accent
          : isGaragePin
            ? BAYOS_MAP_TOKENS.amber
            : isParkPin
              ? BAYOS_MAP_TOKENS.green
              : isDsPin
                ? (poi.rawCategory === 'dropoff' ? BAYOS_MAP_TOKENS.green : BAYOS_MAP_TOKENS.accent)
                : '#1c1c21'
        const glyphInk = isParkPin && !isSel ? '#121215' : '#ffffff'

        if (isHov || isSel) {
          ctx.beginPath()
          ctx.arc(cl.x, cl.y, r + 5, 0, Math.PI * 2)
          ctx.fillStyle = isSel ? 'rgba(255, 85, 51, 0.28)' : 'rgba(244, 241, 234, 0.20)'
          ctx.fill()
        }

        ctx.save()
        ctx.shadowColor = 'rgba(0, 0, 0, 0.55)'
        ctx.shadowBlur = 9
        ctx.shadowOffsetY = 2
        ctx.beginPath()
        ctx.arc(cl.x, cl.y, r, 0, Math.PI * 2)
        ctx.fillStyle = cl.kind === 'cluster' ? '#1c1c21' : semanticFill
        ctx.fill()
        ctx.shadowBlur = 0
        ctx.shadowOffsetY = 0
        ctx.lineWidth = isHov || isSel ? 2.1 : 1.7
        ctx.strokeStyle = cl.kind === 'cluster' ? BAYOS_MAP_TOKENS.accent : BAYOS_MAP_TOKENS.ink
        ctx.stroke()
        ctx.restore()

        if (cl.kind === 'cluster') {
          ctx.fillStyle = BAYOS_MAP_TOKENS.ink
          ctx.font = '700 12px ui-monospace, SFMono-Regular, Menlo, monospace'
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
          ctx.fillText(String(cl.count), cl.x, cl.y + 0.5)
        } else {
          ctx.save()
          ctx.translate(cl.x, cl.y)
          drawPinGlyph(ctx, poi.icon, r, glyphInk)
          ctx.restore()
        }

        // Crisp outlined warm-bone label beside pin
        if (show) {
          ctx.font = '600 11.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.lineWidth = 3.4
          ctx.strokeStyle = 'rgba(18, 18, 21, 0.92)'
          ctx.strokeText(label, lx, ly)
          ctx.fillStyle = BAYOS_MAP_TOKENS.ink
          ctx.fillText(label, lx, ly)
          if (sub) {
            ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
            ctx.lineWidth = 3.0
            ctx.strokeText(sub, lx, ly + 13)
            ctx.fillStyle = BAYOS_MAP_TOKENS.inkDim
            ctx.fillText(sub, lx, ly + 13)
          }
        }
      }
      ctx.restore()
    }

    projectedMarkers.length = 0
    const marked = entrySession ? null : opts.markers?.()
    if (marked?.length) drawMarkers(ctx, marked, (x, z) => projectMapPoint(vp, x, 1.5, z, cssW, cssH), cssW, cssH, 11, false, true, projectedMarkers)

    // 4. Golden Gate Vermilion (#FF5533) player heading arrow with soft Vermilion halo (#1340)
    if (!entrySession) {
      const pProj = projectMapPoint(vp, cam.playerX, 2, cam.playerZ, cssW, cssH)
      if (pProj) {
        const px = pProj[0], py = pProj[1]
        const relYaw = wrapAngle(playerYaw - cam.yaw)
        ctx.save()
        ctx.translate(px, py)
        // Translucent Vermilion radar aura ring
        const halo = ctx.createRadialGradient(0, 0, 5, 0, 0, 26)
        halo.addColorStop(0, 'rgba(255, 85, 51, 0.36)')
        halo.addColorStop(0.65, 'rgba(255, 85, 51, 0.16)')
        halo.addColorStop(1, 'rgba(255, 85, 51, 0)')
        ctx.beginPath()
        ctx.arc(0, 0, 26, 0, Math.PI * 2)
        ctx.fillStyle = halo
        ctx.fill()
        ctx.beginPath()
        ctx.arc(0, 0, 17, 0, Math.PI * 2)
        ctx.strokeStyle = 'rgba(255, 85, 51, 0.45)'
        ctx.lineWidth = 1.4
        ctx.stroke()
        ctx.rotate(relYaw)
        ctx.shadowColor = 'rgba(255, 85, 51, 0.65)'
        ctx.shadowBlur = 10
        ctx.beginPath()
        ctx.moveTo(0, -11.5)
        ctx.lineTo(9.2, 8.5)
        ctx.lineTo(0, 4.2)
        ctx.lineTo(-9.2, 8.5)
        ctx.closePath()
        ctx.fillStyle = BAYOS_MAP_TOKENS.accent
        ctx.fill()
        ctx.shadowBlur = 0
        ctx.lineWidth = 2.0
        ctx.strokeStyle = BAYOS_MAP_TOKENS.ink
        ctx.stroke()
        ctx.restore()
      }
    }

    // 5. Active Golden Gate Vermilion (#FF5533) GPS Destination Pin (or Entry Start Pin) + Drop Ripple + Floating Tag
    const pinTarget = entrySession ? entryTarget : (destination && route ? destination : null)
    if (pinTarget) {
      const dProj = projectMapPoint(vp, pinTarget.x, 1.5, pinTarget.z, cssW, cssH)
      if (dProj) {
        const dx = dProj[0], dy = dProj[1]
        ctx.save()
        const age = time - pinDropAt
        if (age >= 0 && age < 0.85 && !reducedMotion.matches && html.dataset.vxMotion !== 'reduce') {
          const k = age / 0.85
          ctx.beginPath()
          ctx.arc(dx, dy, 8 + k * 32, 0, Math.PI * 2)
          ctx.strokeStyle = `rgba(255, 85, 51, ${(1 - k) * 0.85})`
          ctx.lineWidth = 2.2 * (1 - k * 0.5)
          ctx.stroke()
        }
        const bounce = age >= 0 && age < 0.35 && !reducedMotion.matches && html.dataset.vxMotion !== 'reduce'
          ? -Math.sin((age / 0.35) * Math.PI) * 9 : 0
        ctx.translate(dx, dy + bounce)
        ctx.shadowColor = 'rgba(255, 85, 51, 0.52)'
        ctx.shadowBlur = 12
        ctx.beginPath()
        ctx.moveTo(0, 0)
        ctx.bezierCurveTo(-11, -12, -13, -24, 0, -28)
        ctx.bezierCurveTo(13, -24, 11, -12, 0, 0)
        ctx.closePath()
        ctx.fillStyle = destMeta?.isGarage ? BAYOS_MAP_TOKENS.amber : BAYOS_MAP_TOKENS.accent
        ctx.fill()
        ctx.lineWidth = 2
        ctx.strokeStyle = BAYOS_MAP_TOKENS.ink
        ctx.stroke()
        ctx.shadowBlur = 0
        ctx.beginPath()
        ctx.arc(0, -17.5, 4, 0, Math.PI * 2)
        ctx.fillStyle = BAYOS_MAP_TOKENS.ink
        ctx.fill()

        const rem = !entrySession && route ? (progress ? progress.remainingM : route.totalM) : 0
        const tag = entrySession ? pinTarget.name : `${pinTarget.name} · ${formatCompactDistance(rem)}`
        ctx.font = '600 12px -apple-system, BlinkMacSystemFont, system-ui, sans-serif'
        const tw = ctx.measureText(tag).width + 18
        ctx.fillStyle = 'rgba(18, 18, 21, 0.92)'
        ctx.beginPath()
        ctx.roundRect(-tw * 0.5, -56, tw, 23, 8)
        ctx.fill()
        ctx.strokeStyle = 'rgba(255, 85, 51, 0.52)'
        ctx.lineWidth = 1.2
        ctx.stroke()
        ctx.fillStyle = BAYOS_MAP_TOKENS.ink
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(tag, 0, -44.2)
        ctx.restore()
      }
    }

    // 5b. Additional numbered multi-stop waypoint pins on fullscreen map (#2, #3, ...)
    if (!entrySession && waypoints.length > 1) {
      for (let i = 1; i < waypoints.length; i++) {
        const st = waypoints[i]
        const sp = projectMapPoint(vp, st.x, 1.5, st.z, cssW, cssH)
        if (!sp || sp[0] < -24 || sp[0] > cssW + 24 || sp[1] < -24 || sp[1] > cssH + 24) continue
        const col = stopColor(st.kind, st.accent)
        ctx.save()
        ctx.translate(sp[0], sp[1])
        ctx.beginPath()
        ctx.arc(0, -14, 11, 0, Math.PI * 2)
        ctx.fillStyle = col
        ctx.fill()
        ctx.lineWidth = 1.8
        ctx.strokeStyle = '#12161d'
        ctx.stroke()
        ctx.fillStyle = '#12161d'
        ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(String(i + 1), 0, -13.5)
        ctx.restore()
      }
    }

    // 6. Clickable North Compass Rose when map is rotated away from North
    if (Math.abs(wrapAngle(cam.yaw)) > 0.03) {
      const cx = cssW - 36, cy = 84, r = 17
      northBtnPos = { x: cx, y: cy, r }
      ctx.save()
      ctx.translate(cx, cy)
      ctx.beginPath()
      ctx.arc(0, 0, r, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(18, 22, 29, 0.88)'
      ctx.fill()
      ctx.lineWidth = 1.3
      ctx.strokeStyle = 'rgba(237, 231, 220, 0.22)'
      ctx.stroke()
      ctx.rotate(-cam.yaw)
      ctx.beginPath()
      ctx.moveTo(0, -11)
      ctx.lineTo(4.2, 2)
      ctx.lineTo(-4.2, 2)
      ctx.closePath()
      ctx.fillStyle = '#d47245'
      ctx.fill()
      ctx.beginPath()
      ctx.moveTo(0, 11)
      ctx.lineTo(4.2, 2)
      ctx.lineTo(-4.2, 2)
      ctx.closePath()
      ctx.fillStyle = 'rgba(237, 231, 220, 0.36)'
      ctx.fill()
      ctx.restore()
    } else {
      northBtnPos = null
    }
  }

  const drawDiveOverlay = (vp: Float32Array, state: MapDiveState) => {
    const cssW = wmStage.clientWidth, cssH = wmStage.clientHeight
    if (cssW < 10 || cssH < 10) return
    const dpr = Math.min(2, devicePixelRatio || 1)
    const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr)
    if (wmOv.width !== pw || wmOv.height !== ph) { wmOv.width = pw; wmOv.height = ph }
    const ctx = wmCtx
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cssW, cssH)
    const target = state.target
    if (!target || state.opacity < 0.08) return
    const proj = projectMapPoint(vp, target.x, 4, target.z, cssW, cssH)
    if (!proj) return
    const [dx, dy] = proj
    const alpha = Math.min(1, state.opacity * 1.15)
    ctx.save()
    ctx.globalAlpha = alpha
    const pulse = (time * 1.6) % 1
    ctx.beginPath()
    ctx.arc(dx, dy, 12 + pulse * 26, 0, Math.PI * 2)
    ctx.strokeStyle = `rgba(212, 114, 69, ${(1 - pulse) * 0.85})`
    ctx.lineWidth = 2.2
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(dx, dy, 6.5, 0, Math.PI * 2)
    ctx.fillStyle = '#d47245'
    ctx.fill()
    ctx.lineWidth = 2
    ctx.strokeStyle = '#ede7dc'
    ctx.stroke()
    if (target.name) {
      ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "SF Pro Display", system-ui, sans-serif'
      const label = target.name.toUpperCase()
      const tw = ctx.measureText(label).width + 20
      ctx.fillStyle = 'rgba(18, 22, 29, 0.88)'
      ctx.beginPath()
      ctx.roundRect(dx - tw * 0.5, dy - 38, tw, 23, 8)
      ctx.fill()
      ctx.strokeStyle = 'rgba(237, 231, 220, 0.22)'
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.fillStyle = '#ede7dc'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(label, dx, dy - 26.2)
    }
    ctx.restore()
  }

  const renderDive = (state: MapDiveState) => {
    if (!mmRoot.hidden) { mmRoot.hidden = true; invalidateMmLayout() }
    if (!map || opts.paused()) return
    const gpuDpr = Math.min(1.5, devicePixelRatio || 1)
    const w = Math.round((wmStage.clientWidth || innerWidth) * gpuDpr)
    const h = Math.round((wmStage.clientHeight || innerHeight) * gpuDpr)
    const t0 = performance.now()
    const vp = gpu.render(wmGpu, w, h, state.cam)
    renderMs = renderMs * 0.85 + (performance.now() - t0) * 0.15
    if (vp) {
      lastWmVP = vp
      drawDiveOverlay(vp, state)
    }
  }

  // ── Per-Frame Update & Render ──
  const frame = (dtRaw: number) => {
    const dt = clamp(dtRaw || 0.016, 0.001, 0.05)
    time += dt
    const engaged = opts.engaged()

    if (engaged && !engagedOnce) {
      engagedOnce = true
      opts.onEngage?.()
    }

    // 0. Optical Map-to-Reality Dive Mode (rendered synchronously in setDive for 0-frame parallax lag; fallback here if idle).
    if (diveState) {
      if (!diveDrawn) renderDive(diveState)
      diveDrawn = false
      return
    }

    if (!engaged) {
      if (!mmRoot.hidden) { mmRoot.hidden = true; invalidateMmLayout(); lastMmPx = NaN; gpu.release(mmGpu); mmOv.width = 0; mmOv.height = 0 }
      if (!entrySession) {
        if (isOpen) toggle(false)
        return
      }
    }
    const nowPerf = performance.now()
    if (engaged && mmRoot.hidden && map) { mmRoot.hidden = false; invalidateMmLayout(); lastMmPx = NaN }
    if (!map || opts.paused()) return

    const p = opts.player()
    const night = clamp(1 - opts.day(), 0, 1)

    // 1. Live GPS route tracking, progress trimming, off-route auto-reroute, and arrival detection!
    if (engaged && destination && route) {
      const activeLeg = multiRoute?.legs[0] ?? route
      progress = trackRoute(map, activeLeg, p.x, p.z)
      if (progress.arrived && waypoints.length === 0 && !destMeta?.manualArrival) {
        const reached = destination.name
        clearDestination()
        opts.hud.notice(`Arrived at ${reached}`, 3500)
      } else if (progress.offRouteM > 48 && performance.now() - lastRerouteAt > 1400) {
        lastRerouteAt = performance.now()
        if (waypoints.length > 0) {
          recomputeWaypoints()
        } else {
          route = computeRoute(map, p.x, p.z, destination.x, destination.z, destination.name)
          progress = trackRoute(map, route, p.x, p.z)
          gpu.setRoute(route)
        }
      }
      if (isOpen) syncRouteCard()
    }

    // 2. Fullscreen Map Mode (interactive pan/zoom/tilt + crisp 4x MSAA full-viewport render)
    if (isOpen) {
      if (readShiftActive() !== lastRenderedShift) {
        rebuildCategoryPills()
        if (!readShiftActive() && searchCategoryId === 'doorsmash') closeSearch(true)
      }
      // Smooth keyboard WASD / Arrow panning
      const moveFwd = (wmHeld.has(actions.codeOf('moveForward')) || wmHeld.has('ArrowUp') ? 1 : 0) - (wmHeld.has(actions.codeOf('moveBack')) || wmHeld.has('ArrowDown') ? 1 : 0)
      const moveSide = (wmHeld.has(actions.codeOf('moveRight')) || wmHeld.has('ArrowRight') ? 1 : 0) - (wmHeld.has(actions.codeOf('moveLeft')) || wmHeld.has('ArrowLeft') ? 1 : 0)
      if (moveFwd || moveSide) {
        const panSpeed = wmCam.tSpan * 1.35 * dt
        const fx = Math.sin(wmCam.yaw), fz = -Math.cos(wmCam.yaw)
        const rx = Math.cos(wmCam.yaw), rz = Math.sin(wmCam.yaw)
        wmCam.tCx += (fx * moveFwd + rx * moveSide) * panSpeed
        wmCam.tCz += (fz * moveFwd + rz * moveSide) * panSpeed
        wmCam.vx = 0; wmCam.vz = 0
        clampTargetToMap()
      }
      // Inertial glide after mouse/touch drag release
      if (!drag && !pinch && (Math.abs(wmCam.vx) > 2 || Math.abs(wmCam.vz) > 2)) {
        wmCam.tCx += wmCam.vx * dt
        wmCam.tCz += wmCam.vz * dt
        const decay = Math.exp(-dt * 7.5)
        wmCam.vx *= decay; wmCam.vz *= decay
        clampTargetToMap()
      }
      const ease = 1 - Math.exp(-dt * 14)
      wmCam.cx += (wmCam.tCx - wmCam.cx) * ease
      wmCam.cz += (wmCam.tCz - wmCam.cz) * ease
      wmCam.span += (wmCam.tSpan - wmCam.span) * ease
      wmCam.yaw = wrapAngle(wmCam.yaw + wrapAngle(wmCam.tYaw - wmCam.yaw) * ease)
      wmCam.tilt += (wmCam.tTilt - wmCam.tilt) * ease
      wmCam.extrude += (wmCam.tExtrude - wmCam.extrude) * ease

      // 4x MSAA at up to 1.5x DPR stays razor-sharp while cutting GPU fillrate nearly in half on HiDPI displays.
      const gpuDpr = Math.min(1.5, devicePixelRatio || 1)
      const w = Math.round(wmStage.clientWidth * gpuDpr)
      const h = Math.round(wmStage.clientHeight * gpuDpr)
      const cam = buildWmCamera()
      const t0 = performance.now()
      const vp = gpu.render(wmGpu, w, h, cam)
      renderMs = renderMs * 0.85 + (performance.now() - t0) * 0.15
      if (vp) {
        lastWmVP = vp
        drawFullscreenOverlay(vp, cam, p.yaw)
      }
      updateSearchHereVisibility()
      return
    }

    // 3. GTA VI 3D Minimap HUD Mode (renders when visible, OR offscreen while docked into 3D CarPlay!)
    const docked = carPlayDocked && !isOpen
    if (docked !== lastMmDocked) { lastMmDocked = docked; invalidateMmLayout(); lastMmPx = NaN }
    const mmLayout = readMmLayout(docked, nowPerf)
    if (!mmLayout.visible) return
    if (!docked) updateHead(nowPerf, p.x, p.z, p.driving)
    const cssW = mmLayout.w
    const cssH = mmLayout.h

    if (!mmYawInit) { mmYaw = p.yaw; mmYawInit = true }
    else mmYaw = wrapAngle(mmYaw + wrapAngle(p.yaw - mmYaw) * (1 - Math.exp(-dt * (p.driving ? 8.5 : 10))))

    // Speed-reactive 3D driving camera: smoothly zooms out 1.0x -> 1.85x from 0..180 km/h and shifts look-ahead forward
    // along the car's heading so intersections, turns, and GPS routes read 2-3 SF blocks ahead. Zero work when on foot.
    let targetSpan = BASE_SPAN
    let targetAhead = 0
    let targetTilt = 0.88
    let targetSpeedGlow = 0
    let targetDriftGlow = 0
    if (p.driving) {
      const kmh = p.speed * 3.6
      const driveT = clamp(kmh / 180, 0, 1)
      const speedEase = driveT * (0.45 + 0.55 * driveT)
      targetSpan = BASE_SPAN * (1 + (MAX_DRIVE_ZOOM - 1) * speedEase)
      targetAhead = speedEase * 52
      targetTilt = 0.88 - speedEase * 0.08
      targetSpeedGlow = clamp((kmh - 45) / 135, 0, 1)
      targetDriftGlow = p.drifting ? clamp(0.65 + (p.slip ?? 0) * 0.35, 0, 1) : clamp(((p.slip ?? 0) - 0.25) * 1.4, 0, 0.55)
    } else if (p.flying) {
      targetSpan = clamp(BASE_SPAN + p.speed * 2.2 + 32, BASE_SPAN, BASE_SPAN * MAX_DRIVE_ZOOM)
    }

    // Asymmetric zoom damping: brisk zoom-out under acceleration, calmer zoom-in on braking so corner taps don't jerk the radar.
    const spanRate = targetSpan > mmSpan ? 4.2 : 2.6
    mmSpan += (targetSpan - mmSpan) * (1 - Math.exp(-dt * spanRate))
    if (p.driving || mmLookAhead > 0.05) {
      mmLookAhead += (targetAhead - mmLookAhead) * (1 - Math.exp(-dt * 3.6))
      if (!p.driving && mmLookAhead < 0.05) mmLookAhead = 0
    }
    if (p.driving || Math.abs(mmTilt - 0.88) > 0.001) {
      mmTilt += (targetTilt - mmTilt) * (1 - Math.exp(-dt * 3.2))
      if (!p.driving && Math.abs(mmTilt - 0.88) < 0.001) mmTilt = 0.88
    }
    if (p.driving || mmSpeedNorm > 0.005 || mmDriftNorm > 0.005) {
      mmSpeedNorm += (targetSpeedGlow - mmSpeedNorm) * (1 - Math.exp(-dt * 5.0))
      mmDriftNorm += (targetDriftGlow - mmDriftNorm) * (1 - Math.exp(-dt * (targetDriftGlow > mmDriftNorm ? 11.0 : 4.5)))
      if (!p.driving && mmSpeedNorm < 0.005) mmSpeedNorm = 0
      if (!p.driving && mmDriftNorm < 0.005) mmDriftNorm = 0
    }

    const fwdX = Math.sin(mmYaw), fwdZ = -Math.cos(mmYaw)
    const dpr = Math.min(2, (devicePixelRatio || 1) * hudZoom(mmRoot))
    const w = Math.round(cssW * dpr)
    const h = Math.round(cssH * dpr)
    const routeAlong = progress?.alongM ?? 0
    const destActive = !!destination
    const routeOn = !!route
    const gpuUnchanged =
      hasLastMmVp &&
      w === lastMmW && h === lastMmH &&
      Math.abs(p.x - lastMmPx) < 0.05 && Math.abs(p.z - lastMmPz) < 0.05 &&
      Math.abs(mmYaw - lastMmYaw) < 5e-4 &&
      Math.abs(mmSpan - lastMmSpan) < 0.05 && Math.abs(mmLookAhead - lastMmAhead) < 0.05 &&
      Math.abs(mmTilt - lastMmTilt) < 5e-4 && Math.abs(night - lastMmNight) < 5e-4 &&
      Math.abs(routeAlong - lastMmRoute) < 0.1 &&
      destActive === lastMmDest && routeOn === lastMmRouteOn && !destActive && !routeOn
    let markerHash = 0
    const mmMarkers = opts.markers?.()
    if (mmMarkers && mmMarkers.length) {
      markerHash = mmMarkers.length
      for (let i = 0; i < mmMarkers.length; i++) {
        const m = mmMarkers[i]
        markerHash = (Math.imul(markerHash, 31) + Math.round(m.x * 10)) | 0
        markerHash = (Math.imul(markerHash, 31) + Math.round(m.z * 10)) | 0
      }
    }
    const overlayUnchanged =
      gpuUnchanged &&
      Math.abs(p.yaw - lastMmPYaw) < 5e-4 &&
      Math.abs(mmSpeedNorm - lastMmSpd) < 5e-4 &&
      Math.abs(mmDriftNorm - lastMmDrift) < 5e-4 &&
      !opts.layer &&
      markerHash === lastMmMarkerHash
    // Skip redundant 4x MSAA GPU render + separate queue.submit when the corner HUD minimap terrain camera is static
    // (decoupled from 2D markers so static scenes with landmarks/car markers avoid both GPU and 2D redraws),
    // and cap moving corner HUD radar redraws at ~33 Hz (fullscreen interactive map stays at full native refresh rate).
    if (overlayUnchanged) return
    if (Number.isFinite(lastMmPx) && w === lastMmW && h === lastMmH && nowPerf - lastMmRenderAt < 30.0) return
    const mmCam = mmCamScratch
    mmCam.cx = p.x + fwdX * mmLookAhead
    mmCam.cz = p.z + fwdZ * mmLookAhead
    mmCam.yaw = mmYaw
    mmCam.tilt = mmTilt
    mmCam.span = mmSpan
    mmCam.playerX = p.x
    mmCam.playerZ = p.z
    mmCam.routeAlong = routeAlong
    mmCam.time = time
    mmCam.destActive = destActive
    mmCam.destX = destination?.x ?? 0
    mmCam.destZ = destination?.z ?? 0
    mmCam.night = night
    let vp: Float32Array | null = null
    if (gpuUnchanged) {
      vp = lastMmVp
    } else {
      const t0 = performance.now()
      const rendered = gpu.render(mmGpu, w, h, mmCam)
      renderMs = renderMs * 0.85 + (performance.now() - t0) * 0.15
      if (rendered) {
        lastMmVp.set(rendered)
        hasLastMmVp = true
        vp = lastMmVp
      }
    }
    if (vp) {
      lastMmRenderAt = nowPerf
      lastMmW = w; lastMmH = h; lastMmPx = p.x; lastMmPz = p.z; lastMmYaw = mmYaw; lastMmPYaw = p.yaw
      lastMmSpan = mmSpan; lastMmAhead = mmLookAhead; lastMmTilt = mmTilt; lastMmNight = night; lastMmRoute = routeAlong
      lastMmSpd = mmSpeedNorm; lastMmDrift = mmDriftNorm; lastMmDest = destActive; lastMmRouteOn = routeOn
      lastMmMarkerHash = markerHash
      drawMinimapOverlay(vp, mmCam, p.yaw, mmSpeedNorm, mmDriftNorm, cssW, cssH)
    }
  }

  const setDive = (state: MapDiveState | null) => {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null }
    diveState = state
    if (state) {
      if (isOpen) {
        isOpen = false
        wmHeld.clear()
        wmRoot.classList.remove('open', 'kbd-open')
        wmRoot.removeAttribute('data-kbd')
        html.classList.remove('map-open')
        setModalOpen(false)
        leaveInput?.(); leaveInput = null
      }
      wmRoot.hidden = false
      wmRoot.classList.add('dive')
      html.classList.add('map-dive')
      wmRoot.style.opacity = String(clamp(state.opacity, 0, 1))
      renderDive(state)
      diveDrawn = true
    } else {
      diveDrawn = false
      wmRoot.classList.remove('dive')
      html.classList.remove('map-dive')
      wmRoot.style.removeProperty('opacity')
      if (!isOpen) { wmRoot.hidden = true; releaseWm() }
    }
  }

  const setShiftActive = (active: boolean | null) => {
    shiftOverride = active
    const onShift = readShiftActive()
    if (onShift !== lastRenderedShift) {
      rebuildCategoryPills()
      if (!onShift && searchCategoryId === 'doorsmash') closeSearch(true)
    }
  }

  return {
    get open() { return isOpen },
    get picking() { return isOpen && !!entrySession },
    get opaque() {
      if (diveState) return false
      return isOpen && !!map && performance.now() - openedAt > 220
    },
    get ready() { return !!map },
    get data() { return map },
    get canvas() { return mmGpu },
    get kept() { return gpu.kept(mmGpu) },
    get overlayCanvas() { return mmOv },
    get carPlayDocked() { return carPlayDocked },
    setCarPlayDocked,
    get mode() { return viewMode },
    get destination() { return destination ? { ...destination } : null },
    get waypoints() { return waypoints.map((s) => ({ ...s })) },
    get multiRoute() { return multiRoute },
    get route() { return route },
    get progress() { return progress },
    get places() { return map?.places ?? [] },
    get stats() {
      return {
        nodes: map?.nNodes ?? 0,
        edges: map?.nEdges ?? 0,
        buildings: map?.nBldgs ?? 0,
        places: map?.places.length ?? 0,
        renderMs: Math.round(renderMs * 100) / 100,
        span: Math.round(mmSpan * 10) / 10,
        zoom: Math.round((mmSpan / BASE_SPAN) * 100) / 100,
        lookAhead: Math.round(mmLookAhead * 10) / 10,
      }
    },
    get searchState() {
      return {
        open: searchOpen || searchCommitted,
        query: searchQuery,
        categoryId: searchCategoryId,
        count: searchResults.length,
        total: searchTotal,
        clusters: renderedClusters.length,
        pois: getSearchIndex().pois.length,
      }
    },
    get shiftActive() { return readShiftActive() },
    get sheetState() { return sheetState },
    camera(): MapCameraSnapshot {
      return { cx: wmCam.cx, cz: wmCam.cz, yaw: wmCam.yaw, tilt: wmCam.tilt, span: wmCam.span, extrude: wmCam.extrude }
    },
    setDive,
    openForEntry,
    closeEntry,
    toggle,
    setMode,
    setDestination,
    clearDestination,
    setWaypoints,
    reorderWaypoints,
    clearWaypoints,
    centerOnPlayer,
    search(query: string, sOpts?: { categoryId?: string | null }) {
      runSearch(query, { categoryId: sOpts?.categoryId ?? null, useMapCenter: false, frame: true })
    },
    clearSearch() {
      closeSearch(true)
    },
    setShiftActive,
    setSheetState,
    setMapData(next: MapData) {
      map = next
      featuredPlaces = next.places.filter((p) => p.featured)
      streetLabels = buildStreetLabels(next)
      searchIndex = null
      categoryPillsDirty = true
      wmSearchInput.placeholder = `Search ${next.title}…`
      gpu.setMap(next)
      wmLoading.hidden = true
      rebuildChips()
      if (isOpen || searchOpen || searchCommitted) rebuildCategoryPills()
      if (searchOpen || searchCommitted) renderSearchList()
      if (entrySession && entryTarget) {
        snapEntryCamera(entryTarget)
        pinDropAt = time
      }
      if (opts.engaged()) { mmRoot.hidden = false; invalidateMmLayout() }
      // If a destination or multi-stop route was active before a map refresh, re-route on the new graph.
      if (waypoints.length > 0) recomputeWaypoints()
      else if (destination) setDestination(destination.x, destination.z, destination.name)
    },
    setPlacesData(places: PlacesPayload) {
      placesPayload = places
      searchIndex = null
      categoryPillsDirty = true
      if (isOpen || searchOpen || searchCommitted) rebuildCategoryPills()
      if (searchCommitted) {
        runSearch(searchQuery, { categoryId: searchCategoryId, useMapCenter: false, frame: false })
      } else if (searchOpen) {
        renderSearchList()
      }
    },
    frame,
  }
}
