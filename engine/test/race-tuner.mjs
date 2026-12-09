// Race Tuner (page/race-tuner.ts): the preset's schema and its round trip, clamping, the exported JSON, the live
// tuner (appliers, honest wiring, listeners), the Studio extension an agent reads the preset through, and the
// drawer itself on a small stand-in document. No GPU and no browser.
//
//   node test/race-tuner.mjs
import assert from 'node:assert/strict'
import {
  KNOBS, KNOB_KEYS, PRESET_SCHEMA, RaceTunerError, clampKnob, createRaceTuner, defaultPreset, knobsSchema,
  mountRaceTuner, parsePreset, raceTunerAppliers, raceTunerExtension, serializePreset,
} from '../page/race-tuner.ts'
import { StudioExtensionRegistry } from '../page/studio/ext.ts'

const failures = []
let passed = 0
const test = async (what, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${what}`) } catch (err) {
    failures.push(what)
    console.log(`  FAIL ${what}\n       ${(err instanceof Error ? err.message : String(err)).split('\n').join('\n       ')}`)
  }
}

// A small deterministic generator, so a failure is the same failure next time.
const seeded = (seed) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }

// ── The table ──
await test('every knob has a range, a step and a default inside it; keys are unique and the six asked-for controls are all there', () => {
  assert.equal(new Set(KNOB_KEYS).size, KNOBS.length)
  for (const k of KNOBS) {
    assert.ok(k.min < k.max && k.step > 0 && k.default >= k.min && k.default <= k.max, `${k.key} range`)
    assert.ok(k.label && k.hint && k.group, `${k.key} words`)
  }
  for (const wanted of ['tireGrip', 'driftBias', 'steerCurve', 'chaseSpring', 'chaseFov', 'chaseDistance', 'chaseHeight', 'chasePitch', 'motionBlur', 'neonIntensity', 'duckGain']) {
    assert.ok(KNOB_KEYS.includes(wanted), `knob ${wanted}`)
  }
})

// ── Round trip ──
await test('the default preset survives serialise → parse unchanged, and the text is stable', () => {
  const p = defaultPreset()
  const text = serializePreset(p)
  assert.ok(text.endsWith('\n'))
  const back = parsePreset(text)
  assert.deepEqual(back.preset, p)
  assert.deepEqual(back.warnings, [])
  assert.equal(serializePreset(back.preset), text)
  assert.equal(JSON.parse(text).schema, PRESET_SCHEMA)
  assert.deepEqual(Object.keys(JSON.parse(text).knobs), KNOB_KEYS)
})

await test('200 random in-range presets round-trip exactly, with no warnings', () => {
  const rnd = seeded(7)
  for (let i = 0; i < 200; i++) {
    const knobs = Object.fromEntries(KNOBS.map((k) => [k.key, clampKnob(k.key, k.min + rnd() * (k.max - k.min))]))
    const p = { schema: PRESET_SCHEMA, name: `lap ${i}`, knobs }
    const text = serializePreset(p)
    const { preset, warnings } = parsePreset(text)
    assert.deepEqual(preset, p)
    assert.deepEqual(warnings, [])
    assert.equal(serializePreset(preset), text)
  }
})

await test('a bare knob map and a wrapped preset read the same', () => {
  const a = parsePreset({ tireGrip: 1.2, motionBlur: 0.5 }).preset
  const b = parsePreset({ schema: PRESET_SCHEMA, knobs: { tireGrip: 1.2, motionBlur: 0.5 } }).preset
  assert.deepEqual(a.knobs, b.knobs)
  assert.equal(a.knobs.tireGrip, 1.2)
  assert.equal(a.knobs.neonIntensity, 1, 'a missing knob keeps its default')
})

// ── Clamping ──
await test('out-of-range values clamp to the range, each with a warning', () => {
  const { preset, warnings } = parsePreset({ knobs: { tireGrip: 9, driftBias: -9, motionBlur: 1.0001, chaseFov: -99, duckGain: 2 } })
  assert.equal(preset.knobs.tireGrip, 1.5)
  assert.equal(preset.knobs.driftBias, -1)
  assert.equal(preset.knobs.motionBlur, 1)
  assert.equal(preset.knobs.chaseFov, -20)
  assert.equal(preset.knobs.duckGain, 2)
  assert.equal(warnings.length, 4, warnings.join(' | '))
})

await test('NaN, Infinity, strings and null never become a knob value', () => {
  const base = parsePreset({ tireGrip: 1.3 }).preset
  const { preset, warnings } = parsePreset({ knobs: { tireGrip: Number.NaN, driftBias: 'fast', steerCurve: null, chaseSpring: Infinity } }, base)
  assert.equal(preset.knobs.tireGrip, 1.3, 'keeps the base value')
  assert.equal(preset.knobs.driftBias, 0)
  assert.equal(warnings.length, 4)
  assert.equal(clampKnob('tireGrip', Number.NaN), 1)
  assert.equal(clampKnob('tireGrip', '1.25'), 1.25)
  assert.equal(clampKnob('tireGrip', ''), 1)
  assert.equal(clampKnob('motionBlur', 0.123456), 0.1235, 'four places')
})

await test('unknown knobs warn and are dropped; the exported preset never carries them', () => {
  const { preset, warnings } = parsePreset({ knobs: { tireGrip: 1.1, turbo: 11 } })
  assert.equal(warnings.length, 1)
  assert.ok(/turbo/.test(warnings[0]))
  assert.equal('turbo' in JSON.parse(serializePreset(preset)).knobs, false)
  assert.throws(() => clampKnob('turbo', 1), RaceTunerError)
})

await test('a preset that cannot be read throws, rather than guessing', () => {
  assert.throws(() => parsePreset('{nope'), RaceTunerError)
  assert.throws(() => parsePreset('[1,2]'), RaceTunerError)
  assert.throws(() => parsePreset(null), RaceTunerError)
  assert.throws(() => parsePreset({ schema: 'voxelwright.race-tuner/2', knobs: {} }), /Unsupported preset schema/)
  assert.throws(() => parsePreset({ knobs: [1] }), RaceTunerError)
})

await test('a name is trimmed and capped, and an empty one keeps the base name', () => {
  assert.equal(parsePreset({ name: '  Tunnel run  ' }).preset.name, 'Tunnel run')
  assert.equal(parsePreset({ name: 'x'.repeat(200) }).preset.name.length, 60)
  assert.equal(parsePreset({ name: '   ' }).preset.name, 'default')
})

// ── The live tuner ──
await test('set clamps, calls the applier with the clamped value, and tells subscribers once; no change is no event', () => {
  const applied = []
  const seen = []
  const tuner = createRaceTuner({ apply: { tireGrip: (v) => applied.push(v) } })
  tuner.subscribe((c) => seen.push([c.key, c.value]))
  assert.equal(tuner.set('tireGrip', 7), 1.5)
  assert.deepEqual(applied, [1.5])
  assert.deepEqual(seen, [['tireGrip', 1.5]])
  assert.equal(tuner.set('tireGrip', 1.5), 1.5)
  assert.equal(applied.length, 1)
  assert.equal(seen.length, 1)
})

await test('status says which knobs reach anything; a throwing applier is an error, not a crash', () => {
  const tuner = createRaceTuner({ apply: { motionBlur: () => { throw new Error('gpu lost') }, neonIntensity: () => {} } })
  assert.equal(tuner.status().tireGrip, 'unwired')
  assert.equal(tuner.status().neonIntensity, 'applied')
  tuner.set('motionBlur', 0.9)
  assert.equal(tuner.status().motionBlur, 'error')
  assert.equal(tuner.knob('motionBlur'), 0.9, 'the value is still held')
  tuner.set('tireGrip', 1.2)
  assert.equal(tuner.status().tireGrip, 'unwired', 'setting an unwired knob does not make it wired')
})

await test('setPreset runs only the appliers of knobs that changed, and returns what it clamped', () => {
  const ran = []
  const tuner = createRaceTuner({ apply: Object.fromEntries(KNOB_KEYS.map((k) => [k, () => ran.push(k)])) })
  tuner.set('tireGrip', 1.1)
  ran.length = 0
  const warnings = tuner.setPreset({ knobs: { tireGrip: 1.1, driftBias: 0.5, duckGain: 50 } })
  assert.deepEqual(ran.sort(), ['driftBias', 'duckGain'])
  assert.equal(warnings.length, 1)
  assert.equal(tuner.knob('duckGain'), 2)
  assert.equal(tuner.knob('tireGrip'), 1.1, 'a knob the preset does not name keeps its live value')
})

await test('reset puts one knob or all of them back and runs their appliers', () => {
  const ran = []
  const tuner = createRaceTuner({ apply: { tireGrip: (v) => ran.push(['g', v]), driftBias: (v) => ran.push(['d', v]) } })
  tuner.set('tireGrip', 1.4); tuner.set('driftBias', 0.7)
  ran.length = 0
  tuner.reset('tireGrip')
  assert.deepEqual(ran, [['g', 1]])
  assert.equal(tuner.knob('driftBias'), 0.7)
  tuner.reset()
  assert.deepEqual(tuner.get().knobs, defaultPreset().knobs)
})

await test('export is the serialised live preset, and it reads back as the same preset', () => {
  const tuner = createRaceTuner()
  tuner.set('steerCurve', 1.35); tuner.set('chaseFov', 12); tuner.rename('Tunnel run')
  const text = tuner.export()
  assert.equal(text, serializePreset(tuner.get()))
  assert.deepEqual(parsePreset(text).preset, tuner.get())
  assert.equal(JSON.parse(text).name, 'Tunnel run')
  const other = createRaceTuner({ initial: text })
  assert.deepEqual(other.get(), tuner.get(), 'a tuner started from an exported preset holds it')
})

await test('get() is a copy; a subscriber that throws does not stop the others; unsubscribe works', () => {
  const tuner = createRaceTuner()
  const copy = tuner.get()
  copy.knobs.tireGrip = 1.4
  assert.equal(tuner.knob('tireGrip'), 1)
  let n = 0
  tuner.subscribe(() => { throw new Error('bad listener') })
  const off = tuner.subscribe(() => n++)
  tuner.set('driftBias', 0.2)
  off()
  tuner.set('driftBias', 0.3)
  assert.equal(n, 1)
})

await test('raceTunerAppliers reaches motion blur through march.setMotionBlur and says nothing else is wired', () => {
  const calls = []
  const a = raceTunerAppliers({ march: { setMotionBlur: (v) => calls.push(v) } })
  assert.deepEqual(Object.keys(a), ['motionBlur'])
  createRaceTuner({ apply: a }).set('motionBlur', 0.8)
  assert.deepEqual(calls, [0.8])
  assert.deepEqual(Object.keys(raceTunerAppliers(null)), [])
  assert.deepEqual(Object.keys(raceTunerAppliers({}, { neonIntensity: () => {} })), ['neonIntensity'])
})

// ── The agents' getter and setter ──
await test('the extension advertises the getter and setter under the names agents call, with the knob ranges in its schema', async () => {
  const tuner = createRaceTuner()
  const registry = new StudioExtensionRegistry()
  registry.register(raceTunerExtension(tuner))
  const tools = Object.fromEntries(registry.advertisedGameTools().map((t) => [t.name, t]))
  assert.deepEqual(Object.keys(tools).sort(), ['game_ext_race_tuner_get_preset', 'game_ext_race_tuner_set_preset'])
  assert.equal(tools.game_ext_race_tuner_get_preset.access, 'observe')
  assert.equal(tools.game_ext_race_tuner_set_preset.access, 'act')
  const props = tools.game_ext_race_tuner_set_preset.schema.properties.knobs.properties
  assert.deepEqual(Object.keys(props), KNOB_KEYS)
  for (const k of KNOBS) assert.deepEqual([props[k.key].minimum, props[k.key].maximum], [k.min, k.max])
  assert.deepEqual(knobsSchema().properties, props)
})

await test('an agent sets knobs through the tool and reads back the exported JSON a person would have saved', async () => {
  const tuner = createRaceTuner({ apply: { motionBlur: () => {} } })
  const registry = new StudioExtensionRegistry()
  registry.register(raceTunerExtension(tuner))
  const set = await registry.runGameTool('game_ext_race_tuner_set_preset', {}, { knobs: { tireGrip: 1.25, motionBlur: 5 } })
  assert.equal(set.preset.knobs.tireGrip, 1.25)
  assert.equal(set.preset.knobs.motionBlur, 1)
  assert.equal(set.warnings.length, 1)
  const got = await registry.runGameTool('game_ext_race_tuner_get_preset', {}, {})
  assert.equal(got.json, tuner.export())
  assert.deepEqual(parsePreset(got.json).preset, tuner.get())
  assert.equal(got.wiring.motionBlur, 'applied')
  assert.equal(got.wiring.tireGrip, 'unwired')
  const whole = await registry.runGameTool('game_ext_race_tuner_set_preset', {}, { reset: true, preset: serializePreset(parsePreset({ steerCurve: 0.8 }).preset) })
  assert.equal(whole.preset.knobs.steerCurve, 0.8)
  assert.equal(whole.preset.knobs.tireGrip, 1, 'reset ran before the preset')
  await assert.rejects(registry.runGameTool('game_ext_race_tuner_set_preset', {}, { preset: '{"schema":"other/9"}' }), RaceTunerError)
})

// ── The drawer, on a stand-in document ──
class El {
  constructor(tag) { this.tag = tag; this.attrs = new Map(); this.kids = []; this.on = new Map(); this.parent = null; this.hidden = false; this.value = '' }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'value') this.value = String(v); if (k === 'id') this.id = String(v) }
  getAttribute(k) { return this.attrs.get(k) ?? null }
  removeAttribute(k) { this.attrs.delete(k) }
  hasAttribute(k) { return this.attrs.has(k) }
  append(...nodes) { for (const n of nodes) { if (n instanceof El) n.parent = this; this.kids.push(n) } }
  remove() { if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this); this.parent = null }
  addEventListener(type, fn) { this.on.set(type, [...(this.on.get(type) ?? []), fn]) }
  removeEventListener(type, fn) { this.on.set(type, (this.on.get(type) ?? []).filter((f) => f !== fn)) }
  async fire(type, event = {}) { for (const fn of this.on.get(type) ?? []) await fn({ preventDefault() { this.prevented = true }, ...event }) }
  click() { return this.fire('click') }
  get textContent() { return this.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join('') }
  set textContent(t) { this.kids = [String(t)] }
  find(pred) { for (const k of this.kids) { if (k instanceof El) { if (pred(k)) return k; const f = k.find(pred); if (f) return f } } return null }
}
const attr = (k, v) => (el) => el.getAttribute(k) === v
function standInDocument() {
  const doc = new El('document')
  doc.head = new El('head'); doc.body = new El('body')
  doc.createElement = (tag) => new El(tag)
  doc.getElementById = (id) => doc.head.find((e) => e.id === id)
  return doc
}

await test('the drawer opens on its key, its sliders drive the tuner, and the tuner drives its sliders', async () => {
  const doc = standInDocument()
  const tuner = createRaceTuner()
  const mount = mountRaceTuner({ tuner, doc, parent: doc.body, kit: null, publish: false })
  assert.equal(mount.isOpen, false)
  assert.ok(mount.element.hasAttribute('inert'), 'closed: out of the tab order')
  const press = { code: 'F8', repeat: false, ctrlKey: false, metaKey: false, altKey: false }
  await doc.fire('keydown', press)
  assert.equal(mount.isOpen, true)
  assert.equal(mount.element.getAttribute('data-open'), 'true')
  assert.ok(!mount.element.hasAttribute('inert'))
  await doc.fire('keydown', { ...press, repeat: true })
  assert.equal(mount.isOpen, true, 'a held key does not flicker it')
  await doc.fire('keydown', { ...press, code: 'KeyW' })
  assert.equal(mount.isOpen, true, 'other keys are the car\'s')

  const sliders = []
  mount.element.find((e) => { if (e.getAttribute('data-race-knob')) sliders.push(e); return false })
  assert.deepEqual(sliders.map((s) => s.getAttribute('data-race-knob')), KNOB_KEYS, 'one slider per knob, from the table')
  const grip = sliders[0]
  assert.deepEqual([grip.getAttribute('min'), grip.getAttribute('max'), grip.getAttribute('step')], ['0.5', '1.5', '0.01'])
  grip.value = '1.2'
  await grip.fire('input')
  assert.equal(tuner.knob('tireGrip'), 1.2)
  grip.value = '99'
  await grip.fire('input')
  assert.equal(tuner.knob('tireGrip'), 1.5, 'a slider cannot push past the range')
  assert.equal(grip.value, '1.5', 'and shows what the tuner holds')

  tuner.set('driftBias', -0.4) // an agent's change shows in the drawer
  const drift = sliders[1]
  assert.equal(drift.value, '-0.4')
  const out = mount.element.find((e) => e.tag === 'output' && e.getAttribute('for') === 'race-tuner-driftBias')
  assert.equal(out.textContent, '-0.40')

  await grip.fire('dblclick')
  assert.equal(tuner.knob('tireGrip'), 1, 'double-click puts a knob back')
  mount.close()
  assert.equal(mount.isOpen, false)
  mount.dispose()
  assert.equal(doc.body.kids.length, 0)
})

await test('Export Preset JSON saves and copies the exact JSON the tuner holds, and says what it did', async () => {
  const doc = standInDocument()
  const tuner = createRaceTuner()
  tuner.set('chaseFov', 9); tuner.rename('Market St pack')
  const saved = [], copied = []
  const mount = mountRaceTuner({ tuner, doc, parent: doc.body, kit: null, publish: false, save: (f, t) => { saved.push([f, t]) }, copy: (t) => { copied.push(t) } })
  const button = mount.element.find(attr('data-race-action', 'export'))
  assert.equal(button.textContent, 'Export Preset JSON')
  await button.click()
  assert.deepEqual(saved, [['race-preset-market-st-pack.json', tuner.export()]])
  assert.deepEqual(copied, [tuner.export()])
  assert.deepEqual(parsePreset(saved[0][1]).preset, tuner.get())
  const status = mount.element.find(attr('role', 'status'))
  assert.match(status.textContent, /saved race-preset-market-st-pack\.json, copied/)

  const half = mountRaceTuner({ tuner, doc: standInDocument(), kit: null, publish: false, parent: new El('body'), save: () => { throw new Error('no disk') }, copy: () => {} })
  await half.element.find(attr('data-race-action', 'export')).click()
  assert.match(half.element.find(attr('role', 'status')).textContent, /copied to the clipboard/)
  const none = mountRaceTuner({ tuner, doc: standInDocument(), kit: null, publish: false, parent: new El('body'), save: () => { throw new Error('x') }, copy: () => { throw new Error('y') } })
  await none.element.find(attr('data-race-action', 'export')).click()
  assert.match(none.element.find(attr('role', 'status')).textContent, /Export failed/, 'a failed export is not reported as done')
})

await test('the drawer publishes the live knob values for the page to read, and withdraws them on dispose', () => {
  const doc = standInDocument()
  const tuner = createRaceTuner()
  const mount = mountRaceTuner({ tuner, doc, parent: doc.body, kit: null })
  try {
    assert.equal(globalThis.raceTuner, tuner)
    tuner.set('neonIntensity', 2.2)
    assert.equal(globalThis.raceTune.neonIntensity, 2.2)
    assert.deepEqual(Object.keys(globalThis.raceTune), KNOB_KEYS)
  } finally { mount.dispose() }
  assert.equal(globalThis.raceTuner, undefined)
  assert.equal(globalThis.raceTune, undefined)
})

console.log(failures.length ? `\nrace-tuner: ${failures.length} failed, ${passed} passed\n  ${failures.join('\n  ')}` : `\nrace-tuner: ${passed} checks passed`)
process.exit(failures.length ? 1 : 0)
