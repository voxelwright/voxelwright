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
import { checkRun, playback, writePage, type Frame } from '../kits/test/motion/playback.ts'
import { firstFinding, reopen } from '../kits/test/motion/playback-page.ts'
import { hash, replay } from '../kits/test/motion/replay.mjs'

/** What this file reads of a recorded run (kits/test/motion/replay.mjs `replay`). Each frame and clip holds more. */
export interface Trace {
  /** The pack's name. */
  rig: string
  donor: string | null
  scenario: string
  fps: number
  seed: number
  /** By clip number: the gait, and the pack and the take that it came from. */
  clips: Record<string, { slot: string; pack: string; take: string }>
  frames: Frame[]
  [more: string]: unknown
}
/** The checkout a run was recorded in, and the digests of the core, the mesh and the palettes that it used. */
interface Provenance { commit: string; dirty: boolean; wasm: string; mesh: string; palettes: string }
/** Just Add Z's word on a take. `runTool` refuses one that names no recorded take or has another verdict. */
interface MotionCheck { pack: string; take: string; verdict: string; [more: string]: unknown }
/** The arguments of the tools (engine/studio/motion.ts `motionTools`), as they come: `directory` checks the run IDs, and `replay`, `compare` and `playback` the rest. */
interface ToolArgs {
  rig?: string; donor?: string; scenario?: string; fps?: number; seed?: number
  run?: unknown; baseline?: unknown; candidate?: unknown; motion_check?: MotionCheck
  time?: number; yaw?: number; focus?: string; seconds?: number
}

const root = join(homedir(), '.cache', 'voxelwright', 'motion-lab')
const token = () => randomBytes(16).toString('hex')
function directory(run: unknown) {
  assert.ok(typeof run === 'string' && /^[0-9a-f]{32}$/.test(run), 'Expected a Motion Lab run ID')
  return join(root, run)
}

// Preserve the exact mesh and final palette so a later checkout can draw
// the baseline even if the pack, retargeter or graph changed in between.
export function save({ trace, palettes }: { trace: Trace; palettes: Uint8Array }) {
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

function load(run: unknown) {
  const dir = directory(run)
  const json = readFileSync(join(dir, 'trace.json'), 'utf8')
  assert.equal(hash(json), readFileSync(join(dir, 'trace.sha256'), 'utf8'), 'Replay trace changed')
  const trace: Trace & Provenance = JSON.parse(json)
  const bytes = readFileSync(join(dir, 'mesh.chr'))
  const palettes = readFileSync(join(dir, 'joints.f32'))
  assert.ok(trace.mesh === hash(bytes) && trace.palettes === hash(palettes), 'Replay artifacts changed')
  const mesh = parseCharacterPack(new Uint8Array(bytes).buffer)
  const loaded = { trace, mesh, palettes }
  checkRun(loaded)
  return loaded
}

export async function runTool(name: string, args: ToolArgs | undefined): Promise<unknown> {
  const spec = motionTools.find(t => t.name === name)
  assert.ok(spec, 'Expected ' + motionTools.map(t => t.name).join(', '))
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
  if (name === 'motion_play') {
    const began = performance.now()
    const { baseline, candidate, ...options } = args
    const html = join(directory(candidate), 'play-' + token() + '.html')
    const data = await playback(load(baseline), load(candidate), { baseline: String(baseline), candidate: String(candidate) }, options)
    writePage(html, data)
    const first = firstFinding(data)
    return { html, scenario: data.scenario, seed: data.seed, from: data.from / data.fps, to: data.to / data.fps, length: data.length / data.fps,
      time: data.open / data.fps, firstFinding: first && { run: first.row ? 'candidate' : 'baseline', ...first.finding },
      samples: data.sides.map(s => ({ run: s.name.toLowerCase(), rig: s.rig, fps: s.fps, drawn: s.shots.filter(Boolean).length, missing: s.shots.filter(shot => !shot).length })),
      replay: reopen(data, data.open), tookMs: Math.round(performance.now() - began) }
  }
  const png = join(directory(args.candidate), 'strip-' + token() + '.png')
  return compare(load(args.baseline), load(args.candidate), args, png)
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await runTool(process.argv[2], JSON.parse(process.argv[3] ?? '{}'))))
  } catch (err) {
    console.error((err as Error).message)
    process.exitCode = 1
  }
}
