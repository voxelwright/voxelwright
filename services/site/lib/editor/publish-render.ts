// Renders a post in the owner's browser when they publish it, with the build's own renderer
// (generator/render.ts), so it can go live without a build. The Worker cannot: colouring code takes
// far longer than the CPU time a request gets on the Workers Free plan.
import { renderPost, useHighlighter } from "../../generator/render.ts";
import { heroPicture, openingPicture } from "../picture.ts";
import { normalizeBase, postPath, sitePath } from "../paths.ts";
import siteConfig from "../../site.config.mjs";
import { validatePostSource } from "./markdown.ts";

/** Where the build says which renderer this is (generator/store.ts). */
export const RENDERER_PATH = sitePath(normalizeBase(siteConfig.base), "/vendor/publish/version.json");
const HAS_CODE = /^[ \t>*+-]*(?:```|~~~)/m;

export type PublishRender = { errors: string[]; rendered?: { html: string; feedHtml: string; markdown: string }; hero?: ReturnType<typeof heroPicture> };

/**
 * @param {string} source  the post's index.md
 * @param {object} o
 * @param {string} o.slug
 * @param {string[]} o.files  every file in the post's folder, as paths relative to it
 * @param {(file: string) => Promise<Uint8Array>} o.read
 * @returns {Promise<{ errors: string[], rendered?: { html: string, feedHtml: string, markdown: string }, hero?: object | null }>}
 */
export async function renderForPublish(source: string, { slug, files, read }: { slug: string; files: string[]; read: (file: string) => Promise<Uint8Array> }): Promise<PublishRender> {
  const checked = validatePostSource(source, { requirePublishable: true });
  if (!checked.ok) return { errors: checked.errors };
  const { body } = checked;
  // coloured code in a session or a model's note counts too
  const sessions = files.filter((f) => f.endsWith(".json") && body.includes(f));
  const texts = new Map(await Promise.all(sessions.map(async (f): Promise<[string, string]> => [f, new TextDecoder().decode(await read(f))])));
  if (HAS_CODE.test(body) || [...texts.values()].some((t) => /```|~~~|"code"/.test(t))) useHighlighter(await (await import("./publish-shiki.ts")).load());

  const have = new Set(files.flatMap((f) => [f, ...f.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"))]));
  const clean = (p: string) => p.replace(/^\.\//, "");
  const base = normalizeBase(siteConfig.base);
  const { errors, html, feedHtml, markdown } = renderPost(body, {
    file: `${slug}/index.md`,
    lineOffset: source.replace(/\r\n/g, "\n").slice(0, -body.length || undefined).split("\n").length - 1,
    folder: { name: slug, has: (f: string) => have.has(clean(f)), text: (f: string) => texts.get(clean(f)) ?? "" },
    basePath: postPath(base, slug),
    base,
    origin: siteConfig.origin.replace(/\/+$/, ""),
  });
  // the build finds a missing picture only as a broken link (scripts/check.ts); here it would be live already
  for (const [, src] of html.matchAll(/<img\b[^>]*\ssrc="([^"]+)"/g)) {
    const at = postPath(base, slug);
    if (src.startsWith(at) && !have.has(decodeURIComponent(src.slice(at.length)))) errors.push(`the picture ${src.slice(at.length)} is not in the post's folder.`);
  }
  if (errors.length) return { errors };
  const opening = openingPicture(body);
  return { errors, rendered: { html, feedHtml, markdown }, hero: heroPicture(opening, opening && have.has(opening.name) ? await read(opening.name) : null) };
}
