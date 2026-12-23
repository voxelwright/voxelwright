// The dev server and the live city behind "/" (#2288): a city that was asked for and is not there stops it. It used to
// serve the still alone and say so in one line above the build's own, which looks like a page that has lost its 3D.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { viewIn } from "../../deploy/landing.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("the dev server does not start without the city it was told to show", () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "site-preview-"));
  try {
    for (const named of [empty, path.join(empty, "nowhere")]) {
      const run = spawnSync(process.execPath, ["scripts/dev.mjs"], { cwd: ROOT, env: { ...process.env, SITE_LANDING: named, SITE_PERSONAL_HOME: "1", PORT: "0" }, encoding: "utf8", timeout: 20_000 });
      assert.equal(run.status, 1, run.stdout + run.stderr);
      assert.match(run.stderr, /holds no live city[\s\S]*run preview/);
    }
    assert.equal(viewIn(empty), null);
    fs.writeFileSync(path.join(empty, "view-0a1b.json"), "{}");
    assert.equal(viewIn(empty), "view-0a1b.json");
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});

test("the city's build writes where its --out says, from where it is run", () => {
  assert.match(fs.readFileSync(path.join(ROOT, "../../engine/sf/build.mjs"), "utf8"), /const out = arg\('out', null\) \? resolve\(arg\('out'\)\)/);
});
