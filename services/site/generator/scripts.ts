// The site's browser scripts, where one is written in TypeScript (#2877): a browser gets `.js` at the address it
// always had, with the types stripped, and every address of it written the same way.
import fs from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";

const addressed = (js: string): string => js.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|new URL\(\s*)(['"])((?:\.{1,2})?\/[^'"?$]+?)\.ts\b/g, "$1$2$3.js");

/** The source without its types. Node leaves spaces where they stood: a line that held nothing else goes, and so do the
 *  spaces at a line's end, so that a page does not load them. */
function untyped(text: string): string {
  const before = text.split("\n");
  return stripTypeScriptTypes(text).split("\n").flatMap((line, i) => (line === before[i] ? [line] : line.trim() ? [line.trimEnd()] : [])).join("\n");
}

/** After `from` (a folder of the site's source) was copied to `to`: its TypeScript there becomes JavaScript. */
export function plainScripts(from: string, to: string) {
  // with no encoding asked for, the names are strings
  for (const file of fs.readdirSync(from, { recursive: true }) as string[]) {
    if (!/\.(js|ts)$/.test(file) || file.endsWith(".d.ts") || !fs.existsSync(path.join(to, file))) continue;
    const text = fs.readFileSync(path.join(from, file), "utf8");
    const js = addressed(file.endsWith(".ts") ? untyped(text) : text);
    if (file.endsWith(".ts")) fs.rmSync(path.join(to, file));
    if (file.endsWith(".ts") || js !== text) fs.writeFileSync(path.join(to, file.replace(/ts$/, "js")), js);
  }
}
