// What a made-up city with rebuilt buildings is bound to besides its survey, rules and page core (#2580,
// page/building-inputs.ts), for the checks that need no real one.
import { createHash } from 'node:crypto'
import type { BinaryLike } from 'node:crypto'
import { BUILDING_INPUTS } from '../../page/building-inputs.ts'

const sha = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex')
/** The files beside its release. No core reads these: a landmark list with none in it, and a few words for each pack. */
export const sideFiles = Object.fromEntries(BUILDING_INPUTS.map((name) => [name, Buffer.from(name === 'heroes.json' ? '[]' : `this city's ${name}`)]))
/** Its shops and plazas, which only a page asks for. */
export const placesFile = Buffer.from('{"places":[]}')
/** The rest of its manifest's `buildings`: `files` by digest, and the core its servers run. */
export const boundTo = (files: Record<string, BinaryLike> = sideFiles, server = 'full core') => ({ serverCoreSha256: sha(server), placesSha256: sha(placesFile), inputs: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha(bytes)])) })
