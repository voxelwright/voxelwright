// The hardware parts on one board: every part in every state, drawn by the kit's CSS on the left and by the
// WebGPU pass on the right, in the finishes asked for. One picture a part, at twice size, to hold beside a design.
//   node services/deploy/parts-bench.mjs --out <dir> [--part key,lamp] [--finish obsidian-walnut,glossy-white-ceramic]
//   node services/deploy/parts-bench.mjs --out <dir> --html      only the page, to open in a browser
// It also measures every legend against the pixels drawn under it, on both sides, and exits 1 under 4.5:1.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HARDWARE_PRESETS } from '../../engine/kit/src/core/hardware-theme.js'
import { HARDWARE_CSS_FILES } from '../../engine/kit/tools/css.mjs'

const here = dirname(fileURLToPath(import.meta.url)), repo = join(here, '../..')
const cap = (label, corner) => `<span class="vx-craft-cap">${corner ? `<span class="vx-craft-corner">${corner}</span>` : ''}<span class="vx-craft-legend">${label}</span></span>`
const key = (label, { corner = '', attrs = '', led = false } = {}) => `<button type="button" class="vx-craft-key" ${attrs}>${cap(label, corner)}${led ? '<i class="vx-craft-led"></i>' : ''}</button>`
const PRESSED = 'style="--vx-press:1" data-vx-press="1"'
const UPRIGHT = 'aria-orientation="vertical"'
const dial = (at) => `<span class="vx-craft-range vx-craft-dial" style="--vx-craft-position:${at}"><input type="range" value="${at * 100}" aria-label="Light"><span class="vx-craft-dial-face"></span><span class="vx-craft-dial-well"><span class="vx-craft-knob"></span></span></span>`
const toggle = (on, attrs = '') => `<label class="vx-craft-toggle"><input type="checkbox" role="switch"${on ? ' checked' : ''} ${attrs}><span class="vx-craft-toggle-slot"><span class="vx-craft-paddle"><i class="vx-craft-led"></i></span></span>${on ? 'On' : 'Off'}</label>`
const range = (kind, at, attrs = '', size = '') => `<span class="vx-craft-range ${kind}" style="--vx-craft-position:${at};${size}"><input type="range" value="${at * 100}" aria-label="Level" ${attrs}><span class="vx-craft-track"><span class="${kind ? 'vx-craft-cylinder' : 'vx-craft-fader-thumb'}"></span></span></span>`

/** Each part's specimens. A lane that adds a part or a state adds it here, so it is looked at in every finish. */
export const PARTS = {
  key: ['', 'data-vx-kind="main"'].map((kind) => `<div class="row">${key(kind ? 'Play now' : 'Read', { corner: kind ? 'P' : '1', attrs: kind })}${key(kind ? 'Play now' : 'Read', { corner: kind ? 'P' : '1', attrs: `${kind} ${PRESSED}` })}${key(kind ? 'Play now' : 'Read', { corner: kind ? 'P' : '1', attrs: `${kind} disabled` })}</div>`).join('')
    + `<div class="row big">${key('Play now', { corner: 'P', attrs: 'data-vx-kind="main"' })}${key('GitHub ↗', { corner: '2' })}</div>
<div class="row">${['#c47c3c', '#3a95ac', '#aa86c9', '#da5b35'].map((c, i) => key(['Amber', 'Tide', 'Lilac', 'Ember'][i], { attrs: `data-cap style="--cap:${c}" aria-pressed="${i === 1}"`, led: true })).join('')}</div>
<div class="row tiny">${key('Play', { attrs: 'data-vx-kind="main"' })}${key('Read')}${key('Read', { attrs: PRESSED })}${key('Read', { attrs: 'disabled' })}${key('Tide', { attrs: 'data-cap style="--cap:#3a95ac"' })}</div>`,
  lamp: `<div class="row"><span class="vx-craft-lamp" data-on><span class="vx-craft-dome"><i></i></span>On</span><span class="vx-craft-lamp"><span class="vx-craft-dome"><i></i></span>Off</span>
<span class="vx-craft-state" data-on>Engine · online</span><span class="vx-craft-state">Engine · offline</span></div>
<div class="row"><i class="vx-craft-led" data-on style="inline-size:90px;block-size:5px"></i><i class="vx-craft-led" style="inline-size:90px;block-size:5px"></i></div>
<div class="row">${[1, 0].map((on) => `<i class="vx-craft-led"${on ? ' data-on' : ''} style="inline-size:5px;block-size:44px"></i>`).join('')}${[1, 0].map((on) => `<i class="vx-craft-led"${on ? ' data-on' : ''} style="inline-size:26px;block-size:3px"></i>`).join('')}${[1, 0].map((on) => `<i class="vx-craft-led"${on ? ' data-on' : ''} style="inline-size:9px;block-size:9px;border-radius:50%"></i>`).join('')}
<span class="vx-craft-vu" style="inline-size:200px">${[9, 12].map((n) => `<span class="vx-craft-vu-row">${Array.from({ length: 13 }, (_, i) => `<i class="vx-craft-led" data-vx-zone="${i < 8 ? 'emerald' : i < 11 ? 'amber' : 'vermilion'}"${i < n ? ' data-on' : ''}></i>`).join('')}</span>`).join('')}</span></div>
<div class="row"><span class="vx-craft-meter" style="inline-size:210px">${Array.from({ length: 12 }, (_, i) => `<i${i < 8 ? ' data-on' : ''}></i>`).join('')}</span><span class="vx-craft-meter" style="inline-size:120px">${'<i></i>'.repeat(12)}</span></div>`,
  segments: `<div class="row"><div class="vx-craft-strip">${['Off', 'Steady', 'Spectrum'].map((s, i) => `<button type="button" class="vx-craft-seg" aria-pressed="${i === 1}">${s}</button>`).join('')}</div></div>
<div class="row"><div class="vx-craft-strip">${Object.entries({ 'obsidian-walnut': 'Obsidian', 'atomic-purple': 'Purple', 'atomic-jade': 'Jade', 'glossy-white-ceramic': 'Ceramic' }).map(([v, s], i) => `<button type="button" class="vx-craft-seg" value="${v}" aria-pressed="${!i}">${s}</button>`).join('')}</div></div>
<div class="row"><div style="inline-size:190px"><a class="vx-craft-link" aria-current="page">All Notes<span class="vx-craft-count">5</span></a><a class="vx-craft-link">Hardware UI<span class="vx-craft-count">3</span></a></div></div>`,
  dial: `<div class="row">${dial(0)}${dial(0.5)}${dial(1)}<span class="vx-craft-knob-mount"><span class="vx-craft-dial-face"></span><span class="vx-craft-knob" style="--vx-craft-position:.86"></span></span>
<span style="zoom:2.4">${dial(0.4)}</span></div>`,
  slide: `<div class="row">${toggle(true)}${toggle(false)}${toggle(true, 'disabled')}<span style="zoom:2.4">${toggle(true)}</span></div>
<div class="row"><div style="inline-size:320px">${range('', 0.4)}${range('', 0)}${range('', 1, 'disabled')}${range('vx-craft-roller', 0.6)}${range('vx-craft-roller', 0.1)}</div>
${range('', 0.6, UPRIGHT, 'block-size:180px')}${range('vx-craft-roller', 0.6, UPRIGHT, 'block-size:180px')}${range('vx-craft-roller', 0.3, UPRIGHT, 'block-size:90px')}</div>`,
  module: `<div class="vx-craft-module" style="padding:22px 24px"><p class="vx-craft-title">Module</p><p class="vx-craft-label">Etched label</p><div class="vx-craft-well" style="padding:12px">A well <span class="vx-craft-tag">Tag</span></div></div>`,
  swatch: `<div class="row">${['walnut-bronze', 'graphite-walnut', 'forged-carbon', 'glazed-ceramic', 'jade-poly', 'purple-poly'].map((s, i) => `<button type="button" class="vx-craft-swatch" style="inline-size:72px" aria-pressed="${i === 1}"><span class="vx-craft-swatch-bore"><i data-sample="${s}"></i></span>${s.split('-')[0]}</button>`).join('')}</div>`,
  display: `<div class="row"><div class="vx-craft-display" style="inline-size:240px;block-size:74px;padding:10px">FIELD SCOPE / 01</div></div>`,
  octagon: `<div class="row"><a class="vx-craft-octagon" data-vx-hw="touch-glass"><span>Prev</span></a><a class="vx-craft-octagon" data-lit data-vx-hw="touch-glass"><span>Index</span></a><a class="vx-craft-octagon" aria-disabled="true" data-vx-hw="touch-glass"><span>Next</span></a></div>`,
  window: `<div class="vx-craft-cheeks"><div class="vx-craft-window" style="block-size:120px;padding:20px;box-sizing:border-box">Glass</div></div>`,
}

const kebab = (k) => k.replace(/[A-Z]/g, (l) => '-' + l.toLowerCase())
export function benchHtml(finish, parts = Object.keys(PARTS)) {
  const { build } = HARDWARE_PRESETS[finish]
  const attrs = Object.entries(build).map(([k, v]) => ` data-vx-${kebab(k)}="${v}"`).join('')
  const style = `--vx-craft-led:${build.lightingColor};--vx-craft-brightness:${build.lightingBrightness}`
  const board = (gpu) => `<main class="board" data-vx-surface="hardware"${attrs}${gpu ? ' data-vx-gpu-ready' : ''} style="${style}">${parts.map((p) => `<section data-part="${p}">${PARTS[p]}</section>`).join('')}</main>`
  const css = ['_kit.css', ...HARDWARE_CSS_FILES].map((f) => readFileSync(join(repo, 'engine/kit/css', f), 'utf8')).join('\n')
  return `<!doctype html><meta charset="utf-8"><title>Parts · ${finish}</title><style>${css}
body { margin: 0; display: grid; grid-template-columns: 560px 560px; background: #000; }
.board { box-sizing: border-box; padding: 24px; background: var(--vx-craft-panel), var(--vx-craft-chassis); color: var(--vx-craft-ink); --vx-font: system-ui, sans-serif; font: 14px/1.4 var(--vx-font); }
.board > section { padding: 18px 0; border-block-end: 1px solid var(--vx-craft-line); display: grid; gap: 16px; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 16px; } .wide > * { inline-size: 320px; }
.row > .vx-craft-key { min-inline-size: 100px; min-block-size: 50px; --vx-craft-facet: 6px; } .tiny > .vx-craft-key { min-block-size: 28px; min-inline-size: 54px; --vx-craft-facet: 3px; } .big > .vx-craft-key { min-inline-size: 160px; min-block-size: 82px; --vx-craft-facet: 9px; }
</style><body>${board(false)}${board(true)}<script type="module" src="gpu.js"></script>`
}

/**
 * In the page: every printed word of a part that can be used, with its contrast against what is drawn under it.
 * `shot` is the page with its words hidden, so a gradient, a lamp or a shader counts as the eye gets it. The figure
 * is the tenth percentile over the word's own box: a highlight a few pixels wide does not decide it.
 */
async function legendContrast(shot) {
  const img = new Image(); img.src = shot; await img.decode()
  const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height }), c = canvas.getContext('2d', { willReadFrequently: true })
  c.drawImage(img, 0, 0)
  const dot = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })
  const lin = (v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  const lum = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  const scale = img.width / innerWidth, found = []
  for (const board of document.querySelectorAll('.board')) {
    const words = document.createTreeWalker(board, NodeFilter.SHOW_TEXT)
    for (let node; (node = words.nextNode());) {
      const el = node.parentElement, text = node.data.trim()
      if (!text || el.closest(':disabled, [aria-disabled="true"], label:has(:disabled)')) continue
      const range = document.createRange(); range.selectNodeContents(node)
      const box = range.getBoundingClientRect(), style = getComputedStyle(el)
      if (box.width < 1 || style.visibility === 'hidden') continue
      let alpha = 1
      for (let e = el; e && e !== board; e = e.parentElement) alpha *= +getComputedStyle(e).opacity
      dot.clearRect(0, 0, 1, 1); dot.fillStyle = style.color; dot.fillRect(0, 0, 1, 1)
      const [r, g, b, a] = dot.getImageData(0, 0, 1, 1).data, ink = alpha * a / 255
      const { data } = c.getImageData(Math.round(box.x * scale), Math.round((box.y + scrollY) * scale), Math.max(1, Math.round(box.width * scale)), Math.max(1, Math.round(box.height * scale)))
      const ratios = []
      for (let i = 0; i < data.length; i += 4) {
        const under = lum(data[i], data[i + 1], data[i + 2]), over = lum(...[r, g, b].map((v, k) => v * ink + data[i + k] * (1 - ink)))
        ratios.push((Math.max(under, over) + 0.05) / (Math.min(under, over) + 0.05))
      }
      ratios.sort((x, y) => x - y)
      found.push({ side: board.hasAttribute('data-vx-gpu-ready') ? 'WebGPU' : 'CSS', part: el.closest('[data-part]').dataset.part, text, where: el.className || el.tagName.toLowerCase(), ratio: ratios[Math.floor(ratios.length / 10)] })
    }
  }
  return found
}

const arg = (name) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : undefined }
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = resolve(arg('out') ?? '')
  if (!arg('out')) { console.error('usage: parts-bench.mjs --out <dir> [--part a,b] [--finish a,b] [--html]'); process.exit(1) }
  const parts = arg('part')?.split(',') ?? Object.keys(PARTS), finishes = arg('finish')?.split(',') ?? Object.keys(HARDWARE_PRESETS)
  for (const p of parts) if (!PARTS[p]) throw new Error(`no part ${p}: ${Object.keys(PARTS).join(', ')}`)
  for (const f of finishes) if (!HARDWARE_PRESETS[f]) throw new Error(`no finish ${f}: ${Object.keys(HARDWARE_PRESETS).join(', ')}`)
  mkdirSync(out, { recursive: true })
  const require = createRequire(join(repo, 'engine/package.json'))
  await require('esbuild').build({
    stdin: { contents: `import { lightInstrument } from './ui-kit-gpu.ts'
const root = document.querySelector('[data-vx-gpu-ready]')
// A headless browser never shows a WebGPU canvas, in a screenshot or to drawImage, so each frame is read back
// from the GPU and put on a plain canvas in its place.
const { configure, getCurrentTexture } = GPUCanvasContext.prototype, { submit } = GPUQueue.prototype
let device, drawn, copies = Promise.resolve()
GPUCanvasContext.prototype.configure = function (c) { device = c.device; return configure.call(this, { ...c, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }) }
GPUCanvasContext.prototype.getCurrentTexture = function () { const texture = getCurrentTexture.call(this); drawn = { texture, canvas: this.canvas }; return texture }
GPUQueue.prototype.submit = function (commands) {
  submit.call(this, commands)
  if (!drawn) return
  const { texture: { width, height, format }, texture, canvas } = drawn, row = Math.ceil(width / 64) * 256
  drawn = undefined
  const buffer = device.createBuffer({ size: row * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), encoder = device.createCommandEncoder()
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: row }, [width, height])
  submit.call(this, [encoder.finish()])
  copies = copies.then(() => buffer.mapAsync(GPUMapMode.READ)).then(() => {
    const from = new Uint8Array(buffer.getMappedRange()), image = new ImageData(width, height), to = image.data, [r, b] = format.startsWith('bgra') ? [2, 0] : [0, 2]
    for (let y = 0, i = 0; y < height; y++) for (let x = 0, k = y * row; x < width; x++, i += 4, k += 4) {
      const a = from[k + 3]; if (!a) continue
      to[i] = from[k + r] * 255 / a; to[i + 1] = from[k + 1] * 255 / a; to[i + 2] = from[k + b] * 255 / a; to[i + 3] = a
    }
    buffer.destroy()
    let copy = canvas.nextElementSibling
    if (!copy?.dataset.copy) { copy = canvas.cloneNode(); copy.dataset.copy = '1'; canvas.after(copy) }
    copy.width = width; copy.height = height
    copy.getContext('2d').putImageData(image, 0, 0)
  })
}
window.copied = () => copies
await lightInstrument(root, root, new AbortController().signal)
for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame)
document.documentElement.dataset.gpu = root.getAttribute('data-vx-gpu') ?? 'off'`, resolveDir: here, loader: 'ts' },
    outfile: join(out, 'gpu.js'), bundle: true, format: 'esm', logLevel: 'error',
  })
  for (const f of finishes) writeFileSync(join(out, f + '.html'), benchHtml(f, parts))
  if (process.argv.includes('--html')) process.exit(0)
  // a secure context, which WebGPU asks for
  const server = createServer((req, res) => {
    const name = req.url.slice(1)
    try { const body = readFileSync(join(out, name)); res.writeHead(200, { 'content-type': name.endsWith('.js') ? 'text/javascript' : 'text/html' }); res.end(body) } catch { res.writeHead(404); res.end() }
  }).listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const { launchChrome } = await import('../../engine/test/kit.mjs')
  const browser = await launchChrome()
  try {
    const page = await browser.newPage({ viewport: { width: 1120, height: 900 }, deviceScaleFactor: 2 })
    page.on('pageerror', (e) => console.log('page error', e.message))
    // a shader that does not compile says so here, and the board stays on its CSS
    page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) console.log(m.text().slice(0, 600)) })
    for (const f of finishes) {
      await page.goto(`http://127.0.0.1:${server.address().port}/${f}.html`)
      const gpu = await page.waitForFunction(() => document.documentElement.dataset.gpu, null, { timeout: 20000 }).then((h) => h.jsonValue(), () => 'timed out')
      // a full-page capture resizes the window under the GPU canvas and catches it empty, so the window is made tall enough first
      const tall = await page.evaluate(() => document.documentElement.scrollHeight)
      await page.setViewportSize({ width: 1120, height: tall })
      await page.evaluate(async () => { for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame); await window.copied() })
      for (const p of parts) {
        const box = await page.locator(`[data-part="${p}"]`).first().boundingBox()
        await page.screenshot({ path: join(out, `${f}-${p}.png`), clip: { x: 0, y: box.y, width: 1120, height: box.height } })
      }
      const hide = await page.addStyleTag({ content: '.board * { -webkit-text-fill-color: transparent !important; text-decoration-color: transparent !important; text-shadow: none !important; }' })
      const shot = 'data:image/png;base64,' + (await page.screenshot()).toString('base64')
      await hide.evaluate((e) => e.remove())
      const words = await page.evaluate(legendContrast, shot), faint = words.filter((w) => w.ratio < 4.5)
      console.log(`${f}: ${parts.length} parts, WebGPU ${gpu === '1' ? 'on' : gpu}, ${words.length} legends, faintest ${Math.min(...words.map((w) => w.ratio)).toFixed(2)}:1`)
      for (const w of faint) console.log(`  FAINT ${w.ratio.toFixed(2)}:1  ${w.side} ${w.part} "${w.text}" (${w.where})`)
      if (faint.length) process.exitCode = 1
    }
  } finally { await browser.close(); server.close() }
}
