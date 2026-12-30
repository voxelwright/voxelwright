// Visual checks on real captures. The workbench pair must have identical camera, lighting and pose.
import assert from 'node:assert/strict'
import { readPng } from '../../sf/detail.mjs'

type PngBytes = Uint8Array

export function assertStablePaint(first: PngBytes, second: PngBytes) {
  const a = readPng(first), b = readPng(second)
  const { width, height } = a
  assert.deepEqual([b.width, b.height], [width, height])
  // A dropped face changes a contiguous patch of metallic blue to near-black. Ignore single
  // specular pixels, the mirrored floor, and small exposure differences between captures.
  const changed = new Uint8Array(width * height)
  function darkened(light: Uint8Array, dark: Uint8Array, i: number) {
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
export function assertStarterPaint(png: PngBytes, model = 'hoshi_wrt') {
  const { width, height, data } = readPng(png)
  if (width === 390 && height === 844) {
    // Portrait phone. A bright spoke or lamp should span its neighbours. Fewer than 1% of the
    // pixels around the front wheel and lamp may jump by over a quarter of the green range.
    const green = (x, y) => data[(y * width + x) * 4 + 1]
    let spikes = 0, paint = 0
    for (let y = 375; y < 436; y++) for (let x = 127; x < 201; x++) {
      const mean = (green(x - 1, y) + green(x + 1, y) + green(x, y - 1) + green(x, y + 1)) / 4
      if (Math.abs(green(x, y) - mean) > 64) spikes++
      if (data[(y * width + x) * 4 + 2] > green(x, y) + 60) paint++
    }
    assert.ok(paint > 300, 'the painted fender must be visible around the wheel')
    assert.ok(spikes < 74 * 61 * 0.01, `jagged wheel and lamp edges on phone (${spikes} isolated pixels)`)
    return
  }
  assert.deepEqual([width, height], [1280, 720])
  const sample = (x, y, w, h, channel) => {
    const values: number[] = []
    for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
      values.push(data[(row * width + col) * 4 + channel])
    }
    return values.sort((a, b) => a - b)
  }
  const median = (values: number[]) => values[Math.floor(values.length / 2)]
  if (model === 'valor_duelist') {
    const yellow = c => median(sample(347, 351, 67, 18, c))
    assert.ok(yellow(0) > 140 && yellow(1) > yellow(2) + 45, 'the yellow hood must stay gold at grazing angles')
    return
  }
  const hood = c => median(sample(347, 353, 61, 24, c))
  assert.ok(hood(2) > 130 && hood(1) > hood(0) + 30, 'the hood must read blue without a purple pearl cast')
  assert.ok(median(sample(177, 375, 44, 47, 2)) > 65, 'door paint must remain blue in shadow')
  const wheel = sample(277, 448, 33, 79, 1)
  assert.ok(wheel[Math.floor(wheel.length * .96)] - median(wheel) > 35, 'spokes must separate from the dark wheel')
  // The centre badge should stand out from a textured grille. A solid black opening
  // passes the contrast test alone, so also require visible variation within the mesh.
  const spread = values => values[Math.floor(values.length * .9)] - values[Math.floor(values.length * .1)]
  const grille = sample(517, 426, 43, 17, 1)
  const trim = [0,1,2].map(channel => median(sample(517, 426, 43, 17, channel)))
  assert.ok(Math.max(...trim) - Math.min(...trim) <= 20, `body repaint reached the grille (${trim})`)
  assert.ok(spread(grille) > 8 && median(sample(570, 426, 22, 21, 1)) > median(grille) + 30,
    'the grille mesh and its centre badge must both be visible')
  assert.ok(spread(sample(337, 400, 108, 44, 1)) > 180, 'the lamp needs a bright rim and a dark projector')
  const seats = sample(292, 290, 111, 34, 1)
  assert.ok(spread(seats) > 30 && median(sample(410, 273, 35, 50, 1)) > median(seats) + 20,
    'the windshield must show both the seats and a strip reflection')
}

// High quality, white strips, three-quarter workbench camera at 1600x900, yaw 0–3 degrees.
// Follow the bright strip across the blue paint by its centre of light. A straight diagonal
// has zero midpoint error even when the rig turns. A kink moves the centre off that line.
export function assertStudioFinish(png: PngBytes, phone: boolean, checkTrim = false) {
  const { width, height, data } = readPng(png)
  assert.deepEqual([width, height], [1600, 900])
  const green = (x, y) => data[(y * width + x) * 4 + 1]
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
  function strip(x0, y0, x1, y1, radius) {
    const centres: number[] = []
    for (let x = x0; x < x1; x++) {
      const row = Math.round(y0 + (y1 - y0) * (x - x0) / (x1 - x0))
      let weight = 0, sum = 0
      for (let y = row - radius; y <= row + radius; y++) {
        const highlight = Math.max(0, green(x, y) - 65)
        weight += highlight
        sum += highlight * y
      }
      assert.ok(weight > 0, `missing studio reflection at x=${x}`)
      centres.push(sum / weight)
    }
    const error = centres.slice(10, -10).map((y, i) => Math.abs(y - (centres[i] + centres[i + 20]) / 2))
    return median(error)
  }
  // A bad bake leaves a black island in exactly the same place on every frame.
  // The temporal comparison cannot see it. Stay inside the uninterrupted blue door skin.
  let dark = 0
  for (let y = 438; y < 520; y++) for (let x = 590; x < 744; x++) {
    if (data[(y * width + x) * 4 + 2] < 70) dark++
  }
  assert.ok(dark < 16, `dark holes in studio door paint (${dark} pixels)`)
  const door = strip(596, 480, 750, 520, 12)
  const fender = strip(870, 466, 960, 503, 19)
  assert.ok(door < .5 && fender < 1, `rippled reflection, median deviation in pixels: door ${door}, fender ${fender}`)
  const patch = (x, y, w, h) => median(Array.from({ length: w * h }, (_, i) => green(x + i % w, y + Math.floor(i / w))))
  const contrast = patch(1337, 519, 25, 44) - patch(1294, 520, 34, 33)
  assert.ok(contrast >= (phone ? 20 : 30), 'studio emblem lost against the grille')
  if (checkTrim) {
    // Inside the black inserts even on the smaller mesh. Allow isolated edge pixels,
    // but no patch of body blue. The red side mark should fill at least a 4x4 area.
    function count(x, y, w, h, channel) {
      let pixels = 0
      for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) {
        if (data[(j * width + i) * 4 + channel] > green(i, j) + 24) pixels++
      }
      return pixels
    }
    const grille = count(1268, 521, 64, 31, 2), slats = count(1121, 632, 65, 20, 2)
    const lamp = count(1010, 476, 20, 14, 2), mark = count(762, 505, 18, 9, 0)
    assert.ok(Math.max(grille, slats, lamp) < 8 && mark >= 16,
      `blue pixels in grille ${grille}, fog slats ${slats}, lamp ${lamp}, red pixels on side badge ${mark}`)
  }
}
