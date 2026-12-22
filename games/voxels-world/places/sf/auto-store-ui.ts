// What a player sees in an Auto Store (#1088, #1335, auto-stores.ts): the Car Podium's choices for a visitor (the car,
// its colour and six finishes via the shared curated Paint & Finish selector, paint.ts) and none of its workshop ones, with Buy and Test
// Drive, aligned with the v1 machined anodized-graphite + Golden Gate Vermilion chassis. A native dialog, so keys, a
// pad (d-pad, A, B) and touch all work it; the picture beside it can be dragged to turn round the car.
// Strictly erasable TypeScript.
import { BUY_NOTE, STORE_CARS, dollars, sells, type StoreView } from './auto-stores.ts'
import { brandForCar } from '../../../../engine/page/brands.ts'
import { paintPicker, paintPickerCss, paintPickerHtml, type Respray } from '../../../../engine/page/paint.ts'
import { getActiveAppHsm } from '../../../../engine/runtime/app-hsm.ts'

export const AUTO_STORE_STYLE = /* css */ `
#auto-store { position: fixed; inset: 0 max(14px, env(safe-area-inset-right, 0px)) 0 auto; margin: auto 0 auto auto; padding: 0; border: 0; background: transparent; color: inherit;
  inline-size: min(368px, calc(100vw - 28px)); max-block-size: calc(100dvh - 28px); overflow: visible; }
#auto-store::backdrop { background: transparent; }
#auto-store *, #auto-store *::before, #auto-store *::after { box-sizing: border-box; }
#auto-store .card { box-sizing: border-box; display: flex; flex-direction: column; gap: 9px; max-block-size: calc(100dvh - 28px); overflow: hidden auto; overscroll-behavior: contain;
  padding: 15px 15px 13px;
  background: var(--vx-hw-glass, rgb(24 27 32 / 0.88));
  backdrop-filter: var(--vx-hw-glass-blur, blur(14px) saturate(1.15));
  -webkit-backdrop-filter: var(--vx-hw-glass-blur, blur(14px) saturate(1.15));
  box-shadow: 0 0 0 1px var(--vx-hw-rule, rgb(255 255 255 / 0.14)) inset, 0 1px 0 var(--vx-hw-rim-hi, rgb(255 255 255 / 0.22)) inset, 0 16px 36px rgb(0 0 0 / 0.56);
  font: 400 13px/1.35 var(--vx-font, system-ui, sans-serif); color: var(--vx-hw-ink, #eef2f6); }
#auto-store header { display: grid; gap: 2px; }
#auto-store h2 { margin: 0; font: 700 15px/1.15 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.08em; text-transform: uppercase; color: var(--vx-hw-ink, #f4f7fa); }
#auto-store p { margin: 0; }
#auto-store .where { font: 600 11px/1.2 var(--vx-font, system-ui, sans-serif); letter-spacing: 0.09em; text-transform: uppercase; color: var(--vx-hw-ink-dim, rgb(214 224 234 / 0.78)); }
#auto-store .balance { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
#auto-store .balance b { font-variant-numeric: tabular-nums; color: var(--vx-hw-ink, #f4f7fa); }
#auto-store .cars { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 5px; flex: none; }
@media (min-width: 641px) and (min-height: 680px) {
  #auto-store .card { gap: 7px; }
  #auto-store .cars { flex-shrink: 1; min-block-size: 94px; max-block-size: min(210px, 30dvh); overflow-y: auto; overscroll-behavior: contain; padding-inline-end: 4px; scrollbar-width: thin; }
}
#auto-store .cars label { position: relative; display: grid; gap: 1px; align-content: center; min-block-size: 44px; box-sizing: border-box; padding: 5px 8px; border-radius: 4px; cursor: pointer;
  background: var(--vx-hw-well, #0e1116); box-shadow: 0 0 0 1px var(--vx-hw-rule, rgb(255 255 255 / 0.14)) inset; }
#auto-store .cars label[hidden] { display: none; }
#auto-store .cars input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
#auto-store .cars label:has(input:checked) { background: var(--vx-hw-cap-on, #2e1d19); box-shadow: 0 0 0 1.5px var(--vx-vermilion, #ff4f24) inset, 0 0 8px var(--vx-vermilion-bounce, rgb(255 79 36 / 0.25)); }
#auto-store .cars label:has(input:focus-visible) { outline: 2px solid var(--vx-hw-focus, #f4f7fa); outline-offset: 2px; }
#auto-store .cars span { font-weight: 600; font-size: 12.5px; color: var(--vx-hw-ink, #f0f4f8); }
#auto-store .car-name { display: flex; align-items: center; gap: 5px; overflow-wrap: anywhere; }
#auto-store .cars small { font-size: 11.5px; color: var(--vx-hw-ink-dim, rgb(214 224 234 / 0.78)); font-variant-numeric: tabular-nums; }
#auto-store .paint-box { display: grid; gap: 9px; }
${paintPickerCss('#auto-store')}
#auto-store .finishes > label { min-block-size: 36px; }
#auto-store .said:empty { display: none; }
#auto-store .said { font-weight: 600; color: var(--vx-hw-accent-ink, #ff6a2e); padding-block-end: 4px; }
/* Side by side where both legends fit whole; where they do not (a narrow screen, a wider legend), one under the other. */
#auto-store .keys { display: flex; flex-wrap: wrap; gap: 8px; align-items: stretch; margin-block: 8px 6px; }
#auto-store .keys button { min-block-size: 44px; justify-content: center; inline-size: 100%; padding-inline: 8px; }
#auto-store .keys .vx-button { font-weight: 700; }
#auto-store .keys .vx-button[aria-disabled="true"] { --_on: var(--vx-ink, #1b1d2a); color: var(--_on); opacity: 0.9; }
#auto-store .keys .vx-button[aria-disabled="true"] .vx-label { opacity: 0.9; }
#auto-store .buy-wrap, #auto-store .drive-wrap { display: flex; flex: 1 1 auto; }
/* Reserve the description even when hidden so pointing at Buy never moves the keys. */
#auto-store .buy-note { padding: 8px 10px; border-radius: 5px; visibility: hidden;
  background: #0b1014; color: #eef4f7; border: 1px solid rgb(255 255 255 / 0.24); font-size: 12px; }
#auto-store .keys:has(.buy:is(:hover, :focus)) + .buy-note { visibility: visible; }
#auto-store .foot { display: flex; gap: 8px; margin-block-start: 8px; }
#auto-store .foot button { min-block-size: 40px; justify-content: center; }
#auto-store .foot .leave { flex: 1; }
/* (No hover on a touch screen: the note is said under the keys instead.) */
@media (hover: none) {
  #auto-store .buy-wrap { flex-basis: 100%; }
  #auto-store .buy-note { visibility: visible; }
}
@media (max-width: 640px), (pointer: coarse) and (orientation: portrait) {
  #auto-store { inset: auto max(10px, env(safe-area-inset-right, 0px)) max(10px, env(safe-area-inset-bottom, 0px)) max(10px, env(safe-area-inset-left, 0px)); margin: auto auto 0; inline-size: auto; max-inline-size: none; max-block-size: 58dvh; }
  #auto-store .card { max-block-size: 58dvh; }
  #auto-store .cars { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
html.auto-store-open :is(#cues, #aim, #ask, #tools, #boom, [data-panel="drive-hud"], [data-panel="stunts"], [data-panel="free-roam"], [data-panel="north-beach"], [data-panel="police"], #card, [data-panel="phone-trigger"], [data-panel="radio-trigger"], [data-panel="phone-toast"], #where, #minimap, #realm, [data-panel="living"], [data-panel="summon"], [data-panel="wand-take"], [data-panel="wand"], [data-panel="awp-scope"], [data-panel="hitmarker"]) { opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; }
`

/** The card's markup. Only what a shopper picks: no cameras, scenes, lights, optics or build line (the podium's workshop). */
export function autoStoreHtml(): string {
  const cars = STORE_CARS.map((c) => {
    const brand = brandForCar(c.model)
    const icon = brand ? `<img class="car-brand-mark" src="${brand.iconUrl}" alt="" width="18" height="18" loading="lazy">` : ''
    return `<label><input type="radio" name="auto-store-model" value="${c.model}"><span class="car-name">${icon}<span>${c.name}</span></span><small>${dollars(c.price)}</small></label>`
  }).join('')
  return /* html */ `
  <div class="card vx-machined">
    <i class="vx-bolt tl" aria-hidden="true"></i>
    <i class="vx-bolt tr" aria-hidden="true"></i>
    <i class="vx-bolt bl" aria-hidden="true"></i>
    <i class="vx-bolt br" aria-hidden="true"></i>
    <header><h2 class="name"></h2><p class="where"></p></header>
    <p class="balance"><span>Your money</span><b></b></p>
    <div class="cars" role="radiogroup" aria-label="Model">${cars}</div>
    <hr class="vx-groove" aria-hidden="true">
    <div class="paint-box">${paintPickerHtml({ name: 'auto-store', swatches: true })}</div>
    <p class="said" role="status"></p>
    <div class="keys">
      <span class="buy-wrap"><button class="vx-button buy" type="button" aria-describedby="auto-store-note"><span class="vx-label">Buy</span></button></span>
      <span class="drive-wrap"><button class="vx-button drive" type="button" data-vx-kind="main"><span class="vx-label">Test Drive</span></button></span>
    </div>
    <span class="buy-note" id="auto-store-note" role="tooltip">${BUY_NOTE}</span>
    <div class="foot">
      <button class="vx-button turn-left" type="button" aria-label="Turn the view left"><span class="vx-label">‹</span></button>
      <button class="vx-button turn-right" type="button" aria-label="Turn the view right"><span class="vx-label">›</span></button>
      <button class="vx-button leave" type="button"><span class="vx-label">Leave</span></button>
    </div>
  </div>`
}

export interface AutoStoreUiNeeds {
  pick(model: string): void
  paint(paint: Respray | null): void
  buy(): void
  testDrive(): void
  leave(): void
  /** Turns the eye round the car (radians). */
  turn(by: number): void
}

export interface AutoStoreUi {
  show(view: StoreView | null): void
  destroy(): void
}

/** One press of a turn key, and a drag's radians a pixel. */
const TURN_KEY = 0.35, TURN_DRAG = 0.006

export function autoStoreUi(n: AutoStoreUiNeeds, doc: Document = document): AutoStoreUi {
  const style = doc.createElement('style')
  style.textContent = AUTO_STORE_STYLE
  doc.head.append(style)
  const dialog = doc.createElement('dialog')
  dialog.id = 'auto-store'
  dialog.setAttribute('aria-label', 'Auto Store')
  dialog.innerHTML = autoStoreHtml()
  doc.body.append(dialog)
  const $ = <T extends Element>(sel: string) => dialog.querySelector(sel) as T
  const name = $<HTMLElement>('.name'), where = $<HTMLElement>('.where'), money = $<HTMLElement>('.balance b'), said = $<HTMLElement>('.said')
  const buy = $<HTMLButtonElement>('.buy'), drive = $<HTMLButtonElement>('.drive')
  const setButtonLabel = (btn: HTMLButtonElement, text: string): boolean => {
    // Update the kit's `.vx-label` span directly so `<canvas class="vx-canvas">` is never wiped by `.textContent`.
    const label = btn.querySelector<HTMLElement>(':scope > .vx-label') ?? btn
    if (label.textContent === text) return false
    label.textContent = text
    return true
  }
  const models = [...dialog.querySelectorAll<HTMLInputElement>('input[name="auto-store-model"]')]
  const picker = paintPicker($<HTMLElement>('.paint-box'), 'auto-store', () => n.paint(picker.colour || picker.finish !== null ? { colour: picker.colour, finish: picker.finish } : null))
  // A radio already picked fires `click` and no `change`: that is how a car that failed to come out is asked for again.
  let failed = false
  for (const m of models) {
    m.onchange = () => { if (m.checked) n.pick(m.value) }
    m.onclick = () => { if (failed && m.checked) n.pick(m.value) }
  }
  // Keyboard navigation may reveal only the button at the bottom of a scrolling card.
  buy.onfocus = () => {
    if (buy.matches(':focus-visible')) $<HTMLElement>('.buy-note').scrollIntoView({ block: 'nearest' })
  }
  buy.onclick = () => n.buy()
  drive.onclick = () => n.testDrive()
  $<HTMLButtonElement>('.leave').onclick = () => n.leave()
  $<HTMLButtonElement>('.turn-left').onclick = () => n.turn(-TURN_KEY)
  $<HTMLButtonElement>('.turn-right').onclick = () => n.turn(TURN_KEY)
  // Escape and a pad's B ask the dialog to close: that is leaving the store, which then closes it.
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); n.leave() })
  let expected = false
  dialog.addEventListener('close', () => { if (expected && !dialog.open) n.leave() })
  // A drag on the picture (the dialog's backdrop, whose events are the dialog's own) turns round the car.
  let dragging: number | null = null
  dialog.addEventListener('pointerdown', (e) => { if (e.target === dialog) { dragging = e.clientX; dialog.setPointerCapture?.(e.pointerId) } })
  dialog.addEventListener('pointermove', (e) => { if (dragging !== null) { n.turn((e.clientX - dragging) * TURN_DRAG); dragging = e.clientX } })
  for (const type of ['pointerup', 'pointercancel'] as const) dialog.addEventListener(type, () => { dragging = null })
  let kit: { adopt(root?: Element): void; refresh?(el: Element): void } | null = null
  const adoptDialog = () => {
    if (!kit || !dialog.open) return
    kit.adopt(dialog)
    const refresh = () => {
      if (!kit || !dialog.open) return
      kit.adopt(dialog)
      for (const el of dialog.querySelectorAll('.vx-button, .vx-toggle-group')) kit.refresh?.(el)
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refresh)
    else refresh()
  }
  void import(new URL('../../../../engine/kit/src/index.js', import.meta.url).href)
    .then((k: { adopt(root?: Element): void; refresh?(el: Element): void }) => { kit = k; if (dialog.open) adoptDialog() })
    .catch(() => {})

  return {
    show(v) {
      if (!v) {
        expected = false
        dragging = null
        if (dialog.open) dialog.close()
        doc.documentElement.classList.remove('auto-store-open')
        return
      }
      name.textContent = v.site.name
      where.textContent = v.site.street
      money.textContent = dollars(v.balance)
      failed = v.failed
      for (const m of models) {
        const here = sells(v.site, m.value)
        m.checked = m.value === v.model
        // (Off as well as out of sight: arrow keys and a pad step past it.)
        m.disabled = !here
        if (m.parentElement) m.parentElement.hidden = !here
      }
      const checked = models.find((m) => m.checked)
      picker.set(v.paint)
      const buyChanged = setButtonLabel(buy, v.owned ? 'Owned' : `Buy · ${dollars(v.price)}`)
      buy.setAttribute('aria-disabled', String(v.owned || v.balance < v.price))
      const driveChanged = setButtonLabel(drive, v.failed ? 'No car yet' : v.loading ? 'Bringing it out…' : 'Test Drive')
      drive.setAttribute('aria-disabled', String(v.loading || v.failed))
      said.textContent = v.failed ? 'That car couldn’t be brought out. Pick it again, or try another.' : v.said
      if (!expected) {
        expected = true
        doc.documentElement.classList.add('auto-store-open')
        getActiveAppHsm().releasePointerLock('auto-store')
        if (!dialog.open) dialog.showModal()
        adoptDialog()
        checked?.focus()
      } else if (kit && dialog.open) {
        if (buyChanged) kit.refresh?.(buy)
        if (driveChanged) kit.refresh?.(drive)
      }
      checked?.parentElement?.scrollIntoView?.({ block: 'nearest' })
    },
    destroy() {
      expected = false
      if (dialog.open) dialog.close()
      doc.documentElement.classList.remove('auto-store-open')
      dialog.remove()
      style.remove()
    },
  }
}
