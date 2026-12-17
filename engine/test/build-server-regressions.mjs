// Targeted headless regression tests for #1488 (Wave 1 Batch 1: bundle, serve, factory, bridge, world, brand hygiene).
// Run with: node --test engine/test/build-server-regressions.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { createRunner } from '../factory/runner.mjs'
import { createFactory, takeLock } from '../factory/server.mjs'
import { openStore } from '../factory/store.mjs'
import { bundlePage, createAssetPlugin } from '../sf/bundle.mjs'
import { newerSource } from '../sf/build-output.mjs'
import { assembleGameCss } from '../kit/tools/css.mjs'
import { createStudioBridge } from '../studio/bridge.mjs'
import { plain } from '../player/serve.mjs'
import { MIME_TYPES } from '../http-util.mjs'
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
          return { outputFiles: [{ contents: Buffer.from('export const dsp=1;') }] }
        }
        mkdirSync(opts.outdir, { recursive: true })
        const outputs = {}
        const writeChunk = (file, body, entryPoint, imports = []) => {
          writeFileSync(join(opts.outdir, file), body)
          outputs[join(opts.outdir, file)] = { ...(entryPoint ? { entryPoint } : {}), imports }
        }
        if (opts.entryPoints.landing) {
          writeChunk('l-leaf-AAAAAAAA.js', 'export const w="__VW_ASSET_worker__";')
          writeChunk('l-mid-BBBBBBBB.js', 'import{w}from"./l-leaf-AAAAAAAA.js";export const m=w;')
          writeChunk('landing-CCCCCCCC.js', 'import{m}from"./l-mid-BBBBBBBB.js";console.log(m);', opts.entryPoints.landing, [
            { kind: 'import-statement', path: join(opts.outdir, 'l-mid-BBBBBBBB.js') },
          ])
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
    assert.notEqual(b1.landingScript, b2.landingScript, 'landing entry hash must change when transitive worker changes')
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
  assert.ok(existsSync(join(out, 'assets', result.landingScript)))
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

// 3. engine/factory/server.mjs: takeLock rejects empty/non-positive PIDs & SSE emit prunes broken clients
test('factory takeLock recovers from empty/non-positive daemon.lock and emit prunes dead SSE clients', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-factory-lock-'))
  try {
    const store = openStore(dir)
    const lockPath = join(store.dirs.root, 'daemon.lock')
    // A brand-new empty lock must not be reclaimed immediately (concurrent starter between openSync and writeFileSync).
    writeFileSync(lockPath, '')
    assert.throws(() => takeLock(store), /starting|empty lock/i, 'fresh empty lock must respect grace period')
    // Stale empty lock (past grace period) and invalid/non-positive PIDs are safely reclaimed.
    const stale = new Date(Date.now() - 10_000)
    for (const bad of ['', '   \n', '0', '-1', 'not-a-pid']) {
      writeFileSync(lockPath, bad)
      utimesSync(lockPath, stale, stale)
      const release = takeLock(store)
      assert.equal(readFileSync(lockPath, 'utf8'), String(process.pid), `lock not reclaimed for ${JSON.stringify(bad)}`)
      release()
    }

    const factory = createFactory({ data: dir })
    const received = []
    const dead = { write() { throw new Error('EPIPE') } }
    const alive = { write(line) { received.push(line) } }
    factory.clients.add(dead)
    factory.clients.add(alive)
    assert.doesNotThrow(() => factory.emit({ type: 'ping', ok: true }))
    assert.equal(factory.clients.has(dead), false, 'broken SSE client must be pruned')
    assert.equal(factory.clients.has(alive), true, 'healthy SSE client must remain')
    assert.equal(received.length, 1, 'healthy SSE client must still receive the event')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 4. engine/factory/runner.mjs: close log.txt FD on failure/timeout and kill child process group
test('factory runner closes log.txt FD and kills grandchild process group on timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-factory-runner-'))
  let grandchildPid = null
  try {
    const basesDir = join(dir, 'bases')
    mkdirSync(basesDir, { recursive: true })
    const scriptRel = join('..', 'tmp-runner-child.mjs')
    const pidFile = join(dir, 'grandchild.pid')
    // Write a tiny script inside dir and point workflow at a relative path from repo root
    const childScript = join(dir, 'spawn-grandchild.mjs')
    writeFileSync(childScript, `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid))
setInterval(() => {}, 1000)
`)
    const relFromRepo = join('..', '..', '..', '..', '..', '..', '..', '..', '..', '..', childScript).replace(/^(\.\.\/)+/, '')
    // Use relative path from REPO (dirname of engineRoot) to childScript
    const repoRoot = resolve(engineRoot, '..')
    const relProgram = join(dir, 'spawn-grandchild.mjs')
    const { relative } = await import('node:path')
    writeFileSync(join(basesDir, 'timeout-test.json'), JSON.stringify({
      id: 'timeout-test',
      name: 'Timeout Test',
      inputs: { photos: { type: 'images', min: 1 } },
      nodes: [
        {
          id: 'hang',
          kind: 'program',
          tool: 'node',
          program: relative(repoRoot, relProgram),
          args: [],
          timeoutMin: 0.008, // ~480 ms
          out: { done: 'done.txt' },
        },
      ],
    }))
    const store = openStore(join(dir, 'data'))
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const photo = store.saveUpload(PNG).id
    const runner = createRunner({
      store,
      config: { python: null, blender: null, workbenchDir: dir, engine: 'http://127.0.0.1:1', found: { python: false, blender: false, core: true, packages: [] } },
      emit: () => {},
      bases: basesDir,
      ownsLock: () => true,
    })
    const job = runner.createJob({ workflow: 'timeout-test', inputs: { photos: [photo] }, by: 'test' })
    // Wait until the job settles to failed (timed out)
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const cur = store.readJob(job.id)
      if (cur.status === 'failed') break
      await new Promise((r) => setTimeout(r, 50))
    }
    const finalJob = store.readJob(job.id)
    assert.equal(finalJob.status, 'failed', `expected job to fail on timeout, got ${finalJob.status}`)

    // Give the OS a brief moment to reap the signaled grandchild
    await new Promise((r) => setTimeout(r, 150))
    assert.ok(existsSync(pidFile), 'child script did not start and write grandchild.pid')
    grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0)
    let grandchildAlive = false
    try { process.kill(grandchildPid, 0); grandchildAlive = true } catch {}
    assert.equal(grandchildAlive, false, `grandchild process ${grandchildPid} survived runner timeout (orphaned)`)

    // On Linux, verify no open FD in this process still points to the job's log.txt
    if (process.platform === 'linux' && existsSync('/proc/self/fd')) {
      const logPath = join(store.jobDir(job.id), 'nodes', 'hang', 'log.txt')
      const leaked = readdirSync('/proc/self/fd').filter((fd) => {
        try { return readlinkSync(`/proc/self/fd/${fd}`) === logPath } catch { return false }
      })
      assert.equal(leaked.length, 0, `log.txt FD leaked after timeout: ${leaked.join(', ')}`)
    }

    // Also verify runner.shutdown() aborts and awaits a detached child + grandchild cleanly before lock release
    const pidFile2 = join(dir, 'grandchild-shutdown.pid')
    writeFileSync(childScript, `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(pidFile2)}, String(gc.pid))
setInterval(() => {}, 1000)
`)
    writeFileSync(join(basesDir, 'shutdown-test.json'), JSON.stringify({
      id: 'shutdown-test',
      name: 'Shutdown Test',
      inputs: { photos: { type: 'images', min: 1 } },
      nodes: [
        {
          id: 'hang',
          kind: 'program',
          tool: 'node',
          program: relative(repoRoot, relProgram),
          args: [],
          timeoutMin: 10,
          out: { done: 'done.txt' },
        },
      ],
    }))
    const shutdownJob = runner.createJob({ workflow: 'shutdown-test', inputs: { photos: [photo] }, by: 'test' })
    const startDeadline = Date.now() + 5000
    while (Date.now() < startDeadline && !existsSync(pidFile2)) {
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.ok(existsSync(pidFile2), 'shutdown test child did not write grandchild-shutdown.pid')
    const gc2 = Number(readFileSync(pidFile2, 'utf8').trim())
    grandchildPid = gc2
    await runner.shutdown(3000)
    await new Promise((r) => setTimeout(r, 100))
    let gc2Alive = false
    try { process.kill(gc2, 0); gc2Alive = true } catch {}
    assert.equal(gc2Alive, false, `grandchild process ${gc2} survived runner.shutdown()`)
    // Shutdown-interrupted work must remain `running` on disk so recover() resumes it on next start
    assert.equal(store.readJob(shutdownJob.id).nodes.hang.status, 'running', 'shutdown-interrupted node must stay running for recover()')
  } finally {
    if (grandchildPid) { try { process.kill(grandchildPid, 'SIGKILL') } catch {} }
    rmSync(dir, { recursive: true, force: true })
  }
})

// 5. engine/studio/bridge.mjs: multi-byte UTF-8 X-Studio-Secret must return 401, not 500 RangeError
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

// 7. Brand naming hygiene: no real-world brand/model names in engine/page/robotaxi-maker.ts
test('engine/page/robotaxi-maker.ts contains no real-world vehicle brand name', () => {
  const src = readFileSync(join(engineRoot, 'page', 'robotaxi-maker.ts'), 'utf8')
  const forbidden = Buffer.from('d2F5bW8=', 'base64').toString('utf8')
  assert.equal(new RegExp(`\\b${forbidden}\\b`, 'i').test(src), false, 'real-world vehicle brand name found in engine/page/robotaxi-maker.ts')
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

// #1867: the plain host did not know .jpg, so it answered 404 for shop sign pictures that were there and every sign was
// photographed blank. Any picture, font or sound the page server sends, the plain host must send too.
test('the plain host sends every kind of picture, font and sound the page server does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-plain-host-'))
  const kinds = Object.entries(MIME_TYPES).filter(([, type]) => /^(image|font|audio)\//.test(type))
  for (const [end] of kinds) writeFileSync(join(dir, `a${end}`), 'x')
  const site = await plain(dir)
  try {
    for (const [end, type] of kinds) {
      const res = await fetch(`${site.url}/a${end}`)
      assert.equal(res.status, 200, `${end} is refused`)
      assert.equal(res.headers.get('content-type'), type)
      await res.text()
    }
  } finally {
    site.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

// #1867: a page was built with an engine compiled nine hours before its source was fixed, and every picture of it showed
// the fault as if the fix did not work.
test('an engine older than its source is named before a page is built with it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-old-core-')), wasm = join(dir, 'core.wasm'), at = (file, s) => utimesSync(file, s, s)
  try {
    mkdirSync(join(dir, 'src/bay'), { recursive: true })
    for (const file of ['Cargo.toml', 'src/lib.rs', 'src/bay/wall_planes.rs', 'core.wasm']) { writeFileSync(join(dir, file), 'x'); at(join(dir, file), 1000) }
    assert.equal(newerSource(dir, wasm), null)
    at(join(dir, 'src/bay/wall_planes.rs'), 2000)
    assert.equal(newerSource(dir, wasm), 'src/bay/wall_planes.rs')
    at(wasm, 3000)
    assert.equal(newerSource(dir, wasm), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
