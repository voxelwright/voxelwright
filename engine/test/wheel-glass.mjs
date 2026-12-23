// The weapon wheel's glass, drawn by the hardware pass over a live HDR picture (#2414): the page's own wheel (radial.ts),
// the page's own mount and tone map, and frames read back from the canvas.
//
//   - the wheel is on the canvas while the rest of the HUD stays there, and the page's disc, veil and blur are gone;
//   - a small bright light moved behind a bay moves in the glass, and lands where the pane bends it to, not straight
//     through it: blur alone would leave it in line;
//   - a light too bright for the display spreads further through the glass than its own size;
//   - on every enclosure a name stands 4.5:1 off its bay over a white street, and over a lamp, lit or not;
//   - the display in the middle is glass too: the street shows in it, and what it says stands 4.5:1 off it;
//   - turning the light turns the highlight round the rim, and a flat face keeps its level;
//   - with reduced transparency, forced colours, on the lowest tier and with no WebGPU the page's own wheel is whole, and
//     no wall, name or picture is anywhere else.
//
//   node engine/test/wheel-glass.mjs [--shots <dir>] [--bg <picture>] [--finish <enclosure>] [--size 1280x720] [--phone]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { arg, has, start } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { HARDWARE_OPTIONS } from '../kit/src/core/hardware-theme.js'

const shots = arg('shots', null), bg = arg('bg', null)
const [W, H] = arg('size', has('phone') ? '390x844' : '1280x720').split('x').map(Number)
if (shots) mkdirSync(shots, { recursive: true })
const { url, browser, check, finish } = await start()

const HARNESS = `<!doctype html><html data-hud="wheel"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/kit/css/hardware-gpu.css">
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #000; } #view { position: fixed; inset: 0; width: 100vw; height: 100vh; }
#hud { position: fixed; inset: 0; pointer-events: none; font: 500 14px system-ui; color: #fff; }
.plate { position: absolute; left: 20px; bottom: 20px; width: 200px; height: 90px; background: #223; } </style></head>
<body><canvas id="view"></canvas><div id="hud"><div class="plate vx-machined" id="plate" data-vx-surface="hardware" data-vx-gpu-ready data-vx-hw="panel"></div></div>
<script type="module">
  import { radial, WHEEL_FINISHES } from '/page/radial.ts'
  import { WEAPON_CLASS } from '/page/weapon-roster.ts'
  import { glow, DISPLAY_TRANSFORM_WGSL } from '/page/glow.ts'
  import { mountHwUi } from '/page/hw-ui/mount.ts'
  const canvas = document.getElementById('view'), dpr = devicePixelRatio
  canvas.width = Math.round(innerWidth * dpr); canvas.height = Math.round(innerHeight * dpr)
  const names = ['AK47', 'AWP', 'Deagle .50', '6.7 Pistol', 'Fists', 'Laser', 'MAC-10', 'Rocket']
  const wheel = radial(names, 'Choose a weapon', { kindOf: (n) => WEAPON_CLASS[n] ?? '', idle: 'Unarmed' })
  document.getElementById('hud').append(wheel.el)
  wheel.ammo(3, '20 / ∞')
  const adapter = await navigator.gpu.requestAdapter()
  const device = await adapter.requestDevice({ requiredFeatures: ['timestamp-query', 'rg11b10ufloat-renderable', 'shader-f16'].filter((f) => adapter.features.has(f)) })
  device.addEventListener('uncapturederror', (e) => console.error('gpu', e.error.message))
  const format = navigator.gpu.getPreferredCanvasFormat(), context = canvas.getContext('webgpu')
  context.configure({ device, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC, alphaMode: 'opaque' })
  const blit = await glow({ device, format, canF16: device.features.has('shader-f16') }, { autoExposure: false })
  let low = false
  const mount = await mountHwUi({ device, format, canvas, display: DISPLAY_TRANSFORM_WGSL, lowGpu: () => low, prewarm: true })
  const size = [canvas.width, canvas.height]
  const hdr = device.createTexture({ size, format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT })
  const hdrView = hdr.createView()
  // The picture: a flat field or a photograph brought back to scene light, and round lamps on it.
  let photo = null
  const paintU = device.createBuffer({ size: 16 + 16 + 8 * 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const paintModule = device.createShaderModule({ code: \`
    struct U { field: vec4f, info: vec4f, lamps: array<vec4f, 16> }
    @group(0) @binding(0) var<uniform> u: U;
    @group(0) @binding(1) var photo: texture_2d<f32>;
    @group(0) @binding(2) var lin: sampler;
    @vertex fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f { return vec4f(vec2f(f32(v & 1u), f32(v >> 1u)) * 4.0 - 1.0, 0.0, 1.0); }
    @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
      var c = u.field.rgb;
      if (u.info.y > 0.5) {
        let s = textureSampleLevel(photo, lin, p.xy / vec2f(\${size[0]}.0, \${size[1]}.0), 0.0).rgb;
        let l = pow(s, vec3f(2.2));
        c = (l + 1.6 * pow(l, vec3f(6.0))) * u.field.rgb;
      }
      for (var i = 0u; i < u32(u.info.x); i++) {
        let lamp = u.lamps[i * 2u];
        c = mix(c, u.lamps[i * 2u + 1u].rgb, clamp(lamp.z - distance(p.xy, lamp.xy) + 0.5, 0.0, 1.0));
      }
      return vec4f(c, 1.0);
    }\` })
  const paint = device.createRenderPipeline({ layout: 'auto', vertex: { module: paintModule }, fragment: { module: paintModule, targets: [{ format: 'rgba16float' }] } })
  const blank = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
  const lin = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  window.__photo = async (src) => {
    const bitmap = await createImageBitmap(await (await fetch(src)).blob())
    photo = device.createTexture({ size: [bitmap.width, bitmap.height], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT })
    device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: photo }, [bitmap.width, bitmap.height])
  }
  let clock = 1
  /** One frame, as the frame loop makes it. With \`read\`, its pixels (rgb, 0 to 255) in that box of the canvas. */
  window.__frame = async ({ field = [0.05, 0.05, 0.06], usePhoto = false, lamps = [], night = 0, exposure = 1, sun = null, read = null, veil = true, settle = 1 } = {}) => {
    const data = new Float32Array(4 + 4 + 64)
    data.set([...field, 1, lamps.length, usePhoto && photo ? 1 : 0, 0, 0])
    lamps.forEach((l, i) => data.set([l.x, l.y, l.r, 0, ...l.rgb, 1], 8 + i * 8))
    device.queue.writeBuffer(paintU, 0, data)
    let out = null
    for (let k = 0; k < settle; k++) {
      const encoder = device.createCommandEncoder()
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: hdrView, loadOp: 'clear', storeOp: 'store' }] })
      pass.setPipeline(paint)
      pass.setBindGroup(0, device.createBindGroup({ layout: paint.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: paintU } }, { binding: 1, resource: (photo ?? blank).createView() }, { binding: 2, resource: lin }] }))
      pass.draw(3); pass.end()
      const texture = context.getCurrentTexture(), view = texture.createView()
      blit.setExposureScale(exposure)
      blit.setVeil(veil && mount.wheelNow())
      blit(encoder, { texture: hdr, color: hdrView, size, allocSize: size }, view, 0, clock += 0.016, [1.1, 0.1], night)
      device.queue.submit([encoder.finish()])
      mount.submit({ color: hdrView, size, allocSize: size }, view, size, blit.exposure(), sun)
      if (read && k === settle - 1) {
        const [x, y, w, h] = read.map(Math.round), stride = Math.ceil(w * 4 / 256) * 256
        const buffer = device.createBuffer({ size: stride * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const copy = device.createCommandEncoder()
        copy.copyTextureToBuffer({ texture, origin: [x, y] }, { buffer, bytesPerRow: stride }, [w, h])
        device.queue.submit([copy.finish()])
        await buffer.mapAsync(GPUMapMode.READ)
        const bytes = new Uint8Array(buffer.getMappedRange()), bgra = format === 'bgra8unorm'
        out = { w, h, rgb: new Array(w * h * 3) }
        for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
          const at = j * stride + i * 4, to = (j * w + i) * 3
          out.rgb[to] = bytes[at + (bgra ? 2 : 0)]; out.rgb[to + 1] = bytes[at + 1]; out.rgb[to + 2] = bytes[at + (bgra ? 0 : 2)]
        }
        buffer.destroy()
      }
      if (k < settle - 1) await new Promise((r) => setTimeout(r, 20))
    }
    return out
  }
  window.__wheel = wheel
  window.__mount = mount
  window.__low = (on) => { low = on }
  window.__lose = () => device.destroy()
  window.__finish = async (id) => { document.documentElement.dataset.vxEnclosure = id; document.getElementById('plate').dataset.vxEnclosure = id; await new Promise((r) => setTimeout(r, 280)) }
  window.__geometry = () => { const g = wheel.geometry; return { x: g.x * dpr, y: g.y * dpr, unit: g.r * dpr / 104, dpr } }
  window.__state = () => ({
    wheel: mount.stats().wheel, reason: mount.stats().reason, plate: document.getElementById('plate').getAttribute('data-vx-gpu'),
    disc: getComputedStyle(wheel.el.querySelector('svg.disc')).visibility, veil: getComputedStyle(wheel.el.querySelector('.veil')).display,
    blur: getComputedStyle(wheel.el.querySelector('.pie'), '::before').display,
    boxes: [...wheel.el.querySelectorAll('.slot, .wedge, .led')].map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10) }),
  })
  window.__ready = true
</script></body></html>`

async function open() {
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: Number(arg('dpr', has('phone') ? '3' : '1')), ...(has('phone') ? { hasTouch: true, isMobile: true } : {}) })
  if (shots) await mirrorPage(context)
  const page = await context.newPage()
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`  page ${m.type()}: ${m.text().slice(0, 900)}`) })
  page.on('pageerror', (e) => check(false, `page error: ${e.message}`))
  await page.route('**/__glass__', (r) => r.fulfill({ contentType: 'text/html', body: HARNESS }))
  if (bg) await page.route('**/__bg__', (r) => r.fulfill({ contentType: 'image/png', body: readFileSync(bg) }))
  await page.goto(`${url}/__glass__`)
  await page.waitForFunction(() => window.__ready, null, { timeout: 60_000 })
  if (bg) await page.evaluate(() => window.__photo('/__bg__'))
  return page
}

const page = await open()
try {
  if (shots) {
    const finishes = arg('finish', 'graphite-walnut').split(',')
    await page.evaluate(() => { __wheel.show(true); __wheel.held(3) })
    for (const id of finishes) {
      await page.evaluate((id) => __finish(id), id)
      for (const [name, scene] of Object.entries({
        day: { field: [1, 1, 1], usePhoto: true, sun: [-0.5, 0.7] },
        night: { field: [0.05, 0.06, 0.09], usePhoto: true, night: 1, sun: [0.7, 0.6], lamps: [[0.36, 0.33, 7, 14, 9, 4], [0.52, 0.27, 5, 22, 20, 16], [0.62, 0.62, 9, 9, 2, 1], [0.44, 0.72, 5, 16, 12, 7], [0.2, 0.4, 6, 14, 9, 4]].map(([x, y, r, ...rgb]) => ({ x: x * W, y: y * H, r, rgb })) },
      })) {
        await page.evaluate((s) => __frame({ ...s, settle: 30 }), scene)
        await page.waitForTimeout(150)
        writeFileSync(join(shots, `${id}-${name}.png`), await page.screenshot())
      }
    }
    await page.context().close()
    await finish('wheel-glass')
  }

  // ── What the frames hold ──
  const lum = ({ w, h, rgb }) => { const lin = (v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; return Array.from({ length: w * h }, (_, i) => 0.2126 * lin(rgb[i * 3]) + 0.7152 * lin(rgb[i * 3 + 1]) + 0.0722 * lin(rgb[i * 3 + 2])) }
  const mean = (list) => list.reduce((sum, v) => sum + v, 0) / list.length
  const frame = (scene) => page.evaluate((s) => __frame(s), scene)
  await page.evaluate(() => { document.documentElement.removeAttribute('data-vx-enclosure'); return __finish('graphite-walnut') })
  await page.evaluate(() => { __wheel.show(false); __wheel.held(3) })
  await page.evaluate(() => __frame({ settle: 40 }))
  const g = await page.evaluate(() => __geometry()), u = g.unit
  /** A square of the canvas round a point in the wheel's own units. */
  const at = (x, y, half = 0.6) => { const side = Math.max(2, Math.round(half * 2 * u)); return [g.x + x * u - side / 2, g.y + y * u - side / 2, side, side] }
  const level = async (box, scene = {}) => mean(lum(await frame({ ...scene, read: box })))
  const plate = await page.evaluate(() => { const r = document.getElementById('plate').getBoundingClientRect(), d = devicePixelRatio; return [(r.x + 60) * d, (r.y + 30) * d, 40 * d, 30 * d] })
  const bayAt = (i, out, across = 0) => { const a = i * Math.PI / 4; return [Math.sin(a) * out + Math.cos(a) * across, -Math.cos(a) * out + Math.sin(a) * across] }

  // The wheel and the HUD round it.
  const shut = await page.evaluate(() => __state()), plateShut = await level(plate)
  check(!shut.wheel && shut.plate === '1', `closed: the HUD is on the canvas and no wheel is (${shut.reason})`)
  await page.evaluate(() => { __wheel.show(true); __wheel.mark(5) })
  await frame({})
  const first = await page.evaluate(() => __state())
  check(first.wheel && first.disc === 'hidden' && first.veil === 'none' && first.blur === 'none', `the first frame after it opens draws the wheel, and the page's disc, veil and blur are gone (${JSON.stringify({ ...first, boxes: undefined })})`)
  check(first.plate === '1', 'the rest of the HUD stays on the canvas with the wheel open')
  const plateOpen = await level(plate)
  check(Math.abs(plateOpen - plateShut) < 0.004, `and its plates are as they were (${plateShut.toFixed(3)}, ${plateOpen.toFixed(3)} with the wheel open)`)
  const lamp = async (i) => level(at(...bayAt(i, 97), 0.5))
  const lamps = []
  for (let i = 0; i < 8; i++) lamps.push(await lamp(i))
  const dark = lamps.filter((_, i) => i !== 5 && i !== 3)
  check(lamps[5] > 0.15 && lamps[3] > 0.15 && Math.max(...dark) < 0.03, `only the LEDs of the bay marked and the bay in hand burn, with no frame of the last ones (${lamps.map((v) => v.toFixed(3)).join(' ')})`)
  const lens = await frame({ read: at(...bayAt(1, 97), 0.4) }), red = mean(lens.rgb.filter((_, i) => i % 3 === 0)), blue = mean(lens.rgb.filter((_, i) => i % 3 === 2))
  check(red - blue > 12, `a dark LED keeps its colour in its lens (red ${red.toFixed(0)}, blue ${blue.toFixed(0)})`)

  // Refraction: a light behind bay 3, moved along the rim. Its image in the glass is where the picture with it differs
  // from the picture without. Straight through (a blur, a tint, no wheel at all) it would lie in line with the light.
  await page.evaluate(() => __wheel.mark(3))
  const paneX = 68.4, box = [g.x + (paneX - 18) * u, g.y - 21 * u, 36 * u, 42 * u].map(Math.round)
  const image = async (y, power, radius = 1.6) => {
    const none = lum(await frame({ read: box, veil: false })), some = await frame({ read: box, veil: false, lamps: [{ x: g.x + paneX * u, y: g.y + y * u, r: radius * u, rgb: [power, power * 0.8, power * 0.5] }] })
    const l = lum(some), w = some.w
    let sum = 0, moment = 0, most = 0
    l.forEach((v, i) => { const d = Math.max(0, v - none[i]); sum += d; moment += d * Math.floor(i / w); most = Math.max(most, d) })
    return { y: (box[1] + moment / sum + 0.5 - g.y) / u, most, wide: l.filter((v, i) => v - none[i] > 0.004).length / (u * u) }
  }
  for (const finishId of ['graphite-walnut', 'purple-poly']) {
    await page.evaluate((id) => __finish(id), finishId)
    await frame({ settle: 3 })
    const [up, down] = [await image(-8, 30), await image(8, 30)]
    const bent = (down.y - up.y) / 16
    check(up.most > 0.01 && bent > 1.15 && up.y < -8.8 && down.y > 8.8, `${finishId}: a light moved behind the glass is bent, not only blurred: 8 units either side of the middle it shows at ${up.y.toFixed(1)} and ${down.y.toFixed(1)}, ${bent.toFixed(2)} times its own move (1 is straight through)`)
    const dim = await image(0, 1), bright = await image(0, 40)
    check(bright.wide > dim.wide * 1.6 && bright.wide > 60, `${finishId}: a light past the display's white blooms in the glass (${bright.wide.toFixed(0)} square units of it, ${dim.wide.toFixed(0)} when it is only white; the light itself is 8)`)
  }

  // Names over the glass, by the page's own colours: white on what is under each, over a white street and over lamps.
  const words = await page.evaluate(() => [...__wheel.el.querySelectorAll('.slot .name')].map((e) => { const r = e.getBoundingClientRect(), d = devicePixelRatio; return [r.x * d, (r.y + r.height * 0.15) * d, r.width * d, r.height * 0.7 * d] }))
  for (const id of HARDWARE_OPTIONS.enclosure) {
    await page.evaluate((id) => __finish(id), id)
    const worst = { lit: 99, rest: 99 }
    for (const [name, scene] of Object.entries({ street: { field: [2.4, 2.4, 2.4] }, lamps: { field: [0.3, 0.3, 0.3], lamps: words.map(([x, y, w, h]) => ({ x: x + w / 2, y: y + h / 2, r: 6 * u, rgb: [40, 40, 40] })) } })) {
      for (let i = 0; i < 8; i++) {
        await page.evaluate((i) => { __wheel.mark(i) }, i)
        for (const [kind, k, ink] of [['lit', i, 1], ['rest', (i + 3) % 8, 0.96]]) {
          const under = Math.max(...lum(await frame({ ...scene, read: words[k] })))
          const text = ink * 0.88 + (1 - ink) * under
          worst[kind] = Math.min(worst[kind], ((kind === 'lit' ? 1 : text) + 0.05) / (under + 0.05))
        }
      }
      check(worst.lit >= 4.5 && worst.rest >= 4.5, `${id}, over ${name}: every name stands 4.5:1 off its glass (${worst.lit.toFixed(1)} lit, ${worst.rest.toFixed(1)} at rest)`)
    }
  }

  // The display: smoked, not black (owner, 2026-12-22), and still read. Its inks are the page's own, laid over the glass under them.
  await page.evaluate(() => __wheel.mark(3))
  const said = await page.evaluate(() => [['.word', 1], ['.ammo', 1], ['.foot', 0.72]].map(([sel, alpha]) => {
    const e = [...__wheel.el.querySelectorAll('.middle ' + sel)].find((n) => n.textContent.trim() && n.getBoundingClientRect().height > 0), r = e.getBoundingClientRect(), d = devicePixelRatio
    return { sel, alpha, ink: getComputedStyle(e).color.match(/[\d.]+/g).slice(0, 3).map(Number), box: [r.x * d, (r.y + r.height * 0.15) * d, r.width * d, r.height * 0.7 * d] }
  }))
  for (const id of ['graphite-walnut', 'purple-poly']) {
    await page.evaluate((id) => __finish(id), id)
    const corner = at(-24, -26, 2), black = await level(corner, { field: [0, 0, 0] }), street = await level(corner, { field: [0.7, 0.7, 0.7] })
    check(street - black > 0.02, `${id}: the street shows in the display (${street.toFixed(3)} over a pale one, ${black.toFixed(3)} over nothing)`)
    const worst = []
    for (const { sel, alpha, ink, box } of said) {
      let least = 99
      for (const scene of [{ field: [2.4, 2.4, 2.4] }, { field: [0.3, 0.3, 0.3], lamps: [{ x: box[0] + box[2] / 2, y: box[1] + box[3] / 2, r: 6 * u, rgb: [40, 40, 40] }] }]) {
        const seen = await frame({ ...scene, read: box }), under = lum(seen), i = under.indexOf(Math.max(...under))
        const text = lum({ w: 1, h: 1, rgb: ink.map((v, c) => v * alpha + seen.rgb[i * 3 + c] * (1 - alpha)) })[0]
        least = Math.min(least, (text + 0.05) / (under[i] + 0.05))
      }
      worst.push([sel, least])
    }
    check(worst.every(([, v]) => v >= 4.5), `${id}: what the display says stands 4.5:1 off it, over a white street and over lamps (${worst.map(([s, v]) => `${s} ${v.toFixed(1)}`).join(', ')})`)
  }

  // The light: the rim's chamfer is brighter on the sun's side, and turns with it.
  await page.evaluate(() => { __wheel.mark(3); return __finish('graphite-walnut') })
  const rim = async (sun) => {
    await frame({ sun, settle: 60 })
    return { left: await level(at(...bayAt(7, 102.6), 0.5), { sun }), right: await level(at(...bayAt(1, 102.6), 0.5), { sun }), flat: await level(plate, { sun }), key: await page.evaluate(() => __mount.stats().key) }
  }
  const west = await rim([-0.8, 0.5]), east = await rim([0.8, 0.5]), none = await rim(null)
  check(west.left > west.right * 1.25 && east.right > east.left * 1.25, `the highlight is on the sun's side of the rim (sun left: ${west.left.toFixed(3)} left, ${west.right.toFixed(3)} right; sun right: ${east.left.toFixed(3)}, ${east.right.toFixed(3)})`)
  check(none.left > none.right * 1.1 && Math.abs(none.key - Math.atan2(-0.36, 0.58)) < 1e-6, `with no sun to see it rests above and to the left, as the page's own light does (${none.left.toFixed(3)}, ${none.right.toFixed(3)})`)
  check(Math.max(west.flat, east.flat, none.flat) - Math.min(west.flat, east.flat, none.flat) < 0.006, `a flat plate keeps its level as the light turns (${[west, east, none].map((r) => r.flat.toFixed(3)).join(', ')})`)

  // Every way out of the pass leaves the page's own wheel, whole and where it was.
  const cdp = await page.context().newCDPSession(page)
  // (The page hears of it with its next frame.)
  const media = async (features) => { await cdp.send('Emulation.setEmulatedMedia', { features }); await page.waitForTimeout(120) }
  const whole = (s) => !s.wheel && s.plate === null && s.disc === 'visible' && s.veil === 'block' && JSON.stringify(s.boxes) === JSON.stringify(first.boxes)
  for (const [name, on, off, blurs] of [
    ['on the lowest tier', () => page.evaluate(() => __low(true)), () => page.evaluate(() => __low(false)), true],
    ['with reduced transparency', () => media([{ name: 'prefers-reduced-transparency', value: 'reduce' }]), () => media([]), false],
    ['with transparency off in Comfort', () => page.evaluate(() => { document.documentElement.dataset.vxSolid = '1' }), () => page.evaluate(() => { delete document.documentElement.dataset.vxSolid }), false],
    ['with forced colours', () => media([{ name: 'forced-colors', value: 'active' }]), () => media([]), true],
  ]) {
    await on()
    await frame({})
    const s = await page.evaluate(() => __state())
    check(whole(s) && (s.blur !== 'none') === blurs, `${name} the page draws its own wheel, and nothing moves (${s.reason})`)
    await off()
    await frame({})
    check((await page.evaluate(() => __state())).wheel, `  and the glass is back after`)
  }
  await page.evaluate(() => __wheel.show(false))
  await frame({})
  const closed = await page.evaluate(() => ({ ...__state(), marked: document.documentElement.hasAttribute('data-vx-wheel-gpu') }))
  check(!closed.wheel && !closed.marked && closed.plate === '1', 'closed, it is gone in one frame and the HUD is still on the canvas')
  await page.evaluate(() => { __wheel.show(true); return __frame({}) })
  await page.evaluate(async () => { __lose(); await new Promise((r) => setTimeout(r, 100)) })
  check(whole(await page.evaluate(() => __state())), 'with the GPU lost the page draws its own wheel')
} catch (e) { check(false, e?.stack ?? String(e)) }
await page.context().close()
await finish('wheel-glass')
