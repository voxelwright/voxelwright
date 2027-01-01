// Somebody close beside the runner (#2061), with the parts the page itself is made of: who was drawn by people.ts, the walk
// back after a ragdoll, a renderer replaced after a lost GPU, and a fall as the shared world tells it. What the rule
// itself allows is in engine/test/social-ui.mjs.
import assert from 'node:assert/strict'
import { test } from 'node:test'

Object.assign(globalThis, {
  document: undefined, location: { search: '', pathname: '/', hostname: 'localhost' }, addEventListener() {}, matchMedia: () => ({ matches: false }),
  GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }, GPUBufferUsage: { COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 },
})
const { people } = await import('../../../engine/page/people.ts')
const { behindAt } = await import('../../../engine/page/person.ts')
const { createWalkBack } = await import('../../../engine/page/ragdoll-bridge.ts')
const { createSocial } = await import('../../../engine/page/social.ts')
const { IS } = await import('../../../engine/page/figure-told.ts')
const { closeSocial } = await import('../places/sf/main/close-social.ts')
type Folk = Awaited<ReturnType<typeof people>>
type Body = import('../../../engine/page/people.ts').Person
type View = import('../../../engine/page/march.ts').View

/** Enough of a device for people.ts to work out whom it draws. */
const device = () => {
  const made = () => ({ destroy() {}, createView: () => ({}) }), pipeline = async () => ({})
  return {
    features: new Set(), limits: { minUniformBufferOffsetAlignment: 256, maxBufferSize: 256 << 20 }, queue: { writeBuffer() {}, writeTexture() {}, copyExternalImageToTexture() {}, submit() {}, onSubmittedWorkDone: pipeline },
    createTexture: made, createBuffer: made, createBindGroup: made, createSampler: made, createBindGroupLayout: made, createPipelineLayout: made,
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }), createRenderPipeline: made, createComputePipeline: made, createRenderPipelineAsync: pipeline, createComputePipelineAsync: pipeline,
  }
}
const march = { globals: {}, sun: { all: {}, s: [0, 1, 0] }, localLights: { buffer: {} }, tubeLights: { buffer: {} }, knobs: { buffer: {} }, panes: () => ({}) }
const drawing = async (): Promise<Folk> => people(device() as unknown as GPUDevice, 'rg11b10ufloat', march as never)

const PITCH = -0.06, cp = Math.cos(PITCH), sp = Math.sin(PITCH), eye = behindAt([0, 0, 0], 0, PITCH)
const view = { eye, eyeFine: eye, forward: [0, sp, -cp], right: [1, 0, 0], up: [0, cp, sp], tanHalf: 0.55 } as unknown as View
const at = (metres: number, deg: number): [number, number, number] => [metres * 10 * Math.sin(deg * Math.PI / 180), 0, -metres * 10 * Math.cos(deg * Math.PI / 180)]
const resident = (where: [number, number, number], seed = 1, more: Partial<Body> = {}): Body => ({ at: where, yaw: 0, seed, name: 'Resident', ...more } as Body)

type Wiring = Partial<Parameters<typeof closeSocial>[0]>
/** A street page with nobody in the cone: `frame` draws them, then looks who is to be greeted, as frame-loop.ts does. */
function street(first: Folk, wiring: Wiring = {}, more: { candidates?: () => []; disabled?: () => boolean } = {}) {
  let nowMs = 50_000, folk = first, key: ((code: string) => boolean | void) | undefined
  const social = createSocial({
    input: { push: (mode) => { key = (code) => mode.key?.(code, undefined as never); return () => {} } }, now: () => nowMs, pollMs: 0, observer: () => ({ at: [0, 0, 0], forward: view.forward as [number, number, number], yaw: 0 }),
    close: closeSocial({ view: () => view, getFolk: () => folk, others: null, kind: () => 0, cars: () => 0, ...wiring }), ...more,
  })
  return {
    social,
    draws(next: Folk) { folk = next },
    frame(ms = 16) { nowMs += ms; folk.prepare({ format: 'rg11b10ufloat', size: [1280, 720] } as never, view, nowMs / 1000); social.frame(); return social.target?.candidate.id ?? null },
    greets() { return key?.('KeyG') === true },
    /** What G and H do: to whom they speak, or that they are the page's own. */
    keys() { return ['KeyG', 'KeyH'].map((k) => { const was = social.lastResult; return key?.(k) !== true ? 'page' : social.lastResult === was ? 'taken' : `${social.lastResult?.action} ${social.lastResult?.actorId}` }).join(', ') },
  }
}

test('somebody 1.0 m off, 75° to the right and drawn there is greeted', async () => {
  const folk = await drawing(), page = street(folk), list = [resident(at(1, 75))]
  folk.from = [() => { page.social.observeLocal(list); return list }]
  assert.equal(page.frame(), 'local:1')
  assert.ok(page.greets())
  assert.equal(page.social.lastResult?.actorId, 'local:1')
})

test('by where they are drawn on their way back to their place, not by where the street has them', async () => {
  const folk = await drawing(), page = street(folk), back = createWalkBack(), place = resident([10, 0, -2])
  // As tier2.ts observes them: where the street has them is told, and where the walk back has them is drawn.
  let lies: { feetPos: [number, number, number] } | null = { feetPos: [9, 0, 40] }, drawn: Body = place
  folk.from = [(_view, s) => { page.social.observeLocal([place]); drawn = back.step(place, lies as never, s); return [drawn] }]
  page.frame(); lies = null
  let behind = 0, near = 0
  for (let i = 0; i < 60 * 30 && (i < 2 || drawn !== place); i++) {
    const who = page.frame(), z = drawn.at[2]
    if (z > 0) { behind++; assert.equal(who, null, `drawn ${z.toFixed(2)} cells behind the runner`) }
    if (z > 0 && z < 2) near++
    if (z < -1) assert.equal(who, 'local:1', `drawn beside them at ${z.toFixed(2)}`)
    if (who) assert.deepEqual(page.social.target!.candidate.at, drawn.at)
  }
  assert.ok(behind > 60 && near > 3, `behind for ${behind} frames, ${near} of them by less than 2 cells`)
  assert.equal(drawn, place)
  assert.equal(page.frame(), 'local:1', 'and once they are back')
})

test('not while another is drawn beside them whom the street has elsewhere', async () => {
  const folk = await drawing(), page = street(folk), a = resident([10, 0, -8]), b = resident([10, 0, 38], 2)
  let drawnB: Body = resident([10, 0, -2], 2)
  folk.from = [() => { page.social.observeLocal([a, b]); return [a, drawnB] }]
  assert.equal(page.frame(), null)
  assert.equal(page.keys(), 'page, page')
  drawnB = b
  assert.equal(page.frame(), 'local:1', 'and once that one is drawn at their own place')
})

test('not one of two people told of by one seed', async () => {
  const folk = await drawing(), page = street(folk), here = resident(at(1, 75)), twin = resident([400, 0, 300])
  let lists: Body[][] = [[twin], [here]]
  folk.from = [() => { page.social.observeLocal(lists[0]!); return lists[0]! }, () => { page.social.observeLocal(lists[1]!); return lists[1]! }]
  assert.equal(page.frame(), null, 'a twin in another list')
  for (const both of [[twin, here], [here, twin]]) { lists = [both, []]; assert.equal(page.frame(), null, 'a twin in the same list') }
  lists = [[here], [resident([400, 0, 300], 2)]]
  assert.equal(page.frame(), 'local:1')
})

test('asked of the renderer there is, after a lost GPU as before it', async () => {
  const { rebindTier2Gpu } = await import('../places/sf/main/tier2-recovery.ts')
  const before = await drawing(), after = await drawing(), gpuSvc: { pipelines: { folk: Folk } | null } = { pipelines: { folk: before } }, list = [resident(at(1, 75))]
  const page = street(before, { getFolk: () => gpuSvc.pipelines?.folk ?? null })
  before.from = [() => { page.social.observeLocal(list); return list }]
  assert.equal(page.frame(), 'local:1')
  gpuSvc.pipelines = null
  page.social.observeLocal(list); page.social.frame()
  assert.equal(page.social.target, null, 'nobody is drawn while it is away')
  const none = () => null
  gpuSvc.pipelines = { folk: after }
  await rebindTier2Gpu({ gpu: {}, device: {}, world: {}, march: {}, farModel: {}, pipelines: gpuSvc.pipelines } as never, {
    gpuSvc, worldUi: {}, moverBridge: { rebindGpu() {} }, bootHuskStreet() {}, getToolsApi: none, retainedFolk: { from: before.from }, getPlayFeat: none, getCombatSpells: none,
    getStreetKept: none, getRacingBoot: none, getAvatarCtrl: none, bindCombatServices() {},
  } as never)
  before.from = []
  page.draws(after)
  assert.equal(page.frame(), 'local:1', 'drawn by the new one')
  after.from = [() => { page.social.observeLocal(list); return [] }]
  assert.equal(page.frame(), null, 'and not once that draws nobody')
})

test('a page that told of people while social was disabled takes nobody for two after it', async () => {
  let off = false
  const folk = await drawing(), page = street(folk, {}, { disabled: () => off }), list = [resident(at(1, 75))]
  folk.from = [() => { page.social.observeLocal(list); return list }]
  assert.equal(page.frame(), 'local:1')
  off = true
  for (let i = 0; i < 100; i++) assert.equal(page.frame(), null)
  off = false
  assert.equal(page.frame(), 'local:1', 'in the first frame after it')
  // (Told, and then disabled before the frame looks.)
  page.social.observeLocal(list); off = true; page.social.frame(); off = false
  assert.equal(page.frame(), 'local:1')
})

test('not somebody of a shared world from the moment it is told that they are down', async () => {
  const { presence } = await import('../../../engine/page/presence.ts')
  for (const fall of [{ down: true }, { act: { f: IS.down } }, { act: { f: IS.down | IS.out } }]) {
    const folk = await drawing(), T = 1_800_000_000_000, mono = performance.now, every = globalThis.setInterval
    let clock = T
    const far = { me: 'viewer', here() {}, say() {}, clock: () => clock / 1000 } as unknown as { onhere(who: unknown): void }
    performance.now = () => clock - T + 1000
    globalThis.setInterval = (() => 0) as never
    try {
      const others = presence(far as never, folk, { line: {}, heard() {} } as never, () => ({ at: [0, 0, 0], yaw: 0 }), new Set()), spot = at(1, 75)
      // (As person-shadow.ts offers them: the town's residents, by `rule/name`. Somebody at another page has a bare id and is never offered.)
      const page = street(folk, { others }, { candidates: () => (others.where('town/bram') ? [{ id: 'town/bram', name: 'Bram', at: others.where('town/bram'), remote: true, seed: 7 }] : []) as never })
      const tell = (more = {}) => far.onhere({ by: 'town/bram', name: 'Bram', seat: false, yaw: 0, was: 7, t: clock - 50, at: spot, ...more })
      let who: string | null = null
      for (let f = 0; f < 60; f++) { clock += 1000 / 60; if (f % 6 === 0) tell(); who = page.frame(1000 / 60) }
      assert.equal(who, 'town/bram', 'on their feet they are greeted')
      assert.equal(page.keys(), 'greet town/bram, antagonize town/bram')
      tell(fall)
      assert.equal(others.everyone()[0]!.doing.down, false, 'not drawn lying yet')
      assert.equal(page.social.target?.candidate.id, 'town/bram', 'the prompt is still up')
      assert.equal(page.keys(), 'page, page', `${JSON.stringify(fall)}, told between the frame and the key`)
      for (let f = 0; f < 30; f++) { clock += 1000 / 60; assert.equal(page.frame(1000 / 60), null, `${JSON.stringify(fall)}, frame ${f + 1}`) }
      tell(fall.act ? { act: { f: IS.rising } } : {})
      for (let f = 0; f < 90; f++) { clock += 1000 / 60; who = page.frame(1000 / 60) }
      assert.equal(who, 'town/bram', 'up again')
      tell({ gone: true })
      assert.equal(page.social.target?.candidate.id, 'town/bram')
      assert.equal(page.keys(), 'page, page', 'gone between the frame and the key')
    } finally { performance.now = mono; globalThis.setInterval = every }
  }
})
