#!/usr/bin/env node
// Back up dev-blog-worthy captures (screenshots, before/after frames, clips) from worktrees, ~/.cache
// and ~/.village into the private backup's dev-blog/inbox/, so worktrees and caches can be deleted.
//
//   node scripts/devblog-harvest.mjs [--dry-run] [--root <dir>]... [--since YYYY-MM-DD]
//   node scripts/devblog-harvest.mjs --verify <dir>     exit 0 only if every capture under <dir> is backed up
//
// What it keeps is decided by rules in this file, not by a person or a model: references, eggs, bake
// textures, brand art and build output are excluded; exact copies are uploaded once; a folder of many
// frames becomes one clip (a numbered sequence) or an even sample of SAMPLE_MAX stills.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { REMOTE, CACHE_DIR } from './devblog-media.mjs';

const HOME = os.homedir();
const IMG = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const VID = new Set(['.mp4', '.webm', '.mov', '.mkv']);
export const MIN_BYTES = 40_000;
export const MIN_SIDE = 480;
export const SAMPLE_MAX = 24;
export const SEQUENCE_MIN = 30;
export const GROUP_MAX = 60;
const LEDGER = path.join(CACHE_DIR, 'harvest-ledger.json');
const STAGE = path.join(CACHE_DIR, 'harvest-stage');

// Any path segment matching one of these is never backed up to the blog library.
export const EXCLUDE_DIRS = [
  /^(node_modules|target|\.git|dist|dist-.*|build|out-wasm|pkg|coverage)$/,
  /^(eggs|brands|badges|masks|valet|icons|loaders|fixtures|static|og|showcase|handoffs)$/,
  /(^|[-_.])refs?$/, /^references?$/, /^photos$/, /^(cache|terrain|\.cloudflare|\.wrangler|\.vite)$/, /^private/, /^inbox$/,
  /^(packs|graph|graphs|facade-paint|inputs|releases|tiles|naip|lidar|panoramas|mapillary|ears|heavy)$/,
  /^(ui-refs|attachments)$/,
];
const EXCLUDE_FILES = [/^loader-(podium|card)-/i, /-(ground|surface|albedo|normal|height|mask)\.(png|webp)$/i, /^icon[-_]/i, /^favicon/i, /^og[-_]/i];

export function isExcluded(rel) {
  const parts = rel.split(/[\\/]/);
  const file = parts.pop();
  if (parts.some(p => EXCLUDE_DIRS.some(re => re.test(p)))) return true;
  return EXCLUDE_FILES.some(re => re.test(file));
}

// ~/.cache holds other programs' caches too; only these names are ours.
const CACHE_OURS = /^(vw|voxelwright|road\d|intro-|realm-|sf-|style-c|c2$|steiner|motion)/i;

function defaultRoots() {
  const roots = [];
  const wt = path.join(HOME, '.t3', 'worktrees', 'voxelwright');
  for (const d of safeList(wt)) roots.push({ kind: 'worktree', dir: path.join(wt, d) });
  for (const main of ['voxelwright', 'Voxelwright']) {
    const p = path.join(HOME, main);
    if (fs.existsSync(path.join(p, '.git'))) roots.push({ kind: 'worktree', dir: p });
  }
  const cache = path.join(HOME, '.cache');
  for (const d of safeList(cache)) if (CACHE_OURS.test(d)) roots.push({ kind: 'cache', dir: path.join(cache, d) });
  roots.push({ kind: 'village', dir: path.join(HOME, '.village', 'engine') });
  return roots.filter(r => fs.statSync(r.dir, { throwIfNoEntry: false })?.isDirectory());
}

function safeList(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function walk(dir, base, out) {
  for (const e of safeList(dir).sort()) {
    const full = path.join(dir, e);
    const rel = path.relative(base, full);
    let st;
    try { st = fs.lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (!EXCLUDE_DIRS.some(re => re.test(e))) walk(full, base, out);
    } else if (st.isFile()) out.push({ full, rel, size: st.size, mtime: st.mtimeMs });
  }
}

// Worktrees: only files git ignores (captures, check output). Tracked files are already in git.
function listWorktree(dir) {
  let names;
  try {
    names = execFileSync('git', ['-C', dir, 'ls-files', '-z', '-o', '-i', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0').filter(Boolean);
  } catch { return []; }
  const out = [];
  for (const rel of names) {
    const ext = path.extname(rel).toLowerCase();
    if (!IMG.has(ext) && !VID.has(ext)) continue;
    const full = path.join(dir, rel);
    const st = fs.statSync(full, { throwIfNoEntry: false });
    if (st?.isFile()) out.push({ full, rel, size: st.size, mtime: st.mtimeMs });
  }
  return out;
}

function branchOf(dir) {
  try { return execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

// An issue number stands alone (`/1662/`, `vw-1440`) or follows one of our folder prefixes
// (`vw1423`, `road1406`, `i1160`); dates (`2026-12`), sizes (`3840x2160`) and coordinates are not issues.
export function issueOf(...hints) {
  const re = /(?:^|[/_#.-]|\b(?:vw|road|shop|aim|issue|i))(\d{2,4})(?![\d.x]|-\d\d)/gi;
  for (const h of hints) {
    for (const m of String(h || '').matchAll(re)) if (Number(m[1]) >= 10) return m[1];
  }
  return null;
}

const slugify = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'misc';
const day = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function sha(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function dims(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const [w, h] = out.trim().split(',').map(Number);
    return w && h ? [w, h] : null;
  } catch { return null; }
}

// Turn the scan of one root into candidates, each with a group (date + issue + folder) and a label.
function collect(root, since) {
  const files = root.kind === 'worktree' ? listWorktree(root.dir) : (() => { const o = []; walk(root.dir, root.dir, o); return o; })();
  const branch = root.kind === 'worktree' ? branchOf(root.dir) : '';
  const rootName = root.kind === 'worktree' ? '' : path.basename(root.dir);
  const out = [];
  for (const f of files) {
    const ext = path.extname(f.rel).toLowerCase();
    if (!IMG.has(ext) && !VID.has(ext)) continue;
    if (f.size < MIN_BYTES) continue;
    if (isExcluded(f.rel)) continue;
    if (since && day(f.mtime) < since) continue;
    const relDir = path.dirname(f.rel);
    const issue = issueOf(branch, rootName, relDir);
    const where = root.kind === 'worktree' ? relDir : path.join(rootName, relDir);
    out.push({
      ...f, ext, video: VID.has(ext), where, issue, branch,
      dirKey: `${root.dir}\0${relDir}`,
      label: slugify(branch.replace(/^(feature|t3)\//, '').replace(/^\d+-/, '') || rootName || 'capture'),
    });
  }
  return out;
}

const evenly = (n, k) => Array.from({ length: k }, (_, i) => Math.round((i * (n - 1)) / (k - 1)));

// Many stills in one folder: a numbered run of same-sized frames becomes a clip, anything else is
// sampled evenly in time. Returns { keep, sequences, dropped }.
export function thin(cands) {
  const byDir = new Map();
  for (const c of cands) (byDir.get(c.dirKey) || byDir.set(c.dirKey, []).get(c.dirKey)).push(c);
  const keep = [], sequences = [], dropped = [];
  for (const list of byDir.values()) {
    const stills = list.filter(c => !c.video).sort((a, b) => a.mtime - b.mtime);
    keep.push(...list.filter(c => c.video));
    if (stills.length <= SAMPLE_MAX) { keep.push(...stills); continue; }
    const numbered = stills.filter(c => /\d{3,}\.\w+$/.test(c.rel));
    if (numbered.length >= SEQUENCE_MIN && numbered.length >= stills.length * 0.8) {
      sequences.push(numbered.sort((a, b) => a.rel.localeCompare(b.rel, 'en', { numeric: true })));
      dropped.push(...stills.filter(c => !numbered.includes(c)));
      continue;
    }
    const picked = new Set(evenly(stills.length, SAMPLE_MAX));
    stills.forEach((c, i) => (picked.has(i) ? keep : dropped).push(c));
  }
  return { keep, sequences, dropped };
}

// One harvest at a time: the stage folder and the ledger are shared. A lock whose process is gone is stale.
const LOCK = path.join(CACHE_DIR, 'harvest.lock');
function takeLock() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  try {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'));
    if (pid && pid !== process.pid) { try { process.kill(pid, 0); return false; } catch { /* stale */ } }
  } catch { /* no lock */ }
  fs.writeFileSync(LOCK, String(process.pid));
  process.on('exit', () => { try { if (Number(fs.readFileSync(LOCK, 'utf8')) === process.pid) fs.rmSync(LOCK); } catch { /* gone */ } });
  return true;
}

function loadLedger() {
  try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch { return { files: {}, shas: {} }; }
}
function saveLedger(l) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(LEDGER + '.tmp', JSON.stringify(l));
  fs.renameSync(LEDGER + '.tmp', LEDGER);
}
const fileKey = c => `${c.full}|${c.size}|${Math.round(c.mtime)}`;

function groupDir(c) {
  const d = day(c.mtime);
  return path.join(d.slice(0, 7), `${d}_${c.issue ? `${c.issue}-` : ''}${c.label}`);
}

function encodeStill(src, dst) {
  // Screenshots stay full detail up to 4K on the long side; PNG becomes JPEG q90 (about a fifth of the size).
  execFileSync('magick', [src + '[0]', '-resize', '3840x3840>', '-quality', '90', dst]);
}
function encodeClip(src, dst) {
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-c:v', 'libx264', '-preset', 'medium', '-crf', '23',
    '-vf', "scale='min(1920,iw)':-2", '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'aac', '-b:a', '128k', dst]);
}
function encodeSequence(frames, dst) {
  const listFile = dst + '.txt';
  fs.writeFileSync(listFile, frames.map(f => `file '${f.full.replace(/'/g, "'\\''")}'\nduration 0.0833`).join('\n') + '\n');
  try {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c:v', 'libx264', '-preset', 'medium',
      '-crf', '23', '-vf', "scale='min(1920,iw)':-2,fps=12", '-pix_fmt', 'yuv420p', '-movflags', '+faststart', dst]);
  } finally { fs.rmSync(listFile, { force: true }); }
}

function notes(group, items) {
  const first = items[0];
  const lines = [
    `# ${path.basename(group)}`, '',
    `- Date: ${day(first.mtime)}`,
    first.issue ? `- Issue: #${first.issue}` : '- Issue: unknown',
    first.branch ? `- Branch: ${first.branch}` : null,
    `- Harvested: ${new Date().toISOString().slice(0, 10)} by scripts/devblog-harvest.mjs (not curated yet)`,
    '', '| File | From |', '| --- | --- |',
    ...items.map(i => `| ${i.out} | ${i.where}${i.frames ? ` (${i.frames} frames)` : ''} |`),
  ];
  return lines.filter(l => l !== null).join('\n') + '\n';
}

function run(flags) {
  const dry = !!flags['dry-run'];
  const roots = flags.root ? flags.root.map(d => ({ kind: fs.existsSync(path.join(d, '.git')) ? 'worktree' : 'cache', dir: path.resolve(d) })) : defaultRoots();
  const ledger = loadLedger();
  const cands = roots.flatMap(r => collect(r, flags.since)).filter(c => !ledger.files[fileKey(c)]);
  const { keep, sequences, dropped } = thin(cands);

  // Exact copies (same bytes in several worktrees) upload once; tiny images are not blog material.
  const plan = [];
  for (const c of keep) {
    if (!c.video) {
      const wh = dims(c.full);
      if (!wh || Math.min(...wh) < MIN_SIDE) { ledger.files[fileKey(c)] = { skip: 'small' }; continue; }
    }
    c.sha = sha(c.full);
    if (ledger.shas[c.sha] || plan.some(p => p.sha === c.sha)) { ledger.files[fileKey(c)] = { dup: c.sha }; continue; }
    plan.push(c);
  }
  for (const c of dropped) ledger.files[fileKey(c)] = { skip: 'thinned' };

  const groups = new Map();
  const add = (g, item) => (groups.get(g) || groups.set(g, []).get(g)).push(item);
  for (const c of plan) add(groupDir(c), c);
  // One day of one issue keeps at most GROUP_MAX stills, spread evenly in time.
  for (const [g, items] of groups) {
    const stills = items.filter(i => !i.video).sort((a, b) => a.mtime - b.mtime);
    if (stills.length <= GROUP_MAX) continue;
    const picked = new Set(evenly(stills.length, GROUP_MAX));
    const cut = stills.filter((_, i) => !picked.has(i));
    for (const c of cut) ledger.files[fileKey(c)] = { skip: 'thinned' };
    groups.set(g, items.filter(i => !cut.includes(i)));
  }
  for (const seq of sequences) add(groupDir(seq[0]), { ...seq[0], seq });

  const uploads = [...groups.values()].flat().filter(i => !i.seq);
  const mb = uploads.reduce((s, c) => s + c.size, 0) / 1e6;
  console.log(`${roots.length} roots, ${cands.length} new captures: ${uploads.length} to upload (${mb.toFixed(0)} MB before encoding), ${sequences.length} frame runs to clips, ${dropped.length} thinned out.`);
  for (const [g, items] of [...groups].sort()) console.log(`  ${g}  ${items.length} item(s)  from ${[...new Set(items.map(i => i.where))].slice(0, 2).join(', ')}`);
  if (dry) return 0;
  if (REMOTE.startsWith('unset-backup-remote')) {
    console.error('No backup remote on this machine (set VW_BACKUP_REMOTE or ~/.village/backup-remote). Nothing uploaded.');
    return 2;
  }
  if (!groups.size) { saveLedger(ledger); return 0; }
  if (!takeLock()) { console.error(`Another harvest is running (${LOCK}). Nothing uploaded.`); return 3; }

  fs.rmSync(STAGE, { recursive: true, force: true });
  for (const [g, items] of groups) {
    const dir = path.join(STAGE, g);
    fs.mkdirSync(dir, { recursive: true });
    const used = new Set();
    for (const it of items) {
      const stem = slugify(path.basename(it.rel, it.ext)) + (it.seq ? '-clip' : '');
      let name = stem, n = 1;
      const ext = it.seq || it.video ? '.mp4' : (it.ext === '.png' ? '.jpg' : it.ext);
      while (used.has(name + ext)) name = `${stem}-${++n}`;
      used.add(name + ext);
      it.out = name + ext;
      const dst = path.join(dir, it.out);
      try {
        if (it.seq) { encodeSequence(it.seq, dst); it.frames = it.seq.length; }
        else if (it.video) encodeClip(it.full, dst);
        else if (it.ext === '.png') encodeStill(it.full, dst);
        else fs.copyFileSync(it.full, dst);
      } catch (e) {
        console.error(`  skipped ${it.where}/${path.basename(it.rel)}: ${String(e.message).split('\n')[0]}`);
        fs.rmSync(dst, { force: true });
        it.failed = true;
      }
    }
    const ok = items.filter(i => !i.failed);
    if (ok.length) fs.writeFileSync(path.join(dir, 'NOTES.md'), notes(g, ok));
    else fs.rmSync(dir, { recursive: true, force: true });
    groups.set(g, ok);
  }

  const dest = `${REMOTE}/inbox`;
  execFileSync('rclone', ['copy', STAGE, dest, '--transfers', '8'], { stdio: 'inherit' });
  // Only a byte-for-byte match on the remote marks a capture as backed up.
  execFileSync('rclone', ['check', STAGE, dest, '--one-way'], { stdio: 'inherit' });
  for (const [g, items] of groups) {
    for (const it of items) {
      const remote = `inbox/${g}/${it.out}`;
      for (const src of it.seq || [it]) ledger.files[fileKey(src)] = { remote };
      if (it.sha) ledger.shas[it.sha] = remote;
    }
  }
  saveLedger(ledger);
  fs.rmSync(STAGE, { recursive: true, force: true });
  const n = [...groups.values()].reduce((s, i) => s + i.length, 0);
  console.log(`Uploaded and checked ${n} file(s) in ${groups.size} folder(s) under dev-blog/inbox/.`);
  return 0;
}

// Before deleting a worktree or cache folder: every capture under it must be uploaded, a copy of an
// uploaded file, or deliberately left out (excluded, too small, thinned). Anything else is unsafe.
function verify(dir) {
  const root = { kind: fs.existsSync(path.join(dir, '.git')) ? 'worktree' : 'cache', dir: path.resolve(dir) };
  const ledger = loadLedger();
  const missing = collect(root).filter(c => !ledger.files[fileKey(c)]);
  if (!missing.length) { console.log(`Safe to delete: every capture under ${dir} is backed up or deliberately left out.`); return 0; }
  console.log(`${missing.length} capture(s) under ${dir} are not backed up yet, e.g.:`);
  for (const c of missing.slice(0, 10)) console.log(`  ${c.rel}`);
  console.log(`Run: node scripts/devblog-harvest.mjs --root ${dir}`);
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: flags } = parseArgs({
    options: {
      'dry-run': { type: 'boolean' },
      root: { type: 'string', multiple: true },
      since: { type: 'string' },
      verify: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (flags.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 10).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
    process.exit(0);
  }
  process.exit(flags.verify ? verify(flags.verify) : run(flags));
}
