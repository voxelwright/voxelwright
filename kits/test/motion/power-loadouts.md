# Offline power loadouts (#2983)

From the repository root with a matching `engine/page/core.wasm` and the course character packs, run

```sh
node --test kits/test/motion/power-loadouts.test.ts
```

At 30, 60 and 120 Hz the runner jogs toward glass 190 cells away. Hold F to charge a jump, swap halfway through the charge to a setup where F strikes, then release. The course checks one full launch, a 59–61 cell rise, two more swaps in midair and one landing. The glass stays intact and the strike reports no action until a fresh press and release chips the front face. A separate run loses focus while charging both moves with the selector open.

## Driving the controls

Import `createPowerLoadouts` from `../../characters/power-loadouts.ts`. Pass an array of named setups, the occupied starting index and a callback that cancels all running actions. Each entry has a name and bindings such as `{ name: 'Both', bindings: { KeyF: 'strike', KeyG: 'jump' } }`. Leave a position empty with `null`. The model snapshots this arrangement. Read `slots[active]` for the current setup. History starts empty.

- Feed `swap(down, nowMs)` both edges and every held frame on a separate, caller-chosen control. Use each input event’s timestamp for an edge, on the same monotonic clock as the held samples. Sample the swap before previewing the current selection. Release before 180 ms swaps to the previous setup immediately. A longer hold opens the selector. Call `select(index)` to preview, or `select(null)` to clear. Release to commit.
- For a non-hold route call `open()`, `select(index)`, then `confirm()`. Either route accepts `cancel()`. Cancelling, choosing the current setup or choosing nothing preserves history.
- Pass both edges of each physical power control to `key(code, down)`, even if currently unbound. Its return value identifies the owner of that press through release. Repeats carry the same owner. Feed `held(action)` to each existing move every simulation frame across swaps. Process edges in order and sample the move between opposite edges, even in the same frame. Looking only at the final level loses short taps and can merge a release and a new charge. Two controls holding the same action keep it down until both are released.
- Call `blur()` before clearing device state. Its callback must cancel the jump and interrupt the strike, since a normal release could fire either. On return, call `resume(codesStillDown, swapStillDown)` with the current device levels. Held controls stay inert through release. Give cancelled moves a neutral sample to rearm.

This CPU course covers local routing only. Device bindings, selector UI, storage, weapon and camera interaction, a continuous sprint and breach, and shared play still need integration and testing.
