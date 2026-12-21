// Unit tests for zahynailo-worker.mjs: public routes stay static assets, owner editor routes
// fail closed without Cloudflare Access, and GitHub-backed draft/publish/asset APIs work end to end.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bytesToB64url, clearJwksCache } from './access.mjs'
import { BLOG_EDITOR_ROUTES, base64ToUtf8, createZahynailoWorker, utf8ToBase64 } from './zahynailo-worker.mjs'
import { matchesRunWorkerFirst } from '../site/lib/paths.mjs'

const TEAM = 'https://owner.cloudflareaccess.com'
const AUD = 'blog-editor-aud-tag'
const OWNER = 'owner@zahynailo.dev'
const NOW = 1_800_000_000

async function makeKeypair() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  jwk.kid = 'k-blog-1'
  return { privateKey: pair.privateKey, jwks: { keys: [jwk] } }
}

async function signJwt(privateKey, payload, kid = 'k-blog-1') {
  const te = new TextEncoder()
  const header = bytesToB64url(te.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })))
  const body = bytesToB64url(te.encode(JSON.stringify(payload)))
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, te.encode(`${header}.${body}`)))
  return `${header}.${body}.${bytesToB64url(sig)}`
}

test('BLOG_EDITOR_ROUTES intercepts only owner editor paths and never public blog pages or assets', () => {
  for (const editor of ['/blog/drafts', '/blog/drafts/', '/blog/drafts/client.js', '/blog/edit/five-duelists/', '/blog/api/posts', '/blog/api/asset/five-duelists/views/a.webp']) {
    assert.equal(matchesRunWorkerFirst(editor, BLOG_EDITOR_ROUTES), true, `expected Worker for ${editor}`)
  }
  for (const pub of ['/', '/lite/', '/blog/', '/blog/index.md', '/blog/five-duelists/', '/blog/five-duelists/history.jpg', '/blog/feed.xml', '/blog/tags/', '/blog/site.css']) {
    assert.equal(matchesRunWorkerFirst(pub, BLOG_EDITOR_ROUTES), false, `expected static asset for ${pub}`)
  }
})

test('UTF-8 base64 helpers round-trip em-dashes, smart quotes, and multi-byte text losslessly', () => {
  const sample = 'Sixty dollars — “Astra, make this good.” 12.3M → 802k · ¾ view\n'
  assert.equal(base64ToUtf8(utf8ToBase64(sample)), sample)
})

test('zahynailo-worker fails closed without valid Access JWT, serves drafts/editor/assets, and publishes via GitHub + deploy.yml', async () => {
  clearJwksCache()
  const { privateKey, jwks } = await makeKeypair()
  const ownerJwt = await signJwt(privateKey, {
    iss: TEAM,
    aud: [AUD],
    email: OWNER,
    exp: NOW + 3600,
    nbf: NOW - 60,
  })
  const strangerJwt = await signJwt(privateKey, {
    iss: TEAM,
    aud: [AUD],
    email: 'stranger@example.com',
    exp: NOW + 3600,
  })

  const sampleMd = [
    '---',
    'title: "Five Duelists — Draft"',
    'date: 2026-12-19',
    'summary: "A real draft with smart quotes."',
    'tags: [voxelwright, ai]',
    'draft: true',
    '---',
    '',
    'Hello from T3.',
    '',
  ].join('\n')

  const ghCalls = []
  let currentSha = 'sha-v1'
  let storedMd = sampleMd
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    if (href === `${TEAM}/cdn-cgi/access/certs`) {
      return new Response(JSON.stringify(jwks), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    ghCalls.push({ method: init.method || 'GET', url: href, accept: init.headers?.Accept, body: init.body ? JSON.parse(init.body) : null })

    if (href.includes('/contents/services/site/posts?ref=main')) {
      return Response.json([{ name: 'five-duelists', type: 'dir' }])
    }
    if (href.includes('/contents/services/site/posts/five-duelists/index.md') && (init.method || 'GET') === 'GET') {
      return Response.json({ sha: currentSha, content: utf8ToBase64(storedMd) })
    }
    if (href.includes('/contents/services/site/posts/five-duelists/index.md') && init.method === 'PUT') {
      const payload = JSON.parse(init.body)
      if (payload.sha !== currentSha) return Response.json({ message: 'index.md does not match sha' }, { status: 409 })
      storedMd = base64ToUtf8(payload.content)
      currentSha = 'sha-v2'
      return Response.json({ content: { sha: currentSha }, commit: { sha: 'commit-pub-123' } })
    }
    if (href.includes('/contents/services/site/posts/five-duelists/views/a.webp')) {
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), { status: 200 })
    }
    if (href.includes('/actions/workflows/deploy.yml/dispatches') && init.method === 'POST') {
      return new Response(null, { status: 204 })
    }
    if (href.includes('/actions/workflows/deploy.yml/runs')) {
      return Response.json({
        workflow_runs: [{ head_sha: 'commit-pub-123', status: 'completed', conclusion: 'success', html_url: 'https://github.com/voxelwright/voxelwright/actions/runs/99' }],
      })
    }
    return Response.json({ message: 'not found' }, { status: 404 })
  }

  const assets = { fetch: async (req) => new Response(`static:${new URL(req.url).pathname}`, { status: 200 }) }
  const env = {
    ASSETS: assets,
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    OWNER_EMAIL: OWNER,
    GITHUB_TOKEN: 'ghp_test_token',
  }
  const worker = createZahynailoWorker({ fetchImpl, nowSec: () => NOW })

  // 1. Public route passes directly to ASSETS with zero auth
  const pubRes = await worker.fetch(new Request('https://zahynailo.dev/blog/'), env)
  assert.equal(pubRes.status, 200)
  assert.equal(await pubRes.text(), 'static:/blog/')

  // 2. Unauthenticated or wrong-principal requests fail closed
  const noAuth = await worker.fetch(new Request('https://zahynailo.dev/blog/api/posts'), env)
  assert.equal(noAuth.status, 401)
  assert.equal(noAuth.headers.get('X-Robots-Tag'), 'noindex, nofollow')

  const wrongUser = await worker.fetch(
    new Request('https://zahynailo.dev/blog/drafts/', { headers: { 'Cf-Access-Jwt-Assertion': strangerJwt } }),
    env,
  )
  assert.equal(wrongUser.status, 403)

  const misconfigured = await worker.fetch(
    new Request('https://zahynailo.dev/blog/api/posts', { headers: { 'Cf-Access-Jwt-Assertion': ownerJwt } }),
    { ASSETS: assets },
  )
  assert.equal(misconfigured.status, 401)

  // 3. Authenticated owner loads drafts dashboard and WYSIWYG editor
  const dash = await worker.fetch(
    new Request('https://zahynailo.dev/blog/drafts/', { headers: { 'Cf-Access-Jwt-Assertion': ownerJwt } }),
    env,
  )
  assert.equal(dash.status, 200)
  assert.match(dash.headers.get('Content-Security-Policy'), /script-src 'self'/)
  assert.match(await dash.text(), /Five Duelists — Draft/)

  const editPage = await worker.fetch(
    new Request('https://zahynailo.dev/blog/edit/five-duelists/', { headers: { Cookie: `CF_Authorization=${ownerJwt}` } }),
    env,
  )
  assert.equal(editPage.status, 200)
  assert.match(await editPage.text(), /Hello from T3\./)

  // 4. Draft asset streaming + path traversal rejection
  const assetRes = await worker.fetch(
    new Request('https://zahynailo.dev/blog/api/asset/five-duelists/views/a.webp', { headers: { 'Cf-Access-Jwt-Assertion': ownerJwt } }),
    env,
  )
  assert.equal(assetRes.status, 200)
  assert.equal(assetRes.headers.get('Content-Type'), 'image/webp')

  const badAsset = await worker.fetch(
    new Request('https://zahynailo.dev/blog/api/asset/five-duelists/index.md', { headers: { 'Cf-Access-Jwt-Assertion': ownerJwt } }),
    env,
  )
  assert.equal(badAsset.status, 400)

  // 5. Cross-origin write refused
  const csrf = await worker.fetch(
    new Request('https://zahynailo.dev/blog/api/post/five-duelists', {
      method: 'PUT',
      headers: { 'Cf-Access-Jwt-Assertion': ownerJwt, Origin: 'https://evil.example', 'X-VW-Blog-Editor': '1', 'If-Match': 'sha-v1' },
      body: sampleMd,
    }),
    env,
  )
  assert.equal(csrf.status, 403)

  // 6. Publish flips draft: false, commits to GitHub with [skip ci], dispatches deploy.yml (target: site), and polls status
  const pubPost = await worker.fetch(
    new Request('https://zahynailo.dev/blog/api/post/five-duelists/publish', {
      method: 'POST',
      headers: {
        'Cf-Access-Jwt-Assertion': ownerJwt,
        Origin: 'https://zahynailo.dev',
        'Sec-Fetch-Site': 'same-origin',
        'X-VW-Blog-Editor': '1',
        'Content-Type': 'application/json',
        'If-Match': 'sha-v1',
      },
      body: JSON.stringify({ source: sampleMd, sha: 'sha-v1' }),
    }),
    env,
  )
  assert.equal(pubPost.status, 200)
  const pubData = await pubPost.json()
  assert.equal(pubData.ok, true)
  assert.equal(pubData.draft, false)
  assert.equal(pubData.deployTriggered, true)
  assert.equal(pubData.commitSha, 'commit-pub-123')
  assert.match(storedMd, /^draft: false$/m)

  const dispatchCall = ghCalls.find((c) => c.url.includes('/dispatches'))
  assert.deepEqual(dispatchCall.body, { ref: 'main', inputs: { target: 'site' } })

  const deployStatus = await worker.fetch(
    new Request('https://zahynailo.dev/blog/api/deploy-status?sha=commit-pub-123', { headers: { 'Cf-Access-Jwt-Assertion': ownerJwt } }),
    env,
  )
  assert.equal(deployStatus.status, 200)
  const statusJson = await deployStatus.json()
  assert.equal(statusJson.status, 'completed')
  assert.equal(statusJson.conclusion, 'success')

  // 7. Reserved slugs (drafts/edit/api) cannot be created as posts
  const reservedRes = await worker.fetch(
    new Request('https://zahynailo.dev/blog/api/posts', {
      method: 'POST',
      headers: {
        'Cf-Access-Jwt-Assertion': ownerJwt,
        Origin: 'https://zahynailo.dev',
        'Sec-Fetch-Site': 'same-origin',
        'X-VW-Blog-Editor': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Drafts', slug: 'drafts' }),
    }),
    env,
  )
  assert.equal(reservedRes.status, 422)
})
