import assert from 'node:assert/strict'
import test from 'node:test'
import { ball } from '../page/edits.ts'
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
  assert.deepEqual(await parseSnapshotUrl(url), snapshot)
  assert.deepEqual(await parseSnapshotUrl(new URL(url).hash.replace('#snap=', '#world=')), snapshot)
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
