import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyArea,
  classifyTopic,
  cleanTitle,
  compareDeployTags,
  extractIssueLinks,
  extractIssueRefs,
  extractReleaseSummary,
  findReleaseState,
  formatReleaseTitle,
  formatUtcDatePrefix,
  nextDeployTag,
  parseDeployTag,
  parseReleaseArgs,
  renderReleaseNotes,
  summarizeTouchedAreas,
  TOPICS,
} from './release.mjs'

test('parseReleaseArgs parses flags and validates option values', () => {
  assert.deepEqual(parseReleaseArgs([]), {
    help: false, dryRun: false, offline: false, update: false, notesFile: null, sha: null, since: null, tag: null, date: null,
  })
  const parsed = parseReleaseArgs(['--dry-run', '--update', '--notes-file', 'notes.md', '--sha', 'HEAD', '--since', 'HEAD~2', '--tag', 'v2026.11.26.3', '--date', '2026-11-26'])
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.offline, false)
  assert.equal(parsed.update, true)
  assert.equal(parsed.notesFile, 'notes.md')
  assert.equal(parsed.sha, 'HEAD')
  assert.equal(parsed.since, 'HEAD~2')
  assert.equal(parsed.tag, 'v2026.11.26.3')
  assert.equal(parsed.date, '2026-11-26')

  assert.throws(() => parseReleaseArgs(['--bogus']), /Unknown option|unknown argument/)
  assert.throws(() => parseReleaseArgs(['--sha']), /argument missing|requires a value/)
  assert.throws(() => parseReleaseArgs(['--date', '2026/11/26']), /YYYY-MM-DD/)
  assert.throws(() => parseReleaseArgs(['--tag', 'sf-data-1234']), /vYYYY\.MM\.DD\.N/)
  assert.throws(() => parseReleaseArgs(['--offline']), /requires --dry-run/)
  assert.throws(() => parseReleaseArgs(['--dry-run', '--offline', '--update']), /--update cannot be used with --offline/)
})

test('deploy dates and tags require real Gregorian dates in four-digit years', () => {
  for (const date of ['0000-01-01', '10000-01-01', '2026-00-01', '2026-13-01', '2026-01-00', '2026-04-31', '2026-02-29', '1900-02-29', '2026-01-01\n', '']) {
    const tag = `v${date.replaceAll('-', '.')}.1`
    assert.throws(() => parseReleaseArgs(['--date', date]), /YYYY-MM-DD/, date)
    assert.throws(() => parseReleaseArgs(['--tag', tag]), /vYYYY\.MM\.DD\.N/, tag)
    assert.throws(() => formatUtcDatePrefix(date), /invalid date/, date)
    assert.throws(() => nextDeployTag([], date), /invalid date/, date)
    assert.equal(parseDeployTag(tag), null, tag)
    assert.ok(compareDeployTags(tag, 'v0001.01.01.1') < 0, tag)
  }
  assert.throws(() => parseReleaseArgs(['--tag=']), /vYYYY\.MM\.DD\.N/)

  for (const date of ['0001-01-01', '0096-02-29', '2000-02-29', '2024-02-29', '9999-12-31']) {
    const prefix = `v${date.replaceAll('-', '.')}`
    const tag = `${prefix}.0010`
    const [year, month, day] = date.split('-').map(Number)
    assert.equal(parseReleaseArgs(['--date', date, '--tag', tag]).tag, tag)
    assert.deepEqual(parseDeployTag(tag), { year, month, day, seq: 10 })
    assert.equal(formatUtcDatePrefix(date), prefix)
    assert.equal(formatUtcDatePrefix(new Date(`${date}T23:59:59Z`)), prefix)
    assert.equal(nextDeployTag([tag], date), `${prefix}.11`)
  }
})

test('UTC date formatting rejects invalid Date objects and years outside 0001–9999', () => {
  for (const date of [new Date(NaN), new Date('0000-12-31'), new Date('-000001-01-01'), new Date('+010000-01-01')]) {
    assert.throws(() => formatUtcDatePrefix(date), /invalid date/)
    assert.throws(() => nextDeployTag([], date), /invalid date/)
  }
  assert.equal(formatUtcDatePrefix(new Date('2000-03-01T00:30:00+01:00')), 'v2000.02.29')
})

test('nextDeployTag and compareDeployTags increment numerically and ignore non-deploy tags', () => {
  const existing = [
    'sf-data-5367939661d7a890',
    'eggs-overlay-abcdef0123456789',
    'v2026.11.25.4',
    'v2026.11.26.1',
    'v2026.11.26.9',
    'v2026.11.26.10',
    'v2026.11.26.99\n',
  ]
  assert.equal(nextDeployTag(existing, '2026-11-26'), 'v2026.11.26.11')
  assert.equal(nextDeployTag(existing, '2026-11-27'), 'v2026.11.27.1')
  assert.equal(nextDeployTag([], new Date('2026-11-26T23:59:00Z')), 'v2026.11.26.1')
  assert.ok(compareDeployTags('v2026.11.26.10', 'v2026.11.26.9') > 0)
  assert.equal(parseDeployTag('sf-data-5367939661d7a890'), null)
})

test('cleanTitle, extractIssueLinks, and extractIssueRefs separate closes from refs', () => {
  const parsed = cleanTitle('[#61] Vehicle crash damage follow-ups: bent wheels (#67)')
  assert.deepEqual(parsed, {
    title: 'Vehicle crash damage follow-ups: bent wheels',
    prNumber: 67,
    issueNumbers: [61],
  })
  assert.deepEqual(extractIssueRefs('[#61] Title (#67)', 'Closes #61.\nFixes #62'), [61, 62])
  assert.deepEqual(extractIssueLinks('[#431] Fix robotaxi (#579)', 'Refs #431, Part of #544.'), {
    closes: [],
    refs: [431, 544],
  })
  assert.deepEqual(extractIssueLinks('[#544] Fix phone soak (#586)', 'Fixes #544.\nRefs #431.'), {
    closes: [544],
    refs: [431],
  })
})

test('extractReleaseSummary prefers explicit Release notes section verbatim', () => {
  const body = [
    'Closes #70',
    '',
    '## Release notes',
    '<!-- guidance comment -->',
    'Every verified production deploy now publishes a GitHub Release with clear highlights.',
    '',
    '## What changed',
    '- Internal implementation details that should not appear when explicit notes exist.',
    '',
    '## Checks',
    '- `npm run check`: 18 passed',
  ].join('\n')

  const summary = extractReleaseSummary(body, { singleItem: true })
  assert.equal(summary.source, 'explicit')
  assert.equal(summary.markdown, 'Every verified production deploy now publishes a GitHub Release with clear highlights.')
})

test('the PR check requires author-written notes and shares the published summary', () => {
  const check = { requireExplicit: true }
  const body = '### Release notes\r\n<!-- A template hint. -->\r\n- Cars keep their grip on wet roads.\r\n- The map opens faster.'
  assert.deepEqual(extractReleaseSummary(body, check), extractReleaseSummary(body))
  assert.deepEqual(extractReleaseSummary(body, check), {
    source: 'explicit', markdown: '- Cars keep their grip on wet roads.\n- The map opens faster.',
  })
  assert.deepEqual(extractReleaseSummary('## Release notes\nnone\n<!-- Internal change. -->', check), {
    source: 'internal', markdown: '',
  })
  assert.equal(extractReleaseSummary('## Release notes\ninternal', check), null)
  assert.deepEqual(extractReleaseSummary('## Release notes\ninternal'), { source: 'internal', markdown: '' })
})

test('empty sections, hidden text and placeholders do not count as release notes', () => {
  const check = { requireExplicit: true }
  const placeholders = [
    '', '<!-- Write release notes here. -->', '- ', '- [ ]',
    '- **TODO**', '<placeholder>', '…', 'Write release notes here.', 'N/A', 'Closes #695', '- none',
  ]
  for (const placeholder of placeholders) {
    const body = `## Release notes\n${placeholder}\n\n## What changed\n- The map opens faster.`
    assert.equal(extractReleaseSummary(body, check), null, placeholder)
  }
  assert.equal(extractReleaseSummary('## Changes\n- The map opens faster.', check), null)
  assert.equal(extractReleaseSummary('<!--\n## Release notes\nnone\n-->', check), null)
  assert.equal(extractReleaseSummary('## Release notes\nTODO\n## Changes\n- The map opens faster.').source, 'distilled')
})

test('fenced examples cannot supply release notes or end a real section', () => {
  const check = { requireExplicit: true }
  const example = '````markdown\n```\n~~~\n## Release notes\nnone\n````'
  assert.equal(extractReleaseSummary(example, check), null)
  assert.equal(extractReleaseSummary(`## Release notes\n${example}`, check), null)
  assert.equal(extractReleaseSummary('    ## Release notes\n    none', check), null)
  assert.deepEqual(extractReleaseSummary(`${example}\n\n## Release notes\nThe map opens faster.`, check), {
    source: 'explicit', markdown: 'The map opens faster.',
  })
  assert.equal(extractReleaseSummary(`## Release notes\nThe map opens faster.\n\n${example}`, check).source, 'explicit')
})

test('extractReleaseSummary distills changes and strips checks, bot footers, local paths, and docs-stamp noise', () => {
  const body = [
    'Closes #61.',
    '',
    '### Changes',
    '- **Bent wheels**: Crushed corners now shift and tilt the wheel inward under the fender (`/tmp/probe-after2/`).',
    '- **Repair key**: Bound `F` while driving and added a mobile Repair button.',
    '- **Docs**: Updated `guide/gameplay.md` and verified stamps with `node scripts/docs.mjs`.',
    '',
    '### Checks',
    '- `npm run check -- --ci --webgl`: 18 passed, 0 failed',
    '',
    '## Still missing',
    '- Follow-up tuning.',
    '',
    '🤖 Generated with Claude Code',
  ].join('\n')

  const summary = extractReleaseSummary(body, { singleItem: true })
  assert.equal(summary.source, 'distilled')
  assert.match(summary.markdown, /\*\*Bent wheels\*\*:/)
  assert.match(summary.markdown, /\*\*Repair key\*\*:/)
  assert.doesNotMatch(summary.markdown, /\/tmp\/probe/)
  assert.doesNotMatch(summary.markdown, /verified stamps/)
  assert.doesNotMatch(summary.markdown, /18 passed/)
  assert.doesNotMatch(summary.markdown, /Follow-up tuning/)
  assert.doesNotMatch(summary.markdown, /Generated with/)
})

test('classifyArea and summarizeTouchedAreas prioritize product areas over docs', () => {
  assert.equal(classifyArea(['engine/page/deform.ts', 'guide/engine-page.md']), 'realm')
  assert.equal(classifyArea(['site/static/site.css', 'guide/site.md']), 'site')
  assert.equal(classifyArea(['deploy/release.mjs', '.github/workflows/deploy.yml', 'guide/deploy.md']), 'deploy')
  assert.equal(classifyArea(['guide/building.md', 'README.md']), 'docs')
  assert.deepEqual(
    summarizeTouchedAreas(['engine/page/main.ts', 'deploy/release.mjs', 'guide/deploy.md']),
    ['realm', 'deploy', 'docs'],
  )
})

test('findReleaseState detects idempotent existing releases and skips invalid deploy dates', () => {
  const tagMap = new Map([
    ['v2026.11.26.2', 'aaaa2222'],
    ['v2026.11.26.1', 'aaaa1111'],
    ['sf-data-5367939661d7a890', 'aaaa3333'],
  ])
  const releases = [
    { tag_name: 'sf-data-5367939661d7a890', draft: false, html_url: 'https://example/data' },
    { tag_name: 'v2026.11.26.1', draft: false, html_url: 'https://example/1' },
    { tag_name: 'v2026.11.26.2', draft: false, html_url: 'https://example/2' },
    { tag_name: 'v2026.11.26.3', draft: true, html_url: 'https://example/draft' },
    { tag_name: 'v2026.11.31.1', draft: false, html_url: 'https://example/invalid' },
  ]
  const resolveTag = (t) => {
    assert.notEqual(t, 'v2026.11.31.1')
    return tagMap.get(t) ?? null
  }
  const isAncestor = (a, b) => a !== b && a.startsWith('aaaa')

  const already = findReleaseState(releases, { sha: 'aaaa2222', resolveTag, isAncestor })
  assert.equal(already.existing.tag_name, 'v2026.11.26.2')

  const next = findReleaseState(releases, { sha: 'bbbb9999', resolveTag, isAncestor })
  assert.equal(next.existing, null)
  assert.equal(next.previous.tag, 'v2026.11.26.2')
  assert.equal(next.previous.sha, 'aaaa2222')
})

test('release titles and changelog links reject invalid deploy tags', () => {
  const tag = 'v2000.02.29.1'
  const invalid = 'v1900.02.29.1'
  const sha = 'aaaa2222'
  assert.throws(() => formatReleaseTitle(invalid, []), /invalid deploy tag/)
  assert.throws(() => renderReleaseNotes({ tag: invalid, sha }), /invalid deploy tag/)
  assert.throws(() => renderReleaseNotes({ tag, previousTag: invalid, sha }), /invalid previous deploy tag/)
})

test('classifyTopic groups realm work into player-facing topics and handles internal/noisy summaries cleanly', () => {
  assert.ok(TOPICS.some((t) => t.id === 'phone' && t.heading === 'Phone & Safari'))
  assert.equal(classifyTopic(['engine/page/broadway-wgsl.ts'], 'Fix WebKit Metal AGX shader compile cliff'), 'phone')
  assert.equal(classifyTopic(['engine/sf/cars.mjs'], 'Restock SF cars with Marconi 3 & Richter K3'), 'vehicles')
  assert.equal(classifyTopic(['engine/page/street.ts'], 'Fix stuck-robotaxi curb gathering'), 'city')
  assert.equal(classifyTopic(['engine/page/fog.ts'], 'Smooth dusk sun and froxel fog'), 'rendering')
  assert.equal(classifyTopic(['engine/page/input.ts'], 'Keep gamepad focus inside menus'), 'ui')
  assert.equal(classifyTopic(['engine/page/sound/radio.ts'], 'Resume FM radio playback on foot'), 'audio')
  assert.equal(classifyTopic(['engine/page/worker.ts'], 'Harden worker failure recovery'), 'stability')
  assert.equal(classifyTopic(['site/static/site.css'], 'Refine typography'), 'site')

  const internalSummary = extractReleaseSummary('## Release notes\nnone\n\n## Changes\n- Internal harness tweak.')
  assert.deepEqual(internalSummary, { source: 'internal', markdown: '' })

  const noisyBody = [
    'Refs #544, Refs #431.',
    '',
    '## Root cause',
    '- Deep internal stack trace reason.',
    '',
    '## Changes',
    '- **Refcounted buffers (`pack.ts`, `bay.ts`, `world.ts`)**: Freed evicted buffers immediately and kept long inline spans intact around `ArrayBuffer.prototype.transfer(0)` without breaking mid-code tokens even near long word limits when truncating extra clauses after two hundred characters in a compact overview.',
    '- **`engine/sf/sculpt-cars.mjs`**: Preserved car door shut lines through reflection highlights.',
    '- **Regression check**: Added test in `sculpt-cars.mjs`.',
    '- **`engine/test/sculpt-cars.mjs`**: Synthetic test.',
    '- **Docs (`guide/engine-page.md`, `guide/stamps.json`)**: Updated stamps.',
    '- **`.agents/skills/raw-webgpu/SKILL.md`**: Documented check.',
    '- **Empty subheader**:',
    '- `npm --prefix engine run typecheck` — passed (0 errors)',
    '',
    '## Checks',
    '### Local (head `1234abcd`)',
    '- `node engine/test/phone-budget-node.mjs` — ok',
  ].join('\n')

  const cleaned = extractReleaseSummary(noisyBody, { singleItem: false })
  assert.equal(cleaned.source, 'distilled')
  assert.doesNotMatch(cleaned.markdown, /Refs #544/)
  assert.doesNotMatch(cleaned.markdown, /Deep internal stack/)
  assert.doesNotMatch(cleaned.markdown, /`pack\.ts`, `bay\.ts`/)
  assert.doesNotMatch(cleaned.markdown, /engine\/sf\/sculpt-cars\.mjs/)
  assert.doesNotMatch(cleaned.markdown, /Regression check/)
  assert.doesNotMatch(cleaned.markdown, /engine\/test\/sculpt-cars/)
  assert.doesNotMatch(cleaned.markdown, /Updated stamps/)
  assert.doesNotMatch(cleaned.markdown, /SKILL\.md/)
  assert.doesNotMatch(cleaned.markdown, /Empty subheader/)
  assert.doesNotMatch(cleaned.markdown, /typecheck/)
  assert.doesNotMatch(cleaned.markdown, /phone-budget-node/)
  assert.match(cleaned.markdown, /\*\*Refcounted buffers\*\*: Freed evicted buffers/)
  assert.match(cleaned.markdown, /Preserved car door shut lines/)
  for (const line of cleaned.markdown.split('\n')) {
    assert.equal((line.match(/`/g) ?? []).length % 2, 0, `unbalanced backtick in: ${line}`)
    assert.equal((line.match(/\*\*/g) ?? []).length % 2, 0, `unbalanced bold in: ${line}`)
  }
})

test('formatReleaseTitle and renderReleaseNotes support topic grouping, compact batches, customNotes, and honest refs', () => {
  const items = [
    {
      prNumber: 67,
      sha: 'a1870d7c1234567890abcdef1234567890abcdef',
      shortSha: 'a1870d7c',
      title: 'Vehicle crash damage follow-ups: bent wheels and repair key',
      issues: [61],
      area: 'realm',
      summary: { source: 'distilled', markdown: '- **Bent wheels**: Crushed corners tuck wheels inward.\n- **Repair key**: Press `F` to repair while driving.' },
    },
    {
      prNumber: 70,
      sha: 'bbbb11111234567890abcdef1234567890abcdef',
      shortSha: 'bbbb1111',
      title: 'Record each deploy as a GitHub Release',
      closes: [68],
      refs: [431],
      issues: [68, 431],
      area: 'deploy',
      summary: null,
    },
  ]

  assert.equal(
    formatReleaseTitle('v2026.11.26.2', [items[0]]),
    'v2026.11.26.2 — Vehicle crash damage follow-ups: bent wheels and repair key',
  )
  assert.equal(
    formatReleaseTitle('v2026.11.26.2', items),
    'v2026.11.26.2 — Vehicle crash damage follow-ups: bent wheels and repair key and 1 more change',
  )

  const notes = renderReleaseNotes({
    tag: 'v2026.11.26.2',
    sha: 'bbbb11111234567890abcdef1234567890abcdef',
    previousTag: 'v2026.11.26.1',
    repo: 'voxelwright/voxelwright',
    items,
    pin: '6c8b52e8bd657d85e7445ce255a99758784a7603a35343e5e60a339b6f2ac5d3',
    previousPin: '94869d520e5f0000000000000000000000000000000000000000000000000000',
    dataTag: 'sf-data-5367939661d7a890',
    changedAreas: ['realm', 'deploy'],
    runUrl: 'https://github.com/voxelwright/voxelwright/actions/runs/123',
    customNotes: 'Major driving and deploy polish update.',
  })

  assert.match(notes, /Major driving and deploy polish update\./)
  assert.match(notes, /## Driving, Vehicles & Physics/)
  assert.match(notes, /### Vehicle crash damage follow-ups: bent wheels and repair key \(#67, closes #61\)/)
  assert.match(notes, /## Deploy\n\n- \*\*Record each deploy as a GitHub Release\*\* \(#70, closes #68, refs #431\)/)
  assert.match(notes, /updated `94869d520e5f` → `6c8b52e8bd65` \(bundle `sf-data-5367939661d7a890`\)/)
  assert.match(notes, /compare\/v2026\.11\.26\.1\.\.\.v2026\.11\.26\.2/)

  const sixItems = Array.from({ length: 6 }, (_, i) => ({
    prNumber: 100 + i,
    sha: 'cccc111122223333444455556666777788889999',
    shortSha: 'cccc1111',
    title: `Phone improvement ${i + 1}`,
    closes: [],
    refs: [431],
    topic: 'phone',
    area: 'realm',
    summary: i === 5 ? { source: 'internal', markdown: '' } : { source: 'explicit', markdown: 'Faster phone frame stability.' },
  }))
  const compact = renderReleaseNotes({
    tag: 'v2026.12.02.99',
    sha: 'cccc111122223333444455556666777788889999',
    items: sixItems,
  })
  assert.match(compact, /Includes 6 changes across Phone & Safari\./)
  assert.match(compact, /- \*\*Phone improvement 1\*\* \(#100, refs #431\) — Faster phone frame stability\./)
  assert.match(compact, /- \*\*Phone improvement 6\*\* \(#105, refs #431\)\n/)
  assert.doesNotMatch(compact, /### Phone improvement/)
})
