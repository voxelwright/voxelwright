// A rule's own thread (#264): it holds the rule's interpreter (box.ts) and nothing else. The world's process
// starts one for each rule (run.ts), posts it what happened as text, and is posted back what the rule answered.
// It is given the rule's text and no more: it imports nothing of the world's, and the world ends it whole when a
// call takes too long or it is no longer wanted.
import { parentPort, workerData } from 'node:worker_threads'
import { open } from './box.ts'

/** What the world's process posts a rule's thread: a call, numbered, with what happened as JSON. */
export interface ToThread { n: number; json: string }
/**
 * What the thread posts back, one of three: that the rule would not run (`failed`); what it `listens` for; or the answer
 * to call `n` with the `ms` it took, its `value` or its `error` (box.ts `Reply`).
 */
export interface FromThread { failed?: string; listens?: string[]; n?: number; ms?: number; value?: string; error?: string; broken?: boolean }

const box = await open(workerData.source)
if (box.error) parentPort!.postMessage({ failed: box.error } satisfies FromThread)
else {
  parentPort!.on('message', ({ n, json }: ToThread) => {
    const began = performance.now(), answer = box.call!(json)
    parentPort!.postMessage({ n, ms: performance.now() - began, ...answer } satisfies FromThread)
  })
  parentPort!.postMessage({ listens: box.listens! } satisfies FromThread)
}
