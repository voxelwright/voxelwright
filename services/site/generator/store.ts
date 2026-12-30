// @ts-nocheck
// The blog from the post store, for the Worker (services/deploy/blog-pages.mjs).
//
// Posts live in the store (services/deploy/blog-store.mjs), not in a build. A deploy's build leaves only what a
// page needs that a build alone knows, in vendor/shell.json: the site's settings, the hashed stylesheets, the
// painted share cards. The pages are composed from the two by the same functions a build with posts uses, so a
// new design reaches every post with the deploy that brings it, and a post needs no deploy at all.
import { layout } from "./pages.ts";
import { composePages, listFiles } from "./compose.ts";
import { isPageRoute, markdownTwin } from "../lib/paths.ts";

/** Where the build leaves it, in the site's own tree. */
export const SHELL_FILE = "/vendor/shell.json";

const TYPES = { html: "text/html; charset=utf-8", md: "text/markdown; charset=utf-8", txt: "text/plain; charset=utf-8", xml: "application/xml", json: "application/json" };
const byNewest = (a, b) => (a.date === b.date ? a.slug.localeCompare(b.slug) : b.date.localeCompare(a.date));

/**
 * What vendor/shell.json holds.
 * @param {object} o
 * @param {string} o.build     names this build, so a page kept at the edge from another one is not used
 * @param {string} o.renderer  names what post bodies are rendered with (publish-renderer.ts)
 * @param {string[]} o.reserved  names under the base that are the site's own, which no post can have
 */
export function shellContent({ build, renderer, reserved, site, kitCss, siteCss, cards, homes }: { build: string; renderer: string; reserved: string[] }) {
  return { build, renderer, reserved, site, kitCss, siteCss, cards, homes: homes.map(({ path, description }) => ({ path, description })) };
}

/**
 * The blog's pages, Markdown twins and lists.
 * @param {ReturnType<typeof shellContent>} shell
 * @param {{ slug: string, title: string, date: string, summary: string, tags: string[], hero: object | null, body: string,
 *   rendered: { html: string, feedHtml: string, markdown: string } }[]} published
 * @returns {{ get(pathname: string): { body: string, type: string } | null }}
 */
export function composeBlog(shell: ReturnType<typeof shellContent>, published): { get(pathname: string): { body: string; type: string } | null } {
  const { site } = shell;
  const posts = published.map(({ rendered, ...post }) => ({ ...post, draft: false })).sort(byNewest);
  const rendered = new Map(published.map((p) => [p.slug, p.rendered]));
  const { pages, all } = composePages(site, posts, rendered);
  const cards = new Set(shell.cards);
  const files = new Map();
  for (const page of pages) {
    if (page.kind === "post" && !cards.has(page.path.split("/").at(-2))) page.noCard = true;
    files.set(page.path, () => layout(page, site, { kitCss: shell.kitCss, siteCss: shell.siteCss, all }));
    files.set(markdownTwin(page.path, site.base), () => page.markdown);
  }
  for (const [at, text] of Object.entries(listFiles(site, posts, pages, rendered, shell.homes))) files.set(at, text);
  return {
    get(pathname) {
      const make = files.get(pathname);
      return make ? { body: make(), type: TYPES[isPageRoute(pathname) ? "html" : pathname.slice(pathname.lastIndexOf(".") + 1)] } : null;
    },
  };
}
