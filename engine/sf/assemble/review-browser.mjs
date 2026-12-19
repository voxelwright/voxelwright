// Only the test profile keeps its GPU cache between runs. Chromium owns
// the profile lock, including recovery after a crash. A second simultaneous
// review uses a cold browser instead of sharing pages with the first.
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CHROME, chrome, chromeLaunchEnv, loadPlaywright, turn, warmAdapter } from '../../test/kit.mjs'

export async function reviewBrowser({ cold = false, width = 1600, height = 900 } = {}) {
  const give = await turn()
  const viewport = { width, height }
  const profile = join(homedir(), '.cache', 'voxelwright', 'car-review', 'chromium')
  let context, browser, cleanup, closing
  async function release() {
    try {
      if (browser) await browser.close()
      else await context?.close()
    } finally {
      try { cleanup?.() } finally { give?.() }
    }
  }
  function close() {
    return closing ??= release()
  }
  try {
    if (!cold && !process.env.ENGINE_KIT) {
      mkdirSync(profile, { recursive: true, mode: 0o700 })
      const { chromium } = await loadPlaywright()
      const launch = chromeLaunchEnv()
      cleanup = launch.cleanup
      try {
        context = await chromium.launchPersistentContext(profile, {
          ...CHROME, env: launch.env, viewport, deviceScaleFactor: 1,
          args: [...CHROME.args.filter(a => a !== '--disable-gpu-shader-disk-cache'), '--disk-cache-size=268435456'],
        })
        await context.clearCookies()
        await warmAdapter(context)
      } catch (e) {
        if (context || !/ProcessSingleton|SingletonLock|profile appears to be in use/i.test(e.message)) throw e
      }
    }
    if (!context) {
      browser = await chrome()
      context = await browser.newContext({ viewport, deviceScaleFactor: 1 })
    }
    return { context, close }
  } catch (e) {
    await close()
    throw e
  }
}
