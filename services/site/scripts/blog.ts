// npm run blog: how an agent writes posts. It reads and writes working copies in the post store
// (services/deploy/blog-store.mjs) over the site's own API; publishing is the owner's, in the editor.
//
//   npm run blog -- list
//   npm run blog -- new "Title" [--slug my-post]      starts a draft and brings it into posts/<slug>/
//   npm run blog -- pull <slug>                       brings a post's working copy and files into posts/<slug>/
//   npm run blog -- push <slug>                       saves posts/<slug>/ as the working copy
//   npm run blog -- export <folder>                   every post, drafts too, with files and the published version
//
// Signs in with a service token of Cloudflare Access: BLOG_ACCESS_CLIENT_ID and BLOG_ACCESS_CLIENT_SECRET.
// BLOG_ORIGIN names another site than https://zahynailo.dev. posts/ is ignored by git: this repository is public.
import { createHash, type BinaryLike } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { extensionOf, isPostFile } from "../lib/editor/files.ts";
import { isValidSlug, validatePostSource } from "../lib/editor/markdown.ts";

export interface BlogClientOptions {
  origin: string;
  id: string;
  secret: string;
  fetchImpl?: typeof fetch;
}

export interface BlogPostSummary {
  slug: string;
  title: string;
  draft?: boolean;
  edited?: boolean;
}

export interface BlogPost {
  slug: string;
  title: string;
  source: string;
  sha: string;
  files: Record<string, string>;
  live?: string;
  edited?: boolean;
}

export interface BlogRevision {
  source: string;
  files: Record<string, string>;
}

interface CallOptions {
  from?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
}

const NOTE = ".blog.json"; // the revision a folder was pulled at
const sha256 = (bytes: NonSharedBuffer | BinaryLike) => createHash("sha256").update(bytes).digest("hex");
const encode = (name: string) => name.split("/").map(encodeURIComponent).join("/");

export function createClient({ origin, id, secret, fetchImpl = fetch }: BlogClientOptions) {
  async function call(method: string, at: string | undefined, { from, headers, body }: CallOptions = {}) {
    const res = await fetchImpl(`${origin}/blog/api/${at}`, {
      method, body, redirect: "manual",
      headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret, "X-VW-Blog-Editor": "1", ...(from ? { "If-Match": from } : {}), ...headers },
    });
    if (res.ok) return res;
    if (res.status >= 300 && res.status < 400) throw new Error("Cloudflare Access did not take the service token (it asked for a sign-in).");
    const said: { error?: string } = await res.json().catch(() => ({}));
    throw Object.assign(new Error(said.error ?? `${method} ${at} answered ${res.status}`), { status: res.status });
  }
  // Taken as the site blog API's JSON response shape.
  const json = async <T>(...args: Parameters<typeof call>): Promise<T> => (await call(...args)).json();
  const file = async (slug: string, name: string, revision?: string) => Buffer.from(await (await call("GET", `asset/${slug}/${encode(name)}${revision ? `?revision=${revision}` : ""}`)).arrayBuffer());

  /** Brings files into a folder, leaving out those already there. */
  async function bring(dir: string, slug: string, files: Record<string, string>, revision?: string) {
    for (const [name, sha] of Object.entries(files)) {
      const at = path.join(dir, name);
      if (!isPostFile(name)) throw new Error(`${slug}: refused the file name ${JSON.stringify(name)}`);
      if (fs.existsSync(at) && sha256(fs.readFileSync(at)) === sha) continue;
      const bytes = await file(slug, name, revision);
      if (sha256(bytes) !== sha) throw new Error(`${slug}/${name} arrived damaged. Try again.`);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, bytes);
    }
  }
  const filesIn = (dir: string, rel = ""): string[] => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.name.startsWith(".") ? [] : e.isDirectory() ? filesIn(dir, `${rel}${e.name}/`) : [rel + e.name])).filter((n) => n !== "index.md");
  const read = (dir: string, name: string) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), "utf8") : null);

  const client = {
    list: async () => (await json<{ posts: BlogPostSummary[] }>("GET", "posts")).posts,

    async create(title: string, slug: string | undefined) {
      return json<{ slug: string; sha: string }>("POST", "posts", { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, slug }) });
    },

    /** Refuses to write over Markdown changed here since the last pull, unless `force`. */
    async pull(slug: string, dir: string, { force = false }: { force?: boolean } = {}) {
      const post = await json<BlogPost>("GET", `post/${slug}`);
      // Taken as the local .blog.json revision note written by pull/push.
      const mine = read(dir, "index.md"), note: { source?: string; revision?: string } = JSON.parse(read(dir, NOTE) ?? "{}");
      if (!force && mine !== null && mine !== post.source && sha256(mine) !== note.source) throw new Error(`${dir}/index.md has changes that were not pushed. Push them, or pull with --force to lose them.`);
      fs.mkdirSync(dir, { recursive: true });
      await bring(dir, slug, post.files);
      fs.writeFileSync(path.join(dir, "index.md"), post.source);
      fs.writeFileSync(path.join(dir, NOTE), JSON.stringify({ revision: post.sha, source: sha256(post.source) }));
      return post;
    },

    /** Saves a folder as the post's working copy, starting the post when there is none. Files are only added or replaced. */
    async push(slug: string, dir: string) {
      if (!isValidSlug(slug)) throw new Error(`"${slug}" is not a name a post can have (a-z, 0-9, hyphens).`);
      const source = read(dir, "index.md");
      if (source === null) throw new Error(`${dir}/index.md is not there.`);
      const checked = validatePostSource(source);
      if (!checked.ok) throw new Error(checked.errors.join("; "));
      const files = filesIn(dir), odd = files.filter((n) => !isPostFile(n));
      if (odd.length) throw new Error(`A post cannot have: ${odd.join(", ")}`);
      let there: { files: Record<string, string>; sha: string } | null = null;
      try { there = await json<BlogPost>("GET", `post/${slug}`); } catch (err) { if ((err as { status?: number }).status !== 404) throw err; }
      let from: string | undefined = JSON.parse(read(dir, NOTE) ?? "{}").revision;
      if (!there) {
        from = (await client.create(checked.data!.title, slug)).sha;
        there = { files: {}, sha: from };
      }
      if (from !== there.sha) throw new Error(`${slug} was saved somewhere else since this folder was pulled. Pull it into another folder and bring your changes over.`);
      const sent: string[] = [];
      for (const name of files) {
        const bytes = fs.readFileSync(path.join(dir, name)), sha = sha256(bytes);
        if (there.files[name] === sha) continue;
        if (extensionOf(name) === ".js") throw new Error(`${name}: a script runs with the owner signed in, so only the owner can add one (Files, in the editor).`);
        await call("PUT", `asset/${slug}/${encode(name)}`, { headers: { "X-Content-SHA256": sha }, body: bytes });
        sent.push(name);
      }
      const saved = await json<{ sha: string; edited?: boolean }>("PUT", `post/${slug}`, { from, headers: { "Content-Type": "text/markdown" }, body: source });
      const now = await json<BlogPost>("GET", `post/${slug}`);
      fs.writeFileSync(path.join(dir, NOTE), JSON.stringify({ revision: saved.sha, source: sha256(source) }));
      return { ...saved, sent, extra: Object.keys(now.files).filter((n) => !files.includes(n)) };
    },

    /** A folder with everything: <slug>/index.md is the working copy, <slug>/published.md what readers see when it differs. */
    async export(dir: string) {
      const posts = await client.list();
      for (const { slug } of posts) {
        const post = await json<BlogPost>("GET", `post/${slug}`), at = path.join(dir, slug);
        fs.mkdirSync(at, { recursive: true });
        await bring(at, slug, post.files);
        fs.writeFileSync(path.join(at, "index.md"), post.source);
        if (post.live && post.live !== post.sha) {
          const live = await json<BlogRevision>("GET", `post/${slug}/revision/${post.live}`);
          await bring(path.join(at, "published"), slug, live.files, post.live);
          fs.mkdirSync(path.join(at, "published"), { recursive: true });
          fs.writeFileSync(path.join(at, "published", "index.md"), live.source);
        }
      }
      return posts.length;
    },
  };
  return client;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2), flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? null : args.splice(i, 2)[1]; };
  const slugFlag = flag("--slug"), force = args.includes("--force"), [verb, what] = args.filter((a) => a !== "--force");
  const posts = path.resolve(import.meta.dirname, "../posts"), at = (slug: string) => path.join(posts, slug);
  try {
    const { BLOG_ACCESS_CLIENT_ID: id, BLOG_ACCESS_CLIENT_SECRET: secret, BLOG_ORIGIN: origin = "https://zahynailo.dev" } = process.env;
    if (!["list", "new", "pull", "push", "export"].includes(verb) || (verb !== "list" && !what)) throw new Error('Usage: npm run blog -- list | new "Title" [--slug s] | pull <slug> [--force] | push <slug> | export <folder>');
    if (!id || !secret) throw new Error("Set BLOG_ACCESS_CLIENT_ID and BLOG_ACCESS_CLIENT_SECRET (a service token of Cloudflare Access).");
    if (["pull", "push"].includes(verb) && !isValidSlug(what)) throw new Error(`"${what}" is not a post's name.`);
    const blog = createClient({ origin, id, secret });
    if (verb === "list") for (const p of await blog.list()) console.log(`${p.draft ? "draft    " : p.edited ? "edited   " : "published"}  ${p.slug}  ${p.title}`);
    if (verb === "new") { const { slug } = await blog.create(what, slugFlag ?? undefined); await blog.pull(slug, at(slug)); console.log(`Started posts/${slug}/index.md`); }
    if (verb === "pull") { await blog.pull(what, at(what), { force }); console.log(`posts/${what}/ is the working copy`); }
    if (verb === "push") {
      const { edited, sent, extra } = await blog.push(what, at(what));
      console.log(`Saved ${what}${sent.length ? ` with ${sent.join(", ")}` : ""}. ${edited ? "Readers still see the published version until the owner publishes this." : "It is a draft until the owner posts it."}`);
      if (extra.length) console.log(`The post also has ${extra.join(", ")}, not in this folder; the owner can remove files in the editor.`);
    }
    if (verb === "export") console.log(`${await blog.export(path.resolve(what))} posts in ${path.resolve(what)}`);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}
