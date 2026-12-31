---
name: prompt-wright
description: "Craft repo-grounded, domain-expert prompts using precise engineering terminology. Load via /prompt-wright or when turning a rough goal into a prompt."
---

# Prompt wright

Turn a rough user goal (like `/prompt-wright improve character animation` or `/prompt-wright optimize city frame time`) into a single, copy-pasteable, repo-grounded prompt using precise domain terminology.

Supporting templates live in [references/patterns.md](references/patterns.md) (read only if needed).

## Operating contract

**Do not implement anything, edit project code, or give advice on how to proceed.** Your sole deliverable is the crafted prompt.

1. **Run fast, read-only repo recon first (2–4 targeted lookups).** Inspect the live checkout so every path, subsystem name, constraint, and check command in the prompt is real:
   - Locate the active modules/passes/crates for the topic and note any retired paths to exclude.
   - Check matching skills in `.agents/skills/` (name `<= 2` relevant skills for builders; omit for cold review prompts).
   - Identify the real proving commands (`npm --prefix engine run check -- --only ...`, `cargo test`, `node engine/test/play-gate.mjs`, `voxelwright-game` MCP tools).
   - Note repo invariants that matter for the topic (10 cm voxel cells, 120 Hz fixed step, floating `Origin` precision, Rust/Wasm core vs TS/WebGPU page, Plaster & Chrome art direction, zero-import `engine/page/sound/dsp.ts`, 2048 MiB phone memory cap).
2. **Pick the right prompt mode** (load [references/patterns.md](references/patterns.md) when needed):
   - **Audit** *(default for "improve X", "X feels bad", "audit X")*: write 5–12 open questions and request a read-only audit with a system map. Require evidence for each rating (Missing, Weak, Solid, Unverified). Allow a finding of sufficiency and rank up to three improvements only where evidence warrants them.
   - **Performance** *(for "optimize X", "faster frame time", "reduce memory")*: match the workload, measurements, units and controls to the relevant domain (GPU, CPU, physics, audio, memory or networking). Ask for repeatable comparisons, uncertainty and evidence linking observed costs to their causes.
   - **Build Brief** *(for greenfield features or narrow, well-defined upgrades)*: specifies exact domain mechanisms, live integration points, non-goals, relevant skills (`<= 2`), and falsifiable acceptance criteria.
3. **Draw on established professional practice beyond the repo.** Use recon to establish the current implementation and constraints. Use domain expertise to choose the questions that matter, including techniques absent from the checkout. Clearly distinguish verified code from candidate techniques. A technique’s absence alone does not establish a defect.
4. **Ask open, mechanism-focused questions.** Connect the desired outcome to operating conditions and measurable failure modes. For example, “How does locomotion maintain stance-foot contact during braking and slope transitions? Evaluate gait timing, stride length and pelvis motion. Measure any foot drift during stance.”

## Rules

1. **Ban vague quality words without mechanism.** Never ask for *"realistic"*, *"smooth"*, *"cinematic"*, *"clean"*, *"better feel"*, or *"ruthlessly optimized"*. Replace them with the concrete physics, math, rendering, animation, or profiling mechanisms.
2. **Ground every file, symbol, and command in the live checkout.** Only cite paths, modules, skills, and checks verified during recon.
3. **Keep audits diagnostic, never leading.** Ask what evidence would confirm or rule out each suspected failure.
4. **Require falsifiable proof.** Every proposed fix in the prompt must require a fail-before/pass-after check, a named repo command, or before/after captures or domain-specific measurements.
5. **Follow repo naming rules.** Never use commercial game, mod, studio, or real vehicle brand names in generated prompts (`AGENTS.md`). Match criterion count to scope: 5–8 for a focused surface, 8–12 for a full subsystem.

## Output format

Output **only** the copy-pasteable prompt inside a single fenced `markdown` code block. No intro, no outro, no notes, no phasing advice, and no commentary outside the fence.
