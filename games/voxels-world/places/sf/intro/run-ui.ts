import { actions, type InputDevice } from '../../../../../engine/page/actions.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import { EVENT_BANNER_SLOT, eventBannerView, renderEventBanner } from '../../../../../engine/page/hud-shell.ts'
import type { Sound } from '../../../../../engine/page/sound/sound.ts'
import { BAY_NEAR_M, CLEAR_S, FORK_M, HIDDEN_S, PINNED_S, type BayRun } from './act-zero.ts'
import { GATES, PINCER_M } from './pressure.ts'
import { createScanner } from './radio.ts'

const steerGlyphs = (device: InputDevice) => device === 'pad' ? 'LS  ·  RT / LT' : device === 'touch' ? 'Steer  ·  Gas' : actions.glyph('moveLeft', device) + ' ' + actions.glyph('moveRight', device) + '  ·  ' + actions.glyph('moveForward', device)

export function drivingPrompt(run: BayRun, m: number, fromEnd: number, device: InputDevice) {
  if (run.failure) return [run.failure === 'wreck' ? 'Car wrecked' : 'Boxed in', 'Back behind the wheel']
  const { stage, side } = run.press, from = side < 0 ? 'left' : 'right'
  if (stage === 'box') return ['Boxing you in', 'Brake hard and go around']
  if (run.pinned >= 1) return ['Cops closing in', 'Move now  ·  ' + Math.max(1, Math.ceil(PINNED_S - run.pinned)) + ' s']
  const boost = 'Hold ' + (device === 'pad' ? 'B / ○' : actions.glyph('sprint', device)), learning = run.scene === 'boost' && !run.boosted
  // Pulling away is the answer to a cruiser alongside, and this is the one place that says how.
  if (stage === 'flank' && learning) return [boost, 'Burn past the cruiser on your ' + from]
  if (stage === 'flank') return ['Cruiser on your ' + from, 'Change lanes, brake or pull away']
  if (stage === 'squeeze') return ['Shake them off', 'Brake hard or shove ' + from]
  if (run.scene === 'bridge') {
    if (run.slowAhead) return ['Slow cruiser ahead', 'Pass on the right']
    if (fromEnd < 120) return ['Keep left', 'Fremont St  ·  ' + Math.max(10, Math.ceil(fromEnd / 10) * 10) + ' m']
    if (m >= FORK_M && fromEnd > 300) return ['Ease off', 'Follow the bend downtown']
    if (m >= FORK_M) return ['Downtown', 'Follow the ramp to Fremont St']
    const gate = GATES.find((g) => m > g.at - 115 && m < g.at - 4)
    if (gate) return [steerGlyphs(device), gate.side < 0 ? 'Gap on the right' : 'Gap on the left']
    if (m > PINCER_M) return ['Take right lane', 'Beat the cruiser to the exit  ·  ' + Math.ceil((FORK_M - m) / 10) * 10 + ' m']
    if (m > FORK_M - 525) return ['Take right lane', 'Downtown exit  ·  ' + Math.ceil((FORK_M - m) / 10) * 10 + ' m']
    return [steerGlyphs(device), 'Get off the bridge']
  }
  if (run.scene === 'boost') return learning ? [boost, 'Burn past the roadblock'] : ['Boost', 'Get off the main grid']
  if (run.scene === 'garage') return ['Mack’s Bay 2', run.toBay < BAY_NEAR_M ? 'Pull into Avenue Body Shop' : 'Follow the map to South Van Ness']
  // A gap between two buildings is not a hiding place: told to stay low there, a driver slows down in the open street.
  if (run.unseen >= HIDDEN_S && (run.lost === 0 || run.lost >= CLEAR_S)) return ['Out of sight', 'Stay low until the sweep passes']
  if (run.lost > 0) return ['Evading', 'Stay hidden  ·  ' + Math.max(1, Math.ceil(CLEAR_S - run.lost)) + ' s']
  return ['Break line of sight', 'Lose the cops in the alleys']
}

export function openingHud(hud: Hud, device: () => InputDevice, sound: () => Sound | null, skip: () => void) {
  const panel = hud.panel('bay-run')
  panel.dataset.hudClear = ''
  panel.dataset.slot = EVENT_BANNER_SLOT
  panel.dataset.vxSurface = 'hardware'
  panel.dataset.vxGpuReady = ''
  panel.innerHTML = `<div class="vx-event-banner vx-machined" data-vx-glass data-vx-depth="3"><span class="vx-event-banner-title"></span><span class="vx-event-banner-detail"></span></div>
    <button class="vx-hw-key" type="button" aria-label="Skip intro and enter free roam">Skip</button>
    <div class="scanner vx-machined sm" data-vx-glass data-vx-depth="3" role="status" hidden><b></b> <span></span></div>`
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
      const progress = run.pinned >= 1 ? Math.min(1, Math.round((run.pinned / PINNED_S) * 100) / 100)
        : run.scene === 'hide' && run.lost > 0 ? Math.min(1, Math.round((run.lost / CLEAR_S) * 100) / 100) : -1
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
