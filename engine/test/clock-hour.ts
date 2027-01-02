// With no hour set, every clock the player reads says the same (#3160): the phone and the car's screen said 12:00 while
// Settings said 13:30.
//
//   node --test test/clock-hour.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { clockHour, OWN_HOUR } from '../page/weather.ts'

const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

test('a clock with no hour set is at the hour of Settings\' slider', () => {
  // The slider puts the hour it is given on its nearest step (realm-ui/world.ts gives it `OWN_HOUR`).
  const step = Number(/step="([\d.]+)" aria-label="Time of day"/.exec(source('engine/page/realm-ui/markup.ts'))?.[1])
  assert.ok(step > 0, 'the slider\'s step is read')
  assert.equal(clockHour(null), Math.round(OWN_HOUR / step) * step)
  assert.equal(clockHour(undefined), clockHour(null))
  assert.equal(clockHour(0), 0, 'midnight is an hour')
  assert.equal(clockHour(7.3), 7.3)
})

test('the phone and the car\'s screen ask for it', () => {
  for (const [path, from] of [['games/voxels-world/places/sf/main/play-features.ts', 'phoneOs = createPhone({'], ['games/voxels-world/places/sf/main/map-nav.ts', "features.start('carplay', {"]]) {
    const all = source(path), at = all.indexOf(from)
    assert.ok(at > 0, `${from} is in ${path}`)
    assert.match(/\n\s+hour: (.*)/.exec(all.slice(at))![1], /^\(\) => clockHour\(/)
  }
})
