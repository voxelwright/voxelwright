// Asset Workbench HTTP router extracted from engine/serve.mjs (#1500).
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { foreign, tailnet } from '../guard.mjs'
import { MIME_TYPES, isInsideDir } from '../http-util.mjs'
import type { Send } from './studio.ts'

/** What the `/workbench/*` router takes from serve.mjs. */
export interface WorkbenchContext {
  root: string
  workbenchDir: string
  studioOn: boolean
  workbenchOn: boolean
  send: Send
  /** A JSON object body, or null when the request is already answered. */
  readJsonBody: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<Record<string, unknown> | null>
  isLoopbackReq: (req: import('node:http').IncomingMessage) => boolean
}

/**
 * Create the `/workbench/*` dev router (asset serving, bake, mask patching, oracle pack/capture, characters).
 */
export function createWorkbenchHandler({ root, workbenchDir, studioOn, workbenchOn, send, readJsonBody, isLoopbackReq }: WorkbenchContext) {
  const RETIRED_GEN2_MSG = 'Gen 2 HMS1 workbench baking/oracle packing is retired (#1601); use the Blender sculpt workflow (engine/factory/sculpt/) and HSK1 packs.'

  async function handleWorkbenchCharactersRoute(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse<import('node:http').IncomingMessage> & { req: import('node:http').IncomingMessage; }, url: URL) {
    if (url.pathname !== '/workbench/characters' && url.pathname !== '/workbench/characters/import') return false
    if (!isLoopbackReq(req)) { send(res, 403, 'loopback only'); return true }
    const {
      JUST_ADD_Z_EXPORTS_DIR,
      importCharacterGlb,
      listJustAddZExports,
      listPackedCharacters,
    } = await import('../sf/character-pack.mjs')
    if (req.method === 'GET' && url.pathname === '/workbench/characters') {
      const characters = listPackedCharacters().map(({ path: _p, ...pub }) => pub)
      const justAddZExports = listJustAddZExports().map(({ path: _p, ...pub }) => pub)
      send(res, 200, JSON.stringify({ ok: true, characters, justAddZExports, exportsDir: JUST_ADD_Z_EXPORTS_DIR }), MIME_TYPES['.json'])
      return true
    }
    if (req.method === 'POST' && url.pathname === '/workbench/characters/import') {
      try {
        const ct = String(req.headers['content-type'] ?? '').toLowerCase()
        let resObj
        if (ct.includes('application/octet-stream') || ct.includes('model/gltf-binary')) {
          const chunks = []
          let total = 0
          const MAX_GLB_UPLOAD = 320 << 20
          for await (const ch of req) {
            total += ch.length
            if (total > MAX_GLB_UPLOAD) { send(res, 413, JSON.stringify({ ok: false, error: 'GLB exceeds 320 MB limit' }), MIME_TYPES['.json']); return true }
            chunks.push(ch)
          }
          const glbBytes = Buffer.concat(chunks)
          const finiteParam = (raw: string | null, fallback: number) => {
            if (raw === null || raw === undefined || raw === '') return fallback
            const n = Number(raw)
            return Number.isFinite(n) ? n : fallback
          }
          // character-pack.mjs is JavaScript, so every name it takes without a default reads as required.
          resObj = await importCharacterGlb({
            glbBytes,
            name: url.searchParams.get('name') ?? undefined,
            targetTris: finiteParam(url.searchParams.get('tris'), 16000),
            heightM: finiteParam(url.searchParams.get('heightM'), 1.76),
            maxTexSize: finiteParam(url.searchParams.get('tex'), 1024),
            faceOffsetDeg: finiteParam(url.searchParams.get('face'), 0),
          } as Parameters<typeof importCharacterGlb>[0])
        } else {
          const body = await readJsonBody(req, res)
          if (!body) return true
          let glbPath: string | null = null
          if (typeof body.file === 'string' && body.file.trim()) {
            const fn = body.file.trim()
            if (fn.includes('/') || fn.includes('\\') || fn.includes('..') || !fn.toLowerCase().endsWith('.glb')) {
              send(res, 400, JSON.stringify({ ok: false, error: 'file must be a .glb filename in Just Add Z exports' }), MIME_TYPES['.json'])
              return true
            }
            const cand = resolve(JUST_ADD_Z_EXPORTS_DIR, fn)
            if (!isInsideDir(JUST_ADD_Z_EXPORTS_DIR, cand) || !existsSync(cand)) {
              send(res, 404, JSON.stringify({ ok: false, error: `export not found: ${fn}` }), MIME_TYPES['.json'])
              return true
            }
            glbPath = cand
          } else {
            const exports = listJustAddZExports()
            if (!exports.length) {
              send(res, 404, JSON.stringify({ ok: false, error: `no .glb exports in ${JUST_ADD_Z_EXPORTS_DIR}` }), MIME_TYPES['.json'])
              return true
            }
            glbPath = exports[0].path
          }
          const finiteBody = (raw: unknown, fallback: number) => {
            if (raw === null || raw === undefined || raw === '') return fallback
            const n = Number(raw)
            return Number.isFinite(n) ? n : fallback
          }
          resObj = await importCharacterGlb({
            glbPath,
            name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined,
            targetTris: finiteBody(body.tris, 16000),
            heightM: finiteBody(body.heightM, 1.76),
            maxTexSize: finiteBody(body.tex, 1024),
            faceOffsetDeg: finiteBody(body.face, 0),
            keepRootMotion: body.keepRootMotion === true,
          } as Parameters<typeof importCharacterGlb>[0])
        }
        const { outPath: _p, ...character } = resObj
        send(res, 200, JSON.stringify({ ok: true, character }), MIME_TYPES['.json'])
      } catch (e) {
        send(res, 500, JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }), MIME_TYPES['.json'])
      }
      return true
    }
    send(res, 405, 'GET or POST')
    return true
  }

  async function handleWorkbenchRoute(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse<import('node:http').IncomingMessage> & { req: import('node:http').IncomingMessage; }, url: URL) {
    if (!(studioOn || workbenchOn) || !url.pathname.startsWith('/workbench/')) return false
    // Baked assets are read-only and may be viewed from the owner's tailnet (`tailscale serve`, which proxies from
    // loopback with the ts.net name as Host); bake, mask and every other workbench route stays loopback only.
    const remoteLoop = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress ?? '')
    const tailnetRead = req.method === 'GET' && url.pathname.startsWith('/workbench/asset/') && remoteLoop && !foreign(req)
      && tailnet(String(req.headers.host ?? '').replace(/:\d+$/, ''))
    if (!isLoopbackReq(req) && !tailnetRead) { send(res, 403, 'loopback only'); return true }

    if (req.method === 'GET' && url.pathname.startsWith('/workbench/asset/')) {
      let rawRel = ''
      try { rawRel = decodeURIComponent(url.pathname.slice('/workbench/asset/'.length)) } catch { send(res, 400, 'bad path'); return true }
      if (!rawRel || rawRel.includes('..') || rawRel.startsWith('/') || rawRel.startsWith('\\')) { send(res, 403, 'forbidden path'); return true }
      const ext = extname(rawRel).toLowerCase()
      const mime = ext === '.json' ? MIME_TYPES['.json']
        : ext === '.png' ? 'image/png'
        : ext === '.bin' ? 'application/octet-stream'
        : ext === '.hms' ? MIME_TYPES['.hms']
        : ext === '.glb' ? MIME_TYPES['.glb']
        : null
      if (!mime) { send(res, 403, 'unsupported asset type'); return true }
      let filePath: string | null = null
      if (rawRel.startsWith('sf/')) {
        const sub = rawRel.slice(3)
        for (const base of [join(root, 'sf', 'cars'), join(root, 'dist-sf', 'cars')]) {
          const cand = resolve(base, sub)
          if (isInsideDir(base, cand) && existsSync(cand)) { filePath = cand; break }
        }
      } else {
        const cand = resolve(workbenchDir, rawRel)
        if (!isInsideDir(workbenchDir, cand)) { send(res, 403, 'forbidden path'); return true }
        if (existsSync(cand)) filePath = cand
      }
      if (!filePath) { send(res, 404, 'asset not found'); return true }
      try { send(res, 200, await readFile(filePath), mime) } catch { send(res, 404, 'asset unreadable') }
      return true
    }

    // Diff oracle (#696): the dev-only page module posts its raw capture planes in parts (a single large body overflows
    // the headless browser's protocol pipe), appended in order under <workbenchDir>/oracle/ and renamed on the last.
    if (req.method === 'POST' && url.pathname === '/workbench/oracle/capture') {
      const name = url.searchParams.get('name') ?? ''
      const offset = Number(url.searchParams.get('offset') ?? '0'), last = url.searchParams.get('last') === '1'
      if (!/^[\w.-]{1,96}$/.test(name) || name.startsWith('.') || !Number.isSafeInteger(offset) || offset < 0) { send(res, 400, 'bad capture part'); return true }
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 64 << 20) { send(res, 413, 'too much'); return true }
        parts.push(chunk)
      }
      const dir = join(workbenchDir, 'oracle'), file = join(dir, `${name}.bin`), part = `${file}.part`
      await mkdir(dir, { recursive: true })
      const have = offset === 0 ? 0 : existsSync(part) ? statSync(part).size : -1
      if (have !== offset) { send(res, 409, `capture part at ${offset}, have ${have}`); return true }
      if (offset === 0) await writeFile(part, Buffer.concat(parts))
      else await appendFile(part, Buffer.concat(parts))
      if (last) renameSync(part, file)
      send(res, 200, JSON.stringify({ ok: true, path: last ? file : null, bytes: offset + size }), MIME_TYPES['.json'])
      return true
    }

    if ((req.method === 'POST' && url.pathname === '/workbench/bake') ||
        (req.method === 'GET' && url.pathname === '/workbench/bake/last') ||
        (req.method === 'GET' && url.pathname === '/workbench/oracle/pack')) {
      send(res, 410, JSON.stringify({ ok: false, error: RETIRED_GEN2_MSG }), MIME_TYPES['.json'])
      return true
    }

    if (req.method === 'POST' && url.pathname === '/workbench/mask') {
      const body = await readJsonBody(req, res)
      if (!body) return true
      try {
        const rawMaskDir = typeof body.maskDir === 'string' ? body.maskDir : ''
        if (!rawMaskDir || rawMaskDir.includes('..')) throw Object.assign(new Error('invalid maskDir'), { status: 403 })
        const resolvedMaskDir = resolve(rawMaskDir)
        const sfMasksRoot = join(root, 'sf', 'masks')
        if (!isInsideDir(workbenchDir, resolvedMaskDir, true) && !isInsideDir(sfMasksRoot, resolvedMaskDir, true)) {
          throw Object.assign(new Error('maskDir outside allowed roots'), { status: 403 })
        }
        if (body.rebake && typeof body.rebake === 'object') {
          send(res, 410, JSON.stringify({ ok: false, error: RETIRED_GEN2_MSG }), MIME_TYPES['.json'])
          return true
        }
        const { patchSemanticMask } = await import('../sf/asset-masks.mjs')
        const patchRes = patchSemanticMask(resolvedMaskDir, {
          view: String(body.view ?? ''),
          op: String(body.op ?? ''),
          cls: body.cls,
          rect: body.rect,
          circle: body.circle,
          polygon: body.polygon ?? body.points,
          seed: body.seed ?? body.start,
          radius: body.radius,
          ...(body.viewDims ? { viewDims: body.viewDims } : {}),
        })
        send(res, 200, JSON.stringify({ ok: true, ...patchRes as object }), MIME_TYPES['.json'])
      } catch (e) {
        const status = typeof (e as { status?: number })?.status === 'number' ? (e as { status: number }).status : 400
        send(res, status, JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }), MIME_TYPES['.json'])
      }
      return true
    }

    return false
  }

  return { handleWorkbenchCharactersRoute, handleWorkbenchRoute }
}
