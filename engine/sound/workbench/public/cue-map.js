// All searches run on a precomputed text index. Only the visible page of recording rows enters the DOM.
const clean = text => String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const matches = (text, words) => words.every(word => text.includes(word))
const terms = text => clean(text).split(' ').filter(Boolean)
const nameOf = id => id.split('/').pop().replace(/\.wav$/i, '').replaceAll('_', ' ')
const seconds = value => Number(value.toFixed(value < 1 ? 3 : 2)) + ' s'
const packName = pack => ({ nox: 'Nox', sonniss: 'Sonniss' })[pack] || pack
const urlFor = (route, key, value) => '/api/packs/' + route + '?' + new URLSearchParams({ [key]: value })
const clipUrl = file => file.startsWith('recorded/') ? urlFor('clip', 'file', file) : '/audio/' + file

export async function showCueMap(el, api, monitor) {
  const params = new URLSearchParams(location.search)
  document.title = 'Game cue map · Audio Workbench'
  const heading = (tag, text) => el(tag, {}, text)
  const action = (label, onClick, cls = '') => el('button', { type: 'button', class: 'cm-button ' + cls, onClick }, label)
  const link = el('a', { href: '/', class: 'cm-back' }, '← Workbench')
  const notice = el('span', { role: 'status', class: 'cm-status' })
  const header = el('header', { class: 'cm-header' }, el('div', {class:'cm-brand'}, link, heading('h1', 'Game cue map')), notice)
  const main = el('main', { class: 'cm-main' })
  const { player, transport } = monitor
  const page = el('div', { class: 'cue-map app' }, header, main, transport)
  document.body.replaceChildren(page)
  main.textContent = 'Loading game cues and recordings…'
  let cues, entries
  try {
    const data = await Promise.all([api('/api/packs/cues'), api('/api/packs/catalog')])
    cues = data[0]
    entries = data[1]
  } catch (err) {
    main.replaceChildren(el('div', { class: 'cm-unavailable' }, heading('h2', 'Cue map unavailable'), el('p', {}, err.message), el('a', { href: '/auth/login' }, 'Sign in as owner')))
    return
  }

  const byId = new Map(entries.map(e => [e.id, e]))
  for (const e of entries) e.search = clean([e.name, e.id, e.library, e.ucs, e.comment].join(' '))
  const indexCue = c => { c.search = clean([c.id, c.title, c.category, c.source, ...c.from].join(' ')) }
  cues.forEach(indexCue)
  cues.sort((a, b) => a.title.localeCompare(b.title))
  let cue = cues.find(c => c.id === params.get('cue')) || cues.find(c => c.id === 'sfx/world_step') || cues[0]
  let candidate = null, limit = 40, busy = false, objectUrl = null
  let uses = new Map()
  function indexUses() {
    uses = new Map()
    for (const c of cues) for (const id of new Set(c.from)) {
      if (!uses.has(id)) uses.set(id, [])
      uses.get(id).push(c)
    }
  }
  indexUses()
  function stop() {
    monitor.stop()
    player.removeAttribute('src')
    player.load()
    if (objectUrl) URL.revokeObjectURL(objectUrl)
    objectUrl = null
  }
  function play(url, title, loop = false) {
    stop()
    if (url.startsWith('blob:')) objectUrl = url
    monitor.play(url, title, loop)
  }
  document.addEventListener('keydown', event => {
    if (event.code === 'Space' && !event.ctrlKey && !event.metaKey && !event.target.closest('input,select,button,a,summary')) {
      event.preventDefault()
      document.querySelector('#pb-toggle').click()
    }
  })
  const search = (label, hint) => el('input', { type: 'search', 'aria-label': label, placeholder: hint, autocomplete: 'off' })
  const option = (value, text) => el('option', { value }, text)
  const cueSearch = search('Search game cues', 'Find an action, material, or source…')
  const kind = el('select', { 'aria-label': 'Filter game cues' }, option('', 'All game cues'), option('sfx/', 'Effects'), option('beds/', 'Looping beds'), option('edited', 'My assignments'))
  const cueList = el('div', { class: 'cm-cue-list' })
  const tally = el('small', {})
  const sidebar = el('aside', { class: 'cm-sidebar', 'aria-label': 'Game cues' },
    el('div', { class: 'cm-sidebar-head' }, el('div', { class: 'cm-section-title' }, heading('h2', 'Game cues'), tally), cueSearch, kind), cueList)
  const assigned = el('section', { class: 'cm-assigned', 'aria-label': 'Current assignment' })
  const packSearch = search('Search pack recordings', 'Search recordings, libraries, or descriptions…')
  const pack = el('select', { 'aria-label': 'Sound pack' }, option('', 'Both packs'), option('nox', 'Nox'), option('sonniss', 'Sonniss'))
  const results = el('div', { class: 'cm-results' })
  const count = el('small', { role: 'status' })
  const editor = el('div', { class: 'cm-editor' })
  const browser = el('section', { class: 'cm-browser', 'aria-label': 'Pack recordings' },
    el('div', { class: 'cm-section-title' }, heading('h2', 'Pack recordings'), count),
    el('div', { class: 'cm-search-row' }, packSearch, pack), results, editor)
  const listBack = action('← Game cues', () => { page.dataset.mobile = 'list'; cueSearch.focus() }, 'cm-mobile-back')
  const mobileTitle = el('span', {class:'cm-mobile-title'})
  header.append(el('div', {class:'cm-mobile-nav'}, listBack, mobileTitle))
  const detail = el('div', { class: 'cm-detail' }, assigned, browser)
  main.replaceChildren(sidebar, detail)
  page.dataset.mobile = params.has('cue') ? 'detail' : 'list'

  function listCues() {
    const words = terms(cueSearch.value)
    const found = cues.filter(c => (kind.value === 'edited' ? c.edited : c.id.startsWith(kind.value)) && matches(c.search, words))
    tally.textContent = String(found.length)
    cueList.replaceChildren(...found.map(c => el('div', {class:'cm-cue-row', 'data-active':String(c === cue)},
      el('button', {type:'button', class:'cm-list-play', 'aria-label':'Play ' + c.title, onClick:() => play(clipUrl(c.files[0]), c.title, c.id.startsWith('beds/'))}, '▶'),
      el('button', {
      type: 'button', class: 'cm-cue', 'aria-current': c === cue ? 'true' : 'false', onClick: () => selectCue(c),
    }, el('strong', {}, c.title), el('small', {}, c.category + ' · ' + (c.from.length ? c.source.split('+').map(packName).join(' + ') : 'Generated'))))))
    if (!found.length) cueList.append(el('p', { class: 'cm-empty' }, 'No matching game cues.'))
  }
  function selectCue(c) {
    if (busy) return
    stop()
    cue = c
    candidate = null
    notice.textContent = ''
    const url = new URL(location.href)
    url.searchParams.set('cue', cue.id)
    history.replaceState(null, '', url)
    page.dataset.mobile = 'detail'
    listCues(); drawCue(); drawEditor(); listPacks()
    detail.scrollTop = 0
  }
  function drawCue() {
    if (!cue) { assigned.textContent = 'No game sound bank is installed.'; browser.hidden = true; return }
    mobileTitle.textContent = cue.title
    const isBed = cue.id.startsWith('beds/')
    const takes = cue.files
    const variation = el('select', { 'aria-label': 'Current variation' }, ...takes.map((_, i) => option(String(i), 'Variation ' + (i + 1) + ' of ' + takes.length)))
    const playKey = action('▶  Play current', () => play(clipUrl(takes[Number(variation.value)]), cue.title, isBed))
    const provenance = cue.from.map(id => {
      const recording = byId.get(id)
      const label = packName(id.split(':')[0]) + ' · ' + nameOf(id)
      return el('li', {}, recording ? action(label, () => {
        pack.value = recording.pack
        packSearch.value = recording.name
        selectTake(recording)
      }, 'cm-source-link') : label)
    })
    if (!provenance.length) provenance.push(el('li', {}, cue.source || 'Game sound bank'))
    const sources = el('details', { class: 'cm-sources', open: provenance.length === 1 },
      el('summary', {}, 'Source ' + (provenance.length === 1 ? 'recording' : 'recordings (' + provenance.length + ')')), el('ul', {}, provenance))
    assigned.replaceChildren(el('small', { class: 'cm-kicker' }, isBed ? 'LOOPING BED' : 'GAME EFFECT', '  /  ', cue.category),
      heading('h2', cue.title), el('code', {}, cue.id),
      el('div', { class: 'cm-tools' }, playKey, takes.length > 1 ? variation : null, el('span', {}, seconds(cue.duration)), cue.edited ? action('Restore original', () => void mutate('restore')) : el('span')),
      sources)
    if (cue.cut) assigned.append(el('small', {}, 'Assigned cut · ' + seconds(cue.cut.start) + ' start · ' + seconds(cue.cut.duration) + ' length'))
  }
  function listPacks() {
    const words = terms(packSearch.value)
    const found = entries.filter(e => (!pack.value || pack.value === e.pack) && matches(e.search, words))
    count.textContent = found.length.toLocaleString() + (found.length === 1 ? ' match' : ' matches')
    results.replaceChildren(...found.slice(0, limit).map(e => {
      const n = uses.get(e.id)?.length || 0
      return el('div', {class:'cm-result-row'},
        el('button', {type:'button', class:'cm-list-play', 'aria-label':'Audition ' + e.name, onClick:() => play(urlFor('source', 'id', e.id), e.name)}, '▶'),
        el('button', { type: 'button', class: 'cm-result', 'aria-pressed': String(e === candidate), onClick: () => selectTake(e) },
        el('span', { class: 'cm-pack-label', 'data-pack': e.pack }, packName(e.pack)),
        el('span', { class: 'cm-result-name' }, el('strong', {}, e.name.replaceAll('_', ' ')), el('small', {}, e.library, n ? ' · Used by ' + n + (n === 1 ? ' cue' : ' cues') : '')),
        el('span', { class: 'cm-time' }, seconds(e.dur))))
    }))
    if (!found.length) results.append(el('p', { class: 'cm-empty' }, 'No recordings match. Try a shorter search or choose both packs.'))
    if (found.length > limit) results.append(action('Show more recordings', () => { limit += 40; listPacks() }))
  }
  function selectTake(e) {
    if (busy) return
    candidate = e
    notice.textContent = ''
    play(urlFor('source', 'id', e.id), e.name.replaceAll('_', ' '))
    drawEditor(); listPacks()
    editor.querySelector('h3').focus({preventScroll:true})
    editor.scrollIntoView({ block: 'nearest' })
  }
  let start, length
  function drawEditor() {
    editor.replaceChildren()
    browser.classList.toggle('cm-editing', Boolean(candidate))
    if (!candidate) return
    const field = (label, node) => el('label', {}, label, node)
    start = el('input', { type: 'number', required: true, min: '0', max: candidate.dur, step: '0.001', value: 0 })
    length = el('input', { type: 'number', required: true, min: '0.001', max: Math.min(30, candidate.dur), step: '0.001', value: Math.min(candidate.dur, 30, Math.max(cue.duration, 0.5)).toFixed(3) })
    const usedBy = uses.get(candidate.id) || []
    const wave = el('canvas', {class:'cm-wave', 'aria-label':'Source waveform. Click to set the cut start.'})
    const mark = el('span', {class:'cm-cut-mark', 'aria-hidden':'true'})
    const updateMark = () => {
      const left = Math.min(1, Math.max(0, Number(start.value) / candidate.dur))
      mark.style.left = left * 100 + '%'
      mark.style.width = Math.min(1 - left, Math.max(0, Number(length.value) / candidate.dur)) * 100 + '%'
    }
    start.oninput = length.oninput = updateMark
    updateMark()
    const sourceUrl = urlFor('source', 'id', candidate.id)
    const cutAt = at => {
      start.value = Math.max(0, Math.min(at, candidate.dur - 0.05)).toFixed(3)
      length.value = Math.min(Number(length.value), candidate.dur - Number(start.value)).toFixed(3)
      updateMark()
    }
    wave.onclick = ev => cutAt(candidate.dur * ev.offsetX / wave.clientWidth)
    void api(urlFor('waveform', 'id', candidate.id)).then(data => {
      if (wave.isConnected) {
        const peak = Math.max(0.001, ...data.peaks)
        monitor.waveform(wave, { peaks: data.peaks.map(p => p / peak), url: sourceUrl, tone: 'draft' })
      }
    }).catch(() => { wave.hidden = true })
    editor.append(el('div',{class:'cm-section-title'},el('small', {class:'cm-kicker'}, 'SELECTED RECORDING'),action('Close editor', () => { if (!busy) {candidate = null; drawEditor(); listPacks(); packSearch.focus()} })),
      el('h3', {tabindex:'-1'}, candidate.name.replaceAll('_', ' ')),
      el('small', {}, [packName(candidate.pack), candidate.library, seconds(candidate.dur)].join(' · ')),
      el('div', { class: 'cm-tools' }, action('▶  Full recording', () => play(urlFor('source', 'id', candidate.id), candidate.name)),
        action('Start at playhead', () => {
          if (new URL(player.currentSrc || location.href).searchParams.get('id') !== candidate.id) { notice.textContent = 'Play the full recording and seek to the start of your cut.'; return }
          cutAt(player.currentTime)
        })),
      el('div', {class:'cm-wave-wrap'}, wave, mark), el('div', { class: 'cm-cut' }, field('Start (s)', start), field('Length (s)', length), action('▶  Preview cut', () => void mutate('preview')), action('Assign to cue', () => void mutate('assign'), 'cm-primary')),
      el('p', {class:'cm-footnote'}, 'Replaces ' + (cue.files.length > 1 ? 'all ' + cue.files.length + ' variations' : 'this sound') + ' in the local game.'))
    if (usedBy.length) editor.append(el('div', {class:'cm-used'}, 'Used by ', ...usedBy.map(c => action(c.title, () => selectCue(c)))))
  }
  async function mutate(actionName) {
    if (busy) return
    const body = { id: cue.id, revision: cue.revision }
    if (actionName !== 'restore') {
      Object.assign(body, { source: candidate.id, start: start.valueAsNumber, duration: length.valueAsNumber })
      if (!start.reportValidity() || !length.reportValidity() || body.start + body.duration > candidate.dur + 0.0005) {
        notice.textContent = 'Choose a start and length within the recording.'; return
      }
    }
    busy = true
    page.setAttribute('aria-busy', 'true')
    notice.textContent = actionName === 'restore' ? 'Restoring…' : 'Preparing cut…'
    try {
      const res = await fetch('/api/packs/' + actionName, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      if (!res.ok) throw new Error((await res.json()).error || 'Request failed')
      if (actionName === 'preview') {
        const blob = await res.blob()
        play(URL.createObjectURL(blob), 'Cut · ' + candidate.name, cue.id.startsWith('beds/'))
        notice.textContent = 'Auditioning your cut'
      } else {
        const changed = await res.json()
        Object.assign(cue, changed)
        indexCue(cue); indexUses()
        stop()
        candidate = null
        listCues(); drawCue(); drawEditor(); listPacks()
        notice.textContent = actionName === 'restore' ? 'Original assignment restored' : 'Assigned · reload the game to hear it'
        assigned.scrollIntoView({ block: 'nearest' })
      }
    } catch (err) { notice.textContent = err.message }
    finally { busy = false; page.removeAttribute('aria-busy') }
  }
  cueSearch.oninput = kind.onchange = listCues
  packSearch.oninput = pack.onchange = () => { limit = 40; listPacks() }
  listCues(); drawCue(); listPacks()
}
