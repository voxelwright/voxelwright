// Offline operations run in a single short-lived process. No Wasm, pack
// parsing or animation modules load in the bridge or the game.
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const id = { type: 'string', pattern: '^[0-9a-f]{32}$' }
// Some providers refuse a whole tool list over one array without `items` (test/tooling-guards.test.mjs).
const sentences = { type: 'array', items: { type: 'string' } }
const schema = (properties: Record<string, object>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })
export const motionTools = [
  {
    name: 'motion_replay',
    description: 'Record a deterministic offline street replay. Returns a local run ID, trace path, take provenance and observed transition counts.',
    inputSchema: schema({
      rig: { type: 'string', description: 'Shipped pack name. Defaults to player-one, who the player wears.' },
      donor: { type: 'string', description: 'Restrict missing gait slots to one shipped donor. Embedded takes win.' },
      fps: { enum: [30, 60, 120], type: 'integer' },
      seed: { type: 'integer', minimum: 0, maximum: 4294967295, description: 'Interruption fuzzer seed.' },
      scenario: { type: 'string', enum: ['stride', 'stroll', 'reverse', 'wall', 'late', 'fuzz'] },
    }),
  },
  {
    name: 'motion_diagnose',
    description: 'Inspect a saved motion_replay from source to skinned contact. Optional Just Add Z verdict is external evidence only.',
    inputSchema: schema({ run: id, motion_check: schema({ pack: { type: 'string' }, take: { type: 'string' },
      verdict: { type: 'string', enum: ['clean', 'fix'] }, picture: { type: 'string' },
      problems: sentences, notes: sentences,
      look_at: { type: 'array', items: { type: 'object', properties: { frame: { type: 'integer' }, why: { type: 'string' } } } } }, ['pack', 'take', 'verdict']) }, ['run']),
  },
  {
    name: 'motion_compare',
    description: 'Render synchronized baseline and candidate run IDs to a local PNG. Defaults to the first candidate finding, then baseline or midpoint.',
    inputSchema: schema({ baseline: id, candidate: id, time: { type: 'number', minimum: 0 },
      yaw: { type: 'number', description: 'Camera degrees from front.' }, focus: { type: 'string', enum: ['body', 'arms', 'feet'] } }, ['baseline', 'candidate']),
  },
  {
    name: 'motion_play',
    description: 'Write one local HTML file that plays baseline and candidate run IDs together at 1x or 0.25x from the front, three-quarter and side. Opens at the first candidate finding, then baseline or the start. Give the person the html path to open.',
    inputSchema: schema({ baseline: id, candidate: id, time: { type: 'number', minimum: 0, description: 'Open at this second.' },
      seconds: { type: 'number', exclusiveMinimum: 0, description: 'How much to draw around that moment. Defaults to about 360 poses of the two runs together.' },
      focus: { type: 'string', enum: ['body', 'arms', 'feet'] } }, ['baseline', 'candidate']),
  },
]

let busy = false
export async function callMotion(name: string, args: unknown): Promise<unknown> {
  if (busy) throw new Error('Motion Lab is busy. Retry after the active run.')
  busy = true
  try {
    const cli = fileURLToPath(new URL('../../scripts/motion-lab.ts', import.meta.url))
    const { stdout } = await promisify(execFile)(process.execPath, [cli, name, JSON.stringify(args)], { timeout: 60000 })
    return JSON.parse(stdout)
  } finally {
    busy = false
  }
}
