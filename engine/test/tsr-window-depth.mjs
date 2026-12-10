// #1189: a front pane can shade opaque even though visibility traced a hit behind it.
// Run the velocity patch's scalar depth decisions in Node. Texture reads and motion
// projection are outside this check. No browser or GPU is needed.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { patchVelocityCode } from '../page/march-trace.ts'

const shader = patchVelocityCode({ GLOBALS: '' })
const fragment = shader.slice(shader.indexOf('fn fs_patch_vel('))
const decisions = [...fragment.matchAll(/^  if \((.+)\) \{\n    (discard;|return vec2f\(2\.0, 2\.0\);|if \(shadeExtra\.info\.x < 0\.5\))/gm)]
const outcomes = { 'discard;': 'keep', 'return vec2f(2.0, 2.0);': 'bypass', 'if (shadeExtra.info.x < 0.5)': 'far' }
const depthBody = shader.match(/fn patchDepth\(t: f32, forwardCos: f32\) -> f32 \{([\s\S]*?)\n\}/)?.[1]
// These expressions and the depth function use scalar syntax shared by WGSL and JS.
// Evaluate them in shader order and translate only the three fragment outcomes.
const velocityAction = new Function('vis', 'forwardCos', 'finalD', 'farInvZ', 'marchD', 'farD', `
  ${shader.match(/^const (?:NEAR|FAR) = .+;$/gm).join('\n')}
  const { abs, max, min } = Math;
  const clamp = (x, lo, hi) => min(max(x, lo), hi);
  function patchDepth(t, forwardCos) { ${depthBody ?? 'throw new Error("missing pane depth helper");'} }
  const staticD = min(marchD, farD);
  ${decisions.map(([, condition, action]) => `if (${condition}) return '${outcomes[action]}';`).join('\n')}
  return 'keep';
`)

// Independent fixture for the standard-Z depth attachment, including 24-bit quantization.
const depth = (z) => Math.round(Math.min(1, (100000 / 99999) * (1 - 1 / z)) * 0xffffff) / 0xffffff
const forwardCos = 0.8
const paneT = 125
const paneD = depth(paneT * forwardCos)
const backD = depth(300)
const action = (pane, sceneD, marchD = backD, farZ = Infinity) =>
  velocityAction({ y: pane }, forwardCos, sceneD, 1 / farZ, marchD, depth(farZ))

test('a lit pane retains temporal motion when visibility records the room behind it', () => {
  assert.equal(action(paneT, paneD), 'keep')
  assert.equal(action(paneT, paneD + 1 / 0xffffff, backD, 100.32), 'keep', 'depth rounding and a far depth seed behind the pane')
  assert.equal(action(paneT, paneD, 1), 'keep', 'visibility can see sky through the pane')
})

test('a pane protects only pixels whose scene depth matches it', () => {
  assert.equal(action(paneT, depth(75)), 'bypass', 'a foreground overlay wins the depth test')
  assert.equal(action(paneT, depth(150)), 'bypass', 'an overlay may also be visible through the pane')
  assert.equal(action(paneT, backD), 'keep', 'ordinary see-through glass retains the rear surface motion')
  assert.equal(action(paneT, depth(150), backD, 150), 'far', 'the far scene can show through a pane')
  assert.equal(action(-1, paneD), 'bypass', 'opaque scenery has no front pane')
})
