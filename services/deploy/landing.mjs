// zahynailo.dev's "/" with the realm's first view in it (#708). The engine's build writes the landing (engine/sf/build.mjs,
// sf/landing.mjs: `engine/dist-sf/landing/`, its page and the files it reads, laid out as at the origin's root); this lays
// its page over the personal front page (site/generator/front.mjs), so "/" is one document that is either:
//
// - live: the first view, its signs, eggs, radio and settings, drawn with WebGPU (the landing's bundle), PLAY opening
//   voxels.world in a tab of its own; or
// - plain: the front page exactly as /lite/ has it (front.js, its voxel keys), for a browser without WebGPU, `?view=2d`,
//   less motion asked for, Save-Data or forced colours (the front page's own `data-vx-plain`), and whenever the engine
//   fails (`data-failed`, which main.ts and the loader set).
//
// A crawler reads the front page's words either way: they are in the document, hidden only while the view is live. The
// gate in <head> chooses before anything is drawn: each page keeps its own stylesheet (only the chosen one applies), and
// only the chosen page's code is fetched. Used by assemble.mjs for deploy/dist and by site/scripts/dev.mjs. Node's own
// modules only, so the deploy's checks can run it from a copy of this folder.
import fs from "node:fs";
import path from "node:path";

/** The parts of a page this needs: `<html>`'s attributes, the head's and the body's insides, the body's attributes. */
function parts(html, name) {
  const m = /^<!doctype html>\s*<html([^>]*)>\s*<head>([\s\S]*?)<\/head>\s*<body([^>]*)>([\s\S]*?)<\/body>\s*<\/html>\s*$/i.exec(html);
  if (!m) throw new Error(`landing: ${name} is not one <html> with a <head> and a <body>`);
  return { htmlAttrs: m[1], head: m[2], bodyAttrs: m[3], body: m[4] };
}
const take = (text, re, name) => {
  const m = re.exec(text);
  if (!m) throw new Error(`landing: ${name} not found`);
  return m;
};

/**
 * The page at "/": `front` is the front page's HTML (site/dist/index.html), `landing` the landing's
 * (engine/dist-sf/landing/index.html). Throws when either has changed shape, so a build never ships half of one.
 */
export function landingFront(front, landing) {
  const f = parts(front, "the front page"), l = parts(landing, "the landing page");
  // The front page's own: its stylesheet (the first <style> of its head) and its script (front.js), which runs only plain.
  const frontStyle = take(f.head, /<style>([\s\S]*?)<\/style>/, "the front page's <style>");
  const frontScript = take(f.body, /\n?<script type="module" src="([^"]+\/front\.js)"><\/script>/, "the front page's front.js");
  // The landing's: its stylesheet (the engine page's), its lens, its bundle, and where PLAY goes.
  const landingStyle = take(l.head, /<style>([\s\S]*?)<\/style>/, "the landing's <style>");
  const viewport = take(l.head, /<meta name="viewport" content="([^"]+)">/, "the landing's viewport")[1];
  const script = take(l.body, /\n?<script type="module" src="([^"]+)"><\/script>/, "the landing's bundle");
  const own = (attrs) => [...attrs.matchAll(/\s(data-play)="([^"]*)"/g)].map(([, k, v]) => ` ${k}="${v}"`).join("");
  // What the loader asks for ahead (its face) and its script, which shows its first postcard from the first byte: only when live.
  const preloads = [...l.body.matchAll(/<link rel="preload" href="([^"]+)" as="([a-z]+)"(?: type="([^"]+)")?( crossorigin)?>\n?/g)]
  const body = preloads.reduce((b, [all]) => b.replace(all, ""), l.body.replace(script[0], "")).replace(/<script>\n(\(\(\) => \{[\s\S]*?\}\)\(\))\n<\/script>/, (_, run) => `<script>\nif (document.documentElement.classList.contains("landing-live")) {\n${run}\n}\n</script>`);
  const gate = `<script>
{
  const r = document.documentElement, q = new URLSearchParams(location.search).get("view");
  const live = !!navigator.gpu && !r.hasAttribute("data-vx-plain") && q !== "2d" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  const front = () => import(${JSON.stringify(frontScript[1])});
  const plain = () => (document.readyState === "loading" ? addEventListener("DOMContentLoaded", front, { once: true }) : front());
  if (live) {
    r.classList.add("landing-live");
    document.getElementById("front-style").media = "not all";
    document.getElementById("landing-style").media = "all";
    document.querySelector('meta[name="viewport"]').content = ${JSON.stringify(viewport)};
    for (const [href, as, type, cross] of ${JSON.stringify(preloads.map(([, href, as, type, cross]) => [href, as, type ?? "", !!cross]))}) {
      const l = document.createElement("link");
      l.rel = "preload"; l.href = href; l.as = as;
      if (type) l.type = type;
      if (cross) l.crossOrigin = "anonymous";
      document.head.append(l);
    }
    // The engine could not draw (main.ts, the loader): the front page, as plain.
    new MutationObserver((_, watch) => {
      if (!("failed" in r.dataset)) return;
      watch.disconnect();
      r.classList.remove("landing-live");
      document.getElementById("landing-style").media = "not all";
      document.getElementById("front-style").media = "all";
      document.querySelector('meta[name="viewport"]').content = "width=device-width, initial-scale=1";
      plain();
    }).observe(r, { attributes: true, attributeFilter: ["data-failed"] });
    import(${JSON.stringify(script[1])}).catch(() => { r.dataset.failed = "1"; });
  } else {
    plain();
  }
}
</script>`;
  const head = f.head
    .replace(frontStyle[0], `<style id="front-style">${frontStyle[1]}</style>\n<style id="landing-style" media="not all">${landingStyle[1]}\n  .front-column { display: none; }\n</style>\n<style>html:not(.landing-live) .landing-view { display: none !important; }</style>`)
    .replace(/<\/script>\s*$/, `</script>\n${gate}\n`);
  if (!head.includes('id="landing-style"') || !head.includes("landing-live")) throw new Error("landing: the front page's head changed shape");
  return `<!doctype html>
<html${f.htmlAttrs}${own(l.htmlAttrs)}>
<head>${head}</head>
<body${f.bodyAttrs}${l.bodyAttrs}>
<div class="landing-view">${body.replace(/<script type="application\/json" id="realm">[\s\S]*?<\/script>\n?/, "")}</div>
${f.body.replace(frontScript[0], "")}
${take(l.body, /<script type="application\/json" id="realm">[\s\S]*?<\/script>/, "the realm's record")[0]}
</body>
</html>
`;
}

/** Every file of the landing's folder but its page, as [path at the origin, file], sorted. */
export function landingFiles(dir) {
  const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const next = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(next);
      else if (next !== "index.html") out.push([next, path.join(dir, next)]);
    }
  };
  walk("");
  return out.sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The landing's caching, for the host's _headers: what is named by its bytes is kept for good, the pointer never. */
export const LANDING_HEADERS = `# The realm's first view at "/" (#708, deploy/landing.mjs). Its code, the release's objects and the loader's pictures
# are named by their bytes; the release pointer is asked for every time. A missing file's 404 is not kept (not-found.mjs).
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/releases/*
  Cache-Control: public, max-age=31536000, immutable
/loader-*.webp
  Cache-Control: public, max-age=31536000, immutable
/kit/voxelmorphism-*.css
  Cache-Control: public, max-age=31536000, immutable
/kit/fonts/*
  Cache-Control: public, max-age=604800, stale-while-revalidate=2592000
/current.json
  Cache-Control: no-cache
`;

/**
 * For the site's dev server (site/scripts/dev.mjs): lays the landing's folder over a built site in `outDir`, its page over the front
 * page and its folders and files beside the site's (linked, not copied: the site's build empties `outDir` each time).
 */
export function overlayLanding(outDir, dir) {
  const page = path.join(outDir, "index.html");
  fs.writeFileSync(page, landingFront(fs.readFileSync(page, "utf8"), fs.readFileSync(path.join(dir, "index.html"), "utf8")));
  for (const name of fs.readdirSync(dir)) {
    if (name === "index.html") continue;
    const at = path.join(outDir, name);
    if (fs.existsSync(at)) throw new Error(`landing: ${name} is the site's own and the landing's`);
    fs.symlinkSync(path.join(dir, name), at);
  }
  fs.appendFileSync(path.join(outDir, "_headers"), `\n${LANDING_HEADERS}`);
}
