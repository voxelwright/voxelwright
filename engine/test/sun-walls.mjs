// A sunlit wall whose own sun-map tile is not drawn yet is asked of a coarser map, and must not shade itself there
// (#1867): a reconstruction's coarse cells are filled when any part of them is, and stand out past the fine wall. Runs
// the engine's own lookups (`sunlit`, which the low preset, mirrors and bodies use; `sunlitSoft`, the street's; `sunlitSbv`)
// over a made wall askew to the cells, with a bay a metre deep. One level of map is drawn at a time, so this cannot pass
// because the finer maps filled in. The truth is each point's own line to the sun through the fine cells.
//
// Behind the wall's head runs a flat roof with a box on it: under a low sun a roof must not shade itself in lines either (#2580).
//
//   node test/sun-walls.mjs
import { start } from './kit.mjs'

const { page: open, url, check, failures, finish } = await start()
try {
  const page = await open()
  const harness = `${url}/sun-walls-harness.html`
  await page.route(harness, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><title>Sun walls</title>',
  }))
  await page.goto(harness)
  const rows = await page.evaluate(async () => {
    const [{ GLOBALS, GLOBALS_BYTES, SUNLIT, MAX_LEVELS }, { SUN_SIDE, SUN_TILE, SUN_AROUND }, { shadeSunSkyWgsl }, { SUN_VOGEL_8_WGSL }, sbv] = await Promise.all([
      import('/page/march.ts'), import('/page/sun.ts'), import('/page/march-shade/sun-sky.ts'), import('/page/march-shade/common.ts'), import('/page/dynamic-sbv-wgsl.ts'),
    ])
    const adapter = await navigator.gpu.requestAdapter()
    const device = await adapter.requestDevice()
    const between = (text, from, to) => {
      const a = text.indexOf(from), b = text.indexOf(to, a)
      if (a < 0 || b < 0) throw new Error(`no ${from}`)
      return text.slice(a, b)
    }
    const soft = shadeSunSkyWgsl({ options: {} }, { SUN_SIDE, SUN_TILE, SUN_AROUND }, false)
    const sbvText = Object.values(sbv).filter((v) => typeof v === 'string').find((v) => v.includes('fn sunlitSbv('))
    const code = /* wgsl */ `${GLOBALS}
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var sunMap: texture_2d_array<f32>;
@group(0) @binding(2) var vis0Tex: texture_2d<u32>;
@group(0) @binding(3) var<storage, read> points: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> out: array<vec4f>;
const SHADE_CUT = 0u;
var<private> tally: u32;
var<private> sunBlock: f32;
var<private> sunBlockLevel: u32;
fn sameVoxelPlane(a: vec4u, b: vec4u) -> f32 { return 1.0; }
${SUN_VOGEL_8_WGSL}
${SUNLIT}
${between(soft, 'fn sunMapTap(', '// A street on a hill')}
${between(soft, 'fn sunlitSoft(', '// Period-128')}
${between(sbvText, 'fn sunlitSbv(', '\n}\n')}
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x * 2u >= arrayLength(&points)) { return; }
  let p = points[id.x * 2u].xyz;
  let n = points[id.x * 2u + 1u].xyz;
  out[id.x] = vec4f(sunlit(p, n, 0u), sunlitSoft(p, n, 0u, vec2i(0), vec4u(0), false), sunlitSbv(p, n, 0u), 0.0);
}`
    const module = device.createShaderModule({ code })
    const bad = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')
    if (bad.length) throw new Error(bad.map((m) => `${m.lineNum}: ${m.message}`).join('\n'))
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })

    // The wall looks west and steps a cell every nine. Its bay stands ten cells out of it, from 60 cells up.
    const LONG = 160, HIGH = 112, X0 = 40
    const face = (z) => X0 + Math.floor(z / 9)
    const DECK = 140, box = (x, z) => x >= 72 && x < 88 && z >= 56 && z < 96
    const roof = (x, y, z) => z >= 0 && z < LONG && x >= face(z) && x < DECK && (y >= HIGH - 4 && y < HIGH || y >= HIGH && y < HIGH + 16 && box(x, z))
    const solid = (x, y, z) => roof(x, y, z) || y >= 0 && y < HIGH && z >= 0 && z < LONG && (x >= face(z) && x < face(z) + 4 || y >= 60 && y < 90 && z >= 50 && z < 100 && x >= face(z) - 10 && x < face(z))
    const cellsAt = (size) => {
      const on = new Set()
      for (let z = 0; z < LONG; z++) for (let y = 0; y < HIGH + 16; y++) for (let x = face(z) - 10; x < DECK; x++) {
        if (solid(x, y, z)) on.add([x, y, z].map((v) => Math.floor(v / size)).join())
      }
      return on
    }
    const LEVELS = [0, 1, 2, 3], grids = LEVELS.map((L) => cellsAt(1 << L))
    // The sun of a spring afternoon: high in the west, and a lower one further round.
    const suns = [[-0.631, 0.776, 0.012], [-0.842, 0.344, -0.416]]
    const rows = []
    for (const raw of suns) {
      const long = Math.hypot(...raw), S = raw.map((v) => v / long), across = Math.hypot(S[2], S[0])
      const U = [S[2] / across, 0, -S[0] / across]
      const V = [S[1] * U[2] - S[2] * U[1], S[2] * U[0] - S[0] * U[2], S[0] * U[1] - S[1] * U[0]]
      const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
      // Where the line from `o` towards the sun leaves the last solid cell, cell by cell (`trace`'s answer for a tile).
      const leaves = (grid, size, o, far) => {
        const at = o.map((v) => Math.floor(v / size)), step = S.map((v) => Math.sign(v) || 1)
        const next = S.map((v, i) => v === 0 ? Infinity : ((at[i] + (v > 0 ? 1 : 0)) * size - o[i]) / v), each = S.map((v) => size / Math.abs(v))
        let last = -1e30
        for (;;) {
          const i = next[0] < next[1] ? next[0] < next[2] ? 0 : 2 : next[1] < next[2] ? 1 : 2
          const inside = grid.has(at.join()), t = next[i]
          if (inside) last = t
          if (t > far) return last
          at[i] += step[i]; next[i] += each[i]
        }
      }
      // Points on the wall's cells and on its smooth plane (lit-primary.ts `at`), out of reach of its own edges.
      const points = [], truth = [], plane = [-9 / Math.hypot(9, 1), 0, 1 / Math.hypot(9, 1)]
      let seed = 7
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
      while (truth.length < 3000) {
        // Two thirds on the bare wall, at least a coarse map's blur from the bay's shade; the rest close round the bay.
        const bare = truth.length % 3 > 0, smooth = truth.length % 2 === 1
        const z = bare ? 6 + random() * 32 + (random() < 0.5 ? 0 : 116) : 48 + random() * 62, y = bare ? 4 + random() * (HIGH - 24) : 45 + random() * 45
        if (!bare && y > 58 && z < 101) continue
        const x = smooth ? X0 + (z - 4.5) / 9 : face(z)
        const n = smooth ? plane : [-1, 0, 0], p = smooth ? [x + n[0] * 0.95, y, z + n[2] * 0.95] : [x, y, z]
        points.push(...p, 0, ...n, bare ? 1 : 0)
        // Lit or shaded by the bay alone: its line clears the wall's own steps by starting a cell off them.
        truth.push(leaves(grids[0], 1, [x - 1.2, y, z], 200) < 0)
      }
      // Points on the roof, two of the coarsest map's texels from any edge of the box's shade.
      const sunny = (x, z) => leaves(grids[0], 1, [x, HIGH + 0.01, z], 200) < 0
      while (truth.length < 4500) {
        const x = 60 + random() * 72, z = 8 + random() * (LONG - 16), lit = sunny(x, z)
        if (box(x, z) || [[-16, 0], [16, 0], [0, -16], [0, 16], [-11, -11], [11, 11], [11, -11], [-11, 11]].some(([a, b]) => box(x + a, z + b) || sunny(x + a, z + b) !== lit)) {
          // (The shade itself is narrower than that: well inside it will do.)
          if (lit || box(x, z) || [[-5, 0], [5, 0], [0, -5], [0, 5]].some(([a, b]) => sunny(x + a, z + b))) continue
        }
        points.push(x, HIGH, z, 0, 0, 1, 0, 2)
        truth.push(lit)
      }
      const pointBuffer = device.createBuffer({ size: points.length * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(pointBuffer, 0, new Float32Array(points))
      const outBuffer = device.createBuffer({ size: truth.length * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const back = device.createBuffer({ size: truth.length * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const maps = device.createTexture({ size: [SUN_SIDE, SUN_SIDE, LEVELS.length], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const vis = device.createTexture({ size: [1, 1], format: 'rgba32uint', usage: GPUTextureUsage.TEXTURE_BINDING })
      for (const L of LEVELS) {
        const size = 1 << L, map = new Float32Array(SUN_SIDE * SUN_SIDE).fill(-1e30)
        const corners = [X0 - 20, DECK + 10].flatMap((x) => [-8, HIGH + 24].flatMap((y) => [-8, LONG + 8].map((z) => [x, y, z])))
        const span = (axis) => { const d = corners.map((c) => dot(c, axis) / size); return [Math.floor(Math.min(...d)), Math.ceil(Math.max(...d))] }
        const [u0, u1] = span(U), [v0, v1] = span(V), near = Math.min(...corners.map((c) => dot(c, S))) - 20
        for (let j = v0; j < v1; j++) for (let i = u0; i < u1; i++) {
          const o = [0, 1, 2].map((a) => U[a] * (i + 0.5) * size + V[a] * (j + 0.5) * size + S[a] * near)
          map[(i & (SUN_SIDE - 1)) + (j & (SUN_SIDE - 1)) * SUN_SIDE] = near + leaves(grids[L], size, o, 420)
        }
        device.queue.writeTexture({ texture: maps, origin: [0, 0, L] }, map, { bytesPerRow: SUN_SIDE * 4 }, [SUN_SIDE, SUN_SIDE])
      }
      for (const drawn of LEVELS) {
        const f = new Float32Array(GLOBALS_BYTES / 4), u = new Uint32Array(f.buffer)
        f.set([X0, HIGH / 2, LONG / 2], 0); u[15] = LEVELS.length; f.set(S, 16); f.set([1, 1], 20); f[26] = 1; f.set(U, 28); f.set(V, 32); u[35] = 1
        for (const L of LEVELS) { f[36 + L * 20 + 3] = 1 / (1 << L); if (L === drawn) u.fill(0xffffffff, 36 + MAX_LEVELS * 20 + L * 12 + 4, 36 + MAX_LEVELS * 20 + L * 12 + 12) }
        const globals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(globals, 0, f)
        const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ buffer: globals }, maps.createView({ dimension: '2d-array' }), vis.createView(), { buffer: pointBuffer }, { buffer: outBuffer }].map((resource, binding) => ({ binding, resource })) })
        const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
        pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(truth.length / 64)); pass.end()
        encoder.copyBufferToBuffer(outBuffer, 0, back, 0, back.size); device.queue.submit([encoder.finish()])
        await back.mapAsync(GPUMapMode.READ)
        const got = new Float32Array(back.getMappedRange().slice(0)); back.unmap(); globals.destroy()
        for (const [k, name] of ['sunlit', 'sunlitSoft', 'sunlitSbv'].entries()) {
          let lit = 0, dark = 0, shaded = 0, kept = 0, unread = 0, roofLit = 0, roofDark = 0, roofShaded = 0, roofKept = 0
          truth.forEach((sunny, i) => {
            const v = got[i * 4 + k]
            if (v < 0) unread++
            if (points[i * 8 + 7] === 2) { if (sunny) { roofLit++; if (v < 0.98) roofDark++ } else { roofShaded++; if (v < 0.5) roofKept++ } }
            else if (points[i * 8 + 7] === 1) { if (!sunny) throw new Error('the bare wall is in shade'); lit++; if (v < 0.8) dark++ } else if (!sunny) { shaded++; if (v < 0.5) kept++ }
          })
          rows.push({ sun: suns.indexOf(raw), drawn, name, lit, shaded, unread, dark: dark / lit, kept: kept / shaded, roof: [roofLit, roofDark, roofShaded, roofKept] })
        }
      }
    }
    device.destroy()
    return rows
  })
  // Bounds are what a person sees: a wall with a speck in twenty wrong reads as clean, one in five is streaked, and a bay's
  // shade must still be there. One level coarser keeps the usual offset (march/wgsl-lib.ts SUN_PROUD), whose harder lookup
  // leaves one point in ten a little dark; before #1867 two and three levels gave 11 to 26%.
  const DARK = [0.05, 0.12, 0.08, 0.05], KEPT = [0.8, 0.85, 0.9, 0.9]
  // (The shade of a box 1.6 m high is two texels of the coarsest map wide.)
  const ROOF_KEPT = [0.95, 0.95, 0.9, 0.65]
  for (const r of rows) {
    check(r.unread === 0 && r.lit > 500 && r.shaded > 100 && r.dark < DARK[r.drawn] && r.kept > KEPT[r.drawn],
      `sun ${r.sun}, only map ${r.drawn} drawn, ${r.name}: ${(r.dark * 100).toFixed(1)}% of ${r.lit} lit points dark, ${(r.kept * 100).toFixed(1)}% of ${r.shaded} under the bay still shaded`)
    // (A line across the roof a fiftieth darker than the rest is seen: nothing on a bare roof may be.)
    const [lit, dark, shaded, kept] = r.roof
    check(lit > 500 && shaded > 60 && dark === 0 && kept > ROOF_KEPT[r.drawn] * shaded,
      `sun ${r.sun}, only map ${r.drawn} drawn, ${r.name}: ${dark} of ${lit} points of the sunny roof less than fully lit, ${kept} of ${shaded} behind its box shaded`)
  }
} catch (e) {
  failures.push(String(e))
}
await finish('sun-walls')
