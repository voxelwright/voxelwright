// In-game Game-Use execution runtime (#98).
// Runs inside the game page (both live user tabs AND headless Chrome), connects to Studio Bridge's
// `/studio/ws/game`, executes every native MCP Game-Use command directly against `globalThis.engine`
// & `engine.recorder`, detects live human input for instant `SessionControl` takeover, and maintains
// an optional rolling WebM video ring buffer for `F10` ("What Just Happened?") & `game_record_*`.
import type { BufferFrame } from '../buffer-qa.ts'
import type { StructuralPaceBudgets, StructuralPaceSnapshot, StructuralPaceVerdict } from '../pace-probe.ts'
import type { PieceDebugView } from '../pieces.ts'
import type { PickInfo, VehicleSnap } from '../recorder.ts'
import type { StudioExtensionRegistry } from './ext.ts'
import type { GameBookmark, StudioControlState, StudioCtx, StudioEngineHandle } from './types.ts'

const HEAT_FLAG = 4 // march.ts HEAT bit
const SHADOWS_FLAG = 1
const MIRRORS_FLAG = 2
const MAX_BRIDGE_FRAME_BYTES = 16 << 20 // engine/studio/ws-server.ts

function serializeBufferFrame({ width, height, samples, vis0 }: BufferFrame) {
  return {
    width,
    height,
    samples: Array.from(samples),
    ...(vis0 ? { vis0: { kind: vis0.kind, values: Array.from(vis0.values) } } : {}),
  }
}

/**
 * True when world streaming AND blast replies have both settled (`test/kit.mjs` `still()`):
 * `world.stats.wanted === 0 && stale === 0 && ready > 0 && !engine.settling` (#391).
 */
export function isWorldSettled(engine: {
  settling?: boolean
  world?: { stats?: { wanted?: number; stale?: number; ready?: number } }
}): boolean {
  if (engine.settling) return false
  const s = engine.world?.stats
  if (!s) return true
  return s.wanted === 0 && s.stale === 0 && (s.ready ?? 0) > 0
}

/** Put on the page by `mirrorPage` (engine/test/lib/mirror.ts), which only a mirrored headless session has. */
type MirrorFlush = (timeoutMs?: number) => Promise<boolean>

/**
 * The canvas a video is recorded from. Headless Chrome on an NVIDIA card films a WebGPU canvas black, so where the page is
 * mirrored it is the 2D copy laid after the world's canvas, once that has a size; else the canvas itself (#3004).
 */
export function pickRecordingCanvas(
  canvas: HTMLCanvasElement,
  root: ParentNode | null = typeof document !== 'undefined' ? document : null,
): { target: HTMLCanvasElement; source: 'mirror' | 'canvas' } {
  const usable = (el: Partial<HTMLCanvasElement> | null | undefined): el is HTMLCanvasElement =>
    el?.dataset?.hwOverlay === 'mirror' && typeof el.captureStream === 'function' && (el.width ?? 0) > 0 && (el.height ?? 0) > 0
  const next = canvas.nextElementSibling
  if (usable(next)) return { target: next, source: 'mirror' }
  const laid = root?.querySelector?.('body > canvas[data-hw-overlay="mirror"]')
  if (usable(laid)) return { target: laid, source: 'mirror' }
  return { target: canvas, source: 'canvas' }
}

/** Applies a weather preset through `weather.ts` `sky.set(w)` (falling back to `setWeather` if present). Returns whether applied (#391). */
export function applyWeather(
  engine: { realmControls?: { sky?: { readonly shared?: boolean; set?(w: string): void; setWeather?(w: string): void } } },
  weather: string,
): boolean {
  const sky = engine.realmControls?.sky
  // (A shared city's sky is its server's.)
  if (sky?.shared) return false
  if (sky && typeof sky.set === 'function') {
    sky.set(weather)
    return true
  }
  if (sky && typeof sky.setWeather === 'function') {
    sky.setWeather(weather)
    return true
  }
  return false
}

/** Applies a Studio `ignite` or `place` world edit and records it on `engine.recorder` so traces/replays see it (#391, #435). */
export function applyWorldEdit(
  engine: {
    replayEdit?: (edit: { op: 'ignite' | 'place'; at?: [number, number, number]; radius?: number; kind?: number }) => void
    recorder?: { edit?: (edit: { op: 'ignite' | 'place'; at?: [number, number, number]; radius?: number; kind?: number }) => void }
  },
  opName: 'ignite' | 'place',
  params: { at?: unknown; radius?: unknown; kind?: unknown },
): { op: 'ignite' | 'place'; at: [number, number, number]; radius?: number; kind?: number } {
  const at = Array.isArray(params.at) && params.at.length === 3 ? params.at.map(Number) as [number, number, number] : null
  if (!at) throw new Error(`game_world op "${opName}" requires at: [x, y, z] in world cells`)
  if (typeof engine.replayEdit !== 'function') throw new Error(`engine.replayEdit is unavailable for ${opName} at a specific cell`)
  const edit: { op: 'ignite' | 'place'; at: [number, number, number]; radius?: number; kind?: number } = {
    op: opName,
    at,
    ...(typeof params.radius === 'number' ? { radius: params.radius } : {}),
    ...(opName === 'place' && typeof params.kind === 'number' ? { kind: params.kind } : {}),
  }
  engine.replayEdit(edit)
  engine.recorder?.edit?.(edit)
  return edit
}

/** CSP-safe property path reader for live tabs (no eval / new Function required). */
function readEngineExpr(engine: StudioEngineHandle, raw: string): unknown {
  const s = raw.trim()
  const neg = s.startsWith('!')
  const expr = neg ? s.slice(1).trim() : s
  const cmp = /^([a-zA-Z0-9_.]+)\s*(===|!==|==|!=|>=|<=|>|<)\s*(-?\d+(?:\.\d+)?|true|false|null|'[^']*'|"[^"]*")$/.exec(expr)
  const resolvePath = (path: string): unknown => {
    const clean = path.startsWith('engine.') ? path.slice(7) : path === 'engine' ? '' : path
    let cur: unknown = engine
    for (const part of clean.split('.').filter(Boolean)) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
      cur = (cur as Record<string, unknown>)[part]
    }
    return cur
  }
  if (cmp) {
    const lhs = resolvePath(cmp[1])
    const op = cmp[2]
    const rawRhs = cmp[3]
    const rhs = rawRhs === 'true' ? true : rawRhs === 'false' ? false : rawRhs === 'null' ? null
      : (rawRhs.startsWith("'") || rawRhs.startsWith('"')) ? rawRhs.slice(1, -1) : Number(rawRhs)
    let res = false
    if (op === '===' || op === '==') res = lhs === rhs
    else if (op === '!==' || op === '!=') res = lhs !== rhs
    else if (op === '>') res = Number(lhs) > Number(rhs)
    else if (op === '>=') res = Number(lhs) >= Number(rhs)
    else if (op === '<') res = Number(lhs) < Number(rhs)
    else if (op === '<=') res = Number(lhs) <= Number(rhs)
    return neg ? !res : res
  }
  if (/^[a-zA-Z0-9_.]+$/.test(expr)) {
    const val = resolvePath(expr)
    return neg ? !val : val
  }
  throw new Error('Live tabs enforce strict CSP (no unsafe-eval). Use dotted engine paths (e.g. engine.pose.x or engine.frameMs < 33), or spawn a headless session for arbitrary JS eval.')
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const rad = (deg: number) => (deg * Math.PI) / 180
const deg = (r: number) => (r * 180) / Math.PI
/** World cells per metre: recorder keyframes, picks and edits are in 10 cm cells; `engine.pose` is in metres. */
const CELLS_PER_M = 10

/** What the play HUD and the realm's controls offer beyond StudioEngineHandle (types.ts), read only where present. */
type Box = { left: number; top: number; right: number; bottom: number }
type PlayEngine = StudioEngineHandle & {
  playHud?: { mode: string | null; body?(): Box | null; parts?(): Box[] }
  explore?: { readonly state: string; go(): Promise<void>; back(): Promise<void> }
  phone?: { readonly open: boolean; readonly activeAppId: string | null; readonly apps: readonly { id: string; name?: string }[]; openPhone(appId?: string): void; closePhone(): void }
}

/** HUD controls always measured (test/sf-hud.mjs's list, the tool bar, notices and Studio's pill), beside every painted element (`hudElements`). */
const HUD_CONTROLS = [
  '#tools > button', '#hud', '#notices > *', '#where', '#minimap', '#card', '#ask-row', '#aim',
  '#realm .cue.on', '#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey)', '#realm .held', '#realm .fold', '#realm .sky', '#realm .tools button',
  '#realm .egg-line', '#realm .wheel .slot', '#realm .stick.on',
  '#first .credits', '#first .corner a',
  '[data-panel="wand-take"] button', '[data-panel="living"] button', '[data-panel="living"] .vx-recess', '[data-panel="living"] .dt-wheel',
  '[data-panel="drive-hud"]', '[data-panel="radio-yt"]', '[data-panel="studio"] .vw-studio-pill',
].join(', ')

/** A short, specific name for an element: its id, else its panel and classes (and which of its siblings it is). */
function describeElement(el: Element): string {
  if (el.id) return `#${el.id}`
  const own = [...el.classList].filter((c) => !c.startsWith('vx-')).map((c) => `.${c}`).join('')
  const panel = el.closest<HTMLElement>('[data-panel]')?.dataset.panel
  const holder = el.parentElement?.closest('[id]')?.id
  const scope = panel ? `[data-panel="${panel}"] ` : holder ? `#${holder} ` : ''
  const act = el.getAttribute('data-act')
  const tag = el.tagName.toLowerCase()
  const siblings = el.parentElement ? [...el.parentElement.children].filter((c) => c.tagName === el.tagName) : []
  const nth = !own && !act && siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(el) + 1})` : ''
  return `${scope}${tag}${own}${act ? `[data-act="${act}"]` : ''}${nth}`
}

/**
 * What a person sees over the picture, as test/sf-hud.mjs `measure` finds it: every element that paints something of
 * its own (text, a fill, a border, a shadow, a picture, a voxel kit face), taken as the control it belongs to (its
 * button or key), plus the named HUD controls. Not the world's canvas, nothing hidden, no layer over most of the
 * screen, and none of Studio's own panels but its pill.
 */
function hudElements(canvas: HTMLCanvasElement): HTMLElement[] {
  const vw = innerWidth, vh = innerHeight
  const out = new Set<HTMLElement>()
  const shows = (el: HTMLElement) => !el.closest('[hidden]') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  const studio = (el: HTMLElement) => !!el.closest('[data-panel="studio-bug"]') || (!!el.closest('[data-panel="studio"]') && !el.closest('.vw-studio-pill'))
  for (const el of document.querySelectorAll<HTMLElement>(HUD_CONTROLS)) if (shows(el)) out.add(el)
  for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
    if (el === canvas || el.classList.contains('vx-canvas') || ['STYLE', 'SCRIPT', 'LINK', 'TEMPLATE'].includes(el.tagName) || studio(el) || !shows(el)) continue
    const r = el.getBoundingClientRect()
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh || r.width * r.height > vw * vh * 0.4) continue
    const cs = getComputedStyle(el)
    const own = el.hasAttribute('data-vx-live') || el.tagName === 'IMG' || el.tagName === 'svg' || el.tagName === 'CANVAS'
      || [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim())
      || cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none' || parseFloat(cs.borderTopWidth) > 0 || cs.boxShadow !== 'none'
    if (!own) continue
    const control = el.closest<HTMLElement>('button, a, [role="button"], .vx-button, [data-act]')
    out.add(control && shows(control) ? control : el)
  }
  // An element inside another one measured is that one's part, unless it pokes out of it.
  return [...out].filter((el) => ![...out].some((o) => o !== el && o.contains(el) && (() => {
    const a = el.getBoundingClientRect(), b = o.getBoundingClientRect()
    return a.left >= b.left - 0.5 && a.top >= b.top - 0.5 && a.right <= b.right + 0.5 && a.bottom <= b.bottom + 0.5
  })()))
}

/** An element's box as it shows: cut by every ancestor that clips or scrolls (the tool bar scrolls on a phone), or null where nothing of it shows. */
function visibleBox(el: Element): Box | null {
  const r = el.getBoundingClientRect()
  // A kit part drawn in voxels stands up and to the left of its face by half its height, a voxel past it all round
  // (kit SPEC: --vx-face-z, SHEAR 0.5), where its voxel canvas is drawn: as test/sf-hud.mjs measures it.
  const cv = el.hasAttribute('data-vx-live') ? el.querySelector(':scope > .vx-canvas') : null
  const live = !!cv && cv.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  const cs = live ? getComputedStyle(el) : null
  const vx = cs ? parseFloat(cs.getPropertyValue('--vx')) || 4 : 0
  const lift = cs ? (parseFloat(cs.getPropertyValue('--vx-face-z')) || 0) * 0.5 * vx : 0
  let box: Box = { left: r.left - lift - vx, top: r.top - lift - vx, right: r.right + vx, bottom: r.bottom + vx }
  for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
    const cs = getComputedStyle(up)
    if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue
    const c = up.getBoundingClientRect()
    if (cs.overflowX !== 'visible') box = { ...box, left: Math.max(box.left, c.left), right: Math.min(box.right, c.right) }
    if (cs.overflowY !== 'visible') box = { ...box, top: Math.max(box.top, c.top), bottom: Math.min(box.bottom, c.bottom) }
  }
  return box.right - box.left > 2 && box.bottom - box.top > 2 ? box : null
}

/** The safe area as the page's CSS has it (env(safe-area-inset-*)), in CSS px. */
function safeAreaInsets(): { top: number; right: number; bottom: number; left: number } {
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;inset:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)'
  document.body.append(probe)
  const cs = getComputedStyle(probe)
  const insets = { top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0, bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0 }
  probe.remove()
  return insets
}

/**
 * The vehicles of a flight-recorder keyframe within `radiusM` of the pose, nearest first (at most 24). Keyframe cars
 * are in 10 cm cells (recorder.ts VehicleSnap); `at` and `distanceM` are in metres, as `engine.pose` is.
 */
export function vehiclesNear(cars: readonly VehicleSnap[], pose: { x: number; z: number }, radiusM: number) {
  return cars
    .map((c) => {
      const x = c.x / CELLS_PER_M, y = c.y / CELLS_PER_M, z = c.z / CELLS_PER_M
      return {
        ref: `vehicle:${c.id}`,
        id: c.id,
        kind: c.kind,
        name: c.name,
        model: c.model,
        at: [Number(x.toFixed(1)), Number(y.toFixed(1)), Number(z.toFixed(1))],
        kmh: Number(((c.v / CELLS_PER_M) * 3.6).toFixed(1)), // v is cells a second, as recorder.ts's own km/h has it
        road: c.road,
        distanceM: Number(Math.hypot(x - pose.x, z - pose.z).toFixed(1)),
      }
    })
    .filter((v) => v.distanceM <= radiusM)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, 24)
}

/** The tool bar's names in order (hud.ts writes each button as its number, then its name). */
function toolNames(): string[] {
  return [...document.querySelectorAll<HTMLElement>('#tools > button')].map((b) =>
    [...b.childNodes].filter((n) => !(n instanceof HTMLElement && n.tagName === 'I')).map((n) => n.textContent ?? '').join('').trim(),
  ).filter(Boolean)
}

/** A tool by 0-based index, its number as a string, or its name (any case, spaces/dashes/underscores alike). */
export function resolveToolIndex(tool: unknown, names: readonly string[]): number {
  const norm = (t: string) => t.toLowerCase().replace(/[\s_-]+/g, ' ').trim()
  const listed = names.map((n, i) => `${i}: ${n}`).join(', ')
  if (typeof tool === 'number' || (typeof tool === 'string' && /^\d+$/.test(tool.trim()))) {
    const i = Number(tool)
    if (!Number.isInteger(i) || i < 0 || (names.length > 0 && i >= names.length)) throw new Error(`No tool at index ${String(tool)}. Tools: ${listed || 'none listed'}`)
    return i
  }
  if (typeof tool !== 'string' || !tool.trim()) throw new Error(`pickTool needs tool: an index or a name. Tools: ${listed || 'none listed'}`)
  const want = norm(tool)
  const exact = names.findIndex((n) => norm(n) === want)
  if (exact >= 0) return exact
  const starts = names.map((n, i) => [norm(n), i] as const).filter(([n]) => n.startsWith(want))
  if (starts.length === 1) return starts[0][1]
  throw new Error(`Unknown tool "${tool}"${starts.length > 1 ? ' (ambiguous)' : ''}. Tools: ${listed || 'none listed'}`)
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => r()))
}

/** Captures the live WebGPU canvas as a PNG data URL on the next rendered frame. */
async function grabCanvasPng(canvas: HTMLCanvasElement): Promise<{ dataUrl: string; width: number; height: number }> {
  await nextAnimationFrame()
  await nextAnimationFrame()
  const dataUrl = canvas.toDataURL('image/png')
  return { dataUrl, width: canvas.width, height: canvas.height }
}

/** Converts `engine.farIds([w, h])` 4-byte building/face buffer into a false-color PNG data URL. */
function encodeFarIdsPng(bytes: Uint8Array, w: number, h: number): string {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx2d = c.getContext('2d')!
  const img = ctx2d.createImageData(w, h)
  for (let i = 0; i < w * h; i++) {
    const o = i * 4
    const id = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16)
    const face = bytes[o + 3]
    if (id === 0 && face === 0) {
      img.data[o] = 12; img.data[o + 1] = 18; img.data[o + 2] = 30; img.data[o + 3] = 255
    } else if (face === 6) {
      img.data[o] = 64; img.data[o + 1] = 178; img.data[o + 2] = 132; img.data[o + 3] = 255
    } else {
      img.data[o] = ((id * 73) & 191) + 48
      img.data[o + 1] = ((id * 151 + face * 37) & 191) + 48
      img.data[o + 2] = ((id * 227) & 191) + 48
      img.data[o + 3] = 255
    }
  }
  ctx2d.putImageData(img, 0, 0)
  return c.toDataURL('image/png')
}

export interface AgentBridgeHandle {
  readonly sessionId: string
  readonly control: StudioControlState
  readonly connected: boolean
  captureBookmark(): GameBookmark
  teleportToBookmark(b: GameBookmark): void
  captureFrame(mode?: 'color' | 'heat' | 'farIds' | PieceDebugView): Promise<{ dataUrl: string; width: number; height: number; mode: string }>
  pickAt(u?: number, v?: number): Promise<PickInfo & { farBuildingId?: number | null; farFace?: number | null; assetPick?: unknown }>
  takeControl(): void
  releaseControl(): void
  startRollingVideo(fps?: number): boolean
  stopRollingVideo(): void
  snapshotRollingVideoBase64(): Promise<{ base64: string; mimeType: string; durationMs: number } | null>
  syncTools(): void
  dispose(): void
}

export function createAgentBridge(opts: {
  engine: StudioEngineHandle
  canvas: HTMLCanvasElement
  bridgeUrl: string | null
  secret: string | null
  requestedSessionId?: string | null
  headless: boolean
  registry: StudioExtensionRegistry
  getCtx: () => StudioCtx
  onControlChange: (control: StudioControlState) => void
  onAgentActivity: (info: { agentId: string; op: string }) => void
}): AgentBridgeHandle {
  const { canvas, bridgeUrl, secret, headless, registry } = opts
  const engine = opts.engine as PlayEngine
  const enginePace = () => (engine as unknown as {
    pace?: {
      structural?: () => StructuralPaceSnapshot
      resetWindow?: () => void
      hook?: () => { hooked: boolean; installed: boolean; missing: string[] }
      analyseStructural?: (snap: StructuralPaceSnapshot, budgets?: StructuralPaceBudgets) => StructuralPaceVerdict
      extension?: () => Parameters<StudioExtensionRegistry['register']>[0]
    }
  }).pace
  if (!registry.list().some((e) => e.id === 'pace')) {
    const ext = enginePace()?.extension?.()
    if (ext) registry.register(ext)
  }
  // Uncaught errors in this page, for a live tab's status (a headless session's are also seen by the hub's browser).
  const pageErrors: Array<{ at: string; message: string }> = []
  let pageErrorCount = 0
  const notePageError = (message: string) => {
    pageErrorCount++
    pageErrors.push({ at: new Date().toISOString(), message: message.slice(0, 400) })
    if (pageErrors.length > 20) pageErrors.shift()
  }
  const onWindowError = (e: ErrorEvent) => notePageError(e.message || String(e.error ?? 'error'))
  const onRejection = (e: PromiseRejectionEvent) => notePageError(`unhandled rejection: ${e.reason instanceof Error ? e.reason.message : String(e.reason)}`)
  addEventListener('error', onWindowError)
  addEventListener('unhandledrejection', onRejection)
  let sessionId = opts.requestedSessionId || `local_${crypto.randomUUID().slice(0, 8)}`
  let control: StudioControlState = {
    owner: headless ? null : 'human',
    agentId: null,
    generation: 0,
    closed: false,
    humanInControl: !headless,
    lastHumanActivityAt: null,
  }
  let ws: WebSocket | null = null
  let disposed = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  // Active explicit recording (`game_record_start` / `game_record_stop`)
  let activeRec: { recorder: MediaRecorder; chunks: Blob[]; startedAt: number } | null = null
  /** A start is waiting for the mirror's frame: another is refused meanwhile. */
  let recordStarting = false
  // Rolling 15-second video ring buffer for `F10` ("What Just Happened?")
  let rollingRec: MediaRecorder | null = null
  const rollingChunks: Array<{ at: number; blob: Blob }> = []

  const getMode = (): 'flying' | 'foot' | 'riding' =>
    engine.alive?.riding ? 'riding' : engine.me?.on ? 'foot' : 'flying'

  const captureBookmark = (): GameBookmark => {
    const p = engine.pose
    const yawDeg = Number(deg(p.yaw).toFixed(2))
    const pitchDeg = Number(deg(p.pitch).toFixed(2))
    const at: [number, number, number] = [Number(p.x.toFixed(2)), Number(p.y.toFixed(2)), Number(p.z.toFixed(2))]
    const look: [number, number] = [yawDeg, pitchDeg]
    const weather = engine.realmControls?.sky?.weather ?? (engine.rain > 0.1 ? 'rain' : engine.fog > 0.25 ? 'fog' : 'clear')
    const realm = new URLSearchParams(location.search).get('realm')
    const u = new URL(location.pathname, location.origin)
    u.searchParams.set('fly', '0')
    u.searchParams.set('at', at.join(','))
    u.searchParams.set('look', look.join(','))
    if (engine.hour !== null && engine.hour !== undefined) u.searchParams.set('hour', String(Number(engine.hour.toFixed(2))))
    if (weather) u.searchParams.set('weather', weather)
    if (realm) u.searchParams.set('realm', realm)
    return {
      at,
      look,
      hour: engine.hour ?? null,
      weather,
      rain: Number((engine.rain ?? 0).toFixed(2)),
      fog: Number((engine.fog ?? 0).toFixed(2)),
      scale: Number((engine.scale ?? 1).toFixed(2)),
      flags: engine.flags ?? 0,
      mode: getMode(),
      realm,
      reproUrl: u.toString(),
      where: document.querySelector('#where > div')?.textContent?.trim() || undefined,
      capturedAt: new Date().toISOString(),
    }
  }

  const teleportToBookmark = (b: GameBookmark) => {
    engine.recorder?.noteTeleport?.({ reason: 'teleport' })
    if (engine.alive?.riding) engine.alive.mount(null)
    if (b.mode === 'flying' && engine.me?.on) engine.me.walk(false)
    engine.pose.x = b.at[0]
    engine.pose.y = b.at[1]
    engine.pose.z = b.at[2]
    engine.pose.yaw = rad(b.look[0])
    engine.pose.pitch = rad(b.look[1])
    if (b.hour !== undefined) engine.hour = b.hour
    if (typeof b.rain === 'number') engine.rain = b.rain
    if (typeof b.fog === 'number') engine.fog = b.fog
    if (b.weather) applyWeather(engine, b.weather)
    if (typeof b.flags === 'number') engine.flags = b.flags
  }

  const captureFrame = async (mode: 'color' | 'heat' | 'farIds' | PieceDebugView = 'color') => {
    if (mode === 'farIds' && typeof engine.farIds === 'function') {
      const w = Math.min(640, Math.max(160, Math.round(canvas.width / 2)))
      const h = Math.min(360, Math.max(90, Math.round(canvas.height / 2)))
      const bytes = await engine.farIds([w, h])
      return { dataUrl: encodeFarIdsPng(bytes, w, h), width: w, height: h, mode }
    }
    if (mode === 'heat') {
      const prev = engine.flags
      const wasPaused = engine.resting
      engine.flags = prev | HEAT_FLAG
      if (wasPaused) engine.pause(false)
      try {
        const shot = await grabCanvasPng(canvas)
        return { ...shot, mode }
      } finally {
        engine.flags = prev
        if (wasPaused) engine.pause(true)
      }
    }
    if ((mode === 'beauty' || mode === 'role' || mode === 'material' || mode === 'atlas' || mode === 'normal' || mode === 'deform') && engine.falling) {
      const prev = engine.falling.debugView
      const wasPaused = engine.resting
      engine.falling.debugView = mode
      if (wasPaused) engine.pause(false)
      try {
        const shot = await grabCanvasPng(canvas)
        return { ...shot, mode }
      } finally {
        engine.falling.debugView = prev
        if (wasPaused) engine.pause(true)
      }
    }
    const shot = await grabCanvasPng(canvas)
    return { ...shot, mode: 'color' }
  }

  const pickAt = async (u = 0.5, v = 0.5) => {
    const base: PickInfo = (await engine.recorder?.pickAt([u, v])) ?? {
      distanceM: 0,
      cell: [Math.round(engine.pose.x * 10), Math.round(engine.pose.y * 10), Math.round(engine.pose.z * 10)],
      material: 0,
      colour: 0,
    }
    let farBuildingId: number | null = null
    let farFace: number | null = null
    if (typeof engine.farIds === 'function') {
      try {
        const w = 160, h = 90
        const bytes = await engine.farIds([w, h])
        const px = Math.max(0, Math.min(w - 1, Math.floor(u * w)))
        const py = Math.max(0, Math.min(h - 1, Math.floor(v * h)))
        const o = (py * w + px) * 4
        const id = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16)
        const face = bytes[o + 3]
        if (id > 0 && face >= 1 && face <= 5) {
          farBuildingId = id
          farFace = face
        }
      } catch { /* optional */ }
    }
    const assetPick = engine.workbench ? await engine.workbench.pick(u, v) : undefined
    return { ...base, farBuildingId, farFace, ...(assetPick && 'hit' in assetPick && assetPick.hit ? { assetPick } : {}) }
  }

  const buildStatus = () => {
    const recSummary = engine.recorder?.summary?.() ?? null
    return {
      sessionId,
      headless,
      control,
      url: location.href.split('#')[0],
      mode: getMode(),
      pose: {
        x: Number(engine.pose.x.toFixed(2)),
        y: Number(engine.pose.y.toFixed(2)),
        z: Number(engine.pose.z.toFixed(2)),
        yawDeg: Number(deg(engine.pose.yaw).toFixed(2)),
        pitchDeg: Number(deg(engine.pose.pitch).toFixed(2)),
      },
      tool: engine.tool,
      tools: toolNames(),
      hour: engine.hour,
      rain: engine.rain,
      fog: engine.fog,
      scale: engine.scale,
      flags: engine.flags,
      settling: engine.settling,
      settled: isWorldSettled(engine),
      paused: engine.resting,
      coreReverted: Boolean(engine.coreReverted || engine.world?.coreReverted),
      perf: {
        frameMs: Number((engine.frameMs ?? 0).toFixed(2)),
        gpuMs: Number((engine.gpuMs ?? 0).toFixed(2)),
        totalGpuMs: Number((engine.totalGpuMs ?? engine.gpuPassMs?.totalGpuMs ?? engine.gpuMs ?? 0).toFixed(2)),
        cpuMs: Number((engine.cpuMs ?? 0).toFixed(2)),
        fps: engine.frameMs > 0 ? Math.round(1000 / engine.frameMs) : 0,
      },
      gpuFaults: engine.gpu?.faults?.length ?? 0,
      anomalies: recSummary?.anomalyCount ?? 0,
      criticalAnomalies: recSummary?.criticalCount ?? 0,
      where: document.querySelector('#where > div')?.textContent?.trim() || null,
      explore: engine.explore?.state ?? null,
      phoneOpen: engine.phone?.open ?? null,
      hudMode: engine.playHud?.mode ?? null,
      viewport: [innerWidth, innerHeight],
      pageErrors: pageErrorCount,
      recentPageErrors: pageErrors.slice(-3),
    }
  }

  const executeOp = async (op: string, params: Record<string, unknown>): Promise<unknown> => {
    switch (op) {
      case 'status':
        return buildStatus()

      case 'snapshot': {
        const radiusM = Number(params.radiusM ?? 80)
        const status = buildStatus()
        const bookmark = captureBookmark()
        const trace = (await engine.recorder?.snapshot?.({ reason: 'mcp-snapshot', pick: false })) ?? null
        const lastKf = trace?.keyframes?.[trace.keyframes.length - 1] ?? null
        const nearbyVehicles = vehiclesNear(lastKf?.cars ?? [], engine.pose, radiusM)

        const hudButtons = [...document.querySelectorAll<HTMLElement>('button:not([hidden]), [role="button"]:not([hidden])')]
          .filter((el) => el.offsetParent !== null && !el.closest('[data-panel="studio"]'))
          .slice(0, 30)
          .map((el, i) => {
            const r = el.getBoundingClientRect()
            return {
              ref: `hud:${i}`,
              label: (el.getAttribute('aria-label') || el.textContent || el.title || '').trim().slice(0, 60),
              rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
            }
          })

        const pick = await pickAt(0.5, 0.5).catch(() => null)
        let imageBase64: string | undefined
        if (params.includeImage || params.save) {
          const shot = await captureFrame('color')
          imageBase64 = shot.dataUrl
        }
        return {
          status,
          bookmark,
          crosshairPick: pick,
          nearbyVehicles,
          hudControls: hudButtons,
          anomalies: (trace?.anomalies ?? []).slice(-12),
          gpuFaults: (engine.gpu?.faults ?? []).slice(-10),
          worldStats: engine.world?.stats ?? null,
          ...(imageBase64 ? { imageBase64, imageMimeType: 'image/png', imageKind: 'canvas' } : {}),
        }
      }

      case 'frame': {
        const raw = String(params.mode ?? 'color')
        const mode = (raw === 'heat' || raw === 'farIds' || raw === 'beauty' || raw === 'role' || raw === 'material' || raw === 'atlas' || raw === 'normal' || raw === 'deform' ? raw : 'color')
        const shot = await captureFrame(mode)
        return {
          mode: shot.mode,
          width: shot.width,
          height: shot.height,
          bookmark: captureBookmark(),
          imageBase64: shot.dataUrl,
          imageMimeType: 'image/png',
        }
      }

      case 'bufferCapture': {
        if (!engine.captureBuffers) {
          return { available: false, reason: 'The renderer has no buffer capture hook.' }
        }
        const capture = await engine.captureBuffers()
        if (!capture) return { available: false, reason: 'The renderer has no frame available to capture.' }
        return {
          available: true,
          capture: {
            ...serializeBufferFrame(capture),
            ...(capture.previous ? { previous: serializeBufferFrame(capture.previous) } : {}),
          },
        }
      }

      case 'pick': {
        const u = typeof params.u === 'number' ? Math.max(0, Math.min(1, params.u)) : 0.5
        const v = typeof params.v === 'number' ? Math.max(0, Math.min(1, params.v)) : 0.5
        return pickAt(u, v)
      }

      case 'camera': {
        if (params.mode === 'flying' && engine.me?.on) engine.me.walk(false)
        if (params.mode === 'foot' && engine.me && !engine.me.on) engine.me.walk(true)
        if (Array.isArray(params.at) && params.at.length === 3) {
          engine.pose.x = Number(params.at[0])
          engine.pose.y = Number(params.at[1])
          engine.pose.z = Number(params.at[2])
        }
        if (Array.isArray(params.look) && params.look.length === 2) {
          engine.pose.yaw = rad(Number(params.look[0]))
          engine.pose.pitch = rad(Number(params.look[1]))
        }
        if (Array.isArray(params.lookAt) && params.lookAt.length === 3) {
          const dx = Number(params.lookAt[0]) - engine.pose.x
          const dy = Number(params.lookAt[1]) - engine.pose.y
          const dz = Number(params.lookAt[2]) - engine.pose.z
          const horiz = Math.hypot(dx, dz)
          engine.pose.yaw = Math.atan2(dx, -dz)
          engine.pose.pitch = Math.atan2(dy, Math.max(0.001, horiz))
        }
        if (typeof params.fov === 'number') engine.fov = Math.max(20, Math.min(120, params.fov))
        await nextAnimationFrame()
        return { bookmark: captureBookmark() }
      }

      case 'act': {
        const action = String(params.action ?? '')
        if (action === 'press' && typeof params.code === 'string') {
          const dur = Math.max(30, Math.min(10_000, Number(params.durationMs ?? 120)))
          dispatchEvent(new KeyboardEvent('keydown', { code: params.code, bubbles: true }))
          engine.input.hold(params.code, true)
          await sleep(dur)
          engine.input.hold(params.code, false)
          dispatchEvent(new KeyboardEvent('keyup', { code: params.code, bubbles: true }))
          return { ok: true, action, code: params.code, durationMs: dur, pose: captureBookmark().at }
        }
        if (action === 'hold' && typeof params.code === 'string') {
          engine.input.hold(params.code, true)
          return { ok: true, action, code: params.code }
        }
        if (action === 'release' && typeof params.code === 'string') {
          engine.input.hold(params.code, false)
          return { ok: true, action, code: params.code }
        }
        if (action === 'lookDelta' && Array.isArray(params.delta) && params.delta.length === 2) {
          engine.pose.yaw += Number(params.delta[0])
          engine.pose.pitch = Math.max(-1.45, Math.min(1.45, engine.pose.pitch + Number(params.delta[1])))
          await nextAnimationFrame()
          return { ok: true, look: captureBookmark().look }
        }
        if (action === 'pickTool') {
          const names = toolNames()
          const idx = resolveToolIndex(params.tool, names)
          engine.pickTool(idx)
          await nextAnimationFrame()
          return { ok: true, tool: engine.tool, index: idx, tools: names }
        }
        if (action === 'tap' || action === 'touchDrag') {
          // A live tab has no browser to drive: synthetic touch pointer events where the point is (the hub sends a
          // headless page's taps as real input instead).
          const point = (uv: unknown, px: unknown): [number, number] | null => {
            if (Array.isArray(px) && px.length === 2) return [Number(px[0]), Number(px[1])]
            if (Array.isArray(uv) && uv.length === 2) return [Math.max(0, Math.min(1, Number(uv[0]))) * innerWidth, Math.max(0, Math.min(1, Number(uv[1]))) * innerHeight]
            return null
          }
          let from = point(params.at, params.px)
          if (typeof params.selector === 'string') {
            const target = document.querySelector<HTMLElement>(params.selector)
            if (!target) throw new Error(`HUD element not found: ${params.selector}`)
            const r = target.getBoundingClientRect()
            from = [r.left + r.width / 2, r.top + r.height / 2]
          }
          from ??= [innerWidth / 2, innerHeight / 2]
          const send = (type: string, [x, y]: [number, number]) => {
            const target = document.elementFromPoint(x, y) ?? canvas
            target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 41, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, buttons: type === 'pointerup' ? 0 : 1 }))
            return target
          }
          if (action === 'tap') {
            const target = send('pointerdown', from)
            send('pointerup', from)
            target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: from[0], clientY: from[1] }))
            await nextAnimationFrame()
            return { ok: true, action, input: 'synthetic', at: from }
          }
          const to = point(params.to, params.toPx)
          if (!to) throw new Error('touchDrag needs an end point: to=[u, v] (0..1) or toPx=[x, y]')
          const durationMs = Math.max(16, Math.min(10_000, Number(params.durationMs ?? 300)))
          const steps = Math.max(2, Math.min(120, Math.round(Number(params.steps ?? durationMs / 16))))
          send('pointerdown', from)
          for (let i = 1; i <= steps; i++) {
            send('pointermove', [from[0] + (to[0] - from[0]) * (i / steps), from[1] + (to[1] - from[1]) * (i / steps)])
            await sleep(durationMs / steps)
          }
          send('pointerup', to)
          return { ok: true, action, input: 'synthetic', from, to, durationMs, steps }
        }
        if (action === 'explore') {
          const way = engine.explore
          if (!way) throw new Error('This page has no explore (the SF first view): engine.explore is not there yet, or this realm has none.')
          const timeoutMs = Math.max(100, Math.min(180_000, Number(params.timeoutMs ?? 90_000)))
          const going = params.back === true ? way.back() : way.go()
          const arrived = await Promise.race([going.then(() => true), sleep(timeoutMs).then(() => false)])
          return { ok: arrived, action, state: way.state, arrived, mode: getMode(), bookmark: captureBookmark() }
        }
        if (action === 'openPhone' || action === 'closePhone') {
          const phone = engine.phone
          if (!phone) throw new Error('This page has no phone (engine.phone).')
          if (action === 'openPhone') {
            if (typeof params.appId === 'string' && !phone.apps.some((a) => a.id === params.appId)) {
              throw new Error(`No phone app "${params.appId}". Apps: ${phone.apps.map((a) => a.id).join(', ')}`)
            }
            phone.openPhone(typeof params.appId === 'string' ? params.appId : undefined)
          } else phone.closePhone()
          await nextAnimationFrame()
          return { ok: true, action, open: phone.open, activeAppId: phone.activeAppId, apps: phone.apps.map((a) => a.id) }
        }
        if (action === 'use') {
          engine.input.use()
          await nextAnimationFrame()
          return { ok: true, action: 'use' }
        }
        if (action === 'summonCar') {
          await engine.summonCar?.()
          await nextAnimationFrame()
          return { ok: true, action: 'summonCar' }
        }
        if (action === 'castSpell' && typeof params.spell === 'string') {
          const res = engine.spell?.(params.spell)
          return { ok: true, result: res ?? null }
        }
        if (action === 'clickHud' && typeof params.selector === 'string') {
          const el = document.querySelector<HTMLElement>(params.selector)
          if (!el) throw new Error(`HUD element not found: ${params.selector}`)
          el.click()
          return { ok: true, clicked: params.selector }
        }
        if (action === 'say' && typeof params.text === 'string') {
          engine.say?.(params.text)
          return { ok: true }
        }
        throw new Error(`Unsupported game_act action: ${action}`)
      }

      case 'world': {
        if (params.hour !== undefined) engine.hour = params.hour === null ? null : Number(params.hour)
        if (typeof params.rain === 'number') engine.rain = params.rain
        if (typeof params.fog === 'number') engine.fog = params.fog
        let weatherApplied: boolean | undefined
        if (typeof params.weather === 'string') {
          weatherApplied = applyWeather(engine, params.weather)
        }
        if (typeof params.graphics === 'string' && engine.graphics) engine.graphics.preset = params.graphics
        if (typeof params.scale === 'number') engine.scale = params.scale
        const opName = typeof params.op === 'string' ? params.op : null
        const at = Array.isArray(params.at) && params.at.length === 3 ? params.at.map(Number) as [number, number, number] : null
        if (opName === 'reset') await engine.reset()
        else if (opName === 'blast') engine.blast(typeof params.radius === 'number' ? params.radius : undefined)
        else if (opName === 'strike') {
          if (!at) throw new Error('game_world op "strike" requires at: [x, y, z] in world cells')
          engine.strike(at, typeof params.radius === 'number' ? params.radius : undefined)
        } else if (opName === 'ignite' || opName === 'place') {
          applyWorldEdit(engine, opName, params)
        } else if (opName === 'cut') {
          if (!at) throw new Error('game_world op "cut" requires at: [x, y, z] in world cells')
          engine.cut(at, typeof params.radius === 'number' ? params.radius : undefined)
        } else if (opName === 'set') {
          if (!at) throw new Error('game_world op "set" requires at: [x, y, z] in world cells')
          engine.set(at, Number(params.radius ?? 5), Number(params.kind ?? 8))
        }
        await nextAnimationFrame()
        return { ok: true, ...(weatherApplied !== undefined ? { weatherApplied } : {}), bookmark: captureBookmark() }
      }

      case 'debug': {
        if (typeof params.paused === 'boolean') engine.pause(params.paused)
        if (typeof params.flags === 'number') engine.flags = params.flags
        if (typeof params.shadows === 'boolean') engine.flags = params.shadows ? (engine.flags | SHADOWS_FLAG) : (engine.flags & ~SHADOWS_FLAG)
        if (typeof params.mirrors === 'boolean') engine.flags = params.mirrors ? (engine.flags | MIRRORS_FLAG) : (engine.flags & ~MIRRORS_FLAG)
        if (typeof params.heat === 'boolean') engine.flags = params.heat ? (engine.flags | HEAT_FLAG) : (engine.flags & ~HEAT_FLAG)
        if (typeof params.stepFrames === 'number') {
          const wasPaused = engine.resting
          const n = Math.max(1, Math.min(120, Math.round(params.stepFrames)))
          engine.pause(false)
          for (let i = 0; i < n; i++) await nextAnimationFrame()
          engine.pause(wasPaused)
        }
        let recoreMs: number | null = null
        let moverRecored: boolean | undefined
        if (typeof params.recoreUrl === 'string' && typeof engine.recore === 'function') {
          recoreMs = await engine.recore(params.recoreUrl)
          moverRecored = false
        }
        const coreReverted = Boolean(engine.coreReverted || engine.world?.coreReverted)
        return { ok: true, paused: engine.resting, flags: engine.flags, recoreMs, coreReverted, ...(moverRecored !== undefined ? { moverRecored } : {}) }
      }

      case 'perf': {
        const shaders = (engine as unknown as { shaders?: unknown }).shaders ?? null
        const gpuPassMs = engine.gpuPassMs ?? null
        const totalGpuMs = Number((engine.totalGpuMs ?? gpuPassMs?.totalGpuMs ?? engine.gpuMs ?? 0).toFixed(2))
        const marchMs = Number((gpuPassMs?.marchMs ?? engine.gpuMs ?? 0).toFixed(2))
        const base = {
          frameMs: Number((engine.frameMs ?? 0).toFixed(2)),
          gpuMs: Number((engine.gpuMs ?? 0).toFixed(2)),
          totalGpuMs,
          marchMs,
          gpuPassMs,
          cpuMs: Number((engine.cpuMs ?? 0).toFixed(2)),
          scale: engine.scale,
          flags: engine.flags,
          worldStats: engine.world?.stats ?? null,
          recorderSummary: engine.recorder?.summary?.() ?? null,
          structural: enginePace()?.structural?.() ?? null,
          shaders,
        }
        if (params.benchmark) {
          const pacedMs = typeof engine.paced === 'function' ? await engine.paced(engine.flags) : null
          const passStats = typeof engine.passes === 'function' ? await engine.passes(engine.flags, 20) : null
          return { ...base, pacedMs, passes: passStats }
        }
        return base
      }

      case 'flightRecorder': {
        const trace = await engine.recorder?.snapshot?.({ reason: 'mcp-read', pick: false })
        if (!trace) return { available: false }
        const maxKf = Math.max(1, Math.min(200, Number(params.maxKeyframes ?? 150)))
        return {
          available: true,
          sessionId: trace.sessionId,
          summary: trace.summary,
          meta: trace.meta,
          keyframes: trace.keyframes.slice(-maxKf),
          ...(params.includeEvents !== false ? { events: trace.events.slice(-80) } : {}),
          ...(params.includeAnomalies !== false ? { anomalies: trace.anomalies } : {}),
          edits: trace.edits.slice(-40),
        }
      }

      case 'waitFor': {
        const timeoutMs = Math.max(100, Math.min(60_000, Number(params.timeoutMs ?? 15_000)))
        const deadline = performance.now() + timeoutMs
        while (performance.now() < deadline) {
          if (params.stopOnCoreReverted === true && (engine.coreReverted || engine.world?.coreReverted)) {
            return { ok: true, coreReverted: true, status: buildStatus() }
          }
          let matched = true
          if (params.settled === true && !isWorldSettled(engine)) matched = false
          if (typeof params.mode === 'string' && getMode() !== params.mode) matched = false
          if (typeof params.minFps === 'number' && (engine.frameMs <= 0 || 1000 / engine.frameMs < params.minFps)) matched = false
          if (matched && typeof params.expression === 'string') {
            if (!readEngineExpr(engine, params.expression)) matched = false
          }
          if (matched) return { ok: true, coreReverted: Boolean(engine.coreReverted || engine.world?.coreReverted), status: buildStatus() }
          await sleep(100)
        }
        throw new Error(`game_wait_for timed out after ${timeoutMs} ms`)
      }

      case 'recordStart': {
        if (activeRec || recordStarting) throw new Error('A recording is already active.')
        recordStarting = true
        try {
          const fps = Math.max(5, Math.min(60, Number(params.fps ?? 24)))
          // A mirrored page that has just started, or rests, lays its copy down first: before that there is only the black canvas.
          const flush: MirrorFlush | undefined = Reflect.get(globalThis, '__vwMirrorFlush')
          if (typeof flush === 'function') await flush(2000).catch(() => false)
          const { target, source } = pickRecordingCanvas(canvas)
          const stream = target.captureStream(fps)
          const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm'
          const recorder = new MediaRecorder(stream, { mimeType: mime })
          const chunks: Blob[] = []
          recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data) }
          recorder.start(500)
          activeRec = { recorder, chunks, startedAt: Date.now() }
          return { ok: true, recording: true, fps, mimeType: mime, source }
        } finally {
          recordStarting = false
        }
      }

      case 'recordStop': {
        if (!activeRec) throw new Error('No active recording.')
        const rec = activeRec
        activeRec = null
        await new Promise<void>((resolve) => {
          rec.recorder.onstop = () => resolve()
          rec.recorder.stop()
        })
        const blob = new Blob(rec.chunks, { type: rec.recorder.mimeType || 'video/webm' })
        const bytes = new Uint8Array(await blob.arrayBuffer())
        let bin = ''
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
        return {
          ok: true,
          durationMs: Date.now() - rec.startedAt,
          sizeBytes: bytes.byteLength,
          videoBase64: btoa(bin),
          summary: engine.recorder?.summary?.() ?? null,
        }
      }

      case 'assert': {
        const failures: string[] = []
        const faults = engine.gpu?.faults?.length ?? 0
        const summary = engine.recorder?.summary?.()
        if (params.noGpuFaults !== false && faults > 0) failures.push(`Expected 0 GPU faults, found ${faults}`)
        if (params.noCriticalAnomalies !== false && (summary?.criticalCount ?? 0) > 0) {
          failures.push(`Expected 0 critical anomalies, found ${summary?.criticalCount}`)
        }
        if (typeof params.maxFrameMs === 'number' && engine.frameMs > params.maxFrameMs) {
          failures.push(`frameMs ${engine.frameMs.toFixed(1)} exceeded ${params.maxFrameMs}`)
        }
        if (params.settled === true && !isWorldSettled(engine)) {
          const s = engine.world?.stats
          failures.push(`World is not settled (settling=${Boolean(engine.settling)}, wanted=${s?.wanted ?? '?'}, stale=${s?.stale ?? '?'}, ready=${s?.ready ?? '?'})`)
        }
        // Layout reads and storage writes are read before the HUD check below, whose own getBoundingClientRect calls
        // would otherwise count once the hooks are in; the rest of the window is read after it, so a stall during its
        // settle wait still counts.
        const resetWindow = params.resetPaceWindow === true || params.resetWindow === true
        const paceApi = enginePace()
        const budgets: StructuralPaceBudgets = {}
        if (params.noSyncPipelines === true) budgets.maxSyncCompilesAfterReady = 0
        if (typeof params.maxInFlightPostBoot === 'number') budgets.maxInFlightPostBoot = params.maxInFlightPostBoot
        if (typeof params.maxLayoutReadsPerSec === 'number') budgets.maxLayoutReadsPerSec = params.maxLayoutReadsPerSec
        if (typeof params.maxStorageWritesPerSec === 'number') budgets.maxStorageWritesPerSec = params.maxStorageWritesPerSec
        if (typeof params.maxMoverStepMs === 'number') budgets.maxMoverStepMs = params.maxMoverStepMs
        if (typeof params.maxMoverStepsPeak === 'number') budgets.maxMoverStepsPeak = params.maxMoverStepsPeak
        if (typeof params.maxWindowStalls === 'number') budgets.maxWindowStalls = params.maxWindowStalls
        if (typeof params.maxWindowWorstGapMs === 'number') budgets.maxWindowWorstGapMs = params.maxWindowWorstGapMs
        const hasStructuralBudgets = Object.keys(budgets).length > 0
        if (resetWindow && !hasStructuralBudgets) paceApi?.resetWindow?.()
        const preHud = paceApi?.structural?.() ?? null
        let hud: unknown = undefined
        if (params.hudClearOfBody === true) {
          const measureHud = () => {
            const vw = innerWidth, vh = innerHeight
            const safe = safeAreaInsets()
            const body = engine.playHud?.body?.() ?? null
            const parts = engine.playHud?.parts?.() ?? (body ? [body] : [])
            const meets = (a: Box, b: Box) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5
            const seen = hudElements(canvas)
            const overBody = new Set<string>(), outside = new Set<string>(), inSafeArea = new Set<string>()
            const boxes: Array<{ selector: string; rect: [number, number, number, number] }> = []
            for (const el of seen) {
              const box = visibleBox(el)
              if (!box) continue
              const selector = describeElement(el)
              boxes.push({ selector, rect: [Math.round(box.left), Math.round(box.top), Math.round(box.right - box.left), Math.round(box.bottom - box.top)] })
              if (parts.some((p) => meets(box, p))) overBody.add(selector)
              if (box.left < -0.5 || box.top < -0.5 || box.right > vw + 0.5 || box.bottom > vh + 0.5) outside.add(selector)
              else if (box.top < safe.top - 0.5 || box.bottom > vh - safe.bottom + 0.5 || box.left < safe.left - 0.5 || box.right > vw - safe.right + 0.5) inSafeArea.add(selector)
            }
            return { body, parts: parts.length, safe, viewport: [vw, vh], boxes, overBody, outside, inSafeArea }
          }
          // A HUD being laid out (the first frames after explore, a mode change) can stand anywhere for a moment: what
          // is still wrong `settleMs` later fails; what was only wrong the first time is reported as transient.
          const first = measureHud()
          const faulty = (m: ReturnType<typeof measureHud>) => m.overBody.size + m.outside.size + m.inSafeArea.size > 0
          let m = first
          if (faulty(first)) {
            await sleep(Math.max(0, Math.min(5000, Number(params.settleMs ?? 600))))
            m = measureHud()
          }
          const list = (set: Set<string>) => [...set]
          if (m.overBody.size) failures.push(`HUD over the body: ${list(m.overBody).join(', ')}`)
          if (m.outside.size) failures.push(`HUD outside the viewport: ${list(m.outside).join(', ')}`)
          if (m.inSafeArea.size) failures.push(`HUD in the safe area (${m.safe.top}/${m.safe.right}/${m.safe.bottom}/${m.safe.left} px): ${list(m.inSafeArea).join(', ')}`)
          const transient = m === first ? [] : [...new Set([...first.overBody, ...first.outside, ...first.inSafeArea])].filter((sel) => !m.overBody.has(sel) && !m.outside.has(sel) && !m.inSafeArea.has(sel))
          hud = { body: m.body, parts: m.parts, safeArea: m.safe, viewport: m.viewport, controls: m.boxes.length, overBody: list(m.overBody), outside: list(m.outside), inSafeArea: list(m.inSafeArea), transient, boxes: m.boxes.slice(0, 60) }
        }
        const shaders = (engine as unknown as {
          shaders?: { ready?: boolean; warmed?: number; total?: number; syncAfterReady?: number; syncCompiles?: number }
        }).shaders ?? null
        const postHud = paceApi?.structural?.() ?? null
        const rawSnap = postHud && preHud
          ? { ...postHud, hooked: preHud.hooked, layoutReads: preHud.layoutReads, storageWrites: preHud.storageWrites, layoutReadsPerSec: preHud.layoutReadsPerSec, storageWritesPerSec: preHud.storageWritesPerSec }
          : postHud
        const snap = rawSnap && typeof shaders?.syncAfterReady === 'number'
          ? { ...rawSnap, syncCompilesAfterReady: Math.max(rawSnap.syncCompilesAfterReady, shaders.syncAfterReady) }
          : rawSnap
        const structuralVerdict = snap && paceApi?.analyseStructural
          ? paceApi.analyseStructural(snap, budgets)
          : { ok: !hasStructuralBudgets, failures: hasStructuralBudgets ? ['structural pace probe unavailable on this engine build'] : [], snapshot: snap }
        if (hasStructuralBudgets && !structuralVerdict.ok) {
          failures.push(...structuralVerdict.failures)
        }
        // A layout or storage budget asked of a window that was not counting has failed above (analyseStructuralPace
        // owns that rule). Start counting now, so the next assert measures real reads and writes (their rates count
        // from the install, pace-probe.ts `structuralSnapshot`).
        let structuralHooks: string | undefined
        const wantsHooks = typeof budgets.maxLayoutReadsPerSec === 'number' || typeof budgets.maxStorageWritesPerSec === 'number'
        if (wantsHooks && snap && !snap.hooked) {
          const hooked = paceApi?.hook?.()
          if (resetWindow) paceApi?.resetWindow?.()
          if (hooked?.hooked) {
            structuralHooks = `layout/storage hooks installed by this assert at ${Math.round(performance.now())} ms: layout reads and storage writes are counted from that moment. Measure, then assert again.`
          } else {
            structuralHooks = hooked
              ? `layout/storage hooks could not be installed (missing: ${hooked.missing.join(', ')})`
              : 'layout/storage hooks unavailable on this engine build (no engine.pace.hook)'
          }
        } else if (resetWindow && hasStructuralBudgets) {
          paceApi?.resetWindow?.()
        }
        return { passed: failures.length === 0, failures, status: buildStatus(), structural: structuralVerdict.snapshot, shaders, ...(structuralHooks !== undefined ? { structuralHooks } : {}), ...(hud !== undefined ? { hud } : {}) }
      }

      case 'eval': {
        const expr = String(params.expression ?? '')
        let value = readEngineExpr(engine, expr)
        if (params.awaitPromise !== false && value && typeof (value as Promise<unknown>).then === 'function') {
          value = await value
        }
        const serialized = JSON.stringify(value ?? null)
        if (serialized && serialized.length > 64_000) {
          return { value: serialized.slice(0, 64_000), truncated: true }
        }
        return { value: value ?? null }
      }

      case 'extensionTool': {
        const name = String(params.name ?? '')
        const args = (params.args as Record<string, unknown>) ?? {}
        return registry.runGameTool(name, opts.getCtx(), args)
      }

      default:
        throw new Error(`Unknown Game-Use op: ${op}`)
    }
  }

  const sendRegister = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify({
      type: 'register',
      url: location.href.split('#')[0],
      title: document.title,
      realm: new URLSearchParams(location.search).get('realm') || 'home',
      viewport: [innerWidth, innerHeight],
      tools: registry.advertisedGameTools(),
    }))
  }

  const connectWs = () => {
    if (disposed || !bridgeUrl || !secret) return
    const wsUrl = new URL(`${bridgeUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/studio/ws/game`)
    wsUrl.searchParams.set('secret', secret)
    wsUrl.searchParams.set('session', sessionId)
    if (headless) wsUrl.searchParams.set('headless', '1')
    const sock = new WebSocket(wsUrl.toString())
    sock.addEventListener('open', () => {
      ws = sock
      sendRegister()
    })
    sock.addEventListener('message', (ev) => {
      let msg: Record<string, unknown>
      try { msg = JSON.parse(String(ev.data)) as Record<string, unknown> } catch { return }
      if (msg.type === 'hello') {
        if (typeof msg.sessionId === 'string') sessionId = msg.sessionId
        if (msg.control && typeof msg.control === 'object') {
          control = msg.control as StudioControlState
          opts.onControlChange(control)
        }
        return
      }
      if (msg.type === 'control.state' && msg.control && typeof msg.control === 'object') {
        control = msg.control as StudioControlState
        opts.onControlChange(control)
        return
      }
      if (msg.type === 'agent.activity') {
        opts.onAgentActivity({ agentId: String(msg.agentId ?? 'agent'), op: String(msg.op ?? '') })
        return
      }
      if (msg.type === 'command' && msg.id !== undefined && typeof msg.op === 'string') {
        void executeOp(msg.op, (msg.params as Record<string, unknown>) ?? {})
          .then((result) => {
            const response = JSON.stringify({ type: 'response', id: msg.id, ok: true, result })
            // Buffer capture replies contain ASCII only. Keep oversized captures from closing the game socket.
            if (msg.op === 'bufferCapture' && response.length > MAX_BRIDGE_FRAME_BYTES) {
              throw new Error('Buffer QA capture exceeds the Studio bridge limit. Try a lower render resolution.')
            }
            sock.send(response)
          })
          .catch((err) => sock.send(JSON.stringify({ type: 'response', id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) })))
      }
    })
    sock.addEventListener('close', () => {
      if (ws === sock) ws = null
      if (!disposed && !reconnectTimer) {
        reconnectTimer = setTimeout(() => { reconnectTimer = null; connectWs() }, 2000)
      }
    })
  }

  // Detect live human game input -> immediately trigger SessionControl human takeover so agent never fights player!
  let lastNotify = 0
  const onHumanInput = (e: Event) => {
    if (headless) return
    if (e.target instanceof Element && e.target.closest('[data-panel="studio"]')) return
    const now = Date.now()
    if (now - lastNotify < 350) return
    lastNotify = now
    if (!control.humanInControl && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'human.activity' }))
    }
  }
  if (!headless) {
    addEventListener('keydown', onHumanInput, { capture: true })
    canvas.addEventListener('pointerdown', onHumanInput, { capture: true })
  }

  const unsubRegistry = registry.onChange(() => {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'tools.update', tools: registry.advertisedGameTools() }))
    }
  })

  connectWs()

  const startRollingVideo = (fps = 12): boolean => {
    if (rollingRec || typeof MediaRecorder === 'undefined') return false
    const { target } = pickRecordingCanvas(canvas)
    if (typeof target.captureStream !== 'function') return false
    try {
      const stream = target.captureStream(fps)
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm'
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1_200_000 })
      rollingChunks.length = 0
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) {
          const now = Date.now()
          rollingChunks.push({ at: now, blob: ev.data })
          // Keep init chunk [0] + last ~15 seconds of chunks
          while (rollingChunks.length > 16 && now - rollingChunks[1].at > 15_000) {
            rollingChunks.splice(1, 1)
          }
        }
      }
      rec.start(1000)
      rollingRec = rec
      return true
    } catch {
      return false
    }
  }

  const stopRollingVideo = () => {
    if (!rollingRec) return
    try { rollingRec.stop() } catch { /* ignore */ }
    rollingRec = null
    rollingChunks.length = 0
  }

  const snapshotRollingVideoBase64 = async () => {
    if (!rollingChunks.length) return null
    const mimeType = rollingRec?.mimeType || 'video/webm'
    const blob = new Blob(rollingChunks.map((c) => c.blob), { type: mimeType })
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let bin = ''
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
    const durationMs = rollingChunks.length > 1 ? rollingChunks[rollingChunks.length - 1].at - rollingChunks[0].at : 1000
    return { base64: btoa(bin), mimeType: mimeType.split(';')[0], durationMs }
  }

  return {
    get sessionId() { return sessionId },
    get control() { return control },
    get connected() { return ws?.readyState === WebSocket.OPEN },
    captureBookmark,
    teleportToBookmark,
    captureFrame,
    pickAt,
    takeControl() {
      control = { ...control, owner: 'human', humanInControl: true, generation: control.generation + 1 }
      opts.onControlChange(control)
      ws?.send(JSON.stringify({ type: 'control.take', viewerId: 'human' }))
    },
    releaseControl() {
      control = { ...control, owner: null, humanInControl: false, generation: control.generation + 1 }
      opts.onControlChange(control)
      ws?.send(JSON.stringify({ type: 'control.release', viewerId: 'human' }))
    },
    startRollingVideo,
    stopRollingVideo,
    snapshotRollingVideoBase64,
    syncTools: sendRegister,
    dispose() {
      disposed = true
      removeEventListener('error', onWindowError)
      removeEventListener('unhandledrejection', onRejection)
      stopRollingVideo()
      unsubRegistry()
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      if (!headless) {
        removeEventListener('keydown', onHumanInput, { capture: true })
        canvas.removeEventListener('pointerdown', onHumanInput, { capture: true })
      }
      try { ws?.close(1000) } catch { /* ignore */ }
      ws = null
    },
  }
}
