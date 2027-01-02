#!/usr/bin/env node
// Voxelwright Game-Use MCP Server (`voxelwright-game`, MCP 2025-03-26 JSON-RPC 2.0) (#98).
// Gives any AI agent inside T3 Code (Claude, Codex, Antigravity, OpenCode, Cursor) direct native
// perception and control over Voxelwright — identically across live user tabs (with SessionControl
// human takeover) and headless Playwright+WebGPU Chrome sessions.
//
// Two transports, one handler:
//   1. Mounted directly on Studio Bridge at `POST /mcp` (Streamable HTTP, loopback only)
//   2. Standalone stdio MCP process (`node engine/studio/mcp.ts [--bridge http://127.0.0.1:5764]`)
//      configured in `.mcp.json` — proxies to a running Studio Bridge or boots an embedded GameSessionHub
//      on demand so headless QA works even when no user game tab is open!
import { Console } from 'node:console'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { callMotion, motionTools } from './motion.ts'
import { callPerf, perfTools } from './perf.ts'
import { shaderTools, type shaderRequests } from './shader.ts'
import type { createStudioBridge } from './bridge.ts'
import { askedTimeoutMs, MAX_SPAWN_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS, MIN_TOOL_TIMEOUT_MS } from './game-hub.ts'
import type { CaptureDiff, CommandResult, GameParams, GameSessionHub, SpawnOptions } from './game-hub.ts'

/** One tool as `tools/list` offers it. The agent's program reads the schema; a server here does not check a call against it. */
export interface McpTool {
  name: string
  description: string
  inputSchema: {
    type: string
    /** By argument name, each with a JSON schema of its own. */
    properties?: Record<string, unknown>
    required?: readonly string[]
    additionalProperties?: boolean
    [keyword: string]: unknown
  }
}

/**
 * A JSON-RPC message as an agent sends it. `handleJsonRpc` checks that it is an object; its fields are taken for this.
 * `Arguments` is what the server's tools read.
 */
export interface JsonRpcMessage<Arguments> {
  /** Left out of a notification, which gets no reply. A reply carries it back as it came. */
  id?: unknown
  method?: string
  params?: {
    protocolVersion?: unknown
    name?: string
    arguments?: Arguments
    /** With `notifications/cancelled`: the id of the request to stop, and why. */
    requestId?: unknown
    reason?: unknown
    _meta?: Record<string, unknown>
  }
}

export type JsonRpcReply = { jsonrpc: '2.0'; id: unknown } & ({ result: unknown } | { error: { code: number; message: string } })

export type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

/** What a tool call is answered with. A call that failed says so in `isError`, with the reason as its text. */
export interface McpToolResult {
  isError?: boolean
  content: McpContent[]
  structuredContent?: unknown
}

/** What a server that runs writes to a file in the home folder, so that a stdio server finds it. */
export interface RunningServer {
  pid: number
  url: string
  secret: string
}

/** The arguments of the game's tools, as the agent sent them. The hub, or the page behind it, checks the values. */
export interface GameToolArguments extends GameParams, SpawnOptions {
  sessionId?: string
}

export interface McpHandlerOptions {
  /** Who owns the sessions this handler spawns. */
  agentId?: string
  /** The shader requests of the page's editor. Without them the shader tools are not offered. */
  shaders?: Pick<ReturnType<typeof shaderRequests>, 'call'>
}

/** How a tool reaches the page: the command, and whether it needs control of the game. */
interface GameRoute {
  op: string
  access: 'observe' | 'act'
}

/** A command's answer on its way to the agent. A picture or a clip comes as base64 and leaves as a file or an image block. */
interface CapturePayload extends CommandResult {
  imageBase64?: unknown
  imageMimeType?: string
  videoBase64?: unknown
  screenshotPath?: string
  videoPath?: string
}

const localTools = [...motionTools, ...perfTools]
const MCP_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

export const MCP_PROTOCOL_VERSION = '2025-03-26'
export const MCP_SERVER_INFO = { name: 'voxelwright-game', version: '1.0.0' }
export const BRIDGE_STATE_PATH = join(homedir(), '.village', 'engine', 'studio', 'bridge-runtime.json')

/**
 * Where a stdio server says in `params._meta` which one it is. Every agent counts its requests from the same number, so on
 * a bridge that several share, an id alone would let one agent's cancel stop another's call.
 */
const CLIENT_META = 'voxelwright/client'
/** How many cancels that came before their request are remembered. Only a request a moment behind needs one. */
const MAX_EARLY_CANCELS = 64

const bufferFrameSchema = {
  type: 'object',
  properties: {
    width: { type: 'integer', minimum: 1 },
    height: { type: 'integer', minimum: 1 },
    samples: { type: 'array', items: { type: 'number' }, description: 'Nine values per pixel: linear RGB, surfaceAux RGBA, velocity XY.' },
    vis0: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['visSurfTag', 'packed'] },
        values: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 0xffffffff } },
      },
      required: ['kind', 'values'],
      additionalProperties: false,
    },
  },
  required: ['width', 'height', 'samples'],
  additionalProperties: false,
}

const bufferCaptureSchema = {
  ...bufferFrameSchema,
  description: 'The capture field returned by bufferCapture.',
  properties: { ...bufferFrameSchema.properties, previous: bufferFrameSchema },
}

const bufferLimitSchema = {
  type: 'object',
  properties: { rmse: { type: 'number', minimum: 0 }, p99: { type: 'number', minimum: 0 } },
  additionalProperties: false,
}

const timeoutSchema = (fallback: string) => ({
  type: 'integer', minimum: MIN_TOOL_TIMEOUT_MS, maximum: MAX_TOOL_TIMEOUT_MS,
  description: `How long to wait for the game's answer (default ${fallback}). Raise it on a loaded machine or after a teleport or graphics change.`,
})

/** How long the hub waits for the page to answer a tool. What is no positive number counts as not given. */
export function resolveToolTimeoutMs(name: string, params: Record<string, unknown>): number {
  const asked = askedTimeoutMs(params.timeoutMs)
  if (asked === null) {
    if (name === 'game_act' && params.action === 'explore') return 95_000 // the page's own 90 s, and time to say so
    return name === 'game_snapshot' || name === 'game_frame' ? 60_000 : 25_000
  }
  if (name === 'game_snapshot' || name === 'game_frame' || name === 'game_eval') return asked
  // The page keeps this limit itself (`waitFor`, `act`), so its own answer must get here first.
  return Math.max(25_000, asked + 5_000)
}

/**
 * A session as the MCP tools answer with it: its extension tools by name alone. Their full schemas, which `tools/list`
 * already gives, came to about 19 KB a session, and agents' programs cut an answer off at about 20 KB (#3004).
 */
export function compactSessionSummary<Session extends object>(session: Session): Omit<Session, 'extensionTools'> & { extensionTools?: unknown } {
  const { extensionTools } = session as { extensionTools?: unknown }
  if (!Array.isArray(extensionTools)) return { ...session }
  const names = (extensionTools as unknown[]).map((tool) => (tool && typeof tool === 'object' ? Object.hasOwn(tool, 'name') && (tool as { name?: unknown }).name : tool))
  return { ...session, extensionTools: [...new Set(names.filter((name) => typeof name === 'string' && name.trim().length > 0))] }
}

/** What a compact snapshot keeps of an anomaly. `detail` and `where`, about 900 B together, are the flight recorder's to give. */
const ANOMALY_FIELDS = ['id', 'kind', 'severity', 't', 'at', 'behindLoader', 'summary'] as const
const ANOMALY_FIELD_SET: ReadonlySet<string> = new Set(ANOMALY_FIELDS)
const COMPACT_ANOMALIES = 5
const COMPACT_VEHICLES = 6
const COMPACT_RECENT_ERRORS = 3
const ANOMALIES_NOTE = 'Only the newest anomalies, without raw fields (detail, where and the like); call game_flight_recorder or game_snapshot({ verbose: true }) for full records.'

/** An address on this machine, whose origin every entry would repeat; the group is what differs. */
const LOOPBACK_URL = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/.*)$/
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Diagnostics with their counts whole, and of each recent list the newest entries (the hub appends, so the last ones). */
function compactDiagnostics(diagnostics: unknown): unknown {
  if (!isRecord(diagnostics) || !isRecord(diagnostics.recent)) return diagnostics
  const recent = { ...diagnostics.recent }
  let compacted = false
  for (const key of ['consoleErrors', 'pageErrors', 'httpErrors']) {
    const list = recent[key]
    if (!Array.isArray(list)) continue
    if (list.length > COMPACT_RECENT_ERRORS) compacted = true
    recent[key] = (list as unknown[]).slice(-COMPACT_RECENT_ERRORS).map((entry) => {
      const path = isRecord(entry) && typeof entry.url === 'string' ? LOOPBACK_URL.exec(entry.url)?.[1] : undefined
      if (path === undefined) return entry
      compacted = true
      return { ...(entry as Record<string, unknown>), url: path }
    })
  }
  return compacted ? { ...diagnostics, recent, diagnosticsCompacted: true } : diagnostics
}

/**
 * A snapshot as `game_snapshot` answers with it: where its picture is comes first, so that an answer cut short still says it.
 * Unless `verbose`, only the newest anomalies (the page lists them oldest first) stay, with their short fields, and the
 * nearest vehicles (the page sorts them by distance), and the newest recent errors.
 */
export function compactSnapshotPayload(payload: Record<string, unknown>, { verbose }: { verbose?: unknown } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of ['screenshotPath', 'imageKind', 'imageSize']) if (payload[key] !== undefined) out[key] = payload[key]
  Object.assign(out, payload)
  if (verbose === true) return out
  const { anomalies, nearbyVehicles, diagnostics } = payload
  if (Array.isArray(anomalies)) {
    let omitted = anomalies.length > COMPACT_ANOMALIES
    if (omitted) out.anomaliesTotal = anomalies.length
    out.anomalies = (anomalies as unknown[]).slice(-COMPACT_ANOMALIES).map((anomaly) => {
      if (!anomaly || typeof anomaly !== 'object' || Array.isArray(anomaly)) return anomaly
      const full = anomaly as Record<string, unknown>
      if (Object.keys(full).some((key) => !ANOMALY_FIELD_SET.has(key) && full[key] !== undefined)) omitted = true
      return Object.fromEntries(ANOMALY_FIELDS.filter((key) => full[key] !== undefined).map((key) => [key, full[key]]))
    })
    if (omitted) Object.assign(out, { anomaliesCompacted: true, anomaliesNote: ANOMALIES_NOTE })
  }
  if (Array.isArray(nearbyVehicles) && nearbyVehicles.length > COMPACT_VEHICLES) {
    out.nearbyVehicles = nearbyVehicles.slice(0, COMPACT_VEHICLES)
    out.nearbyVehiclesTotal = nearbyVehicles.length
  }
  if (diagnostics !== undefined) out.diagnostics = compactDiagnostics(diagnostics)
  return out
}

/** Above this many characters an answer goes out without indentation, a third of a busy snapshot. */
const PRETTY_MAX = 6_000

/** An answer as text: indented while it is small, and on one line once the whitespace could push it past the ~10 KB at which agents' programs move it to a file (#3004). */
export function formatMcpText(value: unknown): string {
  const pretty = JSON.stringify(value, null, 2)
  return pretty.length > PRETTY_MAX ? JSON.stringify(value) : pretty
}

export const CORE_GAME_TOOLS: McpTool[] = [
  ...localTools,
  {
    name: 'game_session_list',
    description: 'List all connected Voxelwright game sessions (live user browser tabs and headless Chrome instances), showing owner/control lease, URL, realm, viewport, and the names of its dynamic extension tools (extensionTools; their schemas are in tools/list).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'game_session_spawn',
    description: 'Launch an isolated headless WebGPU Chrome session of Voxelwright (arbitrated via engine/test/kit.mjs GPU turns) owned exclusively by this agent. An idle session pauses rendering and releases its GPU turn after 90 s (VW_STUDIO_TURN_IDLE_MS), resuming automatically on the next tool call and reporting the pause/wait in sessionResumed. realm "city" (default) opens the page server\'s /city; realm "sf" serves an assembled SF release build (distDir, else engine/dist-sf, else the main checkout\'s) at /sf/index.html and boots Studio into it (SF opens in its first view: call game_act action "explore" to enter). device sizes the page as a desktop or an iPhone with its safe area. Optionally point at a git worktree, camera pose, time, and weather. When every GPU turn is busy it fails after turnWaitMs and names who holds them; cancelling the request (notifications/cancelled) stops the spawn and leaves no browser or turn behind. extensionTools in the answer lists tool names; their schemas are in tools/list.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Optional explicit game page or server URL (e.g. http://127.0.0.1:5760/city?fly=0); its path and query are kept unless path is given. With realm "sf", an SF page served by serve.ts --release.' },
        worktreePath: { type: 'string', description: 'Optional absolute git worktree path to serve and test (its serve.ts, or with realm "sf" its engine/dist-sf and Studio modules).' },
        path: { type: 'string', description: 'Page path (may include a query); default "/city", or "/sf/index.html" for realm "sf".' },
        realm: { type: 'string', description: '"city" (default), "workbench" (bare Asset Workbench stage without traffic/HUD), "sf" (an SF release build), or a server realm id passed as ?realm=<id>.' },
        distDir: { type: 'string', description: 'With realm "sf": the assembled release folder to serve (holds sf/index.html), e.g. engine/dist-sf or a sf/build.ts --fast --out folder.' },
        overlay: { type: 'boolean', description: 'With realm "sf": serve static SF tiles overlaid with live TypeScript-stripped page modules and core.wasm from worktreePath. Default: true in a worktree without an SF build of its own (engine/dist-sf missing, or linked to another checkout\'s), unless distDir is given.' },
        device: { type: 'string', enum: ['desktop', 'iphone-portrait', 'iphone-landscape'], description: 'Screen preset: desktop 1280x720 @1x; iphone-portrait 390x844 @3x touch with 59/34 px top/bottom safe area; iphone-landscape 844x390 @3x touch with 59 px side and 21 px bottom safe area. Default desktop.' },
        at: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Starting position [x, y, z] in metres.' },
        look: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Starting camera [yaw, pitch] in degrees.' },
        hour: { type: 'number', description: 'Optional time of day (0-24).' },
        weather: { type: 'string', enum: ['clear', 'overcast', 'fog', 'rain'] },
        viewport: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Viewport [width, height] in CSS px, overriding the device preset size.' },
        waitSettled: { type: 'boolean', description: 'Wait for initial world sectors to settle (default true).' },
        mirror: { type: 'boolean', description: 'Install the WebGPU-to-2D frame mirror before page load so game_record_start captures real video frames on headless NVIDIA Vulkan (default false; adds per-frame readback overhead, so leave false for perf/timing sessions).' },
        timeoutMs: { type: 'integer', minimum: MIN_TOOL_TIMEOUT_MS, maximum: MAX_SPAWN_TIMEOUT_MS, description: 'How long the GPU turn and the page may take together (default 45000; 180000 for realm "sf"); the page gets at least half of it, so after a long wait for the turn a timeoutMs below 180000 may be exceeded by up to half. With turnWaitMs given, it is for the page alone.' },
        turnWaitMs: { type: 'integer', minimum: MIN_TOOL_TIMEOUT_MS, maximum: MAX_SPAWN_TIMEOUT_MS, description: 'How long to wait for a free GPU turn before failing fast with current holders (default min(90000, timeoutMs)).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_session_close',
    description: 'Close an agent-owned headless game session and release its browser and GPU turn.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'game_status',
    description: 'Read compact live status of a game session (control owner, camera pose, movement mode, speed, active tool and tool list, realm, settling state, FPS, GPU/CPU ms, anomaly and GPU fault counts, and for headless sessions recent console errors, page errors and failed HTTP requests). Safe while human is playing.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'game_snapshot',
    description: 'Capture a semantic 3D snapshot of the game (like preview_snapshot, native to Voxelwright): camera pose, player/vehicle state, nearby entities/vehicles/things/signs with stable ref handles, HUD state, active recorder anomalies, GPU/console/HTTP diagnostics, and optional screenshot PNG (save=true or includeImage=true). For a full-size 1280x720 SF scene pass save=true, leave includeImage false (the default) and open the returned screenshotPath with Read: the PNG is 1-2 MB of base64, which overflows inline tool-output limits and takes the whole answer with it. On headless sessions the PNG is the full composite viewport (HTML HUD over the WebGPU canvas, as a person sees it); canvasOnly=true or a live tab gives the bare canvas (imageKind says which). To stay small the answer has only the 5 newest anomalies without their raw detail, the 6 nearest vehicles and the 3 newest entries of each diagnostics.recent list (local URLs as paths), unless verbose=true; totals are kept, and above 6 KB the JSON comes without indentation. Safe while human is playing.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        includeImage: { type: 'boolean', description: 'Include the PNG inline as a base64 image block (default false). For small captures only: for a full-size SF scene keep it false, pass save=true and Read screenshotPath.' },
        save: { type: 'boolean', description: 'Write the PNG to disk and return screenshotPath (default false). With includeImage false the answer stays small; open screenshotPath with Read.' },
        canvasOnly: { type: 'boolean', description: 'Capture only the WebGPU canvas, without the HTML HUD (default false).' },
        radiusM: { type: 'number', description: 'Entity search radius in metres (default 80).' },
        verbose: { type: 'boolean', description: 'Return all anomalies with their full raw detail/where, all nearbyVehicles and all diagnostics.recent entries with full URLs (default false). Can overflow inline tool-output limits.' },
        timeoutMs: timeoutSchema('60000'),
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_frame',
    description: 'Render and capture a game frame PNG: normal canvas, raymarch step heatmap (mode="heat"), building/surface segmentation (mode="farIds"), or false-color fine-piece debug views (`beauty`, `role`, `material`, `atlas`, `normal`, `deform`). The PNG comes inline unless includeImage=false. For a full-size 1280x720 SF scene pass save=true with includeImage=false and open the returned screenshotPath with Read: the PNG is 1-2 MB of base64, which overflows inline tool-output limits.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        mode: { type: 'string', enum: ['color', 'heat', 'farIds', 'beauty', 'role', 'material', 'atlas', 'normal', 'deform'], description: 'Capture mode (default "color").' },
        includeImage: { type: 'boolean', description: 'Include the PNG inline as a base64 image block (default true). For a full-size SF scene pass false with save=true and Read screenshotPath.' },
        save: { type: 'boolean', description: 'Write the PNG to disk and return screenshotPath (default false). Pass includeImage=false with it to keep the answer small; open screenshotPath with Read.' },
        timeoutMs: timeoutSchema('60000'),
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_pick',
    description: '3D ray-pick into the voxel world at normalized screen coordinates (u, v in 0..1; default center crosshair 0.5, 0.5). Returns exact voxel cell [x,y,z], distance, material kind, color, geo (tile, street, latLon), building id, nearest vehicle/entity, and `assetPick` (fine-voxel cell, smooth normal, detail atlas texel, and bake provenance) when picking a workbench asset.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        u: { type: 'number', minimum: 0, maximum: 1, description: 'Horizontal screen fraction (0=left, 1=right, default 0.5).' },
        v: { type: 'number', minimum: 0, maximum: 1, description: 'Vertical screen fraction (0=top, 1=bottom, default 0.5).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_camera',
    description: 'Move or aim the camera/player in the game: teleport to at=[x,y,z] (metres), set look=[yaw,pitch] (degrees), lookAt=[x,y,z], set fov, or switch mode (flying/foot). Requires agent control (not human-controlled).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        at: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
        look: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        lookAt: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
        fov: { type: 'number' },
        mode: { type: 'string', enum: ['flying', 'foot'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_act',
    description: 'Send native player/vehicle input to the game: press key, hold/release key for durationMs, turn camera lookDelta=[rightRad,upRad], pickTool (index or case-insensitive name, e.g. "Torch"; unknown names fail with the tool list), use tool, summonCar, castSpell, click a HUD selector, tap (a point or HUD selector; real touch on phone devices), touchDrag (from at to to over durationMs), explore (enter the realm from the SF first view; back=true returns), openPhone (optional appId) / closePhone, or say. Requires agent control.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        action: { type: 'string', enum: ['press', 'hold', 'release', 'lookDelta', 'pickTool', 'use', 'summonCar', 'castSpell', 'clickHud', 'tap', 'touchDrag', 'explore', 'openPhone', 'closePhone', 'say'] },
        code: { type: 'string', description: 'KeyboardEvent.code (e.g. KeyW, Space, KeyE, KeyG, Digit1).' },
        durationMs: { type: 'number', description: 'Hold duration in ms for press/hold, or drag duration for touchDrag (default 300).' },
        delta: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: '[right, up] radians for lookDelta.' },
        tool: { type: ['number', 'string'], description: 'Tool index (number, 0-based) or tool name (string, case-insensitive) for pickTool.' },
        spell: { type: 'string', description: 'Spell name for castSpell.' },
        selector: { type: 'string', description: 'CSS selector for clickHud, or the element whose centre a tap lands on.' },
        at: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Tap point or drag start as [u, v] screen fractions (0..1; default centre).' },
        to: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Drag end as [u, v] screen fractions (0..1).' },
        px: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Tap point or drag start in CSS px [x, y] (instead of at).' },
        toPx: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Drag end in CSS px [x, y] (instead of to).' },
        steps: { type: 'integer', minimum: 2, maximum: 120, description: 'Moves in a touchDrag (default one per 16 ms).' },
        appId: { type: 'string', description: 'Phone app to open with openPhone.' },
        back: { type: 'boolean', description: 'With explore: return from the realm to the first view.' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 180000, description: 'With explore: how long to wait for the arrival (default 90000).' },
        text: { type: 'string', description: 'Text for say.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'game_world',
    description: 'Mutate world environment or voxels: set hour, weather, rain, fog, graphics preset, resolution scale, blast/place/cut/ignite/set cells, or reset world. Requires agent control.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        hour: { type: ['number', 'null'] },
        weather: { type: 'string', enum: ['clear', 'overcast', 'fog', 'rain'] },
        rain: { type: 'number', minimum: 0, maximum: 1 },
        fog: { type: 'number', minimum: 0, maximum: 1 },
        graphics: { type: 'string', enum: ['low', 'medium', 'high'] },
        scale: { type: 'number', minimum: 0.25, maximum: 2 },
        op: { type: 'string', enum: ['blast', 'strike', 'ignite', 'place', 'cut', 'set', 'reset'] },
        at: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Voxel cell [x,y,z] for edit ops.' },
        radius: { type: 'number' },
        kind: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_debug',
    description: 'Control engine debug flags and core hot-reload: pause/resume rendering, step N frames (restoring prior pause state), toggle shadows/mirrors/heat/flags, or hot-swap core.wasm via recoreUrl (reports coreReverted and moverRecored). For plugin reload or full worktree verification, use game_worktree_verify. Use action for render buffer QA.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        action: { type: 'string', enum: ['bufferCapture', 'bufferDiff'], description: 'Capture render buffers from a session if available, or compare two captures without a session. Use these actions separately from debug controls.' },
        baseline: bufferCaptureSchema,
        candidate: bufferCaptureSchema,
        baselinePath: { type: 'string', description: 'Path to a baseline bufferCapture JSON file on disk (alternative to inline baseline).' },
        candidatePath: { type: 'string', description: 'Path to a candidate bufferCapture JSON file on disk (alternative to inline candidate).' },
        mode: { type: 'string', enum: ['comparison', 'adjacent'], description: 'For bufferDiff, compare synchronized captures across runs (default), or consecutive frames within one run.' },
        limits: {
          type: 'object',
          properties: { geometry: bufferLimitSchema, lighting: bufferLimitSchema, 'temporal-flicker': bufferLimitSchema },
          additionalProperties: false,
          description: 'Optional bufferDiff thresholds by signal.',
        },
        paused: { type: 'boolean' },
        stepFrames: { type: 'integer', minimum: 1, maximum: 120 },
        shadows: { type: 'boolean' },
        mirrors: { type: 'boolean' },
        heat: { type: 'boolean' },
        flags: { type: 'integer' },
        recoreUrl: { type: 'string', description: 'URL of newly built core.wasm to hot-swap in place.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_perf',
    description: 'Read live CPU/GPU/frame timings (including totalGpuMs and per-pass gpuPassMs breakdown across marchVis, marchShade, gtao, froxelFog, volClouds, water, heroMesh, glow, taa, groundTrails, windField, brickSurface, optics, overlays), world sector cache/pool pressure, and optionally run paced() or passes() GPU timestamp benchmarks.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        benchmark: { type: 'boolean', description: 'Run engine.paced() / engine.passes() GPU measurement (pauses rendering briefly).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_flight_recorder',
    description: 'Read the built-in black-box flight recorder (engine.recorder): last 30s of 5 Hz keyframes (default maxKeyframes=150), discrete events, replay edits, all 28 passive anomaly detectors, and session summary.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        maxKeyframes: { type: 'integer', minimum: 1, maximum: 200 },
        includeEvents: { type: 'boolean' },
        includeAnomalies: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_wait_for',
    description: 'Wait until game conditions match: settled=true (world sectors wanted===0 && stale===0 && ready>0 && !engine.settling), mode, minFps, or a dotted engine expression/comparison (e.g. "engine.pose.x > 10").',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        settled: { type: 'boolean' },
        mode: { type: 'string', enum: ['flying', 'foot', 'riding'] },
        minFps: { type: 'number' },
        expression: { type: 'string', description: 'CSP-safe dotted engine path or comparison (e.g. "engine.explore", "engine.frameMs < 33"); arbitrary JS requires game_eval on a headless session.' },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_record_start',
    description: 'Start recording a WebM video clip of the WebGPU canvas synchronized with flight-recorder telemetry. A headless session on NVIDIA Vulkan must have been spawned with game_session_spawn({ ..., mirror: true }), or the WebM is solid black (leave mirror false for perf/timing runs); source in the answer says whether the "mirror" or the bare "canvas" is recorded.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        fps: { type: 'integer', minimum: 5, maximum: 60 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_record_stop',
    description: 'Stop canvas recording, save the WebM clip to disk, and return its absolute videoPath and synchronized telemetry summary.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'game_assert',
    description: 'Verify structured game invariants in one call: zero GPU faults, zero critical anomalies, frameMs under budget, settled sectors, structural smoothness & shader warmup budgets (noSyncPipelines, maxInFlightPostBoot, maxLayoutReadsPerSec, maxStorageWritesPerSec, maxMoverStepMs, maxMoverStepsPeak, maxWindowStalls, maxWindowWorstGapMs), every visible gameplay HUD control clear of the character body and inside the viewport and safe area (hudClearOfBody, naming each overlapping element), and on headless sessions zero page errors, console errors or failed requests.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        noGpuFaults: { type: 'boolean' },
        noCriticalAnomalies: { type: 'boolean' },
        maxFrameMs: { type: 'number' },
        hudClearOfBody: { type: 'boolean', description: 'Fail where a visible HUD control (tool pills, prompts, buttons, bars, notices, touch sticks) meets the body or leaves the viewport/safe area. A fault is measured again after settleMs; one gone by then is reported in hud.transient, not failed.' },
        settleMs: { type: 'integer', minimum: 0, maximum: 5000, description: 'With hudClearOfBody: how long to let the HUD settle before a fault counts (default 600).' },
        settled: { type: 'boolean' },
        noPageErrors: { type: 'boolean', description: 'Headless only: fail on any uncaught page error so far.' },
        noConsoleErrors: { type: 'boolean', description: 'Headless only: fail on any console.error so far.' },
        noHttpErrors: { type: 'boolean', description: 'Headless only: fail on any HTTP >= 400 response or failed request so far.' },
        resetPaceWindow: { type: 'boolean', description: 'Reset the always-on structural pace window counters.' },
        noSyncPipelines: { type: 'boolean', description: 'Fail if any synchronous GPU pipeline compile occurred after shader warm-up ready.' },
        maxInFlightPostBoot: { type: 'integer', minimum: 0, description: 'Fail if peak post-boot in-flight GPU/worker queue depth exceeded this value.' },
        maxLayoutReadsPerSec: { type: 'number', minimum: 0, description: 'Fail if DOM layout reads per second in the structural window exceeded this rate. Layout reads are only counted once hooks are installed (?pace=1 or engine.pace.hook()); without them this budget fails, and the assert installs the hooks so the next one measures (result field structuralHooks).' },
        maxStorageWritesPerSec: { type: 'number', minimum: 0, description: 'Fail if storage writes per second in the structural window exceeded this rate. Counted only once hooks are installed, as for maxLayoutReadsPerSec.' },
        maxMoverStepMs: { type: 'number', minimum: 0, description: 'Fail if peak mover worker physics step duration (ms) exceeded this budget.' },
        maxMoverStepsPeak: { type: 'integer', minimum: 0, description: 'Fail if peak 120 Hz mover substeps in a single tick exceeded this count.' },
        maxWindowStalls: { type: 'integer', minimum: 0, description: 'Fail if frame stalls in the structural window exceeded this count.' },
        maxWindowWorstGapMs: { type: 'number', minimum: 0, description: 'Fail if worst frame gap (ms) in the structural window exceeded this budget.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'game_eval',
    description: 'Evaluate a bounded JavaScript expression in the game page with `engine` in scope (returns JSON-serializable value up to 64 KB). Requires agent control; refused when human drives.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        expression: { type: 'string' },
        awaitPromise: { type: 'boolean' },
        timeoutMs: timeoutSchema('25000 in a live tab, none in a headless session'),
      },
      required: ['expression'],
      additionalProperties: false,
    },
  },
  {
    name: 'game_worktree_verify',
    description: 'Prepare live verification of a git worktree: hot-swaps core.wasm in place if only core/ changed, reloads plugins if only plugins/ changed, or boots a worktree preview server and returns its URL.',
    inputSchema: {
      type: 'object',
      properties: {
        worktreePath: { type: 'string' },
        sessionId: { type: 'string' },
        forceServer: { type: 'boolean' },
      },
      required: ['worktreePath'],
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

/** Creates a reusable MCP JSON-RPC 2.0 handler backed directly by a GameSessionHub. Only the Motion Lab and Perf Lab tools (`localTools`) work without one. */
export function createMcpHandler(hub: GameSessionHub, { agentId = 'mcp', shaders }: McpHandlerOptions = {}) {
  async function listTools(): Promise<McpTool[]> {
    const dynamicTools = hub.listExtensionTools().map((t) => {
      const base = t.schema && typeof t.schema === 'object' ? t.schema : { type: 'object', properties: {} }
      const props = base.properties && typeof base.properties === 'object' ? base.properties : {}
      return {
        name: t.name,
        description: t.description || `Studio extension tool (${t.extensionId})`,
        inputSchema: {
          ...base,
          type: 'object',
          properties: {
            sessionId: { type: 'string', description: 'Optional target game sessionId (defaults to the latest session advertising this tool).' },
            ...props,
          },
        },
      }
    })
    return [...CORE_GAME_TOOLS, ...(shaders ? shaderTools : []), ...dynamicTools]
  }

  /** The requests being handled, by `requestKey`. */
  const inFlight = new Map<string, AbortController>()
  /** The requests cancelled before they came. A stdio server posts each message on a connection of its own, and a cancel can overtake its request. */
  const cancelledEarly = new Set<string>()
  /** The number 1 and the text "1" are two ids, and so is one id from two agents. */
  const requestKey = (id: unknown, client: unknown) => `${typeof client === 'string' ? client : ''}/${typeof id}:${String(id)}`

  /** Closes the session of a spawn that was cancelled just as it finished: nobody will be told its id. */
  const closeUnanswered = async (spawned: unknown) => {
    if (!spawned || typeof spawned !== 'object' || !('sessionId' in spawned) || typeof spawned.sessionId !== 'string') return
    await hub.closeSession(spawned.sessionId, { agentId }).catch(() => {})
  }

  /** `signal` stops a spawn. Other tools are short, and run to their end. */
  async function callTool(name: string, args: GameToolArguments = {}, { signal }: { signal?: AbortSignal } = {}): Promise<McpToolResult> {
    try {
      if (motionTools.some(t => t.name === name)) return jsonContent(await callMotion(name, args))
      if (perfTools.some(t => t.name === name)) return jsonContent(await callPerf(name, args))
      if (shaders && shaderTools.some(t => t.name === name)) {
        return jsonContent(await shaders.call(name, args, agentId))
      }
      if (name === 'game_session_list') {
        return jsonContent({ sessions: hub.listSessions().map(compactSessionSummary) })
      }
      if (name === 'game_session_spawn') {
        const res = await hub.spawnHeadless({ ...args, agentId, signal })
        if (signal?.aborted) {
          await closeUnanswered(res)
          throw signal.reason
        }
        return jsonContent(compactSessionSummary(res))
      }
      if (name === 'game_session_close') {
        // Without an id the hub finds no session, and answers that.
        const res = await hub.closeSession(args.sessionId!, { agentId })
        return jsonContent(res)
      }
      if (name === 'game_worktree_verify') {
        // The tool's schema requires the path. Without one `resolve` throws in the hub, and that is the answer.
        const res = await hub.verifyWorktree(args as GameToolArguments & { worktreePath: string })
        return jsonContent(res)
      }
      if (name === 'game_debug' && args?.action !== undefined) {
        switch (args.action) {
          case 'bufferCapture':
            return jsonContent(await hub.bufferCapture(args.sessionId))
          case 'bufferDiff': {
            const { baseline, candidate, baselinePath, candidatePath, mode, limits } = args as CaptureDiff
            if ((!baseline && !baselinePath) || (!candidate && !candidatePath)) {
              return errorResult('bufferDiff requires baseline and candidate captures (inline or via baselinePath/candidatePath).')
            }
            return jsonContent(hub.diffBufferCaptures({ baseline, candidate, baselinePath, candidatePath, mode, limits }))
          }
          default:
            return errorResult(`Unknown game_debug action: ${args.action}`)
        }
      }

      // Dynamic StudioExtension tool dispatch (prefer explicit sessionId, never pin to first session #391)
      const dyn = typeof hub.findExtensionTool === 'function'
        ? hub.findExtensionTool(name, args?.sessionId)
        : hub.listExtensionTools().find((t) => t.name === name)
      if (dyn) {
        const { sessionId: reqSessionId, ...toolArgs } = args ?? {}
        const res = await hub.invoke({
          sessionId: reqSessionId ?? dyn.sessionId,
          op: 'extensionTool',
          params: { name, args: toolArgs },
          access: dyn.access === 'act' ? 'act' : 'observe',
          agentId,
        })
        return jsonContent(typeof res === 'object' && res !== null ? res : { value: res })
      }

      const route = ({
        game_status: { op: 'status', access: 'observe' },
        game_snapshot: { op: 'snapshot', access: 'observe' },
        game_frame: { op: 'frame', access: 'observe' },
        game_pick: { op: 'pick', access: 'observe' },
        game_camera: { op: 'camera', access: 'act' },
        game_act: { op: 'act', access: 'act' },
        game_world: { op: 'world', access: 'act' },
        game_debug: { op: 'debug', access: 'act' },
        game_perf: { op: 'perf', access: 'observe' },
        game_flight_recorder: { op: 'flightRecorder', access: 'observe' },
        game_wait_for: { op: 'waitFor', access: 'observe' },
        game_record_start: { op: 'recordStart', access: 'act' },
        game_record_stop: { op: 'recordStop', access: 'act' },
        game_assert: { op: 'assert', access: 'observe' },
        game_eval: { op: 'eval', access: 'act' },
      } as Record<string, GameRoute | undefined>)[name]

      if (!route) return errorResult(`Unknown MCP tool: ${name}`)

      const { sessionId, ...params } = args ?? {}
      const verbose = params.verbose === true
      if (name === 'game_snapshot') delete params.verbose // this server's own: the page does not know it
      const raw = await hub.invoke({
        sessionId,
        op: route.op,
        params,
        access: route.access,
        agentId,
        timeoutMs: resolveToolTimeoutMs(name, params),
      })

      // Handle image/video binary persistence & multimodal image blocks cleanly.
      const content: McpContent[] = []
      const payload: CapturePayload = raw && typeof raw === 'object' ? { ...raw } : { value: raw }

      if ((name === 'game_snapshot' || name === 'game_frame') && typeof payload.imageBase64 === 'string') {
        const mimeType = payload.imageMimeType || 'image/png'
        const ext = mimeType.includes('webp') ? '.webp' : '.png'
        if (params.save) {
          payload.screenshotPath = await hub.saveCapture(name.replace('game_', ''), payload.imageBase64, ext)
        }
        const b64 = payload.imageBase64.replace(/^data:[^;]+;base64,/, '')
        delete payload.imageBase64
        delete payload.imageMimeType
        const wantImage = name === 'game_frame' ? params.includeImage !== false : Boolean(params.includeImage)
        if (wantImage) {
          content.push({ type: 'image', data: b64, mimeType })
        }
      }

      if (name === 'game_record_stop' && typeof payload.videoBase64 === 'string') {
        payload.videoPath = await hub.saveCapture('recording', payload.videoBase64, '.webm')
        delete payload.videoBase64
      }

      const answer = name === 'game_snapshot' ? compactSnapshotPayload(payload, { verbose }) : payload
      content.unshift({ type: 'text', text: formatMcpText(answer) })
      return { content, structuredContent: answer }
    } catch (err) {
      return errorResult(err)
    }
  }

  async function handleJsonRpc(msg: unknown): Promise<JsonRpcReply | null> {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const { id, method, params } = msg as JsonRpcMessage<GameToolArguments>
    const client = params?._meta?.[CLIENT_META]
    if (method === 'notifications/cancelled' && params?.requestId !== undefined && params.requestId !== null) {
      const key = requestKey(params.requestId, client)
      const request = inFlight.get(key)
      if (request) {
        request.abort(new Error(params.reason ? `Cancelled: ${params.reason}` : 'Request cancelled by client'))
        inFlight.delete(key)
      } else if (typeof client === 'string') { // an id without its agent may be another's, or used again
        cancelledEarly.add(key)
        for (const oldest of cancelledEarly) {
          if (cancelledEarly.size <= MAX_EARLY_CANCELS) break
          cancelledEarly.delete(oldest)
        }
      }
      return null
    }
    if (id === undefined || method?.startsWith('notifications/')) {
      return null
    }
    const key = requestKey(id, client), request = new AbortController()
    if (cancelledEarly.delete(key)) return null
    inFlight.set(key, request)
    try {
      const reply = await answer(id, method, params, request.signal)
      if (!request.signal.aborted) return reply
      // A cancelled request gets no reply. Its cancel may have come after the last look `callTool` took.
      if (params?.name === 'game_session_spawn' && 'result' in reply && reply.result && typeof reply.result === 'object' && 'structuredContent' in reply.result) {
        await closeUnanswered(reply.result.structuredContent)
      }
      return null
    } finally {
      if (inFlight.get(key) === request) inFlight.delete(key)
    }
  }

  async function answer(id: unknown, method: string | undefined, params: JsonRpcMessage<GameToolArguments>['params'], signal: AbortSignal): Promise<JsonRpcReply> {
    try {
      if (method === 'initialize') {
        const protocolVersion = typeof params?.protocolVersion === 'string' && params.protocolVersion.length > 0
          ? params.protocolVersion
          : MCP_PROTOCOL_VERSION
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: MCP_SERVER_INFO,
          },
        }
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} }
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: await listTools() } }
      }
      if (method === 'resources/list') {
        return { jsonrpc: '2.0', id, result: { resources: [] } }
      }
      if (method === 'resources/templates/list') {
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
      }
      if (method === 'prompts/list') {
        return { jsonrpc: '2.0', id, result: { prompts: [] } }
      }
      if (method === 'tools/call') {
        // A call that names no tool is answered as one that names an unknown tool.
        const res = await callTool(params?.name as string, params?.arguments ?? {}, { signal })
        return { jsonrpc: '2.0', id, result: res }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }
    }
  }

  return { handleJsonRpc, listTools, callTool }
}

/** Reads running Studio Bridge info from ~/.village/engine/studio/bridge-runtime.json if alive. */
function discoverRunningBridge(): RunningServer | null {
  if (!existsSync(BRIDGE_STATE_PATH)) return null
  try {
    // The next line checks it.
    const info = JSON.parse(readFileSync(BRIDGE_STATE_PATH, 'utf8')) as RunningServer | null
    if (!info?.url || !info?.secret || !Number.isInteger(info?.pid)) return null
    process.kill(info.pid, 0)
    return info
  } catch {
    return null
  }
}

/** The console methods that print to stdout, and `time`, whose labels `timeLog` and `timeEnd` look up on the same console. */
const STDOUT_CONSOLE_METHODS = [
  'log', 'info', 'debug', 'dir', 'dirxml', 'table', 'trace', 'time', 'timeEnd', 'timeLog', 'count', 'countReset', 'group', 'groupCollapsed', 'groupEnd',
] as const

/** How long a server that ends waits for its agent to read the replies it was sent. */
const FLUSH_MS = 10_000

/** Writes one JSON-RPC message, a line of its own, to the stdout that `guardStdioJsonRpc` keeps for them. */
export interface RpcWriter {
  (payload: unknown): void
  /**
   * Waits until all that was written has left this process, which `process.exit` does not. False if stdout has failed or
   * closed, or if some of it did not leave in `ms`, which stderr is told.
   */
  flush(ms?: number): Promise<boolean>
  /** Settles when stdout fails or closes, as it does when the agent is gone. What is written after that is dropped: nobody can get it. */
  readonly closed: Promise<void>
}

/**
 * Keeps stdout for JSON-RPC alone: one plain line there, such as kit.mjs saying that it waits for the GPU, ends the
 * agent's connection (#3004). Whatever else this process prints goes to stderr from here on. Returns the one way left to
 * write to stdout, a message a line. Call it once, and only in a process that is a stdio server: it changes the streams it is given.
 */
export function guardStdioJsonRpc(
  stdout: NodeJS.WritableStream = process.stdout,
  stderr: NodeJS.WritableStream = process.stderr,
  consoleObj: Console = console,
): RpcWriter {
  const write = stdout.write.bind(stdout)
  const { promise: closed, resolve: close } = Promise.withResolvers<void>()
  const waiting = new Set<() => void>()
  let unwritten = 0, broken = false
  const settle = () => { if (broken || !unwritten) for (const done of waiting) done() }
  const fail = (error: NodeJS.ErrnoException) => {
    if (broken) return
    broken = true
    close()
    settle()
    // An agent that has gone is how most servers end. Anything else is worth a line.
    if (error.code !== 'EPIPE') stderr.write(`JSON-RPC on stdout failed: ${error.message}\n`)
  }
  // Unheard, an error of either stream would end the process before it has cleaned up. One of stderr has nowhere to be told.
  stdout.on('error', fail)
  // A stream destroyed without an error does not answer the write it was in the middle of.
  stdout.once('close', () => fail(new Error('it was closed')))
  if (stderr !== stdout) stderr.on('error', () => {})
  const writeRpc: RpcWriter = Object.assign((payload: unknown) => {
    if (broken) return
    const line = JSON.stringify(payload) + '\n'
    let answered = false
    const written = (error?: Error | null) => {
      if (!answered) unwritten--
      answered = true
      if (error) fail(error)
      else settle()
    }
    unwritten++
    // A stream may throw instead of answering, or after it.
    try { write(line, written) } catch (error) { written(error instanceof Error ? error : new Error(String(error))) }
  }, {
    closed,
    async flush(ms = FLUSH_MS) {
      if (unwritten && !broken) {
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(timer); waiting.delete(done); resolve() }
          // Not unref'd: were this all that is left to wait for, the process would end here, before its server has cleaned up.
          const timer = setTimeout(() => {
            stderr.write(`JSON-RPC replies lost: nobody read them in ${ms} ms\n`)
            done()
          }, ms)
          waiting.add(done)
        })
      }
      return !broken && !unwritten
    },
  })
  // One stream for both leaves nowhere to send the rest.
  if (stdout === stderr) return writeRpc
  stdout.write = stderr.write.bind(stderr)
  const quiet = new Console({ stdout: stderr, stderr })
  for (const method of STDOUT_CONSOLE_METHODS) consoleObj[method] = quiet[method]
  return writeRpc
}

/**
 * Hands each line of stdin to `handleLine`. When stdin closes, or nobody can read the replies any more, it lets the requests
 * in flight finish and their replies be read, and then calls `end`, which is to exit.
 */
export function serveStdioLines(writeRpc: RpcWriter, handleLine: (line: string) => Promise<void>, end: () => void) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const inflight = new Set<Promise<void>>()
  // Never rejects: an unhandled rejection would end the process without `end`.
  const handle = async (line: string) => {
    try { await handleLine(line) } catch (error) {
      process.stderr.write(`a line of stdin was not handled: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  rl.on('line', (line) => {
    const p = handle(line)
    inflight.add(p)
    void p.then(() => inflight.delete(p))
  })
  const finish = async () => {
    await Promise.all(inflight)
    await writeRpc.flush()
    end()
  }
  rl.on('close', () => void finish())
  void writeRpc.closed.then(() => rl.close())
}

/**
 * Standalone stdio MCP proxy/server entrypoint for `.mcp.json`:
 * - If a Studio Bridge is already running on localhost, forwards JSON-RPC to its `/mcp` endpoint
 *   (so the agent sees ALL live user tabs AND shared headless sessions!).
 * - If no Bridge is running yet, starts a private embedded Bridge automatically so headless QA works zero-setup!
 */
async function runStdio() {
  const writeRpc = guardStdioJsonRpc()
  const args = process.argv.slice(2)
  const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1] }
  let bridgeUrl = flag('bridge')
  let bridgeSecret = flag('secret')
  type StudioBridge = Awaited<ReturnType<typeof createStudioBridge>>
  let embeddedBridge: StudioBridge | null = null
  let embeddedBridgePromise: Promise<StudioBridge> | null = null

  const resolveBridge = async (): Promise<Pick<RunningServer, 'url' | 'secret'>> => {
    if (bridgeUrl && !bridgeSecret) {
      const running = discoverRunningBridge()
      if (running && running.url.replace(/\/+$/, '') === bridgeUrl.replace(/\/+$/, '')) {
        return { url: bridgeUrl, secret: running.secret }
      }
      throw new Error(`--bridge ${bridgeUrl} requires --secret (or a matching running bridge in ${BRIDGE_STATE_PATH}).`)
    }
    if (bridgeUrl && bridgeSecret) return { url: bridgeUrl, secret: bridgeSecret }
    // Once an embedded bridge is started, stay pinned to it so sessions spawned on it are never orphaned (#391).
    if (embeddedBridge) return { url: embeddedBridge.url, secret: embeddedBridge.secret }
    if (!embeddedBridgePromise) {
      const running = discoverRunningBridge()
      if (running) return running
      embeddedBridgePromise = (async () => {
        const { createStudioBridge } = await import('./bridge.ts')
        const b = await createStudioBridge({ port: 0, writeRuntimeState: false, autoConnectT3: false })
        embeddedBridge = b
        return b
      })().catch((err) => {
        // Clear a failed embedded bridge startup so the next call can retry (#377).
        embeddedBridgePromise = null
        throw err
      })
    }
    const b = await embeddedBridgePromise
    return { url: b.url, secret: b.secret }
  }

  const client = randomUUID()
  const post = ({ url, secret }: Pick<RunningServer, 'url' | 'secret'>, msg: unknown, timeoutMs: number) => fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-studio-secret': secret },
    body: JSON.stringify(msg),
    signal: AbortSignal.timeout(timeoutMs),
  })

  /** A call of this server's own, not the agent's. */
  const toolCall = (name: string, args: GameToolArguments) => ({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } })

  const writeRpcError = (id: unknown, code: number, message: string) => {
    writeRpc({ jsonrpc: '2.0', id, error: { code, message } })
  }

  /** The agent's requests that are not answered yet, by id. `sent`: the bridge was asked. `cancelled`: the agent takes no answer any more. */
  const requests = new Map<unknown, { sent: boolean; cancelled: boolean; isCall: boolean }>()

  const handleLine = async (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    // Taken for a message here, and the code below allows for less. Another JSON value goes to the bridge too, which refuses it.
    let msg: JsonRpcMessage<GameToolArguments>
    try { msg = JSON.parse(trimmed) } catch {
      // Malformed JSON must get a JSON-RPC Parse error (-32700), never silent drop (#377).
      writeRpcError(null, -32700, 'Parse error: malformed JSON')
      return
    }
    if (msg?.method === 'notifications/cancelled') {
      const cancelled = requests.get(msg.params?.requestId)
      if (!cancelled || cancelled.cancelled) return
      cancelled.cancelled = true
      // One not sent yet never will be. The bridge runs only the tools it was called for.
      if (!cancelled.sent || !cancelled.isCall) return
    }
    const request = msg?.id === undefined || msg.id === null ? null : { sent: false, cancelled: false, isCall: msg.method === 'tools/call' }
    if (request) requests.set(msg.id, request)
    try { await forward(msg, request) } finally { if (request && requests.get(msg.id) === request) requests.delete(msg.id) }
  }

  const forward = async (msg: JsonRpcMessage<GameToolArguments>, request: { sent: boolean; cancelled: boolean } | null) => {
    const answer = (reply: unknown) => { if (!request?.cancelled) writeRpc(reply) }
    const answerError = (message: string) => { if (msg?.id !== undefined) answer({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message } }) }
    // When game_session_spawn omits both worktreePath and url, default worktreePath to this MCP server's own
    // checkout so an agent in a worktree never verifies a different checkout on :5740 or a shared bridge (#377).
    let outbound = msg
    if (
      msg && typeof msg === 'object' &&
      msg.method === 'tools/call' &&
      msg.params?.name === 'game_session_spawn'
    ) {
      const spawnArgs: GameToolArguments = msg.params.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {}
      if (!spawnArgs.worktreePath && !spawnArgs.url && !(spawnArgs.realm === 'sf' && spawnArgs.distDir)) {
        outbound = {
          ...msg,
          params: {
            ...msg.params,
            arguments: { ...spawnArgs, worktreePath: MCP_REPO_ROOT },
          },
        }
      }
    }
    if (msg?.method === 'tools/call' || msg?.method === 'notifications/cancelled') {
      outbound = { ...outbound, params: { ...outbound.params, _meta: { ...outbound.params?._meta, [CLIENT_META]: client } } }
    }
    let asked: Pick<RunningServer, 'url' | 'secret'> | null = null
    try {
      // A shared bridge may be running another checkout. Keep these
      // tools on this stdio server's own code, core and packs.
      // They never ask the hub, so there is none (`null!`).
      if (msg?.method === 'tools/call' && localTools.some(t => t.name === msg.params?.name)) {
        const reply = await createMcpHandler(null!).handleJsonRpc(msg)
        if (reply) answer(reply)
        return
      }
      const bridge = await resolveBridge()
      if (request?.cancelled) return
      if (request) request.sent = true
      asked = bridge
      const res = await post(asked, outbound, 660_000) // an SF session may take minutes to come up
      if (res.status === 204) return
      const body = (await res.text()).trim()
      if (!res.ok) {
        let detail = body.slice(0, 300)
        try {
          // The bridge says `{ error: '...' }`, JSON-RPC says `{ error: { message } }`.
          const parsed: { error?: { message?: string } | (string & { message?: undefined }) } | null = JSON.parse(body)
          if (parsed?.error?.message) detail = parsed.error.message
          else if (typeof parsed?.error === 'string') detail = parsed.error
        } catch { /* plain text error */ }
        answerError(`Studio bridge HTTP ${res.status}: ${detail || res.statusText}`)
        return
      }
      if (body) {
        try {
          const reply: { result?: { tools?: McpTool[]; structuredContent?: { sessionId?: unknown } } } = JSON.parse(body)
          if (msg.method === 'tools/list' && Array.isArray(reply.result?.tools)) {
            reply.result.tools = [...reply.result.tools.filter((t) => !localTools.some(m => m.name === t.name)), ...localTools]
          }
          // The spawn was done before its cancel got there, or the bridge is an older one that knows no cancel.
          const sessionId = msg.params?.name === 'game_session_spawn' ? reply.result?.structuredContent?.sessionId : undefined
          if (request?.cancelled && typeof sessionId === 'string') {
            await post(bridge, toolCall('game_session_close', { sessionId }), 30_000).catch(() => {})
          }
          answer(reply)
        } catch {
          answerError(`Studio bridge returned non-JSON body: ${body.slice(0, 200)}`)
        }
      }
    } catch (err) {
      answerError(err instanceof Error ? err.message : String(err))
      // The answer has nobody to go to now, so the bridge must not go on with a spawn. If it is the bridge that is gone, so is the spawn.
      if (asked && msg?.method === 'tools/call' && msg.id !== undefined && msg.id !== null) {
        await post(asked, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: msg.id, reason: 'the stdio server stopped waiting', _meta: { [CLIENT_META]: client } } }, 5_000).catch(() => {})
      }
    }
  }

  // However the host ends this server (stdin closed, or a signal), the embedded bridge closes its headless Chrome
  // sessions, serve.ts children and GPU turns first, so nothing is left behind running under launchd.
  let stopping: Promise<void> | null = null
  const stop = (code: number) => {
    stopping ??= (async () => {
      const bridge = embeddedBridge ?? (embeddedBridgePromise ? await embeddedBridgePromise.catch(() => null) : null)
      await Promise.race([bridge?.close().catch(() => {}), new Promise((r) => setTimeout(r, 8000).unref())])
      process.exit(code)
    })()
    return stopping
  }
  serveStdioLines(writeRpc, handleLine, () => void stop(0))
  process.on('SIGINT', () => void stop(130))
  process.on('SIGTERM', () => void stop(143))
  process.on('SIGHUP', () => void stop(129))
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
