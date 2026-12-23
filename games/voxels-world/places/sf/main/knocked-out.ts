// Knocked out in a shared city (#2447): at nothing left a player is down, not gone. They lie where they fell, for
// everyone to see, look about, and after OUT_FOR seconds, or at once if they give up, go to the hospital as anybody does
// (recovery.ts). A car they drove rolls on without them. Alone nothing of this is asked: the hospital comes at once.
//
// `left` counts down here and is read each frame; whatever is to shorten it (a friend's hand) calls `up`.
import { actions } from '../../../../../engine/page/actions.ts'
import type { PlayerDeath } from '../../../../../engine/page/damage-events.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Me } from '../../../../../engine/page/person.ts'

/** How long somebody lies, seconds; and how long the key to give up does nothing yet, so that one hammered in the fight does not. */
export const OUT_FOR = 45, STEADY = 1.2

export interface KnockedOut {
  /** Whether this page's person is down for good, till the hospital has them. */
  readonly out: boolean
  /** Seconds until the hospital, 0 when not down. */
  readonly left: number
  begin(death: PlayerDeath): void
  /** To the hospital now. */
  giveUp(): void
  /** On their feet again where they lie, by somebody's help. */
  up(): void
  frame(dt: number): void
  dispose(): void
}

/** What a blow the world tells of (link.ts `onblow`) does to this page's person: they are pushed, floored, hurt. */
export function takesBlows(o: {
  readonly me: Pick<Me, 'push' | 'down' | 'flinch' | 'feet' | 'out'>
  readonly live: () => boolean
  /** On the way to the hospital or back from it. */
  readonly busy: () => boolean
  readonly hurt: (damage: Hurt['damage'], from: Hurt['from']) => void
}): NonNullable<Link['onblow']> {
  const { me } = o
  return (b) => {
    // (Down for good, nothing moves them any more nor puts them on their feet sooner.)
    if (!o.live() || o.busy() || me.out) return
    if (b.push) me.push(b.push)
    if (b.down !== undefined) me.down(b.down)
    if (!b.hit) return
    o.hurt(b.hit.damage, b.hit.from)
    // Shot, they reel from where it came. Nothing pushes them, so whoever aims at them aims at where they are.
    const at = me.feet?.at
    if (at && b.hit.damage.kind === 'weapon' && !b.push) me.flinch([at[0] - b.hit.from.x, 0, at[2] - b.hit.from.z])
  }
}
type Hurt = NonNullable<Parameters<NonNullable<Link['onblow']>>[0]['hit']>

export function knockedOut(o: {
  readonly me: Pick<Me, 'down' | 'out' | 'on' | 'walk'>
  readonly controls: Pick<Input, 'push' | 'press' | 'device'>
  /** Whether the shared world is still heard. Where it is not there is no hospital in it either: the page says that it is gone, and what to do. */
  readonly live: () => boolean
  /** Out of whatever they ride. */
  readonly leave: () => void
  /** The way to the hospital (recovery.ts). */
  readonly hospital: (death: PlayerDeath) => void
  /** Whether they have their health back (the world was started again, say): then they get up. */
  readonly well: () => boolean
}): KnockedOut {
  const panel = document.createElement('div')
  panel.id = 'knocked-out'
  panel.setAttribute('role', 'status')
  panel.hidden = true
  const line = document.createElement('span'), touch = document.createElement('button')
  touch.type = 'button'
  touch.className = 'vx-button'
  touch.textContent = 'Give up'
  panel.append(line, touch)
  document.body.append(panel)

  let death: PlayerDeath | null = null, left = 0, been = 0, release: (() => void) | null = null
  const stop = () => { release?.(); release = null; panel.hidden = true; death = null; left = 0 }
  const giveUp = () => {
    if (!death || been < STEADY) return
    const was = death
    stop()
    // (They lie there until the hospital has them: recovery.ts sets them on their feet.)
    o.me.down(60)
    o.hospital(was)
  }
  touch.addEventListener('click', giveUp)
  return {
    get out() { return o.me.out },
    get left() { return left },
    giveUp,
    begin(how) {
      if (death || o.me.out) return
      death = how; left = OUT_FOR; been = 0
      // (A trigger held as they went down is let go of.)
      o.controls.press?.(false)
      o.leave()
      // (Who flew without a body falls down in it.)
      if (!o.me.on) o.me.walk(true)
      o.me.down(OUT_FOR + 60)
      o.me.out = true
      // The hands and the feet do nothing. The head turns, and what is the page's own (the menu, the map, the line to type on) is still there.
      release = o.controls.push({
        name: 'knocked-out', neutralMovement: true,
        key(code) { if (code === actions.codeOf('jump')) giveUp(); return code !== actions.codeOf('settings') },
        use: () => true, pointerDown: () => true, rightClick: () => true, wheel: () => true, zoom: () => true,
      })
    },
    up() {
      stop()
      o.me.down(0)
    },
    frame(dt) {
      if (!death) return
      if (!o.live()) return stop()
      if (o.well()) { stop(); return o.me.down(0) }
      been += dt; left = Math.max(0, left - dt)
      if (left === 0) { been = STEADY; return giveUp() }
      const device = o.controls.device, says = `You are down. Hospital in ${Math.ceil(left)} s${device === 'touch' ? '' : ` · ${actions.glyph('jump', device === 'pad' ? 'pad' : 'keyboard')} to give up`}`
      if (line.textContent !== says) line.textContent = says
      touch.hidden = device !== 'touch'
      panel.hidden = false
    },
    dispose() { stop(); panel.remove() },
  }
}
