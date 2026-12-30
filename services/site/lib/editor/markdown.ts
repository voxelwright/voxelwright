// Pure-JS front matter, validation, and Markdown <-> WYSIWYG editor conversion.
// Zero node: or npm imports so the same module runs in Cloudflare Workers, Node, and tests.

import { modelNoteHtml } from "../model-note.ts";
import { rambleHtml } from "../ramble.ts";

const ALLOWED_FIELDS = new Set(["title", "date", "summary", "tags", "draft"]);
export const RESERVED_SLUGS = new Set(["drafts", "edit", "api", "tags", "og", "vendor", "fonts", "landing", "lost", "support", "front"]);
const EMBED_NAMES = ["engine-scene", "model-compare", "model-note", "ramble", "ai-session"];
const EMBED_OPEN = new RegExp(`^<(${EMBED_NAMES.join("|")})(?=[\\s>/]|$)`);
const SCRIPT_LINE = /^<script\b[^>]*>[\s\S]*?<\/script>\s*$/i;
const MAX_MARKDOWN_BYTES = 256 * 1024;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function slugify(text: string) {
  return String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function isValidSlug(slug: string) {
  return typeof slug === "string" && slug.length > 0 && slug.length <= 80 && SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug);
}

export function escapeHtml(s: string) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Front matter as read: a known field of the wrong kind stays as it was written, for the check to name. */
export type FrontMatterData = {
  title?: string;
  date?: string;
  summary?: string;
  tags?: string[] | string;
  draft?: boolean | string;
  [field: string]: string | string[] | boolean | undefined;
};
export type ParsedSource = { data: FrontMatterData | null; rawFront: string; body: string; error: string | null | undefined };
export type PostFields = { title: string; date: string; summary: string; tags: string[]; draft: boolean };
export type SourceCheck = { ok: true; errors: string[]; data: PostFields; body: string } | { ok: false; errors: string[]; data: PostFields | null; body: string };
export type DraftChange = { ok: true; errors: string[]; source: string; data: PostFields } | { ok: false; errors: string[]; source: null };
export type EditorBlock = { type: string; html: string };
export type EditorBody = { html: string; scripts: string[] };

function parseYamlScalar(raw: string, key: string): { ok: true; value: string; error?: undefined } | { ok: false; error: string; value?: undefined } {
  const s = raw.trim();
  if (!s) return { ok: true, value: "" };
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) return { ok: false, error: `${key} has an unterminated double-quoted string` };
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed !== "string") return { ok: false, error: `${key} must be a string` };
      return { ok: true, value: parsed };
    } catch {
      return { ok: false, error: `${key} is not a valid quoted YAML string` };
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) return { ok: false, error: `${key} has an unterminated single-quoted string` };
    const inner = s.slice(1, -1);
    if (/(^|[^'])'(?!')/.test(inner)) return { ok: false, error: `${key} has an unescaped single quote` };
    return { ok: true, value: inner.replace(/''/g, "'") };
  }
  // Reject unquoted values that YAML parsers treat as nested mappings, comments, anchors, or block scalars.
  if (/(?:^|\s)#|:\s|:$|^[-?:,[\]{}#&*!|>'"%@`]/.test(s)) {
    return { ok: false, error: `${key} must be quoted in YAML (contains special syntax)` };
  }
  return { ok: true, value: s };
}

function unquoteYaml(raw: string) {
  const res = parseYamlScalar(raw, "value");
  return res.ok ? res.value : raw.trim();
}

function parseInlineList(raw: string) {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < inner.length) {
        cur += inner[++i];
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      const val = unquoteYaml(cur);
      if (val) items.push(val);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) {
    const val = unquoteYaml(cur);
    if (val) items.push(val);
  }
  return items;
}

/**
 * Parses YAML front matter for a site post without external YAML dependencies.
 * Handles the site's 5 fields (title, date, summary, tags, draft) and reports syntax/unknown-field errors.
 */
export function parseFrontMatter(source: string): ParsedSource {
  const text = String(source ?? "").replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!match) return { data: null, rawFront: "", body: text, error: "missing front matter (--- title, date, summary, tags, draft ---)" };

  const rawFront = match[1];
  const body = text.slice(match[0].length);
  const data: FrontMatterData = {};
  const lines = rawFront.split("\n");
  let listKey: "tags" | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (listKey && /^\s*-\s+/.test(line)) {
      (data[listKey] as string[]).push(unquoteYaml(line.replace(/^\s*-\s+/, "")));
      continue;
    }
    listKey = null;

    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/.exec(line);
    if (!kv) return { data: null, rawFront, body, error: `invalid front matter line: ${trimmed.slice(0, 60)}` };

    const key = kv[1];
    const valRaw = kv[2].trim();
    if (key === "tags") {
      if (!valRaw) {
        data.tags = [];
        listKey = "tags";
      } else if (valRaw.startsWith("[") && valRaw.endsWith("]")) {
        data.tags = parseInlineList(valRaw);
      } else {
        data.tags = valRaw; // invalid type; caught by validatePostSource
      }
    } else if (key === "draft") {
      if (valRaw === "true") data.draft = true;
      else if (valRaw === "false") data.draft = false;
      else data.draft = valRaw;
    } else {
      const scalar = parseYamlScalar(valRaw, key);
      if (!scalar.ok) return { data: null, rawFront, body, error: scalar.error };
      data[key] = scalar.value;
    }
  }
  return { data, rawFront, body, error: null };
}

export function formatFrontMatter({ title, date, summary = "", tags = [], draft = true }: Partial<PostFields>) {
  const cleanTags = [...new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).trim()).filter(Boolean))];
  const tagItems = cleanTags.map((t) => (/^[a-z0-9-]+$/i.test(t) ? t : JSON.stringify(t))).join(", ");
  return [
    "---",
    `title: ${JSON.stringify(String(title ?? "").trim())}`,
    `date: ${String(date ?? "").trim()}`,
    `summary: ${JSON.stringify(String(summary ?? "").trim())}`,
    `tags: [${tagItems}]`,
    `draft: ${draft ? "true" : "false"}`,
    "---",
  ].join("\n");
}

function isValidIsoDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Validates post Markdown against the exact rules of services/site/generator/posts.ts.
 */
export function validatePostSource(source: string | null | undefined, { requirePublishable = false }: { requirePublishable?: boolean } = {}): SourceCheck {
  const errors: string[] = [];
  if (typeof source !== "string") return { ok: false, errors: ["post source must be text"], data: null, body: "" };
  const byteLen = new TextEncoder().encode(source).length;
  if (byteLen > MAX_MARKDOWN_BYTES) errors.push(`index.md is over ${MAX_MARKDOWN_BYTES / 1024} KB`);

  const parsed = parseFrontMatter(source);
  if (parsed.error || !parsed.data) {
    errors.push(parsed.error || "missing front matter");
    return { ok: false, errors, data: null, body: parsed.body };
  }

  const { data, body } = parsed;
  for (const key of Object.keys(data)) {
    if (!ALLOWED_FIELDS.has(key)) errors.push(`unknown front matter field "${key}"`);
  }
  const draft = data.draft ?? false;
  if (typeof draft !== "boolean") errors.push("draft must be true or false");
  if (typeof data.title !== "string" || !data.title.trim()) errors.push("title is required");
  if (!isValidIsoDate(data.date)) errors.push("date must be YYYY-MM-DD");

  const tags = data.tags ?? [];
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string" || !slugify(t))) {
    errors.push("tags must be a list of words");
  }

  const summary = data.summary ?? "";
  if (typeof summary !== "string") {
    errors.push("summary must be text");
  } else if ((requirePublishable || draft === false) && !summary.trim()) {
    errors.push("summary is required before publishing");
  }

  if ((requirePublishable || draft === false) && !body.trim()) {
    errors.push("post body cannot be empty before publishing");
  }

  const normalized = {
    title: typeof data.title === "string" ? data.title.trim() : "",
    date: typeof data.date === "string" ? data.date.trim() : "",
    summary: typeof summary === "string" ? summary.trim() : "",
    tags: Array.isArray(tags) ? [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))] : [],
    draft: typeof draft === "boolean" ? draft : true,
  };
  return { ok: errors.length === 0, errors, data: normalized, body };
}

/**
 * Returns updated source with `draft` flipped, preserving the Markdown body byte-for-byte.
 */
export function setDraftFlag(source: string, draft: boolean): DraftChange {
  const checked = validatePostSource(source, { requirePublishable: !draft });
  if (!checked.ok) return { ok: false, errors: checked.errors, source: null };
  const cleanBody = checked.body.replace(/^\n+/, "");
  const front = formatFrontMatter({ ...checked.data, draft: Boolean(draft) });
  return { ok: true, errors: [], source: `${front}\n\n${cleanBody}`, data: { ...checked.data, draft: Boolean(draft) } };
}

export function countWords(body: string) {
  const text = String(body ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_`>|~]/g, "")
    .trim();
  if (!text) return 0;
  return text.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
}

export function newDraftTemplate({ title, date, summary = "", tags = ["voxelwright"] }: { title: string; date: string; tags?: string[]; summary?: string }) {
  const front = formatFrontMatter({ title, date, summary, tags, draft: true });
  return `${front}\n\nWrite your opening paragraph here.\n`;
}

// ---------------------------------------------------------------------------
// Markdown -> Editable HTML blocks for the WYSIWYG editor

function resolveAsset(src: string, assetBase: string) {
  const s = String(src ?? "").trim();
  if (!s || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("/") || s.startsWith("#")) return s;
  return assetBase + s.replace(/^\.\//, "");
}

function safeHref(url: string, assetBase: string) {
  const u = String(url ?? "").trim();
  if (/^(?:javascript|vbscript|data):/i.test(u)) return "#";
  if (/^https?:\/\/|^mailto:|^#|^\/(?!\/)/i.test(u)) return u;
  return resolveAsset(u, assetBase);
}

/** Renders inline Markdown (`code`, **bold**, *italic*, [text](href)) to safe HTML. */
export function renderInlineMarkdown(text: string, assetBase = "./") {
  // Tokenize inline code and links first so bold/italic can wrap inline code (e.g. **`foo`**)
  // without mangling backticks or link URLs.
  const tokens: string[] = [];
  const stash = (html: string) => {
    const key = `\u0000T${tokens.length}\u0000`;
    tokens.push(html);
    return key;
  };
  let s = String(text ?? "").replace(/`([^`\n]+)`/g, (_, code) => stash(`<code>${escapeHtml(code)}</code>`));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) =>
    stash(`<a href="${escapeHtml(safeHref(href, assetBase))}" data-href="${escapeHtml(href)}">${formatEm(escapeHtml(label))}</a>`),
  );
  s = formatEm(escapeHtml(s));
  // Expand twice in case a link label contained a code token.
  for (let pass = 0; pass < 2; pass++) {
    s = s.replace(/\u0000T(\d+)\u0000/g, (_, i) => tokens[Number(i)]);
  }
  return s;
}

function formatEm(escaped: string) {
  return escaped
    .replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+?)\*/g, "<em>$1</em>");
}

function parseTableRow(line: string) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string) {
  const cells = parseTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function parseTableAlignments(line: string) {
  return parseTableRow(line).map((c) => {
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "none";
  });
}

function parseScriptModuleSrc(line: string) {
  const m = /import\s+["'](\.\/[a-z0-9_.-]+\.js)["']/i.exec(line);
  return m ? m[1] : null;
}

/** Paragraphs, headings and lists, which quotes and rambles hold and the editor can change in place. */
const isFlow = (html: string) => !/<(?!\/?(?:p|h2|h3|ul|ol|li|strong|em|code|a|br)\b)/.test(html);

/** Markdown inside a quote or a ramble as HTML, with none of it a block of its own. */
function renderInside(markdown: string, assetBase: string): string {
  return renderEditorBody(markdown, { assetBase }).html
    .replace(/<div class="ed-prose"[^>]*>([\s\S]*?)<\/div>/g, "$1")
    .replace(/ (?:class="ed-list"|(?:data-(?:block|edit|raw)|contenteditable)="[^"]*")/g, "");
}

/**
 * A `<model-note>` or `<ramble>` as the reader will see it. Its words are changed in place, unless it holds more than
 * text (code, a picture): then only in the Markdown view. Until it is changed it is saved from `data-raw`, as it was
 * written. Null when the tag is unfinished, so that its source shows instead.
 */
function renderNote(name: string, raw: string, assetBase: string): string | null {
  const parts = new RegExp(`^<${name}\\b([^>]*)>([\\s\\S]*)</${name}>\\s*$`).exec(raw.trim());
  if (!parts || !parts[2].trim()) return null;
  const { model, maker } = Object.fromEntries(Array.from(parts[1].matchAll(/([a-z]+)="([^"]*)"/g), (m): [string, string] => [m[1], m[2]]));
  if (name === "model-note" && (!model || !maker)) return null;
  const body = renderInside(parts[2], assetBase);
  const flow = isFlow(body);
  const kind = flow ? (name === "ramble" ? "ramble" : "note") : "raw";
  const who = name === "ramble" ? "" : ` data-model="${escapeHtml(model)}" data-by="${escapeHtml(maker)}"`;
  const options = {
    attributes: `data-block="${kind}"${who} data-raw="${escapeHtml(raw)}" contenteditable="false"`,
    bodyAttributes: flow ? `data-edit="rich"` : "",
  };
  return name === "ramble" ? rambleHtml(body, options) : modelNoteHtml({ model, maker }, body, options);
}

/**
 * Converts a post's Markdown body into structured, WYSIWYG-editable HTML blocks plus a list
 * of post-local module scripts (like `./compare.js`) to run after mount.
 */
export function renderEditorBody(body: string, { assetBase = "./" }: { assetBase?: string } = {}): EditorBody {
  const lines = String(body ?? "").replace(/\r\n/g, "\n").split("\n");
  const blocks: EditorBlock[] = [];
  const scripts: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // 1. Fenced code block
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fence) {
      const marker = fence[1];
      const lang = fence[2].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({
        type: "code",
        html:
          `<div class="ed-code" data-block="code" data-lang="${escapeHtml(lang)}">` +
          `<div class="ed-code-bar"><span class="ed-code-lang" data-edit="plain" data-placeholder="text">${escapeHtml(lang)}</span></div>` +
          `<pre><code data-edit="code">${escapeHtml(codeLines.join("\n"))}</code></pre></div>`,
      });
      continue;
    }

    // 2. Post-local <script type="module"> block (e.g., compare.js)
    if (SCRIPT_LINE.test(trimmed)) {
      const moduleSrc = parseScriptModuleSrc(trimmed);
      if (moduleSrc) scripts.push(moduleSrc);
      blocks.push({
        type: "script",
        html: `<div class="ed-script" data-block="script" data-raw="${escapeHtml(trimmed)}"${moduleSrc ? ` data-module-src="${escapeHtml(moduleSrc)}"` : ""} contenteditable="false" hidden></div>`,
      });
      i++;
      continue;
    }

    // 3. Site custom embeds (<ai-session>, <model-note>, <ramble>, <engine-scene>, <model-compare>)
    const embedMatch = EMBED_OPEN.exec(trimmed);
    if (embedMatch) {
      const name = embedMatch[1];
      const closing = `</${name}>`;
      const embedLines = [line];
      const bodiless = name !== "model-note" && name !== "ramble";
      // Read multi-line opening tags until the closing '>' appears.
      while (!embedLines.join("\n").includes(">") && i + 1 < lines.length) {
        i++;
        embedLines.push(lines[i]);
      }
      const openText = embedLines.join("\n");
      const selfClosing = openText.trimEnd().endsWith("/>") || openText.includes(closing);
      if (!bodiless && !selfClosing) {
        i++;
        while (i < lines.length) {
          embedLines.push(lines[i]);
          if (lines[i].includes(closing)) break;
          i++;
        }
      }
      i++;
      const raw = embedLines.join("\n");
      const note = !bodiless && renderNote(name, raw, assetBase);
      if (note) {
        blocks.push({ type: "raw", html: note });
        continue;
      }
      blocks.push({
        type: "raw",
        html:
          `<div class="ed-raw" data-block="raw" data-raw="${escapeHtml(raw)}" contenteditable="false">` +
          `<div class="ed-raw-head">&lt;${escapeHtml(name)}&gt; embed · preserved verbatim</div>` +
          `<pre><code>${escapeHtml(raw)}</code></pre></div>`,
      });
      continue;
    }

    // 4. Standalone image paragraph: ![alt](src)
    const imgMatch = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(trimmed);
    if (imgMatch && (i + 1 >= lines.length || !lines[i + 1].trim())) {
      const alt = imgMatch[1];
      const rawSrc = imgMatch[2];
      const resolved = resolveAsset(rawSrc, assetBase);
      blocks.push({
        type: "image",
        html:
          `<figure class="ed-figure" data-block="image" data-src="${escapeHtml(rawSrc)}" data-alt="${escapeHtml(alt)}">` +
          `<img src="${escapeHtml(resolved)}" alt="${escapeHtml(alt)}" draggable="false" tabindex="0">` +
          `<figcaption class="ed-caption" data-edit="plain" data-placeholder="Image alt text">${escapeHtml(alt)}</figcaption>` +
          `</figure>`,
      });
      i++;
      continue;
    }

    // 5. Pipe table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(parseTableRow(lines[i]));
        i++;
      }
      const alignStyle = (idx: number) => {
        const a = alignments[idx] || "none";
        return a === "right" ? ' style="text-align:right"' : a === "center" ? ' style="text-align:center"' : "";
      };
      const thead = `<thead><tr>${headers.map((h, idx) => `<th data-edit="plain"${alignStyle(idx)}>${escapeHtml(h)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td data-edit="plain"${alignStyle(idx)}>${escapeHtml(r[idx] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
      blocks.push({
        type: "table",
        html: `<div class="ed-scroll" data-block="table" data-align="${escapeHtml(alignments.join(","))}"><table>${thead}${tbody}</table></div>`,
      });
      continue;
    }

    // 6. Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push({ type: "hr", html: `<hr data-block="hr">` });
      i++;
      continue;
    }

    // 7. Blockquote
    if (/^>\s?/.test(trimmed)) {
      const qLines: string[] = [];
      const start = i;
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      const quoted = renderInside(qLines.join("\n"), assetBase);
      blocks.push({
        type: "quote",
        html: isFlow(quoted)
          ? `<blockquote class="ed-quote" data-block="quote" data-edit="rich">${quoted}</blockquote>`
          : `<blockquote class="ed-quote" data-block="raw" data-raw="${escapeHtml(lines.slice(start, i).join("\n"))}" contenteditable="false">${quoted}</blockquote>`,
      });
      continue;
    }

    // 8. Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ""));
        i++;
      }
      blocks.push({
        type: "ul",
        html: `<ul class="ed-list" data-block="ul" data-edit="rich">${items.map((it) => `<li>${renderInlineMarkdown(it, assetBase)}</li>`).join("")}</ul>`,
      });
      continue;
    }

    // 9. Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
        i++;
      }
      blocks.push({
        type: "ol",
        html: `<ol class="ed-list" data-block="ol" data-edit="rich">${items.map((it) => `<li>${renderInlineMarkdown(it, assetBase)}</li>`).join("")}</ol>`,
      });
      continue;
    }

    // 10. Headings (H2 / H3)
    const heading = /^(#{2,3})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const tag = heading[1].length === 2 ? "h2" : "h3";
      blocks.push({
        type: "prose-item",
        html: `<${tag}>${renderInlineMarkdown(heading[2], assetBase)}</${tag}>`,
      });
      i++;
      continue;
    }

    // 11. Paragraph (collect contiguous plain lines)
    const pLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (
        !cur ||
        /^(`{3,}|~{3,})/.test(cur) ||
        /^#{2,3}\s+/.test(cur) ||
        /^[-*+]\s+/.test(cur) ||
        /^\d+\.\s+/.test(cur) ||
        /^>\s?/.test(cur) ||
        SCRIPT_LINE.test(cur) ||
        EMBED_OPEN.test(cur) ||
        (cur.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        break;
      }
      pLines.push(cur);
      i++;
    }
    blocks.push({
      type: "prose-item",
      html: `<p>${renderInlineMarkdown(pLines.join(" "), assetBase)}</p>`,
    });
  }

  // Group adjacent prose items (p, h2, h3) into `.ed-prose` regions for native paragraph editing/undo.
  const out: string[] = [];
  let proseBuf: string[] = [];
  const flushProse = () => {
    if (!proseBuf.length) return;
    out.push(`<div class="ed-prose" data-block="prose" data-edit="rich">${proseBuf.join("")}</div>`);
    proseBuf = [];
  };
  for (const b of blocks) {
    if (b.type === "prose-item") {
      proseBuf.push(b.html);
    } else {
      flushProse();
      out.push(b.html);
    }
  }
  flushProse();

  return { html: out.join("\n"), scripts };
}
