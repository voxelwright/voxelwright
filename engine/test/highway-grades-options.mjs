// A missing middle tile or cached graph once hid failures in the highway check.
// These fixtures stop before loading the Wasm core or any private city data.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const script = new URL('../sf/check-highway-grades.mjs', import.meta.url).pathname

function reject(args, message) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, message)
}

test('requires the actual kerb and bridge files and complete corridor', t => {
  const dir = mkdtempSync(join(tmpdir(), 'highway-grade-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, '0'))
  const args = ['--tiles', dir, '--graphs', dir, '--kerbs', 'kerbs.bin']
  reject(args, /--bridges together/)
  args.push('--bridges', 'bridges.bin')
  reject([...args, '--box', '523000,701500,526500,705000'], /full Hwy 101 corridor/)
  for (const x of [209, 210]) {
    for (let z = 280; z <= 284; z++) if (z !== 282) writeFileSync(join(dir, '0', x + '_' + z + '.bay'), '')
  }
  for (const x of [209, 210]) {
    reject(args, new RegExp('missing L0 tile ' + x + '_282'))
    writeFileSync(join(dir, '0', x + '_282.bay'), '')
  }
  reject(args, /missing corridor graph/)
  const graph = { roads: [], closed: [], pavements: [], crossings: [] }
  const write = () => {
    for (const square of ['551.7_4178.5', '551.7_4179.5']) writeFileSync(join(dir, square + '.json'), JSON.stringify(graph))
  }
  graph.roads.push({ id: '8915254/1/2', highway: 'motorway' })
  write()
  reject(args, /missing transport tags for 8915254/)
  Object.assign(graph.roads[0], { bridge: 'yes', tunnel: 'no', layer: '2' })
  graph.pavements.push({ id: '402330361/3/4', bridge: 'no', tunnel: 'no' })
  write()
  reject(args, /missing transport tags for 402330361/)
  graph.pavements[0].layer = '0'
  write()
  reject(args, /unverified transport survey/)
  graph.transportVersion = 1
  write()
  reject(args, /missing surveyed motorway viaduct or 22nd Street footbridge/)
})
