// Checks moving between pages in real browsers: the view transitions run and carry the bar and the
// title, a page prepared ahead takes up the finish chosen meanwhile, Back returns the title to its
// card, and WebKit just navigates.
//
//   PLAYWRIGHT=<path to playwright> node scripts/check-transitions.ts [--city]
//
// It builds its own copy of the site with drafts (so the blog has posts to open), mounted as it
// ships, and serves it with scripts/serve.ts, which sends the platform's own cache headers. OUT
// (default .shots/transitions) receives a frame strip of blog → post. With --city it goes on to the
// standalone 3D landing, which only a site that owns its origin has (base "/"): that part needs a GPU.
//
// The browsers are driven in different ways:
//   1. Prerendering. Chrome turns prerendering off for a page that a driver attaches to directly
//      ("PrerenderingDisabledByDevTools"), which is how Playwright attaches. So this part starts
//      Chrome itself (CHROME, else the Chromium or Chrome found) and speaks to it over the DevTools
//      protocol through the tab, which leaves prerendering on.
//   2. Ordinary loads, Back, reduced motion and the film, in Playwright. Playwright starts Chrome
//      with --disable-back-forward-cache, which is dropped here, and a page restored from that
//      cache fires no load event, so Back waits for the commit.
//   3. WebKit, in Playwright, when it is installed: links must simply work.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright";
import { build } from "../generator/build.ts";
import { startServer } from "./serve.ts";

interface TransitionReveal {
  vt: boolean;
  ran: boolean | null;
  types?: string[];
  parts?: string[];
}

interface MovesLog {
  url: string;
  prerendered: boolean;
  activationStart: number | null;
  deliveryType: string | null;
  gpuWhilePrerendering: number;
  shows: { persisted: boolean }[];
  reveals: TransitionReveal[];
}

declare global {
  interface Window {
    __moves?: MovesLog;
    __seek?: (ms: CSSNumberish | null) => Promise<number>;
    __release?: () => void;
  }
  interface Document {
    prerendering?: boolean;
  }
  interface AnimationEffect {
    pseudoElement?: string | null;
  }
}

const require = createRequire(import.meta.url);
const { chromium, webkit } = require(process.env.PLAYWRIGHT ?? "playwright") as typeof import("playwright");
const ROOT = path.resolve(import.meta.dirname, "..");
const out = path.resolve(ROOT, process.env.OUT ?? ".shots/transitions");
fs.mkdirSync(out, { recursive: true });

const CHROME = [process.env.CHROME, "/usr/bin/chromium", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((exe) => exe && fs.existsSync(exe));
const config = (await import("../site.config.mjs")).default;
const sites: string[] = [], servers: import('node:http').Server<typeof import('node:http').IncomingMessage, typeof import('node:http').ServerResponse>[] = [];
async function serveBuilt(mount: string) {
  const site = fs.mkdtempSync(path.join(os.tmpdir(), "site-transitions-"));
  sites.push(site);
  await build({ outDir: site, drafts: true, dev: false, site: { ...config, base: mount } });
  const server = await startServer({ root: site, port: 0, host: "127.0.0.1" });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
let base: string;
const POST = "/blog/kitchen-sink/";
const CARD = `.note-title > a[href="${POST}"]`;
const CITY_LINK = '.site-bar a[href="/"]'; // the Blog's way back to "/"
const errors: string[] = [];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isCity = (u: string | URL) => { try { return new URL(u).pathname === "/"; } catch { return false; } };
// Light graphics, so the city starts quickly beside other work on the machine.
const GRAPHICS = JSON.stringify({ preset: "low", scale: 0.5, dynamic: false, target: 30 });
// The quality check starts above the lowest preset, so a lowering would show.
const MEDIUM = JSON.stringify({ preset: "medium", scale: 0.5, dynamic: false, target: 30 });

// Runs in every document before its own scripts: how it was reached, every transition it takes
// part in, and any GPU adapter asked for while it is still prerendering.
function recorder() {
  if (location.protocol === "about:") return;
  const nav = () => performance.getEntriesByType("navigation")[0] as (PerformanceNavigationTiming & { activationStart?: number; deliveryType?: string }) | undefined;
  const log = (window.__moves = {
    url: location.href,
    prerendered: document.prerendering === true,
    activationStart: null as number | null,
    deliveryType: null as string | null,
    gpuWhilePrerendering: 0,
    shows: [] as { persisted: boolean }[],
    reveals: [] as TransitionReveal[],
  });
  const done = () => { log.activationStart = nav()?.activationStart ?? 0; log.deliveryType = nav()?.deliveryType ?? ""; };
  if (document.prerendering) document.addEventListener("prerenderingchange", done, { once: true });
  else done();
  if (navigator.gpu) {
    const ask = navigator.gpu.requestAdapter.bind(navigator.gpu);
    navigator.gpu.requestAdapter = (...a) => { if (document.prerendering) log.gpuWhilePrerendering++; return ask(...a); };
  }
  addEventListener("pageshow", (e) => log.shows.push({ persisted: e.persisted }));
  addEventListener("pagereveal", (e) => {
    const entry: TransitionReveal = { vt: !!e.viewTransition, ran: null };
    log.reveals.push(entry);
    sessionStorage.setItem("check-transitions-reveals", String(1 + Number(sessionStorage.getItem("check-transitions-reveals"))));
    e.viewTransition?.ready.then(
      () => {
        entry.ran = true;
        entry.types = [...(e.viewTransition!.types ?? [])];
        entry.parts = document.getAnimations().map((a) => a.effect?.pseudoElement).filter(Boolean) as string[];
        // filming: hold the transition so it can be shown at exact moments
        if (sessionStorage.getItem("check-transitions-film")) {
          const held = document.getAnimations().filter((a) => a.effect?.pseudoElement?.startsWith("::view-transition"));
          for (const a of held) a.pause();
          window.__seek = (ms: CSSNumberish | null) => {
            for (const a of held) a.currentTime = ms;
            return new Promise<number>((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          };
          window.__release = () => { for (const a of held) a.play(); };
        }
      },
      () => { entry.ran = false; },
    );
  });
}
const settled = "(() => { const r = window.__moves?.reveals.at(-1); return !!r && (!r.vt || r.ran !== null); })()";
const has = (reveal: TransitionReveal, ...parts: string[]) => parts.every((p) => reveal.parts?.includes(p));
const TITLE = ["::view-transition-old(page-title)", "::view-transition-new(page-title)"];
const BAR = ["::view-transition-old(site-bar)", "::view-transition-new(site-bar)"];

// ---------------------------------------------------------------------------------------------
// 1. Prerendering, through the tab.

interface CdpTargetInfo {
  targetId: string;
  type: string;
}

interface CdpEvent {
  method: string;
  params: {
    targetInfo?: CdpTargetInfo;
    sessionId?: string;
    ruleSet?: { errorType?: string };
    key?: { url: string };
    status?: string;
    prerenderStatus?: string;
  };
}

interface CdpReply {
  id?: number;
  error?: { message: string };
  result?: unknown;
}

async function chromeOverTab() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-transitions-"));
  const proc = spawn(CHROME!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--enable-unsafe-webgpu", "--window-size=1280,800", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const url = await new Promise<string>((resolve, reject) => {
    let text = "";
    proc.stderr.on("data", (d: Buffer | string) => { text += d; const m = text.match(/DevTools listening on (ws:\/\/\S+)/); if (m) resolve(m[1]); });
    proc.on("exit", () => reject(new Error("Chrome exited: " + text)));
  });
  const ws = new WebSocket(url);
  await new Promise((r) => ws.addEventListener("open", r));
  let id = 0;
  const pending = new Map<number, (d: CdpReply) => void>(), pages = new Map<string, CdpTargetInfo>(), events: CdpEvent[] = [];
  const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> => new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, (d) => (d.error ? reject(new Error(`${method}: ${d.error.message}`)) : resolve(d.result as T)));
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  ws.addEventListener("message", async ({ data }) => {
    // Taken as a JSON-RPC reply or event from Chrome DevTools Protocol.
    const d = JSON.parse(data) as CdpReply & CdpEvent;
    if (d.id) return pending.get(d.id)?.(d), pending.delete(d.id);
    events.push(d);
    if (d.method === "Target.attachedToTarget" && d.params.targetInfo!.type === "page") {
      const s = d.params.sessionId!;
      pages.set(s, d.params.targetInfo!);
      // every page in the tab, prerendered ones included, gets the recorder before it runs
      // (sent together: a target waiting for its debugger may answer none until it runs)
      await Promise.all([
        send("Page.enable", {}, s),
        send("Page.addScriptToEvaluateOnNewDocument", { source: `(${recorder})()` }, s),
        send("Preload.enable", {}, s),
        send("Runtime.runIfWaitingForDebugger", {}, s),
      ].map((p) => p.catch(() => {})));
    }
    if (d.method === "Target.detachedFromTarget") pages.delete(d.params.sessionId!);
  });
  const { targetInfos } = await send<{ targetInfos: CdpTargetInfo[] }>("Target.getTargets", { filter: [{ type: "tab" }] });
  const { sessionId: tab } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId: targetInfos[0].targetId, flatten: true });
  await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, tab);
  while (!pages.size) await wait(50);

  const evaluate = async (s: string, expression: string) => (await send<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, s)).result?.value;
  // the page the tab shows: not one still prerendering, not one waiting in the back/forward cache
  async function shown() {
    for (const s of pages.keys()) {
      if (await evaluate(s, "!document.prerendering && document.visibilityState === 'visible'").catch(() => false)) return s;
    }
    return null;
  }
  async function until(expression: string, ms = 10000, what: string = expression) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const s = await shown();
      if (s && (await evaluate(s, expression).catch(() => false))) return s;
      await wait(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  }
  const at = async (selector: string): Promise<[number, number] | null> => {
    const s = (await shown())!;
    return evaluate(s, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); el?.scrollIntoView({ block: "nearest", behavior: "instant" }); const r = el?.getBoundingClientRect(); return r && r.width ? [r.x + r.width / 2, r.y + r.height / 2] : null; })()`) as Promise<[number, number] | null>;
  };
  const mouse = async (type: string, [x, y]: [number, number]) => send("Input.dispatchMouseEvent", {
    type, x, y, button: type === "mouseMoved" ? "none" : "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1,
  }, (await shown())!);
  return {
    events, evaluate, shown, until, at,
    async go(href: string) { await send("Page.navigate", { url: href }, (await shown())!); },
    async hover(selector: string, ms: number) { const p = await at(selector); assert.ok(p, `${selector} is on screen`); await mouse("mouseMoved", p); await wait(ms); return p; },
    async click(p: [number, number]) { await mouse("mouseMoved", p); await mouse("mousePressed", p); await mouse("mouseReleased", p); },
    async moves() { return evaluate((await shown())!, "window.__moves") as Promise<MovesLog>; },
    async setup(script: string) { for (const s of pages.keys()) await evaluate(s, script); },
    async close() { proc.kill(); await wait(200); fs.rmSync(profile, { recursive: true, force: true }); },
  };
}

type ChromeTab = Awaited<ReturnType<typeof chromeOverTab>>;
const attemptsOf = (tab: ChromeTab) => (kind: string) => tab.events.filter((e) => e.method === `Preload.${kind}StatusUpdated`).map((e) => ({ url: e.params.key!.url, status: e.params.status!, why: e.params.prerenderStatus }));

async function blogPrerendering() {
  const tab = await chromeOverTab();
  try {
    const attempts = attemptsOf(tab);
    for (const route of ["/blog/", "/blog/tags/", "/blog/about/", "/blog/fittings/", POST]) {
      const html = await (await fetch(base + route)).text();
      const rules = [...html.matchAll(/<script type="speculationrules">([\s\S]*?)<\/script>/g)];
      assert.equal(rules.length, 1, `${route} has one set of speculation rules`);
      const parsed = JSON.parse(rules[0][1]);
      assert.ok(parsed.prerender?.length && parsed.prefetch?.length, `${route}: prerender and prefetch rules`);
    }
    await tab.go(base + "/blog/");
    await tab.until("location.pathname === '/blog/' && document.readyState === 'complete'");
    const ruleSets = () => tab.events.filter((e) => e.method === "Preload.ruleSetUpdated");
    for (let t = 0; t < 50 && !ruleSets().length; t++) await wait(100);
    assert.ok(ruleSets().length && ruleSets().every((e) => !e.params.ruleSet!.errorType), "Chrome accepts the rules");

    // a rest on a card prerenders its post; a finish is chosen while it waits; the post arrives in it
    const ready = (u: string) => attempts("prerender").some((a: { url: string; status: string }) => a.url === u && a.status === "Ready");
    const row = (await tab.hover(CARD, 300))!;
    for (let t = 0; t < 100 && !ready(base + POST); t++) await wait(100);
    assert.ok(ready(base + POST), `the post is prerendered from its card: ${JSON.stringify(attempts("prerender"))}`);
    await tab.evaluate((await tab.shown())!, `document.querySelector('[data-finish][value="atomic-purple"]').click()`);
    const purple = "document.body.dataset.vxEnclosure === 'purple-poly'";
    await tab.until(purple, 2000, "Atomic Purple on the list");
    await tab.click(row);
    await tab.until(`location.pathname === '${POST}' && ${settled}`, 5000, "the post");
    const log = await tab.moves();
    assert.ok(log.activationStart! > 0, "the post shown is the prerendered one, prepared before the press");
    assert.ok(await tab.evaluate((await tab.shown())!, purple), "and it arrives in the finish chosen meanwhile");
    assert.equal(log.gpuWhilePrerendering, 0, "the prerendered post asked for no GPU adapter before it was shown");
    const reveal = log.reveals.at(-1)!;
    assert.equal(reveal.ran, true, "list → prerendered post runs a view transition");
    assert.ok(has(reveal, ...TITLE, ...BAR), "the card's title travels into the post title and the bar is held");
    console.log(`chrome, prerendering: the post is prerendered from its card, shown with a transition, in the finish chosen meanwhile, and asked for no GPU before (${attempts("prerender").length} prerender updates)`);
  } finally {
    await tab.close();
  }
}

async function cityPrerendering() {
  const tab = await chromeOverTab();
  try {
    const attempts = attemptsOf(tab);
    await tab.go(base + "/blog/");
    await tab.until("location.pathname === '/blog/'");
    await tab.setup(`localStorage.setItem("village.graphics", ${JSON.stringify(GRAPHICS)}); localStorage.setItem("support-button-muted", "1")`);

    // the city at medium quality: first a rest away from the signs (the control), then a rest on
    // the BLOG sign; the Blog is prerendered and the city keeps its quality
    await tab.setup(`localStorage.setItem("village.graphics", ${JSON.stringify(MEDIUM)})`);
    await tab.go(base + "/");
    await tab.until("!!document.querySelector('.overlook[data-live]')", 30000, "the live city");
    const preset = "document.querySelector('.display-settings [name=preset]').value";
    await tab.hover(".park-view", 100);
    await wait(2500);
    const control = await tab.evaluate((await tab.shown())!, preset);
    await tab.until("!!document.querySelector('.park-sign a[data-sign=blog][data-hit]')", 5000, "the BLOG sign");
    const sign = (await tab.hover(".park-sign a[data-sign=blog][data-hit]", 300))!;
    const ready = (u: string) => attempts("prerender").some((a: { url: string; status: string }) => a.url === u && a.status === "Ready");
    for (let t = 0; t < 100 && !ready(base + "/blog/"); t++) await wait(100);
    assert.ok(ready(base + "/blog/"), `the Blog is prerendered from the city sign: ${JSON.stringify(attempts("prerender"))}`);
    await wait(1000);
    const after = await tab.evaluate((await tab.shown())!, preset);
    assert.equal(after, control, "a prerender started from the city does not lower its quality");
    await tab.click(sign);
    await tab.until(`location.pathname === '/blog/' && ${settled}`, 5000, "the Blog after the flight");
    let log = await tab.moves();
    assert.ok(log.activationStart! > 0, "the Blog shown is the prerendered one");
    assert.equal(log.gpuWhilePrerendering, 0, "the prerendered Blog opened no GPU adapter before it was shown");
    let reveal = log.reveals.at(-1)!;
    assert.equal(reveal.ran, true, "city → prerendered Blog runs a view transition");
    assert.ok(reveal.types!.includes("from-city") && has(reveal, ...TITLE), "the sign travels into the Blog title");

    // Back: the city from the back/forward cache, at once
    await tab.evaluate((await tab.shown())!, "history.back()");
    await tab.until("location.pathname === '/' && window.__moves.shows.at(-1)?.persisted === true", 5000, "the city restored from the back/forward cache");
    log = await tab.moves();
    assert.ok(log.reveals.at(-1)!.ran !== true, "Back to the city plays no transition");
    await tab.until("!!document.querySelector('.overlook[data-live]')", 2000, "the city still live");

    assert.equal((await fetch(base + "/voxelmorphism/")).status, 404, "the removed page answers 404");
    assert.equal(await tab.evaluate((await tab.shown())!, "document.querySelectorAll('a[href*=\"voxelmorphism/\"]').length"), 0, "no sign leads to it");

    // a rest on the Blog's way home, then the city: prefetched, never prerendered
    await tab.go(base + "/blog/");
    await tab.until("location.pathname === '/blog/' && document.readyState === 'complete'");
    await tab.hover(CITY_LINK, 1200);
    await tab.click((await tab.at(CITY_LINK))!);
    await tab.until("location.pathname === '/'", 5000, "the city");
    log = await tab.moves();
    assert.equal(log.prerendered, false, "the city never starts prerendered");
    assert.equal(log.activationStart, 0, "the city is not activated from a prerender");
    assert.equal(log.deliveryType, "navigational-prefetch", "the city's page arrives from the prefetch");
    assert.ok(!attempts("prerender").some((a: { url: string | URL }) => isCity(a.url)), "no prerender of the city was ever attempted");
    assert.ok(attempts("prefetch").some((a: { url: string | URL }) => isCity(a.url)), "the city is prefetched instead");
    console.log(`city, prerendering: the Blog is prerendered from its sign and shown with a transition, no GPU before shown, the city's quality held (${control}); city prefetched only (${attempts("prerender").length} prerender, ${attempts("prefetch").length} prefetch updates)`);
  } finally {
    await tab.close();
  }
}

// ---------------------------------------------------------------------------------------------
// 2. Ordinary loads in Playwright: the transitions, Back, reduced motion and the film.

// The reveal of the page just reached. A page back from the cache still holds its earlier ones, so
// this waits until the tab has had one more than when it was last asked.
const seen = new WeakMap<Page, number>();
async function lastReveal(page: Page): Promise<TransitionReveal> {
  const count = await (await page.waitForFunction((had: number) => {
    const n = Number(sessionStorage.getItem("check-transitions-reveals"));
    return n > had && n;
  }, seen.get(page) ?? 1, { timeout: 5000 })).jsonValue() as number;
  seen.set(page, count);
  await page.waitForFunction(settled, null, { timeout: 5000 });
  return page.evaluate(() => window.__moves!.reveals.at(-1)!);
}

// While a transition plays it lies over the page, and a driver that finds its target covered scrolls about to reach it.
const arrived = (page: Page) => page.waitForFunction(() => !document.getAnimations().some((a) => a.effect?.pseudoElement?.startsWith("::view-transition")));

// A move filmed at exact moments: the next page's transition is held as it starts, then shown
// at each time in `times` (ms), and the stills are kept one by one and as one strip.
async function film(page: Page, name: string, act: () => Promise<void>, times = [0, 40, 80, 120, 160, 200, 240, 280, 320, 380, 440, 520]) {
  const dir = path.join(out, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const files = [path.join(dir, "before.png")];
  await arrived(page);
  await page.screenshot({ path: files[0] });
  await page.evaluate(() => sessionStorage.setItem("check-transitions-film", "1"));
  await act();
  await page.waitForFunction(() => typeof window.__seek === "function", null, { timeout: 5000 });
  for (const t of times) {
    await page.evaluate((t: number) => window.__seek!(t), t);
    const file = path.join(dir, `${String(t).padStart(4, "0")}ms.png`);
    await page.screenshot({ path: file });
    files.push(file);
  }
  await page.evaluate(() => { sessionStorage.removeItem("check-transitions-film"); window.__release!(); });
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "strip-"));
    files.forEach((f, i) => fs.copyFileSync(f, path.join(tmp, `f${String(i).padStart(3, "0")}.png`)));
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", path.join(tmp, "f%03d.png"),
      "-vf", `scale=480:-2,tile=4x${Math.ceil(files.length / 4)}`, "-frames:v", "1", path.join(out, `${name}.jpg`)]);
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch (e) {
    console.log(`(no strip for ${name}: ${(e as Error).message.split("\n")[0]})`);
  }
  return files.length;
}

const launch = () => chromium.launch({ executablePath: CHROME, args: ["--enable-unsafe-webgpu"], ignoreDefaultArgs: ["--disable-back-forward-cache"] });

async function blogLoads() {
  const browser = await launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(recorder);
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(`chrome ${page.url()}: ${e.message}`));
    await page.goto(base + "/blog/");

    // list → post: the card's title grows into the post's, the bar is held
    const frames = await film(page, "blog-to-post", async () => {
      await page.locator(CARD).click();
      await page.waitForURL(base + POST);
    });
    let reveal = await lastReveal(page);
    assert.equal(reveal.ran, true, "list → post runs a view transition");
    assert.ok(has(reveal, ...TITLE, ...BAR), "the card's title travels into the post title and the bar is held");
    await page.screenshot({ path: path.join(out, "post.png") });

    // post → list by Back: the title returns to its card
    const back = async () => {
      await page.goBack({ waitUntil: "commit" });
      await page.waitForURL(base + "/blog/", { waitUntil: "commit" });
      return lastReveal(page);
    };
    reveal = await back();
    assert.equal(reveal.ran, true, "Back to the list runs a view transition");
    assert.ok(has(reveal, ...TITLE), "the title goes back to its card");

    // another post: the first card's name from the way back is gone, so this one runs too
    const other = await page.locator(".note-title > a").evaluateAll((as, post) => as.map((a) => a.getAttribute("href")!).find((h) => h !== post)!, POST);
    await page.locator(`.note-title > a[href="${other}"]`).click();
    await page.waitForURL(base + other);
    reveal = await lastReveal(page);
    assert.ok(reveal.ran && has(reveal, ...TITLE, ...BAR), "a second post after Back carries its title");
    await back();

    // from a post read past its title: the title fades with the page instead of flying in from above,
    // also when the post is left while it is still arriving, as a quick reader does
    await page.locator(CARD).click();
    await page.waitForURL(base + POST);
    await lastReveal(page);
    await page.evaluate(() => window.scrollTo(0, 900));
    await page.keyboard.press("Escape");
    await page.waitForURL(base + "/blog/");
    reveal = await lastReveal(page);
    assert.ok(reveal.ran && !has(reveal, "::view-transition-old(page-title)"), "a title scrolled out of sight is not carried");

    // list → tags → a tag: one lettering into the next
    for (const [link, to] of [['.site-foot a[href="/blog/tags/"]', "/blog/tags/"], ['main a[href^="/blog/tags/"]', null]] as const) {
      const target = (to ?? await page.locator(link).first().getAttribute("href"))!;
      await arrived(page);
      await page.locator(link).first().click();
      await page.waitForURL(base + target);
      reveal = await lastReveal(page);
      assert.ok(reveal.ran && has(reveal, ...TITLE, ...BAR), `${target} takes the title and holds the bar`);
    }
    console.log(`chrome, ordinary loads: transitions run, bar held, title carried by either card and back, nothing carried from out of sight (film: ${frames} stills)`);
    await context.close();

    // reduced motion: one short cross-fade, nothing named, nothing moving
    const calm = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    await calm.addInitScript(recorder);
    const quiet = await calm.newPage();
    quiet.on("pageerror", (e) => errors.push(`chrome ${quiet.url()}: ${e.message}`));
    await quiet.goto(base + "/blog/");
    await quiet.locator(CARD).click();
    await quiet.waitForURL(base + POST);
    reveal = await lastReveal(quiet);
    assert.equal(reveal.ran, true, "reduced motion still cross-fades");
    assert.deepEqual([...new Set(reveal.parts!.filter((p) => p.startsWith("::view-transition")).map((p) => p.match(/\((.*)\)/)![1]))], ["root"], "and moves nothing but the page's fade");
    console.log("chrome, reduced motion: a cross-fade only");
    await calm.close();
  } finally {
    await browser.close();
  }
}

async function cityLoads() {
  const browser = await launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      storageState: { cookies: [], origins: [{ origin: base, localStorage: [{ name: "village.graphics", value: GRAPHICS }, { name: "support-button-muted", value: "1" }] }] },
    });
    await context.addInitScript(recorder);
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(`chrome ${page.url()}: ${e.message}`));

    // city → blog: the pressed sign becomes the Blog's title, the bar settles in
    await page.goto(base + "/");
    await page.locator(".overlook[data-live]").waitFor({ timeout: 30000 });
    const sign = page.locator('.park-sign a[data-sign="blog"][data-hit]');
    const frames = await film(page, "city-to-blog", async () => {
      await sign.click();
      await page.waitForURL(base + "/blog/");
    });
    let reveal = await lastReveal(page);
    assert.equal(reveal.ran, true, "city → blog runs a view transition");
    assert.ok(reveal.types!.includes("from-city"), "it is marked as an arrival from the city");
    assert.ok(has(reveal, ...TITLE), "the sign travels into the Blog title");
    assert.ok(has(reveal, "::view-transition-new(site-bar)") && !has(reveal, "::view-transition-old(site-bar)"), "the bar settles in (the city has none)");
    await page.screenshot({ path: path.join(out, "blog-after-city.png") });

    // Back: the city comes back whole, at once, and its sign works again
    await page.goBack({ waitUntil: "commit" });
    await page.waitForFunction(() => window.__moves?.shows.at(-1)?.persisted === true, null, { timeout: 5000 });
    assert.ok(isCity(page.url()), "Back lands on the city");
    assert.notEqual((await lastReveal(page)).ran, true, "Back to the city plays no transition");
    await page.locator(".overlook[data-live]").waitFor({ timeout: 2000 });
    // a second departure: if the BLOG sign still held its name, two names would skip the move
    await sign.waitFor({ timeout: 5000 });
    await sign.click();
    await page.waitForURL(base + "/blog/");
    reveal = await lastReveal(page);
    assert.ok(reveal.ran && has(reveal, ...TITLE), "and a second, by the same sign");

    // the Blog's way home: the page fades into the city
    await page.locator(CITY_LINK).first().click();
    await page.waitForURL(base + "/");
    reveal = await lastReveal(page);
    assert.ok(reveal.ran && reveal.types!.includes("to-city"), "into the city by a link fades");
    console.log(`city, ordinary loads: the sign travels, Back restores the city from the back/forward cache (film: ${frames} stills)`);
    await context.close();
  } finally {
    await browser.close();
  }
}

// ---------------------------------------------------------------------------------------------
// 3. WebKit: the links simply work, and the head's script throws nothing.

async function inWebKit() {
  if (!fs.existsSync(webkit.executablePath())) return console.log("webkit: not installed here, skipped");
  const browser = await webkit.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(recorder);
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(`webkit ${page.url()}: ${e.message}`));
    await page.goto(base + "/blog/");
    await page.locator(CARD).click();
    await page.waitForURL(base + POST);
    assert.match(await page.locator("h1").innerText(), /\S/);
    const moved = await page.waitForFunction(settled, null, { timeout: 5000 }).then(() => page.evaluate(() => window.__moves!.reveals.at(-1)!), () => null);
    await page.screenshot({ path: path.join(out, "webkit-post.png") });
    await page.goBack();
    await page.waitForURL(base + "/blog/");
    const support = await page.evaluate(() => ({ reveal: "onpagereveal" in window, rules: HTMLScriptElement.supports?.("speculationrules") ?? false }));
    const ran = moved?.ran ? `a transition ran, carrying ${[...new Set(moved.parts!.map((p) => p.match(/\((.*)\)/)![1]))].join(", ")}` : "no transition";
    console.log(`webkit: links navigate; blog → post: ${ran} (pagereveal ${support.reveal ? "supported" : "absent"}, speculation rules ${support.rules ? "supported" : "absent"})`);
  } finally {
    await browser.close();
  }
}

try {
  base = await serveBuilt("/blog/");
  await blogPrerendering();
  await blogLoads();
  await inWebKit();
  if (process.argv.includes("--city")) {
    base = await serveBuilt("/");
    await cityPrerendering();
    await cityLoads();
  }
  assert.deepEqual(errors, [], "no page errors");
  console.log(`transitions: ok (films in ${path.relative(ROOT, out)})`);
} finally {
  for (const server of servers) server.close();
  for (const site of sites) fs.rmSync(site, { recursive: true, force: true });
}
