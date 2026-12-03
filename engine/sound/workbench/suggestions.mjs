// Rank by sound family, action and material. The authored recipes provide positive examples
// even after a user changes the assignment. There is no remote service on the audition path.
import { BEDS, SFX } from '../packs/map.mjs'

const families = [
  'footstep footsteps step shoe boots', 'walk walking', 'run running', 'metal metallic steel iron aluminium',
  'wood wooden timber floorboard', 'earth dirt dirtyground soil', 'grass grassy lawn',
  'shingle gravel pebbles pebble', 'rock stone concrete paving', 'landing land', 'jump jumping',
  'water wet splash splashing puddle', 'skid skids skidding squeal slipping tire tyre',
  'bell chime bells ringing ding', 'horn honk honking', 'electric electromagnetic electronic',
  'hum drone buzz buzzing', 'hit impact thud knock striking', 'break breaking shatter smash',
  'cloth fabric shirt flapping', 'pat pats slap', 'bounce bouncing pop ball racket volleyball',
  'vehicle traffic car truck automotive', 'ambience ambiance ambient atmosphere',
  'wind gust windy breeze', 'crowd voices people walla', 'fire flame burning crackle',
]
const aliases = new Map()
for (const family of families) for (const word of family.split(' ')) aliases.set(word, family.split(' ')[0])
const stop = new Set('essentials nox sound series mono stereo audio world combat delivery amb sfx beds the and for vol esm of on in to at with from during'.split(' '))
function words(text) {
  const raw = text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z]+/g) || []
  return new Set(raw.filter(w => w.length > 1 && !stop.has(w)).map(w => aliases.get(w) || w))
}
// Describe the intended action as well as the foley used to stand in for it.
const targets = {
  combat_tennis_net: 'cloth fabric shirt pat flap rustle net',
  combat_tennis_bounce: 'ball bounce volleyball rubber hollow thump',
  combat_tennis_pop: 'racket ball volleyball slap pop hit',
  combat_tennis_frame: 'racket wood knock tap rim impact',
  combat_ricochet: 'metal ping file tire iron whistle',
  delivery_eat: 'eating meat bite crunch chewing',
  delivery_finger: 'horn honk comical buzzer',
  world_scooter_bell: 'bell shimmer ding taps',
  tire: 'skid squeal rubber tire',
  turbo: 'whistle fan whine turbine',
  ev_hum: 'electromagnetic dashboard hum loop',
  waymo_avas: 'synth reactor electronic hum loop',
}

export function recordingRanker(entries) {
  const index = entries.map(e => ({
    e, name: words(e.ucs && e.name.startsWith(e.ucs + '_') ? e.name.split('_')[1] : e.name),
    tags: words([e.ucs, e.comment].join(' ')),
  }))
  const frequency = new Map()
  for (const { name, tags } of index) for (const term of new Set([...name, ...tags])) {
    frequency.set(term, (frequency.get(term) || 0) + 1)
  }
  const weight = term => Math.log(1 + entries.length / (1 + (frequency.get(term) || 0)))
  const cache = new Map()
  return function rank(id, title) {
    if (cache.has(id)) return cache.get(id)
    const [kind, key] = id.split('/')
    const patterns = kind === 'beds' ? [BEDS[key]?.take].filter(Boolean) : (SFX[key]?.from || []).map(s => s.take)
    const curated = index.filter(({ e }) => patterns.some(p => p instanceof RegExp ? p.test(e.id) : e.id.includes(p)))
    const profile = new Map()
    for (const record of curated) for (const term of record.name) {
      profile.set(term, (profile.get(term) || 0) + weight(term) / curated.length)
    }
    for (const term of words(key + ' ' + title)) profile.set(term, 2 * weight(term) + (profile.get(term) || 0))
    for (const term of words(targets[key] || '')) profile.set(term, 4 * weight(term))
    if (kind === 'sfx' && key.startsWith('world_step')) profile.set('walk', weight('walk') * 2)
    // For these cues the defining sound matters more than descriptive colour (e.g. a bell vs. a shimmering UI effect).
    const anchor = {world_scooter_bell:'bell', delivery_finger:'horn', tire:'skid', delivery_eat:'eating'}[key]
    const recipeIds = new Set(curated.map(r => r.e.id))
    const ranked = []
    for (const { e, name, tags } of index) {
      let score = 0, strongest = 0, reason = ''
      for (const [term, value] of profile) {
        const part = name.has(term) ? value : tags.has(term) ? value * 0.24 : 0
        score += part
        if (part > strongest) { strongest = part; reason = term }
      }
      if (!score) continue
      score /= Math.sqrt(4 + name.size)
      if (anchor && !name.has(anchor)) score *= 0.4
      if (kind === 'beds' && e.dur < 2) score *= 0.25
      if (recipeIds.has(e.id)) { score += 100; reason = 'Same sound recipe' }
      ranked.push({ id: e.id, score, reason })
    }
    ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    const result = ranked.map(({id, reason}) => ({id, reason:reason === 'Same sound recipe' ? 'Alternate take' : 'Matches ' + reason}))
    cache.set(id, result)
    return result
  }
}
