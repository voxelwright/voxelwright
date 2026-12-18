// Car Factory workflows (#1028). A workflow is a list of nodes, each one step with files in and files out: an image
// model, a 3D model, or a program in this repository. The base lives here (workflows/<id>.json) and changes by pull
// request, so a fix to a stage reaches every car whichever way it was asked for. The owner's edits to a node's prompt,
// provider, model or settings, and forks, are overlays kept in the factory's data folder: every save is a new
// version, and an overlay names only what it changes, so a fix to the base still reaches every fork.
//
// A node's fields may hold references: {input.<name>[.<field>]} (the job's inputs), {<node>.<output>} (a file an
// earlier node wrote), {dir} (this node's own folder), {repo}, {python} and {blender}.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeLocalMeshParams } from './local-mesh.mjs'

export const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO = resolve(HERE, '../..')
export const BASE_DIR = join(HERE, 'workflows')

export const KINDS = Object.freeze({
  image: { providers: ['agy', 'fal', 'import'], slot: 'remote' },
  mesh: { providers: ['fal', 'local', 'import'], slot: 'remote' },
  program: { providers: ['local'], slot: 'light' },
})
export const TOOLS = ['node', 'python', 'blender']
export const SLOTS = ['remote', 'heavy', 'light']
/** What an overlay may change on a node; everything else is the base's. */
export const EDITABLE = Object.freeze(['prompt', 'provider', 'model', 'params', 'enabled'])
/** Model catalogue. A subscription uses quota and incurs no fal charge. */
export const MODELS = Object.freeze({
  image: {
    'nano-banana-3': { provider: 'agy', label: 'Nano Banana 3', cost: () => 0 },
    'fal-ai/nano-banana-pro/edit': { label: 'Nano Banana Pro edit', needsImages: true, cost: (p) => (p?.resolution === '4K' ? 0.30 : 0.15) },
    'fal-ai/nano-banana-pro': { label: 'Nano Banana Pro', needsImages: false, cost: (p) => (p?.resolution === '4K' ? 0.30 : 0.15) },
    'fal-ai/nano-banana-2/edit': { label: 'Nano Banana 2 edit', needsImages: true, cost: (p) => ({ '0.5K': 0.06, '2K': 0.12, '4K': 0.16 })[p?.resolution] ?? 0.08 },
  },
  mesh: {
    'pixal3d-geom': { provider: 'local', label: 'Pixal3D geometry (local, zero-nvdiffrast)', cost: () => 0 },
    'tripo-h35': { label: 'Tripo H3.5 multi-view', cost: (p) => (p?.textureQuality === 'extreme' ? 0.60 : 0.50) + 0.15 },
    'tripo-h31': { label: 'Tripo H3.1 multi-view', cost: () => 0.50 },
    'hunyuan3d-pro': { label: 'Hunyuan3D v3.1 Pro', cost: () => 0.40 },
    'rodin-v2': { label: 'Rodin v2', cost: () => 0.40 },
  },
})

const REF = /\{([A-Za-z_]\w*)(?:\.([\w.]+))?\}/g
const SPECIAL = new Set(['dir', 'repo', 'python', 'blender'])

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

/** The base workflows in this repository, read fresh each time so a pull reaches the next job without a restart. */
export function listBases(dir = BASE_DIR) {
  return readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => readJson(join(dir, f)))
}

export function loadBase(id, dir = BASE_DIR) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new Error(`no base workflow ${id}`)
  const path = join(dir, `${id}.json`)
  if (!existsSync(path)) throw new Error(`no base workflow ${id}`)
  const wf = readJson(path)
  if (wf.id !== id) throw new Error(`workflows/${id}.json names itself ${wf.id}`)
  return wf
}

/** Every reference in a value (string, array or object), as [name, field] pairs. */
export function refsIn(value) {
  const out = []
  const walk = (v) => {
    if (typeof v === 'string') for (const m of v.matchAll(REF)) out.push([m[1], m[2] ?? null])
    else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(value)
  return out
}

/** The fields of a node that are read when it runs (where references can be). */
const liveFields = (node) => ({ prompt: node.prompt, images: node.images, views: node.views, args: node.args, env: node.env })

/** The ids of the earlier nodes a node reads. */
export function upstreamOf(node) {
  return [...new Set(refsIn(liveFields(node)).map(([n]) => n).filter((n) => n !== 'input' && !SPECIAL.has(n)))]
}

/** What is wrong with a resolved workflow, as sentences; empty when it holds. */
export function workflowFaults(wf, exists = (p) => existsSync(join(REPO, p))) {
  const faults = []
  if (!wf || typeof wf !== 'object') return ['not a workflow']
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(wf.id ?? '')) faults.push(`id ${wf.id} is not a short lower-case name`)
  const inputs = wf.inputs ?? {}
  const outs = new Map()
  for (const node of wf.nodes ?? []) {
    const at = `node ${node.id ?? '(unnamed)'}`
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(node.id ?? '')) faults.push(`${at}: id is not a short lower-case name`)
    else if (outs.has(node.id) || node.id === 'input' || SPECIAL.has(node.id)) faults.push(`${at}: id is taken`)
    const kind = KINDS[node.kind]
    if (!kind) { faults.push(`${at}: kind ${node.kind} is none of ${Object.keys(KINDS).join(', ')}`); continue }
    const provider = node.kind === 'program' ? 'local' : node.provider
    if (!kind.providers.includes(provider)) faults.push(`${at}: provider ${node.provider} is none of ${kind.providers.join(', ')}`)
    if (node.slot && !SLOTS.includes(node.slot)) faults.push(`${at}: slot ${node.slot} is none of ${SLOTS.join(', ')}`)
    if (node.kind === 'image') {
      if (typeof node.prompt !== 'string' || !node.prompt.trim()) faults.push(`${at}: no prompt`)
      if (node.provider !== 'import' && (!Object.hasOwn(MODELS.image, node.model) || (MODELS.image[node.model].provider ?? 'fal') !== node.provider)) faults.push(`${at}: model ${node.model} cannot run on ${provider}`)
      if (node.provider === 'fal' && MODELS.image[node.model]?.needsImages && !(node.images ?? []).length) faults.push(`${at}: ${node.model} edits images but the node gives none`)
      if (!node.out?.image) faults.push(`${at}: an image node writes out.image`)
    } else if (node.kind === 'mesh') {
      if (typeof node.views !== 'string') faults.push(`${at}: no views folder`)
      if (node.provider !== 'import') {
        const allowed = Object.entries(MODELS.mesh).filter(([, m]) => (m.provider ?? 'fal') === node.provider).map(([id]) => id)
        if (!allowed.includes(node.model)) faults.push(`${at}: model ${node.model} is none of ${allowed.join(', ')}`)
      }
      if (node.provider === 'local') {
        try { normalizeLocalMeshParams(node.params ?? {}) } catch (e) { faults.push(`${at}: ${e.message}`) }
        for (const d of node.deps ?? []) if (!exists(d)) faults.push(`${at}: dependency ${d} is missing`)
      }
      if (!node.out?.glb) faults.push(`${at}: a mesh node writes out.glb`)
    } else {
      if (!TOOLS.includes(node.tool)) faults.push(`${at}: tool ${node.tool} is none of ${TOOLS.join(', ')}`)
      if (!node.program) faults.push(`${at}: no program`)
      else if (!exists(node.program)) faults.push(`${at}: program ${node.program} is missing`)
      for (const d of node.deps ?? []) if (!exists(d)) faults.push(`${at}: dependency ${d} is missing`)
      if (!Array.isArray(node.args)) faults.push(`${at}: args is not a list`)
    }
    if (!node.out || !Object.keys(node.out).length) faults.push(`${at}: writes nothing (out is empty)`)
    for (const p of Object.values(node.out ?? {})) if (typeof p !== 'string' || p.startsWith('/') || p.split('/').includes('..')) faults.push(`${at}: output ${p} is not a path inside its folder`)
    if (node.when && !(node.when.split('.')[0] in inputs)) faults.push(`${at}: runs when ${node.when}, which names no input`)
    for (const [name, field] of refsIn(liveFields(node))) {
      if (name === 'input') {
        const top = (field ?? '').split('.')[0]
        if (!(top in inputs)) faults.push(`${at}: {input.${field}} names no input`)
      } else if (SPECIAL.has(name)) {
        if (field) faults.push(`${at}: {${name}.${field}} has a field`)
      } else if (!outs.has(name)) {
        faults.push(`${at}: {${name}.${field}} is no earlier node`)
      } else if (!field || !(field in outs.get(name).out)) {
        faults.push(`${at}: node ${name} has no output ${field}`)
      } else if (outs.get(name).when && outs.get(name).when !== node.when) {
        faults.push(`${at}: reads ${name}, which runs only when ${outs.get(name).when}`)
      }
    }
    if (node.id) outs.set(node.id, { out: node.out ?? {}, when: node.when ?? null })
  }
  if (!outs.size) faults.push('no nodes')
  return faults
}

/** What an overlay may hold for one node, checked against the base node; throws on anything else. */
export function checkOverride(baseNode, change) {
  for (const k of Object.keys(change)) if (!EDITABLE.includes(k)) throw new Error(`node ${baseNode.id}: ${k} is not editable (only ${EDITABLE.join(', ')})`)
  if ('prompt' in change && (typeof change.prompt !== 'string' || !change.prompt.trim() || change.prompt.length > 4000)) throw new Error(`node ${baseNode.id}: the prompt must be 1 to 4000 characters`)
  if ('prompt' in change && baseNode.kind !== 'image') throw new Error(`node ${baseNode.id}: only image nodes have a prompt`)
  if ('params' in change && (typeof change.params !== 'object' || Array.isArray(change.params) || !change.params)) throw new Error(`node ${baseNode.id}: params must be an object`)
  if ('enabled' in change && typeof change.enabled !== 'boolean') throw new Error(`node ${baseNode.id}: enabled is true or false`)
  if ('enabled' in change && !baseNode.when && change.enabled === false) throw new Error(`node ${baseNode.id}: only optional nodes can be switched off`)
  if (('provider' in change || 'model' in change) && baseNode.kind === 'program') throw new Error(`node ${baseNode.id}: a program has no provider or model`)
}

/** A node with an overlay's change applied (params merge; the rest replace). */
function applyChange(node, change) {
  if (!change) return node
  const out = { ...node }
  for (const [k, v] of Object.entries(change)) out[k] = k === 'params' ? { ...(node.params ?? {}), ...v } : v
  if (node.kind === 'image') {
    // Old forks could name a fal model alone when fal was the base. Keep their original selection.
    if (change.model && !change.provider && node.provider !== 'import') out.provider = MODELS.image[change.model]?.provider ?? 'fal'
    if (change.provider && !change.model && change.provider !== node.provider) {
      if (change.provider === 'agy') out.model = 'nano-banana-3'
      if (change.provider === 'fal' && out.model === 'nano-banana-3') out.model = node.images?.length ? 'fal-ai/nano-banana-pro/edit' : 'fal-ai/nano-banana-pro'
    }
  }
  if (node.kind === 'mesh') {
    if (change.model && !change.provider && node.provider !== 'import') {
      const targetProvider = MODELS.mesh[change.model]?.provider ?? 'fal'
      if (node.provider === 'local' && targetProvider !== 'local') {
        throw new Error(`node ${node.id}: changing model to "${change.model}" would switch a local step to paid provider "${targetProvider}"; pass provider explicitly to opt in`)
      }
      out.provider = targetProvider
    }
    if (change.provider && !change.model && change.provider !== node.provider) {
      if (change.provider === 'local') out.model = 'pixal3d-geom'
      if (change.provider === 'fal' && (MODELS.mesh[out.model]?.provider ?? 'fal') !== 'fal') out.model = 'tripo-h35'
    }
  }
  return out
}

/**
 * A workflow as a job runs it. `id` is a base (`car`) or an overlay; `version` picks the overlay's version (the
 * latest when absent, 0 for the base alone). An overlay's parent line is followed at each parent's latest version.
 * `readOverlay(id)` returns an overlay document or null.
 */
export function resolveWorkflow(id, version, readOverlay, baseDir = BASE_DIR) {
  const chain = []
  let cur = readOverlay(id)
  let baseId = id
  if (cur) {
    const seen = new Set()
    while (cur) {
      if (seen.has(cur.id)) throw new Error(`workflow ${id}: its parents loop`)
      seen.add(cur.id)
      chain.unshift(cur)
      baseId = cur.base
      cur = cur.parent ? readOverlay(cur.parent) : null
      if (chain[0].parent && !cur) throw new Error(`workflow ${chain[0].id}: parent ${chain[0].parent} is missing`)
    }
  } else if (version) throw new Error(`workflow ${id} has no version ${version}: it has no saved edits`)
  const base = loadBase(baseId, baseDir)
  let nodes = base.nodes.map((n) => ({ ...n }))
  const own = chain.at(-1)
  let v = 0
  for (const ov of chain) {
    const pick = ov === own ? (version === undefined || version === null ? ov.versions.length : Number(version)) : ov.versions.length
    if (!Number.isInteger(pick) || pick < 0 || pick > ov.versions.length) throw new Error(`workflow ${ov.id} has no version ${version}`)
    if (ov === own) v = pick
    const overrides = pick ? ov.versions[pick - 1].overrides : {}
    nodes = nodes.map((n) => applyChange(n, overrides[n.id]))
  }
  return {
    id: own?.id ?? base.id,
    name: own?.name ?? base.name,
    base: base.id,
    parent: own?.parent ?? null,
    version: v,
    versions: own?.versions.length ?? 0,
    about: base.about,
    inputs: base.inputs,
    nodes,
  }
}

/** What one run of a resolved workflow costs on fal, from each step's model and settings. Steps that run only
 *  sometimes (a badge for a new brand) are listed apart; steps that take a dropped-in file cost nothing here. */
export function estimate(wf) {
  const out = { paid: 0, total: 0, sometimes: [], dropIn: 0, subscription: 0, local: 0 }
  for (const n of wf.nodes) {
    if (n.kind === 'program' || n.enabled === false) continue
    if (n.provider === 'agy') { if (!n.when) out.subscription++; continue }
    if (n.provider === 'local') { if (!n.when) out.local++; continue }
    if (n.provider === 'import') { out.dropIn++; continue }
    const cost = MODELS[n.kind]?.[n.model]?.cost(n.params ?? {}) ?? 0
    if (n.when) out.sometimes.push({ id: n.id, label: n.label, when: n.when, cost })
    else { out.paid++; out.total += cost }
  }
  out.total = Math.round(out.total * 100) / 100
  return out
}

/** Fills every reference in `value` from `ctx`; a whole-string reference to a list keeps the list. */
export function fill(value, ctx) {
  if (typeof value === 'string') {
    const whole = /^\{([A-Za-z_]\w*)(?:\.([\w.]+))?\}$/.exec(value)
    if (whole) return lookup(ctx, whole[1], whole[2])
    return value.replace(REF, (_, n, f) => {
      const v = lookup(ctx, n, f)
      if (Array.isArray(v) || (v && typeof v === 'object')) throw new Error(`{${n}${f ? `.${f}` : ''}} is a list or record inside text`)
      return String(v)
    })
  }
  if (Array.isArray(value)) return value.flatMap((v) => { const r = fill(v, ctx); return Array.isArray(r) && typeof v === 'string' ? r : [r] })
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, ctx)]))
  return value
}

function lookup(ctx, name, field) {
  let v
  if (name === 'input') {
    v = ctx.inputs
    for (const part of (field ?? '').split('.')) v = v?.[part]
  } else if (SPECIAL.has(name)) {
    v = ctx[name]
  } else {
    v = ctx.outputs?.[name]?.[field]
  }
  if (v === undefined || v === null) throw new Error(`{${name}${field ? `.${field}` : ''}} has no value`)
  return v
}
