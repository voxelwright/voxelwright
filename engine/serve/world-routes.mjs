// The `/world/…` routes (#2447): what is asked of one world, and which of its host's answers (world-host.mjs) it is. The
// server has them behind HTTP (../serve.mjs), and a page that hosts a world has the same ones behind its door, so there is
// one list. What a stranger may ask of them is the door's own list (../door.mjs `ROUTES`).
//
// Whoever has them has already seen to whose world it is and that no other site asks. For this machine alone:
// `/world/mends`, which moves a world's clock on. It is answered where `isLoopbackReq` says so, and nowhere without it.
import { TOPS_MOST } from './protocol.mjs'

/**
 * `awake(realm)`: the world of a realm, started if it rests, or null where no more may be. `gapKeep(realm, req, res)`,
 * `fineKeep(req, res)` and `fineSend(hash, res, head)`: what a server keeps that is no one world's; left out, those
 * routes are not there. Answers a function that does one request, `route` being its path from `/world/` on.
 */
export function createWorldRoutes({ send, awake, isLoopbackReq, gapKeep, fineKeep, fineSend }) {
  let topsAsked = 0, topsSince = Date.now()
  return async function worldRoute(realm, route, req, res, url) {
    if (req.method === 'POST' && route === '/world/core') return realm.world ? await realm.world.reportCore(req, res) : send(res, 409, 'realm asleep')
    if (req.method === 'POST' && route === '/world/gap' && gapKeep) return await gapKeep(realm, req, res)
    if (req.method === 'POST' && route === '/world/fine' && fineKeep) return await fineKeep(req, res)
    const fineAsked = /^\/world\/fine\/([0-9a-f]{64})$/.exec(route)
    if ((req.method === 'GET' || req.method === 'HEAD') && fineAsked && fineSend) return fineSend(fineAsked[1], res, req.method === 'HEAD')
    const world = await awake(realm)
    if (!world) return send(res, 503, 'too many realms are awake: try again in a while')
    if (req.method === 'GET' && route === '/world/ground') return await world.ground(res)
    if (req.method === 'GET' && route === '/world/stream') return world.stream(res, Number(url.searchParams.get('from') ?? 0) | 0, url.searchParams.get('packed') === '1')
    if (req.method === 'POST' && route === '/world/ask') return await world.ask(req, res)
    if (req.method === 'POST' && route === '/world/here') return await world.here(req, res)
    if (req.method === 'POST' && route === '/world/act') return await world.act(req, res)
    if (req.method === 'POST' && route === '/world/pick') return await world.pick(req, res)
    if (req.method === 'POST' && route === '/world/valet') return await world.valet(req, res)
    if (req.method === 'POST' && route === '/world/drive') return await world.drive(req, res)
    if (req.method === 'POST' && route === '/world/passive') return await world.passive(req, res)
    const op = route.slice(7)
    if (req.method === 'POST' && ['join', 'walk', 'turn', 'say', 'leave'].includes(op)) return await world.body(req, 2048).then((b) => world.seat(op, b, res))
    if (req.method === 'GET' && (op === 'me' || op === 'around')) return await world.seat(op, Object.fromEntries(url.searchParams), res)
    if (req.method === 'GET' && route === '/world/at') return await world.at(url, res)
    if (req.method === 'GET' && route === '/world/look') return await world.look(url, res)
    if (req.method === 'GET' && route === '/world/tops') {
      const now = Date.now(), columns = Math.max(0, (Number(url.searchParams.get('x1')) - Number(url.searchParams.get('x0'))) * (Number(url.searchParams.get('z1')) - Number(url.searchParams.get('z0')))) || 0
      if (now - topsSince > 1000) { topsSince = now; topsAsked = 0 }
      if (columns <= TOPS_MOST && (topsAsked += columns) > TOPS_MOST * 2) return send(res, 429, 'too many columns asked after: wait a second')
      return await world.tops(url, res)
    }
    if (req.method === 'GET' && route === '/world/things') return world.things(url, res)
    if (req.method === 'GET' && route === '/world/rules') return await world.rules(url, res)
    if (req.method === 'GET' && route === '/world/realm') return world.realm(res)
    if (req.method === 'GET' && route === '/world/city') return await world.city(res)
    if ((req.method === 'GET' || req.method === 'POST') && route === '/world/sky') return await world.sky(req, res)
    if ((req.method === 'GET' || req.method === 'POST') && route === '/world/anchors') return await world.anchors(req, res)
    if ((req.method === 'GET' || req.method === 'POST') && route === '/world/mends') return isLoopbackReq?.(req) === true ? await world.mends(req, res) : send(res, 403, 'loopback only')
    const anchor = /^\/world\/anchors\/([a-z0-9][a-z0-9-]{0,39})$/.exec(route)
    if (req.method === 'DELETE' && anchor) return await world.anchors(req, res, anchor[1])
    if (req.method === 'POST' && route === '/world/social') return await world.social(req, res)
    if (req.method === 'GET' && route === '/world/minds') return world.minds(url, res)
    if (req.method === 'POST' && route === '/world/mind') return await world.mind(req, res)
    if (req.method === 'GET' && route === '/world/') return await world.guide(res)
    return send(res, 404, 'not here')
  }
}
