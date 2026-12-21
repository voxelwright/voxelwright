// Keyboard bindings for built-in and sandbox actions, including the rebind modal.
import { getActiveAppHsm, type KeyEventLike } from "../../runtime/app-hsm.ts"
import { actions, formatKeyCode, type ActionId } from "../actions.ts"
import { ACTION_GROUPS, GROUP_LABELS, type TabId } from "./options.ts"
import type { RealmDom } from "./markup.ts"
import type { TabRail } from "../settings-console.ts"

export function bindKeybindings({ panel, $ }: RealmDom, rail: TabRail<TabId>) {
  // ── Key Rebinding table (CONTROLS tab, wired to actions.ts) ──
  const bindList = $<HTMLElement>('.bind-list')
  const bindStatus = $<HTMLOutputElement>('.bind-status')
  const resetAllKeysBtn = $<HTMLButtonElement>('.esc-reset-keys')
  type ListenTarget = { readonly kind: 'static'; readonly id: ActionId } | { readonly kind: 'dynamic'; readonly id: string }
  let listeningId: ListenTarget | null = null
  const capButtons = new Map<ActionId, HTMLButtonElement>()
  const rowResetButtons = new Map<ActionId, HTMLButtonElement>()
  const dynCapButtons = new Map<string, HTMLButtonElement>()
  const dynRowResetButtons = new Map<string, HTMLButtonElement>()
  let lastDynSig = ''

  const setBindStatus = (msg: string, err = false) => {
    bindStatus.value = msg
    if (err) bindStatus.dataset.err = '1'
    else delete bindStatus.dataset.err
  }

  const dynSection = document.createElement('div')
  dynSection.className = 'bind-group bind-dynamic'
  dynSection.hidden = true
  const dynHdr = document.createElement('div')
  dynHdr.className = 'bind-group-title'
  dynHdr.textContent = 'Sandbox & Rules'
  const dynRows = document.createElement('div')
  dynSection.append(dynHdr, dynRows)

  const makeBindRow = (opts: {
    id: string
    label: string
    defaultCode: string
    rebindable: boolean
    currentGlyph: string
    isDefault: boolean
    isListening: () => boolean
    onToggleListen: () => void
    onReset: () => void
    capStore: { set(btn: HTMLButtonElement): void }
    rstStore: { set(btn: HTMLButtonElement): void }
  }) => {
    const row = document.createElement('div')
    row.className = 'bind-row'
    const lbl = document.createElement('span')
    lbl.className = 'bind-lbl'
    lbl.textContent = opts.label
    const actWrap = document.createElement('div')
    actWrap.className = 'bind-acts'

    const capBtn = document.createElement('button')
    capBtn.type = 'button'
    capBtn.className = 'vx-hw-key bind-cap'
    capBtn.dataset.actionId = opts.id
    capBtn.textContent = opts.isListening() ? 'Press key…' : opts.currentGlyph
    if (!opts.rebindable) {
      capBtn.disabled = true
      capBtn.title = `${opts.label} stays fixed`
    } else {
      capBtn.title = `Click to rebind ${opts.label}`
      capBtn.addEventListener('click', opts.onToggleListen)
    }
    opts.capStore.set(capBtn)
    actWrap.append(capBtn)

    if (opts.rebindable) {
      const rstBtn = document.createElement('button')
      rstBtn.type = 'button'
      rstBtn.className = 'vx-hw-key bind-row-reset'
      rstBtn.dataset.actionId = opts.id
      rstBtn.textContent = '↺'
      rstBtn.title = `Reset ${opts.label} to ${formatKeyCode(opts.defaultCode)}`
      rstBtn.setAttribute('aria-label', `Reset ${opts.label} to default`)
      rstBtn.hidden = opts.isDefault
      rstBtn.addEventListener('click', opts.onReset)
      opts.rstStore.set(rstBtn)
      actWrap.append(rstBtn)
    }

    row.append(lbl, actWrap)
    return row
  }

  const rebuildDynamicRows = () => {
    const specs = actions.dynamicList()
    const sig = specs.map((s) => `${s.id}\0${s.label}\0${s.defaultCode}\0${s.rebindable}`).join('\n')
    if (sig === lastDynSig) return
    lastDynSig = sig
    if (listeningId?.kind === 'dynamic' && !specs.some((s) => s.id === listeningId?.id)) {
      cancelListening('')
      setBindStatus('')
    }
    const activeEl = document.activeElement
    const focusedActionId = activeEl instanceof HTMLElement && dynRows.contains(activeEl)
      ? activeEl.dataset.actionId ?? null
      : null
    const focusedReset = Boolean(activeEl instanceof HTMLElement && activeEl.classList.contains('bind-row-reset'))
    dynCapButtons.clear()
    dynRowResetButtons.clear()
    dynSection.hidden = specs.length === 0
    if (!specs.length) {
      dynRows.replaceChildren()
      return
    }
    const nodes = specs.map((spec) => makeBindRow({
      id: spec.id,
      label: spec.label,
      defaultCode: spec.defaultCode,
      rebindable: spec.rebindable,
      currentGlyph: formatKeyCode(actions.dynamicCodeOf(spec.id)),
      isDefault: actions.dynamicCodeOf(spec.id) === spec.defaultCode,
      isListening: () => listeningId?.kind === 'dynamic' && listeningId.id === spec.id,
      onToggleListen: () => {
        if (listeningId?.kind === 'dynamic' && listeningId.id === spec.id) {
          cancelListening('Rebind canceled')
          return
        }
        startListening({ kind: 'dynamic', id: spec.id }, spec.label)
      },
      onReset: () => {
        cancelListening()
        actions.resetDynamic(spec.id)
        setBindStatus(`Reset ${spec.label} to ${formatKeyCode(spec.defaultCode)}`)
      },
      capStore: { set: (btn) => dynCapButtons.set(spec.id, btn) },
      rstStore: { set: (btn) => dynRowResetButtons.set(spec.id, btn) },
    }))
    dynRows.replaceChildren(...nodes)
    if (focusedActionId) {
      const target = focusedReset ? dynRowResetButtons.get(focusedActionId) : dynCapButtons.get(focusedActionId)
      target?.focus()
    }
  }

  const syncBindingsUi = () => {
    rebuildDynamicRows()
    const hasAnyOverride =
      Object.keys(actions.overrides()).length > 0 ||
      Object.keys(actions.dynamicOverrides()).length > 0
    resetAllKeysBtn.disabled = !hasAnyOverride
    for (const spec of actions.list()) {
      const capBtn = capButtons.get(spec.id)
      const rstBtn = rowResetButtons.get(spec.id)
      if (capBtn) {
        const isListening = listeningId?.kind === 'static' && listeningId.id === spec.id
        capBtn.classList.toggle('is-on', isListening)
        capBtn.setAttribute('aria-pressed', String(isListening))
        capBtn.textContent = isListening ? 'Press key…' : actions.glyph(spec.id, 'keyboard')
      }
      if (rstBtn) {
        rstBtn.hidden = actions.codeOf(spec.id) === spec.defaultCode
      }
    }
    for (const spec of actions.dynamicList()) {
      const capBtn = dynCapButtons.get(spec.id)
      const rstBtn = dynRowResetButtons.get(spec.id)
      if (capBtn) {
        const isListening = listeningId?.kind === 'dynamic' && listeningId.id === spec.id
        capBtn.classList.toggle('is-on', isListening)
        capBtn.setAttribute('aria-pressed', String(isListening))
        capBtn.textContent = isListening ? 'Press key…' : formatKeyCode(actions.dynamicCodeOf(spec.id))
      }
      if (rstBtn) {
        rstBtn.hidden = actions.dynamicCodeOf(spec.id) === spec.defaultCode
      }
    }
  }

  let leaveRebindModal: (() => void) | null = null

  const startListening = (next: ListenTarget, label: string) => {
    listeningId = next
    leaveRebindModal ??= getActiveAppHsm().pushModal({
      id: 'settings-rebind',
      kind: 'settings-rebind',
      priority: 30,
      pausesSim: false,
      releasesPointerLock: false,
      blocksSettingsEscape: true,
      captureKeys: true,
      onKeyDown: (ev) => handleRebindKeyDown(ev),
    })
    syncBindingsUi()
    setBindStatus(`Press a key for ${label} · Esc to cancel`)
  }

  const cancelListening = (say = '') => {
    leaveRebindModal?.()
    leaveRebindModal = null
    if (listeningId === null) return
    const prevBtn = listeningId.kind === 'static'
      ? capButtons.get(listeningId.id)
      : dynCapButtons.get(listeningId.id)
    listeningId = null
    syncBindingsUi()
    if (say) setBindStatus(say)
    if (prevBtn && !panel.hidden && rail.active === 'controls') prevBtn.focus()
  }

  for (const group of ACTION_GROUPS) {
    const specs = actions.list().filter((s) => s.group === group)
    if (!specs.length) continue
    const wrap = document.createElement('div')
    wrap.className = 'bind-group'
    const hdr = document.createElement('div')
    hdr.className = 'bind-group-title'
    hdr.textContent = GROUP_LABELS[group]
    wrap.append(hdr)
    for (const spec of specs) {
      wrap.append(makeBindRow({
        id: spec.id,
        label: spec.label,
        defaultCode: spec.defaultCode,
        rebindable: spec.rebindable,
        currentGlyph: actions.glyph(spec.id, 'keyboard'),
        isDefault: actions.codeOf(spec.id) === spec.defaultCode,
        isListening: () => listeningId?.kind === 'static' && listeningId.id === spec.id,
        onToggleListen: () => {
          if (listeningId?.kind === 'static' && listeningId.id === spec.id) {
            cancelListening('Rebind canceled')
            return
          }
          startListening({ kind: 'static', id: spec.id }, spec.label)
        },
        onReset: () => {
          cancelListening()
          actions.reset(spec.id)
          setBindStatus(`Reset ${spec.label} to ${formatKeyCode(spec.defaultCode)}`)
        },
        capStore: { set: (btn) => capButtons.set(spec.id, btn) },
        rstStore: { set: (btn) => rowResetButtons.set(spec.id, btn) },
      }))
    }
    bindList.append(wrap)
  }
  bindList.append(dynSection)

  resetAllKeysBtn.addEventListener('click', () => {
    cancelListening()
    actions.reset()
    actions.resetDynamic()
    setBindStatus('All key bindings restored to defaults')
  })
  actions.onChange(syncBindingsUi)
  syncBindingsUi()

  // Capture-phase keydown for live key rebinding routed via AppHsm (#1493): Esc cancels listening WITHOUT closing Settings.
  const handleRebindKeyDown = (ev: KeyEventLike): boolean => {
    const e = ev as unknown as KeyboardEvent
    if (listeningId === null || panel.hidden) return false
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    if (e.code === 'Escape' || e.key === 'Escape') {
      cancelListening('Rebind canceled')
      return true
    }
    const target = listeningId
    if (target.kind === 'static') {
      const resRebind = actions.rebind(target.id, e.code)
      if (resRebind.ok) {
        const targetSpec = actions.spec(target.id)
        const capBtn = capButtons.get(target.id)
        listeningId = null
        leaveRebindModal?.()
        leaveRebindModal = null
        syncBindingsUi()
        if (resRebind.swappedWith) {
          const swappedSpec = actions.spec(resRebind.swappedWith)
          setBindStatus(`Bound ${targetSpec.label} to ${formatKeyCode(e.code)} · swapped with ${swappedSpec.label}`)
        } else {
          setBindStatus(`Bound ${targetSpec.label} to ${formatKeyCode(e.code)}`)
        }
        capBtn?.focus()
      } else {
        setBindStatus(resRebind.reason ?? 'That key cannot be bound', true)
      }
      return true
    }
    const dynSpecs = actions.dynamicList()
    const targetSpec = dynSpecs.find((s) => s.id === target.id)
    const resRebind = actions.rebindDynamic(target.id, e.code)
    if (resRebind.ok) {
      const capBtn = dynCapButtons.get(target.id)
      listeningId = null
      leaveRebindModal?.()
      leaveRebindModal = null
      syncBindingsUi()
      if (resRebind.swappedWith) {
        const swappedSpec = dynSpecs.find((s) => s.id === resRebind.swappedWith)
        setBindStatus(`Bound ${targetSpec?.label ?? target.id} to ${formatKeyCode(e.code)} · swapped with ${swappedSpec?.label ?? resRebind.swappedWith}`)
      } else {
        setBindStatus(`Bound ${targetSpec?.label ?? target.id} to ${formatKeyCode(e.code)}`)
      }
      capBtn?.focus()
    } else {
      setBindStatus(resRebind.reason ?? 'That key cannot be bound', true)
    }
    return true
  }
  addEventListener('blur', () => { if (listeningId !== null) cancelListening() })
  return { cancelListening, get listening() { return listeningId !== null } }
}
