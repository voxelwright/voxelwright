// What the city tells social.ts of somebody close beside the runner (#2061): the eye, whom the picture shows, and what is in the way.
import type { DecksNear } from '../../../../../engine/page/decks.ts'
import { standsBy } from '../../../../../engine/page/eye.ts'
import type { People } from '../../../../../engine/page/people.ts'
import { plainSight } from '../../../../../engine/page/plain-sight.ts'
import type { presence } from '../../../../../engine/page/presence.ts'
import type { SocialClose, SocialEye } from '../../../../../engine/page/social.ts'

export function closeSocial(deps: {
  readonly view: () => SocialEye
  /** Who draws people now: another one after a lost GPU has come back. */
  readonly getFolk: () => Pick<People, 'drewClose'> | null
  readonly others: Pick<ReturnType<typeof presence>, 'lies'> | null
  readonly kind: (x: number, y: number, z: number) => number
  readonly cars: DecksNear
}): SocialClose {
  return {
    eye: deps.view,
    drawn: (who) => deps.getFolk()?.drewClose(who.seed ?? NaN, who.at, who.remote ? who.id : undefined) ?? false,
    standing: (who) => deps.others?.lies(who.id) === false,
    clear: plainSight(standsBy(deps.kind), deps.cars),
  }
}
