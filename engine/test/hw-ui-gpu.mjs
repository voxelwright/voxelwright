// The WebGPU hardware UI library (#1360), headless: no GPU and no browser.
//
// What a GPU host would draw is held here by the rules that make it:
// - the primitive ABI: the packer, the vertex layout and the WGSL's `PrimIn` agree word for word;
// - the uniforms: the WGSL structs are the sizes the renderer writes;
// - the theme: every #1351 option has a material, each colour is the CSS fallback's own token, and the resins'
//   Beer-Lambert coefficients give back the CSS resin colours;
// - the WGSL: naga validates both programs (with the engine's display transform, both values of TRANSLUCENT) when it
//   is installed (`--naga <path>`, `$NAGA`, `~/.cargo/bin/naga` or PATH); this run says whether it ran;
// - Layer 1 is DOM-free, and on a stand-in device records no pass with nothing to draw, the pyramid and one UI pass
//   with something, the glass pipeline only for translucent builds, explicit layouts, and the scene's active UVs;
// - Layer 2 on a stand-in DOM: roles from data-vx-hw and the kit's classes, software surfaces skipped, rects mapped
//   through the canvas, live state, and data-vx-gpu set only while the pass draws;
// - the zero-JS fallback: hardware-gpu.css only applies under data-vx-gpu="1", only removes paint, never layout, and
//   the switch, reduced transparency, forced colours, a failed pipeline and a lost device all leave the CSS.
//
//   node engine/test/hw-ui-gpu.mjs [--naga <path>]

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { HARDWARE_OPTIONS, HARDWARE_PRESETS } from '../kit/src/core/hardware-theme.js'
import { DEFAULT_DEPTH, HW_FINISH, HW_FLAG, HW_KIND, MAX_PRIMS, PRIM_BYTES, PRIM_LAYOUT, PRIM_WORDS, packPrimitives } from '../page/hw-ui/primitives.ts'
import { CENTER_THICKNESS, ENCLOSURES, FINISHES, KEYCAPS, THEME_BYTES, THEME_VEC4S, WALL_THICKNESS, absorptionFrom, hexToLinear, missingMaterials, themeFromBuild } from '../page/hw-ui/theme.ts'
import { COVER_TILE, DEFAULT_DISPLAY_WGSL, DOWN_VEC4S, DOWN_WGSL, FRAME_VEC4S, MATERIALS, materialIndex, uiWgsl } from '../page/hw-ui/wgsl.ts'
import { PRIM_ATTRIBUTES, createHwUiRenderer, disjointCoverRects, pyramidSize } from '../page/hw-ui/gpu.ts'
import { CLIP_HOLDER, CRAFT_ROLES, FEEDBACK_PANEL_ID, HW_ROLES, buildOf, clipChain, createHwUiAdapter, cssColorToLinear, hwGpuDecision, hwPreviewBuild, hwUiSwitch } from '../page/hw-ui/dom.ts'
import { HWUI_PAGE_ATTR, WHEEL_GPU_ATTR, mountHwUi } from '../page/hw-ui/mount.ts'
import { DISPLAY_TRANSFORM_WGSL } from '../page/glow.ts'

// No browser storage here: the build falls back to the default (Node's own localStorage warns when touched).
Object.defineProperty(globalThis, 'localStorage', { value: null, configurable: true })
const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const failures = []
let checks = 0
const check = async (what, fn) => {
  checks++
  try { await fn(); console.log(`  ok   ${what}`) } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`  FAIL ${what}: ${msg.length > 500 ? `${msg.slice(0, 260)} … ${msg.slice(-200)}` : msg}`)
    failures.push(what)
  }
}
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined }

const UI = uiWgsl()
const wgslFn = (name) => { const a = UI.indexOf(`fn ${name}(`); const rest = UI.slice(a + 3); const b = rest.search(/\n(?:\/\*\*|fn |@fragment)/); return UI.slice(a, a + 3 + b) }
const UI_ENGINE = uiWgsl(DISPLAY_TRANSFORM_WGSL)

/** Fields of a WGSL struct: [name, type, attributes]. */
function structFields(src, name) {
  const m = new RegExp(`struct ${name} \\{([\\s\\S]*?)\\n\\};`).exec(src)
  assert.ok(m, `struct ${name} in the WGSL`)
  return m[1].split('\n').map(l => l.replace(/\/\/.*$/, '').trim()).filter(Boolean).map(l => {
    const f = /^((?:@\w+\([^)]*\)\s*)*)(\w+)\s*:\s*(\w+)\s*,?$/.exec(l)
    assert.ok(f, `field line ${l}`)
    return [f[2], f[3], f[1].trim()]
  })
}
const SIZE = { f32: 4, u32: 4, vec2f: 8, vec4f: 16, vec4u: 16, vec3f: 12 }
const ALIGN = { f32: 4, u32: 4, vec2f: 8, vec4f: 16, vec4u: 16, vec3f: 16 }
function structBytes(fields) {
  let at = 0, align = 1
  for (const [, t] of fields) { const a = ALIGN[t]; assert.ok(a, `type ${t}`); align = Math.max(align, a); at = Math.ceil(at / a) * a + SIZE[t] }
  return Math.ceil(at / align) * align
}

console.log('hw-ui-gpu: primitive ABI')

await check('the instance layout is six packed vec4s, 96 bytes, in location order', () => {
  const rows = Object.values(PRIM_LAYOUT)
  assert.equal(PRIM_BYTES, 96)
  assert.equal(PRIM_WORDS * 4, PRIM_BYTES)
  rows.forEach((r, i) => { assert.equal(r.location, i); assert.equal(r.offset, i * 16) })
  assert.deepEqual(PRIM_ATTRIBUTES.map(a => [a.shaderLocation, a.offset, a.format]), rows.map(r => [r.location, r.offset, r.format]))
})

await check('the WGSL PrimIn matches the vertex layout field for field', () => {
  const fields = structFields(UI, 'PrimIn')
  const rows = Object.values(PRIM_LAYOUT)
  assert.equal(fields.length, rows.length)
  fields.forEach(([, type, attrs], i) => {
    assert.equal(attrs, `@location(${rows[i].location})`)
    assert.equal(type, rows[i].format === 'uint32x4' ? 'vec4u' : 'vec4f', `location ${i}`)
  })
})

await check('each kind reaches its own family for direct and retained rendering', () => {
  const kinds = Object.entries(HW_KIND)
  assert.equal(new Set(kinds.map(([, v]) => v)).size, kinds.length, 'kind ids are unique')
  assert.deepEqual(kinds.map(([, v]) => v), kinds.map((_, i) => i), 'kind ids run 0..n-1 (append only)')
  assert.ok(UI.includes('@fragment fn fsWheel('))
  for (const [name, id] of kinds) {
    // The wheel has an entry and a pass to itself, after the HUD's (#2414): it is never in the HUD's list.
    if (name === 'wheel') continue
    const family = MATERIALS[materialIndex(id)]
    assert.ok(UI.includes('@fragment fn fs' + family + '('))
    assert.ok(UI.includes('@fragment fn bake' + family + '('))
    if (family === 'Control') assert.ok(UI.includes('case ' + id + 'u: { s = shade'), name)
  }
  assert.doesNotMatch(wgslFn('fsKey'), /shadePanel|control\(/)
  assert.doesNotMatch(wgslFn('fsPanel'), /shadeKeycap|control\(/)
  assert.doesNotMatch(wgslFn('fsWheel'), /shadePanel|shadeKeycap|control\(/)
  assert.equal(Object.keys(HW_KIND).length, 14)
})

await check('packPrimitives writes each field at its offset, clamps, skips empties and caps', () => {
  const buf = new ArrayBuffer(4 * PRIM_BYTES), f32 = new Float32Array(buf), u32 = new Uint32Array(buf)
  const n = packPrimitives([
    { kind: 'keycap', x: 10, y: 20, w: 40, h: 30, radius: 99, chamfer: 3, press: 2, value: NaN, led: 0.5, flags: HW_FLAG.primary | HW_FLAG.active, color: [0.2, 0.3, 0.4], finish: 'pearl' },
    { kind: 'panel', x: 0, y: 0, w: 0, h: 10 },
    { kind: 'nonsense', x: 0, y: 0, w: 10, h: 10 },
    { kind: 'knob', x: 1, y: 2, w: 3, h: 4, clip: [5, 6, 7, 8] },
  ], f32, u32, [1920, 1080], 2)
  assert.equal(n, 2)
  assert.deepEqual([...f32.slice(0, 4)], [10, 20, 40, 30])
  assert.equal(f32[4], 15, 'radius clamped to half the short side')
  assert.equal(f32[5], 3)
  assert.equal(f32[6], DEFAULT_DEPTH.keycap * 2, 'default depth in target px')
  assert.equal(f32[7], 1, 'press clamped')
  assert.equal(f32[8], 0, 'NaN value becomes 0')
  assert.equal(f32[9], 0.5)
  assert.equal(f32[10], 2, 'scale')
  assert.deepEqual([...f32.slice(12, 16)].map(v => +v.toFixed(3)), [0.2, 0.3, 0.4, 1])
  assert.deepEqual([...f32.slice(16, 20)], [0, 0, 1920, 1080], 'no clip: the whole target')
  assert.deepEqual([...u32.slice(20, 24)], [HW_KIND.keycap, 3, HW_FINISH.indexOf('pearl'), 0])
  const o = PRIM_WORDS
  assert.equal(u32[o + 20], HW_KIND.knob)
  assert.deepEqual([...f32.slice(o + 16, o + 20)], [5, 6, 7, 8])
  const many = Array.from({ length: MAX_PRIMS + 10 }, (_, i) => ({ kind: 'panel', x: i, y: 0, w: 1, h: 1 }))
  const big = new ArrayBuffer(MAX_PRIMS * PRIM_BYTES)
  assert.equal(packPrimitives(many, new Float32Array(big), new Uint32Array(big), [10, 10]), MAX_PRIMS)
})

console.log('hw-ui-gpu: uniforms')

await check('Frame, Theme and Down structs are the sizes the renderer writes', () => {
  assert.equal(structBytes(structFields(UI, 'Frame')), FRAME_VEC4S * 16)
  const theme = structFields(UI, 'Theme')
  assert.ok(theme.every(([, t]) => t === 'vec4f'))
  assert.equal(theme.length, THEME_VEC4S)
  assert.equal(THEME_BYTES, THEME_VEC4S * 16)
  assert.equal(themeFromBuild().data.length, THEME_VEC4S * 4)
  assert.equal(structBytes(structFields(DOWN_WGSL, 'Down')), DOWN_VEC4S * 16)
})

console.log('hw-ui-gpu: theme tokens (all 7 #1351 builds, every option)')

const craftCss = stripComments(read('kit/css/hardware-craft.css'))
/** The custom properties a `:scope[data-vx-<attr>="<id>"]` block sets in hardware-craft.css. */
function tokens(attr, id) {
  const out = {}
  const re = new RegExp(`:scope\\[data-vx-${attr}="${id}"\\][^{]*\\{([^}]*)\\}`, 'g')
  for (const m of craftCss.matchAll(re)) for (const d of m[1].matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[d[1]] = d[2].trim()
  return out
}
const hex6 = (v) => /#([0-9a-f]{6})/i.exec(v)?.[0].toLowerCase()
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`)
const argmax = (v) => v.indexOf(Math.max(...v))

await check('every enclosure, keycap material and finish the kit offers has a material', () => {
  assert.deepEqual(missingMaterials(), [])
  for (const enclosure of HARDWARE_OPTIONS.enclosure) for (const keycapMaterial of HARDWARE_OPTIONS.keycapMaterial) for (const hardwareFinish of HARDWARE_OPTIONS.hardwareFinish) {
    const t = themeFromBuild({ enclosure, keycapMaterial, hardwareFinish })
    assert.ok(t.data.every(Number.isFinite), `${enclosure}/${keycapMaterial}/${hardwareFinish}`)
    assert.equal(t.translucent, ENCLOSURES[enclosure].translucency > 0 || KEYCAPS[keycapMaterial].translucency > 0)
  }
})

await check('translucent resins are the CSS resin tokens, and their PCB traces too', () => {
  for (const id of ['smoke-poly', 'jade-poly', 'purple-poly']) {
    const t = tokens('enclosure', id), e = ENCLOSURES[id]
    assert.equal(e.plate, hex6(t['--vx-craft-resin-hi']), `${id} resin-hi`)
    assert.equal(e.deep, hex6(t['--vx-craft-resin-lo']), `${id} resin-lo`)
    assert.equal(e.trace, hex6(t['--vx-craft-trace']), `${id} trace`)
  }
  assert.equal(ENCLOSURES['walnut-bronze'].plate, hex6(tokens('enclosure', 'walnut-bronze')['--vx-craft-plate'].split(',').slice(1).join(',')))
  for (const id of ['frosted-jade', 'frosted-purple']) {
    const t = tokens('keycap-material', id)
    assert.equal(KEYCAPS[id].cap, hex6(t['--vx-craft-resin-face']), `${id} face`)
    assert.equal(KEYCAPS[id].primary, hex6(t['--vx-craft-resin-main']), `${id} main`)
  }
  for (const [id, fin] of Object.entries(FINISHES)) {
    if (id === 'brass-gunmetal') continue // the default lives in :scope's own block
    const metal = tokens('hardware-finish', id)['--vx-craft-metal'] ?? ''
    assert.ok(metal.toLowerCase().includes(fin.f0) || fin.f0 === '#ffffff' && /#fff\b/i.test(metal), `${id} F0 ${fin.f0} is a stop of its --vx-craft-metal`)
  }
})

await check('Beer-Lambert gives back the CSS resin: one wall is resin-hi, a boss deepens toward resin-lo, the centre is paler', () => {
  for (const id of ['smoke-poly', 'jade-poly', 'purple-poly']) {
    const sigma = absorptionFrom(ENCLOSURES[id].plate)
    const wall = sigma.map(s => Math.exp(-s * WALL_THICKNESS))
    hexToLinear(ENCLOSURES[id].plate).forEach((c, i) => close(wall[i], c))
    const centre = sigma.map(s => Math.exp(-s * CENTER_THICKNESS))
    centre.forEach((c, i) => assert.ok(c > wall[i], `${id} centre is lighter`))
    const boss = sigma.map(s => Math.exp(-s * 2 * WALL_THICKNESS))
    const deep = hexToLinear(ENCLOSURES[id].deep)
    if (id !== 'smoke-poly') assert.equal(argmax(boss), argmax(deep), `${id} boss hue`)
    assert.equal(argmax(centre), argmax(wall), `${id} the tint keeps its hue`)
  }
  const jade = themeFromBuild(HARDWARE_PRESETS['atomic-jade'].build), purple = themeFromBuild(HARDWARE_PRESETS['atomic-purple'].build)
  assert.ok(jade.sigma[0] > jade.sigma[1], 'jade absorbs red more than green')
  assert.ok(purple.sigma[1] > purple.sigma[2], 'purple absorbs green more than blue')
})

await check('the seven presets map to their optics and lighting', () => {
  const expected = {
    'obsidian-walnut': [false, 1.5], 'prism-poly': [true, 1.52], 'bay-mist-horizon': [false, 1.5], 'carbon-low-pro': [false, 1.5],
    'glossy-white-ceramic': [false, 1.54], 'atomic-jade': [true, 1.49], 'atomic-purple': [true, 1.49],
  }
  assert.deepEqual(Object.keys(HARDWARE_PRESETS).sort(), Object.keys(expected).sort())
  for (const [id, [translucent, ior]] of Object.entries(expected)) {
    const { build } = HARDWARE_PRESETS[id]
    const t = themeFromBuild(build)
    assert.equal(t.translucent, translucent, `${id} translucent`)
    close(t.data[4], ior)
    close(t.data[3], translucent ? 1 : 0)
    const led = hexToLinear(build.lightingColor).map(v => v * build.lightingBrightness * 4)
    for (let i = 0; i < 3; i++) close(t.data[36 + i], led[i], 1e-5)
    assert.equal(t.data[39], build.lightingMode === 'spectrum' ? 2 : 1, `${id} mode`)
  }
  const off = themeFromBuild({ ...HARDWARE_PRESETS['atomic-purple'].build, lightingMode: 'off' })
  assert.deepEqual([...off.data.slice(36, 40)], [0, 0, 0, 0])
  // With the light off every lens keeps its own colour and takes no power, so a dark LED is never grey or gone.
  hexToLinear(off.build.lightingColor).forEach((v, i) => close(off.data[48 + i], v, 1e-5))
  assert.equal(off.data[51], 0)
  close(themeFromBuild(HARDWARE_PRESETS['carbon-low-pro'].build).data[51], 0.55, 1e-5)
  assert.match(wgslFn('shadeLed'), /var dark = fullHue\(select\(T\.lens\.rgb, p\.color\.rgb, zoned\)\)/)
  assert.doesNotMatch(wgslFn('lampLens').match(/let smoked = [^;]*;/)[0], /power|drive/, 'the dark lens does not wait for power')
})

console.log('hw-ui-gpu: WGSL')

await check('no discard, no reserved words, single display transform', () => {
  for (const src of [UI, UI_ENGINE, DOWN_WGSL]) assert.doesNotMatch(src, /\bdiscard\b/)
  const reserved = ['pass', 'from', 'sample', 'filter', 'half', 'far', 'patch', 'cast', 'meta', 'target', 'active', 'ref', 'smooth', 'set', 'type', 'self', 'module', 'layout', 'shared', 'common', 'precision', 'resource']
  const names = [...UI.matchAll(/\b(?:let|var|fn|const|override)\s+(\w+)/g), ...UI.matchAll(/^\s*(\w+)\s*:\s*\w+/gm), ...UI.matchAll(/\(\s*(\w+)\s*:|,\s*(\w+)\s*:/g)]
    .flatMap(m => m.slice(1)).filter(Boolean)
  for (const n of names) assert.ok(!reserved.includes(n), `reserved name ${n}`)
  assert.equal((UI_ENGINE.match(/fn displayColor\(/g) ?? []).length, 1)
  assert.equal((UI.match(/fn displayColor\(/g) ?? []).length, 1)
  assert.match(DEFAULT_DISPLAY_WGSL, /fn displayColor\(x: vec3f\) -> vec3f/)
})

await check('smoked apertures (OLED wells, readouts) stay dark over a sunlit scene', () => {
  const body = UI.slice(UI.indexOf('fn shadeAperture('), UI.indexOf('fn primitive('))
  assert.match(body, /behind = min\(sceneAt\(p\.px\) \* 0\.05, vec3f\(APERTURE_CAP\)\);/)
  const cap = Number(/const APERTURE_CAP = ([\d.]+);/.exec(UI)[1])
  assert.ok(cap <= 0.05, `cap ${cap}`)
  assert.doesNotMatch(body, /glass\(/, 'no refraction through a display well')
})

await check('dispersion is confined to steep rims: its spread is zero where the surface is flat', () => {
  assert.match(UI, /let spread = 0\.018 \* clamp\(steep \* 6\.0, 0\.0, 1\.0\);/)
  assert.match(UI, /let steep = clamp\(1\.0 - n\.z, 0\.0, 1\.0\);/)
  assert.match(UI, /g\.col = through \* exp\(-sigma \* thick\);/, 'Beer-Lambert on the transmitted light')
})

const nagaPath = [arg('naga'), process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find(p => p && existsSync(p))
  ?? (spawnSync('naga', ['--version'], { encoding: 'utf8' }).status === 0 ? 'naga' : null)
if (nagaPath) {
  const version = spawnSync(nagaPath, ['--version'], { encoding: 'utf8' }).stdout.trim()
  const dir = mkdtempSync(join(tmpdir(), 'hw-ui-naga-'))
  try {
    const run = (name, src, extra = []) => {
      const file = join(dir, name)
      writeFileSync(file, src)
      const r = spawnSync(nagaPath, [file, ...extra], { encoding: 'utf8' })
      assert.equal(r.status, 0, (r.stderr || r.stdout || '').slice(0, 1500))
    }
    await check(`naga (${version}) validates the pyramid program`, () => run('down.wgsl', DOWN_WGSL))
    await check('naga validates the UI program with the standalone display transform', () => run('ui.wgsl', UI))
    for (const t of [0, 1]) {
      await check(`naga translates the engine's UI program to SPIR-V and MSL with TRANSLUCENT=${t}`, () => {
        run('ui-engine.wgsl', UI_ENGINE, [join(dir, `ui-${t}.spv`), '--override', `TRANSLUCENT=${t}`])
        run('ui-engine.wgsl', UI_ENGINE, [join(dir, `ui-${t}.metal`), '--override', `TRANSLUCENT=${t}`])
      })
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
} else {
  console.log('  skip naga validation: naga not found (pass --naga <path> or install naga-cli); WGSL not compiled this run')
}

console.log('hw-ui-gpu: Layer 1 is DOM-free')

await check('the renderer core names no DOM', () => {
  const sections = readdirSync(new URL('../page/hw-ui/wgsl/', import.meta.url))
    .filter(file => file.endsWith('.ts')).map(file => `wgsl/${file}`)
  for (const file of ['primitives.ts', 'theme.ts', 'board.ts', 'wgsl.ts', 'gpu.ts', ...sections]) {
    const src = read(`page/hw-ui/${file}`).replace(/^\s*\/\/.*$/gm, '').replace(/\/\*\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(src, /\b(document|window|HTMLElement|HTMLCanvasElement|getBoundingClientRect|querySelector|localStorage|matchMedia|MutationObserver|getComputedStyle)\b/, file)
    assert.doesNotMatch(src, /from ['"]\.\.?\/(dom|mount)\.ts['"]/, `${file} imports no Layer 2`)
  }
})

// ── A stand-in WebGPU device: records what the renderer asks for ──
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

function fakeDevice({ compileError = false } = {}) {
  const log = { pipelines: [], buffers: [], textures: [], writes: [], layouts: [] }
  let lose
  const device = {
    log,
    pushErrorScope(type) { (log.scopes ??= []).push(type) },
    async popErrorScope() { return log.scopes.pop() === this.error ? new Error(this.error) : null },
    createCommandEncoder: () => fakeEncoder(),
    lost: new Promise(r => { lose = r }),
    lose: () => lose({ reason: 'destroyed', message: 'test' }),
    createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: compileError && label === 'hw-ui' ? [{ type: 'error', lineNum: 1, linePos: 1, message: 'boom' }] : [] }) }),
    createSampler: () => ({}),
    createBindGroupLayout: (d) => ({ ...d }),
    createPipelineLayout: (d) => { log.layouts.push(d); return { ...d } },
    createComputePipelineAsync: async (d) => { log.pipelines.push(d); return { label: d.label } },
    createRenderPipelineAsync: async (d) => { log.pipelines.push(d); return { label: d.label } },
    createBuffer: (d) => { const b = { ...d, destroyed: false, destroy() { b.destroyed = true } }; log.buffers.push(b); return b },
    createTexture: (d) => { const t = { ...d, width: d.size[0], height: d.size[1], destroyed: false, destroy() { t.destroyed = true }, createView: (v) => ({ texture: t, ...v }) }; log.textures.push(t); return t },
    createBindGroup: (d) => {
      for (const e of d.entries) assert.ok(e.resource, 'missing resource at binding ' + e.binding)
      return { ...d }
    },
    queue: { submit: ([cmd]) => (log.submitted ??= []).push(cmd), writeBuffer: (buffer, offset, data, dataOffset = 0, size) => log.writes.push({ buffer, offset, data, dataOffset, size }) },
  }
  return device
}
function fakeEncoder() {
  const passes = []
  return {
    passes,
    finish() { return this },
    beginComputePass(d) {
      const p = { label: d.label, ops: [] }
      passes.push(p)
      const op = (name) => (...a) => p.ops.push([name, ...a])
      return { setPipeline: op('pipeline'), setBindGroup: op('group'), dispatchWorkgroups: op('dispatch'), end: op('end') }
    },
    beginRenderPass(d) {
      const p = { label: d.label, view: d.colorAttachments[0].view, ops: [] }
      passes.push(p)
      const op = (name) => (...a) => p.ops.push([name, ...a])
      return { setPipeline: op('pipeline'), setBindGroup: op('group'), setVertexBuffer: op('vertex'), setViewport: op('viewport'), setScissorRect: op('scissor'), draw: op('draw'), end: op('end') }
    },
  }
}
const scene = { color: { label: 'scene-hdr' }, size: [1600, 900], allocSize: [1920, 1080] }
const target = { label: 'backbuffer' }
const frame = { time: 1, exposure: 1.08, scale: 2 }

console.log('hw-ui-gpu: Layer 1 on a stand-in device')

await check('explicit layouts, premultiplied blending, the shared vertex layout and one pipeline per material class', async () => {
  const device = fakeDevice()
  await createHwUiRenderer(device, { format: 'bgra8unorm' })
  const ui = device.log.pipelines.filter(p => p.vertex?.entryPoint === 'vsUi' && p.fragment.entryPoint !== 'fsWheel')
  assert.equal(ui.length, MATERIALS.length * 4)
  const wheels = device.log.pipelines.filter(p => p.fragment?.entryPoint === 'fsWheel')
  assert.equal(wheels.length, 1)
  assert.deepEqual([wheels[0].fragment.targets[0].format, wheels[0].vertex.buffers[0].arrayStride], ['bgra8unorm', PRIM_BYTES])
  assert.equal(new Set(ui.map(p => p.label)).size, ui.length)
  const guides = device.log.pipelines.find(p => p.label === 'hw-ui-guides')
  assert.equal(guides.fragment.targets[0].format, 'rgba16float')
  assert.deepEqual(guides.fragment.targets[0].blend.color, { srcFactor: 'one', dstFactor: 'one', operation: 'add' })
  assert.equal(guides.vertex.buffers[0].arrayStride, PRIM_BYTES)
  for (const p of device.log.pipelines) assert.notEqual(p.layout, 'auto', `${p.label} has an explicit layout`)
  for (const p of ui) {
    assert.equal(p.fragment.constants.TRANSLUCENT, p.label.includes('-glass-') ? 1 : 0)
    const bake = p.label.includes('-bake-')
    assert.equal(p.fragment.targets.length, bake ? 2 : 1)
    assert.equal(p.fragment.targets[0].format, bake ? 'rgba8unorm' : 'bgra8unorm')
    assert.deepEqual(p.fragment.targets[0].blend.color, { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' })
    assert.equal(p.vertex.buffers[0].arrayStride, PRIM_BYTES)
    assert.equal(p.vertex.buffers[0].stepMode, 'instance')
    assert.equal(p.primitive.topology, 'triangle-strip')
  }
  const down = device.log.pipelines.find(p => p.label === 'hw-ui-down')
  assert.equal(down.compute.entryPoint, 'down')
  const output = down.layout.bindGroupLayouts[0].entries.find(e => e.binding === 3)
  assert.equal(output.storageTexture.format, 'rgba16float')
  assert.equal(output.visibility, GPUShaderStage.COMPUTE)
  // Every binding the vertex stage reads (the frame, and the pyramid and sampler for the mean light) is visible to it.
  const ui0 = ui[0].layout.bindGroupLayouts[0].entries
  const vsUi = UI.slice(UI.indexOf('@vertex fn vsUi('), UI.indexOf('// ---------- shapes'))
  assert.match(vsUi, /ambient\(\)/)
  for (const b of [0, 3, 4]) assert.ok(ui0.find(e => e.binding === b).visibility & GPUShaderStage.VERTEX, `binding ${b} visible to the vertex stage`)
})

/** One WGSL function's source, from its `fn` line to the next top-level `fn` (or doc comment). */
const wgslConst = (name) => Number(new RegExp(`const ${name} = ([\\d.]+);`).exec(UI)?.[1])

await check('a dark scene keeps the studio light: Vermilion stays vivid, resin keeps its colour (Wave 7D)', () => {
  // On the Ally a dark podium scene turned the Vermilion gear key near black and Jade/Purple resin black: the key light
  // followed the scene's mean light down to 4%, and resin had only the light through it. The floor is display-relative.
  const key = wgslConst('STUDIO_KEY'), amb = wgslConst('STUDIO_AMB'), scatter = wgslConst('RESIN_SCATTER')
  assert.ok(key > 0 && amb > 0 && scatter > 0, 'STUDIO_KEY, STUDIO_AMB and RESIN_SCATTER are defined')
  assert.match(wgslFn('keyLevel'), /max\([^;]*STUDIO_KEY \/ max\(F\.exposure/, 'the key is floored by the studio, relative to the exposure')
  assert.match(UI.slice(UI.indexOf('@vertex fn vsUi('), UI.indexOf('// ---------- shapes')), /o\.amb = max\(ambient\(\), vec3f\(STUDIO_AMB \/ max\(F\.exposure/)
  assert.doesNotMatch(wgslFn('keyLight'), /0\.04, 1\.2/, 'the old 4% floor that followed the scene into the dark is gone')
  // The shader's own formula on a flat face in a black scene (ambient = the floor), through the standalone display
  // transform: Vermilion's red channel and jade resin's green must read, not crush to black.
  const aces = (x) => Math.min(1, Math.max(0, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)))
  const srgb = (y) => (y <= 0.0031308 ? 12.92 * y : 1.055 * y ** (1 / 2.4) - 0.055)
  const kd = [-0.36, -0.58, 0.73], kl = Math.hypot(...kd)
  const lit = (base) => base * (amb * 0.55 + (0.35 + 0.65 * (0.73 / kl)) * key)
  const vermilion = hexToLinear(KEYCAPS['sculpted-pbt'].primary)
  assert.ok(srgb(aces(lit(vermilion[0]) * 0.96)) > 0.75, `Vermilion red ${srgb(aces(lit(vermilion[0]) * 0.96)).toFixed(2)}`)
  const jade = hexToLinear(ENCLOSURES['jade-poly'].plate), purple = hexToLinear(ENCLOSURES['purple-poly'].plate)
  assert.ok(srgb(aces(lit(jade[1]) * scatter)) > 0.3, `jade resin green ${srgb(aces(lit(jade[1]) * scatter)).toFixed(2)}`)
  assert.ok(srgb(aces(lit(purple[2]) * scatter)) > 0.3, `purple resin blue ${srgb(aces(lit(purple[2]) * scatter)).toFixed(2)}`)
  // Scattered light still reaches the eye with no transmission. In direct
  // sunlight the smoked backing holds the contrast behind the legends.
  assert.match(wgslFn('shadePanel'), /through \+= body \* mix\(1\.0, [^;]*sunlight\)/)
  const resin = hexToLinear(KEYCAPS['frosted-jade'].cap)
  assert.match(wgslFn('shadeKeycap'), /body \* select\(KEY_RETURN, TAB_RETURN, low\)/)
  for (const gain of [wgslConst('KEY_RETURN'), wgslConst('TAB_RETURN')]) {
    assert.ok(srgb(aces(lit(resin[1]) * scatter * gain)) > 0.3, 'the frosted Jade keys keep their colour in shadow')
  }
  // Bevels separate: the cap's top edge and every dielectric catch the key's highlight, which needs no probe.
  assert.match(wgslFn('shadeKeycap'), /rim \* \(0\.25 \+ 0\.75 \* facing\)/)
  assert.match(wgslFn('litDielectric'), /keySpec\(n, rough/)
  assert.match(wgslFn('shadeChip'), /keySpec\(n, max\(rough/, 'paint chips carry the clear coat highlight')
})

await check('an OFF toggle keeps its dark bezel separate from the reflective handle inside its collar', () => {
  // Wave 7D: FREE CAM (aria-checked="false") over a neon tube mirrored the tube in its ring and bat and read as ON;
  // its bat ran 1.5R out of a collar the CSS keeps it inside.
  const fn = wgslFn('shadeToggle')
  const collar = fn.slice(0, fn.indexOf('let batSd'))
  for (const probe of ['envSpec(', 'litMetal(', 'sceneAt(', 'pyrAt(', 'glass(']) assert.ok(!collar.includes(probe), `the collar cannot reflect a lamp (${probe})`)
  assert.match(fn, /if \(batSd < 0\.5\) \{[^}]*envSpec\(p\.px, bn/, 'only the raised handle reflects the scene')
  assert.ok(!wgslFn('litStudioMetal').includes('envSpec('), 'the studio metal has no probe')
  assert.match(fn, /select\(ringOff, ringOn, on\)/, 'the bezel is dark OFF and emerald only ON')
  assert.match(fn, /o\.glow = [^;]*select\(0\.0, 1\.0, on\)/, 'no halo OFF')
  // The bat stays inside the collar (CSS: 8 x 19 px in a 34 px collar): every end within 0.6R plus the cap radius.
  const ends = [...fn.matchAll(/let s[01] = select\(([^,]+), ([^,]+), on\)/g)].flatMap(m => [m[1], m[2]])
  assert.equal(ends.length, 4)
  for (const e of ends) { const k = Math.abs(Number(/(-?[\d.]+) \* R/.exec(e)[1])); assert.ok(k <= 0.6, `bat end ${e}`) }
  assert.doesNotMatch(wgslFn('quadMargin'), /short \* 0\.9/, 'no quad padding for a bat outside the collar')
})

await check('a cast shadow is gone before the edge of its quad', () => {
  // An exponential tail was cut off square round every knob on a pale plate (#2305).
  assert.match(wgslFn('castShadow'), /clamp\(1\.0 - max\(sd, 0\.0\) \/ max\(reach, 1\.0\), 0\.0, 1\.0\)/)
  for (const name of ['shadeKnob', 'shadeToggle', 'shadeFader']) assert.doesNotMatch(wgslFn(name), /dropShadow\(/, name)
  const margin = UI.slice(UI.indexOf('fn quadMargin('), UI.indexOf('@vertex fn vsUi('))
  assert.match(margin, new RegExp(`\\b${HW_KIND.knob}u[^{]*\\{ m = depth \\* 2\\.0 \\+ 2\\.0 \\* scale; \\}`))
  const [, drop, reach] = /castShadow\(length\(p\.q - vec2f\(0\.0, p\.depth \* ([\d.]+)\)\) - R, p\.depth \* ([\d.]+) \+ p\.scale,/.exec(wgslFn('shadeKnob'))
  assert.ok(Number(drop) + Number(reach) <= 2, 'the knob\'s shadow stays inside its padding')
})

await check('a toggle with a lamp of its own lights only that one', () => {
  assert.match(wgslFn('shadeToggle'), /let ringed = \(p\.flags & GUIDED\) == 0u;/)
  assert.match(wgslFn('shadeToggle'), /o\.glow = [^;]*select\(0\.0, 1\.0, ringed\)/)
  assert.match(wgslFn('shadeToggle'), /select\(ringOff, ringOn, on\), select\(0\.0, [^;]*, ringed\)/)
})

await check('quads are padded only where a part draws outside its rect', () => {
  const fn = UI.slice(UI.indexOf('fn quadMargin('), UI.indexOf('@vertex fn vsUi('))
  for (const k of ['cavity', 'roller', 'aperture']) assert.doesNotMatch(fn.split('default:')[0], new RegExp(`case[^:]*\\b${HW_KIND[k]}u[,:]`), `${k} gets no padding`)
  assert.match(fn, /default: \{ m = 1\.0; \}/)
  for (const k of ['panel', 'keycap', 'grooveLed', 'pinholeLed', 'knob', 'metalToggle', 'fader', 'paintChip']) assert.match(fn, new RegExp(`\\b${HW_KIND[k]}u[,:]`), `${k} has its own padding`)
})

await check('nothing to draw records no pass at all', async () => {
  const device = fakeDevice(), enc = fakeEncoder()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  r.setPrimitives([])
  assert.equal(r.encode(enc, scene, target, [1920, 1080], frame), false)
  assert.equal(enc.passes.length, 0)
})

await check('with primitives: a single compute pass builds the pyramid, then one hw-ui pass drawing every instance over the backbuffer', async () => {
  const device = fakeDevice(), enc = fakeEncoder()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  r.setTheme(HARDWARE_PRESETS['obsidian-walnut'].build)
  r.setPrimitives([{ kind: 'panel', x: 0, y: 0, w: 300, h: 200 }, { kind: 'keycap', x: 10, y: 10, w: 40, h: 40 }, { kind: 'grooveLed', x: 12, y: 46, w: 36, h: 3, led: 1 }])
  assert.equal(r.encode(enc, scene, target, [1920, 1080], frame), true)
  const { levels, width, height } = pyramidSize([1920, 1080])
  assert.deepEqual([width, height, levels], [480, 270, 6])
  assert.deepEqual(enc.passes.map(p => p.label), ['hw-ui-pyramid', 'hw-ui'])
  const ops = enc.passes[0].ops
  const groups = ops.filter(op => op[0] === 'group').map(op => op[2].entries)
  assert.equal(groups.length, levels)
  assert.deepEqual(ops.filter(op => op[0] === 'dispatch').map(op => op.slice(1)),
    [[60, 34], [30, 17], [15, 9], [8, 5], [4, 2], [2, 1]])
  for (let i = 0; i < levels; i++) {
    const input = groups[i].find(e => e.binding === 0).resource
    const output = groups[i].find(e => e.binding === 3).resource
    assert.equal(output.baseMipLevel, i)
    assert.equal(output.mipLevelCount, 1)
    assert.equal(input, i === 0 ? scene.color : groups[i - 1].find(e => e.binding === 3).resource)
  }
  const ui = enc.passes.at(-1)
  assert.equal(ui.view, target)
  assert.deepEqual(ui.ops.filter(o => o[0] === 'draw'), [
    ['draw', 4, 1, 0, 0], ['draw', 4, 1, 0, 1], ['draw', 4, 1, 0, 2],
  ])
  assert.equal(ui.ops.find(o => o[0] === 'pipeline')[1].label, 'hw-ui-opaque-Panel')
  assert.deepEqual(ui.ops.find(o => o[0] === 'vertex').slice(3), [0, 3 * PRIM_BYTES])
  const frameWrite = device.log.writes.filter(w => w.buffer.label === 'hw-ui-frame').at(-1).data
  close(frameWrite[4], 1600 / 1920, 1e-6); close(frameWrite[5], 900 / 1080, 1e-6)
  close(frameWrite[6], 1600 / 1920 - 0.5 / 1920, 1e-6)
  close(frameWrite[10], 1.08, 1e-6)
  assert.equal(frameWrite[12], levels)
  assert.equal(frameWrite[13], 2)
  assert.equal(r.stats().primitives, 3)
})

await check('powered resin shares a light field before shading, without duplicating controls or retaining light after switch-off', async () => {
  const device = fakeDevice()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  const jade = HARDWARE_PRESETS['atomic-jade'].build
  const keys = [{ kind: 'keycap', x: 10, y: 4, w: 140, h: 45, flags: HW_FLAG.emitter, led: 1 }]
  r.setPrimitives(keys)
  const render = (build, size = [1920, 1080]) => {
    const enc = fakeEncoder()
    r.setTheme(build)
    assert.ok(r.encode(enc, scene, target, size, frame))
    const ui = enc.passes.at(-1)
    const light = ui.ops.find(op => op[0] === 'group')[2].entries.find(e => e.binding === 6).resource.texture
    assert.deepEqual(ui.ops.find(op => op[0] === 'draw'), ['draw', 4, 1, 0, 0])
    assert.equal(r.stats().primitives, 1)
    return { light, passes: enc.passes }
  }
  const lit = render(jade)
  assert.deepEqual(lit.passes.map(p => p.label), ['hw-ui-pyramid', 'hw-ui-guides', 'hw-ui'])
  assert.equal(lit.passes[1].view.texture, lit.light)
  assert.deepEqual(lit.light.size, [480, 270])
  for (const dark of [{ ...jade, lightingMode: 'off' }, { ...jade, lightingBrightness: 0 }, HARDWARE_PRESETS['obsidian-walnut'].build]) {
    const off = render(dark)
    assert.equal(off.light.label, 'hw-ui-dark')
    assert.equal(off.passes.length, 2)
  }
  keys[0].led = 0
  assert.equal(render(jade).light.label, 'hw-ui-dark')
  keys[0].flags = HW_FLAG.primary
  assert.equal(render(jade).light, lit.light)
  const small = render(jade, [1280, 720])
  assert.equal(lit.light.destroyed, true)
  assert.deepEqual(small.light.size, [320, 180])
  r.destroy()
  assert.equal(small.light.destroyed, true)
})

await check('retained materials survive live scene changes and update only damaged controls', async () => {
  const device = fakeDevice(), renderer = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  const jade = HARDWARE_PRESETS['atomic-jade'].build
  renderer.setTheme(jade)
  const panel = { kind: 'panel', x: 32, y: 24, w: 1200, h: 800 }
  const key = { kind: 'keycap', x: 500, y: 200, w: 128, h: 64, flags: HW_FLAG.emitter, led: 1 }
  renderer.setPrimitives([panel, key])
  const draw = (size = [1920, 1080], exposure = 1) => {
    const enc = fakeEncoder()
    renderer.encode(enc, { ...scene, color: {} }, target, size, { ...frame, exposure, storage: true })
    return enc.passes
  }
  const initial = draw()
  assert.deepEqual(initial.map(p => p.label), ['hw-ui-guides', 'hw-ui-bake', 'hw-ui'])
  const tex = initial[1].view.texture
  renderer.setTheme(jade)
  const steady = draw(undefined, 1.4)
  assert.deepEqual(steady.map(p => p.label), ['hw-ui'])
  assert.deepEqual(steady[0].ops.find(o => o[0] === 'dispatch'), ['dispatch', 60, 34])
  key.press = 0.7
  const damage = draw().find(p => p.label === 'hw-ui-bake').ops.find(o => o[0] === 'scissor')
  assert.ok(damage[1] < key.x && damage[1] + damage[3] > key.x + key.w && damage[3] < panel.w)
  key.led = 0
  assert.deepEqual(draw().map(p => p.label), ['hw-ui-bake', 'hw-ui'])
  renderer.setTheme({ ...jade, lightingBrightness: 0 })
  assert.equal(draw()[0].label, 'hw-ui-bake')
  panel.x++
  assert.ok(!draw()[0].ops.some(o => o[0] === 'scissor'))
  draw([1600, 900])
  assert.equal(tex.destroyed, true)
  assert.ok(renderer.canRetain())
  renderer.setTheme({ ...jade, lightingMode: 'spectrum' })
  assert.ok(!renderer.canRetain())
  renderer.setTheme(jade)
  for (const kind of ['sceneWindow', 'knob', 'metalToggle', 'touchGlass', 'paintChip', 'roller']) {
    renderer.setPrimitives([panel, { ...key, kind }])
    assert.ok(!renderer.canRetain(), kind)
  }
  renderer.destroy()
  assert.ok(device.log.textures.every(t => t.destroyed))
})

await check('opposite HUD corners skip HDR work between them and retain coverage through movement', async () => {
  const device = fakeDevice(), renderer = await createHwUiRenderer(device, { format: 'rgba8unorm' })
  const map = { kind: 'panel', x: 12, y: 880, w: 320, h: 200 }
  const status = { kind: 'panel', x: 1560, y: 12, w: 300, h: 42 }
  renderer.setPrimitives([map, status])
  const draw = () => {
    renderer.encode(fakeEncoder(), scene, target, [1920, 1080], { ...frame, storage: true })
    const bounds = device.log.writes.findLast(w => w.buffer.label === 'hw-ui-frame').data.slice(-8)
    return (x, y) => {
      const u = Math.floor(x / COVER_TILE), v = Math.floor(y / COVER_TILE)
      return [0, 4].some(i => u >= bounds[i] && v >= bounds[i + 1] && u < bounds[i + 2] && v < bounds[i + 3])
    }
  }
  draw()
  const steady = draw()
  assert.ok(steady(32, 1079) && steady(1700, 25), 'both plates, including the partial bottom tile')
  assert.ok(steady(340, 960), 'the map shadow extends past the plate')
  assert.ok(!steady(960, 540), 'the street between the plates is clear')
  status.x = 840
  const moved = draw()
  assert.ok(moved(845, 25) && moved(1138, 25) && !moved(1700, 25), 'a plate spanning the midline moves as one')
  status.clip = [916.25, 22.25, 1013.75, 37.5]
  const clipped = draw()
  assert.ok(clipped(916, 22) && clipped(1013, 37) && !clipped(845, 25) && !clipped(1138, 25),
    'the clip covers both fractional edges without lighting tiles outside the scroller')
  status.x = -500
  status.clip = [-490, 0, -50, 80]
  const hidden = draw()
  assert.ok(hidden(32, 960) && !hidden(32, 32), 'an off-screen clip cannot enlarge the map bounds')
  const resolve = UI.slice(UI.indexOf('fn resolveCover('))
  const beforeProbes = resolve.slice(0, resolve.indexOf('sceneAt('))
  assert.match(beforeProbes, /coversTile\(F\.coverLeft[\s\S]+coversTile\(F\.coverRight[\s\S]+clearPixel\(id\);[\s\S]+return;/)
  assert.equal(beforeProbes.match(/clearPixel\(/g)?.length, 4)
  assert.equal(resolve.match(/resolvePixel\(/g)?.length, 4, 'four squares share a three-by-three probe grid')
  renderer.destroy()
})

await check('hidden powered switches cannot create incomplete bindings or allocate unused lighting textures', async () => {
  const device = fakeDevice(), renderer = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  renderer.setTheme(HARDWARE_PRESETS['atomic-jade'].build)
  const panel = { kind: 'panel', x: 0, y: 0, w: 320, h: 180 }
  const key = { kind: 'keycap', x: -600, y: 40, w: 75, h: 40, flags: HW_FLAG.emitter, led: 0 }
  const empty = { ...key, x: 10, w: 0 }
  let acquired = 0
  const draw = list => {
    renderer.setPrimitives(list)
    const enc = fakeEncoder()
    renderer.encode(enc, scene, () => { acquired++; return target }, [320, 180], { ...frame, storage: true })
    return enc.passes.map(p => p.label)
  }
  assert.deepEqual(draw([empty]), [])
  assert.equal(acquired, 0)
  assert.deepEqual(draw([panel, key, empty]), ['hw-ui-bake', 'hw-ui'])
  empty.led = 1
  assert.deepEqual(draw([panel, key, empty]), ['hw-ui'])
  key.led = 1
  assert.deepEqual(draw([panel, key, empty]), ['hw-ui'])
  assert.deepEqual(draw([panel, key, empty]), ['hw-ui'])
  assert.ok(!device.log.textures.some(t => t.label === 'hw-ui-pyramid' || t.label === 'hw-ui-incident'))
  key.x = 10
  assert.deepEqual(draw([panel, key, empty]), ['hw-ui-guides', 'hw-ui-bake', 'hw-ui'])
  assert.equal(acquired, 5)
  renderer.destroy()
})

await check('over the primitive cap nothing is drawn, so every root keeps its CSS', async () => {
  const device = fakeDevice(), enc = fakeEncoder()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  const keys = Array.from({ length: MAX_PRIMS + 1 }, () => ({ kind: 'keycap', x: 10, y: 10, w: 40, h: 40 }))
  r.setPrimitives(keys)
  assert.equal(r.encode(enc, scene, target, [1920, 1080], frame), false)
  assert.equal(enc.passes.length, 0)
  assert.equal(r.stats().dropped, 1)
  r.setPrimitives(keys.slice(1))
  assert.equal(r.encode(enc, scene, target, [1920, 1080], frame), true)
})

await check('a translucent build draws with the glass pipeline; a resize remakes the pyramid', async () => {
  const device = fakeDevice()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  r.setTheme(HARDWARE_PRESETS['atomic-purple'].build)
  r.setPrimitives([{ kind: 'panel', x: 0, y: 0, w: 300, h: 200 }])
  const a = fakeEncoder()
  r.encode(a, scene, target, [1920, 1080], frame)
  assert.equal(a.passes.at(-1).ops.find(o => o[0] === 'pipeline')[1].label, 'hw-ui-glass-Panel')
  const first = device.log.textures.filter(t => t.label === 'hw-ui-pyramid')
  r.encode(fakeEncoder(), scene, target, [1280, 720], frame)
  assert.equal(first[0].destroyed, true)
  assert.equal(device.log.textures.filter(t => t.label === 'hw-ui-pyramid').length, 2)
})

// ── A stand-in DOM, enough of one for the adapter: attributes, classes, a tree, rects and selectors ──
function parseSelectorList(sel) {
  const out = []; let depth = 0, cur = ''
  for (const ch of sel) {
    if (ch === '(' || ch === '[') depth++
    if (ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = '' } else cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}
function splitComplex(sel) {
  const parts = []; let depth = 0, cur = ''
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i]
    if (ch === '(' || ch === '[') depth++
    if (ch === ')' || ch === ']') depth--
    if (depth === 0 && (ch === ' ' || ch === '>')) {
      if (cur) parts.push(cur); cur = ''
      if (ch === '>') parts.push('>')
      continue
    }
    cur += ch
  }
  if (cur) parts.push(cur)
  const out = []
  for (const p of parts) { if (p === '>') out.push({ comb: '>' }); else { if (out.length && !out.at(-1).comb) out.push({ comb: ' ' }); out.push({ compound: p }) } }
  return out
}
function matchCompound(el, c) {
  let rest = c
  const tag = /^[a-z]+/i.exec(rest)
  if (tag) { if (el.tag !== tag[0].toLowerCase()) return false; rest = rest.slice(tag[0].length) }
  while (rest) {
    let m
    if ((m = /^\.([\w-]+)/.exec(rest))) { if (!el.classes.has(m[1])) return false }
    else if ((m = /^\[([\w-]+)(?:="([^"]*)")?\]/.exec(rest))) { const v = el.getAttribute(m[1]); if (v === null || (m[2] !== undefined && v !== m[2])) return false }
    else if ((m = /^:not\(((?:[^()]|\([^()]*\))*)\)/.exec(rest))) { if (el.matches(m[1])) return false }
    else if ((m = /^:active/.exec(rest))) { if (!el.activeState) return false }
    else if ((m = /^:focus-visible/.exec(rest))) { if (!el.focusState) return false }
    else throw new Error(`stand-in DOM cannot read ${rest}`)
    rest = rest.slice(m[0].length)
  }
  return true
}
function matchComplex(el, steps, i = steps.length - 1) {
  if (!matchCompound(el, steps[i].compound)) return false
  if (i === 0) return true
  const comb = steps[i - 1].comb
  if (comb === '>') return el.parentElement ? matchComplex(el.parentElement, steps, i - 2) : false
  for (let a = el.parentElement; a; a = a.parentElement) if (matchComplex(a, steps, i - 2)) return true
  return false
}
class El {
  constructor(tag, attrs = {}, rect = [0, 0, 0, 0]) {
    this.tag = tag; this.attrs = new Map(); this.children = []; this.parentElement = null
    this.rect = rect; this.activeState = false; this.focusState = false
    for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, String(v))
  }
  get classes() { return new Set((this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean)) }
  get classList() { return { contains: (c) => this.classes.has(c) } }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
  setAttribute(k, v) { this.attrs.set(k, String(v)) }
  removeAttribute(k) { this.attrs.delete(k) }
  hasAttribute(k) { return this.attrs.has(k) }
  append(...kids) { for (const k of kids) { k.parentElement = this; this.children.push(k) } return this }
  get isConnected() { let e = this; while (e.parentElement) e = e.parentElement; return e.isDocRoot === true }
  *descendants() { for (const c of this.children) { yield c; yield* c.descendants() } }
  matches(sel) { return parseSelectorList(sel).some(s => matchComplex(this, splitComplex(s))) }
  closest(sel) { for (let e = this; e; e = e.parentElement) if (e.matches?.(sel)) return e; return null }
  querySelectorAll(sel) { return [...this.descendants()].filter(e => e.matches(sel)) }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
  contains(o) { for (let e = o; e; e = e.parentElement) if (e === this) return true; return false }
  getBoundingClientRect() { const [x, y, w, h] = this.rect; return { left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, x, y } }
}
class Input extends El {
  get type() { return this.getAttribute('type') ?? 'text' }
  get value() { return this.getAttribute('value') ?? '' }
  get min() { return this.getAttribute('min') ?? '' }
  get max() { return this.getAttribute('max') ?? '' }
  get checked() { return this.hasAttribute('checked') }
  get disabled() { return this.hasAttribute('disabled') }
}
function makeDoc() {
  const body = new El('body'); body.isDocRoot = true
  const doc = { body, documentElement: body, querySelectorAll: (s) => body.querySelectorAll(s), querySelector: (s) => body.querySelector(s) }
  const canvas = { width: 1920, height: 1080, ownerDocument: doc, getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540 }) }
  return { doc, body, canvas }
}
/** A hardware rail in the #1351 markup, with a software phone nested in it and one outside any root. */
function scenePage() {
  const { doc, body, canvas } = makeDoc()
  const rail = new El('aside', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', class: 'vx-machined', 'data-vx-enclosure': 'purple-poly', 'data-vx-keycap-material': 'frosted-purple', 'data-vx-hardware-finish': 'blasted-chrome', 'data-vx-lighting-color': '#4BE8FF' }, [600, 20, 300, 480])
  const tab = new El('button', { class: 'vx-craft-key', role: 'tab', 'aria-selected': 'true', 'data-vx-kind': 'main' }, [620, 40, 80, 30])
  const tabLed = new El('span', { class: 'vx-craft-led' }, [630, 66, 60, 3])
  tab.append(new El('span', { class: 'vx-craft-cap' }, [622, 42, 76, 24]), tabLed)
  const key = new El('button', { class: 'vx-hw-key', 'aria-pressed': 'true' }, [710, 40, 80, 30])
  const held = new El('button', { class: 'vx-craft-key' }, [800, 40, 80, 30]); held.activeState = true
  const range = new El('div', { class: 'vx-craft-range' })
  const input = new Input('input', { type: 'range', min: '0', max: '200', value: '50' })
  const track = new El('div', { class: 'vx-craft-track' }, [620, 100, 200, 12])
  range.append(input, track)
  const chip = new El('label', { class: 'paint-swatch', 'data-vx-color': '#ff0000' }, [620, 130, 40, 40])
  const chipInput = new Input('input', { type: 'radio', checked: '' }); chip.append(chipInput)
  const ignored = new El('div', { 'data-vx-hw': 'none', class: 'vx-machined' }, [620, 200, 50, 50])
  const toggle = new El('button', { role: 'switch', 'aria-checked': 'true' }, [620, 260, 120, 30])
  const collar = new El('span', { 'data-vx-hw': 'toggle' }, [622, 262, 26, 26]); toggle.append(collar)
  const phone = new El('div', { 'data-vx-surface': 'software' }, [620, 300, 200, 150])
  phone.append(new El('button', { class: 'vx-hw-key' }, [633, 310, 50, 30]))
  const offscreen = new El('button', { class: 'vx-hw-key' }, [5000, 40, 80, 30])
  rail.append(tab, key, held, range, chip, ignored, toggle, phone, offscreen)
  const loose = new El('button', { class: 'vx-hw-key' }, [10, 10, 50, 30])
  const map = new El('div', { 'data-vx-surface': 'software' }, [0, 0, 960, 540])
  const inMap = new El('div', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', class: 'vx-machined' }, [10, 400, 100, 100])
  map.append(inMap)
  body.append(rail, loose, map)
  return { doc, canvas, rail, tab, tabLed, key, held, track, chip, toggle, phone, inMap }
}

console.log('hw-ui-gpu: Layer 2 on a stand-in DOM')

await check('roles: data-vx-hw names, kit classes, and "none" leaves a part to the CSS', () => {
  assert.equal(HW_ROLES.toggle, 'metalToggle')
  for (const [, role] of CRAFT_ROLES) assert.ok(role === 'led' || HW_ROLES[role], `kit role ${role} is a data-vx-hw name`)
  const { doc, canvas } = scenePage()
  const list = createHwUiAdapter({ canvas, doc }).sync()
  assert.deepEqual(list.map(p => p.kind), ['panel', 'keycap', 'grooveLed', 'keycap', 'keycap', 'fader', 'paintChip', 'metalToggle'])
})

await check('the tachometer gets a hollow metal rim and switch banks expose the keys above their recess', () => {
  const { doc, canvas, rail } = scenePage()
  const rim = new El('i', { 'data-vx-hw': 'panel', 'data-vx-ring': '' }, [620, 400, 72, 72])
  const bank = new El('div', { class: 'vx-key-bank' }, [700, 400, 110, 36])
  bank.append(new El('button', { class: 'vx-hw-key' }, [702, 402, 106, 32]))
  rail.append(rim, bank)
  const parts = createHwUiAdapter({ canvas, doc }).sync().slice(-3)
  assert.deepEqual(parts.map(p => p.kind), ['panel', 'cavity', 'keycap'])
  assert.ok(parts[0].flags & HW_FLAG.ring)
  assert.match(wgslFn('shadePanel'), /coverage\(sdRing\)/)
  assert.match(wgslFn('shadeLed'), /glint/)
})

await check('the stereo meter follows data-on and keeps its dBFS colour in spectrum mode', () => {
  const { doc, canvas, rail } = scenePage()
  const pin = new El('span', { class: 'vx-craft-led', 'data-vx-zone': 'amber' }, [640, 80, 9, 9])
  rail.append(pin)
  globalThis.getComputedStyle = () => ({ getPropertyValue: name => name === '--vx-craft-light' ? '#ffbe56' : '' })
  const a = createHwUiAdapter({ canvas, doc })
  try {
    const readPin = () => a.sync().find(p => p.kind === 'pinholeLed')
    assert.equal(readPin().led, 0)
    pin.setAttribute('data-on', '')
    assert.equal(readPin().led, 1)
    assert.deepEqual(readPin().color, cssColorToLinear('#ffbe56'))
    assert.match(wgslFn('ledColor'), /c\.a < 0\.5 &&/)
    pin.removeAttribute('data-on')
    assert.equal(readPin().led, 0)
  } finally { a.destroy(); delete globalThis.getComputedStyle }
})

await check('the thumb octagon is drawn with eight sides, its ring lamp and its unusable state', () => {
  const { doc, canvas, rail } = scenePage()
  const key = new El('a', { class: 'vx-craft-octagon', 'data-vx-hw': 'touch-glass' }, [640, 80, 60, 60])
  const lens = new El('span', { 'data-vx-hw': 'touch-glass' }, [720, 80, 60, 60])
  rail.append(key, lens)
  globalThis.getComputedStyle = () => ({ getPropertyValue: name => name === '--vx-lamp' ? '#ff4f24' : '' })
  const a = createHwUiAdapter({ canvas, doc })
  try {
    const read = () => a.sync().filter(p => p.kind === 'touchGlass')
    let [oct, plain] = read()
    close(oct.chamfer, Math.min(oct.w, oct.h) * (1 - Math.SQRT1_2), 1e-6)
    assert.ok(oct.flags & HW_FLAG.ring)
    assert.deepEqual(oct.color, cssColorToLinear('#ff4f24'))
    assert.equal(oct.led, 0)
    assert.ok(!(plain.flags & (HW_FLAG.ring | HW_FLAG.disabled)), "the game's own lens stays plain glass")
    assert.equal(plain.chamfer, 0)
    key.setAttribute('data-lit', ''); key.setAttribute('aria-disabled', 'true')
    ;[oct] = read()
    assert.equal(oct.led, 1)
    assert.ok(oct.flags & HW_FLAG.disabled)
  } finally { a.destroy(); delete globalThis.getComputedStyle }
})

await check('a rack module and its well are drawn once, in the finish\'s colours, and a dialog keeps its CSS', () => {
  const { doc, canvas, rail } = scenePage()
  const module = new El('section', { class: 'vx-craft-module' }, [640, 80, 200, 120])
  const bare = new El('div', { class: 'vx-craft-module' }, [640, 210, 90, 30])
  const well = new El('div', { class: 'vx-craft-well' }, [650, 100, 180, 40])
  module.append(well)
  const both = new El('div', { class: 'vx-craft-plate vx-craft-module' }, [640, 250, 90, 30])
  // The top layer is over the canvas, so what a dialog holds cannot be drawn under it.
  const dialog = new El('dialog', { class: 'vx-craft-module' }, [620, 300, 200, 100])
  dialog.append(new El('div', { class: 'vx-craft-well' }, [630, 320, 100, 30]), new El('div', { class: 'vx-craft-module' }, [630, 360, 60, 20]))
  rail.append(module, bare, both, dialog)
  const tokens = { '--vx-craft-tile': '#252a31', '--vx-craft-well': '#0f1115', '--vx-depth': '9px' }
  globalThis.getComputedStyle = (el, pseudo) => ({ content: pseudo && el !== bare ? '""' : 'none', getPropertyValue: name => tokens[name] ?? '' })
  const a = createHwUiAdapter({ canvas, doc })
  try {
    const list = a.sync(), rack = list.filter(p => p.flags & HW_FLAG.rack)
    assert.deepEqual(rack.map(p => p.kind), ['panel', 'cavity', 'panel', 'panel'], 'one plate a module, painted before its well')
    const [plate, cut, plain] = rack
    assert.deepEqual([plate.color, cut.color], [cssColorToLinear('#252a31'), cssColorToLinear('#0f1115')])
    assert.equal(plate.depth, 9)
    assert.ok(plate.flags & HW_FLAG.mounted, 'held by its screws')
    assert.ok(!(plain.flags & HW_FLAG.mounted), 'a page that takes the screws out has none')
    assert.equal(list.filter(p => p.kind === 'panel' && !(p.flags & HW_FLAG.rack)).length, 1, 'the console keeps its own case')
  } finally { a.destroy(); delete globalThis.getComputedStyle }
})

await check('the lamp of a disabled control fades with it, and a readout is the same glass in every finish', () => {
  assert.match(UI.slice(UI.indexOf('fn shadeLed('), UI.indexOf('fn shadeLed(') + 4500), /return rested\(o, p\);/)
  const pane = UI.slice(UI.indexOf('fn shadeAperture('), UI.indexOf('fn primitive('))
  assert.doesNotMatch(pane, /T\.(?:plate\.rgb|cap|cheek|metal)/, 'no part of a readout takes the case\'s colour')
})

await check('a raised overlay paints only its own controls and returns the underlying rail to CSS', () => {
  const { doc, canvas, rail } = scenePage()
  const modal = new El('div', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', class: 'vx-machined' }, [20, 30, 400, 200])
  doc.body.append(modal)
  const adapter = createHwUiAdapter({ canvas, doc })
  adapter.sync()
  adapter.setActive(true)
  assert.ok(rail.hasAttribute('data-vx-gpu'))
  const scale = adapter.scale()
  canvas.currentCSSZoom = 1.25
  adapter.sync()
  assert.equal(adapter.scale(), scale * 1.25, 'the workbench canvas scales bevels along with the fittings')
  modal.currentCSSZoom = 1.5
  assert.deepEqual(adapter.sync(modal).map(p => p.kind), ['panel'])
  assert.equal(adapter.scale(), scale * 1.5, 'the raised walls and corner radii follow the HUD zoom')
  adapter.setActive(true)
  assert.ok(modal.hasAttribute('data-vx-gpu') && !rail.hasAttribute('data-vx-gpu'))
  adapter.destroy()
})

await check("a podium fixture fader reads its own range input, not the row's colour picker", () => {
  const { doc, canvas, rail } = scenePage()
  const row = new El('div', { class: 'light' })
  const wrap = new El('span', { class: 'pod-fader' })
  wrap.append(new El('span', { class: 'vx-fader' }, [620, 480, 200, 12]), new Input('input', { type: 'range', min: '0', max: '10', value: '7.5' }))
  row.append(new Input('input', { type: 'color', value: '#ffffff' }), wrap)
  rail.append(row)
  close(createHwUiAdapter({ canvas, doc }).sync().filter(p => p.kind === 'fader').at(-1).value, 0.75)
})

await check('software surfaces and everything in them are never drawn; parts outside any root neither', () => {
  const { doc, canvas, phone, inMap } = scenePage()
  const list = createHwUiAdapter({ canvas, doc }).sync()
  const xs = list.map(p => p.x)
  assert.ok(!xs.includes(633 * 2), 'the phone inside the rail')
  assert.ok(!xs.includes(10 * 2), 'a key outside any hardware root, and the map')
  assert.ok(phone && inMap)
})

await check('rects map through the canvas box and its drawing buffer; state and value are live', () => {
  const { doc, canvas, tab, held, track, toggle } = scenePage()
  const a = createHwUiAdapter({ canvas, doc })
  const list = a.sync()
  const [panel, tabCap, led, latched, down, fader, chip, sw] = list
  assert.deepEqual([panel.x, panel.y, panel.w, panel.h], [1200, 40, 600, 960])
  assert.equal(a.scale(), 2)
  assert.equal(tabCap.flags & HW_FLAG.primary, HW_FLAG.primary)
  assert.equal(tabCap.flags & HW_FLAG.active, HW_FLAG.active)
  assert.equal(led.led, 1, 'the selected tab lights its groove')
  assert.equal(latched.press, 0, 'a latched key rebounds to rest')
  assert.equal(down.press, 1, 'a held key bottoms out')
  close(fader.value, 0.25)
  assert.equal(chip.flags & HW_FLAG.active, HW_FLAG.active)
  assert.deepEqual(chip.color.map(v => +v.toFixed(3)), [1, 0, 0])
  assert.equal(sw.value, 1)
  held.activeState = false
  tab.focusState = true
  tab.setAttribute('aria-selected', 'false')
  toggle.setAttribute('aria-checked', 'false')
  const again = a.sync()
  assert.equal(again[1].flags & HW_FLAG.focus, 0, 'the accessible DOM tab already paints keyboard focus above the resin')
  assert.equal(again[4].press, 0)
  assert.equal(again[2].led, 0)
  assert.equal(again[7].value, 0)
  assert.ok(track)
})

await check('a toggle says it has its own lamp, a fader draws its own segments, and a page-turned knob has a value', () => {
  const { doc, canvas } = makeDoc()
  const root = new El('div', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '' }, [100, 100, 500, 300])
  const label = new El('label', { class: 'vx-craft-toggle' }, [120, 120, 90, 44])
  const box = new Input('input', { type: 'checkbox', checked: '', disabled: '' })
  const slot = new El('span', { class: 'vx-craft-toggle-slot' }, [120, 128, 44, 28])
  slot.append(new El('i', { class: 'vx-craft-led' }, [156, 128, 6, 6])); label.append(box, slot)
  const track = new El('span', { class: 'vx-craft-track' }, [120, 200, 200, 8]), range = new El('span', { class: 'vx-craft-range' }, [120, 190, 200, 44])
  const segments = new El('span', { class: 'vx-craft-segments' }, [120, 202, 200, 3])
  segments.append(new El('i', { class: 'vx-craft-led' }, [120, 202, 14, 3])); track.append(segments); range.append(track)
  const knob = new El('span', { class: 'vx-craft-knob' }, [400, 120, 31, 31])
  knob.style = { getPropertyValue: (name) => name === '--vx-craft-position' ? '.86' : '' }
  root.append(label, range, knob); doc.body.append(root)
  const a = createHwUiAdapter({ canvas, doc }), list = a.sync()
  assert.deepEqual(list.map(p => p.kind), ['metalToggle', 'pinholeLed', 'fader', 'knob'], 'the lamps under a fader cap are not laid over it')
  assert.ok(list[0].flags & HW_FLAG.emitter, 'the collar carries no second lamp')
  assert.ok(list[0].flags & HW_FLAG.disabled)
  assert.equal(list[0].value, 1)
  close(list[3].value, 0.86)
  a.destroy()
})

await check('a Settings switch lights its lamp in the pass when it is on, and only then (#2436)', () => {
  const { doc, canvas } = makeDoc()
  const root = new El('section', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '' }, [0, 0, 500, 300])
  const lamps = [true, false].map((on, i) => {
    const label = new El('label', { class: 'vx-toggle' }, [20, 20 + i * 60, 400, 44])
    label.append(new Input('input', { type: 'checkbox', role: 'switch', ...on ? { checked: '' } : {} }), new El('i', { 'data-vx-hw': 'pinhole-led' }, [380, 30 + i * 60, 6, 6]))
    root.append(label)
    return label
  })
  doc.body.append(root)
  const a = createHwUiAdapter({ canvas, doc })
  assert.deepEqual(a.sync().filter((p) => p.kind === 'pinholeLed').map((p) => p.led), [1, 0])
  lamps[1].children[0].setAttribute('checked', '')
  assert.deepEqual(a.sync().filter((p) => p.kind === 'pinholeLed').map((p) => p.led), [1, 1])
  a.destroy()
})

await check('a keycap carries its plastic, its slot, its state and its travel to the shader (#2305)', () => {
  const { doc, canvas, rail, tab } = scenePage()
  const heard = {}
  doc.addEventListener = (type, fn) => { heard[type] = fn }
  doc.removeEventListener = () => {}
  const key = (attrs, at) => { const k = new El('button', { class: 'vx-craft-key', ...attrs }, [at, 440, 40, 30]), c = new El('span', { class: 'vx-craft-cap' }, [at + 3, 443, 34, 24]); k.append(c); rail.append(k); return [k, c] }
  const [tide, tideCap] = key({ 'data-cap': '' }, 610), [off] = key({ disabled: '' }, 660), [link] = key({ 'aria-disabled': 'true', 'data-vx-press': '1' }, 710), [down] = key({ 'data-vx-press': '1' }, 760)
  off.activeState = true
  const style = new Map([[tide, { '--cap': '#3a95ac' }], [tideCap, { '--vx-craft-rise': '4px' }]])
  let translate = '0px'
  globalThis.getComputedStyle = (el) => ({ overflowX: 'visible', overflowY: 'visible', borderTopLeftRadius: '9px', backgroundColor: '', paddingBottom: el === tab ? '9px' : '3px', translate, getPropertyValue: (name) => style.get(el)?.[name] ?? '' })
  const a = createHwUiAdapter({ canvas, doc })
  try {
    const at = (el) => a.sync().find(p => p.kind === 'keycap' && p.x === el.rect[0] * 2 && p.y === el.rect[1] * 2)
    assert.deepEqual(at(tide).color, cssColorToLinear('#3a95ac'), 'the colour it is moulded in')
    assert.equal(at(tide).flags & HW_FLAG.lampTint, 0, 'which is not the colour of a lamp')
    assert.ok(at(tab).flags & HW_FLAG.slot, 'the cap ends above its lamp')
    assert.equal(at(tide).flags & HW_FLAG.slot, 0)
    for (const el of [off, link]) { assert.ok(at(el).flags & HW_FLAG.disabled); assert.equal(at(el).press, 0, 'a dead key does not travel') }
    assert.equal(at(down).press, 1)
    assert.equal(at(tide).press, 0)
    // The legend rides the CSS transition, so the drawn cap is where the transition has it.
    heard.transitionrun({ target: tideCap })
    translate = '0px 2px'
    assert.equal(at(tide).press, 0.5, 'half way down with its legend')
    heard.transitionend({ target: tideCap })
    assert.equal(at(tide).press, 0)
  } finally { a.destroy(); delete globalThis.getComputedStyle }
  const fn = wgslFn('shadeKeycap')
  for (const bit of ['HOVER', 'DISABLED', 'SLOT', 'LAMP_TINT']) assert.match(fn, new RegExp(`p\\.flags & ${bit}\\) != 0u`), bit)
  assert.match(fn, /let csd = max\(max\(sdShape\(cq, cb, cr, cch\), under\), sd \+ s\)/, 'a pressed cap goes under the lip of its bore')
  assert.match(UI, /select\(vec4f\(0\.0\), p\.color, !primary && \(flags & LAMP_TINT\) != 0u\)/, 'a coloured cap does not tint the light field')
})

await check('a hardware root that has not opted in with data-vx-gpu-ready keeps its CSS whole', () => {
  // The settings console (#1372) is a hardware root whose case and plate paint over the canvas: drawn, its keys would
  // lose their CSS paint under an opaque plate. Only a root that sets data-vx-gpu-ready is drawn or marked.
  const { doc, canvas } = makeDoc()
  const deck = new El('div', { 'data-vx-surface': 'hardware', class: 'sky' }, [100, 100, 400, 300])
  deck.append(new El('button', { class: 'vx-hw-key' }, [120, 120, 80, 30]), new El('div', { class: 'vx-craft-aperture' }, [120, 200, 200, 40]))
  doc.body.append(deck)
  const a = createHwUiAdapter({ canvas, doc })
  assert.equal(a.sync().length, 0, 'nothing of a root without data-vx-gpu-ready is drawn')
  a.setActive(true)
  assert.equal(deck.getAttribute('data-vx-gpu'), null, 'a root without data-vx-gpu-ready is never marked')
  deck.setAttribute('data-vx-gpu-ready', '')
  a.destroy()
  const b = createHwUiAdapter({ canvas, doc })
  assert.equal(b.sync().length, 2, 'the same root, opted in, is drawn')
  b.destroy()
})

await check('the build comes from the root the adapter draws', () => {
  const { doc, canvas } = scenePage()
  const a = createHwUiAdapter({ canvas, doc })
  a.sync()
  const b = a.build()
  assert.equal(b.enclosure, 'purple-poly')
  assert.equal(b.keycapMaterial, 'frosted-purple')
  assert.equal(b.lightingColor, '#4BE8FF')
  assert.equal(buildOf(null).enclosure, 'graphite-walnut')
})

await check('data-vx-gpu marks only drawn roots, and comes off when the pass stops', () => {
  const { doc, canvas, rail, inMap } = scenePage()
  // A second rail beside the canvas (the podium's on a desktop) and one cut by its edge: both keep their CSS whole.
  const beside = new El('aside', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', class: 'vx-machined' }, [970, 20, 200, 400])
  beside.append(new El('button', { class: 'vx-hw-key' }, [980, 40, 80, 30]))
  const cut = new El('nav', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', class: 'vx-machined' }, [800, 500, 300, 60])
  doc.body.append(beside, cut)
  const a = createHwUiAdapter({ canvas, doc })
  const list = a.sync()
  // beside starts at 970 CSS px (1940 device px), cut at y 500 (1000): the rail's own parts stay above and left of both.
  assert.ok(!list.some(p => p.x >= 1900 || p.y >= 1000), 'nothing of a root the canvas does not wholly hold is drawn')
  assert.ok(list.length > 0, 'the rail inside the canvas is still drawn')
  a.setActive(true)
  assert.equal(rail.getAttribute('data-vx-gpu'), '1')
  assert.equal(beside.getAttribute('data-vx-gpu'), null, 'a root beside the canvas stays CSS')
  assert.equal(cut.getAttribute('data-vx-gpu'), null, 'a root cut by the canvas edge stays CSS')
  assert.equal(inMap.getAttribute('data-vx-gpu'), null, 'a hardware root inside the World Map stays CSS')
  a.setActive(false)
  assert.equal(rail.getAttribute('data-vx-gpu'), null)
  a.setActive(true); a.destroy()
  assert.equal(rail.getAttribute('data-vx-gpu'), null)
})

await check('game instruments opt in with a painted plate or lens and keep a CSS fallback', () => {
  for (const file of ['page/podium-ui', 'page/settings-console', 'page/feedback', '../games/voxels-world/places/sf/garage-ui', 'page/radio-tuner', 'page/play-hud/hud', 'page/play-hud/touch']) {
    assert.match(read(`${file}.ts`), /setAttribute\('data-vx-gpu-ready', ''\)/)
  }
  assert.match(read('page/realm-ui/markup.ts'), /id="realm-sky" data-vx-hw="panel"/)
  assert.match(read('page/feedback.ts'), /card.setAttribute\('data-vx-hw', 'panel'\)/)
  assert.match(read('page/play-hud/touch.ts'), /lens.setAttribute\('data-vx-hw', 'touch-glass'\)/)
})

await check('paint swatches are cut by the sideways grid and the scrolling rail they sit in (Wave 7D)', () => {
  // On the Ally the podium's scrolled 7th swatch column drew past #podium-panel: the grid was no clip holder. The grid's
  // class and attribute come from the real markup in paint.ts.
  const markup = /<div class="([\w-]+)" id="\$\{n\}-paint-\$\{f\.id\}" (data-paint-grid)=/.exec(read('page/paint.ts'))
  assert.ok(markup, 'paint.ts still renders its swatch grid as <div class=... data-paint-grid=...>')
  const { doc, canvas } = makeDoc()
  const panel = new El('div', { id: 'podium-panel', 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '' }, [600, 20, 300, 480])
  const scroller = new El('div', { class: 'scroll' }, [610, 60, 280, 400]); scroller.overflow = ['clip', 'auto']
  const grid = new El('div', { class: markup[1], [markup[2]]: 'rec' }, [615, 50, 270, 50])
  assert.ok(grid.matches(CLIP_HOLDER), `.${markup[1]}[data-paint-grid] is a clip holder`)
  // Scrolled sideways: the 7th column straddles the grid's right edge, the 8th is wholly past it.
  const swatches = Array.from({ length: 8 }, (_, i) => new El('label', { class: 'paint-swatch', 'data-vx-color': '#c01818' }, [615 + i * 45 - 5, 55, 40, 40]))
  grid.append(...swatches); scroller.append(grid); panel.append(scroller); doc.body.append(panel)
  globalThis.getComputedStyle = (el) => ({ overflowX: el.overflow?.[0] ?? 'visible', overflowY: el.overflow?.[1] ?? 'visible', borderTopLeftRadius: '0px', backgroundColor: '', getPropertyValue: () => '' })
  try {
    assert.deepEqual(clipChain(swatches[0], panel), [grid, scroller], 'the grid by its class, the rail scroller by its overflow')
    const list = createHwUiAdapter({ canvas, doc }).sync()
    assert.equal(list.length, 7, 'the column scrolled wholly out of the grid is not drawn')
    for (const p of list) {
      assert.ok(p.clip, 'every swatch carries a clip')
      // The intersection of grid and scroller: x 615..885, y 60 (the scroller's top) .. 100 (the grid's bottom).
      assert.deepEqual(p.clip, [615 * 2, 60 * 2, 885 * 2, 100 * 2])
    }
    assert.ok(list.at(-1).x + list.at(-1).w > list.at(-1).clip[2], 'the straddling 7th column is drawn and cut, not dropped')
  } finally { delete globalThis.getComputedStyle }
})

await check('?hw=<preset> previews a build without storage; anything else is ignored', () => {
  assert.equal(hwPreviewBuild('?hwui=1&hw=atomic-jade').enclosure, 'jade-poly')
  assert.equal(hwPreviewBuild('?hwui=1&hw=atomic-jade').keycapMaterial, 'frosted-jade')
  assert.equal(hwPreviewBuild('?hw=atomic-purple&hwui=1').enclosure, 'purple-poly')
  for (const bad of ['', '?hwui=1', '?hw=', '?hw=jade-poly', '?hw=__proto__', '?hw=constructor', '?hw=toString']) assert.equal(hwPreviewBuild(bad), null, bad)
  assert.equal(buildOf(null, '?hwui=1&hw=atomic-purple').enclosure, 'purple-poly', 'the pass reads the preview where no root wears a build')
  assert.equal(buildOf(null, '').enclosure, 'graphite-walnut')
  for (const [id, preset] of Object.entries(HARDWARE_PRESETS)) assert.equal(hwPreviewBuild(`?hw=${id}`).enclosure, preset.build.enclosure, id)
  const podium = read('page/podium-ui.ts')
  assert.match(podium, /let build: HardwareBuild = \(hwPreviewBuild\(location\.search\)[^\n]*\?\? loadHardwareBuild\(\)/, 'the podium wears the preview at mount')
  assert.doesNotMatch(podium, /saveHardwareBuild\([^)]*hwPreviewBuild/, 'a preview is never saved')
})

await check('the Car Podium gives the canvas the whole viewport while the pass draws, so #podium-panel is drawn too', () => {
  // Wave 7D: the desktop rail narrows the canvas, so #podium-panel sat beside it and stayed CSS while its header and
  // camera rail were drawn. With data-vx-hwui the canvas runs under the rail and the panel is a whole root on it.
  const podium = read('page/podium-ui.ts')
  assert.match(podium, new RegExp(`@media \\(min-width: 641px\\) \\{\\s*html\\[${HWUI_PAGE_ATTR}="1"\\] body:has\\(#podium-panel:not\\(\\[hidden\\]\\)\\) > canvas:first-of-type \\{ width: 100vw; \\}`), 'desktop rail transmits the full stage')
  const { doc, canvas } = makeDoc()
  const panel = new El('div', { id: 'podium-panel', 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', class: 'vx-machined' }, [700, 20, 250, 500])
  panel.append(new El('button', { class: 'vx-hw-key' }, [710, 40, 80, 30]))
  doc.body.append(panel)
  // On a phone the canvas starts one shelf above the window (#2324) and still ends at its foot, so the shelf lies on it.
  assert.match(podium, /html\[data-vx-hwui="1"\] body:has\(#podium-panel:not\(\[hidden\]\)\) > canvas:first-of-type \{\s*top: calc\(-1 \* var\(--podium-shelf, 0px\)\);\s*height: calc\(var\(--app-h, 100dvh\) \+ var\(--podium-shelf, 0px\)\);/, 'the phone shelf also samples the stage')
  // Narrowed canvas (the rail beside it): the panel stays CSS. Whole viewport: the panel is drawn and marked.
  const narrow = { ...canvas, width: 1300, getBoundingClientRect: () => ({ left: 0, top: 0, width: 650, height: 540, right: 650, bottom: 540 }) }
  const a = createHwUiAdapter({ canvas: narrow, doc }); assert.equal(a.sync().length, 0); a.destroy()
  const b = createHwUiAdapter({ canvas, doc }); assert.equal(b.sync().length, 2); b.setActive(true)
  assert.equal(panel.getAttribute('data-vx-gpu'), '1'); b.destroy()
})

console.log('hw-ui-gpu: zero-JS CSS fallback')

const gpuCss = stripComments(read('kit/css/hardware-gpu.css')).trim()

await check('hardware-gpu.css only applies under data-vx-gpu="1" and stops at software surfaces', () => {
  assert.ok(gpuCss.includes('.vx-key-bank:not([data-vx-hw="none"])'), 'an opted-out key bank keeps CSS paint')
  assert.ok(gpuCss.startsWith('@scope ([data-vx-gpu="1"]) to ([data-vx-surface="software"]) {'))
  let depth = 0
  for (let i = 0; i < gpuCss.length; i++) {
    if (gpuCss[i] === '{') depth++
    if (gpuCss[i] === '}') { depth--; if (depth === 0) assert.equal(i, gpuCss.length - 1, 'nothing outside the scope') }
  }
  assert.equal(depth, 0)
})

await check('it removes paint only: no layout, no text, nothing hidden', () => {
  const props = [...gpuCss.matchAll(/([\w-]+)\s*:\s*[^;{}]+;/g)].map(m => m[1])
  assert.ok(props.length > 0)
  const allowed = new Set(['background', 'border-color', 'box-shadow', 'backdrop-filter', '-webkit-backdrop-filter'])
  for (const p of props) assert.ok(allowed.has(p), `property ${p}`)
})

await check('every kit class the adapter draws has its painted chrome stripped', () => {
  for (const [sel] of CRAFT_ROLES) {
    const cls = [...sel.matchAll(/\.([\w-]+)/g)].map(m => m[1]).filter(c => !['vx-craft-roller', 'vx-craft-range', 'vx-craft-dial'].includes(c))
    for (const c of cls) assert.ok(gpuCss.includes(`.${c}`), `.${c}`)
  }
})

await check('the kit bundle carries hardware-gpu.css', () => {
  const bundle = read('kit/voxelmorphism.css')
  assert.ok(bundle.includes('/* ==== css/hardware-gpu.css ==== */'))
  assert.ok(bundle.includes(read('kit/css/hardware-gpu.css').trimEnd()))
})

await check('the switch respects Studio Lite by default, and the decision falls back to CSS for every reason', () => {
  assert.equal(hwUiSwitch('', null), true)
  assert.equal(hwUiSwitch('', { getItem: k => k === 'vw.studioLite' ? '1' : null }), false)
  assert.equal(hwUiSwitch('?hwui=1', null), true)
  assert.equal(hwUiSwitch('?hwui=0', { getItem: () => '1' }), false)
  assert.equal(hwUiSwitch('', { getItem: k => k === 'vw.hwui' ? '1' : null }), true)
  assert.equal(hwUiSwitch('', { getItem: () => { throw new Error('blocked') } }), false)
  const on = { switchedOn: true, webgpu: true, reducedTransparency: false }
  assert.deepEqual(hwGpuDecision(on), { gpu: true, reason: 'webgpu' })
  assert.equal(hwGpuDecision({ ...on, switchedOn: false }).gpu, false)
  assert.equal(hwGpuDecision({ ...on, webgpu: false }).gpu, false)
  assert.equal(hwGpuDecision({ ...on, reducedTransparency: true }).reason, 'reduced transparency')
  assert.equal(hwGpuDecision({ ...on, forcedColors: true }).reason, 'forced colors')
  assert.equal(hwGpuDecision({ ...on, lowGpu: true }).gpu, false)
  assert.deepEqual(cssColorToLinear('rgb(255, 255, 255)'), [1, 1, 1])
  assert.equal(cssColorToLinear('transparent'), null)
  assert.equal(cssColorToLinear('rgba(0, 0, 0, 0)'), null, 'a stripped swatch background is no paint')
  assert.deepEqual(cssColorToLinear('rgba(255, 0, 0, 0.5)'), [1, 0, 0])
})

await check('mounted: reduced transparency draws nothing and leaves the CSS', async () => {
  const { doc, canvas, rail } = scenePage()
  globalThis.matchMedia = (q) => ({ matches: q.includes('reduced-transparency'), addEventListener() {}, removeEventListener() {} })
  try {
    const device = fakeDevice()
    const m = await mountHwUi({ device, format: 'bgra8unorm', canvas })
    m.submit(scene, target, [1920, 1080], 1)
    assert.equal(device.log.submitted, undefined)
    assert.equal(rail.getAttribute('data-vx-gpu'), null)
    assert.equal(m.stats().reason, 'reduced transparency')
    assert.equal(doc.documentElement.getAttribute(HWUI_PAGE_ATTR), null, 'the page keeps its CSS layout')
  } finally { delete globalThis.matchMedia }
})

await check('mounted: draws and marks the root; a lost device takes the mark off and stops drawing', async () => {
  const { doc, canvas, rail } = scenePage()
  const device = fakeDevice()
  const m = await mountHwUi({ device, format: 'bgra8unorm', canvas })
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(device.log.submitted[0].passes.at(-1).label, 'hw-ui')
  assert.equal(rail.getAttribute('data-vx-gpu'), '1')
  assert.equal(doc.documentElement.getAttribute(HWUI_PAGE_ATTR), '1', 'the page gives the canvas the whole viewport')
  device.lose()
  await new Promise(r => setTimeout(r, 0))
  assert.equal(rail.getAttribute('data-vx-gpu'), null)
  assert.equal(doc.documentElement.getAttribute(HWUI_PAGE_ATTR), null, 'a lost device restores the CSS layout')
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(device.log.submitted.length, 1)
  assert.equal(rail.getAttribute('data-vx-gpu'), null)
})

await check('disabling the pass mid-session restores CSS until it draws again', async () => {
  const { doc, canvas, rail } = scenePage()
  const m = await mountHwUi({ device: fakeDevice(), format: 'bgra8unorm', canvas })
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(rail.getAttribute('data-vx-gpu'), '1')
  m.deactivate()
  assert.equal(rail.getAttribute('data-vx-gpu'), null)
  assert.equal(doc.documentElement.getAttribute(HWUI_PAGE_ATTR), null)
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(rail.getAttribute('data-vx-gpu'), '1')
  m.destroy()
})

await check('a rejected UI submission restores paint, leaves the scene intact and stops', async () => {
  const loop = read('../games/voxels-world/places/sf/main/frame-loop.ts')
  assert.match(loop, /device\.queue\.submit\(\[encoder\.finish\(\)\]\)[\s\S]+hwUi\.submit\(blitSrc/)
  assert.match(loop, /if \(!drawUi\) frameCost\?\.resolve\(encoder[\s\S]+hwUi\.submit\(blitSrc[\s\S]+frameCost\.resolve\(readback[\s\S]+frameCost\?\.submitted\(\)/)
  assert.match(loop, /const presentMs = [^\n]*- uiWorkMs/)
  for (const error of ['validation', 'out-of-memory', 'internal']) {
    const { canvas, rail, doc } = scenePage()
    const device = fakeDevice()
    device.error = error
    const m = await mountHwUi({ device, format: 'bgra8unorm', canvas })
    m.submit(scene, target, [1920, 1080], 1)
    assert.deepEqual(device.log.scopes, [])
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(m.stats().reason, 'failed')
    assert.equal(rail.getAttribute('data-vx-gpu'), null)
    assert.equal(doc.documentElement.getAttribute(HWUI_PAGE_ATTR), null)
    m.submit(scene, target, [1920, 1080], 1)
    assert.equal(device.log.submitted.length, 1)
    m.destroy()
  }
})

await check('mounted: a shader that fails to compile resolves null and never marks a root', async () => {
  const { canvas, rail } = scenePage()
  const warn = console.warn; console.warn = () => {}
  try {
    assert.equal(await mountHwUi({ device: fakeDevice({ compileError: true }), format: 'bgra8unorm', canvas }), null)
  } finally { console.warn = warn }
  assert.equal(rail.getAttribute('data-vx-gpu'), null)
})

console.log('hw-ui-gpu: Wave 2-2 retained dirty-layout, bind-group cache & main-swapchain composite (#1493)')

await check('retained dirty-layout adapter performs zero getComputedStyle and zero layout reads during steady play', () => {
  const { doc, canvas, rail, key } = scenePage()
  const unrelated = new El('div', { id: 'speedo' }, [20, 20, 100, 30])
  doc.body.append(unrelated)
  let styleReads = 0
  let rectReads = 0
  const origRect = El.prototype.getBoundingClientRect
  El.prototype.getBoundingClientRect = function () { rectReads++; return origRect.call(this) }
  let mutCb = null
  let resizeCb = null
  class FakeMutationObserver {
    constructor(cb) { mutCb = cb }
    observe() {}
    disconnect() {}
  }
  class FakeResizeObserver {
    constructor(cb) { resizeCb = cb }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.getComputedStyle = () => { styleReads++; return { overflowX: 'visible', overflowY: 'visible', borderTopLeftRadius: '4px', backgroundColor: '', getPropertyValue: () => '' } }
  globalThis.MutationObserver = FakeMutationObserver
  globalThis.ResizeObserver = FakeResizeObserver
  const adapter = createHwUiAdapter({ canvas, doc })
  try {
    const initialCount = adapter.sync().length
    const stylesAfterBoot = styleReads
    const rectsAfterBoot = rectReads
    assert.ok(stylesAfterBoot > 0 && rectsAfterBoot > 0, 'initial collect measures once')

    // 120 steady frames + unrelated DOM class mutations + no-op class write on a hardware root: ZERO reads!
    for (let i = 0; i < 120; i++) {
      mutCb([
        { type: 'attributes', target: unrelated, attributeName: 'class', oldValue: '', addedNodes: [], removedNodes: [] },
        { type: 'attributes', target: rail, attributeName: 'class', oldValue: rail.getAttribute('class'), addedNodes: [], removedNodes: [] },
      ])
      adapter.sync()
    }
    assert.equal(styleReads, stylesAfterBoot, 'zero per-frame getComputedStyle during steady play')
    assert.equal(rectReads, rectsAfterBoot, 'zero per-frame getBoundingClientRect during steady play')
    assert.equal(adapter.stats().cacheHits, 120)

    // State mutation on a hardware key updates live state with ZERO layout or style reads.
    key.setAttribute('aria-pressed', 'false')
    mutCb([{ type: 'attributes', target: key, attributeName: 'aria-pressed', addedNodes: [], removedNodes: [] }])
    const afterState = adapter.sync()
    assert.equal(afterState[3].flags & HW_FLAG.active, 0, 'state mutation reflected')
    assert.equal(styleReads, stylesAfterBoot, 'state mutation triggers zero getComputedStyle')
    assert.equal(rectReads, rectsAfterBoot, 'state mutation triggers zero getBoundingClientRect')

    // ResizeObserver invalidates layout without calling getComputedStyle.
    rail.rect = [580, 20, 320, 480]
    resizeCb()
    const afterResize = adapter.sync()
    assert.equal(afterResize[0].x, 580 * 2, 'ResizeObserver updates layout rect')
    assert.equal(styleReads, stylesAfterBoot, 'ResizeObserver triggers zero getComputedStyle')
    assert.ok(rectReads > rectsAfterBoot, 'ResizeObserver re-reads layout')

    // Style/class mutations on hardware parts re-collect roles, radii, and clip chains (no stale retained state).
    const beforeStyleCollect = styleReads
    const origGetComputed = globalThis.getComputedStyle
    globalThis.getComputedStyle = (el) => {
      styleReads++
      if (el === rail) return { borderTopLeftRadius: '18px', overflowX: 'hidden', overflowY: 'hidden', getPropertyValue: () => '' }
      return { borderTopLeftRadius: '4px', overflowX: 'visible', overflowY: 'visible', getPropertyValue: () => '' }
    }
    key.removeAttribute('class')
    key.removeAttribute('data-vx-hw')
    mutCb([
      { type: 'attributes', target: rail, attributeName: 'style', addedNodes: [], removedNodes: [] },
      { type: 'attributes', target: key, attributeName: 'class', addedNodes: [], removedNodes: [] },
    ])
    const afterStyleClass = adapter.sync()
    assert.ok(styleReads > beforeStyleCollect, 'style/class change re-collects computed styles')
    assert.equal(afterStyleClass.length, initialCount - 1, 'removing craft class drops removed key from retained primitives')
    assert.equal(afterStyleClass[0].radius, 18 * 2, 'updated border-radius reflected after style mutation')
    assert.ok(afterStyleClass[1].clip !== undefined, 'new overflow clip on rail reflected on child primitives')
    globalThis.getComputedStyle = origGetComputed

    // Document-element class change and hardware characterData mutation invalidate layout cleanly.
    const rectsBeforeDocMut = rectReads
    mutCb([{ type: 'attributes', target: doc.documentElement, attributeName: 'data-vx-modal-open', addedNodes: [], removedNodes: [] }])
    adapter.sync()
    assert.ok(rectReads > rectsBeforeDocMut, 'documentElement modal attribute invalidates layout')

    const rectsBeforeTextMut = rectReads
    mutCb([{ type: 'characterData', target: { parentNode: rail }, attributeName: null, addedNodes: [], removedNodes: [] }])
    adapter.sync()
    assert.ok(rectReads > rectsBeforeTextMut, 'characterData mutation inside hardware root invalidates layout')

    // Removing a transitioning element without transitionend/transitioncancel must not permanently disable caching.
    const listeners = new Map()
    doc.addEventListener = (type, fn) => { listeners.set(type, fn) }
    doc.removeEventListener = (type) => { listeners.delete(type) }
    const transient = new El('div', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', class: 'vx-machined' }, [10, 10, 100, 50])
    doc.body.append(transient)
    const adapter2 = createHwUiAdapter({ canvas, doc })
    try {
      adapter2.sync()
      const hits0 = adapter2.stats().cacheHits
      listeners.get('transitionrun')?.({ target: transient })
      adapter2.sync()
      assert.equal(adapter2.stats().cacheHits, hits0, 'active transition bypasses steady cache')
      // Detach element without firing transitionend/transitioncancel.
      doc.body.children.splice(doc.body.children.indexOf(transient), 1)
      transient.parentElement = null
      adapter2.sync() // prunes disconnected element
      adapter2.sync() // steady-state cache recovers!
      assert.ok(adapter2.stats().cacheHits > hits0, 'detached transitioning element is pruned so steady cache recovers')
    } finally {
      adapter2.destroy()
    }
  } finally {
    adapter.destroy()
    El.prototype.getBoundingClientRect = origRect
    delete globalThis.getComputedStyle
    delete globalThis.MutationObserver
    delete globalThis.ResizeObserver
  }
})

/** The stand-in page with the observers a browser has, and every read the adapter could make counted. */
async function watched(fn) {
  const reads = { zoom: 0, rect: 0, query: 0, style: 0 }
  const made = scenePage()
  const { canvas, doc } = made
  const on = new Map()
  doc.defaultView = { addEventListener: (type, f) => on.set(type, f), removeEventListener: (type) => on.delete(type) }
  let zoom = 1
  Object.defineProperty(canvas, 'currentCSSZoom', { get: () => { reads.zoom++; return zoom }, configurable: true })
  const rect = El.prototype.getBoundingClientRect, one = El.prototype.querySelector, all = El.prototype.querySelectorAll
  El.prototype.getBoundingClientRect = function () { reads.rect++; return rect.call(this) }
  El.prototype.querySelector = function (s) { reads.query++; return all.call(this, s)[0] ?? null }
  El.prototype.querySelectorAll = function (s) { reads.query++; return all.call(this, s) }
  let records = null, resized = null
  const observed = new Set()
  globalThis.MutationObserver = class { constructor(cb) { records = cb } observe() {} disconnect() {} }
  globalThis.ResizeObserver = class { constructor(cb) { resized = cb } observe(e) { observed.add(e) } unobserve(e) { observed.delete(e) } disconnect() { observed.clear() } }
  globalThis.getComputedStyle = () => { reads.style++; return { overflowX: 'visible', overflowY: 'visible', borderTopLeftRadius: '4px', backgroundColor: '', getPropertyValue: () => '' } }
  const adapter = createHwUiAdapter({ canvas, doc })
  const record = (r) => ({ addedNodes: [], removedNodes: [], attributeName: null, oldValue: null, ...r })
  try {
    await fn({ ...made, adapter, reads, observed, resize: () => resized([]), tell: (...list) => records(list.map(record)), fire: (type) => on.get(type)?.(), setZoom: (z) => { zoom = z } })
  } finally {
    adapter.destroy()
    El.prototype.getBoundingClientRect = rect
    El.prototype.querySelector = one
    El.prototype.querySelectorAll = all
    delete globalThis.getComputedStyle
    delete globalThis.MutationObserver
    delete globalThis.ResizeObserver
  }
}

await check('steady frames read no zoom, rect, style or query, whatever text and no-op writes tick (#1880)', () => watched(({ adapter, rail, key, reads, tell }) => {
  adapter.sync()
  adapter.sync()
  const after = { ...reads }
  key.setAttribute('hidden', '')
  rail.setAttribute('style', '')
  for (let i = 0; i < 100; i++) {
    tell(
      { type: 'attributes', target: key, attributeName: 'class', oldValue: key.getAttribute('class') },
      { type: 'attributes', target: key, attributeName: 'hidden', oldValue: '' },
      { type: 'attributes', target: rail, attributeName: 'style', oldValue: '' },
    )
    adapter.sync()
  }
  assert.deepEqual(reads, after)
}))

await check('a counter ticking in a panel re-reads the layout, not the parts (#1880)', () => watched(({ adapter, rail, reads, tell }) => {
  adapter.sync()
  const before = { ...reads }
  rail.rect = [590, 20, 320, 480]
  tell({ type: 'childList', target: rail, addedNodes: [{ nodeType: 3 }], removedNodes: [{ nodeType: 3 }] })
  assert.equal(adapter.sync()[0].x, 590 * 2, 'the moved rail is followed at once')
  assert.equal(reads.style, before.style, 'no computed style read again')
  assert.ok(reads.rect > before.rect)
}))

await check('the HUD scale event reads the zoom again (#1880)', () => watched(({ adapter, reads, fire, setZoom }) => {
  adapter.sync()
  const scale = adapter.scale(), zoomReads = reads.zoom
  setZoom(1.5)
  adapter.sync()
  assert.equal(reads.zoom, zoomReads, 'a steady frame asks no zoom')
  fire('vx-zoom')
  adapter.sync()
  assert.equal(adapter.scale(), scale * 1.5)
}))

await check('a closed root costs no reads, and is read and drawn when it opens (#1880)', () => watched(({ adapter, doc, reads, tell }) => {
  let open = false, asked = 0
  const panel = new El('div', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', class: 'vx-machined' }, [20, 30, 400, 200])
  panel.checkVisibility = () => open
  const knob = new El('button', { class: 'vx-button', 'data-vx-hw': 'keycap' }, [30, 40, 60, 40])
  const own = knob.getBoundingClientRect.bind(knob)
  knob.getBoundingClientRect = () => { asked++; return own() }
  panel.append(knob)
  doc.body.append(panel)
  tell({ type: 'childList', target: doc.body, addedNodes: [panel] })
  const shut = adapter.sync().length
  assert.equal(asked, 0, 'a part of a closed root is not read')
  open = true
  const styles = reads.style
  tell({ type: 'attributes', target: panel, attributeName: 'hidden', oldValue: '' })
  assert.equal(adapter.sync().length, shut + 2, 'the panel and its key are drawn as it opens')
  assert.ok(asked > 0 && reads.style > styles)
}))

await check('the canvas and roots are watched for size with every root shut, and let go when a root leaves (#1880)', () => watched(({ adapter, doc, canvas, rail, observed, resize, tell }) => {
  let shown = false
  rail.checkVisibility = () => shown
  const box = canvas.getBoundingClientRect
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 })
  assert.equal(adapter.sync().length, 0)
  assert.ok(observed.has(canvas) && observed.has(rail), 'watched while the canvas has no size')
  canvas.getBoundingClientRect = box
  resize()
  assert.equal(adapter.sync().length, 0)
  shown = true
  resize()
  assert.ok(adapter.sync().length > 0, 'drawn once a size change shows it')
  assert.ok(observed.size > 2, 'its parts are watched too')
  doc.body.children.splice(doc.body.children.indexOf(rail), 1)
  rail.parentElement = null
  tell({ type: 'childList', target: doc.body, removedNodes: [rail] })
  adapter.sync()
  assert.deepEqual([...observed], [canvas])
}))

await check('a mounted pass asks the page no query a frame, steps aside for feedback, and draws the wheel over the HUD (#1880, #2414)', async () => {
  const { doc, canvas, rail } = scenePage()
  const body = doc.body
  let queries = 0
  const byClass = (name) => ({ get length() { return body.querySelectorAll(`.${name}`).length }, 0: body.querySelectorAll(`.${name}`)[0] })
  const wheel = new El('div', { class: 'radial' })
  const pie = new El('div', { class: 'pie', 'data-vx-gpu-ready': '' }, [280, 70, 400, 400])
  wheel.append(pie)
  const report = new El('div', { id: FEEDBACK_PANEL_ID })
  report.hidden = true
  body.append(wheel, report)
  doc.getElementById = (id) => [...body.descendants()].find((e) => e.getAttribute('id') === id) ?? null
  doc.getElementsByClassName = byClass
  const origOne = doc.querySelector
  doc.querySelector = (s) => { queries++; return origOne(s) }
  const device = fakeDevice()
  const m = await mountHwUi({ device, format: 'bgra8unorm', canvas })
  m.submit(scene, target, [1920, 1080], 1)
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(rail.getAttribute('data-vx-gpu'), '1')
  assert.equal(queries, 0)
  report.hidden = false
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(rail.getAttribute('data-vx-gpu'), null, 'feedback up: CSS draws')
  report.hidden = true
  wheel.setAttribute('class', 'radial on')
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(rail.getAttribute('data-vx-gpu'), '1', 'the wheel up: the HUD stays on the canvas')
  assert.equal(wheel.getAttribute(WHEEL_GPU_ATTR), '1', 'and the wheel is drawn there too')
  assert.equal(doc.documentElement.getAttribute(WHEEL_GPU_ATTR), '1')
  assert.equal(m.wheelNow(), true)
  // Feedback over an open wheel takes both back to CSS.
  report.hidden = false
  assert.equal(m.wheelNow(), false)
  m.submit(scene, target, [1920, 1080], 1)
  assert.deepEqual([rail.getAttribute('data-vx-gpu'), wheel.getAttribute(WHEEL_GPU_ATTR), doc.documentElement.getAttribute(WHEEL_GPU_ATTR)], [null, null, null])
  report.hidden = true
  const one = El.prototype.querySelector, all = El.prototype.querySelectorAll
  // (This stand-in page has no observers, so the adapter re-reads each pass: the wheel's own lookup is counted alone.)
  El.prototype.querySelector = function (s) { if (s.startsWith('.pie')) queries++; return all.call(this, s)[0] ?? null }
  try {
    m.submit(scene, target, [1920, 1080], 1)
    queries = 0
    for (let i = 0; i < 5; i++) m.submit(scene, target, [1920, 1080], 1)
    assert.equal(queries, 0, 'the open wheel is not looked through every frame')
  } finally {
    El.prototype.querySelector = one
  }
  wheel.setAttribute('class', 'radial')
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(rail.getAttribute('data-vx-gpu'), '1')
  assert.equal(wheel.getAttribute(WHEEL_GPU_ATTR), null, 'a closed wheel is given back')
  assert.equal(doc.documentElement.getAttribute(WHEEL_GPU_ATTR), null)
  assert.equal(queries, 0)
  wheel.setAttribute('class', 'radial on')
  pie.removeAttribute('data-vx-gpu-ready')
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(rail.getAttribute('data-vx-gpu'), '1', 'a pie no longer ready is not held to')
  assert.equal(wheel.getAttribute(WHEEL_GPU_ATTR), null, 'and keeps its own SVG and CSS')
  m.destroy()
})

await check('an open Settings console is drawn, alone, on the game\'s own canvas; the report panel over it is not (#2436)', async () => {
  const { doc, canvas, rail } = scenePage()
  const realm = new El('div', { id: 'realm' }), sky = new El('section', { id: 'realm-sky', 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', 'data-vx-hw': 'panel' }, [60, 60, 800, 420])
  sky.append(new El('button', { class: 'vx-hw-key' }, [100, 100, 120, 40]))
  realm.append(sky)
  const report = new El('div', { id: FEEDBACK_PANEL_ID }); report.hidden = true
  doc.body.append(realm, report)
  doc.getElementById = (id) => [...doc.body.descendants()].find((e) => e.getAttribute('id') === id) ?? null
  const device = fakeDevice(), canvases = []
  doc.createElement = (tag) => { canvases.push(tag); return new El(tag) }
  const m = await mountHwUi({ device, format: 'bgra8unorm', canvas })
  const drawn = () => [rail, sky].map((el) => el.getAttribute('data-vx-gpu'))
  sky.hidden = true
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(drawn()[0], '1', 'shut: the HUD')
  sky.hidden = false; realm.setAttribute('class', 'open')
  m.submit(scene, target, [1920, 1080], 1)
  assert.deepEqual(drawn(), [null, '1'], 'open: the console, and the HUD under it goes back to CSS')
  report.hidden = false
  m.submit(scene, target, [1920, 1080], 1)
  assert.deepEqual(drawn(), [null, null], 'a report dims the whole page from its own box: CSS draws')
  report.hidden = true; realm.setAttribute('class', ''); sky.hidden = true
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(drawn()[0], '1', 'shut again')
  assert.ok(!canvases.includes('canvas'), 'no second canvas')
  m.destroy()
})

await check('coverLayout and coverBlendLayout GPUBindGroups are cached by GPUTextureView across steady frames', async () => {
  const device = fakeDevice()
  let coverCreates = 0
  let blendCreates = 0
  const origCreateBG = device.createBindGroup
  device.createBindGroup = (d) => {
    if (d.layout?.label === 'hw-ui-cover') coverCreates++
    if (d.layout?.label === 'hw-ui-cover-blend') blendCreates++
    return origCreateBG(d)
  }
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  r.setTheme(HARDWARE_PRESETS['atomic-jade'].build)
  r.setPrimitives([{ kind: 'panel', x: 12, y: 880, w: 320, h: 180 }])

  // Storage path: 2 rotating swapchain views across 10 frames -> only 2 bind groups created.
  const viewA = { label: 'swap-a' }
  const viewB = { label: 'swap-b' }
  for (let i = 0; i < 10; i++) {
    r.encode(fakeEncoder(), scene, i % 2 === 0 ? viewA : viewB, [1920, 1080], { ...frame, storage: true })
  }
  assert.equal(coverCreates, 2, `expected 2 cached coverLayout bind groups, got ${coverCreates}`)

  // Main-swapchain retained composite path: 10 frames -> 1 bind group total, scissored to HUD cover box, no pyramid!
  const enc = fakeEncoder()
  for (let i = 0; i < 10; i++) {
    r.encode(i === 9 ? enc : fakeEncoder(), scene, i % 2 === 0 ? viewA : viewB, [1920, 1080], { ...frame, retained: true })
  }
  assert.equal(blendCreates, 1, `expected 1 cached coverBlendLayout bind group, got ${blendCreates}`)
  assert.deepEqual(enc.passes.map(p => p.label), ['hw-ui'])
  assert.equal(enc.passes[0].ops.find(o => o[0] === 'pipeline')[1].label, 'hw-ui-cover-blend')
  assert.ok(enc.passes[0].ops.some(o => o[0] === 'scissor'), 'main-swapchain composite is scissored to HUD cover rects')
  assert.ok(!device.log.textures.some(t => t.label === 'hw-ui-pyramid'), 'retained main-swapchain path builds no pyramid')
  r.destroy()
})

await check('disjointCoverRects prevents double-blending on overlapping or contained cover boxes', async () => {
  const assertPairwiseDisjoint = (rects, label) => {
    for (let i = 0; i < rects.length; i++) {
      const [ax, ay, aw, ah] = rects[i]
      assert.ok(aw > 0 && ah > 0, `${label}: rect ${i} has positive area`)
      for (let j = i + 1; j < rects.length; j++) {
        const [bx, by, bw, bh] = rects[j]
        const overlapX = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx))
        const overlapY = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by))
        assert.equal(overlapX * overlapY, 0, `${label}: rects ${i} and ${j} must not overlap`)
      }
    }
  }
  const unionAreaOfTwo = (a, b) => {
    const ix = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]))
    const iy = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]))
    return a[2] * a[3] + b[2] * b[3] - ix * iy
  }

  // 1. Contained box (centered modal panel + left-side key inside it -> collapses to 1 scissor rect).
  // Tiles: (15, 8, 23, 13) -> px (480, 256, 256, 160); (12, 5, 48, 29) -> px (384, 160, 1152, 768)
  const contained = disjointCoverRects([15, 8, 23, 13, 12, 5, 48, 29], 1920, 1080)
  assert.equal(contained.length, 1, 'contained box collapses to 1 scissor draw')
  assert.deepEqual(contained[0], [384, 160, 1152, 768])

  // 2. Partial overlap (cross-shaped / corner overlap -> pairwise disjoint with exact union area).
  const partial = disjointCoverRects([2, 2, 12, 10, 8, 6, 20, 16], 1920, 1080)
  assertPairwiseDisjoint(partial, 'partial overlap')
  const partialArea = partial.reduce((s, r) => s + r[2] * r[3], 0)
  const expectedPartial = unionAreaOfTwo([64, 64, 320, 256], [256, 192, 384, 320])
  assert.equal(partialArea, expectedPartial, 'disjoint strips preserve exact union pixel area')

  // 3. Disjoint boxes (opposite HUD corners -> 2 rects unchanged).
  const apart = disjointCoverRects([0, 20, 10, 34, 48, 0, 60, 12], 1920, 1080)
  assert.equal(apart.length, 2)
  assertPairwiseDisjoint(apart, 'disjoint HUD corners')

  // 4. End-to-end renderer check with centered panel + left-side key: scissor ops must be pairwise disjoint!
  const device = fakeDevice()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  r.setTheme(HARDWARE_PRESETS['atomic-jade'].build)
  r.setPrimitives([
    { kind: 'panel', x: 460, y: 200, w: 1000, h: 680 },
    { kind: 'keycap', x: 500, y: 260, w: 120, h: 48 },
  ])
  const enc = fakeEncoder()
  r.encode(enc, scene, target, [1920, 1080], { ...frame, retained: true })
  const uiPass = enc.passes.find(p => p.label === 'hw-ui')
  const scissors = uiPass.ops.filter(o => o[0] === 'scissor').map(o => o.slice(1))
  assert.equal(scissors.length, 1, 'centered panel + left-side key composites with 1 non-overlapping scissor')
  assertPairwiseDisjoint(scissors, 'renderer scissor ops')
  r.destroy()
})

await check('mounted steady HUD composites onto main swapchain without spawning a second WebGPU canvas', async () => {
  const { doc, body, canvas } = makeDoc()
  const hudPlate = new El('div', { 'data-vx-surface': 'hardware', 'data-vx-gpu-ready': '', class: 'vx-machined' }, [10, 400, 180, 120])
  body.append(hudPlate)
  let overlayCreated = 0
  doc.createElement = (tag) => { if (tag === 'canvas') overlayCreated++; return new El(tag) }
  const device = fakeDevice()
  const m = await mountHwUi({ device, format: 'bgra8unorm', canvas })
  m.submit(scene, target, [1920, 1080], 1)
  m.submit(scene, target, [1920, 1080], 1)
  assert.equal(overlayCreated, 0, 'steady HUD spawns no second full-screen WebGPU canvas')
  assert.equal(device.log.submitted[1].passes.map(p => p.label).join(','), 'hw-ui', 'steady frame runs only the scissored composite pass')
  assert.equal(device.log.submitted[1].passes[0].view, target, 'steady HUD composites directly onto primary swapchain target')
  m.destroy()
})

await check('lazy hw-ui compiles zero pipelines at init, paces needed variants 1-at-a-time, and preserves CSS fallback until ready (#1573)', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const pendingResolvers = []
  const baseDevice = fakeDevice()
  const lazyDevice = {
    ...baseDevice,
    createShaderModule: (d) => {
      (baseDevice.log.modules ??= []).push(d.label)
      return baseDevice.createShaderModule(d)
    },
    createRenderPipelineAsync: (d) => {
      baseDevice.log.pipelines.push(d)
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      return new Promise((resolve) => {
        pendingResolvers.push(() => { inFlight--; resolve({ label: d.label }) })
      })
    },
    createComputePipelineAsync: (d) => {
      baseDevice.log.pipelines.push(d)
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      return new Promise((resolve) => {
        pendingResolvers.push(() => { inFlight--; resolve({ label: d.label }) })
      })
    },
  }
  const r = await createHwUiRenderer(lazyDevice, { format: 'bgra8unorm', lazy: true })
  assert.equal(baseDevice.log.pipelines.length, 0, 'lazy init compiles 0 pipelines up front')
  assert.deepEqual(baseDevice.log.modules, ['hw-ui'], 'lazy init defers hw-ui-down shader module until direct mode')
  assert.equal(r.stats().compiledPipelines, 0)

  r.setTheme(HARDWARE_PRESETS['obsidian-walnut'].build)
  r.setPrimitives([{ kind: 'panel', x: 40, y: 40, w: 300, h: 180 }])

  // First encode triggers lazy compilation (max 1 in-flight) and returns false so CSS fallback stays visible.
  const enc1 = fakeEncoder()
  const drawn1 = r.encode(enc1, scene, target, [1920, 1080], { ...frame, retained: true })
  assert.equal(drawn1, false, 'encode returns false while lazy pipelines are still compiling')
  assert.equal(enc1.passes.length, 0, 'no incomplete GPU pass submitted before lazy pipelines finish')
  assert.equal(maxInFlight, 1, 'lazy compilation must keep at most 1 pipeline in flight at a time')
  assert.ok(r.stats().pendingPipelines > 0, 'stats report pending lazy compiles')

  // Drain every queued lazy compile sequentially, confirming maxInFlight stays 1 throughout.
  let guard = 0
  while (pendingResolvers.length > 0 && guard++ < 20) {
    assert.equal(pendingResolvers.length, 1, 'at most 1 pending compile queued at once')
    pendingResolvers.shift()()
    await new Promise((res) => setTimeout(res, 2))
  }
  assert.equal(maxInFlight, 1, 'lazy compile queue never overlapped compiles')
  assert.ok(baseDevice.log.pipelines.length > 0 && baseDevice.log.pipelines.length <= 4,
    `opaque retained panel compiles only needed pipelines (got ${baseDevice.log.pipelines.length}, not 25)`)

  // Next encode draws cleanly onto the primary swapchain now that needed pipelines are ready.
  const enc2 = fakeEncoder()
  const drawn2 = r.encode(enc2, scene, target, [1920, 1080], { ...frame, retained: true })
  assert.equal(drawn2, true, 'encode returns true once needed lazy pipelines finish')
  assert.ok(enc2.passes.some((p) => p.label === 'hw-ui'), 'retained composite pass renders once ready')
  r.destroy()
})

await check('a build picked in play goes on once its materials have compiled; until then the one before it is still drawable (#2436)', async () => {
  const device = fakeDevice(), waiting = []
  device.createRenderPipelineAsync = (d) => new Promise((resolve) => waiting.push(() => resolve({ label: d.label })))
  const drain = async (until) => { for (let i = 0; i < 80 && !until(); i++) { waiting.shift()?.(); await new Promise((res) => setTimeout(res, 1)) } }
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm', lazy: true })
  const draw = () => r.encode(fakeEncoder(), scene, target, [1920, 1080], { ...frame, retained: true })
  r.setTheme(HARDWARE_PRESETS['obsidian-walnut'].build)
  r.setPrimitives([{ kind: 'panel', x: 40, y: 40, w: 300, h: 180 }, { kind: 'keycap', x: 60, y: 60, w: 80, h: 30 }])
  await drain(draw)
  assert.ok(draw(), 'the opaque build draws')
  const jade = HARDWARE_PRESETS['atomic-jade'].build
  assert.equal(r.themeReady(jade), false, 'its glass has to compile first')
  assert.ok(draw(), 'and the old build is drawn meanwhile, not the CSS')
  await drain(() => r.themeReady(jade))
  assert.ok(r.themeReady(jade))
  r.setTheme(jade)
  assert.ok(draw(), 'the frame it goes on is drawn')
  r.destroy()
})

await check('lazy hw-ui prewarm() compiles every pipeline either path asks for, so no compile lands in play (#1736)', async () => {
  const device = fakeDevice()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm', lazy: true })
  r.setTheme(HARDWARE_PRESETS['obsidian-walnut'].build)
  await r.prewarm()
  const warmed = device.log.pipelines.length
  assert.equal(warmed, 6 + 2 * MATERIALS.length, `prewarm builds down, guide, coverBlend, wipe, occlude, the wheel and both ui variants of every material (got ${warmed})`)
  assert.equal(r.stats().pendingPipelines, 0)
  const prims = [{ kind: 'panel', x: 40, y: 40, w: 300, h: 180 }, { kind: 'keycap', x: 60, y: 60, w: 40, h: 40 }, { kind: 'cavity', x: 120, y: 60, w: 40, h: 40 }]
  r.setPrimitives(prims)
  assert.equal(r.encode(fakeEncoder(), scene, target, [1920, 1080], { ...frame, retained: true }), true, 'retained path draws on its first frame after prewarm')
  assert.equal(r.encode(fakeEncoder(), scene, target, [1920, 1080], { ...frame, retained: false }), true, 'direct path draws on its first frame after prewarm')
  assert.equal(device.log.pipelines.length, warmed, 'no pipeline compiled after prewarm on either path')
  r.destroy()
})

await check('hw-ui prewarm settles every build before failing, and the lazy queue never compiles a pipeline twice (#1736)', async () => {
  const base = fakeDevice()
  const resolvers = []
  const calls = new Map()
  const count = (label) => calls.set(label, (calls.get(label) ?? 0) + 1)
  const dev = {
    ...base,
    createRenderPipelineAsync: (d) => {
      count(d.label)
      if (d.label === 'hw-ui-wipe') return Promise.reject(new Error('wipe failed'))
      return new Promise((resolve) => resolvers.push(() => resolve({ label: d.label })))
    },
    createComputePipelineAsync: (d) => {
      count(d.label)
      return new Promise((resolve) => resolvers.push(() => resolve({ label: d.label })))
    },
  }
  const r = await createHwUiRenderer(dev, { format: 'bgra8unorm', lazy: true })
  r.setTheme(HARDWARE_PRESETS['obsidian-walnut'].build)
  let warmDone = false
  let warmError = null
  const warm = r.prewarm().then(() => { warmDone = true }, (e) => { warmDone = true; warmError = e })
  // Let the failing build reject while the others are still compiling.
  for (let i = 0; i < 20 && !calls.has('hw-ui-wipe'); i++) { resolvers.splice(0).forEach((f) => f()); await new Promise((res) => setTimeout(res, 1)) }
  await new Promise((res) => setTimeout(res, 2))
  assert.equal(warmDone, false, 'prewarm waits for builds still in flight instead of rejecting on the first failure')
  // Play asks for the same pipelines while they compile.
  r.setPrimitives([{ kind: 'panel', x: 40, y: 40, w: 300, h: 180 }])
  r.encode(fakeEncoder(), scene, target, [1920, 1080], { ...frame, retained: true })
  for (let i = 0; i < 200 && resolvers.length; i++) { resolvers.splice(0).forEach((f) => f()); await new Promise((res) => setTimeout(res, 1)) }
  await warm
  assert.match(String(warmError?.message), /wipe failed/, 'prewarm reports the failed build')
  const twice = [...calls].filter(([label, n]) => label !== 'hw-ui-wipe' && n > 1).map(([label]) => label)
  assert.deepEqual(twice, [], `no pipeline compiled twice (got ${twice.join(', ')})`)
  r.destroy()
})

await check('main.ts gates hw-ui behind hwGpuDecision (zero compile on min tier), defers boot mount, and lazy-mounts on tier upgrade (#1573)', () => {
  const mainSrc = read('../games/voxels-world/places/sf/main.ts')
  const ownerSrc = read('../games/voxels-world/places/sf/main/hw-ui-owner.ts')
  const graphicsSrc = read('../games/voxels-world/places/sf/main/graphics-wiring.ts')
  const gateIdx = ownerSrc.indexOf('const wantsHwUiNow =')
  const mountIdx = ownerSrc.indexOf('const mountHwUiIfWanted =')
  assert.ok(gateIdx > 0 && mountIdx > gateIdx, 'hw-ui-owner.ts defines wantsHwUiNow before mountHwUiIfWanted')
  const gateBlock = ownerSrc.slice(gateIdx, mountIdx)
  const mountBlock = ownerSrc.slice(mountIdx, mountIdx + 1800)
  assert.match(gateBlock, /hwGpuDecision\(/, 'wantsHwUiNow checks hwGpuDecision')
  assert.match(gateBlock, /lowGpu:\s*gpuSvc\.graphics\?\.activeTier === 'min'/, 'wantsHwUiNow passes lowGpu: activeTier === min')
  assert.ok(
    mountBlock.indexOf('!wantsHwUiNow(ctx)') > 0 && mountBlock.indexOf('!wantsHwUiNow(ctx)') < mountBlock.search(/import\('[^']*\/hw-ui\/mount\.ts'\)/),
    'wantsHwUiNow gate must run BEFORE dynamic import of hw-ui/mount.ts so min tier compiles 0 pipelines',
  )
  assert.match(mountBlock, /deferUntilNear[\s\S]{0,80}afterNearPaint/, 'initial hw-ui mount must defer behind afterNearPaint')
  assert.match(mainSrc, /mountHwUiIfWanted\(ctx,\s*\{\s*deferUntilNear:/, 'boot calls mountHwUiIfWanted with deferUntilNear')
  assert.match(graphicsSrc, /onTierChanged:\s*\([^)]*\)\s*=>\s*\{[\s\S]{0,120}mountHwUiIfWanted\(ctx\)/, 'tier upgrade must lazy-mount hw-ui')
})

console.log('hw-ui-gpu: 0.6 ms GPU budget optimizations (#1673)')

await check('BAKE specialization override, Early-Z depth occluder pipeline, and glow-free panel/well finishes (#1673)', async () => {
  const device = fakeDevice()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  const ui = device.log.pipelines.filter(p => p.vertex?.entryPoint === 'vsUi' && p.fragment.entryPoint !== 'fsWheel')
  for (const p of ui) {
    const isBake = p.label.includes('-bake-')
    assert.equal(p.vertex.constants.BAKE, isBake ? 1 : 0, `${p.label} vertex BAKE override`)
    assert.equal(p.fragment.constants.BAKE, isBake ? 1 : 0, `${p.label} fragment BAKE override`)
    if (isBake) {
      assert.equal(p.depthStencil?.format, 'depth16unorm', `${p.label} reads Early-Z depth`)
      assert.equal(p.depthStencil?.depthWriteEnabled, false)
      assert.equal(p.depthStencil?.depthCompare, 'greater-equal')
    }
  }
  const occlude = device.log.pipelines.find(p => p.label === 'hw-ui-occlude')
  assert.ok(occlude, 'hw-ui-occlude pipeline exists')
  assert.equal(occlude.vertex.entryPoint, 'vsOcclude')
  assert.equal(occlude.fragment.entryPoint, 'fsOcclude')
  assert.equal(occlude.fragment.targets[0].writeMask, 0)
  assert.equal(occlude.fragment.targets[1].writeMask, 0)
  assert.equal(occlude.depthStencil.format, 'depth16unorm')
  assert.equal(occlude.depthStencil.depthWriteEnabled, true)
  assert.equal(occlude.depthStencil.depthCompare, 'greater')
  assert.match(UI, /override BAKE: bool = false;/)
  assert.match(UI, /fn finishNoGlow\(/)
  r.destroy()
})

await check('order-preserving retained diff keeps tab switches scissored and skips guides on non-emitter edits (#1673)', async () => {
  const device = fakeDevice()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  r.setTheme(HARDWARE_PRESETS['atomic-jade'].build)
  const panel = { kind: 'panel', x: 360, y: 200, w: 1200, h: 660, flags: HW_FLAG.rails }
  const tab0 = { kind: 'keycap', x: 416, y: 298, w: 206, h: 56, flags: HW_FLAG.low | HW_FLAG.emitter | HW_FLAG.upright | HW_FLAG.active, led: 1, value: 0.08, emitterY: 0.5 }
  const tab1 = { kind: 'keycap', x: 416, y: 366, w: 206, h: 56, flags: HW_FLAG.low | HW_FLAG.emitter | HW_FLAG.upright, led: 0, value: 0.08, emitterY: 0.5 }
  const fader = { kind: 'fader', x: 692, y: 328, w: 620, h: 16, value: 0.5, led: 1 }
  const optA = { kind: 'keycap', x: 694, y: 400, w: 186, h: 52, flags: HW_FLAG.emitter | HW_FLAG.upright, led: 0, value: 0.09, emitterY: 0.5 }
  const optB = { kind: 'keycap', x: 892, y: 400, w: 186, h: 52, flags: HW_FLAG.emitter | HW_FLAG.upright, led: 0, value: 0.09, emitterY: 0.5 }
  const resume = { kind: 'keycap', x: 1378, y: 766, w: 138, h: 52, flags: HW_FLAG.primary }

  const draw = (list) => {
    r.setPrimitives(list)
    const enc = fakeEncoder()
    r.encode(enc, scene, target, [1920, 1080], { ...frame, retained: true })
    return enc.passes
  }

  // Initial cold bake
  const cold = draw([panel, tab0, tab1, fader, optA, resume])
  assert.deepEqual(cold.map(p => p.label), ['hw-ui-guides', 'hw-ui-bake', 'hw-ui'])

  // Consecutive fader edits immediately after cold panel open (NO idle frame in between):
  // `this.full` must reset so all 3 edits use scissored partial bakes and skip hw-ui-guides!
  for (const val of [0.55, 0.62, 0.70]) {
    const dragged = draw([panel, tab0, tab1, { ...fader, value: val }, optA, resume])
    assert.deepEqual(dragged.map(p => p.label), ['hw-ui-bake', 'hw-ui'], `fader=${val} skips hw-ui-guides`)
    const sc = dragged[0].ops.find(o => o[0] === 'scissor')
    assert.ok(sc && sc[3] < panel.w && sc[4] < panel.h, `fader=${val} uses scissored partial bake`)
  }

  // Idle: 0 bakes
  const idle = draw([panel, tab0, tab1, { ...fader, value: 0.70 }, optA, resume])
  assert.deepEqual(idle.map(p => p.label), ['hw-ui'])

  // Tab switch adding optB (count changes 6 -> 7 while outer panel is unchanged): partial scissored bake, NOT full clear!
  const tabSwitch = draw([panel, tab0, tab1, { ...fader, value: 0.7 }, optA, optB, resume])
  const bake = tabSwitch.find(p => p.label === 'hw-ui-bake')
  assert.ok(bake, 'tab switch rebakes')
  const scissor = bake.ops.find(o => o[0] === 'scissor')
  assert.ok(scissor, 'adding/removing controls on unchanged panel uses scissored partial bake')
  assert.ok(scissor[3] < panel.w && scissor[4] < panel.h, 'tab switch scissor stays strictly inside the outer panel')

  // Unlit emitter press: skips hw-ui-guides and uses tight damage pad (not 92px guide padding)
  const pressUnlit = draw([panel, tab0, { ...tab1, press: 1 }, { ...fader, value: 0.7 }, optA, optB, resume])
  assert.deepEqual(pressUnlit.map(p => p.label), ['hw-ui-bake', 'hw-ui'])
  const unlitScissor = pressUnlit[0].ops.find(o => o[0] === 'scissor')
  assert.ok(unlitScissor[3] < tab1.w + 90, `unlit emitter press damage width stays tight (${unlitScissor[3]})`)
  r.destroy()
})

await check('painter-order-exact material batcher collapses alternating non-overlapping key+LED runs (#1673)', async () => {
  const device = fakeDevice()
  const r = await createHwUiRenderer(device, { format: 'bgra8unorm' })
  r.setTheme(HARDWARE_PRESETS['atomic-jade'].build)
  const list = []
  for (let i = 0; i < 6; i++) {
    const y = 100 + i * 80
    list.push({ kind: 'keycap', x: 100, y, w: 200, h: 48 })
    list.push({ kind: 'grooveLed', x: 112, y: y + 10, w: 5, h: 28, led: i === 0 ? 1 : 0 })
  }
  r.setPrimitives(list)
  const enc = fakeEncoder()
  r.encode(enc, scene, target, [1920, 1080], { ...frame, retained: true })
  const bake = enc.passes.find(p => p.label === 'hw-ui-bake')
  const partDraws = bake.ops.filter(o => o[0] === 'draw').slice(1) // skip occlude draw
  assert.deepEqual(partDraws, [
    ['draw', 4, 6, 0, 0],
    ['draw', 4, 6, 0, 6],
  ], 'six alternating keycap+grooveLed pairs batch into 2 instanced draws in valid painter order')
  r.destroy()
})

console.log(failures.length ? `hw-ui-gpu: ${failures.length} of ${checks} failed: ${failures.join('; ')}` : `hw-ui-gpu: ${checks} checks passed${nagaPath ? '' : ' (naga skipped)'}`)
process.exit(failures.length ? 1 : 0)
