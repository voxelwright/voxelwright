#!/usr/bin/env node
// Voxelwright Audio Workbench MCP Server (`voxelwright-audio`, MCP 2025-03-26 JSON-RPC 2.0).
// Gives AI agents (Claude, Codex, Antigravity, Cursor) full control over Voxelwright's
// sounds, ambient/vehicle beds, place music, and FM car radio stations & playlists:
//   - Inspect all cues, prompts, models, generation configs, and audio metrics
//   - Regenerate any sound/bed/music/radio track with same or updated settings (fal.ai / Gemini Lyria 3)
//   - Import local audio files or remote HTTP(S) audio URLs
//   - Stage preview drafts, compare takes, save to the live game pack, or discard
//   - Add/update/delete FM radio stations and add/remove/reorder tracks in stations
//
// Two transports, one handler:
//   1. Mounted at `POST /mcp` on the Audio Workbench HTTP server (`engine/sound/workbench/server.ts`)
//   2. Standalone stdio MCP server (`node engine/sound/workbench/mcp.ts`) configured in `.mcp.json`
//      — automatically proxies to a running Workbench HTTP server (so the browser UI updates live via SSE),
//      or runs directly in-process when the web app isn't open.

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { AudioLibraryService, DEFAULT_RUNTIME_PATH, type AddTrackOptions, type StationPatch, type TakeResult } from './library.ts'
import type { JsonRpcMessage, JsonRpcReply, McpTool, McpToolResult, RunningServer } from '../../studio/mcp.ts'

export const MCP_PROTOCOL_VERSION = '2025-03-26'
export const MCP_SERVER_INFO = { name: 'voxelwright-audio', version: '1.0.0' }

/**
 * What the audio tools and the workbench's requests are sent, by name. Each reads its own few, and the fields that are not
 * optional are the ones some tool requires. Nobody checks a call against its schema: the library refuses an item, a draft,
 * a station or a track it does not know, also one that was left out, and turns the numbers it gets into numbers.
 */
export interface AudioToolArguments extends Omit<AddTrackOptions, 'trackId' | 'url'>, StationPatch {
  id: string
  stationId: string
  trackId: string
  trackIds: string[]
  draftId: string
  url: string
  bpm?: number
  // What a list is narrowed by, with `provider` and `stationId`.
  kind?: string
  category?: string
  query?: string
  hasDraft?: boolean
  includeWaveform?: boolean
  /** Save every draft. */
  all?: boolean
  dataBase64?: string
  force?: boolean
  deleteFiles?: boolean
  deleteFile?: boolean
}

export const AUDIO_MCP_TOOLS: McpTool[] = [
  {
    name: 'audio_status',
    description:
      'Get Audio Workbench status: counts of SFX, beds, place music, radio stations/tracks, unsaved staged drafts, API key presence (booleans only, never keys), tool availability (ffmpeg/ffprobe/yt-dlp), and web app URL if running.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_list',
    description:
      'List sounds, ambient/vehicle beds, place music, and FM radio tracks with their prompts, models, configs, durations, files, and pending draft counts.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['all', 'sfx', 'bed', 'music', 'radio'], description: 'Filter by asset kind (default "all").' },
        category: { type: 'string', description: 'Filter by category (e.g. "Cars", "Material Hits", "Waymo / Robotaxi", "Ambient", "Place Music").' },
        provider: { type: 'string', description: 'Filter by provider/source (e.g. "fal", "gemini", "upload", "url").' },
        stationId: { type: 'string', description: 'Filter radio tracks to a single FM station id.' },
        query: { type: 'string', description: 'Case-insensitive substring search across id, cue, title, category, and prompt.' },
        hasDraft: { type: 'boolean', description: 'If true, only return items with unsaved staged drafts.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'audio_get',
    description:
      'Inspect one audio item in full detail: prompt, generation settings, saved MP3 file paths, duration/peak/RMS metrics, and any staged preview drafts.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Item ID (e.g. "sfx/world_car_horn", "beds/engine", "music/town", "radio/baydrive/baydrive", or bare cue "world_car_horn").' },
        includeWaveform: { type: 'boolean', description: 'Include 80-bar waveform peak envelope (default false for compact output).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_update_config',
    description:
      'Update and save an audio item\'s prompt and/or generation settings (model, provider, durationSec, promptInfluence, variations, loop, lufs, bitrate, crossfadeSec, bpm, title, artist) into engine/sound/catalog.json without calling any generation API.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        artist: { type: 'string' },
        prompt: { type: 'string' },
        provider: { type: 'string', enum: ['fal', 'gemini'] },
        model: { type: 'string' },
        durationSec: { type: 'number', minimum: 0.5, maximum: 300 },
        promptInfluence: { type: ['number', 'null'], minimum: 0, maximum: 1 },
        variations: { type: 'integer', minimum: 1, maximum: 4 },
        loop: { type: 'boolean' },
        lufs: { type: 'number', minimum: -36, maximum: -6 },
        bitrate: { type: 'string' },
        crossfadeSec: { type: 'number', minimum: 0, maximum: 10 },
        bpm: { type: ['number', 'null'], minimum: 30, maximum: 240 },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_regenerate',
    description:
      'Regenerate a sound, bed, place music track, or radio track via fal.ai ElevenLabs SFX v3 or Gemini Lyria 3 using the same or overridden settings. Stages a preview draft by default (save=false) so you can audition before saving, or commits directly when save=true.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Target audio item id (e.g. "sfx/hit_wood", "beds/engine", "music/town", "radio/baydrive/baydrive").' },
        prompt: { type: 'string', description: 'Optional new prompt (omitted = reuse current prompt).' },
        provider: { type: 'string', enum: ['fal', 'gemini'] },
        model: { type: 'string', description: 'Optional model override (e.g. "fal-ai/elevenlabs/sound-effects/v3", "lyria-3-clip-preview", "lyria-3-pro-preview").' },
        durationSec: { type: 'number', minimum: 0.5, maximum: 30 },
        promptInfluence: { type: 'number', minimum: 0, maximum: 1 },
        variations: { type: 'integer', minimum: 1, maximum: 4 },
        variationIndex: { type: 'integer', minimum: 0, maximum: 3, description: 'Regenerate only this single variation slot of an SFX cue.' },
        loop: { type: 'boolean' },
        lufs: { type: 'number', minimum: -36, maximum: -6 },
        bitrate: { type: 'string' },
        crossfadeSec: { type: 'number', minimum: 0, maximum: 10 },
        bpm: { type: 'number', minimum: 30, maximum: 240 },
        save: { type: 'boolean', description: 'If true, immediately save to the live game pack; default false (stage preview draft).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_import_file',
    description:
      'Import a local audio file (.mp3, .wav, .m4a, .ogg, .flac, .webm) or base64-encoded audio bytes to replace a sound/bed/music/radio track. Processes with ffmpeg and stages a preview draft (or saves directly when save=true).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Target audio item id.' },
        filePath: { type: 'string', description: 'Absolute path to a local audio file on disk.' },
        dataBase64: { type: 'string', description: 'Alternative to filePath: base64-encoded audio bytes.' },
        filename: { type: 'string', description: 'Filename hint when passing dataBase64 (e.g. "custom.wav").' },
        variationIndex: { type: 'integer', minimum: 0, maximum: 3, description: 'Optional variation slot for multi-variation SFX.' },
        normalize: { type: 'boolean', description: 'Loudness-normalize & trim silence for SFX (default true).' },
        loop: { type: 'boolean' },
        lufs: { type: 'number', minimum: -36, maximum: -6 },
        crossfadeSec: { type: 'number', minimum: 0, maximum: 10 },
        trimSec: { type: 'number', minimum: 0, maximum: 300 },
        save: { type: 'boolean', description: 'Save immediately to the live game pack (default false: stage draft).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_import_url',
    description:
      'Download an audio file from an HTTP/HTTPS URL (direct audio link, or media page if yt-dlp is installed), process with ffmpeg, and stage as a preview draft (or save directly when save=true).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Target audio item id.' },
        url: { type: 'string', description: 'HTTP or HTTPS URL of the audio file.' },
        variationIndex: { type: 'integer', minimum: 0, maximum: 3 },
        normalize: { type: 'boolean' },
        loop: { type: 'boolean' },
        lufs: { type: 'number', minimum: -36, maximum: -6 },
        crossfadeSec: { type: 'number', minimum: 0, maximum: 10 },
        trimSec: { type: 'number', minimum: 0, maximum: 300 },
        save: { type: 'boolean', description: 'Save immediately to the live game pack (default false: stage draft).' },
      },
      required: ['id', 'url'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_list_drafts',
    description: 'List all currently staged (unsaved) audio preview drafts across sounds, beds, music, and radio tracks.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_save_draft',
    description:
      'Commit a staged preview draft (by draftId, or newest draft for targetId, or all=true) into the live game audio pack (engine/page/sound/ai/, manifest.json, and engine/sound/catalog.json).',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string', description: 'Specific staged draftId to save.' },
        id: { type: 'string', description: 'Alternative to draftId: save the newest staged draft for this audio item id.' },
        all: { type: 'boolean', description: 'If true, save the newest staged draft for every item with pending drafts.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'audio_discard_draft',
    description: 'Discard a staged preview draft without modifying the saved game audio pack.',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string' },
      },
      required: ['draftId'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_radio_list',
    description: 'List all FM car radio stations (built-in and custom) along with their frequencies, accents, subtitles, and ordered track playlists.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'audio_radio_station_add',
    description: 'Create a new FM car radio station that immediately appears in Voxelwright\'s car radio and Audio Workbench.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Display name (e.g. "Mission Lo-Fi FM").' },
        id: { type: 'string', description: 'Optional lowercase slug id (auto-generated from name if omitted).' },
        freq: { type: 'string', description: 'FM dial frequency (e.g. "101.5").' },
        accent: { type: 'string', description: 'Hex accent color (e.g. "#7c6cff").' },
        subtitle: { type: 'string', description: 'Short station vibe / genre subtitle.' },
        bpm: { type: 'number', minimum: 40, maximum: 220, description: 'Default station BPM.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_radio_station_update',
    description: 'Update metadata (name, freq, accent, subtitle, bpm) of an existing FM radio station.',
    inputSchema: {
      type: 'object',
      properties: {
        stationId: { type: 'string' },
        name: { type: 'string' },
        freq: { type: 'string' },
        accent: { type: 'string' },
        subtitle: { type: 'string' },
        bpm: { type: 'number', minimum: 40, maximum: 220 },
      },
      required: ['stationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_radio_station_delete',
    description: 'Delete a custom FM radio station (and optionally its audio files). Built-in stations require force=true.',
    inputSchema: {
      type: 'object',
      properties: {
        stationId: { type: 'string' },
        force: { type: 'boolean', description: 'Required to delete a built-in station (default false).' },
        deleteFiles: { type: 'boolean', description: 'Also delete station MP3 files under radio/<stationId>/ (default false).' },
      },
      required: ['stationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_radio_track_add',
    description:
      'Add a new music track to an FM radio station via AI generation (prompt), local file (filePath or dataBase64), remote HTTP(S) URL (url), or by copying an existing library track (sourceId).',
    inputSchema: {
      type: 'object',
      properties: {
        stationId: { type: 'string', description: 'Target FM radio station id (e.g. "baydrive" or a custom station id).' },
        sourceType: { type: 'string', enum: ['generate', 'upload', 'url', 'existing'], description: 'How to obtain the track (auto-inferred if omitted).' },
        title: { type: 'string', description: 'Track display title.' },
        artist: { type: 'string', description: 'Optional artist/credit line.' },
        trackId: { type: 'string', description: 'Optional lowercase slug id for the track.' },
        prompt: { type: 'string', description: 'AI prompt (for sourceType="generate").' },
        provider: { type: 'string', enum: ['gemini', 'fal'] },
        model: { type: 'string', description: 'AI model (default "lyria-3-pro-preview").' },
        filePath: { type: 'string', description: 'Local audio file path (for sourceType="upload").' },
        dataBase64: { type: 'string', description: 'Base64 audio bytes (alternative to filePath).' },
        filename: { type: 'string' },
        url: { type: 'string', description: 'HTTP(S) audio link (for sourceType="url").' },
        sourceId: { type: 'string', description: 'Existing audio item id to copy (for sourceType="existing", e.g. "music/night").' },
        bpm: { type: 'number', minimum: 30, maximum: 240 },
        lufs: { type: 'number', minimum: -36, maximum: -6 },
        loop: { type: 'boolean', description: 'Apply seamless loop crossfade (default false for multi-track songs).' },
        crossfadeSec: { type: 'number', minimum: 0, maximum: 10 },
        normalize: { type: 'boolean' },
        save: { type: 'boolean', description: 'Save directly to the station playlist (default true; pass false to stage as preview draft first).' },
      },
      required: ['stationId'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_radio_track_remove',
    description: 'Remove a music track from an FM radio station playlist.',
    inputSchema: {
      type: 'object',
      properties: {
        stationId: { type: 'string' },
        trackId: { type: 'string', description: 'Track id within the station (or full itemId "radio/<station>/<track>").' },
        deleteFile: { type: 'boolean', description: 'Delete the MP3 file on disk if no other station references it (default false).' },
      },
      required: ['stationId', 'trackId'],
      additionalProperties: false,
    },
  },
  {
    name: 'audio_radio_track_reorder',
    description: 'Reorder tracks in an FM radio station playlist.',
    inputSchema: {
      type: 'object',
      properties: {
        stationId: { type: 'string' },
        trackIds: { type: 'array', items: { type: 'string' }, description: 'Ordered array of track IDs.' },
      },
      required: ['stationId', 'trackIds'],
      additionalProperties: false,
    },
  },
]

const jsonContent = (obj: unknown): McpToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
  structuredContent: obj,
})

const errorResult = (err: unknown): McpToolResult => ({
  isError: true,
  content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
})

/** Creates a reusable MCP JSON-RPC 2.0 handler backed directly by an AudioLibraryService. */
export function createAudioMcpHandler(library: AudioLibraryService, { getServerUrl = () => null }: { getServerUrl?: () => string | null } = {}) {
  async function callTool(name: string, args = {} as AudioToolArguments): Promise<McpToolResult> {
    try {
      switch (name) {
        case 'audio_status':
          return jsonContent(library.getStatus({ serverUrl: getServerUrl() }))

        case 'audio_list': {
          const items = library.listItems(args).map((i) => ({
            id: i.id,
            cue: i.cue,
            kind: i.kind,
            title: i.title,
            category: i.category,
            provider: i.provider,
            model: i.model,
            source: i.source,
            prompt: i.prompt,
            duration: i.duration,
            durationSec: i.durationSec,
            promptInfluence: i.promptInfluence,
            variations: i.variations,
            loop: i.loop,
            bpm: i.bpm,
            files: i.files,
            exists: i.exists,
            estimatedCostUsd: i.estimatedCostUsd,
            draftCount: i.draftCount,
            ...(i.stationId ? { stationId: i.stationId, stationName: i.stationName, trackId: i.trackId } : {}),
          }))
          return jsonContent({ count: items.length, items })
        }

        case 'audio_get': {
          const item = library.getItem(args.id, { includeWaveform: Boolean(args.includeWaveform) })
          if (!item) return errorResult(`Unknown audio item: ${args.id}`)
          return jsonContent(item)
        }

        case 'audio_update_config': {
          const { id, ...patch } = args
          const item = library.updateConfig(id, patch)
          return jsonContent({ updated: true, item })
        }

        case 'audio_regenerate': {
          const { id, ...opts } = args
          const res = await library.regenerate(id, opts)
          return jsonContent(res)
        }

        case 'audio_import_file': {
          const { id, filePath, dataBase64, filename, ...opts } = args
          let res: TakeResult
          if (dataBase64) {
            const cleanB64 = String(dataBase64).replace(/^data:[^;]+;base64,/, '')
            res = library.importBuffer(id, { bytes: Buffer.from(cleanB64, 'base64'), filename: filename || 'upload.mp3', ...opts })
          } else if (filePath) {
            res = library.importLocalFile(id, filePath, opts)
          } else {
            return errorResult('Provide either filePath or dataBase64')
          }
          return jsonContent(res)
        }

        case 'audio_import_url': {
          const { id, url, ...opts } = args
          const res = await library.importFromUrl(id, url, opts)
          return jsonContent(res)
        }

        case 'audio_list_drafts': {
          const drafts = library.loadDrafts()
          return jsonContent({ count: drafts.length, drafts })
        }

        case 'audio_save_draft': {
          if (args.all) {
            return jsonContent(library.saveAllDrafts())
          }
          let draftId = args.draftId
          if (!draftId && args.id) {
            const norm = library.normalizeItemId(args.id)
            const match = library.loadDrafts().find((d) => d.targetId === norm)
            if (!match) return errorResult(`No staged draft found for ${args.id}`)
            draftId = match.draftId
          }
          if (!draftId) return errorResult('Provide draftId, id, or all=true')
          return jsonContent(library.saveDraft(draftId))
        }

        case 'audio_discard_draft': {
          return jsonContent(library.discardDraft(args.draftId))
        }

        case 'audio_radio_list': {
          const stations = library.listRadioStations()
          return jsonContent({ count: stations.length, stations })
        }

        case 'audio_radio_station_add': {
          const station = library.addRadioStation(args)
          return jsonContent({ created: true, station })
        }

        case 'audio_radio_station_update': {
          const { stationId, ...patch } = args
          const station = library.updateRadioStation(stationId, patch)
          return jsonContent({ updated: true, station })
        }

        case 'audio_radio_station_delete': {
          const { stationId, force, deleteFiles } = args
          return jsonContent(library.deleteRadioStation(stationId, { force: Boolean(force), deleteFiles: Boolean(deleteFiles) }))
        }

        case 'audio_radio_track_add': {
          const { stationId, dataBase64, ...rest } = args
          const opts = { ...rest }
          if (dataBase64) {
            opts.bytes = Buffer.from(String(dataBase64).replace(/^data:[^;]+;base64,/, ''), 'base64')
          }
          const res = await library.addRadioTrack(stationId, opts)
          return jsonContent(res)
        }

        case 'audio_radio_track_remove': {
          const { stationId, trackId, deleteFile } = args
          return jsonContent(library.removeRadioTrack(stationId, trackId, { deleteFile: Boolean(deleteFile) }))
        }

        case 'audio_radio_track_reorder': {
          const station = library.reorderRadioTracks(args.stationId, args.trackIds)
          return jsonContent({ reordered: true, station })
        }

        default:
          return errorResult(`Unknown MCP tool: ${name}`)
      }
    } catch (err) {
      return errorResult(err)
    }
  }

  async function handleJsonRpc(msg: unknown): Promise<JsonRpcReply | null> {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const { id, method, params } = msg as JsonRpcMessage<AudioToolArguments>
    if (id === undefined || method?.startsWith('notifications/')) {
      return null
    }
    try {
      if (method === 'initialize') {
        const protocolVersion =
          typeof params?.protocolVersion === 'string' && params.protocolVersion.length > 0
            ? params.protocolVersion
            : MCP_PROTOCOL_VERSION
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: MCP_SERVER_INFO,
          },
        }
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: AUDIO_MCP_TOOLS } }
      if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } }
      if (method === 'resources/templates/list') return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
      if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } }
      if (method === 'tools/call') {
        // A call that names no tool is answered as one that names an unknown tool.
        const result = await callTool(params?.name as string, params?.arguments ?? {} as AudioToolArguments)
        return { jsonrpc: '2.0', id, result }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }
    }
  }

  return { handleJsonRpc, callTool, listTools: () => AUDIO_MCP_TOOLS }
}

/** Discovers a running Audio Workbench HTTP server so stdio MCP calls sync live with the browser UI. */
export function discoverRunningWorkbench(runtimePath = DEFAULT_RUNTIME_PATH): RunningServer | null {
  if (!existsSync(runtimePath)) return null
  try {
    // The next line checks it.
    const info = JSON.parse(readFileSync(runtimePath, 'utf8')) as RunningServer | null
    if (!info?.url || !info?.secret || !Number.isInteger(info?.pid)) return null
    process.kill(info.pid, 0)
    return info
  } catch {
    return null
  }
}

async function runStdio() {
  const args = process.argv.slice(2)
  const flag = (name: string) => {
    const i = args.indexOf(`--${name}`)
    return i < 0 ? undefined : args[i + 1]
  }
  const explicitUrl = flag('url')
  const explicitSecret = flag('secret')
  const directMode = args.includes('--direct')

  const library = new AudioLibraryService({
    ...(flag('out') ? { outDir: flag('out') } : {}),
    ...(flag('catalog') ? { catalogPath: flag('catalog') } : {}),
    ...(flag('staging') ? { stagingDir: flag('staging') } : {}),
  })
  const localHandler = createAudioMcpHandler(library, {
    getServerUrl: () => discoverRunningWorkbench()?.url ?? null,
  })

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    // Taken for a message here. `handleJsonRpc` refuses another JSON value.
    let msg: JsonRpcMessage<AudioToolArguments> | null
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }

    try {
      // Forward to live Workbench HTTP server when running so open browser UI updates live via SSE.
      const remote = directMode
        ? null
        : explicitUrl && explicitSecret
          ? { url: explicitUrl, secret: explicitSecret }
          : discoverRunningWorkbench()

      if (remote) {
        try {
          const res = await fetch(`${remote.url}/mcp`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-workbench-secret': remote.secret,
            },
            body: JSON.stringify(msg),
            signal: AbortSignal.timeout(180_000),
          })
          if (res.status === 204) return
          if (res.ok) {
            const body = (await res.text()).trim()
            if (body) process.stdout.write(JSON.stringify(JSON.parse(body)) + '\n')
            return
          }
        } catch {
          // Workbench HTTP server went away; fall back transparently to direct in-process handler.
        }
      }

      const reply = await localHandler.handleJsonRpc(msg)
      if (reply !== null) {
        process.stdout.write(JSON.stringify(reply) + '\n')
      }
    } catch (err) {
      if (msg?.id !== undefined) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          }) + '\n',
        )
      }
    }
  })

  rl.on('close', () => process.exit(0))
}

function isDirectMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return process.argv[1] === fileURLToPath(import.meta.url)
  }
}

if (isDirectMain()) {
  void runStdio()
}
