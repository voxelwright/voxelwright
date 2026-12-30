// Voxelwright Audio Studio (Audio-03) client.
// Talks to `engine/sound/workbench/server.mjs` (REST + SSE), inherits all 9 #1351 modular
// hardware build settings, and adopts Voxelmorphism controls served from /kit/.
//
// Kit lifecycle: adopt() wires .vx-craft-tabs, .vx-craft-key switch sounds, .vx-scroll.vx-craft-aperture,
// and adopts .vx-tooltip / .vx-well / #mcp-dialog. The cue list rows are plain
// .vx-craft-row elements inside the aperture so 100+ cues cost zero GPU canvases.

import {
  adopt,
  applyHardwareBuild,
  bindHardwareRange,
  defineLook,
  getStage,
  HARDWARE_BUILD_KEY,
  HARDWARE_PRESETS,
  loadHardwareBuild,
  mountStereoVu,
  refresh,
  release,
  SLIM_FINISHES,
  sound,
  toast as vxToast,
} from '/kit/src/index.js'

// The kit is JavaScript, so its types come from its defaults, and these two seem to take a Document only. They take any part of the page.
// (Each has a type parameter because the compiler refuses a plain overload that the JavaScript does not seem to answer.)
declare module '/kit/src/index.js' {
  export function adopt<Part extends Element>(root: Part): unknown
  export function release<Part extends Element>(root: Part): void
}

// ── What the server answers (library.ts and server.mjs make these) ──────────

type Kind = 'sfx' | 'bed' | 'music' | 'radio'

/** One audio file, saved or staged. The measurements are missing where the server has no ffmpeg. */
interface AudioFile {
  index: number
  file: string
  url: string
  duration?: number
  sizeBytes?: number
  peakDb?: number
  rmsDb?: number
  peaks?: number[]
}

/** The settings a draft was made with. An upload or an import has no more than its processing. */
interface DraftConfig {
  provider?: string
  model?: string
  prompt?: string
  loop?: boolean
}

/** A take that waits to be saved into the game, or thrown away. */
interface Draft {
  draftId: string
  /** The id of the sound it is for. */
  targetId: string
  action: 'regenerate' | 'upload' | 'url' | 'add-track'
  /** The one variation it replaces; null for all of them. */
  variationIndex?: number | null
  trackId: string | null
  trackTitle: string | null
  config?: DraftConfig
  files: string[]
  duration: number
}

/** A sound as the library lists it: an effect, a bed, a place's music or one radio track. */
interface Sound {
  id: string
  cue: string
  kind: Kind
  title: string
  category: string
  provider: string
  model?: string
  prompt: string
  defaultPrompt: string
  durationSec: number
  promptInfluence: number | null
  variations: number
  loop: boolean
  lufs: number
  bitrate: string
  crossfadeSec: number
  bpm: number | null
  sourceUrl: string | null
  originalFilename: string | null
  source: string
  duration: number
  files: string[]
  exists: boolean
  draftCount: number
  /** Only a radio track has one. */
  stationName?: string
}

interface DraftDetail extends Draft { fileDetails: AudioFile[] }

/** One sound with its files measured, and its drafts, newest first. */
interface SoundDetail extends Sound {
  fileDetails: AudioFile[]
  drafts: DraftDetail[]
}

interface Track {
  id: string
  /** The track's id in the library: radio/<station>/<track>. */
  itemId: string
  title: string
  artist: string
  file?: string
  /** Null until its file is there. */
  url: string | null
  duration: number
  bpm: number
  source?: string
  config?: DraftConfig
  drafts?: Draft[]
}

interface Station {
  id: string
  name: string
  freq: string
  accent: string
  subtitle: string
  bpm: number
  builtin: boolean
  totalDuration: number
  tracks: Track[]
  /** Drafts of tracks the playlist does not have yet. */
  pendingNewTracks?: Draft[]
}

interface Status {
  counts: { total: number; sfx: number; beds: number; music: number; radioTracks: number; radioStations: number; drafts: number }
  providers: { falKeyPresent: boolean; geminiKeyPresent: boolean }
  tools?: { ffmpeg: boolean; ffprobe: boolean; ytDlp: boolean }
  /** 'access' is the hosted workbench, where only the owner edits. */
  auth?: { mode: 'local' | 'access'; canEdit: boolean; email: string | null }
}

interface LibraryAnswer { status: Status; items: Sound[]; stations: Station[]; drafts: Draft[] }
/** For a new take: saved at once, or left as a draft. */
interface TakeAnswer { saved: boolean; draft?: Draft }

/** What the event stream sends when another tab or an agent changed something. */
interface LiveEvent { type: string; id?: string; action?: string }

// ── What the page itself keeps ──────────────────────────────────────────────

type Audition = 'live' | 'draft'
type InspectorTab = 'ai' | 'upload' | 'url'
type RadioAddTab = 'generate' | 'upload' | 'url' | 'existing'
type MobileView = 'list' | 'detail'

interface PageState {
  tab: Kind
  status: Status | null
  eventsConnected: boolean
  items: Sound[]
  stations: Station[]
  drafts: Draft[]
  search: string
  category: string
  providerFilter: string
  onlyDrafts: boolean
  selectedId: string | null
  selectedDetail: SoundDetail | null
  selectedStationId: string | null
  inspectorTab: InspectorTab
  selectedVarIndex: number
  selectedDraftId: string | null
  selectedDraftVarIndex: number
  auditionSource: Audition
  radioAddTab: RadioAddTab
  showNewStationForm: boolean
  mobileView: MobileView
  busy: boolean
  busyLabel: string
  generating: boolean
  saveAllState: 'idle' | 'saving' | 'saved'
  cacheBust: number
  audio: HTMLAudioElement
  playingUrl: string | null
  playingKey: string | null
  playingLabel: string
  playingSub: string
  isPlaying: boolean
  seeking: boolean
}

/** What the prompt form asks the server for. */
interface GenerationSettings {
  prompt: string
  provider: 'fal' | 'gemini'
  model: string
  durationSec: number
  promptInfluence: number | null
  variations: number
  /** The one variation to replace; left out for all of them. */
  variationIndex?: number
  lufs: number
  crossfadeSec: number
  bpm?: number
  bitrate: string
  loop: boolean
}

// Resolve workbench-relative routes from the page, even when this module is bundled in assets/.
// (Leading slashes collapse to one: a base of `//host` would send the API calls, uploads included, to another origin.)
const workbenchBase = new URL('.', location.href).pathname.replace(/\/$/, '').replace(/^\/+/, '/')
const workbenchPath = (path: string) => workbenchBase + path

// ── Audio-03 pure helpers (unit-tested headlessly in test/audio-workbench.mjs) ──
const AUDIO03_BRAND = Object.freeze({
  title: 'Audio Studio',
  subtitle: 'VOXELWRIGHT · Audio-03',
  model: 'Audio-03',
  lookPrefix: 'audio03',
})

const VU_FLOOR = -24
const VU_CEIL = 0
const VU_SEGMENTS = 13
const VU_SCALE_TICKS = Object.freeze([-24, -22, -20, -18, -16, -14, -12, -10, -8, -6, -4, -2, 0])

const AUDIO03_HEADER_BUDGET = Object.freeze({
  mobileWidth: 390,
  matPadding: 8,
  railWidth: 14,
  deckHorizontalPadding: 16,
  maxBrandWidth: 144,
  maxStatusWidth: 192,
  minGap: 6,
})

function clamp01(value: number) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

function vuLitCount(db: number, segments = VU_SEGMENTS) {
  const count = Math.max(1, Math.round(Number(segments) || VU_SEGMENTS))
  const n = Number(db)
  if (!Number.isFinite(n) || n < VU_FLOOR) return 0
  const clamped = Math.min(VU_CEIL, n)
  return Math.max(0, Math.min(count, Math.floor((clamped - VU_FLOOR) / 2) + 1))
}

function vuBandZone(index: number, segments = VU_SEGMENTS) {
  const threshold = VU_FLOOR + index * 2
  if (threshold >= -2) return 'vermilion'
  if (threshold >= -8) return 'amber'
  return 'emerald'
}

function miniWaveBars(id: string, kind = 'sfx', duration = 1, peaks: number[] | null = null, barCount = 24) {
  const count = Math.max(4, Math.round(Number(barCount) || 24))
  if (Array.isArray(peaks) && peaks.length > 0) {
    const out: number[] = []
    for (let i = 0; i < count; i++) {
      const start = Math.floor((i * peaks.length) / count)
      const end = Math.max(start + 1, Math.floor(((i + 1) * peaks.length) / count))
      let max = 0
      for (let j = start; j < end; j++) max = Math.max(max, Number(peaks[j]) || 0)
      out.push(Number(Math.max(0.14, Math.min(1, Math.sqrt(max))).toFixed(3)))
    }
    return out
  }
  let h = 2166136261
  const text = String(id || 'cue')
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  const durFactor = Math.min(1, Math.max(0.35, Number(duration) || 0.5))
  const out: number[] = []
  for (let i = 0; i < count; i++) {
    h = (Math.imul(h ^ (i + 17), 1664525) + 1013904223) >>> 0
    const jitter = ((h >>> 16) & 0xff) / 255
    const t = i / Math.max(1, count - 1)
    let env: number
    if (kind === 'bed' || kind === 'music' || kind === 'radio') {
      env = 0.42 + 0.38 * Math.sin(t * Math.PI * 2.5 + (h & 7)) * 0.5 + 0.35 * jitter
    } else {
      const attack = Math.min(1, (t * 6) + 0.15)
      const decay = Math.exp(-t * (3.6 - 1.2 * durFactor))
      env = attack * decay * (0.45 + 0.55 * jitter)
    }
    out.push(Number(Math.max(0.14, Math.min(1, env)).toFixed(3)))
  }
  return out
}

function checkMobileHeaderBudget(budget = AUDIO03_HEADER_BUDGET) {
  const innerWidth = budget.mobileWidth - budget.matPadding - budget.railWidth - budget.deckHorizontalPadding
  const used = budget.maxBrandWidth + budget.maxStatusWidth + budget.minGap
  return {
    innerWidth,
    used,
    remaining: innerWidth - used,
    fits: used <= innerWidth,
  }
}

function resolveFinishUrl(pathname = '/') {
  const p = String(pathname || '/')
  // Mounted at /audio/ or /studio/audio/, Finish is the page's sibling. Without the trailing slash the
  // browser already resolves from the parent, so the sibling is `./`.
  const mount = /^(?:\/studio)?\/audio(\/|$)/.exec(p)
  if (mount) return mount[1] ? '../finish' : './finish'
  return 'https://voxels.world/studio/finish'
}
// ── End Audio-03 pure helpers ──

const ACCENT_SWATCHES = ['#ff4f24', '#ffae34', '#2dd47a', '#6c7bff', '#34d399', '#f87171', '#c084fc', '#38bdf8']

const MODEL_OPTIONS = [
  { value: 'fal-ai/elevenlabs/sound-effects/v3', label: 'fal.ai · ElevenLabs SFX v3 ($0.002/s)', provider: 'fal' },
  { value: 'lyria-3-clip-preview', label: 'Gemini · Lyria 3 Clip 30s ($0.04)', provider: 'gemini' },
  { value: 'lyria-3-pro-preview', label: 'Gemini · Lyria 3 Pro Song ($0.08)', provider: 'gemini' },
]
const BITRATES = ['64k', '80k', '96k', '112k', '128k', '160k', '192k']
const KEY_HINT_PARTS = [
  ['Space', 'plays'],
  ['↑', '↓', 'move'],
  ['R', 'regenerates'],
  ['⌘S', 'saves'],
]
const LISTEN_HINT = 'Public listening · Space plays · ↑ ↓ move'
const countFormat = new Intl.NumberFormat('en-US')
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const worstData = new URLSearchParams(location.search).get('data') === 'worst'
const previewNames: Record<string, string | undefined> = {
  'sfx/world_car_thump': 'car_turbo_spool_sf_northbeach_fourth_gear_wet_pavement_v12.wav',
  'sfx/world_body_bump': 'Дощ на лобовому склі — запис з салону, ранковий Сан-Франциско',
  'sfx/world_car_horn': 'Вечірній гудок на набережній Сан-Франциско · close mic alternate take 12',
}
const displayTitle = (item: Sound) => (worstData && previewNames[item.id]) || item.title

const state: PageState = {
  tab: 'sfx', // 'sfx' | 'bed' | 'music' | 'radio'
  status: null,
  eventsConnected: false,
  items: [],
  stations: [],
  drafts: [],
  search: '',
  category: 'all',
  providerFilter: 'all',
  onlyDrafts: false,
  selectedId: null,
  selectedDetail: null,
  selectedStationId: null,
  inspectorTab: 'ai', // 'ai' | 'upload' | 'url'
  selectedVarIndex: 0,
  selectedDraftId: null,
  selectedDraftVarIndex: 0,
  auditionSource: 'live',
  radioAddTab: 'generate', // 'generate' | 'upload' | 'url' | 'existing'
  showNewStationForm: false,
  mobileView: 'list', // 'list' | 'detail' on narrow viewports (<= 900px) and landscape phones
  busy: false,
  busyLabel: '',
  generating: false,
  saveAllState: 'idle',
  cacheBust: Date.now(),
  audio: new Audio(),
  playingUrl: null,
  playingKey: null,
  playingLabel: '',
  playingSub: '',
  isPlaying: false,
  seeking: false,
}

state.audio.preload = 'auto'
state.audio.volume = 0.85

// ── DOM helpers ─────────────────────────────────────────────────────────────

/** What index.html has at each selector the page uses. The last ones are there only while their pane is drawn. */
interface PageElements {
  '#btn-auth-login': HTMLButtonElement
  '#btn-auth-logout': HTMLButtonElement
  '#btn-drafts-pill': HTMLButtonElement
  '#btn-finish': HTMLAnchorElement
  '#btn-mcp-info': HTMLButtonElement
  '#btn-save-all': HTMLButtonElement
  '#count-bed': HTMLElement
  '#count-music': HTMLElement
  '#count-radio': HTMLElement
  '#count-sfx': HTMLElement
  '#cue-aperture': HTMLElement
  '#cue-scroll-view': HTMLElement
  '#deck': HTMLElement
  '#detail': HTMLElement
  '#dot-fal': HTMLElement
  '#dot-gemini': HTMLElement
  '#drafts-count-label': HTMLElement
  '#mcp-body': HTMLElement
  '#mcp-close': HTMLButtonElement
  '#mcp-dialog': HTMLDialogElement
  '#pb-dur': HTMLElement
  '#pb-loop': HTMLButtonElement
  '#pb-seek': HTMLInputElement
  '#pb-seek-segments': HTMLElement
  '#pb-seek-wrap': HTMLElement
  '#pb-sub': HTMLElement
  '#pb-time': HTMLElement
  '#pb-title': HTMLElement
  '#pb-toggle': HTMLButtonElement
  '#pb-toggle .transport-glyph': HTMLElement
  '#pb-toggle .transport-word': HTMLElement
  '#pb-vol': HTMLInputElement
  '#pb-vol-out': HTMLOutputElement
  '#pb-vol-wrap': HTMLElement
  '#pill-fal': HTMLElement
  '#pill-gemini': HTMLElement
  '#sidebar-head': HTMLElement
  '#tip-drafts': HTMLElement
  '#tip-fal': HTMLElement
  '#tip-gemini': HTMLElement
  '#transport': HTMLElement
  '#workspace': HTMLElement
  '.mode-bank': HTMLElement
  '.provider-pill': HTMLElement
  '#btn-regenerate': HTMLButtonElement | null
  '#detail .mobile-back': HTMLButtonElement | null
  [row: `#item-list [data-id="${string}"]`]: HTMLElement | null
}
// index.html is served with this file, so what it says is there is taken to be there.
const $ = <S extends keyof PageElements>(sel: S, root = document) => root.querySelector(sel) as PageElements[S]
let uid = 0
const nextId = (p: string) => `${p}-${++uid}`

// Register kit looks matching the 7 #1351 enclosures so any adopted kit parts match.
const DARK_KIT_BASE = {
  ...SLIM_FINISHES.alloy,
  chalk: { day: '#26282d', night: '#1f2125', jitter: 0.004 },
  floor: { day: '#101216', night: '#0c0e11', jitter: 0.003 },
  slate: { day: '#1c1e22', night: '#16181c', jitter: 0.004 },
  gasket: { day: '#0e1012', night: '#0a0b0d', jitter: 0.003 },
  steel: { day: '#4b4f56', night: '#3e4248', jitter: 0.006 },
  key: { day: '#23262c', night: '#1c1f24', jitter: 0.005 },
  enamel: { day: '#ff4726', night: '#ff5d34', jitter: 0.005 },
  light: { day: '#ff4726', night: '#ff6a3d', glow: 0.96 },
  signal: { day: '#ff4726', night: '#ff6a3d', glow: 1 },
  'light-warm': { day: '#ffbe56', night: '#ffbe66', glow: 0.72 },
  'light-go': { day: '#36d977', night: '#3ee88a', glow: 1 },
  'light-stop': { day: '#ff4726', night: '#ff6138', glow: 1 },
}
const CERAMIC_KIT_BASE = {
  ...SLIM_FINISHES.opal,
  floor: { day: '#121418', night: '#101216', jitter: 0.003 },
  key: { day: '#edeae0', night: '#e5e1d5', jitter: 0.004 },
  enamel: { day: '#ff4726', night: '#ff5d34', jitter: 0.005 },
  signal: { day: '#ff4726', night: '#ff6a3d', glow: 1 },
  'light-warm': { day: '#ffbe56', night: '#ffbe66', glow: 0.72 },
  'light-go': { day: '#36d977', night: '#3ee88a', glow: 1 },
  'light-stop': { day: '#ff4726', night: '#ff6138', glow: 1 },
}
for (const enc of ['graphite-walnut', 'smoke-poly', 'walnut-bronze', 'forged-carbon', 'jade-poly', 'purple-poly']) {
  defineLook(`${AUDIO03_BRAND.lookPrefix}-${enc}`, { from: 'slim', materials: DARK_KIT_BASE })
}
defineLook(`${AUDIO03_BRAND.lookPrefix}-glazed-ceramic`, { from: 'slim', materials: CERAMIC_KIT_BASE })

const presetOverrideName = new URLSearchParams(location.search).get('preset')

function syncHardwareBuild() {
  // A name that is no preset finds nothing, and the saved build stays.
  const override = presetOverrideName && HARDWARE_PRESETS[presetOverrideName as keyof typeof HARDWARE_PRESETS]?.build
  const build = applyHardwareBuild(document.documentElement, override || undefined)
  if (!build) return
  document.documentElement.style.setProperty('--vx-look', `${AUDIO03_BRAND.lookPrefix}-${build.enclosure}`)
  for (const part of getStage()?.lives.values() ?? []) part.retint()
}

syncHardwareBuild()
window.addEventListener('storage', (e) => {
  if (e.key === HARDWARE_BUILD_KEY) syncHardwareBuild()
})
window.addEventListener('focus', syncHardwareBuild)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncHardwareBuild()
})

// Enable kit switch clicks on first user gesture so switchSound follows vw.hwBuild.
const unlockSwitchAudio = () => {
  if (typeof AudioContext === 'function') sound(true)
}
window.addEventListener('pointerdown', unlockSwitchAudio, { once: true, capture: true, passive: true })
window.addEventListener('keydown', unlockSwitchAudio, { once: true, capture: true, passive: true })

const finishLink = $('#btn-finish')
if (finishLink) finishLink.setAttribute('href', resolveFinishUrl(location.pathname))

function middleParts(text: string, limit: number): [start: string, end: string] {
  if (text.length <= limit) return [text, '']
  const chars = Array.from(graphemes.segment(text), ({ segment }) => segment)
  if (chars.length <= limit) return [text, '']
  const tail = Math.ceil((limit - 1) / 3)
  return [chars.slice(0, limit - tail - 1).join('') + '…', chars.slice(-tail).join('')]
}

/** An event as el() hands it to a handler: it is heard on the element that was made. */
type Heard<E extends Event, N> = E & { currentTarget: N }
type Attribute = string | number | boolean | null | undefined
/** What el() can be given for a new element. A value of null, undefined or false leaves the attribute out. */
type Attributes<N> = {
  class?: string
  style?: Record<string, string>
  dataset?: Record<string, string>
  onClick?: (e: Heard<MouseEvent, N>) => void
  onKeydown?: (e: Heard<KeyboardEvent, N>) => void
  /** Only fields get these two, and a field has no children, so the target is the field. */
  onInput?: (e: Heard<Event, N> & { target: N }) => void
  onChange?: (e: Heard<Event, N> & { target: N }) => void
  onDragover?: (e: Heard<DragEvent, N>) => void
  onDragleave?: (e: Heard<DragEvent, N>) => void
  onDrop?: (e: Heard<DragEvent, N>) => void
  [state: `aria-${string}`]: Attribute
  [data: `data-${string}`]: Attribute
} & {
  [name in 'accept' | 'autocomplete' | 'checked' | 'disabled' | 'for' | 'hidden' | 'id' | 'inputmode' | 'max' | 'min' | 'placeholder'
    | 'role' | 'rows' | 'selected' | 'step' | 'tabindex' | 'title' | 'type' | 'value']?: Attribute
}
type Piece = string | HTMLElement | false | null | undefined
type Child = Piece | Piece[]

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attributes<HTMLElementTagNameMap[K]> = {}, ...children: Child[]): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries<Attribute | Record<string, string> | ((e: never) => void)>(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = v as string // as Attributes has it
    else if (k === 'style' && typeof v === 'object') {
      for (const [sk, sv] of Object.entries(v)) {
        if (sk.startsWith('--')) node.style.setProperty(sk, sv)
        else node.style[sk as 'color'] = sv // the name of any CSS property: all are written alike
      }
    } else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v as EventListener) // Attributes gives each name its own event
    else if (k === 'dataset' && typeof v === 'object') Object.assign(node.dataset, v)
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected' || k === 'value') (node as Partial<Record<typeof k, unknown>>)[k] = v
    else node.setAttribute(k, v === true ? '' : String(v))
  }
  for (const ch of children.flat(Infinity)) {
    if (ch === undefined || ch === null || ch === false) continue
    node.append(ch instanceof Node ? ch : document.createTextNode(String(ch)))
  }
  return node
}

function middleLabel(text: string, limit: number): Child {
  const [start, end] = middleParts(text, limit)
  if (!end) return text
  return [
    el('span', { class: 'middle-prefix' }, start),
    el('span', { class: 'middle-suffix' }, end),
  ]
}

// A pane's controls are built (and bound) before they are mounted, so the new bindings wait apart from the shown ones.
type RangeBinding = ReturnType<typeof bindHardwareRange>
const builtRangeBindings: RangeBinding[] = []
let shownRangeBindings: RangeBinding[] = []
function swapDetailRanges() {
  for (const binding of shownRangeBindings) binding.dispose()
  shownRangeBindings = builtRangeBindings.splice(0)
}

/** Replace a region's content: give its parts back, fill it, and draw what is new. */
function mount(container: HTMLElement, ...nodes: (HTMLElement | null)[]) {
  if (container?.id === 'detail') swapDetailRanges()
  release(container)
  container.replaceChildren(...nodes.flat().filter(Boolean) as HTMLElement[])
  adopt(container)
}

/** Update a tooltip's text without removing any adopted kit canvas child. */
function setTooltipText(targetEl: HTMLElement, text: string) {
  if (!targetEl) return
  const nonCanvas = [...targetEl.childNodes].filter((n) => !(n.nodeType === 1 && (n as Element).classList.contains('vx-canvas')))
  if (nonCanvas.length === 1 && nonCanvas[0].nodeType === 3) {
    if (nonCanvas[0].textContent === text) return
    nonCanvas[0].textContent = text
  } else {
    for (const n of nonCanvas) n.remove()
    targetEl.append(document.createTextNode(text))
  }
  refresh(targetEl)
}

// #1351 hardware craft control builders.
interface KeyOptions {
  kind?: 'main' | 'danger'
  onClick?: () => void
  disabled?: boolean
  title?: string
  id?: string
  /** The key goes low while work is in flight (setBusy). */
  busyOff?: boolean
  cls?: string
  /** Given for a key that latches. */
  pressed?: boolean
  /** The keyboard shortcut in the cap's corner. */
  etched?: string
  'data-play-url'?: string
}
function key(label: string, { kind, onClick, disabled, title, id, busyOff, cls, pressed, etched, ...rest }: KeyOptions = {}) {
  return el('button', {
    class: `vx-craft-key${cls ? ` ${cls}` : ''}`,
    type: 'button',
    'data-vx-kind': kind,
    'aria-pressed': pressed !== undefined ? String(Boolean(pressed)) : undefined,
    disabled,
    title,
    id,
    'data-busy-off': busyOff ? '' : undefined,
    onClick,
    ...rest,
  },
    el('span', { class: 'vx-craft-cap' },
      etched ? el('span', { class: 'vx-craft-corner', 'aria-hidden': 'true' }, etched) : null,
      el('span', { class: 'vx-craft-legend' }, label),
    ),
    el('span', { class: 'vx-craft-led', 'aria-hidden': 'true' }),
  )
}

function well(input: HTMLElement, { label, hint, cls, prefix }: { label?: string; hint?: string; cls?: string; prefix?: HTMLElement } = {}) {
  input.id ||= nextId('f')
  return el('label', { class: `vx-field${cls ? ` ${cls}` : ''}`, for: input.id },
    label ? el('span', { class: 'vx-field-label' }, label, hint ? el('span', { class: 'field-hint' }, hint) : null) : null,
    el('span', { class: 'vx-well craft-cavity' }, prefix || null, input),
  )
}

/** The browser's own list, seated in the kit's well. */
function picker(select: HTMLSelectElement) {
  select.classList.add('vx-craft-well')
  return el('span', { class: 'vx-craft-picker' }, select)
}

function selectKey(select: HTMLSelectElement, label: string) {
  select.id ||= nextId('s')
  return el('div', { class: 'ctl' },
    el('label', { class: 'ctl-label', for: select.id }, label),
    picker(select),
  )
}

function switchRow(input: HTMLInputElement, label: string, sub?: string) {
  input.setAttribute('role', 'switch')
  return el('label', { class: 'vx-craft-toggle' },
    input,
    el('span', { class: 'vx-craft-toggle-slot', 'aria-hidden': 'true' },
      el('span', { class: 'vx-craft-paddle' }, el('span', { class: 'vx-craft-led' })),
    ),
    el('span', { class: 'switch-words' }, label, sub ? el('small', {}, sub) : null),
  )
}

/** A slotted fader on a native range with dark smoked acrylic trough & LED segments. */
function fader(input: HTMLInputElement, label: string, fmt = (v: string) => v) {
  input.id ||= nextId('r')
  const out = el('output', { for: input.id }, fmt(input.value))
  input.addEventListener('input', () => { out.textContent = fmt(input.value) })
  const segments = el('div', { class: 'vx-craft-segments' },
    ...Array.from({ length: 12 }, () => el('span', { class: 'vx-craft-led' })),
  )
  const housing = el('div', { class: 'vx-craft-range' },
    input,
    el('div', { class: 'vx-craft-track', 'aria-hidden': 'true' },
      segments,
      el('div', { class: 'vx-craft-fader-thumb' }),
    ),
  )
  builtRangeBindings.push(bindHardwareRange(input))
  return el('div', { class: 'ctl ctl-fader' },
    el('label', { class: 'ctl-label', for: input.id }, label, out),
    housing,
  )
}

/** A knurled rotary encoder in a calibrated recessed circular well (#1351). */
function dial(input: HTMLInputElement, label: string, fmt = (v: string) => v) {
  input.id ||= nextId('d')
  const out = el('output', { for: input.id }, fmt(input.value))
  input.addEventListener('input', () => { out.textContent = fmt(input.value) })
  const housing = el('span', { class: 'vx-craft-range vx-craft-dial' },
    input,
    el('span', { class: 'vx-craft-dial-face', 'aria-hidden': 'true' }),
    el('span', { class: 'vx-craft-dial-well', 'aria-hidden': 'true' },
      el('span', { class: 'vx-craft-knob' }),
    ),
  )
  builtRangeBindings.push(bindHardwareRange(input))
  return el('div', { class: 'ctl ctl-dial' },
    housing,
    el('label', { class: 'dial-label', for: input.id },
      el('span', {}, label),
      ' ',
      out,
    ),
  )
}

/** Arrow keys move through a bank of radio keys and pick, with one tab stop, as native radios do. */
function radioKeys(group: HTMLElement) {
  const radios = [...group.querySelectorAll<HTMLElement>('[role="radio"]')]
  const oneStop = () => {
    // With nothing picked the first key keeps the stop, so the bank stays reachable by Tab.
    const on = Math.max(0, radios.findIndex((r) => r.getAttribute('aria-checked') === 'true'))
    radios.forEach((r, i) => r.setAttribute('tabindex', i === on ? '0' : '-1'))
  }
  group.addEventListener('keydown', (e) => {
    const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number | undefined>)[e.key]
    // Keys go to an element. Outside a radio there is none, and indexOf says -1.
    const at = radios.indexOf((e.target as Element).closest('[role="radio"]') as HTMLElement)
    if (!step || at < 0) return
    e.preventDefault()
    e.stopPropagation()
    const to = (at + step + radios.length) % radios.length
    radios[to].click()
    // A pick may rebuild the pane: focus the same key in the bank that is there now. Every bank is made with an aria-label.
    const now = radios[to].isConnected
      ? radios[to]
      : document.querySelectorAll<HTMLElement>(`[role="radiogroup"][aria-label="${CSS.escape(group.getAttribute('aria-label')!)}"] [role="radio"]`)[to]
    now?.focus()
  })
  group.addEventListener('click', oneStop)
  oneStop()
  return group
}

/** A bank of latching mechanical keys (one of many) with always-present LED grooves. */
type Bank = HTMLDivElement & { read: () => string }
function latchBank<T extends string | number>(name: string, label: string, options: { value: T; label: string }[], value: T, onChange?: (val: `${T}`) => void) {
  let current = String(value)
  const group: Bank = el('div', {
    class: 'vx-craft-tabs craft-bank',
    role: 'radiogroup',
    'aria-label': label,
    dataset: { bankName: name },
  },
    ...options.map((o) => {
      const val = String(o.value) as `${T}`
      const selected = val === current
      return el('button', {
        type: 'button',
        role: 'radio',
        class: 'vx-craft-key',
        'aria-checked': String(selected),
        'aria-pressed': String(selected),
        dataset: { value: val },
        onClick: () => {
          if (current === val) return
          current = val
          for (const btn of group.children as HTMLCollectionOf<HTMLElement>) {
            const on = btn.dataset.value === val
            btn.setAttribute('aria-checked', String(on))
            btn.setAttribute('aria-pressed', String(on))
          }
          group.dispatchEvent(new Event('change', { bubbles: true }))
          onChange?.(val)
        },
      },
        el('span', { class: 'vx-craft-cap' }, el('span', { class: 'vx-craft-legend' }, o.label)),
        el('span', { class: 'vx-craft-led', 'aria-hidden': 'true' }),
      )
    }),
  ) as Bank // read comes with the next line
  group.read = () => current
  radioKeys(group)
  return el('div', { class: 'ctl ctl-bank' }, el('span', { class: 'ctl-label' }, label), group)
}
// Only an effect has variations, so only an effect's form makes these banks and reads them.
const bankValue = (wrap: HTMLElement | null) => wrap!.querySelector<Bank>('.craft-bank')!.read()

/** Mechanical tab bank with always-present milled LED grooves (#1351). */
/** What the kit sends from a bank of tabs. */
type TabPicked = CustomEvent<{ index: number }>
function tabs<T extends string>(label: string, items: [value: T, text: string][], current: T, onPick: (v: T) => void, { cls = 'workshop-tabs' } = {}) {
  const count = Math.max(1, items.length)
  const list = el('div', {
    class: `vx-craft-tabs ${cls}`,
    role: 'tablist',
    'aria-label': label,
    'data-caps': 'field',
    style: { '--vx-craft-tab-count': String(count) },
  },
    ...items.map(([value, text], i) => {
      const pos = count <= 1 ? '0%' : `${(i / (count - 1)) * 100}%`
      return el('button', {
        role: 'tab',
        type: 'button',
        class: 'vx-craft-key sub-tab',
        'aria-selected': String(value === current),
        style: { '--vx-craft-tab-position': pos },
        dataset: { value },
      },
        el('span', { class: 'vx-craft-cap' }, el('span', { class: 'vx-craft-legend' }, text)),
        el('span', { class: 'vx-craft-led', 'aria-hidden': 'true' }),
      )
    }),
  )
  list.addEventListener('vx-change', (e) => {
    const picked = items[(e as TabPicked).detail?.index]?.[0]
    if (picked === undefined || picked === current) return
    const held = list.contains(document.activeElement)
    onPick(picked)
    // The pick rebuilds the pane, this bank included, so focus follows to the new bank's key.
    if (held) queueMicrotask(() => document.querySelector<HTMLElement>(`[role="tablist"][aria-label="${CSS.escape(label)}"] [data-value="${CSS.escape(picked)}"]`)?.focus())
  })
  return el('div', { class: 'workshop-tabs-well vx-craft-well' }, list)
}

const lampBadge = (light: string, text: string, title?: string) =>
  el('span', { class: 'vx-badge', title }, light ? el('span', { class: 'vx-lamp', 'data-vx-light': light }) : null, text)

function toast(msg: string, kind: 'info' | 'ok' | 'err' = 'info') {
  vxToast(msg, { kind: kind === 'err' ? 'failed' : kind === 'ok' ? 'done' : 'note', duration: kind === 'err' ? 5500 : 3200 })
}

function fmtSec(sec: number) {
  const s = Number(sec) || 0
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)}s`
  const m = Math.floor(s / 60)
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`
}

/** A transport clock: m:ss, with tenths while the clip is shorter than ten seconds. */
function fmtClock(sec: number, tenths = false) {
  const t = Math.max(0, Number(sec) || 0)
  const s = Math.floor(t)
  const base = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  return tenths ? `${base}.${Math.floor((t - s) * 10)}` : base
}
function fmtBytes(bytes: number) {
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

type Origin = { provider?: string; source?: string }
function providerOf(item: Origin): [tag: string, label: string] {
  const src = String(item.source || item.provider || '').toLowerCase()
  if (src.includes('fal') || item.provider === 'fal') return ['fal', 'fal.ai']
  if (src.includes('lyria') || item.provider === 'gemini') return ['gemini', 'Lyria']
  if (src.includes('url') || item.provider === 'url') return ['url', 'Link']
  if (src.includes('upload') || item.provider === 'upload' || src.includes('flow')) return ['upload', 'Upload']
  return ['other', item.provider || 'audio']
}
const providerTag = (item: Origin) => {
  const [k, label] = providerOf(item)
  return el('span', { class: `tag tag-${k}` }, label)
}

// The server is this repository's own, so an answer is taken for the shape its caller names. This is the one place.
async function api<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(workbenchPath(path), opts)
  const data: T & { error?: string } = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}
const json = (method: 'POST' | 'PUT' | 'PATCH', body: Record<string, unknown>) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

// ── Mobile master-detail ───────────────────────────────────────────────────

function setMobileView(view: MobileView) {
  state.mobileView = view
  $('#workspace').classList.toggle('mobile-detail', view === 'detail')
  if (view === 'detail') {
    $('#detail').scrollTop = 0
    requestAnimationFrame(redrawWaveforms)
  }
}

// The phone and narrow layouts hide the inspector until a row opens it, so a row must open from the
// keyboard too. Its own Play key keeps its keys to itself.
const rowKeys = (open: () => void) => (e: KeyboardEvent) => {
  if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
  e.preventDefault()
  e.stopPropagation()
  open()
}
const focusBackKey = () => $('#detail .mobile-back')?.focus()

// ── Transport ───────────────────────────────────────────────────────────────

const pb = {
  toggle: $('#pb-toggle'),
  glyph: $('#pb-toggle .transport-glyph'),
  word: $('#pb-toggle .transport-word'),
  title: $('#pb-title'),
  sub: $('#pb-sub'),
  time: $('#pb-time'),
  dur: $('#pb-dur'),
  seek: $('#pb-seek'),
  seekWrap: $('#pb-seek-wrap'),
  seekSegments: $('#pb-seek-segments'),
  loop: $('#pb-loop'),
  vol: $('#pb-vol'),
  volWrap: $('#pb-vol-wrap'),
  volOut: $('#pb-vol-out'),
}

if (pb.seekSegments && !pb.seekSegments.children.length) {
  for (let i = 0; i < 12; i++) pb.seekSegments.append(el('span', { class: 'vx-craft-led' }))
}
const seekBinding = pb.seek ? bindHardwareRange(pb.seek) : null
const volBinding = pb.vol ? bindHardwareRange(pb.vol) : null

pb.volWrap?.addEventListener('wheel', (e) => {
  e.preventDefault()
  const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? -e.deltaY : e.deltaX
  if (!delta) return
  const next = Math.max(0, Math.min(100, Number(pb.vol.value) + (delta > 0 ? 3 : -3)))
  if (next !== Number(pb.vol.value)) {
    pb.vol.value = String(next)
    pb.vol.dispatchEvent(new Event('input', { bubbles: true }))
    volBinding?.sync()
  }
}, { passive: false })

const loopOn = () => pb.loop.getAttribute('aria-pressed') === 'true'
const setLoop = (on: boolean) => { if (loopOn() !== on) pb.loop.setAttribute('aria-pressed', String(on)) }

const monitorSettings = [
  { key: 'gain', label: 'Gain', min: -18, max: 6, value: 0, step: 0.5, format: (v: number) => `${v} dB` },
  { key: 'pitch', label: 'Pitch', min: -12, max: 12, value: 0, step: 1, format: (v: number) => `${v} st` },
  { key: 'decay', label: 'Decay', min: 0, max: 2, value: 0, step: 0.05, format: (v: number) => `${v.toFixed(2)} s` },
  { key: 'lowpass', label: 'Lowpass', min: 200, max: 20000, value: 20000, step: 100, format: (v: number) => `${(v / 1000).toFixed(1)} kHz` },
]
const monitorValues = Object.fromEntries(monitorSettings.map(({ key, value }) => [key, value]))
/** The Web Audio graph the player goes through, made at the first play. */
interface Monitor {
  context: AudioContext
  filter: BiquadFilterNode
  gain: GainNode
  output: GainNode
  channels: { analyser: AnalyserNode; samples: Float32Array<ArrayBuffer> }[]
}
let monitor: Monitor | null = null
let playRequest = 0
let vuFrame = 0
let lastMeterAt = 0
let vuUpdater: ((leftDb: number, rightDb: number) => void) | null = null
const miniPeakCache = new Map<string, number[]>()

function connectMonitor() {
  if (!monitor && typeof AudioContext === 'function') {
    const context = new AudioContext()
    const source = context.createMediaElementSource(state.audio)
    const filter = new BiquadFilterNode(context, { type: 'lowpass', Q: -3, frequency: monitorValues.lowpass })
    // Explicit stereo duplicates mono cues onto both monitor channels.
    const gain = new GainNode(context, { channelCount: 2, channelCountMode: 'explicit' })
    const output = new GainNode(context, { gain: Number(pb.vol.value) / 100 })
    const splitter = context.createChannelSplitter(2)
    const channels = Array.from({ length: 2 }, (_, channel) => {
      const analyser = new AnalyserNode(context, { fftSize: 512 })
      splitter.connect(analyser, channel)
      return { analyser, samples: new Float32Array(analyser.fftSize) }
    })
    source.connect(filter).connect(gain)
    gain.connect(output).connect(context.destination)
    gain.connect(splitter)
    state.audio.volume = 1
    monitor = { context, filter, gain, output, channels }
  }
  if (monitor?.context.state === 'suspended') void monitor.context.resume().catch(() => {})
}

function applyMonitorSettings() {
  state.audio.preservesPitch = false
  state.audio.playbackRate = 2 ** (monitorValues.pitch / 12)
  if (!monitor) return
  monitor.filter.frequency.setTargetAtTime(monitorValues.lowpass, monitor.context.currentTime, 0.012)
  applyMonitorGain()
}

function applyMonitorGain() {
  if (!monitor) return
  const remaining = (state.audio.duration - state.audio.currentTime) / state.audio.playbackRate
  const envelope = monitorValues.decay && !state.audio.loop && Number.isFinite(remaining)
    ? Math.max(0, Math.min(1, remaining / monitorValues.decay))
    : 1
  monitor.gain.gain.setTargetAtTime(envelope * 10 ** (monitorValues.gain / 20), monitor.context.currentTime, 0.012)
}

function updateVu(now: number) {
  updateClock()
  if (now - lastMeterAt >= 48) {
    lastMeterAt = now
    if (monitorValues.decay > 0) applyMonitorGain()
    if (monitor && vuUpdater) {
      const peaks = monitor.channels.map(({ analyser, samples }) => {
        analyser.getFloatTimeDomainData(samples)
        let peak = 0
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample))
        return peak > 0 ? 20 * Math.log10(peak) : -Infinity
      })
      vuUpdater(peaks[0], peaks[1])
    }
  }
  vuFrame = requestAnimationFrame(updateVu)
}

function syncMonitor() {
  if (state.isPlaying) {
    if (!vuFrame) vuFrame = requestAnimationFrame(updateVu)
  } else {
    cancelAnimationFrame(vuFrame)
    vuFrame = 0
    vuUpdater?.(-Infinity, -Infinity)
  }
}

function startAudio() {
  const request = ++playRequest
  connectMonitor()
  applyMonitorSettings()
  state.isPlaying = true
  playStateChanged()
  void state.audio.play().catch((err: Error) => {
    if (request !== playRequest) return
    state.isPlaying = false
    playStateChanged()
    toast(`Playback failed: ${err.message}`, 'err')
  })
}

function playAudioUrl(url: string, { key: k, label, sub = '', loop = false }: { key?: string; label?: string; sub?: string; loop?: boolean } = {}) {
  if (state.playingUrl === url && state.isPlaying) {
    stopAudio()
    return
  }
  state.audio.pause()
  const source = /^\/(?:audio|staging)\//.test(url) ? workbenchPath(url) : url
  state.audio.src = `${source}${url.includes('?') ? '&' : '?'}v=${state.cacheBust}`
  state.audio.loop = loop || loopOn()
  state.playingUrl = url
  state.playingKey = k || url
  state.playingLabel = label || url
  state.playingSub = sub
  setLoop(state.audio.loop)
  startAudio()
}

function stopAudio() {
  playRequest++
  state.audio.pause()
  state.audio.currentTime = 0
  state.isPlaying = false
  playStateChanged()
}

/** What follows a start or a stop: the transport, the rows' play marks and the waveforms. */
function playStateChanged() {
  syncMonitor()
  updatePlayerBar()
  renderListOnly()
  syncDetailPlayKeys()
  redrawWaveforms()
}

const canEdit = () => (state.status?.auth ? Boolean(state.status.auth.canEdit) : true)
const isAccessMode = () => state.status?.auth?.mode === 'access'

function renderKeyHintNodes() {
  if (!canEdit()) return [LISTEN_HINT]
  const out: (string | HTMLElement)[] = []
  KEY_HINT_PARTS.forEach((part, idx) => {
    if (idx > 0) out.push(' · ')
    const verb = part[part.length - 1]
    for (let i = 0; i < part.length - 1; i++) {
      if (i > 0) out.push(' ')
      out.push(el('kbd', { class: 'vx-craft-kbd' }, part[i]))
    }
    out.push(' ', verb)
  })
  return out
}

function updatePlayerBar() {
  const wantGlyph = state.isPlaying ? '■' : '▶'
  const wantWord = state.isPlaying ? 'Stop' : 'Play'
  pb.glyph.textContent = wantGlyph
  if (pb.word) pb.word.textContent = wantWord
  pb.toggle.setAttribute('aria-pressed', String(state.isPlaying))
  pb.toggle.classList.toggle('is-playing', state.isPlaying)
  pb.title.textContent = state.playingLabel || 'Ready to audition'
  pb.title.title = pb.title.textContent
  if (state.busy) {
    pb.sub.textContent = state.busyLabel
  } else if (state.playingSub) {
    pb.sub.textContent = state.playingSub
  } else {
    pb.sub.replaceChildren(...renderKeyHintNodes())
  }
  $('#transport').classList.toggle('is-busy', state.busy)
  updateClock()
}

function updateClock() {
  const dur = Number.isFinite(state.audio.duration) ? state.audio.duration : 0
  const cur = Number.isFinite(state.audio.currentTime) ? state.audio.currentTime : 0
  const short = dur > 0 && dur < 10
  const time = fmtClock(cur, short)
  const duration = fmtClock(dur, short)
  if (pb.time.textContent !== time) pb.time.textContent = time
  if (pb.dur.textContent !== duration) pb.dur.textContent = duration
  if (!state.seeking) {
    const frac = dur > 0 ? clamp01(cur / dur) : 0
    const v = String(Math.round(frac * 1000))
    if (pb.seek.value !== v) {
      pb.seek.value = v
      seekBinding?.sync()
    }
  }
}

state.audio.addEventListener('timeupdate', () => {
  updateClock()
  redrawWaveforms()
})
state.audio.addEventListener('loadedmetadata', () => {
  updateClock()
  applyMonitorGain()
})
state.audio.addEventListener('ended', () => {
  if (!state.audio.loop) {
    state.isPlaying = false
    playStateChanged()
  }
})

pb.toggle.addEventListener('click', () => {
  if (state.isPlaying) stopAudio()
  else if (state.playingUrl) startAudio()
  else playSelectedPrimary()
})
pb.loop.addEventListener('click', () => {
  const next = !loopOn()
  setLoop(next)
  state.audio.loop = next
  applyMonitorGain()
})
pb.vol.addEventListener('input', () => {
  const volume = Number(pb.vol.value) / 100
  if (monitor) monitor.output.gain.setTargetAtTime(volume, monitor.context.currentTime, 0.012)
  else state.audio.volume = volume
  pb.volOut.textContent = pb.vol.value
  volBinding?.sync()
})
pb.seek.addEventListener('pointerdown', (event) => {
  if (event.button === 0) state.seeking = true
})
for (const event of ['pointerup', 'pointercancel', 'blur']) {
  addEventListener(event, () => { state.seeking = false })
}
pb.seek.addEventListener('input', () => {
  const dur = Number.isFinite(state.audio.duration) ? state.audio.duration : 0
  const frac = clamp01(Number(pb.seek.value) / 1000)
  seekBinding?.sync()
  if (dur > 0) state.audio.currentTime = frac * dur
})

// ── Waveforms ───────────────────────────────────────────────────────────────

type Tone = 'saved' | 'draft'
interface Wave { peaks: number[]; url: string; tone: Tone }
const waveformRegistry = new Map<HTMLCanvasElement, Wave>()
const WAVE = {
  saved: {
    primary: '#58abb9',
    primaryLit: '#9eeefa',
    primaryGlow: 'rgb(85 194 211 / 0.36)',
    secondary: '#6ab8c8',
    secondaryLit: '#b2f6ff',
    secondaryGlow: 'rgb(93 200 218 / 0.4)',
  },
  draft: {
    primary: '#f2b155',
    primaryLit: '#ffd480',
    primaryGlow: 'rgb(242 177 85 / 0.42)',
    secondary: '#ff4f24',
    secondaryLit: '#ff7b52',
    secondaryGlow: 'rgb(255 79 36 / 0.34)',
  },
}

function drawWaveformCanvas(canvas: HTMLCanvasElement, { peaks = [], url = '', tone = 'saved' }: Partial<Wave>) {
  const dpr = Math.min(3, window.devicePixelRatio || 1)
  const rect = canvas.getBoundingClientRect()
  if (!rect.width) return
  const w = Math.round(rect.width * dpr)
  const h = Math.round((rect.height || 74) * dpr)
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  const ctx = canvas.getContext('2d')! // no other kind of context is ever asked of it
  ctx.clearRect(0, 0, w, h)
  const bars = peaks
  const progress = state.playingUrl === url && state.audio.duration > 0
    ? clamp01(state.audio.currentTime / state.audio.duration)
    : -1
  const colors = WAVE[tone] || WAVE.saved
  const gap = Math.max(1, Math.round(dpr))
  const midY = Math.round(h / 2)

  // The zero line shares the phosphor tint of the measured envelope.
  ctx.fillStyle = 'rgb(255 255 255 / 0.045)'
  for (let i = 1; i < 12; i++) ctx.fillRect(Math.round((w * i) / 12), 0, gap, h)
  for (const y of [0.25, 0.75]) ctx.fillRect(0, Math.floor(h * y), w, gap)
  ctx.fillStyle = colors.primaryGlow
  ctx.fillRect(0, midY, w, gap)

  // Draw the measured peak envelope. With no analysis the empty scope
  // shows only the graticule until the clip is ready.
  if (peaks.length) {
    const step = w / bars.length
    ctx.shadowBlur = 3 * dpr
    for (let i = 0; i < bars.length; i++) {
      const x = step * (i + 0.5)
      const amp = Math.sqrt(clamp01(Number(bars[i]) || 0)) * h * 0.44
      const played = x <= progress * w
      ctx.shadowColor = colors.secondaryGlow
      ctx.fillStyle = played ? colors.secondaryLit : colors.secondary
      ctx.fillRect(x - step * 0.34, midY - amp, step * 0.68, amp)
      ctx.shadowColor = colors.primaryGlow
      ctx.fillStyle = played ? colors.primaryLit : colors.primary
      ctx.fillRect(x - step * 0.34, midY, step * 0.68, amp)
    }
    ctx.shadowBlur = 0
  }

  if (progress >= 0) {
    const px = Math.round(progress * w)
    ctx.fillStyle = colors.primaryGlow
    ctx.fillRect(px - 3 * dpr, 0, 6 * dpr, h)
    ctx.fillStyle = '#fff6f0'
    ctx.fillRect(px - gap, 0, Math.max(2, gap * 2), h)
  }
}

function redrawWaveforms() {
  for (const [canvas, info] of waveformRegistry) {
    if (!canvas.isConnected) {
      waveformRegistry.delete(canvas)
      continue
    }
    drawWaveformCanvas(canvas, info)
  }
}
new ResizeObserver(() => redrawWaveforms()).observe(document.body)

interface ScopeOptions {
  fileDetail: AudioFile
  label: string
  sub: string
  tone: Tone
  loop?: boolean
  /** Stands in for a file with no name. */
  title: string
  /** More controls for the row under the scope. */
  extra?: (HTMLElement | null)[]
}
function waveScope({ fileDetail, label, sub, tone, loop = false, title, extra = [] }: ScopeOptions) {
  const canvas = el('canvas', { class: 'wave-canvas', 'aria-label': `Waveform of ${label}. Click to play from that point.`, role: 'img' })
  const url = fileDetail.url
  waveformRegistry.set(canvas, { peaks: fileDetail.peaks || [], url, tone })

  canvas.addEventListener('click', (e) => {
    const rect = canvas.getBoundingClientRect()
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)))
    if (state.playingUrl !== url) {
      playAudioUrl(url, { key: url, label, sub, loop })
      const seekOnce = () => {
        if (state.playingUrl !== url) return
        if (state.audio.duration > 0) state.audio.currentTime = frac * state.audio.duration
      }
      state.audio.addEventListener('loadedmetadata', seekOnce, { once: true })
    } else if (state.audio.duration > 0) {
      state.audio.currentTime = frac * state.audio.duration
      if (!state.isPlaying) startAudio()
    }
    redrawWaveforms()
  })
  requestAnimationFrame(() => drawWaveformCanvas(canvas, waveformRegistry.get(canvas) || {}))

  const playing = state.isPlaying && state.playingUrl === url
  return el('div', { class: `vx-craft-display scope scope-${tone}` },
    el('div', { class: 'scope-top' },
      el('span', { class: 'scope-title' }, 'Field scope'),
      el('span', { class: 'scope-file', title: fileDetail.file || title }, middleLabel(fileDetail.file || title, 40)),
    ),
    canvas,
    el('div', { class: 'scope-foot' },
      key(playing ? 'Stop' : 'Play', {
        cls: 'scope-play',
        pressed: playing,
        'data-play-url': url,
        onClick: () => playAudioUrl(url, { key: url, label, sub, loop }),
      }),
      el('div', { class: 'scope-metrics' },
        fileDetail.duration ? el('span', {}, el('b', {}, 'LEN'), fmtSec(fileDetail.duration)) : null,
        fileDetail.peakDb !== undefined ? el('span', {}, el('b', {}, 'PEAK'), `${fileDetail.peakDb} dB`) : null,
        fileDetail.rmsDb !== undefined ? el('span', {}, el('b', {}, 'RMS'), `${fileDetail.rmsDb} dB`) : null,
        fileDetail.sizeBytes ? el('span', {}, el('b', {}, 'SIZE'), fmtBytes(fileDetail.sizeBytes)) : null,
      ),
      ...extra,
    ),
  )
}

function stereoMeter() {
  const vuHost = el('div', { class: 'vx-craft-vu' })
  vuUpdater = mountStereoVu(vuHost)
  const scaleLabels = [-24, '', -20, '', -16, '', -12, '', -8, '', -4, '', 0]
  return el('section', { class: 'vx-craft-display vu-well', 'aria-label': 'Stereo VU meter' },
    el('div', { class: 'vu-heading' }, el('span', {}, 'Stereo VU'), el('span', {}, 'dBFS')),
    el('div', { class: 'vu-grid' },
      el('div', { class: 'vu-ch-col', 'aria-hidden': 'true' }, el('span', {}, 'L'), el('span', {}, 'R')),
      vuHost,
      el('div', { class: 'vu-scale-h', 'aria-hidden': 'true' },
        ...scaleLabels.map((db) => el('span', {}, db === '' ? '' : String(db))),
      ),
    ),
  )
}

function monitorRack() {
  return el('div', { class: 'monitor-rack', role: 'group', 'aria-label': 'Audition settings' },
    el('span', { class: 'monitor-label' }, 'Monitor trim'),
    ...monitorSettings.map(({ key: k, label, min, max, step, format }) =>
      dial(el('input', {
        type: 'range', min, max, step, value: String(monitorValues[k]),
        onInput: (event) => {
          monitorValues[k] = event.currentTarget.valueAsNumber
          applyMonitorSettings()
        },
      }), label, (v) => format(Number(v))),
    ),
  )
}

/** Keep the detail pane's Play/Stop legends true without rebuilding it. */
function syncDetailPlayKeys() {
  for (const b of document.querySelectorAll<HTMLElement>('#detail [data-play-url]')) {
    const active = state.isPlaying && state.playingUrl === b.dataset.playUrl
    const want = active ? 'Stop' : 'Play'
    const labelNode = b.querySelector('.vx-craft-legend') || b.querySelector('.vx-label') || b
    if (labelNode.textContent !== want) {
      labelNode.textContent = want
    }
    b.setAttribute('aria-pressed', String(active))
  }
}

// ── Data loading ────────────────────────────────────────────────────────────

async function loadLibrary({ keepSelection = true }: { keepSelection?: boolean } = {}) {
  const data = await api<LibraryAnswer>('/api/library')
  state.status = data.status
  state.items = data.items
  state.stations = data.stations
  state.drafts = data.drafts
  state.cacheBust = Date.now()
  // A save can put new audio under the same name, so rows fall back until their peaks are read again.
  miniPeakCache.clear()
  updateTopBar()

  if (state.tab === 'radio') {
    if (!keepSelection || !state.stations.some((s) => s.id === state.selectedStationId)) {
      state.selectedStationId = state.stations[0]?.id ?? null
    }
    if (state.selectedId && !state.items.some((i) => i.id === state.selectedId)) {
      state.selectedId = null
      state.selectedDetail = null
    }
  } else if (!keepSelection || !state.items.some((i) => i.id === state.selectedId)) {
    state.selectedId = filteredItems()[0]?.id ?? null
  }

  renderSidebar()
  if (state.tab === 'radio' && !state.selectedId) renderRadioDetail()
  else if (state.selectedId) await loadItemDetail(state.selectedId)
  else renderDetailEmpty()
}

async function loadItemDetail(id: string, { auditionSource }: { auditionSource?: Audition } = {}) {
  state.selectedId = id
  try {
    const detail = await api<SoundDetail>(`/api/item?id=${encodeURIComponent(id)}`)
    if (state.selectedId !== id) return // a newer pick won
    if (state.selectedDetail?.id !== id) state.auditionSource = 'live'
    state.selectedDetail = detail
    if (detail.fileDetails?.[0]?.peaks?.length) {
      miniPeakCache.set(detail.id, miniWaveBars(detail.id, detail.kind, detail.duration, detail.fileDetails[0].peaks, 24))
    }
    state.selectedVarIndex = Math.min(state.selectedVarIndex, Math.max(0, detail.fileDetails.length - 1))
    if (!detail.drafts.some((d) => d.draftId === state.selectedDraftId)) {
      state.selectedDraftId = detail.drafts[0]?.draftId ?? null
      state.selectedDraftVarIndex = 0
    }
    if (auditionSource) state.auditionSource = auditionSource
    renderListOnly()
    renderItemDetail()
  } catch (err) {
    toast(`Failed to load ${id}: ${(err as Error).message}`, 'err')
  }
}

function updateTopBar() {
  const c = state.status?.counts
  if (!c) return
  const setCount = (id: `#count-${Kind}`, n: number) => {
    const node = $(id)
    const text = countFormat.format(n)
    if (node && node.textContent !== text) node.textContent = text
  }
  setCount('#count-sfx', worstData ? 1284 : c.sfx)
  setCount('#count-bed', c.beds)
  setCount('#count-music', c.music)
  setCount('#count-radio', c.radioStations)

  const editable = canEdit()
  const hosted = isAccessMode()
  const hasDrafts = editable && c.drafts > 0
  const pill = $('#btn-drafts-pill')
  const saveAll = $('#btn-save-all')
  const mcpBtn = $('#btn-mcp-info')
  const loginBtn = $('#btn-auth-login')
  const logoutBtn = $('#btn-auth-logout')
  const draftLabel = `${countFormat.format(c.drafts)} ${c.drafts === 1 ? 'draft' : 'drafts'}`
  $('#drafts-count-label').textContent = draftLabel
  pill.hidden = !editable
  pill.disabled = !hasDrafts
  pill.dataset.hasDrafts = String(hasDrafts)
  setTooltipText($('#tip-drafts'), hasDrafts ? 'Open the first unsaved draft' : 'No unsaved drafts')
  saveAll.hidden = !editable
  saveAll.disabled = !hasDrafts || state.busy || state.saveAllState !== 'idle'
  if (state.saveAllState === 'idle') setActionLabel(saveAll, saveAllIdleText())

  const showProviders = editable
  // The well they stand in goes with them: an empty one is a hole in the plate.
  $('.provider-pill').hidden = !showProviders
  $('#pill-fal').hidden = !showProviders
  $('#pill-gemini').hidden = !showProviders
  if (mcpBtn.hidden) mcpBtn.hidden = false
  const showLogin = hosted && !editable
  const showLogout = hosted && editable
  if (loginBtn && loginBtn.hidden !== !showLogin) loginBtn.hidden = !showLogin
  if (logoutBtn) {
    if (state.status?.auth?.email) logoutBtn.title = `Signed in as ${state.status.auth.email} — click to sign out`
    if (logoutBtn.hidden !== !showLogout) logoutBtn.hidden = !showLogout
  }
  if (editable && !state.eventsConnected) connectEvents()
  updatePlayerBar()

  // The counts above came from this same status.
  const falOk = state.status!.providers.falKeyPresent
  const gemOk = state.status!.providers.geminiKeyPresent
  $('#dot-fal').dataset.vxLight = falOk ? 'go' : 'stop'
  $('#dot-gemini').dataset.vxLight = gemOk ? 'go' : 'stop'
  setTooltipText($('#tip-fal'), falOk ? 'fal.ai ready' : 'fal.ai API key missing')
  setTooltipText($('#tip-gemini'), gemOk ? 'Lyria 3 ready' : 'Gemini API key missing')

  for (const tabBtn of document.querySelectorAll<HTMLElement>('.mode-bank .mode-tab')) {
    const active = tabBtn.dataset.tab === state.tab
    tabBtn.setAttribute('aria-selected', String(active))
    tabBtn.tabIndex = active ? 0 : -1
  }
}

function filteredItems() {
  const q = state.search.trim().toLowerCase()
  return state.items.filter((i) => {
    if (i.kind !== state.tab) return false
    if (state.onlyDrafts && i.draftCount === 0) return false
    if (state.category !== 'all' && i.category !== state.category) return false
    if (state.providerFilter !== 'all') {
      if (state.providerFilter === 'custom') {
        if (!['upload', 'url'].includes(i.provider)) return false
      } else if (i.provider !== state.providerFilter) return false
    }
    if (q && !`${i.id} ${i.cue} ${i.title} ${displayTitle(i)} ${i.category} ${i.prompt} ${i.source} ${i.files.join(' ')}`.toLowerCase().includes(q)) return false
    return true
  })
}

function playSelectedPrimary() {
  const d = state.selectedDetail
  // `false` for the live sound reads as no draft below.
  const draft = (state.auditionSource === 'draft' && d?.drafts.find((item) => item.draftId === state.selectedDraftId)) as DraftDetail | undefined
  const draftFile = draft?.fileDetails[state.selectedDraftVarIndex]
  if (draftFile) { // it came from `draft`, and that from `d`
    playAudioUrl(draftFile.url, { key: draft!.draftId, label: `${d!.title} (Draft)`, sub: d!.id, loop: draft!.config?.loop ?? d!.loop })
    return
  }
  if (d?.fileDetails?.length) {
    const fd = d.fileDetails[state.selectedVarIndex] || d.fileDetails[0]
    playAudioUrl(fd.url, { key: d.id, label: `${d.title} (Saved)`, sub: d.id, loop: d.loop })
    return
  }
  const first = filteredItems()[0]
  if (first?.files?.[0]) playAudioUrl(`/audio/${first.files[0]}`, { key: first.id, label: first.title, sub: first.id, loop: first.loop })
}

// ── Sidebar ─────────────────────────────────────────────────────────────────

/** The head (search, filters, the new-station form) is adopted; the aperture rows stay plain. */
function renderSidebar() {
  if (state.tab === 'radio') {
    renderRadioSidebarHead()
  } else {
    renderLibraryHead()
  }
  renderListOnly()
}

function renderLibraryHead() {
  const allOfKind = state.items.filter((i) => i.kind === state.tab)
  const categories = ['all', ...new Set(allOfKind.map((i) => i.category))]
  if (!categories.includes(state.category)) state.category = 'all'
  const unsaved = allOfKind.filter((i) => i.draftCount > 0).length

  const search = el('input', {
    class: 'search-input',
    type: 'search',
    placeholder: `Search ${countFormat.format(worstData && state.tab === 'sfx' ? 1284 : allOfKind.length)} cues`,
    'aria-label': 'Search the library',
    autocomplete: 'off',
    value: state.search,
    onInput: (e) => {
      state.search = e.target.value
      renderListOnly()
    },
  })
  const cat = el('select', {
    id: 'f-category',
    onChange: (e) => { state.category = e.target.value; renderListOnly() },
  }, ...categories.map((c) => el('option', { value: c, selected: state.category === c }, c === 'all' ? 'All categories' : c)))
  const prov = el('select', {
    id: 'f-provider',
    onChange: (e) => { state.providerFilter = e.target.value; renderListOnly() },
  },
    el('option', { value: 'all', selected: state.providerFilter === 'all' }, 'Any source'),
    el('option', { value: 'fal', selected: state.providerFilter === 'fal' }, 'fal.ai'),
    el('option', { value: 'gemini', selected: state.providerFilter === 'gemini' }, 'Lyria 3'),
    el('option', { value: 'custom', selected: state.providerFilter === 'custom' }, 'Uploaded'),
  )
  const editable = canEdit()
  const unsavedKey = key(`Unsaved ${unsaved}`, {
    cls: 'unsaved-key',
    disabled: !editable,
    pressed: editable && state.onlyDrafts,
    title: editable ? 'Show only cues with a staged draft' : 'Owner sign-in required to manage drafts',
    onClick: () => {
      if (!editable) return
      state.onlyDrafts = !state.onlyDrafts
      unsavedKey.setAttribute('aria-pressed', String(state.onlyDrafts))
      renderListOnly()
    },
  })

  mount($('#sidebar-head'),
    el('div', { class: 'search-row' }, well(search, { cls: 'search-well', prefix: el('span', { class: 'search-glyph', 'aria-hidden': 'true' }, '⌕') }), unsavedKey),
    el('div', { class: 'filter-row' },
      picker(cat),
      picker(prov),
    ),
  )
  cat.setAttribute('aria-label', 'Category')
  prov.setAttribute('aria-label', 'Source')
}

function renderListOnly() {
  const scrollView = $('#cue-scroll-view')
  if (!scrollView) return
  if (state.tab === 'radio') return renderStationList(scrollView)
  const items = filteredItems()
  const list = el('div', { class: 'item-list', id: 'item-list', role: 'list' })
  if (!items.length) list.append(el('div', { class: 'list-empty' }, 'No sounds match these filters.'))
  for (const item of items) {
    const title = displayTitle(item)
    const file = item.files[0]
    const firstFile = file ? `/audio/${file}` : null
    const playing = state.isPlaying && (state.playingKey === item.id || (firstFile && state.playingUrl === firstFile))
    const selected = state.selectedId === item.id
    const open = () => {
      setMobileView('detail')
      return loadItemDetail(item.id)
    }
    list.append(el('div', {
      class: `item-row vx-craft-row${selected ? ' selected' : ''}${playing ? ' playing' : ''}`,
      role: 'listitem',
      'aria-current': selected ? 'true' : undefined,
      tabindex: '0',
      dataset: { id: item.id },
      title,
      onClick: () => void open(),
      onKeydown: rowKeys(() => void open().then(focusBackKey)),
    },
      el('span', { class: 'vx-craft-led row-lens', 'aria-hidden': 'true' }),
      el('div', { class: 'row-main' },
        el('div', { class: 'row-title', title }, middleLabel(title, 24)),
        el('div', { class: 'row-id', title: file ? `${item.id} · ${file}` : item.id }, middleLabel(file || item.id, 26)),
        el('div', { class: 'row-mini-wave', 'aria-hidden': 'true' },
          ...(miniPeakCache.get(item.id) || miniWaveBars(item.id, item.kind, item.duration, null, 24)).map((h: number) =>
            el('i', { style: { '--h': `${Math.round(h * 100)}%` } }),
          ),
        ),
      ),
      el('div', { class: 'row-right' },
        el('div', { class: 'row-tags' },
          item.draftCount ? el('span', { class: 'tag tag-draft', title: `${item.draftCount} unsaved draft(s)` }, 'draft') : null,
          item.files.length > 1 ? el('span', { class: 'tag' }, `${item.files.length}×`) : null,
          providerTag(item),
        ),
        el('span', { class: 'row-dur' }, item.exists ? fmtSec(item.duration) : 'missing'),
      ),
      el('span', { class: 'row-play-socket' },
        el('button', {
          class: 'row-play',
          type: 'button',
          'aria-label': firstFile ? `${playing ? 'Stop' : 'Play'} ${item.title}` : 'No audio file yet',
          disabled: !firstFile,
          onClick: (e) => {
            e.stopPropagation()
            if (firstFile) playAudioUrl(firstFile, { key: item.id, label: item.title, sub: item.id, loop: item.loop })
          },
        }, playing ? '■' : '▶'),
      ),
    ))
  }
  const prevScroll = scrollView.scrollTop
  scrollView.replaceChildren(list)
  scrollView.scrollTop = prevScroll
}

// ── Inspector (SFX, beds, place music, one radio track) ─────────────────────

function renderDetailEmpty() {
  waveformRegistry.clear()
  vuUpdater = null
  mount($('#detail'), el('div', { class: 'empty-state' },
    el('h2', {}, 'Pick a sound'),
    el('p', {}, 'Choose an effect, bed, place track or station to read its prompt, audition it, regenerate it, upload a file or import a link.'),
  ))
}

function renderItemDetail() {
  const item = state.selectedDetail
  if (!item) return renderDetailEmpty()
  waveformRegistry.clear()
  vuUpdater = null

  const editable = canEdit()
  const activeDraft = editable ? (item.drafts.find((d) => d.draftId === state.selectedDraftId) || item.drafts[0] || null) : null
  const currentFile = item.fileDetails[state.selectedVarIndex] || item.fileDetails[0] || null

  const backKey = item.kind === 'radio' && state.tab === 'radio'
    ? key('← Station', {
        cls: 'back-key',
        onClick: () => {
          state.selectedId = null
          state.selectedDetail = null
          renderRadioDetail()
        },
      })
    : key('← Library', { cls: 'back-key mobile-back', onClick: () => setMobileView('list') })

  const head = el('div', { class: 'inspector-head', dataset: { itemId: item.id } },
    el('div', { class: 'inspector-title-wrap' },
      backKey,
      el('h2', { class: 'inspector-title', title: displayTitle(item) }, displayTitle(item)),
      el('div', { class: 'inspector-meta' },
        el('span', { class: 'mono', title: item.id }, middleParts(item.id, 60).join('')),
        el('span', { class: 'tag' }, item.category),
        providerTag(item),
        item.model ? el('span', { class: 'mono quiet' }, item.model) : null,
        item.bpm ? el('span', { class: 'tag' }, `${item.bpm} BPM`) : null,
        item.loop ? el('span', { class: 'tag' }, 'Loop') : null,
      ),
    ),
    el('div', { class: 'inspector-actions' },
      key(state.generating ? 'Generating…' : 'Regenerate', {
        id: 'btn-regenerate',
        kind: 'main',
        etched: 'R',
        busyOff: editable && Boolean(item.prompt),
        disabled: !editable || state.busy || !item.prompt,
        title: editable ? 'Regenerate now with the same prompt and settings (R)' : 'Owner sign-in required to regenerate',
        onClick: () => editable && void runRegenerate(item.id, {}),
      }),
    ),
  )

  const makeVarBank = (name: string, label: string, details: AudioFile[], currentIndex: number, onPick: (i: number) => void) => details.length > 1
    ? radioKeys(el('div', { class: 'vx-craft-tabs craft-bank var-bank', role: 'radiogroup', 'aria-label': label, dataset: { bankName: name } },
        ...details.map((_, i: number) => el('button', {
          type: 'button',
          role: 'radio',
          class: 'vx-craft-key',
          'aria-checked': String(currentIndex === i),
          'aria-pressed': String(currentIndex === i),
          onClick: () => { if (currentIndex !== i) onPick(i) },
        },
          el('span', { class: 'vx-craft-cap' }, el('span', { class: 'vx-craft-legend' }, `V${i + 1}`)),
          el('span', { class: 'vx-craft-led', 'aria-hidden': 'true' }),
        )),
      ))
    : null

  const varBank = makeVarBank(`saved-var-${item.id}`, 'Saved variation', item.fileDetails, state.selectedVarIndex, (i: number) => {
    state.selectedVarIndex = i
    renderItemDetail()
  })

  const saved = currentFile
    ? waveScope({
        fileDetail: currentFile,
        title: 'Live',
        label: `${item.title} (Saved${item.fileDetails.length > 1 ? ` #${state.selectedVarIndex + 1}` : ''})`,
        sub: `${item.id} · ${item.source}`,
        tone: 'saved',
        loop: item.loop,
        extra: [varBank],
      })
    : el('div', { class: 'vx-craft-display scope scope-empty' },
        el('span', { class: 'scope-title' }, 'Field scope'),
        el('p', {}, 'No saved MP3 on disk yet. Regenerate, upload or import from a link below.'),
      )

  let draft: HTMLElement | null = null
  if (activeDraft) {
    const draftFile = activeDraft.fileDetails[state.selectedDraftVarIndex] || activeDraft.fileDetails[0]
    const takeBank = item.drafts.length > 1
      ? radioKeys(el('div', { class: 'vx-craft-tabs craft-bank', role: 'radiogroup', 'aria-label': 'Draft take' },
          ...item.drafts.map((d, idx: number) => el('button', {
            type: 'button',
            role: 'radio',
            class: 'vx-craft-key',
            'aria-checked': String(d.draftId === activeDraft.draftId),
            'aria-pressed': String(d.draftId === activeDraft.draftId),
            onClick: () => { state.selectedDraftId = d.draftId; state.selectedDraftVarIndex = 0; renderItemDetail() },
          },
            el('span', { class: 'vx-craft-cap' }, el('span', { class: 'vx-craft-legend' }, `T${item.drafts.length - idx}`)),
            el('span', { class: 'vx-craft-led', 'aria-hidden': 'true' }),
          )),
        ))
      : null
    const draftVarBank = makeVarBank(`draft-var-${activeDraft.draftId}`, 'Draft variation', activeDraft.fileDetails, state.selectedDraftVarIndex, (i: number) => {
      state.selectedDraftVarIndex = i
      renderItemDetail()
    })
    draft = el('div', { class: 'draft-deck' },
      draftFile
        ? waveScope({
            fileDetail: draftFile,
            title: 'Draft',
            label: `${item.title} (Draft · ${activeDraft.action})`,
            sub: `${activeDraft.config?.model || activeDraft.action}`,
            tone: 'draft',
            loop: activeDraft.config?.loop ?? item.loop,
            extra: [draftVarBank],
          })
        : null,
      el('div', { class: 'draft-bar' },
        el('div', { class: 'draft-tags' },
          lampBadge('accent', activeDraft.action),
          activeDraft.variationIndex !== null && activeDraft.variationIndex !== undefined ? el('span', { class: 'tag' }, `Slot ${activeDraft.variationIndex + 1}`) : null,
          takeBank,
        ),
        el('div', { class: 'key-row' },
          key('Discard', { kind: 'danger', busyOff: true, disabled: state.busy, onClick: () => void runDiscardDraft(activeDraft.draftId) }),
          key('Save to game', { kind: 'main', busyOff: true, disabled: state.busy, title: 'Save this draft (⌘S)', onClick: () => void runSaveDraft(activeDraft.draftId) }),
        ),
      ),
      activeDraft.config?.prompt ? el('p', { class: 'draft-prompt' }, el('b', {}, 'Draft prompt '), activeDraft.config.prompt) : null,
    )
  }

  if (!draft) state.auditionSource = 'live'
  const scopeStack = el('div', { class: 'scope-stack' }, saved, draft)
  const syncSource = () => {
    const draftSelected = state.auditionSource === 'draft'
    saved.hidden = draftSelected
    if (draft) draft.hidden = !draftSelected
    requestAnimationFrame(redrawWaveforms)
  }
  const sourceBank = draft && latchBank('audition-source', 'Audition source', [
    { value: 'live', label: 'Live' },
    { value: 'draft', label: 'Draft' },
  ], state.auditionSource, (val) => {
    state.auditionSource = val
    syncSource()
  })
  if (sourceBank) sourceBank.classList.add('audition-source')
  syncSource()
  const deck = el('section', { class: 'audition', 'aria-label': 'Audition' },
    el('div', { class: 'scope-layout' }, scopeStack, el('div', { class: 'scope-side' }, stereoMeter(), sourceBank)),
    monitorRack(),
  )
  if (item.sourceUrl || item.originalFilename) {
    deck.append(el('p', { class: 'source-note mono' }, item.sourceUrl ? `Source URL: ${item.sourceUrl}` : `Uploaded file: ${item.originalFilename}`))
  }

  const workTabs = tabs('Change this sound', [['ai', 'AI prompt'], ['upload', 'Upload file'], ['url', 'Import link']], state.inspectorTab, (v) => {
    state.inspectorTab = v
    renderItemDetail()
  })
  const panel = el('section', { class: 'panel workshop', 'aria-label': 'Change this sound' },
    el('div', { class: 'panel-head' }, workTabs),
    state.inspectorTab === 'ai' ? buildAiRegenForm(item) : state.inspectorTab === 'upload' ? buildUploadForm(item) : buildUrlImportForm(item),
  )
  mount($('#detail'), head, deck, el('div', { class: 'console-seam', role: 'separator' }), panel)
}

function costText(v: GenerationSettings) {
  if (v.provider === 'fal') {
    const slots = v.variationIndex !== undefined ? 1 : v.variations
    const usd = Math.min(30, Math.max(0.5, v.durationSec)) * slots * 0.002
    return `~$${usd.toFixed(4)} · ${slots} fal call${slots > 1 ? 's' : ''}`
  }
  return `~$${(v.model.includes('pro') ? 0.08 : 0.04).toFixed(2)} · 1 Lyria call`
}

function buildAiRegenForm(item: SoundDetail) {
  const sfx = item.kind === 'sfx'
  const promptEl = el('textarea', { id: 'f-prompt', rows: 3, placeholder: 'Describe the sound or music to generate' })
  promptEl.value = item.prompt || ''

  const modelEl = el('select', { id: 'f-model' }, ...MODEL_OPTIONS.map((m) => el('option', { value: m.value, selected: item.model === m.value }, m.label)))
  if (item.model && !MODEL_OPTIONS.some((m) => m.value === item.model)) modelEl.append(el('option', { value: item.model, selected: true }, item.model))

  const durEl = el('input', { id: 'f-dur', type: 'range', min: '0.5', max: '30', step: '0.05', value: String(item.durationSec || 1) })
  const infEl = el('input', { id: 'f-inf', type: 'range', min: '0', max: '1', step: '0.05', value: String(item.promptInfluence ?? 0.65) })
  const lufsEl = el('input', { id: 'f-lufs', type: 'range', min: '-30', max: '-8', step: '1', value: String(item.lufs ?? -18) })
  const cfEl = el('input', { id: 'f-cf', type: 'range', min: '0', max: '6', step: '0.1', value: String(item.crossfadeSec ?? 0) })
  const bpmEl = el('input', { id: 'f-bpm', type: 'number', inputmode: 'numeric', min: '40', max: '220', step: '1', value: item.bpm ? String(item.bpm) : '', placeholder: '—' })
  const bitrateEl = el('select', { id: 'f-br' }, ...BITRATES.map((b) => el('option', { value: b, selected: (item.bitrate || '80k') === b }, b)))
  const loopEl = el('input', { id: 'f-loop', type: 'checkbox', checked: Boolean(item.loop) })
  const varsBank = sfx ? latchBank(`vars-${item.id}`, 'Variations', [1, 2, 3, 4].map((n) => ({ value: n, label: String(n) })), Math.min(4, Math.max(1, item.variations || 1))) : null
  const slotBank = sfx ? latchBank<string | number>(`slot-${item.id}`, 'Target slot', [{ value: '', label: 'All' }, ...[0, 1, 2, 3].map((i) => ({ value: i, label: `#${i + 1}` }))], '') : null
  const cost = el('output', { class: 'cost', 'aria-live': 'polite' })

  const readValues = (): GenerationSettings => {
    const model = modelEl.value
    const provider = model.startsWith('fal-ai/') ? 'fal' : 'gemini'
    const slot = sfx ? bankValue(slotBank) : ''
    return {
      prompt: promptEl.value,
      provider,
      model,
      durationSec: Number(durEl.value) || 1,
      promptInfluence: provider === 'fal' ? Number(infEl.value) : null,
      variations: sfx ? Math.min(4, Math.max(1, Number(bankValue(varsBank)) || 1)) : 1,
      variationIndex: sfx && slot !== '' ? Number(slot) : undefined,
      lufs: Number(lufsEl.value) || -18,
      crossfadeSec: Number(cfEl.value) || 0,
      bpm: bpmEl.value ? Number(bpmEl.value) : undefined,
      bitrate: bitrateEl.value,
      loop: loopEl.checked,
    }
  }
  const updateCost = () => { cost.textContent = costText(readValues()) }

  const editable = canEdit()
  const lockTip = 'Owner sign-in required'
  const resetPrompt = item.defaultPrompt && item.defaultPrompt !== item.prompt
    ? el('button', { type: 'button', class: 'text-link', disabled: !editable, title: editable ? undefined : lockTip, onClick: () => { if (editable) promptEl.value = item.defaultPrompt } }, 'Reset to default prompt')
    : null

  const form = el('div', { class: 'form' },
    el('div', { class: 'prompt-block' }, well(promptEl, { label: 'Generation prompt', cls: 'prompt-field' }), resetPrompt),
    el('div', { class: 'rack' },
      el('div', { class: 'rack-col rack-source' },
        selectKey(modelEl, 'Provider and model'),
        fader(durEl, 'Duration', (v) => `${Number(v).toFixed(2)} s`),
        (item.kind === 'music' || item.kind === 'radio') ? well(bpmEl, { label: 'BPM', cls: 'bpm-field' }) : null,
      ),
      el('div', { class: 'rack-col rack-dials' },
        dial(infEl, 'Influence', (v) => Number(v).toFixed(2)),
        dial(lufsEl, 'LUFS', (v) => v),
      ),
      sfx ? el('div', { class: 'variation-slots' }, varsBank, slotBank) : null,
      el('div', { class: 'rack-col rack-master' },
        fader(cfEl, 'Loop crossfade', (v) => `${Number(v).toFixed(1)} s`),
        selectKey(bitrateEl, 'MP3 bitrate'),
        switchRow(loopEl, 'Seamless loop', 'Crossfade the tail into the head'),
      ),
    ),
    el('div', { class: 'form-actions' },
      el('div', { class: 'estimate' }, el('span', { class: 'estimate-label' }, editable ? 'Estimate' : 'Public listen · sign in to edit'), cost),
      el('div', { class: 'key-row' },
        key('Save config only', {
          busyOff: editable,
          disabled: !editable || state.busy,
          title: editable ? undefined : lockTip,
          onClick: async () => {
            if (!editable) return
            try {
              const v = readValues()
              delete v.variationIndex
              await api('/api/item/config', json('PUT', { id: item.id, ...v }))
              toast('Saved prompt and settings to catalog.json', 'ok')
              await loadLibrary()
            } catch (err) {
              toast((err as Error).message, 'err')
            }
          },
        }),
        key('Regenerate to draft', { busyOff: editable, disabled: !editable || state.busy, title: editable ? undefined : lockTip, onClick: () => editable && void runRegenerate(item.id, { ...readValues(), save: false }) }),
        key('Regenerate & save', { kind: 'main', busyOff: editable, disabled: !editable || state.busy, title: editable ? undefined : lockTip, onClick: () => editable && void runRegenerate(item.id, { ...readValues(), save: true }) }),
      ),
    ),
  )
  form.addEventListener('input', updateCost)
  form.addEventListener('change', updateCost)
  updateCost()
  return form
}

/** A drop target that is also a button: drag a file onto it or press it to browse. */
function dropzone(heading: string, hint: string, onFile: (file: File) => void) {
  const label = el('span', { class: 'drop-hint' }, hint)
  const input = el('input', {
    type: 'file',
    accept: 'audio/*,.mp3,.wav,.m4a,.ogg,.flac,.webm',
    hidden: true,
    onChange: () => {
      const f = input.files?.[0]
      if (f) { label.textContent = `Selected: ${f.name} (${fmtBytes(f.size)})`; onFile(f) }
    },
  })
  const zone = el('div', {
    class: 'dropzone craft-cavity',
    role: 'button',
    tabindex: '0',
    onClick: () => input.click(),
    onKeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click() } },
    onDragover: (e) => { e.preventDefault(); zone.classList.add('dragover') },
    onDragleave: () => zone.classList.remove('dragover'),
    onDrop: (e) => {
      e.preventDefault()
      zone.classList.remove('dragover')
      const f = e.dataTransfer?.files?.[0]
      if (f) { label.textContent = `Selected: ${f.name} (${fmtBytes(f.size)})`; onFile(f) }
    },
  }, el('span', { class: 'drop-glyph', 'aria-hidden': 'true' }, '⤓'), el('strong', {}, heading), label, input)
  return zone
}

function importOptions(item: SoundDetail) {
  const sfx = item.kind === 'sfx'
  const slot = sfx ? latchBank<string | number>(`imp-slot-${item.id}`, 'Replace', [{ value: '', label: 'All' }, ...[0, 1, 2, 3].map((i) => ({ value: i, label: `#${i + 1}` }))], '') : null
  const cf = el('input', { type: 'range', min: '0', max: '6', step: '0.1', value: String(item.kind === 'radio' ? 0 : (item.crossfadeSec ?? 0)) })
  const norm = el('input', { type: 'checkbox', checked: true })
  const loop = el('input', { type: 'checkbox', checked: Boolean(item.loop) })
  const saveNow = el('input', { type: 'checkbox', checked: false })
  const node = el('div', { class: 'rack rack-import' },
    el('div', { class: 'rack-col' }, slot, fader(cf, 'Loop crossfade (0 keeps it intact)', (v) => `${Number(v).toFixed(1)} s`)),
    el('div', { class: 'rack-col switches' },
      switchRow(norm, 'Normalize', 'Loudness to the target LUFS'),
      switchRow(loop, 'Seamless loop'),
      switchRow(saveNow, 'Save immediately', 'Skip the draft'),
    ),
  )
  return {
    node,
    read: () => ({
      variationIndex: sfx && bankValue(slot) !== '' ? Number(bankValue(slot)) : undefined,
      crossfadeSec: Number(cf.value) || 0,
      normalize: norm.checked,
      loop: loop.checked,
      save: saveNow.checked,
    }),
  }
}

function buildUploadForm(item: SoundDetail) {
  let chosenFile: File | null = null
  const editable = canEdit()
  const opts = importOptions(item)
  return el('div', { class: 'form' },
    dropzone('Drop an audio file here, or press to browse', 'MP3, WAV, M4A, OGG, FLAC or WebM, up to 64 MB', (f) => { chosenFile = f }),
    opts.node,
    el('div', { class: 'form-actions' },
      el('span', { class: 'quiet' }, editable ? 'Processed with ffmpeg to 44.1 kHz stereo MP3.' : 'Processed with ffmpeg to 44.1 kHz stereo MP3 · owner sign-in required to upload.'),
      key('Upload & process', {
        kind: 'main',
        busyOff: editable,
        disabled: !editable || state.busy,
        title: editable ? undefined : 'Owner sign-in required',
        onClick: async () => {
          if (!editable) return
          if (!chosenFile) return toast('Pick or drop an audio file first', 'err')
          const o = opts.read()
          setBusy(true, 'Processing the uploaded file…')
          try {
            const params = new URLSearchParams({
              id: item.id,
              filename: chosenFile.name,
              normalize: String(o.normalize),
              loop: String(o.loop),
              crossfadeSec: String(o.crossfadeSec),
              save: String(o.save),
            })
            if (o.variationIndex !== undefined) params.set('variationIndex', String(o.variationIndex))
            const res = await api<TakeAnswer>(`/api/item/upload?${params}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: await chosenFile.arrayBuffer(),
            })
            toast(res.saved ? `Uploaded and saved ${item.title}` : `Uploaded a draft for ${item.title}. Audition it, then save.`, 'ok')
            if (res.draft?.draftId) state.selectedDraftId = res.draft.draftId
            await loadLibrary()
          } catch (err) {
            toast((err as Error).message, 'err')
          } finally {
            setBusy(false)
          }
        },
      }),
    ),
  )
}

function buildUrlImportForm(item: SoundDetail) {
  const editable = canEdit()
  const urlEl = el('input', { type: 'url', inputmode: 'url', placeholder: 'https://example.com/sound.mp3' })
  const opts = importOptions(item)
  return el('div', { class: 'form' },
    well(urlEl, { label: 'Audio link (HTTP or HTTPS)' }),
    opts.node,
    el('div', { class: 'form-actions' },
      el('span', { class: 'quiet' }, state.status?.tools?.ytDlp ? 'Direct audio links and yt-dlp page links.' : 'Direct audio file links (.mp3, .wav, .ogg, .m4a, .flac).'),
      key('Fetch & process', {
        kind: 'main',
        busyOff: editable,
        disabled: !editable || state.busy,
        title: editable ? undefined : lockTipText(),
        onClick: async () => {
          if (!editable) return
          const rawUrl = urlEl.value.trim()
          if (!rawUrl) return toast('Paste an audio URL first', 'err')
          setBusy(true, 'Downloading and processing the link…')
          try {
            const res = await api<TakeAnswer>('/api/item/import-url', json('POST', { id: item.id, url: rawUrl, ...opts.read() }))
            toast(res.saved ? `Imported and saved ${item.title}` : 'Imported a draft from the link. Audition it, then save.', 'ok')
            if (res.draft?.draftId) state.selectedDraftId = res.draft.draftId
            await loadLibrary()
          } catch (err) {
            toast((err as Error).message, 'err')
          } finally {
            setBusy(false)
          }
        },
      }),
    ),
  )
}
const lockTipText = () => 'Owner sign-in required'

// ── Radio stations ──────────────────────────────────────────────────────────

function renderRadioSidebarHead() {
  const editable = canEdit()
  const head = [
    el('div', { class: 'station-head' },
      el('span', { class: 'station-count' }, `FM stations · ${state.stations.length}`),
      key(state.showNewStationForm ? 'Cancel' : 'New station', {
        kind: state.showNewStationForm ? undefined : 'main',
        id: 'btn-new-station',
        disabled: !editable,
        title: editable ? undefined : 'Owner sign-in required to add stations',
        onClick: () => {
          if (!editable) return
          state.showNewStationForm = !state.showNewStationForm
          renderRadioSidebarHead()
        },
      }),
    ),
  ]

  if (editable && state.showNewStationForm) {
    let pickedAccent = ACCENT_SWATCHES[3]
    const nameIn = el('input', { type: 'text', placeholder: 'Mission Lo-Fi' })
    const freqIn = el('input', { type: 'text', inputmode: 'decimal', placeholder: '101.5', value: '101.5' })
    const subIn = el('input', { type: 'text', placeholder: 'Late-night chillhop and vinyl beats' })
    const bpmIn = el('input', { type: 'number', inputmode: 'numeric', min: '40', max: '220', value: '96' })
    const swatches = el('div', { class: 'swatches', role: 'radiogroup', 'aria-label': 'Accent' },
      ...ACCENT_SWATCHES.map((c) => el('button', {
        type: 'button',
        role: 'radio',
        class: 'swatch',
        'aria-checked': String(pickedAccent === c),
        'aria-label': c,
        style: { '--sw': c },
        onClick: (e) => {
          pickedAccent = c
          for (const s of swatches.children) s.setAttribute('aria-checked', String(s === e.currentTarget))
        },
      })),
    )
    head.push(el('div', { class: 'new-station' },
      well(nameIn, { label: 'Station name' }),
      el('div', { class: 'pair' }, well(freqIn, { label: 'FM freq' }), well(bpmIn, { label: 'Default BPM' })),
      well(subIn, { label: 'Subtitle' }),
      el('div', { class: 'ctl' }, el('span', { class: 'ctl-label' }, 'Accent'), swatches),
      key('Create station', {
        kind: 'main',
        onClick: async () => {
          try {
            const res = await api<{ station: Station }>('/api/radio/stations', json('POST', {
              name: nameIn.value,
              freq: freqIn.value,
              subtitle: subIn.value,
              bpm: Number(bpmIn.value) || 110,
              accent: pickedAccent,
            }))
            state.showNewStationForm = false
            state.selectedStationId = res.station.id
            state.selectedId = null
            toast(`Added ${res.station.name} (${res.station.freq} FM)`, 'ok')
            await loadLibrary()
          } catch (err) {
            toast((err as Error).message, 'err')
          }
        },
      }),
    ))
  }
  mount($('#sidebar-head'), ...head)
}

function renderStationList(scrollView: HTMLElement) {
  const list = el('div', { class: 'item-list', role: 'list' })
  for (const st of state.stations) {
    const selected = state.selectedStationId === st.id && !state.selectedId
    const firstTrackUrl = st.tracks.find((t) => t.url)?.url
    const playing = state.isPlaying && firstTrackUrl && state.playingUrl === firstTrackUrl
    const open = () => {
      state.selectedStationId = st.id
      state.selectedId = null
      state.selectedDetail = null
      setMobileView('detail')
      renderListOnly()
      renderRadioDetail()
    }
    list.append(el('div', {
      class: `station-card vx-craft-row${selected ? ' selected' : ''}${playing ? ' playing' : ''}`,
      role: 'listitem',
      'aria-current': selected ? 'true' : undefined,
      style: { '--st-accent': st.accent },
      tabindex: '0',
      dataset: { id: st.id },
      onClick: open,
      onKeydown: rowKeys(() => {
        open()
        focusBackKey()
      }),
    },
      el('span', { class: 'vx-craft-led row-lens', 'aria-hidden': 'true' }),
      el('div', { class: 'row-main' },
        el('div', { class: 'row-title', title: st.name }, middleLabel(st.name, 24)),
        el('div', { class: 'row-id' }, `${st.tracks.length} track${st.tracks.length === 1 ? '' : 's'} · ${fmtSec(st.totalDuration)}`),
      ),
      el('div', { class: 'row-right' },
        el('span', { class: 'freq' }, st.freq),
        el('span', { class: 'tag' }, st.builtin ? 'Built-in' : 'Custom'),
      ),
      el('span', { class: 'row-play-socket' },
        el('button', {
          class: 'row-play',
          type: 'button',
          disabled: !firstTrackUrl,
          'aria-label': firstTrackUrl ? `${playing ? 'Stop' : 'Play'} ${st.name}` : 'No tracks yet',
          onClick: (e) => {
            e.stopPropagation()
            if (firstTrackUrl) playAudioUrl(firstTrackUrl, { key: st.id, label: st.name, sub: `${st.freq} FM`, loop: st.tracks.length === 1 })
          },
        }, playing ? '■' : '▶'),
      ),
    ))
  }
  const prevScroll = scrollView.scrollTop
  scrollView.replaceChildren(list)
  scrollView.scrollTop = prevScroll
}

function renderRadioDetail() {
  const st = state.stations.find((s) => s.id === state.selectedStationId)
  if (!st) return renderDetailEmpty()
  waveformRegistry.clear()
  vuUpdater = null
  const editable = canEdit()

  const nameIn = el('input', { type: 'text', value: st.name })
  const freqIn = el('input', { type: 'text', inputmode: 'decimal', value: st.freq })
  const subIn = el('input', { type: 'text', value: st.subtitle || '' })
  const bpmIn = el('input', { type: 'number', inputmode: 'numeric', min: '40', max: '220', value: String(st.bpm || 110) })
  const accentIn = el('input', { type: 'color', value: st.accent || '#ff4f24', class: 'color-in', 'aria-label': 'Accent colour' })

  const head = el('div', { class: 'inspector-head station-detail-head', style: { '--st-accent': st.accent }, dataset: { stationId: st.id } },
    el('div', { class: 'inspector-title-wrap' },
      key('← Stations', { cls: 'back-key mobile-back', onClick: () => setMobileView('list') }),
      el('div', { class: 'dial-face' },
        el('span', { class: 'dial-freq' }, st.freq, el('small', {}, 'FM')),
        el('div', {},
          el('h2', { class: 'inspector-title' }, st.name),
          el('div', { class: 'inspector-meta' },
            el('span', { class: 'mono' }, st.id),
            el('span', { class: 'tag' }, `${st.tracks.length} track${st.tracks.length === 1 ? '' : 's'}`),
            el('span', { class: 'mono' }, fmtSec(st.totalDuration)),
            st.bpm ? el('span', { class: 'tag' }, `${st.bpm} BPM`) : null,
            st.builtin ? el('span', { class: 'tag' }, 'Built-in') : null,
          ),
          !editable && st.subtitle ? el('p', { class: 'quiet' }, st.subtitle) : null,
        ),
      ),
    ),
    el('div', { class: 'inspector-actions' },
      !st.builtin
        ? key('Delete station', {
            kind: 'danger',
            disabled: !editable,
            title: editable ? undefined : 'Owner sign-in required',
            onClick: async () => {
              if (!editable) return
              if (!confirm(`Delete radio station "${st.name}"?`)) return
              try {
                await api(`/api/radio/stations/${encodeURIComponent(st.id)}?deleteFiles=true`, { method: 'DELETE' })
                toast(`Deleted ${st.name}`, 'ok')
                state.selectedStationId = null
                await loadLibrary({ keepSelection: false })
              } catch (err) {
                toast((err as Error).message, 'err')
              }
            },
          })
        : null,
    ),
  )

  const settings = el('section', { class: 'panel', 'aria-label': 'Station settings' },
    el('h3', { class: 'panel-title' }, 'Station'),
    el('div', { class: 'station-grid' },
      well(nameIn, { label: 'Name' }),
      well(freqIn, { label: 'Frequency (FM)' }),
      well(subIn, { label: 'Subtitle', cls: 'span-2' }),
      well(bpmIn, { label: 'Default BPM' }),
      el('label', { class: 'ctl color-ctl' }, el('span', { class: 'ctl-label' }, 'Accent'), accentIn),
    ),
    el('div', { class: 'form-actions' },
      el('span', { class: 'quiet' }, 'Stations and playlists write to engine/page/sound/ai/manifest.json for the in-car radio.'),
      key('Save station', {
        disabled: !editable,
        title: editable ? undefined : 'Owner sign-in required',
        onClick: async () => {
          if (!editable) return
          try {
            await api(`/api/radio/stations/${encodeURIComponent(st.id)}`, json('PATCH', {
              name: nameIn.value,
              freq: freqIn.value,
              subtitle: subIn.value,
              bpm: Number(bpmIn.value) || 110,
              accent: accentIn.value,
            }))
            toast(`Updated ${nameIn.value}`, 'ok')
            await loadLibrary()
          } catch (err) {
            toast((err as Error).message, 'err')
          }
        },
      }),
    ),
  )

  // The playlist's rows use the page's small keys, so a long playlist adds no GPU canvases.
  const tracks = el('ol', { class: 'track-list' })
  if (!st.tracks.length) {
    tracks.append(el('li', { class: 'list-empty' }, 'No tracks yet. Add music below with AI, a file, a link or the library.'))
  }
  st.tracks.forEach((tr, idx: number) => {
    const playing = state.isPlaying && tr.url && state.playingUrl === tr.url
    const move = async (dir: number) => {
      const ids = st.tracks.map((x) => x.id)
      const target = idx + dir
      if (target < 0 || target >= ids.length) return
      ;[ids[idx], ids[target]] = [ids[target], ids[idx]]
      try {
        await api(`/api/radio/stations/${encodeURIComponent(st.id)}/reorder`, json('PUT', { trackIds: ids }))
        await loadLibrary()
      } catch (err) {
        toast((err as Error).message, 'err')
      }
    }
    tracks.append(el('li', { class: `track-row${playing ? ' playing' : ''}` },
      el('span', { class: 'track-num' }, String(idx + 1).padStart(2, '0')),
      el('span', { class: 'row-play-socket' },
        el('button', {
          class: 'row-play',
          type: 'button',
          disabled: !tr.url,
          'aria-label': `${playing ? 'Stop' : 'Play'} ${tr.title}`,
          onClick: () => tr.url && playAudioUrl(tr.url, { key: tr.itemId, label: tr.title, sub: `${st.name} · ${st.freq} FM`, loop: st.tracks.length === 1 }),
        }, playing ? '■' : '▶'),
      ),
      el('div', { class: 'row-main' },
        el('div', { class: 'row-title-line' },
          tr.drafts?.length ? el('span', { class: 'led led-amber', title: 'Unsaved draft' }) : null,
          el('span', { class: 'row-title' }, tr.title),
          providerTag({ provider: tr.config?.provider, source: tr.source }),
        ),
        el('div', { class: 'row-id' }, `${fmtSec(tr.duration)}${tr.bpm ? ` · ${tr.bpm} BPM` : ''} · ${tr.config?.prompt ? tr.config.prompt.slice(0, 110) : (tr.artist || tr.file || '')}`),
      ),
      el('div', { class: 'track-actions' },
        el('button', { class: 'mini-key', type: 'button', disabled: !editable || idx === 0, title: editable ? undefined : 'Owner sign-in required', 'aria-label': `Move ${tr.title} up`, onClick: () => editable && void move(-1) }, '↑'),
        el('button', { class: 'mini-key', type: 'button', disabled: !editable || idx === st.tracks.length - 1, title: editable ? undefined : 'Owner sign-in required', 'aria-label': `Move ${tr.title} down`, onClick: () => editable && void move(1) }, '↓'),
        el('button', { class: 'mini-key wide', type: 'button', onClick: () => void loadItemDetail(tr.itemId) }, 'Edit'),
        el('button', {
          class: 'mini-key wide danger',
          type: 'button',
          disabled: !editable,
          title: editable ? undefined : 'Owner sign-in required',
          onClick: async () => {
            if (!editable) return
            try {
              await api(`/api/radio/stations/${encodeURIComponent(st.id)}/tracks/${encodeURIComponent(tr.id)}`, { method: 'DELETE' })
              toast(`Removed "${tr.title}" from ${st.name}`, 'ok')
              await loadLibrary()
            } catch (err) {
              toast((err as Error).message, 'err')
            }
          },
        }, 'Remove'),
      ),
    ))
  })

  const pending = st.pendingNewTracks?.length
    ? el('section', { class: 'panel pending', 'aria-label': 'Staged new tracks' },
        el('h3', { class: 'panel-title' }, lampBadge('accent', `Staged new tracks · ${st.pendingNewTracks.length}`)),
        el('ol', { class: 'track-list' },
          ...st.pendingNewTracks.map((d) => el('li', { class: 'track-row' },
            el('span', { class: 'led led-amber' }),
            el('span', { class: 'row-play-socket' },
              el('button', {
                class: 'row-play',
                type: 'button',
                'aria-label': `Play draft ${d.trackTitle || d.trackId}`,
                onClick: () => d.files?.[0] && playAudioUrl(`/staging/${d.files[0]}`, { key: d.draftId, label: `${d.trackTitle || d.trackId} (Draft)`, sub: st.name }),
              }, '▶'),
            ),
            el('div', { class: 'row-main' },
              el('div', { class: 'row-title' }, d.trackTitle || d.trackId),
              el('div', { class: 'row-id' }, `${fmtSec(d.duration)} · ${d.config?.model || d.action}`),
            ),
            el('div', { class: 'track-actions' },
              el('button', { class: 'mini-key wide danger', type: 'button', onClick: () => void runDiscardDraft(d.draftId) }, 'Discard'),
              el('button', { class: 'mini-key wide go', type: 'button', onClick: () => void runSaveDraft(d.draftId) }, 'Add & save'),
            ),
          )),
        ),
      )
    : null

  const playlist = el('section', { class: 'panel', 'aria-label': 'Station playlist' },
    el('div', { class: 'panel-head' },
      el('h3', { class: 'panel-title' }, 'Playlist'),
      el('span', { class: 'quiet' }, st.tracks.length > 1 ? 'Plays in order in the car; Next and Prev skip.' : 'Loops seamlessly in the car.'),
    ),
    el('div', { class: 'tracks-well' }, tracks),
  )

  const addTabs = tabs(`Add music to ${st.name}`, [['generate', 'Generate'], ['upload', 'Upload'], ['url', 'Link'], ['existing', 'Library']], state.radioAddTab, (v) => {
    state.radioAddTab = v
    renderRadioDetail()
  })
  const add = el('section', { class: 'panel workshop', 'aria-label': `Add music to ${st.name}` },
    el('div', { class: 'panel-head' }, el('h3', { class: 'panel-title' }, 'Add a track'), addTabs),
    buildAddRadioTrackForm(st),
  )
  mount($('#detail'), head, settings, pending, playlist, el('div', { class: 'console-seam', role: 'separator' }), add)
}

function buildAddRadioTrackForm(st: Station) {
  const editable = canEdit()
  const lockTip = 'Owner sign-in required'
  const titleIn = el('input', { type: 'text', placeholder: 'Embarcadero Midnight' })
  const artistIn = el('input', { type: 'text', placeholder: 'Optional artist or credit' })
  const bpmIn = el('input', { type: 'number', inputmode: 'numeric', min: '40', max: '220', value: String(st.bpm || 110) })
  const stageOnly = el('input', { type: 'checkbox', checked: false })
  const stageSwitch = switchRow(stageOnly, 'Stage as draft', 'Audition before it joins the playlist')
  const addRequest = async (busyLabel: string, path: string, init: RequestInit, okMsg: string) => {
    if (!editable) return
    setBusy(true, busyLabel)
    try {
      const res = await api<TakeAnswer>(path, init)
      toast(res.saved === false ? `Staged a track draft for ${st.name}` : okMsg, 'ok')
      await loadLibrary()
    } catch (err) {
      toast((err as Error).message, 'err')
    } finally {
      setBusy(false)
    }
  }
  const tracksPath = `/api/radio/stations/${encodeURIComponent(st.id)}/tracks`

  if (state.radioAddTab === 'generate') {
    const promptIn = el('textarea', { rows: 3, placeholder: `Describe a track for ${st.name}: genre, instruments, tempo, mood, vocals or not` })
    const modelIn = el('select', {},
      el('option', { value: 'lyria-3-pro-preview', selected: true }, 'Gemini · Lyria 3 Pro full song ($0.08)'),
      el('option', { value: 'lyria-3-clip-preview' }, 'Gemini · Lyria 3 Clip 30s ($0.04)'),
      el('option', { value: 'fal-ai/elevenlabs/sound-effects/v3' }, 'fal.ai · ElevenLabs Audio v3 ($0.002/s)'),
    )
    const loopIn = el('input', { type: 'checkbox', checked: false })
    return el('div', { class: 'form' },
      el('div', { class: 'station-grid' }, well(titleIn, { label: 'Track title' }), selectKey(modelIn, 'Model'), well(bpmIn, { label: 'BPM' })),
      well(promptIn, { label: 'Music prompt', cls: 'prompt-field' }),
      el('div', { class: 'switches inline' }, switchRow(loopIn, 'Seamless loop crossfade'), stageSwitch),
      el('div', { class: 'form-actions' },
        el('span', { class: 'quiet' }, 'Normalized to −16 LUFS for balanced car radio playback.'),
        key('Generate & add', {
          kind: 'main',
          busyOff: editable,
          disabled: !editable || state.busy,
          title: editable ? undefined : lockTip,
          onClick: () => {
            if (!editable) return
            if (!promptIn.value.trim()) return toast('Enter a music prompt first', 'err')
            void addRequest('Generating a radio track…', tracksPath, json('POST', {
              sourceType: 'generate',
              title: titleIn.value.trim() || `AI Track ${st.tracks.length + 1}`,
              prompt: promptIn.value.trim(),
              model: modelIn.value,
              bpm: Number(bpmIn.value) || st.bpm,
              loop: loopIn.checked,
              save: !stageOnly.checked,
            }), `Generated and added a track to ${st.name}`)
          },
        }),
      ),
    )
  }

  if (state.radioAddTab === 'upload') {
    let file: File | null = null
    return el('div', { class: 'form' },
      dropzone('Drop a song here, or press to browse', 'MP3, WAV, M4A, OGG or FLAC', (f) => {
        file = f
        if (!titleIn.value) titleIn.value = f.name.replace(/\.[^.]+$/, '')
      }),
      el('div', { class: 'station-grid' }, well(titleIn, { label: 'Track title' }), well(artistIn, { label: 'Artist' }), well(bpmIn, { label: 'BPM' })),
      el('div', { class: 'switches inline' }, stageSwitch),
      el('div', { class: 'form-actions' },
        el('span', { class: 'quiet' }, 'Keeps the full song, normalized to −16 LUFS.'),
        key('Upload track', {
          kind: 'main',
          busyOff: editable,
          disabled: !editable || state.busy,
          title: editable ? undefined : lockTip,
          onClick: async () => {
            if (!editable) return
            if (!file) return toast('Pick an audio file first', 'err')
            const params = new URLSearchParams({
              filename: file.name,
              title: titleIn.value.trim() || file.name.replace(/\.[^.]+$/, ''),
              artist: artistIn.value.trim(),
              bpm: bpmIn.value,
              save: String(!stageOnly.checked),
            })
            void addRequest('Uploading the track…', `${tracksPath}?${params}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: await file.arrayBuffer(),
            }, `Added "${titleIn.value || file.name}" to ${st.name}`)
          },
        }),
      ),
    )
  }

  if (state.radioAddTab === 'url') {
    const urlIn = el('input', { type: 'url', inputmode: 'url', placeholder: 'https://example.com/song.mp3' })
    return el('div', { class: 'form' },
      well(urlIn, { label: 'Audio URL' }),
      el('div', { class: 'station-grid' }, well(titleIn, { label: 'Track title' }), well(artistIn, { label: 'Artist' }), well(bpmIn, { label: 'BPM' })),
      el('div', { class: 'switches inline' }, stageSwitch),
      el('div', { class: 'form-actions' },
        el('span', { class: 'quiet' }, 'Fetches the link, normalizes to −16 LUFS and adds it to the station.'),
        key('Import track', {
          kind: 'main',
          busyOff: editable,
          disabled: !editable || state.busy,
          title: editable ? undefined : lockTip,
          onClick: () => {
            if (!editable) return
            if (!urlIn.value.trim()) return toast('Paste an audio URL first', 'err')
            void addRequest('Importing the track from the link…', tracksPath, json('POST', {
              sourceType: 'url',
              url: urlIn.value.trim(),
              title: titleIn.value.trim() || undefined,
              artist: artistIn.value.trim() || undefined,
              bpm: Number(bpmIn.value) || st.bpm,
              save: !stageOnly.checked,
            }), `Imported a track into ${st.name}`)
          },
        }),
      ),
    )
  }

  const candidates = state.items.filter((i) => (i.kind === 'music' || i.kind === 'radio') && i.exists)
  const srcSelect = el('select', {}, ...candidates.map((m) => el('option', { value: m.id }, `${m.kind === 'music' ? '[Place] ' : `[${m.stationName}] `}${m.title} (${fmtSec(m.duration)})`)))
  return el('div', { class: 'form' },
    el('div', { class: 'station-grid' }, selectKey(srcSelect, 'Library track'), well(titleIn, { label: 'Custom title (optional)' })),
    el('div', { class: 'form-actions' },
      el('span', { class: 'quiet' }, 'Copies a library track into this playlist.'),
      key('Add to station', {
        kind: 'main',
        busyOff: editable && candidates.length > 0,
        disabled: !editable || state.busy || !candidates.length,
        title: editable ? undefined : lockTip,
        onClick: () => editable && void addRequest('Adding the track…', tracksPath, json('POST', {
          sourceType: 'existing',
          sourceId: srcSelect.value,
          title: titleIn.value.trim() || undefined,
          save: true,
        }), `Added a track to ${st.name}`),
      }),
    ),
  )
}

// ── Actions ─────────────────────────────────────────────────────────────────

/** Work in flight: action keys go low and the readout says what is happening. Nothing is rebuilt. */
function setBusy(on: boolean, label = '') {
  state.busy = on
  state.busyLabel = label
  for (const b of document.querySelectorAll<HTMLButtonElement>('#detail [data-busy-off]')) {
    if (b.disabled !== on) b.disabled = on
  }
  const saveAll = $('#btn-save-all')
  saveAll.disabled = on || !state.status?.counts.drafts || state.saveAllState !== 'idle'
  updatePlayerBar()
}

function setActionLabel(button: HTMLElement | null, label: string) {
  if (!button) return
  const text = button.querySelector('.vx-craft-legend') || button.querySelector('.vx-label') || button
  if (text.textContent === label) return
  text.textContent = label
}

async function runRegenerate(id: string, opts: Partial<GenerationSettings> & { save?: boolean }) {
  if (state.busy) return
  state.generating = true
  setActionLabel($('#btn-regenerate'), 'Generating…')
  setBusy(true, 'Regenerating…')
  try {
    const res = await api<TakeAnswer>('/api/item/regenerate', json('POST', { id, ...opts }))
    toast(res.saved ? `Regenerated and saved ${id}` : `Generated a draft for ${id}. Audition it, then save.`, 'ok')
    if (res.draft?.draftId) {
      state.selectedDraftId = res.draft.draftId
      state.selectedDraftVarIndex = 0
      if (state.selectedId === id) state.auditionSource = 'draft'
    }
    await loadLibrary()
    const fresh = state.selectedDetail?.drafts?.find((d) => d.draftId === res.draft?.draftId)
    if (fresh?.fileDetails?.[0]) {
      playAudioUrl(fresh.fileDetails[0].url, {
        key: fresh.draftId,
        label: `${state.selectedDetail!.title} (New draft)`, // `fresh` was found in it
        sub: fresh.config?.model || 'regenerated',
        loop: Boolean(fresh.config?.loop),
      })
    }
  } catch (err) {
    toast((err as Error).message, 'err')
  } finally {
    state.generating = false
    setActionLabel($('#btn-regenerate'), 'Regenerate')
    setBusy(false)
  }
}

async function runSaveDraft(draftId: string) {
  if (state.busy) return
  setBusy(true, 'Saving…')
  try {
    const res = await api<{ targetId: string }>(`/api/drafts/${encodeURIComponent(draftId)}/save`, { method: 'POST' })
    toast(`Saved ${res.targetId} to engine/page/sound/ai/`, 'ok')
    await loadLibrary()
  } catch (err) {
    toast((err as Error).message, 'err')
  } finally {
    setBusy(false)
  }
}

async function runDiscardDraft(draftId: string) {
  if (state.busy) return
  setBusy(true, 'Discarding…')
  try {
    await api(`/api/drafts/${encodeURIComponent(draftId)}`, { method: 'DELETE' })
    toast('Discarded the draft')
    await loadLibrary()
  } catch (err) {
    toast((err as Error).message, 'err')
  } finally {
    setBusy(false)
  }
}

// ── Mode keys, drafts, MCP dialog, keyboard and live sync ───────────────────

function switchTab(tab: Kind) {
  if (!tab || tab === state.tab) return
  state.tab = tab
  state.category = 'all'
  state.onlyDrafts = false
  state.search = ''
  state.selectedId = null
  state.selectedDetail = null
  setMobileView('list')
  updateTopBar()
  if (tab === 'radio') {
    if (!state.selectedStationId) state.selectedStationId = state.stations[0]?.id ?? null
    renderSidebar()
    renderRadioDetail()
  } else {
    renderSidebar()
    const first = filteredItems()[0]
    if (first) void loadItemDetail(first.id)
    else renderDetailEmpty()
  }
}

$('.mode-bank').addEventListener('vx-change', (e) => {
  const tabBtns = [...document.querySelectorAll<HTMLElement>('.mode-bank .mode-tab')]
  const tab = tabBtns[(e as TabPicked).detail?.index]?.dataset.tab as Kind | undefined // index.html names the four kinds
  if (tab) switchTab(tab)
})

$('#btn-drafts-pill').addEventListener('click', () => {
  const first = state.drafts[0]
  if (!first) return
  const target = state.items.find((i) => i.id === first.targetId)
  if (!target) return
  if (state.tab !== target.kind) switchTab(target.kind === 'radio' ? 'radio' : target.kind)
  setMobileView('detail')
  void loadItemDetail(target.id, { auditionSource: 'draft' })
})

// "all" stays on a phone too: the button commits the newest draft of every target, not just the open one.
const saveAllIdleText = () => 'Save all'

$('#btn-save-all').addEventListener('click', async () => {
  if (state.busy || state.saveAllState !== 'idle') return
  const button = $('#btn-save-all')
  state.saveAllState = 'saving'
  setActionLabel(button, 'Saving…')
  setBusy(true, 'Saving…')
  try {
    const res = await api<{ savedCount: number }>('/api/drafts/save-all', { method: 'POST' })
    state.saveAllState = 'saved'
    setActionLabel(button, 'Saved')
    setTimeout(() => {
      state.saveAllState = 'idle'
      setActionLabel(button, saveAllIdleText())
      updateTopBar()
    }, 1450)
    toast(`Saved ${res.savedCount} draft(s) to the game audio pack`, 'ok')
    await loadLibrary()
  } catch (err) {
    if (state.saveAllState === 'saving') {
      state.saveAllState = 'idle'
      setActionLabel(button, saveAllIdleText())
    }
    toast((err as Error).message, 'err')
  } finally {
    setBusy(false)
  }
})

$('#btn-auth-login')?.addEventListener('click', () => {
  location.assign(workbenchPath('/auth/login'))
})
$('#btn-auth-logout')?.addEventListener('click', () => {
  location.assign(workbenchPath('/auth/logout'))
})

$('#btn-mcp-info').addEventListener('click', () => {
  const dlg = $('#mcp-dialog')
  const section = (title: string, body: HTMLElement) => el('div', { class: 'mcp-section' }, el('h3', {}, title), body)
  const httpHint = isAccessMode()
    ? `POST ${location.origin}${workbenchPath('/mcp')}\nHeader: Authorization: Bearer <AUDIO_MCP_TOKEN>  (or Cloudflare Access Service Token)`
    : `POST ${location.origin}${workbenchPath('/mcp')}  (MCP 2025-03-26, JSON-RPC 2.0)`
  mount($('#mcp-body'),
    el('p', {}, 'AI agents (Claude Code, Codex, Antigravity, Cursor) can read prompts, regenerate sounds, import files and links, save drafts and run the FM stations through the ', el('code', {}, 'voxelwright-audio'), ' MCP server.'),
    section('Stdio MCP (wired in .mcp.json and .codex/config.toml)', el('pre', { class: 'vx-recess code' }, JSON.stringify({ mcpServers: { 'voxelwright-audio': { command: 'node', args: ['engine/sound/workbench/mcp.mjs'] } } }, null, 2))),
    section('Streamable HTTP endpoint (live-synced with this tab)', el('pre', { class: 'vx-recess code' }, httpHint)),
    section('Tools (17)', el('pre', { class: 'vx-recess code' }, [
      'audio_status, audio_list, audio_get, audio_update_config',
      'audio_regenerate, audio_import_file, audio_import_url',
      'audio_list_drafts, audio_save_draft, audio_discard_draft',
      'audio_radio_list, audio_radio_station_add, audio_radio_station_update',
      'audio_radio_station_delete, audio_radio_track_add',
      'audio_radio_track_remove, audio_radio_track_reorder',
    ].join('\n'))),
  )
  dlg.showModal()
})
// The kit's dialog wires data-vx-close itself (it lowers, then closes); a click on the backdrop closes too.
$('#mcp-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) $('#mcp-close').click() })

const isTypingTarget = (node: Element | null) => Boolean(node?.closest?.('input, textarea, select, [contenteditable="true"]'))
const isControl = (node: Element | null) => Boolean(node?.closest?.('button, [role="tab"], [role="radio"], [role="button"], a[href], dialog'))

document.addEventListener('keydown', (e) => {
  const focus = document.activeElement
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
    if (!canEdit()) return
    const d = state.selectedDetail?.drafts?.find((x) => x.draftId === state.selectedDraftId) || state.selectedDetail?.drafts?.[0]
    if (d) {
      e.preventDefault()
      void runSaveDraft(d.draftId)
    }
    return
  }
  if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(focus) || $('#mcp-dialog').open) return
  if (e.code === 'Space') {
    if (isControl(focus)) return // a focused key presses itself
    e.preventDefault()
    if (state.isPlaying) stopAudio()
    else playSelectedPrimary()
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (state.tab === 'radio' || isControl(focus)) return
    const list = filteredItems()
    if (!list.length) return
    e.preventDefault()
    const fromRow = Boolean(focus?.closest?.('.item-row'))
    const idx = list.findIndex((i) => i.id === state.selectedId)
    const nextIdx = e.key === 'ArrowDown' ? Math.min(list.length - 1, idx + 1) : Math.max(0, idx - 1)
    void loadItemDetail(list[nextIdx].id).then(() => {
      const row = $(`#item-list [data-id="${CSS.escape(list[nextIdx].id)}"]`)
      row?.scrollIntoView({ block: 'nearest' })
      if (fromRow) row?.focus() // the list was redrawn, so focus follows the pick
    })
  } else if (e.key.toLowerCase() === 'r' && canEdit() && state.selectedDetail && !state.busy) {
    e.preventDefault()
    void runRegenerate(state.selectedDetail.id, {})
  }
})

// Live sync: MCP agent actions update this tab at once (owner sessions only).
function connectEvents() {
  if (state.eventsConnected) return
  state.eventsConnected = true
  const es = new EventSource(workbenchPath('/api/events'))
  es.onmessage = (ev) => {
    try {
      const msg: LiveEvent | null = JSON.parse(ev.data) // server.mjs sends nothing else
      if (!msg?.type || msg.type === 'connected') return
      if (msg.type === 'draft-created') toast(`Draft created for ${msg.id}`, 'ok')
      else if (msg.type === 'draft-saved') toast(`Saved ${msg.id} to the game pack`, 'ok')
      else if (msg.type === 'radio-updated') toast(`Radio updated (${msg.action})`, 'ok')
      void loadLibrary()
    } catch {
      // Ignore malformed events.
    }
  }
}

adopt($('#deck'))
adopt($('#cue-aperture'))
adopt($('#transport'))
adopt($('#mcp-dialog'))
void loadLibrary({ keepSelection: false })
