// Native in-game Studio Extension for the generalized Asset Workbench (#630):
// Exposes the Studio Podium & tuning-garage lighting deck, camera/debug/scenario controls,
// T3 bug context collector, and `game_ext_workbench_*` MCP tools.
// Uses strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import type { PieceDebugView } from '../pieces.ts'
import type { AssetWorkbench, StudioLightingPatch } from '../workbench.ts'
import {
  STUDIO_LIGHT_PRESETS,
  WORKBENCH_DEBUG_VIEWS,
  hexToLinearRgb,
  linearRgbToHex,
  type StudioLightPresetId,
} from './workbench-presets.ts'
import { WORKBENCH_KNOB_SPECS, type WorkbenchKnobSpec } from './workbench-knobs.ts'
import type { StudioCtx, StudioExtension } from './types.ts'

// Body paint finishes in hero-mesh's OEM catalog (ids 0..4 and 10, paint.ts FINISHES); "Default" leaves the variant's own.
const PAINT_FINISHES: readonly (readonly [number | null, string])[] = [
  [null, 'Default'], [4, 'Solid gloss'], [0, 'Metallic flake'], [1, 'Pearl'], [2, 'Satin wrap'], [10, 'Matte wrap'], [3, 'Brushed alloy'],
]
const KNOB_LABELS: Record<string, string> = {
  exposure: 'Exposure', sunIntensity: 'Sun brightness', ambientScale: 'Ambient', tubeIntensity: 'All tubes brightness',
  pointIntensity: 'All points brightness', paintRoughScale: 'Paint roughness ×', paintRoughBias: 'Paint roughness +',
  clearcoatStrength: 'Clearcoat strength', clearcoatRough: 'Clearcoat roughness (−1 auto)', metallicScale: 'Metallic ×',
  fresnelGain: 'Fresnel', envReflectGain: 'Reflections', podiumReflGain: 'Floor reflection',
}
const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const hexToPaint = (hex: string): [number, number, number] => {
  const n = parseInt(hex.replace('#', ''), 16)
  return [srgbToLinear(((n >> 16) & 255) / 255), srgbToLinear(((n >> 8) & 255) / 255), srgbToLinear((n & 255) / 255)]
}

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
  // Keep the draft and keyboard selection across Studio shell remounts.
  let shader: HTMLElement | undefined
  return {
    id: 'workbench',
    title: 'Asset Workbench (Studio Podium & Lighting Rig)',
    panels: [
      {
        id: 'workbench',
        title: 'Workbench',
        icon: '⚒',
        slot: 'rail',
        mount(container, ctx) {
          const root = el('div', 'st-ext-box')

          // 1. Stage & Asset selector card
          const stageCard = el('div', 'st-card')
          stageCard.append(el('div', 'st-card-title', 'Stage & Asset'))
          const envRow = el('div', 'st-row')
          const assetRow = el('div', 'st-row')
          const variantRow = el('div', 'st-row')
          stageCard.append(envRow, assetRow, variantRow)

          // 2. Studio Lighting Presets (garage LED rigs + outdoor sunlight)
          const presetCard = el('div', 'st-card st-accent-card')
          presetCard.append(el('div', 'st-card-title', 'Lighting Presets (Tube Rigs & Sun)'))
          const presetPills = el('div', 'st-pills')
          presetCard.append(presetPills)

          // 3. Live Lighting & Reflection Controls (sliders)
          const tuneCard = el('div', 'st-card')
          tuneCard.append(el('div', 'st-card-title', 'Reflection & Environment Tuning'))
          const slidersBox = el('div', 'st-list')
          tuneCard.append(slidersBox)

          // 3b. Paint colour & finish (live, no re-bake) and the paint / brightness knobs
          const paintCard = el('div', 'st-card st-accent-card')
          paintCard.append(el('div', 'st-card-title', 'Paint'))
          const paintRow = el('div', 'st-row')
          const finishPills = el('div', 'st-pills')
          const knobBox = el('div', 'st-list')
          paintCard.append(el('div', 'st-muted', 'Drag the car to orbit, scroll to zoom (Shift+drag for free look).'), paintRow, el('div', 'st-label', 'Finish'), finishPills, el('div', 'st-label', 'Paint & brightness knobs'), knobBox)
          let paintFinish: number | null = null
          let paintHex = ''
          const sendPaint = (patch: Record<string, unknown>) => {
            const wb = ctx.engine.workbench
            if (!wb) return
            void wb.action('setPaint', patch).catch((err) => { statusOut.textContent = String(err) })
          }
          const paintIn = el('input', 'st-wb-color')
          paintIn.type = 'color'
          paintIn.value = '#c8ccd0'
          paintIn.title = 'Paint colour'
          paintIn.oninput = () => { paintHex = paintIn.value; sendPaint({ colour: hexToPaint(paintIn.value) }) }
          const paintReset = el('button', 'st-btn sm', 'Variant colour')
          paintReset.onclick = () => { paintHex = ''; paintFinish = null; sendPaint({ reset: true }); renderPaint() }
          paintRow.append(paintIn, el('span', 'st-muted', 'Custom colour'), paintReset)
          const renderPaint = () => {
            finishPills.replaceChildren()
            for (const [id, label] of PAINT_FINISHES) {
              const b = el('button', `st-pill ${paintFinish === id ? 'on' : ''}`, label)
              b.onclick = () => { paintFinish = id; sendPaint({ material: id }); renderPaint() }
              finishPills.append(b)
            }
          }
          const knobSpecs: readonly WorkbenchKnobSpec[] = WORKBENCH_KNOB_SPECS.filter((k) => k.key in KNOB_LABELS)
          const renderKnobs = () => {
            const wb = ctx.engine.workbench
            knobBox.replaceChildren()
            if (!wb) return
            const knobs = wb.getKnobs() as unknown as Record<string, number>
            for (const spec of knobSpecs) {
              const row = el('div', 'st-wb-slider')
              const top = el('div', 'st-row st-space')
              const val = el('span', 'st-tag', knobs[spec.key].toFixed(2))
              top.append(el('span', 'st-muted', KNOB_LABELS[spec.key]), val)
              const input = el('input', 'st-wb-range')
              input.type = 'range'
              input.min = String(spec.min); input.max = String(spec.max); input.step = '0.01'
              input.value = String(knobs[spec.key])
              input.oninput = () => { val.textContent = Number(input.value).toFixed(2); void wb.patchKnobs({ [spec.key]: Number(input.value) }) }
              input.ondblclick = () => { input.value = String(spec.defaultValue); input.oninput?.(new Event('input')) }
              row.append(top, input)
              knobBox.append(row)
            }
            const reset = el('button', 'st-btn sm', 'Reset knobs')
            reset.onclick = () => { void wb.resetKnobs().then(renderKnobs) }
            knobBox.append(reset)
          }

          // 4. Configurable Light Sources (per-tube / per-point toggles, color, intensity, add/remove)
          const sourcesCard = el('div', 'st-card')
          const sourcesHead = el('div', 'st-row st-space')
          sourcesHead.append(el('div', 'st-card-title', 'Light Sources'))
          const sourcesActions = el('div', 'st-row')
          sourcesHead.append(sourcesActions)
          const sourcesList = el('div', 'st-list')
          sourcesCard.append(sourcesHead, sourcesList)

          // 5. Inspection Views, Cameras & Vehicle Scenarios
          const inspectCard = el('div', 'st-card')
          inspectCard.append(el('div', 'st-card-title', 'Inspection Views & Camera'))
          const debugRow = el('div', 'st-row')
          const camRow = el('div', 'st-row')
          const scenarioRow = el('div', 'st-row')
          const pickRow = el('div', 'st-row')
          const statusOut = el('pre', 'st-mono', 'Workbench initializing...')
          statusOut.style.maxHeight = '160px'
          statusOut.style.overflow = 'auto'
          inspectCard.append(el('div', 'st-label', 'Shader View'), debugRow, el('div', 'st-label', 'Camera'), camRow, el('div', 'st-label', 'Scenarios & Lamps'), scenarioRow, pickRow, statusOut)

          let pendingRender = false
          const scheduleRender = () => {
            if (pendingRender) return
            pendingRender = true
            requestAnimationFrame(() => { pendingRender = false; render() })
          }

          const addSlider = (
            label: string,
            min: number,
            max: number,
            step: number,
            value: number,
            fmt: (v: number) => string,
            onChange: (v: number) => void,
          ) => {
            const row = el('div', 'st-wb-slider')
            const top = el('div', 'st-row st-space')
            const valSpan = el('span', 'st-tag', fmt(value))
            top.append(el('span', 'st-muted', label), valSpan)
            const input = el('input', 'st-wb-range')
            input.type = 'range'
            input.min = String(min)
            input.max = String(max)
            input.step = String(step)
            input.value = String(value)
            input.oninput = () => {
              const v = Number(input.value)
              valSpan.textContent = fmt(v)
              onChange(v)
            }
            row.append(top, input)
            slidersBox.append(row)
          }

          const render = () => {
            const wb = ctx.engine.workbench
            if (!wb) {
              statusOut.textContent = 'Asset Workbench unavailable on this page.'
              return
            }
            const st = wb.status()
            const light = wb.getLighting()
            const env = wb.getEnvironment()
            const asset = st.asset as { type?: string; id?: string; variant?: number; variants?: string[] } | null

            // Stage switcher (Podium vs City)
            envRow.replaceChildren()
            for (const [id, label] of [['podium', 'Pure Podium'], ['city', 'City Street']] as const) {
              const b = el('button', `st-btn sm ${env === id ? 'primary' : ''}`, label)
              b.onclick = () => { void wb.setEnvironment(id).then(render) }
              envRow.append(b)
            }

            // Quick asset switcher + dev-only Source GLB toggle
            assetRow.replaceChildren()
            for (const [id, label] of [['suv', 'SUV (Richter K3)'], ['saloon', 'Saloon (Marconi 3)']] as const) {
              const b = el('button', `st-btn sm ${asset?.id === id ? 'on' : ''}`, label)
              b.onclick = () => {
                void wb.load({ id, url: `/workbench/asset/${id}.json?t=${Date.now()}` })
                  .then(() => wb.setCamera('three-quarter'))
                  .then(render)
                  .catch((err) => { statusOut.textContent = String(err) })
              }
              assetRow.append(b)
            }
            if (wb.setSourceDisplay) {
              const srcOn = wb.getSourceDisplay?.() ?? false
              const srcBtn = el('button', `st-btn sm ${srcOn ? 'primary' : ''}`, srcOn ? 'Source GLB: ON' : 'Source GLB: OFF')
              srcBtn.onclick = () => {
                void wb.setSourceDisplay!(!srcOn)
                  .then(render)
                  .catch((err) => { statusOut.textContent = String(err) })
              }
              assetRow.append(srcBtn)
              // Which copy the source view draws: the full source or a reduced game-weight level (#947).
              const lvl = wb.getSourceLevel?.() ?? 'full'
              for (const level of ['full', '300k', '150k', '60k'] as const) {
                const b = el('button', `st-btn sm ${srcOn && lvl === level ? 'on' : ''}`, level === 'full' ? 'Full' : level.toUpperCase())
                b.onclick = () => {
                  statusOut.textContent = `Loading ${level}…`
                  void wb.setSourceDisplay!(true, level)
                    .then(() => { statusOut.textContent = '' })
                    .then(render)
                    .catch((err) => { statusOut.textContent = String(err) })
                }
                assetRow.append(b)
              }
            }
            if (wb.setHuskDisplay) {
              // A generated car that is not in the registry (#961), where the staged car stands: dev only.
              const huskOn = wb.getHuskDisplay?.() ?? false
              const huskBtn = el('button', `st-btn sm ${huskOn ? 'primary' : ''}`, huskOn ? 'Husk car: ON' : 'Husk car: OFF')
              huskBtn.onclick = () => {
                void wb.setHuskDisplay!(!huskOn)
                  .then(render)
                  .catch((err) => { statusOut.textContent = String(err) })
              }
              assetRow.append(huskBtn)
            }

            // Variants
            variantRow.replaceChildren()
            if (asset?.variants?.length) {
              for (let i = 0; i < asset.variants.length; i++) {
                const name = asset.variants[i]
                const b = el('button', `st-pill ${asset.variant === i ? 'on' : ''}`, name)
                b.onclick = () => {
                  void wb.setVariant(i).then(() => {
                    if (paintHex) sendPaint({ colour: hexToPaint(paintHex) })
                    if (paintFinish !== null) sendPaint({ material: paintFinish })
                    render()
                  })
                }
                variantRow.append(b)
              }
            }

            // Lighting Preset pills
            presetPills.replaceChildren()
            for (const p of STUDIO_LIGHT_PRESETS) {
              const b = el('button', `st-pill ${light.preset === p.id ? 'on' : ''}`, p.label)
              b.title = p.description
              b.onclick = () => { void wb.setLighting({ preset: p.id }).then(render) }
              presetPills.append(b)
            }

            // Live tuning sliders
            slidersBox.replaceChildren()
            addSlider('Tube Rig Rotation', 0, 360, 1, Math.round(light.rigYawDeg), (v) => `${Math.round(v)}°`, (v) => {
              void wb.setLighting({ rigYawDeg: v })
            })
            addSlider('Sun Azimuth', 0, 360, 1, Math.round(light.sunAzimuthDeg), (v) => `${Math.round(v)}°`, (v) => {
              void wb.setLighting({ sunAzimuthDeg: v })
            })
            addSlider('Sun Elevation', -25, 85, 1, Math.round(light.sunElevationDeg), (v) => `${Math.round(v)}°`, (v) => {
              void wb.setLighting({ sunElevationDeg: v })
            })
            addSlider('Dark Void Backdrop', 0, 1, 0.02, light.darkBackdrop, (v) => `${Math.round(v * 100)}%`, (v) => {
              void wb.setLighting({ darkBackdrop: v, envDim: v })
            })
            addSlider('Podium Floor Gloss', 0, 1, 0.02, light.floorGloss, (v) => `${Math.round(v * 100)}%`, (v) => {
              void wb.setLighting({ floorGloss: v })
            })
            addSlider('Overcast / Softbox', 0, 1, 0.02, light.overcast, (v) => `${Math.round(v * 100)}%`, (v) => {
              void wb.setLighting({ overcast: v })
            })
            addSlider('Rain / Wetness', 0, 1, 0.05, light.rain, (v) => `${Math.round(v * 100)}%`, (v) => {
              void wb.setLighting({ rain: v })
            })

            // Light source list actions (+ Tube, + Point, Clear)
            sourcesActions.replaceChildren()
            const addTubeBtn = el('button', 'st-btn sm primary', '+ Tube')
            addTubeBtn.onclick = () => {
              const angle = (light.tubes.length * 48) * (Math.PI / 180)
              const x0 = Math.round(Math.cos(angle) * 30 - Math.sin(angle) * 18)
              const z0 = Math.round(Math.sin(angle) * 30 + Math.cos(angle) * 18)
              const x1 = Math.round(Math.cos(angle) * 30 + Math.sin(angle) * 18)
              const z1 = Math.round(Math.sin(angle) * 30 - Math.cos(angle) * 18)
              void wb.setLighting({ addTube: { a: [x0, 20, z0], b: [x1, 26, z1], color: [0.95, 0.97, 1.0], intensity: 4.5 } }).then(render)
            }
            const addPtBtn = el('button', 'st-btn sm', '+ Point')
            addPtBtn.onclick = () => {
              void wb.setLighting({ addPoint: { pos: [18, 22, 18], color: [1.0, 0.85, 0.6], intensity: 1.4, range: 60 } }).then(render)
            }
            const clearBtn = el('button', 'st-btn sm danger', 'Clear')
            clearBtn.onclick = () => { void wb.setLighting({ clearLights: true }).then(render) }
            sourcesActions.append(addTubeBtn, addPtBtn, clearBtn)

            // Individual configurable light sources
            sourcesList.replaceChildren()
            if (!light.tubes.length && !light.points.length) {
              sourcesList.append(el('p', 'st-muted', 'No studio tubes or point lights active (pure sky/sun). Click "+ Tube" or a preset above.'))
            }
            for (const tube of light.tubes) {
              const row = el('div', 'st-wb-light-row')
              const cb = el('input')
              cb.type = 'checkbox'
              cb.checked = tube.enabled
              cb.onchange = () => { void wb.setLighting({ toggleLight: { id: tube.id, enabled: cb.checked } }).then(scheduleRender) }

              const colorIn = el('input', 'st-wb-color')
              colorIn.type = 'color'
              colorIn.value = linearRgbToHex(tube.color)
              colorIn.oninput = () => { void wb.setLighting({ updateTube: { id: tube.id, color: hexToLinearRgb(colorIn.value) } }) }

              const name = el('span', 'st-wb-light-name', tube.label)
              name.title = `${tube.group} · [${tube.a.join(',')}] -> [${tube.b.join(',')}]`

              const intIn = el('input', 'st-wb-mini-range')
              intIn.type = 'range'
              intIn.min = '0'
              intIn.max = '10'
              intIn.step = '0.2'
              intIn.value = String(tube.intensity)
              intIn.title = `Intensity: ${tube.intensity.toFixed(1)}`
              intIn.oninput = () => {
                const val = Number(intIn.value)
                intIn.title = `Intensity: ${val.toFixed(1)}`
                void wb.setLighting({ updateTube: { id: tube.id, intensity: val } })
              }

              const del = el('button', 'st-btn sm', '×')
              del.title = 'Remove tube'
              del.onclick = () => { void wb.setLighting({ removeLight: tube.id }).then(render) }
              row.append(cb, colorIn, name, intIn, del)
              sourcesList.append(row)
            }
            for (const pt of light.points) {
              const row = el('div', 'st-wb-light-row')
              const cb = el('input')
              cb.type = 'checkbox'
              cb.checked = pt.enabled
              cb.onchange = () => { void wb.setLighting({ toggleLight: { id: pt.id, enabled: cb.checked } }).then(scheduleRender) }

              const colorIn = el('input', 'st-wb-color')
              colorIn.type = 'color'
              colorIn.value = linearRgbToHex(pt.color)
              colorIn.oninput = () => { void wb.setLighting({ updatePoint: { id: pt.id, color: hexToLinearRgb(colorIn.value) } }) }

              const name = el('span', 'st-wb-light-name', `• ${pt.label}`)
              const intIn = el('input', 'st-wb-mini-range')
              intIn.type = 'range'
              intIn.min = '0'
              intIn.max = '4'
              intIn.step = '0.1'
              intIn.value = String(pt.intensity)
              intIn.oninput = () => { void wb.setLighting({ updatePoint: { id: pt.id, intensity: Number(intIn.value) } }) }

              const del = el('button', 'st-btn sm', '×')
              del.onclick = () => { void wb.setLighting({ removeLight: pt.id }).then(render) }
              row.append(cb, colorIn, name, intIn, del)
              sourcesList.append(row)
            }

            // Debug views
            debugRow.replaceChildren()
            for (const mode of WORKBENCH_DEBUG_VIEWS) {
              const b = el('button', `st-btn sm ${st.debugView === mode ? 'primary' : ''}`, mode)
              b.onclick = () => { wb.setDebugView(mode); render() }
              debugRow.append(b)
            }

            // Camera presets
            camRow.replaceChildren()
            for (const p of wb.presets()) {
              const b = el('button', 'st-btn sm', p.name)
              b.onclick = () => { void wb.setCamera(p.name).then(render) }
              camRow.append(b)
            }

            // Vehicle scenarios & lamps
            scenarioRow.replaceChildren()
            if (asset?.type === 'vehicle') {
              const lampsOn = el('button', 'st-btn sm accent', 'Lamps On')
              lampsOn.onclick = () => { void wb.action('setLamps', { head: 1.4, brake: 1.0, reverse: 0 }).then(render) }
              const lampsOff = el('button', 'st-btn sm', 'Lamps Off')
              lampsOff.onclick = () => { void wb.action('setLamps', { head: 0, brake: 0, reverse: 0 }).then(render) }
              scenarioRow.append(lampsOn, lampsOff)
              for (const sc of ['pristine', 'crashed-fl', 'sliced-engine', 'wreck']) {
                const b = el('button', 'st-btn sm', sc)
                b.onclick = () => { void wb.action('stageScenario', { scenario: sc }).then(render) }
                scenarioRow.append(b)
              }
            }

            statusOut.textContent = JSON.stringify({
              environment: st.environment,
              debugView: st.debugView,
              lighting: st.lighting,
              asset: st.asset,
            }, null, 2)
          }

          const pickBtn = el('button', 'st-btn sm primary', 'Pick Center (0.5, 0.5)')
          pickBtn.onclick = () => {
            const wb = ctx.engine.workbench
            if (!wb) return
            void wb.pick(0.5, 0.5).then((res) => {
              statusOut.textContent = JSON.stringify(res, null, 2)
            })
          }
          const refreshBtn = el('button', 'st-btn sm', 'Refresh')
          refreshBtn.onclick = render
          pickRow.append(pickBtn, refreshBtn)

          root.append(stageCard, paintCard, presetCard, sourcesCard, tuneCard, inspectCard)
          container.replaceChildren(root)
          render()
          renderPaint()
          // Refresh once shortly after boot so async asset + default preset load appear immediately in UI.
          const initTimer = setTimeout(() => { render(); renderKnobs() }, 900)
          return () => { clearTimeout(initTimer); container.replaceChildren() }
        },
      },
      {
        id: 'shader', title: 'Shader Studio', icon: '◈', slot: 'rail',
        mount(container, ctx) {
          const unmount = () => container.replaceChildren()
          if (shader) { container.append(shader); return unmount }
          const wb = ctx.engine.workbench
          if (!wb?.shaderEditor) {
            container.append(el('div', 'st-muted', 'Open the local Asset Workbench to edit body paint.'))
            return unmount
          }
          const host = el('div', 'st-ext-box')
          container.append(host)
          void wb.shaderEditor(ctx).then(editor => {
            shader ??= editor
            if (host.isConnected) host.append(shader)
          }).catch(error => { host.textContent = String(error) })
          return unmount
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
            lighting: wb.getLighting(),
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
        name: 'env',
        description: 'Switch the Asset Workbench stage environment between pure Studio Podium (`podium`, zero buildings/roads) and city street context (`city`).',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            environment: { type: 'string', enum: ['podium', 'city'] },
          },
          required: ['environment'],
          additionalProperties: false,
        },
        run: (ctx, args) => getWb(ctx).setEnvironment(args.environment === 'city' ? 'city' : 'podium'),
      },
      {
        name: 'mask_patch',
        description: 'Patch a 5-view semantic part mask (`rect`, `circle`, `polygon`, `flood`) via `POST /workbench/mask`.',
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
        name: 'stage_shot',
        description: 'Atomically stage a shot (variant, environment, scenario, lighting, camera) in one IPC call with a single frame settle.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            variant: { type: ['number', 'string'] },
            env: { type: 'string', enum: ['podium', 'city'] },
            scenario: { type: 'string' },
            light: { type: 'string', enum: STUDIO_LIGHT_PRESETS.map((p) => p.id) },
            rigYawDeg: { type: 'number' },
            hour: { type: ['number', 'null'] },
            fog: { type: 'number' },
            rain: { type: 'number' },
            preset: { type: 'string' },
            at: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            look: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
            lookAt: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            fov: { type: 'number' },
          },
          additionalProperties: false,
        },
        run: (ctx, args) => getWb(ctx).stageShot({
          ...(args.variant !== undefined ? { variant: args.variant as number | string } : {}),
          ...(args.env === 'podium' || args.env === 'city' ? { env: args.env } : {}),
          ...(typeof args.scenario === 'string' ? { scenario: args.scenario } : {}),
          ...(typeof args.light === 'string' ? { light: args.light as StudioLightPresetId } : {}),
          ...(typeof args.rigYawDeg === 'number' ? { rigYawDeg: args.rigYawDeg } : {}),
          ...(args.hour === null || typeof args.hour === 'number' ? { hour: args.hour } : {}),
          ...(typeof args.fog === 'number' ? { fog: args.fog } : {}),
          ...(typeof args.rain === 'number' ? { rain: args.rain } : {}),
          ...(typeof args.preset === 'string' ? { preset: args.preset } : {}),
          ...(Array.isArray(args.at) && args.at.length === 3 ? { at: args.at.map(Number) as [number, number, number] } : {}),
          ...(Array.isArray(args.look) && args.look.length === 2 ? { look: args.look.map(Number) as [number, number] } : {}),
          ...(Array.isArray(args.lookAt) && args.lookAt.length === 3 ? { lookAt: args.lookAt.map(Number) as [number, number, number] } : {}),
          ...(typeof args.fov === 'number' ? { fov: args.fov } : {}),
        }),
      },
      {
        name: 'lighting',
        description: 'Configure studio lighting preset (`nfs-white`, `nfs-neon`, `nfs-cyber`, `zebra-tunnel`, `sunlight`, `golden-hour`, `overcast`, `street-night`), tube rig rotation, sun angles, dark void, floor gloss, or individual tube/point light sources.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            preset: { type: 'string', enum: STUDIO_LIGHT_PRESETS.map((p) => p.id) },
            hour: { type: ['number', 'null'] },
            rigYawDeg: { type: 'number' },
            sunAzimuthDeg: { type: 'number' },
            sunElevationDeg: { type: 'number' },
            overcast: { type: 'number' },
            rain: { type: 'number' },
            fog: { type: 'number' },
            weather: { type: 'string' },
            darkBackdrop: { type: 'number' },
            floorGloss: { type: 'number' },
            envDim: { type: 'number' },
            toggleLight: { type: 'object', properties: { id: { type: 'string' }, enabled: { type: 'boolean' } }, required: ['id'] },
            updateTube: { type: 'object' },
            updatePoint: { type: 'object' },
            addTube: { type: 'object' },
            addPoint: { type: 'object' },
            removeLight: { type: 'string' },
            clearLights: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        run: (ctx, args) => getWb(ctx).setLighting(args as StudioLightingPatch),
      },
      {
        name: 'action',
        description: 'Run an asset-adapter action (e.g. `stageScenario`, `setDamage`, `setLamps`, `cleave`, `detachPanel`, `shatter`, `repair`, `carveSphere`, `setSourceDisplay`).',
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
        run: async (ctx, args) => {
          const wb = getWb(ctx)
          const act = String(args.action)
          const params = args.params && typeof args.params === 'object' ? args.params as Record<string, unknown> : {}
          if (act === 'setSourceDisplay') {
            if (!wb.setSourceDisplay) throw new Error('Source GLB display is only available on ?stage=workbench')
            const on = params.on !== false
            const choice = typeof params.url === 'string' ? params.url : typeof params.level === 'string' ? params.level : undefined
            const active = await wb.setSourceDisplay(on, choice)
            return { sourceDisplay: active, level: wb.getSourceLevel?.() }
          }
          if (act === 'setHuskDisplay') {
            if (!wb.setHuskDisplay) throw new Error('The husk car view is only available on ?stage=workbench')
            const active = await wb.setHuskDisplay(params.on !== false, typeof params.name === 'string' ? params.name : undefined, Boolean(params.reload))
            return { huskDisplay: active }
          }
          if (act === 'setSculptedDisplay') {
            if (!wb.setSculptedDisplay) throw new Error('Sculpted 5-tier car display is not wired on this stage yet (requires ?stage=workbench with the unified sculpted-car runtime, #2162)')
            const on = params.on !== false
            const spec = on && typeof params.name === 'string' && typeof params.base === 'string' && typeof params.hi === 'string'
              ? {
                name: params.name,
                base: params.base,
                ...(typeof params.baseSha256 === 'string' ? { baseSha256: params.baseSha256 } : {}),
                hi: params.hi,
                ...(typeof params.hiSha256 === 'string' ? { hiSha256: params.hiSha256 } : {}),
                ...(typeof params.understructure === 'string' ? { understructure: params.understructure } : {}),
                ...(typeof params.understructureSha256 === 'string' ? { understructureSha256: params.understructureSha256 } : {}),
                ...(typeof params.fit === 'number' && Number.isFinite(params.fit) ? { fit: params.fit } : {}),
              }
              : undefined
            const active = await wb.setSculptedDisplay(on, spec, Boolean(params.reload))
            return { sculptedDisplay: active }
          }
          return wb.action(act, params)
        },
      },
      {
        name: 'pick',
        description: 'Pixel-to-Source 3D DDA pick + exact GPU shader breakdown at (u, v) or over a box [u0, v0, u1, v1] with grid sampling.',
        access: 'observe',
        schema: {
          type: 'object',
          properties: {
            u: { type: 'number', minimum: 0, maximum: 1 },
            v: { type: 'number', minimum: 0, maximum: 1 },
            box: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 },
            grid: { type: 'number', minimum: 1, maximum: 8 },
          },
          additionalProperties: false,
        },
        run: (ctx, args) => {
          const wb = getWb(ctx)
          if (Array.isArray(args.box) && args.box.length === 4) {
            return wb.pick({
              box: args.box.map(Number) as [number, number, number, number],
              ...(typeof args.grid === 'number' ? { grid: args.grid } : {}),
            })
          }
          return wb.pick(
            typeof args.u === 'number' ? args.u : 0.5,
            typeof args.v === 'number' ? args.v : 0.5,
          )
        },
      },
      {
        name: 'knobs',
        description: 'Hot-swap live workbench shader uniform overrides (`patch`, `get`, `reset`) with zero reload and zero shader recompile.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['get', 'patch', 'reset'] },
            reset: { type: 'boolean' },
            patch: { type: 'object' },
          },
          additionalProperties: true,
        },
        run: async (ctx, args) => {
          const wb = getWb(ctx)
          if (args.action === 'reset' || args.reset === true) {
            return { ok: true, action: 'reset', knobs: await wb.resetKnobs() }
          }
          if (args.action === 'get') {
            return { ok: true, action: 'get', knobs: wb.getKnobs() }
          }
          const rawPatch: Record<string, unknown> = {}
          if (args.patch && typeof args.patch === 'object') {
            Object.assign(rawPatch, args.patch as Record<string, unknown>)
          }
          for (const [k, val] of Object.entries(args)) {
            if (k === 'action' || k === 'reset' || k === 'patch') continue
            rawPatch[k] = val
          }
          if (Object.keys(rawPatch).length === 0) {
            return { ok: true, action: 'get', knobs: wb.getKnobs() }
          }
          return { ok: true, action: 'patch', knobs: await wb.patchKnobs(rawPatch) }
        },
      },
      {
        name: 'status',
        description: 'Read current Asset Workbench status, environment, lighting state, registered adapters, active asset metadata, and available camera presets.',
        access: 'observe',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        run: (ctx) => {
          const wb = getWb(ctx)
          return { ...wb.status(), lightingState: wb.getLighting(), presets: wb.presets().map((p) => p.name), lightPresets: STUDIO_LIGHT_PRESETS.map((p) => p.id) }
        },
      },
    ],
  }
}
