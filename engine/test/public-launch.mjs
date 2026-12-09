// Public runtime policy and recovery. No renderer or GPU is required.
import assert from 'node:assert/strict'
import test from 'node:test'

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
globalThis.document = {
  body, documentElement: root,
  getElementById: (id) => id === 'realm' ? { textContent: '{"name":"San Francisco","rules":{"lobbies":"preview"}}' } : null,
  createElement: () => new Element(),
  querySelector: () => null,
  exitPointerLock() { pointerReleases++ },
}

const { boardsHere, planesHere } = await import('../page/boards-gate.ts')
const { MASTER, RULES } = await import('../page/local.ts')
const { resolveLobbyJoin } = await import('../page/main/boot.ts')
const { attachDeviceLoss } = await import('../page/main/fail-card.ts')
const { initRacingBoot } = await import('../page/main/racing-boot.ts')
const { save } = await import('../page/save.ts')
const { openGpu, WebGpuUnavailable } = await import('../probe/gpu.ts')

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

test('public rooftop board overrides leave the Easter egg planes active', () => {
  for (const value of ['1', 'edit', '0']) {
    const query = new URLSearchParams({ boards: value })
    assert.equal(boardsHere(query), false)
    assert.equal(planesHere(query), true)
  }
})

test('a blocked storage getter still allows progress for the visit', () => {
  assert.equal(save.state, 'this-visit')
  save.set('intro', { state: 'completed' })
  assert.deepEqual(save.get('intro'), { state: 'completed' })
  assert.equal(save.flush(), false)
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
