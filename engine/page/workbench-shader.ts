// One Workbench body, one material history. Only accepted GPU drafts advance it.
import { checkPanel, describeLock, inspectBudget, panelImage, renderPanel, selectRegion, type Frame, type Region } from './shader-comparison.ts'
import { budgetVerdict } from '../shader/budget.ts'
import type { ImageEffect } from '../shader/effect.ts'
import type { StudioCtx } from './studio/types.ts'
import { materialLibrary, type MaterialChange } from '../shader/material.ts'
import { shaderBundle } from '../shader/bundle.ts'
import { compileShader } from '../shader/compile.ts'
import type { Span } from '../shader/types.ts'
import type { AssetWorkbench } from './workbench.ts'
import { hexToLinearRgb, linearRgbToHex } from './studio/workbench-presets.ts'

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}
const row = (...children: HTMLElement[]) => {
  const node = element('div', 'st-row')
  node.append(...children)
  return node
}
const label = (name: string) => name.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase())
const color = (value: readonly number[]) => linearRgbToHex([value[0], value[1], value[2]])

export function shaderEditor(wb: AssetWorkbench, ctx: StudioCtx, device: () => GPUDevice) {
  const library = materialLibrary(localStorage)
  type Session = ReturnType<typeof library.create>
  const root = element('section', 'st-card st-shader')
  const status = element('div', 'st-muted')
  status.setAttribute('role', 'status')
  const content = element('div', 'st-list')
  const header = element('div', 'st-card-title', 'Body paint')
  const sessions = new Map<string, Session>()
  const recovery = new Map<string, string>()
  const slot = (name: string) => recovery.get(name) ?? 'body-' + name
  const locks = new WeakMap<Session, Region>()
  let comparison: AbortController | undefined
  let session: Session | undefined
  let mesh = '', selected = 'paint_tint', view = 'Controls'
  const busy = (on: boolean) => { root.ariaBusy = String(on) }
  let live: string | null = null
  const message = (text: string, error = false) => {
    status.textContent = text
    status.className = error ? 'st-err' : 'st-muted'
    if (error) status.scrollIntoView({ block: 'nearest' })
  }
  const fail = (error: unknown) => message(error instanceof Error ? error.message : String(error), true)
  const button = (text: string, action: () => void | Promise<void>, active = false) => {
    const b = element('button', 'st-btn' + (active ? ' primary' : ''), text)
    if (active) b.setAttribute('aria-pressed', 'true')
    b.onclick = async () => {
      if (root.ariaBusy === 'true') return
      try { await action() } catch (e) { fail(e) }
    }
    return b
  }
  function current() {
    if (!mesh || !wb.getHuskDisplay?.() || wb.getHuskName?.() !== mesh || wb.materialRevision?.() !== live) {
      throw Error('Surface changed. Select the body again.')
    }
  }
  async function preview(after: Session['current'], revision: string, instance: string) {
    const result = await wb.previewMaterial!({ material: after, revision, instance })
    if (result.status === 'error') {
      const { span, message } = result.diagnostics[0]
      throw Error(`Line ${span.start.line} · ${message}`)
    }
    if (result.status !== 'applied' || wb.getHuskName?.() !== instance || !wb.getHuskDisplay?.() ||
        wb.materialRevision?.() !== revision) throw Error('Surface changed. Select the body again.')
    live = revision
  }
  async function open(reopen = false) {
    const name = wb.getHuskName?.()
    if (!name || !wb.getHuskDisplay?.()) throw Error('Show a mesh car in Workbench first.')
    busy(true)
    try {
      let next = reopen ? library.reopen(slot(name)) : sessions.get(name)
      while (!next && library.has(slot(name))) {
        try { next = library.reopen(slot(name)) }
        catch {
          // Preserve damaged bytes. New work goes in a separate local slot.
          recovery.set(name, 'recovery:' + slot(name))
        }
      }
      if (!next) {
        const files = await Promise.all(['body-coat.vxshader', 'curves.vxshader'].map(async file => {
          const response = await fetch('/shader/examples/' + file)
          if (!response.ok) throw Error('Body paint source unavailable')
          return [file, await response.text()] as const
        }))
        const bundle = shaderBundle(new Map(files)).compile('body-coat.vxshader')
        if (!bundle.ok) throw Error(bundle.diagnostics[0].message)
        next = library.create(slot(name), { source: bundle.standalone, protectedTargets: [], resources: {}, instances: { [name]: {} } })
      }
      if (wb.getHuskName?.() !== name || !wb.getHuskDisplay?.()) throw Error('Surface changed during selection')
      await preview(next.current, next.revision, name)
      mesh = name
      sessions.set(name, next)
      session = next
      clear.hidden = false
      header.textContent = label(name) + (recovery.has(name) ? ' / Recovery copy' : ' / Body paint')
      render(next)
      if (recovery.has(name)) message('Original save unreadable. Working in a separate recovery copy.')
      else message(reopen ? 'Reopened local save' : 'Live preview')
    } finally { busy(false) }
  }
  const select = button('Select body', () => open())
  const clear = button('Clear preview', () => {
    current()
    comparison?.abort()
    wb.cancelMaterial?.(true)
    content.replaceChildren()
    session = undefined
    clear.hidden = true
    message('Original paint · Select body to resume your edits')
  })
  clear.hidden = true
  const heading = row(header, select, clear)
  heading.classList.add('st-space')
  root.append(heading, status, content)
  message('Show a mesh car in Workbench, then select its body paint.')

  // The effect is its own saved shader. Opening it never replaces the paint
  // document, and recording a radius change never edits the selected mesh.
  let blur: { definition: ImageEffect; doc: Session } | undefined
  let blurSlot = 'panel-blur'
  let budget = '0.50'
  async function openBlur(reopen = false) {
    current()
    busy(true)
    try {
      if (!blur) {
        const files = await Promise.all(['blur.json', 'blur.vxshader'].map(async name => {
          const response = await fetch('/shader/examples/' + name)
          if (!response.ok) throw Error('Blur example unavailable')
          return response.text()
        }))
        let doc: Session | undefined
        while (!doc && library.has(blurSlot)) {
          try { doc = library.reopen(blurSlot) }
          catch { blurSlot = 'recovery:' + blurSlot }
        }
        doc ??= library.create(blurSlot, { source: files[1], protectedTargets: [{ kind: 'layer', name: 'average' }],
            instances: { panel: {} }, resources: {} })
        blur = { definition: JSON.parse(files[0]), doc }
      } else if (reopen) blur.doc = library.reopen(blurSlot)
      current()
      view = 'Blur'
      render(session!)
    } finally { busy(false) }
  }

  function budgetView(body: HTMLElement, paint: Session, change: (edit: MaterialChange) => Promise<void>) {
    const effect = view === 'Blur' ? blur : undefined
    const doc = effect?.doc ?? paint
    const base = doc.revision, paintRevision = paint.revision
    const controller = new AbortController()
    comparison = controller
    const { signal } = controller
    const gpu = device()
    const lock = effect ? undefined : locks.get(paint)
    const valid = () => {
      signal.throwIfAborted()
      current()
      if (device() !== gpu || session !== paint || paint.revision !== paintRevision || doc.revision !== base ||
          !content.contains(body)) throw Error('Comparison expired. Measure again.')
    }
    const approved = doc.current
    const options = effect && { definition: effect.definition, paint: paint.current }
    const radius = effect && doc.program.ir.params[0].defaultValue
    const size = radius?.kind === 'scalar' ? radius.value : 0
    const title = effect ? 'Blur · ' + size + ' px radius' : label(selected) + ' · Albedo'
    const limit = element('input', 'st-input')
    limit.type = 'number'
    limit.min = '0'
    limit.step = 'any'
    limit.value = budget
    limit.style.cssText = 'width:86px;font-size:16px;color-scheme:dark'
    limit.setAttribute('aria-label', 'GPU budget in ms')
    const brief = element('input', 'st-input')
    brief.style.fontSize = '16px'
    brief.setAttribute('aria-label', 'Shader request')
    brief.placeholder = effect ? 'Try a tighter blur…' : 'Describe a change to the paint…'
    const poses = row()
    poses.style.marginLeft = 'auto'
    const cards = element('div', 'st-list')
    const verdict = element('div')
    verdict.setAttribute('aria-live', 'polite')
    let report: Awaited<ReturnType<typeof inspectBudget>> | undefined
    let edit: MaterialChange | undefined
    let saving = false
    let lockHint = ''
    function assess() {
      budget = limit.value
      if (!report || !edit) return
      const rejection = report.unsupported ?? budgetVerdict(report.cost, limit.valueAsNumber, saving)
      apply.disabled = !!rejection
      verdict.textContent = rejection ?? (report.cost?.cheaper ? 'Within budget · Consistently faster' : 'Within budget · No proven saving')
      verdict.className = rejection ? 'st-err' : ''
    }
    limit.oninput = assess
    const apply = button('Apply', () => {
      valid()
      assess()
      if (!edit || apply.disabled) return
      if (!effect) return change(edit)
      doc.draft(base, edit).apply()
      render(paint)
    })
    apply.disabled = true
    function show(result: Awaited<ReturnType<typeof inspectBudget>>, proposed?: string) {
      const pair = element('div', 'st-variations')
      const detail = element('div', 'st-muted')
      function display(index: number) {
        const pose = result.poses[index]
        pair.replaceChildren()
        for (const [i, build] of result.build.entries()) {
          const card = element('div', 'st-list')
          const warm = result.cost?.median[i]
          const image = panelImage({ lit: pose.images[i] })
          const frame = element('div')
          frame.style.position = 'relative'
          image.style.display = 'block'
          frame.append(image)
          if (lock) {
            // Keep the outline separate from the displayed shader bytes.
            const outline = element('span', 'st-lock')
            outline.style.cssText = `position:absolute;border:1px solid white;pointer-events:none;
              inset:${100*lock.top/image.height}% ${100-100*lock.right/image.width}% ${100-100*lock.bottom/image.height}% ${100*lock.left/image.width}%`
            frame.append(outline)
          }
          card.append(element('strong', '', i ? 'Proposed' : 'Approved'), frame,
            element('span', 'st-muted', 'Cold build ' + build.toFixed(2) + ' ms'))
          if (proposed) card.append(element('span', '', warm ? 'Warm GPU ' + warm.toFixed(4) + ' ms' : 'Warm GPU unavailable'))
          pair.append(card)
        }
        if (proposed) detail.textContent = pose.changed.toLocaleString() + ' pixels changed · Peak ' + pose.peak +
          '/255 · ' + pose.protectedCount.toLocaleString() + ' locked pixels intact'
        for (const [i, b] of [...poses.querySelectorAll('button')].entries()) {
          b.classList.toggle('primary', i === index)
          b.setAttribute('aria-pressed', String(i === index))
        }
      }
      poses.append(button('Front', () => display(0)), button('Tilt', () => display(1)), button('Relight', () => display(2)))
      display(0)
      cards.replaceChildren(pair, detail)
      if (proposed) {
        const note = element('details')
        note.append(element('summary', '', effect ? 'Proposed radius · ' + proposed + ' px' : 'Proposed albedo expression'),
          element('pre', 'st-mono', proposed))
        cards.append(note)
        if (result.cost) cards.append(element('div', 'st-muted', 'Front · Median of 16 pairs · Faster in ' + result.cost.wins + '/16'))
      }
    }
    async function request() {
      const conversation = ctx.conversation
      const { bridgeUrl, secret } = ctx.transport
      if (!conversation || !bridgeUrl || !secret) throw Error('Select a connected Studio thread first.')
      if (!brief.value.trim()) throw Error('Describe the change first.')
      const same = () => conversation.threadId === ctx.conversation?.threadId && conversation.environmentId === ctx.conversation?.environmentId
      const watch = setInterval(() => {
        if (signal.aborted) return
        try {
          valid()
          if (!same()) throw Error('Conversation changed')
        } catch {
          controller.abort()
          message('Selection changed. Open the tab again.', true)
        }
      }, 200)
      try {
        const response = await fetch(bridgeUrl + '/studio/api/shader/compare', {
          method: 'POST', signal, headers: { 'X-Studio-Secret': secret, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...conversation, sessionId: ctx.sessionId, source: approved.source, layer: selected,
            budget: effect ? 'blur' : 'paint', brief: brief.value + '\nTarget ' + budget + ' ms. ' +
              (effect ? 'Return one integer radius between 1 and 16.' : lockHint) }),
        })
        const result = await response.json()
        valid()
        if (!same()) throw Error('Conversation changed')
        if (!response.ok) throw Error(result.error)
        return result.answer as string
      } finally { clearInterval(watch) }
    }
    async function measure(mode: 'open' | 'ask' | 'reduce') {
      if (signal.aborted) return
      edit = report = undefined
      poses.replaceChildren()
      cards.replaceChildren()
      saving = mode === 'reduce'
      apply.disabled = ask.disabled = reduce.disabled = brief.disabled = true
      verdict.textContent = ''
      verdict.className = ''
      message(mode === 'ask' ? 'Waiting for a Studio proposal…' : 'Preparing the panel…')
      try {
        valid()
        if (mode !== 'open' && !(limit.valueAsNumber > 0)) throw Error('Enter a positive GPU budget.')
        const replacement = mode === 'ask' ? await request() : saving ? String(Math.floor(size / 2)) : undefined
        valid()
        if (mode !== 'open' && !replacement) throw Error('Missing proposal. Try again.')
        if (replacement && effect && !/^(?:[1-9]|1[0-6])$/.test(replacement)) throw Error('Expected a radius from 1 to 16.')
        const proposal: MaterialChange | undefined = replacement ? { scope: 'shared', replacement,
          target: effect ? { kind: 'param', name: 'radius' } : { kind: 'expression', layer: selected, name: 'albedo' } } : undefined
        const next = proposal && doc.draft(base, proposal).after
        if (next) message('Measuring both versions…')
        const result = await inspectBudget(gpu, mesh, approved, next, signal, lock, options)
        valid()
        show(result, replacement)
        lockHint = result.poses.slice(0, 2).map((pose, i) => (i ? 'Tilted: ' : 'Front: ') + pose.lockHint).join(' ')
        report = result
        edit = proposal
        assess()
        message(title + ' · 896 × 512 · ' + (effect ? 'Two passes on paint' : 'Panel draw') + (lock ? ' · Box locked' : ''))
        root.scrollIntoView({ block: 'start' })
      } catch (e) { if (!signal.aborted) fail(e) }
      finally {
        ask.disabled = brief.disabled = false
        reduce.disabled = size < 2
      }
    }
    const ask = button('Ask Studio', () => measure('ask'))
    const reduce = button('Try ' + Math.floor(size / 2) + ' px', () => measure('reduce'))
    const actions = row(ask)
    if (effect) {
      if (size > 1) actions.append(reduce)
      else actions.append(element('span', 'st-muted', 'Minimum radius'))
    }
    actions.append(apply, button('Discard', () => render(paint)))
    body.classList.add('st-compare')
    body.append(row(element('strong', '', 'GPU budget'), limit, element('span', '', 'ms'), poses), brief, actions, cards, verdict)
    void measure('open')
  }

  function render(doc: Session) {
    comparison?.abort()
    let base = doc.revision
    const { ir, graph, source } = doc.program
    const slice = (span: Span) => source.slice(span.start.offset, span.end.offset)
    const layer = ir.layers.find(l => l.name === selected) ?? ir.layers[0]
    selected = layer.name
    const controls = doc.current.instances[mesh]
    const node = 'layer:' + selected
    const upstream = graph.edges.filter(e => e.to === node)
    const title = (id: string) => label(graph.nodes.find(n => n.id === id)!.label)
    const focus = document.activeElement
    const key = focus && root.contains(focus) ? focus.getAttribute('aria-label') ?? focus.textContent : null
    const body = element('div', 'st-list')
    const sample = element('div', 'st-muted')
    const effect = view === 'Blur' ? blur : undefined
    const history = effect?.doc ?? doc
    const historyBase = history.revision
    const undo = button('Undo', () => change(-1)), redo = button('Redo', () => change(1))
    undo.disabled = !history.canUndo
    redo.disabled = !history.canRedo
    const save = button('Save', async () => {
      current()
      const revision = effect ? historyBase : base
      await history.save(revision)
      if (revision === history.revision && body.isConnected) { reopen.disabled = false; message('Saved on this device') }
    })
    const reopen = button('Reopen', () => { current(); return effect ? openBlur(true) : open(true) })
    reopen.disabled = !library.has(effect ? blurSlot : slot(mesh))
    const tabs = row(...['Controls', 'Graph', 'Source', 'Compare', 'Budget', 'Blur'].map(name => button(name, () => {
      if (name === 'Blur') return openBlur()
      view = name
      render(doc)
    }, view === name)))
    const layers = row(element('span', 'st-label', 'Layer'), ...ir.layers.map(l => button(label(l.name), () => {
      selected = l.name
      render(doc)
    }, selected === l.name)))
    const action = row(undo, redo, save, reopen)
    action.classList.add('st-shader-tools')
    tabs.classList.add('st-shader-tabs')
    for (const tab of tabs.children) tab.classList.add('sm')
    if (effect) action.append(element('span', 'st-muted', blurSlot === 'panel-blur' ? 'Blur history' : 'Blur recovery copy'))
    content.replaceChildren(action, ...(effect ? [] : [layers]), tabs, body)

    async function change(edit: MaterialChange | -1 | 1, nextView = view) {
      current()
      if (session !== doc || doc.revision !== base || !body.isConnected) throw Error('Select the layer again.')
      if (effect && typeof edit === 'number') {
        history.historyDraft(historyBase, edit).apply()
        render(doc)
        return
      }
      const draft = typeof edit === 'number' ? doc.historyDraft(base, edit) : doc.draft(base, edit)
      busy(true)
      try {
        await preview(draft.after, draft.revision, mesh)
        draft.apply()
        view = nextView
        render(doc)
        message('Live preview · Unsaved')
      } finally { busy(false) }
    }
    function shared(span: Span, replacement: string, guard: boolean, field?: HTMLTextAreaElement) {
      const start = span.start.offset
      const result = compileShader(source.slice(0, start) + replacement + source.slice(span.end.offset))
      if (!result.ok) {
        const d = result.diagnostics[0]
        field?.focus()
        field?.setSelectionRange(Math.max(0, d.span.start.offset - start), Math.max(0, d.span.end.offset - start))
        throw Error(`${label(selected)} · Line ${d.span.start.line}, column ${d.span.start.col} · ${d.message}`)
      }
      return change({ scope: 'shared', target: guard ? { kind: 'guard', layer: selected } : { kind: 'layer', name: selected }, replacement })
    }
    if (view === 'Budget' || effect) {
      budgetView(body, doc, edit => change(edit))
    } else if (view === 'Controls') {
      body.append(element('div', 'st-label', 'This instance · ' + label(mesh)))
      for (const p of ir.params.filter(p => layer.readsParams.includes(p.name))) {
        const value = controls[p.name] ?? (p.defaultValue.kind === 'vec' ? p.defaultValue.values : p.defaultValue.value)
        const input = element('input', 'st-wb-range')
        const valueText = element('span', 'st-tag')
        const name = label(p.name)
        input.setAttribute('aria-label', name)
        if (typeof value === 'number' && (p.range || p.type === 'unit')) {
          input.type = 'range'
          input.min = String(p.range?.min ?? 0)
          input.max = String(p.range?.max ?? 1)
          input.step = '0.01'
          input.value = String(value)
        } else if (typeof value === 'object' && p.type === 'color') {
          input.type = 'color'
          input.value = color(value)
        } else continue
        let gesture = Symbol()
        let accepted = input.value
        let queued: { value: string; gesture: symbol } | undefined
        let draining = false
        // Keep pointer capture and keyboard focus. While the device is busy,
        // retain only the latest requested value for this control.
        const update = async () => {
          if (!draining && root.ariaBusy === 'true') { input.value = accepted; return }
          queued = { value: input.value, gesture }
          valueText.textContent = input.value
          if (draining) return
          draining = true
          busy(true)
          try {
            while (queued) {
              const request = queued
              queued = undefined
              current()
              if (session !== doc || !body.isConnected) throw Error('Select the layer again.')
              const value = input.type === 'color' ? hexToLinearRgb(request.value) : Number(request.value)
              const draft = doc.draft(base, { scope: 'instance', instance: mesh, param: p.name, value }, request.gesture)
              await preview(draft.after, draft.revision, mesh)
              base = draft.apply()
              accepted = request.value
              reset.disabled = undo.disabled = false
              redo.disabled = true
              sample.textContent = ''
              message('Live preview · Unsaved')
            }
          } catch (error) {
            queued = undefined
            input.value = accepted
            valueText.textContent = accepted
            fail(error)
          } finally {
            draining = false
            busy(false)
          }
        }
        if (input.type === 'range') input.oninput = update
        input.onchange = () => {
          if (input.type === 'color') void update()
          gesture = Symbol()
        }
        input.onpointercancel = input.onblur = () => { gesture = Symbol() }
        valueText.textContent = input.value
        const reset = button('Reset', () => change({ scope: 'instance', instance: mesh, param: p.name, value: null }))
        reset.disabled = !Object.hasOwn(controls, p.name)
        reset.setAttribute('aria-label', 'Reset ' + name)
        const line = row(element('span', '', name), input, valueText, reset)
        line.classList.add('st-shader-control')
        body.append(line)
      }
    } else if (view === 'Graph') {
      body.append(element('div', 'st-label', 'Upstream'), row(...upstream.map(e =>
        e.from.startsWith('layer:') ? button(title(e.from), () => { selected = e.from.slice(6); render(doc) })
          : element('span', 'st-tag', title(e.from)))))
      const card = element('div', 'st-card st-accent-card')
      card.append(element('strong', '', '↓  ' + label(selected) + ' · Shared'))
      if (layer.guard) {
        const guard = layer.guard.span
        const text = slice(guard)
        const field = element('textarea', 'st-textarea', text)
        field.setAttribute('aria-label', 'Layer guard')
        const prefix = '(false && ('
        const bypassed = layer.guard.kind === 'binary' && layer.guard.op === '&&' &&
          text.startsWith(prefix) && text.endsWith('))') && text === prefix + slice(layer.guard.right.span).slice(1, -1) + '))'
        card.append(field, row(button('Apply guard', () => shared(guard, field.value, true, field)),
          button(bypassed ? 'Enable' : 'Bypass', () => shared(guard,
            bypassed ? text.slice(prefix.length, -2) : prefix + text + '))', true))))
      } else {
        card.append(element('span', 'st-muted', 'Always enters this layer'))
        for (const stmt of layer.body) {
          if (stmt.kind === 'when') card.append(element('code', '', 'When ' + slice(stmt.cond.span)))
        }
      }
      body.append(card, element('div', 'st-label', '↓  Writes ' + layer.writesOutputs.map(label).join(', ')),
        row(...graph.edges.filter(e => e.from === node).map(e => element('span', 'st-tag', title(e.to)))))
    } else if (view === 'Compare') {
      body.classList.add('st-compare')
      const controller = new AbortController()
      comparison = controller
      const { signal } = controller
      const target = { kind: 'expression', layer: selected, name: 'albedo' } as const
      const brief = element('textarea', 'st-textarea')
      brief.placeholder = 'Describe the finish…'
      brief.setAttribute('aria-label', 'Look')
      brief.rows = 2
      const file = element('input')
      file.type = 'file'
      file.title = 'Optional synthetic reference'
      file.accept = 'image/png,image/jpeg'
      file.setAttribute('aria-label', 'Synthetic reference')
      const reference = element('img')
      reference.hidden = true
      reference.height = 32
      reference.alt = 'Selected reference'
      const panel = element('div', 'st-row')
      const cards = element('div', 'st-list')
      const caption = element('span', 'st-muted')
      let frame: Frame
      let branch = doc.current
      let chosen = ''
      let pending = false
      const lock = () => locks.get(doc)
      const lockLabel = () => lock() ? 'Trim + box locked' : 'Trim locked'
      const remove = button('Remove', () => {
        file.value = ''
        reference.removeAttribute('src')
        reference.hidden = remove.hidden = true
        message('Reference removed')
      })
      remove.hidden = true
      function valid() {
        signal.throwIfAborted()
        current()
        if (session !== doc || base !== doc.revision || !content.contains(body)) throw Error('Comparison expired')
      }
      const discard = button('Discard', () => { view = 'Controls'; render(doc); message('Kept the original paint') })
      const apply = button('Apply', () => {
        valid()
        return change({ scope: 'shared', target, replacement: chosen }, 'Controls')
      })
      apply.disabled = true
      const unlock = button('Clear lock', () => {
        locks.delete(doc)
        cards.replaceChildren()
        showPanel()
      })
      function showPanel() {
        const canvas = selectRegion(frame, region => {
          if (pending || chosen) return
          locks.set(doc, region)
          cards.replaceChildren()
          showPanel()
        })
        if (lock()) canvas.getContext('2d')!.drawImage(panelImage(frame, lock()),0,0)
        canvas.style.width = '42%'
        unlock.hidden = !lock()
        caption.textContent = lock() ? 'Trim + box locked' : 'Drag to lock a region'
        panel.replaceChildren(canvas, caption, unlock)
      }
      file.onchange = async () => {
        reference.hidden = true
        const image = file.files?.[0]
        remove.hidden = !image
        if (!image) return
        try {
          if (image.size > 4 << 20) throw Error('Choose an image under 4 MiB')
          const bitmap = await createImageBitmap(image)
          const canvas = element('canvas')
          const scale = Math.min(1, 512/Math.max(bitmap.width,bitmap.height))
          canvas.width = Math.max(1, Math.round(bitmap.width*scale))
          canvas.height = Math.max(1, Math.round(bitmap.height*scale))
          canvas.getContext('2d')!.drawImage(bitmap,0,0,canvas.width,canvas.height)
          bitmap.close()
          if (file.files?.[0] !== image) return
          reference.src = canvas.toDataURL()
          reference.hidden = false
        } catch (e) { if (!signal.aborted) fail(e) }
      }
      const ask = button('Compare looks', async () => {
        valid()
        const conversation = ctx.conversation
        const { bridgeUrl, secret } = ctx.transport
        if (!conversation || !bridgeUrl || !secret) throw Error('Select a connected Studio thread first.')
        if (!brief.value.trim()) throw Error('Describe the finish first.')
        if (file.files?.length && reference.hidden) throw Error('Wait for a valid reference image.')
        pending = true
        ask.disabled = apply.disabled = file.disabled = remove.disabled = unlock.disabled = brief.disabled = true
        panel.inert = true
        cards.replaceChildren()
        message('Waiting for ' + conversation.title)
        // The cached editor may be offscreen while the creator watches Threads.
        const watch = setInterval(() => {
          if (signal.aborted) return
          try {
            valid()
            if (conversation.threadId !== ctx.conversation?.threadId ||
                conversation.environmentId !== ctx.conversation?.environmentId) throw Error('Conversation changed')
          } catch {
            controller.abort()
            view = 'Controls'
            render(doc)
            message('Comparison cancelled · Select the surface and conversation again')
          }
        }, 200)
        try {
          const response = await fetch(bridgeUrl + '/studio/api/shader/compare', {
            method: 'POST', signal,
            headers: { 'X-Studio-Secret': secret, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...conversation, sessionId: ctx.sessionId, source: branch.source, layer: target.layer,
              brief: brief.value + '\n' + describeLock(frame, lock()),
              files: reference.hidden ? [] : [{ name: 'reference.png', type: 'image', mimeType: 'image/png', dataBase64: reference.src }],
            }),
          })
          const result = await response.json()
          valid()
          if (!response.ok) throw Error(result.error)
          const parent = branch.source === source ? frame : await renderPanel(device(), branch, mesh, signal)
          const pair = element('div', 'st-variations')
          let first: Frame | undefined
          for (const [index, replacement] of result.answers.entries()) {
            const draft = doc.draft(base, { scope: 'shared', target, replacement })
            const image = await renderPanel(device(), draft.after, mesh, signal)
            valid()
            const pixels = checkPanel(parent, image, lock())
            if (first) checkPanel(first, image, lock())
            else first = image
            const card = element('div', 'st-list')
            const choose = button(index ? 'Choose B' : 'Choose A', () => {
              valid()
              branch = draft.after
              chosen = replacement
              for (const b of pair.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === choose))
              apply.disabled = false
              const preview = panelImage(image, lock())
              preview.style.width = '42%'
              panel.replaceChildren(preview, element('span', 'st-muted', 'Selected ' + (index ? 'B' : 'A') + ' · ' + lockLabel()))
              panel.inert = true
              ask.textContent = 'Refine'
              brief.value = ''
              brief.focus()
              message('Selected ' + (index ? 'B' : 'A') + ' · Apply or describe a refinement')
            })
            card.append(panelImage(image, lock()), choose, element('small', 'st-muted', image.cost),
              element('small', 'st-muted', pixels.toLocaleString() + ' pixels changed'))
            pair.append(card)
          }
          // The previous choice is the parent of these two alternatives.
          // Require an explicit choice from the new pair before applying.
          chosen = ''
          ask.textContent = 'Compare again'
          cards.append(pair, element('div', 'st-muted', result.explanation))
          root.scrollIntoView({ block: 'start' })
          message('Matched light and camera · ' + lockLabel())
        } catch (error) {
          if (!signal.aborted) fail(error)
        } finally {
          clearInterval(watch)
          pending = false
          ask.disabled = file.disabled = remove.disabled = unlock.disabled = brief.disabled = false
          apply.disabled = !chosen
          panel.inert = branch.source !== source
        }
      })
      ask.disabled = true
      const attachment = row(reference, file, remove)
      attachment.classList.add('st-reference')
      body.append(panel, attachment, brief,
        row(ask, apply, discard), cards)
      message('Preparing the paint panel…')
      void renderPanel(device(), doc.current, mesh, signal).then(image => {
        valid()
        frame = image
        showPanel()
        ask.disabled = false
        message(ctx.conversation ? 'Send to ' + ctx.conversation.title : 'Select a Studio thread for proposals')
      }).catch(e => { if (!signal.aborted) fail(e) })
    } else {
      const field = element('textarea', 'st-textarea', slice(layer.span))
      field.rows = 10
      field.spellcheck = false
      field.setAttribute('aria-label', 'Layer source')
      body.append(element('div', 'st-label', 'Shared layer · Line ' + layer.span.start.line), field,
        button('Apply source', () => shared(layer.span, field.value, false, field)))
    }

    async function inspect(u: number, v: number) {
      current()
      const revision = live
      const result = await wb.inspectMaterial!(u, v)
      current()
      if (live !== revision || !sample.isConnected) return
      const { before, after, mask, angle } = result
      message(before.every((n, i) => n === after[i]) ? 'The shader passed this colour through' : 'The shader changed this colour before lighting')
      sample.textContent = `Body · Paint mask ${mask.toFixed(2)} · View cosine ${angle.toFixed(2)} · Albedo ${color(before)} → ${color(after)}`
    }
    const details = element('details')
    details.append(element('summary', '', 'Inspect program'), element('pre', 'st-mono', history.current.source))
    if (effect) content.append(details)
    else content.append(row(button('Inspect centre', () => inspect(.5, .5)), button('Pick pixel', () => {
      // A top-layer target receives the pick before the canvas starts an orbit.
      const pick = element('button', '', 'Pick body paint · Esc to cancel')
      pick.popover = 'auto'
      pick.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;background:transparent;cursor:crosshair;color:white;text-shadow:0 1px 3px black;padding-bottom:85vh'
      pick.onclick = e => {
        pick.hidePopover()
        void inspect(e.detail ? e.clientX / innerWidth : .5, e.detail ? e.clientY / innerHeight : .5).catch(fail)
      }
      pick.onkeydown = e => {
        if (e.key === 'Escape') { e.stopPropagation(); pick.hidePopover() }
      }
      pick.ontoggle = () => { if (!pick.matches(':popover-open')) pick.remove() }
      root.append(pick)
      pick.showPopover()
      pick.focus()
    })), sample, details)
    if (key) [...content.querySelectorAll<HTMLElement>('button,input')].find(n => (n.getAttribute('aria-label') ?? n.textContent) === key)
      ?.focus({ preventScroll: true })
  }
  return root
}
