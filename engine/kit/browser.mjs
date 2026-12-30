// Install the kit's native browser modules at their public paths. A checkout has the
// renderer's TypeScript sources. An npm tarball carries this same tree already prepared.
import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

const root = import.meta.dirname;
const browser = path.join(root, 'browser');
// The tarball carries one file of src/ too (`voxelmorphism/hardware-theme`), so the folder alone does not tell.
const isCheckout = ['js', 'ts'].some((ext) => fs.existsSync(path.join(root, `src/engine.${ext}`)));

/** A module by the name it had as `.js` or `.mjs`, or the `.ts` it was renamed to (#2877). */
const source = (file) => (!fs.existsSync(file) && fs.existsSync(file.replace(/m?js$/, 'ts')) ? file.replace(/m?js$/, 'ts') : file);
/** Relative `.ts` addresses (imports, and `new URL` beside the module) written as the browser asks for them. */
const addressed = (js, ext = () => '.js') => js.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|new URL\(\s*)(['"])(\.{1,2}\/[^'"?$]+?)\.ts\b/g, (_, lead, quote, stem) => `${lead}${quote}${stem}${ext(stem)}`);

/** package.json's `exports` and `files` name plain JavaScript, and Node strips no types under node_modules: where one of
 * those modules is now TypeScript (#2877), write it beside its source, so that a packed tarball still holds it. */
export function plainExports(dir = root) {
  const { exports, files } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const named = [...new Set([...Object.values(exports), ...files].map((name) => path.posix.normalize(name)))];
  const written = named.filter((name) => /^(?!browser\/).*\.m?js$/.test(name)
    && !name.includes('*') && fs.existsSync(path.join(dir, name.replace(/m?js$/, 'ts'))));
  for (const name of written) {
    const beside = (stem) => (named.includes(path.posix.join(path.posix.dirname(name), `${stem}.mjs`)) ? '.mjs' : '.js');
    fs.writeFileSync(path.join(dir, name), addressed(stripTypeScriptTypes(fs.readFileSync(path.join(dir, name.replace(/m?js$/, 'ts')), 'utf8')), beside));
  }
  return written;
}

/** The engine modules a page with the kit loads, by their path under engine/, with their types stripped. It follows what
 * each imports at run time (type-only imports are gone first), so a new import cannot leave a page with a missing
 * module (#1753). */
export function engineModules() {
  const found = new Map();
  const queue = ['kit/src/engine.js', 'blocks/renderer.ts', 'blocks/stage.ts', 'blocks/pass.ts', 'probe/gpu.ts', 'page/pipeline-registry.ts'];
  for (const file of queue) {
    if (found.has(file)) continue;
    const from = source(path.resolve(root, '..', file)), text = fs.readFileSync(from, 'utf8');
    const js = from.endsWith('.ts') ? stripTypeScriptTypes(text) : text;
    found.set(file, js);
    if (from.endsWith('.ts')) {
      for (const [, spec] of js.matchAll(/(?:\bfrom|^\s*import)\s*['"](\.{1,2}\/[^'"]+\.ts)['"]/gm)) {
        queue.push(path.posix.join(path.posix.dirname(file), spec));
      }
    }
  }
  return found;
}

export function copyModules(out) {
  if (!isCheckout) {
    fs.cpSync(browser, out, { recursive: true });
    return;
  }
  const kit = path.join(out, 'kit');
  const src = path.join(root, 'src');
  fs.cpSync(src, path.join(kit, 'src'), { recursive: true, filter: (from) => !from.endsWith('.ts') });
  // What has been renamed to TypeScript reaches the browser as `.js`, and every address of it with it.
  for (const file of fs.readdirSync(src, { recursive: true })) {
    if (!/\.(js|ts)$/.test(file) || file.endsWith('.d.ts')) continue;
    const text = fs.readFileSync(path.join(src, file), 'utf8');
    const js = addressed(file.endsWith('.ts') ? stripTypeScriptTypes(text) : text);
    if (js !== text) fs.writeFileSync(path.join(kit, 'src', file.replace(/ts$/, 'js')), js);
  }
  // The same modules the engine serves, with browser .js addresses.
  for (const [file, js] of engineModules()) {
    const dest = path.join(out, file.replace(/\.ts$/, '.js'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, addressed(js));
  }
}

if (import.meta.main && isCheckout) {
  plainExports();
  fs.rmSync(browser, { recursive: true, force: true });
  copyModules(browser);
}
