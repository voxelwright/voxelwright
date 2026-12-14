import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { DEFAULT_ACTIONS } from '../../../engine/page/actions.ts'

// Input keeps one always-handler per key. A second claim once stopped Enter opening the Make bar.
test('SF race keys do not replace another always-handler', () => {
  const sf = new URL('../places/sf/', import.meta.url)
  const boot = new URL('main/racing-boot.ts', sf)
  const source = readFileSync(boot, 'utf8')
  const match = source.match(/const RACE_ACTIONS = (\[[^\]]*\])/)
  assert.ok(match, 'race actions must be declared')
  const defaults = new Map(DEFAULT_ACTIONS.map(a => [a.id, a.defaultCode]))
  const keys = new Set(['F6'])
  for (const id of JSON.parse(match[1].replaceAll("'", '"'))) {
    assert.ok(defaults.has(id), `unknown race action ${id}`)
    keys.add(defaults.get(id))
  }
  assert.match(source, /\.always\('F6', raceKey\)/)
  assert.ok(keys.has('KeyR') && keys.has('KeyF'))
  const conflicts = []
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir)
      if (entry.isDirectory()) scan(url)
      else if (entry.name.endsWith('.ts')) {
        for (const [, code] of readFileSync(url, 'utf8').matchAll(/\.always\(['"]([A-Za-z0-9]+)['"]/g)) {
          if (url.href === boot.href && code === 'F6') continue
          if (keys.has(code)) conflicts.push(`${code} in ${url.pathname}`)
        }
      }
    }
  }
  scan(new URL('../../../engine/page/', import.meta.url))
  scan(sf)
  assert.deepEqual(conflicts, [])
})
