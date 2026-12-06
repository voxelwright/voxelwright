// Faults the intro's drive check plants to show that it fails on them (#712, `?introPlant=a,b`, test/sf-intro-chase.mjs).
// Each puts back one old behaviour; none is set outside that check.
//
//   back        the K3 is back on the route the moment it is within its lanes, crossing under it or not (features/intro.ts)
//   layerblind  a racer's line and its spawn ignore the road's layer (street.ts `alongLine`, `spawnRacer`)
//   drawn       the pack stays the street's racers, paced at the K3's speed, never bodies the core's pilot drives
//   hold        the street's traffic is held off the K3's way as before: the straightest road on, to the handover (features/intro.ts)
//   stunts      the stunt banners show during the intro (stunts.ts)
//   label       the location label names the nearest road, not the route's (features/intro.ts)
//   hud         the phone's minimap sits over the speed panel, as it did (play-hud.ts)
const planted = new Set(typeof location === 'undefined' ? [] : (new URLSearchParams(location.search).get('introPlant') ?? '').split(',').filter(Boolean))

/** Whether the drive check planted the old behaviour `name`. */
export const introPlant = (name: string): boolean => planted.has(name)
