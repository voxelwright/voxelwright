import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import type { Page } from 'playwright'
import { controls, parseAction, play } from './first-play.ts'

const wait = { type: 'wait', ms: 1 }
const quit = { type: 'quit' }
const line = (a: unknown) => JSON.stringify(a) + '\n'

test('accepts screen coordinates, physical codes, deltas and time at their limits', () => {
  for (const action of [
    { type: 'move', x: 0, y: 719 }, { type: 'click', x: 1279, y: 0, button: 'right', ms: 3000 },
    { type: 'click' }, { type: 'turn', dx: -600, dy: 340 }, { type: 'turn', dx: 600, dy: -340 },
    { type: 'hold', keys: ['ShiftLeft', 'KeyW', 'Digit1', 'Space'], ms: 1 }, wait, quit,
  ]) assert.deepEqual(parseAction(line(action)), action)
})

test('rejects malformed, privileged, duplicate, out-of-range and extra fields', () => {
  for (const raw of ['', '{}', 'null', '[]', 'broken', '{"type":"wait","ms":1e999}']) assert.equal(parseAction(raw), null)
  for (const action of [
    { type: 'click', selector: '#hud' }, { type: 'click', x: 50 }, { type: 'click', button: 'middle' },
    { type: 'click', ms: null }, { type: 'move', x: -1, y: 0 }, { type: 'move', x: 0, y: 720 },
    { type: 'click', x: 1280, y: 0 }, { type: 'turn', dx: 601, dy: 0 }, { type: 'turn', dx: 0, dy: -341 },
    { ...wait, ms: '200' }, { ...wait, ms: 0 }, { ...wait, ms: 1.5 }, { ...wait, ms: 3001 },
    ...[[], ['KeyW', 'KeyW'], ['F2'], ['MetaLeft'], ['ControlLeft', 'KeyI'], ['KeyAA'], [null],
      ['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE']].map(keys => ({ type: 'hold', keys, ms: 1 })),
    ...['pickTool', 'lookDelta', 'teleport', 'snapshot', 'eval', 'camera', 'explore'].map(type => ({ type })),
    { ...quit, url: 'https://example.invalid' }, { ...wait, tool: 1 },
  ]) assert.equal(parseAction(line(action)), null, line(action))
})

test('sends ordinary button presses, relative movement and chords with releases in reverse order', async () => {
  const events: string[] = []
  const act = controls({
    keyboard: { async down(k) { events.push('+' + k) }, async up(k) { events.push('-' + k) } },
    mouse: {
      async move(x, y) { events.push(`${x},${y}`) },
      async down(opts) { events.push('+' + opts?.button) }, async up(opts) { events.push('-' + opts?.button) },
    },
  }, new AbortController().signal)
  await act({ type: 'move', x: 610, y: 320 })
  await act({ type: 'turn', dx: 30, dy: -10 })
  await act({ type: 'click', button: 'right', ms: 1 })
  await act({ type: 'click', x: 300, y: 210, ms: 1 })
  await act({ type: 'hold', keys: ['ShiftLeft', 'KeyW'], ms: 1 })
  assert.deepEqual(events, ['610,320', '640,310', '+right', '-right', '300,210', '+left', '-left', '+ShiftLeft', '+KeyW', '-KeyW', '-ShiftLeft'])
})

test('a free cursor stops at the edge of the screen, and a click without a place still lands on it', async () => {
  const events: string[] = []
  const act = controls({
    keyboard: { async down() {}, async up() {} },
    mouse: { async move(x, y) { events.push(`${x},${y}`) }, async down() { events.push('down') }, async up() { events.push('up') } },
  }, new AbortController().signal)
  const click = { type: 'click', ms: 1 } as const, turn = { type: 'turn', dx: 600, dy: -340 } as const
  await act({ type: 'click', x: 1100, y: 200, ms: 1 })
  await act(turn)
  await act(click)
  assert.deepEqual(events.splice(0), ['1100,200', 'down', 'up', '1279,0', 'down', 'up'])
  // Locked it turns on past the edge. Let go of out there, the next click brings it back first.
  await act(turn, true)
  await act(click, true)
  await act(click)
  assert.deepEqual(events.splice(0), ['1879,-340', 'down', 'up', '1279,0', 'down', 'up'])
  // A turn made first starts from that edge, so none of it is lost.
  await act(turn, true)
  await act({ type: 'turn', dx: -100, dy: 50 })
  assert.deepEqual(events, ['1879,-340', '1179,50'])
})

test('the driver tells the controls whether the page holds the mouse', async t => {
  const { session, input } = fixture(t)
  const open = session.open!, told: unknown[] = []
  const lock = [false, true, true, false]
  session.open = async (...args) => ({ ...await open(...args), act: async (a, locked) => { told.push([a.type, locked]) }, locked: async () => lock.shift()! })
  const turn = { type: 'turn', dx: 600, dy: 0 }
  const click = { type: 'click', ms: 1 }
  input.end([turn, turn, click, click, wait, quit].map(line).join(''))
  await play(session)
  assert.deepEqual(told, [['turn', false], ['turn', true], ['click', true], ['click', false], ['wait', false]])
})

test('a partial chord failure still releases earlier keys', async () => {
  const released: string[] = []
  const act = controls({
    keyboard: { async down(k) { if (k === 'KeyW') throw Error('down') }, async up(k) { released.push(k) } },
    mouse: { async move() {}, async down() {}, async up() {} },
  }, new AbortController().signal)
  await assert.rejects(act({ type: 'hold', keys: ['ShiftLeft', 'KeyW'], ms: 5 }), /down/)
  assert.deepEqual(released, ['ShiftLeft'])
})

type Session = Parameters<typeof play>[0]
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'first-play-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dist = join(root, 'dist'), out = join(root, 'run'), sf = join(dist, 'sf')
  const release = createHash('sha256').update('{}').digest('hex')
  const manifest = `releases/${release}/manifest.json`
  mkdirSync(join(sf, 'releases', release), { recursive: true })
  writeFileSync(join(sf, manifest), '{}')
  writeFileSync(join(sf, 'current.json'), JSON.stringify({ release, manifest }))
  const html = JSON.stringify({ commit: 'abc123456789', release })
  writeFileSync(join(sf, 'index.html'), html)
  const input = new PassThrough(), stop = new AbortController()
  const replies: unknown[] = [], actions: unknown[] = [], closed: string[] = []
  const open: Session['open'] = async (_, stack) => {
    for (const item of ['turn', 'site', 'browser']) stack.defer(() => { closed.push(item) })
    return { act: async a => { actions.push(a) }, frame: async () => Buffer.from('frame'), locked: async () => false }
  }
  const log = join(out, 'inputs.jsonl')
  const read = () => readFileSync(log, 'utf8').trim().split('\n').map(row => JSON.parse(row))
  const session: Session = { dist, out, input, open, stop, emit: r => replies.push(r) }
  return { session, replies, actions, closed, read, log, release, html, input, out, sf, stop }
}

test('records the pinned build, ordered actions and full frame paths privately, with no invalid payloads', async t => {
  const { session, replies, actions, closed, read, log, release, html, input, out } = fixture(t)
  input.write('{"type":"wa')
  input.end('it","ms":1}\n' + line({ type: 'eval', text: 'untrusted' }) + line(quit) + line(wait))
  await play(session)
  assert.deepEqual(actions, [wait])
  const frame = (n: number) => ({ status: 'ok', frame: join(out, `000${n}.png`) })
  assert.deepEqual(replies, [frame(0), frame(1), { status: 'invalid' }])
  const rows = read()
  assert.equal(rows[0].build.release, release)
  assert.equal(rows[0].build.commit, 'abc123456789')
  assert.equal(rows[0].build.indexSha256, createHash('sha256').update(html).digest('hex'))
  assert.ok(rows.every((row, i) => row.ms >= (rows[i - 1]?.ms ?? 0)))
  assert.deepEqual(rows.slice(1).map(({ ms, ...event }) => event), [
    { frame: '0000.png' }, { action: wait }, { frame: '0001.png' }, { invalid: true }, { action: quit }, { end: 'quit', phase: 'input' },
  ])
  assert.equal(statSync(out).mode & 0o777, 0o700)
  for (const path of [log, frame(0).frame, frame(1).frame]) assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual(closed, ['browser', 'site', 'turn'])
  await assert.rejects(play(session), /EEXIST/)
  assert.deepEqual(read(), rows)
})

test('a locked click preserves the aim after long turns and logs only effective input', async t => {
  const { session, actions, input, read } = fixture(t)
  const open = session.open!
  const lock = [false, true, true, true, true, true, true, false]
  session.open = async (...args) => ({ ...await open(...args), locked: async () => lock.shift()! })
  const click = { type: 'click', x: 640, y: 360, ms: 16, button: 'right' }
  const turn = { type: 'turn', dx: 600, dy: 0 }
  const turns = Array(4).fill(turn)
  const move = { type: 'move', x: 10, y: 20 }
  input.end([click, ...turns, click, move, move, quit].map(line).join(''))
  await play(session)
  assert.deepEqual(actions, [click, ...turns, { type: 'click', ms: 16, button: 'right' }, move])
  assert.deepEqual(read().filter(row => row.action).map(row => row.action), [...actions, quit])
  assert.equal(read().filter(row => row.invalid).length, 1)
})

test('the full map and the open report can be captured while the world is paused', async () => {
  const { screenFrame } = await import('./first-play.ts')
  const engine = { map: { opaque: true }, feedback: { isOpen: false, isCapturing: false } }
  const page = {
    evaluate: (fn: () => boolean) => runInNewContext('(' + fn.toString() + ')()', { engine }),
    screenshot: async () => Buffer.from('overlay'),
  } as unknown as Page
  let attempts = 0
  const stalled = async () => { attempts++; throw Error('shotBuffer: the page drew no new frame in 15 s') }
  assert.equal(String(await screenFrame(page, stalled)), 'overlay')
  engine.map.opaque = false
  engine.feedback.isOpen = true
  assert.equal(String(await screenFrame(page, stalled)), 'overlay')
  assert.equal(attempts, 0)
  engine.feedback.isCapturing = true
  await assert.rejects(screenFrame(page, stalled), /no new frame/)
  engine.feedback.isOpen = false
  await assert.rejects(screenFrame(page, stalled), /no new frame/)
  assert.equal(String(await screenFrame(page, async () => {
    engine.map.opaque = true
    return stalled()
  })), 'overlay')
  engine.map.opaque = false
  await assert.rejects(screenFrame(page, async () => {
    engine.map.opaque = true
    throw Error('GPU lost')
  }), /GPU lost/)
})

for (const reason of ['eof', 'idle', 'deadline', 'limit', 'disconnect', 'oversize', 'capture', 'open']) {
  test(`${reason} ends the attempt and closes acquired resources`, async t => {
    const { session, closed, read, input, stop, actions } = fixture(t)
    const open = session.open!
    if (reason === 'eof') input.end(JSON.stringify(wait))
    if (reason === 'idle') session.idleMs = 10
    if (reason === 'deadline') session.totalMs = 10
    if (reason === 'limit') input.write(line(wait).repeat(121))
    if (reason === 'disconnect') session.emit = () => stop.abort(reason)
    if (reason === 'oversize') input.write('x'.repeat(513))
    if (reason === 'capture' || reason === 'open') session.open = async (...args) => {
      const screen = await open(...args)
      if (reason === 'open') throw Error(reason)
      return { ...screen, frame: async () => { throw Error(reason) } }
    }
    if (['disconnect', 'oversize', 'capture', 'open'].includes(reason)) await assert.rejects(play(session))
    else await play(session)
    assert.equal(input.destroyed, true)
    assert.deepEqual(closed, ['browser', 'site', 'turn'])
    assert.equal(actions.length, reason === 'limit' ? 120 : reason === 'eof' ? 1 : 0)
    assert.equal(read().at(-1).end, ['oversize', 'capture', 'open'].includes(reason) ? 'error' : reason)
  })
}

test('refuses mismatched releases and output in the served tree before opening a browser', async t => {
  const { session, closed, sf, read } = fixture(t)
  await assert.rejects(play({ ...session, out: join(sf, 'run') }), /outside/)
  writeFileSync(join(sf, 'index.html'), 'other build')
  await assert.rejects(play(session), /release/)
  assert.deepEqual(closed, [])
  assert.deepEqual(read().map(r => r.phase), ['build'])
})

test('CLI rejects external targets without sending exception details to the player', () => {
  const result = spawnSync(process.execPath, ['scripts/first-play.ts', '--url', 'https://example.invalid'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, line({ status: 'error' }))
  assert.equal(result.stderr, '')
})
