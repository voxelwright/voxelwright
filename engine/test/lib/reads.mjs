// A check that gives a street its files itself must not step it before they are read. How long that takes is the
// machine's business: a fixed wait is too short on a busy one, and the check then goes on without cars or people (#2504).

/**
 * Counts what is read through the `fetch` now in place. Returns a wait for all of it, `ms` at the least. A file
 * the check itself holds back is not waited for while `held(address)` is true.
 */
export function countReads(held = () => false) {
  const answer = globalThis.fetch, unread = new Set()
  globalThis.fetch = async (url, ...rest) => {
    const file = { url: String(url) }
    unread.add(file)
    let got
    try { got = await answer(url, ...rest) } catch (e) { unread.delete(file); throw e }
    if (!got.ok) { unread.delete(file); return got }
    for (const how of ['json', 'text', 'arrayBuffer']) {
      const read = got[how].bind(got)
      got[how] = async () => { try { return await read() } finally { unread.delete(file) } }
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
