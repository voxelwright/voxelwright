// Offline scoring. Candidate JSON supplies source and observations, never verdicts.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { compileShader, packParams } from '../../../shader/index.ts'
import { fragmentShader, surfaceShader } from '../../../shader/fragment.ts'
import { tasks } from './tasks.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function inputs(split) {
  return tasks(split).map(task => {
    const { reference, uniform, ...input } = task
    return { ...input, revision: digest(task) }
  })
}

function build(task, source) {
  if (task.language === 'wgsl') {
    const data = new Float32Array([task.uniform, 0, 0, 0])
    return { diagnostics: null, replay: {
      code: surfaceShader(task.surface, source), params: [...new Uint8Array(data.buffer)],
    } }
  }
  const program = compileShader(source)
  const diagnostics = program.diagnostics
  if (!program.ok || program.ir.name !== task.surface) return { diagnostics, replay: null }
  return { diagnostics, replay: {
    code: fragmentShader(program), params: [...new Uint8Array(packParams(program.ir))],
  } }
}

function measurement(value, tokens = false) {
  if (value == null) return null
  if (!Number.isFinite(value) || value < 0 || (tokens && !Number.isSafeInteger(value))) {
    throw new Error('Invalid measurement')
  }
  return value
}

function score(task, attempt) {
  const { source, timeout = false } = attempt
  const observations = {
    tokens: measurement(attempt.tokens, true), elapsedMs: measurement(attempt.elapsedMs),
    reviewMs: measurement(attempt.reviewMs),
    gpu: { diagnostics: null, targetError: null, protectedDrift: null, coldMs: null, warmMs: null },
  }
  if (timeout === true && source == null) {
    return { ...observations, status: 'timeout', source: null, scope: null, diagnostics: null, replay: null }
  }
  if (timeout !== false || typeof source !== 'string') throw new Error('Supply source or timeout')
  const start = task.source.indexOf(task.edit)
  const prefix = task.source.slice(0, start)
  const suffix = task.source.slice(start + task.edit.length)
  const replacement = source.slice(start, source.length - suffix.length)
  const inScope = source === prefix + replacement + suffix && !/[\r\n]/.test(replacement)
  const scope = { inScope, bytes: Buffer.byteLength(source), replacement: inScope ? replacement : null }
  const { diagnostics, replay } = build(task, source)
  // Ignore whitespace around the selected token. Other equivalents need readback.
  const unchanged = inScope && replacement.trim() === task.edit.trim()
  const status = unchanged ? 'no-op'
    : !inScope ? 'out-of-scope'
    : !replay ? 'invalid'
    : source === task.reference ? 'reference-match' : 'unverified'
  return { ...observations, source, status, scope, diagnostics, replay }
}

export function run({ split = 'practice', revision, attempts }) {
  const cases = inputs(split)
  const index = cases.findIndex(t => t.revision === revision)
  if (index < 0) throw new Error('Unknown task revision')
  if (!Array.isArray(attempts) || !attempts.length) throw new Error('Missing first attempt')
  const task = tasks(split)[index]
  const [first, ...repairs] = attempts.map(attempt => score(task, attempt))
  return {
    version: 1, input: cases[index], reference: build(task, task.reference).replay,
    first, repairs,
  }
}

if (import.meta.main) {
  const [command, split] = process.argv.slice(2)
  if (command === 'list') console.log(JSON.stringify(inputs(split), null, 2))
  else if (command === 'score') console.log(JSON.stringify(run(JSON.parse(readFileSync(0, 'utf8'))), null, 2))
  else throw new Error('Use list [practice|reserved] or score < trial.json')
}
