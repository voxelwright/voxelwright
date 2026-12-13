// Unit and regression tests for Voxelwright's shader language compiler (#1527).
// Pure Node (no GPU required). Run with: node --test engine/test/shader-compiler.mjs

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  compileShader,
  emitComputeHarness,
  formatDiagnostic,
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
