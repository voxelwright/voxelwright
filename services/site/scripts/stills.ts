// Takes the front page's stills (#2288): the live view's own picture of San Francisco from Ina Coolbrith Park, at the
// hours static/home/sky.js names, wide and upright, and where each sign stands in them (stills/signs.json).
//
//   node ../../engine/heavy.mjs gpu --label stills -- node scripts/stills.ts <engine's landing folder> [night day ...]
//
// The view is opened as the page opens it, at rest and without its banner planes (they would be where they were), at
// the full sharpness. Take them again whenever the city, its light or its signs change: `check:home` holds the page to
// them, not to the city. Needs a GPU, Playwright from engine/, and `avifenc`.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { launchChrome, CHROME, shotBuffer } from "../../../engine/test/kit.mjs";
import { mirrorPage } from "../../../engine/test/lib/mirror.ts";
import { SIZES, STILLS, stillFile } from "../generator/home.ts";
import { HOURS } from "../static/home/sky.js";
import { startServer } from "./serve.ts";

interface LiveSignBox {
  x: number;
  y: number;
  wide: number;
  high: number;
}

interface LiveView {
  stats: { whole: number };
  settled(): boolean;
  sky: { moving: boolean; setHour(hour: number): void };
  signs(): Record<string, LiveSignBox>;
}

declare global {
  var live: LiveView;
  var failed: unknown;
}

interface PlacedShape {
  size: [number, number];
  signs?: Record<string, number[]>;
}

const [folder, ...only] = process.argv.slice(2);
const out = path.resolve(import.meta.dirname, "../static/home/stills");
const view = folder && fs.readdirSync(folder).find((name) => /^view-[0-9a-f]+\.json$/.test(name));
if (!view) throw new Error("usage: node scripts/stills.ts <engine/dist-sf/landing> [night evening day morning]");
/** The size the picture is taken at, by its shape: the wide one the widest the live view draws (engine/page/landing-view.ts `WIDEST`). */
const TAKEN: Record<"wide" | "tall", [number, number]> = { wide: [2500, 1080], tall: [1200, 1599] };
/** The upright one is taken as a phone draws it (its BLOG is in a face of bigger cells): a phone's size, at three pixels to one. */
const AS_PHONE = 3;

const work = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "stills-"));
fs.cpSync(folder, work, { recursive: true, filter: (from) => !from.includes(`${path.sep}radio${path.sep}`) });
fs.writeFileSync(path.join(work, "index.html"), `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>body{margin:0}canvas{position:fixed;inset:0;width:100%;height:100%}</style><canvas></canvas><script type="module">
const record = await (await fetch("/${view}")).json(), realm = document.createElement("script");
realm.type = "application/json"; realm.id = "realm"; realm.textContent = JSON.stringify(record.realm); document.head.append(realm);
const { open } = await import(record.script);
globalThis.live = await open({ canvas: document.querySelector("canvas"), picture: "high", planes: false, progress() {}, lost(why) { globalThis.failed = why; } });
</script>`);
const server = await startServer({ root: work, port: 0 });
const browser = await launchChrome(CHROME);
const placed: Record<"wide" | "tall", PlacedShape> = { wide: { size: TAKEN.wide }, tall: { size: TAKEN.tall } };
try {
  for (const [shape, [width, height]] of Object.entries(TAKEN) as ["wide" | "tall", [number, number]][]) {
    const dense = shape === "tall" ? AS_PHONE : 1, seen: [number, number] = [width / dense, height / dense];
    const page = await (await browser.newContext({ viewport: { width: seen[0], height: seen[1] }, deviceScaleFactor: dense, isMobile: dense > 1, hasTouch: dense > 1 })).newPage();
    page.on("pageerror", (e: Error) => { throw e; });
    await mirrorPage(page);
    await page.goto(`http://localhost:${(server.address() as AddressInfo).port}/`);
    await page.waitForFunction(() => globalThis.failed || (globalThis.live?.stats.whole > 0 && live.settled()), null, { timeout: 90000 });
    for (const still of STILLS as (keyof typeof HOURS)[]) {
      if (only.length && !only.includes(still)) continue;
      await page.evaluate((hour: number) => live.sky.setHour(hour), HOURS[still]);
      await page.waitForFunction(() => !live.sky.moving && live.settled(), null, { timeout: 60000 });
      await page.waitForTimeout(3000); // the sun's maps and the picture's own averaging come to rest
      if (await page.evaluate(() => globalThis.failed)) throw new Error("the view was lost");
      const png = path.join(work, `${still}-${shape}.png`);
      fs.writeFileSync(png, await shotBuffer(page));
      for (const size of SIZES.filter(([of]) => of === shape) as [string, number][]) {
        const scaled = path.join(work, "scaled.png"), avif = path.join(out, stillFile(still, size));
        run("magick", [png, "-filter", "Lanczos", "-resize", `${size[1]}x`, scaled]);
        run("avifenc", ["-q", size[1] > 2000 ? "52" : "56", "-s", "2", "-d", "10", "-y", "420", "-j", "8", scaled, avif]);
        console.log(`${path.basename(avif)} ${(fs.statSync(avif).size / 1024).toFixed(0)} KB`);
      }
    }
    placed[shape].signs = await page.evaluate(([w, h]: [number, number]) => Object.fromEntries(Object.entries(live.signs()).map(([id, r]) => [id, [r.x / w, r.y / h, r.wide / w, r.high / h].map((v) => Math.round(v * 1e4) / 100)])), seen);
    await page.close();
  }
  fs.writeFileSync(path.join(out, "signs.json"), `${JSON.stringify(placed, null, 1).replace(/\n\s+(?=[\d\]])/g, " ")}\n`);
} finally {
  await browser.close();
  server.close?.();
  fs.rmSync(work, { recursive: true, force: true });
}

function run(command: string, args: string[]) {
  const r = spawnSync(command, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${command}: ${r.stderr || r.error}`);
}
