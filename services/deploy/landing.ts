// zahynailo.dev's "/" with the live city behind its still (#708, #2288). The site builds the whole page: the still, the
// links on its signs, the controls (site/generator/home.ts). The engine's build writes the city's view as a folder laid
// out as at the origin's root (engine/sf/landing.mjs: `engine/dist-sf/landing/`): its code, the release's tiles, the
// radio, the eggs, and `view-<hash>.json`, which names all of it. This puts the two together: the folder's files beside
// the site's, and the record's address on the page's <html>, where site/static/home/home.js looks for it once the still
// is up. Without a folder the page is the still.
//
// Used by assemble.ts for deploy/dist and by site/scripts/dev.ts. Node's own modules only, so the deploy's checks can
// run it from a copy of this folder.
import fs from "node:fs";
import path from "node:path";

/** The view's record among the folder's files: exactly one, or the folder is not a landing. */
export const viewOf = (names: string[]): string | null => {
  const views = names.filter((name) => /^view-[0-9a-f]+\.json$/.test(name));
  if (views.length > 1) throw new Error(`landing: ${views.length} view records (${views.join(", ")}): build it afresh (node engine/sf/build.mjs)`);
  return views[0] ?? null;
};

/** The view's record in the landing folder `dir`, or null where there is no such folder or no view in it. */
export const viewIn = (dir: string) => (fs.existsSync(dir) ? viewOf(fs.readdirSync(dir)) : null);

/**
 * The page at "/": `front` is the site's (site/dist/index.html), `names` the landing folder's files. Throws when the page
 * has changed shape, so a build never ships one that quietly stays a still.
 */
export function landingFront(front: string, names: string[]): string {
  const view = viewOf(names);
  if (!view) throw new Error("landing: no view-<hash>.json in the folder");
  if (!/<html\b/.test(front) || !/<body class="home"/.test(front)) throw new Error("landing: the site's front page is not home.ts's");
  const page = front.replace(/<html\b/, `<html data-view="/${view}"`);
  // (The eggs' videos ship by default, ship.ts; a build without them leaves out the eggs that need them.)
  return names.some((name) => /^eggs\/.*\.mp4$/.test(name)) ? page.replace('<body class="home"', '<body class="home" data-egg-media') : page;
}

/** Every file of the landing's folder, as [path at the origin, file], sorted. */
export function landingFiles(dir: string) {
  const out: [path: string, file: string][] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const next = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(next);
      else out.push([next, path.join(dir, next)]);
    }
  };
  walk("");
  return out.sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The landing's caching, for the host's _headers: what is named by its bytes is kept for good, the pointer never. */
export const LANDING_HEADERS = `# The live city behind "/" (#708, deploy/landing.ts). Its record, its code, the release's objects and the radio's tracks
# are named by their bytes; the release pointer is asked for every time. A missing file's 404 is not kept (not-found.ts).
/view-*.json
  Cache-Control: public, max-age=31536000, immutable
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/releases/*
  Cache-Control: public, max-age=31536000, immutable
/radio/*
  Cache-Control: public, max-age=31536000, immutable
/current.json
  Cache-Control: no-cache
`;

/**
 * For the site's dev server (site/scripts/dev.ts): lays the landing's folder over a built site in `outDir`, its folders
 * and files beside the site's (linked, not copied: the site's build empties `outDir` each time).
 */
export function overlayLanding(outDir: string, dir: string) {
  const page = path.join(outDir, "index.html");
  fs.writeFileSync(page, landingFront(fs.readFileSync(page, "utf8"), landingFiles(dir).map(([name]) => name)));
  for (const name of fs.readdirSync(dir)) {
    const at = path.join(outDir, name);
    if (fs.existsSync(at)) throw new Error(`landing: ${name} is the site's own and the landing's`);
    fs.symlinkSync(path.join(dir, name), at);
  }
  fs.appendFileSync(path.join(outDir, "_headers"), `\n${LANDING_HEADERS}`);
}
