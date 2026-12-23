# site

The owner's personal site: the front page at zahynailo.dev and the blog under `/blog/`. A small custom static generator in Node, with no framework. Every page is published twice, as HTML for people and as Markdown for agents, and every page is drawn with the Voxelmorphism kit from `../../engine/kit`.

[The site guide](../../guide/site.md) explains what the build writes (the front page at `/` and `/lite/`), the live city that [deploy](../deploy/landing.mjs) lays behind the front page's still, the embeds, the `ai-session/1` format, feature flags, the kit and the older landing. [The deploy guide](../../guide/deploy.md) explains how `dist/` reaches zahynailo.dev.

## Commands

Node 24 or later. Run `npm ci` once.

| Command | What it does |
| --- | --- |
| `npm run blog -- <command>` | Drafts and posts on zahynailo.dev: `list`, `new "Title"`, `pull <slug>`, `push <slug>`, `export <folder>`. Needs an Access service token in `BLOG_ACCESS_CLIENT_ID` and `BLOG_ACCESS_CLIENT_SECRET`, and never publishes. |
| `npm run new "Title"` | Creates `posts/<slug>/index.md` with front matter and `draft: true`. |
| `npm run dev` | Builds with drafts into `.dev/`, watches, and serves http://localhost:4321/ with live reload. Uses `cf dev` (the Workers runtime, Markdown negotiation on) and falls back to a Node server that mimics it; `npm run dev -- --node` forces the fallback and mounts the local WYSIWYG editor at `/blog/drafts/`. |
| `npm run preview` | The front page as a visitor gets it: builds the live city with the eggs' videos, then runs the dev server with it. `-- --no-build` reuses the last build. |
| `npm run edit` | Starts the local Node dev server with the WYSIWYG blog drafts dashboard at http://localhost:4321/blog/drafts/ and live editor at `/blog/edit/<slug>/`, writing directly to `posts/<slug>/index.md`. |
| `npm run build` | What a deploy needs, into `dist/`: the front page at `/` and the blog's styles, scripts and shell under `/blog/`, without posts. `-- --posts` builds the whole blog from `posts/`, drafts left out. `SITE_PERSONAL_HOME=0` leaves out `/`. |
| `npm test` | The unit tests in `test/`. |
| `npm run check` | Builds production and a drafts-included copy, checks both outputs, then runs the tests. |
| `npm run check-editor` | Presses the drafts editor's quote, agent quote and ramble buttons in a browser and reads what is saved. Needs `dist/` and Playwright (`PLAYWRIGHT=/path/to/node_modules/playwright`). |
| `npm run check-home` | Checks the front page at `/` in a browser. |
| `npm run check-legends` | Reads every page of the built blog in all seven finishes and names the words too faint for what is drawn under them. |
| `npm run session -- <command>` | Imports and trims an AI session (below). |
| `npm run flag-proof -- <base>` | Proves a change behind a flag that is off leaves the build identical. See [features/README.md](features/README.md). |
| `npm run cards` | Paints the share cards into `static/og/` (committed). Needs Chrome and Playwright (`PLAYWRIGHT=/path/to/node_modules/playwright`). |

## Writing a post

A post is a folder, `posts/<slug>/index.md`, with its images, clips and models beside it. Relative links (`![…](photo.jpg)`) resolve to the post folder.

```yaml
---
title: "Title"
date: 2026-11-16
summary: "One sentence. Required before publishing."
tags: [ai, village]
draft: true
---
```

Posts live in a store on Cloudflare, and `posts/` is a working folder that git ignores: the repository is public. The owner writes and publishes at `https://zahynailo.dev/blog/drafts/`, behind Cloudflare Access, with no deploy. Elsewhere, `npm run blog -- pull <slug>` brings a post here, `npm run edit` or any editor changes it, and `npm run blog -- push <slug>` saves it back as the draft. Setting `draft: false` by hand publishes nothing. [How it works](../../guide/deploy.md#the-blog-drafts-and-publishing-without-a-deploy).

Write embeds straight into the Markdown, each as its own block (a blank line before, no indentation). The build fails when a required attribute or file is missing.

```html
<engine-scene src="scene.json" poster="poster.png" alt="What the scene shows.">

<model-compare before="a.glb" after="b.glb" poster="compare.png" alt="What changes between them.">

<model-note model="Model name" maker="Maker">
The model's words, in Markdown.
</model-note>

<ramble>
The author off track for a paragraph or two, in Markdown.
</ramble>

<ai-session src="founding.session.json" open="1">
```

Scenes and comparisons need `alt`, `poster` or both, and render as the poster (or the alt text) with a caption for now. An optional `caption` replaces the default one.

To import an AI session from Claude Code, Codex or ChatGPT:

```sh
npm run session -- find "words from the first prompt"
npm run session -- import <transcript.jsonl> --post <slug> --name founding --prompts 1-3 --as "Name"
npm run session -- review posts/<slug>/founding.session.json
npm run session -- cut posts/<slug>/founding.session.json t4,t9-t12
```

Redaction runs before anything is written, and the build checks every session again. The format and the import options are in [notes/ai-session-format.md](notes/ai-session-format.md).

## Dev blog media library

Historical screenshots, before/after pairs (`__before`, `__after`, `__compare`), gameplay clips, and trailers are organized in the `dev-blog/` folder of the owner's private backup and indexed via `scripts/devblog-media.mjs`. `scripts/devblog-harvest.mjs` backs up new captures into the `dev-blog` inbox nightly:

```sh
node ../scripts/devblog-media.mjs sync-catalog --pull
node ../scripts/devblog-media.mjs search "buildings" --type compare
node ../scripts/devblog-media.mjs draft my-post --title "Working Title" --milestones "<topic/folder>" --upload
```

The `dev-blog` skill (`.agents/skills/dev-blog/SKILL.md`) teaches agents how to gather material and scaffold `posts/<slug>/index.md` (`draft: true`) with an outline and media ready for writing without writing the prose.

## Settings

`site.config.mjs` holds the title, description, origin (`https://zahynailo.dev`), `base: "/blog/"`, social links, `flags` and `negotiateMarkdown`.

`negotiateMarkdown` turns on `src/worker.mjs`, which answers `Accept: text/markdown` on page routes with the page's `.md` twin. Both `npm run dev` (`site/cloudflare.config.ts`) and `deploy/cloudflare.config.ts` read it (off by default so zahynailo.dev stays an assets-only Worker). The `.md` addresses and alternate links work either way.

## Rules

- **The plain page is canonical.** Every page reads without script and without WebGPU, and every sign in 3D mirrors a real link.
- **A part the site needs and the kit lacks goes into the kit** (`engine/kit`), not into `static/site.css`. [notes/voxelmorphism-dogfood.md](notes/voxelmorphism-dogfood.md) lists what building the site found.
- **No visitor spends the owner's model tokens.** Nothing on the site calls a model for a visitor. Model use at build time or by the owner is fine.
- **Easter eggs are homages made from our own art and sound,** with short quoted lines at most. The two music videos are the exception: they come only from the private media in `VOXELWRIGHT_EGG_MEDIA` and are never in the repository.

## Layout

```
posts/<slug>/index.md   working copies of posts and their files, ignored by git
site.config.mjs         settings
generator/              the build: posts, Markdown and embeds, pages, feeds, the kit, the front page, the landing
generator/home.mjs      the front page at /: the still, the links on its signs, the fog, and all its CSS inlined
generator/home-controls.mjs  the front page's settings unit and radio: markup, and the one inlined sheet
generator/trim-css.mjs  the kit's hardware sheets cut to one page's markup, for CSS that is inlined
generator/render.mjs    Markdown to HTML with no Node in it, so the editor's browser renders a post as the build does
generator/compose.mjs   every blog page and feed from a list of posts, shared by the build and the deployed Worker
generator/store.mjs     the whole blog from the build's `shell.json` and the posts in the store, for the deployed Worker
generator/rack.mjs      the blog's shell as rack hardware: header, rail, finish strip, keys, the search and export links
lib/paths.mjs           the base path and page-to-Markdown rules, shared by build, Worker, checks and dev server
lib/editor/             shared WYSIWYG blog editor: pure-JS Markdown parser/validator, Drafts/Editor UI, and local disk store
lib/flags.mjs           feature flags (features/README.md)
lib/session/            the ai-session/1 format, importers, redaction and rendering
src/worker.mjs          the Markdown negotiation Worker (dev only)
static/home/            the front page's scripts and sheets, and its stills (scripts/stills.mjs takes them)
static/rack.js          works the rack: finishes, the Light knob, shortcuts, reading progress
static/rack/            the search and export windows, the list's contour map and its hero picture (hero.webp, when there is one)
static/                 site.css and a sheet a page (post, about, fittings), site.js, fonts, the landing, the 404 page, share cards, the support button
features/               features behind flags
scripts/                new, build, dev, check, session, cards, flag-proof, the Node dev server and browser checks
scripts/landing/        the landing's refresh and checks (scripts/landing/README.md)
designs/support-button/ the support button's notes and browser check
notes/                  design notes: the session format, the kit on the site, the editor, easter eggs
writing/                a spike for posting from the web: store, auth and the write path (its own package)
test/                   unit and build tests
```
