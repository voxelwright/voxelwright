// What the opening mission sounds like (#1972): its score and its voices. `intro-audio.mjs` builds the clips from this
// and writes the table the game reads (games/voxels-world/places/sf/intro/clips.ts).
const BAND = 'Cinematic 1970s San Francisco crime-thriller car chase score played by a real live band in one room, D minor, strict steady 120 BPM, dry close analog recording'
const END = 'Purely instrumental, no vocals, no speech, no sirens, no sound effects, no synthesizer lead.'

/**
 * Every section is in D minor at 120, so any one can hand over to any other on a beat. A loop is whole bars of its take
 * from `from` (where its first beat falls). Lyria plays a whole piece whatever it is asked for, so a single hit is cut
 * from where its band lands the last one: `from` to `to`, seconds into the kept take.
 */
export const INTRO_BPM = 120
export const INTRO_SCORE = [
  { id: 'bridge', from: 0.06, bars: 12, prompt: `${BAND}. Restrained tension: a palm-muted electric bass ostinato, ticking closed hi-hat, soft low tom pulse, one held low cello note underneath. Sparse, no melody, no brass, no build, the same quiet level throughout, leaves room for engine noise. ${END}` },
  { id: 'downtown', from: 0.06, bars: 12, prompt: `${BAND}. Full pursuit: driving live funk breakbeat drums, congas, fast growling electric bass riff, choppy wah guitar, urgent short string stabs and punchy low brass hits. Relentless from the first second, constant high energy, no intro, no breakdown. ${END}` },
  { id: 'hide', from: 0.06, bars: 8, prompt: `${BAND}. Holding your breath in a dark alley: almost silence, one very soft low cello drone, a slow muted bass-drum heartbeat, a rare faint bowed cymbal. No melody, no drums kit, no build, extremely sparse and quiet. ${END}` },
  { id: 'clear', from: 0.06, bars: 12, prompt: `${BAND}. The getaway worked: the same bass riff relaxed into an easy confident half-time groove, warm Rhodes electric piano chords, brushed snare, mellow flugelhorn, sunrise over the city, cool relief. Even level, no build. ${END}` },
  { id: 'smash', from: 26.44, to: 28.2, prompt: `${BAND}. One single enormous musical accent alone: low brass section, piano bass octave, timpani and bass drum all struck together once on the first beat, then left to ring into silence. Nothing else plays after the hit. ${END}` },
  { id: 'resolve', from: 26.83, to: 30.75, prompt: `${BAND}. A short final ending phrase: bass and drums land on one last unison hit, then a warm Rhodes D minor ninth chord and soft flugelhorn note ring out and fade to silence within eight seconds. ${END}` },
  // The last chord played backwards: it rises out of nothing for as long as the Core's bridge takes to appear, and stops.
  { id: 'print', take: 'resolve', from: 27.21, to: 28.81, backwards: true },
]

/**
 * Who speaks, and how. `voice` is one of the speech model's own, the same for every line a person has; `style` is how
 * the line is said. `over` is what it is heard through: a police radio (a narrow band, a squelch at each end) or a phone.
 */
export const INTRO_CAST = {
  Dispatch: { voice: 'Kore', over: 'radio', style: 'calm, clipped police dispatcher, brisk and flat' },
  'Unit 14': { voice: 'Orus', over: 'radio', style: 'sceptical patrol officer talking over a loud engine' },
  'Unit 22': { voice: 'Fenrir', over: 'radio', style: 'adrenaline, shouting over a siren, speaking rapidly' },
  Mack: { voice: 'Algenib', over: 'phone', style: 'dry, wry, low and quick, amused under pressure' },
}

/** Mack in his garage: heard in the room, not over a phone. Act 0's own lines are read from intro/radio.ts. */
export const MACK_LINES = {
  arrival: "Hah—they didn't lie about you. Half the force locks down the bridges and you still bring it in without a scratch on the paint.",
  core: "…Okay. Yeah. Nobody seals two bridges over a V12. Whoever's paying us forgot to mention this little brick under the hood.",
  case: "Look, the buyer's gonna need time to figure out what the hell we actually pulled out of Oakland—and how to even turn it on. Until then, your face is on every scanner from here to the Golden Gate.",
  name: "What's your name again? I might need someone with skills like yours.",
  id: "We're burning your old record and printing you a clean pass. Pick a face, punch in a name—make it something you'll actually answer to.",
  // The caption has the player's own name in it. The clip leaves it out (`spoken` in intro/radio.ts).
  hash: "Nice to meet you. Bad news: the bridges are running live ID checks right now, and it takes a while for a fresh hash to clear the city registry. So you're stuck inside San Francisco until it propagates.",
  bridges: "Honestly? Don't sweat it. Nothing's worth seeing past the toll booths anyway—bridge grid's been dead all week.",
  offer: "Here, you'll need this—had a customer for it, but they will not be picking it up. Take your pick.",
  keys: 'Solid choice. Keys are in it, plates are clean—for now.',
  heat: "One more thing before you hit the street. If the cops clock you again, you can come into the shop anytime and I'll help you lose the heat—scrub the transponder, swap the tags. Just make sure you're not followed. I don't need them tearing my bay apart.",
  hoshi: 'Hoshi WRT. All-wheel grip, eats San Francisco hills for breakfast. Built for tight corners and bad decisions.',
  valor: "Valor Duelist. Loud, heavy, sideways at thirty. If you want to shove a cruiser through a barrier, that's your hammer.",
  marconi: 'Marconi 3. Instant torque, whisper quiet. Slip past a patrol car before they even hear you roll.',
}
