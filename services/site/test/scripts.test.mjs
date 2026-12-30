import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadFeatures } from "../generator/features.ts";
import { plainScripts } from "../generator/scripts.ts";

const scratch = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vw-site-scripts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (dir, file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };

test("a browser script renamed to TypeScript is published as .js at the same address (#2877)", (t) => {
  const dir = scratch(t), from = path.join(dir, "static"), to = path.join(dir, "out");
  put(from, "home/sky.ts", "export const sky: number = 1\n");
  put(from, "home/typed.ts", "interface Fog {\n  low: number;\n}\nexport const words = `one\n\n  two  \n`;\nexport let fog: Fog | null\n");
  put(from, "home/home.js", 'import { sky } from "./sky.ts"\n');
  fs.cpSync(from, to, { recursive: true });
  plainScripts(from, to);
  assert.deepEqual(fs.readdirSync(path.join(to, "home")).sort(), ["home.js", "sky.js", "typed.js"]);
  assert.doesNotMatch(fs.readFileSync(path.join(to, "home/sky.js"), "utf8"), /number/);
  // no line is left where a type stood, and the text of a string stays as it is
  assert.equal(fs.readFileSync(path.join(to, "home/typed.js"), "utf8"), "export const words = `one\n\n  two  \n`;\nexport let fog\n");
  assert.equal(fs.readFileSync(path.join(to, "home/home.js"), "utf8"), 'import { sky } from "./sky.js"\n');
});

test("a feature's hooks may be feature.ts, and not both (#2877)", async (t) => {
  const featuresDir = scratch(t), site = { flags: { typed: true, twice: true } };
  put(featuresDir, "typed/feature.ts", 'export default { head: (): string => "<meta>" };\n');
  put(featuresDir, "twice/feature.ts", "export default {};\n");
  put(featuresDir, "twice/feature.mjs", "export default {};\n");
  const { features, errors } = await loadFeatures(site, { featuresDir });
  assert.equal(features.find((f) => f.name === "typed").hooks.head(), "<meta>");
  assert.match(errors.join("\n"), /features\/twice\/ has both feature\.mjs and feature\.ts/);
});
