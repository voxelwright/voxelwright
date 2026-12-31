// The sky of a server's world, kept (#2447): one small record in a file beside the world's own, from which each page and
// the world's process work out the hour and the weather by themselves (page/world-sky.ts). With the record is when this
// server last looked at it, so that a world that was away goes on from the hour it had.
import { existsSync, readFileSync } from 'node:fs'
import { askedSky, newSky, readSky, readSkyAsk, resumedSky, skyAt, type SkyAsk, type SkyNow, type SkyRecord } from '../page/world-sky.ts'

/** How often it is written that the world is still here, ms: what a server that was killed is behind by at most. */
const LOOKS = 15_000

export interface SkyKeeperOptions {
  file: string
  ask?: SkyAsk | null
  replace: (file: string, bytes: Buffer) => void
  told: (record: SkyRecord) => void
  now?: () => number
  random?: () => number
}

/** A kept sky, as the server holds it. */
export interface SkyKeeper {
  readonly record: SkyRecord
  now(): SkyNow & { day: number; plan: SkyRecord['weather'] }
  set(asked: unknown): string | null
  close(): void
}

/**
 * `file`: where it is kept. `ask`: what whoever starts the server said of it (`--hour`, `--day-minutes`, `--weather`),
 * which is so from the first moment. `replace(file, bytes)` writes a file whole. `told(record)` is called when it changes.
 */
export function skyKeeper({ file, ask = null, replace, told, now = Date.now, random = Math.random }: SkyKeeperOptions): SkyKeeper {
  const start = now()
  let record: SkyRecord | null = null
  if (existsSync(file)) {
    try {
      const { seen, ...was } = JSON.parse(readFileSync(file, 'utf8')), r = readSky(was, start)
      if (r && Number.isFinite(seen)) record = readSky(resumedSky(r, seen, start), start)
    } catch { /* a file that cannot be read is no sky: a new one */ }
  }
  record ??= newSky(start, Math.floor(random() * 2 ** 32))
  if (ask) record = askedSky(record, ask, start, true)
  const save = () => { try { replace(file, Buffer.from(JSON.stringify({ ...record, seen: now() }))) } catch (e) { console.error(`the sky could not be kept: ${(e as Error).message}`) } }
  save()
  const timer = setInterval(save, LOOKS)
  timer.unref()
  return {
    // Set above, before anything here can be called.
    get record() { return record! },
    /** The hour and the weather as they are now, for whoever asks in words. */
    now: () => ({ ...skyAt(record!, now()), day: record!.day, plan: record!.weather }),
    /** Does an ask, and says it to everyone; or answers with what is wrong with it. */
    set(asked: unknown) {
      const a = readSkyAsk(asked)
      if (typeof a === 'string') return a
      record = askedSky(record!, a, now())
      save()
      told(record)
      return null
    },
    close() { clearInterval(timer); save() },
  }
}
