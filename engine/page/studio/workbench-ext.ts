// Native in-game Studio Extension for the generalized Asset Workbench (#630):
// Exposes rail panel UI, T3 bug context collector, and `game_ext_workbench_*` MCP tools.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import type { PieceDebugView } from '../pieces.ts'
import { WORKBENCH_DEBUG_VIEWS, type AssetWorkbench } from '../workbench.ts'
import type { StudioCtx, StudioExtension } from './types.ts'

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text) n.textContent = text
  return n
}

const getWb = (ctx: StudioCtx): AssetWorkbench => {
  const wb = ctx.engine.workbench
  if (!wb) throw new Error('Asset Workbench not active on this page (open ?stage=workbench or ?studio=1 on local serve.mjs)')
  return wb
}

export function makeAssetWorkbenchExtension(): StudioExtension {
  return {
    id: 'workbench',
    title: 'Asset Workbench (Generalized Inspector)',
    panels: [
      {
        id: 'workbench',
        title: 'Workbench',
        icon: '⚒',
        slot: 'rail',
        mount(container, ctx) {
          const root = el('div', 'st-ext-box')
          const statusOut = el('pre', 'st-mono', 'Workbench initializing...')
          const debugRow = el('div', 'st-row')
          const lightRow = el('div', 'st-row')
          const presetRow = el('div', 'st-row')
          const actRow = el('div', 'st-row')

          const render = () => {
            const wb = ctx.engine.workbench
            if (!wb) {
              statusOut.textContent = 'Asset Workbench unavailable on this page.'
              return
            }
            const st = wb.status()
            statusOut.textContent = JSON.stringify(st, null, 2)
            presetRow.replaceChildren()
            for (const p of wb.presets()) {
              const btn = el('button', 'st-btn', p.name)
              btn.onclick = () => { void wb.setCamera(p.name).then(render) }
              presetRow.append(btn)
            }
          }

          for (const mode of WORKBENCH_DEBUG_VIEWS) {
            const btn = el('button', 'st-btn', mode)
            btn.onclick = () => {
              const wb = ctx.engine.workbench
              if (!wb) return
              wb.setDebugView(mode)
              render()
            }
            debugRow.append(btn)
          }

          for (const [label, hour] of [['Noon', 12.5], ['Sunset', 18.2], ['Night', 22.5]] as const) {
            const btn = el('button', 'st-btn', label)
            btn.onclick = () => { void ctx.engine.workbench?.setLighting({ hour }).then(render) }
            lightRow.append(btn)
          }

          const pickBtn = el('button', 'st-btn primary', 'Pick (0.5, 0.5)')
          pickBtn.onclick = () => {
            const wb = ctx.engine.workbench
            if (!wb) return
            const p = wb.pick(0.5, 0.5)
            statusOut.textContent = JSON.stringify(p, null, 2)
          }
          const refreshBtn = el('button', 'st-btn', 'Refresh')
          refreshBtn.onclick = render
          actRow.append(pickBtn, refreshBtn)

          root.append(debugRow, lightRow, presetRow, actRow, statusOut)
          container.replaceChildren(root)
          render()
          return () => { container.replaceChildren() }
        },
      },
    ],
    collectors: [
      {
        kind: 'game-workbench',
        label: 'Asset Workbench State & Pixel Provenance',
        collect(ctx) {
          const wb = ctx.engine.workbench
          if (!wb) return null
          return {
            status: wb.status(),
            presets: wb.presets().map((p) => p.name),
          }
        },
      },
    ],
    gameTools: [
      {
        name: 'load',
        description: 'Load or hot-swap an asset (vehicle or generic fine piece) into the Asset Workbench while preserving camera/lighting.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            type: { type: 'string', description: 'Adapter type ("vehicle", "piece", etc.). Auto-detected if omitted.' },
            id: { type: 'string' },
            url: { type: 'string', description: 'URL to baked asset JSON (e.g. /workbench/asset/suv.json).' },
            variant: { type: ['number', 'string'] },
            provenanceUrl: { type: 'string' },
            at: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            hotSwap: { type: 'boolean', description: 'Preserve camera pose, debugView, and lighting (default true).' },
          },
          additionalProperties: false,
        },
        run: (ctx, args) => {
          const wb = getWb(ctx)
          const spec = {
            ...(typeof args.type === 'string' ? { type: args.type } : {}),
            ...(typeof args.id === 'string' ? { id: args.id } : {}),
            ...(typeof args.url === 'string' ? { url: args.url } : {}),
            ...(args.variant !== undefined ? { variant: args.variant as number | string } : {}),
            ...(typeof args.provenanceUrl === 'string' ? { provenanceUrl: args.provenanceUrl } : {}),
            ...(Array.isArray(args.at) && args.at.length === 3 ? { at: args.at.map(Number) as [number, number, number] } : {}),
          }
          return args.hotSwap === false ? wb.load(spec) : wb.hotSwap(spec)
        },
      },
      {
        name: 'bake',
        description: 'Bake a GLB through cached Stage-1/Stage-2 (`POST /workbench/bake`) and hot-swap it immediately into the viewport.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            glb: { type: 'string' },
            id: { type: 'string' },
            type: { type: 'string' },
            cache: { type: 'boolean' },
            masks: { type: 'string' },
            exportMasks: { type: 'string' },
            provenance: { type: 'boolean' },
            long: { type: 'number' },
            targetLen: { type: 'number' },
            paintHex: { type: 'string' },
            cabin: { type: 'string' },
            style: { type: 'string' },
          },
          required: ['glb', 'id'],
          additionalProperties: false,
        },
        run: (ctx, args) => getWb(ctx).bakeAndSwap(args),
      },
      {
        name: 'mask_patch',
        description: 'Patch a 5-view semantic part mask (`rect`, `circle`, `polygon`, `flood`) via `POST /workbench/mask`, optionally re-baking and hot-swapping.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            maskDir: { type: 'string' },
            view: { type: 'string', enum: ['front', 'rear', 'left', 'right', 'top'] },
            op: { type: 'string', enum: ['rect', 'circle', 'polygon', 'flood'] },
            cls: { type: ['number', 'string'] },
            rect: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
            circle: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            polygon: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } },
            points: { type: 'array', items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } },
            seed: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
            start: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
            radius: { type: 'number' },
            rebake: { type: 'object' },
          },
          required: ['maskDir', 'view', 'op', 'cls'],
          additionalProperties: false,
        },
        run: (ctx, args) => getWb(ctx).patchMaskAndSwap(args),
      },
      {
        name: 'debug_view',
        description: 'Set false-color piece shader inspection mode (`beauty`, `role`, `material`, `atlas`, `normal`, `deform`).',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: [...WORKBENCH_DEBUG_VIEWS] },
          },
          required: ['mode'],
          additionalProperties: false,
        },
        run: (ctx, args) => ({ debugView: getWb(ctx).setDebugView(String(args.mode) as PieceDebugView) }),
      },
      {
        name: 'camera',
        description: 'Move workbench camera to a named adapter preset (e.g. `three-quarter`, `front`, `close-badge-front`, `seat`, `night-braking`) or explicit pose.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            preset: { type: 'string' },
            at: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            look: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
            lookAt: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            fov: { type: 'number' },
          },
          additionalProperties: false,
        },
        run: (ctx, args) => getWb(ctx).setCamera({
          ...(typeof args.preset === 'string' ? { preset: args.preset } : {}),
          ...(Array.isArray(args.at) && args.at.length === 3 ? { at: args.at.map(Number) as [number, number, number] } : {}),
          ...(Array.isArray(args.look) && args.look.length === 2 ? { look: args.look.map(Number) as [number, number] } : {}),
          ...(Array.isArray(args.lookAt) && args.lookAt.length === 3 ? { lookAt: args.lookAt.map(Number) as [number, number, number] } : {}),
          ...(typeof args.fov === 'number' ? { fov: args.fov } : {}),
        }),
      },
      {
        name: 'lighting',
        description: 'Set workbench time of day (`hour`), `rain`, `fog`, or `weather` preset.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            hour: { type: ['number', 'null'] },
            rain: { type: 'number' },
            fog: { type: 'number' },
            weather: { type: 'string' },
          },
          additionalProperties: false,
        },
        run: (ctx, args) => getWb(ctx).setLighting({
          ...(args.hour !== undefined ? { hour: args.hour === null ? null : Number(args.hour) } : {}),
          ...(typeof args.rain === 'number' ? { rain: args.rain } : {}),
          ...(typeof args.fog === 'number' ? { fog: args.fog } : {}),
          ...(typeof args.weather === 'string' ? { weather: args.weather } : {}),
        }),
      },
      {
        name: 'action',
        description: 'Run an asset-adapter action (e.g. `stageScenario`, `setDamage`, `setLamps`, `cleave`, `detachPanel`, `shatter`, `repair`, `carveSphere`).',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            action: { type: 'string' },
            params: { type: 'object' },
          },
          required: ['action'],
          additionalProperties: false,
        },
        run: (ctx, args) => getWb(ctx).action(String(args.action), (args.params && typeof args.params === 'object' ? args.params as Record<string, unknown> : {})),
      },
      {
        name: 'pick',
        description: 'Pixel-to-Source 3D DDA pick at normalized screen coordinates (u, v in 0..1) returning voxel cell, smooth normal, detail atlas texel, and bake rule provenance.',
        access: 'observe',
        schema: {
          type: 'object',
          properties: {
            u: { type: 'number', minimum: 0, maximum: 1 },
            v: { type: 'number', minimum: 0, maximum: 1 },
          },
          additionalProperties: false,
        },
        run: (ctx, args) => getWb(ctx).pick(
          typeof args.u === 'number' ? args.u : 0.5,
          typeof args.v === 'number' ? args.v : 0.5,
        ),
      },
      {
        name: 'status',
        description: 'Read current Asset Workbench status, registered adapters, active asset metadata, and available camera presets.',
        access: 'observe',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        run: (ctx) => {
          const wb = getWb(ctx)
          return { ...wb.status(), presets: wb.presets().map((p) => p.name) }
        },
      },
    ],
  }
}
