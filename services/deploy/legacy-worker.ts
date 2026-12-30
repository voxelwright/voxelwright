// @ts-nocheck
import { LEGACY_HOSTS } from './public-routes.ts'

export default {
  fetch(request: { url: string | URL }) {
    const { hostname, pathname, search } = new URL(request.url)
    if (!Object.hasOwn(LEGACY_HOSTS, hostname)) return new Response('Not found', { status: 404 })
    // Concatenate with a fixed origin so a path beginning with // stays a path.
    return new Response(null, {
      status: 301,
      headers: {
        Location: LEGACY_HOSTS[hostname] + pathname + search,
        // Keep the cutover reversible during DNS and Access verification.
        'Cache-Control': 'no-store',
      },
    })
  },
}
