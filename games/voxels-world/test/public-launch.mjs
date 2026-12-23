// Public runtime policy and recovery. No renderer or GPU is required.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { decodePng } from '../../../engine/sf/corridor-shots.mjs'

const browser = new EventTarget()
globalThis.addEventListener = browser.addEventListener.bind(browser)
globalThis.location = new URL('https://voxels.world/?lobbies=1&master=https://example.test&lobby=example')
globalThis.window = globalThis
Object.defineProperty(globalThis, 'localStorage', {
  get() { throw new DOMException('Storage access blocked', 'SecurityError') },
})
Object.defineProperty(globalThis, 'sessionStorage', {
  get() { throw new Error('The public game must not look for a lobby ticket') },
})

class Element extends EventTarget {
  children = []
  style = { setProperty() {} }
  append(...children) { this.children.push(...children) }
  setAttribute() {}
  showModal() { this.open = true }
  querySelector() { return this.children.find((child) => child.type === 'button') ?? null }
  focus() { this.focused = true }
}

const body = new Element()
const root = { dataset: { publicRelease: '' }, classList: { remove() {} } }
let pointerReleases = 0
globalThis.document = Object.assign(new EventTarget(), {
  body, documentElement: root, pointerLockElement: body,
  getElementById: (id) => id === 'realm' ? { textContent: '{"name":"San Francisco","rules":{"lobbies":"preview"}}' } : null,
  createElement: () => new Element(),
  querySelector: () => null,
  exitPointerLock() { this.pointerLockElement = null; pointerReleases++ },
})

const { boardsHere, planesHere } = await import('../../../engine/page/boards-gate.ts')
const { MASTER, RULES, realmQuery } = await import('../../../engine/page/local.ts')
const { FINE_ASKED } = await import('../../../engine/page/march/config.ts')
const { resolveLobbyJoin, sfBrickmapMode } = await import('../places/sf/main/boot.ts')
const { attachDeviceLoss } = await import('../places/sf/main/fail-card.ts')
const { initRacingBoot } = await import('../places/sf/main/racing-boot.ts')
const { firstView } = await import('../../../engine/page/first.ts')
const { making } = await import('../../../engine/page/making.ts')
const { save } = await import('../../../engine/page/save.ts')
const { openGpu, WebGpuUnavailable } = await import('../../../engine/probe/gpu.ts')

test('public launch ignores lobby links and race keys while keeping driving audio and tyre effects', async () => {
  assert.equal(RULES.lobbies, false)
  assert.equal(MASTER, null)
  const lobby = await resolveLobbyJoin({ query: location.searchParams })
  assert.equal(lobby.ticket, null)
  assert.equal(lobby.joined, null)
  assert.equal(lobby.agreed('join'), false)

  const features = []
  const racing = await initRacingBoot({
    features: { start(id) { features.push(id) } },
    controls: { always(key) { assert.fail(`Unexpected racing key ${key}`) } },
  })
  assert.deepEqual(features, ['tireRubber', 'racingMix'])
  assert.deepEqual(racing, { racing: null, raceTuner: null, ensureRacing: null })
})

test('public links keep SF and generated town on paged storage and ignore brickmap/fine overrides', () => {
  assert.equal(FINE_ASKED, 0)
  assert.equal(sfBrickmapMode(new URLSearchParams(), true, 0), 'paged')
  assert.equal(sfBrickmapMode(new URLSearchParams(), false, 0), 'paged')
  for (const brickmap of ['legacy', 'off', '0', 'live', 'paged']) {
    assert.equal(sfBrickmapMode(new URLSearchParams({ brickmap }), true, 0), 'paged')
    assert.equal(sfBrickmapMode(new URLSearchParams({ brickmap }), false, 0), 'paged')
  }
  for (const fine of [1, 2]) {
    assert.equal(sfBrickmapMode(new URLSearchParams(), true, fine), 'paged')
    assert.equal(sfBrickmapMode(new URLSearchParams(), false, fine), 'paged')
  }
})

test('public rooftop board overrides leave the Easter egg planes active', () => {
  for (const value of ['1', 'edit', '0']) {
    const query = new URLSearchParams({ boards: value })
    assert.equal(boardsHere(query), false)
    assert.equal(planesHere(query), true)
  }
})

test('public shared-world links keep the solo realm and never start director polling', () => {
  const original = location.search
  const fetch = globalThis.fetch
  const setInterval = globalThis.setInterval
  let requests = 0
  let polling = 0
  try {
    globalThis.fetch = async () => { requests++; return { ok: false } }
    globalThis.setInterval = () => { polling++; return 0 }
    for (const key of ['shared', 'realm']) {
      location.search = `?${key}=fixture&hour=17&boards=edit`
      assert.equal(realmQuery().toString(), 'hour=17')
      making({ panel: () => new Element() })
    }
  } finally {
    location.search = original
    globalThis.fetch = fetch
    globalThis.setInterval = setInterval
  }
  assert.equal(requests, 0)
  assert.equal(polling, 0)
})

test('a blocked storage getter still allows progress for the visit', () => {
  assert.equal(save.state, 'this-visit')
  save.set('intro', { state: 'completed' })
  assert.deepEqual(save.get('intro'), { state: 'completed' })
  assert.equal(save.flush(), false)
})

test('first view delays the gameplay notice until the controls are visible', async () => {
  const originalDocument = globalThis.document
  const classes = new Set()
  globalThis.document = {
    documentElement: {
      dataset: {}, style: { setProperty() {} },
      classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
    },
    head: new Element(), body: new Element(),
    createElement() {
      const el = new Element()
      el.querySelector = (selector) => selector === '.first-radio' ? null : { getBoundingClientRect: () => ({ right: 0, bottom: 0 }) }
      return el
    },
    querySelectorAll: () => [],
  }
  globalThis.ResizeObserver = class { observe() {} }
  globalThis.focus = () => {}
  try {
    const first = firstView(true, { deferKit: new Promise(() => {}) })
    assert.ok(first.entered instanceof Promise)
    let visible = false
    const notice = Promise.all([Promise.resolve(), first.entered]).then(() => { visible = !classes.has('first') })
    await Promise.resolve()
    assert.equal(visible, false)
    assert.equal(classes.has('first'), true)
    first.engage()
    await notice
    assert.equal(visible, true)
  } finally {
    globalThis.document = originalDocument
    delete globalThis.ResizeObserver
    delete globalThis.focus
  }
})

test('an absent or unusable WebGPU adapter is reported as a compatibility problem', async () => {
  const setGpu = (value) => Object.defineProperty(navigator, 'gpu', { value, configurable: true })
  try {
    for (const gpu of [undefined, { async requestAdapter() { return null } }, { async requestAdapter() { throw new Error('adapter failed') } }]) {
      setGpu(gpu)
      await assert.rejects(openGpu, WebGpuUnavailable)
    }
  } finally {
    delete navigator.gpu
  }
})

test('loss while cached stops drawing and shows one reload card when the page returns', () => {
  let lose
  let modes = 0
  let silenced = 0
  let dismissed = 0
  let reloads = 0
  location.reload = () => { reloads++ }
  const notes = []
  const state = attachDeviceLoss({
    gpu: { onLost(each) { lose = each } }, report: { notes },
    over: { status() { assert.fail('Use the recovery dialog for the public game') } },
    controls: { push(options) { assert.equal(options.terminal, true); modes++ } },
    dismissArrivalCover() { dismissed++ },
    silenceAudio() { silenced++ },
  })
  browser.dispatchEvent(new Event('pagehide'))
  lose({ reason: 'destroyed', message: 'Device unavailable' })
  assert.equal(state.isLost(), true)
  assert.equal(body.children.length, 0)

  browser.dispatchEvent(new Event('pageshow'))
  browser.dispatchEvent(new Event('pageshow'))
  assert.equal(body.children.length, 1)
  assert.equal(silenced, 1)
  assert.equal(dismissed, 1)
  assert.equal(modes, 1)
  assert.equal(pointerReleases, 1)
  assert.deepEqual(notes, ['device lost: destroyed'])
  const [card] = body.children
  const button = card.children.flatMap((child) => child.children).find((child) => child.type === 'button')
  assert.equal(card.open, true)
  assert.equal(button.focused, true)
  button.dispatchEvent(new Event('click'))
  assert.equal(reloads, 1)
})

test('failed loader stops its reel and ignores late boot stages', async () => {
  const html = readFileSync(new URL('../../../engine/page/loading.html', import.meta.url), 'utf8')
  const program = /<script>([\s\S]*?)<\/script>/.exec(html)[1]
    .replace('/*postcards*/null', '{"wide":[{"file":"a.webp","size":[1200,630],"pan":[[0.5,0.5,1],[0.5,0.5,1]]},{"file":"b.webp","size":[1200,630],"pan":[[0.5,0.5,1],[0.5,0.5,1]]}]}')
  const tasks = new Map()
  const attrs = new Map()
  const classes = new Set()
  const el = {
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
    style: {}, dataset: {},
    setAttribute: (name, value) => attrs.set(name, value), removeAttribute: (name) => attrs.delete(name),
    addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [],
    children: [], append() {}, getAnimations: () => [], querySelector: () => el,
  }
  const removed = []
  const document = {
    ...el,
    documentElement: { ...el, hasAttribute: () => false, getAttribute: () => null },
    getElementById: () => el,
    createElement: (tag) => ({ tag, addEventListener() {}, setAttribute() {}, remove() { removed.push(tag) } }),
  }
  const ctx = {
    document, navigator: {}, location: { search: '' }, performance, URLSearchParams,
    innerWidth: 1200, innerHeight: 630, matchMedia: () => ({ matches: false }),
    Image: class { style = {}; animate() {} getAnimations() { return [] } remove() {} decode() { return Promise.resolve() } },
    addEventListener() {}, removeEventListener() {}, setInterval() {}, clearInterval() {},
    setTimeout(fn, delay) { tasks.set(delay, fn); return delay },
    clearTimeout(delay) { tasks.delete(delay) },
  }
  vm.runInNewContext(program, ctx)
  await new Promise(setImmediate)
  assert.equal(tasks.has(7000), true, 'the first card is up and the next is due')
  ctx.villageLoading.fail()
  assert.equal(tasks.has(7000), false)
  ctx.villageLoading.step('gpu')
  ctx.villageLoading.progress(1)
  ctx.villageLoading.done()
  assert.equal(classes.has('done'), false)
  assert.equal(tasks.has(7000), false)
  assert.equal(removed.includes('span'), true)
  assert.equal(attrs.get('aria-valuetext'), 'Could not open')
})

test('favicon edge contains no fully saturated sharpening speckles', () => {
  const { rgb } = decodePng(readFileSync(new URL('../../../services/deploy/icons/favicon.png', import.meta.url)))
  for (let at = 0; at < rgb.length; at += 3) {
    const [r, g, b] = rgb.subarray(at, at + 3)
    assert.ok(Math.max(r, g, b) < 255 || Math.min(r, g, b) > 8, `pixel ${at / 3} is clipped to a saturated color`)
  }
})
