// Static markup is usable before the module loads. The same SD-01 fittings appear in the hub window.
import { HARDWARE_OPTIONS, SWITCH_SOUNDS } from '../../engine/kit/src/core/hardware-theme.js'
import { STUDIO_PREFIX, WORLD_ORIGIN } from './public-routes.mjs'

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
const cap = label => `<span class="vx-craft-cap"><span class="vx-craft-legend">${label}</span></span><i class="vx-craft-led" aria-hidden="true"></i>`
const key = (label, attrs = '') => `<button type="button" class="vx-craft-key" ${attrs}>${cap(label)}</button>`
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
function signalDesk(mini = false) {
  const lamps = ['Amber', 'Tide', 'Lilac', 'Ember']
  const control = (label, attrs) => mini ? `<span class="vx-craft-key">${cap(label)}</span>` : key(label, attrs)
  return `<div class="signal vx-craft-deck"><div class="signal-face vx-craft-plate">${bolts}
    <div class="signal-head"><strong>SIGNAL DESK · SD-01</strong>${control('Scan', 'id="scan"')}</div>
    <div class="instrument"><div class="screen vx-craft-display"><div class="scope-label">FIELD SCOPE / 01 <span data-lamp-name>Amber</span></div>
    <svg class="wave" viewBox="0 0 300 68" preserveAspectRatio="none" aria-hidden="true"><g data-traces></g></svg></div>
    ${mini ? '<span class="dummy-dial vx-craft-knob"></span>' : dial()}</div>
    <div class="fader"><span>CONTOUR</span><span class="vx-craft-range">${mini ? '' : '<input id="contour" type="range" min="0" max="100" value="46" aria-label="Contour">'}
    <span class="vx-craft-track"><span class="vx-craft-fader-thumb"></span></span></span></div>
    <div class="lamp-bank">${lamps.map((l, i) => control(l, `data-vx-color="${['#c47c3c', '#3a95ac', '#aa86c9', '#da5b35'][i]}" data-lamp="${i}" aria-pressed="${i === 0}"`)).join('')}</div>
    </div></div>`
}
function swatches(field, items) {
  return entries(items, (id, label) => `<button class="swatch" data-field="${field}" value="${id}" aria-pressed="false">
    <span class="socket"><i data-sample="${id}"${field === 'lightingColor' ? ` style="--lens:${id}"` : ''}></i></span><span>${label}</span></button>`)
}
function select(id, label, items) {
  return `<label>${label}<select id="${id}">${entries(items, (id, name) => `<option value="${id}">${name}</option>`)}</select></label>`
}
function audioPreview() {
  const bars = Array.from({ length: 91 }, (_, i) => {
    const a = 2 + (1 + Math.sin(i * .61)) * (4 + 23 * Math.sin(i * .123) ** 8) * Math.abs(Math.cos(i * 1.33))
    return `M${i * 3 + 2} ${(40 - a).toFixed(1)}v${(a * 2).toFixed(1)}`
  }).join('')
  return `<svg class="audio-wave" viewBox="0 0 274 80" preserveAspectRatio="none" aria-hidden="true"><path d="${bars}"/></svg>
    <div class="meter"><div class="vx-craft-vu" aria-label="Stereo preview"></div><small>−24 · dBFS · 0</small></div>`
}

export function landingHtml(kitCss, { cueCount = 0 } = {}) {
  const bays = [
    ['podium', 'Car Podium', 'Podium-01 · WEBGPU', 'Explore the latest cars on a lit stage. Pick a model, turn around it, repaint it, or change the lights.', 'Open the podium', '<img src="./adler-v8-gt.webp" width="600" height="273" alt="Red Adler V8 GT under studio lights">'],
    ['audio', 'Audio Studio', `Audio-03 · ${Number(cueCount)} CUES`, 'Browse the game’s sounds, songs and radio stations. Listen to each one and see how it was made.', 'Open the audio studio', audioPreview()],
    ['finish', 'Finish &amp; Fittings', 'FF-03 · HARDWARE KIT', 'Choose your enclosure, keycaps, case lighting and desk mat. Every studio and menu follows your build.', 'Customize hardware',
      `<div class="mini" aria-hidden="true">${signalDesk(true)}</div><div class="samples">${['walnut-bronze', 'purple-poly', 'glazed-ceramic', 'forged-carbon'].map(id => `<div><span class="socket"><i data-sample="${id}"></i></span>${enclosures[id]}</div>`).join('')}</div>`],
  ]
  return page('Voxelwright Studio', kitCss, 'hub', `<div class="hub-mat vx-craft-mat"><div class="hub-deck vx-craft-deck"><div class="vx-craft-plate">
    <header class="hub-head"><div class="badge"><img src="./icons/icon-192.png" width="32" height="32" alt=""><div><h1>VOXELWRIGHT STUDIO</h1><small>STUDIO HUB · VW-00</small></div></div>
    <p>Where the game's cars and sound are made, open to look at and listen to.</p>
    <div class="indicators"><span data-capability="gpu">WebGPU</span><span data-capability="audio">Audio</span></div>${dial()}</header>
    <main class="bays">${bays.map(([slug, name, badge, copy, action, preview], i) => {
      const href = `${STUDIO_PREFIX}/${slug}`
      return `<article class="bay">${bolts}<small class="bay-id">${badge}</small>
      <div class="preview ${slug}-preview">${preview}</div><h2>${name}</h2><p>${copy}</p>
      <span class="address">${new URL(WORLD_ORIGIN).host}${href}</span>
      <div class="open"><a class="vx-craft-key" data-shortcut="${i + 1}" ${i === 0 ? 'data-vx-kind="main"' : ''} href="${href}">${cap(action)}</a>${kbd(i + 1)}</div></article>`
    }).join('')}</main>
    <footer class="hub-foot"><span>A part of <a href="/">Voxelwright</a> · The podium needs a browser with WebGPU.</span>
    <span class="hints">${kbd(1)} Podium　${kbd(2)} Audio　${kbd(3)} Finish &amp; Fittings</span></footer></div></div></div>`)
}

export function finishHtml(kitCss) {
  return page('Finish &amp; Fittings · Voxelwright Studio', kitCss, 'finish', `<main class="builder">
  <header class="intro"><a class="back" href="${STUDIO_PREFIX}/">‹　VOXELWRIGHT STUDIO</a><small>FF-03</small><a href="${STUDIO_PREFIX}/ui-kit">UI Kit</a>
  <h1>FINISH &amp; FITTINGS</h1><p>Customize your hardware kit. Every studio and menu follows your build.</p>
  <div class="presets" role="group" aria-label="Quick builds">${entries(presets, (id, label) => `<button data-preset="${id}" aria-pressed="false">${label}</button>`)}</div></header>
  <section class="stage" aria-label="Live hardware preview"><div class="stage-mat vx-craft-mat">${signalDesk()}</div>
  <div class="hints">${kbd('←')} ${kbd('→')} turn dial　·　${kbd('Space')} scan</div></section>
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
