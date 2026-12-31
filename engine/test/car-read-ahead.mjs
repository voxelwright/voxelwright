// The next street car is fetched and decoded while the one before it uploads (#2269), with no browser: the holder
// (page/sculpted-car-runtime/read-ahead.ts) and the controller (page/husk-residency.ts). The fault it guards: uploads
// spread over frames held the queue, so every car waited out the upload of the one before it, then its own fetch.
import assert from 'node:assert/strict'
import { createHuskResidency, NEED_RIDDEN } from '../page/husk-residency.ts'
import { createReadAhead } from '../page/sculpted-car-runtime/read-ahead.ts'

let count = 0
const check = async (name, run) => { await run(); count++; console.log(`ok ${name}`) }
const turn = () => new Promise((resolve) => setImmediate(resolve))
const gate = () => { let open; const shut = new Promise((resolve) => { open = resolve }); return { shut, open } }

/** A street whose cars take a step to decode and a step to upload, both opened by the check. It counts decoded cars. */
const street = ({ variant = 'desktop', phoneMin, wants, host = {} }) => {
  const log = [], decoding = new Map(), uploading = new Map()
  let now = 0, most = 0
  const alive = new Set()
  const decode = async (id) => {
    log.push(`decode ${id}`)
    const token = { id }
    alive.add(token); most = Math.max(most, alive.size)
    const g = gate(); decoding.set(id, g)
    await g.shut
    return token
  }
  const ahead = createReadAhead()
  const letGo = async (held) => { alive.delete(await held) }
  let held = null
  const residency = createHuskResidency({
    variant, phoneMin,
    urls: new Map(['a', 'b', 'c', 'd'].map((id) => [id, []])),
    demand: (out) => { for (const [id, d] of Object.entries(wants)) out.set(id, d) },
    host: {
      async loadModel(id, _urls, onDecoded) {
        if (held && ahead.id !== id) letGo(held)
        const token = await (ahead.take(id, () => decode(id)) ?? decode(id))
        held = null
        log.push(`upload ${id}`)
        onDecoded()
        const g = gate(); uploading.set(id, g)
        await g.shut
        alive.delete(token)
        return id
      },
      readAhead(id) {
        if (id === null) { if (held) letGo(held); held = null; return ahead.drop() }
        ahead.start(id, () => (held = decode(id)))
      },
      demoteToLod2: () => true,
      whenModelReady: async () => {},
      ...host,
    },
  })
  return {
    log, residency, wants,
    tick: () => { const t = residency.tick(now += 16); return t },
    async decoded(id) { decoding.get(id).open(); await turn() },
    async uploaded(id) { uploading.get(id).open(); await turn() },
    most: () => most, decodedNow: () => alive.size,
  }
}

await check('on a desktop the next car is decoded while this one uploads, and then only uploads', async () => {
  const s = street({ wants: { a: 10, b: 20, c: 30 } })
  s.tick(); await turn()
  assert.deepEqual(s.log, ['decode a'], 'nothing beside a car that is still being fetched')
  await s.decoded('a')
  assert.deepEqual(s.log, ['decode a', 'upload a', 'decode b'])
  await s.decoded('b')
  await turn()
  assert.equal(s.log.length, 3, 'a third car waits: two decoded cars are the most')
  await s.uploaded('a')
  s.tick(); await turn()
  assert.deepEqual(s.log.slice(3), ['upload b', 'decode c'], 'b goes straight to its upload')
  assert.equal(s.most(), 2)
})

await check('a nearer car that turns up takes its turn, and the one decoded ahead is let go', async () => {
  const s = street({ wants: { a: 10, b: 20 } })
  s.tick(); await turn()
  await s.decoded('a')
  await s.decoded('b')
  s.wants.c = 1
  await s.uploaded('a')
  s.tick(); await turn()
  assert.equal(s.log.at(-1), 'decode c')
  assert.equal(s.decodedNow(), 1, "b's memory is given back")
  s.wants.d = 2
  await s.decoded('c')
  assert.deepEqual(s.log.slice(-2), ['upload c', 'decode d'])
  assert.equal(s.most(), 2)
})

await check('a car nobody wants any more is let go when the upload ends', async () => {
  const s = street({ wants: { a: 10, b: 20 } })
  s.tick(); await turn()
  await s.decoded('a')
  await s.decoded('b')
  delete s.wants.b
  await s.uploaded('a')
  assert.equal(s.tick(), null)
  await turn()
  assert.equal(s.decodedNow(), 0)
})

await check('phones, and a desktop on the smallest preset, decode one car at a time', async () => {
  for (const o of [{ variant: 'phone' }, { variant: 'desktop', phoneMin: () => true }]) {
    const s = street({ ...o, wants: { a: NEED_RIDDEN, b: 20 } })
    s.tick(); await turn()
    await s.decoded('a')
    assert.deepEqual(s.log, ['decode a', 'upload a'])
  }
})

await check('one let go inside the workers keeps its place until it is out, so there is never a third', async () => {
  const ahead = createReadAhead(), b = gate(), started = []
  const start = (id, wait) => ahead.start(id, async () => { started.push(id); await wait; return id })
  start('b', b.shut)
  ahead.drop()
  start('c')
  assert.deepEqual(started, ['b'])
  b.open(); await turn()
  start('c')
  assert.deepEqual(started, ['b', 'c'])
  assert.equal(await ahead.take('c', assert.fail), 'c')
  assert.equal(ahead.take('c', assert.fail), null, 'and it is given once')
})

await check('a decode that failed ahead is asked for again by the load itself', async () => {
  const ahead = createReadAhead()
  ahead.start('b', async () => { throw new Error('connection dropped') })
  await turn()
  assert.equal(await ahead.take('b', async () => 'again'), 'again')
  ahead.start('b', async () => { throw new Error('connection dropped') })
  await assert.rejects(ahead.take('b', async () => { throw new Error('404') }), /404/)
})

console.log(`car-read-ahead: ${count} checks`)
