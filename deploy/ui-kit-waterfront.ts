// A small San Francisco waterfront model for the touch specimen. Draw it into
// the bench's scene texture before building the reflection pyramid. No game
// session, player, streaming world or second GPU device is needed on this page.
function waterfront(hillside: boolean) {
  const parts: number[] = []
  // Metres, +Z down the street. Each instance has its own linear albedo.
  function block(x: number, y: number, z: number, w: number, h: number, d: number, rgb: number, surface = 0) {
    parts.push(x, y, z, w, h, d, ...[16, 8, 0].map(shift => ((rgb >> shift & 255) / 255) ** 2.2), surface)
  }
  const pale = 0xf1e9d6, iron = 0x454b50
  block(0, 68, 290, 900, 280, 1, 0xb6ddfa, 1)
  block(-110, -2, 137, 280, .3, 300, 0x547484, 2)
  block(0, -.25, 86, 10, .5, 194, 0x666462, 3)
  block(6, .03, 84, 2.8, .25, 194, 0xcec5b6)
  block(-6, .03, 84, 2.8, .25, 194, 0xc0bcb4)
  for (let z = 2; z < 150; z += 5) {
    for (const sign of [-1, 1]) block(.14 * sign, .012, z, .10, .02, 5, 0xf2bb55)
    for (const sign of [-1, 1]) block(sign * 4.25, .012, z, .09, .02, 5, pale)
    if (hillside) {
      for (const sign of [-1, 1]) {
        // A slot between the rails for each grip, on each side of the street.
        for (const x of [1.1, 2.4]) block(sign * x, .022, z, .1, .02, 5, iron)
        block(sign * 1.75, .022, z, .08, .02, 5, 0x353430)
      }
      continue
    }
    block(-7, .75, z, .18, 1.4, .18, iron)
    block(-7, 1.4, z, .28, .13, .28, pale)
    for (let i = 1; i < 5; i++) block(-7, .67, z + i, .055, 1.08, .055, iron)
  }
  for (let x = -4; x <= 4; x++) block(x, .018, 24, .58, .02, 2.6, pale)
  if (hillside) {
    // Cable cars, one in each direction. Open platforms at both ends,
    // clerestory roof, glazed centre section and brass corner posts.
    for (const [x, z, paint] of [[-1.75, 18, 0x8d2c1a], [1.75, 36, 0xd58c2e]]) {
      block(x, .32, z, 2.22, .55, 6.4, 0x332b29)
      block(x, .87, z, 2.34, .72, 6.5, paint)
      block(x, 1.24, z, 2.4, .13, 6.56, pale)
      block(x, 1.80, z, 2.20, 1.08, 3.6, 0x483c35)
      for (const end of [-1, 1]) {
        for (const post of [-1, -.37, .37, 1]) block(x + post, 1.82, z + end * 3.1, .1, 1.29, .12, pale)
        for (let i = -3; i < 4; i++) block(x + end * 1.06, 1.82, z + i, .1, 1.26, .09, 0xeaaf64)
        block(x, .87, z + end * 3.25, .28, .28, .1, 0xffd48a)
      }
      block(x, 2.5, z, 2.55, .22, 6.9, 0x693328)
      block(x, 2.67, z, 1.72, .22, 5.8, 0x2e2722)
      block(x, 2.85, z, 1.87, .17, 6, 0xcb7a38)
    }
  } else {
    for (const y of [.56, 1.14]) block(-7, y, 73, .11, .09, 150, iron)
    // Pier piles sit below the deck. The boats, apron and railings
    // move against the farther shore when the player steers.
    for (const z of [30, 53]) {
      block(-16, -.36, z, 18, .43, 3, 0x826049)
      for (let x = -24; x < -7; x += 2) {
        block(x, -.83, z - 1.33, .38, 3.5, .38, 0x5d4940)
        block(x, .96, z - 1.33, .4, .11, .4, pale)
      }
    }
    for (const [x, z] of [[-24, 39], [-28, 62], [-16, 49]]) {
      block(x, -1.55, z, 5.9, .85, 2.2, pale)
      block(x, -.97, z, 3.8, .55, 1.7, 0x445766)
      block(x, 2.55, z, .1, 8, .1, iron)
      for (let i = 0; i < 14; i++) {
        const span = (14 - i) * .19
        block(x - span / 2, -.33 + i * .45, z, span, .46, .08, pale)
      }
    }
  }
  // Moving the eye past volumes at street level makes the scale of
  // the houses readable even in a phone-sized window.
  for (const [x, z, paint] of [[-2, 55, 0x40789a], [2, 70, 0xf0ae47], [3.55, 26, 0xa02d1c], [3.5, 44, 0xeee7db], [-3.68, hillside ? 15 : 41, 0x7293ae]]) {
    block(x, .06, z, 2.1, .035, 4.3, 0x332f2b)
    block(x, .63, z, 1.85, .69, 4.1, paint)
    block(x, 1.12, z, 1.64, .59, 2.52, 0x2d3a41)
    block(x, 1.47, z, 1.59, .14, 2.41, paint)
    for (const dir of [-1, 1]) {
      block(x + dir * .58, .76, z - 2.08, .43, .18, .09, x < 0 ? pale : 0xe85323)
      for (const end of [-1, 1]) block(x + dir * .81, .37, z + end * 1.3, .3, .7, .67, 0x222327)
    }
  }
  // Headlands, city blocks and towers beyond the street.
  for (let i = 0; i < 98; i++) {
    const x = -275 + 5 * i
    const h = 12 + 7 * Math.cos(i * .22) + 2.4 * Math.sin(i * .78)
    block(x, h * .5 - 4, 247, 5.1, h, 22, 0x607886)
    if (hillside || x < 14 || x > 155) continue
    const tower = 7 + ((i * 31) % 17) + (x === 85 ? 37 : x === 115 || x === 65 ? 22 : 0)
    const z = 146 + (i * 23) % 48
    block(x, tower / 2, z, 5, tower, 8, i % 3 ? 0x91a8b7 : 0xebe3d6)
    for (let y = 4; y < tower; y += 2.4) block(x, y, z - 4, 4.5, 1, .12, 0x577280)
    if (x === 85) {
      for (let j = 0; j < 12; j++) block(x, tower + j, z, 5 - j * .4, 1.05, 5 - j * .4, 0xe3d8c5)
    } else if (tower > 32) block(x, tower + 3, z, 1, 6, 1, 0xb2c1c7)
  }
  // Suspension bridge, seen across the bay.
  const red = 0xa33523
  const span = hillside ? 21 : 31
  const centre = hillside ? 31 : -62
  block(centre, 6.4, 120, 182, 1.45, 6, red)
  for (const x of [centre - span, centre + span]) {
    block(x, 0, 120, 6, 4, 9, 0xb2a798)
    for (const z of [117, 123]) block(x, 15, z, 2, 31, 1.5, red)
    for (let y = 9; y <= 30; y += 4) block(x, y, 120, 1.8, 1.24, 7, red)
  }
  for (let i = -2 * span; i <= 2 * span; i++) {
    const u = Math.max(0, 1 - Math.abs(Math.abs(i) - span) / span)
    const y = 9 + 20 * u * u
    block(i + centre, y, 117, 1.08, .58 + u * .9, .6, red)
    if (i % 3 === 0) block(i + centre, (y + 7) / 2, 117, .17, y - 7, .17, red)
  }
  // The mobile view looks down from the terraces on both sides.
  // Mirror the projecting windows and sills about the street centre.
  const plaster = [0x7399a1, 0xe7c493, 0xb45e45, 0xefe5c9, 0x8ca88e, 0xcc9979]
  for (const side of hillside ? [-1, 1] : [1]) {
    const lots = hillside ? 5 : 14
    for (let i = 0; i < lots; i++) {
      const first = parts.length
      const z = (side < 0 ? 10 : 13) + 8 * i
      const paint = plaster[(i + (side < 0 ? 3 : 0)) % plaster.length]
      const floors = hillside || i % 4 === 2 ? 3 : 2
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
      if ((i + (side < 0 ? 2 : 0)) % 3 === 0) {
        block(5.45, 1.9, z, .37, 3.8, .37, 0x544034)
        for (let n = 0; n < 85; n++) {
          const t = n * 2.4
          block(5.4 + Math.cos(t) * 1.2, 4.5 + Math.sin(n * 1.6), z + Math.sin(t) * 1.25,
            .77, .72, .72, [0x547331, 0x314f23, 0x789038, 0x374821][n % 4])
        }
        if (side > 0) {
          block(-5.7, 2.54, z, .11, 5.1, .11, iron)
          block(-5.24, 5, z, 1, .11, .11, iron)
          block(-4.53, 4.97, z, .74, .2, .38, iron)
        }
      }
      if (side < 0) for (let j = first; j < parts.length; j += 10) parts[j] *= -1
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
  let light = .31 + .84 * max(dot(normal, sun), 0.0);
  var o: Out;
  o.clip = vec4f(eye.x * 1.03, eye.y * cam.aspect * 1.03 + .105 * eye.z, eye.z - .16, eye.z);
  o.world = p;
  o.color = vec4f(material.rgb * select(light, 1.0, material.w == 1.0), material.w);
  return o;
}
@fragment fn fs(i: Out) -> @location(0) vec4f {
  let p = i.world;
  let eye = p - cam.position;
  let cell = (p.xy + p.z * vec2f(.57, .81)) * 21.0;
  let footprint = fwidth(cell);
  let haze = 1.0 - exp(-eye.z * .0026);
  let horizon = vec3f(.9, .88, .81);
  var c = i.color.rgb;
  if (i.color.w == 1.0) {
    c = mix(horizon, vec3f(.34, .53, .73), smoothstep(0.0, .37, eye.y / eye.z));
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
    // Beyond one cell per pixel, use the mean instead of sampling a
    // different high-frequency grain value with each camera movement.
    let grain = fract(52.982 * fract(dot(floor(cell), vec2f(.067, .00584))));
    c *= mix(.93 + .14 * grain, 1.0, smoothstep(.5, 1.0, max(footprint.x, footprint.y)));
    c = mix(c, horizon, haze * .67);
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
  const quay = waterfront(false), hill = waterfront(true)
  const vertices = device.createBuffer({ size: quay.byteLength + hill.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(vertices, 0, quay)
  device.queue.writeBuffer(vertices, quay.byteLength, hill)
  const camera = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: camera } }] })
  let texture: GPUTexture | undefined, depth: GPUTexture | undefined
  const params = new Float32Array(8)
  return {
    draw(cmd: GPUCommandEncoder, scene: GPUTexture, rect: DOMRect, viewport: readonly [number, number],
      pan: number, travel: number, light: number, headlights: boolean, hillside: boolean) {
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
      params.set([pan, hillside ? 4.2 : 3.3, 1 + travel, w / h, light, Number(headlights)])
      device.queue.writeBuffer(camera, 0, params)
      const pass = cmd.beginRenderPass({
        colorAttachments: [{ view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [.43,.72,.92,1] }],
        depthStencilAttachment: { view: depth!.createView(), depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'discard' },
      })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      pass.setVertexBuffer(0, vertices)
      pass.draw(36, (hillside ? hill : quay).length / 10, 0, hillside ? quay.length / 10 : 0)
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
