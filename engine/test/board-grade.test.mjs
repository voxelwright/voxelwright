import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const board = mkdtempSync(join(tmpdir(), 'voxelwright-board-'))
after(() => rmSync(board, { recursive: true, force: true }))
const replyFile = join(board, 'reply.json')
const keyFile = join(board, 'judge-key.json')
const key = { town: 'A', light: 'B', rubble: 'A', water: 'B', glass: 'A', rain: 'B' }
const rows = [
  { key: 'town', a: 4.1, b: 2.1, lack: 'Window detail' },
  { key: 'light', a: 10, b: 8, lack: 'Shadows' },
  { key: 'rubble', a: 1, b: 2.5, lack: 'Small pieces' },
  { key: 'water', void: 'A', reason: 'Only dry ground is visible in A' },
  { key: 'glass', void: 'A', reason: 'The frame cuts off the glass in A' },
  { key: 'rain', void: 'both', reason: 'Both streets are dry' },
]
const run = (replySource, sideKey = key) => {
  writeFileSync(replyFile, replySource)
  writeFileSync(keyFile, JSON.stringify(sideKey))
  return spawnSync(process.execPath, [fileURLToPath(new URL('./versus.mjs', import.meta.url)), '--out', board, '--grade', replyFile],
    { encoding: 'utf8', timeout: 5000 })
}
test('grades a saved anonymous return with both side orientations, fractional scores and voids', () => {
  const summary = 'The subjects are clearer in several frames.'
  const result = run(JSON.stringify({ rows, summary }))
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { summary, rows: [
    { key: 'town', state: 'ahead', ours: 4.1, theirs: 2.1, lack: rows[0].lack },
    { key: 'light', state: 'behind', ours: 8, theirs: 10, lack: rows[1].lack },
    { key: 'rubble', state: 'level', ours: 1, theirs: 2.5, lack: rows[2].lack },
    { key: 'water', state: 'void', missing: 'theirs', reason: rows[3].reason },
    { key: 'glass', state: 'void', missing: 'ours', reason: rows[4].reason },
    { key: 'rain', state: 'void', missing: 'both', reason: rows[5].reason },
  ] })
  assert.deepEqual(readdirSync(board).sort(), ['judge-key.json', 'reply.json'])
})
for (const [label, input, message] of [
  ['missing row', rows.slice(1), /expected 6 judge rows, got 5/],
  ['extra row', [...rows, { ...rows[0], key: 'extra' }], /expected 6 judge rows, got 7/],
  ['reordered rows', [rows[1], rows[0], ...rows.slice(2)], /row 1: expected key "town", got "light"/],
  ['duplicate row', [rows[0], rows[0], ...rows.slice(2)], /row 2: expected key "light", got "town"/],
  ['unknown row', [{ ...rows[0], key: 'other' }, ...rows.slice(1)], /row 1: expected key "town", got "other"/],
  ['score below range', [{ ...rows[0], a: 0.5 }, ...rows.slice(1)], /numbers from 1 to 10/],
  ['score above range', [{ ...rows[0], b: 10.5 }, ...rows.slice(1)], /numbers from 1 to 10/],
  ['score as text', [{ ...rows[0], b: '7' }, ...rows.slice(1)], /numbers from 1 to 10/],
  ['judge-supplied state', [{ ...rows[0], state: 'ahead' }, ...rows.slice(1)], /scored rows need only/],
  ['void mixed with scores', [{ ...rows[0], void: 'A', reason: 'Empty' }, ...rows.slice(1)], /void rows need only/],
  ['void with unknown side', [{ key: 'town', void: 'C', reason: 'Empty' }, ...rows.slice(1)], /void rows need only/],
  ['void with blank reason', [{ key: 'town', void: 'A', reason: ' ' }, ...rows.slice(1)], /void rows need only/],
]) {
  test(`rejects ${label}`, () => {
    const result = run(JSON.stringify({ rows: input }))
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, message)
  })
}
test('rejects a malformed return and unusable side keys', () => {
  for (const [source, sideKey, message] of [
    ['{', key, /invalid JSON/],
    [JSON.stringify({ rows }), {}, /no rows to grade/],
    [JSON.stringify({ rows }), { ...key, town: 'ours' }, /invalid entry for row "town"/],
  ]) {
    const result = run(source, sideKey)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, message)
  }
})
