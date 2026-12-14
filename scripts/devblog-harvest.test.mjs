import assert from 'node:assert/strict';
import test from 'node:test';
import { isExcluded, issueOf, thin, SAMPLE_MAX } from './devblog-harvest.mjs';

test('private, reference and build media never reach the blog library', () => {
  for (const rel of [
    'sf/eggs/media/clip.mp4', 'asset-bench/rove-refs/photos/front.jpg', 'asset-bench/x/refs/a.png',
    'engine/page/brands/logo.png', 'engine/sf/masks/m.png', 'engine/page/valet/a.png', 'deploy/icons/icon-512.png',
    'engine/sf/loaders/l.png', 'engine/test/fixtures/f.png', 'services/site/static/a.png', 'node_modules/x/a.png',
    'engine/dist-sf/a.png', 'bay/sf-425-city/packs/t-ground.png', 'inbox/sessions/s.png', 'private-refs/a.jpg',
    'engine/sf/tile-07-surface.png', 'site/static/og/og-world.png', 'bay/450-panel/references/a.jpg',
    'bay/earth/cache/terrain/12/a.png', 'deploy/.cloudflare/output/a.png',
  ]) assert.equal(isExcluded(rel), true, rel);
  for (const rel of ['engine/.check/free-roam/frame.png', '.voxelwright/1662/final/a.png', 'studio/captures/x.png', 'sf/arrival/a.jpg', 'asset-bench/rove-v1/views/front.png'])
    assert.equal(isExcluded(rel), false, rel);
});

test('issue numbers come from branch or folder names, not years or sizes', () => {
  assert.equal(issueOf('feature/1440-walls'), '1440');
  assert.equal(issueOf('', 'vw-1679'), '1679');
  assert.equal(issueOf('', '', '.voxelwright/1662/final'), '1662');
  assert.equal(issueOf('main', 'road1406'), '1406');
  assert.equal(issueOf('', 'vw1423'), '1423');
  assert.equal(issueOf('', 'vw-style-c', 'shots/i1160-a10'), '1160');
  assert.equal(issueOf('main', 'capture-2026-12-09', '3840x2160'), null);
  assert.equal(issueOf('', 'vw-style-c', 'shots/p2a2-settle240'), null);
  assert.equal(issueOf('', 'vw-425', 'base/raw/547.7_4182.5'), '425');
});

const still = (dir, name, t) => ({ dirKey: dir, rel: `${dir}/${name}`, mtime: t, video: false });

test('a numbered frame run becomes one clip; a pile of stills is sampled', () => {
  const run = Array.from({ length: 100 }, (_, i) => still('take', `f${String(i).padStart(4, '0')}.png`, i));
  const pile = Array.from({ length: 60 }, (_, i) => still('shots', `shot-${'abcdefghij'[i % 10]}${i % 7}.png`, i));
  const few = Array.from({ length: 5 }, (_, i) => still('few', `a${i}.png`, i));
  const { keep, sequences, dropped } = thin([...run, ...pile, ...few]);
  assert.equal(sequences.length, 1);
  assert.equal(sequences[0].length, 100);
  assert.equal(keep.filter(c => c.dirKey === 'shots').length, SAMPLE_MAX);
  assert.equal(keep.filter(c => c.dirKey === 'few').length, 5);
  assert.equal(dropped.length, 60 - SAMPLE_MAX);
});
