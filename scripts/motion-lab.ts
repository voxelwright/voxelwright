// @ts-nocheck
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseCharacterPack } from '../engine/page/character-format.ts'
import { motionTools } from '../engine/studio/motion.ts'
import { file } from '../kits/test/motion/cast.mjs'
import { compare } from '../kits/test/motion/compare.mjs'
import { diagnose } from '../kits/test/motion/doctor.mjs'
import { hash, replay } from '../kits/test/motion/replay.mjs'

const root = join(homedir(), '.cache', 'voxelwright', 'motion-lab')
const token = () => randomBytes(16).toString('hex')
function directory(run: string) {
  assert.ok(typeof run === 'string' && /^[0-9a-f]{32}$/.test(run), 'Expected a Motion Lab run ID')
  return join(root, run)
}

// Preserve the exact mesh and final palette so a later checkout can draw
// the baseline even if the pack, retargeter or graph changed in between.
export function save({ trace, palettes }) {
  const run = token(), dir = directory(run)
  const mesh = Buffer.from(file('sf/characters/' + trace.rig + '.chr'))
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim()
  const dirty = !!execFileSync('git', ['status', '--porcelain'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim()
  const metadata = { commit, dirty, wasm: hash(file('page/core.wasm')), mesh: hash(mesh), palettes: hash(palettes) }
  const json = JSON.stringify({ ...trace, ...metadata })
  const path = join(dir, 'trace.json')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'mesh.chr'), mesh)
  writeFileSync(join(dir, 'joints.f32'), palettes)
  writeFileSync(path, json)
  writeFileSync(join(dir, 'trace.sha256'), hash(json))
  const { frames, ...summary } = trace
  return { run, path, ...summary, frames: frames.length, ...metadata, digest: hash(json) }
}

function load(run: string) {
  const dir = directory(run)
  const json = readFileSync(join(dir, 'trace.json'), 'utf8')
  assert.equal(hash(json), readFileSync(join(dir, 'trace.sha256'), 'utf8'), 'Replay trace changed')
  const trace = JSON.parse(json)
  const bytes = readFileSync(join(dir, 'mesh.chr'))
  const palettes = readFileSync(join(dir, 'joints.f32'))
  assert.ok(trace.mesh === hash(bytes) && trace.palettes === hash(palettes), 'Replay artifacts changed')
  const mesh = parseCharacterPack(new Uint8Array(bytes).buffer)
  assert.equal(palettes.length, trace.frames.length * mesh.jointNodes.length * 64)
  return { trace, mesh, palettes }
}

export function runTool(name: string, args: {} | undefined) {
  const spec = motionTools.find(t => t.name === name)
  assert.ok(spec, 'Expected motion_replay, motion_diagnose or motion_compare')
  assert.ok(args && typeof args === 'object' && !Array.isArray(args))
  for (const key of Object.keys(args)) assert.ok(Object.hasOwn(spec.inputSchema.properties, key), 'Unknown option ' + key)
  if (name === 'motion_replay') return save(replay(args))
  if (name === 'motion_diagnose') {
    const { trace } = load(args.run)
    const evidence = args.motion_check
    if (evidence !== undefined) {
      assert.ok(['clean', 'fix'].includes(evidence?.verdict) && Object.values(trace.clips).some(c =>
        c.pack === evidence.pack && c.take === evidence.take), 'Expected motion_check verdict for a recorded pack and take')
    }
    const result = diagnose(trace)
    const externalEvidence = evidence && { ...evidence, matchingFindings: result.findings
      .filter(f => f.provenance.pack === evidence.pack && f.provenance.take === evidence.take)
      .map(f => ({ stage: f.stage, frame: f.frame, symptom: f.symptom })) }
    return { run: args.run, ...result, externalEvidence }
  }
  const png = join(directory(args.candidate), 'strip-' + token() + '.png')
  return compare(load(args.baseline), load(args.candidate), args, png)
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(runTool(process.argv[2], JSON.parse(process.argv[3] ?? '{}'))))
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  }
}
