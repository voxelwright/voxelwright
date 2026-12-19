// What a first-time player does with the opening's prompt, for both drivers that stand in for one: the stand-in street's
// (test/intro-sim.mjs, no GPU) and the real city's (test/lib/key-driver.mjs). One rule, so they cannot drift apart.
// Self-contained: the city's driver sends its source to the page.

/**
 * The prompt's two lines as a thing to do. `lane` is where to be, `from` the side a cruiser is on (get away from it),
 * `brake` a hard stab on the brake, `boost` the boost held, `hide` to creep out of sight.
 */
export function readsPrompt(head, detail) {
  const says = `${head} ${detail}`
  if (/(Gap|Pass) on the right|right lane/i.test(says)) return { lane: 'right' }
  if (/Gap on the left/i.test(says)) return { lane: 'left' }
  if (/Cruiser on your/i.test(head)) return { from: /left/i.test(head) ? 'left' : 'right' }
  if (/Shake them off|Boxing/i.test(head)) return { brake: true }
  if (/Cops closing in/i.test(head)) return { move: true }
  if (/Follow the ramp|Keep left|Ease off/i.test(says)) return { lane: 'middle' }
  if (/^Hold/i.test(head)) return { boost: true }
  if (/Out of sight|Evading/i.test(head)) return { hide: true }
  return {}
}
