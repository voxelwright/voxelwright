// Whether the realm's rooftop boards (FREE ROAM, the nav icons, the logos) are drawn here (#1043). They belong to
// zahynailo.dev's landing (landing.ts: the realm's first view as the front page) and nowhere else: the game on
// voxels.world and voxelwright.world has none. The banner planes are not this rule's: they fly in the game too, because
// Easter eggs ride on them (eggs.ts, banner-eggs.ts), and only `?boards=0` grounds them. One owner of the rule, so the
// loader (main/street-kept.ts) and the checks (test/boards-gate.mjs) ask the same question.
//
// Outside the public release, `?boards=1` shows them (a check of the boards on localhost), `edit` shows them
// with their editor (boards-edit.ts), `0` hides them and the planes too (the landing included). Without it the page decides: the landing's
// own bundle (`globalThis.VW_LANDING`, spelled in full so the build's define can fold it) or a page served from
// zahynailo.dev itself. The game's bundle is never served from there (deploy/assemble.mjs puts only the landing on
// zahynailo.dev), so the host clause only keeps the landing's rule true if that ever changes.
import { PUBLIC_RELEASE } from './local.ts'

/** The hosts that are zahynailo.dev's own. */
export const LANDING_HOSTS: readonly string[] = ['zahynailo.dev', 'www.zahynailo.dev']

/** Whether boards are drawn: what `?boards=` says, else whether this page is the landing (`landing`) or on its host. */
export function boardsShown(query: URLSearchParams, landing: boolean, hostname: string): boolean {
  const asked = query.get('boards')
  if (asked === '0') return false
  if (asked === '1' || asked === 'edit') return true
  return landing || LANDING_HOSTS.includes(hostname.toLowerCase())
}

/** `boardsShown` for this page. */
export function boardsHere(query: URLSearchParams): boolean {
  return !PUBLIC_RELEASE && boardsShown(query, globalThis.VW_LANDING === true, location.hostname)
}

/** Whether the banner planes fly: everywhere unless `?boards=0` grounds them with the boards (their eggs ride on them). */
export function planesHere(query: URLSearchParams): boolean {
  return PUBLIC_RELEASE || query.get('boards') !== '0'
}
