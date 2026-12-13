// Rebuild every replay from the frozen input. Only use trusted local trials.
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { surfaceShader } from '../../../shader/fragment.ts'
import { inputs, run } from './run.mjs'

function prepare(trial) {
  const { input, first, repairs } = run(trial)
  // Both languages face the same handwritten oracle, even if lowering changes.
  const partner = inputs(input.split).find(t => t.language === 'wgsl' && t.id === input.id)
  const { reference } = run({ ...trial, revision: partner.revision, attempts: [{ timeout: true }] })
  const plain = surfaceShader(input.surface, 'fn evaluate(s: Surface) -> vec4f { return vec4f(s.rgb, s.rough); }')
  return { input, reference, plain, attempts: [first, ...repairs] }
}

export async function replay(page, url, trials) {
  await page.route(url + '/trials.html', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Shader trials</title>',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
  }))
  await page.route(url + '/offscreen.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: stripTypeScriptTypes(readFileSync(new URL('../../../shader/offscreen.ts', import.meta.url), 'utf8')),
  }))
  await page.goto(url + '/trials.html')
  return page.evaluate(measureTrials, trials.map(prepare))
}

async function measureTrials(trials) {
  const { createFixture } = await import('/offscreen.js')
  const adapter = await navigator.gpu.requestAdapter()
  if (!adapter) throw new Error('WebGPU unavailable')
  const timestamps = adapter.features.has('timestamp-query')
  const device = await adapter.requestDevice({ requiredFeatures: timestamps ? ['timestamp-query'] : [] })
  const { vendor, architecture, description, isFallbackAdapter } = adapter.info
  const stage = createFixture(device)
  const compile = p => stage.compile(p.code, Uint8Array.from(p.params).buffer)

  function compare(panel, plain, expected, actual) {
    const masks = new Float16Array(plain.masks.buffer, plain.masks.byteOffset, plain.masks.length)
    let targets = 0, protectedPixels = 0, protectedDrift = 0, targetError = 0, litError = 0
    for (let i = 0; i < masks.length; i += 4) {
      if (!masks[i + 3]) continue
      const keep = panel ? masks[i] <= 0.5 : masks[i] <= 0.05 || masks[i + 1] >= 0.5
      if (keep) protectedPixels++
      else targets++
      const goal = keep ? plain : expected
      for (let j = i; j < i + 4; j++) {
        const error = Math.abs(goal.material[j] - actual.material[j])
        const lit = Math.abs(goal.lit[j] - actual.lit[j])
        if (keep) protectedDrift = Math.max(protectedDrift, error, lit)
        else {
          targetError = Math.max(targetError, error)
          litError = Math.max(litError, lit)
        }
      }
    }
    if (!targets || !protectedPixels) throw new Error('Empty pixel region')
    return { targets, protectedPixels, targetError, protectedDrift, litError }
  }

  async function timing(candidate, reference) {
    const a = [], b = [], ratios = []
    for (let i = 0; i < 20; i++) {
      const pair = i % 2 ? [reference, candidate] : [candidate, reference]
      const times = [await stage.measure(pair[0]), await stage.measure(pair[1])]
      if (i < 4) continue
      const [x, y] = i % 2 ? times.reverse() : times
      if (!(x > 0 && y > 0)) throw new Error('Invalid pass timing')
      a.push(x)
      b.push(y)
      ratios.push(x / y)
    }
    function median(values) {
      values.sort((x, y) => x - y)
      return (values[7] + values[8]) / 2
    }
    return { warmMs: median(a), referenceMs: median(b), ratio: median(ratios) }
  }

  const results = []
  device.pushErrorScope('validation')
  try {
    // Compile all first answers before repairs and oracles can warm identical WGSL.
    const programs = new Map()
    const first = trials.map(t => t.attempts[0])
    const repairs = trials.flatMap(t => t.attempts.slice(1))
    for (const attempt of [...first, ...repairs]) {
      if (!attempt.replay) continue
      device.pushErrorScope('validation')
      try { programs.set(attempt, await compile(attempt.replay)) }
      catch (error) { attempt.gpu.diagnostics = [error.message || 'Compilation failed'] }
      const validation = await device.popErrorScope()
      if (validation) {
        attempt.gpu.diagnostics ??= [validation.message || 'Validation failed']
        programs.delete(attempt)
      }
    }
    for (const { input, reference, plain, attempts } of trials) {
      const { language, id, surface, pose } = input
      stage.pose(pose.tilt, pose.light)
      // v1 binds one scalar at offset zero. Probe another value so omitting
      // the multiplier cannot pass at its identity default.
      const half = p => compile({ ...p, params: [...new Uint8Array(new Float32Array([0.5, 0, 0, 0]).buffer)] })
      const oracle = await compile(reference)
      const untreated = await stage.capture(await compile({ ...reference, code: plain }))
      const expected = await stage.capture(oracle)
      const adjusted = await stage.capture(await half(reference))
      for (const [repair, attempt] of attempts.entries()) {
        const { status, gpu } = attempt
        const row = { language, id, repair, status, gpu }
        results.push(row)
        const program = programs.get(attempt)
        if (!program) continue
        const panel = surface === 'body_coat'
        const pixels = compare(panel, untreated, expected, await stage.capture(program))
        const probe = compare(panel, untreated, adjusted, await stage.capture(await half(attempt.replay)))
        const cost = repair ? { repairCompileMs: program.compileMs } : { coldMs: program.compileMs }
        Object.assign(gpu, pixels, cost, await timing(program, oracle), { diagnostics: [], probe })
      }
    }
    const error = await device.popErrorScope()
    if (error) throw new Error(error.message)
    return { vendor, architecture, description, isFallbackAdapter, timestamps, results }
  } finally {
    stage.destroy()
    device.destroy()
  }
}

export function verdict({ status, gpu }) {
  if (status === 'timeout' || status === 'no-op' || status === 'out-of-scope') return status
  if (gpu.diagnostics?.length || status === 'invalid') return 'invalid'
  if (!gpu.diagnostics || !gpu.probe) return 'unverified'
  for (const pixels of [gpu, gpu.probe]) {
    const { protectedDrift, targetError, litError } = pixels
    if (![protectedDrift, targetError, litError].every(Number.isFinite)) return 'unverified'
    if (protectedDrift !== 0 || targetError > 2e-6 || litError > 1) return 'wrong'
  }
  if (!Number.isFinite(gpu.ratio) || gpu.ratio <= 0) return 'unverified'
  return gpu.ratio > 1.5 ? 'slow' : 'pass'
}
