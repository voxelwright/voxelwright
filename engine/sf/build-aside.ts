// @ts-nocheck
// The realm build's long computations that need nothing of each other, each in a thread of its own (#2423): the surveyed
// kerbs, the catenary wires and the 3D map are 5 s, 3 s and 6 s of one core, and the build's own thread is busy with the
// road's marks and the release's packs meanwhile. Each reads the release and the street graphs and writes nothing.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'

const JOBS = {
  kerbs: async ({ graphs, terrain }) => { const { kerbsBytesIn } = await import('./kerbs.ts'); return { bytes: kerbsBytesIn(graphs, terrain) } },
  wires: async ({ release, manifest }) => { const { wiresForRelease } = await import('./wires.ts'); return { bytes: wiresForRelease(release, manifest).bytes } },
  map: async (input) => { const { buildMap } = await import('./map.ts'); const { bytes, summary } = buildMap(input); return { bytes, summary } },
}

/** Starts a job of `JOBS`; its `bytes` come back as a Buffer. An error in the thread is thrown where it is awaited. */
export function aside(job: string, input) {
  const made = new Promise((done, failed) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { aside: job, input } })
    worker.once('message', ({ bytes, ...rest }) => done({ ...rest, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) }))
    worker.once('error', failed)
    worker.once('exit', (code) => failed(new Error(`${job}: the thread ended (${code}) with no result`)))
  })
  made.catch(() => {}) // (Awaited later: not an unhandled rejection until then.)
  return made
}

if (!isMainThread && workerData?.aside) parentPort.postMessage(await JOBS[workerData.aside](workerData.input))
