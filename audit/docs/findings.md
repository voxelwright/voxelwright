# Documentation and rules at 04a9952e

The tree contains 2,937 tracked paths. Root AGENTS.md and the .agents/skills tree account for 124 excluded paths. The inventory identifies 574 documentation, rule, fixture and related machine-consumed paths totaling 5,557,298 Git blob bytes. The other 2,239 paths can be listed with the command below. Byte totals measure complete files at the pinned revision. A mixed-purpose program contributes its whole size, even if one function emits instructions.

| Baseline subset | Paths | Blob bytes |
|---|---:|---:|
| All Markdown within scope | 156 | 1,456,560 |
| Component and root READMEs | 33 | 195,201 |
| Published guide pages | 31 | 689,583 |
| Claude skill discovery symlinks | 49 | 1,687 |
| Plugin guide.txt files served to models | 11 | 21,155 |
| Tracked Cursor instruction files | 0 | 0 |

Subsets overlap. For example, every guide page here is also Markdown. Each symlink contributes the length of its stored target spelling. None of the excluded skill bodies is counted through a link.

## Reading the tables

* **inventory.tsv** has one path per row with exact baseline bytes, primary audience and count of reviewed claims. A nonzero count on a guide page or component README identifies mixed content. Keep the complete file when a reader or runtime still consumes it. The count is not a measure of removable prose.
* **claims.tsv** has 473 classified occurrences across 36 paths. Read the claim in the indicated lines of the pinned file. The anchor is a tracked implementation, test, specification or authority. The last column identifies what to inspect or how a check could be built.

| Claim class | Occurrences | Example |
|---|---:|---|
| Restates code | 54 | The plugin loader defines the grammar for names and the length limit for guide text. Check the declarations in engine/plugins.mjs. |
| Mechanically enforceable | 258 | The blind judge's table must preserve row order and bound both scores. A validator could compare it with the input board. |
| Judgment | 161 | Whether either picture actually depicts the thing the heading names requires inspecting the pictures. |

These are occurrences, so repeated rules in different sources remain visible. A proposed test target does not establish that a gate already exists or passes. A rule can have both observable and subjective parts. For example, DESIGN.md asks for a working specimen per family and for a review beside its siblings. The first can be checked against a specimen list; the second needs a person or visual reviewer to operate the control at normal size.

## Findings that affect an instruction audit

* The Workshop produces a real builder brief in engine/workshop/route.mjs, including branch, scope, checks and merge authority. engine/scan.mjs, the Studio bug-capture and extension playbooks, and the paused Elder's host/src/run.ts also tell engineering agents how to work. Changing those words changes future tasks.
* The Markdown under home/scripts/props and home/scripts/villagers supplies benchmark and asset-generation prompts. The archived round7-arm-code.md is itself a prompt fixture. The .code.txt neighbors are saved model responses exercised by home/scripts/check-villager-gen.mjs. The runtime also builds prompts from TypeScript contracts in host/src/villager-physics.ts and host/src/villager-invent.ts. Wording that resembles a contributor rule can be required input to one of these consumers.
* The engine serves its base world guide from engine/serve.mjs and appends plugin guide.txt text selected by the loader. Those eleven files describe capabilities and limits to rule authors and models. The executable modules under engine/rules implement gameplay. Cloudflare redirect JSON and the site's _headers file also have machine consumers.
* Two disagreements deserve a policy decision before consolidating prose. CONTRIBUTING.md line 7 calls custom release notes optional. Root AGENTS.md line 94 requires a section for four components, while deploy/release.mjs supports a fallback. engine/test/judge.md line 6 and root AGENTS.md line 157 point at a worktree dispatch log. The hook at .claude/hooks/dispatch-log.mjs line 83 defaults to a shared home-directory log, as guide/building.md describes.
* Published guides, legal notices, exhibits, historical experiment records and API schemas have readers independent of agent context. In particular, guide/building.md contains both human onboarding and instructions addressed directly to agents. In the kit, HILL.md contains the review procedure, SPEC.md the product contract, and BUILDING.md explicitly addresses people and agents. Their file sizes cannot be used as the size of an agent's prompt.

## Reproduce and inspect

Run from the repository root with Python 3 and Git. No package installation or application build is needed.

```sh
python3 audit/docs/audit.py
python3 audit/docs/audit.py --unlisted
git show 04a9952e:engine/workshop/route.mjs | nl -ba | sed -n '50,79p'
```

The default command regenerates inventory bytes in memory from git ls-tree, cross-checks every included size with git cat-file, compares the result with the committed table, resolves every evidence anchor at the baseline, and validates the bounds of every claim location. Use --write to refresh the inventory after editing the reviewed data.

Selection began with the full Git tree, including hidden files, modes, names without extensions, every Markdown and text file, conventional Cursor paths and .mdc files. Directory structure, guide bindings, file contents and consumers distinguished active prompts, archived specimens, generated public pages, runnable rules and ordinary code. The generator contains the inclusion patterns. Its --unlisted option exposes the residual set for a second reader.

The semantic pass focused on directions to repository builders and their evaluators, including mixed passages in public documentation. Ordinary CLI examples, API field tables, numeric product constants, end-user instructions and historical logs generally remain inventory entries. The index does not enumerate each constraint inside runtime schemas and benchmark prompts, or each implementation comment and test assertion across the repository. File and line checks are reproducible. Audience and claim classification are editorial decisions from a single time-boxed pass. No behavioral gates were executed for this inventory.
