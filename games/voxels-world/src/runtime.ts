// The browser and headless hosts supply different services and plugins. Both
// resolve one Place and boot one engine. Only the browser starts a frame loop.
import { createEngine, type Engine, type EngineConfig } from '../../../engine/runtime/create-engine.ts'
import { loadPlaceManifest, resolvePlaceWeatherAdapter, type PlaceLoadOptions } from '../../../engine/runtime/place-loader.ts'
import type { PlaceManifest } from '../../../engine/runtime/place-manifest.ts'

export async function bootVoxelsWorldRuntime<T extends Record<string, unknown>>(
  source: PlaceLoadOptions,
  configure: (place: PlaceManifest | null) => EngineConfig<T>,
  install: (engine: Engine<T>) => void,
): Promise<Engine<T>> {
  const place = await loadPlaceManifest(source)
  const config = configure(place)
  const weather = config.weather ?? resolvePlaceWeatherAdapter(place, {
    registry: config.weatherRegistry,
    fetch: source.fetch,
    baseUrl: source.baseUrl,
  })
  const engine = createEngine<T>({ ...config, place: place ?? undefined, weather: weather ?? undefined })
  install(engine)
  await engine.boot()
  return engine
}
