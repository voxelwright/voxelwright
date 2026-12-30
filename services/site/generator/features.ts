// Loads the features whose flag is on. See lib/flags.ts and features/README.md.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { flagsOn } from "../lib/flags.ts";
import type { Site } from "./build.ts";
import type { LayoutPage, Page } from "./pages.ts";
import type { Post } from "./posts.ts";

/** What a feature's feature.mjs or feature.ts exports by default (features/README.md). */
export interface Hooks {
  head?: (page: LayoutPage, site: Site) => string | undefined;
  bodyEnd?: (page: LayoutPage, site: Site) => string | undefined;
  /** Extra pages, taken for pages that may lack anything: build.ts checks each one before it takes it. */
  pages?: (site: Site, o: { posts: Post[] }) => Partial<Page>[] | undefined | Promise<Partial<Page>[] | undefined>;
}

export interface Feature {
  name: string;
  dir: string;
  staticDir: string | null;
  hooks: Hooks;
}

/** Features in name order. Nothing under featuresDir is read for a feature that is off. */
export async function loadFeatures(site: Site, { featuresDir, dev = false }: { featuresDir: string; dev?: boolean }): Promise<{ features: Feature[]; errors: string[] }> {
  const { on, errors } = flagsOn(site, { dev });
  const features: Feature[] = [];
  for (const name of on) {
    const dir = path.join(featuresDir, name);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      errors.push(`Flag "${name}" is on, but there is no features/${name}/ folder.`);
      continue;
    }
    // feature.mjs, or the same written in TypeScript (#2877): one of them.
    const written = ["feature.mjs", "feature.ts"].filter((f) => fs.existsSync(path.join(dir, f)));
    if (written.length > 1) errors.push(`features/${name}/ has both ${written.join(" and ")}: delete one.`);
    const file = written.length === 1 ? path.join(dir, written[0]) : null;
    // what a feature exports is taken for hooks; the loop below reports what is not one
    let hooks: Record<string, unknown> = {};
    if (file) {
      hooks = (await import(pathToFileURL(file).href)).default ?? {};
      for (const key of Object.keys(hooks)) {
        if (!["head", "bodyEnd", "pages"].includes(key) || typeof hooks[key] !== "function") errors.push(`features/${name}/${written[0]}: "${key}" is not a hook. Hooks are the functions head, bodyEnd and pages.`);
      }
    }
    const staticDir = path.join(dir, "static");
    features.push({ name, dir, staticDir: fs.existsSync(staticDir) ? staticDir : null, hooks: hooks as Hooks });
  }
  return { features, errors };
}

/** Adds each feature's head and bodyEnd output to a finished page. */
export function inject(html: string, page: LayoutPage, site: Site, features: Feature[]): string {
  const head = features.map((f) => f.hooks.head?.(page, site) ?? "").join("");
  const end = features.map((f) => f.hooks.bodyEnd?.(page, site) ?? "").join("");
  if (head) {
    const at = html.indexOf("</head>");
    if (at < 0) throw new Error(`A feature adds to <head>, but the layout for ${page.path ?? "a page"} has no </head>.`);
    html = html.slice(0, at) + head + html.slice(at);
  }
  if (end) {
    const at = html.lastIndexOf("</body>");
    if (at < 0) throw new Error(`A feature adds to the end of <body>, but the layout for ${page.path ?? "a page"} has no </body>.`);
    html = html.slice(0, at) + end + html.slice(at);
  }
  return html;
}
