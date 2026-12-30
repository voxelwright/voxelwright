// Studio instrument asset builder & router extracted from engine/serve.mjs (#1500).
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { MIME_TYPES } from '../http-util.mjs'

/** serve.mjs's `send`: answers a request whole, with the server's own headers and then `extra`. */
export type Send = (res: import('node:http').ServerResponse, code: number, body: string | Uint8Array, type?: string, extra?: Record<string, string>) => void

/** What the `/studio/*` handler takes from serve.mjs. */
export interface StudioContext {
  root: string
  send: Send
}

/**
 * Resolve the active SF pilot release directory containing `component`, falling back to `dist-sf`.
 */
export function pilotDirectory(root: string, component: string) {
  const pin: { manifest: string } = JSON.parse(readFileSync(join(root, 'sf', 'pilot', 'current.json'), 'utf8'))
  const release = dirname(pin.manifest)
  const staged = join(homedir(), '.village', 'engine', 'bay', '450-city-paint', 'sf', release)
  return existsSync(join(staged, component)) ? staged : join(root, 'dist-sf', 'sf', release)
}

/**
 * The Podium's cars on the dev server: the pinned release's whole sculpted fleet, linked rather than copied (it is
 * ~600 MB and the folder is in /tmp). A machine without the release shows a few of the small Valet bodies.
 */
export function showroomCars(root: string, cars: string) {
  if (existsSync(cars)) return ['--cars', cars, '--link']
  return ['valor_duelist', 'hoshi_wrt', 'saloon'].flatMap(id => ['--car', join(root, 'page/valet', id + '.json')])
}

// Snapshotting all the waveforms uses synchronous decoders. Keep them off the
// dev server's event loop so leaving Audio never stalls another route.
function buildInstrument(script: string, out: string, args: string[] = []) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args, '--out', out], { stdio: 'inherit' })
    const stop = () => child.kill()
    process.once('exit', stop)
    child.once('error', reject)
    child.once('close', code => {
      process.off('exit', stop)
      if (code === 0) resolve()
      else reject(new Error('Studio build failed'))
    })
  })
}

async function buildStudioUi() {
  const { writeStudioUi } = await import('../../services/deploy/studio.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'vw-studio-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  process.once('exit', cleanup)
  try {
    await writeStudioUi(dir)
    return dir
  } catch (error) {
    process.off('exit', cleanup)
    cleanup()
    throw error
  }
}

/**
 * Create the `/studio/*` dev asset handler.
 */
export function createStudioHandler({ root, send }: StudioContext) {
  let studioUi: Promise<string> | undefined, studioAudio: Promise<void> | undefined, studioPodium: Promise<void> | undefined

  // Keep the dev inspector on the current checkout, even when a previous packaged showroom is still on disk.
  function buildShowroom(dir: string) {
    const args = showroomCars(root, join(pilotDirectory(root, 'cars'), 'cars'))
    return buildInstrument(join(root, 'podium/build.mjs'), join(dir, 'podium'), args)
  }

  async function studioAsset(res: import('node:http').ServerResponse<import('node:http').IncomingMessage> & { req: import('node:http').IncomingMessage; }, url: URL) {
    const path = url.pathname.slice('/studio/'.length)
    const file = path === 'ui-kit' ? 'ui-kit.html' : !path || path.endsWith('/') ? path + 'index.html' : path
    const api = path.startsWith('audio/api/')
    // An extension the table does not have finds nothing.
    const type = (MIME_TYPES as Record<string, string>)[extname(file)]
    if ((!type && !api) || file.includes('..') || !/^[a-zA-Z0-9_./-]+$/.test(file)) return send(res, 404, 'not here')
    let dir: string
    try { dir = await (studioUi ??= buildStudioUi()) } catch (error) {
      studioUi = undefined
      console.warn('Studio asset build failed. Check the deploy dependencies.', (error as Error).message)
      return send(res, 503, 'Studio assets unavailable')
    }
    if (path.startsWith('podium/')) {
      try { await (studioPodium ??= buildShowroom(dir)) }
      catch (error) {
        studioPodium = undefined
        console.warn((error as Error).message)
        return send(res, 503, 'Showroom unavailable')
      }
    }
    if (path.startsWith('audio/')) {
      // Only the public snapshot, with no credentials, draft storage or upstream origin.
      try {
        studioAudio ??= buildInstrument(join(root, '../services/deploy/assemble-audio.mjs'), join(dir, 'audio'))
        await studioAudio
      } catch (error) {
        studioAudio = undefined
        console.warn('Studio audio build failed.', (error as Error).message)
        return send(res, 503, 'Audio unavailable')
      }
      if (api) {
        const { default: worker } = await import('../../services/deploy/audio-worker.mjs')
        const request = new Request('https://voxels.world' + url.pathname + url.search)
        const assets = {
          fetch: async (req: { url: string | URL }) => new URL(req.url).pathname === '/studio/audio/_static/catalog.json'
            ? new Response(await readFile(join(dir, 'audio/_static/catalog.json'))) : new Response(null, { status: 404 }),
        }
        const reply = await worker.fetch(request, { ASSETS: assets })
        return send(res, reply.status, await reply.text(), reply.headers.get('content-type') ?? 'application/json')
      }
    }
    try { send(res, 200, await readFile(join(dir, file)), type) }
    catch { send(res, 404, 'not here') }
  }

  return { studioAsset }
}
