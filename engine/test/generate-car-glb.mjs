// Unit & offline pipeline tests for engine/sf/generate-car-glb.mjs (#584).
// Zero network calls and zero fal.ai spend: validates arg parsing, provider payloads,
// X-Fal-Store-IO: 0 headers, queue polling, secret redaction, PNG normalization, and GLB inspection.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { readGlb } from '../sf/bake-mesh.mjs'
import { writePng } from '../sf/detail.mjs'
import {
  buildProviderPayload,
  extractModelOutputUrls,
  findBlenderBinary,
  inspectGlbAsset,
  isEngineReadablePng,
  loadViewDataUris,
  normalizeGlbImagesToPng,
  parseGenerateCarGlbArgs,
  parseGlbContainers,
  redactSecret,
  resolveFalKey,
  runFalQueue3d,
} from '../sf/generate-car-glb.mjs'

function makeTestPng(width = 4, height = 4, rgbaColor = [230, 232, 236, 255]) {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgbaColor[0]
    data[i + 1] = rgbaColor[1]
    data[i + 2] = rgbaColor[2]
    data[i + 3] = rgbaColor[3]
  }
  return writePng(width, height, data)
}

function makeGrayscalePng(width = 4, height = 4, lum = 200) {
  // colorType=0 (grayscale) is valid PNG but rejected by detail.mjs:readPng until transcoded to RGBA.
  const crcTable = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c
  }
  const crc = (bytes) => {
    let c = -1
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 255] ^ (c >>> 8)
    return (c ^ -1) >>> 0
  }
  const chunk = (name, body) => {
    const out = Buffer.alloc(12 + body.length)
    out.writeUInt32BE(body.length, 0)
    out.write(name, 4, 'latin1')
    body.copy(out, 8)
    out.writeUInt32BE(crc(out.subarray(4, 8 + body.length)), 8 + body.length)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8
  head[9] = 0 // Grayscale
  const raw = Buffer.alloc((width + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0
    raw.fill(lum, y * (width + 1) + 1, (y + 1) * (width + 1))
  }
  return Uint8Array.from(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]))
}

function makeBoxGlb({ imageBytes, imageMimeType = 'image/png', useWebpExt = false } = {}) {
  // Clean closed box [x: -2.3..2.3, y: 0..1.6, z: -0.9..0.9]
  const p = [
    [-2.3, 0, -0.9], [2.3, 0, -0.9], [2.3, 1.6, -0.9], [-2.3, 1.6, -0.9],
    [-2.3, 0, 0.9], [2.3, 0, 0.9], [2.3, 1.6, 0.9], [-2.3, 1.6, 0.9],
  ]
  const pos = new Float32Array(p.flat())
  const norm = new Float32Array(p.flatMap(([x, y, z]) => {
    const l = Math.hypot(x, y - 0.8, z) || 1
    return [x / l, (y - 0.8) / l, z / l]
  }))
  const uv = new Float32Array(p.length * 2).fill(0.5)
  const idx = new Uint32Array([
    0, 3, 2, 0, 2, 1,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    2, 3, 7, 2, 7, 6,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ])

  const posB = new Uint8Array(pos.buffer)
  const normB = new Uint8Array(norm.buffer)
  const uvB = new Uint8Array(uv.buffer)
  const idxB = new Uint8Array(idx.buffer)
  const imgB = imageBytes ?? makeTestPng()
  const imgPad = (4 - (imgB.length % 4)) % 4
  const totalBin = posB.length + normB.length + uvB.length + idxB.length + imgB.length + imgPad

  const oNorm = posB.length
  const oUv = oNorm + normB.length
  const oIdx = oUv + uvB.length
  const oImg = oIdx + idxB.length

  const tex = useWebpExt
    ? { extensions: { KHR_texture_webp: { source: 0 } } }
    : { source: 0 }

  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
        indices: 3,
        material: 0,
      }],
    }],
    materials: [{
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
      },
    }],
    textures: [tex],
    images: [{ bufferView: 4, mimeType: imageMimeType }],
    ...(useWebpExt ? { extensionsUsed: ['KHR_texture_webp'] } : {}),
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posB.length },
      { buffer: 0, byteOffset: oNorm, byteLength: normB.length },
      { buffer: 0, byteOffset: oUv, byteLength: uvB.length },
      { buffer: 0, byteOffset: oIdx, byteLength: idxB.length },
      { buffer: 0, byteOffset: oImg, byteLength: imgB.length },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [-2.3, 0, -0.9], max: [2.3, 1.6, 0.9] },
      { bufferView: 1, componentType: 5126, count: 8, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 8, type: 'VEC2' },
      { bufferView: 3, componentType: 5125, count: idx.length, type: 'SCALAR' },
    ],
    buffers: [{ byteLength: totalBin }],
  }

  const jRaw = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jPad = (4 - (jRaw.length % 4)) % 4
  const jLen = jRaw.length + jPad
  const totalLen = 12 + 8 + jLen + 8 + totalBin
  const out = new Uint8Array(totalLen)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, 0x46546c67, true)
  dv.setUint32(4, 2, true)
  dv.setUint32(8, totalLen, true)
  dv.setUint32(12, jLen, true)
  dv.setUint32(16, 0x4e4f534a, true)
  out.set(jRaw, 20)
  out.fill(0x20, 20 + jRaw.length, 20 + jLen)
  const binOff = 20 + jLen
  dv.setUint32(binOff, totalBin, true)
  dv.setUint32(binOff + 4, 0x004e4942, true)
  out.set(posB, binOff + 8)
  out.set(normB, binOff + 8 + oNorm)
  out.set(uvB, binOff + 8 + oUv)
  out.set(idxB, binOff + 8 + oIdx)
  out.set(imgB, binOff + 8 + oImg)
  return out
}

const tmp = mkdtempSync(join(tmpdir(), 'vw-gen-glb-'))
try {
  // 1. CLI parsing & secret resolution without leaking key strings.
  const parsed = parseGenerateCarGlbArgs([
    '--provider', 'rodin-v2',
    '--views', '/tmp/views',
    '--out', '/tmp/out.glb',
    '--fal-key-file', '/tmp/key.txt',
    '--flip-front',
    '--long', '184',
  ])
  assert.equal(parsed.provider, 'rodin-v2')
  assert.equal(parsed.viewsDir, '/tmp/views')
  assert.equal(parsed.out, '/tmp/out.glb')
  assert.equal(parsed.falKeyFile, '/tmp/key.txt')
  assert.equal(parsed.flipFront, true)
  assert.equal(parsed.long, 184)
  assert.equal(parsed.splitWheels, false)
  assert.equal(parsed.splitWheelsInput, null)

  // 1b. --split-wheels CLI flag parsing (standalone GLB + generation flag + --blender override) & Blender binary discovery.
  const splitStandalone = parseGenerateCarGlbArgs([
    '--split-wheels', '/tmp/raw-car.glb',
    '--out', '/tmp/split-out',
    '--blender', '/custom/blender',
  ])
  assert.equal(splitStandalone.splitWheels, true)
  assert.equal(splitStandalone.splitWheelsInput, '/tmp/raw-car.glb')
  assert.equal(splitStandalone.out, '/tmp/split-out')
  assert.equal(splitStandalone.blender, '/custom/blender')

  const splitEq = parseGenerateCarGlbArgs(['--split-wheels=/tmp/eq-car.glb', '--out-dir', '/tmp/eq-out'])
  assert.equal(splitEq.splitWheels, true)
  assert.equal(splitEq.splitWheelsInput, '/tmp/eq-car.glb')
  assert.equal(splitEq.outDir, '/tmp/eq-out')

  const splitBool = parseGenerateCarGlbArgs([
    '--provider', 'hunyuan3d-pro',
    '--views', '/tmp/views',
    '--out', '/tmp/car.glb',
    '--split-wheels',
  ])
  assert.equal(splitBool.splitWheels, true)
  assert.equal(splitBool.splitWheelsInput, null)

  const fakeHome = '/mock-home'
  assert.equal(
    findBlenderBinary({
      home: fakeHome,
      env: { PATH: '/usr/bin:/bin' },
      isExecutable: (p) => p === '/mock-home/.local/opt/blender/blender' || p === '/usr/bin/blender',
    }),
    '/mock-home/.local/opt/blender/blender',
    'prefers ~/.local/opt/blender/blender over PATH',
  )
  assert.equal(
    findBlenderBinary({
      home: fakeHome,
      env: { PATH: '/usr/bin:/bin' },
      isExecutable: (p) => p === '/mock-home/.local/bin/blender' || p === '/usr/bin/blender',
    }),
    '/mock-home/.local/bin/blender',
    'falls back to ~/.local/bin/blender before PATH',
  )
  assert.equal(
    findBlenderBinary({
      home: fakeHome,
      env: { PATH: '/usr/local/bin:/usr/bin' },
      isExecutable: (p) => p === '/usr/bin/blender',
    }),
    '/usr/bin/blender',
    'falls back to blender on PATH',
  )
  assert.equal(
    findBlenderBinary({
      explicitPath: '/opt/custom/blender',
      home: fakeHome,
      env: { PATH: '/usr/bin' },
      isExecutable: (p) => p === '/opt/custom/blender' || p === '/mock-home/.local/opt/blender/blender',
    }),
    '/opt/custom/blender',
    'explicit --blender path wins over defaults',
  )
  assert.equal(
    findBlenderBinary({ home: fakeHome, env: { PATH: '/usr/bin' }, isExecutable: () => false }),
    null,
    'returns null cleanly when no Blender binary exists',
  )

  const keyFile = join(tmp, 'secret.txt')
  writeFileSync(keyFile, 'fal_test_super_secret_12345\n')
  assert.equal(resolveFalKey({ keyFile, env: {} }), 'fal_test_super_secret_12345')
  assert.equal(resolveFalKey({ env: { FAL_KEY: 'env_key_abc' }, readKeyring: () => null }), 'env_key_abc')
  assert.equal(
    redactSecret('Authorization Key fal_test_super_secret_12345 failed', 'fal_test_super_secret_12345'),
    'Authorization Key [REDACTED_KEY] failed',
  )

  // 2. View encoding & payloads for all 3 providers (including pricing/format invariants).
  const viewsDir = join(tmp, 'views')
  rmSync(viewsDir, { recursive: true, force: true })
  const dummyPng = makeTestPng(2, 2)
  writeFileSync(join(tmp, 'dummy.png'), dummyPng)
  const vfs = ['front', 'rear', 'left', 'right', 'front-3q-left', 'front-3q-right']
  const { mkdirSync } = await import('node:fs')
  mkdirSync(viewsDir, { recursive: true })
  for (const name of vfs) writeFileSync(join(viewsDir, `${name}.png`), dummyPng)

  const views = loadViewDataUris(viewsDir)
  assert.ok(views.front.dataUri.startsWith('data:image/png;base64,'))

  const pHunyuan = buildProviderPayload('hunyuan3d-pro', views)
  assert.equal(pHunyuan.endpoint, 'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d')
  assert.equal('face_count' in pHunyuan.body, false, 'must omit face_count to avoid +$0.15 surcharge')
  assert.equal(pHunyuan.body.generate_type, 'Normal')
  assert.equal(pHunyuan.body.enable_pbr, true)
  assert.ok(pHunyuan.body.back_image_url && pHunyuan.body.left_front_image_url && pHunyuan.body.right_front_image_url)

  const pRodin = buildProviderPayload('rodin-v2', views, { prompt: 'Alpine White X3' })
  assert.equal(pRodin.endpoint, 'fal-ai/hyper3d/rodin/v2')
  assert.equal(pRodin.body.input_image_urls.length, 5)
  assert.equal(pRodin.body.geometry_file_format, 'glb')
  assert.equal(pRodin.body.quality_mesh_option, '500K Triangle')
  assert.equal(pRodin.body.prompt, 'Alpine White X3')

  const pTripo = buildProviderPayload('tripo-h31', views)
  assert.equal(pTripo.endpoint, 'tripo3d/h3.1/multiview-to-3d')
  assert.equal(pTripo.body.image_urls.length, 4)
  assert.equal(pTripo.body.quad, false, 'quad: false required so Tripo emits GLB instead of FBX')
  assert.equal(pTripo.body.pbr, true)

  const pTripo35 = buildProviderPayload('tripo-h35', views)
  assert.equal(pTripo35.endpoint, 'tripo3d/h3.5/multiview-to-3d')
  assert.equal(pTripo35.body.image_urls.length, 4)
  assert.equal(pTripo35.body.geometry_quality, 'detailed')
  assert.equal(pTripo35.body.texture_quality, 'detailed')
  assert.equal(pTripo35.body.orientation, 'default')
  assert.equal('quad' in pTripo35.body, false, 'tripo-h35 schema has no quad flag')
  const pTripo35Extreme = buildProviderPayload('tripo-h35', views, { textureQuality: 'extreme' })
  assert.equal(pTripo35Extreme.body.texture_quality, 'extreme')
  assert.equal(parseGenerateCarGlbArgs(['--texture-quality', 'extreme']).textureQuality, 'extreme')
  assert.throws(() => buildProviderPayload('tripo-h31', views, { textureQuality: 'extreme' }), /does not support/)
  assert.throws(() => buildProviderPayload('tripo-h35', views, { textureQuality: 'ultra' }), /Invalid --texture-quality/)
  assert.deepEqual(
    extractModelOutputUrls('tripo-h35', {
      model_urls: { pbr_model: { url: 'https://v3.fal.media/files/h35-pbr.glb' } },
      rendered_image: { url: 'https://v3.fal.media/files/h35-preview.png' },
    }),
    { glbUrl: 'https://v3.fal.media/files/h35-pbr.glb', previewUrl: 'https://v3.fal.media/files/h35-preview.png' },
  )

  // 3. Queue flow: X-Fal-Store-IO: 0, IN_QUEUE -> IN_PROGRESS -> COMPLETED, and error redaction.
  const calls = []
  let pollN = 0
  const mockFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET', headers: opts.headers ?? {} })
    if (url === 'https://queue.fal.run/fal-ai/hunyuan-3d/v3.1/pro/image-to-3d') {
      return new Response(JSON.stringify({
        request_id: 'req-123',
        status: 'IN_QUEUE',
        status_url: 'https://queue.fal.run/status/req-123',
        response_url: 'https://queue.fal.run/resp/req-123',
      }), { status: 200 })
    }
    if (url.endsWith('/status/req-123')) {
      pollN++
      return new Response(JSON.stringify({ status: pollN === 1 ? 'IN_PROGRESS' : 'COMPLETED' }), { status: 200 })
    }
    if (url.endsWith('/resp/req-123')) {
      return new Response(JSON.stringify({
        model_glb: { url: 'https://v3.fal.media/files/model.glb' },
        thumbnail: { url: 'https://v3.fal.media/files/thumb.png' },
      }), { status: 200 })
    }
    throw new Error(`unexpected URL ${url}`)
  }
  const qRes = await runFalQueue3d({
    endpoint: pHunyuan.endpoint,
    body: pHunyuan.body,
    falKey: 'fal_test_key_secret',
    fetchImpl: mockFetch,
    pollIntervalMs: 1,
  })
  assert.equal(calls[0].headers['X-Fal-Store-IO'], '0')
  assert.equal(calls[0].headers.Authorization, 'Key fal_test_key_secret')
  assert.deepEqual(extractModelOutputUrls('hunyuan3d-pro', qRes), {
    glbUrl: 'https://v3.fal.media/files/model.glb',
    previewUrl: 'https://v3.fal.media/files/thumb.png',
  })

  await assert.rejects(
    () => runFalQueue3d({
      endpoint: pRodin.endpoint,
      body: pRodin.body,
      falKey: 'super_secret_token_999',
      fetchImpl: async () => new Response('Bad token super_secret_token_999', { status: 401 }),
    }),
    (err) => !err.message.includes('super_secret_token_999') && err.message.includes('[REDACTED_KEY]'),
  )

  // 4. GLB PNG normalization (converting non-RGBA / KHR_texture_webp to standard 8-bit RGBA PNG readable by readGlb).
  const grayPng = makeGrayscalePng(4, 4, 210)
  assert.equal(isEngineReadablePng(grayPng), false, 'grayscale colorType=0 should require normalization')
  const rawGlb = makeBoxGlb({ imageBytes: grayPng, imageMimeType: 'image/webp', useWebpExt: true })
  const normalized = normalizeGlbImagesToPng(rawGlb)
  assert.equal(normalized.changed, true)
  assert.deepEqual(normalized.imageMimeTypes, ['image/png'])
  const { json: normJson } = parseGlbContainers(normalized.glbBytes)
  assert.equal(normJson.textures[0].source, 0)
  assert.equal(normJson.extensionsUsed, undefined)
  const loaded = readGlb(normalized.glbBytes, { hero: true })
  assert.ok(loaded.baseTex && loaded.baseTex.width === 4 && loaded.baseTex.height === 4)

  // 5. Offline inspectGlbAsset smoke test on a closed synthetic box GLB.
  const inspectGlbPath = join(tmp, 'test-box.glb')
  writeFileSync(inspectGlbPath, normalized.glbBytes)
  const { report, reportPath, sheetPath, normSheetPath } = inspectGlbAsset({
    glbPath: inspectGlbPath,
    outDir: tmp,
    stem: 'test-box',
  })
  assert.equal(report.triangleCount, 12)
  assert.equal(report.componentCount, 1)
  assert.equal(report.components[0].invalidEdges, 0)
  assert.equal(report.components[0].euler, 2)
  assert.equal(report.hasBaseTex, true)
  assert.ok(readFileSync(reportPath).length > 50)
  assert.ok(isEngineReadablePng(new Uint8Array(readFileSync(sheetPath))))
  assert.ok(isEngineReadablePng(new Uint8Array(readFileSync(normSheetPath))))

  // split_wheels_glb.py (#584): an axle with no 12-o'clock gap (a haunch over the tire) whose lobe chords all read
  // over 0.30 H (a low car: the contact patch widens them) takes the other axle's measured radius, not 0.218 H; adler's
  // rear read 0.0603 against 0.0726 at the front. Run under Python with Blender's modules stubbed.
  const probe = String.raw`
import sys, types, math, json
for name in ('bpy', 'bmesh', 'mathutils'):
    sys.modules[name] = types.ModuleType(name)
sys.modules['mathutils'].Vector = tuple
sys.path.insert(0, sys.argv[1])
import split_wheels_glb as S
class P(tuple):
    @property
    def z(self): return self[2]
H, L, R, lon_c = 0.2768, 0.98, 0.092, 0.2865
coords = [P((0.16 + 0.03 * k / 4, lon_c + R * math.cos(a / 180 * math.pi), -0.1383 + R + R * math.sin(a / 180 * math.pi)))
          for a in range(0, 360, 1) for k in range(5)]
chord = S.estimate_tire_radius_from_lobe(coords, 1.0, lon_c, -0.1383, 0.16, 0.19, H, L, 0, 1, 0.0, 0.0)
print(json.dumps({'chord': chord, 'pick': S.pick_tire_radius(chord, [0.0726, 0.0726], H), 'alone': S.pick_tire_radius(chord, [], H)}))
`
  const picked = JSON.parse(execFileSync('python3', ['-I', '-c', probe, join(import.meta.dirname, '../../tools/vehicle-colab')], { encoding: 'utf8' }))
  assert.equal(picked.chord, null, 'chords over 0.30 H are no estimate')
  assert.deepEqual(picked.pick, [0.0726, 'other axle'])
  assert.equal(picked.alone[1], 'default')

  console.log('generate-car-glb: ok (payloads, X-Fal-Store-IO:0, polling, key redaction, PNG normalization, Wasm inspect)')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
