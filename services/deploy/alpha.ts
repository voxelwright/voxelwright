// @ts-nocheck
// The early-alpha notice added by assemble.ts to published pages (#450). assemble.ts
// adds this script to each page it publishes, so the engine's and the site's own pages stay as they are. One origin,
// so one dismissal hides it on both. Beside the words is the owner's sign (alpha-sign.webp, published at
// /alpha-sign.webp); if it does not load, the words stand alone. To retire the notice: delete both files and their
// lines in assemble.ts.
//
// It is drawn with the Voxelmorphism kit both pages already load (the realm adds the sheet from its script, so the
// notice waits for the kit's tokens, up to a few seconds). Storage can be missing or refuse; then it simply shows.
// Never over the realm's failure screen: when the page marks itself failed (<html data-failed>, its WebGPU fallback),
// the notice is not added, or leaves if it already was.
// Never over active gameplay (#16): on a realm page (#realm / #first / #over / data-hud), it stays visible on the
// landing/first view (<html class="first">) and automatically hides once active gameplay, map picking, diving, or
// riding starts, while remaining visible on non-realm pages (blog, landing, 404). On narrow/phone screens it stays
// inside all safe-area insets and clear of mobile thumb keys and the Settings gear.
;(() => {
  const KEY = 'zahynailo-alpha-notice', SEEN = 'dismissed-1'
  const html = document.documentElement, body = document.body
  const dismissed = () => { try { return localStorage.getItem(KEY) === SEEN } catch { return false } }
  const failed = () => html.dataset.failed !== undefined
  const isRealm = () =>
    html.dataset.hud !== undefined ||
    !!(document.getElementById('realm') || document.getElementById('first') || document.getElementById('over'))
  const playing = () =>
    isRealm() && (
      !html.classList.contains('first') ||
      html.classList.contains('entry-going') ||
      html.classList.contains('map-open') ||
      html.classList.contains('map-dive') ||
      html.classList.contains('riding')
    )
  if (dismissed() || failed()) return

  const style = document.createElement('style')
  style.textContent = `
#alpha-notice { position: fixed; z-index: 50;
  inset-inline-end: max(16px, calc(env(safe-area-inset-right, 0px) + 12px));
  inset-block-end: max(16px, calc(env(safe-area-inset-bottom, 0px) + 12px));
  box-sizing: border-box;
  inline-size: min(var(--alpha-wide, 21rem), calc(100vw - max(16px, env(safe-area-inset-left, 0px) + 12px) - max(16px, env(safe-area-inset-right, 0px) + 12px)));
  margin: 0; padding: calc(var(--vx, 4px) * 4) calc(var(--vx, 4px) * 2) calc(var(--vx, 4px) * 4) calc(var(--vx, 4px) * 5);
  display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: calc(var(--vx, 4px) * 2);
  font: 400 0.875rem/1.45 var(--vx-font, system-ui, sans-serif); color: var(--vx-ink, #0a0f3d);
  background: var(--vx-reading-plate, var(--vx-chalk, #fbfcff)); border-inline-start: calc(var(--vx, 4px) * 2) solid var(--vx-signal, #fff600);
  box-shadow: calc(var(--vx, 4px) * 1) calc(var(--vx, 4px) * 1.25) 0 var(--vx-shadow, rgb(10 18 97 / 0.3));
  touch-action: manipulation; user-select: text; -webkit-user-select: text; }
#alpha-notice:has(img) { --alpha-wide: 25rem; grid-template-columns: auto minmax(0, 1fr) auto; column-gap: calc(var(--vx, 4px) * 3); }
#alpha-notice img { display: block; inline-size: 6rem; block-size: auto; }
#alpha-notice:has(img) > div { align-self: center; }
#alpha-notice[hidden],
html:not(.first)[data-hud] #alpha-notice,
html:not(.first):has(#realm, #first, #over) #alpha-notice,
html:is(.entry-going, .map-open, .map-dive, .riding) #alpha-notice,
body:has(#radio-picker[open]) #alpha-notice,
body:has(#realm .sky:not([hidden]), #first-credits:popover-open) #alpha-notice { display: none !important; }
#alpha-notice h2 { margin: 0 0 calc(var(--vx, 4px) * 1); font: 600 0.75rem/1.4 var(--vx-mono, ui-monospace, monospace); letter-spacing: 0.06em; text-transform: uppercase; }
#alpha-notice p { margin: 0; color: var(--vx-ink-quiet, #474d7a); text-wrap: pretty; }
/* A plain cap: the blog's printed caps (data-caps) leave no room for the cross on a key this small. */
#alpha-notice .vx-button.vx-close { margin: calc(var(--vx, 4px) * -1) 0 0; background: var(--vx-key, var(--vx-chalk, #fbfcff)); font-size: calc(var(--vx, 4px) * 10); touch-action: manipulation; }
@media (pointer: coarse), (max-width: 640px) {
  #alpha-notice {
    inset-inline-start: max(12px, calc(env(safe-area-inset-left, 0px) + 12px));
    inset-inline-end: max(12px, calc(env(safe-area-inset-right, 0px) + 12px));
    inset-block-end: max(12px, calc(env(safe-area-inset-bottom, 0px) + 12px));
    inline-size: auto; max-inline-size: 21rem; margin-inline: auto;
    padding: 10px 8px 10px 12px; font-size: 0.8125rem; line-height: 1.4;
  }
  #alpha-notice img { inline-size: 4rem; }
  /* On a realm screen, sit at top-left inside safe-area insets and clear of the Settings gear and all bottom thumb keys. */
  html[data-hud] #alpha-notice,
  html.first #alpha-notice,
  body:has(#realm, #first, #over) #alpha-notice {
    inset-block-start: max(12px, calc(env(safe-area-inset-top, 0px) + 12px), calc(var(--first-corner-bottom, 0px) + 8px));
    inset-block-end: auto;
    inset-inline-start: max(12px, calc(env(safe-area-inset-left, 0px) + 12px));
    inset-inline-end: calc(max(14px, env(safe-area-inset-right, 0px) + 14px) + 56px);
    margin-inline: 0;
  }
}
@media (prefers-reduced-motion: no-preference) { #alpha-notice { animation: alpha-in 320ms var(--vx-ease-out, ease-out) both; } }
@keyframes alpha-in { from { opacity: 0; translate: 0 8px; } }
`
  const box = document.createElement('aside')
  box.id = 'alpha-notice'
  box.setAttribute('aria-labelledby', 'alpha-notice-title')
  box.innerHTML = `<img src="/alpha-sign.webp" width="288" height="436" alt="Warning: building in public">
<div><h2 id="alpha-notice-title">Early alpha</h2>
<p>This realm is in active development. Things may break or change.</p></div>
<button class="vx-button vx-close" type="button" aria-label="Dismiss the notice">×</button>`
  const close = box.querySelector('button')
  // A load error does not bubble: caught on the way down. (The page's CSP refuses an onerror attribute.)
  box.addEventListener('error', (e) => e.target.remove(), true)
  // On a page that scrolls (the blog), room at its foot so the notice never covers its last lines.
  const scrolls = () => getComputedStyle(body).overflowY !== 'hidden'
  const room = (on: boolean) => { if (scrolls()) body.style.paddingBlockEnd = on ? `${box.offsetHeight + 32}px` : '' }
  const hide = () => { box.hidden = true; room(false) }
  let mounted = false
  const sync = () => {
    if (failed()) {
      if (box.isConnected) { box.remove(); room(false) }
      return
    }
    if (!mounted) return
    if (dismissed() || playing()) {
      if (!box.hidden) hide()
      return
    }
    if (box.hidden) { box.hidden = false; room(true) }
  }
  close.addEventListener('click', () => {
    hide()
    try { localStorage.setItem(KEY, SEEN) } catch {}
  })
  // The realm reads keys from the whole window: a key pressed on the notice is the notice's.
  box.addEventListener('keydown', (e) => e.stopPropagation())
  // A page kept from before the dismissal (back and forward, or loaded ahead) hides it when it is shown again.
  const recheck = () => sync()
  addEventListener('pageshow', recheck)
  document.addEventListener('visibilitychange', recheck)

  const started = performance.now()
  const show = () => {
    if (failed() || dismissed()) return
    const ready = getComputedStyle(html).getPropertyValue('--vx').trim() !== ''
    if (!ready && performance.now() - started < 4000) return void setTimeout(show, 100)
    if (dismissed() || failed()) return
    if (!style.isConnected) document.head.append(style)
    mounted = true
    const hiddenNow = playing()
    box.hidden = hiddenNow
    body.append(box)
    room(!hiddenNow)
  }
  // The page can fail or enter active gameplay at any time after this script runs: stay in sync.
  new MutationObserver(sync).observe(html, { attributes: true, attributeFilter: ['data-failed', 'class', 'data-hud'] })
  new MutationObserver(sync).observe(body, { childList: true })
  show()
})()
