// A check that gives a street its files itself must not step it before they are read. How long that takes is the
// machine's business: a fixed wait is too short on a busy one, and the check then goes on without cars or people (#2504).
import type { Street } from '../../page/street-api.ts'

/**
 * Counts what is read through the `fetch` now in place. Returns a wait for all of it, `ms` at the least. A file
 * the check itself holds back is not waited for while `held(address)` is true.
 */
export function countReads(held: (address: string) => boolean = () => false) {
  const answer = globalThis.fetch, unread = new Set<{ url: string }>()
  globalThis.fetch = async (url, ...rest) => {
    const file = { url: String(url) }
    unread.add(file)
    let got
    try { got = await answer(url, ...rest) } catch (e) { unread.delete(file); throw e }
    if (!got.ok) { unread.delete(file); return got }
    for (const how of ['json', 'text', 'arrayBuffer'] as const) {
      const read = got[how].bind(got)
      ;(got as Record<typeof how, () => Promise<unknown>>)[how] = async () => { try { return await read() } finally { unread.delete(file) } }
    }
    return got
  }
  return async (ms = 30) => {
    const late = performance.now() + 20_000
    let left
    do {
      await new Promise((r) => setTimeout(r, ms))
      left = [...unread].filter((f) => !held(f.url))
      if (performance.now() > late) throw Error(`not read in 20 s: ${left.map((f) => f.url).join(', ')}`)
    } while (left.length)
  }
}

/**
 * Lets a street take in the map it has read. It does so by the clock, a few milliseconds of it a frame, so a busy machine
 * needs more frames than a check steps: its first cars then came later, to other dice, or were not there when the check
 * asked for one. No time goes by in the street meanwhile, and where the map is in already nothing is done.
 */
export async function mapIn(st: Pick<Street, 'frame'> & { debug: { heldSquares: readonly unknown[] } }, view: Parameters<Street['frame']>[1]) {
  for (const late = performance.now() + 20_000; !st.debug.heldSquares.length; ) {
    if (performance.now() > late) throw Error('the street has not taken its map in after 20 s')
    st.frame(0, view)
    await new Promise((r) => setTimeout(r, 5))
  }
}
