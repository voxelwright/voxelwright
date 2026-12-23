// npm run preview: zahynailo.dev's front page as a visitor gets it, from this checkout. Builds the live city with the
// eggs' own videos (the local media the deploy ships, services/deploy/ship.mjs), then runs the dev server with it.
//
//   npm --prefix services/site run preview [-- --no-build]     PORT=4321
//
// `npm run dev` alone shows whatever engine/dist-sf/landing/ holds, or the still when it holds nothing.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveEggMedia } from "../../deploy/ship.mjs";
import { viewIn } from "../../deploy/landing.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.resolve(ROOT, "../../engine/dist-sf-home"), LANDING = path.join(OUT, "landing");
if (!process.argv.includes("--no-build") || !viewIn(LANDING)) {
  const media = resolveEggMedia({ publicOnly: false });
  console.log(`Building the live city into ${OUT} (a minute or two)${media ? "" : ", without the eggs' videos: this computer has none"} …`);
  const env = { ...process.env, ...(media ? { VOXELWRIGHT_EGG_MEDIA: media } : {}) };
  const { status } = spawnSync(process.execPath, [path.resolve(ROOT, "../../engine/sf/build.mjs"), "--fast", "--browser-core", "--out", OUT], { cwd: path.resolve(ROOT, "../../engine"), env, stdio: ["ignore", "ignore", "inherit"] });
  if (status !== 0) process.exit(status ?? 1);
}
fs.accessSync(LANDING);
process.env.SITE_LANDING = LANDING;
await import("./dev.mjs");
