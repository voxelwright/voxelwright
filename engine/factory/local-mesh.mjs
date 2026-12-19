// Local zero-nvdiffrast Pixal3D mesh provider for Car Factory (#1970).
// Turns 4 cut wheel-less studio views ({cut.views}) into a canonical, textured, manifold raw.glb
// ready for fair.mjs --continuous -> engine/sf/assemble, with zero paid fal calls or fallback:
//   1. Prepare 4 uniform RGBA views + transforms.json (CPU, assembler Python)
//   2. Exclusive GPU inference + closed shell extraction via `node engine/heavy.mjs submit ml --vram <mb> --exclusive`
//   3. Topology repair (CPU, assembler Python: repair_geom.py)
//   4. Canonical +X/+Y/+Z frame, inner-shell strip & 4-view PNG projection (CPU, canonical_import.py)
//   5. Targeted Blender 4.2 manifold hole sealing (CPU, blender_clean.py -t <threads>)
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sniff } from './store.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export const LOCAL_MESH_MODELS = Object.freeze(['pixal3d-geom'])
export const LOCAL_MESH_DEFAULTS = Object.freeze({
  resolution: 1536,
  fovDeg: 20,
  seed: 42,
  maxTokens: 49152,
  sparseProjection: true,
  lowVram: true,
  stripInnerShell: 'auto',
  blenderClean: true,
  symmetrize: true,
  blenderThreads: 4,
  vramMb: 20000,
  minFreeVramMb: 20500,
  minAvailRamMb: 12288,
  maxMemPsiAvg10: 25,
  targetFaces: 1_000_000,
  minOuterFaces: 600_000,
})

/** Repo files whose contents invalidate a cached local mesh step when edited. */
export const LOCAL_MESH_DEPS = Object.freeze([
  'engine/factory/local-mesh.mjs',
  'engine/factory/programs/pixal_prepare_views.py',
  'engine/factory/programs/pixal_gpu_job.py',
  'engine/factory/programs/pixal_geom.py',
  'engine/factory/programs/pixal_shell.py',
  'engine/factory/programs/repair_geom.py',
  'engine/sf/assemble/canonical_import.py',
  'engine/sf/assemble/blender_clean.py',
])

export const PIXAL3D_LICENCE_CHAIN = Object.freeze([
  { component: 'Pixal3D', licence: 'MIT', note: 'geometry-only checkpoints; texture model never loaded' },
  { component: 'DINOv3 ViT-L/16', licence: 'Meta DINOv3 License (gated)', note: 'encoder run on every generation' },
  { component: 'NAF upsampler', licence: 'Apache-2.0' },
  { component: 'cumesh, flex_gemm, utils3d', licence: 'MIT' },
  { component: 'o_voxel', licence: 'MIT (TRELLIS.2 source; wheel has no licence file)', note: 'o_voxel.postprocess stubbed; only o_voxel.convert loaded' },
  { component: 'torch, flash-attn', licence: 'BSD-3-Clause' },
  { component: 'nvdiffrast', licence: 'absent (forbidden and asserted uninstalled)' },
])

const VIEW_NAMES = ['front', 'left', 'rear', 'right']
const HEAVY_STILL_GOING = 124
const STRIP_MODES = ['auto', 'off', 'force']

/** Validates and normalizes params for a local mesh step. Throws an actionable message on bad values. */
export function normalizeLocalMeshParams(raw = {}) {
  if (raw !== null && raw !== undefined && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new Error('local mesh params must be a JSON object')
  }
  const p = { ...LOCAL_MESH_DEFAULTS, ...(raw ?? {}) }
  if (raw?.blenderClean === false && raw?.symmetrize === undefined) {
    p.symmetrize = false
  }
  if (!Number.isInteger(p.resolution) || p.resolution < 512 || p.resolution > 2048 || p.resolution % 128 !== 0) {
    throw new Error(`local mesh resolution must be a multiple of 128 between 512 and 2048 (got ${p.resolution})`)
  }
  if (typeof p.fovDeg !== 'number' || !Number.isFinite(p.fovDeg) || p.fovDeg < 1 || p.fovDeg > 120) {
    throw new Error(`local mesh fovDeg must be a finite number between 1 and 120 (got ${p.fovDeg})`)
  }
  if (!Number.isInteger(p.seed) || p.seed < 0) {
    throw new Error(`local mesh seed must be a non-negative integer (got ${p.seed})`)
  }
  if (!Number.isInteger(p.maxTokens) || p.maxTokens < 1024) {
    throw new Error(`local mesh maxTokens must be an integer >= 1024 (got ${p.maxTokens})`)
  }
  if (typeof p.sparseProjection !== 'boolean') {
    throw new Error(`local mesh sparseProjection must be a boolean (got ${p.sparseProjection})`)
  }
  if (typeof p.lowVram !== 'boolean') {
    throw new Error(`local mesh lowVram must be a boolean (got ${p.lowVram})`)
  }
  if (!STRIP_MODES.includes(p.stripInnerShell)) {
    throw new Error(`local mesh stripInnerShell must be one of ${STRIP_MODES.join(', ')} (got ${p.stripInnerShell})`)
  }
  if (typeof p.blenderClean !== 'boolean') {
    throw new Error(`local mesh blenderClean must be a boolean (got ${p.blenderClean})`)
  }
  if (typeof p.symmetrize !== 'boolean') {
    throw new Error(`local mesh symmetrize must be a boolean (got ${p.symmetrize})`)
  }
  if (p.symmetrize && !p.blenderClean) {
    throw new Error('local mesh symmetrize requires blenderClean: true')
  }
  if (!Number.isInteger(p.blenderThreads) || p.blenderThreads < 1 || p.blenderThreads > 64) {
    throw new Error(`local mesh blenderThreads must be an integer between 1 and 64 (got ${p.blenderThreads})`)
  }
  if (!Number.isInteger(p.vramMb) || p.vramMb < 4096) {
    throw new Error(`local mesh vramMb must be an integer >= 4096 (got ${p.vramMb})`)
  }
  if (!Number.isInteger(p.minFreeVramMb) || p.minFreeVramMb < 0) {
    throw new Error(`local mesh minFreeVramMb must be a non-negative integer (got ${p.minFreeVramMb})`)
  }
  if (p.minFreeVramMb > 0 && p.minFreeVramMb < p.vramMb) {
    throw new Error(`local mesh minFreeVramMb (${p.minFreeVramMb}) must be >= vramMb (${p.vramMb}) so first-admission heavy.mjs jobs cannot enter under VRAM budget`)
  }
  if (!Number.isInteger(p.minAvailRamMb) || p.minAvailRamMb < 0) {
    throw new Error(`local mesh minAvailRamMb must be a non-negative integer (got ${p.minAvailRamMb})`)
  }
  if (typeof p.maxMemPsiAvg10 !== 'number' || !Number.isFinite(p.maxMemPsiAvg10) || p.maxMemPsiAvg10 <= 0 || p.maxMemPsiAvg10 > 100) {
    throw new Error(`local mesh maxMemPsiAvg10 must be a number in (0, 100] (got ${p.maxMemPsiAvg10})`)
  }
  if (!Number.isInteger(p.targetFaces) || p.targetFaces < 1000) {
    throw new Error(`local mesh targetFaces must be an integer >= 1000 (got ${p.targetFaces})`)
  }
  if (!Number.isInteger(p.minOuterFaces) || p.minOuterFaces < 0) {
    throw new Error(`local mesh minOuterFaces must be a non-negative integer (got ${p.minOuterFaces})`)
  }
  return p
}

/** Resolves all local mesh executables, weight caches, and repo script paths from config + env + defaults. */
export function resolveLocalMeshPaths(config = {}, env = process.env, repo = REPO) {
  const localGenRoot = join(homedir(), '.village/engine/local-gen')
  const pixalRoot = config.localMeshRoot ?? env.VW_LOCAL_MESH_ROOT ?? join(localGenRoot, 'pixal')
  return {
    pixalRoot,
    localMeshPython: config.localMeshPython ?? env.VW_LOCAL_MESH_PYTHON ?? join(pixalRoot, 'venv-clean/bin/python'),
    localMeshModel: config.localMeshModel ?? env.VW_LOCAL_MESH_MODEL ?? join(pixalRoot, 'model'),
    pixalDir: config.localMeshPixalDir ?? env.PIXAL3D_DIR ?? join(pixalRoot, 'Pixal3D'),
    nafDir: config.localMeshNafDir ?? env.PIXAL3D_NAF_DIR ?? join(pixalRoot, 'NAF'),
    localGenHome: config.localMeshHome ?? env.VW_LOCAL_MESH_HOME ?? join(localGenRoot, 'home'),
    assemblePython: config.python ?? env.VW_ASSEMBLE_PYTHON ?? join(homedir(), '.village/engine/assemble/venv/bin/python'),
    blender: config.blender ?? env.VW_BLENDER ?? null,
    systemPython: config.systemPython ?? env.VW_SYSTEM_PYTHON ?? '/usr/bin/python3',
    heavyScript: join(repo, 'engine/heavy.mjs'),
    prepareViewsScript: join(repo, 'engine/factory/programs/pixal_prepare_views.py'),
    gpuJobScript: join(repo, 'engine/factory/programs/pixal_gpu_job.py'),
    geomScript: join(repo, 'engine/factory/programs/pixal_geom.py'),
    shellScript: join(repo, 'engine/factory/programs/pixal_shell.py'),
    repairScript: join(repo, 'engine/factory/programs/repair_geom.py'),
    canonicalImportScript: join(repo, 'engine/sf/assemble/canonical_import.py'),
    blenderCleanScript: join(repo, 'engine/sf/assemble/blender_clean.py'),
  }
}

/** Checks every local Pixal3D and adapter prerequisite without invoking any GPU or paid service. */
export function checkLocalMeshPrereqs({ config = {}, env = process.env, repo = REPO, params = {}, viewsDir = null, exists = existsSync } = {}) {
  const p = normalizeLocalMeshParams(params)
  const resolved = resolveLocalMeshPaths(config, env, repo)
  const missing = []
  const need = (name, path, hint) => {
    if (!path || !exists(path)) missing.push({ name, path: path ?? '(unset)', hint })
  }
  need('Pixal3D zero-nvdiffrast venv python', resolved.localMeshPython, 'set VW_LOCAL_MESH_PYTHON or localMeshPython in factory config.json')
  need('Pixal3D model directory', resolved.localMeshModel, 'set VW_LOCAL_MESH_MODEL or localMeshModel in factory config.json')
  if (resolved.localMeshModel && exists(resolved.localMeshModel)) {
    const pipelineJson = join(resolved.localMeshModel, 'pipeline_mv.json')
    need('Pixal3D pipeline_mv.json', pipelineJson, 'download patched Pixal3D weights into VW_LOCAL_MESH_MODEL')
    if (exists(pipelineJson)) {
      try {
        const doc = JSON.parse(readFileSync(pipelineJson, 'utf8'))
        if (doc?.args?.rembg_model != null) {
          missing.push({
            name: 'patched pipeline_mv.json (rembg_model must be null)',
            path: pipelineJson,
            hint: 'use the patched local-gen/pixal/model/pipeline_mv.json with args.rembg_model: null (no non-commercial rembg model)',
          })
        }
      } catch {
        missing.push({
          name: 'valid JSON in pipeline_mv.json',
          path: pipelineJson,
          hint: 'restore patched local-gen/pixal/model/pipeline_mv.json',
        })
      }
    }
  }
  need('Pixal3D source directory', resolved.pixalDir, 'set PIXAL3D_DIR or localMeshPixalDir')
  if (resolved.pixalDir && exists(resolved.pixalDir)) {
    need('Pixal3D inference_mv.py', join(resolved.pixalDir, 'inference_mv.py'), 'restore Pixal3D checkout at PIXAL3D_DIR')
  }
  need('Pixal3D NAF upsampler directory', resolved.nafDir, 'set PIXAL3D_NAF_DIR or localMeshNafDir')
  need('assembler Python venv', resolved.assemblePython, 'set VW_ASSEMBLE_PYTHON or --python')
  if (p.blenderClean) {
    need('Blender 4.2 executable', resolved.blender, 'install Blender 4.2 LTS or set VW_BLENDER / --blender')
  }
  need('system python3', resolved.systemPython, 'install /usr/bin/python3 or set VW_SYSTEM_PYTHON')
  for (const [label, path] of [
    ['engine/heavy.mjs', resolved.heavyScript],
    ['pixal_prepare_views.py', resolved.prepareViewsScript],
    ['pixal_gpu_job.py', resolved.gpuJobScript],
    ['pixal_geom.py', resolved.geomScript],
    ['pixal_shell.py', resolved.shellScript],
    ['repair_geom.py', resolved.repairScript],
    ['canonical_import.py', resolved.canonicalImportScript],
    ...(p.blenderClean ? [['blender_clean.py', resolved.blenderCleanScript]] : []),
  ]) {
    need(label, path, 'check repository checkout integrity')
  }
  if (viewsDir) {
    for (const v of VIEW_NAMES) {
      need(`cut view ${v}.png`, join(viewsDir, `${v}.png`), 'rerun the cut step so front, left, rear and right views exist')
    }
  }
  return { ok: missing.length === 0, missing, resolved }
}

/** Probes live host RAM (/proc/meminfo, cgroup v2 memory headroom, /proc/pressure/memory PSI) and nvidia-smi VRAM. */
export function probeLiveResources({
  readText = (p) => readFileSync(p, 'utf8'),
  queryVram = () => {
    const r = spawnSync('nvidia-smi', ['--query-gpu=memory.free,memory.total,memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 3000 })
    if (r.status !== 0 || !r.stdout) return null
    const parts = r.stdout.trim().split('\n')[0]?.split(',').map((s) => Number(s.trim()))
    if (!parts || parts.length < 3 || !parts.every(Number.isFinite)) return null
    return { freeMiB: parts[0], totalMiB: parts[1], usedMiB: parts[2] }
  },
} = {}) {
  let memAvailableMiB = null
  let swapFreeMiB = null
  try {
    const meminfo = readText('/proc/meminfo')
    const avail = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo)
    if (avail) memAvailableMiB = Math.floor(Number(avail[1]) / 1024)
    const swap = /^SwapFree:\s+(\d+)\s+kB/m.exec(meminfo)
    if (swap) swapFreeMiB = Math.floor(Number(swap[1]) / 1024)
  } catch { /* non-Linux or unavailable */ }

  let cgroupHeadroomMiB = null
  let cgroupCurrentMiB = null
  let cgroupInactiveFileMiB = null
  let cgroupLimitMiB = null
  try {
    const cgLine = readText('/proc/self/cgroup').trim().split('\n')[0] ?? ''
    const rel = cgLine.split('::').at(-1) ?? ''
    if (rel) {
      const base = rel.includes('/app-t3code-agents.slice')
        ? `/sys/fs/cgroup${rel.split('/app-t3code-agents.slice')[0]}/app-t3code-agents.slice`
        : `/sys/fs/cgroup${rel}`
      const curRaw = readText(`${base}/memory.current`).trim()
      if (/^\d+$/.test(curRaw)) {
        const cur = Number(curRaw)
        cgroupCurrentMiB = Math.floor(cur / (1024 * 1024))
        let inactiveFile = 0
        try {
          const statText = readText(`${base}/memory.stat`)
          const m = /^inactive_file\s+(\d+)/m.exec(statText)
          if (m) {
            inactiveFile = Number(m[1])
            cgroupInactiveFileMiB = Math.floor(inactiveFile / (1024 * 1024))
          }
        } catch { /* memory.stat optional */ }
        const effectiveCur = Math.max(0, cur - inactiveFile)
        const limits = []
        for (const f of ['memory.high', 'memory.max']) {
          try {
            const v = readText(`${base}/${f}`).trim()
            if (/^\d+$/.test(v)) limits.push(Number(v))
          } catch { /* optional */ }
        }
        if (limits.length) {
          const lim = Math.min(...limits)
          cgroupLimitMiB = Math.floor(lim / (1024 * 1024))
          cgroupHeadroomMiB = Math.max(0, Math.floor((lim - effectiveCur) / (1024 * 1024)))
        }
      }
    }
  } catch { /* cgroup v2 unavailable */ }

  let psiSomeAvg10 = null
  let psiLine = null
  try {
    psiLine = readText('/proc/pressure/memory').split('\n')[0]?.trim() ?? null
    const m = /avg10=([\d.]+)/.exec(psiLine ?? '')
    if (m && Number.isFinite(Number(m[1]))) psiSomeAvg10 = Number(m[1])
  } catch { /* PSI unavailable */ }

  let vram = null
  try { vram = queryVram() } catch { vram = null }

  return {
    memAvailableMiB,
    swapFreeMiB,
    cgroupCurrentMiB,
    cgroupInactiveFileMiB,
    cgroupLimitMiB,
    cgroupHeadroomMiB,
    psiSomeAvg10,
    psiLine,
    vramFreeMiB: vram?.freeMiB ?? null,
    vramTotalMiB: vram?.totalMiB ?? null,
    vramUsedMiB: vram?.usedMiB ?? null,
  }
}

/**
 * Verifies live host RAM (MemAvailable + cgroup headroom + memory PSI) AND actual nvidia-smi free VRAM
 * before submitting an exclusive ML job to engine/heavy.mjs (since heavy.mjs first-admission can skip its VRAM check).
 */
export function checkLiveResourceHeadroom({ params = {}, probe = probeLiveResources } = {}) {
  const p = normalizeLocalMeshParams(params)
  const snapshot = probe()
  const problems = []

  if (p.minFreeVramMb > 0) {
    if (snapshot.vramFreeMiB === null || !Number.isFinite(snapshot.vramFreeMiB)) {
      problems.push(`could not read free GPU VRAM via nvidia-smi (need at least ${p.minFreeVramMb} MiB free)`)
    } else if (snapshot.vramFreeMiB < p.minFreeVramMb) {
      problems.push(`only ${snapshot.vramFreeMiB} MiB GPU VRAM free (need >= ${p.minFreeVramMb} MiB)`)
    }
  }

  if (p.minAvailRamMb > 0) {
    if (snapshot.memAvailableMiB === null || !Number.isFinite(snapshot.memAvailableMiB)) {
      problems.push(`could not read host MemAvailable from /proc/meminfo (need >= ${p.minAvailRamMb} MiB available)`)
    } else if (snapshot.memAvailableMiB < p.minAvailRamMb) {
      problems.push(`only ${snapshot.memAvailableMiB} MiB host RAM available in /proc/meminfo (need >= ${p.minAvailRamMb} MiB)`)
    }
    if (snapshot.cgroupHeadroomMiB !== null && snapshot.cgroupHeadroomMiB < p.minAvailRamMb) {
      problems.push(`only ${snapshot.cgroupHeadroomMiB} MiB cgroup memory headroom remaining (current ${snapshot.cgroupCurrentMiB} / limit ${snapshot.cgroupLimitMiB} MiB; need >= ${p.minAvailRamMb} MiB)`)
    }
  }

  if (snapshot.psiSomeAvg10 !== null && snapshot.psiSomeAvg10 > p.maxMemPsiAvg10) {
    problems.push(`host memory pressure PSI some avg10=${snapshot.psiSomeAvg10}% exceeds ${p.maxMemPsiAvg10}% (${snapshot.psiLine ?? ''})`)
  }

  return { ok: problems.length === 0, problems, snapshot }
}

/** Validates that a GLB buffer meets the Car Factory raw.glb canonical contract (GLB v2, single mesh, POSITION+NORMAL+TEXCOORD_0, PNG texture, no WebP). */
export function validateCanonicalGlb(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buf.length < 28 || sniff(buf) !== 'glb') {
    throw new Error('local mesh output is not a valid GLB file')
  }
  const version = buf.readUInt32LE(4)
  const totalLen = buf.readUInt32LE(8)
  if (version !== 2 || totalLen !== buf.length) {
    throw new Error(`local mesh GLB header mismatch (version=${version}, declared=${totalLen}, actual=${buf.length})`)
  }
  let off = 12
  let gltf = null
  let hasBin = false
  while (off + 8 <= buf.length) {
    const chunkLen = buf.readUInt32LE(off)
    const chunkType = buf.readUInt32LE(off + 4)
    if (off + 8 + chunkLen > buf.length) {
      throw new Error(`local mesh GLB has truncated chunk at offset ${off}`)
    }
    if (chunkType === 0x4E4F534A) {
      try { gltf = JSON.parse(buf.subarray(off + 8, off + 8 + chunkLen).toString('utf8')) } catch {
        throw new Error('local mesh GLB JSON chunk is malformed')
      }
    } else if (chunkType === 0x004E4942) {
      hasBin = chunkLen > 0
    }
    off += 8 + chunkLen
  }
  if (!gltf || !hasBin) throw new Error('local mesh GLB is missing its JSON or BIN chunk')
  const exts = [...(gltf.extensionsUsed ?? []), ...(gltf.extensionsRequired ?? [])]
  if (exts.includes('EXT_texture_webp')) {
    throw new Error('local mesh GLB uses EXT_texture_webp; canonical raw.glb must embed PNG base colour')
  }
  const prim = gltf.meshes?.[0]?.primitives?.[0]
  const attrs = prim?.attributes ?? {}
  if (attrs.POSITION === undefined || attrs.NORMAL === undefined || attrs.TEXCOORD_0 === undefined || prim?.indices === undefined) {
    throw new Error('local mesh GLB is missing required POSITION, NORMAL, TEXCOORD_0 or indices attributes')
  }
  const posAcc = gltf.accessors?.[attrs.POSITION]
  const idxAcc = gltf.accessors?.[prim.indices]
  if (!posAcc?.count || !idxAcc?.count || idxAcc.count % 3 !== 0) {
    throw new Error('local mesh GLB has empty or invalid vertex/index accessors')
  }
  const images = gltf.images ?? []
  if (!images.length || images.some((im) => im.mimeType !== 'image/png')) {
    throw new Error('local mesh GLB must embed an image/png base-colour texture')
  }
  return {
    vertices: posAcc.count,
    triangles: Math.floor(idxAcc.count / 3),
    mimeType: images[0].mimeType,
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  }
}

function defaultExecCmd(cmd, args, { cwd, env, signal, track, logPath, timeoutMs = 60 * 60_000 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const line = `$ ${[cmd, ...args].map((c) => (/\s/.test(c) ? JSON.stringify(c) : c)).join(' ')}\n`
    if (logPath) appendFileSync(logPath, line)
    const detached = process.platform !== 'win32'
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached })
    if (track) track.child = child
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let force = null
    const killGroup = (sig = 'SIGTERM') => {
      if (detached && child.pid) {
        try { process.kill(-child.pid, sig); return } catch {}
      }
      try { child.kill(sig) } catch {}
    }
    const onAbort = () => {
      if (force) return
      killGroup('SIGTERM')
      force = setTimeout(() => killGroup('SIGKILL'), 3000)
    }
    const cleanup = () => {
      clearTimeout(limit)
      clearTimeout(force)
      signal?.removeEventListener('abort', onAbort)
      if (track && track.child === child) track.child = null
    }
    const limit = setTimeout(() => { timedOut = true; onAbort() }, timeoutMs)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.setEncoding('utf8').on('data', (d) => {
      stdout += d
      if (logPath) appendFileSync(logPath, d)
    })
    child.stderr.setEncoding('utf8').on('data', (d) => {
      stderr += d
      if (logPath) appendFileSync(logPath, d)
    })
    child.on('error', (e) => { cleanup(); rejectRun(e) })
    child.once('close', (code, sig) => {
      cleanup()
      if (timedOut) rejectRun(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 60_000)} min`))
      else resolveRun({ code: code ?? (sig ? 143 : 1), signal: sig ?? null, stdout, stderr })
    })
  })
}

const readJsonOrThrow = (path, label) => {
  if (!existsSync(path)) throw new Error(`local mesh missing ${label} at ${path}`)
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch (e) {
    throw new Error(`local mesh could not parse ${label} (${path}): ${e.message}`)
  }
}

const tailLines = (text, n = 8) => String(text ?? '').trim().split('\n').filter(Boolean).slice(-n).join('\n')

/** Runs the full local zero-nvdiffrast Pixal3D -> canonical raw.glb pipeline with zero paid fal fallback. */
export async function runLocalMesh({
  model = 'pixal3d-geom',
  params = {},
  viewsDir,
  keyViewsDir = null,
  outDir,
  outFile = 'raw.glb',
  config = {},
  env = process.env,
  repo = REPO,
  signal,
  track = {},
  label = 'factory-mesh',
  timeoutMin = 45,
  onProgress = () => {},
  execCmd = defaultExecCmd,
  checkPrereqs = checkLocalMeshPrereqs,
  probeResources = probeLiveResources,
}) {
  if (!LOCAL_MESH_MODELS.includes(model)) {
    throw new Error(`local mesh provider does not support model ${model} (expected ${LOCAL_MESH_MODELS.join(', ')})`)
  }
  const p = normalizeLocalMeshParams(params)
  const pre = checkPrereqs({ config, env, repo, params: p, viewsDir })
  if (!pre.ok) {
    const details = pre.missing.map((m) => `${m.name} (${m.path}; ${m.hint})`).join('; ')
    throw new Error(
      `Local mesh provider (${model}) cannot run — missing prerequisites: ${details}. ` +
      'No paid fallback will be attempted; fix the local installation or drop in a mesh via factory_step_import.',
    )
  }
  const headroom = checkLiveResourceHeadroom({ params: p, probe: probeResources })
  if (!headroom.ok) {
    const err = new Error(
      `Local mesh provider (${model}) deferred — insufficient live host RAM/VRAM headroom: ${headroom.problems.join('; ')}. ` +
      'Wait for active GPU/RAM jobs to finish (check `node engine/heavy.mjs status` and `free -m`) and retry this step; ' +
      'no paid fallback will be attempted.',
    )
    err.retryable = true
    err.preflight = headroom.snapshot
    throw err
  }
  const { resolved } = pre
  const tStart = Date.now()
  mkdirSync(outDir, { recursive: true })
  const logPath = join(outDir, 'log.txt')
  writeFileSync(logPath, '')

  const finalPath = join(outDir, outFile)
  const partPath = `${finalPath}.part`
  rmSync(partPath, { force: true })
  rmSync(finalPath, { force: true })

  const pixalViewsDir = join(outDir, 'pixal-views')
  const gpuDir = join(outDir, 'gpu')
  const adapterDir = join(outDir, 'adapter')
  mkdirSync(pixalViewsDir, { recursive: true })
  mkdirSync(gpuDir, { recursive: true })
  mkdirSync(adapterDir, { recursive: true })

  let heavyJobId = null
  const cancelHeavy = async () => {
    if (!heavyJobId) return
    const id = heavyJobId
    heavyJobId = null
    try {
      await execCmd(process.execPath, [resolved.heavyScript, 'cancel', id], { cwd: repo, env, logPath, timeoutMs: 15_000 })
    } catch { /* best-effort cancel of queued/running heavy ticket */ }
  }
  const onAbortCancel = () => { void cancelHeavy() }
  signal?.addEventListener('abort', onAbortCancel, { once: true })

  const runStage = async (name, cmd, args, stageOpts = {}) => {
    if (signal?.aborted) throw new Error('stopped')
    onProgress({ phase: name, ...(heavyJobId ? { heavyJobId } : {}) })
    const t0 = Date.now()
    const res = await execCmd(cmd, args, {
      cwd: stageOpts.cwd ?? outDir,
      env: stageOpts.env ?? env,
      signal,
      track,
      logPath,
      timeoutMs: stageOpts.timeoutMs ?? timeoutMin * 60_000,
    })
    if (signal?.aborted) throw new Error('stopped')
    if (res.code !== 0) {
      const tail = tailLines(res.stderr || res.stdout)
      throw new Error(`local mesh stage "${name}" exited ${res.code}${tail ? `\n${tail}` : ''}`)
    }
    return { ...res, seconds: Math.round((Date.now() - t0) / 10) / 100 }
  }

  try {
    // 1. Prepare 4 uniform RGBA views + transforms.json from {cut.views}
    const prepRes = await runStage('prepare_views', resolved.assemblePython, [
      '-I', '-B', resolved.prepareViewsScript,
      viewsDir, pixalViewsDir,
      '--fov-deg', String(p.fovDeg),
    ])
    const viewsMeta = readJsonOrThrow(join(pixalViewsDir, 'views-meta.json'), 'views-meta.json')

    // 2. Submit exclusive GPU ML job through engine/heavy.mjs (excludes competing GPU jobs;
    //    pixal_gpu_job.py re-checks live VRAM + host RAM/cgroup/PSI immediately before inference after queue wait).
    const specPath = join(gpuDir, 'job-spec.json')
    writeFileSync(specPath, JSON.stringify({
      python: resolved.localMeshPython,
      model: resolved.localMeshModel,
      pixal_dir: resolved.pixalDir,
      naf_dir: resolved.nafDir,
      local_gen_home: resolved.localGenHome,
      views_dir: pixalViewsDir,
      out: gpuDir,
      seed: p.seed,
      resolution: p.resolution,
      max_tokens: p.maxTokens,
      low_vram: p.lowVram,
      sparse_projection: p.sparseProjection,
      min_free_mb: p.minFreeVramMb,
      min_avail_ram_mb: p.minAvailRamMb,
      max_mem_psi_avg10: p.maxMemPsiAvg10,
      target: p.targetFaces,
    }, null, 2) + '\n')

    // Submit without forwarding abort signal so we always capture the ticket id and cancel cleanly if aborted mid-submit.
    if (signal?.aborted) throw new Error('stopped')
    onProgress({ phase: 'heavy_submit' })
    const submitRes = await execCmd(process.execPath, [
      resolved.heavyScript, 'submit', 'ml',
      '--vram', String(p.vramMb),
      '--exclusive',
      '--label', label,
      '--input', pixalViewsDir,
      '--output', gpuDir,
      '--', resolved.systemPython, '-B', resolved.gpuJobScript, specPath,
    ], { cwd: repo, env, track, logPath, timeoutMs: 30_000 })
    if (submitRes.code !== 0) {
      const tail = tailLines(submitRes.stderr || submitRes.stdout)
      throw new Error(`local mesh stage "heavy_submit" exited ${submitRes.code}${tail ? `\n${tail}` : ''}`)
    }

    let ticket
    try {
      const lastLine = submitRes.stdout.trim().split('\n').filter(Boolean).at(-1)
      ticket = JSON.parse(lastLine)
    } catch {
      throw new Error(`heavy.mjs submit returned invalid ticket JSON:\n${tailLines(submitRes.stdout || submitRes.stderr)}`)
    }
    if (!ticket?.id) throw new Error(`heavy.mjs submit returned no ticket id:\n${tailLines(submitRes.stdout)}`)
    heavyJobId = ticket.id
    if (signal?.aborted) {
      await cancelHeavy()
      throw new Error('stopped')
    }
    onProgress({ phase: 'gpu_inference', heavyJobId })

    // Wait on the heavy.mjs ticket in bounded chunks so cancellation stays responsive.
    const deadline = Date.now() + timeoutMin * 60_000
    const tGpu0 = Date.now()
    for (;;) {
      if (signal?.aborted) throw new Error('stopped')
      const remainingSec = Math.max(5, Math.min(300, Math.ceil((deadline - Date.now()) / 1000)))
      const waitRes = await execCmd(process.execPath, [
        resolved.heavyScript, 'wait', heavyJobId, '--max', String(remainingSec),
      ], { cwd: repo, env, signal, track, logPath, timeoutMs: (remainingSec + 30) * 1000 })
      if (signal?.aborted) throw new Error('stopped')
      if (waitRes.code === 0) break
      if (waitRes.code === HEAVY_STILL_GOING) {
        if (Date.now() >= deadline) {
          const timedOutId = heavyJobId
          await cancelHeavy()
          throw new Error(`local mesh GPU job ${timedOutId} timed out after ${timeoutMin} min`)
        }
        continue
      }
      const tail = tailLines(waitRes.stderr || waitRes.stdout)
      throw new Error(`local mesh GPU job ${heavyJobId} exited ${waitRes.code}${tail ? `\n${tail}` : ''}`)
    }
    const gpuWallS = Math.round((Date.now() - tGpu0) / 10) / 100
    const completedHeavyId = heavyJobId
    heavyJobId = null // finished normally; do not cancel

    // Verify GPU reports and strictly enforce zero-nvdiffrast guarantee
    const geomReport = readJsonOrThrow(join(gpuDir, 'run.json'), 'geom run.json')
    const shellReport = readJsonOrThrow(join(gpuDir, 'c-shell.json'), 'c-shell.json')
    const gpuReport = existsSync(join(gpuDir, 'gpu-report.json'))
      ? readJsonOrThrow(join(gpuDir, 'gpu-report.json'), 'gpu-report.json')
      : null
    const forbidden = [
      ...(Array.isArray(geomReport.forbidden_modules) ? geomReport.forbidden_modules : ['unverified']),
      ...(Array.isArray(shellReport.nvdiff_modules) ? shellReport.nvdiff_modules : ['unverified']),
    ]
    if (forbidden.length || geomReport.nvdiffrast_spec !== 'None') {
      throw new Error(
        `local mesh violated zero-nvdiffrast policy (nvdiffrast_spec=${geomReport.nvdiffrast_spec}, forbidden=${JSON.stringify(forbidden)})`,
      )
    }
    const shellGlb = join(gpuDir, 'c-shell.glb')
    if (!existsSync(shellGlb)) throw new Error(`local mesh GPU job ${completedHeavyId} did not write c-shell.glb`)

    // 3. CPU topology repair (repair_geom.py)
    const repairedGlb = join(adapterDir, 'c-repaired.glb')
    const repairReportPath = join(adapterDir, 'repair-report.json')
    const repairRes = await runStage('repair_geom', resolved.assemblePython, [
      '-I', '-B', resolved.repairScript,
      shellGlb, repairedGlb, '--report', repairReportPath,
    ])
    const repairReport = existsSync(repairReportPath) ? readJsonOrThrow(repairReportPath, 'repair-report.json') : null

    // Auto-detect sibling cut/key directory (written alongside cut/views) for surgical tail-lamp de-glaring.
    const siblingKeyDir = join(dirname(viewsDir), 'key')
    const resolvedKeyViewsDir = keyViewsDir ?? (
      VIEW_NAMES.every((v) => existsSync(join(siblingKeyDir, `${v}.png`))) ? siblingKeyDir : null
    )
    const keyViewArgs = resolvedKeyViewsDir ? ['--key-views', resolvedKeyViewsDir] : []
    const minFaceArgs = p.minOuterFaces > 0 ? ['--min-faces', String(p.minOuterFaces)] : []

    // 4. Canonical +X/+Y/+Z frame, inner-shell strip & (when not symmetrizing) 4-view PNG projection
    const doSymmetrize = p.blenderClean && p.symmetrize
    const canonicalGlb = join(adapterDir, 'canonical.glb')
    const canonicalReportPath = join(adapterDir, 'canonical-report.json')
    const canonicalRes = await runStage('canonical_import', resolved.assemblePython, [
      '-I', '-B', resolved.canonicalImportScript,
      repairedGlb, canonicalGlb,
      ...(doSymmetrize ? [] : ['--views', viewsDir, ...keyViewArgs, ...minFaceArgs]),
      '--nose=-z',
      '--strip-inner-shell', p.stripInnerShell,
      '--report', canonicalReportPath,
    ])
    const canonicalReport = readJsonOrThrow(canonicalReportPath, 'canonical-report.json')

    // 5. Targeted Blender 4.2 manifold hole sealing (and optional bilateral symmetrization)
    let blenderRes = null
    let blenderReport = null
    let symRepairRes = null
    let symRepairReport = null
    let projectRes = null
    let projectReport = null
    if (doSymmetrize) {
      const symGlb = join(adapterDir, 'blender-sym.glb')
      const blenderReportPath = join(adapterDir, 'blender-report.json')
      blenderRes = await runStage('blender_clean', resolved.blender, [
        '-b', '-t', String(p.blenderThreads),
        '-P', resolved.blenderCleanScript,
        '--', canonicalGlb, symGlb,
        '--symmetrize',
        '--report', blenderReportPath,
      ])
      blenderReport = existsSync(blenderReportPath) ? readJsonOrThrow(blenderReportPath, 'blender-report.json') : null

      // Heal any centreline non-manifold seam edges created by bisect/mirror back to 0/0 topology.
      const symRepairedGlb = join(adapterDir, 'sym-repaired.glb')
      const symRepairReportPath = join(adapterDir, 'sym-repair-report.json')
      symRepairRes = await runStage('repair_sym', resolved.assemblePython, [
        '-I', '-B', resolved.repairScript,
        symGlb, symRepairedGlb, '--report', symRepairReportPath,
      ])
      symRepairReport = existsSync(symRepairReportPath) ? readJsonOrThrow(symRepairReportPath, 'sym-repair-report.json') : null

      // Project real left/right/front/rear 4-view PNGs onto the final symmetrized 0/0 manifold mesh.
      const projectReportPath = join(adapterDir, 'project-report.json')
      projectRes = await runStage('project_views', resolved.assemblePython, [
        '-I', '-B', resolved.canonicalImportScript,
        symRepairedGlb, partPath,
        '--views', viewsDir,
        ...keyViewArgs,
        ...minFaceArgs,
        '--nose=+x',
        '--up=+y',
        '--strip-inner-shell', 'off',
        '--report', projectReportPath,
      ])
      projectReport = readJsonOrThrow(projectReportPath, 'project-report.json')
    } else if (p.blenderClean) {
      const blenderReportPath = join(adapterDir, 'blender-report.json')
      blenderRes = await runStage('blender_clean', resolved.blender, [
        '-b', '-t', String(p.blenderThreads),
        '-P', resolved.blenderCleanScript,
        '--', canonicalGlb, partPath,
        '--report', blenderReportPath,
      ])
      blenderReport = existsSync(blenderReportPath) ? readJsonOrThrow(blenderReportPath, 'blender-report.json') : null
    } else {
      copyFileSync(canonicalGlb, partPath)
    }

    // 6. Validate raw.glb contract before atomic promotion
    if (!existsSync(partPath)) throw new Error('local mesh adapter did not produce raw.glb.part')
    const rawBytes = readFileSync(partPath)
    const glbInfo = validateCanonicalGlb(rawBytes)
    renameSync(partPath, finalPath)

    const totalS = Math.round((Date.now() - tStart) / 10) / 100
    const finalCanonicalReport = projectReport ?? canonicalReport
    const topo = projectReport?.topology ?? blenderReport?.after ?? canonicalReport?.topology ?? null
    const provenance = {
      provider: 'local',
      model,
      venv: resolved.localMeshPython,
      modelPath: resolved.localMeshModel,
      seed: p.seed,
      fovDeg: p.fovDeg,
      cameraDistance: viewsMeta.camera_distance ?? geomReport.camera_distance ?? null,
      requestedResolution: geomReport.requested_resolution ?? p.resolution,
      actualResolution: geomReport.actual_resolution ?? p.resolution,
      tokens: geomReport.tokens ?? null,
      ssTokens: geomReport.ss_tokens ?? null,
      sparseProjection: p.sparseProjection,
      lowVram: p.lowVram,
      stripInnerShell: p.stripInnerShell,
      blenderClean: p.blenderClean,
      symmetrize: p.symmetrize,
      minOuterFaces: p.minOuterFaces,
      keyViewsDeglared: Boolean(resolvedKeyViewsDir),
      blenderThreads: p.blenderThreads,
      sha256: glbInfo.sha256,
      rawMeshSha256: geomReport.files?.['a-raw.glb'] ?? null,
      latentSha256: geomReport.files?.['shape-latent.npz'] ?? null,
      shellSha256: shellReport.sha256 ?? null,
      zeroNvdiffrast: true,
      forbiddenModules: [],
      heavyJobId: completedHeavyId,
      preflight: headroom.snapshot,
      ramPeakMiB: geomReport.host?.VmHWM ?? null,
      swapMiB: geomReport.host?.VmSwap ?? null,
      vramPeakMiB: gpuReport?.process_peak_MiB ?? geomReport.torch_peak_MiB ?? null,
      cardPeakMiB: gpuReport?.card_peak_MiB ?? null,
      topology: {
        vertices: glbInfo.vertices,
        triangles: glbInfo.triangles,
        boundaryEdges: topo?.boundary_edges ?? null,
        nonmanifoldEdges: topo?.nonmanifold_edges ?? null,
        textureSource: finalCanonicalReport.texture_source ?? null,
      },
      licenceChain: PIXAL3D_LICENCE_CHAIN,
      timings: {
        prepareViewsS: viewsMeta.seconds ?? prepRes.seconds,
        geomS: geomReport.generate_s ?? gpuReport?.geom?.seconds ?? null,
        shellS: shellReport.seconds ?? gpuReport?.shell?.seconds ?? null,
        gpuWallS,
        repairS: repairReport?.seconds ?? repairRes.seconds,
        canonicalImportS: canonicalReport.seconds ?? canonicalRes.seconds,
        blenderCleanS: blenderReport?.seconds ?? blenderRes?.seconds ?? 0,
        symRepairS: symRepairReport?.seconds ?? symRepairRes?.seconds ?? 0,
        projectViewsS: projectReport?.seconds ?? projectRes?.seconds ?? 0,
        totalS,
      },
    }

    const provPath = join(outDir, 'provenance.json')
    const provPart = `${provPath}.part`
    writeFileSync(provPart, JSON.stringify(provenance, null, 2) + '\n')
    renameSync(provPart, provPath)
    return { glbPath: finalPath, sha256: glbInfo.sha256, provenance }
  } catch (err) {
    await cancelHeavy()
    rmSync(partPath, { force: true })
    rmSync(finalPath, { force: true })
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbortCancel)
  }
}
