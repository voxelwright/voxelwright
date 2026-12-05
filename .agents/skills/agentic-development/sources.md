# Agentic development sources: what was opened

Read 2026-12-01 for #363. **Opened** means the text was fetched and each quote matched against it (by a Gemini 4
Neon research delegate, then spot-checked by an independent fact check before merge). **Snippet** means only a
search summary. Quote only what is Opened. Vendor docs are live pages and may change.

| Source | Used for | Verdict |
|---|---|---|
| Erik S. and Barry Zhang, [*Building effective agents*](https://www.anthropic.com/research/building-effective-agents), Anthropic, 2024-12-19 | Workflows vs agents; "simplest solution possible"; ground truth from the environment each step; ACI effort equal to HCI; "Poka-yoke your tools"; absolute paths fixed a tool error | Opened |
| Boris Cherny, [*Claude Code: Best practices for agentic coding*](https://www.anthropic.com/research/claude-code-best-practices), Anthropic, 2025-04-18 | Explore, plan, code; tests first; one Claude writes, another verifies; `/clear` | Opened |
| [*Best practices for Claude Code*](https://code.claude.com/docs/en/best-practices), Claude Code docs (successor page) | "Claude stops when the work looks done"; reviewer "will always find *something*"; "Only write down what Claude can't find by reading the repo"; same-task subagent vs fresh reviewer; "turn it into a hook or a deny rule" | Opened |
| Hadfield, Zhang, Lien, Scholz, Fox, Ford, [*How we built our multi-agent research system*](https://www.anthropic.com/research/multi-agent-research-system), Anthropic, 2025-06-13 | Brief needs objective, output format, tools and sources, boundaries; vague briefs duplicated work; ~4× and ~15× tokens; 50 subagents for simple queries; effort scaling; ~20 queries; 30% to 80%; one LLM judge with rubric; end-state evaluation; outputs to files against the "game of telephone"; 40% faster after tool-description rewrite | Opened |
| Rajasekaran, Dixon, Ryan, Hadfield, [*Effective context engineering for AI agents*](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents), Anthropic, 2025-09-29 | Context rot; attention budget; smallest high-signal set; right altitude (not brittle logic, not vague); bloated tool sets; just-in-time retrieval; compaction; note-taking; subagents return 1,000 to 2,000 tokens | Opened |
| Zhang, Lazuka, Murag, [*Equipping agents for the real world with Agent Skills*](https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills), Anthropic, 2025-10-16 | Name and description pre-loaded; body read when relevant; progressive disclosure; "Pay special attention to the name and description" | Opened |
| [*Extend Claude with skills*](https://code.claude.com/docs/en/skills), Claude Code docs | `SKILL.md` under 500 lines; first 5,000 tokens per skill after compaction, 25,000 combined; listing budget 1% of context; 1,536 characters per entry | Opened |
| Yang, Jimenez, Wettig, Lieret, Yao, Narasimhan, Press, [*SWE-agent*](https://arxiv.org/abs/2405.15793), NeurIPS 2024 | Four ACI principles; 64% relative over shell-only; linter guardrail (−3.0 without); empty-output message; 50-result search cap; 100-line viewer; "succeed quickly and fail slowly"; 57.2% recovery after one failed edit | Opened (v3 PDF) |
| Google, Antigravity docs: [Rules](https://antigravity.google/docs/rules), [Skills](https://antigravity.google/docs/skills), [Artifacts](https://antigravity.google/docs/artifacts), [Artifact review](https://antigravity.google/docs/artifact-review), [CLI best practices](https://antigravity.google/docs/cli/best-practices) | Rules discovered and cumulative; activation modes; 24 KB per rule file, 20,000-token rules budget; skills by name and description; "a local verification mechanism"; explore, plan, execute | Opened |
| Google, [*Provide context with GEMINI.md files*](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/gemini-md.md), Gemini CLI docs | Hierarchical context files; just-in-time context files; `context.fileName` can include `AGENTS.md` | Opened |
| Huang, Chen, Mishra, Zheng, Yu, Song, Zhou, [*Large Language Models Cannot Self-Correct Reasoning Yet*](https://arxiv.org/abs/2310.01798), ICLR 2024 | Intrinsic self-correction lowers accuracy; gains came from oracle labels; 74.7% keep first answer; debate below self-consistency (83.0% vs 88.2%); code executor as verifier | Opened |
| Sharma et al., [*Towards Understanding Sycophancy in Language Models*](https://arxiv.org/abs/2310.13548), ICLR 2024 | Feedback biased by stated authorship; suggested wrong answer cuts accuracy up to 27%; Claude 1.3 wrongly admits mistakes on 98% | Opened |

## Our own evidence

| Source | Used for |
|---|---|
| Issue #304 comments, 2026-12-01 (batch 1 test, load-by-area test, sweep round 1, handoff) | Reviewers with material found less; facts steered; skills don't self-load; sweep counts; adversarial-review rounds; known flakes |
| `AGENTS.md` at `f6c6b401` | Pace, Quality, Agents and models, Delivery |
| `.claude/hooks/dispatch-log.mjs`, `.agents/dispatch-log.jsonl` in nine worktrees on knz-omarchy | Per-checkout log; `effortOf` misses `thought_level` |
| `scripts/skills.mjs`, every `.agents/skills/*/reference.md` frontmatter, PyYAML `safe_load` | Six descriptions cut at ` #`; four more rejected for an unquoted `: ` |
