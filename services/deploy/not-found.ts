// The 404 page both sites' Workers answer a missing file with (#2432). `_headers` rules match a path, not a status, so
// the assets' own 404 for a chunk that is gone carries /assets/*'s "immutable", and a browser may keep it for a year.
// With `notFoundHandling: "none"` (cloudflare.config.ts) a request no file matches runs the Worker, which asks for
// /404 by its own path and lets nobody keep it. A file that is there is still sent without the Worker.

import type { Assets } from './bindings.ts'

/** `answer` as it is, or, when it is a 404, the site's 404 page under `Cache-Control: no-store`. */
export async function orNotFoundPage(answer: Response, request: Pick<Request, 'url' | 'method'>, env: { ASSETS: Assets }): Promise<Response> {
  if (answer.status !== 404) return answer
  await answer.body?.cancel()
  const page = await env.ASSETS.fetch(new Request(new URL('/404', request.url), { method: request.method === 'HEAD' ? 'HEAD' : 'GET' }))
  const headers = new Headers(page.headers)
  headers.delete('ETag')
  headers.set('Cache-Control', 'no-store')
  return new Response(page.body, { status: 404, headers })
}
