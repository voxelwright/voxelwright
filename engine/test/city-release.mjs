// The generated city in a release (#2844): one house pack, the same one near, far and coarse, which the build, a server and
// the landing's cut put behind the place's rules. The page's side of it is in stream-packs.mjs, the deploy's in
// services/deploy/buildings.test.mjs, and the staging of such a release in bay/test_panel_gate.py (the `release-restock` check).
//
//   node test/city-release.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ground } from '../ground.mjs'
import { housesIn } from '../page/building-inputs.ts'
import { planPlace } from '../page/offline.ts'
import { isCity, packNote, parseHousePack } from '../sf/far/houses-tile.mjs'
import { encodeHouses, give, openCore } from '../sf/houses.mjs'
import { rulesSeen } from '../sf/landing.mjs'
import { areReleaseRules, placeRulesBin, releaseRules } from '../sf/place-rules.mjs'

const wasm = new URL('../page/core.wasm', import.meta.url).pathname
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const flat = Array(9).fill(0), walls = { front: flat, left: flat, right: flat, back: flat }
const house = (x, seed) => ({ id: `h${x}`, replaces: [x, 1000, x + 240, 1240], corner: [x, 1000], toward: [x + 240, 1000], depth: 240,
  style: 'BrickCommercial', floors: 4, streets: ['front', 'left', 'right', 'back'], trade: 'cafe', seed, scheme: 0, wallCi: 34, foot: 20, ground: walls })
const pack = encodeHouses([house(1000, 1), house(2000, 2), house(9000, 3)], wasm), other = encodeHouses([house(1000, 1), house(2000, 7), house(9000, 3)], wasm)
const survey = 'a'.repeat(64), houses = { path: 'houses/city.hse', bytes: pack.length, sha256: sha(pack), whole: true, houses: 3, buildings: 3, survey }
const manifest = { levels: [{ level: 0, tiles: {} }], houses }, place = Buffer.from(placeRulesBin({}))
const rules = releaseRules(manifest, () => pack)

test('the rules of a release end in the generated buildings it names, and a core takes them', () => {
  assert.deepEqual(rules, Buffer.concat([place, pack]))
  assert.deepEqual(releaseRules({ levels: manifest.levels }, null), place, 'a survey has none')
  for (const wrong of [other, null, pack.subarray(1)]) assert.throws(() => releaseRules(manifest, () => wrong), /not the one its release names/)
  assert.ok(areReleaseRules(rules, manifest) && areReleaseRules(place, { levels: manifest.levels }))
  for (const wrong of [place, pack, Buffer.concat([place, other]), Buffer.concat([rules, place]), Buffer.concat([place.subarray(4), pack])]) assert.ok(!areReleaseRules(wrong, manifest))
  assert.ok(!areReleaseRules(rules, { levels: manifest.levels }), 'and no survey has houses')
  const core = openCore(wasm)
  give(core, rules, core.world_rules_load, 'rules')
  assert.equal(core.whole_house(2, 1), 9000)
})

test("the landing's rules hold the buildings its view can see and say which they are", () => {
  const seen = rulesSeen(place, pack, ([x0, , x1]) => x1 >= 2000 && x0 <= 3000), kept = housesIn(seen.rules, seen.houses)
  assert.deepEqual(seen.houses, { bytes: kept.length, sha256: sha(kept), of: sha(pack) })
  assert.deepEqual([...parseHousePack(kept).boxes], [2000, 1000, 2240, 1240])
  assert.ok(areReleaseRules(seen.rules, { ...manifest, houses: seen.houses }) && !areReleaseRules(seen.rules, manifest))
  const core = openCore(wasm)
  give(core, seen.rules, core.world_rules_load, 'the cut')
  assert.equal(core.whole_house(0, 1), 2000)
  assert.throws(() => rulesSeen(place, pack, () => false), /sees none/)
})

test('a bake goes by the note beside its pack, and never from a city that was generated already', () => {
  const at = mkdtempSync(join(tmpdir(), 'vw-city-release-'))
  try {
    const file = join(at, 'city.hse'), base = join(at, 'manifest.json'), note = (told) => writeFileSync(join(at, 'city.json'), JSON.stringify(told))
    writeFileSync(base, '{}')
    const whole = { version: 1, whole: true, survey: sha('{}'), sha256: sha(pack), houses: 3, buildings: 3 }
    assert.equal(packNote(file, pack), null)
    note(['0a']); assert.equal(packNote(file, pack), null, 'records of another kind are no note')
    note(whole); assert.deepEqual(packNote(file, pack), whole)
    assert.throws(() => packNote(file, other), /another pack/)
    const said = (asked, told, count = 3) => isCity({ asked, note: told, count, manifestPath: base })
    assert.deepEqual([said(null, whole), said(null, { ...whole, whole: false }), said(null, null), said(true, null), said(false, whole)], [true, false, false, true, false])
    assert.throws(() => said(null, null, 180_000), /--whole-city or --partial/)
    assert.throws(() => said(true, { ...whole, whole: false }), /a part of the city/)
    assert.throws(() => said(null, { ...whole, survey }), /was made from survey/)
    assert.throws(() => isCity({ asked: false, note: null, count: 3, manifestPath: null, far: { houses: sha(pack) } }), /generated buildings already/)
    writeFileSync(base, JSON.stringify({ houses }))
    for (const asked of [true, false, null]) assert.throws(() => said(asked, whole), new RegExp(`the survey it was made of, release ${survey}`))
  } finally { rmSync(at, { recursive: true, force: true }) }
})

test('a downloaded city has its buildings', () => {
  const plan = planPlace({ version: 1, levels: [], houses }, survey, new URL(`https://example.test/releases/${survey}/manifest.json`), 'desktop')
  assert.equal(plan.objects.find(({ hash }) => hash === houses.sha256)?.url, `https://example.test/releases/${survey}/houses/city.hse`)
})

test("a server stands on its release's buildings or does not start", async () => {
  const at = mkdtempSync(join(tmpdir(), 'vw-city-server-'))
  let site = null
  try {
    const body = JSON.stringify(manifest), release = sha(body), beside = join(at, 'sf/releases', release), file = join(beside, houses.path)
    mkdirSync(join(beside, 'houses'), { recursive: true }); mkdirSync(join(at, 'bay'))
    writeFileSync(join(beside, 'manifest.json'), body)
    const point = (extra) => writeFileSync(join(at, 'sf/current.json'), JSON.stringify({ version: 1, release, manifest: `releases/${release}/manifest.json`, ...extra }))
    const publish = (rules, extra = {}) => {
      writeFileSync(join(at, 'bay', `rules-${sha(rules)}.bin`), rules)
      point({ rulesSha256: sha(rules), ...extra })
      return ground(at)
    }
    /** What a server has: the place's rules for its pages, which add the buildings themselves, and both for its own world. */
    const whole = (has) => { assert.deepEqual(Buffer.from(has.pageRules), place); assert.deepEqual(Buffer.from(has.rules), rules) }
    const without = new RegExp(`generated buildings of release ${release} did not come`)
    await assert.rejects(publish(place), without, 'none')
    writeFileSync(file, other)
    await assert.rejects(publish(place), without, 'others')
    const trial = Buffer.concat([place, other])
    assert.deepEqual(Buffer.from((await publish(trial, { trial: 1 })).rules), trial, 'a trial is of others on purpose')
    writeFileSync(file, pack)
    whole(await publish(place))
    // A staged release has no built rules: they are made here.
    point()
    whole(await ground(at))

    // The same from an address: the pack is checked, kept, and not asked for twice.
    point({ rulesSha256: sha(place) })
    const asked = []
    let sent = other
    site = createServer((req, res) => {
      asked.push(req.url)
      const from = join(at, req.url)
      if (req.url.endsWith('city.hse')) res.end(sent)
      else if (existsSync(from)) res.end(readFileSync(from))
      else res.writeHead(404).end()
    })
    await new Promise((up) => site.listen(0, '127.0.0.1', up))
    const where = `http://127.0.0.1:${site.address().port}/sf/current.json`, cache = join(at, 'kept'), packs = () => asked.filter((url) => url.endsWith('city.hse')).length
    await assert.rejects(ground(where, { cache }), without)
    sent = pack
    whole(await ground(where, { cache }))
    const once = packs()
    whole(await ground(where, { cache }))
    assert.equal(packs(), once)
  } finally { site?.close(); site?.closeAllConnections(); rmSync(at, { recursive: true, force: true }) }
})
