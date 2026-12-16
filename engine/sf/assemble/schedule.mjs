// Run a resolved selection. An input whose producer is outside --from/--to/--only
// is a file on disk, just as in a serial partial run. Include redirected stdout.
export const products = (r) => r.stdout ? [...r.outputs, r.stdout] : r.outputs

export async function schedule(nodes, jobs, execute, signal) {
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error('--jobs needs a positive integer')
  const owner = new Map()
  for (const node of nodes) for (const file of products(node)) {
    if (owner.has(file)) throw new Error('two producers for ' + file)
    owner.set(file, node)
  }
  const pending = new Map(nodes.map((r) => [r, new Set(r.inputs.map((p) => owner.get(p)).filter(Boolean))]))
  const running = new Set()
  const abort = new AbortController()
  const stop = () => abort.abort(signal.reason)
  if (signal?.aborted) stop()
  else signal?.addEventListener('abort', stop, { once: true })
  try {
    while (pending.size || running.size) {
      abort.signal.throwIfAborted()
      for (const [r, deps] of pending) {
        if (running.size >= jobs) break
        if (deps.size) continue
        pending.delete(r)
        // Observe every rejection, even if two processes fail in the same turn.
        const task = Promise.resolve().then(() => execute(r, abort.signal))
          .then(() => ({ task, r }), (error) => ({ task, error }))
        running.add(task)
      }
      if (!running.size) throw new Error('cycle in assembly dependencies')
      const done = await Promise.race(running)
      running.delete(done.task)
      if ('error' in done) throw done.error
      for (const deps of pending.values()) deps.delete(done.r)
    }
    abort.signal.throwIfAborted()
  } catch (error) {
    abort.abort(error)
    await Promise.all(running) // no job can write into the following retry
    throw error
  } finally {
    signal?.removeEventListener('abort', stop)
  }
}
