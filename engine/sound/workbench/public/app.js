// Voxelwright Audio Workbench client.
// Talks to `engine/sound/workbench/server.mjs` (REST + SSE) and draws its controls with the
// Voxelmorphism kit, served from the same origin under /kit/.
//
// Kit lifecycle: every drawn part owns a GPU canvas, so the page adopts only fixed regions and the
// detail pane. The library list (up to 101 rows) uses the page's own row styles and is never adopted.
// A region that is rebuilt is released first, then refilled, then adopted again.

import { adopt, defineLook, getStage, release, refresh, SLIM_FINISHES, toast as vxToast } from '/kit/src/index.js'

// Resolve workbench-relative routes from the page, even when this module is bundled in assets/.
const workbenchBase = new URL('.', location.href).pathname.slice(0, -1)
const workbenchPath = (path) => workbenchBase + path

// ── AW-03 pure helpers (unit-tested headlessly in test/audio-workbench.mjs) ──
const AW03_BRAND = Object.freeze({
  title: 'Audio Studio · AW-03',
  vendor: 'VOXELWRIGHT',
  lookPrefix: 'aw03',
})

const VU_FLOOR = -30
const VU_CEIL = 8
const VU_SEGMENTS = 16
const VU_SCALE_TICKS = Object.freeze([8, 0, -8, -20, -30])

const AW03_HEADER_BUDGET = Object.freeze({
  mobileWidth: 390,
  cheekWidth: 8,
  deckHorizontalPadding: 20,
  maxBrandWidth: 196,
  maxStatusWidth: 136,
  minGap: 8,
})

function clamp01(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

function encoderFraction(value, min = 0, max = 100) {
  const lo = Number(min)
  const hi = Number(max)
  const v = Number(value)
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !Number.isFinite(v) || hi <= lo) return 0
  return clamp01((v - lo) / (hi - lo))
}

function encoderLitPips(value, min = 0, max = 100, pipCount = 11) {
  const count = Math.max(1, Math.round(Number(pipCount) || 11))
  return Math.round(encoderFraction(value, min, max) * count)
}

function encoderPipGeometry(pipCount = 11, radius = 21, cx = 24, cy = 24) {
  const count = Math.max(1, Math.round(Number(pipCount) || 11))
  const sweep = Math.PI * 1.5
  const pts = []
  for (let i = 0; i < count; i++) {
    const frac = count === 1 ? 0.5 : i / (count - 1)
    const angleRad = (frac - 0.5) * sweep
    pts.push({
      x: Number((cx + Math.sin(angleRad) * radius).toFixed(2)),
      y: Number((cy - Math.cos(angleRad) * radius).toFixed(2)),
      angleRad,
    })
  }
  return pts
}

function vuLitCount(db, segments = VU_SEGMENTS) {
  const count = Math.max(1, Math.round(Number(segments) || VU_SEGMENTS))
  const n = Number(db)
  if (!Number.isFinite(n) || n <= VU_FLOOR) return 0
  const frac = clamp01((n - VU_FLOOR) / (VU_CEIL - VU_FLOOR))
  return Math.max(0, Math.min(count, Math.round(frac * count)))
}

function vuBandClass(index, segments = VU_SEGMENTS) {
  const count = Math.max(1, Math.round(Number(segments) || VU_SEGMENTS))
  const midpoint = (index + 0.5) / count
  if (midpoint > 0.78) return 'on-high'
  if (midpoint > 0.58) return 'on-mid'
  return 'on-go'
}

function miniWaveBars(id, kind = 'sfx', duration = 1, peaks = null, barCount = 24) {
  const count = Math.max(4, Math.round(Number(barCount) || 24))
  if (Array.isArray(peaks) && peaks.length > 0) {
    const out = []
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
  const out = []
  for (let i = 0; i < count; i++) {
    h = (Math.imul(h ^ (i + 17), 1664525) + 1013904223) >>> 0
    const jitter = ((h >>> 16) & 0xff) / 255
    const t = i / Math.max(1, count - 1)
    let env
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

function checkMobileHeaderBudget(budget = AW03_HEADER_BUDGET) {
  const innerWidth = budget.mobileWidth - 2 * budget.cheekWidth - budget.deckHorizontalPadding
  const used = budget.maxBrandWidth + budget.maxStatusWidth + budget.minGap
  return {
    innerWidth,
    used,
    remaining: innerWidth - used,
    fits: used <= innerWidth,
  }
}
// ── End AW-03 pure helpers ──

const ACCENT_SWATCHES = ['#ff4f24', '#ffae34', '#2dd47a', '#6c7bff', '#34d399', '#f87171', '#c084fc', '#38bdf8']

const MODEL_OPTIONS = [
  { value: 'fal-ai/elevenlabs/sound-effects/v3', label: 'fal.ai · ElevenLabs SFX v3 ($0.002/s)', provider: 'fal' },
  { value: 'lyria-3-clip-preview', label: 'Gemini · Lyria 3 Clip 30s ($0.04)', provider: 'gemini' },
  { value: 'lyria-3-pro-preview', label: 'Gemini · Lyria 3 Pro Song ($0.08)', provider: 'gemini' },
]
const BITRATES = ['64k', '80k', '96k', '112k', '128k', '160k', '192k']
const KEY_HINT = 'Space plays · ↑ ↓ move · R regenerates · ⌘S saves the draft'
const LISTEN_HINT = 'Public listening · Space plays · ↑ ↓ move'
const countFormat = new Intl.NumberFormat('en-US')
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const worstData = new URLSearchParams(location.search).get('data') === 'worst'
const previewNames = {
  'sfx/world_car_thump': 'car_turbo_spool_sf_northbeach_fourth_gear_wet_pavement_v12.wav',
  'sfx/world_body_bump': 'Дощ на лобовому склі — запис з салону, ранковий Сан-Франциско',
  'sfx/world_car_horn': 'Вечірній гудок на набережній Сан-Франциско · close mic alternate take 12',
}
const displayTitle = (item) => (worstData && previewNames[item.id]) || item.title

const state = {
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
  mobileView: 'list', // 'list' | 'detail' on narrow viewports (<= 860px)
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

const $ = (sel, root = document) => root.querySelector(sel)
let uid = 0
const nextId = (p) => `${p}-${++uid}`

const finishKeys = [...document.querySelectorAll('.finish-bank [data-finish]')]
const AW03_MATERIALS = {
  enamel: { day: '#ff4f24', night: '#ff5d34', jitter: 0.005 },
  light: { day: '#ff4f24', night: '#ff6a3d', glow: 0.96 },
  signal: { day: '#ff4f24', night: '#ff6a3d', glow: 1 },
  'light-warm': { day: '#ffaa44', night: '#ffbe66', glow: 0.72 },
  'light-go': { day: '#2dd47a', night: '#3ee88a', glow: 1 },
  'light-stop': { day: '#ff4f24', night: '#ff6138', glow: 1 },
}
const AW03_CHASSIS_OVERRIDES = {
  alloy: {
    chalk: { day: '#26282d', night: '#1f2125', jitter: 0.004 },
    floor: { day: '#101215', night: '#0c0e10', jitter: 0.003 },
    slate: { day: '#1c1e22', night: '#16181c', jitter: 0.004 },
    gasket: { day: '#0e1012', night: '#0a0b0d', jitter: 0.003 },
    steel: { day: '#4b4f56', night: '#3e4248', jitter: 0.006 },
    key: { day: '#282b30', night: '#212328', jitter: 0.005 },
  },
}
// Each native finish keeps its own material table with AW-03 obsidian & Vermilion tokens.
for (const [finish, materials] of Object.entries(SLIM_FINISHES)) {
  defineLook(`${AW03_BRAND.lookPrefix}-${finish}`, {
    from: 'slim',
    materials: { ...materials, ...AW03_CHASSIS_OVERRIDES[finish], ...AW03_MATERIALS },
  })
}
// The slim look inherits the horizontal meter; AW-03 renders its own vertical stereo LED VU.
defineLook(`${AW03_BRAND.lookPrefix}-meter`, { from: 'slim', parts: { meter: undefined } })

function setFinish(finish) {
  const root = document.documentElement
  root.dataset.vxFinish = finish
  root.style.setProperty('--vx-look', `${AW03_BRAND.lookPrefix}-${finish}`)
  $('#app').dataset.vxFinish = finish
  for (const button of finishKeys) button.setAttribute('aria-pressed', String(button.dataset.finish === finish))
  for (const part of getStage()?.lives.values() ?? []) part.retint()
}
setFinish(document.documentElement.dataset.vxFinish)
for (const button of finishKeys) {
  button.addEventListener('click', () => {
    const finish = button.dataset.finish
    setFinish(finish)
    try { localStorage.setItem('voxelwright-audio-finish', finish) } catch {}
    // A deliberate selection takes over from a one-off URL preview.
    const url = new URL(location.href)
    if (url.searchParams.has('finish')) {
      url.searchParams.set('finish', finish)
      history.replaceState(history.state, '', url)
    }
  })
}

function middleParts(text, limit) {
  if (text.length <= limit) return [text, '']
  const chars = Array.from(graphemes.segment(text), ({ segment }) => segment)
  if (chars.length <= limit) return [text, '']
  const tail = Math.ceil((limit - 1) / 3)
  return [chars.slice(0, limit - tail - 1).join('') + '…', chars.slice(-tail).join('')]
}

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = v
    else if (k === 'style' && typeof v === 'object') {
      for (const [sk, sv] of Object.entries(v)) {
        if (sk.startsWith('--')) node.style.setProperty(sk, sv)
        else node.style[sk] = sv
      }
    } else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
    else if (k === 'dataset' && typeof v === 'object') Object.assign(node.dataset, v)
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected' || k === 'value') node[k] = v
    else node.setAttribute(k, v === true ? '' : String(v))
  }
  for (const ch of children.flat(Infinity)) {
    if (ch === undefined || ch === null || ch === false) continue
    node.append(ch instanceof Node ? ch : document.createTextNode(String(ch)))
  }
  return node
}

function middleLabel(text, limit) {
  const [start, end] = middleParts(text, limit)
  if (!end) return text
  return [
    el('span', { class: 'middle-prefix' }, start),
    el('span', { class: 'middle-suffix' }, end),
  ]
}

/** Replace a region's content: give its parts back, fill it, and draw what is new. */
function mount(container, ...nodes) {
  release(container)
  container.replaceChildren(...nodes.flat().filter(Boolean))
  adopt(container)
}

/** Update a tooltip's text without removing any adopted kit canvas child. */
function setTooltipText(el, text) {
  if (!el) return
  const nonCanvas = [...el.childNodes].filter((n) => !(n.nodeType === 1 && n.classList.contains('vx-canvas')))
  if (nonCanvas.length === 1 && nonCanvas[0].nodeType === 3) {
    if (nonCanvas[0].textContent === text) return
    nonCanvas[0].textContent = text
  } else {
    for (const n of nonCanvas) n.remove()
    el.append(document.createTextNode(text))
  }
  refresh(el)
}

// Kit parts, as small builders. Every one is real HTML underneath.
const key = (label, { kind, icon, onClick, disabled, title, id, busyOff, cls, ...rest } = {}) =>
  el('button', {
    class: `vx-button vx-hw-key${cls ? ` ${cls}` : ''}`,
    type: 'button',
    'data-vx-kind': kind,
    disabled,
    title,
    id,
    'data-busy-off': busyOff ? '' : undefined,
    onClick,
    ...rest,
  }, label)

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v))
  }
  for (const ch of children) if (ch) node.append(ch)
  return node
}

function attachEncoderPips(rotaryWrap, input, pipCount = Number(rotaryWrap.dataset.vxPips || 11)) {
  const count = Math.max(1, Math.round(pipCount || 11))
  const pts = encoderPipGeometry(count, 20.5, 24, 24)
  const circles = pts.map(({ x, y }) => svgEl('circle', { class: 'pip', cx: x, cy: y, r: 1.45 }))
  const svg = svgEl('svg', { class: 'encoder-pips', viewBox: '0 0 48 48', 'aria-hidden': 'true' }, ...circles)
  const shell = el('span', { class: 'dial-shell' })
  if (rotaryWrap.parentNode) rotaryWrap.replaceWith(shell)
  shell.append(rotaryWrap, svg)

  const sync = () => {
    const frac = encoderFraction(input.value, input.min, input.max)
    rotaryWrap.style.setProperty('--angle', `${(frac - 0.5) * Math.PI * 1.5}rad`)
    const lit = encoderLitPips(input.value, input.min, input.max, count)
    for (let i = 0; i < circles.length; i++) {
      if (i < lit) circles[i].setAttribute('data-lit', 'true')
      else circles[i].removeAttribute('data-lit')
    }
  }
  input.addEventListener('input', sync)
  input.addEventListener('change', sync)
  sync()
  return shell
}

function well(input, { label, hint, cls } = {}) {
  input.id ||= nextId('f')
  return el('label', { class: `vx-field${cls ? ` ${cls}` : ''}`, for: input.id },
    label ? el('span', { class: 'vx-field-label' }, label, hint ? el('span', { class: 'field-hint' }, hint) : null) : null,
    el('span', { class: 'vx-well' }, input),
  )
}

function selectKey(select, label) {
  select.id ||= nextId('s')
  return el('div', { class: 'ctl' },
    el('label', { class: 'ctl-label', for: select.id }, label),
    el('span', { class: 'vx-select' }, select),
  )
}

function switchRow(input, label, sub) {
  input.setAttribute('role', 'switch')
  return el('label', { class: 'vx-toggle' }, input, el('span', { class: 'vx-switch' }), el('span', { class: 'switch-words' }, label, sub ? el('small', {}, sub) : null))
}

/** A fader on a native range, with its reading beside the label. */
function fader(input, label, fmt = (v) => v) {
  input.id ||= nextId('r')
  const out = el('output', { for: input.id }, fmt(input.value))
  input.addEventListener('input', () => { out.textContent = fmt(input.value) })
  return el('div', { class: 'ctl ctl-fader' },
    el('label', { class: 'ctl-label', for: input.id }, label, out),
    el('span', { class: 'vx-slider' }, input),
  )
}

/** A stopped encoder on a native range: a spun-brass pipped dial for fine adjustments. */
function dial(input, label, fmt = (v) => v) {
  input.id ||= nextId('d')
  const out = el('output', { for: input.id }, fmt(input.value))
  input.addEventListener('input', () => { out.textContent = fmt(input.value) })
  const rotaryWrap = el('span', { class: 'vx-rotary', 'data-vx-pips': '11' }, input)
  const shell = attachEncoderPips(rotaryWrap, input, 11)
  return el('div', { class: 'ctl ctl-dial' },
    shell,
    el('label', { class: 'dial-label', for: input.id }, label, ' ', out),
  )
}

/** A bank of latching keys (one of many), on real radio buttons. */
function latchBank(name, label, options, value) {
  const group = el('div', { class: 'vx-toggle-group', role: 'radiogroup', 'aria-label': label },
    ...options.map((o) => el('label', {}, el('input', { type: 'radio', name, value: o.value, checked: String(o.value) === String(value) }), o.label)),
  )
  group.read = () => group.querySelector('input:checked')?.value ?? ''
  return el('div', { class: 'ctl ctl-bank' }, el('span', { class: 'ctl-label' }, label), group)
}
const bankValue = (wrap) => wrap.querySelector('.vx-toggle-group').read()

/** Tabs on a slate tray; picking one calls back with its value. */
function tabs(label, items, current, onPick) {
  return el('div', { class: 'vx-tabs', role: 'tablist', 'aria-label': label, 'data-vx-size': 'small' },
    ...items.map(([value, text]) => el('button', {
      role: 'tab',
      type: 'button',
      class: 'sub-tab',
      'aria-selected': String(value === current),
      dataset: { value },
      onClick: () => { if (value !== current) onPick(value) },
    }, text)),
  )
}

const lampBadge = (light, text, title) =>
  el('span', { class: 'vx-badge', title }, light ? el('span', { class: 'vx-lamp', 'data-vx-light': light }) : null, text)

function toast(msg, kind = 'info') {
  vxToast(msg, { kind: kind === 'err' ? 'failed' : kind === 'ok' ? 'done' : 'note', duration: kind === 'err' ? 5500 : 3200 })
}

function fmtSec(sec) {
  const s = Number(sec) || 0
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)}s`
  const m = Math.floor(s / 60)
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`
}
/** A transport clock: m:ss, with tenths while the clip is shorter than ten seconds. */
function fmtClock(sec, tenths = false) {
  const t = Math.max(0, Number(sec) || 0)
  const s = Math.floor(t)
  const base = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  return tenths ? `${base}.${Math.floor((t - s) * 10)}` : base
}
function fmtBytes(bytes) {
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function providerOf(item) {
  const src = String(item.source || item.provider || '').toLowerCase()
  if (src.includes('fal') || item.provider === 'fal') return ['fal', 'fal.ai']
  if (src.includes('lyria') || item.provider === 'gemini') return ['gemini', 'Lyria']
  if (src.includes('url') || item.provider === 'url') return ['url', 'Link']
  if (src.includes('upload') || item.provider === 'upload' || src.includes('flow')) return ['upload', 'Upload']
  return ['other', item.provider || 'audio']
}
const providerTag = (item) => {
  const [k, label] = providerOf(item)
  return el('span', { class: `tag tag-${k}` }, label)
}

async function api(path, opts = {}) {
  const res = await fetch(workbenchPath(path), opts)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

// ── Mobile master-detail ───────────────────────────────────────────────────

function setMobileView(view) {
  state.mobileView = view
  $('#workspace').classList.toggle('mobile-detail', view === 'detail')
  if (view === 'detail') {
    $('#detail').scrollTop = 0
    requestAnimationFrame(redrawWaveforms)
  }
}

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
  loop: $('#pb-loop'),
  vol: $('#pb-vol'),
  volOut: $('#pb-vol-out'),
}
const volDialWrap = $('.vol-dial')
if (volDialWrap && pb.vol) attachEncoderPips(volDialWrap, pb.vol, 9)
const loopOn = () => pb.loop.getAttribute('aria-pressed') === 'true'
const setLoop = (on) => { if (loopOn() !== on) pb.loop.setAttribute('aria-pressed', String(on)) }

const monitorSettings = [
  { key: 'gain', label: 'Gain', min: -18, max: 6, value: 0, step: 0.5, format: (v) => `${v} dB` },
  { key: 'pitch', label: 'Pitch', min: -12, max: 12, value: 0, step: 1, format: (v) => `${v} st` },
  { key: 'decay', label: 'Decay', min: 0, max: 2, value: 0, step: 0.05, format: (v) => `${v.toFixed(2)} s` },
  { key: 'lowpass', label: 'Lowpass', min: 200, max: 20000, value: 20000, step: 100, format: (v) => `${(v / 1000).toFixed(1)} kHz` },
]
const monitorValues = Object.fromEntries(monitorSettings.map(({ key, value }) => [key, value]))
let monitor = null
let playRequest = 0
let vuFrame = 0
let lastMeterAt = 0
let vuMeters = []
const miniPeakCache = new Map()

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

function showVu(index, db) {
  const meter = vuMeters[index]
  if (!meter) return
  const level = vuLitCount(db, VU_SEGMENTS)
  if (meter.level === level) return
  meter.level = level
  meter.progress.setAttribute('value', String(level))
  meter.progress.setAttribute('aria-valuetext', level ? `${Math.round(db)} dBFS` : `${VU_FLOOR} dBFS or lower`)
  for (let i = 0; i < meter.cells.length; i++) {
    meter.cells[i].classList.toggle(meter.bands[i], i < level)
  }
}

function updateVu(now) {
  updateClock()
  if (now - lastMeterAt >= 48) {
    lastMeterAt = now
    if (monitorValues.decay > 0) applyMonitorGain()
    monitor?.channels.forEach(({ analyser, samples }, index) => {
      analyser.getFloatTimeDomainData(samples)
      let peak = 0
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample))
      showVu(index, 20 * Math.log10(peak))
    })
  }
  vuFrame = requestAnimationFrame(updateVu)
}

function syncMonitor() {
  if (state.isPlaying) {
    if (!vuFrame) vuFrame = requestAnimationFrame(updateVu)
  } else {
    cancelAnimationFrame(vuFrame)
    vuFrame = 0
    showVu(0, VU_FLOOR)
    showVu(1, VU_FLOOR)
  }
}

function startAudio() {
  const request = ++playRequest
  connectMonitor()
  applyMonitorSettings()
  state.isPlaying = true
  playStateChanged()
  void state.audio.play().catch((err) => {
    if (request !== playRequest) return
    state.isPlaying = false
    playStateChanged()
    toast(`Playback failed: ${err.message}`, 'err')
  })
}

function playAudioUrl(url, { key: k, label, sub = '', loop = false } = {}) {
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
const activeKeyHint = () => (canEdit() ? KEY_HINT : LISTEN_HINT)

function updatePlayerBar() {
  const wantGlyph = state.isPlaying ? '■' : '▶'
  const wantWord = state.isPlaying ? 'Stop' : 'Play'
  const changed = pb.glyph.textContent !== wantGlyph
  pb.glyph.textContent = wantGlyph
  if (pb.word) pb.word.textContent = wantWord
  if (changed) refresh(pb.toggle)
  pb.toggle.classList.toggle('is-playing', state.isPlaying)
  pb.title.textContent = state.playingLabel || 'Ready to audition'
  pb.title.title = pb.title.textContent
  pb.sub.textContent = state.busy ? state.busyLabel : (state.playingSub || activeKeyHint())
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
    if (pb.seek.value !== v) pb.seek.value = v
    pb.seekWrap?.style.setProperty('--vx-fader-fill', frac.toFixed(4))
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
pb.loop.addEventListener('vx-change', () => {
  state.audio.loop = loopOn()
  applyMonitorGain()
})
pb.vol.addEventListener('input', () => {
  const volume = Number(pb.vol.value) / 100
  if (monitor) monitor.output.gain.setTargetAtTime(volume, monitor.context.currentTime, 0.012)
  else state.audio.volume = volume
  pb.volOut.textContent = pb.vol.value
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
  pb.seekWrap?.style.setProperty('--vx-fader-fill', frac.toFixed(4))
  if (dur > 0) state.audio.currentTime = frac * dur
})

// ── Waveforms ───────────────────────────────────────────────────────────────

const waveformRegistry = new Map()
const WAVE = {
  saved: {
    primary: '#ff4f24',
    primaryLit: '#ff7b52',
    primaryGlow: 'rgb(255 79 36 / 0.42)',
    secondary: '#2dd47a',
    secondaryLit: '#54f09d',
    secondaryGlow: 'rgb(45 212 122 / 0.34)',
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

function drawWaveformCanvas(canvas, { peaks = [], url = '', tone = 'saved' }) {
  const dpr = Math.min(3, window.devicePixelRatio || 1)
  const rect = canvas.getBoundingClientRect()
  if (!rect.width) return
  const w = Math.round(rect.width * dpr)
  const h = Math.round((rect.height || 74) * dpr)
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  const ctx = canvas.getContext('2d')
  ctx.clearRect(0, 0, w, h)
  const bars = peaks.length ? peaks : [0.05]
  const progress = state.playingUrl === url && state.audio.duration > 0
    ? clamp01(state.audio.currentTime / state.audio.duration)
    : -1
  const colors = WAVE[tone] || WAVE.saved
  const gap = Math.max(1, Math.round(dpr))
  const midY = Math.round(h / 2)

  // Subtle recessed oscilloscope graticule + Vermilion center zero-axis.
  ctx.fillStyle = 'rgb(255 255 255 / 0.045)'
  for (let i = 1; i < 12; i++) ctx.fillRect(Math.round((w * i) / 12), 0, gap, h)
  for (const y of [0.25, 0.75]) ctx.fillRect(0, Math.floor(h * y), w, gap)
  ctx.fillStyle = 'rgb(255 79 36 / 0.42)'
  ctx.fillRect(0, midY, w, gap)

  // Dual emerald (harmonic envelope) + Vermilion (core transient) oscilloscope traces.
  const samples = Math.max(120, Math.min(320, Math.floor(w / (2 * dpr))))
  const sampleAt = (t) => {
    const pos = t * (bars.length - 1)
    const i0 = Math.floor(pos)
    const i1 = Math.min(bars.length - 1, i0 + 1)
    const frac = pos - i0
    const raw = (Number(bars[i0]) || 0) * (1 - frac) + (Number(bars[i1]) || 0) * frac
    return Math.sqrt(clamp01(raw))
  }

  const drawTrace = (strokeStyle, glow, ampScale, freq, phase, lineW) => {
    ctx.save()
    ctx.lineWidth = lineW * dpr
    ctx.strokeStyle = strokeStyle
    ctx.shadowBlur = 5 * dpr
    ctx.shadowColor = glow
    ctx.beginPath()
    for (let i = 0; i <= samples; i++) {
      const t = i / samples
      const x = t * w
      const env = sampleAt(t)
      const osc = Math.sin(t * Math.PI * freq + phase) * 0.65 + Math.cos(t * Math.PI * (freq * 1.47) + phase * 1.7) * 0.35
      const y = midY + env * ampScale * (h * 0.44) * osc
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
    ctx.restore()
  }

  drawTrace(progress >= 0 ? colors.secondaryLit : colors.secondary, colors.secondaryGlow, 0.96, 46, 0.4, 1.35)
  drawTrace(progress >= 0 ? colors.primaryLit : colors.primary, colors.primaryGlow, 0.74, 34, 1.9, 1.6)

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

function waveScope({ fileDetail, label, sub, tone, loop = false, title, extra = [] }) {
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
  return el('div', { class: `scope scope-${tone}` },
    el('div', { class: 'scope-top' },
      el('span', { class: 'scope-title' }, 'Field scope'),
      el('span', { class: 'scope-file', title: fileDetail.file || title }, middleLabel(fileDetail.file || title, 40)),
    ),
    canvas,
    el('div', { class: 'scope-foot' },
      key(playing ? 'Stop' : 'Play', {
        cls: 'scope-play',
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
  const meters = ['L', 'R'].map((channel) => {
    const progress = el('progress', {
      max: VU_SEGMENTS, value: 0,
      'aria-label': `${channel === 'L' ? 'Left' : 'Right'} channel peak`,
      'aria-valuetext': `${VU_FLOOR} dBFS or lower`,
    })
    const cells = Array.from({ length: VU_SEGMENTS }, () => el('i'))
    const bands = cells.map((_, i) => vuBandClass(i, VU_SEGMENTS))
    return {
      level: 0, progress, cells, bands,
      col: el('div', { class: 'vu-col' },
        el('div', { class: 'vx-meter', 'data-vx-kind': 'segmented', 'data-vx-segments': VU_SEGMENTS, 'data-vx-band': 'vu' },
          progress,
          el('span', { class: 'vu-led-vertical', 'aria-hidden': 'true' }, cells),
        ),
        el('span', { class: 'vu-channel', 'aria-hidden': 'true' }, channel),
      ),
    }
  })
  vuMeters = meters
  return el('section', { class: 'vu-well', 'aria-label': 'Stereo VU meter' },
    el('div', { class: 'vu-heading' }, 'Stereo VU', el('span', {}, 'dBFS')),
    el('div', { class: 'vu-body' },
      ...meters.map(({ col }) => col),
      el('div', { class: 'vu-scale-v', 'aria-hidden': 'true' },
        // Placed by the meter's own linear scale: --at is how far down from the ceiling the tick sits.
        ...VU_SCALE_TICKS.map((db) => el('span', { style: { '--at': ((VU_CEIL - db) / (VU_CEIL - VU_FLOOR)).toFixed(4) } }, db > 0 ? `+${db}` : String(db))),
      ),
    ),
  )
}

function monitorRack() {
  return el('div', { class: 'monitor-rack', role: 'group', 'aria-label': 'Audition settings' },
    el('span', { class: 'monitor-label' }, 'Monitor trim'),
    ...monitorSettings.map(({ key, label, min, max, step, format }) =>
      dial(el('input', {
        type: 'range', min, max, step, value: String(monitorValues[key]),
        onInput: (event) => {
          monitorValues[key] = event.currentTarget.valueAsNumber
          applyMonitorSettings()
        },
      }), label, (v) => format(Number(v))),
    ),
  )
}

/** Keep the detail pane's Play/Stop legends true without rebuilding it. */
function syncDetailPlayKeys() {
  for (const b of document.querySelectorAll('#detail [data-play-url]')) {
    const want = state.isPlaying && state.playingUrl === b.dataset.playUrl ? 'Stop' : 'Play'
    const labelNode = b.querySelector('.vx-label') || b
    if (labelNode.textContent !== want) {
      labelNode.textContent = want
      refresh(b)
    }
  }
}

// ── Data loading ────────────────────────────────────────────────────────────

async function loadLibrary({ keepSelection = true } = {}) {
  const data = await api('/api/library')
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

async function loadItemDetail(id, { auditionSource } = {}) {
  state.selectedId = id
  try {
    const detail = await api(`/api/item?id=${encodeURIComponent(id)}`)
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
    toast(`Failed to load ${id}: ${err.message}`, 'err')
  }
}

function updateTopBar() {
  const c = state.status?.counts
  if (!c) return
  let recount = false
  const setCount = (id, n) => {
    const node = $(id)
    const text = countFormat.format(n)
    if (node.textContent !== text) {
      node.textContent = text
      recount = true
    }
  }
  setCount('#count-sfx', worstData ? 1284 : c.sfx)
  setCount('#count-bed', c.beds)
  setCount('#count-music', c.music)
  setCount('#count-radio', c.radioStations)
  if (recount) refresh($('.mode-bank'))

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
  refresh(pill)
  refresh(saveAll)

  const showProviders = editable
  $('#pill-fal').hidden = !showProviders
  $('#pill-gemini').hidden = !showProviders
  if (mcpBtn.hidden) {
    mcpBtn.hidden = false
    refresh(mcpBtn)
  }
  const showLogin = hosted && !editable
  const showLogout = hosted && editable
  if (loginBtn && loginBtn.hidden !== !showLogin) {
    loginBtn.hidden = !showLogin
    refresh(loginBtn)
  }
  if (logoutBtn) {
    if (state.status?.auth?.email) logoutBtn.title = `Signed in as ${state.status.auth.email} — click to sign out`
    if (logoutBtn.hidden !== !showLogout) {
      logoutBtn.hidden = !showLogout
      refresh(logoutBtn)
    }
  }
  if (editable && !state.eventsConnected) connectEvents()
  updatePlayerBar()

  const falOk = state.status.providers.falKeyPresent
  const gemOk = state.status.providers.geminiKeyPresent
  $('#dot-fal').dataset.vxLight = falOk ? 'go' : 'stop'
  $('#dot-gemini').dataset.vxLight = gemOk ? 'go' : 'stop'
  setTooltipText($('#tip-fal'), falOk ? 'fal.ai ready' : 'fal.ai API key missing')
  setTooltipText($('#tip-gemini'), gemOk ? 'Lyria 3 ready' : 'Gemini API key missing')

  const radio = $(`.mode-bank input[value="${state.tab}"]`)
  if (radio && !radio.checked) radio.checked = true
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
  const draft = state.auditionSource === 'draft' && d?.drafts.find((item) => item.draftId === state.selectedDraftId)
  const draftFile = draft?.fileDetails[state.selectedDraftVarIndex]
  if (draftFile) {
    playAudioUrl(draftFile.url, { key: draft.draftId, label: `${d.title} (Draft)`, sub: d.id, loop: draft.config?.loop ?? d.loop })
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

/** The head (search, filters, the new-station form) is drawn; the body (rows) is plain. */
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
  const unsavedKey = el('button', {
    class: 'vx-toggle-button unsaved-key',
    type: 'button',
    disabled: !editable,
    'aria-pressed': String(editable && state.onlyDrafts),
    title: editable ? 'Show only cues with a staged draft' : 'Owner sign-in required to manage drafts',
  }, `Unsaved ${unsaved}`)
  unsavedKey.addEventListener('vx-change', () => {
    if (!editable) return
    state.onlyDrafts = unsavedKey.getAttribute('aria-pressed') === 'true'
    renderListOnly()
  })

  mount($('#sidebar-head'),
    el('div', { class: 'search-row' }, well(search, { cls: 'search-well' }), unsavedKey),
    el('div', { class: 'filter-row' },
      el('span', { class: 'vx-select' }, cat),
      el('span', { class: 'vx-select' }, prov),
    ),
  )
  cat.setAttribute('aria-label', 'Category')
  prov.setAttribute('aria-label', 'Source')
}

function renderListOnly() {
  const body = $('#sidebar-body')
  if (state.tab === 'radio') return renderStationList(body)
  const items = filteredItems()
  const list = el('div', { class: 'item-list', id: 'item-list', role: 'list' })
  if (!items.length) list.append(el('div', { class: 'list-empty' }, 'No sounds match these filters.'))
  for (const item of items) {
    const title = displayTitle(item)
    const file = item.files[0]
    const firstFile = file ? `/audio/${file}` : null
    const playing = state.isPlaying && (state.playingKey === item.id || (firstFile && state.playingUrl === firstFile))
    const selected = state.selectedId === item.id
    list.append(el('div', {
      class: `item-row${selected ? ' selected' : ''}${playing ? ' playing' : ''}`,
      role: 'listitem',
      dataset: { id: item.id },
      title,
      onClick: () => {
        setMobileView('detail')
        void loadItemDetail(item.id)
      },
    },
      el('span', {
        class: `row-lens${item.draftCount ? ' has-drafts' : ''}`,
        title: item.draftCount ? `${item.draftCount} unsaved draft(s)` : undefined,
      }),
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
      el('div', { class: 'row-main' },
        el('div', { class: 'row-title', title }, middleLabel(title, 24)),
        el('div', { class: 'row-id', title: file ? `${item.id} · ${file}` : item.id }, middleLabel(item.id, 23)),
        el('div', { class: 'row-mini-wave', 'aria-hidden': 'true' },
          ...(miniPeakCache.get(item.id) || miniWaveBars(item.id, item.kind, item.duration, null, 24)).map((h) =>
            el('i', { style: { '--h': `${Math.round(h * 100)}%` } }),
          ),
        ),
      ),
      el('div', { class: 'row-right' },
        el('div', { class: 'row-tags' }, item.files.length > 1 ? el('span', { class: 'tag' }, `${item.files.length}×`) : null, providerTag(item)),
        el('span', { class: 'row-dur' }, item.exists ? fmtSec(item.duration) : 'missing'),
      ),
    ))
  }
  const prevScroll = body.scrollTop
  body.replaceChildren(list)
  body.scrollTop = prevScroll
  syncLibraryFade()
}

function syncLibraryFade() {
  const body = $('#sidebar-body')
  body.classList.toggle('can-scroll-up', body.scrollTop > 1)
  body.classList.toggle('can-scroll-down', body.scrollHeight - body.clientHeight - body.scrollTop > 1)
}
$('#sidebar-body').addEventListener('scroll', syncLibraryFade, { passive: true })
new ResizeObserver(syncLibraryFade).observe($('#sidebar-body'))

// ── Inspector (SFX, beds, place music, one radio track) ─────────────────────

function renderDetailEmpty() {
  waveformRegistry.clear()
  vuMeters = []
  mount($('#detail'), el('div', { class: 'empty-state' },
    el('h2', {}, 'Pick a sound'),
    el('p', {}, 'Choose an effect, bed, place track or station to read its prompt, audition it, regenerate it, upload a file or import a link.'),
  ))
}

function renderItemDetail() {
  const item = state.selectedDetail
  if (!item) return renderDetailEmpty()
  waveformRegistry.clear()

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
        busyOff: editable && Boolean(item.prompt),
        disabled: !editable || state.busy || !item.prompt,
        title: editable ? 'Regenerate now with the same prompt and settings (R)' : 'Owner sign-in required to regenerate',
        onClick: () => editable && void runRegenerate(item.id, {}),
      }),
      el('kbd', { class: 'vx-kbd', 'aria-hidden': 'true' }, 'R'),
    ),
  )

  // The same field scope can show the live clip or a staged take.
  const varBank = item.fileDetails.length > 1
    ? el('div', { class: 'vx-toggle-group var-bank', role: 'radiogroup', 'aria-label': 'Saved variation' },
        ...item.fileDetails.map((_, i) => el('label', {},
          el('input', {
            type: 'radio',
            name: `saved-var-${item.id}`,
            value: String(i),
            checked: state.selectedVarIndex === i,
            onChange: () => { state.selectedVarIndex = i; renderItemDetail() },
          }), `V${i + 1}`)),
      )
    : null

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
    : el('div', { class: 'scope scope-empty' },
        el('span', { class: 'scope-title' }, 'Field scope'),
        el('p', {}, 'No saved MP3 on disk yet. Regenerate, upload or import from a link below.'),
      )

  let draft = null
  if (activeDraft) {
    const draftFile = activeDraft.fileDetails[state.selectedDraftVarIndex] || activeDraft.fileDetails[0]
    const takeBank = item.drafts.length > 1
      ? el('div', { class: 'vx-toggle-group', role: 'radiogroup', 'aria-label': 'Draft take' },
          ...item.drafts.map((d, idx) => el('label', {},
            el('input', {
              type: 'radio',
              name: `take-${item.id}`,
              value: d.draftId,
              checked: d.draftId === activeDraft.draftId,
              onChange: () => { state.selectedDraftId = d.draftId; state.selectedDraftVarIndex = 0; renderItemDetail() },
            }), `T${item.drafts.length - idx}`)),
        )
      : null
    const draftVarBank = activeDraft.fileDetails.length > 1
      ? el('div', { class: 'vx-toggle-group var-bank', role: 'radiogroup', 'aria-label': 'Draft variation' },
          ...activeDraft.fileDetails.map((_, i) => el('label', {},
            el('input', {
              type: 'radio',
              name: `draft-var-${activeDraft.draftId}`,
              value: String(i),
              checked: state.selectedDraftVarIndex === i,
              onChange: () => { state.selectedDraftVarIndex = i; renderItemDetail() },
            }), `V${i + 1}`)),
        )
      : null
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
  const sourceBank = draft && latchBank('audition-source', 'Audition source', [
    { value: 'live', label: 'Live' },
    { value: 'draft', label: 'Draft' },
  ], state.auditionSource)
  const syncSource = () => {
    const draftSelected = state.auditionSource === 'draft'
    saved.hidden = draftSelected
    if (draft) draft.hidden = !draftSelected
    requestAnimationFrame(redrawWaveforms)
  }
  if (sourceBank) {
    sourceBank.classList.add('audition-source')
    sourceBank.addEventListener('change', () => {
      state.auditionSource = bankValue(sourceBank)
      syncSource()
    })
  }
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

function costText(v) {
  if (v.provider === 'fal') {
    const slots = v.variationIndex !== undefined ? 1 : v.variations
    const usd = Math.min(30, Math.max(0.5, v.durationSec)) * slots * 0.002
    return `~$${usd.toFixed(4)} · ${slots} fal call${slots > 1 ? 's' : ''}`
  }
  return `~$${(v.model.includes('pro') ? 0.08 : 0.04).toFixed(2)} · 1 Lyria call`
}

function buildAiRegenForm(item) {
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
  const slotBank = sfx ? latchBank(`slot-${item.id}`, 'Target slot', [{ value: '', label: 'All' }, ...[0, 1, 2, 3].map((i) => ({ value: i, label: `#${i + 1}` }))], '') : null
  const cost = el('output', { class: 'cost', 'aria-live': 'polite' })

  const readValues = () => {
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
        sfx ? varsBank : null,
        sfx ? slotBank : null,
        (item.kind === 'music' || item.kind === 'radio') ? well(bpmEl, { label: 'BPM', cls: 'bpm-field' }) : null,
      ),
      el('div', { class: 'rack-col rack-dials' },
        dial(infEl, 'Influence', (v) => Number(v).toFixed(2)),
        dial(lufsEl, 'LUFS', (v) => v),
      ),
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
              toast(err.message, 'err')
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
function dropzone(heading, hint, onFile) {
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
    class: 'vx-recess dropzone',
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

function importOptions(item) {
  const sfx = item.kind === 'sfx'
  const slot = sfx ? latchBank(`imp-slot-${item.id}`, 'Replace', [{ value: '', label: 'All' }, ...[0, 1, 2, 3].map((i) => ({ value: i, label: `#${i + 1}` }))], '') : null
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

function buildUploadForm(item) {
  let chosenFile = null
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
            const res = await api(`/api/item/upload?${params}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: await chosenFile.arrayBuffer(),
            })
            toast(res.saved ? `Uploaded and saved ${item.title}` : `Uploaded a draft for ${item.title}. Audition it, then save.`, 'ok')
            if (res.draft?.draftId) state.selectedDraftId = res.draft.draftId
            await loadLibrary()
          } catch (err) {
            toast(err.message, 'err')
          } finally {
            setBusy(false)
          }
        },
      }),
    ),
  )
}

function buildUrlImportForm(item) {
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
        title: editable ? undefined : 'Owner sign-in required',
        onClick: async () => {
          if (!editable) return
          const rawUrl = urlEl.value.trim()
          if (!rawUrl) return toast('Paste an audio URL first', 'err')
          setBusy(true, 'Downloading and processing the link…')
          try {
            const res = await api('/api/item/import-url', json('POST', { id: item.id, url: rawUrl, ...opts.read() }))
            toast(res.saved ? `Imported and saved ${item.title}` : 'Imported a draft from the link. Audition it, then save.', 'ok')
            if (res.draft?.draftId) state.selectedDraftId = res.draft.draftId
            await loadLibrary()
          } catch (err) {
            toast(err.message, 'err')
          } finally {
            setBusy(false)
          }
        },
      }),
    ),
  )
}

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
            const res = await api('/api/radio/stations', json('POST', {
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
            toast(err.message, 'err')
          }
        },
      }),
    ))
  }
  mount($('#sidebar-head'), ...head)
}

function renderStationList(body) {
  const list = el('div', { class: 'item-list', role: 'list' })
  for (const st of state.stations) {
    const selected = state.selectedStationId === st.id && !state.selectedId
    const firstTrackUrl = st.tracks.find((t) => t.url)?.url
    const playing = state.isPlaying && firstTrackUrl && state.playingUrl === firstTrackUrl
    list.append(el('div', {
      class: `station-card${selected ? ' selected' : ''}${playing ? ' playing' : ''}`,
      role: 'listitem',
      style: { '--st-accent': st.accent },
      dataset: { id: st.id },
      onClick: () => {
        state.selectedStationId = st.id
        state.selectedId = null
        state.selectedDetail = null
        setMobileView('detail')
        renderListOnly()
        renderRadioDetail()
      },
    },
      el('span', { class: 'station-stripe row-lens', 'aria-hidden': 'true' }),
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
      el('div', { class: 'row-main' },
        el('div', { class: 'row-title', title: st.name }, middleLabel(st.name, 24)),
        el('div', { class: 'row-id' }, `${st.tracks.length} track${st.tracks.length === 1 ? '' : 's'} · ${fmtSec(st.totalDuration)}`),
      ),
      el('div', { class: 'row-right' },
        el('span', { class: 'freq' }, st.freq),
        el('span', { class: 'tag' }, st.builtin ? 'Built-in' : 'Custom'),
      ),
    ))
  }
  const prevScroll = body.scrollTop
  body.replaceChildren(list)
  body.scrollTop = prevScroll
  syncLibraryFade()
}

function renderRadioDetail() {
  const st = state.stations.find((s) => s.id === state.selectedStationId)
  if (!st) return renderDetailEmpty()
  waveformRegistry.clear()
  vuMeters = []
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
                toast(err.message, 'err')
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
            toast(err.message, 'err')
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
  st.tracks.forEach((tr, idx) => {
    const playing = state.isPlaying && tr.url && state.playingUrl === tr.url
    const move = async (dir) => {
      const ids = st.tracks.map((x) => x.id)
      const target = idx + dir
      if (target < 0 || target >= ids.length) return
      ;[ids[idx], ids[target]] = [ids[target], ids[idx]]
      try {
        await api(`/api/radio/stations/${encodeURIComponent(st.id)}/reorder`, json('PUT', { trackIds: ids }))
        await loadLibrary()
      } catch (err) {
        toast(err.message, 'err')
      }
    }
    tracks.append(el('li', { class: `track-row${playing ? ' playing' : ''}` },
      el('span', { class: 'track-num' }, String(idx + 1).padStart(2, '0')),
      el('button', {
        class: 'row-play',
        type: 'button',
        disabled: !tr.url,
        'aria-label': `${playing ? 'Stop' : 'Play'} ${tr.title}`,
        onClick: () => tr.url && playAudioUrl(tr.url, { key: tr.itemId, label: tr.title, sub: `${st.name} · ${st.freq} FM`, loop: st.tracks.length === 1 }),
      }, playing ? '■' : '▶'),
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
              toast(err.message, 'err')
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
            el('button', {
              class: 'row-play',
              type: 'button',
              'aria-label': `Play draft ${d.trackTitle || d.trackId}`,
              onClick: () => d.files?.[0] && playAudioUrl(`/staging/${d.files[0]}`, { key: d.draftId, label: `${d.trackTitle || d.trackId} (Draft)`, sub: st.name }),
            }, '▶'),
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
    el('div', { class: 'vx-recess tracks-well' }, tracks),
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

function buildAddRadioTrackForm(st) {
  const editable = canEdit()
  const lockTip = 'Owner sign-in required'
  const titleIn = el('input', { type: 'text', placeholder: 'Embarcadero Midnight' })
  const artistIn = el('input', { type: 'text', placeholder: 'Optional artist or credit' })
  const bpmIn = el('input', { type: 'number', inputmode: 'numeric', min: '40', max: '220', value: String(st.bpm || 110) })
  const stageOnly = el('input', { type: 'checkbox', checked: false })
  const stageSwitch = switchRow(stageOnly, 'Stage as draft', 'Audition before it joins the playlist')
  const addRequest = async (busyLabel, path, init, okMsg) => {
    if (!editable) return
    setBusy(true, busyLabel)
    try {
      const res = await api(path, init)
      toast(res.saved === false ? `Staged a track draft for ${st.name}` : okMsg, 'ok')
      await loadLibrary()
    } catch (err) {
      toast(err.message, 'err')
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
    let file = null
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
function setBusy(on, label = '') {
  state.busy = on
  state.busyLabel = label
  for (const b of document.querySelectorAll('#detail [data-busy-off]')) {
    if (b.disabled !== on) {
      b.disabled = on
      refresh(b)
    }
  }
  const saveAll = $('#btn-save-all')
  saveAll.disabled = on || !state.status?.counts.drafts || state.saveAllState !== 'idle'
  refresh(saveAll)
  updatePlayerBar()
}

function setActionLabel(button, label) {
  if (!button) return
  const text = button.querySelector('.vx-label') || button
  if (text.textContent === label) return
  text.textContent = label
  refresh(button)
}

async function runRegenerate(id, opts) {
  if (state.busy) return
  state.generating = true
  setActionLabel($('#btn-regenerate'), 'Generating…')
  setBusy(true, 'Regenerating…')
  try {
    const res = await api('/api/item/regenerate', json('POST', { id, ...opts }))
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
        label: `${state.selectedDetail.title} (New draft)`,
        sub: fresh.config?.model || 'regenerated',
        loop: Boolean(fresh.config?.loop),
      })
    }
  } catch (err) {
    toast(err.message, 'err')
  } finally {
    state.generating = false
    setActionLabel($('#btn-regenerate'), 'Regenerate')
    setBusy(false)
  }
}

async function runSaveDraft(draftId) {
  if (state.busy) return
  setBusy(true, 'Saving…')
  try {
    const res = await api(`/api/drafts/${encodeURIComponent(draftId)}/save`, { method: 'POST' })
    toast(`Saved ${res.targetId} to engine/page/sound/ai/`, 'ok')
    await loadLibrary()
  } catch (err) {
    toast(err.message, 'err')
  } finally {
    setBusy(false)
  }
}

async function runDiscardDraft(draftId) {
  if (state.busy) return
  setBusy(true, 'Discarding…')
  try {
    await api(`/api/drafts/${encodeURIComponent(draftId)}`, { method: 'DELETE' })
    toast('Discarded the draft')
    await loadLibrary()
  } catch (err) {
    toast(err.message, 'err')
  } finally {
    setBusy(false)
  }
}

// ── Mode keys, drafts, MCP dialog, keyboard and live sync ───────────────────

function switchTab(tab) {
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

$('.mode-bank').addEventListener('change', (e) => {
  if (e.target.name === 'mode' && e.target.value !== state.tab) switchTab(e.target.value)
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
    const res = await api('/api/drafts/save-all', { method: 'POST' })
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
    toast(err.message, 'err')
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
  const section = (title, body) => el('div', { class: 'mcp-section' }, el('h3', {}, title), body)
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

const isTypingTarget = (node) => Boolean(node?.closest?.('input, textarea, select, [contenteditable="true"]'))
const isControl = (node) => Boolean(node?.closest?.('button, [role="tab"], [role="radio"], [role="button"], a[href], dialog'))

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
    const idx = list.findIndex((i) => i.id === state.selectedId)
    const nextIdx = e.key === 'ArrowDown' ? Math.min(list.length - 1, idx + 1) : Math.max(0, idx - 1)
    void loadItemDetail(list[nextIdx].id).then(() => {
      $(`#item-list [data-id="${CSS.escape(list[nextIdx].id)}"]`)?.scrollIntoView({ block: 'nearest' })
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
      const msg = JSON.parse(ev.data)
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
adopt($('#transport'))
adopt($('#mcp-dialog'))
void loadLibrary({ keepSelection: false })
