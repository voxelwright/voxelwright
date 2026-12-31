// #2969. A local tool owns one press until hit, miss or interruption. Only a
// completed solo mover step can deliver it. Sleeping walkers omit LIVE, so
// retain confirmed support for that body, never its previous running speed.
import type { Input, Mode } from '../../../../../engine/page/input.ts'
import type { Core } from '../../../../../engine/page/main/types.ts'
import { passiveMode } from '../../../../../engine/page/passive.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Told } from '../../../../../engine/page/told.ts'
import { poweredStrike } from '../../../../../kits/combat/powered-strike.ts'

// Only this tool can tag a hit. The tag stays on the page, off both worker ports.
export const POWERED_STRIKE = Symbol('Powered Strike')
export type Strike = (at: readonly [number, number, number], radius?: number, spark?: boolean, tool?: typeof POWERED_STRIKE) => void

type Live = Pick<Told['live'][number], 'id' | 'feet' | 'speed' | 'aloft'>
export interface StrikePort {
  localStrike?: Pick<ReturnType<typeof localStrike>, 'wantsStep' | 'step' | 'reset' | 'cancel'>
}

export function strikeEnabled(query: URLSearchParams, realm: string | undefined, released: boolean, shared: boolean) {
  return realm === 'sf' && !released && !shared && query.get('poweredStrike') === '1'
}

export function localStrike(
  controls: Pick<Input, 'push' | 'live' | 'movementBlocked'>, me: Me,
  core: Pick<Core, 'world_kind' | 'world_stops'>,
  strike: Strike,
  blocked: () => boolean,
) {
  const advance = poweredStrike({
    world_kind: (x, y, z) => core.world_kind(x, y, z),
    world_stops: (x, y, z) => core.world_stops?.(x, y, z) ?? 0,
    bodies_blast(x, y, z, radius) { strike([x, y, z], radius, false, POWERED_STRIKE); return 0 },
  })
  let leave: (() => void) | null = null
  let grounded = 0, owner = 0, pressed = false, pending = false
  const cancel = () => {
    owner = 0
    pending = pressed = false
    advance(0, false, null, true)
  }
  const allowed = () => {
    if (!leave || !controls.live(mode.name) || controls.movementBlocked || !me.on || !me.id || me.isDown ||
      me.aloft || me.jet.on || me.canopy || me.swim.wet || me.carEntryPose || me.carry || me.emoting) return false
    const d = me.doings
    return !d.out && !d.down && !d.rising && !d.vaulting && !d.phone && !passiveMode()?.passive && !blocked()
  }
  // Gamepad triggers route holds only to 'fighting'. An unmatched click
  // (including one begun with another tool) must never start a gesture.
  const mode: Mode = {
    name: 'fighting', keepHeld: true, cancel,
    pointerDown() {
      if (!owner && allowed()) { owner = me.id; pending = pressed = true }
      return true
    },
    pointerUp() {
      pressed = false
      // Input releases the old owner just BEFORE pushing a solid mode.
      queueMicrotask(() => { if (owner && !controls.live(mode.name)) cancel() })
      return true
    },
    use: () => true,
  }
  const wantsStep = () => {
    if (owner && (owner !== me.id || !allowed())) cancel()
    return !!owner
  }
  return {
    tool: { name: 'Powered Strike', use: () => null },
    pick(selected: boolean) {
      cancel()
      if (!selected) { leave?.(); leave = null; return }
      if (leave) return
      const pop = controls.push(mode)
      // Both devices report a release on interruption. Cancel before the
      // next mover reply, including a touch cancelled by the browser.
      const abort = new AbortController()
      addEventListener('pointercancel', cancel, { capture: true, signal: abort.signal })
      addEventListener('gamepaddisconnected', cancel, { signal: abort.signal })
      leave = () => { pop(); abort.abort() }
    },
    cancel,
    reset() { grounded = 0; cancel() },
    wantsStep,
    step(dt: number, rows: readonly Live[]) {
      const live = rows.find(row => row.id === me.id)
      if (live) grounded = live.feet > 0 && !live.aloft ? live.id : 0
      if (!wantsStep()) return
      const feet = me.feet
      if (!feet || feet.frame || grounded !== owner) return cancel()
      if (dt === 0) return
      const runner = { at: feet.at, yaw: feet.yaw, speed: live?.speed ?? 0 }
      // The first down sample arms without adding time. Replay it even
      // when the button already came up between two physics replies.
      if (pending && !pressed) advance(dt, true, runner)
      pending = false
      if (advance(dt, pressed, runner)) cancel()
    },
  }
}
