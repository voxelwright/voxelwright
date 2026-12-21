// Automated verification for Wave 2-2 (#1493):
//   - Standalone `AppHsm` (`engine/runtime/app-hsm.ts`): independent pause reasons, Escape across
//     every modal/car-entry/phone/map/radio/rebind/Studio state, deterministic pointer-lock/Escape
//     handshake with zero wall-clock debounce timers, focus save/restore, and zero direct exitPointerLock leaks.
//   - Standalone `SimClock` (`engine/runtime/sim-clock.ts`): monotonic f64 progression, pause & slow-mo
//     channel invariance, NaN/Inf/step-cap guards, rewind delta sync, multiplayer shared clock, and `playClock` bridge.
//
//   node engine/test/runtime-hsm-clock.mjs

import assert from 'node:assert/strict'
import { realmTs } from './realm-ui-source.mjs'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAppHsm } from '../runtime/app-hsm.ts'
import { createSimClock, setActiveSimClock } from '../runtime/sim-clock.ts'
import { createKeyGate } from '../page/key-gate.ts'
import { playClock } from '../page/play-clock.ts'

const failures = []
let checks = 0
const check = async (what, fn) => {
  checks++
  try {
    await fn()
    console.log(`  ok   ${what}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`  FAIL ${what}: ${msg}`)
    failures.push(what)
  }
}

const readPage = (rel) => readFileSync(new URL(`../page/${rel}`, import.meta.url), 'utf8')
const readRuntime = (rel) => readFileSync(new URL(`../runtime/${rel}`, import.meta.url), 'utf8')

/** Walks `engine/page/` returning relative paths of all `.ts` files. */
function walkTs(dir, prefix = '') {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const rel = prefix ? `${prefix}/${name}` : name
    if (statSync(full).isDirectory()) out.push(...walkTs(full, rel))
    else if (name.endsWith('.ts')) out.push(rel)
  }
  return out
}

/** Deterministic mock host for `createAppHsm` with manual task & frame queues. */
function makeMockHost() {
  const winListeners = new Map()
  const docListeners = new Map()
  const tasks = []
  const frames = []
  let lockedEl = null
  let hidden = false
  let focused = true
  let activeEl = null
  let exitCalls = 0
  let requestCalls = 0
  let requestError = null

  const add = (map, type, fn, opts) => {
    const cap = typeof opts === 'object' ? !!opts?.capture : !!opts
    const list = map.get(type) ?? []
    list.push({ fn, cap })
    map.set(type, list)
  }
  const remove = (map, type, fn, opts) => {
    const cap = typeof opts === 'object' ? !!opts?.capture : !!opts
    const list = map.get(type)
    if (!list) return
    const i = list.findIndex((x) => x.fn === fn && x.cap === cap)
    if (i >= 0) list.splice(i, 1)
  }
  const fire = (map, type, ev, capOnly) => {
    for (const l of [...(map.get(type) ?? [])]) {
      if (capOnly !== undefined && l.cap !== capOnly) continue
      l.fn(ev)
    }
  }

  const canvas = { tagName: 'CANVAS' }
  const host = {
    addEventListener: (t, fn, o) => add(winListeners, t, fn, o),
    removeEventListener: (t, fn, o) => remove(winListeners, t, fn, o),
    docAddEventListener: (t, fn, o) => add(docListeners, t, fn, o),
    docRemoveEventListener: (t, fn, o) => remove(docListeners, t, fn, o),
    getPointerLockElement: () => lockedEl,
    exitPointerLock: () => {
      exitCalls++
      if (lockedEl) {
        lockedEl = null
        // Mimic async browser pointerlockchange delivery on the next task.
        tasks.push(() => fire(docListeners, 'pointerlockchange', {}))
      }
    },
    requestPointerLock: (el) => {
      requestCalls++
      if (requestError) return Promise.reject(requestError)
      lockedEl = el
      fire(docListeners, 'pointerlockchange', {})
      return Promise.resolve()
    },
    getDefaultLockTarget: () => canvas,
    getActiveElement: () => activeEl,
    isHidden: () => hidden,
    hasFocus: () => focused,
    scheduleFrame: (cb) => frames.push(cb),
    scheduleTask: (cb) => tasks.push(cb),
  }

  const makeKeyEvent = (code, extra = {}) => {
    const ev = {
      code,
      key: code === 'Escape' ? 'Escape' : code,
      repeat: false,
      defaultPrevented: false,
      cancelBubble: false,
      isTrusted: true,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      target: activeEl,
      preventDefault() { ev.defaultPrevented = true },
      stopPropagation() { ev.cancelBubble = true },
      stopImmediatePropagation() { ev.cancelBubble = true },
      ...extra,
    }
    return ev
  }

  return {
    host,
    canvas,
    setLocked(el) { lockedEl = el; fire(docListeners, 'pointerlockchange', {}) },
    browserUnlock() { lockedEl = null; fire(docListeners, 'pointerlockchange', {}) },
    setHidden(v) { hidden = v; fire(docListeners, 'visibilitychange', {}) },
    setFocused(v) { focused = v; if (!v) fire(winListeners, 'blur', {}) },
    setActive(el) { activeEl = el },
    setRequestError(err) { requestError = err },
    get exitCalls() { return exitCalls },
    get requestCalls() { return requestCalls },
    keydown(code, extra) {
      const ev = makeKeyEvent(code, extra)
      fire(winListeners, 'keydown', ev, true)
      if (!ev.cancelBubble) fire(winListeners, 'keydown', ev, false)
      return ev
    },
    keyup(code) {
      const ev = makeKeyEvent(code)
      fire(winListeners, 'keyup', ev, true)
      return ev
    },
    pointerdown() { fire(winListeners, 'pointerdown', {}, true) },
    flushTasks() { while (tasks.length) tasks.shift()() },
    flushFrames() { while (frames.length) frames.shift()() },
  }
}

console.log('runtime-hsm-clock: standalone module boundaries & hygiene')

await check('runtime/app-hsm.ts and runtime/sim-clock.ts have zero SF-specific or main/ imports', () => {
  for (const file of ['app-hsm.ts', 'sim-clock.ts']) {
    const src = readRuntime(file)
    assert.doesNotMatch(src, /from\s+['"]\.\.\/(main|sf|bay|realm-ui|phone|minimap|street|delivery|living|play-hud|radio-tuner)/, `${file} imports no SF modules`)
    assert.doesNotMatch(src, /\bimport\s+/, `${file} has zero external runtime imports`)
  }
})

await check('zero direct document.exitPointerLock() callers remain outside runtime/app-hsm.ts', () => {
  const pageDir = fileURLToPath(new URL('../page', import.meta.url))
  const offenders = []
  for (const rel of walkTs(pageDir)) {
    if (rel === 'runtime/app-hsm.ts') continue
    const src = readPage(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    if (/\b(?:document|doc)\.exitPointerLock\b/.test(src)) offenders.push(rel)
  }
  assert.deepEqual(offenders, [], `direct exitPointerLock callers: ${offenders.join(', ')}`)
})

await check('legacy wall-clock Escape debounce hacks (50 ms / 80 ms) are removed from realm-ui, radio-tuner, and input', () => {
  assert.doesNotMatch(realmTs, /openedByUnlockAt|performance\.now\(\)\s*-\s*openedByUnlockAt\s*<\s*50/)
  assert.doesNotMatch(readPage('radio-tuner.ts'), /ignoringPointerUnlockCancel|setTimeout\(\(\)\s*=>\s*\{\s*ignoringPointerUnlockCancel\s*=\s*false\s*\},\s*80\)/)
  assert.doesNotMatch(readPage('input.ts'), /lastEscapeHandledAt|document\.exitPointerLock\s*=/)
})

console.log('runtime-hsm-clock: AppHsm pause gates & activity states')

await check('all 6 pause reasons are independently owned and never clobber each other', () => {
  const m = makeMockHost()
  const hsm = createAppHsm({ host: m.host, defaultLockTarget: m.canvas })
  assert.equal(hsm.activity, 'playing')
  assert.equal(hsm.simPaused, false)
  assert.equal(hsm.frameSuspended, false)

  hsm.setPauseReason('shell', true)
  hsm.setPauseReason('graphics-probe', true)
  assert.equal(hsm.activity, 'suspended')
  assert.equal(hsm.frameSuspended, true)
  assert.equal(hsm.renderPaused, true)

  // Clearing graphics-probe must NOT unsuspend the App Shell.
  hsm.setPauseReason('graphics-probe', false)
  assert.equal(hsm.frameSuspended, true)
  assert.equal(hsm.renderPaused, false)
  assert.equal(hsm.activity, 'suspended')

  // Settings apply & opaque map are independent too.
  hsm.setPauseReason('shell', false)
  hsm.setPauseReason('settings-apply', true)
  hsm.setPauseReason('opaque-map', true)
  assert.equal(hsm.renderPaused, true)
  assert.equal(hsm.opaqueCover, true)
  assert.equal(hsm.simPaused, true)
  hsm.setPauseReason('settings-apply', false)
  assert.equal(hsm.renderPaused, false)
  assert.equal(hsm.opaqueCover, true)
  assert.equal(hsm.simPaused, true)
  hsm.setPauseReason('opaque-map', false)
  assert.equal(hsm.simPaused, false)

  // Feedback modal pauses rendering & audio independently so typing stays at 60 fps (#1733).
  hsm.setPauseReason('feedback', true)
  assert.equal(hsm.renderPaused, true)
  assert.equal(hsm.simPaused, true)
  assert.equal(hsm.audioPaused, true)
  assert.equal(hsm.frameSuspended, false)
  hsm.setPauseReason('feedback', false)
  assert.equal(hsm.renderPaused, false)
  assert.equal(hsm.simPaused, false)

  // Device loss is terminal over all states.
  hsm.setPauseReason('lost', true)
  assert.equal(hsm.activity, 'lost')
  assert.equal(hsm.frameSuspended, true)
  assert.equal(hsm.simPaused, true)
  hsm.destroy()
})

await check('solo vs shared vs arrival modal pause rules', () => {
  const m = makeMockHost()
  const hsm = createAppHsm({ host: m.host, defaultLockTarget: m.canvas })
  const popSettings = hsm.pushModal({ id: 'settings', kind: 'settings', pausesSim: true })
  assert.equal(hsm.menuPaused, true)
  assert.equal(hsm.simPaused, true)
  assert.equal(hsm.audioPaused, true)

  // Arrival (not engaged): menu never freezes arrival camera.
  hsm.setEngaged(false)
  assert.equal(hsm.activity, 'arrival')
  assert.equal(hsm.menuPaused, false)
  assert.equal(hsm.simPaused, false)

  // Re-engaged in shared multiplayer: menu never pauses world simulation.
  hsm.setEngaged(true)
  hsm.setShared(true)
  assert.equal(hsm.menuPaused, false)
  assert.equal(hsm.simPaused, false)

  // Back to solo: pauses again until popped.
  hsm.setShared(false)
  assert.equal(hsm.menuPaused, true)
  popSettings()
  assert.equal(hsm.menuPaused, false)
  assert.equal(hsm.simPaused, false)
  hsm.destroy()
})

console.log('runtime-hsm-clock: Escape across every modal, car-entry, phone, map, radio, rebind & Studio')

await check('Escape on pointer-unlock opens Settings and swallows same-press companion keydown with zero wall-clock timers', () => {
  const m = makeMockHost()
  const hsm = createAppHsm({ host: m.host, defaultLockTarget: m.canvas })
  let settingsOpen = false
  let popSettings = null
  const openSettings = () => {
    if (settingsOpen) return false
    settingsOpen = true
    popSettings = hsm.pushModal({
      id: 'settings', kind: 'settings', priority: 5, pausesSim: true,
      onEscape: () => { closeSettings(); return true },
    })
    return true
  }
  const closeSettings = () => {
    settingsOpen = false
    popSettings?.(); popSettings = null
  }
  hsm.setSettingsEscapeHandler(() => openSettings())

  // Lock pointer -> user presses Escape -> browser unlocks pointer first.
  m.setLocked(m.canvas)
  m.browserUnlock()
  m.flushTasks()
  assert.equal(settingsOpen, true, 'pointer-unlock Escape opened Settings')

  // Browser also delivers the companion Escape keydown for the same press (even 500 ms later with no timer!).
  const companion = m.keydown('Escape')
  assert.equal(companion.defaultPrevented, true)
  assert.equal(settingsOpen, true, 'companion Escape keydown did not immediately close Settings')

  // Next physical Escape press (after keyup) closes Settings cleanly.
  m.keyup('Escape')
  m.keydown('Escape')
  assert.equal(settingsOpen, false, 'second Escape press closed Settings')

  // Also test: if browser never sends companion keydown, advancing one frame clears guard so next Escape closes Settings.
  m.setLocked(m.canvas)
  m.browserUnlock()
  m.flushTasks()
  assert.equal(settingsOpen, true)
  m.flushFrames()
  m.keydown('Escape')
  assert.equal(settingsOpen, false, 'next-frame Escape closes Settings when no companion keydown arrived')
  hsm.destroy()
})

await check('reverse browser order (Escape keydown before pointerlockchange) never double-triggers Escape', () => {
  const m = makeMockHost()
  const hsm = createAppHsm({ host: m.host, defaultLockTarget: m.canvas })
  let phoneOpen = true
  let settingsOpens = 0
  let popPhone = hsm.pushModal({
    id: 'phone', kind: 'phone', priority: 10, captureKeys: true, releasesPointerLock: false,
    onEscape: () => { phoneOpen = false; popPhone?.(); popPhone = null; return true },
  })
  hsm.setSettingsEscapeHandler(() => { settingsOpens++; return true })

  m.setLocked(m.canvas)
  // Browser sends keydown(Escape) FIRST, then pointerlockchange SECOND.
  m.keydown('Escape')
  assert.equal(phoneOpen, false, 'Escape closed Phone')
  m.browserUnlock()
  m.flushTasks()
  assert.equal(settingsOpens, 0, 'companion pointerlockchange did not open Settings after Phone closed')
  hsm.destroy()
})

await check('Escape keydown + keyup or rAF before deferred pointer-unlock task never opens and immediately closes Settings', () => {
  for (const interleave of ['keyup', 'raf']) {
    const m = makeMockHost()
    const hsm = createAppHsm({ host: m.host, defaultLockTarget: m.canvas })
    let settingsOpen = false
    let popSettings = null
    let openCalls = 0
    let closeCalls = 0
    hsm.setSettingsEscapeHandler(() => {
      if (settingsOpen) return false
      settingsOpen = true
      openCalls++
      popSettings = hsm.pushModal({
        id: 'settings', kind: 'settings', priority: 30, pausesSim: true,
        onEscape: () => {
          settingsOpen = false
          closeCalls++
          popSettings?.()
          popSettings = null
          return true
        },
      })
      return true
    })

    m.setLocked(m.canvas)
    // Browser unlocks first (schedules deferred task), then sends Escape keydown, then keyup or animation frame BEFORE deferred task runs.
    m.browserUnlock()
    m.keydown('Escape')
    assert.equal(settingsOpen, true, `[${interleave}] Escape keydown opened Settings`)
    if (interleave === 'keyup') m.keyup('Escape')
    else m.flushFrames()
    m.flushTasks()
    assert.equal(settingsOpen, true, `[${interleave}] deferred pointer-unlock task did not close Settings`)
    assert.equal(openCalls, 1, `[${interleave}] Settings opened exactly once`)
    assert.equal(closeCalls, 0, `[${interleave}] Settings closed zero times`)
    hsm.destroy()
  }
})

await check('stacked modals enforce Escape & key ownership across capture/bubble phases and support dynamic opaque predicates', () => {
  const m = makeMockHost()
  const hsm = createAppHsm({ host: m.host, defaultLockTarget: m.canvas })

  // 1. Capture-phase Phone underneath bubble-phase Map -> Escape closes Map, leaves Phone open!
  let phoneOpen = true
  let mapOpen = true
  let mapReady = false
  let popPhone = hsm.pushModal({
    id: 'phone', kind: 'phone', priority: 10, captureKeys: true, releasesPointerLock: false,
    onEscape: () => { phoneOpen = false; popPhone?.(); popPhone = null; return true },
  })
  let popMap = hsm.pushModal({
    id: 'map', kind: 'map', priority: 10, opaque: () => mapOpen && mapReady,
    onEscape: () => { mapOpen = false; popMap?.(); popMap = null; return true },
  })
  assert.equal(hsm.opaqueCover, false, 'dynamic opaque predicate stays false until map is ready')
  mapReady = true
  assert.equal(hsm.opaqueCover, true, 'dynamic opaque predicate turns true once map is ready')

  m.keydown('Escape')
  m.keyup('Escape')
  assert.equal(mapOpen, false, 'Escape closed topmost Map')
  assert.equal(phoneOpen, true, 'lower capture-phase Phone did NOT steal Escape from Map')
  assert.equal(hsm.opaqueCover, false, 'opaqueCover clears once Map closes')

  // 2. Bubble-phase Settings (priority 30) above Phone (priority 10) -> Escape closes Settings, leaves Phone open!
  let settingsOpen = true
  let popSettings = hsm.pushModal({
    id: 'settings', kind: 'settings', priority: 30, pausesSim: true,
    onEscape: () => { settingsOpen = false; popSettings?.(); popSettings = null; return true },
  })
  // 3. Terminal Lost modal (priority 100) above Settings -> Escape is blocked, Settings underneath stays open!
  const popLost = hsm.pushModal({ id: 'lost', kind: 'terminal', priority: 100, pausesSim: true })
  m.keydown('Escape')
  m.keyup('Escape')
  assert.equal(settingsOpen, true, 'terminal modal blocks Escape from closing Settings underneath')
  assert.equal(phoneOpen, true, 'terminal modal blocks Escape from reaching Phone underneath')
  popLost()

  m.keydown('Escape')
  m.keyup('Escape')
  assert.equal(settingsOpen, false, 'Settings closed once terminal modal popped')
  assert.equal(phoneOpen, true, 'Phone stayed open beneath Settings')

  // Next Escape closes Phone.
  m.keydown('Escape')
  m.keyup('Escape')
  assert.equal(phoneOpen, false, 'next Escape closed Phone')

  // Radial wheel pointer-unlock cancellation path: non-programmatic unlock cancels wheel cleanly.
  let wheelActive = true
  const offCancel = hsm.onPointerUnlockCancel(() => { wheelActive = false })
  m.setLocked(m.canvas)
  m.browserUnlock()
  assert.equal(wheelActive, false, 'non-programmatic pointer unlock cancels active radial wheel')
  m.flushTasks()
  offCancel()
  hsm.destroy()
})

await check('programmatic releasePointerLock (Radio Tuner, Phone, Quick Menu, Map) never fires cancel or opens Settings', () => {
  const m = makeMockHost()
  const hsm = createAppHsm({ host: m.host, defaultLockTarget: m.canvas })
  let cancels = 0
  let settingsOpens = 0
  hsm.onPointerUnlockCancel(() => { cancels++ })
  hsm.setSettingsEscapeHandler(() => { settingsOpens++; return true })

  m.setLocked(m.canvas)
  assert.equal(hsm.releasePointerLock('radio-tuner'), true)
  assert.equal(hsm.pointerLock, 'releasing')
  // Async browser pointerlockchange arrives later.
  m.flushTasks()
  assert.equal(hsm.pointerLock, 'unlocked')
  assert.equal(cancels, 0, 'programmatic unlock never fires non-programmatic cancel')
  assert.equal(settingsOpens, 0, 'programmatic unlock never opens Settings')
  hsm.destroy()
})

await check('Escape priority across Settings Rebind, Phone, Quick Menu, Radio Tuner, Map, Car Entry, and Studio KeyGate', () => {
  const m = makeMockHost()
  const hsm = createAppHsm({ host: m.host, defaultLockTarget: m.canvas })
  const log = []

  // 1. Settings + Rebind (priority 30 > Settings priority 5): first Esc cancels rebind, second closes Settings.
  let settingsOpen = true
  let rebinding = true
  const popSettings = hsm.pushModal({
    id: 'settings', kind: 'settings', priority: 5, pausesSim: true,
    onEscape: () => { settingsOpen = false; popSettings(); log.push('close:settings'); return true },
  })
  const popRebind = hsm.pushModal({
    id: 'settings-rebind', kind: 'settings-rebind', priority: 30, captureKeys: true, releasesPointerLock: false,
    onKeyDown: (e) => {
      if (e.code === 'Escape') { rebinding = false; popRebind(); e.preventDefault(); e.stopImmediatePropagation(); log.push('cancel:rebind'); return true }
      return false
    },
  })
  m.keydown('Escape')
  assert.equal(rebinding, false)
  assert.equal(settingsOpen, true, 'Esc in rebind does not close Settings')
  m.keyup('Escape')
  m.keydown('Escape')
  assert.equal(settingsOpen, false, 'next Esc closes Settings')
  m.keyup('Escape')

  // 2. Quick Menu, Radio Tuner, Phone each consume Escape without opening Settings.
  let settingsOpens = 0
  hsm.setSettingsEscapeHandler(() => { settingsOpens++; log.push('open:settings'); return true })
  for (const kind of ['quick-menu', 'radio-tuner', 'phone']) {
    let open = true
    const pop = hsm.pushModal({
      id: kind, kind, priority: 10, captureKeys: kind !== 'radio-tuner',
      onEscape: () => { open = false; pop(); log.push(`close:${kind}`); return true },
    })
    m.keydown('Escape')
    m.keyup('Escape')
    assert.equal(open, false, `Escape closed ${kind}`)
    assert.equal(settingsOpens, 0, `Escape closing ${kind} never opened Settings`)
  }

  // 3. Fullscreen Map blocks Settings Escape.
  const popMap = hsm.pushModal({ id: 'map', kind: 'map', opaque: true })
  assert.equal(hsm.canOpenSettingsOnEscape(), false)
  m.keydown('Escape')
  m.keyup('Escape')
  assert.equal(settingsOpens, 0, 'Map blocks Settings Escape')
  popMap()

  // 4. Car Entry pointer-escape aborts car entry without opening Settings.
  let carEntryAborted = false
  const offCarEntry = hsm.onPointerEscape(() => { carEntryAborted = true; log.push('abort:car-entry'); return true })
  m.setLocked(m.canvas)
  m.browserUnlock()
  m.flushTasks()
  assert.equal(carEntryAborted, true, 'pointer-unlock Escape aborted car entry')
  assert.equal(settingsOpens, 0, 'car-entry abort did not open Settings')
  offCarEntry()

  // 5. Studio / App Shell KeyGate (`setShut(true)`) intercepts Escape and shields the game.
  const gate = createKeyGate(m.host, hsm)
  let studioEscapes = 0
  gate.addEventListener('keydown', (e) => { if (e.code === 'Escape') studioEscapes++ }, true)
  gate.setShut(true)
  m.keydown('Escape')
  m.keyup('Escape')
  assert.equal(studioEscapes, 1, 'Studio key gate received Escape while shut')
  assert.equal(settingsOpens, 0, 'game never received Escape while Studio key gate shut')
  gate.setShut(false)

  // 6. Plain playing state: Escape opens Settings.
  m.keydown('Escape')
  assert.equal(settingsOpens, 1)
  assert.deepEqual(log, ['cancel:rebind', 'close:settings', 'close:quick-menu', 'close:radio-tuner', 'close:phone', 'abort:car-entry', 'open:settings'])
  hsm.destroy()
})

await check('Alt-Tab / blur during pointer unlock never opens Settings, and requestPointerLock rejection fails soft', async () => {
  const m = makeMockHost()
  const hsm = createAppHsm({ host: m.host, defaultLockTarget: m.canvas })
  let settingsOpens = 0
  let lockErrors = 0
  hsm.setSettingsEscapeHandler(() => { settingsOpens++; return true })
  hsm.onPointerLockError(() => { lockErrors++ })

  m.setLocked(m.canvas)
  m.setFocused(false)
  m.browserUnlock()
  m.flushTasks()
  assert.equal(settingsOpens, 0, 'blur/Alt-Tab unlock never opens Settings')

  m.setRequestError(new Error('SecurityError: user gesture required'))
  const ok = await hsm.requestPointerLock(m.canvas)
  assert.equal(ok, false)
  assert.equal(lockErrors, 1, 'rejected requestPointerLock notifies onPointerLockError cleanly')
  hsm.destroy()
})

await check('failed/unsupported releasePointerLock never jams releasing state, stale modal disposers ignore re-pushed modals, and Studio resume refreshes opaque-map', () => {
  // 1. Host without exitPointerLock or throwing exitPointerLock never leaves pointerLock stuck in 'releasing'.
  let lockedEl = { id: 'c' }
  let throwExit = false
  let hasExit = false
  const listeners = new Map()
  const host = {
    addEventListener: (t, fn) => { listeners.set(t, fn) },
    docAddEventListener: (t, fn) => { listeners.set(`doc:${t}`, fn) },
    getPointerLockElement: () => lockedEl,
    get exitPointerLock() {
      if (!hasExit) return undefined
      return () => { if (throwExit) throw new Error('blocked') }
    },
    isHidden: () => false,
    hasFocus: () => true,
  }
  const hsm = createAppHsm({ host })
  assert.equal(hsm.releasePointerLock('test'), false, 'missing exitPointerLock returns false')
  assert.equal(hsm.pointerLock, 'locked', 'missing exitPointerLock does not mark releasing')
  hasExit = true
  throwExit = true
  assert.equal(hsm.releasePointerLock('test'), false, 'throwing exitPointerLock returns false')
  assert.equal(hsm.pointerLock, 'locked', 'throwing exitPointerLock clears releasing flag')

  // 2. Stale modal disposer does not remove a newly re-pushed modal with the same id.
  const disposeFirst = hsm.pushModal({ id: 'panel', kind: 'dialog', pausesSim: true, releasesPointerLock: false })
  assert.equal(hsm.popModal('panel'), true)
  const disposeSecond = hsm.pushModal({ id: 'panel', kind: 'dialog', pausesSim: true, releasesPointerLock: false })
  disposeFirst()
  assert.equal(hsm.hasModal('panel'), true, 'stale disposer does not remove re-pushed modal with same id')
  disposeSecond()
  assert.equal(hsm.hasModal('panel'), false)

  // 3. Studio round-trip after closing an opaque map refreshes opaque-map pause reason cleanly.
  hsm.setPauseReason('opaque-map', true)
  assert.equal(hsm.audioPaused, true)
  hsm.setPauseReason('shell', true)
  // Map closed while suspended; on resume, refreshing opaque-map clears audioPaused unless another reason remains.
  hsm.setPauseReason('opaque-map', false)
  hsm.setPauseReason('shell', false)
  assert.equal(hsm.audioPaused, false, 'audio resumes after Studio round-trip when map was closed')
  hsm.setPauseReason('manual', true)
  hsm.setPauseReason('shell', true)
  hsm.setPauseReason('shell', false)
  assert.equal(hsm.audioPaused, true, 'leaving manual pause active keeps audio paused across Studio round-trip')

  // 4. Pointer-unlock Escape closing a modal (e.g. manual radio tuner) arms companion guard so companion keydown does not also open Settings,
  //    and pushing a new modal cancels any earlier pending deferred pointer-unlock.
  const m2 = makeMockHost()
  const hsm2 = createAppHsm({ host: m2.host, defaultLockTarget: m2.canvas })
  let tunerOpen = true
  let settingsOpens2 = 0
  let popTuner = hsm2.pushModal({
    id: 'radio-tuner', kind: 'radio-tuner', priority: 10, releasesPointerLock: false,
    onEscape: () => { tunerOpen = false; popTuner?.(); popTuner = null; return true },
  })
  hsm2.setSettingsEscapeHandler(() => { settingsOpens2++; return true })
  m2.setLocked(m2.canvas)
  m2.browserUnlock()
  m2.flushTasks()
  assert.equal(tunerOpen, false, 'pointer-unlock Escape closed radio tuner')
  m2.keydown('Escape')
  assert.equal(settingsOpens2, 0, 'companion Escape keydown after modal close did not open Settings')
  m2.keyup('Escape')

  // Opening a modal cancels an earlier deferred pointer-unlock task so the new modal is not immediately dismissed.
  m2.setLocked(m2.canvas)
  m2.browserUnlock()
  let newTunerOpen = true
  const popNewTuner = hsm2.pushModal({
    id: 'radio-tuner', kind: 'radio-tuner', priority: 10, releasesPointerLock: false,
    onEscape: () => { newTunerOpen = false; return true },
  })
  m2.flushTasks()
  assert.equal(newTunerOpen, true, 'deferred unlock from before modal push does not dismiss newly opened modal')
  popNewTuner()
  hsm2.destroy()
  hsm.destroy()
})

console.log('runtime-hsm-clock: SimClock monotonicity, pause & slow-mo invariance')

await check('SimClock freezes completely while paused and resumes without jumps', () => {
  let wall = 1000
  const clock = createSimClock({ epochSec: 500, nowWallMs: () => wall })
  setActiveSimClock(clock)

  // Advance 10 frames at 60 Hz.
  for (let i = 0; i < 10; i++) {
    wall += 16
    clock.step(0.016, wall)
  }
  const simBefore = clock.simTime
  const msBefore = clock.nowMs()
  const worldBefore = clock.now()
  const playBefore = clock.playNowMs()
  assert.ok(Math.abs(simBefore - 0.16) < 1e-9)
  assert.ok(Math.abs(msBefore - 160) < 1e-6)
  assert.ok(Math.abs(worldBefore - 500.16) < 1e-9)
  assert.equal(playClock.now(), playBefore, 'playClock singleton delegates to active SimClock')

  // Pause for 10 full seconds of wall time across 100 frames.
  clock.setPaused(true, wall)
  for (let i = 0; i < 100; i++) {
    wall += 100
    const stepped = clock.step(0.1, wall)
    assert.equal(stepped, 0)
  }
  assert.equal(clock.simTime, simBefore, 'simTime invariant across pause')
  assert.equal(clock.nowMs(), msBefore, 'simTimeMs invariant across pause')
  assert.equal(clock.now(), worldBefore, 'worldTime invariant across pause')
  assert.equal(clock.playNowMs(), playBefore, 'playTimeMs invariant across solo pause')
  assert.equal(clock.rate, 0)

  // Resume and step 1 frame: advances by exact dt with zero jump.
  clock.setPaused(false, wall)
  wall += 16
  const dtResumed = clock.step(0.016, wall)
  assert.ok(Math.abs(dtResumed - 0.016) < 1e-9)
  assert.ok(Math.abs(clock.simTime - (simBefore + 0.016)) < 1e-9)
  assert.equal(clock.playNowMs(), playBefore + 16)
})

await check('SimClock composes tempo, spell, racing, wheel, and custom rate channels cleanly and guards NaN/Inf/step-cap', () => {
  let wall = 0
  const clock = createSimClock({ maxDt: 0.1, nowWallMs: () => wall })

  clock.setRate('tempo', 0.5)
  clock.setRate('spell', 0.4)
  clock.setRate('racing', 0.35)
  clock.setRate('wheel', 0.25)
  const expectedRate = 0.5 * 0.4 * 0.35 * 0.25
  assert.ok(Math.abs(clock.rate - expectedRate) < 1e-12)

  // Large dt (2.5 s hitch) is clamped to maxDt (0.1 s) before scaling.
  const dt = clock.step(2.5, (wall += 2500))
  assert.equal(clock.rawDt, 0.1)
  assert.ok(Math.abs(dt - 0.1 * expectedRate) < 1e-12)

  // Pause zeroes `rate` while preserving `unpausedRate`.
  clock.setPaused(true, wall)
  assert.equal(clock.rate, 0)
  assert.ok(Math.abs(clock.unpausedRate - expectedRate) < 1e-12)
  clock.setPaused(false, wall)

  // NaN / Infinity / negative guards.
  const before = clock.simTime
  assert.equal(clock.step(NaN, wall), 0)
  assert.equal(clock.step(-1, wall), 0)
  assert.equal(clock.step(Infinity, wall), 0)
  assert.equal(clock.simTime, before)

  clock.setRate('spell', NaN)
  assert.equal(clock.getRate('spell'), 1)
  clock.setRate('spell', -3)
  assert.equal(clock.getRate('spell'), 0)

  // Shared/multiplayer clock overrides `worldTime` and never holds `playTimeMs` on solo menu pause.
  let serverSec = 1234.5
  clock.setShared(true, () => serverSec, wall)
  clock.setPaused(true, wall)
  const play0 = clock.playNowMs()
  wall += 500
  assert.equal(clock.now(), 1234.5)
  assert.equal(clock.playNowMs(), play0 + 500, 'shared world keeps play clock running')

  // Rewind delta moves `worldCursor` / `worldTime` while keeping monotonic `simTime` / `nowMs()` non-decreasing and updating frame delta telemetry.
  const simBeforeRewind = clock.simTime
  const msBeforeRewind = clock.nowMs()
  clock.setShared(false, null, wall)
  clock.setPaused(false, wall)
  clock.setRate('tempo', 1)
  clock.setRate('spell', 1)
  clock.setRate('racing', 1)
  clock.setRate('wheel', 1)
  clock.step(0.1, (wall += 100))
  const afterStepSim = clock.simTime
  const afterStepCursor = clock.worldCursor
  clock.applyRewindDelta(-0.06, 0.016, (wall += 16))
  assert.equal(clock.simTime, afterStepSim, 'simTime never goes backwards during rewind')
  assert.equal(clock.nowMs(), afterStepSim * 1000, 'nowMs() stays strictly monotonic during rewind')
  assert.ok(clock.simTime > simBeforeRewind && clock.nowMs() > msBeforeRewind)
  assert.ok(Math.abs(clock.worldCursor - (afterStepCursor - 0.06)) < 1e-9, 'worldCursor moves backwards during rewind')
  assert.ok(Math.abs(clock.rawDt - 0.016) < 1e-9, 'rewind updates rawDt telemetry')
  assert.equal(clock.dt, 0, 'rewind resets stale positive step dt to 0')

  // Forward live recording deltas through `applyRewindDelta` advance both monotonic `simTime` and `worldCursor`.
  clock.applyRewindDelta(0.032, 0.032, (wall += 32))
  assert.ok(Math.abs(clock.simTime - (afterStepSim + 0.032)) < 1e-9, 'positive live delta advances monotonic simTime')
  assert.ok(Math.abs(clock.worldCursor - (afterStepCursor - 0.06 + 0.032)) < 1e-9, 'positive live delta advances worldCursor')
  assert.ok(Math.abs(clock.dt - 0.032) < 1e-9, 'positive live delta updates dt telemetry')

  const simAfterLive = clock.simTime
  clock.applyRewindDelta(-999, 0.016, (wall += 16))
  assert.equal(clock.worldCursor, 0, 'worldCursor clamps cleanly at 0 on large rewind')
  assert.equal(clock.simTime, simAfterLive, 'monotonic simTime remains untouched even when worldCursor clamps at 0')
})

console.log(failures.length ? `runtime-hsm-clock: ${failures.length} of ${checks} failed: ${failures.join('; ')}` : `runtime-hsm-clock: ${checks} checks passed`)
process.exit(failures.length ? 1 : 0)
