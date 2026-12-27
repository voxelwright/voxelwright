// A built San Francisco in one core, held as a shared world's process holds it (world.mjs), for a check with no page: the
// release's pointer, manifest, rules, landmarks, kerbs, bridges and marks through ground.mjs and page/bay.ts `hold`, every
// tile checked against the manifest as it comes.
import { ground } from '../../ground.mjs'
import { unpin } from '../../page/bay/residency.ts'

/** Pin the walk's 200 m of ground in each direction, as the page pins a placement. Expiring tiles by
 * elapsed milliseconds could also drop the ones just loaded if the clock ticked before `forget` ran. */
export async function streamGround(bay, core, x, z) {
  const box = [x - 2000, z - 2000, x + 2000, z + 2000, 1], pins = []
  try {
    const why = await bay.ground(core, ...box, undefined, pins)
    if (why) throw new Error(`the ground at ${x},${z} did not come: ${why}`)
    const went = bay.releaseMakerTiles(core)
    if (!bay.holds(core, ...box)) throw new Error(`the ground at ${x},${z} did not stay`)
    return went
  } finally {
    unpin(pins)
  }
}

/** `core`: the bytes of the core that build was made with. Import nothing that makes a `document` before this has run. */
export async function openCity(dist, bytes) {
  const held = await ground(dist), buffer = (b) => (b ? new Uint8Array(b).slice().buffer : null), grew = []
  // (Loaded here and not at the top: page/bay.ts takes a `document` to mean a page's own address.)
  const bay = await import('../../page/bay.ts')
  const { hold, holding, holds, prepare } = bay
  const source = await hold({
    pointer: held.pointer, read: held.read, passed: held.passed, heroes: JSON.parse(held.heroes.toString('utf8')), heroesFile: buffer(held.heroes), squares: buffer(held.squares),
    kerbs: buffer(held.kerbs), bridges: buffer(held.bridges), landmarks: buffer(held.landmarks), tunnels: buffer(held.tunnels), rules: buffer(held.rules),
    taken: (_core, x0, z0, size) => { grew.push([x0 - 96, z0 - 96, x0 + size + 96, z0 + size + 96]) },
  })
  const core = (await WebAssembly.instantiate(bytes, {})).instance.exports
  core.fine_cells(1)
  core.bodies_set_env?.(1, 0, 0)
  await prepare(core, { roadMarks: held.marks })
  /** Tiles that came and went, and the most held at once. */
  const tally = { came: 0, went: 0, most: 0 }
  /** The finest ground round someone: what is wanted here comes, and what is not goes at once, where a world waits 20 s. */
  const stream = async (x, z) => {
    tally.went += await streamGround(bay, core, x, z)
    tally.came += grew.length
    for (const box of grew.splice(0)) core.world_regrow(...box)
    core.world_set_focus?.(Math.round(x), Math.round(z))
    tally.most = Math.max(tally.most, holding(core)[0])
  }
  // A walk ending a few blocks away may still share a survey tile. Check
  // actual ownership and the landing in the core before claiming a reload.
  const releaseLanding = ([x, z]) => {
    tally.went += bay.releaseMakerTiles(core)
    return !holds(core, x, z, x + 1, z + 1, 1) && core.bay_room_floor(x, z) === -2147483648
  }
  return { core, stream, releaseLanding, tally, source, rules: held.rules }
}
