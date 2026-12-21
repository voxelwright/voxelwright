// The hosted Car Podium (voxels.world/studio): what podium/build.mjs takes of a baked car, the folder it writes,
// how Settings orders branches and commits (page/podium-ui.ts), and that the scenes a visitor sees are the garage rigs
// named as a nod. Node only: the page itself is opened by hand or on a GPU host (guide/studio.md).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { all, carSidecars, carsFrom, copyCar } from '../podium/build.mjs'
import { PODIUM_STYLE, podiumSceneOptions } from '../page/podium-ui.ts'
import { FINISHES, paintPickerHtml } from '../page/paint.ts'
import { STUDIO_LIGHT_PRESETS } from '../page/workbench-lights.ts'
import { podiumFrame } from '../page/podium-frame.ts'
import { shotTransition } from '../page/podium-camera.ts'
import { attachOrbitControls } from '../page/workbench.ts'
import { showroomCars } from '../serve/studio.mjs'
import { here } from './kit.mjs'

const failures = []
const check = (what, fn) => {
  try { fn(); console.log(`  ok   ${what}`) } catch (err) { console.log(`  FAIL ${what}: ${err instanceof Error ? err.message : String(err)}`); failures.push(what) }
}
const sha256 = (b) => createHash('sha256').update(b).digest('hex')

const work = mkdtempSync(join(tmpdir(), 'vw-podium-'))
try {
  // A small baked car: the fields the vehicle adapter asks for, and two content-named sidecars.
  const mesh = Buffer.from('HMS1 a mesh'), mask = Buffer.from('a surface mask png')
  const meshName = `${sha256(mesh)}.hms`, maskName = `${sha256(mask)}.png`
  const bake = join(work, 'bake')
  mkdirSync(bake)
  const doc = { name: 'Test Car', kind: 'car', size: [4, 2, 2], body: { runs: '' }, motor: {}, heroMesh: { url: meshName, sha256: sha256(mesh), byteLength: mesh.length },
    heroSubMeshes: [{ mesh: { url: meshName } }], heroSurfaceMask: { url: maskName }, note: 'not-a-sidecar.hms' }
  writeFileSync(join(bake, 'car.json'), JSON.stringify(doc))
  writeFileSync(join(bake, meshName), mesh)
  writeFileSync(join(bake, maskName), mask)
  writeFileSync(join(bake, `${'0'.repeat(64)}.hms`), 'an older bake the car does not name')

  check('a missing --car argument fails the build', () => {
    assert.throws(() => all('--car', ['--car', 'one.json', '--car', '--branch', 'main']), /needs a value/)
  })
  check('--cars takes every sculpted vehicle in a release folder, the lead models first, and no other record', () => {
    const lib = join(work, 'fleet')
    mkdirSync(lib)
    const put = (id, name, sculpted) => writeFileSync(join(lib, `${id}.json`), JSON.stringify({ name, ...(sculpted ? { sculpted: { format: 'vlod1' } } : {}) }))
    writeFileSync(join(lib, 'index.json'), '[]')
    put('trolley', 'trolleybus', true); put('paymo', 'Paymo', true); put('bus', 'city bus', true); put('kart', 'Racing kart', false)
    put('hoshi_wrt', 'Hoshi WRT', true); put('valor_duelist', 'Valor Duelist', true)
    assert.deepEqual(carsFrom(['--cars', lib]), ['valor_duelist', 'hoshi_wrt', 'bus', 'paymo', 'trolley'].map((id) => join(lib, `${id}.json`)))
    assert.deepEqual(carsFrom(['--car', 'one.json', '--car', 'two.json']), ['one.json', 'two.json'])
    assert.throws(() => carsFrom(['--cars', lib, '--car', 'one.json']), /not both/)
    assert.throws(() => carsFrom(['--cars']), /needs a value/)
    assert.throws(() => carsFrom(['--cars', bake]), /no sculpted cars/)
    // The dev server's Podium asks for the same fleet.
    const dev = showroomCars(here, lib)
    assert.deepEqual(dev, ['--cars', lib, '--link'])
    for (const file of carsFrom(showroomCars(here, join(lib, 'absent')))) assert.ok(existsSync(file), file)
  })
  check('copyCar can link the sidecars for a local build', () => {
    const out = join(work, 'linked')
    copyCar(join(bake, 'car.json'), out, undefined, { link: true })
    assert.ok(lstatSync(join(out, meshName)).isSymbolicLink())
    assert.deepEqual(readFileSync(join(out, meshName)), mesh)
  })
  check('carSidecars finds every content-named file the car names, once, and nothing else', () => {
    assert.deepEqual(carSidecars(doc), [meshName, maskName].sort())
  })
  check('copyCar copies the car and only its sidecars', () => {
    const out = join(work, 'copied')
    const made = copyCar(join(bake, 'car.json'), out)
    assert.deepEqual(made, { file: 'car.json', name: 'Test Car', sidecars: 2 })
    assert.deepEqual(readdirSync(out).sort(), ['car.json', meshName, maskName].sort())
  })
  check('copyCar refuses a sidecar whose bytes are not its name, one that is missing, and a file that is not a car', () => {
    const bad = join(work, 'bad')
    mkdirSync(bad)
    writeFileSync(join(bad, 'car.json'), JSON.stringify(doc))
    writeFileSync(join(bad, meshName), 'tampered')
    writeFileSync(join(bad, maskName), mask)
    assert.throws(() => copyCar(join(bad, 'car.json'), join(work, 'bad-out')), /does not hash to its name/)
    rmSync(join(bad, meshName))
    assert.throws(() => copyCar(join(bad, 'car.json'), join(work, 'bad-out')), /not beside it/)
    writeFileSync(join(bad, 'thing.json'), JSON.stringify({ name: 'chair' }))
    assert.throws(() => copyCar(join(bad, 'thing.json'), join(work, 'bad-out')), /not a baked car/)
  })

  check('a legacy mesh car brings only its wheel, not its retired HSK1 packs, and a bus stands as the body a player drives', () => {
    const lib = join(work, 'lib'), made = {}
    mkdirSync(lib)
    const ref = (text) => { const b = Buffer.from(text), sha = sha256(b); writeFileSync(join(lib, `${sha}.bin`), b); return { url: `${sha}.bin`, sha256: sha } }
    const husk = { desktop: ref('desktop pack'), phone: ref('phone pack'), wheel: ref('a wheel') }
    const drive = { size: [4, 2, 2], body: { runs: '' }, motor: { wheels: { wheelId: 'bus_v1' } } }
    writeFileSync(join(lib, 'bus.json'), JSON.stringify({ name: 'city bus', kind: 'bus', size: [9, 9, 9], body: { runs: 'route' }, looks: [{}], husk, drive }))
    Object.assign(made, copyCar(join(lib, 'bus.json'), join(work, 'mesh'), join(work, 'mesh-wheels')))
    assert.deepEqual(made, { file: 'bus.json', name: 'City bus', sidecars: 0 }, 'the retired HSK1 packs are neither named nor copied (#2239)')
    assert.deepEqual(readdirSync(join(work, 'mesh')).sort(), ['bus.json'])
    assert.equal(readFileSync(join(work, 'mesh-wheels', 'bus_v1.bin'), 'utf8'), 'a wheel')
    const staged = JSON.parse(readFileSync(join(work, 'mesh', 'bus.json'), 'utf8'))
    assert.deepEqual([staged.size, staged.motor, staged.looks, staged.drive], [drive.size, drive.motor, [], undefined])
  })

  check('a 5-tier sculpted car copies and validates its VLOD1 + L0 GLB + understructure sidecars into the podium record', () => {
    const lib = join(work, 'sculpted-lib')
    mkdirSync(lib)
    const makeVlod = () => {
      const geoRawBytes = 10 * 44 + 5 * 12
      const payload = deflateSync(Buffer.alloc(geoRawBytes))
      const headerObj = {
        name: 'Valor Duelist', format: 'VLOD1', rig: [], materialCount: 1, materialBytes: 96, images: [],
        pngBytes: 0, geoRawBytes, geoDeflateOffset: 0, geoDeflateBytes: payload.byteLength,
        tiers: [1, 2, 3, 4].map((level) => ({ level, vertices: 10, triangles: 5, shadowCount: 15, batches: [{ glass: false, cabin: false, tex: [], first: 0, count: 15 }], geoOffset: 0, geoBytes: 10 * 44, idxOffset: 10 * 44, idxBytes: 5 * 12 })),
      }
      const jr = Buffer.from(JSON.stringify(headerObj), 'utf8'), jp = Math.ceil(jr.length / 4) * 4, jb = Buffer.alloc(jp, 0x20)
      jr.copy(jb)
      const head = Buffer.alloc(20)
      head.write('VLOD', 0, 4, 'ascii'); head.writeUInt32LE(1, 4); head.writeUInt32LE(20 + jp + payload.byteLength, 8); head.writeUInt32LE(jp, 12); head.writeUInt32LE(payload.byteLength, 16)
      return Buffer.concat([head, jb, payload])
    }
    const makeGlb = () => {
      const jr = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, meshes: [{ primitives: [{}] }], nodes: [] }), 'utf8'), jp = Math.ceil(jr.length / 4) * 4
      const jc = Buffer.alloc(8 + jp, 0x20); jc.writeUInt32LE(jp, 0); jc.writeUInt32LE(0x4e4f534a, 4); jr.copy(jc, 8)
      const bc = Buffer.alloc(16); bc.writeUInt32LE(8, 0); bc.writeUInt32LE(0x004e4942, 4)
      const h = Buffer.alloc(12); h.writeUInt32LE(0x46546c67, 0); h.writeUInt32LE(2, 4); h.writeUInt32LE(12 + jc.length + bc.length, 8)
      return Buffer.concat([h, jc, bc])
    }
    const vlod = makeVlod(), hi = makeGlb(), under = makeGlb()
    const baseUrl = `${sha256(vlod)}.vlod`, hiUrl = `${sha256(hi)}.glb`, underUrl = `${sha256(under)}.glb`
    writeFileSync(join(lib, baseUrl), vlod)
    writeFileSync(join(lib, hiUrl), hi)
    writeFileSync(join(lib, underUrl), under)
    const sculptedDoc = {
      name: 'Valor Duelist',
      kind: 'car',
      size: [48, 17, 21],
      body: { runs: '' },
      motor: {},
      sculpted: {
        format: 'vlod1',
        fit: 0.9366,
        base: { url: baseUrl, sha256: sha256(vlod), bytes: vlod.byteLength },
        hi: { url: hiUrl, sha256: sha256(hi), bytes: hi.byteLength },
        understructure: { url: underUrl, sha256: sha256(under), bytes: under.byteLength },
      },
    }
    writeFileSync(join(lib, 'valor_duelist.json'), JSON.stringify(sculptedDoc))
    assert.deepEqual(carSidecars(sculptedDoc), [...new Set([baseUrl, hiUrl, underUrl])].sort())
    const made = copyCar(join(lib, 'valor_duelist.json'), join(work, 'sculpted-out'))
    assert.equal(made.file, 'valor_duelist.json')
    assert.equal(made.sculpted.base, baseUrl)
    assert.equal(made.sculpted.hi, hiUrl)
    assert.equal(made.sculpted.understructure, underUrl)
    assert.equal(made.sculpted.fit, 0.9366)
    assert.ok(existsSync(join(work, 'sculpted-out', baseUrl)))
    assert.ok(existsSync(join(work, 'sculpted-out', hiUrl)))

    // Corrupt VLOD1 magic must fail podium copy even if its filename matches its SHA-256.
    const badLib = join(work, 'sculpted-bad')
    mkdirSync(badLib)
    const corrupt = Buffer.from('BAD!not-a-vlod-container')
    const badBase = `${sha256(corrupt)}.vlod`
    writeFileSync(join(badLib, badBase), corrupt)
    writeFileSync(join(badLib, hiUrl), hi)
    writeFileSync(join(badLib, 'valor_duelist.json'), JSON.stringify({
      ...sculptedDoc,
      sculpted: { format: 'vlod1', base: { url: badBase, sha256: sha256(corrupt), bytes: corrupt.byteLength }, hi: sculptedDoc.sculpted.hi },
    }))
    assert.throws(() => copyCar(join(badLib, 'valor_duelist.json'), join(work, 'sculpted-bad-out')), /expected magic VLOD/)
  })

  check('camera presets orbit around the car, land on the requested lens and retarget from the live eye', () => {
    const start = { x: 0, y: 0, z: 5, yaw: 0, pitch: 0, fov: 41 }
    const rear = shotTransition(start, [0, 0, 0], { lookOffset: [0, 0, 0], offset: [0, 0, -50], fov: 45 })
    const middle = rear.sample(0.5)
    assert.ok(Math.abs(Math.hypot(middle.x, middle.z) - 5) < 1e-6 && Math.abs(middle.x) > 4.9)
    assert.ok(rear.duration <= 450 && rear.duration >= 200)
    assert.equal(middle.fov, 43)
    const detail = shotTransition(middle, [0, 0, 0], { lookOffset: [16, 3, 9], offset: [2, 3, 10], fov: 23 })
    for (const key of Object.keys(start)) assert.ok(Math.abs(detail.sample(0)[key] - middle[key]) < 1e-6, key)
    const end = detail.sample(1)
    for (const [key, wanted] of Object.entries({ x: 1.8, y: 0.6, z: 1.9, fov: 23 })) assert.ok(Math.abs(end[key] - wanted) < 1e-6, key)
    const wrap = shotTransition({ ...start, yaw: Math.PI - 0.1 }, [0, 0, 0], { lookOffset: [0, 0, 0], offset: [1, 0, -50] })
    assert.ok(Math.abs(wrap.sample(1).yaw - wrap.sample(0).yaw) < 0.2, 'crossing ±180° travels the short way')
  })

  check('the podium camera orbits only while the mouse button is held, not on hover', () => {
    const listeners = new Map()
    const saved = { add: globalThis.addEventListener, remove: globalThis.removeEventListener }
    globalThis.addEventListener = (type, fn) => listeners.set(type, fn)
    globalThis.removeEventListener = (type) => listeners.delete(type)
    try {
      const canvas = { style: {}, setPointerCapture() {} }
      const calls = []
      const detach = attachOrbitControls(canvas, { orbit: (o) => { calls.push(o); return {} } }, true)
      const ev = (type, extra) => listeners.get(type)({ target: canvas, pointerId: 1, pointerType: 'mouse', button: 0,
        shiftKey: false, preventDefault() {}, stopImmediatePropagation() {}, ...extra })
      ev('pointermove', { clientX: 10, clientY: 10, movementX: 40, movementY: 20 })
      assert.equal(calls.length, 0, 'hovering the canvas must not turn the camera')
      ev('pointerdown', { clientX: 10, clientY: 10 })
      ev('pointermove', { clientX: 30, clientY: 14, movementX: 20, movementY: 4 })
      assert.ok(calls.some((o) => o.dAzimuthDeg > 0), 'a held drag orbits')
      ev('pointerup', {})
      const afterDrag = calls.length
      ev('pointermove', { clientX: 60, clientY: 20, movementX: 30, movementY: 6 })
      assert.equal(calls.length, afterDrag, 'after release, hover is still ignored')
      detach()
    } finally { globalThis.addEventListener = saved.add; globalThis.removeEventListener = saved.remove }
  })

  check('the projected car centre clears the inspector and the mobile camera strip', () => {
    const { tanHalf, pan } = podiumFrame(1440, 810, 0.38, { right: 328, clear: 0 })
    assert.ok(Math.abs((1440 - 810 * Math.tan(pan) / tanHalf) / 2 - (1440 - 328) / 2) < 1)
    assert.ok((1440 - 328) * tanHalf / 810 >= 0.68)
    // A phone's canvas reaches above the window by the shelf, so its middle is the middle of the clear part.
    assert.match(PODIUM_STYLE, /html\[data-vx-hwui="1"\][^{]*canvas:first-of-type \{\s*top: calc\(-1 \* var\(--podium-shelf, 0px\)\);\s*height: calc\(var\(--app-h, 100dvh\) \+ var\(--podium-shelf, 0px\)\);/)
  })

  check('opening the phone shelf keeps the car in proportion and its size (#2324)', () => {
    for (const [w, h, shelf] of [[390, 677, 366], [390, 844, 454], [360, 560, 305]]) {
      const closed = podiumFrame(w, h, 0.38), open = podiumFrame(w, h + shelf, 0.38, { right: 0, clear: h - shelf })
      // Off the lens's axis a flat picture stretches what it shows by 1 / cos of the angle.
      assert.ok(!('tilt' in open) && open.pan === 0, 'the car stays on the axis of the lens')
      const perPixel = (f, tall) => f.tanHalf / tall
      assert.ok(Math.abs(perPixel(open, h + shelf) / perPixel(closed, h) - 1) < 1e-9, `${w}x${h}: the car changed size`)
    }
  })

  check('the podium offers the same lights in the same order as the IDE', () => {
    assert.deepEqual([...podiumSceneOptions().matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)].map((m) => m.slice(1)), STUDIO_LIGHT_PRESETS.map((p) => [p.id, p.label]))
    for (const p of STUDIO_LIGHT_PRESETS) assert.doesNotMatch(`${p.label} ${p.description}`, /nfs|need for speed/i, p.id)
  })

  check('the podium shares v1 Vermilion hardware, the 6 real paint finishes (no Factory), the curated Paint & Finish selector, and non-overlapping mobile header (#1335, #1359)', () => {
    assert.deepEqual(FINISHES.map(([, n]) => n), ['Gloss', 'Metallic', 'Pearl', 'Satin', 'Matte', 'Brushed'])
    const html = paintPickerHtml({ name: 'podium', swatches: true })
    assert.doesNotMatch(html, /factory/i)
    assert.doesNotMatch(html, /Custom Colour/)
    assert.match(html, /Paint &amp; Finish/)
    assert.doesNotMatch(PODIUM_STYLE, /--vx-hw-cyan|#6ef7e6/i)
    assert.match(PODIUM_STYLE, /--vx-vermilion/)
    assert.match(PODIUM_STYLE, /#podium-header\s*\{[^}]*display:\s*flex/)
    assert.match(PODIUM_STYLE, /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*#podium-name\s*\{[^}]*position:\s*static/)
  })

  check('podium/build.mjs writes the page, the podium entry before main, the workbench chunks and the car', () => {
    const out = join(work, 'site')
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim()
    const second = join(work, 'second')
    copyCar(join(bake, 'car.json'), second)
    writeFileSync(join(second, 'car.json'), JSON.stringify({ ...doc, name: 'Second Car' }))
    execFileSync(process.execPath, ['podium/build.mjs', '--car', join(bake, 'car.json'), '--car', join(second, 'car.json'), '--out', out, '--branch', 'test-branch'], { cwd: here, stdio: ['ignore', 'ignore', 'pipe'] })
    const html = readFileSync(join(out, 'index.html'), 'utf8')
    const record = JSON.parse(/<script type="application\/json" id="podium">([^<]*)<\/script>/.exec(html)[1])
    assert.equal(record.commit, commit)
    assert.equal(record.branch, 'test-branch')
    assert.equal(record.car, 'car/car.json')
    assert.equal(record.carName, 'Test Car')
    assert.deepEqual(record.cars.map((model) => model.carName), ['Test Car', 'Second Car'])
    for (const model of record.cars) {
      assert.equal(JSON.parse(readFileSync(join(out, model.car), 'utf8')).name, model.carName)
      assert.ok(existsSync(join(out, model.car, '..', maskName)))
    }
    assert.equal(record.index, undefined)
    const podium = html.indexOf('src="./assets/podium-'), main = html.indexOf('<script type="module" src="./assets/main-')
    assert.ok(podium > 0 && main > podium, 'the podium entry runs before main')
    assert.doesNotMatch(html, /src="\/page\/main\.ts"/)
    assert.deepEqual(readdirSync(join(out, 'page/brands')).sort(), readdirSync(join(here, 'page/brands')).sort())
    assert.deepEqual(readdirSync(join(out, 'assets/wheels')).sort(), readdirSync(join(here, 'page/wheels')).sort())
    for (const stroke of ['press', 'release']) {
      assert.ok(existsSync(join(out, 'assets/audio', stroke + '.wav')))
    }
    const assets = readdirSync(join(out, 'assets'))
    for (const chunk of [/^c-workbench-[0-9a-f]{8}\.js$/, /^c-workbench-vehicle-[0-9a-f]{8}\.js$/, /^c-podium-ui-[0-9a-f]{8}\.js$/, /^core-[0-9a-f]{8}\.wasm$/]) {
      assert.ok(assets.some((f) => chunk.test(f)), `assets/ has ${chunk}`)
    }
    assert.ok(existsSync(join(out, 'car', meshName)) && existsSync(join(out, 'car', maskName)))
    assert.equal(JSON.parse(readFileSync(join(out, 'build.json'), 'utf8')).commit, commit)
    // What a visitor reads in the podium's controls and the light rigs' names.
    const scripts = assets.filter((f) => f.endsWith('.js')).map((f) => [f, readFileSync(join(out, 'assets', f), 'utf8')])
    for (const word of ['Night Garage', 'Heat Neon', 'Palm Split']) assert.ok(scripts.some(([, text]) => text.includes(word)), word)
    // Nothing the page ships names the game the scenes nod to: not a label, not a shader's comment (only the ids, nfs-*).
    for (const [f, text] of scripts) assert.doesNotMatch(text.replace(/nfs-(white|neon|cyber)/g, ''), /\bnfs\b|need for speed/i, f)
  })
} finally {
  rmSync(work, { recursive: true, force: true })
}
if (failures.length) { console.error(`podium: ${failures.length} failed`); process.exit(1) }
console.log('podium: all passed')
