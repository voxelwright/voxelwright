// Record a verified production deploy as a GitHub Release with structured, meaningful release notes.
//
// Usage:
//   node deploy/release.ts [--dry-run] [--update] [--notes-file <path>] [--sha <ref>] [--since <ref>] [--tag <tag>] [--date <YYYY-MM-DD>] [--offline]
//
// Runs in `.github/workflows/deploy.yml` immediately after `deploy/publish.sh` confirms both Cloudflare Workers
// (voxels.world and zahynailo.dev) are live. Uses `vYYYY.MM.DD.N` tags (UTC date + daily sequence) marked
// Latest so deploy releases stay distinct from `sf-data-*` data bundle releases.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { BundleRecord, Pin } from './data.ts'

/** A file attached to a GitHub Release. */
export interface ReleaseAsset { id: number; name: string }
/** What GitHub answers for a release, of which these parts are read. */
export interface GitHubRelease { id: number; tag_name: string; draft: boolean; html_url: string; target_commitish?: string; assets?: ReleaseAsset[] }
/** A release as far as the history needs it: offline, only the tags of the checkout are known. */
export type KnownRelease = Pick<GitHubRelease, 'tag_name' | 'draft'> & Partial<GitHubRelease>
/** What GitHub answers for a pull request, of which these parts are read. */
export interface GitHubPull { number: number; title?: string; body?: string | null; html_url?: string; merged_at?: string | null }
/** What a release is created with. */
export interface ReleasePayload { tag_name: string; target_commitish: string; name: string; body: string; draft: boolean; prerelease: boolean; make_latest: 'true' | 'false' | 'legacy' }
/** A commit on the first-parent line of what is being released. */
export interface Commit { sha: string; subject: string; body: string; files: string[] }
/** A change's notes: written by its author, taken from its description, or none because it is internal. */
export interface ReleaseSummary { source: 'explicit' | 'distilled' | 'internal'; markdown: string }
/** One change of a release. */
export interface ReleaseItem {
  prNumber: number | null; sha: string; shortSha: string; title: string; closes: number[]; refs: number[]; issues: number[]
  area: string; topic: string; files: string[]; summary: ReleaseSummary | null; url: string | null
}
/** A change as the notes are written from: all but its title may be missing. */
export type ListedItem = Pick<ReleaseItem, 'title'> & Partial<ReleaseItem>
/** What the notes of one release say. */
export interface NotesInput {
  tag: string; sha: string; previousTag?: string | null; repo?: string; items?: ListedItem[]; pin?: string | null; previousPin?: string | null
  dataTag?: string | null; changedAreas?: string[]; runUrl?: string | null; customNotes?: string | null
}
/** The command line. */
export interface ReleaseArgs {
  help: boolean; dryRun: boolean; offline: boolean; update: boolean
  notesFile: string | null; sha: string | null; since: string | null; tag: string | null; date: string | null
}
/** A request GitHub did not answer as asked. */
type ApiError = Error & { status?: number; detail?: string }
/** A part of a description under one heading, or before the first. */
interface Section { heading: string | null; level: number; lines: string[] }

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = dirname(dirname(here))
const DEFAULT_REPO = 'voxelwright/voxelwright'

export const DEPLOY_TAG_RE = /^v(\d{4})\.(\d{2})\.(\d{2})\.(\d+)$/

export const AREAS = [
  { id: 'realm', heading: 'San Francisco Realm & Engine', label: 'realm' },
  { id: 'site', heading: 'Site & Blog', label: 'site' },
  { id: 'deploy', heading: 'Deploy', label: 'deploy' },
  { id: 'master', heading: 'Master Server', label: 'master' },
  { id: 'docs', heading: 'Documentation', label: 'docs' },
  { id: 'other', heading: 'Other', label: 'other' },
]

export const TOPICS = [
  { id: 'phone', heading: 'Phone & Safari' },
  { id: 'rendering', heading: 'Rendering, Lighting & Effects' },
  { id: 'vehicles', heading: 'Driving, Vehicles & Physics' },
  { id: 'city', heading: 'San Francisco, Traffic & Crowds' },
  { id: 'ui', heading: 'Controls, UI, Creation & Gameplay' },
  { id: 'audio', heading: 'Audio & Radio' },
  { id: 'stability', heading: 'Engine Stability & Tooling' },
  { id: 'site', heading: 'Site & Blog' },
  { id: 'deploy', heading: 'Deploy' },
  { id: 'master', heading: 'Master Server' },
  { id: 'docs', heading: 'Documentation' },
  { id: 'other', heading: 'Other' },
]

const AREA_PRIORITY = new Map(AREAS.map((area, index) => [area.id, index]))
const TOPIC_PRIORITY = new Map<string | undefined, number>(TOPICS.map((topic, index) => [topic.id, index]))

const SKIP_HEADING_RE = /^(?:checks?|verification|how\s+it\s+was\s+(?:checked|made|tested)|testing|test\s+plan|(?:crash\s+)?benchmarks?|before\s*\/\s*after|visual|screenshots?|still\s+missing|not\s+done|known\s+gaps?|costs?\b|docs?-unchanged|(?:local|mac|ally|ci|safari)\s+verification|verification(?:\s*(?:&|and)\s*review)?|(?:independent|adversarial|non-author|code)?\s*review\b|merge\s+notes?\b|follow-?ups?\b|evidence\b|rollback\b|checks?\s*(?:&|and)\s*review)\b/i
const RELEASE_NOTES_HEADING_RE = /^release\s+notes\b/i
const CHANGE_HEADING_RE = /^(?:summary|changes|what\s+changed|what\s+changes|highlights|behaviou?r|details|overview|fix(?:es)?)\b/i
const ROOT_CAUSE_HEADING_RE = /^root\s+causes?(?:\s|\(|:|$)/i
const ISSUE_REF_FRAGMENT = '(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|part\\s+of|related\\s+to|see|tracking)\\s*:?\\s*#\\d+(?:\\s*,\\s*#\\d+)*'
const ISSUE_REF_LINE_RE = new RegExp(`^${ISSUE_REF_FRAGMENT}(?:\\s*[,;]\\s*${ISSUE_REF_FRAGMENT})*\\.?$`, 'i')
const NOISE_LINE_RE = /^(?:docs-unchanged:.*|🤖\s*generated\s+with.*|co-authored-by:.*|signed-off-by:.*)$/i
const DOCS_ONLY_BULLET_RE = /^[-*]\s+(?:\*\*)?(?:docs?(?:\s*\([^)]*\))?|[^*\n]*?(?:SKILL\.md|guide\/|stamps\.json|README\.md)[^*\n]*)(?:\*\*)?\s*:/i
const NOISY_BULLET_RE = /^[-*]\s+(?:\*\*)?(?:regression\s+(?:checks?|tests?)|tests?(?:\s*\([^)]*\))?|(?:unit|integration|local|mac|ally|ci|safari)\s+(?:checks?|tests?|verification)|(?:independent|adversarial|non-author|code)?\s*review|verification|merge\s+notes?|bench(?:marks?)?|evidence)(?:\s*\([^)]*\))?(?:\*\*)?\s*:/i
const TEST_PATH_BULLET_RE = /^[-*]\s+\*\*(?:`?(?:[^*\n]*\/)?test\/[^*\n]*|`?[^*\n]*\.test\.[cm]?[jt]s`?)\*\*\s*:/i
const COMMAND_BULLET_RE = /^[-*]\s+`(?:cd|npm|npx|node|cargo|git|TMPDIR=|bash|sh)\b[^`]+`/i
const EMPTY_HEADER_BULLET_RE = /^[-*]\s+(?:\*\*)?[^*\n:]+(?:\*\*)?:\s*$/
const ROOT_CAUSE_BULLET_RE = /^[-*]\s+(?:\*\*)?root\s+cause(?:\*\*)?\s*:?\s*/i
const MERGE_NOISE_RE = /^merge\s+(?:remote-tracking\s+)?branch\s+/i

const RELEASE_OPTIONS = {
  'dry-run': { type: 'boolean', default: false },
  offline: { type: 'boolean', default: false },
  update: { type: 'boolean', default: false },
  'notes-file': { type: 'string' },
  sha: { type: 'string' },
  since: { type: 'string' },
  tag: { type: 'string' },
  date: { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
} as const

export function parseReleaseArgs(argv: string[]): ReleaseArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    options: RELEASE_OPTIONS,
    allowPositionals: true,
    strict: true,
  })
  if (positionals.length) throw new Error(`unknown argument: ${positionals.join(', ')}`)
  const opts = {
    help: Boolean(values.help),
    dryRun: Boolean(values['dry-run']),
    offline: Boolean(values.offline),
    update: Boolean(values.update),
    notesFile: values['notes-file'] ?? null,
    sha: values.sha ?? null,
    since: values.since ?? null,
    tag: values.tag ?? null,
    date: values.date ?? null,
  }
  if (opts.date && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
    throw new Error(`--date must be YYYY-MM-DD (got ${opts.date})`)
  }
  if (opts.tag && !DEPLOY_TAG_RE.test(opts.tag)) {
    throw new Error(`--tag must match vYYYY.MM.DD.N (got ${opts.tag})`)
  }
  if (opts.offline && opts.update) {
    throw new Error('--update cannot be used with --offline')
  }
  if (opts.offline && !opts.dryRun) {
    throw new Error('--offline requires --dry-run')
  }
  return opts
}

export function parseDeployTag(tag: string) {
  const m = typeof tag === 'string' ? DEPLOY_TAG_RE.exec(tag) : null
  if (!m) return null
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    seq: Number(m[4]),
  }
}

export function compareDeployTags(a: string, b: string) {
  const pa = parseDeployTag(a)
  const pb = parseDeployTag(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  return (pa.year - pb.year) || (pa.month - pb.month) || (pa.day - pb.day) || (pa.seq - pb.seq)
}

export function formatUtcDatePrefix(date: Date | string = new Date()): string {
  if (typeof date === 'string') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`invalid date: ${date}`)
    return `v${date.replaceAll('-', '.')}`
  }
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0')
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(date.getUTCDate()).padStart(2, '0')
  return `v${yyyy}.${mm}.${dd}`
}

export function nextDeployTag(existingTags: Iterable<unknown>, date: Date | string = new Date()): string {
  const prefix = formatUtcDatePrefix(date)
  let maxSeq = 0
  for (const tag of existingTags) {
    if (typeof tag !== 'string' || !tag.startsWith(`${prefix}.`)) continue
    const parsed = parseDeployTag(tag)
    if (parsed && parsed.seq > maxSeq) maxSeq = parsed.seq
  }
  return `${prefix}.${maxSeq + 1}`
}

export function cleanTitle(raw: string) {
  let text = String(raw ?? '').trim()
  const issueNumbers: number[] = []
  let prNumber: number | null = null

  const leadingIssues = /^((?:\[#\d+\]\s*)+)/.exec(text)
  if (leadingIssues) {
    for (const m of leadingIssues[1].matchAll(/\[#(\d+)\]/g)) {
      const n = Number(m[1])
      if (!issueNumbers.includes(n)) issueNumbers.push(n)
    }
    text = text.slice(leadingIssues[0].length).trim()
  }

  const trailingPr = /\s*\(#(\d+)\)\s*$/.exec(text)
  if (trailingPr) {
    prNumber = Number(trailingPr[1])
    text = text.slice(0, trailingPr.index).trim()
  }

  return { title: text || String(raw ?? '').trim(), prNumber, issueNumbers }
}

export function extractIssueLinks(title: string, body: string) {
  const combined = `${String(title ?? '')}\n${String(body ?? '')}`
  const closes: number[] = []
  for (const m of combined.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*#(\d+)\b/gi)) {
    const n = Number(m[1])
    if (!closes.includes(n)) closes.push(n)
  }

  const refs: number[] = []
  for (const n of cleanTitle(title).issueNumbers) {
    if (!closes.includes(n) && !refs.includes(n)) refs.push(n)
  }
  for (const m of combined.matchAll(/\b(?:refs?|part\s+of|related\s+to|see|tracking)\s*:?\s*#(\d+)\b/gi)) {
    const n = Number(m[1])
    if (!closes.includes(n) && !refs.includes(n)) refs.push(n)
  }

  return { closes, refs }
}

export function extractIssueRefs(title: string, body: string) {
  const { closes, refs } = extractIssueLinks(title, body)
  return [...closes, ...refs]
}

function stripLocalPaths(line: string) {
  return line
    .replace(/\s*\(`?\/(?:tmp|Users|home)\/[^)`\s]+`?\)/g, '')
    .replace(/`\/(?:tmp|Users|home)\/[^`\s]+`/g, '')
    .trimEnd()
}

function cleanLine(line: string) {
  const trimmed = line.trim()
  if (!trimmed) return ''
  if (ISSUE_REF_LINE_RE.test(trimmed) || NOISE_LINE_RE.test(trimmed)) return ''
  return stripLocalPaths(line)
}

function splitMarkdownSections(markdown: string) {
  const sections: Section[] = [{ heading: null, level: 0, lines: [] }]
  let inFence = false
  for (const rawLine of markdown.split('\n')) {
    const trimmed = rawLine.trim()
    if (/^```|^~~~/.test(trimmed)) {
      inFence = !inFence
      sections.at(-1)!.lines.push(rawLine)
      continue
    }
    if (!inFence) {
      const heading = /^(#{1,3})\s+(.+?)\s*$/.exec(rawLine)
      if (heading) {
        sections.push({ heading: heading[2].trim(), level: heading[1].length, lines: [] })
        continue
      }
    }
    sections.at(-1)!.lines.push(rawLine)
  }
  return sections
}

function normalizeBulletsAndParagraphs(lines: string[]) {
  const entries: { type: string | null; text: string }[] = []
  let current: string[] = []
  let currentType: string | null = null

  const flush = () => {
    if (!current.length) return
    const text = current.join('\n').trim()
    if (text) entries.push({ type: currentType, text })
    current = []
    currentType = null
  }

  for (const rawLine of lines) {
    const cleaned = cleanLine(rawLine)
    const trimmed = cleaned.trim()
    if (!trimmed) {
      flush()
      continue
    }
    if (/^[-*]\s+/.test(trimmed)) {
      flush()
      currentType = 'bullet'
      current.push(`- ${trimmed.replace(/^[-*]\s+/, '')}`)
    } else if (currentType === 'bullet' && /^\s{2,}\S/.test(cleaned)) {
      // Continuation line of a bullet
      current[0] = `${current[0]} ${trimmed}`
    } else if (currentType === 'paragraph') {
      current.push(trimmed)
    } else {
      flush()
      currentType = 'paragraph'
      current.push(trimmed)
    }
  }
  flush()
  return entries
}

function closeCutMarkdown(rawCut: string) {
  let s = rawCut.replace(/[,:;(\s\-–—]+$/, '')
  const ticks = (s.match(/`/g) ?? []).length
  if (ticks % 2 === 1) {
    const lastTick = s.lastIndexOf('`')
    if (lastTick > 0) s = s.slice(0, lastTick).replace(/[,:;(\s\-–—]+$/, '')
  }
  const boldCount = (s.match(/\*\*/g) ?? []).length
  if (boldCount % 2 === 1) {
    const lastBold = s.lastIndexOf('**')
    if (lastBold > 8) s = s.slice(0, lastBold).replace(/[,:;(\s\-–—]+$/, '')
    else s = `${s}**`
  }
  return `${s}…`
}

function trimEntryText(text: string, limit: number) {
  if (text.length <= limit) return text
  const cut = text.slice(0, limit)
  const minBoundary = Math.floor(limit * 0.45)
  const sentenceEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  if (sentenceEnd >= minBoundary) {
    const candidate = cut.slice(0, sentenceEnd + 1)
    if ((candidate.match(/`/g) ?? []).length % 2 === 0 && (candidate.match(/\*\*/g) ?? []).length % 2 === 0) {
      return candidate
    }
  }
  const semiEnd = cut.lastIndexOf('; ')
  if (semiEnd >= minBoundary) {
    const candidate = cut.slice(0, semiEnd)
    if ((candidate.match(/`/g) ?? []).length % 2 === 0 && (candidate.match(/\*\*/g) ?? []).length % 2 === 0) {
      return `${candidate}.`
    }
  }
  const wordEnd = cut.lastIndexOf(' ')
  return closeCutMarkdown(wordEnd > 40 ? cut.slice(0, wordEnd) : cut)
}

function isNoisyBullet(bullet: string) {
  return DOCS_ONLY_BULLET_RE.test(bullet)
    || NOISY_BULLET_RE.test(bullet)
    || TEST_PATH_BULLET_RE.test(bullet)
    || COMMAND_BULLET_RE.test(bullet)
    || EMPTY_HEADER_BULLET_RE.test(bullet)
}

function cleanDistilledBullet(bullet: string) {
  let out = bullet.replace(
    /^([-*]\s+\*\*[^*]+?)\s*\([^)]*(?:\.(?:ts|tsx|js|mjs|rs|py|md|json|yml)|\/)[^)]*\)(\*\*\s*:)/,
    '$1$2',
  )
  // Strip pure source-path bold prefixes like "- **`engine/sf/sculpt-cars.mjs`**: Verb..." -> "- Verb..."
  out = out.replace(
    /^([-*]\s+)\*\*(?:`[^`*]+`(?:\s*[+,/]\s*`[^`*]+`)*|[a-z0-9_.-]+\/[a-z0-9_./-]+)\*\*\s*:\s+/i,
    '$1',
  )
  return out
}

export function extractReleaseSummary(body: string | null | undefined, { singleItem = false, title = '' }: { singleItem?: boolean; title?: string } = {}): ReleaseSummary | null {
  if (!body || !String(body).trim()) return null
  const normalized = String(body)
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim()
  if (!normalized) return null

  const sections = splitMarkdownSections(normalized)

  // Priority 1: explicit author-written `## Release notes` / `### Release notes` section.
  const explicit = sections.find((s) => s.heading && RELEASE_NOTES_HEADING_RE.test(s.heading))
  if (explicit) {
    const cleaned = explicit.lines
      .map((line) => cleanLine(line))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    if (/^(?:none|internal|n\/a|skip)\.?$/i.test(cleaned)) {
      return { source: 'internal', markdown: '' }
    }
    if (cleaned) return { source: 'explicit', markdown: cleaned }
  }

  // Priority 2: distill intro and substantive change sections while dropping check/verification logs.
  const maxBullets = singleItem ? 5 : 3
  const maxChars = singleItem ? 1800 : 750
  const maxSingleBullet = singleItem ? 480 : 280

  const hasNonRootChangeSection = sections.some((s) => s.heading && CHANGE_HEADING_RE.test(s.heading))
  const keptIntro: string[] = []
  const keptBullets: string[] = []
  const keptFallbackParagraphs: string[] = []
  const normalizedTitle = cleanTitle(title).title.toLowerCase()
  let skipUntilLevel = Infinity

  for (const section of sections) {
    if (section.heading) {
      if (section.level > skipUntilLevel) continue
      skipUntilLevel = Infinity
      if (SKIP_HEADING_RE.test(section.heading)
        || (hasNonRootChangeSection && ROOT_CAUSE_HEADING_RE.test(section.heading) && !/\bfix(?:es)?\b/i.test(section.heading))) {
        skipUntilLevel = section.level
        continue
      }
    }
    const entries = normalizeBulletsAndParagraphs(section.lines)
    if (!section.heading) {
      for (const entry of entries) {
        if (entry.type === 'paragraph') {
          if (entry.text.toLowerCase() === normalizedTitle) continue
          keptIntro.push(entry.text)
        } else {
          keptBullets.push(entry.text)
        }
      }
      continue
    }
    const isChangeSection = CHANGE_HEADING_RE.test(section.heading)
    for (const entry of entries) {
      if (entry.type === 'bullet') {
        keptBullets.push(entry.text)
      } else if (isChangeSection) {
        keptFallbackParagraphs.push(entry.text)
      }
    }
  }

  const filteredBullets = keptBullets
    .filter((b) => !isNoisyBullet(b))
    .map((b) => cleanDistilledBullet(b))
  const nonRootBullets = filteredBullets.filter((b) => !ROOT_CAUSE_BULLET_RE.test(b))
  const finalBullets = nonRootBullets.length ? nonRootBullets : filteredBullets

  const out: string[] = []
  let chars = 0

  if (keptIntro.length) {
    const introText = trimEntryText(keptIntro[0], singleItem ? 420 : 280)
    out.push(introText)
    chars += introText.length
  }

  if (finalBullets.length) {
    const bulletBlock: string[] = []
    for (const bullet of finalBullets) {
      if (bulletBlock.length >= maxBullets) break
      const trimmedBullet = trimEntryText(bullet, maxSingleBullet)
      if (chars + trimmedBullet.length > maxChars && (bulletBlock.length > 0 || out.length > 0)) break
      bulletBlock.push(trimmedBullet)
      chars += trimmedBullet.length
    }
    if (bulletBlock.length) out.push(bulletBlock.join('\n'))
  } else if (!out.length && keptFallbackParagraphs.length) {
    for (const para of keptFallbackParagraphs.slice(0, singleItem ? 3 : 1)) {
      const trimmedPara = trimEntryText(para, singleItem ? 420 : 280)
      if (chars + trimmedPara.length > maxChars && out.length > 0) break
      out.push(trimmedPara)
      chars += trimmedPara.length
    }
  }

  const markdown = out.join('\n\n').trim()
  return markdown ? { source: 'distilled', markdown } : null
}

function areaOfFile(path: string) {
  const file = String(path ?? '').replaceAll('\\', '/')
  if (file.startsWith('engine/') || file.startsWith('kits/') || file.startsWith('games/')) return 'realm'
  if (file.startsWith('services/site/') || file.startsWith('site/')) return 'site'
  if (file.startsWith('services/deploy/') || file.startsWith('deploy/') || file === '.github/workflows/deploy.yml' || file === '.github/pull_request_template.md') return 'deploy'
  if (file.startsWith('services/master/') || file.startsWith('master/')) return 'master'
  if (file.startsWith('guide/') || file.startsWith('scripts/doc') || /\.md$/i.test(file)) return 'docs'
  return 'other'
}

export function classifyArea(files: string[] | null | undefined): string {
  if (!files?.length) return 'other'
  let best = 'other'
  let bestRank = AREA_PRIORITY.get('other')!
  for (const file of files) {
    const area = areaOfFile(file)
    const rank = AREA_PRIORITY.get(area)!
    if (rank < bestRank) {
      best = area
      bestRank = rank
    }
  }
  return best
}

export function summarizeTouchedAreas(files: string[]) {
  const seen = new Set<string>()
  for (const file of files ?? []) seen.add(areaOfFile(file))
  return AREAS.filter((a) => seen.has(a.id)).map((a) => a.label)
}

export function classifyTopic(files: string[] | null | undefined, title = ''): string {
  const area = classifyArea(files)
  if (files?.length && area !== 'realm') return area

  const text = String(title ?? '')
  if (/\b(?:phone|iphone|safari|webkit|mobile|jetsam)\b/i.test(text)) return 'phone'
  if (/(?:carplay|marconi|richter|tyre|tire|wheel|driv(?:e|ing)|vehicle|cars?\b|crash\s+damage|ragdoll|sleeping\s+(?:debris|bodies)|blast\s+release|laser\s+beam|physics|solver|rubble|stunt)/i.test(text)) return 'vehicles'
  if (/\b(?:audio|sound|radio|music|voice|babble)\b/i.test(text)) return 'audio'
  if (/(?:robotaxi|traffic|crowd|pedestrian|sidewalk|curb|greenwich|presidio|skybridge|street|tile\s+fetch|city|\bnav\b|navigation|walk-?in)/i.test(text)) return 'city'
  if (/(?:\bgi\b|restir|\btaa\b|gtao|fog|shadow|\bsun\b|dusk|dawn|\bsky\b|water|blast\s+core|skid|smoke|steam|grass|upscal|shader|render|lighting|visual\s+effect|billow|bloom)/i.test(text)) return 'rendering'
  if (/(?:input|gamepad|touch|hud|menu|settings|make\s+bar|making\s+by\s+talking|explore|neon|sign|board|logo|payphone|egg|delivery|grapple|rocket|iddqd|minimap|map\s+picker|credit|workshop|controls|\bui\b|\bux\b)/i.test(text)) return 'ui'

  const scores = new Map<string, number>()
  const addScore = (topic: string) => scores.set(topic, (scores.get(topic) ?? 0) + 1)
  for (const rawFile of files ?? []) {
    const file = String(rawFile ?? '').replaceAll('\\', '/')
    if (!file.startsWith('engine/') || file.startsWith('engine/test/') || /[._-]test\./i.test(file)) continue
    if (/(?:phone|safari|webkit)/i.test(file)) addScore('phone')
    else if (/^engine\/(?:page\/sound|sound|mind\/voice)|babble|audio/i.test(file)) addScore('audio')
    else if (/^engine\/(?:core\/src\/(?:bodies|solver|support|joints|fire|ragdoll)|page\/(?:living|wheels|car|carplay|deform|cleave|pieces|stunts|drive|summon)|sf\/(?:cars|cabin|detail|sculpt|fleet|badges))/i.test(file)) addScore('vehicles')
    else if (/^engine\/page\/(?:march|broadway|gi|far|water|restir|gtao|taa|dynamic-shadows|sky|volumetric|fog|sun|lights|glow|puffs|grass|crumbs|billows|tracks|weather|under|cockpit|gpu-particles|smoke|upscal)/i.test(file)) addScore('rendering')
    else if (/^engine\/(?:core\/src\/(?:bay|city|heroes|nav|eqs)|bay\/|page\/(?:street|bay|neighborhood|walkin|minimap)|sf\/(?:build|pilot))/i.test(file)) addScore('city')
    else if (/^engine\/(?:kit\/|page\/(?:hud|play-hud|input|gamepad|keys|menus|settings|explore|neon|boards|entry|eggs|making|maker|ask|connect|delivery|combat|spells|wand|screens|logos|feedback|social))/i.test(file)) addScore('ui')
    else if (/^engine\/(?:core\/src\/lib\.rs|probe\/|page\/(?:worker|mover|pack|edits|wasm|world|recorder|main\.ts)|serve\.mjs)/i.test(file)) addScore('stability')
  }

  let best = files?.length ? 'stability' : (area === 'realm' ? 'stability' : area)
  let bestCount = 0
  for (const topic of TOPICS) {
    const count = scores.get(topic.id) ?? 0
    if (count > bestCount) {
      bestCount = count
      best = topic.id
    }
  }
  return best
}

function truncateTitle(text: string, max: number) {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${(space > 24 ? cut.slice(0, space) : cut).replace(/[,:;(\s]+$/, '')}…`
}

function topicOfItem(item: ListedItem): string | undefined {
  return item.topic ?? (item.files?.length ? classifyTopic(item.files, item.title) : (item.area === 'realm' ? classifyTopic([], item.title) : item.area))
}

export function formatReleaseTitle(tag: string, items: ListedItem[]): string {
  if (!items.length) return `${tag} — Maintenance deploy`
  if (items.length === 1) return `${tag} — ${truncateTitle(items[0].title, 120)}`
  const sorted = [...items].sort((a, b) => (TOPIC_PRIORITY.get(topicOfItem(a)) ?? 99) - (TOPIC_PRIORITY.get(topicOfItem(b)) ?? 99))
  const lead = sorted[0]
  const rest = items.length - 1
  return `${tag} — ${truncateTitle(lead.title, 76)} and ${rest} more ${rest === 1 ? 'change' : 'changes'}`
}

function formatRefBadge(item: ListedItem) {
  const parts: string[] = []
  if (item.prNumber) parts.push(`#${item.prNumber}`)
  else if (item.shortSha) parts.push(`\`${item.shortSha}\``)
  const pr = item.prNumber
  if (Array.isArray(item.closes) || Array.isArray(item.refs)) {
    const closes = (item.closes ?? []).filter((n) => n !== pr)
    const closeSet = new Set(closes)
    const refs = (item.refs ?? []).filter((n) => n !== pr && !closeSet.has(n))
    if (closes.length) parts.push(`${pr ? 'closes' : 'issue'} ${closes.map((n) => `#${n}`).join(', ')}`)
    if (refs.length) parts.push(`refs ${refs.map((n) => `#${n}`).join(', ')}`)
  } else {
    const extraIssues = (item.issues ?? []).filter((n) => n !== pr)
    if (extraIssues.length) {
      const label = pr ? 'closes' : 'issue'
      parts.push(`${label} ${extraIssues.map((n) => `#${n}`).join(', ')}`)
    }
  }
  return parts.join(', ')
}

function extractCompactLead(summary: ReleaseSummary | null | undefined, title: string) {
  if (!summary?.markdown || summary.source === 'internal') return null
  const firstBlock = summary.markdown.split(/\n\n+/)[0]?.trim()
  if (!firstBlock) return null
  let text = firstBlock.split('\n')[0].trim()
  if (/^[-*]\s+/.test(text)) {
    text = text.replace(/^[-*]\s+/, '').trim()
  }
  if (!text || text.toLowerCase() === String(title ?? '').trim().toLowerCase()) return null
  return trimEntryText(text, 200)
}

export function renderReleaseNotes({
  tag,
  sha,
  previousTag = null,
  repo = DEFAULT_REPO,
  items = [],
  pin = null,
  previousPin = null,
  dataTag = null,
  changedAreas = [],
  runUrl = null,
  customNotes = null,
}: NotesInput): string {
  const lines = [
    'Deployed to [voxels.world](https://voxels.world/) and [zahynailo.dev](https://zahynailo.dev/).',
  ]

  const trimmedCustom = customNotes ? String(customNotes).trim() : ''
  if (trimmedCustom) {
    lines.push('', trimmedCustom)
  }

  const byTopic = new Map<string | undefined, ListedItem[]>()
  for (const item of items) {
    const topicId = topicOfItem(item)
    const list = byTopic.get(topicId) ?? []
    list.push(item)
    byTopic.set(topicId, list)
  }

  const activeTopics = TOPICS.filter((topic) => byTopic.get(topic.id)?.length)
  if (items.length > 1 && !trimmedCustom && activeTopics.length) {
    lines.push('', `Includes ${items.length} changes across ${activeTopics.map((t) => t.heading).join(' · ')}.`)
  }

  const compactMode = items.length >= 6

  for (const topic of activeTopics) {
    const topicItems = byTopic.get(topic.id)!
    lines.push('', `## ${topic.heading}`)
    if (compactMode) {
      lines.push('')
      for (const item of topicItems) {
        const badge = formatRefBadge(item)
        const head = badge ? `**${item.title}** (${badge})` : `**${item.title}**`
        const lead = extractCompactLead(item.summary, item.title)
        lines.push(lead ? `- ${head} — ${lead}` : `- ${head}`)
      }
      continue
    }

    const detailed = topicItems.some((item) => item.summary?.markdown && item.summary.source !== 'internal')
    if (detailed) {
      for (const item of topicItems) {
        const badge = formatRefBadge(item)
        const heading = badge ? `${item.title} (${badge})` : item.title
        if (item.summary?.source === 'internal') {
          lines.push('', badge ? `- **${item.title}** (${badge})` : `- **${item.title}**`)
        } else {
          lines.push('', `### ${heading}`)
          if (item.summary?.markdown) {
            lines.push('', item.summary.markdown)
          }
        }
      }
    } else {
      lines.push('')
      for (const item of topicItems) {
        const badge = formatRefBadge(item)
        lines.push(badge ? `- **${item.title}** (${badge})` : `- **${item.title}**`)
      }
    }
  }

  if (!items.length) {
    lines.push('', 'Re-deployed current `main` with no new commits since the previous release.')
  }

  const shortSha = sha.slice(0, 8)
  const details = [
    `- **Live**: [voxels.world](https://voxels.world/) · [zahynailo.dev](https://zahynailo.dev/)`,
    `- **Commit**: [\`${shortSha}\`](https://github.com/${repo}/commit/${sha})`,
  ]
  if (pin) {
    const pinText = previousPin && previousPin !== pin
      ? `updated \`${previousPin.slice(0, 12)}\` → \`${pin.slice(0, 12)}\``
      : `\`${pin.slice(0, 12)}\``
    const bundleNote = dataTag ? ` (bundle \`${dataTag}\`)` : ''
    details.push(`- **SF city pin**: ${pinText}${bundleNote}`)
  }
  if (changedAreas.length) {
    details.push(`- **Changed areas**: ${changedAreas.join(', ')}`)
  }
  if (runUrl) {
    details.push(`- **Workflow run**: ${runUrl}`)
  }
  if (previousTag) {
    details.push(`- **Full changelog**: https://github.com/${repo}/compare/${previousTag}...${tag}`)
  }

  lines.push('', '## Deploy details', '', ...details)
  return `${lines.join('\n')}\n`
}

export function findReleaseState(releases: KnownRelease[] | null | undefined, { sha, resolveTag, isAncestor }: { sha: string; resolveTag: (tag: string) => string | null; isAncestor: (ancestor: string, of: string) => boolean }): { existing: KnownRelease | null; previous: { tag: string; sha: string; url: string | undefined } | null } {
  const deployReleases = (releases ?? [])
    .filter((r) => !r.draft && DEPLOY_TAG_RE.test(r.tag_name))
    .sort((a, b) => compareDeployTags(b.tag_name, a.tag_name))

  let matchedIndex = -1
  let existing = null
  for (let i = 0; i < deployReleases.length; i++) {
    const r = deployReleases[i]
    const tagSha = resolveTag(r.tag_name) ?? (typeof r.target_commitish === 'string' && /^[0-9a-f]{40}$/i.test(r.target_commitish) ? r.target_commitish : null)
    if (tagSha === sha) {
      existing = r
      matchedIndex = i
      break
    }
  }

  const start = existing ? matchedIndex + 1 : 0
  for (let i = start; i < deployReleases.length; i++) {
    const r = deployReleases[i]
    const tagSha = resolveTag(r.tag_name)
    if (tagSha && tagSha !== sha && isAncestor(tagSha, sha)) {
      return { existing, previous: { tag: r.tag_name, sha: tagSha, url: r.html_url } }
    }
  }

  return { existing, previous: null }
}

/** What git says, trimmed; with `allowFailure`, null where it fails. */
function git(args: string[], options: { allowFailure: true; cwd?: string }): string | null
function git(args: string[], options?: { allowFailure?: false; cwd?: string }): string
function git(args: string[], { cwd = repoRoot, allowFailure = false }: { allowFailure?: boolean; cwd?: string } = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()
  } catch (err) {
    if (allowFailure) return null
    throw err
  }
}

function resolveToken(env = process.env): string | null {
  if (env.GH_TOKEN) return env.GH_TOKEN
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch {
    return null
  }
}

function makeGitHubClient({ repo, token }: { repo: string; token: string | null }) {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'voxelwright-deploy-release',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`

  // What GitHub answers is unknown JSON: each method below says what it is taken for.
  async function request(path: string, { method = 'GET', body = null, okStatuses = [200] }: { method?: string; body?: object | null; okStatuses?: number[] } = {}): Promise<unknown> {
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
    })
    if (!okStatuses.includes(res.status)) {
      const detail = (await res.text()).slice(0, 400)
      const err: ApiError = new Error(`GitHub API ${method} ${path} returned HTTP ${res.status}: ${detail}`)
      err.status = res.status
      err.detail = detail
      throw err
    }
    return res.status === 204 ? null : res.json()
  }

  return {
    async listReleases() {
      const all: GitHubRelease[] = []
      for (let page = 1; page <= 5; page++) {
        const batch = await request(`/repos/${repo}/releases?per_page=100&page=${page}`) as GitHubRelease[]
        all.push(...batch)
        if (batch.length < 100) break
      }
      return all
    },
    async getCommitPulls(sha: string) {
      return request(`/repos/${repo}/commits/${sha}/pulls`) as Promise<GitHubPull[]>
    },
    async getPull(number: number) {
      return request(`/repos/${repo}/pulls/${number}`) as Promise<GitHubPull>
    },
    async createRelease(payload: ReleasePayload) {
      return request(`/repos/${repo}/releases`, { method: 'POST', body: payload, okStatuses: [201] }) as Promise<GitHubRelease>
    },
    async updateRelease(id: number, payload: { name: string; body: string }) {
      return request(`/repos/${repo}/releases/${id}`, { method: 'PATCH', body: payload }) as Promise<GitHubRelease>
    },
  }
}

function readPinAt(ref: string | null | undefined): string | null {
  if (!ref) return null
  const content = git(['show', `${ref}:engine/sf/pilot/current.json`], { allowFailure: true })
  if (!content) return null
  try {
    return (JSON.parse(content) as Partial<Pin>).release ?? null
  } catch {
    return null
  }
}

function readLocalDataInfo() {
  let pin: string | null = null
  let dataTag: string | null = null
  const pinFile = join(repoRoot, 'engine/sf/pilot/current.json')
  const dataFile = join(here, 'data.json')
  if (existsSync(pinFile)) {
    try { pin = (JSON.parse(readFileSync(pinFile, 'utf8')) as Partial<Pin>).release ?? null } catch {}
  }
  if (existsSync(dataFile)) {
    try { dataTag = (JSON.parse(readFileSync(dataFile, 'utf8')) as Partial<BundleRecord>).tag ?? null } catch {}
  }
  return { pin, dataTag }
}

function listCommitsInRange(sha: string, sinceRef: string | null): Commit[] {
  const SEP_REC = '\x1e'
  const SEP_FLD = '\x1f'
  const rangeArgs = sinceRef ? [`${sinceRef}..${sha}`] : ['-n', '1', sha]
  const raw = git(['log', '--first-parent', `--format=%H${SEP_FLD}%s${SEP_FLD}%b${SEP_REC}`, ...rangeArgs])
  if (!raw) return []
  return raw
    .split(SEP_REC)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [commitSha, subject = '', body = ''] = chunk.split(SEP_FLD)
      const filesRaw = git(['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--first-parent', commitSha], { allowFailure: true }) ?? ''
      const files = filesRaw.split('\n').map((f) => f.trim()).filter(Boolean)
      return { sha: commitSha.trim(), subject: subject.trim(), body: body.trim(), files }
    })
}

async function buildItems(commits: Commit[], api: ReturnType<typeof makeGitHubClient> | null): Promise<ReleaseItem[]> {
  const nonMerge = commits.filter((c) => !MERGE_NOISE_RE.test(c.subject))
  const chosen = nonMerge.length ? nonMerge : commits
  const singleItem = chosen.length === 1
  const seenPrs = new Set<number>()
  const items: ReleaseItem[] = []

  for (const commit of chosen) {
    const parsedSubject = cleanTitle(commit.subject)
    let prNumber = parsedSubject.prNumber
    let pr: GitHubPull | null = null

    if (api) {
      try {
        if (!prNumber) {
          const pulls = await api.getCommitPulls(commit.sha)
          const merged = pulls.find((p) => p.merged_at) ?? pulls[0]
          if (merged) {
            prNumber = merged.number
            pr = merged
          }
        }
        if (prNumber && !pr) {
          pr = await api.getPull(prNumber)
        }
      } catch (err) {
        console.warn(`release: warning: could not read PR metadata for ${commit.sha.slice(0, 8)}: ${(err as Error).message}`)
      }
    }

    if (prNumber && seenPrs.has(prNumber)) continue
    if (prNumber) seenPrs.add(prNumber)

    const rawTitle = pr?.title ?? commit.subject
    const rawBody = pr?.body ?? commit.body
    const cleaned = cleanTitle(rawTitle)
    const links = extractIssueLinks(rawTitle, `${commit.subject}\n${rawBody}`)
    const summary = extractReleaseSummary(rawBody, { singleItem, title: cleaned.title })

    items.push({
      prNumber: prNumber ?? cleaned.prNumber,
      sha: commit.sha,
      shortSha: commit.sha.slice(0, 8),
      title: cleaned.title,
      closes: links.closes,
      refs: links.refs,
      issues: [...links.closes, ...links.refs],
      area: classifyArea(commit.files),
      topic: classifyTopic(commit.files, cleaned.title),
      files: commit.files,
      summary,
      url: pr?.html_url ?? null,
    })
  }

  return items
}

function appendStepSummary(line: string) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (!summaryPath) return
  try {
    appendFileSync(summaryPath, `${line}\n`)
  } catch {}
}

function resolveBootstrapSince(sha: string, env = process.env): string | null {
  const before = env.DEPLOY_BEFORE_SHA
  if (!before || /^0+$/.test(before)) return null
  const resolved = git(['rev-parse', '--verify', '--quiet', `${before}^{commit}`], { allowFailure: true })
  if (!resolved || resolved === sha) return null
  const ancestor = git(['merge-base', '--is-ancestor', resolved, sha], { allowFailure: true })
  if (ancestor === null) return null
  const count = Number(git(['rev-list', '--first-parent', '--count', `${resolved}..${sha}`], { allowFailure: true }) ?? '999')
  return count > 0 && count <= 30 ? resolved : null
}

async function main() {
  const opts = parseReleaseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log('usage: node deploy/release.ts [--dry-run] [--update] [--notes-file <path>] [--sha <ref>] [--since <ref>] [--tag <tag>] [--date <YYYY-MM-DD>] [--offline]')
    return
  }

  const customNotes = opts.notesFile
    ? (opts.notesFile === '-' ? readFileSync(0, 'utf8') : readFileSync(opts.notesFile, 'utf8')).trim() || null
    : null

  const repo = process.env.GITHUB_REPOSITORY || DEFAULT_REPO
  const sha = git(['rev-parse', '--verify', `${opts.sha ?? process.env.GITHUB_SHA ?? 'HEAD'}^{commit}`])
  const token = opts.offline ? null : resolveToken(process.env)
  if (!opts.dryRun && !token) {
    throw new Error('GH_TOKEN (or an authenticated `gh` CLI) is required to create a GitHub Release')
  }
  const api = opts.offline ? null : makeGitHubClient({ repo, token })

  const localTags = (git(['tag', '--list', 'v*'], { allowFailure: true }) ?? '')
    .split('\n')
    .map((t) => t.trim())
    .filter((t) => DEPLOY_TAG_RE.test(t))

  let releases: KnownRelease[] = []
  if (api) {
    releases = await api.listReleases()
  } else {
    releases = localTags.map((tag_name) => ({ tag_name, draft: false }))
  }

  const resolveTag = (tag: string) => git(['rev-parse', '--verify', '--quiet', `${tag}^{commit}`], { allowFailure: true })
  const isAncestor = (a: string, b: string) => git(['merge-base', '--is-ancestor', a, b], { allowFailure: true }) !== null
  const { existing, previous } = findReleaseState(releases, { sha, resolveTag, isAncestor })

  if (existing && !opts.dryRun && !opts.update) {
    const where = existing.html_url ?? existing.tag_name
    console.log(`release: ${sha.slice(0, 8)} is already released as ${existing.tag_name} (${where})`)
    appendStepSummary(`- Release already exists for \`${sha.slice(0, 8)}\`: [${existing.tag_name}](${where}).`)
    return
  }

  const sinceRef = opts.since
    ? git(['rev-parse', '--verify', `${opts.since}^{commit}`])
    : (previous?.sha ?? resolveBootstrapSince(sha, process.env))
  const previousTag = opts.since ? (DEPLOY_TAG_RE.test(opts.since) ? opts.since : null) : (previous?.tag ?? null)

  const allDeployTags = new Set([
    ...localTags,
    ...releases.map((r) => r.tag_name).filter((t) => DEPLOY_TAG_RE.test(t)),
  ])
  const tag = opts.tag ?? nextDeployTag(allDeployTags, opts.date ?? new Date())

  const commits = listCommitsInRange(sha, sinceRef)
  const items = await buildItems(commits, api)
  const allFiles = [...new Set(commits.flatMap((c) => c.files))]
  const changedAreas = summarizeTouchedAreas(allFiles)
  const { pin, dataTag } = readLocalDataInfo()
  const previousPin = sinceRef ? readPinAt(sinceRef) : null
  const runUrl = process.env.GITHUB_RUN_ID
    ? `https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : null

  const title = formatReleaseTitle(tag, items)
  const body = renderReleaseNotes({
    tag,
    sha,
    previousTag,
    repo,
    items,
    pin,
    previousPin,
    dataTag,
    changedAreas,
    runUrl,
    customNotes,
  })

  if (opts.dryRun) {
    console.log(`Tag:   ${existing && opts.update ? existing.tag_name : tag}`)
    console.log(`Title: ${existing && opts.update ? formatReleaseTitle(existing.tag_name, items) : title}`)
    console.log(`Range: ${previousTag ?? sinceRef?.slice(0, 8) ?? '(single commit)'}..${sha.slice(0, 8)} (${items.length} item${items.length === 1 ? '' : 's'})`)
    if (existing) console.log(`Note:  ${sha.slice(0, 8)} is already released as ${existing.tag_name}${opts.update ? ' (would update)' : ''}`)
    console.log('\n---\n')
    console.log(existing && opts.update ? renderReleaseNotes({
      tag: existing.tag_name,
      sha,
      previousTag,
      repo,
      items,
      pin,
      previousPin,
      dataTag,
      changedAreas,
      runUrl,
      customNotes,
    }) : body)
    return
  }

  const createPayload = (releaseTag: string): ReleasePayload => ({
    tag_name: releaseTag,
    target_commitish: sha,
    name: formatReleaseTitle(releaseTag, items),
    body: renderReleaseNotes({
      tag: releaseTag,
      sha,
      previousTag,
      repo,
      items,
      pin,
      previousPin,
      dataTag,
      changedAreas,
      runUrl,
      customNotes,
    }),
    draft: false,
    prerelease: false,
    make_latest: 'true',
  })

  if (existing && opts.update) {
    const updated = await api!.updateRelease(existing.id!, { // past a dry run there is a client, and what it listed has ids
      name: formatReleaseTitle(existing.tag_name, items),
      body: renderReleaseNotes({
        tag: existing.tag_name,
        sha,
        previousTag,
        repo,
        items,
        pin,
        previousPin,
        dataTag,
        changedAreas,
        runUrl,
        customNotes,
      }),
    })
    console.log(`release: updated ${updated.tag_name} (${updated.html_url})`)
    appendStepSummary(`- Updated GitHub Release [\`${updated.tag_name}\`](${updated.html_url}) for \`${sha.slice(0, 8)}\`.`)
    return
  }

  let created
  try {
    created = await api!.createRelease(createPayload(tag))
  } catch (err) {
    if ((err as ApiError).status === 422 && !opts.tag && /already_exists/i.test((err as ApiError).detail ?? '')) {
      const refreshed = await api!.listReleases()
      const refreshedState = findReleaseState(refreshed, { sha, resolveTag, isAncestor })
      if (refreshedState.existing) {
        const where = refreshedState.existing.html_url ?? refreshedState.existing.tag_name
        console.log(`release: ${sha.slice(0, 8)} is already released as ${refreshedState.existing.tag_name} (${where})`)
        appendStepSummary(`- Release already exists for \`${sha.slice(0, 8)}\`: [${refreshedState.existing.tag_name}](${where}).`)
        return
      }
      const retryTag = nextDeployTag(
        [...allDeployTags, ...refreshed.map((r) => r.tag_name).filter((t) => DEPLOY_TAG_RE.test(t))],
        opts.date ?? new Date(),
      )
      created = await api!.createRelease(createPayload(retryTag))
    } else {
      throw err
    }
  }

  console.log(`release: published ${created.tag_name} (${created.html_url})`)
  appendStepSummary(`- Recorded GitHub Release [\`${created.tag_name}\`](${created.html_url}) for \`${sha.slice(0, 8)}\`.`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`release: ${err.message}`)
    process.exit(1)
  })
}
