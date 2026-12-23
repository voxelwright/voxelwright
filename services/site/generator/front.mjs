// Personal front page at "/".
// Built when the site is mounted below "/" (site.base !== "/") and personalHome is enabled:
// scripts/build.mjs, scripts/dev.mjs and scripts/check.mjs enable it by default (SITE_PERSONAL_HOME=0 disables it),
// while direct generator/build.mjs calls in tests keep it off by default (SITE_PERSONAL_HOME=1 enables it).
import fs from "node:fs";
import path from "node:path";
import { escapeHtml as e } from "./markdown.mjs";
import { CARD, CLEAR_REALM_KEY, SF_NIGHT } from "./pages.mjs";
import { BUILD_ATTRS, key } from "./rack.mjs";
import { trimmedHardwareCss } from "./trim-css.mjs";
import { blogPath, frontTwin, HOME, LITE, sitePath } from "../lib/paths.mjs";

export const WORLD_URL = "https://voxels.world";
export const BIO = "Building Voxelwright in San Francisco: worlds people make by talking, with AI agents.";

/** True when the personal front page should be built; explicit SITE_PERSONAL_HOME=1/0 overrides fallback. */
export function personalHomeOn(env = process.env, fallback = false) {
  if (env?.SITE_PERSONAL_HOME === "1") return true;
  if (env?.SITE_PERSONAL_HOME === "0") return false;
  return fallback;
}

/** Social links read directly from site.config.mjs `links`. */
export function frontSocials(site) {
  return (site.links ?? []).map((l) => ({ name: l.name, url: l.url }));
}

/** The page itself: one unit of hardware, all of it links and words. */
function unit(site) {
  const links = [["Voxelwright World", { href: WORLD_URL, main: true }], ["Blog", { href: blogPath(site.base) }]];
  return `<main class="vx-rack front-column" data-vx-surface="hardware"${BUILD_ATTRS}>
<div class="vx-craft-mat front-mat">
<div class="vx-craft-cheeks front-unit">
<header class="vx-craft-window front-window">
<h1 class="front-name">${e(site.title)}</h1>
<p class="front-bio">${e(BIO)}</p>
</header>
<nav aria-label="Primary">
<ul class="front-links" role="list">
${links.map(([label, to]) => `<li>${key(label, to)}</li>`).join("\n")}
</ul>
</nav>
<nav aria-label="Elsewhere">
<ul class="front-socials" role="list">
${frontSocials(site).map((l) => `<li>${key(e(l.name), { href: l.url, attrs: 'rel="me"' })}</li>`).join("\n")}
</ul>
</nav>
</div>
</div>
</main>`;
}

/** The page's one sheet, to be inlined: front.css and the kit's rules the page uses. */
export function frontCss(site) {
  const own = fs.readFileSync(path.resolve(import.meta.dirname, "../static/front/front.css"), "utf8");
  return trimmedHardwareCss(`<html><body class="front-page">${unit(site)}</body></html>`, own.replaceAll("url(../", `url(${sitePath(site.base, "/")}`));
}

/** The sheet under the name and arguments build.mjs has for it. The page has no script and no file of its own. */
export const buildFrontAssets = (_outDir, base) => frontCss({ title: "", links: [{ name: "X", url: "#" }], base });

// At "/" only, for the realm's first view laid over it (deploy/landing.mjs). Before first paint: the Day/Night
// choice, and whether forced colours, Save-Data, ?view=2d or a saved plain preference ask for this page as it is.
const EARLY_FRONT = `<script>
{
  const r = document.documentElement, q = new URLSearchParams(location.search).get("view");
  let t = null, p = null;
  try { t = localStorage.getItem("vx-sky") === "sf" ? ${SF_NIGHT} : localStorage.getItem("vx-theme"); p = localStorage.getItem("vx-plain"); } catch {}
  if (t === "dark" || t === "light") r.dataset.theme = t;
  const plain = matchMedia("(forced-colors: active)").matches || navigator.connection?.saveData;
  if (p === "1" || q === "2d" || (q !== "3d" && plain)) r.setAttribute("data-vx-plain", "");
}
</script>`;

const DEV_RELOAD = `<script type="module">
const es = new EventSource("http://localhost:" + (Number(location.port) + 1) + "/events");
es.onmessage = () => location.reload();
</script>`;

function shareMetaFront(site, description, at) {
  const image = site.origin + sitePath(site.base, "/og/front.png");
  const url = site.origin + at;
  const alt = `${site.title} — ${description}`;
  const tags = [
    ["og:type", "website"],
    ["og:site_name", site.title],
    ["og:title", site.title],
    ["og:description", description],
    ["og:url", url],
    ["og:image", image],
    ["og:image:type", "image/png"],
    ["og:image:width", CARD.width],
    ["og:image:height", CARD.height],
    ["og:image:alt", alt],
    ["twitter:card", "summary_large_image"],
    ["twitter:title", site.title],
    ["twitter:description", description],
    ["twitter:image", image],
    ["twitter:image:alt", alt],
  ];
  return tags
    .map(([key, value]) => `<meta ${key.startsWith("og:") ? "property" : "name"}="${key}" content="${e(String(value))}">`)
    .join("\n");
}

/**
 * Generates the standalone HTML and Markdown twin for the personal front page at "/", or the same page at `at` (lib/paths.mjs
 * `LITE`, #708): only its address, its canonical and its twin's differ.
 */
export function frontPage(site, { dev = false, css = "", at: where = HOME } = {}) {
  const at = (p) => sitePath(site.base, p);
  const blog = blogPath(site.base);
  const socials = frontSocials(site);
  const description = BIO;

  const html = `<!doctype html>
<html lang="${e(site.language)}" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${e(site.title)}</title>
<meta name="description" content="${e(description)}">
<meta name="color-scheme" content="dark">
${shareMetaFront(site, description, where)}
<link rel="canonical" href="${e(site.origin + where)}">
<link rel="alternate" type="text/markdown" href="${frontTwin(where)}" title="This page as Markdown">
<link rel="alternate" type="application/atom+xml" href="${at("/feed.xml")}" title="${e(site.title)}">
<link rel="icon" href="${at("/favicon.svg")}" type="image/svg+xml">
<style>${css}</style>
${where === LITE ? "" : `${EARLY_FRONT}\n`}${CLEAR_REALM_KEY}</head>
<body class="front-page" data-page="front">
${unit(site)}
${dev ? DEV_RELOAD : ""}</body>
</html>
`;

  const markdown = [
    `# ${site.title}`,
    "",
    BIO,
    "",
    `- [Voxelwright World](${WORLD_URL})`,
    `- [Blog](${site.origin}${blog})`,
    "",
    "## Elsewhere",
    "",
    ...socials.map((l) => `- [${l.name}](${l.url})`),
    "",
  ].join("\n");

  return { path: where, kind: "front", title: site.title, description, html, markdown };
}
