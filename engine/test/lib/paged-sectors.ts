// A test's own cells as the paged bricks the shaders read. The real core encodes, stores and flushes them, so a fixture
// cannot keep a layout the engine has dropped: five of them still wrote the linear 64-tree when #1877 removed its reader.
// Runs in Node and, through `servePagedSectors`, in a page. It has no runtime imports when served to the browser.
import type { Page } from 'playwright'
import type { CoreSubset } from '../../page/core-abi.d.ts'

type PagedCore = CoreSubset<'world_podium' | 'fine_cells' | 'fine_refused' | 'paged_open' | 'edits_room' | 'make_sector' | 'paged_encode' |
  'paged_packet' | 'paged_install' | 'paged_changes' | 'paged_flush' | 'paged_uploads'>

const SIDE = 64
/** The one sector of the empty podium world every grid is made in, before its packet is sent where the test wants it. */
const MADE_AT: [number, number, number] = [0, 8, 0]

/**
 * A fresh store of `words`, for a pool buffer of at least that size. `put(grid, sector)` takes a Uint16Array of 64³
 * kinds indexed x + 64 * (z + 64 * y), and answers the word for the sector's slot in `top` and the height of its highest
 * cell (exclusive), or null when the grid is empty. `flush(write: (offset: number, words: Uint32Array) => void)` hands over every changed word as (offset in words, data).
 */
export function pagedSectors(module: WebAssembly.Module, words: number) {
  const core = new WebAssembly.Instance(module).exports as PagedCore
  core.world_podium(1)
  if (!core.paged_open(words)) throw new Error(`paged_open refused ${words} words`)
  return {
    core,
    // Optional solid trim runs in sector-local quarter cells (x0, x1, y, z, kind).
    put(grid: Uint16Array, [sx, sy, sz]: readonly [number, number, number], trim: readonly number[] = []) {
      const runs: number[] = []
      let high = 0
      for (let y = 0; y < SIDE; y++) for (let z = 0; z < SIDE; z++) {
        const row = SIDE * (z + SIDE * y)
        for (let x = 0; x < SIDE;) {
          const kind = grid[row + x], from = x
          while (x < SIDE && grid[row + x] === kind) x++
          if (!kind) continue
          high = y + 1
          runs.push(from, x, MADE_AT[1] * SIDE + y, z, kind)
        }
      }
      if (!runs.length && !trim.length) return null
      const edits = [1, runs.length / 5, ...runs]
      if (trim.length) {
        core.fine_cells(1)
        edits.push(3, trim.length / 5)
        for (let i = 0; i < trim.length; i += 5) {
          const y = trim[i + 2]
          edits.push(trim[i], trim[i + 1], MADE_AT[1] * SIDE * 4 + y, trim[i + 3], trim[i + 4])
          high = Math.max(high, (y >> 2) + 1)
        }
      }
      const at = core.edits_room(edits.length)
      new Int32Array(core.memory.buffer, at, edits.length).set(edits)
      const made = core.make_sector(...MADE_AT, 0)
      if (trim.length && core.fine_refused()) throw new Error('quarter-cell trim refused')
      if (!core.paged_encode(...MADE_AT, 0, made, 1, 0, 0, 0, 0, 0, 0)) throw new Error('paged_encode failed')
      new Int32Array(core.memory.buffer, core.paged_packet(), 8).set([sx, sy, sz], 5)
      const changed = core.paged_install(sx, sy, sz, 0, 0, 0)
      if (changed < 1) throw new Error(`paged_install answered ${changed}`)
      const change = new Int32Array(core.memory.buffer, core.paged_changes(), 7)
      return { root: change[4] >>> 0, high }
    },
    flush(write: (offset: number, words: Uint32Array) => void) {
      const n = core.paged_flush()
      const list = new Uint32Array(core.memory.buffer, core.paged_uploads(), n * 3)
      for (let i = 0; i < n; i++) write(list[3 * i], new Uint32Array(core.memory.buffer, list[3 * i + 1], list[3 * i + 2]))
    },
  }
}

/** Lets a test page `await import('/paged-sectors.js')` this file. Call it before the page imports it. */
export function servePagedSectors(page: Pick<Page, 'route'>) {
  return page.route('**/paged-sectors.js', async (route) => route.fulfill({
    body: (await import('node:module')).stripTypeScriptTypes((await import('node:fs')).readFileSync(new URL(import.meta.url).pathname, 'utf8')), contentType: 'text/javascript',
    headers: { 'Cross-Origin-Resource-Policy': 'same-origin' },
  }))
}
