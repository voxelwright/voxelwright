# Offline powered strike (#2969)

From the repo root with a matching `engine/page/core.wasm` and the course character packs, run

```sh
node kits/test/motion/powered-strike.ts chain 60
node kits/test/motion/powered-strike.ts
node --test kits/test/motion/powered-strike.test.ts
```

The CLI prints one JSON record per run. Omit the rate for 30, 60 and 120 Hz. Omit both arguments for all seven cases.

Import `poweredStrike` from `../../combat/powered-strike.ts` for one offline runner. After each movement step pass simulation seconds, button level and grounded feet with the solver's forward speed. Pass null on loss of footing or cancel explicitly. The first solid cell within 8 cells straight ahead at chest height receives one non-igniting Wasm blast. Hold for 0.5 s or run into the face at 55 cells/s for full power.

Contact is checked on release and through 160 ms inclusive. When a step crosses the deadline, the final ray starts at the position interpolated between the last two foot positions at 160 ms. It uses the current facing and forward speed. The caller gets the result at the end of that step. For example, a wall that comes into reach at 145 ms gets a hit at both 30 and 60 Hz. A wall that comes into reach at 161 ms gets a miss. The tests cover straight approaches to static walls, with no continuous sweep through turns.

The course records simulation seconds, cells and cells/s. Each wall starts full. `removed` counts empty wall cells at the end and `deepest` measures penetration from the front. From 8 cells before the face until the back of the runner clears it, check minimum forward speed, airborne frames and maximum lateral or vertical deviation. A blocked run keeps sampling until the end.

With fast Wasm `9d0b7e0af233`, tap dents three of four glass layers (23 cells). Charge opens the wall for a 37 cells/s jog. Sprint clears it at about 70 cells/s. Steel loses six cells and stops the runner. Miss and cancel leave the wall untouched. Chain repeats the sprint through two panes and stops at a 24 × 24 cell steel column. A narrow post can trigger automatic steering around it.

Glass is the demonstrated light material. In a separate sprint trial with the current radius of 5 cells, the blast punched a hole through all four layers of plaster at 30, 60 and 120 Hz. The runner stopped short in every run. An earlier radius-12 plaster experiment removed 1,418 cells at 60 Hz but lifted the runner and failed passage.

The blast physically pushes the runner. The course plays ordinary locomotion without a synchronized punch, camera effect or recoil animation. The release window is provisional. Live inputs, shared authority, SF and visual checks remain open.
