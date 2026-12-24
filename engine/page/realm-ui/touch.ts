// Touch action keys and thumb stick outside the Settings panel.
import { bindUseButton } from "../input.ts"
import { actions, type ActionId } from "../actions.ts"
import type { RealmPage } from "./options.ts"
import type { RealmDom } from "./markup.ts"

export function bindTouch(
  { root, $ }: RealmDom, page: Pick<RealmPage, 'controls'>, coarse: MediaQueryList, folded: (on: boolean) => void,
) {
  const stick = $<HTMLElement>('.stick'), cap = $<HTMLElement>('.stick .cap')
  // Tools bar orientation & touch controls
  const lay = () => { $<HTMLElement>('.tools').dataset.vxWay = coarse.matches ? 'down' : ''; if (!coarse.matches) delete $<HTMLElement>('.tools').dataset.vxWay }
  lay()
  coarse.addEventListener('change', () => { lay(); folded(coarse.matches || root.classList.contains('folds')) })

  const holding = (el: HTMLElement, actionId: ActionId) => {
    const pointers = new Set<number>()
    let heldCode: string | null = null
    const on = (e: PointerEvent) => {
      e.preventDefault()
      e.stopPropagation()
      try { el.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
      pointers.add(e.pointerId)
      if (heldCode === null) {
        heldCode = actions.codeOf(actionId)
        page.controls.hold(heldCode, true)
      }
    }
    const off = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return
      if (pointers.size === 0 && heldCode !== null) {
        const code = heldCode
        heldCode = null
        page.controls.hold(code, false)
      }
    }
    const clear = () => {
      if (pointers.size || heldCode !== null) {
        pointers.clear()
        if (heldCode !== null) {
          const code = heldCode
          heldCode = null
          page.controls.hold(code, false)
        }
      }
    }
    el.addEventListener('pointerdown', on)
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) el.addEventListener(t, off)
    addEventListener('blur', clear)
  }
  const bindTap = (el: HTMLElement, fn: () => void) => {
    let skipClickUntil = 0
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      skipClickUntil = performance.now() + 450
      fn()
    })
    el.addEventListener('click', (e) => {
      if (performance.now() < skipClickUntil) {
        skipClickUntil = 0
        e.preventDefault()
        return
      }
      fn()
    })
  }
  holding($('.up'), 'jump')
  holding($('.down'), 'crouch')
  bindUseButton($<HTMLButtonElement>('.use'), page.controls)
  bindUseButton($<HTMLButtonElement>('.shoot'), page.controls)
  bindTap($('.reload'), () => page.controls.tap?.(actions.codeOf('reload')))
  bindTap($('.aim'), () => page.controls.secondary?.())
  bindTap($('.cover'), () => page.controls.tap?.(actions.codeOf('cover')))

  let stickFx = NaN, stickFy = NaN, stickDx = NaN, stickDy = NaN, stickOn: boolean | null = null
  return function syncStick() {
    const th = page.controls.thumb
    const fx = th ? th.from[0] : innerHeight > innerWidth ? 72 : 88
    const fy = th ? th.from[1] : innerHeight > innerWidth ? innerHeight - 252 : innerHeight - 170
    let dx = th ? th.at[0] - th.from[0] : 0, dy = th ? th.at[1] - th.from[1] : 0
    const far = Math.hypot(dx, dy)
    if (far > 38) { dx *= 38 / far; dy *= 38 / far }
    const rdx = Math.round(dx), rdy = Math.round(dy), on = !!th
    if (fx !== stickFx || fy !== stickFy || rdx !== stickDx || rdy !== stickDy || on !== stickOn) {
      stickFx = fx; stickFy = fy; stickDx = rdx; stickDy = rdy; stickOn = on
      stick.style.transform = `translate(${fx}px, ${fy}px)`
      cap.style.transform = `translate(${rdx}px, ${rdy}px)`
      stick.classList.toggle('on', on)
    }
  }
}
