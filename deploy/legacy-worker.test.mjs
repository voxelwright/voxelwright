import assert from 'node:assert/strict'
import test from 'node:test'
import worker from './legacy-worker.mjs'

for (const [host, target] of Object.entries({
  'voxelwright.com': 'https://voxels.world',
  'www.voxelwright.com': 'https://voxels.world',
  'voxelwright.world': 'https://voxels.world',
  'www.voxelwright.world': 'https://voxels.world',
  'studio.voxelwright.com': 'https://studio.voxels.world',
  'studio.voxelwright.world': 'https://studio.voxels.world',
  'audio.voxelwright.com': 'https://studio.voxels.world/audio',
  'audio.voxelwright.world': 'https://studio.voxels.world/audio',
})) {
  test(`${host} redirects paths and queries to ${target}`, () => {
    for (const path of ['/', '/podium/?model=a%2Fb&mode=dark&mode=light', '/file%20name.br?empty=&a=1', '//other.example/path?next=%2F']) {
      const response = worker.fetch(new Request(`https://${host}${path}`))
      assert.equal(response.status, 301)
      assert.equal(response.headers.get('Location'), target + path)
    }
  })
}

test('an old Audio Studio MCP POST points directly to the mounted MCP endpoint', () => {
  const response = worker.fetch(new Request('https://audio.voxelwright.world/mcp?transport=http', { method: 'POST' }))
  assert.equal(response.status, 301)
  assert.equal(response.headers.get('Location'), 'https://studio.voxels.world/audio/mcp?transport=http')
})

test('canonical and unknown hosts are outside the redirect table', () => {
  for (const host of ['voxels.world', 'dev.voxels.world', 'studio.voxels.world', 'voxelwright.com.example', 'constructor']) {
    assert.equal(worker.fetch(new Request(`https://${host}/`)).status, 404)
  }
})

test('the redirect-only deploy binds all eight legacy hosts and no static assets', async () => {
  const { default: config } = await import('./cloudflare.config.ts')
  const { worker: redirects } = await config({ mode: 'redirects' })
  const { worker: world } = await config({ mode: 'world' })
  const { worker: studio } = await config({ mode: 'studio' })
  assert.equal(redirects.entrypoint, './legacy-worker.mjs')
  assert.equal(redirects.assets, undefined)
  assert.equal(redirects.workersDev, false)
  assert.equal(redirects.domains.length, 8)
  assert.equal(new Set(redirects.domains).size, 8)
  for (const host of redirects.domains) {
    assert.equal(worker.fetch(new Request(`https://${host}/`)).status, 301)
    assert.ok(!world.domains.includes(host))
    assert.ok(!studio.domains.includes(host))
  }
  assert.throws(() => config({ mode: 'audio' }), /deploys with --mode studio/)
})
