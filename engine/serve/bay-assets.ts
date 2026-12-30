// Bay packs, release tiles, characters, weapons, and static asset routes extracted from engine/serve.mjs (#1500).
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { foreign } from '../guard.mjs'
import { MIME_TYPES, isInsideDir } from '../http-util.mjs'
import { pilotDirectory, type Send } from './studio.ts'

/** What these routes serve of the release the worlds stand on (ground.mjs). */
export interface ServedGround {
  object(path: string): Promise<Uint8Array | null>
  heroes?: Uint8Array | null
  marks?: Uint8Array | null
  squares?: Uint8Array | null
  kerbs?: Uint8Array | null
  bridges?: Uint8Array | null
  landmarks?: Uint8Array | null
  tunnels?: Uint8Array | null
  pageRules?: Uint8Array | null
  map?: Uint8Array | null
  places?: (() => Promise<Uint8Array>) | false | null
}

/** What these routes take from serve.mjs. */
export interface BayAssetsContext {
  root: string
  /** Null: the generated town. */
  ground: ServedGround | null
  /** Makes one tile of the Earth, asked as `<frame> <level> <x> <z>`. */
  earth: (ask: string) => Promise<void>
  send: Send
  streamFile: (res: import('node:http').ServerResponse, fullPath: string, contentType: string, opts?: { empty204?: boolean; onMissing?: (err: unknown) => void }) => Promise<void>
}

/**
 * Create handlers for `/characters/*`, `/weapons/*`, `/release/*`, and `/bay/*` routes.
 */
export function createBayAssetsHandler({ root, ground, earth, send, streamFile }: BayAssetsContext) {
  let earthRequests = 0, earthSince = Date.now()
  /** The road's marks (/bay/marks.bin), surveyed kerbs (/bay/kerbs.bin), elevated bridges (/bay/bridges.bin), streamed landmarks (/bay/landmarks.bin), tunnels (/bay/tunnels.bin), rules (/bay/rules.bin), neighborhood places (/bay/places.json) and 3D map binary (/bay/map.bin), once made. */
  let roadMarks: Promise<{ '/bay/marks.bin': Buffer<ArrayBuffer>; '/bay/marks-squares.bin': Buffer<ArrayBuffer>; }> | null = null, roadKerbs: Promise<Buffer<ArrayBuffer>> | null = null, roadBridges: Promise<Buffer<ArrayBuffer>> | null = null, placeLandmarks: Promise<Uint8Array> | null = null, placeLandmarksBr: Promise<Uint8Array<ArrayBuffer>> | null = null, placeTunnels: Promise<Uint8Array> | null = null, placeRules: Promise<Uint8Array<ArrayBuffer>> | null = null, navMap: Promise<Buffer<ArrayBuffer>> | null = null, bayPlaces: Promise<{ bytes: Uint8Array }> | null = null

  async function handleCharacterOrWeaponRoute(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse<import('node:http').IncomingMessage> & { req: import('node:http').IncomingMessage; }, url: URL) {
    if (req.method === 'GET' && url.pathname.startsWith('/characters/')) {
      if (foreign(req)) { send(res, 403, 'not from another site'); return true }
      const { LOCAL_CHARACTERS_DIR, SHIPPED_CHARACTERS_DIR, listPackedCharacters } = await import('../sf/character-pack.mjs')
      const rel = decodeURIComponent(url.pathname.slice('/characters/'.length))
      if (rel === 'manifest.json') {
        const characters = listPackedCharacters().map(({ path: _p, ...pub }) => pub)
        send(res, 200, JSON.stringify({ version: 1, characters }), MIME_TYPES['.json'])
        return true
      }
      if (!/^[a-z0-9._-]{1,96}\.(chr|glb|mot)$/i.test(rel)) { send(res, 403, 'invalid character file'); return true }
      // A local avatar can predate new motion clips. The renderer can still
      // borrow those clips from the shipped rig without replacing the avatar.
      const dirs = url.searchParams.get('shipped') === '1' ? [SHIPPED_CHARACTERS_DIR] : [LOCAL_CHARACTERS_DIR, SHIPPED_CHARACTERS_DIR]
      for (const dir of dirs) {
        const cand = resolve(dir, rel)
        if (isInsideDir(dir, cand) && existsSync(cand)) {
          const mime = rel.toLowerCase().endsWith('.glb') ? MIME_TYPES['.glb'] : MIME_TYPES['.chr']
          send(res, 200, await readFile(cand), mime)
          return true
        }
      }
      send(res, 404, 'character not found')
      return true
    }

    if (req.method === 'GET' && url.pathname.startsWith('/weapons/')) {
      if (foreign(req)) { send(res, 403, 'not from another site'); return true }
      const { DEFAULT_WEAPONS_DIR, LOCAL_WEAPONS_DIR } = await import('../sf/sketchfab-fetch.mjs')
      const rel = decodeURIComponent(url.pathname.slice('/weapons/'.length))
      if (!/^(manifest\.json|[a-z0-9._-]{1,64}\.glb)$/i.test(rel)) { send(res, 403, 'invalid weapon file'); return true }
      const dirs = [LOCAL_WEAPONS_DIR, DEFAULT_WEAPONS_DIR]
      for (const dir of dirs) {
        const cand = resolve(dir, rel)
        if (isInsideDir(dir, cand) && existsSync(cand)) {
          const mime = rel.toLowerCase().endsWith('.json') ? MIME_TYPES['.json'] : MIME_TYPES['.glb']
          send(res, 200, await readFile(cand), mime)
          return true
        }
      }
      send(res, 404, 'weapon not found')
      return true
    }

    return false
  }

  /**
   * Handle GET `/bay/*` and `/release/*`. Returns `true` if handled (synchronously or via `done`).
   */
  function handleBayAndReleaseRoute(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse<import('node:http').IncomingMessage> & { req: import('node:http').IncomingMessage; }, url: URL, done: (work: Promise<unknown>) => void) {
    // A tile of anywhere on Earth (#373, bay/earth.py): made the first time it is asked for, from open map data, by a
    // process of the bake's Python that this server keeps; kept on disk after. An empty tile (all sea) answers 204.
    const earthly = /^\/bay\/earth\/([0-9]{1,2}[ns][0-9]{1,5})\/([0-2])\/(-?[0-9]{1,7})_(-?[0-9]{1,7})\.bay$/.exec(url.pathname)
    if (earthly) {
      if (foreign(req)) { send(res, 403, 'not from another site'); return true }
      if (Date.now() - earthSince >= 60_000) { earthSince = Date.now(); earthRequests = 0 }
      if (++earthRequests > 240) { send(res, 429, 'too many Earth tiles requested this minute'); return true }
      const [, frame, level, tx, tz] = earthly, path = join(homedir(), '.village', 'engine', 'bay', 'earth', 'tiles', frame, level, `${tx}_${tz}.bay`)
      const none = (e: unknown) => send(res, 503, `no tile: ${String((e as Error)?.message ?? e).slice(0, 200)}`)
      const answer = () => streamFile(res, path, 'application/octet-stream', { empty204: true, onMissing: none })
      done((async () => {
        try {
          await stat(path)
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return none(e)
          try { await earth(`${frame} ${level} ${tx} ${tz}`) } catch (err) { return none(err) }
        }
        await answer()
      })())
      return true
    }
    // The release every world here stands on (#526): its pointer and its own objects, the bytes its worlds' processes hold.
    if (ground && url.pathname.startsWith('/release/')) {
      done(Promise.resolve().then(() => ground.object(decodeURIComponent(url.pathname.slice(9)))).then((bytes) => (bytes ? send(res, 200, bytes, url.pathname.endsWith('.json') ? MIME_TYPES['.json'] : 'application/octet-stream') : send(res, 404, 'not of the release this world holds'))))
      return true
    }
    // Its landmarks, road's marks, surveyed kerbs, elevated bridges, tunnels, rules and 3D map binary are the ones its worlds hold, for every page here.
    if (ground && ['/bay/heroes.json', '/bay/marks.bin', '/bay/marks-squares.bin', '/bay/kerbs.bin', '/bay/bridges.bin', '/bay/landmarks.bin', '/bay/tunnels.bin', '/bay/rules.bin', '/bay/map.bin'].includes(url.pathname)) {
      const bytes = url.pathname === '/bay/heroes.json' ? ground.heroes
        : url.pathname === '/bay/marks.bin' ? ground.marks
          : url.pathname === '/bay/marks-squares.bin' ? ground.squares
            : url.pathname === '/bay/kerbs.bin' ? ground.kerbs
              : url.pathname === '/bay/bridges.bin' ? ground.bridges
                : url.pathname === '/bay/landmarks.bin' ? ground.landmarks
                  : url.pathname === '/bay/tunnels.bin' ? ground.tunnels
                    : url.pathname === '/bay/rules.bin' ? ground.pageRules
                      : ground.map
      if (bytes) { send(res, 200, bytes, url.pathname.endsWith('.json') ? MIME_TYPES['.json'] : 'application/octet-stream'); return true }
      if (!['/bay/map.bin', '/bay/kerbs.bin', '/bay/bridges.bin', '/bay/landmarks.bin', '/bay/tunnels.bin', '/bay/rules.bin'].includes(url.pathname)) { send(res, 404, 'no road marks'); return true }
    }
    // Neighborhood storefronts & plazas (/bay/places.json), lazily compiled from sf/places-raw.json.br + brands.json + plazas.json.
    // A city with rebuilt buildings is bound to its own.
    if (url.pathname === '/bay/places.json' && ground?.places) {
      done(ground.places().then((bytes) => send(res, 200, bytes, MIME_TYPES['.json']), (e: Error) => { console.error(`no neighborhood places: ${e.message}`); send(res, 404, 'no neighborhood places') }))
      return true
    }
    if (url.pathname === '/bay/places.json') {
      bayPlaces ??= import('../sf/places.mjs').then((m) => m.buildPlaces())
      bayPlaces.then((made) => send(res, 200, made.bytes, MIME_TYPES['.json']), (e: Error) => { bayPlaces = null; console.error(`no neighborhood places: ${e.message}`); send(res, 404, 'no neighborhood places') })
      return true
    }
    // The 3D minimap & GPS navigation binary (/bay/map.bin), lazily compiled once from the staged SF release + street graphs.
    if (url.pathname === '/bay/map.bin') {
      const graphs = process.env.VILLAGE_BAY_GRAPHS ?? join(homedir(), '.village', 'engine', 'bay', 'sf-450-city', 'packs', 'graph')
      const relDir = pilotDirectory(root, 'tiles')
      // A worktree may have the packaged map without the source release tiles.
      const packed = join(root, 'dist-sf', 'bay', 'map.bin')
      if (!existsSync(join(relDir, 'tiles')) && existsSync(packed)) {
        done(readFile(packed).then(bytes => send(res, 200, bytes, MIME_TYPES['.bin'])))
        return true
      }
      navMap ??= Promise.all([import('../sf/map.mjs'), import('../sf/places.mjs').then((p) => p.buildPlaces().mapPlaces).catch(() => [])]).then(([m, extraPlaces]) => m.buildMap({ releaseDir: relDir, graphDir: graphs, extraPlaces: extraPlaces as never[] }).bytes) // map.mjs's `[]` default reads as never[]
      navMap.then((bytes) => send(res, 200, bytes, 'application/octet-stream'), (e: Error) => { navMap = null; console.error(`no 3D map binary: ${e.message}`); send(res, 404, 'no 3D map') })
      return true
    }
    // The road's marks for the whole city (#450, sf/marks.mjs over the city run's street graphs), as sf/build.mjs writes
    // them beside a realm's tiles: made once, the first time they are asked for.
    if (url.pathname === '/bay/marks.bin' || url.pathname === '/bay/marks-squares.bin') {
      const graphs = process.env.VILLAGE_BAY_GRAPHS ?? join(homedir(), '.village', 'engine', 'bay', 'sf-450-city', 'packs', 'graph')
      roadMarks ??= import('../sf/marks.mjs').then((m) => { const made = m.marksIn(graphs); return { '/bay/marks.bin': m.marksBytes(made), '/bay/marks-squares.bin': m.squaresBytes(made) } })
      roadMarks.then((files) => send(res, 200, files[url.pathname as keyof typeof files], 'application/octet-stream'), (e: Error) => { roadMarks = null; console.error(`no road marks from ${graphs}: ${e.message}`); send(res, 404, 'no road marks') })
      return true
    }
    if (url.pathname === '/bay/kerbs.bin') {
      const graphs = process.env.VILLAGE_BAY_GRAPHS ?? join(homedir(), '.village', 'engine', 'bay', 'sf-450-city', 'packs', 'graph')
      roadKerbs ??= import('../sf/kerbs.mjs').then((m) => m.kerbsBytesIn(graphs))
      roadKerbs.then((bytes) => send(res, 200, bytes, 'application/octet-stream'), (e: Error) => { roadKerbs = null; console.error(`no surveyed kerbs from ${graphs}: ${e.message}`); send(res, 404, 'no surveyed kerbs') })
      return true
    }
    if (url.pathname === '/bay/bridges.bin') {
      roadBridges ??= import('../sf/bridges.mjs').then((m) => m.bridgesBin())
      roadBridges.then((bytes) => send(res, 200, bytes, 'application/octet-stream'), (e: Error) => { roadBridges = null; console.error(`no surveyed bridges: ${e.message}`); send(res, 404, 'no surveyed bridges') })
      return true
    }
    if (url.pathname === '/bay/landmarks.bin') {
      const wantsBr = String(req.headers['accept-encoding'] ?? '').includes('br')
      if (wantsBr) {
        placeLandmarksBr ??= import('../sf/landmarks.mjs').then((m) => m.landmarksBrotliBin())
        placeLandmarksBr.then(
          (bytes) => send(res, 200, bytes, 'application/octet-stream', { 'Content-Encoding': 'br', Vary: 'Accept-Encoding' }),
          (e: Error) => { placeLandmarksBr = null; console.error(`no streamed landmarks: ${e.message}`); send(res, 404, 'no streamed landmarks') },
        )
        return true
      }
      placeLandmarks ??= import('../sf/landmarks.mjs').then((m) => m.landmarksBin())
      placeLandmarks.then((bytes) => send(res, 200, bytes, 'application/octet-stream', { Vary: 'Accept-Encoding' }), (e: Error) => { placeLandmarks = null; console.error(`no streamed landmarks: ${e.message}`); send(res, 404, 'no streamed landmarks') })
      return true
    }
    if (url.pathname === '/bay/tunnels.bin') {
      placeTunnels ??= import('../sf/tunnels.mjs').then((m) => m.tunnelsBin())
      placeTunnels.then((bytes) => send(res, 200, bytes, 'application/octet-stream'), (e: Error) => { placeTunnels = null; console.error(`no streamed tunnels: ${e.message}`); send(res, 404, 'no streamed tunnels') })
      return true
    }
    if (url.pathname === '/bay/rules.bin') {
      placeRules ??= import('../sf/place-rules.mjs').then((m) => m.placeRulesBin())
      placeRules.then((bytes) => send(res, 200, bytes, 'application/octet-stream'), (e: Error) => { placeRules = null; console.error(`no streamed place rules: ${e.message}`); send(res, 404, 'no streamed place rules') })
      return true
    }
    // The Bay's packs and their names (#373): baked outside the repo by bay/bake.py, read by page/bay.ts.
    if (url.pathname.startsWith('/bay/')) {
      // Whole squares, and the tiles cut from them that come as the eye moves (bay/tiles.py): tiles/<level>/<x>_<z>.bay, tiles/index.json.
      const named = /^\/bay\/([0-9._]+|tiles\/[0-2]\/-?[0-9]+_-?[0-9]+|tiles\/index)\.(bay|json)$/.exec(url.pathname)
      if (!named) { send(res, 404, 'no such square of the Bay'); return true }
      const bayPath = join(process.env.VILLAGE_BAY_ROOT ?? join(homedir(), '.village', 'engine', 'bay'), 'packs', `${named[1]}.${named[2]}`)
      const contentType = named[2] === 'json' ? MIME_TYPES['.json'] : 'application/octet-stream'
      done(streamFile(res, bayPath, contentType, { onMissing: () => send(res, 404, 'no such square of the Bay') }))
      return true
    }
    return false
  }

  return { handleCharacterOrWeaponRoute, handleBayAndReleaseRoute }
}
