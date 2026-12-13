import { HARDWARE_PRESETS } from '../../engine/kit/src/core/hardware-theme.js'
import { PEDAL_ICONS } from '../../engine/page/pedal-icons.ts'
import { FINISHES, paintPickerHtml } from '../../engine/page/paint.ts'
import { tachBoost, tachFace, tachNeedle } from '../../engine/page/tachometer.ts'
import { STUDIO_PREFIX } from './public-routes.mjs'

export const UI_KIT_PATH = STUDIO_PREFIX + '/ui-kit'
const docs = 'https://voxelwright.mintlify.app/kit'
const guide = (anchor = '', label = '') => `<a class="ui-docs" href="${docs}${anchor ? '#' + anchor : ''}"${label ? ` aria-label="Docs for ${label}"` : ''}>Docs <span aria-hidden="true">↗</span></a>`
const escape = text => String(text).replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
const hardware = 'data-vx-surface="hardware"'
const root = `${hardware} data-vx-gpu-ready`
const groove = '<i class="ui-groove vx-craft-led" data-vx-hw="groove-led" aria-hidden="true"></i>'
const screws = '<i class="ui-screws" aria-hidden="true"></i>'
const control = (label, id, on = false, disabled = false) => `<button class="ui-round" data-${id} type="button" aria-pressed="${on}"${disabled ? ' disabled' : ''}><i class="ui-lens" data-vx-hw="none" aria-hidden="true"></i>${label}</button>`
const modes = [
  ['all', 'All Components'], ['keys', 'Keycaps & Switches'], ['faders', 'Faders & Dials'],
  ['gauges', 'Telemetry & Gauges'], ['paint', 'Paint & Selectors'], ['overlays', 'Overlays & Menus'], ['touch', 'Mobile Touch Glass'],
]
const views = [['components', 'Components'], ['tokens', 'Tokens'], ['themes', 'Themes'], ['lab', 'Lab']]
const themeOptions = Object.entries(HARDWARE_PRESETS).map(([id, { name }]) => `<option value="${id}">${escape(name)}</option>`).join('')
const themeSelector = () => `<select data-ui-theme aria-label="Hardware finish"><option value="" hidden>Workspace build</option>${themeOptions}</select>`
const compactTitles = {
  keycaps: 'Mobile Switches &amp; LEDs',
  tachometer: 'Compact Tachometer &amp; HUD',
  touch: 'Capacitive Touch Lenses · Mobile',
}
const card = (id, category, title, tag, anchor, content, keywords = '') => `<article class="ui-card vx-craft-plate" data-vx-depth="3" data-vx-mounted data-vx-flush data-card="${id}" data-category="${category}" data-keywords="${keywords}" ${root}>
  ${screws}<header><h2>${compactTitles[id] ? `<span class="ui-wide-title">${title}</span><span class="ui-compact-title">${compactTitles[id]}</span>` : title}</h2><span class="ui-tag">${tag}</span>${guide(anchor, title)}</header>
  <div class="ui-specimen">${content}</div></article>`

function toggle(id, label, checked = false, vertical = false) {
  return `<button class="ui-bat-switch" data-${id} type="button" role="switch" aria-label="${label}" aria-checked="${checked}">
  <i class="ui-bat${vertical ? ' ui-bat-vertical' : ''}" data-vx-hw="toggle"${vertical ? ' aria-orientation="vertical"' : ''} aria-hidden="true"><i></i></i></button>`
}
function range(id, label, value, kind, min = 0, max = 100, step = 1) {
  const dial = kind === 'dial'
  return `<label class="ui-range-label" data-kind="${kind}"><span class="vx-craft-range${dial ? ' vx-craft-dial' : kind === 'roller' ? ' vx-craft-roller' : ''}">
    <input data-${id} type="range" aria-label="${label}" min="${min}" max="${max}" step="${step}" value="${value}"${dial ? '' : ' aria-orientation="vertical"'}>
    ${dial ? '<span class="vx-craft-dial-face"></span><span class="vx-craft-dial-well"><span class="vx-craft-knob"></span></span>'
      : `<span class="vx-craft-track"><span class="${kind === 'roller' ? 'vx-craft-cylinder' : 'vx-craft-fader-thumb'}"></span></span>`}</span><span>${label}</span></label>`
}
const key = (id, label, legend, attrs = '') => `<button class="ui-key vx-craft-key" type="button" data-${id} aria-label="${label}" ${attrs}>
  <span class="vx-craft-cap"><span class="vx-craft-legend">${legend}</span></span>${id === 'radio' ? '<i class="ui-radio-led vx-craft-led" data-vx-color="#2EE578" aria-hidden="true"></i>' : ''}</button>`

function keys() {
  return `<div class="ui-key-bank">
    <div>${key('start', 'Start', '<kbd>P</kbd><span>Start</span>', 'aria-keyshortcuts="P" data-vx-kind="main"')}<span class="ui-legend">Start</span></div>
    <div>${key('drive-out', 'Drive out', '<kbd>Esc</kbd><span>Drive out</span>', 'aria-keyshortcuts="Escape"')}<span class="ui-legend">Drive out</span></div>
    <div>${key('radio', 'Radio', '⏻ RADIO', 'aria-pressed="true"')}</div>
  </div><div class="ui-switch-bank">${control('Monitor', 'monitor', true)}<div>${toggle('headlamps', 'Headlamps', false, true)}<span class="ui-legend">Headlamps</span></div></div>`
}
function tach() {
  return `<div class="dh-dial" data-tach><i class="dh-glass" aria-hidden="true"></i><i class="dh-bezel" data-vx-hw="panel" data-vx-ring aria-hidden="true"></i>
  ${tachFace()}${tachBoost()}${tachNeedle()}<i class="dh-hub" aria-hidden="true"></i>
  <span class="dh-top"><output class="dh-gear" aria-label="Gear">3</output><output class="dh-spd" aria-label="Speed">74</output><span class="dh-unit">KM/H</span></span></div>
  <label class="ui-throttle">Revs <input title="Drag to change revs" data-throttle type="range" min="0" max="100" value="36" aria-label="Engine revs"></label>`
}
function paint() {
  return paintPickerHtml({ name: 'workbench', bay: true, reset: false, gpu: true })
}
function faders() {
  return `<div class="ui-mixer">${range('time', 'Time of day', 810, 'fader', 0, 1435, 5)}
  <div><output class="ui-clock vx-craft-display" data-time-readout aria-label="Displayed time">13:30</output>${range('offset', 'Time offset', 0, 'dial', -120, 120, 5)}</div>
  ${range('roller', 'Scroll', 35, 'roller')}</div>`
}
function telemetry() {
  return `<div class="ui-telemetry">
    <div class="ui-health" data-vx-hw="aperture" aria-label="Health" role="meter" aria-valuemin="0" aria-valuemax="10" aria-valuenow="8">
     ${Array.from({ length: 10 }, (_, i) => `<i class="vx-craft-led" data-vx-hw="groove-led" data-vx-color="#2EE578" data-vx-led="${i < 8 ? 'on' : 'off'}" aria-hidden="true"></i>`).join('')}</div>
    <div class="ui-wanted" role="group" aria-label="Wanted level">${Array.from({ length: 5 }, (_, i) => `<button type="button" data-star="${i + 1}" aria-label="Wanted level ${i + 1}" aria-pressed="${i < 3}"><span aria-hidden="true">★</span></button>`).join('')}</div>
    <div class="ui-minimap" data-map role="region" aria-label="San Francisco minimap">
      <canvas data-map-lite aria-hidden="true"></canvas><canvas data-map-gpu aria-hidden="true" hidden></canvas>
      <i data-beacon aria-hidden="true" hidden></i><span data-coordinates hidden></span><span data-map-status role="status"></span>
    </div></div>`
}
function touch() {
  const lenses = [['boost', 'Boost'], ['left', 'Steer left'], ['right', 'Steer right'], ['drift', 'Drift'], ['brake', 'Brake'], ['gas', 'Gas']]
  return `<div class="ui-city" data-vx-hw="scene-window"><img src="${UI_KIT_PATH}/sf.webp" alt="San Francisco street in sunlight" width="1280" height="720" decoding="async">
    <div class="ui-lenses">${lenses.map(([id, name]) => `<button type="button" class="ui-glass" data-vx-hw="touch-glass" data-vx-chamfer="octagon" data-touch="${id}" aria-label="${name}"><span aria-hidden="true">${PEDAL_ICONS[id]}</span>${id === 'left' || id === 'right' ? '' : `<small>${name}</small>`}</button>`).join('')}</div></div>`
}
const filter = (attribute, items, active) => items.map(([id, label]) => `<button type="button" data-${attribute}="${id}" aria-pressed="${id === active}">${groove}${escape(label)}</button>`).join('')
const animation = () => `<div class="ui-play">${toggle('animate', 'Play All Animations')}<span>Play All Animations</span></div>`

export function uiKitHtml(kitCss) {
  return `<!doctype html><html lang="en" data-theme="dark" data-vx-plain><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Studio / UI Kit · voxels.world</title><link rel="icon" href="${STUDIO_PREFIX}/icons/icon-192.png">
<link rel="stylesheet" data-studio-style href="${escape(kitCss)}"><link rel="stylesheet" data-studio-style href="${STUDIO_PREFIX}/hardware.css">
<link rel="stylesheet" data-studio-style href="${UI_KIT_PATH}/workbench.css">
<meta name="studio-entry" data-studio-entry content="${UI_KIT_PATH}/workbench.js"><script type="module" src="${STUDIO_PREFIX}/navigation.js"></script>
</head><body class="ui-kit" data-studio-page="ui-kit" data-vx-surface="hardware">
<canvas class="ui-gpu" data-workbench-gpu aria-hidden="true" hidden></canvas>
<header class="ui-header vx-craft-plate" data-vx-flush data-vx-mounted data-vx-depth="1" ${root}>${screws}
  <div class="ui-brand"><img src="${STUDIO_PREFIX}/icons/icon-192.png" width="42" height="42" alt="">
    <h1><a href="${STUDIO_PREFIX}/">Studio</a><span aria-hidden="true"> / </span><strong>UI Kit</strong></h1></div>
  <div class="ui-header-controls">${control('WebGPU', 'gpu', false, true)}${control('Audio', 'audio', false, true)}${range('light', 'Light', 80, 'dial')}</div>
</header>
<div class="ui-deck">
  <aside class="ui-sidebar vx-craft-plate" data-vx-flush data-vx-depth="1" ${root} aria-label="Component categories">
    <div class="ui-category-list">${filter('category-filter', modes, 'all')}</div>
    <nav class="ui-bottom vx-craft-plate" data-vx-hw="none" ${hardware} aria-label="Workbench views">${filter('view', views, 'components')}</nav>
    <footer>${guide()}<select data-workbench-view aria-label="Workbench view">${views.map(([id, label]) => `<option value="${id}">${label}</option>`).join('')}</select></footer></aside>
  <main class="ui-main">
    <div class="ui-toolbar vx-craft-plate" data-vx-flush data-vx-depth="1" ${root}>
      <div class="ui-desktop-modes" role="group" aria-label="Preview mode">${filter('mode', [['desktop', 'Desktop UI'], ['mobile', 'Mobile UI']], 'desktop')}</div>
      <div class="ui-mobile-mode"><span>Desktop</span><i class="ui-mode-dot vx-craft-led" data-mode-lamp="desktop" aria-hidden="true"></i>
        ${toggle('mobile-mode', 'Mobile preview', true)}<i class="ui-mode-dot vx-craft-led" data-mode-lamp="mobile" data-on aria-hidden="true"></i><span>Mobile</span></div>
      <label class="ui-finish"><span>Hardware finish</span>${themeSelector()}</label>
      <div class="ui-quick-builds" role="group" aria-label="Preview hardware finish">
        ${Object.entries({ 'obsidian-walnut': 'Obsidian', 'atomic-purple': 'Atomic Purple', 'atomic-jade': 'Atomic Jade', 'glossy-white-ceramic': 'Ceramic' }).map(([id, label]) => `<button type="button" data-quick-build="${id}" aria-pressed="false">${label}${groove}</button>`).join('')}
      </div>
      <div class="ui-desktop-play">${animation()}</div>
      <label class="ui-search"><kbd>⌘K</kbd><input type="search" data-search aria-label="Search components" placeholder="Search components…" aria-keyshortcuts="Meta+K Control+K"></label>
      <div class="ui-mobile-docs">${guide()}</div>
    </div>
    <p class="ui-empty" role="status" data-empty hidden>No components match this search.</p>
    <div class="ui-cards" data-panel="components">
      ${card('keycaps', 'keys', 'Keycaps &amp; Hardware LEDs', 'Keyboard', 'keycaps-and-hardware-leds', keys(), 'P Esc start drive out radio monitor headlamps pushbutton toggle')}
      ${card('tachometer', 'gauges', 'N₂O Tachometer · 0–9', 'Analog Engine', 'tachometer-and-telemetry', tach(), 'rpm revs gear speed tachometer boost nitrous')}
      ${card('paint', 'paint', 'Curated Paint Matrix', 'Materials', 'curated-paint-matrix', paint(), FINISHES.map(([, name]) => name).join(' '))}
      ${card('faders', 'faders', 'Faders &amp; Rotaries', 'Mixer', 'faders-and-rotaries', faders(), 'light dial time of day scroll-aperture roller')}
      ${card('telemetry', 'gauges', 'HUD Telemetry Strips', 'HUD', 'tachometer-and-telemetry', telemetry(), 'health wanted stars minimap')}
      ${card('touch', 'touch', 'Mobile Capacitive Glass', 'Touch', 'mobile-capacitive-glass', touch(), 'boost brake drift gas steer touch lenses')}
      ${card('overlays', 'overlays', 'Overlays &amp; Menus', 'Menus', 'overlays-and-menus', '<button class="ui-demo vx-craft-key" type="button" data-open-menu><span class="vx-craft-cap"><span class="vx-craft-legend">Open menu</span></span></button><dialog data-demo-menu class="vx-craft-plate" data-vx-depth="1"><form method="dialog"><h3>Preview menu</h3><button type="submit" class="ui-demo vx-craft-key"><span class="vx-craft-cap"><span class="vx-craft-legend">Close</span></span></button></form></dialog>')}
    </div>
    <section class="ui-subpanel vx-craft-plate" data-vx-depth="1" data-panel="tokens" hidden ${root}><h2>Tokens</h2>
      <dl><dt>Enclosure</dt><dd data-token="enclosure"></dd><dt>Keycap material</dt><dd data-token="keycapMaterial"></dd>
      <dt>LED colour</dt><dd data-token="lightingColor"></dd><dt>Metal finish</dt><dd data-token="hardwareFinish"></dd></dl>${guide('tokens')}</section>
    <section class="ui-subpanel vx-craft-plate" data-vx-depth="1" data-panel="themes" hidden ${root}><h2>Themes</h2>
      <label>Hardware finish ${themeSelector()}</label><a href="${STUDIO_PREFIX}/finish/">Finish &amp; Fittings</a></section>
    <section class="ui-subpanel vx-craft-plate" data-vx-depth="1" data-panel="lab" hidden ${root}><h2>Lab</h2>${animation()}
      <button class="ui-demo vx-craft-key" type="button" data-sweep><span class="vx-craft-cap"><span class="vx-craft-legend">Test gauge sweep</span></span></button></section>
  </main>
</div>
</body></html>`
}
