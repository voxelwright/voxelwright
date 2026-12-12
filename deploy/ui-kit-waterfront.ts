// A small San Francisco waterfront model for the touch specimen. Draw it into
// the bench's scene texture before building the reflection pyramid. No game
// session, player, streaming world or second GPU device is needed on this page.
function waterfront() {
  const parts: number[] = []
  // Metres, +Z down the street. Each instance has its own linear albedo.
  function block(x: number, y: number, z: number, w: number, h: number, d: number, rgb: number, surface = 0) {
    parts.push(x, y, z, w, h, d, ...[16, 8, 0].map(shift => ((rgb >> shift & 255) / 255) ** 2.2), surface)
  }
  const pale = 0xf1e9d6, iron = 0x454b50
  block(0, 68, 290, 900, 280, 1, 0xb6ddfa, 1)
  block(-110, -2, 137, 280, .3, 300, 0x6496a5, 2)
  block(0, -.25, 86, 10, .5, 194, 0x757474, 3)
  block(6, .03, 84, 2.8, .25, 194, 0xcec5b6)
  block(-6, .03, 84, 2.8, .25, 194, 0xc0bcb4)
  for (let z = 2; z < 150; z += 5) {
    block(0, .012, z, .13, .02, 2.35, 0xffc655)
    for (const sign of [-1, 1]) block(sign * 4.25, .012, z, .09, .02, 5, pale)
    block(-7, .75, z, .18, 1.4, .18, iron)
    block(-7, 1.4, z, .28, .13, .28, pale)
    for (let i = 1; i < 5; i++) block(-7, .67, z + i, .055, 1.08, .055, iron)
  }
  for (const y of [.56, 1.14]) block(-7, y, 73, .11, .09, 150, iron)
  for (let x = -4; x <= 4; x++) block(x, .018, 24, .58, .02, 2.6, pale)
  // Headlands, city blocks and towers beyond the street.
  for (let i = 0; i < 98; i++) {
    const x = -275 + 5 * i
    const h = 12 + 7 * Math.cos(i * .22) + 2.4 * Math.sin(i * .78)
    block(x, h * .5 - 4, 247, 5.1, h, 22, 0x607886)
    if (x < -44 || x > 65) continue
    const tower = 7 + ((i * 31) % 17) + (x === 15 ? 37 : x === -10 ? 22 : 0)
    const z = 146 + (i * 23) % 48
    block(x, tower / 2, z, 5, tower, 8, i % 3 ? 0x91a8b7 : 0xebe3d6)
    for (let y = 4; y < tower; y += 2.4) block(x, y, z - 4, 4.5, 1, .12, 0x577280)
    if (tower > 32) block(x, tower + 3, z, 1, 6, 1, 0xb2c1c7)
  }
  // Suspension bridge, seen across the bay.
  const red = 0xbd4124
  block(-108, 6.4, 120, 182, 1.45, 6, red)
  for (const x of [-100, -40]) {
    block(x, 0, 120, 6, 4, 9, 0xb2a798)
    for (const z of [117, 123]) block(x, 15, z, 2, 31, 1.5, red)
    for (let y = 9; y <= 30; y += 4) block(x, y, 120, 1.8, 1.24, 7, red)
  }
  for (let i = -120; i <= 50; i++) {
    const u = Math.max(0, 1 - Math.abs(Math.abs(i) - 30) / 30)
    const y = 9 + 20 * u * u
    block(i - 70, y, 117, 1.08, .58 + u * .9, .6, red)
    if (i % 3 === 0) block(i - 70, (y + 7) / 2, 117, .17, y - 7, .17, red)
  }
  // Terraced houses. Projecting windows, sills and mouldings cast the
  // alternating bands of light down the right side of the street.
  const plaster = [0x7399a1, 0xe7c493, 0xb45e45, 0xefe5c9, 0x8ca88e, 0xcc9979]
  for (let i = 0; i < 14; i++) {
    const z = 11 + 8 * i
    const paint = plaster[i % plaster.length]
    const floors = i % 4 === 2 ? 2 : 3
    block(12, floors * 1.52, z, 9, floors * 3.04, 7.95, paint)
    block(12, floors * 3.04, z, 9.6, .45, 8, pale)
    block(12, floors * 3.04 + .34, z, 9.3, .22, 8, iron)
    for (let j = 0; j < floors; j++) {
      const y = 1.65 + j * 3
      for (const k of [-2, 1.55]) {
        const bay = j === 0 ? .18 : .65
        block(7.5, y, z + k, 2 * bay, 2.7, 2.8, paint)
        block(7.44 - bay, y, z + k, .18, 2.05, 2.43, pale)
        block(7.5, y, z + k - 1.45, bay * 1.6, 1.7, .1, 0x354550)
        for (const u of [-.75, 0, .75]) block(7.32 - bay, y, z + k + u, .1, 1.76, .62, 0x34485a)
        for (const h of [-1.02, 1.06]) block(7.31 - bay, y + h, z + k, .44, .14, 2.65, pale)
      }
      block(7.25, y - 1.37, z, .8, .16, 8, pale)
      for (let w = 9; w < 16; w += 2) block(w, y, z - 4, 1.1, 1.78, .14, 0x394350)
    }
    if (i % 3 === 1) {
      block(5.45, 1.9, z, .37, 3.8, .37, 0x544034)
      for (let n = 0; n < 24; n++) {
        const t = n * 2.4
        block(5.4 + Math.cos(t) * 1.2, 4.5 + Math.sin(n * 1.6), z + Math.sin(t) * 1.25,
          1.35, 1.25, 1.48, [0x6c8b40, 0x486724, 0x879943, 0x425527][n % 4])
      }
      block(-5.7, 2.54, z, .11, 5.1, .11, iron)
      block(-5.24, 5, z, 1, .11, .11, iron)
      block(-4.53, 4.97, z, .74, .2, .38, iron)
    }
  }
  return new Float32Array(parts)
}

const shader = /* wgsl */ `
struct Camera { position: vec3f, aspect: f32, sun: f32, headlights: f32 }
@group(0) @binding(0) var<uniform> cam: Camera;
struct Out {
  @builtin(position) clip: vec4f,
  @location(0) world: vec3f,
  @location(1) @interpolate(flat) color: vec4f,
}
@vertex fn vs(@builtin(vertex_index) i: u32, @location(0) origin: vec3f,
  @location(1) size: vec3f, @location(2) material: vec4f) -> Out {
  let face = i / 6u;
  let axis = face / 2u;
  let sign = f32(face % 2u) * 2.0 - 1.0;
  let v = array<u32, 6>(0u, 1u, 2u, 2u, 1u, 3u)[i % 6u];
  var q = vec3f(0.0);
  q[axis] = sign;
  q[(axis + 1u) % 3u] = f32(v & 1u) * 2.0 - 1.0;
  q[(axis + 2u) % 3u] = f32(v >> 1u) * 2.0 - 1.0;
  let p = origin + q * size * .5;
  let eye = p - cam.position;
  var normal = vec3f(0.0);
  normal[axis] = sign;
  let sun = normalize(vec3f(-.56, cam.sun, -.34));
  let light = .42 + .78 * max(dot(normal, sun), 0.0);
  var o: Out;
  o.clip = vec4f(eye.x * 1.12, eye.y * cam.aspect * 1.12 + .045 * eye.z, eye.z - .16, eye.z);
  o.world = p;
  o.color = vec4f(material.rgb * select(light, 1.0, material.w == 1.0), material.w);
  return o;
}
@fragment fn fs(i: Out) -> @location(0) vec4f {
  let p = i.world;
  let eye = p - cam.position;
  let haze = 1.0 - exp(-eye.z * .0026);
  let horizon = vec3f(.9, .88, .81);
  var c = i.color.rgb;
  if (i.color.w == 1.0) {
    c = mix(horizon, vec3f(.16, .51, .93), smoothstep(0.0, .35, eye.y / eye.z));
  } else {
    if (i.color.w == 2.0) {
      let ripple = sin(p.z * 3.1 + sin(p.x * 2.0)) * sin(p.x * .9 + p.z * 1.3);
      c *= .97 + .12 * ripple + .35 * pow(max(ripple, 0.0), 12.0);
    }
    if (i.color.w == 3.0) {
      let block = fract((p.z - p.x * .45) / 24.0);
      let shade = smoothstep(.9, 1.35, p.x) * smoothstep(.12, .16, block) * (1.0 - smoothstep(.54, .58, block));
      c *= 1.0 - .47 * shade;
      c += vec3f(.7,.61,.32) * cam.headlights * exp(-.06 * eye.x * eye.x - .006 * (eye.z - 7.0) * (eye.z - 7.0));
    }
    c = mix(c, horizon, haze * .78);
  }
  return vec4f(c * cam.sun * cam.sun, 1.0);
}`

export async function makeWaterfront(device: GPUDevice) {
  const module = device.createShaderModule({ label: 'UI Kit waterfront', code: shader })
  const format = 'rgba8unorm-srgb'
  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs', buffers: [{ arrayStride: 40, stepMode: 'instance', attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x4' },
    ] }] },
    fragment: { module, entryPoint: 'fs', targets: [{ format }] },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  })
  const blocks = waterfront()
  const vertices = device.createBuffer({ size: blocks.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(vertices, 0, blocks)
  const camera = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: camera } }] })
  let texture: GPUTexture | undefined, depth: GPUTexture | undefined
  const params = new Float32Array(8)
  return {
    draw(cmd: GPUCommandEncoder, scene: GPUTexture, rect: DOMRect, viewport: readonly [number, number],
      pan: number, travel: number, light: number, headlights: boolean) {
      const sx = scene.width / viewport[0], sy = scene.height / viewport[1]
      const w = Math.round(rect.width * sx), h = Math.round(rect.height * sy)
      const left = Math.round(rect.x * sx), top = Math.round(rect.y * sy)
      const x = Math.max(left, 0), y = Math.max(top, 0)
      const width = Math.min(scene.width, left + w) - x, height = Math.min(scene.height, top + h) - y
      if (width < 1 || height < 1) return
      if (!texture || w !== texture.width || h !== texture.height) {
        texture?.destroy()
        depth?.destroy()
        texture = device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        depth = device.createTexture({ size: [w, h], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT })
      }
      params.set([pan, 3.3, 1 + travel, w / h, light, Number(headlights)])
      device.queue.writeBuffer(camera, 0, params)
      const pass = cmd.beginRenderPass({
        colorAttachments: [{ view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [.43,.72,.92,1] }],
        depthStencilAttachment: { view: depth!.createView(), depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'discard' },
      })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      pass.setVertexBuffer(0, vertices)
      pass.draw(36, blocks.length / 10)
      pass.end()
      cmd.copyTextureToTexture({ texture, origin: [x - left, y - top] }, { texture: scene, origin: [x, y] }, [width, height])
    },
    destroy() {
      vertices.destroy()
      camera.destroy()
      depth?.destroy()
      texture?.destroy()
    },
  }
}
