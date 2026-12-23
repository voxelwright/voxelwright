import type { Hud } from '../../../../engine/page/hud.ts'
import type { RunResult } from './north-beach.ts'
import { EXIT, GATE, PALMS, JUMP_POINT, TURN } from './north-beach-course.ts'
import type { StreetRecords } from '../../../../engine/page/street-records.ts'
import { EVENT_BANNER_SLOT, eventBannerView, renderEventBanner } from '../../../../engine/page/hud-shell.ts'

export function runTime(seconds: number) {
  const tenths = Math.round(seconds * 10)
  return Math.floor(tenths / 600) + ':' + ((tenths % 600) / 10).toFixed(1).padStart(4, '0')
}

/** The turn, ramp and road re-entry. The solid route stays available for
 * gentle deliveries. Never draw the shortcut over a driver outside the area. */
export const squareMap = (ctx: CanvasRenderingContext2D, map: Parameters<StreetRecords['mapLayer']>[1], running: boolean, open: boolean) => {
  const a = map.project(TURN.x, TURN.z), b = map.project(JUMP_POINT.x, JUMP_POINT.z), c = map.project(EXIT.x, EXIT.z)
  ctx.save()
  const colour = open ? '#7deed1' : '#ffba6a'
  ctx.lineWidth = 2.4
  if (running && a && b && c) {
    ctx.beginPath()
    const palm = map.project(PALMS.x, PALMS.z), gate = map.project(GATE.x, GATE.z)
    ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1])
    if (palm && gate) { ctx.lineTo(palm[0], palm[1]); ctx.lineTo(gate[0], gate[1]) }
    ctx.lineTo(c[0], c[1])
    ctx.setLineDash([5, 4])
    ctx.strokeStyle = colour
    ctx.stroke()
    ctx.setLineDash([])
  }
  for (const [p,jump] of [[a,false],[b,true]] as const) {
    if (!p || p[0] < 10 || p[1] < 10 || p[0] > map.width - 10 || p[1] > map.height - 10 ||
        Math.hypot(p[0] - map.width / 2, p[1] - map.height / 2) < 18 ||
        Math.hypot(p[0] - map.northX, p[1] - map.northY) < 18) continue
    ctx.save()
    ctx.translate(p[0],p[1])
    ctx.beginPath()
    ctx.arc(0,0,8.5,0,Math.PI * 2)
    ctx.fillStyle = '#172025'
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = colour
    ctx.stroke()
    ctx.beginPath()
    if (jump) {
      ctx.moveTo(-5,3); ctx.lineTo(4,-3); ctx.lineTo(4,3); ctx.closePath()
    } else {
      ctx.moveTo(-3,5); ctx.bezierCurveTo(6,0,-6,0,3,-5)
      ctx.moveTo(0,5); ctx.bezierCurveTo(9,0,-3,0,6,-5)
    }
    ctx.stroke()
    ctx.restore()
  }
  ctx.restore()
}

export function runBanner(hud: Hud, view: () => void, start: () => void, stop: () => void, gear: () => void, cargo: () => void) {
  const panel = hud.panel('north-beach')
  panel.dataset.hudClear = ''
  panel.dataset.slot = EVENT_BANNER_SLOT
  panel.dataset.vxSurface = 'hardware'
  panel.dataset.vxGpuReady = ''
  panel.hidden = true
  panel.innerHTML = `<div class="vx-event-banner vx-machined" data-vx-glass data-vx-depth="3"><span class="vx-event-banner-title"></span><span class="vx-event-banner-detail"></span></div>
    <div class="nb-line vx-machined sm" data-vx-glass data-vx-depth="3" role="status" hidden></div>
    <div class="nb-actions"><button class="vx-hw-key" type="button"></button><button class="vx-hw-key" type="button"></button></div>`
  const strip = panel.querySelector<HTMLElement>('.vx-event-banner')!
  const sub = panel.querySelector<HTMLElement>('.nb-line')!
  const [first, second] = panel.querySelectorAll('button')
  let timeout = 0, lineTime = 0, damageTime = 0, reading = '', live = false
  /** The one key that takes the offer, or says the cargo was hit, is Vermilion; the rest are plain keys (#2437). */
  function button(el: HTMLButtonElement, label: string, hit: () => void, main = false) {
    el.textContent = label
    if (main) el.dataset.vxKind = 'main'
    else delete el.dataset.vxKind
    el.hidden = !label
    el.onclick = hit
  }
  const clear = () => {
    panel.hidden = sub.hidden = true
    timeout = lineTime = damageTime = 0
    delete first.dataset.damage
    live = false
    reading = ''
  }
  function show(title: string, detail: string, expires = 0) {
    if (reading === title + detail && !panel.hidden) return
    reading = title + detail
    panel.hidden = false
    timeout = expires
    renderEventBanner(strip, eventBannerView({ tone: 'mission', headline: title, detail }, 0))
  }
  function caption(text: string, seconds: number) {
    lineTime = seconds
    sub.textContent = text
    sub.hidden = false
  }
  return {
    loading() {
      clear()
      show('North Beach', 'Picking up at Grant Ave')
      button(first, 'Cancel', stop)
      button(second, '', view)
    },
    invite() {
      if (!panel.hidden) return false
      show('North Beach', 'Pizza run  ·  $65 + tips', 10)
      button(first, 'DoorSmash', view, true)
      button(second, 'Later', clear)
      return true
    },
    line(name: string, words: string) {
      if (live) {
        if (lineTime) return false
        caption(name + '  ·  ' + words, 4)
        return true
      }
      if (timeout || !panel.hidden) return false
      show(name, words, 4.5)
      button(first, '', view)
      button(second, '', clear)
      return true
    },
    impact(total: number, spilled: boolean) {
      if (!live) return
      // Use the Cargo control for damage. The route, the stunt score
      // and a courier's line can already be on screen together.
      damageTime = 3
      first.dataset.damage = ''
      first.dataset.vxKind = 'main'
      first.textContent = spilled ? 'Soup spilled' : 'Cargo −' + Math.round(total) + '%'
    },
    driving(book: StreetRecords, distance: number, x: number, cut: boolean) {
      if (!live) {
        clear()
        live = true
        button(first, 'Cargo', cargo)
        button(second, '', clear)
        caption('June  ·  Pizza and soup to Columbus Ave', 4)
      }
      const detail = distance < 10 ? 'Stop beside June' : distance < 55 ? 'Slow down  ·  ' + Math.ceil(distance) + ' m'
        : x > TURN.x + 55 ? 'Downhill on Union St'
        : x > TURN.x - 30 ? 'Right through the fence or follow GPS'
        : cut && x > JUMP_POINT.x ? 'Straight over the ramp'
        : cut && x > PALMS.x ? 'Bear right between the palms'
        : cut && x > EXIT.x ? 'Rejoin Columbus Ave'
        : 'June  ·  ' + Math.ceil(distance / 5) * 5 + ' m'
      show(runTime(book.seconds), detail)
    },
    finished(result: RunResult) {
      clear()
      show(result.best ? 'Best  ' + runTime(result.seconds) : runTime(result.seconds),
        '+$' + result.paid.toFixed(2) + '  ·  +' + result.rep + ' rep', 16)
      caption('June  ·  ' + result.review + (result.reward ? '  ' + result.reward : ''), 16)
      button(first, 'Run again', start)
      button(second, 'Upgrades', gear)
    },
    tick(dt: number) {
      if (lineTime > 0 && (lineTime -= dt) <= 0) { lineTime = 0; sub.hidden = true }
      if (damageTime > 0 && (damageTime -= dt) <= 0) {
        delete first.dataset.damage
        first.textContent = 'Cargo'
      }
      if (timeout > 0 && (timeout -= dt) <= 0) clear()
    },
    clear,
    destroy() { clear(); panel.remove() },
  }
}
