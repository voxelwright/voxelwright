# Offline powered strike (#2969)

From the repo root with a matching `engine/page/core.wasm` and the course character packs, run

```sh
node kits/test/motion/powered-strike.ts chain 60
node kits/test/motion/powered-strike.ts
node --test kits/test/motion/powered-strike.test.ts games/voxels-world/test/powered-strike.test.ts
```

The CLI prints one JSON record per run. Omit the rate for 30, 60 and 120 Hz. Omit both arguments for all seven cases.

Import `poweredStrike` from `../../combat/powered-strike.ts` for one offline runner. After each movement step pass simulation seconds, button level and grounded feet with the solver's forward speed. Pass null for a jump, a blow, a climb or any other known loss of footing, or cancel explicitly. Set `aloft` for a plain loss of footing: it cancels too, except for a moment in a sustained run. The first solid cell within 8 cells straight ahead at chest height receives one non-igniting Wasm blast. Hold for 0.5 s or run into the face at 55 cells/s for full power.

Contact is checked on release and through 160 ms inclusive. When a step crosses the deadline, the final ray starts at the position interpolated between the last two foot positions at 160 ms. It uses the current facing and forward speed. The caller gets the result at the end of that step. For example, a wall that comes into reach at 145 ms gets a hit at both 30 and 60 Hz. A wall that comes into reach at 161 ms gets a miss. The tests cover straight approaches to static walls, with no continuous sweep through turns.

The course records simulation seconds, cells and cells/s. Each wall starts full. `removed` counts empty wall cells at the end and `deepest` measures penetration from the front. From 8 cells before the face until the back of the runner clears it, check minimum forward speed, airborne frames and maximum lateral or vertical deviation. A blocked run keeps sampling until the end.

With fast Wasm `9d0b7e0af233`, tap dents three of four glass layers (23 cells). Charge opens the wall for a 37 cells/s jog. Sprint clears it at about 70 cells/s. Steel loses six cells and stops the runner. Miss and cancel leave the wall untouched. Chain repeats the sprint through two panes and stops at a 24 × 24 cell steel column. A narrow post can trigger automatic steering around it.

Glass is the demonstrated light material. In a separate sprint trial with the current radius of 5 cells, the blast punched a hole through all four layers of plaster at 30, 60 and 120 Hz. The runner stopped short in every run. An earlier radius-12 plaster experiment removed 1,418 cells at 60 Hz but lifted the runner and failed passage.

The blast physically pushes the runner. The course plays ordinary locomotion without a synchronized punch, camera effect or recoil animation. The release window is provisional.

## Sustained run course (2969-sustained-01)

One strike held past Ready at 55 cells/s or faster becomes a sustained run. `sustained()` says so after each step. It lasts until release or a cancel, even if a wall takes speed. `carried()` stays true over a step down, where `sustained()` is false. The caller gives the core `SUSTAINED_MASS` (3000 kg, provisional) through `living_smash` while it is true and 0 otherwise. Pass `smashed`, how many things the runner itself went through in the step just taken. If there were any during the sustained run, release returns `through` and fires no blast. Without that count, or when somebody else broke the wall, release strikes as ever.

The solo SF tool behind `?poweredStrike=1` sends the same strength with each mover step while the run is sustained. The count comes back with that step's answer from a core that exports `living_smashed`. The course falls back to the solver's own record of what gave way.

```sh
node kits/test/motion/sustained-run.ts plaster-glass 60 off
node kits/test/motion/sustained-run.ts plaster-glass 60 on back
node --test kits/test/motion/sustained-run.test.ts
```

The order is `plaster-glass`, `glass-plaster`, `plaster-wood` or `wood-plaster`. Plaster is 2 cells deep, glass and wood 3, all 72 wide and 32 high, 70 cells apart, with a 24 × 24 steel column 70 cells further. `off` and `on` get the same keys and the same single press from 0.8 s to 5.5 s. `early` is one short press let go at the first wall. Add `steer` to turn 30 degrees behind the second wall, `back` to walk home through both holes, or `log` for every frame. With a core that lacks the rule `on` refuses to run, and its tests are skipped as `core without living_smash`.

`verdict` lists every reason a run is not one sustained passage. Its limits are in `LIMITS`. The slowest allowed forward speed is a jog, 37 cells/s, measured from 8 cells before the first face until the back of the body clears the second wall.

Baseline with core release `491c2b4e20be`, at 30, 60 and 120 Hz. With the switch off the front of the body stops at the first face within 0.05 cells, for plaster, glass and wood alike, and no wall loses a cell. One early release on this thin plaster removes 122 to 128 cells. The hole does not pass the body, but the controller takes its edge for a ledge and climbs over the wall (`wallClimb`), then stops at the second one.

A step down does not end it. Up to 0.15 s without footing in one stretch keeps the hold, if the floor is no more than 4 cells below the feet and the body is not going up. No strength is given meanwhile. Each stretch has its own time, so a flight of steps can be run down. A bounce goes up and ends it. Letting go in the air strikes nothing, then or on landing. In the course a 3-cell step takes the footing for 0.10 to 0.12 s and 4 cells for 0.17 s or more, which ends it. Two or three cells up behind a wall keep the feet on the floor. A wall met before the footing is back stands.

An answer that covers several steps says only how they ended, so all of its time counts as air. Two answers of 0.1 s that both end in the air end the run.

## Local SF playtest

For local solo play, open `/sf/?poweredStrike=1` when serving `engine/dist-sf`, or `/?poweredStrike=1` when serving the world assembled with `--dev`. Public builds, shared worlds, other realms and ordinary URLs keep the existing roster. The flag adds **Powered Strike** after Drill (index 15).

1. On foot, **hold Tab** until the wheel opens. Keep holding it while you turn to **More** and choose **Strike**. The equipped tool reads **Powered Strike**. With Experimental off, press **E** then **1**. With Experimental on, press **E** twice to pass **Experimental**, then **2**. Release Tab after the number. In either case, **Q** once from **Arsenal** goes straight to **More**. If you remapped the controls, use your Tool wheel (Tab), Interact (E) and Equip wand (Q) bindings. A quick tap of Tab toggles the holster.
2. If the pointer is free, click the world once to capture it. Face the glass squarely within 8 cells (0.8 m). The ray starts 11 cells above the feet and follows the body. From a standstill, tap the left mouse button for a small strike (radius 1), or hold it for at least 0.5 seconds of simulation time and release for full power (radius 5). Contact still kicks up debris and can push you back. The strike itself costs no health and makes no fireball. Other explosions and collisions can still hurt you.
3. For a shoulder strike, sprint with **Shift + W** and release as you approach the pane. At full speed try releasing about 1.5 m from the face. Stay on foot through contact. Compare against a column, then try releasing too early or switching tools mid-hold.
4. On a pad, open the wheel with LB, change pages with the D-pad and hold and release RT or RB. On touch, choose the tool and hold and release Use or Shoot. Escape, blur, losing footing (but for a step down in a sustained run), opening the wheel or changing tools cancels. Start each attempt with a fresh press.

In the local storefront check, an automated keyboard and mouse tap and a scripted hold each registered one hit on glass. Physical devices and passage through the storefront remain unverified.

The SF adapter samples the current body's mover reply after movement. While a gesture is active it requests ticks even when all bodies sleep. Sleeping walkers omit `LIVE`, so only previously confirmed support for the same body carries over, with zero running speed. A tap between replies still reaches the next simulation step. Each contact tags its own non-igniting strike on the page. The tag stays with that impact even when the world worker replies late. The mover receives the same blast as before. The tool leaves locomotion and appearance alone.

### Check the strike readout

Hold the strike while facing open space. The notice strip shows **Charging** with a percentage and fill. The first down sample starts at zero. Only completed simulation steps advance it. At 0.5 seconds it shows **Ready · Release** until you let go. Once it has become a sustained run it shows **Strike · Running**, until the run ends.

Release and watch for **Strike · Released** while the swing can still connect. **Strike · Missed** appears for 0.9 seconds only after the whole swing finds no contact. Try again close to glass. An immediate **Strike · Contact** can replace Released in the same frame. Contact confirms the ray met a surface, regardless of how many cells changed.

For a desktop or touch capture, inspect `#notices [data-panel="powered-strike"]` and its `--vx-banner-fill` while holding. Switch tools during a hold and again during a miss. The strip should disappear and stay gone on return until a fresh press.
