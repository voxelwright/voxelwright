// The Settings console's offline section (#1623, Audio & Sys tab): keep a Place on this device for offline play. Pure
// markup, a view of the Place's status (what each line says, which keys show) and the binding, so Node checks drive
// the same code the panel wires. The work itself is offline.ts.
import type { OfflineStatus } from './offline.ts'

/** What the section needs of a kept Place (offline.ts `OfflinePlace`), and its name. */
export interface OfflineControl {
  readonly name: string
  /** An iPhone or iPad Safari tab, not the Home Screen app (offline.ts `iosTab`). */
  readonly iosTab: boolean
  readonly snapshot: OfflineStatus
  onChange(fn: (s: OfflineStatus) => void): () => void
  refresh(): Promise<unknown>
  download(): Promise<void>
  pause(): void
  cancel(): Promise<void>
  clear(): Promise<void>
}

/** Bytes as a person reads them: `712 MB`, `1.4 GB`, `840 KB`. */
export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`
  if (n >= 1e3) return `${Math.round(n / 1e3)} KB`
  return `${Math.max(0, Math.round(n))} B`
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

export function offlineMarkup(name: string, iosTab: boolean): string {
  const place = esc(name)
  return `<div class="esc-field offline-place" role="group" aria-label="Offline play">
    <div class="esc-field-hdr"><h2>Offline play</h2></div>
    <p class="offline-lede">Download ${place} for offline &amp; zero-latency play.</p>
    <div class="offline-meter" role="progressbar" aria-label="${place} download" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" hidden><span class="offline-fill"></span></div>
    <output class="vx-oled offline-said" aria-live="polite"></output>
    <div class="saved-keys offline-keys">
      <button class="vx-button offline-get" type="button">Download ${place}</button>
      <button class="vx-button offline-pause" type="button" hidden>Pause</button>
      <button class="vx-button offline-resume" type="button" hidden>Resume</button>
      <button class="vx-button offline-cancel" type="button" hidden>Cancel</button>
    </div>
    <p class="offline-used"></p>
    <div class="saved-keys offline-keys">
      <button class="vx-button offline-clear" type="button" title="Remove every place, tile and cooked tile this device keeps">Clear local cache</button>
    </div>
    ${iosTab ? '<p class="offline-ios">Add to Home Screen to keep it: Safari clears a site’s storage after seven days without a visit.</p>' : ''}
  </div>`
}

/** What the section shows for a status: each line's words, the bar, and which keys are there. */
export interface OfflineView {
  said: string
  used: string
  /** 0..100, or null to hide the bar. */
  percent: number | null
  get: string | null
  pause: boolean
  resume: boolean
  cancel: boolean
  clear: boolean
}

export function offlineView(s: OfflineStatus, name: string): OfflineView {
  const size = s.plan ? `${s.plan.exact ? '' : 'about '}${formatBytes(s.plan.wireBytes)}` : ''
  const p = s.progress
  const percent = p && p.total ? Math.min(100, Math.floor(100 * (
    s.plan?.exact && p.totalWire ? p.wireBytes / p.totalWire : p.done / p.total
  ))) : null
  const left = p && s.plan?.exact && p.wireBytes < p.totalWire && formatBytes(p.wireBytes) === formatBytes(p.totalWire)
    ? `${formatBytes(p.totalWire - p.wireBytes)} left` : ''
  const counted = !p ? '' : s.plan?.exact === false
    ? `${p.done} of ${p.total} ${p.total === 1 ? 'file' : 'files'}`
    : left || `${formatBytes(p.wireBytes)} of ${formatBytes(p.totalWire)}`
  const held = s.usage.offline + s.usage.cache + s.usage.cooked
  const used = `Stored on this device: ${formatBytes(held)}${s.usage.offline ? ` (${formatBytes(s.usage.offline)} kept for offline play)` : ''}`
  const v: OfflineView = { said: '', used, percent: null, get: null, pause: false, resume: false, cancel: false, clear: held > 0 }
  switch (s.state) {
    case 'unknown': v.said = 'Checking…'; break
    case 'unavailable': v.said = s.message; v.used = ''; v.clear = false; break
    case 'none':
      v.said = s.message || (size ? `${size} for this device` : '')
      v.get = s.plan ? `Download ${name} (${size})` : null
      break
    case 'downloading': v.said = `${p?.checking ? 'Checking' : 'Downloading'}… ${counted}`; v.percent = percent ?? 0; v.pause = v.cancel = true; break
    case 'paused': v.said = left ? `Paused with ${left}` : `Paused at ${counted || '0 B'}`; v.percent = percent; v.resume = v.cancel = true; break
    case 'kept': v.said = `${name} is on this device. It plays with no connection.`; break
    case 'update': v.said = `An update is ready: ${size} to download.`; v.get = `Update ${name} (${size})`; v.cancel = true; break
    case 'error': v.said = s.message; v.percent = percent; v.resume = !!s.plan; v.cancel = true; break
  }
  if (s.persisted === false && (s.state === 'kept' || s.state === 'downloading')) v.said += ' The browser may remove it when space runs low.'
  return v
}

interface El { hidden: boolean; textContent: string | null; setAttribute(n: string, v: string): void; style?: { setProperty(n: string, v: string): void } }
interface Key extends El { addEventListener(type: 'click', fn: () => void): void; disabled?: boolean }
export interface OfflineRoot { querySelector(sel: string): unknown }

/** Wires the section to a kept Place. Returns `dispose`. */
export function bindOffline(root: OfflineRoot, place: OfflineControl): () => void {
  const q = <T>(sel: string) => root.querySelector(sel) as T
  const meter = q<El>('.offline-meter'), fill = q<El>('.offline-fill'), said = q<El>('.offline-said'), used = q<El>('.offline-used')
  const get = q<Key>('.offline-get'), pause = q<Key>('.offline-pause'), resume = q<Key>('.offline-resume'), cancel = q<Key>('.offline-cancel'), clear = q<Key>('.offline-clear')
  const paint = (s: OfflineStatus) => {
    const v = offlineView(s, place.name)
    said.textContent = v.said
    used.textContent = v.used
    meter.hidden = v.percent === null
    meter.setAttribute('aria-valuenow', String(v.percent ?? 0))
    fill.style?.setProperty('--offline-done', `${v.percent ?? 0}%`)
    get.hidden = v.get === null
    if (v.get) get.textContent = v.get
    pause.hidden = !v.pause
    resume.hidden = !v.resume
    cancel.hidden = !v.cancel
    clear.hidden = !v.clear
  }
  get.addEventListener('click', () => void place.download())
  resume.addEventListener('click', () => void place.download())
  pause.addEventListener('click', () => place.pause())
  cancel.addEventListener('click', () => void place.cancel())
  clear.addEventListener('click', () => void place.clear())
  paint(place.snapshot)
  void place.refresh()
  return place.onChange(paint)
}
