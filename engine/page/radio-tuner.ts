/** Quick Radio Head-Unit Tuner (`#1383`): smoked-polycarbonate Hardware Craft deck
 *  for Desktop (hold/tap Q or N, wheel/arrows/,/.), Gamepad (D-pad Left + Right Stick),
 *  and Mobile touch (live-animated Radio waveform octagon tap/press-and-hold). */

import { actions, type InputDevice } from './actions.ts'
import type { GamepadRadioHooks } from './gamepad.ts'
import type { Input, Mode } from './input.ts'
import { getActiveAppHsm } from '../runtime/app-hsm.ts'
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

/** Square sleeve prints. Station names and frequencies remain live, selectable text. */
export function stationArtworkSvg(id: string, accent: string, freqLabel: string): string {
  const ink = /^#[0-9a-f]{3,8}$/i.test(accent) ? accent : '#FF4F24'
  const sleeve = (body: string) => `<svg viewBox="0 0 100 100" aria-hidden="true" width="100" height="100">${body}</svg>`
  if (id.startsWith('yt-') || freqLabel === 'YT') {
    return sleeve(`<rect width="100" height="100" fill="#181323"/>
      <circle cx="69" cy="34" r="43" fill="${ink}" opacity=".26"/>
      <rect x="27" y="16" width="46" height="32" rx="9" fill="#131620" stroke="${ink}" stroke-width="2"/>
      <path d="M46 24L60 32 46 40Z" fill="${ink}"/>`)
  }
  if (/twin|91/i.test(id)) {
    return sleeve(`<defs><linearGradient id="rt-peaks" x2="0" y2="1">
      <stop stop-color="#44467e"/><stop offset=".38" stop-color="#d78a7b"/><stop offset=".63" stop-color="#ffd28d"/><stop offset="1" stop-color="#7c3644"/>
      </linearGradient></defs>
      <rect width="100" height="100" fill="url(#rt-peaks)"/>
      <circle cx="78" cy="56" r="9" fill="#fff3bc"/>
      <path d="M0 35L20 33 55 37 3 36M48 29L66 27 97 29Z" fill="#ffe0ad" opacity=".65"/>
      <path d="M0 64L22 50 44 61 61 54 82 62 100 58V71H0" fill="#904452" opacity=".6"/>
      <path d="M0 55L11 52 28 62 43 65 56 71 80 70 100 65V100H0" fill="#593345"/>
      <path d="M0 59L22 67 40 70 72 86 100 83V100H0" fill="#241d33"/>
      <path d="M16 64L18 34 20 64M13 42H23M17 34V29" stroke="#312039" stroke-width="1.4"/>
      <path d="M0 99Q25 89 21 85T44 84T69 82T80 77T97 75" stroke="#ffa665" stroke-width="2" fill="none"/>
      <path d="M2 73L43 81M51 68H100M72 71H99" stroke="#ffcc8b" stroke-dasharray="2 3 1 4"/>`)
  }
  if (/fillmore|funk|98/i.test(id)) {
    return sleeve(`<rect width="100" height="100" fill="#f6a63e"/>
      <path d="M-8 0H108L56 100H44Z" fill="#bc431e"/>
      <path d="M21 0H79L53 100H47Z" fill="#86321a"/>
      <path d="M37 0H63L51 100H49Z" fill="#f29239"/>
      <path d="M0 34L40 100H33L0 63M100 34L60 100H67L100 63" fill="#ffe0a4"/>
      <path d="M13 18l2 5 6 1-6 2-2 5-2-5-5-2 5-1zm74-4 2 5 6 1-6 2-2 5-2-5-5-2 5-1z" fill="#fff1ae"/>`)
  }
  // The suspension cables run in front of the sun. Its broken reflection
  // follows the sunset into the bay behind the near tower.
  return sleeve(`<defs>
      <linearGradient id="rt-bay" x2="0" y2="1"><stop stop-color="#10113c"/><stop offset=".41" stop-color="#713096"/>
      <stop offset=".66" stop-color="#ff5886"/><stop offset=".67" stop-color="#912773"/><stop offset="1" stop-color="#0a1238"/></linearGradient>
      <linearGradient id="rt-sun" x2="0" y2="1"><stop stop-color="#ffc363"/><stop offset=".9" stop-color="#ff3984"/></linearGradient>
    </defs><rect width="100" height="100" fill="url(#rt-bay)"/>
    <circle cx="51" cy="58" r="26" fill="url(#rt-sun)"/>
    <path d="M2 50H100M0 54H100M0 59H100M0 65H100" stroke="#6f1d72" opacity=".6"/>
    <path d="M8 70H80M34 74H93M23 79H72M28 83H52M40 88H60M25 93H47" stroke="#ff738b" stroke-width="2"/>
    <path d="M0 50L12 58 27 62 50 65 79 58 100 50V69H0" fill="#251144"/>
    <g fill="none" stroke="#140f2c"><path d="M18 39V100M24 39V99M74 48V78M78 48V78M0 78L100 62" stroke-width="3"/>
    <path d="M0 64L20 40Q48 83 76 49L100 60M19 43H24M18 53H25M18 66H24M74 52H78M74 58H78" stroke-width="2"/>
    <path d="M29 51V73M35 56V73M41 60V71M47 62V70M53 63V70M59 62V68M65 59V67M71 54V66" stroke-width=".8"/></g>
    <path d="M0 76L100 60M17 39V96" stroke="#ff637a" stroke-width="1.3"/>
    <path d="M0 95L95 67 100 71 15 100H0" fill="#161330"/>`)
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
  position: fixed;
  z-index: 28;
  left: 50%;
  top: max(12px, calc(var(--safe-t, 0px) + 10px));
  transform: translate3d(-50%, 0, 0) scale(var(--rt-scale, 1));
  transform-origin: top center;
  width: 598px;
  box-sizing: border-box;
  padding: 14px 12px 9px;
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
[data-panel="radio-tuner"]:not([data-vx-gpu="1"])::before {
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
[data-panel="radio-tuner"]:not(.is-mobile):not([data-vx-gpu="1"]) {
  clip-path: polygon(0 10%, 2% 7%, 13% 7%, 16% 0, 84% 0, 87% 7%, 98% 7%, 100% 10%, 100% 54%, 98% 56%, 85% 56%, 83% 60%, 83% 98%, 81% 100%, 19% 100%, 17% 98%, 17% 60%, 15% 56%, 2% 56%, 0 54%);
}
html:has([data-panel="radio-tuner"]:not([hidden])) :is([data-panel="radio-toast"], #garage-goal) {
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
  grid-template-columns: 80px minmax(0, 1fr) 80px;
  align-items: center;
  gap: 12px;
}
.rt-sources {
  display: grid;
  gap: 6px;
  padding: 4px;
  border-radius: 11px;
  background: #0d1014;
  box-shadow: inset 0 3px 4px #000;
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
  padding: 6px;
  justify-content: flex-start;
  gap: 5px;
  font-size: 9px;
  letter-spacing: 0;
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
  grid-template-columns: 21px minmax(0, 1fr) 21px;
  align-items: center;
  gap: 8px;
  min-width: 0;
  height: 118px;
  padding: 6px 8px;
  border-radius: 12px;
  background: rgba(10, 13, 18, 0.72);
  box-shadow: inset 0 3px 7px #000b, 0 1px 0 #ffffff1f;
}
.rt-step-btn {
  height: 92px;
  padding: 0;
  font-size: 22px;
  font-weight: 400;
  border-radius: 6px;
}
.rt-step-btn .rt-kbd {
  top: 3px;
  left: 50%;
  transform: translateX(-50%);
  font-size: 14px;
}
.rt-stage {
  display: grid;
  align-items: center;
  grid-template-columns: 1fr 1.18fr 1fr;
  gap: 12px;
  min-width: 0;
}
.rt-stage .rt-tile:only-child { grid-column: 2; }
.rt-tile {
  position: relative;
  appearance: none;
  min-width: 0;
  width: 100%;
  aspect-ratio: 1;
  container-type: inline-size;
  border: 2px solid #ffffff30;
  border-radius: 9px;
  background: #10121c;
  color: #fff2d7;
  padding: 0;
  cursor: pointer;
  box-shadow: 0 2px 5px #000b;
  font: 800 12px/1 Arial, sans-serif;
}
.rt-tile.is-side { opacity: 0.86; }
.rt-tile.is-center {
  border-color: var(--rt-light);
  box-shadow: 0 0 16px color-mix(in srgb, var(--rt-light) 46%, transparent);
}
.rt-tile-art, .rt-tile-art svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border-radius: inherit;
}
.rt-tile-art { overflow: hidden; }
.rt-tile-label {
  position: absolute;
  inset: 12% 2% auto;
  text-shadow: 0 1px 4px #190d31, 0 1px 1px #0008;
  text-align: center;
}
.rt-tile-freq, .rt-tile-name { display: block; }
.rt-tile-freq { font-size: 17cqi; }
.rt-tile-name {
  font-size: 14cqi;
  line-height: 1.03;
  text-wrap: wrap;
  overflow-wrap: anywhere;
  overflow: hidden;
  max-height: 2.06em;
}
[data-rt-id="baydrive"] .rt-tile-label {
  color: #a5e6ff;
  font-style: italic;
  text-shadow: 0 0 4px #0b49e9, 1px 2px #ed3996;
}
[data-rt-id="fillmore"] .rt-tile-label {
  color: #ffdf99;
  top: 20%;
  text-shadow: 1px 1px #501d0e, -1px -1px #501d0e, 0 2px 3px #371004;
  font: 900 17cqi/1 Georgia, serif;
  letter-spacing: -0.04em;
}
[data-rt-id="fillmore"] .rt-tile-name { font-size: 17cqi; }
.rt-tile-led {
  display: none;
  position: absolute;
  top: calc(100% + 11px);
  left: 15%;
  width: 70%;
  height: 4px;
  border-radius: 4px;
  pointer-events: none;
  background: var(--rt-light);
  box-shadow: 0 0 9px var(--rt-light);
}
.rt-tile.is-center .rt-tile-led { display: block; }
.rt-power-col {
  display: grid;
  margin: 0 6px;
  padding: 5px 6px 10px;
  border-radius: 10px;
  background: #101217;
  box-shadow: inset 0 2px 5px #000c;
}
.rt-power-key {
  height: 53px;
  padding: 5px 0 2px;
  gap: 3px;
  flex-direction: column;
}
.rt-power-glyph { font-size: 18px; line-height: 1; }
.rt-power-label { font-size: 9px; font-weight: 500; }
.rt-power-led {
  position: absolute;
  top: calc(100% + 4px);
  width: 30px;
  height: 5px;
  border-radius: 4px;
  background: #101319;
  border: 1px solid #000c;
  box-shadow: inset 0 1px 2px #000e, 0 1px 0 #ffffff1a;
}
.rt-power-key.is-on .rt-power-led {
  background: var(--rt-emerald);
  box-shadow: 0 0 10px #2ee578d9, inset 0 1px 0 #ffffff9c;
}
.rt-lower {
  margin: 25px auto 0;
  width: 65%;
}
.rt-scrubber {
  position: relative;
  height: 25px;
  border-radius: 9px;
  background: #0c0f13bc;
  border: 1px solid #ffffff20;
  box-shadow: inset 0 3px 4px #000a;
  cursor: ew-resize;
}
.rt-ticks, .rt-ticks::after {
  position: absolute;
  inset: 8px 12px;
  background: repeating-linear-gradient(90deg, #f2f3ff44 0 1px, transparent 1px 5px);
  pointer-events: none;
}
.rt-ticks::after {
  content: '';
  inset: -3px 0;
  background: repeating-linear-gradient(90deg, #f2f3ff55 0 1px, transparent 1px 25px);
}
.rt-pip {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 3px;
  left: 50%;
  transform: translateX(-50%);
  border-radius: 4px;
  background: var(--rt-light);
  box-shadow: 0 0 9px var(--rt-light);
  pointer-events: none;
  transition: left 110ms cubic-bezier(0.22, 1, 0.36, 1);
}
.rt-pip-lens {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: radial-gradient(white 0 12%, var(--rt-light) 35%);
  box-shadow: 0 0 8px var(--rt-light);
}
.rt-oled {
  margin-top: 7px;
  text-align: center;
  color: var(--rt-ink);
  text-shadow: 0 1px 2px #0005;
}
.rt-oled-title, .rt-oled-sub {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rt-oled-title { font: 600 19px/1.25 'Space Grotesk', system-ui, sans-serif; }
.rt-oled-sub { font: 400 12px/1.4 'Space Grotesk', system-ui, sans-serif; opacity: .76; }
[data-panel="radio-tuner"].is-mobile {
  padding: 4px 5px;
  border-radius: 8px;
}
.is-mobile .rt-row { grid-template-columns: 38px minmax(0, 1fr) 38px; gap: 4px; }
.is-mobile .rt-sources { padding: 0; gap: 17px; margin-bottom: -11px; }
.is-mobile .rt-src-btn { min-height: 0; height: 25px; padding: 0 2px; gap: 3px; font-size: 10px; }
/* The source column has two contiguous thumb targets. Leave that column clear
   when expanding the frequency track down over its non-interactive readout. */
.is-mobile :is(.rt-src-btn, .rt-power-key, .rt-scrubber)::after {
  content: ""; position: absolute; width: 44px; height: 44px; left: -4px; top: -4px;
}
.is-mobile .rt-src-btn + .rt-src-btn::after { top: -1px; }
.is-mobile .rt-power-key::after { left: -6px; top: -2px; }
.is-mobile .rt-carousel { height: 56px; padding: 4px; grid-template-columns: 1fr; }
.is-mobile .rt-step-btn { display: none; }
.is-mobile .rt-stage { gap: 5px; grid-template-columns: 1fr 1.08fr 1fr; }
.is-mobile .rt-tile { border-radius: 6px; border-width: 1px; }
.is-mobile .rt-tile:not([data-rt-id="fillmore"]) .rt-tile-label { inset: auto 2% 6%; }
.is-mobile .rt-tile-name { font-size: 13cqi; }
.is-mobile .rt-tile-label { text-shadow: 0 1px 3px #000, 0 -1px 3px #0009; }
.is-mobile .rt-power-glyph { font-size: 14px; }
.is-mobile .rt-tile-led { top: calc(100% + 6px); height: 3px; }
.is-mobile .rt-power-col { margin: 0; padding: 2px 2px 10px; }
.is-mobile .rt-power-key { height: 42px; }
.is-mobile .rt-power-label { font-size: 7px; }
.is-mobile .rt-power-led { width: 21px; }
.is-mobile .rt-lower { width: 100%; margin-top: 8px; pointer-events: none; }
.is-mobile .rt-scrubber { height: 10px; margin-left: 42px; pointer-events: auto; }
.is-mobile .rt-scrubber::after { top: -7px; left: -1px; width: calc(100% + 2px); }
.is-mobile .rt-ticks { inset: 2px 8px; }
.is-mobile .rt-ticks::after { inset: -2px 0; }
.is-mobile .rt-pip-lens { width: 8px; height: 8px; }
.is-mobile .rt-oled { margin-top: 2px; }
.is-mobile .rt-oled-title { font-size: 12px; }
.is-mobile .rt-oled-sub { font-size: 10px; line-height: 1.2; }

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
  root.setAttribute('data-vx-depth', '6')
  root.setAttribute('data-vx-flush', '')
  root.setAttribute('data-vx-gpu-ready', '')
  root.setAttribute('role', 'region')
  root.setAttribute('aria-label', 'Quick Radio Tuner')
  root.hidden = true

  root.innerHTML = `
    <div class="rt-row">
      <div class="rt-sources" data-vx-hw="cavity">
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
      <div class="rt-carousel" data-vx-hw="cavity">
        <button type="button" data-vx-hw="keycap" class="rt-key rt-step-btn" data-rt-step="-1" aria-label="Previous station">
          <span class="rt-kbd" data-rt-kbd="prev">,</span>
          <span aria-hidden="true">‹</span>
        </button>
        <div class="rt-stage" data-rt-stage></div>
        <button type="button" data-vx-hw="keycap" class="rt-key rt-step-btn" data-rt-step="1" aria-label="Next station">
          <span class="rt-kbd" data-rt-kbd="next">.</span>
          <span aria-hidden="true">›</span>
        </button>
      </div>
      <div class="rt-power-col" data-vx-hw="cavity">
        <button type="button" data-vx-hw="keycap" class="rt-key rt-power-key" data-rt-power aria-pressed="false" aria-label="Toggle Radio Power">
          <span class="rt-kbd" data-rt-kbd="power">Q</span>
          <span class="rt-power-glyph" aria-hidden="true">⏻</span>
          <span class="rt-power-label">RADIO</span>
          <span class="rt-power-led" data-vx-hw="groove-led" data-vx-color="#2ee578" aria-hidden="true"></span>
        </button>
      </div>
    </div>
    <div class="rt-lower">
      <div class="rt-scrubber" data-vx-hw="cavity" data-vx-depth="3" data-rt-scrubber role="slider" aria-label="Station frequency" aria-valuemin="0" aria-valuemax="2" aria-valuenow="1" tabindex="0">
        <div class="rt-ticks" aria-hidden="true"></div>
        <div class="rt-pip" data-rt-pip aria-hidden="true"><i class="rt-pip-lens" data-vx-hw="pinhole-led" data-vx-led="on"></i></div>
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
  let popHsmModalFn: (() => void) | null = null
  let unlockedFromPointerLock: HTMLElement | null = null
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
    root.toggleAttribute('data-vx-wings', !mobile)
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
            <span class="rt-tile-freq"></span>
            <span class="rt-tile-name"></span>
          </div>
          ${isCenter ? '<div class="rt-tile-led" data-vx-hw="groove-led" aria-hidden="true"></div>' : ''}
        `
        card.querySelector('.rt-tile-freq')!.textContent = item.freq
        card.querySelector('.rt-tile-name')!.textContent = item.name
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
      } else {
        // FM can report the station itself as the artist and its theme as the track.
        // The upper line already identifies it. Preserve individual song credits.
        const fm = centerItem.source === 'fm'
        const title = liveTrack.toUpperCase()
        const artist = liveArtist.toUpperCase()
        const stationCredit = fm && (artist === centerItem.name || artist === `${centerItem.name} · ${centerItem.freq} FM`)
        const theme = fm && (title === centerItem.name || (stationCredit && title === `${centerItem.name} THEME`))
        oledSubEl.textContent = !title || theme ? centerItem.subtitle
          : artist && !stationCredit ? `${title} · ${artist}` : title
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
    root.style.zoom = ''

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

      // The touch head unit spans 26.5% of the landscape reference and 55% upright.
      const naturalW = Math.round(Math.max(214, Math.min(236, vw * 0.265)))
      root.style.width = `${naturalW}px`
      const estH = Math.max(84, Math.ceil(root.getBoundingClientRect().height) || 96)

      const topY = Math.max(8, Math.round(vh * 0.057))
      const topLeft = leftBoxes.filter((r) => intersectsBand(r, topY, topY + estH))
      const topRight = rightBoxes.filter((r) => intersectsBand(r, topY, topY + estH))
      const topLeftEdge = topLeft.length ? Math.max(...topLeft.map((r) => r.right)) + 8 : 12
      const topRightEdge = topRight.length ? Math.min(...topRight.map((r) => r.left)) - 8 : vw - 12
      const topGap = topRightEdge - topLeftEdge

      let deckTop = topY
      let leftEdge = topLeftEdge
      let rightEdge = topRightEdge

      if (topGap < naturalW) {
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
      const scale = gap >= naturalW ? 1 : Math.min(1, gap / naturalW)
      const actualW = naturalW * scale
      const centerX = Math.max(leftEdge + actualW / 2, Math.min(rightEdge - actualW / 2, vw / 2))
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
      const maxTop = Math.max(68, Math.min(Math.max(clearTop, vh * 0.247), vh * 0.34))
      root.style.width = `${Math.min(Math.max(214, vw * 0.55), 236, vw - 16)}px`
      root.style.left = '50%'
      root.style.top = `${Math.round(maxTop)}px`
      root.style.setProperty('--rt-scale', '1')
      return
    }

    // Desktop 1280x720+ upper-center dash
    // Match the head unit's 46.7% span and 6.6% top margin in the 16:9 dash.
    root.style.width = '598px'
    root.style.left = '50%'
    root.style.zoom = String(Math.min(vw / 1280, vh / 720))
    root.style.top = '48px'
    root.style.setProperty('--rt-scale', '1')
  }

  const restorePointerLockIfNeeded = (): void => {
    const target = unlockedFromPointerLock
    unlockedFromPointerLock = null
    if (!target) return
    void getActiveAppHsm().requestPointerLock(target)
  }

  const exitPointerLockForDeck = (): void => {
    if (typeof document === 'undefined') return
    const locked = document.pointerLockElement as HTMLElement | null
    if (!locked) return
    unlockedFromPointerLock = options.getPointerLockTarget?.() ?? locked
    // Programmatic unlock is tracked synchronously by AppHsm (#1493), so no 80 ms debounce timer is needed.
    getActiveAppHsm().releasePointerLock('radio-tuner')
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
    popHsmModalFn ??= getActiveAppHsm().pushModal({
      id: 'radio-tuner',
      kind: 'radio-tuner',
      priority: 10,
      pausesSim: false,
      releasesPointerLock: false,
      blocksSettingsEscape: true,
      onEscape: () => {
        if (!openState) return false
        close({ commit: false, restorePointerLock: true })
        return true
      },
    })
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
    popHsmModalFn?.()
    popHsmModalFn = null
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
      openState = false
      popHsmModalFn?.()
      popHsmModalFn = null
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
