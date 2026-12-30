// The portraits a player picks their body from (#2447): head and shoulders of every body in player-look.ts `SKINS`, in the
// game's own character renderer, under one light and in one frame, see-through behind, so that the console's own glass is
// their backdrop. Written where the chooser loads them (page/faces/<slug>.webp, face-chooser.ts); test/face-chooser.mjs
// fails when a body has none, and names this command.
//
//   node kits/characters/face-portraits.ts [slug ...] [--out <dir>] [--sheet <file.png>]     # needs a GPU and `magick`
//
// On a machine that shares its GPU: node engine/heavy.mjs submit gpu --label faces -- node kits/characters/face-portraits.ts
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, chrome, here, serve } from '../../engine/test/kit.mjs'
import { SF_PLAYER_SKIN } from '../../engine/page/sf-resident-roster.ts'
import { FACES } from '../../engine/page/driver.ts'
import type { Browser } from 'playwright'
import type { Marcher, View } from '../../engine/page/march.ts'
import type { Gpu } from '../../engine/probe/gpu.ts'

/** A body as the page drew it: the row its hair begins at, the column of its head's middle, and the frame's size and pixels (RGBA, base64). */
interface Portrait { top: number; across: number; w: number; h: number; px: string }
declare global {
  /** Draws one body, once the page is set up for it. */
  var portrait: (slug: string) => Promise<Portrait>
}

/** A portrait's own pixels: twice what the card shows it at on a phone, and a little over a 1080p desk's. */
const SIZE = [240, 280]
/** How much of a person is in it, top to bottom, and the air over their hair (cells of 10 cm). */
const TALL = 6.4, AIR = 0.35
/** Drawn this many times larger, and brought down: the renderer's own edges are smoothed over frames, and this is one. */
const OVER = 4

const out = resolve(arg('out', join(here, 'page', 'faces'))), sheet = arg('sheet', '')
const asked = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !['--out', '--sheet'].includes(all[i - 1]))
for (const slug of asked) if (!(FACES as readonly string[]).includes(slug)) throw new Error(`"${slug}" is not a body a player can wear: ${FACES.join(', ')}`)
const slugs = asked.length ? asked : [...FACES]
const magick = (args: string[], input?: Uint8Array) => { const r = spawnSync('magick', args, { input, maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(`magick: ${r.stderr}`); return r.stdout }

const site = await serve(), browser = await chrome() as Browser, scratch = mkdtempSync(join(tmpdir(), 'engine-faces-'))
try {
  const page = await browser.newPage()
  page.on('pageerror', (e) => { throw e })
  await page.route('**/face-portraits', (r) => r.fulfill({ contentType: 'text/html', body: '<title>Portraits</title>' }))
  await page.goto(`${site.url}/face-portraits`)
  await page.evaluate(async ({ first, size, tall, over }) => {
    // (The page's own addresses: a string to the type checker, and each is the module its type names.)
    const { createCharacterRenderer } = await import('/kits/characters/characters.ts' as string) as typeof import('./characters.ts')
    const { GLOBALS_LIGHT_SUN_F32: sun, GLOBALS_BYTES } = await import('/page/march.ts' as string) as typeof import('../../engine/page/march.ts')
    const { offscreen } = await import('/probe/gpu.ts' as string) as typeof import('../../engine/probe/gpu.ts')
    const d = await (await navigator.gpu.requestAdapter())!.requestDevice()
    // Wider and taller than the portrait: each is cut from it round their own head, so that all sit in one frame.
    const w = size[0] * over * 2, h = size[1] * over * 2, span = tall * 2, middle = 14.5
    const view: View = { eye: [0, middle, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1], tanHalf: span / 2 / 40 }
    const to = offscreen({ device: d } as Gpu, [w, h], 'rgba8unorm') // it takes only the device where a format is given
    const motion = d.createTexture({ size: [w, h], format: 'rg16float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
    const uniform = () => d.createBuffer({ size: 65536, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const depth = d.createTexture({ size: [1, 1, 2], format: 'depth32float', usage: GPUTextureUsage.TEXTURE_BINDING })
    const none = d.createTexture({ size: [1, 1, 2], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
    const dyn = { uniform: uniform(), view: depth.createView(), sampler: d.createSampler({ compare: 'less' }) }
    const panes = none.createView({ dimension: '2d', arrayLayerCount: 1 })
    const march = { globals: uniform(), localLights: { buffer: uniform() }, dynShadowSource: () => dyn, sun: { all: none.createView() }, panes: () => panes, fastShade: false }
    // One light for everyone: a warm key over the photographer's left shoulder, and a cool room.
    const g = new Float32Array(GLOBALS_BYTES / 4), from = [-0.52, 0.5, 0.69]
    g.set(from, 16)
    g[26] = 1
    g.set([0.86, 0.8, 0.73, 1, 0.44, 0.47, 0.52, 1], sun)
    d.queue.writeBuffer(march.globals, 0, g)
    const read = d.createBuffer({ size: w * h * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    // Only the parts of a march that the character pass reads.
    const renderer = createCharacterRenderer(d, march as unknown as Marcher, { computeSkinning: false })
    // (The first body lends the others the way they stand, as it does in the game.)
    await renderer.load(`/characters/${first}.chr`)
    globalThis.portrait = async (slug) => {
      await renderer.setPlayerAvatar(`/characters/${slug}.chr`)
      for (let t = 0; t < 30; t++) {
        renderer.beginFrame([0, 0, 0], t / 30, view.tanHalf)
        const drawn = renderer.claim({ at: [0, 0, -40], yaw: Math.PI + 0.3, seed: 1, own: true, walking: 0, stride: 0 }, 40)
        if (drawn !== 'skinned') throw new Error(`${slug} is not drawn: ${drawn}`)
        renderer.prepare(to, view, { prevView: view, prevAspect: w / h, writeVelocity: true, ndcJitter: [0, 0] })
        const e = d.createCommandEncoder()
        const pass = e.beginRenderPass({ colorAttachments: [to.color, motion.createView()].map((v): GPURenderPassColorAttachment => ({ view: v, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' })), depthStencilAttachment: { view: to.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } })
        renderer.record(pass)
        pass.end()
        if (t === 29) e.copyTextureToBuffer({ texture: to.texture }, { buffer: read, bytesPerRow: w * 4 }, [w, h])
        d.queue.submit([e.finish()])
        await d.queue.onSubmittedWorkDone()
      }
      await read.mapAsync(GPUMapMode.READ)
      const px = new Uint8Array(read.getMappedRange()).slice()
      read.unmap()
      let top = 0
      while (top < h && !px.subarray(top * w * 4, (top + 1) * w * 4).some((v) => v)) top++
      for (let i = 0; i < px.length; i += 4) px[i + 3] = px[i] | px[i + 1] | px[i + 2] | px[i + 3] ? 255 : 0
      // Where the head is, side to side: the middle of what is drawn in the face's own height.
      let sum = 0, count = 0
      for (let y = top + Math.round(h * 0.06); y < top + Math.round(h * 0.13); y++) for (let x = 0; x < w; x++) if (px[(y * w + x) * 4 + 3]) { sum += x; count++ }
      let text = ''
      for (let i = 0; i < px.length; i += 32768) text += String.fromCharCode(...px.subarray(i, i + 32768))
      return { top, across: sum / count, w, h, px: btoa(text) }
    }
  }, { first: SF_PLAYER_SKIN, size: SIZE, tall: TALL, over: OVER })

  mkdirSync(out, { recursive: true })
  const made: string[] = []
  for (const slug of slugs) {
    const { top, across, w, h, px } = await page.evaluate((s) => globalThis.portrait(s), slug), raw = join(scratch, `${slug}.rgba`), file = join(out, `${slug}.webp`)
    const from = Math.round(top - AIR / TALL * SIZE[1] * OVER), left = Math.round(across - SIZE[0] * OVER / 2)
    if (top >= h || from < 0 || from + SIZE[1] * OVER > h || left < 0 || left + SIZE[0] * OVER > w) throw new Error(`${slug} is not in the frame (their hair begins ${top} of ${h} down)`)
    writeFileSync(raw, Buffer.from(px, 'base64'))
    magick(['-size', `${w}x${h}`, '-depth', '8', `rgba:${raw}`, '-crop', `${SIZE[0] * OVER}x${SIZE[1] * OVER}+${left}+${from}`, '+repage', '-filter', 'Lanczos', '-resize', `${SIZE[0]}x${SIZE[1]}!`, '-quality', '74', '-define', 'webp:method=6', '-define', 'webp:alpha-quality=85', '-strip', file])
    made.push(file)
    console.log(`  ${slug}: ${(statSync(file).size / 1024).toFixed(1)} KB`)
  }
  if (sheet) magick(['montage', ...made, '-background', '#17181b', '-tile', '8x', '-geometry', '+6+6', resolve(sheet)])
  console.log(`face-portraits: ${made.length} in ${out}`)
} finally {
  await browser.close()
  site.stop()
  rmSync(scratch, { recursive: true, force: true })
}
process.exit(0)
