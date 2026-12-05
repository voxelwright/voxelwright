# Cases from this repository

Each case is told from its issue or PR, read on 2026-12-01. For each: what was seen, how the cause was found,
what the cause was, what now guards it, and the lesson. The rule numbers point to `reference.md`.

## 1. Slow motion lost in San Francisco (#317 → #321 → #331)

- **Seen.** Not in play: a review of the tennis code (#317) found by probe that the ball froze along z below
  15 cells/s at the court's z ≈ 664,000. #321 asked whether the cause was tennis's alone. Body positions were
  `[f32; 3]` world cells everywhere, and a Node probe
  repeated the step's addition with `Math.fround` for 120 steps of 1/120 s at the SF arrival cell: along z
  (664,022) speeds of 2 and 3 cells/s moved **0** cells in a second, and 4 to 10 cells/s all moved 7.5. Near the
  origin they moved what they should.
- **Cause.** One rule for every body, car and piece of debris: positions far from the origin in `f32`.
- **Guard.** Bodies count from a floating `Origin` within `NEAR = 512` cells of what is awake (#331); `cargo test`
  runs with the origin free; #350 tracks steps still depending on the origin.
- **Lesson.** A symptom in one feature can be a rule shared by everything (rule 8). A small probe that copies the
  arithmetic showed it before anyone saw it in play (rule 2). The fix also left a list of what it did not reach
  (page–worker positions, fire, ballistics): a root-cause fix still names its edges.

## 2. Every car stuck in first gear (#215, PR #216)

- **Seen.** Every vehicle stayed in first gear; drifting, tyre smoke, burnouts and road audio were gone too.
- **Where.** The fix names commit `cc4d07a7`, a large ragdoll PR (#201) that also edited `told.ts`.
- **Cause.** `LIVE` records carry `feet` and `touches` as `u32`; the edit read them through the `Float32Array`
  view, so 4 wheels decoded as about `5.6e-45`, and `grounded = onWheels >= 2` was always false.
- **Guard.** `engine/test/client-security.mjs` asserts the integer decoding and "fails with `5.605e-45` /
  `4.204e-45` before the fix"; `living.mjs` asserts the gearbox shifts past first.
- **Lesson.** One wrong view over shared bytes broke six features at once: many symptoms, one cause (rule 8).
  A number like `5.6e-45` is the fingerprint of an integer read as a float; learn such fingerprints (rule 2). A
  regression with a known-good past is a bisect away (rule 5). The new check was shown to fail on the old code
  (rule 10).

## 3. Roofs flicker past the BLOG sign at night (#320)

- **Seen.** The owner filmed it on an iPhone: two rooftops switched between two looks every frame.
- **Cause.** `far.ts` drew a far face when it was nearer than what the march met. The march's rays move with TAA's
  sub-pixel jitter each frame and the far faces do not, so on a roof level with the cells' roof the depth test went
  one way, then the other.
- **Guard.** A face is drawn only when nearer by more than its own depth step across one pixel (`fwidth`).
  `test/sf-look.mjs --only steady` films the first view at night on a phone with TAA on: the old code flickered
  751 px, the fix 198 px, against a limit of 395.
- **Lesson.** A fault that changes every frame is a comparison sitting on a tie, with something jittering one
  side (rule 7). The check measures the fault in the output and was run on both versions, with the limit between
  them (rule 10). The owner saw it first: the AGENTS.md rule exists because of cases like this.

## 4. Phone driving stuck at full resolution and 19 to 30 fps (#155)

- **Seen.** In an iPhone trace, dynamic resolution stayed at `scale = 1.0` while `frameMs` was 35 to 46 ms.
- **Cause.** `cpuMs` included `getCurrentTexture()` and `queue.submit()`, where iOS waits on the swapchain. The
  GPU's backpressure counted as CPU time, so `steerScale()` judged the frame CPU-bound and refused to lower the
  scale.
- **Lesson.** Know what a measurement contains before you reason from it (rule 4). The trace carried the numbers
  that showed it; the metric's name hid it. The fix (#158) split `workCpuMs` from `presentWaitMs` and records both
  in the keyframe.

## 5. 540 ms frames after a blast on an iPhone (#347, PR #348)

- **Seen.** Feedback `s-mx4ia4v7-lhnl4`: about 1.8 fps after a building blast.
- **Cause.** Two owners of one state. `feedGrid(fire)` found the smoke grid empty and recentred it on a fire
  22.9 m away; in the same frame `draw()` found it non-empty and recentred it back on the eye, emptying it again.
  Every frame repeated about 60,160 solidity samples. Separately, per-cell `world_kind` calls thrashed the phone's
  8-sector cache.
- **Guard.** `engine/test/smoke-grid.mjs` replays "the exact `puffs.ts` iPhone ping-pong geometry".
- **Lesson.** A steady-state oscillation between two writers looks like "slow", not like a bug; log who writes a
  shared value and when (rule 2). The check rebuilds the reported geometry, not a nicer one (rule 10).

## 6. The ROG Ally lost the WebGPU device in QA runs (PR #284)

- **Seen.** `qa-sweep` lost the device (`GPUBuffer.mapAsync`) in 2 of 3 runs.
- **Found by** the machine's own records: all 8 Chromium SIGTRAP coredumps in 24 h had the same 6-frame stack.
  Chromium's GPU process crashes on purpose when its shader cache write fails; the write failed because `/tmp`, a
  tmpfs with a user quota, was full of parallel QA builds.
- **Cause.** The harness, not the game.
- **Proof.** A controlled A/B on the Ally with the quota filled: before 1 of 1 lost, after 0 of 2; then
  `sf-device-loss` lost 0 of 30 boots.
- **Lesson.** Before you debug the game, rule out the test rig (rule 6). Device loss has many causes; read the
  `lost` reason and the GPU process's crash, not only the page. A controlled A/B that switches only the suspected
  cause is a proof; a run that happened to pass is not (rule 3).

## 7. Mac lost the device as San Francisco opened (PR #281)

- **Seen.** About 1 boot in 10 on a busy Mac; Metal failed a frame as "Insufficient Memory" although little was
  held.
- **Fix.** Timestamp queries on ReSTIR's passes were the trigger; those passes are no longer timed.
- **What the PR says honestly:** "Why Metal fails that frame is still unknown; this removes the trigger."
- **Lesson.** Removing a trigger is a legitimate fix when the cause is out of reach, but say so (rule 8). An
  unknown cause stays open, because something else can pull the same trigger.

## 8. The iPhone tab dies in ordinary play (#255, PRs #296, #300)

- **Seen.** The tab was killed and reloaded mid-play. The report sent after the reload described the new session,
  not the crash. The only memory test, `stress-memory.mjs`, passed on main.
- **Found by** first making the failure observable across the kill (the crash box, #296), then writing tests that
  reproduce the real path instead of a scripted one (#300): a plain drive soak and a seeded chaos soak both failed
  on main (peak renderer RSS 2162 MB and 2581 to 2656 MB against the 2048 MB WebContent limit), where the old test
  had passed at 1705 MB.
- **Lesson.** A test that passes while the owner's phone dies is the wrong reproduction (rule 1). When the
  process dies, record before the death (rule 2). The crash-box test kills the renderer with CDP `Page.crash`, and
  waits for the event it needs instead of a fixed sleep, which "flaked once" (rule 7).

## 9. Twenty-two frame-loop faults found by reading (#330, PR #341)

- **Seen.** Nothing in particular; two reviewers and a judge read the frame loop and worker messaging.
- **Found.** Among others: replies of different kinds that `main.ts` could not tell apart, so a cannon shot
  looked like a physics step; watchdogs on wall-clock time with no `visibilitychange` handling, so waking a phone
  killed every vehicle; a `frame()` without `try`, so one exception froze drawing for good; a worker that failed
  the same column re-hired in a tight loop.
- **Lesson.** Many "random" faults were message-protocol and lifecycle faults: two messages of different meaning
  with the same shape, and recovery paths that hid the fault (rule 9). Reading the protocol with a question in
  mind found them faster than playing would have.
