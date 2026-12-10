import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildColabPlan, parseCliArgs, slugifyPromptName } from './generate_motion.mjs'

const SCRIPT = fileURLToPath(new URL('./generate_motion.mjs', import.meta.url))

test('slugifyPromptName normalizes prompt text into safe file stems', () => {
  assert.equal(slugifyPromptName('Open Car Door & Sit Down!'), 'open-car-door-sit-down')
  assert.equal(slugifyPromptName('   '), 'motion')
})

test('parseCliArgs parses valid flags and builds deterministic Colab plan', () => {
  const opts = parseCliArgs([
    '--prompt', 'open car door and sit down',
    '--name', 'car-enter',
    '--duration', '3.5',
    '--gpu', 'l4',
    '--format', 'bvh',
    '--seed', '7',
    '--out', '/tmp/vw-inbox-test',
    '--dry-run',
  ])
  assert.equal(opts.name, 'car-enter')
  assert.equal(opts.duration, 3.5)
  assert.equal(opts.gpu, 'L4')
  assert.equal(opts.format, 'bvh')
  assert.equal(opts.seed, 7)
  assert.equal(opts.outFile, resolve('/tmp/vw-inbox-test/car-enter.bvh'))
  assert.equal(opts.dryRun, true)

  const plan = buildColabPlan(opts, 'vw-test-session')
  assert.equal(plan.remoteOut, '/content/out/car-enter.bvh')
  assert.deepEqual(plan.downloadArgs, ['download', '--session', 'vw-test-session', '/content/out/car-enter.bvh', opts.outFile])
  assert.deepEqual(plan.stopArgs, ['stop', '--session', 'vw-test-session'])
  assert.ok(plan.runArgs.includes('--keep'))
  assert.ok(plan.runArgs.some((a) => a.startsWith('HYMOTION_CONFIG=')))
})

test('parseCliArgs rejects missing prompt and invalid duration/gpu/format', () => {
  assert.throws(() => parseCliArgs([]), /Missing required --prompt/)
  assert.throws(() => parseCliArgs(['--prompt', 'walk', '--duration', '0']), /Invalid --duration/)
  assert.throws(() => parseCliArgs(['--prompt', 'walk', '--duration', '30']), /Invalid --duration/)
  assert.throws(() => parseCliArgs(['--prompt', 'walk', '--gpu', 'V100']), /Invalid --gpu/)
  assert.throws(() => parseCliArgs(['--prompt', 'walk', '--format', 'glb']), /Invalid --format/)
})

test('CLI --dry-run runs cleanly without invoking colab', () => {
  const res = spawnSync(process.execPath, [
    SCRIPT,
    '--prompt', 'open car door and sit down',
    '--name', 'car-enter',
    '--colab-bin', '/nonexistent/colab',
    '--dry-run',
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.dryRun, true)
  assert.equal(payload.remoteConfig.prompt, 'open car door and sit down')
  assert.equal(payload.remoteConfig.name, 'car-enter')
  assert.equal(payload.remoteConfig.fps, 30)
  assert.equal(payload.commands.length, 3)
})
