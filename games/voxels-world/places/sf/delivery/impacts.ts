import type { CargoImpactReport } from '../../../../../engine/page/delivery-cargo.ts'
import { crashOn } from '../../../../../engine/page/living/blows.ts'
import { STRUCK_ROAD_LOAD, type Struck } from '../../../../../engine/page/told.ts'
import type { DeliverySession } from './session.ts'

export function createImpacts(session: DeliverySession) {
  const { opts, cargo, rand, syncPlayMs, sfx, emit } = session
  let lastStruck: Struck | null = opts.alive.struck[opts.alive.struck.length - 1] ?? null
  let lastImpactAt = -1000
  /** The last crash that came as an event, of which the solver knows nothing: when, and how hard. */
  let lastEvent = { at: -1000, speed: 0 }

  // Listen for street crash events as a secondary impact source (filtered strictly to the ridden vehicle via `ridden`/`thingId`, #411)
  const onCrashEvent = (ev: Event) => {
    const riding = opts.alive.riding
    if (!riding || !cargo.items.length || session.northBeach?.arriving) return
    const det = (ev as CustomEvent<{ speed?: number; force?: number; at?: readonly [number, number, number]; ridden?: boolean; thingId?: number }>).detail
    if (!det) return
    if (det.ridden === false) return
    if (typeof det.thingId === 'number' && det.thingId !== riding.id) return
    if (det.ridden !== true && det.thingId !== riding.id) return
    const speedCells = typeof det.speed === 'number' && Number.isFinite(det.speed) ? det.speed : 0
    if (speedCells < 14) return
    if (session.now() - lastImpactAt < 350) return
    lastImpactAt = session.now()
    lastEvent = { at: session.now(), speed: speedCells }
    const report = cargo.applyImpact({ localFwd: 0.9, localRight: (rand() - 0.5) * 0.6, localUp: 0, speedCells })
    handleImpactReport(report)
  }
  if (typeof window !== 'undefined') window.addEventListener('voxelwright:crash', onCrashEvent)

  const handleImpactReport = (report: CargoImpactReport | null) => {
    if (!report || report.totalDamage <= 0) return
    sfx(report.spilledIds.length ? 'spill' : 'thud')
    const spillNote = report.contaminatedIds.length
      ? ` · SOUP SPILLED onto ${report.contaminatedIds.length} other item(s)!`
      : report.spilledIds.length
      ? ' · Liquid spilled!'
      : ''
    if (session.northBeach?.orderId) session.northBeach.impact(report.totalDamage, report.spilledIds.length > 0)
    else opts.hud.notice(`💥 ${report.zone.toUpperCase()} impact damaged cargo (-${report.totalDamage}%)${spillNote}`, 3800)
    // Alert any customer whose food dropped below 55%
    for (const d of report.damagedItems) {
      if (d.integrity >= 55) continue
      const ci = cargo.getItem(d.id)
      const ord = ci ? session.activeOrders.find((o) => o.id === ci.orderId) : undefined
      if (ord && ord.chat.length < 6) {
        const impNow = syncPlayMs()
        ord.chat.push({ id: `imp-${impNow}`, from: 'customer', text: 'Did you just crash?! Please tell me my food survived 😭', atMs: impNow })
        ord.unreadChat++
      }
    }
    emit()
  }

  const step = (stepDt: number, ridingNow: boolean, mountedThisFrame: boolean) => {
    let changed = false
    // A run picked up across town must never inherit a skid or a strike
    // from before the food was loaded. Cooling still runs during placement.
    const arriving = session.northBeach?.arriving
    const tel = arriving ? null : opts.alive.telemetry
    const stepRes = cargo.step(stepDt, {
      moving: ridingNow && (tel?.kmh ?? 0) > 2,
      kmh: tel?.kmh ?? 0,
      slip: tel?.slip ?? 0,
      drifting: tel?.drifting ?? false,
    })
    if (stepRes.spilled.length) {
      sfx('spill')
      opts.hud.notice('💦 Unsealed liquid spilled into adjacent cargo!', 3400)
      changed = true
    }

    const struck = opts.alive.struck
    if (!struck.length) {
      lastStruck = null
    } else if (mountedThisFrame || arriving) {
      lastStruck = struck[struck.length - 1]
    } else {
      const idx = lastStruck ? struck.lastIndexOf(lastStruck) : -1
      if (ridingNow && opts.alive.riding && cargo.items.length && idx + 1 < struck.length) {
        const rThing = opts.alive.riding
        const w = opts.alive.where(rThing)
        for (let i = idx + 1; i < struck.length; i++) {
          const s = struck[i]
          if (s.a !== rThing.id && s.b !== rThing.id) continue
          // Normal suspension travel reaches the box from below, even
          // when it was the front corner that touched down first.
          const road = !!(s.flags & STRUCK_ROAD_LOAD), tune = opts.alive.tune
          // A crash shakes the food by what it took of the car (#2017). The core says which are more of the same one. By how
          // fast two close nobody does, nor does an old server (it tells no `way`), so there, and on the road, what comes
          // soon after is let go. So is what the solver makes of a car that the street already stopped this one with.
          const told = !road && tune.crashFeel >= 0.5 && s.way.some((v) => v !== 0), speedCells = road ? s.speed : crashOn(s, rThing.id, tune)
          if (speedCells < 18 || (!told && session.now() - lastImpactAt < 350)) continue
          if (session.now() - lastEvent.at < 350 && speedCells <= lastEvent.speed) continue
          lastImpactAt = session.now()
          let localFwd = 0.6, localRight = 0, localUp = 0
          if (w) {
            const dx = s.at[0] - w.at[0], dy = s.at[1] - w.at[1], dz = s.at[2] - w.at[2]
            const fx = w.front[0], fz = w.front[2]
            const rx = -fz, rz = fx
            localFwd = (dx * fx + dz * fz) / Math.max(4, rThing.size[0] * 0.5)
            localRight = (dx * rx + dz * rz) / Math.max(4, rThing.size[2] * 0.5)
            localUp = dy / Math.max(4, rThing.size[1] * 0.5)
          }
          handleImpactReport(cargo.applyImpact(road
            ? { localFwd: 0, localRight: 0, localUp: -1, speedCells }
            : { localFwd, localRight, localUp, speedCells }))
          changed = true
        }
      }
      lastStruck = struck[struck.length - 1]
    }
    return changed
  }

  return {
    step,
    arrived() { lastStruck = opts.alive.struck.at(-1) ?? null },
    reset() {
      lastImpactAt = -1000
      lastEvent = { at: -1000, speed: 0 }
      lastStruck = opts.alive.struck[opts.alive.struck.length - 1] ?? null
    },
    destroy() {
      if (typeof window !== 'undefined') window.removeEventListener('voxelwright:crash', onCrashEvent)
    },
  }
}
