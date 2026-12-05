// The hosted Car Podium (studio.voxelwright.world): what podium/build.mjs takes of a baked car, the folder it writes,
// how Settings orders branches and commits (page/podium-ui.ts), and that the scenes a visitor sees are the garage rigs
// named as a nod. Node only: the page itself is opened by hand or on a GPU host (guide/studio.md).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { carSidecars, copyCar } from '../podium/build.mjs'
import { PODIUM_SCENES, branchesOf, buildsOn } from '../page/podium-ui.ts'
import { STUDIO_LIGHT_PRESETS } from '../page/workbench-lights.ts'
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

  check('Settings lists the branch with the newest build first, and its commits newest first', () => {
    const b = (commit, branch, publishedAt) => ({ commit: commit.repeat(40).slice(0, 40), branch, subject: '', date: '', publishedAt, carName: 'K3', path: '/' })
    const index = { version: 1, latest: '', builds: [b('a', 'main', '2026-12-01'), b('b', 'feature/podium', '2026-12-04'), b('c', 'main', '2026-12-03'), b('d', 'feature/podium', '2026-12-02')] }
    assert.deepEqual(branchesOf(index), ['feature/podium', 'main'])
    assert.deepEqual(buildsOn(index, 'main').map((x) => x.commit[0]), ['c', 'a'])
    assert.deepEqual(buildsOn(index, 'feature/podium').map((x) => x.commit[0]), ['b', 'd'])
    assert.deepEqual(buildsOn(index, 'gone'), [])
  })
  check('the scenes are the three garage rigs, and nothing a visitor reads says NFS', () => {
    assert.deepEqual([...PODIUM_SCENES], ['nfs-white', 'nfs-neon', 'nfs-cyber'])
    for (const p of STUDIO_LIGHT_PRESETS) assert.doesNotMatch(`${p.label} ${p.description}`, /nfs|need for speed/i, p.id)
  })

  check('podium/build.mjs writes the page, the podium entry before main, the workbench chunks and the car', () => {
    const out = join(work, 'site')
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim()
    execFileSync(process.execPath, ['podium/build.mjs', '--car', join(bake, 'car.json'), '--out', out, '--branch', 'test-branch', '--index', '/index.json'], { cwd: here, stdio: ['ignore', 'ignore', 'pipe'] })
    const html = readFileSync(join(out, 'index.html'), 'utf8')
    const record = JSON.parse(/<script type="application\/json" id="podium">([^<]*)<\/script>/.exec(html)[1])
    assert.equal(record.commit, commit)
    assert.equal(record.branch, 'test-branch')
    assert.equal(record.car, 'car/car.json')
    assert.equal(record.carName, 'Test Car')
    assert.equal(record.index, '/index.json')
    const podium = html.indexOf('src="./assets/podium-'), main = html.indexOf('<script type="module" src="./assets/main-')
    assert.ok(podium > 0 && main > podium, 'the podium entry runs before main')
    assert.doesNotMatch(html, /src="\/page\/main\.ts"/)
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
