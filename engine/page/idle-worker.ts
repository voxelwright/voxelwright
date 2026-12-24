/**
 * A worker that is there only while something is asked of it: the first ask starts it, asks are answered in any order,
 * and it is let go `idleMs` after the last answer (a worker kept for nothing is memory a phone does not have).
 */
export interface IdleWorker<Ask, Answer> {
  /** The worker's answer. Rejects with what went wrong in it. Null if it would not start or died: then the asker does the work itself. */
  ask(what: Ask, transfer?: Transferable[]): Promise<Answer | null>
}
interface Asked<Ask> { readonly id: number; readonly ask: Ask }
type Told<Answer> = { readonly id: number; readonly answer: Answer } | { readonly id: number; readonly error: string }

export function createIdleWorker<Ask, Answer>(start: () => Worker, idleMs = 3000): IdleWorker<Ask, Answer> {
  const waiting = new Map<number, { resolve: (answer: Answer | null) => void; reject: (err: Error) => void }>()
  let worker: Worker | null = null, asks = 0
  let idle: ReturnType<typeof setTimeout> | undefined
  const stop = () => { worker?.terminate(); worker = null }
  const begin = (): Worker => {
    const w = start()
    w.onmessage = ({ data }: MessageEvent<Told<Answer>>) => {
      const one = waiting.get(data.id)
      waiting.delete(data.id)
      if ('error' in data) one?.reject(new Error(data.error))
      else one?.resolve(data.answer)
      if (!waiting.size) idle = setTimeout(stop, idleMs)
    }
    w.onerror = (ev) => {
      ev.preventDefault?.()
      const left = [...waiting.values()]
      waiting.clear()
      stop()
      for (const one of left) one.resolve(null)
    }
    return w
  }
  return {
    ask(what, transfer = []) {
      clearTimeout(idle)
      const w = worker ??= begin(), id = ++asks
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject })
        w.postMessage({ id, ask: what } satisfies Asked<Ask>, transfer)
      })
    },
  }
}

/** The worker's side: answers every ask with what `work` makes of it, and hands over the memory it names. */
export function answerAsks<Ask, Answer>(work: (ask: Ask) => Promise<{ answer: Answer; transfer?: Transferable[] }>): void {
  const here = self as unknown as {
    onmessage: ((ev: MessageEvent<Asked<Ask>>) => void) | null
    postMessage(told: Told<Answer>, transfer?: Transferable[]): void
  }
  here.onmessage = ({ data: { id, ask } }) => {
    void work(ask).then(
      ({ answer, transfer }) => here.postMessage({ id, answer }, transfer ?? []),
      (err: unknown) => here.postMessage({ id, error: err instanceof Error ? err.message : String(err) }),
    )
  }
}
