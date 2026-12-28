// Rooms under voxel GI (#407), read from what the GPU drew. On `high` the GI is a room's ambient: a windowless room
// must go dark (but stay readable), a room behind glass must be lit by what comes through its panes, and smooth or
// metal faces indoors must stop mirroring the open sky.
//
// Four places at one o'clock by day, each the median luminance (linear, of the tone-mapped picture) of a box of the
// frame, GI on: the open street; the works yard's canopy (city.rs stamp_canopy: a concrete roof on posts, open on every
// side); the yard's glass office (stamp_office: the same kind of roof, walled in glass); and a sealed ball of concrete
// made on the yard. The canopy is the office without its glass, so it is what the office's floor is held against.
// The light itself (march.ts LIGHT's shadePbrAo) is also run on the GPU with the page's globals, for the mirror.
//
//   node test/rooms-gi.mjs [--out /tmp/lane-e-rooms] [--tag new] [--gi-off]
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { arg, realmShot, shotBuffer, start, still } from './kit.mjs'
import { lookFrom } from './rows.mjs'
import { mirrorPage } from './lib/mirror.mjs'

const out = arg('out', join(tmpdir(), 'voxelwright-rooms-gi'))
const tag = arg('tag', 'new')
const giOn = !process.argv.includes('--gi-off')
mkdirSync(out, { recursive: true })
const { city, check, failures, finish } = await start()

/** Median luminance (linear 0..1, of the tone-mapped sRGB picture) in a box of the canvas: [x0, y0, x1, y1] as shares
 * of it. The median, so that a few loose pieces lying in the box do not move it. */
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

/** The eye at a pose; once the town round it is made and its sun drawn, GI is let settle and the floor is read three
 * times (the middle one kept: GI is noisy frame to frame), and the frame kept as `<name>-<tag>.png`. */
const FLOOR = [0.25, 0.5, 0.75, 0.9]
const look = async (page, pose, name, box = FLOOR) => {
  if (pose) await page.evaluate((p) => Object.assign(globalThis.engine.pose, p), pose)
  await page.waitForTimeout(500)
  await still(page, { sun: true })
  await page.waitForTimeout(5000)
  const looks = []
  for (let k = 0; k < 3; k++) { if (k) await page.waitForTimeout(1500); looks.push(await lumIn(page, box)) }
  await realmShot(page, join(out, `${name}-${tag}.png`))
  return looks.sort((a, b) => a - b)[1]
}

try {
  const page = await city('fire=0&gi=1', { size: [1280, 720], dpr: 1, beforeGoto: mirrorPage })
  // The engine facade mounts before the lighting controls arrive in the second stage of boot.
  await page.waitForFunction(() => { const e = globalThis.engine; return e?.gi && e.sunRoom && e.march }, null, { timeout: 90000 })
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #realm, #boards { display: none }' })
  // Draw up to 16 sun tiles per frame so each camera move settles within the test budget.
  await page.evaluate((on) => { const e = globalThis.engine; e.sunRoom.fixed = 16; e.hour = 13; e.rain = 0; e.march.fog = 0; e.scale = 1; e.gi.enabled = on; e.resting = false }, giOn)
  await lookFrom(page, [70, 407], 1.6, [70, 440], 1)
  const street = await look(page, null, 'street', [0, 0.5, 1, 1])

  // The light itself on the GPU with the page's globals: a face GI finds sealed (no light gathered) and one it finds
  // open (gathering the sky's fill), rough and metal, against the same face with GI off, by day and by night.
  const probeLight = () => page.evaluate(async () => {
    const e = globalThis.engine, { device } = e.gpu, { GLOBALS, LIGHT } = await import('/page/march.ts')
    const CASES = [
      // [GI's irradiance (-1: the sky's fill), how much GI is used, metallic, roughness]
      [0, 0, 0, 0.9], [0, 1, 0, 0.9], [-1, 1, 0, 0.9],
      [0, 0, 1, 0.25], [0, 1, 1, 0.25], [-1, 1, 1, 0.25],
    ]
    const code = `${GLOBALS}
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read_write> out: array<vec4f, ${CASES.length}>;
${LIGHT}
const CASES = array<vec4f, ${CASES.length}>(${CASES.map((c) => `vec4f(${c.map((v) => v.toFixed(3)).join(', ')})`).join(', ')});
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let c = CASES[id.x];
  roomLit = 1.0; skyLit = 1.0;
  giOverride = vec4f(select(vec3f(c.x), g.lightFill.rgb, c.x < 0.0), c.y);
  let rgb = shadePbrAo(vec3f(0.7), vec3f(0.0, 1.0, 0.0), normalize(vec3f(0.3, -0.7, 0.4)), g.sun, 0.0, 0.0, vec3f(0.8), 0.8, c.w, 0.0, c.z);
  out[id.x] = vec4f(rgb, dot(rgb, vec3f(0.2126, 0.7152, 0.0722)));
}`
    const module = device.createShaderModule({ code })
    const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}: ${m.message}`)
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
  const light = await probeLight()
  if (light.errors) throw new Error(`the light did not compile: ${light.errors.join('; ')}`)
  const [rough, roughSealed, roughOpen, metal, metalSealed, metalOpen] = light.lum
  console.log(`  light: rough GI off ${rough.toFixed(4)}, GI sealed ${roughSealed.toFixed(4)}, GI open ${roughOpen.toFixed(4)}; metal GI off ${metal.toFixed(4)}, GI sealed ${metalSealed.toFixed(4)}, GI open ${metalOpen.toFixed(4)}`)
  await page.evaluate(() => { globalThis.engine.hour = 22 })
  await page.waitForTimeout(200)
  const nightLight = await probeLight()
  if (nightLight.errors) throw new Error(`the night light did not compile: ${nightLight.errors.join('; ')}`)
  const [nRough, nRoughSealed, , nMetal, nMetalSealed] = nightLight.lum
  console.log(`  night light: rough GI off ${nRough.toFixed(4)}, GI sealed ${nRoughSealed.toFixed(4)}; metal GI off ${nMetal.toFixed(4)}, GI sealed ${nMetalSealed.toFixed(4)}`)
  await page.evaluate(() => { globalThis.engine.hour = 13 })

  // What a pane mirrors where a trace has no answer (#2580): never the white haze at the sky's foot, which stood in every
  // shop window 40 m off as a sheet of white. Down the street and across it, against that haze, by day.
  const panes = await page.evaluate(async () => {
    const e = globalThis.engine, { device } = e.gpu, { GLOBALS, LIGHT, AIR, NOISE } = await import('/page/march.ts')
    const { STREET_IN_GLASS_WGSL } = await import('/page/march-trace.ts')
    const code = `${GLOBALS}
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read_write> out: array<f32, 5>;
${LIGHT}
${NOISE}
${AIR}
${STREET_IN_GLASS_WGSL}
@compute @workgroup_size(1) fn main() {
  let lum = vec3f(0.2126, 0.7152, 0.0722);
  let level = normalize(vec3f(1.0, 0.02, 0.2)); let down = normalize(vec3f(1.0, -0.03, 0.2)); let up = normalize(vec3f(1.0, 0.8, 0.2));
  out[0] = dot(hazeColour(level), lum);
  out[1] = dot(acrossStreet(level, hazeColour(level)), lum);
  out[2] = dot(overStreet(down, hazeColour(down)), lum);
  out[3] = dot(acrossStreet(up, vec3f(1.0)), lum);
  out[4] = dot(overStreet(up, vec3f(1.0)), lum);
}`
    const module = device.createShaderModule({ code })
    const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}: ${m.message}`)
    if (errors.length) return { errors }
    const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } })
    const buf = device.createBuffer({ size: 20, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }), read = device.createBuffer({ size: 20, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: e.march.globals } }, { binding: 1, resource: { buffer: buf } }] })
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
    pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(1); pass.end()
    encoder.copyBufferToBuffer(buf, 0, read, 0, 20)
    device.queue.submit([encoder.finish()])
    await read.mapAsync(GPUMapMode.READ)
    return { lum: [...new Float32Array(read.getMappedRange())] }
  })
  if (panes.errors) throw new Error(`the panes' light did not compile: ${panes.errors.join('; ')}`)
  const [hazeFoot, across, below, upAcross, upOver] = panes.lum
  check(across < 0.5 * hazeFoot && below < 0.5 * hazeFoot, `a pane mirrors a street, not the haze at the sky's foot (${hazeFoot.toFixed(3)}): ${across.toFixed(3)} with nothing traced, ${below.toFixed(3)} where a ray found nothing`)
  check(upAcross > 0.99 && upOver > 0.99, 'and the sky over the roofs')
  // (Both passes that have a say in it ask `PANE_ASK`: a shop's pane 100 m down a street, cells of 10 cm, 1080 lines at 60 degrees.)
  const { VIS_PACK_WGSL } = await import('../page/march-trace/common.ts')
  const least = Number(/const PANE_ASK = ([0-9.]+);/.exec(VIS_PACK_WGSL)?.[1]), across100 = 1 / (1000 * 2 * Math.tan(Math.PI / 6) / 1080)
  check(across100 >= least, `what a pane 100 m down the street mirrors is traced: a cell of it is ${across100.toFixed(2)} pixels wide, and ${least} is the least`)

  // The yard's canopy (cells 400..550 by 470..550 of the block at z 4000) and its glass office (940..1060 by 550..650),
  // each seen from inside, near a corner, looking down across the floor.
  const canopyY = await page.evaluate(() => globalThis.engine.ground(47, 451) + 1.7)
  const canopy = await look(page, { x: 42, y: canopyY, z: 448, yaw: Math.PI * 0.75, pitch: -0.55 }, 'canopy')
  const officeY = await page.evaluate(() => globalThis.engine.ground(100, 460) + 1.7)
  const office = await look(page, { x: 97, y: officeY, z: 456, yaw: Math.PI * 0.75, pitch: -0.55 }, 'office')

  // A sealed ball of white concrete on the yard (7 m across inside; concrete spans 9 m, kinds.rs `spans`).
  const ball = await page.evaluate(() => {
    const e = globalThis.engine, x = 60, z = 470, y = e.ground(x, z) + 3, c = [x * 10, Math.round(y * 10), z * 10]
    e.set(c, 45, 7 | (1 << 8))
    e.set(c, 35, 0)
    return { x, y, z }
  })
  await page.waitForFunction(() => !globalThis.engine.settling && globalThis.engine.dropping === 0, null, { timeout: 30_000 }).catch(() => {})
  const sealed = await look(page, { x: ball.x, y: ball.y - 1.6, z: ball.z - 2, yaw: Math.PI, pitch: -0.75 }, 'sealed')
  const gi = await page.evaluate(() => globalThis.engine.gi.active)

  console.log(`  rooms (GI ${gi ? 'on' : 'off'}): median floor luminance: street ${street.toFixed(4)}, canopy ${canopy.toFixed(4)}, glass office ${office.toFixed(4)}, sealed ${sealed.toFixed(4)}`)
  if (giOn) {
    check(gi, 'GI draws on this page')
    check(sealed < 0.1 * street, `a sealed room's floor is dark: ${sealed.toFixed(4)}, under a tenth of the street's ${street.toFixed(4)}`)
    check(sealed > 0.002, `a sealed room's floor stays readable, not black: ${sealed.toFixed(4)} over 0.002`)
    // Near its panes the office's floor sees about half the sky (a 2.7 m ceiling, panes on every side): by day it must
    // keep at least a quarter of the sunlit street, which the tone curve's toe makes a plainly lit floor. (The canopy's
    // floor is the yard's dark ground, so it is printed, not held against the office's concrete.)
    check(office > 0.25 * street, `the glass office's floor is lit by its panes: ${office.toFixed(4)}, over a quarter of the street's ${street.toFixed(4)}`)
    check(office > 3 * sealed, `the glass office is plainly brighter than the sealed room: ${office.toFixed(4)} against ${sealed.toFixed(4)}`)
    check(metalSealed < 0.25 * metal, `a metal face GI finds sealed mirrors no sky: ${metalSealed.toFixed(4)}, under a quarter of GI off's ${metal.toFixed(4)}`)
    check(nRoughSealed < nRough * 0.6 && nMetalSealed < 0.25 * nMetal, `at night a sealed room stays dark (rough ${nRoughSealed.toFixed(4)} vs GI off ${nRough.toFixed(4)}) and metal mirrors no sky (${nMetalSealed.toFixed(4)} vs ${nMetal.toFixed(4)})`)
    check(roughOpen > 0.5 * rough && metalOpen > 0.8 * metal, `faces GI finds open stay lit: rough ${roughOpen.toFixed(4)} (GI off ${rough.toFixed(4)}), metal ${metalOpen.toFixed(4)} (GI off ${metal.toFixed(4)})`)
  }
} catch (e) {
  failures.push(String(e?.stack ?? e))
}
await finish('rooms-gi')
