import { actions } from '../../../../engine/page/actions.ts'
import type { Dare, RoamHud } from './free-roam.ts'
import { DRIFT_ZONE, entry, type Spot } from './free-roam-spots.ts'
import type { Hud } from '../../../../engine/page/hud.ts'
import { EVENT_BANNER_SLOT, eventBannerView, loadSpeedUnit, renderEventBanner, speedInUnit, speedUnitLabel, type SpeedUnit } from '../../../../engine/page/hud-shell.ts'
import { PAD, type Input } from '../../../../engine/page/input.ts'
import { along } from './street-course.ts'

const names = { air: 'Jump', drift: 'Drift', speed: 'Speed trap' }

function value(spot: Spot, n: number, unit: SpeedUnit) {
  return spot.kind === 'speed' ? speedInUnit(n / 3.6, unit) + ' ' + speedUnitLabel(unit).toLowerCase() : Math.round(n * 10) / 10 + ' m'
}

export function dareLine(d: Dare, best: number, unit: SpeedUnit) {
  const s = d.spot, goal = names[s.kind] + ' ' + value(s, s.target, unit)
  if (d.message) return d.message
  switch (d.phase) {
    case 'offer': return goal + (best ? ' · Best ' + value(s, best, unit) : '')
    case 'loading':
    case 'settling': return 'Lining up'
    case 'ready': return 'Go! · ' + goal
    case 'running':
      if (s.kind === 'drift' && d.distance <= 0) return d.distance < -DRIFT_ZONE ? 'Straighten up' : 'Slide now · ' + s.target + ' m'
      if (s.kind === 'air' && d.distance <= 0) return 'Land on your wheels'
      return goal + ' · ' + d.distance + ' m ahead'
    case 'bank': return value(s, d.score, unit) + ' · Keep it clean'
    case 'result': {
      const score = value(s, d.score, unit)
      if (d.score < s.target) {
        const target = value(s, s.target, unit)
        const hint = score === target ? 'Just under ' + target : score + ' · Aim for ' + target
        return d.pb ? 'New best · ' + hint : hint
      }
      return d.pb ? 'New best · ' + score : score + ' · Best ' + value(s, best, unit)
    }
  }
}

export function roamHud(hud: Hud, input: Input, retry: () => void, cancel: () => void): RoamHud {
  const panel = hud.panel('free-roam')
  panel.dataset.hudClear = ''
  panel.dataset.slot = EVENT_BANNER_SLOT
  panel.dataset.vxSurface = 'hardware'
  panel.dataset.vxGpuReady = ''
  panel.hidden = true
  panel.innerHTML = `<div class="vx-event-banner vx-machined" data-vx-glass data-vx-depth="3"><span class="vx-event-banner-title"></span><span class="vx-event-banner-detail"></span></div>
    <div class="nb-actions"><button class="vx-hw-key" data-vx-kind="main" type="button"></button><button class="vx-hw-key" type="button"></button></div>`
  const strip = panel.querySelector<HTMLElement>('.vx-event-banner')!
  const [again, leave] = panel.querySelectorAll('button')
  again.onclick = retry
  leave.onclick = cancel
  let pop: (() => void) | null = null, shown = ''
  return {
    wipeout(spot) { hud.notice(spot.name + ' · Wipeout', 3000) },
    show(d, best, wanted) {
      const loading = d.phase === 'loading' || d.phase === 'settling'
      const offer = d.phase === 'offer'
      const key = input.device === 'touch' ? '' : (input.device === 'pad' ? PAD.down : actions.glyph('interact', 'keyboard')) + ' · '
      const button = key + (offer ? 'Line up' : 'Retry')
      const close = offer ? 'Later' : d.phase === 'result' ? 'Done' : 'Cancel'
      const detail = dareLine(d, best, loadSpeedUnit())
      const signature = d.spot.id + d.phase + detail + button + close + wanted
      if (signature === shown) return
      shown = signature
      panel.hidden = false
      panel.dataset.phase = d.phase
      renderEventBanner(strip, eventBannerView({ tone: 'stunt', headline: d.spot.name, detail }, 0))
      again.textContent = button
      again.hidden = wanted || loading
      leave.textContent = close
      pop ??= input.push({
        name: 'street-dare', keepHeld: true,
        key(code, event) {
          if (!actions.matches('interact', code) || again.hidden) return false
          if (!event.repeat) retry()
          return true
        },
        padNav(action) {
          if (action !== 'down' || again.hidden) return false
          retry()
          return true
        },
        cancel,
      })
    },
    hide() {
      panel.hidden = true
      shown = ''
      pop?.()
      pop = null
    },
    map(ctx, map, spot, open, active) {
      const aim = along(spot, entry(spot)), start = map.project(spot.x, spot.z), end = map.project(aim.x, aim.z)
      const ink = open ? '#7deed1' : '#ffb266'
      ctx.save()
      ctx.lineWidth = 2
      ctx.strokeStyle = ink
      if (start && end && (active || spot.cut)) {
        ctx.setLineDash([4, 4])
        ctx.beginPath()
        ctx.moveTo(start[0], start[1])
        ctx.lineTo(end[0], end[1])
        if (spot.cut) {
          const exit = along(spot, spot.cut.scaffold), p = map.project(exit.x, exit.z)
          if (p) ctx.lineTo(p[0], p[1])
        }
        ctx.stroke()
        ctx.setLineDash([])
      }
      const point = active ? end : start
      if (point && point[0] >= 11 && point[1] >= 11 && point[0] <= map.width - 11 && point[1] <= map.height - 11 &&
        Math.hypot(point[0] - map.width / 2, point[1] - map.height / 2) > 20 &&
        Math.hypot(point[0] - map.northX, point[1] - map.northY) > 20) {
        ctx.translate(point[0], point[1])
        ctx.beginPath()
        ctx.arc(0, 0, 9, 0, Math.PI * 2)
        ctx.fillStyle = '#172025'
        ctx.fill()
        ctx.stroke()
        ctx.beginPath()
        if (spot.kind === 'air') { ctx.moveTo(-5, 3); ctx.lineTo(4, -3); ctx.lineTo(4, 3); ctx.closePath() }
        else if (spot.kind === 'drift') {
          for (const x of [-2, 2]) { ctx.moveTo(x, 5); ctx.bezierCurveTo(x + 7, 0, x - 7, 0, x, -5) }
        } else {
          for (const x of [-4, 1]) { ctx.moveTo(x, 4); ctx.lineTo(x + 4, 0); ctx.lineTo(x, -4) }
        }
        ctx.stroke()
      }
      ctx.restore()
    },
  }
}
