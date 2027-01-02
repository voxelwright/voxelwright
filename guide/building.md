---
title: How the project is built
description: How agents build Voxelwright, from the lead and its builders to the gate and the documentation check.
---

AI agents write most of this repository. One lead agent decides what to build, splits the work, starts a builder agent for each unit and merges the results. The owner sets direction and judges the results by looking and listening. The rules are in [AGENTS.md](https://github.com/voxelwright/voxelwright/blob/main/AGENTS.md). Where this page disagrees with it, AGENTS.md wins.

## Concepts

- **Lead.** The agent that routes work. It follows the playbook in `.agents/skills/lead-orchestration/SKILL.md`: take stock, split work by file, write a brief, land, look closely at the output.
- **Builder.** An agent given one unit of work, in its own git worktree and its own feature branch, with a stop condition and a time box.
- **Brief.** The builder's only context: repository, branch, current state with numbers, numbered tasks, the commands that prove the work, files that are off limits and a reply format.
- **Skill.** A versioned `SKILL.md` under `.agents/skills/<name>/` that holds what was learned about one technology, practice or discipline, from primary sources and short experiments. A discipline skill, such as `.agents/skills/vehicle-dynamics`, holds the engineering behind an area rather than one library: its rules say what breaking each one costs, and its ground truth is what a sweep's judge checks findings against. Reviewers in a sweep load no skill: in the #304 test, every reviewer given skill material up front found fewer defects than reviewers given none. Codex and Antigravity discover `.agents/skills/` natively; `node scripts/skills.ts link` maintains relative symlinks in `.claude/skills/` for Claude Code, verified by the `skills` check. An agent loads the skill for the area it changes before changing it.
- **Dispatch log.** The shared local file `~/.village/dispatch-log.jsonl` (outside worktrees so `hygiene.sh` never deletes it, overridable via `VOXELWRIGHT_DISPATCH_LOG`), one JSON line per agent started, with its role, issue, task, provider, model, effort/`thought_level`, and worktree `cwd`. `.claude/hooks/dispatch-log.ts` appends a row for each T3 delegation and native `Agent` call. It is the first dataset for routing work to models.
- **Gate.** What must pass before a change lands: the changed flow run by hand, its own tests, and `npm run check -- --ci --webgl --timeout 240` on the branch merged with main.

## A change, from issue to main

```mermaid
flowchart LR
  Issue["GitHub issue #N"] --> Branch["feature/N-name<br/>own worktree"]
  Branch --> Commits["commits '[#N] change'"]
  Commits --> Proof["changed flow + its tests<br/>+ npm run check -- --ci --webgl --timeout 240"]
  Proof --> PR["pull request<br/>result lines in the body"]
  PR --> Merge["lead reads the diff against main<br/>and merges"]
```

1. Work is tracked in a GitHub issue. The branch is `feature/<issue>-<name>`. Commit subjects are `[#<issue>] <change>`.
2. Run the flow you changed, then its own tests. Each part has its own: `npm --prefix engine run check` (core tests, types and page checks in Chrome; `--changed` while iterating), `npm --prefix services/site run check`, the Python tests in `engine/bay`. [CONTRIBUTING.md](https://github.com/voxelwright/voxelwright/blob/main/CONTRIBUTING.md) lists the command for every part.
3. Merge current main into the branch and run the root gate from the repository root: `npm run check -- --ci --webgl --timeout 240` (docs, skills, hygiene, and lint checks — no engine code). Put both the active package's check line and the root gate result line in the pull request.
4. GitHub runs the check workflow on pull requests and pushes to main: the root gate, `services/deploy/` and `services/site/` tests, the core's `cargo test`, and the engine's TypeScript check, none of which needs a GPU or the city's data. The master workflow tests `services/master/` on pull requests and pushes that touch it. Include local check results in the pull request.
5. Reviews are a tool, not a gate. Run an adversarial reviewer+critic pass (see `.agents/skills/lead-orchestration/SKILL.md`) when you expect it to find something: a change you cannot fully test, a format others will build on, anything that touches real people's data.

A mocked provider or a saved model reply proves the pipeline, never a model integration. Say which one you ran.

## The root check runner

`scripts/check.ts` runs the checks listed in `scripts/checks.ts` with free ports, at most four at a time. `--ci` skips checks marked local-only, and `--webgl` runs Chrome with software WebGL2. Logs are written to `.check/<name>.log`. Unless it ran an engine profile, it ends with a reminder that it covers no engine code and names the engine's own check command. [Repository checks](/checks) lists every check and [Check runner](/check-cli) its options; both pages are generated from those files. The list covers skills, documentation, hygiene, architecture lints and five local checks of the built San Francisco release (`sf-carriageway`, `sf-streets`, `sf-steps`, `sf-mission-bay` and `sf-spots`, where `engine/dist-sf` exists). Run `npm run check -- --only sf-highway-grades` separately with a tagged city rebake and the offline core. It runs none of the engine's, kit's, master's, site's or deploy's own tests.

## The documentation gate

Every guide page, README and skill is bound in `guide/bindings.json` to the source surfaces that would make it false. `node scripts/docs.ts` (the `docs` check) hashes each surface and compares it with the page's stamp in `guide/stamps.json`. A changed surface turns the page red until someone reads the change and re-verifies the page in the same pull request. The gate also checks that every path, link, command and flag a page mentions exists. The `docs-coverage` check fails a branch that changes a component's source without touching any of its pages, unless a `Docs-unchanged:` line says why. The `docs-site` check builds `guide/` with the Mintlify CLI. See [Keeping a page current](/documentation).

The gate proves agreement with the bound surface. It does not prove that a sentence explains the code well. For behaviour a reader relies on, a page can carry a runnable example, as [Drawing from a page plugin](/render-passes) does.

## The first hour

For a person:

1. Run `./world` from the repository root ([Walk San Francisco](/quickstart)).
2. Read the [project map](/project), then the page for the part you will change: [the engine](/engine), [worlds as cells](/cells), [the city pipeline](/city-pipeline), [making](/making) or [the kit](/kit).
3. Read that part's README for commands, and its skill under `.agents/skills` for what was learned the hard way.

For an agent, before changing code:

1. Read [AGENTS.md](https://github.com/voxelwright/voxelwright/blob/main/AGENTS.md). Read [DESIGN.md](https://github.com/voxelwright/voxelwright/blob/main/DESIGN.md) before UI work.
2. Read the guide page for the part and its bound sources. The bindings in `guide/bindings.json` show which files the page's claims rest on.
3. Load only the skills directly relevant to the area you touch, and check their facts against the code. A skill records what was true when it was verified.
4. Make the change with its docs in the same pull request. Run `node scripts/docs.ts`. If a page you did not expect turns red, the change made a claim false: fix the page or the change.

## Machine hygiene

Builders leave a git worktree each. `scripts/hygiene.sh` removes the finished ones and warns when the disk runs low.

```sh
scripts/hygiene.sh --dry-run     # print what would be removed, change nothing
scripts/hygiene.sh               # remove finished worktrees, prune, check the disk
```

It looks in `~/.t3/worktrees/voxelwright` for worktrees of the checkout (set `VILLAGE_WORKTREES` and `VILLAGE_REPO` to point it elsewhere). A worktree is removed only when all of these hold:

- It has no modified files, and no untracked files apart from `node_modules`, `dist`, `target`, `.venv` and `__pycache__`.
- Its HEAD is merged into origin/main, or its branch is gone on the remote, or it is on a pushed branch and nothing in it changed for 3 days.
- Nothing in it changed in the last 2 hours. Its own `HEAD`, `index` and `logs/HEAD` in git count too, so a recent checkout or reset keeps it.
- It is not under `feature-450-*`, not locked, and no running process has a file or working directory inside it.

For the first 2 hours after a boot the script removes nothing and only checks the disk: files aged while the machine was off, and agents have not reopened their worktrees yet. Set `VILLAGE_BOOT_GRACE_S` to change that time (in seconds, default `7200`, `0` turns it off).

Lock a worktree that should outlive its branch or sit idle for long:

```sh
git worktree lock --reason "lead thread" <path>     # never removed while locked
git worktree unlock <path>                          # back to the rules above
```

If the script cannot check file times, it counts the worktree as changed and keeps it. A HEAD that no branch contains is kept as `refs/backup/wt-<name>` first. Below 60 GiB free it logs a disk alarm. Each removal and disk alarm is logged to `~/.village/hygiene.log`. `scripts/hygiene.test.mjs` tries it on a throwaway repository and runs in `npm run check` as `hygiene`.

Under T3 Code, Antigravity (Neon) sessions read T3's per-machine config (`~/.t3/userdata/providers/antigravity/<hash>/config/mcp_config.json`, outside the repository) rather than `.agents/plugins/*/mcp_config.json` (which Antigravity's standalone app reads). Register `voxelwright-game` and `voxelwright-audio` there once so Neon sessions can reach both servers through `call_mcp_tool` (a session started before the file was written does not have them):

```sh
node scripts/antigravity-mcp.ts            # dedicated Voxelwright host (knz-omarchy): plain form
node scripts/antigravity-mcp.ts --guarded  # machines that also hold other projects: /bin/sh guard checks for a Voxelwright checkout
node scripts/antigravity-mcp.ts --check    # verify either form is registered (exits non-zero if missing or mismatched)
```

Without `--guarded` (or `--force`), the script refuses when T3 has other projects besides Voxelwright. It merges into existing JSON, saves a `.before` copy of any non-empty file, and never reads other files in the provider folder. `scripts/antigravity-mcp.test.mjs` proves the script against temp directories and runs in `npm run check` as `antigravity-mcp`.

## Convert JavaScript to TypeScript

The repository is moving to strict TypeScript one folder at a time. New files are `.ts`.

```sh
node scripts/typescript/convert.ts engine/mind --dry-run   # what would be renamed and rewritten, and what is left to you
node scripts/typescript/convert.ts engine/mind             # rename, rewrite references, add the types a program can find
node scripts/typescript/js-count.ts --write                # record the lower count of JavaScript files
node scripts/typescript/same-code.ts                       # the converted files still run the same code
node scripts/typescript/check.ts                           # every TypeScript file, each with its own config
```

The converter takes types from JSDoc, from what callers pass, and from what the code later puts into something that starts as `[]`, `null`, `{}`, `new Map()`, `new Set()` or `new Promise(...)`. It also gives the exports of a loaded engine core the type `CoreExports`. It reads every file that imports a converted one, except tests, because a test often passes a stand-in with few fields. It never writes a type that holds `any` or a bare `object`.

It then lists the places left to you: references it could not settle, code that tests a file's extension, code that reads, copies or loads a renamed file as it is, places where inference gave no useful type, things that start empty with undecided contents, and types too long to write in place.

A browser cannot run types, and no type check notices when one is sent them. Where a build copies a script or a server sends one, strip its types with `stripTypeScriptTypes` from `node:module`, and keep the address that pages load.

- `--suffix` also rewrites a shortened path when it matches the end of exactly one tracked file.
- `--with <file>` reads one more file, such as a test, for its argument types. For checks that use the page's `engine`, pass `--with scripts/typescript/page-globals.ts`.
- `--unchecked` puts `// @ts-nocheck` into each converted file that still has errors, and lists those files with their error counts. One pull request can then rename a folder, and others can type its files.

| Config | Globals | Files |
| --- | --- | --- |
| `engine/tsconfig.json` | Browser | The page, the kits and the games |
| `tsconfig.browser.json` | Browser | The site, the interface kit and the sound workbench |
| `tsconfig.node.json` | Node | Servers, builds, tools and rules |
| `tsconfig.page-scripts.json` | Both, and the page's own | Benches, shots and probes that drive a page |
| `tsconfig.tests.json` | Both, and the page's own | Tests: `test/`, `tests/`, `fixtures/`, `*.test.*` and the plugins' `check` files |

A file belongs to exactly one config, and `check.ts` fails when it belongs to none or to two. Each config reports errors only in its own files. The site has packages of its own: until you run `npm ci --prefix services/site`, `check.ts` leaves the site's files out and says so. That command is safe in a linked worktree, because the linker does not touch `services/site`. In CI a missing package folder fails the check. A test may leave out a parameter's type; every other strict rule holds there too. If a Node file needs `document`, move it to `tsconfig.page-scripts.json` and exclude it from `tsconfig.node.json`.

`same-code.ts` runs in the `check` job and fails when:

- a converted file, or a file that loses `// @ts-nocheck`, runs other code than before. A change that has to be there needs an entry with a reason in `scripts/typescript/same-code-exceptions.json`;
- a file gains `// @ts-nocheck`, unless the same change renamed it from JavaScript. The mark lets one pull request rename a folder and later ones type its files;
- a change leaves more `any` in code that is not a test. Use the type, or `unknown` with a check. This holds for every pull request, not only conversions;
- a file gains `@ts-ignore`, or a file typed in this change has an `as unknown as` or `@ts-expect-error` without a comment that says why.

It also prints how many of each escape a file gained: `any`, `as unknown as`, `!`, `@ts-expect-error` and plain `as`. Files that stay JavaScript are listed with their reasons in `scripts/typescript/js-files.json`.

## Check a change to this process

```sh
node scripts/skills.ts check               # skill frontmatter and .claude/skills symlinks
node scripts/docs.ts                       # every page against its sources
node scripts/docs.ts mentions              # paths, links and commands only
node scripts/doc-coverage.ts               # every changed component has a reviewed page
npm run check -- --list                     # every check and whether CI runs it
npm run check -- --profile=fast             # only the root's static checks, about 3 s (also car, render, ai, audio: slices of the engine's checks, none of them city, blast or falls)
node scripts/worktree-link.ts              # share the main SF build and link read-only packages
node scripts/pipeline-registry-lint.ts     # static <1 s CI lint enforcing central pipeline-registry.ts, warmPhase, and deterministic WGSL (#1610)
node scripts/gameplay-lab.ts engine/test/fixtures/sessions/sf-blasts-foot.json --text  # inspect the last strike offline (see scripts/gameplay-lab.md)
node scripts/report-triage.ts ingest       # ingest active prod+dev F8 reports + D1 blobs, cluster bursts, and track triage state (#2556)
npm --prefix engine run pre-push:shaders    # fast (~10-15 s) local GPU pre-push check (3-camera GPU pass diff vs engine/perf-baseline.json + First-5-Min smoke burst asserting latePipelineCompiles === 0); wired into .githooks/pre-push (which also checks vw-review-receipt.json when VW_REQUIRE_REVIEW=1 / VW_REQUIRE_DUAL_REVIEW=1 or the worktree sentinel is present)
```

To diagnose a [sprint through a broken wall](/gameplay#compare-two-runs-at-a-wall), pass the saved course JSON to `scripts/gameplay-lab.ts` with `--text`. Compare the first opposing hit with the contacts on the step that lost the most speed. Check the solver speed at the far face before judging how well the runner got through. Use `--t-ms` with the step end time to inspect nearby poses. Pass two capture paths in order to find their first difference.

The linker installs packages once per lockfile hash under `~/.cache/vw-node-modules`. Set `VW_NODE_MODULES_STORE` to use another cache root. It replaces old links to the main checkout automatically and leaves real directories alone. The root gate checks packages before running other checks. Use `node scripts/worktree-link.ts --check` to check the SF build too.

If core.wasm is absent from `engine/page` and `engine/core` is clean, the linker also copies a matching full set of Wasm modules (core, Brotli and engine sound) from `~/.village/engine/core-cache` (override with `VW_CORE_CACHE`). It prefers release, then fast-wasm. These are private copies. An existing core file or symlink leaves all three untouched. Use `--no-core` to skip lookup or `--check` to report availability. A miss is harmless and never starts Cargo. Run `npm --prefix engine run core` when needed. `--unlink` leaves the copies in place.

Never run `npm ci` in a linked worktree. Avoid `npm install` there too. Some npm versions replace the link with a private directory, which the linker leaves alone. To change a package, update the manifest and lockfile, then rerun `node scripts/worktree-link.ts` from the repository root.
