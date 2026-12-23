// The blog as rack hardware (generator/rack.mjs): one cap an action, no lamp that cannot be lit or is
// not there when dark, nothing drawn outside the kit's light, and only published words in the search.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { build, rackPictures } from "../generator/build.mjs";
import { HARDWARE_BUILD_KEY, HARDWARE_PICKED_KEY, HARDWARE_PRESETS, linkWithFinish, saveHardwareBuild, takeFinish } from "voxelmorphism/hardware-theme";
import { hero, sections, WEAR } from "../generator/rack.mjs";
import { search } from "../static/rack/search.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const SITE = (await import("../site.config.mjs")).default;
const out = fs.mkdtempSync(path.join(os.tmpdir(), "site-rack-"));
process.on("exit", () => fs.rmSync(out, { recursive: true, force: true }));
const drafts = await build({ outDir: path.join(out, "drafts"), drafts: true });
await build({ outDir: path.join(out, "live") });

const pages = (dir) => fs.readdirSync(path.join(out, dir), { recursive: true })
  .filter((f) => f.endsWith(".html") && !f.includes(`vendor${path.sep}`))
  .map((f) => [f, fs.readFileSync(path.join(out, dir, f), "utf8")])
  .filter(([, html]) => html.includes('class="vx-rack"'));
const elements = (html, name) => [...html.matchAll(new RegExp(`<(\\w+)([^>]*\\bclass="[^"]*\\b${name}(?![\\w-])[^"]*"[^>]*)>`, "g"))].map((m) => ({ tag: m[1], attrs: m[2], at: m.index }));

test("a key has one cap: its shortcut is etched on it, answers once, and is never a second key", () => {
  const all = pages("drafts");
  assert.ok(all.length > 8, "home, posts, topics, tags, about, fittings and 404");
  for (const [file, html] of all) {
    const pressed = [...html.matchAll(/\sdata-press="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(pressed.filter((k, i) => pressed.indexOf(k) !== i), [], `${file}: two keys answer to one press`);
    const etched = [...html.matchAll(/class="vx-craft-corner"[^>]*>([^<]+)</g)].map((m) => m[1]);
    for (const k of pressed) assert.ok(etched.includes(k), `${file}: ${k} works but is not etched on its key`);
    assert.doesNotMatch(html, /<kbd class="vx-craft-kbd"/, `${file}: a second cap names a shortcut`);
    assert.doesNotMatch(html, /vx-craft-key[^>]*>(?:(?!<\/(?:a|button|span)>).)*<\/(?:a|button)>\s*<kbd/s, `${file}: a shortcut stands beside its key`);
  }
});

// The page's own small script (WEAR) dresses it before the first paint; static/rack.js then keeps the finish with the
// kit's takeFinish. Both read the same address, so they must come to the same finish (#2436).
test("a finish picked in the game is worn here from the first paint, and kept", () => {
  const memory = () => { const kept = new Map(); return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) }; };
  const firstPaint = (localStorage, hash) => {
    const worn = {}, element = () => ({ dataset: {}, style: { setProperty() {} }, setAttribute: (k, v) => { worn[k] = String(v); } });
    const document = { documentElement: element(), body: element(), addEventListener() {} };
    new Function("document", "localStorage", "location", "navigator", "addEventListener", WEAR.replace(/<\/?script>/g, ""))(document, localStorage, { hash }, { platform: "" }, () => {});
    return worn["data-vx-enclosure"];
  };
  const kept = (localStorage, hash) => {
    takeFinish({ localStorage, location: { hash, pathname: "/blog/", search: "" }, history: { state: null, replaceState() {} } });
    return firstPaint(localStorage, "");
  };
  for (const [id, { build }] of Object.entries(HARDWARE_PRESETS)) {
    const game = memory();
    saveHardwareBuild(build, game);
    game.setItem(HARDWARE_PICKED_KEY, "2000");
    const hash = new URL(linkWithFinish("https://zahynailo.dev/blog/", game)).hash;
    for (const [mine, at] of [[null, 0], ["atomic-purple", 1000], ["atomic-purple", 3000]]) {
      const blog = memory();
      if (mine) { saveHardwareBuild(HARDWARE_PRESETS[mine].build, blog); blog.setItem(HARDWARE_PICKED_KEY, String(at)); }
      const want = at > 2000 ? "purple-poly" : build.enclosure;
      assert.equal(firstPaint(blog, hash), want, `${id} over ${mine} of ${at}: first paint`);
      assert.equal(kept(blog, hash), want, `${id} over ${mine} of ${at}: kept`);
    }
  }
  assert.equal(firstPaint(memory(), "#finish=constructor.zz"), HARDWARE_PRESETS["obsidian-walnut"].build.enclosure);
  assert.ok(HARDWARE_BUILD_KEY);
});

test("a part with a lamp has a state that lights it", () => {
  const state = /\baria-(?:pressed|selected|current)=/;
  for (const [file, html] of pages("drafts")) {
    for (const seg of elements(html, "vx-craft-seg")) assert.match(seg.attrs, state, `${file}: a segment whose lamp can never light`);
    for (const swatch of elements(html, "vx-craft-swatch")) assert.match(swatch.attrs, state, `${file}: a swatch whose lamp can never light`);
    for (const led of elements(html, "vx-craft-led")) {
      const holder = html.slice(Math.max(0, led.at - 600), led.at);
      assert.match(holder, /aria-pressed=|type="checkbox"|class="ais-opts"/, `${file}: a lamp with no state to show`);
    }
  }
  const { rack, segments } = { rack: fs.readFileSync(path.join(ROOT, "static/rack.js"), "utf8"), segments: fs.readFileSync(path.join(ROOT, "static/rack/export.js"), "utf8") };
  assert.doesNotMatch(rack, /className = "vx-craft-seg/, "a script's plain key is a cap, not a segment");
  assert.match(segments, /setAttribute\("aria-selected"/);
});

test("everything to press on a page is a hardware part", () => {
  for (const [file, html] of pages("drafts")) {
    for (const [, attrs] of html.matchAll(/<button\b([^>]*)>/g)) assert.match(attrs, /class="[^"]*\b(?:vx-craft-|rack-|cmp-)/, `${file}: <button${attrs}>`);
    assert.doesNotMatch(html, /class="[^"]*\bvx-(?:toggle-button|button|groove|navbar)\b/, `${file}: a part of the older kit`);
  }
});

test("the rack's sheets take light and colour from the kit", () => {
  const sheets = ["site.css", "post.css", "about.css", "fittings.css", "ai-session.css", "ramble.css", "rack/windows.css"];
  for (const name of sheets) {
    const css = fs.readFileSync(path.join(ROOT, "static", name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.deepEqual(css.match(/#[0-9a-f]{3,8}\b(?=[^{}]*[;}])|\brgba?\(|\bhsla?\(/gi) ?? [], [], `${name}: a colour of its own`);
    for (const [, value] of css.matchAll(/(?:box|text)-shadow:\s*([^;}]+)/g)) assert.match(value.trim(), /^(?:none|var\(--vx-(?:raised|seated|sunk|bore|glow)\))$/, `${name}: a shadow of its own`);
  }
});

test("the rail counts the notes its tags bring, and each section has a page", () => {
  const [, home] = pages("drafts").find(([file]) => file === path.join("blog", "index.html"));
  for (const { slug, name, posts } of sections(SITE, drafts.posts)) {
    const link = home.match(new RegExp(`<a class="vx-craft-link" href="/blog/topics/${slug}/"[^>]*>(.*?)</a>`))?.[1];
    assert.ok(link?.includes(name), name);
    assert.equal(Number(link.match(/vx-craft-count">(\d+)/)?.[1] ?? 0), posts.length, name);
    const page = fs.readFileSync(path.join(out, "drafts/blog/topics", slug, "index.html"), "utf8");
    for (const post of posts) assert.ok(page.includes(`href="/blog/${post.slug}/"`), `${name}: ${post.slug}`);
  }
});

test("with nothing published the blog says so, and no draft's words leave the build", () => {
  const live = path.join(out, "live/blog");
  const notes = JSON.parse(fs.readFileSync(path.join(live, "notes.json"), "utf8"));
  const published = drafts.posts.filter((p) => !p.draft);
  assert.deepEqual(notes.map((n) => n.url), published.map((p) => `/blog/${p.slug}/`));
  const home = fs.readFileSync(path.join(live, "index.html"), "utf8");
  if (!published.length) assert.match(home, /Nothing published yet/);
  for (const draft of drafts.posts.filter((p) => p.draft)) {
    assert.ok(!home.includes(draft.title), draft.slug);
    assert.ok(!fs.existsSync(path.join(live, draft.slug)), draft.slug);
  }
});

test("the hero is the owner's picture, or the drawn map while there is none", () => {
  const html = hero({ ...SITE, rackPictures: rackPictures() }), there = fs.existsSync(path.join(ROOT, "static/rack/hero.webp"));
  assert.equal(/<picture>/.test(html), there);
  assert.equal(/rack-hero-map/.test(html), !there);
  if (!there) assert.doesNotMatch(html, /<img/, "nothing stands in for the picture");
});

test("the search wants every word, and a title before the text", () => {
  const note = (title, text = "", tags = [], summary = "") => ({ title, text, tags, summary });
  const notes = [note("Tyres", "the engine and its core"), note("The engine", "streets"), note("Streets", "tyres", ["engine"])];
  assert.deepEqual(search(notes, "").length, 3);
  assert.deepEqual(search(notes, "ENGINE").map((n) => n.title), ["The engine", "Streets", "Tyres"]);
  assert.deepEqual(search(notes, "engine tyres").map((n) => n.title), ["Tyres", "Streets"]);
  assert.deepEqual(search(notes, "boats"), []);
});
