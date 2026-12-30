// The kit's hardware sheets cut down to one page's markup (engine/kit/tools/trim-css.mjs), minified, for a page that
// carries its CSS inline: the front page's controls and /lite/.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { trimHardwareCss } from "voxelmorphism/trim-css";

export const KIT_ROOT = path.dirname(fileURLToPath(import.meta.resolve("voxelmorphism/voxelmorphism.css")));

/**
 * @param {string} markup every element the page has or will have
 * @param {string} own the page's sheet
 */
export function trimmedHardwareCss(markup: string, own: string) {
  return transformSync(trimHardwareCss(markup, own), { loader: "css", minify: true }).code.trim();
}
