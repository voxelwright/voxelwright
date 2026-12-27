import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildPlan, parseShipArgs, resolveEggMedia } from './ship.mjs'

test('parseShipArgs handles defaults, targets and rejects conflicting or unknown flags', () => {
  assert.deepEqual(parseShipArgs([]), {
    help: false, dev: false, world: true, site: true, publicOnly: false,
    skipBuild: false, skipLive: false, allowDirty: false, dryRun: false,
  })
  const worldOnly = parseShipArgs(['--world-only', '--public', '--skip-live', '--dry-run'])
  assert.equal(worldOnly.dev, false)
  assert.equal(worldOnly.world, true)
  assert.equal(worldOnly.site, false)
  assert.equal(worldOnly.publicOnly, true)
  assert.equal(worldOnly.skipLive, true)
  assert.equal(worldOnly.dryRun, true)
  const devOnly = parseShipArgs(['--dev', '--skip-live', '--dry-run'])
  assert.equal(devOnly.dev, true)
  assert.equal(devOnly.world, true)
  assert.equal(devOnly.site, false)
  assert.throws(() => parseShipArgs(['--world-only', '--site-only']), /at most one/)
  assert.throws(() => parseShipArgs(['--dev', '--site-only']), /at most one/)
  assert.throws(() => parseShipArgs(['--bogus']), /unknown argument/)
})

test('resolveEggMedia picks up local media by default, respects env override and --public opt-out', () => {
  assert.equal(resolveEggMedia({ publicOnly: false, env: {}, defaultDir: '/d', exists: () => true }), '/d')
  assert.equal(resolveEggMedia({ publicOnly: false, env: {}, defaultDir: '/d', exists: () => false }), null)
  assert.equal(resolveEggMedia({ publicOnly: false, env: { VOXELWRIGHT_EGG_MEDIA: '/x' }, defaultDir: '/d', exists: () => false }), '/x')
  assert.equal(resolveEggMedia({ publicOnly: true, env: { VOXELWRIGHT_EGG_MEDIA: '/x' }, defaultDir: '/d', exists: () => true }), null)
})

test('buildPlan builds once and deploys chosen targets with commit SHA message', () => {
  const full = buildPlan(parseShipArgs([]), 'abcdef1234')
  assert.deepEqual(full.map((s) => s.label), [
    'check that the post store is there',
    'build core wasm', 'build SF realm', 'build personal site & blog', 'assemble deploy folders',
    'check the city in dist-world', 'check the city in dist', 'verify shipped world recordings', 'deploy voxels.world', 'deploy zahynailo.dev',
  ])
  assert.deepEqual(full[4].args, ['services/deploy/assemble.mjs', '--carry-from', 'https://voxels.world'])
  assert.deepEqual(full[8].args, ['cf', 'deploy', '--mode', 'world', '--message', 'abcdef1234'])
  assert.deepEqual(full[9].args, ['cf', 'deploy', '--message', 'abcdef1234'])

  assert.deepEqual(full[5].args, ['services/deploy/buildings.mjs', 'check', 'services/deploy/dist-world'])
  assert.deepEqual(full[6].args, ['services/deploy/buildings.mjs', 'check', 'services/deploy/dist'])

  const devPlan = buildPlan(parseShipArgs(['--dev']), 'feedface')
  assert.deepEqual(devPlan.map((s) => s.label), [
    'build core wasm', 'build SF realm', 'build personal site & blog', 'assemble deploy folders',
    'check the city in dist-world-dev', 'deploy dev.voxels.world',
  ])
  assert.deepEqual(devPlan[3].args, ['services/deploy/assemble.mjs', '--dev', '--carry-from', 'https://dev.voxels.world'])
  assert.deepEqual(devPlan[5].args, ['cf', 'deploy', '--mode', 'world-dev', '--message', 'feedface'])

  assert.deepEqual(devPlan[4].args, ['services/deploy/buildings.mjs', 'check', 'services/deploy/dist-world-dev'])

  const fast = buildPlan(parseShipArgs(['--world-only', '--skip-build']), 'deadbeef')
  assert.deepEqual(fast.map((s) => s.label), ['check the city in dist-world', 'verify shipped world recordings', 'deploy voxels.world'])
  const site = buildPlan(parseShipArgs(['--site-only', '--skip-build']), 'deadbeef')
  assert.deepEqual(site.map((s) => s.label), ['check that the post store is there', 'check the city in dist', 'deploy zahynailo.dev'])
})

test('ship refuses a shell that is opted in to rebuilt buildings, before anything else', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('ship.mjs', import.meta.url)), '--dry-run'], { encoding: 'utf8', env: { ...process.env, SF_BUILDINGS: '/packed/buildings.json' } })
  assert.notEqual(r.status, 0); assert.match(r.stderr, /SF_BUILDINGS is set/); assert.equal(r.stdout, '')
})
