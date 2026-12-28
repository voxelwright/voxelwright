// An authored landmark keeps its ground: no generated building is raised where one stands (#2580).
import assert from 'node:assert/strict'
import { place } from '../page/bay.ts'
import { authored, inside, landmarkCore, landmarkOf } from '../bay/landmark_lots.mjs'

const core = await landmarkCore(), heroes = authored()
const square = (x, z, half, special = 0) => ({
  special, bounds: [x - half, z - half, x + half, z + half],
  verts: [[x - half, z - half, 0], [x + half, z - half, 0], [x + half, z + half, 0], [x - half, z + half, 4]],
})
const at = (name) => { const p = place(...heroes.find((h) => h.name === name).at); return [Math.round(p.x), Math.round(p.z)] }

for (const name of ['Salesforce Tower', 'City Hall', 'Sutro Tower']) {
  assert.equal(landmarkOf(core, heroes, square(...at(name), 100)), name, `${name} has lost its ground`)
}
const [x, z] = at('Salesforce Tower')
assert.equal(landmarkOf(core, heroes, square(x + 1200, z, 200)), null, 'the tower across the street is generated')
assert.equal(landmarkOf(core, heroes, square(x + 300, z, 300)), null, 'a landmark has to have the building, not only touch it')
assert.equal(landmarkOf(core, heroes, square(0, 0, 100, 2)), 'Transamerica Pyramid')
assert.equal(landmarkOf(core, heroes, square(0, 0, 100, 3)), null, 'the mark of a glass tower is no landmark')

// A courtyard is outside.
const ring = [...square(0, 0, 100).verts, ...square(0, 0, 40).verts]
assert.equal(inside(ring, 70, 0), true)
assert.equal(inside(ring, 0, 0), false)
console.log('landmark-lots ok')
