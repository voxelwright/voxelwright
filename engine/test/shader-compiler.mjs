// Unit and regression tests for Voxelwright's shader language compiler (#1527).
// Pure Node (no GPU required). Run with: node --test engine/test/shader-compiler.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  compileShader,
  shaderBundle,
  toGraph,
  bindTextures,
  emitComputeHarness,
  emitWgsl,
  formatDiagnostic,
  openShaderEditor,
  packInputs,
  packParams,
  unpackOutputs,
} from '../shader/index.ts'
import { loadExampleShader } from '../shader/examples/index.ts'
import { NEGATIVE_CASES, WGSL_VALIDATION_PROBES } from '../shader/examples/regressions.ts'

test('body-coat example compiles deterministically with exact IR, graph, and WGSL', () => {
  const src = loadExampleShader('bodyCoat')
  const a = compileShader(src)
  const b = compileShader(src)

  assert.equal(a.ok, true, a.diagnostics.map((d) => formatDiagnostic(src, d)).join('\n'))
  assert.equal(b.ok, true)
  assert.equal(a.wgsl, b.wgsl, 'repeated compiles must emit byte-identical WGSL')
  assert.deepEqual(a.graph, b.graph, 'graph projection must be deterministic')

  assert.equal(a.ir.name, 'body_coat')
  assert.deepEqual(a.ir.inputs.map((f) => `${f.name}:${f.type}`), [
    'albedo:color',
    'paint_mask:unit',
    'ndotv:unit',
    'metallic:unit',
  ])
  assert.deepEqual(a.ir.outputs.map((f) => `${f.name}:${f.type}:${f.initializedFromInput}`), [
    'albedo:color:true',
  ])
  assert.deepEqual(a.ir.layers.map((l) => l.name), ['paint_tint', 'view_flop'])

  // Verify graph captures layer-to-layer dataflow: in:albedo -> layer:paint_tint -> layer:view_flop -> out:albedo
  const edgeKeys = new Set(a.graph.edges.map((e) => `${e.from}->${e.to}:${e.channel}`))
  assert.ok(edgeKeys.has('in:albedo->layer:paint_tint:albedo'))
  assert.ok(edgeKeys.has('layer:paint_tint->layer:view_flop:albedo'))
  assert.ok(edgeKeys.has('layer:view_flop->out:albedo:albedo'))
  assert.ok(edgeKeys.has('param:flop_color->layer:view_flop:flop_color'))
  assert.ok(!edgeKeys.has('param:flop_color->layer:paint_tint:flop_color'))

  // Single-exit WGSL function (obeys WebKit Metal AGX single-exit rule).
  const fnMatch = a.wgsl.match(/fn body_coat_eval[\s\S]*?\n\}/)
  assert.ok(fnMatch, 'expected body_coat_eval in generated WGSL')
  const returns = fnMatch[0].match(/\breturn\b/g) ?? []
  assert.equal(returns.length, 1, 'generated eval function must be single-exit')

  // Compute harness wraps the compiled WGSL cleanly.
  const harness = emitComputeHarness(a.ir)
  assert.match(harness, /@compute @workgroup_size\(64\)/)
  assert.match(harness, /body_coat_eval\(buf_in\[idx\], u_params\)/)
})

test('wet-surface non-car example compiles using the same generic compiler primitives', () => {
  const src = loadExampleShader('wetSurface')
  const res = compileShader(src)
  assert.equal(res.ok, true, res.diagnostics.map((d) => formatDiagnostic(src, d)).join('\n'))
  assert.equal(res.ir.name, 'wet_surface')
  assert.deepEqual(res.ir.functions.map((f) => f.name), ['wet_coverage', 'grazing_curve'])
  assert.deepEqual(res.ir.outputs.map((o) => o.name), ['albedo', 'roughness'])
  assert.deepEqual(res.ir.layers.map((l) => l.name), ['wet_absorption', 'wet_sheen'])

  // Both layers read wet_mask and marking_mask; only wet_sheen writes roughness.
  assert.deepEqual(res.ir.layers[0].writesOutputs, ['albedo'])
  assert.deepEqual(res.ir.layers[1].writesOutputs, ['albedo', 'roughness'])
})

test('scoped source edits produce minimal, localized WGSL diffs and comment edits are zero-diff', () => {
  const baseSrc = loadExampleShader('bodyCoat')
  const baseRes = compileShader(baseSrc)
  assert.equal(baseRes.ok, true)

  // 1. Comment-only edit: WGSL stays 100% byte-for-byte identical, while IR spans track the new line numbers.
  const commentedSrc = '// Extra review note\n\n' + baseSrc
  const commentedRes = compileShader(commentedSrc)
  assert.equal(commentedRes.ok, true)
  assert.equal(commentedRes.wgsl, baseRes.wgsl, 'comment-only edit must not perturb generated WGSL')
  assert.equal(
    commentedRes.ir.layers[0].span.start.line,
    baseRes.ir.layers[0].span.start.line + 2,
    'IR source spans must reflect updated line numbers',
  )

  // 2. Scoped edit inside view_flop only (cool metallic flop -> warm bronze flop multiplier):
  //    paint_tint block must remain completely unchanged.
  const editedSrc = baseSrc.replace(
    'let grazing_color: color = albedo * flop_color',
    'let grazing_color: color = albedo * (flop_color * color(1.15, 0.95, 0.80))',
  )
  assert.notEqual(editedSrc, baseSrc)
  const editedRes = compileShader(editedSrc)
  assert.equal(editedRes.ok, true)

  const extractBlock = (wgsl, marker, endMarker) => {
    const start = wgsl.indexOf(marker)
    const end = wgsl.indexOf(endMarker, start)
    assert.ok(start >= 0 && end > start, `could not locate ${marker}..${endMarker}`)
    return wgsl.slice(start, end)
  }

  const baseTint = extractBlock(baseRes.wgsl, '// layer paint_tint', '// layer view_flop')
  const editedTint = extractBlock(editedRes.wgsl, '// layer paint_tint', '// layer view_flop')
  assert.equal(editedTint, baseTint, 'editing view_flop must leave paint_tint WGSL identical')

  const baseFlop = extractBlock(baseRes.wgsl, '// layer view_flop', 'return BodyCoatOut')
  const editedFlop = extractBlock(editedRes.wgsl, '// layer view_flop', 'return BodyCoatOut')
  assert.notEqual(editedFlop, baseFlop, 'view_flop WGSL must reflect the scoped edit')

  // Diff count: exactly 1 line changed in the entire generated WGSL.
  const baseLines = baseRes.wgsl.split('\n')
  const editedLines = editedRes.wgsl.split('\n')
  assert.equal(baseLines.length, editedLines.length)
  const changedLines = baseLines.filter((l, i) => l !== editedLines[i])
  assert.equal(changedLines.length, 1, `expected exactly 1 changed WGSL line, got ${changedLines.length}`)
})

test('WGSL struct layout and host pack/unpack agree on alignment, bools, and error checking', () => {
  const src = [
    'shader pack_probe {',
    '  input {',
    '    albedo: color',
    '    mask: unit',
    '    active: bool',
    '    uv: vec2',
    '  }',
    '  param {',
    '    gain: float = 2.0',
    '    tint: color = srgb(1.0, 0.5, 0.0)',
    '    enable_tint: bool = true',
    '  }',
    '  output {',
    '    albedo: color',
    '    active: bool',
    '  }',
    '  layer apply when (enable_tint && active && mask > 0.5) {',
    '    albedo = mix(albedo, tint * gain, mask)',
    '  }',
    '}',
  ].join('\n')

  const res = compileShader(src)
  assert.equal(res.ok, true, res.diagnostics.map((d) => formatDiagnostic(src, d)).join('\n'))

  // Check WGSL std140/storage alignment:
  // Input: albedo(0..12, align 16), mask(12..16), active(16..20), uv(24..32, align 8) -> size 32
  assert.equal(res.ir.inputLayout.byteSize, 32)
  assert.deepEqual(
    res.ir.inputLayout.fields.map((f) => [f.name, f.byteOffset, f.wgslType]),
    [
      ['albedo', 0, 'vec3f'],
      ['mask', 12, 'f32'],
      ['active', 16, 'u32'],
      ['uv', 24, 'vec2f'],
    ],
  )

  // Param: gain(0..4), tint(16..28, align 16), enable_tint(28..32) -> size 32
  assert.equal(res.ir.paramLayout.byteSize, 32)
  const pBuf = packParams(res.ir, { gain: 3.5 })
  const pf = new Float32Array(pBuf)
  const pu = new Uint32Array(pBuf)
  assert.equal(pf[0], 3.5)
  assert.ok(Math.abs(pf[4] - 1.0) < 1e-6)
  // srgb(0.5) in linear is ~0.214041
  assert.ok(Math.abs(pf[5] - 0.214041) < 1e-4)
  assert.equal(pf[6], 0.0)
  assert.equal(pu[7], 1)

  // Pack inputs & unpack outputs round-trip
  const inBuf = packInputs(res.ir, [
    { albedo: [0.25, 0.5, 0.75], mask: 0.8, active: true, uv: [0.1, 0.9] },
  ])
  const inF = new Float32Array(inBuf)
  const inU = new Uint32Array(inBuf)
  assert.equal(inF[0], 0.25)
  assert.equal(inF[3], Math.fround(0.8))
  assert.equal(inU[4], 1)
  assert.ok(Math.abs(inF[6] - 0.1) < 1e-6)
  assert.ok(Math.abs(inF[7] - 0.9) < 1e-6)

  const outRaw = new ArrayBuffer(res.ir.outputLayout.byteSize)
  new Float32Array(outRaw).set([0.4, 0.5, 0.6], 0)
  new Uint32Array(outRaw)[3] = 1
  const unpacked = unpackOutputs(res.ir, outRaw, 1)
  assert.equal(unpacked.length, 1)
  assert.equal(unpacked[0].active, true)
  assert.ok(Math.abs(unpacked[0].albedo[1] - 0.5) < 1e-6)

  // Rejects unknown fields, NaN, out-of-range unit, and declared range violations loudly.
  assert.throws(() => packParams(res.ir, { typo: 1 }), /Unknown param field 'typo'/)
  assert.throws(() => packParams(res.ir, { gain: Number.NaN }), /expects finite number/)

  const bodyRes = compileShader(loadExampleShader('bodyCoat'))
  assert.equal(bodyRes.ok, true)
  assert.throws(() => packParams(bodyRes.ir, { flop_power: -1 }), /outside declared range 0\.25\.\.4/)
  assert.throws(() => packParams(bodyRes.ir, { tint_weight: 1.5 }), /\(unit\) value 1\.5 is outside \[0, 1\]/)
})

test('WGSL reserved words, shadowed builtins, mixed logical ops, and vector equality lower safely', () => {
  for (const probe of WGSL_VALIDATION_PROBES) {
    const res = compileShader(probe.source)
    assert.equal(
      res.ok,
      true,
      `probe '${probe.id}' failed:\n${res.diagnostics.map((d) => formatDiagnostic(probe.source, d, probe.id)).join('\n')}`,
    )
    assert.ok(res.wgsl.length > 0)
  }

  // Verify exact WGSL grammar invariants for the classic pitfalls:
  const mixed = compileShader(WGSL_VALIDATION_PROBES.find((p) => p.id === 'mixed-logical-and-or').source)
  assert.equal(mixed.ok, true)
  assert.match(mixed.wgsl, /\(surf\.b > 0\.2 && surf\.c > 0\.3\)/)
  assert.match(mixed.wgsl, /\(out_a > 0\.1 && surf\.b > 0\.2\)/)

  const chain = compileShader(WGSL_VALIDATION_PROBES.find((p) => p.id === 'chained-comparisons').source)
  assert.equal(chain.ok, true)
  assert.match(chain.wgsl, /\(out_a > 0\.1\) == \(surf\.b > 0\.2\)/)
  assert.match(chain.wgsl, /\(out_a < 0\.5\) != \(surf\.b >= 0\.5\)/)

  const veq = compileShader(WGSL_VALIDATION_PROBES.find((p) => p.id === 'vector-and-color-equality').source)
  assert.equal(veq.ok, true)
  assert.match(veq.wgsl, /all\(out_albedo == p\.ref_col\)/)
  assert.match(veq.wgsl, /any\(surf\.normal != vec3f\(0\.0, 1\.0, 0\.0\)\)/)

  const shadow = compileShader(WGSL_VALIDATION_PROBES.find((p) => p.id === 'builtin-type-and-harness-shadowing').source)
  assert.equal(shadow.ok, true)
  assert.match(shadow.wgsl, /\bsample_v: f32/)
  assert.match(shadow.wgsl, /\bfilter_v: f32/)
  assert.match(shadow.wgsl, /\bpass_v: f32/)
  assert.match(shadow.wgsl, /\bfn fn_main\(a_f32: f32, a_vec3f: f32\)/)
  assert.match(shadow.wgsl, /\blet l_dot: f32 = dot\(/)
  assert.match(shadow.wgsl, /\blet l_clamp: f32 = clamp\(/)
  assert.match(shadow.wgsl, /\blet l_out_albedo: f32 = fn_main\(/)
})

for (const c of NEGATIVE_CASES) {
  test(`negative [${c.category}] ${c.id}: ${c.description}`, () => {
    const res = compileShader(c.source)
    assert.equal(res.ok, false, `expected case '${c.id}' to fail compilation, but it succeeded:\n${res.wgsl}`)
    assert.equal(res.wgsl, null)
    assert.equal(res.ir, null)
    assert.ok(res.diagnostics.length >= 1, `expected at least one diagnostic for '${c.id}'`)

    const match = res.diagnostics.find((d) => d.code === c.expectedCode)
    assert.ok(
      match,
      `expected diagnostic ${c.expectedCode} for '${c.id}', got:\n${res.diagnostics.map((d) => formatDiagnostic(c.source, d, c.id)).join('\n')}`,
    )
    assert.equal(
      match.span.start.line,
      c.expectedLine,
      `expected diagnostic line ${c.expectedLine}, got ${match.span.start.line} in:\n${formatDiagnostic(c.source, match, c.id)}`,
    )
    assert.match(match.message, c.expectedMessageMatch)

    const formatted = formatDiagnostic(c.source, match, `${c.id}.vxshader`)
    assert.match(formatted, new RegExp(`${c.id}\\.vxshader:${c.expectedLine}:\\d+`))
    assert.ok(formatted.includes('^'), 'formatted diagnostic must underline offending span')
  })
}

const demo = 'shader demo { input surface { value: unit mask: unit } output { value: unit } layer bright when (mask > 0.5) { value = 1.0 } }'

function valueEdges(source) {
  const result = compileShader(source)
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics))
  return result.graph.edges.filter(e => e.channel === 'value').map(e => [e.from, e.to])
}

test('a masked constant write keeps the incoming value on the false path', () => {
  assert.deepEqual(valueEdges(demo), [['in:value', 'layer:bright'], ['layer:bright', 'out:value']])
})

test('nested guards inherit the latest producer, including a previous total overwrite', () => {
  const nested = demo.replace('when (mask > 0.5) { value = 1.0 }',
    '{ when mask > 0.5 { when mask < 0.9 { value = 1.0 } } }')
  assert.deepEqual(valueEdges(nested), [['in:value', 'layer:bright'], ['layer:bright', 'out:value']])
  for (const guard of ['', 'when mask > 0.2']) {
    const source = nested.replace('layer bright', `layer base ${guard} { value = 0.1 } layer bright`)
    assert.deepEqual(valueEdges(source), [
      ...(guard ? [['in:value', 'layer:base']] : []),
      ['layer:base', 'layer:bright'], ['layer:bright', 'out:value'],
    ])
  }
})

test('a total overwrite cuts the incoming value, even with later local reads or masked writes', () => {
  for (const body of ['value = 1.0', 'value = 1.0 when mask > 0.5 { value = invert(value) }',
    'when mask > 0.5 { value = 0.0 } value = 1.0']) {
    assert.deepEqual(valueEdges(demo.replace('when (mask > 0.5) { value = 1.0 }', `{ ${body} }`)),
      [['layer:bright', 'out:value']])
  }
  assert.deepEqual(valueEdges(demo.replace('1.0', 'invert(value)')),
    [['in:value', 'layer:bright'], ['layer:bright', 'out:value']])
})

test('expression spans cover both parentheses in a compound replacement', () => {
  const source = demo.replace('1.0', '(value) * (mask)')
  const { start, end } = compileShader(source).ir.layers[0].body[0].value.span
  assert.equal(source.slice(start.offset, end.offset), '(value) * (mask)')
})

const bright = { kind: 'layer', name: 'bright' }
const value = { kind: 'expression', layer: 'bright', name: 'value' }
const guard = { kind: 'guard', layer: 'bright' }
const gain = { kind: 'param', name: 'gain' }
const editable = demo.replace('output', 'param { gain: unit in 0.1..0.9 = 0.5 } output')
  .replace('1.0', '(value) * (gain) /* keep */')

function apply(editor, target, replacement) {
  const result = editor.apply({ base: editor.current, target, replacement })
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics))
  assert.equal(editor.current, result.revision)
  const { source, ...views } = editor.current
  assert.deepEqual(views, compileShader(source))
  return editor.current
}

function rejected(editor, operation, code) {
  const before = editor.current
  const result = operation()
  assert.equal(result.ok, false)
  assert.equal(result.diagnostics[0].code, code)
  assert.equal(editor.current, before)
  return result.diagnostics[0]
}

test('one nested expression changes only its bytes, including with CRLF and Unicode comments', () => {
  const source = '// 🎨 albedo * flop_color\r\n' + loadExampleShader('bodyCoat').replaceAll('\n', '\r\n')
  const editor = openShaderEditor(source, [{ kind: 'layer', name: 'paint_tint' }])
  const base = editor.current
  const next = apply(editor, { kind: 'expression', layer: 'view_flop', name: 'grazing_color' }, 'flop_color')
  assert.equal(next.source, source.replace('= albedo * flop_color', '= flop_color'))
  assert.notEqual(next.wgsl, base.wgsl)
  assert.equal(editor.undo(next).revision, base)
  assert.equal(editor.current.source, source)
})

test('parameter, guard, assignment and whole layer share a revision and reject stale edits and undo', () => {
  const editor = openShaderEditor(editable)
  const initial = editor.current
  const tuned = apply(editor, gain, '0.625')
  assert.equal(tuned.graph.nodes.find(n => n.id === 'param:gain').defaultValue.value, 0.625)
  rejected(editor, () => editor.apply({ base: initial, target: value, replacement: '0.2' }), 'E300')
  rejected(editor, () => editor.undo(initial), 'E300')
  const masked = apply(editor, guard, '(mask > 0.7)')
  const changed = apply(editor, value, 'gain')
  assert.ok(changed.source.endsWith('when (mask > 0.7) { value = gain /* keep */ } }'))
  const total = apply(editor, bright, 'layer bright { value = 0.2 /* keep */ }')
  assert.deepEqual(valueEdges(total.source), [['layer:bright', 'out:value']])
  for (const prev of [changed, masked, tuned, initial]) assert.equal(editor.undo(editor.current).revision, prev)
  rejected(editor, () => editor.undo(initial), 'E306')
  const fork = apply(editor, gain, '0.625')
  assert.notEqual(fork, tuned)
  rejected(editor, () => editor.apply({ base: tuned, target: gain, replacement: '0.3' }), 'E300')
})

test('bad defaults and invalid expressions report original spans without consuming undo', () => {
  const editor = openShaderEditor(editable)
  const initial = editor.current
  const base = apply(editor, gain, '0.8')
  const attempt = (target, replacement) => () => editor.apply({ base, target, replacement })
  const bad = rejected(editor, attempt(value, 'true\n && false'), 'E227')
  assert.equal(base.source.slice(bad.span.start.offset, bad.span.end.offset), '(value) * (gain)')
  assert.deepEqual(rejected(editor, attempt(gain, '0.95'), 'E207').span, base.ir.params[0].defaultExpr.span)
  rejected(editor, attempt(guard, 'gain'), 'E217')
  rejected(editor, attempt({ ...value, name: 'gone' }, '0.0'), 'E301')
  assert.equal(editor.undo(base).revision, initial)
})

test('diagnostics after a multiline replacement point back at the original use', () => {
  const source = demo.replace('value = 1.0', 'let x = 0.5\n  value = x')
  const editor = openShaderEditor(source)
  const bad = rejected(editor, () => editor.apply({
    base: editor.current, target: { ...value, name: 'x' }, replacement: '(true\n && false)',
  }), 'E227')
  assert.deepEqual(bad.span, editor.current.ir.layers[0].body[1].value.span)
})

test('duplicate names in separate branches are ambiguous and cannot be locked or patched', () => {
  const source = demo.replace('value = 1.0', 'when true { let a = 0.0 value = a } when false { let a = 1.0 value = a }')
  const editor = openShaderEditor(source)
  for (const target of [value, { ...value, name: 'a' }]) {
    assert.equal(openShaderEditor(source, [target]).diagnostics[0].code, 'E302')
    rejected(editor, () => editor.apply({ base: editor.current, target, replacement: '0.3' }), 'E302')
  }
})

test('protection works in both directions and follows source shifts', () => {
  for (const [lock, target] of [[bright, value], [guard, bright], [value, bright]]) {
    const editor = openShaderEditor(editable, [lock])
    const base = apply(editor, gain, '0.123456')
    rejected(editor, () => editor.apply({ base, target, replacement: '0.0' }), 'E303')
  }
})

test('reject syntactically valid scope escapes and lost comments', () => {
  const source = editable.replace('/* keep */', '/* keep */ let y = gain\n')
  const editor = openShaderEditor(source)
  const attempt = (target, replacement) => () => editor.apply({ base: editor.current, target, replacement })
  rejected(editor, attempt(value, '0.0 let z = gain'), 'E304')
  rejected(editor, attempt(value, '0.0 //'), 'E304')
  rejected(editor, attempt(gain, '0.5 other: unit = 1.0'), 'E304')
  rejected(editor, attempt(bright, 'layer bright { /* keep */ } layer extra { value = gain }'), 'E304')
  rejected(editor, attempt(bright, 'layer bright { value = gain }'), 'E305')
})

test('comment checks tolerate CRLF and LF inside a replacement and keep surrounding bytes', () => {
  const oldLayer = 'layer bright {\r\n  // keep\r\n  /* a\r\n     b */ value = 1.0\r\n}'
  const source = demo.slice(0, demo.indexOf('layer')) + oldLayer + '\r\n}\r\n'
  const replacement = oldLayer.replaceAll('\r\n', '\n').replace('1.0', '0.5')
  assert.equal(apply(openShaderEditor(source), bright, replacement).source, source.replace(oldLayer, replacement))
})

const tile = loadExampleShader('printedTile')

test('one texture declaration drives named graph inputs, WGSL and host bindings', () => {
  const result = compileShader(tile)
  assert.equal(result.ok, true)
  assert.equal(result.wgsl, compileShader('// comment\n' + tile).wgsl)
  const { textures, inputLayout } = result.ir
  assert.deepEqual(inputLayout.fields.map(f => f.name), ['uv', 'albedo', 'roughness'])
  assert.deepEqual(textures.map(t => [t.name, t.type, t.format, t.filter, t.group, t.binding, t.samplerBinding]), [
    ['ink', 'color', 'rgba8unorm-srgb', 'linear', 1, 0, 1],
    ['stencil', 'unit', 'r8unorm', 'nearest', 1, 2, 3],
  ])
  for (const t of textures) {
    const node = result.graph.nodes.find(n => n.id === 'in:' + t.name)
    assert.equal(node.texture, t)
    assert.ok(result.graph.edges.some(e => e.from === node.id && e.to === 'layer:print'))
    assert.ok(tile.slice(t.span.start.offset, t.span.end.offset).startsWith('texture ' + t.name))
  }
  assert.match(result.wgsl, /textureSample\(tex_2, smp_3, surf.uv\).r/)
  assert.match(result.wgsl, /textureSampleLevel\(tex_0, smp_1, surf.uv, p.level\).rgb/)
  assert.throws(() => emitComputeHarness(result.ir), /fragment stage/)
  for (const stage of ['compute', 'vertex']) {
    const failure = compileShader(tile, stage)
    assert.equal(failure.diagnostics[0].code, 'E230')
    assert.equal(failure.diagnostics[0].span.start.line, 4)
  }
})

test('untextured examples need no texture allocation or new bindings', async () => {
  for (const key of ['bodyCoat', 'wetSurface']) {
    const { ir, wgsl } = compileShader(loadExampleShader(key))
    assert.deepEqual(ir.textures, [])
    assert.doesNotMatch(wgsl, /@group|textureSample|sampler/)
    assert.equal(await bindTextures(null, ir.textures, {}), undefined)
  }
})

test('uniform guards and eager conditionals allow implicit sampling', () => {
  const source = tile.replace('coverage > 0.0', 'level > 0.0')
    .replace('sample_level(ink, uv, level)', 'if coverage > 0.0 then sample(ink, uv) else albedo')
  assert.equal(compileShader(source).ok, true)
})

for (const [before, after, code, token] of [
  ['color linear', 'vec3 linear', 'E112', 'vec3'],
  ['unit nearest', 'unit cubic', 'E112', 'cubic'],
  ['texture ink', 'texture uv', 'E201', 'uv'],
  ['texture stencil', 'texture ink', 'E201', 'ink'],
  ['sample(stencil, uv)', 'stencil', 'E231', 'stencil'],
  ['sample(stencil, uv)', 'sample(uv, uv)', 'E231', 'uv'],
  ['sample(stencil, uv)', 'sample(stencil, albedo)', 'E218', 'albedo'],
  ['sample(stencil, uv)', 'sample(stencil)', 'E218', 'sample(stencil)'],
  ['ink, uv, level', 'ink, uv, uv', 'E218', 'uv'],
  ['ink, uv, level', 'stencil, uv, level', 'E227', 'sample_level(stencil, uv, level)'],
  ['when coverage > 0.0', 'when coverage > 0.0 && sample(stencil, uv) > 0.1', 'E232', 'sample(stencil, uv)'],
  ['when coverage > 0.0', 'when coverage > 0.0 || sample(stencil, uv) > 0.1', 'E232', 'sample(stencil, uv)'],
  ['layer print', 'layer print when uv.x > 0.2', 'E232', 'sample(stencil, uv)'],
  ['layer print', 'fn f(v: vec2) -> unit { return sample(stencil, v) } layer print', 'E230', 'sample(stencil, v)'],
  ['let coverage', 'let ink', 'E201', 'ink'],
  ['roughness = coverage', 'ink = coverage', 'E221', 'ink'],
]) {
  test('texture diagnostic at source for ' + after, () => {
    const source = tile.replace(before, after)
    const result = compileShader(source)
    assert.equal(result.ok, false)
    const diagnostic = result.diagnostics[0]
    assert.equal(diagnostic.code, code)
    assert.equal(source.slice(diagnostic.span.start.offset, diagnostic.span.end.offset), token)
  })
}

test('texture names cannot collide with the shader evaluator', () => {
  const shader = compileShader(tile.replace('printed_tile', 'tex_tile').replaceAll('ink', 'tile_eval'))
  assert.equal(shader.ok, true)
  assert.doesNotMatch(shader.wgsl, /var tex_tile_eval:/)
})

test('texture limit is checked at the declaration that exceeds it', () => {
  const source = n => tile.replace('texture ink', Array.from({ length: n }, (_, i) =>
    `texture extra${i}: unit nearest\n`).join('') + 'texture ink')
  assert.equal(compileShader(source(14)).ok, true)
  const failure = compileShader(source(15))
  assert.equal(failure.diagnostics[0].code, 'E231')
  assert.equal(failure.diagnostics[0].span.start.line, 20)
})

test('nested invert emits its operand once at subtraction precedence', () => {
  const expr = 'invert('.repeat(10) + 'x' + ')'.repeat(10)
  const { ir, wgsl } = compileShader(`shader surface { input { x: unit } output { x: unit } layer flip { x = ${expr} } }`)
  let operand = ir.layers[0].body[0].value
  while (operand.kind === 'builtin') operand = operand.args[0]
  let visits = 0
  Object.defineProperty(operand, 'name', { get() { visits++; return 'x' } })
  assert.equal(emitWgsl(ir), wgsl)
  assert.equal(visits, 1)
})

const curveFile = 'curves.vxshader'
const materials = ['body-coat.vxshader', 'wet-surface.vxshader', 'printed-tile.vxshader']
function exampleFiles() {
  return new Map([...materials, curveFile].map(file => [
    file, readFileSync(new URL('../shader/examples/' + file, import.meta.url), 'utf8'),
  ]))
}

test('bundle edit narrows both grazing effects in one line and reuses the independent tile', () => {
  const files = exampleFiles()
  const bundle = shaderBundle(files)
  const before = materials.map(file => bundle.compile(file))
  files.set(curveFile, files.get(curveFile).replace('ndotv), power)', 'ndotv), power * 1.2)'))
  const after = materials.map(file => bundle.compile(file))
  for (const i of [0, 1]) {
    const a = before[i], b = after[i]
    assert.equal(a.ok && b.ok, true)
    assert.deepEqual(b.dependencies, [materials[i], curveFile])
    assert.deepEqual(a.ir.paramLayout, b.ir.paramLayout)
    assert.deepEqual(packParams(a.ir), packParams(b.ir))
    assert.equal(b.ir.params.length, i === 0 ? 7 : 5)
    assert.match(a.wgsl, /, a_power\);/)
    assert.equal(b.wgsl, a.wgsl.replace(', a_power);', ', a_power * 1.2);'))
    assert.equal(compileShader(b.standalone).wgsl, b.wgsl)
    assert.equal(b.graph.edges.find(e => e.from === 'fn:grazing_curve').to,
      i === 0 ? 'layer:view_flop' : 'layer:wet_sheen')
  }
  assert.equal(after[2].ok, true)
  assert.deepEqual(after[2].dependencies, [materials[2]])
  assert.strictEqual(after[2], before[2])
  assert.deepEqual(shaderBundle(files).compile(materials[2]), before[2])
  assert.equal(bundle.compile(materials[2], 'compute').diagnostics[0].code, 'E230')
  assert.strictEqual(bundle.compile(materials[2]), before[2])
})

const entry = 'materials/a.vxshader'
const useCurve = 'import curve from "../lib/curve"'
const surface = (declarations = useCurve, expr = 'curve(x)') =>
  `shader a { input { x: unit } output { x: unit } ${declarations} layer shine { x = ${expr} } }`
const curve = (body, declarations = '') =>
  `module curves {\n  ${declarations}\n  fn curve(x: unit) -> unit { return ${body} }\n}`
const base = 'module base {\n  fn rim(x: unit) -> unit { return invert(x) }\n}'
const sourceAt = (files, span) => files.get(span.file).slice(span.start.offset, span.end.offset)

test('bundle follows transitive calls and refreshes file spans without linking unused variants', () => {
  const files = new Map([
    [entry, surface(useCurve + ' import spare from "./spare"', 'curve(curve(x))') + ' // }'],
    ['lib/curve', curve('rim(x)', 'import rim from "./base" import other from "./other" fn unused() -> unit { return other() }')],
    ['lib/base', base],
    ['lib/other', 'invalid unused module'],
  ])
  const bundle = shaderBundle(files)
  const first = bundle.compile(entry)
  assert.equal(first.ok, true)
  assert.deepEqual(first.dependencies, [entry, 'lib/curve', 'lib/base'])
  assert.deepEqual(first.ir.functions.map(fn => fn.name), ['curve', 'rim'])
  assert.equal(first.ir.params.length, 0)
  assert.doesNotMatch(first.wgsl, /unused|other|spare/)
  assert.equal(compileShader(first.standalone).wgsl, first.wgsl)
  assert.deepEqual(toGraph(first.ir), first.graph)
  const edge = first.graph.edges.find(e => e.from === 'fn:rim')
  assert.equal(edge.to, 'fn:curve')
  assert.equal(edge.callSite.file, 'lib/curve')
  assert.equal(sourceAt(files, edge.callSite), 'rim')
  files.set('lib/other', 'edited unused module')
  assert.strictEqual(bundle.compile(entry), first)
  files.set('lib/base', '// moved\r\n' + base)
  const moved = bundle.compile(entry)
  assert.equal(moved.wgsl, first.wgsl)
  const node = moved.graph.nodes.find(n => n.id === 'fn:rim')
  assert.equal(node.span.file, 'lib/base')
  assert.deepEqual(node.span.start, { line: 3, col: 3, offset: files.get('lib/base').indexOf('fn rim') })
  assert.equal(sourceAt(files, node.span), 'fn rim(x: unit) -> unit { return invert(x) }')
  files.set('lib/base', base.replace('invert(x)', 'x'))
  assert.notEqual(bundle.compile(entry).wgsl, first.wgsl)
  files.delete('lib/base')
  assert.equal(bundle.compile(entry).diagnostics[0].code, 'E402')
  files.set('lib/base', base)
  assert.equal(bundle.compile(entry).wgsl, first.wgsl)
})

test('bundle diagnostics underline the original module text at every compiler stage', () => {
  for (const [body, code] of [['1.0f', 'E003'], ['+', 'E105'], ['true', 'E227'], ['gain', 'E203']]) {
    const files = new Map([
      [entry, surface(useCurve + ' param { gain: unit = 0.5 }')],
      ['lib/curve', curve(body)],
    ])
    const result = shaderBundle(files).compile(entry)
    assert.equal(result.ok, false)
    const d = result.diagnostics[0]
    assert.equal(d.code, code)
    assert.equal(sourceAt(files, d.span), body)
    assert.equal(d.span.file, 'lib/curve')
    assert.equal(d.span.start.line, 3)
    assert.equal(d.span.start.col, 38)
    const formatted = formatDiagnostic(files, d)
    assert.match(formatted, /lib\/curve:3:38/)
    assert.ok(formatted.includes('return ' + body))
  }
  assert.equal(compileShader(surface()).diagnostics[0].code, 'E113')
})

test('bundle rejects cycles, collisions, missing exports and undeclared cross-file calls', () => {
  for (const [root, module, code, file, bad] of [
    [surface(), undefined, 'E402', entry, '"../lib/curve"'],
    [surface(), 'module m {}', 'E405', entry, 'curve'],
    [surface(useCurve + ' fn curve() -> unit { return 1 }'), curve('x'), 'E201', entry, 'curve'],
    [surface(useCurve + ' ' + useCurve), curve('x'), 'E201', entry, 'curve'],
    [surface(), curve('x', 'param { gain: unit = 1 }'), 'E114', 'lib/curve', 'param'],
    [surface(), curve('curve(x)'), 'E404', 'lib/curve', 'curve'],
    [surface(), curve('rim(x)', 'import rim from "./base"'), 'E404', 'lib/base', '"./curve"'],
    [surface(useCurve + ' fn local(x: unit) -> unit { return x }', 'local(curve(x))'), curve('local(x)'), 'E219', 'lib/curve', 'local'],
    [surface(useCurve, 'local(curve(x))'), curve('local(x)', 'fn local(x: unit) -> unit { return x }'), 'E219', entry, 'local'],
  ]) {
    const files = new Map([[entry, root], ['lib/base', 'module b { import curve from "./curve" fn rim(x: unit) -> unit { return curve(x) } }']])
    if (module) files.set('lib/curve', module)
    const result = shaderBundle(files).compile(entry)
    assert.equal(result.ok, false)
    const d = result.diagnostics[0]
    assert.equal(d.code, code)
    assert.equal(d.span.file, file)
    assert.equal(sourceAt(files, d.span), bad)
  }
})

test('bundle rejects directory, absolute, remote, escaping and encoded paths even when supplied', () => {
  const invalid = [
    '../../escape', '/abs', 'file:///tmp/x', 'https://example.test/a', 'C:\\dir', '..%2fescape', '//host/path',
    '', '.', '..', 'sub/..', 'sub/.',
  ]
  for (const path of invalid) {
    const files = new Map([[entry, surface(`import curve from "${path}"`)], [path, curve('x')], ['materials', curve('x')]])
    const result = shaderBundle(files).compile(entry)
    assert.equal(result.ok, false, path)
    const d = result.diagnostics[0]
    assert.equal(d.code, 'E403', path)
    assert.equal(sourceAt(files, d.span), `"${path}"`)
  }
})

test('bundle rejects a module cycle even when the calls are in disjoint branches', () => {
  const files = new Map([
    [entry, surface('import f from "./a" import g from "./b"', 'f() * g()')],
    ['materials/a', 'module a { import k from "./b" fn f() -> unit { return k() } fn l() -> unit { return 1 } }'],
    ['materials/b', 'module b { import l from "./a" fn g() -> unit { return l() } fn k() -> unit { return 1 } }'],
  ])
  const d = shaderBundle(files).compile(entry).diagnostics[0]
  assert.equal(d.code, 'E404')
  assert.equal(d.span.file, 'materials/b')
  assert.equal(sourceAt(files, d.span), '"./a"')
})

test('bundle shares a common helper once and rejects a different definition with its name', () => {
  const files = new Map([
    [entry, surface(useCurve + ' import rim from "../lib/base"', 'curve(rim(x))')],
    ['lib/curve', curve('rim(x)', 'import rim from "./base"')],
    ['lib/base', base],
  ])
  const bundle = shaderBundle(files)
  const shared = bundle.compile(entry)
  assert.equal(shared.ok, true)
  assert.equal(shared.wgsl.match(/fn fn_rim\(/g).length, 1)
  assert.deepEqual(shared.graph.edges.filter(e => e.from === 'fn:rim').map(e => e.to), ['fn:curve', 'layer:shine'])
  files.set('lib/curve', curve('rim(x)', 'fn rim(x: unit) -> unit { return x }'))
  const conflict = bundle.compile(entry)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.diagnostics[0].code, 'E201')
  assert.equal(sourceAt(files, conflict.diagnostics[0].span), 'rim')
})

test('bundle snapshot preserves the Workbench paint guard diagnostic on line 29', () => {
  const source = loadExampleShader('bodyCoat')
  const bad = compileShader(source.replace('tint_weight >', 'missing >'))
  assert.equal(bad.diagnostics[0].span.start.line, 29)
  const paint = compileShader(source).ir.layers.find(layer => layer.name === 'paint_tint')
  assert.equal(paint.span.start.line, 29)
})
