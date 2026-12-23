// Install the kit's native browser modules at their public paths. A checkout has the
// renderer's TypeScript sources. An npm tarball carries this same tree already prepared.
import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

const root = import.meta.dirname;
const browser = path.join(root, 'browser');
// The tarball carries one file of src/ too (`voxelmorphism/hardware-theme`), so the folder alone does not tell.
const isCheckout = fs.existsSync(path.join(root, 'src/engine.js'));

/** The engine modules a page with the kit loads, by their path under engine/, with their types stripped. It follows what
 * each imports at run time (type-only imports are gone first), so a new import cannot leave a page with a missing
 * module (#1753). */
export function engineModules() {
  const found = new Map();
  const queue = ['kit/src/engine.js', 'blocks/renderer.ts', 'blocks/stage.ts', 'blocks/pass.ts', 'probe/gpu.ts', 'page/pipeline-registry.ts'];
  for (const file of queue) {
    if (found.has(file)) continue;
    const source = fs.readFileSync(path.resolve(root, '..', file), 'utf8');
    const js = file.endsWith('.ts') ? stripTypeScriptTypes(source) : source;
    found.set(file, js);
    if (file.endsWith('.ts')) {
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
  fs.cpSync(path.join(root, 'src'), path.join(kit, 'src'), { recursive: true });
  // The same modules the engine serves, with browser .js addresses.
  for (const [file, js] of engineModules()) {
    const dest = path.join(out, file.replace(/\.ts$/, '.js'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, js.replace(/(from ['"]\.[^'"]*)\.ts(['"])/g, '$1.js$2'));
  }
}

if (import.meta.main && isCheckout) {
  fs.rmSync(browser, { recursive: true, force: true });
  copyModules(browser);
}
