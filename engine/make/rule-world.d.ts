// Type description of what a sandboxed rule can see (#2877).
// Grounded in:
//   - engine/rules/box.mjs (GUEST wrapper, `on`, `world` properties & helpers)
//   - engine/world.mjs (`people`, `residents`, `city`, `does` built-ins)
//   - engine/rules/{run,things,bodies,blows,hands,holding,living-city}.mjs
//   - engine/mind/{think,form}.mjs
//   - engine/about.mjs (`mark`, `near`)
//   - engine/page/{wear,moves,realms}.ts, engine/page/sound/{likes,patch,music/compose}.ts
//   - engine/plugins/*/world.mjs
//
// `WorldRequests` lists every entry of the world's `does` table (including bundled plugins)
// and nothing else; `engine/test/rule-check.mjs` verifies 1-to-1 parity.

type Place = readonly number[]
type Vec2Out = [number, number]
type Vec3Out = [number, number, number]

interface HeldItem {
  thing: string
  name: string
}

interface BodyCapabilities {
  pace?: number
  jump?: number
  climb?: number
  fly?: number
  fall?: number
  down?: Vec3Out
  cling?: boolean
}

interface LookBox {
  on?: 'head' | 'chest' | 'hip' | 'handR' | 'handL' | string
  at: Place
  size: Place
  colour: string
  shiny?: boolean
}

interface Look {
  coat?: string
  legs?: string
  hair?: string
  skin?: string
  shoes?: string
  tall?: number
  broad?: number
  wear?: string[]
  carry?: string | LookBox[]
  extra?: LookBox[]
}

interface MoveKey {
  t: number
  lean?: number
  twist?: number
  tilt?: number
  nod?: number
  turn?: number
  liftL?: number
  outL?: number
  bendL?: number
  liftR?: number
  outR?: number
  bendR?: number
  swingL?: number
  kneeL?: number
  swingR?: number
  kneeR?: number
  crouch?: number
  sit?: number
  rise?: number
  lie?: number
  aimL?: number
  aimR?: number
}

type MoveSpec = string | { keys: MoveKey[]; loop?: boolean; hold?: boolean }

interface Person {
  id: string
  name: string
  kind: 'page' | 'seat' | 'actor'
  mine: boolean
  at: Vec3Out
  yaw: number
  walking: boolean
  down: boolean
  sees?: string[]
  holds?: HeldItem
  stopped?: string
  follows?: string
  flees?: string
  thinking?: boolean
  can?: BodyCapabilities
  aloft?: boolean
  was?: string
  look?: Look
  person?: boolean
  move?: string
  fresh?: boolean
}

interface Resident {
  id: string
  at: Vec3Out
  yaw: number
  walking: boolean
  near: number
  look: Look
  tall: number
  broad: number
  seed?: number
  archetype?: string
  activity?: string
  lod?: number
  home?: Vec2Out
}

interface LivingThing {
  id: string
  name: string
  scheme: 'drive' | 'fly' | 'hover' | 'ride' | string
  at: Vec3Out
  yaw: number
  speed: number
  awake: boolean
  upright: boolean
  mine?: boolean
  driven?: boolean
  held?: boolean
  to?: Vec2Out
  own?: string
  tough?: number
  top?: number
  power?: number
  grip?: number
  steer?: number
  jump?: number
  seats: number
  riders?: string[]
  near: number | null
}

interface DistrictHeat {
  heat: number
  reputation: number
  attitude: string
  activeBolos: number
  recentIncidents: number
}

interface CityWitness {
  chainId: string
  witnessId: string
  state: string
  method: string
  kind: string
  district: string
  reportEndsAt: number
}

interface CityMood {
  dominant: string
  counts: Record<string, number>
  panicRatio: number
  totalNpcs: number
}

interface CitySmartObject {
  id: string
  name: string
  district?: string
  kinds?: string[]
  slotCount?: number
  claimedCount?: number
  at?: Vec3Out
  [key: string]: any
}

interface CityEvent {
  kind?: string
  district?: string
  at?: Vec3Out
  t?: number
  [key: string]: any
}

interface CitySnapshot {
  now?: number
  heat: number
  districts: Record<string, DistrictHeat>
  witnesses: CityWitness[]
  mood: CityMood
  smartObjects: CitySmartObject[]
  recentEvents: CityEvent[]
  directorBrief: string
}

interface RealmInfo {
  name: string
  about: string
  director?: boolean
}

// ── Event payloads ──────────────────────────────────────────────────────────

interface ActorRef {
  id: string
  name: string
  kind: 'page' | 'seat' | 'actor'
}

interface ActMet {
  kind: 'cells' | 'page' | 'seat' | 'actor'
  at: Vec3Out
  far: number
  material?: number
  id?: string
  name?: string
  mine?: boolean
  up?: number
}

interface StruckBy {
  kind: 'thrown' | 'thing' | 'loose'
  rule?: string
  from?: ActorRef
  material?: string
  tag?: string
  thing?: string
  called?: string
  id?: string
}

interface RefusedItem {
  do: string
  id?: string
  why: string
}

interface SeenRoundEntry {
  to: string
  far: number
  material: string | null
}

interface StartEvent {
  why: 'put' | 'changed' | 'restart' | 'woken' | string
}

interface SaidEvent {
  by: string
  name: string
  text: string
  at: Vec3Out
}

interface SpokeEvent {
  by: string
  rule: string
  id: string
  mine: boolean
  name: string
  text: string
  to: string
  at: Vec3Out
}

interface TickEvent {
  dt: number
}

interface NearEvent {
  who: string
  name: string
  actor?: string
  place?: string
  far: number
  at: Vec3Out
  left?: boolean
}

interface ThoughtEvent {
  id: string
  from?: string
  heard?: string
  ms?: number
  say?: string
  notes?: Record<string, any>
  failed?: string
  refused?: boolean
}

interface ReadEvent {
  id: string
  from?: string
  said?: string
  ms?: number
  notes?: Record<string, any>
  failed?: string
  refused?: boolean
}

interface ActEvent {
  by: string
  name: string
  action: string
  phase: 'tap' | 'down' | 'up'
  at: Vec3Out
  from: Vec3Out
  to: Vec3Out
  met: ActMet | null
  using?: HeldItem
}

interface PickEvent {
  by: string
  name: string
  show: string
  pick: string
  at: Vec3Out
}

interface HeldEvent {
  by: string
  name: string
  thing: string
  called: string
  at: Vec3Out
}

interface PutEvent {
  by: string
  name: string
  thing: string
  called: string
  at: Vec3Out
}

interface ThrownEvent {
  by: string
  name: string
  thing: string
  called: string
  at: Vec3Out
}

interface LandedEvent {
  at: Vec3Out
  speed: number
  met: string
  from?: ActorRef
  tag?: string
}

interface StruckEvent {
  whom: ActorRef & { mine?: boolean }
  by: StruckBy
  speed: number
  push: number
  at: Vec3Out
  up: number
}

interface RideEvent {
  by: string
  name: string
  thing: string
  on: boolean
}

interface CrossedEvent {
  line: string
  thing?: string
  own?: string
  riders?: string[]
  who?: string
  name?: string
  way: 1 | -1 | 'in' | 'out'
  at: Vec3Out
  speed: number
  when: number
}

interface ArrivedEvent {
  thing: string
  own?: string
  at: Vec3Out
}

interface BrokeEvent {
  thing: string
  own: string
}

interface RefusedEvent {
  what: RefusedItem[]
}

interface BuiltEvent {
  build: string
  cells?: number
  at?: Vec3Out
  low?: Vec3Out
  high?: Vec3Out
  cleared?: boolean
  back?: number
  left?: number
  waits?: string
  failed?: string
}

interface GroundEvent {
  ground: string
  at?: Vec3Out
  within?: number
  step?: number
  low?: number
  high?: number
  water?: any
  clear?: number
  town?: string | null
  most?: string
  h?: number[][]
  of?: any
  up?: number[][]
  find?: string
  found?: boolean
  far?: number
  room?: number
  rise?: number
  why?: string
  failed?: string
}

interface SeenEvent {
  look: string
  from: Vec3Out
  round?: SeenRoundEntry[]
  to?: Vec3Out
  clear?: boolean | null
  far?: number
  at?: Vec3Out
  material?: string
}

interface AskedEvent {
  ask: string
  by: string
  [key: string]: any
}

interface AnsweredEvent {
  ask: string
  by: string
  [key: string]: any
}

interface RuleEvents {
  start: StartEvent
  said: SaidEvent
  spoke: SpokeEvent
  tick: TickEvent
  near: NearEvent
  thought: ThoughtEvent
  read: ReadEvent
  act: ActEvent
  pick: PickEvent
  held: HeldEvent
  put: PutEvent
  thrown: ThrownEvent
  landed: LandedEvent
  struck: StruckEvent
  ride: RideEvent
  crossed: CrossedEvent
  arrived: ArrivedEvent
  broke: BrokeEvent
  refused: RefusedEvent
  built: BuiltEvent
  ground: GroundEvent
  seen: SeenEvent
  asked: AskedEvent
  answered: AnsweredEvent
}

// ── Request option shapes ───────────────────────────────────────────────────

interface ActorFields {
  take?: string
  at?: Place
  name?: string | null
  pace?: number | null
  jump?: number | null
  climb?: number | null
  fly?: number | null
  fall?: number | null
  to?: Place | null
  follow?: string | null
  flee?: string | null
  keep?: number
  reach?: number | null
  face?: Place
  look?: Look | null
  move?: MoveSpec | null
  aim?: Place | string | null
  say?: string
}

interface ThinkNoteSpec {
  ask: string
  is: 'yes/no' | 'words' | readonly string[] | readonly number[]
}

interface ThinkContext {
  district?: string
  weather?: string
  activity?: string
  mood?: string
  reputation?: number | string
  witnessed?: string | string[]
  nearby_made?: string | string[]
}

interface ThinkBeforeLine {
  who: string
  text: string
}

interface ThinkFields {
  who: string
  where?: string
  lately?: string
  context?: ThinkContext
  before?: ThinkBeforeLine[]
  heard?: string
  from?: string
  notes?: Record<string, ThinkNoteSpec> | null
  quiet?: boolean
  realm?: boolean
}

interface ReadFields {
  said: string
  from?: string
  listening?: string
  notes: Record<string, ThinkNoteSpec>
  realm?: boolean
}

interface GiveFields {
  thing: string
}

interface PersonFields {
  pace?: number | null
  jump?: number | null
  climb?: number | null
  fly?: number | null
  fall?: number | null
  down?: Place | null
  cling?: boolean | null
  look?: Look | null
  move?: MoveSpec | null
  aim?: Place | string | null
}

interface ClockFields {
  rate: number
  spare?: string[]
}

interface ThrowFields {
  from: string | Place
  at?: string | Place
  to?: Place
  speed?: number
  size?: number
  material?: string
  stays?: boolean
  tag?: string
  held?: boolean
}

interface PushFields {
  to: Place
  speed: number
}

interface DownFields {
  for?: number
}

interface BlastFields {
  at: Place
  radius?: number
  spark?: boolean
}

interface IgniteFields {
  at: Place
  radius?: number
}

interface DriveFields {
  go?: number
  turn?: number
  rise?: number
  jump?: boolean
  free?: boolean
  hold?: boolean
  to?: Place | readonly Place[] | null
  loop?: boolean
  pace?: number
}

interface SeatFields {
  on: string | null
}

interface ThingFields {
  like?: string | null
  at?: Place
  yaw?: number
  colour?: number
  tough?: number | null
  top?: number | null
  power?: number | null
  grip?: number | null
  steer?: number | null
  jump?: number | null
  for?: number
}

interface LineFields {
  from?: Place | null
  to?: Place
  at?: Place | null
  within?: number
}

interface OfferFields {
  word?: string | null
  hold?: boolean
  aim?: boolean
  key?: string | null
  to?: string | string[] | null
}

interface MarkFields {
  at: Place | null
  within?: number
}

interface ShowMeter {
  label?: string
  value: number
  of?: number
  colour?: string
}

interface ShowScore {
  label?: string
  value: number | string
}

interface ShowPick {
  id: string
  word: string
}

interface ShowFields {
  line?: string | null
  meters?: ShowMeter[] | null
  score?: number | string | ShowScore | null
  choice?: Array<string | ShowPick> | null
  to?: string | string[] | null
  hide?: boolean
}

interface StimulusOpts {
  at?: Place
  pos?: Place
  radius?: number
  loudness?: number
  severity?: number
  threat?: number
  decayMs?: number
  actorId?: string
  suspectId?: string
  reportable?: boolean
  district?: string
}

interface StimulusFields extends StimulusOpts {
  kind?: string
  id?: string
}

interface SocialOpts {
  by?: string
  from?: string
  seed?: number
  quiet?: boolean
  district?: string
}

interface SocialFields extends SocialOpts {
  action: string
}

interface SocialFullFields extends SocialFields {
  id?: string
  actorId?: string
}

interface AffordanceSlot {
  kind: string
  pos: Place
  yaw?: number
  capacity?: number
  tags?: string[]
}

interface SmartObjectFields {
  at?: Place | null
  pos?: Place
  name?: string
  size?: Place
  facing?: string
  affordances?: AffordanceSlot[] | { slots: AffordanceSlot[] }
  district?: string
  remove?: boolean
}

interface AskFields {
  of: string
  [key: string]: any
}

interface AnswerFields {
  to: string
  [key: string]: any
}

interface BuildFields {
  at?: Place
  parts?: readonly any[]
  clear?: boolean
}

interface GroundFields {
  at?: Place
  within?: number
  grid?: number
  find?: string
  near?: Place
  room?: number
  flat?: number
}

interface LookFields {
  from: string | Place
  to?: string | Place
  round?: boolean
}

interface MakeFields {
  wish: string
  for: string
  at?: Place
  hold?: boolean
}

interface MatterFields {
  of: string
  weighs: number | null
}

interface MusicFields {
  like?: string | null
  pace?: number | null
  mode?: string | null
  drive?: number | null
  now?: boolean
  lean?: number | null
  for?: number
}

interface PaintFields {
  at?: Place
  within?: number
  line?: readonly Place[]
  closed?: boolean
  colour?: string
  wide?: number
  fill?: number
  hide?: boolean
}

interface SoundPatchPieces {
  count: number
  over: number
  spread: number
}

interface SoundPatchAir {
  from: number
  to: number
  for: number
  gain: number
  q?: number
}

interface SoundPatch {
  how: string
  hard: number
  rough: number
  shape?: string
  modes?: readonly (readonly number[])[]
  pitch: number
  ring: number
  damp: number
  gain: number
  where?: number
  bend?: number
  waver?: number
  pieces?: SoundPatchPieces
  air?: SoundPatchAir
}

interface SoundFields {
  like?: string
  patch?: SoundPatch
  at?: Place
  on?: string
  force?: number
  size?: number
  note?: number
  notes?: readonly number[]
  pitch?: number
  gap?: number
  for?: number
  reach?: number
  as?: string
  stop?: boolean
  every?: number | null
}

interface WriteFields {
  ask: string
  for: string
  rule?: string
}

interface RisingHazardFields {
  height: number
  rate: number
}

interface CrumblingTrailFields {
  spacing: number
}

interface MaterialRuleFields {
  material: number
  bounce: number
  friction: number
}

interface TimedScoreFields {
  interval: number
  points: number
}

interface ExtractionFields {
  seconds: number
  x: number
  z: number
  radius: number
}

// ── World surface ───────────────────────────────────────────────────────────

interface WorldState {
  now: number
  people: Person[]
  residents: Resident[]
  things: LivingThing[]
  city: CitySnapshot
  others: string[]
  voiced: boolean
  realm: RealmInfo
  keep: Record<string, any>
  them: Person | null
  near(at: Place, within: number): Person[]
  who(id: string): Person | null
  sees(a: string, b: string): boolean
}

/** The one-object form of a request: `world.actor({ id: 'guide', at })` is `world.actor('guide', { at })`. */
type WithId<T> = T & { id: string }

/**
 * Every entry in the world's `does` table (built-ins + mini-game commands + bundled plugins).
 * Kept in 1-to-1 sync by `engine/test/rule-check.mjs`.
 */
interface WorldRequests {
  // Mini-game commands (engine/rules/run.mjs)
  risingLava(fields: RisingHazardFields): void
  risingFlood(fields: RisingHazardFields): void
  crumblingTrail(fields: CrumblingTrailFields): void
  material(fields: MaterialRuleFields): void
  timedScore(fields: TimedScoreFields): void
  extraction(fields: ExtractionFields): void

  // Built-in world requests (engine/world.mjs)
  actor(id: string, fields: ActorFields): void
  actor(fields: WithId<ActorFields>): void
  think(id: string, fields: ThinkFields): void
  think(fields: WithId<ThinkFields>): void
  read(id: string, fields: ReadFields): void
  read(fields: WithId<ReadFields>): void
  give(id: string, fields: GiveFields): void
  give(fields: WithId<GiveFields>): void
  take(id: string | { id: string }): void
  person(id: string, fields: PersonFields): void
  person(fields: WithId<PersonFields>): void
  throw(fields: ThrowFields): void
  push(id: string, fields: PushFields): void
  push(fields: WithId<PushFields>): void
  down(id: string, fields?: DownFields): void
  down(fields: WithId<DownFields>): void
  blast(fields: BlastFields): void
  ignite(fields: IgniteFields): void
  clock(fields: ClockFields): void
  drive(id: string, fields: DriveFields): void
  drive(fields: WithId<DriveFields>): void
  seat(id: string, fields: SeatFields): void
  seat(fields: WithId<SeatFields>): void
  thing(id: string, fields: ThingFields): void
  thing(fields: WithId<ThingFields>): void
  line(id: string, fields: LineFields): void
  line(fields: WithId<LineFields>): void
  offer(id: string, fields: OfferFields): void
  offer(fields: WithId<OfferFields>): void
  mark(id: string, fields: MarkFields): void
  mark(fields: WithId<MarkFields>): void
  show(id: string, fields: ShowFields): void
  show(fields: WithId<ShowFields>): void
  stimulus(kind: string, at: Place, opts?: StimulusOpts): void
  stimulus(kind: string, opts: StimulusOpts): void
  stimulus(fields: StimulusFields): void
  social(actorId: string, action: string, opts?: SocialOpts): void
  social(actorId: string, fields: SocialFields): void
  social(fields: SocialFullFields): void
  smartObject(id: string, fields: SmartObjectFields): void
  smartObject(fields: WithId<SmartObjectFields>): void

  // Bundled plugin requests (engine/plugins/*/world.mjs)
  ask(id: string, fields: AskFields): void
  ask(fields: WithId<AskFields>): void
  answer(id: string, fields: AnswerFields): void
  answer(fields: WithId<AnswerFields>): void
  build(id: string, fields: BuildFields): void
  build(fields: WithId<BuildFields>): void
  gone(id: string | { id: string }): void
  ground(id: string, fields: GroundFields): void
  ground(fields: WithId<GroundFields>): void
  look(id: string, fields: LookFields): void
  look(fields: WithId<LookFields>): void
  make(fields: MakeFields): void
  matter(fields: MatterFields): void
  music(fields: MusicFields): void
  paint(id: string, fields: PaintFields): void
  paint(fields: WithId<PaintFields>): void
  sound(fields: SoundFields): void
  write(fields: WriteFields): void
}

interface World extends WorldState, WorldRequests {}

declare function on<K extends keyof RuleEvents>(
  name: K,
  fn: (world: World, e: RuleEvents[K]) => void,
): void
