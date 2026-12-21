// The picture viewer (static/viewer.js) and the two posts that use it: the sums behind zoom and the
// divider, every picture a reader can choose, and the words the posts tell them to press.
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { heldTo, levelDown, levelUp, splitAt, stepFrom, zoomAbout } from "../static/viewer.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

// ---- the posts' scripts run as they are, with a viewer that only notes what it was asked for
const calls = (globalThis.viewerCalls = []);
const STAND_IN = `export const comparison = (after, name, id) => ({ after, name, id });
export const viewer = async (host, options) => { globalThis.viewerCalls.push({ host, ...options }); };
export const zoomPicture = async (image) => { globalThis.viewerCalls.push({ zooms: image.alt }); };`;
registerHooks({
  resolve: (name, context, next) => (name === "/blog/viewer.js" ? { url: `data:text/javascript,${encodeURIComponent(STAND_IN)}`, shortCircuit: true } : next(name, context)),
});
globalThis.window = {};
async function run(slug, page) {
  calls.length = 0;
  globalThis.document = page;
  await import(pathToFileURL(path.join(ROOT, "posts", slug, "compare.js")).href);
  return calls.splice(0);
}
const image = (slug, src, block = {}) => ({
  alt: src, dataset: {}, src: pathToFileURL(path.join(ROOT, "posts", slug, src)).href,
  getAttribute: () => src, closest: (selector) => (selector.includes("data-comparison") ? null : block),
});
const block = {};
const before = await run("keeping-the-button", { querySelector: () => image("keeping-the-button", "views/near-front.webp", block) });
const pictures = [...read("posts/five-duelists/index.md").matchAll(/^!\[[^\]]*\]\(([^)]+)\)$/gm)].map((m) => image("five-duelists", m[1]));
const row = { cells: ["Low", "10m 13s", "1,350,573", "20,062", "$1.80–$1.92"].map((textContent) => ({ textContent })) };
const five = await run("five-duelists", { querySelectorAll: (selector) => (selector.includes("tbody") ? Array(5).fill(row) : pictures) });
const viewers = [...before, ...five].filter((call) => call.look);

/** Every state a reader can reach, pressing whatever is not off. */
function* reached({ state, banks, settle = (next) => next, canCompare }) {
  const seen = new Set(), todo = [state];
  while (todo.length) {
    const at = todo.pop(), name = JSON.stringify(at, Object.keys(at).sort());
    if (seen.has(name)) continue;
    seen.add(name);
    yield at;
    for (const bank of banks) for (const item of bank.items(at)) if (!item.off) todo.push(settle({ ...at, [bank.id]: item.value }, bank.id));
    if (canCompare) todo.push(settle({ ...at, compare: !at.compare }, "compare"));
  }
}

test("each post sets up its viewers, and every other picture still zooms", () => {
  assert.equal(before.length, 1);
  assert.equal(before[0].host.id, "duelist");
  assert.equal(before[0].host.after, block);
  assert.equal(block.hidden, true, "the plain picture gives its place to the viewer");
  assert.deepEqual(five.filter((call) => call.look).map((call) => call.host.name), ["history.jpg", "exterior.jpg", "rear.jpg", "cabin.jpg"]);
  assert.deepEqual(five.filter((call) => call.zooms).map((call) => call.zooms), pictures.map((picture) => picture.alt));
});

test("every state a reader can reach shows pictures that are there, and lights one key in each bank", () => {
  for (const viewer of viewers) {
    let states = 0;
    for (const state of reached(viewer)) {
      states++;
      const { left, right } = viewer.look(state);
      for (const side of [left, right].filter(Boolean)) {
        assert.ok(fs.existsSync(new URL(side.src)), `${viewer.label}: ${JSON.stringify(state)} wants ${side.src}`);
        assert.ok(side.alt && side.name, `${viewer.label}: ${side.src} has no words`);
      }
      if (left) assert.ok(left.badge && right.badge, "two pictures are told apart on the glass");
      for (const bank of viewer.banks) {
        const lit = bank.items(state).filter((item) => item.value === state[bank.id]);
        assert.equal(lit.length, 1, `${viewer.label}: ${bank.id} in ${JSON.stringify(state)}`);
        assert.ok(!lit[0].off, `${viewer.label}: a key that is off is lit in ${JSON.stringify(state)}`);
      }
    }
    assert.ok(states > 10, viewer.label);
  }
});

test("the keys the posts tell a reader to press are on their viewers", () => {
  const labels = (calls) => new Set(calls.filter((call) => call.look).flatMap((viewer) => [...reached(viewer)].flatMap((state) => viewer.banks.flatMap((bank) => bank.items(state).map((item) => item.label)))));
  const bold = (slug, words) => { for (const word of words) assert.match(read(`posts/${slug}/index.md`), new RegExp(`\\*\\*${word}\\*\\*`), `${slug} no longer says ${word}`); };
  const first = ["Controls", "Dashboard", "Wheel", "Gameplay", "Inspection", "Reflections", "Traffic", "Distance", "Front"];
  bold("keeping-the-button", first);
  for (const word of first) assert.ok(labels(before).has(word), word);
  bold("five-duelists", ["Workshop", "Wheel"]);
  for (const word of ["Workshop", "Wheel"]) assert.ok(labels(five).has(word), word);
});

test("choosing the wheel takes the AI reference, which has none, off the glass", () => {
  const { state, settle, look } = five.find((call) => call.host?.name === "exterior.jpg");
  const at = settle({ ...state, left: 4, right: 5, angle: "Wheel" }, "angle");
  assert.equal(at.left, 4);
  assert.notEqual(at.right, 5);
  assert.notEqual(at.right, at.left, "and the two sides still differ");
  assert.match(look(at).right.src, /closeup_front_wheel/);
});

test("a page that carries the pictures itself is asked for them first", () => {
  const { state, look } = five.find((call) => call.host?.name === "cabin.jpg");
  window.duelistFrames = { "low-interior.webp": "data:image/webp;base64,AAAA" };
  assert.equal(look(state).left.src, window.duelistFrames["low-interior.webp"]);
  assert.match(look(state).right.src, /views\/persistent-interior\.webp$/);
  delete window.duelistFrames;
});

test("zoom goes up and down its levels and keeps the point under the pointer", () => {
  assert.deepEqual([1, 1.5, 2.4, 4, 6].map(levelUp), [1.5, 2, 3, 6, 1]);
  assert.deepEqual([6, 2.4, 1.5, 1].map(levelDown), [4, 2, 1, 1]);
  const at = { x: 120, y: -40 }, view = zoomAbout({ scale: 1, x: 0, y: 0 }, 3, at);
  assert.deepEqual([view.x + (at.x * 3), view.y + (at.y * 3)], [at.x, at.y]);
});

test("a pan stops at the picture's edge, not the frame's", () => {
  const frame = { width: 800, height: 500 };
  assert.deepEqual(heldTo({ scale: 1, x: 90, y: 90 }, { width: 1600, height: 1000 }, frame), { scale: 1, x: 0, y: 0 });
  assert.deepEqual(heldTo({ scale: 2, x: 999, y: -999 }, { width: 1600, height: 1000 }, frame), { scale: 2, x: 400, y: -250 });
  // a wide picture stands in the frame with room above and below it
  assert.deepEqual(heldTo({ scale: 2, x: 0, y: 200 }, { width: 1600, height: 400 }, frame), { scale: 2, x: 0, y: 0 });
});

test("the divider stays on the picture, and stepping passes what is off", () => {
  const box = { left: 100, width: 400 };
  assert.deepEqual([50, 100, 200, 500, 900].map((x) => splitAt(x, box)), [0, 0, 25, 100, 100]);
  const items = [{ value: "a" }, { value: "b", off: "no" }, { value: "c" }];
  assert.deepEqual([stepFrom(items, "a", 1), stepFrom(items, "c", 1), stepFrom(items, "a", -1)], ["c", "a", "c"]);
});

test("the viewer's sheet stays in the rack and in its light", () => {
  const css = read("static/viewer.css").replace(/\/\*[\s\S]*?\*\//g, "").trim();
  assert.match(css, /^@scope \(\.vx-rack\) \{[\s\S]*\}$/, "an unscoped rule loses to the kit's");
  let depth = 0;
  const closes = [...css.matchAll(/[{}]/g)].filter(([brace]) => (depth += brace === "{" ? 1 : -1) === 0);
  assert.deepEqual(closes.map((m) => m.index), [css.length - 1], "one @scope holds the whole sheet");
  for (const [, shadow] of css.matchAll(/box-shadow:\s*([^;}]+)/g)) assert.match(shadow.trim(), /^(none|var\(--vx-(raised|seated|sunk|bore|glow)\))$/, "a part takes its shadow from the kit's light");
  for (const query of ["prefers-reduced-motion: reduce", "forced-colors: active"]) assert.ok(css.includes(query), query);
});
