// Offline only. The workbook records human decisions, never infers clearance from a file.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { imageDimensions } from '../agy.mjs'

const hash = data => createHash('sha256').update(data).digest('hex')
const filled = value => typeof value === 'string' && value.trim().length > 0
const json = value => JSON.stringify(value, null, 2) + '\n'
function check(ok, message) {
  if (!ok) throw Error(message)
}

const checklist = () => readFileSync(new URL('../reference-views.md', import.meta.url), 'utf8').split('\n')

// Snapshot the small selection in the private book so it can be tailored to one trim.
function initialViews(layout) {
  if (!layout) return Object.fromEntries([...catalogue().keys()].map(id => [id, { takes: [] }]))
  const counts = { 'two-seat': 10, '2+2': 11, 'four-door': 12 }
  check(Object.hasOwn(counts, layout), 'Unknown vehicle layout')
  const groups = ['All']
  if (layout !== 'two-seat') groups.push('Rear seats')
  if (layout === 'four-door') groups.push('Rear doors')
  const views = {}
  for (const line of checklist()) {
    const [, group, id, order, ratio, brief, review] = line.split('|').map(s => s.trim())
    if (!groups.includes(group)) continue
    check(!Object.hasOwn(views, id), 'Duplicate core view')
    views[id] = { inputs: order.split(', '), ratio, brief, review, takes: [] }
  }
  check(Object.keys(views).length === counts[layout], 'Check layout table format and coverage')
  return views
}

function adaptiveRows(book) {
  const rows = new Map()
  for (const [id, { inputs, ratio, brief, review }] of Object.entries(book.views)) {
    check(/^[A-Z]\d\d$/.test(id) && filled(brief) && filled(review) && filled(ratio), 'Invalid study ' + id)
    check(Array.isArray(inputs) && inputs.every(i => filled(i) &&
      (rows.has(i) || Object.hasOwn(book.sources, i))), id + ' needs a source or earlier view as input')
    rows.set(id, { id, ids: inputs, ratio, prompt: brief, review })
  }
  return rows
}

function catalogue() {
  const rows = new Map()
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

const rights = ['copy', 'provider', 'transform', 'commercial']
const provenance = ['origin', 'creator', 'licence', 'evidence', 'date', 'obligations']
function candidate(file) {
  return { file, sha256: '', decision: 'unknown', ...Object.fromEntries(provenance.map(k => [k, ''])),
    uses: Object.fromEntries(rights.map(k => [k, false])) }
}

function asset(root, entry) {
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

function plan(root, book, rows) {
  const available = new Map()
  for (const [id, source] of Object.entries(book.sources)) {
    check(!rows.has(id), 'Source shadows a study')
    if (source.decision === 'rejected') continue
    check(source.decision === 'cleared' && rights.every(k => source.uses?.[k] === true) &&
      provenance.every(k => filled(source[k])), 'Incomplete provenance or clearance')
    asset(root, source)
    available.set(id, { id, file: source.file, sha256: source.sha256, obligations: [source.obligations] })
  }
  check(filled(book.identity) && filled(book.model) && filled(book.size), 'Missing identity or settings')
  const result = []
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
    check(order.every(key => rows.has(key) || available.has(key)), id + ' missing cleared source')
    const inputs = order.map(key => available.get(key))
    const request = { id, identity: book.identity, model, size: book.size, ratio,
      prompt: (photo ? "Match image 1's shape. Replace all original marks. " : '') + brief,
      inputs: inputs.map((input, i) => ({ id: order[i], sha256: input?.sha256 })) }
    const row = { ...request, review, draws: takes.length, status: 'blocked' }
    result.push(row)
    if (!inputs.every(Boolean)) continue
    row.files = inputs.map(input => input.file)
    row.key = hash(json(request))
    row.request = request
    const take = takes.findLast(t => t.decision !== 'rejected')
    row.status = 'ready'
    if (!take || take.decision === 'withdrawn') continue
    check(take.decision === 'approved', id + ' unknown decision')
    row.status = 'stale'
    if (json(take.request) !== json(request) || take.key !== row.key) continue
    check(filled(take.reason) && filled(take.pixels), id + ' incomplete review')
    try { asset(root, take) } catch { continue }
    row.status = 'approved'
    row.output = { id, file: take.file, sha256: take.sha256,
      obligations: [...new Set(inputs.flatMap(input => input.obligations))] }
    available.set(id, row.output)
  }
  return result
}

export function run(command, root, ...args) {
  const path = join(root, 'book.json')
  if (command === 'init') {
    const [layout] = args
    const views = initialViews(layout)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const book = { layout, identity: layout ? '' : 'Valor Duelist', model: 'Nano Banana 3', size: '1K',
      requirements: '', dimensions: [], sources: layout ? { Sheet: candidate('sheet.png') }
        : { Mark: candidate('mark.png'), Grain: candidate('grain.png') }, views }
    writeFileSync(path, json(book), { flag: 'wx', mode: 0o600 })
    return
  }
  if (command === 'plan') rmSync(join(root, 'plan.json'), { force: true })
  const book = JSON.parse(readFileSync(path, 'utf8'))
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
  check(filled(requirements) && Array.isArray(dimensions) && dimensions.length &&
    dimensions.every(d => filled(d.name) && Number.isFinite(d.mm) &&
      ['measured', 'inferred', 'designed'].includes(d.basis)), 'Missing requirements or dimensions')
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
    dimensions: dimensions.map(({ name, mm, basis }) => ({ name, mm, basis })),
    studies: studies.map(({ bytes, ...study }) => study) }), { mode: 0o600 })
}

if (import.meta.main) {
  try { run(...process.argv.slice(2)) } catch (error) {
    console.error(error.code || (error instanceof SyntaxError ? 'Invalid workbook JSON' : error.message))
    process.exitCode = 1
  }
}
