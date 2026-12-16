// One worker per embedded image on the small, single-body factory path.
// Decode only the base colour. Keep normalized bytes for the final GLB,
// avoiding a temporary copy of the entire model and a second PNG decode.
import { parentPort, workerData, Worker } from 'node:worker_threads'
import { execFileSync } from 'node:child_process'
import { readPng } from './detail.mjs'

export function textureWorker(bytes, encode, base) {
  return new Promise((resolve, reject) => {
    const image = Uint8Array.from(bytes)
    const worker = new Worker(new URL(import.meta.url), { workerData: { image, encode, base }, transferList: [image.buffer] })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', (code) => reject(new Error(`texture worker exited ${code} without an image`)))
  })
}

if (parentPort && workerData?.image) {
  const { image, encode, base } = workerData
  const png = encode ? execFileSync('ffmpeg', [
    '-v', 'error', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'image2pipe', '-vcodec', 'png',
    '-pred', 'up', '-compression_level', '1', 'pipe:1',
  ], { input: image, maxBuffer: 128 * 1024 * 1024 }) : image
  const decoded = base ? readPng(png) : null
  parentPort.postMessage({ png: encode ? png : null, decoded }, [...(encode ? [png.buffer] : []), ...(base ? [decoded.data.buffer] : [])])
}
