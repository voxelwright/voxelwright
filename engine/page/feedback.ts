// Frictionless in-game feedback & bug reporter (#64, #1338).
// Zero visible DOM while closed (strictly obeying game-hud / sf-hud.mjs clear-body rules).
// Opens via F8, the Settings panel "Report bug" button, or `/bug <note>` typed directly in the ask bar.
// Immediately freeze-captures the WebGPU canvas (canvas only — never HTML DOM/API keys), crosshair pick,
// and the last 30 s black-box trace before the user even finishes typing.
import { actions } from './actions.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import type { FeedbackPayload, Recorder } from './recorder.ts'

export interface FeedbackUi {
  open(prefill?: string): Promise<void>
  close(): void
  submit(message: string, category?: string, pin?: readonly [number, number] | null): Promise<{ sent: boolean; queued?: boolean; id?: string; payload: FeedbackPayload }>
  readonly isOpen: boolean
}

const CATEGORIES = [
  ['spot', 'This spot looks wrong', 'Spot wrong', 'Spot wrong'],
  ['bug', 'Bug / glitch', 'Bug / glitch', 'Bug'],
  ['feature', 'Request a place / feature', 'Feature', 'Feature'],
] as const

const KEYBOARD_BELOW = 0.72
const TIGHT_BELOW = 320

const STYLE = /* css */ `
/* Global modal HUD suppression (#1338): hides #minimap and live HUD chrome cleanly while any modal is open. */
html[data-vx-modal-open="1"] :is(#minimap, #hud, #aim, #tools, #boom, #where, #lobby-tag, [data-panel="drive-hud"], [data-panel="stunts"], [data-panel="living"], [data-panel="summon"], [data-panel="phone-trigger"], [data-panel="radio-trigger"], [data-panel="radio-toast"], [data-panel="radio-yt"], [data-panel="phone-toast"], [data-panel="ammo-vitals"], [data-panel="wand-take"], [data-panel="awp-scope"], [data-panel="optic-scope"], [data-panel="hitmarker"], #card, #ask, #notices, #said, #cues) {
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
}
html.feedback-open body > :not(#over, canvas, script, style),
html.feedback-open #over > :not([data-panel="feedback"]) {
  opacity: 0 !important;
  pointer-events: none !important;
}

[data-panel="feedback"] {
  --_verm: var(--vx-vermilion, #ff4f24);
  --_verm-hi: var(--vx-vermilion-hi, #ff7a55);
  --_verm-lo: var(--vx-vermilion-lo, #b8300f);
  --_verm-glow: var(--vx-vermilion-glow, rgb(255 79 36 / 0.55));
  --_verm-bounce: var(--vx-vermilion-bounce, rgb(255 79 36 / 0.22));
  --_go: var(--vx-hw-go, #36d977);
  --_ink: #eef2f6;
  --_ink-dim: rgb(214 224 234 / 0.66);
  --_well: #090c10;
  --_rule: rgb(255 255 255 / 0.11);
  position: fixed;
  inset: 0;
  z-index: 40;
  box-sizing: border-box;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgb(8 11 16 / 0.58);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  pointer-events: auto;
  font: 400 14px/1.4 var(--vx-font, -apple-system, system-ui, sans-serif);
  color: var(--_ink);
}
[data-panel="feedback"][hidden] { display: none !important; }
[data-panel="feedback"] * { box-sizing: border-box; }

[data-panel="feedback"] .fb-card {
  position: relative;
  width: min(700px, calc(100vw - 28px));
  max-height: calc(100vh - 32px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 15px 18px 16px;
  border-radius: 6px;
  background: linear-gradient(180deg, rgb(32 36 42 / 0.92) 0%, rgb(19 22 27 / 0.96) 100%);
  border: 1px solid rgb(255 255 255 / 0.15);
  box-shadow:
    0 1px 0 rgb(255 255 255 / 0.14) inset,
    0 -1px 0 rgb(0 0 0 / 0.85) inset,
    0 22px 54px rgb(0 0 0 / 0.65);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
[data-panel="feedback"] .fb-card:focus { outline: none; }

/* Corner bolts & milled horizontal grooves (UI v1 machined smoked-glass hardware). */
[data-panel="feedback"] .fb-bolt {
  position: absolute;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: linear-gradient(135deg, #68717d, #1f2329);
  box-shadow: 0 0 0 1px rgb(0 0 0 / 0.65), 0 0.5px 1px rgb(0 0 0 / 0.75) inset;
  pointer-events: none;
  z-index: 2;
}
[data-panel="feedback"] .fb-bolt::after {
  content: "";
  position: absolute;
  inset: 1.5px;
  background: rgb(0 0 0 / 0.65);
  clip-path: polygon(50% 0, 100% 25%, 100% 75%, 50% 100%, 0 75%, 0 25%);
}
[data-panel="feedback"] .fb-bolt.tl { top: 4.5px; left: 4.5px; }
[data-panel="feedback"] .fb-bolt.tr { top: 4.5px; right: 4.5px; }
[data-panel="feedback"] .fb-bolt.bl { bottom: 4.5px; left: 4.5px; }
[data-panel="feedback"] .fb-bolt.br { bottom: 4.5px; right: 4.5px; }

[data-panel="feedback"] .fb-groove {
  display: block;
  width: 100%;
  height: 2px;
  margin: 0;
  border: 0;
  flex: none;
  background: linear-gradient(180deg, rgb(0 0 0 / 0.82) 0 1px, rgb(255 255 255 / 0.08) 1px 2px);
}

/* Header */
[data-panel="feedback"] .fb-head {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
[data-panel="feedback"] h2 {
  margin: 0;
  margin-right: auto;
  font: 700 13px/1.15 var(--vx-font, -apple-system, system-ui, sans-serif);
  letter-spacing: 0.045em;
  text-transform: uppercase;
  color: #f3f6fa;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
[data-panel="feedback"] .fb-brand {
  color: rgb(212 222 232 / 0.64);
  font-weight: 600;
}
[data-panel="feedback"] .fb-hint {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  font: 600 10.5px/1 var(--vx-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  letter-spacing: 0.055em;
  text-transform: uppercase;
  color: var(--_ink-dim);
}
[data-panel="feedback"] .fb-hint-mob,
[data-panel="feedback"] .fb-hint-kbd,
[data-panel="feedback"] .fb-hint-land { display: none; }
[data-panel="feedback"] .fb-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--_go);
  box-shadow: 0 0 7px rgb(54 217 119 / 0.72);
}
[data-panel="feedback"] .fb-close {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border-radius: 4px;
  border: 1px solid rgb(255 255 255 / 0.13);
  background: linear-gradient(180deg, #323740 0%, #1f2329 100%);
  color: #dfe6ef;
  cursor: pointer;
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.12) inset, 0 2px 0 #0a0c0f;
  -webkit-tap-highlight-color: transparent;
}
[data-panel="feedback"] .fb-close::before {
  content: "";
  position: absolute;
  inset: min(0px, calc((100% - 44px) / 2));
  min-width: 44px;
  min-height: 44px;
}
[data-panel="feedback"] .fb-close:focus-visible { outline: 2px solid #f4f7fa; outline-offset: 2px; }
[data-panel="feedback"] .fb-close:active { transform: translateY(1px); }

/* Recessed viewfinder */
[data-panel="feedback"] .fb-shot-wrap {
  position: relative;
  border-radius: 4px;
  padding: 3px;
  background: #07090d;
  border: 1px solid var(--_rule);
  box-shadow: 0 2px 8px rgb(0 0 0 / 0.88) inset, 0 1px 0 rgb(255 255 255 / 0.06);
  cursor: crosshair;
  aspect-ratio: 16 / 9;
  display: grid;
  place-items: center;
}
[data-panel="feedback"] .fb-shot-frame {
  position: relative;
  width: 100%;
  height: 100%;
  border-radius: 2.5px;
  overflow: hidden;
  background: #05070a;
  display: grid;
  place-items: center;
}
[data-panel="feedback"] .fb-shot {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}
[data-panel="feedback"] .fb-shot[hidden] { display: none; }
[data-panel="feedback"] .fb-pin {
  position: absolute;
  width: 32px;
  height: 32px;
  margin: -16px 0 0 -16px;
  pointer-events: none;
  filter: drop-shadow(0 0 6px rgb(255 79 36 / 0.85)) drop-shadow(0 1px 2px rgb(0 0 0 / 0.9));
}
[data-panel="feedback"] .fb-shot-cap {
  position: absolute;
  left: 10px;
  bottom: 10px;
  padding: 3px 8px;
  border-radius: 3px;
  background: rgb(10 13 18 / 0.84);
  border: 1px solid rgb(255 255 255 / 0.14);
  font: 600 10px/1.2 var(--vx-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #e4eaf2;
  pointer-events: none;
}
[data-panel="feedback"] .fb-thumb-info { display: none; }

/* Tactile category bank */
[data-panel="feedback"] .fb-cats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
[data-panel="feedback"] .fb-cats button {
  position: relative;
  appearance: none;
  border: 1px solid rgb(255 255 255 / 0.11);
  border-radius: 4px;
  padding: 9px 10px;
  background: linear-gradient(180deg, #2b2f37 0%, #1c1f25 100%);
  color: #d6dee8;
  font: 600 11px/1.15 var(--vx-font, -apple-system, system-ui, sans-serif);
  letter-spacing: 0.055em;
  text-transform: uppercase;
  text-align: center;
  cursor: pointer;
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.11) inset, 0 2px 0 #0b0d10, 0 2px 6px rgb(0 0 0 / 0.36);
  -webkit-tap-highlight-color: transparent;
  transition: transform 80ms ease-out, border-color 110ms ease-out, box-shadow 110ms ease-out;
}
[data-panel="feedback"] .fb-cats button:active { transform: translateY(1px); }
[data-panel="feedback"] .fb-cats button:focus-visible { outline: 2px solid #f4f7fa; outline-offset: 2px; }
[data-panel="feedback"] .fb-cats button.on {
  background: linear-gradient(180deg, #3b241e 0%, #241714 100%);
  border-color: rgb(255 79 36 / 0.72);
  color: #ffffff;
  box-shadow:
    inset 0 2.5px 0 var(--_verm),
    0 0 12px var(--_verm-bounce),
    0 1px 0 #0b0d10;
}

/* Recessed OLED note input (always >= 16 px to avoid iOS Safari auto-zoom) */
[data-panel="feedback"] input.fb-text {
  width: 100%;
  padding: 10px 12px;
  border-radius: 4px;
  border: 1.5px solid rgb(255 255 255 / 0.14);
  background: var(--_well);
  color: #f4f7fb;
  font-size: 16px;
  font-weight: 500;
  line-height: 1.3;
  font-family: var(--vx-font, -apple-system, system-ui, sans-serif);
  outline: none;
  user-select: text;
  -webkit-user-select: text;
  box-shadow: 0 2px 6px rgb(0 0 0 / 0.88) inset;
  transition: border-color 110ms ease-out, box-shadow 110ms ease-out;
}
[data-panel="feedback"] input.fb-text::placeholder { color: rgb(188 200 214 / 0.54); }
[data-panel="feedback"] input.fb-text:focus {
  border-color: var(--_verm);
  box-shadow:
    0 0 0 1px rgb(255 79 36 / 0.42),
    0 0 12px var(--_verm-bounce),
    0 2px 6px rgb(0 0 0 / 0.88) inset;
}

/* Recessed telemetry strip */
[data-panel="feedback"] .fb-meta {
  padding: 6px 10px;
  border-radius: 3px;
  background: #0b0e13;
  border: 1px solid rgb(255 255 255 / 0.07);
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.78) inset;
  font: 500 10.5px/1.35 var(--vx-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: rgb(186 200 216 / 0.72);
  overflow-wrap: anywhere;
}
[data-panel="feedback"] .fb-meta-short { display: none; }

[data-panel="feedback"] .fb-status {
  margin: 0;
  font-size: 12.5px;
  color: #ff9c6e;
}

/* Footer */
[data-panel="feedback"] .fb-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
[data-panel="feedback"] .fb-row button {
  appearance: none;
  min-height: 36px;
  padding: 7px 14px;
  border-radius: 4px;
  border: 1px solid rgb(255 255 255 / 0.11);
  background: linear-gradient(180deg, #2d323a 0%, #1d2127 100%);
  color: #dce4ee;
  font: 600 11.5px/1 var(--vx-font, -apple-system, system-ui, sans-serif);
  letter-spacing: 0.055em;
  text-transform: uppercase;
  cursor: pointer;
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.11) inset, 0 2px 0 #0a0c0f;
  -webkit-tap-highlight-color: transparent;
}
[data-panel="feedback"] .fb-row button.go {
  margin-left: auto;
  background: linear-gradient(180deg, var(--_verm-hi) 0%, var(--_verm) 46%, #df3d16 100%);
  border-color: rgb(255 186 164 / 0.36);
  color: #ffffff;
  font-weight: 700;
  box-shadow:
    0 1px 0 rgb(255 224 212 / 0.34) inset,
    0 2px 0 var(--_verm-lo),
    0 4px 12px rgb(255 79 36 / 0.35);
}
[data-panel="feedback"] .fb-row button:focus-visible { outline: 2px solid #f4f7fa; outline-offset: 2px; }
[data-panel="feedback"] .fb-row button:active:not(:disabled) { transform: translateY(1px); }
[data-panel="feedback"] .fb-row button:disabled { opacity: 0.5; cursor: default; }

[data-panel="feedback"] .fb-break { display: none; }

@media (hover: hover) and (pointer: fine) {
  [data-panel="feedback"] .fb-close:hover,
  [data-panel="feedback"] .fb-cats button:hover:not(.on),
  [data-panel="feedback"] .fb-row button:hover:not(:disabled):not(.go) { filter: brightness(1.12); }
  [data-panel="feedback"] .fb-row button.go:hover:not(:disabled) { filter: brightness(1.07); }
}

/* ── Touch / iOS Safari visualViewport layouts ── */
@media (pointer: coarse) {
  [data-panel="feedback"] {
    inset: auto;
    left: 0;
    right: 0;
    top: var(--fb-top, 0px);
    height: var(--fb-height, 100dvh);
    padding: max(8px, env(safe-area-inset-top, 0px)) max(10px, env(safe-area-inset-right, 0px)) max(8px, env(safe-area-inset-bottom, 0px)) max(10px, env(safe-area-inset-left, 0px));
    display: grid;
    place-items: center;
  }
  [data-panel="feedback"] .fb-card {
    width: 100%;
    max-width: 520px;
    max-height: 100%;
    padding: 13px 15px 13px;
    gap: 8px;
  }
  [data-panel="feedback"] .fb-brand,
  [data-panel="feedback"] .fb-esc,
  [data-panel="feedback"] .fb-hint-full { display: none; }
  [data-panel="feedback"] .fb-hint-mob { display: inline; }

  [data-panel="feedback"] .fb-head {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-rows: auto auto;
    align-items: center;
    column-gap: 8px;
    row-gap: 3px;
  }
  [data-panel="feedback"] .fb-head h2 { grid-column: 1; grid-row: 1; font-size: 13.5px; }
  [data-panel="feedback"] .fb-head .fb-hint { grid-column: 1; grid-row: 2; justify-self: start; }
  [data-panel="feedback"] .fb-head .fb-close { grid-column: 2; grid-row: 1 / span 2; }

  [data-panel="feedback"] .fb-shot-wrap {
    flex: 1 1 auto;
    min-height: 100px;
    max-height: 220px;
    aspect-ratio: 16 / 9;
    cursor: pointer;
  }
  [data-panel="feedback"] .fb-shot-cap { left: 50%; transform: translateX(-50%); white-space: nowrap; bottom: 8px; }

  /* Portrait stacked tactile category keys with left vertical Vermilion LED bar. */
  [data-panel="feedback"] .fb-cats {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  [data-panel="feedback"] .fb-cats button {
    min-height: 40px;
    padding: 8px 14px;
  }
  [data-panel="feedback"] .fb-cats button.on {
    box-shadow: 0 0 12px var(--_verm-bounce), 0 1px 0 #0b0d10;
  }
  [data-panel="feedback"] .fb-cats button.on::before {
    content: "";
    position: absolute;
    left: 8px;
    top: 22%;
    bottom: 22%;
    width: 3px;
    border-radius: 2px;
    background: var(--_verm);
    box-shadow: 0 0 7px var(--_verm-glow);
  }

  [data-panel="feedback"] input.fb-text { min-height: 44px; }
  [data-panel="feedback"] .fb-row { display: flex; flex-wrap: nowrap; gap: 8px; }
  [data-panel="feedback"] .fb-row button { flex: 1 1 0; min-height: 44px; margin-left: 0; }
  [data-panel="feedback"] .fb-row button.go { margin-left: 0; }

  /* ── Mobile Portrait + Keyboard Open (data-vx-kbd="1"): 56 px thumbnail bar + 3-col category row ── */
}
@media (pointer: coarse) and (orientation: portrait) {
  [data-panel="feedback"][data-vx-kbd="1"] {
    padding: max(6px, env(safe-area-inset-top, 0px)) max(8px, env(safe-area-inset-right, 0px)) max(6px, env(safe-area-inset-bottom, 0px)) max(8px, env(safe-area-inset-left, 0px));
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-card {
    height: auto;
    max-height: 100%;
    padding: 12px 14px 12px;
    row-gap: 7px;
    column-gap: 8px;
    overflow: hidden;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-mob { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-kbd {
    display: inline-block;
    padding: 2px 5px;
    border-radius: 2px;
    background: rgb(54 217 119 / 0.14);
    border: 1px solid rgb(54 217 119 / 0.36);
    color: #6df0a0;
    font-size: 9.5px;
    line-height: 1;
  }

  /* Collapsed 56 px tappable thumbnail bar */
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-wrap {
    flex: none;
    height: 56px;
    min-height: 56px;
    max-height: 56px;
    aspect-ratio: auto;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 10px 4px 4px;
    background: linear-gradient(180deg, #161a20 0%, #0e1116 100%);
    cursor: pointer;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-frame {
    width: 85px;
    height: 46px;
    flex: none;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-pin {
    width: 20px;
    height: 20px;
    margin: -10px 0 0 -10px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-cap { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-thumb-info {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
    min-width: 0;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-thumb-title {
    font: 600 12px/1.2 var(--vx-font, -apple-system, system-ui, sans-serif);
    color: #eef2f6;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-thumb-title span {
    font-weight: 400;
    color: var(--_ink-dim);
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-thumb-change {
    font: 500 11px/1.1 var(--vx-font, -apple-system, system-ui, sans-serif);
    color: var(--_ink-dim);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  /* Compact 3-button category row */
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button {
    min-height: 32px;
    padding: 6px 8px;
    font-size: 10px;
    letter-spacing: 0.04em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button .fb-cat-txt { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button::after { content: attr(data-short); }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button.on { padding-left: 14px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button.on::before { left: 5px; }

  [data-panel="feedback"][data-vx-kbd="1"] input.fb-text {
    min-height: 54px;
  }

  [data-panel="feedback"][data-vx-kbd="1"] .fb-head { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-groove.g1 { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-wrap { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"] input.fb-text { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-status { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-groove.g2 { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-meta {
    grid-column: 1;
    padding: 0 2px;
    border: 0;
    background: transparent;
    box-shadow: none;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-meta-full { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-meta-short { display: inline; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row { grid-column: 2; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row button { flex: none; min-height: 40px; padding: 7px 12px; }

  /* Extra-tight upright screens (e.g. 375x560 w/ 270px keyboard) */
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight { padding: 4px 6px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-card { padding: 10px 13px 8px; row-gap: 4px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-groove { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-head { row-gap: 1px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-close { width: 28px; height: 28px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-cats button { min-height: 30px; padding: 4px 6px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-cats button.on { padding-left: 12px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight input.fb-text { min-height: 44px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-meta { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-row { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-row button { flex: 1 1 0; min-height: 40px; }
}

/* ── Mobile Landscape (Keyboard Closed): 44% / 56% 2-column split with zero vertical scroll ── */
@media (pointer: coarse) and (orientation: landscape) {
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-card {
    max-width: min(820px, 100%);
    height: 100%;
    padding: 8px 12px 10px;
    display: grid;
    grid-template-columns: minmax(0, 44fr) minmax(0, 56fr);
    grid-template-rows: auto auto auto auto auto minmax(0, 1fr) auto;
    grid-template-areas:
      "head head"
      "g1 g1"
      "shot cats"
      "shot text"
      "shot status"
      "shot meta"
      "shot row";
    column-gap: 12px;
    row-gap: 6px;
    overflow: hidden;
  }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-head {
    grid-area: head;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-head h2 { margin-right: 0; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-head .fb-hint { margin-right: auto; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-close { width: 28px; height: 28px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-groove.g1 { grid-area: g1; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-groove.g2 { display: none; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-shot-wrap {
    grid-area: shot;
    height: 100%;
    min-height: 0;
    max-height: none;
    aspect-ratio: auto;
  }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-cats { grid-area: cats; gap: 4px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-cats button { min-height: 32px; padding: 5px 12px; font-size: 10.5px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) input.fb-text { grid-area: text; min-height: 40px; padding: 7px 10px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-status { grid-area: status; font-size: 11.5px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-meta { grid-area: meta; min-height: 0; padding: 4px 8px; overflow: hidden; align-self: start; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-row { grid-area: row; align-self: end; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-row button { min-height: 40px; }

  /* ── Mobile Landscape + Keyboard Open (data-vx-kbd="1"): razor-compact 2-row inline composer ── */
  [data-panel="feedback"][data-vx-kbd="1"] {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: stretch;
    padding: 0;
    background: rgb(8 11 16 / 0.38);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-card {
    max-width: none;
    width: 100%;
    height: auto;
    max-height: 100%;
    border-radius: 0;
    border-inline: 0;
    border-bottom: 0;
    padding: 3px max(10px, env(safe-area-inset-right, 0px)) 3px max(10px, env(safe-area-inset-left, 0px));
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: 3px 8px;
    overflow: hidden;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-bolt,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-groove,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-meta,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-cap,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-thumb-info,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cancel { display: none; }

  /* Row 1: REPORT WHAT LOOKS OFF · ● 30S CAPTURED · compact category pills · × */
  [data-panel="feedback"][data-vx-kbd="1"] .fb-head { display: contents; }
  [data-panel="feedback"][data-vx-kbd="1"] h2 { order: 1; flex: none; margin-right: 0; font-size: 11px; letter-spacing: 0.05em; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint { order: 2; flex: none; margin-right: auto; font-size: 10px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-kbd,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-mob { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-land { display: inline; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats {
    order: 3;
    flex: none;
    display: flex;
    gap: 4px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button {
    min-height: 24px;
    padding: 3px 9px;
    border-radius: 12px;
    font-size: 10px;
    letter-spacing: 0.04em;
    white-space: nowrap;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button .fb-cat-txt { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button::after { content: attr(data-short-land); }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button.on {
    background: linear-gradient(180deg, var(--_verm-hi) 0%, var(--_verm) 50%, #df3d16 100%);
    border-color: rgb(255 186 164 / 0.45);
    color: #ffffff;
    box-shadow: 0 0 8px var(--_verm-bounce);
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats button.on::before { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-close {
    order: 4;
    flex: none;
    width: 26px;
    height: 26px;
    background: transparent;
    border-color: transparent;
    box-shadow: none;
  }
  /* Keep 26px strip hit target clear of SEND directly below it. */
  [data-panel="feedback"][data-vx-kbd="1"] .fb-close::before { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-break { display: block; flex: 0 0 100%; height: 0; order: 5; margin-block: -2px; }

  /* Row 2: [thumbnail] + [>=16px input] + [SEND] */
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-wrap {
    order: 6;
    flex: none;
    width: 72px;
    height: 40px;
    min-height: 40px;
    max-height: 40px;
    padding: 2px;
    display: grid;
    place-items: center;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-frame { width: 100%; height: 100%; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-pin { width: 20px; height: 20px; margin: -10px 0 0 -10px; }
  [data-panel="feedback"][data-vx-kbd="1"] input.fb-text {
    order: 7;
    flex: 1 1 0;
    width: auto;
    min-width: 150px;
    min-height: 40px;
    max-height: 44px;
    padding: 8px 10px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row { order: 8; flex: none; gap: 6px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row button { flex: none; min-height: 40px; padding: 6px 14px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-status { order: 9; flex: 1 0 100%; font-size: 11px; line-height: 1.15; }
}

@media (prefers-reduced-transparency: reduce) {
  [data-panel="feedback"] { background: rgb(10 13 18 / 0.94); backdrop-filter: none; -webkit-backdrop-filter: none; }
  [data-panel="feedback"] .fb-card { background: #16191f; }
}
html[data-vx-solid="1"] [data-panel="feedback"] { background: rgb(10 13 18 / 0.94); backdrop-filter: none; -webkit-backdrop-filter: none; }
html[data-vx-solid="1"] [data-panel="feedback"] .fb-card { background: #16191f; }

@media (prefers-contrast: more) {
  [data-panel="feedback"] .fb-card { border-color: rgb(255 255 255 / 0.65); }
  [data-panel="feedback"] .fb-cats button,
  [data-panel="feedback"] .fb-row button,
  [data-panel="feedback"] input.fb-text { border-color: rgb(255 255 255 / 0.55); }
}

@media (prefers-reduced-motion: reduce) {
  [data-panel="feedback"] .fb-cats button,
  [data-panel="feedback"] input.fb-text { transition: none; }
}
html[data-vx-motion="reduce"] [data-panel="feedback"] .fb-cats button,
html[data-vx-motion="reduce"] [data-panel="feedback"] input.fb-text { transition: none; }
`

const RETICLE_SVG = `<svg viewBox="0 0 32 32" width="100%" height="100%" aria-hidden="true">
  <circle cx="16" cy="16" r="10.5" fill="none" stroke="#ff4f24" stroke-width="2"/>
  <circle cx="16" cy="16" r="5" fill="none" stroke="#ff7a55" stroke-width="1.25" opacity="0.85"/>
  <path d="M16 1.5v5.5M16 25v5.5M1.5 16H7M25 16h5.5" stroke="#ff4f24" stroke-width="2" stroke-linecap="round"/>
  <circle cx="16" cy="16" r="2.2" fill="#ffd8cc"/>
</svg>`

const CLOSE_SVG = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>`

/**
 * Maps a click inside an `object-fit: contain` image box to normalized `[u, v]` image coordinates (0..1) and
 * overlay percentages `(leftPct, topPct)` inside the box, so portrait screenshots never misplace pins (#394).
 */
export function imagePinFromClick(
  box: { left: number; top: number; width: number; height: number },
  natural: { width: number; height: number },
  clientX: number,
  clientY: number,
): { u: number; v: number; leftPct: number; topPct: number } | null {
  if (box.width <= 0 || box.height <= 0) return null
  let drawnW = box.width, drawnH = box.height, offX = 0, offY = 0
  if (natural.width > 0 && natural.height > 0) {
    const scale = Math.min(box.width / natural.width, box.height / natural.height)
    drawnW = natural.width * scale
    drawnH = natural.height * scale
    offX = (box.width - drawnW) / 2
    offY = (box.height - drawnH) / 2
  }
  if (drawnW <= 0 || drawnH <= 0) return null
  const u = Math.max(0, Math.min(1, (clientX - box.left - offX) / drawnW))
  const v = Math.max(0, Math.min(1, (clientY - box.top - offY) / drawnH))
  return {
    u: Math.round(u * 1000) / 1000,
    v: Math.round(v * 1000) / 1000,
    leftPct: ((offX + u * drawnW) / box.width) * 100,
    topPct: ((offY + v * drawnH) / box.height) * 100,
  }
}

const downloadJson = (filename: string, data: unknown) => {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

export function feedbackUi(o: { hud: Hud; input: Input; recorder: Recorder }): FeedbackUi {
  const panel = o.hud.panel('feedback')
  panel.hidden = true
  const style = document.createElement('style')
  style.textContent = STYLE
  document.head.append(style)

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
    const e = document.createElement(tag)
    if (cls) e.className = cls
    if (text) e.textContent = text
    return e
  }

  const touch = typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)') : null
  const POINT_AT = () => `${touch?.matches ? 'Tap' : 'Click'} image to point at a spot`

  const card = el('div', 'fb-card')
  card.tabIndex = -1
  card.setAttribute('role', 'dialog')
  card.setAttribute('aria-modal', 'true')
  card.setAttribute('aria-label', 'Report what looks off')

  for (const pos of ['tl', 'tr', 'bl', 'br']) {
    const bolt = el('span', `fb-bolt ${pos}`)
    bolt.setAttribute('aria-hidden', 'true')
    card.append(bolt)
  }

  const head = el('div', 'fb-head')
  const titleEl = el('h2')
  const brandEl = el('span', 'fb-brand', 'VOXELWRIGHT ')
  brandEl.append(el('span', 'fb-slash', '/ '))
  titleEl.append(brandEl, 'Report what looks off')

  const hintEl = el('span', 'fb-hint')
  const dotEl = el('span', 'fb-dot')
  dotEl.setAttribute('aria-hidden', 'true')
  const hintFull = el('span', 'fb-hint-full')
  const hintMob = el('span', 'fb-hint-mob', 'Canvas + 30s captured')
  const hintKbd = el('span', 'fb-hint-kbd', '30S')
  const hintLand = el('span', 'fb-hint-land', '30s captured')
  hintEl.append(dotEl, hintFull, hintMob, hintKbd, hintLand)

  const closeBtn = el('button', 'fb-close')
  closeBtn.type = 'button'
  closeBtn.setAttribute('aria-label', 'Close report')
  closeBtn.innerHTML = CLOSE_SVG
  head.append(titleEl, hintEl, closeBtn)

  const syncHintFull = () => {
    hintFull.textContent = `${actions.glyph('feedback', 'keyboard')} · canvas + last 30s captured`
  }
  syncHintFull()

  const groove1 = el('hr', 'fb-groove g1')
  groove1.setAttribute('aria-hidden', 'true')

  const shotWrap = el('div', 'fb-shot-wrap')
  const shotFrame = el('div', 'fb-shot-frame')
  const shotImg = el('img', 'fb-shot')
  shotImg.alt = 'Frozen game frame'
  const pinDot = el('span', 'fb-pin')
  pinDot.innerHTML = RETICLE_SVG
  pinDot.hidden = true
  shotFrame.append(shotImg, pinDot)

  const shotCap = el('span', 'fb-shot-cap', POINT_AT())

  const thumbInfo = el('div', 'fb-thumb-info')
  const thumbTitle = el('div', 'fb-thumb-title')
  const thumbSub = el('span', 'fb-thumb-change', 'Change')
  thumbInfo.append(thumbTitle, thumbSub)

  const syncThumbSummary = () => {
    thumbTitle.replaceChildren()
    const lead = document.createElement('strong')
    const captured = !!frozen?.screenshot
    lead.textContent = pin ? 'SPOT PINNED' : captured ? 'FRAME CAPTURED' : 'CAPTURING FRAME…'
    const tail = document.createElement('span')
    tail.textContent = pin ? ' · Tap to adjust' : captured ? ' · Tap to pin' : ''
    thumbTitle.append(lead, tail)
  }

  shotWrap.append(shotFrame, shotCap, thumbInfo)

  const catsRow = el('div', 'fb-cats')
  catsRow.setAttribute('role', 'group')
  catsRow.setAttribute('aria-label', 'Report type')
  const catButtons = new Map<string, HTMLButtonElement>()
  let selectedCat = ''
  const labelForCat = (cat: string) => CATEGORIES.find(([id]) => id === cat)?.[1] ?? ''
  const syncSendLabel = () => {
    if (busy) return
    const isLandKbd = document.documentElement.dataset.vxKbd === '1'
      && typeof matchMedia === 'function'
      && matchMedia('(pointer: coarse) and (orientation: landscape)').matches
    if (isLandKbd) {
      sendBtn.textContent = 'Send'
      return
    }
    sendBtn.textContent = pin ? 'Send pin' : selectedCat === 'feature' ? 'Send request' : 'Send report'
  }
  for (const [id, label, shortLabel, landLabel] of CATEGORIES) {
    const b = el('button')
    b.type = 'button'
    b.dataset.short = shortLabel
    b.dataset.shortLand = landLabel
    b.append(el('span', 'fb-cat-txt', label))
    b.setAttribute('aria-pressed', 'false')
    b.addEventListener('click', () => {
      selectedCat = selectedCat === id ? '' : id
      for (const [k, btn] of catButtons) {
        const on = k === selectedCat
        btn.classList.toggle('on', on)
        btn.setAttribute('aria-pressed', on ? 'true' : 'false')
      }
      statusLine.hidden = true
      syncSendLabel()
    })
    catButtons.set(id, b)
    catsRow.append(b)
  }

  const rowBreak = el('div', 'fb-break')
  rowBreak.setAttribute('aria-hidden', 'true')

  const textIn = el('input', 'fb-text')
  textIn.type = 'text'
  textIn.maxLength = 2000
  textIn.placeholder = 'Optional note (e.g. floating wall · car clipped curb · add Ferry Building)'
  textIn.setAttribute('aria-label', 'Optional note')

  const metaLine = el('div', 'fb-meta')
  const metaFull = el('span', 'fb-meta-full')
  const metaShort = el('span', 'fb-meta-short')
  metaLine.append(metaFull, metaShort)

  const statusLine = el('p', 'fb-status')
  statusLine.hidden = true

  const groove2 = el('hr', 'fb-groove g2')
  groove2.setAttribute('aria-hidden', 'true')

  const actionRow = el('div', 'fb-row')
  const dlBtn = el('button', '', 'Download .json')
  dlBtn.type = 'button'
  dlBtn.hidden = true
  const cancelBtn = el('button', 'fb-cancel', 'Cancel')
  cancelBtn.append(el('span', 'fb-esc', ' [ESC]'))
  cancelBtn.type = 'button'
  const sendBtn = el('button', 'go', 'Send report')
  sendBtn.type = 'button'
  actionRow.append(dlBtn, cancelBtn, sendBtn)

  card.append(head, groove1, shotWrap, catsRow, rowBreak, textIn, metaLine, statusLine, groove2, actionRow)
  panel.append(card)

  let leave: (() => void) | null = null
  let frozen: FeedbackPayload | null = null
  let pin: [number, number] | null = null
  let busy = false
  let openToken = 0
  let pendingCapture: Promise<void> | null = null
  let prevFocus: HTMLElement | null = null
  // Keep typed text & selected category across backdrop clicks / Escape / Cancel (#384); clear only on send or download.
  let draftText = ''
  let draftCat = ''
  syncThumbSummary()

  const syncCatButtons = () => {
    for (const [k, btn] of catButtons) {
      const on = k === selectedCat
      btn.classList.toggle('on', on)
      btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    }
    syncSendLabel()
  }

  const clearDraft = () => {
    draftText = ''
    draftCat = ''
    selectedCat = ''
    syncCatButtons()
    textIn.value = ''
  }

  const isKbd = () => document.documentElement.dataset.vxKbd === '1'

  // With `interactive-widget=resizes-content` (index.html) Android shrinks `innerHeight` along with the keyboard, so the
  // height without it is remembered, one per width (a turned phone is another width).
  const tallest = new Map<number, number>()
  const noteHeight = () => { tallest.set(innerWidth, Math.max(innerHeight, tallest.get(innerWidth) ?? 0)) }
  if (typeof innerHeight === 'number') {
    noteHeight()
    addEventListener('resize', noteHeight)
  }

  /** Fits the report to what can be seen of the page now: a phone's keyboard takes the bottom of the visual viewport. */
  const fit = () => {
    if (panel.hidden || !panel.isConnected) {
      if (!panel.isConnected) close()
      return
    }
    const vv = window.visualViewport
    const h = vv?.height && vv.height > 0 ? vv.height : innerHeight
    noteHeight()
    // Only while typing by touch: a desktop window made shorter is not a keyboard.
    const typing = document.activeElement === textIn && !!touch?.matches
    const kbd = h < (typing ? tallest.get(innerWidth) ?? innerHeight : innerHeight) * KEYBOARD_BELOW
    panel.style.setProperty('--fb-top', `${Math.max(0, vv?.offsetTop ?? 0)}px`)
    panel.style.setProperty('--fb-height', `${h}px`)
    if (kbd) {
      document.documentElement.dataset.vxKbd = '1'
      panel.dataset.vxKbd = '1'
    } else {
      delete document.documentElement.dataset.vxKbd
      delete panel.dataset.vxKbd
    }
    panel.classList.toggle('fb-tight', kbd && h < TIGHT_BELOW)
    syncSendLabel()
  }

  // A bundle waiting to be downloaded may exist nowhere else: it stays open for a page restored from the back cache.
  const onPageHide = () => { if (dlBtn.hidden) close() }

  // Everything beside the report is inert while it is open: unseen is out of reach, and Tab stays inside the dialog.
  let stilled: HTMLElement[] = []
  const still = () => {
    for (let node: HTMLElement = panel; node.parentElement && node !== document.body; node = node.parentElement) {
      for (const other of node.parentElement.children) {
        if (other !== node && other instanceof HTMLElement && !other.inert) { other.inert = true; stilled.push(other) }
      }
    }
  }
  const show = () => {
    panel.hidden = false
    still()
    document.documentElement.dataset.vxModalOpen = '1'
    document.documentElement.classList.add('feedback-open')
    syncHintFull()
    window.visualViewport?.addEventListener('resize', fit)
    window.visualViewport?.addEventListener('scroll', fit)
    addEventListener('resize', fit)
    addEventListener('pagehide', onPageHide)
    fit()
  }
  const unshow = () => {
    panel.hidden = true
    for (const other of stilled) other.inert = false
    stilled = []
    delete document.documentElement.dataset.vxModalOpen
    delete document.documentElement.dataset.vxKbd
    delete panel.dataset.vxKbd
    panel.classList.remove('fb-tight')
    document.documentElement.classList.remove('feedback-open')
    window.visualViewport?.removeEventListener('resize', fit)
    window.visualViewport?.removeEventListener('scroll', fit)
    removeEventListener('resize', fit)
    removeEventListener('pagehide', onPageHide)
  }

  // By touch the keyboard comes when the line is tapped, not as the report opens: it would take half the screen before
  // the picture was seen. The device used last decides (a tablet with keys that pressed F8 types at once).
  const byTouch = () => {
    const last = o.input.device
    return last === 'keys' || last === 'mouse' ? false : last === 'touch' || !!touch?.matches
  }
  const focusIn = () => { if (byTouch()) card.focus({ preventScroll: true }); else textIn.focus() }
  const capturePrevFocus = () => {
    if (!panel.hidden) return
    const active = document.activeElement
    prevFocus = active instanceof HTMLElement && !panel.contains(active) ? active : null
  }

  const close = (opts?: { discardDraft?: boolean }) => {
    openToken++
    pendingCapture = null
    if (!opts?.discardDraft && !panel.hidden) {
      draftText = textIn.value
      draftCat = selectedCat
    }
    if (!leave && panel.hidden && !document.documentElement.dataset.vxModalOpen) return
    if (document.activeElement instanceof HTMLElement && panel.contains(document.activeElement)) {
      document.activeElement.blur()
    }
    unshow()
    leave?.()
    leave = null
    frozen = null
    pin = null
    pinDot.hidden = true
    syncThumbSummary()
    if (opts?.discardDraft) clearDraft()
    statusLine.hidden = true
    dlBtn.hidden = true
    busy = false
    sendBtn.disabled = false
    syncSendLabel()
    const back = prevFocus
    prevFocus = null
    if (back && back.isConnected && back !== document.body && back !== document.documentElement) {
      back.focus({ preventScroll: true })
    }
  }

  const updateMeta = () => {
    if (!frozen) { metaFull.textContent = ''; metaShort.textContent = ''; return }
    const parts: string[] = []
    const last = frozen.keyframes[frozen.keyframes.length - 1]
    if (last) parts.push(`pos ${last.pose[0]}, ${last.pose[1]}, ${last.pose[2]} m (${last.mode})`)
    if (frozen.pick?.geo?.tile) parts.push(`tile ${frozen.pick.geo.tile}`)
    if (frozen.pick?.geo?.latLon) parts.push(`${frozen.pick.geo.latLon[0]}, ${frozen.pick.geo.latLon[1]}`)
    if (frozen.pick?.geo?.street) parts.push(frozen.pick.geo.street)
    if (frozen.pick?.nearVehicle) parts.push(`near ${frozen.pick.nearVehicle.name}`)
    parts.push(`${frozen.keyframes.length} frames · ${frozen.anomalies.length} anomalies`)
    if (frozen.previousCrash) parts.push('includes previous crash')
    metaFull.textContent = parts.join(' · ')

    const shortParts: string[] = []
    if (frozen.pick?.geo?.street) shortParts.push(frozen.pick.geo.street)
    else if (last) shortParts.push(`${last.pose[0]}, ${last.pose[2]}`)
    shortParts.push(`${frozen.keyframes.length}f`)
    metaShort.textContent = shortParts.join(' · ')
  }

  const showDownloadFallback = (payload: FeedbackPayload, reason: string) => {
    statusLine.textContent = reason
    statusLine.hidden = false
    dlBtn.hidden = false
    dlBtn.onclick = () => {
      downloadJson(`feedback-${payload.sessionId}.json`, payload)
      close({ discardDraft: true })
      o.hud.notice('Feedback bundle downloaded', 3500)
    }
  }

  shotWrap.addEventListener('click', (e) => {
    if (isKbd()) {
      textIn.blur()
      // No resize follows if no software keyboard was up (a shortened window read as one): fit again so it is not stuck.
      fit()
      return
    }
    const r = shotFrame.getBoundingClientRect()
    const mapped = imagePinFromClick(
      r,
      { width: shotImg.naturalWidth, height: shotImg.naturalHeight },
      e.clientX,
      e.clientY,
    )
    if (!mapped) return
    pin = [mapped.u, mapped.v]
    pinDot.style.left = `${mapped.leftPct}%`
    pinDot.style.top = `${mapped.topPct}%`
    pinDot.hidden = false
    statusLine.hidden = true
    shotCap.textContent = `Pinned (${Math.round(mapped.u * 100)}%, ${Math.round(mapped.v * 100)}%)`
    syncThumbSummary()
    syncSendLabel()
    void o.recorder.pickAt(pin).then((picked) => {
      if (frozen && picked) { frozen.pick = picked; updateMeta() }
    })
  })

  const showCaptured = (payload: FeedbackPayload, prefill = '', offlineReason = '') => {
    capturePrevFocus()
    frozen = payload
    pin = null
    pinDot.hidden = true
    shotCap.textContent = POINT_AT()
    syncThumbSummary()
    if (frozen.screenshot) {
      shotImg.src = frozen.screenshot
      shotImg.hidden = false
      shotWrap.hidden = false
    } else {
      shotImg.hidden = true
      shotWrap.hidden = true
    }
    leave?.()
    leave = o.input.push({ name: 'feedback', solid: true, text: true })
    show()
    statusLine.hidden = true
    dlBtn.hidden = true
    if (prefill) {
      textIn.value = prefill
      selectedCat = payload.feedback?.category ?? draftCat
    } else {
      textIn.value = draftText
      selectedCat = draftCat
    }
    syncCatButtons()
    updateMeta()
    if (offlineReason) showDownloadFallback(payload, offlineReason)
    focusIn()
  }

  const open = (prefill = ''): Promise<void> => {
    if (!panel.hidden) {
      if (prefill) textIn.value = prefill
      textIn.focus()
      return pendingCapture ?? Promise.resolve()
    }
    capturePrevFocus()
    const token = ++openToken
    // Open the modal synchronously with an immediate black-box snapshot, then attach canvas + pick without stalling UI (#707).
    const syncTrace = o.recorder.snapshotSync({ reason: 'feedback', voxelBox: true })
    frozen = {
      ...syncTrace,
      kind: 'feedback',
      feedback: { message: '' },
      screenshot: null,
    }
    pin = null
    pinDot.hidden = true
    shotImg.removeAttribute('src')
    shotImg.hidden = true
    shotWrap.hidden = false
    shotCap.textContent = 'Capturing frame…'
    syncThumbSummary()

    leave?.()
    leave = o.input.push({ name: 'feedback', solid: true, text: true })
    show()
    statusLine.hidden = true
    dlBtn.hidden = true
    if (prefill) {
      textIn.value = prefill
      selectedCat = draftCat
    } else {
      textIn.value = draftText
      selectedCat = draftCat
    }
    syncCatButtons()
    updateMeta()
    focusIn()

    pendingCapture = Promise.all([
      o.recorder.captureCanvas(960),
      o.recorder.pickAt(null),
    ]).then(([shot, centerPick]) => {
      if (token !== openToken || panel.hidden || !frozen) return
      frozen.screenshot = shot
      if (!pin && centerPick) frozen.pick = centerPick
      syncThumbSummary()
      if (shot) {
        shotImg.src = shot
        shotImg.hidden = false
        shotWrap.hidden = false
        if (!pin) shotCap.textContent = POINT_AT()
      } else {
        shotImg.hidden = true
        shotWrap.hidden = true
      }
      updateMeta()
    }).catch(() => {
      if (token !== openToken || panel.hidden) return
      if (!shotImg.getAttribute('src')) shotWrap.hidden = true
    })
    return pendingCapture
  }

  const doSend = async () => {
    if (busy || !frozen) return
    const rawMsg = textIn.value.trim()
    if (!rawMsg && !selectedCat && !pin) {
      statusLine.textContent = 'Click a spot, pick a tag, or write a short note.'
      statusLine.hidden = false
      textIn.focus()
      return
    }
    busy = true
    sendBtn.disabled = true
    sendBtn.textContent = 'Sending…'
    statusLine.hidden = true

    if (pendingCapture) {
      await Promise.race([pendingCapture, new Promise<void>((r) => setTimeout(r, 1500))])
    }
    if (!frozen) {
      busy = false
      sendBtn.disabled = false
      syncSendLabel()
      return
    }

    const effectiveCat = selectedCat || (pin ? 'spot' : '')
    const effectiveMsg = rawMsg || labelForCat(effectiveCat) || 'Pinned spot'
    const payload: FeedbackPayload = {
      ...frozen,
      feedback: {
        message: effectiveMsg.slice(0, 2000),
        ...(effectiveCat ? { category: effectiveCat } : {}),
        ...(pin ? { pin } : {}),
      },
    }
    try {
      const res = await o.recorder.submitFeedback(payload)
      if (res.sent) {
        close({ discardDraft: true })
        o.hud.notice(`Feedback saved${res.id ? ` (${res.id})` : ''}`, 4500)
        return
      }
      const msg = o.recorder.feedbackEndpoint === null
        ? 'This host does not accept feedback reports yet. Download the trace bundle to keep or replay locally.'
        : res.queued
          ? 'Saved offline — will retry automatically when back online. You can also download the trace bundle.'
          : `Could not send report (${res.error ?? 'offline'}). Download the trace bundle to replay locally.`
      showDownloadFallback(payload, msg)
    } finally {
      busy = false
      sendBtn.disabled = false
      syncSendLabel()
    }
  }

  const focusables = () => [...card.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])')]
    .filter((b) => !b.hidden && b.getClientRects().length > 0)

  closeBtn.addEventListener('click', () => close())
  cancelBtn.addEventListener('click', () => close())
  sendBtn.addEventListener('click', () => void doSend())
  panel.addEventListener('click', (e) => { if (e.target === panel) close() })
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.code === 'Escape') {
      e.preventDefault()
      close()
      return
    }
    if (e.key === 'Tab') {
      const items = focusables()
      if (!items.length) return
      const first = items[0]
      const last = items[items.length - 1]
      if (e.shiftKey) {
        if (document.activeElement === first || document.activeElement === card) {
          e.preventDefault()
          last.focus()
        }
      } else if (document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
      return
    }
    if (e.key === 'Enter' && !e.isComposing && e.target !== cancelBtn && e.target !== dlBtn && e.target !== closeBtn) {
      if ((e.metaKey || e.ctrlKey) || e.target === textIn || pin || selectedCat) {
        e.preventDefault()
        void doSend()
      }
    }
  })

  // Feedback shortcut opens anywhere (synced to actions.codeOf('feedback'), default F8).
  const onFeedbackKey = (e: KeyboardEvent) => {
    e.preventDefault()
    if (e.repeat) return true
    if (panel.hidden) void open()
    else close()
    return true
  }
  let boundFeedbackCode = ''
  let unbindFeedbackKey: (() => void) | null = null
  const syncFeedbackKey = () => {
    syncHintFull()
    const next = actions.codeOf('feedback')
    if (next === boundFeedbackCode) return
    unbindFeedbackKey?.()
    unbindFeedbackKey = null
    boundFeedbackCode = next
    if (next) unbindFeedbackKey = o.input.always(next, onFeedbackKey) ?? null
  }
  syncFeedbackKey()
  actions.onChange(syncFeedbackKey)

  // One-line `/bug <message>` or `/feedback <message>` right in the existing ask bar!
  const BUG_CMD = /^\/(?:bug|feedback|report)\b(.*)$/i
  o.hud.line.take((ask, dry) => {
    if (ask.picture || ask.link || !ask.wish) return false
    const m = BUG_CMD.exec(ask.wish.trim())
    if (!m) return false
    if (dry) return true
    const note = m[1].trim()
    if (!note) { void open(); return true }
    void o.recorder.report(note, { screenshot: true, submit: true }).then((r) => {
      if (r.sent) {
        o.hud.notice(`Feedback saved${r.id ? ` (${r.id})` : ''}`, 4500)
      } else {
        // Never discard an unsent /bug report: open the dialog with the captured bundle & Download button (#394).
        const reason = o.recorder.feedbackEndpoint === null
          ? 'This host does not accept feedback reports yet. Download the trace bundle below so your report is not lost.'
          : r.queued
            ? 'Saved offline — will retry automatically when back online. You can also download the trace bundle below.'
            : `Could not send report (${r.error ?? 'offline'}). Download the trace bundle below so your report is not lost.`
        showCaptured(r.payload, note, reason)
      }
    })
    return true
  }, 'Report')

  return {
    open,
    close,
    async submit(message, category, submitPin) {
      const r = await o.recorder.report(message, { category, pin: submitPin ?? null, screenshot: true, submit: true })
      return { sent: r.sent, queued: r.queued, id: r.id, payload: r.payload }
    },
    get isOpen() { return !panel.hidden },
  }
}
