// A check that gives a street its files itself must not step it before they are read. How long that takes is the
// machine's business: a fixed wait is too short on a busy one, and the check then goes on without cars or people (#2504).

/** Counts what is read through the `fetch` now in place. Returns a wait for all of it, `ms` at the least. */
export function countReads() {
  const answer = globalThis.fetch
  let unread = 0
  globalThis.fetch = async (...asked) => {
    unread++
    let got
    try { got = await answer(...asked) } catch (e) { unread--; throw e }
    if (!got.ok) { unread--; return got }
    let open = true
    const done = () => { if (open) { open = false; unread-- } }
    for (const how of ['json', 'text', 'arrayBuffer']) {
      const read = got[how].bind(got)
      got[how] = async () => { try { return await read() } finally { done() } }
    }
    return got
  }
  return async (ms = 30) => {
    const late = performance.now() + 20_000
    do {
      await new Promise((r) => setTimeout(r, ms))
      if (performance.now() > late) throw Error(`${unread} files asked for were not read in 20 s`)
    } while (unread)
  }
}
