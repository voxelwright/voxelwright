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
      addEventListener: addListener,
      removeEventListener: removeListener,
      getElementById: (id) => appended.find((n) => n.id === id) ?? null,
      querySelector: (sel) => (sel.startsWith('#') ? appended.find((n) => n.id === sel.slice(1)) ?? null : null),
      head,
      body,
      documentElement: docEl,
      activeElement: null,
      pointerLockElement: null,
      exitPointerLock() {},
    },
    window: { setTimeout: realTimeout, clearTimeout: globalThis.clearTimeout, addEventListener: addListener, removeEventListener: removeListener },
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

test('entry.ts arrive() fallback to runMapDive when map cannot load fires ready/landed/here and reaches state === in (#1071)', async () => {
  const dom = makeDom({ reducedMotion: true })
  try {
    const { createEntry } = await import('../page/entry.ts')
    const { homecoming } = await import('../page/homecoming.ts')
    let engaged = false
    const pose = { x: 51646, y: 86, z: 66402, yaw: 2.1, pitch: 0 }
    const me = { on: false, walk(on) { me.on = on }, view: 'behind', standOff: 0, feet: null }
    const { arrival, arrived } = homecoming({
      place: null,
      car: null,
      realm: 'sf',
      inside: () => true,
      footing: () => 100,
      spots: () => [],
      sit() {},
      phone() {},
      moving: () => false,
      watch: () => () => {},
    })
    const entry = createEntry({
      board: { id: 'explore', at: [525375, 1180, 670497], facing: 1 },
      boards: null,
      first: {
        get engaged() { return engaged },
        // (Whoever is told reads the state to know they came down from the map: the console then stays folded, #2504.)
        engage() { engaged = true; assert.equal(entry.state, 'in', 'the arrival is over before the player engages') },
        back() { engaged = false },
      },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => 45,
      setFov() {},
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
      home: () => ({ at: [51646, 86, 66402], yaw: 2.1, pitch: 0, fov: 25 }),
      alight() {},
      jumped() {},
      map: null,
      // Simulate throttled link where map.bin cannot load (ensureMap fails -> falls back to runMapDive)
      ensureMap: async () => false,
      leaveFar() {},
      ground: { within: () => true, feet: () => 100, kind: (_x, y) => (y < 100 ? 1 : 0) },
      terrainAt: () => 100,
      day: () => 1,
    })

    await entry.arrive(arrival)
    assert.equal(arrived.landed, true, 'fallback runMapDive must fire arrival.landed (#1071)')
    assert.equal(entry.state, 'in', 'entry must reach state === in after throttled map fallback (#1071)')
    assert.equal(engaged, true)
  } finally {
    dom.restore()
  }
})

for (const lateBoot of [false, true]) test(lateBoot
  ? 'entry.ts keeps a cold shader batch covered past the 45 second map fallback (#1818)'
  : 'entry.ts arrive() with slow peripheral streaming still finds underfoot footing and lands (#1071)', async (t) => {
  const dom = makeDom({ reducedMotion: true })
  try {
    const { createEntry } = await import('../page/entry.ts')
    const { homecoming } = await import('../page/homecoming.ts')
    let engaged = false
    let activeShot = null
    let holdCalls = 0
    const pose = { x: 51646, y: 86, z: 66402, yaw: 2.1, pitch: 0 }
    const me = { on: false, walk(on) { me.on = on }, view: 'behind', standOff: 0, feet: null }
    const { arrival, arrived } = homecoming({
      place: null,
      car: null,
      realm: 'sf',
      inside: () => true,
      footing: () => 100,
      spots: () => [],
      sit() {},
      phone() {},
      moving: () => false,
      watch: () => () => {},
    })
    const entry = createEntry({
      board: { id: 'explore', at: [525375, 1180, 670497], facing: 1 },
      boards: null,
      first: {
        get engaged() { return engaged },
        // (Whoever is told reads the state to know they came down from the map: the console then stays folded, #2504.)
        engage() { engaged = true; assert.equal(entry.state, 'in', 'the arrival is over before the player engages') },
        back() { engaged = false },
      },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => 45,
      setFov() {},
      me,
      feet: () => 100,
      // Peripheral warmSpot (`near` + first `hold`) stays slow/unresolved, while the close-up `streamTarget` (`hold` #2) completes!
      near: () => new Promise(() => {}),
      hold: () => (++holdCalls === 1 ? new Promise(() => {}) : Promise.resolve(true)),
      focus() {},
      whole: () => true,
      shot(s) { activeShot = s },
      hush() {},
      watch: () => () => {},
      ui: null,
      home: () => ({ at: [51646, 86, 66402], yaw: 2.1, pitch: 0, fov: 25 }),
      alight() {},
      jumped() {},
      map: { ready: true, data: null, setDive() {} },
      ensureMap: async () => true,
      leaveFar() {},
      ground: { within: () => true, feet: () => 100, kind: (_x, y) => (y < 100 ? 1 : 0) },
      terrainAt: () => 100,
      day: () => 1,
    })

    // Drive `activeShot.after()` on a real interval while advancing through reduced-motion map drops
    // (~0.15s hidden + 1.0s OPEN + 0.2s drop + 3.2s WAIT_MOST grace = ~4.6s, far below the 45s HOLD_MOST stall).
    let ready = !lateBoot, shown = false
    const arriveP = entry.arrive({ ...arrival, bootReady: () => ready, shown: () => { shown = true } })
    if (lateBoot) {
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.ok(activeShot?.after)
      const now = performance.now.bind(performance)
      t.mock.method(performance, 'now', () => now() + 46_000)
      activeShot.after()
      assert.equal(shown, false, 'arrival must not cancel required startup work at 45 seconds')
      ready = true
      activeShot.after()
      assert.equal(shown, true, 'the pending handoff runs when shaders are ready')
    }
    const start = performance.now()
    while (!arrived.landed && performance.now() - start < 9000) {
      activeShot?.after?.()
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(arrived.landed, true, 'arrival must land when underfoot ground is ready even if peripheral warm tiles lag (#1071)')
    await arriveP
    assert.equal(entry.state, 'in')
    assert.equal(engaged, true)
  } finally {
    dom.restore()
  }
})

test('entry.ts arrive() waits for underfoot fine tile before caching footing so coarse elevation never sticks (#1071)', async () => {
  const dom = makeDom({ reducedMotion: true })
  try {
    const { createEntry } = await import('../page/entry.ts')
    const { homecoming } = await import('../page/homecoming.ts')
    let engaged = false
    let activeShot = null
    let holdCalls = 0
    let resolveUnderfootHold = null
    let fineGroundLoaded = false
    const COARSE_Y = 100
    const FINE_Y = 118
    const pose = { x: 51646, y: 86, z: 66402, yaw: 2.1, pitch: 0 }
    const me = { on: false, walk(on) { me.on = on }, view: 'behind', standOff: 0, feet: null }
    const { arrival, arrived } = homecoming({
      place: null,
      car: null,
      realm: 'sf',
      inside: () => true,
      footing: () => (fineGroundLoaded ? FINE_Y : COARSE_Y),
      spots: () => [],
      sit() {},
      phone() {},
      moving: () => false,
      watch: () => () => {},
    })
    const entry = createEntry({
      board: { id: 'explore', at: [525375, 1180, 670497], facing: 1 },
      boards: null,
      first: {
        get engaged() { return engaged },
        // (Whoever is told reads the state to know they came down from the map: the console then stays folded, #2504.)
        engage() { engaged = true; assert.equal(entry.state, 'in', 'the arrival is over before the player engages') },
        back() { engaged = false },
      },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => 45,
      setFov() {},
      me,
      feet: () => (fineGroundLoaded ? FINE_Y : COARSE_Y),
      near: () => new Promise(() => {}),
      hold: () => {
        holdCalls++
        if (holdCalls === 1) return new Promise(() => {})
        if (holdCalls === 2) return new Promise((r) => { resolveUnderfootHold = r })
        return Promise.resolve(true)
      },
      focus() {},
      whole: () => true,
      shot(s) { activeShot = s },
      hush() {},
      watch: () => () => {},
      ui: null,
      home: () => ({ at: [51646, 86, 66402], yaw: 2.1, pitch: 0, fov: 25 }),
      alight() {},
      jumped() {},
      map: { ready: true, data: null, setDive() {} },
      ensureMap: async () => true,
      leaveFar() {},
      ground: {
        within: () => true,
        feet: () => (fineGroundLoaded ? FINE_Y : COARSE_Y),
        kind: (_x, y) => (y < (fineGroundLoaded ? FINE_Y : COARSE_Y) ? 1 : 0),
      },
      terrainAt: () => (fineGroundLoaded ? FINE_Y : COARSE_Y),
      day: () => 1,
    })

    const arriveP = entry.arrive(arrival)
    // Pump frames while only coarse terrain (y = 100) is loaded and underfoot hold is still pending.
    for (let i = 0; i < 6; i++) {
      activeShot?.after?.()
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(resolveUnderfootHold, 'underfoot fine-tile hold was requested from preliminary footing')
    assert.equal(arrived.stand, null, 'coarse footing must not be cached or reported via arrival.ready before fine tile arrives')

    // Now the finest tile arrives with a different ground elevation (118 vs coarse 100).
    fineGroundLoaded = true
    resolveUnderfootHold(true)
    const start = performance.now()
    while (!arrived.landed && performance.now() - start < 9000) {
      activeShot?.after?.()
      await new Promise((r) => setTimeout(r, 25))
    }
    await arriveP
    assert.equal(arrived.landed, true)
    assert.equal(arrived.stand?.at[1], FINE_Y, `arrival must land on fine tile elevation (${FINE_Y}), never stale coarse (${COARSE_Y})`)
  } finally {
    dom.restore()
  }
})

test('sf-arrival.mjs closeSafely() detaches CDP, stops site, kills hung browser.close(), and runs back() cleanly (#1071)', async () => {
  const { closeSafely } = await import('./sf-arrival.mjs')
  const order = []
  let killedSignal = null
  const mockBrowser = {
    close: () => new Promise(() => {}), // simulates hung Playwright browser.close() (#1071)
    process: () => ({ kill(sig) { killedSignal = sig; order.push(`kill:${sig}`) } }),
  }
  const mockCtx = { close: async () => { order.push('ctx.close') } }
  const mockCdp = { detach: async () => { order.push('cdp.detach') } }
  const mockSite = {
    closeAllConnections: () => { order.push('site.closeAllConnections') },
    stop: async () => { order.push('site.stop') },
  }
  const t0 = performance.now()
  const res = await closeSafely({
    browser: mockBrowser,
    contexts: [mockCtx],
    cdpSessions: [mockCdp],
    site: mockSite,
    back: () => { order.push('back') },
    timeoutMs: 40,
  })
  const elapsed = performance.now() - t0
  assert.equal(res.browserClosed, false, 'hung browser.close() times out cleanly instead of hanging 300 s')
  assert.equal(killedSignal, 'SIGKILL', 'hung browser process is terminated with SIGKILL')
  assert.ok(elapsed < 1000, `closeSafely returned promptly (${elapsed.toFixed(0)} ms)`)
  assert.ok(order.indexOf('cdp.detach') < order.indexOf('ctx.close'), 'CDP session detached before context close')
  assert.ok(order.includes('site.closeAllConnections'))
  assert.ok(order.includes('site.stop'))
  assert.ok(order.includes('back'))
})

test('sf-arrival.mjs aborts only the boards module, never its siblings (#1071)', async () => {
  const { BOARDS_MODULE } = await import('./sf-arrival.mjs')
  const at = (path) => `http://127.0.0.1:4000${path}`
  for (const path of ['/boards.js', '/page/boards.js', '/page/boards.js?v=1', '/assets/boards-abc123.js', '/assets/c-boards-9cf3a001.js']) {
    assert.ok(BOARDS_MODULE.test(at(path)), `aborts ${path}`)
  }
  for (const path of ['/page/boards-gate.js', '/page/boards-edit.js', '/page/boards-gate.ts', '/assets/c-boards-edit-9cf3a001.js', '/assets/c-boards-gate-9cf3a001.js', '/page/billboards.js']) {
    assert.ok(!BOARDS_MODULE.test(at(path)), `keeps ${path}`)
  }
})

// ── #2603: entry.ts bridge-deck landing & optical dive elevation ──

test('entry.ts findStreetSpot lands directly on narrow elevated bridge ramp instead of stepping off onto ground below (#2603)', async () => {
  const { createEntry } = await import('../page/entry.ts')
  const dom = makeDom({ reducedMotion: true })
  try {
    // 5 m wide 1-lane ramp (x in [1000..1050]) at y = 240 with concrete barriers at edges
    // blocking `stand()`'s 8 m +/-0.4 rad side sightlines, over grass at y = 100.
    const RAMP_Y = 240
    const GROUND_Y = 100
    const onRamp = (x, z) => x >= 1000 && x <= 1050 && z >= 1000 && z <= 3000
    const onBarrier = (x, z) => onRamp(x, z) && (x <= 1008 || x >= 1042)
    const feetAt = (x, z) => (onRamp(x, z) ? RAMP_Y : GROUND_Y)
    const pose = { x: 0, y: 20, z: 0, yaw: 0, pitch: 0 }
    const me = { on: false, walk(on) { me.on = on }, view: 'behind', standOff: 0, feet: null }
    const entry = createEntry({
      first: { engaged: true, engage() {}, back() {} },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => 58,
      setFov() {},
      me,
      feet: feetAt,
      near: async () => true,
      hold: async () => true,
      focus() {},
      whole: () => true,
      shot() {},
      hush() {},
      watch: () => () => {},
      ui: null,
      home: () => ({ at: [0, 20, 0], yaw: 0, pitch: 0, fov: 25 }),
      alight() {},
      jumped() {},
      map: null,
      ensureMap: async () => false,
      leaveFar() {},
      ground: {
        within: () => true,
        feet: feetAt,
        kind: (x, y, z) => {
          if (onBarrier(x, z) && y >= RAMP_Y && y < RAMP_Y + 10) return 7
          if (onRamp(x, z) && y >= RAMP_Y - 12 && y < RAMP_Y) return 6
          return y < GROUND_Y ? 2 : 0
        },
      },
      terrainAt: feetAt,
      day: () => 1,
    })

    // Target centerline of narrow ramp (x = 102.5 m = 1025 cells, z = 200 m = 2000 cells)
    await entry.visit(102.5, 200.0, 'Freeway Ramp')
    assert.ok(Math.abs(pose.y - (RAMP_Y + 18.5) / 10) < 0.5, `narrow ramp must land on deck (~${((RAMP_Y + 18.5) / 10).toFixed(2)} m), got ${pose.y.toFixed(2)} m`)

    // Target directly on the ramp's barrier (x = 104.5 m = 1045 cells): must snap inward onto ramp deck, not off to grass!
    await entry.visit(104.5, 200.0, 'Freeway Ramp Edge')
    assert.ok(Math.abs(pose.y - (RAMP_Y + 18.5) / 10) < 0.5, `barrier click must snap inward onto ramp deck (~${((RAMP_Y + 18.5) / 10).toFixed(2)} m), got ${pose.y.toFixed(2)} m`)
  } finally {
    dom.restore()
  }
})

test('entry.ts optical dive camera honors elevated bridge terrainAt above 2D map raster before streamDone (#2603)', async () => {
  const { createEntry } = await import('../page/entry.ts')
  const dom = makeDom({ reducedMotion: false })
  try {
    const mapData = { x0: 0, z0: 0, spanX: 1000, spanZ: 1000, rw: 2, rh: 2, raster: new Uint8Array([0, 5, 0, 5, 0, 5, 0, 5]) }
    const camAtBridge = { cx: 210, cz: 200, yaw: 0, tilt: 0.9, span: 300, extrude: 1 }
    const probeDiveY = async (terrainCells) => {
      let activeShot = null
      let resolveNear
      const pose = { x: 0, y: 20, z: 0, yaw: 0, pitch: 0 }
      const me = { on: false, walk(on) { me.on = on }, view: 'behind', standOff: 0, feet: null }
      const entry = createEntry({
        first: { engaged: true, engage() {}, back() {} },
        input: { always() {}, push: () => () => {}, held: () => false },
        canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
        pose,
        view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
        fov: () => 58,
        setFov() {},
        me,
        feet: () => terrainCells,
        near: () => new Promise((r) => { resolveNear = r }),
        hold: async () => true,
        focus() {},
        whole: () => true,
        shot(s) { activeShot = s },
        hush() {},
        watch: () => () => {},
        ui: null,
        home: () => ({ at: [0, 20, 0], yaw: 0, pitch: 0, fov: 25 }),
        alight() {},
        jumped() {},
        map: { ready: true, data: mapData, setDive() {} },
        ensureMap: async () => true,
        leaveFar() {},
        ground: { within: () => true, feet: () => terrainCells, kind: (_x, y) => (y < terrainCells ? 6 : 0) },
        terrainAt: () => terrainCells,
        day: () => 1,
      })
      const p = entry.enter({ x: 210, z: 200, name: 'Bridge' }, camAtBridge)
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(activeShot?.after, 'optical dive registered shot callback')
      activeShot.after()
      const y = pose.y
      entry.cancelDive()
      resolveNear?.(true)
      await p
      return y
    }

    const yWithBridge = await probeDiveY(240)
    const yWithoutBridge = await probeDiveY(0)
    assert.ok(yWithBridge - yWithoutBridge >= 20, `dive camera over 24 m bridge must target bridge height (delta ${(yWithBridge - yWithoutBridge).toFixed(1)} m)`)
  } finally {
    dom.restore()
  }
})
