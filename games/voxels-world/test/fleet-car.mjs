// Where a fleet car's record comes from (main/fleet-car.ts): the release's cars folder, and the page's own copy when the
// release has none (an older dist folder). Node only, no GPU.
//
//   node games/voxels-world/test/fleet-car.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

const realm = { world: 'sf', rules: {}, street: { life: 'life.json', cars: '/release/cars/' } }
globalThis.document = { getElementById: (id) => (id === 'realm' ? { textContent: JSON.stringify(realm) } : null), documentElement: { dataset: {} } }
globalThis.location = new URL('http://realm.test/play/')

const asked = []
let answer = () => new Response('', { status: 404 })
globalThis.fetch = async (url) => { asked.push(String(url)); return answer(String(url)) }

const { fleetCarLoader } = await import('../places/sf/main/fleet-car.ts')
const load = fleetCarLoader(['coupe'], async (url, record) => ({ url, record }))
const record = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
const release = 'http://realm.test/release/cars/coupe.json'
const own = (url) => url.startsWith('file:') && url.endsWith('/page/valet/coupe.json')

test('a release with no record of the car (404) falls back to the page\'s own, which its files are resolved against', async () => {
  asked.length = 0
  answer = (url) => (own(url) ? record({ cells: 1 }) : new Response('', { status: 404 }))
  const car = await load('coupe')
  assert.equal(asked[0], release)
  assert.ok(own(asked[1]) && asked.length === 2, asked.join(' '))
  assert.equal(car.url, asked[1])
  assert.deepEqual(car.record, { cells: 1, modelId: 'coupe' })
})

test('the release\'s record is used when it has one, and any other fault is still told', async () => {
  asked.length = 0
  answer = () => record({ cells: 2 })
  assert.equal((await load('coupe')).url, release)
  assert.equal(asked.length, 1)
  asked.length = 0
  answer = () => new Response('', { status: 500 })
  await assert.rejects(load('coupe'), /coupe \(500\)/)
  assert.equal(asked.length, 1)
  answer = () => new Response('', { status: 404 })
  await assert.rejects(load('coupe'), /coupe \(404\)/)
})
