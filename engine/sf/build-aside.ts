// The realm build's long computations that need nothing of each other, each in a thread of its own (#2423): the surveyed
// kerbs, the catenary wires and the 3D map are 5 s, 3 s and 6 s of one core, and the build's own thread is busy with the
// road's marks and the release's packs meanwhile. Each reads the release and the street graphs and writes nothing.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import type { MapSources } from './map.ts'
import type { ReleaseManifest } from './place-rules.ts'
import type { Bytes } from './shapes.ts'

/** What each job is given and what comes back of it. */
interface Jobs {
  /** `graphs` is the folder of the street graphs, `terrain` the release whose ground the kerbs lie on, and the core that reads it. */
  kerbs: { input: { graphs: string; terrain: { release: string; wasm?: Bytes } }; output: { bytes: Buffer } }
  /** `release` is the release's folder. */
  wires: { input: { release: string; manifest: Pick<ReleaseManifest, 'levels'> }; output: { bytes: Buffer } }
  map: { input: MapSources; output: { bytes: Buffer; summary: string } }
}

const JOBS: { [Job in keyof Jobs]: (input: Jobs[Job]['input']) => Promise<Jobs[Job]['output']> } = {
  kerbs: async ({ graphs, terrain }) => { const { kerbsBytesIn } = await import('./kerbs.ts'); return { bytes: kerbsBytesIn(graphs, terrain) } },
  wires: async ({ release, manifest }) => { const { wiresForRelease } = await import('./wires.ts'); return { bytes: wiresForRelease(release, manifest).bytes } },
  map: async (input) => { const { buildMap } = await import('./map.ts'); const { bytes, summary } = buildMap(input); return { bytes, summary } },
}

/** Starts a job of `JOBS`; its `bytes` come back as a Buffer. An error in the thread is thrown where it is awaited. */
export function aside<Job extends keyof Jobs>(job: Job, input: Jobs[Job]['input']): Promise<Jobs[Job]['output']> {
  const made = new Promise<Jobs[Job]['output']>((done, failed) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { aside: job, input } })
    worker.once('message', ({ bytes, ...rest }: Jobs[Job]['output']) => done({ ...rest, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) }))
    worker.once('error', failed)
    worker.once('exit', (code) => failed(new Error(`${job}: the thread ended (${code}) with no result`)))
  })
  made.catch(() => {}) // (Awaited later: not an unhandled rejection until then.)
  return made
}

if (!isMainThread && workerData?.aside) parentPort!.postMessage(await JOBS[workerData.aside as keyof Jobs](workerData.input)) // (`aside` started this thread: it has a parent, and a job with its input.)
