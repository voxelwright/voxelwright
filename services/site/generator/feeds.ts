// llms.txt, Atom feed, sitemap and robots.txt.
import { escapeHtml as x } from "../lib/html.ts";
import { frontTwin, markdownTwin, postPath, sitePath } from "../lib/paths.ts";
import type { Site } from "./build.ts";
import type { Page, PageAddress } from "./pages.ts";
import type { Post } from "./posts.ts";
import type { Rendered } from "./render.ts";

/**
 * https://llmstxt.org: H1, a blockquote summary, then H2 sections of links. `fronts` are the personal front pages at the
 * origin's "/" and "/lite/" (generator/front.ts) when the site is mounted below it and the front page is built.
 */
export function llmsTxt(site: Site, posts: Post[], pages: Page[], fronts: PageAddress[] = []): string {
  const abs = (p: string) => site.origin + markdownTwin(p, site.base);
  const at = (p: string) => site.origin + sitePath(site.base, p);
  // posts have their own section
  const pageLinks = pages.filter((p) => p.kind !== "post");
  return [
    `# ${site.title}`,
    "",
    `> ${site.description}`,
    "",
    `Every page here has a Markdown version at the same address with \`.md\` instead of the trailing slash (\`${site.base}\` is \`${markdownTwin(site.base, site.base)}\`). The links below point to those versions.`,
    "",
    "## Posts",
    "",
    ...(posts.length ? posts.map((p) => `- [${p.title}](${abs(postPath(site.base, p.slug))}): ${p.summary || "Draft."}`) : ["No posts yet."]),
    "",
    "## Pages",
    "",
    ...fronts.map((f) => `- [${f.path === "/" ? "Home" : "Home, the light page"}](${site.origin}${frontTwin(f.path)}): ${f.description}`),
    ...pageLinks.map((p) => `- [${p.path === "/" ? "Home" : p.title}](${abs(p.path)})`),
    "",
    "## Optional",
    "",
    `- [Atom feed](${at("/feed.xml")}): every post with full content`,
    `- [Sitemap](${at("/sitemap.xml")})`,
    "",
  ].join("\n");
}

export function atomFeed(site: Site, posts: Post[], renderedBySlug: Map<string, Rendered>): string {
  const updated = posts.length ? `${posts[0].date}T00:00:00Z` : "1970-01-01T00:00:00Z";
  const entries = posts.slice(0, 30).map((p) => {
    const url = site.origin + postPath(site.base, p.slug);
    return `  <entry>
    <title>${x(p.title)}</title>
    <id>${x(url)}</id>
    <link rel="alternate" type="text/html" href="${x(url)}"/>
    <link rel="alternate" type="text/markdown" href="${x(site.origin + markdownTwin(postPath(site.base, p.slug), site.base))}"/>
    <published>${p.date}T00:00:00Z</published>
    <updated>${p.date}T00:00:00Z</updated>
${p.tags.map((t) => `    <category term="${x(t)}"/>`).join("\n")}
    <summary>${x(p.summary)}</summary>
    <content type="html">${x(renderedBySlug.get(p.slug)!.feedHtml)}</content>
  </entry>`;
  });
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="${x(site.language)}">
  <title>${x(site.title)}</title>
  <subtitle>${x(site.description)}</subtitle>
  <id>${x(site.origin + site.base)}</id>
  <link rel="alternate" type="text/html" href="${x(site.origin + site.base)}"/>
  <link rel="self" type="application/atom+xml" href="${x(site.origin + sitePath(site.base, "/feed.xml"))}"/>
  <updated>${updated}</updated>
  <author><name>${x(site.author)}</name></author>
${entries.join("\n")}
</feed>
`;
}

/** Every page, and the personal front pages ("/", "/lite/") first when `fronts` are given (see llmsTxt). */
export function sitemap(site: Site, pages: Page[], posts: Post[], fronts: PageAddress[] = []): string {
  const dates = new Map(posts.map((p) => [postPath(site.base, p.slug), p.date]));
  const urls = [...fronts, ...pages]
    .filter((p) => p.path.endsWith("/"))
    .map((p) => `  <url><loc>${x(site.origin + p.path)}</loc>${dates.has(p.path) ? `<lastmod>${dates.get(p.path)}</lastmod>` : ""}</url>`);
  return `<?xml version="1.0" encoding="utf-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>
`;
}

/** Crawlers named so their operators see an explicit welcome. Everything is allowed. */
const AI_CRAWLERS = [
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "Claude-User",
  "Claude-SearchBot",
  "anthropic-ai",
  "PerplexityBot",
  "Perplexity-User",
  "Google-Extended",
  "Applebot-Extended",
  "CCBot",
  "meta-externalagent",
  "Amazonbot",
  "DuckAssistBot",
  "MistralAI-User",
];

export function robotsTxt(site: Site): string {
  return [
    "# People, search engines and AI agents are all welcome.",
    `# Markdown versions of every page: see ${sitePath(site.base, "/llms.txt")}`,
    "",
    "User-agent: *",
    "Allow: /",
    "",
    ...AI_CRAWLERS.map((ua) => `User-agent: ${ua}`),
    "Allow: /",
    "",
    `Sitemap: ${site.origin}${sitePath(site.base, "/sitemap.xml")}`,
    "",
  ].join("\n");
}
