#!/usr/bin/env node
// Voxelwright Dev Blog media library CLI: catalog, search, ingest, and draft post prep.
// Storage: the `dev-blog/` folder of the owner's private cloud backup, reached through a local rclone
// remote that the repository never names (see backupRemote below and AGENTS.md "Backups").
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The rclone remote root of the private backup ("name:" or "name:folder"), from $VW_BACKUP_REMOTE
// or the one line in ~/.village/backup-remote. Machines without either have no backup access.
export function backupRemote() {
  const fromEnv = process.env.VW_BACKUP_REMOTE?.trim();
  if (fromEnv) return fromEnv;
  try {
    return fs.readFileSync(path.join(os.homedir(), '.village', 'backup-remote'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}
const joinRemote = (root, sub) => (root.endsWith(':') || root.endsWith('/') ? root + sub : `${root}/${sub}`);
export const REMOTE = process.env.DEVBLOG_REMOTE || joinRemote(backupRemote() || 'unset-backup-remote:', 'dev-blog');
export const CACHE_DIR = process.env.DEVBLOG_CACHE || path.join(os.homedir(), '.village', 'devblog-cache');

export const TOPICS = {
  '00-highlights-and-trailers': 'Highlights & Trailers',
  '01-world-and-buildings': 'World & Buildings',
  '02-rendering-and-lighting': 'Rendering & Lighting',
  '03-vehicles-and-damage': 'Vehicles & Damage',
  '04-characters-and-animation': 'Characters & Animation',
  '05-gameplay-physics-and-combat': 'Gameplay, Physics & Combat',
  '06-ui-hud-and-mobile': 'UI, HUD & Mobile',
  '07-studio-and-tools': 'Studio & Creator Tools',
};

const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const VID_EXT = new Set(['.mp4', '.webm', '.mov', '.gif']);
const MEDIA_EXT = new Set([...IMG_EXT, ...VID_EXT]);

const HELP = `Usage:
  node scripts/devblog-media.mjs catalog <dir>
      Build catalog.json, CATALOG.md, and README.md inside a staged archive directory.

  node scripts/devblog-media.mjs sync-catalog [--pull | --push <dir>]
      Pull catalog.json and CATALOG.md from ${REMOTE} into ${CACHE_DIR}, or push from <dir>.

  node scripts/devblog-media.mjs search [query] [--topic <prefix>] [--type <video|compare|image>] [--since YYYY-MM-DD] [--issue <num>] [--catalog <path>]
      Search the dev blog media catalog for milestones, before/after pairs, videos, and screenshots.

  node scripts/devblog-media.mjs ingest <src-dir> --topic <00..07-folder> --slug <slug> --date YYYY-MM-DD --title "..." [--issue "#123"] [--tags a,b] [--note "..."] [--source "..."] [--dry-run]
      Normalize before/after pairs, generate side-by-side __compare.jpg previews, transcode .webm to web H.264 .mp4,
      write NOTES.md, upload to ${REMOTE}, and refresh catalog.json & CATALOG.md.

  node scripts/devblog-media.mjs draft <slug> --title "..." [--date YYYY-MM-DD] [--milestones <dir1,dir2>] [--tags a,b] [--since YYYY-MM-DD] [--catalog <path>] [--upload]
      Prepare a draft post folder in services/site/posts/<slug>/ (draft: true) with selected media,
      factual commit/milestone bullets, and an empty outline for the owner to write (never writes prose).
`;

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = flags[k] ? [].concat(flags[k], next) : next;
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function sha256File(filePath) {
  const h = createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex').slice(0, 16);
}

function probeVideo(filePath) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-show_entries', 'format=duration',
      '-of', 'json',
      filePath,
    ], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    const s = parsed.streams?.[0] || {};
    const dur = parsed.format?.duration ? Number(Number(parsed.format.duration).toFixed(1)) : null;
    return { width: s.width || null, height: s.height || null, durationSec: dur };
  } catch {
    return { width: null, height: null, durationSec: null };
  }
}

export function makeSideBySide(beforePath, afterPath, outPath) {
  try {
    const filter = [
      `[0:v]scale=-2:720:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:720:(ow-iw)/2:(oh-ih)/2:color=0x111116,drawbox=x=0:y=0:w=iw:h=36:color=black@0.7:t=fill,drawtext=text='BEFORE':fontcolor=white:fontsize=22:x=14:y=8[left]`,
      `[1:v]scale=-2:720:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:720:(ow-iw)/2:(oh-ih)/2:color=0x111116,drawbox=x=0:y=0:w=iw:h=36:color=black@0.7:t=fill,drawtext=text='AFTER':fontcolor=0x7CFC98:fontsize=22:x=14:y=8[right]`,
      `[left][right]hstack=inputs=2[v]`,
    ].join(';');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', beforePath, '-i', afterPath, '-filter_complex', filter, '-map', '[v]', '-q:v', '3', outPath]);
    return true;
  } catch {
    try {
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', beforePath, '-i', afterPath, '-filter_complex', '[0:v]scale=-2:720[l];[1:v]scale=-2:720[r];[l][r]hstack=inputs=2[v]', '-map', '[v]', '-q:v', '3', outPath]);
      return true;
    } catch {
      return false;
    }
  }
}

export function convertWebmToMp4(srcWebm, dstMp4) {
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-i', srcWebm,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '21',
    '-pix_fmt', 'yuv420p',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-movflags', '+faststart',
    '-an',
    dstMp4,
  ]);
}

function parseNotesMd(notesPath, fallbackDirName) {
  const fallbackDate = (fallbackDirName.match(/^(\d{4}-\d{2}-\d{2})_/) || [])[1] || 'unknown';
  const meta = {
    title: fallbackDirName.replace(/^\d{4}-\d{2}-\d{2}_/, '').replace(/[-_]+/g, ' '),
    date: fallbackDate,
    issue: null,
    source: null,
    tags: [],
    notes: [],
  };
  if (!fs.existsSync(notesPath)) return meta;
  const text = fs.readFileSync(notesPath, 'utf8');
  const h1 = text.match(/^#\s+(.+)$/m);
  if (h1) meta.title = h1[1].trim();
  const dateM = text.match(/^\-\s+\*\*Date:\*\*\s*(.+)$/m);
  if (dateM) meta.date = dateM[1].trim();
  const issueM = text.match(/^\-\s+\*\*Issue \/ PR:\*\*\s*(.+)$/m);
  if (issueM) meta.issue = issueM[1].trim();
  const srcM = text.match(/^\-\s+\*\*Source:\*\*\s*(.+)$/m);
  if (srcM) meta.source = srcM[1].trim();
  const tagsM = text.match(/^\-\s+\*\*Tags:\*\*\s*(.+)$/m);
  if (tagsM) meta.tags = tagsM[1].split(',').map(s => s.trim()).filter(Boolean);
  const notesSec = text.split(/^##\s+Factual notes\s*$/m)[1];
  if (notesSec) {
    meta.notes = notesSec
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.startsWith('- '))
      .map(l => l.slice(2).trim());
  }
  return meta;
}

function walkFiles(dir, relBase = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(full, relBase));
    else if (e.isFile()) out.push({ full, rel: path.relative(relBase, full).split(path.sep).join('/') });
  }
  return out;
}

export function buildCatalog(stageDir) {
  const milestones = [];
  const allVideos = [];
  const allComparisons = [];
  const topicSummary = {};
  let totalImages = 0;
  let totalVideos = 0;
  let totalBytes = 0;

  for (const [topicId, topicLabel] of Object.entries(TOPICS)) {
    const topicDir = path.join(stageDir, topicId);
    topicSummary[topicId] = { label: topicLabel, milestones: 0, images: 0, videos: 0, comparisons: 0, bytes: 0 };
    if (!fs.existsSync(topicDir)) continue;

    const subdirs = fs.readdirSync(topicDir, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name)
      .sort();

    for (const sub of subdirs) {
      const mDir = path.join(topicDir, sub);
      const relDir = `${topicId}/${sub}`;
      const meta = parseNotesMd(path.join(mDir, 'NOTES.md'), sub);
      const files = walkFiles(mDir, mDir);

      const images = [];
      const videos = [];
      const comparisons = [];
      let mBytes = 0;

      // Detect before/after pairs
      const fileSet = new Set(files.map(f => f.rel));
      for (const f of files) {
        const ext = path.extname(f.rel).toLowerCase();
        if (!MEDIA_EXT.has(ext)) continue;
        const st = fs.statSync(f.full);
        mBytes += st.size;
        const entry = {
          file: f.rel,
          drivePath: `${relDir}/${f.rel}`,
          bytes: st.size,
          sha256: sha256File(f.full),
        };
        if (VID_EXT.has(ext)) {
          const v = probeVideo(f.full);
          Object.assign(entry, v);
          videos.push(entry);
          allVideos.push({ ...entry, milestone: relDir, date: meta.date, title: meta.title, topic: topicId });
        } else {
          images.push(entry);
          if (/__compare\.jpg$/i.test(f.rel)) {
            const stem = f.rel.replace(/__compare\.jpg$/i, '');
            const before = [...fileSet].find(x => x.startsWith(`${stem}__before.`)) || null;
            const after = [...fileSet].find(x => x.startsWith(`${stem}__after.`)) || null;
            const pair = { stem, compare: `${relDir}/${f.rel}`, before: before ? `${relDir}/${before}` : null, after: after ? `${relDir}/${after}` : null };
            comparisons.push(pair);
            allComparisons.push({ ...pair, milestone: relDir, date: meta.date, title: meta.title, topic: topicId });
          }
        }
      }

      totalImages += images.length;
      totalVideos += videos.length;
      totalBytes += mBytes;

      topicSummary[topicId].milestones++;
      topicSummary[topicId].images += images.length;
      topicSummary[topicId].videos += videos.length;
      topicSummary[topicId].comparisons += comparisons.length;
      topicSummary[topicId].bytes += mBytes;

      milestones.push({
        id: relDir,
        topic: topicId,
        topicLabel,
        date: meta.date,
        title: meta.title,
        issue: meta.issue,
        source: meta.source,
        tags: meta.tags,
        notes: meta.notes,
        counts: { images: images.length, videos: videos.length, comparisons: comparisons.length },
        bytes: mBytes,
        videos,
        comparisons,
        sampleFiles: images.slice(0, 8).map(i => i.file),
        allFiles: [...videos.map(v => v.file), ...images.map(i => i.file)],
      });
    }
  }

  const catalog = {
    schema: 'voxelwright-devblog-catalog/1',
    generatedAt: new Date().toISOString(),
    remote: REMOTE,
    totals: {
      milestones: milestones.length,
      images: totalImages,
      videos: totalVideos,
      comparisons: allComparisons.length,
      bytes: totalBytes,
      megabytes: Number((totalBytes / 1048576).toFixed(1)),
    },
    topics: topicSummary,
    videos: allVideos.sort((a, b) => a.date.localeCompare(b.date)),
    comparisons: allComparisons.sort((a, b) => a.date.localeCompare(b.date)),
    milestones: milestones.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)),
  };

  fs.writeFileSync(path.join(stageDir, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
  fs.writeFileSync(path.join(stageDir, 'CATALOG.md'), renderCatalogMd(catalog));
  fs.writeFileSync(path.join(stageDir, 'README.md'), renderReadmeMd(catalog));
  return catalog;
}

function renderCatalogMd(cat) {
  const lines = [
    '# Voxelwright Dev Blog Media Catalog',
    '',
    `Updated: ${cat.generatedAt.slice(0, 10)} · **${cat.totals.milestones} milestones** · **${cat.totals.images} images** · **${cat.totals.videos} videos** · **${cat.totals.comparisons} before/after comparison pairs** · **${cat.totals.megabytes} MB**`,
    '',
    '## Quick Overview by Topic',
    '',
    '| Topic Folder | Milestones | Images | Videos | Before/After Pairs | Size |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const [id, t] of Object.entries(cat.topics)) {
    lines.push(`| \`${id}/\` (${t.label}) | ${t.milestones} | ${t.images} | ${t.videos} | ${t.comparisons} | ${(t.bytes / 1048576).toFixed(1)} MB |`);
  }

  lines.push('', '## All Videos & Trailers', '', '| Date | Clip | Duration | Resolution | Milestone |', '| --- | --- | ---: | --- | --- |');
  for (const v of cat.videos) {
    const dur = v.durationSec != null ? `${v.durationSec}s` : '—';
    const res = v.width && v.height ? `${v.width}×${v.height}` : '—';
    lines.push(`| ${v.date} | \`${v.drivePath}\` | ${dur} | ${res} | ${v.title} |`);
  }

  lines.push('', '## Milestones by Topic (Chronological)', '');
  for (const [topicId, t] of Object.entries(cat.topics)) {
    const list = cat.milestones.filter(m => m.topic === topicId);
    if (!list.length) continue;
    lines.push(`### \`${topicId}/\` — ${t.label}`, '');
    for (const m of list) {
      const badges = [];
      if (m.issue) badges.push(m.issue);
      if (m.counts.comparisons) badges.push(`${m.counts.comparisons} before/after`);
      if (m.counts.videos) badges.push(`${m.counts.videos} video${m.counts.videos > 1 ? 's' : ''}`);
      badges.push(`${m.counts.images} img`);
      lines.push(`- **${m.date}** — **${m.title}** (\`${m.id}/\`) — *${badges.join(' · ')}*`);
      if (m.notes[0]) lines.push(`  - ${m.notes[0]}`);
      if (m.tags.length) lines.push(`  - Tags: \`${m.tags.join('`, `')}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function renderReadmeMd(cat) {
  return `# Voxelwright Dev Blog Media Library

Curated historical screenshots, before/after comparisons, gameplay clips, trailers, concept art, and UI captures for writing the Voxelwright dev blog.

## Folder Structure

- \`00-highlights-and-trailers/\` — Trailers, hero postcards, opening storyboards, key gameplay reels
- \`01-world-and-buildings/\` — San Francisco neighborhoods, facades, walk-in shops, landmarks, hills & steps
- \`02-rendering-and-lighting/\` — Day/night lighting, sky & coastal fog, headlights, reflections, stylised shaders, neural filter experiments
- \`03-vehicles-and-damage/\` — Crash deformation rounds, car slicing/cleave, PBR materials, car assembler 5-views, fleet wheels & seams, brand badges
- \`04-characters-and-animation/\` — Style C Art Bible, rigging workflow, 21 NPC turnaround sheets, character facets, skinned shadows, borrowed poses & playtest clips
- \`05-gameplay-physics-and-combat/\` — Weapons, camera modes, rubble on slopes, chaos-soak bug hunting, driving stunts, recovery states, water buoyancy
- \`06-ui-hud-and-mobile/\` — Early HUD & Make bar, arrival sequence, iPhone playtests, touch driving, BayOS phone apps, 67-plate V1 hardware UI series
- \`07-studio-and-tools/\` — All-surfaces snapshot packs (desktop + mobile) and T3 Studio capture timeline
- \`drafts/\` — Post-ready draft asset packs + outlines prepared for writing

## Naming Conventions

- Milestone folders: \`YYYY-MM-DD_<short-slug>[_<issue>]/\`
- Matched before/after pairs:
  - \`<subject>__before.<ext>\` (full-resolution original before)
  - \`<subject>__after.<ext>\` (full-resolution original after)
  - \`<subject>__compare.jpg\` (labeled side-by-side preview for fast browsing in Google Drive)
- Every milestone folder includes a short \`NOTES.md\` with date, issue/PR #, source, and factual bullets.
- \`CATALOG.md\` (human-readable) and \`catalog.json\` (agent-readable) index all ${cat.totals.milestones} milestones (${cat.totals.images} images, ${cat.totals.videos} videos, ${cat.totals.comparisons} before/after pairs).

## Asking Agents to Prepare a Post

Say: *"Let's make a post about today's updates — need material"* or *"Prepare a draft post with material about building improvements"*.

Agents with the \`dev-blog\` skill will:
1. Search \`catalog.json\` (and capture fresh clips/before-afters if needed)
2. Upload any new material into the right topic folder here and update \`catalog.json\` / \`CATALOG.md\`
3. Scaffold \`services/site/posts/<slug>/index.md\` (\`draft: true\`) and \`drafts/YYYY-MM-DD_<slug>/\` with images, clips, factual commit bullets, and a short outline — **leaving all prose writing to you**, then save it on the site with \`npm --prefix services/site run blog -- push <slug>\`.
`;
}

function loadCatalog(explicitPath) {
  const p = explicitPath || path.join(CACHE_DIR, 'catalog.json');
  if (!fs.existsSync(p)) {
    throw new Error(`Catalog not found at ${p}. Run: node scripts/devblog-media.mjs sync-catalog --pull`);
  }
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function syncCatalog(flags, pos) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  if (flags.push) {
    const srcDir = typeof flags.push === 'string' ? flags.push : pos[0];
    if (!srcDir) throw new Error('--push requires a directory containing catalog.json and CATALOG.md');
    for (const f of ['catalog.json', 'CATALOG.md', 'README.md']) {
      const full = path.join(srcDir, f);
      if (fs.existsSync(full)) {
        execFileSync('rclone', ['copyto', full, `${REMOTE}/${f}`], { stdio: 'inherit' });
        fs.copyFileSync(full, path.join(CACHE_DIR, f));
      }
    }
    console.log(`Pushed catalog to ${REMOTE} and updated local cache ${CACHE_DIR}`);
  } else if (flags.pull || !flags.push) {
    for (const f of ['catalog.json', 'CATALOG.md']) {
      execFileSync('rclone', ['copyto', `${REMOTE}/${f}`, path.join(CACHE_DIR, f)], { stdio: 'inherit' });
    }
    console.log(`Pulled catalog into ${CACHE_DIR}`);
  }
}

function searchCatalog(pos, flags) {
  const cat = loadCatalog(flags.catalog);
  const query = pos.join(' ').trim().toLowerCase();
  const topicFilter = flags.topic ? String(flags.topic).toLowerCase() : null;
  const typeFilter = flags.type ? String(flags.type).toLowerCase() : null;
  const since = flags.since ? String(flags.since) : null;
  const issueFilter = flags.issue ? String(flags.issue).replace(/^#/, '') : null;

  const matches = cat.milestones.filter(m => {
    if (topicFilter && !m.topic.toLowerCase().includes(topicFilter)) return false;
    if (since && m.date < since) return false;
    if (issueFilter && !(m.issue || '').includes(issueFilter)) return false;
    if (typeFilter === 'video' && m.counts.videos === 0) return false;
    if (typeFilter === 'compare' && m.counts.comparisons === 0) return false;
    if (query) {
      const hay = [m.id, m.title, m.issue || '', m.tags.join(' '), m.notes.join(' '), m.allFiles.join(' ')].join(' ').toLowerCase();
      for (const tok of query.split(/\s+/).filter(Boolean)) {
        if (!hay.includes(tok)) return false;
      }
    }
    return true;
  });

  console.log(`Matched ${matches.length} / ${cat.milestones.length} milestones:`);
  for (const m of matches) {
    console.log(`\n[${m.date}] ${m.id}`);
    console.log(`  Title:  ${m.title}${m.issue ? ` (${m.issue})` : ''}`);
    console.log(`  Counts: ${m.counts.images} images, ${m.counts.videos} videos, ${m.counts.comparisons} before/after pairs`);
    if (m.tags.length) console.log(`  Tags:   ${m.tags.join(', ')}`);
    if (m.videos.length) {
      for (const v of m.videos) console.log(`  Video:  ${v.drivePath} (${v.durationSec ?? '?'}s, ${v.width ?? '?'}x${v.height ?? '?'})`);
    }
    if (m.comparisons.length) {
      for (const c of m.comparisons.slice(0, 5)) console.log(`  Pair:   ${c.compare}`);
      if (m.comparisons.length > 5) console.log(`  ... +${m.comparisons.length - 5} more pairs`);
    }
  }
}

function ingestFolder(pos, flags) {
  const srcDir = pos[0];
  if (!srcDir || !fs.existsSync(srcDir)) throw new Error('ingest requires an existing <src-dir>');
  const topic = Object.keys(TOPICS).find(k => k === flags.topic || k.startsWith(String(flags.topic || '')));
  if (!topic) throw new Error(`Invalid --topic. Choose one of: ${Object.keys(TOPICS).join(', ')}`);
  const slug = String(flags.slug || '').trim().replace(/[^a-z0-9-_]/gi, '-').toLowerCase();
  if (!slug) throw new Error('ingest requires --slug <short-name>');
  const date = String(flags.date || new Date().toISOString().slice(0, 10));
  const title = String(flags.title || slug.replace(/-/g, ' '));
  const issue = flags.issue ? String(flags.issue) : null;
  const tags = flags.tags ? String(flags.tags).split(',').map(s => s.trim()).filter(Boolean) : [];
  const notes = flags.note ? [].concat(flags.note) : ['Captured material ready for dev blog post.'];
  const source = String(flags.source || `${os.hostname()} (${path.resolve(srcDir)})`);

  const issueSuffix = issue ? `_${issue.replace(/[^0-9]/g, '').slice(0, 6)}` : '';
  const folderName = `${date}_${slug}${issueSuffix && !slug.endsWith(issueSuffix) ? issueSuffix : ''}`;
  const relDir = `${topic}/${folderName}`;

  const tmpStage = fs.mkdtempSync(path.join(os.tmpdir(), 'vw-devblog-ingest-'));
  const targetDir = path.join(tmpStage, relDir);
  fs.mkdirSync(targetDir, { recursive: true });

  try {
    const srcFiles = walkFiles(srcDir, srcDir);
    let copied = 0;
    for (const f of srcFiles) {
      const ext = path.extname(f.rel).toLowerCase();
      if (!MEDIA_EXT.has(ext)) continue;
      const normalized = f.rel.replace(/-before(\.\w+)$/i, '__before$1').replace(/-after(\.\w+)$/i, '__after$1');
      const dst = path.join(targetDir, normalized);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (ext === '.webm') {
        const mp4Dst = dst.replace(/\.webm$/i, '.mp4');
        convertWebmToMp4(f.full, mp4Dst);
        copied++;
      } else {
        fs.copyFileSync(f.full, dst);
        copied++;
      }
    }

    // Auto-generate __compare.jpg for any __before/__after pairs
    const stagedFiles = walkFiles(targetDir, targetDir);
    const stagedSet = new Set(stagedFiles.map(f => f.rel));
    let compares = 0;
    for (const f of stagedFiles) {
      if (!/__before\.(png|jpe?g|webp)$/i.test(f.rel)) continue;
      const stem = f.rel.replace(/__before\.(png|jpe?g|webp)$/i, '');
      const afterRel = [...stagedSet].find(x => x.startsWith(`${stem}__after.`) && IMG_EXT.has(path.extname(x).toLowerCase()));
      if (!afterRel) continue;
      const outCmp = path.join(targetDir, `${stem}__compare.jpg`);
      if (makeSideBySide(f.full, path.join(targetDir, afterRel), outCmp)) compares++;
    }

    const notesMd = [
      `# ${title}`,
      '',
      `- **Date:** ${date}`,
      `- **Topic:** ${topic}`,
      issue ? `- **Issue / PR:** ${issue}` : null,
      `- **Source:** ${source}`,
      tags.length ? `- **Tags:** ${tags.join(', ')}` : null,
      '',
      '## Factual notes',
      '',
      ...notes.map(n => `- ${n}`),
      '',
    ].filter(v => v !== null).join('\n');
    fs.writeFileSync(path.join(targetDir, 'NOTES.md'), notesMd);

    console.log(`Prepared ${relDir}: ${copied} media files, ${compares} before/after compares.`);
    if (flags['dry-run']) {
      console.log(`--dry-run set; skipping upload. Staged preview was in ${targetDir}`);
      return;
    }
    execFileSync('rclone', ['copy', targetDir, `${REMOTE}/${relDir}`, '--transfers', '8'], { stdio: 'inherit' });
    console.log(`Uploaded to ${REMOTE}/${relDir}`);
    console.log('Note: refresh catalog.json when batch-ingesting or append entry via sync-catalog.');
  } finally {
    if (!flags['dry-run']) fs.rmSync(tmpStage, { recursive: true, force: true });
  }
}

function draftPost(pos, flags) {
  const slug = String(pos[0] || '').trim().replace(/[^a-z0-9-]/gi, '-').toLowerCase();
  if (!slug) throw new Error('draft requires <slug>');
  const title = String(flags.title || slug.replace(/-/g, ' '));
  const date = String(flags.date || new Date().toISOString().slice(0, 10));
  const tags = flags.tags ? String(flags.tags).split(',').map(s => s.trim()).filter(Boolean) : ['devlog'];
  const cat = loadCatalog(flags.catalog);

  let selected = [];
  if (flags.milestones) {
    const ids = String(flags.milestones).split(',').map(s => s.trim()).filter(Boolean);
    selected = cat.milestones.filter(m => ids.some(id => m.id === id || m.id.includes(id)));
  } else if (flags.since) {
    selected = cat.milestones.filter(m => m.date >= String(flags.since));
  }

  const postDir = path.join(ROOT, 'services', 'site', 'posts', slug);
  fs.mkdirSync(postDir, { recursive: true });

  // Pull selected highlight media (compares + videos + up to 4 sample images per milestone)
  const pulledMedia = [];
  for (const m of selected) {
    const picks = [
      ...m.videos.map(v => v.drivePath),
      ...m.comparisons.slice(0, 4).map(c => c.compare),
      ...(m.comparisons.length === 0 ? m.sampleFiles.slice(0, 4).map(f => `${m.id}/${f}`) : []),
    ];
    for (const remoteRel of picks) {
      const localName = `${m.date}_${path.basename(remoteRel)}`;
      const localPath = path.join(postDir, localName);
      if (!fs.existsSync(localPath)) {
        try {
          execFileSync('rclone', ['copyto', `${REMOTE}/${remoteRel}`, localPath], { stdio: 'pipe' });
          pulledMedia.push({ localName, remoteRel, milestone: m });
        } catch (e) {
          console.warn(`  [warn] could not fetch ${remoteRel}: ${e.message}`);
        }
      } else {
        pulledMedia.push({ localName, remoteRel, milestone: m });
      }
    }
  }

  // Gather factual git commits since --since if requested
  let gitBullets = [];
  if (flags.since) {
    try {
      const out = execFileSync('git', ['log', `--since=${flags.since}`, '--format=%ad %h %s', '--date=short', '-n', '30'], { cwd: ROOT, encoding: 'utf8' });
      gitBullets = out.trim().split('\n').filter(Boolean);
    } catch {}
  }

  const md = [
    '---',
    `title: "${title.replace(/"/g, '\\"')}"`,
    `date: ${date}`,
    'summary: ""',
    `tags: [${tags.join(', ')}]`,
    'draft: true',
    '---',
    '',
    '<!-- OUTLINE ONLY — Owner writes all prose. Do not replace placeholders with generated paragraphs. -->',
    '',
    '## Outline',
    '',
    '1. **Context / Problem** — <!-- What was broken, ugly, slow, or missing before? -->',
    '2. **What Changed** — <!-- Key engineering or design decisions -->',
    '3. **Before & After / Clips** — <!-- Walk through the visuals below -->',
    '4. **Problems Faced & Discoveries** — <!-- Surprises, dead ends, measurements -->',
    '5. **Next Up** — <!-- What this unlocks next -->',
    '',
    '## Included Material',
    '',
    ...(pulledMedia.length
      ? pulledMedia.flatMap(item => {
          const ext = path.extname(item.localName).toLowerCase();
          if (VID_EXT.has(ext)) {
            return [
              `### ${item.milestone.title} — \`${item.localName}\``,
              '',
              `<video controls playsinline preload="metadata" src="${item.localName}"></video>`,
              '',
              `<!-- Caption: ${item.milestone.notes[0] || item.remoteRel} -->`,
              '',
            ];
          }
          return [
            `![${item.milestone.title} (${item.localName})](${item.localName})`,
            '',
            `<!-- Source: ${item.remoteRel} -->`,
            '',
          ];
        })
      : ['<!-- No milestone media selected yet. Run `node scripts/devblog-media.mjs search` to pick items. -->', '']),
    '## Factual Reference Notes (for your writing)',
    '',
    ...selected.flatMap(m => [
      `### ${m.date} — ${m.title}${m.issue ? ` (${m.issue})` : ''}`,
      ...m.notes.map(n => `- ${n}`),
      `- Drive folder: \`${REMOTE}/${m.id}/\``,
      '',
    ]),
    ...(gitBullets.length
      ? ['### Recent commits', '', ...gitBullets.map(b => `- \`${b}\``), '']
      : []),
  ].join('\n');

  fs.writeFileSync(path.join(postDir, 'index.md'), md);
  console.log(`Prepared draft post scaffold at ${path.relative(ROOT, postDir)}/index.md (${pulledMedia.length} media files)`);

  if (flags.upload) {
    const driveDraft = `${REMOTE}/drafts/${date}_${slug}`;
    execFileSync('rclone', ['copy', postDir, driveDraft], { stdio: 'inherit' });
    console.log(`Mirrored draft pack to ${driveDraft}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parseArgs(rest);
  try {
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
      console.log(HELP);
    } else if (cmd === 'catalog') {
      const dir = pos[0];
      if (!dir) throw new Error('catalog requires <dir>');
      const cat = buildCatalog(dir);
      console.log(`Built catalog in ${dir}: ${cat.totals.milestones} milestones, ${cat.totals.images} images, ${cat.totals.videos} videos, ${cat.totals.comparisons} before/after pairs (${cat.totals.megabytes} MB).`);
    } else if (cmd === 'sync-catalog') {
      syncCatalog(flags, pos);
    } else if (cmd === 'search') {
      searchCatalog(pos, flags);
    } else if (cmd === 'ingest') {
      ingestFolder(pos, flags);
    } else if (cmd === 'draft') {
      draftPost(pos, flags);
    } else {
      throw new Error(`Unknown command: ${cmd}\n\n${HELP}`);
    }
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
