// The game's per-vertex tangent frames for the assembler's Python stages (#976): the engine's own `vertexTangentFrames`
// (engine/sf/oracle-diff.mjs, the frame husk-pack ships and the page's lit shader reads), so the normal bake and the gates
// that decode it never keep a second copy of the rule.
//   node frames.mjs <prefix>   reads <prefix>_pos.f32, _nrm.f32 (xyz per vertex), _uv.f32 (glTF uv per vertex), _idx.u32;
//   writes <prefix>_frame.f32 (T, B, N per vertex: 9 floats, unit)
import fs from 'node:fs'
import { vertexTangentFrames } from '../oracle-diff.mjs'

const prefix = process.argv[2]
if (!prefix) throw new Error('usage: node frames.mjs <prefix>')
const read = (k, T) => { const b = fs.readFileSync(`${prefix}_${k}`); return new T(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)) }
const f = vertexTangentFrames(read('pos.f32', Float32Array), read('nrm.f32', Float32Array), read('uv.f32', Float32Array), read('idx.u32', Uint32Array))
fs.writeFileSync(`${prefix}_frame.f32`, Buffer.from(f.buffer, f.byteOffset, f.byteLength))
