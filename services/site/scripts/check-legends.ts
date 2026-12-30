// Reads every page of the built blog in every finish and says which words are too faint for what is drawn
// under them (WCAG AA, on the pixels). Then, at 1440 and 390 px, that the page you are on is in sight in the rail,
// that Fittings names each chip on one line, and that the page's words for machines keep their keys in one row.
// Exits 1 if anything is wrong.
//   npm run build -- --posts && PLAYWRIGHT=/path/to/node_modules/playwright node scripts/check-legends.ts [/blog/about/ ...]
// Serves dist/ on a loopback port, or uses BASE. FINISH=a,b keeps to those finishes.
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { HARDWARE_PRESETS } from "../../../engine/kit/src/core/hardware-theme.js";
import { drawnContrast } from "../../../engine/kit/tools/drawn-contrast.mjs";
import { startServer } from "./serve.ts";

interface DrawnContrastReport {
  words: { ratio: number }[];
  faint: { ratio: number; need: number; text: string; el: string; where: string }[];
}

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT ?? "playwright") as typeof import("playwright");
const finishes = process.env.FINISH?.split(",") ?? Object.keys(HARDWARE_PRESETS);

let server: import("node:http").Server<typeof import("node:http").IncomingMessage, typeof import("node:http").ServerResponse> | undefined;
const browser = await chromium.launch({ channel: process.env.CHROMIUM ? undefined : "chrome", executablePath: process.env.CHROMIUM });
let bad = 0;
try {
  if (!process.env.BASE) server = await startServer({ root: resolve(import.meta.dirname, "../dist"), port: 0, host: "127.0.0.1" });
  const base = new URL(process.env.BASE ?? `http://127.0.0.1:${(server!.address() as AddressInfo).port}/`);
  let paths = process.argv.slice(2);
  if (!paths.length) {
    const home = await (await fetch(new URL("/blog/", base))).text();
    paths = [...new Set(["/blog/", ...[...home.matchAll(/href="(\/blog\/[^"#?]*\/)"/g)].map((m) => m[1]), "/nope/"])];
  }
  for (const finish of finishes) {
    const context = await browser.newContext({ viewport: { width: 1344, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript((build: string) => localStorage.setItem("vw.hwBuild", build), JSON.stringify(HARDWARE_PRESETS[finish as keyof typeof HARDWARE_PRESETS].build));
    const page = await context.newPage();
    let count = 0, faintest = Infinity;
    for (const path of paths) {
      await page.setViewportSize({ width: 1344, height: 900 });
      await page.goto(new URL(path, base).href, { waitUntil: "networkidle" });
      const { words, faint } = (await drawnContrast(page)) as DrawnContrastReport;
      const covered = await page.evaluate(() => [...document.querySelectorAll(".vx-code > .code-copy")].filter((key) => {
        const [k, c] = [key, key.parentElement!.querySelector("pre")!].map((el) => el.getBoundingClientRect());
        return k.left < c.right && k.right > c.left && k.top < c.bottom && k.bottom > c.top;
      }).length);
      if (covered) console.log(`COVERED  ${finish} ${path}: the Copy key stands on the words of ${covered} blocks of code`);
      bad += covered;
      count += words.length;
      faintest = Math.min(faintest, ...words.map((w) => w.ratio));
      for (const w of faint) console.log(`FAINT ${w.ratio.toFixed(2)}:1 (needs ${w.need})  ${finish} ${path} "${w.text}" (${w.el}, ${w.where})`);
      bad += faint.length;
    }
    console.log(`${finish}: ${paths.length} pages, ${count} words and lines, faintest ${faintest.toFixed(2)}:1`);
    await context.close();
  }
  for (const [width, height] of [[1440, 810], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" });
    const open = (path: string) => page.goto(new URL(path, base).href, { waitUntil: "networkidle" });
    const wrong: string[] = [];
    await open("/blog/about/"); // the last in the rail
    if (!await page.evaluate(() => {
      const r = document.querySelector(".rack-rail [aria-current]")!.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth;
    })) wrong.push("/blog/about/: the lit key of the rail is out of sight");
    await page.evaluate(() => document.querySelector<HTMLElement>('a[data-export="markdown"]')!.click());
    await page.locator(".export[open]").waitFor();
    if (!await page.evaluate(() => {
      const [strip, close, copy] = [".vx-craft-strip", "[data-close]", "[data-copy]"].map((s) => document.querySelector(`.export ${s}`)!.getBoundingClientRect());
      return [strip, copy].some((r) => Math.abs((r.top + r.bottom - close.top - close.bottom) / 2) < 3);
    })) wrong.push("/blog/about/: Close stands on a row of its own in the export window");
    await open("/blog/fittings/");
    for (const name of await page.evaluate(() => [...document.querySelectorAll(".swatches > button")].filter((b) => {
      b.setAttribute("aria-pressed", "true"); // the lit name is the widest
      const range = document.createRange(); range.selectNodeContents(b.lastElementChild!);
      // dataset.across is a numeric DOMString coerced by division in JS.
      const { width, height } = b.firstElementChild!.getBoundingClientRect(), across = b.parentElement!.getBoundingClientRect().width / (b.parentElement!.dataset.across as unknown as number);
      return range.getClientRects().length > 1 || (height && width > across);
    }).map((b) => b.textContent))) wrong.push(`/blog/fittings/: "${name}" does not fit its chip`);
    for (const text of wrong) console.log(`LAYOUT  ${width} px ${text}`);
    console.log(`layout at ${width} px: ${wrong.length} wrong`);
    bad += wrong.length;
    await page.close();
  }
} finally {
  await browser.close();
  server?.close();
}
process.exit(bad ? 1 : 0);
