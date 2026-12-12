// Thin transport for the assembler. fit is in metres like the shared kit. Return mm to Open3D.
import { readFileSync } from 'node:fs'
import { furnish, leather } from '../interior-kit.mjs'

const spec = JSON.parse(readFileSync(0, 'utf8'))
const { parts, layout, wheel, entry } = furnish(spec)
const slots = Object.keys(leather)
const mm = v => v * 1000
process.stdout.write(JSON.stringify({
  layout, wheel: wheel.map(mm), palette: Object.values(leather), hubColour: leather.hub,
  entry: Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, mm(v)])),
  upholstery: ['seat', 'bolster', 'insert'].map(name => slots.indexOf(name)),
  parts: parts.map(({ P, T, slot, door, badgeUV }) => [P.map(p => p.map(mm)), T, slots.indexOf(slot), door ?? 0, badgeUV]),
}))
