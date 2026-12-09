#!/usr/bin/env node
// Scalable multi-view image -> clean PNG-normalized GLB generator & inspector (#584).
// Used for Richter K3 and Cars #2-#11 to turn consistent synthetic studio orthos into
// PNG-textured GLBs via fal.ai queue endpoints (`hunyuan3d-pro`, `rodin-v2`, `tripo-h31`, `tripo-h35`),
// then verify topology, component segmentation, orientation, and 5-view orthographic rasters.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeCoreFailure, wasmBakeMesh, wasmBakeRasterViews } from '../page/fine-core.ts'
import { readGlb } from './bake-mesh.mjs'
import { readPng, writePng } from './detail.mjs'
import { inspectHeroTopology } from './hero-mesh.mjs'

const FAL_QUEUE_BASE = 'https://queue.fal.run'
const GLB_MAGIC = 0x46546c67
const GLB_VERSION = 2
const CHUNK_JSON = 0x4e4f534a
const CHUNK_BIN = 0x004e4942
const PNG_MAGIC = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const RASTER_VIEWS = ['right', 'left', 'top', 'front', 'rear']

export const CAR_GLB_PROVIDERS = Object.freeze({
  'hunyuan3d-pro': Object.freeze({
    endpoint: 'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d',
    label: 'Hunyuan3D v3.1 Pro (multi-view)',
  }),
  'rodin-v2': Object.freeze({
    endpoint: 'fal-ai/hyper3d/rodin/v2',
    label: 'Hyper3D Rodin v2 (multi-view)',
  }),
  'tripo-h31': Object.freeze({
    endpoint: 'tripo3d/h3.1/multiview-to-3d',
    label: 'Tripo H3.1 (multi-view)',
  }),
  'tripo-h35': Object.freeze({
    endpoint: 'tripo3d/h3.5/multiview-to-3d',
    label: 'Tripo H3.5 (multi-view, detailed)',
  }),
})

const MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
})

const VIEW_ALIASES = Object.freeze({
  front: ['front', 'input'],
  rear: ['rear', 'back'],
  left: ['left'],
  right: ['right'],
  front3qLeft: ['front-3q-left', 'left-front', 'front_left', '3q-left'],
  front3qRight: ['front-3q-right', 'right-front', 'front_right', '3q-right'],
  top: ['top'],
  bottom: ['bottom'],
})

const BOOL_FLAGS = new Set(['help', 'flip-front', 'no-flip-front', 'no-symmetrize', 'symmetrize'])
const SPLIT_WHEELS_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../tools/vehicle-colab/split_wheels_glb.py')

function isExecutableFile(p) {
  try {
    accessSync(p, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Locates a local headless Blender binary in priority order:
 * explicit `--blender` / `BLENDER_BIN`, `~/.local/opt/blender/blender`,
 * `~/.local/bin/blender`, then `blender` on `PATH`.
 */
export function findBlenderBinary({
  explicitPath = null,
  home = homedir(),
  env = process.env,
  isExecutable = isExecutableFile,
} = {}) {
  const candidates = []
  if (explicitPath?.trim()) candidates.push(resolve(explicitPath.trim()))
  if (env.BLENDER_BIN?.trim()) candidates.push(resolve(env.BLENDER_BIN.trim()))
  if (home) {
    candidates.push(join(home, '.local', 'opt', 'blender', 'blender'))
    candidates.push(join(home, '.local', 'bin', 'blender'))
  }
  const pathEnv = env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (dir) candidates.push(join(dir, 'blender'))
  }
  const seen = new Set()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

/**
 * Runs headless local Blender 4.2 (`tools/vehicle-colab/split_wheels_glb.py`)
 * using `execFileSync` with explicit arguments (no shell interpolation) to carve
 * the 4 auto-detected wheel arches and emit a watertight 5-component GLB.
 */
export function splitWheelsWithBlender({
  inputGlb,
  outputGlb,
  blenderBin = null,
  scriptPath = SPLIT_WHEELS_SCRIPT,
  longCells = 184,
  axles = null,
  execFile = execFileSync,
}) {
  const bin = blenderBin || findBlenderBinary()
  if (!bin) {
    throw new Error(
      'Headless Blender binary not found (checked ~/.local/opt/blender/blender, ~/.local/bin/blender, and PATH). '
      + 'Install Blender 4.2 LTS under ~/.local/opt/blender or pass --blender <path> (Colab scripts in tools/vehicle-colab/ remain an optional fallback).',
    )
  }
  const inAbs = resolve(inputGlb)
  const outAbs = resolve(outputGlb)
  if (!existsSync(inAbs)) throw new Error(`Missing input GLB for --split-wheels: ${inAbs}`)
  if (!existsSync(scriptPath)) throw new Error(`Missing Blender split script: ${scriptPath}`)
  mkdirSync(dirname(outAbs), { recursive: true })

  // Ensure embedded textures are standard PNG before Blender runs so lossless PNG splicing always succeeds.
  const rawBytes = readFileSync(inAbs)
  const norm = normalizeGlbImagesToPng(rawBytes)
  let blenderIn = inAbs
  let tmpNormIn = null
  if (norm.changed) {
    tmpNormIn = `${outAbs}.${process.pid}.${Date.now()}.norm-in.glb`
    writeFileSync(tmpNormIn, norm.glbBytes)
    blenderIn = tmpNormIn
  }

  const cfg = {
    input_glb: blenderIn,
    output_glb: outAbs,
    long_cells: longCells,
    ...(axles ? { axles } : {}),
  }
  try {
    const stdout = execFile(
      bin,
      ['--background', '--python', scriptPath, '--', JSON.stringify(cfg)],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
    const match = String(stdout ?? '').match(/BLENDER_SUMMARY:(\{[^\r\n]+\})/)
    const summary = match ? JSON.parse(match[1]) : null
    if (!existsSync(outAbs)) {
      throw new Error(`Blender split exited cleanly but did not write ${outAbs}`)
    }
    return { blenderBin: bin, outputGlb: outAbs, summary, originalMimeTypes: norm.originalMimeTypes }
  } finally {
    if (tmpNormIn) rmSync(tmpNormIn, { force: true })
  }
}

/** Replaces any secret token occurrences before formatting logs or error strings. */
export function redactSecret(text, secret) {
  const s = String(text ?? '')
  if (!secret || secret.length < 4) return s
  return s.split(secret).join('[REDACTED_KEY]')
}

/** Reads an OS keyring secret (`village-fal`) without invoking a shell or logging values. */
export function readKeyringSecret(service = 'village-fal') {
  const cmd = process.platform === 'darwin'
    ? ['security', ['find-generic-password', '-s', service, '-w']]
    : process.platform === 'linux'
      ? ['secret-tool', ['lookup', 'service', service]]
      : null
  if (!cmd) return null
  try {
    const val = execFileSync(cmd[0], cmd[1], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim()
    return val || null
  } catch {
    return null
  }
}

/** Resolves `FAL_KEY` from `--fal-key-file`, `process.env.FAL_KEY`, or OS keyring `village-fal`. */
export function resolveFalKey({ keyFile = null, env = process.env, readKeyring = readKeyringSecret } = {}) {
  if (keyFile) {
    const raw = readFileSync(keyFile, 'utf8').trim()
    if (raw) return raw
  }
  if (env.FAL_KEY?.trim()) return env.FAL_KEY.trim()
  return readKeyring('village-fal')
}

function writeAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, filePath)
}

/** Parses CLI flags for generation (`--provider --views --out`), `--split-wheels [glb]`, and `--inspect <glb>`. */
export function parseGenerateCarGlbArgs(argv = process.argv.slice(2)) {
  const args = [...argv]
  const flag = (name, fb = null) => {
    const eq = args.find((a) => a.startsWith(`--${name}=`))
    if (eq) return eq.slice(name.length + 3)
    const idx = args.indexOf(`--${name}`)
    return idx >= 0 && args[idx + 1] !== undefined && !args[idx + 1].startsWith('--') ? args[idx + 1] : fb
  }
  const has = (name) => args.includes(`--${name}`) || args.some((a) => a.startsWith(`--${name}=`))
  const inspect = flag('inspect')
  const splitWheels = has('split-wheels')
  const splitWheelsInput = splitWheels ? flag('split-wheels', null) : null
  const blender = flag('blender')
  const provider = flag('provider', 'hunyuan3d-pro')
  const viewsDir = flag('views')
  const out = flag('out')
  const outDir = flag('out-dir')
  const falKeyFile = flag('fal-key-file')
  const prompt = flag('prompt', '')
  const textureQuality = flag('texture-quality', 'detailed')
  const flipFront = has('flip-front') && !has('no-flip-front')
  const symmetrize = !has('no-symmetrize')
  const long = Number(flag('long', '184'))
  const fitTall = Number(flag('fit-tall', '0.357'))
  const fitWide = Number(flag('fit-wide', '0.4013'))
  const help = has('help') || args.includes('-h')

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('--')) continue
    const key = a.includes('=') ? a.slice(2, a.indexOf('=')) : a.slice(2)
    if (!BOOL_FLAGS.has(key) && !a.includes('=') && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) i++
  }

  return {
    inspect, splitWheels, splitWheelsInput, blender,
    provider, viewsDir, out, outDir, falKeyFile, prompt, textureQuality,
    flipFront, symmetrize, long, fitTall, fitWide, help,
  }
}

/** Finds canonical studio view files inside `viewsDir` and encodes them as base64 data URIs. */
export function loadViewDataUris(viewsDir) {
  const dir = resolve(viewsDir)
  if (!existsSync(dir)) throw new Error(`Views directory does not exist: ${dir}`)
  const found = {}
  const exts = Object.keys(MIME_BY_EXT)

  for (const [slot, stems] of Object.entries(VIEW_ALIASES)) {
    let hit = null
    for (const stem of stems) {
      for (const ext of exts) {
        const candidate = join(dir, `${stem}${ext}`)
        if (existsSync(candidate)) {
          hit = { path: candidate, mime: MIME_BY_EXT[ext] }
          break
        }
      }
      if (hit) break
    }
    if (hit) {
      const b64 = readFileSync(hit.path).toString('base64')
      found[slot] = { path: hit.path, dataUri: `data:${hit.mime};base64,${b64}` }
    }
  }
  if (!found.front) {
    throw new Error(`Missing required front view in ${dir} (expected front.{jpg,png,webp})`)
  }
  return found
}

/** Builds the verified fal.ai queue payload for a supported 3D provider without triggering extra surcharge fields. */
export function buildProviderPayload(provider, views, { prompt = '', textureQuality = 'detailed' } = {}) {
  const cfg = CAR_GLB_PROVIDERS[provider]
  if (!cfg) {
    throw new Error(`Unknown provider "${provider}". Expected one of: ${Object.keys(CAR_GLB_PROVIDERS).join(', ')}`)
  }
  if (!['standard', 'detailed', 'extreme'].includes(textureQuality)) {
    throw new Error(`Invalid --texture-quality "${textureQuality}". Expected: standard, detailed, extreme`)
  }
  if (provider === 'tripo-h31' && textureQuality === 'extreme') {
    throw new Error('tripo-h31 does not support texture_quality "extreme" (use "standard" or "detailed", or tripo-h35 for 8K "extreme")')
  }
  if (!views?.front?.dataUri) {
    throw new Error('Front view dataUri is required to build 3D generation payload')
  }

  if (provider === 'hunyuan3d-pro') {
    // Deliberately omit `face_count` so fal uses the 500K default without +$0.15 surcharge.
    const body = {
      input_image_url: views.front.dataUri,
      generate_type: 'Normal',
      enable_pbr: true,
    }
    if (views.rear) body.back_image_url = views.rear.dataUri
    if (views.left) body.left_image_url = views.left.dataUri
    if (views.right) body.right_image_url = views.right.dataUri
    if (views.front3qLeft) body.left_front_image_url = views.front3qLeft.dataUri
    if (views.front3qRight) body.right_front_image_url = views.front3qRight.dataUri
    if (views.top) body.top_image_url = views.top.dataUri
    if (views.bottom) body.bottom_image_url = views.bottom.dataUri
    return { endpoint: cfg.endpoint, body }
  }

  if (provider === 'rodin-v2') {
    const urls = [
      views.front.dataUri,
      views.left?.dataUri,
      views.rear?.dataUri,
      views.right?.dataUri,
      views.front3qLeft?.dataUri,
    ].filter(Boolean).slice(0, 5)
    const body = {
      input_image_urls: urls,
      material: 'PBR',
      geometry_file_format: 'glb',
      quality_mesh_option: '500K Triangle',
      preview_render: true,
    }
    if (prompt?.trim()) body.prompt = prompt.trim()
    return { endpoint: cfg.endpoint, body }
  }

  // tripo3d/h3.1 and h3.5 multiview-to-3d expect [front, left, back, right].
  const tripoUrls = [
    views.front.dataUri,
    views.left?.dataUri,
    views.rear?.dataUri,
    views.right?.dataUri,
  ].filter(Boolean)
  if (tripoUrls.length < 2) {
    throw new Error(`${provider} requires at least 2 view images (front + left/rear/right)`)
  }
  const body = {
    image_urls: tripoUrls,
    texture: true,
    pbr: true,
    geometry_quality: 'detailed',
    texture_quality: textureQuality,
    texture_alignment: 'original_image',
  }
  if (provider === 'tripo-h35') {
    body.orientation = 'default'
  } else {
    // Keep `quad: false` on h3.1 so Tripo returns GLB (not FBX); h3.5 has no `quad` option.
    body.quad = false
  }
  return { endpoint: cfg.endpoint, body }
}

/** Extracts downloadable GLB and optional preview image URLs from a completed fal.ai queue result. */
export function extractModelOutputUrls(provider, result) {
  if (!result || typeof result !== 'object') {
    throw new Error(`Empty JSON result returned by ${provider}`)
  }
  let glbUrl = null
  let previewUrl = null
  if (provider === 'hunyuan3d-pro') {
    glbUrl = result.model_glb?.url ?? result.model_urls?.glb?.url ?? null
    previewUrl = result.thumbnail?.url ?? null
  } else if (provider === 'rodin-v2') {
    glbUrl = result.model_mesh?.url ?? result.model_meshes?.[0]?.url ?? null
    previewUrl = result.preview_render?.url ?? result.thumbnail?.url ?? null
  } else if (provider === 'tripo-h31' || provider === 'tripo-h35') {
    const candidates = [
      result.model_mesh?.url,
      result.model_urls?.pbr_model?.url,
      result.model_urls?.pbr?.url,
      result.model_urls?.glb?.url,
    ].filter((u) => typeof u === 'string' && u.length > 0)
    glbUrl = candidates.find((u) => !u.toLowerCase().includes('.fbx')) ?? candidates[0] ?? null
    previewUrl = result.rendered_image?.url ?? null
  }
  if (!glbUrl || typeof glbUrl !== 'string') {
    throw new Error(`No GLB URL found in ${provider} output keys (${Object.keys(result).join(', ')})`)
  }
  return { glbUrl, previewUrl }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fetchJsonChecked(url, options, falKey, label) {
  const res = await fetch(url, options)
  const text = await res.text()
  if (!res.ok) {
    throw new Error(redactSecret(`${label} failed (HTTP ${res.status}): ${text.slice(0, 600)}`, falKey))
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(redactSecret(`${label} returned non-JSON response: ${text.slice(0, 300)}`, falKey))
  }
}

/** Runs an end-to-end fal.ai queue job with `X-Fal-Store-IO: 0`, polling until `COMPLETED`. */
export async function runFalQueue3d({
  endpoint,
  body,
  falKey,
  fetchImpl = fetch,
  pollIntervalMs = 4000,
  timeoutMs = 600_000,
  onStatus = () => {},
}) {
  if (!falKey) throw new Error('Missing fal.ai API key (pass --fal-key-file, set FAL_KEY, or configure village-fal keyring)')
  const authHeaders = { Authorization: `Key ${falKey}`, 'X-Fal-Store-IO': '0' }
  const submitUrl = `${FAL_QUEUE_BASE}/${endpoint}`

  const res = await fetchImpl(submitUrl, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const raw = await res.text()
  if (!res.ok) {
    throw new Error(redactSecret(`fal queue submit ${endpoint} failed (HTTP ${res.status}): ${raw.slice(0, 600)}`, falKey))
  }
  const initial = JSON.parse(raw)
  if (!initial.status_url || !initial.response_url) return initial

  const deadline = Date.now() + timeoutMs
  let lastStatus = initial.status ?? 'IN_QUEUE'
  onStatus(lastStatus, initial.request_id)

  while (Date.now() < deadline) {
    const stRes = await fetchImpl(initial.status_url, { headers: authHeaders })
    const stText = await stRes.text()
    if (!stRes.ok) {
      throw new Error(redactSecret(`fal status poll failed (HTTP ${stRes.status}): ${stText.slice(0, 400)}`, falKey))
    }
    const st = JSON.parse(stText)
    if (st.status && st.status !== lastStatus) {
      lastStatus = st.status
      onStatus(lastStatus, initial.request_id)
    }
    if (st.status === 'COMPLETED') {
      const outRes = await fetchImpl(initial.response_url, { headers: authHeaders })
      const outText = await outRes.text()
      if (!outRes.ok) {
        throw new Error(redactSecret(`fal response fetch failed (HTTP ${outRes.status}): ${outText.slice(0, 400)}`, falKey))
      }
      return JSON.parse(outText)
    }
    if (st.status === 'FAILED' || st.status === 'CANCELLED') {
      throw new Error(redactSecret(`fal job ${initial.request_id} ended with status ${st.status}: ${stText.slice(0, 400)}`, falKey))
    }
    await sleep(pollIntervalMs)
  }
  throw new Error(`fal job ${initial.request_id} timed out after ${timeoutMs} ms (last status: ${lastStatus})`)
}

/** Parses raw GLB v2 bytes into JSON metadata and raw binary BIN chunk. */
export function parseGlbContainers(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (buf.length < 20) throw new Error(`Invalid GLB: byteLength ${buf.length} < 20`)
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (dv.getUint32(0, true) !== GLB_MAGIC) throw new Error('Invalid GLB: bad magic header')
  if (dv.getUint32(4, true) !== GLB_VERSION) throw new Error(`Unsupported GLB version ${dv.getUint32(4, true)}`)
  let off = 12, json = null, bin = null
  while (off + 8 <= buf.length) {
    const len = dv.getUint32(off, true)
    const type = dv.getUint32(off + 4, true)
    const chunk = buf.subarray(off + 8, off + 8 + len)
    if (type === CHUNK_JSON) json = JSON.parse(new TextDecoder().decode(chunk))
    else if (type === CHUNK_BIN) bin = chunk
    off += 8 + len
  }
  if (!json) throw new Error('Invalid GLB: missing JSON chunk')
  return { json, bin: bin ?? new Uint8Array(0) }
}

/** Checks whether raw bytes start with an 8-bit non-interlaced RGB (colorType 2) or RGBA (colorType 6) PNG. */
export function isEngineReadablePng(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 29) return false
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_MAGIC[i]) return false
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return false
  const bitDepth = bytes[24], colorType = bytes[25], interlace = bytes[28]
  return bitDepth === 8 && (colorType === 2 || colorType === 6) && interlace === 0
}

/** Default PNG transcoder using `ffmpeg` (converts JPEG/WebP/grayscale/16-bit PNGs to 8-bit RGBA PNG). */
export function transcodeImageToRgbaPng(bytes) {
  return new Uint8Array(execFileSync('ffmpeg', [
    '-v', 'error', '-i', 'pipe:0', '-pix_fmt', 'rgba', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
  ], { input: Buffer.from(bytes), maxBuffer: 128 * 1024 * 1024 }))
}

function decodeDataUriBytes(uri) {
  const comma = uri.indexOf(',')
  if (!uri.startsWith('data:') || comma < 0) return null
  const hdr = uri.slice(5, comma)
  const payload = uri.slice(comma + 1)
  return hdr.endsWith(';base64')
    ? Uint8Array.from(Buffer.from(payload, 'base64'))
    : Uint8Array.from(Buffer.from(decodeURIComponent(payload), 'utf8'))
}

/**
 * Ensures every embedded image in a GLB v2 asset is stored in a `bufferView` as an
 * 8-bit non-interlaced RGB/RGBA PNG (`mimeType: "image/png"`) compatible with `bake-mesh.mjs:readGlb`.
 */
export function normalizeGlbImagesToPng(glbBytes, { transcoder = transcodeImageToRgbaPng } = {}) {
  const { json, bin } = parseGlbContainers(glbBytes)
  const usedExts = json.extensionsUsed ?? []
  const reqExts = json.extensionsRequired ?? []
  if (usedExts.includes('KHR_draco_mesh_compression') || reqExts.includes('KHR_draco_mesh_compression')) {
    throw new Error('GLB uses KHR_draco_mesh_compression; run it through tools/vehicle-colab/clean_car_glb.ipynb first')
  }

  const originalMimeTypes = (json.images ?? []).map((im) => im.mimeType ?? (im.uri ? 'data-uri' : 'unknown'))
  let changed = false

  // Lift KHR_texture_webp source references to standard `tex.source` so readGlb sees every texture.
  for (const tex of json.textures ?? []) {
    if (tex.source === undefined && tex.extensions?.KHR_texture_webp?.source !== undefined) {
      tex.source = tex.extensions.KHR_texture_webp.source
      delete tex.extensions.KHR_texture_webp
      if (!Object.keys(tex.extensions).length) delete tex.extensions
      changed = true
    }
  }
  if (json.extensionsUsed) {
    json.extensionsUsed = json.extensionsUsed.filter((e) => e !== 'KHR_texture_webp')
    if (!json.extensionsUsed.length) delete json.extensionsUsed
  }
  if (json.extensionsRequired) {
    json.extensionsRequired = json.extensionsRequired.filter((e) => e !== 'KHR_texture_webp')
    if (!json.extensionsRequired.length) delete json.extensionsRequired
  }

  const images = json.images ?? []
  if (!images.length && !changed) {
    return { glbBytes, changed: false, originalMimeTypes, imageMimeTypes: [] }
  }

  const bufferViews = (json.bufferViews ?? []).map((bv) => ({ ...bv }))
  const bvSlice = (bvIdx) => {
    const bv = bufferViews[bvIdx]
    const off = bv.byteOffset ?? 0
    return bin.subarray(off, off + bv.byteLength)
  }

  const replacedBvs = new Map()
  for (const img of images) {
    let rawBytes = null
    if (img.bufferView !== undefined) {
      rawBytes = bvSlice(img.bufferView)
    } else if (typeof img.uri === 'string') {
      rawBytes = decodeDataUriBytes(img.uri)
      if (!rawBytes) throw new Error(`GLB references non-embedded external image URI "${img.uri}"`)
    }
    if (!rawBytes) continue
    const readablePng = isEngineReadablePng(rawBytes)
    if (readablePng && img.mimeType === 'image/png' && img.bufferView !== undefined) continue

    const pngBytes = readablePng ? rawBytes : transcoder(rawBytes)
    if (!isEngineReadablePng(pngBytes)) {
      throw new Error('Failed to transcode GLB embedded image into 8-bit non-interlaced RGBA PNG')
    }
    if (img.bufferView !== undefined) {
      replacedBvs.set(img.bufferView, pngBytes)
    } else {
      const newBvIdx = bufferViews.length
      bufferViews.push({ buffer: 0, byteOffset: 0, byteLength: pngBytes.length })
      replacedBvs.set(newBvIdx, pngBytes)
      img.bufferView = newBvIdx
      delete img.uri
    }
    img.mimeType = 'image/png'
    changed = true
  }

  if (!changed) {
    return { glbBytes, changed: false, originalMimeTypes, imageMimeTypes: images.map((im) => im.mimeType) }
  }

  // Rebuild BIN chunk sequentially on 8-byte alignment so every geometry accessor & image bufferView stays valid.
  const chunks = []
  let cursor = 0
  for (let i = 0; i < bufferViews.length; i++) {
    const bv = bufferViews[i]
    const bytes = replacedBvs.has(i) ? replacedBvs.get(i) : bvSlice(i)
    const pad = (8 - (cursor % 8)) % 8
    if (pad) {
      chunks.push(new Uint8Array(pad))
      cursor += pad
    }
    bv.byteOffset = cursor
    bv.byteLength = bytes.length
    chunks.push(bytes)
    cursor += bytes.length
  }
  const binPad = (4 - (cursor % 4)) % 4
  if (binPad) {
    chunks.push(new Uint8Array(binPad))
    cursor += binPad
  }
  json.bufferViews = bufferViews
  if (json.buffers?.[0]) json.buffers[0].byteLength = cursor

  const jsonRaw = Buffer.from(JSON.stringify(json), 'utf8')
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4
  const jsonLen = jsonRaw.length + jsonPad
  const totalLen = 12 + 8 + jsonLen + 8 + cursor
  const out = new Uint8Array(totalLen)
  const outDv = new DataView(out.buffer)
  outDv.setUint32(0, GLB_MAGIC, true)
  outDv.setUint32(4, GLB_VERSION, true)
  outDv.setUint32(8, totalLen, true)
  outDv.setUint32(12, jsonLen, true)
  outDv.setUint32(16, CHUNK_JSON, true)
  out.set(jsonRaw, 20)
  out.fill(0x20, 20 + jsonRaw.length, 20 + jsonLen)

  const binHdr = 20 + jsonLen
  outDv.setUint32(binHdr, cursor, true)
  outDv.setUint32(binHdr + 4, CHUNK_BIN, true)
  let pos = binHdr + 8
  for (const ch of chunks) {
    out.set(ch, pos)
    pos += ch.length
  }

  return {
    glbBytes: out,
    changed: true,
    originalMimeTypes,
    imageMimeTypes: images.map((im) => im.mimeType),
  }
}

function renderFiveViewSheet(views, useNorm = false) {
  const pad = 12
  const hdrH = 20
  const byName = {}
  let off = 0
  for (let i = 0; i < RASTER_VIEWS.length; i++) {
    const [W, H] = views.dims[i]
    const n = W * H * 4
    byName[RASTER_VIEWS[i]] = { W, H, buf: (useNorm ? views.norm : views.rgba).subarray(off, off + n), alpha: views.rgba.subarray(off, off + n) }
    off += n
  }
  const rows = [['front', 'rear'], ['left', 'right'], ['top']]
  const rowW = (r) => r.reduce((s, k, idx) => s + byName[k].W + (idx ? pad : 0), 0)
  const rowH = (r) => Math.max(...r.map((k) => byName[k].H))
  const sheetW = Math.max(...rows.map(rowW)) + pad * 2
  const sheetH = hdrH + pad + rows.reduce((s, r) => s + rowH(r) + pad, 0)
  const out = new Uint8Array(sheetW * sheetH * 4)
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 36; out[i + 1] = 40; out[i + 2] = 48; out[i + 3] = 255
  }
  let curY = hdrH + pad
  for (const r of rows) {
    let curX = pad
    for (const k of r) {
      const { W, H, buf, alpha } = byName[k]
      for (let y = 0; y < H; y++) {
        const srcY = H - 1 - y // wasmBakeRasterViews stores rows bottom-up matching detailAt.
        for (let x = 0; x < W; x++) {
          const so = (srcY * W + x) * 4
          const doIdx = ((curY + y) * sheetW + (curX + x)) * 4
          const a = alpha[so + 3]
          if (a >= 128) {
            out[doIdx] = buf[so]; out[doIdx + 1] = buf[so + 1]; out[doIdx + 2] = buf[so + 2]; out[doIdx + 3] = 255
          } else {
            out[doIdx] = 56; out[doIdx + 1] = 61; out[doIdx + 2] = 72; out[doIdx + 3] = 255
          }
        }
      }
      curX += W + pad
    }
    curY += rowH(r) + pad
  }
  return writePng(sheetW, sheetH, out)
}

function computeComponentBoxes(posedVerts, indices, membership, componentCount) {
  const boxes = Array.from({ length: componentCount }, () => ({
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  }))
  for (let f = 0; f < membership.length; f++) {
    const c = membership[f]
    const b = boxes[c]
    if (!b) continue
    for (let k = 0; k < 3; k++) {
      const vid = indices[f * 3 + k]
      for (let a = 0; a < 3; a++) {
        const v = posedVerts[vid * 3 + a]
        if (v < b.min[a]) b.min[a] = +v.toFixed(3)
        if (v > b.max[a]) b.max[a] = +v.toFixed(3)
      }
    }
  }
  return boxes
}

/** Inspects a GLB with the engine Wasm baker + topology inspector and emits 5-view previews + JSON report. */
export function inspectGlbAsset({
  glbPath,
  outDir = dirname(resolve(glbPath)),
  stem = basename(glbPath, extname(glbPath)),
  long = 184,
  pad = 2,
  fitTall = 0.357,
  fitWide = 0.4013,
  flipFront = false,
  symmetrize = true,
  bilateralIters = 5,
  creaseCos = 0.72,
  originalMimeTypes = null,
}) {
  const rawBytes = readFileSync(glbPath)
  const norm = normalizeGlbImagesToPng(rawBytes)
  const { json } = parseGlbContainers(norm.glbBytes)
  const glb = readGlb(norm.glbBytes, { hero: true })
  const baked = wasmBakeMesh(glb.verts, glb.indices, {
    long, pad, fitTall, fitWide, flipFront, symmetrize, bilateralIters, creaseCos, largestComponentOnly: false,
  })
  if (!baked) throw new Error(describeCoreFailure(`wasmBakeMesh on ${glbPath}`))

  const { components, membership, topologyError } = (() => {
    try {
      const res = inspectHeroTopology(baked.posedVerts, glb.indices)
      return { ...res, topologyError: null }
    } catch (err) {
      return {
        components: [],
        membership: null,
        topologyError: err instanceof Error ? err.message : String(err),
      }
    }
  })()
  const componentBoxes = membership
    ? computeComponentBoxes(baked.posedVerts, glb.indices, membership, components.length)
    : []

  // Count duplicate/zero-area triangles in posed space so report.json quantifies raw mesh cleanliness.
  let degenerateTris = 0
  for (let t = 0; t < glb.indices.length; t += 3) {
    const a = glb.indices[t], b = glb.indices[t + 1], c = glb.indices[t + 2]
    if (a === b || b === c || c === a) { degenerateTris++; continue }
    const ax = baked.posedVerts[a * 3], ay = baked.posedVerts[a * 3 + 1], az = baked.posedVerts[a * 3 + 2]
    const ux = baked.posedVerts[b * 3] - ax, uy = baked.posedVerts[b * 3 + 1] - ay, uz = baked.posedVerts[b * 3 + 2] - az
    const vx = baked.posedVerts[c * 3] - ax, vy = baked.posedVerts[c * 3 + 1] - ay, vz = baked.posedVerts[c * 3 + 2] - az
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx
    if (cx * cx + cy * cy + cz * cz <= 1e-12) degenerateTris++
  }

  // Always rasterize 5 orthographic views (synthesize neutral fallback tex if GLB has no baseColorTexture).
  const fallbackTex = { width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(210) }
  const tex = glb.baseTex ?? fallbackTex
  const views = wasmBakeRasterViews(
    glb.uvs, tex.data, tex.width, tex.height,
    glb.mrTex?.data ?? new Uint8Array(0), glb.mrTex?.width ?? 0, glb.mrTex?.height ?? 0, 4,
  )

  const sheetPath = views ? join(outDir, `${stem}-5view.png`) : null
  const normSheetPath = views ? join(outDir, `${stem}-normals-5view.png`) : null
  if (views && sheetPath && normSheetPath) {
    writeAtomic(sheetPath, renderFiveViewSheet(views, false))
    writeAtomic(normSheetPath, renderFiveViewSheet(views, true))
  }

  const report = {
    glbPath: resolve(glbPath),
    sha256: createHash('sha256').update(rawBytes).digest('hex'),
    byteLength: rawBytes.length,
    vertexCount: glb.verts.length / 3,
    triangleCount: glb.indices.length / 3,
    degenerateTris,
    posedSize: baked.size,
    flipFront,
    symmetrize,
    hasBaseTex: Boolean(glb.baseTex),
    hasMrTex: Boolean(glb.mrTex),
    baseTexSize: glb.baseTex ? [glb.baseTex.width, glb.baseTex.height] : null,
    mrTexSize: glb.mrTex ? [glb.mrTex.width, glb.mrTex.height] : null,
    originalImageMimeTypes: originalMimeTypes ?? norm.originalMimeTypes,
    imageMimeTypes: (json.images ?? []).map((im) => im.mimeType ?? 'unknown'),
    bakeMetrics: baked.metrics,
    topologyError,
    componentCount: components.length,
    components: components.map((c, idx) => ({ ...c, box: componentBoxes[idx] })),
    heroReady5Comp: !topologyError && components.length === 5 && components.every((c) => c.invalidEdges === 0),
    fiveViewSheet: sheetPath,
    normalsSheet: normSheetPath,
  }
  const reportPath = join(outDir, `${stem}-report.json`)
  writeAtomic(reportPath, `${JSON.stringify(report, null, 2)}\n`)
  return { report, reportPath, sheetPath, normSheetPath }
}

function usage() {
  console.error([
    'Usage:',
    '  node engine/sf/generate-car-glb.mjs --provider <hunyuan3d-pro|rodin-v2|tripo-h31|tripo-h35> --views <dir> --out <out.glb> [--split-wheels] [--blender <path>] [--fal-key-file <path>] [--texture-quality <standard|detailed|extreme>] [--prompt "..."] [--flip-front]',
    '  node engine/sf/generate-car-glb.mjs --split-wheels <in.glb> [--out <dir|out.glb>] [--out-dir <dir>] [--blender <path>] [--flip-front] [--no-symmetrize]',
    '  node engine/sf/generate-car-glb.mjs --inspect <file.glb> [--out-dir <dir>] [--flip-front] [--no-symmetrize]',
  ].join('\n'))
}

function resolveSplitOutputTarget(inputGlbPath, outOpt, outDirOpt) {
  const inAbs = resolve(inputGlbPath)
  const inStem = basename(inAbs, extname(inAbs))
  if (outOpt) {
    const outAbs = resolve(outOpt)
    if (outAbs.toLowerCase().endsWith('.glb')) {
      return { outGlbPath: outAbs, outDir: dirname(outAbs), stem: basename(outAbs, extname(outAbs)) }
    }
    const stem = `${inStem}-split`
    return { outGlbPath: join(outAbs, `${stem}.glb`), outDir: outAbs, stem }
  }
  const outDir = outDirOpt ? resolve(outDirOpt) : dirname(inAbs)
  const stem = `${inStem}-split`
  return { outGlbPath: join(outDir, `${stem}.glb`), outDir, stem }
}

async function main() {
  const opts = parseGenerateCarGlbArgs()
  if (opts.help) {
    usage()
    process.exit(0)
  }

  if (opts.splitWheels && opts.splitWheelsInput && !opts.viewsDir) {
    const inAbs = resolve(opts.splitWheelsInput)
    if (!existsSync(inAbs)) throw new Error(`Missing GLB file: ${inAbs}`)
    const { outGlbPath, outDir, stem } = resolveSplitOutputTarget(inAbs, opts.out, opts.outDir)
    const t0 = performance.now()
    const split = splitWheelsWithBlender({
      inputGlb: inAbs,
      outputGlb: outGlbPath,
      blenderBin: opts.blender,
      longCells: opts.long,
    })
    const { report, reportPath, sheetPath, normSheetPath } = inspectGlbAsset({
      glbPath: outGlbPath,
      outDir,
      stem,
      long: opts.long,
      fitTall: opts.fitTall,
      fitWide: opts.fitWide,
      flipFront: opts.flipFront,
      symmetrize: opts.symmetrize,
      originalMimeTypes: split.originalMimeTypes,
    })
    const sec = ((performance.now() - t0) / 1000).toFixed(1)
    console.log(`split-wheels in ${sec}s (${split.blenderBin}) -> ${outGlbPath} (${(report.byteLength / 1024 / 1024).toFixed(2)} MB, ${report.triangleCount} tris, ${report.componentCount} components)`)
    if (split.summary) {
      console.log(`  auto-axles: lon=${split.summary.lon_axis} track=${split.summary.wheel_track} width=${split.summary.wheel_width} axles=${JSON.stringify(split.summary.axles)}`)
    }
    console.log(`  heroReady5Comp=${report.heroReady5Comp} degenerateTris=${report.degenerateTris} baseTex=${JSON.stringify(report.baseTexSize)} mrTex=${JSON.stringify(report.mrTexSize)}`)
    console.log(`  components=${JSON.stringify(report.components.map((c) => ({ tris: c.triangles, invalid: c.invalidEdges, euler: c.euler })))}`)
    console.log(`  report -> ${reportPath}`)
    if (sheetPath) console.log(`  5view  -> ${sheetPath}`)
    if (normSheetPath) console.log(`  norms  -> ${normSheetPath}`)
    return
  }

  if (opts.inspect) {
    const inspectAbs = resolve(opts.inspect)
    if (!existsSync(inspectAbs)) throw new Error(`Missing GLB file: ${inspectAbs}`)
    const outDir = opts.outDir ? resolve(opts.outDir) : dirname(inspectAbs)
    const { report, reportPath, sheetPath, normSheetPath } = inspectGlbAsset({
      glbPath: inspectAbs,
      outDir,
      long: opts.long,
      fitTall: opts.fitTall,
      fitWide: opts.fitWide,
      flipFront: opts.flipFront,
      symmetrize: opts.symmetrize,
    })
    console.log(`inspected ${report.glbPath} (${(report.byteLength / 1024 / 1024).toFixed(2)} MB, ${report.triangleCount} tris, ${report.componentCount} components)`)
    console.log(`  posedSize=${report.posedSize.join('x')} rawTall=${report.bakeMetrics.rawTallRatio.toFixed(3)} rawWide=${report.bakeMetrics.rawWideRatio.toFixed(3)} yaw=${report.bakeMetrics.yawDeg.toFixed(2)}° frontPlus=${report.bakeMetrics.frontWasPlus} sym=${(report.bakeMetrics.sidesAlike * 100).toFixed(1)}% leaky=${report.bakeMetrics.leaky}`)
    console.log(`  components=${JSON.stringify(report.components.map((c) => ({ tris: c.triangles, invalid: c.invalidEdges, euler: c.euler })))}`)
    console.log(`  report -> ${reportPath}`)
    if (sheetPath) console.log(`  5view  -> ${sheetPath}`)
    if (normSheetPath) console.log(`  norms  -> ${normSheetPath}`)
    return
  }

  if (!opts.viewsDir || !opts.out) {
    usage()
    process.exit(1)
  }

  const falKey = resolveFalKey({ keyFile: opts.falKeyFile })
  if (!falKey) {
    throw new Error('No fal.ai API key found. Pass --fal-key-file <path>, set FAL_KEY, or configure keyring "village-fal".')
  }

  const outAbs = resolve(opts.out)
  const outDir = dirname(outAbs)
  const stem = basename(outAbs, extname(outAbs))
  mkdirSync(outDir, { recursive: true })

  const views = loadViewDataUris(opts.viewsDir)
  const { endpoint, body } = buildProviderPayload(opts.provider, views, { prompt: opts.prompt, textureQuality: opts.textureQuality })
  console.log(`submitting ${opts.provider} (${endpoint}) with views [${Object.keys(views).join(', ')}] (X-Fal-Store-IO: 0)...`)
  const t0 = performance.now()
  const result = await runFalQueue3d({
    endpoint,
    body,
    falKey,
    onStatus: (st, id) => console.log(`  [${opts.provider}] request=${id} status=${st}`),
  })
  const { glbUrl, previewUrl } = extractModelOutputUrls(opts.provider, result)

  const glbRes = await fetch(glbUrl)
  if (!glbRes.ok) throw new Error(`Failed downloading GLB (${glbRes.status})`)
  const rawGlb = new Uint8Array(await glbRes.arrayBuffer())
  parseGlbContainers(rawGlb) // Validates magic & glTF v2 JSON chunk before saving.

  const norm = normalizeGlbImagesToPng(rawGlb)
  if (norm.changed) {
    const rawPath = join(outDir, `${stem}.raw.glb`)
    writeAtomic(rawPath, rawGlb)
    console.log(`  normalized embedded textures [${norm.originalMimeTypes.join(', ')}] -> PNG (saved raw copy -> ${rawPath})`)
  }
  writeAtomic(outAbs, norm.glbBytes)

  let previewPath = null
  if (previewUrl) {
    try {
      const pRes = await fetch(previewUrl)
      if (pRes.ok) {
        const pBytes = new Uint8Array(await pRes.arrayBuffer())
        const ext = isEngineReadablePng(pBytes) || (pBytes[0] === 0x89 && pBytes[1] === 0x50) ? '.png' : '.jpg'
        previewPath = join(outDir, `${stem}-thumb${ext}`)
        writeAtomic(previewPath, pBytes)
      }
    } catch { /* non-fatal thumbnail download */ }
  }

  let inspectTarget = outAbs
  let inspectStem = stem
  if (opts.splitWheels) {
    const splitPath = join(outDir, `${stem}-split.glb`)
    const split = splitWheelsWithBlender({
      inputGlb: outAbs,
      outputGlb: splitPath,
      blenderBin: opts.blender,
      longCells: opts.long,
    })
    console.log(`  split-wheels (${split.blenderBin}) -> ${splitPath}`)
    inspectTarget = splitPath
    inspectStem = `${stem}-split`
  }

  const { report, reportPath, sheetPath, normSheetPath } = inspectGlbAsset({
    glbPath: inspectTarget,
    outDir,
    stem: inspectStem,
    long: opts.long,
    fitTall: opts.fitTall,
    fitWide: opts.fitWide,
    flipFront: opts.flipFront,
    symmetrize: opts.symmetrize,
    originalMimeTypes: norm.originalMimeTypes,
  })
  const sec = ((performance.now() - t0) / 1000).toFixed(1)
  console.log(`done in ${sec}s -> ${outAbs} (${(norm.glbBytes.length / 1024 / 1024).toFixed(2)} MB, ${report.triangleCount} tris, ${report.componentCount} components)`)
  console.log(`  heroReady5Comp=${report.heroReady5Comp} hasBaseTex=${report.hasBaseTex} hasMrTex=${report.hasMrTex} rawTall=${report.bakeMetrics.rawTallRatio.toFixed(3)} rawWide=${report.bakeMetrics.rawWideRatio.toFixed(3)}`)
  if (previewPath) console.log(`  thumb  -> ${previewPath}`)
  console.log(`  report -> ${reportPath}`)
  if (sheetPath) console.log(`  5view  -> ${sheetPath}`)
  if (normSheetPath) console.log(`  norms  -> ${normSheetPath}`)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
