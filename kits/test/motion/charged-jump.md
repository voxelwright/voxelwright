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

The last group runs the person against physics as the page's worker runs it: one step out at a time, answered up to 150 ms late, with bodies made and removed as the person asks (`workerPad`). It covers a respawn, a knockdown, a tumble, a car entry, `out`, the jetpack, death and being put elsewhere straight after release, stairs under a ceiling, a whole stopped launch in one answer, a stall the page walks through, and Space at any moment of the way up.

Import `createChargedJump` from `../../characters/charged-jump.ts` for a local synchronous course. The charge needs a button of its own. Pass that button's raw state and simulation seconds to `step(held, dt, advance)`. In `advance()`, run one course frame with the ordinary keys unchanged, Space included. `step` returns the target height only on the frame a launch is accepted. Taps through 120 ms use the ordinary jump on release. Longer holds raise the target up to 60 cells at 800 ms. Call `cancel()` before clearing input. It discards a held charge, waits for button up if the button is down, and leaves a launch already accepted alone.

The action only measures the hold. The release calls `Me.requestGroundJump` with a height for that one frame and never becomes a Space press. Traversal decides first: an automatic vault that starts on or before the release frame discards the charge. So does an ordinary Space press on the release frame, which jumps as usual. The person also refuses while in the air, down or getting up, out, dead, on a tilted footing, in a car entry, swimming, flying, without a known place and in shared play. From a seat or an emote it gets up and jumps, as Space does.

`person.ts` owns an accepted jump. Suspension still reaches the floor for a few solver steps, so until it lets go the motor keeps the requested height, a vault cannot take the body and a Space press is spent. That ends when the suspension leaves the floor, the body rises at less than half its launch speed, or after a quarter second of movement (a very low jump run up stairs does neither). It also ends once an answer is a tenth of a second late: the page walks the body by then, and it jumps and lands by the page's own rules. A knockdown, a tumble, a car entry, `out`, the jetpack, death, `standAt` or the loss of the body ends it at once, height included. `Me.can` never changes.

A body knocked down after release but before the solver's next step still makes a jump of ordinary height, because the core has already latched it. Ordinary Space does the same. Answers later than about 50 ms can cost any jump, ordinary or charged, a few cells of height, because the page takes the body over and puts it back.

Live input, shared play, destruction and landing damage remain outside this prototype.
