// @ts-nocheck
// The site's pages and lists from its posts, with no file read or written: the build writes them out
// (build.ts), and the Worker makes them from the post store (store.ts).
import { aboutPage, fittingsPage, notesJson, sections } from "./rack.ts";
import { blogPage, postPage, sectionPage, tagPage, tagsPage } from "./pages.ts";
import { atomFeed, llmsTxt, sitemap } from "./feeds.ts";
import { sitePath, slugify } from "../lib/paths.ts";

/**
 * @param {object} site
 * @param {object[]} posts   newest first (posts.ts `loadPosts`)
 * @param {Map<string, { html: string, feedHtml: string, markdown: string }>} rendered  each post's body, by slug (render.ts)
 * @returns {{ pages: object[], all: object }}  the blog's pages, and what the rail on every page counts
 */
export function composePages(site: { base: string }, posts, rendered: Map<string, { html: string; feedHtml: string; markdown: string }>) {
  const tags = new Map();
  for (const post of posts) {
    for (const name of post.tags) {
      const key = slugify(name);
      if (!tags.has(key)) tags.set(key, { name, posts: [] });
      tags.get(key).posts.push(post);
    }
  }
  const all = { posts, sections: sections(site, posts) };
  const pages = [
    blogPage(site, posts),
    ...all.sections.map((s) => sectionPage(site, s)),
    fittingsPage(site),
    aboutPage(site),
    tagsPage(site, tags),
    ...[...tags.values()].map((t) => tagPage(site, t)),
    // the list is newest first
    ...posts.map((p: { slug: string }, i: number) => postPage(site, p, rendered.get(p.slug), { newer: posts[i - 1], older: posts[i + 1] })),
  ];
  return { pages, all };
}

/** The files that list the posts, by address. `homes` are the origin's own front pages (front.ts), when built. */
export function listFiles(site: { base: string }, posts, pages, rendered, homes = []) {
  const at = (p: string) => sitePath(site.base, p);
  return {
    [at("/llms.txt")]: () => llmsTxt(site, posts, pages, homes),
    [at("/notes.json")]: () => notesJson(site, posts),
    [at("/feed.xml")]: () => atomFeed(site, posts, rendered),
    [at("/sitemap.xml")]: () => sitemap(site, pages, posts, homes),
  };
}
