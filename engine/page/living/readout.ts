import { getActiveSimClock } from "../../runtime/sim-clock.ts"
// Driving tachometer & speed readout DOM panel (#1500).
import { createRadioWaveMarkup } from "../radio-tuner.ts"
import { HUD_PREFS_EVENT, loadShowSpeedo, loadSpeedUnit, speedInUnit, speedUnitLabel } from "../hud-shell.ts"
import { atShiftPoint, n2oOffset, needleAt, needleStep, tachBoost, tachFace, tachNeedle } from "../tachometer.ts"

export function driveReadout(panel: HTMLElement, prefs: { storage?: Parameters<typeof loadSpeedUnit>[0]; events?: Pick<EventTarget, 'addEventListener'> | null; now?: () => number; still?: () => boolean } = {}) {
  panel.innerHTML = '<div class="dh-cam" hidden></div><div class="dh-note" hidden></div><div class="dh-dial"><i class="dh-glass"></i><i class="dh-bezel" data-vx-surface="hardware" data-vx-gpu-ready data-vx-hw="panel" data-vx-ring data-vx-glass></i>' + tachFace() + tachBoost() + tachNeedle() + '<i class="dh-hub"></i><div class="dh-top"><span class="dh-spd">0</span><span class="dh-unit">MPH</span><span class="dh-gear">N</span><span class="dh-drift" style="display:none">DRIFT</span></div></div><div class="dh-rpm">' + '<i></i>'.repeat(12) + '</div><div class="dh-boost"><i style="width:100%"></i></div>'
  const spdBox = panel.querySelector<HTMLElement>('.dh-spd')!, unitBox = panel.querySelector<HTMLElement>('.dh-unit')!, gearBox = panel.querySelector<HTMLElement>('.dh-gear')!
  const rpmBox = panel.querySelector<HTMLElement>('.dh-rpm')!
  const spd = spdBox.firstChild as Text
  const unitText = unitBox.firstChild as Text
  const gear = gearBox.firstChild as Text
  const drift = panel.querySelector<HTMLElement>('.dh-drift')!
  const bars = [...panel.querySelectorAll<HTMLElement>('.dh-rpm i')]
  const boost = panel.querySelector<HTMLElement>('.dh-boost i')!
  const needle = panel.querySelector<HTMLElement>('.dh-needle')!
  const n2o = panel.querySelector<HTMLElement>('.dh-n2o')!
  let lastSpd = -1, lastGear = '', lastBars = -1, lastDrift = false, lastBoost = -1, lastBoosting = false, lastBurn = false, lastDeg = -1, lastOffset = -1, lastShift = false
  let unit = loadSpeedUnit(prefs.storage), lastKmh = 0
  const now = prefs.now ?? (() => getActiveSimClock().nowMs())
  const reduceQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
  const still = prefs.still ?? (() => reduceQuery?.matches === true || globalThis.document?.documentElement?.dataset?.vxMotion === 'reduce')
  let hand = needleAt(0), lastAt = Number.NaN, limiter = true
  const writeSpeed = () => {
    const s = speedInUnit(Math.max(0, lastKmh) / 3.6, unit)
    if (s !== lastSpd) { spd.data = String(s); lastSpd = s }
  }
  const turnNeedle = (r: number) => {
    const t = now(), dt = Number.isFinite(lastAt) ? (t - lastAt) / 1000 : 0
    lastAt = t
    // (After a pause of more than half a second, a new drive or a menu, the needle starts where the revs are: it does
    // not carry the last drive's swing into this one.)
    if (dt > 0.5) hand = needleAt(r)
    hand = needleStep(hand, r, dt, still(), limiter)
    const deg = Math.round(hand.deg * 2) / 2
    if (deg !== lastDeg) { needle.style.transform = `rotate(${deg}deg)`; lastDeg = deg }
  }
  const fillArc = (share: number) => {
    const offset = n2oOffset(share)
    if (offset !== lastOffset) { n2o.style.strokeDashoffset = String(offset); lastOffset = offset }
  }
  const applyPrefs = () => {
    unit = loadSpeedUnit(prefs.storage)
    unitText.data = speedUnitLabel(unit)
    // (By style, not `hidden`, as DRIFT is: #974.)
    const show = loadShowSpeedo(prefs.storage)
    for (const box of [spdBox, unitBox, gearBox, rpmBox]) box.style.display = show ? '' : 'none'
    panel.classList.toggle('speedo-off', !show)
    writeSpeed()
  }
  applyPrefs()
  needle.style.transform = `rotate(${hand.deg}deg)`
  lastDeg = hand.deg
  fillArc(1)
  const events = prefs.events === undefined ? (typeof addEventListener === 'function' ? globalThis : null) : prefs.events
  events?.addEventListener(HUD_PREFS_EVENT, applyPrefs)
  const update = (kmh: number, g: number, r: number, drifting: boolean, boostFuel = 1, boosting = false, burnoutCharge = 0, electric = false) => {
    lastKmh = kmh
    limiter = !electric
    writeSpeed()
    turnNeedle(r)
    const shift = atShiftPoint(r)
    if (shift !== lastShift) { panel.classList.toggle('shift', shift); lastShift = shift }
    const gl = g < 0 ? 'R' : g === 0 ? 'N' : String(g)
    if (gl !== lastGear) { gear.data = gl; lastGear = gl }
    const lit = Math.max(0, Math.min(12, Math.round(((r - 0.14) / 0.84) * 12)))
    if (lit !== lastBars) {
      // (Only the bars that change are written, and by an attribute of their own: a class called `on` is asked for inside
      // html:has(#entry-title.on), so a bar that lit made the browser restyle every panel, some 90 times a minute, 2 ms
      // each, and on a desk the bars are not even shown, #2590.)
      for (let i = 0; i < 12; i++) {
        const want = i < lit ? (i >= 10 ? 'red' : i >= 7 ? 'hot' : 'on') : ''
        if ((bars[i].dataset.rev ?? '') !== want) bars[i].dataset.rev = want
      }
      lastBars = lit
    }
    // (DRIFT is shown and put away by its style, not `hidden`: rules on the page watch `hidden` inside html:has(), so
    // each toggle restyled other panels, #974.)
    if (drifting !== lastDrift) { drift.style.display = drifting ? '' : 'none'; lastDrift = drifting }
    const burn = burnoutCharge > 0.05
    const share = burn ? burnoutCharge : boostFuel
    fillArc(share)
    const pct = Math.max(0, Math.min(100, Math.round(share * 100)))
    if (pct !== lastBoost) { boost.style.width = `${pct}%`; lastBoost = pct }
    if (boosting !== lastBoosting) { panel.classList.toggle('boost', boosting); lastBoosting = boosting }
    if (burn !== lastBurn) { panel.classList.toggle('burn', burn); lastBurn = burn }
  }
  return { cam: panel.querySelector<HTMLElement>('.dh-cam')!, note: panel.querySelector<HTMLElement>('.dh-note')!, update }
}

