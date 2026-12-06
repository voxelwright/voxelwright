// Regression checks for entry.ts and explore.ts (#429, #385, #382, #397), run in plain Node without a GPU.
import assert from 'node:assert/strict'
import test from 'node:test'

function makeDom({ reducedMotion = false } = {}) {
  const appended = []
  const listeners = new Map()
  const makeEl = (tag = 'div') => {
    const classes = new Set()
    const attrs = new Map()
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      hidden: false,
      width: 1,
      height: 1,
      offsetWidth: 120,
      removed: false,
      style: {},
      dataset: {},
      classList: {
        add(...cs) { for (const c of cs) classes.add(c) },
        remove(...cs) { for (const c of cs) classes.delete(c) },
        toggle(c, force) { if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c) } else if (force) classes.add(c); else classes.delete(c) },
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute: (k) => attrs.get(k) ?? null,
      hasAttribute: (k) => attrs.has(k),
      append(...nodes) { for (const n of nodes) appended.push(n) },
      prepend(...nodes) { for (const n of nodes) appended.unshift(n) },
      before() {},
      remove() { el.removed = true; const i = appended.indexOf(el); if (i >= 0) appended.splice(i, 1) },
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => makeEl('div'),
      getContext: () => ({ drawImage() {} }),
      blur() {},
    }
    return el
  }
  const body = makeEl('body')
  const head = makeEl('head')
  const docEl = makeEl('html')
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    matchMedia: globalThis.matchMedia,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    location: globalThis.location,
  }
  const realTimeout = globalThis.setTimeout
  const addListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(fn)
  }
  const removeListener = (type, fn) => { listeners.get(type)?.delete(fn) }
  Object.assign(globalThis, {
    document: {
      createElement: makeEl,
      getElementById: (id) => appended.find((n) => n.id === id) ?? null,
      querySelector: (sel) => (sel.startsWith('#') ? appended.find((n) => n.id === sel.slice(1)) ?? null : null),
      head,
      body,
      documentElement: docEl,
      activeElement: null,
      pointerLockElement: null,
      exitPointerLock() {},
    },
    window: { setTimeout: realTimeout, clearTimeout: globalThis.clearTimeout },
    matchMedia: () => ({ matches: reducedMotion }),
    addEventListener: addListener,
    removeEventListener: removeListener,
    requestAnimationFrame: (f) => realTimeout(f, 0),
    innerWidth: 1280,
    innerHeight: 720,
    HTMLInputElement: class {},
    HTMLTextAreaElement: class {},
    location: { origin: 'http://localhost', search: '', href: 'http://localhost/' },
  })
  return {
    appended,
    makeEl,
    emit(type, ev) { for (const fn of [...(listeners.get(type) ?? [])]) fn(ev) },
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete globalThis[k]
        else globalThis[k] = v
      }
    },
  }
}

test('entry.ts reduced-motion dive shows #entry-stage over #entry-still and cleans up on cancel (#385)', async () => {
  const dom = makeDom({ reducedMotion: true })
  try {
    const { createEntry } = await import('../page/entry.ts')
    let resolveStream
    let curFov = 25
    const pose = { x: 51646, y: 86, z: 66402, yaw: 2.1, pitch: 0 }
    const entry = createEntry({
      board: { id: 'explore', at: [525375, 1180, 670497], facing: 1 },
      boards: { where: () => null, box: () => null, light() {} },
      first: { engaged: false, engage() {}, back() {} },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => curFov,
      setFov: (v) => { curFov = v },
      me: { on: false, walk() {}, view: 'behind', standOff: 0, feet: null },
      feet: () => 100,
      near: () => new Promise((r) => { resolveStream = r }),
      hold: () => new Promise(() => {}),
      focus() {},
      whole: () => false,
      shot() {},
      hush() {},
      watch: () => () => {},
      ui: null,
      home: () => ({ at: [51646, 86, 66402], yaw: 2.1, pitch: 0, fov: 25 }),
      alight() {},
      jumped() {},
      map: null,
      ensureMap: async () => true,
      leaveFar() {},
      // Flat ground at 100 cells (a trip waits for footing, never sets anyone down flying).
      ground: { within: () => true, feet: () => 100, kind: (_x, y) => (y < 100 ? 1 : 0) },
      terrainAt: () => 100,
      day: () => 1,
    })

    const run = entry.enter({ x: 52125, z: 66340, name: 'North Beach' })
    await new Promise((r) => setTimeout(r, 25))

    const still = globalThis.document.getElementById('entry-still')
    const stage = globalThis.document.getElementById('entry-stage')
    assert.ok(still, '#entry-still is attached during reduced-motion wait')
    assert.ok(stage, '#entry-stage stage cue is shown over #entry-still (#385)')
    assert.equal(stage.getAttribute('role'), 'status')
    assert.match(stage.textContent, /North Beach/)
    assert.equal(entry.state, 'going')

    // Cancel while still entering (#385 latent): state must reset to 'idle', fov restored, stage & still removed.
    curFov = 42
    entry.cancelDive()
    assert.equal(entry.state, 'idle', 'cancelling an entering dive resets state to idle (#385)')
    assert.equal(curFov, 25, 'cancelling an entering dive restores home fov')
    assert.equal(globalThis.document.getElementById('entry-stage'), null, 'cancel removes #entry-stage immediately')
    assert.equal(globalThis.document.getElementById('entry-still'), null, 'cancel removes #entry-still immediately')

    resolveStream(true)
    await run
  } finally {
    dom.restore()
  }
})

test('entry.ts back() during reduced-motion 180 ms post-engage fade still leaves cleanly and uses live home()', async () => {
  const dom = makeDom({ reducedMotion: true })
  try {
    const { createEntry } = await import('../page/entry.ts')
    let curFov = 25
    let engaged = false
    let backCalls = 0
    let homePos = { at: [51646, 86, 66402], yaw: 2.1, pitch: 0, fov: 25 }
    const pose = { x: 51646, y: 86, z: 66402, yaw: 2.1, pitch: 0 }
    const me = { on: false, walk(on) { me.on = on }, view: 'behind', standOff: 0, feet: null }
    const entry = createEntry({
      board: { id: 'explore', at: [525375, 1180, 670497], facing: 1 },
      boards: { where: () => null, box: () => null, light() {} },
      first: {
        get engaged() { return engaged },
        engage() { engaged = true },
        back() { engaged = false; backCalls++ },
      },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => curFov,
      setFov: (v) => { curFov = v },
      me,
      feet: () => 100,
      near: async () => true,
      hold: async () => {},
      focus() {},
      whole: () => true,
      shot() {},
      hush() {},
      watch: () => () => {},
      ui: null,
      home: () => homePos,
      alight() {},
      jumped() {},
      map: null,
      ensureMap: async () => true,
      leaveFar() {},
      // Flat ground at 100 cells (a trip waits for footing, never sets anyone down flying).
      ground: { within: () => true, feet: () => 100, kind: (_x, y) => (y < 100 ? 1 : 0) },
      terrainAt: () => 100,
      day: () => 1,
    })

    const enterP = entry.enter({ x: 52125, z: 66340, name: 'North Beach' })
    // Let streamP resolve and engage(), entering the 180 ms post-engage fade window.
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(entry.state, 'in', 'engaged before 180 ms fade finishes')
    assert.equal(engaged, true)

    // Calling back() inside the 180 ms fade window must NOT be aborted by cleanup() resetting state to idle.
    const backP = entry.back()
    assert.equal(backCalls, 1, 'first.back() was invoked instead of being aborted')
    assert.equal(entry.state, 'leaving', 'back() entered leaving state')
    assert.equal(globalThis.document.getElementById('entry-stage'), null, 'stage cue removed on post-engage cancel')
    // Rotate home() mid-wait: reduced-motion back() must land on live home().
    homePos = { at: [51646, 86, 66402], yaw: 2.07, pitch: 0.1, fov: 47 }
    await Promise.all([enterP, backP])
    assert.equal(entry.state, 'idle')
    assert.equal(engaged, false)
    assert.equal(me.on, false)
    assert.equal(curFov, 47, 'reduced-motion back() uses live home().fov')
  } finally {
    dom.restore()
  }
})

test('boards.ts canvasDragGuard ignores drags, secondary touches, right-clicks, and stale pointerups (#431)', async () => {
  const dom = makeDom()
  try {
    const { canvasDragGuard } = await import('../page/boards.ts')
    const canvas = dom.makeEl('canvas')
    const guard = canvasDragGuard(canvas)
    try {
      // 1. Primary drag > 8 px suppresses the following click.
      dom.emit('pointerdown', { isPrimary: true, pointerId: 1, pointerType: 'mouse', button: 0, target: canvas, clientX: 300, clientY: 200 })
      dom.emit('pointermove', { isPrimary: true, pointerId: 1, pointerType: 'mouse', button: 0, target: canvas, clientX: 520, clientY: 260 })
      dom.emit('pointerup', { isPrimary: true, pointerId: 1, pointerType: 'mouse', button: 0, target: canvas, clientX: 520, clientY: 260 })
      assert.equal(guard.consumeClick(), true, 'drag > 8 px is suppressed on click')

      // 2. Multi-touch: secondary finger touching/moving does NOT reset an active primary drag.
      dom.emit('pointerdown', { isPrimary: true, pointerId: 10, pointerType: 'touch', button: 0, target: canvas, clientX: 100, clientY: 100 })
      dom.emit('pointermove', { isPrimary: true, pointerId: 10, pointerType: 'touch', button: 0, target: canvas, clientX: 140, clientY: 100 })
      dom.emit('pointerdown', { isPrimary: false, pointerId: 11, pointerType: 'touch', button: 0, target: canvas, clientX: 300, clientY: 300 })
      dom.emit('pointerup', { isPrimary: false, pointerId: 11, pointerType: 'touch', button: 0, target: canvas, clientX: 300, clientY: 300 })
      dom.emit('pointerup', { isPrimary: true, pointerId: 10, pointerType: 'touch', button: 0, target: canvas, clientX: 140, clientY: 100 })
      assert.equal(guard.consumeClick(), true, 'secondary touch does not clobber primary drag')

      // 3. Multi-touch: secondary finger moving far does NOT taint a stationary primary tap.
      dom.emit('pointerdown', { isPrimary: true, pointerId: 20, pointerType: 'touch', button: 0, target: canvas, clientX: 100, clientY: 100 })
      dom.emit('pointerdown', { isPrimary: false, pointerId: 21, pointerType: 'touch', button: 0, target: canvas, clientX: 250, clientY: 250 })
      dom.emit('pointermove', { isPrimary: false, pointerId: 21, pointerType: 'touch', button: 0, target: canvas, clientX: 350, clientY: 350 })
      dom.emit('pointerup', { isPrimary: true, pointerId: 20, pointerType: 'touch', button: 0, target: canvas, clientX: 102, clientY: 101 })
      assert.equal(guard.consumeClick(), false, 'secondary finger movement does not swallow primary tap')

      // 4. Right-click drag is ignored.
      dom.emit('pointerdown', { isPrimary: true, pointerId: 30, pointerType: 'mouse', button: 2, target: canvas, clientX: 10, clientY: 10 })
      dom.emit('pointermove', { isPrimary: true, pointerId: 30, pointerType: 'mouse', button: 2, target: canvas, clientX: 200, clientY: 200 })
      dom.emit('pointerup', { isPrimary: true, pointerId: 30, pointerType: 'mouse', button: 2, target: canvas, clientX: 200, clientY: 200 })
      assert.equal(guard.consumeClick(), false, 'right-click drag does not poison next click')

      // 5. Missed click (e.g. stopImmediatePropagation or off-canvas release): pointerup clears downAt so hover
      // pointermove cannot set dragged, and a macrotask expires any prior drag flag.
      dom.emit('pointerdown', { isPrimary: true, pointerId: 40, pointerType: 'mouse', button: 0, target: canvas, clientX: 50, clientY: 50 })
      dom.emit('pointerup', { isPrimary: true, pointerId: 40, pointerType: 'mouse', button: 0, target: canvas, clientX: 50, clientY: 50 })
      dom.emit('pointermove', { isPrimary: true, pointerId: 40, pointerType: 'mouse', button: 0, target: canvas, clientX: 400, clientY: 400 })
      assert.equal(guard.consumeClick(), false, 'hover after pointerup with no click does not mark dragged')

      dom.emit('pointerdown', { isPrimary: true, pointerId: 41, pointerType: 'mouse', button: 0, target: canvas, clientX: 50, clientY: 50 })
      dom.emit('pointermove', { isPrimary: true, pointerId: 41, pointerType: 'mouse', button: 0, target: canvas, clientX: 250, clientY: 50 })
      dom.emit('pointerup', { isPrimary: true, pointerId: 41, pointerType: 'mouse', button: 0, target: canvas, clientX: 250, clientY: 50 })
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(guard.consumeClick(), false, 'drag flag expires after macrotask if no click followed')
    } finally {
      guard.dispose()
    }
  } finally {
    dom.restore()
  }
})

test('explore.ts hint follows input.device (including pad) and back() uses live home().at (#382, #397)', async () => {
  const dom = makeDom({ reducedMotion: true })
  try {
    const { explore } = await import('../page/explore.ts')
    let device = 'pad'
    const deviceListeners = new Set()
    let curFov = 25
    const pose = { x: 51646, y: 86, z: 66402, yaw: 2.1, pitch: 0 }
    let homePos = { at: [100, 20, 300], yaw: 1.0, pitch: -0.1, fov: 25 }
    const watchers = new Set()
    const exp = explore({
      board: { id: 'explore', at: [525375, 1180, 670497], facing: 1 },
      boards: {
        where: () => ({ x: 780, y: 160, wide: 90, high: 265, tall: 265, far: 1100 }),
        box: () => null,
        light() {},
      },
      first: { engaged: false, engage() {}, back() {} },
      input: {
        get device() { return device },
        onDevice(fn) { deviceListeners.add(fn); return () => deviceListeners.delete(fn) },
        always() {},
        live: () => true,
        push: () => () => {},
        held: () => false,
      },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => curFov,
      setFov: (v) => { curFov = v },
      me: { on: false, walk() {}, view: 'behind', standOff: 0, feet: null },
      feet: () => 1180,
      near: async () => true,
      focus() {},
      whole: () => true,
      shot() {},
      hush() {},
      watch: (fn) => { watchers.add(fn); return () => watchers.delete(fn) },
      ui: null,
      home: () => homePos,
      alight() {},
      jumped() {},
    })

    // Gamepad device shows A / B prompt (#382).
    exp.act()
    const hint = globalThis.document.getElementById('explore-hint')
    assert.equal(exp.state, 'armed')
    assert.match(hint.innerHTML, /Press A again to explore/, 'pad device names A button')
    assert.match(hint.innerHTML, /B to stay/, 'pad device names B button to cancel')

    // Switching device while armed updates the hint live.
    device = 'mouse'
    for (const fn of deviceListeners) fn(device)
    assert.match(hint.innerHTML, /Click again to explore/, 'switching to mouse updates hint live')

    device = 'touch'
    for (const fn of deviceListeners) fn(device)
    assert.match(hint.innerHTML, /Tap again to explore/, 'switching to touch updates hint live')

    device = 'keys'
    for (const fn of deviceListeners) fn(device)
    assert.match(hint.innerHTML, /Press Enter again to explore/, 'switching to keys updates hint live')
    exp.disarm()

    // Enter and go back while home().at changes mid-return (#397): final pose must use live home().at.
    await exp.go()
    assert.equal(exp.state, 'in')
    const backP = exp.back()
    homePos = { at: [444, 55, 666], yaw: 1.5, pitch: -0.2, fov: 47 }
    await backP
    assert.equal(exp.state, 'idle')
    assert.equal(pose.x, 444, 'back() uses live home().at.x, not stale initial home')
    assert.equal(pose.y, 55, 'back() uses live home().at.y, not stale initial home')
    assert.equal(pose.z, 666, 'back() uses live home().at.z, not stale initial home')
    assert.equal(curFov, 47)
    // Let explore.ts's post-still cleanup timers (650 ms skips teardown + 500 ms unveil) settle cleanly before restoring globals.
    await new Promise((r) => setTimeout(r, 720))
  } finally {
    dom.restore()
  }
})
