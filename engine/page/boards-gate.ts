// Whether the realm's rooftop boards (PLAY, BLOG, the logos) are drawn here (#1043). They belong to zahynailo.dev's
// front page and nowhere else, and that page draws its own signs (places/sf/landing/view.ts, #2288): the game has none.
// The banner planes are not this rule's: they fly in the game too, because Easter eggs ride on them (eggs.ts,
// banner-eggs.ts), and only `?boards=0` grounds them. One owner of the rule, so the loader (main/street-kept.ts) and
// the checks (test/boards-gate.mjs) ask the same question.
//
// Outside the public release, `?boards=1` shows them (a check of the boards on localhost) and `?boards=edit` shows them
// with their editor (boards-edit.ts).
import { PUBLIC_RELEASE } from './local.ts'

/** Whether boards are drawn, by what `?boards=` says. */
export function boardsShown(query: URLSearchParams): boolean {
  const asked = query.get('boards')
  return asked === '1' || asked === 'edit'
}

/** `boardsShown` for this page. */
export function boardsHere(query: URLSearchParams): boolean {
  return !PUBLIC_RELEASE && boardsShown(query)
}

/** Whether the banner planes fly: everywhere unless `?boards=0` grounds them with the boards (their eggs ride on them). */
export function planesHere(query: URLSearchParams): boolean {
  return PUBLIC_RELEASE || query.get('boards') !== '0'
}
