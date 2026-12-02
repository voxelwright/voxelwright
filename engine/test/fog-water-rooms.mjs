// Three faults of the picture (#407), each read from what the GPU drew.
//
// fog    With the froxels fogging the picture (froxel-fog.ts, composited over the march and the far model's depth), the
//        far model was fogged a second time by the march's bank (far.ts reads `g.fog.x`): the skyline past the
//        handover was paler than the cells in front of it. After real frames, the far model is drawn alone with the
//        bank's front moved off and on (`march.front`): under the froxels its own pixels must not change; with them
//        off they must (the bank is its fog then), which keeps the check from passing on a scene with no bank.
// water  Flowing water writes no depth of the march's and no motion vector, so TAA reprojected it with the vector of
//        whatever lay behind it. Where it is drawn, the velocity target must hold TAA's sentinel (2, 2): pixels with
//        it are counted with the water drawn and with it left out.
// rooms  Under voxel GI a sealed room kept a third of the outdoor ambient and the room light on top. The light itself
//        (march.ts LIGHT) on the GPU with the page's globals: a face GI finds sealed must be dark and a metal one must
//        mirror no sky, and faces GI finds open must stay lit. In frames: a sealed concrete ball's floor must be
//        darker than a quarter of the open street, and the yard's glass office must stay lit.
//
// The far model is San Francisco's, so the fog part opens the SF page from a built site: `--dist DIR` (sf/build.mjs's
// output), or one this builds (`sf/build.mjs --fast`, with `--staged DIR` passed on where the pin is not staged here).
//
//   node test/fog-water-rooms.mjs [--only fog,water,rooms] [--dist DIR | --staged DIR] [--out test/out/fog-water-rooms] [--tag new]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, here, realmShot, shotBuffer, start, still } from './kit.mjs'
import { lookFrom, strikeAt } from './rows.mjs'
import { plain } from '../player/serve.mjs'

const only = new Set(arg('only', 'fog,water,rooms').split(','))
const out = arg('out', join(here, 'test/out/fog-water-rooms'))
const tag = arg('tag', 'new')
mkdirSync(out, { recursive: true })
const { city, page: open, check, failures, finish } = await start()

/** Median luminance (0..1, of the tone-mapped sRGB picture) in a box of the canvas: [x0, y0, x1, y1] as shares of it.
 * The median, so that a few loose pieces lying in the box (lit as bodies, not by the GI) do not move it. */
const lumIn = async (page, box) => {
  const png = (await shotBuffer(page)).toString('base64')
  return page.evaluate(async ([png, box]) => {
    const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob())
    const w = picture.width, h = picture.height, paper = new OffscreenCanvas(w, h).getContext('2d')
    paper.drawImage(picture, 0, 0)
    const x0 = Math.floor(box[0] * w), y0 = Math.floor(box[1] * h), x1 = Math.ceil(box[2] * w), y1 = Math.ceil(box[3] * h)
    const d = paper.getImageData(x0, y0, x1 - x0, y1 - y0).data, lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
    const all = new Float32Array(d.length / 4)
    for (let i = 0; i < d.length; i += 4) all[i / 4] = 0.2126 * lin(d[i]) + 0.7152 * lin(d[i + 1]) + 0.0722 * lin(d[i + 2])
    return all.sort()[all.length >> 1]
  }, [png, box])
}
/** Lets the page draw for a while, then stops it drawing, so that what the GPU holds is the last frame's. */
const frames = async (page, ms = 600) => {
  await page.evaluate(() => { globalThis.engine.resting = false })
  await page.waitForTimeout(ms)
  await page.evaluate(() => { globalThis.engine.resting = true })
  await page.waitForTimeout(100)
}

try {
  if (only.has('fog')) {
    let dist = arg('dist', null)
    if (!dist) {
      dist = join(out, 'dist')
      const staged = arg('staged', null)
      const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--fast', '--out', dist, ...(staged ? ['--staged', staged] : [])], { cwd: here, encoding: 'utf8' })
      if (built.status !== 0) throw new Error(`the SF site was not built: ${(built.stdout + built.stderr).trim().split('\n').at(-1)}`)
    }
    if (!existsSync(join(dist, 'sf', 'index.html'))) throw new Error(`no SF page in ${dist}`)
    const site = await plain(resolve(dist), '127.0.0.1', 0)
    const page = await open({ size: [960, 540], dpr: 1 })
    await page.goto(`${site.url}/sf/index.html`)
    await page.waitForFunction(() => globalThis.engine?.far?.whole && globalThis.engine.far.listing && globalThis.engine.froxelFog, null, { timeout: 300_000 })
    await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #realm, #boards { display: none }' })
    // The realm's weather takes the fog back to its own (weather.ts): it is set again every frame while this runs.
    await page.evaluate(() => {
      const e = globalThis.engine
      e.hour = 13; e.froxelFog.enabled = true; e.march.front = 1e9
      const pin = () => { e.march.fog = 0.7; requestAnimationFrame(pin) }
      pin()
    })
    await page.waitForTimeout(3000)
    await frames(page, 2500)
    /** The far model alone, drawn now into a target of its own with what the last frame told the shaders, at four yaws. */
    const farAlone = () => page.evaluate(async () => {
      // (The built site has the probe as JavaScript.)
      const e = globalThis.engine, { offscreen } = await import(location.pathname.startsWith('/sf/') ? '/probe/gpu.js' : '/probe/gpu.ts')
      const { device } = e.gpu, size = [480, 270], packed = e.gpu.sceneFormat === 'rg11b10ufloat', bytes = packed ? 4 : 8
      const row = Math.ceil((size[0] * bytes) / 256) * 256
      const small = (m, ex, bits) => ex === 0 ? (m / 2 ** bits) * 2 ** -14 : ex === 31 ? 0 : (1 + m / 2 ** bits) * 2 ** (ex - 15)
      const texel = (words, halves, y, x, k) => {
        if (!packed) { const h = halves[(y * row) / 2 + x * 4 + k]; return small(h & 0x3ff, (h >> 10) & 31, 10) }
        const w = words[(y * row) / 4 + x], v = k === 2 ? w >>> 22 : (w >>> (11 * k)) & 0x7ff, bits = k === 2 ? 5 : 6
        return small(v & (2 ** bits - 1), v >>> bits, bits)
      }
      const to = offscreen(e.gpu, size, e.gpu.sceneFormat)
      const read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const encoder = device.createCommandEncoder()
      // Nothing marched in front of it: the far model reads the march's depth (far.ts `ours`), cleared to the far plane.
      encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: to.depth, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } }).end()
      e.far.draw(encoder, to, e.view())
      encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read, bytesPerRow: row }, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const raw = read.getMappedRange().slice(0), words = new Uint32Array(raw), halves = new Uint16Array(raw)
      read.unmap(); read.destroy(); to.destroy()
      const lum = new Float32Array(size[0] * size[1])
      for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
        const c = [0, 1, 2].map((k) => texel(words, halves, y, x, k)), l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
        lum[y * size[0] + x] = l / (1 + l)
      }
      return Array.from(lum)
    })
    const differ = (a, b) => {
      let d = 0, n = 0
      for (let i = 0; i < a.length; i++) if (a[i] > 0 || b[i] > 0) { d += Math.abs(a[i] - b[i]); n++ }
      return { n, d: n ? (d / n) * 255 : 0 }
    }
    const flip = async (froxels) => {
      await page.evaluate((on) => { globalThis.engine.froxelFog.enabled = on; globalThis.engine.march.front = 1e9 }, froxels)
      await frames(page, 1500)
      const active = await page.evaluate(() => globalThis.engine.froxelFog.active)
      const banked = await farAlone()
      await page.evaluate(() => { globalThis.engine.march.front = -1e9 })
      await frames(page, 600)
      const clear = await farAlone()
      return { active, ...differ(banked, clear) }
    }
    const on = await flip(true), off = await flip(false)
    console.log(`  fog: froxels ${on.active ? 'on' : 'OFF?'}: far pixels ${on.n}, bank in/out ${on.d.toFixed(2)}/255; froxels off: ${off.n} pixels, ${off.d.toFixed(2)}/255`)
    check(on.active && on.n > 2000, `the froxels fog the picture and the far model draws ${on.n} pixels of the skyline`)
    check(off.d > 2, `with the froxels off the march's bank fogs the far model (its pixels move ${off.d.toFixed(2)}/255 as the bank comes and goes)`)
    check(on.d < 0.15 * off.d, `with the froxels on the bank does not fog the far model again (${on.d.toFixed(2)}/255 as it comes and goes, under 15 % of ${off.d.toFixed(2)})`)
    await page.evaluate(() => { globalThis.engine.froxelFog.enabled = true; globalThis.engine.march.front = 1e9 })
    await frames(page, 1500)
    await page.evaluate(() => { globalThis.engine.resting = false })
    await page.waitForTimeout(300)
    await realmShot(page, join(out, `fog-skyline-${tag}.png`))
    await page.context().close()
    site.close?.()
  }

  const page = await city('fire=0&scale=0.7', { size: [960, 540], dpr: 1 })
  await still(page)
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over { display: none }' })

  if (only.has('water')) {
    await page.evaluate(() => { const e = globalThis.engine; e.hour = 13; e.taa.enabled = true; e.resting = false })
    await lookFrom(page, [28, 411], 1.6, [40, 425], 5)
    await page.waitForTimeout(400)
    await still(page, { sun: true })
    await strikeAt(page, [38.75, 423.57], 12.6, 8, false)
    await page.waitForTimeout(6000)
    await page.waitForFunction(() => globalThis.engine.dropping === 0, null, { timeout: 30_000 }).catch(() => {})
    /** Pixels of the last frame's velocity target, and how many hold TAA's sentinel (taa.ts: x > 1.5 and y > 1.5). */
    const sentinels = () => page.evaluate(async () => {
      const e = globalThis.engine, { device } = e.gpu
      const module = device.createShaderModule({ code: `
        @group(0) @binding(0) var vel: texture_2d<f32>;
        @group(0) @binding(1) var<storage, read_write> n: array<atomic<u32>, 2>;
        @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
          let dim = textureDimensions(vel);
          if (id.x >= dim.x || id.y >= dim.y) { return; }
          let v = textureLoad(vel, vec2i(id.xy), 0).xy;
          atomicAdd(&n[0], 1u);
          if (v.x > 1.5 && v.y > 1.5) { atomicAdd(&n[1], 1u); }
        }` })
      const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } })
      const counts = device.createBuffer({ size: 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const read = device.createBuffer({ size: 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: e.march.velocityView }, { binding: 1, resource: { buffer: counts } }] })
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
      pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(4096 / 8, 4096 / 8); pass.end()
      encoder.copyBufferToBuffer(counts, 0, read, 0, 8)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const [all, flagged] = new Uint32Array(read.getMappedRange().slice(0))
      read.unmap(); read.destroy(); counts.destroy()
      return { all, flagged, columns: e.water.columns, taa: e.taa.enabled }
    })
    await frames(page, 800)
    const wet = await sentinels()
    await page.evaluate(() => globalThis.engine.off.add('water'))
    await frames(page, 800)
    const dry = await sentinels()
    await page.evaluate(() => globalThis.engine.off.delete('water'))
    const share = (wet.flagged - dry.flagged) / Math.max(1, wet.all)
    console.log(`  water: ${wet.columns} columns wet, TAA ${wet.taa}; sentinel pixels ${wet.flagged} drawn, ${dry.flagged} left out, of ${wet.all}`)
    check(wet.columns > 2000 && wet.taa, `the tank's water lies over ${wet.columns} columns of the yard, TAA on`)
    check(share > 0.01, `where the water is drawn TAA is told it has no history there: ${(share * 100).toFixed(1)} % of the picture more holds the sentinel with the water than without`)
    // Two frames with the eye turning, for the eye: ghosting is where the water's edge smears into the wall.
    await page.evaluate(() => { globalThis.engine.resting = false })
    for (let k = 0; k < 2; k++) {
      await page.evaluate(() => { globalThis.engine.pose.yaw += 0.04 })
      await page.waitForTimeout(60)
      await realmShot(page, join(out, `water-moving-${k}-${tag}.png`))
    }
  }

  if (only.has('rooms')) {
    await page.evaluate(() => { const e = globalThis.engine; e.hour = 13; e.rain = 0; e.march.fog = 0; e.gi.enabled = true; e.resting = false })
    await lookFrom(page, [70, 407], 1.6, [70, 440], 1)
    await page.waitForTimeout(500)
    await still(page, { sun: true })
    // The light itself (march.ts LIGHT's shadePbrAo, as the far model and the bodies have it, in f32) on the GPU, with
    // what the page's last frame told the shaders (its globals: the sun, the fill, the night): a face in a room that
    // no sun reaches, lit by what GI found there, against the same face where GI is off.
    const light = await page.evaluate(async () => {
      const e = globalThis.engine, { device } = e.gpu, { GLOBALS, LIGHT } = await import('/page/march.ts')
      const CASES = [
        // [GI's irradiance (a: how much it is used; -1: the sky's fill), metallic, roughness]
        [0, 0, 0, 0, 0, 0.9], [0, 0, 0, 1, 0, 0.9], [-1, -1, -1, 1, 0, 0.9],
        [0, 0, 0, 0, 1, 0.25], [0, 0, 0, 1, 1, 0.25], [-1, -1, -1, 1, 1, 0.25],
      ]
      const code = `${GLOBALS}
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read_write> out: array<vec4f, ${CASES.length}>;
${LIGHT}
const CASES = array<vec4f, ${CASES.length * 2}>(${CASES.map((c) => `vec4f(${c.slice(0, 4).map((v) => v.toFixed(3)).join(', ')}), vec4f(${c[4].toFixed(3)}, ${c[5].toFixed(3)}, 0.0, 0.0)`).join(', ')});
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  let gi = CASES[i * 2u];
  let m = CASES[i * 2u + 1u];
  roomLit = 1.0; skyLit = 1.0;
  giOverride = vec4f(select(gi.rgb, g.lightFill.rgb, gi.x < 0.0), gi.a);
  let n = vec3f(0.0, 1.0, 0.0);
  let rd = normalize(vec3f(0.3, -0.7, 0.4));
  let c = shadePbrAo(vec3f(0.7), n, rd, g.sun, 0.0, 0.0, vec3f(0.8), 0.8, m.y, 0.0, m.x);
  out[i] = vec4f(c, dot(c, vec3f(0.2126, 0.7152, 0.0722)));
}`
      const module = device.createShaderModule({ code })
      const info = await module.getCompilationInfo()
      const errors = info.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}: ${m.message}`)
      if (errors.length) return { errors }
      const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } })
      const bytes = CASES.length * 16, buf = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const read = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: e.march.globals } }, { binding: 1, resource: { buffer: buf } }] })
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
      pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(CASES.length); pass.end()
      encoder.copyBufferToBuffer(buf, 0, read, 0, bytes)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const v = new Float32Array(read.getMappedRange().slice(0))
      read.unmap(); read.destroy(); buf.destroy()
      return { lum: CASES.map((_, i) => v[i * 4 + 3]) }
    })
    if (light.errors) throw new Error(`the light did not compile: ${light.errors.join('; ')}`)
    const [rough, roughSealed, roughOpen, metal, metalSealed, metalOpen] = light.lum
    console.log(`  rooms (light): rough GI off ${rough.toFixed(4)}, GI sealed ${roughSealed.toFixed(4)}, GI open ${roughOpen.toFixed(4)}; metal GI off ${metal.toFixed(4)}, GI sealed ${metalSealed.toFixed(4)}, GI open ${metalOpen.toFixed(4)}`)
    check(roughSealed < 0.1 * rough, `a rough face GI finds sealed is dark: ${roughSealed.toFixed(4)}, under a tenth of the same face with GI off (${rough.toFixed(4)})`)
    check(metalSealed < 0.2 * metal, `a metal face GI finds sealed mirrors no sky: ${metalSealed.toFixed(4)}, under a fifth of the same face with GI off (${metal.toFixed(4)})`)
    check(roughOpen > 0.5 * rough && metalOpen > 0.8 * metal, `faces GI finds open to the sky stay lit: rough ${roughOpen.toFixed(4)} and metal ${metalOpen.toFixed(4)} (over half and four fifths of GI off's)`)

    // The frames: an open street, a sealed ball of white concrete on the yard (7 m across inside; concrete spans 9 m,
    // kinds.rs `spans`, where plaster's dome fell in) and the works yard's office of glass (city.rs stamp_office).
    const street = await lumIn(page, [0, 0.5, 1, 1])
    await realmShot(page, join(out, `street-gi-${tag}.png`))
    const ball = await page.evaluate(() => {
      const e = globalThis.engine, x = 60, z = 470, y = e.ground(x, z) + 3, c = [x * 10, Math.round(y * 10), z * 10]
      e.set(c, 45, 7 | (1 << 8))
      e.set(c, 35, 0)
      return { x, y, z }
    })
    await page.waitForFunction(() => !globalThis.engine.settling, null, { timeout: 30_000 }).catch(() => {})
    await page.waitForFunction(() => globalThis.engine.dropping === 0, null, { timeout: 30_000 }).catch(() => {})
    const room = async (pose, name) => {
      await page.evaluate((p) => Object.assign(globalThis.engine.pose, p), pose)
      await page.waitForTimeout(500)
      await still(page, { sun: true })
      await page.waitForTimeout(5000)
      const looks = []
      for (let k = 0; k < 3; k++) { if (k) await page.waitForTimeout(1500); looks.push(await lumIn(page, [0.25, 0.45, 0.75, 0.85])) }
      await realmShot(page, join(out, `room-${name}-${tag}.png`))
      return looks.sort((a, b) => a - b)[1]
    }
    const sealed = await room({ x: ball.x, y: ball.y - 1.6, z: ball.z - 2, yaw: Math.PI, pitch: -0.75 }, 'sealed')
    const office = await page.evaluate(() => globalThis.engine.ground(100, 460) + 1.7)
    const windowed = await room({ x: 97, y: office, z: 456, yaw: Math.PI * 0.75, pitch: -0.55 }, 'window')
    const gi = await page.evaluate(() => globalThis.engine.gi.active)
    console.log(`  rooms (frames): GI ${gi}; median luminance: the open street ${street.toFixed(4)}, the sealed ball's floor ${sealed.toFixed(4)}, the glass office's floor ${windowed.toFixed(4)}`)
    check(gi && sealed < 0.25 * street, `in the frame, a sealed room's floor under GI is darker than a quarter of the open street (${sealed.toFixed(4)} against ${street.toFixed(4)})`)
    // The office's walls are glass, which GI passes by day (gi-world.ts): its floor must stay lit. Before the floor
    // changed it was 0.0953 against the street's 0.1177; under this change GI alone lights it to 0.0118.
    check(gi && windowed > 0.4 * street, `in the frame, the glass office's floor under GI stays lit: ${windowed.toFixed(4)}, over two fifths of the open street's ${street.toFixed(4)}`)
  }
} catch (e) {
  failures.push(String(e?.stack ?? e))
}
await finish('fog-water-rooms')
