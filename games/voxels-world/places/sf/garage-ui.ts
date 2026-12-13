// What a player sees of a garage (#711, #1334, #1379, garages.ts): the goal line while a car is to be delivered, the
// respray hardware in the bay, and the city-wide tip. The respray is a machined rail docked on the right of a wide
// picture, with the bay's badge and its Tab and V keys top-left; on an upright phone it is a deck under a recessed
// window on the bay, half the screen each, and a drag on the window turns the eye round the car. Its paint module is
// the shared selector's bay variant (paint.ts), and the card, the badge and the window wear the #1351 hardware build
// saved on this origin. Kit rules (DESIGN.md, game-ux): one primary Vermilion action, keyboard/touch/gamepad parity,
// no low-contrast labels, safe-area fit. Headless checks: test/garage-craft.mjs.
import { actions } from '../../../../engine/page/actions.ts'
import { getActiveAppHsm } from '../../../../engine/runtime/app-hsm.ts'
import { brandForVehicle, setBrandMark } from '../../../../engine/page/brands.ts'
import type { Making } from '../../../../engine/page/living.ts'
import { paintBayCss, paintPicker, paintPickerCss, paintPickerHtml, type Respray } from '../../../../engine/page/paint.ts'
import { BAY_ANGLES, GARAGES, type Phase } from './garages.ts'
import { HARDWARE_BUILD_EVENT, HARDWARE_BUILD_KEY, applyHardwareBuild, loadHardwareBuild } from '../../../../engine/kit/src/core/hardware-theme.js'

export const GARAGE_STYLE = /* css */ `
#garage-card {
  --g-head: 46px;
  --g-tab: clamp(40px, 6dvh, 64px);
  --g-readout: clamp(34px, 4.8dvh, 48px);
  --g-chip: clamp(34px, 5.2dvh, 52px);
  --g-finish: clamp(48px, 12dvh, 128px);
  --g-key: clamp(52px, 9.8dvh, 100px);
  --g-gap: clamp(8px, 2.1dvh, 25px);
  position: fixed;
  z-index: 8;
  top: env(safe-area-inset-top, 0px);
  right: env(safe-area-inset-right, 0px);
  bottom: env(safe-area-inset-bottom, 0px);
  inline-size: clamp(360px, 28vw, 400px);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: var(--g-gap);
  padding: 22px 22px 20px;
  overflow-y: auto;
  overflow-x: clip;
  overscroll-behavior: contain;
  pointer-events: auto;
  clip-path: none;
  border-radius: 16px 0 0 16px;
  background: var(--vx-craft-plate, linear-gradient(180deg, #2b2b30 0%, #222226 12%, #232327 100%)), #1c1c20;
  color: var(--vx-craft-ink, #f4f1ea);
  font: 400 13px/1.35 var(--vx-font, system-ui, sans-serif);
  box-shadow:
    inset 1px 0 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.16)),
    inset 0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.16)),
    inset 0 -2px 0 rgb(0 0 0 / 0.6),
    -10px 0 30px rgb(0 0 0 / 0.5);
}
#garage-card[data-handoff] {
  top: auto;
  bottom: calc(env(safe-area-inset-bottom, 0px) + 16px);
  right: calc(env(safe-area-inset-right, 0px) + 16px);
  left: auto;
  inline-size: min(342px, calc(100vw - 32px));
  block-size: auto;
  max-block-size: 48dvh;
  border-radius: 13px;
  padding: 16px 20px;
}
#garage-card *, #garage-card *::before, #garage-card *::after { box-sizing: border-box; }
#garage-card > * { flex: none; }
#garage-card[hidden], #garage-badge[hidden], #garage-bay[hidden] { display: none !important; }
#garage-card > .vx-bolt { position: absolute; inline-size: 9px; block-size: 9px; background: var(--vx-craft-metal, var(--vx-hw-trim, #6b7076)); }
#garage-card > .vx-bolt.tl { top: 7px; left: 7px; }
#garage-card > .vx-bolt.tr { top: 7px; right: 7px; }
#garage-card > .vx-bolt.bl { bottom: 7px; left: 7px; }
#garage-card > .vx-bolt.br { bottom: 7px; right: 7px; }
#garage-card header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-content: center;
  align-items: center;
  column-gap: 12px;
  min-block-size: var(--g-head);
}
#garage-card h2 {
  grid-column: 1;
  margin: 0;
  font: 650 21px/1.1 var(--vx-font, system-ui, sans-serif);
  letter-spacing: 0.01em;
  text-transform: uppercase;
  color: var(--vx-craft-ink, #f4f1ea);
}
#garage-card .garage-car {
  grid-column: 1;
  display: flex; align-items: center; gap: 6px;
  margin: 4px 0 0; font-weight: 600; overflow-wrap: anywhere;
}
#garage-card .garage-car[hidden] { display: none; }
#garage-card .where {
  grid-column: 1;
  margin: 2px 0 0;
  font: 500 13px/1.2 var(--vx-font, system-ui, sans-serif);
  color: color-mix(in srgb, var(--vx-craft-ink, #f4f1ea) 70%, transparent);
}
#garage-card .garage-pinhole {
  grid-column: 2;
  grid-row: 1 / span 2;
  inline-size: 9px;
  block-size: 9px;
  justify-self: end;
  margin-inline-end: 6px;
  border-radius: 50%;
  background: radial-gradient(circle at 38% 34%, #d9ffe8 0 15%, #36d977 55%, #14803f 100%);
  box-shadow: 0 0 0 3px #0b0c0e, 0 0 0 4px rgb(255 255 255 / 0.12), 0 0 11px 4px rgb(54 217 119 / 0.45);
}
#garage-card hr.vx-groove {
  inline-size: 100%;
  block-size: 2px;
  margin: 0;
  border: 0;
  background: rgb(0 0 0 / 0.55);
  box-shadow: 0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.16));
}
#garage-card .garage-status {
  display: grid;
  gap: 9px;
  margin-block: auto;
  padding: 14px;
  border-radius: 9px;
  background: #0b0c0f;
  color: #f4f1ea;
  box-shadow: inset 0 3px 6px rgb(0 0 0 / 0.85), 0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.14));
}
#garage-card .garage-status[hidden] { display: none !important; }
#garage-card .line { margin: 0; font: 600 13px/1.35 var(--vx-font, system-ui, sans-serif); }
#garage-card .note { margin: 0; font-size: 12px; line-height: 1.35; color: #c4c1ba; }
#garage-card .bar {
  block-size: 7px;
  border-radius: 3px;
  background: #1d1f24;
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.85) inset;
  overflow: hidden;
}
#garage-card .bar > i {
  display: block;
  block-size: 100%;
  inline-size: 0;
  background: var(--vx-craft-light, var(--vx-vermilion, #ff4726));
  box-shadow: 0 0 8px var(--vx-craft-light, var(--vx-vermilion, #ff4726));
}
#garage-card .paint-box { display: grid; flex: 1 0 auto; }
#garage-card .paint-bay { align-content: space-between; }
#garage-card :is(.paint-bay, .keys) { --_c: 0px; }
#garage-card .paint-bay .paint-swatch { border-radius: 6px; }
#garage-card .paint-box[hidden],
#garage-card .work[hidden],
#garage-card .keys[hidden] { display: none !important; }
${paintPickerCss('#garage-card')}
${paintBayCss('#garage-card')}
#garage-card .keys {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-block-start: auto;
}
#garage-card .key-well {
  display: grid;
  padding: 3px;
  border-radius: 9px;
  background: #0a0b0d;
  box-shadow: inset 0 3px 7px #000, 0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.14));
}
#garage-card .keys button {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  inline-size: 100%;
  min-inline-size: 0;
  block-size: var(--g-key);
  min-block-size: 0;
  margin: 0;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  clip-path: none;
  background: var(--vx-craft-cap, linear-gradient(#37373c, #28282c 40%, #1e1e22));
  color: var(--vx-craft-cap-ink, #f4f1ea);
  font: 500 17px/1.1 var(--vx-font, system-ui, sans-serif);
  letter-spacing: 0.01em;
  text-transform: none;
  cursor: pointer;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.2), inset 0 -5px 0 rgb(0 0 0 / 0.3), 0 2px 3px rgb(0 0 0 / 0.7);
  transition: transform 110ms var(--vx-ease-out, ease-out);
}
#garage-card .keys button.spray {
  background: var(--vx-craft-primary, linear-gradient(#ff7d5c, #ff4726 48%, #e2381a));
  color: var(--vx-craft-primary-ink, #fff6ee);
}
#garage-card[data-vx-keycap-material="sculpted-pbt"] .keys button.spray { color: #fff6ee; text-shadow: 0 1px 2px rgb(110 22 4 / 0.65); }
#garage-card .keys button:active:not(:disabled) { transform: translateY(2px); }
#garage-card .keys button:focus-visible { outline: 2px solid var(--vx-craft-ink, #f4f1ea); outline-offset: 3px; }
#garage-card .keys button:disabled { opacity: 0.72; cursor: default; }
#garage-card kbd.legend {
  position: absolute;
  top: 6px;
  left: 9px;
  padding: 0;
  border: 0;
  background: none;
  box-shadow: none;
  font: 600 11px/1 var(--vx-font, system-ui, sans-serif);
  color: color-mix(in srgb, var(--vx-craft-cap-ink, #f4f1ea) 65%, transparent);
  text-shadow: 0 -1px 0 rgb(0 0 0 / 0.5), 0 1px 0 rgb(255 255 255 / 0.1);
  pointer-events: none;
}
#garage-card .keys button.spray kbd.legend { color: rgb(244 236 222 / 0.65); }
#garage-card[data-vx-enclosure$="-poly"] {
  background: var(--vx-craft-plate, #1c1c20);
  backdrop-filter: blur(18px) saturate(1.45) brightness(0.92);
  -webkit-backdrop-filter: blur(18px) saturate(1.45) brightness(0.92);
}
#garage-badge {
  position: fixed;
  z-index: 8;
  left: max(20px, env(safe-area-inset-left, 0px));
  top: max(20px, env(safe-area-inset-top, 0px));
  display: grid;
  justify-items: start;
  gap: 9px;
  max-inline-size: min(440px, 48vw);
  pointer-events: none;
  color: #f4f1ea;
  font: 600 11.5px/1.2 var(--vx-font, system-ui, sans-serif);
}
#garage-badge .gb-plate {
  display: grid;
  gap: 3px;
  padding: 9px 15px;
  grid-template-columns: 26px 1fr;
  column-gap: 10px;
  margin-block-end: 3px;
  border-radius: 8px;
  background: var(--vx-craft-plate, #222226), #1c1c20;
  color: var(--vx-craft-ink, #f4f1ea);
  box-shadow: inset 0 1px 0 var(--vx-craft-bevel, rgb(255 255 255 / 0.16)), 0 0 0 1px rgb(0 0 0 / 0.55), 0 8px 20px rgb(0 0 0 / 0.4);
}
#garage-badge .gb-plate svg { grid-row: 1 / span 2; align-self: center; }
#garage-badge .gb-title { font: 600 14px/1.2 var(--vx-font, system-ui, sans-serif); text-transform: uppercase; }
#garage-badge .gb-angle { letter-spacing: 0.09em; text-transform: uppercase; opacity: 0.75; }
#garage-badge .gb-hint {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  min-block-size: 28px;
  padding: 2px 4px;
  border: 0;
  background: none;
  color: #f4f1ea;
  font: inherit;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  text-shadow: 0 1px 3px #000, 0 0 8px rgb(0 0 0 / 0.7);
  pointer-events: auto;
  cursor: pointer;
}
#garage-badge .gb-hint[hidden] { display: none !important; }
#garage-badge .gb-hint:focus-visible { outline: 2px solid #f4f1ea; outline-offset: 2px; }
#garage-badge kbd {
  min-inline-size: 30px;
  padding: 5px 7px;
  border-radius: 4px;
  background: var(--vx-craft-cap, linear-gradient(#414147, #28282c 40%, #1e1e22));
  color: var(--vx-craft-cap-ink, #fff);
  font: 700 11px/1 var(--vx-mono, ui-monospace, monospace);
  text-align: center;
  text-shadow: none;
  box-shadow: inset 0 1px #ffffff55, inset 0 -1px #0005, 0 3px var(--vx-craft-skirt, #101014), 0 4px 4px #0008;
}
#garage-bay {
  --g-frame: #232327;
  position: fixed;
  z-index: 7;
  display: none;
  left: 8px;
  right: 8px;
  top: max(8px, env(safe-area-inset-top, 0px));
  border-radius: 16px;
  pointer-events: auto;
  touch-action: none;
  box-shadow: 0 0 0 2px #0a0b0d, 0 0 0 100vmax var(--g-frame), inset 0 3px 12px rgb(0 0 0 / 0.5);
}
#garage-bay[data-vx-enclosure="smoke-poly"] { --g-frame: #1d2631; }
#garage-bay[data-vx-enclosure="walnut-bronze"] { --g-frame: #33281f; }
#garage-bay[data-vx-enclosure="forged-carbon"] { --g-frame: #1c1e21; }
#garage-bay[data-vx-enclosure="glazed-ceramic"] { --g-frame: #e4e1d7; }
#garage-bay[data-vx-enclosure="jade-poly"] { --g-frame: #10332f; }
#garage-bay[data-vx-enclosure="purple-poly"] { --g-frame: #2d1f44; }
#garage-bay i { position: absolute; inline-size: 16px; block-size: 16px; border: 0 solid rgb(255 255 255 / 0.75); pointer-events: none; }
#garage-bay i.tl { top: 11px; left: 11px; border-top-width: 2px; border-left-width: 2px; }
#garage-bay i.tr { top: 11px; right: 11px; border-top-width: 2px; border-right-width: 2px; }
#garage-bay i.bl { bottom: 11px; left: 11px; border-bottom-width: 2px; border-left-width: 2px; }
#garage-bay i.br { bottom: 11px; right: 11px; border-bottom-width: 2px; border-right-width: 2px; }
html.garage-work :is([data-panel="drive-hud"], [data-panel="stunts"], #card, [data-panel="phone-trigger"], [data-panel="radio-trigger"], [data-panel="phone-toast"], #where, #minimap, #realm, [data-panel="living"]) {
  opacity: 0 !important;
  pointer-events: none !important;
}
@media (min-width: 641px) {
  #garage-card .paint-bay .paint-lbl { font-weight: 550; }
  #garage-card .paint-bay .paint-family { font-size: 10px; font-weight: 550; }
  #garage-card .paint-bay .finishes > label { font-size: 15px; font-weight: 500; border-radius: 10px; }
  #garage-card.collapsed { display: none !important; }
}
@media (max-width: 640px), (pointer: coarse) and (orientation: portrait) {
  #garage-card {
    --g-head: clamp(30px, 4.1dvh, 36px);
    --g-tab: clamp(30px, 4.3dvh, 40px);
    --g-readout: clamp(24px, 3.3dvh, 32px);
    --g-chip: clamp(30px, 4.3dvh, 46px);
    --g-finish: clamp(30px, 4.1dvh, 46px);
    --g-key: clamp(38px, 5.2dvh, 54px);
    --g-gap: clamp(4px, 0.7dvh, 9px);
    top: 50dvh;
    left: 0;
    right: 0;
    bottom: 0;
    inline-size: auto;
    border-radius: 16px 16px 0 0;
    padding-top: 8px;
    padding-left: max(14px, env(safe-area-inset-left, 0px));
    padding-right: max(14px, env(safe-area-inset-right, 0px));
    padding-bottom: max(8px, env(safe-area-inset-bottom, 0px));
  }
  #garage-card header { block-size: var(--g-head); padding-inline: 6px; }
  #garage-card .garage-car { grid-column: 2; grid-row: 1 / span 2; margin: 0 30px 0 0; }
  #garage-card .garage-car span { display: none; }
  #garage-card h2 { font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #garage-card .where { margin: 0; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #garage-card .paint-box .paint-head, #garage-card .paint-box .paint-finish-lbl { display: none; }
  #garage-bay { bottom: calc(50dvh + 8px); }
  /* The outer matte belongs to the upper viewport only. The GPU draws
     the lower deck directly on the scene underneath this DOM layer. */
  #garage-bay:not([hidden]) { display: block; clip-path: inset(-100vmax -100vmax -8px); }
}
@media (max-height: 480px) and (orientation: landscape) {
  #garage-card {
    --g-head: 32px;
    --g-tab: 30px;
    --g-readout: 26px;
    --g-chip: 30px;
    --g-finish: 30px;
    --g-key: 38px;
    --g-gap: 5px;
    top: env(safe-area-inset-top, 0px);
    right: env(safe-area-inset-right, 0px);
    bottom: env(safe-area-inset-bottom, 0px);
    left: auto;
    inline-size: min(320px, 50vw);
    border-radius: 16px 0 0 16px;
    padding: 8px 12px;
  }
  #garage-bay:not([hidden]) { display: none; }
  #garage-card h2 { font-size: 14px; }
  #garage-card .garage-car { grid-column: 2; grid-row: 1 / span 2; margin: 0 30px 0 0; }
  #garage-card .garage-car span { display: none; }
  #garage-card .where { margin: 0; font-size: 11px; }
  #garage-card .paint-box .paint-head, #garage-card .paint-box .paint-finish-lbl { display: none; }
}
@media (pointer: coarse), (max-width: 640px) {
  #garage-card kbd.legend, #garage-badge { display: none !important; }
}
#garage-goal {
  position: fixed;
  z-index: 7;
  left: 50%;
  top: max(14px, calc(env(safe-area-inset-top, 0px) + 10px));
  transform: translateX(-50%);
  max-inline-size: calc(100vw - 32px);
  box-sizing: border-box;
  padding: 7px 16px 8px;
  text-align: center;
  pointer-events: none;
  color: var(--vx-hw-ink, #f4f7fa);
}
#garage-goal[hidden] { display: none !important; }
#garage-goal b { display: block; font: 800 12.5px/1.2 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.14em; text-transform: uppercase; color: var(--vx-hw-accent-ink, #ff6a2e); }
#garage-goal span { display: block; font: 600 11.5px/1.3 var(--vx-font, system-ui, sans-serif); color: var(--vx-hw-ink, #eef2f6); }
/* (On a phone held upright, under the car's two rows of keys along the top, as the tip is.) */
@media (pointer: coarse) and (orientation: portrait) { #garage-goal { top: calc(env(safe-area-inset-top, 0px) + 192px); } }
html.garage-work #garage-goal, html.arriving #garage-goal { display: none; }
#garage-tip {
  position: fixed;
  z-index: 8;
  left: 50%;
  top: max(16px, calc(env(safe-area-inset-top, 0px) + 12px));
  transform: translateX(-50%);
  inline-size: min(440px, calc(100vw - 32px));
  box-sizing: border-box;
  display: grid;
  gap: 10px;
  padding: 14px 18px;
  color: var(--vx-hw-ink, #eef2f6);
  font: 400 13.5px/1.4 var(--vx-font, system-ui, sans-serif);
  pointer-events: auto;
}
#garage-tip[hidden] { display: none !important; }
#garage-tip p { margin: 0; }
#garage-tip b { font-weight: 700; color: var(--vx-hw-ink, #f4f7fa); }
#garage-tip .keys { display: flex; gap: 8px; margin-block-start: 4px; }
#garage-tip .keys > button { flex: 1; min-block-size: 42px; justify-content: center; }
/* (Over the sky, clear of the car seen from behind: under the minimap and the keys along the top of a phone held upright.) */
@media (pointer: coarse) and (orientation: portrait) { #garage-tip { top: calc(env(safe-area-inset-top, 0px) + 196px); } }
@media (prefers-reduced-transparency: reduce) {
  #garage-card[data-vx-enclosure$="-poly"], #garage-goal, #garage-tip {
    background: var(--vx-hw-glass, #181c22);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  #garage-card[data-vx-enclosure$="-poly"] { background: var(--vx-craft-plate, #1c1c20), #1c1c20; }
}
html[data-vx-solid="1"] :is(#garage-goal, #garage-tip) {
  background: var(--vx-hw-glass, #181c22);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
html[data-vx-solid="1"] #garage-card[data-vx-enclosure$="-poly"] {
  background: var(--vx-craft-plate, #1c1c20), #1c1c20;
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
@media (prefers-contrast: more) {
  #garage-card { box-shadow: 0 0 0 1.5px var(--vx-craft-ink, #f4f1ea) inset; }
  #garage-card .where, #garage-card .note { color: inherit; }
}
@media (prefers-reduced-motion: reduce) {
  #garage-card .keys button { transition-duration: 0.001ms; }
}
`

/** The respray hardware: the shop's name over a milled groove, the work's progress, the paint deck, and the two keys. */
export const GARAGE_CARD_HTML = /* html */ `
    <i class="vx-bolt tl" aria-hidden="true"></i>
    <i class="vx-bolt tr" aria-hidden="true"></i>
    <i class="vx-bolt bl" aria-hidden="true"></i>
    <i class="vx-bolt br" aria-hidden="true"></i>
    <header>
      <h2></h2>
      <p class="where"></p>
      <p class="garage-car" hidden><img class="car-brand-mark" alt="" width="18" height="18" hidden><span></span></p>
      <span class="garage-pinhole" aria-hidden="true"></span>
    </header>
    <hr class="vx-groove" aria-hidden="true">
    <div class="garage-status">
      <p class="line"></p>
      <div class="work"><div class="bar"><i></i></div></div>
      <p class="note"></p>
    </div>
    <div class="paint-box" hidden>${paintPickerHtml({ name: 'garage', swatches: true, bay: true, gpu: true })}</div>
    <div class="keys" hidden>
      <div class="key-well" data-vx-hw="cavity"><button class="vx-hw-key spray" type="button" data-vx-kind="main"><kbd class="legend">Enter</kbd><span>Spray</span></button></div>
      <div class="key-well" data-vx-hw="cavity"><button class="vx-hw-key out" type="button"><kbd class="legend">Esc</kbd><span>Drive out</span></button></div>
    </div>`

/** Top-left of a wide picture: the bay and its camera angle, and the two keys that are not on the card. */
export const GARAGE_BADGE_HTML = /* html */ `
    <div class="gb-plate">
      <svg width="26" height="28" viewBox="0 0 26 28" fill="currentColor" aria-hidden="true">
        <path d="m13 1 11 6-4 2-11-6zm-6 3 11 6-5 3L2 7zM1 9l11 6v12L1 21zm13 6 5-3v4l2-1v-4l4-2v12l-11 6z"/>
      </svg><b class="gb-title"></b><span class="gb-angle" aria-live="polite">Camera angle</span></div>
    <button class="gb-hint" type="button" data-act="console" aria-pressed="true"><kbd class="vx-craft-kbd">Tab</kbd><span>Toggle console</span></button>
    <button class="gb-hint" type="button" data-act="camera"><kbd class="vx-craft-kbd gb-cam-key">V</kbd><span>Camera</span></button>`

/** The line under the shop's name: its street, if the places data has one, and what is done here. */
export const garageSubtitle = (street: string): string => [street, 'Respray'].filter(Boolean).join(' · ')

export type GarageKey = 'camera' | 'finish' | 'console' | 'back' | 'open' | 'arrow' | 'enter' | null

/**
 * What a key does while the card is up. The camera turns at any step of the work; the rest are the respray's: Esc
 * drives out, Tab puts the console away and back (Shift+Tab walks its controls backwards, arrows walk them any way),
 * Enter sprays or presses the focused key. With the console away, Enter and the arrows bring it back first.
 */
export function garageKeyAction(e: { key: string; code: string; shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }, phase: Phase, collapsed: boolean): GarageKey {
  if (e.ctrlKey || e.altKey || e.metaKey || phase === 'idle' || phase === 'leaving') return null
  if (actions.matches('cameraView', e.code)) return 'camera'
  if (phase !== 'paint') return null
  if (e.key === 'Escape') return 'finish'
  if (e.key === 'Tab') return e.shiftKey ? 'back' : 'console'
  const arrow = e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown'
  if (collapsed) return arrow || e.key === 'Enter' ? 'open' : null
  return arrow ? 'arrow' : e.key === 'Enter' ? 'enter' : null
}

/** How far a drag across the bay's window turns the eye (radians a CSS pixel). */
const DRAG_TURN = -0.007

/** The wrench a garage's pin and the tip show. */
export const WRENCH_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M21.7 6.3a5.5 5.5 0 0 1-7.4 6.9L7 20.5a2.1 2.1 0 0 1-3-3l7.3-7.3a5.5 5.5 0 0 1 6.9-7.4l-3.3 3.3.5 2.5 2.5.5z"/></svg>'

export interface GarageUiNeeds {
  /** A paint is picked (live bay preview), or null for the car's own. */
  pick(paint: Respray | null): void
  spray(): void
  finish(): void
  /** Goes to the next of the bay's camera angles (garages.ts `BAY_ANGLES`) and names it. */
  camera(): string
  /** Turns the eye round the car, as a drag on the bay's window does (radians). */
  orbit(radians: number): void
}

export interface GarageUi {
  /** The goal line (null hides it). */
  goal(g: { title: string; sub: string } | null): void
  /** The card for a step of the work at this garage (null closes it); `delivered` says it is the K3's delivery. */
  show(phase: Phase, at: { name: string; street: string } | null, through: number, o?: { delivered?: boolean; mack?: boolean; driverNote?: string; paint?: Respray | null; vehicle?: Pick<Making, 'name' | 'modelId'> | null }): void
  /** The tip that garages across the city do this too, with a way to see them on the map. */
  tip(seeMap: () => void): void
  readonly tipShown: boolean
  destroy(): void
}

export function garageUi(n: GarageUiNeeds, doc: Document = document): GarageUi {
  const style = doc.createElement('style')
  style.textContent = GARAGE_STYLE
  doc.head.append(style)
  const card = doc.createElement('aside')
  card.id = 'garage-card'
  card.className = 'vx-machined'
  card.setAttribute('data-vx-gpu-ready', '')
  card.hidden = true
  card.setAttribute('aria-live', 'polite')
  card.innerHTML = GARAGE_CARD_HTML
  const badge = doc.createElement('div')
  badge.id = 'garage-badge'
  badge.hidden = true
  badge.innerHTML = GARAGE_BADGE_HTML
  const bayEl = doc.createElement('div')
  bayEl.id = 'garage-bay'
  bayEl.hidden = true
  bayEl.setAttribute('aria-hidden', 'true')
  bayEl.innerHTML = '<i class="tl"></i><i class="tr"></i><i class="bl"></i><i class="br"></i>'
  const goalEl = doc.createElement('div')
  goalEl.id = 'garage-goal'
  goalEl.className = 'vx-machined sm'
  goalEl.hidden = true
  goalEl.setAttribute('role', 'status')
  goalEl.innerHTML = '<b></b><span></span>'
  const tipEl = doc.createElement('aside')
  tipEl.id = 'garage-tip'
  tipEl.className = 'vx-machined'
  tipEl.hidden = true
  tipEl.setAttribute('role', 'dialog')
  tipEl.setAttribute('aria-label', 'Garages')
  tipEl.innerHTML = `<i class="vx-bolt tl" aria-hidden="true"></i><i class="vx-bolt tr" aria-hidden="true"></i><i class="vx-bolt bl" aria-hidden="true"></i><i class="vx-bolt br" aria-hidden="true"></i>
    <p><b>Garages fix and paint your car.</b> There are mechanics all over the city: look for the wrench on the map, drive in, and they'll mend it and spray it any colour you like.</p>
    <div class="keys"><button class="vx-hw-key see" type="button">Show on map</button><button class="vx-hw-key ok" type="button" data-vx-kind="main">Got it</button></div>`
  doc.body.append(bayEl, card, badge, goalEl, tipEl)
  // The #1351 hardware build: read again on every visit, and as another tab changes it.
  const surfaces = [card, badge, bayEl]
  for (const el of surfaces) el.setAttribute('data-vx-surface', 'hardware')
  const wearBuild = () => {
    const build = loadHardwareBuild()
    for (const el of surfaces) applyHardwareBuild(el, build)
  }
  const onStorage = (event: StorageEvent) => { if (event.key === HARDWARE_BUILD_KEY) wearBuild() }
  doc.defaultView?.addEventListener('storage', onStorage)
  doc.defaultView?.addEventListener(HARDWARE_BUILD_EVENT, wearBuild)
  const $ = <T extends Element>(sel: string) => card.querySelector(sel) as T
  const h2 = $<HTMLHeadingElement>('h2'), where = $<HTMLParagraphElement>('.where')
  const lamp = $<HTMLElement>('.garage-pinhole')
  lamp.dataset.vxHw = 'pinhole-led'
  lamp.dataset.vxColor = '#36d977'
  lamp.dataset.vxLed = 'on'
  const car = $<HTMLParagraphElement>('.garage-car'), carIcon = $<HTMLImageElement>('.garage-car img')
  const carName = $<HTMLSpanElement>('.garage-car span')
  const statusBox = $<HTMLDivElement>('.garage-status'), line = $<HTMLParagraphElement>('.line'), note = $<HTMLParagraphElement>('.note')
  const work = $<HTMLDivElement>('.work'), bar = $<HTMLElement>('.bar > i')
  const paintBox = $<HTMLDivElement>('.paint-box'), keys = $<HTMLDivElement>('.keys')
  const badgeTitle = badge.querySelector('.gb-title') as HTMLElement, badgeAngle = badge.querySelector('.gb-angle') as HTMLElement
  const consoleHint = badge.querySelector('[data-act="console"]') as HTMLButtonElement, cameraHint = badge.querySelector('[data-act="camera"]') as HTMLButtonElement
  const cameraKey = badge.querySelector('.gb-cam-key') as HTMLElement
  const showAngle = (name: string) => { badgeAngle.textContent = `Camera angle · ${name}` }
  const sprayKey = $<HTMLButtonElement>('.spray'), outKey = $<HTMLButtonElement>('.out')
  const picker = paintPicker(paintBox, 'garage', () => n.pick(picker.colour || picker.finish !== null ? { colour: picker.colour, finish: picker.finish } : null))
  sprayKey.onclick = () => n.spray()
  outKey.onclick = () => n.finish()
  let phaseNow: Phase = 'idle', tipShown = false, collapsed = false
  const controlsInCard = (): HTMLElement[] =>
    [...card.querySelectorAll<HTMLElement>('input, button')].filter((el) =>
      !el.closest('[hidden]') && !(el as HTMLButtonElement | HTMLInputElement).disabled)
  const tabStopsInCard = (): HTMLElement[] => {
    const seenGroups = new Set<string>()
    const out: HTMLElement[] = []
    for (const el of controlsInCard()) {
      if (el instanceof HTMLInputElement && el.type === 'radio' && el.name) {
        if (seenGroups.has(el.name)) continue
        seenGroups.add(el.name)
        const group = controlsInCard().filter((c): c is HTMLInputElement => c instanceof HTMLInputElement && c.type === 'radio' && c.name === el.name)
        out.push(group.find((c) => c.checked) ?? group[0])
      } else {
        out.push(el)
      }
    }
    return out
  }
  const arrowMove = (key: string): HTMLElement | null => {
    const items = controlsInCard()
    if (!items.length) return null
    const cur = doc.activeElement instanceof HTMLElement && card.contains(doc.activeElement) ? doc.activeElement : null
    if (!cur) return items[0]
    const r = cur.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) {
      const idx = items.indexOf(cur)
      const delta = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
      return items[(Math.max(0, idx) + delta + items.length) % items.length]
    }
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2
    const pts = items.filter((el) => el !== cur).map((el) => {
      const br = el.getBoundingClientRect()
      return { el, x: br.left + br.width / 2, y: br.top + br.height / 2, h: br.height }
    })
    const rowTol = Math.max(10, r.height * 0.6)
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const dir = key === 'ArrowRight' ? 1 : -1
      const sameRow = pts.filter((p) => Math.abs(p.y - cy) <= Math.max(rowTol, p.h * 0.6) && (p.x - cx) * dir > 2)
        .sort((a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx))
      if (sameRow.length) return sameRow[0].el
      const idx = items.indexOf(cur)
      return items[(idx + dir + items.length) % items.length]
    }
    const dirY = key === 'ArrowDown' ? 1 : -1
    const inDir = pts.filter((p) => (p.y - cy) * dirY > rowTol * 0.5)
    if (!inDir.length) return dirY > 0 ? items[0] : items[items.length - 1]
    const minRowY = Math.min(...inDir.map((p) => Math.abs(p.y - cy)))
    return inDir
      .filter((p) => Math.abs(p.y - cy) <= minRowY + rowTol)
      .sort((a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx))[0].el
  }
  const focusPaint = () => {
    const first = card.querySelector<HTMLElement>('.paint-swatch input:checked') ?? controlsInCard()[0]
    first?.focus()
  }
  /** Puts the console away to look at the car, or back (a wide picture only: a phone's deck stays). */
  const setCollapsed = (on: boolean) => {
    collapsed = on
    card.classList.toggle('collapsed', on)
    consoleHint.setAttribute('aria-pressed', String(!on))
    if (!on && !paintBox.hidden) focusPaint()
    else if (doc.activeElement instanceof HTMLElement && card.contains(doc.activeElement)) doc.activeElement.blur()
  }
  const turnCamera = () => showAngle(n.camera())
  // (Blurred after a click, so the next Enter is the card's and not the badge key's again.)
  consoleHint.onclick = () => { consoleHint.blur(); setCollapsed(!collapsed) }
  cameraHint.onclick = () => { cameraHint.blur(); turnCamera() }
  let dragX: number | null = null
  bayEl.addEventListener('pointerdown', (e) => { dragX = e.clientX; bayEl.setPointerCapture?.(e.pointerId) })
  bayEl.addEventListener('pointermove', (e) => {
    if (dragX === null) return
    n.orbit((e.clientX - dragX) * DRAG_TURN)
    dragX = e.clientX
  })
  const dragEnd = () => { dragX = null }
  bayEl.addEventListener('pointerup', dragEnd)
  bayEl.addEventListener('pointercancel', dragEnd)
  // Keys while the card is up (`garageKeyAction`).
  // Yield whenever another overlay/dialog (radio picker, settings, HUD choice, ask bar) is active or holds focus (#930).
  const onKey = (e: KeyboardEvent) => {
    if (card.hidden || e.repeat) return
    const action = garageKeyAction(e, phaseNow, collapsed)
    if (!action) return
    if (doc.querySelector('dialog[open], [data-pad-menu]:not(#garage-card):not([hidden]), #realm-sky:not([hidden])')) return
    const target = e.target instanceof HTMLElement ? e.target : null
    const active = doc.activeElement instanceof HTMLElement ? doc.activeElement : null
    const own = (el: HTMLElement) => card.contains(el) || badge.contains(el)
    if ((target && target !== doc.body && !own(target)) || (active && active !== doc.body && !own(active))) {
      if ((active ?? target)?.closest('dialog, [role="dialog"], [data-pad-menu], form, input, textarea, select, button')) return
      if (e.key !== 'Escape' && e.key !== 'Enter') return
    }
    const curInCard = active && own(active) ? active : null
    if (action === 'back') {
      const stops = tabStopsInCard()
      if (!stops.length) return
      const curStop = curInCard instanceof HTMLInputElement && curInCard.type === 'radio' && curInCard.name
        ? stops.find((s) => s instanceof HTMLInputElement && s.name === curInCard.name) ?? curInCard
        : curInCard
      const idx = curStop ? stops.indexOf(curStop) : -1
      e.preventDefault(); e.stopPropagation()
      stops[idx <= 0 ? stops.length - 1 : idx - 1].focus()
      return
    }
    if (action === 'enter') {
      // A focused key (family, more, the stock reset, Drive out, Spray) does its own job; anywhere else Enter sprays.
      if (curInCard instanceof HTMLButtonElement) {
        e.preventDefault(); e.stopPropagation(); curInCard.click(); return
      }
      e.preventDefault(); e.stopPropagation(); n.spray()
      return
    }
    e.preventDefault(); e.stopPropagation()
    if (action === 'finish') n.finish()
    else if (action === 'camera') turnCamera()
    else if (action === 'console') setCollapsed(!collapsed)
    else if (action === 'open') setCollapsed(false)
    else {
      const next = arrowMove(e.key)
      if (!next) return
      next.focus()
      // Only auto-select a radio option when stepping within that same radio group so crossing from
      // colour controls into finishes does not silently alter the current paint finish (#930).
      if (curInCard instanceof HTMLInputElement && curInCard.type === 'radio' && next instanceof HTMLInputElement && next.type === 'radio' && curInCard.name === next.name && !next.checked) {
        next.click()
      }
    }
  }
  doc.addEventListener('keydown', onKey, true)
  const LINES: Partial<Record<Phase, [string, string]>> = {
    arriving: ['', 'Pull in. The mechanic’s coming over.'],
    repair: ['Fixing it up', 'Dents out, glass in, wheels true.'],
    paint: ['Respray', 'Pick a colour and a finish, then spray.'],
    spraying: ['Spraying…', 'Fresh coat going on.'],
    finishing: ['Bringing it round', 'Facing the street, ready to go.'],
  }
  return {
    get tipShown() { return tipShown },
    goal(g) {
      goalEl.hidden = !g
      if (!g) return
      goalEl.querySelector('b')!.textContent = g.title
      goalEl.querySelector('span')!.textContent = g.sub
    },
    show(phase, at, through, o = {}) {
      const opening = phaseNow !== phase
      phaseNow = phase
      card.dataset.phase = phase
      const shown = phase !== 'idle' && phase !== 'leaving' && !!at
      const entering = shown && card.hidden
      doc.documentElement.classList.toggle('garage-work', shown)
      const handoff = !!o.mack && phase !== 'paint'
      card.toggleAttribute('data-handoff', handoff)
      card.hidden = !shown
      badge.hidden = bayEl.hidden = !shown || handoff
      if (entering) {
        wearBuild()
        setCollapsed(false)
        showAngle(BAY_ANGLES[0].name)
        cameraKey.textContent = actions.glyph('cameraView', 'keyboard')
        dragX = null
      }
      if (shown) {
        card.dataset.padMenu = ''
        getActiveAppHsm().releasePointerLock('garage')
      } else {
        delete card.dataset.padMenu
      }
      if (!shown || !at) return
      if (opening) {
        h2.textContent = at.name
        where.textContent = garageSubtitle(at.street)
        const bay = GARAGES.findIndex(site => site.name === at.name && site.street === at.street)
        badgeTitle.textContent = bay < 0 ? `Bay · ${at.name}` : `Bay ${bay + 1} · ${at.name}`
        const [title, words] = LINES[phase] ?? ['', '']
        line.textContent = phase === 'arriving' ? (o.mack ? 'Toro delivered' : o.delivered ? 'K3 delivered, and it’s yours to keep. First, a fix and a fresh coat.' : 'Welcome in.') : title
        note.textContent = o.mack && phase === 'arriving' ? 'Scanner’s quiet. Welcome to San Francisco.' : o.driverNote || words
        const inPaint = phase === 'paint'
        car.hidden = !inPaint || !o.vehicle?.name
        statusBox.hidden = inPaint
        work.hidden = !(phase === 'arriving' || phase === 'repair' || phase === 'spraying' || phase === 'finishing')
        paintBox.hidden = keys.hidden = consoleHint.hidden = !inPaint
        // The console put away for a look at the car comes back as the work moves on.
        if (!inPaint) setCollapsed(false)
        if (inPaint) {
          carName.textContent = o.vehicle?.name ?? ''
          setBrandMark(carIcon, o.vehicle ? brandForVehicle(o.vehicle)?.iconUrl : undefined)
          if (o.paint !== undefined) picker.set(o.paint)
          if (!collapsed && (!doc.activeElement || !card.contains(doc.activeElement))) focusPaint()
        }
      }
      bar.style.inlineSize = `${Math.round(Math.max(0, Math.min(1, through)) * 100)}%`
    },
    tip(seeMap) {
      if (tipShown) return
      tipShown = true
      tipEl.hidden = false
      const close = () => { tipEl.hidden = true }
      tipEl.querySelector<HTMLButtonElement>('.ok')!.onclick = close
      tipEl.querySelector<HTMLButtonElement>('.see')!.onclick = () => { close(); seeMap() }
      setTimeout(close, 16_000)
    },
    destroy() {
      doc.removeEventListener('keydown', onKey, true)
      doc.defaultView?.removeEventListener('storage', onStorage)
      doc.defaultView?.removeEventListener(HARDWARE_BUILD_EVENT, wearBuild)
      doc.documentElement.classList.remove('garage-work')
      card.remove(); badge.remove(); bayEl.remove(); goalEl.remove(); tipEl.remove(); style.remove()
    },
  }
}
