---
title: Repository checks
description: Every check the root runner knows, whether CI runs it, and what it needs.
---

Use a name with `npm run check -- --only NAME`. The default CI run excludes local and skipped checks. A file prerequisite must exist even for a named run.

| Name | Default run | Required file |
| --- | --- | --- |
| `antigravity-mcp` | ci |  |
| `arch-lint` | ci |  |
| `docs` | ci |  |
| `docs-coverage` | ci |  |
| `docs-mentions` | ci |  |
| `docs-site` | ci |  |
| `engine-ai` | local |  |
| `engine-audio` | local |  |
| `engine-car` | local |  |
| `engine-render` | local |  |
| `hygiene` | ci |  |
| `js-count` | ci |  |
| `pipeline-registry-lint` | ci |  |
| `same-code` | ci |  |
| `sf-carriageway` | local | `engine/dist-sf/sf/current.json` |
| `sf-highway-grades` | local | `engine/dist-sf/sf/current.json` |
| `sf-mission-bay` | local | `engine/dist-sf/sf/current.json` |
| `sf-spots` | local | `engine/dist-sf/sf/current.json` |
| `sf-steps` | local | `engine/dist-sf/sf/current.json` |
| `sf-streets` | local | `engine/dist-sf/sf/current.json` |
| `skills` | ci |  |
| `trailer-rig` | ci |  |
| `typescript` | ci |  |
| `typescript-tools` | ci |  |
