---
name: agentic-development
description: "How Voxelwright runs coding agents: briefs, context budgets, review shapes, verification. Load before delegating or editing agent process."
---

# Agentic development

Discipline skill explaining *why* agent work fails and what keeps it reliable. Operational lead procedures (model routing, wave units, `heavy.mjs`, landing) live in `lead-orchestration`; check runners, errors, and doc gates live in `developer-experience`; fault reproduction lives in `debugging`.

Depth lives in `references/`:
- [references/facts.md](references/facts.md): how agents run here, `#304` measurements, dispatch logging, and observed traps.
- [references/reviews-and-evals.md](references/reviews-and-evals.md): review shapes, judges, anchoring/sycophancy, self-correction, and eval design.

## Ground truth

Our active models are **Gemini 4 Neon**, **Claude Opus 5.6**, and **GPT-6.3 Astra** (plus **Sonnet 5.6**, **Hydrogen**, and **Sol** for well-specified slices) working one shared repository mostly unattended. Treat every rule below as a falsifiable mechanism — break it when the mechanism does not apply and note why in the issue.

- **Skills do not self-load reliably (`#304`):** a fresh agent with every skill listed answered a vehicle-physics question without loading `vehicle-dynamics`. Name required skills explicitly in builder briefs (`<= 2` per slice).
- **Up-front material narrows reviewers (`#304`):** plain reviewers found more defects (`13–14`) than reviewers handed skills, checklists, or facts (`8–10`), while only reviewers with area facts sized the worst bug accurately. Use two plain cross-provider reviewers + one fact-equipped judge for broad sweeps.
- **Two different `npm run check` commands exist:** root (`npm run check -- --ci --webgl`) runs skills, docs, hygiene, and lints with no engine code; `npm --prefix engine run check` runs the engine suite. Always name the directory/command explicitly.
- **Skill hygiene is enforced in CI:** `node scripts/skills.mjs check` validates quoted YAML frontmatter, `.claude/skills` symlinks, and strict budgets (`AGENTS.md <= 10 KB`, `SKILL.md <= 350` lines, description `<= 180` chars, total descriptions `<= 6,500` chars).
- **Dispatch log:** `.claude/hooks/dispatch-log.mjs` logs Claude Code dispatches to `~/.village/dispatch-log.jsonl` (overridable via `VOXELWRIGHT_DISPATCH_LOG`). Codex and Antigravity harnesses do not run `.claude/hooks/`.

## Rules

### 1. A brief is the agent's whole world
A delegate sees nothing of the parent conversation. Every brief needs an objective, exact file ownership + off-limit files, output format, stop condition, and unambiguous proving command. Avoid both vague scope ("fix rendering") and brittle step-by-step micromanagement.

### 2. Give the code, not your conclusion
Models anchor to suggested hypotheses and soften criticism of work framed as the user's own. Never put a suspected cause, builder rationale, or "confirm these findings" list in a reviewer or verifier brief. Builders need area skills/facts; judges need facts to size severity; reviewers read code cold.

### 3. Context is a budget, and every `SKILL.md` spends it
Recall degrades as context grows, and compaction drops skill tails first. Keep `SKILL.md` crisp and well under the `350`-line CI cap (`scripts/skills.mjs check`), put deep reference tables in `references/`, and pass file paths in briefs rather than pasting whole files. Only write down facts an agent cannot read directly from the repo (measurements, traps, owner decisions).

### 4. A skill loads only if its description names the moment
Agents choose skills from `name` + `description` alone. Lead with what the skill covers and end with an explicit trigger (`Load before editing ...`), keep YAML descriptions double-quoted and `<= 180` chars. For rules that must never bend, enforce them with a check or hook rather than prose.

### 5. Completion is not verification
Models stop when work *looks* done and struggle to self-correct without external feedback. Every code change needs a named command and exact pass/fail count covering the edited package; every visual change needs full-size before/after frames beside the reference; docs/skill changes require `node scripts/skills.mjs check` and `node scripts/docs.mjs`.

### 6. A summary is a claim
Handoffs compress and sycophancy pushes reports toward "all done." Never relay counts without lists or "verified" without exact commands, SHAs, or `path:line` evidence. Spot-check claims against `git status`, `git diff`, and output frames.

### 7. Separate writing from checking; match review shape to risk
Never let the builder be its own reviewer. Choose the lightest shape that fits:
- Small, test-covered fix -> automated checks only.
- Non-trivial systems/rendering/math PR -> one cross-provider review (no automatic second loop unless blocking/ABI).
- Broad area sweep -> two plain cross-provider reviewers + a fact-equipped judge.
- Untestable high-risk change, shared format, or user-data handling -> adversarial reviewer + critic pass.

### 8. Tools and messages are interfaces for agents
Poka-yoke scripts and hooks: print a concise summary line, never succeed silently when state changed, and make every failure message say what failed and the exact next command. (Error-message conventions live in `developer-experience`.)

### 9. Scale process to the risk
Multi-agent loops multiply tokens and branch drift. Keep slices small (`<= 20–30 min`), avoid review loops on routine/docs work, and escalate immediately on tripwires (`lead-orchestration`). Full rigor always applies to privacy, credentials, public releases, and real personal data.

### 10. Evaluate early on small samples by end state
Judge skill, prompt, and workflow changes on a handful of real tasks by final state (did the check pass, did the defect vanish?) rather than scoring intermediate trajectories or trusting a single noisy run.

### 11. Record what you dispatched
Model routing improves only from data. Keep `~/.village/dispatch-log.jsonl` (outside ephemeral worktrees so `scripts/hygiene.sh` never deletes it) populated with model, reasoning/effort level, and outcome; when running outside Claude Code hooks, note routing lessons in the issue.

## Review rubric

Read the brief, skill, or hook cold first, then check:
- Objective, file ownership, off-limits, stop condition, and unambiguous proving commands present?
- Reviewer/verifier brief free of anchoring conclusions or builder rationale?
- Skill frontmatter quoted, trigger-first, `<= 180` chars, body `<= 350` lines with depth in `references/`?
- Every "done" claim backed by exact command, count, SHA, or `path:line` (and full-size frames if visible)?
- Review shape proportional to risk with writer and checker separate?
- Silent-success or unhelpful-error traps absent in any modified tool/hook?
- Zero contradictions across `AGENTS.md`, `release/lanes.json`, and skills?
