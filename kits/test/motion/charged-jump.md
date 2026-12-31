# Charged jump course (#2970)

From the repo root with a matching `engine/page/core.wasm` in place, run

```sh
node --test kits/test/motion/charged-jump.test.ts
for rate in 30 60 120; do node kits/test/motion/charged-jump.ts "$rate"; done
```

The runner holds forward and releases after one second of approach. Compare ordinary Space at that instant with holds of 0.1, 0.4 and 0.8 seconds. The cancellation run interrupts a full hold 0.2 seconds before release. The steel ceiling starts 23 cells above the floor.

Launch is mean vertical speed over the release frame. Apex is foot rise from release. Hit is the first downward solver impact against the world. Landing uses the controller's land event. Times mark the end of the reporting frame. Recovery measures forward travel in the last half-second of the four seconds after release.

The tests also shift release by −2 through +2 frames at 144, 165 and 240 Hz, keeping the full hold at least 800 ms. Each rate samples frames with and without a solver step. A full jump must rise 59–61 cells and land once in every case.

Import `createChargedJump` from `../../characters/charged-jump.ts` for a local synchronous course. Pass raw button state and simulation seconds to `step(held, dt, advance)`. In `advance(jump)`, pass only the supplied jump button to the controller, run one course frame and return `core.bodies_last_steps()`. Taps through 120 ms use the ordinary jump on release. Longer holds raise the motor target up to 60 cells at 800 ms.

The walker remembers one press until its next solver step. The action restores the caller's motor after each frame and reapplies the charged height until that step runs. Call `cancel()` before clearing input. It discards a held charge but leaves an already sent press and its takeoff guard intact. A frame without a solver step cannot rearm the jump while the suspension still reaches the floor.

Live input, shared play, destruction and landing damage remain outside this prototype. Before live integration, decide how a charged release competes with an automatic vault.
