// The hardware parts share one light (kit/css/hardware-light.css). A part says how high it stands and how hard its
// lamp is driven; the light makes the shadow and the glow. These checks keep a part from painting its own.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { HARDWARE_CSS_FILES } from '../kit/tools/css.mjs'

const dir = new URL('../kit/css/', import.meta.url)
const read = (name) => readFileSync(new URL(name, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
// hardware-gpu.css only takes chrome away; the v2 sheet is the older glass and paint chrome, not on this light yet.
const PARTS = [...HARDWARE_CSS_FILES.filter((name) => !['hardware-light.css', 'hardware-gpu.css'].includes(name)), 'hardware-page.css']
const light = read('hardware-light.css')

test('every hardware sheet in the kit is in the bundles', () => {
  const have = readdirSync(dir).filter((name) => /^hardware-.*\.css$/.test(name) && !['hardware-v2.css', 'hardware-page.css'].includes(name))
  assert.deepEqual([...HARDWARE_CSS_FILES].sort(), have.sort())
})

test('no part paints a shadow of its own', () => {
  for (const name of PARTS) {
    for (const [, property, value] of read(name).matchAll(/(?:^|[;{\s])((?:-webkit-)?box-shadow|text-shadow)\s*:\s*([^;}]+)/g)) {
      const own = value.split(',').map((layer) => layer.trim()).filter((layer) => !/^(none|var\(--vx-(raised|seated|sunk|bore|glow)\))$/.test(layer))
      assert.deepEqual(own, [], `${name}: ${property}: ${value.trim()}. Give the part a --vx-depth, or a --vx-lamp and --vx-on, and take --vx-raised, --vx-seated, --vx-sunk, --vx-bore or --vx-glow`)
    }
    assert.doesNotMatch(read(name), /drop-shadow\(/, name)
  }
})

test('the shadows and glows a part takes are the ones the light makes', () => {
  const made = new Set([...light.matchAll(/(--vx-[\w-]+)\s*:/g)].map((m) => m[1]))
  for (const token of ['--vx-raised', '--vx-seated', '--vx-sunk', '--vx-bore', '--vx-face', '--vx-lens', '--vx-lens-dark', '--vx-glow']) assert.ok(made.has(token), token)
})

test('a lamp that is off is still there: a dark lens in its own colour, behind the light', () => {
  const lamp = read('hardware-lamp.css')
  // whatever has a glow stands on a dark lens; the lit layer alone fades with --vx-on
  for (const name of PARTS) {
    const css = read(name)
    if (/var\(--vx-glow\)/.test(css)) assert.match(css, /var\(--vx-lens(-dark)?\)/, `${name} glows but has no dark lens`)
  }
  const lens = lamp.match(/\.vx-craft-led::before \{[^}]*\}/)[0]
  assert.match(lens, /background: [^;]*var\(--vx-lens-dark\)/)
  for (const part of [lens, lamp.match(/\.vx-craft-led \{[^}]*\}/)[0]]) assert.doesNotMatch(part, /opacity|visibility|display: none/)
  // the mix keeps the lens apart from the black of its slot, in every lamp colour the builds offer
  const share = Number(light.match(/--vx-lens-dark: color-mix\(in srgb, var\(--vx-lamp, #\w+\) (\d+)%, #07080a\)/)[1]) / 100
  const linear = (c) => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4
  const luminance = (rgb) => rgb.reduce((sum, c, i) => sum + linear(c) * [.2126, .7152, .0722][i], 0)
  const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  const slot = channels('#07080a')
  for (const hex of ['#FF4726', '#FF7A2F', '#FF9E3B', '#2ee578', '#4BE8FF', '#ec52f1']) {
    const lens = channels(hex).map((c, i) => c * share + slot[i] * (1 - share))
    assert.ok(luminance(lens) > luminance(slot) * 2, `${hex} is lost in its slot when dark`)
  }
})
