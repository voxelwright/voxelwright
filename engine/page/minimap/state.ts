// Shared runtime state and cross-module bindings for the minimap & BayOS World Map system.
import type { MapCamera, MapGpu } from "../map-gpu.ts"
import type { GpsRoute, MultiStopRoute, RouteProgress } from "../gps.ts"
import type {
  PinClusterItem, SearchIndex, SearchPoi, SearchRecent, SearchResultItem, SearchSuggestion,
} from "../map-search.ts"
import type { SheetSnap } from "../world-map-ui.ts"
import type { MapData, MapPlace } from "../nav-data.ts"
import type { PlacesPayload } from "../places-data.ts"
import type {
  CornerMark, DestMeta, EntryPickOptions, FullMark, EntryPickTarget, MapDiveState, MapSystemOptions,
  MapWaypoint, StreetLabel,
} from "./types.ts"
import type { glyphSprites } from "./helpers.ts"
import type { MapFriends } from "./friends.ts"
import type { DrawnTarget } from "./pick.ts"

export interface WmCamState {
  cx: number; cz: number; yaw: number; tilt: number; span: number; extrude: number
  tCx: number; tCz: number; tYaw: number; tTilt: number; tSpan: number; tExtrude: number
  vx: number; vz: number
  init: boolean
}

export interface MapDragState {
  id: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  lastT: number
  moved: boolean
  orbit: boolean
}

export interface MapPinchState {
  dist: number
  cx: number
  cy: number
  span0: number
}

export interface MapShared {
  opts: MapSystemOptions
  gpu: MapGpu
  coarse: MediaQueryList
  reducedMotion: MediaQueryList
  html: HTMLElement

  // Minimap HUD DOM
  mmRoot: HTMLDivElement
  mmClip: HTMLElement
  /** The minimap's CSS zoom, as of its last layout read. */
  mmZoom: number
  mmGpu: HTMLCanvasElement
  mmOv: HTMLCanvasElement
  mmKey: HTMLElement
  mmCtx: CanvasRenderingContext2D

  // World Map DOM
  wmRoot: HTMLDivElement
  wmStage: HTMLElement
  wmGpu: HTMLCanvasElement
  wmOv: HTMLCanvasElement
  wmLoading: HTMLElement
  wmCtx: CanvasRenderingContext2D
  wmHead: HTMLElement
  wmSearchCard: HTMLElement
  wmSearchGrab: HTMLButtonElement
  wmSearchInput: HTMLInputElement
  wmSearchClear: HTMLButtonElement
  wmBarClose: HTMLButtonElement
  wmCatStrip: HTMLElement
  wmSearchBody: HTMLElement
  wmFilterBar: HTMLElement
  wmFilterNear: HTMLButtonElement
  wmFilterView: HTMLButtonElement
  wmFilterCount: HTMLElement
  wmSearchScroll: HTMLElement
  wmHoverPill: HTMLElement
  wmSearchHereBtn: HTMLButtonElement
  wmRouteCard: HTMLElement
  wmSheetGrab: HTMLButtonElement
  wmRouteHead: HTMLElement
  wmRouteBadge: HTMLElement
  wmRouteName: HTMLElement
  wmRouteSub: HTMLElement
  wmRouteMeta: HTMLElement
  wmServiceTags: HTMLElement
  wmSheetExtra: HTMLElement
  wmQjList: HTMLElement
  wmQjPill: HTMLButtonElement
  wmVisitBtn: HTMLButtonElement
  wmClearBtn: HTMLButtonElement
  wmBtn2d: HTMLButtonElement
  wmBtn3d: HTMLButtonElement
  wmZoomIn: HTMLButtonElement
  wmZoomOut: HTMLButtonElement
  wmCenterBtn: HTMLButtonElement
  wmCloseBtn: HTMLButtonElement
  wmPlacesEl: HTMLElement
  wmHintEl: HTMLElement
  wmStopsEl: HTMLElement

  // Core map & modal state
  map: MapData | null
  placesPayload: PlacesPayload | null
  searchIndex: SearchIndex | null
  categoryPillsDirty: boolean
  streetLabels: StreetLabel[]
  featuredPlaces: MapPlace[]
  engagedOnce: boolean
  isOpen: boolean
  modalOwned: boolean
  mapOpener: HTMLElement | null
  entrySession: EntryPickOptions | null
  entryTarget: EntryPickTarget | null
  entryOpener: HTMLElement | null
  diveState: MapDiveState | null
  diveDrawn: boolean
  openedAt: number
  hideTimer: ReturnType<typeof setTimeout> | null
  leaveInput: (() => void) | null
  viewMode: '2d' | '3d'
  time: number
  renderMs: number
  shiftOverride: boolean | null
  lastRenderedShift: boolean
  sheetState: SheetSnap
  baseViewportH: number
  destMeta: DestMeta | null

  // Search state
  searchOpen: boolean
  searchCommitted: boolean
  searchQuery: string
  searchCategoryId: string | null
  searchInViewOnly: boolean
  searchResults: SearchResultItem[]
  searchTotal: number
  searchSuggestions: SearchSuggestion[]
  searchAnchor: { x: number; z: number } | null
  searchCamAnchor: { x: number; z: number } | null
  selectedSearchPoiId: string | null
  hoveredSearchPoiId: string | null
  activeRowIndex: number
  renderedClusters: PinClusterItem[]
  hoveredCluster: PinClusterItem | null
  recents: SearchRecent[]

  // Route & waypoint state
  destination: { x: number; z: number; name: string } | null
  waypoints: MapWaypoint[]
  multiRoute: MultiStopRoute | null
  onWaypointsReorder: ((stops: MapWaypoint[]) => void) | null
  route: GpsRoute | null
  progress: RouteProgress | null
  lastRerouteAt: number
  pinDropAt: number

  // Interactive camera & pointer state
  wmCam: WmCamState
  wmHeld: Set<string>
  hoveredPlace: MapPlace | null
  hoveredText: string
  lastHoverAt: number
  /** What the full map drew in its last frame that can be picked, in the order drawn (pick.ts, #3160). Null until it has drawn one since it was opened or its contents changed: nobody can have aimed at anything yet. */
  drawn: DrawnTarget[] | null
  /** The marks of the other players and of the player's own car, as each map last drew them (#2447). */
  cornerMarks: CornerMark[]
  fullMarks: FullMark[]
  friends: MapFriends | null
  drag: MapDragState | null
  pinch: MapPinchState | null
  carPlayDocked: boolean
  glyphs: ReturnType<typeof glyphSprites>

  // Cross-module callbacks (wired during createMapSystem initialization)
  nearestHood: (x: number, z: number) => string | null
  isMobileLayout: () => boolean
  setModalOpen: (on: boolean) => void
  readShiftActive: () => boolean
  setCloseButtonContent: (label: string, keyLabel: string) => void
  updateHint: () => void
  invalidateMmLayout: () => void

  stopColor: (kind?: MapWaypoint['kind'], accent?: string) => string
  syncStopsPanel: () => void
  rebuildQuickJumpSheet: () => void
  syncSheetVisibility: () => void
  setSheetState: (next: SheetSnap) => void
  syncRouteCard: () => void
  selectEntrySpot: (next: EntryPickTarget, pan?: boolean) => void
  rebuildChips: () => void
  clampTargetToMap: () => void
  frameRouteOrPoint: (dx: number, dz: number) => void
  setDestination: (x: number, z: number, name?: string, meta?: DestMeta) => GpsRoute | null
  clearDestination: () => void
  recomputeWaypoints: () => MultiStopRoute | null
  setWaypoints: (stops: readonly MapWaypoint[], wOpts?: { onReorder?: (stops: MapWaypoint[]) => void }) => MultiStopRoute | null
  reorderWaypoints: (fromIndex: number, toIndex: number) => MultiStopRoute | null
  clearWaypoints: () => void
  centerOnPlayer: () => void
  setMode: (mode: '2d' | '3d') => void
  snapEntryCamera: (target: EntryPickTarget) => void
  releaseWm: () => void
  /** What was drawn and what was pointed at are of no more use: the map closes, opens for something else, or shows other things. */
  forgetPointed: () => void
  cancelEntry: () => void
  closeEntry: () => void
  openForEntry: (options: EntryPickOptions) => void
  toggle: (next?: boolean) => void
  closeWorldMap: () => void
  handleWorldMapKey: (code: string, e: KeyboardEvent) => boolean
  buildWmCamera: () => MapCamera

  getSearchIndex: () => SearchIndex
  bindSnapSheet: (
    sheetEl: HTMLElement,
    grabEl: HTMLElement,
    handlers: {
      isMid: () => boolean
      canDismiss: () => boolean
      onSnap: (snap: 'collapsed' | 'mid') => void
      onDismiss: () => void
    },
  ) => void
  syncVirtualKeyboard: () => void
  updateSearchHereVisibility: () => void
  selectSearchPoi: (poi: SearchPoi, fromList?: boolean) => void
  rebuildCategoryPills: () => void
  syncSearchUi: () => void
  runSearch: (query: string, optsSearch?: { categoryId?: string | null; useMapCenter?: boolean; frame?: boolean; recordRecent?: boolean }) => void
  closeSearch: (clearResults?: boolean, fromSearchUi?: boolean) => void
  focusSearch: () => void
  renderSearchList: () => void

  drawMinimapOverlay: (vp: Float32Array, cam: MapCamera, playerYaw: number, speedGlow: number, driftGlow: number, cssWArg?: number, cssHArg?: number) => void
  drawFullscreenOverlay: (vp: Float32Array, cam: MapCamera, playerYaw: number) => void
  drawDiveOverlay: (vp: Float32Array, state: MapDiveState) => void
  frame: (dtRaw: number) => void
}
