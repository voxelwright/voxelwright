// Offline CPU unit tests for dev/Studio WGSL/TS shader hot-swap (#2883, Wave B1).
// Run via: node engine/perf/shader-hotswap.test.ts --unit  OR  node --test engine/perf/shader-hotswap.test.ts
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { createServer, get as httpGet } from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  classifyShaderFile,
  formatShaderSseEvent,
  normalizeShaderRelPath,
  parseShaderSseEvent,
  type ShaderHotswapEvent,
} from '../page/shader-hotswap-classify.ts'
import {
  applyAtomicPipelineSwap,
  cacheBustedModuleUrl,
  connectDevShaderEvents,
  createShaderHotswapClient,
  formatDiagnosticsSummary,
  hotSwapMarchState,
  mergeHotswapEvents,
  validateWgslModule,
  withValidationScope,
  type EventSourceLike,
  type MarchShaderBuildContext,
} from '../page/shader-hotswap.ts'
import { MarchState } from '../page/march/state.ts'
import { PipelineVariants } from '../page/march/variants.ts'
import {
  bustRelativeImports,
  createShaderHotswapHub,
  isValidHotswapToken,
} from '../serve/shader-hotswap.ts'

test('classifyShaderFile maps every engine shader directory and file to the right GPU pass families and rejects non-shaders', () => {
  const expectFamily = (path: string, expectedFamilies: readonly string[], expectedModules?: readonly string[]) => {
    const info = classifyShaderFile(path)
    assert.ok(info, `expected shader classification for ${path}`)
    assert.deepEqual(info.families, expectedFamilies, `families mismatch for ${path}`)
    if (expectedModules) assert.deepEqual(info.entryModules, expectedModules, `entryModules mismatch for ${path}`)
  }

  // march-shade family
  expectFamily('engine/page/march-shade/lit-primary.ts', ['march-shade'], ['/page/march-shade.ts'])
  expectFamily('engine/page/march-shade/finish.ts', ['march-shade'], ['/page/march-shade.ts'])
  expectFamily('page/march-shade.ts', ['march-shade'], ['/page/march-shade.ts'])
  expectFamily('page/march-shade-wgsl.ts', ['march-shade'], ['/page/march-shade.ts'])
  expectFamily('page/asphalt-look.ts', ['march-shade'], ['/page/march-shade.ts'])
  expectFamily('page/material/surface-class.ts', ['march-shade'], ['/page/march-shade.ts'])
  expectFamily('page/water.ts', ['march-shade'], ['/page/march-shade.ts'])
  expectFamily('page/march/materials.ts', ['march-shade'], ['/page/march-shade.ts'])

  // march-vis family
  expectFamily('engine/page/march-trace/vis.ts', ['march-vis'], ['/page/march-trace.ts'])
  expectFamily('engine/page/march-trace/core.ts', ['march-vis'], ['/page/march-trace.ts'])
  expectFamily('engine/page/march-trace/gbuffer.ts', ['march-vis'], ['/page/march-trace.ts'])
  expectFamily('engine/page/wall-surface.ts', ['march-vis'], ['/page/march-trace.ts'])
  expectFamily('engine/page/road-surface.ts', ['march-vis'], ['/page/march-trace.ts'])

  // march-refl family
  expectFamily('engine/page/march-trace/refl.ts', ['march-refl'], ['/page/march-trace.ts'])
  expectFamily('engine/page/env-probe.ts', ['march-refl'], ['/page/march-trace.ts'])

  // Shared march modules affect vis + shade + refl
  expectFamily('engine/page/march-trace.ts', ['march-vis', 'march-shade', 'march-refl'], ['/page/march-trace.ts', '/page/march-shade.ts'])
  expectFamily('engine/page/march-trace/common.ts', ['march-vis', 'march-shade', 'march-refl'], ['/page/march-trace.ts', '/page/march-shade.ts'])
  expectFamily('engine/page/march/wgsl-lib.ts', ['march-vis', 'march-shade', 'march-refl'], ['/page/march-trace.ts', '/page/march-shade.ts'])
  expectFamily('engine/page/march/pipelines.ts', ['march-vis', 'march-shade', 'march-refl'], ['/page/march-trace.ts', '/page/march-shade.ts'])
  expectFamily('engine/page/march.ts', ['march-vis', 'march-shade', 'march-refl'], ['/page/march-trace.ts', '/page/march-shade.ts'])

  // Secondary passes
  expectFamily('engine/page/puffs.ts', ['puffs'], ['/page/puffs.ts'])
  expectFamily('engine/page/smoke-grid.ts', ['puffs'], ['/page/puffs.ts'])
  expectFamily('engine/page/billows.ts', ['puffs'], ['/page/puffs.ts'])
  expectFamily('engine/page/taa.ts', ['taa'], ['/page/taa.ts'])
  expectFamily('engine/page/taa-config.ts', ['taa'], ['/page/taa.ts'])
  expectFamily('engine/page/far.ts', ['far'], ['/page/far.ts'])
  expectFamily('engine/page/far-faces.ts', ['far'], ['/page/far.ts'])
  expectFamily('engine/page/gi.ts', ['gi'], ['/page/gi.ts'])
  expectFamily('engine/page/gi-world.ts', ['gi'], ['/page/gi.ts'])
  expectFamily('engine/page/gi/cascade.ts', ['gi'], ['/page/gi.ts'])
  expectFamily('engine/page/gtao.ts', ['gtao'], ['/page/gtao.ts'])
  expectFamily('engine/page/froxel-fog.ts', ['froxel-fog'], ['/page/froxel-fog.ts'])
  expectFamily('engine/page/glow.ts', ['glow'], ['/page/glow.ts'])
  expectFamily('engine/page/glow/tonemap.ts', ['glow'], ['/page/glow.ts'])

  // .vxshader files + Windows / absolute path normalization
  const vx = classifyShaderFile('/home/dev/repo/engine/shader/surface/detail.vxshader')
  assert.deepEqual(vx, {
    relPath: 'shader/surface/detail.vxshader',
    families: ['vxshader'],
    entryModules: [],
    kind: 'vxshader',
  })
  assert.equal(normalizeShaderRelPath('C:\\work\\engine\\page\\march-shade\\finish.ts'), 'page/march-shade/finish.ts')
  expectFamily('C:\\work\\engine\\page\\march-shade\\finish.ts', ['march-shade'])

  // Non-shader files, tests, declarations, and path traversal return null
  for (const ignored of [
    '',
    'engine/page/hud.ts',
    'engine/page/phone.ts',
    'engine/page/march-shade.test.ts',
    'engine/page/test/march-shade.ts',
    'engine/page/core-abi.d.ts',
    'README.md',
    '../outside/page/taa.ts',
  ]) {
    assert.equal(classifyShaderFile(ignored), null, `expected null for ${ignored}`)
  }
})

test('debounce coalesces multi-file shader saves into one structured SSE event and bustRelativeImports rewrites relative TS imports', async () => {
  const received: ShaderHotswapEvent[] = []
  const hub = createShaderHotswapHub({
    rootDir: '/tmp/vw-nonexistent-shader-watch-dir',
    debounceMs: 25,
    onEvent: (ev) => received.push(ev),
  })
  try {
    // Non-shader files are ignored and schedule nothing
    assert.equal(hub.recordFileChange('page/hud.ts', 1000), null)
    assert.equal(hub.flush(), null)
    assert.equal(received.length, 0)

    // Burst of edits across march-shade + taa coalesces into one sorted event after debounce
    assert.ok(hub.recordFileChange('page/march-shade/lit-primary.ts', 1700000001000))
    assert.ok(hub.recordFileChange('page/march-shade/finish.ts', 1700000002000))
    assert.ok(hub.recordFileChange('page/taa.ts', 1700000003000))
    assert.equal(received.length, 0, 'event should wait for debounce window')

    await new Promise((r) => setTimeout(r, 60))
    assert.equal(received.length, 1)
    const ev = received[0]
    assert.equal(ev.type, 'shader-swap')
    assert.equal(ev.version, 1)
    assert.equal(ev.token, '1-1700000003000')
    assert.deepEqual(ev.files, ['page/march-shade/finish.ts', 'page/march-shade/lit-primary.ts', 'page/taa.ts'])
    assert.deepEqual(ev.families, ['march-shade', 'taa'])
    assert.deepEqual(ev.entryModules, ['/page/march-shade.ts', '/page/taa.ts'])
    assert.deepEqual(ev.kinds, ['wgsl-ts'])

    // SSE wire round-trip + malformed payload rejection
    const wire = formatShaderSseEvent(ev)
    assert.match(wire, /^event: shader-swap\ndata: \{.*\}\n\n$/)
    const dataLine = wire.split('\n')[1].slice('data: '.length)
    assert.deepEqual(parseShaderSseEvent(dataLine), ev)
    assert.equal(parseShaderSseEvent('not json'), null)
    assert.equal(parseShaderSseEvent(JSON.stringify({ ...ev, families: ['unknown-family'] })), null)
    assert.equal(parseShaderSseEvent(JSON.stringify({ ...ev, files: [] })), null)

    // Live loopback HTTP SSE stream + status endpoint smoke test
    const server = createServer((req, res) => {
      if (req.url === '/__dev/shader-events') hub.handleEvents(req, res)
      else if (req.url === '/__dev/shader-status') hub.handleStatus(res)
      else { res.writeHead(404); res.end() }
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const sseText = await new Promise<string>((resolveSse, rejectSse) => {
        const req = httpGet(`${baseUrl}/__dev/shader-events`, (res) => {
          assert.equal(res.statusCode, 200)
          assert.match(String(res.headers['content-type']), /text\/event-stream/)
          let buf = ''
          res.on('data', (chunk) => {
            buf += String(chunk)
            if (buf.includes('event: ready') && !buf.includes('event: shader-swap')) {
              hub.recordFileChange('page/gtao.ts', 1700000005000)
              hub.flush()
            }
            if (buf.includes('event: shader-swap')) {
              req.destroy()
              resolveSse(buf)
            }
          })
        })
        req.on('error', rejectSse)
      })
      assert.match(sseText, /event: ready/)
      assert.match(sseText, /event: shader-swap/)
      assert.match(sseText, /"gtao"/)

      const statusText = await new Promise<string>((resolveStatus, rejectStatus) => {
        httpGet(`${baseUrl}/__dev/shader-status`, (res) => {
          let buf = ''
          res.on('data', (c) => { buf += String(c) })
          res.on('end', () => resolveStatus(buf))
        }).on('error', rejectStatus)
      })
      const status = JSON.parse(statusText)
      assert.equal(status.active, true)
      assert.equal(status.version, 2)
    } finally {
      hub.close()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  } finally {
    hub.close()
  }

  // bustRelativeImports + token validation + Suggestion 9 comment/string/template safety
  assert.equal(isValidHotswapToken('1-1700000003000'), true)
  assert.equal(isValidHotswapToken('bad token!'), false)
  assert.equal(isValidHotswapToken(''), false)
  const src = [
    `import { a } from './march-shade/finish.ts'`,
    `export { b } from "../march/wgsl-lib.ts"`,
    `import './side-effect.ts'`,
    `const x = import('./sub.ts')`,
    `import 'external'`,
    `// import { nope } from './in-line-comment.ts'`,
    `/* export { nope } from './in-block-comment.ts' */`,
    `const str1 = "import { nope } from './in-double-string.ts'"`,
    `const str2 = 'export { nope } from "./in-single-string.ts"'`,
    "const tpl = `// from './in-template.ts' and ${import('./inside-template-expr.ts')}`",
  ].join('\n')
  const busted = bustRelativeImports(src, '7-42')
  assert.match(busted, /from '\.\/march-shade\/finish\.ts\?hotswap=7-42'/)
  assert.match(busted, /from "\.\.\/march\/wgsl-lib\.ts\?hotswap=7-42"/)
  assert.match(busted, /import '\.\/side-effect\.ts\?hotswap=7-42'/)
  assert.match(busted, /import\('\.\/sub\.ts\?hotswap=7-42'\)/)
  assert.match(busted, /import\('\.\/inside-template-expr\.ts\?hotswap=7-42'\)/)
  assert.match(busted, /import 'external'/)
  assert.equal(busted.includes('in-line-comment.ts?hotswap'), false, 'line comment must not be rewritten')
  assert.equal(busted.includes('in-block-comment.ts?hotswap'), false, 'block comment must not be rewritten')
  assert.equal(busted.includes('in-double-string.ts?hotswap'), false, 'double-quoted string must not be rewritten')
  assert.equal(busted.includes('in-single-string.ts?hotswap'), false, 'single-quoted string must not be rewritten')
  assert.equal(busted.includes('in-template.ts?hotswap'), false, 'template text must not be rewritten')
  assert.equal(bustRelativeImports(src, 'bad token!'), src)
  assert.equal(cacheBustedModuleUrl('/page/march-shade.ts', '3-99'), '/page/march-shade.ts?hotswap=3-99')
})

test('validateWgslModule and applyAtomicPipelineSwap swap valid WGSL atomically and roll back cleanly on compile or build errors', async () => {
  interface FakePipeline {
    readonly id: string
    readonly code: string
  }

  const makeFakeDevice = (opts: {
    readonly compileMessages?: readonly { readonly type: 'error' | 'warning' | 'info'; readonly message: string; readonly lineNum: number; readonly linePos: number }[]
    readonly validationErrors?: ({ readonly message: string } | null)[]
  } = {}) => {
    const scopeQueue = [...(opts.validationErrors ?? [])]
    const scopes: string[] = []
    return {
      scopes,
      pushErrorScope(filter: GPUErrorFilter): void {
        scopes.push(filter)
      },
      async popErrorScope(): Promise<{ readonly message: string } | null> {
        scopes.pop()
        return scopeQueue.shift() ?? null
      },
      createShaderModule(desc: { readonly label?: string; readonly code: string }) {
        return {
          label: desc.label ?? '',
          __code: desc.code,
          async getCompilationInfo() {
            return {
              messages: (opts.compileMessages ?? []).map((m) => ({
                type: m.type,
                message: m.message,
                lineNum: m.lineNum,
                linePos: m.linePos,
              })),
            }
          },
        }
      },
    }
  }

  const livePipeline: FakePipeline = { id: 'live-v1', code: 'fn old() {}' }

  // 1. Valid WGSL compiles and swaps atomically
  const okDevice = makeFakeDevice({
    compileMessages: [{ type: 'warning', message: 'unused var', lineNum: 3, linePos: 5 }],
  })
  const okSwap = await applyAtomicPipelineSwap({
    device: okDevice,
    label: 'march-shade',
    code: 'fn good() {}',
    current: livePipeline,
    build: async () => ({ id: 'live-v2', code: 'fn good() {}' }),
  })
  assert.equal(okSwap.ok, true)
  assert.equal(okSwap.rolledBack, false)
  assert.equal(okSwap.active.id, 'live-v2')
  assert.equal(okSwap.diagnostics.length, 1)
  assert.equal(okSwap.diagnostics[0].type, 'warning')
  assert.equal(okDevice.scopes.length, 0)

  // 2. WGSL compile error rolls back without calling build() and preserves livePipeline
  let buildCalled = false
  const badWgslDevice = makeFakeDevice({
    compileMessages: [{ type: 'error', message: 'expected semicolon', lineNum: 42, linePos: 11 }],
  })
  const badWgslRes = await applyAtomicPipelineSwap({
    device: badWgslDevice,
    label: 'march-shade',
    code: 'fn broken(',
    current: livePipeline,
    build: async () => {
      buildCalled = true
      return { id: 'should-never-exist', code: '' }
    },
  })
  assert.equal(buildCalled, false, 'pipeline factory must not run when WGSL fails compilation')
  assert.equal(badWgslRes.ok, false)
  assert.equal(badWgslRes.rolledBack, true)
  assert.equal(badWgslRes.active, livePipeline, 'previous live pipeline must stay active on compile error')
  assert.equal(badWgslRes.diagnostics[0].lineNum, 42)
  assert.equal(badWgslRes.diagnostics[0].linePos, 11)
  assert.match(formatDiagnosticsSummary(badWgslRes.diagnostics), /\[march-shade\] 42:11 expected semicolon/)
  assert.equal(badWgslDevice.scopes.length, 0)

  // 3. Pipeline factory validation scope failure rolls back and preserves livePipeline
  const badLayoutDevice = makeFakeDevice({
    validationErrors: [null, { message: 'BindGroupLayout mismatch at binding 3' }],
  })
  const badLayoutRes = await applyAtomicPipelineSwap({
    device: badLayoutDevice,
    label: 'march-vis',
    code: 'fn valid_wgsl_bad_layout() {}',
    current: livePipeline,
    build: async () => ({ id: 'bad-layout', code: 'fn valid_wgsl_bad_layout() {}' }),
  })
  assert.equal(badLayoutRes.ok, false)
  assert.equal(badLayoutRes.rolledBack, true)
  assert.equal(badLayoutRes.active, livePipeline)
  assert.match(badLayoutRes.diagnostics[0].message, /BindGroupLayout mismatch/)
  assert.equal(badLayoutDevice.scopes.length, 0)

  // 4. Pipeline factory throw rolls back cleanly
  const throwingDevice = makeFakeDevice()
  const throwRes = await applyAtomicPipelineSwap({
    device: throwingDevice,
    label: 'taa',
    code: 'fn ok() {}',
    current: livePipeline,
    build: async () => { throw new Error('pipeline cache failure') },
  })
  assert.equal(throwRes.ok, false)
  assert.equal(throwRes.rolledBack, true)
  assert.equal(throwRes.active, livePipeline)
  assert.match(throwRes.diagnostics[0].message, /pipeline cache failure/)

  // 5. Direct validateWgslModule check
  const valFail = await validateWgslModule(makeFakeDevice({ validationErrors: [{ message: 'device validation error' }] }), 'puffs', 'bad')
  assert.equal(valFail.ok, false)
  if (!valFail.ok) assert.match(valFail.diagnostics[0].message, /device validation error/)
})

test('createShaderHotswapClient and connectDevShaderEvents re-import cache-busted modules, swap atomically, and surface rollback errors', async () => {
  const importedUrls: string[] = []
  const notices: string[] = []
  const loggedErrors: string[] = []
  let activeShadeWgsl = '// initial shade'

  const stubCtx: MarchShaderBuildContext = {
    world: { stride: 1024, levels: [{ grid: [16, 8, 16] }], options: { grid: [16, 8, 16] } },
    shadeDeps: {
      GLOBALS: '', SCREEN: '', LIGHT: '', GLASS: '', PAINT: '', AIR: '', NOISE: '',
      NIGHT_WALL: '', LANDMARK_LIGHT: '', LEAF_NIGHT: '', FOG: '', sunlitText: () => '',
      PANE_LIGHT: 0, LIT_LETTERS: 0, EDITS: 0, TRIES: 16, THROUGH: '',
      SUN_AROUND: 0, SUN_SIDE: 0, SUN_TILE: 0, WATER_CAUSTICS_WGSL: '', WATER_CAUSTICS_BINDING: '',
    },
    traceDeps: { GLOBALS: '', HANDOVER: '', EDITED: () => '', GLASS: '', LIT_LETTERS: 0, EDITS: 0, TRIES: 16, THROUGH: '', PANES: 2 },
    reflDeps: { GLOBALS: '', LIGHT: '', GLASS: '', AIR: '', NOISE: '', LANDMARK_LIGHT: '', sunlitText: () => '', PANE_LIGHT: 0, LIT_LETTERS: 0, EDITS: 0, TRIES: 16 },
    canF16: true,
    canGroundTrails: true,
    behind: false,
  }

  let failNextCompile = false
  const client = createShaderHotswapClient({
    march: {
      shaderBuildContext: () => stubCtx,
      async hotSwapShaders(sources) {
        if (failNextCompile) {
          return {
            ok: false,
            rolledBack: true,
            swapped: [],
            diagnostics: [{ type: 'error', message: 'undeclared identifier foo', lineNum: 19, linePos: 4, label: 'march-shade' }],
            ms: 2,
          }
        }
        if (sources.shade) activeShadeWgsl = sources.shade
        return { ok: true, rolledBack: false, swapped: ['shade'], diagnostics: [], ms: 4 }
      },
    },
    async importModule(url) {
      importedUrls.push(url)
      return { shadeCode: () => `// rebuilt from ${url}` }
    },
    onNotice: (text) => notices.push(text),
    logError: (msg) => loggedErrors.push(msg),
  })

  // Connect via fake EventSource and dispatch a valid event
  const listeners = new Map<string, (ev: { readonly data?: unknown }) => void>()
  let closed = false
  const fakeEs: EventSourceLike = {
    addEventListener(type, fn) { listeners.set(type, fn) },
    close() { closed = true },
  }
  const conn = connectDevShaderEvents({ client, createEventSource: () => fakeEs })
  const onSwap = listeners.get('shader-swap')
  assert.ok(onSwap)

  const ev1: ShaderHotswapEvent = {
    type: 'shader-swap',
    version: 1,
    token: '1-100',
    ts: 100,
    files: ['page/march-shade/finish.ts'],
    families: ['march-shade'],
    entryModules: ['/page/march-shade.ts'],
    kinds: ['wgsl-ts'],
  }
  const r1 = await client.handleEvent(ev1)
  assert.equal(r1.ok, true)
  assert.equal(r1.rolledBack, false)
  assert.deepEqual(r1.swapped, ['march-shade'])
  assert.ok(importedUrls.includes('/page/march-shade.ts?hotswap=1-100'))
  assert.ok(importedUrls.includes('/page/march/wgsl-lib.ts?hotswap=1-100'))
  assert.equal(activeShadeWgsl, '// rebuilt from /page/march-shade.ts?hotswap=1-100')
  assert.match(notices[0], /Shader hot-swapped: march-shade/)

  // Failed compile leaves previous activeShadeWgsl untouched and logs + displays rollback notice
  failNextCompile = true
  const ev2: ShaderHotswapEvent = { ...ev1, version: 2, token: '2-200', ts: 200 }
  const r2 = await client.handleEvent(ev2)
  assert.equal(r2.ok, false)
  assert.equal(r2.rolledBack, true)
  assert.equal(activeShadeWgsl, '// rebuilt from /page/march-shade.ts?hotswap=1-100', 'previous live shader stays active')
  assert.match(loggedErrors[0], /\[march-shade\] 19:4 undeclared identifier foo/)
  assert.match(notices[1], /rolled back/)

  // EventSource listener triggers handleEvent cleanly and close() disconnects
  failNextCompile = false
  onSwap({ data: JSON.stringify({ ...ev1, version: 3, token: '3-300', ts: 300 }) })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(activeShadeWgsl, '// rebuilt from /page/march-shade.ts?hotswap=3-300')
  conn.close()
  assert.equal(closed, true)
})

test('Blockers 4, 5, 6, 7 & Suggestion 8: bind-group rollback atomicity, balanced serial scopes, fresh deps, unsupported family errors, prod isolation, and pending merge', async () => {
  // 1. Blocker 7: production march.ts / lifecycle.ts / types.ts must NOT statically import shader-hotswap
  for (const rel of ['../page/march.ts', '../page/march/lifecycle.ts', '../page/march/types.ts']) {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
    assert.equal(src.includes('shader-hotswap'), false, `production file ${rel} must not statically import shader-hotswap`)
  }

  // 2. Blocker 5: withValidationScope guarantees exact pushes === pops even when work throws AND popErrorScope rejects
  let pushes = 0
  let pops = 0
  const rejectingScopeDevice = {
    pushErrorScope() { pushes++ },
    async popErrorScope() { pops++; throw new Error('device lost on pop') },
  }
  const scopedFail = await withValidationScope(rejectingScopeDevice, 'test', async () => {
    throw new Error('work failed')
  })
  assert.equal(scopedFail.ok, false)
  assert.equal(pushes, 1)
  assert.equal(pops, 1, 'popErrorScope must be called exactly once even when it rejects')
  assert.match(scopedFail.workError?.message ?? '', /work failed/)
  assert.match(scopedFail.scopeError?.message ?? '', /device lost on pop/)

  // 3. Blocker 4 + 5: hotSwapMarchState builds pipelines & bind groups BEFORE mutating state,
  //    serializes device error scopes (depth <= 1), and rolls back cleanly when createBindGroup() throws!
  const st = new MarchState()
  const originalVisMod = { label: 'orig-vis-mod' }
  const originalVisPipe = { label: 'orig-vis-pipe' }
  const originalVisBind0 = { label: 'orig-vis-bg0' }
  const originalWindView = { label: 'orig-wind-view' }
  let activeScopeDepth = 0
  let maxScopeDepth = 0
  let devicePushes = 0
  let devicePops = 0
  let throwOnBindGroup = true

  const fakeDevice = {
    pushErrorScope() {
      devicePushes++
      activeScopeDepth++
      if (activeScopeDepth > maxScopeDepth) maxScopeDepth = activeScopeDepth
    },
    async popErrorScope() {
      devicePops++
      activeScopeDepth--
      return null
    },
    createShaderModule(desc: { readonly label?: string; readonly code: string }) {
      return {
        label: desc.label ?? '',
        code: desc.code,
        async getCompilationInfo() {
          await new Promise((r) => setTimeout(r, 2))
          return { messages: [] }
        },
      }
    },
    async createComputePipelineAsync(desc: { readonly label?: string }) {
      return { label: desc.label ?? '' }
    },
    createBindGroup() {
      if (throwOnBindGroup) throw new Error('synthetic createBindGroup failure')
      return { label: 'new-vis-bg0' }
    },
  }
  const visVariants = new PipelineVariants<{ readonly label: string }>()
  visVariants.set('0', originalVisPipe)
  const visBind0Cache = new Map<unknown, unknown>([[originalWindView, originalVisBind0]])
  Object.assign(st, {
    device: fakeDevice,
    marchDestroyed: false,
    hasCompute: true,
    behind: false,
    splitReflOn: false,
    sparseVisOn: false,
    gtaoWanted: false,
    gtaoPass: null,
    reshadeGen: 7,
    visModNow: originalVisMod,
    reflModNow: null,
    reflClassifyPipe: null,
    visLayout: {},
    visLayout0: {},
    visExtraConstants: {},
    visBind0: originalVisBind0,
    visBind0Cache,
    windFallbackView: originalWindView,
    windFallbackUniform: {},
    windFallbackSamp: {},
    extWindField: null,
    globals: {},
    looks: {},
    roadBuffer: {},
    world: { poolBuffer: {}, topBuffer: {} },
    visPipelines: visVariants,
    sparsePipelines: new PipelineVariants(),
  })

  const rollbackOutcome = await hotSwapMarchState(st, { vis: '@compute @workgroup_size(8,8) fn cs_vis() {}' })
  assert.equal(rollbackOutcome.ok, false)
  assert.equal(rollbackOutcome.rolledBack, true)
  assert.match(rollbackOutcome.diagnostics[0]?.message ?? '', /synthetic createBindGroup failure/)
  assert.equal(devicePushes, devicePops, 'error scope pushes must equal pops')
  assert.equal(maxScopeDepth, 1, 'error scopes must never overlap concurrently')
  // Active state MUST be 100% untouched after createBindGroup() throw!
  assert.equal(st.visModNow, originalVisMod)
  assert.equal(visVariants.get('0'), originalVisPipe)
  assert.equal(st.visBind0, originalVisBind0)
  assert.equal(visBind0Cache.get(originalWindView), originalVisBind0)
  assert.equal(st.reshadeGen, 7)

  // Now allow createBindGroup to succeed -> state commits atomically
  throwOnBindGroup = false
  const okOutcome = await hotSwapMarchState(st, { vis: '@compute @workgroup_size(8,8) fn cs_vis() {}' })
  assert.equal(okOutcome.ok, true)
  assert.equal(okOutcome.rolledBack, false)
  assert.deepEqual(okOutcome.swapped, ['vis'])
  assert.notEqual(st.visModNow, originalVisMod)
  assert.notEqual(st.visBind0, originalVisBind0)
  assert.equal(st.reshadeGen, 8)
  assert.equal(devicePushes, devicePops)
  assert.equal(maxScopeDepth, 1)

  // 4. Blocker 6: fresh WGSL dependency modules (materials.ts / wgsl-lib.ts) are rebuilt on hot-swap,
  //    AND unsupported families (e.g. taa without a swapper) return ok: false, skipped: true (never silent ok: true)!
  const stubCtx: MarchShaderBuildContext = {
    world: { stride: 1024, levels: [{ grid: [16, 8, 16] }], options: { grid: [16, 8, 16] } },
    shadeDeps: {
      GLOBALS: 'OLD_GLOBALS', SCREEN: '', LIGHT: '', GLASS: '', PAINT: 'OLD_PAINT', AIR: '', NOISE: '',
      NIGHT_WALL: '', LANDMARK_LIGHT: '', LEAF_NIGHT: '', FOG: '', sunlitText: () => '',
      PANE_LIGHT: 0, LIT_LETTERS: 0, EDITS: 0, TRIES: 16, THROUGH: '',
      SUN_AROUND: 0, SUN_SIDE: 0, SUN_TILE: 0, WATER_CAUSTICS_WGSL: '', WATER_CAUSTICS_BINDING: '',
    },
    traceDeps: { GLOBALS: 'OLD_GLOBALS', HANDOVER: '', EDITED: () => '', GLASS: '', LIT_LETTERS: 0, EDITS: 0, TRIES: 16, THROUGH: '', PANES: 2 },
    reflDeps: { GLOBALS: 'OLD_GLOBALS', LIGHT: '', GLASS: '', AIR: '', NOISE: '', LANDMARK_LIGHT: '', sunlitText: () => '', PANE_LIGHT: 0, LIT_LETTERS: 0, EDITS: 0, TRIES: 16 },
    canF16: true,
    canGroundTrails: true,
    behind: false,
  }
  const seenSources: { shade?: string; vis?: string; refl?: string }[] = []
  const makeGate = () => {
    let resolve = () => {}
    const promise = new Promise<void>((r) => { resolve = r })
    return { promise, resolve }
  }
  const firstEntered = makeGate()
  const firstGate = makeGate()
  const client = createShaderHotswapClient({
    march: {
      shaderBuildContext: () => stubCtx,
      async hotSwapShaders(sources) {
        seenSources.push(sources)
        if (seenSources.length === 1) {
          firstEntered.resolve()
          await firstGate.promise
        }
        const swapped: ('shade' | 'vis' | 'refl')[] = []
        if (sources.shade) swapped.push('shade')
        if (sources.vis) swapped.push('vis')
        if (sources.refl) swapped.push('refl')
        return { ok: true, rolledBack: false, swapped, diagnostics: [], ms: 1 }
      },
    },
    async importModule(url) {
      if (url.startsWith('/page/march/materials.ts')) return { PAINT: 'FRESH_PAINT_', AUTOTILE: 'V2' }
      if (url.startsWith('/page/march/wgsl-lib.ts')) return { GLOBALS: 'FRESH_GLOBALS' }
      if (url.startsWith('/page/march-shade.ts')) {
        return {
          shadeCode: (_w: unknown, deps: { readonly PAINT: string; readonly GLOBALS: string }) =>
            `// shade:${deps.GLOBALS}:${deps.PAINT}`,
        }
      }
      if (url.startsWith('/page/march-trace.ts')) {
        return {
          visCode: (_w: unknown, deps: { readonly GLOBALS: string }) => `// vis:${deps.GLOBALS}`,
          reflCode: (_w: unknown, deps: { readonly GLOBALS: string }) => `// refl:${deps.GLOBALS}`,
        }
      }
      return {}
    },
  })

  // Unsupported family (`taa` with no registered swapper) must NOT return ok: true, swapped: []
  const taaRes = await client.handleEvent({
    type: 'shader-swap',
    version: 1,
    token: '1-10',
    ts: 10,
    files: ['page/taa.ts'],
    families: ['taa'],
    entryModules: ['/page/taa.ts'],
    kinds: ['wgsl-ts'],
  })
  assert.equal(taaRes.ok, false)
  assert.equal(taaRes.skipped, true)
  assert.deepEqual(taaRes.swapped, [])
  assert.deepEqual(taaRes.unsupportedFamilies, ['taa'])
  assert.match(taaRes.diagnostics[0]?.message ?? '', /No live hot-swap handler registered for family "taa"/)

  // 5. Suggestion 8: concurrent pending edits (shade in-flight, then vis + refl queued) merge without dropping vis!
  const pShade = client.handleEvent({
    type: 'shader-swap',
    version: 2,
    token: '2-20',
    ts: 20,
    files: ['page/march/materials.ts'],
    families: ['march-shade'],
    entryModules: ['/page/march-shade.ts'],
    kinds: ['wgsl-ts'],
  })
  // Wait until pShade enters hotSwapShaders
  await firstEntered.promise
  const pVis = client.handleEvent({
    type: 'shader-swap',
    version: 3,
    token: '3-30',
    ts: 30,
    files: ['page/march-trace/vis.ts'],
    families: ['march-vis'],
    entryModules: ['/page/march-trace.ts'],
    kinds: ['wgsl-ts'],
  })
  const pRefl = client.handleEvent({
    type: 'shader-swap',
    version: 4,
    token: '4-40',
    ts: 40,
    files: ['page/march-trace/refl.ts'],
    families: ['march-refl'],
    entryModules: ['/page/march-trace.ts'],
    kinds: ['wgsl-ts'],
  })
  firstGate.resolve()
  const [rShade, rVis, rRefl] = await Promise.all([pShade, pVis, pRefl])
  assert.equal(rShade.ok, true)
  // First swap picked up FRESH_GLOBALS and FRESH_PAINT_V2 from fresh dependency imports (Blocker 6)!
  assert.equal(seenSources[0].shade, '// shade:FRESH_GLOBALS:FRESH_PAINT_V2')
  // Second swap merged BOTH march-vis AND march-refl under the latest token (Suggestion 8)!
  assert.equal(seenSources.length, 2)
  assert.equal(seenSources[1].vis, '// vis:FRESH_GLOBALS')
  assert.equal(seenSources[1].refl, '// refl:FRESH_GLOBALS')
  assert.deepEqual(rVis.swapped, ['march-vis', 'march-refl'])
  assert.deepEqual(rRefl.swapped, ['march-vis', 'march-refl'])
  assert.equal(rRefl.version, 4)

  // Direct mergeHotswapEvents check
  const merged = mergeHotswapEvents(
    { type: 'shader-swap', version: 3, token: '3-30', ts: 30, files: ['b.ts'], families: ['march-vis'], entryModules: ['/page/march-trace.ts'], kinds: ['wgsl-ts'] },
    { type: 'shader-swap', version: 4, token: '4-40', ts: 40, files: ['a.ts'], families: ['march-refl'], entryModules: ['/page/march-trace.ts'], kinds: ['wgsl-ts'] },
  )
  assert.deepEqual(merged.files, ['a.ts', 'b.ts'])
  assert.deepEqual(merged.families, ['march-refl', 'march-vis'])
  assert.equal(merged.token, '4-40')

  // 6. Round-2 Blocker 2: failed dependency import (e.g. SyntaxError on edited water.ts) must roll back
  //    with ok: false, rolledBack: true and error diagnostics instead of silently reusing stale WGSL!
  let swapCalledOnBrokenDep = false
  const brokenDepNotices: string[] = []
  const brokenDepClient = createShaderHotswapClient({
    march: {
      shaderBuildContext: () => stubCtx,
      async hotSwapShaders() {
        swapCalledOnBrokenDep = true
        return { ok: true, rolledBack: false, swapped: ['shade'], diagnostics: [], ms: 1 }
      },
    },
    async importModule(url) {
      if (url.startsWith('/page/water.ts')) throw new SyntaxError('Unexpected token in water.ts')
      if (url.startsWith('/page/march-shade.ts')) {
        return { shadeCode: () => '// should never be compiled when water.ts fails' }
      }
      return {}
    },
    onNotice: (text) => brokenDepNotices.push(text),
    logError: () => {},
  })
  const brokenDepRes = await brokenDepClient.handleEvent({
    type: 'shader-swap',
    version: 5,
    token: '5-50',
    ts: 50,
    files: ['page/water.ts'],
    families: ['march-shade'],
    entryModules: ['/page/march-shade.ts'],
    kinds: ['wgsl-ts'],
  })
  assert.equal(brokenDepRes.ok, false)
  assert.equal(brokenDepRes.rolledBack, true)
  assert.deepEqual(brokenDepRes.swapped, [])
  assert.equal(swapCalledOnBrokenDep, false, 'live pipeline must not be swapped with stale WGSL after dependency SyntaxError')
  assert.equal(brokenDepRes.diagnostics[0]?.type, 'error')
  assert.match(brokenDepRes.diagnostics[0]?.message ?? '', /Unexpected token in water\.ts/)
  assert.match(brokenDepNotices[0] ?? '', /rolled back/)
})
