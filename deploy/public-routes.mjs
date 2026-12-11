export const WORLD_ORIGIN = 'https://voxels.world'
export const STUDIO_ORIGIN = 'https://studio.voxels.world'
export const AUDIO_PREFIX = '/audio'

export const LEGACY_HOSTS = Object.freeze({
  'voxelwright.com': WORLD_ORIGIN,
  'www.voxelwright.com': WORLD_ORIGIN,
  'voxelwright.world': WORLD_ORIGIN,
  'www.voxelwright.world': WORLD_ORIGIN,
  'studio.voxelwright.com': STUDIO_ORIGIN,
  'studio.voxelwright.world': STUDIO_ORIGIN,
  'audio.voxelwright.com': STUDIO_ORIGIN + AUDIO_PREFIX,
  'audio.voxelwright.world': STUDIO_ORIGIN + AUDIO_PREFIX,
})

export const AUDIO_WORKER_ROUTES = ['/api/*', '/auth/*', '/audio/*', '/staging/*', '/mcp']
  .map((path) => AUDIO_PREFIX + path)
