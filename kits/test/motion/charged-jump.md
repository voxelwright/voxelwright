# Charged jump course (#2970)

From the repo root with a matching `engine/page/core.wasm` in place, run

```sh
node --test kits/test/motion/charged-jump.test.ts
for rate in 30 60 120; do node kits/test/motion/charged-jump.ts "$rate"; done
```

The runner holds forward and releases after one second of approach. Compare ordinary Space at that instant with holds of 0.1, 0.4 and 0.8 seconds. The cancellation run interrupts a full hold 0.2 seconds before release. The steel ceiling starts 23 cells above the floor.

Launch is mean vertical speed over the first step. Apex is foot rise from release. Hit is the first downward solver impact against the world. Landing uses the controller's land event. Times mark the end of the reporting step. Recovery measures forward travel in the last half-second of the four seconds after release.

Import `createChargedJump` from `../../characters/charged-jump.ts` for a local synchronous course. Pass raw button state and simulation seconds to `step(held, dt, advance)`. Only the jump button supplied to `advance` goes to the controller. Call `cancel()` before clearing input. Taps through 120 ms use the ordinary jump on release. Longer holds raise the motor target up to 60 cells at 800 ms. Live input, shared play, destruction and landing damage remain outside this prototype.

The regression suite also cancels just after takeoff, then taps again while the suspension can still report ground. Only one request should reach the controller and the apex must stay within the ordinary tap range.

Each release must reach a physics step before the motor is restored. Above 120 Hz a frame can skip physics and lose the extra height. Before live integration, handle those frames and decide how a charged release competes with an automatic vault.
