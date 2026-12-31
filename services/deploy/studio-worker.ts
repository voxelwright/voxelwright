import audio from './audio-worker.ts'
import type { StudioEnv } from './bindings.ts'
import { AUDIO_PREFIX, STUDIO_PREFIX } from './public-routes.ts'

export default {
  fetch(request: Request, env: StudioEnv): Response | Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === STUDIO_PREFIX) {
      return new Response(null, { status: 307, headers: { Location: `${STUDIO_PREFIX}/${url.search}` } })
    }
    // `/studio/ui-kit` is served from `studio/ui-kit.html` beside the `studio/ui-kit/` asset directory;
    // normalize a trailing slash cleanly instead of 404ing on the directory.
    if (url.pathname === `${STUDIO_PREFIX}/ui-kit/`) {
      return new Response(null, { status: 307, headers: { Location: `${STUDIO_PREFIX}/ui-kit${url.search}` } })
    }
    // A terminal wildcard is needed for /studio?query. Delegate other matches to the game origin.
    if (!url.pathname.startsWith(`${STUDIO_PREFIX}/`)) return fetch(request)
    if (url.pathname.startsWith(`${AUDIO_PREFIX}/`)) return audio.fetch(request, env)
    return env.ASSETS.fetch(request)
  },
}
