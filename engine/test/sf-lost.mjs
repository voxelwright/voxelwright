// The GPU lost while San Francisco is open (#385): the card that says so is in front of everything and is the only way
// on. The GPU process is crashed for real (CDP `Browser.crashGpuProcess`), with another dialog already open over the page (the drive
// controls, Your AI or a report), and the check reads what a person meets: the card is a modal dialog, the other dialog
// does not cover it, the pointer is let go, the keys are the card's (its Reload has the focus, the world's keys are
// not the world's) and Escape does not put it away.
//
//   node test/sf-lost.mjs [--dist dist-sf] [--limit 120]
import { resolve } from 'node:path'
import { arg, chrome, here } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const dist = resolve(here, arg('dist', 'dist-sf')), limit = Number(arg('limit', '120')) * 1000
const site = await plain(dist)
const browser = await chrome()
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await ctx.newPage()
  await page.goto(`${site.url}/sf/index.html?fly=0&gpuRecover=0`)
  await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: limit })
  // Another dialog open over the page, as the drive controls or Your AI would be.
  await page.evaluate(() => { const d = document.createElement('dialog'); d.id = 'other'; d.textContent = 'Drive controls'; d.style.cssText = 'inset:0;margin:auto;width:600px;height:400px'; document.body.append(d); d.showModal() })
  const lost = page.evaluate(() => new Promise((done) => globalThis.engine.gpu.device.lost.then((i) => done(`${i.reason}: ${i.message}`))))
  const cdp = await browser.newBrowserCDPSession()
  await cdp.send('Browser.crashGpuProcess').catch((e) => console.log(`  (crashGpuProcess: ${e.message.split('\n')[0]})`))
  console.log(`  the device was lost: ${await Promise.race([lost, new Promise((r) => setTimeout(() => r('not within 20 s'), 20_000))])}`)
  await page.waitForFunction(() => !!document.querySelector('.vw-fail'), null, { timeout: 30_000 })
  await page.waitForTimeout(300)
  const s = await page.evaluate(() => {
    const card = document.querySelector('.vw-fail'), r = card.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return { tag: card.tagName, modal: card.matches(':modal'), onTop: card.contains(hit), locked: !!document.pointerLockElement, top: globalThis.engine.input.top, focus: document.activeElement?.textContent ?? '', text: card.textContent.slice(0, 80) }
  })
  check(s.tag === 'DIALOG' && s.modal && s.onTop, `the card is a modal dialog in front of the other one (${s.tag}, modal ${s.modal}, on top ${s.onTop}): "${s.text}"`)
  check(!s.locked && s.top === 'lost' && /Reload/.test(s.focus), `the pointer is let go (${s.locked}), the keys are the card's (top mode ${s.top}) and its Reload has the focus ("${s.focus}")`)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  const still = await page.evaluate(() => !!document.querySelector('.vw-fail')?.open)
  check(still, `Escape does not put the card away (${still})`)
  await ctx.close()

  // WebKit/iOS tears down RemoteGPU with `reason: 'destroyed'` when a tab is backgrounded or hits IPC timeout;
  // main.ts never calls `device.destroy()` itself, so `reason: 'destroyed'` while the page is open must still show
  // the modal reload card, clear `html.arriving`, and prevent audio from waking on app resume.
  const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const page2 = await ctx2.newPage()
  await page2.goto(`${site.url}/sf/index.html?fly=0&first=1&gpuRecover=0`)
  await page2.waitForFunction(() => globalThis.engine?.seen?.near > 0 && globalThis.engine?.gpu?.device, null, { timeout: limit })
  await page2.evaluate(() => {
    document.documentElement.classList.add('arriving')
    globalThis.engine.gpu.device.destroy()
  })
  await page2.waitForFunction(() => !!document.querySelector('.vw-fail'), null, { timeout: 15_000 })
  await page2.waitForTimeout(200)
  const s2 = await page2.evaluate(() => {
    const card = document.querySelector('.vw-fail'), r = card.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return {
      tag: card.tagName,
      modal: card.matches(':modal'),
      onTop: card.contains(hit),
      arriving: document.documentElement.classList.contains('arriving'),
      top: globalThis.engine.input.top,
      audioRunning: Boolean(globalThis.engine.ears?.voice?.running),
    }
  })
  check(s2.tag === 'DIALOG' && s2.modal && s2.onTop && !s2.arriving && s2.top === 'lost' && !s2.audioRunning,
    `device.destroy() (WebKit background teardown) shows modal card, clears arriving, and silences audio (${JSON.stringify(s2)})`)
  await ctx2.close()
} finally {
  await browser.close()
  site.stop()
}
if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('sf-lost: ok')
