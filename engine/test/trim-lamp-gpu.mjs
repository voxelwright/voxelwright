// A black panel under a lamp (#2591). The player's car stands on a wet street with a car behind it: its black tail panel lay
// in one wide highlight from side to side and read as grey plastic with a torn black edge.
// The lamps' own shading (page/lights.ts) over a plate the size of that panel, lit by a head lamp behind the camera:
//   - satin black stays black over most of its width, with a soft glow at most where the lamp mirrors (a third of the light a red panel has, before, over all of it);
//   - glossy black keeps its glint, bright and small; red and white paint are lit as paint.
//
//   node test/trim-lamp-gpu.mjs   (needs a GPU turn; about 8 s)
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()
try {
  const page = await open()
  const at = `${url}/trim-lamp-gpu.html`
  await page.route(at, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>a black panel under a lamp</title>' }))
  await page.goto(at)
  const seen = await page.evaluate(async () => {
    const [{ openGpu }, { createLocalLights, localLightsEval, LOCAL_LIGHTS_STRUCT }] = await Promise.all([import('/probe/gpu.ts'), import('/page/lights.ts')])
    const { device } = await openGpu(), WIDE = 33, HIGH = 9
    // Its paint (linear), its roughness and its coat, as the car's materials say after the rain's film.
    const finishes = [['satin', [0.006, 0.006, 0.006], 0.24, 0.6], ['gloss', [0.006, 0.006, 0.006], 0.075, 1], ['red', [0.5, 0.01, 0.01], 0.24, 0.9], ['white', [0.7, 0.7, 0.7], 0.24, 0.9]]
    device.pushErrorScope('validation')
    const lights = createLocalLights(device)
    // The panel faces +z and a little up, 1.4 m over the road; the eye is 4.5 m behind it, and a car's lamp 8 m, where the
    // panel's left half mirrors it into the eye.
    lights.beginFrame({ eye: [0, 32, 45], forward: [0, -0.25, -0.97], right: [1, 0, 0], up: [0, 0.97, -0.25], tanHalf: 0.6 }, 0, 0, 0, 'high', 1, 0)
    lights.addSpot(-16, 11, 79, 0.12, 0.04, -0.99, 2.2, 2.1, 1.9, 400, 60, 0.2, 0.9, 0, 0, 1, 50)
    lights.finishFrame()
    const out = device.createBuffer({ size: finishes.length * WIDE * HIGH * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const read = device.createBuffer({ size: out.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const code = `${LOCAL_LIGHTS_STRUCT}
@group(0) @binding(0) var<uniform> localLights: LocalLights;
@group(0) @binding(1) var<storage, read_write> told: array<vec4f>;
${localLightsEval()}
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let p = vec3f((f32(id.x) / ${WIDE - 1}.0 - 0.5) * 22.0, 14.0 + (f32(id.y) / ${HIGH - 1}.0 - 0.5) * 5.0, 0.0);
  var paint = array<vec4f, ${finishes.length}>(${finishes.map(([, c, r]) => `vec4f(${[...c, r].map((v) => v.toFixed(4)).join(', ')})`).join(', ')});
  var coat = array<f32, ${finishes.length}>(${finishes.map(([, , , c]) => c.toFixed(2)).join(', ')});
  let f = paint[id.z];
  told[id.z * ${WIDE * HIGH}u + id.y * ${WIDE}u + id.x] = vec4f(evalLocalLights(p, normalize(vec3f(0.0, 0.17, 0.985)), normalize(p - vec3f(0.0, 32.0, 45.0)), f.rgb, f.a, coat[id.z], 0.0), 1.0);
}`
    const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code }), entryPoint: 'main' } })
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: lights.buffer } }, { binding: 1, resource: { buffer: out } }] })
    const encoder = device.createCommandEncoder(), p = encoder.beginComputePass()
    p.setPipeline(pipeline); p.setBindGroup(0, group); p.dispatchWorkgroups(WIDE, HIGH, finishes.length); p.end()
    encoder.copyBufferToBuffer(out, 0, read, 0, out.size)
    device.queue.submit([encoder.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const f = new Float32Array(read.getMappedRange()).slice(), n = WIDE * HIGH, told = { count: lights.count }
    for (const [i, [name]] of finishes.entries()) {
      const lum = Array.from({ length: n }, (_, k) => { const o = (i * n + k) * 4; return 0.2126 * f[o] + 0.7152 * f[o + 1] + 0.0722 * f[o + 2] }).sort((a, b) => a - b)
      told[name] = { mid: +lum[n >> 1].toFixed(4), most: +lum[Math.floor(n * 0.9)].toFixed(4), top: +lum[n - 1].toFixed(4) }
    }
    return { ...told, error: (await device.popErrorScope())?.message ?? null }
  })
  const say = (o) => `middle ${o.mid}, nine tenths under ${o.most}, brightest ${o.top}`
  check(!seen.error && seen.count === 1, `the lamp lights the panel without a validation error${seen.error ? `: ${seen.error}` : ''}`)
  check(seen.satin.mid <= 0.03 && seen.satin.most <= 0.11, `satin black stays black under a lamp behind it (${say(seen.satin)})`)
  check(seen.gloss.top >= 0.25 && seen.gloss.mid <= 0.03, `glossy black keeps a small bright glint (${say(seen.gloss)})`)
  check(seen.red.mid >= 0.03 && seen.white.mid >= 0.12, `paint is lit as paint (red: ${say(seen.red)}; white: ${say(seen.white)})`)
} catch (e) {
  check(false, `trim-lamp-gpu: ${e.message}`)
}
await finish('trim-lamp-gpu')
