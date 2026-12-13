// Asset Workbench HTTP router extracted from engine/serve.mjs (#1500).
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { foreign, tailnet } from '../guard.mjs'
import { MIME_TYPES, isInsideDir } from '../http-util.mjs'

/**
 * Create the `/workbench/*` dev router (asset serving, bake, mask patching, oracle pack/capture, characters).
 * @param {{
 *   root: string,
 *   workbenchDir: string,
 *   studioOn: boolean,
 *   workbenchOn: boolean,
 *   send: (res: any, code: number, body: any, type?: string) => void,
 *   readJsonBody: (req: any, res: any) => Promise<any>,
 *   isLoopbackReq: (req: any) => boolean,
 * }} opts
 */
export function createWorkbenchHandler({ root, workbenchDir, studioOn, workbenchOn, send, readJsonBody, isLoopbackReq }) {
  /** The last `/workbench/bake` request: `{ running, id, started, ended?, ok?, result?, error? }`. */
  let lastBake = null

  async function runWorkbenchBake(body) {
    const glb = typeof body.glb === 'string' ? resolve(body.glb) : ''
    const id = typeof body.id === 'string' && /^[a-z0-9_-]{1,80}$/i.test(body.id) ? body.id : ''
    if (!id) throw Object.assign(new Error('invalid or missing asset id'), { status: 400 })
    if (!glb || !glb.toLowerCase().endsWith('.glb') || !existsSync(glb)) throw Object.assign(new Error('glb file not found'), { status: 400 })
    const outDir = body.outDir ? resolve(String(body.outDir)) : workbenchDir
    if (!isInsideDir(workbenchDir, outDir, true)) throw Object.assign(new Error('outDir outside workbenchDir'), { status: 403 })
    const sfMasksRoot = join(root, 'sf', 'masks')
    const checkMaskPath = (p, label) => {
      if (!p) return null
      const rp = resolve(String(p))
      if (!isInsideDir(workbenchDir, rp, true) && !isInsideDir(sfMasksRoot, rp, true)) {
        throw Object.assign(new Error(`${label} outside allowed mask roots`), { status: 403 })
      }
      return rp
    }
    const maskDir = checkMaskPath(body.maskDir ?? body.masks, 'maskDir')
    const exportMasksDir = checkMaskPath(body.exportMasksDir ?? body.exportMasks, 'exportMasksDir')
    mkdirSync(outDir, { recursive: true })
    const { bakeGlbToCar, writeBakedCar, writeProvenance } = await import('../sf/bake-mesh.mjs')
    const useProvenance = body.provenance !== false
    // The presets (pose, cabin, paints, handling) by asset id, else by style, are sf/hero-vehicles.mjs's (`bakeDefaults`).
    const { bakeDefaults, heroBakeOptions } = await import('../sf/hero-vehicles.mjs')
    const styleKey = String(body.cabin ?? body.style ?? id).toLowerCase()
    const hero = heroBakeOptions(id)
    const styleDefaults = bakeDefaults(id, styleKey)
    const heroOnly = Boolean(body.heroOnly)
    const baked = bakeGlbToCar({
      ...styleDefaults,
      hero: Boolean(hero),
      heroOnly,
      outDir,
      glbPath: glb,
      id,
      name: typeof body.name === 'string' ? body.name : hero?.name ?? id,
      kind: typeof body.kind === 'string' ? body.kind : 'car',
      ...(typeof body.long === 'number' || typeof body.targetLen === 'number' ? { long: Number(body.long ?? body.targetLen) } : {}),
      ...(typeof body.cabin === 'string' || typeof body.style === 'string' ? { cabin: String(body.cabin ?? body.style) } : {}),
      ...(typeof body.brand === 'string' ? { brand: body.brand } : {}),
      ...(Array.isArray(body.colours) ? { colours: body.colours } : {}),
      ...(body.cacheDir ? { cacheDir: resolve(String(body.cacheDir)) } : {}),
      ...(body.preset && typeof body.preset === 'object' ? body.preset : {}),
      ...(maskDir ? { maskDir } : {}),
      ...(exportMasksDir ? { exportMasksDir } : {}),
      cache: body.cache !== false,
      provenance: useProvenance,
    })
    writeBakedCar(outDir, id, baked.record, {
      heroBytes: baked.heroBytes,
      heroSubMeshes: baked.heroSubMeshes ?? null,
      heroLod1Bytes: baked.heroLod1Bytes ?? null,
      heroSurfaceMaskBytes: baked.heroSurfaceMaskBytes ?? null,
    })
    if (baked.provenance && useProvenance) writeProvenance(join(outDir, id), baked.provenance)
    const hasExistingProv = existsSync(join(outDir, `${id}.prov.json`)) && existsSync(join(outDir, `${id}.prov.bin`))
    const relOut = relative(workbenchDir, outDir)
    const prefix = relOut ? `/workbench/asset/${relOut.split(sep).join('/')}` : '/workbench/asset'
    return {
      ok: true,
      id,
      heroOnly: Boolean(baked.stats.heroOnly),
      assetUrl: `${prefix}/${id}.json`,
      ...((baked.provenance || hasExistingProv) && useProvenance ? { provenanceUrl: `${prefix}/${id}.json` } : {}),
      stats: baked.stats,
      cacheHit: baked.stats.cacheHit,
      stage1Ms: baked.stats.stage1Ms,
      stage2Ms: baked.stats.stage2Ms,
      totalMs: baked.stats.ms,
    }
  }

  async function handleWorkbenchCharactersRoute(req, res, url) {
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
          const finiteParam = (raw, fallback) => {
            if (raw === null || raw === undefined || raw === '') return fallback
            const n = Number(raw)
            return Number.isFinite(n) ? n : fallback
          }
          resObj = await importCharacterGlb({
            glbBytes,
            name: url.searchParams.get('name') ?? undefined,
            targetTris: finiteParam(url.searchParams.get('tris'), 16000),
            heightM: finiteParam(url.searchParams.get('heightM'), 1.76),
            maxTexSize: finiteParam(url.searchParams.get('tex'), 1024),
            faceOffsetDeg: finiteParam(url.searchParams.get('face'), 0),
          })
        } else {
          const body = await readJsonBody(req, res)
          if (!body) return true
          let glbPath = null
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
          const finiteBody = (raw, fallback) => {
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
          })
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

  async function handleWorkbenchRoute(req, res, url) {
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
      const ext = extname(rawRel)
      const mime = ext === '.json' ? MIME_TYPES['.json'] : ext === '.png' ? 'image/png' : ext === '.bin' ? 'application/octet-stream' : ext === '.hms' ? MIME_TYPES['.hms'] : null
      if (!mime) { send(res, 403, 'unsupported asset type'); return true }
      let filePath = null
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

    if (req.method === 'POST' && url.pathname === '/workbench/bake') {
      const body = await readJsonBody(req, res)
      if (!body) return true
      lastBake = { running: true, id: String(body.id ?? ''), started: Date.now() }
      try {
        const result = await runWorkbenchBake(body)
        lastBake = { running: false, id: lastBake.id, started: lastBake.started, ended: Date.now(), ok: true, result }
        send(res, 200, JSON.stringify(result), MIME_TYPES['.json'])
      } catch (e) {
        const status = typeof e?.status === 'number' ? e.status : 500
        const error = e instanceof Error ? e.message : String(e)
        lastBake = { running: false, id: lastBake.id, started: lastBake.started, ended: Date.now(), ok: false, error }
        send(res, status, JSON.stringify({ ok: false, error }), MIME_TYPES['.json'])
      }
      return true
    }

    // How the last bake ended, for a CLI whose connection dropped mid-bake (`bakeThroughDaemon` in sf/workbench.mjs).
    // The bake is synchronous, so this answers only once it has ended.
    if (req.method === 'GET' && url.pathname === '/workbench/bake/last') {
      send(res, 200, JSON.stringify({ ok: true, bake: lastBake }), MIME_TYPES['.json'])
      return true
    }

    // Dev-only source GLB pack (`ORC1`) for the workbench diff-oracle and lit source-mesh view (#939).
    if (req.method === 'GET' && url.pathname === '/workbench/oracle/pack') {
      try {
        const id = url.searchParams.get('id') ?? 'rove'
        if (!/^[a-z0-9_-]{1,80}$/i.test(id)) throw Object.assign(new Error('invalid asset id'), { status: 400 })
        const [{ heroVehicle }, { buildOraclePack }] = await Promise.all([
          import('../sf/hero-vehicles.mjs'),
          import('../sf/oracle-diff.mjs'),
        ])
        const hero = heroVehicle(id)
        if (!hero?.glb || !existsSync(hero.glb)) throw Object.assign(new Error(`source GLB not found for "${id}"`), { status: 404 })
        // `level` picks a reduced game-weight copy (#947) beside the source; absent or `full` is the source itself.
        const level = url.searchParams.get('level') ?? 'full'
        if (level !== 'full') {
          const { SOURCE_LEVELS, sourceLevelPath, buildLevelPack } = await import('../sf/oracle-diff.mjs')
          if (!SOURCE_LEVELS.includes(level)) throw Object.assign(new Error(`unknown level "${level}" (full, ${SOURCE_LEVELS.join(', ')})`), { status: 400 })
          const glbPath = sourceLevelPath(hero.glb, level)
          if (!existsSync(glbPath)) throw Object.assign(new Error(`no ${level} copy for "${id}": expected ${glbPath}`), { status: 404 })
          const pack = await buildLevelPack({ glbPath, sourceGlbPath: hero.glb, outDir: workbenchDir, id, pose: hero.pose, level })
          send(res, 200, JSON.stringify({ ok: true, id, level, packUrl: `/workbench/asset/${pack.file}`, cached: pack.cached }), MIME_TYPES['.json'])
          return true
        }
        const pack = await buildOraclePack({ glbPath: hero.glb, outDir: workbenchDir, id, pose: hero.pose })
        send(res, 200, JSON.stringify({ ok: true, id, level, packUrl: `/workbench/asset/${pack.file}`, cached: pack.cached }), MIME_TYPES['.json'])
      } catch (e) {
        const status = typeof e?.status === 'number' ? e.status : 500
        send(res, status, JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }), MIME_TYPES['.json'])
      }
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
        const rebake = body.rebake && typeof body.rebake === 'object'
          ? await runWorkbenchBake({ ...body.rebake, maskDir: resolvedMaskDir })
          : null
        send(res, 200, JSON.stringify({ ok: true, ...patchRes, ...(rebake ?? {}) }), MIME_TYPES['.json'])
      } catch (e) {
        const status = typeof e?.status === 'number' ? e.status : 400
        send(res, status, JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }), MIME_TYPES['.json'])
      }
      return true
    }

    return false
  }

  return { handleWorkbenchCharactersRoute, handleWorkbenchRoute }
}
