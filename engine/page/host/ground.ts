// SPIKE (#2447, hosting): what world.mjs takes from ground.mjs, in a browser Worker: the release read over HTTP, out of
// the same cache the page's own tiles are in. Checked by bay.ts against the manifest as a page's are; nothing is kept here.
export function reading({ pointer, bytes }: { pointer: string; bytes: Uint8Array }) {
  const read = async (url: string | URL, init?: RequestInit) => String(url) === pointer ? new Response(bytes as BlobPart) : fetch(url, init)
  return { read, passed: () => {} }
}
