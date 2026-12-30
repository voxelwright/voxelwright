// The blog's shell and its parts: a page built as rack hardware (engine/kit/css/hardware-*.css).
//
// A header with two lamps, the Light knob and the engine's state; a side rail of note sections; a
// strip of finishes and the search key; then the page. On a phone the rail is a row of chips under
// the header, and a note gets a bar of octagonal keys. Everything here is links and words first:
// what only a script can do (lamps, finishes, search) is shown once a script has said it is there
// (html[data-js]). The Worker composes these pages too (live.mjs), so nothing here reads a file.
import { HARDWARE_BUILD_EVENT, HARDWARE_BUILD_KEY, HARDWARE_PICKED_KEY, HARDWARE_PRESETS, SWITCH_SOUNDS, resolveHardwareBuild } from "voxelmorphism/hardware-theme";
import { escapeHtml as e } from "../lib/html.ts";
import { blogPath, HOME, markdownTwin, postPath, sitePath, tagPath } from "../lib/paths.ts";
import type { SectionConfig, Site } from "./build.ts";
import type { Listing } from "./compose.ts";
import type { LayoutPage, Page } from "./pages.ts";
import type { Post } from "./posts.ts";
import type { Note } from "../static/rack/search.ts";

/** A rail section with the notes in it. */
export interface Section extends SectionConfig {
  posts: Post[];
}

/** A keycap's settings (`key`). */
export interface KeyOptions {
  href?: string;
  /** The shortcut etched on it. */
  corner?: string;
  main?: boolean;
  /** More attributes, already escaped. */
  attrs?: string;
  className?: string;
  /** A picture of a key, for a card that is itself the link. */
  plain?: boolean;
  off?: boolean;
}

export const WORLD_URL = "https://voxels.world";
const REPO_URL = "https://github.com/voxelwright/voxelwright";

/** The finishes on every page's strip, by the kit's preset. */
export const FINISHES: Record<string, string> = { "obsidian-walnut": "Obsidian", "atomic-purple": "Atomic Purple", "atomic-jade": "Atomic Jade", "glossy-white-ceramic": "Ceramic" };
/** The quick builds on Finish & Fittings: the strip's four and two more. */
const BUILDS: Record<string, string> = { "obsidian-walnut": "Obsidian", "atomic-purple": "Atomic Purple", "atomic-jade": "Atomic Jade", "bay-mist-horizon": "Bay Mist", "glossy-white-ceramic": "Ceramic", "carbon-low-pro": "Carbon" };

export const sectionPath = (base: string, slug: string) => sitePath(base, `/topics/${slug}/`);
export const fittingsPath = (base: string): string => sitePath(base, "/fittings/");
export const aboutPath = (base: string): string => sitePath(base, "/about/");

const has = (section: SectionConfig, post: Post) => post.tags.some((t) => section.tags.includes(t.toLowerCase()));
/** The rail's sections (site.config.mjs) with the notes whose tags put them there. */
export const sections = (site: Site, posts: Post[]): Section[] => (site.sections ?? []).map((s) => ({ ...s, posts: posts.filter((p) => has(s, p)) }));

// ---------------------------------------------------------------------------
// The build a page wears. The page is written in the default one; a saved one is put on by a script
// at the top of the body, before anything is painted.

const kebab = (key: string) => key.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
// The kit's types give every preset the default build's own values, hence the `as string` below.
const matFor = Object.fromEntries(Object.values(HARDWARE_PRESETS).map(({ build }) => [build.enclosure, (build.enclosure as string) === "jade-poly" ? "forest-weave" : build.deskMat]));
const standard = resolveHardwareBuild();
/** The default build as attributes, for the page's root. */
export const BUILD_ATTRS = Object.entries(standard).map(([k, v]) => ` data-vx-${kebab(k)}="${e(String(v))}"`).join("")
  + ` data-vx-mat="${matFor[standard.enclosure]}" style="--vx-craft-led:${standard.lightingColor};--vx-craft-brightness:${standard.lightingBrightness}"`;

// What each finish changes in the default build, for one that came on a link from the game (`linkWithFinish`): it is
// worn from the first paint here, and kept by static/rack.ts (`takeFinish`).
const changes = Object.fromEntries(Object.entries(HARDWARE_PRESETS).map(([id, { build }]) => [id, Object.fromEntries(Object.entries(build).filter(([k, v]) => v !== standard[k as keyof typeof standard]))]));

// Also run again when the page comes back from the back/forward cache, when one prepared ahead is
// opened, and when a finish is chosen here or in another tab, so no page shows an old finish.
export const WEAR = `<script>
{
  const r = document.documentElement, b = document.body, mats = ${JSON.stringify(matFor)}, finishes = ${JSON.stringify(changes)};
  r.dataset.js = "";
  if (/Mac|iPhone|iPad/.test(navigator.platform)) r.dataset.mac = "";
  const wear = () => {
    let c = null;
    try { c = JSON.parse(localStorage.getItem(${JSON.stringify(HARDWARE_BUILD_KEY)})); } catch {}
    const [, id, at] = /^#finish=([a-z-]+)\\.([0-9a-z]+)$/.exec(location.hash) ?? [];
    if (Object.hasOwn(finishes, id)) try {
      if (!c || (finishes[id].enclosure ?? ${JSON.stringify(standard.enclosure)}) !== c.enclosure && parseInt(at, 36) > Number(localStorage.getItem(${JSON.stringify(HARDWARE_PICKED_KEY)}))) c = finishes[id];
    } catch { c = finishes[id]; }
    c = { ...${JSON.stringify(standard)}, ...(c && typeof c === "object" ? c : null) };
    if (!Object.hasOwn(mats, c.enclosure)) c.enclosure = ${JSON.stringify(standard.enclosure)};
    for (const k in c) b.setAttribute("data-vx-" + k.replace(/[^a-z]/gi, "").replace(/[A-Z]/g, (l) => "-" + l.toLowerCase()), c[k]);
    b.setAttribute("data-vx-mat", c.syncMatToEnclosure ? mats[c.enclosure] : c.deskMat);
    b.style.setProperty("--vx-craft-led", c.lightingColor);
    b.style.setProperty("--vx-craft-brightness", c.lightingBrightness);
    r.dataset.theme = c.enclosure === "glazed-ceramic" ? "light" : "dark";
  };
  wear();
  addEventListener("pageshow", (e) => { if (e.persisted) wear(); });
  document.addEventListener("prerenderingchange", wear, { once: true });
  addEventListener("storage", (e) => { if (e.key === ${JSON.stringify(HARDWARE_BUILD_KEY)} || e.key === null) wear(); });
  addEventListener(${JSON.stringify(HARDWARE_BUILD_EVENT)}, wear);
}
</script>`;

// ---------------------------------------------------------------------------
// Parts

/**
 * A keycap: a link with href, else a button. `corner` is the shortcut etched on it; what it does
 * is static/rack.ts's (data-press), or the bench's for Space. A key with neither is a picture of one, for a card that is
 * itself the link.
 */
export function key(label: string, { href, corner, main = false, attrs = "", className = "", plain = false, off = false }: KeyOptions = {}): string {
  const cap = `<span class="vx-craft-cap">${corner ? `<span class="vx-craft-corner" aria-hidden="true">${e(corner)}</span>` : ""}<span class="vx-craft-legend">${label}</span></span>`;
  const kind = main ? ' data-vx-kind="main"' : "";
  const press = corner && !plain ? `${corner === "Space" ? "" : ` data-press="${e(corner)}"`} aria-keyshortcuts="${e(corner === "Esc" ? "Escape" : corner)}"` : "";
  if (off) return `<span class="vx-craft-key" aria-disabled="true"${attrs ? " " + attrs : ""}>${cap}</span>`;
  if (plain) return `<span class="vx-craft-key"${kind} aria-hidden="true"${attrs ? " " + attrs : ""}>${cap}</span>`;
  if (href) return `<a class="vx-craft-key"${kind} href="${e(href)}"${press}${attrs ? " " + attrs : ""}>${cap}</a>`;
  return `<button class="vx-craft-key${className ? " " + className : ""}"${kind} type="button"${press}${attrs ? " " + attrs : ""}>${cap}</button>`;
}

const away = 'rel="noopener"';
const arrow = '<span aria-hidden="true"> ↗</span>';

/** A module with a title and an optional pill at the end of its head. */
export function moduleHtml(title: string, body: string, { pill = "", id = "", className = "" }: { id?: string; className?: string; pill?: string } = {}): string {
  return `<section class="vx-craft-module rack-module${className ? " " + className : ""}"${id ? ` aria-labelledby="${id}"` : ""}>
<header class="rack-module-head"><h2 class="vx-craft-title"${id ? ` id="${id}"` : ""}>${e(title)}</h2>${pill ? `<span class="vx-craft-tag">${e(pill)}</span>` : ""}</header>
${body}
</section>`;
}

const lampPart = '<span class="vx-craft-dome" aria-hidden="true"><i></i></span>';

function header(page: LayoutPage, site: Site) {
  const blog = blogPath(site.base);
  return `<header class="vx-craft-bar site-bar">
<div class="rack-brand">
<span class="vx-craft-badge" aria-hidden="true"><img src="${sitePath(site.base, "/rack/earth.webp")}" width="112" height="112" alt=""></span>
<div><p class="rack-name"><a href="${HOME}">${e(site.title)}</a> <span aria-hidden="true">/</span> <a href="${blog}"${page.path === blog ? ' aria-current="page"' : ""}>Blog</a></p>
<p class="rack-host">${e(new URL(site.origin).host)}</p></div>
</div>
<div class="rack-controls" data-live>
<span class="vx-craft-lamp rack-webgpu" role="img" aria-label="WebGPU: not checked yet">${lampPart}<span aria-hidden="true">WebGPU</span></span>
<button class="vx-craft-lamp rack-audio" type="button" aria-pressed="false" title="Switch sounds">${lampPart}<span>Audio</span></button>
<button class="vx-craft-lamp rack-light" type="button" aria-pressed="false" title="Light or dark finish"><span class="vx-craft-knob-mount" aria-hidden="true"><span class="vx-craft-dial-face"></span><span class="vx-craft-knob"></span></span><span>Light</span></button>
<span class="vx-craft-state rack-engine">Hardware engine <span aria-hidden="true">·</span> <span class="rack-engine-word">checking</span></span>
<button class="rack-find-small vx-craft-lamp" type="button" data-open="palette" aria-haspopup="dialog" aria-label="Search notes">${FIND}</button>
</div>
</header>`;
}
const FIND = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/></svg>';

function rail(page: LayoutPage, site: Site, all: Listing) {
  // a base given is a path given, hence the `!` on blogPath below
  const { base } = site;
  const link = (href: string, label: string, count: number, current: string) =>
    `<li><a class="vx-craft-link" href="${href}"${current ? ` aria-current="${current}"` : ""}><span>${e(label)}</span>${count ? `<span class="vx-craft-count">${count}<span class="aloud"> ${count === 1 ? "note" : "notes"}</span></span>` : ""}</a></li>`;
  const here = (href: string) => (page.path === href ? "page" : "");
  const inNotes = ["post", "tag", "tags"].includes(page.kind) ? "true" : "";
  return `<nav class="rack-rail" aria-label="Blog">
<ul>
${link(blogPath(base), "All Notes", all.posts.length, here(blogPath(base)) || inNotes)}
${all.sections.map((s) => link(sectionPath(base, s.slug), s.name, s.posts.length, here(sectionPath(base, s.slug)))).join("\n")}
</ul>
<ul class="rack-rail-more">
${link(fittingsPath(base), "Finish & Fittings", 0, here(fittingsPath(base)))}
${link(aboutPath(base), "About", 0, here(aboutPath(base)))}
</ul>
</nav>`;
}

/** The page's words elsewhere: its Markdown twin, the index for agents, the feed, the tags. */
function foot(site: Site, twin: string | null) {
  const at = (p: string) => sitePath(site.base, p);
  return `<footer class="site-foot">
<ul aria-label="This page for machines">
${twin ? `<li><a href="${e(twin)}" data-export="markdown">Markdown${arrow}</a></li>\n` : ""}<li><a href="${at("/llms.txt")}" data-export="llms">llms.txt${arrow}</a></li>
<li><a href="${at("/feed.xml")}" data-export="atom">Atom${arrow}</a></li>
<li><a href="${at("/tags/")}">Tags</a></li>
</ul>
<p>${e(new URL(site.origin).host)} © ${new Date().getUTCFullYear()}</p>
</footer>`;
}

const finishKeys = () => Object.entries(FINISHES).map(([id, label], i) => `<button class="vx-craft-seg" type="button" data-finish value="${id}" aria-pressed="${i === 0}">${label}</button>`).join("");

const tools = (page: LayoutPage) => page.kind === "fittings" ? "" : `<div class="rack-tools" data-live>
<div class="rack-finishes"><span class="vx-craft-label" id="finish-label">Hardware finish:</span>
<div class="vx-craft-strip" role="group" aria-labelledby="finish-label">${finishKeys()}</div></div>
<button class="rack-find vx-craft-well" type="button" data-open="palette" aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K"><kbd><span class="on-mac">⌘K</span><span class="on-pc">Ctrl K</span></kbd><span>Search notes…</span></button>
</div>`;

// A note's keys under the thumb. "3D" is the city; the finishes open above the bar.
function dock(site: Site, page: LayoutPage) {
  const oct = (label: string, name: string, href: string | undefined, lit?: boolean) => (href
    ? `<li><a class="vx-craft-octagon" href="${e(href)}"${lit ? " data-lit" : ""} aria-label="${e(name)}"><span>${label}</span></a></li>`
    : `<li><span class="vx-craft-octagon" aria-disabled="true"><span>${label}</span></span></li>`);
  return `<nav class="rack-dock" aria-label="Note keys">
<ul>
${oct("Prev", "Previous note", page.newer)}
${oct("Index", "All notes", blogPath(site.base), true)}
${oct("3D", "Play in the 3D city", WORLD_URL, true)}
<li data-live><button class="vx-craft-octagon" type="button" popovertarget="finish-sheet" aria-label="Hardware finish"><span>Finish</span></button></li>
</ul>
</nav>
<div class="vx-craft-toast rack-sheet" id="finish-sheet" popover><div>
<p class="vx-craft-label" id="sheet-label">Hardware finish</p>
<div class="rack-sheet-keys" role="group" aria-labelledby="sheet-label">${finishKeys()}</div>
<p><a href="${fittingsPath(site.base)}">All fittings</a></p>
</div></div>`;
}

/** The body of a blog page, from the rack's header to its foot. */
export function shell(page: LayoutPage, site: Site, all: Listing): string {
  const twin = markdownTwin(page.path, site.base);
  // the 404 page is a picture with a sign in it: the header, and nothing beside the picture
  if (page.kind === "not-found") return `${header(page, site)}
<main id="main" tabindex="-1">
${page.html}
</main>
${foot(site, twin)}`;
  return `${header(page, site)}
<div class="rack-body">
${rail(page, site, all)}
<main id="main" tabindex="-1">
${tools(page)}
${page.html}
</main>
${foot(site, twin)}
</div>${page.kind === "post" ? "\n" + dock(site, page) : ""}`;
}

// ---------------------------------------------------------------------------
// Notes

export const minutesOf = (post: Post): number => Math.max(1, Math.round(post.body.trim().split(/\s+/).length / 220));
export const cardDate = (iso: string): string => new Date(iso + "T00:00:00Z").toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

/** Notes as bolted cards. The whole card is the title's link; its key shows which number opens it. */
export function noteCards(posts: Post[], base: string, { heading = "h2" }: { heading?: string } = {}): string {
  return `<ol class="note-cards" role="list">
${posts.map((p, i) => `<li class="vx-craft-module note-card">
<${heading} class="note-title"><a href="${postPath(base, p.slug)}"${i < 9 ? ` data-press="${i + 1}" aria-keyshortcuts="${i + 1}"` : ""}>${e(p.title)}</a></${heading}>
<p class="vx-craft-label note-kicker">${[...(p.draft ? ['<span class="vx-badge">Draft</span>'] : []), ...(p.tags.length ? [e(p.tags.join(", "))] : []), `${minutesOf(p)} min read`].join(" · ")}</p>
${p.summary ? `<p class="note-summary">${e(p.summary)}</p>` : ""}
<div class="vx-craft-meter note-read" data-read="${e(p.slug)}" data-live role="img" aria-label="Not read yet">${"<i></i>".repeat(12)}</div>
<div class="note-foot"><time class="vx-craft-label" datetime="${p.date}">${cardDate(p.date)}</time>${key("Read", { corner: i < 9 ? String(i + 1) : "", plain: true })}</div>
</li>`).join("\n")}
</ol>`;
}

// The hero's picture is the owner's to give: static/rack/hero.webp (about 3.3 to 1), with
// hero-phone.webp (3 to 2) beside it for a narrow screen. Until there is one the window shows a
// contour map drawn in CSS (static/site.css), and nothing stands in for the picture. The build says
// which of the two files there are (`site.rackPictures`).
function heroPicture(site: Site) {
  const there = site.rackPictures ?? [];
  if (!there.includes("hero.webp")) return "";
  const at = (p: string) => sitePath(site.base, "/rack/" + p);
  const phone = there.includes("hero-phone.webp") ? `<source media="(max-width: 45rem)" srcset="${at("hero-phone.webp")}">` : "";
  return `<picture>${phone}<img src="${at("hero.webp")}" alt="${e(site.heroAlt ?? "Voxel San Francisco")}" fetchpriority="high"></picture>\n`;
}

export function hero(site: Site): string {
  const picture = heroPicture(site);
  return `<section class="vx-craft-cheeks rack-hero" aria-labelledby="hero-title">
<div class="vx-craft-window${picture ? "" : " rack-hero-map"}">
${picture}<div class="rack-hero-words">
<div><p class="rack-hero-place"><span>37.800° N · 122.410° W</span> · North Beach</p>
<h1 class="page-title" id="hero-title">Engineering Notes from Voxelwright</h1>
<p class="rack-hero-lead">${e(site.blogLead)}</p></div>
${key("Play now", { href: WORLD_URL, corner: "P", main: true, attrs: away })}
</div>
</div>
</section>`;
}

// ---------------------------------------------------------------------------
// About

const SPECS = [
  ["World", "155 km² SF"],
  ["Voxel scale", "10 cm / 2.5 cm"],
  ["Pacing", "60 fps target"],
  ["iOS ceiling", "2,048 MB"],
];
const TREE = [
  ["engine/", "The Rust and WebAssembly core, the WebGPU renderer and the hardware UI kit"],
  ["kits/", "Parts any world can use: vehicles, characters, combat, weather and the open world"],
  ["games/voxels-world/", "The San Francisco world and its catalog"],
];
const ABOUT = "Indie game developer and systems engineer building Voxelwright (MPL-2.0) and voxels.world: a custom Rust, WebAssembly and WebGPU engine that streams 155 km² of voxel San Francisco in desktop and mobile browsers.";

export function aboutPage(site: Site): Page {
  const links: [name: string, url: string, rel?: string][] = [
    ["voxels.world", WORLD_URL],
    ["GitHub", REPO_URL],
    ...(site.links ?? []).filter((l) => l.name !== "GitHub").map((l): [string, string, string] => [l.name, l.url, "me"]),
    ["Atom feed", sitePath(site.base, "/feed.xml")],
  ];
  const html = `<h1 class="aloud">About</h1>
${moduleHtml(`Author · ${site.author}`, `<p class="about-words">${e(ABOUT)}</p>
<dl class="vx-craft-well about-specs">${SPECS.map(([name, value]) => `<div class="vx-craft-module"><dt class="vx-craft-label">${name}</dt><dd class="vx-craft-value">${value}</dd></div>`).join("")}</dl>`, { id: "about-author", pill: "San Francisco, CA" })}
<div class="about-pair">
${moduleHtml("Monorepo architecture", `<dl class="about-tree">${TREE.map(([name, what]) => `<div class="vx-craft-well"><dt>${name}</dt><dd>${e(what)}</dd></div>`).join("")}</dl>`, { id: "about-tree" })}
${moduleHtml("Links & feeds", `<ul class="about-links">${links.map(([name, url, rel], i) => `<li>${key(e(name) + (url.startsWith("/") ? "" : arrow), { href: url, corner: String(i + 1), attrs: rel ? `rel="${rel} noopener"` : away })}</li>`).join("")}<li>${key("Play now", { href: WORLD_URL, corner: "P", main: true, attrs: away })}</li></ul>`, { id: "about-links" })}
</div>`;
  return {
    path: aboutPath(site.base), kind: "about", stylesheets: ["/about.css"], title: "About", description: ABOUT, html,
    markdown: `# About ${site.author}\n\n${ABOUT}\n\n${SPECS.map(([n, v]) => `- ${n}: ${v}`).join("\n")}\n\n## Monorepo architecture\n\n${TREE.map(([n, w]) => `- \`${n}\`: ${w}`).join("\n")}\n\n## Links\n\n${links.map(([n, u]) => `- [${n}](${u.startsWith("/") ? site.origin + u : u})`).join("\n")}\n`,
  };
}

// ---------------------------------------------------------------------------
// Finish & Fittings: the studio's bench (services/deploy/finish-page.ts) as a page of the blog.
// static/fittings.ts tries a build on; Apply saves it for every page.

const ENCLOSURES: Record<string, string> = { "walnut-bronze": "Walnut", "graphite-walnut": "Graphite", "forged-carbon": "Carbon", "glazed-ceramic": "Ceramic", "jade-poly": "Atomic Jade", "purple-poly": "Atomic Purple" };
const CAPS: Record<string, string> = { "sculpted-pbt": "Opaque PBT", "ridgeline-pbt": "Ridgeline PBT", "clear-poly": "Clear Poly", "frosted-purple": "Frosted Color" };
const LENSES: Record<string, string> = { "#FF4726": "Vermilion", "#FF9E3B": "Amber", "#38DB92": "Emerald", "#4BE8FF": "Ice Cyan", "#A978FF": "Violet", "#EC75BB": "Prism" };
const PRISM = "#EC75BB";
const MATS: Record<string, string> = { "dark-weave": "Dark Weave", "sf-topo": "SF Topo", oatmeal: "Oatmeal", "dove-felt": "Dove Felt", plum: "Plum" };
const LAMPS = [["Amber", "#c47c3c"], ["Tide", "#3a95ac"], ["Lilac", "#aa86c9"], ["Ember", "#da5b35"]];

export function fittingsPage(site: Site): Page {
  const chip = (id: string) => `<span class="vx-craft-swatch-bore"><i data-sample="${id}"></i></span>`;
  const lens = (id: string) => `<span class="vx-craft-dome"${id === PRISM ? " data-prism" : ""} style="--vx-lamp:${id}"><i></i></span>`;
  const swatches = (field: string, items: Record<string, string>, face = chip) => Object.entries(items).map(([id, label]) => `<button class="vx-craft-swatch" type="button" data-field="${field}" value="${id}" aria-pressed="false">${face(id)}<span>${label}</span></button>`).join("");
  const led = '<i class="vx-craft-led" aria-hidden="true"></i>';
  const capKey = (label: string, attrs: string) => `<button class="vx-craft-key" type="button" ${attrs}><span class="vx-craft-cap"><span class="vx-craft-legend">${label}</span></span>${led}</button>`;
  const etched = (arrow: string) => `<kbd aria-hidden="true">${arrow}</kbd>`;
  const group = (id: string, title: string, body: string, end = `<output data-read="${id}"></output>`) => `<section aria-labelledby="fit-${id}"><header><h2 id="fit-${id}">${title}</h2>${end}</header>
${body}</section>`;
  const html = `<div class="fittings">
<header class="fit-intro">
<h1 class="page-title">Finish &amp; Fittings</h1>
<p>Customize your hardware kit. Every page here follows your build.</p>
<noscript><p>Trying on a build needs JavaScript. The blog reads the same without it.</p></noscript>
<div class="vx-craft-strip fit-builds" role="group" aria-label="Quick builds" data-live>${Object.entries(BUILDS).map(([id, label]) => `<button class="vx-craft-seg fit-build" type="button" data-preset="${id}" aria-pressed="false"><i data-sample="${HARDWARE_PRESETS[id as keyof typeof HARDWARE_PRESETS].build.enclosure}"></i>${label}</button>`).join("")}</div>
</header>
<section class="fit-stage" aria-label="Preview">
<div class="vx-craft-mat fit-mat">
<div class="vx-craft-deck fit-desk"><div class="vx-craft-plate fit-face">
<div class="fit-face-head"><strong>Signal Desk · SD-01</strong>${key("Scan", { corner: "Space", attrs: 'id="scan" data-vx-kind="alt"' })}</div>
<div class="fit-instrument">
<div class="vx-craft-display fit-scope"><p><span>Field scope / 01</span><span data-lamp-name>Amber</span></p>
<svg viewBox="0 0 300 68" preserveAspectRatio="none" aria-hidden="true"><g data-traces></g></svg>
<p><span>Contour</span><output data-contour>46</output></p></div>
<label class="fit-dial"><span class="fit-dial-row">${etched("←")}<span class="vx-craft-range vx-craft-dial"><input type="range" min="0" max="100" value="80" data-light aria-label="Case light"><span class="vx-craft-dial-face"></span><span class="vx-craft-dial-well"><span class="vx-craft-knob"></span></span></span>${etched("→")}</span><span class="vx-craft-label">Light <output data-percent>80%</output></span></label>
</div>
<div class="fit-fader"><span class="vx-craft-label" id="contour-name">Contour</span><span class="vx-craft-range" style="--vx-craft-ticks:20"><input id="contour" type="range" min="0" max="100" value="46" aria-labelledby="contour-name"><span class="vx-craft-scale" aria-hidden="true"></span><span class="vx-craft-track"><span class="vx-craft-fader-thumb"></span></span></span></div>
<div class="fit-lamps" role="group" aria-label="Trace colour">${LAMPS.map(([label, colour], i) => capKey(label, `data-lamp="${i}" data-cap style="--cap:${colour}" aria-pressed="${i === 0}"`)).join("")}</div>
</div></div>
</div>
</section>
<section class="vx-craft-module fit-inspector" aria-label="Fittings" data-live>
${group("enclosure", "Enclosure", `<div class="swatches" data-across="3">${swatches("enclosure", ENCLOSURES)}</div>`)}
${group("keycapMaterial", "Keycaps", `<div class="swatches" data-across="4">${swatches("keycapMaterial", CAPS)}</div>`)}
${group("lightingMode", "Case lighting", `<div class="vx-craft-strip fit-modes">${["Off", "Steady", "Spectrum"].map((m) => `<button class="vx-craft-seg" type="button" data-field="lightingMode" value="${m.toLowerCase()}" aria-pressed="false">${m}</button>`).join("")}</div>
<div class="swatches fit-lenses" data-across="6">${swatches("lightingColor", LENSES, lens)}</div>`)}
${group("deskMat", "Desk mat", `<div class="swatches" data-across="5">${swatches("deskMat", MATS)}</div>`, `<label class="vx-craft-toggle"><input id="match" type="checkbox" role="switch" checked>Match enclosure<span class="vx-craft-toggle-slot"><span class="vx-craft-paddle"><i class="vx-craft-led"></i></span></span></label>`)}
<footer class="fit-apply">
<label><span class="vx-craft-label">Switch sound</span><span class="vx-craft-picker"><select class="vx-craft-well" id="switch-sound">${Object.entries(SWITCH_SOUNDS).map(([id, name]) => `<option value="${id}">${name}</option>`).join("")}</select></span></label>
${key("Listen", { className: "fit-hear audition" })}
${key("Apply to workspace", { main: true, attrs: 'id="apply"' })}
<p id="result" role="status"></p>
</footer>
</section>
</div>`;
  return {
    path: fittingsPath(site.base), kind: "fittings", title: "Finish & Fittings",
    description: "Try enclosures, keycaps, case lighting and desk mats on the blog’s hardware, and keep the build you like.",
    script: "/fittings.js", stylesheets: ["/fittings.css"], html,
    markdown: `# Finish & Fittings\n\nThe page where you choose the hardware this blog is drawn as. It needs a browser with JavaScript.\n\n- Quick builds: ${Object.values(BUILDS).join(", ")}\n- Enclosures: ${Object.values(ENCLOSURES).join(", ")}\n- Keycaps: ${Object.values(CAPS).join(", ")}\n- Case lighting: off, steady or spectrum, in ${Object.values(LENSES).join(", ")}\n- Desk mats: ${Object.values(MATS).join(", ")}\n- Switch sounds: ${Object.values(SWITCH_SOUNDS).join(", ")}\n`,
  };
}

// ---------------------------------------------------------------------------

/** What the palette searches (static/rack/palette.ts): every note's words, asked for on first use. */
export function notesJson(site: Site, posts: Post[]): string {
  const words = (body: string) => body
    .replace(/<!--[\s\S]*?-->|<script[\s\S]*?<\/script>|<[^>]+>/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_#>|]+|^\s*[-:]+\s*$/gm, " ")
    .replace(/\s+/g, " ").trim();
  return JSON.stringify(posts.map((p): Note => ({ title: p.title, url: postPath(site.base, p.slug), summary: p.summary, tags: p.tags, date: cardDate(p.date), minutes: minutesOf(p), text: words(p.body) })));
}

export const tagLinks = (site: Site, post: Post): string => post.tags.map((t) => `<a href="${tagPath(site.base, t)}">${e(t)}</a>`).join(", ");
