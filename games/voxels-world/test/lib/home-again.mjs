// The reload after the intro: how long it took, what the loader last said, and what was still missing if it ran out of time.

/** What a page needs before a returning player has control: each with the plain name a failure gives it. Runs in the page. */
const look = () => {
  const cover = document.querySelector('#loading'), e = globalThis.engine
  return {
    stage: cover ? cover.innerText.replace(/\s*\n\s*/g, ' / ').trim().slice(0, 120) : '',
    waits: [[!cover, 'the loading cover is still up'], [e?.homecoming?.landed, 'not landed'], [e?.carSummon?.car, 'no starter beside the player'],
      [e?.remembering && !e.remembering.held.includes('arrival'), 'the arrival still holds the controls']].filter(([ok]) => !ok).map(([, why]) => why),
  }
}

/** Reload `page` and wait until the player has control again, at most `ms` from the reload. Returns { s, stages } with when each loading stage was first seen. */
export async function homeAgain(page, ms = 150_000, every = 500) {
  const from = Date.now(), stages = [], s = () => Math.round((Date.now() - from) / 100) / 10
  let last = { stage: 'the page itself', waits: ['nothing answered yet'] }, at = 0
  await page.reload({ timeout: ms })
  while (Date.now() - from < ms) {
    // A page that is busy or still navigating answers late or not at all: the last answer stands, with its age.
    let timer
    const now = await Promise.race([page.evaluate(look).catch(() => null), new Promise((done) => { timer = setTimeout(done, from + ms - Date.now(), null) })])
    clearTimeout(timer)
    if (now) {
      last = now; at = s()
      if (now.stage && stages.at(-1)?.stage !== now.stage) stages.push({ s: at, stage: now.stage })
      if (!now.waits.length) return { s: at, stages }
    }
    await new Promise((done) => setTimeout(done, every))
  }
  throw new Error(`the reload did not give control back in ${ms / 1000} s: ${last.waits.join(', ')} (last answer at ${at} s; last loading stage "${stages.at(-1)?.stage ?? 'none seen'}" since ${stages.at(-1)?.s ?? 0} s)`)
}
