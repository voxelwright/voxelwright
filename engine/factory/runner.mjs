// The Car Factory's queue and runner (#1028). One process owns it (server.mjs holds the lock). Jobs run in the order
// they were asked for; within the free slots (remote calls, one heavy program, two light ones) a later job's step
// starts while an earlier job's long step runs. Each step's state is written before and after it runs, so a restart
// picks up where the last process stopped:
//   - a paid call whose request id was saved is waited on again, never sent twice;
//   - a paid call stopped while it was being sent is marked failed with that said, for a person to retry;
//   - a program is run again (programs are free and write their outputs whole).
// A step is reused without running when its key (its settings, the programs it runs, and its inputs' keys) matches
// the one it last finished with, so an edit to one prompt reruns that step and the steps after it, and nothing else.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fetchResult, falKey, over, submit, wait } from './fal.mjs'
import { generateImage, imageDimensions } from './agy.mjs'
import { LOCAL_MESH_DEPS, runLocalMesh } from './local-mesh.mjs'
import { CAR_ID, EXT, newJobId, slug, sniff } from './store.mjs'
import { BASE_DIR, fill, KINDS, MODELS, REPO, resolveWorkflow, upstreamOf, workflowFaults } from './workflow.mjs'
import { isValidWheelId } from '../page/wheel-pack.ts'
import { badgeFiles } from '../sf/assemble/run.mjs'
import { checkReview } from './programs/review.mjs'

export const ACTIVE = ['queued', 'running', 'waiting']
export const PAID = (node) => node.kind !== 'program' && node.provider === 'fal'
/** A request fal still works on for this step as it is now, to wait on rather than pay for again. */
const live = (st, key) => Boolean(st.remote?.requestId && !st.remote.over && st.remote.key === key)
const MIME = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }
const SECRET_ENV = /(^|_)(KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i
/** This process's environment without its secrets: what every program it starts gets. */
export const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_ENV.test(k)))

/** Short ISO time. */
const iso = () => new Date().toISOString()

const hashCache = new Map()
/** The content hash of a file or of every file under a folder (bytecode caches left out). */
export function contentHash(path) {
  const st = statSync(path)
  const tag = `${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`
  const hit = hashCache.get(path)
  if (hit?.tag === tag && !st.isDirectory()) return hit.hash
  const h = createHash('sha256')
  if (st.isDirectory()) {
    for (const name of readdirSync(path).sort()) {
      if (name === '__pycache__' || name.startsWith('.')) continue
      h.update(name).update(contentHash(join(path, name)))
    }
  } else h.update(readFileSync(path))
  const hash = h.digest('hex')
  hashCache.set(path, { tag, hash })
  return hash
}

export function badgeHashes(value, icons) {
  return Object.fromEntries(Object.entries(badgeFiles(value, icons)).map(([end, path]) => [end, contentHash(path)]))
}

/** The gate rows a finished car carries: every row of the assembler's gate files, passing or not. */
export function gateRows(outDir) {
  const rows = []
  const read = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
  const gateDoc = read(join(outDir, 'gate.json'))
  if (gateDoc?.rows && typeof gateDoc.rows === 'object' && !Array.isArray(gateDoc.rows)) {
    for (const [row, info] of Object.entries(gateDoc.rows)) {
      rows.push({ gate: gateDoc.route ?? 'uncut', row, pass: info?.pass === true, ...(info?.why ? { why: info.why } : {}) })
    }
    return rows
  }
  const add = (gate, doc) => {
    if (!doc) return
    if (doc.pass && typeof doc.pass === 'object') for (const [row, ok] of Object.entries(doc.pass)) rows.push({ gate, row, pass: ok === true })
    else if (typeof doc.pass === 'boolean') rows.push({ gate, row: gate, pass: doc.pass })
    else if (typeof doc.PASS === 'boolean') rows.push({ gate, row: gate, pass: doc.PASS, ...(doc.why ? { why: doc.why } : {}) })
    for (const [k, v] of Object.entries(doc)) {
      if (!/^pass_at_/.test(k)) continue
      if (typeof v === 'boolean') rows.push({ gate, row: k, pass: v })
      else if (v && typeof v === 'object' && typeof v.car === 'boolean') rows.push({ gate, row: k, pass: v.car })
    }
  }
  add('gate', gateDoc)
  add('wheelgate', read(join(outDir, 'wheelgate.json')))
  const gates = join(outDir, 'gates')
  if (existsSync(gates)) for (const f of readdirSync(gates).filter((f) => f.endsWith('.json')).sort()) add(f.slice(0, -5), read(join(gates, f)))
  return rows
}

export function createRunner({ store, config = {}, emit = () => {}, fetchImpl = fetch, keyFn = falKey, slots = { remote: 4, heavy: 1, light: 2 }, mesh = null, bases = BASE_DIR, ownsLock = () => true, engineFetch = fetch, imageProvider = generateImage, localMeshProvider = runLocalMesh }) {
  const busy = { remote: 0, heavy: 0, light: 0 }
  const slotOf = (node) => node.slot ?? (node.kind === 'mesh' && node.provider === 'local' ? 'heavy' : KINDS[node.kind].slot)
  const running = new Map() // `${job}/${node}` -> { abort, child }
  const tools = { repo: REPO, python: config.python, blender: config.blender }
  let ticking = false, again = false, lost = false
  let meshLib = mesh

  const nodeDir = (job, id) => join(store.jobDir(job.id), 'nodes', id)
  const nodeOf = (job, id) => job.snapshot.nodes.find((n) => n.id === id)
  const log = (job, msg) => { job.events = [...(job.events ?? []), { at: iso(), msg }].slice(-200) }
  const save = (job) => { store.writeJob(job); emit({ type: 'job', job: summary(job) }) }

  function inputsOf(job) {
    const dir = store.jobDir(job.id)
    return { ...job.inputs, photos: job.inputs.photos.map((p) => join(dir, p)), brand: job.inputs.brand ? { ...job.inputs.brand, badge: job.inputs.brand.badge ?? null } : null }
  }
  function ctxOf(job, node) {
    const outputs = {}
    for (const n of job.snapshot.nodes) {
      const st = job.nodes[n.id]
      if (st.status === 'done') outputs[n.id] = Object.fromEntries(Object.entries(n.out).map(([k, p]) => [k, join(nodeDir(job, n.id), p)]))
    }
    return { inputs: inputsOf(job), outputs, dir: nodeDir(job, node.id), ...tools }
  }

  /** Collision-free in-game wheel ID per job (suffix prevents clobbering sibling jobs or shadowing shipped page/wheels IDs). */
  function wheelIdOf(job) {
    const suffix = String(job.id ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase().slice(-6) || 'job'
    const base = slug(job.inputs.name ?? job.inputs.brand?.name ?? 'car', 32).replace(/-/g, '_')
    const candidate = `${base}_${suffix}`
    return isValidWheelId(candidate) ? candidate : `wheel_${suffix}`
  }

  /** The picture of the job's brand badge (#1373), or null: this job's own badge step's picture once that step is done (drawn, or a
   *  file dropped in to replace it), else the one the brand came with, else the one kept for the brand since the job began. The job's
   *  own comes first because the brand keeps the first picture it was given, so a replacement lives only in the step. */
  function brandBadgeOf(job) {
    const b = job.inputs.brand
    if (!b) return null
    const drawn = job.snapshot.nodes.find((n) => n.saves === 'brandBadge')
    const own = drawn && job.nodes[drawn.id]?.status === 'done' ? join(nodeDir(job, drawn.id), drawn.out.image) : null
    return [own, b.badge, b.id ? store.brand(b.id)?.badge : null].find((p) => p && existsSync(p)) ?? null
  }
  /** The badge the assembler builds on the car's nose and tail (#1373, engine/sf/assemble/badge.py), passed as VW_BADGE: a shipped
   *  brand by its id (the stage takes its flat icon, engine/page/brands/<id>-icon.webp), another brand's picture (an upload or the
   *  drawn one; the stage keys out a flat backdrop), or '' for a car with no brand. A branded job with no picture throws, so the
   *  step fails with the reason instead of making the car unbranded. */
  function badgeOf(job) {
    const b = job.inputs.brand
    if (!b) return ''
    const pic = brandBadgeOf(job)
    if (!pic) throw new Error(`the brand ${b.name} has no badge picture to build on the car (none uploaded and none drawn): give the brand a badge, or make the car without a brand`)
    if (pic.startsWith(join(REPO, 'engine/sf/badges') + '/') && existsSync(join(REPO, 'engine/page/brands', `${b.id}-icon.webp`))) return b.id
    return pic
  }
  /** The steps a step waits for: the ones it reads, and for the assembler of a branded job the step that draws the brand's badge
   *  (it reads the badge through the brand, not through a reference). */
  const waitsOn = (job, node) => (node.assembler && job.inputs.brand
    ? [...new Set([...upstreamOf(node), ...job.snapshot.nodes.filter((n) => n.saves === 'brandBadge' && job.nodes[n.id]?.status !== 'skipped').map((n) => n.id)])]
    : upstreamOf(node))
  const badgeEnv = (job, node) => (node.assembler ? { VW_BADGE: badgeOf(job) } : {})

  /** What a step would be run with, and so whether its last result still holds. */
  function keyOf(job, node) {
    const ctx = ctxOf(job, node)
    const h = createHash('sha256')
    const def = { kind: node.kind, provider: node.provider, model: node.model, params: node.params ?? null, tool: node.tool, program: node.program }
    if (node.kind === 'image') { def.prompt = fill(node.prompt, ctx); def.images = fill(node.images ?? [], ctx).map((p) => contentHash(p)) }
    if (node.kind === 'mesh') {
      def.views = fill(node.views, ctx)
      if (node.provider === 'local') {
        def.code = [...new Set([...LOCAL_MESH_DEPS, ...(node.deps ?? [])])].map((p) => contentHash(join(REPO, p)))
      }
    }
    if (node.kind === 'program') {
      def.args = fill(node.args, ctx)
      def.env = { ...fill(node.env ?? {}, ctx), VW_WHEEL_ID: wheelIdOf(job), ...badgeEnv(job, node) }
      if (def.env.VW_BADGE) Object.assign(def, badgeHashes(def.env.VW_BADGE))
      def.code = [node.program, ...(node.deps ?? [])].map((p) => contentHash(join(REPO, p)))
    }
    // The cut also writes the mask and wheel references. Changing one of those alone must not buy a
    // second mesh. Old job snapshots retain their original keys, including any pending fal request.
    def.upstream = node.kind === 'mesh' && node.viewsByContent ? [contentHash(def.views)] : waitsOn(job, node).map((u) => job.nodes[u]?.key ?? null)
    def.inputs = Object.keys(job.inputs).filter((k) => JSON.stringify(node).includes(`{input.${k}`)).map((k) => [k, job.inputs[k]])
    def.roll = job.nodes[node.id].roll ?? 0
    return h.update(JSON.stringify(def)).digest('hex').slice(0, 24)
  }

  const outputsExist = (job, node) => Object.values(node.out).every((p) => existsSync(join(nodeDir(job, node.id), p)))
  function outputHash(job, node) {
    const dir = nodeDir(job, node.id)
    const h = createHash('sha256')
    for (const p of Object.values(node.out)) h.update(p).update(contentHash(join(dir, p)))
    return h.digest('hex')
  }

  /**
   * A job's status from its steps: running while a step runs or can start; failed when a step failed and nothing
   * else can go on (a failed step blocks only the steps after it); waiting while a dropped-in file can still move it on.
   */
  function derive(job) {
    if (job.status === 'cancelled' || job.status === 'added') return job.status
    const nodes = job.snapshot.nodes
    const sts = nodes.map((n) => job.nodes[n.id].status)
    const runnable = nodes.some((n) => job.nodes[n.id].status === 'pending' && waitsOn(job, n).every((u) => job.nodes[u]?.status === 'done'))
    if (sts.includes('running')) return 'running'
    if (runnable) return sts.some((s) => s === 'done' || s === 'failed') ? 'running' : 'queued'
    if (sts.includes('waiting')) return 'waiting'
    if (sts.includes('failed')) return 'failed'
    if (sts.every((s) => s === 'done' || s === 'skipped')) return 'review'
    return 'failed'
  }

  function settle(job) {
    const before = job.status
    job.status = derive(job)
    if (job.status === 'review' && before !== 'review') {
      const asm = job.snapshot.nodes.find((n) => n.assembler)
      job.review = asm ? reviewOf(job, asm) : { rows: [], fails: 0, pics: [] }
      log(job, job.review.fails ? `ready for review, ${job.review.fails} gate row(s) fail` : 'ready for review, every gate row passes')
    }
    if (job.status !== before) log(job, `${before} → ${job.status}`)
  }

  function reviewOf(job, asm) {
    const dir = nodeDir(job, asm.id)
    const out = join(dir, 'out')
    const rows = gateRows(out)
    const packs = job.snapshot.nodes.find(n => n.out?.pack)
    if (asm.out.capture) {
      try {
        const report = checkReview(out, nodeDir(job, packs.id))
        for (const [row, v] of Object.entries(report.rows)) {
          rows.push({ gate: 'workbench', row, pass: v.pass, why: v.why })
        }
      } catch (error) {
        rows.push({ gate: 'workbench', row: 'review_files', pass: false, why: error.message })
      }
    }
    const picsDir = join(dir, asm.out.pics ?? 'out/work/pics')
    const pics = existsSync(picsDir) ? readdirSync(picsDir).filter((f) => f.endsWith('.png')).sort().map((f) => relative(store.jobDir(job.id), join(picsDir, f))) : []
    return { rows, fails: rows.filter((r) => !r.pass).length, pics }
  }

  // ---- running one step ----

  function prepareDir(job, node, st) {
    const dir = nodeDir(job, node.id)
    if (existsSync(dir)) {
      // A paid or dropped-in step's earlier take is kept beside it, to compare; a program's is replaced, unless it is
      // `incremental`: then it keeps its folder and skips its own fresh work (the assembler reruns only changed nodes).
      if (node.kind === 'program' && node.incremental) return dir
      if (node.kind !== 'program' && outputsExist(job, node) && st.attempt > 1) {
        rmSync(`${dir}~${st.attempt - 1}`, { recursive: true, force: true })
        renameSync(dir, `${dir}~${st.attempt - 1}`)
      } else rmSync(dir, { recursive: true, force: true })
    }
    mkdirSync(dir, { recursive: true })
    return dir
  }

  async function runProgram(job, node, dir, signal, track) {
    const ctx = ctxOf(job, node)
    const args = fill(node.args, ctx).map(String)
    const program = join(REPO, node.program)
    const cmd = node.tool === 'python' ? [tools.python, '-I', '-B', program, ...args]
      : node.tool === 'blender' ? [tools.blender, '-b', '-P', program, '--', ...args]
        : [process.execPath, program, ...args]
    if (!cmd[0]) throw new Error(`no ${node.tool} configured (set it in the factory's config.json)`)
    const env = cleanEnv()
    const safeWheelId = wheelIdOf(job)
    Object.assign(env, fill(node.env ?? {}, ctx), { VW_ASSEMBLE_PYTHON: tools.python ?? '', VW_BLENDER: tools.blender ?? '', CAR_MM: String(job.inputs.lengthMm ?? ''), VW_WHEEL_ID: safeWheelId, ...badgeEnv(job, node) })
    const logPath = join(dir, 'log.txt')
    const fd = openSync(logPath, 'w')
    let code
    try {
      writeFileSync(fd, `$ ${cmd.map((c) => (/\s/.test(c) ? JSON.stringify(c) : c)).join(' ')}\n`)
      const nice = process.platform === 'win32' ? cmd : ['nice', ...cmd]
      const detached = process.platform !== 'win32'
      code = await new Promise((res, rej) => {
        const child = spawn(nice[0], nice.slice(1), { cwd: dir, env, stdio: ['ignore', fd, fd], detached })
        track.child = child
        const killGroup = (sig = 'SIGTERM') => {
          if (detached && child.pid) {
            try { process.kill(-child.pid, sig); return } catch {}
          }
          try { child.kill(sig) } catch {}
        }
        let timedOut = false, force
        const onAbort = () => {
          if (force) return
          killGroup('SIGTERM')
          // Allow the assembler to drain its own detached worker groups
          // before ending it. A retry cannot start until the child closes.
          force = setTimeout(() => killGroup('SIGKILL'), node.assembler ? 5000 : 3000)
        }
        const cleanup = () => {
          clearTimeout(limit)
          clearTimeout(force)
          signal.removeEventListener('abort', onAbort)
        }
        const limit = setTimeout(() => {
          timedOut = true
          onAbort()
        }, (node.timeoutMin ?? 60) * 60_000)
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
        }
        child.on('error', (e) => { cleanup(); rej(e) })
        child.once('close', (c, sig) => {
          cleanup()
          if (timedOut) rej(new Error(`still running after ${node.timeoutMin ?? 60} min; stopped`))
          else res(c ?? sig)
        })
      })
    } finally {
      closeSync(fd)
    }
    if (signal.aborted) throw new Error('stopped')
    if (code !== 0) {
      const text = readFileSync(logPath, 'utf8')
      // A program that runs others (the assembler) names the one that failed and its log: lead with that log's end.
      const inner = [...text.matchAll(/^(.*\bfailed\b.*?)Log: (\S+)\s*$/gm)].at(-1)
      let cause = ''
      if (inner) try { cause = `${inner[1].replace(/;.*$/, '').trim()}\n${readFileSync(inner[2], 'utf8').trim().split('\n').slice(-5).join('\n')}\n\n` } catch {}
      throw new Error(`exited ${code}\n${cause}${text.trim().split('\n').slice(-6).join('\n')}`)
    }
  }

  /**
   * Sends a paid request (or picks up the one already sent) and returns fal's result. Answered is not over: until the
   * step's file is saved, a retry waits on the same request and fetches its answer again rather than paying twice.
   */
  async function remote(job, node, st, endpoint, body, signal, cost) {
    if (config.offline) throw new Error('The factory is offline. Drop in a file to continue.')
    const key = keyFn()
    if (!key) throw new Error('no fal key: set FAL_KEY or the village-fal keyring entry, then retry')
    if (!live(st, st.key)) {
      if (!ownsLock()) throw new Error('another factory process holds the lock, so this one sends nothing to fal')
      st.remote = { endpoint, key: st.key, sending: iso() }
      save(job)
      let ids
      try { ids = await submit({ endpoint, body, key, fetchImpl, signal }) } catch (e) {
        if (!e?.unsure) { st.remote = null; throw e } // fal refused it, or it was never sent: nothing to pay for
        st.unsure = true
        throw new Error(`${e.message}. Run again from here to send a new request, or drop in a file you have.`)
      }
      st.remote = { endpoint, key: st.key, ...ids, sent: iso(), status: 'IN_QUEUE' }
      log(job, `${node.id}: sent to ${endpoint} (request ${ids.requestId})`)
      save(job)
    } else log(job, `${node.id}: waiting again on request ${st.remote.requestId}`)
    const result = await wait({
      statusUrl: st.remote.statusUrl, responseUrl: st.remote.responseUrl, key, fetchImpl, signal,
      timeoutMs: (node.timeoutMin ?? (node.kind === 'mesh' ? 30 : 10)) * 60_000,
      onStatus: (s) => { st.remote.status = s; save(job) },
    })
    if (!st.remote.answered) { st.remote.answered = iso(); st.spent = Math.round(((st.spent ?? 0) + (cost ?? 0)) * 100) / 100 }
    st.cost = cost ?? null
    save(job)
    return result
  }

  const requestedSizeOf = (node) => ({
    resolution: node.params?.resolution ?? null,
    aspect_ratio: node.params?.aspect_ratio ?? null,
  })
  function applyImageMeta(st, node, bytes, kind, extra = {}) {
    const actualSize = extra.actualSize?.width && extra.actualSize?.height
      ? { width: extra.actualSize.width, height: extra.actualSize.height }
      : imageDimensions(bytes, kind)
    st.drawCount = Number.isInteger(extra.drawCount) ? extra.drawCount : 1
    st.sha256 = typeof extra.sha256 === 'string' ? extra.sha256 : createHash('sha256').update(bytes).digest('hex')
    st.requestedSize = extra.requestedSize ?? requestedSizeOf(node)
    if (actualSize) st.actualSize = actualSize
    else delete st.actualSize
  }
  function clearImageMeta(st) {
    delete st.drawCount
    delete st.sha256
    delete st.requestedSize
    delete st.actualSize
  }
  function clearMeshMeta(st) {
    delete st.provenance
    delete st.local
    delete st.sha256
  }

  async function runImage(job, node, dir, signal, track) {
    const ctx = ctxOf(job, node)
    const prompt = fill(node.prompt, ctx)
    const images = fill(node.images ?? [], ctx)
    const st = job.nodes[node.id]
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ endpoint: node.model, prompt, images: images.map((p) => relative(store.jobDir(job.id), p)), params: node.params ?? {} }, null, 1))
    if (node.provider === 'agy') {
      if (config.offline) throw new Error('The factory is offline. Drop in a file to continue.')
      try {
        const result = await imageProvider({ prompt, params: node.params, images, signal, track, env: cleanEnv(), onSubmit() {
          if (!ownsLock()) throw new Error('Another process owns the factory. No image requested.')
          // This provider has no idempotent fetch. Persist the intent before the process can send.
          st.unsure = true
          save(job)
        } })
        signal.throwIfAborted()
        const isRaw = Buffer.isBuffer(result) || result instanceof Uint8Array
        const bytes = isRaw ? result : result?.bytes
        if (!bytes || sniff(bytes) !== 'png') throw new Error('Image tool returned no PNG')
        const out = join(dir, node.out.image)
        writeFileSync(out + '.part', bytes)
        renameSync(out + '.part', out)
        applyImageMeta(st, node, bytes, 'png', isRaw ? {} : result)
        st.unsure = null
        return
      } catch (e) {
        if (e.unsent) st.unsure = null
        throw e
      }
    }
    if (node.provider !== 'fal') throw new Error(`image step ${node.id} has provider ${node.provider}, refusing fal request`)
    const body = { ...(node.params ?? {}), prompt, num_images: 1, output_format: 'png' }
    if (images.length) body.image_urls = images.map((p) => { const b = readFileSync(p); return `data:${MIME[sniff(b)] ?? 'image/png'};base64,${b.toString('base64')}` })
    const result = await remote(job, node, st, node.model, body, signal, MODELS.image[node.model]?.cost(node.params))
    // A wrong answer is `over`: a retry sends a new request. A download that fails for now is not: a retry fetches it again.
    const url = result?.images?.[0]?.url
    if (!url) throw over(`${node.model} returned no image${result?.description ? `: ${String(result.description).slice(0, 200)}` : ''}`)
    const bytes = await fetchResult(url, { fetchImpl, signal })
    const kind = sniff(bytes)
    if (!MIME[kind]) throw over(`${node.model} returned a file that is not a picture`)
    writeFileSync(join(dir, node.out.image), bytes)
    applyImageMeta(st, node, bytes, kind)
  }

  async function runMesh(job, node, dir, signal, track) {
    const ctx = ctxOf(job, node)
    const st = job.nodes[node.id]
    if (node.provider === 'local') {
      const viewsDir = fill(node.views, ctx)
      writeFileSync(join(dir, 'request.json'), JSON.stringify({
        provider: 'local',
        model: node.model,
        views: relative(store.jobDir(job.id), viewsDir),
        params: node.params ?? {},
      }, null, 1))
      const outPath = join(dir, node.out.glb)
      const partPath = `${outPath}.part`
      try {
        const result = await localMeshProvider({
          model: node.model,
          params: node.params ?? {},
          viewsDir,
          outDir: dir,
          outFile: node.out.glb,
          config,
          env: cleanEnv(),
          repo: REPO,
          signal,
          track,
          label: `factory-${job.id}-${node.id}`,
          timeoutMin: node.timeoutMin ?? 45,
          onProgress(info) {
            st.local = { ...(st.local ?? {}), ...info }
            save(job)
          },
        })
        signal.throwIfAborted()
        let bytes
        if (result?.bytes && (Buffer.isBuffer(result.bytes) || result.bytes instanceof Uint8Array)) {
          bytes = Buffer.from(result.bytes)
          if (sniff(bytes) !== 'glb') throw new Error(`local mesh provider (${node.model}) returned bytes that are not a GLB`)
          writeFileSync(partPath, bytes)
          renameSync(partPath, outPath)
        } else {
          if (!existsSync(outPath)) throw new Error(`local mesh provider (${node.model}) did not write ${node.out.glb}`)
          bytes = readFileSync(outPath)
          if (sniff(bytes) !== 'glb') throw new Error(`local mesh provider (${node.model}) wrote a file that is not a GLB`)
        }
        const sha256 = typeof result?.sha256 === 'string' ? result.sha256 : createHash('sha256').update(bytes).digest('hex')
        st.sha256 = sha256
        st.cost = 0
        if (result?.provenance && typeof result.provenance === 'object') {
          st.provenance = { ...result.provenance, sha256 }
        }
        return
      } catch (e) {
        rmSync(partPath, { force: true })
        rmSync(outPath, { force: true })
        clearMeshMeta(st)
        throw e
      }
    }
    if (node.provider !== 'fal') throw new Error(`mesh step ${node.id} has provider ${node.provider}, refusing fal request`)
    meshLib ??= await import(pathToFileURL(join(REPO, 'engine/sf/generate-car-glb.mjs')).href)
    const views = meshLib.loadViewDataUris(fill(node.views, ctx))
    const { endpoint, body } = meshLib.buildProviderPayload(node.model, views, { textureQuality: node.params?.textureQuality ?? 'detailed', prompt: node.params?.prompt ?? '' })
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ endpoint, views: Object.keys(views), params: node.params ?? {} }, null, 1))
    const result = await remote(job, node, st, endpoint, body, signal, MODELS.mesh[node.model]?.cost(node.params))
    let glbUrl
    try { ({ glbUrl } = meshLib.extractModelOutputUrls(node.model, result)) } catch (e) { throw over(`${node.model}: ${e?.message ?? e}`) }
    const bytes = await fetchResult(glbUrl, { fetchImpl, signal })
    if (sniff(bytes) !== 'glb') throw over(`${node.model} returned a file that is not a GLB`)
    writeFileSync(join(dir, `${node.out.glb}.part`), bytes)
    renameSync(join(dir, `${node.out.glb}.part`), join(dir, node.out.glb))
  }

  function start(job, node, key, { resume = false } = {}) {
    const st = job.nodes[node.id]
    const slot = slotOf(node)
    busy[slot]++
    if (!resume) { st.attempt = (st.attempt ?? 0) + 1; st.cost = null; st.remote = null; st.unsure = null; clearImageMeta(st); clearMeshMeta(st) }
    Object.assign(st, { status: 'running', key, started: resume ? st.started : iso(), ended: null, error: null })
    const dir = resume ? nodeDir(job, node.id) : prepareDir(job, node, st)
    mkdirSync(dir, { recursive: true })
    const abort = new AbortController()
    const track = { abort, child: null }
    running.set(`${job.id}/${node.id}`, track)
    log(job, `${node.id}: ${resume ? 'resumed' : `started (take ${st.attempt})`}`)
    settle(job); save(job)
    const t0 = Date.now()
    const work = node.kind === 'program' ? runProgram(job, node, dir, abort.signal, track)
      : node.kind === 'image' ? runImage(job, node, dir, abort.signal, track)
        : runMesh(job, node, dir, abort.signal, track)
    // A worker that was stopped and outlived its stop must not touch the step a later take owns.
    const mine = () => running.get(`${job.id}/${node.id}`) === track
    work.then(() => {
      if (!mine()) return
      const missing = Object.values(node.out).filter((p) => !existsSync(join(dir, p)))
      if (missing.length) throw new Error(`finished but did not write ${missing.join(', ')}`)
      Object.assign(st, { status: 'done', lastKey: key, outputHash: outputHash(job, node), ended: iso(), ms: (st.ms && resume ? st.ms : 0) + Date.now() - t0 })
      log(job, `${node.id}: done in ${Math.round((Date.now() - t0) / 1000)} s${st.cost ? `, $${st.cost.toFixed(2)}` : ''}${st.actualSize ? `, ${st.actualSize.width}×${st.actualSize.height}` : ''}${st.drawCount > 1 ? ` (${st.drawCount} draws)` : ''}`)
      if (node.saves === 'brandBadge' && job.inputs.brand && !job.inputs.brand.badge) {
        const b = store.addBrand({ name: job.inputs.brand.name, badgeFile: join(dir, node.out.image) })
        log(job, `${node.id}: kept as ${b.name}'s badge`)
      }
    }).catch((e) => {
      if (!mine()) return
      if (e?.over && st.remote) st.remote.over = true
      // A daemon shutdown leaves non-unsure interrupted work in `running` so recover() resumes it on restart.
      if (track.shutdown && !st.unsure && !e?.over) return
      if (job.status === 'cancelled' && !st.unsure) Object.assign(st, { status: 'pending', ended: iso(), error: 'stopped' })
      else Object.assign(st, { status: 'failed', ended: iso(), error: String(e?.message ?? e).slice(0, 2000) })
      log(job, `${node.id}: ${st.status === 'failed' ? `failed: ${st.error.split('\n')[0]}` : 'stopped'}`)
    }).finally(() => {
      busy[slot]--
      if (mine()) {
        running.delete(`${job.id}/${node.id}`)
        if (!track.shutdown || st.unsure || st.status !== 'running') { settle(job); save(job) }
      }
      tick()
    })
  }

  // One object per job for the life of the process: every change is made on it and written from it.
  const jobs = new Map()
  const held = (id) => {
    let job = jobs.get(id)
    if (!job) { job = store.readJob(id); jobs.set(id, job) }
    return job
  }

  let shuttingDown = false
  /** Starts every step that can start. */
  function tick() {
    if (shuttingDown) return
    if (ticking) { again = true; return }
    if (!ownsLock()) { if (!lost) console.error('factory: another process holds the lock; this one starts nothing'); lost = true; return }
    ticking = true
    try {
      do {
        again = false
        for (const job of [...jobs.values()].sort((a, b) => a.id.localeCompare(b.id))) {
          if (!ACTIVE.includes(job.status)) continue
          let changed = false
          for (const node of job.snapshot.nodes) {
            const st = job.nodes[node.id]
            if (st.status !== 'pending') continue
            const ups = waitsOn(job, node).map((u) => job.nodes[u]?.status)
            if (!ups.every((s) => s === 'done')) continue
            let key
            try { key = keyOf(job, node) } catch (e) {
              Object.assign(st, { status: 'failed', error: `could not read its inputs: ${e.message}` }); changed = true; continue
            }
            if (st.lastKey === key) {
              // Do not silently reuse a truncated take or pay to replace
              // one. A known remote request may still be downloaded again.
              let hash
              try { hash = outputHash(job, node) } catch { /* incomplete */ }
              if (hash && (!st.outputHash || st.outputHash === hash)) {
                Object.assign(st, { status: 'done', key, reused: true, outputHash: hash }); changed = true
                log(job, `${node.id}: unchanged, reused`)
                continue
              }
              if (node.kind !== 'program' && node.provider !== 'import' && !live(st, key)) {
                Object.assign(st, { status: 'failed', reused: false, error: 'The saved file changed or is missing. Restore it, drop in a file, or explicitly start a new take from this step.' })
                changed = true
                continue
              }
            }
            st.reused = false
            if (node.provider === 'import') {
              Object.assign(st, { status: 'waiting', key }); changed = true
              log(job, `${node.id}: waiting for its file to be dropped in`)
              continue
            }
            const slot = slotOf(node)
            if (busy[slot] >= slots[slot]) continue
            start(job, node, key, { resume: PAID(node) && live(st, key) })
            changed = false // start() saved
            again = true
            break
          }
          if (changed) { settle(job); save(job) }
        }
      } while (again)
    } finally { ticking = false }
  }

  // ---- what the server and the MCP ask for ----

  function summary(job) {
    const nodes = job.snapshot.nodes
    const done = nodes.filter((n) => ['done', 'skipped'].includes(job.nodes[n.id].status)).length
    const cur = nodes.find((n) => ['running', 'waiting', 'failed'].includes(job.nodes[n.id].status))
    const cost = nodes.reduce((a, n) => a + (job.nodes[n.id].spent ?? job.nodes[n.id].cost ?? 0), 0) // every paid answer, every take
    return {
      id: job.id, title: job.title, status: job.status, created: job.created, updated: job.updated, by: job.by,
      workflow: job.workflow, brand: job.inputs.brand?.name ?? null, lengthMm: job.inputs.lengthMm,
      progress: { done, total: nodes.length }, step: cur ? { id: cur.id, label: cur.label, status: job.nodes[cur.id].status } : null,
      cost: Math.round(cost * 100) / 100, photo: job.inputs.photos[0] ?? null,
      fails: job.review?.fails ?? null, car: job.car ?? null,
    }
  }

  function validateInputs(wf, raw) {
    const inputs = {}
    for (const [name, spec] of Object.entries(wf.inputs)) {
      const v = raw?.[name]
      if (spec.type === 'images') {
        const list = Array.isArray(v) ? v : []
        if (list.length < (spec.min ?? 1) || list.length > (spec.max ?? 8)) throw Object.assign(new Error(`${spec.label ?? name}: give ${spec.min ?? 1} to ${spec.max ?? 8} pictures`), { status: 400 })
        inputs[name] = list.map((id) => { const p = store.uploadPath(id); if (!['png', 'jpeg', 'webp'].includes(sniff(readFileSync(p)))) throw Object.assign(new Error(`${id} is not a picture`), { status: 415 }); return id })
      } else if (spec.type === 'number') {
        const n = v === undefined || v === null || v === '' ? spec.default : Number(v)
        if (!Number.isFinite(n) || (spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) throw Object.assign(new Error(`${spec.label ?? name}: ${v} is outside ${spec.min}–${spec.max}`), { status: 400 })
        inputs[name] = n
      } else if (spec.type === 'text') {
        const s = v === undefined || v === null ? '' : String(v).trim()
        if (s.length > 80) throw Object.assign(new Error(`${spec.label ?? name}: at most 80 characters`), { status: 400 })
        if (!s && !spec.optional) throw Object.assign(new Error(`${spec.label ?? name} is needed`), { status: 400 })
        inputs[name] = s || null
      } else if (spec.type === 'brand') {
        if (!v) { inputs[name] = null; continue }
        let b
        if (v.id) {
          b = store.brand(String(v.id))
          if (!b) throw Object.assign(new Error(`no brand ${v.id}`), { status: 400 })
          inputs[name] = { id: b.id, name: b.name, badge: b.badge, isNew: false, needsBadge: !b.badge }
        } else if (v.name) {
          const existed = store.listBrands().some((x) => x.id === slug(v.name, 32))
          b = store.addBrand({ name: v.name, badgeFile: v.badge ? store.uploadPath(v.badge) : null })
          inputs[name] = { id: b.id, name: b.name, badge: b.badge, isNew: !existed, needsBadge: !b.badge }
        } else throw Object.assign(new Error('a brand is { id } from the list or { name, badge? } for a new one'), { status: 400 })
      } else throw new Error(`input ${name} has unknown type ${spec.type}`)
    }
    return inputs
  }

  const whenHolds = (node, inputs) => {
    if (node.enabled === false) return false
    if (!node.when) return true
    let v = inputs
    for (const p of node.when.split('.')) v = v?.[p]
    return Boolean(v)
  }

  /**
   * `intent` is the asker's own key for one request: asking again with it (a response lost on the way, a form sent
   * twice) returns the job it made instead of queuing, and paying for, another.
   */
  function createJob({ workflow = 'car', version, inputs: raw, by = 'page', intent = null }) {
    if (intent != null && !/^[\w-]{8,64}$/.test(String(intent))) throw Object.assign(new Error('intent is 8 to 64 letters, digits, - or _'), { status: 400 })
    const same = intent && [...jobs.values()].find((j) => j.intent === intent)
    if (same) return same
    const wf = resolveWorkflow(workflow, version, store.readOverlay, bases)
    const faults = workflowFaults(wf)
    if (faults.length) throw Object.assign(new Error(`workflow ${wf.id} v${wf.version} does not hold:\n  ${faults.join('\n  ')}`), { status: 400 })
    const inputs = validateInputs(wf, raw)
    const id = newJobId()
    const dir = store.jobDir(id)
    mkdirSync(join(dir, 'inputs'), { recursive: true })
    const photos = inputs.photos.map((u, i) => {
      const rel = `inputs/photo-${i + 1}${u.slice(u.lastIndexOf('.'))}`
      copyFileSync(store.uploadPath(u), join(dir, rel))
      return rel
    })
    const job = {
      id, created: iso(), by: String(by).slice(0, 80), status: 'queued', ...(intent ? { intent } : {}),
      title: inputs.name || [inputs.brand?.name, 'car'].filter(Boolean).join(' ') || 'Car',
      workflow: { id: wf.id, version: wf.version, base: wf.base, name: wf.name },
      inputs: { ...inputs, photos, uploads: inputs.photos },
      snapshot: { inputs: wf.inputs, nodes: wf.nodes },
      nodes: Object.fromEntries(wf.nodes.map((n) => [n.id, { status: whenHolds(n, inputs) ? 'pending' : 'skipped', attempt: 0, roll: 0 }])),
      events: [],
    }
    log(job, `asked for by ${job.by}, workflow ${wf.id} v${wf.version}`)
    store.writeJob(job)
    jobs.set(id, job)
    emit({ type: 'job', job: summary(job) })
    tick()
    return job
  }

  function downstreamOf(job, from) {
    const out = new Set([from])
    for (const n of job.snapshot.nodes) if (waitsOn(job, n).some((u) => out.has(u))) out.add(n.id)
    return out
  }

  function retry(id, { from = null, latest = false, by = 'page' } = {}) {
    const job = held(id)
    if (ACTIVE.includes(job.status) && job.status !== 'waiting') throw Object.assign(new Error(`job ${id} is ${job.status}; stop it first`), { status: 409 })
    if (job.status === 'added') throw Object.assign(new Error(`job ${id} was added to the game; start a new job instead`), { status: 409 })
    if (from && !nodeOf(job, from)) throw Object.assign(new Error(`job ${id} has no step ${from}`), { status: 400 })
    if ([...running.keys()].some((k) => k.startsWith(`${id}/`))) throw Object.assign(new Error(`job ${id} is still stopping; try again in a moment`), { status: 409 })
    if (latest) {
      const wf = resolveWorkflow(job.workflow.id, undefined, store.readOverlay, bases)
      const faults = workflowFaults(wf)
      if (faults.length) throw Object.assign(new Error(`workflow ${wf.id} does not hold:\n  ${faults.join('\n  ')}`), { status: 400 })
      for (const n of wf.nodes) job.nodes[n.id] ??= { status: 'pending', attempt: 0, roll: 0 }
      job.snapshot = { inputs: wf.inputs, nodes: wf.nodes }
      job.workflow = { id: wf.id, version: wf.version, base: wf.base, name: wf.name }
    }
    if (from) job.nodes[from].roll = (job.nodes[from].roll ?? 0) + 1
    const inputs = inputsOf(job)
    // A request that may have reached fal without its id is not resent by a plain retry, only by a new take from it.
    const redo = from ? downstreamOf(job, from) : new Set()
    for (const n of job.snapshot.nodes) {
      const st = job.nodes[n.id]
      if (st.unsure && !redo.has(n.id)) st.status = 'failed'
      else st.status = whenHolds(n, inputs) ? 'pending' : 'skipped'
    }
    job.status = 'queued'
    job.review = null
    log(job, `retry by ${by}${from ? ` from ${from}` : ''}${latest ? `, workflow ${job.workflow.id} v${job.workflow.version}` : ''}`)
    settle(job); save(job)
    tick()
    return job
  }

  function cancel(id, { by = 'page' } = {}) {
    const job = held(id)
    if (!ACTIVE.includes(job.status) && job.status !== 'failed') throw Object.assign(new Error(`job ${id} is ${job.status}`), { status: 409 })
    job.status = 'cancelled'
    const paid = []
    for (const [k, t] of running) if (k.startsWith(`${id}/`)) { t.abort.abort(); if (job.nodes[k.split('/')[1]].remote?.requestId) paid.push(k.split('/')[1]) }
    for (const n of job.snapshot.nodes) if (job.nodes[n.id].status === 'waiting') job.nodes[n.id].status = 'pending'
    log(job, `stopped by ${by}${paid.length ? `; fal keeps working on ${paid.join(', ')} and bills it; a retry picks the result up` : ''}`)
    save(job)
    return job
  }

  /**
   * A file made elsewhere for an image or mesh step: the step waiting on it (provider `import`), or one that finished
   * or failed, whose output it replaces. The steps after it run again; the job starts again if it had stopped.
   */
  function importStep(id, nodeId, uploadId, { by = 'page' } = {}) {
    const job = held(id)
    const node = nodeOf(job, nodeId)
    if (!node || node.kind === 'program') throw Object.assign(new Error(`step ${nodeId} takes no file`), { status: 400 })
    const st = job.nodes[nodeId]
    if (!['waiting', 'done', 'failed', 'pending'].includes(st.status)) throw Object.assign(new Error(`step ${nodeId} is ${st.status}`), { status: 409 })
    if (job.status === 'added') throw Object.assign(new Error(`job ${id} was added to the game`), { status: 409 })
    const busyAfter = [...downstreamOf(job, nodeId)].filter((d) => running.has(`${id}/${d}`))
    if (busyAfter.length) throw Object.assign(new Error(`step ${busyAfter.join(', ')} of job ${id} is running and reads this step; stop the job first`), { status: 409 })
    if (!waitsOn(job, node).every((u) => job.nodes[u].status === 'done')) throw Object.assign(new Error(`step ${nodeId} waits on earlier steps`), { status: 409 })
    const src = store.uploadPath(uploadId)
    const srcBytes = readFileSync(src)
    const kind = sniff(srcBytes)
    if (node.kind === 'image' ? !MIME[kind] : kind !== 'glb') throw Object.assign(new Error(`step ${nodeId} takes ${node.kind === 'image' ? 'a picture' : 'a GLB mesh'}`), { status: 415 })
    st.attempt = (st.attempt ?? 0) + 1
    st.roll = (st.roll ?? 0) + 1
    const dir = prepareDir(job, node, st)
    copyFileSync(src, join(dir, node.kind === 'image' ? node.out.image : node.out.glb))
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ imported: uploadId, by }, null, 1))
    const key = keyOf(job, node)
    clearImageMeta(st)
    clearMeshMeta(st)
    st.sha256 = createHash('sha256').update(srcBytes).digest('hex')
    if (node.kind === 'image') {
      const dims = imageDimensions(srcBytes, kind)
      if (dims) st.actualSize = dims
    }
    Object.assign(st, { status: 'done', key, lastKey: key, outputHash: outputHash(job, node), ended: iso(), imported: uploadId, cost: null, error: null, remote: null, unsure: null })
    const inputs = inputsOf(job)
    for (const d of downstreamOf(job, nodeId)) if (d !== nodeId && job.nodes[d].status !== 'skipped') job.nodes[d].status = job.nodes[d].unsure ? 'failed' : whenHolds(nodeOf(job, d), inputs) ? 'pending' : 'skipped'
    if (job.status === 'cancelled' || job.status === 'failed' || job.status === 'review') job.status = 'queued'
    job.review = null
    log(job, `${nodeId}: file dropped in by ${by}`)
    settle(job); save(job); tick()
    return job
  }

  /** Puts a reviewed car in the garage and where the game's ?husk= reads it. */
  function add(id, { by = 'page', carId = null } = {}) {
    const job = held(id)
    if (job.status !== 'review') throw Object.assign(new Error(`job ${id} is ${job.status}, not ready for review`), { status: 409 })
    const asm = job.snapshot.nodes.find((n) => n.assembler)
    if (asm?.out.capture) {
      job.review = reviewOf(job, asm)
      const failed = job.review.rows.filter(r => !r.pass)
      if (failed.length) {
        save(job)
        throw Object.assign(new Error('Cannot add this car. ' + failed.map(r => r.row + ' (' + r.why + ')').join(', ')), { status: 409 })
      }
    }
    for (const row of ['cabin', 'entry']) {
      const gate = job.review?.rows?.find(r => r.row === row)
      if (!gate?.pass) throw Object.assign(new Error(`job ${id} failed the ${row} gate (${gate?.why ?? 'missing result'}). Rerun assembly before adding the car.`), { status: 409 })
    }
    const badCore = (job.review?.rows ?? []).find((r) => (r.row === 'coarse_core' || r.gate === 'coregate') && !r.pass)
    if (badCore) throw Object.assign(new Error(`job ${id} failed the coarse-core gate (${badCore.why ?? badCore.row}); fix and retry before adding to the game`), { status: 409 })
    const pack = job.snapshot.nodes.find((n) => n.out?.pack)
    if (!asm || !pack) throw Object.assign(new Error('this workflow makes no game car'), { status: 400 })
    // Explicit fleet IDs use underscores. Preserve a valid one across the garage and release library.
    const name = typeof carId === 'string' && CAR_ID.test(carId) ? carId
      : slug(carId ?? job.inputs.name ?? `${job.inputs.brand?.name ?? 'car'}-${job.id.slice(-4)}`, 40) || `car-${job.id.slice(-4)}`
    const dir = store.garageDir(name)
    if (existsSync(dir)) throw Object.assign(new Error(`a car named ${name} is already in the garage; give another name`), { status: 409 })
    const asmDir = nodeDir(job, asm.id)
    const coreSrc = asm.out.core && join(asmDir, asm.out.core)
    const phone = pack.out.phone && join(nodeDir(job, pack.id), pack.out.phone)
    if (!coreSrc || !existsSync(coreSrc) || !phone || !existsSync(phone)) {
      throw Object.assign(new Error('Car needs its own core and both device packs. Retry on the current workflow.'), { status: 409 })
    }
    mkdirSync(dir, { recursive: true })
    copyFileSync(phone, join(dir, `${name}.phone.bin`))
    copyFileSync(join(nodeDir(job, pack.id), pack.out.pack), join(dir, `${name}.bin`))
    copyFileSync(join(asmDir, asm.out.car), join(dir, 'car.glb'))
    copyFileSync(join(asmDir, asm.out.manifest), join(dir, 'car.json'))
    copyFileSync(coreSrc, join(dir, `${name}.json`))
    const wheelBinSrc = join(asmDir, 'out', 'wheel.bin')
    const wheelMetaSrc = join(asmDir, 'out', 'wheel.json')
    let wheelId = null
    if (existsSync(wheelBinSrc) && existsSync(wheelMetaSrc)) {
      const wheelDoc = JSON.parse(readFileSync(wheelMetaSrc, 'utf8'))
      if (isValidWheelId(wheelDoc?.id)) {
        wheelId = wheelDoc.id
        copyFileSync(wheelBinSrc, join(dir, `${wheelId}.wheel.bin`))
        copyFileSync(wheelMetaSrc, join(dir, `${wheelId}.wheel.json`))
        if (store.dirs.wheels) {
          mkdirSync(store.dirs.wheels, { recursive: true })
          copyFileSync(wheelBinSrc, join(store.dirs.wheels, `${wheelId}.bin`))
          copyFileSync(wheelMetaSrc, join(store.dirs.wheels, `${wheelId}.json`))
        }
      }
    }
    if (existsSync(join(asmDir, asm.out.pics))) cpSync(join(asmDir, asm.out.pics), join(dir, 'pics'), { recursive: true })
    const badge = brandBadgeOf(job)
    if (badge && existsSync(badge)) copyFileSync(badge, join(dir, `badge${EXT[sniff(readFileSync(badge))] ?? '.png'}`))
    if (config.workbenchDir) {
      mkdirSync(join(config.workbenchDir, 'husk'), { recursive: true })
      copyFileSync(join(dir, `${name}.bin`), join(config.workbenchDir, 'husk', `${name}.bin`))
      copyFileSync(coreSrc, join(config.workbenchDir, `${name}.json`))
      if (wheelId) {
        mkdirSync(join(config.workbenchDir, 'wheels'), { recursive: true })
        copyFileSync(wheelBinSrc, join(config.workbenchDir, 'wheels', `${wheelId}.bin`))
      }
    }
    const meta = { id: name, title: job.title, brand: job.inputs.brand?.name ?? null, job: job.id, workflow: job.workflow, added: iso(), by, ...(wheelId ? { wheelId } : {}), gates: { fails: job.review?.fails ?? null, rows: job.review?.rows?.length ?? null } }
    writeFileSync(join(dir, 'car-meta.json'), JSON.stringify(meta, null, 1) + '\n')
    job.status = 'added'
    job.car = { id: name, dir, pack: join(dir, `${name}.bin`), phone: join(dir, `${name}.phone.bin`), core: join(dir, `${name}.json`), ...(wheelId ? { wheelId } : {}) }
    log(job, `added to the game as ${name} by ${by}`)
    save(job)
    return job
  }

  /**
   * The job's game pack where the engine's workbench reads `?husk=` (before Add, so a car can be looked at on the
   * podium first). The engine server must use the same workbench folder (`serve.mjs --workbench-dir`).
   */
  /**
   * Why the podium would show no car, asked of the engine server itself (each of these was met by hand on the first
   * try): no server, a server without its workbench routes, one reading another folder, or no staged Rove to stand
   * the pack in. Null when it can show the car.
   */
  async function podiumProblem(engine, name) {
    const get = async (path) => {
      try {
        const r = await engineFetch(`${engine}${path}`, { signal: AbortSignal.timeout(5000) })
        const body = r.ok ? '' : (await r.text()).trim().slice(0, 120)
        if (r.ok) await r.body?.cancel()
        return { status: r.status, body }
      } catch { return null }
    }
    const pack = await get(`/workbench/asset/husk/${name}.bin`)
    if (!pack) return `No engine server answers at ${engine}. Start one with \`npm run dev\`, or point the factory at yours with --engine.`
    if (pack.status === 404 && pack.body !== 'asset not found') return `The engine server at ${engine} runs without its workbench. Start it with \`npm run dev\` (serve.mjs --studio) or serve.mjs --workbench.`
    if (pack.status === 404) return `The engine server at ${engine} reads another workbench folder than the factory's (${config.workbenchDir}). Start it with --workbench-dir ${config.workbenchDir}, or the factory with the engine's folder.`
    if (pack.status !== 200) return `The engine server at ${engine} answered ${pack.status} for the pack: ${pack.body}`
    const ownCore = await get(`/workbench/asset/${name}.json`)
    if (ownCore?.status !== 200) {
      const rove = await get('/workbench/asset/rove.json')
      if (rove?.status !== 200) return `The workbench folder ${config.workbenchDir} has no rove.json (and no ${name}.json coarse core) for the pack on the podium, so the podium would show no car. Bake the Rove in the workbench once, or rerun assemble to emit car-core.json.`
    }
    return null
  }

  async function podium(id) {
    const job = held(id)
    const pack = job.snapshot.nodes.find((n) => n.out?.pack)
    const asm = job.snapshot.nodes.find((n) => n.assembler)
    if (!pack || job.nodes[pack.id].status !== 'done') throw Object.assign(new Error(`job ${id} has no game pack yet`), { status: 409 })
    if (!config.workbenchDir) throw Object.assign(new Error('no workbench folder configured'), { status: 400 })
    const name = `review-${slug(job.title, 24) || 'car'}-${job.id.slice(-4)}`
    mkdirSync(join(config.workbenchDir, 'husk'), { recursive: true })
    copyFileSync(join(nodeDir(job, pack.id), pack.out.pack), join(config.workbenchDir, 'husk', `${name}.bin`))
    if (pack.out.phone) copyFileSync(join(nodeDir(job, pack.id), pack.out.phone), join(config.workbenchDir, 'husk', `${name}.phone.bin`))
    const coreSrc = asm?.out?.core ? join(nodeDir(job, asm.id), asm.out.core) : null
    const hasCore = Boolean(coreSrc && existsSync(coreSrc))
    if (hasCore) copyFileSync(coreSrc, join(config.workbenchDir, `${name}.json`))
    if (asm) {
      const wheelBinSrc = join(nodeDir(job, asm.id), 'out', 'wheel.bin')
      const wheelMetaSrc = join(nodeDir(job, asm.id), 'out', 'wheel.json')
      if (existsSync(wheelBinSrc) && existsSync(wheelMetaSrc)) {
        const wheelDoc = JSON.parse(readFileSync(wheelMetaSrc, 'utf8'))
        if (isValidWheelId(wheelDoc?.id)) {
          mkdirSync(join(config.workbenchDir, 'wheels'), { recursive: true })
          copyFileSync(wheelBinSrc, join(config.workbenchDir, 'wheels', `${wheelDoc.id}.bin`))
        }
      }
    }
    const engine = String(config.engine ?? 'http://127.0.0.1:5740').replace(/\/$/, '')
    const problem = await podiumProblem(engine, name)
    if (problem) throw Object.assign(new Error(problem), { status: 409 })
    const assetParam = hasCore ? `&asset=${encodeURIComponent(`/workbench/asset/${name}.json`)}` : ''
    return { name, url: `${engine}/city?seat=1&studio=1&stage=workbench&people=0&fire=0&hour=12.5&husk=${name}${assetParam}`, workbenchDir: config.workbenchDir }
  }

  /** Builds the CLI args for photographing an added factory car's five podium Valet portraits. */
  function portraitsArgs(id, opts = {}) {
    const job = held(id)
    if (job.status !== 'added' || !job.car?.pack || !existsSync(job.car.pack)) {
      throw Object.assign(new Error(`job ${id} must be added to the game before photographing Valet portraits`), { status: 409 })
    }
    const args = [join(REPO, 'engine/sf/valet-podium.mjs'), '--husk', job.car.pack]
    if (job.car.core && existsSync(job.car.core)) args.push('--core', job.car.core)
    if (job.car.wheelId) {
      const carWheel = join(job.car.dir ?? dirname(job.car.pack), `${job.car.wheelId}.wheel.bin`)
      const wbWheel = config.workbenchDir ? join(config.workbenchDir, 'wheels', `${job.car.wheelId}.bin`) : null
      const wheelPath = existsSync(carWheel) ? carWheel : (wbWheel && existsSync(wbWheel) ? wbWheel : null)
      if (wheelPath) args.push('--wheel', wheelPath)
    }
    if (opts.outDir) args.push('--out', resolve(opts.outDir))
    if (opts.rolesDir) args.push('--roles-dir', resolve(opts.rolesDir))
    if (opts.check) args.push('--check')
    args.push(job.car.id)
    return { job, args }
  }

  let portraitQueue = Promise.resolve()
  function portraits(id, opts = {}) {
    const run = portraitQueue.then(async () => {
      const { job, args } = portraitsArgs(id, opts)
      const runPortraits = opts.runProgram ?? ((cmd, cmdArgs) => new Promise((resolveRun, rejectRun) => {
        const child = spawn(cmd, cmdArgs, { cwd: REPO, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
        let out = '', err = ''
        child.stdout.on('data', (d) => { out += d })
        child.stderr.on('data', (d) => { err += d })
        child.on('error', rejectRun)
        child.on('close', (code) => code === 0 ? resolveRun(out) : rejectRun(new Error((err || out || `exit ${code}`).trim())))
      }))
      await runPortraits(process.execPath, args)
      const outDir = resolve(opts.outDir ?? join(REPO, 'engine/page/valet'))
      const rolesDir = resolve(opts.rolesDir ?? join(REPO, 'engine/test/fixtures/valet-roles'))
      job.car.portraits = { outDir, rolesDir, updated: iso() }
      log(job, `photographed Valet portraits for ${job.car.id} into ${outDir}`)
      save(job)
      return { id: job.car.id, outDir, rolesDir, portraits: job.car.portraits }
    })
    portraitQueue = run.catch(() => {})
    return run
  }

  /** Loads every job, puts interrupted steps right, and starts the queue. */
  function recover() {
    for (const id of store.listJobIds()) {
      const job = store.readJob(id)
      let changed = false
      for (const n of job.snapshot.nodes) {
        const st = job.nodes[n.id]
        if (st.status !== 'running') continue
        changed = true
        if (n.provider === 'agy' && st.unsure) {
          Object.assign(st, { status: 'failed', error: 'The image request was interrupted. Check the result and drop it in, or take this step again.' })
          log(job, `${n.id}: interrupted subscription image, no automatic retry`)
        } else if (n.kind === 'mesh' && n.provider === 'local') {
          const dir = nodeDir(job, n.id)
          rmSync(join(dir, `${n.out.glb}.part`), { force: true })
          const heavyId = st.local?.heavyJobId
          if (heavyId) {
            try {
              spawnSync(process.execPath, [join(REPO, 'engine/heavy.mjs'), 'cancel', heavyId], {
                cwd: REPO, stdio: 'ignore', timeout: 5000,
              })
            } catch { /* best-effort orphan cancellation */ }
          }
          const heavyNote = heavyId ? ` (heavy job ${heavyId})` : ''
          clearMeshMeta(st)
          Object.assign(st, {
            status: 'failed',
            error: `The local mesh run${heavyNote} was interrupted before completing. Retry this step to run again, or drop in a mesh file.`,
          })
          log(job, `${n.id}: interrupted local mesh run${heavyNote}, cancelled any live heavy job and marked failed`)
        } else if (!PAID(n) || !st.remote || (!st.remote.requestId && !st.remote.sending)) { st.status = 'pending'; log(job, `${n.id}: the factory restarted; running it again`) }
        else if (live(st, st.key)) { st.status = 'pending'; log(job, `${n.id}: the factory restarted; waiting on request ${st.remote.requestId} again`) }
        else if (st.remote.requestId) {
          Object.assign(st, { status: 'failed', error: `fal ended request ${st.remote.requestId} without a file saved here. Retry sends a new request; or drop in a file you have.` })
          log(job, `${n.id}: interrupted after fal ended its request; not resent`)
        } else {
          Object.assign(st, { status: 'failed', unsure: true, error: 'The factory stopped while sending this request to fal, so fal may have taken it and may bill it. Run again from here to send a new request, or drop in a file you have.' })
          log(job, `${n.id}: interrupted while sending; not resent`)
        }
      }
      if (changed) { settle(job); store.writeJob(job) }
      jobs.set(id, job)
    }
    tick()
  }

  /** Aborts all running steps and awaits tracked child process groups before exit/lock release. */
  async function shutdown(timeoutMs = 3000) {
    shuttingDown = true
    const detached = process.platform !== 'win32'
    const killGroup = (child, sig) => {
      if (!child) return
      if (detached && child.pid) {
        try { process.kill(-child.pid, sig); return } catch {}
      }
      try { child.kill(sig) } catch {}
    }
    const children = []
    for (const track of running.values()) {
      track.shutdown = true
      track.abort.abort()
      if (track.child && track.child.exitCode === null && track.child.signalCode === null) {
        children.push(track.child)
      }
    }
    if (!children.length) return
    await Promise.race([
      Promise.all(children.map((child) => new Promise((res) => {
        if (child.exitCode !== null || child.signalCode !== null) return res()
        child.once('exit', () => res())
        child.once('error', () => res())
      }))),
      new Promise((res) => setTimeout(() => {
        for (const child of children) {
          if (child.exitCode === null && child.signalCode === null) killGroup(child, 'SIGKILL')
        }
        res()
      }, timeoutMs)),
    ])
  }

  return {
    recover, tick, shutdown, createJob, retry, cancel, importStep, add, podium, portraitsArgs, portraits, summary,
    job: held,
    jobs: () => [...jobs.values()].sort((a, b) => b.id.localeCompare(a.id)),
    busy: () => ({ ...busy }), running: () => [...running.keys()],
    nodeDir,
  }
}
