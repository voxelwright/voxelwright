# Rigid-body sources: what was opened, and what wasn't

Read 2026-12-01 for #304. **Opened** means the text was read (PDFs extracted to text, web pages fetched raw and
each quote matched against the page). **Snippet** means only a search summary was seen. **Recall** means textbook
knowledge not re-read for this version. **Not found** means looked for and not reached; **Not searched** means no search was run this time. Quote only what is Opened;
use no number from a Snippet or Recall line as a constant. Box2D and Jolt sources are their `main` and `master`
branches on the date above and may move.

## Solvers and contacts

| Source | Used for | Verdict |
|---|---|---|
| Erin Catto, *Iterative Dynamics with Temporal Coherence*, GDC 2005, [PDF](https://box2d.org/files/ErinCatto_IterativeDynamics_GDC2005.pdf) | Baumgarte `JnV = −βCn`; contact caching; three boxes fall without caching, ten stand with it; β 0.1, 10 PGS iterations (table 1); 1 % mass ratio sinks (fig. 7) | Opened |
| Erin Catto, *Soft Constraints*, GDC 2011, [PDF](https://box2d.org/files/ErinCatto_SoftConstraints_GDC2011.pdf) | Semi-implicit Euler "the integrator of choice"; at least 4 steps per oscillation period | Opened |
| Erin Catto, *Continuous Collision*, GDC 2013, [PDF](https://box2d.org/files/ErinCatto_ContinuousCollision_GDC2013.pdf) | Tunnelling; speculative contacts and ghost collisions; time of impact | Opened |
| Erin Catto, *Understanding Constraints*, GDC 2014, [PDF](https://box2d.org/files/ErinCatto_UnderstandingConstraints_GDC2014.pdf) | Iterations ≈ 3 × mass ratio + 2 (slide 30); warm starting and sudden unloading (slide 35); clamp accumulated impulses (slides 36 to 37) | Opened |
| Erin Catto, [*Solver2D*](https://box2d.org/posts/2024/02/solver2d/) (2024) | Clamp the total impulse; TGS prefers substeps; soft constraints vs Baumgarte; keep under 30 Hz at a 60 Hz step; v3 ships Soft Step | Opened |
| Erin Catto, [*Simulation Islands*](https://box2d.org/posts/2023/10/simulation-islands/) (2023) | Sleep per island | Opened |
| Erin Catto, [*Determinism*](https://box2d.org/posts/2024/08/determinism/) (2024) | FMA, fast-math, `atan2f`; no roll-back determinism | Opened |
| Box2D v3 source: [solver.h](https://raw.githubusercontent.com/erincatto/box2d/main/src/solver.h) `b2MakeSoft`, [types.c](https://raw.githubusercontent.com/erincatto/box2d/main/src/types.c) `b2DefaultWorldDef` / `b2DefaultBodyDef`, [contact_solver.c](https://raw.githubusercontent.com/erincatto/box2d/main/src/contact_solver.c) | Soft coefficients; restitution threshold 1 m/s, `contactSpeed` 3 m/s, `contactHertz` 30, damping ratio 10, sleep 0.05 m/s; restitution from pre-solve `relativeVelocity` after relax; speculative bias `s · inv_h` | Opened |
| [Box2D v3 docs: Simulation](https://box2d.org/documentation/md_simulation.html) | CCD against static bodies, not between dynamic ones; bullets; TOI | Opened (first part of a long page; the rest seen only as a summary and not used) |
| Jolt [PhysicsSettings.h](https://raw.githubusercontent.com/jrouwe/JoltPhysics/master/Jolt/Physics/PhysicsSettings.h) | Speculative distance and slop 0.02 m, Baumgarte 0.2, 10 velocity and 2 position steps, linear cast 0.75, restitution 1 m/s, sleep 0.5 s at 0.03 m/s, warm-start point within 1 cm, manifold merge within 5°, friction needs 2 steps | Opened |
| [Jolt docs](https://jrouwe.github.io/JoltPhysics/) | Architecture: solver, sleeping, CCD | Snippet (page truncated by the fetcher; not used) |
| PhysX 5.4.1 [Rigid Body Dynamics](https://nvidia-omniverse.github.io/PhysX/physx/5.4.1/docs/RigidBodyDynamics.html), [Advanced Collision Detection](https://nvidia-omniverse.github.io/PhysX/physx/5.4.1/docs/AdvancedCollisionDetection.html), [Best Practices](https://nvidia-omniverse.github.io/PhysX/physx/5.4.1/docs/BestPractices.html) | Sleep by kinetic energy over time; gyroscopic optional; TGS vs PGS friction; 4 position and 1 velocity iteration default; contact offset 0.02; speculative CCD limits; depenetration velocity; max angular velocity 7 then 100 | Opened |
| Dirk Gregorius, *Robust Contact Creation for Physics Simulations*, GDC 2015, [PDF](https://media.steampowered.com/apps/valve/2015/DirkGregorius_Contacts.pdf) | Four-point manifolds; incremental vs one-shot; coherent features | Opened |
| Dirk Gregorius, *The Separating Axis Test between Convex Polyhedra*, GDC 2013 | SAT | Not searched |
| David Baraff, *Physically Based Modeling: Rigid Body Simulation*, SIGGRAPH course notes D, [PDF](https://www.cs.cmu.edu/~baraff/sigcourse/notesd1.pdf) and [part 2](https://www.cs.cmu.edu/~baraff/sigcourse/notesd2.pdf) | `I = R Ibody Rᵀ` (eq. 2-39), state (eq. 2-42), angular momentum vs velocity (§2.9), quaternion drift and renormalising, block inertia (p. D24); colliding and resting contact | Opened |
| Macklin, Müller, Chentanez, *XPBD*, MIG 2016, [PDF](https://matthias-research.github.io/pages/publications/XPBD.pdf) | PBD stiffness depends on step and iterations; `α̃ = α/Δt²` | Opened |
| Müller et al., *Detailed Rigid Body Simulation with Extended Position Based Dynamics*, SCA 2020, [PDF](https://matthias-research.github.io/pages/publications/PBDBodies.pdf) | Most substeps with one iteration each; restitution from pre-solve normal velocity, `e = 0` under `2|g|h` | Opened |
| Müller et al., *Position Based Dynamics* (2007) | Predict, project, derive velocity | Recall (PDF fetched, not read) |
| Giles, Diaz, Yuksel, *Augmented Vertex Block Descent*, ACM TOG 44(4), SIGGRAPH 2025, [project](https://graphics.cs.utah.edu/research/projects/avbd/) and [PDF](https://graphics.cs.utah.edu/research/projects/avbd/Augmented_VBD-SIGGRAPH25.pdf) | β = 10 stiffness ramp (eq. 12), α = 0.95 (eq. 18), γ = 0.99 warm start (eq. 19), greedy graph colouring, 1/60 s steps; VBD handles mass ratios, AVBD stiffness ratios | Opened |
| Christer Ericson, *Real-Time Collision Detection* (2005), ch. 7 | Grid cell size against object size | Recall |
| Pyramid against cone friction; gyroscopic explicit term instability; joints and contacts solved together in Box2D and Jolt | — | Recall |
| Bullet user manual (CCD threshold, persistent manifold) | — | Not read (GitHub viewer page only; raw PDF not fetched) |

## Destruction and networking

| Source | Used for | Verdict |
|---|---|---|
| NVIDIA Blast docs: [introduction](https://nvidia-omniverse.github.io/PhysX/blast/docs/api/introduction.html), [ExtStress](https://nvidia-omniverse.github.io/PhysX/blast/docs/api/extensions/ext_stress.html) | Pre-fractured chunks, bonds, health, island detection; stress solver with tension, compression, shear limits and a per-frame iteration budget | Opened |
| Dennis Gustafsson, [*Cracking destruction*](https://blog.voxagon.se/2014/05/13/cracking-destruction.html) (Smash Hit, 2014) | Break where hit above an impulse threshold; plane slicing; three solves per step | Opened |
| Dennis Gustafsson, [*Teardown multiplayer*](https://blog.voxagon.se/2026/03/13/teardown-multiplayer.html) (2026) | Deterministic fixed-point destruction plus state sync; destruction as commands; about 1 Mbit per client | Opened |
| Teardown single-player voxel physics (collision, mass, structure) | — | Not found (no such post on blog.voxagon.se) |
| Red Faction: Guerrilla structural stress, GDC 2010 | — | Not searched |
| Frostbite / Battlefield destruction talks | — | Not searched (EA SEED index opened, nothing on destruction) |
| Glenn Fiedler, [*Fix Your Timestep!*](https://gafferongames.com/post/fix_your_timestep/) | Accumulator; clamp steps per frame and slow down | Opened |
| Glenn Fiedler, [*State Synchronization*](https://gafferongames.com/post/state_synchronization/), [*Deterministic Lockstep*](https://gafferongames.com/post/deterministic_lockstep/) | State sync needs no perfect determinism; lockstep needs bit-exact floats | Opened |
