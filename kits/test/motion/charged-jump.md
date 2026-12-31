# Charged jump course (#2970)

From the repo root with a matching `engine/page/core.wasm` in place, run

```sh
node --test kits/test/motion/charged-jump.test.ts
for rate in 30 60 120; do node kits/test/motion/charged-jump.ts "$rate"; done
```

The runner holds forward and releases after one second of approach. Compare ordinary Space at that instant with holds of 0.1, 0.4 and 0.8 seconds. The cancellation run interrupts a full hold 0.2 seconds before release. The steel ceiling starts 23 cells above the floor.

Launch is mean vertical speed over the release frame. Apex is foot rise from release. Hit is the first downward solver impact against the world. Landing uses the controller's land event. Times mark the end of the reporting frame. Recovery measures forward travel in the last half-second of the four seconds after release.

The tests also shift release by −2 through +2 frames at 144, 165 and 240 Hz, keeping the full hold at least 800 ms. Each rate samples frames with and without a solver step. A full jump must rise 59–61 cells and land once in every case.

The rail runs put a six-cell brick rail 60 cells ahead at 60 Hz. They cover a release before the automatic vault can start, on each of the last frames before it and on the frame it takes.

Import `createChargedJump` from `../../characters/charged-jump.ts` for a local synchronous course. The charge needs a button of its own. Pass that button's raw state and simulation seconds to `step(held, dt, advance)`. In `advance()`, run one course frame with the ordinary keys unchanged, Space included, and return `core.bodies_last_steps()`. `step` returns the target height only on the frame a launch is accepted. Taps through 120 ms use the ordinary jump on release. Longer holds raise the motor target up to 60 cells at 800 ms.

The release calls `Me.requestGroundJump` for that one frame and never becomes a Space press. Traversal decides first: an automatic vault that starts on or before the release frame discards the charge. So does an ordinary Space press on the release frame, which jumps as usual. Otherwise the launch starts at once. Suspension still reaches the floor for a few solver steps after that. Until it lets go or the body stops rising, a vault cannot take the body and a Space press cannot add a second impulse.

The walker remembers one jump until its next solver step. The action restores the caller's motor after each frame and reapplies the charged height until that step runs. Call `cancel()` before clearing input. It discards a held charge but leaves an already sent launch and its takeoff guard intact. A frame without a solver step cannot rearm the jump while the suspension still reaches the floor.

Live input, shared play, destruction and landing damage remain outside this prototype. The request does nothing in shared play. A live binding must first prove that the charged height survives delayed and empty steps of the physics worker.
