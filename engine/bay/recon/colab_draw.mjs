// The machine's half of colab_draw.py (#1867): draws the game with headless Chrome on a Colab GPU. It runs there, not here.
//
//   node colab_draw.mjs adapter                         # which GPU a page gets, and whether a drawn canvas can be read
//   node colab_draw.mjs shot FILE.json OUT DIST BUILD.json HOUR   # one shot file in one browser
//
// DIST holds part of a build. BUILD.json lists every path of the whole one, so a path that is missing only here is
// told apart from one the build never had. A picture drawn while such a file was missing is deleted: the page may
// have left something out without a word.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** What is wrong with an adapter, or null for a real NVIDIA card. A software one draws the same page on the CPU. */
export function refuse(a) {
  if (!a) return 'the page got no WebGPU adapter'
  const said = `${a.vendor} ${a.architecture} ${a.device} ${a.description}`.toLowerCase()
  if (a.fallback || /swiftshader|llvmpipe|lavapipe|software|basic render/.test(said)) return `a software adapter (${said.trim()})`
  return a.vendor?.toLowerCase() === 'nvidia' ? null : `not the NVIDIA card (${said.trim()})`
}

/** Watches what a page asks of the host: `asked` is in the build, `missing` of those is not here. */
export function watch(dist, build, now = Date.now) {
  const whole = new Set(build), asked = new Set(), missing = new Set()
  let last = now()
  return {
    asked, missing,
    /** How long ago (ms) the last new one was found missing. */
    quiet: () => now() - last,
    /** For `plain`'s `fail`: 404 for what is missing here, nothing for the rest. */
    fail: (path) => {
      const rel = path.replace(/^\/+/, '')
      if (!whole.has(rel)) return null
      asked.add(rel)
      if (existsSync(join(dist, rel))) return null
      if (!missing.has(rel)) last = now()      // a page asks again and again for what it did not get
      missing.add(rel)
      return 404
    },
  }
}

/**
 * The kit's Chrome, for a machine with no screen. NVIDIA's driver offers no VK_EXT_headless_surface there, so without
 * `--disable-vulkan-surface` Vulkan does not start and the page gets SwiftShader. With it a fresh browser answers its
 * first `requestAdapter` with null, every time, and every later one with the card. The game asks once, so a blank page
 * asks before it. (kit.mjs warns that the flag breaks reading the canvas on Mesa. Here `toDataURL` reads it right,
 * which `adapter` checks on every run.)
 */
async function launch() {
  const { CHROME, launchChrome } = await import('../../test/kit.mjs')
  const browser = await launchChrome({ ...CHROME, args: [...CHROME.args, '--disable-vulkan-surface'] })
  const server = createServer((_, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<canvas></canvas>') })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.evaluate(async () => { for (let i = 0; i < 10 && !await navigator.gpu?.requestAdapter(); i++) await new Promise((r) => setTimeout(r, 200)) })
  await page.close()
  server.close()
  return browser
}

async function adapter() {
  const server = createServer((_, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<canvas width=64 height=64></canvas>') })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const browser = await launch()
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${server.address().port}/`)
    const got = await page.evaluate(async () => {
      const a = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
      if (!a) return null
      const device = await a.requestDevice(), i = a.info, canvas = document.querySelector('canvas'), ctx = canvas.getContext('webgpu')
      const format = navigator.gpu.getPreferredCanvasFormat()
      ctx.configure({ device, format })
      const module = device.createShaderModule({ code: '@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i & 1) * 4 - 1, f32(i >> 1) * 4 - 1, 0, 1); } @fragment fn f() -> @location(0) vec4f { return vec4f(1, 0.5, 0, 1); }' })
      const pipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module }, fragment: { module, targets: [{ format }] } })
      const enc = device.createCommandEncoder(), pass = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] })
      pass.setPipeline(pipeline); pass.draw(3); pass.end(); device.queue.submit([enc.finish()])
      const img = new Image()
      img.src = canvas.toDataURL('image/png'); await img.decode()
      const flat = document.createElement('canvas').getContext('2d')
      flat.drawImage(img, 0, 0)
      const limits = {}
      for (const k of ['maxTextureDimension2D', 'maxBufferSize', 'maxStorageBufferBindingSize', 'maxComputeInvocationsPerWorkgroup', 'maxStorageBuffersPerShaderStage']) limits[k] = a.limits[k]
      return { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description, fallback: Boolean(i.isFallbackAdapter), limits, features: [...a.features].sort(), pixel: [...flat.getImageData(20, 20, 1, 1).data] }
    })
    const no = refuse(got) ?? (got.pixel.every((v, k) => Math.abs(v - [255, 128, 0, 255][k]) < 3) ? null : `a triangle came back as ${got.pixel}`)
    console.log(JSON.stringify({ ...got, chrome: browser.version(), refused: no }))
    return no ? 2 : 0
  } finally { await browser.close(); server.close() }
}

async function shot(file, out, dist, buildFile, hour) {
  const { photographShots } = await import('./photograph.mjs')
  const raw = JSON.parse(readFileSync(file, 'utf8')), name = basename(file, '.json')
  const seen = watch(dist, JSON.parse(readFileSync(buildFile, 'utf8'))), began = Date.now()
  mkdirSync(out, { recursive: true })
  const pictures = (Array.isArray(raw) ? raw : raw.shots).map((s) => basename(String(s.name)))
  const end = (error, results = []) => {
    const no = error ?? results.map((r) => refuse(r.sidecar.adapter)).find(Boolean) ?? null
    const bad = no || seen.missing.size
    if (bad) for (const p of pictures) for (const end of ['png', 'json', 'depth', 'cells.bin']) rmSync(join(out, `${p}.${end}`), { force: true })
    writeFileSync(join(out, `${name}.run`), JSON.stringify({
      ok: !bad, error: no, seconds: (Date.now() - began) / 1000, pictures, adapter: results[0]?.sidecar.adapter ?? null,
      asked: [...seen.asked].sort(), missing: [...seen.missing].sort(),
    }))
    // The browser is closed by Playwright as this process ends.
    process.exit(bad ? 3 : 0)
  }
  // With something missing the page may wait for it for ever. Once it asks for nothing new, the list is complete for this round.
  setInterval(() => { if (seen.missing.size && seen.quiet() > 8000) end('files are missing') }, 500).unref()
  try { end(null, await photographShots(Array.isArray(raw) ? raw : raw.shots, { outDir: out, distDir: dist, hour: Number(hour), timeout: 240_000, launch, host: { fail: seen.fail } })) }
  catch (e) { end(e.message) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [what, ...rest] = process.argv.slice(2)
  if (what === 'adapter') process.exitCode = await adapter()
  else if (what === 'shot' && rest.length === 5) await shot(...rest)
  else { console.error('colab_draw.mjs adapter | shot FILE.json OUT DIST BUILD.json HOUR'); process.exitCode = 2 }
}
