// npm run core && node test/far-delta.mjs [--release <legacy SF release directory> [--wire]]
// --wire recompresses the entire city at production quality, including R4 packs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'
import { brotliDecoder } from '../page/brotli.ts'
import { unpackFar } from '../page/far-fetch.ts'
import { packFaces, readFaces } from '../sf/far/codec.mjs'
import { makePack, streamPacks } from '../sf/stream-packs.mjs'

const wasm = readFileSync(new URL('../page/brotli.wasm', import.meta.url))
await brotliDecoder(wasm)
const wire = b => brotliCompressSync(b, { params: {
  [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: b.length,
} }).length
function floor(label, before, after) {
  console.log(label, before, '->', after, (100 * (1 - after / before)).toFixed(2) + '% smaller')
  assert.ok(before > 0 && after <= before * 0.75, label + ' must save at least 25%')
}

// Independent reference order for each disjoint slice, including repeated cutoffs and the tail.
// Compare every byte (including duplicates, style and reserved bits) with the worker's result.
let tiles = 0, faces = 0
async function verify(head, words) {
  const raw = new Uint8Array(words.buffer)
  const body = packFaces(head, raw, true)
  const decoded = await unpackFar(Uint8Array.from(body).buffer)
  assert.deepEqual(decoded.head, { ...head, delta: 1 })
  const keys = new Uint32Array(words.length / 5)
  const order = new Uint32Array(keys.length)
  for (let i = 0; i < keys.length; i++) {
    const w = words[i * 5]
    for (let bit = 0; bit < 11; bit++) keys[i] |= (((w >> bit) & 1) | (((w >> (bit + 11)) & 1) << 1)) << (2 * bit)
    order[i] = i
  }
  for (const section of head.sections) for (const run of section.runs) {
    let start = run.start
    for (const cutoff of [...run.lods, run.count]) {
      const end = run.start + cutoff
      order.subarray(start, end).sort((a, b) => words[a * 5 + 4] - words[b * 5 + 4] || keys[a] - keys[b])
      start = end
    }
  }
  const expected = new Uint32Array(words.length)
  for (let i = 0; i < order.length; i++) for (let j = 0; j < 5; j++) expected[i * 5 + j] = words[order[i] * 5 + j]
  assert.ok(Buffer.from(decoded.buf, decoded.offset, decoded.length).equals(Buffer.from(expected.buffer)), 'face bytes or LOD membership changed')
  tiles++
  faces += keys.length
  return body
}

const count = 20_000
const words = new Uint32Array(count * 5)
const run = (start, way) => ({ start, count: 10000, way, lods: [0, 0, 0, 3017, 9998, 9998, 9998] })
const head = { version: 1, grouped: true, sections: [{ runs: [run(0, 1), run(10000, 2)] }] }
// A sparse raster of roofs and walls, already in descending size buckets.
let cell = 0, seed = 1626
for (let i = 0; i < count; i++) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  cell += 1 + (seed >>> 29)
  const x = cell % 400, z = Math.floor(cell / 400)
  const id = Math.imul((x >> 3) + (z >> 3) * 13, 2654435761) >>> 0
  const y = id % 900 + x + z, size = i % 10000 < 3017 ? 2 : 1
  words.set([x | (z << 11) | (size << 22), y | ((y + 10 * size) << 16), i < 10000 ? size : 1024 + size, id ^ 0x123456, id], i * 5)
}
words.set([0xffffffff, 0x0000ffff, 0xfffffffe, 0x12345678, 0xffffffff])
words.set([0xffffffff, 0xffff0000, 0xffffffff, 0x87654321, 0xffffffff], 5)
const old = packFaces(head, new Uint8Array(words.buffer), false)
const encoded = await verify(head, words)
floor('fixture', wire(old), wire(encoded))
const cli = execFileSync(process.execPath, [join(import.meta.dirname, '../sf/far/codec.mjs')], { input: encoded })
assert.ok(cli.equals(Buffer.from(readFaces(encoded).words.buffer)), 'the water checker must receive every decoded face')
assert.ok(Buffer.from(readFaces(old).words.buffer).equals(Buffer.from(words.buffer)))
await assert.rejects(unpackFar(Uint8Array.from(encoded.subarray(0, -1)).buffer), /length/)
const unknown = Buffer.from(encoded)
unknown[unknown.indexOf('"delta":1') + 8] = 50
await assert.rejects(unpackFar(Uint8Array.from(unknown).buffer), /unsupported/)

const at = process.argv.indexOf('--release')
if (at !== -1) {
  const dir = process.argv[at + 1], manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')))
  const measure = process.argv.includes('--wire')
  let before = 0, after = 0, packs = 0, packed = 0
  for (const [name, paths] of streamPacks(manifest)) {
    if (!name.startsWith('far1-')) continue
    const original = [], delta = []
    for (const path of paths.sort()) {
      const b = readFileSync(join(dir, path)), { head, words } = readFaces(b)
      assert.ok(!head.delta && head.grouped, 'use a pre-delta grouped release for the baseline')
      const next = await verify(head, words)
      if (measure) {
        before += wire(b)
        after += wire(next)
        original.push([path, b])
        delta.push([path, next])
      }
    }
    if (measure) {
      packs += wire(makePack(original))
      packed += wire(makePack(delta))
    }
  }
  assert.ok(tiles > 1)
  if (measure) {
    floor('far/1', before, after)
    floor('far1 packs', packs, packed)
  }
}
console.log('ok far delta including fixture', tiles, 'tiles,', faces, 'faces')
