// The kit's one stylesheet is put together from its parts' own files.
//   node tools/css.mjs           writes voxelmorphism.css
//   node tools/css.mjs --check   exit 1 if that file is not what the parts would make
// css/_kit.css comes first (the tokens, the first parts, the lit look); every other file in css/
// follows in the order of their names. Edit those files, never the one they make.
import { existsSync, readFileSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The hardware parts, in the order they are laid on: what a build is made of, the light, then one sheet a part. */
export const HARDWARE_CSS_FILES = [
  'hardware-case.css', 'hardware-craft.css', 'hardware-dial.css', 'hardware-display.css', 'hardware-gpu.css', 'hardware-key.css',
  'hardware-lamp.css', 'hardware-light.css', 'hardware-module.css', 'hardware-octagon.css', 'hardware-segments.css',
  'hardware-slide.css', 'hardware-swatch.css', 'hardware-window.css',
];

/** Those sheets as one text, for a page that carries them itself and for the checks that read them. */
export const hardwareCss = (dir = new URL('../css/', import.meta.url)) => HARDWARE_CSS_FILES.map((name) => readFileSync(new URL(name, dir), 'utf8')).join('\n');

/** `text` cut at every top-level `at`: not inside brackets, braces or quotes. */
const cut = (text, at) => {
  const parts = [];
  let depth = 0, quote = '', from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { depth--; if (at === '}' && c === '}' && !depth) { parts.push(text.slice(from, i + 1)); from = i + 1; } }
    else if (c === at && !depth) { parts.push(text.slice(from, i)); from = i + 1; }
  }
  parts.push(text.slice(from));
  return parts.map((part) => part.trim()).filter(Boolean);
};

/**
 * The hardware sheets with only what `parts` (class names) wear, for a page that shows a few of them before the kit's
 * stylesheet can come (the realm's loader). Rules for other parts go, and so do the tokens that neither they nor `own`,
 * the page's own sheet, read.
 */
export function hardwareCssFor(parts, own = '', dir) {
  const worn = new Set(parts);
  const wears = (selector) => {
    const names = selector.match(/\.vx-[\w-]+/g);
    return names ? names.every((name) => worn.has(name.slice(1))) : selector.startsWith(':scope') || selector.startsWith('[class*=');
  };
  const keep = (css) => cut(css, '}').map((rule) => {
    const open = rule.indexOf('{'), head = rule.slice(0, open).trim(), body = rule.slice(open + 1, -1).trim();
    if (/^@(media|scope|supports)\b/.test(head)) { const inner = keep(body); return inner && `${head}{${inner}}`; }
    // `:is(.a, .b)` with only .a worn is still a rule for .a
    const selectors = cut(head.replace(/(?<!:not\([^)]*):is\(([^()]*)\)/g, (all, list) => {
      const left = cut(list, ',').filter((s) => !/\.vx-/.test(s) || wears(s));
      return left.length ? `:is(${left.join(', ')})` : all;
    }), ',').filter(wears);
    return selectors.length ? `${selectors.join(',')}{${cut(body, ';').join(';')}}` : '';
  }).join('');
  let css = keep(hardwareCss(dir).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' '));
  for (let before = ''; before !== css;) {
    before = css;
    const read = new Set([...(css + own).matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
    css = css.replace(/\{([^{}]*)\}/g, (_, body) => `{${cut(body, ';').filter((d) => !d.startsWith('--') || read.has(d.slice(0, d.indexOf(':')).trim())).join(';')}}`)
      .replace(/[^{}]+\{\}/g, '');
  }
  return css;
}

/**
 * Subset of `kit/css/` used by the 3D game & Car Podium (`dist-sf` / `dist-podium`): core tokens,
 * fonts, hardware-v2/craft/gpu surfaces, and the interactive primitives referenced by `engine/page/`.
 * Omits ~55 SaaS/documentation component stylesheets that `site/` and `showcase/` use via full `voxelmorphism.css`.
 */
export const GAME_CSS_FILES = [
  '_kit.css',
  'badge.css',
  'checkbox.css',
  ...HARDWARE_CSS_FILES,
  'hardware-v2.css',
  'instrument.css',
  'kbd.css',
  'navs.css',
  'popover.css',
  'rotary.css',
  'scroll-area.css',
  'sheet.css',
  'skeleton.css',
  'table.css',
  'toggle-group.css',
  'tooltip.css',
];

/**
 * Assembles the game-only stylesheet from `<kitDir>/css/`, falling back to `<kitDir>/voxelmorphism.css`
 * when `<kitDir>/css/` is absent (for example in minimal test fixtures).
 * @param {string} kitDir
 */
export function assembleGameCss(kitDir) {
  const cssDir = join(kitDir, 'css');
  if (!existsSync(join(cssDir, '_kit.css'))) {
    return readFileSync(join(kitDir, 'voxelmorphism.css'), 'utf8');
  }
  let css = `/* Game subset of voxelmorphism.css (${GAME_CSS_FILES.length} files from kit/css/). */\n\n`;
  css += readFileSync(join(cssDir, '_kit.css'), 'utf8').trimEnd() + '\n';
  for (const n of GAME_CSS_FILES.slice(1)) {
    const p = join(cssDir, n);
    if (!existsSync(p)) continue;
    css += `\n/* ==== css/${n} ==== */\n\n` + readFileSync(p, 'utf8').trimEnd() + '\n';
  }
  return css;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = new URL('../css/', import.meta.url);
  const out = new URL('../voxelmorphism.css', import.meta.url);
  const names = (await readdir(dir)).filter((n) => n.endsWith('.css') && n !== '_kit.css').sort();
  let css = `/* Made by tools/css.mjs from css/_kit.css and the ${names.length} files beside it. Do not edit: edit those, and run it again. */\n\n`;
  css += (await readFile(new URL('_kit.css', dir), 'utf8')).trimEnd() + '\n';
  for (const n of names) css += `\n/* ==== css/${n} ==== */\n\n` + (await readFile(new URL(n, dir), 'utf8')).trimEnd() + '\n';
  if (process.argv.includes('--check')) {
    const have = await readFile(out, 'utf8').catch(() => '');
    if (have !== css) { console.log('FAIL voxelmorphism.css is not what css/ makes: run node tools/css.mjs'); process.exit(1); }
    console.log(`ok   voxelmorphism.css is what css/ makes (${names.length + 1} files, ${css.length} bytes)`);
  } else {
    await writeFile(out, css);
    console.log(`voxelmorphism.css: ${names.length + 1} files, ${css.length} bytes`);
  }
}
