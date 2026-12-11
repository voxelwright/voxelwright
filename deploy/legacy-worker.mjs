import { LEGACY_HOSTS } from './public-routes.mjs'

export default {
  fetch(request) {
    const { hostname, pathname, search } = new URL(request.url)
    if (!Object.hasOwn(LEGACY_HOSTS, hostname)) return new Response('Not found', { status: 404 })
    // Concatenate with a fixed origin so a path beginning with // stays a path.
    return Response.redirect(LEGACY_HOSTS[hostname] + pathname + search, 301)
  },
}
