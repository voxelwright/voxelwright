// A column's edits are merged by a maker, never in `World.update` (#704, lane P4). G3-F2 (#783) saw `tidy` hold the
// page's thread 28 to 60 ms, four or five times a pass, at the Broadway tunnel: `send` merged a column's row edits in the
// page's own core before asking a maker for it, on the column's first visit and again on every visit after it left the
// box. Here the world's makers are the real maker (worker.ts, its `self` stubbed, the real core.wasm) behind a mock
// Worker that hands its messages over when told to, so the check sees what the page's thread does in `update` and what
// comes back.
//
//   node engine/test/tidy-off-thread.mjs
//
// 1. With `tidyOnMakers`, `update` makes no merge on the page's thread, on a column's first visit or a revisit; the
//    column is asked for unmerged meanwhile, and a maker is sent the merge.
// 2. The maker's merge (tidy.ts `planTidy` with its core's `merge_rows`) comes back and becomes the column's list: the
//    same edits as the page's own merge makes of them, word for word.
// 3. An edit that lands while the merge is away is kept after it; a list changed under it (the column left the box and
//    came back) lets the merge go.
// 4. A maker lost with a merge on its way lets the column be merged again.
// 5. A merge that failed lets its maker go, as a failed column does.
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'

const wasmBytes = readFileSync(new URL('../page/core.wasm', import.meta.url))
// The maker's world: `self` is the worker's scope (bay.ts then listens on it, as in a worker), its core fetched from disk.
const posted = []
globalThis.self = { onmessage: null, addEventListener() {}, postMessage(m) { posted.push(m) } }
globalThis.location = new URL('http://localhost/page/worker.ts')
globalThis.fetch = async () => new Response(wasmBytes, { status: 200, headers: { 'content-type': 'application/wasm' } })
await import('../page/worker.ts')
const maker = globalThis.self.onmessage
const { ball, rows, stream } = await import('../page/edits.ts')
const { mergeRows, planTidy, maxMergeWordsOf } = await import('../page/tidy.ts')

let failed = 0
const check = async (name, fn) => {
  try { await fn(); console.log(`ok ${name}`) } catch (err) { failed++; console.log(`FAIL ${name}: ${err instanceof Error ? err.message : err}`) }
}

/** An edit of `n` rows of cells (tag 1) round x, z: overlapping, so a merge makes them far fewer. */
const runs = (x, y, z, n, kind) => {
  const w = new Int32Array(2 + n * 5)
  w[0] = 1; w[1] = n
  for (let i = 0; i < n; i++) w.set([x + (i % 8), x + (i % 8) + 3, y + (i % 6), z + ((i >> 3) % 6), kind], 2 + i * 5)
  return { words: w, box: [x, y, z, x + 11, y + 6, z + 6] }
}

async function withWorld(fn) {
  globalThis.GPUBufferUsage = { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04 }
  const workers = []
  class MockWorker {
    onmessage = null; onerror = null; inbox = []; terminated = false
    constructor() { workers.push(this) }
    postMessage(msg) { if (!msg?.tiles) this.inbox.push(msg) }
    terminate() { this.terminated = true }
  }
  const realWorker = globalThis.Worker
  globalThis.Worker = MockWorker
  const pageMerges = []
  const { World } = await import(`../page/world.ts?tidy=${Math.random()}`)
  // The page's own merge, counted: with `tidyOnMakers` it must never run.
  const core = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports
  const world = new World({ createBuffer: (d) => ({ label: d.label }), queue: { writeBuffer() {} } }, {
    grid: [4, 4, 4], levels: 2, poolWords: 1 << 20, workers: 2,
    merge: (edits, lod, x0, x1, z0, z1) => { pageMerges.push(edits.length); return mergeRows(core, edits, lod, x0, x1, z0, z1) },
  })
  world.tidyOnMakers = true
  /** Every column ask answered at once with empty sectors, and every merge (`kind: 'tidy'`) handed to the real maker. */
  const answer = async ({ tidies = true } = {}) => {
    let n = 0
    for (const w of workers) {
      const keep = []
      for (const m of w.inbox.splice(0)) {
        if (m.kind === 'tidy') {
          if (!tidies) { keep.push(m); continue }
          posted.length = 0
          await maker({ data: m })
          for (const a of posted.splice(0)) w.onmessage({ data: a })
        } else if (typeof m.level === 'number') {
          w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
        }
        n++
      }
      w.inbox.push(...keep)
    }
    return n
  }
  const settle = async (eye) => { for (let i = 0; i < 200; i++) { world.update(eye); if (!(await answer())) break } }
  try { await fn({ world, workers, pageMerges, answer, settle, core }) } finally { globalThis.Worker = realWorker }
}

const asked = (workers) => workers.flatMap((w) => w.inbox)
const tidyAsks = (workers) => asked(workers).filter((m) => m.kind === 'tidy')

await check('1 update merges nothing on the page\'s thread, first visit and revisit; a maker is sent the merge', () => withWorld(async ({ world, workers, pageMerges, answer, settle }) => {
  const eye = [32, 32, 32]
  await settle(eye)
  for (let i = 0; i < 10; i++) world.edit(runs(8, 8, 8, 60, 8 + (i % 3)))
  pageMerges.length = 0
  world.update(eye)
  assert.equal(pageMerges.length, 0, `update merged on the page's thread ${pageMerges.length} times (first visit)`)
  const t = tidyAsks(workers)
  assert.ok(t.length >= 1, 'a maker was sent the column\'s merge')
  const col = asked(workers).find((m) => m.level === 0 && m.sx === 0 && m.sz === 0 && m.kind === undefined)
  assert.ok(col, 'the column was asked for meanwhile')
  // Away from the column and back, with its merges never answered: still none on this thread.
  await answer({ tidies: false })
  for (const w of workers) w.inbox = w.inbox.filter((m) => m.kind !== 'tidy')
  await settle([32 + 64 * 40, 32, 32])
  pageMerges.length = 0
  world.update(eye)
  await answer({ tidies: false })
  world.update(eye)
  assert.equal(pageMerges.length, 0, `update merged on the page's thread ${pageMerges.length} times (revisit)`)
}))

await check('2 the maker\'s merge becomes the column\'s list, word for word what the page\'s own merge makes', () => withWorld(async ({ world, pageMerges, answer, settle, core }) => {
  const eye = [32, 32, 32]
  await settle(eye)
  // Rows, a blast among them, then rows: the merge keeps the blast after the rows before it.
  const edits = []
  for (let i = 0; i < 10; i++) edits.push(runs(8, 8, 8, 60, 8 + (i % 3)))
  edits.splice(5, 0, ball(9, 9, 9, 2, 0))
  for (const e of edits) world.edit(e)
  world.update(eye)
  await answer()
  const list = world.reaching(0, 0)
  assert.ok(world.stats.tidiesKept >= 1, `a merge was kept (away ${world.stats.tidiesAway}, kept ${world.stats.tidiesKept}, dropped ${world.stats.tidiesDropped})`)
  assert.ok(list.length < edits.length, `the column's list was made fewer: ${list.length} of ${edits.length}`)
  // The page's own plan of the same edits, its merge the page core's: the same list, word for word.
  const here = planTidy(edits, (s) => mergeRows(core, s, 0, 0, 64, 0, 64), maxMergeWordsOf('desktop'))
  assert.ok(here, 'the page\'s plan merges these edits')
  assert.deepEqual(Array.from(stream(list)), Array.from(stream(here.out)), 'the maker\'s list is the page\'s, word for word')
  assert.equal(pageMerges.length, 0, 'and nothing was merged on the page\'s thread')
}))

await check('3 an edit landing meanwhile is kept after the merge; a list changed under it lets the merge go', () => withWorld(async ({ world, workers, answer, settle }) => {
  const eye = [32, 32, 32]
  await settle(eye)
  for (let i = 0; i < 10; i++) world.edit(runs(8, 8, 8, 60, 8))
  world.update(eye)
  const late = runs(20, 8, 20, 4, 9)
  world.edit(late)
  await answer()
  const list = world.reaching(0, 0)
  assert.equal(list[list.length - 1], late, 'the edit that landed while the merge was away is the list\'s last')
  const kept = world.stats.tidiesKept, dropped = world.stats.tidiesDropped
  assert.ok(kept >= 1 && dropped === 0, `kept ${kept}, dropped ${dropped}`)
  // Again, and the column leaves the box (its list let go) before the merge comes back: the merge is let go.
  for (let i = 0; i < 10; i++) world.edit(runs(8, 8, 8, 60, 10))
  world.update(eye)
  assert.ok(tidyAsks(workers).length >= 1, 'a merge on its way')
  world.update([32 + 64 * 40, 32, 32])
  await answer()
  assert.ok(world.stats.tidiesDropped >= 1 && world.stats.tidiesKept === kept, `the stale merge was let go (kept ${world.stats.tidiesKept}, dropped ${world.stats.tidiesDropped})`)
}))

await check('4 a maker lost with a merge on its way lets the column be merged again', () => withWorld(async ({ world, workers, answer, settle }) => {
  const eye = [32, 32, 32]
  await settle(eye)
  for (let i = 0; i < 10; i++) world.edit(runs(8, 8, 8, 60, 8))
  world.update(eye)
  await answer({ tidies: false })
  const holder = workers.find((w) => w.inbox.some((m) => m.kind === 'tidy'))
  assert.ok(holder, 'a maker holds the merge')
  holder.inbox.length = 0
  holder.onerror({ preventDefault() {}, message: 'lost' })
  for (let i = 0; i < 4; i++) world.edit(runs(8, 8, 8, 60, 9))
  for (let i = 0; i < 20 && !tidyAsks(workers).length; i++) { world.update(eye); await answer({ tidies: false }) }
  assert.ok(tidyAsks(workers).length >= 1, 'the column was sent to be merged again')
}))

await check('5 a merge that failed lets its maker go (its core may have trapped)', () => withWorld(async ({ world, workers, answer, settle }) => {
  const eye = [32, 32, 32]
  await settle(eye)
  for (let i = 0; i < 10; i++) world.edit(runs(8, 8, 8, 60, 8))
  world.update(eye)
  await answer({ tidies: false })
  const holder = workers.find((w) => w.inbox.some((m) => m.kind === 'tidy'))
  const ask = holder.inbox.find((m) => m.kind === 'tidy')
  const crashed = world.stats.crashed
  holder.onmessage({ data: { kind: 'tidy', id: ask.id, ms: 1, failed: 'RuntimeError: unreachable' } })
  assert.equal(holder.terminated, true, 'the maker was let go')
  assert.equal(world.stats.crashed, crashed + 1)
}))

if (failed) { console.log(`tidy-off-thread: ${failed} failed`); process.exit(1) }
console.log('tidy-off-thread: ok (5 checks)')
process.exit(0)
