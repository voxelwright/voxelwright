// The car assembler (#1001): runs the node list in nodes.json, from two faired meshes of one generated car to the game
// car (car.glb with nodes outside, cabin and pane_*, car.json, and the gates). Each node is one program with its
// arguments, inputs and outputs; the runner runs ready nodes up to --jobs at once and skips a completed step with unchanged arguments and outputs newer
// than its inputs and program dependencies. Invalidate the completion record before writing (a crash must not look like a cache hit).
// A node that fails loses its outputs, so a rerun cannot take them for fresh; a gate that reports FAIL still
// exits 0 and the run goes on.
//
//   uncut route (default without --glass, #1002): one sealed mesh with glass and no wheels, a key-colour mask map, wheels from the arches
//   node engine/sf/assemble/run.mjs --body <sealed.glb> --key-views <dir> --views <the views the body was made from> --length-mm <n> --out <dir>
//   two-mesh route (--glass, or --route twomesh):
//   node engine/sf/assemble/run.mjs --body <glassless.glb> --glass <with-glass.glb> --views <dir> --length-mm <n> --out <dir>
//        [--baseline <one-mesh.glb>] [--sheet-with-glass <dir> --sheet-no-glass <dir> --sheet-mesh-views <dir>] [--key-views <dir> --key-mesh-views <dir>] [--ref-views <dir>]
//        [--from <node>] [--to <node>] [--only <node>[,<node>...]] [--force] [--list]
//        [--route uncut|twomesh] [--reduce fast|xatlas|blender] [--python <path>] [--blender <path>] [--badge <brand id | picture>] [--badge-place <json>]
//
// Python: --python, else VW_ASSEMBLE_PYTHON, else ~/.village/engine/assemble/venv/bin/python (open3d, scipy, numpy, Pillow;
// see .agents/skills/car-assembler). Blender 4.2 LTS: --blender, else VW_BLENDER, else `blender` on PATH (the `reduce` node needs
// it only with --reduce blender; the rest of Blender's nodes are pack and render). The fast reduce route calls this Node
// for meshoptimizer and MikkTSpace (npm packages of engine/, installed by `npm --prefix engine ci`).
// Times: {out}/times.json keeps each node's last milliseconds across runs, so a run split into groups still sums.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, renameSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, homedir, totalmem } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { products, schedule } from './schedule.mjs'
import { parseArgs } from 'node:util'
import { assertValidWheelId, isValidWheelId } from '../../page/wheel-pack.ts'

export const HERE = dirname(fileURLToPath(import.meta.url))
export const LIST = join(HERE, 'nodes.json')
export const loadList = (path = LIST) => JSON.parse(readFileSync(path, 'utf8'))

const camel = (flag) => flag.replace(/-(\w)/g, (_, c) => c.toUpperCase())
const DERIVED = ['work', 'gates', 'here', 'wheelId']
export const ROUTES = ['uncut', 'twomesh']
/** The nodes a route runs, in order: a node with no `routes` runs on both. */
export const routeNodes = (list, route) => (list.nodes ?? []).filter((n) => !n.routes || n.routes.includes(route))

/** Every place a node reads or writes, with the workflow's optional parts it depends on. */
const placesOf = (node) => {
  const groups = node.optional ?? []
  return {
    reads: [...(node.inputs ?? []).map((p) => ({ p })), ...groups.flatMap((g) => (g.inputs ?? []).map((p) => ({ p, when: g.when })))],
    writes: [...(node.outputs ?? []), ...(node.stdout ? [node.stdout] : [])],
  }
}

/**
 * What is wrong with a node list, as sentences; empty when it holds. Reads nothing but the list and `exists` (a program
 * name in this folder to a boolean), so it runs where Python, Blender and a GPU are absent.
 */
export function listFaults(list, exists = (f) => existsSync(join(HERE, f))) {
  const faults = new Set()
  for (const node of list.nodes ?? []) for (const r of node.routes ?? []) if (!ROUTES.includes(r)) faults.add(`node ${node.name}: route ${r} is none of ${ROUTES.join(', ')}`)
  for (const route of ROUTES) for (const f of routeFaults(list, route, exists)) faults.add(f)
  return [...faults]
}

/** What is wrong with the nodes one route runs. The uncut route has no second mesh, no labels, no panes and no split: nothing there may read them. */
function routeFaults(list, route, exists) {
  const faults = []
  const workflow = new Set([...Object.keys(list.inputs ?? {}), ...DERIVED])
  const optional = new Set(Object.keys(list.optionalInputs ?? {}))
  const made = new Map(), names = new Set()
  for (const p of list.runnerWrites ?? []) made.set(p, { node: 'the runner' })
  const tokens = (p) => [...p.matchAll(/\{(\w+)\}/g)].map((m) => m[1])
  for (const node of routeNodes(list, route)) {
    const at = `node ${node.name ?? '(unnamed)'}`
    if (route === 'uncut') {
      const text = JSON.stringify([node.args, node.inputs, node.outputs, node.optional ?? []])
      for (const banned of ['{glass}', 'labels.npy', 'panes', 'split.json', 'classes']) if (text.includes(banned)) faults.push(`${at}: the uncut route has no ${banned}`)
    }
    if (!node.name) faults.push(`${at}: no name`)
    else if (names.has(node.name)) faults.push(`${at}: named twice`)
    names.add(node.name)
    for (const [choice, v] of Object.entries(node.choices ?? { '': {} })) {   // a node with `choices` runs one of them: each must hold
      const c = { ...node, ...v }, label = choice ? `${at} (${node.choose}=${choice})` : at
      if (!['python', 'blender', 'node'].includes(c.tool)) faults.push(`${label}: tool ${c.tool} is none of python, blender, node`)
      if (!c.program) faults.push(`${label}: no program`)
      else if (!exists(c.program)) faults.push(`${label}: program ${c.program} is missing`)
      for (const u of c.uses ?? []) if (!exists(u)) faults.push(`${label}: module ${u} is missing`)
    }
    if (node.choices && (!node.choose || !(node.default in node.choices))) faults.push(`${at}: choices need a \`choose\` input and a \`default\` that is one of them`)
    if (node.when && !optional.has(node.when)) faults.push(`${at}: runs when ${node.when}, which is no optional input`)
    const { reads, writes } = placesOf(node)
    const all = [...reads.map((r) => r.p), ...writes, ...(node.args ?? []), ...(node.optional ?? []).flatMap((g) => g.args ?? []), ...Object.values(node.env ?? {})]
    for (const t of new Set(all.flatMap(tokens))) {
      if (!workflow.has(t) && !optional.has(t)) faults.push(`${at}: {${t}} is no workflow input`)
    }
    for (const g of node.optional ?? []) if (!optional.has(g.when)) faults.push(`${at}: an optional part waits on ${g.when}, which is no optional input`)
    for (const { p, when } of reads) {
      const root = tokens(p)[0]
      const isInput = /^\{\w+\}$/.test(p) || (root !== 'work' && root !== 'gates' && root !== 'out')
      if (isInput) continue
      const by = made.get(p)
      if (!by) { faults.push(`${at}: input ${p} is made by no earlier node and is no workflow input`); continue }
      const need = when ?? node.when
      if (by.when && by.when !== need) faults.push(`${at}: input ${p} comes from ${by.node}, which runs only when ${by.when}`)
    }
    for (const p of writes) {
      if (made.has(p)) faults.push(`${at}: output ${p} is also written by ${made.get(p).node}`)
      else made.set(p, { node: node.name, when: node.when })
    }
    if (!writes.length) faults.push(`${at}: writes nothing the runner can see`)
    if ('budgetS' in node && !(typeof node.budgetS === 'number' && node.budgetS > 0)) faults.push(`${at}: budgetS ${node.budgetS} is not a positive number of seconds`)
  }
  return faults
}

/** The nodes of a route whose last time in `times` ({name: {ms}}, as {out}/times.json keeps them) is over their `budgetS`, as sentences.
 * When `selected` (a Set of node names) is given, only nodes in `selected` are checked (so `--only`/`--to`/`--from` partial runs don't fail on stale entries of skipped nodes). */
export function budgetFaults(list, route, times, selected = null) {
  return routeNodes(list, route).filter((n) => (!selected || selected.has(n.name)) && n.budgetS && times[n.name]?.ms > n.budgetS * 1000)
    .map((n) => `node ${n.name} took ${(times[n.name].ms / 1000).toFixed(1)} s, over its budget of ${n.budgetS} s (nodes.json budgetS)`)
}
/** The badge picture for --badge (#1373): '' for none, a picture path as given (the badge node keys out a flat backdrop), or a
 * brand id to its shipped flat icon (engine/page/brands/<id>-icon.webp: flat colour and a transparent background). Anything else throws. */
export function resolveBadge(value, icons = join(HERE, '../../page/brands')) {
  const v = String(value ?? '').trim()
  if (!v) return null
  if (existsSync(resolve(v)) && statSync(resolve(v)).isFile()) return resolve(v)
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/.test(v) && existsSync(join(icons, `${v}-icon.webp`))) return join(icons, `${v}-icon.webp`)
  throw new Error(`--badge ${v} is neither a picture nor a brand with an icon in ${icons}`)
}

// Factory reuse and the assembler must depend on the same artwork. Do not
// search alongside custom uploads for a second emblem.
export function badgeFiles(value, icons = join(HERE, '../../page/brands')) {
  const badge = resolveBadge(value, icons)
  if (!badge) return {}
  return badge === join(icons, 'jager-icon.webp') ? { badge, rearBadge: join(icons, 'jager-rear.webp') } : { badge }
}

/** A node's command, environment and files with every {name} filled in from `vals`; null when its `when` is not given. */
export function resolveNode(base, vals, tools) {
  if (base.routes && !base.routes.includes(vals.route)) return null   // a node of the other route
  const node = base.choices ? { ...base, ...base.choices[vals[base.choose] ?? base.default] } : base   // a node with `choices` runs the one the run picked
  if (base.choices && !base.choices[vals[base.choose] ?? base.default]) throw new Error(`node ${base.name}: --${base.choose} ${vals[base.choose]} is none of ${Object.keys(base.choices).join(', ')}`)
  if (node.when && !vals[node.when]) return null
  const fill = (s) => s.replace(/\{(\w+)\}/g, (_, k) => {
    if (vals[k] === undefined) throw new Error(`node ${node.name}: {${k}} has no value`)
    return String(vals[k])
  })
  const groups = (node.optional ?? []).filter((g) => vals[g.when])
  const args = [...node.args, ...groups.flatMap((g) => g.args)].map(fill)
  const program = join(HERE, node.program)
  const cmd = node.tool === 'blender' ? [tools.blender, '-b', '-t', '4', '--python-exit-code', '1', '-P', program, '--', ...args]
    : node.tool === 'node' ? [process.execPath, program, ...args] : [tools.python, '-I', '-B', program, ...args]
  return {
    name: node.name, cmd, program,
    env: Object.fromEntries(Object.entries(node.env ?? {}).map(([k, v]) => [k, fill(v)])),
    inputs: [...node.inputs, ...groups.flatMap((g) => g.inputs ?? [])].map(fill),
    deps: [program, ...(node.uses ?? []).map((u) => join(HERE, u))],
    outputs: (node.outputs ?? []).map(fill),
    stdout: node.stdout ? fill(node.stdout) : null,
  }
}

const mtime = (p) => {
  try {
    const st = statSync(p)
    if (!st.isDirectory()) return st.mtimeMs
    let newest = st.mtimeMs
    for (const name of readdirSync(p)) {
      try {
        const f = statSync(join(p, name))
        if (f.mtimeMs > newest) newest = f.mtimeMs
      } catch { /* ignore disappearing entry */ }
    }
    return newest
  } catch {
    return null
  }
}

/** Why a node must run, or null when every output is newer than everything it reads. */
export function staleBecause(r, extra = []) {
  const outs = [...r.outputs, ...(r.stdout ? [r.stdout] : [])]
  const missing = outs.find((p) => !statSync(p, { throwIfNoEntry: false })?.size)
  if (missing) return `no ${missing}`
  if (r.name === 'wheelpack' || r.name === 'game') {
    const file = r.name === 'wheelpack' ? outs[0] : r.inputs.find(p => basename(p) === 'wheel.json')
    if (file) {
      let meta
      try { meta = JSON.parse(readFileSync(file, 'utf8')) } catch { return 'missing or unreadable wheel.json' }
      if (meta?.ok) {
        const path = join(dirname(file), 'wheel.bin')
        if (!statSync(path, { throwIfNoEntry: false })?.size) return 'missing wheel.bin'
        if (createHash('sha256').update(readFileSync(path)).digest('hex') !== meta.sha256) return 'changed wheel.bin'
        if (r.name === 'wheelpack') outs.push(path)
      }
    }
  }
  const oldest = Math.min(...outs.map(mtime))
  for (const p of [...r.inputs, ...r.deps, ...extra]) {
    const t = mtime(p)
    if (t === null) return `its input ${p} is missing`
    if (t >= oldest) return `${p} is newer than its outputs`
  }
  return null
}

const OPTIONS = {
  body: { type: 'string', description: 'the faired mesh (.glb): glassless (two-mesh) or sealed with glass and no wheels (uncut)' },
  glass: { type: 'string', description: 'two-mesh only: the with-glass faired mesh of the same car (.glb)' },
  views: { type: 'string', description: 'two-mesh: the reference views folder; uncut: the views the body was made from' },
  route: { type: 'string', description: 'uncut (default without --glass) or twomesh' },
  'length-mm': { type: 'string', description: "the car's length in mm" },
  out: { type: 'string', description: 'the output folder' },
  baseline: { type: 'string', description: "optional: a one-mesh copy of the car for the main gate's holes row" },
  'sheet-with-glass': { type: 'string', description: "optional: the sheet's views with glass" },
  'sheet-no-glass': { type: 'string', description: "optional: the sheet's views with the glass removed" },
  'sheet-mesh-views': { type: 'string', description: 'optional: the views the glassless mesh was made from' },
  'key-views': { type: 'string', description: 'the key-colour views (glass magenta, head lamps green, tail lamps blue, markers yellow); turns on the lampmask node, required on the uncut route' },
  'key-mesh-views': { type: 'string', description: 'with --key-views: the views the body was made from (uncut: --views when not given)' },
  'ref-views': { type: 'string', description: 'optional, uncut: the plain reference views (rear.png and left.png are read): turns on the lampshape node and bespoke wheelpack generator' },
  badge: { type: 'string', description: "optional, uncut: the brand's emblem, a brand id with an icon in engine/page/brands, or a picture with a transparent background or one flat backdrop colour (else VW_BADGE; empty: no brand, the car passes through the badge node)" },
  'badge-place': { type: 'string', description: 'optional, uncut: a JSON file of badge placement overrides ({front|rear: {y_mm, z_mm, size_mm} or false})' },
  'rear-hardware': { type: 'boolean', description: 'optional, uncut: run the headless Blender view-driven rear hardware stage (exhaust tips + flame anchors, matte diffuser valance/fins, detached rear wing)' },
  'recessed-optics': { type: 'boolean', description: 'optional, uncut: run the headless Blender recessed 3D taillight (taillamp.py) and headlamp (headlamp.py) optics stages' },
  delight: { type: 'boolean', description: 'optional, uncut: remove baked studio lightbox specular stripes on painted panels before skin.py (StableDelight on CUDA when cached, else CIELAB luminance suppression)' },
  'sam-snap': { type: 'boolean', description: 'optional: snap coarse lamp and glass mask edges in lampmask.py onto mesh view edges (SAM 3.1 when cached on CUDA, else CPU gradient watershed)' },
  'wheel-id': { type: 'string', description: 'optional: strictly in-game wheel asset ID for the generated WHL1 wheel pack (defaults to a safe slug from --out)' },
  reduce: { type: 'string', description: 'fast (default), xatlas (uncut) or blender (twomesh)' },
  from: { type: 'string', description: 'start at this node' },
  to: { type: 'string', description: 'stop after this node' },
  only: { type: 'string', description: 'run only these nodes (comma-separated)' },
  jobs: { type: 'string', description: 'maximum concurrent stages (1 for serial execution)' },
  render: { type: 'string', description: 'cycles (standalone), packed (vehicle pass) or scene (whole workbench)' },
  force: { type: 'boolean', description: 'run the chosen nodes even when their outputs are fresh' },
  list: { type: 'boolean', description: 'print the nodes and exit' },
  python: { type: 'string', description: 'the venv Python (else VW_ASSEMBLE_PYTHON, else ~/.village/engine/assemble/venv/bin/python)' },
  blender: { type: 'string', description: 'Blender 4.2 LTS (else VW_BLENDER, else blender on PATH)' },
}

function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.part`
  writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n')
  renameSync(tmp, path)
}

// Share the expensive committed ray scenes. An inherited pipe releases
// consumers of the first product while the child is still working. When
// the second step needs another input (the final UVs), the scheduler grants
// it via stdin. Both halves are invalidated if either fails.
export function jointStage(first, second, args, work, env, signal, waitForInput = false) {
  const { promise: ready, resolve, reject } = Promise.withResolvers()
  const input = waitForInput ? Promise.withResolvers() : null
  const combined = { ...first, cmd: [...first.cmd, ...args], outputs: [...first.outputs, ...second.outputs] }
  const done = runStage(combined, work, env, signal, () => {
    const missing = first.outputs.find(p => !statSync(p, { throwIfNoEntry: false })?.size)
    if (missing) reject(new Error(first.name + ' signalled before writing ' + missing))
    else resolve()
  }, input?.promise)
  done.then(resolve, reject)
  return { ready, done, resume: input?.resolve }
}

export async function runStage(r, work, env, signal, checkpoint = null, input = null) {
  signal.throwIfAborted()
  const outputs = products(r)
  const log = join(work, 'logs', `${r.name}.log`)
  for (const p of outputs) {
    mkdirSync(dirname(p), { recursive: true })
    rmSync(p, { force: true })
  }
  const logFd = openSync(log, 'w')
  let outFd = logFd
  try {
    if (r.stdout) outFd = openSync(r.stdout, 'w')
    const cmd = process.platform === 'win32' ? r.cmd : ['nice', ...r.cmd]
    await new Promise((resolve, reject) => {
      // A Python stage may itself run Node. Stop the whole group on a failed sibling or cancellation.
      const detached = process.platform !== 'win32'
      const stdio = [input ? 'pipe' : 'ignore', outFd, logFd]
      if (checkpoint) stdio.push('pipe')
      const child = spawn(cmd[0], cmd.slice(1), { cwd: work, detached, env: { ...env, ...r.env }, stdio })
      if (input) {
        // Cancellation may already have closed the child's read end. Its
        // exit code and the output checks below determine success.
        child.stdin.on('error', () => {})
        input.then(() => child.stdin.end('R'))
      }
      if (checkpoint) child.stdio[3]?.once('data', data => {
        if (data.toString() === 'R') checkpoint()
      })
      let killTimer
      const kill = (sig) => {
        if (detached && child.pid) {
          try { process.kill(-child.pid, sig); return } catch {}
        }
        child.kill(sig)
      }
      const stop = () => {
        kill('SIGTERM')
        killTimer = setTimeout(() => kill('SIGKILL'), 3000)
      }
      signal.addEventListener('abort', stop, { once: true })
      child.once('error', reject)
      child.once('close', (code, sig) => {
        clearTimeout(killTimer)
        signal.removeEventListener('abort', stop)
        if (code === 0) resolve()
        else reject(new Error(`exit ${code ?? sig}`))
      })
    })
    signal.throwIfAborted()
    const missing = outputs.filter((p) => !statSync(p, { throwIfNoEntry: false })?.size)
    if (missing.length) throw new Error('missing or empty ' + missing.join(', '))
  } catch (error) {
    for (const p of outputs) rmSync(p, { force: true })
    const last = readFileSync(log, 'utf8').trim().split('\n').pop()
    throw new Error(`node ${r.name} failed (${error.message}); its outputs are removed. Log: ${log}${last ? '\n  last line: ' + last : ''}`)
  } finally {
    if (outFd !== logFd) closeSync(outFd)
    closeSync(logFd)
  }
}

async function main() {
  const { values: o } = parseArgs({ options: OPTIONS, strict: true })
  const jobs = Number(o.jobs ?? Math.min(4, Math.max(1, Math.floor(Math.min(availableParallelism() / 4, totalmem() / (4 * 1024 ** 3))))))
  if (o.render && !['cycles', 'packed', 'scene'].includes(o.render)) throw new Error('--render requires cycles, packed or scene')
  const list = loadList()
  const faults = listFaults(list)
  if (faults.length) throw new Error(`nodes.json does not hold:\n  ${faults.join('\n  ')}`)
  const route = o.route ?? (o.glass ? 'twomesh' : 'uncut')
  if (!ROUTES.includes(route)) throw new Error(`--route ${route} is none of ${ROUTES.join(', ')}`)
  if (o.list) {
    for (const n of routeNodes(list, route)) console.log(`${n.name.padEnd(12)} ${n.tool.padEnd(8)} ${n.program}${n.when ? `   (with --${n.when.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)})` : ''}`)
    return
  }
  const need = route === 'uncut' ? ['body', 'key-views', 'views', 'length-mm', 'out'] : ['body', 'glass', 'views', 'length-mm', 'out']
  for (const k of need) if (!o[k]) throw new Error(`--${k} is required on the ${route} route (node engine/sf/assemble/run.mjs --list [--route ${route}] shows the nodes)`)
  if (route === 'uncut' && o.glass) throw new Error('the uncut route takes one sealed mesh with glass in --body and no --glass; use --route twomesh for two meshes')
  if (route === 'twomesh' && o['ref-views']) throw new Error('--ref-views is for the uncut route')
  const sheet = ['sheet-with-glass', 'sheet-no-glass', 'sheet-mesh-views'].filter((k) => o[k])
  if (sheet.length && sheet.length < 3) throw new Error('--sheet-with-glass, --sheet-no-glass and --sheet-mesh-views go together')
  if (route === 'twomesh' && !o['key-views'] !== !o['key-mesh-views']) throw new Error('--key-views and --key-mesh-views go together')
  const lengthMm = Number(o['length-mm'])
  if (!(lengthMm > 0 && Number.isFinite(lengthMm))) throw new Error(`--length-mm ${o['length-mm']} is not a length`)
  const out = resolve(o.out), work = join(out, 'work'), gates = join(out, 'gates')
  const reduce = o.reduce ?? 'fast'
  const choices = routeNodes(list, route).find((n) => n.name === 'reduce')?.choices ?? {}
  if (!(reduce in choices)) throw new Error(`--reduce ${reduce} is none of ${Object.keys(choices).join(', ')}`)
  const GENERIC_OUT = new Set(['out', 'output', 'dist', 'build', 'car', 'work'])
  const toSlug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[_-]+|[_-]+$/g, '').slice(0, 64)
  let wheelId
  if (o['wheel-id']) {
    wheelId = assertValidWheelId(toSlug(o['wheel-id']))
  } else if (process.env.VW_WHEEL_ID) {
    const envSlug = toSlug(process.env.VW_WHEEL_ID)
    wheelId = isValidWheelId(envSlug) ? envSlug : `wheel_${createHash('sha256').update(out).digest('hex').slice(0, 8)}`
  } else {
    const baseSlug = toSlug(basename(out))
    const parentSlug = toSlug(basename(dirname(out)))
    const candidate = !GENERIC_OUT.has(baseSlug) && isValidWheelId(baseSlug)
      ? baseSlug
      : (!GENERIC_OUT.has(parentSlug) && isValidWheelId(parentSlug)
        ? parentSlug
        : `wheel_${createHash('sha256').update(out).digest('hex').slice(0, 8)}`)
    wheelId = candidate
  }
  const vals = { out, work, gates, here: HERE, lengthMm, reduce, route, wheelId }
  for (const k of ['body', 'glass', 'views', 'baseline', 'sheet-with-glass', 'sheet-no-glass', 'sheet-mesh-views', 'key-views', 'key-mesh-views', 'ref-views']) {
    if (!o[k]) continue
    const p = resolve(o[k])
    if (!existsSync(p)) throw new Error(`--${k} ${p} does not exist`)
    vals[camel(k)] = p
  }
  if (o.render && o.render !== 'cycles') {
    if (route !== 'uncut') throw new Error('packed and scene renderers require the uncut route')
    vals.game = true
    vals.scene = o.render === 'scene'
  }
  if (route === 'uncut') vals.keyMeshViews ??= vals.views   // the views the body was made from are the views --views names
  // #1373: the factory hands the job's brand over in VW_BADGE; only the uncut route has the badge node, so another route skips it.
  const artwork = badgeFiles(o.badge ?? (route === 'uncut' ? process.env.VW_BADGE : '') ?? '')
  if (artwork.badge && route !== 'uncut') throw new Error('--badge is for the uncut route')
  Object.assign(vals, artwork)
  if (o['badge-place']) {
    const p = resolve(o['badge-place'])
    if (!existsSync(p)) throw new Error(`--badge-place ${p} does not exist`)
    vals.badgePlace = p
  }
  if (o['rear-hardware']) {
    if (route !== 'uncut') throw new Error('--rear-hardware is for the uncut route')
    vals.rearHardware = true
  }
  if (o['recessed-optics']) {
    if (route !== 'uncut') throw new Error('--recessed-optics is for the uncut route')
    vals.recessedOptics = true
  }
  if (o.delight) {
    if (route !== 'uncut') throw new Error('--delight is for the uncut route')
    vals.delight = true
  }
  if (o['sam-snap']) {
    vals.samSnap = true
  }
  const tools = {
    python: o.python ?? process.env.VW_ASSEMBLE_PYTHON ?? join(homedir(), '.village/engine/assemble/venv/bin/python'),
    blender: o.blender ?? process.env.VW_BLENDER ?? 'blender',
  }
  for (const d of [work, gates, join(work, 'logs')]) mkdirSync(d, { recursive: true })

  // Keep the command's inputs for inspection. Per-node keys below avoid rerunning unrelated branches.
  const argsPath = join(work, 'args.json')
  const argsText = JSON.stringify({ ...vals, here: undefined, tools }, null, 1) + '\n'
  if (!existsSync(argsPath) || readFileSync(argsPath, 'utf8') !== argsText) writeFileSync(argsPath, argsText)

  const nodes = routeNodes(list, route)
  const names = nodes.map((n) => n.name)
  const pick = (n) => { if (!names.includes(n)) throw new Error(`no node ${n}; nodes: ${names.join(', ')}`); return names.indexOf(n) }
  const only = o.only ? new Set(o.only.split(',').map((n) => names[pick(n)])) : null
  const from = o.from ? pick(o.from) : 0, to = o.to ? pick(o.to) : names.length - 1

  const timesPath = join(out, 'times.json')
  const times = existsSync(timesPath) ? JSON.parse(readFileSync(timesPath, 'utf8')) : {}
  // BLAS otherwise launches one thread per logical CPU for each tiny dot product.
  const env = { ...process.env, CAR_MM: String(lengthMm), VW_NODE: process.execPath, VW_BLENDER: tools.blender, OPENBLAS_NUM_THREADS: '1', MKL_NUM_THREADS: '1' }
  const t0 = Date.now()
  const tasks = nodes.flatMap((node, i) => {
    if (i < from || i > to || (only && !only.has(node.name)) || (node.name === 'render' && vals.game)) return []
    const r = resolveNode(node, vals, tools)
    return r ? [r] : []
  })
  const selected = new Set(tasks.map((r) => r.name))
  const budgets = new Map(nodes.map((node) => [node.name, node.budgetS]))
  const abort = new AbortController()
  const stop = () => abort.abort(new Error('assembly interrupted'))
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  const canShare = jobs > 1 && route === 'uncut' && process.platform !== 'win32' && selected.has('pack')
  const normals = canShare && reduce === 'fast' && tasks.find(r => r.name === 'normals')
  const mask = canShare && jobs >= 3 && tasks.find(r => r.name === 'lampmask')
  // The consumer must never be scheduled before its shared producer, even
  // for a partial run where the colour layout happens to be fresh.
  const after = new Map()
  if (mask && selected.has('wells')) after.set(mask, tasks.find(r => r.name === 'wells'))
  const shared = new Map()
  let ran = 0, skipped = 0
  try {
    await schedule(tasks, jobs, async (r, signal) => {
      const key = createHash('sha256').update(JSON.stringify({ r, lengthMm, node: process.execPath })).digest('hex')
      const prev = times[r.name], budget = budgets.get(r.name)
      const why = shared.has(r) ? 'shared source' : o.force ? 'forced' : prev?.key !== key ? 'new or changed step'
        : budget && prev.ms > budget * 1000 ? 'previous run over budget' : staleBecause(r)
      if (!why) { skipped++; console.log('  ' + r.name.padEnd(12) + ' fresh'); return }
      delete times[r.name]
      if (normals && r.name === 'reduce') delete times.normals
      if (mask && r.name === 'wells') delete times.lampmask
      writeJson(timesPath, times)
      if (r.name === 'manifest') writeJson(join(work, 'stages.json'), Object.fromEntries(Object.entries(times).map(([k, v]) => [k + '_ms', v.ms])))
      const start = Date.now()
      let ms
      if (normals && r.name === 'reduce') {
        const task = jointStage(r, normals, ['--join-normals', normals.outputs[0]], work, env, signal)
        shared.set(normals, task)
        await task.ready
      } else if (mask && r.name === 'wells') {
        const args = ['--register', ...mask.cmd.slice(mask.cmd.indexOf(mask.program) + 1)]
        const task = jointStage(r, mask, args, work, env, signal, true)
        shared.set(mask, task)
        await task.ready
      } else if (shared.has(r)) {
        const task = shared.get(r)
        task.resume?.()
        await task.done
        if (r === normals) {
          // Baking began as soon as the vertex frames were available.
          ms = Math.round(1000 * JSON.parse(readFileSync(r.outputs[1], 'utf8')).seconds)
          if (!Number.isFinite(ms) || ms < 0) throw new Error('Missing normal bake timing')
        }
      } else await runStage(r, work, env, signal)
      ms ??= Date.now() - start
      times[r.name] = { ms, at: new Date().toISOString(), key }
      writeJson(timesPath, times)
      ran++
      console.log('  ' + r.name.padEnd(12) + ' ' + String(ms).padStart(7) + ' ms   (' + why + ')')
    }, abort.signal, after)
  } finally {
    await Promise.allSettled([...shared.values()].map(t => t.done))
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
  }
  const total = tasks.reduce((a, r) => a + times[r.name].ms, 0)
  const over = budgetFaults(list, route, times, selected)
  if (over.length) throw new Error(`over budget (the car is built; the stage is too slow):\n  ${over.join('\n  ')}`)
  console.log(`ran ${ran}, skipped ${skipped} in ${Date.now() - t0} ms; selected stage times sum to ${total} ms (${timesPath})`)
  console.log(`car: ${join(out, 'car.glb')}  manifest: ${join(out, 'car.json')}  gates: ${join(out, 'gate.json')}, ${join(out, 'wheelgate.json')}, ${gates}/`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main() } catch (e) { console.error(e.message); process.exit(1) }
}
