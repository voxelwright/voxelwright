// Visual checks on real captures. The workbench pair must have identical camera, lighting and pose.
import assert from 'node:assert/strict'
import { readPng } from '../../sf/detail.mjs'

export function assertStablePaint(first, second) {
  const a = readPng(first), b = readPng(second)
  const { width, height } = a
  assert.deepEqual([b.width, b.height], [width, height])
  // A dropped face changes a contiguous patch of metallic blue to near-black. Ignore single
  // specular pixels, the mirrored floor, and small exposure differences between captures.
  const changed = new Uint8Array(width * height)
  function darkened(light, dark, i) {
    return light[i + 2] > light[i] + 30 && light[i + 2] > dark[i + 2] + 55 && dark[i + 2] < 75
  }
  for (let p = 0; p < width * height * 0.78; p++) {
    if (darkened(a.data, b.data, p * 4) || darkened(b.data, a.data, p * 4)) changed[p] = 1
  }
  for (let p = 0; p < changed.length; p++) {
    if (!changed[p]) continue
    const queue = [p]
    changed[p] = 0
    for (let i = 0; i < queue.length; i++) {
      const q = queue[i]
      for (const n of [q - width, q + width, q - 1, q + 1]) {
        if (changed[n] && Math.abs(n % width - q % width) <= 1) {
          changed[n] = 0
          queue.push(n)
        }
      }
    }
    assert.ok(queue.length < 16, `paint flickered at (${p % width}, ${Math.floor(p / width)}) across ${queue.length} pixels`)
  }
}

// Desktop Bay 2 camera, after the Hoshi and its wheels have settled. Sample broad interior patches
// away from seams and reflections so the checks tolerate differences in exposure and GPU filtering.
export function assertStarterPaint(png) {
  const { width, height, data } = readPng(png)
  assert.deepEqual([width, height], [1280, 720])
  const sample = (x, y, w, h, channel) => {
    const values = []
    for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
      values.push(data[(row * width + col) * 4 + channel])
    }
    return values.sort((a, b) => a - b)
  }
  const median = values => values[Math.floor(values.length / 2)]
  const hood = c => median(sample(347, 353, 61, 24, c))
  assert.ok(hood(2) > 130 && hood(1) > hood(0) + 30, 'the hood must read blue without a purple pearl cast')
  assert.ok(median(sample(177, 375, 44, 47, 2)) > 65, 'door paint must remain blue in shadow')
  const wheel = sample(277, 448, 33, 79, 1)
  assert.ok(wheel[Math.floor(wheel.length * .96)] - median(wheel) > 35, 'spokes must separate from the dark wheel')
}
