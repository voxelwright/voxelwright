// The landing (#708): the realm's first view as zahynailo.dev's front page, and nothing of the game. The same page as
// the realm (main.ts), bundled on its own by sf/build.mjs with `globalThis.VW_LANDING` defined true, so every branch of
// main.ts on it leaves the game's modules (street life, traffic, parked cars, people, physics, delivery, racing, the
// map, summoning, the maker) out of this bundle: they are never fetched. What stays is the view: the city's cells and
// far model, the sky, the boards and their neon, the lockers and eggs, the radio and the settings gear.
//
// PLAY opens voxels.world in a tab of its own (main.ts `enter`). The sector makers rest once the view is whole
// (world.ts `restsWhenWhole`), and the page holds only what the still picture needs.
//
// More later, for an egg or a minigame: anything a branch on `VW_LANDING` leaves out is still one dynamic `import()`
// away (a module loaded that way is a chunk of its own, fetched only when asked for), and the world makes sectors
// again the moment something asks for them (an edit, a moved eye), hiring its makers back. What the landing makes and
// what its folder holds is what the still view sees (landing-view.ts, used by main.ts and sf/landing.mjs alike): an egg
// that turns or moves the eye needs `world.unseen` cleared and that rule (or the folder) widened, or the tiles asked of
// voxels.world.
import '../../../../engine/page/landing-setup.ts'
import './client.ts'
