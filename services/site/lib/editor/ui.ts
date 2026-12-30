// Shared HTML, CSS, and client scripts for the owner-only Blog Drafts dashboard
// (`/blog/drafts/`) and WYSIWYG Editor (`/blog/edit/<slug>/`).
// Works alike in local dev (direct disk writes) and production (the post store, services/deploy/blog-store.mjs).
import { BRIEF, MAKER_IDS, modelNoteHtml } from "../model-note.ts";
import { rambleHtml } from "../ramble.ts";
import { countWords, escapeHtml, parseFrontMatter, renderEditorBody } from "./markdown.ts";

export const EDITOR_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function editorSecurityHeaders(contentType: string) {
  return {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": EDITOR_CSP,
  };
}

function safeJsonScript(data: unknown) {
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

const SHARED_CSS = `
@font-face {
  font-family: "Source Serif 4";
  src: url(/blog/fonts/source-serif-4/source-serif-4-latin-opsz-normal.woff2) format("woff2");
  font-weight: 200 900;
  font-style: normal;
  font-display: swap;
}
@font-face {
  font-family: "IBM Plex Sans";
  src: url(/blog/vendor/village/kit/fonts/ibm-plex-sans/ibm-plex-sans-latin-wght-normal.woff2) format("woff2");
  font-weight: 100 700;
  font-style: normal;
  font-display: swap;
}
@font-face {
  font-family: "IBM Plex Mono";
  src: url(/blog/vendor/village/kit/fonts/ibm-plex-mono/ibm-plex-mono-latin-400-normal.woff2) format("woff2");
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}
:root {
  color-scheme: light dark;
  --bg: #f9f7f2;
  --surface: #ffffff;
  --surface-2: #efece4;
  --ink: #1b1d21;
  --muted: #50555d;
  --border: #d5d0c5;
  --accent: #9a4a00;
  --accent-bg: #1b1d21;
  --accent-fg: #f9f7f2;
  --saved: #12663f;
  --warn: #8a4b00;
  --error: #a6241b;
  --code-bg: #1f2428;
  --code-fg: #eceae4;
  --ring: #9a4a00;
  --serif: "Source Serif 4", "Iowan Old Style", Georgia, serif;
  --sans: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, sans-serif;
  --mono: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  --measure: 44rem;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #121418;
    --surface: #1a1e24;
    --surface-2: #252a32;
    --ink: #ecebe6;
    --muted: #b5bcc6;
    --border: #363c46;
    --accent: #ffcf55;
    --accent-bg: #ffcf55;
    --accent-fg: #17140d;
    --saved: #7be0ae;
    --warn: #ffcf55;
    --error: #ff9c92;
    --code-bg: #0e1014;
    --code-fg: #ecebe6;
    --ring: #ffcf55;
  }
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 400 1rem/1.6 var(--sans);
  -webkit-font-smoothing: antialiased;
}
a { color: var(--accent); text-underline-offset: 0.2em; }
button, input, textarea {
  font: inherit;
  color: inherit;
}
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  min-height: 2.35rem;
  padding: 0.45rem 0.85rem;
  border: 1px solid var(--border);
  border-radius: 0.45rem;
  background: var(--surface);
  font: 600 0.875rem/1.2 var(--sans);
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, transform 140ms var(--ease-out);
}
button:active:not(:disabled) { transform: scale(0.97); }
@media (hover: hover) and (pointer: fine) {
  button:hover:not(:disabled) { background: var(--surface-2); border-color: var(--muted); }
}
button:focus-visible, a:focus-visible, input:focus-visible, textarea:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
button:disabled { opacity: 0.45; cursor: default; }
button.primary {
  background: var(--accent-bg);
  color: var(--accent-fg);
  border-color: var(--accent-bg);
}
@media (hover: hover) and (pointer: fine) {
  button.primary:hover:not(:disabled) { opacity: 0.9; background: var(--accent-bg); border-color: var(--accent-bg); }
}
button.danger {
  color: var(--error);
  border-color: color-mix(in srgb, var(--error) 45%, var(--border));
}
.badge {
  display: inline-flex;
  align-items: center;
  padding: 0.15rem 0.5rem;
  border-radius: 999px;
  font: 600 0.75rem/1.3 var(--mono);
  background: var(--surface-2);
  color: var(--muted);
  border: 1px solid var(--border);
  white-space: nowrap;
}
.badge.draft { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, var(--border)); }
.badge.published { color: var(--saved); border-color: color-mix(in srgb, var(--saved) 45%, var(--border)); }
.badge.local { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
[hidden] { display: none !important; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
  button:active:not(:disabled) { transform: none; }
}
@media (max-width: 540px) {
  button { min-height: 2.75rem; }
}
`;

// ---------------------------------------------------------------------------
// Drafts Dashboard (`/blog/drafts/`)

const DRAFTS_CSS = `
${SHARED_CSS}
.wrap {
  max-width: 54rem;
  margin: 0 auto;
  padding: 1.25rem clamp(1rem, 4vw, 2rem) 4rem;
}
.topbar {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
  padding-bottom: 1rem;
  border-bottom: 1px solid var(--border);
}
.brand {
  font: 650 1.25rem/1.2 var(--serif);
  color: var(--ink);
  text-decoration: none;
  letter-spacing: -0.01em;
}
.topbar-sep { color: var(--muted); }
.topbar-title { font: 600 0.9375rem/1.2 var(--sans); color: var(--muted); }
.topbar-actions { margin-left: auto; display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.topbar-link {
  display: inline-flex;
  align-items: center;
  min-height: 2.35rem;
  padding: 0 0.5rem;
  font: 500 0.875rem/1 var(--sans);
  color: var(--muted);
  text-decoration: none;
}
.topbar-link:hover { color: var(--ink); text-decoration: underline; }
.subline {
  margin: 1rem 0 1.75rem;
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 0.75rem;
  flex-wrap: wrap;
  color: var(--muted);
  font-size: 0.875rem;
}
.subline code { font: 400 0.8125rem/1.4 var(--mono); }
.section { margin-top: 2rem; }
.section-head {
  display: flex;
  align-items: baseline;
  gap: 0.6rem;
  margin: 0 0 0.75rem;
}
.section-head h2 {
  margin: 0;
  font: 600 0.8125rem/1.4 var(--mono);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--muted);
}
.section-head span { font: 400 0.8125rem/1.4 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
.post-list {
  list-style: none;
  margin: 0;
  padding: 0;
  border-top: 1px solid var(--border);
}
.post-row { border-bottom: 1px solid var(--border); }
.post-link {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 0.35rem 1.25rem;
  padding: 1rem 0.5rem;
  color: inherit;
  text-decoration: none;
  border-radius: 0.35rem;
  transition: background-color 140ms ease;
}
@media (hover: hover) and (pointer: fine) {
  .post-link:hover { background: var(--surface-2); }
}
.post-row-title {
  font: 600 1.25rem/1.25 var(--serif);
  color: var(--ink);
  text-wrap: balance;
}
.post-row-summary {
  grid-column: 1 / -1;
  margin: 0.15rem 0 0;
  font-size: 0.9375rem;
  line-height: 1.5;
  color: var(--muted);
  text-wrap: pretty;
}
.post-row-meta {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  justify-content: flex-end;
  font: 400 0.8125rem/1.4 var(--mono);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.empty {
  padding: 1.5rem 0;
  color: var(--muted);
  font-size: 0.9375rem;
}
.error-banner {
  margin: 1.25rem 0;
  padding: 0.85rem 1rem;
  border: 1px solid color-mix(in srgb, var(--error) 55%, var(--border));
  border-radius: 0.5rem;
  background: color-mix(in srgb, var(--error) 8%, var(--surface));
  color: var(--error);
  font-size: 0.9375rem;
}
dialog {
  width: min(32rem, calc(100vw - 2rem));
  padding: 1.5rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: var(--surface);
  color: var(--ink);
}
dialog::backdrop { background: rgb(0 0 0 / 0.55); }
dialog h3 { margin: 0 0 1rem; font: 600 1.35rem/1.2 var(--serif); }
.notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  margin: 1rem 0 0;
  padding: 0.75rem 1rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--surface-2);
  font-size: 0.9375rem;
}
.field { display: grid; gap: 0.35rem; margin-bottom: 0.9rem; }
.field label { font: 600 0.8125rem/1.3 var(--sans); color: var(--muted); }
.field input {
  width: 100%;
  min-height: 2.6rem;
  padding: 0.5rem 0.7rem;
  border: 1px solid var(--border);
  border-radius: 0.45rem;
  background: var(--bg);
  font-size: 1rem;
}
.field small { color: var(--muted); font: 400 0.75rem/1.4 var(--mono); }
.dialog-actions { display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 1.25rem; }
.dialog-error { color: var(--error); font-size: 0.875rem; margin: 0.5rem 0 0; }
@media (max-width: 540px) {
  .post-link { grid-template-columns: minmax(0, 1fr); gap: 0.4rem; padding: 1rem 0.25rem; }
  .post-row-meta { justify-content: flex-start; }
  .topbar-link { min-height: 2.75rem; }
}
`;

/** A post as the drafts dashboard lists it, from the local folder or from the post store. */
export type DraftRow = {
  slug: string;
  title?: string;
  date?: string;
  summary?: string;
  tags?: string[];
  draft?: boolean;
  sha?: string;
  words?: number;
  /** saved changes that readers do not see yet */
  edited?: boolean;
  /** published, but rendered by an older version of the site, at the revision `live` */
  stale?: boolean;
  live?: string | null;
};
export type DraftsPage = {
  mode?: "store" | "local";
  posts?: DraftRow[];
  /** published posts still waiting for their copy on GitHub */
  copies?: { waiting?: number; error?: string | null } | null;
  error?: string | null;
};
export type EditorPage = {
  mode?: "store" | "local";
  slug: string;
  source: string;
  sha?: string;
  assetBase?: string;
  publishedUrl?: string;
  edited?: boolean;
  draft?: boolean | null;
};

export function renderDraftsPage({ mode = "store", posts = [], copies = null, error = null }: DraftsPage = {}) {
  const drafts = posts.filter((p) => p.draft);
  const published = posts.filter((p) => !p.draft);
  const renderRow = (p: DraftRow) => `
    <li class="post-row" data-slug="${escapeHtml(p.slug)}" data-sha="${escapeHtml(p.sha || "")}">
      <a class="post-link" href="/blog/edit/${encodeURIComponent(p.slug)}/">
        <span class="post-row-title">${escapeHtml(p.title || p.slug)}</span>
        <span class="post-row-meta">
          <span class="badge ${p.draft ? "draft" : "published"}">${p.draft ? "Draft" : "Published"}</span>${p.edited ? `
          <span class="badge draft">Unpublished changes</span>` : ""}
          <span class="badge local" data-local-badge hidden>Unsaved local edits</span>
          <span>${escapeHtml(p.date || "")}</span>
          <span>${p.words ? `${p.words.toLocaleString()} words` : ""}</span>
        </span>
        ${p.summary ? `<p class="post-row-summary">${escapeHtml(p.summary)}</p>` : ""}
      </a>
    </li>`;

  const modeLine =
    mode === "local"
      ? `Local dev mode · editing <code>services/site/posts/</code> directly on disk`
      : "Drafts are private. Only published posts can be read, or are copied to GitHub.";
  const stale = posts.filter((p) => p.stale);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex, nofollow">
<title>Drafts · Pavlo Zahynailo</title>
<style>${DRAFTS_CSS}</style>
</head>
<body>
<div class="wrap">
  <header class="topbar">
    <a class="brand" href="/blog/">Pavlo Zahynailo</a>
    <span class="topbar-sep">/</span>
    <span class="topbar-title">Drafts</span>
    <div class="topbar-actions">
      <a class="topbar-link" href="/blog/">Public blog ↗</a>
      <button type="button" class="primary" id="new-draft-btn">+ New draft</button>
    </div>
  </header>
  <p class="subline"><span>${modeLine}</span><span>${drafts.length} draft${drafts.length === 1 ? "" : "s"} · ${published.length} published</span></p>
  ${error ? `<div class="error-banner" role="alert">${escapeHtml(error)}</div>` : ""}
  ${stale.length ? `<div class="notice" id="stale" data-posts="${escapeHtml(JSON.stringify(stale.map(({ slug, live }) => ({ slug, live }))))}">
    <span id="stale-text">${stale.length === 1 ? "One published post was" : `${stale.length} published posts were`} made by an older version of the site. The words are the same; the layout may not be.</span>
    <button type="button" id="stale-refresh">Refresh ${stale.length === 1 ? "it" : "them"}</button>
  </div>` : ""}
  ${copies?.error ? `<div class="notice"><span>${copies.waiting === 1 ? "One published post has" : `${copies.waiting} published posts have`} no up-to-date copy on GitHub yet. Your posts are safe here, and it is tried again every hour. (${escapeHtml(copies.error)})</span></div>` : ""}
  <section class="section" aria-labelledby="h-drafts">
    <div class="section-head"><h2 id="h-drafts">Drafts</h2><span>${drafts.length}</span></div>
    ${drafts.length ? `<ul class="post-list">${drafts.map(renderRow).join("")}</ul>` : `<p class="empty">No unpublished drafts right now. Click “+ New draft” or create one with an agent in T3.</p>`}
  </section>
  <section class="section" aria-labelledby="h-published">
    <div class="section-head"><h2 id="h-published">Published</h2><span>${published.length}</span></div>
    ${published.length ? `<ul class="post-list">${published.map(renderRow).join("")}</ul>` : `<p class="empty">Nothing published yet. Open a draft and click Post when it’s ready.</p>`}
  </section>
</div>
<dialog id="new-draft-dialog" aria-labelledby="new-draft-title">
  <form id="new-draft-form" method="dialog">
    <h3 id="new-draft-title">New blog draft</h3>
    <div class="field">
      <label for="nd-title">Title</label>
      <input id="nd-title" name="title" required autocomplete="off" placeholder="Working title">
    </div>
    <div class="field">
      <label for="nd-slug">URL slug</label>
      <input id="nd-slug" name="slug" required autocomplete="off" pattern="[a-z0-9]+(?:-[a-z0-9]+)*" placeholder="my-post-slug">
      <small>Will publish at /blog/<span id="nd-slug-preview">…</span>/</small>
    </div>
    <div class="field">
      <label for="nd-tags">Tags (comma separated)</label>
      <input id="nd-tags" name="tags" autocomplete="off" value="voxelwright, ai">
    </div>
    <p class="dialog-error" id="nd-error" hidden></p>
    <div class="dialog-actions">
      <button type="button" id="nd-cancel">Cancel</button>
      <button type="submit" class="primary" id="nd-create">Create draft</button>
    </div>
  </form>
</dialog>
<script type="module" src="/blog/drafts/client.js"></script>
</body>
</html>`;
}

const ROWS_CSS = `
dialog.wide { width: min(46rem, calc(100vw - 2rem)); }
.dialog-note { margin: 0 0 0.75rem; color: var(--muted); font-size: 0.9375rem; }
.rows { list-style: none; margin: 0 0 1rem; padding: 0; max-height: 45vh; overflow: auto; border-block: 1px solid var(--border); }
.rows li { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem 0.6rem; padding: 0.55rem 0.25rem; border-bottom: 1px solid var(--border); font-size: 0.9375rem; }
.rows li:last-child { border-bottom: 0; }
.rows .row-name { flex: 1 1 14rem; overflow-wrap: anywhere; }
.rows button { min-height: 2.1rem; padding: 0.25rem 0.6rem; font-size: 0.8125rem; }
#history-source { width: 100%; height: 30vh; font: 0.8125rem/1.5 var(--mono); }
.file-add { display: grid; gap: 0.35rem; font: 600 0.875rem/1.3 var(--sans); }
`;

export const DRAFTS_CLIENT_JS = `
const slugify = (s) =>
  String(s || "")
    .normalize("NFKD")
    .replace(/[\\u0300-\\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// Mark any rows that have unsaved local edits in localStorage.
for (const row of document.querySelectorAll(".post-row[data-slug]")) {
  const slug = row.dataset.slug;
  const serverSha = row.dataset.sha || "";
  try {
    const raw = localStorage.getItem("vw-blog-draft:" + slug);
    if (!raw) continue;
    const saved = JSON.parse(raw);
    if (saved && saved.dirty && saved.text && (!serverSha || saved.baseSha === serverSha || saved.updatedAt)) {
      const badge = row.querySelector("[data-local-badge]");
      if (badge) badge.hidden = false;
    }
  } catch {}
}

// Published posts made by an older version of the site: rendered again here, from the words they were published with.
const stale = document.getElementById("stale");
document.getElementById("stale-refresh")?.addEventListener("click", async (e) => {
  const button = e.target, text = document.getElementById("stale-text");
  button.disabled = true;
  try {
    const { renderForPublish, RENDERER_PATH } = await import("/blog/vendor/publish/render.js");
    const { renderer } = await (await fetch(RENDERER_PATH, { cache: "no-store" })).json();
    const failed = [];
    for (const { slug, live } of JSON.parse(stale.dataset.posts)) {
      text.textContent = "Refreshing " + slug + "…";
      const post = "/blog/api/post/" + slug;
      const got = await fetch(post + "/revision/" + live);
      if (!got.ok) { failed.push(slug); continue; }
      const { source, files } = await got.json();
      const page = await renderForPublish(source, {
        slug,
        files: Object.keys(files),
        read: async (file) => new Uint8Array(await (await fetch("/blog/api/asset/" + slug + "/" + file.split("/").map(encodeURIComponent).join("/") + "?revision=" + live)).arrayBuffer()),
      });
      const sent = page.errors.length ? null : await fetch(post + "/rendered", {
        method: "POST",
        headers: { "Content-Type": "application/json", "If-Match": live, "X-VW-Blog-Editor": "1" },
        body: JSON.stringify({ rendered: page.rendered, hero: page.hero, renderer }),
      });
      if (!sent?.ok) failed.push(slug + (page.errors.length ? " (" + page.errors.join("; ") + ")" : ""));
    }
    text.textContent = failed.length ? "Could not refresh " + failed.join(", ") + ". Open it and publish it again." : "Refreshed.";
    button.hidden = !failed.length;
  } catch (err) {
    text.textContent = "Could not refresh: " + err.message;
  }
  button.disabled = false;
});

const dialog = document.getElementById("new-draft-dialog");
const openBtn = document.getElementById("new-draft-btn");
const cancelBtn = document.getElementById("nd-cancel");
const form = document.getElementById("new-draft-form");
const titleInput = document.getElementById("nd-title");
const slugInput = document.getElementById("nd-slug");
const slugPreview = document.getElementById("nd-slug-preview");
const tagsInput = document.getElementById("nd-tags");
const errEl = document.getElementById("nd-error");
const createBtn = document.getElementById("nd-create");
let slugTouched = false;

openBtn?.addEventListener("click", () => {
  errEl.hidden = true;
  slugTouched = false;
  titleInput.value = "";
  slugInput.value = "";
  slugPreview.textContent = "…";
  dialog.showModal();
  titleInput.focus();
});
cancelBtn?.addEventListener("click", () => dialog.close());
titleInput?.addEventListener("input", () => {
  if (!slugTouched) {
    slugInput.value = slugify(titleInput.value);
    slugPreview.textContent = slugInput.value || "…";
  }
});
slugInput?.addEventListener("input", () => {
  slugTouched = true;
  slugPreview.textContent = slugInput.value || "…";
});

form?.addEventListener("submit", async (e) => {
  e.preventDefault();
  errEl.hidden = true;
  const title = titleInput.value.trim();
  const slug = slugify(slugInput.value.trim());
  const tags = tagsInput.value.split(",").map((t) => t.trim()).filter(Boolean);
  if (!title || !slug) {
    errEl.textContent = "Enter a title and a lowercase slug.";
    errEl.hidden = false;
    return;
  }
  createBtn.disabled = true;
  createBtn.textContent = "Creating…";
  try {
    const res = await fetch("/blog/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-VW-Blog-Editor": "1",
      },
      body: JSON.stringify({ title, slug, tags }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      errEl.textContent = data.error || (data.errors || []).join("; ") || "Could not create draft.";
      errEl.hidden = false;
      return;
    }
    location.href = "/blog/edit/" + encodeURIComponent(data.slug || slug) + "/";
  } catch {
    errEl.textContent = "Network error while creating draft.";
    errEl.hidden = false;
  } finally {
    createBtn.disabled = false;
    createBtn.textContent = "Create draft";
  }
});
`;

// ---------------------------------------------------------------------------
// WYSIWYG Post Editor (`/blog/edit/<slug>/`)

const EDITOR_CSS = `
${SHARED_CSS}
${ROWS_CSS}
html, body { height: 100dvh; overflow: hidden; }
.shell {
  height: 100dvh;
  display: flex;
  flex-direction: column;
}
.topbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  padding: 0.65rem clamp(0.75rem, 2.5vw, 1.75rem);
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}
.back-link {
  display: inline-flex;
  align-items: center;
  min-height: 2.35rem;
  padding: 0 0.45rem;
  font: 600 0.875rem/1 var(--sans);
  color: var(--ink);
  text-decoration: none;
  border-radius: 0.4rem;
}
.back-link:hover { background: var(--surface-2); }
.segmented {
  display: inline-flex;
  padding: 0.18rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--surface-2);
  gap: 0.15rem;
}
.segmented button {
  min-height: 2rem;
  padding: 0.3rem 0.7rem;
  border: 0;
  border-radius: 0.35rem;
  background: transparent;
  color: var(--muted);
  font-size: 0.8125rem;
}
.segmented button[aria-pressed="true"] {
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.12);
}
.topbar-right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex-wrap: wrap;
}
.toolbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 0.3rem;
  flex-wrap: wrap;
  padding: 0.45rem clamp(0.75rem, 2.5vw, 1.75rem);
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.toolbar button {
  min-width: 2.25rem;
  min-height: 2.1rem;
  padding: 0.25rem 0.55rem;
  font-size: 0.8125rem;
  background: transparent;
  border-color: transparent;
}
@media (hover: hover) and (pointer: fine) {
  .toolbar button:hover:not(:disabled) { background: var(--surface-2); border-color: var(--border); }
}
.toolbar button[aria-pressed="true"] { background: color-mix(in srgb, var(--accent) 16%, transparent); border-color: var(--accent); }
.toolbar-sep {
  width: 1px;
  height: 1.25rem;
  background: var(--border);
  margin: 0 0.2rem;
}
.toolbar-hint {
  margin-left: auto;
  font-size: 0.75rem;
  color: var(--muted);
}
.banner {
  flex: none;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
  padding: 0.6rem clamp(0.75rem, 2.5vw, 1.75rem);
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--warn) 10%, var(--surface));
  font-size: 0.875rem;
}
.banner.error { background: color-mix(in srgb, var(--error) 10%, var(--surface)); color: var(--error); }
.banner.success { background: color-mix(in srgb, var(--saved) 12%, var(--surface)); color: var(--saved); }
.banner-actions { margin-left: auto; display: flex; gap: 0.4rem; }
.workspace {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 1.75rem clamp(1rem, 4vw, 2.5rem) 5rem;
}
article.ed-article {
  max-width: 68rem;
  margin: 0 auto;
}
.ed-meta, #ed-title, #ed-deck, .ed-prose, .ed-list, .ed-quote, .ed-code, .ed-raw, .model-note, .ramble, .ed-article hr {
  max-width: var(--measure);
  margin-left: auto;
  margin-right: auto;
}
.ed-meta {
  display: flex;
  align-items: center;
  gap: 0.65rem 1rem;
  flex-wrap: wrap;
  margin-bottom: 1rem;
  font: 400 0.8125rem/1.4 var(--mono);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.ed-meta-field {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
}
.ed-meta-field input {
  border: 1px solid transparent;
  border-radius: 0.3rem;
  background: transparent;
  padding: 0.2rem 0.4rem;
  font: 400 0.8125rem/1.3 var(--mono);
  color: var(--ink);
}
.ed-meta-field input:hover, .ed-meta-field input:focus {
  border-color: var(--border);
  background: var(--surface);
}
#ed-date { width: 6.8rem; }
#ed-tags { width: 20rem; max-width: 100%; }
.ed-meta-tags { flex: 1 1 14rem; min-width: 0; }
.ed-meta-tags input { flex: 1 1 auto; min-width: 0; }
.preview-mode .ed-meta-edit { display: none; }
#ed-title {
  margin: 0.25rem auto 0.9rem;
  font: 600 clamp(2rem, 5.2vw, 3.15rem)/1.08 var(--serif);
  letter-spacing: -0.025em;
  text-wrap: balance;
  font-optical-sizing: auto;
}
#ed-deck {
  margin: 0 auto 1.75rem;
  padding-bottom: 1.25rem;
  border-bottom: 1px solid var(--border);
  font: 400 1.2rem/1.5 var(--sans);
  color: var(--muted);
  text-wrap: pretty;
}
#ed-title:empty::before, #ed-deck:empty::before, .ed-caption:empty::before {
  content: attr(data-placeholder);
  color: var(--muted);
  opacity: 0.65;
  pointer-events: none;
}
#story { overflow: visible; }
.ed-prose {
  font: 400 1.15rem/1.65 var(--serif);
  overflow-wrap: anywhere;
}
.ed-prose p { margin: 1.15em 0; text-wrap: pretty; }
.ed-prose h2 {
  margin: 1.85em 0 0.55em;
  font: 600 1.7rem/1.2 var(--serif);
  letter-spacing: -0.02em;
  text-wrap: balance;
}
.ed-prose h3 {
  margin: 1.5em 0 0.45em;
  font: 600 1.3rem/1.25 var(--serif);
  letter-spacing: -0.015em;
}
.ed-prose code, .ed-list code, .ed-quote code {
  font: 400 0.88em/1.4 var(--mono);
  padding: 0.1em 0.35em;
  border-radius: 0.25rem;
  background: var(--surface-2);
}
.ed-list {
  margin: 1.1em auto;
  padding-left: 1.5rem;
  font: 400 1.12rem/1.6 var(--serif);
}
.ed-list li { margin: 0.45em 0; }
.ed-quote {
  margin: 1.25em auto;
  padding: 0.25rem 0 0.25rem 1.15rem;
  border-left: 3px solid var(--accent);
  font: 400 1.1rem/1.6 var(--serif);
  color: var(--muted);
}
.ed-quote p { margin: 0.5em 0; }
.ed-quote > :is(ul, ol), .model-note :is(ul, ol), .ramble :is(ul, ol) { padding-left: 1.4rem; }
.ramble { font: 400 1.1rem/1.65 var(--serif); }
.ramble :is(.ramble-start, .ramble-end) { font-family: var(--sans); }
[data-hollow] { --_hint: attr(data-placeholder); }
[data-hollow] > :first-child { position: relative; }
[data-hollow] > :first-child::before { content: var(--_hint); position: absolute; color: var(--muted); opacity: 0.75; pointer-events: none; }
.preview-mode :is([data-block]:has(> * > [data-hollow]), [data-block][data-hollow]) { display: none; }
#agent-dialog form { display: grid; gap: 0.75rem; }
#agent-dialog label { display: grid; gap: 0.25rem; font-size: 0.8125rem; color: var(--muted); }
#agent-dialog input { min-width: 0; padding: 0.5rem 0.6rem; border: 1px solid var(--border); border-radius: 0.4rem; background: var(--bg); color: var(--ink); font: inherit; font-size: 1rem; }
.agent-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 0.6rem; }
#agent-list { display: grid; gap: 0.4rem; margin-bottom: 1.1rem; }
#agent-list button { display: flex; align-items: center; gap: 0.65rem; padding: 0.45rem 0.6rem; text-align: left; }
#agent-list button[aria-pressed="true"] { border-color: var(--accent); }
#agent-list .model-note-mark { inline-size: 28px; block-size: 28px; padding: 6px; border-radius: 8px; }
.model-name { --_mark: var(--muted); }
#agent-list small { margin-left: auto; color: var(--muted); }
.ed-code {
  margin: 1.5rem auto;
  border-radius: 0.6rem;
  overflow: hidden;
  background: var(--code-bg);
  color: var(--code-fg);
  border: 1px solid var(--border);
}
.ed-code-bar {
  display: flex;
  align-items: center;
  padding: 0.35rem 0.85rem;
  border-bottom: 1px solid rgb(255 255 255 / 0.1);
  font: 500 0.75rem/1.3 var(--mono);
  color: #aeb6c2;
}
.ed-code pre {
  margin: 0;
  padding: 0.9rem 1rem;
  overflow-x: auto;
  font: 400 0.875rem/1.55 var(--mono);
}
.ed-code code { display: block; white-space: pre; outline: none; }
.ed-raw {
  margin: 1.5rem auto;
  border: 1px dashed var(--border);
  border-radius: 0.5rem;
  background: var(--surface);
  overflow: hidden;
}
.ed-raw-head {
  padding: 0.4rem 0.8rem;
  background: var(--surface-2);
  font: 500 0.75rem/1.3 var(--mono);
  color: var(--muted);
}
.ed-raw pre {
  margin: 0;
  padding: 0.75rem 0.9rem;
  overflow-x: auto;
  font: 400 0.8125rem/1.5 var(--mono);
}
.ed-figure {
  max-width: 68rem;
  margin: 1.75rem auto;
}
.ed-figure img {
  width: 100%;
  height: auto;
  display: block;
  border-radius: 0.6rem;
  background: var(--surface-2);
}
.ed-caption {
  max-width: var(--measure);
  margin: 0.5rem auto 0;
  font: 400 0.875rem/1.45 var(--sans);
  color: var(--muted);
  text-align: center;
}
.preview-mode .ed-caption { display: none; }
.ed-scroll {
  max-width: 68rem;
  margin: 1.5rem auto;
  overflow-x: auto;
}
.ed-scroll table {
  width: 100%;
  border-collapse: collapse;
  font: 400 0.9rem/1.45 var(--sans);
  font-variant-numeric: tabular-nums;
}
.ed-scroll th, .ed-scroll td {
  padding: 0.6rem 0.7rem;
  border-bottom: 1px solid var(--border);
  text-align: left;
  white-space: nowrap;
}
.ed-scroll th { font-weight: 600; color: var(--muted); font-size: 0.8125rem; }
.ed-article hr {
  border: 0;
  border-top: 1px solid var(--border);
  margin: 2rem auto;
}
[data-edit]:focus {
  outline: 1px dashed var(--ring);
  outline-offset: 2px;
  border-radius: 0.25rem;
}
.ed-prose[data-edit]:focus { outline: none; }
.ed-prose:focus > .caret { outline: 1px dashed var(--ring); outline-offset: 2px; border-radius: 0.25rem; }
.ed-prose.blank:not(:focus), .ed-prose:not(:focus) > .blank, .ed-prose:focus > .blank:not(.caret) { display: none; }
.md-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0.75rem clamp(0.75rem, 2.5vw, 1.75rem) 1rem;
  gap: 0.6rem;
}
.md-panel-bar { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
#md-source {
  flex: 1;
  min-height: 0;
  width: 100%;
  padding: 1rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--surface);
  font: 400 0.875rem/1.6 var(--mono);
  resize: none;
}
.footbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  flex-wrap: wrap;
  padding: 0.55rem clamp(0.75rem, 2.5vw, 1.75rem);
  border-top: 1px solid var(--border);
  background: var(--bg);
  font: 400 0.8125rem/1.4 var(--mono);
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
#status { margin-left: auto; }
#status[data-state="saved"] { color: var(--saved); }
#status[data-state="warn"] { color: var(--warn); }
#status[data-state="error"] { color: var(--error); font-weight: 600; }
dialog {
  width: min(34rem, calc(100vw - 2rem));
  padding: 1.5rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: var(--surface);
  color: var(--ink);
}
dialog::backdrop { background: rgb(0 0 0 / 0.55); }
dialog h3 { margin: 0 0 0.75rem; font: 600 1.4rem/1.2 var(--serif); }
.pub-summary {
  margin: 0.85rem 0;
  padding: 0.85rem 1rem;
  border-radius: 0.5rem;
  background: var(--bg);
  border: 1px solid var(--border);
  font-size: 0.9rem;
  display: grid;
  gap: 0.35rem;
}
.pub-url { font: 400 0.8125rem/1.4 var(--mono); color: var(--accent); word-break: break-all; }
.pub-errors {
  margin: 0.75rem 0;
  padding: 0.75rem 0.9rem;
  border-radius: 0.45rem;
  border: 1px solid color-mix(in srgb, var(--error) 55%, var(--border));
  background: color-mix(in srgb, var(--error) 8%, var(--surface));
  color: var(--error);
  font-size: 0.875rem;
}
.dialog-actions { display: flex; justify-content: flex-end; gap: 0.5rem; flex-wrap: wrap; margin-top: 1.25rem; }
.dialog-actions .spacer { margin-right: auto; }
@media (max-width: 600px) {
  .toolbar-hint, #word-count, .foot-slug { display: none; }
  .toolbar { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; }
  .toolbar::-webkit-scrollbar { display: none; }
  .ed-prose { font-size: 1.08rem; }
  .ed-meta-field input, #md-source { font-size: 1rem; }
  #ed-date { width: 7.4rem; }
  .topbar { gap: 0.35rem; }
  .segmented button { min-height: 2.35rem; padding: 0.3rem 0.55rem; }
  .toolbar button { min-height: 2.5rem; min-width: 2.5rem; flex: none; }
}
`;

export function renderEditorPage({
  mode = "store",
  slug,
  source,
  sha = "",
  assetBase = `/blog/api/asset/${encodeURIComponent(slug)}/`,
  publishedUrl = `https://zahynailo.dev/blog/${encodeURIComponent(slug)}/`,
  edited = false, // these are saved changes to a published post, not what is live
  draft = null, // whether readers see no version of it; the front matter says so for a post on disk
}: EditorPage) {
  const parsed = parseFrontMatter(source);
  const data = parsed.data || { title: slug, date: new Date().toISOString().slice(0, 10), summary: "", tags: [], draft: true };
  const isDraft = draft ?? data.draft !== false;
  const { html: articleHtml, scripts } = renderEditorBody(parsed.body, { assetBase });
  const words = countWords(parsed.body);
  const minutes = Math.max(1, Math.round(words / 220));
  const boot = {
    mode,
    slug,
    sha,
    source,
    assetBase,
    publishedUrl,
    draft: isDraft,
    edited,
    scripts,
  };

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(data.title || slug)} · Editor</title>
<link rel="stylesheet" href="/blog/model-note.css">
<link rel="stylesheet" href="/blog/ramble.css">
<style>${EDITOR_CSS}</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <a class="back-link" href="/blog/drafts/">‹ Drafts</a>
    <span class="badge ${isDraft ? "draft" : "published"}" id="draft-badge">${isDraft ? "Draft" : "Published"}</span>
    <div class="segmented" role="group" aria-label="Editor view">
      <button type="button" data-view="edit" aria-pressed="true">Edit</button>
      <button type="button" data-view="preview" aria-pressed="false">Preview</button>
      <button type="button" data-view="markdown" aria-pressed="false">Markdown</button>
    </div>
    <div class="topbar-right">
      ${mode === "local" ? "" : `<button type="button" id="files-btn">Files</button>
      <button type="button" id="history-btn">History</button>
      `}<button type="button" id="save-btn">${mode === "local" ? "Save" : "Save draft"}</button>
      <button type="button" id="discard-btn" hidden>Discard changes</button>
      <button type="button" class="primary" id="post-btn">${isDraft ? "Post" : "Publish changes"}</button>
    </div>
  </header>

  <section class="toolbar" id="toolbar" aria-label="Formatting">
    <button type="button" data-cmd="undo" title="Undo">↶</button>
    <button type="button" data-cmd="redo" title="Redo">↷</button>
    <span class="toolbar-sep" aria-hidden="true"></span>
    <button type="button" data-cmd="bold" title="Bold"><strong>B</strong></button>
    <button type="button" data-cmd="italic" title="Italic"><em>I</em></button>
    <button type="button" data-cmd="code" title="Inline code">&lt;/&gt;</button>
    <button type="button" data-cmd="link" title="Insert link">Link</button>
    <span class="toolbar-sep" aria-hidden="true"></span>
    <button type="button" data-cmd="h2" title="Toggle H2 heading">H2</button>
    <button type="button" data-cmd="h3" title="Toggle H3 heading">H3</button>
    <button type="button" data-cmd="removeFormat" title="Clear formatting">Clear</button>
    <span class="toolbar-sep" aria-hidden="true"></span>
    <button type="button" data-cmd="quote" aria-pressed="false" title="Quote a person: the selected paragraphs, or the one you are in">Quote</button>
    <button type="button" data-cmd="note" aria-pressed="false" title="Quote a model, under its maker's logo">Agent quote</button>
    <button type="button" data-cmd="ramble" aria-pressed="false" title="Go off track: an aside the reader can fold away">Ramble</button>
    <span class="toolbar-hint">Enter for a new paragraph · ${mode === "local" ? "Autosaves to index.md" : "Cmd/Ctrl+S saves a draft"}</span>
  </section>

  <div class="banner" id="recovery-banner" hidden role="status">
    <span id="recovery-text">Recovered unsaved local edits.</span>
    <div class="banner-actions">
      <button type="button" id="recovery-apply">Restore</button>
      <button type="button" id="recovery-discard">Discard</button>
    </div>
  </div>

  <div class="banner" id="deploy-banner" hidden role="status">
    <span id="deploy-text"></span>
    <div class="banner-actions" id="deploy-actions"></div>
  </div>

  <main class="workspace" id="workspace">
    <article class="ed-article">
      <header class="ed-meta">
        <span>DEV BLOG</span>
        <span aria-hidden="true">/</span>
        <label class="ed-meta-field ed-meta-edit">Date <input id="ed-date" type="text" value="${escapeHtml(data.date || "")}" placeholder="YYYY-MM-DD"></label>
        <span id="ed-date-read">${escapeHtml(data.date || "")}</span>
        <span aria-hidden="true">/</span>
        <span id="read-time">${minutes} MIN READ</span>
        <label class="ed-meta-field ed-meta-edit ed-meta-tags">Tags <input id="ed-tags" type="text" value="${escapeHtml(((data.tags || []) as string[]).join(", "))}" placeholder="voxelwright, ai"></label>
      </header>
      <h1 id="ed-title" data-edit="plain" data-placeholder="Post title">${escapeHtml(data.title || "")}</h1>
      <p id="ed-deck" data-edit="plain" data-placeholder="One-sentence summary (required before publishing)">${escapeHtml(data.summary || "")}</p>
      <div id="story">${articleHtml}</div>
    </article>
  </main>

  <section class="md-panel" id="md-panel" hidden>
    <div class="md-panel-bar">
      <button type="button" id="md-apply">Apply Markdown to editor</button>
      <button type="button" id="md-copy">Copy Markdown</button>
      <button type="button" id="md-download">Download index.md</button>
      <span id="md-copy-status" style="font-size:0.8125rem;color:var(--muted)"></span>
    </div>
    <textarea id="md-source" spellcheck="false" aria-label="Markdown source"></textarea>
  </section>

  <footer class="footbar">
    <span id="word-count">${words.toLocaleString()} words</span>
    <span class="foot-slug">/blog/${escapeHtml(slug)}/</span>
    <span id="status" role="status">${mode === "local" ? "Autosave on · index.md" : edited ? "Your saved changes, not published yet" : "Saved"}</span>
    <button type="button" id="retry-btn" hidden>Retry</button>
  </footer>
</div>

<dialog id="publish-dialog" aria-labelledby="pub-title">
  <h3 id="pub-title">${isDraft ? "Post to zahynailo.dev?" : "Update live post?"}</h3>
  <p id="pub-desc" style="margin:0;color:var(--muted);font-size:0.9375rem">
    ${mode === "local"
      ? "This sets draft: false in services/site/posts/" + escapeHtml(slug) + "/index.md on disk."
      : "Readers see it on zahynailo.dev within a few seconds."}
  </p>
  <div class="pub-summary">
    <strong id="pub-preview-title"></strong>
    <span id="pub-preview-summary" style="color:var(--muted)"></span>
    <span class="pub-url" id="pub-preview-url">${escapeHtml(publishedUrl)}</span>
  </div>
  <div class="pub-errors" id="pub-errors" hidden role="alert"></div>
  <div class="dialog-actions">
    <button type="button" class="danger spacer" id="unpublish-btn" ${isDraft ? "hidden" : ""}>Move back to drafts</button>
    <button type="button" id="pub-cancel">Cancel</button>
    <button type="button" class="primary" id="pub-confirm">${isDraft ? "Post now" : "Publish changes"}</button>
  </div>
</dialog>

${mode === "local" ? "" : `<dialog id="history-dialog" class="wide" aria-labelledby="history-title">
  <h3 id="history-title">History</h3>
  <p class="dialog-note">Every save is kept. Restoring one changes only your draft; readers see nothing until you publish.</p>
  <ul class="rows" id="history-list"></ul>
  <textarea id="history-source" readonly hidden aria-label="Markdown of the chosen version"></textarea>
  <p class="dialog-error" id="history-error" role="alert" hidden></p>
  <div class="dialog-actions"><button type="button" id="history-close">Close</button></div>
</dialog>

<dialog id="files-dialog" class="wide" aria-labelledby="files-title">
  <h3 id="files-title">Files</h3>
  <p class="dialog-note">Pictures, clips and models of this post. Readers can open one only after you publish.</p>
  <ul class="rows" id="files-list"></ul>
  <label class="file-add">Add files <input type="file" id="files-input" multiple accept=".jpg,.jpeg,.png,.webp,.avif,.gif,.mp4,.webm,.svg,.glb,.js,.json"></label>
  <p class="dialog-error" id="files-error" role="alert" hidden></p>
  <div class="dialog-actions"><button type="button" id="files-close">Close</button></div>
</dialog>

`}<dialog id="agent-dialog" aria-labelledby="agent-title">
  <h3 id="agent-title">Who is speaking?</h3>
  <div id="agent-list"></div>
  <form id="agent-form">
    <div class="agent-fields">
      <label>Another model <input id="agent-model" required autocomplete="off" placeholder="Name and version"></label>
      <label>Made by <input id="agent-maker" required autocomplete="off" list="agent-makers" placeholder="Company"></label>
      <datalist id="agent-makers"><option value="OpenAI"><option value="Google"><option value="Anthropic"></datalist>
    </div>
    <div class="dialog-actions">
      <button type="button" class="spacer" id="agent-plain" hidden>Back to plain text</button>
      <button type="button" id="agent-cancel">Cancel</button>
      <button type="submit">Use this model</button>
    </div>
  </form>
</dialog>

${blockTemplates()}
<script type="application/json" id="editor-boot">${safeJsonScript(boot)}</script>
<script type="module" src="/blog/edit/client.js"></script>
</body>
</html>`;
}

/** The quotes and the ramble the toolbar puts in, empty: the same markup the post's page has. */
function blockTemplates() {
  const bodyAttributes = `data-edit="rich"`;
  const notes = [...MAKER_IDS, "other"].flatMap((id) =>
    [true, false].map((brief) => {
      const html = modelNoteHtml({ model: "", maker: id }, "", { attributes: `data-block="note" contenteditable="false"`, bodyAttributes, brief });
      return `<template id="tpl-${id}-${brief ? "brief" : "long"}">${html}</template>`;
    }),
  );
  const ramble = rambleHtml("", { attributes: `data-block="ramble" contenteditable="false"`, bodyAttributes });
  return [...notes, `<template id="tpl-ramble">${ramble}</template>`].join("\n");
}

export const EDITOR_CLIENT_JS = `
const boot = JSON.parse(document.getElementById("editor-boot").textContent);
const $ = (s) => document.querySelector(s);
const all = (s) => Array.from(document.querySelectorAll(s));

const workspace = $("#workspace");
const article = $(".ed-article");
const story = $("#story");
const titleEl = $("#ed-title");
const deckEl = $("#ed-deck");
const dateEl = $("#ed-date");
const dateReadEl = $("#ed-date-read");
const tagsEl = $("#ed-tags");
const toolbar = $("#toolbar");
const mdPanel = $("#md-panel");
const mdArea = $("#md-source");
const statusEl = $("#status");
const retryBtn = $("#retry-btn");
const saveBtn = $("#save-btn");
const postBtn = $("#post-btn");
const discardBtn = $("#discard-btn");
const draftBadge = $("#draft-badge");
const recoveryBanner = $("#recovery-banner");
const deployBanner = $("#deploy-banner");
const deployText = $("#deploy-text");
const deployActions = $("#deploy-actions");

const STORAGE_KEY = "vw-blog-draft:" + boot.slug;
let currentView = "edit";
let activeEdit = null;
let revision = boot.sha || "";
let edited = Boolean(boot.edited);
let isDraft = Boolean(boot.draft);
let writing = false;
let conflict = false;
let autoTimer = null;
let mdDirty = false;
let lastSavedText = boot.source;

document.execCommand("defaultParagraphSeparator", false, "p");

// ---- Serialization: DOM -> canonical Markdown ----

function formatTags(str) {
  return [...new Set(String(str || "").split(",").map((t) => t.trim()).filter(Boolean))];
}

function formatFrontMatter({ title, date, summary, tags, draft }) {
  const tagItems = tags.map((t) => (/^[a-z0-9-]+$/i.test(t) ? t : JSON.stringify(t))).join(", ");
  return [
    "---",
    "title: " + JSON.stringify(String(title || "").trim()),
    "date: " + String(date || "").trim(),
    "summary: " + JSON.stringify(String(summary || "").trim()),
    "tags: [" + tagItems + "]",
    "draft: " + (draft ? "true" : "false"),
    "---",
  ].join("\\n");
}

function inlineMd(node) {
  if (node.nodeType === 3) return node.data.replaceAll("\\u00a0", " ");
  if (node.nodeType !== 1) return "";
  const tag = node.tagName;
  if (tag === "BR") return "  \\n";
  if (tag === "CODE") return "\`" + node.textContent.replaceAll("\\u00a0", " ") + "\`";
  const inner = Array.from(node.childNodes, inlineMd).join("");
  if (tag === "B" || tag === "STRONG") return inner ? "**" + inner + "**" : "";
  if (tag === "I" || tag === "EM") return inner ? "*" + inner + "*" : "";
  if (tag === "A") {
    const href = node.dataset.href || node.getAttribute("href") || "";
    return "[" + inner + "](" + href + ")";
  }
  if (tag === "DIV" || tag === "P") return "\\n\\n" + inner;
  return inner;
}

function alignSep(align) {
  if (align === "right") return "---:";
  if (align === "center") return ":---:";
  if (align === "left") return ":---";
  return "---";
}

function serializeBlock(el) {
  if (el.hasAttribute("data-comparison")) return "";
  const kind = el.dataset.block;
  if (kind === "script" || kind === "raw") return el.dataset.raw || "";
  if (kind === "hr") return "---";
  if (kind === "image") {
    const src = el.dataset.src || "";
    const cap = el.querySelector(".ed-caption");
    const img = el.querySelector("img");
    const alt = (cap ? cap.textContent : img?.alt || el.dataset.alt || "").replaceAll("\\u00a0", " ").trim();
    return "![" + alt + "](" + src + ")";
  }
  if (kind === "code") {
    const langEl = el.querySelector(".ed-code-lang");
    const codeEl = el.querySelector("code");
    const lang = (langEl ? langEl.textContent : el.dataset.lang || "").trim();
    const code = (codeEl ? codeEl.textContent : "").replace(/\\r\\n/g, "\\n").replace(/\\n$/, "");
    return "\`\`\`" + lang + "\\n" + code + "\\n\`\`\`";
  }
  if (kind === "table") {
    const aligns = (el.dataset.align || "").split(",");
    const trs = Array.from(el.querySelectorAll("tr"));
    if (!trs.length) return "";
    const rows = trs.map(
      (r) => "| " + Array.from(r.cells, (c) => c.textContent.replaceAll("\\u00a0", " ").trim().replaceAll("|", "\\\\|")).join(" | ") + " |"
    );
    const cols = trs[0].cells.length;
    const sep = "| " + Array.from({ length: cols }, (_, i) => alignSep(aligns[i])).join(" | ") + " |";
    rows.splice(1, 0, sep);
    return rows.join("\\n");
  }
  if (kind === "ul" || kind === "ol") return listMd(el);
  if (kind === "quote") {
    const text = flowMd(el);
    return text && text.split("\\n").map((line) => (line.trim() ? "> " + line : ">")).join("\\n");
  }
  if (kind === "note" || kind === "ramble") {
    // one that was not changed is saved as it was written; an empty one is not saved
    if (el.dataset.raw !== undefined) return el.dataset.raw;
    const text = flowMd(bodyOf(el));
    if (!text) return "";
    if (kind === "ramble") return "<ramble>\\n" + text + "\\n</ramble>";
    return '<model-note model="' + el.dataset.model + '" maker="' + el.dataset.by + '">\\n' + text + "\\n</model-note>";
  }
  if (kind === "prose") return flowMd(el);
  return "";
}

function listMd(el) {
  const items = Array.from(el.querySelectorAll(":scope > li"))
    .map((li) => inlineMd(li).replace(/\\n+/g, " ").trim())
    .filter(Boolean);
  return items.map((t, i) => (el.matches("ol") ? (i + 1) + ". " : "- ") + t).join("\\n");
}

/** Paragraphs, headings and lists as Markdown. */
function flowMd(el) {
  const out = [];
  let inlineBuf = "";
  const flush = () => {
    if (inlineBuf.trim()) out.push(inlineBuf.trim());
    inlineBuf = "";
  };
  for (const node of el.childNodes) {
    if (node.nodeType !== 1 || !node.matches("p,h2,h3,div,ul,ol")) {
      inlineBuf += inlineMd(node);
      continue;
    }
    flush();
    const text = node.matches("ul,ol") ? listMd(node) : inlineMd(node).trim();
    if (!text) continue;
    if (node.matches("h2")) out.push("## " + text);
    else if (node.matches("h3")) out.push("### " + text);
    else out.push(text);
  }
  flush();
  return out.join("\\n\\n");
}

function serializeMarkdown(overrideDraft) {
  if (currentView === "markdown" && mdDirty) return mdArea.value;
  const front = formatFrontMatter({
    title: titleEl.textContent.replaceAll("\\u00a0", " ").trim(),
    date: dateEl.value.trim(),
    summary: deckEl.textContent.replaceAll("\\u00a0", " ").trim(),
    tags: formatTags(tagsEl.value),
    draft: overrideDraft !== undefined ? overrideDraft : isDraft,
  });
  const body = Array.from(story.children).map(serializeBlock).filter(Boolean).join("\\n\\n");
  return front + "\\n\\n" + body + "\\n";
}

// ---- Caret, counts, and view modes ----

function updateCounts() {
  const words = (story.innerText || "").trim().split(/\\s+/).filter(Boolean).length;
  $("#word-count").textContent = words.toLocaleString() + " words";
  $("#read-time").textContent = Math.max(1, Math.round(words / 220)) + " MIN READ";
  dateReadEl.textContent = dateEl.value.trim();
}

function setStatus(label, kind = "") {
  statusEl.textContent = label;
  statusEl.dataset.state = kind;
  retryBtn.hidden = kind !== "error" || conflict;
}

function updateDraftUI() {
  draftBadge.textContent = isDraft ? "Draft" : edited ? "Published · unpublished changes" : "Published";
  draftBadge.className = "badge " + (isDraft || edited ? "draft" : "published");
  discardBtn.hidden = !edited;
  postBtn.textContent = isDraft ? "Post" : "Publish changes";
  $("#pub-title").textContent = isDraft ? "Post to zahynailo.dev?" : "Update live post?";
  $("#pub-confirm").textContent = isDraft ? "Post now" : "Publish changes";
  $("#unpublish-btn").hidden = isDraft;
}

function setView(view) {
  if (view === currentView) return;
  if (currentView === "markdown" && mdDirty && view !== "markdown") {
    applyMarkdownToEditor(mdArea.value);
  }
  currentView = view;
  for (const btn of all(".segmented button")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.view === view));
  }
  const editing = view === "edit";
  workspace.hidden = view === "markdown";
  mdPanel.hidden = view !== "markdown";
  toolbar.hidden = !editing;
  article.classList.toggle("preview-mode", view === "preview");
  dateReadEl.hidden = editing;
  for (const el of all("[data-edit]")) {
    if (!editing) {
      el.contentEditable = "false";
    } else {
      const kind = el.dataset.edit;
      el.contentEditable = kind === "plain" || kind === "code" ? "plaintext-only" : "true";
    }
  }
  if (view === "markdown") {
    mdArea.value = serializeMarkdown();
    mdDirty = false;
  } else {
    updateCounts();
  }
}

function currentProseBlock() {
  const node = getSelection()?.focusNode;
  return (node?.nodeType === 1 ? node : node?.parentElement)?.closest(".ed-prose > *");
}

function trackCaret(event) {
  const block = currentProseBlock();
  for (const old of all(".ed-prose > .caret")) {
    if (old !== block) {
      old.classList.remove("caret");
      if (event?.inputType !== "insertParagraph" && !old.textContent.trim()) old.classList.add("blank");
    }
  }
  block?.classList.add("caret");
}

function markEmpty(section, kind) {
  if (!section?.matches?.(".ed-prose")) return;
  section.classList.toggle("blank", !section.textContent.trim());
  for (const block of section.children) {
    if (block.matches("p,h2,h3,div")) {
      block.classList.toggle("blank", !block.textContent.trim() && (kind !== "insertParagraph" || block.classList.contains("blank")));
    }
  }
}

// ---- Quotes, agents' quotes and rambles ----

const KINDS = ["quote", "note", "ramble"];
const PLACEHOLDERS = { quote: "Their words", note: "The model’s words", ramble: "Go off track here" };
const MAKER_IDS = ${JSON.stringify(MAKER_IDS)};
const agentDialog = $("#agent-dialog");
let undoBlocks = [];
let redoBlocks = [];
let agentTarget = null;
let swapping = false;

/** The element that holds a block's words. */
function bodyOf(block) {
  return block.matches(".model-note,.ramble") ? block.querySelector(".model-note-body,.ramble-body") : block;
}

function currentBlock() {
  const node = getSelection()?.focusNode;
  return (node?.nodeType === 1 ? node : node?.parentElement)?.closest("#story > [data-block]");
}

function markHollow(block) {
  if (!block || !KINDS.includes(block.dataset.block)) return;
  const body = bodyOf(block);
  body.dataset.placeholder = PLACEHOLDERS[block.dataset.block];
  body.toggleAttribute("data-hollow", !body.textContent.trim() && body.children.length < 2);
}

function showCurrentKind() {
  const kind = currentBlock()?.dataset.block;
  for (const name of KINDS) toolbar.querySelector('[data-cmd="' + name + '"]').setAttribute("aria-pressed", String(kind === name));
}

/** A copy of paragraphs, headings and lists without the editor's marks on them. */
function plainCopies(nodes) {
  return nodes.map((node) => {
    let copy = node.cloneNode(true);
    if (node.nodeType !== 1 || !node.matches("p,h2,h3,div,ul,ol")) {
      const p = document.createElement("p");
      p.append(copy);
      copy = p;
    }
    for (const name of ["class", "contenteditable", "data-block", "data-edit"]) copy.removeAttribute(name);
    return copy;
  });
}

function wordsOf(block) {
  if (block.matches("ul,ol")) return [block];
  return Array.from(bodyOf(block).childNodes).filter((n) => n.nodeType === 1 || n.data?.trim());
}

/** Paragraphs and headings as sections of the story, and lists as its lists. */
function storyBlocks(nodes) {
  const out = [];
  for (const node of nodes) {
    let block = out.at(-1);
    if (node.matches("ul,ol")) {
      block = node;
      block.className = "ed-list";
      block.dataset.block = node.tagName.toLowerCase();
      out.push(block);
    } else {
      if (!block?.matches(".ed-prose")) {
        block = document.createElement("div");
        block.className = "ed-prose";
        block.dataset.block = "prose";
        out.push(block);
      }
      block.append(node);
    }
    block.dataset.edit = "rich";
    block.contentEditable = "true";
  }
  return out;
}

function fromTemplate(id) {
  return $("#tpl-" + id).content.firstElementChild.cloneNode(true);
}

/** Whether an agent's words get the full heading that folds: the page's own rule (lib/model-note.ts). */
function isLong(nodes) {
  return nodes.some((n) => !n.matches("p,div")) || nodes.map((n) => n.textContent).join("").trim().length > ${BRIEF};
}

function newBlock(kind, nodes, who) {
  let block;
  if (kind === "quote") {
    block = document.createElement("blockquote");
    block.className = "ed-quote";
    block.dataset.block = "quote";
    block.dataset.edit = "rich";
  } else if (kind === "ramble") {
    block = fromTemplate("ramble");
  } else {
    const maker = MAKER_IDS.find((id) => new RegExp("\\\\b" + id + "\\\\b", "i").test(who.maker)) || "other";
    block = fromTemplate(maker + (isLong(nodes) ? "-long" : "-brief"));
    block.dataset.model = who.model;
    block.dataset.by = who.maker;
    block.setAttribute("aria-label", "Note from " + who.model + " (" + who.maker + ")");
    block.querySelector(".model-note-by strong").textContent = who.model;
    const line = block.querySelector(".model-note-maker");
    line.textContent = who.maker + " · " + line.textContent.split(" · ")[1];
  }
  const body = bodyOf(block);
  body.replaceChildren(...nodes);
  body.contentEditable = "true";
  markHollow(block);
  return block;
}

function swapBlocks(from, to) {
  // taking out the block with the caret is a focusout, which must not save the story half changed
  swapping = true;
  from[0].before(...to);
  for (const el of from) el.remove();
  swapping = false;
}

function putCaret(el, atEnd) {
  if (!el) return;
  el.closest("[data-edit]").focus();
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(!atEnd);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

/** The block the caret is in, and which of its paragraphs are selected. Null where a quote cannot go. */
function findTarget() {
  const block = currentBlock();
  if (!block || !["prose", "ul", "ol", ...KINDS].includes(block.dataset.block)) return null;
  const words = wordsOf(block);
  if (block.dataset.block !== "prose") return { block, words, chosen: words };
  const sel = getSelection();
  const range = sel.getRangeAt(0);
  // a selection often runs to the very start of the paragraph after it, which has none of it
  let chosen = sel.isCollapsed ? [] : words.filter((node) => {
    if (!range.intersectsNode(node)) return false;
    const part = document.createRange();
    part.selectNodeContents(node);
    if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset);
    return part.toString().trim();
  });
  if (!chosen.length) chosen = words.filter((node) => node.contains(sel.focusNode));
  return { block, words, chosen };
}

/** Makes the target a quote, an agent's quote or a ramble; with no kind, plain paragraphs again. */
function setKind({ block, words, chosen }, kind, who) {
  let from = [block];
  let to;
  let caretAt;
  if (kind) {
    let nodes = plainCopies(chosen);
    if (!nodes.length) {
      nodes = [document.createElement("p")];
      nodes[0].append(document.createElement("br"));
    }
    caretAt = nodes.at(-1);
    const first = chosen.length ? words.indexOf(chosen[0]) : words.length;
    const last = chosen.length ? words.indexOf(chosen.at(-1)) : words.length;
    const wrapped = newBlock(kind, nodes, who);
    to = [...storyBlocks(plainCopies(words.slice(0, first))), wrapped, ...storyBlocks(plainCopies(words.slice(last + 1)))];
  } else {
    // paragraphs on either side join it again, so that text can be selected across them
    const before = block.previousElementSibling?.matches(".ed-prose") ? block.previousElementSibling : null;
    const after = block.nextElementSibling?.matches(".ed-prose") ? block.nextElementSibling : null;
    const nodes = plainCopies(words);
    caretAt = nodes.at(-1);
    from = [before, block, after].filter(Boolean);
    to = storyBlocks([...(before ? plainCopies(wordsOf(before)) : []), ...nodes, ...(after ? plainCopies(wordsOf(after)) : [])]);
  }
  if (!to.length) return;
  swapBlocks(from, to);
  undoBlocks.push({ from, to });
  redoBlocks = [];
  putCaret(caretAt, true);
  showCurrentKind();
  onEdit();
}

function stepBlocks(back) {
  const step = (back ? undoBlocks : redoBlocks).pop();
  if (!step) return false;
  (back ? redoBlocks : undoBlocks).push(step);
  const [from, to] = back ? [step.to, step.from] : [step.from, step.to];
  swapBlocks(from, to);
  putCaret(wordsOf(to.find((b) => KINDS.includes(b.dataset.block)) || to[0]).at(-1), true);
  showCurrentKind();
  onEdit();
  return true;
}

function forgetBlockSteps() {
  undoBlocks = [];
  redoBlocks = [];
}

/** Gives an agent's quote the heading its length asks for, once the caret has left it. */
function fitNote(note) {
  const body = bodyOf(note);
  if (!note.isConnected || note.dataset.raw !== undefined || agentDialog.open || note.contains(document.activeElement)) return;
  const nodes = plainCopies(wordsOf(note));
  if (isLong(nodes) === Boolean(note.querySelector("details"))) return;
  forgetBlockSteps();
  note.replaceWith(newBlock("note", nodes, { model: note.dataset.model, maker: note.dataset.by }));
}

/** Enter on an empty last paragraph goes on after the quote. */
function leaveBlock(event) {
  const block = currentBlock();
  if (!block || !KINDS.includes(block.dataset.block) || event.shiftKey || event.isComposing) return;
  const body = bodyOf(block);
  const last = body.lastElementChild;
  if (body.children.length < 2 || last.textContent.trim() || !last.contains(getSelection().focusNode)) return;
  event.preventDefault();
  last.remove();
  delete block.dataset.raw;
  forgetBlockSteps();
  const p = document.createElement("p");
  p.append(document.createElement("br"));
  const next = block.nextElementSibling;
  if (next?.matches(".ed-prose")) next.prepend(p);
  else block.after(...storyBlocks([p]));
  putCaret(p, false);
  onEdit();
}

function pickKind(kind) {
  const target = findTarget();
  if (!target) {
    setStatus("Click into a paragraph first", "warn");
    return;
  }
  const current = target.block.dataset.block;
  if (kind !== "note") {
    setKind(target, current === kind ? null : kind);
    return;
  }
  agentTarget = target;
  const agents = [["GPT-6.3 Astra", "OpenAI"], ["Gemini 4 Neon", "Google"], ["Claude Opus 5.6", "Anthropic"]];
  // and whoever else the post quotes already
  for (const { dataset } of all("#story > .model-note")) {
    if (dataset.model && !agents.some(([model]) => model === dataset.model)) agents.push([dataset.model, dataset.by]);
  }
  $("#agent-list").replaceChildren(...agents.map(([model, maker]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const look = newBlock("note", [], { model, maker });
    btn.className = "model-name";
    btn.dataset.maker = look.dataset.maker;
    const mark = look.querySelector(".model-note-mark");
    const name = document.createElement("span");
    name.textContent = model;
    const by = document.createElement("small");
    by.textContent = maker;
    btn.append(mark, name, by);
    btn.setAttribute("aria-pressed", String(current === "note" && target.block.dataset.model === model));
    btn.addEventListener("click", () => useAgent({ model, maker }));
    return btn;
  }));
  $("#agent-form").reset();
  $("#agent-plain").hidden = current !== "note";
  agentDialog.showModal();
}

function useAgent(who) {
  agentDialog.close();
  if (agentTarget) setKind(agentTarget, who ? "note" : null, who);
  agentTarget = null;
}

$("#agent-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const clean = (s) => s.replace(/["<>&]/g, "").trim();
  const who = { model: clean($("#agent-model").value), maker: clean($("#agent-maker").value) };
  if (who.model && who.maker) useAgent(who);
});
$("#agent-plain").addEventListener("click", () => useAgent(null));
$("#agent-cancel").addEventListener("click", () => agentDialog.close());

// ---- Local backup & persistence ----

function writeLocalBackup(text, dirty) {
  try {
    if (!dirty) {
      localStorage.removeItem(STORAGE_KEY);
    } else {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        text,
        baseSha: revision,
        dirty: true,
        updatedAt: new Date().toISOString(),
      }));
    }
  } catch {}
}

function checkLocalRecovery() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved?.dirty || !saved.text || saved.text === lastSavedText) return;
    const when = saved.updatedAt ? new Date(saved.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "earlier";
    const diverged = Boolean(saved.baseSha && revision && saved.baseSha !== revision);
    $("#recovery-text").textContent = diverged
      ? "Unsaved local edits from " + when + " were based on an older revision — the post was saved somewhere else since. Restore into Markdown to merge safely, or discard."
      : "Unsaved local edits from " + when + " found in this browser.";
    $("#recovery-apply").textContent = diverged ? "Open in Markdown" : "Restore";
    recoveryBanner.hidden = false;
    $("#recovery-apply").onclick = () => {
      recoveryBanner.hidden = true;
      if (diverged) {
        // Keep the older baseSha so saving cannot silently clobber a newer save.
        revision = saved.baseSha;
        setView("markdown");
        mdArea.value = saved.text;
        mdDirty = true;
        setStatus("Older local draft loaded in Markdown · merge before saving", "warn");
      } else {
        applyMarkdownToEditor(saved.text);
        setStatus("Restored local edits · unsaved", "warn");
      }
    };
    $("#recovery-discard").onclick = () => {
      writeLocalBackup("", false);
      recoveryBanner.hidden = true;
    };
  } catch {}
}

async function applyMarkdownToEditor(markdownText) {
  try {
    const res = await fetch("/blog/api/preview-blocks/" + encodeURIComponent(boot.slug), {
      method: "POST",
      headers: { "Content-Type": "text/markdown", "X-VW-Blog-Editor": "1" },
      body: markdownText,
    });
    if (!res.ok) return;
    const data = await res.json();
    titleEl.textContent = data.title || "";
    deckEl.textContent = data.summary || "";
    dateEl.value = data.date || "";
    tagsEl.value = (data.tags || []).join(", ");
    if (boot.mode === "local") isDraft = data.draft !== false;
    story.innerHTML = data.html || "";
    forgetBlockSteps();
    mdDirty = false;
    updateDraftUI();
    updateCounts();
    setView(currentView === "markdown" ? "edit" : currentView);
    mountPostScripts(data.scripts || []);
  } catch {}
}

function onEdit() {
  updateCounts();
  const text = serializeMarkdown();
  const dirty = text !== lastSavedText;
  writeLocalBackup(text, dirty);
  if (!dirty) {
    setStatus(boot.mode === "local" ? "Saved to index.md" : "Saved", "saved");
    return;
  }
  if (boot.mode === "local") {
    setStatus("Saving…");
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => saveDraft(), 450);
  } else {
    setStatus("Saved locally · click Save draft to sync", "warn");
  }
}

async function saveDraft() {
  clearTimeout(autoTimer);
  if (writing || conflict) return false;
  const text = serializeMarkdown();
  if (text === lastSavedText) {
    setStatus(boot.mode === "local" ? "Saved to index.md" : "Saved", "saved");
    return true;
  }
  if (!titleEl.textContent.trim() && currentView !== "markdown") {
    setStatus("Add a title before saving", "error");
    return false;
  }
  writing = true;
  saveBtn.disabled = true;
  setStatus("Saving…");
  try {
    const res = await fetch("/blog/api/post/" + encodeURIComponent(boot.slug), {
      method: "PUT",
      headers: {
        "Content-Type": "text/markdown",
        "If-Match": revision,
        "X-VW-Blog-Editor": "1",
      },
      body: text,
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 409) {
        conflict = true;
        setStatus("Conflict: the post was saved somewhere else since you opened it. Copy Markdown before reloading.", "error");
        showDeployBanner("Conflict detected — an agent or another tab updated this post. Copy your Markdown before reloading.", "error", [
          { label: "Copy my Markdown", onClick: () => { setView("markdown"); $("#md-copy").click(); } },
          { label: "Reload latest", onClick: () => location.reload() },
        ]);
      } else {
        setStatus(data.error || (data.errors || []).join("; ") || "Could not save", "error");
      }
      return false;
    }
    revision = data.sha || revision;
    edited = Boolean(data.edited);
    updateDraftUI();
    lastSavedText = text;
    mdDirty = false;
    writeLocalBackup(text, false);
    setStatus(boot.mode === "local" ? "Saved to index.md" : edited ? "Saved. The live post is unchanged until you publish." : "Saved", "saved");
    // what was typed while this was on its way
    if (serializeMarkdown() !== text) onEdit();
    return true;
  } catch {
    setStatus("Save unconfirmed. Your edits are safe in this browser — retry when ready.", "error");
    return false;
  } finally {
    writing = false;
    saveBtn.disabled = false;
  }
}

// ---- Publish / Unpublish flow ----

const publishDialog = $("#publish-dialog");
const pubErrors = $("#pub-errors");
const pubConfirm = $("#pub-confirm");
const unpublishBtn = $("#unpublish-btn");

function showDeployBanner(text, kind = "", actions = []) {
  deployText.textContent = text;
  deployBanner.className = "banner" + (kind ? " " + kind : "");
  deployActions.replaceChildren();
  for (const act of actions) {
    if (act.href) {
      const a = document.createElement("a");
      a.href = act.href;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = act.label;
      deployActions.append(a);
    } else {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = act.label;
      b.onclick = act.onClick;
      deployActions.append(b);
    }
  }
  deployBanner.hidden = false;
}

// The post as the site will show it, made here with the build's own renderer (publish-render.ts):
// a mistake in it is found before readers can see it, and it needs no build to go live.
async function renderPost(source) {
  const [{ renderForPublish, RENDERER_PATH }, listed] = await Promise.all([
    import("/blog/vendor/publish/render.js"),
    fetch("/blog/api/post/" + encodeURIComponent(boot.slug) + "/files").then((res) => { if (!res.ok) throw new Error("files " + res.status); return res.json(); }),
  ]);
  const { renderer } = await (await fetch(RENDERER_PATH, { cache: "no-store" })).json();
  const page = await renderForPublish(source, {
    slug: boot.slug,
    files: listed.files,
    read: async (file) => {
      const res = await fetch(boot.assetBase + file.split("/").map(encodeURIComponent).join("/"));
      if (!res.ok) throw new Error(file + " " + res.status);
      return new Uint8Array(await res.arrayBuffer());
    },
  });
  return { ...page, renderer };
}

async function submitPublish(targetDraft) {
  pubErrors.hidden = true;
  pubConfirm.disabled = true;
  unpublishBtn.disabled = true;
  const endpoint = targetDraft ? "unpublish" : "publish";
  const source = serializeMarkdown(targetDraft);
  let page = {};
  try {
    if (boot.mode !== "local" && !targetDraft) {
      setStatus("Rendering the post…");
      page = await renderPost(source);
      if (page.errors.length) {
        setStatus("Not published", "error");
        pubErrors.textContent = page.errors.join(" · ");
        pubErrors.hidden = false;
        return;
      }
      setStatus("Publishing…");
    }
    const res = await fetch("/blog/api/post/" + encodeURIComponent(boot.slug) + "/" + endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "If-Match": revision,
        "X-VW-Blog-Editor": "1",
      },
      body: JSON.stringify({ source, sha: revision, rendered: page.rendered, hero: page.hero, renderer: page.renderer }),
      signal: AbortSignal.timeout(25000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      pubErrors.textContent = data.error || (data.errors || []).join(" · ") || "Could not update post.";
      pubErrors.hidden = false;
      return;
    }
    revision = data.sha || revision;
    isDraft = Boolean(targetDraft);
    edited = false;
    lastSavedText = data.source || source;
    mdDirty = false;
    writeLocalBackup("", false);
    updateDraftUI();
    publishDialog.close();
    if (boot.mode === "local") {
      setStatus(isDraft ? "Moved back to drafts on disk" : "Marked published on disk", "saved");
      showDeployBanner(
        isDraft
          ? "Set draft: true in services/site/posts/" + boot.slug + "/index.md."
          : "Set draft: false in services/site/posts/" + boot.slug + "/index.md.",
        "success",
        [{ label: "Preview built post ↗", href: "/blog/" + encodeURIComponent(boot.slug) + "/" }]
      );
    } else {
      setStatus(isDraft ? "Unpublished" : "Published", "saved");
      showDeployBanner(
        isDraft ? "Unpublished. The post leaves zahynailo.dev within a few seconds." : "Published. Readers see it within a few seconds.",
        "success",
        isDraft ? [] : [{ label: "Open live post ↗", href: boot.publishedUrl }]
      );
    }
  } catch (err) {
    setStatus("Not confirmed", "error");
    pubErrors.textContent = "Could not finish publishing (" + (err?.message || "network error") + "). Your edits are still safe in this browser.";
    pubErrors.hidden = false;
  } finally {
    pubConfirm.disabled = false;
    unpublishBtn.disabled = false;
  }
}

postBtn.addEventListener("click", () => {
  const title = titleEl.textContent.trim();
  const summary = deckEl.textContent.trim();
  $("#pub-preview-title").textContent = title || "(Untitled)";
  $("#pub-preview-summary").textContent = summary || "(Missing summary — add a one-sentence summary before posting)";
  const problems = [];
  if (!title) problems.push("Title is required.");
  if (!summary) problems.push("Summary is required before publishing.");
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(dateEl.value.trim())) problems.push("Date must be YYYY-MM-DD.");
  pubErrors.textContent = problems.join(" ");
  pubErrors.hidden = problems.length === 0;
  pubConfirm.disabled = problems.length > 0;
  publishDialog.showModal();
});
$("#pub-cancel").addEventListener("click", () => publishDialog.close());
pubConfirm.addEventListener("click", () => submitPublish(false));
unpublishBtn.addEventListener("click", () => submitPublish(true));

// ---- Toolbar & input wiring ----

for (const btn of all(".segmented button")) {
  btn.addEventListener("click", () => setView(btn.dataset.view));
}

toolbar.addEventListener("mousedown", (e) => e.preventDefault());
toolbar.addEventListener("click", (e) => {
  const cmd = e.target.closest("button")?.dataset.cmd;
  if (!cmd) return;
  if (KINDS.includes(cmd)) {
    pickKind(cmd);
    return;
  }
  if ((cmd === "undo" || cmd === "redo") && stepBlocks(cmd === "undo")) return;
  if (cmd === "h2" || cmd === "h3") {
    if (activeEdit?.matches?.(".ed-prose")) {
      const cur = currentProseBlock();
      document.execCommand("formatBlock", false, cur?.matches(cmd) ? "p" : cmd);
      onEdit();
    }
    return;
  }
  if (cmd === "code") {
    const sel = getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      const text = sel.toString();
      document.execCommand("insertHTML", false, "<code>" + text.replace(/&/g, "&amp;").replace(/</g, "&lt;") + "</code>");
      onEdit();
    }
    return;
  }
  if (cmd === "link") {
    const sel = getSelection();
    if (!sel || sel.isCollapsed) return;
    const href = prompt("Link URL (https://… or /blog/…):");
    if (href && /^(?:https?:\\/\\/|mailto:|\\/|#)/i.test(href.trim())) {
      document.execCommand("createLink", false, href.trim());
      onEdit();
    }
    return;
  }
  document.execCommand(cmd, false, null);
  onEdit();
});

article.addEventListener("focusin", (e) => {
  if (e.target.matches("[data-edit]")) activeEdit = e.target;
});
article.addEventListener("input", (e) => {
  forgetBlockSteps();
  const block = e.target.closest("#story > [data-block]");
  if (block && KINDS.includes(block.dataset.block)) delete block.dataset.raw;
  markHollow(block);
  trackCaret(e);
  markEmpty(e.target, e.inputType);
  onEdit();
});
article.addEventListener("focusout", (e) => {
  if (swapping) return;
  markEmpty(e.target);
  const note = e.target.closest(".model-note[data-block=note]");
  // not at once: the click that took the caret away must find the page where it was
  if (note) setTimeout(() => fitNote(note), 300);
  if (boot.mode === "local" && !writing && serializeMarkdown() !== lastSavedText) saveDraft();
});
article.addEventListener("paste", (e) => {
  e.preventDefault();
  document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
});
article.addEventListener("drop", (e) => e.preventDefault());
article.addEventListener("click", (e) => {
  if (e.target.closest("a") && currentView === "edit") e.preventDefault();
});
article.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.matches("#ed-title,#ed-deck,th,td,.ed-caption,.ed-code-lang")) {
    e.preventDefault();
  }
  if (e.key === "Enter") leaveBlock(e);
  const key = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && (key === "z" || key === "y") && stepBlocks(key === "z" && !e.shiftKey)) e.preventDefault();
});
dateEl.addEventListener("input", onEdit);
tagsEl.addEventListener("input", onEdit);
document.addEventListener("selectionchange", trackCaret);
document.addEventListener("selectionchange", showCurrentKind);

mdArea.addEventListener("input", () => {
  mdDirty = true;
  writeLocalBackup(mdArea.value, mdArea.value !== lastSavedText);
  setStatus("Editing Markdown · unsaved", "warn");
});
$("#md-apply").addEventListener("click", () => applyMarkdownToEditor(mdArea.value));
$("#md-copy").addEventListener("click", async () => {
  mdArea.select();
  try {
    await navigator.clipboard.writeText(mdArea.value);
    $("#md-copy-status").textContent = "Copied";
  } catch {
    $("#md-copy-status").textContent = document.execCommand("copy") ? "Copied" : "Press Cmd/Ctrl+C";
  }
});
$("#md-download").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([mdArea.value], { type: "text/markdown" }));
  a.download = boot.slug + "-index.md";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
});

saveBtn.addEventListener("click", () => saveDraft());
let discardArmed = 0;
discardBtn.addEventListener("click", async () => {
  // a second press within four seconds confirms
  if (Date.now() - discardArmed > 4000) {
    discardArmed = Date.now();
    discardBtn.textContent = "Press again to discard";
    setTimeout(() => { discardBtn.textContent = "Discard changes"; }, 4000);
    return;
  }
  try {
    const res = await fetch("/blog/api/post/" + encodeURIComponent(boot.slug) + "/discard", { method: "POST", headers: { "Content-Type": "application/json", "If-Match": revision, "X-VW-Blog-Editor": "1" }, body: "{}" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return setStatus(data.error || "Could not discard", "error");
    writeLocalBackup("", false);
    lastSavedText = serializeMarkdown();
    location.reload();
  } catch {
    setStatus("Could not discard. Check the connection and try again.", "error");
  }
});
retryBtn.addEventListener("click", () => saveDraft());
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    saveDraft();
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && boot.mode === "local" && serializeMarkdown() !== lastSavedText) saveDraft();
});
window.addEventListener("beforeunload", (e) => {
  if (writing || serializeMarkdown() !== lastSavedText) {
    if (boot.mode === "local") saveDraft();
    e.preventDefault();
    e.returnValue = true;
  }
});

// ---- History and files (the post store; a post on disk has neither) ----

const api = "/blog/api/post/" + encodeURIComponent(boot.slug);
const ACTIONS = { save: "Saved", publish: "Published", unpublish: "Moved back to drafts", restore: "Restored an older version", rollback: "Made an older version live", import: "Brought over from GitHub" };
function row(list, name, buttons) {
  const li = document.createElement("li"), text = document.createElement("span");
  text.className = "row-name";
  text.textContent = name;
  li.append(text);
  for (const [label, onClick, title = ""] of buttons) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = title;
    b.onclick = () => onClick(b);
    li.append(b);
  }
  list.append(li);
}
/** Runs what a dialog's button asks, and says there when it did not work. */
const within = (error, work) => async (...args) => {
  error.hidden = true;
  try {
    await work(...args);
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  }
};
async function ask(path, init) {
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "It did not work (" + res.status + "). Try again.");
  return data;
}
if (boot.mode !== "local") {
  const historyDialog = $("#history-dialog"), historySource = $("#history-source"), historyError = $("#history-error");
  const go = (action, id) => within(historyError, async () => {
    if (serializeMarkdown() !== lastSavedText) throw new Error("You have unsaved changes. Save them first, so they stay in the history.");
    await ask(api + "/" + action, { method: "POST", headers: { "Content-Type": "application/json", "If-Match": revision, "X-VW-Blog-Editor": "1" }, body: JSON.stringify({ revision: id }) });
    writeLocalBackup("", false);
    location.reload();
  });
  $("#history-btn").addEventListener("click", () => {
    const list = $("#history-list");
    list.replaceChildren();
    historySource.hidden = true;
    historyDialog.showModal();
    within(historyError, async () => {
      for (const v of (await ask(api + "/history")).revisions) {
        const now = [v.live && "live", v.head && "open here"].filter(Boolean).join(", ");
        const name = new Date(v.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) + " · " + (ACTIONS[v.action] || v.action) + (v.author === "agent" ? " by an agent" : "") + (now ? " (" + now + ")" : "");
        row(list, name, [
          ["View", within(historyError, async () => {
            historySource.value = (await ask(api + "/revision/" + v.id)).source;
            historySource.hidden = false;
          })],
          ...(v.head ? [] : [["Restore as draft", go("restore", v.id)]]),
          ...(v.published && !v.live ? [["Make live again", (b) => {
            // a second press confirms: readers see this one at once
            if (b.dataset.armed) return go("rollback", v.id)();
            b.dataset.armed = "1";
            b.textContent = "Press again: readers see it at once";
          }]] : []),
        ]);
      }
    })();
  });
  $("#history-close").addEventListener("click", () => historyDialog.close());

  const filesDialog = $("#files-dialog"), filesError = $("#files-error"), filesInput = $("#files-input");
  const assetUrl = (name) => boot.assetBase + name.split("/").map(encodeURIComponent).join("/");
  const listFiles = async () => {
    const { files } = await ask(api + "/files"), list = $("#files-list");
    list.replaceChildren();
    for (const name of files.sort()) {
      const picture = /\\.(jpe?g|png|webp|avif|gif|svg)$/i.test(name);
      row(list, name, [
        ["Open", () => window.open(assetUrl(name), "_blank", "noopener")],
        ...(picture ? [["Copy Markdown", async (b) => {
          await navigator.clipboard.writeText("![Describe the picture](" + encodeURI(name) + ")");
          b.textContent = "Copied";
        }, "Paste it on a line of its own in the Markdown view"]] : []),
        ["Remove", within(filesError, async (b) => {
          if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = "Press again to remove"; return; }
          await ask(assetUrl(name), { method: "DELETE", headers: { "X-VW-Blog-Editor": "1" } });
          await listFiles();
        })],
      ]);
    }
    if (!files.length) row(list, "No files yet.", []);
  };
  $("#files-btn").addEventListener("click", () => { filesDialog.showModal(); within(filesError, listFiles)(); });
  $("#files-close").addEventListener("click", () => filesDialog.close());
  filesInput.addEventListener("change", within(filesError, async () => {
    filesInput.disabled = true;
    try {
      for (const file of filesInput.files) {
        const bytes = await file.arrayBuffer();
        const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
        await ask(assetUrl(file.name), { method: "PUT", headers: { "X-VW-Blog-Editor": "1", "X-Content-SHA256": sha }, body: bytes });
      }
    } finally {
      filesInput.disabled = false;
      filesInput.value = "";
      await listFiles();
    }
  }));
}

// ---- Mount post-local interactive scripts (compare.js) ----
async function mountPostScripts(scripts) {
  for (const s of scripts) {
    const clean = String(s || "").replace(/^\\.\\//, "");
    if (!/^[a-z0-9_.-]+\\.js$/i.test(clean)) continue;
    const url = boot.assetBase + clean + "?v=" + Date.now();
    try {
      await import(url);
    } catch (err) {
      console.warn("Could not load post script", clean, err);
    }
  }
}

// Initialize editing state
for (const el of all("[data-edit]")) {
  const kind = el.dataset.edit;
  el.contentEditable = kind === "plain" || kind === "code" ? "plaintext-only" : "true";
}
dateReadEl.hidden = true;
updateCounts();
updateDraftUI();
checkLocalRecovery();
mountPostScripts(boot.scripts || []);
`;
