// The sky of a server's world, kept (#2447): one small record in a file beside the world's own, from which each page and
// the world's process work out the hour and the weather by themselves (page/world-sky.ts). With the record is when this
// server last looked at it, so that a world that was away goes on from the hour it had.
import { askedSky, newSky, readSky, readSkyAsk, resumedSky, skyAt } from '../page/world-sky.ts'

/** How often it is written that the world is still here, ms: what a server that was killed is behind by at most. */
const LOOKS = 15_000

/**
 * `kept`: where it is kept (world-file.mjs `beside`): `read()` its text, `write(bytes)` all of it. `ask`: what whoever starts the server said of it (`--hour`, `--day-minutes`, `--weather`),
 * which is so from the first moment. `told(record)` is called when it changes.
 */
export function skyKeeper({ kept, ask = null, told, now = Date.now, random = Math.random }) {
  const start = now()
  let record = null
  try {
    const { seen, ...was } = JSON.parse(kept.read()), r = readSky(was, start)
    if (r && Number.isFinite(seen)) record = readSky(resumedSky(r, seen, start), start)
  } catch { /* no file yet, or one that cannot be read, is no sky: a new one */ }
  record ??= newSky(start, Math.floor(random() * 2 ** 32))
  if (ask) record = askedSky(record, ask, start, true)
  const save = () => { try { kept.write(Buffer.from(JSON.stringify({ ...record, seen: now() }))) } catch (e) { console.error(`the sky could not be kept: ${e.message}`) } }
  save()
  const timer = setInterval(save, LOOKS)
  timer.unref()
  return {
    get record() { return record },
    /** The hour and the weather as they are now, for whoever asks in words. */
    now: () => ({ ...skyAt(record, now()), day: record.day, plan: record.weather }),
    /** Does an ask, and says it to everyone; or answers with what is wrong with it. */
    set(asked) {
      const a = readSkyAsk(asked)
      if (typeof a === 'string') return a
      record = askedSky(record, a, now())
      save()
      told(record)
      return null
    },
    close() { clearInterval(timer); save() },
  }
}
