// One rule asks another (#264, the workshop's experiment: can something new for rules be made of a rule, so that it
// loads from anyone as a rule does?). `world.ask(id, {of, ...})` is heard by the rule `of` as `asked`; that rule
// does what it does with its own doors and may `world.answer(id, {to, ...})`, heard by the asker as `answered`.
// Both are rules in their boxes: nothing here runs anyone's text, and what passes between them is data, checked
// for size. So a rule can be a library for other rules (a referee, a way round a house worked out with looks, a
// scoreboard): with a rule's budget and a rule's doors, and no more.
import type { RuleRef, Want, Wrong } from '../../rules/records.ts'
import type { Does, World, WorldPlugin } from '../doors.ts'

const ID = /^[a-z0-9][a-z0-9-]{0,23}$/
/** The most one rule may ask and answer a second, how big what it sends may be (JSON characters), the deepest nested ask chain, and open-ask tracking bounds. */
const A_SECOND = 32, MOST = 4000, DEPTH_MOST = 4, OPEN_TTL = 60_000, OPEN_MOST = 512, OPEN_PER_ASKER = 4

export default ({ hear, hasRule, during, duringMeta }: World): WorldPlugin => {
  const sent = new Map<string, { since: number; n: number }>()
  /** Pending asks by `${from}\0${to}\0${id}` -> [{ callerDepth, at }] so each answer must match an open ask and unwinds to the caller's depth. */
  const open = new Map<string, { callerDepth: number; at: number }[]>()
  /** Open-ask count per asking rule, so one noisy rule cannot crowd out others. */
  const openBy = new Map<string, number>()
  let openTotal = 0
  const decOpen = (from: string, n = 1) => {
    openTotal -= n
    const left = (openBy.get(from) ?? 0) - n
    if (left > 0) openBy.set(from, left)
    else openBy.delete(from)
  }
  const pruneOpen = (now: number) => {
    for (const [k, q] of open) {
      const from = k.slice(0, k.indexOf('\0'))
      while (q.length && now - q[0].at > OPEN_TTL) { q.shift(); decOpen(from) }
      if (!q.length) open.delete(k)
    }
    while (openTotal > OPEN_MOST && open.size) {
      const firstKey = open.keys().next().value!
      const from = firstKey.slice(0, firstKey.indexOf('\0'))
      const q = open.get(firstKey)!
      q.shift(); decOpen(from)
      if (!q.length) open.delete(firstKey)
    }
  }
  const pass = (event: string, key: string): Does[string] => (rule: RuleRef, w: Want, now: number, wrong: Wrong) => {
    const { do: _, id, [key]: other, ...rest } = w
    if (typeof id !== 'string' || !ID.test(id)) return wrong(`an ${event === 'asked' ? 'ask' : 'answer'} has an id of the rule's own: lower-case letters, digits and dashes, up to 24`)
    if (typeof other !== 'string' || !ID.test(other) || other === rule.id) return wrong(`${key} is the id of another rule of this world`)
    if (hasRule && !hasRule(other)) return wrong(`no rule called "${other}" is in this world`)
    const curEvent = during?.()
    const curDepth = curEvent === 'asked' || curEvent === 'answered' ? (duringMeta?.()?.askDepth ?? 0) : 0
    let meta: { askDepth: number }
    if (event === 'asked') {
      if (curDepth >= DEPTH_MOST) return wrong(`ask chain is deeper than ${DEPTH_MOST}`)
      meta = { askDepth: curDepth + 1 }
    } else {
      pruneOpen(now)
      const q = open.get(`${other}\0${rule.id}\0${id}`)
      if (!q?.length) return wrong(`no open ask "${id}" from "${other}" to answer`)
      meta = { askDepth: q[0].callerDepth }
    }
    let json: string | null
    try { json = JSON.stringify(rest) } catch { json = null }
    if (json === null || json.length > MOST) return wrong(`what is sent to another rule is data, at most ${MOST} characters as JSON`)
    const count = sent.get(rule.id)
    if (!count || now - count.since > 1000) sent.set(rule.id, { since: now, n: 1 })
    else if (++count.n > A_SECOND) return wrong(`a rule asks and answers other rules at most ${A_SECOND} times a second`)
    if (event === 'asked') {
      pruneOpen(now)
      if ((openBy.get(rule.id) ?? 0) >= OPEN_PER_ASKER) return wrong(`a rule may have at most ${OPEN_PER_ASKER} open asks at once`)
      const okKey = `${rule.id}\0${other}\0${id}`
      const q = open.get(okKey) ?? []
      q.push({ callerDepth: curDepth, at: now })
      open.set(okKey, q)
      openBy.set(rule.id, (openBy.get(rule.id) ?? 0) + 1)
      openTotal++
    } else {
      const okKey = `${other}\0${rule.id}\0${id}`
      const q = open.get(okKey)
      if (q) {
        q.shift(); decOpen(other)
        if (!q.length) open.delete(okKey)
      }
    }
    hear(other, event, { ...JSON.parse(json), ask: id, by: rule.id }, meta)
  }
  return {
    does: { ask: pass('asked', 'of'), answer: pass('answered', 'to') },
    dropped: (ruleId: string) => {
      sent.delete(ruleId)
      for (const [k, q] of open) {
        const [from, to] = k.split('\0')
        if (from === ruleId || to === ruleId) { decOpen(from, q.length); open.delete(k) }
      }
    },
  }
}
