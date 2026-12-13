// Replay the two real Studio MCP answers offline. All other turns are synthetic controls.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compileShader } from '../shader/index.ts'
import { loadExampleShader } from '../shader/examples/index.ts'
import { materialLibrary } from '../shader/material.ts'
import { createStudioBridge } from '../studio/bridge.mjs'
import { SessionControl } from '../studio/session-control.mjs'
import { shaderRequests } from '../studio/shader.mjs'
import turns from './fixtures/shader/astra.json' with { type: 'json' }

const [creation, refinement] = turns
const source = creation.attempts[0].answer
const replacement = refinement.attempts[0].answer
const guard = '(wet_mask > 0.05 && marking_mask < 0.5)'
const template = loadExampleShader('wetSurface')
const asset = 'rain-stone'
const target = { kind: 'expression', layer: 'reflection', name: 'albedo' }
const inspect = 'game_shader_inspect'
const propose = 'game_shader_propose'

function fixture(t) {
  const data = new Map()
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }
  const library = materialLibrary(storage)
  const control = new SessionControl({ agentId: 'mcp' })
  const shaders = shaderRequests()
  t.after(() => shaders.close())
  const create = { asset, control, library, template, guard, brief: creation.brief }
  const edit = document => ({ asset, control, document, revision: document.revision, target, guard, brief: refinement.brief })
  const send = ({ requestId }, answer = source, attempt = 1, extra) =>
    shaders.call(propose, { requestId, attempt, answer, ...extra }, 'mcp')
  return { library, storage, control, shaders, create, edit, send }
}

test('Astra replay through authenticated MCP, separate host approval, offline reload and undo', async t => {
  const studioDir = mkdtempSync(join(tmpdir(), 'shader-studio-'))
  const bridge = await createStudioBridge({ port: 0, studioDir, autoConnectT3: false, writeRuntimeState: false })
  t.after(async () => {
    await bridge.close()
    rmSync(studioDir, { recursive: true, force: true })
  })
  const { create, edit, library, storage } = fixture(t)
  async function rpc(method, params, secret = bridge.secret) {
    return fetch(bridge.url + '/mcp', {
      method: 'POST', headers: { 'X-Studio-Secret': secret },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
  }
  async function call(name, { requestId }, args) {
    const response = await rpc('tools/call', { name, arguments: { requestId, ...args } })
    const { result } = await response.json()
    assert.ok(!result.isError, result.content[0].text)
    return result.structuredContent
  }
  const first = bridge.shaders.request(create)
  assert.equal((await rpc('tools/call', { name: inspect, arguments: { requestId: first.requestId } }, 'wrong')).status, 401)
  const { result } = await (await rpc('tools/list')).json()
  assert.deepEqual(result.tools.map(tool => tool.name).filter(n => n.startsWith('game_shader_')), [inspect, propose])
  const start = await call(inspect, first)
  assert.equal(start.brief, creation.brief)
  assert.equal(start.source, '')
  assert.equal(start.surface.name, 'wet_surface')
  assert.throws(() => first.approve(), /No checked/)
  const report = await call(propose, first, { answer: source, attempt: start.attempt })
  assert.deepEqual(report.diff.added, source.split('\n'))
  assert.equal((await first.result).status, 'proposed')
  const doc = first.approve()
  assert.throws(() => library.reopen(asset), /Missing/)
  await doc.save(doc.revision)
  const next = bridge.shaders.request(edit(doc))
  const selected = await call(inspect, next)
  assert.equal(selected.source, source)
  assert.deepEqual(selected.target, target)
  const revised = await call(propose, next, { answer: replacement, attempt: selected.attempt })
  assert.deepEqual(revised.diagnostics, [])
  assert.equal(revised.source, source.replace('0.44', '0.22'))
  assert.deepEqual(revised.diff, { line: 18, removed: [source.split('\n')[17]], added: ['    albedo = ' + replacement] })
  assert.equal(doc.current.source, source)
  revised.source = 'untrusted'
  assert.equal(next.approve(), doc)
  assert.throws(() => next.approve(), /closed/)
  assert.equal(library.reopen(asset).current.source, source)
  await doc.save(doc.revision)
  const offline = materialLibrary(storage).reopen(asset)
  for (const peak of ['0.22', '0.44']) {
    const text = offline.current.source
    assert.equal(text, source.replace('0.44', peak))
    const program = compileShader(text)
    assert.ok(program.ok)
    assert.ok(program.ir.outputs.every(o => o.initializedFromInput))
    assert.deepEqual(program.ir.layers.map(l => text.slice(l.guard.span.start.offset, l.guard.span.end.offset)), [guard, guard])
    if (peak === '0.22') offline.undo(offline.revision)
  }
})

test('one repair retains the first source and compiler diagnostics and rejects duplicates', async t => {
  const { shaders, create, send } = fixture(t)
  const turn = shaders.request(create)
  const bad = source.replace('0.0, saturate', 'albedo, saturate')
  const failure = await send(turn, bad)
  assert.equal(failure.repairAttempt, 2)
  assert.equal(failure.diagnostics[0].span.start.line, 15)
  await assert.rejects(send(turn, bad, 2), /Duplicate/)
  await assert.rejects(send(turn), /stale attempt/)
  await send(turn, source, 2)
  const result = await turn.result
  assert.deepEqual(result.attempts.map(a => a.answer), [bad, source])
  assert.deepEqual(result.attempts[0].diagnostics, failure.diagnostics)
  await assert.rejects(send(turn, source, 2), /already/)
  turn.cancel()
  assert.throws(() => turn.approve(), /closed/)
})

test('reject raw WGSL, a wider mask, a new binding and a changed surface even when well typed', async t => {
  const { shaders, create, send } = fixture(t)
  for (const invalid of [
    '@group(0) @binding(0) var x: texture_2d<f32>;',
    source.replace('0.05', '0.01'),
    source.replace('input {', 'texture ink: color linear input {'),
    source.replace('wet_surface', 'other'),
    source.replace('output {', 'param { ' + Array.from({ length: 17 }, (_, i) => 'p' + i + ': unit = 0').join(' ') + ' } output {'),
  ]) {
    const turn = shaders.request(create)
    assert.ok((await send(turn, invalid)).diagnostics.length)
    await send(turn, 'shader no', 2)
    assert.equal((await turn.result).status, 'invalid')
    assert.throws(() => send(turn, source, 3), /Unknown/)
    assert.throws(() => turn.approve(), /closed/)
  }
})

test('model cannot select a different asset, add approval fields, see resources or bypass budgets', async t => {
  const { shaders, create, send } = fixture(t)
  assert.throws(() => shaders.request({ ...create, brief: 'é'.repeat(1025) }), /bytes/)
  assert.throws(() => shaders.request({ ...create, resources: { file: '../escape' } }), /relative/)
  const turn = shaders.request(create)
  assert.throws(() => shaders.call(inspect, { requestId: 'other' }, 'mcp'), /Unknown/)
  assert.throws(() => shaders.call(inspect, { requestId: turn.requestId }, 'other'), /agent/)
  assert.throws(() => send(turn, source, 1, { asset: 'other', approve: true }), /Unexpected/)
  const context = await shaders.call(inspect, { requestId: turn.requestId }, 'mcp')
  assert.equal(context.resources, undefined)
  assert.equal(context.template, undefined)
  assert.match((await send(turn, '0 '.repeat(1100))).diagnostics[0].message, /token/)
  await assert.rejects(send(turn, 'é'.repeat(4100), 2), /bytes/)
  assert.equal((await turn.result).status, 'invalid')
})

async function saved(t) {
  const f = fixture(t)
  const turn = f.shaders.request(f.create)
  await f.send(turn)
  const doc = turn.approve()
  await doc.save(doc.revision)
  t.after(() => assert.equal(f.library.reopen(asset).current.source, source))
  return { ...f, doc, options: f.edit(doc) }
}

test('targeted repair cannot add a write or unlock the mask', async t => {
  const { doc, options, shaders, send } = await saved(t)
  const turn = shaders.request(options)
  const invalid = await send(turn, replacement + '\n roughness = 0.0')
  assert.equal(invalid.diagnostics[0].code, 'E304')
  await send(turn, replacement, 2)
  assert.equal((await turn.result).source, source.replace('0.44', '0.22'))
  const locked = shaders.request({ ...options, guard: undefined, target: { kind: 'guard', layer: 'reflection' } })
  assert.equal((await send(locked, 'true')).diagnostics[0].code, 'E303')
  assert.throws(() => turn.approve(), /closed/)
  assert.equal(doc.current.source, source)
})

test('stale before delivery or approval, including after undo', async t => {
  const { doc, options, shaders, send, edit } = await saved(t)
  const first = shaders.request(options)
  doc.draft(doc.revision, { scope: 'shared', target, replacement }).apply()
  doc.undo(doc.revision)
  await assert.rejects(send(first, replacement), /Stale/)
  assert.equal((await first.result).status, 'stale')
  assert.throws(() => shaders.request(options), /revision/)
  const next = shaders.request(edit(doc))
  await send(next, replacement)
  doc.redo(doc.revision)
  assert.throws(() => next.approve(), /Stale/)
})

test('cancellation in the control queue, takeover, supersession and shutdown revoke late answers', async t => {
  const { options, shaders, control, send } = await saved(t)
  const turn = shaders.request(options)
  const pending = send(turn, replacement)
  turn.cancel()
  await assert.rejects(pending, /closed/)
  assert.equal((await turn.result).status, 'cancelled')
  const stale = shaders.request(options)
  control.takeHuman()
  assert.throws(() => shaders.request(options), /unavailable/)
  assert.equal((await Promise.race([stale.result, Promise.resolve({ status: 'pending' })])).status, 'stale')
  assert.throws(() => send(stale, replacement), /Unknown/)
  await control.releaseHuman()
  assert.throws(() => send(stale, replacement), /Unknown/)
  const old = shaders.request(options)
  const fresh = shaders.request(options)
  assert.equal((await old.result).status, 'superseded')
  assert.throws(() => send(old, replacement), /Unknown/)
  shaders.close()
  assert.equal((await fresh.result).status, 'closed')
  assert.throws(() => shaders.request(options), /unavailable/)
})

test('timeout leaves a saved document untouched and a fresh retry needs its own approval', async t => {
  const { options, shaders, send } = await saved(t)
  const late = shaders.request({ ...options, timeoutMs: 5 })
  assert.equal((await late.result).status, 'timeout')
  assert.throws(() => send(late, replacement), /Unknown/)
  const retry = shaders.request(options)
  await send(retry, replacement)
  assert.equal((await retry.result).status, 'proposed')
  retry.cancel()
  assert.throws(() => retry.approve(), /closed/)
})

test('a textured program keeps host paths private and cannot change the sampler', async t => {
  const { shaders, control, storage, send } = fixture(t)
  const resources = { ink: 'maps/print.png', stencil: 'maps/cutout.png' }
  const library = materialLibrary(storage, new Set(Object.values(resources)))
  const tile = loadExampleShader('printedTile')
  const turn = shaders.request({ control, library, asset: 'tile', template: tile, resources, brief: 'Print a tile' })
  resources.ink = 'other.png'
  const context = await shaders.call(inspect, { requestId: turn.requestId }, 'mcp')
  assert.doesNotMatch(JSON.stringify(context), /maps|png/)
  assert.equal(context.surface.textures[0].filter, 'linear')
  const bad = await send(turn, tile.replace('color linear', 'color nearest'))
  assert.match(bad.diagnostics[0].message, /texture contract/)
  await send(turn, tile, 2)
  assert.equal(turn.approve().current.resources.ink, 'maps/print.png')
})

test('deeply nested model text gets a budget diagnostic before recursive parsing', async t => {
  const { shaders, create, send } = fixture(t)
  const turn = shaders.request(create)
  const nested = '('.repeat(500) + 'x' + ')'.repeat(500)
  const first = await send(turn, `shader a { input {x:unit} output {x:unit} layer l { x = ${nested} } }`)
  assert.match(first.diagnostics[0].message, /nesting/)
  await send(turn, source, 2)
  assert.equal((await turn.result).status, 'proposed')
  const malformed = await send(shaders.request(create), ')'.repeat(70) + '('.repeat(70))
  assert.match(malformed.diagnostics[0].message, /nesting/)
})

test('release or close revokes a pending or reviewed turn without another tool call', async t => {
  const { control, shaders, send, options } = await saved(t)
  const first = shaders.request(options)
  await send(first, replacement)
  control.releaseAgent('mcp')
  assert.throws(() => first.approve(), /closed/)
  const second = shaders.request(options)
  await control.close()
  assert.equal((await Promise.race([second.result, Promise.resolve({ status: 'pending' })])).status, 'stale')
})

test('paired answers share a base, repair together and cannot bypass editor approval', async t => {
  const { shaders, create, edit, send } = fixture(t)
  const first = shaders.request(create)
  await send(first)
  const doc = first.approve()
  const turn = shaders.request({ ...edit(doc), compare: true })
  const bad = await send(turn, replacement, 1, { alternative: 'unknown_color', explanation: 'two colours' })
  assert.equal(bad.repairAttempt, 2)
  const alternative = replacement.replace('0.22', '0.11')
  await send(turn, replacement, 2, { alternative, explanation: 'B halves A' })
  const result = await turn.result
  assert.deepEqual(result.variations.answers, [replacement, alternative])
  assert.throws(() => turn.approve(), /editor/)
  assert.equal(doc.current.source, source)
  turn.cancel()
})

test('identical alternatives receive the repair opportunity', async t => {
  const { shaders, create, edit, send } = fixture(t)
  const first = shaders.request(create)
  await send(first)
  const turn = shaders.request({ ...edit(first.approve()), compare: true })
  const duplicate = await send(turn, replacement, 1, { alternative: replacement, explanation: 'Same' })
  assert.equal(duplicate.repairAttempt, 2)
  assert.match(duplicate.diagnostics[0].message, /distinct/)
})

test('GPU budget distinguishes missing, invalid, noisy and repeatably cheaper draws', async () => {
  const { pairedCost, budgetVerdict } = await import('../shader/budget.ts')
  const { signal } = new AbortController()
  for (const bad of [0, -1, NaN, Infinity]) {
    let i = 0
    assert.equal(await pairedCost(signal, async () => ++i === 40 ? bad : 1), null)
  }
  assert.match(budgetVerdict(null, 1, false), /unavailable/)
  const order = []
  const cost = await pairedCost(signal, async index => {
    order.push(index)
    return order.length <= 8 ? 10 : index ? .2 : .3
  })
  assert.equal(order.join(''), '0110'.repeat(10))
  assert.deepEqual(cost, { median: [.3, .2], wins: 16, cheaper: true })
  for (const bad of [0, -1, NaN, Infinity]) assert.match(budgetVerdict(cost, bad, true), /positive/)
  assert.match(budgetVerdict(cost, .19999, true), /Over budget/)
  assert.equal(budgetVerdict(cost, .2, true), null)
  let n = 0
  for (const noisy of [await pairedCost(signal, async i => i && ++n > 9 ? .2 : .3),
    await pairedCost(signal, async i => i ? .299 : .3)]) {
    assert.match(budgetVerdict(noisy, 1, true), /No consistent saving/)
  }
  await assert.rejects(pairedCost(AbortSignal.abort(), async () => 1), /abort/i)
})
