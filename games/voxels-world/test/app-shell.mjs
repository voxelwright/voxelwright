// The app shell (#1367, page/app-shell.ts) in plain Node, no browser or GPU:
//   - the route table (`/`, `/studio`, `/studio/podium`, `/studio/audio`, `/studio/finish`, `/studio/ui-kit`), trailing
//     slashes and `/index.html`, and that `/studio/bootstrap` (the dev server's Studio bridge) is not a route;
//   - a cold visit to a Studio route asks for no SF world pack;
//   - the delta plan, and that a transition fetches the light packs while the outgoing mode runs, frees its heavy packs
//     before the incoming heavy ones load, so the SF world and the Podium are never held at once;
//   - `history.pushState()` only once the new mode is mounted; Back and Forward (`popstate`) run the same transition
//     and push nothing; a cancelled `popstate` transition puts the old path back with `replaceState`;
//   - Cancel before the outgoing mode is unmounted leaves it running; after, the shell remounts it; a failure does the
//     same, and if the way back fails too the page loads the old route;
//   - a pack or mount that resolves after Cancel or a newer navigation mounts nothing; a newer navigation wins;
//   - five Game → Studio → Podium → Game round trips (with Back, Forward and a Cancel) leave no tracked GPU resource,
//     frame callback, listener or second rAF loop behind, and never mount two modes at once;
//   - the transition strip: chevrons, the segmented bar and the amber percentage, a Cancel key with a carved ESC on
//     desktop and none on touch, the pack telemetry only with Debug on, and Esc caught before the page's own handlers;
//   - the settings console's Studio key is handed to the shell only when the shell can mount the Studio Hub;
//   - leaving the game closes Settings, the world map, the phone, modal dialogs and popovers (not the failure card), so
//     Back lands in play;
//   - while the game is away no `keydown` reaches its listeners, in either phase (page/key-gate.ts), while the
//     stand-in's P and the strip's Esc still work;
//   - `?appshell=slow` is found beside `?appshell=1`, and main.ts is wired to all three.
//
//   node test/app-shell.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createGameBoot } from '../../../engine/page/app-shell-boot.ts'
import { createKeyGate } from '../../../engine/page/key-gate.ts'
import {
  appShellAsked, appShellSlow, closeGameOverlays, createPackLoader, gamePageMode, installAppShell, coldBootPacks, slowLoader, connectSettings, createAppShell, createGpuLedger, createTransitionStrip, MODE_PACKS, normalisePath,
  PACKS, planDelta, routeForPath, SHELL_ROUTES, SHELL_STRIP_CSS, shellTelemetryOn, stripMarkup, stripView, studioStandInMode,
} from '../../../engine/page/app-shell.ts'
import { STRIP_PARTS, STRIP_SEGMENTS } from '../../../engine/page/load-strip.ts'
import { createStudioModes, createTransitionVisuals, mapZoomState } from '../../../engine/page/studio-modes.ts'
import { navigateSettings, setSettingsNavigator, STUDIO_ROUTE, studioReachable } from '../../../engine/page/settings-console.ts'

const failures = []
const check = async (what, fn) => {
  try {
    await fn()
    console.log(`  ok   ${what}`)
  } catch (err) {
    console.log(`  FAIL ${what}: ${err instanceof Error ? err.stack : String(err)}`)
    failures.push(what)
  }
}
const tick = () => new Promise((r) => setImmediate(r))
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await tick() }

function events() {
  const ls = new Map()
  return {
    addEventListener: (t, f, o) => { const cap = o === true || o?.capture === true; if (!ls.has(t)) ls.set(t, []); ls.get(t).push({ f, cap }) },
    removeEventListener: (t, f, o) => {
      const cap = o === true || o?.capture === true
      const l = ls.get(t) ?? []
      const i = l.findIndex((x) => x.f === f && x.cap === cap)
      if (i >= 0) l.splice(i, 1)
    },
    fire: (t, e = {}) => { for (const { f } of [...(ls.get(t) ?? [])]) f(e) },
    count: (t) => (t ? (ls.get(t) ?? []).length : [...ls.values()].reduce((n, l) => n + l.length, 0)),
  }
}

/** A browser's history and location: push, replace, and back/forward that fire `popstate` on the next tick. */
function browser(path = '/') {
  const win = events()
  const stack = [{ url: path, state: null }]
  let index = 0
  const log = []
  const parse = (url) => new URL(url, 'https://voxels.test')
  const location = {
    get pathname() { return parse(stack[index].url).pathname },
    get search() { return parse(stack[index].url).search },
    assigned: [],
    assign(url) { this.assigned.push(url) },
  }
  const history = {
    pushState(state, _u, url) { stack.splice(index + 1); stack.push({ url, state }); index++; log.push(['push', url]) },
    replaceState(state, _u, url) { stack[index] = { url, state }; log.push(['replace', url]) },
  }
  const go = (d) => { index += d; setImmediate(() => win.fire('popstate', { state: stack[index].state })) }
  return { win, history, location, log, stack, back: () => go(-1), forward: () => go(1), index: () => index }
}

/** A pack loader whose loads can be held, failed, or left to finish; it counts what it holds. */
function loader() {
  const held = new Set()
  const log = []
  const gates = new Map()
  let fail = new Set()
  let peakWorldWithPodium = false
  return {
    held, log, gates,
    failNext(pack) { fail.add(pack) },
    hold(pack) { let open; const p = new Promise((r) => { open = r }); gates.set(pack, { p, open }); return () => open() },
    peak: () => peakWorldWithPodium,
    async load(pack, { progress }) {
      log.push(['load', pack])
      progress(0.5)
      const gate = gates.get(pack)
      if (gate) { gates.delete(pack); await gate.p }
      if (fail.has(pack)) { fail.delete(pack); throw new Error(`could not fetch ${pack}`) }
      held.add(pack)
      if ((held.has('sf-world-core') || held.has('sf-city-chunks')) && held.has('studio-podium')) peakWorldWithPodium = true
      progress(1)
    },
    release(pack) { log.push(['release', pack]); held.delete(pack); return true },
  }
}

/** A mode that makes a fake GPU buffer through its scope and one of its own, and counts what happens to it. */
function mode(id, world, journal) {
  const own = []
  let live = 0
  const m = {
    id, mounts: 0, unmounts: 0, disposes: 0, gate: null,
    get ownLive() { return own.filter((b) => !b.destroyed).length },
    async mount(scope) {
      m.mounts++
      journal.push(['mount', id])
      world.active++
      world.maxActive = Math.max(world.maxActive, world.active)
      live++
      scope.track({ destroyed: false, destroy() { this.destroyed = true } }, 1024)
      own.push({ destroyed: false, destroy() { this.destroyed = true } })
      scope.frame(() => {})
      scope.listen(world.win, 'keydown', () => {})
      if (m.gate) await m.gate
    },
    unmount() { m.unmounts++; journal.push(['unmount', id]); world.active--; live-- },
    disposeGpuResources() { m.disposes++; for (const b of own) b.destroy() },
  }
  return m
}

function rig(path = '/') {
  const b = browser(path)
  const l = loader()
  const journal = []
  const world = { active: 0, maxActive: 0, win: b.win }
  const statuses = []
  let rafs = 0
  const pendingRaf = new Map()
  let rafId = 0
  const shell = createAppShell({
    history: b.history, location: b.location, events: b.win, loader: l,
    raf: (fn) => { rafs++; pendingRaf.set(++rafId, fn); return rafId },
    caf: (id) => { pendingRaf.delete(id) },
    onStatus: (s) => statuses.push(s),
    warn: () => {},
  })
  const modes = {}
  for (const r of SHELL_ROUTES) { modes[r.mode] = mode(r.mode, world, journal); shell.register(r.mode, () => modes[r.mode]) }
  const runFrames = () => { const fns = [...pendingRaf.values()]; pendingRaf.clear(); for (const f of fns) f(0) }
  return { b, l, journal, world, statuses, shell, modes, pendingRaf, runFrames, rafs: () => rafs }
}

await check('routes: six paths, slashes, /index.html; /studio/bootstrap and others are not routes', () => {
  assert.deepEqual(SHELL_ROUTES.map((r) => r.path), ['/', '/studio', '/studio/podium', '/studio/audio', '/studio/finish', '/studio/ui-kit'])
  assert.equal(routeForPath('/studio/')?.mode, 'studio-hub')
  assert.equal(routeForPath('//studio//podium/')?.mode, 'podium')
  assert.equal(routeForPath('/index.html')?.mode, 'game')
  assert.equal(routeForPath('')?.mode, 'game')
  assert.equal(routeForPath('/studio/ui-kit')?.mode, 'ui-kit')
  assert.equal(routeForPath('/studio/bootstrap'), null)
  assert.equal(routeForPath('/podium/'), null)
  assert.equal(normalisePath('/studio/finish/'), '/studio/finish')
})

await check('a cold Studio visit asks for no SF world pack; the game asks for its world', () => {
  for (const p of ['/studio', '/studio/finish', '/studio/audio', '/studio/podium', '/studio/ui-kit']) {
    const packs = coldBootPacks(p)
    assert.ok(packs.includes('ui-core'), p)
    assert.deepEqual(packs.filter((x) => PACKS[x].world), [], p)
  }
  assert.ok(coldBootPacks('/').includes('sf-world-core'))
  assert.ok(coldBootPacks('/somewhere-else').includes('sf-world-core'))
  for (const [m, packs] of Object.entries(MODE_PACKS)) if (m !== 'game') assert.ok(!packs.some((p) => PACKS[p].world), m)
})

await check('delta plan: only the missing packs; heavy packs the next mode does not need are freed', () => {
  const game = MODE_PACKS.game
  const toPodium = planDelta(game, 'podium')
  assert.deepEqual(toPodium.light, [])
  assert.deepEqual(toPodium.heavy, ['studio-podium'])
  assert.deepEqual(toPodium.release.sort(), ['sf-city-chunks', 'sf-world-core'])
  const hubToPodium = planDelta(['ui-core', 'studio-hub'], 'podium')
  assert.deepEqual(hubToPodium.heavy, ['studio-podium'])
  assert.deepEqual(hubToPodium.light, [])
  assert.deepEqual(hubToPodium.release, [])
  const podiumToGame = planDelta(['ui-core', 'studio-hub', 'studio-podium'], 'game')
  assert.deepEqual(podiumToGame.release, ['studio-podium'])
  assert.deepEqual(podiumToGame.heavy, ['sf-world-core', 'sf-city-chunks'])
  assert.ok(podiumToGame.keep.includes('studio-hub'))
})

await check('cold boot on /studio/audio loads its own packs only and mounts the Audio mode', async () => {
  const r = rig('/studio/audio')
  assert.equal(await r.shell.start(), 'done')
  assert.equal(r.shell.current(), 'audio')
  assert.deepEqual(r.l.log.filter(([k]) => k === 'load').map(([, p]) => p), ['ui-core', 'studio-audio'])
  assert.deepEqual(r.b.log, [], 'a cold boot pushes nothing')
})

await check('Game → Studio: light packs while the game runs, the game unmounted and disposed, pushState once mounted', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  const done = r.shell.navigate('/studio')
  assert.equal(r.shell.status().phase, 'streaming')
  assert.equal(r.shell.status().cancellable, true)
  assert.equal(await done, 'done')
  assert.equal(r.shell.current(), 'studio-hub')
  assert.deepEqual(r.b.log, [['push', '/studio']])
  assert.equal(r.modes.game.unmounts, 1)
  assert.equal(r.modes.game.disposes, 1)
  assert.equal(r.modes.game.ownLive, 0, "the game's own GPU buffer was destroyed")
  assert.equal(r.shell.ledger.live('game'), 0, "the game's tracked buffer was destroyed")
  const order = r.journal.concat().map(([k, m]) => `${k}:${m}`)
  assert.deepEqual(order, ['mount:game', 'unmount:game', 'mount:studio-hub'])
  const loadHub = r.l.log.findIndex(([k, p]) => k === 'load' && p === 'studio-hub')
  const releaseSf = r.l.log.findIndex(([k, p]) => k === 'release' && p === 'sf-world-core')
  assert.ok(loadHub >= 0 && releaseSf > loadHub, 'the light Studio pack loads before the world is freed')
  assert.equal(r.statuses.at(-1).phase, 'idle')
  assert.equal(r.statuses.at(-1).percent, 100)
  const percents = r.statuses.map((s) => s.percent)
  assert.ok(percents.every((p, i) => i === 0 || p >= percents[i - 1] || r.statuses[i].phase === 'idle'), `progress only rises: ${percents}`)
})

await check('Studio → Podium → Game: the SF world and the Podium are never held at once', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  for (const p of MODE_PACKS.game) r.l.held.add(p)
  assert.equal(await r.shell.navigate('/studio'), 'done')
  assert.equal(await r.shell.navigate('/studio/podium'), 'done')
  assert.deepEqual(r.l.log.filter(([k]) => k === 'load').map(([, p]) => p), ['studio-hub', 'studio-podium'], 'Podium streams only its own pack')
  assert.equal(await r.shell.navigate('/'), 'done')
  assert.equal(r.l.peak(), false)
  const relPodium = r.l.log.findIndex(([k, p]) => k === 'release' && p === 'studio-podium')
  const loadWorld = r.l.log.findIndex(([k, p]) => k === 'load' && p === 'sf-world-core')
  assert.ok(relPodium >= 0 && loadWorld > relPodium, 'the Podium is freed before the world streams back')
  assert.deepEqual(r.b.log.map(([, u]) => u), ['/studio', '/studio/podium', '/'])
})

await check('Back and Forward run the same transition and push nothing', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  await r.shell.navigate('/studio')
  await r.shell.navigate('/studio/podium')
  const pushes = r.b.log.length
  r.b.back()
  await settle(20)
  assert.equal(r.shell.current(), 'studio-hub')
  r.b.back()
  await settle(20)
  assert.equal(r.shell.current(), 'game')
  r.b.forward()
  await settle(20)
  assert.equal(r.shell.current(), 'studio-hub')
  assert.equal(r.b.log.length, pushes, 'popstate transitions write no history')
  assert.equal(r.world.maxActive, 1)
})

await check('Cancel before the outgoing mode is unmounted: it keeps running and the URL stays', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  const open = r.l.hold('studio-hub')
  const going = r.shell.navigate('/studio')
  await settle()
  assert.equal(r.shell.status().phase, 'streaming')
  assert.equal(r.shell.cancel(), true)
  assert.equal(await going, 'cancelled')
  open()
  await settle()
  assert.equal(r.shell.current(), 'game')
  assert.equal(r.modes.game.unmounts, 0)
  assert.equal(r.modes['studio-hub'].mounts, 0, 'a pack that finished after Cancel mounted nothing')
  assert.deepEqual(r.b.log, [])
  assert.equal(r.shell.cancel(), false, 'nothing left to cancel')
})

await check('Cancel after the outgoing mode is freed: the shell goes back and remounts it', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  await r.shell.navigate('/studio')
  const open = r.l.hold('studio-podium')
  const going = r.shell.navigate('/studio/podium')
  await settle()
  assert.equal(r.modes['studio-hub'].unmounts, 1, 'the hub was unmounted before the heavy pack')
  assert.equal(r.shell.cancel(), true)
  const seen = r.statuses.filter((s) => s.phase === 'rolling-back')
  assert.equal(await going, 'cancelled')
  open()
  await settle()
  assert.ok(seen.length > 0 || r.statuses.some((s) => s.phase === 'rolling-back'))
  assert.ok(r.statuses.filter((s) => s.phase === 'rolling-back').every((s) => !s.cancellable), 'Cancel does nothing while rolling back')
  assert.equal(r.shell.current(), 'studio-hub')
  assert.equal(r.modes['studio-hub'].mounts, 2)
  assert.equal(r.modes.podium.mounts, 0)
  assert.ok(!r.l.held.has('studio-podium'), 'a Podium pack that landed after Cancel is freed')
  assert.deepEqual(r.b.log.map(([, u]) => u), ['/studio'])
})

await check('a cancelled Back puts the old path back with replaceState', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  await r.shell.navigate('/studio')
  r.l.held.clear()
  const open = r.l.hold('sf-world-core')
  r.b.back()
  await settle()
  assert.equal(r.shell.status().to, 'game')
  r.shell.cancel()
  await settle(20)
  open()
  await settle(20)
  assert.equal(r.shell.current(), 'studio-hub')
  assert.deepEqual(r.b.log.at(-1), ['replace', '/studio'])
  assert.equal(r.b.location.pathname, '/studio')
})

await check('a mount that resolves after Cancel is unmounted, and the outgoing mode comes back', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  let release
  r.modes['studio-hub'].gate = new Promise((res) => { release = res })
  const going = r.shell.navigate('/studio')
  await settle()
  assert.equal(r.shell.status().phase, 'mounting')
  r.shell.cancel()
  assert.equal(await going, 'cancelled')
  release()
  await settle()
  assert.equal(r.shell.current(), 'game')
  assert.equal(r.modes['studio-hub'].unmounts, 1)
  assert.equal(r.shell.ledger.live('studio-hub'), 0)
  assert.equal(r.world.active, 1)
})

await check('a newer navigation cancels the running one and wins', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  const open = r.l.hold('studio-hub')
  const first = r.shell.navigate('/studio')
  await settle()
  const second = r.shell.navigate('/studio/finish')
  open()
  assert.equal(await first, 'cancelled')
  assert.equal(await second, 'done')
  assert.equal(r.shell.current(), 'finish')
  assert.equal(r.modes['studio-hub'].mounts, 0)
  assert.deepEqual(r.b.log, [['push', '/studio/finish']])
  assert.equal(r.world.maxActive, 1)
})

await check('a failed pack goes back to the outgoing mode; a failed way back loads its page', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  await r.shell.navigate('/studio')
  r.l.failNext('studio-podium')
  assert.equal(await r.shell.navigate('/studio/podium'), 'failed')
  assert.equal(r.shell.current(), 'studio-hub')
  assert.equal(r.statuses.at(-1).outcome, 'failed')
  const r2 = rig('/')
  await r2.shell.adopt('game')
  r2.l.failNext('studio-podium')
  r2.l.failNext('sf-world-core')
  r2.l.held.clear()
  assert.equal(await r2.shell.navigate('/studio/podium'), 'failed')
  assert.deepEqual(r2.b.location.assigned, ['/'])
})

await check('a loader that ignores Cancel is waited on for settleMs at most, then the way back goes on', async () => {
  const b = browser('/')
  const l = loader()
  const shell = createAppShell({ history: b.history, location: b.location, events: b.win, loader: l, settleMs: 200, warn: () => {} })
  const journal = []
  const world = { active: 0, maxActive: 0, win: b.win }
  shell.register('game', () => mode('game', world, journal))
  shell.register('podium', () => mode('podium', world, journal))
  await shell.adopt('game')
  l.held.clear()
  l.hold('studio-podium')
  const going = shell.navigate('/studio/podium')
  await settle()
  shell.cancel()
  const t0 = Date.now()
  assert.equal(await going, 'cancelled')
  const waited = Date.now() - t0
  assert.ok(waited >= 190, 'waited for the abandoned load')
  // The way back waits, then reloads both SF packs: one deadline between them, not three.
  assert.ok(waited < 380, `one settleMs for the whole way back, waited ${waited} ms`)
  assert.equal(shell.current(), 'game')
})

await check('a game served at another path (/city): Start pushes it, and Back to it or to any unowned path is the game', async () => {
  const b = browser('/city?appshell=1')
  const world = { active: 0, maxActive: 0, win: b.win }
  const journal = []
  const shell = createAppShell({ history: b.history, location: b.location, events: b.win, loader: loader(), gamePath: '/city', warn: () => {} })
  for (const m of ['game', 'studio-hub']) shell.register(m, () => mode(m, world, journal))
  await shell.adopt('game')
  assert.equal(await shell.navigate('/studio'), 'done')
  assert.deepEqual(b.log.at(-1), ['push', '/studio?appshell=1'])
  b.back()
  await settle(20)
  assert.equal(shell.current(), 'game', 'Back to /city is the game')
  b.forward()
  await settle(20)
  assert.equal(shell.current(), 'studio-hub')
  assert.equal(await shell.navigate('/'), 'done')
  assert.deepEqual(b.log.at(-1), ['push', '/city?appshell=1'], 'the game pushes the path it was served at')
  await shell.navigate('/studio')
  b.history.pushState(null, '', '/somewhere')
  b.win.fire('popstate', {})
  await settle(20)
  assert.equal(shell.current(), 'game', 'a pop to an unowned path is the game')
})

await check('the slow QA loader steps its progress and stops on Cancel', async () => {
  const l = slowLoader(40, 4)
  const seen = []
  await l.load('ui-core', { signal: new AbortController().signal, progress: (f) => seen.push(f) })
  assert.deepEqual(seen, [0.25, 0.5, 0.75, 1])
  const c = new AbortController()
  const p = l.load('studio-podium', { signal: c.signal, progress: () => {} })
  c.abort()
  await assert.rejects(p, { name: 'AbortError' })
  assert.equal(l.release('sf-world-core'), false, 'the SF world is parked, not released')
  assert.equal(appShellAsked('?appshell=slow', null), true)
})

await check('a route with no mode on this page is a page load; an unknown path is ignored', async () => {
  const b = browser('/')
  const shell = createAppShell({ history: b.history, location: b.location, events: b.win, loader: loader(), warn: () => {} })
  shell.register('game', () => ({ mount() {}, unmount() {}, disposeGpuResources() {} }))
  await shell.adopt('game')
  assert.equal(await shell.navigate('/studio/finish'), 'page-load')
  assert.deepEqual(b.location.assigned, ['/studio/finish'])
  assert.equal(await shell.navigate('/studio/bootstrap'), 'unknown')
})

await check('five Game → Studio → Podium → Game round trips (Back, Forward, Cancel) leave nothing behind', async () => {
  const r = rig('/')
  await r.shell.adopt('game')
  const baseline = { live: r.shell.ledger.live(), ...r.shell.counts() }
  for (let i = 0; i < 5; i++) {
    await r.shell.navigate('/studio')
    await r.shell.navigate('/studio/podium')
    r.b.back(); await settle(20)
    r.b.forward(); await settle(20)
    const open = r.l.hold('sf-world-core')
    r.l.held.delete('sf-world-core')
    const going = r.shell.navigate('/')
    await settle()
    r.shell.cancel()
    await settle()
    open()
    await going
    await settle()
    assert.equal(r.shell.current(), 'podium', `trip ${i}: Cancel kept the Podium`)
    assert.equal(await r.shell.navigate('/'), 'done')
    r.runFrames()
    assert.equal(r.shell.ledger.live(), baseline.live, `trip ${i}: tracked GPU resources`)
    const c = r.shell.counts()
    assert.equal(c.frames, baseline.frames, `trip ${i}: frame callbacks`)
    assert.equal(c.listeners, baseline.listeners, `trip ${i}: listeners`)
    assert.equal(r.world.win.count('keydown'), 1, `trip ${i}: one mode's keydown listener`)
    assert.equal(r.pendingRaf.size, 1, `trip ${i}: one rAF loop`)
    assert.equal(r.l.peak(), false, `trip ${i}: world and Podium held at once`)
    for (const m of Object.values(r.modes)) if (m.id !== 'game') assert.equal(m.ownLive, 0, `trip ${i}: ${m.id}'s own buffers`)
  }
  assert.equal(r.world.maxActive, 1, 'never two modes mounted')
  assert.equal(r.world.win.count('popstate'), 1, 'one popstate listener')
})

await check('the GPU ledger destroys what an owner still holds', () => {
  const l = createGpuLedger()
  let destroyed = 0
  const res = () => ({ destroy() { destroyed++ } })
  l.track('podium', res(), 10)
  const kept = l.track('podium', res(), 20)
  l.untrack('podium', kept)
  l.track('game', res(), 5)
  assert.equal(l.bytes(), 15)
  assert.deepEqual(l.release('podium'), { count: 1, bytes: 10 })
  assert.equal(destroyed, 1)
  assert.equal(l.live('podium'), 0)
  assert.equal(l.live(), 1)
})

const runningStatus = (over = {}) => ({
  phase: 'streaming', from: 'studio-hub', to: 'game', percent: 68, cancellable: true, outcome: null,
  packs: new Map([['ui-core', 'warm'], ['studio-podium', 'released'], ['sf-world-core', 'streaming']]), ...over,
})

await check('the strip: route, chevrons, segmented bar, amber percentage, Cancel with ESC on desktop only', () => {
  const v = stripView(runningStatus(), { telemetry: false, touch: false })
  assert.equal(v.visible, true)
  assert.equal(v.fromLabel, 'STUDIO · VWS-01')
  assert.equal(v.toLabel, 'SAN FRANCISCO')
  assert.equal(v.lit, Math.round(STRIP_SEGMENTS * 0.68))
  const html = stripMarkup(v)
  assert.match(html, /vx-shell-from vx-load-glass vx-craft-display">STUDIO · VWS-01</)
  assert.match(html, /vx-shell-to vx-load-glass vx-craft-display">SAN FRANCISCO</)
  assert.equal((html.match(/<i data-on><\/i>/g) ?? []).length, v.lit)
  assert.equal((html.match(/<i><\/i>/g) ?? []).length, STRIP_SEGMENTS - v.lit + 10)
  assert.match(html, /aria-valuenow="68"/)
  assert.match(html, /vx-load-pct vx-load-glass vx-craft-display">68%</)
  assert.match(html, /<button class="vx-shell-cancel vx-load-key vx-craft-key" type="button" aria-keyshortcuts="Escape"><span class="vx-craft-cap"><span class="vx-shell-legend vx-craft-corner" aria-hidden="true">ESC<\/span><span class="vx-craft-legend">Cancel<\/span><\/span><\/button>/)
  const touch = stripMarkup(stripView(runningStatus(), { telemetry: false, touch: true }))
  assert.doesNotMatch(touch, /ESC/)
  assert.match(touch, /<span class=\"vx-craft-legend\">Cancel<\/span>/)
  assert.match(stripMarkup(stripView(runningStatus({ cancellable: false }), { telemetry: false, touch: false })), /vx-shell-cancel [^>]*disabled/)
  assert.equal(stripView(runningStatus({ phase: 'idle' }), { telemetry: false, touch: false }).visible, false)
  const back = stripView(runningStatus({ phase: 'rolling-back', cancellable: false }), { telemetry: false, touch: false })
  assert.equal(back.fromLabel, 'SAN FRANCISCO')
  assert.equal(back.toLabel, 'STUDIO · VWS-01')
})

await check('the strip keeps memory telemetry off unless Debug is on', () => {
  const plain = stripMarkup(stripView(runningStatus(), { telemetry: false, touch: false }))
  assert.doesNotMatch(plain, /VRAM|RELEASED|STREAMING|DELTA|telemetry/i)
  const debug = stripMarkup(stripView(runningStatus(), { telemetry: true, touch: false }))
  assert.match(debug, /<dt>ui-core<\/dt><dd>WARM IN VRAM<\/dd>/)
  assert.match(debug, /<dt>studio-podium<\/dt><dd>RELEASED<\/dd>/)
  assert.match(debug, /<dt>sf-world-core<\/dt><dd>STREAMING DELTA<\/dd>/)
  assert.equal(shellTelemetryOn(new URLSearchParams('')), false)
  assert.equal(shellTelemetryOn(new URLSearchParams('debug=1')), true)
})

await check('the strip sheet: bottom-right, the build tokens, no ESC on touch, no chevron motion with reduced motion', () => {
  assert.match(SHELL_STRIP_CSS, /\.vx-shell-strip \{[^}]*position: fixed;[^}]*inset-block-end:[^}]*inset-inline-end:/)
  // the case, the glass, the lamps and the key are the kit's parts: the sheet lays them out and paints no shadow of its own
  for (const part of STRIP_PARTS.filter((p) => p !== 'vx-craft-corner')) assert.match(stripMarkup(stripView(runningStatus(), { telemetry: false, touch: true })), new RegExp(`\\b${part}\\b`))
  assert.match(SHELL_STRIP_CSS, /@media \(pointer: coarse\) \{\s*\.vx-shell-legend\.vx-craft-corner \{ display: none; \}/)
  assert.match(SHELL_STRIP_CSS, /@media \(prefers-reduced-motion: reduce\) \{\s*\.vx-shell-chevrons > i::after \{ animation: none;/)
})

/** Just enough DOM for the strip: elements with attributes, innerHTML, listeners and a fake querySelector. */
function fakeDoc() {
  const appended = []
  const el = (tag) => {
    const attrs = new Map()
    const ev = events()
    const node = {
      tag, className: '', innerHTML: '', textContent: null, attrs, removed: false,
      style: { setProperty() {} },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      toggleAttribute: (k, f) => { const on = f ?? !attrs.has(k); if (on) attrs.set(k, ''); else attrs.delete(k); return on },
      closest: () => null,
      querySelector: (s) => (s === '.vx-shell-cancel' && node.innerHTML.includes('vx-shell-cancel') ? { focus() {} } : null),
      addEventListener: ev.addEventListener, removeEventListener: ev.removeEventListener, fire: ev.fire, count: ev.count,
      remove() { node.removed = true },
    }
    return node
  }
  return { appended, head: { append: (e) => appended.push(e) }, body: { append: (e) => appended.push(e) }, createElement: el, activeElement: null }
}

await check('the strip shows while a transition runs; Esc and the Cancel key cancel, caught before the page', () => {
  const doc = fakeDoc()
  const win = events()
  let cancels = 0
  const strip = createTransitionStrip({ doc, win, cancel: () => { cancels++; return true }, telemetry: () => false, touch: () => false, storage: null })
  strip.update(runningStatus())
  const el = strip.element()
  assert.ok(el)
  assert.equal(el.getAttribute('data-vx-surface'), 'hardware')
  assert.ok(el.getAttribute('data-vx-enclosure'), 'wears the saved build')
  assert.equal(el.getAttribute('aria-label'), 'Going to SAN FRANCISCO')
  assert.match(el.innerHTML, /68%/)
  assert.equal(win.count('keydown'), 1)
  let stopped = 0, prevented = 0
  win.fire('keydown', { key: 'Escape', preventDefault: () => prevented++, stopImmediatePropagation: () => stopped++ })
  assert.equal(cancels, 1)
  assert.equal(stopped, 1)
  assert.equal(prevented, 1)
  win.fire('keydown', { key: 'Escape', repeat: true, preventDefault() {}, stopImmediatePropagation() {} })
  assert.equal(cancels, 1, 'a held Esc cancels once')
  el.fire('click', { target: { closest: (s) => (s === '.vx-shell-cancel' ? {} : null) } })
  assert.equal(cancels, 2)
  strip.update(runningStatus({ phase: 'idle' }))
  assert.equal(el.removed, true)
  assert.equal(strip.element(), null)
  assert.equal(win.count('keydown'), 0, 'Esc goes back to the page once the strip is gone')
})

await check('the stand-in Studio mode: Start (P) goes to San Francisco, its listeners end with it', async () => {
  const r = rig('/')
  const doc = fakeDoc()
  const went = []
  r.shell.register('studio-hub', () => studioStandInMode({ doc, win: r.b.win, mode: 'studio-hub', navigate: (p) => went.push(p) }))
  await r.shell.adopt('game')
  await r.shell.navigate('/studio')
  const panel = doc.appended.find((e) => e.getAttribute?.('data-shell-mode') === 'studio-hub')
  assert.ok(panel)
  assert.match(panel.innerHTML, /STUDIO · VWS-01/)
  assert.match(panel.innerHTML, /data-shell-go="\/"[^>]*aria-keyshortcuts="P"/)
  for (const p of ['/studio/podium', '/studio/audio', '/studio/finish', '/studio/ui-kit']) assert.ok(panel.innerHTML.includes(`data-shell-go="${p}"`), p)
  r.b.win.fire('keydown', { key: 'p' })
  assert.deepEqual(went, ['/'])
  await r.shell.navigate('/')
  assert.equal(panel.removed, true)
  r.b.win.fire('keydown', { key: 'p' })
  assert.deepEqual(went, ['/'], "the stand-in's P is gone with it")
})

await check('the settings Studio key goes to the shell only when it can mount the Studio Hub', async () => {
  setSettingsNavigator(null)
  assert.equal(studioReachable(''), false)
  const b = browser('/')
  const without = createAppShell({ history: b.history, location: b.location, events: b.win, loader: loader(), warn: () => {} })
  without.register('game', () => ({ mount() {}, unmount() {}, disposeGpuResources() {} }))
  connectSettings(without, setSettingsNavigator)
  assert.equal(studioReachable(''), false, 'no Studio Hub mode: the console keeps no Studio key')
  const r = rig('/')
  await r.shell.adopt('game')
  const undo = connectSettings(r.shell, setSettingsNavigator)
  assert.equal(studioReachable(''), true)
  navigateSettings(STUDIO_ROUTE, { origin: 'https://voxels.test', assign: () => { throw new Error('a page load') } })
  await settle(20)
  assert.equal(r.shell.current(), 'studio-hub')
  assert.deepEqual(r.b.log, [['push', '/studio']])
  undo()
  assert.equal(studioReachable(''), false)
})

await check('the switch: on by default (#1367); ?appshell=0 or vw.appShell=0 disables, ?appshell=1 overrides', () => {
  const store = (v) => ({ getItem: (k) => (k === 'vw.appShell' ? v : null) })
  assert.equal(appShellAsked('', null), true)
  assert.equal(appShellAsked('?appshell=1', null), true)
  assert.equal(appShellAsked('?appshell', null), true)
  assert.equal(appShellAsked('', store('1')), true)
  assert.equal(appShellAsked('', store('0')), false)
  assert.equal(appShellAsked('?appshell=1', store('0')), true)
  assert.equal(appShellAsked('?appshell=0', store('1')), false)
  assert.equal(appShellAsked('?appshell=0', null), false)
})

await check('?appshell=slow is found beside ?appshell=1, in either order', () => {
  assert.equal(appShellSlow('?appshell=slow'), true)
  assert.equal(appShellSlow('?appshell=1&appshell=slow'), true)
  assert.equal(appShellSlow('?appshell=slow&appshell=1'), true)
  assert.equal(appShellSlow('?appshell=1'), false)
  assert.equal(appShellSlow(''), false)
  assert.equal(appShellAsked('?appshell=1&appshell=slow', null), true)
})

/** The window's `keydown` as a browser runs it for a key pressed in the page: every capture listener, then the bubbling ones. */
function keyWindow() {
  const ls = []
  const captures = (o) => o === true || o?.capture === true
  return {
    addEventListener: (type, f, o) => ls.push({ type, f, capture: captures(o) }),
    removeEventListener: (type, f, o) => {
      const i = ls.findIndex((l) => l.type === type && l.f === f && l.capture === captures(o))
      if (i >= 0) ls.splice(i, 1)
    },
    press(key, code = key) {
      let stopped = false, now = false
      const e = {
        key, code, repeat: false, defaultPrevented: false,
        get cancelBubble() { return stopped },
        preventDefault() { e.defaultPrevented = true },
        stopPropagation() { stopped = true },
        stopImmediatePropagation() { stopped = true; now = true },
      }
      const keys = ls.filter((l) => l.type === 'keydown')
      for (const l of keys.filter((l) => l.capture)) { if (now) break; l.f(e) }
      if (!stopped) for (const l of keys.filter((l) => !l.capture)) { if (now) break; l.f(e) }
      return e
    },
  }
}

/** The game's overlays: Settings, the world map, the phone, a modal dialog, a popover, the failure card, the focus. */
function gameOverlays() {
  const open = { settings: false, map: false, phone: false, dialog: false, popover: false, fail: true, focus: false }
  const openAll = () => Object.assign(open, { settings: true, map: true, phone: true, dialog: true, popover: true, focus: true })
  const doc = {
    ...fakeDoc(),
    querySelector: (s) => (s === '#realm-sky:not([hidden]) .esc-close' && open.settings ? { click() { open.settings = false } } : null),
    querySelectorAll: (s) => {
      if (s.startsWith('dialog')) {
        const found = open.dialog ? [{ close() { open.dialog = false } }] : []
        if (open.fail && !s.includes(':not(.vw-fail)')) found.push({ close() { open.fail = false } })
        return found
      }
      return s === '[popover]:popover-open' && open.popover ? [{ hidePopover() { open.popover = false } }] : []
    },
    get activeElement() { return open.focus ? { blur() { open.focus = false } } : null },
  }
  const map = () => ({ get open() { return open.map }, toggle(next) { open.map = next ?? !open.map } })
  const phone = () => ({ get open() { return open.phone }, closePhone() { open.phone = false } })
  return { open, openAll, doc, map, phone }
}

const closed = { settings: false, map: false, phone: false, dialog: false, popover: false, fail: true, focus: false }

/** The shell as main.ts installs it, over a game that hears keys in both phases, as the real one does. */
function gamePage({ slow = false } = {}) {
  const b = browser('/')
  const w = keyWindow()
  const win = {
    history: b.history, location: b.location,
    addEventListener: (t, f, o) => (t === 'popstate' ? b.win : w).addEventListener(t, f, o),
    removeEventListener: (t, f, o) => (t === 'popstate' ? b.win : w).removeEventListener(t, f, o),
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  }
  const keys = createKeyGate(win)
  const ui = gameOverlays()
  const heard = []
  win.addEventListener('keydown', (e) => heard.push(`capture ${e.code}`), true) // the phone's, the boards'
  win.addEventListener('keydown', (e) => { // the controls', Settings' and the world map's
    heard.push(`bubble ${e.code}`)
    if (e.code === 'Escape') ui.open.settings = true
    if (e.code === 'KeyM') ui.open.map = true
  })
  let running = true
  const shell = installAppShell({
    win, doc: ui.doc, keys, slow, telemetry: false, setNavigator: () => {},
    game: gamePageMode({ doc: ui.doc, map: ui.map, phone: ui.phone, run: (on) => { running = on } }),
  })
  return { b, w, shell, ui, heard, running: () => running }
}

await check('leaving the game closes Settings, the map and every modal, so Back lands in play', async () => {
  const p = gamePage()
  await settle()
  p.ui.openAll()
  assert.equal(await p.shell.navigate('/studio'), 'done')
  assert.deepEqual(p.ui.open, closed)
  assert.equal(p.running(), false)
  p.b.back()
  await settle(20)
  assert.equal(p.shell.current(), 'game')
  assert.equal(p.running(), true)
  assert.deepEqual(p.ui.open, closed)
})

await check('closing the overlays with nothing open does nothing, and one that throws does not keep the rest open', () => {
  const ui = gameOverlays()
  closeGameOverlays({ doc: ui.doc, map: () => null, phone: () => null })
  assert.deepEqual(ui.open, closed)
  ui.openAll()
  const warn = console.warn
  console.warn = () => {}
  try { closeGameOverlays({ doc: ui.doc, map: () => { throw new Error('no map') }, phone: ui.phone }) } finally { console.warn = warn }
  assert.deepEqual(ui.open, { ...closed, map: true })
})

await check("in the Studio no key reaches the game's listeners; P still starts, and back in the game keys work", async () => {
  const p = gamePage()
  await settle()
  p.w.press('Shift', 'ShiftLeft')
  assert.deepEqual(p.heard.splice(0), ['capture ShiftLeft', 'bubble ShiftLeft'])
  await p.shell.navigate('/studio')
  p.w.press('Escape')
  p.w.press('m', 'KeyM')
  p.w.press('ArrowUp')
  assert.deepEqual(p.heard, [])
  assert.deepEqual(p.ui.open, closed, 'nothing opened under the Studio')
  await p.shell.navigate('/studio/finish')
  p.w.press('m', 'KeyM')
  assert.deepEqual(p.heard, [], 'still shut in another Studio mode')
  p.w.press('p', 'KeyP')
  await settle(20)
  assert.equal(p.shell.current(), 'game')
  assert.deepEqual(p.heard, [], 'the P that left the Studio is not the game\'s too')
  p.w.press('m', 'KeyM')
  assert.deepEqual(p.heard, ['capture KeyM', 'bubble KeyM'])
  assert.equal(p.ui.open.map, true)
})

await check('Esc still cancels a transition between two places away from the game, and the game hears none of it', async () => {
  const p = gamePage({ slow: true })
  await settle()
  assert.equal(await p.shell.navigate('/studio'), 'done')
  const going = p.shell.navigate('/studio/podium')
  await settle()
  assert.equal(p.shell.status().to, 'podium')
  assert.equal(p.shell.status().phase, 'streaming', 'the slow loader holds the transition')
  const e = p.w.press('Escape')
  assert.equal(e.defaultPrevented, true)
  assert.equal(await going, 'cancelled')
  assert.equal(p.shell.current(), 'studio-hub')
  assert.deepEqual(p.heard, [])
})

await check('cold /studio boot via installAppShell skips SF world completely until Start (P) enters the game', async () => {
  const b = browser('/studio')
  const w = keyWindow()
  const win = {
    history: b.history, location: b.location, innerWidth: 1280, innerHeight: 720,
    addEventListener: (t, f, o) => (t === 'popstate' ? b.win : w).addEventListener(t, f, o),
    removeEventListener: (t, f, o) => (t === 'popstate' ? b.win : w).removeEventListener(t, f, o),
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  }
  const keys = createKeyGate(win)
  const ui = gameOverlays()
  const heard = []
  win.addEventListener('keydown', (e) => heard.push(e.code))
  let gameBooted = 0
  let worldReleased = 0
  let worldResumed = 0
  const loadedPacks = []
  const packLoader = createPackLoader({
    loadWorldCore: async ({ progress }) => { loadedPacks.push('sf-world-core'); gameBooted++; progress(1) },
    loadWorldChunks: async ({ progress }) => { loadedPacks.push('sf-city-chunks'); worldResumed++; progress(1) },
    releaseWorldCore: () => { worldReleased++; return true },
    releaseWorldChunks: () => { worldReleased++; return true },
    loadPack: async (p, { progress }) => { loadedPacks.push(p); progress(1) },
  })
  const visuals = createTransitionVisuals({ doc: ui.doc, win })
  const modes = createStudioModes({ doc: ui.doc, win, keys, visuals, fetchImpl: async () => ({ ok: false, status: 404, text: async () => '', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }) })
  const shell = installAppShell({
    win, doc: ui.doc, keys, telemetry: true, setNavigator: () => {},
    loader: packLoader, modes, onStatus: (s) => visuals.update(s),
    game: () => gamePageMode({ doc: ui.doc, map: ui.map, phone: ui.phone, run: () => {} }),
  })
  await settle(25)
  assert.equal(shell.current(), 'studio-hub', 'cold /studio mounts Studio Hub directly')
  assert.equal(gameBooted, 0, 'SF world is NOT booted on cold /studio')
  assert.deepEqual(loadedPacks.filter((p) => PACKS[p].world), [], 'zero SF packs fetched on cold /studio')
  w.press('m', 'KeyM')
  assert.deepEqual(heard, [], 'game hears no keys during cold Studio boot')
  // Press Start (P): boots SF world on demand and pushes `/`
  w.press('p', 'KeyP')
  await settle(25)
  assert.equal(shell.current(), 'game')
  assert.equal(gameBooted, 1, 'SF world booted once when Start (P) was pressed')
  assert.equal(b.location.pathname, '/')
  // Leave game for /studio: releases SF world packs cleanly (RELEASED, not PARKED)
  assert.equal(await shell.navigate('/studio'), 'done')
  assert.equal(worldReleased, 2, 'both sf-world-core and sf-city-chunks released')
  assert.equal(shell.status().packs.get('sf-world-core'), 'released')
  assert.equal(shell.status().packs.get('sf-city-chunks'), 'released')
  // Return to game: resumes cleanly without double-booting
  assert.equal(await shell.navigate('/'), 'done')
  assert.equal(worldResumed, 2)
  assert.equal(shell.ledger.live(), 0)
  shell.dispose()
  visuals.dispose()
})

await check('VWS-01 map-zoom launch expands from map bay to full screen across phases and reverses on Cancel', () => {
  const origin = { left: 64, top: 96, width: 1024, height: 240, viewportWidth: 1280, viewportHeight: 720, label: '37.800° N · 122.410° W · NORTH BEACH' }
  const start = mapZoomState(0, origin)
  const mid = mapZoomState(50, origin)
  const end = mapZoomState(100, origin)
  assert.equal(start.phaseIndex, 0)
  assert.equal(start.left, 64)
  assert.equal(start.width, 1024)
  assert.equal(start.zoom, 1)
  assert.ok(mid.width > start.width && mid.width < end.width)
  assert.ok(mid.zoom > start.zoom && mid.zoom < end.zoom)
  assert.equal(end.phaseIndex, 3)
  assert.equal(end.left, 0)
  assert.equal(end.top, 0)
  assert.equal(end.width, 1280)
  assert.equal(end.height, 720)
  assert.equal(end.borderRadius, 0)
  const back = mapZoomState(20, origin, true)
  assert.equal(back.phaseLabel, 'RETURNING TO VWS-01')

  const doc = fakeDoc()
  const vis = createTransitionVisuals({ doc, win: { innerWidth: 1280, innerHeight: 720 } })
  vis.captureMapOrigin(origin)
  vis.update({ phase: 'streaming', from: 'studio-hub', to: 'game', percent: 45, cancellable: true, outcome: null, packs: new Map() })
  assert.equal(vis.activeKind(), 'map-zoom')
  vis.update({ phase: 'idle', from: null, to: null, percent: 100, cancellable: false, outcome: 'done', packs: new Map() })
  assert.equal(vis.activeKind(), 'none')
  vis.update({ phase: 'streaming', from: 'podium', to: 'game', percent: 60, cancellable: true, outcome: null, packs: new Map() })
  assert.equal(vis.activeKind(), 'diagonal-split')
  vis.dispose()
  assert.equal(vis.activeKind(), 'none')
})

await check('live Studio modes (/studio, /finish, /ui-kit, /podium, /audio) round-trip cleanly with zero leaked GPU resources', async () => {
  const b = browser('/studio')
  const w = keyWindow()
  const win = {
    history: b.history, location: b.location, innerWidth: 1280, innerHeight: 720,
    addEventListener: (t, f, o) => (t === 'popstate' ? b.win : w).addEventListener(t, f, o),
    removeEventListener: (t, f, o) => (t === 'popstate' ? b.win : w).removeEventListener(t, f, o),
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  }
  const keys = createKeyGate(win)
  const ui = gameOverlays()
  const visuals = createTransitionVisuals({ doc: ui.doc, win })
  const modes = createStudioModes({ doc: ui.doc, win, keys, visuals, fetchImpl: async () => ({ ok: false, status: 404, text: async () => '', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }) })
  const shell = installAppShell({
    win, doc: ui.doc, keys, telemetry: false, setNavigator: () => {}, modes,
    onStatus: (s) => visuals.update(s),
    game: gamePageMode({ doc: ui.doc, map: ui.map, phone: ui.phone, run: () => {} }),
  })
  await settle(20)
  for (const path of ['/studio/finish', '/studio/ui-kit', '/studio/podium', '/studio/audio', '/studio', '/']) {
    assert.equal(await shell.navigate(path), 'done', path)
  }
  assert.equal(shell.current(), 'game')
  assert.equal(shell.ledger.live('podium'), 0, 'podium GPU resource destroyed on teardown')
  assert.equal(shell.ledger.live(), 0, 'zero leaked GPU resources across all 5 Studio modes')
  shell.dispose()
  visuals.dispose()
})

await check('abandoned late pack load does not release a pack re-acquired by a newer transition', async () => {
  const b = browser('/studio')
  let loadCount = 0
  let releaseFirst, releaseSecond
  const released = []
  const customLoader = {
    async load(pack) {
      if (pack !== 'sf-world-core') return
      const n = ++loadCount
      if (n === 1) await new Promise((r) => { releaseFirst = r })
      else await new Promise((r) => { releaseSecond = r })
    },
    release(pack) { released.push(pack); return true },
  }
  const shell = createAppShell({ history: b.history, location: b.location, events: b.win, loader: customLoader, settleMs: 10, warn: () => {} })
  for (const r of SHELL_ROUTES) shell.register(r.mode, () => ({ mount() {}, unmount() {}, disposeGpuResources() {} }))
  await shell.start()
  const firstGo = shell.navigate('/')
  await settle()
  shell.cancel()
  assert.equal(await firstGo, 'cancelled')
  const secondGo = shell.navigate('/')
  await new Promise((r) => setTimeout(r, 25))
  // Now resolve the second (winning) load, then resolve the stale first load late:
  releaseSecond?.()
  await settle(20)
  assert.equal(await secondGo, 'done')
  assert.equal(shell.current(), 'game')
  const releasesBeforeStale = released.length
  releaseFirst?.()
  await settle(10)
  assert.equal(released.length, releasesBeforeStale, 'stale abandoned load must NOT release the newly acquired pack')
})

await check('scope.track() on an aborted scope immediately destroys the late GPU resource', async () => {
  const r = rig('/')
  let capturedScope = null
  let resolveMount
  r.shell.register('studio-hub', () => ({
    async mount(scope) {
      capturedScope = scope
      await new Promise((res) => { resolveMount = res })
    },
    unmount() {},
    disposeGpuResources() {},
  }))
  await r.shell.adopt('game')
  const going = r.shell.navigate('/studio')
  await settle(10)
  r.shell.cancel()
  await settle(10)
  let lateDestroyed = false
  capturedScope.track({ destroy() { lateDestroyed = true } }, 512)
  assert.equal(lateDestroyed, true, 'late tracked resource destroyed immediately when scope is aborted')
  assert.equal(r.shell.ledger.live('studio-hub'), 0, 'aborted scope never adds to ledger')
  resolveMount?.()
  assert.equal(await going, 'cancelled')
})

await check('main.ts wires default-on app shell, cold Studio skip, real SF release, and serve.mjs routes /studio/*', () => {
  const main = readFileSync(new URL('../places/sf/main.ts', import.meta.url), 'utf8')
  const appPlugin = readFileSync(new URL('../places/sf/main/app-shell-plugin.ts', import.meta.url), 'utf8')
  const launch = readFileSync(new URL('../../../engine/page/app-shell-boot.ts', import.meta.url), 'utf8')
  const serve = readFileSync(new URL('../../../engine/serve.mjs', import.meta.url), 'utf8')
  const gate = main.indexOf('createKeyGate(window'), controls = main.indexOf('= input(canvas')
  assert.ok(gate > 0 && controls > gate, 'the gate is the first keydown listener')
  assert.match(main, /COLD_STUDIO_PATH/)
  assert.match(appPlugin, /gpuSvc\.shellSuspended = !running[\s\S]*?frameLoop\?\.setShellSuspended\(gpuSvc\.shellSuspended\)/)
  assert.match(appPlugin, /world\?\.releaseForStudio\(\)/)
  assert.match(appPlugin, /farModel\.releaseHeld\(\)/)
  assert.match(appPlugin, /world\?\.resumeFromStudio\(\)/)
  assert.match(main, /import\('(?:\.\.\/)+engine\/page\/app-shell-boot\.ts'\)/)
  assert.match(main, /installUnifiedShell\(null, loadGameplay\)/)
  assert.match(appPlugin, /installUnifiedShell\(runtime, loadGameplay\)/)
  assert.match(launch, /studioMod\.createStudioModes\(/)
  assert.match(launch, /studioMod\.createTransitionVisuals\(/)
  assert.match(launch, /slow: shellMod\.appShellSlow\(location\.search\),/)
  assert.match(serve, /isStudioSpaRoute/)
  assert.match(serve, /\/studio\/bootstrap/)
  const studio = readFileSync(new URL('../../../engine/serve/studio.mjs', import.meta.url), 'utf8')
  const assets = studio.slice(studio.indexOf('async function studioAsset('))
  const invalid = assets.indexOf('return send(res, 404')
  assert.ok(invalid >= 0 && assets.indexOf('studioUi') > invalid, 'reject invalid assets before starting a shared Studio build')
})

await check('#1490 createGameBoot clears activeGameBoot on async rejection and sync throw so retries succeed cleanly', async () => {
  let attempts = 0
  const fakeRuntime = {
    device: {},
    setRunning() {},
    releaseWorldCore: () => true,
    releaseWorldChunks: () => true,
    resumeWorldChunks() {},
    getMap: () => null,
    getPhone: () => null,
  }
  const gb = createGameBoot(null, async () => {
    attempts++
    if (attempts === 1) throw new Error('transient WebGPU init failure')
    return fakeRuntime
  })
  const p1 = []
  await assert.rejects(() => gb.ensure((f) => p1.push(f)), /transient WebGPU init failure/)
  assert.equal(gb.current(), null, 'failed boot leaves current runtime null')
  const p2 = []
  const runtime = await gb.ensure((f) => p2.push(f))
  assert.equal(runtime, fakeRuntime, 'second attempt retries boot() instead of returning poisoned rejection')
  assert.equal(attempts, 2)
  assert.equal(gb.current(), fakeRuntime)
  assert.deepEqual(p2, [0.25, 1])

  // Sync throw in boot() is also retriable
  let syncAttempts = 0
  const gbSync = createGameBoot(null, () => {
    syncAttempts++
    if (syncAttempts === 1) throw new Error('sync boot failure')
    return Promise.resolve(fakeRuntime)
  })
  await assert.rejects(() => gbSync.ensure(() => {}), /sync boot failure/)
  assert.equal(await gbSync.ensure(() => {}), fakeRuntime)
  assert.equal(syncAttempts, 2)
})

await check('#1490 pause-gate: frame-loop checks full input stack membership and respects menu/map pause in setShellSuspended(false)', async () => {
  const frameLoopSrc = readFileSync(new URL('../places/sf/main/frame-loop.ts', import.meta.url), 'utf8')
  assert.match(frameLoopSrc, /export function hasMenuMode\(/, 'frame-loop exports hasMenuMode')
  assert.match(frameLoopSrc, /for \(const name of MENU_MODES\) if \(controls\.has\(name\)\) return true/, 'hasMenuMode checks full stack membership via controls.has')
  assert.match(frameLoopSrc, /hsm\.setExternalMenuPauseCheck\(\(\) => Boolean\(getSettingsOpen\(\)\) \|\| hasMenuMode\(controls\)\)/, 'AppHsm checks hasMenuMode instead of only controls.top')
  assert.match(frameLoopSrc, /if \(!hsm\.audioPaused\) getEars\(\)\?\.setPaused\(false\)/, 'setShellSuspended(false) respects unified HSM audioPaused state (manual, menu, and opaque map)')
})

if (failures.length) {
  console.error(`app-shell: ${failures.length} failed`)
  process.exit(1)
}
console.log('app-shell: ok')
