---
title: How the project is built
description: How agents build Voxelwright, from the lead and its builders to the gate and the documentation check.
---

AI agents write most of this repository. One lead agent decides what to build, splits the work, starts a builder agent for each unit and merges the results. The owner sets direction and judges the results by looking and listening. The lead’s authority is set out in [AGENTS.md](https://github.com/voxelwright/voxelwright/blob/main/AGENTS.md). Where this page disagrees with it, AGENTS.md wins.

## Concepts

- **Lead.** The agent that routes work. It follows the playbook in `.agents/skills/lead-orchestration/reference.md`: take stock, split work by file, write a brief, land, look closely at the output.
- **Builder.** An agent given one unit of work, in its own git worktree and its own feature branch, with a stop condition and a time box.
- **Brief.** A task brief includes repository, branch, current state with numbers, numbered tasks, the commands that prove the work, files that are off limits and a reply format.
- **Domain references.** Measurements, sources and design choices live under `.agents/skills/`. To look up material for a path, run `node scripts/skills.mjs for <path>`. Builders start with root instructions. Domain references are available on demand.
- **Dispatch log.** The shared local file `~/.village/dispatch-log.jsonl` (outside worktrees so `hygiene.sh` never deletes it, overridable via `VOXELWRIGHT_DISPATCH_LOG`), one JSON line per agent started, with its role, issue, task, provider, model, effort/`thought_level`, and worktree `cwd`. `.claude/hooks/dispatch-log.mjs` appends a row for each T3 delegation and native `Agent` call. It is the first dataset for routing work to models.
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

Run the changed flow and use `npm run verify` to select checks for the affected components. The [contribution guide](https://github.com/voxelwright/voxelwright/blob/main/CONTRIBUTING.md) covers the branch, commit and pull-request conventions. Report whether the flow used a live provider or a saved reply.

## The root check runner

`scripts/check.mjs` runs the checks listed in `scripts/checks.mjs` with free ports and one shared dev server, at most four at a time. `--ci` skips checks marked local-only, and `--webgl` runs Chrome with software WebGL2. Logs are written to `.check/<name>.log`. [Repository checks](/checks) lists every check and [Check runner](/check-cli) its options; both pages are generated from those files. The list covers the documentation, the paused Village folders (`home/`, `host/`, `street/`) and two local checks of the built San Francisco release (`sf-carriageway` and `sf-steps`, where `engine/dist-sf` exists). It runs none of the engine's, kit's, master's, site's or deploy's own tests.

## The documentation gate

Every guide page, README and skill is bound in `guide/bindings.json` to the source surfaces that would make it false. `node scripts/docs.mjs` (the `docs` check) hashes each surface and compares it with the page's stamp in `guide/stamps.json`. A changed surface turns the page red until someone reads the change and re-verifies the page in the same pull request. The gate also checks that every path, link, command and flag a page mentions exists. The `docs-coverage` check fails a branch that changes a component's source without touching any of its pages, unless a `Docs-unchanged:` line says why. The `docs-site` check builds `guide/` with the Mintlify CLI. See [Keeping a page current](/documentation).

The gate proves agreement with the bound surface. It does not prove that a sentence explains the code well. For behaviour a reader relies on, a page can carry a runnable example, as [Drawing from a page plugin](/render-passes) does.

## The first hour

For a person:

1. Run `./world` from the repository root ([Walk San Francisco](/quickstart)).
2. Read the [project map](/project), then the page for the part you will change: [the engine](/engine), [worlds as cells](/cells), [the city pipeline](/city-pipeline), [making](/making) or [the kit](/kit).
3. Read that part's README for commands, and its skill under `.agents/skills` for what was learned the hard way.

## Machine hygiene

Builders leave a git worktree each. `scripts/hygiene.sh` removes the finished ones on the maintainer's Mac and warns when the disk runs low.

```sh
scripts/hygiene.sh --dry-run     # print what would be removed, change nothing
scripts/hygiene.sh --install     # copy to ~/.village/bin and run it hourly with launchd (village.hygiene)
scripts/hygiene.sh               # remove finished worktrees, prune, check the disk
```

It looks in `~/.t3/worktrees/voxelwright` for worktrees of the checkout at `~/Developer/voxelwright`. Set `VILLAGE_WORKTREES` and `VILLAGE_REPO` to point it elsewhere. Paths match in any letter case on macOS and exactly on Linux. A worktree is removed only when all of these hold:

- It has no modified files, and no untracked files apart from `node_modules`, `dist`, `target`, `.venv` and `__pycache__`.
- Its HEAD is merged into origin/main, or its branch is gone on the remote, or it is on a pushed branch and nothing in it changed for 3 days.
- Nothing in it changed in the last 2 hours.
- It is not under `feature-450-*`, not locked, and no running process has a file or working directory inside it.

If the script cannot check file times, it counts the worktree as changed and keeps it. A HEAD that no branch contains is kept as `refs/backup/wt-<name>` first. Below 60 GiB free it posts a notification on macOS and logs a disk alarm on Linux and macOS. Each removal and disk alarm is logged to `~/.village/hygiene.log`. Rerun `--install` after changing the script. `scripts/hygiene.test.mjs` tries it on a throwaway repository and runs in `npm run check` as `hygiene`.

Under T3 Code, Antigravity (Neon) sessions read T3's per-machine config (`~/.t3/userdata/providers/antigravity/<hash>/config/mcp_config.json`, outside the repository) rather than `.agents/plugins/*/mcp_config.json` (which Antigravity's standalone app reads). Register `voxelwright-game` and `voxelwright-audio` there once so Neon sessions can reach both servers through `call_mcp_tool` (a session started before the file was written does not have them):

```sh
node scripts/antigravity-mcp.mjs            # dedicated Voxelwright hosts (knz-omarchy, the ROG Ally): plain form
node scripts/antigravity-mcp.mjs --guarded  # machines with other projects (the Mac): /bin/sh guard checks for a Voxelwright checkout
node scripts/antigravity-mcp.mjs --check    # verify either form is registered (exits non-zero if missing or mismatched)
```

Without `--guarded` (or `--force`), the script refuses when T3 has other projects besides Voxelwright. It merges into existing JSON, saves a `.before` copy of any non-empty file, and never reads other files in the provider folder. `scripts/antigravity-mcp.test.mjs` proves the script against temp directories and runs in `npm run check` as `antigravity-mcp`.

## Check a change to this process

```sh
node scripts/skills.mjs check               # on-demand reference pages
node scripts/docs.mjs                       # every page against its sources
node scripts/docs.mjs mentions              # paths, links and commands only
node scripts/doc-coverage.mjs               # every changed component has a reviewed page
npm run check -- --list                     # every check and whether CI runs it
npm run check -- --profile=fast             # only the root's static checks, about 3 s (also car, render, ai, audio: slices of the engine's checks, none of them city, blast or falls)
node scripts/worktree-link.mjs              # link the main checkout's built engine/dist-sf and its engine/ and home/ node_modules into this worktree
node scripts/check-remote.mjs --host=<box>  # run the heavy GPU checks on a desktop GPU box over ssh (--dry-run prints the plan)
```
