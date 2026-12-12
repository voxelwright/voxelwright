/** Quick Radio Head-Unit Tuner (`#1383`): smoked-polycarbonate Hardware Craft deck
 *  for Desktop (hold/tap Q or N, wheel/arrows/,/.), Gamepad (D-pad Left + Right Stick),
 *  and Mobile touch (live-animated Radio waveform octagon tap/press-and-hold). */

import { actions, type InputDevice } from './actions.ts'
import type { GamepadRadioHooks } from './gamepad.ts'
import type { Input, Mode } from './input.ts'
import {
  applyHardwareBuild,
  HARDWARE_BUILD_EVENT, HARDWARE_BUILD_KEY,
  hardwareSwitchSound,
  loadHardwareBuild,
} from '../kit/src/core/hardware-theme.js'
import { CURATED_PLAYLISTS, type PlaylistItem, type ProviderId } from './sound/radio-providers.ts'
import { STATIONS, type Radio, type RadioState, type Station } from './sound/radio.ts'

export interface TunerStationItem {
  readonly id: string
  readonly source: 'fm' | 'youtube'
  readonly freq: string
  readonly name: string
  readonly subtitle: string
  readonly accent: string
  readonly svg: string
  readonly isCustom?: boolean
  readonly playlist?: PlaylistItem
}

export interface RadioOctagonBinding {
  readonly dispose: () => void
  readonly sync: (state?: RadioState | null, held?: boolean) => void
}

export interface QuickRadioTunerOptions {
  readonly input?: Pick<Input, 'push' | 'top' | 'setRadio'>
  readonly getRadio: () => Radio | null
  readonly ensureRadio?: () => Promise<Radio | null>
  readonly openFullPicker: (tab?: ProviderId) => void
  readonly isDriving: () => boolean
  readonly mount?: () => HTMLElement
  readonly getPointerLockTarget?: () => HTMLElement | null
  readonly playCue?: (kind: 'click' | 'toggle' | 'step') => void
}

export interface QuickRadioTuner {
  readonly element: HTMLDivElement
  readonly isOpen: () => boolean
  readonly isDriving: () => boolean
  readonly open: (mode?: 'hold-key' | 'pad-hold' | 'touch-open' | 'manual', opts?: { readonly keyCode?: string }) => void
  readonly close: (opts?: { readonly commit?: boolean; readonly restorePointerLock?: boolean }) => void
  readonly togglePower: () => Promise<void>
  readonly stepStation: (delta: number, opts?: { readonly wrap?: boolean; readonly highlightOnly?: boolean }) => Promise<void>
  readonly handleKeyDown: (code: string, e?: KeyboardEvent) => boolean
  readonly handleKeyUp: (code: string, e?: KeyboardEvent) => boolean
  readonly bindOctagon: (el: HTMLElement, opts?: { readonly compact?: boolean }) => RadioOctagonBinding
  readonly syncState: (state?: RadioState | null) => void
  readonly refreshLegends: () => void
  readonly refreshHardwareBuild: () => void
  readonly layoutDeck: () => void
  readonly gamepadHooks: () => GamepadRadioHooks
  readonly dispose: () => void
}

const HOLD_OPEN_MS = 210
const FM_BASE_ORDER = ['twinpeaks', 'baydrive', 'fillmore'] as const

const DEFAULT_PLAYLIST_ART: Record<string, { readonly badge: string; readonly accent: string; readonly sub: string }> = {
  twinpeaks: { badge: '91.3', accent: '#62A8FF', sub: 'FOG HORIZON · LO-FI & SYNTH' },
  baydrive: { badge: '104.7', accent: '#FF4F24', sub: 'SF NIGHT SYNTH · OUTRUN' },
  fillmore: { badge: '98.5', accent: '#F2B84B', sub: 'FILLMORE FUNK · SOUL GROOVE' },
  'yt-sf-night-synth': { badge: 'YT', accent: '#FF4F24', sub: 'SF NIGHT SYNTH · CURATED MIX' },
  'yt-sunset-coast': { badge: 'YT', accent: '#F59E0B', sub: 'PACIFIC GOLDEN HOUR · STREAM' },
  'yt-fillmore-funk': { badge: 'YT', accent: '#A855F7', sub: 'MIDNIGHT GROOVE · SESSION' },
}

/** Scrub generator/vendor strings if any metadata includes them. */
export function cleanReadoutText(raw: string | undefined | null): string {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  return s
    .replace(/\b(google\s*flow\s*music|google\s*ai|lyria\s*\d*|powered\s+by\s+[^\s,·]+)\b/gi, '')
    .replace(/\s*[·|-]\s*$/g, '')
    .replace(/^\s*[·|-]\s*/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function stationArtworkSvg(id: string, accent: string, freqLabel: string): string {
  const safeAccent = /^#[0-9a-f]{3,8}$/i.test(accent) ? accent : '#FF4F24'
  const lower = id.toLowerCase()
  if (lower.includes('twin') || lower.includes('91')) {
    return `<svg viewBox="0 0 80 56" width="80" height="56" aria-hidden="true">
      <defs>
        <linearGradient id="rt-g-tp" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#172845"/>
          <stop offset="65%" stop-color="#2c4870"/>
          <stop offset="100%" stop-color="#0e141e"/>
        </linearGradient>
      </defs>
      <rect width="80" height="56" rx="5" fill="url(#rt-g-tp)"/>
      <circle cx="58" cy="18" r="7" fill="#c7e2ff" opacity="0.72"/>
      <path d="M0 44 L18 25 L34 36 L52 19 L80 42 L80 56 L0 56 Z" fill="#101a2a"/>
      <path d="M51 19 L51 8 M48 11 L54 11" stroke="${safeAccent}" stroke-width="1.6" stroke-linecap="round"/>
      <path d="M0 39 Q22 33 44 38 T80 36" fill="none" stroke="rgba(220,236,255,0.42)" stroke-width="2.2"/>
    </svg>`
  }
  if (lower.includes('fillmore') || lower.includes('funk') || lower.includes('98')) {
    return `<svg viewBox="0 0 80 56" width="80" height="56" aria-hidden="true">
      <defs>
        <linearGradient id="rt-g-fm" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#2d1729"/>
          <stop offset="60%" stop-color="#622b18"/>
          <stop offset="100%" stop-color="#181214"/>
        </linearGradient>
      </defs>
      <rect width="80" height="56" rx="5" fill="url(#rt-g-fm)"/>
      <circle cx="40" cy="28" r="17" fill="#0d0e12" stroke="${safeAccent}" stroke-width="1.4" opacity="0.92"/>
      <circle cx="40" cy="28" r="11" fill="none" stroke="rgba(255,216,130,0.28)" stroke-width="1"/>
      <circle cx="40" cy="28" r="4.5" fill="${safeAccent}"/>
      <circle cx="40" cy="28" r="1.4" fill="#111"/>
      <rect x="6" y="42" width="16" height="4" rx="2" fill="rgba(255,220,160,0.4)"/>
    </svg>`
  }
  if (lower.startsWith('yt-') || freqLabel === 'YT') {
    return `<svg viewBox="0 0 80 56" width="80" height="56" aria-hidden="true">
      <defs>
        <linearGradient id="rt-g-yt" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#191625"/>
          <stop offset="55%" stop-color="#2f1c2e"/>
          <stop offset="100%" stop-color="#101218"/>
        </linearGradient>
      </defs>
      <rect width="80" height="56" rx="5" fill="url(#rt-g-yt)"/>
      <circle cx="58" cy="18" r="14" fill="${safeAccent}" opacity="0.22"/>
      <rect x="20" y="14" width="40" height="28" rx="7" fill="#14161c" stroke="${safeAccent}" stroke-width="1.5"/>
      <path d="M36 22 L48 28 L36 34 Z" fill="${safeAccent}"/>
    </svg>`
  }
  // Default / 104.7 Bay Drive FM: Golden Gate silhouette over dusk bay water.
  return `<svg viewBox="0 0 80 56" width="80" height="56" aria-hidden="true">
    <defs>
      <linearGradient id="rt-g-bd" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#1b2438"/>
        <stop offset="55%" stop-color="#5a312d"/>
        <stop offset="100%" stop-color="#141822"/>
      </linearGradient>
    </defs>
    <rect width="80" height="56" rx="5" fill="url(#rt-g-bd)"/>
    <circle cx="56" cy="22" r="9" fill="${safeAccent}" opacity="0.86"/>
    <path d="M22 14 L22 44 M50 18 L50 44" stroke="#e2522e" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M4 22 Q22 37 50 26 Q66 22 76 31" fill="none" stroke="#ff7a52" stroke-width="1.2"/>
    <rect x="0" y="37" width="80" height="4" fill="#181b24"/>
    <path d="M0 44 Q20 42 40 44 T80 43 L80 56 L0 56 Z" fill="#101824"/>
  </svg>`
}

export function orderedFmStations(state?: RadioState | null): readonly TunerStationItem[] {
  const sourceList: readonly Station[] = state?.stations?.length ? state.stations : STATIONS
  const fmCurated = new Map<string, PlaylistItem>()
  for (const p of CURATED_PLAYLISTS.fm ?? []) fmCurated.set(p.id, p)

  const byId = new Map<string, Station>()
  for (const st of sourceList) {
    if (st.id !== 'off') byId.set(st.id, st)
  }
  const result: TunerStationItem[] = []
  const seen = new Set<string>()
  const pushStation = (st: Station) => {
    if (seen.has(st.id) || st.id === 'off') return
    seen.add(st.id)
    const preset = DEFAULT_PLAYLIST_ART[st.id]
    const curated = fmCurated.get(st.id)
    const freq = st.freq || preset?.badge || 'FM'
    const accent = st.accent || preset?.accent || '#FF4F24'
    const sub = cleanReadoutText(st.subtitle || curated?.subtitle || preset?.sub || 'SAN FRANCISCO FM')
    result.push({
      id: st.id,
      source: 'fm',
      freq,
      name: st.name.toUpperCase(),
      subtitle: sub.toUpperCase(),
      accent,
      svg: stationArtworkSvg(st.id, accent, freq),
      playlist: curated ?? {
        id: st.id,
        provider: 'fm',
        name: st.name,
        subtitle: sub,
        uri: `fm:${st.id}`,
        accent,
        freq,
        mood: st.mood,
      },
    })
  }
  for (const id of FM_BASE_ORDER) {
    const st = byId.get(id)
    if (st) pushStation(st)
  }
  for (const st of sourceList) {
    if (st.id !== 'off') pushStation(st)
  }
  return result
}

export function orderedYoutubeItems(state?: RadioState | null): readonly TunerStationItem[] {
  const items: TunerStationItem[] = []
  const seen = new Set<string>()
  const playlists: readonly PlaylistItem[] = [
    ...(CURATED_PLAYLISTS.youtube ?? []),
    ...(state?.providers?.youtube?.playlists ?? []),
  ]
  for (const p of playlists) {
    if (seen.has(p.id)) continue
    seen.add(p.id)
    const preset = DEFAULT_PLAYLIST_ART[p.id]
    const accent = p.accent || preset?.accent || '#FF4F24'
    const cleanTitle = cleanReadoutText(p.name || p.id).toUpperCase()
    const cleanSub = cleanReadoutText(p.subtitle || preset?.sub || 'YOUTUBE PLAYLIST').toUpperCase()
    items.push({
      id: p.id,
      source: 'youtube',
      freq: 'YT',
      name: cleanTitle,
      subtitle: cleanSub,
      accent,
      svg: stationArtworkSvg(p.id, accent, 'YT'),
      playlist: p,
    })
  }
  return items
}

/** Radio's waveform, the one markup for it: three bars at the desk, all five on a touch lens (play-hud's STYLE, #1333). */
export const RADIO_WAVE = '<span class="hud-ic rt-wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>'

export function createRadioWaveMarkup(label = 'Radio'): string {
  return `${RADIO_WAVE}<span class="rt-oct-lbl">${label}</span>`
}

export function syncRadioOctagonState(el: HTMLElement, state?: RadioState | null, held = false): void {
  const active = !!state?.playing
  el.classList.toggle('is-radio-on', active)
  el.classList.toggle('is-radio-held', held)
  el.setAttribute('aria-pressed', active ? 'true' : 'false')
}

let assetsInjected = false
function ensureTunerAssets(): void {
  if (assetsInjected || typeof document === 'undefined' || typeof document.createElement !== 'function') return
  assetsInjected = true
  try {
    const hasKitCss = Array.from(document.querySelectorAll('link[rel="stylesheet"]')).some((l) =>
      (l.getAttribute('href') || '').includes('voxelmorphism.css'),
    )
    if (!hasKitCss) {
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = new URL('../kit/voxelmorphism.css', import.meta.url).href
      document.head?.appendChild(link)
    }
  } catch { /* ignore headless fallback */ }

  if (typeof document.getElementById === 'function' && !document.getElementById('vw-radio-tuner-style')) {
    const style = document.createElement('style')
    style.id = 'vw-radio-tuner-style'
    style.textContent = `
[data-panel="radio-tuner"] {
  --rt-light: var(--vx-craft-light, #FF4726);
  --rt-emerald: #2EE578;
  --rt-ink: var(--vx-craft-ink, #f4f6fa);
  --rt-cap-ink: var(--vx-craft-cap-ink, #f4f6fa);
  --rt-muted: rgba(212, 220, 232, 0.72);
  position: fixed;
  z-index: 28;
  left: 50%;
  top: max(12px, calc(var(--safe-t, 0px) + 10px));
  transform: translate3d(-50%, 0, 0) scale(var(--rt-scale, 1));
  transform-origin: top center;
  width: min(612px, calc(100vw - 24px));
  box-sizing: border-box;
  padding: 10px 12px 9px;
  border-radius: 15px;
  background-color: rgba(16, 20, 27, 0.84);
  -webkit-backdrop-filter: blur(18px) saturate(1.28);
  backdrop-filter: blur(18px) saturate(1.28);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-top-color: rgba(255, 255, 255, 0.22);
  border-bottom-color: rgba(0, 0, 0, 0.6);
  box-shadow:
    inset 0 1px 0 var(--vx-craft-bevel, rgba(255, 255, 255, 0.14)),
    inset 0 -2px 0 rgba(0, 0, 0, 0.45),
    0 18px 42px rgba(0, 0, 0, 0.56);
  color: var(--rt-ink);
  font-family: 'Space Grotesk', system-ui, -apple-system, sans-serif;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
  overflow: hidden;
  transition: opacity 110ms cubic-bezier(0.22, 1, 0.36, 1);
}
[data-panel="radio-tuner"]::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: var(--vx-craft-case, transparent);
  opacity: 0.28;
  pointer-events: none;
  z-index: 0;
}
[data-panel="radio-tuner"][data-vx-enclosure="smoke-poly"]::before,
[data-panel="radio-tuner"][data-vx-enclosure="jade-poly"]::before,
[data-panel="radio-tuner"][data-vx-enclosure="purple-poly"]::before {
  opacity: 0.56;
}
[data-panel="radio-tuner"][data-vx-enclosure="glazed-ceramic"] {
  background-color: rgba(236, 233, 224, 0.86);
}
[data-panel="radio-tuner"][data-vx-enclosure="glazed-ceramic"]::before {
  opacity: 0.48;
}
[data-panel="radio-tuner"] > .rt-row,
[data-panel="radio-tuner"] > .rt-lower {
  position: relative;
  z-index: 1;
}
[data-panel="radio-tuner"][hidden] {
  display: none !important;
}
html.first [data-panel="radio-tuner"],
html.workbench [data-panel="radio-tuner"] {
  display: none !important;
}
html:has([data-panel="radio-tuner"]:not([hidden])) [data-panel="radio-toast"] {
  display: none !important;
}
[data-panel="radio-tuner"].is-closing {
  opacity: 0;
  transform: translate3d(-50%, -8px, 0) scale(calc(var(--rt-scale, 1) * 0.985));
}
[data-panel="radio-tuner"] * {
  box-sizing: border-box;
}
.rt-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: stretch;
  gap: 8px;
  min-width: 0;
}
.rt-sources {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 96px;
}
.rt-key {
  position: relative;
  appearance: none;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-bottom-color: rgba(0, 0, 0, 0.65);
  border-radius: 9px;
  background: var(--vx-craft-cap, linear-gradient(180deg, #2a2f3a, #191d24));
  color: var(--rt-cap-ink);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: inherit;
  font-weight: 600;
  letter-spacing: 0.06em;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.14),
    inset 0 -2px 0 rgba(0, 0, 0, 0.42),
    0 3px 6px rgba(0, 0, 0, 0.35);
  transition: transform 80ms ease, border-color 110ms ease, box-shadow 110ms ease;
}
.rt-key:active {
  transform: translateY(1px);
}
.rt-key.is-pad-focus {
  outline: 2px solid var(--rt-light);
  outline-offset: 2px;
}
.rt-src-btn {
  flex: 1 1 0;
  min-height: 33px;
  padding: 5px 10px 5px 10px;
  justify-content: flex-start;
  gap: 8px;
  font-size: 11px;
}
.rt-src-btn .rt-led-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex: 0 0 auto;
  background: #101318;
  border: 1px solid rgba(0, 0, 0, 0.75);
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.9), 0 1px 0 rgba(255, 255, 255, 0.1);
}
.rt-src-btn.is-active .rt-led-dot {
  background: var(--rt-light);
  box-shadow: 0 0 8px var(--rt-light), inset 0 1px 1px rgba(255, 255, 255, 0.5);
}
.rt-src-btn.is-active {
  border-color: color-mix(in srgb, var(--rt-light) 55%, rgba(255, 255, 255, 0.16));
}
.rt-kbd {
  position: absolute;
  top: 4px;
  left: 6px;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 9px;
  line-height: 1;
  font-weight: 700;
  color: color-mix(in srgb, var(--rt-cap-ink, #ecf0f6) 62%, transparent);
  letter-spacing: 0.02em;
  pointer-events: none;
}
.rt-src-btn .rt-kbd {
  left: auto;
  right: 6px;
  top: 4px;
}
[data-panel="radio-tuner"].is-mobile .rt-kbd,
[data-panel="radio-tuner"].is-mobile .rt-step-btn .rt-kbd {
  display: none !important;
}
.rt-carousel {
  display: grid;
  grid-template-columns: 30px minmax(0, 1fr) 30px;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
  padding: 4px;
  border-radius: 11px;
  background: rgba(10, 13, 18, 0.72);
  border: 1px solid rgba(0, 0, 0, 0.55);
  box-shadow: inset 0 2px 5px rgba(0, 0, 0, 0.55), 0 1px 0 rgba(255, 255, 255, 0.08);
}
.rt-step-btn {
  min-width: 30px;
  min-height: 64px;
  padding: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--rt-cap-ink);
}
.rt-step-btn .rt-kbd {
  top: 4px;
  left: 50%;
  transform: translateX(-50%);
}
.rt-stage {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  min-width: 0;
}
.rt-tile {
  position: relative;
  appearance: none;
  min-width: 0;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  background: rgba(13, 16, 22, 0.86);
  color: #F4F1EA;
  padding: 4px 4px 8px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  cursor: pointer;
  overflow: hidden;
  transition: opacity 110ms ease, border-color 110ms ease, transform 110ms ease, box-shadow 110ms ease;
}
.rt-tile.is-side {
  opacity: 0.72;
  transform: scale(0.96);
}
.rt-tile.is-center {
  opacity: 1;
  border-color: var(--rt-light);
  box-shadow: 0 0 14px color-mix(in srgb, var(--rt-light) 34%, transparent), inset 0 1px 0 rgba(255, 255, 255, 0.16);
}
.rt-tile-art {
  width: 100%;
  aspect-ratio: 10 / 7;
  border-radius: 5px;
  overflow: hidden;
  background: #0c0f14;
  display: flex;
  align-items: center;
  justify-content: center;
}
.rt-tile-art svg {
  width: 100%;
  height: 100%;
  display: block;
}
.rt-tile-label {
  width: 100%;
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 4px;
  font-size: 10px;
  line-height: 1.1;
  color: #F4F1EA;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rt-tile-freq {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 9.5px;
  font-weight: 700;
  color: color-mix(in srgb, var(--vx-craft-led, #FF4726) 48%, #F4F1EA);
}
.rt-tile-name {
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: #F4F1EA;
}
.rt-tile-led {
  position: absolute;
  left: 20%;
  right: 20%;
  bottom: 3px;
  height: 3px;
  border-radius: 999px;
  background: #12161d;
  box-shadow: inset 0 1px 1px rgba(0, 0, 0, 0.85);
}
.rt-tile.is-center .rt-tile-led {
  background: var(--rt-light);
  box-shadow: 0 0 8px var(--rt-light);
}
.rt-power-col {
  display: flex;
  align-items: stretch;
}
.rt-power-key {
  min-width: 82px;
  padding: 10px 10px 12px;
  flex-direction: column;
  gap: 4px;
}
.rt-power-glyph {
  font-size: 17px;
  line-height: 1;
  color: var(--rt-cap-ink);
}
.rt-power-label {
  font-size: 10.5px;
  letter-spacing: 0.1em;
  font-weight: 700;
  color: var(--rt-cap-ink);
}
.rt-power-led {
  width: 34px;
  height: 4px;
  margin-top: 2px;
  border-radius: 999px;
  background: #101319;
  border: 1px solid rgba(0, 0, 0, 0.8);
  box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.9), 0 1px 0 rgba(255, 255, 255, 0.1);
}
.rt-power-key.is-on .rt-power-led {
  background: var(--rt-emerald);
  border-color: rgba(46, 229, 120, 0.75);
  box-shadow: 0 0 10px rgba(46, 229, 120, 0.85), inset 0 1px 0 rgba(255, 255, 255, 0.65);
}
.rt-lower {
  margin-top: 8px;
  padding: 7px 10px 6px;
  border-radius: 10px;
  background: rgba(11, 14, 19, 0.88);
  border: 1px solid rgba(0, 0, 0, 0.6);
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, 0.58), 0 1px 0 rgba(255, 255, 255, 0.08);
  color: #f4f6fa;
}
.rt-scrubber {
  position: relative;
  height: 14px;
  border-radius: 999px;
  background: rgba(8, 10, 14, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.08);
  box-shadow: inset 0 2px 4px rgba(0, 0, 0, 0.85);
  cursor: ew-resize;
  overflow: visible;
}
.rt-ticks {
  position: absolute;
  inset: 3px 8px;
  background: repeating-linear-gradient(
    90deg,
    rgba(218, 226, 238, 0.24) 0 1px,
    transparent 1px 7px
  );
  pointer-events: none;
}
.rt-pip {
  position: absolute;
  top: -2px;
  bottom: -2px;
  width: 4px;
  left: 50%;
  transform: translateX(-50%);
  border-radius: 999px;
  background: var(--rt-light);
  box-shadow: 0 0 9px var(--rt-light);
  pointer-events: none;
  transition: left 110ms cubic-bezier(0.22, 1, 0.36, 1);
}
.rt-oled {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 2px;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
}
.rt-oled-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #f4f6fa;
}
.rt-oled-sub {
  font-size: 9.5px;
  letter-spacing: 0.09em;
  color: var(--rt-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
[data-panel="radio-tuner"].is-mobile {
  padding: 6px 7px 6px;
  border-radius: 13px;
}
[data-panel="radio-tuner"].is-mobile .rt-row {
  gap: 5px;
}
[data-panel="radio-tuner"].is-mobile .rt-sources {
  min-width: 50px;
  gap: 4px;
}
[data-panel="radio-tuner"].is-mobile .rt-src-btn {
  min-height: 28px;
  padding: 4px 6px;
  gap: 5px;
  font-size: 10px;
}
[data-panel="radio-tuner"].is-mobile .rt-step-btn {
  min-width: 20px;
  min-height: 52px;
}
[data-panel="radio-tuner"].is-mobile .rt-carousel {
  grid-template-columns: 20px minmax(0, 1fr) 20px;
  gap: 3px;
  padding: 3px;
}
[data-panel="radio-tuner"].is-mobile .rt-stage {
  gap: 3px;
}
[data-panel="radio-tuner"].is-mobile .rt-tile {
  padding: 3px 2px 5px;
}
[data-panel="radio-tuner"].is-mobile .rt-power-key {
  min-width: 56px;
  padding: 7px 5px 8px;
}
[data-panel="radio-tuner"].is-mobile .rt-power-led {
  width: 24px;
}
[data-panel="radio-tuner"].is-mobile .rt-lower {
  margin-top: 5px;
  padding: 4px 8px;
}
[data-panel="radio-tuner"].is-landscape {
  padding: 4px 7px;
  border-radius: 12px;
}
[data-panel="radio-tuner"].is-landscape .rt-sources {
  gap: 3px;
}
[data-panel="radio-tuner"].is-landscape .rt-carousel {
  padding: 2px;
}
[data-panel="radio-tuner"].is-landscape .rt-tile {
  padding: 2px 2px 4px;
  gap: 2px;
}
[data-panel="radio-tuner"].is-landscape .rt-tile-art {
  aspect-ratio: 16 / 9;
  max-height: 24px;
}
[data-panel="radio-tuner"].is-landscape .rt-tile-label {
  font-size: 9px;
}
[data-panel="radio-tuner"].is-landscape .rt-step-btn {
  min-height: 38px;
}
[data-panel="radio-tuner"].is-landscape .rt-src-btn {
  min-height: 20px;
  padding: 2px 5px;
}
[data-panel="radio-tuner"].is-landscape .rt-power-key {
  padding: 3px 5px 4px;
  gap: 1px;
}
[data-panel="radio-tuner"].is-landscape .rt-power-glyph {
  font-size: 14px;
}
[data-panel="radio-tuner"].is-landscape .rt-power-label {
  font-size: 9.5px;
}
[data-panel="radio-tuner"].is-landscape .rt-lower {
  margin-top: 2px;
  padding: 2px 7px;
}
[data-panel="radio-tuner"].is-landscape .rt-scrubber {
  height: 7px;
}
[data-panel="radio-tuner"].is-landscape .rt-oled {
  margin-top: 1px;
  gap: 0;
}
[data-panel="radio-tuner"].is-landscape .rt-oled-title {
  font-size: 10px;
  line-height: 1.15;
}
[data-panel="radio-tuner"].is-landscape .rt-oled-sub {
  font-size: 8.5px;
  line-height: 1.15;
}

/* Mobile live waveform octagon trigger (.rt-wave inside .drive-util [data-act="radio"] and [data-panel="radio-trigger"] .rt-trig) */
.rt-wave {
  display: inline-flex;
  align-items: flex-end;
  justify-content: center;
  gap: 2.5px;
  width: 16px;
  height: 13px;
  flex: 0 0 auto;
}
.rt-wave i {
  display: block;
  width: 2.5px;
  border-radius: 99px;
  background: currentColor;
  height: 4px;
  transition: height 120ms ease, background-color 120ms ease;
}
.rt-wave i:nth-child(1) { height: 5px; }
.rt-wave i:nth-child(2) { height: 11px; }
.rt-wave i:nth-child(3) { height: 7px; }
.rt-wave i:nth-child(n+4) { display: none; }
.is-radio-on .rt-wave i {
  background: #2EE578;
  animation: rt-wave-pulse 780ms ease-in-out infinite alternate;
}
.is-radio-on .rt-wave i:nth-child(2) { animation-delay: 140ms; }
.is-radio-on .rt-wave i:nth-child(3) { animation-delay: 280ms; }
.is-radio-held {
  --vx-face: rgba(255, 79, 36, 0.28) !important;
  --vx-rim-hi: #FF4F24 !important;
  border-color: #FF4F24 !important;
  background: rgba(255, 79, 36, 0.24) !important;
  color: #fff2ed !important;
  box-shadow: 0 0 14px rgba(255, 79, 36, 0.65), inset 0 1px 0 rgba(255, 210, 195, 0.45) !important;
}
.is-radio-held .rt-wave i {
  background: #FF4F24 !important;
}
@media (pointer: coarse) {
  .is-radio-held:has(> .hud-lens) {
    --lens-accent: rgba(255, 79, 36, 0.56);
    --lens-accent-on: rgba(255, 79, 36, 0.68);
    --lens-glass: rgba(255, 79, 36, 0.32);
    --lens-rim: rgba(255, 196, 176, 0.85);
    --lens-rim-lo: rgba(255, 79, 36, 0.55);
    border-color: transparent !important;
    background: transparent !important;
    box-shadow: none !important;
    filter: drop-shadow(0 0 7px rgba(255, 79, 36, 0.55));
  }
}
@media (pointer: coarse), (hover: none) {
  .drive-util [data-act="radio"] .rt-oct-lbl {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
}
@keyframes rt-wave-pulse {
  from { transform: scaleY(0.45); }
  to { transform: scaleY(1.05); }
}
`
    document.head.appendChild(style)
  }
}

export function createQuickRadioTuner(options: QuickRadioTunerOptions): QuickRadioTuner {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    const noopHook: GamepadRadioHooks = {
      tap: () => {}, doubleTap: () => {}, holdOpen: () => {}, steer: () => {}, confirm: () => {}, holdRelease: () => {}, swipe: () => {},
    }
    return {
      element: null as unknown as HTMLDivElement,
      isOpen: () => false,
      isDriving: () => options.isDriving(),
      open: () => {},
      close: () => {},
      togglePower: async () => {},
      stepStation: async () => {},
      handleKeyDown: () => false,
      handleKeyUp: () => false,
      bindOctagon: () => ({ dispose: () => {}, sync: () => {} }),
      syncState: () => {},
      refreshLegends: () => {},
      refreshHardwareBuild: () => {},
      layoutDeck: () => {},
      gamepadHooks: () => noopHook,
      dispose: () => {},
    }
  }
  ensureTunerAssets()

  const root = document.createElement('div')
  root.className = 'rt-deck'
  root.setAttribute('data-panel', 'radio-tuner')
  root.setAttribute('data-vx-surface', 'hardware')
  root.setAttribute('data-vx-hw', 'panel')
  root.setAttribute('data-vx-depth', '1')
  root.setAttribute('data-vx-gpu-ready', '')
  root.setAttribute('role', 'region')
  root.setAttribute('aria-label', 'Quick Radio Tuner')
  root.hidden = true

  root.innerHTML = `
    <div class="rt-row">
      <div class="rt-sources">
        <button type="button" data-vx-hw="keycap" class="rt-key rt-src-btn" data-rt-source="fm" aria-pressed="true">
          <span class="rt-led-dot" data-vx-hw="pinhole-led" aria-hidden="true"></span>
          <span class="rt-src-lbl">FM</span>
          <span class="rt-kbd" data-rt-kbd="fm">↑</span>
        </button>
        <button type="button" data-vx-hw="keycap" class="rt-key rt-src-btn" data-rt-source="youtube" aria-pressed="false">
          <span class="rt-led-dot" data-vx-hw="pinhole-led" aria-hidden="true"></span>
          <span class="rt-src-lbl" data-rt-yt-lbl>YOUTUBE</span>
          <span class="rt-kbd" data-rt-kbd="youtube">↓</span>
        </button>
      </div>
      <div class="rt-carousel">
        <button type="button" data-vx-hw="keycap" class="rt-key rt-step-btn" data-rt-step="-1" aria-label="Previous station">
          <span class="rt-kbd" data-rt-kbd="prev">,</span>
          <span aria-hidden="true">&lt;</span>
        </button>
        <div class="rt-stage" data-rt-stage></div>
        <button type="button" data-vx-hw="keycap" class="rt-key rt-step-btn" data-rt-step="1" aria-label="Next station">
          <span class="rt-kbd" data-rt-kbd="next">.</span>
          <span aria-hidden="true">&gt;</span>
        </button>
      </div>
      <div class="rt-power-col">
        <button type="button" data-vx-hw="keycap" class="rt-key rt-power-key" data-rt-power aria-pressed="false" aria-label="Toggle Radio Power">
          <span class="rt-kbd" data-rt-kbd="power">Q</span>
          <span class="rt-power-glyph" aria-hidden="true">⏻</span>
          <span class="rt-power-label">RADIO</span>
          <span class="rt-power-led" aria-hidden="true"></span>
        </button>
      </div>
    </div>
    <div class="rt-lower">
      <div class="rt-scrubber" data-rt-scrubber role="slider" aria-label="Station frequency" aria-valuemin="0" aria-valuemax="2" aria-valuenow="1" tabindex="0">
        <div class="rt-ticks" aria-hidden="true"></div>
        <div class="rt-pip" data-rt-pip aria-hidden="true"></div>
      </div>
      <div class="rt-oled">
        <div class="rt-oled-title" data-rt-oled-title>104.7 · BAY DRIVE FM</div>
        <div class="rt-oled-sub" data-rt-oled-sub>SF NIGHT SYNTH · OUTRUN</div>
      </div>
    </div>
  `

  const fmBtn = root.querySelector<HTMLButtonElement>('[data-rt-source="fm"]')!
  const ytBtn = root.querySelector<HTMLButtonElement>('[data-rt-source="youtube"]')!
  const ytLbl = root.querySelector<HTMLElement>('[data-rt-yt-lbl]')!
  const prevBtn = root.querySelector<HTMLButtonElement>('[data-rt-step="-1"]')!
  const nextBtn = root.querySelector<HTMLButtonElement>('[data-rt-step="1"]')!
  const powerBtn = root.querySelector<HTMLButtonElement>('[data-rt-power]')!
  const stageEl = root.querySelector<HTMLDivElement>('[data-rt-stage]')!
  const scrubberEl = root.querySelector<HTMLDivElement>('[data-rt-scrubber]')!
  const pipEl = root.querySelector<HTMLDivElement>('[data-rt-pip]')!
  const oledTitleEl = root.querySelector<HTMLDivElement>('[data-rt-oled-title]')!
  const oledSubEl = root.querySelector<HTMLDivElement>('[data-rt-oled-sub]')!
  const powerKbdEl = root.querySelector<HTMLElement>('[data-rt-kbd="power"]')!
  const prevKbdEl = root.querySelector<HTMLElement>('[data-rt-kbd="prev"]')!
  const nextKbdEl = root.querySelector<HTMLElement>('[data-rt-kbd="next"]')!

  let openState = false
  let openMode: 'hold-key' | 'pad-hold' | 'touch-open' | 'manual' = 'manual'
  let holdKeyCode: string | null = null
  let currentSource: 'fm' | 'youtube' = 'fm'
  let highlightIndex = 1 // defaults to center 104.7 Bay Drive FM
  let lastFmStationId = 'baydrive'
  let lastYtPlaylistId = 'yt-sf-night-synth'
  let lastState: RadioState | null = null
  let padFocus: 'station' | 'power' | 'source' = 'station'
  let padStickXAccum = 0
  let padStickYCooldown = 0
  let padConfirmedInsideHold = false
  let popInputModeFn: (() => void) | null = null
  let unlockedFromPointerLock: HTMLElement | null = null
  let ignoringPointerUnlockCancel = false
  let pendingKeyPress: { readonly code: string; readonly timer: number; held: boolean; readonly isDriveKey: boolean } | null = null
  let closeTimer: number | null = null
  const boundOctagons = new Set<{ el: HTMLElement; sync: (st: RadioState | null, held?: boolean) => void; compact?: boolean }>()

  const getActiveRadio = (): Radio | null => options.getRadio()
  const runWithRadio = (fn: (radio: Radio) => Promise<void> | void): Promise<void> => {
    const existing = getActiveRadio()
    if (existing) {
      const r = fn(existing)
      return r ? r : Promise.resolve()
    }
    if (!options.ensureRadio) return Promise.resolve()
    return options.ensureRadio().then((r) => (r ? fn(r) : undefined))
  }
  const ensureActiveRadio = async (): Promise<Radio | null> => {
    const existing = getActiveRadio()
    if (existing) return existing
    return options.ensureRadio ? await options.ensureRadio() : null
  }

  const isOctagonVisible = (el: HTMLElement): boolean => {
    if (!el.isConnected || el.hidden || el.closest('[hidden]')) return false
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false
    const r = el.getBoundingClientRect()
    return r.width > 2 && r.height > 2
  }

  const isCompactMobile = (): boolean => {
    const coarse = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(hover: none)').matches
      : false
    const w = typeof window !== 'undefined' ? window.innerWidth : 1280
    return coarse || w <= 900 || boundHasCompact()
  }

  const boundHasCompact = (): boolean => {
    for (const entry of boundOctagons) {
      if (entry.compact && isOctagonVisible(entry.el)) return true
    }
    return false
  }

  const getItems = (source: 'fm' | 'youtube' = currentSource): readonly TunerStationItem[] => {
    return source === 'youtube' ? orderedYoutubeItems(lastState) : orderedFmStations(lastState)
  }

  const findCurrentIndex = (items: readonly TunerStationItem[], st: RadioState | null, source: 'fm' | 'youtube'): number => {
    if (items.length === 0) return 0
    const targetId = source === 'youtube'
      ? (st?.provider === 'youtube' && st.playlist?.id ? st.playlist.id : lastYtPlaylistId)
      : (st?.station?.id && st.station.id !== 'off' ? st.station.id : (st?.lastStation?.id ?? lastFmStationId))
    const idx = items.findIndex((it) => it.id === targetId || it.playlist?.id === targetId)
    if (idx >= 0) return idx
    return Math.min(1, items.length - 1)
  }

  const mountIntoHost = () => {
    const desired = options.mount?.() ?? document.body
    if (root.parentElement !== desired) desired.appendChild(root)
  }

  const refreshHardwareBuild = (): void => {
    applyHardwareBuild(root, loadHardwareBuild())
  }

  const refreshLegends = (): void => {
    const mobile = isCompactMobile()
    const w = typeof window !== 'undefined' ? window.innerWidth : 1280
    const h = typeof window !== 'undefined' ? window.innerHeight : 720
    root.classList.toggle('is-mobile', mobile)
    root.classList.toggle('is-landscape', mobile && w > h && h <= 520)
    ytLbl.textContent = mobile ? 'YT' : 'YOUTUBE'
    const driving = options.isDriving()
    const kb: InputDevice = 'keyboard'
    powerKbdEl.textContent = actions.glyph(driving ? 'radio' : 'radioNext', kb) || (driving ? 'Q' : 'N')
    prevKbdEl.textContent = actions.glyph('radioPrevTrack', kb) || ','
    nextKbdEl.textContent = actions.glyph('radioNextTrack', kb) || '.'
  }

  const renderDeck = (): void => {
    refreshLegends()
    const items = getItems(currentSource)
    const count = items.length
    if (count > 0) highlightIndex = ((highlightIndex % count) + count) % count
    else highlightIndex = 0

    fmBtn.classList.toggle('is-active', currentSource === 'fm')
    fmBtn.setAttribute('aria-pressed', currentSource === 'fm' ? 'true' : 'false')
    ytBtn.classList.toggle('is-active', currentSource === 'youtube')
    ytBtn.setAttribute('aria-pressed', currentSource === 'youtube' ? 'true' : 'false')

    const powered = !!lastState?.playing
    powerBtn.classList.toggle('is-on', powered)
    powerBtn.setAttribute('aria-pressed', powered ? 'true' : 'false')
    powerBtn.classList.toggle('is-pad-focus', openMode === 'pad-hold' && padFocus === 'power')
    fmBtn.classList.toggle('is-pad-focus', openMode === 'pad-hold' && padFocus === 'source' && currentSource === 'fm')
    ytBtn.classList.toggle('is-pad-focus', openMode === 'pad-hold' && padFocus === 'source' && currentSource === 'youtube')

    stageEl.innerHTML = ''
    if (count > 0) {
      const indices = count === 1
        ? [0]
        : count === 2
          ? [(highlightIndex + 1) % 2, highlightIndex]
          : [((highlightIndex - 1) + count) % count, highlightIndex, (highlightIndex + 1) % count]
      for (let slot = 0; slot < indices.length; slot++) {
        const idx = indices[slot]
        const item = items[idx]
        const isCenter = idx === highlightIndex
        const card = document.createElement('button')
        card.type = 'button'
        card.className = `rt-tile ${isCenter ? 'is-center' : 'is-side'}`
        card.setAttribute('data-rt-tile', String(idx))
        card.setAttribute('data-rt-id', item.id)
        card.setAttribute('aria-pressed', isCenter ? 'true' : 'false')
        card.innerHTML = `
          <div class="rt-tile-art">${item.svg}</div>
          <div class="rt-tile-label">
            <span class="rt-tile-freq">${item.freq}</span>
            <span class="rt-tile-name">${item.name}</span>
          </div>
          <div class="rt-tile-led" aria-hidden="true"></div>
        `
        card.addEventListener('pointerdown', (e) => {
          e.stopPropagation()
        })
        card.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          highlightIndex = idx
          padFocus = 'station'
          padConfirmedInsideHold = true
          void commitHighlighted(true)
        })
        stageEl.appendChild(card)
      }
    }

    // Scrubber pip + ARIA
    scrubberEl.setAttribute('aria-valuemax', String(Math.max(0, count - 1)))
    scrubberEl.setAttribute('aria-valuenow', String(highlightIndex))
    const pct = count <= 1 ? 50 : 8 + (highlightIndex / (count - 1)) * 84
    pipEl.style.left = `${pct.toFixed(1)}%`

    // Clean 2-line OLED readout (never expose generator/model credits)
    const centerItem = items[highlightIndex]
    if (!powered && !openState) {
      oledTitleEl.textContent = 'STANDBY · OFF'
      oledSubEl.textContent = 'TAP TO POWER RADIO'
    } else if (!centerItem) {
      oledTitleEl.textContent = powered ? 'RADIO · ON' : 'STANDBY · OFF'
      oledSubEl.textContent = 'NO STATION SELECTED'
    } else {
      const liveMatch = powered
        && ((centerItem.source === 'fm' && lastState?.provider !== 'youtube' && lastState?.station?.id === centerItem.id)
          || (centerItem.source === 'youtube' && lastState?.provider === 'youtube' && lastState?.playlist?.id === centerItem.id))
      const liveTrack = liveMatch ? cleanReadoutText(lastState?.track?.title) : ''
      const liveArtist = liveMatch ? cleanReadoutText(lastState?.track?.artist) : ''
      oledTitleEl.textContent = `${centerItem.freq} · ${centerItem.name}`
      if (!powered) {
        oledSubEl.textContent = `OFF · ${centerItem.subtitle}`
      } else if (liveTrack) {
        oledSubEl.textContent = (liveArtist ? `${liveTrack} · ${liveArtist}` : liveTrack).toUpperCase()
      } else {
        oledSubEl.textContent = centerItem.subtitle
      }
    }
  }

  const commitItem = (item: TunerStationItem | undefined, closeAfter = false): Promise<void> => {
    if (!item) return Promise.resolve()
    return runWithRadio((radio) => {
      options.playCue?.('click')
      if (item.source === 'youtube') {
        lastYtPlaylistId = item.id
        if (item.playlist) {
          return radio.selectPlaylist(item.playlist).then(() => {
            syncState(radio.state)
            if (closeAfter && openState && openMode === 'touch-open') close({ commit: false })
          })
        }
      } else {
        lastFmStationId = item.id
        if (radio.state.provider === 'youtube' && item.playlist) {
          return radio.selectPlaylist(item.playlist).then(() => {
            syncState(radio.state)
            if (closeAfter && openState && openMode === 'touch-open') close({ commit: false })
          })
        }
        radio.tune(item.id)
      }
      syncState(radio.state)
      if (closeAfter && openState && openMode === 'touch-open') {
        close({ commit: false })
      }
    })
  }

  const commitHighlighted = (closeIfTouch = false): Promise<void> => {
    const item = getItems(currentSource)[highlightIndex]
    return commitItem(item, closeIfTouch)
  }

  const togglePower = (): Promise<void> => {
    return runWithRadio((radio) => {
      options.playCue?.('toggle')
      const wasActive = radio.state.playing
      if (wasActive) {
        if (radio.state.provider === 'youtube' && radio.state.playlist?.id) {
          lastYtPlaylistId = radio.state.playlist.id
        } else if (radio.state.station?.id && radio.state.station.id !== 'off') {
          lastFmStationId = radio.state.station.id
        }
        return radio.togglePlay().then(() => syncState(radio.state))
      }
      if (currentSource === 'youtube') {
        const items = getItems('youtube')
        const item = items[highlightIndex] ?? items.find((it) => it.id === lastYtPlaylistId) ?? items[0]
        if (item?.playlist) return radio.selectPlaylist(item.playlist).then(() => syncState(radio.state))
      } else if (radio.state.station?.id === 'off' || !radio.state.station?.id) {
        radio.tune(lastFmStationId || 'baydrive')
      } else {
        return radio.togglePlay().then(() => syncState(radio.state))
      }
      syncState(radio.state)
    })
  }

  const stepStation = (delta: number, opts?: { readonly wrap?: boolean; readonly highlightOnly?: boolean }): Promise<void> => {
    const items = getItems(currentSource)
    if (items.length === 0) return Promise.resolve()
    const dir = delta >= 0 ? 1 : -1
    const base = openState ? highlightIndex : findCurrentIndex(items, lastState, currentSource)
    const nextIdx = opts?.wrap === false
      ? Math.max(0, Math.min(items.length - 1, base + dir))
      : ((base + dir) % items.length + items.length) % items.length
    highlightIndex = nextIdx
    options.playCue?.('step')
    if (opts?.highlightOnly) {
      renderDeck()
      return Promise.resolve()
    }
    return commitItem(items[nextIdx], false)
  }

  const switchSource = (source: 'fm' | 'youtube', autoCommit = true): Promise<void> => {
    if (currentSource === source) return Promise.resolve()
    currentSource = source
    const items = getItems(source)
    highlightIndex = findCurrentIndex(items, lastState, source)
    padFocus = 'station'
    options.playCue?.('click')
    renderDeck()
    if (autoCommit && items[highlightIndex]) {
      return commitItem(items[highlightIndex], false)
    }
    return Promise.resolve()
  }

  const layoutDeck = (): void => {
    if (root.hidden || typeof window === 'undefined') return
    const vw = window.innerWidth || 1280
    const vh = window.innerHeight || 720
    const mobile = isCompactMobile()
    const landscapeMobile = mobile && vw > vh && vh <= 520
    const portraitMobile = mobile && vw <= vh

    root.style.setProperty('--rt-scale', '1')
    root.style.maxWidth = ''

    const leftSelectors = '#minimap, .police-hud .ph-health, .police-hud .ph-wanted, [data-panel="drive-hud"], #where'
    const rightSelectors = '#realm .held, .drive-util, .drive-util .vx-button, [data-panel="phone-trigger"], [data-panel="radio-trigger"], #realm .fold'

    const measureBoxes = (sel: string): DOMRect[] => {
      const out: DOMRect[] = []
      document.querySelectorAll<HTMLElement>(sel).forEach((el) => {
        if (el.hidden || el.closest('[hidden]')) return
        const cs = getComputedStyle(el)
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return
        const r = el.getBoundingClientRect()
        if (r.width > 2 && r.height > 2) out.push(r)
      })
      return out
    }

    if (landscapeMobile) {
      const leftBoxes = measureBoxes(leftSelectors).filter((r) => r.left < vw * 0.52 && r.top < vh * 0.55)
      const rightBoxes = measureBoxes(rightSelectors).filter((r) => r.right > vw * 0.48 && r.top < vh * 0.55)
      const intersectsBand = (r: DOMRect, y0: number, y1: number) => r.bottom > y0 && r.top < y1

      root.style.width = `${Math.min(440, vw - 24)}px`
      const estH = Math.max(84, Math.ceil(root.getBoundingClientRect().height) || 96)

      const topLeft = leftBoxes.filter((r) => intersectsBand(r, 8, 8 + estH))
      const topRight = rightBoxes.filter((r) => intersectsBand(r, 8, 8 + estH))
      const topLeftEdge = topLeft.length ? Math.max(...topLeft.map((r) => r.right)) + 8 : 12
      const topRightEdge = topRight.length ? Math.min(...topRight.map((r) => r.left)) - 8 : vw - 12
      const topGap = topRightEdge - topLeftEdge

      let deckTop = 8
      let leftEdge = topLeftEdge
      let rightEdge = topRightEdge

      if (topGap < 340) {
        const topRightRow = rightBoxes.filter((r) => r.top < 36 && r.bottom <= 80)
        const belowTop = topRightRow.length ? Math.ceil(Math.max(...topRightRow.map((r) => r.bottom))) + 4 : 62
        const belowLeft = leftBoxes.filter((r) => intersectsBand(r, belowTop, belowTop + estH))
        const belowRight = rightBoxes.filter((r) => intersectsBand(r, belowTop, belowTop + estH))
        const belowLeftEdge = belowLeft.length ? Math.max(...belowLeft.map((r) => r.right)) + 8 : 12
        const belowRightEdge = belowRight.length ? Math.min(...belowRight.map((r) => r.left)) - 8 : vw - 12
        if (belowRightEdge - belowLeftEdge > topGap) {
          deckTop = belowTop
          leftEdge = belowLeftEdge
          rightEdge = belowRightEdge
        }
      }

      const gap = Math.max(180, rightEdge - leftEdge)
      const naturalW = gap >= 320 ? Math.min(440, Math.floor(gap)) : 320
      const scale = gap >= naturalW ? 1 : Math.min(1, gap / naturalW)
      const actualW = naturalW * scale
      const centerX = Math.max(leftEdge + actualW / 2, Math.min(rightEdge - actualW / 2, vw / 2))
      root.style.width = `${naturalW}px`
      root.style.left = `${centerX}px`
      root.style.top = `${deckTop}px`
      root.style.setProperty('--rt-scale', scale.toFixed(3))
      return
    }

    if (portraitMobile) {
      const topBoxes = [
        ...measureBoxes(leftSelectors),
        ...measureBoxes(rightSelectors),
      ].filter((r) => r.top < vh * 0.45 && r.bottom < vh * 0.45)
      const clearTop = topBoxes.length ? Math.max(...topBoxes.map((r) => r.bottom)) + 8 : 74
      const maxTop = Math.max(68, Math.min(clearTop, vh * 0.34))
      root.style.width = `${Math.min(372, vw - 16)}px`
      root.style.left = '50%'
      root.style.top = `${Math.round(maxTop)}px`
      root.style.setProperty('--rt-scale', '1')
      return
    }

    // Desktop 1280x720+ upper-center dash
    root.style.width = `${Math.min(612, vw - 24)}px`
    root.style.left = '50%'
    root.style.top = '14px'
    root.style.setProperty('--rt-scale', '1')
  }

  const restorePointerLockIfNeeded = (): void => {
    const target = unlockedFromPointerLock
    unlockedFromPointerLock = null
    if (!target || typeof target.requestPointerLock !== 'function') return
    try {
      const p = target.requestPointerLock() as unknown
      if (p && typeof (p as Promise<unknown>).catch === 'function') {
        (p as Promise<unknown>).catch(() => {})
      }
    } catch { /* ignore headless / denied lock restore */ }
  }

  const exitPointerLockForDeck = (): void => {
    if (typeof document === 'undefined') return
    const locked = document.pointerLockElement as HTMLElement | null
    if (!locked) return
    unlockedFromPointerLock = options.getPointerLockTarget?.() ?? locked
    ignoringPointerUnlockCancel = true
    try {
      document.exitPointerLock()
    } catch { /* ignore */ }
    setTimeout(() => { ignoringPointerUnlockCancel = false }, 80)
  }

  const pushInputMode = (): void => {
    if (!options.input || popInputModeFn) return
    const m: Mode = {
      name: 'radio-tuner',
      solid: false,
      keepHeld: true,
      key: (code, e) => {
        if (openMode === 'hold-key' && holdKeyCode && code === holdKeyCode) return true
        if (code === 'Escape') {
          close({ commit: false, restorePointerLock: true })
          return true
        }
        if (actions.matches('radioPrevTrack', code)) {
          if (!e?.repeat) void stepStation(-1, { highlightOnly: openMode === 'hold-key' })
          return true
        }
        if (actions.matches('radioNextTrack', code)) {
          if (!e?.repeat) void stepStation(1, { highlightOnly: openMode === 'hold-key' })
          return true
        }
        if (code === 'ArrowUp') {
          if (!e?.repeat) void switchSource('fm', openMode !== 'hold-key')
          return true
        }
        if (code === 'ArrowDown') {
          if (!e?.repeat) void switchSource('youtube', openMode !== 'hold-key')
          return true
        }
        return false
      },
      wheel: (dy) => {
        if (Math.abs(dy) < 0.5) return
        void stepStation(dy > 0 ? 1 : -1, { highlightOnly: openMode === 'hold-key' })
      },
      cancel: () => {
        if (ignoringPointerUnlockCancel) return
        close({ commit: false, restorePointerLock: false })
      },
    }
    popInputModeFn = options.input.push(m)
  }

  const popInputMode = (): void => {
    const pop = popInputModeFn
    popInputModeFn = null
    pop?.()
  }

  const open = (
    mode: 'hold-key' | 'pad-hold' | 'touch-open' | 'manual' = 'manual',
    opts?: { readonly keyCode?: string },
  ): void => {
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer)
      closeTimer = null
    }
    mountIntoHost()
    refreshHardwareBuild()
    openMode = mode
    holdKeyCode = opts?.keyCode ?? null
    padFocus = 'station'
    padStickXAccum = 0
    padStickYCooldown = 0
    padConfirmedInsideHold = false
    const st = getActiveRadio()?.state ?? lastState
    lastState = st
    if (st?.provider === 'youtube') currentSource = 'youtube'
    else currentSource = 'fm'
    highlightIndex = findCurrentIndex(getItems(currentSource), st, currentSource)
    openState = true
    root.classList.remove('is-closing')
    root.hidden = false
    renderDeck()
    layoutDeck()
    if (mode === 'hold-key') {
      exitPointerLockForDeck()
      pushInputMode()
    } else if (mode === 'manual' || mode === 'touch-open') {
      pushInputMode()
    }
    if (!getActiveRadio()) {
      void ensureActiveRadio().then((r) => {
        if (r) syncState(r.state)
      })
    }
  }

  const close = (opts?: { readonly commit?: boolean; readonly restorePointerLock?: boolean }): void => {
    if (!openState) return
    const shouldCommit = opts?.commit ?? false
    const shouldRestoreLock = opts?.restorePointerLock ?? (openMode === 'hold-key')
    openState = false
    holdKeyCode = null
    padFocus = 'station'
    popInputMode()
    for (const entry of boundOctagons) entry.sync(lastState, false)
    if (shouldCommit) void commitHighlighted(false)
    if (shouldRestoreLock) restorePointerLockIfNeeded()
    root.hidden = true
    root.classList.remove('is-closing')
  }

  const syncState = (state?: RadioState | null): void => {
    const st = state ?? getActiveRadio()?.state ?? null
    lastState = st
    if (st) {
      if (st.provider === 'youtube') {
        if (!openState) currentSource = 'youtube'
        if (st.playlist?.id) lastYtPlaylistId = st.playlist.id
      } else {
        if (!openState) currentSource = 'fm'
        if (st.station?.id && st.station.id !== 'off') lastFmStationId = st.station.id
      }
      if (!openState) {
        highlightIndex = findCurrentIndex(getItems(currentSource), st, currentSource)
      }
    }
    if (openState) renderDeck()
    for (const entry of boundOctagons) {
      entry.sync(st, undefined)
    }
  }

  // Click handlers on static deck buttons
  fmBtn.addEventListener('pointerdown', (e) => e.stopPropagation())
  fmBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    padConfirmedInsideHold = true
    void switchSource('fm', true)
  })
  ytBtn.addEventListener('pointerdown', (e) => e.stopPropagation())
  ytBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    padConfirmedInsideHold = true
    void switchSource('youtube', true)
  })
  prevBtn.addEventListener('pointerdown', (e) => e.stopPropagation())
  prevBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    padConfirmedInsideHold = true
    void stepStation(-1, { highlightOnly: false })
  })
  nextBtn.addEventListener('pointerdown', (e) => e.stopPropagation())
  nextBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    padConfirmedInsideHold = true
    void stepStation(1, { highlightOnly: false })
  })
  powerBtn.addEventListener('pointerdown', (e) => e.stopPropagation())
  powerBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    padConfirmedInsideHold = true
    void togglePower()
  })

  // Horizontal scrubber drag/click
  const scrubToClientX = (clientX: number, commit: boolean) => {
    const items = getItems(currentSource)
    if (items.length === 0) return
    const rect = scrubberEl.getBoundingClientRect()
    if (rect.width <= 1) return
    const norm = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const idx = Math.round(norm * (items.length - 1))
    if (idx !== highlightIndex) {
      highlightIndex = idx
      renderDeck()
    }
    if (commit) void commitItem(items[idx], false)
  }

  let scrubbing = false
  scrubberEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation()
    scrubbing = true
    try { scrubberEl.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    scrubToClientX(e.clientX, false)
  })
  scrubberEl.addEventListener('pointermove', (e) => {
    if (!scrubbing) return
    scrubToClientX(e.clientX, false)
  })
  scrubberEl.addEventListener('pointerup', (e) => {
    if (!scrubbing) return
    scrubbing = false
    scrubToClientX(e.clientX, true)
  })
  scrubberEl.addEventListener('pointercancel', () => { scrubbing = false })

  // Touch swipe inside carousel stage
  let stageSwipeStartX: number | null = null
  stageEl.addEventListener('pointerdown', (e) => {
    stageSwipeStartX = e.clientX
  })
  stageEl.addEventListener('pointerup', (e) => {
    if (stageSwipeStartX === null) return
    const dx = e.clientX - stageSwipeStartX
    stageSwipeStartX = null
    if (Math.abs(dx) >= 28) {
      e.stopPropagation()
      void stepStation(dx < 0 ? 1 : -1)
    }
  })

  // Wheel directly over deck even when opened in touch-open / manual mode
  root.addEventListener('wheel', (e) => {
    if (!openState) return
    e.preventDefault()
    e.stopPropagation()
    if (Math.abs(e.deltaY) >= 1) void stepStation(e.deltaY > 0 ? 1 : -1)
  }, { passive: false })

  // Keyboard hold/tap orchestrator (`Q` driving, `N` on-foot, `,`/`.` open or closed)
  const cancelPendingKey = () => {
    if (!pendingKeyPress) return
    window.clearTimeout(pendingKeyPress.timer)
    pendingKeyPress = null
  }

  const handleKeyDown = (code: string, e?: KeyboardEvent): boolean => {
    if (e?.metaKey || e?.ctrlKey || e?.altKey) return false
    const driving = options.isDriving()
    const isDriveKey = driving && actions.matches('radio', code)
    const isFootKey = !driving && actions.matches('radioNext', code)

    if (isDriveKey || isFootKey) {
      // A press with no release (the pad's X) cannot be told from a hold: leave it to the caller, which opens the full picker.
      if ((e as { readonly keydownOnly?: boolean } | undefined)?.keydownOnly) return false
      if (e?.shiftKey) {
        if (!e?.repeat) {
          cancelPendingKey()
          if (openState) close({ commit: false, restorePointerLock: false })
          options.openFullPicker()
        }
        return true
      }
      if (e?.repeat) return true
      if (openState && openMode !== 'hold-key') {
        close({ commit: false, restorePointerLock: false })
        return true
      }
      if (!pendingKeyPress) {
        const timer = window.setTimeout(() => {
          if (!pendingKeyPress || pendingKeyPress.code !== code) return
          pendingKeyPress.held = true
          open('hold-key', { keyCode: code })
        }, HOLD_OPEN_MS)
        pendingKeyPress = { code, timer, held: false, isDriveKey }
      }
      return true
    }

    if (actions.matches('radioPrevTrack', code)) {
      if (!e?.repeat) {
        const st = getActiveRadio()?.state ?? lastState
        if (!openState && st?.active && st.provider === 'youtube') {
          void getActiveRadio()?.prevTrack()
        } else {
          void stepStation(-1, { highlightOnly: openState && openMode === 'hold-key' })
        }
      }
      return true
    }
    if (actions.matches('radioNextTrack', code)) {
      if (!e?.repeat) {
        const st = getActiveRadio()?.state ?? lastState
        if (!openState && st?.active && st.provider === 'youtube') {
          void getActiveRadio()?.nextTrack()
        } else {
          void stepStation(1, { highlightOnly: openState && openMode === 'hold-key' })
        }
      }
      return true
    }
    return false
  }

  const handleKeyUp = (code: string, _e?: KeyboardEvent): boolean => {
    if (!pendingKeyPress) {
      if (openState && openMode === 'hold-key' && holdKeyCode === code) {
        close({ commit: !padConfirmedInsideHold, restorePointerLock: true })
        return true
      }
      return false
    }
    const pending = pendingKeyPress
    const matches = pending.code === code
      || (pending.isDriveKey && actions.matches('radio', code))
      || (!pending.isDriveKey && actions.matches('radioNext', code))
    if (!matches) return false
    cancelPendingKey()
    if (pending.held || (openState && openMode === 'hold-key')) {
      close({ commit: !padConfirmedInsideHold, restorePointerLock: true })
    } else {
      void togglePower()
    }
    return true
  }

  // Mobile live-animated Radio waveform octagon hook
  const bindOctagon = (el: HTMLElement, bindOpts?: { readonly compact?: boolean }): RadioOctagonBinding => {
    let held = false
    let holdTimer: number | null = null
    let pointerId: number | null = null
    let startX = 0
    let startY = 0
    let lastTouchHoldOpenedAt = 0

    const syncSelf = (st?: RadioState | null, nextHeld?: boolean) => {
      if (typeof nextHeld === 'boolean') held = nextHeld
      syncRadioOctagonState(el, st ?? lastState, held || (openState && openMode === 'touch-open'))
    }

    const entry = { el, sync: syncSelf, compact: bindOpts?.compact }
    boundOctagons.add(entry)
    syncSelf(lastState, false)

    const clearHoldTimer = () => {
      if (holdTimer !== null) {
        window.clearTimeout(holdTimer)
        holdTimer = null
      }
    }

    const findHoverControl = (clientX: number, clientY: number): HTMLElement | null => {
      if (typeof document.elementFromPoint !== 'function') return null
      const hit = document.elementFromPoint(clientX, clientY) as HTMLElement | null
      if (!hit) return null
      return hit.closest<HTMLElement>('[data-rt-tile], [data-rt-source], [data-rt-power], [data-rt-step]')
    }

    const onWindowMove = (ev: PointerEvent) => {
      if (pointerId === null || ev.pointerId !== pointerId || !held || !openState) return
      const ctrl = findHoverControl(ev.clientX, ev.clientY)
      if (!ctrl) return
      const tileAttr = ctrl.getAttribute('data-rt-tile')
      if (tileAttr !== null) {
        const idx = Number(tileAttr)
        if (Number.isFinite(idx) && idx !== highlightIndex) {
          highlightIndex = idx
          renderDeck()
        }
      }
    }

    const onWindowUp = (ev: PointerEvent) => {
      if (pointerId === null || ev.pointerId !== pointerId) return
      const wasHeld = held
      const movedDist = Math.hypot(ev.clientX - startX, ev.clientY - startY)
      pointerId = null
      clearHoldTimer()
      window.removeEventListener('pointermove', onWindowMove)
      window.removeEventListener('pointerup', onWindowUp)
      window.removeEventListener('pointercancel', onWindowCancel)

      if (!wasHeld) {
        syncSelf(lastState, false)
        if (ev.type === 'pointerup') {
          if (openState && Date.now() - lastTouchHoldOpenedAt > 250) {
            close({ commit: false })
          } else {
            void togglePower()
          }
        }
        return
      }

      // Press-and-hold released: if slid onto a deck button/tile, activate & close; otherwise keep deck open in sky band.
      const ctrl = movedDist >= 18 ? findHoverControl(ev.clientX, ev.clientY) : null
      if (ctrl) {
        held = false
        syncSelf(lastState, false)
        const src = ctrl.getAttribute('data-rt-source')
        const stepAttr = ctrl.getAttribute('data-rt-step')
        const tileAttr = ctrl.getAttribute('data-rt-tile')
        if (ctrl.hasAttribute('data-rt-power')) {
          void togglePower().then(() => close({ commit: false }))
        } else if (src === 'fm' || src === 'youtube') {
          void switchSource(src, true).then(() => close({ commit: false }))
        } else if (stepAttr) {
          void stepStation(Number(stepAttr) || 1).then(() => close({ commit: false }))
        } else if (tileAttr !== null) {
          highlightIndex = Number(tileAttr) || 0
          void commitHighlighted(true)
        } else {
          close({ commit: false })
        }
      } else {
        // Keep compact deck visible in upper sky band until user taps a choice or closes
        held = false
        syncSelf(lastState, false)
      }
    }

    const onWindowCancel = (ev: PointerEvent) => onWindowUp(ev)

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return
      e.preventDefault()
      e.stopPropagation()
      clearHoldTimer()
      pointerId = e.pointerId
      startX = e.clientX
      startY = e.clientY
      held = false
      window.addEventListener('pointermove', onWindowMove)
      window.addEventListener('pointerup', onWindowUp)
      window.addEventListener('pointercancel', onWindowCancel)
      holdTimer = window.setTimeout(() => {
        if (pointerId === null) return
        held = true
        lastTouchHoldOpenedAt = Date.now()
        open('touch-open')
        syncSelf(lastState, true)
      }, HOLD_OPEN_MS)
    }

    const onClick = (e: MouseEvent) => {
      // Allow programmatic triggers (such as BayOS Phone Radio fallback if used) while suppressing pointer click echo
      if (e.isTrusted) {
        e.preventDefault()
        e.stopPropagation()
      }
    }

    el.addEventListener('pointerdown', onPointerDown)
    el.addEventListener('click', onClick)

    return {
      sync: syncSelf,
      dispose: () => {
        clearHoldTimer()
        window.removeEventListener('pointermove', onWindowMove)
        window.removeEventListener('pointerup', onWindowUp)
        window.removeEventListener('pointercancel', onWindowCancel)
        el.removeEventListener('pointerdown', onPointerDown)
        el.removeEventListener('click', onClick)
        boundOctagons.delete(entry)
      },
    }
  }

  // Outside tap closes mobile touch-open deck cleanly
  const onDocPointerDown = (e: PointerEvent) => {
    if (!openState || openMode !== 'touch-open') return
    const target = e.target as HTMLElement | null
    if (!target) return
    if (root.contains(target)) return
    for (const entry of boundOctagons) {
      if (entry.el.contains(target)) return
    }
    close({ commit: false })
  }

  const onWindowKeyUp = (e: KeyboardEvent) => {
    if (pendingKeyPress || (openState && openMode === 'hold-key')) {
      handleKeyUp(e.code, e)
    }
  }

  const onWindowBlur = () => {
    cancelPendingKey()
    if (openState && openMode === 'hold-key') {
      close({ commit: false, restorePointerLock: false })
    }
  }

  const onVisibilityChange = () => {
    if (document.hidden) {
      cancelPendingKey()
      if (openState) close({ commit: false, restorePointerLock: false })
    }
  }

  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === HARDWARE_BUILD_KEY) {
      refreshHardwareBuild()
    }
  }

  const onHwBuildEvent = () => refreshHardwareBuild()
  const onResize = () => {
    if (openState) {
      refreshLegends()
      layoutDeck()
    }
  }

  const unsubActions = actions.onChange(() => refreshLegends())
  window.addEventListener('keyup', onWindowKeyUp, true)
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('resize', onResize)
  window.addEventListener('storage', onStorage)
  window.addEventListener(HARDWARE_BUILD_EVENT, onHwBuildEvent)
  document.addEventListener('visibilitychange', onVisibilityChange)
  document.addEventListener('pointerdown', onDocPointerDown)

  // Gamepad bindings (#1383 locked controls)
  const gamepadHooks = (): GamepadRadioHooks => ({
    tap: () => {
      void togglePower()
    },
    doubleTap: () => {
      void stepStation(1)
    },
    holdOpen: () => {
      open('pad-hold')
    },
    steer: (rx, ry, dt) => {
      if (!openState) return
      padStickYCooldown = Math.max(0, padStickYCooldown - dt)
      const ax = Math.abs(rx)
      const ay = Math.abs(ry)
      if (ax >= 0.45 && ax >= ay) {
        if (padFocus !== 'station') {
          padFocus = 'station'
          padStickXAccum = 0
          renderDeck()
        }
        padStickXAccum += rx * dt * 3.8
        if (Math.abs(padStickXAccum) >= 0.85) {
          const step = padStickXAccum > 0 ? 1 : -1
          padStickXAccum = 0
          void stepStation(step, { highlightOnly: true })
        }
        return
      }
      padStickXAccum = 0
      if (ay >= 0.58 && ay > ax && padStickYCooldown <= 0) {
        padStickYCooldown = 0.28
        if (ry > 0) {
          padFocus = padFocus === 'power' ? 'station' : 'power'
        } else {
          padFocus = padFocus === 'source' ? 'station' : 'source'
        }
        renderDeck()
      }
    },
    confirm: () => {
      if (!openState) return
      padConfirmedInsideHold = true
      if (padFocus === 'power') {
        void togglePower()
      } else if (padFocus === 'source') {
        void switchSource(currentSource === 'fm' ? 'youtube' : 'fm', true)
      } else {
        void commitHighlighted(false)
      }
    },
    holdRelease: () => {
      if (!openState) return
      const commitStation = padFocus === 'station' && !padConfirmedInsideHold
      close({ commit: commitStation, restorePointerLock: false })
    },
    swipe: (dir) => {
      void stepStation(dir >= 0 ? 1 : -1)
    },
  })

  refreshHardwareBuild()
  refreshLegends()
  void hardwareSwitchSound // keeps theme switch feedback accessible

  return {
    element: root,
    isOpen: () => openState,
    isDriving: () => options.isDriving(),
    open,
    close,
    togglePower,
    stepStation,
    handleKeyDown,
    handleKeyUp,
    bindOctagon,
    syncState,
    refreshLegends,
    refreshHardwareBuild,
    layoutDeck,
    gamepadHooks,
    dispose: () => {
      cancelPendingKey()
      if (closeTimer !== null) window.clearTimeout(closeTimer)
      popInputMode()
      unsubActions()
      window.removeEventListener('keyup', onWindowKeyUp, true)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(HARDWARE_BUILD_EVENT, onHwBuildEvent)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('pointerdown', onDocPointerDown)
      for (const entry of Array.from(boundOctagons)) {
        boundOctagons.delete(entry)
      }
      root.remove()
    },
  }
}
