import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { measureBufferDelta } from '../page/buffer-qa.ts'
import { diffBufferCaptures } from '../studio/buffer-qa.mjs'
import { GameSessionHub } from '../studio/game-hub.mjs'
import { createMcpHandler } from '../studio/mcp.mjs'

function frame({ rgb = [0.25], albedo = 0.5, velocity = 0 } = {}) {
  return {
    width: rgb.length,
    height: 1,
    samples: rgb.flatMap(value => [value, value, value, albedo, albedo, albedo, 0, velocity, 0]),
    vis0: { kind: 'visSurfTag', values: rgb.map(() => 0xffffffff) },
  }
}

test('identical captures with history have zero deltas', () => {
  const baseline = { ...frame(), previous: frame() }
  const candidate = structuredClone(baseline)
  const delta = measureBufferDelta(baseline, candidate)
  for (const metric of [delta.geometry, delta.lighting, delta.temporalFlicker]) {
    assert.deepEqual(metric, { rmse: 0, p99: 0, samples: 1, hotRegions: [] })
  }
  assert.equal(diffBufferCaptures(baseline, candidate).classification, 'clean')
})

test('albedo changes at constant irradiance are geometry changes', () => {
  const baseline = frame()
  const candidate = frame({ albedo: 0.75, rgb: [0.375] })
  const result = diffBufferCaptures(baseline, candidate)
  assert.equal(result.classification, 'geometry')
  assert.equal(result.geometry.rmse, 0.25)
  assert.equal(result.lighting.rmse, 0)
})

test('irradiance changes on a stable surface are lighting changes', () => {
  const result = diffBufferCaptures(frame(), frame({ rgb: [0.375] }))
  assert.equal(result.classification, 'lighting')
  assert.equal(result.geometry.rmse, 0)
  assert.equal(result.lighting.rmse, 0.25)
})

test('velocity compensation isolates temporal flicker from ordinary motion', () => {
  const current = frame({ rgb: [0.25, 0.375, 0.5, 0.125], velocity: 0.25 })
  const baseline = { ...current, previous: frame({ rgb: [0.125, 0.25, 0.375, 0.5] }) }
  const motionOnly = measureBufferDelta(baseline.previous, current, 'adjacent')
  assert.equal(motionOnly.temporalFlicker.rmse, 0)
  assert.equal(motionOnly.temporalFlicker.samples, 3)

  const candidate = { ...current, previous: frame({ rgb: [0.125, 0.25, 0.5, 0.5] }) }
  const result = diffBufferCaptures(baseline, candidate)
  assert.equal(result.classification, 'temporal-flicker')
  assert.equal(result.temporalFlicker.samples, 3)
  assert.equal(result.temporalFlicker.p99, 0.125)
  assert.equal(result.temporalFlicker.hotRegions[0].peak, 0.125)
})

test('adjacent lighting is diagnostic even when it exceeds its limit', () => {
  const result = diffBufferCaptures(frame(), frame({ rgb: [0.375] }), { mode: 'adjacent' })
  const lighting = result.assessments.find(({ signal }) => signal === 'lighting')
  assert.ok(result.lighting.rmse > lighting.thresholds.rmse)
  assert.equal(lighting.status, 'diagnostic')
  assert.deepEqual(result.changes, ['temporal-flicker'])
})

test('rejects invalid frames, empty overlap and negative limits', () => {
  const baseline = frame()
  assert.throws(() => measureBufferDelta(baseline, { ...baseline, samples: [] }), /nine finite samples/)
  const invalid = { ...baseline, samples: Float32Array.from(baseline.samples) }
  invalid.samples[0] = NaN
  assert.throws(() => measureBufferDelta(baseline, invalid), /finite float32/)
  assert.throws(() => diffBufferCaptures(baseline, frame({ rgb: [0.25, 0.25] })), /dimensions differ/)
  assert.throws(() => diffBufferCaptures(baseline, frame({ velocity: 1 }), { mode: 'adjacent' }), /no overlapping pixels/)
  assert.throws(
    () => diffBufferCaptures(baseline, baseline, { limits: { geometry: { rmse: -1 } } }),
    /finite and non-negative/,
  )
})

test('game_debug persists bounded bufferCapture files and supports file-backed and inline bufferDiff', async () => {
  const capturesDir = mkdtempSync(join(tmpdir(), 'vw-buffer-qa-'))
  const hub = new GameSessionHub({ capturesDir, idleMs: 0 })
  const mcp = createMcpHandler(hub)
  const baselineCap = { ...frame(), previous: frame() }
  const candidateCap = { ...frame({ rgb: [0.375] }), previous: frame({ rgb: [0.375] }) }
  let result = { available: false, reason: 'The renderer has no buffer capture hook.' }
  const ws = new EventEmitter()
  ws.open = true
  ws.sendJson = ({ type, id, op, params }) => {
    if (type !== 'command') return
    assert.equal(op, 'bufferCapture')
    assert.deepEqual(params, {})
    ws.emit('message', JSON.stringify({ type: 'response', id, ok: true, result }))
  }
  hub.attachSocket(ws, { sessionId: 'buffer-qa-test', kind: 'live' })
  try {
    const request = { sessionId: 'buffer-qa-test', action: 'bufferCapture' }
    const unavailable = await mcp.callTool('game_debug', request)
    assert.deepEqual(unavailable.structuredContent, result)

    result = { available: true, capture: baselineCap }
    const capturedA = await mcp.callTool('game_debug', request)
    const bodyA = capturedA.structuredContent
    assert.equal(bodyA.available, true)
    assert.equal(bodyA.width, 1)
    assert.equal(bodyA.height, 1)
    assert.equal(bodyA.hasPrevious, true)
    assert.equal('capture' in bodyA, false)
    assert.equal(typeof bodyA.capturePath, 'string')
    assert.ok(existsSync(bodyA.capturePath), 'capturePath JSON written to capturesDir')
    assert.ok(JSON.stringify(bodyA).length < 1024, 'bounded stdio response under 1 KB')
    assert.deepEqual(bodyA.summary, { meanLum: 0.25, nonZeroAlbedo: 1, vis0Hits: 1, sampled: 1 })
    assert.deepEqual(JSON.parse(readFileSync(bodyA.capturePath, 'utf8')), baselineCap)

    result = { available: true, capture: candidateCap }
    const capturedB = await mcp.callTool('game_debug', request)
    const bodyB = capturedB.structuredContent
    assert.equal(bodyB.available, true)
    assert.ok(existsSync(bodyB.capturePath), 'second capturePath JSON written to capturesDir')

    // Direct hub file-backed diffBufferCaptures({ baselinePath, candidatePath })
    const directFileDiff = hub.diffBufferCaptures({
      baselinePath: bodyA.capturePath,
      candidatePath: bodyB.capturePath,
    })
    assert.equal(directFileDiff.classification, 'lighting')
    assert.equal(directFileDiff.lighting.rmse, 0.25)

    // MCP file-backed bufferDiff with baselinePath & candidatePath
    const mcpFileDiff = await mcp.callTool('game_debug', {
      action: 'bufferDiff',
      baselinePath: bodyA.capturePath,
      candidatePath: bodyB.capturePath,
      mode: 'adjacent',
      limits: { 'temporal-flicker': { rmse: 0.125, p99: 0.125 } },
    })
    assert.equal(mcpFileDiff.isError, undefined)
    assert.equal(mcpFileDiff.structuredContent.classification, 'clean')
    assert.equal(mcpFileDiff.structuredContent.mode, 'adjacent')

    // Inline baseline & candidate still work cleanly
    const inlineDiff = await mcp.callTool('game_debug', {
      action: 'bufferDiff',
      baseline: baselineCap,
      candidate: frame({ rgb: [0.375] }),
      mode: 'adjacent',
      limits: { 'temporal-flicker': { rmse: 0.125, p99: 0.125 } },
    })
    assert.equal(inlineDiff.structuredContent.classification, 'clean')
    assert.equal(inlineDiff.structuredContent.mode, 'adjacent')

    // Missing/bad paths fail cleanly
    const missing = await mcp.callTool('game_debug', { action: 'bufferDiff', baseline: baselineCap })
    assert.equal(missing.isError, true)
    assert.match(missing.content[0].text, /requires baseline and candidate/)

    const notFound = await mcp.callTool('game_debug', {
      action: 'bufferDiff',
      baselinePath: join(capturesDir, 'does-not-exist.json'),
      candidatePath: bodyB.capturePath,
    })
    assert.equal(notFound.isError, true)
    assert.match(notFound.content[0].text, /not found/)

    const badJsonPath = join(capturesDir, 'corrupt.json')
    writeFileSync(badJsonPath, '{not-json', 'utf8')
    const badJson = await mcp.callTool('game_debug', {
      action: 'bufferDiff',
      baselinePath: badJsonPath,
      candidatePath: bodyB.capturePath,
    })
    assert.equal(badJson.isError, true)
    assert.match(badJson.content[0].text, /invalid JSON/)
  } finally {
    await hub.closeAll()
    rmSync(capturesDir, { recursive: true, force: true })
  }
})
