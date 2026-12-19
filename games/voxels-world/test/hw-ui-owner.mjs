// The SF page's hw-ui owner (#1736): it mounts the hardware UI behind the loader as a warm-up provider, and a device
// lost while that mount prewarms never publishes it. The renderer itself is engine/test/hw-ui-gpu.mjs's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('the SF page mounts hw-ui behind the loader as a warm-up provider and prewarms it (#1736)', () => {
  const ownerSrc = readFileSync(new URL('../places/sf/main/hw-ui-owner.ts', import.meta.url), 'utf8')
  assert.match(ownerSrc, /registerWarmupProvider\(\{[\s\S]{0,80}id: 'hw-ui'/, 'hw-ui-owner registers a hw-ui warm-up provider')
  assert.match(ownerSrc, /prewarm: !isLoaderDismissed\(curDev\)/, 'the page prewarms hw-ui only behind the loader')
  const wiringSrc = readFileSync(new URL('../places/sf/main/graphics-wiring.ts', import.meta.url), 'utf8')
  assert.match(wiringSrc, /onReleaseScreenTargets[\s\S]{0,300}hwUi\?\.releaseScreenTargets\?\.\(\)/, 'onReleaseScreenTargets releases hw-ui screen surfaces before rotation drain (#2114)')
})

test('a device lost while hw-ui prewarms never publishes its mount, and the replacement device mounts (#1736)', async () => {
  const { createHwUiOwner } = await import('../places/sf/main/hw-ui-owner.ts')
  const stubs = {
    location: { search: '' },
    localStorage: { getItem: () => null },
    document: { documentElement: { getAttribute: () => null } },
    matchMedia: undefined,
  }
  const saved = Object.fromEntries(Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, v] of Object.entries(stubs)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  try {
    const pending = []
    const mount = () => new Promise((resolve) => pending.push(resolve))
    const made = (name) => { const m = { name, destroyed: false, destroy() { this.destroyed = true } }; return m }
    let lost = false
    const gpu = {
      device: { name: 'old' }, gpu: { format: 'bgra8unorm' }, gpuGeneration: 0, hwUi: null,
      deviceLoss: { isLost: () => lost }, graphics: { activeTier: 'med' },
      pipelines: { registerWarmupProvider: () => () => {} },
    }
    const ctx = { services: { env: { canvas: {} }, gpu } }
    const { mountHwUiIfWanted } = createHwUiOwner({ mount })
    mountHwUiIfWanted(ctx)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(pending.length, 1, 'the first device mounts')
    // Recovery: the device is lost, the generation moves on and `hwUi` is cleared, while the old prewarm is still going.
    lost = true
    gpu.gpuGeneration++
    gpu.hwUi = null
    const stale = made('old')
    pending[0](stale) // (its prewarm rejected; the mount caught that and resolved anyway)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(gpu.hwUi, null, "the lost device's mount is not published")
    assert.equal(stale.destroyed, true, 'and is destroyed')
    // The replacement device comes up and asks again.
    lost = false
    gpu.device = { name: 'new' }
    mountHwUiIfWanted(ctx)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(pending.length, 2, 'the replacement device mounts')
    const fresh = made('new')
    pending[1](fresh)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(gpu.hwUi, fresh, "the replacement device's mount is published")
  } finally {
    for (const [k, d] of Object.entries(saved)) {
      if (d) Object.defineProperty(globalThis, k, d)
      else delete globalThis[k]
    }
  }
})

