// Local control routing (#2983). A slot is a selector position, never a recency rank.
export interface PowerLoadout {
  readonly name: string
  readonly bindings: Readonly<Record<string, string>> // physical control → action
}

const HOLD_MS = 180 // same gesture as the tool wheel, separate control

/** One per player. Keep stepping the same actions across swaps. On blur,
 * cancelActions must abort every action, including any pending swing. */
export function createPowerLoadouts(
  positions: readonly (PowerLoadout | null)[], initial: number, cancelActions: () => void,
) {
  const slots = Object.freeze(positions.map(slot => slot && Object.freeze({
    name: slot.name, bindings: Object.freeze({ ...slot.bindings }),
  })))
  if (!slots[initial]) throw new RangeError('Choose an occupied initial loadout position')
  let active = initial, previous: number | null = null
  let selector: 'hold' | 'explicit' | null = null, selected: number | null = null
  let focused = true, swapDown = false, since: number | null = null
  const owners = new Map<string, string | null>()

  function equip(slot: number | null) {
    if (slot === null || slot === active || !slots[slot]) return
    previous = active
    active = slot
  }

  function cancel() {
    selector = null
    selected = null
    since = null
    // Leave swapDown alone. A cancelled hold must come up before another tap.
  }

  /** Sample on both edges and while held. Use monotonic milliseconds. */
  function swap(down: boolean, now: number) {
    if (!focused) return
    if (down && !swapDown && !selector) since = now
    swapDown = down
    if (since === null) return
    // Check elapsed time on release too, even if no frame ran during the hold.
    if (now - since >= HOLD_MS) selector = 'hold'
    if (!down) {
      equip(selector === 'hold' ? selected : previous)
      cancel()
    }
  }

  function open() {
    if (focused && !swapDown && !selector) selector = 'explicit'
  }

  function select(slot: number | null) {
    if (selector) selected = slot !== null && slots[slot] ? slot : null
  }

  function confirm() {
    if (selector !== 'explicit') return
    equip(selected)
    cancel()
  }

  /** Capture even unassigned presses so a repeat cannot acquire a new binding. */
  function key(code: string, down: boolean) {
    if (!focused) return null
    if (down && !owners.has(code)) {
      const bindings = slots[active]!.bindings
      owners.set(code, Object.hasOwn(bindings, code) ? bindings[code] : null)
    }
    const action = owners.get(code) ?? null
    if (!down) owners.delete(code)
    return action
  }

  function held(action: string) {
    for (const owner of owners.values()) if (owner === action) return true
    return false
  }

  function blur() {
    if (!focused) return
    focused = false
    cancel()
    owners.clear()
    cancelActions()
  }

  /** Seed controls still down on return as inert. Releases may have been lost. */
  function resume(down: Iterable<string>, swapping: boolean) {
    if (focused) return
    for (const code of down) owners.set(code, null)
    swapDown = swapping
    focused = true
  }

  return {
    slots, swap, open, select, confirm, cancel, key, held, blur, resume,
    get active() { return active },
    get previous() { return previous },
    get selector() { return selector },
    get selected() { return selected },
  }
}
