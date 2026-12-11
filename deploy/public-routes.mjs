export const WORLD_ORIGIN = 'https://voxels.world'
export const DEV_WORLD_ORIGIN = 'https://dev.voxels.world'
export const STUDIO_PREFIX = '/studio'
export const AUDIO_PREFIX = `${STUDIO_PREFIX}/audio`

export const LEGACY_WORLD_HOSTS = ['voxelwright.world', 'www.voxelwright.world']

export const LEGACY_HOSTS = Object.freeze({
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
