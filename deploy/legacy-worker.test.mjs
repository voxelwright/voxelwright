import assert from 'node:assert/strict'
import test from 'node:test'
import worker from './legacy-worker.mjs'
import { EDGE_ROUTES } from './public-routes.mjs'

const targets = {
  'voxelwright.com': 'https://voxels.world',
  'www.voxelwright.com': 'https://voxels.world',
  'voxelwright.world': 'https://voxels.world',
  'www.voxelwright.world': 'https://voxels.world',
  'studio.voxels.world': 'https://voxels.world/studio',
  'studio.voxelwright.com': 'https://voxels.world/studio',
  'studio.voxelwright.world': 'https://voxels.world/studio',
  'audio.voxelwright.com': 'https://voxels.world/studio/audio',
  'audio.voxelwright.world': 'https://voxels.world/studio/audio',
}
for (const [host, target] of Object.entries(targets)) {
  test(`${host} redirects paths and queries to ${target}`, () => {
    for (const path of ['/', '/?from=bookmark', '/podium?model=a%2Fb&mode=dark&mode=light', '/finish', '/audio', '/file%20name.br?empty=&a=1', '//other.example/path?next=%2F']) {
      const response = worker.fetch(new Request(`https://${host}${path}`))
      assert.equal(response.status, 301)
      assert.equal(response.headers.get('Location'), target + path)
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
    }
  })
}

test('an old Audio Studio MCP POST points directly to the mounted MCP endpoint', () => {
  const response = worker.fetch(new Request('https://audio.voxelwright.world/mcp?transport=http', { method: 'POST' }))
  assert.equal(response.status, 301)
  assert.equal(response.headers.get('Location'), 'https://voxels.world/studio/audio/mcp?transport=http')
})

test('canonical and unknown hosts are outside the redirect table', () => {
  for (const host of ['voxels.world', 'dev.voxels.world', 'voxelwright.com.example', 'constructor']) {
    assert.equal(worker.fetch(new Request(`https://${host}/`)).status, 404)
  }
})

test('the manual redirect deploy overlays all nine legacy routes and keeps the old game bindings', async () => {
  const { default: config } = await import('./cloudflare.config.ts')
  const { worker: redirects } = await config({ mode: 'redirects' })
  const { worker: world } = await config({ mode: 'world' })
  assert.equal(redirects.entrypoint, './legacy-worker.mjs')
  assert.equal(redirects.assets, undefined)
  assert.equal(redirects.workersDev, false)
  assert.equal(redirects.domains, undefined)
  assert.deepEqual(EDGE_ROUTES.redirects, Object.keys(targets).map((host) => `${host}/*`))
  assert.deepEqual(world.domains, ['voxels.world', 'www.voxels.world', 'voxelwright.world', 'www.voxelwright.world'])
  assert.throws(() => config({ mode: 'audio' }), /deploys with studio-edge\.mjs studio/)
})
