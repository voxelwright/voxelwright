// What the HUD must not show during the intro's chase (#712), read from the live page: a cold look at the chase's
// frames found each of these. Imported by test/sf-intro-chase.mjs; the judge alone is tested by test/intro-hud-rules.mjs.
//
//   const faults = await hudFaults(page, { onFreeway: true, phone: width < 600 })
//
// `readHud` is the page.evaluate (plain data); `judgeHud` turns it into fault strings, empty when the HUD is right:
//   stunts   the stunt panel ([data-panel="stunts"], stunts.ts) holds a run (data-state) or is drawn at all.
//   overlap  (phone) the minimap (#minimap) meets the speed panel ([data-panel="drive-hud"]: the number, gear and bar).
//   label    (on the freeway) the place's name (#where's first line, bay.ts) names no freeway, or names a street or the
//            other carriageway. The rule: its street (before " · ") must say I-80, 101 or Bay Bridge, and it must not
//            say Northbound/NB or a word St/Ave (a city street's name) anywhere. Read whether or not it is faded out: what it says is wrong either way.
//   gear     the speed panel, drawn, shows gear 1 above 60 km/h. (A single-speed EV always shows 1, so this is for a
//            combustion car, the K3; and for about a second after the car is put somewhere fast, the box is still
//            stepping up, 0.32 s a gear.)

/** Gear 1 is a fault above this speed (km/h). */
export const GEAR_ONE_KMH = 60

/** What the HUD shows, as plain data (runs in the page). */
export function readHud(page) {
  return page.evaluate(() => {
    const shown = (el) => !!el && !el.closest('[hidden]') && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getBoundingClientRect().width > 2
    const box = (el) => { if (!shown(el)) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
    const st = document.querySelector('[data-panel="stunts"]')
    const drive = document.querySelector('[data-panel="drive-hud"]')
    const where = document.querySelector('#where > div') ?? document.getElementById('where')
    return {
      stunts: st ? { state: st.getAttribute('data-state'), shown: shown(st), text: (st.textContent ?? '').replace(/\s+/g, ' ').trim() } : null,
      minimap: box(document.getElementById('minimap')),
      drive: box(drive),
      where: where ? (where.textContent ?? '').trim() : null,
      gear: drive?.querySelector('.dh-gear')?.textContent?.trim() ?? null,
      // (The panel reads in the player's unit, MPH unless Settings says otherwise.)
      kmh: Number(drive?.querySelector('.dh-spd')?.textContent ?? NaN) * (drive?.querySelector('.dh-unit')?.textContent?.trim() === 'MPH' ? 1.609344 : 1),
      viewport: [innerWidth, innerHeight],
    }
  })
}

/** Whether a label names a freeway the chase is on, and no street or other carriageway (the rule above). */
export function freewayLabel(text) {
  const t = String(text ?? '')
  // (The freeway must be in the street's part, before " · ": after it is the nearest address, whose number may be 101.)
  return /\bI-?80\b|\b101\b|Bay Bridge/i.test(t.split('·')[0]) && !/\bNorthbound\b|\bNB\b|\b(St|Ave)\b/.test(t)
}

const meet = (a, b) => !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
const px = (r) => `${Math.round(r.left)},${Math.round(r.top)}–${Math.round(r.right)},${Math.round(r.bottom)}`

/** The faults in what `readHud` saw: one string each, empty when the HUD is right. */
export function judgeHud(seen, { onFreeway = false, phone = false } = {}) {
  const faults = []
  const st = seen.stunts
  if (st && (st.state || st.shown)) faults.push(`stunts: the stunt panel is ${st.shown ? 'shown' : 'holding a run'} during the chase (data-state=${st.state ?? 'none'}${st.text ? `, "${st.text}"` : ''})`)
  if (phone && meet(seen.minimap, seen.drive)) faults.push(`overlap: the minimap (${px(seen.minimap)}) meets the speed panel (${px(seen.drive)}) at ${seen.viewport?.join('x') ?? '?'}`)
  if (onFreeway && !freewayLabel(seen.where)) faults.push(`label: "${seen.where ?? ''}" on the freeway (it must name I-80, 101 or Bay Bridge, and no street or Northbound)`)
  if (seen.drive && seen.gear === '1' && seen.kmh > GEAR_ONE_KMH) faults.push(`gear: 1 shown at ${seen.kmh} km/h`)
  return faults
}

/** The HUD's faults during the chase, read from the live page (empty = fine). */
export async function hudFaults(page, { onFreeway = false, phone = false } = {}) {
  return judgeHud(await readHud(page), { onFreeway, phone })
}
