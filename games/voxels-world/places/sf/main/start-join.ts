// The join this page was opened for (#526, #2386): the server the list chose, in this tab's ticket, or a friend's link to
// this site (local.ts `JOIN`, or `?lobby=` with a code). It is started once, by whoever asks first. On the built page
// that is join.ts, which is there long before the game is (sf/bundle.mjs), so that its card is up while the game
// itself still comes down the wire; the HUD and the controls are given to it when main.ts has made them.
import type { Door } from '../../../../../engine/page/door.ts'
import { takeTicket } from '../../../../../engine/page/join-link.ts'
import type { Seam } from '../../../../../engine/page/lobbies.ts'
import { JOIN, MASTER, MASTER_NAMED, RULES } from '../../../../../engine/page/local.ts'
import { gameLink } from '../../../../../engine/page/pwa-play.ts'

export interface JoinTicket {
  readonly lobby: string
  readonly name: string | null
  readonly label: string
  /** Whether the page wrote it itself, coming back to a server whose line dropped. */
  readonly again?: boolean
}
type Shell = Pick<Seam, 'hud' | 'input'>

let under: { readonly ticket: JoinTicket; readonly joined: Promise<Door | null> } | null | undefined
let shell: Shell | null = null
const waiting: ((s: Shell) => void)[] = []
/** Does `f` with the HUD and the controls once they are there; what it answers is undone by what this returns, before or after. */
const once = (f: (s: Shell) => (() => void) | void) => {
  let undo: (() => void) | void, over = false
  const go = (s: Shell) => { if (!over) undo = f(s) }
  if (shell) go(shell); else waiting.push(go)
  return () => { over = true; undo?.() }
}
const coming: Shell = {
  hud: { notice(text, ms) { once((s) => s.hud.notice(text, ms)) } },
  input: { push: (mode) => once((s) => s.input.push(mode)), always: (code, act) => once((s) => s.input.always(code, act)) },
}

/**
 * Starts the join, or hands over the one under way; null where this page was opened for none, and then nothing is
 * fetched. A link is not a choice where it named the master itself (`MASTER_NAMED`, a preview): that one waits for
 * boot.ts `resolveLobbyJoin` to ask.
 */
export function startJoin(at: Shell | null, agreed = !MASTER_NAMED): typeof under {
  if (at && !shell) { shell = at; for (const f of waiting.splice(0)) f(at) }
  if (under || !MASTER) return under ?? null
  // SPIKE (#2447): `?host=1` plays in a world this page hosts itself (page/host/start.ts).
  const asks = new URLSearchParams(location.search)
  if (under === undefined && asks.has('host')) {
    const name = asks.get('name')
    under = { ticket: { lobby: 'mine', name, label: '' }, joined: import('../../../../../engine/page/host/start.ts').then((h) => h.host({ master: MASTER!, name, keep: asks.get('host') === 'keep', proxy: asks.has('proxy') })) }
    return under
  }
  const coded = typeof RULES.lobbies === 'object' ? gameLink(new URLSearchParams(location.search)) : null
  const link = agreed ? JOIN ?? (coded?.kind === 'lobby' ? coded.id : null) : null
  const ticket = (under === undefined ? takeTicket(MASTER) : null) ?? (link ? { lobby: link, name: null, label: '' } : null)
  under = ticket && { ticket, joined: import('../../../../../engine/page/lobbies.ts').then((l) => l.arrive({ master: MASTER!, ...ticket, ...coming })) }
  return under
}
