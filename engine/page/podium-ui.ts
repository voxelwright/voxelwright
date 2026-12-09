// The Car Podium's controls for a visitor (studio.voxelwright.world, page/podium.ts): the car, the camera, the scene and
// its lights, styled in slim Voxelmorphism 2.0 hardware (#812). The workshop's tools (bake, mask
// patching, pick and provenance, shader views, raw status) stay in the local Studio (studio/workbench-ext.ts).
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import { hexToLinearRgb, linearRgbToHex, type AssetWorkbench, type StudioLightPresetId } from './workbench.ts'
import { STUDIO_LIGHT_PRESETS } from './workbench-lights.ts'
import { WORKBENCH_KNOB_SPECS } from './workbench-knobs.ts'
import type { UpscaleMode, UpscalePreset } from './taa.ts'
import type { PodiumCamera } from './podium-camera.ts'
import type { PodiumGraphics, PodiumRecord } from './podium.ts'
// The paint picker and its finishes are the game's too (a garage's respray, #711): one owner, paint.ts.
import { hexToPaint, paintPicker, paintPickerHtml } from './paint.ts'

/** Primary camera presets anchored on the floating bottom rail. */
const PRIMARY_CAMERAS: readonly (readonly [id: string, label: string, aria?: string])[] = [
  ['three-quarter', 'Corner'],
  ['front', 'Front'],
  ['rear', 'Rear'],
  ['side', 'Side'],
  ['close-wheel', 'Wheel'],
  ['seat', 'Seat', 'Driver’s seat'],
]

/** Secondary camera presets tucked under the compact '+' rail toggle. */
const MORE_CAMERAS: readonly (readonly [id: string, label: string, aria?: string])[] = [
  ['top', 'Top'],
  ['close', 'Close'],
  ['close-badge-front', 'Badge', 'Front badge'],
]

const QUICK_RIGS: readonly StudioLightPresetId[] = ['nfs-white', 'nfs-neon', 'nfs-cyber', 'sunlight']

const HW_FINISHES: readonly (readonly [id: 'alloy' | 'walnut' | 'smoke' | 'opal', label: string])[] = [
  ['alloy', 'Alloy'],
  ['walnut', 'Walnut'],
  ['smoke', 'Smoke'],
  ['opal', 'Opal'],
]
const FINISH_STORAGE_KEY = 'vw-podium-finish'

const LIGHT_KNOB_FADERS: readonly (readonly [string, string])[] = [
  ['ambientScale', 'Ambient'],
  ['tubeIntensity', 'Tubes'],
  ['pointIntensity', 'Lamps'],
]

const OPTIC_KNOB_FADERS: readonly (readonly [string, string])[] = [
  ['paintRoughScale', 'Paint roughness'],
  ['fresnelGain', 'Edge sheen'],
  ['envReflectGain', 'Reflections'],
  ['podiumReflGain', 'Floor reflection'],
]

const SPEC_BY_KEY = new Map(WORKBENCH_KNOB_SPECS.map((s) => [s.key, s]))

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
/** The published scene picker uses the IDE’s values, labels and order. */
export const podiumSceneOptions = () => STUDIO_LIGHT_PRESETS.map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join('')
const title = (s: string) => s.replace(/(^|[-_ ])(\w)/g, (_, sep: string, c: string) => `${sep ? ' ' : ''}${c.toUpperCase()}`)
const pad2 = (n: number) => String(n).padStart(2, '0')

const GEAR_SVG = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="2.9"/><path d="M10 2.5v2.1M10 15.4v2.1M2.5 10h2.1M15.4 10h2.1M4.7 4.7l1.5 1.5M13.8 13.8l1.5 1.5M15.3 4.7l-1.5 1.5M6.2 13.8l-1.5 1.5"/></svg>'

const STYLE = /* css */ `
/* Car Podium — Slim Voxelmorphism 2.0 Hardware Configurator (#812).
   The inspected car stays the hero: 296px desktop rail, collapsible mobile sheet,
   floating bottom camera rail centered under the car, zero transition: all. */
html:has(#podium-panel) { view-transition-name: none; --podium-rail: 296px; --podium-shelf: 0px; }
body:has(#podium-panel) { background: #0f141a; }
body:has(#podium-panel) > canvas:first-of-type { view-transition-name: podium-stage; }
::view-transition { pointer-events: none; }
::view-transition-old(podium-stage), ::view-transition-new(podium-stage) { animation-duration: 150ms; }
@media (min-width: 641px) {
  body:has(#podium-panel:not([hidden])) > canvas:first-of-type { width: calc(100vw - var(--podium-rail, 296px)); }
}
@media (max-width: 640px) {
  body:has(#podium-panel:not([hidden])) > canvas:first-of-type { height: calc(100dvh - var(--podium-shelf, 360px)); }
}

/* ── Corner model nameplate (#podium-name) ── */
#podium-name {
  position: fixed;
  z-index: 6;
  left: max(14px, env(safe-area-inset-left));
  bottom: max(14px, env(safe-area-inset-bottom));
  margin: 0;
  padding: 2px;
  border-radius: 6px;
  pointer-events: none;
  max-inline-size: min(240px, calc(100vw - 92px));
}
#podium-name .podium-badge-plate {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 9px;
  border-radius: 4px;
  max-inline-size: 100%;
}
#podium-name .podium-badge-dot {
  inline-size: 5px;
  block-size: 5px;
  border-radius: 50%;
  flex: none;
  background: var(--vx-hw-cyan);
  box-shadow: 0 0 6px var(--vx-hw-cyan-glow);
}
#podium-name .podium-badge-name {
  font: 600 10.5px/1.1 var(--vx-font);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--vx-hw-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-name .podium-badge-tag {
  font: 600 9.5px/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.06em;
  color: var(--vx-hw-amber);
  background: var(--vx-hw-well);
  padding: 2px 5px;
  border-radius: 3px;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.72) inset;
  flex: none;
}

/* ── Collapsed corner toggle key (#podium-gear) ── */
#podium-gear {
  position: fixed;
  z-index: 7;
  right: max(14px, env(safe-area-inset-right));
  top: max(14px, env(safe-area-inset-top));
  padding: 3px;
  border-radius: 7px;
  cursor: pointer;
  border: 0;
  -webkit-tap-highlight-color: transparent;
}
#podium-gear[hidden], #podium-panel[hidden] { display: none !important; }
#podium-gear .gear-cap {
  inline-size: 34px;
  block-size: 34px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
#podium-gear:focus-visible { outline: 2px solid var(--vx-hw-cyan); outline-offset: 2px; }
@media (hover: hover) and (pointer: fine) {
  #podium-gear:hover .gear-cap { filter: brightness(1.09); }
}
#podium-gear:active .gear-cap { transform: translateY(1.5px); }

/* ── Floating slim bottom camera rail (#podium-cams) ── */
#podium-cams {
  position: fixed;
  z-index: 6;
  left: 50%;
  bottom: max(12px, env(safe-area-inset-bottom));
  transform: translateX(-50%);
  padding: 3px;
  border-radius: 7px;
  max-inline-size: calc(100vw - 24px);
  pointer-events: auto;
  transition: left var(--vx-panel-time, 300ms) var(--vx-panel-ease), bottom var(--vx-panel-time, 300ms) var(--vx-panel-ease);
}
@media (min-width: 641px) {
  body:has(#podium-panel:not([hidden])) #podium-cams {
    left: calc((100vw - var(--podium-rail, 296px)) / 2);
    max-inline-size: calc(100vw - var(--podium-rail, 296px) - 24px);
  }
}
@media (max-width: 960px) and (min-width: 641px) {
  /* Move corner badge to top-left on mid-width desktops so it never meets the camera rail. */
  #podium-name { top: max(12px, env(safe-area-inset-top)); bottom: auto; }
}
#podium-cams .cam-primary-bank {
  max-inline-size: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}
#podium-cams .cam-primary-bank::-webkit-scrollbar { display: none; }
#podium-cams .vx-hw-key {
  padding: 8px 10px 6px;
  font-size: 9.5px;
  letter-spacing: 0.06em;
  min-block-size: 30px;
}
#podium-cams .cam-more {
  padding-inline: 9px;
  font-family: var(--vx-mono);
  font-size: 11px;
}
#podium-cams .cam-popover {
  position: absolute;
  right: 0;
  bottom: calc(100% + 7px);
  padding: 3px;
  border-radius: 7px;
  z-index: 8;
  opacity: 1;
  transform: translateY(0);
  transition: opacity 140ms var(--vx-ease-out), transform 180ms var(--vx-ease-out);
}
#podium-cams .cam-popover[hidden] { display: none !important; }
@starting-style {
  #podium-cams .cam-popover { opacity: 0; transform: translateY(6px); }
}

/* Shared tiny top status LED on latching hardware keys */
:is(#podium-cams, #podium-panel) .vx-hw-key {
  padding-top: 9px;
}
:is(#podium-cams, #podium-panel) .vx-hw-key > .led {
  position: absolute;
  top: 3px;
  left: 50%;
  transform: translateX(-50%);
  inline-size: 10px;
  block-size: 1.8px;
  border-radius: 1px;
  background: rgb(160 176 188 / 0.24);
  pointer-events: none;
  transition: background 140ms var(--vx-ease-out), box-shadow 140ms var(--vx-ease-out);
}
:is(#podium-cams, #podium-panel) .vx-hw-key:is([aria-pressed="true"], [aria-selected="true"], .is-on) > .led {
  background: var(--vx-hw-cyan);
  box-shadow: 0 0 6px var(--vx-hw-cyan-glow);
}

/* ── Slim right-hand 4-tab alloy configurator (#podium-panel) ── */
#podium-panel {
  position: fixed;
  z-index: 7;
  right: max(12px, env(safe-area-inset-right));
  top: max(12px, env(safe-area-inset-top));
  bottom: max(12px, env(safe-area-inset-bottom));
  inline-size: min(276px, calc(100vw - 24px));
  box-sizing: border-box;
  display: flex;
  pointer-events: auto;
  overflow: visible;
  opacity: 1;
  transform: translate3d(0, 0, 0);
  transition: transform var(--vx-panel-time, 300ms) var(--vx-panel-ease), opacity 180ms var(--vx-ease-out);
}
@starting-style {
  #podium-panel { opacity: 0; transform: translate3d(14px, 0, 0); }
}
#podium-panel > .vx-plate {
  flex: 1 1 auto;
  min-inline-size: 0;
  min-block-size: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 10px 8px;
  overflow: clip;
  font: 400 12.5px/1.35 var(--vx-font);
  color: var(--vx-hw-ink);
}
#podium-panel header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-inline: 2px;
  flex: none;
}
#podium-panel header h1 {
  flex: 1;
  min-inline-size: 0;
  margin: 0;
  font: 600 12px/1.15 var(--vx-font);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--vx-hw-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-panel .fold {
  inline-size: 26px;
  block-size: 26px;
  padding: 0;
  font: 600 14px/1 var(--vx-mono);
  flex: none;
}

/* 4-tab latching hardware strip */
#podium-panel .pod-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  inline-size: 100%;
  box-sizing: border-box;
  flex: none;
}
#podium-panel .pod-tabs > [role="tab"] {
  padding: 9px 2px 6px;
  font-size: 8.5px;
  letter-spacing: 0.06em;
  min-block-size: 28px;
  min-inline-size: 0;
}

/* Scrollable body with multi-stop eased fade */
#podium-panel .scroll {
  flex: 1 1 auto;
  min-block-size: 0;
  overflow-y: auto;
  overflow-x: clip;
  overscroll-behavior: contain;
  padding: 10px 2px 18px;
  scrollbar-width: thin;
  scrollbar-color: var(--vx-hw-rule) transparent;
}
#podium-panel .scroll.vx-fade-y {
  mask-image: linear-gradient(180deg, transparent 0px, rgb(0 0 0 / 0.45) 4px, #000 10px, #000 calc(100% - 14px), rgb(0 0 0 / 0.45) calc(100% - 5px), transparent 100%);
  -webkit-mask-image: linear-gradient(180deg, transparent 0px, rgb(0 0 0 / 0.45) 4px, #000 10px, #000 calc(100% - 14px), rgb(0 0 0 / 0.45) calc(100% - 5px), transparent 100%);
}
#podium-panel .pod-pane {
  display: grid;
  gap: 11px;
  align-content: start;
}
#podium-panel .pod-pane[hidden] { display: none !important; }

/* Section groups & field labels */
#podium-panel .sec {
  display: grid;
  gap: 6px;
}
#podium-panel .sec[hidden] { display: none !important; }
#podium-panel .sec + .sec {
  padding-top: 9px;
  border-top: 1px solid var(--vx-hw-rule);
}
#podium-panel .sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
#podium-panel .fld-lbl {
  margin: 0;
  font: 600 9px/1 var(--vx-font);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim);
}
#podium-panel .note {
  margin: 0;
  font-size: 11px;
  line-height: 1.35;
  color: var(--vx-hw-ink-dim);
}

/* Recessed machined <select> */
#podium-panel .sel-wrap {
  position: relative;
  display: block;
}
#podium-panel .sel-wrap::after {
  content: "▾";
  position: absolute;
  right: 9px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 10px;
  color: var(--vx-hw-ink-dim);
  pointer-events: none;
}
#podium-panel select.podium-select {
  appearance: none;
  -webkit-appearance: none;
  inline-size: 100%;
  min-block-size: 32px;
  padding: 5px 24px 5px 9px;
  border: 0;
  border-radius: 4px;
  background: var(--vx-hw-cap-top);
  color: var(--vx-hw-cap-ink);
  font: 500 12px/1.2 var(--vx-font);
  cursor: pointer;
  box-shadow:
    0 1px 0 rgb(255 255 255 / 0.14) inset,
    0 0 0 1px var(--vx-hw-rule) inset,
    0 1.5px 3px rgb(0 0 0 / 0.44);
}
#podium-panel select.podium-select:disabled { opacity: 0.48; cursor: default; }
#podium-panel select.podium-select:focus-visible { outline: 2px solid var(--vx-hw-cyan); outline-offset: 1px; }
:root:not([data-vx-finish="opal"]) #podium-panel select.podium-select { color-scheme: dark; }
[data-vx-finish="opal"] #podium-panel select.podium-select { color-scheme: light; }

/* Input zoom prevention on iOS Safari */
#podium-panel input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]),
#podium-panel textarea { font-size: 16px; }
@media (pointer: coarse) {
  #podium-panel select.podium-select { font-size: 16px; min-block-size: 38px; }
}

/* Latching radio banks (variants, finishes) */
#podium-panel .radio-bank {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  inline-size: 100%;
  box-sizing: border-box;
}
#podium-panel .radio-bank.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
#podium-panel .radio-bank > label {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: 0;
  min-block-size: 28px;
  padding: 9px 4px 6px;
  border-radius: 4px;
  background: var(--vx-hw-cap-top);
  color: var(--vx-hw-cap-ink);
  font: 600 9px/1 var(--vx-font);
  letter-spacing: 0.05em;
  text-transform: uppercase;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  user-select: none;
  -webkit-tap-highlight-color: transparent;
  box-shadow:
    0 1px 0 rgb(255 255 255 / 0.14) inset,
    0 -1.5px 0 rgb(0 0 0 / 0.36) inset,
    0 2px 0 var(--vx-hw-cap-side);
  transition: transform 120ms var(--vx-ease-out);
}
#podium-panel .radio-bank > label > input {
  position: absolute;
  inset: 0;
  opacity: 0;
  margin: 0;
  cursor: pointer;
}
#podium-panel .radio-bank > label > .led {
  position: absolute;
  top: 3px;
  left: 50%;
  transform: translateX(-50%);
  inline-size: 9px;
  block-size: 1.8px;
  border-radius: 1px;
  background: rgb(160 176 188 / 0.24);
  pointer-events: none;
}
#podium-panel .radio-bank > label:has(> input:checked) {
  background: var(--vx-hw-cap-on);
  box-shadow:
    0 0 0 1px rgb(110 247 230 / 0.82),
    0 0 7px var(--vx-hw-cyan-glow),
    0 -2px 5px rgb(92 242 224 / 0.22) inset,
    0 1.5px 0 #163335;
}
#podium-panel .radio-bank > label:has(> input:checked) > .led {
  background: var(--vx-hw-cyan);
  box-shadow: 0 0 5px var(--vx-hw-cyan-glow);
}
#podium-panel .radio-bank > label:has(> input:focus-visible) {
  outline: 2px solid var(--vx-hw-cyan);
  outline-offset: 1px;
}
#podium-panel .radio-bank > label:active { transform: translateY(1px); }
@media (hover: hover) and (pointer: fine) {
  #podium-panel .radio-bank > label:hover:not(:has(> input:checked)) { filter: brightness(1.07); }
}

/* Paint picker swatches (.vx-swatch domed chips) & custom colour row */
#podium-panel .paint-swatches {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 5px;
  padding: 4px;
  border-radius: 5px;
  background: var(--vx-hw-well);
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.78) inset, 0 1px 0 var(--vx-hw-rim-hi);
}
#podium-panel .paint-swatch {
  position: relative;
  display: grid;
  place-items: center;
  cursor: pointer;
  margin: 0;
}
#podium-panel .paint-swatch input {
  position: absolute;
  inset: -4px;
  opacity: 0;
  margin: 0;
  cursor: pointer;
}
#podium-panel .paint-swatch i.vx-swatch {
  display: block;
  inline-size: 100%;
  aspect-ratio: 1;
  border-radius: 4px;
  background:
    linear-gradient(145deg, rgb(255 255 255 / 0.36) 0%, transparent 46%, rgb(0 0 0 / 0.32) 100%),
    var(--paint);
}
#podium-panel .paint-swatch input:checked + i.vx-swatch {
  box-shadow: 0 0 0 1.5px #ffffff, 0 0 0 2.5px var(--vx-hw-cyan), 0 0 8px var(--vx-hw-cyan-glow);
}
#podium-panel .paint-swatch input:focus-visible + i.vx-swatch {
  outline: 2px solid var(--vx-hw-cyan);
  outline-offset: 2px;
}
#podium-panel .row {
  display: flex;
  align-items: center;
  gap: 8px;
}
#podium-panel .row > .grow {
  flex: 1;
  min-inline-size: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-panel input[type="color"] {
  inline-size: 38px;
  block-size: 36px;
  min-inline-size: 36px;
  min-block-size: 36px;
  padding: 2px;
  border: 0;
  border-radius: 4px;
  background: var(--vx-hw-well);
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.76) inset, 0 0 0 1px var(--vx-hw-rule);
  cursor: pointer;
  flex: none;
}
#podium-panel input[type="color"]:focus-visible { outline: 2px solid var(--vx-hw-cyan); outline-offset: 1px; }
#podium-panel input.paint[data-own]::-webkit-color-swatch {
  background: repeating-linear-gradient(135deg, #2b343c 0 5px, #47545f 5px 8px) !important;
  border: 0;
  border-radius: 2px;
}
#podium-panel input.paint[data-own]::-moz-color-swatch {
  background: repeating-linear-gradient(135deg, #2b343c 0 5px, #47545f 5px 8px) !important;
  border: 0;
  border-radius: 2px;
}
#podium-panel .paint-reset {
  padding: 6px 9px 5px;
  font-size: 9px;
  min-block-size: 28px;
}
#podium-panel .paint-reset[hidden] { display: none !important; }

/* Glowing hardware slide switches */
#podium-panel .switch-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}
#podium-panel .sw-tile {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 7px;
  border-radius: 5px;
  background: rgb(0 0 0 / 0.14);
  box-shadow: 0 0 0 1px var(--vx-hw-rule) inset;
  cursor: pointer;
  user-select: none;
  min-block-size: 34px;
  -webkit-tap-highlight-color: transparent;
}
[data-vx-finish="opal"] #podium-panel .sw-tile { background: rgb(255 255 255 / 0.34); }
#podium-panel .sw-lbl {
  font: 600 9px/1.1 var(--vx-font);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vx-hw-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-panel .pod-sw {
  position: relative;
  display: inline-flex;
  align-items: center;
  inline-size: 36px;
  block-size: 18px;
  border-radius: 999px;
  background: var(--vx-hw-well);
  box-shadow: 0 1.5px 3px rgb(0 0 0 / 0.84) inset, 0 1px 0 var(--vx-hw-rim-hi);
  padding: 2px;
  box-sizing: border-box;
  flex: none;
}
#podium-panel .pod-sw::before {
  content: "";
  position: absolute;
  inset: 2.5px;
  border-radius: 999px;
  background: transparent;
  transition: background 140ms var(--vx-ease-out), box-shadow 140ms var(--vx-ease-out);
}
#podium-panel .pod-sw > i {
  display: block;
  inline-size: 16px;
  block-size: 14px;
  border-radius: 999px;
  position: relative;
  z-index: 1;
  background:
    repeating-linear-gradient(90deg, rgb(0 0 0 / 0.18) 0 1px, transparent 1px 3px),
    linear-gradient(180deg, #e7ecef, #9ba5ac);
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.62), 0 0.5px 0 #fff inset;
  transform: translateX(0);
  transition: transform var(--vx-slide-time, 220ms) var(--vx-slide-ease, var(--vx-ease-out));
}
#podium-panel .sw-tile input,
#podium-panel .light-sw input {
  position: absolute;
  inset: 0;
  opacity: 0;
  margin: 0;
  cursor: pointer;
}
#podium-panel :is(.sw-tile, .light-sw):has(> input:checked) .pod-sw::before {
  background: linear-gradient(90deg, #2bc2b2, #7efcf0);
  box-shadow: 0 0 8px var(--vx-hw-cyan-glow);
}
#podium-panel .sw-tile.amber:has(> input:checked) .pod-sw::before {
  background: linear-gradient(90deg, #f5942e, #ffe29d);
  box-shadow: 0 0 9px var(--vx-hw-amber-glow);
}
#podium-panel .sw-tile.stop:has(> input:checked) .pod-sw::before {
  background: linear-gradient(90deg, #d93f32, #ff7a6b);
  box-shadow: 0 0 8px rgb(232 79 64 / 0.52);
}
#podium-panel :is(.sw-tile, .light-sw):has(> input:checked) .pod-sw > i {
  transform: translateX(16px);
}
#podium-panel :is(.sw-tile, .light-sw):has(> input:focus-visible) .pod-sw {
  outline: 2px solid var(--vx-hw-cyan);
  outline-offset: 2px;
}

/* Quick rig chips & hardware finish bank */
#podium-panel .chip-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  inline-size: 100%;
  box-sizing: border-box;
}
#podium-panel .chip-grid .vx-hw-key {
  padding: 9px 6px 6px;
  font-size: 9px;
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-panel .finish-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  inline-size: 100%;
  box-sizing: border-box;
}
#podium-panel .finish-grid .vx-hw-key {
  padding: 8px 3px 6px;
  font-size: 8.5px;
  gap: 3px;
  flex-direction: column;
}
#podium-panel .fin-dot {
  inline-size: 12px;
  block-size: 12px;
  border-radius: 50%;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.65), 0 0 0 1px rgb(255 255 255 / 0.25) inset;
  flex: none;
}
#podium-panel .fin-dot[data-f="alloy"]  { background: linear-gradient(135deg, #6b7d88, #2b373f); }
#podium-panel .fin-dot[data-f="walnut"] { background: linear-gradient(135deg, #8b6040, #3f2717); }
#podium-panel .fin-dot[data-f="smoke"]  { background: linear-gradient(135deg, #3e4652, #12151a); }
#podium-panel .fin-dot[data-f="opal"]   { background: linear-gradient(135deg, #f3f7fa, #9ab0be); }
#podium-panel .pod-applying {
  margin: 0;
  padding: 5px 8px;
  border-radius: 4px;
  background: #0a0e12;
  border: 1px solid color-mix(in srgb, var(--vx-hw-amber, #f5b947) 48%, transparent);
  color: #ffe8b8;
  font: 600 11px/1.25 var(--vx-font);
}
#podium-panel .pod-applying[hidden] { display: none; }

/* Spun-brass rotary encoders with 11-pip LED arc (.vx-rotary data-vx-pips="11") */
#podium-panel .dial-shelf {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  padding: 6px 4px;
  border-radius: 5px;
  background: rgb(0 0 0 / 0.14);
  box-shadow: 0 0 0 1px var(--vx-hw-rule) inset;
}
[data-vx-finish="opal"] #podium-panel .dial-shelf { background: rgb(255 255 255 / 0.34); }
#podium-panel .dial-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  user-select: none;
}
#podium-panel .dial-ring {
  position: relative;
  inline-size: 56px;
  block-size: 56px;
  display: grid;
  place-items: center;
}
#podium-panel .dial-pips {
  position: absolute;
  inset: 0;
  inline-size: 100%;
  block-size: 100%;
  pointer-events: none;
}
#podium-panel .dial-ring:has(.vx-rotary[data-vx-live]) .dial-pips { display: none; }
#podium-panel .dial-ring .vx-rotary {
  inline-size: 40px;
  block-size: 40px;
  --vx: 1.5px;
}
#podium-panel .dial-ring .vx-rotary:not([data-vx-live])::before {
  inset: 3px;
  border: 2px solid #181c20;
  background: conic-gradient(from 25deg, #c9ae72, #f4e2b2, #8c703c, #e2c98d, #70582c, #edd9a6, #b5975c, #c9ae72);
  box-shadow:
    0 0 0 1px rgb(255 255 255 / 0.08),
    0 3px 6px rgb(0 0 0 / 0.65),
    0 1px 1px rgb(255 248 224 / 0.55) inset;
}
#podium-panel .dial-ring .vx-rotary:not([data-vx-live])::after {
  inset: 5px;
  background: linear-gradient(#1b1710, #1b1710) center 8% / 2.2px 28% no-repeat;
}
#podium-panel .dial-lbl {
  font: 600 8.5px/1 var(--vx-font);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim);
}
#podium-panel .dial-val {
  font-size: 10px;
  padding: 2.5px 6px;
  min-inline-size: 40px;
}

/* Recessed machined faders (1:1 tracking via native range, tabular-nums readout) */
#podium-panel .faders { display: grid; gap: 8px; }
#podium-panel .fader {
  display: grid;
  gap: 4px;
}
#podium-panel .fader-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
#podium-panel .fader-head > span {
  font: 500 11px/1.1 var(--vx-font);
  color: var(--vx-hw-ink-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-panel .fader-head > output {
  font: 600 10.5px/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  color: var(--vx-hw-ink);
  flex: none;
}
#podium-panel .pod-fader {
  position: relative;
  display: flex;
  align-items: center;
  block-size: 22px;
  --pct: 50%;
}
#podium-panel .pod-fader-track {
  inline-size: 100%;
  block-size: 7px;
  border-radius: 4px;
  background: var(--vx-hw-well);
  box-shadow: 0 1.5px 3px rgb(0 0 0 / 0.86) inset, 0 1px 0 var(--vx-hw-rim-hi);
  position: relative;
  overflow: hidden;
  pointer-events: none;
}
#podium-panel .pod-fader-fill {
  position: absolute;
  left: 0;
  top: 1px;
  bottom: 1px;
  inline-size: var(--pct);
  border-radius: 3px;
  background: linear-gradient(90deg, #25b3a4, #74f9ea);
  box-shadow: 0 0 8px var(--vx-hw-cyan-glow);
}
#podium-panel .pod-fader.amber .pod-fader-fill {
  background: linear-gradient(90deg, #d9822b, #ffc973 75%, #fff2c4);
  box-shadow: 0 0 8px var(--vx-hw-amber-glow);
}
#podium-panel .pod-fader-thumb {
  position: absolute;
  top: 50%;
  left: clamp(8px, var(--pct), calc(100% - 8px));
  inline-size: 14px;
  block-size: 17px;
  transform: translate(-50%, -50%);
  border-radius: 3px;
  background:
    repeating-linear-gradient(90deg, rgb(0 0 0 / 0.16) 0 1.5px, rgb(255 255 255 / 0.22) 1.5px 3px),
    linear-gradient(180deg, #f2ede2 0%, #cfc6b4 100%);
  box-shadow: 0 1px 0 #fff inset, 0 -1.5px 0 rgb(60 50 35 / 0.45) inset, 0 2px 4px rgb(0 0 0 / 0.65);
  pointer-events: none;
}
#podium-panel .pod-fader-thumb::after {
  content: "";
  position: absolute;
  left: 50%;
  top: 2px;
  bottom: 2px;
  inline-size: 1.5px;
  transform: translateX(-50%);
  background: #17b8a8;
}
#podium-panel .pod-fader.amber .pod-fader-thumb::after { background: #5a3c1a; }
#podium-panel .pod-fader > input[type="range"] {
  position: absolute;
  inset: -6px 0;
  inline-size: 100%;
  block-size: calc(100% + 12px);
  margin: 0;
  opacity: 0;
  cursor: ew-resize;
  touch-action: pan-y;
}
#podium-panel .pod-fader:has(> input:disabled) { opacity: 0.44; }
#podium-panel .pod-fader:has(> input:disabled) > input { cursor: default; }
#podium-panel .pod-fader:has(> input:focus-visible) .pod-fader-track {
  outline: 2px solid var(--vx-hw-cyan);
  outline-offset: 2px;
}

/* Individual studio light rows */
#podium-panel .lights { display: grid; gap: 7px; }
#podium-panel .light {
  display: grid;
  grid-template-columns: auto auto 1fr auto;
  align-items: center;
  gap: 5px 7px;
  padding: 6px 7px;
  border-radius: 5px;
  background: rgb(0 0 0 / 0.14);
  box-shadow: 0 0 0 1px var(--vx-hw-rule) inset;
}
[data-vx-finish="opal"] #podium-panel .light { background: rgb(255 255 255 / 0.34); }
#podium-panel .light-sw { position: relative; display: inline-flex; cursor: pointer; }
#podium-panel .light input[type="color"] {
  inline-size: 36px;
  block-size: 36px;
  min-inline-size: 36px;
  min-block-size: 36px;
  padding: 4px;
}
#podium-panel .light .name {
  font: 500 11px/1.15 var(--vx-font);
  color: var(--vx-hw-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-inline-size: 0;
}
#podium-panel .light .light-val {
  font: 600 10px/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  color: var(--vx-hw-ink-dim);
}
#podium-panel .light .pod-fader { grid-column: 1 / -1; }

/* Graphics select labels */
#podium-panel .fld-group { display: grid; gap: 4px; min-inline-size: 0; }
#podium-panel .knobs-reset { inline-size: 100%; padding: 8px 10px 6px; font-size: 9.5px; }

/* Footer links & branch info */
#podium-panel .pod-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--vx-hw-rule);
  font-size: 11px;
  flex-wrap: wrap;
}
#podium-panel .pod-links { display: inline-flex; gap: 10px; }
#podium-panel .pod-links a {
  color: var(--vx-hw-cyan);
  text-decoration: none;
  font-weight: 500;
}
[data-vx-finish="opal"] #podium-panel .pod-links a { color: #0e6f68; }
@media (hover: hover) and (pointer: fine) {
  #podium-panel .pod-links a:hover { text-decoration: underline; }
}
#podium-panel .pod-build {
  font: 500 9.5px/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  color: var(--vx-hw-ink-dim);
  white-space: nowrap;
}

/* ── Mobile <= 640px: sleek collapsible bottom sheet, car hero above ── */
@media (max-width: 640px) {
  #podium-name {
    top: max(12px, env(safe-area-inset-top));
    left: max(12px, env(safe-area-inset-left));
    bottom: auto;
    max-inline-size: calc(100vw - 74px);
  }
  #podium-gear {
    top: max(12px, env(safe-area-inset-top));
    right: max(12px, env(safe-area-inset-right));
    bottom: auto;
  }
  #podium-cams {
    bottom: max(12px, env(safe-area-inset-bottom));
    max-inline-size: calc(100vw - 16px);
  }
  body:has(#podium-panel:not([hidden])) #podium-cams {
    bottom: calc(var(--podium-shelf, 400px) + 6px);
  }
  #podium-cams .vx-hw-key {
    padding: 8px 7px 6px;
    font-size: 8.8px;
    letter-spacing: 0.04em;
  }
  #podium-cams .cam-more { padding-inline: 8px; }
  #podium-panel {
    top: auto;
    left: max(8px, env(safe-area-inset-left));
    right: max(8px, env(safe-area-inset-right));
    bottom: max(8px, env(safe-area-inset-bottom));
    inline-size: auto;
    max-block-size: min(46dvh, 384px);
  }
  #podium-panel > .vx-plate { gap: 6px; padding: 8px 9px 6px; }
  #podium-panel .scroll { padding: 10px 2px 18px; }
  #podium-panel .pod-pane { gap: 9px; }
  #podium-panel .sec + .sec { padding-top: 7px; }
  @starting-style {
    #podium-panel { opacity: 0; transform: translate3d(0, 18px, 0); }
  }
}

/* ── Accessibility: reduced transparency, higher contrast, reduced motion ── */
@media (prefers-reduced-transparency: reduce) {
  #podium-name, #podium-cams, #podium-cams .cam-popover, #podium-panel {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
  }
  #podium-panel .sw-tile,
  #podium-panel .dial-shelf,
  #podium-panel .light {
    background: var(--vx-hw-well);
  }
}
@media (prefers-contrast: more) {
  #podium-panel .sw-tile,
  #podium-panel .dial-shelf,
  #podium-panel .light,
  #podium-panel select.podium-select {
    box-shadow: 0 0 0 1.5px var(--vx-hw-ink-dim) inset;
  }
  #podium-panel .radio-bank > label:has(> input:checked) {
    box-shadow: 0 0 0 2px var(--vx-hw-cyan);
  }
  #podium-panel .pod-fader-track {
    box-shadow: 0 0 0 1.5px var(--vx-hw-ink-dim);
  }
}
@media (prefers-reduced-motion: reduce) {
  #podium-cams,
  #podium-cams .cam-popover,
  #podium-panel,
  #podium-panel .pod-sw::before,
  #podium-panel .pod-sw > i,
  #podium-panel .radio-bank > label,
  :is(#podium-cams, #podium-panel) .vx-hw-key > .led {
    transition-duration: 0.001ms !important;
  }
}
`

type HardwareFinish = 'alloy' | 'walnut' | 'smoke' | 'opal'
type PodiumTab = 'car' | 'scene' | 'lights' | 'optics'

function readSavedFinish(): HardwareFinish {
  try {
    const saved = localStorage.getItem(FINISH_STORAGE_KEY)
    if (saved === 'alloy' || saved === 'walnut' || saved === 'smoke' || saved === 'opal') return saved
  } catch { /* storage unavailable */ }
  return 'alloy'
}

function saveFinish(finish: HardwareFinish): void {
  try { localStorage.setItem(FINISH_STORAGE_KEY, finish) } catch { /* ignore private mode */ }
}

/** Puts the podium's controls on the page and keeps them in step with the workbench. */
export function mountPodium(wb: AssetWorkbench, record: PodiumRecord, graphics: PodiumGraphics, camera: PodiumCamera, choose: (car: string) => void): { root: HTMLElement } {
  const style = document.createElement('style')
  style.textContent = STYLE
  const sheet = document.createElement('link')
  sheet.rel = 'stylesheet'
  sheet.href = new URL('../kit/voxelmorphism.css', import.meta.url).href
  document.head.append(sheet, style)

  let activeFinish: HardwareFinish = readSavedFinish()
  document.documentElement.dataset.vxLook = 'slim'
  document.documentElement.style.setProperty('--vx-look', 'slim')
  document.documentElement.dataset.vxFinish = activeFinish
  const plainOnly = new URLSearchParams(location.search).get('kit') === 'plain'
  if (plainOnly) document.documentElement.setAttribute('data-vx-plain', '')

  type Kit = {
    adopt(root?: Element): void
    release(root?: Element): void
    refresh(el: Element): void
    applySlimFinish?: (name: string, rootEl?: Element | null) => string
    getStage?: () => { lives?: Map<Element, { recolor?: () => void }> } | null
  }
  let kit: Kit | null = null
  const adoptRotaries = (scope: Element) => {
    if (!kit) return
    for (const r of scope.querySelectorAll('.vx-rotary')) kit.adopt(r)
  }

  // ── Corner nameplate (#podium-name) ──
  const caption = document.createElement('div')
  caption.id = 'podium-name'
  caption.className = 'vx-deck'
  caption.setAttribute('aria-live', 'polite')
  const badgeTagText = (activeCamLabel?: string) => {
    const cars = record.cars
    if (cars && cars.length > 1) {
      const idx = Math.max(0, cars.findIndex((c) => c.car === record.car))
      return `${pad2(idx + 1)}/${pad2(cars.length)}`
    }
    return (activeCamLabel || 'Corner').toUpperCase()
  }
  caption.innerHTML = `<div class="vx-plate podium-badge-plate"><span class="podium-badge-dot" aria-hidden="true"></span><span class="podium-badge-name">${esc(record.carName)}</span><span class="podium-badge-tag">${esc(badgeTagText('Corner'))}</span></div>`
  const badgeName = caption.querySelector<HTMLElement>('.podium-badge-name')!
  const badgeTag = caption.querySelector<HTMLElement>('.podium-badge-tag')!

  // ── Collapsed corner toggle key (#podium-gear) ──
  const gear = document.createElement('button')
  gear.id = 'podium-gear'
  gear.type = 'button'
  gear.className = 'vx-deck vx-hit-44'
  gear.title = 'Podium settings'
  gear.setAttribute('aria-label', 'Podium settings')
  gear.setAttribute('aria-controls', 'podium-panel')
  gear.setAttribute('aria-expanded', 'false')
  gear.innerHTML = `<span class="vx-hw-key gear-cap">${GEAR_SVG}</span>`

  // ── Floating slim bottom camera rail (#podium-cams) ──
  const camRail = document.createElement('nav')
  camRail.id = 'podium-cams'
  camRail.className = 'vx-deck'
  camRail.setAttribute('aria-label', 'Camera angles')
  camRail.innerHTML = `<div id="podium-cams-more" class="vx-deck cam-popover" hidden><div class="vx-key-bank cam-more-bank"></div></div><div class="vx-key-bank cam-primary-bank"></div>`
  const camPrimaryBank = camRail.querySelector<HTMLDivElement>('.cam-primary-bank')!
  const camMorePopover = camRail.querySelector<HTMLDivElement>('#podium-cams-more')!
  const camMoreBank = camRail.querySelector<HTMLDivElement>('.cam-more-bank')!

  // ── Slim 4-tab right-hand configurator (#podium-panel) ──
  const root = document.createElement('aside')
  root.id = 'podium-panel'
  root.className = 'vx-deck'
  root.hidden = true
  root.setAttribute('aria-label', 'Car Podium')
  const buildLabel = record.branch && record.commit ? `${record.branch} · ${record.commit.slice(0, 7)}` : record.commit ? record.commit.slice(0, 7) : ''
  root.innerHTML = /* html */ `
    <i class="vx-screw tl" aria-hidden="true"></i>
    <i class="vx-screw tr" aria-hidden="true"></i>
    <i class="vx-screw bl" aria-hidden="true"></i>
    <i class="vx-screw br" aria-hidden="true"></i>
    <div class="vx-plate">
      <header>
        <h1>${esc(record.carName)}</h1>
        <button class="vx-hw-key fold vx-hit-44" type="button" title="Close podium settings" aria-label="Close podium settings">×</button>
      </header>
      <div class="vx-key-bank pod-tabs" role="tablist" aria-label="Podium controls">
        <button class="vx-hw-key" id="podium-tab-car" role="tab" type="button" data-tab="car" aria-controls="podium-pane-car" aria-selected="true" tabindex="0"><i class="led" aria-hidden="true"></i>CAR</button>
        <button class="vx-hw-key" id="podium-tab-scene" role="tab" type="button" data-tab="scene" aria-controls="podium-pane-scene" aria-selected="false" tabindex="-1"><i class="led" aria-hidden="true"></i>SCENE</button>
        <button class="vx-hw-key" id="podium-tab-lights" role="tab" type="button" data-tab="lights" aria-controls="podium-pane-lights" aria-selected="false" tabindex="-1"><i class="led" aria-hidden="true"></i>LIGHTS</button>
        <button class="vx-hw-key" id="podium-tab-optics" role="tab" type="button" data-tab="optics" aria-controls="podium-pane-optics" aria-selected="false" tabindex="-1"><i class="led" aria-hidden="true"></i>OPTICS</button>
      </div>
      <div class="scroll vx-fade-y">
        <section class="pod-pane" id="podium-pane-car" role="tabpanel" aria-labelledby="podium-tab-car">
          ${record.cars && record.cars.length > 1 ? `<div class="sec">
            <span class="fld-lbl">Model</span>
            <span class="sel-wrap"><select class="model podium-select" aria-label="Model">
              ${record.cars.map((model) => `<option value="${esc(model.car)}"${model.car === record.car ? ' selected' : ''}${model.unavailable ? ' disabled' : ''}>${esc(model.carName)}${model.unavailable ? ' (unavailable)' : ''}</option>`).join('')}
            </select></span>
          </div>` : ''}
          <div class="sec variants-sec" hidden>
            <span class="fld-lbl">Variant &amp; Trim</span>
            <div class="vx-key-bank radio-bank variants" role="radiogroup" aria-label="Variant"></div>
          </div>
          <div class="sec paint-sec">
            <span class="fld-lbl">Paint &amp; Finish</span>
            ${paintPickerHtml({ name: 'podium', swatches: true })}
          </div>
          <div class="sec">
            <span class="fld-lbl">Lamps &amp; Camera</span>
            <div class="switch-grid">
              <label class="sw-tile amber"><span class="sw-lbl">Headlamps</span><input type="checkbox" role="switch" class="lamps"><span class="pod-sw"><i></i></span></label>
              <label class="sw-tile stop"><span class="sw-lbl">Brake</span><input type="checkbox" role="switch" class="brakes"><span class="pod-sw"><i></i></span></label>
              <label class="sw-tile"><span class="sw-lbl">Reverse</span><input type="checkbox" role="switch" class="reverse"><span class="pod-sw"><i></i></span></label>
              <label class="sw-tile"><span class="sw-lbl">Free cam</span><input type="checkbox" role="switch" class="free-camera"><span class="pod-sw"><i></i></span></label>
            </div>
            <p class="note camera-note">Drag or A/D to orbit. Scroll or pinch to zoom.</p>
          </div>
        </section>

        <section class="pod-pane" id="podium-pane-scene" role="tabpanel" aria-labelledby="podium-tab-scene" hidden>
          <div class="sec">
            <span class="fld-lbl">Studio Rig</span>
            <span class="sel-wrap"><select class="scenes podium-select" aria-label="Scene">
              ${podiumSceneOptions()}
              <option value="custom" disabled>Custom lights</option>
            </select></span>
            <div class="vx-key-bank chip-grid rig-chips" role="group" aria-label="Quick studio rigs">
              ${QUICK_RIGS.map((id) => {
                const meta = STUDIO_LIGHT_PRESETS.find((p) => p.id === id)
                return `<button class="vx-hw-key" type="button" data-rig="${id}" aria-pressed="false"><i class="led" aria-hidden="true"></i>${esc(meta?.label ?? id)}</button>`
              }).join('')}
            </div>
            <p class="note scene-note"></p>
          </div>
          <div class="sec">
            <span class="fld-lbl">Turntable &amp; Floor</span>
            <div class="faders stage-faders"></div>
          </div>
          <div class="sec">
            <span class="fld-lbl">Hardware Finish</span>
            <div class="vx-key-bank finish-grid hw-finishes" role="group" aria-label="Hardware finish">
              ${HW_FINISHES.map(([id, label]) => `<button class="vx-hw-key" type="button" data-hw-finish="${id}" aria-pressed="${String(id === activeFinish)}"><i class="led" aria-hidden="true"></i><span class="fin-dot" data-f="${id}" aria-hidden="true"></span><span>${label}</span></button>`).join('')}
            </div>
          </div>
        </section>

        <section class="pod-pane" id="podium-pane-lights" role="tabpanel" aria-labelledby="podium-tab-lights" hidden>
          <div class="sec">
            <span class="fld-lbl">Master Encoders</span>
            <div class="dial-shelf light-dials"></div>
          </div>
          <div class="sec">
            <span class="fld-lbl">Sun &amp; Rig Balance</span>
            <div class="faders sun-faders"></div>
            <div class="faders light-knobs"></div>
          </div>
          <div class="sec">
            <span class="fld-lbl">Studio Fixtures</span>
            <div class="lights"></div>
          </div>
        </section>

        <section class="pod-pane" id="podium-pane-optics" role="tabpanel" aria-labelledby="podium-tab-optics" hidden>
          <div class="sec">
            <span class="fld-lbl">Surface Optics</span>
            <div class="dial-shelf optic-dials"></div>
            <div class="faders optic-knobs"></div>
            <button class="vx-hw-key knobs-reset" type="button">Reset optics &amp; brightness</button>
          </div>
          <div class="sec graphics">
            <span class="fld-lbl">Graphics &amp; Resolution</span>
            <p class="pod-applying" role="status" aria-live="polite" hidden>Applying settings, please wait…</p>
            <label class="fld-group"><span class="note">Quality</span><span class="sel-wrap"><select class="quality podium-select">${graphics.presets.map((p) => `<option value="${p}">${esc(title(p))}</option>`).join('')}</select></span></label>
            <label class="fld-group"><span class="note">Upscaling</span><span class="sel-wrap"><select class="upscale podium-select">${graphics.upscaler.modes.map((m) => `<option value="${m}">${{ tsr: 'TSR', easu: 'Spatial', off: 'Off' }[m]}</option>`).join('')}</select></span></label>
            <label class="fld-group"><span class="note">Resolution preset</span><span class="sel-wrap"><select class="scale-preset podium-select">${graphics.upscaler.presets.filter((p) => !p.auto).map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join('')}<option value="auto" disabled>Dynamic</option><option value="custom" disabled>Custom</option></select></span></label>
          </div>
          <footer class="pod-footer">
            <span class="pod-links"><a href="/">Studio</a><a href="https://audio.voxelwright.world/">Audio Studio</a></span>
            ${buildLabel ? `<span class="pod-build" title="${esc(record.subject || '')}">${esc(buildLabel)}</span>` : ''}
          </footer>
        </section>
      </div>
    </div>
  `

  // Upgrade paintPickerHtml's markup to Voxelmorphism 2.0 primitives without altering paintPicker()'s selectors.
  for (const chip of root.querySelectorAll('.paint-swatch > i')) chip.classList.add('vx-swatch')
  const paintFinishesEl = root.querySelector('.finishes')
  if (paintFinishesEl) {
    paintFinishesEl.className = 'vx-key-bank radio-bank finishes'
    for (const lbl of paintFinishesEl.querySelectorAll('label')) {
      const led = document.createElement('i')
      led.className = 'led'
      led.setAttribute('aria-hidden', 'true')
      lbl.prepend(led)
    }
  }
  const factoryBtn = root.querySelector<HTMLButtonElement>('.paint-reset')!
  factoryBtn.className = 'vx-hw-key paint-reset'
  factoryBtn.textContent = 'Reset'
  factoryBtn.setAttribute('aria-label', 'Restore factory paint')

  document.body.append(caption, camRail, gear, root)
  const $ = <T extends Element>(sel: string) => root.querySelector(sel) as T

  // ── Stage sizing (uses layout offsetWidth/offsetHeight so CSS entrance transforms never skew the rail/shelf) ──
  const fitStage = () => {
    if (root.hidden) {
      document.documentElement.style.setProperty('--podium-rail', '0px')
      document.documentElement.style.setProperty('--podium-shelf', '0px')
      return
    }
    const w = root.offsetWidth, h = root.offsetHeight
    if (w <= 0 || h <= 0) return
    const cs = getComputedStyle(root)
    const rightInset = Number.parseFloat(cs.right) || 12
    const bottomInset = Number.parseFloat(cs.bottom) || 8
    document.documentElement.style.setProperty('--podium-rail', `${Math.ceil(w + rightInset + 8)}px`)
    document.documentElement.style.setProperty('--podium-shelf', `${Math.ceil(h + bottomInset + 6)}px`)
  }
  new ResizeObserver(fitStage).observe(root)
  addEventListener('resize', fitStage)
  fitStage()

  // ── Collapsible panel toggle & Escape focus return ──
  const closeBtn = $<HTMLButtonElement>('.fold')
  const showControls = (open: boolean, focus = true) => {
    root.hidden = !open
    gear.hidden = open
    gear.setAttribute('aria-expanded', String(open))
    fitStage()
    if (focus) (open ? closeBtn : gear).focus({ preventScroll: true })
  }
  gear.onclick = () => showControls(true)
  closeBtn.onclick = () => showControls(false)
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      showControls(false)
    }
  })

  // ── 4-Tab hardware tablist with ArrowLeft / ArrowRight / Home / End ──
  const tabList = $<HTMLDivElement>('.pod-tabs')
  const tabs = [...tabList.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
  const panes = new Map<PodiumTab, HTMLElement>(
    tabs.map((btn) => [btn.dataset.tab as PodiumTab, $(`#podium-pane-${btn.dataset.tab}`) as HTMLElement]),
  )
  const scrollBox = $<HTMLDivElement>('.scroll')
  const activateTab = (tabId: PodiumTab, moveFocus = false) => {
    for (const btn of tabs) {
      const on = btn.dataset.tab === tabId
      btn.setAttribute('aria-selected', String(on))
      btn.tabIndex = on ? 0 : -1
      if (on && moveFocus) btn.focus({ preventScroll: true })
    }
    for (const [id, pane] of panes) pane.hidden = id !== tabId
    scrollBox.scrollTop = 0
  }
  tabList.addEventListener('click', (event) => {
    const btn = (event.target as Element).closest<HTMLButtonElement>('[role="tab"]')
    if (btn?.dataset.tab) activateTab(btn.dataset.tab as PodiumTab)
  })
  tabList.addEventListener('keydown', (event) => {
    const idx = tabs.findIndex((b) => b === document.activeElement)
    if (idx < 0) return
    let next = idx
    if (event.key === 'ArrowRight') next = (idx + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else return
    event.preventDefault()
    activateTab(tabs[next].dataset.tab as PodiumTab, true)
  })

  // ── Reusable machined fader & spun-brass 11-pip rotary encoder helpers ──
  const syncFaderVisual = (wrap: HTMLElement, input: HTMLInputElement) => {
    const min = Number(input.min || 0), max = Number(input.max || 1), val = Number(input.value)
    const frac = max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0
    wrap.style.setProperty('--pct', `${(frac * 100).toFixed(2)}%`)
  }
  const fader = (
    box: Element,
    label: string,
    min: number,
    max: number,
    step: number,
    value: number,
    fmt: (v: number) => string,
    change: (v: number) => void,
    reset?: number,
    tone: 'cyan' | 'amber' = 'cyan',
  ) => {
    const row = document.createElement('label')
    row.className = 'fader'
    row.innerHTML = `<span class="fader-head"><span>${esc(label)}</span><output></output></span><span class="pod-fader${tone === 'amber' ? ' amber' : ''}"><span class="pod-fader-track"><span class="pod-fader-fill"></span></span><span class="pod-fader-thumb"></span><input type="range"></span>`
    const input = row.querySelector('input')!, out = row.querySelector('output')!, wrap = row.querySelector<HTMLElement>('.pod-fader')!
    Object.assign(input, { min: String(min), max: String(max), step: String(step), value: String(value) })
    input.setAttribute('aria-label', label)
    out.textContent = fmt(value)
    syncFaderVisual(wrap, input)
    input.oninput = () => {
      const v = Number(input.value)
      out.textContent = fmt(v)
      syncFaderVisual(wrap, input)
      change(v)
    }
    if (reset !== undefined) input.ondblclick = () => { input.value = String(reset); input.oninput?.(new Event('input')) }
    box.append(row)
    return input
  }

  const PIP_COUNT = 11
  const PIP_COORDS = Array.from({ length: PIP_COUNT }, (_, i) => {
    const rad = ((-225 + (i / (PIP_COUNT - 1)) * 270) * Math.PI) / 180
    return [Number((28 + Math.cos(rad) * 23.5).toFixed(1)), Number((28 + Math.sin(rad) * 23.5).toFixed(1))] as const
  })
  const rotaryDial = (
    box: Element,
    label: string,
    min: number,
    max: number,
    step: number,
    value: number,
    fmt: (v: number) => string,
    change: (v: number) => void,
    reset?: number,
  ) => {
    const cell = document.createElement('div')
    cell.className = 'dial-cell'
    cell.innerHTML = `<div class="dial-ring"><svg class="dial-pips" viewBox="0 0 56 56" aria-hidden="true">${PIP_COORDS.map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="1.45" fill="rgb(176 194 206 / 0.24)"/>`).join('')}</svg><span class="vx-rotary" data-vx-pips="11"><input type="range"></span></div><span class="dial-lbl">${esc(label)}</span><output class="vx-oled cyan dial-val"></output>`
    const rotaryEl = cell.querySelector<HTMLElement>('.vx-rotary')!
    const input = cell.querySelector('input')!
    const out = cell.querySelector('output')!
    const circles = [...cell.querySelectorAll('circle')]
    Object.assign(input, { min: String(min), max: String(max), step: String(step), value: String(value) })
    input.setAttribute('aria-label', label)
    const updateVisual = () => {
      const v = Number(input.value)
      const frac = max > min ? Math.max(0, Math.min(1, (v - min) / (max - min))) : 0
      rotaryEl.style.setProperty('--angle', `${((frac - 0.5) * Math.PI * 1.5).toFixed(4)}rad`)
      const lit = Math.round(frac * PIP_COUNT)
      for (let i = 0; i < circles.length; i++) {
        circles[i].setAttribute('fill', i < lit ? '#6ef7e6' : 'rgb(176 194 206 / 0.24)')
      }
      out.textContent = fmt(v)
    }
    updateVisual()
    input.addEventListener('input', () => { updateVisual(); change(Number(input.value)) })
    if (reset !== undefined) {
      rotaryEl.addEventListener('dblclick', () => {
        input.value = String(reset)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    // Lightweight vertical-drag + wheel fallback before the kit's rotary behavior binds.
    let drag: { id: number; y: number; v: number } | null = null
    input.addEventListener('pointerdown', (e) => {
      if (kit || e.button !== 0 || input.disabled) return
      e.preventDefault()
      input.focus({ preventScroll: true })
      drag = { id: e.pointerId, y: e.clientY, v: Number(input.value) }
      input.setPointerCapture(e.pointerId)
    })
    input.addEventListener('pointermove', (e) => {
      if (!drag || drag.id !== e.pointerId) return
      const next = Math.max(min, Math.min(max, drag.v + ((drag.y - e.clientY) / 110) * (max - min)))
      const snapped = Math.round(next / step) * step
      if (String(snapped) !== input.value) {
        input.value = String(snapped)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
    })
    const endDrag = (e: PointerEvent) => { if (drag?.id === e.pointerId) drag = null }
    input.addEventListener('pointerup', endDrag)
    input.addEventListener('pointercancel', endDrag)
    rotaryEl.addEventListener('wheel', (e) => {
      e.preventDefault()
      const delta = -Math.sign(e.deltaY) * step * 4
      const next = Math.max(min, Math.min(max, Number(input.value) + delta))
      input.value = String(Number(next.toFixed(4)))
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }, { passive: false })
    box.append(cell)
    return input
  }

  const deg = (v: number) => `${Math.round(v)}°`, pct = (v: number) => `${Math.round(v * 100)}%`

  // ── Graphics (OPTICS tab) ──
  const quality = $<HTMLSelectElement>('.quality'), upscale = $<HTMLSelectElement>('.upscale'), tier = $<HTMLSelectElement>('.scale-preset')
  const podApplying = $<HTMLParagraphElement>('.pod-applying')
  const syncPodApplying = (busy: boolean) => { podApplying.hidden = !busy }
  if (typeof graphics.onApplying === 'function') {
    syncPodApplying(Boolean(graphics.applying))
    graphics.onApplying(syncPodApplying)
  }
  const runPodApplying = (fn: () => void) => {
    syncPodApplying(true)
    fn()
    if (typeof graphics.onApplying === 'function') {
      if (!graphics.applying) syncPodApplying(false)
    } else if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => setTimeout(() => syncPodApplying(false), 0))
    } else {
      setTimeout(() => syncPodApplying(false), 0)
    }
  }
  const resolution = graphics.resolution, up = graphics.upscaler
  quality.value = graphics.get()
  upscale.value = up.get().mode
  upscale.disabled = !up.get().available
  quality.onchange = () => runPodApplying(() => graphics.set(quality.value))
  upscale.onchange = () => runPodApplying(() => up.setMode(upscale.value as UpscaleMode))
  const scale = fader($('.graphics'), 'Render resolution', 0.3, 1, 0.01, resolution.get().scale, pct,
    (v) => { resolution.set({ scale: v }); tier.value = up.get().preset })
  tier.value = up.get().preset
  scale.disabled = tier.disabled = resolution.get().fixed
  tier.onchange = () => {
    up.setPreset(tier.value as UpscalePreset)
    scale.value = String(resolution.get().scale)
    const faderRow = scale.closest('.fader')!
    faderRow.querySelector('output')!.textContent = pct(resolution.get().scale)
    syncFaderVisual(faderRow.querySelector<HTMLElement>('.pod-fader')!, scale)
  }

  // ── Scene & Hardware Finish (SCENE tab) ──
  const sceneSelect = $<HTMLSelectElement>('.scenes')
  const sceneNote = $<HTMLParagraphElement>('.scene-note')
  const rigChips = [...root.querySelectorAll<HTMLButtonElement>('[data-rig]')]
  const renderScene = () => {
    const light = wb.getLighting()
    sceneSelect.value = light.preset
    for (const chip of rigChips) chip.setAttribute('aria-pressed', String(chip.dataset.rig === light.preset))
    const meta = STUDIO_LIGHT_PRESETS.find((p) => p.id === light.preset)
    sceneNote.textContent = meta?.description ?? 'Custom studio rig.'
  }
  const applyRig = (id: StudioLightPresetId) => {
    void wb.setLighting({ preset: id }).then(() => { renderScene(); renderLights(); renderStageAndSun() })
  }
  sceneSelect.addEventListener('change', (e) => applyRig((e.target as HTMLSelectElement).value as StudioLightPresetId))
  for (const chip of rigChips) chip.onclick = () => applyRig(chip.dataset.rig as StudioLightPresetId)

  const finishButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-hw-finish]')]
  const applyFinishUi = (next: HardwareFinish) => {
    activeFinish = next
    document.documentElement.dataset.vxFinish = next
    kit?.applySlimFinish?.(next, document.documentElement)
    const stage = kit?.getStage?.()
    if (stage?.lives) for (const l of stage.lives.values()) l.recolor?.()
    for (const btn of finishButtons) btn.setAttribute('aria-pressed', String(btn.dataset.hwFinish === next))
    saveFinish(next)
  }
  for (const btn of finishButtons) btn.onclick = () => applyFinishUi(btn.dataset.hwFinish as HardwareFinish)

  // ── Car: model, variants, paint, finish, lamps (CAR tab) ──
  const model = root.querySelector<HTMLSelectElement>('.model')
  const lamps = $<HTMLInputElement>('.lamps')
  const brakes = $<HTMLInputElement>('.brakes')
  const reverse = $<HTMLInputElement>('.reverse')
  const applyCarLamps = () => {
    void wb.action('setLamps', {
      head: lamps.checked ? 1.4 : 0,
      brake: brakes.checked ? 1 : 0,
      reverse: reverse.checked ? 1 : 0,
    })
  }
  lamps.onchange = applyCarLamps
  brakes.onchange = applyCarLamps
  reverse.onchange = applyCarLamps

  const finishes = new Map<string, { colour: string; finish: number | null; lamps: boolean; brakes: boolean; reverse: boolean }>()
  if (model) model.onchange = () => {
    const next = record.cars?.find((item) => item.car === model.value)
    if (!next || next.unavailable) return
    const swap = () => {
      if (model.value !== next.car || record.car === next.car) return
      finishes.set(record.car, { colour: picked.colour, finish: picked.finish, lamps: lamps.checked, brakes: brakes.checked, reverse: reverse.checked })
      choose(next.car)
      Object.assign(record, next)
      badgeName.textContent = next.carName
      badgeTag.textContent = badgeTagText(activeCamLabel)
      $('header h1').textContent = next.carName
      document.title = `Car Podium · ${next.carName}`
      const restored = finishes.get(next.car)
      picked.set(restored ?? null)
      lamps.checked = restored?.lamps ?? false
      brakes.checked = restored?.brakes ?? false
      reverse.checked = restored?.reverse ?? false
      renderVariants()
      renderCameras()
      const url = new URL(location.href)
      url.searchParams.set('model', model.value)
      url.searchParams.delete('asset')
      url.searchParams.delete('variant')
      history.replaceState(history.state, '', url)
    }
    if (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      document.startViewTransition(swap)
    } else swap()
  }

  const sendPaint = (patch: Record<string, unknown>) => { void wb.action('setPaint', patch).catch((err: unknown) => console.warn(`paint: ${String(err)}`)) }
  const picked = paintPicker(root, 'podium', (c) => {
    if (c.reset) sendPaint({ reset: true })
    else if (c.colour) sendPaint({ colour: hexToPaint(c.colour) })
    else if (c.finish !== undefined) sendPaint({ material: c.finish })
  })

  const variantsSec = $<HTMLElement>('.variants-sec')
  const variants = $<HTMLDivElement>('.variants')
  const renderVariants = () => {
    const asset = wb.status().asset as { variant?: number; variants?: string[] } | null
    const names = asset?.variants ?? []
    variantsSec.hidden = names.length === 0
    if (variants.dataset.names !== names.join('|')) {
      variants.dataset.names = names.join('|')
      variants.classList.toggle('cols-2', names.length === 2)
      variants.innerHTML = names.map((n, i) => `<label><i class="led" aria-hidden="true"></i><input type="radio" name="podium-variant" value="${i}">${esc(title(n))}</label>`).join('')
    }
    for (const input of variants.querySelectorAll('input')) input.checked = Number(input.value) === asset?.variant
  }
  variants.addEventListener('change', (e) => {
    picked.set(null)
    void wb.setVariant(Number((e.target as HTMLInputElement).value))
  })

  // ── Free camera & floating bottom camera rail (#podium-cams) ──
  const free = $<HTMLInputElement>('.free-camera')
  const cameraNote = $<HTMLElement>('.camera-note'), orbitNote = cameraNote.textContent
  free.onchange = () => {
    camera.setFree(free.checked)
    cameraNote.textContent = free.checked ? 'Click the scene to look around. Use WASD to move. On touch, drag left to move and right to look.' : orbitNote
  }

  let activeCamId = 'three-quarter'
  let activeCamLabel = 'Corner'
  const syncCameraActive = () => {
    const moreIds = new Set(MORE_CAMERAS.map(([id]) => id))
    for (const btn of camRail.querySelectorAll<HTMLButtonElement>('[data-camera]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.camera === activeCamId))
    }
    const moreBtn = camPrimaryBank.querySelector<HTMLButtonElement>('.cam-more')
    if (moreBtn) moreBtn.classList.toggle('is-on', moreIds.has(activeCamId))
    if (!record.cars || record.cars.length <= 1) badgeTag.textContent = badgeTagText(activeCamLabel)
  }
  const setMoreOpen = (open: boolean, restoreFocus = false) => {
    camMorePopover.hidden = !open
    const moreBtn = camPrimaryBank.querySelector<HTMLButtonElement>('.cam-more')
    if (moreBtn) {
      moreBtn.setAttribute('aria-expanded', String(open))
      if (!open && restoreFocus) moreBtn.focus({ preventScroll: true })
    }
  }
  const renderCameras = () => {
    const have = new Set(wb.presets().map((p) => p.name))
    const primary = PRIMARY_CAMERAS.filter(([id]) => have.has(id))
    const extra = MORE_CAMERAS.filter(([id]) => have.has(id))
    const sig = `${primary.map(([id]) => id).join(',')}|${extra.map(([id]) => id).join(',')}`
    if (camRail.dataset.names === sig) return
    camRail.dataset.names = sig
    const keyHtml = ([id, label, aria]: readonly [string, string, string?]) =>
      `<button class="vx-hw-key" type="button" data-camera="${id}" data-label="${esc(label)}" aria-pressed="${String(id === activeCamId)}"${aria ? ` aria-label="${esc(aria)}" title="${esc(aria)}"` : ''}><i class="led" aria-hidden="true"></i>${esc(label)}</button>`
    const moreBtnHtml = extra.length
      ? `<button class="vx-hw-key cam-more" type="button" aria-expanded="false" aria-controls="podium-cams-more" aria-label="More camera angles" title="More camera angles"><i class="led" aria-hidden="true"></i>+</button>`
      : ''
    camPrimaryBank.innerHTML = `${primary.map(keyHtml).join('')}${moreBtnHtml}`
    camMoreBank.innerHTML = extra.map(keyHtml).join('')
    camMorePopover.hidden = true
    camRail.hidden = primary.length === 0 && extra.length === 0
    syncCameraActive()
  }
  camRail.addEventListener('click', (e) => {
    const moreBtn = (e.target as Element).closest<HTMLButtonElement>('.cam-more')
    if (moreBtn) { setMoreOpen(camMorePopover.hidden); return }
    const btn = (e.target as Element).closest<HTMLButtonElement>('[data-camera]')
    if (!btn?.dataset.camera) return
    activeCamId = btn.dataset.camera
    activeCamLabel = btn.dataset.label || btn.textContent?.trim() || 'Corner'
    syncCameraActive()
    setMoreOpen(false)
    camera.go(activeCamId)
  })
  camRail.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !camMorePopover.hidden) {
      e.preventDefault()
      setMoreOpen(false, true)
    }
  })
  document.addEventListener('pointerdown', (e) => {
    if (!camMorePopover.hidden && !camRail.contains(e.target as Node)) setMoreOpen(false)
  })

  // ── Lights: individual fixtures (LIGHTS tab) ──
  const lightsBox = $<HTMLDivElement>('.lights')
  const renderLights = () => {
    const light = wb.getLighting()
    lightsBox.replaceChildren()
    const total = light.tubes.length + light.points.length
    if (!total) {
      const empty = document.createElement('p')
      empty.className = 'note'
      empty.textContent = 'Natural sky preset — no studio fixtures active.'
      lightsBox.append(empty)
      return
    }
    const row = (id: string, label: string, enabled: boolean, color: readonly [number, number, number], intensity: number, max: number, tube: boolean) => {
      const el = document.createElement('div')
      el.className = 'light'
      el.innerHTML = `<label class="light-sw"><input type="checkbox" role="switch"><span class="pod-sw"><i></i></span></label><input type="color"><span class="name"></span><output class="light-val"></output><span class="pod-fader amber"><span class="pod-fader-track"><span class="pod-fader-fill"></span></span><span class="pod-fader-thumb"></span><input type="range" min="0" max="${max}" step="0.1"></span>`
      const [on, colour, range] = el.querySelectorAll('input')
      const out = el.querySelector<HTMLOutputElement>('.light-val')!
      const wrap = el.querySelector<HTMLElement>('.pod-fader')!
      on.checked = enabled
      on.setAttribute('aria-label', `${label} on`)
      colour.value = linearRgbToHex([...color] as [number, number, number])
      colour.setAttribute('aria-label', `${label} colour`)
      range.value = String(intensity)
      range.setAttribute('aria-label', `${label} brightness`)
      out.textContent = intensity.toFixed(1)
      syncFaderVisual(wrap, range)
      el.querySelector('.name')!.textContent = label
      on.onchange = () => { void wb.setLighting({ toggleLight: { id, enabled: on.checked } }) }
      colour.oninput = () => { const c = hexToLinearRgb(colour.value); void wb.setLighting(tube ? { updateTube: { id, color: c } } : { updatePoint: { id, color: c } }) }
      range.oninput = () => {
        const v = Number(range.value)
        out.textContent = v.toFixed(1)
        syncFaderVisual(wrap, range)
        void wb.setLighting(tube ? { updateTube: { id, intensity: v } } : { updatePoint: { id, intensity: v } })
      }
      lightsBox.append(el)
    }
    for (const t of light.tubes) row(t.id, t.label, t.enabled, t.color, t.intensity, 10, true)
    for (const p of light.points) row(p.id, p.label, p.enabled, p.color, p.intensity, 4, false)
  }

  // ── Stage turntable / floor (SCENE tab) & Sun azimuth / height (LIGHTS tab) ──
  const stageFaders = $<HTMLDivElement>('.stage-faders')
  const sunFaders = $<HTMLDivElement>('.sun-faders')
  const renderStageAndSun = () => {
    const light = wb.getLighting()
    stageFaders.replaceChildren()
    fader(stageFaders, 'Turn the rig', 0, 360, 1, Math.round(light.rigYawDeg), deg, (v) => { void wb.setLighting({ rigYawDeg: v }) })
    fader(stageFaders, 'Dark room', 0, 1, 0.02, light.darkBackdrop, pct, (v) => { void wb.setLighting({ darkBackdrop: v, envDim: v }) })
    fader(stageFaders, 'Floor gloss', 0, 1, 0.02, light.floorGloss, pct, (v) => { void wb.setLighting({ floorGloss: v }) })
    fader(stageFaders, 'Soft light', 0, 1, 0.02, light.overcast, pct, (v) => { void wb.setLighting({ overcast: v }) })
    fader(stageFaders, 'Wet floor', 0, 1, 0.05, light.rain, pct, (v) => { void wb.setLighting({ rain: v }) })

    sunFaders.replaceChildren()
    fader(sunFaders, 'Sun direction', 0, 360, 1, Math.round(light.sunAzimuthDeg), deg, (v) => { void wb.setLighting({ sunAzimuthDeg: v }) }, undefined, 'amber')
    fader(sunFaders, 'Sun height', -25, 85, 1, Math.round(light.sunElevationDeg), deg, (v) => { void wb.setLighting({ sunElevationDeg: v }) }, undefined, 'amber')
  }

  // ── Master encoders & Optics knobs (LIGHTS + OPTICS tabs) ──
  const lightDials = $<HTMLDivElement>('.light-dials')
  const lightKnobsBox = $<HTMLDivElement>('.light-knobs')
  const opticDials = $<HTMLDivElement>('.optic-dials')
  const opticKnobsBox = $<HTMLDivElement>('.optic-knobs')
  const renderKnobs = () => {
    const knobs = wb.getKnobs() as unknown as Record<string, number>
    kit?.release(lightDials)
    kit?.release(opticDials)
    lightDials.replaceChildren()
    lightKnobsBox.replaceChildren()
    opticDials.replaceChildren()
    opticKnobsBox.replaceChildren()

    const expSpec = SPEC_BY_KEY.get('exposure')
    if (expSpec) rotaryDial(lightDials, 'Exposure', expSpec.min, expSpec.max, 0.01, knobs.exposure, (v) => v.toFixed(2), (v) => { void wb.patchKnobs({ exposure: v }) }, expSpec.defaultValue)
    const sunSpec = SPEC_BY_KEY.get('sunIntensity')
    if (sunSpec) rotaryDial(lightDials, 'Sun', sunSpec.min, sunSpec.max, 0.01, knobs.sunIntensity, (v) => v.toFixed(2), (v) => { void wb.patchKnobs({ sunIntensity: v }) }, sunSpec.defaultValue)
    for (const [key, label] of LIGHT_KNOB_FADERS) {
      const spec = SPEC_BY_KEY.get(key as keyof typeof knobs & (typeof WORKBENCH_KNOB_SPECS)[number]['key'])
      if (spec) fader(lightKnobsBox, label, spec.min, spec.max, 0.01, knobs[key], (v) => v.toFixed(2), (v) => { void wb.patchKnobs({ [key]: v }) }, spec.defaultValue, 'amber')
    }

    const coatSpec = SPEC_BY_KEY.get('clearcoatStrength')
    if (coatSpec) rotaryDial(opticDials, 'Clearcoat', coatSpec.min, coatSpec.max, 0.01, knobs.clearcoatStrength, (v) => v.toFixed(2), (v) => { void wb.patchKnobs({ clearcoatStrength: v }) }, coatSpec.defaultValue)
    const flakeSpec = SPEC_BY_KEY.get('metallicScale')
    if (flakeSpec) rotaryDial(opticDials, 'Metal flake', flakeSpec.min, flakeSpec.max, 0.01, knobs.metallicScale, (v) => v.toFixed(2), (v) => { void wb.patchKnobs({ metallicScale: v }) }, flakeSpec.defaultValue)
    for (const [key, label] of OPTIC_KNOB_FADERS) {
      const spec = SPEC_BY_KEY.get(key as (typeof WORKBENCH_KNOB_SPECS)[number]['key'])
      if (spec) fader(opticKnobsBox, label, spec.min, spec.max, 0.01, knobs[key], (v) => v.toFixed(2), (v) => { void wb.patchKnobs({ [key]: v }) }, spec.defaultValue)
    }

    adoptRotaries(lightDials)
    adoptRotaries(opticDials)
  }
  $<HTMLButtonElement>('.knobs-reset').onclick = () => { void wb.resetKnobs().then(renderKnobs) }

  renderScene(); renderVariants(); renderCameras(); renderLights(); renderStageAndSun(); renderKnobs()
  if (!plainOnly) {
    const at = new URL('../kit/src/index.js', import.meta.url).href
    void import(at).then((k: Kit) => {
      kit = k
      k.applySlimFinish?.(activeFinish, document.documentElement)
      adoptRotaries(root)
    }).catch(() => {})
  }
  ;(globalThis as unknown as { engine: { podium?: object } }).engine.podium = { root, record }
  return { root }
}
