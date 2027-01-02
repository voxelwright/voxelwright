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
  /** Optional conflict scope: `'foot'` and `'fly'` conflict with each other and `'global'`; `'drive'` conflicts with `'drive'` and `'global'`; `'both'` conflicts with all scopes. */
  readonly scope: 'global' | 'both' | 'foot' | 'fly' | 'drive'
  /** Whether Settings exposes this action for player rebinding. */
  readonly rebindable: boolean
  /** Default gamepad button label shown when `device === 'pad'`. */
  readonly pad: string
  /** Compact touch label shown when `device === 'touch'`. */
  readonly touch: string
}

export const DEFAULT_ACTIONS = [
  // Movement
  { id: 'moveForward', label: 'Move forward', group: 'move', defaultCode: 'KeyW', scope: 'both', rebindable: true, pad: 'LS ↑', touch: 'Stick' },
  { id: 'moveBack', label: 'Move back', group: 'move', defaultCode: 'KeyS', scope: 'both', rebindable: true, pad: 'LS ↓', touch: 'Stick' },
  { id: 'moveLeft', label: 'Move left', group: 'move', defaultCode: 'KeyA', scope: 'both', rebindable: true, pad: 'LS ←', touch: 'Stick' },
  { id: 'moveRight', label: 'Move right', group: 'move', defaultCode: 'KeyD', scope: 'both', rebindable: true, pad: 'LS →', touch: 'Stick' },
  { id: 'jump', label: 'Jump / Parachute', group: 'move', defaultCode: 'Space', scope: 'foot', rebindable: true, pad: 'A', touch: 'Jump' },
  { id: 'crouch', label: 'Descend / Crouch', group: 'move', defaultCode: 'KeyC', scope: 'foot', rebindable: true, pad: 'B', touch: 'Down' },
  { id: 'sprint', label: 'Sprint / Boost', group: 'move', defaultCode: 'ShiftLeft', scope: 'global', rebindable: true, pad: 'L3', touch: 'Boost' },
  { id: 'fly', label: 'Jetpack', group: 'move', defaultCode: 'KeyB', scope: 'foot', rebindable: true, pad: 'D-pad ↓', touch: 'Jetpack' },
  { id: 'cameraView', label: 'Switch camera', group: 'move', defaultCode: 'KeyV', scope: 'global', rebindable: true, pad: 'R3', touch: 'View' },

  // Tools & Creation
  { id: 'toolWheel', label: 'Tool wheel (hold) / Swap (tap)', group: 'tools', defaultCode: 'Tab', scope: 'global', rebindable: true, pad: 'LB', touch: 'Tools' },
  { id: 'emotes', label: 'Emotes (hold)', group: 'tools', defaultCode: 'KeyJ', scope: 'foot', rebindable: true, pad: '—', touch: 'Emotes' },
  { id: 'makeBar', label: 'Open Make bar', group: 'tools', defaultCode: 'Enter', scope: 'global', rebindable: false, pad: '—', touch: 'Make' },
  { id: 'wand', label: 'Equip wand', group: 'tools', defaultCode: 'KeyQ', scope: 'foot', rebindable: true, pad: '—', touch: 'Wand' },
  { id: 'special', label: 'Wand share / Race ability', group: 'tools', defaultCode: 'KeyX', scope: 'foot', rebindable: true, pad: '—', touch: 'Power' },
  { id: 'grab', label: 'Pick up / Put down', group: 'tools', defaultCode: 'KeyG', scope: 'foot', rebindable: true, pad: '—', touch: 'Grab' },
  { id: 'rewind', label: 'Throw / Rewind time', group: 'tools', defaultCode: 'KeyT', scope: 'foot', rebindable: true, pad: 'D-pad ←', touch: 'Rewind' },
  { id: 'reload', label: 'Reload firearm', group: 'tools', defaultCode: 'KeyR', scope: 'foot', rebindable: true, pad: 'X', touch: 'Reload' },
  { id: 'thermalOptic', label: 'Cycle thermal optic', group: 'tools', defaultCode: 'KeyL', scope: 'foot', rebindable: true, pad: '—', touch: 'Thermal' },
  { id: 'ignite', label: 'Ignite ahead', group: 'tools', defaultCode: 'Semicolon', scope: 'foot', rebindable: true, pad: '—', touch: 'Use' },

  // World & Navigation
  { id: 'interact', label: 'Interact / Door / Store', group: 'world', defaultCode: 'KeyE', scope: 'global', rebindable: true, pad: 'Y', touch: 'Act' },
  { id: 'phone', label: 'Open phone', group: 'world', defaultCode: 'ArrowUp', scope: 'global', rebindable: true, pad: 'D-pad ↑', touch: 'Phone' },
  { id: 'quickMenu', label: 'Quick menu', group: 'world', defaultCode: 'KeyK', scope: 'global', rebindable: true, pad: 'D-pad →', touch: '—' },
  { id: 'map', label: 'Open SF map', group: 'world', defaultCode: 'KeyM', scope: 'global', rebindable: true, pad: 'View', touch: 'Map' },
  { id: 'portal', label: 'Open portal', group: 'world', defaultCode: 'KeyP', scope: 'global', rebindable: true, pad: '—', touch: 'Portal' },
  { id: 'billboard', label: 'Open billboard', group: 'world', defaultCode: 'KeyO', scope: 'foot', rebindable: true, pad: '—', touch: 'Open' },

  // Vehicle & Radio
  { id: 'vehicle', label: 'Enter / Exit vehicle', group: 'vehicle', defaultCode: 'KeyF', scope: 'global', rebindable: true, pad: 'Y', touch: 'Drive' },
  { id: 'radio', label: 'Car radio', group: 'vehicle', defaultCode: 'KeyQ', scope: 'drive', rebindable: true, pad: 'X', touch: 'Radio' },
  { id: 'radioPrevTrack', label: 'Previous radio track', group: 'vehicle', defaultCode: 'Comma', scope: 'global', rebindable: true, pad: '—', touch: '—' },
  { id: 'radioNextTrack', label: 'Next radio track', group: 'vehicle', defaultCode: 'Period', scope: 'global', rebindable: true, pad: '—', touch: '—' },
  { id: 'radioNext', label: 'Next course', group: 'vehicle', defaultCode: 'KeyN', scope: 'global', rebindable: true, pad: '—', touch: 'Next' },
  { id: 'vehicleAction', label: 'Repair vehicle', group: 'vehicle', defaultCode: 'KeyR', scope: 'drive', rebindable: true, pad: 'D-pad →', touch: 'Fix' },
  { id: 'horn', label: 'Horn', group: 'vehicle', defaultCode: 'KeyH', scope: 'drive', rebindable: true, pad: 'L3', touch: 'Horn' },
  { id: 'headlights', label: 'Headlights', group: 'vehicle', defaultCode: 'KeyL', scope: 'drive', rebindable: true, pad: '—', touch: 'Lights' },
  { id: 'cameraDrive', label: 'Cycle drive camera', group: 'vehicle', defaultCode: 'KeyC', scope: 'drive', rebindable: true, pad: 'RB', touch: 'Cam' },
  { id: 'lookBack', label: 'Look back', group: 'vehicle', defaultCode: 'KeyX', scope: 'drive', rebindable: true, pad: 'LB', touch: '—' },

  // System & Menus
  { id: 'settings', label: 'Settings console', group: 'system', defaultCode: 'Escape', scope: 'global', rebindable: false, pad: 'Menu', touch: 'Menu' },
  { id: 'unstuck', label: 'Unstuck', group: 'system', defaultCode: 'Backslash', scope: 'global', rebindable: true, pad: 'Menu', touch: 'Unstuck' },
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
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Insert: 'Ins',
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

export interface DynamicActionSpec {
  readonly id: string
  readonly label: string
  readonly group?: ActionGroup
  /** Physical KeyboardEvent.code (layout-independent). */
  readonly defaultCode: string
  readonly scope?: ActionSpec['scope']
  readonly rebindable?: boolean
  readonly pad?: string
  readonly touch?: string
}

export interface ResolvedDynamicActionSpec {
  readonly id: string
  readonly label: string
  readonly group: ActionGroup
  readonly defaultCode: string
  readonly scope: ActionSpec['scope']
  readonly rebindable: boolean
  readonly pad: string
  readonly touch: string
}

export interface DynamicRebindResult {
  readonly ok: boolean
  readonly reason?: string
  readonly swappedWith?: string
}

export interface ActionStore {
  list(): readonly ActionSpec[]
  spec(id: ActionId): ActionSpec
  codeOf(id: ActionId): string
  glyph(id: ActionId, device?: InputDevice): string
  matches(id: ActionId, code: string): boolean
  held(input: { held(code: string): boolean }, id: ActionId): boolean
  overrides(): Partial<Record<ActionId, string>>
  rebind(id: ActionId, code: string): RebindResult
  reset(id?: ActionId): void
  registerDynamic(spec: DynamicActionSpec): () => void
  syncDynamic(specs: readonly DynamicActionSpec[]): () => void
  batch(fn: () => void): void
  dynamicList(): readonly ResolvedDynamicActionSpec[]
  dynamicCodeOf(id: string): string
  dynamicMatches(id: string, code: string): boolean
  dynamicOverrides(): Record<string, string>
  rebindDynamic(id: string, code: string): DynamicRebindResult
  resetDynamic(id?: string): void
  onChange(listener: () => void): () => void
}

const DYN_PREFIX = 'dyn:'

const isOnFootScope = (s: ActionSpec['scope']): boolean => s === 'foot' || s === 'fly'
const scopesConflict = (a: ActionSpec['scope'], b: ActionSpec['scope']): boolean =>
  a === 'global' || b === 'global' || a === 'both' || b === 'both' || a === b || (isOnFootScope(a) && isOnFootScope(b))

const validateRebindTarget = (
  spec: { readonly label: string; readonly rebindable: boolean } | undefined,
  code: string,
): string | null => {
  if (!spec) return 'Unknown action'
  if (!spec.rebindable) return `${spec.label} stays fixed`
  if (!isValidBindCode(code)) return 'Pick a letter, number, function, arrow, or Space/Tab/Shift key'
  return null
}

/** Creates an action-binding store backed by `storage` (defaults to `save.prefs`). */
export function createActions(storage: StorageLike | null = save.prefs): ActionStore {
  const map = new Map<ActionId, string>()
  const dynSpecs = new Map<string, ResolvedDynamicActionSpec>()
  const dynMap = new Map<string, string>()
  const listeners = new Set<() => void>()
  const syncedBatch = new Map<string, ResolvedDynamicActionSpec>()
  let batchDepth = 0
  let dirty = false

  const load = () => {
    map.clear()
    dynMap.clear()
    if (!storage) return
    try {
      const raw = storage.getItem(KEYBINDS_PREF)
      if (!raw) return
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v !== 'string' || !isValidBindCode(v)) continue
        if (k.startsWith(DYN_PREFIX)) {
          const dynId = k.slice(DYN_PREFIX.length)
          if (!dynId) continue
          const dynSpec = dynSpecs.get(dynId)
          if (dynSpec && (!dynSpec.rebindable || v === dynSpec.defaultCode)) continue
          dynMap.set(dynId, v)
          continue
        }
        const spec = BY_ID.get(k as ActionId)
        if (!spec || !spec.rebindable || v === spec.defaultCode) continue
        map.set(spec.id, v)
      }
    } catch { /* unreadable pref falls back to defaults */ }
  }

  const persist = () => {
    if (!storage) return
    try {
      if (map.size === 0 && dynMap.size === 0) {
        storage.removeItem(KEYBINDS_PREF)
        return
      }
      const out: Record<string, string> = {}
      for (const [k, v] of map) out[k] = v
      for (const [k, v] of dynMap) out[`${DYN_PREFIX}${k}`] = v
      storage.setItem(KEYBINDS_PREF, JSON.stringify(out))
    } catch { /* storage blocked or full: keep in memory for this visit */ }
  }

  const emit = () => {
    if (batchDepth > 0) {
      dirty = true
      return
    }
    for (const fn of listeners) fn()
  }

  const batch = (fn: () => void): void => {
    batchDepth++
    try {
      fn()
    } finally {
      batchDepth--
      if (batchDepth === 0 && dirty) {
        dirty = false
        for (const fn of listeners) fn()
      }
    }
  }

  load()

  const savedCodeOf = (id: ActionId): string => map.get(id) ?? BY_ID.get(id)!.defaultCode
  const dynamicCodeOf = (id: string): string => {
    const s = dynSpecs.get(id)
    if (!s) return dynMap.get(id) ?? ''
    if (!s.rebindable) return s.defaultCode
    return dynMap.get(id) ?? s.defaultCode
  }
  const codeOf = (id: ActionId): string => {
    const code = savedCodeOf(id)
    if (id !== 'unstuck') return code
    // Existing remaps have priority over the new recovery shortcut.
    const allocated = new Set(DEFAULT_ACTIONS.filter((a) => a.id !== id).map((a) => savedCodeOf(a.id)))
    for (const value of dynMap.values()) allocated.add(value)
    for (const dynamic of dynSpecs.keys()) allocated.add(dynamicCodeOf(dynamic))
    return [code, 'BracketLeft', 'BracketRight', 'Quote', 'Insert', 'Numpad0'].find((key) => !allocated.has(key)) ?? ''
  }

  const sameDynamicSpec = (a: ResolvedDynamicActionSpec | undefined, b: ResolvedDynamicActionSpec): boolean =>
    !!a &&
    a.id === b.id &&
    a.label === b.label &&
    a.group === b.group &&
    a.defaultCode === b.defaultCode &&
    a.scope === b.scope &&
    a.rebindable === b.rebindable &&
    a.pad === b.pad &&
    a.touch === b.touch

  const registerDynamicEntry = (spec: DynamicActionSpec): { entry: ResolvedDynamicActionSpec; changed: boolean } | null => {
    if (!spec.id || typeof spec.id !== 'string' || !spec.defaultCode || typeof spec.defaultCode !== 'string' || BY_ID.has(spec.id as ActionId)) {
      return null
    }
    const prev = dynSpecs.get(spec.id)
    const entry: ResolvedDynamicActionSpec = {
      id: spec.id,
      label: spec.label,
      group: spec.group ?? 'world',
      defaultCode: spec.defaultCode,
      scope: spec.scope ?? 'global',
      rebindable: spec.rebindable ?? true,
      pad: spec.pad ?? '—',
      touch: spec.touch ?? '—',
    }
    dynSpecs.set(entry.id, entry)
    let overrideDeleted = false
    if (!entry.rebindable || dynMap.get(entry.id) === entry.defaultCode) {
      if (dynMap.delete(entry.id)) {
        persist()
        overrideDeleted = true
      }
    }
    return { entry, changed: !sameDynamicSpec(prev, entry) || overrideDeleted }
  }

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
    held: (input, id) => input.held(codeOf(id)),
    overrides: () => Object.fromEntries(map) as Partial<Record<ActionId, string>>,
    rebind(id, code) {
      const s = BY_ID.get(id)
      const err = validateRebindTarget(s, code)
      if (err || !s) return { ok: false, reason: err ?? 'Unknown action' }
      if (id === 'unstuck' && [...dynMap.values()].includes(code)) {
        return { ok: false, reason: `${formatKeyCode(code)} is already assigned to a world action` }
      }
      const prev = codeOf(id)
      if (prev === code && savedCodeOf(id) === code) return { ok: true }
      const conflicts: ActionSpec[] = []
      for (const other of DEFAULT_ACTIONS) {
        if (other.id === id || !scopesConflict(s.scope, other.scope)) continue
        if (codeOf(other.id) === code) conflicts.push(other)
      }
      for (const other of conflicts) {
        if (!other.rebindable) return { ok: false, reason: `${formatKeyCode(code)} is reserved for ${other.label}` }
      }
      for (const other of dynSpecs.values()) {
        if (scopesConflict(s.scope, other.scope) && dynamicCodeOf(other.id) === code) {
          return {
            ok: false,
            reason: other.rebindable
              ? `${formatKeyCode(code)} is already bound to ${other.label}`
              : `${formatKeyCode(code)} is reserved for ${other.label}`,
          }
        }
      }
      if (conflicts.length > 1) {
        return { ok: false, reason: `Rebind ${conflicts.map((c) => c.label).join(' and ')} first` }
      }
      let swappedWith: ActionId | undefined
      if (conflicts.length === 1) {
        const other = conflicts[0]
        if (!prev) return { ok: false, reason: `Rebind ${other.label} first` }
        for (const x of DEFAULT_ACTIONS) {
          if (x.id === id || x.id === other.id || !scopesConflict(other.scope, x.scope)) continue
          if (codeOf(x.id) === prev) return { ok: false, reason: `Rebind ${other.label} first` }
        }
        for (const dyn of dynSpecs.values()) {
          if (scopesConflict(other.scope, dyn.scope) && dynamicCodeOf(dyn.id) === prev) {
            return { ok: false, reason: `Rebind ${other.label} first` }
          }
        }
        swappedWith = other.id
        if (prev === other.defaultCode) map.delete(other.id)
        else map.set(other.id, prev)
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
    registerDynamic(spec) {
      const res = registerDynamicEntry(spec)
      if (!res) return () => {}
      const { entry, changed } = res
      if (changed) emit()
      return () => {
        if (dynSpecs.get(entry.id) === entry) {
          dynSpecs.delete(entry.id)
          emit()
        }
      }
    },
    syncDynamic(specs) {
      const owned = new Map<string, ResolvedDynamicActionSpec>()
      batch(() => {
        let changed = false
        const nextSynced = new Map<string, ResolvedDynamicActionSpec>()
        for (const spec of specs) {
          const res = registerDynamicEntry(spec)
          if (!res) continue
          nextSynced.set(res.entry.id, res.entry)
          owned.set(res.entry.id, res.entry)
          if (res.changed) changed = true
        }
        for (const [id, entry] of syncedBatch) {
          if (!nextSynced.has(id) && dynSpecs.get(id) === entry) {
            dynSpecs.delete(id)
            changed = true
          }
        }
        syncedBatch.clear()
        for (const [id, entry] of nextSynced) syncedBatch.set(id, entry)
        if (changed) emit()
      })
      return () => {
        batch(() => {
          let removed = false
          for (const [id, entry] of owned) {
            if (dynSpecs.get(id) === entry) {
              dynSpecs.delete(id)
              removed = true
            }
            if (syncedBatch.get(id) === entry) syncedBatch.delete(id)
          }
          if (removed) emit()
        })
      }
    },
    batch,
    dynamicList: () => [...dynSpecs.values()],
    dynamicCodeOf,
    dynamicMatches: (id, code) => {
      const c = dynamicCodeOf(id)
      return c !== '' && c === code
    },
    dynamicOverrides: () => Object.fromEntries(dynMap),
    rebindDynamic(id, code) {
      const s = dynSpecs.get(id)
      const err = validateRebindTarget(s, code)
      if (err || !s) return { ok: false, reason: err ?? 'Unknown action' }
      const prev = dynamicCodeOf(id)
      if (prev === code) return { ok: true }
      for (const other of DEFAULT_ACTIONS) {
        if (scopesConflict(s.scope, other.scope) && codeOf(other.id) === code) {
          return {
            ok: false,
            reason: other.rebindable
              ? `${formatKeyCode(code)} is already bound to ${other.label}`
              : `${formatKeyCode(code)} is reserved for ${other.label}`,
          }
        }
      }
      const dynConflicts: ResolvedDynamicActionSpec[] = []
      for (const other of dynSpecs.values()) {
        if (other.id === id || !scopesConflict(s.scope, other.scope)) continue
        if (dynamicCodeOf(other.id) === code) dynConflicts.push(other)
      }
      for (const other of dynConflicts) {
        if (!other.rebindable) return { ok: false, reason: `${formatKeyCode(code)} is reserved for ${other.label}` }
      }
      if (dynConflicts.length > 1) {
        return { ok: false, reason: `Rebind ${dynConflicts.map((c) => c.label).join(' and ')} first` }
      }
      let swappedWith: string | undefined
      if (dynConflicts.length === 1) {
        const other = dynConflicts[0]
        for (const x of DEFAULT_ACTIONS) {
          if (scopesConflict(other.scope, x.scope) && codeOf(x.id) === prev) {
            return { ok: false, reason: `Rebind ${other.label} first` }
          }
        }
        for (const x of dynSpecs.values()) {
          if (x.id === id || x.id === other.id || !scopesConflict(other.scope, x.scope)) continue
          if (dynamicCodeOf(x.id) === prev) return { ok: false, reason: `Rebind ${other.label} first` }
        }
        swappedWith = other.id
        if (prev === other.defaultCode) dynMap.delete(other.id)
        else dynMap.set(other.id, prev)
      }
      if (code === s.defaultCode) dynMap.delete(id)
      else dynMap.set(id, code)
      persist()
      emit()
      return swappedWith ? { ok: true, swappedWith } : { ok: true }
    },
    resetDynamic(id) {
      if (id !== undefined) {
        if (!dynMap.delete(id)) return
      } else {
        if (dynMap.size === 0) return
        dynMap.clear()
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
