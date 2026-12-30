// The personal front page as built (#578, #2288): "/", the still with its links over the signs, before any live city; and
// /lite/, the same page as words. The live city over the still is engine/test/landing-front.mjs's.
//
// Usage:
//   node scripts/check-home.ts [--shots <dir>] [--bench]
//
// Fails if:
//   - generator/build.ts defaults to emitting the front page when SITE_PERSONAL_HOME is unset, or leaks front files
//   - npm run build omits the personal front page when SITE_PERSONAL_HOME is unset
//   - any required link is missing, out of order, or points at a private repository
//   - "/" needs a script to show its still and links, or weighs over 16 KB with everything it is drawn with
//   - /lite/ has a script of its own, needs one to show its name, line and links, or weighs over 8 KB
//   - keyboard focus is invisible, contrast fails, or 390 px overflows
//   - any existing /blog/ path disappears or changes when the switch is turned on
//   - left-behind localStorage key `village.ai` survives loading `/` or `/blog/`
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { Browser } from "playwright";
import { build } from "../generator/build.ts";
import { WORLD_URL, BIO } from "../generator/front.ts";
import { shareProblems } from "./check.ts";
import { startServer } from "./serve.ts";
import baseConfig from "../site.config.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(ROOT, "../..");
const require = createRequire(import.meta.url);

function loadPlaywright(): typeof import("playwright") {
  const candidates = [
    process.env.PLAYWRIGHT,
    path.join(REPO_ROOT, "engine/node_modules/playwright"),
    "playwright",
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    try {
      return require(c);
    } catch {}
  }
  throw new Error("Playwright not found. Run `npm ci --prefix engine` or set PLAYWRIGHT=<path>.");
}

function parseArgs(argv: string[]) {
  let shotsDir: string | null = null;
  let bench = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--shots") shotsDir = path.resolve(argv[++i]);
    else if (argv[i] === "--bench") bench = true;
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  return { shotsDir, bench };
}

function manifest(dir: string, rel = "", out = new Map<string, string>()): Map<string, string> {
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const next = path.join(rel, entry.name);
    if (entry.isDirectory()) manifest(dir, next, out);
    else {
      const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, next))).digest("hex");
      out.set(next.split(path.sep).join("/"), hash);
    }
  }
  return out;
}

function manifestDigest(map: Map<string, string>) {
  const h = crypto.createHash("sha256");
  for (const [k, v] of [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    h.update(`${k}\0${v}\n`);
  }
  return h.digest("hex");
}

function compareManifests(a: Map<string, string>, b: Map<string, string>) {
  const diffs: string[] = [];
  for (const [k, v] of a) {
    if (!b.has(k)) diffs.push(`missing: ${k}`);
    else if (b.get(k) !== v) diffs.push(`changed: ${k}`);
  }
  for (const k of b.keys()) if (!a.has(k)) diffs.push(`added: ${k}`);
  return diffs;
}

function parseRgb(str: string): [number, number, number] | null {
  const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function luminance([r, g, b]: [number, number, number]) {
  const f = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrastRatio(fg: [number, number, number] | null, bg: [number, number, number] | null) {
  const l1 = luminance(fg!);
  const l2 = luminance(bg!);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const EXPECTED_LINKS = [
  WORLD_URL,
  "/blog/",
  ...(baseConfig.links ?? []).map((l) => l.url),
];

/** A page's links, in no order. ("/" writes the game's address with its slash.) */
const sorted = (urls: string[]) => urls.map((u: string) => (u === `${WORLD_URL}/` ? WORLD_URL : u)).sort();

const { shotsDir, bench } = parseArgs(process.argv.slice(2));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "site-home-check-"));

try {
  // 0. Verify site.config.mjs links include a GitHub profile URL (not a repository URL).
  const ghLinks = (baseConfig.links ?? []).filter((l) => {
    try { return new URL(l.url).hostname === "github.com"; } catch { return false; }
  });
  assert.equal(ghLinks.length, 1, "site.config.mjs `links` must include one GitHub profile entry");
  const ghSegments = new URL(ghLinks[0].url).pathname.split("/").filter(Boolean);
  assert.equal(ghSegments.length, 1, "GitHub link in site.config.mjs must be a profile URL, never a repository URL");

  // 1. Verify direct generator/build.ts stays OFF by default (for mounted /blog/ tests),
  //    while scripts/build.ts builds the personal front page ON by default without any env var.
  const offDir = path.join(tmp, "out-off");
  const savedEnv = process.env.SITE_PERSONAL_HOME;
  delete process.env.SITE_PERSONAL_HOME;
  await build({ outDir: offDir, site: baseConfig });
  if (savedEnv !== undefined) process.env.SITE_PERSONAL_HOME = savedEnv;

  const offMap = manifest(offDir);
  assert.equal(offMap.has("index.html"), false, "off-switch build must not emit index.html");
  assert.equal(offMap.has("index.md"), false, "off-switch build must not emit index.md");
  assert.equal([...offMap.keys()].some((k) => k.includes("/front/")), false, "off-switch build must not emit front/ assets");
  console.log(`off-switch build: ${offMap.size} files, sha256=${manifestDigest(offMap)}`);

  // Verify `npm run build` (scripts/build.ts) emits `/` without SITE_PERSONAL_HOME set.
  const envWithoutSwitch = { ...process.env };
  delete envWithoutSwitch.SITE_PERSONAL_HOME;
  execFileSync(process.execPath, [path.join(ROOT, "scripts/build.ts")], { cwd: ROOT, env: envWithoutSwitch, stdio: "pipe" });
  assert.ok(fs.existsSync(path.join(ROOT, "dist/index.html")), "scripts/build.ts must emit dist/index.html by default");
  assert.ok(fs.existsSync(path.join(ROOT, "dist/index.md")), "scripts/build.ts must emit dist/index.md by default");

  // 2. Build with personalHome ON and verify all HTML/Markdown/blog-preservation invariants.
  const onDir = path.join(tmp, "out-on");
  await build({ outDir: onDir, personalHome: true, site: baseConfig });
  const onMap = manifest(onDir);

  assert.ok(onMap.has("index.html"), "on-switch build must write dist/index.html");
  assert.ok(onMap.has("index.md"), "on-switch build must write dist/index.md");
  // Every file from the off-switch build must still exist with identical content, but for the two that list the front page (#81).
  const lists = ["blog/llms.txt", "blog/sitemap.xml"];
  for (const [rel, hash] of offMap) {
    assert.ok(onMap.has(rel), `on-switch build lost existing file ${rel}`);
    if (!lists.includes(rel)) assert.equal(onMap.get(rel), hash, `on-switch build altered existing file ${rel}`);
  }

  const html = fs.readFileSync(path.join(onDir, "index.html"), "utf8");
  const md = fs.readFileSync(path.join(onDir, "index.md"), "utf8");

  assert.match(html, /<title>Pavlo Zahynailo<\/title>/, "sensible <title>");
  assert.match(html, /<meta name="description" content="[^"]+">/, "meta description");
  assert.match(html, /<link rel="canonical" href="https:\/\/zahynailo\.dev\/">/, "canonical link");
  assert.match(html, /<link rel="alternate" type="text\/markdown" href="\/index\.md"/, "Markdown alternate link");
  const lite = fs.readFileSync(path.join(onDir, "lite/index.html"), "utf8");
  for (const page of [html, lite]) {
    assert.match(page, /<h1 class="[^"]+">Pavlo Zahynailo<\/h1>/, "the name as a heading");
    assert.ok(page.includes(BIO), "bio line present in static HTML");
  }
  // "/" is drawn from its own bytes and one still: no stylesheet to wait for, and small enough to arrive in one breath.
  assert.doesNotMatch(html, /<link[^>]*rel="stylesheet"/, "no stylesheet file");
  assert.doesNotMatch(html, /<script(?![^>]*type="module")[^>]*\bsrc=/, "no script file that holds the page up");
  assert.ok(gzipSync(html).length <= 16 * 1024, `/ is ${gzipSync(html).length} bytes gzipped, over 16 KB`);
  assert.doesNotMatch(html, /<html[^>]*data-view=/, "no live city is named until a deploy lays one over the site");
  // /lite/ is words and links, with no script of its own.
  assert.doesNotMatch(lite, /<script[^>]*\bsrc=/, "no script file");
  assert.ok(gzipSync(lite).length <= 8 * 1024, `/lite/ is ${gzipSync(lite).length} bytes gzipped, over 8 KB`);

  // Share card / OG / Twitter tags (must use the personal page's own card, not the city's home.png).
  assert.match(html, /property="og:image" content="https:\/\/zahynailo\.dev\/blog\/og\/front\.png"/, "personal share card");
  assert.doesNotMatch(html, /\/og\/home\.png/, "must not reuse the city's home.png share card");
  assert.ok(html.includes('localStorage.removeItem("village.ai")'), "clears left-behind village.ai localStorage key");
  const shareErrs = shareProblems("/", html, { ...baseConfig, base: "/blog/" }, onDir);
  assert.deepEqual(shareErrs, [], `share meta problems: ${shareErrs.join("; ")}`);

  // Exact link order in static HTML (ignoring <head> links).
  const hrefs = (page: string, link = /<a\b[^>]*\bhref="([^"]+)"/g) => [...page.slice(page.indexOf("<body")).matchAll(link)].map((m) => m[1]);
  const bodyHrefs = hrefs(lite);
  assert.deepEqual(bodyHrefs, EXPECTED_LINKS, `links in static HTML must match exact required order`);
  assert.deepEqual(sorted(hrefs(html, /<a class="sign"[^>]*\bhref="([^"]+)"/g)), sorted(EXPECTED_LINKS), `"/" has every link on a sign`);

  // No GitHub repository URLs (profile URL only), no external fonts/scripts/analytics/cookies.
  assert.doesNotMatch(html, /github\.com\/[^/"'\s]+\/[^/"'\s]+/i, "must not link any GitHub repository");
  assert.doesNotMatch(md, /github\.com\/[^/"'\s]+\/[^/"'\s]+/i, "Markdown must not link any GitHub repository");
  assert.doesNotMatch(
    html.replace(/<details class="home-credits">[\s\S]*?<\/details>/, ""), // (Where the city's data comes from.)
    /https?:\/\/(?!zahynailo\.dev|voxels\.world|x\.com|www\.linkedin\.com|www\.twitch\.tv|github\.com|www\.w3\.org\/2000\/svg)/i,
    "no external scripts, fonts, or analytics",
  );
  assert.doesNotMatch(html, /google-analytics|gtag|plausible|posthog|document\.cookie/i, "no analytics or cookies");

  // Markdown twin lists every required link in order.
  let lastIdx = -1;
  for (const url of EXPECTED_LINKS) {
    const target = url === "/blog/" ? `${baseConfig.origin}/blog/` : url;
    const idx = md.indexOf(target);
    assert.ok(idx > lastIdx, `index.md missing or out-of-order link ${target}`);
    lastIdx = idx;
  }
  console.log(`static HTML & Markdown checks: passed (${bodyHrefs.length} links in order, all ${offMap.size} /blog/ files preserved)`);

  // 3. Browser checks (and optional screenshots + performance benchmark) via Playwright.
  const { chromium } = loadPlaywright();
  const server = await startServer({ root: onDir, port: 0, host: "127.0.0.1" });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let browser: Browser;
  try {
    browser = await chromium.launch({ channel: "chrome" });
  } catch {
    browser = await chromium.launch();
  }

  try {
    if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });

    // 3a. JavaScript disabled: desktop & phone, light & dark.
    for (const scheme of ["light", "dark"] as const) {
      for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844 }]] as const) {
        const ctx = await browser.newContext({ viewport, colorScheme: scheme, javaScriptEnabled: false });
        const page = await ctx.newPage();
        await page.goto(origin + "/lite/", { waitUntil: "load" });
        const check = await page.evaluate((expected: string[]) => {
          const h1 = document.querySelector("h1.front-name");
          const bio = document.querySelector(".front-bio");
          const links = [...document.querySelectorAll("main a[href]")];
          const visible = (el: Element | null) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && Number(s.opacity) > 0;
          };
          // the words stand on the window's own dark, under its picture
          const bg = getComputedStyle(document.querySelector(".front-window")!).backgroundColor;
          const ink = getComputedStyle(h1!).color;
          const quiet = getComputedStyle(bio!).color;
          const world = document.querySelector(".front-links .vx-craft-cap");
          // the palest of the cap's own colours: the legend has to read on all of it
          const worldBg = getComputedStyle(world!).backgroundImage.match(/rgb\([^)]*\)/)![0];
          const worldFg = getComputedStyle(world!).color;
          const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
          return {
            name: h1?.textContent.trim(),
            nameVisible: visible(h1),
            bioVisible: visible(bio),
            hrefs: links.map((a) => a.getAttribute("href")!),
            allVisible: links.every(visible),
            targetsOk: links.every((a) => a.getBoundingClientRect().height >= 43.5),
            overflow,
            bg,
            ink,
            quiet,
            worldBg,
            worldFg,
            fontsCount: document.fonts.size,
          };
        }, EXPECTED_LINKS);
        assert.equal(check.name, "Pavlo Zahynailo", `no-JS ${scheme} ${label}: heading text`);
        assert.ok(check.nameVisible, `no-JS ${scheme} ${label}: heading visible`);
        assert.ok(check.bioVisible, `no-JS ${scheme} ${label}: bio visible`);
        assert.deepEqual(check.hrefs, EXPECTED_LINKS, `no-JS ${scheme} ${label}: links`);
        assert.ok(check.allVisible, `no-JS ${scheme} ${label}: all links visible`);
        assert.ok(check.targetsOk, `no-JS ${scheme} ${label}: every link target >= 44px tall`);
        assert.equal(check.overflow, false, `no-JS ${scheme} ${label}: no horizontal overflow`);

        const bg = parseRgb(check.bg);
        const ink = parseRgb(check.ink);
        const quiet = parseRgb(check.quiet);
        const wBg = parseRgb(check.worldBg);
        const wFg = parseRgb(check.worldFg);
        assert.ok(contrastRatio(ink, bg) >= 7, `no-JS ${scheme} ${label}: body contrast ${contrastRatio(ink, bg).toFixed(2)} < 7`);
        assert.ok(contrastRatio(quiet, bg) >= 4.5, `no-JS ${scheme} ${label}: quiet contrast ${contrastRatio(quiet, bg).toFixed(2)} < 4.5`);
        assert.ok(contrastRatio(wFg, wBg) >= 4.5, `no-JS ${scheme} ${label}: primary key contrast ${contrastRatio(wFg, wBg).toFixed(2)} < 4.5`);

        if (shotsDir && scheme === "light" && label === "desktop") {
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot({ path: path.join(shotsDir, "nojs-desktop-light.png") });
        }
        await ctx.close();
      }
    }
    console.log("no-JS checks (desktop & phone, light & dark, contrast, 44px targets, no overflow): passed");

    // 3a'. "/" with no script: the night's still over the whole window, every link on its sign, big enough to press.
    for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844 }], ["wide", { width: 2560, height: 1080 }]] as const) {
      const ctx = await browser.newContext({ viewport, javaScriptEnabled: false });
      const page = await ctx.newPage();
      await page.goto(origin + "/", { waitUntil: "load" });
      const seen = await page.evaluate(() => {
        const img = document.querySelector<HTMLImageElement>("#still img")!, r = img.getBoundingClientRect();
        return {
          still: img.currentSrc, box: [r.left, r.top, r.right, r.bottom], whole: img.complete && img.naturalWidth > 0 && r.left <= 0 && r.top <= 0 && r.right >= innerWidth - 1 && r.bottom >= innerHeight - 1,
          links: [...document.querySelectorAll("a.sign")].map((a) => { const b = a.getBoundingClientRect(); return { href: a.getAttribute("href")!, on: b.left >= -1 && b.right <= innerWidth + 1 && b.top >= 0 && b.bottom <= innerHeight, wide: b.width, high: b.height }; }),
          fog: getComputedStyle(document.getElementById("fog")!).display, overflow: document.documentElement.scrollWidth > innerWidth,
        };
      });
      assert.ok(seen.whole && /\/night-/.test(seen.still), `no-JS / ${label}: the night's still fills the window (${JSON.stringify(seen.box)} ${seen.still})`);
      assert.deepEqual(sorted(seen.links.map((l) => l.href)), sorted(EXPECTED_LINKS), `no-JS / ${label}: links`);
      for (const l of seen.links) assert.ok(l.on && l.wide > 8 && l.high > 8, `no-JS / ${label}: ${JSON.stringify(l)} is on its sign`);
      assert.equal(seen.fog, "none", `no-JS / ${label}: no fog that nothing would clear`);
      assert.equal(seen.overflow, false, `no-JS / ${label}: no horizontal overflow`);
      await ctx.close();
    }
    console.log("the still and its links with no script (desktop, phone, wide): passed");

    // 3b. With scripts, at both addresses: no error, no failed or outside request, and every link reached in order by
    // Tab with a ring that shows. The page never asks for WebGPU, so the machine's graphics do not matter.
    for (const route of ["/", "/lite/"]) {
      for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["phone", { width: 390, height: 844 }], ["landscape", { width: 844, height: 390 }]] as const) {
        const ctx = await browser.newContext({ viewport });
        const page = await ctx.newPage();
        const wrong: string[] = [];
        page.on("pageerror", (e) => wrong.push(e.message));
        page.on("request", (req) => { if (!req.url().startsWith(origin) && !req.url().startsWith("data:")) wrong.push(`outside: ${req.url()}`); });
        page.on("response", (res) => { if (res.status() >= 400) wrong.push(`${res.status()} ${res.url()}`); });
        await page.goto(origin + route, { waitUntil: "networkidle" });
        await page.evaluate(() => document.fonts.ready);
        assert.deepEqual(wrong, [], `${route} ${label}`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${route} ${label}: no horizontal overflow`);
        if (shotsDir && route === "/lite/") await page.screenshot({ path: path.join(shotsDir, `lite-${label}.png`), fullPage: true });
        const wanted = await page.evaluate(() => [...document.querySelectorAll("main a[href]")].filter((a) => a.checkVisibility()).map((a) => a.getAttribute("href")!));
        assert.deepEqual(sorted(wanted), sorted(EXPECTED_LINKS), `${route} ${label}: every link is there`);
        const tabbed: string[] = [];
        for (let i = 0; i < EXPECTED_LINKS.length; i++) {
          await page.keyboard.press("Tab");
          const { href, ring } = await page.evaluate(() => {
            const el = document.activeElement!, s = getComputedStyle(el);
            return { href: el.getAttribute("href")!, ring: s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 1 };
          });
          assert.ok(ring, `${route} ${label}: the focus ring shows on ${href}`);
          tabbed.push(href);
        }
        assert.deepEqual(tabbed, wanted, `${route} ${label}: Tab order`);
        await ctx.close();
      }
    }
    console.log("scripted checks (/ and /lite/, desktop, phone, landscape, keyboard focus): passed");

    // 3c. Left-behind realm AI key (`village.ai`) is removed from localStorage on `/` and `/blog/`, leaving other keys alone.
    for (const route of ["/", "/blog/"]) {
      const ctx = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        storageState: {
          cookies: [],
          origins: [{
            origin,
            localStorage: [
              { name: "village.ai", value: '{"provider":"synthetic","key":"not-real"}' },
              { name: "vx-theme", value: "dark" },
            ],
          }],
        },
      });
      const page = await ctx.newPage();
      await page.goto(origin + route, { waitUntil: "load" });
      const after = await page.evaluate(() => ({
        ai: localStorage.getItem("village.ai"),
        theme: localStorage.getItem("vx-theme"),
      }));
      assert.equal(after.ai, null, `${route}: village.ai must be removed from localStorage`);
      assert.equal(after.theme, "dark", `${route}: unrelated localStorage keys must be kept`);
      await ctx.close();
    }
    console.log("left-behind village.ai localStorage cleanup check (/ and /blog/): passed");

    // 4. Performance benchmark: "/" vs "/blog/" on desktop and phone (cold load, median of 3 runs).
    if (bench) {
      async function measure(route: string, viewport: { width: number; height: number }) {
        interface BenchRun {
          bytes: number;
          requests: number;
          fp: number | null;
          fcp: number | null;
          dcl: number | null;
        }
        const runs: BenchRun[] = [];
        for (let r = 0; r < 3; r++) {
          const ctx = await browser.newContext({ viewport, colorScheme: "light" });
          const page = await ctx.newPage();
          const cdp = await ctx.newCDPSession(page);
          await cdp.send("Network.enable");
          const httpIds = new Set<string>();
          let bytes = 0;
          let requests = 0;
          cdp.on("Network.requestWillBeSent", (e) => {
            if (/^https?:/.test(e.request.url)) httpIds.add(e.requestId);
          });
          cdp.on("Network.loadingFinished", (e) => {
            if (!httpIds.has(e.requestId)) return;
            bytes += e.encodedDataLength;
            requests++;
          });
          await page.goto(origin + route, { waitUntil: "networkidle" });
          await page.evaluate(() => document.fonts.ready);
          await page.waitForTimeout(100);
          const timing = await page.evaluate(() => {
            const fp = performance.getEntriesByName("first-paint")[0]?.startTime ?? null;
            const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null;
            const dcl = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.domContentLoadedEventEnd ?? null;
            return { fp, fcp, dcl };
          });
          runs.push({ bytes, requests, ...timing });
          await ctx.close();
        }
        const med = (k: keyof BenchRun) => {
          const vals = runs.map((x) => x[k]).filter((v): v is number => v != null).sort((a, b) => a - b);
          return vals.length ? vals[Math.floor(vals.length / 2)] : null;
        };
        return {
          bytes: Math.round(med("bytes")!),
          requests: med("requests"),
          fpMs: med("fp") != null ? Number(med("fp")!.toFixed(1)) : null,
          fcpMs: med("fcp") != null ? Number(med("fcp")!.toFixed(1)) : null,
        };
      }

      const results = {
        desktop: {
          front: await measure("/", { width: 1280, height: 800 }),
          blog: await measure("/blog/", { width: 1280, height: 800 }),
        },
        phone: {
          front: await measure("/", { width: 390, height: 844 }),
          blog: await measure("/blog/", { width: 390, height: 844 }),
        },
      };
      console.log("BENCHMARK_JSON:" + JSON.stringify(results));
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log("check-home: ok");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
