import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertSafeRemoteUrl, isPrivateOrReservedIp } from '../../engine/sound/workbench/library.mjs'
import { createAudioWorkbenchServer } from '../../engine/sound/workbench/server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(dirname(here))
const realAiDir = join(repo, 'engine', 'page', 'sound', 'ai')

describe('hosted audio origin security (origin secret, owner auth, public sanitization, SSRF)', () => {
  it('blocks private/loopback/Tailscale/metadata/IPv4-mapped IPv6 addresses in SSRF guard', async () => {
    for (const ip of [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.5',
      '100.64.0.1',
      '100.100.1.2',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd7a:115c:a1e0::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
      '0:0:0:0:0:0:0:1',
      '0:0:0:0:0:ffff:127.0.0.1',
      '::127.0.0.1',
      '64:ff9b::127.0.0.1',
      '2002:7f00:0001::',
      'fec0::1',
      '100::1',
    ]) {
      assert.equal(isPrivateOrReservedIp(ip), true, `expected ${ip} to be blocked`)
    }
    for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
      assert.equal(isPrivateOrReservedIp(ip), false, `expected public IP ${ip} to be allowed`)
    }

    for (const bad of [
      'file:///etc/passwd',
      'http://127.0.0.1:8795/health',
      'http://localhost:5750/api/status',
      'http://169.254.169.254/latest/meta-data/',
      'http://host.tail000000.ts.net/test.mp3',
      'https://user:pass@example.com/a.mp3',
    ]) {
      await assert.rejects(() => assertSafeRemoteUrl(bad, { blockPrivate: true }))
    }

    // DNS rebinding / hostname resolving to private IP must be rejected.
    await assert.rejects(() =>
      assertSafeRemoteUrl('https://rebind.example/track.mp3', {
        blockPrivate: true,
        lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    )

    // Public hostname resolving to public IP passes.
    const ok = await assertSafeRemoteUrl('https://cdn.example/track.mp3', {
      blockPrivate: true,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    assert.equal(ok.hostname, 'cdn.example')
  })

  it('enforces X-VW-Origin-Secret, public read-only sanitization, and owner-only writes on hosted server', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'vw-audio-hosted-'))
    const outDir = join(tmp, 'ai')
    const catalogPath = join(tmp, 'catalog.json')
    const stagingDir = join(tmp, 'staging')
    cpSync(realAiDir, outDir, { recursive: true })

    const originSecret = 'test-origin-secret-999999999999999999'
    const ownerEmail = 'owner@example.com'
    const srv = await createAudioWorkbenchServer({
      port: 0,
      mode: 'hosted',
      originSecret,
      ownerEmail,
      publicOrigin: 'https://voxels.world',
      outDir,
      catalogPath,
      stagingDir,
      writeRuntimeState: false,
    })

    try {
      // 1. Direct request without X-VW-Origin-Secret is rejected with 403 (including multi-byte secret length oracle test).
      const direct = await fetch(`${srv.url}/api/library`)
      assert.equal(direct.status, 403)
      await direct.body?.cancel()
      const highByteSecret = '\u00e9'.repeat(originSecret.length)
      const oracleRes = await fetch(`${srv.url}/api/library`, { headers: { 'X-VW-Origin-Secret': highByteSecret } })
      assert.equal(oracleRes.status, 403)
      await oracleRes.body?.cancel()

      // Hosted mode fails closed if ownerEmail is missing.
      await assert.rejects(() =>
        createAudioWorkbenchServer({ port: 0, mode: 'hosted', originSecret, ownerEmail: '', outDir, catalogPath, stagingDir, writeRuntimeState: false }),
      )

      // 2. Local /health works for loopback checks, rejects proxied X-Forwarded-For without origin secret.
      const health = await fetch(`${srv.url}/health`)
      assert.equal(health.status, 200)
      assert.deepEqual(await health.json(), { ok: true, mode: 'hosted' })
      const proxiedHealth = await fetch(`${srv.url}/health`, { headers: { 'X-Forwarded-For': '203.0.113.5' } })
      assert.equal(proxiedHealth.status, 403)
      await proxiedHealth.body?.cancel()

      // Hosted mode does not serve local dev static/kit routes even with origin secret.
      const kitHosted = await fetch(`${srv.url}/kit/src/index.js`, { headers: { 'X-VW-Origin-Secret': originSecret } })
      assert.equal(kitHosted.status, 404)
      await kitHosted.body?.cancel()

      // 3. Public read with origin secret (no X-VW-Auth-User) succeeds and strips paths/keys/drafts.
      const pubHeaders = { 'X-VW-Origin-Secret': originSecret }
      const pubLibRes = await fetch(`${srv.url}/api/library`, { headers: pubHeaders })
      assert.equal(pubLibRes.status, 200)
      const pubLib = await pubLibRes.json()
      assert.equal(pubLib.status.auth.mode, 'access')
      assert.equal(pubLib.status.auth.authenticated, false)
      assert.equal(pubLib.status.auth.canEdit, false)
      assert.equal(pubLib.status.paths, undefined)
      assert.equal(pubLib.status.serverUrl, undefined)
      assert.equal(pubLib.status.providers.falKeyPresent, false)
      assert.equal(pubLib.drafts.length, 0)
      assert.ok(pubLib.items.length > 50)

      const pubItemRes = await fetch(`${srv.url}/api/item?id=sfx%2Fhit_brick&waveform=0`, { headers: pubHeaders })
      assert.equal(pubItemRes.status, 200)
      const pubItem = await pubItemRes.json()
      assert.equal(pubItem.fileDetails[0]?.absPath, undefined)

      // 4. HEAD works on audio files.
      const headAudio = await fetch(`${srv.url}/audio/music/town.mp3`, { method: 'HEAD', headers: pubHeaders })
      assert.equal(headAudio.status, 200)
      await headAudio.body?.cancel()

      // 5. Public writes, drafts, staging, events, and MCP are rejected with 401.
      for (const [method, path] of [
        ['PUT', '/api/item/config'],
        ['POST', '/api/item/regenerate'],
        ['POST', '/api/item/upload'],
        ['POST', '/api/item/import-url'],
        ['GET', '/api/drafts'],
        ['POST', '/api/radio/stations'],
        ['GET', '/staging/x.mp3'],
        ['GET', '/api/events'],
        ['POST', '/mcp'],
      ]) {
        const r = await fetch(`${srv.url}${path}`, { method, headers: pubHeaders })
        assert.equal(r.status, 401, `${method} ${path} must return 401 without owner user`)
        await r.body?.cancel()
      }

      // 6. Wrong X-VW-Auth-User is also rejected with 401.
      const wrongUser = await fetch(`${srv.url}/api/radio/stations`, {
        method: 'POST',
        headers: { ...pubHeaders, 'X-VW-Auth-User': 'someone-else@example.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Rogue FM', freq: '99.9' }),
      })
      assert.equal(wrongUser.status, 401)
      await wrongUser.body?.cancel()

      // 7. Verified owner can edit config, create radio station, and call MCP, while paths stay stripped!
      const ownerHeaders = { ...pubHeaders, 'X-VW-Auth-User': ownerEmail, 'Content-Type': 'application/json' }
      const editCfg = await fetch(`${srv.url}/api/item/config`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ id: 'sfx/hit_brick', lufs: -16 }),
      })
      assert.equal(editCfg.status, 200)
      await editCfg.body?.cancel()

      // SSRF blocked even for authenticated owner in hosted mode!
      const ssrfTry = await fetch(`${srv.url}/api/item/import-url`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ id: 'sfx/hit_brick', url: 'http://127.0.0.1:8795/health' }),
      })
      assert.equal(ssrfTry.status, 400)
      const ssrfErr = await ssrfTry.json()
      assert.match(ssrfErr.error, /Blocked/i)

      // filePath import disabled in hosted mode!
      const fpTry = await fetch(`${srv.url}/api/radio/stations/baydrive/tracks`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ sourceType: 'upload', filePath: '/etc/passwd' }),
      })
      assert.equal(fpTry.status, 400)
      await fpTry.body?.cancel()

      // Authenticated MCP works!
      const mcpRes = await fetch(`${srv.url}/mcp`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      assert.equal(mcpRes.status, 200)
      const mcpJson = await mcpRes.json()
      assert.ok(mcpJson.result?.tools?.length >= 17)
    } finally {
      srv.server?.closeAllConnections?.()
      await srv.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

it('local Audio Studio keeps page-relative assets, authoring and MCP at the workbench root', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'vw-audio-local-'))
  const server = await createAudioWorkbenchServer({
    port: 0,
    outDir: join(tmp, 'audio'),
    catalogPath: join(tmp, 'catalog.json'),
    stagingDir: join(tmp, 'staging'),
    writeRuntimeState: false,
  })
  const page = new URL('/', server.url)
  try {
    const res = await fetch(page)
    assert.equal(res.status, 200)
    const html = await res.text()
    const assets = [...html.matchAll(/(?:href|src)="(\.\/[^"]+)"/g)].map(([, url]) => url)
    assert.deepEqual(assets, ['./kit/voxelmorphism.css', './styles.css', './app.js'])
    for (const asset of assets) {
      const file = await fetch(new URL(asset, page))
      assert.equal(file.status, 200, asset)
      await file.arrayBuffer()
    }
    const me = await fetch(new URL('./api/auth/me', page))
    assert.equal(me.status, 200)
    assert.deepEqual(await me.json(), {
      mode: 'local', authenticated: true, canEdit: true, email: null, loginUrl: null, logoutUrl: null,
    })
    const mcp = await fetch(new URL('./mcp', page), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(mcp.status, 200)
    assert.ok((await mcp.json()).result.tools.some((tool) => tool.name === 'audio_list'))
    const missing = await fetch(new URL('./audio/api/auth/me', page))
    assert.equal(missing.status, 404)
    await missing.body?.cancel()
  } finally {
    server.server?.closeAllConnections?.()
    await server.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})
