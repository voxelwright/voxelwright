# Feel: response, forgiveness and juice

Part of `game-design`. Sources in [../sources.md](../sources.md). Car feel is `vehicle-dynamics`; the controls over
the picture are `game-hud`; the site's motion, press feedback and hit-stop numbers are `site-craft`; how a thing
sounds is `game-sound`. This file is about feel as a design judgment, and about what our architecture does to it.

## Swink's six layers, mapped

Swink (2007): "the first, last, and most common thing a player will experience when playing your game is its feel."
His six components, and where each lives here:

| Layer | Swink | Ours |
|---|---|---|
| Input | "How the player can express their intent to the system." | `engine/page/keys.ts`, `input.ts`, touch driving in `drive-touch.ts` (`game-hud`) |
| Response | "How the system processes, modifies, and responds to player input in real time." | `person.ts` (`ON_FOOT`, `AS_IT_IS`), `living.rs` motors (`vehicle-dynamics`) |
| Context | "How constraints give spatial meaning to motion." | San Francisco's streets, kerbs, hills and doors, at 10 cm |
| Polish | "the harmony of animation, sounds, and effects with input-driven motion" | debris, billows, grass, ragdolls, the sound engine |
| Metaphor | "lends emotional meaning to motion and provides familiarity" | a real city, real materials |
| Rules | "arbitrary variables that give additional challenge and higher-level meaning" | rules (`engine/rules`), stunts, delivery |

Two of his points matter most for us:

- "Constraints define sensation": objects packed tight make motion clumsy; spread too far, "tuning unimportant". He
  tunes controls in a primitive "garden" first to find the standard spatial unit (a jump's height, a road's width).
  Our units are given by the city, not designed: a person runs 4.5 m/s and jumps 0.74 m by default (`AS_IT_IS.jump` = 7.4 cells) (`person.ts`
  header and `AS_IT_IS`), and streets are as wide as San Francisco made them. A rule that changes `pace` or `jump`
  (`world.person`) changes how the whole city feels. Test such a rule on a real block, not on open ground.
- Even an on/off button gives rich response through time, combinations and states. Prefer depth in how a verb
  responds over more buttons; a phone has few.

Metaphor cuts both ways. Takizawa (BotW, secondary report): "have the art intuitively suggest possible physics and
chemistry gameplay based on the player's own experiences in the real world". Smith quotes the
intuitive expectation "Of course paper should burn.", and says Deus Ex's fake phones "served to immediately remind
the player that the office space was 'fake.'" A real city
promises that real things work. Every visible thing that does nothing breaks that promise a little; every material
that behaves as it looks keeps it (the material table does this for burning, weight and strength).

## Latency budgets, converted

Mick West (2008) filmed controller and screen at 60 fps. His findings:

- 60 fps games measured 3/60 to 4/60 s; "If they are running at 60fps, then they should not be above 4/60ths."
- 30 fps games should match Genji's 6/60 s "and certainly not slip below 8/60ths".
- "1/5th of a second (200ms) is too long to wait for a gun to fire, and introduces annoying sluggishness when moving
  around or steering a car."
- "If the system is capable of 7, then all moves should start in 7." Inconsistent lag between actions is a fault.

In our units (the physics step is 1/120 s; the engine aims at 60 fps on an iPhone, `cell-engine` skill; a frame's
`dt` is capped at 0.1 s by `stepFrameClock` in `engine/page/steer.ts`):

| West | ms | Frames at 60 fps | Frames at 30 fps | Physics steps (1/120 s) |
|---|---|---|---|---|
| 3/60 s, the ideal | 50 | 3 | 1.5 | 6 |
| 4/60 s, the ceiling at 60 fps | 67 | 4 | 2 | 8 |
| 6/60 s, the 30 fps target | 100 | 6 | 3 | 12 |
| 8/60 s, the 30 fps ceiling | 133 | 8 | 4 | 16 |
| 12/60 s, "too long" | 200 | 12 | 6 | 24 |

West's figures are end to end, controller to screen; our frame is one stage of that path, so treat them as a
ceiling for all of it, not a budget for our part alone.

## Where our latency comes from

Add the stages along the path from a press to the first thing that changes on screen:

| Path | Stages | What it costs |
|---|---|---|
| A page-local verb (walking, a page's own tools, stunts) | input → next frame | about one frame |
| Moving one's own body in a shared world | the page's own core (`person.ts`) | about one frame; the world learns of it later through `here` |
| A shared ask (blast, ignite, ball, edit) | page → world (`link.ts`) → core → echo to every page | the network both ways (a ping to a phone by relay was 127 to 429 ms, `cell-engine`), and the world does asks "one after another. A big blast takes up to a second" (`serve.mjs` guide) |
| An `act` on a rule's offer | page → world → the rule's thread (one call, up to `CALL_MOST` = 1000 ms) → wants → `obey` → stream → page | the network both ways plus the rule's call |
| Anything a rule does on time | waits for `tick`, every 500 ms (`world.mjs`) | up to 500 ms more, before the network |

So: what a player presses must show on the page at once, and the world's or the rule's answer follows. Today:

- `blast` in `games/voxels-world/places/sf/main.ts` bursts debris (`debris.burst`) without waiting for the world's echo, which
  `strike` waits for in a shared world: the right shape.
- A tapped `world.offer` sends `far.act`, and `engine/page/hands.ts` adds no sound or state of its own; only a held
  one gets `on`. The rule's answer is the first feedback. Meier's warning applies: "There's nothing more
  paranoia-inducing than having made a decision and the game just kind of goes on."
- The engine owns what must be fast for rules: `world.drive` holds a rider's word "and a rider's word lasts one"
  (`things.mjs` header), the world steers courses, and `crossed` carries `when` to the hundredth of a second, so a
  race is placed by time, not by which event a rule heard first.

When a design needs a fast answer from a rule, the answer is to give the engine a new fast primitive the rule
configures (as `world.drive` and `world.line` do), not a faster tick.

## Forgiveness

Thorson on Celeste: ten mechanics, all "centered around widening timing or positioning windows, so that everything
is fudged a tiny bit in the player's favor … it wants you to succeed." The shipped constants (`Player.cs`):

| Constant | Value | What it forgives | In our steps (1/120 s) |
|---|---|---|---|
| `JumpGraceTime` | 0.1 s | a jump pressed just after leaving a ledge (coyote time) | 12 |
| `VarJumpTime` | 0.2 s | how long holding jump still adds height | 24 |
| `CeilingVarJumpGrace` | 0.05 s | grazing a ceiling early in a jump | 6 |
| `WallSpeedRetentionTime` | 0.06 s | speed kept after touching a wall | about 7 |
| `UpwardCornerCorrection`, `DashCornerCorrection` | 4 px | a head or dash clipping a corner | distance; see below |

Times convert; Celeste's pixel distances do not, because its pixel is not our cell. Thorson gives two as fractions
of a tile: the wall jump checks "2 pixels from a wall" (a quarter of a tile) and the super wall jump 5 pixels, "more
than half a tile". If we add such a window, size it against our own body and step, and write why beside it.

What we have:

- On foot, the page keeps no jump buffer or late-jump window of its own: `person.ts` sends a jump once with the next
  step (`jump = false` after `o.send`). Whether the core accepts it in the air is `living.rs`'s.
- `things.mjs` unwedges a living thing asked to go that made under `NO_WAY` = 5 cells of progress in
  `WEDGED` = 1500 ms, setting it back where it last went faster than `FREELY` = 25 cells/s: "what a racing game does,
  and fair to the one driving". A window with numbers and a reason.
- Cleave slows the world to a twentieth while the point is out (`SLOW = 0.05` in `cleave.ts`): forgiveness for aim by
  time, not space.
- On phones over a relay, network delay eats windows. A window tuned on loopback is narrower on a phone.

Dohta (BotW, secondary report) calls game physics "liar physics": "you don't want the sort of physics you find in a
textbook, but a kind that fits the needs of the game", done "to increase [control] and responsiveness". Forgiveness
is that lie, told openly and with a number.

## Juice

Gabler et al.: juice is "constant and bountiful user feedback … A juicy game feels alive and responds to everything
you do – tons of cascading action and response for minimal user input."

Juicy Breakout (Jonasson and Purho) is the worked example. In `Settings.as` every effect is a switch, and the
effects come in an order: colours, tweening (`EFFECT_TWEENIN_DURATION` = 0.7 s), stretch and squeeze, sounds,
particles (a ball trail 30 long), screen shake (`EFFECT_SCREEN_SHAKE_POWER` = 0.5), freeze, personality. The freeze
is a slider from 0 to 320 ms with fades of 0 to 160 ms, and the effect switches start off: the demo begins plain and
is made juicy one layer at a time. These are the ranges the demo exposes, not recommended values. The shake is a
spring (`Shaker.as`: `_drag = 0.1`, `_elasticity = 0.1`) pulling the camera back to rest, not random jitter.

Nijman (notes by Mary Rose Cook): "If the shoot button is the only way the player can really interact with the
world, you'd better make pressing it as significant as possible", and "you should give the player a reason not to
press it" (in his demo, firing locks the facing).

For us:

- Juice scales with consequence. A Big charge is not a Hammer. A blast that drops a building earns more than one
  that chips a wall; the material table and support already know which happened.
- Keep it switchable. `?grass=0`, `?avbd=0`, `?billows=0`, `?ragdolls=0` and `?fire=0` are the pattern
  (`guide/gameplay.md`). Each effect is a GPU cost on a phone.
- Juice is not information. Smith: Trespasser failed from "overly complex simulations without the requisite control
  and feedback"; Thief answered with the light gem. Where a system decides something the player must act on (who saw
  them, what will fall, what burns), show it plainly as well.
- A reason not to press: blasts cost nothing today, so the reason has to come from a rule (a score, a quota, a
  cost). Without one, the most significant button is also the cheapest.
- Hit-stop, shake caps and reduced motion have numbers in `site-craft` for the site; in the world, any freeze must
  not stop the world for others in a shared world: freeze the page's camera and effects, never the shared clock
  (`world.clock` in `engine/rules/bodies.mjs` is a rule's, and spares a list of at most `SPARED_MOST` = 64 people).
