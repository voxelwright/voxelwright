// Verifies typing `noclip` in the Enter (ask) bar toggles free-eye noclip on and off,
// and on mobile pins a touch toggle button until `noclip off` is typed.
//
//   node games/voxels-world/test/noclip-command.mjs
import assert from 'node:assert/strict'
import { bindNoclipCommand } from '../places/sf/noclip.ts'

const failures = []
const check = (what, fn) => {
  try { fn(); console.log(`  ok   ${what}`) }
  catch (e) { failures.push(what); console.log(`  FAIL ${what}: ${e.message}`) }
}

const makeEl = (tag) => {
  const attrs = new Map()
  const classes = new Set()
  const listeners = new Map()
  const el = {
    tagName: tag.toUpperCase(),
    hidden: false,
    type: '',
    className: '',
    innerHTML: '',
    children: [],
    dataset: {},
    classList: {
      add(c) { classes.add(c) },
      remove(c) { classes.delete(c) },
      contains(c) { return classes.has(c) },
      toggle(c, force) {
        const next = force === undefined ? !classes.has(c) : Boolean(force)
        if (next) classes.add(c); else classes.delete(c)
        return next
      },
    },
    setAttribute(k, v) { attrs.set(k, String(v)) },
    getAttribute(k) { return attrs.get(k) ?? null },
    addEventListener(type, fn) {
      let list = listeners.get(type)
      if (!list) { list = []; listeners.set(type, list) }
      list.push(fn)
    },
    dispatch(type, ev = {}) {
      const event = { preventDefault() {}, stopPropagation() {}, ...ev }
      for (const fn of listeners.get(type) ?? []) fn(event)
    },
    replaceChildren(...nodes) { el.children = [...nodes] },
  }
  return el
}

const withFakeDom = (fn) => {
  const prevDoc = globalThis.document
  const html = makeEl('html')
  globalThis.document = {
    documentElement: html,
    createElement: (tag) => makeEl(tag),
  }
  try { return fn(html) }
  finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
}

const makeHarness = ({ on = true, lift = null, riding = null, baseLift = () => null, disabled = () => false, mobile = false } = {}) => {
  const takers = []
  const notices = []
  const walkCalls = []
  const mountCalls = []
  const panels = new Map()
  const watchers = []
  const me = {
    on,
    lift,
    walk(to) {
      walkCalls.push(to)
      me.on = to
    },
  }
  const alive = {
    riding,
    mount(target) {
      mountCalls.push(target)
      if (target === null && alive.riding) {
        alive.riding = null
        // Mirrors living-wiring.ts ridden(false) restoring on-foot mode.
        me.walk(true)
      }
    },
  }
  const hud = {
    line: {
      take(fn, label = 'Make') { takers.push({ fn, label }) },
    },
    notice(text) { notices.push(text) },
    panel(name) {
      let p = panels.get(name)
      if (!p) { p = makeEl('div'); p.dataset.panel = name; panels.set(name, p) }
      return p
    },
  }
  const ctrl = bindNoclipCommand({
    hud,
    me,
    alive,
    baseLift,
    disabled,
    isMobile: () => mobile,
    watch: (fn) => watchers.push(fn),
  })
  const submit = (ask) => takers.some((t) => t.fn(ask, false))
  const dryLabel = (ask) => takers.find((t) => t.fn(ask, true))?.label ?? null
  const panel = () => panels.get('noclip-toggle') ?? null
  const button = () => panel()?.children[0] ?? null
  const tick = () => { for (const w of watchers) w() }
  return { me, alive, notices, walkCalls, mountCalls, ctrl, submit, dryLabel, panel, button, tick }
}

check('desktop: typing noclip enables free-eye noclip and typing it again disables it without pinning a mobile button', () => withFakeDom((html) => {
  const h = makeHarness({ on: true, lift: null, baseLift: () => null, mobile: false })
  assert.equal(h.dryLabel({ wish: 'noclip' }), 'Noclip')
  assert.equal(h.dryLabel({ wish: '  NOCLIP  ' }), 'Noclip')
  assert.equal(h.dryLabel({ wish: '/noclip' }), 'Noclip')
  assert.equal(h.dryLabel({ wish: 'noclip off' }), 'Noclip')
  assert.equal(h.dryLabel({ wish: '/noclip on' }), 'Noclip')
  assert.equal(h.me.on, true)

  assert.equal(h.submit({ wish: 'noclip' }), true)
  assert.equal(h.me.on, false)
  assert.equal(h.me.lift, 'free')
  assert.equal(h.ctrl.buttonPinned, false)
  assert.equal(h.panel(), null)
  assert.equal(html.classList.contains('noclip-pin'), false)
  assert.deepEqual(h.walkCalls, [false])
  assert.equal(h.notices.at(-1), 'Noclip on')

  assert.equal(h.submit({ wish: 'noclip' }), true)
  assert.equal(h.me.on, true)
  assert.equal(h.me.lift, null)
  assert.deepEqual(h.walkCalls, [false, true])
  assert.equal(h.notices.at(-1), 'Noclip off')
}))

check('desktop: noclip off disables noclip and restores jetpack lift when available', () => withFakeDom(() => {
  let hasJetpack = false
  const h = makeHarness({ on: true, lift: null, baseLift: () => (hasJetpack ? 'jet' : null), mobile: false })
  assert.equal(h.submit({ wish: 'noclip on' }), true)
  assert.equal(h.me.lift, 'free')
  assert.equal(h.me.on, false)

  hasJetpack = true
  assert.equal(h.submit({ wish: 'noclip off' }), true)
  assert.equal(h.me.lift, 'jet')
  assert.equal(h.me.on, true)
}))

check('mobile: typing noclip adds a toggle button and keeps it across toggles until noclip off is typed', () => withFakeDom((html) => {
  let hasJetpack = true
  const h = makeHarness({ on: true, lift: 'jet', baseLift: () => (hasJetpack ? 'jet' : null), mobile: true })

  // 1. Type `noclip` on mobile -> enters noclip and shows button.
  assert.equal(h.submit({ wish: 'noclip' }), true)
  assert.equal(h.me.on, false)
  assert.equal(h.me.lift, 'free')
  assert.equal(h.ctrl.buttonPinned, true)
  assert.equal(html.classList.contains('noclip-pin'), true)
  assert.equal(h.panel()?.hidden, false)
  assert.equal(h.button()?.getAttribute('aria-pressed'), 'true')

  // 2. Tap button (touch pointerdown + synthetic click) -> turns noclip off once, keeps button visible.
  h.button().dispatch('pointerdown', { pointerType: 'touch' })
  h.button().dispatch('click')
  assert.equal(h.me.on, true)
  assert.equal(h.me.lift, 'free')
  assert.equal(h.ctrl.buttonPinned, true)
  assert.equal(h.panel()?.hidden, false)
  assert.equal(h.button()?.getAttribute('aria-pressed'), 'false')
  assert.deepEqual(h.walkCalls, [false, true])

  // 3. Tap button again -> turns noclip back on, button stays visible.
  h.button().dispatch('pointerdown', { pointerType: 'touch' })
  assert.equal(h.me.on, false)
  assert.equal(h.panel()?.hidden, false)
  assert.equal(h.button()?.getAttribute('aria-pressed'), 'true')

  // 4. Typing `noclip` again on mobile toggles noclip off, but still keeps the button!
  assert.equal(h.submit({ wish: 'noclip' }), true)
  assert.equal(h.me.on, true)
  assert.equal(h.ctrl.buttonPinned, true)
  assert.equal(h.panel()?.hidden, false)
  assert.equal(h.button()?.getAttribute('aria-pressed'), 'false')

  // 5. External state change (e.g. keyboard fly or teleport) syncs aria-pressed on tick.
  h.me.on = false
  h.tick()
  assert.equal(h.button()?.getAttribute('aria-pressed'), 'true')

  // 6. Typing `noclip off` disables noclip, restores jetpack lift, and removes the button.
  assert.equal(h.submit({ wish: 'noclip off' }), true)
  assert.equal(h.me.on, true)
  assert.equal(h.me.lift, 'jet')
  assert.equal(h.ctrl.buttonPinned, false)
  assert.equal(html.classList.contains('noclip-pin'), false)
  assert.equal(h.panel()?.hidden, true)
  assert.equal(h.notices.at(-1), 'Noclip off')
}))

check('typing noclip while driving dismounts first and enters noclip', () => withFakeDom(() => {
  const h = makeHarness({ on: false, lift: 'jet', riding: { id: 7 }, baseLift: () => 'jet', mobile: false })
  assert.equal(h.submit({ wish: 'noclip' }), true)
  assert.deepEqual(h.mountCalls, [null])
  assert.equal(h.alive.riding, null)
  assert.equal(h.me.lift, 'free')
  assert.equal(h.me.on, false)
  assert.equal(h.notices.at(-1), 'Noclip on')

  assert.equal(h.submit({ wish: 'noclip' }), true)
  assert.equal(h.me.lift, 'jet')
  assert.equal(h.me.on, true)
  assert.equal(h.notices.at(-1), 'Noclip off')
}))

check('non-noclip wishes, pictures, and links are not intercepted', () => withFakeDom(() => {
  const h = makeHarness({ on: true, lift: null, mobile: true })
  assert.equal(h.dryLabel({ wish: 'a noclip door' }), null)
  assert.equal(h.dryLabel({ wish: 'noclip fast' }), null)
  assert.equal(h.submit({ wish: 'a noclip door' }), false)
  assert.equal(h.submit({ wish: 'noclip', link: 'https://example.com' }), false)
  assert.equal(h.submit({ wish: 'noclip', picture: {} }), false)
  assert.equal(h.me.on, true)
  assert.equal(h.ctrl.buttonPinned, false)
  assert.equal(h.notices.length, 0)
}))

check('does nothing while disabled (e.g. world reset in progress)', () => withFakeDom(() => {
  const h = makeHarness({ on: true, lift: null, disabled: () => true, mobile: true })
  assert.equal(h.submit({ wish: 'noclip' }), true)
  assert.equal(h.me.on, true)
  assert.equal(h.me.lift, null)
  assert.equal(h.ctrl.buttonPinned, false)
  assert.equal(h.notices.length, 0)
}))

if (failures.length) {
  console.error(`\n${failures.length} failed: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('ok  noclip-command')
