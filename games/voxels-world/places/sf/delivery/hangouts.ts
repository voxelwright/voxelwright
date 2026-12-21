import type { HangoutSpot } from './types.ts'
import { saveProfile } from './profile.ts'
import type { DeliverySession } from './session.ts'

const HANGOUT_TIPS = [
  'North Beach pizzerias are surging right now — huge upfront tips!',
  'Avoid parking near Union Square — double park with hazards on!',
  'Whole Moods Market orders pay big if you know Aisles 1–4 by heart.',
  'Seal every ramen lid before hitting California St hills — learned the hard way.',
  'Never stack a pizza vertically in a scooter basket. Instant 1-star.',
  'Pious Hybrid + Gimbal Liquid Mount prints money on dinner peak stacks!',
]

/** Default SF Hangout Hubs near iconic restaurant corridors (world metres, matching bay/places.json frame). */
const DEFAULT_SF_HANGOUTS: readonly HangoutSpot[] = [
  { id: 'hang-north-beach', name: 'Columbus Ave Courier Corner', neighborhood: 'North Beach', x: 51920, z: 66090, hotTip: HANGOUT_TIPS[0], surgeCategory: 'pizza', driverCount: 4, seed: 4101 },
  { id: 'hang-union-sq', name: 'Powell & Geary Wait Line', neighborhood: 'Union Square', x: 52040, z: 67210, hotTip: HANGOUT_TIPS[1], surgeCategory: 'coffee', driverCount: 5, seed: 4102 },
  { id: 'hang-mission', name: 'Valencia St Moped Row', neighborhood: 'Mission', x: 51260, z: 69480, hotTip: HANGOUT_TIPS[3], surgeCategory: 'restaurant', driverCount: 5, seed: 4103 },
  { id: 'hang-hayes', name: 'Hayes Valley Scooter Hub', neighborhood: 'Hayes Valley', x: 51060, z: 67980, hotTip: HANGOUT_TIPS[2], surgeCategory: 'supermarket', driverCount: 4, seed: 4104 },
  { id: 'hang-marina', name: 'Chestnut St Courier Spot', neighborhood: 'Marina', x: 50020, z: 65640, hotTip: HANGOUT_TIPS[4], surgeCategory: 'burger', driverCount: 3, seed: 4105 },
  { id: 'hang-fidi', name: 'Market & Battery Lunch Stand', neighborhood: 'Financial District', x: 52890, z: 66890, hotTip: HANGOUT_TIPS[5], surgeCategory: 'restaurant', driverCount: 4, seed: 4106 },
]

export function createHangouts(session: DeliverySession) {
  const { opts, rand, emit, sfx } = session
  const HANGOUT_COOLDOWN_MS = 60_000
  const hangoutPaidThisShift = new Set<string>()
  const hangoutCooldownUntil = new Map<string, number>()

  // Build hangout list (real SF hubs + guaranteed local hangout when playing in procedural /city!)
  const hangouts: HangoutSpot[] = DEFAULT_SF_HANGOUTS.map((h) => ({ ...h }))
  let cityHangoutEnsured = false
  const ensureLocalHangout = () => {
    if (cityHangoutEnsured) return
    const p = opts.player()
    const nearest = hangouts.reduce((best, h) => Math.min(best, Math.hypot(h.x - p.x, h.z - p.z)), Infinity)
    if (nearest > 2500) {
      hangouts.push({
        id: 'hang-local-hub',
        name: 'Downtown Courier Corner',
        neighborhood: 'City Center',
        x: Math.round(p.x + 28),
        z: Math.round(p.z + 18),
        hotTip: HANGOUT_TIPS[0],
        surgeCategory: 'pizza',
        driverCount: 4,
        seed: 4199,
      })
    }
    cityHangoutEnsured = true
  }

  const interactHangout = (spotId?: string): { likes: number; tip: string } | null => {
    ensureLocalHangout()
    const p = opts.player()
    const spot = spotId
      ? hangouts.find((h) => h.id === spotId)
      : hangouts.find((h) => Math.hypot(h.x - p.x, h.z - p.z) < 28)
    if (!spot) return null
    if (session.shift.active && hangoutPaidThisShift.has(spot.id)) {
      opts.hud.notice(`Already caught up with couriers at ${spot.name} this shift.`, 2600)
      return null
    }
    const readyAt = hangoutCooldownUntil.get(spot.id) ?? -Infinity
    if (session.now() < readyAt) {
      const waitS = Math.max(1, Math.ceil((readyAt - session.now()) / 1000))
      opts.hud.notice(`Couriers at ${spot.name} are between runs — check back in ${waitS}s.`, 2600)
      return null
    }
    if (session.shift.active) hangoutPaidThisShift.add(spot.id)
    hangoutCooldownUntil.set(spot.id, session.now() + HANGOUT_COOLDOWN_MS)
    const bonusLikes = 14 + Math.floor(rand() * 12)
    session.profile.likes += bonusLikes
    saveProfile(session.profile)
    const tip = HANGOUT_TIPS[Math.floor(rand() * HANGOUT_TIPS.length)]
    sfx('likes')
    opts.hud.notice(`👍 +${bonusLikes} Likes with fellow couriers! "${tip}"`, 4800)
    emit()
    return { likes: bonusLikes, tip }
  }

  return {
    hangouts, ensureLocalHangout, interactHangout,
    clearShift() { hangoutPaidThisShift.clear() },
    reset() {
      hangoutPaidThisShift.clear()
      hangoutCooldownUntil.clear()
    },
  }
}
