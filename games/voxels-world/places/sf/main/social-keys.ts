// Which keys somebody the player faces does not get (page/social.ts `suppressKey`), as something else answers them first.
import { actions } from '../../../../../engine/page/actions.ts'
import type { Hands } from '../../../../../engine/page/hands.ts'
import { enterUse } from '../../../../../engine/page/hud-enter.ts'

/** The grab key with something in hand or in reach, the enter key where it is for a car (#3331), and the key of a rule's offer. */
export const socialYields = (code: string, grip: Pick<Hands, 'holding' | 'reach' | 'offered'>): boolean =>
  (actions.matches('grab', code) && Boolean(grip.holding || grip.reach)) ||
  (actions.matches('vehicle', code) && enterUse() !== null) ||
  grip.offered.some((o) => Boolean(o.code) && (actions.dynamicCodeOf(`offer:${o.rule}/${o.id}`) || o.code) === code)
