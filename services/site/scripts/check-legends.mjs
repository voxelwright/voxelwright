// Reads every page of the built blog in every finish and says which words are too faint for what is drawn
// under them (WCAG AA, on the pixels). Exits 1 if any is.
//   npm run build -- --posts && PLAYWRIGHT=/path/to/node_modules/playwright node scripts/check-legends.mjs [/blog/about/ ...]
// Serves dist/ on a loopback port, or uses BASE. FINISH=a,b keeps to those finishes.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { HARDWARE_PRESETS } from "../../../engine/kit/src/core/hardware-theme.js";
import { drawnContrast } from "../../../engine/kit/tools/drawn-contrast.mjs";
import { startServer } from "./serve.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT ?? "playwright");
const finishes = process.env.FINISH?.split(",") ?? Object.keys(HARDWARE_PRESETS);

let server;
const browser = await chromium.launch({ channel: process.env.CHROMIUM ? undefined : "chrome", executablePath: process.env.CHROMIUM });
let bad = 0;
try {
  if (!process.env.BASE) server = await startServer({ root: resolve(import.meta.dirname, "../dist"), port: 0, host: "127.0.0.1" });
  const base = new URL(process.env.BASE ?? `http://127.0.0.1:${server.address().port}/`);
  let paths = process.argv.slice(2);
  if (!paths.length) {
    const home = await (await fetch(new URL("/blog/", base))).text();
    paths = [...new Set(["/blog/", ...[...home.matchAll(/href="(\/blog\/[^"#?]*\/)"/g)].map((m) => m[1]), "/nope/"])];
  }
  for (const finish of finishes) {
    const context = await browser.newContext({ viewport: { width: 1344, height: 900 }, reducedMotion: "reduce" });
    await context.addInitScript((build) => localStorage.setItem("vw.hwBuild", build), JSON.stringify(HARDWARE_PRESETS[finish].build));
    const page = await context.newPage();
    let count = 0, faintest = Infinity;
    for (const path of paths) {
      await page.setViewportSize({ width: 1344, height: 900 });
      await page.goto(new URL(path, base).href, { waitUntil: "networkidle" });
      const { words, faint } = await drawnContrast(page);
      const covered = await page.evaluate(() => [...document.querySelectorAll(".vx-code > .code-copy")].filter((key) => {
        const [k, c] = [key, key.parentElement.querySelector("pre")].map((el) => el.getBoundingClientRect());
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
} finally {
  await browser.close();
  server?.close();
}
process.exit(bad ? 1 : 0);
