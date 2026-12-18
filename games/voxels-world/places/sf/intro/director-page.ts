// The page's side of the director: the title over the cold open, what counts as a fresh press, and the sim clock's rate.
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import { isReducedMotion } from '../../../../../engine/page/hud-shell.ts'
import { introBeats } from './beats.ts'
import { createDirector, type Director, type DirectorHost } from './director.ts'

// The HUD waits while the take runs, but not Skip and not the radio's captions. The title stands in the open sky on
// the left, over the skyline and clear of both cruisers (low on the left it lay on one); the bars give the take its own frame, leave with it, and
// stay under the HUD's layer (#over), so they never cover Skip or a caption.
const style = /* css */ `
html[data-intro-open] :is(#where,#realm,#aim,#tools,#minimap,#card,#cues,[data-panel]:not([data-panel="bay-run"])),
html[data-intro-open] [data-panel="bay-run"] .vx-event-banner { opacity:0 !important }
:is(#where,#minimap,[data-panel]) { transition:opacity .35s ease-out }
#bay-title { position:fixed; inset:0; z-index:4; pointer-events:none; overflow:hidden; color:#fff6e6; font-family:var(--vx-font,system-ui) }
#bay-title::before,#bay-title::after { content:""; position:absolute; left:0; right:0; height:clamp(0px,calc((100vh - 100vw / 2.39) / 2),9vh); background:#000; transition:transform .5s cubic-bezier(.4,0,.2,1) }
#bay-title::before { top:0 } #bay-title::after { bottom:0 }
#bay-title:is(.plain,.out)::before { transform:translateY(-100%) } #bay-title:is(.plain,.out)::after { transform:translateY(100%) }
#bay-title > div { position:absolute; left:max(6vw,env(safe-area-inset-left)); top:max(15vh,calc(env(safe-area-inset-top) + 11vh)); text-shadow:0 2px 18px #0b1420b8,0 1px 2px #0b1420cc; transition:opacity .3s ease-out }
@media (max-aspect-ratio:1/1) { #bay-title > div { top:26vh } }
#bay-title span { display:block; font:600 clamp(13px,1.9vh,20px)/1.3 var(--vx-font,system-ui) }
#bay-title strong { display:block; max-width:9em; margin-top:.12em; font-weight:700; font-size:clamp(38px,min(9.5vh,11vw),112px); line-height:.94; letter-spacing:-.035em; text-wrap:balance }
#bay-title.in > div { animation:bay-title .55s cubic-bezier(.2,.8,.2,1) both }
#bay-title.out > div { opacity:0 }
@keyframes bay-title { from { opacity:0; transform:translateY(14px) } }
#bay-title.plain > div { animation:none; transition:none }
@media (prefers-reduced-motion:reduce) { #bay-title *,#bay-title::before,#bay-title::after { animation:none !important; transition:none !important } }
html[data-vx-motion="reduce"] #bay-title :is(div,span,strong) { animation:none !important; transition:none !important }
html:is(.drawer,.map-open,.phone-open,.choosing) #bay-title { visibility:hidden }
`

function titleCard() {
  let root: HTMLElement | null = null, gone = 0
  return (show: 'wide' | 'plain' | null) => {
    clearTimeout(gone)
    if (show) {
      root?.remove()
      root = document.createElement('section')
      root.id = 'bay-title'
      root.className = show === 'wide' ? 'in' : 'plain'
      root.innerHTML = `<style>${style}</style><div><span>San Francisco, 6:29 am</span><strong>The Bay Bridge Run</strong></div>`
      document.body.append(root)
      return
    }
    if (!root) return
    const old = root
    old.classList.add('out')
    gone = window.setTimeout(() => { old.remove(); if (root === old) root = null }, 600)
  }
}

/** A key going down now (not one held since before, which only repeats), a pointer, or a pad's button. */
function freshPress(fn: () => void): () => void {
  const key = (e: KeyboardEvent) => { if (!e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) fn() }
  const buttons = () => {
    let n = 0
    for (const pad of navigator.getGamepads?.() ?? []) if (pad) for (const b of pad.buttons) if (b.pressed || b.value > 0.4) n++
    return n
  }
  let down = buttons()
  const poll = setInterval(() => { const n = buttons(); if (n > down) fn(); down = n }, 33)
  addEventListener('keydown', key, true)
  addEventListener('pointerdown', fn, true)
  return () => { clearInterval(poll); removeEventListener('keydown', key, true); removeEventListener('pointerdown', fn, true) }
}

type PageHost = Pick<DirectorHost, 'pose' | 'car' | 'fov' | 'setFov' | 'shot' | 'setShot'>

export function pageDirector(host: PageHost, query: URLSearchParams): Director {
  const card = titleCard(), clock = getActiveSimClock(), root = document.documentElement
  // Kept on the page's root so that a check can walk through the take: set it to another second, or delete it to play on.
  if (query.has('introShot')) root.dataset.introShot = query.get('introShot') ?? ''
  const director = createDirector({
    pose: host.pose, car: host.car, fov: host.fov, setFov: host.setFov, shot: host.shot, setShot: host.setShot,
    setRate: (v) => clock.setRate('intro', v),
    reduced: isReducedMotion,
    title(show) {
      if (show === 'wide') root.dataset.introOpen = ''
      else delete root.dataset.introOpen
      card(show)
    },
    press: freshPress,
    now: () => performance.now(),
    later(fn, ms) { const id = setTimeout(fn, ms); return () => clearTimeout(id) },
    emit: introBeats.emit,
    freeze() { const s = root.dataset.introShot; return s ? Number(s) || 0 : null },
  })
  const off = introBeats.on(director.hear)
  return {
    get mode() { return director.mode },
    holding: director.holding, covered: director.covered, reveal: director.reveal, hear: director.hear,
    destroy() { off(); director.destroy() },
  }
}
