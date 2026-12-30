// Offline only. The workbook records human decisions, never infers clearance from a file.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

// ── The private workbook, book.json ──
// People fill it in by hand, so these say what a right one holds. `plan`, `settled` and `run` check what they use.

/** Who made a picture, where it came from and what its licence asks. */
type Provenance = Record<(typeof provenance)[number], string>
/** A picture in the workbook's folder, with the digest and the size (`1024x768`) it was recorded with. */
interface PictureFile { file: string; sha256: string; pixels?: string }
/** A picture that somebody else made. `decision` is `unknown` until a person writes `cleared` or `rejected`. */
interface Source extends PictureFile, Provenance { decision: string; uses?: Partial<Record<(typeof rights)[number], boolean>> }
/** One picture that was made for a view, and what a person thought of it: `approved`, `rejected` or `withdrawn`. */
interface Take extends PictureFile { key: string; request?: StudyRequest; decision: string; reason: string }
/** A view of the vehicle. With no layout only `takes` is there and the rest comes from the checklist. */
interface View {
  /** Sources and earlier views it is made from. */
  inputs?: string[]
  ratio?: string
  brief?: string
  review?: string
  takes: Take[]
  /** A source whose shape the picture must match. */
  photo?: string
  /** Why the vehicle has no such view. */
  absent?: string
  model?: string
}
/** One of the maker's figures. `source` is left out of the brief that an artist gets. */
export interface Dimension { name: string; mm: number; basis: string; source?: string }
/** A place where the sheet or a view contradicts dimensions.md. */
interface Conflict { topic: string; sheet: string; dimensions: string; authority: string; decision: string; notes: string }
interface Book {
  layout?: string
  identity: string
  model: string
  size: string
  requirements: string
  dimensions: Dimension[]
  conflicts: Conflict[]
  sources: Record<string, Source>
  views: Record<string, View>
}

// ── The plan made from it ──

/** A view to draw, by its number (`E01`); `ids` are its inputs. */
interface Study { id: string; ids: string[]; ratio: string; prompt: string; review: string }
/** What the image model is asked for. Its digest is the study's key, so any change asks for a new take. */
interface StudyRequest {
  id: string
  identity: string
  model: string
  size: string
  ratio: string
  prompt: string
  /** `sha256` is missing while the input itself is not approved. */
  inputs: { id: string; sha256?: string }[]
}
/** A cleared source or an approved take, for later studies and the artist. */
interface ReadyPicture { id: string; file: string; sha256: string; obligations: string[] }
interface StudyRow extends StudyRequest {
  review: string
  draws: number
  status: 'blocked' | 'ready' | 'stale' | 'approved'
  files?: string[]
  key?: string
  request?: StudyRequest
  output?: ReadyPicture
}
interface AbsentRow { id: string; status: 'N/A'; absent: string; key?: undefined; request?: undefined; output?: undefined }

function sniffImage(bytes: Uint8Array) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  return null
}

function imageDimensions(bytes: Uint8Array, kind = sniffImage(bytes)) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (kind === 'png') {
    if (b.length < 29 || b.toString('ascii', 12, 16) !== 'IHDR') return null
    if (b.readUInt32BE(8) < 13) return null
    const width = b.readUInt32BE(16), height = b.readUInt32BE(20)
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (kind === 'jpeg') {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null
    let i = 2
    while (i + 1 < b.length) {
      if (b[i] !== 0xff) return null
      while (i + 1 < b.length && b[i + 1] === 0xff) i++
      if (i + 1 >= b.length) return null
      const marker = b[i + 1]
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { i += 2; continue }
      if (marker === 0xda) break
      if (i + 3 >= b.length) return null
      const segLen = b.readUInt16BE(i + 2)
      if (segLen < 2 || i + 2 + segLen > b.length) return null
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (segLen < 7 || i + 8 >= b.length) return null
        const height = b.readUInt16BE(i + 5), width = b.readUInt16BE(i + 7)
        return width > 0 && height > 0 ? { width, height } : null
      }
      i += 2 + segLen
    }
    return null
  }
  if (kind === 'webp') {
    if (b.length < 20 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null
    const chunk = b.toString('latin1', 12, 16)
    if (chunk === 'VP8 ') {
      if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
      const width = b.readUInt16LE(26) & 0x3fff, height = b.readUInt16LE(28) & 0x3fff
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (chunk === 'VP8L') {
      if (b.length < 25 || b[20] !== 0x2f) return null
      const bits = b.readUInt32LE(21)
      const width = (bits & 0x3fff) + 1, height = ((bits >> 14) & 0x3fff) + 1
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (chunk === 'VP8X') {
      if (b.length < 30) return null
      const width = 1 + (b[24] | (b[25] << 8) | (b[26] << 16))
      const height = 1 + (b[27] | (b[28] << 8) | (b[29] << 16))
      return width > 0 && height > 0 ? { width, height } : null
    }
    return null
  }
  return null
}

const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
const filled = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}

const checklist = () => readFileSync(new URL('../reference-views.md', import.meta.url), 'utf8').split('\n')

// Snapshot the small selection in the private book so it can be tailored to one trim.
function initialViews(layout: string | undefined): Record<string, View> {
  if (!layout) return Object.fromEntries([...catalogue().keys()].map(id => [id, { takes: [] }]))
  const counts: Record<string, number> = { 'two-seat': 10, '2+2': 11, 'four-door': 12 }
  check(Object.hasOwn(counts, layout), 'Unknown vehicle layout')
  const groups = ['All']
  if (layout !== 'two-seat') groups.push('Rear seats')
  if (layout === 'four-door') groups.push('Rear doors')
  const views: Record<string, View> = {}
  for (const line of checklist()) {
    const [, group, id, order, ratio, brief, review] = line.split('|').map(s => s.trim())
    if (!groups.includes(group)) continue
    check(!Object.hasOwn(views, id), 'Duplicate core view')
    views[id] = { inputs: order.split(', '), ratio, brief, review, takes: [] }
  }
  check(Object.keys(views).length === counts[layout], 'Check layout table format and coverage')
  return views
}

function adaptiveRows(book: Book): Map<string, Study> {
  const rows = new Map<string, Study>()
  for (const [id, { inputs, ratio, brief, review }] of Object.entries(book.views)) {
    check(/^[A-Z]\d\d$/.test(id) && filled(brief) && filled(review) && filled(ratio), 'Invalid study ' + id)
    check(Array.isArray(inputs) && inputs.every(i => filled(i) &&
      (rows.has(i) || Object.hasOwn(book.sources, i))), id + ' needs a source or earlier view as input')
    rows.set(id, { id, ids: inputs, ratio, prompt: brief, review })
  }
  return rows
}

function catalogue(): Map<string, Study> {
  const rows = new Map<string, Study>()
  for (const line of checklist().filter(line => line.startsWith('| ☐'))) {
    const [, , id, inputs, ratio, prompt, review] = line.split('|').map(s => s.trim())
    const ids = inputs === '—' ? [] : inputs.split(', ')
    check(/^[A-Z]\d\d$/.test(id) && !rows.has(id) && ratio && prompt && review &&
      ids.every(input => rows.has(input) || ['Mark', 'Grain'].includes(input)), 'Invalid checklist row')
    rows.set(id, { id, ids, ratio, prompt, review })
  }
  check(rows.size === 60, 'Check reference table format and coverage')
  return rows
}

const rights = ['copy', 'provider', 'transform', 'commercial'] as const
const provenance = ['origin', 'creator', 'licence', 'evidence', 'date', 'obligations'] as const
// Where the sheet or views can contradict dimensions.md, and which source may settle it.
const topics = ['width', 'arch-gap', 'rim-tire', 'wheelbase', 'track', 'trim', 'exhaust', 'badge', 'other']
const authorities = ['dimensions', 'sheet', 'view', 'owner']

// Checks the conflicts people recorded. It cannot find one that nobody wrote down.
function settled(conflicts: Conflict[]) {
  check(Array.isArray(conflicts),
    'Missing conflicts list: compare the sheet with dimensions.md, then record each conflict or [] (refs.md)')
  const open: string[] = []
  const result = conflicts.map((entry, i) => {
    const name = 'conflicts[' + i + ']'
    check(topics.includes(entry?.topic), name + ' needs a topic: ' + topics.join(', '))
    const missing = (['sheet', 'dimensions', 'authority', 'decision', 'notes'] as const).filter(k =>
      k === 'authority' ? !authorities.includes(entry[k]) : !filled(entry[k]))
    if (missing.length) open.push(name + ' ' + entry.topic + ' needs ' + missing.join(', '))
    const { topic, authority, decision } = entry
    return { topic, authority, decision }
  })
  check(!open.length, 'Unresolved sheet-vs-dimensions conflict (authority is ' + authorities.join(', ') +
    '): ' + open.join('; '))
  return result
}

function candidate(file: string): Source {
  // `fromEntries` forgets which keys it was given: here they are the whole of each list.
  return { file, sha256: '', decision: 'unknown', ...Object.fromEntries(provenance.map(k => [k, ''])) as Provenance,
    uses: Object.fromEntries(rights.map(k => [k, false])) }
}

function asset(root: string, entry: PictureFile) {
  check(filled(entry.file), 'Missing filename')
  const path = realpathSync(join(root, entry.file))
  check(relative(realpathSync(root), path).split(sep)[0] !== '..', 'Image outside private workbook')
  const bytes = readFileSync(path)
  check(bytes.length && hash(bytes) === entry.sha256, 'Missing or changed file hash')
  const dim = imageDimensions(bytes)
  check(dim, 'Expected a PNG, JPEG or WebP image')
  if (entry.pixels !== undefined) check(entry.pixels === dim.width + 'x' + dim.height, 'Incorrect image size')
  return bytes
}

function plan(root: string, book: Book, rows: Map<string, Study>): (StudyRow | AbsentRow)[] {
  const available = new Map<string, ReadyPicture>()
  for (const [id, source] of Object.entries(book.sources)) {
    check(!rows.has(id), 'Source shadows a study')
    if (source.decision === 'rejected') continue
    check(source.decision === 'cleared' && rights.every(k => source.uses?.[k] === true) &&
      provenance.every(k => filled(source[k])), 'Incomplete provenance or clearance')
    asset(root, source)
    available.set(id, { id, file: source.file, sha256: source.sha256, obligations: [source.obligations] })
  }
  check(filled(book.identity) && filled(book.model) && filled(book.size), 'Missing identity or settings')
  const result: (StudyRow | AbsentRow)[] = []
  for (const id of Object.keys(book.views)) check(rows.has(id), 'Unknown view')
  for (const { id, ids, ratio, prompt, review } of rows.values()) {
    const { photo, brief = prompt, takes, absent, model = book.model } = book.views[id]
    check(filled(brief) && filled(model) && Array.isArray(takes), id + ' invalid entry')
    if (filled(absent)) {
      result.push({ id, status: 'N/A', absent })
      continue
    }
    if (photo) check(filled(photo) && Object.hasOwn(book.sources, photo), id + ' unknown photo')
    const order = photo ? [photo, ...ids] : ids
    check(order.every((key) => rows.has(key) || available.has(key)), id + ' missing cleared source')
    const inputs = order.map((key) => available.get(key))
    const request: StudyRequest = { id, identity: book.identity, model, size: book.size, ratio,
      prompt: (photo ? "Match image 1's shape. Replace all original marks. " : '') + brief,
      inputs: inputs.map((input, i) => ({ id: order[i], sha256: input?.sha256 })) }
    const row: StudyRow = { ...request, review, draws: takes.length, status: 'blocked' }
    result.push(row)
    if (!inputs.every(Boolean)) continue
    row.files = inputs.map((input) => input!.file) // (Each is there: the line above.)
    row.key = hash(json(request))
    row.request = request
    const take = takes.findLast((t) => t.decision !== 'rejected')
    row.status = 'ready'
    if (!take || take.decision === 'withdrawn') continue
    check(take.decision === 'approved', id + ' unknown decision')
    row.status = 'stale'
    if (json(take.request) !== json(request) || take.key !== row.key) continue
    check(filled(take.reason) && filled(take.pixels), id + ' incomplete review')
    try { asset(root, take) } catch { continue }
    row.status = 'approved'
    row.output = { id, file: take.file, sha256: take.sha256,
      obligations: [...new Set(inputs.flatMap((input) => input!.obligations))] }
    available.set(id, row.output)
  }
  return result
}

/**
 * One command on the workbook in `root`. `args` may be too few: `join` refuses a missing `root`, `init` takes no layout,
 * and `record` and `handoff` check each argument they use.
 */
export function run(command: string, root: string, ...args: string[]) {
  const path = join(root, 'book.json')
  if (command === 'init') {
    const [layout]: (string | undefined)[] = args
    const views = initialViews(layout)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const book: Book = { layout, identity: layout ? '' : 'Valor Duelist', model: 'Nano Banana 3', size: '1K',
      requirements: '', dimensions: [], conflicts: [], sources: layout ? { Sheet: candidate('sheet.png') }
        : { Mark: candidate('mark.png'), Grain: candidate('grain.png') }, views }
    writeFileSync(path, json(book), { flag: 'wx', mode: 0o600 })
    return
  }
  if (command === 'plan') rmSync(join(root, 'plan.json'), { force: true })
  const book: Book = JSON.parse(readFileSync(path, 'utf8'))
  const list = plan(root, book, book.layout ? adaptiveRows(book) : catalogue())
  if (command === 'plan') {
    writeFileSync(join(root, 'plan.json'), json(list.map(({ request, ...row }) => row)), { mode: 0o600 })
    check(!list.some(row => row.status === 'stale'), 'Stale studies in plan')
    return
  }
  if (command === 'record') {
    const [id, key, decision, file, sha256, pixels, reason] = args
    const row = list.find(r => r.id === id)
    check(row?.key && key === row.key, 'Blocked or changed request')
    check(['approved', 'rejected'].includes(decision) && filled(reason) && /^[1-9]\d*x[1-9]\d*$/.test(pixels),
      'Record decision, returned dimensions and review reason')
    asset(root, { file, sha256, pixels })
    book.views[id].takes.push({ key, request: row.request, decision, file, sha256, pixels, reason })
    const temp = path + '.tmp'
    writeFileSync(temp, json(book), { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
    return
  }
  check(command === 'handoff' && args.length >= 2, 'See refs.md for usage')
  const [destination, ...ids] = args
  const { identity, dimensions, requirements } = book
  check(filled(requirements) && Array.isArray(dimensions) &&
    dimensions.every(d => filled(d.name) && Number.isFinite(d.mm)), 'Missing requirements or dimensions')
  // Only the maker's published figures reach an artist (#2229). Numbers measured from
  // the old in-game car or designed for it overrode the reference sheets on five cars.
  for (const d of dimensions) check(d.basis === 'published' && filled(d.source),
    'Dimension "' + d.name + '" needs basis "published" and a source. Remove it and let the references govern')
  const conflicts = settled(book.conflicts)
  const studies = ids.map(id => {
    const output = list.find(row => row.id === id)?.output
    check(output, id + ' lacks current approval')
    const ext = output.file.match(/\.(png|jpe?g|webp)$/i)?.[0]
    check(ext, 'Expected an image filename')
    return { ...output, file: id + ext, bytes: asset(root, output) }
  })
  mkdirSync(destination, { mode: 0o700 })
  for (const { file, bytes } of studies) writeFileSync(join(destination, file), bytes, { flag: 'wx', mode: 0o600 })
  writeFileSync(join(destination, 'brief.json'), json({ identity, requirements,
    dimensions: dimensions.map(({ name, mm, basis }) => ({ name, mm, basis })), conflicts,
    studies: studies.map(({ bytes, ...study }) => study) }), { mode: 0o600 })
}

if (import.meta.main) {
  try { run(...process.argv.slice(2) as [string, string, ...string[]]) } catch (error) {
    console.error((error as NodeJS.ErrnoException).code || (error instanceof SyntaxError ? 'Invalid workbook JSON' : (error as Error).message))
    process.exitCode = 1
  }
}
