#!/usr/bin/env node
// Warm Asset Workbench CLI daemon & client (#630):
// Keeps one headless WebGPU Chrome `?stage=workbench` session + Studio Bridge + `serve.mjs` warm
// for sub-second hot-swap, multi-angle shots, false-color shader inspection, Pixel-to-Source picks,
// semantic mask patching, and cached GLB rebakes.
//
// Commands:
//   node sf/workbench.mjs serve [--port 0] [--workbench-dir <dir>] [--viewport 1280,720] [--idle 1800] [--detached] [--state <file>]
//   node sf/workbench.mjs bake <glb> --id <id> [--type vehicle|piece] [--masks <dir>] [--export-masks <dir>] [--no-cache] [--no-provenance] [--target-len <cells>] [--paint <hex>] [--style <style>] [--swap]
//   node sf/workbench.mjs load <fileOrUrl> [--id <id>] [--type vehicle|piece] [--variant <v>] [--provenance <url>]
//   node sf/workbench.mjs shot <out.png> [--preset <name>] [--debug beauty|role|material|atlas|normal|deform] [--hour <h>] [--scenario <name>] [--variant <v>] [--at x,y,z] [--look yaw,pitch] [--fov <deg>]
//   node sf/workbench.mjs pick [u] [v]
//   node sf/workbench.mjs state <action> [jsonParams]
//   node sf/workbench.mjs mask <maskDir> <view> <op> --class <cls> [--rect x,y,w,h] [--circle cx,cy,r] [--points x,y;...] [--start x,y] [--unlocked] [--swap] [--glb <glb> --id <id>]
//   node sf/workbench.mjs batch <spec.json>
//   node sf/workbench.mjs stop [--state <file>]
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const engineRoot = resolve(here, '..')
const DEFAULT_STATE = join(tmpdir(), 'vw-workbench-daemon.json')

const args = process.argv.slice(2)
const flag = (name, fallback = undefined) => {
  const eq = args.find((a) => a.startsWith(`--${name}=`))
  if (eq) return eq.slice(name.length + 3)
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : fallback
}
const hasFlag = (name) => args.includes(`--${name}`)
const statePath = resolve(flag('state', DEFAULT_STATE))

const positionals = []
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a.startsWith('--')) {
    if (!a.includes('=') && args[i + 1] !== undefined && !args[i + 1].startsWith('--') && !['detached', 'swap', 'no-cache', 'no-provenance', 'unlocked', 'help'].includes(a.slice(2))) i++
    continue
  }
  positionals.push(a)
}

const cmd = positionals[0]
if (!cmd || hasFlag('help')) {
  console.log([
    'Usage: node sf/workbench.mjs <command> [args]',
    '  serve [--port 0] [--workbench-dir <dir>] [--viewport 1280,720] [--idle 1800] [--detached]',
    '  bake <glb> --id <id> [--type vehicle|piece] [--masks <dir>] [--export-masks <dir>] [--no-cache] [--swap]',
    '  load <fileOrUrl> [--id <id>] [--type vehicle|piece] [--variant <v>]',
    '  shot <out.png> [--preset <name>] [--debug beauty|role|material|atlas|normal|deform] [--light <preset>] [--rig-yaw <deg>] [--env podium|city] [--hour <h>] [--scenario <name>] [--variant <v>]',
    '  light <preset|json> [--rig-yaw <deg>] [--sun-az <deg>] [--sun-el <deg>] [--gloss <0..1>] [--void <0..1>] [--overcast <0..1>]',
    '  env <podium|city>',
    '  pick [u] [v]',
    '  state <action> [jsonParams]',
    '  mask <maskDir> <view> <op> --class <cls> [--rect x,y,w,h] [--circle cx,cy,r] [--points x,y;...] [--start x,y] [--swap --glb <glb> --id <id>]',
    '  batch <spec.json>',
    '  stop',
  ].join('\n'))
  process.exit(cmd ? 0 : 1)
}

function readDaemonState() {
  if (!existsSync(statePath)) throw new Error(`Workbench daemon not running (missing ${statePath}). Start with: node sf/workbench.mjs serve --detached`)
  const st = JSON.parse(readFileSync(statePath, 'utf8'))
  try { process.kill(st.pid, 0) } catch { throw new Error(`Workbench daemon PID ${st.pid} is not running (${statePath})`) }
  return st
}

async function callJson(url, secret, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(secret ? { 'X-Studio-Secret': secret } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let parsed = null
  try { parsed = JSON.parse(text) } catch { /* non-json */ }
  if (!res.ok || (parsed && parsed.ok === false)) {
    throw new Error(parsed?.error || `HTTP ${res.status} from ${url}: ${text.slice(0, 300)}`)
  }
  return parsed
}

async function invokeTool(st, toolName, toolArgs = {}) {
  const res = await callJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access: toolName.endsWith('_pick') || toolName.endsWith('_status') ? 'observe' : 'act',
    op: 'extensionTool',
    params: { name: toolName, args: toolArgs },
  })
  return res.result
}

async function invokeOp(st, op, params = {}, access = 'observe') {
  const res = await callJson(`${st.studioUrl}/studio/api/game/invoke`, st.secret, {
    sessionId: st.sessionId,
    agentId: 'workbench-cli',
    access,
    op,
    params,
  })
  return res.result
}

function stageLocalAsset(st, fileOrUrl) {
  if (/^https?:\/\//.test(fileOrUrl) || (fileOrUrl.startsWith('/') && !existsSync(fileOrUrl))) {
    return { assetUrl: fileOrUrl, provenanceUrl: undefined }
  }
  const abs = resolve(fileOrUrl)
  if (!existsSync(abs)) throw new Error(`asset file not found: ${abs}`)
  const wbDir = resolve(st.workbenchDir)
  mkdirSync(wbDir, { recursive: true })
  const rel = relative(wbDir, abs)
  let targetRel = rel
  if (rel.startsWith('..') || !rel || rel.startsWith('/')) {
    const file = basename(abs)
    const dst = join(wbDir, file)
    copyFileSync(abs, dst)
    const stemSrc = abs.replace(/\.json$/, '')
    const stemDst = dst.replace(/\.json$/, '')
    for (const ext of ['.prov.json', '.prov.bin']) {
      if (existsSync(stemSrc + ext)) copyFileSync(stemSrc + ext, stemDst + ext)
    }
    targetRel = file
  }
  const urlPath = `/workbench/asset/${targetRel.replace(/\\/g, '/')}?t=${Date.now()}`
  const stem = abs.replace(/\.json$/, '')
  const hasProv = existsSync(`${stem}.prov.json`) && existsSync(`${stem}.prov.bin`)
  return { assetUrl: urlPath, provenanceUrl: hasProv ? `/workbench/asset/${targetRel.replace(/\\/g, '/')}` : undefined }
}

async function cmdServe() {
  if (hasFlag('detached')) {
    const logPath = flag('log', join(tmpdir(), 'vw-workbench-daemon.log'))
    mkdirSync(dirname(statePath), { recursive: true })
    if (existsSync(statePath)) rmSync(statePath, { force: true })
    const outFd = openSync(logPath, 'w')
    const fwd = args.filter((a) => a !== '--detached')
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...fwd], {
      cwd: process.cwd(),
      detached: true,
      stdio: ['ignore', outFd, outFd],
    })
    child.unref()
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      if (existsSync(statePath)) {
        try {
          const st = readDaemonState()
          if (st.sessionId) {
            console.log(JSON.stringify({ ok: true, ...st, logPath }, null, 2))
            return
          }
        } catch { /* waiting */ }
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    throw new Error(`Timed out waiting for detached workbench daemon; check ${logPath}`)
  }

  const port = Number(flag('port', '0'))
  const workbenchDir = resolve(flag('workbench-dir', join(tmpdir(), 'vw-workbench')))
  const idleSec = Math.max(30, Number(flag('idle', '1800')))
  const vpRaw = flag('viewport', '1280,720').split(',').map(Number)
  const viewport = vpRaw.length === 2 && vpRaw.every((n) => n > 0) ? vpRaw : [1280, 720]
  mkdirSync(workbenchDir, { recursive: true })

  const srv = await new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, ['serve.mjs', '--port', String(port), '--workbench', '--workbench-dir', workbenchDir], {
      cwd: engineRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let done = false
    const timer = setTimeout(() => {
      if (!done) { done = true; child.kill('SIGTERM'); rejectStart(new Error(`serve.mjs timed out: ${out.slice(0, 250)}`)) }
    }, 15_000)
    const onData = (chunk) => {
      out += chunk.toString('utf8')
      const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out)
      if (m && !done) {
        done = true
        clearTimeout(timer)
        resolveStart({ url: m[1], process: child })
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code) => {
      if (!done) { done = true; clearTimeout(timer); rejectStart(new Error(`serve.mjs exited ${code}: ${out.slice(0, 300)}`)) }
    })
  })

  const { createStudioBridge } = await import(join(engineRoot, 'studio', 'bridge.mjs'))
  const bridge = await createStudioBridge({
    port: 0,
    gameUrl: srv.url,
    writeRuntimeState: false,
    autoConnectT3: false,
    say: (m) => console.log(`[workbench] ${m}`),
  })

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    try { if (existsSync(statePath)) rmSync(statePath, { force: true }) } catch { /* ignore */ }
    await bridge.close().catch(() => {})
    if (srv.process.exitCode === null) srv.process.kill('SIGTERM')
    setTimeout(() => process.exit(0), 250).unref?.()
  }
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())

  const session = await bridge.hub.spawnHeadless({
    agentId: 'workbench-cli',
    realm: 'workbench',
    url: `${srv.url}/city`,
    device: 'desktop',
    viewport,
    timeoutMs: 60_000,
  })

  const state = {
    version: 1,
    pid: process.pid,
    serverPid: srv.process.pid,
    serverUrl: srv.url,
    studioUrl: bridge.url,
    secret: bridge.secret,
    sessionId: session.sessionId,
    workbenchDir,
    viewport,
    startedAt: new Date().toISOString(),
  }
  mkdirSync(dirname(statePath), { recursive: true })
  writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 })
  console.log(JSON.stringify({ ok: true, ...state }, null, 2))

  const idleTimer = setTimeout(() => {
    console.log(`[workbench] idle limit (${idleSec}s) reached, stopping`)
    void shutdown()
  }, idleSec * 1000)
  idleTimer.unref?.()
}

async function cmdStop() {
  if (!existsSync(statePath)) {
    console.log('workbench daemon not running')
    return
  }
  const st = JSON.parse(readFileSync(statePath, 'utf8'))
  try { process.kill(st.pid, 'SIGTERM') } catch { /* already gone */ }
  const until = Date.now() + 4000
  while (Date.now() < until) {
    try { process.kill(st.pid, 0) } catch { break }
    await new Promise((r) => setTimeout(r, 100))
  }
  rmSync(statePath, { force: true })
  console.log(JSON.stringify({ ok: true, stoppedPid: st.pid }))
}

async function cmdBake(opts = {}) {
  const glb = resolve(opts.glb ?? positionals[1] ?? '')
  const id = String(opts.id ?? flag('id', '')).trim()
  if (!glb || !id) throw new Error('bake requires <glb> --id <id>')
  const maskDir = opts.masks ?? flag('masks')
  const exportMasksDir = opts.exportMasks ?? flag('export-masks')
  const body = {
    glb,
    id,
    ...(opts.type ?? flag('type') ? { type: opts.type ?? flag('type') } : {}),
    ...(maskDir ? { maskDir: resolve(maskDir) } : {}),
    ...(exportMasksDir ? { exportMasksDir: resolve(exportMasksDir) } : {}),
    cache: opts.cache ?? !hasFlag('no-cache'),
    provenance: opts.provenance ?? !hasFlag('no-provenance'),
    ...(opts.targetLen !== undefined || flag('target-len') !== undefined ? { targetLen: Number(opts.targetLen ?? flag('target-len')) } : {}),
    ...(opts.paintHex ?? flag('paint') ? { paintHex: opts.paintHex ?? flag('paint') } : {}),
    ...(opts.style ?? flag('style') ? { style: opts.style ?? flag('style') } : {}),
  }

  let running = null
  try { running = readDaemonState() } catch { /* offline bake fallback */ }
  if (running) {
    const swap = opts.swap ?? hasFlag('swap')
    if (swap) {
      const res = await invokeTool(running, 'game_ext_workbench_bake', body)
      console.log(JSON.stringify(res, null, 2))
      return res
    }
    const res = await callJson(`${running.serverUrl}/workbench/bake`, null, body)
    console.log(JSON.stringify(res, null, 2))
    return res
  }

  const outDir = resolve(opts.outDir ?? flag('out-dir', join(tmpdir(), 'vw-workbench')))
  const { bakeGlbToCar, writeBakedCar, writeProvenance } = await import(join(here, 'bake-mesh.mjs'))
  const baked = bakeGlbToCar({
    glbPath: glb,
    id,
    name: id,
    kind: 'car',
    ...(body.targetLen !== undefined ? { long: body.targetLen } : {}),
    ...(body.style ? { cabin: body.style } : {}),
    ...(body.maskDir ? { maskDir: body.maskDir } : {}),
    ...(body.exportMasksDir ? { exportMasksDir: body.exportMasksDir } : {}),
    cache: body.cache,
    provenance: body.provenance,
  })
  writeBakedCar(outDir, id, baked.record)
  const prov = baked.provenance && body.provenance ? writeProvenance(join(outDir, id), baked.provenance) : null
  const out = { ok: true, id, outDir, jsonPath: join(outDir, `${id}.json`), prov, stats: baked.stats }
  console.log(JSON.stringify(out, null, 2))
  return out
}

async function cmdLoad(opts = {}) {
  const st = readDaemonState()
  const target = opts.file ?? opts.url ?? positionals[1]
  if (!target) throw new Error('load requires <fileOrUrl>')
  const staged = stageLocalAsset(st, target)
  const out = await invokeTool(st, 'game_ext_workbench_load', {
    url: staged.assetUrl,
    ...(opts.provenanceUrl ?? flag('provenance') ?? staged.provenanceUrl ? { provenanceUrl: opts.provenanceUrl ?? flag('provenance') ?? staged.provenanceUrl } : {}),
    ...(opts.type ?? flag('type') ? { type: opts.type ?? flag('type') } : {}),
    ...(opts.id ?? flag('id') ? { id: opts.id ?? flag('id') } : {}),
    ...(opts.variant ?? flag('variant') ? { variant: opts.variant ?? flag('variant') } : {}),
    hotSwap: opts.hotSwap !== false,
  })
  console.log(JSON.stringify(out, null, 2))
  return out
}

async function cmdShot(opts = {}) {
  const st = readDaemonState()
  const outFile = resolve(opts.out ?? positionals[1] ?? '')
  if (!outFile) throw new Error('shot requires <out.png>')
  const t0 = performance.now()
  const variant = opts.variant ?? flag('variant')
  if (variant !== undefined) {
    await invokeOp(st, 'eval', { expression: `engine.workbench.setVariant(${JSON.stringify(variant)})` }, 'act')
  }
  const scenario = opts.scenario ?? flag('scenario')
  if (scenario) await invokeTool(st, 'game_ext_workbench_action', { action: 'stageScenario', params: { scenario } })
  const env = opts.env ?? flag('env')
  if (env) await invokeTool(st, 'game_ext_workbench_env', { environment: env })
  const lightPreset = opts.light ?? flag('light')
  const rigYaw = opts.rigYawDeg ?? flag('rig-yaw')
  const hour = opts.hour ?? flag('hour')
  if (lightPreset || rigYaw !== undefined || hour !== undefined) {
    await invokeTool(st, 'game_ext_workbench_lighting', {
      ...(lightPreset ? { preset: lightPreset } : {}),
      ...(rigYaw !== undefined ? { rigYawDeg: Number(rigYaw) } : {}),
      ...(hour !== undefined ? { hour: Number(hour) } : {}),
    })
  }
  const preset = opts.preset ?? flag('preset')
  const atRaw = opts.at ?? flag('at')
  const lookRaw = opts.look ?? flag('look')
  const fov = opts.fov ?? flag('fov')
  if (preset || atRaw || lookRaw || fov !== undefined) {
    const camArgs = {
      ...(preset ? { preset } : {}),
      ...(atRaw ? { at: Array.isArray(atRaw) ? atRaw : String(atRaw).split(',').map(Number) } : {}),
      ...(lookRaw ? { look: Array.isArray(lookRaw) ? lookRaw : String(lookRaw).split(',').map(Number) } : {}),
      ...(fov !== undefined ? { fov: Number(fov) } : {}),
    }
    await invokeTool(st, 'game_ext_workbench_camera', camArgs)
  }
  const mode = opts.debug ?? flag('debug', 'color')
  const frame = await invokeOp(st, 'frame', { mode }, 'observe')
  const b64 = String(frame.imageBase64 ?? '').replace(/^data:image\/png;base64,/, '')
  if (!b64) throw new Error('empty image from warm workbench session')
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, Buffer.from(b64, 'base64'))
  const ms = Math.round(performance.now() - t0)
  const info = { ok: true, out: outFile, mode: frame.mode, size: [frame.width, frame.height], ms }
  console.log(JSON.stringify(info))
  return info
}

async function cmdPick(opts = {}) {
  const st = readDaemonState()
  const u = Number(opts.u ?? positionals[1] ?? 0.5)
  const v = Number(opts.v ?? positionals[2] ?? 0.5)
  const res = await invokeTool(st, 'game_ext_workbench_pick', { u, v })
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdState(opts = {}) {
  const st = readDaemonState()
  const action = opts.action ?? positionals[1]
  if (!action) throw new Error('state requires <action> [jsonParams]')
  const params = opts.params ?? (positionals[2] ? JSON.parse(positionals[2]) : {})
  const res = await invokeTool(st, 'game_ext_workbench_action', { action, params })
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdMask(opts = {}) {
  const maskDir = resolve(opts.maskDir ?? positionals[1] ?? '')
  const view = opts.view ?? positionals[2]
  const op = opts.op ?? positionals[3]
  const cls = opts.cls ?? flag('class')
  if (!maskDir || !view || !op || cls === undefined) {
    throw new Error('mask requires <maskDir> <view> <op> --class <cls>')
  }
  const parseNums = (s) => String(s).split(',').map(Number)
  const parsePts = (s) => String(s).split(';').filter(Boolean).map((p) => p.split(',').map(Number))
  const body = {
    maskDir,
    view,
    op,
    cls: /^\d+$/.test(String(cls)) ? Number(cls) : String(cls),
    ...(opts.rect ?? flag('rect') ? { rect: opts.rect ?? parseNums(flag('rect')) } : {}),
    ...(opts.circle ?? flag('circle') ? { circle: opts.circle ?? parseNums(flag('circle')) } : {}),
    ...(opts.polygon ?? opts.points ?? flag('points') ? { polygon: opts.polygon ?? opts.points ?? parsePts(flag('points')) } : {}),
    ...(opts.seed ?? opts.start ?? flag('start') ? { seed: opts.seed ?? opts.start ?? parseNums(flag('start')) } : {}),
    ...(opts.rebake ? { rebake: opts.rebake } : (hasFlag('swap') || flag('glb')) && flag('glb') && flag('id') ? {
      rebake: { glb: resolve(flag('glb')), id: flag('id'), maskDir },
    } : {}),
  }

  let running = null
  try { running = readDaemonState() } catch { /* offline mask fallback */ }
  if (running) {
    const res = body.rebake && (opts.swap ?? hasFlag('swap'))
      ? await invokeTool(running, 'game_ext_workbench_mask_patch', body)
      : await callJson(`${running.serverUrl}/workbench/mask`, null, body)
    console.log(JSON.stringify(res, null, 2))
    return res
  }

  const { patchSemanticMask } = await import(join(here, 'asset-masks.mjs'))
  const res = patchSemanticMask(maskDir, body)
  console.log(JSON.stringify({ ok: true, ...res }, null, 2))
  return res
}

async function cmdLight(opts = {}) {
  const st = readDaemonState()
  const raw = opts.preset ?? positionals[1]
  let patch = {}
  if (raw) {
    if (typeof raw === 'string' && raw.trim().startsWith('{')) patch = JSON.parse(raw)
    else patch = { preset: raw }
  }
  const rigYaw = opts.rigYawDeg ?? flag('rig-yaw')
  const sunAz = opts.sunAzimuthDeg ?? flag('sun-az')
  const sunEl = opts.sunElevationDeg ?? flag('sun-el')
  const gloss = opts.floorGloss ?? flag('gloss')
  const darkVoid = opts.darkBackdrop ?? flag('void')
  const overcast = opts.overcast ?? flag('overcast')
  const hour = opts.hour ?? flag('hour')
  if (rigYaw !== undefined) patch.rigYawDeg = Number(rigYaw)
  if (sunAz !== undefined) patch.sunAzimuthDeg = Number(sunAz)
  if (sunEl !== undefined) patch.sunElevationDeg = Number(sunEl)
  if (gloss !== undefined) patch.floorGloss = Number(gloss)
  if (darkVoid !== undefined) { patch.darkBackdrop = Number(darkVoid); patch.envDim = Number(darkVoid) }
  if (overcast !== undefined) patch.overcast = Number(overcast)
  if (hour !== undefined) patch.hour = Number(hour)
  const res = await invokeTool(st, 'game_ext_workbench_lighting', patch)
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdEnv(opts = {}) {
  const st = readDaemonState()
  const environment = opts.environment ?? positionals[1] ?? 'podium'
  const res = await invokeTool(st, 'game_ext_workbench_env', { environment })
  console.log(JSON.stringify(res, null, 2))
  return res
}

async function cmdBatch() {
  const specFile = resolve(positionals[1] ?? '')
  if (!specFile || !existsSync(specFile)) throw new Error('batch requires an existing <spec.json>')
  const steps = JSON.parse(readFileSync(specFile, 'utf8'))
  if (!Array.isArray(steps)) throw new Error('batch spec must be a JSON array')
  for (const step of steps) {
    switch (step.op) {
      case 'bake': await cmdBake(step); break
      case 'load': await cmdLoad(step); break
      case 'shot': await cmdShot(step); break
      case 'pick': await cmdPick(step); break
      case 'state': case 'action': await cmdState(step); break
      case 'mask': await cmdMask(step); break
      case 'debug': {
        const st = readDaemonState()
        await invokeTool(st, 'game_ext_workbench_debug_view', { mode: step.mode })
        break
      }
      case 'camera': {
        const st = readDaemonState()
        await invokeTool(st, 'game_ext_workbench_camera', step)
        break
      }
      case 'lighting': {
        const st = readDaemonState()
        const { op: _op, ...patch } = step
        await invokeTool(st, 'game_ext_workbench_lighting', patch)
        break
      }
      case 'env': {
        const st = readDaemonState()
        await invokeTool(st, 'game_ext_workbench_env', { environment: step.environment ?? 'podium' })
        break
      }
      default:
        throw new Error(`unknown batch step op "${step.op}"`)
    }
  }
}

switch (cmd) {
  case 'serve': await cmdServe(); break
  case 'stop': await cmdStop(); break
  case 'bake': await cmdBake(); break
  case 'load': await cmdLoad(); break
  case 'shot': await cmdShot(); break
  case 'light': await cmdLight(); break
  case 'env': await cmdEnv(); break
  case 'pick': await cmdPick(); break
  case 'state': await cmdState(); break
  case 'mask': await cmdMask(); break
  case 'batch': await cmdBatch(); break
  default:
    throw new Error(`unknown command "${cmd}". Run with --help for usage.`)
}
