#!/usr/bin/env node
// The Car Factory's MCP tools (`voxelwright-factory`, MCP 2025-03-26 over stdio, #1028). An agent asked to add a car
// uses these, and they call the same factory process the page uses (server.mjs), so the car goes through the same
// queue, workflow and stage programs. Private sculpt checks run locally. For queued work it finds the factory from
// <data>/daemon.json and starts it when it is not running: from the main checkout when it has the factory (a worktree
// comes and goes; the factory and its jobs outlive it), else from this checkout.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { DEFAULT_DATA } from './store.mjs'
import { prepareRefinement } from './refinement.mjs'
import { inspectSculpt } from './sculpt/inspect.mjs'

export const PROTOCOL = '2025-03-26'
export const SERVER_INFO = { name: 'voxelwright-factory', version: '1.0.0' }
const HERE = fileURLToPath(new URL('.', import.meta.url))

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const str = (description) => ({ type: 'string', description })

export const TOOLS = [
  { name: 'factory_sculpt_inspect', description: 'Inspect a trusted local sculpt in Blender. A .blend or .glb checks visible mesh topology. A JSON plan selects geometry, fit, studio, alignment or delivery. Returns findings and a private report path. No job or upload.',
    inputSchema: obj({ file: str('absolute path to the saved scene or inspection plan') }, ['file']) },
  { name: 'factory_job_refinement', description: 'Prepare the private Blender inputs and brief for GPT-6.3 Astra from one completed car. This local copy costs nothing. Give the returned brief to a fresh persistent Astra task in T3.', inputSchema: obj({
    id: str('job id'),
    markings: { type: 'array', items: str('approved in-game lettering and position') },
    studies: { type: 'array', items: str('local path of an additional generated reference image') },
  }, ['id']) },
  { name: 'factory_status', description: 'The Car Factory: whether it runs, where its data is, whether Python, Blender, the local Pixal3D mesh stack and the fal key are found, and how many jobs are queued, running, waiting, ready for review or failed.', inputSchema: obj({}) },
  { name: 'factory_car_create', description: 'Ask for a new car: photos of it (local files), optionally a name, a brand from factory_brands or a new brand (with an optional badge picture; without one a badge is drawn), and its length in mm. Queues a job on the shared workflow and returns its id. Use workflow "car-local" for hands-off local Pixal3D mesh generation (zero fal cost), "car-local-replay" for offline file imports, or default "car" (~$0.75 on fal for the mesh). Model steps start automatically.',
    inputSchema: obj({
      photos: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, description: 'absolute paths of photos of the car (PNG, JPEG or WebP)' },
      name: str('what the car is called in the game'),
      brand: str('a brand id from factory_brands'),
      newBrand: obj({ name: str('the new brand name'), badge: str('absolute path of its badge picture, optional') }, ['name']),
      lengthMm: { type: 'number', description: 'bumper to bumper in mm (default 4600)' },
      workflow: str('workflow id (default "car"); see factory_workflows'),
      intent: str('optional: your own key for this request (8 to 64 letters, digits, - or _). Calling again with the same key returns the job it made instead of queuing and paying for another, so pass one when you might retry this call'),
      version: { type: 'integer', description: 'a saved version of that workflow (default the latest)' },
    }, ['photos']) },
  { name: 'factory_jobs', description: 'List car jobs, newest first: status (queued, running, waiting, review, failed, cancelled, added), the step it is on, progress and money spent.', inputSchema: obj({ status: str('only jobs with this status') }) },
  { name: 'factory_job', description: "One job in full: every step's status, take, time, cost, error and settings (prompt, provider, model), the gate rows of a finished car, and absolute paths of its renders and files so you can open them.", inputSchema: obj({ id: str('job id') }, ['id']) },
  { name: 'factory_job_wait', description: 'Wait until a job stops running (ready for review, failed, waiting for a file, cancelled) or the time runs out, then return its summary.', inputSchema: obj({ id: str('job id'), timeoutSec: { type: 'integer', minimum: 5, maximum: 600, description: 'default 300' } }, ['id']) },
  { name: 'factory_job_retry', description: 'Send a job back: run again from a step (a fresh take of that step, paid again if it is a model call, and everything after it), and/or move it to the latest version of its workflow so edits since it started apply (unchanged steps are reused).', inputSchema: obj({ id: str('job id'), from: str('step id to take again'), latest: { type: 'boolean', description: 'use the latest version of the workflow' } }, ['id']) },
  { name: 'factory_job_cancel', description: 'Stop a job. A model call already sent keeps running at fal and is billed; a later retry picks its result up.', inputSchema: obj({ id: str('job id') }, ['id']) },
  { name: 'factory_job_add', description: 'Add a car that is ready for review to the game: its pack goes to the garage and to where ?husk= reads it. Only do this when the owner asked for it.', inputSchema: obj({ id: str('job id'), carId: str('short lower-case name for the car (default from its name)') }, ['id']) },
  { name: 'factory_job_portraits', description: 'Photograph podium Valet portraits (5 colours + role fixture) for an added factory car via sf/valet-podium.mjs.', inputSchema: obj({ id: str('job id'), check: { type: 'boolean', description: 'run test/valet-portraits.mjs after photographing' } }, ['id']) },
  { name: 'factory_step_import', description: "Give an image or mesh step a file made elsewhere (for example a sheet drawn with your own image tool): a step waiting for a file, or one whose output you replace. The steps after it run again.", inputSchema: obj({ id: str('job id'), step: str('step id'), file: str('absolute path of the picture (PNG/JPEG/WebP) or GLB') }, ['id', 'step', 'file']) },
  { name: 'factory_workflows', description: 'List workflows: the bases in the repository and the saved edits and forks, with their versions.', inputSchema: obj({}) },
  { name: 'factory_workflow', description: "A workflow as a job would run it: each step's kind, provider, model, prompt, settings and what it reads and writes.", inputSchema: obj({ id: str('workflow id (default "car")'), version: { type: 'integer', description: 'a saved version (default the latest)' } }) },
  { name: 'factory_workflow_edit', description: "Change one step of a workflow (prompt, provider agy|fal|local|import, model, params, enabled) as a new version. Edits to a base workflow are saved as its own versions; the repository file is not touched. A fix that every car needs belongs in the repository's workflow or stage program instead.", inputSchema: obj({ id: str('workflow id'), step: str('step id'), prompt: str('new prompt'), provider: str('agy for images, local for local 3D mesh, fal, or import'), model: str('model id from the factory models list'), params: { type: 'object', description: 'settings merged into the step params' }, enabled: { type: 'boolean' }, note: str('why') }, ['id', 'step']) },
  { name: 'factory_workflow_fork', description: 'Fork a workflow under a new name, to try other prompts or models without changing the original. A fork follows its parent and the base, so their fixes reach it.', inputSchema: obj({ id: str('workflow to fork'), name: str('name of the fork') }, ['id', 'name']) },
  { name: 'factory_brands', description: 'The car brands: the ones whose badges ship with the engine and the ones added in the factory.', inputSchema: obj({}) },
]

export function readDaemon(data = DEFAULT_DATA) {
  try {
    const d = JSON.parse(readFileSync(join(data, 'daemon.json'), 'utf8'))
    process.kill(d.pid, 0)
    return d
  } catch { return null }
}

/** The factory program to start: the main checkout's when it has one, else this checkout's. */
export function serverProgram() {
  try {
    const common = execFileSync('git', ['-C', HERE, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const main = join(dirname(common), 'engine/factory/server.mjs')
    if (existsSync(main)) return main
  } catch {}
  return join(HERE, 'server.mjs')
}

/** The running factory, started when it is not running. */
export async function ensureDaemon(data = DEFAULT_DATA, { start = true, waitMs = 15_000 } = {}) {
  let d = readDaemon(data)
  if (d) return d
  if (!start) throw new Error('the Car Factory is not running: node engine/factory/server.mjs')
  mkdirSync(data, { recursive: true })
  const log = openSync(join(data, 'daemon.log'), 'a')
  const program = serverProgram()
  const child = spawn(process.execPath, [program, '--data', data], { cwd: dirname(program), detached: true, stdio: ['ignore', log, log], env: process.env })
  child.unref()
  const end = Date.now() + waitMs
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 250))
    if ((d = readDaemon(data))) return d
  }
  throw new Error(`the Car Factory did not start; see ${join(data, 'daemon.log')}`)
}

export function client(d, fetchImpl = fetch) {
  const call = async (method, path, body, raw = false) => {
    const res = await fetchImpl(new URL(path, d.url), {
      method, headers: { Authorization: `Bearer ${d.token}`, ...(body && !raw ? { 'Content-Type': 'application/json' } : {}) },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    })
    const text = await res.text()
    let out
    try { out = JSON.parse(text) } catch { out = text }
    if (!res.ok) throw new Error(out?.error ?? `HTTP ${res.status}`)
    return out
  }
  const upload = async (file) => {
    const path = resolve(file)
    if (!existsSync(path)) throw new Error(`no file ${path}`)
    return (await call('POST', '/api/uploads', readFileSync(path), true)).id
  }
  return { call, upload }
}

/** One job with the paths an agent can open. */
function forAgent(job, data) {
  const dir = join(data, 'jobs', job.id)
  return {
    id: job.id, title: job.title, status: job.status, by: job.by, workflow: job.workflow, inputs: { ...job.inputs, photos: job.inputs.photos.map((p) => join(dir, p)) },
    steps: job.snapshot.nodes.map((n) => {
      const st = job.nodes[n.id]
      return {
        id: n.id, label: n.label, kind: n.kind, status: st.status, take: st.attempt, reused: st.reused || undefined, seconds: st.ms ? Math.round(st.ms / 1000) : undefined, cost: st.cost ?? undefined,
        provider: n.kind === 'program' ? 'local' : n.provider, model: n.model, prompt: n.prompt, params: n.params, program: n.program,
        error: st.error ?? undefined, remote: st.remote?.requestId ? { request: st.remote.requestId, status: st.remote.status } : undefined,
        ...(st.drawCount != null ? { drawCount: st.drawCount } : {}),
        ...(st.sha256 ? { sha256: st.sha256 } : {}),
        ...(st.requestedSize ? { requestedSize: st.requestedSize } : {}),
        ...(st.actualSize ? { actualSize: st.actualSize } : {}),
        ...(st.provenance ? { provenance: st.provenance } : {}),
        ...(st.local ? { local: st.local } : {}),
        files: st.status === 'done' ? Object.fromEntries(Object.entries(n.out).map(([k, p]) => [k, join(dir, 'nodes', n.id, p)])) : undefined,
        log: n.kind === 'program' || (n.kind === 'mesh' && n.provider === 'local') ? join(dir, 'nodes', n.id, 'log.txt') : undefined,
      }
    }),
    review: job.review ? { fails: job.review.fails, failing: job.review.rows.filter((r) => !r.pass), rows: job.review.rows.length, renders: job.review.pics.map((p) => join(dir, p)) } : null,
    car: job.car ?? null,
    events: job.events.slice(-15),
  }
}

export async function callTool(name, args = {}, { data = DEFAULT_DATA, fetchImpl = fetch, daemon } = {}) {
  if (name === 'factory_sculpt_inspect') return inspectSculpt(args.file)
  const d = daemon ?? await ensureDaemon(data)
  const { call, upload } = client(d, fetchImpl)
  const by = 'mcp'
  switch (name) {
    case 'factory_status': return call('GET', '/api/status')
    case 'factory_car_create': {
      const photos = []
      for (const p of args.photos ?? []) photos.push(await upload(p))
      let brand = null
      if (args.brand) brand = { id: args.brand }
      else if (args.newBrand?.name) brand = { name: args.newBrand.name, badge: args.newBrand.badge ? await upload(args.newBrand.badge) : undefined }
      return call('POST', '/api/jobs', { workflow: args.workflow ?? 'car', version: args.version, by, intent: args.intent, inputs: { photos, name: args.name, brand, lengthMm: args.lengthMm } })
    }
    case 'factory_jobs': return call('GET', `/api/jobs${args.status ? `?status=${encodeURIComponent(args.status)}` : ''}`)
    case 'factory_job': return forAgent(await call('GET', `/api/jobs/${encodeURIComponent(args.id)}`), data)
    case 'factory_job_refinement': return prepareRefinement(forAgent(await call('GET', `/api/jobs/${encodeURIComponent(args.id)}`), data), data, args)
    case 'factory_job_wait': {
      const end = Date.now() + Math.min(600, Math.max(5, args.timeoutSec ?? 300)) * 1000
      for (;;) {
        const job = await call('GET', `/api/jobs/${encodeURIComponent(args.id)}`)
        if (!['queued', 'running'].includes(job.status) || Date.now() > end) return { ...job.summary, timedOut: ['queued', 'running'].includes(job.status) }
        await new Promise((r) => setTimeout(r, 3000))
      }
    }
    case 'factory_job_retry': return call('POST', `/api/jobs/${encodeURIComponent(args.id)}/retry`, { from: args.from, latest: args.latest, by })
    case 'factory_job_cancel': return call('POST', `/api/jobs/${encodeURIComponent(args.id)}/cancel`, { by })
    case 'factory_job_add': return call('POST', `/api/jobs/${encodeURIComponent(args.id)}/add`, { carId: args.carId, by })
    case 'factory_job_portraits': return call('POST', `/api/jobs/${encodeURIComponent(args.id)}/portraits`, { check: Boolean(args.check) })
    case 'factory_step_import': return call('POST', `/api/jobs/${encodeURIComponent(args.id)}/nodes/${encodeURIComponent(args.step)}/import`, { upload: await upload(args.file), by })
    case 'factory_workflows': return call('GET', '/api/workflows')
    case 'factory_workflow': return call('GET', `/api/workflows/${encodeURIComponent(args.id ?? 'car')}${args.version !== undefined ? `?version=${args.version}` : ''}`)
    case 'factory_workflow_edit': {
      const change = Object.fromEntries(['prompt', 'provider', 'model', 'params', 'enabled'].filter((k) => args[k] !== undefined).map((k) => [k, args[k]]))
      return call('POST', `/api/workflows/${encodeURIComponent(args.id)}/edit`, { node: args.step, change, note: args.note ?? '', by })
    }
    case 'factory_workflow_fork': return call('POST', `/api/workflows/${encodeURIComponent(args.id)}/fork`, { name: args.name, by })
    case 'factory_brands': return call('GET', '/api/brands')
    default: throw new Error(`no tool ${name}`)
  }
}

export async function handle(msg, opts) {
  const { id, method, params } = msg
  const ok = (result) => ({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') return ok({ protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: SERVER_INFO })
  if (method === 'notifications/initialized' || id === undefined) return null
  if (method === 'ping') return ok({})
  if (method === 'tools/list') return ok({ tools: TOOLS })
  if (method === 'tools/call') {
    try {
      const out = await callTool(params?.name, params?.arguments ?? {}, opts)
      return ok({ content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 1) }] })
    } catch (e) {
      return ok({ content: [{ type: 'text', text: e.message }], isError: true })
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `no method ${method}` } }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rl = createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n'); return }
    const reply = await handle(msg, {})
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n')
  })
}
