// @ts-nocheck
// Test the selected core against the small synthetic BAY1 tile before copying either build.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const wasm = readFileSync(process.argv[2])
const raw = readFileSync(0)
const tail = raw.subarray(Number(process.argv[3]))
if (tail.toString('ascii', 0, 4) !== 'SFF1') throw new Error('Missing fixture trailer')
const { exports: core } = new WebAssembly.Instance(new WebAssembly.Module(wasm), {})
function put(bytes: NonSharedBuffer | Buffer<ArrayBuffer>) {
  const p = core.bay_room(bytes.length)
  new Uint8Array(core.memory.buffer, p, bytes.length).set(bytes)
}
function load(bytes: NonSharedBuffer | Buffer<ArrayBuffer>) {
  core.bay_begin()
  put(bytes)
  if (core.bay_load() <= 0) throw new Error('Rejected SFF1 tile')
}
load(raw)
put(raw)
const size = core.bay_cook(1)
if (size <= 0) throw new Error('Failed to cook SFF1 tile')
const cooked = Buffer.from(new Uint8Array(core.memory.buffer, core.bay_cooked(), size))
if (!cooked.subarray(-tail.length).equals(tail)) throw new Error('Cook changed SFF1 records')
load(cooked)
console.log(createHash('sha256').update(wasm).digest('hex'))
