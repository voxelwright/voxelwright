// MikkTSpace tangents for reduce_fast.py (#1002). Corner-ordered raw files in, one vec4 per corner out.
//   node reduce_mikk.mjs <prefix>   reads <prefix>_pos.f32, _nrm.f32 (xyz per corner) and _uv.f32 (uv per corner, V already flipped
//   to Blender's import convention), writes <prefix>_tan.f32 (xyz tangent, w = bitangent sign)
import { generateTangents } from 'mikktspace'
import fs from 'node:fs'

const prefix = process.argv[2]
if (!prefix) throw new Error('usage: node reduce_mikk.mjs <prefix>')
const read = (k) => { const b = fs.readFileSync(`${prefix}_${k}.f32`); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice() }
const t = generateTangents(read('pos'), read('nrm'), read('uv'))
fs.writeFileSync(`${prefix}_tan.f32`, Buffer.from(t.buffer, t.byteOffset, t.byteLength))
