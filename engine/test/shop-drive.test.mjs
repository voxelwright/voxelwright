// Synthetic watcher snapshots exercise the judge. Only shop-drive.mjs runs the actual comparison.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDestination, judge, publish, readDrive, route, summarize, watchBuild } from './shop-drive.mjs'

const release = 'a'.repeat(64)
const point = m => ({ x: route.x + route.ux * m, z: route.z + route.uz * m })
const catalog = new Map([['a', { ...point(60), m: 60, c: 'coffee' }], ['b', { ...point(75), m: 75, c: 'florist' }]])
function capture(enabled, evict = () => -56, shops = catalog) {
  const frames = []
  const live = new Map()
  let loads = 0, unloads = 0
  for (let i = 0; i <= route.length * 2; i++) {
    const p = point(i / 2), at = 100 + i * 50
    const visible = [], active = [], queued = [], events = [], shells = []
    for (const [id, shop] of shops) {
      const ahead = shop.m - i / 2, eviction = evict(id)
      if (ahead >= 0 && ahead <= 46) visible.push(id)
      if (!enabled) continue
      const store = { id, tier: 'bay', category: shop.c, distanceM: Math.abs(ahead) }
      if (ahead === 41) queued.push(store)
      if (ahead <= 40 && ahead > eviction) active.push(store)
      if (ahead === 40) {
        loads++
        const x = Math.round(shop.x * 10), z = Math.round(shop.z * 10)
        live.set(id, { group: loads, bytes: 200, box: [x - 10, 200, z - 10, x + 10, 230, z + 10] })
        shells.push(live.get(id))
        events.push({ id, tier: 'bay', action: 'load', editBytes: 200 })
      }
      if (ahead === eviction) {
        unloads++
        live.delete(id)
        events.push({ id, tier: 'bay', action: 'unload', editBytes: 0 })
      }
    }
    frames.push({ ...p, at, drawn: i + 1, kmh: 36, eyeX: p.x, eyeZ: p.z, shells,
      live: [...live.values()], doors: active.map(({ id }) => ({ id, ...shops.get(id) })),
      preset: 'med', scale: 0.7, pinned: false,
      poolBytes: 100000 + i, editBytes: live.size * 200, uploadBytes: 1000 + i * 100,
      crashed: 0, refused: 0, full: 0, failed: 0,
      stats: { enabled, frame: i + 1, timeMs: at - 10, gapMs: 50, visible, active, queued, events,
        bays: active.length, rooms: 0, loads, upgrades: 0, unloads, edits: loads, editBytes: loads * 200 } })
  }
  return { enabled, seed: route.seed, commit: '123456789abc', sfRelease: release, errors: [], peers: [], worstSamplerMs: 1, error: null, frames,
    device: { vendor: 'test', architecture: 'test', width: 1920, height: 1080, dpr: 1, tier: 'desktop', preset: 'med', target: 60 } }
}
const pair = () => [capture(false), capture(true)]

test('two real edits, concurrent visible bays and evictions, with a matched control', () => {
  const runs = pair()
  assert.deepEqual(judge(runs, catalog, release), [])
  const { summary } = runs[1]
  assert.equal(summary.peakBays, 2)
  assert.equal(summary.peakQueued, 1)
  assert.deepEqual(summary.actions, { load: 2, upgrade: 0, recover: 0, unload: 2 })
  assert.deepEqual(summary.peak, { poolBytes: 100310, editBytes: 400, uploadDelta: 100 })
  assert.equal(summary.uploadedBytes, 31000)
  assert.equal(summary.intervals, 310)
})

test('a manager tick can repeat without double-counting a load or hiding a watcher stall', () => {
  const runs = pair(), frames = runs[1].frames
  frames.splice(41, 0, { ...frames[40], shells: [] })
  for (const f of frames.slice(41)) { f.at += 150; f.drawn++ }
  assert.deepEqual(judge(runs, catalog, release), [])
  for (const f of frames.slice(41)) f.at++
  assert.deepEqual(judge(runs, catalog, release), ['on: 1 watcher gaps over 150 ms'])
  const summary = summarize(frames)
  assert.equal(summary.actions.load, 2)
  assert.deepEqual(summary.stalls, [{ at: frames[41].at, gapMs: 151, drawn: frames[41].drawn }])
})

test('two bays together for one tick do not count if they vanish before passing', () => {
  assert.match(judge([capture(false), capture(true, () => 24.5)], catalog, release).join(' '), /two visible/)
})

const four = new Map([...catalog, ['c', { ...point(110), m: 110, c: 'coffee' }], ['d', { ...point(125), m: 125, c: 'florist' }]])

test('survivors of unrelated pairs cannot count as one pair', () => {
  const off = capture(false, undefined, four)
  const on = capture(true, id => id === 'b' || id === 'd' ? 15.5 : -56, four)
  assert.match(judge([off, on], four, release).join(' '), /two visible/)
})

test('the control must cover both members of a single completed pair', () => {
  const off = capture(false, undefined, four), on = capture(true, undefined, four)
  for (const f of off.frames) f.stats.visible = f.stats.visible.filter(id => id === 'a' || id === 'd')
  assert.match(judge([off, on], four, release).join(' '), /matching pair/)
})

test('the first bay can retire after passing while its partner remains ahead', () => {
  assert.deepEqual(judge([capture(false), capture(true, () => -2)], catalog, release), [])
})

test('a hidden shell loss on the passing frame cannot be repaired retroactively', () => {
  const runs = pair()
  const f = runs[1].frames[120]
  assert.deepEqual(f.stats.events, [])
  f.live = f.live.slice(1)
  assert.match(judge(runs, catalog, release).join(' '), /Live shells/)
})

test('eviction after the catalog point but before the fitted door breaks the pair', () => {
  for (const eviction of [-2, -10]) {
    const runs = [capture(false), capture(true, () => eviction)]
    const frames = runs[1].frames
    const fit = point(68)
    for (const f of frames) for (const door of f.doors) if (door.id === 'a') Object.assign(door, fit)
    const x = Math.round(fit.x * 10), z = Math.round(fit.z * 10)
    frames[40].shells[0].box = [x - 10, 200, z - 10, x + 10, 230, z + 10]
    const failures = judge(runs, catalog, release)
    if (eviction === -2) assert.match(failures.join(' '), /two visible/)
    else assert.deepEqual(failures, [])
  }
})

test('the renderer deadline includes the final GPU error read', async () => {
  let reads = 0
  const page = { evaluate: async () => ++reads === 1 ? {} : new Promise(() => {}) }
  await assert.rejects(readDrive(page, 10), /stopped responding/)
  assert.equal(reads, 2)
})

test('a recessed fitted door and a changing automatic render scale are valid', () => {
  const runs = pair()
  const frames = runs[1].frames
  for (const frame of frames) {
    if (frame.drawn > 50) frame.scale = 0.6
    for (const door of frame.doors) if (door.id === 'a') door.x += 8
  }
  const { box } = frames[40].shells[0]
  box[0] += 80
  box[3] += 80
  assert.deepEqual(judge(runs, catalog, release), [])
})

for (const [name, change, why] of [
  ['253d12626 has no manager telemetry', (_, on) => { on.frames[0].stats = null }, /shopStats/],
  ['chase does not see any shops', off => { for (const f of off.frames) f.stats.visible = [] }, /coverage/],
  ['3b074f4e7 loads a room 45 m away', (_, on) => {
    const s = on.frames[40].stats
    s.active[0].tier = s.events[0].tier = 'room'
    s.active[0].distanceM = 45
    s.rooms = 1
  }, /Room streamed/],
  ['manager marks without real data', (_, on) => { on.frames[40].shells = [] }, /world edit/],
  ['unrelated edit with the right size', (_, on) => { on.frames[40].shells[0].box = [0, 0, 0, 5, 5, 5] }, /world edit/],
  ['incorrect byte count', (_, on) => { on.frames[40].shells[0].bytes++ }, /world edit/],
  ['missing live audit between events', (_, on) => { on.frames[121].live = null }, /audit/],
  ['missing upload counter', off => { delete off.frames[33].uploadBytes }, /world counters/],
  ['missed manager event', (_, on) => { on.frames[40].stats.events = [] }, /Unreported/],
  ['counter diverged', (_, on) => { on.frames[65].stats.loads++ }, /Inconsistent/],
  ['no simultaneous visible bays', (_, on) => { for (const f of on.frames) f.stats.visible = f.stats.visible.slice(0, 1) }, /two visible/],
  ['no evictions', (_, on) => { for (const f of on.frames.slice(232)) {
    const prev = on.frames[231]
    Object.assign(f, { live: prev.live, doors: prev.doors })
    Object.assign(f.stats, { active: prev.stats.active, bays: 2, unloads: 0, events: [] })
  } }, /evictions/],
  ['stationary car', off => { for (const f of off.frames) Object.assign(f, point(0)) }, /traversal/],
  ['camera stayed at start', off => { for (const f of off.frames) f.eyeX = route.x }, /camera/],
  ['teleport', off => { Object.assign(off.frames[31], point(21)) }, /jumped/],
  ['skipped watcher', off => { off.frames.splice(15, 1) }, /watcher/],
  ['other SF data with the same code', off => { off.sfRelease = 'b'.repeat(64) }, /release/],
  ['both sessions newer than the report', (off, on) => { off.sfRelease = on.sfRelease = 'b'.repeat(64) }, /release/],
  ['missing SF pin', (_, on) => { delete on.sfRelease }, /release/],
  ['different seed', off => { off.seed++ }, /seed/],
  ['preset changed mid-drive', (_, on) => { on.frames[30].preset = 'min' }, /preset/],
  ['pinned resolution', (_, on) => { on.frames[30].pinned = true }, /scale/],
  ['different driving pace', off => { for (const f of off.frames) f.at *= 2 }, /pace/],
  ['eviction mark without actual retirement', (_, on) => { on.frames[232].live = on.frames[231].live }, /eviction/],
  ['eviction of the wrong shell', (_, on) => { on.frames[232].live = [on.frames[231].live[0]] }, /live shell/],
  ['different preset', off => { off.device.preset = 'high' }, /Mismatched/],
  ['switch ignored', off => { off.frames[7].stats.enabled = true }, /switch/],
  ['page or GPU failure', off => { off.errors.push({ at: 900, message: 'device lost' }) }, /errors/],
  ['terrain failure', (_, on) => { on.frames[10].crashed++ }, /World/],
  ['contended session', off => { off.peers.push(1) }, /contention/],
  ['timed out', (_, on) => { on.error = 'Drive timed out' }, /timed out/],
]) {
  test('rejects ' + name, () => {
    const runs = pair()
    change(...runs)
    assert.match(judge(runs, catalog, release).join(' '), why)
  })
}

test('a rebuild under the same commit and release invalidates the pair', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shop-drive-build-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const page = join(dir, 'index.html')
  writeFileSync(page, 'same pin and commit')
  const unchanged = watchBuild(page)
  unchanged()
  renameSync(page, page + '.old')
  writeFileSync(page, 'same pin and commit')
  assert.throws(unchanged, /build changed/)
})

test('publishes complete evidence once and preserves it on collision or serialization failure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shop-drive-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'result.json')
  publish(file, { seed: 1 })
  assert.throws(() => publish(file, { seed: 2 }), err => {
    assert.equal(err.code, 'EEXIST')
    assert.deepEqual(JSON.parse(readFileSync(err.saved)), { seed: 2 })
    assert.ok(err.message.includes(err.saved))
    return true
  })
  assert.throws(() => publish(join(dir, 'broken.json'), { bad: 1n }), TypeError)
  assert.equal(readdirSync(dir).length, 2)
  assert.deepEqual(JSON.parse(readFileSync(file)), { seed: 1 })
})

test('reports stay outside the rebuildable tree, including through aliases', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shop-drive-path-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const build = mkdtempSync(join(dir, 'sf-')), alias = join(dir, 'alias')
  symlinkSync(build, alias, 'dir')
  for (const root of [build, alias]) {
    assert.throws(() => checkDestination(build, join(root, 'new', 'drive.json')), /outside/)
  }
  assert.deepEqual(readdirSync(build), [])
  checkDestination(build, join(build + '-proof', 'drive.json'))
})
