// Targeted headless regression tests for #1488 (Wave 1 Batch 1: bundle, serve, bridge, world, brand hygiene).
// Run with: node --test engine/test/build-server-regressions.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { bundlePage, createAssetPlugin } from '../sf/bundle.mjs'
import { LENGTHS } from '../sf/lengths.mjs'
import { assembleGameCss, GAME_CSS_FILES } from '../kit/tools/css.mjs'
import { createStudioBridge } from '../studio/bridge.mjs'
import { serve } from './kit.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const engineRoot = resolve(here, '..')
const require = createRequire(import.meta.url)

// 1. engine/sf/bundle.mjs: importer chunks must rehash when rewritten after __VW_ASSET_* substitution
test('bundlePage rehashes importer chunks to match final bytes when a leaf asset changes', async () => {
  const work = mkdtempSync(join(tmpdir(), 'vw-bundle-hash-'))
  try {
    const makeFixture = (tag) => {
      const root = join(work, `root-${tag}`)
      const out = join(work, `out-${tag}`)
      const put = (rel, body) => {
        mkdirSync(dirname(join(root, rel)), { recursive: true })
        writeFileSync(join(root, rel), body)
      }
      put('kit/voxelmorphism.css', 'body { color: #000; }\n')
      put('kit/src/core/audio/press.wav', 'press')
      put('kit/src/core/audio/release.wav', 'release')
      put('kit/src/core/audio/LICENSE', 'MIT')
      put('page/core.wasm', `core-${tag}`)
      put('page/brotli.wasm', 'brotli-v1')
      put('page/engine-sound.wasm', 'engine-sound-v1')
      put('page/sound/dsp.ts', 'export const dsp = 1;\n')
      return { root, out }
    }

    // Minimal deterministic esbuild stub matching bundlePage's contract:
    // - main imports c-mid and c-cyca
    // - c-mid imports c-leaf (which holds __VW_ASSET_worker__)
    // - c-cyca <-> c-cycb form a cycle, and c-cycb imports c-leaf
    // - worker holds the core.wasm asset reference, which changes between builds
    const makeEsbuild = (workerBody) => ({
      async build(opts) {
        if (opts.splitting === false) {
          // (The sound worklet, and the landing's workers, each built whole as one file.)
          return { outputFiles: [{ contents: Buffer.from('export const dsp=1;'), text: workerBody }] }
        }
        mkdirSync(opts.outdir, { recursive: true })
        const outputs = {}
        const writeChunk = (file, body, entryPoint, imports = []) => {
          writeFileSync(join(opts.outdir, file), body)
          outputs[join(opts.outdir, file)] = { ...(entryPoint ? { entryPoint } : {}), imports }
        }
        if (opts.entryPoints.view) {
          writeChunk('l-leaf-AAAAAAAA.js', 'export const w="__VW_ASSET_worker__";')
          writeChunk('l-mid-BBBBBBBB.js', 'import{w}from"./l-leaf-AAAAAAAA.js";export const m=w;')
          for (const [name, id] of [['view', 'CCCCCCCC'], ['extras', 'DDDDDDDD']]) {
            writeChunk(`${name}-${id}.js`, `import{m}from"./l-mid-BBBBBBBB.js";console.log("${name}",m);`, opts.entryPoints[name], [
              { kind: 'import-statement', path: join(opts.outdir, 'l-mid-BBBBBBBB.js') },
            ])
          }
          return { metafile: { outputs } }
        }
        writeChunk('worker-11111111.js', workerBody, 'page/worker.ts')
        writeChunk('c-leaf-22222222.js', 'export const w="__VW_ASSET_worker__";')
        writeChunk('c-mid-33333333.js', 'import{w}from"./c-leaf-22222222.js";export const m=w;')
        writeChunk('c-cyca-44444444.js', 'import{b}from"./c-cycb-55555555.js";export const a=()=>b;')
        writeChunk('c-cycb-55555555.js', 'import{a}from"./c-cyca-44444444.js";import{w}from"./c-leaf-22222222.js";export const b=()=>a+w;')
        writeChunk('main-66666666.js', 'import{m}from"./c-mid-33333333.js";import{a}from"./c-cyca-44444444.js";console.log(m,a);', opts.entryPoints.main, [
          { kind: 'import-statement', path: join(opts.outdir, 'c-mid-33333333.js') },
          { kind: 'import-statement', path: join(opts.outdir, 'c-cyca-44444444.js') },
        ])
        return { metafile: { outputs } }
      },
    })

    const f1 = makeFixture('v1')
    const f2 = makeFixture('v2')
    const fail = (why) => { throw new Error(why) }
    const b1 = await bundlePage({ root: f1.root, out: f1.out, esbuild: makeEsbuild('console.log("worker-v1");'), landing: true, fail })
    const b2 = await bundlePage({ root: f2.root, out: f2.out, esbuild: makeEsbuild('console.log("worker-v2");'), landing: true, fail })

    const readAssets = (out) => {
      const dir = join(out, 'assets')
      return new Map(readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => [f, readFileSync(join(dir, f), 'utf8')]))
    }
    const a1 = readAssets(f1.out)
    const a2 = readAssets(f2.out)

    for (const [name, body] of a1) {
      if (a2.has(name)) {
        assert.equal(a2.get(name), body, `immutable cache violation: ${name} has different bytes across builds`)
      }
      // Every acyclic chunk must have its filename hash match its final rewritten content hash.
      if (!name.startsWith('c-cyca-') && !name.startsWith('c-cycb-')) {
        const m = /^(.+)-([0-9a-f]{8})\.js$/.exec(name)
        assert.ok(m, `expected 8-hex content hash in ${name}`)
        const expected = createHash('sha256').update(body).digest('hex').slice(0, 8)
        assert.equal(m[2], expected, `${name} filename hash does not match its final rewritten content hash (${expected})`)
      }
    }
    assert.notEqual(b1.entryFiles.main, b2.entryFiles.main, 'main entry hash must change when transitive worker changes')
    assert.notEqual(b1.landingScript.view, b2.landingScript.view, 'landing entry hash must change when transitive worker changes')
    // Cyclic chunks importing the changed leaf must also get fresh hashes.
    const cyc1 = [...a1.keys()].filter((f) => f.startsWith('c-cyc')).sort()
    const cyc2 = [...a2.keys()].filter((f) => f.startsWith('c-cyc')).sort()
    assert.notDeepEqual(cyc1, cyc2, 'cyclic chunks importing changed leaf must get updated hashes')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('SF loads all four kits after the initial client imports', async t => {
  const out = mkdtempSync(join(tmpdir(), 'vw-sf-kits-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const esbuild = require('esbuild')
  let graph
  const result = await bundlePage({
    root: engineRoot, out, landing: true, fail: assert.fail,
    esbuild: { ...esbuild, async build(options) {
      const build = await esbuild.build(options)
      if (options.entryPoints.main) graph = build.metafile
      return build
    } },
  })
  assert.ok(existsSync(join(out, 'assets', result.landingScript.view)) && existsSync(join(out, 'assets', result.landingScript.extras)))
  const writer = result.entryFiles['paged-worker']
  assert.ok(writer && existsSync(join(out, 'assets', writer)), 'the paged world worker is an addressable entry')
  for (const path of Object.keys(graph.inputs)) {
    assert.doesNotMatch(path, /(?:kits\/test\/motion\/|motion-lab\.mjs|studio\/motion\.mjs|sf\/character-render\.mjs)/, 'Motion Lab stays offline')
  }
  const outputs = graph.outputs
  const main = Object.keys(outputs).find(file => outputs[file].entryPoint === '../games/voxels-world/places/sf/client.ts')
  assert.ok(main)
  const initial = new Set([main])
  const inputs = new Set()
  for (const file of initial) {
    const chunk = outputs[file]
    for (const dep of chunk.imports) if (dep.kind === 'import-statement') initial.add(dep.path)
    for (const input of Object.keys(chunk.inputs)) {
      inputs.add(input)
      assert.ok(!input.startsWith('../kits/'), input)
    }
  }
  for (const path of ['page/paged-worker.ts', 'page/paged-runtime.ts', 'page/paged-effects.ts']) {
    assert.ok(graph.inputs[path] && !inputs.has(path), path + ' stays off the main thread')
  }
  assert.ok(inputs.has('../games/voxels-world/src/runtime.ts'), 'the live entry boots the shared runtime')
  assert.ok(!inputs.has('../games/voxels-world/src/simulation.ts'), 'headless simulation stays out of the client')
  for (const file of readdirSync(join(out, 'assets')).filter(f => f.endsWith('.js'))) {
    const body = readFileSync(join(out, 'assets', file), 'utf8')
    assert.doesNotMatch(body, /\.\.\/engine\/page\/valet\//, 'valet images and models resolve from the shipped page folder')
  }
  for (const kit of ['vehicles', 'characters', 'combat', 'open-world']) {
    assert.ok(Object.keys(graph.inputs).some(path => path.startsWith(`../kits/${kit}/`)), kit)
  }
})

// A friend's link has its card ahead of the game (#2386), but only where the realm's own rules let a server be joined.
test('the entry asks for the join first at a friend\'s link, and never where the realm joins nothing', async t => {
  const out = mkdtempSync(join(tmpdir(), 'vw-sf-join-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const { entryFiles, mainScriptHref } = await bundlePage({ root: engineRoot, out, esbuild: require('esbuild'), fail: assert.fail, extra: { offline: 'page/offline.ts', join: '../games/voxels-world/places/sf/join.ts' } })
  const entry = readFileSync(join(out, 'assets', mainScriptHref.split('/').at(-1)), 'utf8')
  const body = entry.replace(/^import\{openInstalledCity\}from"[^"]+";/, '').replaceAll('import(', 'load(')
  assert.ok(body.startsWith('await openInstalledCity()'), 'the entry is read whole')
  /** What the entry asks for at an address, in a realm of those rules, in order. */
  const asked = async (address, realm) => {
    const got = [], at = new URL(address, 'https://game.example')
    await new (async () => {}).constructor('openInstalledCity', 'load', 'location', 'document', body)(async () => {}, async (file) => { got.push(file.replace('./', '')) }, at, { getElementById: () => (realm === null ? null : { textContent: realm }) })
    return got.map((file) => Object.keys(entryFiles).find((key) => entryFiles[key] === file) ?? file)
  }
  const on = JSON.stringify({ rules: { lobbies: { master: 'https://master.example' } } }), off = JSON.stringify({ rules: { lobbies: false } })
  for (const link of ['/foggy-pelican-trolley', '/Foggy-Pelican-Trolley/', '/sf/?join=foggy-pelican-trolley']) {
    assert.deepEqual(await asked(link, on), ['join', 'main'], link)
    for (const realm of [off, '{}', '{"rules":{}}', 'not json', null]) assert.deepEqual(await asked(link, realm), ['main'], `${link} in ${realm}`)
  }
  assert.deepEqual(await asked('/sf/', on), ['main'])
})

// 2. engine/serve.mjs: serve /kit/*.css and /kit/*.woff2 with 200 and remove hardcoded personal VPS hostname from CSP
test('serve.mjs serves kit CSS/fonts and omits hardcoded personal VPS hostname from CSP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-serve-mime-'))
  const server = await serve('/dev/null', ['--world', join(dir, 'world.log')])
  try {
    const css = await fetch(`${server.url}/kit/voxelmorphism.css`)
    assert.equal(css.status, 200, `expected 200 for /kit/voxelmorphism.css, got ${css.status}`)
    assert.match(css.headers.get('content-type') ?? '', /^text\/css\b/)

    const font = await fetch(`${server.url}/kit/fonts/b612/b612-latin-400-normal.woff2`)
    assert.equal(font.status, 200, `expected 200 for kit woff2 font, got ${font.status}`)
    assert.equal(font.headers.get('content-type'), 'font/woff2')

    const home = await fetch(`${server.url}/`)
    const entry = (await home.text()).match(/<script type="module" src="([^"]+)"/)?.[1]
    assert.equal(entry, '/games/voxels-world/places/sf/client.ts')
    const client = await fetch(new URL(entry, server.url))
    assert.equal(client.status, 200)
    const main = (await client.text()).match(/from '([^']+main.ts)'/)?.[1]
    assert.equal(new URL(main, client.url).pathname, '/games/voxels-world/places/sf/main.ts')
    for (const path of ['games/voxels-world/places/sf/gameplay.ts', 'kits/characters/avatar-ctrl.ts',
      'kits/combat/combat-tools.ts', 'kits/vehicles/living/controller.ts', 'kits/open-world/street/models-render.ts']) {
      const response = await fetch(new URL(path, server.url))
      assert.equal(response.status, 200, path)
      assert.doesNotMatch(await response.text(), /\.\.\/engine\/page\//, path)
    }
    const csp = home.headers.get('content-security-policy') ?? ''
    assert.ok(csp.includes("connect-src 'self'"), 'expected connect-src in CSP')
    assert.ok(!csp.includes('vps-4ac3c2b9.vps.ovh.us'), `CSP still contains hardcoded personal VPS hostname: ${csp}`)
  } finally {
    server.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

// 3. engine/studio/bridge.mjs: multi-byte UTF-8 X-Studio-Secret must return 401, not 500 RangeError
test('studio bridge rejects multi-byte X-Studio-Secret of equal UTF-16 length with 401 instead of 500', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-bridge-auth-'))
  const bridge = await createStudioBridge({ port: 0, statePath: join(dir, 'state.json'), capturesDir: join(dir, 'captures') })
  try {
    // Craft a header with the exact same UTF-16 .length as bridge.secret, but larger UTF-8 byteLength
    const multiByte = 'é' + 'a'.repeat(bridge.secret.length - 1)
    assert.equal(multiByte.length, bridge.secret.length)
    assert.notEqual(Buffer.byteLength(multiByte, 'utf8'), Buffer.byteLength(bridge.secret, 'utf8'))
    const res = await fetch(`${bridge.url}/api/health`, {
      headers: { 'X-Studio-Secret': multiByte },
    })
    assert.equal(res.status, 401, `expected 401 for multi-byte secret, got ${res.status}`)
  } finally {
    await bridge.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// 6. engine/world.mjs: look(from, [0,0,0]) guard, ground-fetch .catch(), and no double { id, done: true }
test('world.mjs guards zero-length look(), catches ground-fetch rejections, and avoids double { id, done: true }', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-world-fixes-'))
  try {
    // 6a. look(from, [0, 0, 0]) via Worker directly
    const worker = new Worker(join(engineRoot, 'world.mjs'), {
      workerData: { core: join(engineRoot, 'page', 'core.wasm') },
    })
    try {
      const reply = await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('world worker look timeout')), 5000)
        worker.on('message', (m) => { if (m.id === 1) { clearTimeout(t); res(m) } })
        worker.on('error', (e) => { clearTimeout(t); rej(e) })
        worker.postMessage({ id: 1, look: { from: [0, 200, 0], to: [0, 0, 0] } })
      })
      assert.equal(reply.at, null, `zero-length look() should return at: null, got ${JSON.stringify(reply)}`)
      assert.equal(reply.kind, 0, `zero-length look() should return kind: 0, got ${JSON.stringify(reply)}`)
      assert.equal(reply.far, 800, `zero-length look() should return far: 800, got ${JSON.stringify(reply)}`)
    } finally {
      await worker.terminate()
    }

    // 6b & 6c. Released-world (GROUND) worker: no double { id, done: true } on blast/edit/gone asks,
    // and ground-fetch interval has .catch()
    const worldSrc = readFileSync(join(engineRoot, 'world.mjs'), 'utf8')
    const worldLines = worldSrc.split('\n')
    const idx = worldLines.findIndex((l) => l.includes('owners(now).map((b) => groundOf('))
    assert.ok(idx >= 0, 'could not locate ground refresh Promise.all in world.mjs')
    const stmt = worldLines.slice(idx, idx + 4).join('\n')
    assert.ok(
      /\.catch\s*\(/.test(stmt) || /\.then\s*\(\s*fresh\s*,/.test(stmt),
      `ground refresh Promise.all in world.mjs lacks rejection handler:\n${stmt}`,
    )

    // Test double-post in a real GROUND worker using a minimal synthetic release pointer + manifest
    const relDir = join(dir, 'rel')
    mkdirSync(relDir, { recursive: true })
    const manifestBytes = Buffer.from(JSON.stringify({
      version: 1,
      frame: '10n4250',
      levels: [{ level: 0, size: 1024, gstep: 1, sea: [], tiles: {} }],
      names: {},
      credits: [],
    }))
    const releaseHash = createHash('sha256').update(manifestBytes).digest('hex')
    const relSubdir = join(relDir, 'releases', releaseHash)
    mkdirSync(relSubdir, { recursive: true })
    writeFileSync(join(relSubdir, 'manifest.json'), manifestBytes)
    const pointerBytes = Buffer.from(JSON.stringify({
      version: 1,
      release: releaseHash,
      manifest: `releases/${releaseHash}/manifest.json`,
    }))
    writeFileSync(join(relDir, 'current.json'), pointerBytes)
    const groundWorker = new Worker(join(engineRoot, 'world.mjs'), {
      workerData: {
        core: join(engineRoot, 'page', 'core.wasm'),
        ground: {
          release: releaseHash,
          pointer: pathToFileURL(join(relDir, 'current.json')).href,
          bytes: pointerBytes,
          cache: join(dir, 'cache'),
          remote: null,
          heroes: Buffer.from('[]'),
          squares: null,
          kerbs: null,
          bridges: null,
          most: 64,
          arrive: { at: [0, 200, 0] },
        },
      },
    })
    try {
      const replies = []
      groundWorker.on('message', (m) => {
        if (m.id === 42) replies.push(m)
      })
      groundWorker.postMessage({ id: 42, ask: { by: 'tester', blast: [0, 200, 0], radius: 4 } })
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && replies.length === 0) {
        await new Promise((r) => setTimeout(r, 30))
      }
      // Wait a tick to ensure no duplicate second message arrives
      await new Promise((r) => setTimeout(r, 100))
      assert.deepEqual(replies, [{ id: 42, done: true }], `expected single { id: 42, done: true } reply in GROUND mode, got ${JSON.stringify(replies)}`)
    } finally {
      await groundWorker.terminate()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 7. Brand naming hygiene: no real-world brand/model names in the robotaxi services and their builders
test('engine/page/robotaxi*.ts contain no real-world vehicle brand name', () => {
  const forbidden = Buffer.from('d2F5bW8=', 'base64').toString('utf8')
  for (const file of ['robotaxi.ts', 'robotaxi-services.ts']) {
    const src = readFileSync(join(engineRoot, 'page', file), 'utf8')
    assert.equal(new RegExp(`\\b${forbidden}\\b`, 'i').test(src), false, `real-world vehicle brand name found in engine/page/${file}`)
  }
})

// 8. #1494: unified esbuild asset plugin guards static node:* imports in .mjs and rewrites new URL(..., import.meta.url)
test('createAssetPlugin flags static node:* imports in browser .mjs and rewrites asset URLs', async () => {
  const esbuild = await import('esbuild')
  const work = mkdtempSync(join(tmpdir(), 'vw-asset-plugin-'))
  try {
    mkdirSync(join(work, 'page'), { recursive: true })
    mkdirSync(join(work, 'make'), { recursive: true })
    writeFileSync(join(work, 'make', 'bad.mjs'), 'import { readFileSync } from "node:fs"; export const x = typeof readFileSync;\n')
    writeFileSync(join(work, 'make', 'ok.mjs'), 'export const load = () => (typeof process !== "undefined" ? import("node:fs/promises") : null);\n')
    writeFileSync(join(work, 'page', 'worker.ts'), 'export const w: number = 1;\n')
    writeFileSync(join(work, 'page', 'main.ts'), 'import { x } from "../make/bad.mjs"; import { load } from "../make/ok.mjs"; export const u = new URL("./worker.ts", import.meta.url).href; console.log(x, load, u);\n')

    const unmapped = new Set()
    const nodeImports = new Set()
    const built = await esbuild.build({
      absWorkingDir: work,
      entryPoints: { main: 'page/main.ts' },
      outdir: join(work, 'out'),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      write: false,
      plugins: [createAssetPlugin({ root: work, tokenForPath: { 'page/worker.ts': '__VW_ASSET_worker__' }, unmapped, nodeImports })],
    })
    assert.equal(unmapped.size, 0)
    assert.ok([...nodeImports].some((s) => s.includes('make/bad.mjs -> node:fs')), `expected static node:fs import flagged, got ${[...nodeImports].join(', ')}`)
    assert.ok(![...nodeImports].some((s) => s.includes('make/ok.mjs')), 'dynamic import("node:fs/promises") should not be flagged')
    const outText = built.outputFiles[0].text
    assert.ok(outText.includes('__VW_ASSET_worker__'), 'new URL("./worker.ts", import.meta.url) should be rewritten to token')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

// 9. #1494: dist-sf game CSS subset omits unused SaaS CSS while keeping hardware-v2 & fonts
test('assembleGameCss is much smaller than full voxelmorphism.css and keeps hardware-v2 and font rules', async () => {
  const esbuild = await import('esbuild')
  const full = readFileSync(join(engineRoot, 'kit', 'voxelmorphism.css'), 'utf8')
  const gameRaw = assembleGameCss(join(engineRoot, 'kit'))
  const gameMin = (await esbuild.transform(gameRaw, { loader: 'css', minify: true })).code
  assert.ok(gameMin.length < full.length * 0.45, `expected minified game CSS (${gameMin.length}) < 45% of full (${full.length})`)
  assert.ok(gameMin.includes('.vx-deck') && gameMin.includes('.vx-hw-key'), 'game CSS must keep hardware-v2 classes')
  assert.ok(gameMin.includes('@font-face'), 'game CSS must keep @font-face declarations')
  assert.ok(!gameMin.includes('.vx-calendar'), 'game CSS must omit unused SaaS calendar styles')
  assert.match(
    gameRaw,
    /\.vx-toggle-group\s*>\s*label\s*>\s*input\s*\{[^}]*position:\s*absolute[^}]*opacity:\s*0/,
    'game CSS must include toggle-group.css so native radio inputs stay hidden inside settings/menu banks',
  )

  // Every kit/css/<stem>.css whose primary .vx-<stem> (or .vx-<stem>-*) class is used by game UI must be in GAME_CSS_FILES.
  const repoRoot = resolve(engineRoot, '..')
  const gameSet = new Set(GAME_CSS_FILES)
  const used = new Set()
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        if (!['node_modules', 'dist', 'test'].includes(ent.name)) walk(join(dir, ent.name))
        continue
      }
      if (!/\.(ts|js|mjs|html|css)$/.test(ent.name)) continue
      const txt = readFileSync(join(dir, ent.name), 'utf8')
      for (const m of txt.matchAll(/\bvx-[a-z0-9_-]+\b/g)) used.add(m[0])
    }
  }
  for (const dir of [join(engineRoot, 'page'), join(repoRoot, 'games', 'voxels-world')]) {
    if (existsSync(dir)) walk(dir)
  }
  const missing = []
  const cssDir = join(engineRoot, 'kit', 'css')
  for (const file of readdirSync(cssDir).filter((n) => n.endsWith('.css')).sort()) {
    if (gameSet.has(file)) continue
    const stem = file.slice(0, -4)
    const txt = readFileSync(join(cssDir, file), 'utf8')
    const classes = [...new Set([...txt.matchAll(/\.vx-[a-z0-9_-]+/g)].map((m) => m[0].slice(1)))]
    const hits = classes.filter((c) => used.has(c) && (c === `vx-${stem}` || c.startsWith(`vx-${stem}-`)))
    if (hits.length) missing.push(`${file} (${hits.join(', ')})`)
  }
  assert.deepEqual(missing, [], `kit/css files used by game UI missing from GAME_CSS_FILES: ${missing.join('; ')}`)
})

// 10. #1494: serve.mjs streams /bay/*.bay asynchronously with Content-Length and serves cached TS cleanly
test('serve.mjs streams /bay/*.bay tiles asynchronously and caches stripped TS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-serve-bay-'))
  const bayRoot = join(dir, 'bay')
  mkdirSync(join(bayRoot, 'packs', 'tiles', '0'), { recursive: true })
  const payload = Buffer.alloc(64 * 1024, 0x5a)
  writeFileSync(join(bayRoot, 'packs', 'tiles', '0', '12_-34.bay'), payload)
  const prevBayRoot = process.env.VILLAGE_BAY_ROOT
  process.env.VILLAGE_BAY_ROOT = bayRoot
  const server = await serve('/dev/null', ['--world', join(dir, 'world.log')])
  try {
    const bayRes = await fetch(`${server.url}/bay/tiles/0/12_-34.bay`)
    assert.equal(bayRes.status, 200)
    assert.equal(Number(bayRes.headers.get('content-length')), payload.length)
    const got = Buffer.from(await bayRes.arrayBuffer())
    assert.equal(got.equals(payload), true)

    const missing = await fetch(`${server.url}/bay/tiles/0/99_99.bay`)
    assert.equal(missing.status, 404)

    // Repeat fetch of a TS module exercises the mtime+size stripTypeScriptTypes cache.
    const ts1 = await fetch(`${server.url}/page/keys.ts`)
    assert.equal(ts1.status, 200)
    const body1 = await ts1.text()
    const ts2 = await fetch(`${server.url}/page/keys.ts`)
    assert.equal(ts2.status, 200)
    const body2 = await ts2.text()
    assert.equal(body2, body1)
  } finally {
    if (prevBayRoot === undefined) delete process.env.VILLAGE_BAY_ROOT
    else process.env.VILLAGE_BAY_ROOT = prevBayRoot
    server.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

// The game's own bundle asks for thousands of lengths a frame, and V8's `Math.hypot` makes garbage of every number it is given (#2590).
test('a bundle has no Math.hypot left in it, and its lengths are the same', async () => {
  const esbuild = await import('esbuild')
  const source = 'export const long = (...v) => Math.hypot(...v); export const two = (a, b) => Math.hypot(a, b); export const three = (a, b, c) => Math.hypot(a - 1, b, c)'
  for (const minify of [true, false]) {
    const built = await esbuild.build({ stdin: { contents: source }, bundle: true, minify, format: 'esm', target: 'es2022', write: false, ...LENGTHS })
    const text = built.outputFiles[0].text
    assert.ok(!/Math\s*\.\s*hypot|["']hypot["']/.test(text), text)
    const { long, two, three } = await import(`data:text/javascript,${encodeURIComponent(text)}`)
    const same = (a, b) => assert.ok(Object.is(a, b) || Math.abs(a - b) <= Math.abs(b) * 4e-16, `${a}, not ${b}`)
    for (const v of [[], [-3], [3, 4], [1e-9, -2e-9, 7], [520436.4, 498.7, 668834.9, 0.25], [1, 2, 3, 4, 5, 6], [0, 0], [NaN, 1], [Infinity, 2]]) same(long(...v), Math.hypot(...v))
    same(two(-0.3, 12.7), Math.hypot(-0.3, 12.7)); same(three(9, 2, 6), Math.hypot(8, 2, 6))
  }
  const bundler = readFileSync(join(engineRoot, 'sf/bundle.mjs'), 'utf8')
  assert.equal(bundler.split('esbuild.build(').length - 1, bundler.split('...LENGTHS').length, 'every bundle but the sound worklet has them')
})
