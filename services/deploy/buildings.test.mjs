// Only the pinned city with this checkout's rules and its own generated buildings leaves this machine (buildings.ts,
// #2844). In a checkout of its own with a made-up pin; no network, no engine core, no city data.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { brotliCompressSync } from 'node:zlib'
import { placeRulesBin } from '../../engine/sf/place-rules.ts'

const here = import.meta.dirname, repo = join(here, '..', '..')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))

/** `city`: the generated buildings its release holds (#2844). */
function checkout(t, city = null) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-buildings-test-')), root = join(dir, 'checkout'), home = join(dir, 'home'), deploy = join(root, 'services', 'deploy'), sf = join(root, 'engine', 'sf')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (path, bytes) => { const file = join(dir, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); return file }
  // This checkout's own files, with a pin of its own.
  mkdirSync(deploy, { recursive: true }); mkdirSync(sf, { recursive: true })
  for (const name of ['assemble.ts', 'buildings.ts', 'data.ts', 'publish.sh', 'carry.ts', 'landing.ts', 'public-routes.ts', 'world-launch.ts', 'worker.ts', 'access.ts', 'feedback-store.ts', 'jev-classifier.ts', 'encoding.ts', 'not-found.ts']) copyFileSync(join(here, name), join(deploy, name))
  symlinkSync(join(repo, 'services', 'site'), join(root, 'services', 'site'))
  for (const name of readdirSync(join(repo, 'engine'))) if (name !== 'sf') symlinkSync(join(repo, 'engine', name), join(root, 'engine', name))
  for (const name of readdirSync(join(repo, 'engine', 'sf'))) if (name !== 'pilot') symlinkSync(join(repo, 'engine', 'sf', name), join(sf, name))
  const manifest = { version: 1, frame: '10n4250', levels: [{ tiles: {} }], names: {}, ...(city ? { houses: { path: 'houses/city.hse', bytes: city.length, sha256: sha(city), whole: true, houses: 2, buildings: 2, survey: sha('survey') } } : {}) }
  const pin = sha(JSON.stringify(manifest))
  put('checkout/engine/sf/pilot/current.json', JSON.stringify({ version: 1, release: pin, manifest: `releases/${pin}/manifest.json` }))
  /**
   * A build of the city as sf/build.ts leaves it. `rules` and `seen` are other rules and the few buildings of its landing,
   * `view` and `mark` change its landing's view and its pointer, and `rebuilt` makes it a city of an older build, with a
   * selection of rebuilt buildings bound to its manifest.
   */
  const build = (name, { rules = null, seen = null, view = {}, mark = {}, rebuilt = false } = {}) => {
    const pack = rules ?? Buffer.from(placeRulesBin({})), told = JSON.stringify(rebuilt ? { ...manifest, buildings: { version: 1, source: pin } } : manifest), release = sha(told)
    const pointer = { version: 1, release, manifest: `releases/${release}/manifest.json`, ...mark, rulesSha256: sha(pack), ...(rebuilt ? { buildings: 1 } : {}) }
    put(`${name}/sf/${pointer.manifest}`, told)
    if (city) put(`${name}/sf/releases/${release}/houses/city.hse`, city)
    put(`${name}/bay/rules-${sha(pack)}.bin`, pack)
    put(`${name}/sf/current.json`, JSON.stringify(pointer))
    put(`${name}/sf/index.html`, '<html></html>')
    // Of a generated city the landing has the few buildings it can see (sf/landing.ts `rulesSeen`).
    const own = seen ? Buffer.concat([placeRulesBin({}), seen]) : pack
    put(`${name}/landing/view-0a.json`, JSON.stringify({ realm: { pinned: { ...pointer, rulesSha256: sha(own), ...view }, bay: seen ? { houses: { bytes: seen.length, sha256: sha(seen), of: sha(city) } } : {} } }))
    put(`${name}/landing/bay/rules-${sha(own)}.bin.br`, brotliCompressSync(own))
    put(`${name}/landing/current.json`, JSON.stringify(rebuilt ? pointer : { version: 1, release, manifest: pointer.manifest }))
    put(`${name}/landing/${pointer.manifest}`, told)
    return { out: join(dir, name), pointer }
  }
  /** That build as deploy/assemble.ts lays it out: sf/ at the root, and binary files as their Brotli copies alone. */
  const assembled = (name, out) => {
    const world = join(deploy, name)
    cpSync(join(out, 'sf'), world, { recursive: true }); cpSync(join(out, 'bay'), join(world, 'bay'), { recursive: true })
    for (const e of readdirSync(world, { recursive: true, withFileTypes: true })) {
      const file = join(e.parentPath, e.name)
      if (e.isFile() && /\.bin$|manifest\.json$/.test(e.name)) writeFileSync(`${file}.br`, brotliCompressSync(readFileSync(file)))
      if (e.isFile() && /\.bin$/.test(e.name)) rmSync(file)
    }
    return world
  }
  const env = { PATH: process.env.PATH, HOME: home }
  const run = (script, ...args) => { const r = spawnSync(process.execPath, [join(root, script), ...args], { encoding: 'utf8', env, cwd: root }); return { ok: r.status === 0, said: r.stdout.trim(), why: r.stderr } }
  const check = (...folder) => run('services/deploy/buildings.ts', 'check', ...folder)
  const refused = (r, why) => { assert.equal(r.ok, false, r.said); assert.match(r.why, why) }
  return { dir, root, env, deploy, pin, put, build, assembled, run, check, refused }
}

test('only the pinned city with the rules of this checkout passes', (t) => {
  const c = checkout(t), plain = c.build('plain'), rebuilt = c.build('rebuilt', { rebuilt: true })
  for (const folder of [plain.out, c.assembled('dist-world', plain.out), join(plain.out, 'landing')]) assert.equal(c.check(folder).said, `${c.pin} releases/${c.pin}/manifest.json`)
  for (const folder of [rebuilt.out, join(rebuilt.out, 'landing')]) c.refused(c.check(folder), /which nothing ships/)
  // A landing whose manifest is another city's.
  c.put('stale/current.json', JSON.stringify(plain.pointer))
  c.refused(c.check(join(c.dir, 'stale')), /lacks the manifest/)
  c.put(`stale/${plain.pointer.manifest}`, '{}')
  c.refused(c.check(join(c.dir, 'stale')), /is not the release it names/)
  // Another release, whole, but not the pinned one.
  const next = JSON.stringify({ ...json(join(plain.out, 'sf', plain.pointer.manifest)), names: { a: 1 } })
  c.put(`next/releases/${sha(next)}/manifest.json`, next)
  c.put('next/current.json', JSON.stringify({ version: 1, release: sha(next), manifest: `releases/${sha(next)}/manifest.json` }))
  c.refused(c.check(join(c.dir, 'next')), /not the pinned/)
  // A trial that marks nothing: other rules behind the same survey, in the build and in its landing.
  const houses = c.build('houses', { rules: Buffer.concat([placeRulesBin({}), Buffer.from('HSE1')]) })
  for (const folder of [houses.out, join(houses.out, 'landing')]) c.refused(c.check(folder), /other building rules/)
  for (const asked of [[], [plain.out, 'core.wasm']]) c.refused(c.check(...asked), /usage: /)
})

test('a generated city passes with the very buildings its release names, near and on the landing', (t) => {
  const all = Buffer.from('HSE1 a house for every building'), few = Buffer.from('HSE1 one house'), c = checkout(t, all), place = Buffer.from(placeRulesBin({}))
  const { check } = c, other = /other building rules/
  const { out } = c.build('city', { seen: few }), world = c.assembled('dist-world', out)
  for (const folder of [out, world, join(out, 'landing')]) assert.equal(check(folder).why, '')
  // Beside its tiles are the ones its release names, whole.
  const near = join(world, 'releases', c.pin, 'houses/city.hse')
  writeFileSync(near, 'HSE1 a house for other building'); c.refused(check(world), /lacks the generated buildings/)
  rmSync(near); c.refused(check(world), /lacks the generated buildings/)
  writeFileSync(`${near}.br`, brotliCompressSync(all)); assert.equal(check(world).why, '')
  // A trial, whatever its file is called: its rules hold houses themselves.
  for (const [name, rules] of [['others', Buffer.concat([place, Buffer.from('HSE1 a house for other building')])], ['twice', Buffer.concat([place, all])]]) c.refused(check(c.build(name, { rules, seen: few }).out), other)
  c.refused(check(c.build('trial', { seen: few, mark: { trial: 1 } }).out), other)
  // A landing is of this release, says which few it has and of which buildings, and has them.
  c.refused(check(join(c.build('old-view', { seen: few, view: { release: 'a'.repeat(64) } }).out, 'landing')), /names another city/)
  c.refused(check(join(c.build('trial-view', { seen: few, view: { trial: 1 } }).out, 'landing')), other)
  c.refused(check(join(c.build('unsaid').out, 'landing')), other)
  const view = join(out, 'landing/view-0a.json'), told = json(view)
  for (const wrong of [{ sha256: sha('others') }, { of: sha('others') }]) {
    writeFileSync(view, JSON.stringify({ realm: { ...told.realm, bay: { ...told.realm.bay, houses: { ...told.realm.bay.houses, ...wrong } } } }))
    c.refused(check(join(out, 'landing')), other)
  }
})

test('the deploy job covers the engine files used to check cities', () => {
  const workflow = readFileSync(join(repo, '.github/workflows/check.yml'), 'utf8')
  const filter = workflow.match(/emit deploy "\$\(match '([^']+)'/)
  assert.ok(filter, 'missing deploy job path filter')
  const paths = new Set(['engine/sf/build.ts', 'engine/sf/landing.ts', 'engine/sf/heroes.json', 'engine/sf/landmarks/landmarks.bin.br'])
  for (const name of ['buildings.ts', 'buildings.test.mjs']) {
    const text = readFileSync(join(here, name), 'utf8')
    for (const [, file] of text.matchAll(/(?:from |import\()'\.\.\/\.\.\/(engine\/[^']+)'/g)) paths.add(file)
  }
  for (const file of paths) assert.match(file, new RegExp(filter[1]))
})

test('a city with a selection of rebuilt buildings is not assembled: not the world, nor the landing of a site alone', (t) => {
  const c = checkout(t), plain = c.build('plain'), rebuilt = c.build('rebuilt', { rebuilt: true })
  for (const path of ['index.html', 'blog/vendor/shell.json']) c.put(`site/${path}`, '{}')
  const assemble = ({ out }, ...more) => c.run('services/deploy/assemble.ts', '--realm', out, '--site', join(c.dir, 'site'), ...more), stopped = /has rebuilt buildings, which nothing ships/
  for (const more of [[], ['--world-only'], ['--site-only'], ['--dev']]) c.refused(assemble(rebuilt, ...more), stopped)
  assert.doesNotMatch(assemble(plain, '--site-only').why, stopped)
  // A cached landing alone is what a site deploy has.
  rmSync(join(rebuilt.out, 'sf'), { recursive: true })
  c.refused(assemble(rebuilt, '--site-only'), stopped)
  assert.deepEqual(readdirSync(c.deploy).filter((name) => name.startsWith('dist')), [])
})

test('publish.sh uploads the pinned city and no other, in the world or behind the site', (t) => {
  const c = checkout(t), log = join(c.dir, 'log'), bin = join(c.dir, 'bin')
  for (const name of ['migrate.ts', 'blog-db.ts', 'landing-check.ts']) writeFileSync(join(c.deploy, name), '')
  // No network and no Cloudflare: each command only says what it was asked, and every address answers 200.
  const stub = (name, body) => { c.put(`bin/${name}`, `#!/bin/bash\necho "${name} $*" >> "${log}"\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  stub('npx', 'printf "Version(s):  (100%%) id\\n  Message:  commit\\n"'); stub('flock', 'shift; "$@"'); stub('sleep', '')
  stub('curl', 'while (( $# )); do case $1 in -o) o=$2 ;; -D) : > "$2" ;; esac; shift; done; [[ $o == /dev/null ]] || cp dist-world-dev/current.json "$o"; echo 200')
  const publish = (target) => {
    rmSync(log, { force: true })
    const r = spawnSync('bash', ['publish.sh', target], { cwd: c.deploy, encoding: 'utf8', env: { ...c.env, CI: 'true', GITHUB_ACTIONS: 'true', PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'x', GITHUB_SHA: 'commit', GITHUB_STEP_SUMMARY: join(c.dir, 'summary') } })
    return { ok: r.status === 0, said: r.stdout + r.stderr, log: existsSync(log) ? readFileSync(log, 'utf8') : '' }
  }
  const place = ({ out }) => {
    for (const name of ['dist', 'dist-world-dev']) rmSync(join(c.deploy, name), { recursive: true, force: true })
    c.assembled('dist-world-dev', out); cpSync(join(out, 'landing'), join(c.deploy, 'dist'), { recursive: true })
    c.put('checkout/services/deploy/dist/index.html', '<html data-view="/view-0a.json"></html>')
  }
  place(c.build('plain'))
  const world = publish('dev').log
  assert.ok(world.includes('npx cf deploy') && world.includes(`https://dev.voxels.world/releases/${c.pin}/manifest.json`))
  assert.ok(publish('site').log.includes('npx cf deploy'))
  place(c.build('rebuilt', { rebuilt: true }))
  for (const target of ['dev', 'site']) {
    const r = publish(target)
    assert.equal(r.ok, false); assert.match(r.said, /which nothing ships/); assert.doesNotMatch(r.log, /cf deploy/, 'stopped before the upload')
  }
})
