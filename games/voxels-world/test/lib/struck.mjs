// What the checks of things a car knocks over share (prop-breakage.mjs, goods-breakage.mjs): a car, a device that draws
// nothing, and what may be asked of parts that lie about.

/** A car's box and its middle of mass in it (cells). */
export const SIZE = [19, 14, 46], COM = [9.5, 5, 23]
/** How far a drawn car goes each frame at a steady speed, as measured in the city: the solver's steps and the frames do not agree. */
export const UNEVEN = [0.7, 1.3, 0.4, 1.8, 0.5, 1.5, 0.8, 1.2, 0.3, 2.2, 0.6, 0.7]
export const device = (() => {
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 }
  return {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createRenderPipelineAsync: async () => ({}),
    createSampler: () => ({}), createTexture: () => ({ createView: () => ({}) }), createBuffer: () => ({ destroy() {} }),
    createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }), queue: { submit() {}, writeBuffer() {}, writeTexture() {}, copyExternalImageToTexture() {} },
  }
})()
/** The parts at rest that nothing holds up: neither on the ground, nor on one that is, however many between. */
export function hanging(parts, groundAt, car = null) {
  const at = parts.map(({ part, at, rot: [x, y, z, w] }) => part.points.map(([a, b, c]) => {
    const tx = 2 * (y * c - z * b), ty = 2 * (z * a - x * c), tz = 2 * (x * b - y * a)
    return [at[0] + a + w * tx + y * tz - z * ty, at[1] + b + w * ty + z * tx - x * tz, at[2] + c + w * tz + x * ty - y * tx]
  }))
  const held = new Set(parts.keys().filter(i => at[i].some(p => p[1] < groundAt(p[0]) + 1.5
    || (car && Math.abs(p[0] - car.pos[0]) < SIZE[2] / 2 + 2 && Math.abs(p[2] - car.pos[2]) < SIZE[0] / 2 + 2 && p[1] < car.pos[1] - COM[1] + SIZE[1] + 2))))
  for (let more = true; more;) {
    more = false
    for (const i of parts.keys()) if (!held.has(i) && [...held].some(j => at[i].some(p => at[j].some(q => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 4)))) { held.add(i); more = true }
  }
  return parts.filter((p, i) => p.asleep && !held.has(i))
}
/** How much of a table, chair or parasol is in another (0 to 1): the share of its touching points over 15 cm deep in one. The worst of them. */
export function packed(parts) {
  const big = parts.filter(p => p.kind !== 'cup' && p.kind !== 'fruit')
  return Math.max(0, ...big.map(p => {
    const [x, y, z, w] = p.rot, { points } = p.part
    return points.filter(([a, b, c]) => {
      const tx = 2 * (y * c - z * b), ty = 2 * (z * a - x * c), tz = 2 * (x * b - y * a)
      const at = [p.at[0] + a + w * tx + y * tz - z * ty, p.at[1] + b + w * ty + z * tx - x * tz, p.at[2] + c + w * tz + x * ty - y * tx]
      return big.some(q => {
        if (q === p) return false
        const [i, j, k, r] = q.rot, [e, f, g] = at.map((v, n) => v - q.at[n]), ux = 2 * (k * f - j * g), uy = 2 * (i * g - k * e), uz = 2 * (j * e - i * f)
        const own = [e + r * ux + k * uy - j * uz, f + r * uy + i * uz - k * ux, g + r * uz + j * ux - i * uy]
        return q.part.boxes.some(box => box.half.every((half, n) => half - Math.abs(own[n] - box.at[n]) > 1.5))
      })
    }).length / points.length
  }))
}
