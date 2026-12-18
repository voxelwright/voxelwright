#!/usr/bin/env node
// The Car Factory (#1028): one process on this machine that owns the queue of car jobs and runs them, with the page
// people use (public/) and the HTTP API the page, the MCP tools (mcp.mjs) and scripts share. Whoever asks for a car,
// it goes through the same workflow and the same stage programs.
//
//   node engine/factory/server.mjs [--port 5770] [--host 127.0.0.1] [--data ~/.village/engine/factory]
//        [--python <venv python>] [--blender <blender>] [--workbench-dir <dir>] [--engine http://127.0.0.1:5740] [--offline]
//
// --offline never reads the fal key or launches agy (for checks and trials on files already made).
// It listens on this machine only (or a host on the owner's private network with --host). The page's own requests
// are let through by their Origin; every other client sends the per-start token from <data>/daemon.json (mode 0600).
// Python and Blender: --python/--blender, else VW_ASSEMBLE_PYTHON/VW_BLENDER, else <data>/config.json, else the
// assembler's defaults. A flag given once is kept in config.json.
import { execFileSync } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, createReadStream, existsSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { extname, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { brandForCar } from '../page/brands.ts'
import { falKey } from './fal.mjs'
import { checkLocalMeshPrereqs } from './local-mesh.mjs'
import { cleanEnv, createRunner, gateRows } from './runner.mjs'
import { DEFAULT_DATA, MAX_UPLOAD, openStore, slug, writeJsonAtomic } from './store.mjs'
import { BASE_DIR, checkOverride, EDITABLE, estimate, HERE, KINDS, listBases, loadBase, MODELS, REPO, resolveWorkflow, workflowFaults } from './workflow.mjs'

const KIT = join(REPO, 'engine/kit')
const CORE_WASM = join(REPO, 'engine/page/core.wasm')
/** engine/package.json's dependencies not installed: the assembler's reduce step calls meshoptimizer and mikktspace through Node. */
export function missingPackages(repo = REPO) {
  let deps = {}
  try { deps = JSON.parse(readFileSync(join(repo, 'engine/package.json'), 'utf8')).dependencies ?? {} } catch {}
  return Object.keys(deps).filter((n) => !existsSync(join(repo, 'engine/node_modules', n, 'package.json')))
}
const TYPES = { '.woff2': 'font/woff2', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.glb': 'model/gltf-binary', '.bin': 'application/octet-stream', '.txt': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml' }

export function httpError(status, message) { return Object.assign(new Error(message), { status }) }

/** Resolves Python, Blender and the rest from flags, the environment and config.json, keeping flags for next time. */
export function loadConfig(store, flags = {}) {
  const path = join(store.dirs.root, 'config.json')
  let saved = {}
  try { saved = JSON.parse(readFileSync(path, 'utf8')) } catch {}
  const which = (b) => { try { return execFileSync('which', [b], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: cleanEnv() }).trim() || null } catch { return null } }
  const keep = {}
  for (const k of ['python', 'blender', 'workbenchDir', 'engine', 'localMeshRoot', 'localMeshPython', 'localMeshModel', 'localMeshPixalDir', 'localMeshNafDir', 'localMeshHome']) if (flags[k]) keep[k] = k === 'engine' ? flags[k] : resolve(flags[k])
  if (Object.keys(keep).length) writeJsonAtomic(path, { ...saved, ...keep })
  const cfg = {
    offline: Boolean(flags.offline),
    python: keep.python ?? process.env.VW_ASSEMBLE_PYTHON ?? saved.python ?? join(homedir(), '.village/engine/assemble/venv/bin/python'),
    blender: keep.blender ?? process.env.VW_BLENDER ?? saved.blender ?? which('blender'),
    workbenchDir: keep.workbenchDir ?? saved.workbenchDir ?? join(tmpdir(), 'vw-workbench'),
    engine: keep.engine ?? saved.engine ?? 'http://127.0.0.1:5740',
    ...(keep.localMeshRoot ?? saved.localMeshRoot ? { localMeshRoot: keep.localMeshRoot ?? saved.localMeshRoot } : {}),
    ...(keep.localMeshPython ?? saved.localMeshPython ? { localMeshPython: keep.localMeshPython ?? saved.localMeshPython } : {}),
    ...(keep.localMeshModel ?? saved.localMeshModel ? { localMeshModel: keep.localMeshModel ?? saved.localMeshModel } : {}),
    ...(keep.localMeshPixalDir ?? saved.localMeshPixalDir ? { localMeshPixalDir: keep.localMeshPixalDir ?? saved.localMeshPixalDir } : {}),
    ...(keep.localMeshNafDir ?? saved.localMeshNafDir ? { localMeshNafDir: keep.localMeshNafDir ?? saved.localMeshNafDir } : {}),
    ...(keep.localMeshHome ?? saved.localMeshHome ? { localMeshHome: keep.localMeshHome ?? saved.localMeshHome } : {}),
  }
  const localMesh = checkLocalMeshPrereqs({ config: cfg })
  // core.wasm is built, not checked in: the fairing step needs it (a fresh worktree has none). So are engine/'s packages.
  cfg.found = { python: Boolean(cfg.python && existsSync(cfg.python)), blender: Boolean(cfg.blender && existsSync(cfg.blender)), core: existsSync(CORE_WASM), packages: missingPackages(), agy: !cfg.offline && Boolean(which('agy')), localMesh: localMesh.ok }
  return cfg
}

/**
 * Takes the one-process lock; returns a release function, or throws naming the process that holds it. Two processes
 * breaking the same stale lock can both believe they took it, so `release.owns()` reads it again: the runner asks
 * before it starts a step or sends to fal, and the one that lost does neither.
 */
export function takeLock(store, { emptyGraceMs = 2000 } = {}) {
  const lock = join(store.dirs.root, 'daemon.lock')
  const owns = () => { try { return readFileSync(lock, 'utf8') === String(process.pid) } catch { return false } }
  const isAlive = (raw) => {
    const pid = /^\d+$/.test(raw) ? Number(raw) : NaN
    if (!Number.isInteger(pid) || pid <= 0) return { alive: false, pid }
    try { process.kill(pid, 0); return { alive: true, pid } } catch (err) { return { alive: err?.code === 'EPERM', pid } }
  }
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(lock, 'wx')
      writeFileSync(fd, String(process.pid)); closeSync(fd)
      return Object.assign(() => { if (owns()) rmSync(lock, { force: true }) }, { owns })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let raw = ''
      try { raw = readFileSync(lock, 'utf8').trim() } catch (readErr) {
        if (readErr?.code === 'ENOENT') continue
        throw readErr
      }
      if (raw === '') {
        let mtimeMs = Date.now()
        try { mtimeMs = statSync(lock).mtimeMs } catch (statErr) {
          if (statErr?.code === 'ENOENT') continue
          throw statErr
        }
        if (Date.now() - mtimeMs < emptyGraceMs) {
          throw new Error(`the factory is starting (empty lock created recently); see ${join(store.dirs.root, 'daemon.json')}`)
        }
        // Revalidate right before removing so a concurrent starter that just wrote its PID is never clobbered.
        try { raw = readFileSync(lock, 'utf8').trim() } catch (readErr) {
          if (readErr?.code === 'ENOENT') continue
          throw readErr
        }
      }
      const { alive, pid } = isAlive(raw)
      if (alive && pid !== process.pid) throw new Error(`the factory already runs (process ${pid}); see ${join(store.dirs.root, 'daemon.json')}`)
      rmSync(lock, { force: true })
    }
  }
  throw new Error('could not take the factory lock')
}

/** The assembler's own nodes for one job, filtered to the route it ran, with times and logs. */
function assemblerNodes(outDir, runLog, defaultRoute = 'uncut') {
  const list = JSON.parse(readFileSync(join(REPO, 'engine/sf/assemble/nodes.json'), 'utf8'))
  let args = null
  try { args = JSON.parse(readFileSync(join(outDir, 'work', 'args.json'), 'utf8')) } catch {}
  const route = args?.route ?? (args?.glass ? 'twomesh' : defaultRoute)
  let times = {}
  try { times = JSON.parse(readFileSync(join(outDir, 'times.json'), 'utf8')) } catch {}
  const failed = [...tail(runLog, 400).matchAll(/^node (\w+) failed\b/gm)].at(-1)?.[1] ?? null
  return (list.nodes ?? []).filter((n) => !n.routes || n.routes.includes(route)).map((n) => {
    const logPath = join(outDir, 'work', 'logs', `${n.name}.log`)
    return { name: n.name, tool: n.tool, program: n.program, when: n.when ?? null, ms: times[n.name]?.ms ?? null, at: times[n.name]?.at ?? null, log: existsSync(logPath), failed: n.name === failed }
  })
}

function tail(path, lines = 200) {
  try { return readFileSync(path, 'utf8').split('\n').slice(-lines).join('\n') } catch { return '' }
}

const inside = (root, p) => { const r = relative(root, p); return r && !r.startsWith('..') && !r.startsWith(sep) && !r.includes(`..${sep}`) }

export function createFactory({ data = DEFAULT_DATA, flags = {}, fetchImpl = fetch, keyFn = falKey, slots, mesh, bases = BASE_DIR, ownsLock, engineFetch, imageProvider, localMeshProvider } = {}) {
  const store = openStore(data)
  const config = loadConfig(store, flags)
  if (config.offline) keyFn = () => null
  const clients = new Set()
  const emit = (ev) => {
    const line = `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`
    for (const c of clients) {
      if (c.destroyed || c.writableEnded) { clients.delete(c); continue }
      try { c.write(line) } catch { clients.delete(c) }
    }
  }
  const runner = createRunner({ store, config, emit, fetchImpl, keyFn, slots, mesh, bases, ownsLock, engineFetch, ...(imageProvider ? { imageProvider } : {}), ...(localMeshProvider ? { localMeshProvider } : {}) })
  let gitSha = null
  try { gitSha = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: cleanEnv() }).trim() } catch {}

  const listWorkflows = () => {
    const overlays = store.listOverlays()
    const shipped = listBases(bases).map((b) => ({ id: b.id, name: b.name, about: b.about, base: b.id, parent: null, kind: 'base' }))
    return [
      ...shipped.map((b) => { const own = overlays.find((o) => o.id === b.id); return { ...b, versions: own?.versions.map(({ v, at, note, by }) => ({ v, at, note, by })) ?? [] } }),
      ...overlays.filter((o) => !shipped.some((b) => b.id === o.id)).map((o) => ({ id: o.id, name: o.name, base: o.base, parent: o.parent, kind: 'fork', created: o.created, versions: o.versions.map(({ v, at, note, by }) => ({ v, at, note, by })) })),
    ]
  }

  function editWorkflow(id, { node, change, note = '', by = 'page' }) {
    if (!node || !change || typeof change !== 'object') throw httpError(400, 'an edit names a node and a change')
    const current = resolveWorkflow(id, undefined, store.readOverlay, bases)
    const base = loadBase(current.base, bases)
    const baseNode = base.nodes.find((n) => n.id === node)
    if (!baseNode) throw httpError(400, `workflow ${id} has no node ${node}`)
    try { checkOverride(baseNode, change) } catch (e) { throw httpError(400, e.message) }
    let doc = store.readOverlay(id)
    if (!doc) {
      if (current.id !== id || !listBases(bases).some((b) => b.id === id)) throw httpError(404, `no workflow ${id}`)
      doc = { id, name: base.name, base: base.id, parent: null, created: new Date().toISOString(), versions: [] }
    }
    const prev = doc.versions.at(-1)?.overrides ?? {}
    const overrides = { ...prev, [node]: { ...(prev[node] ?? {}), ...change } }
    if (change.provider && !change.model && change.provider !== current.nodes.find((n) => n.id === node)?.provider) delete overrides[node].model
    // A change back to the base's own value is no change: keep overlays naming only what differs.
    for (const k of Object.keys(overrides[node])) if (JSON.stringify(overrides[node][k]) === JSON.stringify(baseNode[k])) delete overrides[node][k]
    if (!Object.keys(overrides[node]).length) delete overrides[node]
    if (JSON.stringify(overrides) === JSON.stringify(prev)) return resolveWorkflow(id, undefined, store.readOverlay, bases) // no change, no new version
    const candidate = { ...doc, versions: [...doc.versions, { v: doc.versions.length + 1, at: new Date().toISOString(), by: String(by).slice(0, 80), note: String(note).slice(0, 300), overrides }] }
    const faults = workflowFaults(resolveWorkflow(id, candidate.versions.length, (x) => (x === id ? candidate : store.readOverlay(x)), bases))
    if (faults.length) throw httpError(400, `that edit breaks the workflow:\n  ${faults.join('\n  ')}`)
    store.writeOverlay(candidate)
    emit({ type: 'workflows' })
    return resolveWorkflow(id, undefined, store.readOverlay, bases)
  }

  function forkWorkflow(id, { name, by = 'page' }) {
    const from = resolveWorkflow(id, undefined, store.readOverlay, bases)
    let fid = slug(name, 40)
    if (!fid) throw httpError(400, 'a fork needs a name')
    if (!fid.startsWith(`${from.base}-`)) fid = `${from.base}-${fid}`
    if (store.readOverlay(fid) || listBases(bases).some((b) => b.id === fid)) throw httpError(409, `a workflow ${fid} already exists`)
    const doc = { id: fid, name: String(name).trim().slice(0, 60), base: from.base, parent: store.readOverlay(id) ? id : null, created: new Date().toISOString(), by: String(by).slice(0, 80), versions: [] }
    store.writeOverlay(doc)
    emit({ type: 'workflows' })
    return resolveWorkflow(fid, undefined, store.readOverlay, bases)
  }

  function jobDetail(id) {
    const job = runner.job(id)
    const out = { ...job, summary: runner.summary(job) }
    const asm = job.snapshot.nodes.find((n) => n.assembler)
    if (asm && existsSync(join(runner.nodeDir(job, asm.id), 'out'))) {
      const asmArgs = asm.args ?? []
      const rIdx = asmArgs.indexOf('--route')
      const defaultRoute = asmArgs.includes('--glass') || (rIdx >= 0 && asmArgs[rIdx + 1] === 'twomesh') ? 'twomesh' : 'uncut'
      out.assembler = assemblerNodes(join(runner.nodeDir(job, asm.id), 'out'), job.nodes[asm.id].status === 'failed' ? join(runner.nodeDir(job, asm.id), 'log.txt') : null, defaultRoute)
      if (!job.review) out.gates = gateRows(join(runner.nodeDir(job, asm.id), 'out'))
    }
    return out
  }

  function status() {
    const jobs = runner.jobs()
    const count = (s) => jobs.filter((j) => j.status === s).length
    const localMesh = checkLocalMeshPrereqs({ config })
    return {
      ok: true, repo: REPO, sha: gitSha, data: store.dirs.root,
      tools: {
        python: config.python,
        blender: config.blender,
        localMesh: { ok: localMesh.ok, python: localMesh.resolved.localMeshPython, model: localMesh.resolved.localMeshModel, missing: localMesh.missing.map((m) => m.name) },
        found: { ...config.found, core: existsSync(CORE_WASM), packages: missingPackages(), localMesh: localMesh.ok },
        falKey: Boolean(keyFn()),
      },
      queue: { queued: count('queued'), running: count('running'), waiting: count('waiting'), review: count('review'), failed: count('failed') },
      busy: runner.busy(), running: runner.running(),
      engine: config.engine, workbenchDir: config.workbenchDir,
    }
  }

  return { store, config, runner, emit, clients, bases, listWorkflows, editWorkflow, forkWorkflow, jobDetail, status }
}

export function createHttp(factory, { token, hosts }) {
  const { store, runner, bases } = factory
  const send = (res, code, body, type = TYPES['.json']) => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.end(type === TYPES['.json'] ? JSON.stringify(body) : body)
  }
  const tokenOk = (req) => {
    const a = String(req.headers.authorization ?? '')
    if (!a.startsWith('Bearer ')) return false
    const got = Buffer.from(a.slice(7)), want = Buffer.from(token)
    return got.length === want.length && timingSafeEqual(got, want)
  }
  /** Why a request is refused, or null. */
  const refused = (req, mutating) => {
    if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) return 'unknown host'
    if (tokenOk(req)) return null
    const site = String(req.headers['sec-fetch-site'] ?? '')
    if (site && site !== 'same-origin' && site !== 'none') return 'cross-site request'
    if (!mutating) return null
    const origin = req.headers.origin
    try { if (origin && hosts.has(new URL(origin).host.toLowerCase())) return null } catch {}
    return 'a change needs the page or the token'
  }
  const readBody = (req, limit) => new Promise((ok, fail) => {
    const chunks = []; let n = 0
    req.on('data', (c) => { n += c.length; if (n > limit) { fail(httpError(413, `the request is over ${Math.round(limit / 1048576)} MB`)); req.destroy() } else chunks.push(c) })
    req.on('end', () => ok(Buffer.concat(chunks)))
    req.on('error', fail)
  })
  const json = async (req) => { const b = await readBody(req, 1 << 20); try { return b.length ? JSON.parse(b) : {} } catch { throw httpError(400, 'the body is not JSON') } }
  const by = (req, body) => (tokenOk(req) ? `agent${body?.by ? `: ${String(body.by).slice(0, 60)}` : ''}` : 'page')
  const sendFile = (res, path) => {
    const st = statSync(path)
    if (!st.isFile()) throw httpError(404, 'not a file')
    res.writeHead(200, { 'Content-Type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    createReadStream(path).pipe(res)
  }
  const PAGE_CSP = "default-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'"

  return async (req, res) => {
    const url = new URL(req.url, 'http://x')
    const p = url.pathname
    const mutating = !['GET', 'HEAD'].includes(req.method)
    try {
      const why = refused(req, mutating)
      if (why) return send(res, 403, { error: why })

      if (!p.startsWith('/api/')) {
        if (mutating) throw httpError(405, 'not here')
        // The Voxelmorphism kit's plain CSS and its fonts, from the checkout (no kit script: the page is plain).
        const kit = p === '/kit/voxelmorphism.css' || p.startsWith('/kit/fonts/')
        const root = kit ? KIT : join(HERE, 'public')
        const rel = p === '/' ? 'index.html' : normalize(decodeURIComponent(p.slice(kit ? 5 : 1)))
        const file = join(root, rel)
        if (!inside(root, file) || !existsSync(file)) throw httpError(404, 'no such page')
        res.setHeader('Content-Security-Policy', PAGE_CSP)
        res.setHeader('Referrer-Policy', 'no-referrer')
        return sendFile(res, file)
      }
      const parts = p.split('/').slice(2).map(decodeURIComponent)
      const [a, b, c, d, e] = parts
      if (a === 'status') return send(res, 200, factory.status())
      if (a === 'events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
        res.write(': hello\n\n')
        factory.clients.add(res)
        const beat = setInterval(() => {
          if (res.destroyed || res.writableEnded) { clearInterval(beat); factory.clients.delete(res); return }
          try { res.write(': beat\n\n') } catch { clearInterval(beat); factory.clients.delete(res) }
        }, 20_000)
        req.on('close', () => { clearInterval(beat); factory.clients.delete(res) })
        return
      }
      if (a === 'models') return send(res, 200, { kinds: Object.fromEntries(Object.entries(KINDS).map(([k, v]) => [k, v.providers])), models: Object.fromEntries(Object.entries(MODELS).map(([k, m]) => [k, Object.entries(m).map(([id, x]) => ({ id, label: x.label, provider: x.provider ?? 'fal', cost: x.cost({}) }))])), editable: EDITABLE })
      if (a === 'uploads' && !b && req.method === 'POST') return send(res, 200, store.saveUpload(await readBody(req, MAX_UPLOAD)))
      if (a === 'uploads' && b && !c) return sendFile(res, store.uploadPath(b))
      if (a === 'brands' && !b) {
        if (req.method === 'POST') { const body = await json(req); return send(res, 200, store.addBrand({ name: body.name, badgeFile: body.badge ? store.uploadPath(body.badge) : null })) }
        return send(res, 200, store.listBrands().map((x) => ({ id: x.id, name: x.name, shipped: Boolean(x.shipped), badge: Boolean(x.badge) })))
      }
      if (a === 'brands' && b && c === 'preview' && !d && !mutating) {
        const brand = brandForCar(b)
        if (brand?.id !== b) throw httpError(404, 'no brand preview')
        return sendFile(res, fileURLToPath(brand.badgeUrl))
      }
      if (a === 'brands' && b && c === 'badge') { const br = store.brand(b); if (!br?.badge) throw httpError(404, 'no badge'); return sendFile(res, br.badge) }
      if (a === 'garage') return send(res, 200, store.listGarage())
      if (a === 'workflows') {
        if (!b) return send(res, 200, factory.listWorkflows())
        if (!c && !mutating) {
          const wf = resolveWorkflow(b, url.searchParams.has('version') ? Number(url.searchParams.get('version')) : undefined, store.readOverlay, bases)
          return send(res, 200, { ...wf, faults: workflowFaults(wf), estimate: estimate(wf) })
        }
        const body = await json(req)
        if (c === 'edit' && req.method === 'POST') return send(res, 200, factory.editWorkflow(b, { ...body, by: by(req, body) }))
        if (c === 'fork' && req.method === 'POST') return send(res, 200, factory.forkWorkflow(b, { ...body, by: by(req, body) }))
        throw httpError(404, 'no such workflow action')
      }
      if (a === 'jobs') {
        if (!b) {
          if (req.method === 'POST') {
            const body = await json(req)
            const job = runner.createJob({ workflow: body.workflow ?? 'car', version: body.version, inputs: body.inputs ?? {}, by: by(req, body), intent: body.intent ?? null })
            return send(res, 200, runner.summary(job))
          }
          const status = url.searchParams.get('status')
          return send(res, 200, runner.jobs().filter((j) => !status || j.status === status).map(runner.summary))
        }
        if (!c) return send(res, 200, factory.jobDetail(b))
        if (c === 'files') {
          const root = store.jobDir(b)
          const file = resolve(root, normalize(parts.slice(3).join('/')))
          if (!inside(root, file) || !existsSync(file)) throw httpError(404, 'no such file')
          return sendFile(res, file)
        }
        if (c === 'nodes' && d && e === 'log') {
          const job = runner.job(b)
          if (!job.snapshot.nodes.some((n) => n.id === d)) throw httpError(404, 'no such step')
          return send(res, 200, tail(join(runner.nodeDir(job, d), 'log.txt'), Number(url.searchParams.get('tail') ?? 200)), TYPES['.txt'])
        }
        if (c === 'assembler' && d && e === 'log') {
          const job = runner.job(b)
          const asm = job.snapshot.nodes.find((n) => n.assembler)
          if (!asm || !/^[a-z0-9_]+$/.test(d)) throw httpError(404, 'no such log')
          return send(res, 200, tail(join(runner.nodeDir(job, asm.id), 'out', 'work', 'logs', `${d}.log`), Number(url.searchParams.get('tail') ?? 200)), TYPES['.txt'])
        }
        if (!mutating) throw httpError(404, 'no such job resource')
        const body = await json(req)
        const who = by(req, body)
        if (c === 'retry') return send(res, 200, runner.summary(runner.retry(b, { from: body.from ?? null, latest: Boolean(body.latest), by: who })))
        if (c === 'cancel') return send(res, 200, runner.summary(runner.cancel(b, { by: who })))
        if (c === 'add') return send(res, 200, runner.summary(runner.add(b, { by: who, carId: body.carId ?? null })))
        if (c === 'podium') return send(res, 200, await runner.podium(b))
        if (c === 'portraits') return send(res, 200, await runner.portraits(b, { check: Boolean(body.check) }))
        if (c === 'nodes' && d && e === 'import') return send(res, 200, runner.summary(runner.importStep(b, d, body.upload, { by: who })))
      }
      throw httpError(404, 'no such API')
    } catch (err) {
      const code = err.status ?? 500
      if (code >= 500) console.error(`factory: ${req.method} ${p}: ${err.stack ?? err}`)
      if (!res.headersSent) send(res, code, { error: err.message })
      else res.end()
    }
  }
}

const OPTIONS = {
  port: { type: 'string' }, host: { type: 'string' }, data: { type: 'string' },
  python: { type: 'string' }, blender: { type: 'string' }, 'workbench-dir': { type: 'string' }, engine: { type: 'string' },
  offline: { type: 'boolean' }, help: { type: 'boolean' },
}

async function main() {
  const { values: o } = parseArgs({ options: OPTIONS, strict: true })
  if (o.help) { console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n')); return }
  const port = Number(o.port ?? 5770)
  const host = o.host ?? '127.0.0.1'
  let release = null
  const factory = createFactory({ data: o.data ?? DEFAULT_DATA, flags: { offline: o.offline, python: o.python, blender: o.blender, workbenchDir: o['workbench-dir'], engine: o.engine }, ownsLock: () => Boolean(release?.owns()) })
  release = takeLock(factory.store)
  const token = randomBytes(24).toString('hex')
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `${host}:${port}`.toLowerCase()])
  const server = createServer(createHttp(factory, { token, hosts }))
  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    try { await factory.runner.shutdown() } finally {
      release()
      rmSync(join(factory.store.dirs.root, 'daemon.json'), { force: true })
      process.exit(0)
    }
  }
  process.on('SIGINT', () => void stop()); process.on('SIGTERM', () => void stop())
  server.on('error', (e) => { release(); console.error(`factory: ${e.message}`); process.exit(1) })
  server.listen(port, host, () => {
    const url = `http://${host.includes(':') ? `[${host}]` : host}:${port}/`
    writeJsonAtomic(join(factory.store.dirs.root, 'daemon.json'), { pid: process.pid, url, port, host, token, started: new Date().toISOString(), repo: REPO }, 0o600)
    factory.runner.recover()
    const s = factory.status()
    console.log(`Car Factory at ${url}  (data ${s.data})`)
    console.log(`  python ${s.tools.python}${s.tools.found.python ? '' : '  [missing]'}`)
    console.log(`  blender ${s.tools.blender ?? '(none)'}${s.tools.found.blender ? '' : '  [missing]'}`)
    if (!s.tools.found.core) console.log(`  engine/page/core.wasm missing: the fairing step fails until \`npm --prefix engine run core\` builds it`)
    if (s.tools.found.packages.length) console.log(`  engine packages missing (${s.tools.found.packages.join(', ')}): the assembler's reduce step fails until \`npm --prefix engine ci\``)
    console.log(`  fal key ${s.tools.falKey ? 'found' : o.offline ? 'not read (--offline): steps on fal fail' : 'missing: image and 3D steps on fal will fail until FAL_KEY or the village-fal keyring entry is set'}`)
    console.log(`  queue ${JSON.stringify(s.queue)}`)
  })
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main().catch((e) => { console.error(e.message); process.exit(1) })
}
