// Mack's local, fictional registry. The name is never the account or multiplayer name.
import type { IntroRecord, Save } from './save.ts'
import type { CarChoice } from './summon.ts'
import { isRespray, type Respray } from './paint.ts'
import { SF_PLAYER_SKIN } from './sf-resident-roster.ts'

export const FACES = [
  SF_PLAYER_SKIN, 'resident-01-tech-founder', 'resident-02-ai-engineer', 'resident-03-marina-runner',
  'resident-04-fidi-executive', 'resident-05-dog-walker', 'resident-06-mission-muralist',
  'resident-07-haight-musician', 'resident-08-ocean-beach-surfer', 'resident-09-bike-messenger',
  'resident-10-chinatown-elder', 'resident-11-north-beach-writer', 'resident-12-streetwear-sneakerhead',
  'resident-13-pier39-tourist', 'resident-14-college-student', 'resident-15-muni-commuter',
] as const

// Only the Duelist still borrows a fleet body. Marconi is also the store
// model so a bought one and a gift share one entry in the collection.
export const STARTERS = {
  hoshi_wrt: { name: 'Hoshi WRT', body: 'hoshi_wrt', color: 'Blue', colour: '#1851db', spec: 'Rally blue · AWD',
    bark: 'Hoshi WRT. All-wheel grip, eats San Francisco hills for breakfast. Built for tight corners and bad decisions.' },
  valor_duelist: { name: 'Valor Duelist', body: 'patrol', color: 'Red', colour: '#ffc51b', spec: 'Yellow · V8',
    bark: "Valor Duelist. Loud, heavy, sideways at thirty. If you want to shove a Hawk through a barrier, that's your hammer." },
  saloon: { name: 'Marconi 3', body: 'saloon', color: 'Red', colour: '#bc1537', spec: 'Crimson · EV',
    bark: 'Marconi 3. Instant torque, whisper quiet. Slip past a patrol car before they even hear you roll.' },
} as const
export type Starter = keyof typeof STARTERS
export const starterIds = Object.keys(STARTERS) as Starter[]
export const isStarter = (model: unknown): model is Starter => typeof model === 'string' && Object.hasOwn(STARTERS, model)
export const starterPaint = (model: Starter): Respray => ({ colour: STARTERS[model].colour, finish: 0 })
export function starterCar(model: Starter, paint?: Respray | null) {
  const { color } = STARTERS[model]
  // No service yet uses the gift paint. A factory reset deliberately removes it.
  const respray = paint === undefined ? starterPaint(model) : paint ?? undefined
  return { model, color, respray } satisfies CarChoice
}

export interface Identity { name: string; avatar: string }
export interface Driver extends Identity { starter: Starter }
export type BayCheckpoint =
  | { stage: 'reveal' | 'id' }
  | { stage: 'starter'; identity: Identity }
  | { stage: 'keys' | 'exit' | 'street' | 'message' | 'handoff'; driver: Driver; respray?: Respray | null }

export const NAME_LENGTH = 24
export function alias(input: string): string {
  const name = input.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  return name.length <= NAME_LENGTH && /[\p{L}\p{N}]/u.test(name) && !/[\p{C}<>]/u.test(name) ? name : ''
}

function isIdentity(v: unknown): v is Identity {
  return !!v && typeof v === 'object' && 'name' in v && typeof v.name === 'string' && !!v.name && alias(v.name) === v.name
    && 'avatar' in v && FACES.some(face => face === v.avatar)
}
export function isDriver(v: unknown): v is Driver {
  return isIdentity(v) && 'starter' in v && isStarter(v.starter)
}
export function isCheckpoint(v: unknown): v is BayCheckpoint {
  if (!v || typeof v !== 'object' || !('stage' in v)) return false
  switch (v.stage) {
    case 'reveal': case 'id': return !('driver' in v) && !('identity' in v)
    case 'starter': return !('driver' in v) && 'identity' in v && isIdentity(v.identity)
    case 'keys': case 'exit': case 'street': case 'message': case 'handoff':
      return 'driver' in v && isDriver(v.driver) && (!('respray' in v) || v.respray == null || isRespray(v.respray))
    default: return false
  }
}

export function checkpoint(store: Save): BayCheckpoint | null {
  const intro = store.get('intro')
  return intro?.state === 'unseen' ? intro.bay ?? null : null
}

/** Capture the run before the city loads. A tab that fell behind may neither reopen
 * a finished run nor issue keys or publish a landing into a later replay. */
export function introSession(store: Save, stale?: () => void) {
  const run = store.get('intro')?.run ?? 0
  let stage = checkpoint(store)?.stage
  let hasID = !!store.get('driver')
  const current = () => {
    store.flush()
    const record = store.get('intro')
    if ((record?.run ?? 0) === run && (!record || record.state === 'unseen' && record.bay?.stage === stage)
      && (hasID || !store.get('driver'))) return true
    stale?.()
    return false
  }
  function commit(record: IntroRecord, beforeSave?: () => void | boolean) {
    if (!current() || beforeSave?.() === false) return false
    store.set('intro', { ...record, run })
    stage = record.state === 'unseen' ? record.bay?.stage : undefined
    store.flush()
    return store.state
  }
  return {
    current,
    resumeAt: (bay: BayCheckpoint) => commit({ state: 'unseen', bay }),
    async giveKeys(driver: Driver, mount?: () => boolean) {
      if (!isDriver(driver)) throw new Error('Invalid driver')
      // Re-read storage inside the lock. When two first-time pickers are open,
      // only the winner can mount and issue keys. A deliberate replay has an ID.
      const issue = () => commit({ state: 'unseen', bay: { stage: 'keys', driver } }, () => {
        if (mount && !mount()) return false
        if (!hasID) {
          store.set('driver', driver)
          hasID = true
        }
      })
      const locks = globalThis.navigator?.locks
      return locks ? locks.request('voxelwright.save.driver', issue) : issue()
    },
    finish: (scene: string, land?: () => void) => scene === 'done'
      ? commit({ state: 'completed' }, land)
      : commit({ state: 'skipped', stage: scene }),
  }
}
export type IntroSession = ReturnType<typeof introSession>
