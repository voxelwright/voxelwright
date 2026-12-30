// Bundles what the drafts editor renders a post with when it is published (lib/editor/publish-render.ts).
// Its own files, asked for only on a publish: Shiki's grammars are most of it.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

/** @returns {Promise<string>} the renderer's name: it changes when what it makes of a post may have */
export async function buildPublishRenderer(outdir: string): Promise<string> {
  const { metafile } = await build({
    absWorkingDir: path.resolve(import.meta.dirname, ".."),
    entryPoints: { render: "lib/editor/publish-render.ts" },
    outdir, bundle: true, splitting: true, format: "esm", target: "es2024", platform: "browser",
    chunkNames: "[name]-[hash]", entryNames: "[name]", minify: true, legalComments: "none", metafile: true,
  });
  const hash = createHash("sha256");
  for (const file of Object.keys(metafile.outputs).sort()) hash.update(await readFile(path.resolve(import.meta.dirname, "..", file)));
  const renderer = hash.digest("hex").slice(0, 12);
  // beside the code it names, so an editor opened before a deploy still says what it rendered with
  await writeFile(path.join(outdir, "version.json"), JSON.stringify({ renderer }));
  return renderer;
}
