import { actions, type InputDevice } from '../../../../../engine/page/actions.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import { EVENT_BANNER_SLOT, eventBannerView, renderEventBanner } from '../../../../../engine/page/hud-shell.ts'
import type { Sound } from '../../../../../engine/page/sound/sound.ts'
import { BARRIER_M, CLEAR_S, FORK_M, type BayRun } from './act-zero.ts'
import { createScanner } from './radio.ts'

export function drivingPrompt(run: BayRun, m: number, fromEnd: number, device: InputDevice) {
  if (run.failure) return [run.failure === 'wreck' ? 'Car wrecked' : 'Boxed in', 'Back to the bridge']
  if (run.scene === 'bridge') {
    if (fromEnd < 120) return ['Keep left', 'Fremont St  ·  ' + Math.max(10, Math.ceil(fromEnd / 10) * 10) + ' m']
    if (m >= FORK_M && fromEnd > 300) return ['Ease off', 'Follow the bend downtown']
    if (m >= FORK_M) return ['Downtown', 'Follow the ramp to Fremont St']
    if (m > FORK_M - 525) return ['Exit right', 'Downtown  ·  ' + Math.ceil((FORK_M - m) / 10) * 10 + ' m']
    const steer = device === 'pad' ? 'LS  ·  RT / LT' : device === 'touch' ? 'Steer  ·  Gas' : actions.glyph('moveLeft', device) + ' ' + actions.glyph('moveRight', device) + '  ·  ' + actions.glyph('moveForward', device)
    return [steer, m > BARRIER_M - 115 && m < BARRIER_M - 4 ? 'Gap on the right' : 'Get off the bridge']
  }
  if (run.scene === 'boost') return run.boosted ? ['Boost', 'Get off the main grid'] : ['Hold ' + (device === 'pad' ? 'B / ○' : actions.glyph('sprint', device)), 'Burn past the roadblock']
  if (run.scene === 'garage') return ['Mack’s Bay 2', 'Pull into Avenue Body Shop']
  if (!run.seen && (run.lost === 0 || run.lost >= CLEAR_S)) return ['Out of sight', 'Stay low until the sweep passes']
  if (run.lost > 0) return ['Evading', 'Stay hidden  ·  ' + Math.max(1, Math.ceil(CLEAR_S - run.lost)) + ' s']
  return ['Break line of sight', 'Lose the Hawks in the alleys']
}

export function openingHud(hud: Hud, device: () => InputDevice, sound: () => Sound | null, skip: () => void) {
  const panel = hud.panel('bay-run')
  panel.dataset.hudClear = ''
  panel.dataset.slot = EVENT_BANNER_SLOT
  panel.innerHTML = `<div class="vx-event-banner"><span class="vx-event-banner-title"></span><span class="vx-event-banner-detail"></span></div>
    <button type="button" aria-label="Skip intro and enter free roam">Skip</button>
    <div class="scanner" role="status" hidden><b></b> <span></span></div>`
  const strip = panel.querySelector<HTMLElement>('.vx-event-banner')!
  const button = panel.querySelector('button')!
  const sub = panel.querySelector<HTMLElement>('.scanner')!
  const name = sub.querySelector('b')!, text = sub.querySelector('span')!
  button.onclick = skip
  const scanner = createScanner(sound, (who, line) => {
    name.textContent = who === 'Mack' ? 'Mack · Phone' : who
    text.textContent = line
    sub.hidden = !line
  })
  panel.hidden = true
  let lastHeadline = '', lastDetail = '', lastProgress = -1
  return {
    cue: scanner.cue,
    get onAir() { return scanner.onAir },
    unavailable() {
      scanner.reset()
      panel.hidden = false
      lastHeadline = 'Bridge unavailable'; lastDetail = 'Skip to free roam'; lastProgress = -1
      renderEventBanner(strip, eventBannerView({ tone: 'mission', headline: lastHeadline, detail: lastDetail }, 0))
    },
    frame(dt: number, run: BayRun, metres: number, fromEnd: number) {
      scanner.frame(dt, run.seen)
      panel.hidden = false
      const [headline, detail] = drivingPrompt(run, metres, fromEnd, device())
      const progress = run.scene === 'hide' && run.lost > 0 ? Math.min(1, Math.round((run.lost / CLEAR_S) * 100) / 100) : -1
      if (headline !== lastHeadline || detail !== lastDetail || progress !== lastProgress) {
        lastHeadline = headline; lastDetail = detail; lastProgress = progress
        renderEventBanner(strip, eventBannerView({ tone: 'mission', headline, detail, ...(progress >= 0 ? { progress } : {}) }, 0))
      }
    },
    destroy() {
      scanner.reset()
      panel.hidden = true
      lastHeadline = ''; lastDetail = ''; lastProgress = -1
      button.onclick = null
      panel.replaceChildren()
    },
  }
}

export type OpeningHud = ReturnType<typeof openingHud>
