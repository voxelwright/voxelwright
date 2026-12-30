// npm run dev: build with drafts into .dev/, watch, serve with live reload.
// Serves through `cf dev` (the real Workers runtime, with Markdown negotiation) when it starts;
// otherwise, or with --node, through scripts/serve.ts, which mimics it.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { startServer } from "./serve.ts";
import { personalHomeOn } from "../generator/front.ts";
import { normalizeBase } from "../lib/paths.ts";
import { overlayLanding, viewIn } from "../../deploy/landing.mjs";
import site from "../site.config.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const DEV_DIR = ".dev";
const PORT = Number(process.env.PORT ?? 4321);
const BASE = personalHomeOn(process.env, true) ? "/" : normalizeBase(site.base); // "/" for the personal front page, or the mount when SITE_PERSONAL_HOME=0
const RELOAD_PORT = PORT + 1; // the dev pages listen here (see generator/pages.ts)
const WATCH = ["posts", "static", "generator", "lib", "src", "site.config.mjs"];

// The live city behind "/" (#708, deploy/landing.mjs), where the engine's build has made it (node engine/sf/build.mjs, or
// SITE_LANDING=<its landing/ folder>); SITE_LANDING=0 leaves the page its still.
const LANDING = process.env.SITE_LANDING === "0" ? null : path.resolve(ROOT, process.env.SITE_LANDING ?? "../../engine/dist-sf/landing");
const landed = BASE === "/" && LANDING && viewIn(LANDING);
// (A folder that was asked for and is not one: the still alone would look like a page that has lost its city.)
if (BASE === "/" && LANDING && !landed && process.env.SITE_LANDING) {
  console.error(`SITE_LANDING names ${LANDING}, which holds no live city (view-<hash>.json). Build one and serve it with: npm --prefix services/site run preview`);
  process.exit(1);
}
const rebuild = () => {
  if (spawnSync(process.execPath, ["scripts/build.ts", "--dev"], { cwd: ROOT, stdio: "inherit" }).status !== 0) return false;
  if (landed) overlayLanding(path.join(ROOT, DEV_DIR), LANDING);
  return true;
};
if (BASE === "/" && LANDING && !landed) console.log(`No landing at ${path.relative(ROOT, LANDING)}: "/" is its still alone, with no 3D and no eggs (npm --prefix services/site run preview builds the city and shows it).`);

if (!rebuild()) console.error("First build failed; fix the content and save to retry.");

// Live reload over server-sent events.
const clients = new Set<http.ServerResponse<http.IncomingMessage> & { req: http.IncomingMessage; }>();
http
  .createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*" });
    res.write(": connected\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
  })
  .listen(RELOAD_PORT);

let timer: NodeJS.Timeout;
for (const target of WATCH) {
  fs.watch(path.join(ROOT, target), { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (rebuild()) for (const c of clients) c.write("data: reload\n\n");
    }, 120);
  });
}

let child: import('node:child_process').ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>;
const useNode = process.argv.includes("--node") || !(await startCf());
if (useNode) {
  await startServer({ root: path.join(ROOT, DEV_DIR), port: PORT, postsDir: path.join(ROOT, "posts") });
  console.log(`Serving .dev/ with the Node fallback (negotiation mimicked) at http://localhost:${PORT}${BASE}`);
  console.log(`WYSIWYG blog drafts editor at http://localhost:${PORT}/blog/drafts/`);
}

async function startCf() {
  const bin = path.join(ROOT, "node_modules", ".bin", "cf");
  if (!fs.existsSync(bin)) return false;
  child = spawn(bin, ["dev", "--mode", "development", "--port", String(PORT)], {
    cwd: ROOT,
    env: { ...process.env, SITE_ASSETS_DIR: DEV_DIR },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (!ok) child.kill();
      resolve(ok);
    };
    const timeout = setTimeout(() => done(false), 60_000);
    const onData = (chunk: string | Uint8Array<ArrayBufferLike>) => {
      process.stdout.write(chunk);
      if (/Ready on http/.test(String(chunk))) {
        console.log(`Serving .dev/ through cf dev (Workers runtime, negotiation on) at http://localhost:${PORT}${BASE}`);
        done(true);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", () => done(false));
  });
}

const stop = () => {
  child?.kill();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
