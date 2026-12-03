// All searches run on a precomputed text index. Only the visible page of recording rows enters the DOM.
const clean = text => String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const matches = (text, words) => words.every(word => text.includes(word))
const terms = text => clean(text).split(' ').filter(Boolean)
export const nameOf = id => id.split('/').pop().replace(/\.wav$/i, '').replaceAll('_', ' ')
const seconds = value => Number(value.toFixed(value < 1 ? 3 : 2)) + ' s'
export const packName = pack => ({ nox: 'Nox', sonniss: 'Sonniss' })[pack] || pack
const urlFor = (route, key, value) => '/api/packs/' + route + '?' + new URLSearchParams({ [key]: value })
export const clipUrl = file => file.startsWith('recorded/') ? urlFor('clip', 'file', file) : '/audio/' + file


function recordingTitle(e) {
  const label = e.ucs && e.name.startsWith(e.ucs + '_') ? e.name.split('_')[1] : e.name
  return label.replaceAll('_', ' ').replace(/([a-z])([A-Z])/g, '$1 $2')
}

let catalogRequest
function catalog(api) {
  catalogRequest ??= api('/api/packs/catalog').then(entries => entries.map(e => ({
    ...e, title: recordingTitle(e), search: clean([e.name, e.id, e.library, e.ucs, e.comment].join(' ')),
  }))).catch(err => { catalogRequest = null; throw err })
  return catalogRequest
}

export function replacementPicker({el, api, cue, cues, monitor, saved, openCue}) {
  const browser = el('section', {class:'cm-browser', 'aria-label':'Replace recording'})
  const action = (label, onClick, cls = '') => el('button', {type:'button', class:'cm-button ' + cls, onClick}, label)
  const heading = (tag, text) => el(tag, {}, text)
  const notice = el('p', {role:'status', class:'cm-status'})
  const packSearch = el('input', {type:'search', 'aria-label':'Search pack recordings', placeholder:'Search both packs…'})
  const option = (value, label) => el('option', {value}, label)
  const pack = el('select', {'aria-label':'Sound pack'}, option('', 'Both packs'), option('nox','Nox'), option('sonniss','Sonniss'))
  const results = el('div', {class:'cm-results'})
  const editor = el('div', {class:'cm-editor'})
  const count = el('small', {})
  const sectionTitle = heading('h3','Suggested replacements')
  const player = monitor.player
  const play = monitor.play
  let entries = [], ranking = new Map(), candidate = null, limit = 8, busy = false, browse = false
  function listPacks() {
    const words = terms(packSearch.value)
    const searching = browse || words.length > 0
    const found = entries.filter(e => (!pack.value || pack.value === e.pack) && matches(e.search, words) &&
      (searching || (ranking.has(e.id) && !cue.from.includes(e.id))))
    sectionTitle.textContent = searching ? 'Pack recordings' : 'Suggested replacements'
    count.textContent = searching ? found.length.toLocaleString() + ' found' : 'Best matches first'
    // Put different takes within reach before filling the list with numbered variations.
    let choices = found
    if (!searching) {
      const seen = new Set(), separate = [], variants = []
      for (const e of found) {
        const family = e.pack + '/' + e.title.replace(/\b\d+\b/g, '').trim()
        if (seen.has(family)) variants.push(e)
        else separate.push(e)
        seen.add(family)
      }
      choices = separate.concat(variants)
    }
    results.replaceChildren(...choices.slice(0, limit).map(e => {
      const reason = ranking.get(e.id)?.reason
      return el('div', {class:'cm-result-row'},
        action('▶', () => play(urlFor('source','id',e.id), e.name), 'cm-list-play'),
        el('button', {type:'button', class:'cm-result', title:e.name, 'aria-pressed':String(candidate === e), onClick:() => selectTake(e)},
          el('span',{class:'cm-pack-label','data-pack':e.pack},packName(e.pack)),
          el('span',{class:'cm-result-name'},el('strong',{},e.title),
            el('small',{}, e.library, cue.from.includes(e.id) ? ' · In use' : reason ? ' · ' + reason : '')),
          el('span',{class:'cm-time'},seconds(e.dur))))
    }))
    results.querySelectorAll('.cm-list-play').forEach((button,i) => button.setAttribute('aria-label','Audition ' + choices[i].title))
    if (!found.length) results.append(el('p',{class:'cm-empty'},'No matching recordings.'))
    if (found.length > limit) results.append(action('Show more', () => { limit += 20; listPacks() }))
    if (!searching) results.append(action('Browse all recordings', () => { browse = true; limit = 40; listPacks() }))
  }
  function selectTake(e) {
    if (busy) return
    candidate = e
    play(urlFor('source','id',e.id), e.name)
    drawEditor(); listPacks()
    editor.querySelector('h3').focus({preventScroll:true})
    editor.scrollIntoView({block:'nearest'})
  }
  let start, length
  function drawEditor() {
    editor.replaceChildren()
    browser.classList.toggle('cm-editing', Boolean(candidate))
    if (!candidate) return
    const field = (label, node) => el('label', {}, label, node)
    start = el('input', { type: 'number', required: true, min: '0', max: candidate.dur, step: '0.001', value: 0 })
    length = el('input', { type: 'number', required: true, min: '0.001', max: Math.min(30, candidate.dur), step: '0.001', value: Math.min(candidate.dur, 30, Math.max(cue.duration, 0.5)).toFixed(3) })
    const usedBy = cues.filter(c => c.from.includes(candidate.id))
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
      el('h3', {tabindex:'-1',title:candidate.name}, candidate.title),
      el('small', {}, [packName(candidate.pack), candidate.library, seconds(candidate.dur)].join(' · ')),
      el('div', { class: 'cm-tools' }, action('▶  Full recording', () => play(urlFor('source', 'id', candidate.id), candidate.name)),
        action('Start at playhead', () => {
          if (new URL(player.currentSrc || location.href).searchParams.get('id') !== candidate.id) { notice.textContent = 'Play the full recording and seek to the start of your cut.'; return }
          cutAt(player.currentTime)
        })),
      el('div', {class:'cm-wave-wrap'}, wave, mark), el('div', { class: 'cm-cut' }, field('Start (s)', start), field('Length (s)', length), action('▶  Preview cut', () => void mutate('preview')), action('Assign to cue', () => void mutate('assign'), 'cm-primary')),
      el('p', {class:'cm-footnote'}, 'Replaces ' + (cue.files.length > 1 ? 'all ' + cue.files.length + ' variations' : 'this sound') + ' in the local game.'))
    if (usedBy.length) editor.append(el('div', {class:'cm-used'}, 'Used by ', ...usedBy.map(c => action(c.title, () => openCue(c.id)))))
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
    browser.setAttribute('aria-busy', 'true')
    notice.textContent = actionName === 'restore' ? 'Restoring…' : 'Preparing cut…'
    try {
      const res = await fetch('/api/packs/' + actionName, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      if (!res.ok) throw new Error((await res.json()).error || 'Request failed')
      if (actionName === 'preview') {
        const blob = await res.blob()
        play(URL.createObjectURL(blob), 'Cut · ' + candidate.name, cue.id.startsWith('beds/'))
        notice.textContent = 'Auditioning your cut'
      } else {
        await saved(actionName)
      }
    } catch (err) { notice.textContent = err.message }
    finally { busy = false; browser.removeAttribute('aria-busy') }
  }

  browser.append(el('div',{class:'cm-section-title'}, sectionTitle, count),
    el('div',{class:'cm-search-row'},packSearch,pack), notice, results, editor)
  if (cue.edited) browser.prepend(action('Restore original assignment', () => void mutate('restore')))
  packSearch.oninput = pack.onchange = () => { limit = 20; browse = false; listPacks() }
  results.textContent = 'Finding recordings…'
  Promise.all([catalog(api), api(urlFor('suggestions','id',cue.id))]).then(([all, sorted]) => {
    if (!browser.isConnected) return
    ranking = new Map(sorted.map((r,i) => [r.id,{reason:r.reason,index:i}]))
    entries = [...all].sort((a,b) => (ranking.get(a.id)?.index ?? all.length) - (ranking.get(b.id)?.index ?? all.length))
    listPacks()
  }).catch(err => { results.textContent = err.message })
  return browser
}
