// Every page as a pair: HTML for people and Markdown for agents.
// Each function returns { path, kind, title, description, html, markdown }.
//
// The HTML is built from Voxelmorphism, the Village kit installed as an npm dependency. The blog's
// pages are its hardware rack (generator/rack.ts): a bolted header, a side rail and modules, in the
// finish the reader chose, and an article is the kit's prose. static/site.css lays these out and
// holds no colours of its own; static/rack.js works the keys. The landing (base: "/") keeps the
// kit's navbar and static/site.js, which starts its voxels.
import { escapeHtml as e } from "../lib/html.ts";
import { BUILD_ATTRS, WEAR, cardDate, hero, key, minutesOf, moduleHtml, noteCards, sectionPath, shell, tagLinks } from "./rack.ts";
import { markdownTwin, postPath, tagPath, sitePath, blogPath, isMounted, HOME } from "../lib/paths.ts";
import type { Site } from "./build.ts";
import type { Listing, Tag } from "./compose.ts";
import type { Hero, Post } from "./posts.ts";
import type { Section } from "./rack.ts";
import type { Rendered } from "./render.ts";

/** A page as the layout reads it. The 404 page has no Markdown twin, so no `markdown`. */
export interface LayoutPage {
  /** Its address, which ends in "/" (the 404 page's does not). */
  path: string;
  /** Which sort of page it is: the layout, the share card and the lists go by it. */
  kind: string;
  title: string;
  description: string;
  html: string;
  markdown?: string;
  /** Sheets of its own, by address in the site's tree. */
  stylesheets?: string[];
  /** A script of its own, by address in the site's tree. */
  script?: string;
  /** The picture a link to it shows in place of a share card. */
  hero?: Hero | null;
  /** True for a post published before its card was painted. */
  noCard?: boolean;
  /** The addresses of the notes beside a post, "" for none. */
  newer?: string;
  older?: string;
}

/** One page of the site, as HTML for people and as Markdown for agents. */
export interface Page extends LayoutPage {
  markdown: string;
}

/** What a list of pages needs of one that may not be a whole `Page`. */
export type PageAddress = Pick<Page, "path" | "description">;

export interface LayoutOptions {
  /** Add the live-reload script. */
  dev?: boolean;
  /** The kit's sheet, as the build named it. */
  kitCss?: string;
  siteCss?: string;
  /** What the rail counts. */
  all?: Listing;
}

// in the site's own tree; sitePath puts it under the base
export const KIT = "/vendor/village/kit";
// The instrument every page is fitted as: a walnut case and Ridgeline caps.
// At night (the system's setting or the Lights key) the same case has its lights down.
const FITTING = { shell: "walnut", caps: "field", profile: "high", rail: "steady" };

const nav = (base: string) => [
  { href: blogPath(base), label: "Blog" },
];

function navbar(page: LayoutPage, site: Site) {
  const links = nav(site.base).map(({ href, label }) => `<a href="${href}"${page.path === href ? ' aria-current="page"' : ""}>${label}</a>`);
  // the name goes home: the landing, or the app that owns "/" when the site is mounted below it
  return `<header class="vx-card vx-navbar-surface site-bar" data-vx-bolts="none">
<div class="vx-navbar">
<a class="vx-navbar-brand" href="${HOME}">${e(site.title)}</a>
<button class="vx-button vx-navbar-key" type="button" aria-expanded="false" aria-controls="site-links">Menu</button>
<div class="vx-navbar-fold" id="site-links">
<nav class="vx-nav" data-vx-mark="groove" aria-label="Site">${links.join("")}</nav>
<button class="vx-toggle-button site-lights" type="button" aria-pressed="false" hidden>Night</button>
</div>
</div>
</header>`;
}

function footer(page: LayoutPage, site: Site, twin: string | null) {
  const own = [
    twin && `<li><a href="${e(twin)}">This page as Markdown</a></li>`,
    `<li><a href="${sitePath(site.base, "/llms.txt")}">llms.txt</a></li>`,
    `<li><a href="${sitePath(site.base, "/feed.xml")}">Atom feed</a></li>`,
    `<li><a class="site-view" href="?view=2d" hidden>Plain page</a></li>`,
  ].filter(Boolean);
  const elsewhere = site.links?.length
    ? `<ul aria-label="Elsewhere">${site.links.map((l) => `<li><a href="${e(l.url)}" rel="me">${e(l.name)}</a></li>`).join("")}</ul>`
    : "";
  return `<footer class="vx-page-foot site-foot">
<ul aria-label="This site">${own.join("")}</ul>
${elsewhere}
</footer>`;
}

/** `all` is what the rail counts: { posts, sections } of the build ([] for a page made alone). */
export function layout(page: LayoutPage, site: Site, { dev, kitCss = "voxelmorphism.css", siteCss = "site.css", all = { posts: [], sections: [] } }: LayoutOptions = {}): string {
  const at = (p: string) => sitePath(site.base, p);
  const twin = markdownTwin(page.path, site.base);
  const canonical = site.origin + page.path;
  const home = page.kind === "home";
  const fitted = home ? ` data-vx-look="lit"${Object.entries(FITTING).map(([k, v]) => ` data-${k}="${v}"`).join("")}` : ' data-theme="dark"';
  return `<!doctype html>
<html lang="${e(site.language)}"${fitted}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(page.path === "/" ? site.title : `${page.title} · ${site.title}`)}</title>
<meta name="description" content="${e(page.description || site.description)}">
<meta name="color-scheme" content="light dark">
${shareMeta(page, site)}
${twin ? `<link rel="canonical" href="${e(canonical)}">
<link rel="alternate" type="text/markdown" href="${e(twin)}" title="This page as Markdown">` : ""}
<link rel="alternate" type="application/atom+xml" href="${at("/feed.xml")}" title="${e(site.title)}">
<link rel="icon" href="${at("/favicon.svg")}" type="image/svg+xml">
<link rel="stylesheet" href="${at(KIT)}/${kitCss}">
<link rel="stylesheet" href="${at(`/${siteCss}`)}">
${(page.stylesheets ?? []).map((href) => `<link rel="stylesheet" href="${e(at(href))}">`).join("\n")}
${home ? EARLY : ""}${CLEAR_REALM_KEY}${between(site.base, home)}${speculation(site.base)}</head>
${home ? `<body class="vx-page" data-page="home"${page.script ? ' data-boot="page"' : ""}>
<a class="skip" href="/?view=2d#main">Plain page</a>
<div class="vx-page-column">
${navbar(page, site)}
<main id="main" tabindex="-1">
${support(site.base)}${page.html}
</main>
${footer(page, site, twin)}
</div>
<script type="module" src="${at(page.script ?? "/site.js")}"></script>` : `<body class="vx-rack" data-page="${page.kind}" data-base="${e(site.base)}" data-vx-surface="hardware"${BUILD_ATTRS}>
${WEAR}
<a class="skip" href="#main">Skip to content</a>
${shell(page, site, all)}
<script type="module" src="${at("/rack.js")}"></script>${page.script ? `\n<script type="module" src="${at(page.script)}"></script>` : ""}`}
${dev ? DEV_RELOAD : ""}</body>
</html>
`;
}

// The support character lives on the home page, in the city and on the plain page alike.
const support = (base: string) => `<span id="support-dock" aria-hidden="true"></span>
<support-button version="instrument" dock="support-dock"></support-button>
<script type="module" src="${sitePath(base, "/support/support-button.js")}"></script>
`;

// The city's "SF now" sky (engine/page/modes.ts, #524) as the site's night: "dark" while the sun
// is under San Francisco's horizon, else "light". The sun as games/voxels-world/places/sf/almanac.ts reckons it
// (Meeus, as suncalc has it), small enough to sit in the head of every page.
export const SF_NIGHT = `(() => { const R = Math.PI / 180, d = Date.now() / 864e5 - 10957.5, m = R * (357.5291 + 0.98560028 * d), l = m + R * (1.9148 * Math.sin(m) + 0.02 * Math.sin(2 * m) + 0.0003 * Math.sin(3 * m) + 102.9372) + Math.PI, e = R * 23.4397, dec = Math.asin(Math.sin(e) * Math.sin(l)), h = R * (280.16 + 360.9856235 * d - 122.4194) - Math.atan2(Math.sin(l) * Math.cos(e), Math.cos(l)), f = R * 37.7749; return Math.sin(f) * Math.sin(dec) + Math.cos(f) * Math.cos(dec) * Math.cos(h) < 0 ? "dark" : "light"; })()`;

// Before the first paint: the Night key's saved choice (or the city's "SF now"), and whether the
// page stays plain, so neither the colours nor the controls change under the reader.
const EARLY = `<script>
{
  const r = document.documentElement, q = new URLSearchParams(location.search).get("view");
  let t = null, p = null;
  try { t = localStorage.getItem("vx-sky") === "sf" ? ${SF_NIGHT} : localStorage.getItem("vx-theme"); p = localStorage.getItem("vx-plain"); } catch {}
  if (t === "dark" || t === "light") r.dataset.theme = t;
  // The home page is always the full-screen city; only its plain address (?view=2d) is plain.
  // Reduced motion, forced colours and Save-Data get the city's still (static/landing/home.js).
  if (location.pathname === "/") {
    if (q === "2d") r.setAttribute("data-vx-plain", "");
    else r.dataset.city = "";
  } else {
    // every other page: the saved choice, then the address, then reduced motion, forced colours
    // or Save-Data (static/site.js)
    const calm = ["(prefers-reduced-motion: reduce)", "(forced-colors: active)"].some((m) => matchMedia(m).matches) || navigator.connection?.saveData;
    if (p === "1" || q === "2d" || (q !== "3d" && calm)) r.setAttribute("data-vx-plain", "");
  }
}
</script>
`;

// Clears any AI provider key left in localStorage when zahynailo.dev served the SF realm.
export const CLEAR_REALM_KEY = `<script>try{localStorage.removeItem("village.ai")}catch{}</script>\n`;

// ---------------------------------------------------------------------------
// Share cards: what a link to a page shows on X, LinkedIn, iMessage, Slack and Discord. A card is
// the city with the page's title on the park sign, painted by `npm run cards` (scripts/cards.ts)
// into static/og/. A post that opens with a picture shows that picture instead (heroPicture in
// lib/picture.ts), so it needs no card. Otherwise which card a page has depends on its kind, never on
// which files exist, so `npm run check` can fail when a page links a card that isn't there.

export const CARD = { width: 1200, height: 630 };
const HOME_CARD = "/og/home.png";
const OWN_CARDS: Record<string, string> = { home: HOME_CARD, blog: "/og/blog.png", tags: "/og/tags.png" };

/**
 * The page's own card, or null when it shows its hero, or the home card (tags, 404, features, draft posts,
 * and a post published live before its card was painted: `noCard`, live.mjs).
 * A path in the site's own tree (static/og/), the same wherever the site is mounted.
 */
export function shareCard(page: LayoutPage): string | null {
  if (page.hero || page.noCard) return null;
  // a draft's Markdown twin says so in its front matter (postPage), and every post has one
  if (page.kind === "post") return /^draft: true$/m.test(page.markdown!) ? null : `/og/blog/${page.path.split("/").at(-2)}.png`;
  return OWN_CARDS[page.kind] ?? null;
}

/** Open Graph and Twitter tags, every URL absolute from site.origin. */
export function shareMeta(page: LayoutPage, site: Site): string {
  const own = shareCard(page);
  const picture = page.hero;
  const image = site.origin + (picture ? page.path + encodeURIComponent(picture.name).replaceAll("%2F", "/") : sitePath(site.base, own ?? HOME_CARD));
  const title = page.kind === "home" ? site.title : page.title;
  const description = page.description || site.description;
  const alt = picture ? picture.alt || title : `A voxel San Francisco at night, seen from Ina Coolbrith Park, with “${own ? title : site.title}” on the park sign`;
  // an entry is empty when the page has no address to name
  const tags: ([string, string | number] | "" | null)[] = [
    ["og:type", page.kind === "post" ? "article" : "website"],
    ["og:site_name", site.title],
    ["og:title", title],
    ["og:description", description],
    // the 404 page answers at every missing address, so it names none
    markdownTwin(page.path, site.base) && ["og:url", site.origin + page.path],
    ["og:image", image],
    ["og:image:type", picture?.type ?? "image/png"],
    ["og:image:width", (picture ?? CARD).width],
    ["og:image:height", (picture ?? CARD).height],
    ["og:image:alt", alt],
    ["twitter:card", "summary_large_image"],
    ["twitter:title", title],
    ["twitter:description", description],
    ["twitter:image", image],
    ["twitter:image:alt", alt],
  ];
  // Boolean drops the empty entry
  return (tags.filter(Boolean) as [string, string | number][])
    .map(([key, value]) => `<meta ${key.startsWith("og:") ? "property" : "name"}="${key}" content="${e(String(value))}">`)
    .join("\n");
}

// Between pages: the site moves as one place (site.css, "Between pages"). A browser without
// cross-document view transitions just navigates; this script only names and sorts them.
//   - The bar stays put and the page's title travels into the next one's: a list's row grows into
//     its post's title, and back.
//   - When the site owns "/" (base: "/"), "/" is the standalone 3D landing: the sign rises into the
//     Blog's lettering ("from-city") and Back to the city is instant. When mounted under /blog/,
//     "/" is the personal page, so no city arrival transition plays.
// What it names for one departure is cleared when the page shows again, since the back/forward
// cache keeps the page as it left. A page prepared ahead (prerendered, see SPECULATION) takes up
// the night and the instrument chosen since, as the early script would have.
const CATCH_UP = `  // a page prepared ahead, or kept in the back/forward cache, catches up with the night chosen on
  // other pages since; a change of night is told as the Night key tells it
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const night = () => r.dataset.theme === "dark" || (r.dataset.theme !== "light" && dark.matches);
  const catchUp = () => {
    const was = night();
    let t = null;
    try { t = localStorage.getItem("vx-sky") === "sf" ? ${SF_NIGHT} : localStorage.getItem("vx-theme"); } catch {}
    if (t === "dark" || t === "light") r.dataset.theme = t; else delete r.dataset.theme;
    if (night() !== was) document.dispatchEvent(new CustomEvent("vx-night", { detail: { night: night() } }));
  };
  addEventListener("pageshow", (e) => { if (e.persisted) catchUp(); });
  document.addEventListener("prerenderingchange", catchUp, { once: true });
`;
const between = (base: string, home: boolean) => {
  const hasCityLanding = !isMounted(base);
  return `<script>
{
  const r = document.documentElement, still = matchMedia("(prefers-reduced-motion: reduce)");
  const at = (u) => { try { const x = new URL(u, location.href); return x.origin === location.origin ? x : null; } catch { return null; } };
  ${hasCityLanding ? 'const city = (x) => x?.pathname === "/" && x.searchParams.get("view") !== "2d";\n  ' : ""}const seen = (el) => { const b = el?.getBoundingClientRect(); return !!b && b.width > 1 && b.height > 1 && b.bottom > 0 && b.right > 0 && b.top < innerHeight && b.left < innerWidth; };
  const named = new Set();
  const name = (el, n) => { el.style.viewTransitionName = n; named.add(el); };
  const forget = () => { for (const el of named) el.style.viewTransitionName = ""; named.clear(); };
  const travellers = () => document.querySelectorAll(".site-bar, .page-title, .post-title");
  ${hasCityLanding ? '// a skipped transition rejects its ready promise; nobody waits on it here\n  const skip = (vt) => { vt.ready.catch(() => {}); vt.skipTransition(); };\n  ' : ""}// the row in a list that opens the page at x
  const row = (x) => [...document.querySelectorAll(".note-title > a, .post-list .vx-item")].find((a) => at(a.href)?.pathname === x?.pathname);
  // the title travels from (or to) a stand-in for it on this page; the page's own title stays
  const stand = (el) => { if (!seen(el)) return; for (const t of document.querySelectorAll(".page-title, .post-title")) name(t, "none"); name(el, "page-title"); };
  // a bar or title off screen would fly in from above the window; it fades with the page instead
  const settle = () => { for (const el of travellers()) if (!named.has(el) && !seen(el)) name(el, "none"); };
  let pressed = null, leaving = false;
  addEventListener("click", (e) => { pressed = e.target.closest?.("a[href]") ?? null; }, true);
  addEventListener("pageswap", (e) => {
    const vt = e.viewTransition, to = at(e.activation?.entry.url ?? pressed?.href ?? "");
    if (!vt) return;
    // left while still arriving: what the arrival named is let go, and its end must not clear what is named now
    leaving = true;
    forget();
    vt.ready.catch(() => {});
    ${hasCityLanding ? 'if (city(to) && e.activation?.navigationType === "traverse") return skip(vt);\n    ' : ""}if (still.matches || !to) return;
    ${hasCityLanding ? 'if (pressed?.matches(".park-sign a[data-hit]") && at(pressed.href)?.pathname === to.pathname) stand(pressed);\n    else ' : ""}stand(row(to));
    settle();
  });
  addEventListener("pagereveal", (e) => {
    const vt = e.viewTransition, a = window.navigation?.activation, from = at(a?.from?.url ?? document.referrer);
    if (!vt) return;
    ${hasCityLanding ? 'if (city(at(location.href)) && a?.navigationType === "traverse") return skip(vt);\n    ' : ""}if (still.matches) return;
    ${hasCityLanding ? 'if (city(from)) vt.types?.add("from-city");\n    else if (city(at(location.href))) vt.types?.add("to-city");\n    ' : ""}if (from && from.pathname !== location.pathname) stand(row(from));
    settle();
    // a browser may drop a transition (a page left early, a window hidden): that is no error of the page's
    vt.ready.catch(() => {});
    vt.finished.catch(() => {}).then(() => { if (!leaving) forget(); });
  });
  addEventListener("pageshow", () => { leaving = false; forget(); });
${home ? CATCH_UP : ""}}
</script>
`;
};

// The next page, ready before the press. A page route of the site's own (under the base) the
// pointer rests on (or presses) is prerendered: its kit waits for the page to be shown before it
// opens a GPU device (site.js). The city ("/", and its plain address, or the app mounted there) is
// only prefetched: prerendered, it would open the GPU and start its world in a background tab.
// Links with a query (?view=) change a saved choice when pressed, so they are left to load as
// they are.
const speculation = (base: string) => `<script type="speculationrules">
{"prerender":[{"where":{"and":[{"href_matches":${JSON.stringify(isMounted(base) ? [base, base + "*/"] : "/*/")}},{"not":{"selector_matches":"[href*='?'], [href^='#'], [download]"}}]},"eagerness":"moderate"}],
"prefetch":[{"where":{"href_matches":"/"},"eagerness":"moderate"}]}
</script>
`;

const DEV_RELOAD = `<script type="module">
// dev only: reload when the build changes
const es = new EventSource("http://localhost:" + (Number(location.port) + 1) + "/events");
es.onmessage = () => location.reload();
</script>
`;

// ---------------------------------------------------------------------------
// The blog's pages (the shell and the parts are generator/rack.ts)

const pageHead = (title: string, lead: string) => `<header class="page-head">
<h1 class="page-title">${e(title)}</h1>
<p class="page-lead">${lead}</p>
</header>`;
const count = (n: number, word = "note") => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A module that says there is nothing here yet, and how to hear when there is. */
const nothingYet = (site: Site, words: string) => moduleHtml("Nothing published yet", `<p>${words}</p>
${key("Follow by Atom", { href: sitePath(site.base, "/feed.xml"), main: true })}`, { id: "empty-title", className: "note-none" });

export function blogPage(site: Site, posts: Post[]): Page {
  const feed = sitePath(site.base, "/feed.xml");
  return {
    // a base given is a path given
    path: blogPath(site.base)!, kind: "blog", title: "Blog", description: `All posts on ${site.title}.`,
    html: `${hero(site)}
${posts.length ? noteCards(posts, site.base) : nothingYet(site, "The first post is on its way. Follow the feed to hear when it lands.")}`,
    markdown: posts.length
      ? `# Blog\n\n${postListMd(posts, site)}\n`
      : `# Blog\n\nI haven’t published a post here yet.\n\n[Follow new posts by Atom](${site.origin}${feed})\n`,
  };
}

/** One of the rail's sections: the notes whose tags put them in it (`section.posts`). */
export function sectionPage(site: Site, section: Section): Page {
  const { name, slug, posts } = section;
  return {
    path: sectionPath(site.base, slug), kind: "section", title: name, description: `Notes about ${name} on ${site.title}.`,
    html: `${pageHead(name, posts.length ? count(posts.length) : "No notes yet")}
${posts.length ? noteCards(posts, site.base) : nothingYet(site, "The first note about this is still to come. Follow the feed to hear when it lands.")}`,
    markdown: `# ${name}\n\n${postListMd(posts, site) || "No notes yet."}\n`,
  };
}

export function tagsPage(site: Site, tags: Map<string, Tag>): Page {
  const list = [...tags.values()].sort((a, b) => a.name.localeCompare(b.name));
  return {
    path: sitePath(site.base, "/tags/"),
    kind: "tags",
    title: "Tags",
    description: `Topics on ${site.title}.`,
    html: `${pageHead("Tags", "Every topic, with how many posts each holds.")}
${list.length ? `<ul class="vx-craft-module tag-list">
${list.map((t) => `<li><a class="vx-craft-link" href="${tagPath(site.base, t.name)}"><span>${e(t.name)}</span><span class="vx-craft-count">${t.posts.length}<span class="aloud"> ${t.posts.length === 1 ? "note" : "notes"}</span></span></a></li>`).join("\n")}
</ul>` : nothingYet(site, "Tags arrive with the first post.")}`,
    markdown: `# Tags\n\n${list.map((t) => `- [${t.name}](${site.origin}${markdownTwin(tagPath(site.base, t.name), site.base)}) (${t.posts.length})`).join("\n")}\n`,
  };
}

export function tagPage(site: Site, tag: Tag): Page {
  return {
    path: tagPath(site.base, tag.name),
    kind: "tag",
    title: `Tag: ${tag.name}`,
    description: `Posts tagged ${tag.name} on ${site.title}.`,
    html: `${pageHead(tag.name, `${count(tag.posts.length)} with this <a href="${sitePath(site.base, "/tags/")}">tag</a>`)}
${noteCards(tag.posts, site.base)}`,
    markdown: `# Posts tagged ${tag.name}\n\n${postListMd(tag.posts, site)}\n`,
  };
}

/** `newer` and `older` are the notes beside this one in the list: what Prev and Next open. */
export function postPage(site: Site, post: Post, rendered: Rendered, { newer, older }: { newer?: Post; older?: Post } = {}): Page {
  const beside = (p: Post | undefined) => (p ? postPath(site.base, p.slug) : "");
  const step = (label: string, corner: string, p: Post | undefined) => key(label, { href: beside(p), corner: p ? corner : "", off: !p, attrs: p ? `title="${e(p.title)}"` : "" });
  const html = `<div class="post-progress" aria-hidden="true"><i></i></div>
<article class="vx-craft-module post" data-slug="${e(post.slug)}" aria-labelledby="post-title">
<div class="post-back">${key("Back", { href: blogPath(site.base), corner: "Esc", attrs: 'aria-label="Back to all notes"' })}</div>
<header class="post-head">
<p class="vx-craft-label post-meta">${[...(post.draft ? ['<span class="vx-badge">Draft</span>'] : []), `<time datetime="${post.date}">${cardDate(post.date)}</time>`, `${minutesOf(post)} min read`, ...(post.tags.length ? [tagLinks(site, post)] : [])].join('<span aria-hidden="true"> · </span>')}</p>
<h1 class="post-title" id="post-title">${e(post.title)}</h1>
${post.summary ? `<p class="post-standfirst">${e(post.summary)}</p>` : ""}
</header>
<div class="vx-prose post-body">
${rendered.html}
</div>
<nav class="post-steps" aria-label="Notes beside this one">${step("Prev", "←", newer)}${step("Next", "→", older)}</nav>
</article>`;

  const front = [
    "---",
    `title: ${JSON.stringify(post.title)}`,
    `date: ${post.date}`,
    `summary: ${JSON.stringify(post.summary)}`,
    `tags: [${post.tags.map((t) => JSON.stringify(t)).join(", ")}]`,
    `url: ${site.origin}${postPath(site.base, post.slug)}`,
    `author: ${JSON.stringify(site.author)}`,
    ...(post.draft ? ["draft: true"] : []),
    "---",
  ].join("\n");

  return {
    path: postPath(site.base, post.slug),
    kind: "post", stylesheets: ["/post.css", "/model-note.css", "/ramble.css"],
    title: post.title,
    description: post.summary,
    hero: post.hero ?? null,
    newer: beside(newer), older: beside(older),
    html,
    markdown: `${front}\n\n# ${post.title}\n\n${rendered.markdown}`,
  };
}

// Lost in the fog: the city's poster swallowed by the marine layer, and a park sign with the
// ways out. The fog is CSS and stands still on its own (no script, reduced motion); with motion
// allowed, static/lost/fog.js drifts it on a 2D canvas and lets the pointer clear it. It is
// served for every unknown address, at any depth, so every URL here is absolute.
export function notFoundPage(site: Site): LayoutPage {
  const at = (p: string) => sitePath(site.base, p);
  return {
    path: "/404.html",
    kind: "not-found",
    title: "Not found",
    description: "Nothing stands at this address. Ways back home and to the blog.",
    stylesheets: ["/lost/lost.css"],
    html: `<div class="lost">
<div class="lost-scene" aria-hidden="true">
<img class="lost-city" src="${at("/landing/ina.webp")}" width="2018" height="864" alt="" fetchpriority="high">
<div class="lost-banks"><i></i><i></i><i></i><i></i></div>
<canvas class="lost-fog" hidden></canvas>
<div class="lost-glow"></div>
</div>
<section class="lost-sign" aria-labelledby="lost-title">
<p class="lost-head"><span>Fog advisory</span><span class="lost-code">404</span></p>
<h1 class="lost-title" id="lost-title">Nothing here but fog</h1>
<p class="lost-note">No page stands at <span class="lost-where">this address</span>. Either it was never built, or Karl the Fog has it.</p>
<nav class="lost-ways" aria-label="Ways out">
<a class="lost-home" href="${HOME}">Home</a>
<a href="${blogPath(site.base)}">Blog</a>
</nav>
</section>
</div>
<script type="module" src="${at("/lost/lost.js")}"></script>`,
  };
}

// ---------------------------------------------------------------------------

export function postListHtml(posts: Post[], base: string): string {
  if (!posts.length) return "";
  return `<ul class="vx-list-group post-list">\n${posts
    .map(
      (p) =>
        `<li><a class="vx-item" data-vx-size="large" href="${postPath(base, p.slug)}"><span class="vx-item-text"><span class="vx-item-title">${e(p.title)}</span>${p.summary ? `<span class="vx-item-line">${e(p.summary)}</span>` : ""}</span><span class="vx-item-trail">${p.draft ? `<span class="vx-badge">Draft</span>` : ""}<time datetime="${p.date}">${shortDate(p.date)}</time></span></a></li>`,
    )
    .join("\n")}\n</ul>`;
}

function postListMd(posts: Post[], site: Site) {
  return posts.map((p) => `- [${p.title}](${site.origin}${markdownTwin(postPath(site.base, p.slug), site.base)}) (${p.date})${p.summary ? `: ${p.summary}` : ""}`).join("\n");
}

export function formatDate(iso: string): string {
  return new Date(iso + "T00:00:00Z").toLocaleDateString("en", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

function shortDate(iso: string) {
  return new Date(iso + "T00:00:00Z").toLocaleDateString("en", { month: "short", day: "numeric", timeZone: "UTC" });
}
