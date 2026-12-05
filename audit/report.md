# What the release task earned in agent context

The 697-byte root won the registered selection rule. All three instruction sets had a median of 10/10. The full and domain sets each produced three complete solutions. One minimal-root solution missed two rendering entry points. Three runs per bundle on one release task can distinguish this failure and settle the registered decision. They give little precision about rare failures, other domains or the effect of any individual file. [Dated registration](https://github.com/voxelwright/voxelwright/issues/695) · [Protocol](protocol.md)

## Blinded scorecard

| Context | Run 1 | Run 2 | Run 3 | Median | Root bytes | Project skills advertised at startup |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A · Full baseline | 10 | 10 | 10 | 10 | 14,845 | 49 |
| B · Domain only | 10 | 10 | 10 | 10 | 697 | 3 |
| C · Minimal root | 10 | 10 | 9 | 10 | 697 | 0 |

Each builder fixed the same actual defect in deploy release tagging and added tests in a fresh worktree. The untouched implementation passed 2/8 probe groups. Every candidate passed 8/8. The groups exercised command-line dates and tags, parsing, year bounds and leap days, string prefixes, UTC date objects, release discovery and the original suite. A separate judge ran the anonymous artifacts, including all 113 candidate tests, and awarded up to two additional points for shared validation across public boundaries and regression coverage. C3 accepted `v1900.02.29.1` in both the title and changelog renderers. It earned the test point and lost the shared-validation point. [Per-run scores and anonymous sample IDs](scores.json) · [Automated probes](probe.mjs)

The pre-registered threshold was a two-point median gain to adopt the larger set. B gained zero over C, and A gained zero over C. With C already at the maximum median, the experiment had a ceiling. There was no observed score penalty from the extra text. Its possible benefit on direct rendering amounts to one observation. The zero-instruction condition was never run, so this experiment does not establish the marginal value of the root itself. Median cumulative input tokens across model calls were 346,128, 412,114 and 372,489 respectively. Those counts include repeated and cached context as the threads progressed. They do not measure startup tokens or establish a cost advantage.

## Isolation and exposure

The task, model, worktree policy, eight probe groups, two judge criteria and prune threshold were registered before dispatch. The executable fixtures were written after dispatch, before inspecting candidate diffs. The nine scored threads used Codex gpt-6.2-sol at medium effort. The separate judge used Codex gpt-6.2-astra at high effort and saw shuffled, anonymous diffs and runnable modules with their tests. The evaluation harness kept the map, scores, builder notes, worktree names and Git metadata outside the judge packet. The judge's tool activity inspected the sample files and executed Node and local Git checks. Preliminary dispatches stopped by the owner contributed no data. [Reconstruct the starting trees](conditions.py) · [Blind patches](blind-patches.zip)

A contained the baseline project. B kept the two deploy documents and the three subjects returned by the original path router, including their references. C removed all project Markdown except its root, plus the skill aliases and model guide text defined in the protocol. Git confirms identical non-treatment files. Each treatment still had normal code, workflows, configuration and 77 common personal or installed skill descriptions in its startup catalogue. A source search can expose filenames or a workflow line under any treatment. The brief required all nine builders to read the root, so root opening frequency was set by design.

| Runs | Explicit project instruction reads beyond the root |
| --- | --- |
| A1 | None |
| A2, A3 | Documentation maintenance |
| B1, B2 | Developer experience and its facts reference |
| B3 | Developer experience and its errors-and-APIs reference. Its search also targeted the facts reference |
| C1, C2, C3 | None. Each queried the absent deploy guide |

The startup messages contained the expected root text and exactly 49, 3 and 0 repository skill descriptions. Only two of the original 49 skill entry points were explicitly read. The other 47 include both lobby transport and SF sky, despite the baseline router choosing both for release work. Searches also returned excerpts of the deploy README and guide. Of 290 baseline document paths in the exposure matrix, 283 had neither a directed content read nor an observed excerpt or targeted search. A file listing is distinct from reading text. Output truncation and filesystem accesses internal to a tool cannot be reconstructed from a model transcript. No scored transcript showed history inspection, other worktrees, online lookup, prior runs or access to the rubric. Raw transcripts stay local. The run records include their SHA-256 digests. [Every path by run](reads.tsv) · [Sanitized exposure records](exposure.json) · [Transcript verifier](exposure.py)

## Inventory and pruning

The baseline inventory has 698 distinct paths and 7,111,138 Git blob bytes, including every one of the 278 Markdown files, all skill aliases, executable skill resources, model guide text, and mixed-audience documentation or configuration. There were no tracked Cursor rules. The inventory records whole-file sizes even when only part of a program supplies instructions. Historical fixtures, legal material, human publications and runtime contracts have identifiable consumers. [Per-file sizes and audience](inventory.tsv)

| Classified surface | Coverage |
| --- | --- |
| Root | 46 source ranges with dispositions, including automation and retained authority |
| Engineering documents and rules outside skills/root | 473 claim occurrences across 36 files. 54 restate code, 258 are mechanically enforceable and 161 need judgment |
| Skills and their resources | 123 files, 17,160 lines and 13,878 spans. 2,384 restatements, 885 enforceable spans, 1,746 judgments, 7,337 reference spans and 1,526 structural spans |

The skill ledger verifies contiguous coverage of the baseline source. Its method column distinguishes individually reviewed claims from inferred, inherited and provisional classifications. Some spans contain compound assertions. Mixed-audience files are inventoried in full, with the claims review focused on engineering agents and evaluators. Product prompts and published API examples were not recast as contributor rules. Proposed checks in the ledgers remain proposals until a test exercises the behavior. [Root dispositions](root.tsv) · [Document claims](docs/claims.tsv) · [Skill spans](skills/ledger.tsv) · [Classification limits](skills/findings.md)

The committed root matches C byte for byte, down 95.3%. The 49 discoverable skill entries and their 49 aliases were removed. The release path now routes to zero extra references. Unrelated domains retain an explicit reference lookup. Their history, sources, trade-offs and probes can still be read without adding a catalogue to every session. The 49 primary pages fell from 894,010 to 197,067 bytes. Skill-area Markdown fell from 1,526,981 to 821,188 bytes including supporting material. All Markdown outside this audit fell from 2,998,386 to 2,269,218 bytes. The evidence files are additional repository storage. The experiment supplies no individual retention score for the surviving on-demand material.

## Rules now exercised by code

| Prior instruction or observed defect | Executable check |
| --- | --- |
| Pick the checks for the affected component | The verification command uses the Git merge base, index, worktree and untracked files. Eight Git-fixture tests cover routing, both sides of renames and failure propagation. [Verifier](../scripts/verify.mjs) |
| Track contributor branches and commits by issue | A PR check validates the feature branch and each introduced non-merge subject. Dependabot has its own branch convention. [Checker](../scripts/pr-conventions.mjs) |
| Active-component PRs need usable release notes | CI uses the publisher’s parser on the PR merge diff and rechecks description edits. [Workflow](../.github/workflows/release-notes.yml) |
| Keep the production Easter-egg overlay enabled | The canonical deploy workflow checks its configured tag before shipping. Existing tests cover the shipper’s default media inclusion. [Workflow](../.github/workflows/deploy.yml) |
| Keep kit parts represented in the catalogue | A gate checks all 69 specimen pages and family listings. Removing a page or a family entry fails. The 58-row duplicate recipe list was removed. [Specimen check](../engine/kit/tools/specimen-index.py) |
| A blind judge must return the expected ordered rows, score range and void shape | The grader validates a saved reply, derives the comparison from the private side key and rejects malformed returns. Fourteen CLI regressions exercise the contract. [Grader](../engine/test/board-grade.mjs) |
| One candidate let invalid tags reach title and changelog rendering | The release suite directly exercises both renderers, including an invalid previous tag. [Release tests](../deploy/release.test.mjs) |
| Every candidate changed the identity of a local Git tag by trimming trailing whitespace | A retrospective probe gave Git a tag ending in a nonbreaking space. All nine chose sequence 100. The production fix preserves the tag spelling, and the real-repository regression now requires sequence 1. This probe earned no points in the registered score. [Offline regression](../deploy/release-offline.test.mjs) |

Owner decisions about real data, accounts, spending and public exposure remain explicit. Operational targets such as routing a cross-team request within an hour have no reliable event source in the repository. The audit records those dispositions. CI can test a renderer or reject malformed scores. A judgment of how a material looks still requires looking at it. [Authority](../SECURITY.md) · [Remaining dispositions](root.tsv)

## Reproduction

Run the following at the repository root with Git, Node and Python 3. The frozen baseline remains available in Git history. The patch replay rebuilds each candidate, runs its own tests, restores identical baseline tests for the eight probes, checks the recorded scores and reapplies the selection rule.

```sh
python3 audit/docs/audit.py
python3 audit/skills/read.py --verify
python3 audit/conditions.py
python3 audit/replay.py
node --test engine/test/board-grade.test.mjs scripts/verify.test.mjs scripts/pr-conventions.test.mjs
python3 engine/kit/tools/specimen-index.py
npm --prefix deploy test
```
