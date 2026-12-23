---
title: Backups and private cloud storage
description: Semantic layout of non-git city data, vehicle masters, private references, and dev-blog media in cloud storage.
---

Large non-git city data, source packs, private references, latest workable vehicle masters, and historical media live in the owner's private cloud storage (`rclone` remote configured via `$VW_BACKUP_REMOTE` or `~/.village/backup-remote`, never committed to git).

## Semantic layout

- **SF city data** (remote folder sf-city): San Francisco city bake seed, graphs, facade-paint metadata, and staged releases. Reconstruction and training data (#1867) is preserved the day it is created via `python3 engine/bay/preserve.py save` / `restore`.
- **Engine assets** (remote folder assets): non-git audio packs, character donor rig (`style-c.chr`), neural clips, studio assets, and vehicles:
  - Latest workable vehicle masters and private references live under remote path `assets/vehicles/<car_id>/latest/` and sync via `node engine/factory/sculpt/drive-sync.mjs push|pull <car_id> <dir>` (#2234).
- **UI designs** (remote folder ui-designs): approved UI v1 mocks organized by surface and device.
- **Private references** (remote folder private-refs): production Easter egg media, sound calibration refs, and private vehicle reference photos.
- **Dev blog media** (remote folder dev-blog): curated screenshots/clips and nightly captures harvested by `scripts/devblog-harvest.mjs` (verify with `node scripts/devblog-harvest.mjs --verify <dir>` before deleting worktrees or cache folders).
- **Dispatch logs** (remote folder logs): archived `dispatch-log.jsonl`.

## The blog's posts

Posts, drafts and their files live in [the post store](/deploy#the-blog-drafts-and-publishing-without-a-deploy) on Cloudflare. Three things guard them:

- **Every save is kept** as a version, and the editor's **History** brings any of them back.
- **Cloudflare's own copy.** D1 Time Travel puts the whole database back, over what is there, to any minute of the last 7 days on the free plan: `npx wrangler d1 time-travel restore zahynailo-blog --timestamp=<Unix time>`, run in `services/deploy`. It does not cover the files in R2, which the Worker never deletes.
- **Published posts' Markdown** is on the public branch `blog-backup`.

Drafts have no copy outside Cloudflare unless someone makes one. `npm --prefix services/site run blog -- export <folder>` writes every post, drafts and files included, to a private folder. Never commit that folder.
