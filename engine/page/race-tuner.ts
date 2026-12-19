// Race Tuner: a toggleable drawer of live knobs for free-roam driving in San Francisco, and the preset a person's
// settings leave behind so an agent can read, apply and verify them (sf/corridor-shots.mjs photographs the six race
// corridors with a preset applied).
//
// Three layers, so that each can be tested and used without the next:
//   1. The preset: `KNOBS` (the one table of what can be tuned, its range and default), `parsePreset` (clamps, never
//      throws on a bad number, throws on a wrong schema) and `serializePreset` (stable text). No DOM, no engine.
//   2. `createRaceTuner`: the live state. `set` clamps, tells subscribers and calls the knob's applier; the
//      appliers are handed in, and a knob with none says so (`status()`), it never pretends.
//   3. `mountRaceTuner`: the drawer (kit sliders and keys; Export Preset JSON), and `raceTunerExtension`: the
//      Studio extension whose tools are the agents' getter and setter (`game_ext_race_tuner_get_preset`,
//      `..._set_preset`).
//
// Self-contained on purpose: nothing here imports the realm's page code, and the page needs no edit to run it:
//   const tuner = createRaceTuner({ apply: raceTunerAppliers(engine) })
//   mountRaceTuner({ tuner })
//   studio.registerExtension(raceTunerExtension(tuner))
// Strictly erasable TypeScript, so Node loads it as it is (engine/test/race-tuner.mjs).
import type { StudioExtension } from './studio/types.ts'

export const PRESET_SCHEMA = 'voxelwright.race-tuner/1'

export type KnobKey = 'tireGrip' | 'driftBias' | 'slideHold' | 'breakThrough' | 'weightBalance' | 'steerCurve' | 'chaseSpring' | 'chaseFov' | 'chaseDistance' | 'chaseHeight' | 'chasePitch' | 'chaseJolt' | 'tyreCues' | 'crashFeel' | 'motionBlur' | 'neonIntensity' | 'duckGain'
export type KnobGroup = 'Handling' | 'Camera' | 'Look' | 'Sound'

export interface KnobDef {
  readonly key: KnobKey
  readonly label: string
  readonly group: KnobGroup
  readonly min: number
  readonly max: number
  readonly step: number
  /** What the engine does today with no preset: applying the defaults changes nothing. */
  readonly default: number
  /** Shown after the value, and in the exported preset's documentation. */
  readonly unit: string
  /** One sentence for the person tuning, and for the agent reading the tool's schema. */
  readonly hint: string
}

/** The one table of knobs. The drawer, the clamp, the schema and the MCP tools are all made from it. */
export const KNOBS: readonly KnobDef[] = [
  { key: 'tireGrip', label: 'Tire grip', group: 'Handling', min: 0.5, max: 1.5, step: 0.01, default: 1, unit: '×', hint: 'Multiplies the car\'s grip. Below 1 slides sooner, above 1 holds the road.' },
  { key: 'driftBias', label: 'Drift bias', group: 'Handling', min: -1, max: 1, step: 0.05, default: 0, unit: '', hint: '-1 plants the rear, 0 is the car as built, +1 lets the rear step out early.' },
  { key: 'slideHold', label: 'Slide control', group: 'Handling', min: 0, max: 1, step: 1, default: 1, unit: '', hint: '1 lets the driver hold a slide on the throttle, set its angle with the wheel and catch it. 0 slides as before, to compare with.' },
  { key: 'breakThrough', label: 'Break through', group: 'Handling', min: 0, max: 1, step: 1, default: 1, unit: '', hint: '1 lets a car with the speed for it go through a fence, a pane or a thin wall. 0 stops it there as before, to compare with.' },
  { key: 'weightBalance', label: 'Weight balance', group: 'Handling', min: 0, max: 1, step: 1, default: 1, unit: '', hint: '1 puts a mid-engined car\'s weight over its rear wheels. 0 spreads it evenly as before, to compare with. Other cars are the same either way. Set it on a whole car: one that has lost parts keeps the balance it has.' },
  { key: 'steerCurve', label: 'Steering curve', group: 'Handling', min: 0.5, max: 2, step: 0.05, default: 1, unit: '', hint: 'Exponent on the steering input: below 1 is quick off centre, above 1 is calm near centre.' },
  { key: 'chaseSpring', label: 'Chase-cam spring', group: 'Camera', min: 0.3, max: 3, step: 0.05, default: 1, unit: '×', hint: 'Multiplies how fast the chase camera follows the car\'s heading. Low swings wide, high is rigid.' },
  { key: 'chaseFov', label: 'Chase-cam FOV', group: 'Camera', min: -20, max: 30, step: 1, default: 0, unit: '°', hint: 'Degrees added to the chase camera\'s field of view.' },
  { key: 'chaseDistance', label: 'Chase-cam distance', group: 'Camera', min: 0.6, max: 2, step: 0.05, default: 1, unit: '×', hint: 'Multiplies how far behind the car the chase camera sits.' },
  { key: 'chaseHeight', label: 'Chase-cam height', group: 'Camera', min: -0.6, max: 2, step: 0.05, default: 0, unit: 'm', hint: 'Metres added to the chase camera\'s height above the car.' },
  { key: 'chasePitch', label: 'Chase-cam pitch', group: 'Camera', min: -15, max: 15, step: 0.5, default: 0, unit: '°', hint: 'Degrees added to the chase camera\'s vertical tilt. Negative looks lower, positive looks higher.' },
  { key: 'chaseJolt', label: 'Crash camera', group: 'Camera', min: 0, max: 2, step: 0.1, default: 1, unit: '×', hint: 'Multiplies how far a crash or a landing throws the outside cameras, the way the blow went. 0 only shakes them as before, to compare with.' },
  { key: 'tyreCues', label: 'Tyre cues', group: 'Look', min: 0, max: 1, step: 1, default: 1, unit: '', hint: '1 hears and shows what each wheel does. 0 is the old guess from the car\'s motion and the keys held, to compare with.' },
  { key: 'crashFeel', label: 'Crash answers', group: 'Look', min: 0, max: 1, step: 1, default: 1, unit: '', hint: '1 answers a crash once, as hard as what it took of the car\'s speed. 0 answers every touch by how fast the two were closing, to compare with.' },
  { key: 'motionBlur', label: 'Motion blur', group: 'Look', min: 0, max: 1, step: 0.01, default: 0.3, unit: '', hint: 'Strength of the velocity-tile motion blur (march.setMotionBlur).' },
  { key: 'neonIntensity', label: 'Street neon', group: 'Look', min: 0, max: 3, step: 0.05, default: 1, unit: '×', hint: 'Multiplies the glow of storefront and street neon.' },
  { key: 'duckGain', label: 'Audio ducking', group: 'Sound', min: 0, max: 2, step: 0.05, default: 1, unit: '×', hint: 'Multiplies how far the radio and music dip under the horn and crashes. 0 never ducks.' },
]

const BY_KEY: ReadonlyMap<string, KnobDef> = new Map(KNOBS.map((k) => [k.key, k]))
export const KNOB_KEYS: readonly KnobKey[] = KNOBS.map((k) => k.key)

export interface RacePreset {
  readonly schema: typeof PRESET_SCHEMA
  readonly name: string
  readonly knobs: Readonly<Record<KnobKey, number>>
}

/** A preset that cannot be read at all (wrong schema, not an object). A bad number is not this: it is a warning. */
export class RaceTunerError extends Error {}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4
const NAME_MAX = 60

export const isKnobKey = (key: string): key is KnobKey => BY_KEY.has(key)

/** The value a knob can hold: finite, inside its range, to four places. Anything else is its default. */
export function clampKnob(key: KnobKey, value: unknown): number {
  const def = BY_KEY.get(key)
  if (!def) throw new RaceTunerError(`Unknown knob "${String(key)}"`)
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(n)) return def.default
  return round4(Math.min(def.max, Math.max(def.min, n)))
}

export function defaultPreset(name = 'default'): RacePreset {
  return { schema: PRESET_SCHEMA, name, knobs: Object.fromEntries(KNOBS.map((k) => [k.key, k.default])) as Record<KnobKey, number> }
}

export interface ParsedPreset { readonly preset: RacePreset; readonly warnings: readonly string[] }

/**
 * Reads a preset from JSON text or an object: `{ schema, name, knobs }`, or a bare `{ tireGrip: 1.1, ... }` map.
 * Missing knobs keep `base`'s value (default: the defaults); a value out of range is clamped and one that is not a
 * number is ignored, each with a warning; unknown knobs are ignored with a warning. A schema that is not this one
 * throws, because a preset for a different set of knobs would mean something else.
 */
export function parsePreset(input: unknown, base: RacePreset = defaultPreset()): ParsedPreset {
  let raw = input
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch (cause) { throw new RaceTunerError(`Preset is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`) }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new RaceTunerError('Preset must be a JSON object')
  const obj = raw as Record<string, unknown>
  if (obj.schema !== undefined && obj.schema !== PRESET_SCHEMA) throw new RaceTunerError(`Unsupported preset schema ${JSON.stringify(obj.schema)}; expected "${PRESET_SCHEMA}"`)
  const warnings: string[] = []
  const wrapped = obj.knobs !== undefined
  const source = wrapped ? obj.knobs : obj
  if (source === null || typeof source !== 'object' || Array.isArray(source)) throw new RaceTunerError('Preset "knobs" must be an object')
  const knobs = { ...base.knobs }
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (!wrapped && (key === 'schema' || key === 'name')) continue
    if (!isKnobKey(key)) { warnings.push(`Ignored unknown knob "${key}"`); continue }
    if (typeof value !== 'number' || !Number.isFinite(value)) { warnings.push(`Ignored ${key}: ${JSON.stringify(value)} is not a finite number`); continue }
    const def = BY_KEY.get(key)!
    const clamped = clampKnob(key, value)
    if (clamped !== round4(value)) warnings.push(`Clamped ${key} from ${value} to ${clamped} (range ${def.min} to ${def.max})`)
    knobs[key] = clamped
  }
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, NAME_MAX) : base.name
  return { preset: { schema: PRESET_SCHEMA, name, knobs }, warnings }
}

/** Stable text for a preset: fixed key order, two-space indent, a closing newline. Parsing it gives the same preset. */
export function serializePreset(preset: RacePreset): string {
  const knobs = Object.fromEntries(KNOB_KEYS.map((key) => [key, clampKnob(key, preset.knobs[key])]))
  return JSON.stringify({ schema: PRESET_SCHEMA, name: preset.name, knobs }, null, 2) + '\n'
}

/** The tuner's tool schemas: JSON Schema for a preset's knobs, made from the table. */
export function knobsSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: Object.fromEntries(KNOBS.map((k) => [k.key, { type: 'number', minimum: k.min, maximum: k.max, default: k.default, description: `${k.hint}${k.unit ? ` (${k.unit})` : ''}` }])),
    additionalProperties: false,
  }
}

// ── The live state ──

export type KnobAppliers = Partial<Record<KnobKey, (value: number) => void>>
export type KnobWiring = 'applied' | 'unwired' | 'error'
export interface RaceTuneChange { readonly key: KnobKey | null; readonly value: number | null; readonly preset: RacePreset }

export interface RaceTuner {
  /** A copy of the live preset. */
  get(): RacePreset
  knob(key: KnobKey): number
  /** Sets one knob (clamped); returns the value it holds. */
  set(key: KnobKey, value: number): number
  /** Replaces knobs from a preset (its missing knobs keep their live values); returns what was ignored or clamped. */
  setPreset(input: unknown): readonly string[]
  /** One knob, or all of them, back to the defaults. */
  reset(key?: KnobKey): void
  rename(name: string): void
  /** The live preset as text (what Export Preset JSON saves). */
  export(): string
  /** Whether each knob reaches anything: `applied` once its applier has run, `unwired` while it has none. */
  status(): Readonly<Record<KnobKey, KnobWiring>>
  subscribe(fn: (change: RaceTuneChange) => void): () => void
}

export function createRaceTuner(options: { initial?: unknown; apply?: KnobAppliers } = {}): RaceTuner {
  const appliers = options.apply ?? {}
  let preset = options.initial === undefined ? defaultPreset() : parsePreset(options.initial).preset
  const wiring = Object.fromEntries(KNOB_KEYS.map((k) => [k, appliers[k] ? 'applied' : 'unwired'])) as Record<KnobKey, KnobWiring>
  const listeners = new Set<(change: RaceTuneChange) => void>()
  const tell = (key: KnobKey | null, value: number | null) => {
    for (const fn of [...listeners]) {
      try { fn({ key, value, preset }) } catch { /* a listener never stops the tuner */ }
    }
  }
  const run = (key: KnobKey) => {
    const apply = appliers[key]
    if (!apply) return
    try { apply(preset.knobs[key]); wiring[key] = 'applied' } catch { wiring[key] = 'error' }
  }
  const put = (knobs: Record<KnobKey, number>) => { preset = { ...preset, knobs } }
  return {
    get: () => ({ ...preset, knobs: { ...preset.knobs } }),
    knob: (key) => preset.knobs[key],
    set(key, value) {
      const v = clampKnob(key, value)
      if (v === preset.knobs[key]) return v
      put({ ...preset.knobs, [key]: v })
      run(key)
      tell(key, v)
      return v
    },
    setPreset(input) {
      const { preset: next, warnings } = parsePreset(input, preset)
      const changed = KNOB_KEYS.filter((k) => next.knobs[k] !== preset.knobs[k])
      preset = next
      for (const key of changed) run(key)
      tell(null, null)
      return warnings
    },
    reset(key) {
      const def = defaultPreset()
      if (key) put({ ...preset.knobs, [key]: def.knobs[key] })
      else put({ ...def.knobs })
      for (const k of key ? [key] : KNOB_KEYS) run(k)
      tell(key ?? null, key ? preset.knobs[key] : null)
    },
    rename(name) { preset = { ...preset, name: name.trim().slice(0, NAME_MAX) || 'untitled' }; tell(null, null) },
    export: () => serializePreset(preset),
    status: () => ({ ...wiring }),
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
  }
}

/**
 * The appliers that reach the engine through what it already exposes: `engine.march.setMotionBlur` for motion blur.
 * The other knobs need their own consumer (drive-cam's spring and FOV bias, the car's grip and steering, the neon
 * and the ducking); until the page supplies an applier for them they read `unwired` and agents can tell.
 */
export function raceTunerAppliers(engine: unknown, extra: KnobAppliers = {}): KnobAppliers {
  const march = (engine as { march?: { setMotionBlur?: (strength: number) => void } } | null | undefined)?.march
  const out: KnobAppliers = {}
  if (typeof march?.setMotionBlur === 'function') out.motionBlur = (v) => march.setMotionBlur!(v)
  return { ...out, ...extra }
}

// ── The agents' getter and setter ──

/** The Studio extension whose tools let an agent read the live preset and apply one (or single knobs). */
export function raceTunerExtension(tuner: RaceTuner): StudioExtension {
  return {
    id: 'race-tuner',
    title: 'Race Tuner',
    gameTools: [
      {
        name: 'get_preset',
        description: 'Read the live Race Tuner preset (tire grip, drift bias, steering curve, chase-cam spring, FOV, distance, height and pitch, motion blur, street neon, audio ducking): the schema-tagged preset object, its exported JSON text, and which knobs reach the engine.',
        access: 'observe',
        schema: { type: 'object', properties: {} },
        run: () => ({ preset: tuner.get(), json: tuner.export(), wiring: tuner.status(), knobs: knobsSchema() }),
      },
      {
        name: 'set_preset',
        description: 'Apply a Race Tuner preset (an exported preset object or its JSON text) and/or single knob values, or reset to defaults first. Values are clamped to each knob\'s range; the reply lists what was clamped or ignored.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            preset: { description: 'A preset object { schema, name, knobs } or its JSON text.' },
            knobs: knobsSchema(),
            reset: { type: 'boolean', description: 'Reset every knob to its default before applying.' },
          },
        },
        run: (_ctx, args) => {
          const warnings: string[] = []
          if (args.reset === true) tuner.reset()
          if (args.preset !== undefined) warnings.push(...tuner.setPreset(args.preset))
          if (args.knobs !== undefined) warnings.push(...tuner.setPreset({ knobs: args.knobs }))
          return { preset: tuner.get(), json: tuner.export(), wiring: tuner.status(), warnings }
        },
      },
    ],
  }
}

// ── The drawer ──

/** What the drawer needs of a document; `document` is one, and so is the small stand-in the test uses. */
export interface RaceTunerMountOptions {
  readonly tuner: RaceTuner
  readonly parent?: HTMLElement
  readonly doc?: Document
  /** `KeyboardEvent.code` that opens and closes the drawer (default F8); `null` leaves it to the tab. */
  readonly toggleKey?: string | null
  /** Whether the closed drawer leaves its Tune tab on the screen's edge (default true). The game passes false and opens it by key, so play keeps a clear edge. */
  readonly tab?: boolean
  /** The kit, to give the sliders and keys their voxels; 'auto' loads it unless the page says `?kit=plain`; null is plain. */
  readonly kit?: { adopt(root?: Element): void } | 'auto' | null
  /** Where Export Preset JSON goes: a file save, and a copy to the clipboard. The defaults use the browser. */
  readonly save?: (filename: string, text: string) => void | Promise<void>
  readonly copy?: (text: string) => void | Promise<void>
  /** Also publishes `globalThis.raceTune` (the live knob values) and `globalThis.raceTuner` (the tuner); default true. */
  readonly publish?: boolean
}

export interface RaceTunerMount {
  readonly element: HTMLElement
  readonly isOpen: boolean
  open(): void
  close(): void
  toggle(): void
  dispose(): void
}

const STYLE_ID = 'race-tuner-style'
const STYLE = `
.race-tuner{position:fixed;top:0;right:0;bottom:0;z-index:40;width:min(22rem,92vw);box-sizing:border-box;display:flex;flex-direction:column;
  background:color-mix(in srgb,#0b0d16 92%,transparent);color:#e8ecff;font:14px/1.35 system-ui,sans-serif;border-left:1px solid #2b3dff55;
  transform:translateX(100%);transition:transform .18s ease-out;overscroll-behavior:contain}
.race-tuner[data-open="true"]{transform:none}
.race-tuner header,.race-tuner footer{display:flex;gap:.5rem;align-items:center;padding:.6rem .8rem}
.race-tuner header{justify-content:space-between}
.race-tuner h2{margin:0;font-size:1rem;letter-spacing:.04em;text-transform:uppercase}
.race-tuner .rt-body{flex:1;overflow:auto;padding:0 .8rem}
.race-tuner fieldset{border:0;margin:0 0 .8rem;padding:0}
.race-tuner legend{padding:0;margin:.4rem 0;font-size:.72rem;letter-spacing:.08em;text-transform:uppercase;opacity:.65}
.race-tuner .rt-knob{display:block;margin:0 0 .65rem}
.race-tuner .rt-row{display:flex;justify-content:space-between;gap:.5rem}
.race-tuner output{font-variant-numeric:tabular-nums;opacity:.85}
.race-tuner input[type=range]{width:100%;accent-color:#2b3dff}
.race-tuner small{display:block;opacity:.6;font-size:.72rem}
.race-tuner [role=status]{flex:1;font-size:.72rem;opacity:.75;min-height:1.2em}
.race-tuner-tab{position:fixed;right:0;top:50%;z-index:39;transform:translateY(-50%);writing-mode:vertical-rl;padding:.6rem .35rem;cursor:pointer}
.race-tuner[data-open="true"]~.race-tuner-tab{display:none}
@media (max-width:640px){.race-tuner{top:auto;left:0;width:auto;max-height:46vh;border-left:0;border-top:1px solid #2b3dff55;transform:translateY(100%)}
  .race-tuner-tab{writing-mode:horizontal-tb;top:auto;bottom:0;right:.5rem;transform:none}}
@media (prefers-reduced-motion:reduce){.race-tuner{transition:none}}
`

const fmt = (def: KnobDef, v: number) => {
  const places = def.step >= 1 ? 0 : def.step >= 0.1 ? 1 : 2
  return `${v.toFixed(places)}${def.unit}`
}

export function mountRaceTuner(options: RaceTunerMountOptions): RaceTunerMount {
  const { tuner } = options
  const doc = options.doc ?? document
  const parent = options.parent ?? doc.body
  const toggleKey = options.toggleKey === undefined ? 'F8' : options.toggleKey

  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style')
    style.id = STYLE_ID
    style.textContent = STYLE
    doc.head.append(style)
  }

  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
    const el = doc.createElement(tag)
    for (const [k, v] of Object.entries(props)) el.setAttribute(k, v)
    el.append(...kids)
    return el
  }

  const status = make('p', { role: 'status', 'aria-live': 'polite' })
  const nameInput = make('input', { type: 'text', class: 'vx-input', 'aria-label': 'Preset name', maxlength: String(NAME_MAX), value: tuner.get().name, 'data-race-name': '' })
  const sync: Array<() => void> = []
  const body = make('div', { class: 'rt-body' }, nameInput)
  const groups = [...new Set(KNOBS.map((k) => k.group))]
  for (const group of groups) {
    const set = make('fieldset', {}, make('legend', {}, group))
    for (const def of KNOBS.filter((k) => k.group === group)) {
      const id = `race-tuner-${def.key}`
      const out = make('output', { for: id })
      const input = make('input', { id, type: 'range', min: String(def.min), max: String(def.max), step: String(def.step), value: String(tuner.knob(def.key)), 'data-race-knob': def.key })
      const show = () => { const v = tuner.knob(def.key); input.value = String(v); out.textContent = fmt(def, v); input.setAttribute('aria-valuetext', fmt(def, v)) }
      input.addEventListener('input', () => { tuner.set(def.key, Number((input as HTMLInputElement).value)) })
      input.addEventListener('dblclick', () => tuner.reset(def.key))
      sync.push(show)
      set.append(make('label', { class: 'rt-knob', for: id },
        make('span', { class: 'rt-row' }, make('span', {}, def.label), out),
        make('span', { class: 'vx-slider' }, input),
        make('small', {}, def.hint)))
    }
    body.append(set)
  }

  const exportBtn = make('button', { type: 'button', class: 'vx-button', 'data-vx-kind': 'main', 'data-race-action': 'export' }, 'Export Preset JSON')
  const resetBtn = make('button', { type: 'button', class: 'vx-button', 'data-race-action': 'reset' }, 'Reset')
  const closeBtn = make('button', { type: 'button', class: 'vx-button', 'data-race-action': 'close', 'aria-label': 'Close the race tuner' }, 'Close')
  const panel = make('aside', { class: 'race-tuner', 'aria-label': 'Race tuner', 'data-open': 'false', inert: '' },
    make('header', {}, make('h2', {}, 'Race tuner'), closeBtn),
    body,
    make('footer', {}, exportBtn, resetBtn, status))
  const tab = make('button', { type: 'button', class: 'vx-button race-tuner-tab', 'data-race-action': 'open', 'aria-label': 'Open the race tuner' }, 'Tune')

  let open = false
  const setOpen = (on: boolean) => {
    open = on
    panel.setAttribute('data-open', String(on))
    if (on) panel.removeAttribute('inert'); else panel.setAttribute('inert', '')
    tab.hidden = on || options.tab === false
  }

  const saveFile = options.save ?? ((filename: string, text: string) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
    const a = make('a', { href: url, download: filename })
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  })
  const copyText = options.copy ?? ((text: string) => navigator.clipboard.writeText(text))

  exportBtn.addEventListener('click', async () => {
    const text = tuner.export()
    const filename = `race-preset-${tuner.get().name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'untitled'}.json`
    const done: string[] = []
    try { await saveFile(filename, text); done.push(`saved ${filename}`) } catch { /* said below */ }
    try { await copyText(text); done.push('copied to the clipboard') } catch { /* said below */ }
    status.textContent = done.length ? `Exported: ${done.join(', ')}.` : 'Export failed: the browser would not save or copy it. The preset is still readable through the game_ext_race_tuner_get_preset tool.'
  })
  resetBtn.addEventListener('click', () => { tuner.reset(); status.textContent = 'Reset to defaults.' })
  closeBtn.addEventListener('click', () => setOpen(false))
  tab.addEventListener('click', () => setOpen(true))
  nameInput.addEventListener('change', () => tuner.rename((nameInput as HTMLInputElement).value))

  const onKey = (e: KeyboardEvent) => {
    if (toggleKey && e.code === toggleKey && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey) { setOpen(!open); e.preventDefault() }
  }
  doc.addEventListener('keydown', onKey)

  const unsubscribe = tuner.subscribe(() => { for (const fn of sync) fn(); (nameInput as HTMLInputElement).value = tuner.get().name })
  for (const fn of sync) fn()

  tab.hidden = options.tab === false
  parent.append(panel, tab)

  const g = globalThis as Record<string, unknown>
  const publish = options.publish !== false
  const live = Object.fromEntries(KNOB_KEYS.map((key) => [key, { enumerable: true, get: () => tuner.knob(key) }]))
  if (publish) { g.raceTune = Object.defineProperties({}, live); g.raceTuner = tuner }

  const kit = options.kit === undefined ? 'auto' : options.kit
  if (kit === 'auto') {
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('kit') !== 'plain') {
      void import(/* @vite-ignore */ new URL('../kit/src/index.js', import.meta.url).href).then((k: { adopt(root?: Element): void }) => k.adopt(panel)).catch(() => {})
    }
  } else if (kit) kit.adopt(panel)

  return {
    element: panel,
    get isOpen() { return open },
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!open),
    dispose() {
      unsubscribe()
      doc.removeEventListener('keydown', onKey)
      panel.remove()
      tab.remove()
      if (publish && g.raceTuner === tuner) { delete g.raceTune; delete g.raceTuner }
    },
  }
}
