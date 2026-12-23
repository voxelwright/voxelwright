// zahynailo.dev's front page and the live city behind it agree, and the city brings nothing of the game (#2288), checked
// without a GPU:
//   (a) the still and the city open in one sky: static/home/sky.js (the page's, run before anything loads) against
//       places/sf/landing/sky.ts (the city's), for every choice a visitor can have kept, and by the hour for "SF now";
//       night unless the visitor chose here, whatever the blog's theme says;
//   (b) one frame: the city's widest window is the wide still's shape, a wider one keeps the top of the picture, and the
//       skyline's smallest face goes by its angle (a phone's towers stood torn when it went by the pixels);
//   (c) every link of the page stands on a sign of the realm, and every still it can ask for is there;
//   (d) the tall tower's crown, a kilometre and a half off, is among the landmarks the folder keeps (it once went dark);
//   (e) the view's bundle holds no module of the game's, is asked for in few files, and keeps to its weight.
// The page in a browser is engine/test/landing-front.mjs's.
//
//   node ../games/voxels-world/test/landing-home.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { faceDetail, lensFor, WIDEST } from '../../../engine/page/landing-view.ts'
import { place } from '../../../engine/runtime/utm.ts'
import { bundlePage } from '../../../engine/sf/bundle.mjs'
import { landmarkShown } from '../../../engine/sf/landing.mjs'
import { here } from '../../../engine/test/kit.mjs'

const site = join(here, '../services/site')
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
let passed = 0
const failures = []
const check = async (name, fn) => { try { await fn(); passed++; console.log(`  ok   ${name}`) } catch (e) { failures.push(name); console.log(`  FAIL ${name}: ${e.message}`) } }

console.log('one sky')
{
  const kept = new Map()
  globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) }
  const page = await import('../../../services/site/static/home/sky.js')
  const modes = await import('../../../engine/page/modes.ts')
  const city = await import('../places/sf/landing/sky.ts')
  const { heavens, sfHour } = await import('../places/sf/almanac.ts')
  await check('the still and the city open in the same sky, for everything a visitor can have kept', () => {
    for (const sky of [null, 'light', 'dark', 'sf', 'nonsense']) for (const theme of [null, 'light', 'dark']) {
      kept.clear()
      if (sky) kept.set('vx-sky', sky)
      if (theme) kept.set('vx-theme', theme)
      assert.equal(page.skyOf(kept.get('vx-sky') ?? null), city.opensWith(), `vx-sky ${sky}, vx-theme ${theme}`)
    }
  })
  await check('night, unless a sky was chosen here: the blog\'s light theme does not turn it to day', () => {
    kept.clear(); kept.set('vx-theme', 'light')
    assert.equal(city.opensWith(), 'dark')
    assert.equal(city.opensAtNight(), true)
    assert.equal(page.stillOf(page.skyOf(null), 0), 'night')
  })
  await check('Light and Dark are photographed at the hours the city shows them at', () => {
    assert.equal(page.HOURS[page.stillOf('light', 0)], modes.HOURS.light)
    assert.equal(page.HOURS[page.stillOf('dark', 0)], modes.HOURS.dark)
  })
  await check('"SF now", every 40 minutes of a year: the night\'s still exactly while San Francisco\'s sun is down', () => {
    let nights = 0, asked = 0
    for (let t = Date.UTC(2026, 11, 1); t < Date.UTC(2027, 11, 1); t += 40 * 60e3) {
      const up = heavens(t).sun[1], still = page.stillOf('sf', t)
      // (A minute either way at the horizon: the two reckon the sun by formulas of different length.)
      if (Math.abs(up) < 0.012) continue
      asked++
      if (still === 'night') nights++
      assert.equal(still === 'night', up < 0, `${new Date(t).toISOString()}: ${still}, the sun ${up.toFixed(3)} high`)
      if (still === 'morning') assert.ok(sfHour(t) < 13.5, `${new Date(t).toISOString()} is no morning`)
      if (still === 'evening') assert.ok(sfHour(t) > 11.5, `${new Date(t).toISOString()} is no evening`)
    }
    assert.ok(asked > 12_000 && nights > 0.4 * asked && nights < 0.6 * asked, `${nights} nights of ${asked}`)
  })
}

console.log('one frame')
{
  const { wide, tall } = json(join(site, 'static/home/stills/signs.json'))
  await check('the widest window the city fills is the wide still\'s shape', () => assert.ok(Math.abs(wide.size[0] / wide.size[1] - WIDEST) < 1e-3, `${wide.size} against ${WIDEST}`))
  await check('a wider window keeps the sides and the top of the picture, and any other is left as it is', () => {
    const whole = Math.tan((25.05 * Math.PI) / 360), top = Math.atan(whole)
    for (const aspect of [0.46, 1.6, 1.78, WIDEST]) assert.deepEqual(lensFor(whole, aspect), { tanHalf: whole, up: 0 })
    for (const aspect of [2.625, 3.56]) {
      const { tanHalf, up } = lensFor(whole, aspect)
      assert.ok(Math.abs(tanHalf * aspect - whole * WIDEST) < 1e-9, `${aspect}: the sides`)
      assert.ok(Math.abs(up + Math.atan(tanHalf) - top) < 1e-9, `${aspect}: the top`)
    }
  })
  await check('the skyline\'s smallest face takes no more than 0.06 degrees at any size, so no wall is left out on a phone', () => {
    for (const [high, fov] of [[844, 47], [1519, 47], [506, 47], [720, 25.05], [1440, 25.05], [360, 25.05]]) {
      const tanHalf = Math.tan((fov * Math.PI) / 360), degrees = (faceDetail(high, tanHalf) * 360 * tanHalf) / high / Math.PI
      assert.ok(degrees <= 0.0601, `${high} px, ${fov} degrees: ${degrees.toFixed(3)}`)
    }
  })

  console.log('the page\'s links and stills')
  const { STILLS, SIZES, stillFile } = await import('../../../services/site/generator/home.mjs')
  const signs = new Set(json(join(here, 'sf/boards.json')).boards.map((b) => b.id))
  await check('every link stands on a sign of the realm, in both shapes', () => {
    assert.deepEqual(Object.keys(wide.signs).sort(), Object.keys(tall.signs).sort())
    assert.ok(Object.keys(wide.signs).length >= 6)
    for (const id of Object.keys(wide.signs)) assert.ok(signs.has(id), `${id} is no sign`)
  })
  await check('every still is there, and each under 200 KB', () => {
    for (const still of STILLS) for (const size of SIZES) {
      const file = join(site, 'static/home/stills', stillFile(still, size))
      assert.ok(existsSync(file), file)
      assert.ok(readFileSync(file).length < 200_000, `${stillFile(still, size)}: ${readFileSync(file).length} bytes`)
    }
  })
}

console.log('what the folder keeps')
await check('the tall tower\'s own model, whose crown is lit at night, and not the bridges\'', () => {
  const heroes = json(join(here, 'sf/heroes.json')), [ax, , az] = json(join(here, 'sf/realm.json')).arrive.at
  const kept = heroes.filter((h) => { const p = place(...h.at); return landmarkShown(h, Math.hypot(p.x - ax, p.z - az)) }).map((h) => h.name)
  for (const name of ['Salesforce Tower', 'Transamerica Pyramid']) assert.ok(kept.includes(name), `${name} is not in ${kept.join(', ')}`)
  assert.ok(!kept.some((name) => /Bridge/.test(name)), kept.join(', '))
})

console.log('the view\'s bundle')
{
  const esbuild = createRequire(join(here, 'package.json'))('esbuild'), out = mkdtempSync(join(tmpdir(), 'landing-home-'))
  let outputs
  try {
    await bundlePage({ root: here, out, landing: true, fail: (why) => { throw new Error(why) }, esbuild: { ...esbuild, async build(options) {
      const made = await esbuild.build(options)
      if (options.entryPoints.view) outputs = made.metafile.outputs
      return made
    } } })
  } finally { rmSync(out, { recursive: true, force: true }) }
  const entry = (name) => Object.keys(outputs).find((o) => outputs[o].entryPoint?.endsWith(`landing/${name}.ts`))
  const reach = (start, late) => {
    const seen = new Set([start]), todo = [start]
    while (todo.length) for (const i of outputs[todo.pop()].imports) if (!i.external && (late || i.kind === 'import-statement') && !seen.has(i.path)) { seen.add(i.path); todo.push(i.path) }
    return [...seen]
  }
  const first = reach(entry('view'), false), every = [...new Set([...reach(entry('view'), true), ...reach(entry('extras'), true)])]
  const from = [...new Set(every.flatMap((o) => Object.keys(outputs[o].inputs)))]
  await check('nothing of the game: no street life, cars, people, combat, settings, map or play controls', () => {
    const game = from.filter((path) => (/places\/sf\//.test(path) && !/places\/sf\/(landing\/\w+|almanac)\.ts$/.test(path)) || (/kits\//.test(path) && !/open-world\/astronomy\.ts$/.test(path))
      || /page\/(realm-ui|play-hud|mover|entry|explore|minimap|map-gpu|wheels|living)\b/.test(path))
    assert.deepEqual(game, [])
  })
  const mb = first.reduce((n, o) => n + outputs[o].bytes, 0) / 1e6
  await check(`what the view cannot start without comes in few files (${first.length}) and keeps to its weight (${mb.toFixed(2)} MB before compression)`, () => {
    assert.ok(first.length <= 18, `${first.length} files`)
    assert.ok(mb < 2.6, `${mb} MB`)
  })
}

console.log(failures.length ? `landing-home: ${failures.length} failed` : `landing-home: ${passed} passed`)
process.exit(failures.length ? 1 : 0)
