// The front page's controls on their own, over a still, with a host that only remembers what it was told.
//   PLAYWRIGHT=<engine>/node_modules/playwright node test/fixtures/home-controls.mjs <out dir> [desk still.png] [phone still.png]
// writes one screenshot per case: bright and dark, panel open and closed, desk and phone. Without a still the page
// stands on a sky of its own, and it stops at a control that is too small to touch, off the screen, or deaf. The CSS is drawn by the CPU, so this needs no GPU.
import assert from "node:assert/strict";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { homeControls, homeControlsCss } from "../../generator/home-controls.ts";

const STATIC = path.resolve(import.meta.dirname, "../../static");
const CREDITS = [{ name: "San Francisco open data", url: "https://datasf.org" }, { name: "USGS 3DEP lidar", url: "https://www.usgs.gov/3d-elevation-program" }, { name: "OpenStreetMap contributors", url: "https://www.openstreetmap.org/copyright" }, { name: "Radio stations and their artists" }];

/** The whole page. `at` is the fake host's first state, over the defaults. */
export function homeControlsPage({ still = "", dark = false, at = {} } = {}) {
  const css = homeControlsCss("/").replaceAll("url(/fonts/", `url(${pathToFileURL(STATIC)}/fonts/`);
  const script = stripTypeScriptTypes(fs.readFileSync(path.join(STATIC, "home/controls.ts"), "utf8")).replace("export function", "function");
  const sky = still ? `url("${pathToFileURL(still)}") center / cover` : "linear-gradient(#5f9df0, #cfe4f5 60%, #b9b29f)";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Home controls</title>
<style>${css}</style><style>body { margin: 0 } .still { position: fixed; inset: 0; background: ${sky}; ${dark ? "filter: brightness(.16) saturate(.7) hue-rotate(12deg);" : ""} }</style>
<div class="still"></div>${homeControls(CREDITS)}
<script type="module">
${script}
const heard = [], subscribers = new Set();
const tell = (name, ...said) => { heard.push([name, ...said]); for (const changed of subscribers) changed(); };
const state = { mode: "light", hour: 13.5, volume: 0.7, muted: false, picture: "auto", radio: true, on: false, station: "Fog City FM", title: "Karl the Fog, Night Bus to Ocean Beach", secrets: true, found: 0, live: true, ...${JSON.stringify(at)} };
const hours = { light: 13.5, dark: 22, sf: 16.25 };
const host = {
  sky: { get mode() { return state.mode; }, get hour() { return state.hour; }, choose(mode) { state.mode = mode; state.hour = hours[mode]; tell("sky", mode); }, setHour(hour) { state.mode = null; state.hour = hour; tell("hour", hour); } },
  sound: { get volume() { return state.volume; }, get muted() { return state.muted; }, set(to) { Object.assign(state, to); tell("sound", to); } },
  picture: { get value() { return state.picture; }, set(to) { state.picture = to; tell("picture", to); } },
  get radio() { return state.radio ? { get on() { return state.on; }, station: state.station, title: state.title, toggle() { state.on = !state.on; tell("radio", state.on); }, step(by) { tell("step", by); } } : null; },
  get secrets() { return state.secrets ? { found: state.found, total: 33, open() { tell("secrets"); } } : null; },
  credits: [], get live() { return state.live; },
  subscribe(changed) { subscribers.add(changed); return () => subscribers.delete(changed); },
};
mountControls(document.querySelector(".home-controls"), host);
globalThis.harness = { heard, state, tell };
</script></html>`;
}

if (import.meta.main) {
  const [out, desk, phone] = process.argv.slice(2);
  if (!out) throw new Error("Usage: node test/fixtures/home-controls.mjs <out dir> [desk still] [phone still]");
  const { chromium } = await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT ?? "../../engine/node_modules/playwright", "index.mjs")));
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const sizes = { desk: { viewport: { width: 1440, height: 900 } }, phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }, landscape: { viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true } };
  for (const [size, options] of Object.entries(sizes)) for (const dark of [false, true]) {
    const page = await browser.newPage(options);
    const file = path.join(out, "page.html");
    fs.writeFileSync(file, homeControlsPage({ still: size === "phone" ? phone : desk, dark, at: dark ? { mode: "dark", hour: 22, found: 7, on: true } : {} }));
    await page.goto(pathToFileURL(file).href);
    await page.evaluate(() => document.fonts.ready);
    const small = () => page.$$eval(".home-controls :is(button, summary, input)", (all) => all.filter((el) => el.checkVisibility({ visibilityProperty: true })).map((el) => ({ name: el.dataset.home ?? el.textContent, box: el.getBoundingClientRect().toJSON() }))
      .filter(({ box }) => box.width < 44 || box.height < 44 || box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight));
    assert.deepEqual(await small(), [], `${size}: closed`);
    const name = `${size}-${dark ? "dark" : "bright"}`;
    await page.screenshot({ path: path.join(out, `${name}-closed.png`) });
    await page.locator("[data-home=settings]").click();
    assert.deepEqual(await small(), [], `${size}: open`);
    if (dark && size === "phone") await page.locator(".home-credits > summary").click();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(out, `${name}-open.png`) });
    await page.keyboard.press("Escape");
    assert.deepEqual(await page.evaluate(() => [document.querySelector("[data-home=panel]").hidden, document.activeElement.dataset.home]), [true, "settings"], "Escape closes the unit and gives the gear back the focus");
    await page.close();
  }
  // every control tells the host, by keyboard alone
  const page = await browser.newPage(sizes.desk);
  await page.goto(pathToFileURL(path.join(out, "page.html")).href);
  await page.focus("[data-home=settings]");
  await page.keyboard.press("Enter");
  for (const [target, press] of [["[data-sky=dark]", "Space"], ["[data-home=hour]", "ArrowRight"], ["[data-home=volume]", "ArrowLeft"], ["[data-home=mute]", "Space"], ["[data-picture=low]", "Enter"], ["[data-home=radio]", "Space"], ["[data-home=radio]", "Space"], ["[data-home=radio-next]", "Space"], ["[data-home=secrets]", "Space"]]) await page.locator(target).press(press);
  assert.deepEqual(await page.evaluate(() => harness.heard), [["sky", "dark"], ["hour", 22.25], ["sound", { volume: 0.69, muted: false }], ["sound", { muted: true }], ["picture", "low"], ["radio", false], ["radio", true], ["step", 1], ["secrets"]]);
  assert.equal(await page.locator("[data-home=hour]").getAttribute("aria-valuetext"), "22:15");
  await page.close();
  fs.rmSync(path.join(out, "page.html"));
  await browser.close();
}
