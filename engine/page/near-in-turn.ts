// A phone's page core takes the Bay round one place at a time (#255, #544), so a load every 500 ms never overlaps a
// frame-paced `scheduleMainTake` and pins extra L0 packs. Apart from the page, so a Node check can run it.

type Load = (core: object, x: number, z: number) => Promise<boolean>

/**
 * `load` run one at a time, each caller told once its own place is in. A place somebody asked for waits its turn, joined
 * only by asks for the same place. `follow` marks the repeated ask for wherever the eye is now: a newer one replaces the
 * one waiting, since nobody needs where the eye was.
 */
export function nearInTurn(load: Load) {
  type Job = { x: number; z: number; follow: boolean; waiters: Array<(ok: boolean) => void> }
  type Queue = { waiting: Job[]; running: boolean }
  const queues = new WeakMap<object, Queue>()
  const run = async (c: object, queue: Queue) => {
    queue.running = true
    try {
      for (let job = queue.waiting.shift(); job; job = queue.waiting.shift()) {
        let ok = false
        try {
          ok = await load(c, job.x, job.z)
        } catch {
          ok = false
        }
        for (const w of job.waiters) w(ok)
      }
    } finally {
      queue.running = false
    }
  }
  return (c: object, x: number, z: number, follow = false): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      let queue = queues.get(c)
      if (!queue) queues.set(c, queue = { waiting: [], running: false })
      const same = queue.waiting.find((j) => j.follow === follow && (follow || (j.x === x && j.z === z)))
      if (same) {
        same.x = x
        same.z = z
        same.waiters.push(resolve)
      } else {
        queue.waiting.push({ x, z, follow, waiters: [resolve] })
      }
      if (!queue.running) void run(c, queue)
    })
}
