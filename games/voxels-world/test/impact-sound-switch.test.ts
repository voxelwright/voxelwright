// #2969. Whether what someone on foot breaks is heard as what it is made of goes by the powered run itself, as its dust, its
// walls and its pose do, and not by `?rupture=1` in the address alone. The page's own sound (`createDeferredSound`, `sound`,
// `hearing`), over an audio context that plays nothing.
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { BREAK, WORLD } from '../../../engine/page/sound/kinds.ts'
import { createDeferredSound, type DeferredSoundContext } from '../places/sf/main/deferred-sound.ts'

/** Anything asked of it is there, can be called and is empty. */
const nothing = (own: object = {}): any => new Proxy(Object.assign(() => undefined, own), {
  get: (to: any, key) => key in to ? to[key] : key === 'then' || typeof key === 'symbol' ? undefined : to[key] = nothing(),
  apply: () => nothing(),
})

function page(t: TestContext) {
  const mine = {
    AudioContext: class { constructor() { return nothing({ state: 'running', sampleRate: 48000, currentTime: 0 }) } },
    AudioWorkletNode: class { constructor() { return nothing() } },
    addEventListener() {}, removeEventListener() {},
    fetch: async () => ({ ok: false, status: 404 }),
  }
  for (const [key, value] of Object.entries(mine)) {
    const was = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    t.after(() => was ? Object.defineProperty(globalThis, key, was) : Reflect.deleteProperty(globalThis, key))
  }
}

/** What is played when a runner goes through the cafe's back wall, as saved. `barging`: what the powered run has set on them. */
async function heard(address: string, barging: object | null) {
  const me = { id: 10, on: true, voice: null, barging }, hooks = { me, alive: { riding: null, inside: false, tune: {}, things: [] } }
  const deps = {
    core: { ground_at: () => 0, top_at: () => 0, paving_at: () => 8, world_kind: () => 0 },
    query: new URLSearchParams(address), skipSound: true, phone: false, controls: nothing(), over: nothing(), canvas: nothing(), pwa: nothing(),
    getPlayHooks: () => hooks, getLost: () => false, getFirst: () => null, getFlames: () => new Float32Array(0), getBodies: () => 0, getHour: () => 12,
    getPillars: () => null, getSyncRadioTriggers: () => null,
  }
  const made = createDeferredSound({ deps, march: { rain: 0, under: false }, atmosphereExt: { marinePiers: [] }, afterLoaderGone: Promise.resolve() } as unknown as DeferredSoundContext)
  made.bind({} as Parameters<typeof made.bind>[0])
  const ears = await made.startSound()
  assert.ok(ears, 'the sound starts')
  const played: unknown[] = []
  made.audioOwner.soundVoice!.play = (patch) => { played.push(patch); return true }
  const wall = { a: 10, b: 0, at: [5, 10, -5], speed: 46.5, push: 1785, kindB: 9, flags: 13, took: [0, 0], way: [0, 0, 1] }
  ears.told({ edits: [], born: [], gone: [], dust: [], moves: [], broke: [], bursts: [], fire: null, live: [], figures: [], struck: [wall] } as unknown as Parameters<typeof ears.told>[0], new Map())
  return played
}

test('a wall is heard breaking where the powered run tears it, and `?rupture=1` alone changes nothing', async (t) => {
  page(t)
  const today = await heard('', null), on = await heard('poweredStrike=1&rupture=1', {})
  assert.ok(today.includes(WORLD.bodyBump) && !today.includes(BREAK.plaster) && !today.includes(WORLD.boom), 'off, it is the thud of the body')
  assert.ok(on.includes(BREAK.plaster) && on.includes(WORLD.boom) && on.includes(WORLD.bodyBump), 'on, it breaks over the same thud')
  assert.deepEqual(await heard('rupture=1', null), today)
  assert.deepEqual(await heard('poweredStrike=1', null), today)
})
