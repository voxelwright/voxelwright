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
import { join } from 'node:path'
import { DEFAULT_SPEED_UNIT, HUD_PREFS_EVENT, loadUiAccess, saveSpeedUnit, SHOW_SPEEDO_KEY, SPEED_UNIT_KEY, UI_ACCESS_PREF } from '../page/hud-shell.ts'
import { LIMIT_MAX, LIMIT_MIN } from '../page/perf-mode.ts'
import {
  bindDrivingHudPrefs, createTabRail, drivingHudMarkup, faderFraction, faderMarks, faderMarkup, FINISH_TILE_ORDER, finishTilesMarkup, limitFieldCh,
  pctText, SETTINGS_TABS, SLIDE_TOGGLE, switchRowMarkup, tabKeyMarkup, UI_SCALE_MARKS, UI_SCALE_MAX, UI_SCALE_MIN,
} from '../page/settings-console.ts'
import { here } from './kit.mjs'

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

// ── A small stand-in for the tab keys, their panes and the focus, behaving as a browser does ──
function railWorld() {
  const doc = { active: null }
  const on = () => { const ls = new Map(); return { ls, add: (t, f) => { if (!ls.has(t)) ls.set(t, []); ls.get(t).push(f) }, fire: (t, e) => { for (const f of ls.get(t) ?? []) f(e) } } }
  const tabs = SETTINGS_TABS.map((t) => {
    const ev = on(), attrs = new Map()
    const el = {
      dataset: { tab: t.id }, tabIndex: -1,
      setAttribute: (k, v) => attrs.set(k, String(v)), getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener: ev.add,
      // (A browser fires `focus` only when the focus moves to the element.)
      focus: () => { if (doc.active === el) return; doc.active = el; ev.fire('focus') },
      click: () => { el.focus(); ev.fire('click') },
    }
    return el
  })
  const panes = new Map(SETTINGS_TABS.map((t) => [t.id, { hidden: false }]))
  const hostEv = on()
  const host = { addEventListener: hostEv.add }
  const changes = []
  const rail = createTabRail({ host, tabs, panes, order: SETTINGS_TABS.map((t) => t.id), initial: 'world', onChange: (id) => changes.push(id) })
  const key = (k) => { let prevented = false; hostEv.fire('keydown', { key: k, preventDefault: () => { prevented = true }, stopPropagation() {} }); return prevented }
  /** What a player sees: which tabs look chosen (lit) and which has the focus ring. */
  const lit = () => tabs.filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.dataset.tab)
  const invariant = (where) => {
    const l = lit()
    assert.equal(l.length, 1, `${where}: exactly one tab is lit, saw ${JSON.stringify(l)}`)
    assert.equal(l[0], rail.active, `${where}: the lit tab is the active one`)
    assert.deepEqual(tabs.filter((t) => t.tabIndex === 0).map((t) => t.dataset.tab), l, `${where}: only the lit tab is in the tab order`)
    assert.deepEqual([...panes].filter(([, p]) => !p.hidden).map(([id]) => id), l, `${where}: only the lit tab's pane shows`)
    if (doc.active && tabs.includes(doc.active)) assert.equal(doc.active.dataset.tab, l[0], `${where}: the focused tab is the lit tab (no second highlight)`)
  }
  return { doc, tabs, panes, rail, key, lit, invariant, changes }
}

check('the rail starts with World & Sky alone lit and its pane alone shown', () => {
  const w = railWorld()
  w.invariant('start')
  assert.equal(w.rail.active, 'world')
  assert.deepEqual(w.changes, [])
})

check('clicking each tab lights it alone and shows its pane alone', () => {
  const w = railWorld()
  for (const t of w.tabs) { t.click(); w.invariant(`click ${t.dataset.tab}`) }
  assert.deepEqual(w.changes, SETTINGS_TABS.slice(1).map((t) => t.id))
})

check('arrows, Home and End move the selection and the focus together, wrapping', () => {
  const w = railWorld()
  w.tabs[0].focus()
  const seen = []
  for (let i = 0; i < 7; i++) { assert.ok(w.key('ArrowDown')); w.invariant(`down ${i}`); seen.push(w.rail.active) }
  assert.deepEqual(seen, ['graphics', 'screen', 'controls', 'comfort', 'system', 'world', 'graphics'])
  assert.ok(w.key('ArrowUp')); assert.equal(w.rail.active, 'world'); w.invariant('up')
  assert.ok(w.key('ArrowLeft')); assert.equal(w.rail.active, 'system'); w.invariant('left wraps')
  assert.ok(w.key('Home')); assert.equal(w.rail.active, 'world'); w.invariant('home')
  assert.ok(w.key('End')); assert.equal(w.rail.active, 'system'); w.invariant('end')
  assert.equal(w.doc.active.dataset.tab, 'system')
  assert.ok(!w.key('a'), 'other keys are left alone')
})

check('a gamepad d-pad focus on an unselected tab (tabindex -1) selects it: never two lit tabs', () => {
  const w = railWorld()
  w.tabs[0].click()
  // input.ts padFocus: el.focus({ focusVisible: true }) on the next button in DOM order, tabindex -1 included.
  for (const t of [...w.tabs.slice(1), ...w.tabs.slice().reverse()]) { t.focus(); w.invariant(`pad focus ${t.dataset.tab}`) }
})

check('the focus trap wrapping Tab onto any tab selects that tab', () => {
  const w = railWorld()
  w.doc.active = { dataset: {} } // focus somewhere in the pane
  w.tabs[3].focus()
  w.invariant('trap to controls')
  assert.equal(w.rail.active, 'controls')
})

check('re-selecting the open tab changes nothing (no scroll reset, no rebind cancel)', () => {
  const w = railWorld()
  w.tabs[2].click()
  w.tabs[2].click()
  w.rail.select('screen', true)
  assert.deepEqual(w.changes, ['screen'])
  w.rail.select('nope')
  w.invariant('unknown id ignored')
})

check('500 mixed clicks, d-pad focuses and keys never leave two tabs lit', () => {
  const w = railWorld()
  let seed = 1331
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
  const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End']
  for (let i = 0; i < 500; i++) {
    const r = rnd(4)
    if (r === 0) w.tabs[rnd(6)].click()
    else if (r === 1) w.tabs[rnd(6)].focus()
    else if (r === 2) w.key(keys[rnd(keys.length)])
    else w.doc.active = null // focus left for the pane or the world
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
  assert.match(SLIDE_TOGGLE, /<b class="on">On<\/b><b class="off">Off<\/b>/)
  assert.doesNotMatch(SLIDE_TOGGLE, /vx-switch/)
  const row = switchRowMarkup({ cls: 'acc-x', title: 'X', checked: true })
  assert.ok(row.indexOf('class="acc-x" checked') < row.indexOf('vx-slide-toggle'), 'input precedes the toggle (input:checked ~ drives it)')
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

check('tab keys: six rail keys with a recessed LED pip, ids and panes paired, one selected', () => {
  const m = SETTINGS_TABS.map((t, i) => tabKeyMarkup(t, i === 0)).join('')
  assert.deepEqual(SETTINGS_TABS.map((t) => t.label), ['World & Sky', 'Graphics', 'Screen', 'Controls', 'Comfort', 'Audio & Sys'])
  for (const t of SETTINGS_TABS) assert.match(m, new RegExp(`id="esc-tab-${t.id}"[^>]*data-tab="${t.id}" aria-controls="esc-pane-${t.id}"`))
  assert.equal((m.match(/aria-selected="true"/g) ?? []).length, 1)
  assert.equal((m.match(/class="vx-led-pip esc-led"/g) ?? []).length, 6)
})

check('the typed FPS limit field is wide enough for its placeholder ("20 to 360" was cut to "20 to 3")', () => {
  const ph = `${LIMIT_MIN} to ${LIMIT_MAX}`
  assert.ok(limitFieldCh(ph) > ph.length)
})

// ── The panel's source: what realm-ui.ts actually builds and styles ──
const rui = readFileSync(join(here, 'page/realm-ui.ts'), 'utf8')
const css = rui.slice(rui.indexOf('const STYLE = /* css */ `'), rui.indexOf('`\n', rui.indexOf('const STYLE = /* css */ `') + 30))
const rules = (selRe) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] })).filter((r) => selRe.test(r.sel))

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
  assert.match(pane('system'), /audio-master[\s\S]*sys-loader-slot[\s\S]*class="foot esc-view-keys"/)
  assert.equal((rui.match(/class="[^"]*\bvx-hold(?!-)[^"]*"/g) ?? []).length, 1, 'one hold-to-reset key, in the footer')
  assert.match(rui, /bindDrivingHudPrefs\(\{\s*units: \[\.\.\.root\.querySelectorAll<HTMLInputElement>\('input\[name=realm-speed-unit\]'\)\]/)
  assert.match(rui, /createTabRail<TabId>\(\{/)
})

check('no kit voxel switches or sliders left in the console (they would cover the machined controls)', () => {
  assert.doesNotMatch(rui, /class="vx-switch"|className = 'vx-switch'/)
  assert.doesNotMatch(rui, /<span class="vx-slider">/)
  assert.doesNotMatch(rui, /sliderMarkup\(/)
})

check('"Back to the view" lands in AUDIO & SYS: its .foot comes before the footer\'s, so entry.ts / explore.ts find it first', () => {
  const view = rui.indexOf('class="foot esc-view-keys"'), footer = rui.indexOf('<div class="part acts"')
  assert.ok(view > 0 && footer > view)
  assert.match(css, /#realm-sky \.esc-view:not\(:has\(\.esc-view-keys > \*\)\)\s*\{[^}]*display:\s*none/)
})

check('footer: Unstuck, Report bug, Credits on the left; Hold to reset world and the Vermilion Resume [Esc] key on the right', () => {
  const foot = rui.slice(rui.indexOf('<div class="part acts"'), rui.indexOf('</section>'))
  const order = ['esc-unstuck', 'report', 'sky-credits-link', 'esc-hold reset', 'esc-resume'].map((c) => foot.indexOf(c))
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), `order ${order}`)
  assert.match(foot, /class="vx-hw-key esc-resume" type="button" data-vx-kind="main"[^>]*>Resume <kbd aria-hidden="true">Esc<\/kbd>/)
  assert.match(foot, /<span class="esc-hold-bar" aria-hidden="true"><span class="vx-hold-fill"><\/span><\/span>/)
  assert.doesNotMatch(foot, /Back to the view|esc-legend/)
  assert.ok(rules(/\.esc-hold\b/).some((r) => /margin-inline-start:\s*auto/.test(r.body)), 'the action pair is pushed right')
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
