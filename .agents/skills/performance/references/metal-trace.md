# Metal System Trace of Chrome's GPU process (#957)

Version 1, 2026-12-08. Grounded on: Xcode command-line tools `xctrace` 27.2 (27B52), macOS 27.2.1, Google Chrome
158.0.8127.108 (the gate's `channel: 'chrome'`), an M1 Pro. Everything below was run on that machine; nothing was taken
from Apple's documentation without a run behind it. Refresh when `xctrace` or Chrome changes major version, or when a
probe here disagrees with a new trace.

**No host for this now.** The owner's MacBook was retired as a development host on December 14, 2026, and the other
development hosts run Linux. The recipe stays for a future macOS host; do not dispatch it to the MacBook.

## What it is for

On a tile-based GPU (Apple's) a pass's vertex (tiling) stage, its fragment stage and other passes' work overlap, so
WebGPU timestamps are spans, not costs (126 ms of spans in a 33 ms frame), and frame time from outside moves a
millisecond between identical runs. A Metal System Trace records, for each Metal encoder, when the GPU ran its work on
each channel (Vertex, Fragment, Compute). That is the only per-pass, per-stage clock we have on a Mac.

## How to run it

```
node engine/test/metal-trace.mjs --seconds 8 --name base --dist ~/.cache/voxelwright/stutter/sf-fast \
  --profile desktop --prefs med --seed 1 --seconds 25 --query "scale=0.5" [--off nodraw:overlay-tbdr --off-toggle 500] \
  [--split overlay-tbdr] [--timeline]
node engine/test/metal-trace.mjs --read <file.trace> [--pid N] [--split pass[:Channel]] [--timeline]
node engine/test/metal-trace.mjs --self-check
```

The first `--seconds` is the recording's; switches it does not know go to `play-gate.mjs` (the second `--seconds` is
the chase's). One run at a time: it refuses if a gate's Chrome is already open. A trace is about 100 MB for 6 s, its
export 40 MB; they go to `~/.cache/voxelwright/metal-trace/` unless `--out` says otherwise. Delete what you do not cite.

What it does, so it can be done by hand:

1. The gate is launched with `--chrome-arg=--enable-dawn-features=use_user_defined_labels_in_backend`. Without that Dawn
   toggle, encoders are unnamed. With it, a render pass labelled `far` is the encoder
   `Dawn_RenderPassEncoder_far`; compute passes Dawn runs in one Metal encoder are joined with ` & `
   (`lights-cluster-cull & sky-aerial & march-beam & march-vis`). Encoders that are not Dawn passes (`Render Command 3`,
   `Blit Command 0`) are Chrome's compositor and Dawn's own copies.
2. The GPU process is the `--type=gpu-process` child of the browser started with `--remote-debugging-pipe` and a
   `playwright_chromiumdev_profile` folder. Never attach by name: the owner's own Chrome has a GPU process too.
3. `xcrun xctrace record --template 'Metal System Trace' --attach <pid> --time-limit 8s --no-prompt --output x.trace`.
   Attaching worked headless with no prompt, no signing change and no privacy dialog; `--all-processes` was not needed.
   The table still holds other processes' GPU work (WindowServer, other apps): the reader keeps the GPU process's own.
4. `xcrun xctrace export --input x.trace --toc` lists the tables; the one read is
   `--xpath '/trace-toc/run[@number="1"]/data/table[@schema="metal-gpu-intervals"]'`: one row per encoder per channel,
   with start, duration, channel, depth (nesting when intervals overlap), label, process and encoder id. Values are
   written once with `id=` and after that as `ref=`, nested ones included; the parser resolves both.

## What the numbers mean on a tile-based GPU

- **A channel interval is wall time, not work.** It runs from when the GPU started that encoder's work on the channel
  to when it finished, and the shader cores are shared: `far`'s vertex interval read 8.5 to 10.5 ms a frame while it
  ran beside the shade pass's fragment work and the march's compute, and leaving `far` out saves 1.4 to 2.4 ms. Only
  `alone` (time no other interval of the process overlapped) and work on the critical path turn into frame time.
- **A frame** is from one start of an anchor pass the page draws once a frame (`march-vis-depth`'s Vertex interval) to
  the next. The trace's own "frame" numbers are not ours. `busy any` is the union of every interval of the process in
  that frame; the rest is idle (the GPU waiting for the next submit).
- **Clocks are pinned.** During a Metal System Trace the GPU's performance state was `Maximum` (`induced`) for the
  whole recording (table `gpu-performance-state-intervals`). Times are lower than a player's; compare traces with
  each other, not with the gate's frame times.
- **Compare within one trace.** Two runs drive different stretches of the chase: separate runs moved the shade pass
  by 1.6 ms and `far`'s vertex interval by 3.4 ms with nothing changed in them. `--off-toggle 500` with `--split`
  puts both kinds of frame in the same stretch of road; use that for any experiment.

## What it found (2026-12-08, main `568f8672`, Medium, scale pinned 0.5, 640 by 360 drawn)

Typical frame (base, 331 frames): 23.1 ms; busy vertex 14.2, fragment 11.4, compute 6.8, any 19.9; idle 3.2. In
order: the march's compute (beam, vis, sky, lights: about 4 ms) with `far`'s vertex work beside it; the shade pass
(`march.ts`'s pass with no label) fragment 7 to 8 ms, also beside `far`'s vertex work; `far`'s fragment 1.0 to 1.4;
then `overlay-tbdr`'s vertex stage and then its fragment stage, in series, nothing else beside them; the glass and
surface passes, froxel fog, TAA (0.7), output passes and Chrome's compositor (about 2 ms together); idle.

`overlay-tbdr` (pieces, cars, people), toggled every 500 ms in one trace:

| | drawn | `nodraw:` | drawn | `frag:` (1-pixel scissor) |
|---|---|---|---|---|
| frame (mean) | 26.36 | 20.68 | 21.02 | 20.26 |
| its vertex interval | 4.04 | 0.06 | 2.03 | 2.05 |
| its fragment interval | 1.52 | 0 | 1.42 | 0.02 |
| shade fragment / `far` vertex | 8.27 / 8.50 | 8.20 / 8.60 | 7.36 / 8.65 | 7.41 / 8.66 |

So the pass's cost is its own: a vertex stage of 2 to 4 ms (it varies with the cars in view) run with nothing to
overlap it, then 1.4 to 1.5 ms of fragments. With every primitive scissored to one pixel the vertex interval did not
move, so it is the vertex shader and primitive work, not binning into many tiles and not fragments. No partial render
or parameter-buffer event appeared: the driver table (`metal-driver-event-intervals`) held only memory wiring.

## What it cannot see

- **No counters by default.** `metal-gpu-counter-intervals` and `gpu-counter-value` were empty with this template;
  `xctrace` exposes no option to pick a counter set (`--show-recording-options` lists none for Metal). So there are no
  limiter counters (ALU, texture, tiler, parameter buffer bytes), and vertex shading cannot be split from primitive
  setup or memory fetch.
- **No per-draw time.** Intervals are per encoder; which draws inside `overlay-tbdr` cost most needs the shader
  profiler or an encoder split by label.
- **Not what a player has.** Pinned clocks, and the recording's own overhead. Smoothness claims still cite
  `play-gate.mjs` without it.
- **Why a pass waits.** `overlay-tbdr`'s vertex stage starts only after the previous pass's fragment work ends, while
  `far`'s vertex work runs beside the shade pass. The trace shows the wait, not its cause (a resource its vertex
  stage reads that an earlier pass writes, or a barrier Dawn inserts); that is an inference to test, not a finding.
  Tested on 2026-12-08: the wait went with the crumbs. Their sparks are an indirect draw whose count crumbs-compute
  writes from this frame's depth, and an unlabelled compute pass (by inference Dawn's check of the indirect draw's
  numbers) ran between crumbs-compute and the pass. With the crumbs and what follows them in a pass of their own
  (`main/overlay-pass.ts`, `engine.off` `crumbsInline` to undo it), toggled every 500 ms in one trace: the pass's
  vertex stage started 1.76 ms earlier, beside `far`'s fragments; its fragments ended 1.0 ms earlier; the frame went
  26.71 → 25.99 ms (odd/even halves within 0.16). Rule: a pass whose vertex work is heavy holds no indirect draw.

## Probes that priced the pieces' vertex work (2026-12-08)

- Drawing half of each piece's solid faces (a throwaway probe, paired): frame 24.79 → 23.60 ms, the pass's vertex
  interval 3.61 → 2.83. So all their solid faces cost about 2.4 ms of frame: about 0.4 ms per 100,000.
- Leaving out face groups that wholly face away from the eye (exact: the hardware's own back-face test, by group
  cone and box; branch `feature/957-face-cones`): only 9 to 15 in 100 solid faces went in the chase, no frame change
  past the spread. The 55 coarse cars (cell 1) are drawn square and their stairs lean every way in a group; the
  ridden car's 197,944-face cabin lost 14 in 100. Not kept.
