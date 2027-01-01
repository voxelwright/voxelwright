// Regression checks for #2061: look-on-arrival cue and pointer capture across arrival (a) no input during flight,
// (b) click during flight (granted & refused), Esc release, menus/modals, driving, touch, and gamepad.
// Uses the real AppHsm, input.ts, hud.ts, and entry.ts paths with a stubbed pointer-lock API (no GPU/browser).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createAppHsm, setActiveAppHsm, type AppHsmHost } from '../runtime/app-hsm.ts'
import { input } from '../page/input.ts'
import { hud } from '../page/hud.ts'
import { createEntry } from '../page/entry.ts'

interface FakeNode {
  tagName: string
  id: string
  className: string
  textContent: string
  innerHTML: string
  hidden: boolean
  width: number
  height: number
  offsetWidth: number
  offsetHeight: number
  clientWidth: number
  clientHeight: number
  parentNode: FakeNode | null
  children: FakeNode[]
  style: Record<string, string>
  dataset: Record<string, string>
  classList: {
    add(...cs: string[]): void
    remove(...cs: string[]): void
    toggle(c: string, force?: boolean): void
    contains(c: string): boolean
  }
  attributes: Map<string, string>
  setAttribute(k: string, v: string): void
  getAttribute(k: string): string | null
  removeAttribute(k: string): void
  hasAttribute(k: string): boolean
  append(...nodes: (FakeNode | string)[]): void
  prepend(...nodes: (FakeNode | string)[]): void
  before(): void
  remove(): void
  replaceChildren(...nodes: (FakeNode | string)[]): void
  addEventListener(type: string, fn: (ev: unknown) => void): void
  removeEventListener(type: string, fn: (ev: unknown) => void): void
  dispatch(type: string, ev?: Record<string, unknown>): void
  querySelector(sel: string): FakeNode | null
  querySelectorAll(sel: string): FakeNode[]
  closest(sel: string): FakeNode | null
  matches(sel: string): boolean
  contains(node: unknown): boolean
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number }
  getClientRects(): { length: number }
  getContext(): { drawImage(): void }
  focus(): void
  blur(): void
  click(): void
  setPointerCapture(): void
  readonly firstChild: FakeNode | null
  readonly childElementCount: number
  requestPointerLock?: () => Promise<void> | void
}

function createHarness(opts: { coarse?: boolean; lockMode?: 'grant' | 'refuse' | 'throw' } = {}) {
  const winListeners = new Map<string, Set<(ev: unknown) => void>>()
  const docListeners = new Map<string, Set<(ev: unknown) => void>>()
  const observers: Array<{ target: FakeNode; cb: () => void }> = []
  let lockMode = opts.lockMode ?? 'grant'
  let lockCalls = 0
  let pointerLockElement: FakeNode | null = null
  let docHidden = false
  let docFocused = true
  const allNodes: FakeNode[] = []

  const notifyObservers = (target: FakeNode) => {
    for (const obs of observers) if (obs.target === target) obs.cb()
  }

  const makeEl = (tag = 'div'): FakeNode => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const elListeners = new Map<string, Set<(ev: unknown) => void>>()
    const children: FakeNode[] = []
    let text = ''
    let html = ''
    const el: FakeNode = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      get textContent() { return text },
      set textContent(v: string) { text = String(v ?? '') },
      get innerHTML() { return html },
      set innerHTML(v: string) {
        html = String(v ?? '')
        for (const m of html.matchAll(/<(\w+)[^>]*class="([^"]+)"[^>]*>/g)) {
          const child = makeEl(m[1])
          for (const cls of m[2].split(/\s+/)) if (cls) child.classList.add(cls)
          el.append(child)
        }
      },
      hidden: false,
      width: 1280,
      height: 720,
      offsetWidth: 160,
      offsetHeight: 24,
      clientWidth: 1280,
      clientHeight: 720,
      parentNode: null,
      children,
      style: {},
      dataset: {},
      attributes: attrs,
      classList: {
        add(...cs: string[]) { for (const c of cs) classes.add(c); notifyObservers(el) },
        remove(...cs: string[]) { for (const c of cs) classes.delete(c); notifyObservers(el) },
        toggle(c: string, force?: boolean) {
          if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c) }
          else if (force) classes.add(c)
          else classes.delete(c)
          notifyObservers(el)
        },
        contains: (c: string) => classes.has(c),
      },
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); notifyObservers(el) },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute(k: string) { attrs.delete(k); notifyObservers(el) },
      hasAttribute: (k: string) => attrs.has(k),
      append(...nodes: (FakeNode | string)[]) {
        for (const n of nodes) {
          if (typeof n === 'string') { text += n; continue }
          if (n.parentNode) n.remove()
          n.parentNode = el
          children.push(n)
        }
      },
      prepend(...nodes: (FakeNode | string)[]) {
        for (let i = nodes.length - 1; i >= 0; i--) {
          const n = nodes[i]
          if (typeof n === 'string') { text = n + text; continue }
          if (n.parentNode) n.remove()
          n.parentNode = el
          children.unshift(n)
        }
      },
      before() {},
      remove() {
        if (!el.parentNode) return
        const idx = el.parentNode.children.indexOf(el)
        if (idx >= 0) el.parentNode.children.splice(idx, 1)
        el.parentNode = null
      },
      replaceChildren(...nodes: (FakeNode | string)[]) {
        for (const c of children.splice(0)) c.parentNode = null
        el.append(...nodes)
      },
      addEventListener(type: string, fn: (ev: unknown) => void) {
        let set = elListeners.get(type)
        if (!set) { set = new Set(); elListeners.set(type, set) }
        set.add(fn)
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) { elListeners.get(type)?.delete(fn) },
      dispatch(type: string, ev: Record<string, unknown> = {}) {
        const event = { type, target: el, isTrusted: true, button: 0, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...ev }
        for (const fn of [...(elListeners.get(type) ?? [])]) fn(event)
      },
      querySelector(sel: string) { return el.querySelectorAll(sel)[0] ?? null },
      querySelectorAll(sel: string) {
        const out: FakeNode[] = []
        const walk = (node: FakeNode) => {
          for (const c of node.children) {
            if (matchesSel(c, sel)) out.push(c)
            walk(c)
          }
        }
        walk(el)
        return out
      },
      closest(sel: string) {
        let cur: FakeNode | null = el
        while (cur) { if (matchesSel(cur, sel)) return cur; cur = cur.parentNode }
        return null
      },
      matches: (sel: string) => matchesSel(el, sel),
      contains(node: unknown) {
        let cur = node as FakeNode | null
        while (cur) { if (cur === el) return true; cur = cur.parentNode }
        return false
      },
      getBoundingClientRect: () => ({ left: 540, top: 20, right: 740, bottom: 44, width: 200, height: 24 }),
      getClientRects: () => ({ length: 1 }),
      getContext: () => ({ drawImage() {} }),
      focus() {},
      blur() {},
      click() { el.dispatch('click') },
      setPointerCapture() {},
      get firstChild() { return children[0] ?? null },
      get childElementCount() { return children.length },
    }
    allNodes.push(el)
    return el
  }

  const matchesSel = (el: FakeNode, sel: string): boolean => {
    for (const part of sel.split(',').map((s) => s.trim())) {
      if (part === '[data-look-cue]') { if ('lookCue' in el.dataset) return true; continue }
      if (part === 'p:not([data-exiting="1"])') { if (el.tagName === 'P' && el.dataset.exiting !== '1') return true; continue }
      if (part === 'dialog[open]') { if (el.tagName === 'DIALOG' && el.hasAttribute('open')) return true; continue }
      if (part === '[aria-modal="true"]') { if (el.getAttribute('aria-modal') === 'true') return true; continue }
      if (part.startsWith('#')) { if (el.id === part.slice(1)) return true; continue }
      if (part.startsWith('.')) { if (el.classList.contains(part.slice(1))) return true; continue }
      if (part.toUpperCase() === el.tagName) return true
    }
    return false
  }

  const head = makeEl('head')
  const body = makeEl('body')
  const docEl = makeEl('html')
  const canvas = makeEl('canvas')
  const hudEl = makeEl('div'); hudEl.id = 'hud'
  const toolsEl = makeEl('div'); toolsEl.id = 'tools'
  body.append(canvas, hudEl, toolsEl)

  const addWin = (type: string, fn: (ev: unknown) => void) => {
    let set = winListeners.get(type); if (!set) { set = new Set(); winListeners.set(type, set) }
    set.add(fn)
  }
  const remWin = (type: string, fn: (ev: unknown) => void) => { winListeners.get(type)?.delete(fn) }
  const addDoc = (type: string, fn: (ev: unknown) => void) => {
    let set = docListeners.get(type); if (!set) { set = new Set(); docListeners.set(type, set) }
    set.add(fn)
  }
  const remDoc = (type: string, fn: (ev: unknown) => void) => { docListeners.get(type)?.delete(fn) }
  const emitWin = (type: string, ev: Record<string, unknown> = {}) => {
    let stopped = false
    const event = {
      type,
      isTrusted: true,
      target: canvas,
      button: 0,
      preventDefault() {},
      stopPropagation() {},
      stopImmediatePropagation() { stopped = true },
      ...ev,
    }
    for (const fn of [...(winListeners.get(type) ?? [])]) {
      fn(event)
      if (stopped) return false
    }
    return true
  }
  const emitCanvasClickPress = (optsPress: { pointerType?: string; end?: 'normal' | 'blur' | 'cancel' } = {}) => {
    const pointerType = optsPress.pointerType ?? 'mouse'
    const end = optsPress.end ?? 'normal'
    if (emitWin('pointerdown', { pointerType, button: 0 })) canvas.dispatch('pointerdown', { pointerType, button: 0 })
    if (emitWin('mousedown', { button: 0 })) canvas.dispatch('mousedown', { button: 0 })
    if (end === 'blur') {
      emitWin('blur', {})
      return
    }
    if (end === 'cancel') {
      if (emitWin('pointercancel', { pointerType })) canvas.dispatch('pointercancel', { pointerType })
      return
    }
    if (emitWin('pointerup', { pointerType, button: 0 })) canvas.dispatch('pointerup', { pointerType, button: 0 })
    if (emitWin('mouseup', { button: 0 })) canvas.dispatch('mouseup', { button: 0 })
    if (emitWin('click', { button: 0, detail: 1 })) canvas.dispatch('click', { button: 0, detail: 1 })
  }
  const emitDoc = (type: string, ev: Record<string, unknown> = {}) => {
    const event = { type, isTrusted: true, target: canvas, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...ev }
    for (const fn of [...(docListeners.get(type) ?? [])]) fn(event)
  }

  const stubLock = (el: FakeNode): Promise<void> => {
    lockCalls++
    if (lockMode === 'throw') {
      throw new DOMException('Pointer lock refused', 'NotAllowedError')
    }
    if (lockMode === 'refuse') {
      return Promise.reject(new DOMException('Pointer lock refused', 'NotAllowedError'))
    }
    pointerLockElement = el
    emitDoc('pointerlockchange')
    return Promise.resolve()
  }
  canvas.requestPointerLock = () => stubLock(canvas)

  let padState: { index: number; id: string; connected: boolean; mapping: string; axes: number[]; buttons: { pressed: boolean; value: number }[] } | null = null
  const saved: Record<string, unknown> = {
    document: globalThis.document,
    window: globalThis.window,
    navigator: globalThis.navigator,
    matchMedia: globalThis.matchMedia,
    getComputedStyle: globalThis.getComputedStyle,
    MutationObserver: globalThis.MutationObserver,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
    HTMLDialogElement: globalThis.HTMLDialogElement,
    KeyboardEvent: globalThis.KeyboardEvent,
    location: globalThis.location,
    visualViewport: (globalThis as Record<string, unknown>).visualViewport,
  }
  const docObj = {
    createElement: makeEl,
    addEventListener: addDoc,
    removeEventListener: remDoc,
    getElementById: (id: string) => body.querySelector(`#${id}`) ?? allNodes.find((n) => n.id === id) ?? null,
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    head,
    body,
    documentElement: docEl,
    activeElement: body,
    get hidden() { return docHidden },
    hasFocus: () => docFocused,
    get pointerLockElement() { return pointerLockElement },
    exitPointerLock() {
      if (!pointerLockElement) return
      pointerLockElement = null
      emitDoc('pointerlockchange')
    },
  }
  class FakeMutationObserver {
    private cb: () => void
    constructor(cb: () => void) { this.cb = cb }
    observe(target: FakeNode) { observers.push({ target, cb: this.cb }) }
    disconnect() {}
  }
  class FakeElement {}
  class FakeKeyboardEvent {
    readonly type: string
    readonly code: string
    readonly key: string
    readonly repeat: boolean
    readonly ctrlKey: boolean
    readonly metaKey: boolean
    readonly altKey: boolean
    readonly shiftKey: boolean
    readonly isTrusted: boolean
    constructor(type: string, init: Record<string, unknown> = {}) {
      this.type = type
      this.code = String(init.code ?? '')
      this.key = String(init.key ?? '')
      this.repeat = Boolean(init.repeat)
      this.ctrlKey = Boolean(init.ctrlKey)
      this.metaKey = Boolean(init.metaKey)
      this.altKey = Boolean(init.altKey)
      this.shiftKey = Boolean(init.shiftKey)
      this.isTrusted = init.isTrusted !== false
    }
    preventDefault() {}
    stopPropagation() {}
    stopImmediatePropagation() {}
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { getGamepads: () => (padState ? [padState] : []) },
    configurable: true,
    writable: true,
  })
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const trackTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = globalThis.setTimeout((...a: unknown[]) => { timers.delete(id); fn(...a) }, ms, ...args)
    timers.add(id)
    return id
  }) as typeof setTimeout
  const trackClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id)
    globalThis.clearTimeout(id)
  }) as typeof clearTimeout
  Object.assign(globalThis, {
    document: docObj,
    window: { setTimeout: trackTimeout, clearTimeout: trackClearTimeout, addEventListener: addWin, removeEventListener: remWin },
    matchMedia: (q: string) => ({ matches: q.includes('coarse') ? Boolean(opts.coarse) : false }),
    getComputedStyle: () => ({ top: '20px', right: 'auto', zoom: '1' }),
    MutationObserver: FakeMutationObserver,
    addEventListener: addWin,
    removeEventListener: remWin,
    requestAnimationFrame: (fn: FrameRequestCallback) => globalThis.setTimeout(() => fn(performance.now()), 0),
    innerWidth: 1280,
    innerHeight: 720,
    HTMLElement: FakeElement,
    Element: FakeElement,
    HTMLInputElement: class extends FakeElement {},
    HTMLTextAreaElement: class extends FakeElement {},
    HTMLSelectElement: class extends FakeElement {},
    HTMLDialogElement: class extends FakeElement {},
    KeyboardEvent: FakeKeyboardEvent,
    location: { origin: 'http://localhost', search: '', href: 'http://localhost/' },
    visualViewport: null,
  })

  const host: AppHsmHost = {
    addEventListener: addWin,
    removeEventListener: remWin,
    docAddEventListener: addDoc,
    docRemoveEventListener: remDoc,
    getPointerLockElement: () => pointerLockElement as unknown as Element | null,
    exitPointerLock: () => docObj.exitPointerLock(),
    requestPointerLock: (el) => stubLock(el as unknown as FakeNode),
    getDefaultLockTarget: () => canvas as unknown as Element,
    getActiveElement: () => docObj.activeElement as unknown as Element,
    isHidden: () => docHidden,
    hasFocus: () => docFocused,
    scheduleFrame: (cb) => { queueMicrotask(cb) },
    scheduleTask: (cb) => { queueMicrotask(cb) },
  }
  const hsm = createAppHsm({ host, defaultLockTarget: canvas as unknown as Element })
  setActiveAppHsm(hsm)

  const lookCueEl = () => body.querySelector('[data-look-cue]')
  return {
    hsm,
    docEl,
    body,
    canvas,
    lookCueEl,
    get lockCalls() { return lockCalls },
    setLockMode(m: 'grant' | 'refuse' | 'throw') { lockMode = m },
    setFocused(v: boolean) { docFocused = v },
    setHidden(v: boolean) { docHidden = v },
    connectPad() {
      padState = { index: 0, id: 'test pad', connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) }
      emitWin('gamepadconnected', { gamepad: padState })
      return padState
    },
    emitWin,
    emitDoc,
    emitCanvasClickPress,
    releaseByEsc() {
      pointerLockElement = null
      emitDoc('pointerlockchange')
    },
    restore() {
      for (const id of timers) globalThis.clearTimeout(id)
      timers.clear()
      hsm.destroy()
      for (const [k, v] of Object.entries(saved)) {
        if (k === 'navigator') {
          Object.defineProperty(globalThis, 'navigator', { value: v, configurable: true, writable: true })
        } else if (v === undefined) {
          delete (globalThis as Record<string, unknown>)[k]
        } else {
          (globalThis as Record<string, unknown>)[k] = v
        }
      }
    },
  }
}

function makeArrivalEntry(h: ReturnType<typeof createHarness>, controls: ReturnType<typeof input>) {
  let shotCb: ((dt: number) => void) | null = null
  let engaged = false
  h.docEl.classList.add('first')
  h.hsm.setEngaged(false)
  let leaveLanding: (() => void) | null = controls.push({ name: 'landing', solid: true, still: true })
  const pose = { x: 52125, y: 120, z: 66340, yaw: 2.35, pitch: -0.1 }
  let curFov = 58
  const entry = createEntry({
    first: {
      get engaged() { return engaged },
      engage() {
        engaged = true
        h.docEl.classList.remove('first')
        leaveLanding?.(); leaveLanding = null
        h.hsm.setEngaged(true)
      },
      back() { engaged = false; h.docEl.classList.add('first'); h.hsm.setEngaged(false) },
      entered: Promise.resolve(),
      during() {},
      credits() {},
      syncRadio() {},
    },
    input: controls,
    canvas: h.canvas as unknown as HTMLCanvasElement,
    pose,
    view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
    fov: () => curFov,
    setFov: (f: number) => { curFov = f },
    shot: (s) => { shotCb = s?.after ?? null },
    focus() {},
    jumped() {},
    hush() {},
    alight() {},
    near: async () => true,
    hold: async () => true,
    leaveFar() {},
    day: () => 1,
    terrainAt: () => 200,
    ground: {
      within: () => true,
      feet: () => 200,
      kind: (_x: number, y: number, _z: number) => (y < 200 ? 1 : 0),
    },
    me: { on: false, walk() {}, view: 'behind', standOff: 0, jet: { on: false }, lift: null, canOpenCanopy: false, fly() {} } as unknown as Parameters<typeof createEntry>[0]['me'],
    feet: () => 200,
    whole: () => true,
    ui: null,
    home: () => ({ at: [52125, 80, 66340], yaw: 2.35, pitch: 0, fov: 45 }),
    watch: () => () => {},
    map: { ready: true, picking: false, open: false, data: null, setDive() {}, closeEntry() {}, toggle() {} } as unknown as Parameters<typeof createEntry>[0]['map'],
    ensureMap: async () => true,
  })
  return {
    entry,
    stepFrame() { shotCb?.(16) },
    hasShot() { return shotCb !== null },
  }
}

test('(a) no input during flight shows persistent cue on arrival until first look, then retires except after Esc release', async () => {
  const h = createHarness({ lockMode: 'grant' })
  try {
    const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: false })
    controls.push({ name: 'moving' })
    hud(controls)
    const { entry, stepFrame, hasShot } = makeArrivalEntry(h, controls)

    const arriveP = entry.arrive({
      goal: { x: 52125, z: 66340, yaw: 2.35, name: 'North Beach', exact: true },
      from: { cx: 52125, cz: 66340, yaw: 0.3, tilt: 0.8, span: 680 },
      playable: () => true,
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(h.docEl.classList.contains('arriving'), true, 'flight sets arriving class')
    assert.equal(controls.lookCueNeeded, false, 'cue stays hidden during arrival flight')
    assert.equal(h.lookCueEl(), null, 'no look cue element rendered during flight')

    // Fast-forward through arrival flight without any user click or key.
    const realNow = performance.now
    let fakeNow = realNow.call(performance)
    performance.now = () => fakeNow
    try {
      for (let i = 0; i < 40 && hasShot(); i++) {
        fakeNow += 500
        stepFrame()
      }
      await arriveP
    } finally {
      performance.now = realNow
    }

    assert.equal(controls.locked, false, 'no input during flight leaves pointer unlocked')
    assert.equal(controls.lookCueNeeded, true, 'unlocked desktop arrival needs look cue')
    assert.equal(h.lookCueEl()?.textContent, 'Click to look around', 'look cue is rendered in #notices')

    // Moving mouse without clicking does not turn view and does not dismiss cue.
    h.emitWin('mousemove', { movementX: 80, movementY: 0 })
    assert.deepEqual(controls.turn(), [0, 0], 'unlocked mouse movement does not turn view')
    assert.equal(controls.lookCueNeeded, true, 'cue stays up after unlocked mouse movement')
    assert.ok(h.lookCueEl(), 'cue stays mounted with no auto-timeout')

    // First canvas click locks pointer and hides cue; first mouse look retires it for the session.
    h.canvas.click()
    await Promise.resolve()
    assert.equal(controls.locked, true, 'canvas click locks pointer')
    assert.equal(controls.lookCueNeeded, false, 'cue hides immediately once locked')
    assert.equal(h.lookCueEl(), null, 'cue detaches once locked')

    h.emitWin('mousemove', { movementX: 120, movementY: -20 })
    const [dx, dy] = controls.turn()
    assert.ok(dx > 0 && dy > 0, 'locked mouse move turns view')

    // Programmatic unlock (e.g., opening and closing Map) must NOT bring the cue back. (The phone asks for it: phone-input-overlay.mjs, #3216.)
    const popMap = h.hsm.pushModal({ id: 'map', kind: 'overlay', releasesPointerLock: true })
    assert.equal(controls.locked, false)
    assert.equal(controls.lookCueNeeded, false, 'cue hidden while map is open')
    popMap()
    assert.equal(controls.lookCueNeeded, false, 'cue does not return after programmatic unlock once looked')

    // Re-lock, then release with Esc (non-programmatic unlock) -> Settings opens (hidden) -> Settings closes -> cue returns!
    h.canvas.click()
    await Promise.resolve()
    assert.equal(controls.locked, true)
    h.releaseByEsc()
    const popSettings = h.hsm.pushModal({ id: 'settings', kind: 'settings', releasesPointerLock: true })
    assert.equal(controls.lookCueNeeded, false, 'cue hidden while Settings menu is open')
    popSettings()
    assert.equal(controls.lookCueNeeded, true, 'cue returns when returning to play unlocked after Esc release')
    assert.equal(h.lookCueEl()?.textContent, 'Click to look around')

    // Clicking canvas again re-locks and clears cue.
    h.canvas.click()
    await Promise.resolve()
    assert.equal(controls.locked, true)
    assert.equal(controls.lookCueNeeded, false)
  } finally {
    await new Promise((r) => setTimeout(r, 0))
    h.restore()
  }
})

test('(b) click during flight captures mouse when granted (no cue) and falls back cleanly when refused (cue shown, later click works)', async () => {
  // Granted capture on hurry-flight click
  {
    const h = createHarness({ lockMode: 'grant' })
    try {
      const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: false })
      controls.push({ name: 'moving' })
      hud(controls)
      const { entry, stepFrame } = makeArrivalEntry(h, controls)

      const realNow = performance.now
      let fakeNow = realNow.call(performance)
      performance.now = () => fakeNow
      try {
        const arriveP = entry.arrive({
          goal: { x: 52125, z: 66340, yaw: 2.35, name: 'North Beach', exact: true },
          from: { cx: 52125, cz: 66340, yaw: 0.3, tilt: 0.8, span: 680 },
          playable: () => true,
        })
        await new Promise((r) => setTimeout(r, 15))
        fakeNow += 250
        stepFrame() // dismiss hidden loader state
        fakeNow += 500 // past 420ms skip guard
        h.emitWin('pointerdown', { pointerType: 'mouse', button: 0 })
        await arriveP
      } finally {
        performance.now = realNow
      }

      assert.equal(controls.locked, true, 'click during flight captured pointer when granted')
      assert.equal(controls.lookCueNeeded, false, 'no cue shown when capture was granted')
      assert.equal(h.lookCueEl(), null)
      h.emitWin('mousemove', { movementX: 60, movementY: 0 })
      assert.ok(controls.turn()[0] > 0, 'mouse moves view immediately on arrival after granted flight click')
    } finally {
      await new Promise((r) => setTimeout(r, 0))
      h.restore()
    }
  }

  // Refused capture on hurry-flight click: no throw, no console.error, cue shows, later click still works
  {
    const h = createHarness({ lockMode: 'refuse' })
    const consoleErrors: unknown[] = []
    const origErr = console.error
    console.error = (...args: unknown[]) => { consoleErrors.push(args) }
    try {
      const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: false })
      controls.push({ name: 'moving' })
      hud(controls)
      const { entry, stepFrame } = makeArrivalEntry(h, controls)

      const realNow = performance.now
      let fakeNow = realNow.call(performance)
      performance.now = () => fakeNow
      try {
        const arriveP = entry.arrive({
          goal: { x: 52125, z: 66340, yaw: 2.35, name: 'North Beach', exact: true },
          from: { cx: 52125, cz: 66340, yaw: 0.3, tilt: 0.8, span: 680 },
          playable: () => true,
        })
        await new Promise((r) => setTimeout(r, 15))
        fakeNow += 250
        stepFrame()
        fakeNow += 500
        h.emitWin('pointerdown', { pointerType: 'mouse', button: 0 })
        await arriveP
        await new Promise((r) => setTimeout(r, 10))
      } finally {
        performance.now = realNow
      }

      assert.equal(consoleErrors.length, 0, 'refused pointer lock logs no console errors')
      assert.equal(controls.locked, false, 'refused capture leaves pointer unlocked')
      assert.equal(controls.lookCueNeeded, true, 'cue appears when flight capture was refused')
      assert.equal(h.lookCueEl()?.textContent, 'Click to look around')

      // Later click on canvas still works once browser grants lock.
      h.setLockMode('grant')
      h.canvas.click()
      await Promise.resolve()
      assert.equal(controls.locked, true, 'later canvas click still captures pointer after earlier refusal')
      assert.equal(controls.lookCueNeeded, false)
    } finally {
      console.error = origErr
      await new Promise((r) => setTimeout(r, 0))
      h.restore()
    }
  }
})

test('touch, gamepad, menus, phone, garage, shop, intro, studio, and driving states obey look cue & capture rules', async () => {
  // Touch device: never shows cue and never calls requestPointerLock
  {
    const h = createHarness({ coarse: true, lockMode: 'grant' })
    try {
      const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: true })
      controls.push({ name: 'moving' })
      hud(controls)
      assert.equal(controls.lookCueNeeded, false, 'touch device never needs look cue')
      assert.equal(h.lookCueEl(), null)
      assert.equal(await controls.requestLock?.(), false, 'touch device never captures pointer')
      assert.equal(h.lockCalls, 0)
    } finally {
      await new Promise((r) => setTimeout(r, 0))
      h.restore()
    }
  }

  // Desktop: gamepad hides cue & skips capture; menus/views suppress cue & capture; driving shows cue until looked
  {
    const h = createHarness({ lockMode: 'grant' })
    try {
      const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: false })
      controls.push({ name: 'moving' })
      hud(controls)
      assert.equal(controls.lookCueNeeded, true, 'desktop on-foot shows cue initially')

      // Hidden aria-modal elements (like closed #world-map / quick menu) must NOT suppress the cue
      const hiddenMap = h.body.append.length >= 0 ? (globalThis.document.createElement('div') as unknown as FakeNode) : null
      if (hiddenMap) {
        hiddenMap.hidden = true
        hiddenMap.setAttribute('aria-modal', 'true')
        h.body.append(hiddenMap)
        assert.equal(controls.lookCueNeeded, true, 'hidden aria-modal element does not suppress look cue')
        hiddenMap.remove()
      }

      // Suppressed views & modals
      for (const cls of ['map-open', 'phone-open', 'mack-scene', 'garage-work', 'auto-store-open', 'workbench', 'quick-menu-open', 'choosing', 'drawer']) {
        h.docEl.classList.add(cls)
        assert.equal(h.lookCueEl(), null, `cue element removed under html.${cls}`)
        assert.equal(controls.lookCueNeeded, false, `cue hidden under html.${cls}`)
        h.docEl.classList.remove(cls)
        assert.ok(h.lookCueEl(), `cue element restored after html.${cls}`)
      }
      const popPhone = h.hsm.pushModal({ id: 'phone', kind: 'overlay' })
      assert.equal(controls.lookCueNeeded, false, 'cue hidden while phone modal is open')
      assert.equal(await controls.requestLock?.(), false, 'capture blocked while phone modal is open')
      popPhone()
      assert.equal(controls.lookCueNeeded, true, 'cue restored after closing phone before first look')

      // Driving (mounted solid mode) still shows cue until looked
      const leaveCar = controls.push({ name: 'mounted', solid: true })
      assert.equal(controls.lookCueNeeded, true, 'cue shows during unlocked driving on mouse device')
      leaveCar()

      // Gamepad input hides cue and prevents capture
      const pad = h.connectPad()
      pad.axes[2] = 0.8
      controls.poll?.(0.016)
      assert.equal(controls.device, 'pad')
      assert.equal(h.lookCueEl(), null, 'cue element removed when player uses gamepad')
      assert.equal(controls.lookCueNeeded, false, 'cue hides when player uses gamepad')
      assert.equal(await controls.requestLock?.(), false, 'gamepad never captures mouse')
    } finally {
      await new Promise((r) => setTimeout(r, 0))
      h.restore()
    }
  }
})

test('blocker 1: hurrying arrival, Play here dive, or fast travel with a real press never fires the weapon and leaves the next click working', async () => {
  for (const endMode of ['normal', 'blur', 'cancel'] as const) {
    const h = createHarness({ lockMode: 'grant' })
    try {
      const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: false })
      let shots = 0
      controls.push({ name: 'moving' })
      controls.push({ name: 'fighting', pointerDown: () => { shots++; return true }, pointerUp: () => true, use: () => { shots++; return true } })
      hud(controls)
      const { entry, stepFrame } = makeArrivalEntry(h, controls)

      const realNow = performance.now
      let fakeNow = realNow.call(performance)
      performance.now = () => fakeNow
      try {
        const arriveP = entry.arrive({
          goal: { x: 52125, z: 66340, yaw: 2.35, name: 'North Beach', exact: true },
          from: { cx: 52125, cz: 66340, yaw: 0.3, tilt: 0.8, span: 680 },
          playable: () => true,
        })
        await new Promise((r) => setTimeout(r, 15))
        fakeNow += 250
        stepFrame()
        fakeNow += 500
        h.emitCanvasClickPress({ end: endMode })
        await arriveP
      } finally {
        performance.now = realNow
      }

      assert.equal(controls.locked, true, `flight hurry (${endMode}) captured pointer`)
      assert.equal(shots, 0, `flight hurry (${endMode}) must NOT fire weapon`)

      await new Promise((r) => setTimeout(r, 5))
      h.emitCanvasClickPress({ end: 'normal' })
      assert.equal(shots, 1, `next click after flight hurry (${endMode}) must fire normally`)
    } finally {
      await new Promise((r) => setTimeout(r, 0))
      h.restore()
    }
  }

  // Play here followed by a hurry click during dive + fast travel hurry click
  {
    const h = createHarness({ lockMode: 'grant' })
    try {
      const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: false })
      let shots = 0
      controls.push({ name: 'moving' })
      controls.push({ name: 'fighting', pointerDown: () => { shots++; return true }, pointerUp: () => true, use: () => { shots++; return true } })
      hud(controls)
      const { entry, stepFrame } = makeArrivalEntry(h, controls)

      const realNow = performance.now
      let fakeNow = realNow.call(performance)
      performance.now = () => fakeNow
      try {
        void controls.requestLock?.()
        const enterP = entry.enter(
          { x: 52125, z: 66340, name: 'North Beach' },
          { cx: 52125, cz: 66340, yaw: 0.3, tilt: 0.8, span: 680, extrude: 1 },
        )
        await new Promise((r) => setTimeout(r, 15))
        fakeNow += 600
        stepFrame()
        h.emitCanvasClickPress({ end: 'normal' })
        await enterP
        assert.equal(shots, 0, 'Play here + hurry click must NOT fire weapon')
        await new Promise((r) => setTimeout(r, 5))
        h.emitCanvasClickPress({ end: 'normal' })
        assert.equal(shots, 1, 'next click after Play here hurry fires normally')

        // Fast travel during play followed by hurry click
        const visitP = entry.visit(52200, 66400, 'Coit Tower', { cx: 52200, cz: 66400, yaw: 0.3, tilt: 0.8, span: 680, extrude: 1 })
        await new Promise((r) => setTimeout(r, 15))
        fakeNow += 250
        stepFrame()
        fakeNow += 500
        h.emitCanvasClickPress({ end: 'normal' })
        await visitP
        assert.equal(shots, 1, 'fast travel hurry click must NOT fire weapon')
        await new Promise((r) => setTimeout(r, 5))
        h.emitCanvasClickPress({ end: 'normal' })
        assert.equal(shots, 2, 'next click after fast travel hurry fires normally')
      } finally {
        performance.now = realNow
      }
    } finally {
      await new Promise((r) => setTimeout(r, 0))
      h.restore()
    }
  }
})

test('blocker 2: retired look cue runs zero DOM queries or matchMedia calls on mouse moves and mutations', async () => {
  const h = createHarness({ lockMode: 'grant' })
  try {
    const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: false })
    controls.push({ name: 'moving' })
    hud(controls)
    h.canvas.click()
    await Promise.resolve()
    h.emitWin('mousemove', { movementX: 10, movementY: 0 })
    controls.turn()
    assert.equal(h.lookCueEl(), null, 'cue retired after first look')

    let qsaCalls = 0
    let mmCalls = 0
    const origQsa = document.querySelectorAll
    const origMm = globalThis.matchMedia
    document.querySelectorAll = ((sel: string) => { qsaCalls++; return origQsa.call(document, sel) }) as typeof document.querySelectorAll
    globalThis.matchMedia = ((q: string) => { mmCalls++; return origMm(q) }) as typeof matchMedia
    try {
      for (let i = 0; i < 500; i++) h.emitWin('mousemove', { movementX: 3, movementY: 1 })
      const [dx] = controls.turn()
      assert.ok(dx > 0, 'mouse look still works')
      h.docEl.classList.add('arrived')
      h.docEl.classList.remove('arrived')
      const pop = h.hsm.pushModal({ id: 'probe', kind: 'overlay', releasesPointerLock: false })
      pop()
      assert.equal(qsaCalls, 0, `expected 0 querySelectorAll calls after cue retirement, got ${qsaCalls}`)
      assert.equal(mmCalls, 0, `expected 0 matchMedia calls after cue retirement, got ${mmCalls}`)
    } finally {
      document.querySelectorAll = origQsa
      globalThis.matchMedia = origMm
    }
  } finally {
    await new Promise((r) => setTimeout(r, 0))
    h.restore()
  }
})

test('blocker 3 & item 4: touch-first hybrid device with attached mouse keeps mouse look working, and cancelled Play here dive releases pointer lock', async () => {
  // Hybrid device: primary pointer coarse, but TOUCH_ONLY (`phone`) is false because a mouse is attached
  {
    const h = createHarness({ coarse: true, lockMode: 'grant' })
    try {
      const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: false })
      controls.push({ name: 'moving' })
      hud(controls)
      assert.ok(h.lookCueEl(), 'hybrid device with mouse shows cue until first look')
      assert.equal(await controls.requestLock?.(), true, 'hybrid device with mouse captures pointer')
      assert.equal(controls.locked, true)
      assert.equal(h.lookCueEl(), null)

      // Switching to touch hides cue and prevents capture
      h.releaseByEsc()
      assert.ok(h.lookCueEl(), 'Esc release re-shows cue on mouse')
      h.emitWin('pointerdown', { pointerType: 'touch', button: 0 })
      assert.equal(controls.device, 'touch')
      assert.equal(h.lookCueEl(), null, 'touch input hides cue immediately on hybrid device')
      assert.equal(await controls.requestLock?.(), false, 'touch input does not capture pointer')
    } finally {
      await new Promise((r) => setTimeout(r, 0))
      h.restore()
    }
  }

  // Cancelled Play here dive releases pointer lock when landing view is restored
  {
    const h = createHarness({ lockMode: 'grant' })
    try {
      const controls = input(h.canvas as unknown as HTMLCanvasElement, { phone: false })
      controls.push({ name: 'moving' })
      hud(controls)
      const { entry } = makeArrivalEntry(h, controls)

      assert.equal(await controls.requestLock?.(), true)
      const enterP = entry.enter(
        { x: 52125, z: 66340, name: 'North Beach' },
        { cx: 52125, cz: 66340, yaw: 0.3, tilt: 0.8, span: 680, extrude: 1 },
      )
      await new Promise((r) => setTimeout(r, 15))
      entry.cancelDive()
      await enterP
      assert.equal(entry.state, 'idle')
      assert.equal(controls.locked, false, 'cancelled Play here dive must release pointer lock on landing view')
    } finally {
      await new Promise((r) => setTimeout(r, 0))
      h.restore()
    }
  }
})

test('items 3, 5, 6, 9: CSS layout contract for coarse hybrid devices, time-stop pill, hood toast, and cue legibility', () => {
  const root = join(import.meta.dirname, '..')
  const indexHtml = readFileSync(join(root, 'page/index.html'), 'utf8')
  const minimapCss = readFileSync(join(root, 'page/minimap/minimap.css'), 'utf8')
  assert.doesNotMatch(indexHtml, /@media\s*\(pointer:\s*coarse\)\s*\{\s*#notices\s*\[data-look-cue\]/, 'no coarse-pointer hide rule on [data-look-cue]')
  assert.match(indexHtml, /html:has\([^\n]*\.time-stop-pill:not\(\[hidden\]\)[^\n]*\)\s*#notices\s*\{/, '#notices moves down while time-stop-pill is shown')
  assert.match(indexHtml, /html:has\([^\n]*#hood-toast\.on[^\n]*\)\s*#notices\s*\{/, '#notices moves down while #hood-toast.on is shown')
  assert.doesNotMatch(minimapCss, /#notices\s*\[data-look-cue\][^}]*#hood-toast\s*\{\s*visibility:\s*hidden/, 'look cue must not permanently hide #hood-toast')
  assert.match(indexHtml, /#notices\s*\[data-look-cue\][^}]*font:\s*700\s*13\.5px/, 'look cue uses larger 13.5px desktop legend')
})
