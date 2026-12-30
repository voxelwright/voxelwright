// npm run build: what a deploy takes, into dist/: the front page at /, the blog's styles, scripts and renderer, and no
// posts. The deployed Worker makes the blog's pages from the post store (generator/store.ts).
// With --posts: the whole blog as static files instead, from the published posts in posts/, for the browser checks.
// With --dev: every post in posts/, drafts included, and the live-reload script, into .dev/ (npm run dev).
// Set SITE_PERSONAL_HOME=0 to omit the personal front page at /.
import path from "node:path";
import { build, ContentError } from "../generator/build.ts";
import { personalHomeOn } from "../generator/front.ts";

const dev = process.argv.includes("--dev");
const shell = !dev && !process.argv.includes("--posts");
const outName = dev ? ".dev" : "dist";
const outDir = path.resolve(import.meta.dirname, "..", outName);
const personalHome = personalHomeOn(process.env, true);
const started = performance.now();
try {
  // @ts-expect-error generator/build.ts omits `= undefined` on `site` (defaults it with `??=` on line 39)
  const { posts, pages } = await build({ outDir, drafts: dev, dev, personalHome, shell });
  const made = shell ? "Built the blog's shell" : `Built ${pages.length} pages`;
  const counted = shell ? "posts come from the store" : `${posts.length} posts${dev ? ", drafts included" : ""}`;
  console.log(`${made}${personalHome ? " + personal home" : ""} (${counted}) into ${outName}/ in ${Math.round(performance.now() - started)} ms.`);
} catch (e) {
  if (!(e instanceof ContentError)) throw e;
  console.error(e.message);
  process.exit(1);
}
