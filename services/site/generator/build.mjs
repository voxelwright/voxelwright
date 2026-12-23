// Builds the whole site into one directory.
import { eggOverlay, landingVideos } from "../lib/egg-overlay.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildKit } from "./kit.mjs";
import { loadPosts } from "./posts.mjs";
import { renderPost, ContentError } from "./markdown.mjs";
import { homePage } from "./landing.mjs";
import { personalHomeOn, litePage } from "./front.mjs";
import { homePage as frontPage } from "./home.mjs";
import { layout, blogPage, sectionPage, tagsPage, tagPage, postPage, notFoundPage } from "./pages.mjs";
import { aboutPage, fittingsPage, notesJson, sections } from "./rack.mjs";
import { llmsTxt, atomFeed, sitemap, robotsTxt } from "./feeds.mjs";
import { markdownTwin, postPath, slugify, normalizeBase, isMounted, sitePath, mountHeaders, frontTwin } from "../lib/paths.mjs";
import { loadFeatures, inject } from "./features.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

/**
 * @param {object} options
 * @param {string} options.outDir      Output directory; emptied first.
 * @param {boolean} [options.drafts]   Include draft posts (dev only).
 * @param {boolean} [options.dev]      Add the live-reload script.
 * @param {string} [options.postsDir]  Defaults to ./posts.
 * @param {object} [options.site]      Defaults to site.config.mjs. Its `base` mounts the site below
 *   its origin (lib/paths.mjs); the output then mirrors the origin: <outDir><base>…, plus robots.txt,
 *   404.html and _headers at <outDir>.
 * @param {string} [options.featuresDir]  Defaults to ./features. Only features whose flag is on are read.
 * @returns {Promise<{ posts: object[], pages: object[] }>}
 * @throws {ContentError} listing every content problem found.
 */
export async function build({ outDir, drafts = false, dev = false, personalHome = personalHomeOn(), postsDir = path.join(ROOT, "posts"), featuresDir = path.join(ROOT, "features"), site }) {
  site ??= (await import(path.join(ROOT, "site.config.mjs"))).default;
  site = { ...site, origin: site.origin.replace(/\/+$/, ""), base: normalizeBase(site.base) };
  const { base } = site;
  const mounted = isMounted(base);
  const front = mounted && Boolean(personalHome);

  const { posts, errors } = loadPosts(postsDir, { includeDrafts: drafts });
  const loaded = await loadFeatures(site, { featuresDir, dev });
  const features = loaded.features;
  errors.push(...loaded.errors);

  const rendered = new Map();
  for (const post of posts) {
    const result = renderPost(post.body, {
      file: post.file,
      lineOffset: post.bodyLine,
      dir: post.dir,
      basePath: postPath(base, post.slug),
      base,
      origin: site.origin,
      dev,
    });
    errors.push(...result.errors);
    rendered.set(post.slug, result);
  }
  // Mounted, posts and the site's own folders (static/) share one folder: a post named like one would
  // merge its files into it, or replace them.
  if (mounted) {
    const own = new Set(fs.readdirSync(path.join(ROOT, "static")));
    if (!front) own.delete("front");
    // folders the build makes itself: the kit, and the blog's own pages
    for (const made of ["vendor", "topics", "tags", "fittings", "about"]) own.add(made);
    for (const post of posts) if (own.has(post.slug)) errors.push(`${post.file}: a post cannot be called "${post.slug}"; ${sitePath(base, `/${post.slug}/`)} holds the site's own files. Rename its folder.`);
  }
  if (errors.length) throw new ContentError(`Build failed:\n  ${errors.join("\n  ")}`);

  const tags = new Map();
  for (const post of posts) {
    for (const name of post.tags) {
      const key = slugify(name);
      if (!tags.has(key)) tags.set(key, { name, posts: [] });
      tags.get(key).posts.push(post);
    }
  }

  // what the rail on every page counts
  const all = { posts, sections: sections(site, posts) };
  const pages = [
    // mounted below its origin, the site has no home page: "/" belongs to the app mounted there
    ...(mounted ? [] : [homePage(site, posts, !!eggOverlay)]),
    blogPage(site, posts),
    ...all.sections.map((s) => sectionPage(site, s)),
    fittingsPage(site),
    aboutPage(site),
    tagsPage(site, tags),
    ...[...tags.values()].map((t) => tagPage(site, t)),
    // the list is newest first
    ...posts.map((p, i) => postPage(site, p, rendered.get(p.slug), { newer: posts[i - 1], older: posts[i + 1] })),
  ];
  // Pages and files added by features that are on. A feature may add, never replace.
  const problems = [];
  for (const f of features) {
    for (const made of (await f.hooks.pages?.(site, { posts })) ?? []) {
      // a feature names its page in the site's own tree; it is published under the base
      const page = typeof made?.path === "string" && made.path.startsWith("/") ? { ...made, path: sitePath(base, made.path) } : made;
      if (typeof page?.path !== "string" || !page.path.startsWith("/") || !page.path.endsWith("/")) problems.push(`features/${f.name}: a page path must start and end with "/", got ${JSON.stringify(made?.path)}.`);
      else if (!path.posix.normalize(page.path).startsWith(base)) problems.push(`features/${f.name}: the page ${made.path} would be published outside the site's ${base}.`);
      else if (pages.some((p) => p.path === page.path)) problems.push(`features/${f.name}: the page ${page.path} already exists.`);
      else if (typeof page.html !== "string" || typeof page.markdown !== "string" || !page.title) problems.push(`features/${f.name}: the page ${page.path} needs a title, html and markdown.`);
      else pages.push({ kind: "feature", description: "", ...page });
    }
  }
  if (problems.length) throw new ContentError(`Build failed:\n  ${problems.join("\n  ")}`);

  // Empty the directory rather than replacing it, so a dev server watching it keeps working.
  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of fs.readdirSync(outDir)) fs.rmSync(path.join(outDir, entry), { recursive: true, force: true });
  const siteDir = path.join(outDir, base);
  // (The front pages' sheets are inlined: only the scripts and stills of "/" are files, and only where it is built.)
  const inlined = ["static/front", "static/home/home.css", "static/home/controls.css", "static/home/stills/signs.json", ...(front ? [] : ["static/home"])].map((p) => path.join(ROOT, p));
  fs.cpSync(path.join(ROOT, "static"), siteDir, {
    recursive: true,
    filter: (src) => src !== path.join(ROOT, "static/landing/eggs") && !inlined.includes(src),
  });
  const vendor = path.join(siteDir, "vendor/village");
  await buildKit(vendor);
  const kitCss = hashRename(path.join(vendor, "kit"), "voxelmorphism.css");
  const siteCss = hashRename(siteDir, "site.css");
  if (eggOverlay && !mounted) {
    const dir = path.join(siteDir, "landing/eggs");
    fs.mkdirSync(dir, { recursive: true });
    for (const name of landingVideos) fs.copyFileSync(path.join(eggOverlay, name), path.join(dir, name));
  }
  // the host reads _headers only at the top of its assets, so a mounted site's rules move there. The "/*" rule
  // (the security headers) is the whole origin's: it stays "/*", so the front page and 404.html get it too.
  if (mounted) {
    fs.rmSync(path.join(siteDir, "_headers"));
    const rules = fs.readFileSync(path.join(ROOT, "static", "_headers"), "utf8");
    write(outDir, "_headers", rules.split("\n").map((line) => (line === "/*" ? line : mountHeaders(line, base))).join("\n"));
  }

  for (const page of pages) {
    write(outDir, path.join(page.path, "index.html"), inject(layout(page, site, { dev, kitCss, siteCss, all }), page, site, features));
    write(outDir, markdownTwin(page.path, base), page.markdown);
  }
  const notFound = notFoundPage(site);
  write(outDir, "404.html", inject(layout(notFound, site, { dev, kitCss, siteCss, all }), notFound, site, features));

  // Post folders: everything beside index.md is published with the post.
  for (const post of posts) {
    for (const entry of fs.readdirSync(post.dir, { withFileTypes: true })) {
      if (entry.name === "index.md" || entry.name.startsWith(".")) continue;
      fs.cpSync(path.join(post.dir, entry.name), path.join(outDir, postPath(base, post.slug), entry.name), { recursive: true });
    }
  }

  // Optional personal front page at "/" while the blog stays mounted under its base. The sitemap and llms.txt
  // list it first: it is the origin's own page, though it lives outside the base.
  // "/" is San Francisco with the page's links on its signs (home.mjs), and /lite/ the same links as a plain page (#708).
  const homes = front ? [frontPage(site, { dev }), litePage(site, { dev })] : [];
  for (const page of homes) {
    write(outDir, path.join(page.path, "index.html"), page.html);
    write(outDir, frontTwin(page.path), page.markdown);
  }

  write(outDir, sitePath(base, "/llms.txt"), llmsTxt(site, posts, pages, homes));
  write(outDir, sitePath(base, "/notes.json"), notesJson(site, posts));
  write(outDir, sitePath(base, "/feed.xml"), atomFeed(site, posts, rendered));
  write(outDir, sitePath(base, "/sitemap.xml"), sitemap(site, pages, posts, homes));
  // crawlers read robots.txt only at the origin's root, wherever the site is mounted
  write(outDir, "robots.txt", robotsTxt(site));

  // Feature files go in last, so they can be checked against everything the site itself wrote.
  const taken = [];
  for (const f of features) {
    if (!f.staticDir) continue;
    for (const rel of walk(f.staticDir)) {
      if (fs.existsSync(path.join(siteDir, rel)) || fs.existsSync(path.join(ROOT, "static", rel))) taken.push(`features/${f.name}/static/${rel} would replace a file the site already has.`);
      // _headers, _redirects, .assetsignore and their kind are read by the host as rules for the whole site
      if (/^[._]/.test(rel.split(path.sep)[0])) taken.push(`features/${f.name}/static/${rel}: a name that starts with "." or "_" at the top of the site is configuration for the host, not a file to publish.`);
    }
    if (!taken.length) fs.cpSync(f.staticDir, siteDir, { recursive: true });
  }
  if (taken.length) throw new ContentError(`Build failed:\n  ${taken.join("\n  ")}`);

  return { posts, pages, site };
}

/** Every file under dir, as paths relative to it. */
function walk(dir, rel = "") {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const next = path.join(rel, entry.name);
    return entry.isDirectory() ? walk(dir, next) : [next];
  });
}

function hashRename(dir, name) {
  const from = path.join(dir, name);
  const ext = path.extname(name);
  const stem = name.slice(0, -ext.length);
  const sum = createHash("sha256").update(fs.readFileSync(from)).digest("hex").slice(0, 8);
  const hashed = `${stem}-${sum}${ext}`;
  fs.renameSync(from, path.join(dir, hashed));
  return hashed;
}

function write(outDir, rel, content) {
  const file = path.join(outDir, rel);
  // Two routes can name one file (/blog// and /blog/, or /Blog/ where case does not count).
  // The build writes each file once, so the second is a mistake, never a replacement.
  if (fs.existsSync(file)) throw new ContentError(`Build failed:\n  ${rel} would be written twice: two pages, or a page and a file, have the same address.`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

export { ContentError };
