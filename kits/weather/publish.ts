// Publish a portable document, including the resolved shared function and guard.
import { readFileSync } from 'node:fs'
import { shaderBundle } from '../../engine/shader/bundle.ts'
import { materialLibrary } from '../../engine/shader/material.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const files = new Map([
  ['rain.vxshader', read('rain.vxshader')],
  ['curves.vxshader', read('../../engine/shader/examples/curves.vxshader')],
])
const linked = shaderBundle(files).compile('rain.vxshader')
if (!linked.ok) throw new Error(JSON.stringify(linked.diagnostics))
const doc = materialLibrary({ getItem: () => null, setItem() { throw Error('Use serialize to publish') } }).create('rain', {
  source: linked.standalone, resources: {}, protectedTargets: [{ kind: 'guard', layer: 'film' }],
  instances: { dense: {}, porous: { absorption: 0.56, film_roughness: 0.38 } },
})
console.log(JSON.stringify(JSON.parse(doc.serialize()), null, 2))
