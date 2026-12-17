// Exercise the installed page and its workers in a fresh session, with no edits.
// node engine/bay/recon/check_pack.mjs <solids> <private pack output>
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { plain } from '../../player/serve.mjs'
import { launchChrome, still, turn } from '../../test/kit.mjs'

const json = file => JSON.parse(readFileSync(file, 'utf8'))

export async function checkCells(page, folder, out, entry) {
  const { origin, size, file, sort } = entry
  const { plan, runs, doorways = [] } = json(join(folder, file))
  // A round trip alone cannot catch the baker painting a pane steel or
  // overwriting trim with a footing. Compare retained cells to the input.
  const audit = readFileSync(join(out, sort + '.cells'))
  const [ox, oy, oz] = origin, [nx, , nz] = size, layer = nx * nz
  const index = (x, y, z) => x - ox + (z - oz) * nx + (y - oy) * layer
  const clear = new Set()
  for (const [x, z, bottom, top] of doorways) {
    for (let y = bottom; y < top; y++) clear.add(index(x, y, z))
  }
  for (let i = 0; i < runs.length; i += 5) {
    const [a, b, y, z, k] = runs.slice(i, i + 5)
    for (let x = a; x < b; x++) {
      const at = index(x, y, z)
      if (!k && !clear.has(at)) continue
      const got = audit.readUInt16LE(4 * layer + 2 * at)
      if (got && (!k || (got >> 8) !== (k >> 8) || ((k & 15) === 11 && got !== k))) {
        throw new Error(file + ' changed front at ' + [x, y, z] + ' from ' + k + ' to ' + got)
      }
    }
  }
  const path = '/audit-' + sort + '.cells'
  await page.route('**' + path, route => route.fulfill({ body: audit }), { times: 1 })
  const result = await page.evaluate(async ({ path, origin, size, plan }) => {
    const [ox, oy, oz] = origin, [nx, ny, nz] = size, layer = nx * nz
    const bytes = await (await fetch(path)).arrayBuffer()
    const ground = new Int32Array(bytes, 0, layer)
    const cells = new Uint16Array(bytes, layer * 4, layer * ny)
    const inside = new Uint8Array(layer)
    for (const [a, b, z] of plan) inside.fill(1, (z - oz) * nx + a - ox, (z - oz) * nx + b - ox)
    let solid = 0, air = 0
    for (let i = 0; i < layer; i++) {
      const x = ox + i % nx, z = oz + Math.floor(i / nx)
      for (let j = 0; j < ny; j++) {
        const y = oy + j, want = cells[i + j * layer]
        if (want) solid++
        else if (inside[i] && y > ground[i]) air++
        else continue
        const got = engine.kind(x, y, z)
        if (got !== want) throw new Error('cell ' + [x, y, z] + ' expected ' + want + ' got ' + got)
      }
    }
    return { solid, air }
  }, { path, origin, size, plan })
  assert(result.solid > 0 && result.air > 0, 'empty audit')
  return result
}

async function check(folder, out) {
  const entries = json(join(out, 'audit.json'))
  assert(entries.length)
  const done = await turn()
  let site, browser
  try {
    site = await plain(join(out, 'dist'), '127.0.0.1', 0)
    browser = await launchChrome()
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    await page.goto(site.url + '/sf/index.html?first=0&intro=0&arrival=0&people=0&sound=0&street=0&rest=0')
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && engine.realmControls, null, { timeout: 150000 })
    for (const entry of entries) {
      await page.evaluate(({ origin, size }) => {
        const [x, y, z] = origin.map((v, i) => (v + size[i] / 2) / 10)
        if (engine.menuPaused) document.querySelector('#realm .fold')?.click()
        engine.first?.engage()
        if (engine.me?.on) engine.me.walk(false)
        Object.assign(engine.pose, { x, y: y + size[1] / 20 + 5, z, pitch: -1.45 })
      }, entry)
      await page.waitForTimeout(700)
      await still(page, { sun: false })
      console.log(entry.file, await checkCells(page, folder, out, entry))
    }
  } finally {
    try { await browser?.close() } finally { site?.stop(); done() }
  }
}

if (import.meta.main) await check(...process.argv.slice(2).map(p => resolve(p)))
