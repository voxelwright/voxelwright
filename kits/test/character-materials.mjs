// What rain does to the surfaces of a modelled body (engine/page/character-materials.ts), with no GPU: the shader's own scalar
// functions run here, and naga reads the whole character shader. His face looked white and like wet plastic in the rain at
// night (#2612): rain took skin down to the roughness of polish and more than doubled the street lamp's glint on it.
// engine/test/character-look.mjs and character-light.mjs look at frames.
//
//   node --test kits/test/character-materials.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CHARACTER_MATERIALS, SURFACE_KINDS, SURFACE_LOOKS } from '../../engine/page/character-materials.ts'
import { CHAR_WGSL } from '../characters/characters-wgsl.ts'

/** A WGSL function of numbers that is one `return`, as a function here. */
function scalar(name) {
  const found = CHARACTER_MATERIALS.match(new RegExp(`fn ${name}\\(([^)]*)\\) -> f32 \\{\\s*return ([^;]+);\\s*\\}`))
  assert.ok(found, `${name} is in the shader, with one way out`)
  const lib = {
    min: Math.min, max: Math.max, mix: (a, b, t) => a * (1 - t) + b * t, select: (no, yes, on) => (on ? yes : no),
    ...Object.fromEntries(SURFACE_KINDS.map((k, i) => [`KIND_${k.toUpperCase()}`, i])),
  }
  return new Function(...Object.keys(lib), ...found[1].split(',').map((p) => p.split(':')[0].trim()), `return ${found[2]}`).bind(null, ...Object.values(lib))
}
const kindOf = (look) => SURFACE_KINDS.indexOf(look.kind)
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} is not ${b}`)

test('skin in the rain stays matte, and never glossier than it was dry', () => {
  const rough = scalar('wetRough'), glint = scalar('wetGlint'), skin = SURFACE_LOOKS.skin
  // From the oily side of a nose and wet-looking lips (0.36) to stubble (0.74), as the player's own map has them.
  for (let dry = 0.3; dry <= 0.98; dry += 0.02) {
    const wet = rough(kindOf(skin), dry, skin.wet[1], 1)
    assert.ok(wet >= 0.52, `skin of ${dry.toFixed(2)} is ${wet.toFixed(2)} in a storm`)
    for (const rain of [0.2, 0.5, 0.8, 1]) assert.ok(rough(kindOf(skin), dry, skin.wet[1], rain) >= dry - 1e-9, 'rain does not polish it')
  }
  for (const rain of [0, 0.5, 1]) assert.equal(glint(kindOf(skin), rain), 1, 'nor does a street lamp shine stronger off it')
})

test('every surface is as it was when dry, and all but skin as it was in the rain', () => {
  const rough = scalar('wetRough'), glint = scalar('wetGlint')
  for (const [name, look] of Object.entries(SURFACE_LOOKS)) for (const dry of [0.08, 0.3, 0.54, 0.98]) {
    near(rough(kindOf(look), dry, look.wet[1], 0), dry, `dry ${name}`)
    near(glint(kindOf(look), 0), 1, `dry ${name}'s glint`)
    if (name === 'skin') continue
    for (const rain of [0.4, 1]) {
      near(rough(kindOf(look), dry, look.wet[1], rain), dry * (1 - rain) + Math.min(dry, look.wet[1]) * rain, `wet ${name}`)
      near(glint(kindOf(look), rain), 1 + 1.2 * rain, `wet ${name}'s glint`)
    }
  }
  assert.deepEqual(['eye', 'cornea', 'nylon', 'leather', 'rubber'].map((n) => SURFACE_LOOKS[n].wet[1]), [0.1, 0.1, 0.24, 0.22, 0.22])
})

test('the character shader uses them, and naga accepts it', () => {
  assert.match(CHAR_WGSL, /s\.rough = wetRough\(s\.kind, s\.rough, wet\.y, rain\);/)
  assert.match(CHAR_WGSL, /lamp\.spec \* \([^;]*wetGlint\(s\.kind, rain\)/)
  const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ?? 'naga'
  const read = spawnSync(naga, ['--stdin-file-path', 'characters.wgsl'], { input: CHAR_WGSL, encoding: 'utf8' })
  if (read.error?.code === 'ENOENT') { console.log('naga is not installed: the shader was not validated'); return }
  assert.equal(read.status, 0, String(read.error ?? read.stderr + read.stdout))
})
