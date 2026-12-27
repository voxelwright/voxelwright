# Prompt Patterns & Rewrites

Reference templates for `prompt-wright`. Adapt every bracketed placeholder using real files, invariants, and checks verified during read-only recon. Never copy commercial game, studio, or real vehicle brand names into generated prompts.

## Example rewrites (shape, not a fixed vocabulary)

| Rough phrase | Mechanism-level framing |
| --- | --- |
| "Make foliage realistic" | How does canopy lighting change with view angle and backlighting? Evaluate leaf normals, light transmission and shadow coverage against visible silhouette and shading continuity. |
| "Improve car collisions" | How do impact speed and contact offset affect rebound and rotation? Trace contact detection and impulse transfer, and quantify any penetration or energy gain. |
| "Ruthless optimizations" | Which operations account for the observed cost under representative load? What variation remains across repeated runs with the same workload? |

---

## Audit

Use as default for *"improve X"*, *"X feels bad"*, *"audit X"*, *"upgrade X"*.

Use professional practice to select relevant mechanisms beyond those found during recon. Label candidate techniques separately from verified implementation details. Write a distinct question for each of the 5–12 areas in the generated prompt.

```markdown
Perform a read-only audit of <subsystem> against <observable outcome under specific conditions>. Trace <responsibilities> through <verified active paths> under <relevant repo constraints>.

Investigate the following <N> areas.

**<Area>** How does <subsystem> maintain <outcome> under <operating conditions>? Evaluate <relevant mechanisms and interactions>. What observations or measurements would reveal <specific failure mode>, and what does the available evidence show?

### Required output
1. **System map** — Identify active files, responsibilities and data flow.
2. **Audit table** — Use `Area | Status (Missing / Weak / Solid / Unverified) | Evidence | Interpretation`. Cite evidence in every row, including relevant file and line references, tests or observations. For Unverified, identify what was inspected and what evidence is missing. Separate demonstrated causes from hypotheses. Judge an existing implementation Solid when it meets the objective, even if it uses a different technique.
3. **Highest-leverage improvements** — Rank up to three by <user priority>. Tie each to an evidenced gap and specify a falsifiable check using <verified command or capture method>. If the implementation is sufficient, say so. If evidence is inconclusive, preserve that uncertainty. Either outcome can warrant zero recommendations.
```

---

## Performance

Choose only the measurements relevant to the user’s goal. Use established methods to identify useful probes and distinguish available instrumentation from candidate methods.

| Domain | Example measurements and controls |
| --- | --- |
| GPU | Pass duration and overdraw at fixed resolution, camera path and scene complexity |
| CPU | Sampled call stacks, thread wait time and tail latency under matched input and concurrency |
| Physics | Time per fixed step, contact count and missed step budgets for identical initial states and inputs |
| Audio | Callback duration relative to the buffer deadline and underrun count at fixed sample rate, buffer size and voice count |
| Memory | Peak and retained bytes, allocation rate and growth across repeated load/unload cycles |
| Networking | Round-trip latency, jitter, loss and bytes per peer at controlled peer counts, traffic rates and link conditions |

```markdown
Perform a read-only performance audit of <subsystem> under <representative workload>. Assess <user-visible objective> using <domain-specific metrics and units> and <verified tools or checks>.

- How do <relevant operations> contribute to <observed cost>? Connect measurements to <verified code paths> and identify evidence that could distinguish competing explanations.
- How comparable are the runs? Report <workload controls>, sample size, run-to-run variation and any measurement limitations. Use <verified budget or baseline> where available.
- What conclusions do the measurements support? Report measured values separately from estimates. Mark unsupported attribution Unverified and explain what evidence is missing.

Report up to three improvements justified by the evidence, with the metric, comparison method and correctness check for each. If the workload meets its objective, say so. Do not invent targets or require a minimum number of findings.
```

---

## Build Brief

Use for greenfield features, explicit replacements, or narrow well-defined upgrades.

```markdown
Implement <concrete feature/upgrade> in <active subsystem>. Use <up to two relevant verified skills, if applicable>.

### Technical Specification
- **Core mechanisms:**
  - <3–6 bullets using exact domain terminology describing behavior, math/rendering/physics contract, and edge cases>
- **Integration points:** <verified files/symbols to wire into>
- **Off-limits / Non-goals:** <explicit files, shared helpers, or adjacent features NOT to touch>

### Constraints
- <Verified repo invariants: units, determinism, art direction, memory/perf budget, zero-import modules>
- Keep tuning constants grouped and named.

### Verification
1. Add an automated regression check that fails before the change and passes after.
2. Run `<exact repo check commands>` and report exact pass/fail counts.
3. <For visual changes, compare full-size frames. For motion or performance, compare the relevant domain metrics under matched workloads using verified tools.>
```
