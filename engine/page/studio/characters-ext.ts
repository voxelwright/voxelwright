// Built-in T3 Studio extension for frictionless Animated Character management (Just Add Z -> Voxelwright).
// Provides a Studio rail panel (1-click Import from Just Add Z, Equip on Player, Apply to NPCs, Clip Preview)
// and a dynamic `game_ext_character` MCP tool so agents can inspect, import, equip, and preview clips directly.
import type { AvatarController } from '../avatar-ctrl.ts'
import type { StudioCtx, StudioExtension } from './types.ts'

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text) n.textContent = text
  return n
}

const getAvatar = (ctx: StudioCtx): AvatarController | null =>
  (ctx.engine as { avatar?: AvatarController }).avatar ?? null

export function makeCharactersExtension(): StudioExtension {
  return {
    id: 'characters',
    title: 'Animated Characters',
    panels: [
      {
        id: 'characters',
        title: 'Characters',
        icon: '🧍',
        slot: 'rail',
        mount(container, ctx) {
          let alive = true
          const root = el('div', 'st-ext-box')
          const statusEl = el('div', 'st-muted', 'Drop a .glb or .chr onto the viewport, or import from Just Add Z below.')
          const activeEl = el('div', 'st-kv')
          const clipRow = el('div', 'st-row')
          const packedList = el('div', 'st-list')
          const studioList = el('div', 'st-list')

          const refresh = async () => {
            const av = getAvatar(ctx)
            if (!av) { statusEl.textContent = 'Avatar controller not ready yet.'; return }
            const st = av.status()
            const clipDesc = st.activePlayerUpperClip
              ? `${st.activePlayerClip ?? '—'} + ${st.activePlayerUpperClip}`
              : (st.activePlayerClip ?? '—')
            activeEl.textContent = st.playerAvatar
              ? `Player: ${st.playerAvatar} | Clip: ${clipDesc} | ${st.drawnInstances} inst, ${st.drawnTriangles.toLocaleString()} tris`
              : 'Player: Voxel Figure (default)'

            clipRow.replaceChildren()
            const equipped = st.loadedModels.find((m) => m.id === st.playerAvatar)
            if (equipped && equipped.clips.length) {
              const autoBtn = el('button', `st-btn${!st.override ? ' primary' : ''}`, 'Auto')
              autoBtn.onclick = () => { av.play(null); void refresh() }
              clipRow.append(autoBtn)
              for (const clip of equipped.clips) {
                const btn = el('button', `st-btn${st.override?.clip === clip ? ' primary' : ''}`, clip)
                btn.onclick = () => { av.play(clip); void refresh() }
                clipRow.append(btn)
              }
            }

            const cat = await av.list()
            if (!alive) return

            packedList.replaceChildren()
            const h1 = el('div', 'st-subhead', `Ready Characters (${cat.characters.length})`)
            packedList.append(h1)
            if (st.playerAvatar) {
              const clearBtn = el('button', 'st-btn', 'Use Default Voxel Figure')
              clearBtn.onclick = () => { av.clear(); void refresh() }
              packedList.append(clearBtn)
            }
            for (const c of cat.characters) {
              const row = el('div', 'st-row')
              const label = el('span', 'st-label', `${c.name} (${(c.bytes / 1048576).toFixed(1)} MB)`)
              const equipBtn = el('button', `st-btn${st.playerAvatar === c.name ? ' primary' : ''}`, 'Player')
              equipBtn.onclick = async () => {
                await av.use(c.url)
                if (!ctx.engine.me?.on) { ctx.engine.me?.walk(true) }
                void refresh()
              }
              const npcBtn = el('button', `st-btn${st.npcDefaultAvatar === c.name ? ' primary' : ''}`, st.npcDefaultAvatar === c.name ? 'NPCs: On' : 'NPCs')
              npcBtn.onclick = async () => {
                await av.setNpcDefault(st.npcDefaultAvatar === c.name ? null : c.url)
                void refresh()
              }
              row.append(label, equipBtn, npcBtn)
              packedList.append(row)
            }

            studioList.replaceChildren()
            const h2 = el('div', 'st-subhead', `Just Add Z Exports (${cat.justAddZExports.length})`)
            studioList.append(h2)
            for (const ex of cat.justAddZExports.slice(0, 8)) {
              const row = el('div', 'st-row')
              const label = el('span', 'st-label', `${ex.name} (${(ex.bytes / 1048576).toFixed(0)} MB)`)
              const impBtn = el('button', 'st-btn primary', 'Import & Equip')
              impBtn.onclick = async () => {
                impBtn.disabled = true
                impBtn.textContent = 'Importing…'
                try {
                  await av.importFromStudio({ file: ex.name, equip: true })
                  if (!ctx.engine.me?.on) { ctx.engine.me?.walk(true) }
                } catch (e) {
                  ctx.notice(`Import failed: ${e instanceof Error ? e.message : String(e)}`, 4000)
                }
                void refresh()
              }
              row.append(label, impBtn)
              studioList.append(row)
            }
          }

          const reloadBtn = el('button', 'st-btn', 'Refresh')
          reloadBtn.onclick = () => { void refresh() }
          const topRow = el('div', 'st-row')
          topRow.append(reloadBtn)

          root.append(statusEl, topRow, activeEl, clipRow, packedList, studioList)
          container.replaceChildren(root)
          void refresh()
          return () => { alive = false; container.replaceChildren() }
        },
      },
    ],
    gameTools: [
      {
        name: 'character',
        description: 'Inspect, import (from Just Add Z), equip on player or NPCs, or preview animation clips on skinned characters.',
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'list', 'use', 'clear', 'import', 'play', 'npcDefault'] },
            name: { type: 'string', description: 'Character slug or URL (for use / import / npcDefault).' },
            file: { type: 'string', description: 'Just Add Z export filename (for import; omit for newest).' },
            clip: { type: 'string', description: 'Animation clip name to preview (for play; omit to return to Auto).' },
            tris: { type: 'number', description: 'Target triangle budget when importing (default 16000).' },
          },
          required: ['action'],
        },
        async run(ctx, args) {
          const av = getAvatar(ctx)
          if (!av) return { ok: false, error: 'avatar controller unavailable' }
          const action = String(args.action ?? 'status')
          if (action === 'status') return { ok: true, status: av.status() }
          if (action === 'list') return { ok: true, ...(await av.list()) }
          if (action === 'clear') { av.clear(); return { ok: true, status: av.status() } }
          if (action === 'use') {
            const info = await av.use(String(args.name ?? ''))
            return { ok: true, info, status: av.status() }
          }
          if (action === 'import') {
            const info = await av.importFromStudio({
              file: typeof args.file === 'string' ? args.file : undefined,
              name: typeof args.name === 'string' ? args.name : undefined,
              tris: typeof args.tris === 'number' ? args.tris : undefined,
              equip: true,
            })
            return { ok: true, info, status: av.status() }
          }
          if (action === 'play') {
            av.play(typeof args.clip === 'string' && args.clip ? args.clip : null)
            return { ok: true, status: av.status() }
          }
          if (action === 'npcDefault') {
            const info = await av.setNpcDefault(typeof args.name === 'string' && args.name ? args.name : null)
            return { ok: true, info, status: av.status() }
          }
          return { ok: false, error: `unknown action "${action}"` }
        },
      },
    ],
  }
}
