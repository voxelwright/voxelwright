// Static markup is usable before the module loads. The same SD-01 fittings appear in the hub window.
import { HARDWARE_OPTIONS, HARDWARE_PRESETS, SWITCH_SOUNDS } from '../../engine/kit/src/core/hardware-theme.js'
import { STUDIO_PREFIX } from './public-routes.ts'
import type { HardwarePresets } from './finish-controls.ts'

const presets = {
  'obsidian-walnut': 'Obsidian', 'prism-poly': 'Prism Poly', 'atomic-purple': 'Atomic Purple',
  'atomic-jade': 'Atomic Jade', 'bay-mist-horizon': 'Bay Mist', 'glossy-white-ceramic': 'Ceramic', 'carbon-low-pro': 'Carbon',
}
const enclosures = {
  'walnut-bronze': 'Walnut', 'graphite-walnut': 'Graphite', 'forged-carbon': 'Carbon', 'glazed-ceramic': 'Ceramic',
  'jade-poly': 'Atomic Jade', 'purple-poly': 'Atomic Purple', 'smoke-poly': 'Smoke Poly',
}
const caps = { 'sculpted-pbt': 'Opaque PBT', 'ridgeline-pbt': 'Ridgeline PBT', 'clear-poly': 'Clear Poly', 'frosted-purple': 'Frosted Color' }
const colors = { '#FF4726': 'Vermilion', '#FF7A2F': 'Tangerine', '#FF9E3B': 'Amber', '#38DB92': 'Emerald', '#4BE8FF': 'Ice Cyan', '#A978FF': 'Violet', '#EC75BB': 'Prism' }
const mats = { 'dark-weave': 'Dark Weave', 'sf-topo': 'SF Topo', oatmeal: 'Oatmeal', 'dove-felt': 'Dove Felt', plum: 'Plum', 'slate-navy': 'Slate Navy', 'forest-weave': 'Forest Weave' }
const metals = Object.fromEntries(HARDWARE_OPTIONS.hardwareFinish.map(id => [id, id.replaceAll('-', ' ').replace(/\b\w/g, c => c.toUpperCase())]))
/** Choices by the value each one stores, with the words shown for it. */
type Choices = Readonly<Record<string, string>>
const entries = (items: Choices, render: (id: string, label: string) => string) => Object.entries(items).map(([id, label]) => render(id, label)).join('\n')
// The arrow that turns the dial, printed on the panel beside it: a legend, not a second cap to press.
const arrow = (text: string) => `<kbd aria-hidden="true">${text}</kbd>`
// One cap an action, its shortcut etched on it. A key that can stay chosen (aria-pressed) also has a lamp.
const cap = (label: string, etched = '') => `<span class="vx-craft-cap">${etched ? `<span class="vx-craft-corner" aria-hidden="true">${etched}</span>` : ''}<span class="vx-craft-legend">${label}</span></span>`
const lamp = (attrs: string) => attrs.includes('aria-pressed') ? '<i class="vx-craft-led" aria-hidden="true"></i>' : ''
const key = (label: string, attrs = '', etched = '') => `<button type="button" class="vx-craft-key" ${attrs}>${cap(label, etched)}${lamp(attrs)}</button>`
const esc = (text: string) => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
function page(title: string, kitCss: string, bodyClass: string, content: string) {
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title><link rel="icon" href="${STUDIO_PREFIX}/icons/icon-192.png">
<link rel="stylesheet" data-studio-style href="${esc(kitCss)}"><link rel="stylesheet" data-studio-style href="${STUDIO_PREFIX}/hardware.css">
<script type="module" src="${STUDIO_PREFIX}/navigation.js"></script><meta name="studio-entry" data-studio-entry content="${STUDIO_PREFIX}/hardware.js">
</head><body class="${bodyClass}" data-studio-page="${bodyClass}" data-vx-surface="hardware">${content}</body></html>`
}
function dial() {
  return `<label class="dial"><span class="dial-row">${arrow('←')}<span class="vx-craft-range vx-craft-dial">
  <input type="range" min="0" max="100" value="80" data-light aria-label="Light brightness">
  <span class="vx-craft-dial-face"></span><span class="vx-craft-dial-well"><span class="vx-craft-knob"></span></span>
  </span>${arrow('→')}</span><span class="vx-craft-label">Light <output data-percent>80%</output></span></label>`
}
const fader = (attrs: string) => `<span class="vx-craft-range"><input type="range" min="0" max="100" ${attrs}><span class="vx-craft-track"><span class="vx-craft-fader-thumb"></span></span></span>`
function signalDesk() {
  const lamps = { Amber: '#c47c3c', Tide: '#3a95ac', Lilac: '#aa86c9', Ember: '#da5b35' }
  return `<div class="signal vx-craft-deck"><div class="signal-face vx-craft-plate">
    <div class="signal-head"><strong>SIGNAL DESK · SD-01</strong>${key('Scan', 'id="scan" data-vx-kind="alt" aria-keyshortcuts="Space"', 'Space')}</div>
    <div class="instrument"><div class="screen vx-craft-display"><div class="scope-label">FIELD SCOPE / 01 <span data-lamp-name>Amber</span></div>
    <svg class="wave" viewBox="0 0 300 68" preserveAspectRatio="none" aria-hidden="true"><g data-traces></g></svg></div>
    ${dial()}</div>
    <div class="fader"><span class="vx-craft-label">Contour</span>${fader('id="contour" value="46" aria-label="Contour"')}</div>
    <div class="lamp-bank">${Object.entries(lamps).map(([l, colour], i) => key(l, `data-lamp="${i}" data-cap data-vx-color="${colour}" style="--cap:${colour}" aria-pressed="${i === 0}"`)).join('')}</div>
    </div></div>`
}
// A chip of the material in its bore, or the lens itself on a dome: both are dark until chosen.
const chip = (id: string) => `<span class="vx-craft-swatch-bore"><i data-sample="${id}"></i></span>`
const lens = (id: string) => `<span class="vx-craft-dome"${id === '#EC75BB' ? ' data-prism' : ''} style="--vx-lamp:${id}"><i></i></span>`
function swatches(field: string, items: Choices, face = chip) {
  return entries(items, (id, label) => `<button type="button" class="vx-craft-swatch" data-field="${field}" value="${id}" aria-pressed="false">${face(id)}<span>${label}</span></button>`)
}
function select(id: string, label: string, items: Choices) {
  return `<label><span class="vx-craft-label">${label}</span><span class="vx-craft-picker"><select id="${id}" class="vx-craft-well">${entries(items, (id, name) => `<option value="${id}">${name}</option>`)}</select></span></label>`
}
const segment = (label: string, attrs: string) => `<button type="button" class="vx-craft-seg" ${attrs} aria-pressed="false">${label}</button>`
export function finishHtml(kitCss: string): string {
  return page('Finish &amp; Fittings · Voxelwright Studio', kitCss, 'finish', `<main class="builder">
  <header class="intro"><a class="back" href="${STUDIO_PREFIX}/">‹　VOXELWRIGHT STUDIO</a><small>FF-03</small><a href="${STUDIO_PREFIX}/ui-kit">UI Kit</a>
  <h1>FINISH &amp; FITTINGS</h1><p>Customize your hardware kit. Every studio and menu follows your build.</p>
  <div class="presets vx-craft-strip" role="group" aria-label="Quick builds">${entries(presets, (id, label) => segment(`<i data-sample="${(HARDWARE_PRESETS as HardwarePresets)[id].build.enclosure}"></i>${label}`, `data-preset="${id}"`))}</div></header>
  <section class="stage" aria-label="Live hardware preview"><div class="stage-mat vx-craft-mat">${signalDesk()}</div></section>
  <aside class="rail vx-craft-module" aria-label="Hardware inspector">
    <section><h2>ENCLOSURE <output data-read="enclosure"></output></h2>
    <div class="sockets">${swatches('enclosure', enclosures)}</div></section>
    <section><h2>KEYCAPS <output data-read="keycapMaterial"></output></h2><div class="sockets">${swatches('keycapMaterial', caps)}</div></section>
    <section><h2>CASE LIGHTING <output data-read="lightingMode"></output></h2>
    <div class="mode-bank vx-craft-strip">${['Off', 'Steady', 'Spectrum'].map(mode => segment(mode, `data-field="lightingMode" value="${mode.toLowerCase()}"`)).join('')}</div>
    <div class="lenses">${swatches('lightingColor', colors, lens)}</div>
    <label class="brightness"><span class="vx-craft-label">Brightness</span>${fader('value="80" data-light aria-label="Brightness"')}<output data-percent>80%</output></label></section>
    <section><div class="mat-head"><h2>DESK MAT <output data-read-mat></output></h2><label class="vx-craft-toggle"><input id="match" type="checkbox" role="switch" checked>
    <span class="vx-craft-toggle-slot"><span class="vx-craft-paddle"><i class="vx-craft-led"></i></span></span>Match enclosure</label></div>
    <div class="mats">${swatches('deskMat', mats)}</div></section>
    <footer class="apply-bar">${select('hardware-finish', 'Hardware finish', metals)}
    ${select('switch-sound', 'Switch sound', SWITCH_SOUNDS)}
    <button type="button" class="audition vx-craft-key" aria-label="Audition switch sound" title="Audition switch sound">${cap('<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.5v9l7.5-4.5z"/></svg>')}</button>
    ${key('Apply to workspace', 'id="apply" data-vx-kind="main"')}<output id="result" role="status"></output></footer>
  </aside></main>`)
}
