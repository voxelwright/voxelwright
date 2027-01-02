import assert from 'node:assert/strict'
import test from 'node:test'
import { DecalRingBuffer } from '../page/decals.ts'
import { ball } from '../page/edits.ts'
import { bindPillarHotkeys, isPillarHotkeyBlocked, nextLookTheme } from '../page/pillars-loop.ts'
import { formatBulletin } from '../page/radio-ui.ts'
import { buildDirectorCommand, formatClone, formatExtraction, parseSnapshotUrl, snapshotUrl } from '../page/pillars-ui.ts'

test('scanner preserves the headline and district and labels hop counts', () => {
  const item = { district: 'Mission', hops: 1, headline: '<signal>' }
  assert.deepEqual(formatBulletin(item), { district: 'Mission', witness: '1 witness hop', headline: '<signal>' })
  assert.equal(formatBulletin({ ...item, hops: 0 }).witness, '0 witness hops')
})

test('snapshot links carry validated edits and rules and accept the original hash', async () => {
  const snapshot = { edits: [ball(1, 2, 3, 2, 1)], look: 'night', physics: { gravityScale: 1, restitution: 0, timeScale: 1 },
    rules: [{ kind: 'timedScore', interval: 2, points: 5 }] }
  const url = await snapshotUrl('https://world.example/play?sf#old', snapshot)
  assert.match(url, /^https:\/\/world\.example\/play\?sf#snap=v1\./)
  // A snapshot that names no building release comes back saying so (#2580).
  const unbound = { ...snapshot, buildingRelease: null }
  assert.deepEqual(await parseSnapshotUrl(url), unbound)
  assert.deepEqual(await parseSnapshotUrl(new URL(url).hash.replace('#snap=', '#world=')), unbound)
  const bound = { ...snapshot, buildingRelease: '0123456789abcdef'.repeat(4) }
  const boundUrl = await snapshotUrl('https://world.example/play?sf#old', bound)
  assert.match(boundUrl, /^https:\/\/world\.example\/play\?sf#snap=v2\./)
  assert.deepEqual(await parseSnapshotUrl(boundUrl), bound)
  await assert.rejects(parseSnapshotUrl('#other=abc'))
  await assert.rejects(parseSnapshotUrl('#snap=v1.invalid'))
})

test('director buttons produce validated wire commands', () => {
  const target = { x: -2, z: 4, yaw: 1, signal: 3 }
  assert.deepEqual(buildDirectorCommand('ramp', target), { kind: 'spawn-ramp', x: -2, z: 4, yaw: 1 })
  assert.deepEqual(buildDirectorCommand('signal', target), { kind: 'flip-signal', signal: 3 })
  assert.deepEqual(buildDirectorCommand('timeBubble', target), { kind: 'time-bubble', x: -2, z: 4, seconds: 5, radius: 4 })
  assert.deepEqual(buildDirectorCommand('portal', target), { kind: 'open-portal-ahead', metres: 6 })
  assert.equal(buildDirectorCommand('signal', { ...target, signal: -1 }), null)
  assert.equal(buildDirectorCommand('ramp', { ...target, yaw: Infinity }), null)
})

test('extraction counts down to zero', () => {
  assert.equal(formatExtraction({ phase: 'Boarding', remaining: 1.2 }), 'Extraction · Boarding · 2 s')
  assert.equal(formatExtraction({ phase: 'Complete', remaining: -1 }), 'Extraction · Complete · 0 s')
})

test('clone progress follows recording capacity or playback clip length', () => {
  assert.deepEqual(formatClone({ state: 'recording', duration: 5, playhead: 0 }), { label: 'recording · 5.0 / 10 s', progress: 0.5 })
  assert.equal(formatClone({ state: 'playing', duration: 4, playhead: 1 }).progress, 0.25)
  assert.equal(formatClone({ state: 'paused', duration: 0, playhead: NaN }).progress, 0)
})

test('nextLookTheme cycles cleanly across all themes', () => {
  const seq = []
  let cur = 'natural'
  for (let i = 0; i < 7; i++) {
    cur = nextLookTheme(cur)
    seq.push(cur)
  }
  assert.deepEqual(seq, ['spiderverse', 'ghibli', 'noir', 'blueprint', 'retro16', 'retrowave', 'natural'])
})

test('bindPillarHotkeys handles Shift+L/K/B/P, ignores editable/dialog focus, and unregisters cleanly', () => {
  const listeners = new Set()
  const host = {
    addEventListener(type, fn, capture) {
      assert.equal(type, 'keydown')
      assert.equal(capture, true)
      listeners.add(fn)
    },
    removeEventListener(type, fn, capture) {
      assert.equal(type, 'keydown')
      assert.equal(capture, true)
      listeners.delete(fn)
    },
  }
  const doc = { activeElement: null, querySelector: () => null }
  const fired = []
  const unbind = bindPillarHotkeys({
    cycleLook: () => fired.push('look'),
    toggleSnapshots: () => fired.push('snapshots'),
    toggleCreationBar: () => fired.push('creation'),
    capturePhoto: () => fired.push('photo'),
  }, host, doc)

  const dispatch = (overrides = {}) => {
    let prevented = false
    let stopped = false
    const ev = {
      code: 'KeyL',
      shiftKey: true,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      repeat: false,
      defaultPrevented: false,
      target: null,
      preventDefault() { prevented = true },
      stopImmediatePropagation() { stopped = true },
      ...overrides,
    }
    for (const fn of [...listeners]) fn(ev)
    return { prevented, stopped }
  }

  for (const [code, label] of [['KeyL', 'look'], ['KeyK', 'snapshots'], ['KeyB', 'creation'], ['KeyP', 'photo']]) {
    const r = dispatch({ code })
    assert.equal(r.prevented, true, `${code} prevented default`)
    assert.equal(r.stopped, true, `${code} stopped immediate propagation`)
    assert.equal(fired.at(-1), label)
  }

  // Non-shift, modified, or repeat presses are ignored.
  assert.equal(dispatch({ code: 'KeyL', shiftKey: false }).prevented, false)
  assert.equal(dispatch({ code: 'KeyL', ctrlKey: true }).prevented, false)
  assert.equal(dispatch({ code: 'KeyK', repeat: true }).prevented, false)
  assert.equal(fired.length, 4)

  // Strictly ignored inside INPUT / TEXTAREA / SELECT / isContentEditable / open <dialog>.
  for (const target of [
    { tagName: 'INPUT' },
    { tagName: 'TEXTAREA' },
    { tagName: 'SELECT' },
    { tagName: 'DIV', isContentEditable: true },
    { tagName: 'BUTTON', closest: (sel) => (sel === 'dialog[open]' ? {} : null) },
    { tagName: 'DIALOG', open: true },
  ]) {
    assert.equal(isPillarHotkeyBlocked(target, doc), true)
    assert.equal(dispatch({ code: 'KeyL', target }).prevented, false)
  }
  doc.querySelector = (sel) => (sel === 'dialog[open]' ? {} : null)
  assert.equal(isPillarHotkeyBlocked(null, doc), true)
  assert.equal(dispatch({ code: 'KeyB' }).prevented, false)
  doc.querySelector = () => null
  assert.equal(fired.length, 4)

  // Unregister cleans up listener completely.
  unbind()
  assert.equal(listeners.size, 0)
  dispatch({ code: 'KeyP' })
  assert.equal(fired.length, 4)
})

test('DecalRingBuffer.add aliases blastScorch, guards unknown kinds, and validates position before mutating', () => {
  const ring = new DecalRingBuffer(4)
  const idAlias = ring.add({
    kind: 'blastScorch',
    position: [10, 20, 30],
    normal: [0, 1, 0],
    halfWidth: 8,
  })
  assert.equal(idAlias, 1)
  assert.equal(ring.count, 1)
  assert.equal(ring.list()[0].kind, 'scorch')

  const idUnknown = ring.add({
    kind: 'totallyUnknownKind',
    position: [1, 2, 3],
    normal: [0, 1, 0],
    halfWidth: 5,
  })
  assert.equal(idUnknown, 2)
  assert.equal(ring.count, 2)
  const unknownItem = ring.list().find((d) => d.id === idUnknown)
  assert.equal(unknownItem.kind, 'scorch')
  assert.deepEqual(unknownItem.color, [0.06, 0.05, 0.05])

  // Malformed position rejects with RangeError before mutating count / totalAdded / evicted.
  for (const badPos of [undefined, null, [], [1, 2], [1, NaN, 3], [Infinity, 0, 0], ['1', '2', '3']]) {
    assert.throws(
      () => ring.add({ kind: 'scorch', position: badPos, normal: [0, 1, 0], halfWidth: 6 }),
      RangeError,
    )
  }
  assert.equal(ring.count, 2)
  assert.equal(ring.totalAdded, 2)
  assert.equal(ring.evicted, 0)
})
