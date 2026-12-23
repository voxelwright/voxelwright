// Publishing without a deploy: what the Worker composes (generator/store.mjs) and what the editor renders
// (lib/editor/publish-render.mjs) must be exactly what a build of the same posts writes.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { build } from "../generator/build.mjs";
import { composeBlog, SHELL_FILE } from "../generator/store.mjs";
import { buildPublishRenderer } from "../generator/publish-renderer.mjs";
import { LANGS, renderPost, THEMES } from "../generator/markdown.mjs";
import { loadPosts } from "../generator/posts.mjs";
import { LANG_MODULES, THEME_MODULES } from "../lib/editor/publish-langs.mjs";
import { postPath, sitePath } from "../lib/paths.mjs";
import site from "../site.config.mjs";

const POSTS = path.resolve(import.meta.dirname, "../posts");
let tmp, renderForPublish;
before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-live-"));
  await buildPublishRenderer(path.join(tmp, "publish"));
  fs.writeFileSync(path.join(tmp, "publish/package.json"), '{"type":"module"}');
  ({ renderForPublish } = await import(path.join(tmp, "publish/render.js")));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const walk = (dir, rel = "") => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir, path.join(rel, e.name)) : [path.join(rel, e.name)]));
const publishable = (text) => text.replace(/^draft: true$/m, "draft: false").replace(/^summary: ""$/m, 'summary: "A summary."');

/** Every real post, published, in a folder of its own; `only` keeps some. */
function postsFolder(name, only) {
  const dir = path.join(tmp, name);
  for (const { slug } of loadPosts(POSTS, { includeDrafts: true }).posts.filter((p) => only(p.slug))) {
    fs.cpSync(path.join(POSTS, slug), path.join(dir, slug), { recursive: true });
    const file = path.join(dir, slug, "index.md");
    fs.writeFileSync(file, publishable(fs.readFileSync(file, "utf8")));
  }
  return dir;
}
const buildPosts = async (name, postsDir) => {
  const outDir = path.join(tmp, name);
  await build({ outDir, postsDir, site, personalHome: true });
  return outDir;
};
/** What a deploy's build leaves for the Worker. */
const buildShell = async () => {
  const outDir = path.join(tmp, "shell");
  await build({ outDir, site, personalHome: true, shell: true });
  return { outDir, shell: JSON.parse(fs.readFileSync(path.join(outDir, sitePath(site.base, SHELL_FILE)), "utf8")) };
};
/** What the editor sends for a post, as the Worker keeps it. */
async function published(postsDir, slug) {
  const dir = path.join(postsDir, slug);
  const { rendered, hero, errors } = await renderForPublish(fs.readFileSync(path.join(dir, "index.md"), "utf8"), {
    slug, files: walk(dir).filter((f) => f !== "index.md"), read: async (f) => new Uint8Array(fs.readFileSync(path.join(dir, f))),
  });
  assert.deepEqual(errors, [], slug);
  const [{ title, date, summary, tags, body }] = loadPosts(postsDir, { includeDrafts: false }).posts.filter((p) => p.slug === slug);
  return { slug, title, date, summary, tags, hero, body, rendered };
}
/** The build's pages, twins and lists of the blog, by address. */
const pagesOf = (outDir) => walk(outDir).map((f) => "/" + f.split(path.sep).join("/"))
  .filter((f) => f.startsWith(site.base) && !f.startsWith(sitePath(site.base, "/vendor/")) && /(?:\/index\.html|\.md|feed\.xml|sitemap\.xml|llms\.txt|notes\.json)$/.test(f))
  .map((f) => [f.replace(/\/index\.html$/, "/"), fs.readFileSync(path.join(outDir, f), "utf8")]);

test("the store's posts over a deploy's build give the pages a build with those posts gives", async () => {
  const slugs = loadPosts(POSTS, { includeDrafts: true }).posts.map((p) => p.slug);
  const everything = postsFolder("all", () => true);
  const { outDir, shell } = await buildShell();
  const built = await buildPosts("built", everything);
  const posts = await Promise.all(slugs.map((slug) => published(everything, slug)));
  const blog = composeBlog(shell, posts);
  const pages = pagesOf(built);
  assert.ok(pages.length > slugs.length * 2);
  for (const [at, text] of pages) {
    const made = blog.get(at);
    assert.ok(made, at);
    // a post with neither a hero nor a painted card shows the home card until it has one
    const { hero } = posts.find((p) => postPath(site.base, p.slug) === at) ?? { hero: true };
    if (!hero && !shell.cards.includes(at.split("/").at(-2))) { assert.match(made.body, /og\/home\.png/); continue; }
    assert.ok(made.body === text, `${at} differs from the build's`);
  }
  assert.deepEqual(pagesOf(outDir), [], "a deploy holds no page of the blog, so none can hide the store's");
  // the site's own files are in both, but for the posts' folders and what the Worker needs
  const own = (dir) => walk(dir).filter((f) => !/^blog\/(?:vendor\/(?:publish|shell)|index\.html)/.test(f) && !/(?:\.md|\.html|\.xml|notes\.json|llms\.txt)$/.test(f) && !slugs.some((s) => f.startsWith(`blog/${s}/`))).sort();
  assert.deepEqual(own(outDir), own(built));
});

test("a post that is not published is on no page", async () => {
  const everything = postsFolder("un-posts", () => true);
  const { shell } = await buildShell();
  const [first, ...rest] = await Promise.all(loadPosts(everything, { includeDrafts: false }).posts.map((p) => published(everything, p.slug)));
  const blog = composeBlog(shell, rest);
  for (const at of [postPath(site.base, first.slug), `${site.base}${first.slug}.md`]) assert.equal(blog.get(at), null);
  for (const at of ["", "feed.xml", "sitemap.xml", "llms.txt", "notes.json"]) assert.ok(!blog.get(site.base + at).body.includes(`/${first.slug}`), at);
  assert.equal(blog.get(`${site.base}site.js`), null, "a file is not a page");
  assert.ok(composeBlog(shell, []).get(site.base), "a blog with no posts still has its pages");
});

test("the editor colours code as the build does, in every language", async () => {
  assert.deepEqual([Object.keys(LANG_MODULES), Object.keys(THEME_MODULES)], [LANGS, THEMES]);
  const samples = {
    ts: "const a: Map<string, number> = new Map(); // note\nexport type B = keyof typeof a;", tsx: "const A = () => <b className=\"x\">{1 + 2}</b>;", js: "for await (const x of y) { `${x}` ?? /a+/gi }", jsx: "<A b={c} />",
    json: '{ "a": [1, true, null] }', bash: 'for f in *.md; do echo "${f%.md}"; done | sort -u', shell: "$ npm run check -- --ci", html: "<style>a{color:red}</style><script>let a = 1</script>", css: "a:hover > b { color: rgb(1 2 3 / 0.5) }",
    md: "# Title\n\n- **a** [b](c)\n\n```js\nlet a\n```", yaml: "a: &x [1, 'b']\nc: |\n  text", toml: '[a]\nb = "c" # d', rust: "impl<'a> A<'a> { fn b(&self) -> u32 { 0x1f_u32 } }", python: '@a\nasync def b(c: int = 1) -> str:\n    return f"{c!r}"',
    glsl: "uniform vec3 a; void main() { gl_FragColor = vec4(a, 1.0); }", wgsl: "@group(0) @binding(1) var<storage, read> a: array<vec3f>;\nfn b() -> f32 { return 1.0; }", diff: "--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y", sql: "SELECT a, count(*) FROM b WHERE c = 'd' GROUP BY 1;",
  };
  assert.deepEqual(Object.keys(samples), LANGS);
  const body = Object.entries({ ...samples, unknown: "plain <text>" }).map(([lang, code]) => `~~~${lang}\n${code}\n~~~`).join("\n\n") + "\n";
  const { errors, rendered } = await renderForPublish(`---\ntitle: Code\ndate: 2026-01-02\nsummary: "All of it."\ntags: [a]\ndraft: false\n---\n\n${body}`, { slug: "code", files: [], read: async () => assert.fail("nothing to read") });
  assert.deepEqual(errors, []);
  const built = renderPost(body, { file: "x", lineOffset: 0, dir: tmp, basePath: "/blog/code/", base: "/blog/", origin: "https://zahynailo.dev" });
  assert.equal(rendered.html, built.html);
  assert.equal(rendered.feedHtml, built.feedHtml);
});

test("what would fail a build stops a publish, and so does a missing picture", async () => {
  const errorsOf = async (body, files = []) => (await renderForPublish(`---\ntitle: T\ndate: 2026-01-02\nsummary: "S."\ntags: [a]\ndraft: false\n---\n\n${body}\n`, { slug: "t", files, read: async () => new Uint8Array(8) })).errors.join("\n");
  assert.match(await errorsOf("![A](gone.jpg)"), /gone\.jpg is not in the post's folder/);
  assert.equal(await errorsOf("![A](views/there.jpg)\n\nWords.", ["views/there.jpg"]), "");
  assert.match(await errorsOf('Words.\n\n<engine-scene src="nope.json" alt="x">'), /t\/index\.md:11 <engine-scene> src="nope\.json" does not exist/);
  assert.match(await errorsOf("[away](/voxelmorphism/)"), /leaves the site/);
});
