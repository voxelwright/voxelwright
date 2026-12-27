// What a walk through the fitted buildings (#2580) stood on, by digest. test/walk-buildings.mjs records it beside its walks and
// test/keep-buildings.mjs asks for the same again before it counts them, so both take it from here.
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** The files beside a release that every core takes, from what `ground` (ground.mjs) read. */
export const cityFiles = (held) => Object.fromEntries(Object.entries({
  'heroes.json': held.heroes, 'marks-squares.bin': held.squares, 'marks.bin': held.marks, 'kerbs.bin': held.kerbs,
  'bridges.bin': held.bridges, 'landmarks.bin': held.landmarks, 'tunnels.bin': held.tunnels,
}).map(([name, bytes]) => [name, bytes ? sha(bytes) : null]))

/** The digest of all the code that walks: the walker, the page's person and whatever they import, as one bundle. */
export async function walkerCode() {
  const { build } = await import('esbuild')
  const { outputFiles } = await build({
    absWorkingDir: fileURLToPath(new URL('../../', import.meta.url)), entryPoints: ['test/walk-buildings.mjs'],
    bundle: true, write: false, platform: 'node', format: 'esm', packages: 'external', logLevel: 'error',
  })
  return sha(outputFiles[0].contents)
}

const canonical = (v) => (Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v)
/** Canonical digest of a `walkInputs` record, stamped on each walk line so unsummarized records stay bound to their inputs. */
export const inputsDigest = (inputs) => sha(JSON.stringify(canonical(inputs)))
/** Canonical digest binding one walk record's full content and id to its `walkInputs`. */
export const recordDigest = (inputs, record) => {
  const { inputs: _, proof: __, ...body } = record
  return sha(JSON.stringify(canonical({ inputs, record: body })))
}

/** `core`, `routes` and `ways` are bytes, `ways` null where none were given, and `held` is what `ground` read. */
export const walkInputs = async ({ held, core, routes, ways = null, pace }) => ({
  core: sha(core), release: held.release, rules: sha(held.rules), files: cityFiles(held), routes: sha(routes), ways: ways && sha(ways), pace, walker: await walkerCode(),
})
