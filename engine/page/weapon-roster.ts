// What stands where on the weapon wheel, and what each weapon is called for short. One bay holds one weapon, so every
// weapon is one flick, one number or one tap away. The finished arsenal is the first page. What is still being worked
// on stands on a second page, which only the Experimental switch in Settings adds.

/** Bare hands: the bay that holsters what is held. It is at the foot of every page. */
export const FISTS = 'Fists'
/** The bay Fists is in (0-based: six o'clock). */
export const FISTS_BAY = 4

/**
 * The first page, clockwise from twelve o'clock: the rocket, rifle and sniper across the top, pistols right, automatic and
 * beam left. The bays at three and nine o'clock are the narrow ones, so they hold short weapons.
 */
export const ARSENAL = ['AK47', 'AWP', 'Deagle .50', '6.7 Pistol', FISTS, 'Laser', 'Mac-10', 'Rocket'] as const
/** The second page: blades and spells right, what builds and blows up left. */
export const EXPERIMENTAL = ['Lightsaber', 'Cleave', 'Fireball', 'Torch', FISTS, 'Charge', 'Wand', 'Big charge'] as const
/** What digs (#2540). The second page is full, so these stand on a page after it, in the first bays free. */
export const DIGGING = ['Drill'] as const
/** The tools that are offered only with the Experimental switch on. */
export const EXPERIMENTAL_TOOLS: ReadonlySet<string> = new Set([...EXPERIMENTAL.filter((name) => name !== FISTS), ...DIGGING])

/** The Rocket plated in gold, for whoever has taken down every AI billboard of the city (#2450). */
export const GOLDEN_RPG = 'Golden RPG'
/** What has to be earned (unlocks.ts), and the weapon whose bay it takes once it is: that one goes to the same bay of a later page. */
export const EARNED: ReadonlyMap<string, string> = new Map([[GOLDEN_RPG, 'Rocket']])
/** Whether a tool is offered: one still being worked on with the Experimental switch only, one to be earned when `earned` says it is. */
export const offered = (name: string, experimental: boolean, earned: (name: string) => boolean): boolean =>
  (experimental || !EXPERIMENTAL_TOOLS.has(name)) && (!EARNED.has(name) || earned(name))

/** What a weapon is, in a word or two: the wheel's hub says it under the silhouette. */
export const WEAPON_CLASS: Readonly<Record<string, string>> = {
  AK47: 'Assault rifle', AWP: 'Sniper rifle', 'Deagle .50': 'Hand cannon', '6.7 Pistol': 'Pistol', [FISTS]: 'Holster',
  'Mac-10': 'Submachine gun', Rocket: 'Launcher', [GOLDEN_RPG]: 'Launcher', Laser: 'Heat beam',
  Lightsaber: 'Blade', Cleave: 'Blade', Fireball: 'Spell', Torch: 'Fire', Wand: 'Build', Charge: 'Explosive', 'Big charge': 'Explosive',
  Drill: 'Dig',
}

/** A bay with nothing in it. */
export const NONE = -2

/**
 * The wheel's pages, each a tool's index for every bay (-1 is Fists, `NONE` an empty bay). A tool neither page names
 * goes in the first free bay after them, so a new one is never lost, and one whose bay was taken (`EARNED`) in its own
 * bay there: its number takes the one, and pressed again the other. A page with nothing but Fists is left out.
 */
export function wheelPages(tools: readonly string[], allowed: (name: string) => boolean = () => true): number[][] {
  const won = new Map([...EARNED].filter(([name]) => tools.includes(name) && allowed(name)).map(([name, place]) => [place, name]))
  const seat = (place: string) => {
    const name = won.get(place) ?? place
    return name === FISTS ? -1 : allowed(name) && tools.includes(name) ? tools.indexOf(name) : NONE
  }
  const pages = [ARSENAL.map(seat), EXPERIMENTAL.map(seat)]
  const placed = new Set<string>([...ARSENAL, ...EXPERIMENTAL, ...won.values()])
  for (const place of won.keys()) placed.delete(place)
  tools.forEach((name, i) => {
    if (placed.has(name) || !allowed(name)) return
    const own = (ARSENAL as readonly string[]).indexOf(name)
    let page = pages.find((p, k) => k > 0 && (own < 0 ? p.includes(NONE) : p[own] === NONE) && p.some((t) => t >= 0))
    if (!page) pages.push(page = ARSENAL.map((n) => (n === FISTS ? -1 : NONE)))
    page[own < 0 ? page.indexOf(NONE) : own] = i
  })
  return pages.filter((p, k) => k === 0 || p.some((t) => t >= 0))
}
