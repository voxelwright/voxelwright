// Static markup is usable before the module loads. The same SD-01 fittings appear in the hub window.
import { HARDWARE_OPTIONS, SWITCH_SOUNDS } from '../../engine/kit/src/core/hardware-theme.js'
import { STUDIO_PREFIX } from './public-routes.mjs'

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
const entries = (items, render) => Object.entries(items).map(([id, label]) => render(id, label)).join('\n')
const kbd = text => `<kbd class="vx-craft-kbd">${text}</kbd>`
// One cap an action, its shortcut etched on it. A key that can stay chosen (aria-pressed) also has a lamp.
const cap = (label, etched = '') => `<span class="vx-craft-cap">${etched ? `<span class="vx-craft-corner" aria-hidden="true">${etched}</span>` : ''}<span class="vx-craft-legend">${label}</span></span>`
const lamp = attrs => attrs.includes('aria-pressed') ? '<i class="vx-craft-led" aria-hidden="true"></i>' : ''
const key = (label, attrs = '', etched = '') => `<button type="button" class="vx-craft-key" ${attrs}>${cap(label, etched)}${lamp(attrs)}</button>`
const bolts = '<i class="screws" aria-hidden="true"></i>'
const esc = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
function page(title, kitCss, bodyClass, content) {
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title><link rel="icon" href="${STUDIO_PREFIX}/icons/icon-192.png">
<link rel="stylesheet" data-studio-style href="${esc(kitCss)}"><link rel="stylesheet" data-studio-style href="${STUDIO_PREFIX}/hardware.css">
<script type="module" src="${STUDIO_PREFIX}/navigation.js"></script><meta name="studio-entry" data-studio-entry content="${STUDIO_PREFIX}/hardware.js">
</head><body class="${bodyClass}" data-studio-page="${bodyClass}" data-vx-surface="hardware">${content}</body></html>`
}
function dial() {
  return `<label class="dial"><span class="vx-craft-range vx-craft-dial">
  <input type="range" min="0" max="100" value="80" data-light aria-label="Light brightness">
  <span class="vx-craft-dial-face"></span><span class="vx-craft-dial-well"><span class="vx-craft-knob"></span></span>
  </span><span>LIGHT <output data-percent>80%</output></span></label>`
}
function signalDesk() {
  const lamps = ['Amber', 'Tide', 'Lilac', 'Ember']
  return `<div class="signal vx-craft-deck"><div class="signal-face vx-craft-plate">${bolts}
    <div class="signal-head"><strong>SIGNAL DESK · SD-01</strong>${key('Scan', 'id="scan" aria-keyshortcuts="Space"', 'Space')}</div>
    <div class="instrument"><div class="screen vx-craft-display"><div class="scope-label">FIELD SCOPE / 01 <span data-lamp-name>Amber</span></div>
    <svg class="wave" viewBox="0 0 300 68" preserveAspectRatio="none" aria-hidden="true"><g data-traces></g></svg></div>
    ${dial()}</div>
    <div class="fader"><span>CONTOUR</span><span class="vx-craft-range"><input id="contour" type="range" min="0" max="100" value="46" aria-label="Contour">
    <span class="vx-craft-track"><span class="vx-craft-fader-thumb"></span></span></span></div>
    <div class="lamp-bank">${lamps.map((l, i) => key(l, `data-vx-color="${['#c47c3c', '#3a95ac', '#aa86c9', '#da5b35'][i]}" data-lamp="${i}" aria-pressed="${i === 0}"`)).join('')}</div>
    </div></div>`
}
function swatches(field, items) {
  return entries(items, (id, label) => `<button class="swatch" data-field="${field}" value="${id}" aria-pressed="false">
    <span class="socket"><i data-sample="${id}"${field === 'lightingColor' ? ` style="--lens:${id}"` : ''}></i></span><span>${label}</span></button>`)
}
function select(id, label, items) {
  return `<label>${label}<select id="${id}">${entries(items, (id, name) => `<option value="${id}">${name}</option>`)}</select></label>`
}
export function finishHtml(kitCss) {
  return page('Finish &amp; Fittings · Voxelwright Studio', kitCss, 'finish', `<main class="builder">
  <header class="intro"><a class="back" href="${STUDIO_PREFIX}/">‹　VOXELWRIGHT STUDIO</a><small>FF-03</small><a href="${STUDIO_PREFIX}/ui-kit">UI Kit</a>
  <h1>FINISH &amp; FITTINGS</h1><p>Customize your hardware kit. Every studio and menu follows your build.</p>
  <div class="presets" role="group" aria-label="Quick builds">${entries(presets, (id, label) => `<button data-preset="${id}" aria-pressed="false">${label}</button>`)}</div></header>
  <section class="stage" aria-label="Live hardware preview"><div class="stage-mat vx-craft-mat">${signalDesk()}</div>
  <div class="hints">${kbd('←')} ${kbd('→')} turn dial</div></section>
  <aside class="rail" aria-label="Hardware inspector">${bolts}
    <section><h2>ENCLOSURE <output data-read="enclosure"></output></h2>
    <div class="sockets">${swatches('enclosure', enclosures)}<span class="empty socket" aria-hidden="true"></span></div></section>
    <section><h2>KEYCAPS <output data-read="keycapMaterial"></output></h2><div class="sockets">${swatches('keycapMaterial', caps)}</div></section>
    <section><h2>CASE LIGHTING <output data-read="lightingMode"></output></h2>
    <div class="mode-bank">${['Off', 'Steady', 'Spectrum'].map(mode => key(mode, `data-field="lightingMode" value="${mode.toLowerCase()}" aria-pressed="false"`)).join('')}</div>
    <div class="lenses">${swatches('lightingColor', colors)}</div>
    <label class="brightness">Brightness <input type="range" min="0" max="100" value="80" data-light><output data-percent>80%</output></label></section>
    <section><div class="mat-head"><h2>DESK MAT <output data-read-mat></output></h2><label class="vx-craft-toggle"><input id="match" type="checkbox" role="switch" checked>
    <span class="vx-craft-toggle-slot"><span class="vx-craft-paddle"><i class="vx-craft-led"></i></span></span>Match enclosure</label></div>
    <div class="mats">${swatches('deskMat', mats)}</div></section>
    <footer class="apply-bar">${select('hardware-finish', 'HARDWARE FINISH', metals)}
    ${select('switch-sound', 'SWITCH SOUND', SWITCH_SOUNDS)}
    <button class="audition" aria-label="Audition switch sound" title="Audition switch sound"><i></i></button>
    ${key('Apply to workspace', 'id="apply"')}<output id="result" role="status"></output></footer>
  </aside></main>`)
}
