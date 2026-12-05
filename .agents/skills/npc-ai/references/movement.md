# Movement: steering, avoidance, navigation, crowds

Read [facts.md](facts.md) for what our code does. This file is the field: what the sources say, converted to
cells, and where it bends for us.

## Steering (Reynolds 1999)

- Three layers: "action selection, steering, and locomotion". Reynolds warns the hierarchy suits motion, not
  conversation: a chatterbot "require[s] a significantly different structure". Keep talk out of the steering
  layer and steering out of talk.
- The simple vehicle is a point mass with `max_force` and `max_speed`:
  `steering_force = truncate(steering_direction, max_force)`, `acceleration = steering_force / mass`,
  `velocity = truncate(velocity + acceleration, max_speed)`, `position = position + velocity`. Our walkers have
  no mass in this sense; ORCA's `max_speed` plays the speed cap and nothing caps turning force, so a walker can
  reverse in one tick.
- Seek steers by `desired_velocity − velocity`; alone it overshoots "like a moth buzzing around a light bulb".
  Arrival ramps `desired speed = max_speed · distance / slowing_distance` inside the slowing distance. Wander keeps
  a steering direction and nudges it within a sphere ahead; a fresh random force each frame is "twitchy".
- Separation and unaligned collision avoidance predict the nearest approach of two movers. ORCA replaces both for
  us.
- Buckland's *Programming Game AI by Example* (table of contents only) lists ways to combine behaviours:
  weighted truncated sum, weighted prioritised truncated sum, prioritised dithering, non-penetration
  constraints, smoothing. The book itself was not opened; nothing more is taken from it.

## Reciprocal avoidance: RVO, ORCA, RVO2

- **RVO (van den Berg, Lin, Manocha 2008).** A plain velocity obstacle makes two agents oscillate, each stepping
  out of the other's way at once. RVO takes the average of the current velocity and one outside the obstacle,
  assuming the other does the same, giving "safe and oscillation-free motions" for pairs of identical agents.
- **ORCA (van den Berg, Guy, Lin, Manocha 2011).** Each neighbour cuts the velocity plane with a half-plane
  through `v_opt + u/2` ("B takes care of the other half"); the allowed set is the speed disc intersected with
  every half-plane. Picking the velocity nearest the preferred one is a 2D linear program in O(n) expected time.
  When the set is empty (dense crowds) "choosing a collision-free velocity cannot be guaranteed", and a 3D
  program picks the velocity that minimises the worst penetration. For static obstacles `v_opt = 0`, so zero is
  always allowed, with "typically ... a smaller value of τ". Measured: 5 000 agents on eight cores, 8 ms per
  step in the circle test, 15.6 ms in the office evacuation.
- **RVO2's documented example** (`using.html`): `timeStep 0.25`, `neighborDist 15`, `maxNeighbors 10`,
  `timeHorizon 10`, `timeHorizonObst 5`, `radius 2`, `maxSpeed 2`, in the example's own units. Ratios are what
  carry over: neighbour distance 7.5 radii; obstacle horizon half the agent horizon. RVO2 plans no route: goals
  and "a roadmap to guide the agents around obstacles ... is not done in RVO2 Library".
- **Ours.** `rvo.rs`: 2D half-planes, `linear_program2` then `linear_program3`, up to `MAX_NEIGHBORS = 14`
  (DetourCrowd keeps `DT_CROWDAGENT_MAX_NEIGHBOURS = 6`), time horizon 1.4 s (`street.ts`) or 1.8 s
  (`about.mjs`), obstacles at `tau.min(0.25).max(dt)`, walls from nav tiles, then `resolve_overlaps` and
  `clamp_to_nav_tile`. Walker radius 3.05 cells; walking 11 to 15 cells/s, so a 1.4 s horizon looks 15 to 21
  cells (1.5 to 2 m) ahead.
- **Where it fails (Sunshine-Hill, Game AI Pro 3 ch. 19).** "ORCA's solver often does not succeed": each
  neighbour removes a whole half-plane, so the free set vanishes in crowds and near walls. Agents get stuck
  rather than switch passing side, which "in general leads to frequent deadlocks". A wall behind the goal can
  block every velocity toward it unless static checks are bounded by stopping distance or time to collision.
  Its reciprocity and guarantees are "in practice, constantly violated" by agents that do not play along.
- **For us.** Players, woken cars and rule actors that climb do not reciprocate; give them static or velocity-only
  flags. The overlap pass after ORCA hides failures; count how often it moves someone, or the crowd's real
  failure rate is invisible. Positions are absolute `f32` (see reference.md rule 8).

## Navigation: nav tiles against navmeshes

- **Recast's pipeline** (Mononen, `Recast.h`): voxelise into a solid heightfield of spans, compact it, erode the
  walkable area by the agent radius, build regions, contours, a polygon mesh, and a detail mesh. Parameters are in
  voxels: `walkableHeight`, `walkableClimb`, `walkableRadius`, `walkableSlopeAngle`, `maxEdgeLen`,
  `maxSimplificationError`, `tileSize`.
- **Settings (Mononen 2009, "Recast settings uncovered").** For a human capsule `r = 0.4` m, `h = 2.0` m:
  "Usually good value for cs is r/2 or r/3"; "Good starting point for ch is cs/2"; `walkableRadius =
  ceil(r/cs)`; `maxEdgeLen ≈ walkableRadius · 8`; simplification error 1.1 to 1.5, "1.3 usually yield good
  results". In cells: r 4, cs 1.3 to 2, ch 0.7 to 1.
- **Ours is not a navmesh.** Layered spans per column every 4 cells (`NAV_STEP`), no erosion, no polygons;
  moves between columns are walk, vault, drop or climb with height limits (2, 10, 30, 64 cells). Our cells are
  already voxels, so the span layer matches Recast's first stage, and the grid replaces its polygons. What that
  costs: width is not checked against the walker's radius, and smoothing is a line-of-sight pull over columns.
- **Tiles.** Recast builds tiled meshes for "dynamic obstacles and runtime re-meshing"; ours caches 512 tiles of
  64 cells, marks edited tiles dirty and rebakes a budgeted few per call.
- **Funnel (Mononen 2010, "Simple stupid funnel algorithm").** Walk the portals keeping an apex and left and
  right edges; when one side crosses the other, emit the corner, move the apex there, restart. It needs portal
  edges; our columns have none, so `string_pull` checks walkability along the straight line instead.
- **HPA\* (Botea, Müller, Schaeffer 2004).** Clusters (10 x 10 in their figure) joined by entrances ("Entrances
  with width less than 6 have one transition. For larger entrances we generate two"), intra-cluster distances
  cached. "Up to 10 times faster" than a tuned A*, "within 1% of optimal" after smoothing; under 10 ms a search
  on an 800 MHz Pentium III. Ours: portal A* (`coarse_hpa_corridor`) picks a corridor of tiles, then a fine A*
  inside it.
- **Path corridor (DetourCrowd).** `dtPathCorridor` keeps the polygons ahead and finds the next few corners
  (`DT_CROWDAGENT_MAX_CORNERS = 4`). A stored list of points, as ours, has no corridor to repair after an edit.

## Flow fields and crowds

- **Emerson, Game AI Pro ch. 23 (Supreme Commander 2).** 10 x 10 m sectors with portals; per sector a cost field
  (8-bit, 255 wall), an integration field and a flow field of directions. 50 to 70 % of pathable space shared one
  static clear cost field. Rebuilding per-agent A* paths after collisions caused "the game to grind to a halt" across a thousand units; one field
  serves every unit with the same goal and lets them recover from pushes without replanning. Dirty sectors are
  rebuilt over "a fixed number of milliseconds".
- **Ours.** `flow.rs` builds one field away from threats (panic) on blasts, up to 500 cells, 12 x 12 tiles, and
  bakes at most one cold tile, only when no tile is cached. That is Emerson's shape at a smaller scale. Daily movement does not use
  flow fields.
- **Congestion (Pentheny, Game AI Pro 2 ch. 17).** Local avoidance alone fails at bottlenecks; congestion maps
  route crowds around them, for "tens or hundreds of thousands" of agents.
