import assert from 'node:assert/strict'
import test from 'node:test'
import { checkStudioAudio } from './studio-smoke.mjs'

test('Studio production verification requires live Audio and tests configured MCP credentials', async () => {
  const fallback = new Response('{}')
  await assert.rejects(checkStudioAudio({ fetchImpl: async () => fallback, env: {} }), /did not reach its VPS/)
  const live = () => new Response('{}', { headers: { 'X-VW-Audio-Origin': 'live' } })
  assert.match(await checkStudioAudio({ fetchImpl: async () => live(), env: {} }), /No MCP credentials/)
  const fetched = []
  const fetchImpl = async (url, request) => {
    fetched.push(url)
    if (url.endsWith('/api/status')) return live()
    assert.equal(request.method, 'POST')
    assert.equal(request.headers.Authorization, 'Bearer synthetic-token')
    assert.equal(JSON.parse(request.body).method, 'initialize')
    return Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } })
  }
  const env = { AUDIO_MCP_TOKEN: 'synthetic-token' }
  assert.match(await checkStudioAudio({ fetchImpl, env }), /MCP initialized/)
  assert.deepEqual(fetched, [
    'https://voxels.world/studio/audio/api/status',
    'https://voxels.world/studio/audio/mcp',
  ])
})
