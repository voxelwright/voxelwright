// Frictionless in-game feedback & bug reporter (#64).
// Zero visible DOM while closed (strictly obeying game-hud / sf-hud.mjs clear-body rules).
// Opens via F8, the Settings panel "Report bug" button, or `/bug <note>` typed directly in the ask bar.
// Immediately freeze-captures the WebGPU canvas (canvas only — never HTML DOM/API keys), crosshair pick,
// and the last 30 s black-box trace before the user even finishes typing.
import { actions } from './actions.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import type { FeedbackPayload, Recorder } from './recorder.ts'

export interface FeedbackUi {
  open(prefill?: string): Promise<void>
  close(): void
  submit(message: string, category?: string, pin?: readonly [number, number] | null): Promise<{ sent: boolean; queued?: boolean; id?: string; payload: FeedbackPayload }>
  readonly isOpen: boolean
}

const CATEGORIES = [
  ['spot', 'This spot looks wrong'],
  ['bug', 'Bug / glitch'],
  ['feature', 'Request a place / feature'],
] as const

const STYLE = /* css */ `
[data-panel="feedback"] { position: fixed; inset: 0; z-index: 40; display: grid; place-items: center; padding: 16px; background: rgba(8, 11, 16, 0.56); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); pointer-events: auto; font: 400 14px/1.4 -apple-system, system-ui, sans-serif; color: #eef2f7; }
[data-panel="feedback"][hidden] { display: none !important; }
[data-panel="feedback"] * { box-sizing: border-box; }
[data-panel="feedback"] .fb-card { width: min(520px, calc(100vw - 28px)); max-height: calc(100vh - 32px); overflow: auto; overscroll-behavior: contain; padding: 16px 18px 18px; border-radius: 6px; background: rgba(18, 24, 34, 0.96); border: 1.5px solid rgba(110, 138, 180, 0.48); box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55); display: grid; gap: 10px; }
[data-panel="feedback"] .fb-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
[data-panel="feedback"] h2 { margin: 0; font: 700 15px/1.2 -apple-system, system-ui, sans-serif; letter-spacing: 0.02em; }
[data-panel="feedback"] .fb-hint { margin: 0; font-size: 12px; color: #9eb0c7; }
[data-panel="feedback"] .fb-shot-wrap { position: relative; border-radius: 4px; overflow: hidden; border: 1px solid rgba(255, 255, 255, 0.14); background: #0b0e14; cursor: crosshair; aspect-ratio: 16 / 9; display: grid; place-items: center; }
[data-panel="feedback"] .fb-shot { width: 100%; height: 100%; object-fit: contain; display: block; }
[data-panel="feedback"] .fb-shot[hidden] { display: none; }
[data-panel="feedback"] .fb-pin { position: absolute; width: 18px; height: 18px; margin: -9px 0 0 -9px; border-radius: 50%; border: 2px solid #fff600; box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.7); pointer-events: none; }
[data-panel="feedback"] .fb-shot-cap { position: absolute; left: 8px; bottom: 8px; padding: 3px 7px; border-radius: 3px; background: rgba(10, 14, 20, 0.78); font: 500 11px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; color: #d8e2ef; pointer-events: none; }
[data-panel="feedback"] .fb-quick-send { position: absolute; right: 8px; bottom: 8px; padding: 5px 10px; border-radius: 4px; border: 1px solid rgba(255, 246, 0, 0.65); background: #2154e4; color: #fff; font: 600 12px/1.2 -apple-system, system-ui, sans-serif; cursor: pointer; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45); }
[data-panel="feedback"] .fb-quick-send[hidden] { display: none; }
[data-panel="feedback"] .fb-cats { display: flex; flex-wrap: wrap; gap: 6px; }
[data-panel="feedback"] .fb-cats button { border: 1px solid rgba(130, 158, 198, 0.35); border-radius: 4px; padding: 6px 10px; background: rgba(255, 255, 255, 0.06); color: #dce4ee; font: 500 12px/1.2 -apple-system, system-ui, sans-serif; cursor: pointer; }
[data-panel="feedback"] .fb-cats button.on { background: #2154e4; border-color: #6ea2ff; color: #fff; }
[data-panel="feedback"] input.fb-text { width: 100%; padding: 10px 12px; border-radius: 4px; border: 1.5px solid rgba(120, 152, 198, 0.5); background: #0e131c; color: #f4f7fb; font: 500 16px/1.3 -apple-system, system-ui, sans-serif; outline: none; user-select: text; -webkit-user-select: text; }
@media (prefers-reduced-transparency: reduce) {
  [data-panel="feedback"] { background: rgba(10, 13, 18, 0.92); backdrop-filter: none; -webkit-backdrop-filter: none; }
  [data-panel="feedback"] .fb-card { background: #141922; }
}
[data-panel="feedback"] input.fb-text:focus { border-color: #4e9aff; }
[data-panel="feedback"] .fb-meta { font: 400 11.5px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace; color: #9ab0ca; overflow-wrap: anywhere; }
[data-panel="feedback"] .fb-row { display: flex; justify-content: flex-end; align-items: center; gap: 8px; flex-wrap: wrap; }
[data-panel="feedback"] .fb-row button { min-height: 36px; padding: 7px 14px; border-radius: 4px; border: 0; background: rgba(255, 255, 255, 0.12); color: #eef2f7; font: 600 13px/1 -apple-system, system-ui, sans-serif; cursor: pointer; }
[data-panel="feedback"] .fb-row button.go { background: #2154e4; color: #fff; }
[data-panel="feedback"] .fb-row button:disabled { opacity: 0.5; cursor: default; }
[data-panel="feedback"] .fb-status { margin: 0; font-size: 12.5px; color: #f6b26b; }
`

/**
 * Maps a click inside an `object-fit: contain` image box to normalized `[u, v]` image coordinates (0..1) and
 * overlay percentages `(leftPct, topPct)` inside the box, so portrait screenshots never misplace pins (#394).
 */
export function imagePinFromClick(
  box: { left: number; top: number; width: number; height: number },
  natural: { width: number; height: number },
  clientX: number,
  clientY: number,
): { u: number; v: number; leftPct: number; topPct: number } | null {
  if (box.width <= 0 || box.height <= 0) return null
  let drawnW = box.width, drawnH = box.height, offX = 0, offY = 0
  if (natural.width > 0 && natural.height > 0) {
    const scale = Math.min(box.width / natural.width, box.height / natural.height)
    drawnW = natural.width * scale
    drawnH = natural.height * scale
    offX = (box.width - drawnW) / 2
    offY = (box.height - drawnH) / 2
  }
  if (drawnW <= 0 || drawnH <= 0) return null
  const u = Math.max(0, Math.min(1, (clientX - box.left - offX) / drawnW))
  const v = Math.max(0, Math.min(1, (clientY - box.top - offY) / drawnH))
  return {
    u: Math.round(u * 1000) / 1000,
    v: Math.round(v * 1000) / 1000,
    leftPct: ((offX + u * drawnW) / box.width) * 100,
    topPct: ((offY + v * drawnH) / box.height) * 100,
  }
}

const downloadJson = (filename: string, data: unknown) => {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}

export function feedbackUi(o: { hud: Hud; input: Input; recorder: Recorder }): FeedbackUi {
  const panel = o.hud.panel('feedback')
  panel.hidden = true
  const style = document.createElement('style')
  style.textContent = STYLE
  document.head.append(style)

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
    const e = document.createElement(tag)
    if (cls) e.className = cls
    if (text) e.textContent = text
    return e
  }

  const card = el('div', 'fb-card')
  card.setAttribute('role', 'dialog')
  card.setAttribute('aria-modal', 'true')
  card.setAttribute('aria-label', 'Report an issue')

  const head = el('div', 'fb-head')
  const hintEl = el('span', 'fb-hint', `${actions.glyph('feedback', 'keyboard')} · canvas + last 30 s captured`)
  head.append(el('h2', '', 'Report what looks off'), hintEl)

  const shotWrap = el('div', 'fb-shot-wrap')
  const shotImg = el('img', 'fb-shot')
  shotImg.alt = 'Frozen game frame'
  const pinDot = el('span', 'fb-pin')
  pinDot.hidden = true
  const shotCap = el('span', 'fb-shot-cap', 'Click image to point at a spot')
  const quickSendBtn = el('button', 'fb-quick-send', 'Send pin')
  quickSendBtn.type = 'button'
  quickSendBtn.hidden = true
  shotWrap.append(shotImg, pinDot, shotCap, quickSendBtn)

  const catsRow = el('div', 'fb-cats')
  catsRow.setAttribute('role', 'group')
  catsRow.setAttribute('aria-label', 'Report type')
  const catButtons = new Map<string, HTMLButtonElement>()
  let selectedCat = ''
  const labelForCat = (cat: string) => CATEGORIES.find(([id]) => id === cat)?.[1] ?? ''
  const syncSendLabel = () => {
    if (busy) return
    sendBtn.textContent = pin ? 'Send pin' : selectedCat === 'feature' ? 'Send request' : 'Send report'
    quickSendBtn.textContent = selectedCat ? `Send: ${labelForCat(selectedCat)}` : 'Send pin'
  }
  for (const [id, label] of CATEGORIES) {
    const b = el('button', '', label)
    b.type = 'button'
    b.setAttribute('aria-pressed', 'false')
    b.addEventListener('click', () => {
      selectedCat = selectedCat === id ? '' : id
      for (const [k, btn] of catButtons) {
        const on = k === selectedCat
        btn.classList.toggle('on', on)
        btn.setAttribute('aria-pressed', on ? 'true' : 'false')
      }
      statusLine.hidden = true
      syncSendLabel()
    })
    catButtons.set(id, b)
    catsRow.append(b)
  }

  const textIn = el('input', 'fb-text')
  textIn.type = 'text'
  textIn.maxLength = 2000
  textIn.placeholder = 'Optional note (e.g. floating wall · car clipped curb · add Ferry Building)'
  textIn.setAttribute('aria-label', 'Optional note')

  const metaLine = el('div', 'fb-meta')
  const statusLine = el('p', 'fb-status')
  statusLine.hidden = true

  const actionRow = el('div', 'fb-row')
  const dlBtn = el('button', '', 'Download .json')
  dlBtn.type = 'button'
  dlBtn.hidden = true
  const cancelBtn = el('button', '', 'Cancel')
  cancelBtn.type = 'button'
  const sendBtn = el('button', 'go', 'Send report')
  sendBtn.type = 'button'
  actionRow.append(dlBtn, cancelBtn, sendBtn)

  card.append(head, shotWrap, catsRow, textIn, metaLine, statusLine, actionRow)
  panel.append(card)

  let leave: (() => void) | null = null
  let frozen: FeedbackPayload | null = null
  let pin: [number, number] | null = null
  let busy = false
  let openToken = 0
  let pendingCapture: Promise<void> | null = null
  // Keep typed text & selected category across backdrop clicks / Escape / Cancel (#384); clear only on send or download.
  let draftText = ''
  let draftCat = ''

  const syncCatButtons = () => {
    for (const [k, btn] of catButtons) {
      const on = k === selectedCat
      btn.classList.toggle('on', on)
      btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    }
    syncSendLabel()
  }

  const clearDraft = () => {
    draftText = ''
    draftCat = ''
    selectedCat = ''
    syncCatButtons()
    textIn.value = ''
  }

  const close = (opts?: { discardDraft?: boolean }) => {
    openToken++
    pendingCapture = null
    if (!opts?.discardDraft && !panel.hidden) {
      draftText = textIn.value
      draftCat = selectedCat
    }
    if (!leave && panel.hidden) return
    if (document.activeElement instanceof HTMLElement && panel.contains(document.activeElement)) {
      document.activeElement.blur()
    }
    panel.hidden = true
    leave?.()
    leave = null
    frozen = null
    pin = null
    pinDot.hidden = true
    quickSendBtn.hidden = true
    if (opts?.discardDraft) clearDraft()
    statusLine.hidden = true
    dlBtn.hidden = true
    busy = false
    sendBtn.disabled = false
    syncSendLabel()
  }

  const updateMeta = () => {
    if (!frozen) { metaLine.textContent = ''; return }
    const parts: string[] = []
    const last = frozen.keyframes[frozen.keyframes.length - 1]
    if (last) parts.push(`pos ${last.pose[0]}, ${last.pose[1]}, ${last.pose[2]} m (${last.mode})`)
    if (frozen.pick?.geo?.tile) parts.push(`tile ${frozen.pick.geo.tile}`)
    if (frozen.pick?.geo?.latLon) parts.push(`${frozen.pick.geo.latLon[0]}, ${frozen.pick.geo.latLon[1]}`)
    if (frozen.pick?.geo?.street) parts.push(frozen.pick.geo.street)
    if (frozen.pick?.nearVehicle) parts.push(`near ${frozen.pick.nearVehicle.name}`)
    parts.push(`${frozen.keyframes.length} frames · ${frozen.anomalies.length} anomalies`)
    if (frozen.previousCrash) parts.push('includes previous crash')
    metaLine.textContent = parts.join(' · ')
  }

  const showDownloadFallback = (payload: FeedbackPayload, reason: string) => {
    statusLine.textContent = reason
    statusLine.hidden = false
    dlBtn.hidden = false
    dlBtn.onclick = () => {
      downloadJson(`feedback-${payload.sessionId}.json`, payload)
      close({ discardDraft: true })
      o.hud.notice('Feedback bundle downloaded', 3500)
    }
  }

  quickSendBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    void doSend()
  })

  shotWrap.addEventListener('click', (e) => {
    const r = shotWrap.getBoundingClientRect()
    const mapped = imagePinFromClick(
      r,
      { width: shotImg.naturalWidth, height: shotImg.naturalHeight },
      e.clientX,
      e.clientY,
    )
    if (!mapped) return
    pin = [mapped.u, mapped.v]
    pinDot.style.left = `${mapped.leftPct}%`
    pinDot.style.top = `${mapped.topPct}%`
    pinDot.hidden = false
    quickSendBtn.hidden = false
    statusLine.hidden = true
    shotCap.textContent = `Pinned (${Math.round(mapped.u * 100)}%, ${Math.round(mapped.v * 100)}%)`
    syncSendLabel()
    void o.recorder.pickAt(pin).then((picked) => {
      if (frozen && picked) { frozen.pick = picked; updateMeta() }
    })
  })

  const showCaptured = (payload: FeedbackPayload, prefill = '', offlineReason = '') => {
    frozen = payload
    pin = null
    pinDot.hidden = true
    quickSendBtn.hidden = true
    shotCap.textContent = 'Click image to point at a spot'
    if (frozen.screenshot) {
      shotImg.src = frozen.screenshot
      shotImg.hidden = false
      shotWrap.hidden = false
    } else {
      shotImg.hidden = true
      shotWrap.hidden = true
    }
    leave?.()
    leave = o.input.push({ name: 'feedback', solid: true, text: true })
    panel.hidden = false
    statusLine.hidden = true
    dlBtn.hidden = true
    if (prefill) {
      textIn.value = prefill
      selectedCat = payload.feedback?.category ?? draftCat
    } else {
      textIn.value = draftText
      selectedCat = draftCat
    }
    syncCatButtons()
    updateMeta()
    if (offlineReason) showDownloadFallback(payload, offlineReason)
    textIn.focus()
  }

  const open = (prefill = ''): Promise<void> => {
    if (!panel.hidden) {
      if (prefill) textIn.value = prefill
      textIn.focus()
      return pendingCapture ?? Promise.resolve()
    }
    const token = ++openToken
    // Open the modal synchronously with an immediate black-box snapshot, then attach canvas + pick without stalling UI (#707).
    const syncTrace = o.recorder.snapshotSync({ reason: 'feedback', voxelBox: true })
    frozen = {
      ...syncTrace,
      kind: 'feedback',
      feedback: { message: '' },
      screenshot: null,
    }
    pin = null
    pinDot.hidden = true
    quickSendBtn.hidden = true
    shotImg.removeAttribute('src')
    shotImg.hidden = true
    shotWrap.hidden = false
    shotCap.textContent = 'Capturing frame…'

    leave?.()
    leave = o.input.push({ name: 'feedback', solid: true, text: true })
    panel.hidden = false
    statusLine.hidden = true
    dlBtn.hidden = true
    if (prefill) {
      textIn.value = prefill
      selectedCat = draftCat
    } else {
      textIn.value = draftText
      selectedCat = draftCat
    }
    syncCatButtons()
    updateMeta()
    textIn.focus()

    pendingCapture = Promise.all([
      o.recorder.captureCanvas(960),
      o.recorder.pickAt(null),
    ]).then(([shot, centerPick]) => {
      if (token !== openToken || panel.hidden || !frozen) return
      frozen.screenshot = shot
      if (!pin && centerPick) frozen.pick = centerPick
      if (shot) {
        shotImg.src = shot
        shotImg.hidden = false
        shotWrap.hidden = false
        if (!pin) shotCap.textContent = 'Click image to point at a spot'
      } else {
        shotImg.hidden = true
        shotWrap.hidden = true
      }
      updateMeta()
    }).catch(() => {
      if (token !== openToken || panel.hidden) return
      if (!shotImg.getAttribute('src')) shotWrap.hidden = true
    })
    return pendingCapture
  }

  const doSend = async () => {
    if (busy || !frozen) return
    const rawMsg = textIn.value.trim()
    if (!rawMsg && !selectedCat && !pin) {
      statusLine.textContent = 'Click a spot, pick a tag, or write a short note.'
      statusLine.hidden = false
      textIn.focus()
      return
    }
    busy = true
    sendBtn.disabled = true
    quickSendBtn.disabled = true
    sendBtn.textContent = 'Sending…'
    statusLine.hidden = true

    if (pendingCapture) {
      await Promise.race([pendingCapture, new Promise<void>((r) => setTimeout(r, 1500))])
    }
    if (!frozen) {
      busy = false
      sendBtn.disabled = false
      quickSendBtn.disabled = false
      syncSendLabel()
      return
    }

    const effectiveCat = selectedCat || (pin ? 'spot' : '')
    const effectiveMsg = rawMsg || labelForCat(effectiveCat) || 'Pinned spot'
    const payload: FeedbackPayload = {
      ...frozen,
      feedback: {
        message: effectiveMsg.slice(0, 2000),
        ...(effectiveCat ? { category: effectiveCat } : {}),
        ...(pin ? { pin } : {}),
      },
    }
    try {
      const res = await o.recorder.submitFeedback(payload)
      if (res.sent) {
        close({ discardDraft: true })
        o.hud.notice(`Feedback saved${res.id ? ` (${res.id})` : ''}`, 4500)
        return
      }
      const msg = o.recorder.feedbackEndpoint === null
        ? 'This host does not accept feedback reports yet. Download the trace bundle to keep or replay locally.'
        : res.queued
          ? 'Saved offline — will retry automatically when back online. You can also download the trace bundle.'
          : `Could not send report (${res.error ?? 'offline'}). Download the trace bundle to replay locally.`
      showDownloadFallback(payload, msg)
    } finally {
      busy = false
      sendBtn.disabled = false
      quickSendBtn.disabled = false
      syncSendLabel()
    }
  }

  cancelBtn.addEventListener('click', () => close())
  sendBtn.addEventListener('click', () => void doSend())
  panel.addEventListener('click', (e) => { if (e.target === panel) close() })
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close() }
    else if (e.key === 'Enter' && !e.isComposing && e.target !== cancelBtn && e.target !== dlBtn) {
      if (e.target === textIn || pin || selectedCat) {
        e.preventDefault()
        void doSend()
      }
    }
  })

  // Feedback shortcut opens anywhere (synced to actions.codeOf('feedback'), default F8).
  const onFeedbackKey = (e: KeyboardEvent) => {
    e.preventDefault()
    if (e.repeat) return true
    if (panel.hidden) void open()
    else close()
    return true
  }
  let boundFeedbackCode = ''
  let unbindFeedbackKey: (() => void) | null = null
  const syncFeedbackKey = () => {
    hintEl.textContent = `${actions.glyph('feedback', 'keyboard')} · canvas + last 30 s captured`
    const next = actions.codeOf('feedback')
    if (next === boundFeedbackCode) return
    unbindFeedbackKey?.()
    unbindFeedbackKey = null
    boundFeedbackCode = next
    if (next) unbindFeedbackKey = o.input.always(next, onFeedbackKey) ?? null
  }
  syncFeedbackKey()
  actions.onChange(syncFeedbackKey)

  // One-line `/bug <message>` or `/feedback <message>` right in the existing ask bar!
  const BUG_CMD = /^\/(?:bug|feedback|report)\b(.*)$/i
  o.hud.line.take((ask, dry) => {
    if (ask.picture || ask.link || !ask.wish) return false
    const m = BUG_CMD.exec(ask.wish.trim())
    if (!m) return false
    if (dry) return true
    const note = m[1].trim()
    if (!note) { void open(); return true }
    void o.recorder.report(note, { screenshot: true, submit: true }).then((r) => {
      if (r.sent) {
        o.hud.notice(`Feedback saved${r.id ? ` (${r.id})` : ''}`, 4500)
      } else {
        // Never discard an unsent /bug report: open the dialog with the captured bundle & Download button (#394).
        const reason = o.recorder.feedbackEndpoint === null
          ? 'This host does not accept feedback reports yet. Download the trace bundle below so your report is not lost.'
          : r.queued
            ? 'Saved offline — will retry automatically when back online. You can also download the trace bundle below.'
            : `Could not send report (${r.error ?? 'offline'}). Download the trace bundle below so your report is not lost.`
        showCaptured(r.payload, note, reason)
      }
    })
    return true
  }, 'Report')

  return {
    open,
    close,
    async submit(message, category, submitPin) {
      const r = await o.recorder.report(message, { category, pin: submitPin ?? null, screenshot: true, submit: true })
      return { sent: r.sent, queued: r.queued, id: r.id, payload: r.payload }
    },
    get isOpen() { return !panel.hidden },
  }
}
