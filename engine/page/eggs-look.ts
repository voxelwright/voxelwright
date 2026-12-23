// How what the eggs lay over the picture looks: the player's row and the line to type on (eggs.ts), the lit windows'
// words, key and grid (eggs-lockers.ts), and the YouTube link form (youtube-skyline.ts). All four are the kit's hardware
// (kit/css/hardware-*.css): keys with one picture etched on the cap, glass, wells, lamps, and the walnut-cheeked unit the
// front page's own controls are.
//
// They come up on pages that load the kit's stylesheet (the game) and on one that loads none (zahynailo.dev's front
// page), so they bring what they need of it: eggs-look-css.ts is the kit's rules that the markup here uses, and
// eggs-look.css, which says where each part stands. It is made by engine/eggs-look.mjs from this file; run that after a
// change to the markup, to eggs-look.css or to the kit's hardware sheets (test/eggs-look.mjs fails until then).
import { HARDWARE_BUILD_EVENT, HARDWARE_BUILD_KEY, applyHardwareBuild, resolveHardwareBuild } from '../kit/src/core/hardware-theme.js'
import { CSS } from './eggs-look-css.ts'

const svg = (body: string) => `<svg class="vx-craft-legend egg-icon" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`
const FILLED = 'fill="currentColor"'
/** The pictures etched on the caps, one to an action. */
export const ICONS = {
  pause: svg('<path d="M8.5 6v12M15.5 6v12" stroke-width="3.4"/>'),
  play: svg(`<path d="M8 5.5v13l10-6.5z" ${FILLED}/>`),
  sound: svg(`<path d="M4 9.5v5h3.5l4.5 4v-13l-4.5 4z" ${FILLED}/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.3 6.4a8 8 0 0 1 0 11.2"/>`),
  muted: svg(`<path d="M4 9.5v5h3.5l4.5 4v-13l-4.5 4z" ${FILLED}/><path d="m16 9.5 5 5m0-5-5 5"/>`),
  next: svg(`<path d="M6 5.5v13l9.5-6.5z" ${FILLED}/><path d="M19 5v14"/>`),
  stop: svg(`<path d="M6.5 6.5h11v11h-11z" ${FILLED}/>`),
  minimize: svg('<path d="M5 18.5h14M12 4.5v9M8 10l4 4 4-4"/>'),
  playing: svg(`<path d="M3.5 5h17v12.5h-17z"/><path d="M10 8.3v5.9l4.8-3z" ${FILLED} stroke-width="1"/><path d="M8.5 20.5h7"/>`),
  windows: svg(`<path d="M5 3.5h14v17H5zM12 3.5v17M5 12h14"/><path d="M12 12h7v8.5h-7z" ${FILLED}/>`),
  new: svg('<path d="M8.3 9.2a3.8 3.8 0 1 1 5.6 3.3c-1.3.7-1.9 1.3-1.9 2.7M12 19v.1"/>'),
  locked: svg(`<path d="M6 11h12v8.5H6z" ${FILLED}/><path d="M8.5 11V8a3.5 3.5 0 0 1 7 0v3"/>`),
  close: svg('<path d="m6 6 12 12M18 6 6 18"/>'),
  clear: svg('<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5"/>'),
} as const
export type Icon = keyof typeof ICONS

/** A key of the kit with a picture on its cap; its name is said to whoever cannot see it. */
const key = (cls: string, icon: Icon, name: string, extra = '') => `<button class="vx-craft-key ${cls}" type="button" data-icon="${icon}" aria-label="${name}"${extra}><span class="vx-craft-cap">${ICONS[icon]}</span></button>`
/** The same with a word for its picture. */
export const wordKey = (word: string) => `<span class="vx-craft-cap"><span class="vx-craft-legend">${word}</span></span>`
/** A lit window's lamp: `data-state` is new, seen or locked (eggs-lockers.ts). */
export const lamp = (state = 'new') => `<i class="vx-craft-led" data-on data-state="${state}" aria-hidden="true"></i>`

export const PLAYER = `${key('pause', 'pause', 'Pause', ' data-vx-kind="main"')}
  <div class="line vx-craft-display"><a class="title" target="_blank" rel="noopener noreferrer"><span></span></a><span class="time"><output class="at">0:00</output><span class="whole"> / <output class="of">0:00</output></span></span></div>
  <div class="seek vx-craft-range"><input type="range" min="0" max="1" step="0.05" value="0" aria-label="Where in it"><span class="vx-craft-track" aria-hidden="true"><span class="vx-craft-fader-thumb"></span></span></div>
  ${key('mute', 'sound', 'Mute')}${key('next', 'next', 'Next')}${key('stop', 'stop', 'Stop')}${key('tuck', 'minimize', 'Hide the player')}`

export const LINE = `<span class="vx-craft-label egg-say" aria-hidden="true">Say</span><span class="egg-field"><input class="vx-craft-well" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="240" placeholder="Type here, then Enter" aria-label="Say something to the city" aria-describedby="egg-ideas-label"></span><div class="egg-ideas" role="group" aria-labelledby="egg-ideas-label"><span class="vx-craft-label" id="egg-ideas-label">Try</span></div>`

export const TIP = `${lamp()}<b></b><span></span>`
export const COUNT = `<span class="vx-craft-cap">${ICONS.windows}</span><span class="vx-craft-display egg-tally"><span class="n">0</span><span class="of">/0</span></span>${lamp()}`
export const CARD = `<header><h3 class="vx-craft-title">Lit windows</h3>${key('egg-close', 'close', 'Close', ' popovertarget="egg-windows" popovertargetaction="hide"')}</header>
  <div class="egg-scroll"><p class="told"></p>
  <ul class="legend"><li>${lamp('new')}Flickering: something new is on.</li><li>${lamp('seen')}Green: you have seen it. Open it again any time.</li><li>${lamp('locked')}Red: locked. Find it in the city, then come back.</li></ul>
  <div class="egg-windows" role="group" aria-label="Every window"></div></div>`
/** One window of the grid: a key with its state's picture on the cap and its window's light in the slot under it. */
export const cell = (state: 'new' | 'seen' | 'locked') => `<span class="vx-craft-cap">${ICONS[state === 'seen' ? 'play' : state]}</span>${lamp(state)}`

export const YOUTUBE = `<p class="yt-desc">Paste any YouTube video link to project it across downtown San Francisco.</p>
  <form class="yt-form" novalidate>
    <input class="yt-input vx-craft-well" name="url" type="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://www.youtube.com/watch?v=…" aria-label="YouTube video link">
    <button class="vx-craft-key yt-go" type="submit" data-vx-kind="main"><span class="vx-craft-cap">${ICONS.play}<span class="vx-craft-legend">Watch</span></span></button>
  </form>
  <p class="yt-err" role="alert" hidden></p>
  <div class="yt-recents" hidden>
    <div class="yt-recents-head"><span class="vx-craft-label">Recent</span>${key('yt-clear', 'clear', 'Clear')}</div>
    <div class="yt-recent-list vx-craft-well"></div>
  </div>`
export const recent = `${ICONS.play}<span></span>`

/** Everything above in the elements that hold it: what eggs-look.mjs keeps the kit's rules for. */
export const MARKUP = `<div class="egg-hw vx-craft-cheeks egg-player" data-vx-surface="hardware">${PLAYER}</div><div class="egg-hw vx-craft-cheeks egg-line" data-vx-surface="hardware">${LINE}<button class="vx-craft-key egg-idea">${wordKey('A')}</button></div>
<div class="egg-hw vx-craft-display" id="egg-tip" data-vx-surface="hardware">${TIP}</div><span class="egg-hw" data-vx-surface="hardware"><button class="vx-craft-key egg-count" aria-expanded="false">${COUNT}</button></span>
<div class="egg-hw vx-craft-cheeks" id="egg-windows" data-vx-surface="hardware">${CARD}<button class="vx-craft-key">${cell('new')}</button></div><div class="egg-hw" id="yt-form" data-vx-surface="hardware">${YOUTUBE}<button class="yt-recent-btn">${recent}</button></div>`

/** Whether the page has the kit's own stylesheet, with every finish in it; what the eggs bring has the default one. */
const everyFinish = () => !!document.querySelector('link[rel="stylesheet"][href*="voxelmorphism"]')
const dressed = new Set<HTMLElement>()
/** The player's saved finish where the page can draw it, else the default, as the front page's controls wear it. */
const wear = (el: HTMLElement) => { applyHardwareBuild(el, everyFinish() ? undefined : resolveHardwareBuild()) }
let styled = false

/** Makes `el` a surface of the eggs' hardware: the sheet on the page, the finish on the element, now and as it changes. */
export function dress(el: HTMLElement): void {
  if (!styled) {
    styled = true
    const style = document.createElement('style')
    style.id = 'eggs-look'
    style.textContent = CSS
    document.head.append(style)
    const all = () => { for (const e of dressed) wear(e) }
    addEventListener(HARDWARE_BUILD_EVENT, all)
    addEventListener('storage', (e) => { if (e.key === HARDWARE_BUILD_KEY || e.key === null) all() })
    // (The first view's kit sheet may come after the eggs do, first.ts `deferKit`.)
    new MutationObserver((changes, seen) => { if (changes.some((c) => c.addedNodes.length) && everyFinish()) { seen.disconnect(); all() } }).observe(document.head, { childList: true })
  }
  dressed.add(el)
  el.classList.add('egg-hw')
  el.dataset.vxSurface = 'hardware'
  wear(el)
}

/** A key's name, picture and kind, set only where they change. */
export function keyed(b: HTMLButtonElement, name: string, icon: Icon, main = false): void {
  if (b.getAttribute('aria-label') !== name) b.setAttribute('aria-label', name)
  if (b.dataset.icon !== icon) { b.dataset.icon = icon; b.querySelector('.vx-craft-cap')!.innerHTML = ICONS[icon] }
  if (main) b.dataset.vxKind = 'main'
  else delete b.dataset.vxKind
}
