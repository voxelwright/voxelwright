import { actions } from '../../../../../engine/page/actions.ts'
import { claimKey, enterFaced, offerInteraction } from '../../../../../engine/page/hud-enter.ts'
import type { HangoutSpot, DeliveryController } from './types.ts'
import type { DeliveryPlayer, DeliverySession } from './session.ts'
import { M } from './sidewalk.ts'

export function createCues(
  session: DeliverySession, hangouts: readonly HangoutSpot[],
  deliverOrder: DeliveryController['deliverOrder'], interactHangout: DeliveryController['interactHangout'],
) {
  const { opts } = session
  let worldCue: { key: string; remove(): void; act(): void } | null = null
  let cueKeys: (() => void) | null = null
  const clearWorldCue = () => {
    worldCue?.remove()
    worldCue = null
    cueKeys?.()
    cueKeys = null
  }

  const updateCues = (p: DeliveryPlayer, ridingNow: boolean) => {
    if (!opts.walkIn?.inside && !ridingNow) {
      let bestKey = ''
      let bestText = ''
      let bestAt: [number, number, number] = [0, 0, 0]
      let bestAct: (() => void) | null = null

      const interactGlyph = actions.glyph('interact', 'keyboard')
      // Priority 1: Active order dropoff within 12 m
      for (const ord of session.activeOrders) {
        if (ord.status !== 'in_transit') continue
        const d = Math.hypot(ord.dropoff.x - p.x, ord.dropoff.z - p.z)
        if (d < 12) {
          const gy = opts.land.ground_at(Math.round(ord.dropoff.x * M), Math.round(ord.dropoff.z * M))
          bestKey = `drop:${ord.id}:${interactGlyph}`
          bestText = `${interactGlyph}  Deliver to ${ord.customerName} (${ord.code})`
          bestAt = [ord.dropoff.x * M, gy + 22, ord.dropoff.z * M]
          bestAct = () => { deliverOrder(ord.id) }
          break
        }
      }

      // Priority 2: Nearby courier hangout spot within 10 m
      if (!bestKey) {
        for (const h of hangouts) {
          const d = Math.hypot(h.x - p.x, h.z - p.z)
          if (d < 10) {
            const gy = opts.land.ground_at(Math.round(h.x * M), Math.round(h.z * M))
            bestKey = `hang:${h.id}:${interactGlyph}`
            bestText = `${interactGlyph}  Hang out · 👍 Send Likes (${h.name})`
            bestAt = [h.x * M, gy + 20, h.z * M]
            bestAct = () => { interactHangout(h.id) }
            break
          }
        }
      }

      if (bestKey !== (worldCue?.key ?? '')) {
        clearWorldCue()
        if (bestKey && bestAct) {
          const pos = bestAt
          const act = bestAct
          const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
          const remove = touch
            ? offerInteraction(bestText.slice(interactGlyph.length).trim(), act)
            : opts.hud.cue(bestText, () => pos, act).remove
          const claim = claimKey('interact')
          worldCue = { key: bestKey, remove: () => { remove(); claim() }, act }
          // Pushed now, so it is over the tools' mode: interact key does what the cue says and nothing under it.
          cueKeys = opts.input?.push({
            name: 'door',
            key: (code, e) => {
              if (!actions.matches('interact', code) || e.repeat || !worldCue || opts.alive.riding || (opts.alive.near && enterFaced())) return false
              worldCue.act()
              return true
            },
          }) ?? null
        }
      }
    } else {
      clearWorldCue()
    }
  }

  // Without the input stack, listen directly while this controller is alive.
  const onKeyDown = (e: KeyboardEvent) => {
    if (!actions.matches('interact', e.code) || e.repeat || opts.alive.riding || !worldCue) return
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    if (opts.alive.near && enterFaced()) return // Never steal E from getting into a car they face
    worldCue.act()
  }
  const fallback = typeof window !== 'undefined' && !opts.input ? window : null
  fallback?.addEventListener('keydown', onKeyDown)

  return {
    clearWorldCue, updateCues,
    destroy() {
      clearWorldCue()
      fallback?.removeEventListener('keydown', onKeyDown)
    },
  }
}
