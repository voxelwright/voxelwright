# Destruction: what stands, what breaks, what becomes a body, and who agrees

Numbers are from opened sources in [../sources.md](../sources.md) unless marked *(recall)*. Code is
`engine/core/src/bodies.rs` unless named.

## How shipped games do it

- **Pre-fractured with a support graph (NVIDIA Blast).** "Chunks are defined hierarchically, so that when a chunk is fractured its child chunks are
  created", and are joined by bonds ("A bond represents the surface joining neighboring
  chunks"); damage lowers bond health, "bonds with non-positive healths are considered to be broken", and "Blast
  performs island detection on the support graph to find all groups of support chunks that are connected by
  unbroken bonds, and any new islands found result in new actors". Its stress extension "simulates iteratively
  spreading forces across bonds" with limits "for tension, compression, and shear independently", and its cost
  "is linearly proportional to the a maxSolverIterationsPerFrame setting": a per-frame budget, converging over
  frames.
- **Break where hit, in a budget (Gustafsson, Smash Hit, 2014).** "objects always break where they get hit", when
  "the exerted impulse is above a certain threshold"; pieces are cut by "slicing it with a plane"; and he "capped
  the number of solves per simulation step to three in order to limit performance impact".
- **Voxels, decided the same everywhere (Gustafsson, Teardown multiplayer, 2026).** "hybrid approach: destruction
  done deterministically, while most other things use state synchronization"; he chose to "rewrite the
  destruction logic in fixed-point integer math, which is fairly straightforward given that we're dealing with
  discrete voxel volumes", so "the resulting changes will be identical across all machines". Breakage travels as
  commands such as "cut hole in this shape at voxel coord x,y,z", inside a budget of "around one Mbit per client".
- **Structural stress in Red Faction: Guerrilla and Frostbite's destruction**: not opened for this version; treat
  anything said about them as *(recall)*.

## Ours, stage by stage

1. **What stands** (`support.rs`). Cells reach for the ground cheapest way first: resting on a held cell costs
   nothing, sideways one, hanging two; a cell further than its material `spans` (steel 150, concrete 90, wood 50,
   brick 30, glass 20) is not held. Each sideways or hanging join `carries` only so many cells (steel 20 000,
   concrete 2 500, brick 500, glass 150) and a resting cell `bears` only so many above it (steel 400 000, brick
   6 000, glass 3 000). Loads count cells, not kilograms: a steel cell and a wooden one weigh the same to a join.
   `AGAIN = 0`: a torn join lets go of all it carried; there is no re-routing, by the file's own account because
   asking again took houses forty rounds and dropped window panes. Integer throughout, "the same on every
   machine". Time-sliced as a `SupportJob`, 50 000 operations per `advance`. Wide areas are asked in blocks:
   4 cells (`BLOCK`, `far_loose`), 8 for skyscraper collapse boxes (`TALL_BLOCK`, `tall_far_loose`).
2. **Cells into bodies** (`Bodies::take`). Loose pieces leave the world as `Body::new`; crumbs become `DUST`. A
   piece over `APART = 24 000` cells that is not tall and thin is cut by `parts` into Voronoi cells with centres
   `PART = 48` cells apart (a room's width, so walls and floors fall as panels); centres come from `hash3` of
   the grid, so every machine cuts the same way.
3. **Bodies breaking.** A non-living body breaks when its hardest knock passes `breaks_at(stuff) × (1 + broken)`.
   The knock is a face's whole push as a speed change, over how many places carry it (`Body::carried`): 1 for a
   corner, `EDGE = 2.5` for a whole edge, `FLAT = 3.5` for a whole face, by how much of the body's breadth the
   touches that pushed span and not by how many they are (a block lying on the road and struck on one corner
   has its other touches there yet, pushing nothing). Brick breaks landing flat at 150 cells/s, on an edge at 110, on a
   corner at 50; a 20 × 3 × 20 concrete slab at 220, 190 and 70
   (`contacts::masonry_breaks_at_the_speeds_it_did_flat_on_an_edge_and_on_a_corner`); vehicles spend a wear reserve (`crumple`). `shatter` cuts it into
   `count / 40` parts, clamped 2 to 5, around seeds chosen by `hash3`; each part gets `v + ω × r` plus 6 cells/s
   outward and the parent's spin; parts under 4 cells, and small parts once the small budget is spent, are dust.
   Nothing under `WHOLE = 12` cells breaks.
4. **The world breaking under a blow.** Once per `crush_gap` (0.12 s, or 0.25 s with over 120 bodies) the
   touch with the largest impulse over `HARD = 8000` kg·cells/s (800 kg·m/s) against built structure crushes it
   (`crush`), at most `CRASH_LUMPS = 3` rigid fragments.
5. **Carving and cutting.** `bodies/carve.rs` removes cells from a moving body by sphere, capsule or plane, finds
   islands by 6-connected components, crops each, keeps it frozen in world space, and gives it `v + ω × r`; a
   test checks linear and angular momentum against the pieces. The Cleave (`cleave_wedge`, `lift_step`) cuts the
   world by a sheet through the eye and lifts what is above, a few sectors per call.
6. **Back to the world** (`Bodies::rest`). A still body becomes cells: snapped square (unless snapping would bury
   cells into solid ground or lose a stiff body's support, e.g. a gentle ramp across uneven posts), cut along the
   grid, or poured as a heap (masonry and glass). Every big body (`BREAKS`, 600 cells) is first asked what holds
   it up (`sitting`), whatever it is made of, capped to at most one big `sitting` rest per `advance` call. A body
   under half masonry by its cells (`mostly_masonry` is not) is stiff: `stiff_stays_whole` checks it layer by
   layer before any Voronoi work, keeping it whole when it has vertical support (standing world or a permanent,
   non-pouring, non-spinning, grounded loose body in `self.list`) and its middle lies within two cells of the
   eight-sided bound round that vertical support — plus non-pinched upper lateral wall contacts (`y > min_floor_y + 1`,
   touching one side of an axis rather than wedged between opposing walls) when genuinely leaning (tilted past ~10°
   from vertical, so neither a nearly-flat cantilever wall graze nor a 1–2 cell kerb behind a leaning plank's foot
   triggers the wrong branch). Otherwise it is taken as 24-cell chunks (`CHUNK`)
   like masonry: a chunk stays when half its underside is on the world or on a chunk that stays, and the rest
   fall again. Chunks that cannot be bodies (the list is full, or under four cells) wait in `spilt` and are laid
   as rubble by `heap`, 2,048 cells (`HEAPS`) a 60 Hz slice; `busy` counts a non-empty `spilt` queue as 1 active
   job (never raw cell count) and `advance` preserves `queue_owed` while `spilt` drains. `heap` deflects rubble
   clear of active cars, people, persistent/sleeping props, and full loose bodies (always dropping deflected cells to
   solid support before commit so they are never encased or capped with floating rubble), and climbs up to
   `HEAP_CLIMB` (64 cells, striding by 4 after 4 cells) or searches outward horizontally under a per-call probe budget
   with buried-column memoization when a newer build covers queued cells.
   Asked only of masonry, a wood house's pieces of 10,000 to 48,000 cells were put back whole with nothing
   under them and it stood 47% on average, 62% at worst; asked of everything it stands 21% (29% worst), and a
   house three fifths masonry 9% (12% worst) (#420; the charged-house test's 24 runs each).
7. **Page-only damage.** `engine/page/crash-opening.ts` cuts a lamp or grille pocket in a car's drawn skin and
   keeps the cells for repair; `avbd-rubble.ts` throws up to `MAX_RUBBLE_BODIES = 4096` GPU boxes. Neither is
   read back into the core. They must stay cosmetic.

## Budgets and lifetimes

| Budget | Value | Where |
|---|---|---|
| Bodies at once | `max_bodies`: 48 phone, 240 tablet, 320 desktop unless the page sets it | `set_budget`, `body_limit` |
| Pieces one `take` may make | `MOST = 700` for a finished support job | `advance`, `take` |
| Small debris (under `SMALL` cells) | 32 phone, 72 tablet, `DEBRIS = 120` desktop | `debris_small_limit` |
| Rigid pieces per crush | `CRASH_LUMPS = 3` | `crush` |
| Bodies turned to cells per call | 2 to 6 by tier and count | `advance` `rest_budget` |
| Oldest debris retired for new | any unheld, unjointed, non-living, awake, not made in the same call or cut | `retire_oldest_debris_but` |
| Put down regardless | `OLD = 8` s if slow, 24 s always | `Bodies::step` |
| Support work per call | 50 000 ops | `advance` |
| Page rubble | 16 slabs of 256 boxes, one burst a slab (oldest replaced); asleep sinks from 38 s, gone at 50 s; no readback | `avbd-rubble.ts` |

A new source of bodies goes through `take`, `shatter` or carve so it spends the same budget; a new lifetime rule
goes in `Bodies::step` beside the others.

## Agreeing across clients

`engine/world.mjs` is the only one deciding in a shared world: "Nobody else decides anything: a page in a shared
world applies only what this says, in the order it says it." It sends `log` (what must never be missed: cells out
and back, bodies born and gone, dust) and `state` (where things are now). That is state synchronisation, which
Fiedler calls "an approximate and lossy synchronization strategy" that does not need "perfect determinism".
Deterministic lockstep would need bit-equal float across browsers and CPUs; Box2D reached cross-platform
determinism only by avoiding fast-math and FMA ("So FMA must be disabled for cross-platform determinism") and
writing its own `atan2f`, and still "does not have roll-back determinism".

What this asks of code:

- Decisions that change the world's cells are made only in the world process in a shared world. The support
  rule and Voronoi seeds are exact; break triggers (`knock`, `HARD`), where a body rests and how it is cut along
  the grid are float, so a page that decided them alone would disagree.
- Float motion may differ between a page running alone and the world process; that is fine because only one is
  believed at a time.
- Anything a page simulates by itself (`avbd-rubble.ts` with its floor tiles sampled once
  when a burst is thrown, `crash-opening.ts`) never feeds back into collision, damage or scoring.
