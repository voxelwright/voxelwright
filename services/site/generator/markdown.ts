// render.ts in Node: Shiki's full bundle, and post folders on disk.
import fs from "node:fs";
import path from "node:path";
import { createHighlighter } from "shiki";
import { LANGS, THEMES, renderPost as render, useHighlighter } from "./render.ts";
import type { RenderContext, RenderResult } from "./render.ts";

export { ContentError, LANGS, renderInline, THEMES } from "./render.ts";
export type { RenderContext, Rendered, RenderResult } from "./render.ts";

/** A render context for a post on disk: its folder's path in place of the folder. */
export type DiskRenderContext = Omit<RenderContext, "folder"> & { dir: string };

useHighlighter(await createHighlighter({ themes: THEMES, langs: LANGS }));

/** render.ts `renderPost` for a post whose files are in `ctx.dir`. */
export const renderPost = (source: string, { dir, ...ctx }: DiskRenderContext): RenderResult => render(source, { ...ctx, folder: {
  name: path.relative(process.cwd(), dir) || ".",
  has: (file: string) => fs.existsSync(path.join(dir, file)),
  text: (file: string) => fs.readFileSync(path.join(dir, file), "utf8"),
} });
