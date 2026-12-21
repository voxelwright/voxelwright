// Unit and integration tests for the shared WYSIWYG blog editor (markdown parser, validator,
// editor HTML renderer, and local filesystem draft/publish handler).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  countWords,
  formatFrontMatter,
  isValidSlug,
  newDraftTemplate,
  parseFrontMatter,
  renderEditorBody,
  renderInlineMarkdown,
  setDraftFlag,
  validatePostSource,
} from "../lib/editor/markdown.mjs";
import { handleLocalEditorRequest, isLocalEditorPath } from "../lib/editor/local-store.mjs";

const POSTS_DIR = path.resolve(import.meta.dirname, "..", "posts");

test("all real draft posts in services/site/posts/ parse, validate, and render cleanly for the editor", () => {
  for (const slug of ["five-duelists", "keeping-the-button", "why-a-60-dollar-car-cost-243", "ai-sessions-as-blocks", "kitchen-sink"]) {
    const file = path.join(POSTS_DIR, slug, "index.md");
    assert.ok(fs.existsSync(file), `missing ${slug}/index.md`);
    const source = fs.readFileSync(file, "utf8");
    const checked = validatePostSource(source, { requirePublishable: true });
    assert.equal(checked.ok, true, `${slug} failed validation: ${checked.errors.join("; ")}`);
    assert.equal(checked.data.draft, true, `${slug} should still be draft: true`);

    const rendered = renderEditorBody(checked.body, { assetBase: `/blog/api/asset/${slug}/` });
    assert.ok(rendered.html.length > 100, `${slug} rendered HTML unexpectedly short`);
    if (slug === "five-duelists" || slug === "keeping-the-button") {
      assert.deepEqual(rendered.scripts, ["./compare.js"], `${slug} should preserve compare.js script`);
      assert.match(rendered.html, /data-block="script"/);
    }
    if (slug === "why-a-60-dollar-car-cost-243") {
      assert.match(rendered.html, /data-block="code" data-lang="wgsl"/);
      assert.match(rendered.html, /data-block="table" data-align="none,right,right,right,right,right,right"/);
      assert.match(rendered.html, /data-block="ul"/);
      assert.match(rendered.html, /data-block="ol"/);
    }
    if (slug === "ai-sessions-as-blocks") {
      assert.match(rendered.html, /data-block="raw"/);
    }
  }
});

test("setDraftFlag flips draft cleanly and refuses publishing without a summary", () => {
  const draft = newDraftTemplate({ title: "Test Draft", date: "2026-12-20", summary: "", tags: ["ai"] });
  assert.equal(validatePostSource(draft).ok, true);
  assert.equal(setDraftFlag(draft, false).ok, false, "publishing without summary must fail");

  const withSummary = `${formatFrontMatter({
    title: "Test Draft",
    date: "2026-12-20",
    summary: "Ready to ship.",
    tags: ["ai", "voxelwright"],
    draft: true,
  })}\n\nParagraph with **bold** and \`code\`.\n`;
  const pub = setDraftFlag(withSummary, false);
  assert.equal(pub.ok, true);
  assert.match(pub.source, /^draft: false$/m);
  assert.match(pub.source, /Paragraph with \*\*bold\*\* and `code`\./);
  const back = setDraftFlag(pub.source, true);
  assert.equal(back.ok, true);
  assert.match(back.source, /^draft: true$/m);
  assert.equal(countWords(parseFrontMatter(pub.source).body), 5);
});

test("local editor handler lists, creates, edits, detects 409 conflicts, serves assets, and publishes", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-editor-local-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.cpSync(path.join(POSTS_DIR, "why-a-60-dollar-car-cost-243"), path.join(tmp, "why-a-60-dollar-car-cost-243"), { recursive: true });

  assert.equal(isLocalEditorPath("/blog/drafts/"), true);
  assert.equal(isLocalEditorPath("/blog/edit/five-duelists/"), true);
  assert.equal(isLocalEditorPath("/blog/api/posts"), true);
  assert.equal(isLocalEditorPath("/blog/"), false);
  assert.equal(isLocalEditorPath("/blog/five-duelists/"), false);

  const req = (p, init = {}) => new Request(`http://localhost:4321${p}`, init);
  const writeHeaders = { Origin: "http://localhost:4321", "X-VW-Blog-Editor": "1" };

  // Drafts dashboard & CSP
  const dash = await handleLocalEditorRequest(req("/blog/drafts/"), { postsDir: tmp });
  assert.equal(dash.status, 200);
  assert.match(dash.headers.get("Content-Security-Policy"), /script-src 'self'/);
  assert.doesNotMatch(dash.headers.get("Content-Security-Policy"), /script-src[^;]*unsafe-inline/);
  assert.match(await dash.text(), /Why my \$60 AI car ended up costing \$243/);

  // Create new draft
  const cross = await handleLocalEditorRequest(
    req("/blog/api/posts", { method: "POST", headers: { Origin: "https://evil.example", "X-VW-Blog-Editor": "1" }, body: JSON.stringify({ title: "Bad", slug: "bad" }) }),
    { postsDir: tmp },
  );
  assert.equal(cross.status, 403);

  const created = await handleLocalEditorRequest(
    req("/blog/api/posts", { method: "POST", headers: { ...writeHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ title: "New Story", slug: "new-story", tags: ["voxelwright"] }) }),
    { postsDir: tmp },
  );
  assert.equal(created.status, 201);
  const { sha: initialSha } = await created.json();

  // Save updated markdown + conflict on stale SHA
  const updatedMd = `${formatFrontMatter({
    title: "New Story",
    date: "2026-12-20",
    summary: "Short summary for publishing.",
    tags: ["voxelwright"],
    draft: true,
  })}\n\nUpdated body copy.\n`;
  const saved = await handleLocalEditorRequest(
    req("/blog/api/post/new-story", { method: "PUT", headers: { ...writeHeaders, "Content-Type": "text/markdown", "If-Match": initialSha }, body: updatedMd }),
    { postsDir: tmp },
  );
  assert.equal(saved.status, 200);
  const { sha: nextSha } = await saved.json();
  assert.notEqual(nextSha, initialSha);

  const stale = await handleLocalEditorRequest(
    req("/blog/api/post/new-story", { method: "PUT", headers: { ...writeHeaders, "Content-Type": "text/markdown", "If-Match": initialSha }, body: updatedMd + "\nMore.\n" }),
    { postsDir: tmp },
  );
  assert.equal(stale.status, 409);

  // Publish & unpublish
  const published = await handleLocalEditorRequest(
    req("/blog/api/post/new-story/publish", { method: "POST", headers: { ...writeHeaders, "Content-Type": "application/json", "If-Match": nextSha }, body: JSON.stringify({ source: updatedMd, sha: nextSha }) }),
    { postsDir: tmp },
  );
  assert.equal(published.status, 200);
  const pubJson = await published.json();
  assert.equal(pubJson.draft, false);
  assert.match(fs.readFileSync(path.join(tmp, "new-story", "index.md"), "utf8"), /^draft: false$/m);

  // Assets: valid image ok, index.md & traversal blocked
  const img = await handleLocalEditorRequest(req("/blog/api/asset/why-a-60-dollar-car-cost-243/fleet.jpg"), { postsDir: tmp });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("Content-Type"), "image/jpeg");
  const blocked = await handleLocalEditorRequest(req("/blog/api/asset/why-a-60-dollar-car-cost-243/index.md"), { postsDir: tmp });
  assert.equal(blocked.status, 400);

  // Hardening: missing Origin, missing If-Match, and reserved slugs rejected
  const noOrigin = await handleLocalEditorRequest(
    req("/blog/api/posts", { method: "POST", headers: { "X-VW-Blog-Editor": "1", "Content-Type": "application/json" }, body: JSON.stringify({ title: "No Origin", slug: "no-origin" }) }),
    { postsDir: tmp },
  );
  assert.equal(noOrigin.status, 403);
  const noIfMatch = await handleLocalEditorRequest(
    req("/blog/api/post/new-story", { method: "PUT", headers: { ...writeHeaders, "Content-Type": "text/markdown" }, body: updatedMd }),
    { postsDir: tmp },
  );
  assert.equal(noIfMatch.status, 428);
  for (const reserved of ["drafts", "edit", "api"]) {
    assert.equal(isValidSlug(reserved), false, `${reserved} must be rejected`);
  }
});

test("review regressions: unquoted YAML mapping syntax rejected, bold around code & multi-line embeds preserved", () => {
  const badYaml = "---\ntitle: Foo: bar\ndate: 2026-12-20\nsummary: \"ok\"\ntags: [ai]\ndraft: true\n---\n\nHi.\n";
  const checked = validatePostSource(badYaml);
  assert.equal(checked.ok, false);
  assert.match(checked.errors.join("; "), /must be quoted in YAML/);

  assert.equal(renderInlineMarkdown("Check **fix `rough` here** now."), "Check <strong>fix <code>rough</code> here</strong> now.");

  const multiEmbed = renderEditorBody('<engine-scene\n  src="scene.json"\n  alt="A scene">\n\nAfter.');
  assert.match(multiEmbed.html, /data-block="raw"/);
  assert.match(multiEmbed.html, /alt=&quot;A scene&quot;/);
  assert.match(multiEmbed.html, /<p>After\.<\/p>/);
});
