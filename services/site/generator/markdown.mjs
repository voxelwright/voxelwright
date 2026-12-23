// render.mjs in Node: Shiki's full bundle, and post folders on disk.
import fs from "node:fs";
import path from "node:path";
import { createHighlighter } from "shiki";
import { LANGS, THEMES, renderPost as render, useHighlighter } from "./render.mjs";

export { ContentError, LANGS, renderInline, THEMES } from "./render.mjs";

useHighlighter(await createHighlighter({ themes: THEMES, langs: LANGS }));

/** render.mjs `renderPost` for a post whose files are in `ctx.dir`. */
export const renderPost = (source, { dir, ...ctx }) => render(source, { ...ctx, folder: {
  name: path.relative(process.cwd(), dir) || ".",
  has: (file) => fs.existsSync(path.join(dir, file)),
  text: (file) => fs.readFileSync(path.join(dir, file), "utf8"),
} });
