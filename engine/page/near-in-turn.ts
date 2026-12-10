// A phone's page core takes the Bay round one place at a time (#255, #544), so a load every 500 ms never overlaps a
// frame-paced `scheduleMainTake` and pins extra L0 packs. Apart from the page, so a Node check can run it.

type Load = (core: object, x: number, z: number) => Promise<boolean>

/**
 * `load` run one at a time, each caller told once its own place is in. A place somebody asked for waits its turn, joined
 * only by asks for the same place. `follow` marks the repeated ask for wherever the eye is now: a newer one replaces the
 * one waiting, since nobody needs where the eye was.
 */
export function nearInTurn(load: Load) {
  type Job = { c: object; x: number; z: number; follow: boolean; waiters: Array<(ok: boolean) => void> }
  const waiting: Job[] = []
  let running = false
  const run = async () => {
    running = true
    try {
      for (let job = waiting.shift(); job; job = waiting.shift()) {
        let ok = false
        try {
          ok = await load(job.c, job.x, job.z)
        } catch {
          ok = false
        }
        for (const w of job.waiters) w(ok)
      }
    } finally {
      running = false
    }
  }
  return (c: object, x: number, z: number, follow = false): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const same = waiting.find((j) => j.c === c && j.follow === follow && (follow || (j.x === x && j.z === z)))
      if (same) {
        same.x = x
        same.z = z
        same.waiters.push(resolve)
      } else {
        waiting.push({ c, x, z, follow, waiters: [resolve] })
      }
      if (!running) void run()
    })
}
