// Voxelwright Audio Workbench Client App.
// Zero-dependency ESM UI communicating with `engine/sound/workbench/server.mjs` REST + SSE API.

const ACCENT_SWATCHES = ['#ff4fa0', '#ffae34', '#35d0ba', '#6c7bff', '#34d399', '#f87171', '#c084fc', '#38bdf8']

const MODEL_OPTIONS = [
  { value: 'fal-ai/elevenlabs/sound-effects/v3', label: 'fal.ai · ElevenLabs SFX v3 ($0.002/s)', provider: 'fal' },
  { value: 'lyria-3-clip-preview', label: 'Gemini · Lyria 3 Clip 30s ($0.04)', provider: 'gemini' },
  { value: 'lyria-3-pro-preview', label: 'Gemini · Lyria 3 Pro Song ($0.08)', provider: 'gemini' },
]

const state = {
  tab: 'sfx', // 'sfx' | 'bed' | 'music' | 'radio'
  status: null,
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
  radioAddTab: 'generate', // 'generate' | 'upload' | 'url' | 'existing'
  showNewStationForm: false,
  mobileView: 'list', // 'list' | 'detail' (used on narrow phone viewports <= 860px)
  busy: false,
  busyLabel: '',
  cacheBust: Date.now(),
  // Audio player state
  audio: new Audio(),
  playingUrl: null,
  playingKey: null, // itemId or draftId
  playingLabel: '',
  playingSub: '',
  isPlaying: false,
}

state.audio.preload = 'auto'
state.audio.volume = 0.85

// ── DOM Helpers ─────────────────────────────────────────────────────────────

const $ = (sel, root = document) => root.querySelector(sel)
function setMobileView(view) {
  state.mobileView = view
  $('#workspace')?.classList.toggle('mobile-detail', view === 'detail')
  if (view === 'detail') requestAnimationFrame(redrawWaveforms)
}
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = v
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v)
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
    else if (k === 'dataset' && typeof v === 'object') Object.assign(node.dataset, v)
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected' || k === 'value') node[k] = v
    else node.setAttribute(k, String(v))
  }
  for (const ch of children.flat()) {
    if (ch === undefined || ch === null || ch === false) continue
    node.append(ch instanceof Node ? ch : document.createTextNode(String(ch)))
  }
  return node
}

function toast(msg, kind = 'info') {
  const box = $('#toasts')
  const t = el('div', { class: `toast ${kind}` }, msg)
  box.append(t)
  setTimeout(() => t.remove(), kind === 'err' ? 5500 : 3200)
}

function fmtSec(sec) {
  const s = Number(sec) || 0
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)}s`
  const m = Math.floor(s / 60)
  const rem = Math.floor(s % 60)
  return `${m}:${String(rem).padStart(2, '0')}`
}

function fmtClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

function fmtBytes(bytes) {
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function providerBadge(item) {
  const src = String(item.source || item.provider || '').toLowerCase()
  if (src.includes('fal') || item.provider === 'fal') return el('span', { class: 'badge badge-fal' }, 'fal.ai')
  if (src.includes('lyria') || item.provider === 'gemini') return el('span', { class: 'badge badge-gemini' }, 'Lyria')
  if (src.includes('url') || item.provider === 'url') return el('span', { class: 'badge badge-url' }, 'Link')
  if (src.includes('upload') || item.provider === 'upload' || src.includes('flow')) return el('span', { class: 'badge badge-upload' }, 'Upload')
  return el('span', { class: 'badge' }, item.provider || 'audio')
}

async function api(path, opts = {}) {
  const res = await fetch(path, opts)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

// ── Audio Player ────────────────────────────────────────────────────────────

function playAudioUrl(url, { key, label, sub = '', loop = false } = {}) {
  const bustUrl = `${url}${url.includes('?') ? '&' : '?'}v=${state.cacheBust}`
  if (state.playingUrl === url && state.isPlaying) {
    stopAudio()
    return
  }
  state.audio.pause()
  state.audio.src = bustUrl
  state.audio.loop = loop || $('#pb-loop').checked
  state.playingUrl = url
  state.playingKey = key || url
  state.playingLabel = label || url
  state.playingSub = sub
  state.isPlaying = true
  $('#pb-loop').checked = state.audio.loop
  updatePlayerBar()
  renderSidebar()
  void state.audio.play().catch((err) => {
    state.isPlaying = false
    updatePlayerBar()
    toast(`Playback failed: ${err.message}`, 'err')
  })
}

function stopAudio() {
  state.audio.pause()
  state.audio.currentTime = 0
  state.isPlaying = false
  updatePlayerBar()
  renderSidebar()
  redrawWaveforms()
}

function updatePlayerBar() {
  $('#pb-toggle').textContent = state.isPlaying ? '■' : '▶'
  $('#pb-title').textContent = state.playingLabel || 'Ready to audition'
  $('#pb-sub').textContent = state.playingSub || 'Click any sound or press Space · ↑/↓ navigate · R quick regenerate · ⌘S save draft'
  const dur = Number.isFinite(state.audio.duration) ? state.audio.duration : 0
  const cur = Number.isFinite(state.audio.currentTime) ? state.audio.currentTime : 0
  $('#pb-time').textContent = fmtClock(cur)
  $('#pb-dur').textContent = fmtClock(dur)
  $('#pb-seek').value = dur > 0 ? String(Math.round((cur / dur) * 1000)) : '0'
}

state.audio.addEventListener('timeupdate', () => {
  updatePlayerBar()
  redrawWaveforms()
})
state.audio.addEventListener('loadedmetadata', updatePlayerBar)
state.audio.addEventListener('ended', () => {
  if (!state.audio.loop) {
    state.isPlaying = false
    updatePlayerBar()
    renderSidebar()
    redrawWaveforms()
  }
})

$('#pb-toggle').addEventListener('click', () => {
  if (state.isPlaying) {
    stopAudio()
  } else if (state.playingUrl) {
    state.isPlaying = true
    void state.audio.play()
    updatePlayerBar()
  } else {
    playSelectedPrimary()
  }
})
$('#pb-loop').addEventListener('change', (e) => {
  state.audio.loop = e.target.checked
})
$('#pb-vol').addEventListener('input', (e) => {
  state.audio.volume = Number(e.target.value) / 100
})
$('#pb-seek').addEventListener('input', (e) => {
  const dur = Number.isFinite(state.audio.duration) ? state.audio.duration : 0
  if (dur > 0) state.audio.currentTime = (Number(e.target.value) / 1000) * dur
})

// ── Waveform Rendering ──────────────────────────────────────────────────────

const waveformRegistry = new Map()

function drawWaveformCanvas(canvas, peaks = [], url = '', accent = '#60a5fa') {
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const rect = canvas.getBoundingClientRect()
  const w = Math.max(200, Math.round((rect.width || 360) * dpr))
  const h = Math.max(48, Math.round((rect.height || 58) * dpr))
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  const ctx = canvas.getContext('2d')
  ctx.clearRect(0, 0, w, h)

  const bars = peaks.length ? peaks : Array.from({ length: 64 }, () => 0.08)
  const progress = state.playingUrl === url && state.audio.duration > 0
    ? Math.min(1, Math.max(0, state.audio.currentTime / state.audio.duration))
    : -1

  const mid = h / 2
  const step = w / bars.length
  const barW = Math.max(1.5 * dpr, step * 0.64)

  // Centerline
  ctx.fillStyle = 'rgba(255,255,255,0.06)'
  ctx.fillRect(0, mid - 0.5, w, 1)

  for (let i = 0; i < bars.length; i++) {
    const frac = i / bars.length
    const amp = Math.max(0.05, Math.min(1, bars[i]))
    const bh = amp * (h * 0.84)
    const x = i * step + (step - barW) * 0.5
    ctx.fillStyle = progress >= 0 && frac <= progress ? accent : 'rgba(205, 218, 240, 0.34)'
    ctx.fillRect(x, mid - bh / 2, barW, bh)
  }

  if (progress >= 0) {
    const px = progress * w
    ctx.fillStyle = '#fff'
    ctx.fillRect(px - dpr, 0, dpr * 2, h)
  }
}

function redrawWaveforms() {
  for (const [canvas, info] of waveformRegistry) {
    if (!canvas.isConnected) {
      waveformRegistry.delete(canvas)
      continue
    }
    drawWaveformCanvas(canvas, info.peaks, info.url, info.accent)
  }
}

function makeWaveformBox({ fileDetail, label, sub, accent, loop = false }) {
  const canvas = el('canvas', { class: 'wave-canvas', title: 'Click to play or scrub' })
  const url = fileDetail.url
  const peaks = fileDetail.peaks || []
  waveformRegistry.set(canvas, { peaks, url, accent })

  canvas.addEventListener('click', (e) => {
    const rect = canvas.getBoundingClientRect()
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)))
    if (state.playingUrl !== url) {
      playAudioUrl(url, { key: url, label, sub, loop })
      const seekOnce = () => {
        if (state.audio.duration > 0) state.audio.currentTime = frac * state.audio.duration
        state.audio.removeEventListener('loadedmetadata', seekOnce)
      }
      state.audio.addEventListener('loadedmetadata', seekOnce)
    } else if (state.audio.duration > 0) {
      state.audio.currentTime = frac * state.audio.duration
      if (!state.isPlaying) {
        state.isPlaying = true
        void state.audio.play()
        updatePlayerBar()
      }
    }
    redrawWaveforms()
  })

  requestAnimationFrame(() => drawWaveformCanvas(canvas, peaks, url, accent))

  const isThisPlaying = state.isPlaying && state.playingUrl === url
  return el('div', { class: 'wave-box' },
    canvas,
    el('div', { class: 'wave-controls' },
      el('button', {
        class: `btn btn-sm ${isThisPlaying ? 'btn-ok' : ''}`,
        onClick: () => playAudioUrl(url, { key: url, label, sub, loop }),
      }, isThisPlaying ? '■ Stop' : '▶ Play'),
      el('div', { class: 'wave-metrics' },
        fileDetail.duration ? el('span', {}, fmtSec(fileDetail.duration)) : null,
        fileDetail.peakDb !== undefined ? el('span', {}, `Peak ${fileDetail.peakDb} dB`) : null,
        fileDetail.rmsDb !== undefined ? el('span', {}, `RMS ${fileDetail.rmsDb} dB`) : null,
        fileDetail.sizeBytes ? el('span', {}, fmtBytes(fileDetail.sizeBytes)) : null,
      ),
    ),
  )
}

// ── Data Loading ────────────────────────────────────────────────────────────

async function loadLibrary({ keepSelection = true } = {}) {
  const data = await api('/api/library')
  state.status = data.status
  state.items = data.items
  state.stations = data.stations
  state.drafts = data.drafts
  state.cacheBust = Date.now()
  updateTopBar()

  if (state.tab === 'radio') {
    if (!keepSelection || !state.stations.some((s) => s.id === state.selectedStationId)) {
      state.selectedStationId = state.stations[0]?.id ?? null
    }
    if (state.selectedId && !state.items.some((i) => i.id === state.selectedId)) {
      state.selectedId = null
      state.selectedDetail = null
    }
  } else {
    const visible = filteredItems()
    if (!keepSelection || !state.items.some((i) => i.id === state.selectedId)) {
      state.selectedId = visible[0]?.id ?? null
    }
  }

  renderSidebar()
  if (state.tab === 'radio' && !state.selectedId) {
    renderRadioDetail()
  } else if (state.selectedId) {
    await loadItemDetail(state.selectedId)
  } else {
    renderDetailEmpty()
  }
}

async function loadItemDetail(id) {
  state.selectedId = id
  try {
    const detail = await api(`/api/item?id=${encodeURIComponent(id)}`)
    state.selectedDetail = detail
    state.selectedVarIndex = Math.min(state.selectedVarIndex, Math.max(0, detail.fileDetails.length - 1))
    if (!detail.drafts.some((d) => d.draftId === state.selectedDraftId)) {
      state.selectedDraftId = detail.drafts[0]?.draftId ?? null
      state.selectedDraftVarIndex = 0
    }
    renderSidebar()
    renderItemDetail()
  } catch (err) {
    toast(`Failed to load ${id}: ${err.message}`, 'err')
  }
}

function updateTopBar() {
  const c = state.status?.counts
  if (!c) return
  $('#count-sfx').textContent = c.sfx
  $('#count-bed').textContent = c.beds
  $('#count-music').textContent = c.music
  $('#count-radio').textContent = c.radioStations

  const hasDrafts = c.drafts > 0
  $('#btn-drafts-pill').hidden = !hasDrafts
  $('#btn-save-all').hidden = !hasDrafts
  $('#drafts-count-label').textContent = `${c.drafts} unsaved`

  const falOk = state.status.providers.falKeyPresent
  const gemOk = state.status.providers.geminiKeyPresent
  $('#dot-fal').className = `dot ${falOk ? 'dot-ok' : 'dot-warn'}`
  $('#dot-gemini').className = `dot ${gemOk ? 'dot-ok' : 'dot-warn'}`
  $('#pill-fal').title = falOk ? 'fal.ai API key detected (ready)' : 'Missing FAL_KEY or Keychain item village-fal'
  $('#pill-gemini').title = gemOk ? 'Gemini API key detected (ready)' : 'Missing GEMINI_API_KEY or Keychain item village-gemini'

  for (const btn of document.querySelectorAll('.mode-tab')) {
    const active = btn.dataset.tab === state.tab
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  }
}

function filteredItems() {
  const kind = state.tab
  const q = state.search.trim().toLowerCase()
  return state.items.filter((i) => {
    if (i.kind !== kind) return false
    if (state.onlyDrafts && i.draftCount === 0) return false
    if (state.category !== 'all' && i.category !== state.category) return false
    if (state.providerFilter !== 'all') {
      const p = state.providerFilter
      if (p === 'custom') {
        if (!['upload', 'url'].includes(i.provider)) return false
      } else if (i.provider !== p) {
        return false
      }
    }
    if (q) {
      const hay = `${i.id} ${i.cue} ${i.title} ${i.category} ${i.prompt} ${i.source}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

function playSelectedPrimary() {
  const d = state.selectedDetail
  if (d?.fileDetails?.length) {
    const fd = d.fileDetails[state.selectedVarIndex] || d.fileDetails[0]
    playAudioUrl(fd.url, { key: d.id, label: `${d.title} (Saved)`, sub: d.id, loop: d.loop })
    return
  }
  const first = filteredItems()[0]
  if (first?.files?.[0]) {
    playAudioUrl(`/audio/${first.files[0]}`, { key: first.id, label: first.title, sub: first.id, loop: first.loop })
  }
}

// ── Sidebar Rendering ───────────────────────────────────────────────────────

function renderSidebar() {
  const sb = $('#sidebar')
  sb.replaceChildren()

  if (state.tab === 'radio') {
    renderRadioSidebar(sb)
    return
  }

  const allOfKind = state.items.filter((i) => i.kind === state.tab)
  const categories = ['all', ...new Set(allOfKind.map((i) => i.category))]
  if (!categories.includes(state.category)) state.category = 'all'

  const searchInput = el('input', {
    class: 'search-input',
    type: 'text',
    placeholder: `Search ${allOfKind.length} items, cues, or prompts…`,
    value: state.search,
    onInput: (e) => {
      state.search = e.target.value
      renderItemListOnly()
    },
  })

  const provSelect = el('select', {
    class: 'search-input',
    style: { flex: '0 0 96px', padding: '6px 8px' },
    onChange: (e) => {
      state.providerFilter = e.target.value
      renderItemListOnly()
    },
  },
    el('option', { value: 'all', selected: state.providerFilter === 'all' }, 'All'),
    el('option', { value: 'fal', selected: state.providerFilter === 'fal' }, 'fal.ai'),
    el('option', { value: 'gemini', selected: state.providerFilter === 'gemini' }, 'Lyria 3'),
    el('option', { value: 'custom', selected: state.providerFilter === 'custom' }, 'Uploaded'),
  )

  const filterRow = el('div', { class: 'filter-row' },
    el('button', {
      class: `chip draft-chip ${state.onlyDrafts ? 'active' : ''}`,
      onClick: () => { state.onlyDrafts = !state.onlyDrafts; renderSidebar() },
    }, `Unsaved (${allOfKind.filter((i) => i.draftCount > 0).length})`),
    ...categories.map((cat) =>
      el('button', {
        class: `chip ${state.category === cat ? 'active' : ''}`,
        onClick: () => { state.category = cat; renderSidebar() },
      }, cat === 'all' ? 'All' : cat),
    ),
  )

  sb.append(
    el('div', { class: 'sidebar-head' },
      el('div', { class: 'search-row' }, searchInput, provSelect),
      filterRow,
    ),
    el('div', { class: 'item-list', id: 'item-list' }),
  )
  renderItemListOnly()
}

function renderItemListOnly() {
  const list = $('#item-list')
  if (!list) return
  list.replaceChildren()
  const items = filteredItems()
  if (!items.length) {
    list.append(el('div', { class: 'empty-state', style: { padding: '28px 12px' } }, 'No sounds match your filter.'))
    return
  }
  for (const item of items) {
    const firstFile = item.files?.[0] ? `/audio/${item.files[0]}` : null
    const isPlayingRow = state.isPlaying && (state.playingKey === item.id || (firstFile && state.playingUrl === firstFile))
    const isSelected = state.selectedId === item.id

    const playBtn = el('button', {
      class: 'row-play',
      title: firstFile ? `Play ${item.title}` : 'No audio file yet',
      disabled: !firstFile,
      onClick: (e) => {
        e.stopPropagation()
        if (!firstFile) return
        playAudioUrl(firstFile, { key: item.id, label: item.title, sub: item.id, loop: item.loop })
      },
    }, isPlayingRow ? '■' : '▶')

    const row = el('div', {
      class: `item-row ${isSelected ? 'selected' : ''} ${isPlayingRow ? 'playing' : ''}`,
      onClick: () => {
        setMobileView('detail')
        void loadItemDetail(item.id)
      },
    },
      playBtn,
      el('div', { class: 'row-main' },
        el('div', { class: 'row-title-line' },
          item.draftCount > 0 ? el('span', { class: 'dot dot-amber', title: `${item.draftCount} unsaved draft(s)` }) : null,
          el('span', { class: 'row-title' }, item.title),
        ),
        el('div', { class: 'row-id' }, item.id),
      ),
      el('div', { class: 'row-right' },
        el('div', { style: { display: 'flex', gap: '4px', alignItems: 'center' } },
          item.files.length > 1 ? el('span', { class: 'badge' }, `${item.files.length}×`) : null,
          providerBadge(item),
        ),
        el('span', { class: 'row-dur' }, item.exists ? fmtSec(item.duration) : 'missing'),
      ),
    )
    list.append(row)
  }
}

// ── Inspector Detail View (SFX / Bed / Place Music / Individual Radio Track) ─

function renderDetailEmpty() {
  const d = $('#detail')
  d.replaceChildren(el('div', { class: 'empty-state' },
    el('h2', {}, 'Select an audio asset'),
    el('p', {}, 'Pick any sound effect, bed, place music track, or radio station to inspect its prompt, audition waveforms, regenerate, upload, or import by link.'),
  ))
}

function renderItemDetail() {
  const detail = $('#detail')
  const item = state.selectedDetail
  if (!item) return renderDetailEmpty()
  waveformRegistry.clear()
  detail.replaceChildren()

  const activeDraft = item.drafts.find((d) => d.draftId === state.selectedDraftId) || item.drafts[0] || null
  const currentFile = item.fileDetails[state.selectedVarIndex] || item.fileDetails[0] || null

  // Back button: on radio track returns to station; on narrow phone viewports returns to library list
  const backBtn = item.kind === 'radio' && state.tab === 'radio'
    ? el('button', {
        class: 'btn btn-sm',
        onClick: () => {
          state.selectedId = null
          state.selectedDetail = null
          renderRadioDetail()
        },
      }, '← Station')
    : el('button', {
        class: 'btn btn-sm mobile-back',
        onClick: () => setMobileView('list'),
      }, '← Library')

  // Header
  const header = el('div', { class: 'inspector-head', dataset: { itemId: item.id } },
    el('div', { class: 'inspector-title-wrap' },
      el('h2', { class: 'inspector-title' }, item.title),
      el('div', { class: 'inspector-meta' },
        el('span', { class: 'mono' }, item.id),
        el('span', { class: 'badge' }, item.category),
        providerBadge(item),
        item.model ? el('span', { class: 'mono', style: { fontSize: '11px' } }, item.model) : null,
        item.bpm ? el('span', { class: 'badge' }, `${item.bpm} BPM`) : null,
        item.loop ? el('span', { class: 'badge' }, 'Loop') : null,
      ),
    ),
    el('div', { class: 'inspector-actions' },
      backBtn,
      el('button', {
        class: 'btn btn-sm',
        disabled: !currentFile,
        onClick: () => currentFile && playAudioUrl(currentFile.url, { key: item.id, label: `${item.title} (Saved)`, sub: item.id, loop: item.loop }),
      }, '▶ Play Saved'),
      el('button', {
        class: 'btn btn-sm btn-accent',
        disabled: state.busy || !item.prompt,
        title: 'Regenerate immediately with the same prompt & settings (R)',
        onClick: () => void runRegenerate(item.id, {}),
      }, state.busy ? [el('span', { class: 'spinner' }), ' Working…'] : '↻ Quick Regenerate'),
    ),
  )

  // Audition Deck (Saved vs Staged Draft A/B)
  const savedCard = el('div', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h3', { class: 'card-title' }, 'Current Saved Audio'),
      el('div', { class: 'var-pills' },
        item.fileDetails.length > 1
          ? item.fileDetails.map((f, i) =>
              el('button', {
                class: `chip ${state.selectedVarIndex === i ? 'active' : ''}`,
                onClick: () => { state.selectedVarIndex = i; renderItemDetail() },
              }, `Var ${i + 1}`),
            )
          : null,
        currentFile ? el('span', { class: 'mono muted', style: { fontSize: '11px' } }, currentFile.file) : null,
      ),
    ),
    currentFile
      ? makeWaveformBox({
          fileDetail: currentFile,
          label: `${item.title} (Saved${item.fileDetails.length > 1 ? ` #${state.selectedVarIndex + 1}` : ''})`,
          sub: `${item.id} · ${item.source}`,
          accent: '#60a5fa',
          loop: item.loop,
        })
      : el('div', { class: 'muted', style: { padding: '16px 4px' } }, 'No saved MP3 file exists on disk yet. Regenerate, upload, or import from a link below.'),
    item.sourceUrl ? el('div', { class: 'muted mono', style: { fontSize: '11px', wordBreak: 'break-all' } }, `Source URL: ${item.sourceUrl}`) : null,
    item.originalFilename ? el('div', { class: 'muted mono', style: { fontSize: '11px' } }, `Uploaded file: ${item.originalFilename}`) : null,
  )

  let draftCard = null
  if (activeDraft) {
    const draftFile = activeDraft.fileDetails[state.selectedDraftVarIndex] || activeDraft.fileDetails[0]
    draftCard = el('div', { class: 'card card-draft' },
      el('div', { class: 'card-head' },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          el('h3', { class: 'card-title' }, 'Staged Preview Draft'),
          el('span', { class: 'badge badge-draft' }, activeDraft.action),
          activeDraft.variationIndex !== null && activeDraft.variationIndex !== undefined
            ? el('span', { class: 'badge' }, `Slot #${activeDraft.variationIndex + 1}`)
            : null,
        ),
        el('div', { class: 'var-pills' },
          item.drafts.length > 1
            ? item.drafts.map((d, idx) =>
                el('button', {
                  class: `chip ${d.draftId === activeDraft.draftId ? 'active' : ''}`,
                  onClick: () => { state.selectedDraftId = d.draftId; state.selectedDraftVarIndex = 0; renderItemDetail() },
                }, `Take ${item.drafts.length - idx}`),
              )
            : null,
          activeDraft.fileDetails.length > 1
            ? activeDraft.fileDetails.map((_, i) =>
                el('button', {
                  class: `chip ${state.selectedDraftVarIndex === i ? 'active' : ''}`,
                  onClick: () => { state.selectedDraftVarIndex = i; renderItemDetail() },
                }, `Var ${i + 1}`),
              )
            : null,
        ),
      ),
      draftFile
        ? makeWaveformBox({
            fileDetail: draftFile,
            label: `${item.title} (Draft · ${activeDraft.action})`,
            sub: `${activeDraft.config?.model || activeDraft.action}`,
            accent: '#f5a623',
            loop: activeDraft.config?.loop ?? item.loop,
          })
        : null,
      activeDraft.config?.prompt
        ? el('div', { class: 'muted', style: { fontSize: '12px' } },
            el('strong', { style: { color: '#ffd485' } }, 'Draft Prompt: '),
            activeDraft.config.prompt,
          )
        : null,
      el('div', { class: 'form-actions' },
        el('div', { class: 'btn-group' },
          currentFile && draftFile
            ? el('button', {
                class: 'btn btn-sm',
                onClick: () => {
                  const playingDraft = state.isPlaying && state.playingUrl === draftFile.url
                  if (playingDraft) {
                    playAudioUrl(currentFile.url, { key: item.id, label: `${item.title} (A: Saved)`, sub: item.id, loop: item.loop })
                  } else {
                    playAudioUrl(draftFile.url, { key: activeDraft.draftId, label: `${item.title} (B: Draft)`, sub: activeDraft.action, loop: activeDraft.config?.loop ?? item.loop })
                  }
                },
              }, '⇄ A/B Compare')
            : null,
        ),
        el('div', { class: 'btn-group' },
          el('button', {
            class: 'btn btn-sm btn-danger',
            disabled: state.busy,
            onClick: () => void runDiscardDraft(activeDraft.draftId),
          }, 'Discard'),
          el('button', {
            class: 'btn btn-sm btn-ok',
            disabled: state.busy,
            onClick: () => void runSaveDraft(activeDraft.draftId),
          }, '✓ Save to Game'),
        ),
      ),
    )
  }

  const auditionDeck = el('div', { class: 'audition-grid' }, savedCard, draftCard)

  // Action Workbench Card (AI Regenerate | Upload File | Import from Link)
  const actionCard = el('div', { class: 'card' },
    el('div', { class: 'sub-tabs' },
      el('button', { class: `sub-tab ${state.inspectorTab === 'ai' ? 'active' : ''}`, onClick: () => { state.inspectorTab = 'ai'; renderItemDetail() } }, 'AI Generation & Prompt'),
      el('button', { class: `sub-tab ${state.inspectorTab === 'upload' ? 'active' : ''}`, onClick: () => { state.inspectorTab = 'upload'; renderItemDetail() } }, 'Upload File'),
      el('button', { class: `sub-tab ${state.inspectorTab === 'url' ? 'active' : ''}`, onClick: () => { state.inspectorTab = 'url'; renderItemDetail() } }, 'Import from Link'),
    ),
    state.inspectorTab === 'ai'
      ? buildAiRegenForm(item)
      : state.inspectorTab === 'upload'
        ? buildUploadForm(item)
        : buildUrlImportForm(item),
  )

  detail.append(header, auditionDeck, actionCard)
}

function buildAiRegenForm(item) {
  const promptEl = el('textarea', { id: 'f-prompt', value: item.prompt || '', placeholder: 'Describe the sound or music to generate…' })
  promptEl.value = item.prompt || ''

  const modelEl = el('select', { id: 'f-model' },
    ...MODEL_OPTIONS.map((m) => el('option', { value: m.value, selected: item.model === m.value }, m.label)),
  )
  // Include current custom model if not in default list
  if (item.model && !MODEL_OPTIONS.some((m) => m.value === item.model)) {
    modelEl.append(el('option', { value: item.model, selected: true }, item.model))
  }

  const durEl = el('input', { id: 'f-dur', type: 'number', min: '0.5', max: '30', step: '0.05', value: String(item.durationSec || 1) })
  const infVal = el('span', { class: 'mono' }, String(item.promptInfluence ?? 0.65))
  const infEl = el('input', {
    id: 'f-inf',
    type: 'range',
    min: '0',
    max: '1',
    step: '0.05',
    value: String(item.promptInfluence ?? 0.65),
    onInput: () => { infVal.textContent = infEl.value },
  })
  const varsEl = el('input', { id: 'f-vars', type: 'number', min: '1', max: '4', step: '1', value: String(item.variations || 1) })
  const varSlotEl = el('select', { id: 'f-varslot' },
    el('option', { value: '' }, 'All variations'),
    ...[0, 1, 2, 3].map((i) => el('option', { value: String(i) }, `Only Variation #${i + 1}`)),
  )
  const lufsEl = el('input', { id: 'f-lufs', type: 'number', min: '-30', max: '-8', step: '1', value: String(item.lufs ?? -18) })
  const cfEl = el('input', { id: 'f-cf', type: 'number', min: '0', max: '6', step: '0.1', value: String(item.crossfadeSec ?? 0) })
  const bpmEl = el('input', { id: 'f-bpm', type: 'number', min: '40', max: '220', step: '1', value: item.bpm ? String(item.bpm) : '' })
  const bitrateEl = el('select', { id: 'f-br' },
    ...['64k', '80k', '96k', '112k', '128k', '160k', '192k'].map((b) =>
      el('option', { value: b, selected: (item.bitrate || '80k') === b }, b),
    ),
  )
  const loopEl = el('input', { id: 'f-loop', type: 'checkbox', checked: Boolean(item.loop) })
  const costBadge = el('span', { class: 'mono muted', style: { fontSize: '12px' } })

  const readValues = () => {
    const model = modelEl.value
    const provider = model.startsWith('fal-ai/') ? 'fal' : 'gemini'
    return {
      prompt: promptEl.value,
      provider,
      model,
      durationSec: Number(durEl.value) || 1,
      promptInfluence: provider === 'fal' ? Number(infEl.value) : null,
      variations: item.kind === 'sfx' ? Math.min(4, Math.max(1, Number(varsEl.value) || 1)) : 1,
      variationIndex: item.kind === 'sfx' && varSlotEl.value !== '' ? Number(varSlotEl.value) : undefined,
      lufs: Number(lufsEl.value) || -18,
      crossfadeSec: Number(cfEl.value) || 0,
      bpm: bpmEl.value ? Number(bpmEl.value) : undefined,
      bitrate: bitrateEl.value,
      loop: loopEl.checked,
    }
  }

  const updateCost = () => {
    const v = readValues()
    if (v.provider === 'fal') {
      const slots = v.variationIndex !== undefined ? 1 : v.variations
      const usd = Math.min(30, Math.max(0.5, v.durationSec)) * slots * 0.002
      costBadge.textContent = `Est. ~$${usd.toFixed(4)} (${slots} fal call${slots > 1 ? 's' : ''})`
    } else {
      const usd = v.model.includes('pro') ? 0.08 : 0.04
      costBadge.textContent = `Est. ~$${usd.toFixed(2)} (1 Gemini Lyria call)`
    }
  }
  for (const input of [modelEl, durEl, varsEl, varSlotEl]) input.addEventListener('input', updateCost)
  updateCost()

  return el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
    el('div', { class: 'field' },
      el('label', {},
        el('span', {}, 'Generation Prompt'),
        item.defaultPrompt && item.defaultPrompt !== item.prompt
          ? el('button', {
              class: 'btn btn-ghost btn-sm',
              style: { padding: '2px 6px' },
              onClick: () => { promptEl.value = item.defaultPrompt },
            }, 'Reset default prompt')
          : null,
      ),
      promptEl,
    ),
    el('div', { class: 'form-grid' },
      el('div', { class: 'field', style: { gridColumn: 'span 2' } }, el('label', {}, 'Provider & Model'), modelEl),
      el('div', { class: 'field' }, el('label', {}, 'Duration (sec, fal 0.5–30)'), durEl),
      el('div', { class: 'field' }, el('label', {}, 'Prompt Influence', infVal), infEl),
      item.kind === 'sfx' ? el('div', { class: 'field' }, el('label', {}, 'Variations (1–4)'), varsEl) : null,
      item.kind === 'sfx' ? el('div', { class: 'field' }, el('label', {}, 'Target Slot'), varSlotEl) : null,
      (item.kind === 'music' || item.kind === 'radio') ? el('div', { class: 'field' }, el('label', {}, 'BPM'), bpmEl) : null,
      el('div', { class: 'field' }, el('label', {}, 'Target LUFS'), lufsEl),
      el('div', { class: 'field' }, el('label', {}, 'Loop Crossfade (sec)'), cfEl),
      el('div', { class: 'field' }, el('label', {}, 'MP3 Bitrate'), bitrateEl),
    ),
    el('div', { class: 'check-row' },
      el('label', { class: 'check-label' }, loopEl, 'Seamless Loop'),
      costBadge,
    ),
    el('div', { class: 'form-actions' },
      el('button', {
        class: 'btn btn-sm',
        disabled: state.busy,
        onClick: async () => {
          try {
            const v = readValues()
            delete v.variationIndex
            await api('/api/item/config', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: item.id, ...v }),
            })
            toast('Saved prompt & settings to catalog.json', 'ok')
            await loadLibrary()
          } catch (err) {
            toast(err.message, 'err')
          }
        },
      }, 'Save Config Only'),
      el('div', { class: 'btn-group' },
        el('button', {
          class: 'btn btn-sm btn-accent',
          disabled: state.busy,
          onClick: () => void runRegenerate(item.id, { ...readValues(), save: false }),
        }, state.busy ? [el('span', { class: 'spinner' }), ' Generating…'] : '↻ Regenerate to Draft'),
        el('button', {
          class: 'btn btn-sm btn-ok',
          disabled: state.busy,
          onClick: () => void runRegenerate(item.id, { ...readValues(), save: true }),
        }, '↻ Regenerate & Save'),
      ),
    ),
  )
}

function buildUploadForm(item) {
  let chosenFile = null
  const fileLabel = el('span', {}, 'Supports .mp3, .wav, .m4a, .ogg, .flac, .webm (up to 64 MB)')
  const fileInput = el('input', {
    type: 'file',
    accept: 'audio/*,.mp3,.wav,.m4a,.ogg,.flac,.webm',
    hidden: true,
    onChange: () => {
      chosenFile = fileInput.files?.[0] || null
      if (chosenFile) fileLabel.textContent = `Selected: ${chosenFile.name} (${fmtBytes(chosenFile.size)})`
    },
  })

  const dropzone = el('div', {
    class: 'dropzone',
    onClick: () => fileInput.click(),
    onDragover: (e) => { e.preventDefault(); dropzone.classList.add('dragover') },
    onDragleave: () => dropzone.classList.remove('dragover'),
    onDrop: (e) => {
      e.preventDefault()
      dropzone.classList.remove('dragover')
      const f = e.dataTransfer?.files?.[0]
      if (f) {
        chosenFile = f
        fileLabel.textContent = `Selected: ${f.name} (${fmtBytes(f.size)})`
      }
    },
  },
    el('strong', {}, 'Drop an audio file here, or click to browse'),
    fileLabel,
    fileInput,
  )

  const varSlotEl = el('select', {},
    el('option', { value: '' }, 'Replace all variations'),
    ...[0, 1, 2, 3].map((i) => el('option', { value: String(i) }, `Replace Variation #${i + 1}`)),
  )
  const normEl = el('input', { type: 'checkbox', checked: true })
  const loopEl = el('input', { type: 'checkbox', checked: Boolean(item.loop) })
  const saveNowEl = el('input', { type: 'checkbox', checked: false })
  const cfEl = el('input', { type: 'number', min: '0', max: '6', step: '0.1', value: String(item.kind === 'radio' ? 0 : (item.crossfadeSec ?? 0)) })

  const submitUpload = async (saveNow) => {
    if (!chosenFile) return toast('Pick or drop an audio file first', 'err')
    setBusy(true, 'Processing uploaded file…')
    try {
      const params = new URLSearchParams({
        id: item.id,
        filename: chosenFile.name,
        normalize: String(normEl.checked),
        loop: String(loopEl.checked),
        crossfadeSec: cfEl.value,
        save: String(saveNow),
      })
      if (item.kind === 'sfx' && varSlotEl.value !== '') params.set('variationIndex', varSlotEl.value)
      const buf = await chosenFile.arrayBuffer()
      const res = await api(`/api/item/upload?${params.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
      })
      toast(res.saved ? `Uploaded & saved ${item.title}` : `Uploaded preview draft for ${item.title} — audition & Save!`, 'ok')
      if (res.draft?.draftId) state.selectedDraftId = res.draft.draftId
      await loadLibrary()
    } catch (err) {
      toast(err.message, 'err')
    } finally {
      setBusy(false)
    }
  }

  return el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
    dropzone,
    el('div', { class: 'form-grid' },
      item.kind === 'sfx' ? el('div', { class: 'field' }, el('label', {}, 'Target Slot'), varSlotEl) : null,
      el('div', { class: 'field' }, el('label', {}, 'Loop Crossfade (sec, 0 = intact)'), cfEl),
    ),
    el('div', { class: 'check-row' },
      el('label', { class: 'check-label' }, normEl, 'Loudness normalize'),
      el('label', { class: 'check-label' }, loopEl, 'Seamless loop'),
      el('label', { class: 'check-label' }, saveNowEl, 'Save immediately (skip draft)'),
    ),
    el('div', { class: 'form-actions' },
      el('span', { class: 'muted', style: { fontSize: '12px' } }, 'Processed with ffmpeg to 44.1 kHz stereo MP3.'),
      el('button', {
        class: 'btn btn-sm btn-accent',
        disabled: state.busy,
        onClick: () => void submitUpload(saveNowEl.checked),
      }, 'Upload & Process'),
    ),
  )
}

function buildUrlImportForm(item) {
  const urlEl = el('input', { type: 'url', placeholder: 'https://example.com/sound.mp3 (or direct .wav/.ogg/.m4a/.flac link)' })
  const varSlotEl = el('select', {},
    el('option', { value: '' }, 'Replace all variations'),
    ...[0, 1, 2, 3].map((i) => el('option', { value: String(i) }, `Replace Variation #${i + 1}`)),
  )
  const normEl = el('input', { type: 'checkbox', checked: true })
  const loopEl = el('input', { type: 'checkbox', checked: Boolean(item.loop) })
  const saveNowEl = el('input', { type: 'checkbox', checked: false })
  const cfEl = el('input', { type: 'number', min: '0', max: '6', step: '0.1', value: String(item.kind === 'radio' ? 0 : (item.crossfadeSec ?? 0)) })

  const submitUrl = async () => {
    const rawUrl = urlEl.value.trim()
    if (!rawUrl) return toast('Paste an audio URL first', 'err')
    setBusy(true, 'Downloading & processing link…')
    try {
      const res = await api('/api/item/import-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: item.id,
          url: rawUrl,
          normalize: normEl.checked,
          loop: loopEl.checked,
          crossfadeSec: Number(cfEl.value) || 0,
          variationIndex: item.kind === 'sfx' && varSlotEl.value !== '' ? Number(varSlotEl.value) : undefined,
          save: saveNowEl.checked,
        }),
      })
      toast(res.saved ? `Imported & saved ${item.title}` : `Imported preview draft from link — audition & Save!`, 'ok')
      if (res.draft?.draftId) state.selectedDraftId = res.draft.draftId
      await loadLibrary()
    } catch (err) {
      toast(err.message, 'err')
    } finally {
      setBusy(false)
    }
  }

  return el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
    el('div', { class: 'field' },
      el('label', {}, 'Audio Link (HTTP / HTTPS)'),
      urlEl,
    ),
    el('div', { class: 'form-grid' },
      item.kind === 'sfx' ? el('div', { class: 'field' }, el('label', {}, 'Target Slot'), varSlotEl) : null,
      el('div', { class: 'field' }, el('label', {}, 'Loop Crossfade (sec, 0 = intact)'), cfEl),
    ),
    el('div', { class: 'check-row' },
      el('label', { class: 'check-label' }, normEl, 'Loudness normalize'),
      el('label', { class: 'check-label' }, loopEl, 'Seamless loop'),
      el('label', { class: 'check-label' }, saveNowEl, 'Save immediately (skip draft)'),
    ),
    el('div', { class: 'form-actions' },
      el('span', { class: 'muted', style: { fontSize: '12px' } },
        state.status?.tools?.ytDlp
          ? 'Direct audio links and yt-dlp webpage links supported.'
          : 'Direct audio file links (.mp3, .wav, .ogg, .m4a, .flac) supported.',
      ),
      el('button', {
        class: 'btn btn-sm btn-accent',
        disabled: state.busy,
        onClick: () => void submitUrl(),
      }, 'Fetch & Process'),
    ),
  )
}

// ── Radio Stations View ─────────────────────────────────────────────────────

function renderRadioSidebar(sb) {
  const head = el('div', { class: 'sidebar-head' },
    el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
      el('strong', {}, `FM Radio Stations (${state.stations.length})`),
      el('button', {
        class: 'btn btn-sm btn-accent',
        onClick: () => {
          state.showNewStationForm = !state.showNewStationForm
          renderSidebar()
        },
      }, state.showNewStationForm ? 'Cancel' : '+ New Station'),
    ),
  )

  if (state.showNewStationForm) {
    let pickedAccent = ACCENT_SWATCHES[3]
    const nameIn = el('input', { type: 'text', placeholder: 'Station name (e.g. Mission Lo-Fi)' })
    const freqIn = el('input', { type: 'text', placeholder: '101.5', value: '101.5' })
    const subIn = el('input', { type: 'text', placeholder: 'Late-night chillhop & vinyl beats' })
    const bpmIn = el('input', { type: 'number', min: '40', max: '220', value: '96' })
    const swatchRow = el('div', { class: 'swatches' })
    const rebuildSwatches = () => {
      swatchRow.replaceChildren(
        ...ACCENT_SWATCHES.map((c) =>
          el('button', {
            type: 'button',
            class: `swatch ${pickedAccent === c ? 'active' : ''}`,
            style: { background: c },
            onClick: () => { pickedAccent = c; rebuildSwatches() },
          }),
        ),
      )
    }
    rebuildSwatches()

    head.append(
      el('div', { class: 'card', style: { padding: '10px', gap: '8px', marginTop: '4px' } },
        el('div', { class: 'field' }, el('label', {}, 'Station Name'), nameIn),
        el('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
          el('div', { class: 'field' }, el('label', {}, 'FM Freq'), freqIn),
          el('div', { class: 'field' }, el('label', {}, 'Default BPM'), bpmIn),
        ),
        el('div', { class: 'field' }, el('label', {}, 'Subtitle / Vibe'), subIn),
        swatchRow,
        el('button', {
          class: 'btn btn-sm btn-ok',
          onClick: async () => {
            try {
              const res = await api('/api/radio/stations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  name: nameIn.value,
                  freq: freqIn.value,
                  subtitle: subIn.value,
                  bpm: Number(bpmIn.value) || 110,
                  accent: pickedAccent,
                }),
              })
              state.showNewStationForm = false
              state.selectedStationId = res.station.id
              state.selectedId = null
              toast(`Added radio station ${res.station.name} (${res.station.freq} FM)`, 'ok')
              await loadLibrary()
            } catch (err) {
              toast(err.message, 'err')
            }
          },
        }, 'Create Station'),
      ),
    )
  }

  const list = el('div', { class: 'item-list' })
  for (const st of state.stations) {
    const isSel = state.selectedStationId === st.id && !state.selectedId
    const firstTrackUrl = st.tracks.find((t) => t.url)?.url
    const isPlayingSt = state.isPlaying && firstTrackUrl && state.playingUrl === firstTrackUrl

    list.append(
      el('div', {
        class: `station-card ${isSel ? 'selected' : ''}`,
        style: { '--st-accent': st.accent },
        onClick: () => {
          state.selectedStationId = st.id
          state.selectedId = null
          state.selectedDetail = null
          setMobileView('detail')
          renderSidebar()
          renderRadioDetail()
        },
      },
        el('div', { class: 'station-stripe' }),
        el('button', {
          class: 'row-play',
          disabled: !firstTrackUrl,
          title: firstTrackUrl ? `Play ${st.name}` : 'No tracks yet',
          onClick: (e) => {
            e.stopPropagation()
            if (firstTrackUrl) playAudioUrl(firstTrackUrl, { key: st.id, label: st.name, sub: `${st.freq} FM`, loop: st.tracks.length === 1 })
          },
        }, isPlayingSt ? '■' : '▶'),
        el('div', { class: 'row-main' },
          el('div', { class: 'row-title' }, st.name),
          el('div', { class: 'row-id' }, `${st.freq} FM · ${st.tracks.length} track${st.tracks.length === 1 ? '' : 's'} · ${fmtSec(st.totalDuration)}`),
        ),
        st.builtin ? el('span', { class: 'badge' }, 'Built-in') : el('span', { class: 'badge badge-upload' }, 'Custom'),
      ),
    )
  }

  sb.append(head, list)
}

function renderRadioDetail() {
  const detail = $('#detail')
  const st = state.stations.find((s) => s.id === state.selectedStationId)
  if (!st) return renderDetailEmpty()
  waveformRegistry.clear()
  detail.replaceChildren()

  // Station Settings Card
  const nameIn = el('input', { type: 'text', value: st.name })
  const freqIn = el('input', { type: 'text', value: st.freq })
  const subIn = el('input', { type: 'text', value: st.subtitle || '' })
  const bpmIn = el('input', { type: 'number', min: '40', max: '220', value: String(st.bpm || 110) })
  const accentIn = el('input', { type: 'color', value: st.accent || '#ff4fa0', style: { width: '44px', height: '34px', padding: '2px', background: 'var(--bg-input)', border: '1px solid var(--border)', borderRadius: '8px' } })

  const headerCard = el('div', { class: 'card', style: { borderLeft: `4px solid ${st.accent}` } },
    el('div', { class: 'card-head' },
      el('div', {},
        el('button', { class: 'btn btn-sm mobile-back', style: { marginBottom: '8px' }, onClick: () => setMobileView('list') }, '← Stations'),
        el('h2', { class: 'inspector-title', style: { marginBottom: '2px' } }, st.name),
        el('div', { class: 'inspector-meta' },
          el('span', { class: 'mono' }, `id: ${st.id}`),
          el('span', { class: 'badge' }, `${st.freq} FM`),
          el('span', { class: 'badge' }, `${st.tracks.length} track${st.tracks.length === 1 ? '' : 's'}`),
          el('span', { class: 'mono' }, fmtSec(st.totalDuration)),
        ),
      ),
      !st.builtin
        ? el('button', {
            class: 'btn btn-sm btn-danger',
            onClick: async () => {
              if (!confirm(`Delete radio station "${st.name}"?`)) return
              try {
                await api(`/api/radio/stations/${encodeURIComponent(st.id)}?deleteFiles=true`, { method: 'DELETE' })
                toast(`Deleted station ${st.name}`, 'ok')
                state.selectedStationId = null
                await loadLibrary({ keepSelection: false })
              } catch (err) {
                toast(err.message, 'err')
              }
            },
          }, 'Delete Station')
        : el('span', { class: 'badge' }, 'Built-in Station'),
    ),
    el('div', { class: 'form-grid' },
      el('div', { class: 'field' }, el('label', {}, 'Station Name'), nameIn),
      el('div', { class: 'field' }, el('label', {}, 'Frequency (FM)'), freqIn),
      el('div', { class: 'field' }, el('label', {}, 'Subtitle'), subIn),
      el('div', { class: 'field' }, el('label', {}, 'Default BPM'), bpmIn),
      el('div', { class: 'field' }, el('label', {}, 'Accent'), accentIn),
    ),
    el('div', { class: 'form-actions' },
      el('span', { class: 'muted', style: { fontSize: '12px' } }, 'Stations & playlists sync directly to engine/page/sound/ai/manifest.json for the in-car radio.'),
      el('button', {
        class: 'btn btn-sm',
        onClick: async () => {
          try {
            await api(`/api/radio/stations/${encodeURIComponent(st.id)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: nameIn.value,
                freq: freqIn.value,
                subtitle: subIn.value,
                bpm: Number(bpmIn.value) || 110,
                accent: accentIn.value,
              }),
            })
            toast(`Updated ${nameIn.value}`, 'ok')
            await loadLibrary()
          } catch (err) {
            toast(err.message, 'err')
          }
        },
      }, 'Save Station Metadata'),
    ),
  )

  // Playlist Tracks Card
  const tracksList = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } })
  if (!st.tracks.length) {
    tracksList.append(el('div', { class: 'muted', style: { padding: '12px 4px' } }, 'No tracks in this station yet. Add music below via AI generation, file upload, link, or existing library tracks!'))
  } else {
    st.tracks.forEach((tr, idx) => {
      const isPlayingTr = state.isPlaying && tr.url && state.playingUrl === tr.url
      const move = async (dir) => {
        const ids = st.tracks.map((x) => x.id)
        const target = idx + dir
        if (target < 0 || target >= ids.length) return
        ;[ids[idx], ids[target]] = [ids[target], ids[idx]]
        await api(`/api/radio/stations/${encodeURIComponent(st.id)}/reorder`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trackIds: ids }),
        })
        await loadLibrary()
      }

      tracksList.append(
        el('div', { class: `track-row ${isPlayingTr ? 'playing' : ''}` },
          el('span', { class: 'track-num' }, String(idx + 1)),
          el('button', {
            class: 'row-play',
            disabled: !tr.url,
            onClick: () => tr.url && playAudioUrl(tr.url, { key: tr.itemId, label: tr.title, sub: `${st.name} · ${st.freq} FM`, loop: st.tracks.length === 1 }),
          }, isPlayingTr ? '■' : '▶'),
          el('div', { class: 'row-main' },
            el('div', { class: 'row-title-line' },
              tr.drafts?.length ? el('span', { class: 'dot dot-amber', title: 'Unsaved draft' }) : null,
              el('span', { class: 'row-title' }, tr.title),
              providerBadge({ provider: tr.config?.provider, source: tr.source }),
              el('span', { class: 'mono muted', style: { fontSize: '11px' } }, `${fmtSec(tr.duration)}${tr.bpm ? ` · ${tr.bpm} BPM` : ''}`),
            ),
            el('div', { class: 'row-id' }, tr.config?.prompt ? tr.config.prompt.slice(0, 120) : (tr.artist || tr.file || '')),
          ),
          el('div', { class: 'track-actions' },
            el('button', { class: 'btn btn-sm btn-ghost', disabled: idx === 0, title: 'Move up', onClick: () => void move(-1) }, '↑'),
            el('button', { class: 'btn btn-sm btn-ghost', disabled: idx === st.tracks.length - 1, title: 'Move down', onClick: () => void move(1) }, '↓'),
            el('button', {
              class: 'btn btn-sm',
              onClick: () => void loadItemDetail(tr.itemId),
            }, 'Edit / Regen'),
            el('button', {
              class: 'btn btn-sm btn-danger',
              onClick: async () => {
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
        ),
      )
    })
  }

  // Pending new-track drafts for this station
  const pendingWrap = st.pendingNewTracks?.length
    ? el('div', { class: 'card card-draft' },
        el('h3', { class: 'card-title' }, `Staged New Tracks (${st.pendingNewTracks.length})`),
        ...st.pendingNewTracks.map((d) =>
          el('div', { class: 'track-row' },
            el('span', { class: 'dot dot-amber' }),
            el('button', {
              class: 'row-play',
              onClick: () => d.files?.[0] && playAudioUrl(`/staging/${d.files[0]}`, { key: d.draftId, label: `${d.trackTitle || d.trackId} (Draft)`, sub: st.name }),
            }, '▶'),
            el('div', { class: 'row-main' },
              el('div', { class: 'row-title' }, d.trackTitle || d.trackId),
              el('div', { class: 'row-id' }, `${fmtSec(d.duration)} · ${d.config?.model || d.action}`),
            ),
            el('div', { class: 'track-actions' },
              el('button', { class: 'btn btn-sm btn-danger', onClick: () => void runDiscardDraft(d.draftId) }, 'Discard'),
              el('button', { class: 'btn btn-sm btn-ok', onClick: () => void runSaveDraft(d.draftId) }, '✓ Add & Save'),
            ),
          ),
        ),
      )
    : null

  const playlistCard = el('div', { class: 'card' },
    el('div', { class: 'card-head' },
      el('h3', { class: 'card-title' }, 'Station Playlist'),
      el('span', { class: 'muted', style: { fontSize: '12px' } }, st.tracks.length > 1 ? 'Plays sequentially in-car; Next/Prev skips tracks' : 'Loops seamlessly in-car'),
    ),
    tracksList,
  )

  // Add Track Studio Card
  const addCard = el('div', { class: 'card' },
    el('h3', { class: 'card-title' }, `Add Music to ${st.name}`),
    el('div', { class: 'sub-tabs' },
      el('button', { class: `sub-tab ${state.radioAddTab === 'generate' ? 'active' : ''}`, onClick: () => { state.radioAddTab = 'generate'; renderRadioDetail() } }, 'Generate with AI'),
      el('button', { class: `sub-tab ${state.radioAddTab === 'upload' ? 'active' : ''}`, onClick: () => { state.radioAddTab = 'upload'; renderRadioDetail() } }, 'Upload File'),
      el('button', { class: `sub-tab ${state.radioAddTab === 'url' ? 'active' : ''}`, onClick: () => { state.radioAddTab = 'url'; renderRadioDetail() } }, 'Import from Link'),
      el('button', { class: `sub-tab ${state.radioAddTab === 'existing' ? 'active' : ''}`, onClick: () => { state.radioAddTab = 'existing'; renderRadioDetail() } }, 'From Library'),
    ),
    buildAddRadioTrackForm(st),
  )

  detail.append(...[headerCard, pendingWrap, playlistCard, addCard].filter(Boolean))
}

function buildAddRadioTrackForm(st) {
  const titleIn = el('input', { type: 'text', placeholder: 'Track title (e.g. Embarcadero Midnight)' })
  const artistIn = el('input', { type: 'text', placeholder: 'Optional artist / credit' })
  const bpmIn = el('input', { type: 'number', min: '40', max: '220', value: String(st.bpm || 110) })
  const stageOnlyEl = el('input', { type: 'checkbox', checked: false })

  if (state.radioAddTab === 'generate') {
    const promptIn = el('textarea', { placeholder: `Describe the music track for ${st.name} (genre, instruments, BPM, mood, instrumental/vocals)…` })
    const modelIn = el('select', {},
      el('option', { value: 'lyria-3-pro-preview', selected: true }, 'Gemini · Lyria 3 Pro Full Song ($0.08)'),
      el('option', { value: 'lyria-3-clip-preview' }, 'Gemini · Lyria 3 Clip 30s ($0.04)'),
      el('option', { value: 'fal-ai/elevenlabs/sound-effects/v3' }, 'fal.ai · ElevenLabs Audio v3 ($0.002/s)'),
    )
    const loopEl = el('input', { type: 'checkbox', checked: false })
    return el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      el('div', { class: 'form-grid' },
        el('div', { class: 'field' }, el('label', {}, 'Track Title'), titleIn),
        el('div', { class: 'field' }, el('label', {}, 'Model'), modelIn),
        el('div', { class: 'field' }, el('label', {}, 'BPM'), bpmIn),
      ),
      el('div', { class: 'field' }, el('label', {}, 'Music Prompt'), promptIn),
      el('div', { class: 'check-row' },
        el('label', { class: 'check-label' }, loopEl, 'Apply seamless loop crossfade'),
        el('label', { class: 'check-label' }, stageOnlyEl, 'Stage as draft first (audition before adding)'),
      ),
      el('div', { class: 'form-actions' },
        el('span', { class: 'muted', style: { fontSize: '12px' } }, 'Normalized to -16 LUFS for balanced car radio playback.'),
        el('button', {
          class: 'btn btn-sm btn-accent',
          disabled: state.busy,
          onClick: async () => {
            if (!promptIn.value.trim()) return toast('Enter a music prompt first', 'err')
            setBusy(true, 'Generating radio track…')
            try {
              const res = await api(`/api/radio/stations/${encodeURIComponent(st.id)}/tracks`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  sourceType: 'generate',
                  title: titleIn.value.trim() || `AI Track ${st.tracks.length + 1}`,
                  prompt: promptIn.value.trim(),
                  model: modelIn.value,
                  bpm: Number(bpmIn.value) || st.bpm,
                  loop: loopEl.checked,
                  save: !stageOnlyEl.checked,
                }),
              })
              toast(res.saved ? `Generated & added track to ${st.name}` : `Staged track draft for ${st.name}`, 'ok')
              await loadLibrary()
            } catch (err) {
              toast(err.message, 'err')
            } finally {
              setBusy(false)
            }
          },
        }, state.busy ? [el('span', { class: 'spinner' }), ' Generating…'] : '+ Generate & Add Track'),
      ),
    )
  }

  if (state.radioAddTab === 'upload') {
    let file = null
    const lbl = el('span', {}, 'Drop or pick an .mp3, .wav, .m4a, .ogg, .flac file')
    const input = el('input', {
      type: 'file',
      accept: 'audio/*,.mp3,.wav,.m4a,.ogg,.flac,.webm',
      hidden: true,
      onChange: () => {
        file = input.files?.[0] || null
        if (file) {
          lbl.textContent = `Selected: ${file.name} (${fmtBytes(file.size)})`
          if (!titleIn.value) titleIn.value = file.name.replace(/\.[^.]+$/, '')
        }
      },
    })
    const dz = el('div', {
      class: 'dropzone',
      onClick: () => input.click(),
      onDragover: (e) => { e.preventDefault(); dz.classList.add('dragover') },
      onDragleave: () => dz.classList.remove('dragover'),
      onDrop: (e) => {
        e.preventDefault()
        dz.classList.remove('dragover')
        const f = e.dataTransfer?.files?.[0]
        if (f) {
          file = f
          lbl.textContent = `Selected: ${f.name} (${fmtBytes(f.size)})`
          if (!titleIn.value) titleIn.value = f.name.replace(/\.[^.]+$/, '')
        }
      },
    }, el('strong', {}, 'Drop song file here, or click to browse'), lbl, input)

    return el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      dz,
      el('div', { class: 'form-grid' },
        el('div', { class: 'field' }, el('label', {}, 'Track Title'), titleIn),
        el('div', { class: 'field' }, el('label', {}, 'Artist'), artistIn),
        el('div', { class: 'field' }, el('label', {}, 'BPM'), bpmIn),
      ),
      el('div', { class: 'check-row' },
        el('label', { class: 'check-label' }, stageOnlyEl, 'Stage as draft first'),
      ),
      el('div', { class: 'form-actions' },
        el('span', { class: 'muted', style: { fontSize: '12px' } }, 'Preserves full song length, normalized to -16 LUFS.'),
        el('button', {
          class: 'btn btn-sm btn-accent',
          disabled: state.busy,
          onClick: async () => {
            if (!file) return toast('Pick an audio file first', 'err')
            setBusy(true, 'Uploading track…')
            try {
              const params = new URLSearchParams({
                filename: file.name,
                title: titleIn.value.trim() || file.name.replace(/\.[^.]+$/, ''),
                artist: artistIn.value.trim(),
                bpm: bpmIn.value,
                save: String(!stageOnlyEl.checked),
              })
              const res = await api(`/api/radio/stations/${encodeURIComponent(st.id)}/tracks?${params.toString()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/octet-stream' },
                body: await file.arrayBuffer(),
              })
              toast(res.saved ? `Added "${titleIn.value || file.name}" to ${st.name}` : `Staged track draft for ${st.name}`, 'ok')
              await loadLibrary()
            } catch (err) {
              toast(err.message, 'err')
            } finally {
              setBusy(false)
            }
          },
        }, '+ Upload Track'),
      ),
    )
  }

  if (state.radioAddTab === 'url') {
    const urlIn = el('input', { type: 'url', placeholder: 'https://example.com/song.mp3' })
    return el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      el('div', { class: 'field' }, el('label', {}, 'Audio URL'), urlIn),
      el('div', { class: 'form-grid' },
        el('div', { class: 'field' }, el('label', {}, 'Track Title'), titleIn),
        el('div', { class: 'field' }, el('label', {}, 'Artist'), artistIn),
        el('div', { class: 'field' }, el('label', {}, 'BPM'), bpmIn),
      ),
      el('div', { class: 'check-row' },
        el('label', { class: 'check-label' }, stageOnlyEl, 'Stage as draft first'),
      ),
      el('div', { class: 'form-actions' },
        el('span', { class: 'muted', style: { fontSize: '12px' } }, 'Fetches audio link, normalizes to -16 LUFS, and adds to station.'),
        el('button', {
          class: 'btn btn-sm btn-accent',
          disabled: state.busy,
          onClick: async () => {
            if (!urlIn.value.trim()) return toast('Paste an audio URL first', 'err')
            setBusy(true, 'Importing track from link…')
            try {
              const res = await api(`/api/radio/stations/${encodeURIComponent(st.id)}/tracks`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  sourceType: 'url',
                  url: urlIn.value.trim(),
                  title: titleIn.value.trim() || undefined,
                  artist: artistIn.value.trim() || undefined,
                  bpm: Number(bpmIn.value) || st.bpm,
                  save: !stageOnlyEl.checked,
                }),
              })
              toast(res.saved ? `Imported track into ${st.name}` : `Staged track draft for ${st.name}`, 'ok')
              await loadLibrary()
            } catch (err) {
              toast(err.message, 'err')
            } finally {
              setBusy(false)
            }
          },
        }, '+ Import Track'),
      ),
    )
  }

  // Existing library track
  const musicCandidates = state.items.filter((i) => (i.kind === 'music' || i.kind === 'radio') && i.exists)
  const srcSelect = el('select', {},
    ...musicCandidates.map((m) => el('option', { value: m.id }, `${m.kind === 'music' ? '[Place] ' : `[${m.stationName}] `}${m.title} (${fmtSec(m.duration)})`)),
  )
  return el('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
    el('div', { class: 'form-grid' },
      el('div', { class: 'field' }, el('label', {}, 'Existing Track'), srcSelect),
      el('div', { class: 'field' }, el('label', {}, 'Optional Custom Title'), titleIn),
    ),
    el('div', { class: 'form-actions' },
      el('span', { class: 'muted', style: { fontSize: '12px' } }, 'Copies an existing track into this station playlist.'),
      el('button', {
        class: 'btn btn-sm btn-accent',
        disabled: state.busy || !musicCandidates.length,
        onClick: async () => {
          setBusy(true, 'Adding track…')
          try {
            await api(`/api/radio/stations/${encodeURIComponent(st.id)}/tracks`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                sourceType: 'existing',
                sourceId: srcSelect.value,
                title: titleIn.value.trim() || undefined,
                save: true,
              }),
            })
            toast(`Added track to ${st.name}`, 'ok')
            await loadLibrary()
          } catch (err) {
            toast(err.message, 'err')
          } finally {
            setBusy(false)
          }
        },
      }, '+ Add to Station'),
    ),
  )
}

// ── Actions ─────────────────────────────────────────────────────────────────

function setBusy(on, label = '') {
  state.busy = on
  state.busyLabel = label
  if (state.selectedId && state.selectedDetail) renderItemDetail()
  else if (state.tab === 'radio') renderRadioDetail()
}

async function runRegenerate(id, opts) {
  setBusy(true, 'Regenerating…')
  try {
    const res = await api('/api/item/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ...opts }),
    })
    toast(res.saved ? `Regenerated & saved ${id}` : `Generated preview draft for ${id} — audition & Save!`, 'ok')
    if (res.draft?.draftId) {
      state.selectedDraftId = res.draft.draftId
      state.selectedDraftVarIndex = 0
    }
    await loadLibrary()
    // Auto-play the newly generated draft so the user hears it right away!
    const freshDraft = state.selectedDetail?.drafts?.find((d) => d.draftId === res.draft?.draftId)
    if (freshDraft?.fileDetails?.[0]) {
      playAudioUrl(freshDraft.fileDetails[0].url, {
        key: freshDraft.draftId,
        label: `${state.selectedDetail.title} (New Draft)`,
        sub: freshDraft.config?.model || 'regenerated',
        loop: Boolean(freshDraft.config?.loop),
      })
    }
  } catch (err) {
    toast(err.message, 'err')
  } finally {
    setBusy(false)
  }
}

async function runSaveDraft(draftId) {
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
  setBusy(true, 'Discarding…')
  try {
    await api(`/api/drafts/${encodeURIComponent(draftId)}`, { method: 'DELETE' })
    toast('Discarded draft', 'info')
    await loadLibrary()
  } catch (err) {
    toast(err.message, 'err')
  } finally {
    setBusy(false)
  }
}

// ── Top Bar Events, Keyboard Shortcuts, MCP Dialog & SSE ────────────────────

for (const btn of document.querySelectorAll('.mode-tab')) {
  btn.addEventListener('click', () => {
    state.tab = btn.dataset.tab
    state.category = 'all'
    state.onlyDrafts = false
    state.selectedId = null
    state.selectedDetail = null
    setMobileView('list')
    updateTopBar()
    if (state.tab === 'radio') {
      if (!state.selectedStationId) state.selectedStationId = state.stations[0]?.id ?? null
      renderSidebar()
      renderRadioDetail()
    } else {
      const first = filteredItems()[0]
      renderSidebar()
      if (first) void loadItemDetail(first.id)
      else renderDetailEmpty()
    }
  })
}

$('#btn-drafts-pill').addEventListener('click', () => {
  const firstDraft = state.drafts[0]
  if (!firstDraft) return
  const target = state.items.find((i) => i.id === firstDraft.targetId)
  if (target) {
    state.tab = target.kind === 'radio' ? 'radio' : target.kind
    updateTopBar()
    void loadItemDetail(target.id)
  }
})

$('#btn-save-all').addEventListener('click', async () => {
  try {
    const res = await api('/api/drafts/save-all', { method: 'POST' })
    toast(`Saved ${res.savedCount} draft(s) to live game audio pack`, 'ok')
    await loadLibrary()
  } catch (err) {
    toast(err.message, 'err')
  }
})

$('#btn-mcp-info').addEventListener('click', () => {
  const dlg = $('#mcp-dialog')
  const body = $('#mcp-body')
  const serverUrl = location.origin
  body.replaceChildren(
    el('p', { style: { margin: '0' } }, 'AI agents (Claude Code, Codex, Antigravity, Cursor) can inspect prompts, regenerate sounds, import files/links, save drafts, and manage FM radio stations directly via the ', el('code', {}, 'voxelwright-audio'), ' MCP server.'),
    el('div', {},
      el('strong', { style: { display: 'block', marginBottom: '6px', fontSize: '12px' } }, 'Stdio MCP (already wired in .mcp.json & .codex/config.toml)'),
      el('pre', { class: 'code' }, JSON.stringify({
        mcpServers: {
          'voxelwright-audio': {
            command: 'node',
            args: ['engine/sound/workbench/mcp.mjs'],
          },
        },
      }, null, 2)),
    ),
    el('div', {},
      el('strong', { style: { display: 'block', marginBottom: '6px', fontSize: '12px' } }, 'Streamable HTTP MCP Endpoint (live-synced with this browser tab)'),
      el('pre', { class: 'code' }, `POST ${serverUrl}/mcp  (MCP 2025-03-26 JSON-RPC 2.0)`),
    ),
    el('div', {},
      el('strong', { style: { display: 'block', marginBottom: '6px', fontSize: '12px' } }, 'Available MCP Tools (17)'),
      el('pre', { class: 'code' }, [
        'audio_status, audio_list, audio_get, audio_update_config',
        'audio_regenerate, audio_import_file, audio_import_url',
        'audio_list_drafts, audio_save_draft, audio_discard_draft',
        'audio_radio_list, audio_radio_station_add, audio_radio_station_update',
        'audio_radio_station_delete, audio_radio_track_add',
        'audio_radio_track_remove, audio_radio_track_reorder',
      ].join('\n')),
    ),
  )
  dlg.showModal()
})
$('#mcp-close').addEventListener('click', () => $('#mcp-dialog').close())
$('#mcp-dialog').addEventListener('click', (e) => { if (e.target === $('#mcp-dialog')) $('#mcp-dialog').close() })

// Keyboard shortcuts (ignored when typing inside inputs/textareas)
document.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
    const draft = state.selectedDetail?.drafts?.find((d) => d.draftId === state.selectedDraftId) || state.selectedDetail?.drafts?.[0]
    if (draft) {
      e.preventDefault()
      void runSaveDraft(draft.draftId)
    }
    return
  }
  if (typing) return
  if (e.code === 'Space') {
    e.preventDefault()
    if (state.isPlaying) stopAudio()
    else playSelectedPrimary()
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (state.tab === 'radio') return
    const list = filteredItems()
    if (!list.length) return
    e.preventDefault()
    const idx = list.findIndex((i) => i.id === state.selectedId)
    const nextIdx = e.key === 'ArrowDown'
      ? Math.min(list.length - 1, Math.max(0, idx + 1))
      : Math.max(0, idx <= 0 ? 0 : idx - 1)
    void loadItemDetail(list[nextIdx].id)
  } else if (e.key.toLowerCase() === 'r' && state.selectedDetail && !state.busy) {
    e.preventDefault()
    void runRegenerate(state.selectedDetail.id, {})
  }
})

// SSE live sync so MCP agent actions immediately update this browser UI
function connectEvents() {
  const es = new EventSource('/api/events')
  es.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data)
      if (!msg?.type || msg.type === 'connected') return
      if (msg.type === 'draft-created') toast(`Updated: draft created for ${msg.id}`, 'ok')
      else if (msg.type === 'draft-saved') toast(`Saved ${msg.id} to game pack`, 'ok')
      else if (msg.type === 'radio-updated') toast(`Radio updated (${msg.action})`, 'ok')
      void loadLibrary()
    } catch {
      // Ignore parse errors.
    }
  }
}

window.addEventListener('resize', redrawWaveforms)
connectEvents()
void loadLibrary({ keepSelection: false })
