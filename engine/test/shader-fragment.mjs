// Real raster parity, deliberately faulty metallic mask and paired pass timings (#1534).
// Set SHADER_FRAMES to a directory to keep the matched full-size PNGs.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { start } from './kit.mjs'
import { HUSK_PBR_WGSL } from '../page/husk-materials.ts'
import { compileShader, packParams } from '../shader/index.ts'
import { loadExampleShader } from '../shader/examples/index.ts'
import { fragmentShader, surfaceShader } from '../shader/fragment.ts'

// Independent oracles at the examples' defaults. The wet reference folds both
// guards into the saturating ramps and expands the fourth power by hand.
const paint = HUSK_PBR_WGSL + `
fn evaluate(s: Surface) -> vec4f {
  let rgb = huskApplyPaintTint(s.rgb, s.mask, vec4f(0.82, 0.14, 0.09, 1.0), 0.35);
  return vec4f(huskMetallicFlop(rgb, s.nv, s.metal, s.mask, 0.75), s.rough);
}`
const stone = `
fn evaluate(s: Surface) -> vec4f {
  let w = smoothstep(0.05, 0.45, s.mask) * (1.0 - smoothstep(0.35, 0.5, s.marking));
  let dark = s.rgb * (1.0 - vec3f(0.54, 0.52, 0.48) * w);
  let g = (1.0 - s.nv) * (1.0 - s.nv);
  let sheen = (vec3f(0.84, 0.90, 0.98) - dark) * (0.32 * g * g * w);
  return vec4f(dark + sheen, s.rough - (s.rough - 0.14) * w);
}`
const plain = 'fn evaluate(s: Surface) -> vec4f { return vec4f(s.rgb, s.rough); }'

function example(key, reference, poses) {
  const source = loadExampleShader(key)
  const start = performance.now()
  const program = compileShader(source)
  if (!program.ok) throw new Error(JSON.stringify(program.diagnostics))
  const code = fragmentShader(program)
  const result = {
    name: program.ir.name, code, compilerMs: performance.now() - start, poses,
    reference: surfaceShader(program.ir.name, reference),
    plain: surfaceShader(program.ir.name, plain),
    params: [...new Uint8Array(packParams(program.ir))],
  }
  if (key === 'bodyCoat') {
    const broken = compileShader(source.replace(' * step(0.5, paint_mask)', ''))
    if (!broken.ok) throw new Error(JSON.stringify(broken.diagnostics))
    result.broken = fragmentShader(broken)
    result.tintOnly = [...new Uint8Array(packParams(program.ir, { flop_strength: 0 }))]
  }
  return result
}

// Independent analytic reference. The 2x2 ink texels below are sRGB bytes.
// Decode each corner before blending. The mask uses straight byte fractions.
const linear = byte => {
  const c = byte / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
const rgb = bytes => `vec3f(${bytes.map(linear).join(', ')})`
const ink = [[8, 64, 144], [240, 96, 16], [48, 192, 176], [128, 40, 104]]
const mip = [96, 144, 64]
function tile(level, nearest) {
  const source = loadExampleShader('printedTile')
  const start = performance.now()
  const program = compileShader(nearest ? source.replace('color linear', 'color nearest') : source)
  if (!program.ok) throw new Error(JSON.stringify(program.diagnostics))
  const code = fragmentShader(program)
  const compilerMs = performance.now() - start
  const reference = `
fn evaluate(s: Surface, uv: vec2f) -> vec4f {
  let cell = step(vec2f(0.5), uv);
  let mask = select(select(0.0, 128.0/255.0, cell.x > 0.0),
                    select(64.0/255.0, 1.0, cell.x > 0.0), cell.y > 0.0);
  let f = ${nearest ? 'cell' : 'saturate(2.0 * uv - 0.5)'};
  let top = mix(${rgb(ink[0])}, ${rgb(ink[1])}, f.x);
  let bottom = mix(${rgb(ink[2])}, ${rgb(ink[3])}, f.x);
  let color = ${level ? rgb(mip) : 'mix(top, bottom, f.y)'};
  return select(vec4f(s.rgb, s.rough), vec4f(color, mask), mask > 0.0);
}`
  const result = {
    name: `tile-${nearest ? 'nearest' : 'linear'}-mip${level}`, code, compilerMs,
    maps: program.ir.textures, poses: [[0, [-0.45, 0.7, 1]]],
    params: [...new Uint8Array(packParams(program.ir, { level }))],
    reference: surfaceShader('printed_tile', reference),
    plain: surfaceShader('printed_tile', plain.replace('s: Surface', 's: Surface, uv: vec2f')),
  }
  if (!nearest && !level) {
    // A second sRGB decode of already linear values must visibly fail.
    const broken = compileShader(source.replace('roughness = coverage',
      'albedo = srgb(albedo.r, albedo.g, albedo.b) roughness = coverage'))
    if (!broken.ok) throw new Error(JSON.stringify(broken.diagnostics))
    result.broken = fragmentShader(broken)
  }
  return result
}

const scenes = [
  tile(0, false), tile(0, true), tile(1, false),
  example('bodyCoat', paint, [[0, [-0.45, 0.7, 1]]]),
  example('wetSurface', stone, [[0.89, [0.42, 1, -0.1]], [1.39, [0.1, 0.4, -1]]]),
]
const frames = process.env.SHADER_FRAMES
const { url, page: open, check, finish } = await start()
try {
  const page = await open()
  const harness = url + '/fragment.html'
  await page.route(harness, route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Shader fixture</title>',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
  }))
  for (const file of ['offscreen', 'textures']) await page.route(url + '/' + file + '.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: stripTypeScriptTypes(readFileSync(new URL(`../shader/${file}.ts`, import.meta.url), 'utf8')),
  }))
  await page.goto(harness)
  const report = await page.evaluate(async ({ scenes, save, ink, mip }) => {
    const { createFixture, width, height } = await import('/offscreen.js')
    const adapter = await navigator.gpu.requestAdapter()
    if (!adapter) throw new Error('WebGPU adapter unavailable')
    const timestamps = adapter.features.has('timestamp-query')
    const device = await adapter.requestDevice({ requiredFeatures: timestamps ? ['timestamp-query'] : [] })
    const { vendor, architecture, description, isFallbackAdapter } = adapter.info
    device.pushErrorScope('validation')
    const stage = createFixture(device)
    const { bindTextures } = await import('/textures.js')
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    const color = device.createTexture({ size: [2, 2], format: 'rgba8unorm-srgb', usage, mipLevelCount: 2 })
    const stencil = device.createTexture({ size: [2, 2], format: 'r8unorm', usage })
    const wrong = device.createTexture({ size: [2, 2], format: 'rgba8unorm', usage })
    const array = device.createTexture({ size: [2, 2, 2], format: 'r8unorm', usage })
    const copyOnly = device.createTexture({ size: [2, 2], format: 'r8unorm', usage: GPUTextureUsage.COPY_DST })
    const inputs = { stencil, ink: color } // opposite to declaration order
    const rejected = []
    const tileMaps = scenes.find(scene => scene.maps).maps
    for (const [input, reason] of [
      [{ stencil }, 'missing'], [{ ...inputs, extra: stencil }, 'Unexpected'],
      [{ stencil, ink: wrong }, 'rgba8unorm-srgb'], [{ ink: color, stencil: color }, 'r8unorm'],
      [{ ink: color, stencil: array }, 'single-sampled 2D'], [{ ink: color, stencil: copyOnly }, 'TEXTURE_BINDING'],
    ]) {
      try { await bindTextures(device, tileMaps, input) }
      catch (e) {
        if (!e.message.includes(reason)) throw e
        rejected.push(reason)
      }
    }
    wrong.destroy()
    array.destroy()
    copyOnly.destroy()
    device.queue.writeTexture({ texture: color }, new Uint8Array(ink.flatMap(c => [...c, 255])), { bytesPerRow: 8 }, [2, 2])
    device.queue.writeTexture({ texture: color, mipLevel: 1 }, new Uint8Array([...mip, 255]), {}, [1, 1])
    device.queue.writeTexture({ texture: stencil }, new Uint8Array([0, 128, 64, 255]), { bytesPerRow: 2 }, [2, 2])

    const images = {}, results = [], timings = []
    function keep(name, frame) {
      if (!save) return
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      canvas.getContext('2d').putImageData(new ImageData(frame.lit, width, height), 0, 0)
      images[name] = canvas.toDataURL().split(',')[1]
    }

    function compareTile(actual, reference, before) {
      let error = 0, maskError = 0, litError = 0, unprinted = 0, drift = 0, printed = 0
      for (let i = 0; i < before.material.length; i += 4) {
        if (!before.masks[i + 3]) continue
        const blank = before.material[i + 3] === reference.material[i + 3]
        if (blank) unprinted++
        else printed++
        for (let c = i; c < i + 4; c++) {
          const delta = Math.abs(actual.material[c] - reference.material[c])
          if (c === i + 3) maskError = Math.max(maskError, delta)
          else error = Math.max(error, delta)
          if (blank && actual.material[c] !== before.material[c]) drift++
          litError = Math.max(litError, Math.abs(actual.lit[c] - reference.lit[c]))
        }
      }
      return { error, maskError, litError, unprinted, drift, printed }
    }

    function compare(actual, reference, before, tint) {
      const m = new Float16Array(before.masks.buffer, before.masks.byteOffset, before.masks.length)
      const stats = {
        error: 0, litError: 0, drift: 0, trim: 0, dry: 0, marking: 0, boundary: 0,
        tintDrift: 0, tinted: 0, metallic: 0, edge: 0, visible: 0, smooth: 0, grazing: 0,
      }
      for (let i = 0; i < m.length; i += 4) {
        let delta = 0, visible = 0
        for (let c = i; c < i + 4; c++) {
          if (actual.masks[c] !== before.masks[c] || reference.masks[c] !== before.masks[c]) throw new Error('Mask mismatch')
          stats.error = Math.max(stats.error, Math.abs(actual.material[c] - reference.material[c]))
          stats.litError = Math.max(stats.litError, Math.abs(actual.lit[c] - reference.lit[c]))
          visible = Math.max(visible, Math.abs(actual.lit[c] - before.lit[c]))
          delta = Math.max(delta, Math.abs(actual.material[c] - before.material[c]))
        }
        if (!m[i + 3]) continue
        const mask = m[i], marking = m[i + 1], nv = m[i + 2]
        if (nv < 0.25) stats.grazing++
        if (tint ? mask < 0.5 : mask <= 0.05 || marking >= 0.5) {
          if (tint) stats.trim++
          else if (marking >= 0.5 && mask > 0.45) stats.marking++
          else if (mask === 0) stats.dry++
          // Equivalent arithmetic can round either way at an sRGB quantization boundary.
          if (delta !== 0 || visible > 1) stats.drift++
        }
        if (tint && mask === 1 && tint.material[i] > before.material[i] + 0.1) stats.tinted++
        if (tint && mask === 0.5) {
          stats.boundary++
          for (let c = i; c < i + 4; c++) if (tint.material[c] !== before.material[c]) stats.tintDrift++
          if (nv < 0.35 && delta > 0.01) stats.metallic++
        }
        if (!tint && marking === 0.5 && mask > 0.45) stats.boundary++
        if (visible >= 8) {
          stats.visible++
          if (tint ? mask > 0.51 && mask < 0.65 : marking > 0.35 && marking < 0.5) stats.edge++
          if (!tint && actual.material[i + 3] < before.material[i + 3] - 0.5) stats.smooth++
        }
      }
      return stats
    }

    const median = a => {
      a.sort((x, y) => x - y)
      const mid = a.length / 2
      return (a[mid - 1] + a[mid]) / 2
    }
    for (const scene of scenes) {
      const params = new Uint8Array(scene.params).buffer
      const maps = scene.maps && await bindTextures(device, scene.maps, inputs)
      const comparePixels = maps ? compareTile : compare
      const generated = await stage.compile(scene.code, params, maps)
      const reference = await stage.compile(scene.reference, params)
      const plain = await stage.compile(scene.plain, params)
      for (const [i, [angle, light]] of scene.poses.entries()) {
        stage.pose(angle, light)
        const id = scene.name + '-' + i
        const before = await stage.capture(plain)
        const ref = await stage.capture(reference)
        const actual = await stage.capture(generated)
        const tint = scene.tintOnly && await stage.capture(await stage.compile(scene.code, new Uint8Array(scene.tintOnly).buffer))
        results.push({ id, ...comparePixels(actual, ref, before, tint) })
        if (id === 'wet_surface-0') {
          // The old linear grain repeated every four texels (~9 px at this depth).
          const variation = lag => {
            let sum = 0
            for (let y = 194; y < 214; y++) for (let x = 212; x < 345; x++) {
              const p = 4 * (y * width + x)
              sum += Math.abs(before.material[p] - before.material[p + 4 * lag])
            }
            return sum
          }
          if (variation(9) < 0.6 * variation(5)) throw new Error('Stone grain repeats every four texels')
        }
        keep(id + '-before', before)
        keep(id + '-reference', ref)
        keep(id + '-generated', actual)
        if (scene.broken) {
          const broken = await stage.capture(await stage.compile(scene.broken, params, maps))
          results.push({ id: maps ? 'tile-broken' : 'broken', ...comparePixels(broken, ref, before, tint) })
          keep(id + '-broken', broken)
        }
      }
      stage.pose(...scene.poses[0])
      const a = [], b = [], ratios = []
      for (let i = -4; i < 16; i++) {
        const first = await stage.measure(i % 2 ? reference : generated)
        const last = await stage.measure(i % 2 ? generated : reference)
        if (i < 0) continue
        a.push(i % 2 ? last : first)
        b.push(i % 2 ? first : last)
        ratios.push(a[i] / b[i])
      }
      timings.push({ name: scene.name, compilerMs: scene.compilerMs, coldMs: [generated.compileMs, reference.compileMs],
        warmMs: [median(a), median(b)], pairedRatio: median(ratios) })
    }
    color.destroy()
    stencil.destroy()
    stage.destroy()
    const error = await device.popErrorScope()
    device.destroy()
    if (error) throw new Error(error.message)
    return { adapter: { vendor, architecture, description, isFallbackAdapter, timestamps }, images, results, timings, rejected }
  }, { scenes, save: Boolean(frames), ink, mip })
  console.log('adapter', report.adapter)
  if (frames) {
    mkdirSync(frames, { recursive: true })
    for (const [name, data] of Object.entries(report.images)) writeFileSync(join(frames, name + '.png'), Buffer.from(data, 'base64'))
  }
  check(report.rejected.length === 6, 'missing, extra, wrong format, array and copy-only textures rejected before draw')
  for (const r of report.results) {
    console.log(r.id, JSON.stringify(r))
    if (r.id.startsWith('tile-')) {
      check(r.drift === 0 && r.unprinted > 0 && r.printed > 0, r.id + ' masked branch preserves the unprinted surface')
      check(r.maskError < 1e-6, r.id + ' linear mask byte fractions survive sampling')
      // Allow for hardware sRGB lookup and subtexel interpolation precision.
      const matches = r.error <= 0.005 && r.litError <= 3
      if (r.id === 'tile-broken') check(!matches && r.error > 0.1, 'double sRGB conversion fails pixel comparison')
      else check(matches, r.id + ' matches analytical clamped UV and mip reference')
      continue
    }
    const parity = r.error <= 2e-6 && r.litError <= 1
    if (r.id === 'broken') {
      check(!parity && r.drift > 0 && r.error > 0.01, 'missing metallic mask fails parity and changes trim')
      continue
    }
    check(parity, r.id + ' material and lit parity')
    check(r.drift === 0 && r.boundary > 0, r.id + ' protected pixels unchanged, exact boundary present')
    check(r.visible > 0 && r.edge > 0, r.id + ' visible changes include painted edges')
    if (r.id.startsWith('body')) {
      check(r.trim > 0 && r.grazing > 0 && r.tinted > 0 && r.tintDrift === 0 && r.metallic > 0, 'trim present, 0.5 excludes tint but admits grazing metallic response')
    } else {
      check(r.dry > 0 && r.marking > 0 && r.smooth > 0, r.id + ' dry stone, wet markings and visibly smoother wet stone')
    }
  }
  check(report.results.some(r => r.id === 'wet_surface-1' && r.grazing > 0), 'grazing slab')
  check(report.timings.every(t => t.warmMs.every(ms => ms > 0) && Number.isFinite(t.pairedRatio)), 'both warm measurements valid')
  console.log('cold and warm ms [generated, reference], 4 warmups + 16 AB/BA pairs', report.timings)
} catch (e) {
  check(false, e.stack)
}
await finish('shader-fragment')
