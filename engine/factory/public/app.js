// The Car Factory page (#1028). Everything it does goes through the factory's HTTP API, the same one the MCP tools
// use; the page holds no state the factory does not have, so it can be closed and opened again at any time.
const $ = (sel, root = document) => root.querySelector(sel)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const fileUrl = (job, rel) => `/api/jobs/${encodeURIComponent(job)}/files/${rel.split('/').map(encodeURIComponent).join('/')}`
const secs = (ms) => (ms == null ? '' : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`)
const money = (n) => (n ? `$${n.toFixed(2)}` : '')
const ago = (iso) => {
  const s = (Date.now() - Date.parse(iso)) / 1000
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(iso).toLocaleDateString()
}
const STATUS = {
  queued: 'Queued', running: 'Running', waiting: 'Needs a file', review: 'Ready for review', failed: 'Failed', cancelled: 'Stopped', added: 'In the game',
  pending: 'Waiting', done: 'Done', skipped: 'Skipped',
}

async function api(method, path, body, raw = false) {
  const res = await fetch(path, { method, headers: body && !raw ? { 'Content-Type': 'application/json' } : {}, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) })
  const text = await res.text()
  let out
  try { out = JSON.parse(text) } catch { out = text }
  if (!res.ok) throw new Error(out?.error ?? `HTTP ${res.status}`)
  return out
}
const upload = async (file) => (await api('POST', '/api/uploads', file, true)).id

// One key per car asked for: a form sent again after a lost answer gets the same job back, not a second paid one.
const newIntent = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('')
const state = { view: 'queue', jobs: [], selected: null, detail: null, brands: [], workflows: [], models: null, status: null, wf: null, wfVersion: null, open: new Set(), photos: [], badge: null, intent: newIntent() }

// ---------- header ----------
function renderHealth() {
  const s = state.status
  if (!s) return
  const bits = []
  if (!s.tools.found.python) bits.push('<span class="chip bad">Python missing</span>')
  if (!s.tools.found.blender) bits.push('<span class="chip bad">Blender missing</span>')
  if (!s.tools.found.core) bits.push('<span class="chip bad" title="npm --prefix engine run core">core.wasm not built</span>')
  if (s.tools.found.packages?.length) bits.push(`<span class="chip bad" title="npm --prefix engine ci: ${esc(s.tools.found.packages.join(', '))}">engine packages missing</span>`)
  bits.push(s.tools.falKey ? '<span class="chip ok">fal key</span>' : '<span class="chip warn" title="Image and 3D steps on fal fail until a key is set">no fal key</span>')
  bits.push(s.tools.found.agy ? '<span class="chip ok">agy installed</span>' : '<span class="chip warn" title="Import images or install and sign in to agy">agy unavailable</span>')
  const q = s.queue
  bits.push(`<span class="chip">${q.running} running · ${q.queued} queued</span>`)
  $('#health').innerHTML = bits.join('')
  const active = q.running + q.queued + q.waiting
  $('#count-active').textContent = active ? String(active) : ''
}

function setView(v) {
  state.view = v
  for (const t of document.querySelectorAll('.tab')) t.setAttribute('aria-selected', String(t.dataset.view === v))
  for (const id of ['queue', 'workflows', 'garage']) $(`#view-${id}`).hidden = id !== v
  if (v === 'workflows') loadWorkflow(state.wf ?? 'car')
  if (v === 'garage') renderGarage()
  history.replaceState(null, '', v === 'queue' ? (state.selected ? `#job=${state.selected}` : '#') : `#${v}`)
}

// ---------- new car ----------
function renderBrandPick() {
  const sel = $('#brand')
  const cur = sel.value
  sel.innerHTML = '<option value="">No brand</option>' + state.brands.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}${b.badge ? '' : ' (no badge yet)'}</option>`).join('') + '<option value="+new">New brand…</option>'
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : ''
  showBrandPick()
}

function showBrandPick() {
  const id = $('#brand').value
  $('#newbrand').hidden = id !== '+new'
  const brand = state.brands.find((b) => b.id === id)
  const image = $('#brand-preview')
  const url = brand?.badge ? `/api/brands/${encodeURIComponent(id)}/${brand.shipped ? 'preview' : 'badge'}` : null
  if (image.getAttribute('src') === url) return
  if (url) image.src = url
  else image.removeAttribute('src')
  image.hidden = !url
}

function renderWfPick() {
  const sel = $('#wf-pick')
  const cur = sel.value || 'car'
  sel.innerHTML = state.workflows.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}${w.versions.length ? ` · v${w.versions.length}` : ''}${w.kind === 'fork' ? ' (fork)' : ''}</option>`).join('')
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : 'car'
  costNote()
}

async function costNote() {
  const id = $('#wf-pick').value
  if (!id || !state.models) return
  try {
    const wf = await api('GET', `/api/workflows/${encodeURIComponent(id)}`)
    const e = wf.estimate
    const extra = e.sometimes.map((x) => `+$${x.cost.toFixed(2)} for ${x.label.toLowerCase()} when needed`).join(', ')
    $('#cost-note').textContent = `${e.paid} paid model call${e.paid === 1 ? '' : 's'}, about $${e.total.toFixed(2)}${extra ? ` (${extra})` : ''}.${e.subscription ? ` ${e.subscription} image step${e.subscription > 1 ? 's use' : ' uses'} your agy subscription.` : ''}${e.local ? ` ${e.local} step${e.local > 1 ? 's run' : ' runs'} locally on GPU ($0).` : ''}${e.dropIn ? ` ${e.dropIn} step${e.dropIn > 1 ? 's take' : ' takes'} a dropped-in file.` : ''}`
  } catch (e) { $('#cost-note').textContent = e.message }
}

function renderThumbs() {
  $('#thumbs').innerHTML = state.photos.map((f, i) => `<span class="thumb"><img src="${URL.createObjectURL(f)}" alt=""><button type="button" class="x" data-i="${i}" aria-label="Remove photo">✕</button></span>`).join('')
  $('#drop-hint').hidden = state.photos.length > 0
  $('#queue-btn').disabled = state.photos.length === 0
}

function addPhotos(files) {
  for (const f of files) if (/^image\/(png|jpeg|webp)$/.test(f.type) && state.photos.length < 8) state.photos.push(f)
  renderThumbs()
}

function wireNewCar() {
  const drop = $('#drop')
  drop.addEventListener('click', (e) => { if (!e.target.closest('.x')) $('#photos').click() })
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#photos').click() } })
  $('#photos').addEventListener('change', (e) => { addPhotos(e.target.files); e.target.value = '' })
  $('#thumbs').addEventListener('click', (e) => { const x = e.target.closest('.x'); if (x) { e.preventDefault(); e.stopPropagation(); state.photos.splice(Number(x.dataset.i), 1); renderThumbs() } })
  for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over') })
  for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, () => drop.classList.remove('over'))
  drop.addEventListener('drop', (e) => { e.preventDefault(); addPhotos(e.dataTransfer.files) })
  $('#brand').addEventListener('change', showBrandPick)
  $('#brand-preview').addEventListener('error', (e) => { e.currentTarget.hidden = true })
  $('#wf-pick').addEventListener('change', costNote)
  const bd = $('#badge-drop')
  bd.addEventListener('click', () => $('#badge').click())
  bd.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#badge').click() } })
  for (const ev of ['dragenter', 'dragover']) bd.addEventListener(ev, (e) => { e.preventDefault(); bd.classList.add('over') })
  for (const ev of ['dragleave', 'drop']) bd.addEventListener(ev, () => bd.classList.remove('over'))
  const setBadge = (f) => { if (!f) return; state.badge = f; $('#badge-hint').innerHTML = `<img src="${URL.createObjectURL(f)}" alt=""> ${esc(f.name)}` }
  bd.addEventListener('drop', (e) => { e.preventDefault(); setBadge(e.dataTransfer.files[0]) })
  $('#badge').addEventListener('change', (e) => setBadge(e.target.files[0]))
  $('#new-car').addEventListener('submit', async (e) => {
    e.preventDefault()
    const f = e.target
    const btn = $('#queue-btn')
    $('#form-error').textContent = ''
    btn.disabled = true; btn.textContent = 'Uploading…'
    try {
      const photos = []
      for (const p of state.photos) photos.push(await upload(p))
      let brand = null
      if (f.brand.value === '+new') {
        if (!f.brandName.value.trim()) throw new Error('Give the new brand a name')
        brand = { name: f.brandName.value.trim(), badge: state.badge ? await upload(state.badge) : undefined }
      } else if (f.brand.value) brand = { id: f.brand.value }
      const job = await api('POST', '/api/jobs', { workflow: f.workflow.value, intent: state.intent, inputs: { photos, name: f.name.value.trim() || undefined, brand, lengthMm: f.lengthMm.value ? Number(f.lengthMm.value) : undefined } })
      state.photos = []; state.badge = null; state.intent = newIntent(); f.reset(); $('#badge-hint').textContent = 'Badge picture, optional: without one a badge is drawn'
      renderThumbs(); renderBrandPick(); renderWfPick()
      await refreshJobs(); await loadBrands()
      select(job.id)
    } catch (err) { $('#form-error').textContent = err.message }
    finally { btn.textContent = 'Queue car'; btn.disabled = state.photos.length === 0 }
  })
}

// ---------- jobs ----------
function renderJobs() {
  $('#job-list').innerHTML = state.jobs.map((j) => {
    const pct = Math.round((100 * j.progress.done) / Math.max(1, j.progress.total))
    return `<li><button class="job ${j.id === state.selected ? 'on' : ''}" data-id="${esc(j.id)}">
      ${j.photo ? `<img src="${fileUrl(j.id, j.photo)}" alt="" loading="lazy">` : '<span class="noimg"></span>'}
      <span class="job-main"><b>${esc(j.title)}</b>
        <span class="job-sub"><span class="pill ${j.status}">${STATUS[j.status] ?? j.status}</span>${j.step && ['running', 'waiting', 'failed'].includes(j.status) ? ` ${esc(j.step.label)}` : ''}${j.status === 'review' && j.fails ? ` · ${j.fails} gate row${j.fails > 1 ? 's' : ''} fail` : ''}</span>
        <span class="bar"><i data-pct="${pct}"></i></span>
        <span class="job-meta">${ago(j.created)} · ${esc(j.by)}${j.cost ? ` · ${money(j.cost)}` : ''}</span>
      </span></button></li>`
  }).join('') || '<li class="none">No jobs yet.</li>'
  // The page's CSP refuses style attributes in markup; the CSSOM is fine.
  for (const i of document.querySelectorAll('#job-list .bar i')) i.style.width = `${i.dataset.pct}%`
}

async function refreshJobs() {
  state.jobs = await api('GET', '/api/jobs')
  renderJobs()
}

async function select(id) {
  state.selected = id
  state.open = new Set()
  renderJobs()
  history.replaceState(null, '', `#job=${id}`)
  await loadDetail()
}

let detailTimer = null
function scheduleDetail() { clearTimeout(detailTimer); detailTimer = setTimeout(loadDetail, 250) }

async function loadDetail() {
  if (!state.selected) return
  try { state.detail = await api('GET', `/api/jobs/${encodeURIComponent(state.selected)}`) } catch (e) { $('#detail').innerHTML = `<div class="empty">${esc(e.message)}</div>`; return }
  renderDetail()
}

function stepIcon(st) {
  return `<span class="dot ${st}" aria-hidden="true"></span>`
}

function renderDetail() {
  const j = state.detail
  if (!j) return
  const s = j.summary
  const busy = ['queued', 'running'].includes(j.status)
  const actions = []
  if (j.status === 'review' || j.status === 'added') actions.push('<button class="vx-button" data-act="podium" title="Opens the engine\'s workbench podium with this car (the engine server must be running)">Podium</button>')
  if (j.status === 'review') actions.push('<button class="vx-button" data-vx-kind="main" data-act="add">Add to game</button>')
  if (busy || j.status === 'waiting') actions.push('<button class="vx-button" data-act="cancel">Stop</button>')
  if (!busy && j.status !== 'added') actions.push(`<button class="vx-button" data-act="retry">${j.status === 'review' ? 'Send back' : 'Retry'}</button>`)
  if (!busy && j.status !== 'added') actions.push('<button class="vx-button" data-act="latest" title="Run again with the newest version of the workflow; unchanged steps are reused">Retry on latest workflow</button>')
  const review = j.review ?? (j.gates ? { rows: j.gates, pics: [], fails: j.gates.filter((r) => !r.pass).length } : null)
  $('#detail').innerHTML = `
    <header class="job-head">
      <div>
        <h2>${esc(j.title)} <span class="pill ${j.status}">${STATUS[j.status] ?? j.status}</span></h2>
        <p class="meta">${esc(j.workflow.name)} · v${j.workflow.version} · asked by ${esc(j.by)} · ${ago(j.created)}${s.cost ? ` · spent ${money(s.cost)}` : ''}${j.inputs.brand ? ` · ${esc(j.inputs.brand.name)}` : ''} · ${j.inputs.lengthMm}&nbsp;mm</p>
      </div>
      <div class="actions">${actions.join('')}</div>
    </header>
    ${j.car ? `<div class="callout">In the game as <b>${esc(j.car.id)}</b>. On the street: <code>node engine/sf/build.mjs --fast --husk ${esc(j.car.pack)}</code>, then open <code>sf/index.html?streetModel=&lt;model&gt;&amp;huskCar=${esc(j.car.id)}</code>. In the workbench: <code>?husk=${esc(j.car.id)}</code>.</div>` : ''}
    <div class="photos">${j.inputs.photos.map((p) => `<button class="ph" data-img="${fileUrl(j.id, p)}"><img src="${fileUrl(j.id, p)}" alt="Photo"></button>`).join('')}</div>
    ${review && review.pics.length ? renderReview(j, review) : review && review.rows.length ? `<section class="card">${renderGates(review)}</section>` : ''}
    <section class="steps">
      <h3>Steps</h3>
      <ol>${j.snapshot.nodes.map((n) => renderStep(j, n)).join('')}</ol>
    </section>
    <details class="events"><summary>Log</summary><ol>${j.events.slice().reverse().map((e) => `<li><time>${new Date(e.at).toLocaleTimeString()}</time> ${esc(e.msg)}</li>`).join('')}</ol></details>`
}

function renderGates(review) {
  const fails = review.rows.filter((r) => !r.pass)
  const pass = review.rows.filter((r) => r.pass)
  return `<div class="gates"><h3>Checks <span class="${fails.length ? 'bad' : 'ok'}">${fails.length ? `${fails.length} fail` : 'all pass'}</span> <small>${pass.length} of ${review.rows.length} pass</small></h3>
    <ul>${fails.map((r) => `<li class="fail"><span>✕</span>${esc(r.row.replaceAll('_', ' '))} <small>${esc(r.gate)}${r.why ? ` · ${esc(r.why)}` : ''}</small></li>`).join('')}</ul>
    <details><summary>Passing rows</summary><ul>${pass.map((r) => `<li class="pass"><span>✓</span>${esc(r.row.replaceAll('_', ' '))} <small>${esc(r.gate)}${r.why ? ` · ${esc(r.why)}` : ''}</small></li>`).join('')}</ul></details></div>`
}

const PIC_ORDER = ['car-front34', 'car-side', 'car-rear34', 'car-front', 'car-rear', 'car-quarter', 'car-wheel', 'car-screen']
function renderReview(j, review) {
  const pics = review.pics.slice().sort((a, b) => {
    const ia = PIC_ORDER.findIndex((p) => a.endsWith(`${p}.png`)), ib = PIC_ORDER.findIndex((p) => b.endsWith(`${p}.png`))
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
  const name = (p) => p.split('/').pop().replace(/^car-|\.png$/g, '')
  return `<section class="review-grid">
    <div class="shots">
      <button class="hero" data-img="${fileUrl(j.id, pics[0])}" data-cap="${esc(name(pics[0]))}"><img src="${fileUrl(j.id, pics[0])}" alt="${esc(name(pics[0]))}"></button>
      <div class="strip">${pics.map((p) => `<button data-img="${fileUrl(j.id, p)}" data-cap="${esc(name(p))}" title="${esc(name(p))}"><img src="${fileUrl(j.id, p)}" alt="${esc(name(p))}" loading="lazy"><span>${esc(name(p))}</span></button>`).join('')}</div>
    </div>
    ${renderGates(review)}
  </section>`
}

function stepWhat(n) {
  if (n.kind === 'program') return `${esc(n.tool)} · ${esc(n.program.split('/').slice(-2).join('/'))}`
  if (n.provider === 'import') return 'dropped-in file'
  return `${esc(n.provider)} · ${esc(state.models?.models[n.kind]?.find((m) => m.id === n.model)?.label ?? n.model)}`
}

function renderStep(j, n) {
  const st = j.nodes[n.id]
  const open = state.open.has(n.id)
  const busy = ['queued', 'running'].includes(j.status)
  const outs = st.status === 'done' ? Object.entries(n.out).map(([k, p]) => [k, `nodes/${n.id}/${p}`]) : []
  let body = ''
  if (open) {
    const parts = []
    if (n.about) parts.push(`<p class="about">${esc(n.about)}</p>`)
    if (n.prompt) parts.push(`<div class="prompt"><span class="label">Prompt</span><p>${esc(n.prompt)}</p>${n.params ? `<code>${esc(JSON.stringify(n.params))}</code>` : ''}</div>`)
    if (n.kind === 'mesh' && n.params) parts.push(`<code>${esc(JSON.stringify(n.params))}</code>`)
    if (st.remote?.requestId) parts.push(`<p class="small">fal request ${esc(st.remote.requestId)} · ${esc(st.remote.status ?? '')}</p>`)
    if (st.error) parts.push(`<pre class="error">${esc(st.error)}</pre>`)
    if (n.kind === 'image' && st.status === 'done') {
      parts.push(`<button class="out-img" data-img="${fileUrl(j.id, outs[0][1])}"><img src="${fileUrl(j.id, outs[0][1])}" alt="${esc(n.label)}"></button>`)
      const imgMeta = []
      if (st.actualSize?.width && st.actualSize?.height) imgMeta.push(`${st.actualSize.width}×${st.actualSize.height}`)
      if (st.requestedSize?.resolution || st.requestedSize?.aspect_ratio) {
        imgMeta.push(`asked ${[st.requestedSize.resolution, st.requestedSize.aspect_ratio].filter(Boolean).join(' ')}`)
      }
      if (st.drawCount != null) imgMeta.push(`${st.drawCount} draw${st.drawCount === 1 ? '' : 's'}`)
      if (st.sha256) imgMeta.push(`sha256 ${st.sha256.slice(0, 12)}`)
      if (imgMeta.length) parts.push(`<p class="small">${esc(imgMeta.join(' · '))}</p>`)
    }
    if (n.id === 'cut' && st.status === 'done') {
      parts.push(`<div class="views">${Object.keys(n.out).filter((k) => k !== 'report').map((k) => ['front', 'left', 'rear', 'right'].map((v) => { const u = fileUrl(j.id, `nodes/${n.id}/${n.out[k]}/${v}.png`); return `<button data-img="${u}" data-cap="${k} ${v}"><img src="${u}" alt="${k} ${v}" loading="lazy"></button>` }).join('')).join('')}</div>`)
    }
    if (n.kind === 'mesh' && st.status === 'done') {
      parts.push(`<p class="small"><a href="${fileUrl(j.id, outs[0][1])}" download>Download the mesh</a></p>`)
      if (st.provenance) {
        const pv = st.provenance
        const meshMeta = [pv.model, pv.actualResolution ? `res ${pv.actualResolution}` : null, pv.seed != null ? `seed ${pv.seed}` : null, pv.zeroNvdiffrast ? 'zero-nvdiffrast' : null, pv.sha256 ? `sha256 ${pv.sha256.slice(0, 12)}` : null].filter(Boolean)
        if (meshMeta.length) parts.push(`<p class="small">${esc(meshMeta.join(' · '))}</p>`)
      }
    }
    if (n.assembler && j.assembler) parts.push(`<table class="sub"><thead><tr><th>Assembler step</th><th>Time</th><th></th></tr></thead><tbody>${j.assembler.map((a) => `<tr class="${a.failed ? 'failed' : ''}"><td>${a.failed ? '✕ ' : ''}${esc(a.name)}${a.when ? ' <small>optional</small>' : ''}${a.failed ? ' <small>failed</small>' : ''}</td><td>${a.ms != null ? secs(a.ms) : ''}</td><td>${a.log ? `<button class="link" data-sublog="${esc(a.name)}">log</button>` : ''}</td></tr>`).join('')}</tbody></table><pre class="log" id="sublog" hidden></pre>`)
    if (n.kind === 'program' || (n.kind === 'mesh' && n.provider === 'local')) parts.push(`<pre class="log" data-log="${esc(n.id)}">…</pre>`)
    const btns = []
    if (!busy && j.status !== 'added' && st.status !== 'skipped') btns.push(`<button class="vx-button small" data-retry="${esc(n.id)}">${n.kind === 'program' ? 'Run again from here' : 'New take from here'}</button>`)
    if (n.kind !== 'program' && j.status !== 'added' && st.status !== 'running') btns.push(`<label class="vx-button small file">Drop in a file<input type="file" data-import="${esc(n.id)}" accept="${n.kind === 'image' ? 'image/png,image/jpeg,image/webp' : '.glb,model/gltf-binary'}" hidden></label>`)
    btns.push(`<button class="link" data-editwf="${esc(n.id)}">Edit this step in the workflow</button>`)
    parts.push(`<div class="step-actions">${btns.join('')}</div>`)
    body = `<div class="step-body">${parts.join('')}</div>`
  }
  return `<li class="step ${st.status} ${open ? 'open' : ''}">
    <button class="step-row" data-step="${esc(n.id)}" aria-expanded="${open}">
      ${stepIcon(st.status)}
      <span class="step-name">${esc(n.label)}${st.reused ? ' <small>reused</small>' : ''}${st.attempt > 1 ? ` <small>take ${st.attempt}</small>` : ''}${st.actualSize?.width && st.actualSize?.height ? ` <small>${st.actualSize.width}×${st.actualSize.height}</small>` : ''}${st.drawCount > 1 ? ` <small>${st.drawCount} draws</small>` : ''}</span>
      <span class="step-what">${stepWhat(n)}</span>
      <span class="step-time">${st.status === 'running' ? (st.remote?.status ? esc(st.remote.status.toLowerCase().replace('_', ' ')) : 'running') : st.status === 'done' ? secs(st.ms) : STATUS[st.status] ?? st.status}</span>
      <span class="step-cost">${money(st.cost)}</span>
    </button>${body}</li>`
}

async function fillLogs() {
  for (const pre of document.querySelectorAll('pre[data-log]')) {
    try { pre.textContent = (await api('GET', `/api/jobs/${encodeURIComponent(state.selected)}/nodes/${pre.dataset.log}/log?tail=60`)) || '(no output yet)' } catch (e) { pre.textContent = e.message }
  }
}

function wireDetail() {
  $('#detail').addEventListener('click', async (e) => {
    const t = e.target.closest('button, [data-img]')
    if (!t) return
    const id = state.selected
    try {
      if (t.dataset.step) { state.open.has(t.dataset.step) ? state.open.delete(t.dataset.step) : state.open.add(t.dataset.step); renderDetail(); fillLogs(); return }
      if (t.dataset.img) { const lb = $('#lightbox'); $('#lightbox-img').src = t.dataset.img; $('#lightbox-cap').textContent = t.dataset.cap ?? ''; lb.showModal(); return }
      if (t.dataset.sublog) { const pre = $('#sublog'); pre.hidden = false; pre.textContent = await api('GET', `/api/jobs/${encodeURIComponent(id)}/assembler/${t.dataset.sublog}/log?tail=80`); return }
      if (t.dataset.editwf) { state.wf = state.detail.workflow.id; state.wfFocus = t.dataset.editwf; setView('workflows'); return }
      if (t.dataset.retry) { if (confirm(`Run "${t.dataset.retry}" again and every step after it? A model call is paid again.`)) await api('POST', `/api/jobs/${encodeURIComponent(id)}/retry`, { from: t.dataset.retry }); return loadDetail() }
      const act = t.dataset.act
      if (act === 'podium') {
        const tab = window.open('', '_blank') // opened now, while the click still counts, then pointed at the podium
        try { const p = await api('POST', `/api/jobs/${encodeURIComponent(id)}/podium`, {}); if (tab) tab.location.href = p.url; else location.href = p.url } catch (e) { tab?.close(); throw e }
        return
      }
      if (act === 'add') { await api('POST', `/api/jobs/${encodeURIComponent(id)}/add`, {}); return loadDetail() }
      if (act === 'cancel') { await api('POST', `/api/jobs/${encodeURIComponent(id)}/cancel`, {}); return loadDetail() }
      if (act === 'retry') { await api('POST', `/api/jobs/${encodeURIComponent(id)}/retry`, {}); return loadDetail() }
      if (act === 'latest') { await api('POST', `/api/jobs/${encodeURIComponent(id)}/retry`, { latest: true }); return loadDetail() }
    } catch (err) { alert(err.message) }
  })
  $('#detail').addEventListener('change', async (e) => {
    const input = e.target.closest('input[data-import]')
    if (!input?.files[0]) return
    const job = state.selected, step = input.dataset.import // before the upload: another car may be picked meanwhile
    try {
      const up = await upload(input.files[0])
      await api('POST', `/api/jobs/${encodeURIComponent(job)}/nodes/${encodeURIComponent(step)}/import`, { upload: up })
      loadDetail()
    } catch (err) { alert(err.message) }
  })
  $('#job-list').addEventListener('click', (e) => { const b = e.target.closest('.job'); if (b) select(b.dataset.id) })
}

// ---------- workflows ----------
async function loadWorkflows() {
  state.workflows = await api('GET', '/api/workflows')
  renderWfPick()
  renderWfList()
}

function renderWfList() {
  $('#wf-list').innerHTML = state.workflows.map((w) => `<li><button class="wf ${w.id === state.wf ? 'on' : ''}" data-wf="${esc(w.id)}"><b>${esc(w.name)}</b><small>${w.kind === 'fork' ? `fork of ${esc(w.parent ?? w.base)}` : 'base'} · ${w.versions.length ? `v${w.versions.length}` : 'as in the repository'}</small></button></li>`).join('')
}

async function loadWorkflow(id, version) {
  state.wf = id
  state.wfVersion = version ?? null
  renderWfList()
  const wf = await api('GET', `/api/workflows/${encodeURIComponent(id)}${version != null ? `?version=${version}` : ''}`)
  const meta = state.workflows.find((w) => w.id === id)
  const latest = meta?.versions.length ?? 0
  const viewingOld = version != null && version !== latest
  $('#wf-detail').innerHTML = `
    <header class="job-head">
      <div><h2>${esc(wf.name)}</h2>
      <p class="meta">${meta?.kind === 'fork' ? `Fork of ${esc(wf.parent ?? wf.base)}, follows its changes. ` : 'Base workflow in the repository; your edits are saved as versions here. '}${esc(wf.about ?? '')}</p></div>
      <div class="actions">
        <label class="field inline">Version <select class="input" id="wf-version">${Array.from({ length: latest + 1 }, (_, v) => `<option value="${v}" ${v === wf.version ? 'selected' : ''}>${v === 0 ? 'v0 · repository' : `v${v}${meta.versions[v - 1]?.note ? ` · ${esc(meta.versions[v - 1].note.slice(0, 40))}` : ''}`}</option>`).join('')}</select></label>
        <button class="vx-button" id="wf-fork">Fork</button>
        <button class="vx-button" id="wf-use">Use for new cars</button>
      </div>
    </header>
    ${wf.faults?.length ? `<pre class="error">${esc(wf.faults.join('\n'))}</pre>` : ''}
    ${viewingOld ? '<div class="callout">An older version, shown read-only. Edits always build on the latest.</div>' : ''}
    <ol class="wf-nodes">${wf.nodes.map((n) => renderWfNode(n, viewingOld)).join('')}</ol>`
  $('#wf-version').addEventListener('change', (e) => loadWorkflow(id, Number(e.target.value)))
  $('#wf-fork').addEventListener('click', async () => {
    const name = prompt('Name of the fork (for example "glass in one pass")')
    if (!name) return
    try { const f = await api('POST', `/api/workflows/${encodeURIComponent(id)}/fork`, { name }); await loadWorkflows(); loadWorkflow(f.id) } catch (err) { alert(err.message) }
  })
  $('#wf-use').addEventListener('click', () => { $('#wf-pick').value = id; costNote(); setView('queue') })
  if (state.wfFocus) { document.getElementById(`wfn-${state.wfFocus}`)?.scrollIntoView({ block: 'center' }); document.getElementById(`wfn-${state.wfFocus}`)?.classList.add('focus'); state.wfFocus = null }
}

function renderWfNode(n, readOnly) {
  const ro = readOnly ? 'disabled' : ''
  const head = `<header><b>${esc(n.label)}</b> <small>${esc(n.id)} · ${esc(n.kind)}${n.when ? ` · only when ${esc(n.when)}` : ''}</small></header><p class="about">${esc(n.about ?? '')}</p>`
  if (n.kind === 'program') return `<li class="wfn" id="wfn-${esc(n.id)}">${head}<p class="small"><code>${esc(n.tool)} ${esc(n.program)}</code> · runs from the checkout, so a fix to it reaches every workflow.</p></li>`
  const providers = { fal: 'fal (paid)', agy: 'agy (subscription)', local: 'local (GPU, free)', import: 'Drop in a file' }
  return `<li class="wfn" id="wfn-${esc(n.id)}"><form data-node="${esc(n.id)}">${head}
    <div class="row">
      <label class="field">Provider <select class="input" name="provider" ${ro}>${state.models.kinds[n.kind].map((p) => `<option value="${p}" ${p === n.provider ? 'selected' : ''}>${providers[p]}</option>`).join('')}</select></label>
      <label class="field grow">Model <select class="input" data-kind="${n.kind}" name="model" ${ro}>${modelOptions(n.kind, n.provider, n.model)}</select></label>
      ${n.when ? `<label class="field check"><input type="checkbox" name="enabled" ${n.enabled === false ? '' : 'checked'} ${ro}> On</label>` : ''}
    </div>
    ${n.kind === 'image' ? `<label class="field">Prompt <textarea class="input" name="prompt" rows="4" ${ro}>${esc(n.prompt)}</textarea></label>` : ''}
    <label class="field">Settings <input class="input mono" name="params" value="${esc(JSON.stringify(n.params ?? {}))}" ${ro}></label>
    ${readOnly ? '' : `<div class="row end"><input class="input grow" name="note" placeholder="What this change is for (kept with the version)" maxlength="300"><button class="vx-button" data-vx-kind="main" type="submit">Save as new version</button></div>`}
    <p class="form-error" role="alert"></p></form></li>`
}

function modelOptions(kind, provider, model) {
  if (provider === 'import') return '<option value="">Supplied file</option>'
  return state.models.models[kind].filter((m) => m.provider === provider).map((m) =>
    `<option value="${esc(m.id)}" ${m.id === model ? 'selected' : ''}>${esc(m.label)}${m.cost ? ` · $${m.cost.toFixed(2)}` : ''}</option>`).join('')
}

function wireWorkflows() {
  $('#wf-detail').addEventListener('change', (e) => {
    if (e.target.name !== 'provider') return
    const model = e.target.form.model
    model.innerHTML = modelOptions(model.dataset.kind, e.target.value)
  })
  $('#wf-list').addEventListener('click', (e) => { const b = e.target.closest('.wf'); if (b) loadWorkflow(b.dataset.wf) })
  $('#wf-detail').addEventListener('submit', async (e) => {
    e.preventDefault()
    const f = e.target
    const err = f.querySelector('.form-error')
    err.textContent = ''
    try {
      const change = { provider: f.provider.value }
      if (f.model.value) change.model = f.model.value
      if (f.prompt) change.prompt = f.prompt.value
      if (f.enabled) change.enabled = f.enabled.checked
      try { change.params = JSON.parse(f.params.value || '{}') } catch { throw new Error('Settings must be JSON, like {"resolution": "2K"}') }
      await api('POST', `/api/workflows/${encodeURIComponent(state.wf)}/edit`, { node: f.dataset.node, change, note: f.note.value })
      await loadWorkflows(); loadWorkflow(state.wf)
    } catch (x) { err.textContent = x.message }
  })
}

// ---------- garage ----------
async function renderGarage() {
  const cars = await api('GET', '/api/garage')
  $('#garage').innerHTML = `<h2>Garage</h2>${cars.length ? `<ul class="garage">${cars.map((c) => {
    const job = state.jobs.find((j) => j.id === c.job)
    return `<li class="card"><b>${esc(c.title)}</b><small>${esc(c.id)}${c.brand ? ` · ${esc(c.brand)}` : ''} · ${ago(c.added)}</small>${job ? `<button class="link" data-job="${esc(c.job)}">Open its job</button>` : ''}<p class="small">${c.gates.fails ? `${c.gates.fails} gate row${c.gates.fails > 1 ? 's' : ''} failed when added` : 'every gate row passed'}</p></li>`
  }).join('')}</ul>` : '<p class="empty">No cars added yet. A car lands here when you add it from its review.</p>'}`
  $('#garage').onclick = (e) => { const b = e.target.closest('[data-job]'); if (b) { setView('queue'); select(b.dataset.job) } }
}

// ---------- live ----------
async function loadBrands() { state.brands = await api('GET', '/api/brands'); renderBrandPick() }
async function loadStatus() { state.status = await api('GET', '/api/status'); renderHealth() }

function live() {
  const es = new EventSource('/api/events')
  es.addEventListener('job', (e) => {
    const { job } = JSON.parse(e.data)
    const i = state.jobs.findIndex((j) => j.id === job.id)
    if (i >= 0) state.jobs[i] = job; else state.jobs.unshift(job)
    renderJobs()
    if (job.id === state.selected) scheduleDetail()
    clearTimeout(live.st); live.st = setTimeout(loadStatus, 500)
  })
  es.addEventListener('workflows', () => loadWorkflows())
  es.onerror = () => { $('#health').insertAdjacentHTML('beforeend', '') }
}

async function main() {
  for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => setView(t.dataset.view))
  wireNewCar(); wireDetail(); wireWorkflows()
  state.models = await api('GET', '/api/models')
  await Promise.all([loadStatus(), loadBrands(), loadWorkflows(), refreshJobs()])
  live()
  const follow = () => {
    const h = location.hash.slice(1)
    if (h.startsWith('job=')) { if (state.view !== 'queue') setView('queue'); if (h.slice(4) !== state.selected) select(h.slice(4)) }
    else if (['workflows', 'garage'].includes(h)) { if (state.view !== h) setView(h) }
    else if (state.jobs[0] && !state.selected) select(state.jobs[0].id)
  }
  window.addEventListener('hashchange', follow)
  follow()
}
main().catch((e) => { document.body.insertAdjacentHTML('afterbegin', `<p class="form-error">${esc(e.message)}</p>`) })
