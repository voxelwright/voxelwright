// The Car Podium's controls for a visitor (studio.voxelwright.world, page/podium.ts): the car, the camera, the scene and
// its lights, as the `Podium-01` hardware unit (#812, #1328, #1335, #1359): a machined right rail with milled LED
// grooves, metal toggle bats, a floating camera dock and index plate, a two-state mobile sheet, and the seven #1351
// hardware builds read from the studio origin's `vw.hwBuild`. The workshop's tools (bake, mask patching, pick and
// provenance, shader views, raw status) stay in the local Studio (studio/workbench-ext.ts).
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import { hexToLinearRgb, linearRgbToHex, type AssetWorkbench, type StudioLightPresetId } from './workbench.ts'
import { STUDIO_LIGHT_PRESETS } from './workbench-lights.ts'
import { WORKBENCH_KNOB_SPECS } from './workbench-knobs.ts'
import type { UpscaleMode, UpscalePreset } from './taa.ts'
import { podiumInsets } from './podium-frame.ts'
import type { PodiumCamera } from './podium-camera.ts'
import type { PodiumCar, PodiumGraphics, PodiumRecord } from './podium.ts'
import { brandForBake, setBrandMark } from './brands.ts'
// The Paint & Finish selector and its 6 real finishes are shared with the Garage Respray panel (#711, #1334, #1335, #1359): one owner, paint.ts.
import { hexToPaint, PAINT_FAMILIES, paintPicker, paintPickerCss, paintPickerHtml } from './paint.ts'
import { HARDWARE_BUILD_KEY, HARDWARE_PRESETS, applyHardwareBuild, loadHardwareBuild, saveHardwareBuild } from '../kit/src/core/hardware-theme.js'
import { hwPreviewBuild } from './hw-ui/dom.ts'

/** The hardware model badge on the rail header and the index plate (#1359). */
export const PODIUM_BADGE = 'Podium-01'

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

type HardwareBuild = ReturnType<typeof loadHardwareBuild>
/** The seven #1351 builds in the kit's order (Obsidian & Walnut first), as the SCENE tab's Hardware Build keys. */
export const PODIUM_BUILDS = Object.entries(HARDWARE_PRESETS).map(([id, p]) => ({ id, name: p.name, build: p.build as HardwareBuild }))
/** The slim kit finish (`--vx-hw-*` ink and glass) that suits each enclosure: light ceramic reads dark ink on opal. */
const SLIM_FOR_ENCLOSURE: Record<string, HardwareFinish> = { 'graphite-walnut': 'alloy', 'walnut-bronze': 'walnut', 'glazed-ceramic': 'opal' }
export const slimFinishFor = (build: HardwareBuild): HardwareFinish => SLIM_FOR_ENCLOSURE[build.enclosure] ?? 'smoke'
/** Which preset a saved build is (each preset has its own enclosure), or null for a hand-made build. */
export const podiumBuildId = (build: HardwareBuild): string | null => PODIUM_BUILDS.find((b) => b.build.enclosure === build.enclosure)?.id ?? null

/** Trim colours for the VARIANT & TRIM key grooves, by a word in the variant's name. */
const TRIM_HUES: Record<string, string> = {
  white: '#e9e7e1', black: '#34363b', green: '#2f8f5a', beige: '#c8b48c', navy: '#2b3f7a', red: '#c0242b', silver: '#a6a9ac',
  blue: '#2b6cb0', grey: '#7d8085', gray: '#7d8085', yellow: '#e6b422', orange: '#e8731c', steel: '#8a9198', brown: '#7a5236',
}
export const trimHue = (name: string): string | null => name.toLowerCase().split(/[^a-z]+/).map((w) => TRIM_HUES[w]).find(Boolean) ?? null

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

const SLIDERS_SVG = '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M3 5.5h8M14.5 5.5H17M3 14.5h2.5M9 14.5h8"/><circle cx="12.75" cy="5.5" r="1.9"/><circle cx="7.25" cy="14.5" r="1.9"/></svg>'
const BACK_SVG = '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.5 4.5 4 8l3.5 3.5"/><path d="M4.5 8h7a4.5 4.5 0 0 1 0 9H9"/></svg>'

export const PODIUM_STYLE = /* css */ `
/* Car Podium — Podium-01 machined hardware rail over the #1351 builds (#812, #1328, #1335, #1359).
   The inspected car stays the hero: 292px desktop rail (264px of controls), two-state mobile sheet,
   floating bottom camera rail centered under the car, zero-overlap flex top header on mobile portrait & landscape,
   zero transition: all. */
html:has(#podium-panel) { view-transition-name: none; --podium-rail: 308px; --podium-shelf: 0px; }
body:has(#podium-panel) { background: #0e1116; }
body:has(#podium-panel) > canvas:first-of-type { view-transition-name: podium-stage; }
::view-transition { pointer-events: none; }
::view-transition-old(podium-stage), ::view-transition-new(podium-stage) { animation-duration: 150ms; }
@media (min-width: 641px) {
  body:has(#podium-panel:not([hidden])) > canvas:first-of-type { width: calc(100vw - var(--podium-rail, 304px)); }
}
@media (max-width: 640px) {
  body:has(#podium-panel:not([hidden])) > canvas:first-of-type { height: calc(100dvh - var(--podium-shelf, 360px)); }
}
/* #1360: while the WebGPU hardware pass draws (data-vx-hwui on <html>, engine/page/hw-ui/mount.ts), a desktop canvas
   keeps the whole viewport under the rail, so the pass draws #podium-panel over the picture it refracts, like the
   header and the camera rail, instead of leaving it to the CSS beside a narrower canvas. The phone shelf samples the same full-height stage. */
@media (min-width: 641px) {
  html[data-vx-hwui="1"] body:has(#podium-panel:not([hidden])) > canvas:first-of-type { width: 100vw; }
}

@media (max-width: 640px) {
  /* Until the canvas is drawn at its new shape, the last picture shows at its own proportions and the full width. */
  html[data-vx-hwui="1"] body:has(#podium-panel) > canvas:first-of-type { object-fit: cover; }
  /* Reaching above the window by the shelf's height centres the picture in the part left clear (podium-frame.ts, #2324). */
  html[data-vx-hwui="1"] body:has(#podium-panel:not([hidden])) > canvas:first-of-type {
    top: calc(-1 * var(--podium-shelf, 0px));
    height: calc(var(--app-h, 100dvh) + var(--podium-shelf, 0px));
    object-fit: contain;
  }
}

/* ── Top-left non-overlapping header strip (#podium-header) ──
   Holds the podium Radio trigger on all viewports, and on <= 960px (mobile portrait 390x844 & landscape 844x390)
   places #podium-name immediately beside it in a flex row so Radio and the vehicle counter pill (01/03) never collide. */
#podium-header {
  position: fixed;
  z-index: 7;
  top: max(12px, env(safe-area-inset-top, 0px));
  left: max(12px, env(safe-area-inset-left, 0px));
  display: flex;
  align-items: center;
  gap: 8px;
  pointer-events: none;
  max-inline-size: calc(100vw - max(12px, env(safe-area-inset-left, 0px)) - max(12px, env(safe-area-inset-right, 0px)) - 56px);
}
#podium-header > [data-panel="radio-trigger"].podium-radio {
  position: static !important;
  inset: auto !important;
  flex: none;
  pointer-events: auto;
}
#podium-header > [data-panel="radio-trigger"].podium-radio .rt-trig {
  background: var(--vx-hw-glass, rgb(24 28 34 / 0.82));
  backdrop-filter: var(--vx-hw-glass-blur, blur(14px));
  -webkit-backdrop-filter: var(--vx-hw-glass-blur, blur(14px));
  border: 1px solid var(--vx-hw-rule, rgb(255 255 255 / 0.14));
  color: var(--vx-hw-ink, #eef2f6);
  box-shadow: 0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.18)) inset, 0 4px 12px rgb(0 0 0 / 0.42);
}
/* The radio key is also the kit's .vx-button, whose plain look draws an enamel-blue slab up and left of it
   (its ::before): on the podium it showed as a second, blue key behind Radio (#1335). */
[data-panel="radio-trigger"].podium-radio .rt-trig:not([data-vx-live])::before { border: 0; }
#podium-header > [data-panel="radio-trigger"].podium-radio .rt-trig-dot {
  background: var(--vx-vermilion, #ff4f24);
  box-shadow: 0 0 6px var(--vx-vermilion-glow, rgb(255 79 36 / 0.55));
}

/* ── Corner model nameplate (#podium-name) ── */
#podium-name {
  position: fixed;
  z-index: 6;
  left: max(14px, env(safe-area-inset-left, 0px));
  bottom: max(14px, env(safe-area-inset-bottom, 0px));
  margin: 0;
  padding: 2px;
  pointer-events: none;
  max-inline-size: min(260px, calc(100vw - 92px));
}
#podium-name .podium-badge-plate {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 10px;
  max-inline-size: 100%;
  box-sizing: border-box;
}
#podium-name .podium-badge-dot {
  inline-size: 6px;
  block-size: 6px;
  border-radius: 50%;
  flex: none;
  background: var(--vx-vermilion-led, radial-gradient(circle at 40% 35%, #ffd2c2 0 18%, #ff4f24 46%, #a8290b 100%));
  box-shadow: 0 0 6px var(--vx-vermilion-glow, rgb(255 79 36 / 0.55));
}
#podium-name .podium-badge-name {
  font: 600 10.5px/1.1 var(--vx-font);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--vx-hw-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-inline-size: 0;
}
#podium-name .podium-badge-tag {
  font: 600 10px/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.06em;
  color: var(--vx-hw-accent-ink, #ff6a2e);
  background: var(--vx-hw-well);
  padding: 3px 6px;
  border-radius: 3px;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.78) inset;
  flex: none;
}

/* On narrow/mobile viewports (both landscape <= 960px and portrait <= 640px), dock #podium-name inside
   #podium-header as a flex sibling right after the Radio trigger so they never collide at any text scale. */
@media (max-width: 960px) {
  #podium-header {
    right: calc(max(12px, env(safe-area-inset-right, 0px)) + 52px);
    max-inline-size: none;
  }
  #podium-name {
    position: static;
    inset: auto;
    flex: 0 1 auto;
    min-inline-size: 0;
    max-inline-size: 100%;
  }
}
@media (max-width: 960px) and (min-width: 641px) {
  body:has(#podium-panel:not([hidden])) #podium-header {
    right: calc(var(--podium-rail, 304px) + 10px);
  }
}
@media (max-width: 640px) {
  body:has(#podium-panel:not([hidden])) #podium-header {
    right: max(12px, env(safe-area-inset-right, 0px));
  }
}

/* ── Collapsed corner toggle key (#podium-gear) ── */
#podium-gear {
  position: fixed;
  min-inline-size: 44px;
  min-block-size: 44px;
  z-index: 7;
  right: max(12px, env(safe-area-inset-right, 0px));
  top: max(12px, env(safe-area-inset-top, 0px));
  padding: 3px;
  cursor: pointer;
  border: 0;
  -webkit-tap-highlight-color: transparent;
}
#podium-gear[hidden], #podium-panel[hidden] { display: none !important; }
#podium-gear .gear-cap {
  inline-size: 36px;
  block-size: 36px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
#podium-gear:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
@media (hover: hover) and (pointer: fine) {
  #podium-gear:hover .gear-cap { filter: brightness(1.09); }
}
#podium-gear:active .gear-cap { transform: translateY(1.5px); }

/* ── Floating slim machined bottom camera rail (#podium-cams) ── */
#podium-cams {
  position: fixed;
  z-index: 6;
  left: 50%;
  bottom: max(12px, env(safe-area-inset-bottom, 0px));
  transform: translateX(-50%);
  padding: 4px;
  max-inline-size: calc(100vw - 24px);
  pointer-events: auto;
  transition: left var(--vx-panel-time, 300ms) var(--vx-panel-ease), bottom var(--vx-panel-time, 300ms) var(--vx-panel-ease);
}
@media (min-width: 641px) {
  body:has(#podium-panel:not([hidden])) #podium-cams {
    left: calc((100vw - var(--podium-rail, 304px)) / 2);
    max-inline-size: calc(100vw - var(--podium-rail, 304px) - 24px);
  }
}
#podium-cams .cam-primary-bank {
  max-inline-size: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}
#podium-cams .cam-primary-bank::-webkit-scrollbar { display: none; }
#podium-cams .vx-hw-key {
  padding: 9px 10px 6px;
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
  padding: 4px;
  z-index: 8;
  opacity: 1;
  transform: translateY(0);
  transition: opacity 140ms var(--vx-ease-out), transform 180ms var(--vx-ease-out);
}
#podium-cams .cam-popover[hidden] { display: none !important; }
/* The rail's chamfer is a clip-path, which would cut off the menu that opens above it. */
#podium-cams.vx-machined:has(> .cam-popover:not([hidden])) { clip-path: none; }
@starting-style {
  #podium-cams .cam-popover { opacity: 0; transform: translateY(6px); }
}

/* Shared top status LED on latching hardware keys (Golden Gate Vermilion active indicator) */
:is(#podium-cams, #podium-panel) .vx-hw-key {
  padding-bottom: 10px;
}
/* Always-present milled LED groove under every key's legend: dark and unlit at rest, lit in the build's accent. */
:is(#podium-cams, #podium-panel) .vx-hw-key > .led {
  position: absolute;
  bottom: 3px;
  left: 50%;
  transform: translateX(-50%);
  inline-size: min(28px, 58%);
  block-size: 3px;
  border-radius: 1.5px;
  background: rgb(0 0 0 / 0.58);
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.1), 0 0.5px 1.5px rgb(0 0 0 / 0.75) inset;
  pointer-events: none;
  transition: background-color 140ms var(--vx-ease-out), box-shadow 140ms var(--vx-ease-out);
}
:is(#podium-cams, #podium-panel) .vx-hw-key:is([aria-pressed="true"], [aria-selected="true"], .is-on) > .led {
  background: var(--pod-accent, var(--vx-vermilion, #ff4f24));
  box-shadow: 0 0 7px color-mix(in srgb, var(--pod-accent, var(--vx-vermilion, #ff4f24)) 65%, transparent), 0 1px 0 rgb(255 255 255 / 0.12);
}

/* ── Slim right-hand 4-tab machined Vermilion configurator (#podium-panel) ── */
#podium-panel {
  position: fixed;
  z-index: 7;
  right: max(12px, env(safe-area-inset-right, 0px));
  top: max(12px, env(safe-area-inset-top, 0px));
  bottom: max(12px, env(safe-area-inset-bottom, 0px));
  inline-size: min(292px, calc(100vw - 24px));
  box-sizing: border-box;
  display: flex;
  pointer-events: auto;
  overflow: hidden;
  opacity: 1;
  transform: translate3d(0, 0, 0);
  transition: transform var(--vx-panel-time, 300ms) var(--vx-panel-ease), opacity 180ms var(--vx-ease-out);
}
#podium-panel *, #podium-panel *::before, #podium-panel *::after { box-sizing: border-box; }
@starting-style {
  #podium-panel { opacity: 0; transform: translate3d(14px, 0, 0); }
}
#podium-panel > .pod-inner {
  flex: 1 1 auto;
  min-inline-size: 0;
  min-block-size: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 13px 12px 10px;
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
#podium-panel .pod-title-wrap {
  flex: 1;
  min-inline-size: 0;
  display: flex;
  align-items: center;
  gap: 7px;
}
#podium-panel header h1 {
  flex: 1;
  min-inline-size: 0;
  margin: 0;
  font: 700 13px/1.15 var(--vx-font);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--vx-hw-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-panel .fold {
  inline-size: 28px;
  block-size: 28px;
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
  min-block-size: 30px;
  min-inline-size: 0;
}

/* Scrollable body with multi-stop eased fade */
#podium-panel .scroll {
  flex: 1 1 auto;
  min-block-size: 0;
  overflow-y: auto;
  overflow-x: clip;
  overscroll-behavior: contain;
  padding: 8px 2px 16px;
  scrollbar-width: thin;
  scrollbar-color: var(--vx-hw-rule) transparent;
}
#podium-panel .scroll.vx-fade-y {
  mask-image: linear-gradient(180deg, transparent 0px, rgb(0 0 0 / 0.45) 4px, #000 10px, #000 calc(100% - 14px), rgb(0 0 0 / 0.45) calc(100% - 5px), transparent 100%);
  -webkit-mask-image: linear-gradient(180deg, transparent 0px, rgb(0 0 0 / 0.45) 4px, #000 10px, #000 calc(100% - 14px), rgb(0 0 0 / 0.45) calc(100% - 5px), transparent 100%);
}
#podium-panel .pod-pane {
  display: grid;
  gap: 10px;
  align-content: start;
}
#podium-panel .pod-pane[hidden] { display: none !important; }

/* Section groups & field labels */
#podium-panel .sec {
  display: grid;
  gap: 7px;
}
#podium-panel .sec[hidden] { display: none !important; }
#podium-panel .sec + .sec {
  padding-top: 9px;
  border-top: 2px solid transparent;
  background-image: linear-gradient(180deg, var(--vx-hw-rim-lo) 0 1px, var(--vx-hw-rim-hi) 1px 2px);
  background-size: 100% 2px;
  background-repeat: no-repeat;
  background-position: top center;
}
#podium-panel .fld-lbl {
  margin: 0;
  font: 700 10px/1.1 var(--vx-font);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--vx-hw-ink);
}
#podium-panel .note {
  margin: 0;
  font-size: 11px;
  line-height: 1.35;
  color: var(--vx-hw-ink-dim);
}

/* Shared Paint & Finish selector inside Car Podium (paint.ts, the same component as the Garage Respray panel) */
${paintPickerCss('#podium-panel')}

/* Every stack in the rail takes the rail's width, never its widest child's (#1335). A grid with no columns named has an
   auto track, which grows to a child's min-content: the open hex field's built-in width stretched the whole car pane
   to 291px in a 260px rail, and .scroll clipped its right edge. A new grid in the rail goes on this list. */
#podium-panel :is(.pod-pane, .sec, .paint-section, .paint-swatch, .dial-ring, .faders, .fader, .lights, .fld-group) { grid-template-columns: minmax(0, 1fr); }
#podium-panel :is(.pod-pane, .sec, .paint-section) > * { min-inline-size: 0; max-inline-size: 100%; }

/* Recessed machined <select> */
#podium-panel .sel-wrap {
  position: relative;
  display: block;
}
#podium-panel .sel-wrap::after {
  content: "▾" / "";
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
#podium-panel select.podium-select:disabled { opacity: 0.55; cursor: default; }
#podium-panel select.podium-select:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 1px; }
:root:not([data-vx-finish="opal"]) #podium-panel select.podium-select { color-scheme: dark; }
[data-vx-finish="opal"] #podium-panel select.podium-select { color-scheme: light; }

/* Input zoom prevention on iOS Safari */
#podium-panel input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]),
#podium-panel textarea { font-size: 16px; }
@media (pointer: coarse) {
  #podium-panel select.podium-select { font-size: 16px; min-block-size: 38px; }
}

/* Latching radio banks (variants) */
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
  min-block-size: 30px;
  padding: 7px 4px 10px;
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
/* Trim accent groove: milled under each variant's legend, faintly tinted by the trim's own colour at rest. */
#podium-panel .radio-bank > label > .led {
  position: absolute;
  bottom: 3px;
  left: 50%;
  transform: translateX(-50%);
  inline-size: min(44px, 70%);
  block-size: 3px;
  border-radius: 1.5px;
  background: color-mix(in srgb, var(--trim, #000000) 42%, rgb(0 0 0 / 0.62));
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.1), 0 0.5px 1.5px rgb(0 0 0 / 0.75) inset;
  pointer-events: none;
}
#podium-panel .radio-bank > label:has(> input:checked) {
  background: var(--vx-hw-cap-on);
  box-shadow:
    0 0 0 1px rgb(255 79 36 / 0.85),
    0 0 8px var(--vx-vermilion-bounce),
    0 -2px 5px var(--vx-vermilion-bounce) inset,
    0 1.5px 0 var(--vx-hw-cap-side);
}
#podium-panel .radio-bank > label:has(> input:checked) > .led {
  background: var(--pod-accent, var(--vx-vermilion, #ff4f24));
  box-shadow: 0 0 6px color-mix(in srgb, var(--pod-accent, var(--vx-vermilion, #ff4f24)) 65%, transparent);
}
#podium-panel .radio-bank > label:has(> input:focus-visible) {
  outline: 2px solid var(--vx-hw-focus, #f4f7fa);
  outline-offset: 1px;
}
#podium-panel .radio-bank > label:active { transform: translateY(1px); }
@media (hover: hover) and (pointer: fine) {
  #podium-panel .radio-bank > label:hover:not(:has(> input:checked)) { filter: brightness(1.07); }
}

/* LAMPS & CAMERA: machined metal toggle bats in recessed collars (#1359) */
#podium-panel .switch-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 8px;
}
#podium-panel .pod-toggle {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  min-inline-size: 0;
  min-block-size: 44px;
  padding: 3px 4px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--vx-hw-ink);
  text-align: start;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
#podium-panel .pod-toggle:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 1px; }
/* The collar: a recessed socket with a bezel ring that is always there, dark at rest and emerald when ON. */
#podium-panel .pod-toggle-collar {
  position: relative;
  inline-size: 34px;
  block-size: 34px;
  border-radius: 50%;
  background: radial-gradient(circle at 50% 45%, #1a1c20 0 42%, #08090b 70%, #24272c 100%);
  box-shadow: 0 2px 4px rgb(0 0 0 / 0.8) inset, 0 -1px 0 rgb(255 255 255 / 0.08) inset, 0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.14));
}
#podium-panel .pod-toggle-ring {
  position: absolute;
  inset: 3px;
  border-radius: 50%;
  box-shadow: 0 0 0 2px #0a0b0d, 0 0 0 3px rgb(255 255 255 / 0.07), 0 0 0 2px rgb(0 0 0 / 0.7) inset;
  transition: box-shadow 140ms var(--vx-ease-out);
}
#podium-panel .pod-toggle-bat {
  position: absolute;
  left: 50%;
  top: 50%;
  inline-size: 8px;
  block-size: 19px;
  margin: -14px 0 0 -4px;
  border-radius: 4px 4px 3px 3px;
  background: radial-gradient(circle at 50% 18%, #f4f6f8 0 2px, transparent 3.5px), var(--vx-craft-carriage, linear-gradient(90deg, #3b4047, #c9ced3 35%, #7d848b 60%, #3f454c));
  box-shadow: 0 2px 3px rgb(0 0 0 / 0.75), 0 0 0 0.5px rgb(0 0 0 / 0.6);
  transform-origin: 50% 82%;
  transform: rotate(0deg) translateY(7px) scaleY(0.82);
  transition: transform 160ms var(--vx-ease-out);
}
#podium-panel .pod-toggle[aria-checked="true"] .pod-toggle-bat { transform: rotate(0deg) translateY(0) scaleY(1); }
#podium-panel .pod-toggle[aria-checked="true"] .pod-toggle-ring {
  box-shadow: 0 0 0 2px var(--pod-emerald, #36d977), 0 0 9px color-mix(in srgb, var(--pod-emerald, #36d977) 60%, transparent), 0 0 0 2px rgb(0 0 0 / 0.55) inset;
}
#podium-panel .pod-toggle-text { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; min-inline-size: 0; }
#podium-panel .pod-toggle-lbl {
  font: 700 10px/1.1 var(--vx-font);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-panel .pod-toggle-state { font: 600 9.5px/1 var(--vx-mono); letter-spacing: 0.06em; color: var(--vx-hw-ink-dim); }
#podium-panel .pod-toggle[aria-checked="true"] .pod-toggle-state[data-off],
#podium-panel .pod-toggle:not([aria-checked="true"]) .pod-toggle-state[data-on] { display: none; }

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
#podium-panel .build-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  inline-size: 100%;
  box-sizing: border-box;
}
#podium-panel .build-grid .vx-hw-key {
  justify-content: flex-start;
  gap: 6px;
  padding: 7px 7px 10px;
  font-size: 8.5px;
  min-inline-size: 0;
  overflow: hidden;
}
#podium-panel .build-grid .vx-hw-key > span:not(.fin-dot) { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#podium-panel .fin-dot {
  inline-size: 12px;
  block-size: 12px;
  border-radius: 50%;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.65), 0 0 0 1px rgb(255 255 255 / 0.25) inset;
  flex: none;
}
#podium-panel .fin-dot[data-b="obsidian-walnut"]      { background: linear-gradient(135deg, #2a2b2f 0 50%, #7a4f33 50%); }
#podium-panel .fin-dot[data-b="prism-poly"]           { background: linear-gradient(135deg, rgb(140 200 230 / 0.75), rgb(40 60 80 / 0.6)); }
#podium-panel .fin-dot[data-b="bay-mist-horizon"]     { background: linear-gradient(135deg, #c7b79a, #8b6040); }
#podium-panel .fin-dot[data-b="carbon-low-pro"]       { background: repeating-linear-gradient(45deg, #1c1e22 0 2px, #33363b 2px 4px); }
#podium-panel .fin-dot[data-b="glossy-white-ceramic"] { background: linear-gradient(135deg, #ffffff, #c9cfd4); }
#podium-panel .fin-dot[data-b="atomic-jade"]          { background: linear-gradient(135deg, rgb(120 210 170 / 0.8), rgb(20 90 70 / 0.7)); }
#podium-panel .fin-dot[data-b="atomic-purple"]        { background: linear-gradient(135deg, rgb(190 150 240 / 0.8), rgb(70 30 120 / 0.7)); }
#podium-panel .pod-applying {
  margin: 0;
  padding: 5px 8px;
  border-radius: 4px;
  background: #0a0e12;
  border: 1px solid color-mix(in srgb, var(--vx-vermilion, #ff4f24) 55%, transparent);
  color: #ffe2d6;
  font: 600 11px/1.25 var(--vx-font);
}
#podium-panel .pod-applying[hidden] { display: none; }

/* Spun-brass rotary encoders with 11-pip Vermilion LED arc (.vx-rotary data-vx-pips="11") */
#podium-panel .dial-shelf {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  padding: 6px 4px;
  border-radius: 5px;
  background: rgb(0 0 0 / 0.18);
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

/* Recessed backlit Vermilion faders (matching Settings Console .vx-fader) */
#podium-panel .faders { display: grid; gap: 9px; }
#podium-panel .fader {
  display: grid;
  gap: 5px;
}
#podium-panel .fader-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
#podium-panel .fader-head > span {
  font: 600 10.5px/1.1 var(--vx-font);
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
  --vx-fader-fill: 0.5;
}
#podium-panel .pod-fader > .vx-fader {
  inline-size: 100%;
  pointer-events: none;
}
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
#podium-panel .pod-fader:has(> input:disabled) { opacity: 0.48; }
#podium-panel .pod-fader:has(> input:disabled) > input { cursor: default; }
#podium-panel .pod-fader:has(> input:focus-visible) > .vx-fader {
  outline: 2px solid var(--vx-hw-focus, #f4f7fa);
  outline-offset: 2px;
}

/* Individual studio light rows */
#podium-panel .lights { display: grid; gap: 7px; }
#podium-panel .light {
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 6px 7px;
  padding: 7px;
  border-radius: 5px;
  background: rgb(0 0 0 / 0.18);
  box-shadow: 0 0 0 1px var(--vx-hw-rule) inset;
}
[data-vx-finish="opal"] #podium-panel .light { background: rgb(255 255 255 / 0.34); }
#podium-panel .light input[type="color"] {
  inline-size: 30px;
  block-size: 26px;
  padding: 2px;
  border: 0;
  border-radius: 3px;
  background: var(--vx-hw-well);
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.78) inset, 0 0 0 1px var(--vx-hw-rule);
  cursor: pointer;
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
  color: var(--vx-hw-accent-ink, #ff6a2e);
  text-decoration: none;
  font-weight: 600;
}
@media (hover: hover) and (pointer: fine) {
  #podium-panel .pod-links a:hover { text-decoration: underline; }
}
#podium-panel .pod-build {
  font: 500 9.5px/1 var(--vx-mono);
  font-variant-numeric: tabular-nums;
  color: var(--vx-hw-ink-dim);
  white-space: nowrap;
}

/* ── Podium-01 hardware unit (#1359): build tokens, enclosure, header badge, index plate, back key, cheeks ── */
:is(#podium-cheeks, #podium-header, #podium-cams, #podium-gear, #podium-panel) {
  --pod-accent: var(--vx-craft-light, var(--vx-vermilion, #ff4f24));
  --pod-emerald: #36d977;
  --pod-amber: #ffb43a;
}
/* The rail's plate is the build's own (graphite, walnut-bronze, carbon, ceramic or a frosted resin). */
#podium-panel[data-vx-surface="hardware"]:not([data-vx-live]),
#podium-cams[data-vx-surface="hardware"]:not([data-vx-live]) {
  background: var(--vx-craft-plate, var(--vx-hw-glass));
}
/* Translucent enclosures (Prism Poly, Atomic Jade, Atomic Purple): clean CSS frosted backdrop transmission. The WebGPU
   liquid-glass pass (#1360) replaces this; nothing here draws the scene. */
:is(#podium-panel, #podium-cams)[data-vx-enclosure$="-poly"]:not([data-vx-live]),
#podium-header[data-vx-enclosure$="-poly"] #podium-name {
  backdrop-filter: blur(18px) saturate(1.45) brightness(0.92);
  -webkit-backdrop-filter: blur(18px) saturate(1.45) brightness(0.92);
}
#podium-panel .pod-title-wrap { align-items: flex-start; }
#podium-panel .pod-titles { flex: 1; min-inline-size: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 3px; }
#podium-panel .pod-sub {
  margin: 0;
  font: 600 9.5px/1.1 var(--vx-font);
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--vx-hw-ink-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-panel .pod-model-badge { font-family: var(--vx-mono); letter-spacing: 0.04em; text-transform: none; }
/* Emerald status pinhole: the unit is powered and the car is on the stage. */
:is(#podium-panel .pod-status, #podium-name .podium-badge-dot) {
  inline-size: 6px;
  block-size: 6px;
  border-radius: 50%;
  flex: none;
  background: radial-gradient(circle at 40% 35%, #d9ffe8 0 18%, var(--pod-emerald, #36d977) 50%, #137a3d 100%);
  box-shadow: 0 0 6px color-mix(in srgb, var(--pod-emerald, #36d977) 70%, transparent), 0 0 0 1.5px rgb(0 0 0 / 0.65);
}
#podium-panel .pod-status { margin-top: 5px; }
/* Recessed MODEL selector */
#podium-panel .model-sec select.podium-select {
  background: var(--vx-hw-well, #0b0d11);
  color: var(--vx-hw-ink);
  min-block-size: 36px;
  box-shadow: 0 2px 4px rgb(0 0 0 / 0.82) inset, 0 -1px 0 rgb(255 255 255 / 0.05) inset, 0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.12));
}
#podium-panel .model-sec select.podium-select:disabled { opacity: 1; cursor: default; }
/* Bottom orbit hint with raised miniature keycaps; a touch screen has no keys, so it is hidden there. */
#podium-panel .pod-orbit-hint {
  flex: none;
  margin: 0;
  padding: 8px 2px 0;
  border-top: 1px solid var(--vx-hw-rule);
  font: 500 10.5px/1.6 var(--vx-font);
  color: var(--vx-hw-ink-dim);
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#podium-panel .pod-orbit-hint kbd {
  display: inline-grid;
  place-items: center;
  min-inline-size: 17px;
  block-size: 17px;
  padding: 0 4px;
  margin-inline: 1px;
  border-radius: 3px;
  background: var(--vx-craft-cap, linear-gradient(#414147, #28282c 40%, #1e1e22));
  color: var(--vx-craft-cap-ink, #fff);
  font: 700 9px/1 var(--vx-mono);
  box-shadow: 0 1px 0 rgb(255 255 255 / 0.18) inset, 0 2px 0 #0b0c0f, 0 3px 4px rgb(0 0 0 / 0.5);
  transform: translateY(-1px);
}
@media (hover: none), (pointer: coarse) {
  #podium-panel .pod-orbit-hint { display: none; }
}
/* Index plate: emerald pinhole · model name | amber OLED counter | Podium-01 badge */
#podium-name .podium-badge-plate { gap: 8px; padding: 7px 11px; }
#podium-name .podium-badge-dot { inline-size: 6px; block-size: 6px; }
#podium-name .podium-badge-tag {
  font: 700 12px/1 var(--vx-mono);
  letter-spacing: 0.08em;
  color: var(--pod-amber, #ffb43a);
  text-shadow: 0 0 6px color-mix(in srgb, var(--pod-amber, #ffb43a) 55%, transparent);
  background: #07080a;
  padding: 4px 6px;
}
#podium-name .podium-badge-model {
  font: 600 10px/1 var(--vx-mono);
  letter-spacing: 0.04em;
  color: var(--vx-hw-ink-dim);
  white-space: nowrap;
  flex: none;
}
#podium-name { max-inline-size: min(340px, calc(100vw - 92px)); }
/* Back keycap (phones, inspector collapsed) */
#podium-back { display: inline-flex; padding: 3px; flex: none; pointer-events: auto; text-decoration: none; -webkit-tap-highlight-color: transparent; }
#podium-back .back-cap { inline-size: 40px; block-size: 40px; padding: 0; display: inline-flex; align-items: center; justify-content: center; pointer-events: none; }
#podium-back:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
/* Inspector toggle: a sculpted Vermilion keycap with the sliders mark, seated in a deep socket. */
#podium-gear .gear-cap { color: #2a0d06; }
#podium-gear { box-shadow: 0 3px 6px rgb(0 0 0 / 0.7) inset, 0 0 0 1px rgb(0 0 0 / 0.6), 0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.12)); }
/* Enclosure side cheeks: the build's case material, never under the OS or browser bars (safe-area insets). */
#podium-cheeks { position: fixed; inset: 0 auto auto 0; inline-size: 0; block-size: 0; z-index: 5; pointer-events: none; }
#podium-cheeks .cheek {
  position: fixed;
  display: none;
  top: env(safe-area-inset-top, 0px);
  bottom: env(safe-area-inset-bottom, 0px);
  inline-size: 7px;
  background: var(--vx-craft-case, repeating-linear-gradient(94deg, #4a2b1b 0, #86583b 3px, #573623 7px, #71482e 13px));
  box-shadow: 0 0 0 1px rgb(0 0 0 / 0.45) inset, 0 0 10px rgb(0 0 0 / 0.55);
}
#podium-cheeks .cheek-l { left: env(safe-area-inset-left, 0px); }
#podium-cheeks .cheek-r { right: env(safe-area-inset-right, 0px); }
/* Desktop: one cheek seats the open rail against the right edge (ref 36). */
@media (min-width: 641px) {
  body:has(#podium-panel:not([hidden])) #podium-cheeks .cheek-r {
    display: block;
    top: max(12px, env(safe-area-inset-top, 0px));
    bottom: max(12px, env(safe-area-inset-bottom, 0px));
    right: calc(max(12px, env(safe-area-inset-right, 0px)) - 9px);
    border-radius: 0 4px 4px 0;
  }
}
/* The floating desk leaves the showroom visible on both sides. Keep
   fitStage's measured inset in sync with the edge of the camera bank. */
@media (min-width: 1200px) and (min-height: 690px) {
  body:has(#podium-panel:not([hidden])) {
    --pod-margin: max(5.2vw, env(safe-area-inset-right, 0px));
    --pod-base: max(5.5dvh, env(safe-area-inset-bottom, 0px));
  }
  #podium-panel { inline-size: clamp(302px, 22.4vw, 410px); right: var(--pod-margin); bottom: var(--pod-base); }
  #podium-panel > .pod-inner { padding-inline: clamp(15px, 1.32vw, 24px); }
  body:has(#podium-panel:not([hidden])) #podium-cheeks .cheek-r {
    right: calc(var(--pod-margin) - 5px); bottom: var(--pod-base);
  }
  body:has(#podium-panel:not([hidden])) #podium-name {
    left: 6.5vw; bottom: calc(var(--pod-base) + 1.9dvh);
  }
  body:has(#podium-panel:not([hidden])) #podium-cams {
    left: auto; right: calc(var(--podium-rail) + 1vw); bottom: calc(var(--pod-base) + 1.9dvh);
    transform: none; padding: 7px;
  }
  #podium-cams .vx-hw-key { min-block-size: 40px; padding-inline: clamp(11px, 1.08vw, 22px); font-size: 11px; }
  #podium-name .podium-badge-plate { padding: 11px 15px; }
  #podium-name .podium-badge-tag { font-size: 15px; }
  #podium-panel .fld-lbl { font-weight: 500; letter-spacing: .065em; }
}
/* Milled vertical fader scrollbar (shown on the phone sheet only) */
#podium-panel .pod-vscroll {
  position: absolute;
  display: none;
  right: 5px;
  top: var(--vs-top, 60px);
  block-size: var(--vs-height, 200px);
  inline-size: 6px;
  border-radius: 3px;
  background: #050608;
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.9) inset, 0 0 0 1px rgb(255 255 255 / 0.05);
  z-index: 2;
}
#podium-panel .pod-vscroll[data-idle] { opacity: 0.4; }
#podium-panel .pod-vscroll-thumb {
  position: absolute;
  left: -4px;
  right: -4px;
  top: calc(var(--vs-pos, 0) * (100% - max(28px, var(--vs-size, 1) * 100%)));
  block-size: max(28px, calc(var(--vs-size, 1) * 100%));
  border-radius: 3px;
  background:
    repeating-linear-gradient(180deg, rgb(255 255 255 / 0.28) 0 1px, rgb(0 0 0 / 0.45) 1px 3px),
    linear-gradient(90deg, #2d3238, #7b838b 45%, #3b4148);
  box-shadow: 0 2px 4px rgb(0 0 0 / 0.75), 0 0 0 1px rgb(0 0 0 / 0.6);
  touch-action: none;
  cursor: grab;
}

/* ── Mobile portrait <= 640px: two-state ergonomics (refs 37 open, 38 collapsed) ── */
@media (max-width: 640px) {
  #podium-cheeks .cheek { display: block; }
  /* Collapsed (fullscreen showcase): back key top-left (shown at every size), plate bottom-left, inspector key bottom-right, full-width dock. */
  body:has(#podium-panel[hidden]) #podium-name {
    position: fixed;
    left: max(14px, env(safe-area-inset-left, 0px));
    right: auto;
    bottom: calc(max(12px, env(safe-area-inset-bottom, 0px)) + var(--podium-cams-h, 46px) + 10px);
    max-inline-size: calc(100vw - 96px);
  }
  #podium-gear {
    top: auto;
    right: max(14px, env(safe-area-inset-right, 0px));
    bottom: calc(max(12px, env(safe-area-inset-bottom, 0px)) + var(--podium-cams-h, 46px) + 10px);
    padding: 4px;
  }
  #podium-gear .gear-cap { inline-size: 46px; block-size: 46px; }
  #podium-cams {
    left: max(14px, env(safe-area-inset-left, 0px));
    right: max(14px, env(safe-area-inset-right, 0px));
    bottom: max(12px, env(safe-area-inset-bottom, 0px));
    transform: none;
    max-inline-size: none;
  }
  #podium-cams .cam-primary-bank { display: flex; }
  #podium-cams .cam-primary-bank > .vx-hw-key { flex: 1 1 0; min-inline-size: 0; }
  #podium-cams .cam-primary-bank > .cam-more { flex: 0 0 auto; }
  /* Open: the plate goes top-left (no overlap), the dock sits right above the sheet. */
  body:has(#podium-panel:not([hidden])) #podium-cams {
    bottom: calc(var(--podium-shelf, 400px) + 6px);
  }
  #podium-cams .vx-hw-key {
    padding: 8px 4px 10px;
    font-size: 8.8px;
    letter-spacing: 0.04em;
  }
  #podium-cams .cam-more { padding-inline: 8px; }
  #podium-panel {
    top: auto;
    left: max(14px, env(safe-area-inset-left, 0px));
    right: max(14px, env(safe-area-inset-right, 0px));
    bottom: max(8px, env(safe-area-inset-bottom, 0px));
    inline-size: auto;
    max-block-size: min(52dvh, 440px);
  }
  #podium-panel > .pod-inner { gap: 6px; padding: 10px 10px 8px; }
  /* The fader replaces the native scrollbar; the controls keep clear of it. */
  #podium-panel .scroll { padding: 8px 16px 16px 2px; scrollbar-width: none; }
  #podium-panel .scroll::-webkit-scrollbar { display: none; }
  #podium-panel .pod-vscroll { display: block; }
  #podium-panel .pod-pane { gap: 9px; }
  #podium-panel .sec + .sec { padding-top: 7px; }
  @starting-style {
    #podium-panel { opacity: 0; transform: translate3d(0, 18px, 0); }
  }
}

/* ── Accessibility: reduced transparency, higher contrast, reduced motion ── */
@media (prefers-reduced-transparency: reduce) {
  #podium-name, #podium-cams, #podium-cams .cam-popover, #podium-panel,
  #podium-header > [data-panel="radio-trigger"].podium-radio .rt-trig {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
  }
  #podium-panel .dial-shelf,
  #podium-panel .light {
    background: var(--vx-hw-well);
  }
  :is(#podium-panel, #podium-cams)[data-vx-enclosure$="-poly"],
  #podium-header[data-vx-enclosure$="-poly"] #podium-name { background: #11141a !important; }
}
@media (prefers-contrast: more) {
  #podium-panel .dial-shelf,
  #podium-panel .light,
  #podium-panel select.podium-select,
  #podium-panel .pod-toggle-collar {
    box-shadow: 0 0 0 1.5px var(--vx-hw-ink-dim) inset;
  }
  #podium-panel .radio-bank > label:has(> input:checked) {
    box-shadow: 0 0 0 2px var(--vx-vermilion, #ff4f24);
  }
}
@media (prefers-reduced-motion: reduce) {
  #podium-cams,
  #podium-cams .cam-popover,
  #podium-panel,
  #podium-panel .radio-bank > label,
  #podium-panel .pod-toggle-bat,
  #podium-panel .pod-toggle-ring,
  :is(#podium-cams, #podium-panel) .vx-hw-key > .led {
    transition-duration: 0.001ms !important;
  }
}
`

type HardwareFinish = 'alloy' | 'walnut' | 'smoke' | 'opal'
type PodiumTab = 'car' | 'scene' | 'lights' | 'optics'


/** Binds a physical v1 ON/OFF slide toggle button (`role="switch"`, `aria-checked`) inside an optional tile container. */
function bindSlideSwitch(btn: HTMLButtonElement, onChange: (checked: boolean) => void, tile?: HTMLElement | null): {
  get checked(): boolean
  set checked(v: boolean)
} {
  const get = () => btn.getAttribute('aria-checked') === 'true'
  const set = (v: boolean) => { btn.setAttribute('aria-checked', String(v)) }
  const toggle = () => {
    const next = !get()
    set(next)
    onChange(next)
  }
  btn.onclick = (e) => { e.stopPropagation(); toggle() }
  if (tile) {
    tile.onclick = (e) => {
      if (e.target === btn || btn.contains(e.target as Node)) return
      btn.focus({ preventScroll: true })
      toggle()
    }
  }
  return { get checked() { return get() }, set checked(v: boolean) { set(v) } }
}

/** Puts the podium's controls on the page and keeps them in step with the workbench. */
export function mountPodium(wb: AssetWorkbench, record: PodiumRecord, graphics: PodiumGraphics, camera: PodiumCamera, choose: (car: string) => Promise<string | null>): { root: HTMLElement } {
  const style = document.createElement('style')
  style.textContent = PODIUM_STYLE
  const sheet = document.createElement('link')
  sheet.rel = 'stylesheet'
  sheet.href = new URL('../kit/voxelmorphism.css', import.meta.url).href
  document.head.append(sheet, style)

  // `?hw=<preset>` previews a build without saving it (`?hwui=1&hw=atomic-jade`); otherwise the saved one.
  let build: HardwareBuild = (hwPreviewBuild(location.search) as HardwareBuild | null) ?? loadHardwareBuild()
  let activeFinish: HardwareFinish = slimFinishFor(build)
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

  // ── Non-overlapping top-left header (#podium-header) + corner model nameplate (#podium-name) ──
  const header = document.createElement('div')
  header.id = 'podium-header'

  const caption = document.createElement('div')
  caption.id = 'podium-name'
  caption.className = 'vx-machined sm'
  caption.setAttribute('aria-live', 'polite')
  /** The index plate's amber counter: this model's place among the build's (01/03), or 01/01 for a single car. */
  const badgeTagText = () => {
    const cars = record.cars
    if (cars && cars.length > 1) {
      const idx = Math.max(0, cars.findIndex((c) => c.car === record.car))
      return `${pad2(idx + 1)}/${pad2(cars.length)}`
    }
    return '01/01'
  }
  caption.innerHTML = `<div class="podium-badge-plate"><span class="podium-badge-dot" aria-hidden="true"></span><img class="car-brand-mark" alt="" width="18" height="18" hidden><span class="podium-badge-name">${esc(record.carName)}</span><span class="podium-badge-tag" aria-label="Model ${esc(badgeTagText())}">${esc(badgeTagText())}</span><span class="podium-badge-model">${PODIUM_BADGE}</span></div>`
  const badgeName = caption.querySelector<HTMLElement>('.podium-badge-name')!
  const badgeTag = caption.querySelector<HTMLElement>('.podium-badge-tag')!
  const brandIcon = caption.querySelector('img')!

  const adoptPodiumRadio = (): boolean => {
    const radio = document.querySelector<HTMLElement>('[data-panel="radio-trigger"].podium-radio')
    if (!radio) return false
    if (radio.parentElement !== header) header.prepend(radio)
    return true
  }
  // A raised back keycap to the Studio, always in the top-left header (ref 38). The page lives at /studio/podium/ framed
  // or opened alone, so /studio/ is the Studio either way (the shell's frame hook turns the framed click into a route).
  const studioHref = '/studio/'
  const back = document.createElement('a')
  back.id = 'podium-back'
  back.href = studioHref
  back.className = 'vx-machined sm'
  back.title = 'Back to the Studio'
  back.setAttribute('aria-label', 'Back to the Studio')
  back.innerHTML = `<span class="vx-hw-key back-cap">${BACK_SVG}</span>`
  header.append(back, caption)

  // ── Collapsed corner toggle key (#podium-gear) ──
  const gear = document.createElement('button')
  gear.id = 'podium-gear'
  gear.type = 'button'
  gear.className = 'vx-machined sm vx-hit-44'
  gear.title = 'Open the inspector'
  gear.setAttribute('aria-label', 'Open the inspector')
  gear.setAttribute('aria-controls', 'podium-panel')
  gear.setAttribute('aria-expanded', 'false')
  gear.innerHTML = `<span class="vx-hw-key gear-cap" data-vx-kind="main">${SLIDERS_SVG}</span>`

  // Walnut (or the build's enclosure) side cheeks, kept inside the safe area between the OS and browser bars (#1359).
  const cheeks = document.createElement('div')
  cheeks.id = 'podium-cheeks'
  cheeks.setAttribute('aria-hidden', 'true')
  cheeks.innerHTML = '<i class="cheek cheek-l"></i><i class="cheek cheek-r"></i>'

  // ── Floating slim machined bottom camera rail (#podium-cams) ──
  const camRail = document.createElement('nav')
  camRail.id = 'podium-cams'
  camRail.className = 'vx-machined sm'
  camRail.setAttribute('aria-label', 'Camera angles')
  camRail.innerHTML = `<div id="podium-cams-more" class="vx-machined sm cam-popover" hidden><div class="vx-key-bank cam-more-bank"></div></div><div class="vx-key-bank cam-primary-bank"></div>`
  const camPrimaryBank = camRail.querySelector<HTMLDivElement>('.cam-primary-bank')!
  const camMorePopover = camRail.querySelector<HTMLDivElement>('#podium-cams-more')!
  const camMoreBank = camRail.querySelector<HTMLDivElement>('.cam-more-bank')!

  // ── Slim 4-tab right-hand machined Vermilion configurator (#podium-panel) ──
  const root = document.createElement('aside')
  root.id = 'podium-panel'
  root.className = 'vx-machined'
  root.hidden = true
  root.setAttribute('aria-label', 'Car Podium')
  const buildLabel = record.branch && record.commit ? `${record.branch} · ${record.commit.slice(0, 7)}` : record.commit ? record.commit.slice(0, 7) : ''
  // A machined metal toggle bat in a recessed collar; its bezel ring is dark at rest and lights emerald when ON (#1359).
  const toggleHtml = (cls: string, id: string, label: string) => /* html */ `
    <button type="button" role="switch" aria-checked="false" aria-labelledby="${id}" class="pod-toggle vx-hit-44 ${cls}">
      <span class="pod-toggle-collar" data-vx-hw="toggle" aria-hidden="true"><span class="pod-toggle-ring"></span><span class="pod-toggle-bat"></span></span>
      <span class="pod-toggle-text"><span class="pod-toggle-lbl" id="${id}">${esc(label)}</span><span class="pod-toggle-state" data-off aria-hidden="true">OFF</span><span class="pod-toggle-state" data-on aria-hidden="true">ON</span></span>
    </button>`
  root.innerHTML = /* html */ `
    <i class="vx-bolt tl" aria-hidden="true"></i>
    <i class="vx-bolt tr" aria-hidden="true"></i>
    <i class="vx-bolt bl" aria-hidden="true"></i>
    <i class="vx-bolt br" aria-hidden="true"></i>
    <div class="pod-inner">
      <header>
        <div class="pod-title-wrap"><img class="car-brand-mark" alt="" width="48" height="48" hidden><div class="pod-titles"><h1>${esc(record.carName)}</h1><p class="pod-sub">Car Podium · <span class="pod-model-badge">${PODIUM_BADGE}</span></p></div><span class="pod-status" aria-hidden="true"></span></div>
        <button class="vx-hw-key fold vx-hit-44" type="button" title="Collapse the inspector" aria-label="Collapse the inspector">×</button>
      </header>
      <div class="vx-key-bank pod-tabs" role="tablist" aria-label="Podium controls">
        <button class="vx-hw-key" id="podium-tab-car" role="tab" type="button" data-tab="car" aria-controls="podium-pane-car" aria-selected="true" tabindex="0"><i class="led" aria-hidden="true"></i>CAR</button>
        <button class="vx-hw-key" id="podium-tab-scene" role="tab" type="button" data-tab="scene" aria-controls="podium-pane-scene" aria-selected="false" tabindex="-1"><i class="led" aria-hidden="true"></i>SCENE</button>
        <button class="vx-hw-key" id="podium-tab-lights" role="tab" type="button" data-tab="lights" aria-controls="podium-pane-lights" aria-selected="false" tabindex="-1"><i class="led" aria-hidden="true"></i>LIGHTS</button>
        <button class="vx-hw-key" id="podium-tab-optics" role="tab" type="button" data-tab="optics" aria-controls="podium-pane-optics" aria-selected="false" tabindex="-1"><i class="led" aria-hidden="true"></i>OPTICS</button>
      </div>
      <div class="scroll vx-fade-y">
        <section class="pod-pane" id="podium-pane-car" role="tabpanel" aria-labelledby="podium-tab-car">
          <div class="sec model-sec">
            <span class="fld-lbl">Model</span>
            <span class="sel-wrap"><select class="model podium-select" aria-label="Model"${record.cars && record.cars.length > 1 ? '' : ' disabled'}>
              ${(record.cars && record.cars.length ? record.cars : [{ car: record.car, carName: record.carName, unavailable: false }]).map((model) => `<option value="${esc(model.car)}"${model.car === record.car ? ' selected' : ''}${model.unavailable ? ' disabled' : ''}>${esc(model.carName)}${model.unavailable ? ' (unavailable)' : ''}</option>`).join('')}
            </select></span>
          </div>
          <div class="sec variants-sec" hidden>
            <span class="fld-lbl">Variant &amp; Trim</span>
            <div class="vx-key-bank radio-bank variants" role="radiogroup" aria-label="Variant"></div>
          </div>
          <div class="sec paint-sec">
            ${paintPickerHtml({ name: 'podium', swatches: true })}
          </div>
          <div class="sec">
            <span class="fld-lbl">Lamps &amp; Camera</span>
            <div class="switch-grid">
              ${toggleHtml('lamps', 'pod-sw-lamps', 'Headlamps')}
              ${toggleHtml('brakes', 'pod-sw-brakes', 'Brake')}
              ${toggleHtml('reverse', 'pod-sw-reverse', 'Reverse')}
              ${toggleHtml('free-camera', 'pod-sw-free', 'Free cam')}
            </div>
            <p class="note free-note" hidden>Click the scene to look around. Use WASD to move. On touch, drag left to move and right to look.</p>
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
            <span class="fld-lbl">Hardware Build</span>
            <div class="vx-key-bank build-grid hw-builds" role="group" aria-label="Hardware build">
              ${PODIUM_BUILDS.map(({ id, name }) => `<button class="vx-hw-key" type="button" data-hw-build="${id}" aria-pressed="${String(id === podiumBuildId(build))}"><span class="fin-dot" data-b="${id}" aria-hidden="true"></span><span>${esc(name)}</span><i class="led" aria-hidden="true"></i></button>`).join('')}
            </div>
            <p class="note">Shared with the Studio and Audio Studio on this site.</p>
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
            <span class="pod-links"><a href="${studioHref}">Studio</a><a href="https://audio.voxelwright.world/">Audio Studio</a></span>
            ${buildLabel ? `<span class="pod-build" title="${esc(record.subject || '')}">${esc(buildLabel)}</span>` : ''}
          </footer>
        </section>
      </div>
      <div class="pod-vscroll" aria-hidden="true"><i class="pod-vscroll-thumb"></i></div>
      <p class="pod-orbit-hint">Drag or <kbd class="vx-craft-kbd">A</kbd> <kbd class="vx-craft-kbd">D</kbd> to orbit · Scroll to zoom.</p>
    </div>
  `

  document.body.append(cheeks, header, camRail, gear, root)

  // ── #1351 hardware build: every podium surface opts in and wears the build saved on this origin (vw.hwBuild) ──
  const surfaces: HTMLElement[] = [cheeks, header, camRail, gear, root]
  // data-vx-gpu-ready: every podium root's own chrome steps aside under hardware-gpu.css, so the #1360 pass may draw it.
  for (const el of surfaces) { el.setAttribute('data-vx-surface', 'hardware'); el.setAttribute('data-vx-gpu-ready', '') }
  const wearBuild = (next: HardwareBuild) => {
    build = next
    for (const el of surfaces) applyHardwareBuild(el, build)
    applyFinishUi(slimFinishFor(build))
  }
  if (!adoptPodiumRadio() && typeof MutationObserver !== 'undefined') {
    const obs = new MutationObserver(() => { if (adoptPodiumRadio()) obs.disconnect() })
    obs.observe(document.body, { childList: true })
  }
  const $ = <T extends Element>(sel: string) => root.querySelector(sel) as T
  const brandBadge = $<HTMLImageElement>('.pod-title-wrap .car-brand-mark')
  const syncBrand = () => {
    const brand = brandForBake(record.car, record.carName)
    setBrandMark(brandIcon, brand?.iconUrl)
    setBrandMark(brandBadge, brand?.badgeUrl)
  }
  syncBrand()

  // ── Stage sizing (uses layout offsetWidth/offsetHeight so CSS entrance transforms never skew the rail/shelf) ──
  const fitStage = () => {
    podiumInsets.right = podiumInsets.clear = 0
    if (root.hidden) {
      document.documentElement.style.setProperty('--podium-cams-h', `${Math.ceil(camRail.offsetHeight || 46)}px`)
      document.documentElement.style.setProperty('--podium-rail', '0px')
      document.documentElement.style.setProperty('--podium-shelf', '0px')
      return
    }
    const w = root.offsetWidth, h = root.offsetHeight
    if (w <= 0 || h <= 0) return
    const cs = getComputedStyle(root)
    const rightInset = Number.parseFloat(cs.right) || 12
    const bottomInset = Number.parseFloat(cs.bottom) || 8
    if (matchMedia('(max-width: 640px)').matches) podiumInsets.clear = Math.max(1, innerHeight - h - bottomInset - 6)
    else podiumInsets.right = w + rightInset + 8
    document.documentElement.style.setProperty('--podium-cams-h', `${Math.ceil(camRail.offsetHeight || 46)}px`)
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
    syncVScroll()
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

  // ── Milled vertical fader scrollbar with a knurled gunmetal thumb along the sheet's right inner edge (mobile, ref 37) ──
  const vscroll = $<HTMLDivElement>('.pod-vscroll')
  const vthumb = $<HTMLElement>('.pod-vscroll-thumb')
  const syncVScroll = () => {
    const total = scrollBox.scrollHeight, view = scrollBox.clientHeight
    vscroll.style.setProperty('--vs-top', `${scrollBox.offsetTop}px`)
    vscroll.style.setProperty('--vs-height', `${view}px`)
    const size = total > 0 ? Math.min(1, view / total) : 1
    vscroll.style.setProperty('--vs-size', size.toFixed(4))
    vscroll.style.setProperty('--vs-pos', (total > view ? scrollBox.scrollTop / (total - view) : 0).toFixed(4))
    vscroll.toggleAttribute('data-idle', size >= 0.999)
  }
  scrollBox.addEventListener('scroll', syncVScroll, { passive: true })
  new ResizeObserver(syncVScroll).observe(scrollBox)
  let vdrag: { id: number; y: number; top: number } | null = null
  vthumb.addEventListener('pointerdown', (e) => {
    vdrag = { id: e.pointerId, y: e.clientY, top: scrollBox.scrollTop }
    vthumb.setPointerCapture(e.pointerId)
    e.preventDefault()
  })
  vthumb.addEventListener('pointermove', (e) => {
    if (!vdrag || vdrag.id !== e.pointerId) return
    const track = vscroll.clientHeight - vthumb.offsetHeight
    if (track > 0) scrollBox.scrollTop = vdrag.top + ((e.clientY - vdrag.y) / track) * (scrollBox.scrollHeight - scrollBox.clientHeight)
  })
  const vend = (e: PointerEvent) => { if (vdrag?.id === e.pointerId) vdrag = null }
  vthumb.addEventListener('pointerup', vend)
  vthumb.addEventListener('pointercancel', vend)

  // ── Reusable backlit Vermilion fader & spun-brass 11-pip rotary encoder helpers ──
  const syncFaderVisual = (wrap: HTMLElement, input: HTMLInputElement) => {
    const min = Number(input.min || 0), max = Number(input.max || 1), val = Number(input.value)
    const frac = max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0
    // `.vx-fader` declares its own default fill, so the value goes on it, not on the wrapper.
    wrap.querySelector<HTMLElement>('.vx-fader')?.style.setProperty('--vx-fader-fill', frac.toFixed(4))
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
  ) => {
    const row = document.createElement('label')
    row.className = 'fader'
    row.innerHTML = `<span class="fader-head"><span>${esc(label)}</span><output></output></span><span class="pod-fader"><span class="vx-fader"><span class="vx-fader-thumb"></span></span><input type="range"></span>`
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
    cell.innerHTML = `<div class="dial-ring"><svg class="dial-pips" viewBox="0 0 56 56" aria-hidden="true">${PIP_COORDS.map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="1.45" fill="rgb(176 194 206 / 0.24)"/>`).join('')}</svg><span class="vx-rotary" data-vx-pips="11"><input type="range"></span></div><span class="dial-lbl">${esc(label)}</span><output class="vx-oled vermilion dial-val"></output>`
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
        circles[i].setAttribute('fill', i < lit ? '#ff4f24' : 'rgb(176 194 206 / 0.24)')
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

  const buildButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-hw-build]')]
  function applyFinishUi(next: HardwareFinish) {
    activeFinish = next
    document.documentElement.dataset.vxFinish = next
    kit?.applySlimFinish?.(next, document.documentElement)
    const stage = kit?.getStage?.()
    if (stage?.lives) for (const l of stage.lives.values()) l.recolor?.()
    const on = podiumBuildId(build)
    for (const btn of buildButtons) btn.setAttribute('aria-pressed', String(btn.dataset.hwBuild === on))
  }
  for (const btn of buildButtons) {
    btn.onclick = () => {
      const preset = PODIUM_BUILDS.find((b) => b.id === btn.dataset.hwBuild)
      if (preset) wearBuild(saveHardwareBuild(preset.build) as HardwareBuild)
    }
  }
  // Another tab on this origin (the Studio, Audio Studio) changed the build: wear it here too.
  addEventListener('storage', (event) => { if (event.key === HARDWARE_BUILD_KEY) wearBuild(loadHardwareBuild()) })
  wearBuild(build)

  // ── Car: model, variants, paint, finish, lamps (CAR tab) ──
  const model = root.querySelector<HTMLSelectElement>('.model')
  const applyCarLamps = () => {
    void wb.action('setLamps', {
      head: lamps.checked ? 1.4 : 0,
      brake: brakes.checked ? 1 : 0,
      reverse: reverse.checked ? 1 : 0,
    })
  }
  const lamps = bindSlideSwitch($<HTMLButtonElement>('.lamps'), applyCarLamps)
  const brakes = bindSlideSwitch($<HTMLButtonElement>('.brakes'), applyCarLamps)
  const reverse = bindSlideSwitch($<HTMLButtonElement>('.reverse'), applyCarLamps)

  const finishes = new Map<string, { colour: string; finish: number | null; lamps: boolean; brakes: boolean; reverse: boolean }>()
  /** Makes every control describe `next`, the car now on the stage, and gives it back the paint and lamps it had. */
  const wear = (next: PodiumCar) => {
    finishes.set(record.car, { colour: picked.colour, finish: picked.finish, lamps: lamps.checked, brakes: brakes.checked, reverse: reverse.checked })
    Object.assign(record, { sculpted: undefined }, next)
    if (model) model.value = next.car
    syncBrand()
    badgeName.textContent = next.carName
    badgeTag.textContent = badgeTagText()
    badgeTag.setAttribute('aria-label', `Model ${badgeTagText()}`)
    $('header h1').textContent = next.carName
    document.title = `Car Podium · ${next.carName}`
    const restored = finishes.get(next.car)
    picked.set(restored ?? null)
    if (restored?.colour) sendPaint({ colour: hexToPaint(restored.colour) })
    if (restored && restored.finish !== null) sendPaint({ material: restored.finish })
    lamps.checked = restored?.lamps ?? false
    brakes.checked = restored?.brakes ?? false
    reverse.checked = restored?.reverse ?? false
    applyCarLamps()
    renderVariants()
    renderCameras()
    // A kart and a tram need different distances.
    if (!freeCamera.checked) camera.go(activeCamId)
    const url = new URL(location.href)
    url.searchParams.set('model', next.car)
    url.searchParams.delete('asset')
    url.searchParams.delete('variant')
    history.replaceState(history.state, '', url)
  }
  if (model) model.onchange = () => {
    const next = record.cars?.find((item) => item.car === model.value)
    if (!next || next.unavailable) return
    badgeName.textContent = `Loading ${next.carName}…`
    void choose(next.car).then((car) => {
      for (const option of model.options) option.disabled = !!record.cars?.find((item) => item.car === option.value)?.unavailable
      const shown = record.cars?.find((item) => item.car === car)
      if (shown) wear(shown)
    }).catch((err: unknown) => {
      console.warn(`podium: ${String(err)}`)
      badgeName.textContent = 'This car could not be drawn. Reload the podium.'
    })
  }

  const sendPaint = (patch: Record<string, unknown>) => { void wb.action('setPaint', patch).catch((err: unknown) => console.warn(`paint: ${String(err)}`)) }
  const picked = paintPicker(root, 'podium', (c) => {
    // RESET puts back the variant's own paint and finish (workbench-vehicle.ts setPaint `reset`).
    if (c.reset) { sendPaint({ reset: true }); return }
    // A sculpted car's own paint is in its textures, so a finish needs a colour to go on.
    if (!c.colour && c.finish != null && !picked.colour && wb.getSculptedDisplay?.()) {
      const colour = PAINT_FAMILIES[0].shades[0][1]
      picked.set({ colour, finish: c.finish })
      sendPaint({ colour: hexToPaint(colour) })
    }
    if (c.colour) sendPaint({ colour: hexToPaint(c.colour) })
    if (c.finish !== undefined) sendPaint({ material: c.finish })
  })

  const variantsSec = $<HTMLElement>('.variants-sec')
  const variants = $<HTMLDivElement>('.variants')
  const renderVariants = () => {
    const asset = wb.status().asset as { variant?: number; variants?: string[] } | null
    // A sculpted car has one set of textures; Paint & Finish colours it.
    const names = wb.getSculptedDisplay?.() ? [] : asset?.variants ?? []
    variantsSec.hidden = names.length === 0
    $<HTMLButtonElement>('.reverse').hidden = false
    if (variants.dataset.names !== names.join('|')) {
      variants.dataset.names = names.join('|')
      variants.classList.toggle('cols-2', names.length === 2)
      variants.innerHTML = names.map((n, i) => {
        const hue = trimHue(n)
        return `<label${hue ? ` style="--trim:${hue}"` : ''}><input type="radio" name="podium-variant" value="${i}">${esc(title(n))}<i class="led" aria-hidden="true"></i></label>`
      }).join('')
    }
    for (const input of variants.querySelectorAll('input')) input.checked = Number(input.value) === asset?.variant
  }
  variants.addEventListener('change', (e) => {
    picked.set(null)
    void wb.setVariant(Number((e.target as HTMLInputElement).value))
  })

  // ── Free camera & floating bottom camera rail (#podium-cams) ──
  const freeNote = $<HTMLElement>('.free-note')
  const freeCamera = bindSlideSwitch($<HTMLButtonElement>('.free-camera'), (on) => {
    camera.setFree(on)
    freeNote.hidden = !on
  })

  let activeCamId = 'three-quarter'
  const syncCameraActive = () => {
    const moreIds = new Set(MORE_CAMERAS.map(([id]) => id))
    for (const btn of camRail.querySelectorAll<HTMLButtonElement>('[data-camera]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.camera === activeCamId))
    }
    const moreBtn = camPrimaryBank.querySelector<HTMLButtonElement>('.cam-more')
    if (moreBtn) moreBtn.classList.toggle('is-on', moreIds.has(activeCamId))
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
      el.innerHTML = `<button type="button" role="switch" aria-checked="${String(enabled)}" class="vx-slide-toggle vx-hit-44 light-toggle"><span class="vx-slide-toggle-paddle"><span class="vx-led-pip"></span></span></button><input type="color"><span class="name"></span><output class="light-val"></output><span class="pod-fader"><span class="vx-fader"><span class="vx-fader-thumb"></span></span><input type="range" min="0" max="${max}" step="0.1"></span>`
      const toggleBtn = el.querySelector<HTMLButtonElement>('.light-toggle')!
      const [colour, range] = el.querySelectorAll('input')
      const out = el.querySelector<HTMLOutputElement>('.light-val')!
      const wrap = el.querySelector<HTMLElement>('.pod-fader')!
      toggleBtn.setAttribute('aria-label', `${label} on`)
      bindSlideSwitch(toggleBtn, (on) => { void wb.setLighting({ toggleLight: { id, enabled: on } }) })
      colour.value = linearRgbToHex([...color] as [number, number, number])
      colour.setAttribute('aria-label', `${label} colour`)
      range.value = String(intensity)
      range.setAttribute('aria-label', `${label} brightness`)
      out.textContent = intensity.toFixed(1)
      syncFaderVisual(wrap, range)
      el.querySelector('.name')!.textContent = label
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
    fader(sunFaders, 'Sun direction', 0, 360, 1, Math.round(light.sunAzimuthDeg), deg, (v) => { void wb.setLighting({ sunAzimuthDeg: v }) })
    fader(sunFaders, 'Sun height', -25, 85, 1, Math.round(light.sunElevationDeg), deg, (v) => { void wb.setLighting({ sunElevationDeg: v }) })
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
      if (spec) fader(lightKnobsBox, label, spec.min, spec.max, 0.01, knobs[key], (v) => v.toFixed(2), (v) => { void wb.patchKnobs({ [key]: v }) }, spec.defaultValue)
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
