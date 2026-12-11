// One radio picker for the in-world phone and the standalone landing/settings entry points.
import type { Input } from './input.ts'
import { isWorstData, WORST_DATA } from './hud-shell.ts'
import { connectPhoneRadio } from './phone.ts'
import {
  CURATED_PLAYLISTS,
  type CityBulletin,
  type PlaylistItem,
  type ProviderId,
  type Radio,
  type RadioState,
  type YouTubeProvider,
} from './sound/radio.ts'
import {
  canonicalSpotifyRedirectUri,
  parseApplePlaylistId,
  parseSpotifyPlaylistUri,
  parseYouTubeSource,
} from './sound/radio-providers.ts'

export function formatBulletin(item: CityBulletin) {
  return { district: item.district, witness: `${item.hops} witness hop${item.hops === 1 ? '' : 's'}`, headline: item.headline }
}

function cityScanner(st: RadioState) {
  const section = document.createElement('section')
  section.className = 'rp-acct rp-scanner'
  const title = document.createElement('strong')
  title.className = 'rp-scanner-title'
  title.textContent = 'City Scanner'
  section.append(title)
  if (st.djCue) {
    const cue = document.createElement('p')
    cue.className = 'rp-breaking'
    cue.textContent = `Breaking · ${st.djCue.cue || st.djCue.headline}`
    section.append(cue)
  }
  const items = st.cityNews?.slice().reverse() ?? []
  if (items.length) {
    const list = document.createElement('div')
    list.className = 'rp-scanner-list'
    for (const bulletin of items) {
      const item = formatBulletin(bulletin)
      const row = document.createElement('article')
      row.className = 'rp-scanner-item'
      const meta = document.createElement('div')
      meta.className = 'rp-scanner-meta'
      const district = document.createElement('span')
      district.className = 'rp-pill'
      district.textContent = item.district
      const witness = document.createElement('small')
      witness.textContent = item.witness
      meta.append(district, witness)
      const headline = document.createElement('p')
      headline.className = 'rp-scanner-headline'
      headline.textContent = item.headline
      row.append(meta, headline)
      list.append(row)
    }
    section.append(list)
  }
  return section
}

export interface RadioPicker {
  open(tab?: ProviderId): void
  close(): void
  toggle(): void
  readonly isOpen: boolean
  dispose(): void
}

/** The now-playing waveform: fixed bar heights (a sound's silhouette), set moving while the radio plays (#1336). */
const WAVE_BARS = Array.from({ length: 44 }, (_, i) => {
  const h = 0.22 + 0.78 * Math.abs(Math.sin(i * 0.61) * Math.cos(i * 0.23 + 0.4))
  return `<i style="--h:${h.toFixed(2)};--d:${((i * 37) % 9) * 0.07}s"></i>`
}).join('')
const EQ_GLYPH = '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M2 6h1.6v4H2zm3-3h1.6v10H5zm3 2h1.6v6H8zm3-3h1.6v12H11zm3 4h1v4h-1z"/></svg>'
const CHECK_GLYPH = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 4.5"/></svg>'
const POWER_GLYPH = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 3v8"/><path d="M6.3 6.8a8 8 0 1 0 11.4 0"/></svg>'

const STYLE = /* css */ `
#radio-picker {
  --rp-accent: var(--vx-vermilion, #ff4f24);
  --rp-bg: #17181c;
  --rp-surface: #212329;
  --rp-surface-hover: #2d2c31;
  --rp-border: #514940;
  --rp-ink: #f2ece1;
  --rp-muted: #c2b8ad;
  inset: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px);
  /* An on-screen keyboard shrinks only the visual viewport (--seen, from fitViewport): centre in what it leaves. */
  bottom: max(env(safe-area-inset-bottom, 0px), calc(100dvh - var(--seen, 100dvh)));
  margin: auto;
  padding: 0;
  width: min(444px, calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px));
  max-height: min(640px, calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 24px), calc(var(--seen, 100dvh) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 20px));
  border: 4px solid #746e66;
  border-radius: 25px;
  background: var(--rp-bg);
  color: var(--rp-ink);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.62), 0 0 0 1px rgba(255, 255, 255, 0.04) inset;
  font: 400 13px/1.4 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
  overflow: hidden;
  color-scheme: dark;
  font-variant-numeric: tabular-nums;
  user-select: none;
  -webkit-user-select: none;
}
#radio-picker::backdrop {
  background: rgba(12, 9, 8, 0.44);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
}
#radio-picker[open],
.ph-app-stage[inert] #radio-picker.rp-docked { display: flex; flex-direction: column; }
#radio-picker [hidden] { display: none !important; }
#radio-picker * { box-sizing: border-box; }
#radio-picker :is(button, input, [role="button"]):focus:not(:focus-visible) { outline: none; }
#radio-picker :is(button, input, [role="button"]):focus-visible { outline: 2px solid color-mix(in srgb, var(--rp-accent) 85%, #f2ece1); outline-offset: 2px; }

#radio-picker .rp-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 16px 10px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.07);
}
#radio-picker .rp-head-left { display: flex; align-items: center; gap: 9px; min-width: 0; }
#radio-picker .rp-title { margin: 0; font: 700 15px/1.15 -apple-system, system-ui, sans-serif; letter-spacing: -0.01em; color: #f2ece1; }
#radio-picker .rp-pill {
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.09);
  color: var(--rp-muted);
  font: 600 10.5px/1.3 -apple-system, system-ui, sans-serif;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
#radio-picker .rp-pill.live { background: color-mix(in srgb, var(--rp-accent) 22%, transparent); color: #f2ece1; }
#radio-picker .rp-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border: 0;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.07);
  color: #ede4d7;
  font: 500 20px/1 -apple-system, system-ui, sans-serif;
  cursor: pointer;
  touch-action: manipulation;
}
@media (pointer: coarse) { #radio-picker .rp-close { width: 44px; height: 44px; } }

/* Now Playing Hero */
#radio-picker .rp-now {
  flex: none;
  position: relative;
  display: grid;
  grid-template-columns: 62px minmax(0, 1fr);
  gap: 12px;
  padding: 14px 16px;
  background:
    radial-gradient(120% 140% at 0% 0%, color-mix(in srgb, var(--rp-accent) 28%, transparent) 0%, transparent 65%),
    rgba(255, 255, 255, 0.025);
  border-bottom: 1px solid rgba(255, 255, 255, 0.07);
}
#radio-picker .rp-art {
  position: relative;
  width: 62px;
  height: 62px;
  border-radius: 13px;
  overflow: hidden;
  background: linear-gradient(135deg, color-mix(in srgb, var(--rp-accent) 78%, #1a1818), #2c2625);
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.36);
}
#radio-picker .rp-art img { width: 100%; height: 100%; object-fit: cover; display: block; }
#radio-picker .rp-art-glyph { font: 700 24px/1 -apple-system, system-ui, sans-serif; color: rgba(255, 255, 255, 0.92); }
#radio-picker .rp-meta { display: flex; flex-direction: column; justify-content: center; gap: 3px; min-width: 0; }
#radio-picker .rp-badges { display: flex; align-items: center; gap: 6px; }
#radio-picker .rp-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--rp-accent) 22%, rgba(255, 255, 255, 0.08));
  color: #f2ece1;
  font: 700 10px/1.2 -apple-system, system-ui, sans-serif;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}
#radio-picker .rp-duck {
  padding: 2px 6px;
  border-radius: 6px;
  background: rgba(255, 174, 52, 0.2);
  color: #ffc766;
  font: 700 10px/1.2 -apple-system, system-ui, sans-serif;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
#radio-picker .rp-track-title { font: 700 15px/1.25 -apple-system, system-ui, sans-serif; color: #f2ece1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#radio-picker .rp-track-artist { font: 500 12.5px/1.25 -apple-system, system-ui, sans-serif; color: var(--rp-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Transport + Volume */
#radio-picker .rp-transport {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 2px;
}
#radio-picker .rp-ctrl {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 36px;
  height: 36px;
  border: 0;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.09);
  color: #f2ece1;
  font: 600 14px/1 -apple-system, system-ui, sans-serif;
  cursor: pointer;
  touch-action: manipulation;
  transition: background 0.14s ease, transform 0.12s ease;
}
#radio-picker .rp-ctrl:active { transform: scale(0.95); }
#radio-picker .rp-ctrl.play {
  min-width: 40px;
  height: 40px;
  background: var(--rp-accent);
  color: #18171a;
  font-size: 15px;
  font-weight: 800;

}
@media (pointer: coarse) {
  #radio-picker .rp-ctrl { min-width: 44px; height: 44px; }
  #radio-picker .rp-ctrl.play { min-width: 46px; height: 46px; }
}
#radio-picker .rp-vol {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  margin-left: 6px;
  min-width: 0;
}
#radio-picker .rp-vol span { display: inline-flex; align-items: center; justify-content: center; font-size: 12px; color: var(--rp-muted); flex: none; }
#radio-picker .rp-vol input[type="range"] {
  flex: 1;
  min-width: 0;
  margin: 0 0 0 4px;
  padding-inline: 4px;
  box-sizing: border-box;
  accent-color: var(--rp-accent);
  cursor: pointer;
}

/* Provider switcher */
#radio-picker .rp-providers {
  flex: none;
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  gap: 6px;
  padding: 10px 16px 8px;
}
#radio-picker .rp-prov {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  min-width: 0;
  padding: 6px 4px;
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-radius: 11px;
  background: rgba(255, 255, 255, 0.04);
  color: var(--rp-muted);
  font: 600 12px/1 -apple-system, system-ui, sans-serif;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
#radio-picker .rp-prov.on {
  background: #353238;
  border-color: #a99d8d;
  color: #f2ece1;
}
#radio-picker .rp-prov .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.24);
  flex: none;
}
#radio-picker .rp-prov .dot.live { background: #5eead4; }
@media (pointer: coarse) { #radio-picker .rp-prov { min-height: 44px; } }

/* Scrollable body */
#radio-picker .rp-body {
  flex: 1 1 auto;
  min-height: 0;
  mask-image: linear-gradient(#000 calc(100% - 6px), transparent);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  padding: 4px 16px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* Account card (Spotify / Apple Music) */
#radio-picker .rp-acct {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.045);
  border: 1px solid rgba(255, 255, 255, 0.08);
}
#radio-picker .rp-scanner {
  flex-shrink: 0;
  gap: 8px;
  overflow: visible;
  overflow-wrap: anywhere;
  background: rgba(255, 255, 255, 0.055);
  border-color: #2d2c31;
}
#radio-picker .rp-scanner-title {
  font: 700 12px/1.2 -apple-system, system-ui, sans-serif;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: #f2ece1;
}
#radio-picker .rp-scanner-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 15.5rem;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
#radio-picker .rp-scanner-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 7px;
  border-top: 1px solid rgba(255, 255, 255, 0.07);
}
#radio-picker .rp-scanner-item:first-child { padding-top: 0; border-top: 0; }
#radio-picker .rp-scanner-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
#radio-picker .rp-scanner small { color: var(--rp-muted); font-size: 11.5px; line-height: 1.3; }
#radio-picker .rp-scanner p { margin: 0; color: var(--rp-ink); font: 500 13px/1.4 -apple-system, system-ui, sans-serif; }
#radio-picker .rp-scanner .rp-breaking { color: #f1a37d; font-weight: 700; font-size: 12.5px; line-height: 1.35; }
#radio-picker .rp-acct-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
#radio-picker .rp-acct-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
#radio-picker .rp-acct-title { font: 600 13px/1.25 -apple-system, system-ui, sans-serif; color: #f2ece1; }
#radio-picker .rp-acct-sub { font: 400 11.5px/1.3 -apple-system, system-ui, sans-serif; color: var(--rp-muted); }
#radio-picker .rp-acct-actions { display: flex; align-items: center; gap: 6px; }
#radio-picker .rp-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: 0 12px;
  border: 0;
  border-radius: 9px;
  background: #2d2c31;
  color: #f2ece1;
  font: 600 12.5px/1 -apple-system, system-ui, sans-serif;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
}
#radio-picker .rp-btn.primary { background: var(--rp-accent); color: #171412; font-weight: 700; }
#radio-picker .rp-btn.danger { background: rgba(255, 69, 58, 0.16); color: #ff8c85; }
@media (pointer: coarse) { #radio-picker .rp-btn { min-height: 44px; padding: 0 14px; } }

#radio-picker .rp-form { display: flex; flex-direction: column; gap: 6px; }
#radio-picker .rp-input-row { display: flex; gap: 6px; }
#radio-picker input[type="text"], #radio-picker input[type="password"] {
  flex: 1;
  min-width: 0;
  min-height: 36px;
  padding: 6px 10px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 9px;
  background: #1d1b1e;
  color: #f2ece1;
  font: 500 16px/1.3 -apple-system, system-ui, sans-serif;
  user-select: text;
  -webkit-user-select: text;
}
#radio-picker .rp-hint { margin: 0; font-size: 11.5px; color: var(--rp-muted); line-height: 1.4; overflow-wrap: anywhere; }
#radio-picker .rp-hint code { font: 500 11px ui-monospace, monospace; padding: 1px 4px; border-radius: 4px; background: rgba(255, 255, 255, 0.08); color: #e9dfd3; }
#radio-picker .rp-err { margin: 0; font: 600 12px/1.35 -apple-system, system-ui, sans-serif; color: #ff857d; }

/* Sub-tabs (Curated SF | Your Playlists) */
#radio-picker .rp-tabs {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.05);
  align-self: flex-start;
}
#radio-picker .rp-tab {
  min-height: 30px;
  padding: 0 11px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--rp-muted);
  font: 600 12px/1 -apple-system, system-ui, sans-serif;
  cursor: pointer;
  touch-action: manipulation;
}
#radio-picker .rp-tab.on { background: rgba(255, 255, 255, 0.14); color: #f2ece1; }
@media (pointer: coarse) { #radio-picker .rp-tab { min-height: 38px; padding: 0 14px; } }

/* Playlist list */
#radio-picker .rp-list { display: flex; flex-direction: column; gap: 6px; }
#radio-picker .rp-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: 1px solid rgba(255, 255, 255, 0.07);
  border-radius: 12px;
  background: var(--rp-surface);
  color: var(--rp-ink);
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
  transition: background 0.14s ease, border-color 0.14s ease;
}
#radio-picker .rp-item.active {
  background: color-mix(in srgb, var(--rp-accent) 18%, #212329);
  border-color: color-mix(in srgb, var(--rp-accent) 65%, rgba(255, 255, 255, 0.2));
}
#radio-picker .rp-swatch {
  width: 38px;
  height: 38px;
  border-radius: 9px;
  flex: none;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, color-mix(in srgb, var(--rp-accent) 30%, #191818), #262326);
  color: #f2ece1;
  font: 700 12px/1 ui-monospace, monospace;
}
#radio-picker .rp-swatch img { width: 100%; height: 100%; object-fit: cover; display: block; }
#radio-picker .rp-item-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
#radio-picker .rp-item-name { font: 600 13.5px/1.2 -apple-system, system-ui, sans-serif; color: #f2ece1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#radio-picker .rp-item-sub { font: 400 11.5px/1.2 -apple-system, system-ui, sans-serif; color: var(--rp-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#radio-picker .rp-item-right { display: flex; align-items: center; gap: 6px; flex: none; }
#radio-picker .rp-tag {
  padding: 2px 6px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.08);
  color: var(--rp-muted);
  font: 600 10.5px/1.2 ui-monospace, monospace;
}
#radio-picker .rp-preview-btn {
  padding: 5px 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.07);
  color: #ede4d7;
  font: 600 11px/1 -apple-system, system-ui, sans-serif;
  cursor: pointer;
}
#radio-picker .rp-embed-wrap {
  border-radius: 12px;
  overflow: hidden;
  border: 1px solid #514940;
  background: #18171a;
}
#radio-picker .rp-embed-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  font-size: 11.5px;
  color: var(--rp-muted);
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
#radio-picker .rp-embed-wrap iframe { display: block; width: 100%; height: 152px; border: 0; }
#radio-picker .rp-empty {
  padding: 16px 12px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.035);
  text-align: center;
  color: var(--rp-muted);
  font-size: 12.5px;
}

/* Landscape phone: two-column compact view so controls + playlists fit cleanly without cramped scrolling */
@media (pointer: coarse) and (orientation: landscape) {
  #radio-picker {
    width: min(680px, calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px));
    max-height: min(calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 16px), calc(var(--seen, 100dvh) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 12px));
  }
  #radio-picker .rp-head { padding: 8px 14px 6px; }
  #radio-picker .rp-now { padding: 8px 14px; gap: 8px 12px; }
  #radio-picker .rp-providers { padding: 6px 14px; }
  #radio-picker .rp-art { width: 46px; height: 46px; }
  /* Typing a link with the keyboard up: the field needs the room more than the now-playing card does (#387). */
  #radio-picker:has(.rp-body input:is([type="text"], [type="password"]):focus) .rp-now { display: none; }
}

/* BayOS Radio (#1336): an animated Vermilion waveform, a Vermilion play orb, FM | YouTube as one segmented pill,
   and the station on air ringed in Vermilion with an equaliser glyph. */
#radio-picker .rp-wave {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 40px;
  padding: 0 2px;
}
#radio-picker .rp-wave i {
  flex: 1 1 0;
  min-width: 1px;
  height: calc(var(--h, 0.5) * 100%);
  border-radius: 2px;
  background: var(--rp-accent);
  opacity: 0.4;
  transform-origin: center;
  transform: scaleY(0.35);
}
#radio-picker[data-playing] .rp-wave i { opacity: 1; transform: none; animation: rp-wave 0.9s ease-in-out var(--d, 0s) infinite alternate; }
@keyframes rp-wave { from { transform: scaleY(1); } to { transform: scaleY(0.35); } }
#radio-picker .rp-ctrl.play { box-shadow: 0 6px 18px rgb(255 79 36 / 0.35); color: var(--vx-vermilion-ink, #1c0a05); }
#radio-picker .rp-ctrl:is(.rp-prev, .rp-next) { background: transparent; }
#radio-picker .rp-vol input[type="range"] { accent-color: var(--rp-accent); }
#radio-picker .rp-providers { gap: 0; }
#radio-picker .rp-providers:has(.rp-prov:not([hidden]) ~ .rp-prov:not([hidden])) {
  margin: 10px 16px 8px;
  padding: 3px;
  border-radius: 12px;
  background: #1c1d21;
  box-shadow: inset 0 1px 3px rgb(0 0 0 / 0.5);
}
#radio-picker .rp-prov { border: 0; border-radius: 9px; background: transparent; }
#radio-picker .rp-prov.on { background: #f4f1ec; color: #121316; border-color: transparent; }
#radio-picker .rp-prov .dot { display: none; }
#radio-picker .rp-item.active {
  background: color-mix(in srgb, var(--rp-accent) 12%, #1a1b1f);
  border-color: var(--rp-accent);
}
#radio-picker .rp-item.active .rp-item-name { color: var(--rp-accent); }
#radio-picker .rp-on { display: inline-flex; align-items: center; background: transparent; color: var(--rp-accent); }
#radio-picker .rp-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
#radio-picker .rp-swatch-off { background: transparent; color: var(--rp-muted); }
@media (prefers-reduced-motion: reduce) { #radio-picker[data-playing] .rp-wave i { animation: none; } }
html[data-vx-motion="reduce"] #radio-picker[data-playing] .rp-wave i { animation: none; }

/* The same picker becomes a page within the titanium chassis while playing. */
#radio-picker.rp-docked {
  position: static;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  box-shadow: none;
}
#radio-picker.rp-docked { --rp-bg: #121316; --rp-surface: #1a1b1f; background: var(--rp-bg); }
#radio-picker.rp-docked .rp-head { padding: 10px 14px 8px; }
#radio-picker.rp-docked .rp-title { font-size: 20px; white-space: nowrap; }
#radio-picker.rp-docked .rp-now {
  margin: 10px 12px 2px;
  padding: 12px 14px;
  gap: 8px;
  grid-template-columns: 38px minmax(0, 1fr);
  border: 1px solid rgb(255 255 255 / 0.09);
  border-radius: 16px;
  background: linear-gradient(180deg, #1e1f24, #16171a);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.05);
}
#radio-picker.rp-docked .rp-transport { justify-content: center; flex-wrap: wrap; gap: 6px; }
#radio-picker.rp-docked .rp-vol { margin-left: 2px; min-width: 72px; }
#radio-picker.rp-docked .rp-ctrl.play { min-width: 48px; height: 48px; }
#radio-picker.rp-docked .rp-art { width: 38px; height: 38px; border-radius: 9px; }
#radio-picker.rp-docked .rp-providers { display: flex; padding: 3px; margin: 10px 12px 6px; gap: 0; overflow-x: auto; overscroll-behavior: contain; scrollbar-width: thin; }
#radio-picker.rp-docked .rp-prov { flex: 1 0 auto; min-height: 32px; padding: 4px 6px; font-size: 11px; gap: 4px; }
#radio-picker.rp-docked .rp-prov .dot { width: 5px; height: 5px; }
#radio-picker.rp-docked .rp-body { padding: 4px 12px 10px; gap: 6px; }
#radio-picker.rp-docked .rp-item { padding: 7px 10px; gap: 9px; border-radius: 12px; }
#radio-picker.rp-docked .rp-item-name { font-size: 12px; }
#radio-picker.rp-docked .rp-item-right { gap: 3px; }
#radio-picker.rp-docked .rp-item:not(.active) .rp-tag { display: none; }
#radio-picker.rp-docked .rp-item.active .rp-tag:not(:last-child) { display: none; }
#radio-picker.rp-docked .rp-input-row { flex-wrap: wrap; }
#radio-picker.rp-docked .rp-input-row input { flex: 1 0 100%; }
#radio-picker.rp-docked .rp-form > input { flex: none; width: 100%; }
#radio-picker :is(.rp-meta, .rp-item-text, .rp-scanner) { user-select: text; -webkit-user-select: text; }
#radio-picker :is(.rp-track-title, .rp-track-artist, .rp-item-name, .rp-item-sub) { text-overflow: ellipsis; }
#radio-picker.rp-docked .rp-badge { letter-spacing: 0.03em; }
@media (max-height: 480px) {
  #radio-picker.rp-docked .rp-close { width: 36px; height: 33px; }
  #radio-picker.rp-docked .rp-now { padding-block: 3px; gap: 5px; }
}
[data-panel="phone"].keyboard-up #radio-picker .rp-now { display: none; }
[data-panel="phone"].keyboard-up #radio-picker .rp-close { height: 32px; }
[data-panel="phone"].mobile-drive-dock #radio-picker { overflow-y: auto; overscroll-behavior: contain; }
[data-panel="phone"].mobile-drive-dock #radio-picker .rp-body { flex: none; overflow: visible; mask-image: none; }
[data-panel="phone"].mobile-drive-dock #radio-picker .rp-art,
[data-panel="phone"].mobile-drive-dock #radio-picker .rp-wave { display: none; }
[data-panel="phone"].mobile-drive-dock #radio-picker .rp-now { margin: 4px 6px 0; padding: 6px 8px; }
[data-panel="phone"].mobile-drive-dock #radio-picker .rp-meta { grid-column: 1 / -1; }

@media (hover: hover) and (pointer: fine) {
  #radio-picker .rp-close:hover { background: rgba(255, 255, 255, 0.14); }
  #radio-picker .rp-ctrl:not(.play):hover { background: rgba(255, 255, 255, 0.16); }
  #radio-picker .rp-ctrl.play:hover,
  #radio-picker .rp-btn.primary:hover { background: #e89670; }
  #radio-picker .rp-prov:hover { background: rgba(255, 255, 255, 0.09); color: #f2ece1; }
  #radio-picker .rp-btn:not(.primary):hover { background: rgba(255, 255, 255, 0.18); }
  #radio-picker .rp-item:hover { background: var(--rp-surface-hover); }
  /* The active row keeps its dark tint: Vermilion text on the hover grey is only 4.2:1. */
  #radio-picker .rp-item.active:hover { background: color-mix(in srgb, var(--rp-accent) 12%, #1a1b1f); }
  #radio-picker .rp-preview-btn:hover { background: rgba(255, 255, 255, 0.16); }
}

@media (prefers-reduced-transparency: reduce) {
  #radio-picker::backdrop { backdrop-filter: none; -webkit-backdrop-filter: none; }
  #radio-picker .rp-body { mask-image: none; }
}
html[data-vx-solid="1"] #radio-picker::backdrop { backdrop-filter: none; -webkit-backdrop-filter: none; }
html[data-vx-solid="1"] #radio-picker .rp-body { mask-image: none; }
@media (prefers-contrast: more) {
  #radio-picker { --rp-border: #c2b8ad; --rp-muted: #f2ece1; }
  #radio-picker :is(.rp-item, .rp-prov, .rp-acct, input) { border-color: var(--rp-border); }
}
@media (prefers-reduced-motion: reduce) {
  #radio-picker :is(.rp-ctrl, .rp-prov, .rp-item) { transition: none; }
  #radio-picker .rp-ctrl:active { transform: none; }
}
html[data-vx-motion="reduce"] #radio-picker :is(.rp-ctrl, .rp-prov, .rp-item) { transition: none; }
html[data-vx-motion="reduce"] #radio-picker .rp-ctrl:active { transform: none; }
`

const formatPosition = (sec: number): string => {
  if (!Number.isFinite(sec) || sec < 1) return ''
  const total = Math.floor(sec)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

export function createRadioPicker(opts: { radio: Radio; input: Input }): RadioPicker {
  const { radio, input } = opts
  let styleEl: HTMLStyleElement | null = null
  let dialog: HTMLDialogElement | null = null
  let leaveInput: (() => void) | null = null
  let selectedProvider: ProviderId = 'fm'
  let subTab: 'curated' | 'yours' = 'curated'
  let previewEmbed: { title: string; url: string } | null = null
  let customUrlStatus = ''
  let customUrlBad = false
  let spotifyIdDraft = ''
  let appleTokDraft = ''
  /** What is typed into the playlist fields, by field (and provider), so a render on every notify keeps it (#384). */
  const drafts = new Map<string, string>()
  const keepDraft = (el: HTMLInputElement, key: string) => {
    el.value = drafts.get(key) ?? ''
    el.addEventListener('input', () => { drafts.set(key, el.value) })
  }
  let unsubRadio: (() => void) | null = null
  let bodySignature = ''
  let composing = false
  const worstData = isWorstData()

  const ensureStyle = () => {
    if (styleEl) return
    styleEl = document.createElement('style')
    styleEl.textContent = STYLE
    document.head.append(styleEl)
  }

  const fitViewport = () => {
    if (!dialog) return
    dialog.style.setProperty('--seen', `${Math.round(visualViewport?.height ?? innerHeight)}px`)
    requestAnimationFrame(() => {
      const focused = document.activeElement
      if (focused instanceof HTMLInputElement && focused.selectionStart !== null && dialog?.contains(focused)) {
        focused.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    })
  }

  const build = () => {
    ensureStyle()
    const d = document.createElement('dialog')
    d.id = 'radio-picker'
    d.setAttribute('aria-labelledby', 'rp-title')
    d.innerHTML = /* html */ `
      <header class="rp-head">
        <div class="rp-head-left">
          <h2 class="rp-title" id="rp-title">Radio</h2>
          <span class="rp-pill rp-drive-pill"></span>
        </div>
        <button class="rp-close" type="button" aria-label="Close radio picker">&times;</button>
      </header>
      <section class="rp-now" aria-label="Now playing">
        <div class="rp-art">
          <img class="rp-art-img" alt="" hidden>
          <span class="rp-art-glyph" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2"/><path d="M7 12a5 5 0 0 1 5-5m5 5a5 5 0 0 1-5 5"/></svg></span>
        </div>
        <div class="rp-meta">
          <div class="rp-badges">
            <span class="rp-badge"></span>
            <span class="rp-duck" hidden>Ducked</span>
          </div>
          <div class="rp-track-title"></div>
          <div class="rp-track-artist"></div>
        </div>
        <div class="rp-wave" aria-hidden="true">${WAVE_BARS}</div>
        <div class="rp-transport">
          <button class="rp-ctrl rp-prev" type="button" aria-label="Previous track or station" title="Previous (,)"><svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M3 3h2v10H3zm10 0L6 8l7 5z"/></svg></button>
          <button class="rp-ctrl play rp-play" type="button" aria-label="Play or pause" title="Play / Pause">&#9654;</button>
          <button class="rp-ctrl rp-next" type="button" aria-label="Next track or station" title="Next (.)"><svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M11 3h2v10h-2zM3 3l7 5-7 5z"/></svg></button>
          <label class="rp-vol">
            <span aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg></span>
            <input class="rp-vol-range" type="range" min="0" max="100" step="2" aria-label="Radio volume">
          </label>
        </div>
      </section>
      <div class="rp-providers" role="tablist" aria-label="Music source">
        <button class="rp-prov" type="button" role="tab" data-provider="fm"><span class="dot"></span>FM</button>
        <button class="rp-prov" type="button" role="tab" data-provider="youtube"><span class="dot"></span>YouTube</button>
        <button class="rp-prov" type="button" role="tab" data-provider="spotify" hidden><span class="dot"></span>Spotify</button>
        <button class="rp-prov" type="button" role="tab" data-provider="apple" hidden><span class="dot"></span>Apple Music</button>
      </div>
      <div class="rp-body"></div>`
    document.body.append(d)
    dialog = d

    d.querySelector<HTMLButtonElement>('.rp-close')!.addEventListener('click', () => close())
    d.addEventListener('click', (e) => { if (e.target === d) close() })
    d.addEventListener('cancel', () => releaseInput())
    d.addEventListener('close', () => {
      if (d.open) return
      releaseInput()
      if (d.classList.contains('rp-docked') && phone?.activeAppId === 'radio' && phone.open) phone.goHome()
    })
    d.addEventListener('compositionstart', () => { composing = true })
    d.addEventListener('compositionend', () => {
      composing = false
      queueMicrotask(() => { if (d.open) render(radio.state) })
    })

    d.querySelector<HTMLButtonElement>('.rp-prev')!.addEventListener('click', () => void radio.prevTrack())
    d.querySelector<HTMLButtonElement>('.rp-play')!.addEventListener('click', () => void radio.togglePlay())
    d.querySelector<HTMLButtonElement>('.rp-next')!.addEventListener('click', () => void radio.nextTrack())
    const vol = d.querySelector<HTMLInputElement>('.rp-vol-range')!
    vol.addEventListener('input', () => radio.setVolume(Number(vol.value) / 100))

    for (const btn of d.querySelectorAll<HTMLButtonElement>('.rp-prov')) {
      btn.addEventListener('click', () => {
        selectedProvider = btn.dataset.provider as ProviderId
        subTab = 'curated'
        previewEmbed = null
        customUrlStatus = ''
        render(radio.state)
      })
    }

    visualViewport?.addEventListener('resize', fitViewport)
    fitViewport()
  }

  /** Unmount the preview iframe, so a preview stops when the picker goes, however it goes (#384). */
  const dropPreview = () => {
    previewEmbed = null
    dialog?.querySelector('.rp-embed-wrap')?.remove()
  }

  /** Empty a sent field: the one on screen now, which a render may have put in place of the one that sent. */
  const clearField = (id: string) => {
    const el = dialog?.querySelector<HTMLInputElement>(`#${id}`)
    if (el) el.value = ''
  }

  const controlKey = (el: HTMLElement) => {
    if (el.id) return el.id
    if (el.dataset.tab) return `tab:${el.dataset.tab}`
    const row = el.closest<HTMLElement>('[data-playlist-id]')
    if (row) return `playlist:${row.dataset.playlistId}:${el === row ? 'row' : el.className}`
    return el.dataset.focusKey
  }

  const releaseInput = () => {
    dropPreview()
    leaveInput?.()
    leaveInput = null
    composing = false
  }

  const makePlaylistRow = (item: PlaylistItem, isActive: boolean, connected: boolean) => {
    const row = document.createElement('div')
    row.className = `rp-item${isActive ? ' active' : ''}`
    row.setAttribute('role', 'button')
    row.tabIndex = 0
    row.dataset.playlistId = item.id

    const sw = document.createElement('div')
    sw.className = 'rp-swatch'
    if (item.artwork) {
      const img = document.createElement('img')
      img.src = item.artwork
      img.alt = ''
      sw.append(img)
    } else if (item.id === 'off') {
      sw.classList.add('rp-swatch-off')
      sw.innerHTML = POWER_GLYPH
    } else {
      sw.textContent = item.freq ? item.freq : item.provider === 'youtube' ? 'YT' : item.provider === 'spotify' ? 'SP' : item.provider === 'apple' ? 'AM' : 'FM'
    }

    const txt = document.createElement('div')
    txt.className = 'rp-item-text'
    const nm = document.createElement('div')
    nm.className = 'rp-item-name'
    nm.textContent = worstData && item.provider === 'fm' && item.freq ? WORST_DATA.station : item.name
    const sub = document.createElement('div')
    sub.className = 'rp-item-sub'
    sub.textContent = item.subtitle ?? (item.trackCount !== undefined ? `${item.trackCount} tracks` : '')
    txt.append(nm, sub)

    const right = document.createElement('div')
    right.className = 'rp-item-right'
    if (item.freq) {
      const tag = document.createElement('span')
      tag.className = 'rp-tag'
      tag.textContent = `${item.freq} FM`
      right.append(tag)
    } else if (item.trackCount !== undefined) {
      const tag = document.createElement('span')
      tag.className = 'rp-tag'
      tag.textContent = `${item.trackCount}`
      right.append(tag)
    }
    if (isActive) {
      const tag = document.createElement('span')
      tag.className = 'rp-tag rp-on'
      tag.innerHTML = item.id === 'off' ? CHECK_GLYPH : EQ_GLYPH
      const said = document.createElement('span')
      said.className = 'rp-sr'
      said.textContent = 'On'
      tag.append(said)
      right.append(tag)
    } else if (!connected && item.embedUrl) {
      const prevBtn = document.createElement('button')
      prevBtn.type = 'button'
      prevBtn.className = 'rp-preview-btn'
      prevBtn.textContent = 'Preview'
      prevBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        previewEmbed = { title: item.name, url: item.embedUrl! }
        render(radio.state)
      })
      right.append(prevBtn)
    }

    const activate = () => {
      previewEmbed = null
      void radio.selectPlaylist(item, { playSfx: true, showUi: true })
    }
    row.addEventListener('click', activate)
    row.addEventListener('keydown', (e) => {
      if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click() }
    })

    row.append(sw, txt, right)
    return row
  }

  const render = (st: RadioState) => {
    if (!dialog) return
    if (selectedProvider !== 'fm' && !st.enabled[selectedProvider]) selectedProvider = 'fm'
    // Header pill
    const pill = dialog.querySelector<HTMLElement>('.rp-drive-pill')!
    pill.textContent = st.playing ? '● On air' : st.driving ? 'In car' : ''
    pill.hidden = !pill.textContent
    pill.classList.toggle('live', st.playing || st.driving)

    // Now Playing hero
    const artImg = dialog.querySelector<HTMLImageElement>('.rp-art-img')!
    const artGlyph = dialog.querySelector<HTMLElement>('.rp-art-glyph')!
    const artUrl = st.track?.artwork ?? st.playlist?.artwork
    if (artUrl) { if (artImg.getAttribute('src') !== artUrl) artImg.src = artUrl; artImg.hidden = false; artGlyph.hidden = true }
    else { artImg.removeAttribute('src'); artImg.hidden = true; artGlyph.hidden = false }

    const badge = dialog.querySelector<HTMLElement>('.rp-badge')!
    const resumeStation = st.station.id === 'off' ? st.lastStation : null
    badge.textContent = !st.active && st.station.id === 'off'
      ? (resumeStation ? (resumeStation.freq ? `FM ${resumeStation.freq}` : 'LAST STATION') : 'RADIO OFF')
      : st.provider === 'youtube'
        ? 'YOUTUBE MUSIC'
        : st.provider === 'spotify'
          ? 'SPOTIFY'
          : st.provider === 'apple'
            ? 'APPLE MUSIC'
            : st.station.freq ? `FM ${st.station.freq}` : 'FM'

    const duckEl = dialog.querySelector<HTMLElement>('.rp-duck')!
    duckEl.hidden = st.ducking < 0.08

    const titleEl = dialog.querySelector<HTMLElement>('.rp-track-title')!
    const artistEl = dialog.querySelector<HTMLElement>('.rp-track-artist')!
    const posStr = !st.playing ? formatPosition(st.positionSec) : ''
    if (st.track) {
      titleEl.textContent = st.track.title
      artistEl.textContent = posStr ? `${st.track.artist} · ${posStr}` : st.track.artist
    } else if (st.station.id === 'off') {
      if (resumeStation) {
        titleEl.textContent = resumeStation.name
        artistEl.textContent = posStr
          ? `Stopped at ${posStr} · press Play to resume`
          : 'Last station · press Play to resume'
      } else {
        titleEl.textContent = 'Radio Off'
        artistEl.textContent = 'Pick an FM station or stream YouTube Music'
      }
    } else {
      titleEl.textContent = st.station.name
      const base = st.station.freq ? `${st.station.freq} FM` : st.provider
      artistEl.textContent = posStr ? `${base} · ${posStr}` : base
    }

    if (worstData) {
      titleEl.textContent = WORST_DATA.track
      artistEl.textContent = WORST_DATA.station
    }
    titleEl.title = titleEl.textContent
    artistEl.title = artistEl.textContent
    const playBtn = dialog.querySelector<HTMLButtonElement>('.rp-play')!
    dialog.toggleAttribute('data-playing', st.playing)
    const verb = st.playing ? 'Pause' : 'Play'
    if (playBtn.getAttribute('aria-label') !== verb) {
      const path = st.playing ? 'M4 3h3v10H4zm5 0h3v10H9z' : 'M5 2l9 6-9 6z'
      playBtn.innerHTML = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="${path}"/></svg>`
      playBtn.setAttribute('aria-label', verb)
    }

    const vol = dialog.querySelector<HTMLInputElement>('.rp-vol-range')!
    if (document.activeElement !== vol) vol.value = String(Math.round(st.volume * 100))

    // Provider tabs (hide disabled providers like Spotify/Apple until enabled).
    for (const btn of dialog.querySelectorAll<HTMLButtonElement>('.rp-prov')) {
      const id = btn.dataset.provider as ProviderId
      const isEnabled = id === 'fm' || st.enabled[id]
      btn.hidden = !isEnabled
      btn.classList.toggle('on', id === selectedProvider)
      btn.setAttribute('aria-selected', String(id === selectedProvider))
      const dot = btn.querySelector<HTMLElement>('.dot')!
      const isLive = id === 'fm'
        ? st.provider === 'fm' && st.active
        : id === 'youtube'
          ? st.provider === 'youtube' && st.active
          : st.providers[id].status === 'ready' || st.providers[id].status === 'connected'
      dot.classList.toggle('live', isLive)
    }

    // The player tick updates the transport above. Only source, station and library changes rebuild the list.
    const fm = selectedProvider === 'fm'
    const signature = JSON.stringify([
      selectedProvider, subTab, st.provider, st.active, fm ? st.station.id : st.playlist?.id,
      fm ? st.stations : st.providers[selectedProvider as Exclude<ProviderId, 'fm'>],
      st.cityNews, st.djCue, previewEmbed, customUrlStatus, customUrlBad,
    ], (key, value) => key === 'track' || key === 'playing' ? undefined : value)
    if (composing || signature === bodySignature) return
    bodySignature = signature

    const body = dialog.querySelector<HTMLElement>('.rp-body')!
    const active = document.activeElement
    const key = active instanceof HTMLElement && body.contains(active) ? controlKey(active) : undefined
    const selection = active instanceof HTMLInputElement && active.selectionStart !== null
      ? { start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection } : null
    const scrollTop = body.scrollTop
    const scannerTop = body.querySelector('.rp-scanner-list')?.scrollTop ?? 0
    renderBody(body, st)
    if (key) {
      const next = [...body.querySelectorAll<HTMLElement>('input, button, [data-playlist-id]')]
        .find((el) => controlKey(el) === key && !el.matches(':disabled'))
        ?? dialog.querySelector<HTMLElement>('.rp-prov.on')
      next?.focus({ preventScroll: true })
      if (next instanceof HTMLInputElement && selection) {
        next.setSelectionRange(selection.start, selection.end, selection.direction ?? undefined)
      }
    }
    body.scrollTop = scrollTop
    const scanner = body.querySelector('.rp-scanner-list')
    if (scanner) scanner.scrollTop = scannerTop
  }

  const renderBody = (body: HTMLElement, st: RadioState) => {
    body.replaceChildren()
    if (st.cityNews?.length || st.djCue) body.append(cityScanner(st))

    if (selectedProvider === 'fm') {
      const note = document.createElement('p')
      note.className = 'rp-hint'
      note.textContent = 'FM stations · available offline'
      const list = document.createElement('div')
      list.className = 'rp-list'
      const fmItems: PlaylistItem[] = (st.stations && st.stations.length > 1)
        ? st.stations
            .filter((s) => s.id !== 'off')
            .map((s) => {
              const curated = CURATED_PLAYLISTS.fm.find((c) => c.id === s.id)
              return {
                id: s.id,
                provider: 'fm' as const,
                name: s.name,
                subtitle: s.subtitle ?? curated?.subtitle ?? `${s.freq} FM`,
                uri: `fm:${s.id}`,
                accent: s.accent,
                freq: s.freq,
                mood: s.mood,
                trackCount: s.trackCount,
                curated: true,
              }
            })
        : [...CURATED_PLAYLISTS.fm]
      for (const item of fmItems) {
        const isOn = st.provider === 'fm' && st.station.id === item.id
        list.append(makePlaylistRow(item, isOn, true))
      }
      // Radio Off row
      const offRow = makePlaylistRow(
        { id: 'off', provider: 'fm', name: 'Radio Off', subtitle: 'Silence radio (press N anytime to tune)', uri: 'fm:off', accent: '#9aa5b1', mood: null },
        st.provider === 'fm' && st.station.id === 'off',
        true,
      )
      offRow.addEventListener('click', (e) => { e.stopImmediatePropagation(); radio.tune('off') }, true)
      list.append(offRow)
      body.append(note, list)
      return
    }

    // YouTube Music view (zero-login, works immediately via official YouTube IFrame Player API)
    if (selectedProvider === 'youtube') {
      const provSnap = st.providers.youtube
      const ytProv = radio.getProvider('youtube') as YouTubeProvider

      const infoCard = document.createElement('div')
      infoCard.className = 'rp-acct'
      const infoRow = document.createElement('div')
      infoRow.className = 'rp-acct-row'
      const infoText = document.createElement('div')
      infoText.className = 'rp-acct-info'
      const title = document.createElement('div')
      title.className = 'rp-acct-title'
      title.textContent = 'YouTube Music · Ready'
      const sub = document.createElement('div')
      sub.className = 'rp-acct-sub'
      sub.textContent = 'No account or API key needed · plays curated SF radios or any YouTube / YouTube Music playlist link.'
      infoText.append(title, sub)
      infoRow.append(infoText)
      infoCard.append(infoRow)
      if (provSnap.error) {
        const err = document.createElement('p')
        err.className = 'rp-err'
        err.textContent = provSnap.error
        infoCard.append(err)
      }
      body.append(infoCard)

      // Sub-tabs: Curated SF | Your Playlists
      const tabs = document.createElement('div')
      tabs.className = 'rp-tabs'
      tabs.setAttribute('role', 'tablist')
      const curatedTab = document.createElement('button')
      curatedTab.type = 'button'
      curatedTab.className = `rp-tab${subTab === 'curated' ? ' on' : ''}`
      curatedTab.dataset.tab = 'curated'
      curatedTab.textContent = 'Curated SF'
      curatedTab.addEventListener('click', () => { subTab = 'curated'; render(radio.state) })

      const yoursTab = document.createElement('button')
      yoursTab.type = 'button'
      yoursTab.className = `rp-tab${subTab === 'yours' ? ' on' : ''}`
      yoursTab.dataset.tab = 'yours'
      yoursTab.textContent = provSnap.playlists.length ? `Your Playlists (${provSnap.playlists.length})` : 'Your Playlists'
      yoursTab.addEventListener('click', () => { subTab = 'yours'; render(radio.state) })

      tabs.append(curatedTab, yoursTab)
      body.append(tabs)

      const list = document.createElement('div')
      list.className = 'rp-list'
      if (subTab === 'curated') {
        for (const item of CURATED_PLAYLISTS.youtube) {
          const isOn = st.provider === 'youtube' && st.playlist?.id === item.id && st.active
          list.append(makePlaylistRow(item, isOn, true))
        }
        body.append(list)
      } else {
        const form = document.createElement('div')
        form.className = 'rp-form'
        const customRow = document.createElement('div')
        customRow.className = 'rp-input-row'
        const urlIn = document.createElement('input')
        urlIn.id = 'rp-yt-playlist'
        urlIn.type = 'text'
        urlIn.placeholder = 'YouTube playlist or video URL'
        urlIn.setAttribute('aria-label', 'YouTube playlist or video URL')
        const goBtn = document.createElement('button')
        goBtn.type = 'button'
        goBtn.className = 'rp-btn primary rp-yt-add'
        goBtn.textContent = 'Play & Save'
        goBtn.dataset.focusKey = 'save-youtube'
        const nameIn = document.createElement('input')
        nameIn.id = 'rp-yt-name'
        nameIn.type = 'text'
        nameIn.placeholder = 'Playlist name (optional)'
        nameIn.setAttribute('aria-label', 'Optional playlist name')
        keepDraft(urlIn, 'yt-playlist')
        keepDraft(nameIn, 'yt-name')

        const playAndSave = () => {
          const parsed = parseYouTubeSource(urlIn.value)
          if (!parsed) {
            customUrlStatus = 'Paste a valid YouTube or YouTube Music playlist or video URL.'
            customUrlBad = true
            render(radio.state)
            return
          }
          customUrlStatus = ''
          customUrlBad = false
          // Saving notifies at once and re-renders: let go of the drafts first, so the sent link does not come back.
          const typed = { url: urlIn.value, name: nameIn.value }
          drafts.delete('yt-playlist')
          drafts.delete('yt-name')
          const item = typeof ytProv.addSavedPlaylist === 'function'
            ? ytProv.addSavedPlaylist(typed.url, typed.name)
            : {
                id: `yt-custom-${parsed.id}`,
                provider: 'youtube' as const,
                name: typed.name.trim() || 'YouTube Playlist',
                subtitle: parsed.kind === 'playlist' ? 'YouTube Music Playlist' : 'YouTube Stream',
                uri: parsed.uri,
                artwork: parsed.artwork,
                accent: '#FF0033',
                curated: false,
              }
          if (item) {
            clearField('rp-yt-playlist')
            clearField('rp-yt-name')
            void radio.selectPlaylist(item, { playSfx: true, showUi: true })
            render(radio.state)
          } else {
            drafts.set('yt-playlist', typed.url)
            drafts.set('yt-name', typed.name)
          }
        }
        goBtn.addEventListener('click', playAndSave)
        urlIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); playAndSave() } })
        nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); playAndSave() } })
        customRow.append(urlIn, goBtn)
        form.append(customRow, nameIn)
        body.append(form)

        if (customUrlStatus) {
          const msg = document.createElement('p')
          msg.className = customUrlBad ? 'rp-err' : 'rp-hint'
          msg.textContent = customUrlStatus
          body.append(msg)
        }

        if (provSnap.playlists.length) {
          for (const item of provSnap.playlists) {
            const isOn = st.provider === 'youtube' && st.playlist?.id === item.id && st.active
            const row = makePlaylistRow(item, isOn, true)
            if (typeof ytProv.removeSavedPlaylist === 'function') {
              const del = document.createElement('button')
              del.type = 'button'
              del.className = 'rp-preview-btn rp-yt-del'
              del.textContent = '×'
              del.setAttribute('aria-label', `Remove ${item.name}`)
              del.addEventListener('click', (e) => {
                e.stopPropagation()
                ytProv.removeSavedPlaylist(item.id)
              })
              row.querySelector('.rp-item-right')?.append(del)
            }
            list.append(row)
          }
          body.append(list)
        } else {
          const empty = document.createElement('div')
          empty.className = 'rp-empty'
          empty.textContent = 'Paste any YouTube or YouTube Music playlist link above — saved lists stay in this browser for your next drive.'
          body.append(empty)
        }
      }

      return
    }

    // Spotify or Apple Music view (when enabled)
    const provSnap = st.providers[selectedProvider]
    const provider = radio.getProvider(selectedProvider)
    const connected = provSnap.status === 'ready' || provSnap.status === 'connected'

    // Account card
    const acct = document.createElement('div')
    acct.className = 'rp-acct'
    const topRow = document.createElement('div')
    topRow.className = 'rp-acct-row'
    const info = document.createElement('div')
    info.className = 'rp-acct-info'
    const atitle = document.createElement('div')
    atitle.className = 'rp-acct-title'
    const asub = document.createElement('div')
    asub.className = 'rp-acct-sub'
    const actions = document.createElement('div')
    actions.className = 'rp-acct-actions'

    if (connected) {
      const acctLabel = provSnap.accountName && provSnap.accountName !== provSnap.name ? ` · ${provSnap.accountName}` : ''
      atitle.textContent = `${provSnap.name} Connected${acctLabel}`
      asub.textContent = selectedProvider === 'spotify'
        ? (provSnap.premium === false ? 'Free account detected (Premium required for in-browser playback)' : 'OAuth PKCE session stored strictly in this browser')
        : 'MusicKit JS v3 session active in this browser'
      const refreshBtn = document.createElement('button')
      refreshBtn.type = 'button'
      refreshBtn.dataset.focusKey = 'refresh-library'
      refreshBtn.className = 'rp-btn'
      refreshBtn.textContent = 'Refresh'
      refreshBtn.addEventListener('click', () => void provider.loadUserPlaylists())

      const discBtn = document.createElement('button')
      discBtn.type = 'button'
      discBtn.dataset.focusKey = 'disconnect'
      discBtn.className = 'rp-btn danger rp-disconnect'
      discBtn.textContent = 'Disconnect'
      discBtn.addEventListener('click', () => void provider.disconnect())
      actions.append(refreshBtn, discBtn)
    } else {
      atitle.textContent = `Connect ${provSnap.name}`
      asub.textContent = selectedProvider === 'spotify'
        ? 'OAuth 2.0 PKCE (Spotify Premium) · tokens stay in this browser'
        : 'MusicKit JS v3 · Apple Music subscription plays full tracks'
      const connBtn = document.createElement('button')
      connBtn.type = 'button'
      connBtn.dataset.focusKey = 'connect'
      connBtn.className = 'rp-btn primary rp-connect'
      connBtn.textContent = provSnap.status === 'connecting' ? 'Connecting…' : `Connect ${provSnap.name}`
      connBtn.disabled = provSnap.status === 'connecting'
      connBtn.addEventListener('click', () => {
        if (selectedProvider === 'spotify') {
          const val = (dialog?.querySelector<HTMLInputElement>('#rp-spotify-client-id')?.value ?? spotifyIdDraft).trim()
          void provider.connect(val ? { clientId: val } : undefined)
        } else {
          const val = (dialog?.querySelector<HTMLInputElement>('#rp-apple-token')?.value ?? appleTokDraft).trim()
          void provider.connect(val ? { developerToken: val } : undefined)
        }
      })
      actions.append(connBtn)
    }
    info.append(atitle, asub)
    topRow.append(info, actions)
    acct.append(topRow)

    if (!connected) {
      const form = document.createElement('div')
      form.className = 'rp-form'
      if (selectedProvider === 'spotify') {
        const inp = document.createElement('input')
        inp.id = 'rp-spotify-client-id'
        inp.type = 'text'
        inp.placeholder = 'Spotify app client ID'
        inp.setAttribute('aria-label', 'Spotify app client ID')
        inp.autocomplete = 'off'
        inp.spellcheck = false
        inp.value = spotifyIdDraft
        inp.addEventListener('input', () => { spotifyIdDraft = inp.value })
        const redir = canonicalSpotifyRedirectUri()
        const hint = document.createElement('p')
        hint.className = 'rp-hint'
        hint.append(
          document.createTextNode('Add Redirect URI in Spotify Developer Dashboard: '),
          Object.assign(document.createElement('code'), { textContent: redir.uri }),
          document.createTextNode(redir.isLocalhost ? ' (Spotify requires 127.0.0.1 instead of localhost).' : '.'),
        )
        form.append(inp, hint)
      } else {
        const inp = document.createElement('input')
        inp.id = 'rp-apple-token'
        inp.type = 'password'
        inp.placeholder = 'Apple Music developer token'
        inp.setAttribute('aria-label', 'Apple Music developer token')
        inp.autocomplete = 'off'
        inp.spellcheck = false
        inp.value = appleTokDraft
        inp.addEventListener('input', () => { appleTokDraft = inp.value })
        const hint = document.createElement('p')
        hint.className = 'rp-hint'
        hint.textContent = 'Stays in this browser only and configures Apple MusicKit JS v3 directly.'
        form.append(inp, hint)
      }
      acct.append(form)
    }

    if (provSnap.error) {
      const err = document.createElement('p')
      err.className = 'rp-err'
      err.textContent = provSnap.error
      acct.append(err)
    }
    body.append(acct)

    // Sub-tabs: Curated SF vs Your Playlists
    const tabs = document.createElement('div')
    tabs.className = 'rp-tabs'
    tabs.setAttribute('role', 'tablist')
    const curatedTab = document.createElement('button')
    curatedTab.type = 'button'
    curatedTab.className = `rp-tab${subTab === 'curated' ? ' on' : ''}`
    curatedTab.dataset.tab = 'curated'
    curatedTab.textContent = 'Curated SF'
    curatedTab.addEventListener('click', () => { subTab = 'curated'; render(radio.state) })

    const yoursTab = document.createElement('button')
    yoursTab.type = 'button'
    yoursTab.className = `rp-tab${subTab === 'yours' ? ' on' : ''}`
    yoursTab.dataset.tab = 'yours'
    yoursTab.textContent = provSnap.playlists.length ? `Your Playlists (${provSnap.playlists.length})` : 'Your Playlists'
    yoursTab.addEventListener('click', () => { subTab = 'yours'; render(radio.state) })

    tabs.append(curatedTab, yoursTab)
    body.append(tabs)

    // Optional explicit embed preview (only when user clicked Preview while disconnected)
    if (previewEmbed && !connected) {
      const wrap = document.createElement('div')
      wrap.className = 'rp-embed-wrap'
      const bar = document.createElement('div')
      bar.className = 'rp-embed-bar'
      const lbl = document.createElement('span')
      lbl.textContent = `Preview · ${previewEmbed.title}`
      const hideBtn = document.createElement('button')
      hideBtn.type = 'button'
      hideBtn.dataset.focusKey = 'close-preview'
      hideBtn.className = 'rp-preview-btn'
      hideBtn.textContent = 'Close preview'
      hideBtn.addEventListener('click', () => { previewEmbed = null; render(radio.state) })
      bar.append(lbl, hideBtn)
      const frame = document.createElement('iframe')
      frame.src = previewEmbed.url
      frame.allow = 'autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture'
      frame.loading = 'lazy'
      frame.title = `${previewEmbed.title} preview`
      wrap.append(bar, frame)
      body.append(wrap)
    }

    const list = document.createElement('div')
    list.className = 'rp-list'

    if (subTab === 'curated') {
      for (const item of CURATED_PLAYLISTS[selectedProvider]) {
        const isOn = st.provider === selectedProvider && st.playlist?.id === item.id
        list.append(makePlaylistRow(item, isOn, connected))
      }
      body.append(list)
    } else {
      if (!connected) {
        const empty = document.createElement('div')
        empty.className = 'rp-empty'
        empty.textContent = `Connect ${provSnap.name} above to load your personal playlists and Liked library while driving.`
        body.append(empty)
      } else {
        // Quick play by custom playlist URL / URI
        const customRow = document.createElement('div')
        customRow.className = 'rp-input-row'
        const urlIn = document.createElement('input')
        urlIn.id = 'rp-custom-playlist'
        urlIn.type = 'text'
        urlIn.setAttribute('aria-label', 'Playlist link')
        urlIn.placeholder = selectedProvider === 'spotify' ? 'Paste Spotify playlist link or URI…' : 'Paste Apple Music playlist link or ID…'
        keepDraft(urlIn, `custom-${selectedProvider}`)
        const goBtn = document.createElement('button')
        goBtn.type = 'button'
        goBtn.className = 'rp-btn primary'
        goBtn.textContent = 'Play'
        goBtn.dataset.focusKey = 'play-link'
        const playCustom = () => {
          const parsed = selectedProvider === 'spotify' ? parseSpotifyPlaylistUri(urlIn.value) : parseApplePlaylistId(urlIn.value)
          if (!parsed) {
            customUrlStatus = `Paste a valid ${provSnap.name} playlist URL or ID.`
            customUrlBad = true
            render(radio.state)
            return
          }
          customUrlStatus = ''
          customUrlBad = false
          drafts.delete(`custom-${selectedProvider}`)
          clearField('rp-custom-playlist')
          void radio.selectPlaylist({
            id: `custom-${parsed}`,
            provider: selectedProvider,
            name: 'Custom Playlist',
            subtitle: `${provSnap.name} · Custom`,
            uri: parsed,
            accent: provSnap.accent,
            curated: false,
          })
          render(radio.state)
        }
        goBtn.addEventListener('click', playCustom)
        urlIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); playCustom() } })
        customRow.append(urlIn, goBtn)
        body.append(customRow)
        if (customUrlStatus) {
          const msg = document.createElement('p')
          msg.className = customUrlBad ? 'rp-err' : 'rp-hint'
          msg.textContent = customUrlStatus
          body.append(msg)
        }

        if (provSnap.playlists.length) {
          for (const item of provSnap.playlists) {
            const isOn = st.provider === selectedProvider && st.playlist?.id === item.id
            list.append(makePlaylistRow(item, isOn, true))
          }
          body.append(list)
        } else {
          const empty = document.createElement('div')
          empty.className = 'rp-empty'
          empty.textContent = `No playlists loaded yet from ${provSnap.name}. Click Refresh above or paste a playlist link.`
          body.append(empty)
        }
      }
    }

  }

  const prepare = () => {
    if (!dialog) build()
    if (!unsubRadio) unsubRadio = radio.subscribe((st) => { if (dialog?.open) render(st) })
    return dialog!
  }

  const hide = () => {
    releaseInput()
    if (dialog?.open) dialog.close()
  }

  let openedPhoneForRadio = false
  let openingPhoneForRadio = false

  const showInPhone = (host: HTMLElement) => {
    if (!openingPhoneForRadio) openedPhoneForRadio = false
    const d = prepare()
    if (d.parentElement !== host) {
      hide()
      host.replaceChildren(d)
    }
    d.classList.add('rp-docked')
    render(radio.state)
    if (!d.open) d.show()
  }
  const view = { show: showInPhone, hide }
  let phone = connectPhoneRadio(input, view)?.phone

  const open = (tab?: ProviderId) => {
    const connection = connectPhoneRadio(input, view)
    phone = connection?.phone
    // Loading sound or the picker can outlast the app that requested it.
    if (connection?.takeLaunchRequest() && (!phone?.open || phone.activeAppId !== 'radio')) return
    const next = tab ?? (radio.state.active ? radio.state.provider : selectedProvider)
    if (next !== selectedProvider) {
      selectedProvider = next
      subTab = 'curated'
      customUrlStatus = ''
      previewEmbed = null
    }
    if (phone && !document.documentElement.classList.contains('first')) {
      const wasPhoneOpen = phone.open
      openingPhoneForRadio = true
      try { phone.openPhone('radio') } finally { openingPhoneForRadio = false }
      if (phone.open && phone.activeAppId === 'radio') {
        openedPhoneForRadio = !wasPhoneOpen
        return
      }
    }

    const d = prepare()
    if (d.classList.contains('rp-docked')) {
      hide()
      d.classList.remove('rp-docked')
      document.body.append(d)
    }
    render(radio.state)
    if (d.open) return
    leaveInput = input.push({ name: 'radio-picker', solid: true, text: true })
    d.showModal()
  }

  const close = () => {
    if (!dialog?.open) return
    if (dialog.classList.contains('rp-docked') && phone?.open && phone.activeAppId === 'radio') {
      if (openedPhoneForRadio) {
        openedPhoneForRadio = false
        phone.closePhone()
      } else {
        phone.goHome()
      }
    } else hide()
  }

  const toggle = () => {
    if (dialog?.open) close()
    else open()
  }

  radio.onOpenPicker((tab) => open(tab))

  return {
    open,
    close,
    toggle,
    get isOpen() { return !!dialog?.open },
    dispose() {
      close()
      connectPhoneRadio(input, null)
      unsubRadio?.()
      unsubRadio = null
      radio.onOpenPicker(null)
      visualViewport?.removeEventListener('resize', fitViewport)
      dialog?.remove()
      dialog = null
      styleEl?.remove()
      styleEl = null
    },
  }
}
