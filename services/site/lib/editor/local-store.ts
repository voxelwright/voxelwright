// Local filesystem handler for `/blog/drafts/`, `/blog/edit/<slug>/`, and `/blog/api/*`
// during `npm --prefix services/site run dev -- --node` / `npm --prefix services/site run edit`.
// Writes directly to `services/site/posts/<slug>/index.md` with SHA-256 If-Match conflict checks
// and atomic rename so T3 agents and the browser editor share the exact same files safely.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  countWords,
  isValidSlug,
  newDraftTemplate,
  parseFrontMatter,
  renderEditorBody,
  setDraftFlag,
  slugify,
  validatePostSource,
} from "./markdown.ts";
import {
  DRAFTS_CLIENT_JS,
  EDITOR_CLIENT_JS,
  editorSecurityHeaders,
  renderDraftsPage,
  renderEditorPage,
} from "./ui.ts";
import type { DraftRow } from "./ui.ts";
import { ASSET_TYPES } from "./files.ts";

const sha256 = (text: string) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: editorSecurityHeaders("application/json; charset=utf-8"),
  });
}

function html(status: number, body: string) {
  return new Response(body, {
    status,
    headers: editorSecurityHeaders("text/html; charset=utf-8"),
  });
}

function js(body: string) {
  return new Response(body, {
    status: 200,
    headers: editorSecurityHeaders("text/javascript; charset=utf-8"),
  });
}

function isLoopbackHost(hostname: string) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function isSameOriginWrite(request: Request, url: URL) {
  if (!isLoopbackHost(url.hostname)) return false;
  const origin = request.headers.get("Origin");
  if (!origin || origin.toLowerCase() !== url.origin.toLowerCase()) return false;
  if (request.headers.get("X-VW-Blog-Editor") !== "1") return false;
  return true;
}

function listLocalPosts(postsDir: string) {
  if (!fs.existsSync(postsDir)) return [];
  const list: (DraftRow & { date: string })[] = [];
  for (const entry of fs.readdirSync(postsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isValidSlug(entry.name)) continue;
    const file = path.join(postsDir, entry.name, "index.md");
    if (!fs.existsSync(file)) continue;
    const source = fs.readFileSync(file, "utf8");
    const parsed = parseFrontMatter(source);
    const data = parsed.data || {};
    list.push({
      slug: entry.name,
      title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : entry.name,
      date: typeof data.date === "string" ? data.date : "",
      summary: typeof data.summary === "string" ? data.summary : "",
      tags: Array.isArray(data.tags) ? data.tags : [],
      draft: data.draft !== false,
      sha: sha256(source),
      words: countWords(parsed.body),
    });
  }
  list.sort((a, b) => (a.date === b.date ? a.slug.localeCompare(b.slug) : b.date.localeCompare(a.date)));
  return list;
}

function atomicWrite(file: string, content: string) {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function isLocalEditorPath(pathname: string) {
  return (
    pathname === "/blog/drafts" ||
    pathname.startsWith("/blog/drafts/") ||
    pathname === "/blog/edit" ||
    pathname.startsWith("/blog/edit/") ||
    pathname.startsWith("/blog/api/")
  );
}

/**
 * Handles `/blog/drafts/`, `/blog/edit/<slug>/`, and `/blog/api/*` against `postsDir`.
 */
export async function handleLocalEditorRequest(request: Request, { postsDir }: { postsDir: string }) {
  const url = new URL(request.url);
  const p = url.pathname;
  const method = request.method.toUpperCase();

  // Redirect bare /blog/drafts or /blog/edit/<slug> to trailing slash
  if (method === "GET" && (p === "/blog/drafts" || p === "/blog/edit")) {
    return new Response(null, { status: 307, headers: { Location: "/blog/drafts/" } });
  }
  if (method === "GET" && /^\/blog\/edit\/[a-z0-9-]+$/.test(p)) {
    return new Response(null, { status: 307, headers: { Location: `${p}/` } });
  }

  // Client scripts
  if (method === "GET" && p === "/blog/drafts/client.js") return js(DRAFTS_CLIENT_JS);
  if (method === "GET" && p === "/blog/edit/client.js") return js(EDITOR_CLIENT_JS);

  // Drafts dashboard
  if (method === "GET" && p === "/blog/drafts/") {
    const posts = listLocalPosts(postsDir);
    return html(200, renderDraftsPage({ mode: "local", posts }));
  }

  // Editor page: /blog/edit/<slug>/
  const editMatch = /^\/blog\/edit\/([a-z0-9-]+)\/$/.exec(p);
  if (method === "GET" && editMatch) {
    const slug = editMatch[1];
    if (!isValidSlug(slug)) return html(400, "Invalid slug");
    const file = path.join(postsDir, slug, "index.md");
    if (!fs.existsSync(file)) return html(404, "Draft not found");
    const source = fs.readFileSync(file, "utf8");
    return html(
      200,
      renderEditorPage({
        mode: "local",
        slug,
        source,
        sha: sha256(source),
        assetBase: `/blog/api/asset/${encodeURIComponent(slug)}/`,
        publishedUrl: `${url.origin}/blog/${encodeURIComponent(slug)}/`,
      }),
    );
  }

  // API: list posts
  if (method === "GET" && p === "/blog/api/posts") {
    return json(200, { mode: "local", posts: listLocalPosts(postsDir) });
  }

  // API: create draft
  if (method === "POST" && p === "/blog/api/posts") {
    if (!isSameOriginWrite(request, url)) return json(403, { error: "Cross-origin write refused" });
    let body: { title?: unknown; slug?: string; tags?: unknown } | null; // what the request is taken for
    try {
      body = await request.json() as typeof body;
    } catch {
      return json(400, { error: "Body must be JSON" });
    }
    const title = String(body?.title ?? "").trim();
    const slug = slugify(body?.slug || title);
    const tags = Array.isArray(body?.tags) ? body.tags.map((t) => String(t).trim()).filter(Boolean) : ["voxelwright"];
    if (!title || !isValidSlug(slug)) return json(422, { error: "Title and valid lowercase slug are required" });
    const dir = path.join(postsDir, slug);
    const file = path.join(dir, "index.md");
    if (fs.existsSync(file)) return json(409, { error: `A post named "${slug}" already exists` });
    const today = new Date().toISOString().slice(0, 10);
    const source = newDraftTemplate({ title, date: today, tags });
    fs.mkdirSync(dir, { recursive: true });
    atomicWrite(file, source);
    return json(201, { slug, sha: sha256(source) });
  }

  // API: render preview blocks from raw Markdown
  const previewMatch = /^\/blog\/api\/preview-blocks\/([a-z0-9-]+)$/.exec(p);
  if (method === "POST" && previewMatch) {
    if (!isSameOriginWrite(request, url)) return json(403, { error: "Cross-origin request refused" });
    const slug = previewMatch[1];
    const source = await request.text();
    const parsed = parseFrontMatter(source);
    const data = parsed.data || {};
    const { html: bodyHtml, scripts } = renderEditorBody(parsed.body, {
      assetBase: `/blog/api/asset/${encodeURIComponent(slug)}/`,
    });
    return json(200, {
      title: data.title || "",
      date: data.date || "",
      summary: data.summary || "",
      tags: Array.isArray(data.tags) ? data.tags : [],
      draft: data.draft !== false,
      html: bodyHtml,
      scripts,
    });
  }

  // API: draft assets (/blog/api/asset/<slug>/<relpath>)
  const assetMatch = /^\/blog\/api\/asset\/([a-z0-9-]+)\/(.+)$/.exec(p);
  if (method === "GET" && assetMatch) {
    const slug = assetMatch[1];
    const rel = decodeURIComponent(assetMatch[2]);
    if (!isValidSlug(slug) || rel.includes("..") || rel.includes("\\") || rel.startsWith("/") || rel === "index.md") {
      return json(400, { error: "Invalid asset path" });
    }
    const ext = path.extname(rel).toLowerCase();
    const type = ASSET_TYPES[ext];
    if (!type) return json(403, { error: "Unsupported asset type" });
    const baseDir = path.resolve(postsDir, slug);
    const full = path.resolve(baseDir, rel);
    if (!full.startsWith(baseDir + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return json(404, { error: "Asset not found" });
    }
    return new Response(fs.readFileSync(full), {
      status: 200,
      headers: {
        ...editorSecurityHeaders(type),
        "Cache-Control": "private, max-age=60",
      },
    });
  }

  // API: read or save a post (/blog/api/post/<slug>)
  const postMatch = /^\/blog\/api\/post\/([a-z0-9-]+)$/.exec(p);
  if (postMatch) {
    const slug = postMatch[1];
    if (!isValidSlug(slug)) return json(400, { error: "Invalid slug" });
    const file = path.join(postsDir, slug, "index.md");
    if (!fs.existsSync(file)) return json(404, { error: "Post not found" });
    if (method === "GET") {
      const source = fs.readFileSync(file, "utf8");
      return json(200, { slug, source, sha: sha256(source) });
    }
    if (method === "PUT") {
      if (!isSameOriginWrite(request, url)) return json(403, { error: "Cross-origin write refused" });
      const base = String(request.headers.get("If-Match") || "").trim();
      if (!base) return json(428, { error: "If-Match SHA header is required" });
      const current = fs.readFileSync(file, "utf8");
      const currentSha = sha256(current);
      if (base !== currentSha) {
        return json(409, { error: "Post changed on disk since you opened it", sha: currentSha });
      }
      const next = await request.text();
      if (next === current) return json(200, { slug, sha: currentSha, unchanged: true });
      const checked = validatePostSource(next);
      if (!checked.ok) return json(422, { errors: checked.errors, error: checked.errors.join("; ") });
      atomicWrite(file, next);
      return json(200, { slug, sha: sha256(next) });
    }
    return json(405, { error: "Method not allowed" });
  }

  // API: publish / unpublish (/blog/api/post/<slug>/publish or /unpublish)
  const pubMatch = /^\/blog\/api\/post\/([a-z0-9-]+)\/(publish|unpublish)$/.exec(p);
  if (method === "POST" && pubMatch) {
    if (!isSameOriginWrite(request, url)) return json(403, { error: "Cross-origin write refused" });
    const [, slug, action] = pubMatch;
    if (!isValidSlug(slug)) return json(400, { error: "Invalid slug" });
    const file = path.join(postsDir, slug, "index.md");
    if (!fs.existsSync(file)) return json(404, { error: "Post not found" });
    let body: { sha?: string; source?: unknown } | null; // what the request is taken for
    try {
      body = await request.json() as typeof body;
    } catch {
      return json(400, { error: "Body must be JSON" });
    }
    const current = fs.readFileSync(file, "utf8");
    const currentSha = sha256(current);
    const base = String(request.headers.get("If-Match") || body?.sha || "").trim();
    if (!base) return json(428, { error: "Base SHA is required" });
    if (base !== currentSha) {
      return json(409, { error: "Post changed on disk since you opened it", sha: currentSha });
    }
    const targetDraft = action === "unpublish";
    const updated = setDraftFlag(typeof body?.source === "string" ? body.source : current, targetDraft);
    if (!updated.ok) return json(422, { errors: updated.errors, error: updated.errors.join("; ") });
    atomicWrite(file, updated.source);
    return json(200, {
      ok: true,
      slug,
      draft: targetDraft,
      sha: sha256(updated.source),
      source: updated.source,
      url: `${url.origin}/blog/${encodeURIComponent(slug)}/`,
      deployTriggered: false,
    });
  }

  return json(404, { error: "Not found" });
}
