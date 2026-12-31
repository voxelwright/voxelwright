// Draws a share of the poses for playback.ts, which starts two of these.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { renderCharacter, type RgbPicture } from '../../../engine/sf/character-render.ts'
import { posed } from './compare.mjs'
import type { Frame, Playback, Run } from './playback.ts'

export interface Share {
  runs: Pick<Run, 'mesh' | 'palettes'>[]
  tile: Playback['tile']
  views: Playback['views']
  /** `anchor` is the root that the camera follows then. */
  poses: { row: number; f: Frame; anchor: number[] }[]
}

/** JPEGs of pictures of one size, in base64. */
function encode(pictures: Uint8Array[], width: number, height: number): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'vw-motion-'))
  try {
    execFileSync('magick', ['-size', width + 'x' + height, '-depth', '8', 'rgb:-', '-sampling-factor', '4:4:4', '-quality', '84',
      join(dir, '%05d.jpg')], { input: Buffer.concat(pictures) })
    const names = readdirSync(dir).sort()
    assert.equal(names.length, pictures.length, 'ImageMagick did not write every picture')
    return names.map(name => readFileSync(join(dir, name)).toString('base64'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const { runs, tile: { w, h, ...camera }, views, poses }: Share = workerData
const textures = runs.map(() => new Map<number, RgbPicture | null>())
const W = w * views.length, jpegs: string[] = []
// A few at a time: ImageMagick holds every picture that it was given.
for (let i = 0; i < poses.length; i += 40) {
  jpegs.push(...encode(poses.slice(i, i + 40).map(({ row, f, anchor }) => {
    const body = posed(runs[row], f, anchor), picture = new Uint8Array(W * h * 3)
    for (const [v, { yaw }] of views.entries()) {
      const { rgb } = renderCharacter(body, { w, h, yawDeg: yaw, camera, textures: textures[row], useNormalMap: false, bg: [210, 220, 228] })
      for (let y = 0; y < h; y++) picture.set(rgb.subarray(y * w * 3, (y + 1) * w * 3), (y * W + v * w) * 3)
    }
    return picture
  }), W, h))
}
parentPort!.postMessage(jpegs)
