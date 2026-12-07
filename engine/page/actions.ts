// Central keyboard/gamepad/touch action bindings and dynamic input glyphs (#812).
// One owner synced with `keys.ts` (every default letter key is declared in `OWN` or `YIELDED`; no `FREE` offer letters
// are referenced as literals so `test/keys.mjs` remains strict). User remaps persist in `voxelwright.save` (`vw.keybinds.v1`).
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import { OWN, YIELDED } from './keys.ts'
import { save, type StorageLike } from './save.ts'

export type InputDevice = 'keyboard' | 'touch' | 'pad'

export type ActionGroup = 'move' | 'tools' | 'world' | 'vehicle' | 'system'

export interface ActionSpec {
  readonly id: ActionId
  readonly label: string
  readonly group: ActionGroup
  /** Physical KeyboardEvent.code (layout-independent). */
  readonly defaultCode: string
  /** Optional conflict scope: two actions in the same scope swap when rebound to the same key. */
  readonly scope: 'global' | 'foot' | 'drive'
  /** Whether Settings exposes this action for player rebinding. */
  readonly rebindable: boolean
  /** Default gamepad button label shown when `device === 'pad'`. */
  readonly pad: string
  /** Compact touch label shown when `device === 'touch'`. */
  readonly touch: string
}

export const DEFAULT_ACTIONS = [
  // Movement
  { id: 'moveForward', label: 'Move forward', group: 'move', defaultCode: 'KeyW', scope: 'foot', rebindable: true, pad: 'LS ↑', touch: 'Stick' },
  { id: 'moveBack', label: 'Move back', group: 'move', defaultCode: 'KeyS', scope: 'foot', rebindable: true, pad: 'LS ↓', touch: 'Stick' },
  { id: 'moveLeft', label: 'Move left', group: 'move', defaultCode: 'KeyA', scope: 'foot', rebindable: true, pad: 'LS ←', touch: 'Stick' },
  { id: 'moveRight', label: 'Move right', group: 'move', defaultCode: 'KeyD', scope: 'foot', rebindable: true, pad: 'LS →', touch: 'Stick' },
  { id: 'jump', label: 'Jump / Parachute', group: 'move', defaultCode: 'Space', scope: 'foot', rebindable: true, pad: 'A', touch: 'Jump' },
  { id: 'crouch', label: 'Descend / Crouch', group: 'move', defaultCode: 'KeyC', scope: 'foot', rebindable: true, pad: 'B', touch: 'Down' },
  { id: 'sprint', label: 'Sprint / Boost', group: 'move', defaultCode: 'ShiftLeft', scope: 'global', rebindable: true, pad: 'L3', touch: 'Boost' },
  { id: 'fly', label: 'Toggle fly', group: 'move', defaultCode: 'KeyB', scope: 'foot', rebindable: true, pad: 'D-pad ↓', touch: 'Fly' },
  { id: 'cameraView', label: 'Switch camera', group: 'move', defaultCode: 'KeyV', scope: 'global', rebindable: true, pad: 'R3', touch: 'View' },

  // Tools & Creation
  { id: 'toolWheel', label: 'Tool wheel (hold) / Swap (tap)', group: 'tools', defaultCode: 'Tab', scope: 'global', rebindable: true, pad: 'LB', touch: 'Tools' },
  { id: 'makeBar', label: 'Open Make bar', group: 'tools', defaultCode: 'Enter', scope: 'global', rebindable: false, pad: 'Y', touch: 'Make' },
  { id: 'wand', label: 'Equip wand', group: 'tools', defaultCode: 'KeyQ', scope: 'foot', rebindable: true, pad: 'RB', touch: 'Wand' },
  { id: 'special', label: 'Wand share / Race ability', group: 'tools', defaultCode: 'KeyX', scope: 'global', rebindable: true, pad: 'X', touch: 'Power' },
  { id: 'grab', label: 'Pick up / Put down', group: 'tools', defaultCode: 'KeyG', scope: 'foot', rebindable: true, pad: 'X', touch: 'Grab' },
  { id: 'rewind', label: 'Throw / Rewind time', group: 'tools', defaultCode: 'KeyT', scope: 'foot', rebindable: true, pad: 'D-pad ←', touch: 'Rewind' },

  // World & Navigation
  { id: 'interact', label: 'Interact / Enter vehicle', group: 'world', defaultCode: 'KeyE', scope: 'global', rebindable: true, pad: 'Y', touch: 'Act' },
  { id: 'map', label: 'Open SF map', group: 'world', defaultCode: 'KeyM', scope: 'global', rebindable: true, pad: 'View', touch: 'Map' },
  { id: 'portal', label: 'Open portal', group: 'world', defaultCode: 'KeyP', scope: 'global', rebindable: true, pad: 'D-pad ↑', touch: 'Portal' },
  { id: 'billboard', label: 'Open billboard', group: 'world', defaultCode: 'KeyO', scope: 'foot', rebindable: true, pad: 'Y', touch: 'Open' },

  // Vehicle & Radio
  { id: 'radio', label: 'Radio / Rain', group: 'vehicle', defaultCode: 'KeyR', scope: 'drive', rebindable: true, pad: 'D-pad →', touch: 'Radio' },
  { id: 'radioNext', label: 'Next station / Next course', group: 'vehicle', defaultCode: 'KeyN', scope: 'drive', rebindable: true, pad: 'RB', touch: 'Next' },
  { id: 'vehicleAction', label: 'Repair / Take car / Fire', group: 'vehicle', defaultCode: 'KeyF', scope: 'drive', rebindable: true, pad: 'X', touch: 'Fix' },

  // System & Menus
  { id: 'settings', label: 'Settings console', group: 'system', defaultCode: 'Escape', scope: 'global', rebindable: false, pad: 'Menu', touch: 'Menu' },
  { id: 'feedback', label: 'Report bug', group: 'system', defaultCode: 'F8', scope: 'global', rebindable: true, pad: 'Menu', touch: 'Bug' },
  { id: 'studio', label: 'Toggle Studio IDE', group: 'system', defaultCode: 'KeyI', scope: 'global', rebindable: false, pad: '—', touch: 'IDE' },
] as const

export type ActionId = (typeof DEFAULT_ACTIONS)[number]['id']

export const KEYBINDS_PREF = 'vw.keybinds.v1' as const

const BY_ID = new Map<ActionId, ActionSpec>(DEFAULT_ACTIONS.map((a) => [a.id, a as ActionSpec]))
const RESERVED_CODES = new Set(['Escape', 'Enter', 'NumpadEnter', 'MetaLeft', 'MetaRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'CapsLock', 'ContextMenu', 'Unidentified', ''])
const CODE_RE = /^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-2])|Space|Tab|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|ShiftLeft|ShiftRight|Arrow(Up|Down|Left|Right)|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Numpad[0-9])$/

const SPECIAL_LABELS: Readonly<Record<string, string>> = {
  Space: 'Space',
  Tab: 'Tab',
  Enter: '↵',
  Escape: 'Esc',
  ShiftLeft: 'Shift',
  ShiftRight: 'R-Shift',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Backspace: '⌫',
  Delete: 'Del',
}

/** Human-readable cap glyph for a physical KeyboardEvent.code. */
export function formatKeyCode(code: string): string {
  if (code.length === 4 && code.startsWith('Key')) return code.slice(3)
  if (code.length === 6 && code.startsWith('Digit')) return code.slice(5)
  if (code.length === 7 && code.startsWith('Numpad')) return `Num ${code.slice(6)}`
  return SPECIAL_LABELS[code] ?? code
}

/** Whether a physical KeyboardEvent.code is valid as a rebound action key. */
export function isValidBindCode(code: string): boolean {
  return typeof code === 'string' && !RESERVED_CODES.has(code) && CODE_RE.test(code)
}

/** Checks that every default letter code in `DEFAULT_ACTIONS` is registered in `keys.ts` (`OWN` or `YIELDED`). */
export function unregisteredDefaultLetters(): string[] {
  const bad: string[] = []
  for (const spec of DEFAULT_ACTIONS) {
    if (spec.defaultCode.startsWith('Key') && !(spec.defaultCode in OWN) && !(spec.defaultCode in YIELDED)) {
      bad.push(`${spec.id}:${spec.defaultCode}`)
    }
  }
  return bad
}

export interface RebindResult {
  readonly ok: boolean
  readonly reason?: string
  readonly swappedWith?: ActionId
}

export interface ActionStore {
  list(): readonly ActionSpec[]
  spec(id: ActionId): ActionSpec
  codeOf(id: ActionId): string
  glyph(id: ActionId, device?: InputDevice): string
  matches(id: ActionId, code: string): boolean
  overrides(): Partial<Record<ActionId, string>>
  rebind(id: ActionId, code: string): RebindResult
  reset(id?: ActionId): void
  onChange(listener: () => void): () => void
}

const scopesConflict = (a: ActionSpec['scope'], b: ActionSpec['scope']): boolean =>
  a === 'global' || b === 'global' || a === b

/** Creates an action-binding store backed by `storage` (defaults to `save.prefs`). */
export function createActions(storage: StorageLike | null = save.prefs): ActionStore {
  const map = new Map<ActionId, string>()
  const listeners = new Set<() => void>()

  const load = () => {
    map.clear()
    if (!storage) return
    try {
      const raw = storage.getItem(KEYBINDS_PREF)
      if (!raw) return
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        const spec = BY_ID.get(k as ActionId)
        if (!spec || !spec.rebindable || typeof v !== 'string') continue
        if (!isValidBindCode(v) || v === spec.defaultCode) continue
        map.set(spec.id, v)
      }
    } catch { /* unreadable pref falls back to defaults */ }
  }

  const persist = () => {
    if (!storage) return
    try {
      if (map.size === 0) storage.removeItem(KEYBINDS_PREF)
      else storage.setItem(KEYBINDS_PREF, JSON.stringify(Object.fromEntries(map)))
    } catch { /* storage blocked or full: keep in memory for this visit */ }
  }

  const emit = () => { for (const fn of listeners) fn() }

  load()

  const codeOf = (id: ActionId): string => map.get(id) ?? BY_ID.get(id)!.defaultCode

  return {
    list: () => DEFAULT_ACTIONS,
    spec: (id) => BY_ID.get(id)!,
    codeOf,
    glyph(id, device = 'keyboard') {
      const s = BY_ID.get(id)!
      if (device === 'pad') return s.pad
      if (device === 'touch') return s.touch
      return formatKeyCode(codeOf(id))
    },
    matches: (id, code) => codeOf(id) === code,
    overrides: () => Object.fromEntries(map) as Partial<Record<ActionId, string>>,
    rebind(id, code) {
      const s = BY_ID.get(id)
      if (!s) return { ok: false, reason: 'Unknown action' }
      if (!s.rebindable) return { ok: false, reason: `${s.label} stays fixed` }
      if (!isValidBindCode(code)) return { ok: false, reason: 'Pick a letter, number, function, arrow, or Space/Tab/Shift key' }
      const prev = codeOf(id)
      if (prev === code) return { ok: true }
      let swappedWith: ActionId | undefined
      for (const other of DEFAULT_ACTIONS) {
        if (other.id === id || !scopesConflict(s.scope, other.scope)) continue
        if (codeOf(other.id) === code) {
          if (!other.rebindable) return { ok: false, reason: `${formatKeyCode(code)} is reserved for ${other.label}` }
          swappedWith = other.id
          if (prev === other.defaultCode) map.delete(other.id)
          else map.set(other.id, prev)
          break
        }
      }
      if (code === s.defaultCode) map.delete(id)
      else map.set(id, code)
      persist()
      emit()
      return swappedWith ? { ok: true, swappedWith } : { ok: true }
    },
    reset(id) {
      if (id !== undefined) {
        if (!map.delete(id)) return
      } else {
        if (map.size === 0) return
        map.clear()
      }
      persist()
      emit()
    },
    onChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** Shared singleton for the engine page. */
export const actions: ActionStore = createActions(save.prefs)
