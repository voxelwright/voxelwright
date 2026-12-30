// Browser check for the drafts editor's quote, agent quote and ramble buttons.
//   npm run build && PLAYWRIGHT=/path/to/node_modules/playwright npm run check-editor
// Serves dist/ with a post of its own in a temporary folder, presses the buttons as a writer would, reads what is
// saved to index.md, and writes pictures to OUT (default .shots/editor).
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { BrowserContextOptions, Page } from "playwright";
import { startServer } from "./serve.ts";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT ?? "playwright") as typeof import("playwright");
const out = path.resolve(process.env.OUT ?? ".shots/editor");
fs.mkdirSync(out, { recursive: true });
const postsDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-editor-"));
const file = path.join(postsDir, "fixture", "index.md");
fs.mkdirSync(path.dirname(file));

const FRONT = `---\ntitle: "Fixture"\ndate: 2026-12-22\nsummary: "A fixture."\ntags: [test]\ndraft: true\n---\n\n`;
const TEXT = "First paragraph.\n\nSecond, with **bold** and `code`.\n\nThird paragraph.\n\nFourth paragraph.\n";
// spacing the editor would not write itself: kept until the words are changed
const NOTE = `<model-note   model="Model X" maker="OpenAI">\n\nKept as\nwritten.\n\n</model-note>`;

const server = await startServer({ root: path.resolve(import.meta.dirname, "../dist"), port: 0, host: "127.0.0.1", postsDir });
const browser = await chromium.launch({ channel: process.env.CHROMIUM ? undefined : "chromium", executablePath: process.env.CHROMIUM });
const errors: string[] = [];

interface EditorHelpers {
  page: Page;
  press(cmd: string): Promise<void>;
  caret(text: string): Promise<void>;
  select(from: string, to: string, offset?: number): Promise<void>;
  saved(expected: string): Promise<void>;
}

/** Runs one case in a fresh editor on `body`; `saved()` is the body as index.md has it once the editor has saved. */
async function check(name: string, body: string, run: (helpers: EditorHelpers) => Promise<void>, options: BrowserContextOptions = {}) {
  fs.writeFileSync(file, FRONT + body);
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 }, ...options });
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !m.location().url.endsWith("/favicon.ico") && errors.push(`${name}: ${m.text()} ${m.location().url}`));
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/blog/edit/fixture/`);
  const press = (cmd: string) => page.click(`[data-cmd="${cmd}"]`);
  const caret = (text: string) => page.getByText(text, { exact: false }).first().click();
  /** Selects from the start of one paragraph to an offset in another, as a drag does. */
  const select = (from: string, to: string, offset?: number) =>
    page.evaluate(([from, to, offset]) => {
      const ps = [...document.querySelectorAll("#story p")];
      const [a, b] = [from, to].map((t) => ps.find((p) => p.textContent!.startsWith(t))!);
      (a.closest("[data-edit]") as HTMLElement).focus();
      getSelection()!.setBaseAndExtent(a.firstChild!, 0, offset === 0 ? b : b.lastChild!, offset ?? (b.lastChild as Text).data.length);
    }, [from, to, offset] as const);
  const saved = async (expected: string) => {
    const read = () => fs.readFileSync(file, "utf8").slice(FRONT.length);
    for (let i = 0; i < 40 && read() !== expected; i++) await page.waitForTimeout(100);
    assert.equal(read(), expected, name);
  };
  await run({ page, press, caret, select, saved });
  await page.screenshot({ path: path.join(out, `${name.replace(/[^a-z0-9]+/gi, "-")}.png`) });
  await page.close();
  console.log("ok  " + name);
}

const agent = (page: Page, name: string) => page.click(`#agent-list button:has-text("${name}")`);
const [ONE, TWO, THREE, FOUR] = TEXT.trim().split("\n\n");
const story = (...blocks: string[]) => blocks.join("\n\n") + "\n";
const ramble = (text: string) => `<ramble>\n${text}\n</ramble>`;
const note = (model: string, maker: string, text: string) => `<model-note model="${model}" maker="${maker}">\n${text}\n</model-note>`;

try {
  await check("ramble the paragraph the caret is in, and back", TEXT, async ({ page, press, caret, saved }) => {
    await caret("Second, with");
    await press("ramble");
    await saved(story(ONE, ramble(TWO), THREE, FOUR));
    assert.equal(await page.getAttribute('[data-cmd="ramble"]', "aria-pressed"), "true");
    await press("ramble");
    await saved(TEXT);
    assert.equal(await page.locator("#story > *").count(), 1, "one section again");
  });
  await check("quote a selection that ends where the next paragraph starts", TEXT, async ({ press, select, saved }) => {
    await select("Second", "Fourth", 0);
    await press("quote");
    await saved(story(ONE, `> ${TWO}\n>\n> ${THREE}`, FOUR));
    await press("undo");
    await saved(TEXT);
    await press("redo");
    await saved(story(ONE, `> ${TWO}\n>\n> ${THREE}`, FOUR));
  });
  await check("agent quote, another model, a ramble instead, and undo by keyboard", TEXT, async ({ page, press, select, saved }) => {
    await select("First", "Second");
    await press("note");
    await agent(page, "Claude Opus 5.6");
    await saved(story(note("Claude Opus 5.6", "Anthropic", `${ONE}\n\n${TWO}`), THREE, FOUR));
    assert.equal(await page.locator('.model-note[data-maker="anthropic"] strong:text-is("Claude Opus 5.6")').count(), 1);
    await press("note");
    await page.fill("#agent-model", "Model Z 2");
    await page.fill("#agent-maker", "Lab Z");
    await page.keyboard.press("Enter");
    await saved(story(note("Model Z 2", "Lab Z", `${ONE}\n\n${TWO}`), THREE, FOUR));
    await press("ramble");
    await saved(story(ramble(`${ONE}\n\n${TWO}`), THREE, FOUR));
    for (let i = 0; i < 3; i++) await page.keyboard.press("Control+z");
    await saved(TEXT);
  });
  await check("write a new ramble and go on after it", story(ONE), async ({ page, press, caret, saved }) => {
    await caret(ONE);
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await press("ramble");
    await saved(story(ONE)); // an empty one is not saved
    await page.keyboard.type("Off track.");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Still off.");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Back on it.");
    await saved(story(ONE, ramble("Off track.\n\nStill off."), "Back on it."));
  });
  await check("an agent's words are saved as written until they are changed", story(ONE, NOTE), async ({ page, caret, saved }) => {
    await caret(ONE);
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await saved(story(ONE + "!", NOTE));
    await caret("Kept as");
    await page.keyboard.press("End");
    await page.keyboard.type(" More.");
    await saved(story(ONE + "!", note("Model X", "OpenAI", "Kept as written. More.")));
    // a long one gets the heading that folds when the caret leaves it
    await page.keyboard.insertText(" Long.".repeat(60));
    await caret(ONE);
    await page.waitForSelector(".model-note details[open]");
  });
  await check("a list becomes a ramble and a list again", story(ONE, "- One\n- Two"), async ({ page, press, caret, saved }) => {
    await caret("Two");
    await press("ramble");
    await saved(story(ONE, ramble("- One\n- Two")));
    await page.reload();
    await caret("Two");
    await press("ramble");
    await saved(story(ONE, "- One\n- Two"));
  });
  await check("no caret, no change", TEXT, async ({ page, press, saved }) => {
    await press("quote");
    assert.match((await page.textContent("#status"))!, /Click into a paragraph/);
    await saved(TEXT);
  });
  const all = story(ONE, "> A person's words.", note("GPT-6.3 Astra", "OpenAI", "Short."), ramble(`${TWO}\n\n${THREE}`), FOUR);
  for (const [name, options] of [["light", { colorScheme: "light" }], ["dark", { colorScheme: "dark" }], ["phone", { viewport: { width: 390, height: 844 } }]] as [string, BrowserContextOptions][]) {
    await check(`picture ${name}`, all, async ({ caret }) => caret(THREE), options);
  }
  await check("picture dialog", all, async ({ caret, press }) => {
    await caret("Short.");
    await press("note");
  });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
  fs.rmSync(postsDir, { recursive: true, force: true });
}
