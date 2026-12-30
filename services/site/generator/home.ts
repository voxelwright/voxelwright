// zahynailo.dev's front page at "/" (#708, #2288): San Francisco from Ina Coolbrith Park, its signs the page's links.
//
// The page is whole as it leaves here: a still of the city, the links laid over the signs in it, the words a reader or
// a crawler needs, the controls and the fog, with every rule inlined and one picture to fetch. static/home/home.js then
// brings the live city in behind the still where the deploy found one (services/deploy/landing.mjs writes `data-view`).
// /lite/ (front.ts) is the same links as a plain page, for quick loads and agents.
//
// The stills, and where the signs stand in them, are the live view's own pictures: scripts/stills.ts takes both.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SOURCES } from "../../../engine/page/credits.ts";
import { BIO, DEV_RELOAD, frontSocials, frontTwinText, shareMetaFront, WORLD_URL } from "./front.ts";
import { homeControls, homeControlsCss } from "./home-controls.ts";
import { escapeHtml as e } from "../lib/html.ts";
import { CLEAR_REALM_KEY } from "./pages.ts";
import { blogPath, frontTwin, HOME, sitePath } from "../lib/paths.ts";
import type { Link, Site } from "./build.ts";
import type { Page } from "./pages.ts";

/** A still's shape, "wide" or "tall", and its width in pixels. */
export type StillSize = [shape: string, width: number];

/** Where the signs stand in one shape of the still, and the size of the picture they were measured in. */
interface Placement {
  size: number[];
  /** By the sign's id: left, top, width, height. */
  signs: Record<string, number[]>;
}

/** A sign's link, as a reader is told it. */
interface SignLink {
  href: string;
  label: string;
  attrs: string;
}

const STATIC = path.resolve(import.meta.dirname, "../static/home");
/** Each still by its file: the first two for a window wider than high, the last for an upright one. */
export const STILLS: string[] = ["night", "evening", "day", "morning"];
export const SIZES: StillSize[] = [["wide", 1700], ["wide", 2500], ["tall", 1200]];
export const stillFile = (still: string, [shape, width]: StillSize): string => `${still}-${shape}-${width}.avif`;
// scripts/stills.ts writes the file; it is taken for what that writes
const placed: { wide: Placement; tall: Placement } = JSON.parse(fs.readFileSync(path.join(STATIC, "stills/signs.json"), "utf8"));

/** The stills' address: named by all their bytes together, so a browser keeps them for good and still sees new ones. */
const stillAt = (base: string, still: string, size: StillSize) => {
  stamp ??= STILLS.flatMap((name) => SIZES.map((of) => fs.readFileSync(path.join(STATIC, "stills", stillFile(name, of))))).reduce((h, bytes) => h.update(bytes), crypto.createHash("sha256")).digest("hex").slice(0, 8);
  return `${sitePath(base, `/home/stills/${stillFile(still, size)}`)}?v=${stamp}`;
};
let stamp: string;

/**
 * Where each link goes, by its sign's id (the realm's `signs.boards`), as a reader is told it. The social ones are
 * site.config.mjs's own; one with no address there keeps its sign and has no link.
 */
function signLinks(site: Site) {
  const social = new Map(frontSocials(site).map((l): [string, Link] => [l.name.toLowerCase(), l]));
  const to: Record<string, SignLink> = {
    explore: { href: WORLD_URL + "/", label: "Play: free roam San Francisco", attrs: ' target="_blank" rel="noopener"' },
    // a base given is a path given
    blog: { href: blogPath(site.base)!, label: "Blog", attrs: "" },
  };
  for (const id of ["x", "github", "linkedin", "twitch"]) {
    const l = social.get(id);
    if (l) to[id] = { href: l.url, label: l.name, attrs: ' target="_blank" rel="me noopener"' };
  }
  return to;
}

const share = (n: number) => String(Math.round(n * 100) / 100);
function signs(site: Site) {
  const to = signLinks(site);
  return Object.entries(to).map(([id, l]) => {
    const wide = placed.wide.signs[id], tall = placed.tall.signs[id];
    if (!wide || !tall) throw new Error(`static/home/stills/signs.json places no "${id}" sign: node scripts/stills.ts`);
    const at = (r: number[], names: string[]) => names.map((name, i) => `--${name}:${share(r[i])}`).join(";");
    return `<a class="sign" data-sign="${id}" href="${e(l.href)}"${l.attrs} aria-label="${e(l.label)}" title="${e(l.label)}" style="${at(wide, ["wx", "wy", "ww", "wh"])};${at(tall, ["tx", "ty", "tw", "th"])}" draggable="false"><span class="words">${e(l.label)}</span></a>`;
  }).join("\n");
}

/**
 * One tile of fog: soft noise that repeats without a seam, thinning to nothing at its top and foot, drawn by the browser
 * from a few hundred bytes. `warp` makes the long banks and `seed` one bank unlike the next.
 */
function fogTile(colour: number[], seed: number, warp: string) {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='960' height='420'><filter id='f' x='0' y='0' width='100%' height='100%' color-interpolation-filters='sRGB'><feTurbulence type='fractalNoise' baseFrequency='${warp}' numOctaves='4' seed='${seed}' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 ${colour[0]} 0 0 0 0 ${colour[1]} 0 0 0 0 ${colour[2]} 1.8 1.1 0 0 -1.04'/></filter><linearGradient id='g' x2='0' y2='1'><stop stop-color='#fff' stop-opacity='0'/><stop offset='.42' stop-color='#fff'/><stop offset='.62' stop-color='#fff'/><stop offset='1' stop-color='#fff' stop-opacity='0'/></linearGradient><mask id='m'><rect width='960' height='420' fill='url(#g)'/></mask><g mask='url(#m)'><rect width='960' height='420' filter='url(#f)'/></g></svg>`;
  return `url("data:image/svg+xml,${svg.replace(/[#%<>"]/g, (c) => encodeURIComponent(c))}")`;
}
/** The fog takes its light from the sky it stands in: the city's own by night, white by day, cream in the evening. */
const FOGS = { night: [0.5, 0.42, 0.56], evening: [0.97, 0.89, 0.8], day: [0.95, 0.965, 0.985] };
function fogCss() {
  const rule = (at: string, c: number[]) => `${at}{--fog-a:${fogTile(c, 4, ".0042 .0125")};--fog-b:${fogTile(c, 11, ".0031 .0095")};--fog-low:rgb(${c.map((v) => Math.round(v * 255)).join(" ")} / .3)}`;
  return [rule(":root", FOGS.night), rule('[data-still="evening"]', FOGS.evening), rule('[data-still="day"],[data-still="morning"]', FOGS.day)].join("\n");
}

/** Everything the page is drawn with, inlined: the page, its fog, and the kit's rules its controls use. */
export function homeCss(site: Site): string {
  return `${fs.readFileSync(path.join(STATIC, "home.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\n\s*\n/g, "\n")}\n${fogCss()}\n${homeControlsCss(site.base)}`;
}

function picture(site: Site) {
  const at = (still: string, size: StillSize) => stillAt(site.base, still, size);
  const set = (still: string) => SIZES.filter(([shape]) => shape === "wide").map((s) => `${at(still, s)} ${s[1]}w`).join(", ");
  const [w, h] = placed.wide.size;
  return `<picture id="still">
<source media="(orientation: portrait)" srcset="${at("night", SIZES[2])}" data-srcset="${at("{still}", SIZES[2])}" type="image/avif">
<img src="${at("night", SIZES[0])}" data-src="${at("{still}", SIZES[0])}" srcset="${set("night")}" data-srcset="${set("{still}")}" sizes="max(100vw, ${Math.round((w / h) * 100)}vh)" width="${w}" height="${h}" fetchpriority="high" decoding="async" alt="San Francisco from Ina Coolbrith Park, made of voxels: the pyramid and the towers of downtown over the roofs of North Beach, with BLOG and FREE ROAM in lights among them." draggable="false">
</picture>`;
}

export function homePage(site: Site, { dev = false }: { dev?: boolean } = {}): Page {
  const at = (p: string) => sitePath(site.base, p);
  const credits = SOURCES.map((s) => ({ name: `${s.name} (${s.licence})`, url: s.href }));
  const script = ["home/home.js", "home/controls.js", "home/fog.js", "home/sky.js"].map((f) => at(`/${f}`));
  const aspect = (size: number[]) => (size[0] / size[1]).toFixed(4);
  const html = `<!doctype html>
<html lang="${e(site.language)}" data-theme="dark" data-still="night">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${e(site.title)}</title>
<meta name="description" content="${e(BIO)}">
<meta name="theme-color" content="#1b1534">
${shareMetaFront(site, BIO, HOME)}
<link rel="canonical" href="${e(site.origin + HOME)}">
<link rel="alternate" type="text/markdown" href="${frontTwin(HOME)}" title="This page as Markdown">
<link rel="alternate" type="application/atom+xml" href="${at("/feed.xml")}" title="${e(site.title)}">
<link rel="icon" href="${at("/favicon.svg")}" type="image/svg+xml">
<style>${homeCss(site)}</style>
${CLEAR_REALM_KEY}</head>
<body class="home" data-page="home">
<main id="stage" class="stage" style="--wide:${aspect(placed.wide.size)};--tall:${aspect(placed.tall.size)}">
<h1 class="words">${e(site.title)}</h1>
<p class="words">${e(BIO)}</p>
<div class="frame">
${picture(site)}
</div>
<canvas id="city" hidden aria-hidden="true"></canvas>
<nav class="frame signs" aria-label="Signs in the city">
${signs(site)}
</nav>
</main>
<div id="fog" class="fog" aria-hidden="true">${'<div class="fog-bank"><div class="fog-held"><i></i></div></div>'.repeat(3)}</div>
<div id="first"></div>
${homeControls(credits)}
<output id="notice" class="home-notice" hidden></output>
${script.slice(1).map((s) => `<link rel="modulepreload" href="${s}">`).join("\n")}
<script type="module" src="${script[0]}"></script>
<script type="speculationrules">{"prefetch":[{"urls":["${blogPath(site.base)}"],"eagerness":"moderate"}]}</script>
${dev ? DEV_RELOAD : ""}</body>
</html>
`;
  return { path: HOME, kind: "front", title: site.title, description: BIO, html, markdown: frontTwinText(site) };
}
