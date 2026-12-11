import audio from './audio-worker.mjs'
import { AUDIO_PREFIX, STUDIO_PREFIX } from './public-routes.mjs'

export default {
  fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === STUDIO_PREFIX) {
      return new Response(null, { status: 307, headers: { Location: `${STUDIO_PREFIX}/${url.search}` } })
    }
    // A terminal wildcard is needed for /studio?query. Delegate other matches to the game origin.
    if (!url.pathname.startsWith(`${STUDIO_PREFIX}/`)) return fetch(request)
    if (url.pathname.startsWith(`${AUDIO_PREFIX}/`)) return audio.fetch(request, env)
    return env.ASSETS.fetch(request)
  },
}
