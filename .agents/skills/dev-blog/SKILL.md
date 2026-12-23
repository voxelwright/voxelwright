---
name: dev-blog
description: "Curate dev-blog media from Google Drive (dev-blog/) and scaffold post drafts via scripts/devblog-*.mjs. Never write post prose."
---

# Dev blog media & post preparation

Version 4, 2026-12-22 (quoting agents, rambles). How Voxelwright stores historical visual material in Google Drive and how agents prepare post-ready media packs and draft scaffolds for the owner.

## The golden rule: never write the owner's prose

The owner writes every dev blog post in their own voice. When asked *"let's make a post about today's updates — need material"* or *"prepare a draft post about X"*:

- **DO** gather, capture, label, and format post-ready screenshots, before/after comparisons, and short gameplay clips.
- **DO** provide factual bullet notes (dates, PR/issue numbers, commit hashes, measured numbers, what visually changed).
- **DO** provide a crisp 4–6 bullet outline with empty `<!-- Write here -->` placeholders and embedded media links.
- **DO NOT** write narrative paragraphs, intros, reflections, or blog prose on the owner's behalf.

## Quoting agents

Every quote of a model in a post is a `<model-note>`, so a reader sees who is speaking before reading a word: its maker's logo and colour, its name, and "Not the author's words". Never use a plain `>` for a model. Plain `>` is for people: the owner's own messages and prompts, and anyone else quoted.

```html
<model-note model="Claude Opus 5.6" maker="Anthropic">
The model's words, in Markdown.
</model-note>
```

- **One look for all.** A line or two gets a small heading; anything longer gets a full one that folds, open by default. The length decides, so there is nothing to choose.
- **`model`** is the full name with its version (`GPT-6.3 Astra`, `Gemini 4 Neon`, `Claude Opus 5.6`). **`maker`** is `OpenAI`, `Google` or `Anthropic`; any other maker shows in grey until it has a logo and colour in `services/site/lib/model-note.mjs` and `static/model-note.css`.
- **Verbatim.** Copy from the thread or transcript, mark every cut with `[…]`, and never tidy the words. Say in the prose when a quote is a summary of a model's thinking rather than what it wrote.
- Quotes from one model that follow each other go in one block, a paragraph each. A few words inside a sentence stay in the sentence, in quotation marks.
- The block is its own: a blank line before it, no indentation. In the drafts editor the owner makes one with **Agent quote** and changes its words in place.

## Rambles

`<ramble>` … `</ramble>` holds the owner going off track: not needed to follow the post, but good for a curious reader. It shows between "Pasha's ramble starts" and "Ramble ends", and folds. It is the owner's to use (**Ramble** in the drafts editor) and holds only the owner's own words: never write one, and never move a paragraph into one unasked.

## Where the media library lives

- **Storage:** the `dev-blog/` folder of the owner's private cloud backup (AGENTS.md "Backups"). Scripts reach it through the rclone remote named in `$VW_BACKUP_REMOTE` or in the one-line file `~/.village/backup-remote` (for example `name:`), which stays out of the repository. A machine with neither has no backup access: ask the owner, never copy rclone config.
- **Local catalog cache:** `~/.village/devblog-cache/catalog.json` and the human index markdown beside it
- **CLI tool:** `scripts/devblog-media.mjs`

Topic folders inside `dev-blog/` (every milestone subfolder is named `YYYY-MM-DD_<short-slug>[_<issue>]`):

| Topic folder (under `dev-blog/`) | What goes inside |
| --- | --- |
| `00-highlights-and-trailers` | Trailers, hero postcards, storyboards, top gameplay reels |
| `01-world-and-buildings` | SF neighborhoods, facades, walk-in shops, landmarks, hills & steps |
| `02-rendering-and-lighting` | Day/night lighting, sky & fog, headlights, reflections, shaders, neural experiments |
| `03-vehicles-and-damage` | Crash deformation, cleave/slicing, PBR materials, car assembler 5-views, wheels, seams, brands |
| `04-characters-and-animation` | Style C Art Bible, rigging, NPC turnarounds, facets, skinned shadows, retargeting & playtest clips |
| `05-gameplay-physics-and-combat` | Weapons, cameras, rubble physics, chaos-soak bugs, stunts, recovery loop, QA sweeps |
| `06-ui-hud-and-mobile` | HUD layouts, arrival, iPhone playtests, touch controls, BayOS phone apps, V1 hardware UI |
| `07-studio-and-tools` | All-surfaces snapshot packs and T3 Studio capture timelines |
| `drafts` | Post-ready draft packs (`YYYY-MM-DD_<slug>`) mirrored from `services/site/posts/<slug>/` |
| `inbox` | Uncurated nightly harvest, <YYYY-MM>/<date>_<issue>-<label> with a `NOTES.md` naming the issue, branch and source folder of each file |

## Naming, format & hygiene rules

- **Before/after pairs:** Name matched shots `<subject>__before.<ext>` and `<subject>__after.<ext>`. `scripts/devblog-media.mjs ingest` automatically generates a labeled side-by-side `<subject>__compare.jpg` preview beside them.
- **Videos:** Always deliver H.264 MP4 (`-c:v libx264 -pix_fmt yuv420p -movflags +faststart`) so Google Drive and Safari/Chrome `<video>` play them directly. `ingest` converts `.webm` automatically. Keep clips short and focused (5–30 s) for animations, physics, or walkthroughs.
- **Every milestone folder has a NOTES markdown file:** Date, Topic, Issue/PR #, Source, Tags, and 2–4 factual bullets.
- **Strict exclusions (never upload to the Drive library):**
  - Real-world car reference photos (`*-refs`, real brand/model photos) or real-world car brand names
  - Third-party game clips, screenshots, or commercial game names
  - Copyright Easter-egg videos (`engine/sf/eggs/media/*`)
  - Private chat/terminal/admin screenshots or credentials
  - Visually verify any unlabeled local screenshot or video thumbnail before ingesting.

## Workflow: "Let's make a post about today's updates — need material"

1. **Identify what changed.**
   - Inspect recent commits & merged PRs (`git log --since=<date> --oneline`, `gh pr list --state merged --limit 20`) to list concrete improvements, fixes, and issue numbers.
2. **Search existing archived material first.**
   ```sh
   node scripts/devblog-media.mjs sync-catalog --pull
   node scripts/devblog-media.mjs search "<topic or keyword>"
   node scripts/devblog-media.mjs search --since 2026-12-10 --type compare
   node scripts/devblog-media.mjs search --type video
   ```
   Also check recent `origin/evidence/*` branches (`git for-each-ref refs/remotes/origin/evidence/`) and `~/.village/engine/` for captures from today that are not ingested yet.
3. **Capture any missing visuals.**
   - If a key change lacks visuals (especially animation/physics changes that need a short clip, or building/lighting changes that need a matched before/after), use the `voxelwright-game` MCP (`game_session_spawn`, `game_camera`, `game_frame`, `game_record_start`/`game_record_stop` — load `game-studio`) to capture matched frames or a 5–15 s clip.
4. **Ingest new material into Google Drive.**
   ```sh
   node scripts/devblog-media.mjs ingest <staging-dir> \
     --topic 01-world-and-buildings \
     --slug north-beach-storefronts \
     --date 2026-12-12 \
     --issue "#1441" \
     --tags buildings,storefronts,before-after \
     --note "Matched Columbus & Union storefronts before and after period frontage pass"
   ```
   Refresh the Drive catalog after batch ingests (`catalog` + `sync-catalog --push`).
5. **Scaffold the draft post (if requested).**
   ```sh
   node scripts/devblog-media.mjs draft <slug> \
     --title "<Working Title>" \
     --milestones "<topic/milestone-dir,...>" \
     --since <YYYY-MM-DD> \
     --tags devlog,buildings \
     --upload
   ```
   This creates `services/site/posts/<slug>/index.md` (`draft: true`, matching `site/README.md` conventions; git ignores the folder, never commit it: the repository is public) with post-ready images/clips copied beside it, factual commit notes, and an **outline only** (zero generated prose), and mirrors the pack to `dev-blog/drafts/<date>_<slug>/`.

   Then save it as a draft on zahynailo.dev with `npm --prefix services/site run blog -- push <slug>` (needs `BLOG_ACCESS_CLIENT_ID` and `BLOG_ACCESS_CLIENT_SECRET`; without them, leave the folder and say so). `pull <slug>` first when the post is already there. Only the owner can publish.
6. **Report back concisely.**
   - List the Drive folder path(s), the included before/after pairs & clips (embedded at full size or keyframe where helpful), the draft's address (`https://zahynailo.dev/blog/edit/<slug>/`, or `services/site/posts/<slug>/index.md` if it was not pushed), and factual bullets ready for the owner to write from.

## Nightly harvest: captures survive worktree and cache cleanup

Agents leave their screenshots, before/after frames and clips in ignored folders of worktrees (engine/.check, .voxelwright/<issue>), in `~/.cache/vw-<issue>/` and the like, and in `~/.village/engine/` (studio captures, `sf/*-check`, `bay/<issue>/before`). `scripts/devblog-harvest.mjs` backs those up into the inbox folder of `dev-blog` so the owner can delete worktrees and caches freely.

```sh
node scripts/devblog-harvest.mjs --dry-run          # what would go up, grouped by day and issue
node scripts/devblog-harvest.mjs                     # upload, then rclone check; only a match marks files as backed up
node scripts/devblog-harvest.mjs --verify <dir>      # exit 0 = safe to delete <dir>
```

Rules, all in the script and its test (`scripts/devblog-harvest.test.mjs`):

- **Never uploaded:** references and real photos (`*-refs`, `references`, `photos`), eggs, brand art, masks, icons, loaders, fixtures, static site files, bake textures and geodata (`packs`, `tiles`, `inputs`, terrain caches), private and feedback folders (`private*`, `inbox`), build output (`dist*`, `target`, `node_modules`). Tracked files are skipped because git holds them.
- **Less noise:** files under 40 KB or with a side under 480 px are skipped; the same bytes upload once; a numbered run of 30+ frames becomes one 12 fps H.264 clip; a folder of other stills keeps 24 spread over time; one day of one issue keeps at most 60 stills.
- **Smaller files:** PNG becomes JPEG q90 (up to 3840 px on the long side), video becomes H.264 CRF 23 up to 1920 px wide.
- **Labels without machine names:** the folder name is `<date>_<issue>-<label>` (issue from the branch or a folder name such as vw-1440, .voxelwright/1662 or road1406); `NOTES.md` gives repo-relative or cache-relative source folders, never home paths or hostnames.
- **State:** `~/.village/devblog-cache/harvest-ledger.json` remembers what went up (and what was deliberately left out), so reruns upload only new captures.

It runs nightly on the always-on desktop (a systemd user timer, `vw-devblog-harvest.timer`, from the main checkout). Curating from the inbox into the topic folders stays with `devblog-media.mjs ingest` when a post is being prepared. When adding a new place where captures land, add it to `defaultRoots()` and a case to the test.

## Machines without `rclone`

The always-on desktop has the backup remote configured. On other linked machines (such as `steamdeck` / ROG Ally when `rclone` is not configured), bundle curated files and transfer to `knz-omarchy` via Tailscale Taildrop (`tailscale file cp <archive.tar.gz> knz-omarchy:`), then ingest from `knz-omarchy`. Never copy `rclone.conf` credentials across machines.
