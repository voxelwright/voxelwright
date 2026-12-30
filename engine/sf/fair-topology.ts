// The full watertightness check has to finish before publishing. It does
// not change the affine pose, so run the existing Wasm check concurrently
// with the only operations that use the quick pose (screening and fairing).
import { parentPort, workerData, Worker } from 'node:worker_threads'
import type { BakeMeshOptions, PosedMeshResult } from '../page/fine-core.ts'

interface TopologyJob { verts: Float32Array<ArrayBuffer>; indices: Uint32Array<ArrayBuffer>; pose: BakeMeshOptions }

export function checkTopology(input: { verts: ArrayLike<number>; indices: ArrayLike<number> }, pose: BakeMeshOptions) {
  const verts = Float32Array.from(input.verts), indices = Uint32Array.from(input.indices)
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { verts, indices, pose }, transferList: [verts.buffer, indices.buffer],
  })
  const result = new Promise<PosedMeshResult['metrics']>((resolve, reject) => {
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error('Topology worker exited before validation: ' + code)))
  })
  result.catch(() => {}) // awaited before any output can be published
  return result
}

if (parentPort && workerData?.pose) {
  const { wasmBakePose, describeCoreFailure } = await import('../page/fine-core.ts')
  const { verts, indices, pose }: TopologyJob = workerData
  const baked = wasmBakePose(verts, indices, { ...pose, largestComponentOnly: true })
  if (!baked) throw new Error(describeCoreFailure('wasmBakePose'))
  parentPort.postMessage(baked.metrics)
}
