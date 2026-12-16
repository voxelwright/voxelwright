// Local review owns its Chromium profile. It needs a disk-backed GPU cache
// between runs, unlike the isolated cold-start tests in test/kit.mjs. Never
// open the user's profile. A simultaneous review gets a private cold browser.
import { mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CHROME, chrome, chromeLaunchEnv, loadPlaywright, turn } from '../../test/kit.mjs'

export async function reviewBrowser({ cold = false, width = 1600, height = 900 } = {}) {
  const give = await turn()
  const viewport = { width, height }
  const profile = join(homedir(), '.cache', 'voxelwright', 'car-review', 'chromium')
  const lock = join(profile, 'review.lock')
  let context, browser, cleanup, owned = false
  async function close() {
    try {
      if (browser) await browser.close()
      else await context?.close()
    } finally {
      cleanup?.()
      if (owned) { rmSync(lock, { force: true, recursive: true }); owned = false }
      give?.()
    }
  }
  try {
    if (!cold && !process.env.ENGINE_KIT) {
      mkdirSync(profile, { recursive: true, mode: 0o700 })
      try { mkdirSync(lock); owned = true } catch (e) { if (e.code !== 'EEXIST') throw e }
    }
    if (owned) {
      const { chromium } = await loadPlaywright()
      const launch = chromeLaunchEnv()
      cleanup = launch.cleanup
      context = await chromium.launchPersistentContext(profile, {
        ...CHROME, env: launch.env, viewport, deviceScaleFactor: 1,
        args: CHROME.args.filter(a => a !== '--disable-gpu-shader-disk-cache'),
      })
      await context.clearCookies()
    } else {
      browser = await chrome()
      context = await browser.newContext({ viewport, deviceScaleFactor: 1 })
    }
    return { context, close }
  } catch (e) {
    await close()
    throw e
  }
}
