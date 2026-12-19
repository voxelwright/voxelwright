// Script changes on trial (#1972): each stays off, and lays and says nothing, until the page asks for it by name.

/** `?introTrial=core`: the Blueprint Core in the car prints a way over a sealed police line, once. */
export function coreTrial(search = typeof location === 'undefined' ? '' : location.search): boolean {
  return new URLSearchParams(search).get('introTrial') === 'core'
}
