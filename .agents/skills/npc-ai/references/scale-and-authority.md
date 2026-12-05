# Scale and authority

## AI level of detail

- **Budget, not distance.** Sunshine-Hill (Game AI Pro ch. 14, the LOD Trader): "There's no 'LOD threshold
  distance' we could pick which would respect our budget". Each character gets a criticality (how observable and
  attended it is); each tier a cost and a risk of a visible fault; a trader moves characters up and down tiers by
  fault avoided per cost, inside CPU and memory budgets.
- **Pools.** Cournoyer (Assassin's Creed Unity, GDC 2015): "With the limit of 40 real AIs and 120 high
  resolution models, we could successfully create a scene where 10,000 crowd NPCs are on screen at the same
  time", swapping walkers into the real slots without the player noticing.
- **Scripts over thinking.** Zubek (Project Highrise): 1 000 NPCs at 60 fps by running short open-loop routines
  and re-choosing only on surprise.
- **Unreal Mass.** Data-only fragments in archetypes processed in chunks; MassLOD gives High, Medium, Low and Off
  by distance, frustum and a maximum count per level, and feeds three clients: what is drawn, how often it is
  simulated, and what is replicated to each viewer. Mass StateTree wakes on signals rather than ticking.
- **Ours.** SF walkers in rings at 350, 1100 and 3000 cells, capped at 48, 96 and 240; ring 3 only advances
  along its route, and the page draws walkers only to 1400 cells. `sight.mjs` has rings at 400 and 1200 cells
  that no caller turns on. State-tree states tick every
  150 to 600 ms. ORCA holds 512 agents. Tier budgets by device are in `BUDGETS` (`engine/page/bay.ts`). Our
  rings are distance thresholds with caps, which is Sunshine-Hill's warned case; it holds while crowds are
  sparse.
- **Cost of rays.** Crytek kept 16 active agents because each pair is a ray. A one-cell march to 600 cells is up
  to 600 cell reads a pair; a dense square with actor-to-actor sight on is the case to measure.

## Determinism and authority

- **Lockstep** (Fiedler, "Deterministic lockstep"): send inputs only, so "bandwidth is proportional to the size of
  the input, not the number of objects"; every machine must reach the same bits each frame, with the same `dt`
  and seeded random numbers.
- **Floating point** (Fiedler): "It is incredibly naive to write arbitrary floating point code in C or C++ and
  expect it to give exactly the same result across different compilers or architectures". For our wasm, see
  `simulation-numerics`.
- **State synchronisation** (Fiedler): send inputs and the state of the most important objects; no bit-exact
  determinism needed, at the cost of "extrapolation divergence and pops".
- **Age of Empires** (Bettner and Terrano 2001): sending unit state would have capped them at 250 moving units
  instead of 1 500; AI and pathing took about 30 % of the CPU and made turns vary by up to 200 ms; commands ran
  two turns ahead; desyncs grew from a deer slightly misplaced to a villager missing with his spear, and finding
  them took checksums per subsystem and 50 MB traces.
- **Ours.** The world process (`world.mjs`) is the authority for rule actors, taken residents, rule vehicles,
  edits and minds; pages show what it sends. Ambient walkers are neither sent nor locked: every machine computes
  the same rule from place and time with integer hashes, which is lockstep's idea without its inputs. That holds
  only while nothing stateful touches them (reference.md rule 4). Traffic is page-only and off when joined.
