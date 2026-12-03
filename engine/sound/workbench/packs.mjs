// Owner-side view of the same merged manifest the game plays. The recipe build and manual assignments
// own separate manifests so rebuilding the packs cannot silently discard a choice made in the studio.
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { clipPath, readRecordingManifest, withRecordings } from '../packs/overlay.mjs'
import { PACK_ROOT } from '../packs/audio.mjs'
import { categorizeCue, humanizeCue } from './library.mjs'

import { recordingRanker } from './suggestions.mjs'

const catalog = JSON.parse(readFileSync(new URL('../packs/catalog.json', import.meta.url)))
const rank = recordingRanker(catalog.entries)
const sources = new Map(catalog.entries.map(e => [e.id, e]))
const renderScript = fileURLToPath(new URL('./pack-render.mjs', import.meta.url))
const exec = promisify(execFile)
const hash = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 16)
const fail = (status, message) => { throw Object.assign(new Error(message), { status }) }

const trigger = {
  delivery_order:'A new delivery order arrives', delivery_chat:'Incoming delivery chat', delivery_tap:'Tapping the delivery phone',
  delivery_scan:'Scanning a grocery item', delivery_seal:'Sealing a lid', delivery_spill:'Spilling a drink',
  delivery_cash:'Receiving a delivery payment', delivery_likes:'Receiving likes', delivery_thud:'Cargo hitting the ground',
  delivery_door:'Ringing the delivery doorbell', stunt_bank:'Banking a stunt combo', stunt_tier:'Raising the stunt multiplier',
  stunt_bust:'Losing a stunt combo', world_bells:'The city clock striking the hour', world_chute:'Opening the parachute',
  world_put:'Putting an object down', world_pickup:'Picking up an object', world_toss:'Tossing a held object',
  world_voice_land:'A grunt after a hard landing', world_voice_hurt:'The player taking damage',
  world_car_shift:'Changing gear', world_scooter_bell:'Ringing the scooter bell', world_body_bump:'A body striking a car',
  combat_ricochet:'A projectile ricocheting', radio_whoosh:'A fast vehicle passing the listener', radio_whoosh_tail:'A fast vehicle receding',
  world_catch: 'Lighting the torch', world_cut: 'Cutting with the saw', world_place: 'Placing a brick',
  world_shot: 'Firing the cannon', world_crack: 'A nearby explosion', world_boom: 'The far report of an explosion',
  delivery_finger: 'The rude gesture during a delivery', delivery_eat: 'Taking a bite of food',
  combat_tennis_pop: 'Ball striking the racket strings', combat_tennis_frame: 'Off-centre ball striking the racket frame',
  combat_tennis_bounce: 'Ball bouncing on the court', combat_tennis_net: 'Ball striking the net',
  world_step: 'Walking on hard paving', world_step_soft: 'Walking on dirt', world_step_loose: 'Walking on gravel',
  world_land: 'Landing on hard ground', world_land_soft: 'Landing on soft ground',
  waymo_avas: 'Robotaxi pedestrian warning at low speed', tire: 'Tires slipping on the road',
  turbo: 'Turbo whine under boost', ev_hum: 'Electric vehicle running', under: 'Underwater ambience',
  amb_city: 'City streets by day', amb_night: 'City streets after dark', amb_water: 'Near falling water',
  amb_crickets: 'Night insects in green spaces', amb_park: 'Park ambience by day', amb_indoor: 'Inside a shop or restaurant',
  amb_traffic: 'Near traffic', amb_crowd: 'Near a crowd',
}
function usage(cue) {
  if (trigger[cue]) return trigger[cue]
  const surface = cue.match(/^(hit|break|world_step|world_land)_(.+)$/)
  if (surface) return ({hit:'Striking', break:'Breaking', world_step:'Walking on', world_land:'Landing on'})[surface[1]] + ' ' + surface[2]
  return humanizeCue(cue)
}

function category(kind, cue) {
  if (kind === 'beds') {
    if (/^(engine|road|tire|turbo|ev_|waymo_|scooter_)/.test(cue)) return 'Vehicle loops'
    return cue.startsWith('amb_') ? 'Places and crowds' : 'Nature and weather'
  }
  if (cue.startsWith('world_step')) return 'Footsteps'
  if (/^world_(land|jump|chute|voice_)/.test(cue)) return 'Jumping and landing'
  if (/^world_(splash|swim)/.test(cue)) return 'Swimming and water'
  if (/^world_(pass_|car_|ev_|waymo_|scooter_|body_bump)/.test(cue)) return 'Vehicles and traffic'
  if (/^world_(npc_|bells|thunder|firework)/.test(cue)) return 'People and environment'
  if (/^world_(steam_|electric_|cable_|stress_)/.test(cue)) return 'Environmental hazards'
  if (cue.startsWith('ui_')) return 'Interface'
  if (cue.startsWith('delivery_')) return 'Deliveries'
  if (cue.startsWith('stunt_')) return 'Stunts'
  if (/^world_(cleave_|rewind|teleport)/.test(cue)) return 'Spells and travel'
  if (cue.startsWith('world_')) return 'Tools and interactions'
  return categorizeCue('sfx', cue)
}

export class PackAssignments {
  constructor({ outDir, overlayDir, packRoot = PACK_ROOT }) {
    Object.assign(this, { outDir, overlayDir, packRoot })
  }

  source(id) {
    const e = sources.get(id)
    if (!e) fail(404, 'Recording is not in the catalog.')
    const path = join(this.packRoot, e.pack, id.slice(e.pack.length + 1))
    if (!existsSync(path)) fail(404, 'This recording is cataloged but its WAV is not installed on this host.')
    return { e, path }
  }

  state() {
    const base = readRecordingManifest(this.outDir, 'manifest.json')
    const built = readRecordingManifest(this.overlayDir, 'manifest.json')
    const edits = readRecordingManifest(this.overlayDir, 'assignments.json')
    return { game: withRecordings(withRecordings(base, built), edits), edits }
  }

  cues(bundledOnly = false) {
    const { game, edits } = bundledOnly
      ? { game: readRecordingManifest(this.outDir, 'manifest.json'), edits: {sfx:{}, beds:{}} }
      : this.state()
    return ['sfx', 'beds'].flatMap(kind => Object.entries(game[kind]).map(([cue, entry]) => ({
      id: kind + '/' + cue, title: usage(cue), category: category(kind, cue),
      source: entry.source, from: entry.from || [], files: entry.files || [entry.file], duration: entry.duration,
      cut: entry.cut ?? null, edited: Object.hasOwn(edits[kind], cue), revision: hash(JSON.stringify(entry)),
    })))
  }

  suggestions(id) {
    const cue = this.cues().find(c => c.id === id)
    if (!cue) fail(404, 'Unknown game cue.')
    return rank(id, cue.title)
  }

  target(id, revision) {
    const [kind, cue] = String(id).split('/')
    if (!['sfx','beds'].includes(kind) || !/^[a-z0-9_]+$/.test(cue) || id !== kind + '/' + cue) fail(400, 'Invalid cue.')
    const { game, edits } = this.state()
    if (!Object.hasOwn(game[kind], cue)) fail(404, 'Unknown game cue.')
    if (revision !== hash(JSON.stringify(game[kind][cue]))) fail(409, 'This assignment changed. Refresh the workbench before saving.')
    return { kind, cue, edits }
  }

  // Only content-addressed clips in the private overlay can be streamed here.
  clip(file) {
    if (!clipPath.test(file)) fail(404, 'Unknown recording.')
    return join(this.overlayDir, file)
  }

  async edit({ id, revision, source, start, duration }, action) {
    const { kind, cue } = this.target(id, revision)
    mkdirSync(this.overlayDir, { recursive: true })
    const stage = mkdtempSync(join(this.overlayDir, 'edit-'))
    try {
      let entry
      if (action !== 'restore') {
        const { e, path } = this.source(source)
        if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration <= 0 ||
            duration > 30 || start + duration > e.dur + 0.0005) fail(400, 'Choose up to 30 seconds within the recording.')
        const dst = join(stage, 'cut.mp3')
        let renderedSeconds
        try {
          const { stdout } = await exec(process.execPath, [renderScript, path, dst, kind, cue, String(start), String(duration)], { timeout: 45000 })
          renderedSeconds = Number(stdout.trim())
          if (!(renderedSeconds > 0)) throw new Error('Empty render')
        } catch (err) {
          fail(422, err.stderr?.includes('This cut is silent') ? 'This cut is silent. Choose a different start or length.' : 'Could not render this cut. Check the source WAV and ffmpeg installation.')
        }
        const bytes = readFileSync(dst)
        if (action === 'preview') return bytes
        const file = 'recorded/' + kind + '/' + cue + '-' + hash(bytes) + '.mp3'
        entry = {
          ...(kind === 'beds' ? { file, loop: true } : { files: [file] }),
          duration: renderedSeconds,
          source: e.pack,
          from: [source],
          cut: { start, duration },
        }
      }
      // Re-read after the async render. Other cues' edits survive, and a stale edit of this cue conflicts.
      const { edits } = this.target(id, revision)
      if (entry) {
        const output = this.clip(entry.file || entry.files[0])
        mkdirSync(dirname(output), { recursive: true })
        renameSync(join(stage, 'cut.mp3'), output)
        edits[kind][cue] = entry
      } else {
        delete edits[kind][cue]
      }
      const tmp = join(stage, 'assignments.json')
      writeFileSync(tmp, JSON.stringify(edits, null, 2) + '\n')
      renameSync(tmp, join(this.overlayDir, 'assignments.json'))
      return this.cues().find(c => c.id === id)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }
}

export const packEntries = catalog.entries
