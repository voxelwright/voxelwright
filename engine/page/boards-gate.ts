// Whether the realm's rooftop boards and the banner its plane tows are drawn here (#1043). They belong to zahynailo.dev's
// landing (landing.ts: the realm's first view as the front page) and nowhere else: the game on voxels.world and
// voxelwright.world has none, and so does not fetch their code, letters or screens. One owner of the rule, so the loader
// (main/street-kept.ts) and the checks (test/boards-gate.mjs) ask the same question.
//
// `?boards=` is an override that wins on any host: `1` shows them (a check of the boards on localhost), `edit` shows them
// with their editor (boards-edit.ts), `0` hides them (the landing included). Without it the page decides: the landing's
// own bundle (`globalThis.VW_LANDING`, spelled in full so the build's define can fold it) or a page served from
// zahynailo.dev itself. The game's bundle is never served from there (deploy/assemble.mjs puts only the landing on
// zahynailo.dev), so the host clause only keeps the landing's rule true if that ever changes.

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
  return boardsShown(query, globalThis.VW_LANDING === true, location.hostname)
}
