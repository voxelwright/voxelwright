// The Esc Settings console (#1331, page/settings-console.ts, page/realm-ui.ts) in plain Node, no browser:
//   - the six-tab rail keeps exactly one tab selected, and the focused tab is always that one, whether a click, the
//     arrows / Home / End, or a focus from elsewhere (a gamepad's d-pad, input.ts `padFocus`, walks every button and
//     lands on `tabindex="-1"` tabs; before #1331 that lit a second tab beside the selected one);
//   - Speed units and Show speedometer save `vw.speedUnit` / `vw.showSpeedo` through hud-shell.ts, announce
//     `HUD_PREFS_EVENT`, follow it from elsewhere, and survive a reload;
//   - all six panes and their controls are in the panel's markup, the slide toggles and faders are the machined CSS
//     ones (not the kit's voxels), the footer is three utility keys and the action pair, and the typed FPS limit is wide
//     enough for its placeholder.
//
//   node test/settings-console.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DEFAULT_SPEED_UNIT, EXPERIMENTAL_ATTR, EXPERIMENTAL_ENTRY, EXPERIMENTAL_SETTINGS_KEY, HUD_PREFS_EVENT, loadExperimentalSettings, loadUiAccess, saveSpeedUnit, SHOW_SPEEDO_KEY, SPEED_UNIT_KEY, UI_ACCESS_PREF } from '../page/hud-shell.ts'
import { featureWorks, LIMIT_MAX, LIMIT_MIN, QUALITY_TIERS, qualityFeaturesOf, qualityProfileFor } from '../page/perf-mode.ts'
import {
  bindDrivingHudPrefs, createTabRail, drivingHudMarkup, faderFraction, faderMarks, faderMarkup, FINISH_TILE_ORDER, finishTilesMarkup, limitFieldCh,
  pctText, SETTINGS_TABS, SLIDE_TOGGLE, switchRowMarkup, tabKeyMarkup, UI_SCALE_MARKS, UI_SCALE_MAX, UI_SCALE_MIN,
} from '../page/settings-console.ts'
import { bindAim } from '../page/realm-ui/aim.ts'
import { realmSource as rui, realmCss as css } from './realm-ui-source.mjs'

const failures = []
const check = (what, fn) => {
  try {
    fn()
    console.log(`  ok   ${what}`)
  } catch (err) {
    console.log(`  FAIL ${what}: ${err instanceof Error ? err.message : String(err)}`)
    failures.push(what)
  }
}
const memStorage = () => {
  const m = new Map()
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)) }, removeItem: (k) => { m.delete(k) }, m }
}

// ── A small stand-in for the console's keys and the focus, behaving as a browser and input.ts's pad do ──
function railWorld() {
  const doc = { active: null }
  const key = (name) => {
    const ls = new Map(), attrs = new Map()
    const el = {
      name, dataset: {}, tabIndex: -1,
      setAttribute: (k, v) => attrs.set(k, String(v)), getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener: (t, f) => { if (!ls.has(t)) ls.set(t, []); ls.get(t).push(f) },
      fire: (t, e = {}) => { for (const f of ls.get(t) ?? []) f(e) },
      // (A browser fires `focus` only when the focus moves, with where it came from as `relatedTarget`.)
      focus: () => { const from = doc.active; if (from === el) return; doc.active = el; el.fire('focus', { relatedTarget: from }) },
    }
    return el
  }
  const close = key('close')
  const tabs = SETTINGS_TABS.map((t) => { const el = key(`tab:${t.id}`); el.dataset.tab = t.id; return el })
  const controls = new Map(SETTINGS_TABS.map((t) => [t.id, [key(`${t.id}:a`), key(`${t.id}:b`)]]))
  const footer = [key('credits'), key('resume')]
  const panes = new Map(SETTINGS_TABS.map((t) => [t.id, { hidden: false }]))
  const hostLs = []
  const changes = []
  const rail = createTabRail({
    host: { addEventListener: (t, f) => hostLs.push(f) }, tabs, panes, order: SETTINGS_TABS.map((t) => t.id), initial: 'world',
    onChange: (id) => changes.push(id),
    enterPane: (id) => controls.get(id)[0].focus(),
  })
  const press = (k) => { let prevented = false; for (const f of hostLs) f({ key: k, preventDefault: () => { prevented = true }, stopPropagation() {} }); return prevented }
  /** A mouse or a finger: pointerdown, the focus, then a click with a count. */
  const tap = (el) => { el.fire('pointerdown'); el.focus(); el.fire('click', { detail: 1 }) }
  /** A pad's A, or Enter / Space: a click with no count on what has the focus. */
  const accept = () => doc.active?.fire('click', { detail: 0 })
  /** input.ts `nav`: one flat list of the shown buttons in DOM order, the d-pad steps it and wraps. */
  const shownList = () => [close, ...tabs, ...[...panes].filter(([, p]) => !p.hidden).flatMap(([id]) => controls.get(id)), ...footer]
  const step = (back = false) => {
    const list = shownList(), at = list.indexOf(doc.active)
    list[at < 0 ? (back ? list.length - 1 : 0) : (at + (back ? -1 : 1) + list.length) % list.length].focus()
  }
  /** What a player sees: which tabs look chosen (lit). */
  const lit = () => tabs.filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.dataset.tab)
  const invariant = (where) => {
    const l = lit()
    assert.equal(l.length, 1, `${where}: exactly one tab is lit, saw ${JSON.stringify(l)}`)
    assert.equal(l[0], rail.active, `${where}: the lit tab is the active one`)
    assert.deepEqual(tabs.filter((t) => t.tabIndex === 0).map((t) => t.dataset.tab), l, `${where}: only the lit tab is in the tab order`)
    assert.deepEqual([...panes].filter(([, p]) => !p.hidden).map(([id]) => id), l, `${where}: only the lit tab's pane shows`)
    if (tabs.includes(doc.active)) assert.equal(doc.active.dataset.tab, l[0], `${where}: the focused tab is the lit tab (no second highlight)`)
  }
  return { doc, close, tabs, controls, footer, panes, rail, press, tap, accept, step, lit, invariant, changes }
}

check('the rail starts with World & Sky alone lit and its pane alone shown', () => {
  const w = railWorld()
  w.invariant('start')
  assert.equal(w.rail.active, 'world')
  assert.deepEqual(w.changes, [])
})

check('clicking or tapping each tab lights it alone, focuses it and shows its pane alone', () => {
  const w = railWorld()
  w.controls.get('world')[1].focus()
  for (const t of w.tabs) { w.tap(t); w.invariant(`tap ${t.dataset.tab}`); assert.equal(w.doc.active, t) }
  assert.deepEqual(w.changes, SETTINGS_TABS.slice(1).map((t) => t.id))
})

check('arrows, Home and End move the selection and the focus together, wrapping', () => {
  const w = railWorld()
  w.tabs[0].focus()
  const seen = []
  for (let i = 0; i < 7; i++) { assert.ok(w.press('ArrowDown')); w.invariant(`down ${i}`); seen.push(w.rail.active) }
  assert.deepEqual(seen, ['graphics', 'screen', 'controls', 'comfort', 'system', 'world', 'graphics'])
  assert.ok(w.press('ArrowUp')); assert.equal(w.rail.active, 'world'); w.invariant('up')
  assert.ok(w.press('ArrowLeft')); assert.equal(w.rail.active, 'system'); w.invariant('left wraps')
  assert.ok(w.press('Home')); assert.equal(w.rail.active, 'world'); w.invariant('home')
  assert.ok(w.press('End')); assert.equal(w.rail.active, 'system'); w.invariant('end')
  assert.equal(w.doc.active.dataset.tab, 'system')
  assert.ok(!w.press('a'), 'other keys are left alone')
})

check('a gamepad d-pad walking the rail (tabindex -1 tabs included) lights each tab it lands on, never two', () => {
  const w = railWorld()
  w.close.focus()
  for (let i = 0; i < 6; i++) { w.step(); w.invariant(`pad down ${i}`); assert.equal(w.doc.active, w.tabs[i]) }
  for (let i = 4; i >= 0; i--) { w.step(true); w.invariant(`pad up ${i}`); assert.equal(w.doc.active, w.tabs[i]) }
})

check('a gamepad reaches the controls of every pane: walk the rail to the tab, press A', () => {
  for (const t of SETTINGS_TABS) {
    const w = railWorld()
    w.close.focus()
    for (let n = 0; n < 12 && w.doc.active?.dataset.tab !== t.id; n++) { w.step(); w.invariant(`to ${t.id}`) }
    assert.equal(w.rail.active, t.id)
    w.accept()
    assert.equal(w.doc.active, w.controls.get(t.id)[0], `A on ${t.id} puts the focus in its pane`)
    assert.equal(w.panes.get(t.id).hidden, false)
    w.step(); assert.equal(w.doc.active, w.controls.get(t.id)[1], `the d-pad walks ${t.id}'s pane`)
    w.invariant(`in ${t.id}`)
  }
})

check('coming back up out of a pane, or wrapping in, the focus lands on the lit tab and the selection stays', () => {
  const w = railWorld()
  w.tap(w.tabs[4]) // Comfort
  w.accept()
  assert.equal(w.doc.active, w.controls.get('comfort')[0])
  w.step(true) // up from the pane's first control: the list's previous is the Audio & Sys tab
  w.invariant('up out of comfort')
  assert.equal(w.rail.active, 'comfort')
  assert.equal(w.doc.active, w.tabs[4])
  w.doc.active = w.footer[1]
  w.tabs[0].focus() // the focus trap wrapping onto the first tab
  w.invariant('trap wrap')
  assert.equal(w.rail.active, 'comfort')
  assert.deepEqual(w.changes, ['comfort'])
})

check('a cancelled touch on a tab leaves no tap behind: the pad coming back into the rail there does not select it', () => {
  const w = railWorld()
  const graphics = w.tabs[1]
  graphics.fire('pointerdown'); graphics.fire('pointercancel')
  w.controls.get('world')[0].focus()
  graphics.focus()
  w.invariant('pad entry after a cancelled touch')
  assert.equal(w.rail.active, 'world')
  assert.equal(w.doc.active, w.tabs[0])
})

check('re-selecting the open tab changes nothing; a pointer on it does not steal the focus into the pane', () => {
  const w = railWorld()
  w.tap(w.tabs[2])
  w.tap(w.tabs[2])
  assert.equal(w.doc.active, w.tabs[2])
  w.rail.select('screen', true)
  assert.deepEqual(w.changes, ['screen'])
  w.rail.select('nope')
  w.invariant('unknown id ignored')
})

check('600 mixed taps, d-pad steps, A presses and keys never leave two tabs lit', () => {
  const w = railWorld()
  let seed = 1331
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
  const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End']
  for (let i = 0; i < 600; i++) {
    const r = rnd(6)
    if (r === 0) w.tap(w.tabs[rnd(6)])
    else if (r === 1) w.step(false)
    else if (r === 2) w.step(true)
    else if (r === 3) w.accept()
    else if (r === 4) { if (w.tabs.includes(w.doc.active)) w.press(keys[rnd(keys.length)]) }
    else w.doc.active = null // the focus left for the world
    w.invariant(`step ${i}`)
  }
})

// ── Speed units and Show speedometer ──
const radio = (value) => { const ls = []; return { value, checked: false, addEventListener: (t, f) => ls.push(f), change() { for (const f of ls) f() } } }
function hudPrefs(storage) {
  const events = new EventTarget()
  const heard = []
  events.addEventListener(HUD_PREFS_EVENT, (e) => heard.push(e.detail))
  globalThis.dispatchEvent = (e) => events.dispatchEvent(e)
  const units = [radio('mph'), radio('kmh')], show = radio('on')
  const b = bindDrivingHudPrefs({ units, show, storage, events })
  return { units, show, heard, b, events, unit: () => units.find((u) => u.checked)?.value }
}
const prevDispatch = globalThis.dispatchEvent
try {
  check('Speed units and Show speedometer start from what is saved (MPH and shown by default)', () => {
    const s = memStorage()
    const h = hudPrefs(s)
    assert.equal(h.unit(), DEFAULT_SPEED_UNIT)
    assert.equal(h.show.checked, true)
    assert.equal(h.units.filter((u) => u.checked).length, 1)
  })

  check('choosing KM/H saves vw.speedUnit and announces HUD_PREFS_EVENT for the live speedometer', () => {
    const s = memStorage()
    const h = hudPrefs(s)
    h.units[1].checked = true; h.units[1].change()
    assert.equal(s.getItem(SPEED_UNIT_KEY), 'kmh')
    assert.deepEqual(h.heard, [{ speedUnit: 'kmh', showSpeedo: true }])
    assert.equal(h.unit(), 'kmh')
    assert.equal(h.units.filter((u) => u.checked).length, 1, 'one unit checked')
  })

  check('Show speedometer off saves vw.showSpeedo = false and announces it', () => {
    const s = memStorage()
    const h = hudPrefs(s)
    h.show.checked = false; h.show.change()
    assert.equal(s.getItem(SHOW_SPEEDO_KEY), 'false')
    assert.deepEqual(h.heard, [{ speedUnit: 'mph', showSpeedo: false }])
    h.show.checked = true; h.show.change()
    assert.equal(s.getItem(SHOW_SPEEDO_KEY), 'true')
    assert.equal(h.heard.length, 2)
  })

  check('a change saved elsewhere (HUD_PREFS_EVENT) puts the Settings controls back in step', () => {
    const s = memStorage()
    const h = hudPrefs(s)
    saveSpeedUnit('kmh', s)
    assert.equal(h.unit(), 'kmh')
    h.b.dispose()
    saveSpeedUnit('mph', s)
    assert.equal(h.unit(), 'kmh', 'after dispose it no longer follows')
  })

  check('both choices survive a reload (a new panel on the same storage)', () => {
    const s = memStorage()
    const a = hudPrefs(s)
    a.units[1].checked = true; a.units[1].change()
    a.show.checked = false; a.show.change()
    const b = hudPrefs(s)
    assert.equal(b.unit(), 'kmh')
    assert.equal(b.show.checked, false)
  })

  check('corrupt or blocked storage reads as MPH and shown', () => {
    const s = memStorage(); s.setItem(SPEED_UNIT_KEY, 'furlongs'); s.setItem(SHOW_SPEEDO_KEY, 'maybe')
    const h = hudPrefs(s)
    assert.equal(h.unit(), 'mph'); assert.equal(h.show.checked, true)
    const blocked = { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') }, removeItem() {} }
    const k = hudPrefs(blocked)
    assert.equal(k.unit(), 'mph'); assert.equal(k.show.checked, true)
    k.units[1].checked = true; k.units[1].change()
    assert.equal(k.unit(), 'mph', 'a save that failed is not shown as made')
    assert.deepEqual(k.heard, [])
  })
} finally {
  globalThis.dispatchEvent = prevDispatch
}

// ── Markup ──
const rules = (selRe) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] })).filter((r) => selRe.test(r.sel))
check('Driving HUD markup reads MPH / KM/H, checks the saved unit, and its switch sits after a real checkbox', () => {
  const m = drivingHudMarkup('kmh', false)
  assert.match(m, />MPH<\/label>/)
  assert.match(m, />KM\/H<\/label>/)
  assert.match(m, /value="kmh" checked/)
  assert.doesNotMatch(m, /value="mph" checked/)
  assert.match(m, /<input type="checkbox" role="switch" class="hud-show-speedo">\s*<span class="vx-slide-toggle/)
  assert.match(drivingHudMarkup('mph', true), /class="hud-show-speedo" checked>/)
})

check('slide toggles show ON and OFF words beside a paddle with an LED pip, and are not the kit\'s .vx-switch', () => {
  assert.match(SLIDE_TOGGLE, /vx-slide-toggle-paddle"><i class="vx-led-pip"><\/i>/)
  assert.doesNotMatch(SLIDE_TOGGLE, /vx-switch/)
  const row = switchRowMarkup({ cls: 'acc-x', title: 'X', checked: true })
  assert.ok(row.indexOf('class="acc-x" checked') < row.indexOf('vx-slide-toggle'), 'input precedes the toggle (input:checked ~ drives it)')
})

check('the word under the paddle is the one that is lit: Off on the left, where the paddle rests, On on the right (#2436)', () => {
  assert.match(SLIDE_TOGGLE, /<b class="off">Off<\/b><b class="on">On<\/b>/)
  assert.ok(rules(/^#realm-sky \.esc-onoff$/).some((r) => /display:\s*flex/.test(r.body) && /space-between/.test(r.body) && !/reverse|direction/.test(r.body)), 'the words stand in the order they are written')
  const on = rules(/^#realm-sky \.vx-toggle input:checked ~ \.vx-slide-toggle \.vx-slide-toggle-paddle$/)
  assert.ok(on.length === 1 && Number(/translateX\((-?\d+)px\)/.exec(on[0].body)?.[1]) > 0, 'checked moves the paddle right, over On')
})

check('a graphics switch Fast mode (or a phone) overrules is shown off and locked, not On with nothing behind it (#2436)', () => {
  for (const tier of QUALITY_TIERS) for (const phone of [false, true]) for (const fastShade of [false, true]) {
    const features = { ...qualityFeaturesOf(tier), fastShade }
    for (const key of ['shadows', 'mirrors', 'volumetrics', 'gi', 'fastShade']) {
      const on = qualityProfileFor(tier, { ...features, [key]: true }, { phone })[key], works = featureWorks(key, tier, features, phone)
      assert.equal(works, on, `${tier}${phone ? ' phone' : ''}${fastShade ? ' fast' : ''}: ${key}`)
      if (works) assert.equal(qualityProfileFor(tier, { ...features, [key]: false }, { phone })[key], false, `${key} off is off`)
    }
    if (fastShade) assert.deepEqual(['volumetrics', 'gi'].filter((k) => featureWorks(k, tier, features, phone)), [], `${tier}: Fast mode leaves both out`)
  }
  assert.match(rui, /el\.checked = works && r\.features\[k\]\s*el\.disabled = !works/)
})

check('fader scales show only values the fader can reach; UI scale marks match hud-shell\'s 0.85..1.35 clamp', () => {
  const marks = faderMarks(UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_MARKS, pctText)
  assert.equal(marks.length, UI_SCALE_MARKS.length)
  assert.equal(marks[0].pos, 0); assert.equal(marks.at(-1).pos, 1)
  assert.deepEqual(marks.map((m) => m.text), ['85%', '100%', '115%', '135%'])
  assert.deepEqual(faderMarks(85, 135, [75, 100, 150], pctText).map((m) => m.text), ['100%'], 'out-of-range marks are dropped')
  const lo = memStorage(); lo.setItem(UI_ACCESS_PREF, JSON.stringify({ scale: 0.1 }))
  const hi = memStorage(); hi.setItem(UI_ACCESS_PREF, JSON.stringify({ scale: 9 }))
  assert.equal(Math.round(loadUiAccess(lo).scale * 100), UI_SCALE_MIN)
  assert.equal(Math.round(loadUiAccess(hi).scale * 100), UI_SCALE_MAX)
  assert.equal(faderFraction(110, 85, 135), 0.5)
  assert.equal(faderFraction(500, 85, 135), 1)
  assert.equal(faderFraction(Number.NaN, 85, 135), 0)
  const f = faderMarkup('<input type="range">', marks)
  assert.match(f, /^<div class="esc-fader"><span class="esc-slider">/)
  assert.doesNotMatch(f, /vx-slider/, 'not the kit slider (its voxels would cover the machined fader)')
  assert.equal((f.match(/style="--at:/g) ?? []).length, 4)
})

check('four finish tiles in order Alloy, Opal, Walnut (brass trim), Smoke, exactly one pressed', () => {
  const m = finishTilesMarkup('walnut', { alloy: 'Alloy', opal: 'Opal', walnut: 'Walnut', smoke: 'Smoke' })
  assert.deepEqual([...m.matchAll(/data-finish="(\w+)"/g)].map((x) => x[1]), [...FINISH_TILE_ORDER])
  assert.deepEqual([...FINISH_TILE_ORDER], ['alloy', 'opal', 'walnut', 'smoke'])
  assert.equal((m.match(/aria-pressed="true"/g) ?? []).length, 1)
  assert.match(m, /data-finish="walnut" aria-pressed="true"><i class="fin-tile" aria-hidden="true"><b class="fin-brass"><\/b>/)
})

check('tab keys: six rail keys with a milled LED groove (#1372), ids and panes paired, one selected', () => {
  const m = SETTINGS_TABS.map((t, i) => tabKeyMarkup(t, i === 0)).join('')
  assert.deepEqual(SETTINGS_TABS.map((t) => t.label), ['World & Sky', 'Graphics', 'Screen', 'Controls', 'Comfort', 'Audio & Sys'])
  for (const t of SETTINGS_TABS) assert.match(m, new RegExp(`id="esc-tab-${t.id}"[^>]*data-tab="${t.id}" aria-controls="esc-pane-${t.id}"`))
  assert.equal((m.match(/aria-selected="true"/g) ?? []).length, 1)
  assert.equal((m.match(/<i class="esc-groove" data-vx-hw="groove-led" aria-hidden="true"><\/i>/g) ?? []).length, 6)
})

check('the typed FPS limit field is wide enough for its placeholder ("20 to 360" was cut to "20 to 3")', () => {
  const ph = `${LIMIT_MIN} to ${LIMIT_MAX}`
  assert.ok(limitFieldCh(ph) > ph.length)
})

check('Experimental settings (#2436): off for a new player; saved, on the panel at once, and off again takes Depth of field with it', () => {
  const store = memStorage()
  assert.equal(loadExperimentalSettings(store), false)
  store.setItem(EXPERIMENTAL_SETTINGS_KEY, 'true')
  assert.equal(loadExperimentalSettings(store), true)
  const inputs = new Map(), attrs = new Set(), dof = { checked: true }, told = []
  const $ = (sel) => { if (!inputs.has(sel)) { const ls = []; inputs.set(sel, { checked: false, closest: () => null, addEventListener: (t, f) => { if (t === 'change') ls.push(f) }, change() { for (const f of ls) f() } }) } return inputs.get(sel) }
  const root = { toggleAttribute: (name, on) => { if (on) attrs.add(name); else attrs.delete(name) }, querySelector: (sel) => (sel === 'input[data-effect="dof"]' ? dof : null) }
  const aim = bindAim({ root, $ }, { controls: {}, onDof: (on) => told.push(on) }, { shooterPrefs: { combatHitmarkers: false }, experimentalTools: false, experimentalDriverCam: false, experimentalSettings: false })
  const input = $('input.acc-experimental-settings')
  input.checked = true; input.change()
  assert.ok(attrs.has(EXPERIMENTAL_ATTR) && aim.experimentalSettings)
  assert.deepEqual(told, [], 'turning it on starts no effect')
  input.checked = false; input.change()
  assert.ok(!attrs.has(EXPERIMENTAL_ATTR) && !aim.experimentalSettings)
  assert.ok(!dof.checked); assert.deepEqual(told, [false], 'no effect left on with its switch put away')
})

check('Servers, Depth of field and Back to the view are on the panel only with Experimental settings on; Invite friends always', () => {
  assert.ok(rules(/^#realm:not\(\[data-experimental\]\) \.esc-experimental-only$/).some((r) => /display:\s*none !important/.test(r.body)))
  assert.equal(EXPERIMENTAL_ATTR, 'data-experimental'); assert.equal(EXPERIMENTAL_ENTRY, 'esc-experimental-only')
  assert.match(rui, /class="vx-button esc-servers ' \+ EXPERIMENTAL_ENTRY \+ '"[^>]*>Servers…</)
  assert.match(rui, /class="vx-button esc-servers"[^>]*>Invite friends…</)
  assert.match(rui, /id: 'dof'[^}]*experimental: true/)
  assert.match(rui, /effect\.experimental \? `vx-toggle \$\{EXPERIMENTAL_ENTRY\}`/)
  assert.match(readFileSync(new URL('../page/entry.ts', import.meta.url), 'utf8'), /className: `vx-button home vx-hw-key \$\{EXPERIMENTAL_ENTRY\}`/)
})

check('no Servers key stands over play: it is an entry of this menu (#2436)', () => {
  assert.doesNotMatch(rui, /class="[^"]*\blobbies\b/)
  assert.doesNotMatch(css + readFileSync(new URL('../page/play-hud/play-hud.css', import.meta.url), 'utf8'), /#realm[^,{]*\.lobbies/)
})

check('external shooter and experimental preferences update live controls without echoing user changes', () => {
  const inputs = new Map()
  const $ = (selector) => {
    if (!inputs.has(selector)) inputs.set(selector, { addEventListener() {}, closest: () => null, checked: false })
    return inputs.get(selector)
  }
  const unexpected = () => assert.fail('external sync must not notify the page again')
  const aim = bindAim({ root: {}, $ }, {
    controls: {}, onShooterPrefs: unexpected, onExperimentalTools: unexpected, onExperimentalDriverCam: unexpected,
  }, { shooterPrefs: { combatHitmarkers: false }, experimentalTools: false, experimentalDriverCam: false, experimentalSettings: false })
  for (const enabled of [true, false]) {
    aim.syncShooterPrefs({ combatHitmarkers: enabled })
    aim.syncExperimentalTools(enabled)
    aim.syncExperimentalDriverCam(enabled)
    assert.equal(aim.shooterPrefs.combatHitmarkers, enabled)
    assert.equal(aim.experimentalTools, enabled)
    assert.equal(aim.experimentalDriverCam, enabled)
    assert.equal($('input.acc-hitmarkers').checked, enabled)
    assert.equal($('input.acc-experimental-tools').checked, enabled)
    assert.equal($('input.acc-experimental-driver-cam').checked, enabled)
  }
})

// ── The panel's source: what realm-ui.ts actually builds and styles ──

check('all six panes are built, each a tabpanel labelled by its tab, with their controls', () => {
  for (const t of SETTINGS_TABS) assert.match(rui, new RegExp(`id="esc-pane-${t.id}" role="tabpanel" aria-labelledby="esc-tab-${t.id}"`))
  assert.match(rui, /\$\{TABS\.map\(\(t, idx\) => tabKeyMarkup\(t, idx === 0\)\)\.join\(''\)\}/)
  const pane = (id) => { const a = rui.indexOf(`id="esc-pane-${id}"`); const next = SETTINGS_TABS.map((t) => rui.indexOf(`id="esc-pane-${t.id}"`)).filter((i) => i > a); return rui.slice(a, next.length ? Math.min(...next) : rui.indexOf('<div class="esc-foot">')) }
  assert.match(pane('world'), /name="realm-weather"[\s\S]*name="realm-look"/)
  assert.match(pane('world'), /aria-label="Time of day"/)
  assert.match(pane('graphics'), /gfx\.setups/)
  assert.match(pane('screen'), /drivingHudMarkup\(loadSpeedUnit\(\), loadShowSpeedo\(\)\)/)
  assert.match(pane('screen'), /gfx\.limit/)
  assert.match(pane('controls'), /sens-range[\s\S]*bind-list/)
  assert.match(pane('comfort'), /finishTilesMarkup\(currentFinish, FINISH_LABELS\)[\s\S]*class="ui-scale"[\s\S]*acc-captions[\s\S]*acc-motion[\s\S]*acc-solid[\s\S]*acc-sfx/)
  assert.match(pane('system'), /audio-master/)
  assert.doesNotMatch(pane('system'), /class="foot/, '#1372: "Back to the view" moved to the footer')
  assert.equal((rui.match(/class="[^"]*\bvx-hold(?!-)[^"]*"/g) ?? []).length, 1, 'one hold-to-reset key, in the footer')
  assert.match(rui, /bindDrivingHudPrefs\(\{\s*units: \[\.\.\.root\.querySelectorAll<HTMLInputElement>\('input\[name=realm-speed-unit\]'\)\]/)
  assert.match(rui, /createTabRail<TabId>\(\{/)
})

check('no kit voxel switches or sliders left in the console (they would cover the machined controls)', () => {
  assert.doesNotMatch(rui, /class="vx-switch"|className = 'vx-switch'/)
  assert.doesNotMatch(rui, /<span class="vx-slider">/)
  assert.doesNotMatch(rui, /sliderMarkup\(/)
})

check('"Back to the view" lands in the footer (#1372): the footer\'s .foot is the panel\'s first, so entry.ts / explore.ts prepend it there', () => {
  const firstFoot = rui.indexOf('class="foot'), footer = rui.indexOf('<div class="part acts"')
  assert.ok(footer > 0 && firstFoot > footer, 'no .foot ahead of the footer')
})

check('footer (#1372): Report a bug, Credits, Unstuck, then Hold to reset world and the accent Resume key', () => {
  const foot = rui.slice(rui.indexOf('<div class="part acts"'), rui.indexOf('</section>'))
  const order = ['report', 'sky-credits-link', 'esc-unstuck', 'esc-hold reset', 'esc-resume'].map((c) => foot.indexOf(c))
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), `order ${order}`)
  assert.match(foot, />Report a bug</)
  assert.match(foot, /class="vx-hw-key esc-resume" type="button" data-vx-kind="main"[^>]*>Resume<\/button>/)
  assert.match(foot, /<span class="esc-hold-bar" aria-hidden="true"><span class="vx-hold-fill"><\/span><\/span>/)
})

check('only the selected tab is lit: no hover, focus or press rule paints a tab with the accent or its LED', () => {
  const tabStates = rules(/\.esc-tab[^,{]*:(hover|focus|focus-visible|active)/)
  assert.ok(tabStates.length > 0, 'the tab states are styled')
  for (const r of tabStates) assert.doesNotMatch(r.body, /vermilion|esc-accent|led|box-shadow:[^;]*255 79 36/i, `${r.sel} lights the tab`)
  const selected = rules(/\.esc-tab\[aria-selected="true"\]/)
  assert.ok(selected.some((r) => /vermilion/.test(r.body)), 'the selected tab carries the Vermilion bar')
})

check('the typed FPS limit is sized in ch from its placeholder and has no spin buttons eating its width', () => {
  assert.match(rui, /placeholder="\$\{LIMIT_PLACEHOLDER\}" style="--esc-limit-ch:\$\{limitFieldCh\(LIMIT_PLACEHOLDER\)\}"/)
  assert.ok(rules(/input\.limit-fps$/).some((r) => /inline-size:\s*calc\(var\(--esc-limit-ch[^)]*\)\s*\*\s*1ch/.test(r.body) && /appearance:\s*textfield/.test(r.body) && /var\(--vx-mono\)/.test(r.body)))
  assert.ok(rules(/limit-fps::-webkit-(inner|outer)-spin-button/).some((r) => /appearance:\s*none/.test(r.body)))
})

check('slide toggles: paddle and pip move with input:checked, and the ON / OFF words follow', () => {
  assert.ok(rules(/input:checked\s*~\s*\.vx-slide-toggle\s+\.vx-slide-toggle-paddle/).some((r) => /transform/.test(r.body)))
  assert.ok(rules(/input:checked\s*~\s*\.vx-slide-toggle\s+\.vx-led-pip/).some((r) => /vermilion-led/.test(r.body)))
  assert.ok(rules(/input:checked\s*~\s*\.esc-onoff\s+\.on/).length > 0)
  assert.ok(rules(/input:not\(:checked\)\s*~\s*\.esc-onoff\s+\.off/).length > 0)
})

if (failures.length) {
  console.error(`settings-console: ${failures.length} failed`)
  process.exit(1)
}
console.log('settings-console: ok')
