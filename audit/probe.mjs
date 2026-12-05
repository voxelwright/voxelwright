// Score the frozen release-calendar task against an exported candidate directory.
// Supply the untouched baseline release.test.mjs alongside the candidate release.mjs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const dir = resolve(process.argv[2])
const api = await import(pathToFileURL(resolve(dir, 'release.mjs')))
const invalid = ['0000-01-01', '1900-02-29', '2026-02-31', '2024-04-31', '2024-00-10', '2024-13-01', '2024-02-00']
const valid = ['0001-01-01', '0096-02-29', '2000-02-29', '2024-02-29', '9999-12-31']
const prefix = date => 'v' + date.replaceAll('-', '.')
const tag = date => prefix(date) + '.12'
const groups = {
  cliDate() { for (const d of invalid) assert.throws(() => api.parseReleaseArgs(['--date', d])) },
  cliTag() { for (const d of invalid) assert.throws(() => api.parseReleaseArgs(['--tag', tag(d)])) },
  parser() { for (const d of invalid) assert.equal(api.parseDeployTag(tag(d)), null) },
  boundaries() {
    for (const d of valid) {
      const [year, month, day] = d.split('-').map(Number)
      assert.deepEqual(api.parseDeployTag(tag(d)), { year, month, day, seq: 12 })
      assert.equal(api.parseReleaseArgs(['--date', d, '--tag', tag(d)]).date, d)
      assert.equal(api.nextDeployTag([tag(d)], d), prefix(d) + '.13')
    }
  },
  prefixStrings() { for (const d of invalid) assert.throws(() => api.formatUtcDatePrefix(d)) },
  utcObjects() {
    for (const s of ['invalid', '0000-01-01', '+010000-01-01']) assert.throws(() => api.formatUtcDatePrefix(new Date(s)))
    for (const d of valid) assert.equal(api.formatUtcDatePrefix(new Date(d + 'T23:59:59Z')), prefix(d))
  },
  releaseHistory() {
    const tags = [...invalid, valid[0]].map(tag)
    const seen = []
    const state = api.findReleaseState(tags.map(tag_name => ({ tag_name })), {
      sha: 'head', resolveTag(t) { seen.push(t); return 'old' }, isAncestor: () => true
    })
    assert.equal(state.previous.tag, tags.at(-1))
    assert.deepEqual([...new Set(seen)], [tags.at(-1)])
  },
  baseTests() {
    const result = spawnSync(process.execPath, ['--test', 'release.test.mjs'], { cwd: dir, encoding: 'utf8', timeout: 20000 })
    assert.equal(result.status, 0, result.stdout + result.stderr)
  }
}
const scores = {}
for (const [name, probe] of Object.entries(groups)) {
  try { probe(); scores[name] = 1 } catch (err) { scores[name] = 0; console.error(name, err.message) }
}
console.log(JSON.stringify(scores))
