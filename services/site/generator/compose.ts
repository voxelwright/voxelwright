// The site's pages and lists from its posts, with no file read or written: the build writes them out
// (build.ts), and the Worker makes them from the post store (store.ts).
import { aboutPage, fittingsPage, notesJson, sections } from "./rack.ts";
import { blogPage, postPage, sectionPage, tagPage, tagsPage } from "./pages.ts";
import { atomFeed, llmsTxt, sitemap } from "./feeds.ts";
import { sitePath, slugify } from "../lib/paths.ts";
import type { Site } from "./build.ts";
import type { Page, PageAddress } from "./pages.ts";
import type { Post } from "./posts.ts";
import type { Section } from "./rack.ts";
import type { Rendered } from "./render.ts";

/** A tag as its page lists it: the name it was first written with, and its posts, newest first. */
export interface Tag {
  name: string;
  posts: Post[];
}

/** What the rail on every page counts. */
export interface Listing {
  posts: Post[];
  sections: Section[];
}

/**
 * The blog's pages, and what the rail on every page counts. `posts` are newest first (posts.ts `loadPosts`), and
 * `rendered` has the body of each, by slug.
 */
export function composePages(site: Site, posts: Post[], rendered: Map<string, Rendered>): { pages: Page[]; all: Listing } {
  const tags = new Map<string, Tag>();
  for (const post of posts) {
    for (const name of post.tags) {
      const key = slugify(name);
      if (!tags.has(key)) tags.set(key, { name, posts: [] });
      tags.get(key)!.posts.push(post);
    }
  }
  const all: Listing = { posts, sections: sections(site, posts) };
  const pages = [
    blogPage(site, posts),
    ...all.sections.map((s) => sectionPage(site, s)),
    fittingsPage(site),
    aboutPage(site),
    tagsPage(site, tags),
    ...[...tags.values()].map((t) => tagPage(site, t)),
    // the list is newest first
    ...posts.map((p, i) => postPage(site, p, rendered.get(p.slug)!, { newer: posts[i - 1], older: posts[i + 1] })),
  ];
  return { pages, all };
}

/** The files that list the posts, by address. `homes` are the origin's own front pages (front.ts), when built. */
export function listFiles(site: Site, posts: Post[], pages: Page[], rendered: Map<string, Rendered>, homes: PageAddress[] = []): Record<string, () => string> {
  const at = (p: string) => sitePath(site.base, p);
  return {
    [at("/llms.txt")]: () => llmsTxt(site, posts, pages, homes),
    [at("/notes.json")]: () => notesJson(site, posts),
    [at("/feed.xml")]: () => atomFeed(site, posts, rendered),
    [at("/sitemap.xml")]: () => sitemap(site, pages, posts, homes),
  };
}
