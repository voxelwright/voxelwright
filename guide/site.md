---
title: The site
description: The custom static generator behind zahynailo.dev, which writes every page as HTML for people and Markdown for agents.
---

[site/](https://github.com/voxelwright/voxelwright/tree/main/services/site) builds the owner's personal site: a front page at zahynailo.dev and a blog under `/blog/`. It is a small generator in plain Node, with no framework. A post is Markdown with files beside it, every page comes out twice (HTML for people and a Markdown twin for agents), and every page is drawn with the [Voxelmorphism kit](/kit).

```mermaid
flowchart LR
  P["a post: index.md"] --> L[posts.mjs: front matter]
  L --> M[render.mjs: markdown-it, Shiki, embeds]
  M --> G[pages.mjs: HTML on the kit]
  M --> T[Markdown twin]
  G --> D[dist/]
  T --> D
  F[feeds.mjs: llms.txt, Atom, sitemap, robots] --> D
  K[kit.mjs: the kit into vendor/village] --> D
```

[generator/build.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/site/generator/build.mjs) runs it all. It collects every content problem first and fails the build with the whole list, so a broken embed, a bad front matter field or two pages at one address never ship.

On zahynailo.dev the posts come from [the post store](/deploy#the-blog-drafts-and-publishing-without-a-deploy), and the deployed Worker draws their pages with these same modules. The deploy build therefore holds everything except posts. A folder of posts is still built whole for local work and the checks.

## Commands

Node 24 or later.

```sh
cd services/site
npm ci
npm run new "Title"     # posts/<slug>/index.md with front matter and draft: true
npm run dev             # drafts included, watched, served on port 4321 with live reload
npm run edit            # Node dev server + local WYSIWYG drafts editor at /blog/drafts/
npm run build           # what a deploy needs, into dist/: the front page, styles, scripts and the blog's shell, no posts
npm run build -- --posts  # the whole blog from posts/, drafts left out
npm run blog -- list    # drafts and posts on zahynailo.dev; also new, pull, push and export (below)
npm test                # the unit tests in test/
npm run check           # builds production and a drafts-included copy, checks both, runs the tests
npm run check-editor    # the drafts editor's quote, agent quote and ramble buttons in a browser, on a post of its own
npm run check-home      # the front page at / in a browser: links, no-script, reduced motion, focus, 390 px
npm run check-legends   # every page in every finish: words too faint for the pixels under them, and code under its Copy key
npm run session -- find "words from the first prompt"   # also import, review and cut (below)
npm run flag-proof -- main                               # a flag-off change leaves the built site identical
npm run cards           # paints the share cards in static/og/ (needs Chrome and Playwright)
```

The dev server runs through `cf dev`, the Workers runtime, and falls back to a Node server that mimics it (`npm --prefix services/site run dev -- --node` forces the fallback).

## What the build writes

[site.config.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/site/site.config.mjs) sets `base: "/blog/"`. The base is where the site is mounted on its origin, and [lib/paths.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/site/lib/paths.mjs) owns that rule and the page-to-Markdown mapping. `dist/` mirrors the origin, so [deploy](/deploy) copies it unchanged.

| Address | What it is |
| --- | --- |
| `/` and `/index.md` | The personal front page (`generator/home.mjs`): the city from Ina Coolbrith Park with the site's links on its signs. `SITE_PERSONAL_HOME=0` leaves it out. On zahynailo.dev, [deploy](/deploy) puts the live city behind it (see [The front page at /](#the-front-page-at-%2F)). |
| `/lite/` and `/lite.md` | The front page as words (`generator/front.mjs`): the name, one line and the links, with no picture and no script. Listed in `llms.txt` and the sitemap beside `/`. |
| `/blog/` | The list of posts. |
| `/blog/<slug>/` | A post, with every file from its folder beside it. |
| `/blog/topics/<slug>/` | A section of the side rail: the posts with any of its tags (`sections` in `site.config.mjs`). |
| `/blog/fittings/` | Finish & Fittings: try on an enclosure, caps, lights and a switch sound, and keep the build for every page. |
| `/blog/about/` | About the site and the world it writes about. |
| `/blog/notes.json` | The posts' words for the search window. Fetched when it first opens. |
| `/blog/tags/`, `/blog/tags/<tag>/` | Tags. |
| `/blog/llms.txt` | An [llms.txt](https://llmstxt.org) index that links every page's Markdown twin, the front page's `/index.md` first when it is built. |
| `/blog/feed.xml` | An Atom feed of the newest 30 posts, full content. |
| `/blog/sitemap.xml` | Every page route, `/` first when the front page is built. |
| `/robots.txt` | Allows everyone, names the AI crawlers it welcomes, and points at the sitemap. |
| `/404.html` | "Lost in the fog", the not-found page, which the Worker sends for a missing file ([deploy](/deploy#missing-files)). It has no Markdown twin. |
| `/_headers` | `static/_headers` with every path moved under the base, because the host reads it only at the top. Content-hashed kit chunks (`chunk-*`) and core stylesheets (`voxelmorphism-*.css`, `site-*.css`) are marked `immutable` for a year; its `/*` rule stays `/*` so the security headers cover the whole origin. |

<Note>
Every page route has a Markdown twin at the same address with `.md` in place of the trailing slash: `/blog/hello/` is `/blog/hello.md`, and the base itself is `/blog/index.md`. Each HTML page links its twin with `<link rel="alternate" type="text/markdown">`. Keep that mapping in `lib/paths.mjs` and nowhere else; the dev server and the Worker read it too.
</Note>

With `base: "/"` the site owns its whole origin instead. Then `/` is the older 3D landing (below), and the blog list is `/blog/`. The share cards, some tests and `site/scripts/check-transitions.mjs` build that way.

## Posts and embeds

A post is a folder, `posts/<slug>/index.md`, with its images, clips and models beside it. Front matter takes `title`, `date`, `summary`, `tags` and `draft`, and nothing else. The posts themselves live in [the post store](/deploy#the-blog-drafts-and-publishing-without-a-deploy), not in git. The owner writes at `https://zahynailo.dev/blog/drafts/`, behind Cloudflare Access. **Post** publishes within seconds, without a deploy, and changes saved to a published post stay private until **Publish changes**.

Agents write drafts from the command line, with an Access service token in `BLOG_ACCESS_CLIENT_ID` and `BLOG_ACCESS_CLIENT_SECRET`. They cannot publish:

```sh
npm --prefix services/site run blog -- new "Title"      # starts a draft and brings it into posts/<slug>/
npm --prefix services/site run blog -- pull <slug>      # brings a post and its files into posts/<slug>/
npm --prefix services/site run blog -- push <slug>      # saves posts/<slug>/ as the draft; readers see nothing
npm --prefix services/site run blog -- export <folder>  # every post, drafts too
```

`posts/` is a working folder, ignored by git because the repository is public. `npm --prefix services/site run edit` opens the same editor on it at `http://localhost:4321/blog/drafts/`.

A link to a post shows a picture on X, LinkedIn, iMessage, Slack and Discord. If the post opens with a picture of its own (a PNG or JPEG alone in the first block, wider than tall, at least 600 pixels wide), it is that one, and nothing has to be painted. X cuts it to about 1.91:1, so keep words off the top and bottom edges. Any other published post needs a card from `npm --prefix services/site run cards`.

Posts may use five custom elements, each as its own block. The build fails if a required attribute or a named file is missing.

| Element | Required | Renders as |
| --- | --- | --- |
| `engine-scene` | `src`, and `alt` or `poster` | The poster or the alt text with a caption. The twin links the scene data. |
| `model-compare` | `before`, `after`, and `alt` or `poster` | The same, linking both models. |
| `model-note` | `model`, `maker`, a body | A quote headed by the model's name, marked "Not the author's words", under the logo and in the colour of its maker (OpenAI's own, Gemini's for Google and Claude's for Anthropic; any other is grey). A long one is open, and its heading folds it; one of a line or two (320 characters) has a small heading and no fold. The twin makes it a quote headed `**Note from <model> (<maker>):**`. |
| `ramble` | a body | The author off track, for the curious: an aside between "Pasha's ramble starts" and "Ramble ends", joined by a dashed line. It is open, and its first label folds it. The twin makes it a quote headed `**Pasha's ramble:**`. |
| `ai-session` | `src`, a file name in the post folder | A session block (below). |

The drafts editor's **Quote**, **Agent quote** and **Ramble** buttons turn the selected paragraphs, or the one with the caret, into a `>` quote, a `model-note` or a `ramble`. Agent quote asks which model. Pressing the button again makes plain paragraphs of it (Agent quote asks first), pressing another changes the kind, and Undo takes back the change until something is typed. Enter on an empty last line goes on after the block. Its words are changed in place; one that holds code, a picture or a table only in the Markdown view. A `model-note` or `ramble` nobody changed is saved exactly as it was written, and an empty one is not saved.

Code blocks are highlighted by Shiki at build time: one dark theme on pages and the GitHub light and dark pair in the feed.

Historical media for posts (before/after comparisons, gameplay clips, trailers, and UI snapshots) lives in the `dev-blog/` folder of the owner's private backup and is queried or scaffolded into the working folder `services/site/posts/<slug>/` (`draft: true`, then `npm --prefix services/site run blog -- push <slug>`) via [scripts/devblog-media.mjs](https://github.com/voxelwright/voxelwright/blob/main/scripts/devblog-media.mjs) and the `dev-blog` agent skill. New captures from worktrees and caches are backed up into the `dev-blog` inbox every night by [scripts/devblog-harvest.mjs](https://github.com/voxelwright/voxelwright/blob/main/scripts/devblog-harvest.mjs), so worktrees and caches can be deleted without losing them.

## AI sessions

An `ai-session` block shows a conversation with a coding agent like a code block: numbered exchanges, the person's prompts, each agent's replies with its model and maker, decisions, and tool calls and subagents folded into one line each. Its file is `ai-session/1`, a small tool-neutral JSON format defined in [lib/session/format.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/site/lib/session/format.mjs).

```mermaid
flowchart LR
  S["Claude Code, Codex or ChatGPT transcript"] --> P[Parse: thinking, tool output and images dropped]
  P --> T[Trim: --prompts, --cut]
  T --> R[Redact: keys, emails, home paths, names]
  R --> C[Check: shape and leak gate]
  C --> W["name.session.json in the post folder"]
```

A session keeps prompts, replies, decisions, tool calls by name and a one-line label, subagents and markers. It never keeps thinking, tool output, attached images or session ids. Turn ids are given at import and never renumbered, so a link to a turn survives cuts. The build validates every session file and runs the leak gate on it again.

The full format, the redaction rules and the importers for each tool are in [notes/ai-session-format.md](https://github.com/voxelwright/voxelwright/blob/main/services/site/notes/ai-session-format.md).

## Feature flags

A feature is a folder, `features/<name>/`, that ships only when `site.config.mjs` sets `flags: { "<name>": true }`. With the flag off the build never reads the folder, so the output is identical file for file. [lib/flags.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/site/lib/flags.mjs) reads the flags. A dev build (`npm --prefix services/site run dev`) also turns on the names in `SITE_FLAGS`; a production build ignores it.

A feature may add `head` and `bodyEnd` HTML to every page, add pages of its own, and add static files. It may never replace a page or a file. `npm --prefix services/site run flag-proof` proves a flag-off change leaves the site unchanged, and its `--strict` mode is how a change written by an agent is checked. Turning a flag on is the owner's step. The rules are in [features/README.md](https://github.com/voxelwright/voxelwright/blob/main/services/site/features/README.md).

## The kit

`voxelmorphism` is installed from `../engine/kit`. Each build copies the parts the pages use, listed in `PARTS` in [generator/kit.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/site/generator/kit.mjs), with the kit's fonts into `/blog/vendor/village/`, and content-hashes both `voxelmorphism-<hash>.css` and `site-<hash>.css` (`generator/build.mjs`, linked by `generator/pages.mjs` with `immutable` caching in `static/_headers`).

The kit's stylesheet alone is the plain page, so every page reads without script.

- A part the site needs and the kit lacks goes into the kit, not into `static/site.css`.
- There is no `/voxelmorphism/` page: the kit's showcase desk left the site (hardware customization is the game studio's). `npm --prefix services/site run check` fails if the build writes the route, its twin, its files or its share card, or links to it.

The design rules live in [DESIGN.md](https://github.com/voxelwright/voxelwright/blob/main/DESIGN.md).

### The rack

Every blog page is built as one piece of rack hardware (`class="vx-rack"`, the kit's `hardware-page.css`). [generator/rack.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/site/generator/rack.mjs) writes the shell: the header with its lamps and Light knob, the side rail of sections, the finish strip and the search key. On a phone the rail becomes a row of chips, and a post gets a bar of octagonal keys. The parts come from the kit's `hardware-*.css`, the same sheets Studio and the game use.

- **The finish** is the kit's saved build (`vw.hwBuild`). The page is written in Obsidian & Walnut, and a small script at the top of the body puts on the saved one before anything is painted. The strip has four finishes, and the Light knob switches between Ceramic and the last dark one. The blog can wear all seven. The front page's Settings share the blog's storage, so a finish picked there is the blog's at once. The game on voxels.world is another site, and browsers keep each site's storage apart. So the finish goes along on the links between them, in the address's fragment (`#finish=atomic-jade.<when>`, `linkWithFinish` and `takeFinish` in the kit): from the **Blog** key in the game's Settings, and back on **Play now** and every other link to the game. The newest pick wins, and the fragment is taken off the address on arrival. A visitor who types the blog's address sees the finish last worn there (#2436).
- **Search** opens with `⌘K` or `Ctrl K` (`static/rack/palette.js`). It finds posts by any word in them, and also finishes and pages. The links to the page's Markdown twin, `llms.txt` and the Atom feed open the **export** window, which shows each file as published (`static/rack/export.js`).
- **Shortcuts** are etched on the caps they press (`corner` in `key()`), and the cap goes down when its key is pressed. They are left off phones.
- **The hero** on the list shows the contour map until a `hero.webp` (about 3.3:1) is put in `services/site/static/rack/`, with an optional `hero-phone.webp` (3:2) beside it. The build picks them up by name.
- **Picture viewers** in a post are one part, `static/viewer.js`. A post's own `compare.js` hands it the pictures and the choices, and it builds the banks of keys, the glass, the divider with its knurled grip, the readout, zoom and full screen. It works by drag, touch, pinch and keyboard, and answers the shortcuts etched on its caps for the viewer nearest the middle of the window. With `slices` it shows three pictures in one frame, cut on the slant (bands on a phone), and a press on one opens it to the whole frame. A choice with no picture stays in its bank, disabled, with the reason as its title.
- **Without script** the page is whole. Its keys are links, and what only a script can work (lamps, finishes, search) stays hidden until `html[data-js]` is set. `static/rack.js` works the rest and opens no WebGPU device: the parts are the kit's CSS.
- **Sound** is off until a reader turns on the Audio lamp. The keys then use the build's switch sound, which the kit synthesizes.

Page styles are split by page: `site.css` for the shell and the list, `post.css`, `about.css`, `fittings.css` and `rack/windows.css`. They hold layout only. Colours, shadows and lamps are the kit's.

The standalone home page (`base: "/"`, below) is the one page that still draws the kit's voxels. `static/site.js` starts them there. It calls `use()` with the renderer, or `use(null)` for a plain page, before the first `adopt()`, so a page never opens a second WebGPU device. `?view=2d`, reduced motion or no WebGPU keep it plain.

## The front page at /

On zahynailo.dev, `/` is San Francisco from Ina Coolbrith Park, with the site's links on signs in the city: FREE ROAM, BLOG and the four profiles. [generator/home.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/site/generator/home.mjs) writes the page, and it is whole without a script (#2288):

- **The still.** One AVIF picture of the view, taken by the view itself, fills the window. It is the night the live city opens at; an hour set on the time fader while the city loads shows the still nearest to it. The links lie over its signs by shares of the picture, so they fit at any size.
- **The fog.** Three banks of CSS fog lie over the still, thin out as the city loads and part round the pointer (`static/home/fog.js`). They are animated only by transforms and opacity. Reduced motion holds them still.
- **The meter.** While the city comes, a row of lamps in the dock at the bottom left says how far it is (`Loading city`), its next lamp beating. The fog lifts as soon as the city is shown. When the eggs and the radio are in too, the meter says `Ready`, and their keys take its place.
- **The controls.** A settings unit behind the gear (time, volume, picture quality, window glow, credits) and the radio, both made of the kit's hardware. `static/home/controls.js` works them.

`static/home/home.js` then brings in the live city, after the still has painted. It fetches `/view-<hash>.json`, imports the view that file names, and fades the canvas in once the live picture matches the still. Easter eggs and the radio load after that. `?view=2d`, reduced motion, Save-Data, forced colours or no WebGPU keep the still and ask for nothing of the engine. A view that fails, or a lost graphics device, goes back to the still.

**The sky.** The page is always at night: every visit opens at 21:30, whatever theme the system or the blog has, and there is no switch for it. The time fader moves the sun for that visit only and nothing is kept. The hours and their stills are in `static/home/sky.js`, and the live view opens at `OPENS_AT` in `places/sf/landing/sky.ts`. At night the city lights the sky at the horizon (`cityGlow`, on this page only).

**A press on the city.** With the city live, a press on a sign flies the eye up to it, and a card asks whether to open it in a new tab. Back, or Esc, flies back to the park. PLAY opens the game's tab at once. A press with Ctrl, Shift or the middle button is the browser's own. Until the city is live the signs are plain links. The eye goes at most half of the way and never nearer than 175 m, and its lens does the rest (`fly` in `landing/view.ts`), so the flight needs no more of the city than the park's view has. The links' layer lets every other press through to the canvas: the lit windows and the banner planes are the engine's own (`boards.ts`, `eggs-first.ts`).

**A video on the city.** A video egg plays on the towers' windows and, in the open sky between them, on a swarm of drones (`eggs-sky.ts`, drawn by the view as the game draws it). **Window glow** in the settings says what the windows beside the picture do: Ambient takes its light, EQ moves with its sound, Off dims them. The choice is kept under the game's own name for it (`village.windowEffect`), and the keys are there once the eggs are.

**The live view.** `engine/sf/build.mjs` bundles `games/voxels-world/places/sf/landing/view.ts` into `landing/`, next to the tiles it reads. It is the renderer, the near world, the far model's landing cut, the sky and the signs. It has no street life, traffic, physics, map or tools. The [landing folder](/deploy) reaches the site through [deploy/landing.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/landing.mjs), which copies the files beside the site's and names the view's record on `<html data-view>`. FREE ROAM opens [voxels.world](https://voxels.world/) in a new tab, straight on the map (`?first=1` keeps the first view there).

**One framing.** `engine/page/landing-view.ts` says what a window sees: an upright one the middle of the view, a wider one more to the sides, and past 2500 by 1080 the picture widens from its top. `static/home/home.css` lays out the still the same way.

**Taking the stills again.** Do this after any change to the city, the signs, the sky or the framing that shows in the view:

1. Build the landing: `node engine/sf/build.mjs --out <folder>` (a relative folder is counted from where you run it).
2. Take the pictures and the places of their signs: `node engine/heavy.mjs gpu --label stills -- node services/site/scripts/stills.mjs <folder>/landing`.
3. Look at them, then commit `services/site/static/home/stills/`. The upright ones are taken as a phone sees the city, whose BLOG sign has bigger letters.

**Checks.**

| Command | What it holds |
| --- | --- |
| `node games/voxels-world/test/landing-home.mjs` | Still and live view share a framing and a sky, the signs are in place, and no module of the game is in the view's code |
| `node engine/test/landing-front.mjs --site <folder>` | In a browser: the still paints first, the live city is the same picture on a desk, a wide window and a phone, the links stay on their signs, the sky is always the night's, the meter, a flight to a sign and its card, a press on a window and on a plane, a video on the windows and the drones, the window glow, a lost device and the plain fallbacks. The whole takes about six minutes; `--only video,youtube` runs the named parts |
| `npm --prefix services/site run check-home` | The page with no script, and `/lite/` |

Every deploy of zahynailo.dev runs `services/deploy/landing-check.mjs` on the assembled folder before the upload and on the live origin after it. The check follows every asset the view's code names, stylesheets included. It then asks for the release's manifest, the far model's landing cut and the bay's marks, kerbs and landmarks as `stored.ts` asks, and checks the eggs' lists. A miss fails the deploy, and after the upload it rolls the Worker back. `engine/test/landing-folder.mjs` checks the same layout without a build.

**Seeing it here.** `npm --prefix services/site run preview` builds the live city with the eggs' videos into `engine/dist-sf-home/` and serves the page with it at `http://localhost:4321/`; `-- --no-build` serves the last build again. `npm run dev` lays the live view over `/` when `engine/dist-sf/landing/` exists, and says so when only the still will show. `SITE_LANDING=<folder>` names another build, and the server stops if that folder has no live city. `SITE_LANDING=0` turns it off.

## The older landing

The older landing is a full-screen 3D view of San Francisco from Ina Coolbrith Park, with the site's menu as signs on real roofs. Its files are in `services/site/static/landing/`. The city model is an export of the [Ina place](https://github.com/voxelwright/voxelwright/tree/main/engine/landing/ina), refreshed by `site/scripts/landing/prepare.mjs`.

It is built only with `base: "/"`. The shipped site is mounted at `/blog/`, so this landing is not on zahynailo.dev; the front page above is. Its files are still published: the 404 page reuses its poster (`ina.webp`), and its sign painter draws the park sign on the share cards, over a photograph of the game's city at night (`services/site/scripts/cards/city.webp`).

It carries easter eggs: break the B off BLOG to leave LOG, IDDQD, the moon that changes size, the Konami code on the tow banner, "do a barrel roll", the Matrix ("neo" or a tap on a red tower light), and the Rickroll and Bad Apple!! on the city's windows. The two videos come from private media named by `VOXELWRIGHT_EGG_MEDIA`, and a build without it ships none. Each egg and its check are in [scripts/landing/README.md](https://github.com/voxelwright/voxelwright/blob/main/services/site/scripts/landing/README.md).

## Markdown by Accept header

`site/src/worker.mjs` answers `Accept: text/markdown` on page routes with the page's twin. It runs only under `npm --prefix services/site run dev`. The deployed zahynailo.dev has a Worker of its own, for the drafts editor and posts published since the last deploy (see [deploy](/deploy)); it does not negotiate. The `.md` addresses and alternate links work either way.

## Security headers

`static/_headers` sets these on every file of the origin, and `src/worker.mjs` sets the same (`SECURITY_HEADERS`) on what it answers, HTML and Markdown alike:

| Header | Value |
| --- | --- |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` |
| `X-Frame-Options` | `SAMEORIGIN` |
| `Content-Security-Policy` | `frame-ancestors 'self'; object-src 'none'; base-uri 'self'` |

The CSP limits framing, plugins and `<base>` only. It has no `script-src`, so the pages' inline scripts (the speculation rules, the early theme script) keep working; `test/security.test.mjs` checks both, and that the two lists agree.
