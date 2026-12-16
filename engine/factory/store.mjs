// The Car Factory's data folder (#1028), outside the repository (default ~/.village/engine/factory, or
// VW_FACTORY_DIR): jobs and their files, uploaded pictures, workflow overlays, brands and the garage of cars that
// were added to the game. Every JSON file is written whole and renamed into place, so a crash leaves the old copy.
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { REPO } from './workflow.mjs'
import { brandForCar, brandForCarName } from '../page/brands.ts'

export const DEFAULT_DATA = process.env.VW_FACTORY_DIR ? resolve(process.env.VW_FACTORY_DIR) : join(homedir(), '.village/engine/factory')
export const MAX_UPLOAD = 512 * 1024 * 1024 // a generated mesh with 8K textures is 150–200 MB
export const MAX_PICTURE = 40 * 1024 * 1024

export function writeJsonAtomic(path, value, mode) {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n', mode ? { mode } : undefined)
  renameSync(tmp, path)
}

const readJson = (path, fallback = null) => {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return fallback; throw e }
}

/** What a file's first bytes say it is: png, jpeg, webp or glb; null for anything else. */
export function sniff(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (b.length >= 12 && b.readUInt32LE(0) === 0x46546c67) return 'glb'
  return null
}
export const EXT = { png: '.png', jpeg: '.jpg', webp: '.webp', glb: '.glb' }

export const slug = (s, max = 40) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '')

/** A sortable job id: the time it was made and four random bytes. */
export function newJobId(now = new Date()) {
  const t = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  return `j${t}-${randomBytes(2).toString('hex')}`
}
export const CAR_ID = /^[a-z0-9][a-z0-9_-]{0,62}$/
export const JOB_ID = /^j\d{8}-\d{6}-[0-9a-f]{4}$/
export const UPLOAD_ID = /^u[0-9a-f]{24}\.(png|jpg|webp|glb)$/

export function openStore(dir = DEFAULT_DATA) {
  const root = resolve(dir)
  const d = {
    root,
    jobs: join(root, 'jobs'),
    uploads: join(root, 'uploads'),
    workflows: join(root, 'workflows'),
    garage: join(root, 'garage'),
    wheels: join(root, 'wheels'),
    brands: join(root, 'brands'),
  }
  for (const p of Object.values(d)) mkdirSync(p, { recursive: true })

  const jobDir = (id) => {
    if (!JOB_ID.test(id)) throw Object.assign(new Error(`no job ${id}`), { status: 404 })
    return join(d.jobs, id)
  }

  return {
    dirs: d,
    jobDir,
    readJob(id) {
      const job = readJson(join(jobDir(id), 'job.json'))
      if (!job) throw Object.assign(new Error(`no job ${id}`), { status: 404 })
      return job
    },
    writeJob(job) {
      mkdirSync(jobDir(job.id), { recursive: true })
      job.updated = new Date().toISOString()
      writeJsonAtomic(join(jobDir(job.id), 'job.json'), job)
    },
    listJobIds() {
      return readdirSync(d.jobs).filter((n) => JOB_ID.test(n) && existsSync(join(d.jobs, n, 'job.json'))).sort()
    },

    /** Keeps an uploaded picture or mesh under the hash of its bytes; the same file twice is one upload. */
    saveUpload(bytes) {
      const buf = Buffer.from(bytes)
      if (!buf.length) throw Object.assign(new Error('the upload is empty'), { status: 400 })
      if (buf.length > MAX_UPLOAD) throw Object.assign(new Error(`the upload is over ${MAX_UPLOAD >> 20} MB`), { status: 413 })
      const kind = sniff(buf)
      if (!kind) throw Object.assign(new Error('the upload is not a PNG, JPEG, WebP or GLB file'), { status: 415 })
      if (kind !== 'glb' && buf.length > MAX_PICTURE) throw Object.assign(new Error(`a picture is at most ${MAX_PICTURE >> 20} MB`), { status: 413 })
      const id = `u${createHash('sha256').update(buf).digest('hex').slice(0, 24)}${EXT[kind]}`
      const path = join(d.uploads, id)
      if (!existsSync(path)) { writeFileSync(`${path}.tmp`, buf); renameSync(`${path}.tmp`, path) }
      return { id, kind, bytes: buf.length }
    },
    uploadPath(id) {
      if (!UPLOAD_ID.test(id)) throw Object.assign(new Error(`no upload ${id}`), { status: 404 })
      const p = join(d.uploads, id)
      if (!existsSync(p)) throw Object.assign(new Error(`no upload ${id}`), { status: 404 })
      return p
    },

    readOverlay(id) {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) return null
      return readJson(join(d.workflows, `${id}.json`))
    },
    writeOverlay(doc) { writeJsonAtomic(join(d.workflows, `${doc.id}.json`), doc) },
    listOverlays() {
      return readdirSync(d.workflows).filter((f) => f.endsWith('.json')).map((f) => readJson(join(d.workflows, f))).filter(Boolean)
    },

    /** The car brands: the ones whose badges ship with the engine (engine/sf/badges) and the ones added here. */
    listBrands() {
      const shipped = readdirSync(join(REPO, 'engine/sf/badges')).filter((f) => f.endsWith('.png')).map((f) => {
        const id = f.slice(0, -4)
        return { id, name: brandForCar(id)?.name ?? id, badge: join(REPO, 'engine/sf/badges', f), shipped: true }
      })
      const added = readJson(join(d.brands, 'brands.json'), { brands: [] }).brands
      return [...shipped, ...added.filter((b) => !shipped.some((s) => s.id === b.id))]
    },
    brand(id) { return this.listBrands().find((b) => b.id === id) ?? null },
    /** Adds a brand (or returns the one with that name); `badgeFile` is a picture to keep as its badge. */
    addBrand({ name, badgeFile = null }) {
      const make = String(name ?? '').trim()
      const id = (!/\s/.test(make) && brandForCarName(make)?.id) || slug(name, 32)
      if (!id) throw Object.assign(new Error('a brand needs a name with letters or digits'), { status: 400 })
      const doc = readJson(join(d.brands, 'brands.json'), { brands: [] })
      let b = this.listBrands().find((x) => x.id === id)
      if (!b) { b = { id, name: String(name).trim().slice(0, 60), badge: null, added: new Date().toISOString() }; doc.brands.push(b) }
      else if (b.shipped) return b
      else b = doc.brands.find((x) => x.id === id)
      if (badgeFile && !b.badge) {
        const kind = sniff(readFileSync(badgeFile))
        if (!['png', 'jpeg', 'webp'].includes(kind)) throw Object.assign(new Error('a badge is a PNG, JPEG or WebP picture'), { status: 415 })
        const to = join(d.brands, `${id}${EXT[kind]}`)
        copyFileSync(badgeFile, to)
        b.badge = to
      }
      writeJsonAtomic(join(d.brands, 'brands.json'), doc)
      return b
    },

    garageDir(carId) {
      if (!CAR_ID.test(carId)) throw new Error(`car id ${carId} is not a short lower-case name`)
      return join(d.garage, carId)
    },
    listGarage() {
      return readdirSync(d.garage).map((n) => readJson(join(d.garage, n, 'car-meta.json'))).filter(Boolean)
    },
    size(path) { try { return statSync(path).size } catch { return null } },
  }
}
