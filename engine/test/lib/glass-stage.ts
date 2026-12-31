// A live HDR picture under the page's own HUD pass, for checks that read frames back from the canvas (#2414, #2437):
// a flat field or a photograph brought back to scene light, round lamps on it, the page's own tone map and mount.
// The module that holds it has a full-window <canvas id="view">. It leaves `mount`,
// `device`, `dpr` and `window.__photo` / `window.__frame` behind.
export const STAGE_IMPORTS = `
  import { glow, DISPLAY_TRANSFORM_WGSL } from '/page/glow.ts'
  import { mountHwUi } from '/page/hw-ui/mount.ts'
  const canvas = document.getElementById('view'), dpr = devicePixelRatio
  canvas.width = Math.round(innerWidth * dpr); canvas.height = Math.round(innerHeight * dpr)
`
export const STAGE = `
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
`
