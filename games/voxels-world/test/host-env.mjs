// Issue #334 item 1: multiplayer host (`world.mjs`) and on-foot `shadow` worker set sea/rain via `bodies_set_env`.
// Verifies that a wood body dropped into the Bay floats in a shared world (at startup and after a core hot swap),
// and that `world.mjs` / `serve.mjs` / `main.ts` propagate `env` to the host core and `shadow` worker.
//
//   node games/voxels-world/test/host-env.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

const corePath = fileURLToPath(new URL('../../../engine/page/core.wasm', import.meta.url))
const worldUrl = new URL('../../../engine/world.mjs', import.meta.url)

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function spawnWorld() {
  return new Worker(worldUrl, { workerData: { core: corePath } })
}

/** Extracts the last body Y position from a core `state` word stream (record tag 5). */
function lastBodyY(state) {
  if (!state || !state.length) return null
  const u32 = new Uint32Array(state.buffer, state.byteOffset, state.length)
  const f32 = new Float32Array(state.buffer, state.byteOffset, state.length)
  let y = null
  for (let i = 0; i < u32.length;) {
    const tag = u32[i], len = u32[i + 1]
    if (tag === 5 && len >= 4) y = f32[i + 4]
    i += 2 + len
  }
  return y
}

const w = spawnWorld()
const pending = new Map()
let nextId = 1
let latestY = null
let readyResolve
const ready = new Promise((r) => { readyResolve = r })

w.on('message', (m) => {
  if (m.ready === true) readyResolve()
  if (m.id !== undefined && pending.has(m.id)) {
    const fn = pending.get(m.id)
    pending.delete(m.id)
    fn(m)
  }
  if (m.state) {
    const y = lastBodyY(m.state)
    if (y !== null) latestY = y
  }
})

const ask = (msg) => new Promise((resolve) => {
  const id = nextId++
  pending.set(id, resolve)
  w.postMessage({ ...msg, id })
})

try {
  await ready

  // 1. Drop a wooden ball (kind 10) into deep Bay water at (-10000, 5, 0) where ground_at == -253.
  // Without bodies_set_env(1, 0, ...), it sinks past y = -100 in 1.5s; with sea_level = 0, wood floats near y = 0.
  latestY = null
  await ask({ ask: { by: 'test', ball: { from: [-10000, 5, 0], speed: [0, -5, 0], radius: 2, kind: 10 } } })
  await wait(1600)
  check(
    latestY !== null && latestY > -10 && latestY < 10,
    `wood body dropped into the Bay floats near sea level at startup (y = ${latestY === null ? 'none' : latestY.toFixed(2)})`,
  )

  // 2. Weather update via `called` (rain) and core hot swap must preserve sea_level and rain on the new core.
  w.postMessage({ called: { name: 'Bay', about: '', hour: 12, rain: 0.8, director: false } })
  const swapReady = await ask({ swap: corePath })
  check(!swapReady.ready?.error, `core hot swap instantiated cleanly (${swapReady.ready?.error || 'ok'})`)
  const swapped = await ask({ swapped: true })
  check(!swapped.swapped?.error, `core hot swap completed cleanly (${swapped.swapped?.error || 'ok'})`)

  latestY = null
  await ask({ ask: { by: 'test', ball: { from: [-10000, 5, 0], speed: [0, -5, 0], radius: 2, kind: 10 } } })
  await wait(1600)
  check(
    latestY !== null && latestY > -10 && latestY < 10,
    `wood body dropped into the Bay still floats after core hot swap (y = ${latestY === null ? 'none' : latestY.toFixed(2)})`,
  )

  // 3. Static check: main/physics-bridge.ts sends `env` to `shadow` worker as well as `mover`.
  const physicsBridgeSrc = readFileSync(fileURLToPath(new URL('../places/sf/main/physics-bridge.ts', import.meta.url)), 'utf8')
  check(
    /shadow\?\.postMessage\(msg\)|shadow\.postMessage\(\{\s*env:/.test(physicsBridgeSrc),
    'games/voxels-world/places/sf/main/physics-bridge.ts sends env to the on-foot shadow worker',
  )
} finally {
  await w.terminate()
}

if (failures.length) {
  console.error(`\nhost-env FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\nhost-env: all checks passed')
