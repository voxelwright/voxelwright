// The kit's hardware sheets cut down to one page's markup, for a page that carries its CSS inline (the front page's
// controls, /lite/). A rule stays when every class, attribute and tag it asks for is in the markup; a custom property
// stays while something kept reads it. A state the markup is not in yet (aria-pressed="true", a data-on set later) is
// kept as long as the attribute is there, so a page writes its attributes out in full.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { HARDWARE_CSS_FILES } from "voxelmorphism/hardware-css";

export const KIT_ROOT = path.dirname(fileURLToPath(import.meta.resolve("voxelmorphism/voxelmorphism.css")));

/** Splits at `mark` outside brackets and strings. */
function split(text, mark) {
  const parts = [];
  let depth = 0, quote = "", from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === "\\") i++; else if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === mark && !depth) { parts.push(text.slice(from, i)); from = i + 1; }
  }
  return [...parts, text.slice(from)].map((part) => part.trim()).filter(Boolean);
}

/** Where the bracket opened just before `from` closes. */
function closing(text, from) {
  let depth = 1, i = from;
  for (; depth && i < text.length; i++) depth += text[i] === "(" ? 1 : text[i] === ")" ? -1 : 0;
  return i - 1;
}

/** A sheet as [head, body] pairs, in order. A statement with no body (@import) has a null one. */
function blocks(css) {
  const out = [];
  let head = "", quote = "";
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (quote) { if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
    if (quote || (c !== "{" && c !== ";")) { head += c; continue; }
    if (c === ";") { out.push([head.trim(), null]); head = ""; continue; }
    let depth = 1, inner = "", j = i + 1;
    for (let q = ""; depth && j < css.length; j++) {
      const d = css[j];
      if (q) { if (d === q) q = ""; }
      else if (d === '"' || d === "'") q = d;
      else if (d === "{") depth++;
      else if (d === "}" && !--depth) break;
      inner += d;
    }
    out.push([head.trim(), inner.trim()]);
    head = ""; i = j;
  }
  return out;
}

/** What the markup has: tags, classes, and attributes with every value they are written with. */
function inventory(html) {
  const tags = new Set(), classes = new Set(), attributes = new Map();
  for (const [, tag, rest] of html.matchAll(/<([a-z][\w-]*)((?:"[^"]*"|[^>"])*)>/gi)) {
    tags.add(tag.toLowerCase());
    for (const [, name, value = ""] of rest.matchAll(/([^\s="/]+)(?:="([^"]*)")?/g)) {
      if (!attributes.has(name)) attributes.set(name, new Set());
      attributes.get(name).add(value);
      if (name === "class") for (const c of value.split(/\s+/)) classes.add(c);
    }
  }
  // the browser writes this one itself
  if (tags.has("details") || tags.has("dialog")) attributes.set("open", new Set([""]));
  return { tags, classes, attributes };
}

// What a build is (generator/rack.mjs BUILD_ATTRS) does not change on such a page; every other attribute may.
const fixed = (name) => /^(?:data-vx-|data-cap$|value$|type$|class$)/.test(name);

function wanted(selector, have) {
  let rest = "", ok = true;
  // functional pseudo-classes first: one of an :is()'s choices will do, a :not() asks for nothing
  for (let i = 0; i < selector.length; i++) {
    const at = /^::?([\w-]+)\(/.exec(selector.slice(i));
    if (!at) { rest += selector[i]; continue; }
    const from = i + at[0].length, to = closing(selector, from);
    if (["is", "where", "has"].includes(at[1])) ok &&= split(selector.slice(from, to), ",").some((one) => wanted(one, have));
    i = to;
  }
  if (!ok) return false;
  const named = (pattern, test) => [...rest.matchAll(pattern)].every((m) => test(...m.slice(1)));
  if (!named(/\[([\w-]+)(?:([~|^$*]?=)"?([^"\]]*)"?)?[^\]]*\]/g, (name, equals, value) => {
    const values = have.attributes.get(name);
    return values && (!fixed(name) || equals !== "=" || values.has(value));
  })) return false;
  rest = rest.replace(/\[[^\]]*\]/g, "");
  return named(/\.([\w-]+)/g, (c) => have.classes.has(c)) && named(/(?:^|[\s>+~])([a-z][\w-]*)/g, (tag) => have.tags.has(tag));
}

const isGroup = (head) => /^@(?:media|scope|supports|container|layer)\b/.test(head);

function trim(css, have) {
  return blocks(css).flatMap(([head, body]) => {
    if (body === null || (head.startsWith("@") && !isGroup(head))) return [[head, body]];
    if (isGroup(head)) {
      // a sheet scoped to a kind of page this is not
      const scope = /^@scope\s*\(/.exec(head);
      if (scope && !wanted(head.slice(scope[0].length, closing(head, scope[0].length)), have)) return [];
      const inner = trim(body, have);
      return inner.length ? [[head, inner]] : [];
    }
    // :is() and its like take a list that is partly unknown to the page: those choices go too
    const kept = split(head, ",").filter((one) => wanted(one, have)).map((one) => one.replace(/:is\(([^()]*)\)/g, (all, list) => {
      const live = split(list, ",").filter((choice) => wanted(choice, have));
      return live.length ? (live.length === 1 && /^[.[:]/.test(live[0]) ? live[0] : `:is(${live.join(", ")})`) : all;
    }));
    return kept.length ? [[kept.join(", "), split(body, ";")]] : [];
  });
}

const isRule = ([head]) => !head.startsWith("@");
/** Drops custom properties nothing reads, until every one left is read, then rules left empty. */
function settle(tree, read = "") {
  const text = (nodes) => nodes.map(([, body]) => Array.isArray(body) ? (typeof body[0] === "string" ? body.join(";") : text(body)) : body ?? "").join(";");
  for (;;) {
    const used = new Set([...(text(tree) + read).matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]));
    let dropped = false;
    const prune = (nodes) => nodes.flatMap((node) => {
      const [head, body] = node;
      if (!Array.isArray(body)) return [node];
      if (!isRule(node)) { const inner = prune(body); return inner.length ? [[head, inner]] : []; }
      const left = body.filter((line) => { const name = /^(--[\w-]+)\s*:/.exec(line); return !name || used.has(name[1]); });
      if (left.length !== body.length) dropped = true;
      return left.length ? [[head, left]] : [];
    });
    tree = prune(tree);
    if (!dropped) return tree;
  }
}

const write = (nodes) => nodes.map(([head, body]) => body === null ? `${head};`
  : `${head}{${Array.isArray(body) ? (typeof body[0] === "string" ? body.join(";") : write(body)) : body}}`).join("\n");

/** Neighbours under one head become one block: every sheet of the kit opens the same @scope. */
const join = (nodes) => nodes.reduce((out, [head, body]) => {
  const last = out.at(-1);
  if (last && last[0] === head && Array.isArray(body) && isGroup(head)) last[1] = join([...last[1], ...body]);
  else out.push([head, body]);
  return out;
}, []);

/**
 * The hardware sheets, a rack page's among them, and then the page's own, trimmed to `markup` and minified.
 * @param {string} markup every element the page has or will have
 * @param {string} own the page's sheet
 */
export function trimmedHardwareCss(markup, own) {
  const kit = [...HARDWARE_CSS_FILES.filter((name) => name !== "hardware-gpu.css"), "hardware-page.css"].sort().map((name) => fs.readFileSync(path.join(KIT_ROOT, "css", name), "utf8")).join("\n");
  const css = (kit + "\n" + own).replace(/\/\*[\s\S]*?\*\//g, "");
  return transformSync(write(settle(join(trim(css, inventory(markup))), markup)), { loader: "css", minify: true }).code.trim();
}
