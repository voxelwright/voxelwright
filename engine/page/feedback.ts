// Frictionless in-game feedback & bug reporter (#64, #1338, #1380).
// Zero visible DOM while closed (strictly obeying game-hud / sf-hud.mjs clear-body rules).
// Opens via F8, the Settings panel "Report bug" button, or `/bug <note>` typed directly in the ask bar.
// Immediately freeze-captures the WebGPU canvas (canvas only — never HTML DOM/API keys), crosshair pick,
// and the last 30 s black-box trace before the user even finishes typing.
// Inherits all 7 Finish & Fittings hardware craft builds (`vw.hwBuild`, #1351) via `data-vx-surface="hardware"`.
import { applyHardwareBuild, HARDWARE_BUILD_EVENT, HARDWARE_BUILD_KEY } from '../kit/src/core/hardware-theme.js'
import { actions } from './actions.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import type { FeedbackPayload, Recorder } from './recorder.ts'
import { FEEDBACK_PANEL_ID } from './hw-ui/dom.ts'

export interface FeedbackUi {
  open(prefill?: string): Promise<void>
  close(): void
  submit(message: string, category?: string, pin?: readonly [number, number] | null): Promise<{ sent: boolean; queued?: boolean; id?: string; payload: FeedbackPayload }>
  readonly isOpen: boolean
  /** True while the initial canvas screenshot / crosshair pick capture is still in flight (#1733). */
  readonly isCapturing: boolean
}

const CATEGORIES = [
  ['spot', 'This spot looks wrong', 'Spot wrong', 'SPOT WRONG'],
  ['bug', 'Bug / glitch', 'Bug / glitch', 'BUG'],
  ['feature', 'Request a place / feature', 'Feature', 'FEATURE'],
] as const

const KEYBOARD_BELOW = 0.72
const TIGHT_BELOW = 320

const STYLE = /* css */ `
/* Global modal HUD suppression (#1338): hides #minimap and live HUD chrome cleanly while any modal is open. */
html[data-vx-modal-open="1"] :is(#minimap, #hud, #aim, #tools, #boom, #where, #lobby-tag, [data-panel="drive-hud"], [data-panel="stunts"], [data-panel="living"], [data-panel="summon"], [data-panel="phone-trigger"], [data-panel="radio-trigger"], [data-panel="emote-trigger"], [data-panel="radio-toast"], [data-panel="radio-yt"], [data-panel="phone-toast"], [data-panel="ammo-vitals"], [data-panel="wand-take"], [data-panel="awp-scope"], [data-panel="hitmarker"], #card, #ask, #notices, #said, #cues) {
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
  --_verm: #ff4726;
  --_verm-hi: #ff8c73;
  --_verm-lo: #a92811;
  --_go: #2ee578;
  --_well: #090c10;
  --_led-glow: color-mix(in srgb, var(--vx-craft-light, var(--_verm)) calc(42% * var(--vx-craft-power, 0.8)), transparent);
  position: fixed;
  inset: 0;
  z-index: 40;
  box-sizing: border-box;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgb(8 10 14 / 0.56);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  pointer-events: auto;
  font: 400 14px/1.4 var(--vx-font, -apple-system, system-ui, sans-serif);
  color: var(--vx-craft-ink, #f5f0e8);
}
[data-panel="feedback"][hidden] { display: none !important; }
[data-panel="feedback"] * { box-sizing: border-box; }

/* Machined enclosure deck + plate (#1351 / #1380) */
[data-panel="feedback"] .fb-card {
  position: relative;
  width: min(700px, calc(100vw - 28px));
  max-height: calc(100vh - 32px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 4px;
  border-radius: 8px;
  background: var(--vx-craft-case, linear-gradient(180deg, #2b2e34 0%, #191c21 100%));
  border: 1px solid rgb(255 255 255 / 0.14);
  box-shadow:
    0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.16)) inset,
    0 -1px 0 rgb(0 0 0 / 0.85) inset,
    0 24px 58px rgb(0 0 0 / 0.68);
}
[data-panel="feedback"] .fb-card:focus { outline: none; }

[data-panel="feedback"]:where([data-vx-enclosure="smoke-poly"], [data-vx-enclosure="jade-poly"], [data-vx-enclosure="purple-poly"]) .fb-card {
  background: linear-gradient(125deg, var(--vx-craft-resin-hi), var(--vx-craft-resin-lo));
  backdrop-filter: blur(16px) saturate(1.25);
  -webkit-backdrop-filter: blur(16px) saturate(1.25);
}

[data-panel="feedback"] .fb-plate {
  padding: 13px 16px 15px;
  border-radius: 5px;
  color: var(--vx-craft-ink, #f5f0e8);
  background: var(--vx-craft-plate, linear-gradient(#24272d, #181a1f 18%, #15171b));
  box-shadow:
    inset 0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.14)),
    inset 0 -1px 0 rgb(0 0 0 / 0.72);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* Clean horizontal milled divider grooves */
[data-panel="feedback"] .fb-groove {
  display: block;
  width: 100%;
  height: 2px;
  margin: 0;
  border: 0;
  flex: none;
  background: linear-gradient(180deg, rgb(0 0 0 / 0.78) 0 1px, var(--vx-craft-bevel, rgb(255 255 255 / 0.10)) 1px 2px);
}

/* Header */
[data-panel="feedback"] .fb-head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
[data-panel="feedback"] h2 {
  margin: 0;
  margin-right: auto;
  font: 600 15px/1.2 var(--vx-font, -apple-system, system-ui, sans-serif);
  letter-spacing: -0.01em;
  color: var(--vx-craft-ink, #f5f0e8);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
[data-panel="feedback"] .fb-hint {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  padding: 5px 10px;
  border-radius: 999px;
  background: #0d1015;
  border: 1px solid rgb(255 255 255 / 0.10);
  box-shadow: inset 0 1px 3px rgb(0 0 0 / 0.85), 0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.10));
  font: 600 10.5px/1 var(--vx-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  letter-spacing: 0.04em;
  color: #dfe6ef;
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
  box-shadow: 0 0 7px rgb(46 229 120 / 0.78);
}

/* Close keycap (touch/mobile header only; desktop uses Cancel [Esc] keycap) */
[data-panel="feedback"] .fb-close.vx-craft-key {
  display: none;
  flex: none;
  width: 30px;
  height: 30px;
  min-block-size: 30px;
  padding: 2px 2px 4px;
  border-radius: 4px;
  background: #101116;
  color: var(--vx-craft-cap-ink, #eef2f6);
  -webkit-tap-highlight-color: transparent;
}
[data-panel="feedback"] .fb-close.vx-craft-key > .vx-craft-cap {
  padding: 0;
  border-radius: 3px;
  background: var(--vx-craft-cap, linear-gradient(#383c44, #22252b));
  color: var(--vx-craft-cap-ink, #eef2f6);
  box-shadow: inset 0 1px #fff4, inset 0 -1px #0005, 0 2px var(--vx-craft-skirt, #101014);
}
[data-panel="feedback"] .fb-close::before {
  content: "";
  position: absolute;
  inset: min(0px, calc((100% - 44px) / 2));
  min-width: 44px;
  min-height: 44px;
}
[data-panel="feedback"] .fb-close:focus-visible { outline: 2px solid var(--vx-craft-ink, #f5f0e8); outline-offset: 2px; }

/* Recessed field monitor */
[data-panel="feedback"] .fb-shot-wrap {
  position: relative;
  border-radius: 5px;
  padding: 3px;
  background: #07090d;
  border: 1px solid rgb(255 255 255 / 0.10);
  box-shadow:
    inset 0 2px 10px rgb(0 0 0 / 0.92),
    0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.08));
  cursor: crosshair;
  aspect-ratio: 16 / 9;
  display: grid;
  place-items: center;
}
[data-panel="feedback"] .fb-shot-frame {
  position: relative;
  width: 100%;
  height: 100%;
  border-radius: 3px;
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
  width: 34px;
  height: 36px;
  margin: -17px 0 0 -17px;
  pointer-events: none;
  filter: drop-shadow(0 1px 1px #120500e0) drop-shadow(0 0 2px #ff47264d);
}
[data-panel="feedback"] .fb-shot-cap {
  position: absolute;
  left: 11px;
  bottom: 11px;
  padding: 4px 9px;
  border-radius: 4px;
  background: rgb(14 17 22 / 0.84);
  border: 1px solid rgb(255 255 255 / 0.14);
  font: 500 11px/1.2 var(--vx-font, -apple-system, system-ui, sans-serif);
  letter-spacing: 0.01em;
  color: #edf1f6;
  pointer-events: none;
}
[data-panel="feedback"] .fb-thumb-info { display: none; }

/* Slimmed PBT category switch bank with always-present milled LED grooves */
[data-panel="feedback"] .fb-cats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
[data-panel="feedback"] .vx-craft-key {
  appearance: none;
  position: relative;
  isolation: isolate;
  display: inline-grid;
  grid-template-rows: 1fr;
  place-items: stretch;
  border: 0;
  border-radius: 5px;
  background: #101116;
  box-shadow: inset 0 2px 4px #000e, 0 1px var(--vx-craft-bevel, rgb(255 255 255 / 0.12));
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  -webkit-tap-highlight-color: transparent;
}
[data-panel="feedback"] .vx-craft-cap {
  position: relative;
  isolation: isolate;
  display: grid;
  place-items: center;
  border-radius: 3.5px;
  background: var(--vx-craft-cap, linear-gradient(#383c44, #282b31 45%, #1e2025));
  color: var(--vx-craft-cap-ink, #f2f5f8);
  box-shadow:
    inset 0 1px rgb(255 255 255 / 0.24),
    inset 0 -1.5px rgb(0 0 0 / 0.38),
    0 var(--vx-craft-rise, 3px) var(--vx-craft-skirt, #101014);
  transition: transform 110ms cubic-bezier(0.2, 0.85, 0.32, 1.2);
}
[data-panel="feedback"] .vx-craft-key:active:not(:disabled) > .vx-craft-cap {
  transform: translateY(min(var(--vx-craft-rise, 3px), 3px));
  transition-duration: 40ms;
}
[data-panel="feedback"] .vx-craft-key[data-vx-kind="main"] > .vx-craft-cap {
  background: var(--vx-craft-primary, linear-gradient(#ff8c73, #ff4726 48%, #dc3417));
  color: var(--vx-craft-primary-ink, #220b08);
}
[data-panel="feedback"] .vx-craft-led {
  position: relative;
  display: block;
  overflow: hidden;
  border-radius: 2px;
  background: linear-gradient(#0c0d11, #272b31 56%, #191c21);
  box-shadow: inset 0 1px 1px #000c, 0 1px var(--vx-craft-bevel, rgb(255 255 255 / 0.10));
  pointer-events: none;
}
[data-panel="feedback"] .vx-craft-led::after {
  content: "";
  position: absolute;
  inset: 0.5px;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--vx-craft-light, #ff4726), var(--vx-craft-secondary, #ff4726));
  box-shadow: inset 0 0 2px #fff7, 0 0 3px var(--vx-craft-light, #ff4726);
  opacity: 0;
  transition: opacity 110ms ease-out;
}
[data-panel="feedback"] .vx-craft-key[aria-pressed="true"] > .vx-craft-led::after {
  opacity: var(--vx-craft-power, 0.85);
}

[data-panel="feedback"] .fb-cats .vx-craft-key {
  min-block-size: 35px;
  padding: 2px 3px calc(4px + min(var(--vx-craft-rise, 3px), 3px));
  font: 500 12px/1.15 var(--vx-font, -apple-system, system-ui, sans-serif);
}
[data-panel="feedback"] .fb-cats .vx-craft-cap {
  padding: 4px 10px;
}
[data-panel="feedback"] .fb-cats .vx-craft-led {
  position: absolute;
  z-index: 1;
  inset: auto 12% 1.5px;
  block-size: 3px;
}
[data-panel="feedback"] .fb-cats .vx-craft-key.on,
[data-panel="feedback"] .fb-cats .vx-craft-key[aria-pressed="true"] {
  box-shadow:
    inset 0 2px 4px #000d,
    0 0 12px var(--_led-glow),
    0 1px color-mix(in srgb, var(--vx-craft-light, var(--_verm)) 25%, var(--vx-craft-bevel, rgb(255 255 255 / 0.14)));
}
[data-panel="feedback"]:not([data-vx-lighting-mode="off"]) .fb-cats .vx-craft-key[aria-pressed="true"] .vx-craft-legend {
  text-decoration: none;
}
[data-panel="feedback"] .fb-cats .vx-craft-key:focus-visible {
  outline: 2px solid var(--vx-craft-ink, #f5f0e8);
  outline-offset: 2px;
}

/* Recessed OLED note well (always >= 16 px to avoid iOS Safari auto-zoom) */
[data-panel="feedback"] textarea.fb-text {
  resize: none;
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
  box-shadow: inset 0 2px 6px rgb(0 0 0 / 0.9);
  transition: border-color 110ms ease-out, box-shadow 110ms ease-out;
}
[data-panel="feedback"] textarea.fb-text::placeholder { color: rgb(186 198 212 / 0.56); }
[data-panel="feedback"] textarea.fb-text:focus {
  border-color: var(--_verm);
}

/* Recessed diagnostic telemetry strip */
[data-panel="feedback"] .fb-meta {
  padding: 6px 10px;
  border-radius: 3px;
  background: #0b0e13;
  border: 1px solid rgb(255 255 255 / 0.08);
  box-shadow: inset 0 1px 3px rgb(0 0 0 / 0.82);
  font: 500 10.5px/1.35 var(--vx-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: rgb(206 218 232 / 0.80);
  overflow-wrap: anywhere;
}
[data-panel="feedback"] .fb-meta-short { display: none; text-transform: none; }

[data-panel="feedback"] .fb-status {
  margin: 0;
  font-size: 12.5px;
  color: #ff9c6e;
}

/* Action row & sculpted Esc / Enter keycaps */
[data-panel="feedback"] .fb-row {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}
[data-panel="feedback"] .fb-row .vx-craft-key {
  min-block-size: 38px;
  padding: 2px 3px calc(4px + min(var(--vx-craft-rise, 3px), 3px));
  font: 600 12px/1.15 var(--vx-font, -apple-system, system-ui, sans-serif);
}
[data-panel="feedback"] .fb-row .vx-craft-key > .vx-craft-cap {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 2px;
  min-width: 78px;
  padding: 5px 12px;
  text-align: left;
}
[data-panel="feedback"] .fb-row .vx-craft-key > .vx-craft-led {
  display: none;
}
[data-panel="feedback"] .fb-row .fb-urgent {
  margin-right: auto;
}
[data-panel="feedback"] .fb-row .fb-urgent[hidden] {
  display: none;
}
[data-panel="feedback"] .fb-row .fb-urgent > .vx-craft-cap {
  align-items: center;
  min-width: 96px;
}
[data-panel="feedback"] .fb-row .fb-urgent > .vx-craft-led {
  display: block;
  position: absolute;
  z-index: 1;
  inset: auto 14% 2px;
  block-size: 3px;
}
[data-panel="feedback"] .fb-row .fb-urgent[aria-pressed="true"] {
  box-shadow:
    inset 0 2px 4px #000d,
    0 0 12px var(--_led-glow),
    0 1px color-mix(in srgb, var(--vx-craft-light, var(--_verm)) 25%, var(--vx-craft-bevel, rgb(255 255 255 / 0.14)));
}
[data-panel="feedback"] .fb-row .fb-dl {
  margin-right: auto;
}
[data-panel="feedback"] .fb-row .fb-dl:not([hidden]) ~ .fb-urgent {
  margin-right: 0;
}
[data-panel="feedback"] .fb-key-kbd {
  font: 500 9.5px/1 var(--vx-font, -apple-system, system-ui, sans-serif);
  opacity: 0.72;
  letter-spacing: 0.02em;
}
[data-panel="feedback"] .fb-row .vx-craft-key:focus-visible {
  outline: 2px solid var(--vx-craft-ink, #f5f0e8);
  outline-offset: 2px;
}
[data-panel="feedback"] .fb-row .vx-craft-key:disabled { opacity: 0.55; cursor: default; }

[data-panel="feedback"] .fb-break { display: none; }

/* Desktop field monitor. The captured image retains its aspect ratio and
   pin coordinates even when its upper and lower edges need scrolling. */
[data-panel="feedback"] .fb-shot-port { display: contents; }
@media (pointer: fine) and (min-width: 840px) and (min-height: 640px) {
  [data-panel="feedback"] { backdrop-filter: blur(2px); -webkit-backdrop-filter: blur(2px); background: #080b106e; }
  [data-panel="feedback"] .fb-card { width: min(680px, max(636px, 50%)); border-radius: 19px; }
  [data-panel="feedback"] .fb-plate { padding: 11px 21px 15px; gap: 12px; }
  [data-panel="feedback"] .fb-groove { margin-inline: -22px; width: calc(100% + 44px); }
  [data-panel="feedback"] h2 { font-size: 18px; font-weight: 500; }
  [data-panel="feedback"] .fb-hint { font: 500 9.5px/1.15 var(--vx-mono, monospace); letter-spacing: 0; }
  [data-panel="feedback"] .fb-shot-wrap {
    aspect-ratio: auto; height: 282px; padding: 16px; border-radius: 14px;
    background: conic-gradient(from 0deg, #101012 0deg 65deg, #373639 66deg 113deg, #69696a 116deg 244deg, #242426 247deg 294deg, #101012 296deg);
    box-shadow: inset 0 4px 7px #000c, inset 0 -2px 6px #fff3, 0 1px #fff3;
    grid-template-rows: minmax(0, 1fr); grid-template-columns: minmax(0, 1fr);
  }
  [data-panel="feedback"] .fb-shot-port {
    display: block; width: 100%; height: 100%; overflow: auto; overscroll-behavior: contain;
    scrollbar-width: thin; scrollbar-color: #89898770 #100f0e40; border-radius: 6px;
    box-shadow: 0 1px 2px #000, 0 -1px 2px #fff3;
  }
  [data-panel="feedback"] .fb-shot-frame { min-height: 100%; height: auto; border-radius: 0; }
  [data-panel="feedback"] .fb-shot { height: auto; }
  [data-panel="feedback"] .fb-shot-cap { left: 24px; bottom: 24px; font-size: 12px; }
  [data-panel="feedback"] .fb-pin { width: 58px; height: 62px; margin: -27px 0 0 -29px; }
  [data-panel="feedback"] .fb-cats .vx-craft-key,
  [data-panel="feedback"] .fb-row .vx-craft-key { min-height: 54px; font-size: 13.5px; font-weight: 500; border-radius: 8px; }
  [data-panel="feedback"] .fb-cats .vx-craft-led { inset: auto 17% 6px; height: 4px; }
  [data-panel="feedback"] textarea.fb-text {
    height: 65px; padding: 10px; border-radius: 7px; background: #181819;
    font: 400 16px/1.25 var(--vx-font, sans-serif);
  }
  [data-panel="feedback"] textarea.fb-text::placeholder { font: 400 12px/1.25 var(--vx-mono, monospace); }
  [data-panel="feedback"] textarea.fb-text:focus { box-shadow: inset 0 1px 8px #000a, 0 0 10px #ff472626; }
  [data-panel="feedback"] .fb-meta {
    font-size: 9px; letter-spacing: -.03em; padding: 6px 9px;
    min-width: 0;
  }
  [data-panel="feedback"] .fb-meta-full { display: flex; gap: .6em; }
  [data-panel="feedback"] .fb-meta-place {
    flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  [data-panel="feedback"] .fb-meta-counts {
    flex: none; max-width: 50%; text-align: right;
  }
  [data-panel="feedback"] .fb-cats { position: relative; margin-top: 9px; }
  [data-panel="feedback"] .fb-cats::before {
    content: ""; position: absolute; inset: -12px -22px auto; height: 2px;
    background: linear-gradient(#000a 50%, #ffffff14 50%);
  }
  [data-panel="feedback"] .vx-craft-cap .vx-craft-legend { font-weight: 400; }
  [data-panel="feedback"] .fb-row .go > .vx-craft-cap { color: #fff7ed; }
  [data-panel="feedback"] .fb-key-kbd { font-size: 10.5px; }
}
@media (hover: hover) and (pointer: fine) {
  [data-panel="feedback"] .vx-craft-key:hover:not(:disabled) > .vx-craft-cap { filter: brightness(1.08); }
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
    padding: 3px;
  }
  [data-panel="feedback"] .fb-plate {
    padding: 11px 13px 12px;
    gap: 8px;
  }
  [data-panel="feedback"] .fb-close.vx-craft-key { display: inline-grid; }
  [data-panel="feedback"] .fb-esc,
  [data-panel="feedback"] .fb-enter,
  [data-panel="feedback"] .fb-hint-full { display: none; }
  [data-panel="feedback"] .fb-hint-mob { display: inline; }

  [data-panel="feedback"] .fb-head {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-rows: auto auto;
    align-items: center;
    column-gap: 8px;
    row-gap: 4px;
  }
  [data-panel="feedback"] .fb-head h2 { grid-column: 1; grid-row: 1; font-size: 14px; }
  [data-panel="feedback"] .fb-head .fb-hint { grid-column: 1; grid-row: 2; justify-self: start; padding: 4px 8px; }
  [data-panel="feedback"] .fb-head .fb-close { grid-column: 2; grid-row: 1 / span 2; }

  [data-panel="feedback"] .fb-shot-wrap {
    flex: 1 1 auto;
    min-height: 100px;
    max-height: 220px;
    aspect-ratio: 16 / 9;
    cursor: pointer;
  }
  [data-panel="feedback"] .fb-shot-cap { left: 50%; transform: translateX(-50%); white-space: nowrap; bottom: 8px; }

  /* Portrait stacked tactile category keys with vertical milled LED slits */
  [data-panel="feedback"] .fb-cats {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  [data-panel="feedback"] .fb-cats .vx-craft-key {
    min-block-size: 40px;
    padding: 2px 3px calc(3px + min(var(--vx-craft-rise, 3px), 2px));
  }
  [data-panel="feedback"] .fb-cats .vx-craft-cap {
    padding: 7px 14px 7px 18px;
  }
  [data-panel="feedback"] .fb-cats .vx-craft-led {
    inset: 7px auto 7px 6px;
    inline-size: 3.5px;
    block-size: auto;
  }
  [data-panel="feedback"] .fb-cats .vx-craft-led::after {
    background: linear-gradient(180deg, var(--vx-craft-light, #ff4726), var(--vx-craft-secondary, #ff4726));
  }

  [data-panel="feedback"] textarea.fb-text { min-height: 44px; }
  [data-panel="feedback"] .fb-row { display: flex; flex-wrap: nowrap; justify-content: stretch; gap: 8px; }
  [data-panel="feedback"] .fb-row .vx-craft-key { flex: 1 1 0; min-block-size: 42px; }
  [data-panel="feedback"] .fb-row .vx-craft-key > .vx-craft-cap { align-items: center; min-width: 0; text-align: center; padding: 6px 12px; }
}

/* Reserve the action row before allocating the monitor on a short phone. */
@media (pointer: coarse) and (orientation: portrait) and (max-height: 610px) {
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-shot-wrap { max-height: max(100px, calc(100dvh - 435px)); grid-template-rows: minmax(0, 1fr); }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-plate { gap: 6px; }
}

/* ── Mobile Portrait + Keyboard Open (59): 56 px thumbnail bar + 1 slim 3-col category row with vertical LED slits ── */
@media (pointer: coarse) and (orientation: portrait) {
  [data-panel="feedback"][data-vx-kbd="1"] {
    padding: max(6px, env(safe-area-inset-top, 0px)) max(8px, env(safe-area-inset-right, 0px)) max(6px, env(safe-area-inset-bottom, 0px)) max(8px, env(safe-area-inset-left, 0px));
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-card {
    height: auto;
    max-height: 100%;
    overflow: hidden;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-plate {
    padding: 10px 12px 11px;
    row-gap: 7px;
    column-gap: 8px;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-head {
    display: flex;
    align-items: center;
    gap: 8px;
    grid-column: 1 / -1;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-head h2 { margin-right: 0; font-size: 13.5px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-head .fb-hint {
    margin-right: auto;
    padding: 3px 8px;
    font-size: 10px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-mob { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-kbd { display: inline; color: #dfe6ef; }

  /* Collapsed 56 px tappable thumbnail bar */
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-wrap {
    grid-column: 1 / -1;
    flex: none;
    height: 56px;
    min-height: 56px;
    max-height: 56px;
    aspect-ratio: auto;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 10px 4px 4px;
    background: #0c0e13;
    cursor: pointer;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-frame {
    width: 85px;
    height: 46px;
    flex: none;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-pin {
    width: 20px;
    height: 22px;
    margin: -11px 0 0 -10px;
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
    color: rgb(214 224 234 / 0.66);
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-thumb-change {
    font: 500 11px/1.1 var(--vx-font, -apple-system, system-ui, sans-serif);
    color: rgb(214 224 234 / 0.66);
  }

  /* 1 ultra-slim 3-col category row with vertical milled LED slits */
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats {
    grid-column: 1 / -1;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-key {
    min-block-size: 33px;
    padding: 2px 2px calc(3px + min(var(--vx-craft-rise, 3px), 2px));
    font-size: 11px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-cap {
    padding: 4px 6px 4px 13px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-led {
    inset: 6px auto 6px 5px;
    inline-size: 3px;
    block-size: auto;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-key .fb-cat-txt { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-legend::after { content: attr(data-short); }

  [data-panel="feedback"][data-vx-kbd="1"] textarea.fb-text {
    grid-column: 1 / -1;
    min-height: 48px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-groove.g1 { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-groove.g2 { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-status { grid-column: 1 / -1; order: 1; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-meta {
    grid-column: 1;
    padding: 0 2px;
    border: 0;
    background: transparent;
    box-shadow: none;
    color: color-mix(in srgb, var(--vx-craft-ink, #eef2f6) 72%, transparent);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-meta-full { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-meta-short { display: inline; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row { grid-column: 2; gap: 6px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row .vx-craft-key { flex: none; min-block-size: 38px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row .vx-craft-key > .vx-craft-cap { padding: 6px 12px; }

  /* Extra-tight upright screens (e.g. 375x560 w/ 270px keyboard) */
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight { padding: 4px 6px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-plate { padding: 8px 10px 8px; row-gap: 4px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-groove { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-close.vx-craft-key { width: 28px; height: 28px; min-block-size: 28px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-cats .vx-craft-key { min-block-size: 30px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight textarea.fb-text { min-height: 44px; padding: 8px 10px; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-meta { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-row { grid-column: 1 / -1; }
  [data-panel="feedback"][data-vx-kbd="1"].fb-tight .fb-row .vx-craft-key { flex: 1 1 0; min-block-size: 38px; }
}

/* ── Mobile Landscape (Keyboard Closed): 44% / 56% 2-column split with zero vertical scroll ── */
@media (pointer: coarse) and (orientation: landscape) {
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-card {
    max-width: min(820px, 100%);
    height: 100%;
    overflow: hidden;
  }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-plate {
    height: 100%;
    padding: 8px 12px 9px;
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
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-close.vx-craft-key { width: 28px; height: 28px; min-block-size: 28px; }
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
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-cats .vx-craft-key { min-block-size: 32px; font-size: 11px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-cats .vx-craft-cap { padding: 4px 12px 4px 16px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-cats .vx-craft-led { inset: 5px auto 5px 5px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) textarea.fb-text { grid-area: text; min-height: 40px; padding: 7px 10px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-status { grid-area: status; font-size: 11.5px; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-meta { grid-area: meta; min-height: 0; padding: 4px 8px; overflow: hidden; align-self: start; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-row { grid-area: row; align-self: end; }
  [data-panel="feedback"]:not([data-vx-kbd="1"]) .fb-row .vx-craft-key { min-block-size: 38px; }

  /* ── Mobile Landscape + Keyboard Open (60): 2-row hardware toolbar anchored to visualViewport ── */
  [data-panel="feedback"][data-vx-kbd="1"] {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: stretch;
    padding: 0;
    background: rgb(8 10 14 / 0.36);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-card {
    max-width: none;
    width: 100%;
    height: auto;
    max-height: 100%;
    padding: 2px 0 0;
    border-radius: 0;
    border-inline: 0;
    border-bottom: 0;
    overflow: hidden;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-plate {
    border-radius: 0;
    padding: 3px max(10px, env(safe-area-inset-right, 0px)) 3px max(10px, env(safe-area-inset-left, 0px));
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: 3px 8px;
    overflow: hidden;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-groove,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-meta,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-shot-cap,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-thumb-info,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-urgent,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cancel { display: none; }

  /* Row 1: Report what looks off + ● 30s CAPTURED · slim dark PBT SPOT WRONG / BUG / FEATURE switches · × */
  [data-panel="feedback"][data-vx-kbd="1"] .fb-head { display: contents; }
  [data-panel="feedback"][data-vx-kbd="1"] h2 { order: 1; flex: none; margin-right: 0; font-size: 12px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint {
    order: 2;
    flex: none;
    margin-right: auto;
    padding: 3px 8px;
    font-size: 10px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-kbd,
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-mob { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-hint-land { display: inline; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats {
    order: 3;
    flex: none;
    display: flex;
    gap: 5px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-key {
    min-block-size: 28px;
    padding: 1.5px 2px calc(3px + min(var(--vx-craft-rise, 3px), 2px));
    font-size: 10px;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-cap { padding: 3px 9px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-led {
    inset: auto 14% 1px;
    inline-size: auto;
    block-size: 2.5px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-led::after {
    background: linear-gradient(90deg, var(--vx-craft-light, #ff4726), var(--vx-craft-secondary, #ff4726));
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-key .fb-cat-txt { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-cats .vx-craft-legend::after { content: attr(data-short-land); }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-close.vx-craft-key {
    order: 4;
    flex: none;
    width: 26px;
    height: 26px;
    min-block-size: 26px;
    padding: 1.5px 2px 3px;
  }
  /* Keep 26px strip hit target clear of SEND directly below it. */
  [data-panel="feedback"][data-vx-kbd="1"] .fb-close::before { display: none; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-break { display: block; flex: 0 0 100%; height: 0; order: 5; margin-block: -1px; }

  /* Row 2: [thumbnail] + [>=16px recessed note well] + [sole Vermilion SEND keycap] */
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
  [data-panel="feedback"][data-vx-kbd="1"] .fb-pin { width: 20px; height: 22px; margin: -11px 0 0 -10px; }
  [data-panel="feedback"][data-vx-kbd="1"] textarea.fb-text {
    order: 7;
    flex: 1 1 0;
    width: auto;
    min-width: 150px;
    min-height: 40px;
    max-height: 42px;
    padding: 8px 10px;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row { order: 8; flex: none; gap: 6px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row .vx-craft-key {
    flex: none;
    min-block-size: 40px;
    padding: 2px 2.5px calc(3px + min(var(--vx-craft-rise, 3px), 2px));
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-row .vx-craft-key > .vx-craft-cap { padding: 6px 16px; }
  [data-panel="feedback"][data-vx-kbd="1"] .fb-status { order: 9; flex: 1 0 100%; font-size: 11px; line-height: 1.15; }
}

@media (prefers-reduced-transparency: reduce) {
  [data-panel="feedback"] { background: rgb(10 13 18 / 0.94); backdrop-filter: none; -webkit-backdrop-filter: none; }
  [data-panel="feedback"] .fb-card { backdrop-filter: none; -webkit-backdrop-filter: none; background: #16191f; }
  [data-panel="feedback"]:not([data-vx-enclosure="glazed-ceramic"]) .fb-plate { background: #181b21; }
}
html[data-vx-solid="1"] [data-panel="feedback"] { background: rgb(10 13 18 / 0.94); backdrop-filter: none; -webkit-backdrop-filter: none; }
html[data-vx-solid="1"] [data-panel="feedback"] .fb-card { backdrop-filter: none; -webkit-backdrop-filter: none; background: #16191f; }
html[data-vx-solid="1"] [data-panel="feedback"]:not([data-vx-enclosure="glazed-ceramic"]) .fb-plate { background: #181b21; }

@media (prefers-contrast: more) {
  [data-panel="feedback"] .fb-card { border-color: rgb(255 255 255 / 0.7); }
  [data-panel="feedback"] .vx-craft-key,
  [data-panel="feedback"] textarea.fb-text { border: 1px solid rgb(255 255 255 / 0.65); }
}

@media (prefers-reduced-motion: reduce) {
  [data-panel="feedback"] .vx-craft-cap,
  [data-panel="feedback"] .vx-craft-led::after,
  [data-panel="feedback"] textarea.fb-text { transition: none; }
}
html[data-vx-motion="reduce"] [data-panel="feedback"] .vx-craft-cap,
html[data-vx-motion="reduce"] [data-panel="feedback"] .vx-craft-led::after,
html[data-panel="feedback"] textarea.fb-text { transition: none; }
`

const RETICLE_SVG = `<svg viewBox="0 0 32 34" width="100%" height="100%" aria-hidden="true">
  <g fill="none" stroke="#ff4726" stroke-linejoin="round">
    <circle cx="16" cy="15" r="11.5" stroke-width="1.35"/>
    <circle cx="16" cy="15" r="8.5" stroke-width=".85"/>
    <path d="M16 .5v7M16 22.5v6M1 15h7M24 15h7" stroke-width="1.35"/>
    <path d="M11.2 25.3L16 32l4.8-6.7" stroke-width="1.6"/>
  </g>
  <circle cx="16" cy="15" r="1.9" fill="#ff4726"/>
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
  panel.id = FEEDBACK_PANEL_ID
  panel.hidden = true
  panel.setAttribute('data-vx-surface', 'hardware')
  panel.setAttribute('data-vx-gpu-ready', '')
  if (typeof document !== 'undefined' && !document.querySelector('link[href$="voxelmorphism.css"]')) {
    const sheet = document.createElement('link')
    sheet.rel = 'stylesheet'
    sheet.href = new URL('../kit/voxelmorphism.css', import.meta.url).href
    document.head.append(sheet)
  }
  const style = document.createElement('style')
  style.textContent = STYLE
  document.head.append(style)

  const syncHardwareBuild = () => { applyHardwareBuild(panel) }
  syncHardwareBuild()

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
    const e = document.createElement(tag)
    if (cls) e.className = cls
    if (text) e.textContent = text
    return e
  }

  const touch = typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)') : null
  const POINT_AT = () => `${touch?.matches ? 'Tap' : 'Click'} image to point at a spot`

  const card = el('div', 'fb-card vx-craft-deck')
  card.setAttribute('data-vx-hw', 'panel')
  card.setAttribute('data-vx-flush', '')
  card.tabIndex = -1
  card.setAttribute('role', 'dialog')
  card.setAttribute('aria-modal', 'true')
  card.setAttribute('aria-label', 'Report what looks off')

  const plate = el('div', 'fb-plate vx-craft-plate')
  plate.setAttribute('data-vx-hw', 'none')

  const head = el('div', 'fb-head')
  const titleEl = el('h2', '', 'Report what looks off')

  const hintEl = el('span', 'fb-hint')
  const dotEl = el('span', 'fb-dot')
  dotEl.setAttribute('aria-hidden', 'true')
  const hintFull = el('span', 'fb-hint-full')
  const hintMob = el('span', 'fb-hint-mob', 'CANVAS + 30s CAPTURED')
  const hintKbd = el('span', 'fb-hint-kbd', '30s')
  const hintLand = el('span', 'fb-hint-land', '30s CAPTURED')
  hintEl.append(dotEl, hintFull, hintMob, hintKbd, hintLand)

  const closeBtn = el('button', 'fb-close vx-craft-key')
  closeBtn.type = 'button'
  closeBtn.setAttribute('aria-label', 'Close report')
  const closeCap = el('span', 'vx-craft-cap')
  closeCap.innerHTML = CLOSE_SVG
  closeBtn.append(closeCap)
  head.append(titleEl, hintEl, closeBtn)

  const syncHintFull = () => {
    hintFull.textContent = `${actions.glyph('feedback', 'keyboard')} · CANVAS + 30s CAPTURED`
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

  const shotPort = el('div', 'fb-shot-port')
  shotPort.append(shotFrame)
  shotWrap.append(shotPort, shotCap, thumbInfo)
  shotImg.addEventListener('load', () => {
    if (!pin && shotPort.clientHeight > 0) shotPort.scrollTop = (shotPort.scrollHeight - shotPort.clientHeight) / 2
  })

  const catsRow = el('div', 'fb-cats')
  catsRow.setAttribute('role', 'group')
  catsRow.setAttribute('aria-label', 'Report type')
  const catButtons = new Map<string, HTMLButtonElement>()
  let selectedCat = ''
  const labelForCat = (cat: string) => CATEGORIES.find(([id]) => id === cat)?.[1] ?? ''
  const sendLegend = el('span', 'vx-craft-legend', 'Send report')
  const syncSendLabel = () => {
    if (busy) return
    const isLandKbd = document.documentElement.dataset.vxKbd === '1'
      && typeof matchMedia === 'function'
      && matchMedia('(pointer: coarse) and (orientation: landscape)').matches
    if (isLandKbd) {
      sendLegend.textContent = 'SEND'
      return
    }
    sendLegend.textContent = !pin && selectedCat === 'feature' ? 'Send request' : 'Send report'
  }
  for (const [id, label, shortLabel, landLabel] of CATEGORIES) {
    const b = el('button', 'vx-craft-key')
    b.type = 'button'
    b.dataset.short = shortLabel
    b.dataset.shortLand = landLabel
    const cap = el('span', 'vx-craft-cap')
    const legend = el('span', 'vx-craft-legend')
    legend.dataset.short = shortLabel
    legend.dataset.shortLand = landLabel
    legend.append(el('span', 'fb-cat-txt', label))
    cap.append(legend)
    const led = el('span', 'vx-craft-led')
    led.setAttribute('aria-hidden', 'true')
    b.append(cap, led)
    b.setAttribute('aria-pressed', 'false')
    b.addEventListener('click', () => {
      selectedCat = selectedCat === id ? '' : id
      statusLine.hidden = true
      syncCatButtons()
    })
    catButtons.set(id, b)
    catsRow.append(b)
  }

  const rowBreak = el('div', 'fb-break')
  rowBreak.setAttribute('aria-hidden', 'true')

  const textIn = el('textarea', 'fb-text')
  textIn.rows = 1
  textIn.maxLength = 2000
  textIn.placeholder = 'Optional note (e.g. floating wall · car clipped curb · add Ferry Building)'
  textIn.setAttribute('aria-label', 'Optional note')

  const metaLine = el('div', 'fb-meta')
  const metaFull = el('span', 'fb-meta-full')
  const metaPlace = el('span', 'fb-meta-place')
  const metaCounts = el('span', 'fb-meta-counts')
  metaFull.append(metaPlace, metaCounts)
  const metaShort = el('span', 'fb-meta-short')
  metaLine.append(metaFull, metaShort)

  const statusLine = el('p', 'fb-status')
  statusLine.hidden = true

  const groove2 = el('hr', 'fb-groove g2')
  groove2.setAttribute('aria-hidden', 'true')

  const actionRow = el('div', 'fb-row')
  const dlBtn = el('button', 'vx-craft-key fb-dl')
  dlBtn.type = 'button'
  dlBtn.hidden = true
  const dlCap = el('span', 'vx-craft-cap')
  dlCap.append(el('span', 'vx-craft-legend', 'Download .json'))
  const dlLed = el('span', 'vx-craft-led')
  dlLed.setAttribute('aria-hidden', 'true')
  dlBtn.append(dlCap, dlLed)

  const urgentBtn = el('button', 'vx-craft-key fb-urgent')
  urgentBtn.type = 'button'
  urgentBtn.hidden = true
  urgentBtn.setAttribute('aria-pressed', 'false')
  urgentBtn.title = 'Trigger the immediate triage webhook for this report (owner only)'
  const urgentCap = el('span', 'vx-craft-cap')
  urgentCap.append(el('span', 'vx-craft-legend', 'Address now'))
  const urgentLed = el('span', 'vx-craft-led')
  urgentLed.setAttribute('aria-hidden', 'true')
  urgentBtn.append(urgentCap, urgentLed)

  const cancelBtn = el('button', 'vx-craft-key fb-cancel')
  cancelBtn.type = 'button'
  const escKbd = el('span', 'fb-key-kbd fb-esc', 'Esc')
  escKbd.setAttribute('aria-hidden', 'true')
  const cancelCap = el('span', 'vx-craft-cap')
  cancelCap.append(escKbd, el('span', 'vx-craft-legend', 'Cancel'))
  const cancelLed = el('span', 'vx-craft-led')
  cancelLed.setAttribute('aria-hidden', 'true')
  cancelBtn.append(cancelCap, cancelLed)

  const sendBtn = el('button', 'vx-craft-key go')
  sendBtn.type = 'button'
  sendBtn.dataset.vxKind = 'main'
  sendBtn.setAttribute('data-vx-color', '#ff4726')
  const enterKbd = el('span', 'fb-key-kbd fb-enter', 'Enter')
  enterKbd.setAttribute('aria-hidden', 'true')
  const sendCap = el('span', 'vx-craft-cap')
  sendCap.append(enterKbd, sendLegend)
  const sendLed = el('span', 'vx-craft-led')
  sendLed.setAttribute('aria-hidden', 'true')
  sendBtn.append(sendCap, sendLed)

  actionRow.append(dlBtn, urgentBtn, cancelBtn, sendBtn)

  plate.append(head, groove1, shotWrap, catsRow, rowBreak, textIn, metaLine, statusLine, groove2, actionRow)
  card.append(plate)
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
  let urgentAvailable = false
  let urgentNow = false
  let capabilitiesChecked = false
  let capabilitiesInFlight = false
  syncThumbSummary()

  const syncUrgentBtn = () => {
    urgentBtn.hidden = !urgentAvailable
    urgentBtn.classList.toggle('on', urgentAvailable && urgentNow)
    urgentBtn.setAttribute('aria-pressed', urgentAvailable && urgentNow ? 'true' : 'false')
  }

  // Lazily check owner Cloudflare Access webhook capability on F8 open (zero Worker requests on normal visits).
  // Retries on transient network failure instead of permanently hiding the toggle until reload.
  const checkCapabilitiesOnce = () => {
    if (capabilitiesChecked || capabilitiesInFlight) return
    const ep = o.recorder.feedbackEndpoint
    if (!ep || typeof fetch !== 'function') {
      capabilitiesChecked = true
      return
    }
    capabilitiesInFlight = true
    const capUrl = `${ep.replace(/\/+$/, '')}/capabilities`
    void fetch(capUrl, { method: 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then((res) => {
        if (!res.ok) return null
        capabilitiesChecked = true
        return res.json()
      })
      .then((data: unknown) => {
        if (!data || typeof data !== 'object') return
        const rec = data as { owner?: unknown; urgentWebhook?: unknown }
        if (rec.owner === true && rec.urgentWebhook === true) {
          urgentAvailable = true
          syncUrgentBtn()
        }
      })
      .catch(() => {
        // Transient network error: leave capabilitiesChecked = false so a later F8 open retries.
      })
      .finally(() => {
        capabilitiesInFlight = false
      })
  }

  urgentBtn.addEventListener('click', () => {
    if (!urgentAvailable) return
    urgentNow = !urgentNow
    syncUrgentBtn()
  })

  const syncCatButtons = () => {
    for (const [k, btn] of catButtons) {
      const on = k === (selectedCat || (pin ? 'spot' : ''))
      btn.classList.toggle('on', on)
      btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    }
    syncSendLabel()
  }

  const clearDraft = () => {
    draftText = ''
    draftCat = ''
    selectedCat = ''
    urgentNow = false
    syncUrgentBtn()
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
    syncHardwareBuild()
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

  let capturing = false
  let pinSeq = 0

  const close = (opts?: { discardDraft?: boolean }) => {
    openToken++
    pinSeq++
    pendingCapture = null
    capturing = false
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
    if (!frozen) { metaPlace.title = metaPlace.textContent = metaCounts.textContent = metaShort.textContent = ''; return }
    const parts: string[] = []
    const last = frozen.keyframes[frozen.keyframes.length - 1]
    if (last) parts.push(`pos ${last.pose[0]}, ${last.pose[1]}, ${last.pose[2]} m (${last.mode})`)
    if (frozen.pick?.geo?.tile) parts.push(`tile ${frozen.pick.geo.tile}`)
    if (!frozen.pick?.geo?.street && frozen.pick?.geo?.latLon) parts.push(`${frozen.pick.geo.latLon[0]}, ${frozen.pick.geo.latLon[1]}`)
    if (frozen.pick?.geo?.street) parts.push(frozen.pick.geo.street)
    if (frozen.pick?.nearVehicle) parts.push(`near ${frozen.pick.nearVehicle.name}`)
    metaPlace.title = metaPlace.textContent = parts.join(' · ')
    const inv = frozen.diagnostics?.workers?.invisibleHit ?? frozen.summary?.invisibleHit ?? 0
    const late = frozen.diagnostics?.workers?.lateSectorInFrustum ?? frozen.summary?.lateSectorInFrustum ?? 0
    const streamNote = inv || late ? ` · invHit ${inv} · lateSec ${late}` : ''
    const counts = `${frozen.keyframes.length} frames · ${frozen.anomalies.length} anomalies${streamNote}`
    metaCounts.textContent = (parts.length ? ' · ' : '') + counts + (frozen.previousCrash ? ' · includes previous crash' : '')

    const shortParts: string[] = []
    if (frozen.pick?.geo?.street) shortParts.push(frozen.pick.geo.street.toUpperCase())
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
    syncCatButtons()
    const pinReq = ++pinSeq
    const token = openToken
    void o.recorder.pickAt(pin).then((picked) => {
      if (token !== openToken || pinReq !== pinSeq || !frozen) return
      // Replace stale pick metadata with the pinned result (or clear it if visibility buffers were released while hidden, #1733).
      frozen.pick = picked ?? null
      updateMeta()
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
    checkCapabilitiesOnce()
    syncUrgentBtn()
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
    checkCapabilitiesOnce()
    syncUrgentBtn()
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

    capturing = true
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
    }).finally(() => {
      if (token === openToken) capturing = false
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
    sendLegend.textContent = 'Sending…'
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
    const wantUrgent = Boolean(urgentAvailable && urgentNow)
    const payload: FeedbackPayload = {
      ...frozen,
      feedback: {
        message: effectiveMsg.slice(0, 2000),
        ...(effectiveCat ? { category: effectiveCat } : {}),
        ...(pin ? { pin } : {}),
        ...(wantUrgent ? { urgent: true } : {}),
      },
    }
    try {
      const res = await o.recorder.submitFeedback(payload)
      if (res.sent) {
        close({ discardDraft: true })
        const urgentNote = res.urgent
          ? ' · Urgent triage queued (bursts coalesce)'
          : wantUrgent
            ? ' · Saved (urgent skipped — sign in to Access again)'
            : ''
        o.hud.notice(`Feedback saved${res.id ? ` (${res.id})` : ''}${urgentNote}`, 4500)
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

  const focusables = () => [...card.querySelectorAll<HTMLElement>('button:not([disabled]), textarea:not([disabled])')]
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
    if (e.key === 'Enter' && e.target === textIn && e.shiftKey) return
    if (e.key === 'Enter' && !e.isComposing && e.target !== cancelBtn && e.target !== dlBtn && e.target !== closeBtn && e.target !== urgentBtn) {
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
  addEventListener('storage', (e) => {
    if (!e.key || e.key === HARDWARE_BUILD_KEY) syncHardwareBuild()
  })
  addEventListener(HARDWARE_BUILD_EVENT, syncHardwareBuild)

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
    get isCapturing() { return capturing },
  }
}
