export const WORLD_ORIGIN = 'https://voxels.world'
export const DEV_WORLD_ORIGIN = 'https://dev.voxels.world'
export const STUDIO_PREFIX = '/studio'
export const AUDIO_PREFIX = `${STUDIO_PREFIX}/audio`

/**
 * Friends' links (#2386): `/foggy-pelican-trolley` is the game itself, at that address, and the page reads the three words
 * from it (engine/page/local.ts `phraseAt`). A rewrite in the static assets' `_redirects`: no Worker runs and nobody waits
 * for a second request. (The Worker could not answer these: where `runWorkerFirst` is a list, a path that matches no
 * file is the assets' alone.) A placeholder takes anything but a slash, so a file of the site's own with two dashes at
 * the root would be taken for a link: each is named first, as itself. `paths` are the site's files.
 */
export function phraseRedirects(paths: Iterable<string>) {
  const own = [...paths].filter((p) => /^[^/]+-[^/]+-[^/]+$/.test(p)).sort()
  return [...own.map((p) => `/${p} /${p} 200`), '/:one-:two-:three/ /:one-:two-:three 302', '/:one-:two-:three / 200', ''].join('\n')
}

/**
 * The master server each game finds other people's servers through (#2386): an https origin, or null for a game with
 * no servers in it. It is the whole switch: with null the page shows no server list and a friend's link opens the city.
 */
export const WORLD_MASTER = 'https://master.voxels.world'
export const DEV_WORLD_MASTER = WORLD_MASTER

/** A master's address as the page may be given it. Anything but an https origin stops the assembly. */
export function masterOf(value: string | null | undefined) {
  const said = (value ?? '').trim()
  if (!said) return null
  const url = URL.parse(said)
  if (!url || url.protocol !== 'https:' || url.origin !== said.replace(/\/$/, '')) throw new Error(`The master must be an https origin such as https://master.example, not "${said}"`)
  return url.origin
}

export const LEGACY_WORLD_HOSTS = ['voxelwright.world', 'www.voxelwright.world']

/** Where each retired host sends its visitors. */
export const LEGACY_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  'voxelwright.com': WORLD_ORIGIN,
  'www.voxelwright.com': WORLD_ORIGIN,
  'voxelwright.world': WORLD_ORIGIN,
  'www.voxelwright.world': WORLD_ORIGIN,
  'studio.voxels.world': WORLD_ORIGIN + STUDIO_PREFIX,
  'studio.voxelwright.com': WORLD_ORIGIN + STUDIO_PREFIX,
  'studio.voxelwright.world': WORLD_ORIGIN + STUDIO_PREFIX,
  'audio.voxelwright.com': WORLD_ORIGIN + AUDIO_PREFIX,
  'audio.voxelwright.world': WORLD_ORIGIN + AUDIO_PREFIX,
})

export const AUDIO_WORKER_ROUTES = ['/api/*', '/auth/*', '/audio/*', '/staging/*', '/mcp']
  .map((path) => AUDIO_PREFIX + path)

// Wrangler takes these as --routes. The experimental cf project config only accepts Custom Domains.
export const EDGE_ROUTES = Object.freeze({
  studio: [`${new URL(WORLD_ORIGIN).hostname}${STUDIO_PREFIX}*`],
  'studio-dev': [`${new URL(DEV_WORLD_ORIGIN).hostname}${STUDIO_PREFIX}*`],
  redirects: Object.keys(LEGACY_HOSTS).map((host) => `${host}/*`),
})
