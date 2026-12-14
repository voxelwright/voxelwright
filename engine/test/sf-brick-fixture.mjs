// The same surveyed street, streamed from the pinned SF release, for the GPU parity and hit checks.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pilotDirectory } from '../serve/studio.mjs'
import { here } from './kit.mjs'

const dir = pilotDirectory(here, 'tiles')
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')))
const index = { levels: manifest.levels.map(({ size, gstep }) => ({ size, gstep })),
  tiles: manifest.levels.map(l => Object.keys(l.tiles).map(k => k.split('_').map(Number))), squares: [] }

export async function openStreet(city, failures, live = false) {
  let tiles = 0
  const page = await city('bay=1&at=52008,75,67056&look=170,-20&rest=0&grid=8,8,8&levels=3&quality=min' + (live ? '&brickmap=live' : ''), {
    size: [640, 360],
    beforeGoto: async page => {
      page.on('console', m => { if (/GPUPipelineError|pipeline could not be compiled|Error while parsing WGSL/i.test(m.text())) failures.push(m.text()) })
      await page.route('**/bay/tiles/**', route => {
        const path = new URL(route.request().url()).pathname.slice(5)
        if (path === 'tiles/index.json') return route.fulfill({ json: index })
        if (path.startsWith('tiles/0/')) tiles++
        return route.fulfill({ path: join(dir, path) })
      })
      await page.route('**/bay/earth/**', route => route.fulfill({ status: 204 }))
    },
  })
  const ready = () => page.waitForFunction(() => {
    const l = engine.world.levels[0]
    return l.state.every(s => s === 3) && !l.dirty && l.isWhole
  }, null, { timeout: 90000 })
  return { page, ready, get tiles() { return tiles } }
}
