// The quick radio's deck (#1383): a smoked head unit in the upper middle of the picture. A source bank (FM, YouTube),
// three station tiles, the ⏻ RADIO key whose groove alone says on or off, a tuning rail and two lines of readout.
// It draws what quick-radio-core.ts says and reports presses back. A saved hardware build (#1351) restyles it.
import { applyHardwareBuild, HARDWARE_BUILD_KEY } from '../kit/src/core/hardware-theme.js'
import { actions } from './actions.ts'
import type { DeckView, QuickEntry, QuickSource } from './quick-radio-core.ts'

export interface DeckHandlers {
  select(index: number): void
  source(source: QuickSource): void
  step(delta: 1 | -1): void
  power(): void
}

export interface DeckViewHandle {
  render(view: DeckView): void
  hide(): void
}

const CSS = `
.qr { --qr-led: #ff4726; --qr-ink: #f2f4f6; --qr-dim: #aab4bd; --qr-case: rgb(38 43 50 / 0.84); --qr-cap: linear-gradient(#3a3f46, #25292f 45%, #1c1f24);
  position: fixed; z-index: 40; top: calc(env(safe-area-inset-top, 0px) + 64px); left: 50%; translate: -50% 0; box-sizing: border-box; width: min(600px, calc(100vw - 24px));
  padding: 12px; border-radius: 16px; background: var(--qr-case); color: var(--qr-ink); border: 1px solid rgb(255 255 255 / 0.14);
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.16), inset 0 -2px 0 rgb(0 0 0 / 0.45), 0 12px 30px rgb(0 0 0 / 0.42);
  -webkit-backdrop-filter: blur(9px); backdrop-filter: blur(9px); font: 500 12px/1.2 var(--vx-font, system-ui, sans-serif); user-select: none; -webkit-user-select: none; touch-action: none; }
.qr[hidden] { display: none; }
.qr[data-themed] { --qr-led: var(--vx-craft-led, #ff4726); --qr-ink: var(--vx-craft-ink, #f5f0e8); --qr-dim: color-mix(in srgb, var(--qr-ink) 68%, transparent);
  --qr-case: var(--vx-craft-plate, rgb(38 43 50 / 0.84)); --qr-cap: var(--vx-craft-cap, linear-gradient(#414147, #1e1e22)); }
.qr button { all: unset; box-sizing: border-box; position: relative; cursor: pointer; }
.qr button:focus-visible { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
.qr kbd { position: absolute; top: 3px; font: 600 10px/1 var(--vx-mono, ui-monospace, monospace); color: var(--qr-dim); opacity: 0.75; }
.qr-row { display: grid; grid-template-columns: 92px minmax(0, 1fr) 68px; gap: 10px; align-items: stretch; }
.qr button.qr-key { border-radius: 9px; background: var(--qr-cap); color: var(--vx-craft-cap-ink, #fff); border: 1px solid rgb(0 0 0 / 0.55); box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.14), 0 2px 0 rgb(0 0 0 / 0.5); }
.qr button.qr-key:active { translate: 0 1px; box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.14); }
.qr-banks { display: grid; grid-template-rows: 1fr 1fr; gap: 7px; }
.qr button.qr-bank { display: flex; align-items: center; gap: 7px; padding: 0 8px; min-height: 40px; font-weight: 700; font-size: 11px; letter-spacing: 0.04em; }
.qr button.qr-bank:disabled { opacity: 0.4; cursor: default; }
.qr-bank kbd { right: 6px; }
.qr-lens { flex: none; width: 9px; height: 9px; border-radius: 50%; background: #0b0d10; box-shadow: inset 0 1px 2px #000, 0 1px 0 rgb(255 255 255 / 0.14); }
.qr-bank[aria-pressed="true"] .qr-lens { background: var(--qr-led); box-shadow: 0 0 8px var(--qr-led); }
.qr .short { display: none; }
.qr-wheel { display: grid; grid-template-columns: 28px minmax(0, 1fr) 28px; gap: 8px; padding: 8px; border-radius: 12px; background: rgb(8 10 13 / 0.62); box-shadow: inset 0 2px 6px rgb(0 0 0 / 0.6); }
.qr button.qr-step { display: grid; place-items: center; font-size: 20px; }
.qr-step kbd { left: 6px; }
.qr-tiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.qr button.qr-tile { aspect-ratio: 1; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; padding: 6px; border-radius: 9px; overflow: hidden; text-align: center; color: #fff;
  background: linear-gradient(165deg, color-mix(in srgb, var(--art) 82%, #14121f), color-mix(in srgb, var(--art) 22%, #14121f) 72%, #101018); border: 2px solid rgb(255 255 255 / 0.16); opacity: 0.8; text-shadow: 0 1px 3px #000; }
.qr-tile img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: -1; }
.qr-tile { isolation: isolate; }
.qr-tile b { font-size: 17px; font-variant-numeric: tabular-nums; }
.qr-tile span { font-size: 10px; font-weight: 700; text-transform: uppercase; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.qr button.qr-tile.mid { opacity: 1; border-color: var(--qr-led); box-shadow: 0 0 12px color-mix(in srgb, var(--qr-led) 70%, transparent); }
.qr button.qr-tile[hidden] { display: none; }
.qr button.qr-power { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 5px; font-weight: 700; font-size: 10px; letter-spacing: 0.08em; }
.qr-power kbd { left: 7px; }
.qr-power svg { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; }
.qr-groove { width: 32px; height: 4px; border-radius: 2px; background: #090a0c; box-shadow: inset 0 1px 2px #000, 0 1px 0 rgb(255 255 255 / 0.12); }
.qr[data-on] .qr-groove { background: #2ee578; box-shadow: 0 0 8px #2ee578; }
.qr[data-focus="power"] button.qr-power { border-color: var(--qr-led); box-shadow: 0 0 12px color-mix(in srgb, var(--qr-led) 70%, transparent); }
.qr[data-focus="power"] button.qr-tile.mid { border-color: rgb(255 255 255 / 0.3); box-shadow: none; }
.qr-bar { width: 22%; height: 3px; margin: 6px auto 0; border-radius: 2px; background: var(--qr-led); box-shadow: 0 0 8px var(--qr-led); }
.qr-rail { position: relative; height: 22px; margin-top: 7px; border-radius: 7px; background: rgb(6 8 10 / 0.66); box-shadow: inset 0 2px 5px rgb(0 0 0 / 0.65); }
.qr-rail::before { content: ""; position: absolute; inset: 6px 14px; background: repeating-linear-gradient(90deg, rgb(255 255 255 / 0.34) 0 1px, transparent 1px 8px); }
.qr-pip { position: absolute; top: 3px; bottom: 3px; width: 2px; margin-left: -1px; background: var(--qr-led); box-shadow: 0 0 8px var(--qr-led); transition: left 0.18s ease-out; }
.qr-pip::after { content: ""; position: absolute; top: 50%; left: 50%; width: 9px; height: 9px; translate: -50% -50%; border-radius: 50%; background: var(--qr-led); }
.qr-read { margin-top: 8px; text-align: center; }
.qr-title { font-size: 20px; font-weight: 700; text-transform: uppercase; font-variant-numeric: tabular-nums; }
.qr-sub { margin-top: 2px; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--qr-dim); }
.qr-title, .qr-sub { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* Touch: no key legends or stepper keys (a swipe over the tiles steps), FM and YT short, every key a thumb's size. */
.qr.touch { width: min(400px, calc(100vw - 16px)); padding: 8px; }
.qr.touch kbd, .qr.touch .qr-step, .qr.touch .long { display: none; }
.qr.touch .short { display: inline; }
.qr.touch .qr-row { grid-template-columns: 58px minmax(0, 1fr) 52px; gap: 6px; }
.qr.touch .qr-wheel { grid-template-columns: minmax(0, 1fr); padding: 5px; }
.qr.touch .qr-tiles { gap: 5px; }
/* A thumb's deck is narrow: its tiles fill the row's height, and names get three lines. */
.qr.touch button.qr-tile { aspect-ratio: auto; padding: 4px 1px; }
.qr.touch .qr-tile b { font-size: 15px; }
.qr.touch .qr-tile span { font-size: 9px; -webkit-line-clamp: 3; }
.qr.touch.narrow { padding: 6px; }
.qr.touch.narrow .qr-row { grid-template-columns: 48px minmax(0, 1fr) 46px; gap: 4px; }
.qr.touch.narrow .qr-wheel { padding: 3px; }
.qr.touch.narrow .qr-tiles { gap: 3px; }
.qr.touch.narrow button.qr-bank { gap: 4px; padding: 0 4px; }
.qr.touch.narrow .qr-tile b { font-size: 12px; }
.qr.touch.narrow .qr-tile span { font-size: 8px; letter-spacing: -0.02em; }
.qr.touch button.qr-bank { min-height: 44px; gap: 6px; padding: 0 7px; }
.qr.touch .qr-title { font-size: 16px; }
.qr.touch .qr-rail { height: 16px; }
@media (prefers-reduced-motion: reduce) { .qr-pip { transition: none; } }
`

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, html = '') => {
  const node = document.createElement(tag)
  node.className = className
  node.innerHTML = html
  return node
}

export function deckView(on: DeckHandlers): DeckViewHandle {
  document.head.append(Object.assign(document.createElement('style'), { textContent: CSS }))
  const root = el('div', 'qr')
  root.hidden = true
  root.setAttribute('role', 'group')
  root.setAttribute('aria-label', 'Quick radio')
  root.dataset.vxSurface = 'hardware'

  const key = (className: string, hit: string, html: string, press: () => void) => {
    const b = el('button', className, html)
    b.type = 'button'
    // What a finger let go over (quick-radio.ts) and what a check asks for.
    b.dataset.qr = hit
    b.addEventListener('click', press)
    return b
  }
  const bank = (source: QuickSource, long: string, short: string, legend: string) =>
    key('qr-key qr-bank', source, `<i class="qr-lens"></i><span class="long">${long}</span><span class="short">${short}</span><kbd>${legend}</kbd>`, () => on.source(source))
  const fm = bank('fm', 'FM', 'FM', '↑')
  const yt = bank('youtube', 'YOUTUBE', 'YT', '↓')
  const banks = el('div', 'qr-banks')
  banks.append(fm, yt)

  let index = 0
  let count = 0
  const prev = key('qr-key qr-step', 'prev', '<kbd></kbd>‹', () => on.step(-1))
  prev.setAttribute('aria-label', 'Previous station')
  const next = key('qr-key qr-step', 'next', '<kbd></kbd>›', () => on.step(1))
  next.setAttribute('aria-label', 'Next station')
  const tiles = el('div', 'qr-tiles')
  const slots = [-1, 0, 1].map((offset) => {
    const b = key(offset ? 'qr-tile' : 'qr-tile mid', `tile${offset}`, '', () => on.select((index + offset + count) % count))
    tiles.append(b)
    return b
  })
  const wheel = el('div', 'qr-wheel')
  wheel.append(prev, tiles, next)

  const power = key('qr-key qr-power', 'power', '<kbd></kbd><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v8M6.5 6.5a8 8 0 1 0 11 0"/></svg><span>RADIO</span><i class="qr-groove"></i>', () => on.power())

  const row = el('div', 'qr-row')
  row.append(banks, wheel, power)
  const pip = el('i', 'qr-pip')
  const rail = el('div', 'qr-rail')
  rail.append(pip)
  const title = el('div', 'qr-title')
  const sub = el('div', 'qr-sub')
  const read = el('div', 'qr-read')
  read.setAttribute('aria-live', 'polite')
  read.append(title, sub)
  root.append(row, el('div', 'qr-bar'), rail, read)
  // A press on the deck takes no focus and is not the world's.
  root.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation() })

  // A finger swiped along the tiles steps through them.
  let from: number | null = null
  tiles.addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch') from = e.clientX })
  tiles.addEventListener('pointerup', (e) => {
    if (from !== null && Math.abs(e.clientX - from) > 36) { e.preventDefault(); on.step(e.clientX < from ? 1 : -1) }
    from = null
  })
  tiles.addEventListener('pointercancel', () => { from = null })
  document.body.append(root)

  const fill = (b: HTMLButtonElement, entry: QuickEntry) => {
    if (b.dataset.id === entry.id) return
    b.dataset.id = entry.id
    b.style.setProperty('--art', entry.accent)
    b.setAttribute('aria-label', `${entry.freq} ${entry.name}`.trim())
    const freq = Object.assign(document.createElement('b'), { textContent: entry.freq })
    const name = Object.assign(document.createElement('span'), { textContent: entry.name })
    b.replaceChildren(freq, name)
    if (entry.artwork) b.prepend(Object.assign(document.createElement('img'), { src: entry.artwork, alt: '' }))
  }

  const theme = () => {
    let saved = false
    try { saved = !!localStorage.getItem(HARDWARE_BUILD_KEY) } catch { /* blocked storage: the stock smoked deck */ }
    root.toggleAttribute('data-themed', saved)
    if (!saved) return
    // The builds' materials are the kit's stylesheet; the realm's settings link it, and a page without them may not have.
    if (!document.querySelector('link[href$="voxelmorphism.css"]')) document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('../kit/voxelmorphism.css', import.meta.url).href }))
    applyHardwareBuild(root)
  }

  /** On a phone the deck keeps clear of the map, the dial and the top keys: between them lying down, under them upright. */
  const place = (touch: boolean) => {
    root.style.top = root.style.left = root.style.width = ''
    root.classList.remove('narrow')
    if (!touch) return
    const boxes = [...document.querySelectorAll('#minimap, #where, [data-panel="drive-hud"] > :not(.dh-cam, .dh-note), .drive-util, #realm .fold, [data-panel="phone-trigger"], [data-panel="radio-trigger"], .police-hud .ph-wanted')]
      .map((n) => n.getBoundingClientRect()).filter((r) => r.width && r.height && r.top < innerHeight * 0.4)
    if (!boxes.length) return
    if (innerWidth > innerHeight) {
      const from = Math.max(0, ...boxes.filter((r) => r.left + r.width / 2 < innerWidth / 2).map((r) => r.right)) + 8
      const to = Math.min(innerWidth, ...boxes.filter((r) => r.left + r.width / 2 >= innerWidth / 2).map((r) => r.left)) - 8
      // 260 px still gives every key a thumb's width.
      if (to - from >= 260) {
        root.style.width = `${Math.min(400, to - from)}px`
        root.classList.toggle('narrow', to - from < 340)
        root.style.left = `${(from + to) / 2}px`
        root.style.top = 'calc(env(safe-area-inset-top, 0px) + 6px)'
        return
      }
    }
    root.style.top = `${Math.max(...boxes.map((r) => r.bottom)) + 8}px`
  }

  return {
    render(view) {
      const opening = root.hidden
      const touch = view.via === 'touch'
      root.hidden = false
      if (opening) {
        theme()
        root.classList.toggle('touch', touch)
        place(touch)
        prev.querySelector('kbd')!.textContent = actions.glyph('radioPrevTrack', 'keyboard')
        next.querySelector('kbd')!.textContent = actions.glyph('radioNextTrack', 'keyboard')
        power.querySelector('kbd')!.textContent = actions.glyph(view.context === 'drive' ? 'radio' : 'radioNext', 'keyboard')
      }
      index = view.index
      count = view.entries.length
      root.toggleAttribute('data-on', view.on)
      root.dataset.focus = view.focus
      fm.setAttribute('aria-pressed', String(view.source === 'fm'))
      yt.setAttribute('aria-pressed', String(view.source === 'youtube'))
      yt.disabled = !view.youtube
      power.setAttribute('aria-pressed', String(view.on))
      power.setAttribute('aria-label', 'Radio power')
      slots.forEach((b, i) => {
        // With two entries the left tile would repeat the right one.
        b.hidden = !count || (i === 0 && count < 3) || (i === 2 && count < 2)
        if (!b.hidden) fill(b, view.entries[(index + i - 1 + count) % count])
      })
      const entry = view.entries[index]
      pip.style.left = `${count ? ((index + 0.5) / count) * 100 : 50}%`
      title.textContent = entry ? (entry.freq ? `${entry.freq} · ${entry.name}` : entry.name) : 'No stations'
      sub.textContent = [entry?.subtitle, view.track].filter(Boolean).join(' · ')
    },
    hide() { root.hidden = true },
  }
}
