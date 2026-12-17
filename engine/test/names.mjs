// Shop names are architecture, not advertising (#1867, release/v1-vision.md "Advertising placements"): they hang by the code that
// hangs an advertisement, from a list of their own, and nothing that lists or swaps advertising may ever see one. This runs the
// page's own mountPlacements on a stand-in GPU device with one advertisement and two names. It shows that:
//   (a) each list refuses the other's kind, and a name without its picture;
//   (b) `records`, `total`, `standing` and `realm.signs` hold the advertisement alone, and setting a name's id there changes nothing;
//   (c) a name lays no cells of its own and its face stands where the list puts it, at the city's heights;
//   (d) an advertisement's id used again by a name is refused, not taken over.
//
//   node test/names.mjs
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

Object.assign(globalThis, {
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
  GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 },
  GPUBufferUsage: { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 },
})
const device = {
  createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
  createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
  createSampler: () => ({}), createTexture: () => ({ createView: () => ({}), destroy() {} }), createBuffer: () => ({ destroy() {} }),
  createBindGroup: () => ({}), createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }),
  queue: { submit() {}, writeBuffer() {}, copyExternalImageToTexture() {} },
}
const { mountPlacements, parseNames, shapeName, wrongPlacements } = await import('../page/placements.ts')
const { signs } = await import('../page/signs.ts')

const advert = {
  id: 'ad-1', kind: 'wall', mount: 'facade', host: 'way/1', face: { centre: [50960, 48, 70820], turn: 85, tilt: 0, size: [4, 2] },
  frame: { border: 0.1, deep: 0.2, posts: [] }, light: 'none', source: 'seen', evidence: [], error_cm: 2, state: 'standing',
}
const name = { ...advert, id: 'w01-0-7-51', kind: 'name', face: { ...advert.face, centre: [50960, 44, 70830] }, frame: { border: 0, deep: 0, posts: [] }, picture: 'w01-0-7-51.jpg' }
const pane = { ...name, id: 'w01-0-9-80', face: { ...advert.face, centre: [50960, 43, 70840] }, picture: 'w01-0-9-80.png', cut: true }
const file = (...names) => ({ version: 1, names })

check(wrongPlacements({ version: 1, placements: [advert] }).length === 0 && parseNames(file(name, pane)).refused.length === 0, 'both lists are good as they are')
check(wrongPlacements({ version: 1, placements: [advert, name] }).some((e) => e.includes(name.id)), 'the advertising list refuses a name')
check(parseNames(file(name, advert)).refused.some((e) => e.includes(advert.id)), 'the list of names refuses an advertisement')
check(parseNames(file({ ...name, picture: undefined }, { ...pane, picture: '../x.png' })).valid.length === 0, 'a name without a picture beside the list is refused')
check(shapeName(name).runs.length === 0 && shapeName(name).cellCount === 0, 'a name lays no cells of its own')

const warn = console.warn
console.warn = () => {}
const laid = []
const hung = await mountPlacements({
  file: { version: 1, placements: [advert] }, names: { file: file(name, pane, { ...name, id: advert.id }), at: 'http://x/sf/names/names.json' },
  device, format: 'bgra8unorm', passes: { add() {} }, lay: (e) => { laid.push(e) }, done: () => laid.length, edits: () => laid, kind: () => 1, feet: () => 0,
  view: () => ({}), canvas: {}, day: () => 1, dull: () => 0, reach: () => 0, cell: () => 1,
})
console.warn = warn
const stats = hung.stats()
check(hung.records.length === 1 && hung.records[0].id === advert.id && stats.total === 1 && stats.standing === 1, `records hold the advertisement alone (${stats.total} of ${stats.standing} standing)`)
check(signs.list().length === 1 && signs.list()[0].id === advert.id, `realm.signs lists ${signs.list().map((s) => s.id).join(', ')}`)
check(hung.names.length >= 2 && stats.names === 2, `${stats.names} names hang in a list of their own`)
check(stats.refused.some((r) => r.includes(advert.id)), "a name with an advertisement's id is refused")
let swapped = false
try { swapped = signs.set(name.id, { text: 'BUY' }) === true } catch { /* an unknown sign */ }
check(!swapped && !signs.list().some((s) => s.id === name.id), 'nobody can swap what a name shows')
check(Math.abs(shapeName(name).basis.centre[1] - 440) < 1e-6, 'a face stands where the list puts it')
check(Math.abs(hung.box(name.id)[1] - (440 - 10 - 10)) <= 1 && laid.length > 0, 'and the page hangs it at the city\'s heights, 1 m under the survey\'s')
hung.destroy()

if (failures.length) { console.error(`names: ${failures.length} failed`); process.exit(1) }
console.log('names: all passed')
process.exit(0)
