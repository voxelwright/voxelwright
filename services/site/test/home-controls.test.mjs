// The front page's controls: light enough to paint with the page, and markup, script and sheet that agree.
// test/fixtures/home-controls.mjs is the same thing in a browser: sizes, keyboard, screenshots.
import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { homeControls, homeControlsCss } from "../generator/home-controls.ts";
import { trimmedHardwareCss } from "../generator/trim-css.ts";
import { DIGITS } from "../../../engine/kit/src/core/seven-segment.ts";

// what a browser is sent: its types are stripped (generator/scripts.ts)
const script = stripTypeScriptTypes(fs.readFileSync(new URL("../static/home/controls.ts", import.meta.url), "utf8"));
const html = homeControls([{ name: "A <b>", url: "https://example.org/?a&b" }, { name: "No link" }]);
const css = homeControlsCss("/blog/");
const kb = (text) => gzipSync(text, { level: 9 }).length / 1024;

test("the controls fit in the page's first paint", () => {
  assert.ok(kb(css) <= 6, `the sheet is ${kb(css).toFixed(2)} KB gzipped`);
  assert.ok(kb(script) <= 4, `the script is ${kb(script).toFixed(2)} KB gzipped`);
  assert.doesNotMatch(script, /^\s*import\b/m);
  assert.deepEqual(css.match(/url\((?!["']?data:|%23)[^)]*\)/g), ['url(/blog/fonts/inter/inter-latin-wght-normal.woff2)']);
});

test("the script finds every part it asks for", () => {
  for (const [, name] of script.matchAll(/\b(?:q|press|say)\("([\w-]+)"/g)) assert.match(html, new RegExp(`data-home="${name}"`), name);
  for (const name of ["picture", "glow", "live", "needs"]) assert.match(html, new RegExp(` data-${name}[ =]`), name);
  assert.match(html, /<a href="https:\/\/example\.org\/\?a&amp;b" rel="noopener">A &lt;b&gt;<\/a>/);
  assert.match(html, /<li>No link<\/li>/);
});

test("the meter says when the city is ready", () => {
  assert.match(css, /\.home-wait\[data-ready\]>\.vx-craft-meter\{--vx-lamp: ?#2ee578/);
  assert.match(css, /\.home-wait i\[data-next\]\{[^}]*animation/);
  assert.match(html, /data-home="wait" hidden>/);
  assert.match(html, /data-home="leave"[^>]* hidden>/);
});

test("nothing glows, opens or is missing before the script runs", () => {
  assert.doesNotMatch(html, /aria-(?:pressed|expanded)="true"/);
  assert.match(html, /data-home="panel"[^>]* hidden>/);
  assert.match(html, /data-home="dock"[^>]* hidden>/);
});

test("a trimmed sheet has the rules of its markup and no others", () => {
  for (const part of ["key", "cap", "led", "cheeks", "fader-thumb", "digits", "scale", "display"]) assert.ok(css.includes(`.vx-craft-${part}`), part);
  for (const part of ["seg", "octagon", "knob", "aperture", "dome", "module"]) assert.doesNotMatch(css, new RegExp(`\\.vx-craft-${part}\\b`), part);
  assert.doesNotMatch(css, /glazed-ceramic"\][^)]*\{|purple-poly"\]\{/);
  // every state survives: lit, pressed, opened, in focus, less motion, forced colours
  for (const state of [/\[aria-pressed="?true/, /\[aria-expanded="?true/, /\[open\]/, /:focus-visible/, /prefers-reduced-motion/, /forced-colors/]) assert.match(css, state);
  // and nothing it reads is gone, save what has a fallback or a hand to set it
  const made = new Set([...(css + html + script).matchAll(/(--[\w-]+)["']?\s*[:,]/g)].map((m) => m[1]));
  assert.deepEqual([...css.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]).filter((name) => !made.has(name)), []);
});

test("trimming weighs lists, :not() and what a build is", () => {
  const own = "a.x,b.y{color:red}.x:not(.gone){color:blue}:is(.x,.gone) i{top:0}[data-vx-mat=a]{left:0}[data-vx-mat=b]{left:1px}.x{--a:1;--b:2;margin:var(--b)}";
  const out = trimmedHardwareCss('<a class="x" data-vx-mat="a"><i></i></a>', own);
  assert.equal(out, "a.x{color:red}.x:not(.gone){color:#00f}.x i{top:0}[data-vx-mat=a]{left:0}.x{--b:2;margin:var(--b)}");
});

test("the clock lights the segments of its digits", () => {
  const figures = [...html.matchAll(/<g [^>]*>(.*?)<\/g>/g)].map((m) => [...m[1].matchAll(/data-n="(\d+)"( data-on)?/g)]);
  assert.deepEqual(figures.map((segments) => segments.reduce((mask, [, , on], bit) => mask | (on ? 1 << bit : 0), 0)), [2, 1, 3, 0].map((digit) => DIGITS[digit]));
});
