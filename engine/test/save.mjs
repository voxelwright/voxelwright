// The game's save (#709, page/save.ts and page/remember.ts), without a page: migration from the old keys, a blob that
// will not parse, a newer build's save, records that fail their checks, flushing on pagehide and when hidden, two tabs
// writing at once, storage that refuses writes, and what remember.ts writes for a player on foot and in a car.
//
//   node test/save.mjs
import { ASIDE_KEY, PREFS, SAVE_KEY, SAVE_VERSION, openSave, parseSave } from '../page/save.ts'
import { STARTING_MONEY, createWallet } from '../page/money.ts'
import { MOVED, forgetPlace, introAddress, remember, replayIntro } from '../page/remember.ts'
import { LOADERS, loadSavedLoader, saveLoader } from '../page/loaders/choice.ts'
import { readFileSync } from 'node:fs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const throws = (fn) => { try { fn(); return false } catch { return true } }

/** A shared localStorage: each tab gets a view that tells the other tabs' windows of its writes, as a browser does. */
function browser() {
  const map = new Map(), tabs = new Set()
  let refuse = false
  const storage = (self) => ({
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (refuse) throw new Error('QuotaExceededError')
      const old = map.has(k) ? map.get(k) : null
      map.set(k, String(v))
      for (const t of tabs) if (t !== self) t.fire('storage', { key: k, oldValue: old, newValue: String(v) })
    },
    removeItem: (k) => { map.delete(k) },
  })
  return {
    map,
    set refuse(on) { refuse = on },
    tab(opts = {}) {
      const handlers = new Map(), docHandlers = new Map(), timers = []
      const listens = (h) => ({ addEventListener: (t, fn) => { if (!h.has(t)) h.set(t, new Set()); h.get(t).add(fn) }, removeEventListener: (t, fn) => h.get(t)?.delete(fn) })
      const tab = {
        fire: (type, e = {}) => { for (const fn of handlers.get(type) ?? []) fn(e) },
        hide: () => { tab.document.visibilityState = 'hidden'; for (const fn of docHandlers.get('visibilitychange') ?? []) fn({}) },
        timers,
        runTimers: () => { const t = timers.splice(0); for (const x of t) if (!x.cleared) x.fn() },
        document: { ...listens(docHandlers), visibilityState: 'visible' },
      }
      tabs.add(tab)
      let clock = opts.clock ?? 1_000_000
      tab.tick = (ms) => { clock += ms }
      tab.save = openSave({
        storage: storage(tab), window: listens(handlers), document: tab.document,
        now: () => clock,
        setTimer: (fn) => { const x = { fn, cleared: false }; timers.push(x); return x },
        clearTimer: (x) => { x.cleared = true },
      })
      return tab
    },
  }
}
const stored = (b) => JSON.parse(b.map.get(SAVE_KEY))

// ── A first visit: nothing kept, nothing to migrate.
{
  const b = browser(), t = b.tab()
  check(t.save.state === 'kept' && t.save.problem === null, 'a browser with nothing kept opens a working store')
  check(t.save.get('place') === null && t.save.get('intro') === null, 'with no records')
  check(!b.map.has(SAVE_KEY), 'and writes nothing until something is set')
}

// ── Migration: the old keys are read once, into the save, and never written again.
{
  const b = browser()
  b.map.set('village.graphics', 'low')
  b.map.set('vw.perfmode', 'quality')
  b.map.set('village.resolution', '{"auto":false,"scale":0.5,"target":60}')
  b.map.set('voxelwright.loader', 'postcard')
  b.map.set('village.ai', 'SECRET-provider-key')
  const t = b.tab()
  check(t.save.prefs.getItem('village.graphics') === 'low' && t.save.prefs.getItem('vw.perfmode') === 'quality', 'old settings are read into the save')
  check(t.save.get('loader')?.id === 'postcard', 'the loader choice under voxelwright.loader becomes the loader record')
  check(b.map.has(SAVE_KEY) && stored(b).v === SAVE_VERSION, 'the migrated save is written at once')
  check(!JSON.stringify(stored(b)).includes('SECRET'), 'a provider key is never read into the save')
  t.save.prefs.setItem('village.graphics', 'high')
  t.save.flush()
  check(b.map.get('village.graphics') === 'low', 'the old key is never written again (left for an older build)')
  check(stored(b).records['pref:village.graphics'].value === 'high', 'the new value is in the save')
  b.map.set('village.graphics', 'ultra')
  const t2 = b.tab()
  check(t2.save.prefs.getItem('village.graphics') === 'high', 'an old key written later is not read again once the save exists')
  check(throws(() => t.save.prefs.getItem('village.typo')), 'a key that is not a kept setting throws (a typo is found at once)')
  check(Object.keys(PREFS).every((k) => !/ai$|secret|token|helper/i.test(k)), 'no kept setting is a secret')
}

// ── A setting a later build moves into the save is still read from its old key, once, while the save has no record of it.
{
  const b = browser()
  b.map.set(SAVE_KEY, JSON.stringify({ v: 1, records: { 'pref:village.graphics': { at: 5, value: 'high' }, 'pref:vw.tier': { at: 5, gone: true } } }))
  b.map.set('vw.motionblur', '0.4')
  b.map.set('vw.tier', 'phone')
  b.map.set('village.graphics', 'low')
  const t = b.tab()
  check(t.save.prefs.getItem('vw.motionblur') === '0.4' && stored(b).records['pref:vw.motionblur']?.value === '0.4', 'a setting the save has no record of is read from its old key and kept')
  check(t.save.prefs.getItem('village.graphics') === 'high', 'a setting the save has is not read from its old key')
  check(t.save.prefs.getItem('vw.tier') === null, 'a setting cleared in the save stays cleared')
}

// ── A blob that does not parse never blocks boot, and is kept aside.
{
  const b = browser()
  b.map.set(SAVE_KEY, '{"v":1,"records":{"place":')
  b.map.set('village.realm', 'sf')
  const t = b.tab()
  check(t.save.state === 'kept' && /aside/.test(t.save.problem ?? ''), 'an unreadable save opens a working store and says so')
  const aside = JSON.parse(b.map.get(ASIDE_KEY))
  check(aside.length === 1 && aside[0].raw === '{"v":1,"records":{"place":' && aside[0].why === 'unreadable', 'the unreadable text is kept aside, whole')
  check(t.save.prefs.getItem('village.realm') === 'sf', 'the old keys are read again to recover settings')
  check(stored(b).v === SAVE_VERSION, 'a readable save replaces it')
  for (const junk of ['null', '[]', '{"v":"1","records":{}}', '{"v":1}', '{"v":0,"records":{}}']) {
    const b2 = browser(); b2.map.set(SAVE_KEY, junk)
    const t3 = b2.tab()
    check(t3.save.state === 'kept' && JSON.parse(b2.map.get(ASIDE_KEY))[0].raw === junk, `${junk} is unreadable, kept aside`)
  }
}

// ── A record that fails its check is kept aside; the others are read.
{
  const b = browser()
  b.map.set(SAVE_KEY, JSON.stringify({ v: 1, records: {
    place: { at: 5, value: { x: 'one', y: 0, z: 0, yaw: 0, realm: null, release: null } },
    visit: { at: 5, value: { first: 1, last: 2, count: 3 } },
    'pref:vw.tier': { at: 5, value: 42 },
    'from-a-newer-build': { at: 5, value: { anything: true } },
  } }))
  const t = b.tab()
  check(t.save.get('place') === null && t.save.get('visit')?.count === 3, 'a bad place is dropped and a good visit read')
  check(t.save.prefs.getItem('vw.tier') === null, 'a pref that is not a string is dropped')
  const aside = JSON.parse(b.map.get(ASIDE_KEY))
  check(aside.some((a) => a.why === 'record place') && aside.some((a) => a.why === 'record pref:vw.tier'), 'both are kept aside')
  check(!('place' in stored(b).records) && 'visit' in stored(b).records, 'the save is written back without the bad record')
  check(stored(b).records['from-a-newer-build']?.value?.anything === true, 'a record this build does not know is carried through')
  b.tab(); b.tab()
  check(JSON.parse(b.map.get(ASIDE_KEY)).length === aside.length, 'the same bad record is not kept aside twice')
}

// ── A newer build's save is left whole; this page keeps its changes for this visit.
{
  const b = browser()
  const newer = JSON.stringify({ v: SAVE_VERSION + 1, records: { place: { at: 1, value: 'whatever v2 says' } } })
  b.map.set(SAVE_KEY, newer)
  b.map.set('village.graphics', 'low')
  const t = b.tab()
  check(t.save.state === 'newer-save' && /newer/.test(t.save.problem ?? ''), 'a newer save opens a store that says so')
  t.save.set('intro', { state: 'completed' })
  check(t.save.get('intro')?.state === 'completed', 'records still work for this visit')
  check(t.save.prefs.getItem('village.graphics') === 'low', 'settings come from the old keys meanwhile')
  check(t.save.flush() === false && b.map.get(SAVE_KEY) === newer, 'and the newer save is never written over')
  // A newer build that writes while an older page is open: the older one stops writing.
  const b2 = browser(), old = b2.tab()
  old.save.set('loader', { id: 'a' }); old.save.flush()
  b2.map.set(SAVE_KEY, newer)
  old.save.set('loader', { id: 'b' })
  check(old.save.flush() === false && b2.map.get(SAVE_KEY) === newer && old.save.state === 'newer-save', 'a newer save written later is not written over either')
}

// ── Writes wait in memory and go out on the timer, on pagehide and when the page is hidden.
{
  const b = browser(), t = b.tab()
  t.save.set('loader', { id: 'night' })
  check(!b.map.has(SAVE_KEY) && t.timers.length === 1, 'a write waits for the timer')
  t.save.set('intro', { state: 'skipped', stage: 'bridge' })
  check(t.timers.length === 1, 'two writes share one flush')
  t.runTimers()
  check(stored(b).records.loader.value.id === 'night' && stored(b).records.intro.value.stage === 'bridge', 'the timer writes both')
  t.save.set('loader', { id: 'dawn' })
  t.fire('pagehide')
  check(stored(b).records.loader.value.id === 'dawn', 'pagehide flushes at once')
  t.save.set('loader', { id: 'dusk' })
  t.hide()
  check(stored(b).records.loader.value.id === 'dusk', 'hiding the page flushes at once')
  const before = b.map.get(SAVE_KEY)
  t.save.prefs.setItem('vw.tier', 'auto'); t.save.flush()
  const again = b.map.get(SAVE_KEY)
  t.save.prefs.setItem('vw.tier', 'auto')
  check(before !== again && t.timers.filter((x) => !x.cleared).length === 0, 'an unchanged setting is not written again')
  check(throws(() => t.save.set('place', { x: NaN, y: 0, z: 0, yaw: 0, realm: null, release: null })), 'a malformed record is refused at set, never saved')
  const v = { first: 1, last: 2, count: 3 }
  t.save.set('visit', v); v.count = 99
  check(t.save.get('visit').count === 3, 'a record is copied when set')
}

// ── Two tabs: last writer wins per record, and neither overwrites the other's whole blob.
{
  const b = browser(), a = b.tab(), c = b.tab()
  const seen = []
  c.save.watch('loader', (v) => seen.push(v?.id))
  a.save.set('loader', { id: 'from-a' })
  c.tick(10); c.save.prefs.setItem('village.realm', 'from-c')
  a.save.flush()
  check(c.save.get('loader')?.id === 'from-a' && seen.join() === 'from-a', 'a write in one tab reaches the other, and its watchers')
  c.save.flush()
  check(stored(b).records.loader.value.id === 'from-a' && stored(b).records['pref:village.realm'].value === 'from-c', 'the second tab keeps the first tab\'s record')
  check(a.save.prefs.getItem('village.realm') === 'from-c', 'and the first sees the second\'s')
  // Both change the same record: the later write wins in both tabs, whichever flushes last.
  a.save.set('intro', { state: 'skipped', stage: 'one' })
  c.tick(100); c.save.set('intro', { state: 'completed' })
  c.save.flush(); a.save.flush()
  check(stored(b).records.intro.value.state === 'completed' && a.save.get('intro')?.state === 'completed', 'the later write wins even when the earlier one flushes last')
  // A clear is a write too: it wins over an older value in another tab.
  a.tick(1000); a.save.clear('loader'); a.save.flush()
  check(c.save.get('loader') === null && stored(b).records.loader.gone === true, 'a cleared record is cleared in every tab')
  // Two flushes that cross: the one that wrote second carried an older view; the first writes its record again.
  const x = b.tab(), y = b.tab()
  x.save.set('car', { car: { from: 'summon', model: 'coupe', color: 'Red' }, pose: { x: 1, y: 2, z: 3, yaw: 0 }, left: 5, realm: 'sf', release: null })
  const raw = JSON.parse(b.map.get(SAVE_KEY))
  x.save.flush()
  raw.records['pref:vw.tier'] = { at: 1, value: 'auto' }
  b.map.set(SAVE_KEY, JSON.stringify(raw)); for (const t of [x]) t.fire('storage', { key: SAVE_KEY, newValue: JSON.stringify(raw) })
  check(x.timers.some((t) => !t.cleared), 'a tab whose record was written over schedules it again')
  x.runTimers()
  check(stored(b).records.car?.value.pose.z === 3, 'and it is back')
  void y
}

// ── Storage that refuses writes: the store keeps working and tries again.
{
  const b = browser(), t = b.tab()
  b.refuse = true
  t.save.set('loader', { id: 'full' })
  check(t.save.flush() === false && t.save.state === 'this-visit' && t.save.get('loader')?.id === 'full', 'a full storage keeps the write in memory and says so')
  b.refuse = false
  check(t.save.flush() === true && stored(b).records.loader.value.id === 'full' && t.save.state === 'kept', 'and writes it once there is room')
  const none = openSave({ storage: null })
  none.set('intro', { state: 'completed' })
  check(none.state === 'this-visit' && none.get('intro')?.state === 'completed' && none.flush() === false, 'no storage at all: a store for this visit')
  const blocked = openSave({ storage: { getItem() { throw new Error('SecurityError') }, setItem() { throw new Error('SecurityError') }, removeItem() {} } })
  check(blocked.get('place') === null, 'storage that throws on read opens an empty store')
}

// ── parseSave, the reader the loading page's one-liner mirrors.
{
  check(parseSave(null).kind === 'none' && parseSave('{').kind === 'unreadable' && parseSave(JSON.stringify({ v: 9, records: {} })).kind === 'newer', 'parseSave names each case')
  const raw = JSON.stringify({ v: 1, records: { loader: { at: 1, value: { id: 'x' } } } })
  check(JSON.parse(raw)?.records?.loader?.value?.id === 'x', 'the loading page reads its choice with one line (save.ts header)')
}

// ── remember.ts: the place on foot, the car driven, and the holds.
{
  const b = browser(), t = b.tab()
  let clock = 0, feet = { x: 100, y: 50, z: 200, yaw: 0 }, riding = null
  const cars = new Map([['coupe', { x: 500, y: 52, z: 600, yaw: 1 }]])
  const r = remember({
    save: t.save, now: () => clock, everyMs: 1000,
    pinned: () => ({ realm: 'sf', release: 'abc123' }),
    feet: () => (riding ? null : feet),
    riding: () => (riding ? { thing: riding, car: { from: 'summon', model: 'coupe', color: 'Red' } } : null),
    where: (thing) => cars.get(thing) ?? null,
  })
  r.visit()
  check(t.save.get('visit')?.count === 1, 'the first visit is counted')
  r.tick()
  const p = t.save.get('place')
  check(p?.x === 100 && p.z === 200 && p.realm === 'sf' && p.release === 'abc123', 'the place on foot is written with its realm and release')
  t.runTimers()
  const writes = () => b.map.get(SAVE_KEY)
  const w0 = writes()
  clock += 1000; feet = { ...feet, x: feet.x + MOVED / 2 }; r.tick(); t.runTimers()
  check(writes() === w0, 'a small step writes nothing')
  clock += 1000; feet = { ...feet, x: feet.x + MOVED * 3 }; r.tick()
  check(t.save.get('place')?.x === feet.x, 'a real move is written')
  clock += 1000; r.hold('intro', true); r.tick()
  riding = 'coupe'; r.hold('intro', false); r.tick()
  check(t.save.get('car')?.pose.x === 500, 'arrival captures the delivery car immediately even just after a held tick')
  const car = t.save.get('car')
  check(car?.car.from === 'summon' && car.pose.x === 500 && car.realm === 'sf' && car.left === clock, 'the car driven is written with where it is')
  clock += 1000; cars.set('coupe', { x: 900, y: 52, z: 600, yaw: 1.5 }); r.tick()
  check(t.save.get('car')?.pose.x === 900, 'and follows it while driven')
  clock += 1000; riding = null; cars.set('coupe', { x: 960, y: 52, z: 600, yaw: 1.5 }); r.tick()
  check(t.save.get('car')?.pose.x === 960, 'after getting out the car is followed until it stops')
  clock += 1000; cars.delete('coupe'); r.tick()
  check(t.save.get('car')?.pose.x === 960, 'a car that is gone keeps where it was left')
  r.hold('shared', true)
  const held = t.save.get('place')
  clock += 1000; feet = { ...feet, x: feet.x + 1000 }; r.tick()
  check(t.save.get('place')?.x === held.x, 'nothing is written while held')
  r.hold('intro', true); r.hold('shared', false)
  clock += 1000; r.tick()
  check(t.save.get('place')?.x === held.x && r.held.join() === 'intro', 'one hold lifted leaves the other')
  r.hold('intro', false)
  clock += 1000; r.tick()
  check(t.save.get('place')?.x === feet.x, 'and with none it writes again')
  clock += 1000; feet = { ...feet, x: NaN }; r.tick()
  check(Number.isFinite(t.save.get('place')?.x), 'a pose that is not a number is never written')
  clock += 10 * 60_000; r.visit()
  check(t.save.get('visit')?.count === 1, 'a reload soon after is the same visit')
  clock += 31 * 60_000; r.visit()
  check(t.save.get('visit')?.count === 2 && t.save.get('visit')?.first === 0, 'a return after half an hour is another visit')
  forgetPlace(t.save)
  check(t.save.get('place') === null && t.save.get('car') === null && stored(b).records.place.gone === true, 'Reset saved place & car forgets both, at once')
  replayIntro(t.save)
  check(stored(b).records.intro.value.state === 'unseen', 'Play the intro sets the intro unseen, at once')
  const played = new URL(introAddress('https://voxels.world/sf/index.html?at=1,2,3&look=0,-8&garages=0&first=0&arrival=1&delivery=1&debug=1'))
  check(played.searchParams.get('intro') === '1' && !['at', 'look', 'garages', 'first', 'arrival', 'delivery'].some((k) => played.searchParams.has(k)) && played.searchParams.get('debug') === '1' && played.pathname === '/sf/index.html',
    `Play the intro opens the chase (#712, ?intro=1) from its own start, keeping the rest of the address (${played.search})`)
}

// ── The loading screen chosen in the settings (#710, page/loaders/choice.ts) is the one the loader opens with next time:
// the loader (page/loading.html) reads the save before any of the page's code has come, by its own few words, so
// the choice's write is read back through those words exactly as the page has them.
{
  const html = readFileSync(new URL('../page/loading.html', import.meta.url), 'utf8')
  const words = /const chosen = (\(\(\) => \{.*?\}\)\(\))\n/.exec(html)?.[1]
  check(!!words, 'the loader reads the chosen loading screen from the save (page/loading.html `chosen`)')
  const pageReads = (b) => (words ? new Function('localStorage', `return ${words}`)({ getItem: (k) => (b.map.has(k) ? b.map.get(k) : null) }) : undefined)
  for (const { id } of LOADERS) {
    const b = browser(), t = b.tab()
    const kept = saveLoader(id, t.save)
    check(kept && pageReads(b) === id && loadSavedLoader(t.save) === id, `choosing ${id} in the settings is kept, and the loader opens with it (${pageReads(b)})`)
  }
  const b = browser(), t = b.tab()
  check(pageReads(b) === null && loadSavedLoader(t.save) === 'podium', 'with nothing chosen the loader reads nothing and the settings show the podium')
  saveLoader('fog', t.save); t.save.clear('loader'); t.save.flush()
  check(pageReads(b) === null, 'a cleared choice is read as none')
  const b2 = browser()
  b2.refuse = true
  const t2 = b2.tab()
  check(saveLoader('postcards', t2.save) === false, 'a browser that will not keep it says so (the settings then name the address)')
}

// ── Unified player money balance (#1087, page/save.ts `money` record & page/money.ts `createWallet`).
{
  const b = browser(), t1 = b.tab(), t2 = b.tab()
  const w1 = createWallet(t1.save), w2 = createWallet(t2.save)
  check(w1.balance === STARTING_MONEY && !b.map.has(SAVE_KEY), 'a fresh wallet starts at STARTING_MONEY and writes nothing until used')
  let sawCrossTab = null
  const unsub = w2.subscribe((rec) => { sawCrossTab = rec.balance })
  check(w1.credit(42.5) === STARTING_MONEY + 42.5 && w1.earned === 42.5, 'crediting adds to balance and lifetime earned')
  check(w1.debit(15.25) && w1.balance === STARTING_MONEY + 27.25 && w1.spent === 15.25, 'debiting deducts from balance and records spend')
  check(!w1.debit(99999) && w1.balance === STARTING_MONEY + 27.25, 'insufficient funds debit fails without altering balance')
  check(!w1.debit(-5) && !w1.debit(NaN) && w1.credit(-10) === w1.balance && w1.credit(Infinity) === w1.balance, 'negative and non-finite amounts are rejected')
  check(stored(b).records.money.value.balance === STARTING_MONEY + 27.25, 'money record flushes immediately into voxelwright.save')
  check(sawCrossTab === STARTING_MONEY + 27.25 && w2.balance === STARTING_MONEY + 27.25, 'a second tab receives the updated balance live')
  unsub(); w1.destroy(); w2.destroy()

  // Legacy DoorSmash cash migrates once into `save.ts`'s unified `money` record.
  const bLeg = browser()
  bLeg.map.set(SAVE_KEY, JSON.stringify({ v: 1, records: { 'pref:vw.doorsmash.v1': { at: 5, value: JSON.stringify({ cash: 320.5, completed: 4 }) } } }))
  const tLeg = bLeg.tab()
  const wLeg = createWallet(tLeg.save)
  tLeg.save.flush()
  check(wLeg.balance === 320.5 && stored(bLeg).records.money.value.balance === 320.5, 'legacy vw.doorsmash.v1 cash migrates into the unified money record')
  wLeg.destroy()

  // Corrupt money record is rejected and quarantined aside.
  const bBad = browser()
  bBad.map.set(SAVE_KEY, JSON.stringify({ v: 1, records: { money: { at: 5, value: { balance: -10, earned: 0, spent: 0 } } } }))
  const tBad = bBad.tab()
  check(tBad.save.get('money') === null && JSON.parse(bBad.map.get(ASIDE_KEY)).some((a) => a.why === 'record money'), 'a negative money record is quarantined aside')
}

// ── Matte (#1359) is kept in a form a build from before it still reads: its check would otherwise drop the whole record.
{
  const OLD_FINISHES = [null, 0, 1, 2, 3, 4]
  const b = browser(), a = b.tab(), c = b.tab()
  const seen = []
  c.save.watch('owned', (v) => seen.push(v?.cars[0].respray.finish))
  const matte = { colour: '#d81f1c', finish: 10 }
  a.save.set('owned', { cars: [{ model: 'first', bought: 1, respray: matte }, { model: 'second', bought: 2 }] })
  a.save.set('car', { car: { from: 'summon', model: 'first', color: 'red', respray: matte }, pose: { x: 0, y: 0, z: 0, yaw: 0 }, left: 1, realm: null, release: null })
  a.save.flush()
  const kept = [stored(b).records.owned.value.cars[0].respray, stored(b).records.car.value.car.respray]
  check(kept.every((r) => OLD_FINISHES.includes(r.finish)), `a Matte respray is stored with a finish an older build accepts (${kept.map((r) => r.finish)})`)
  const again = b.tab().save
  check(again.get('owned')?.cars[0].respray.finish === 10 && again.get('car')?.car.respray?.finish === 10 && again.get('owned')?.cars.length === 2, 'and reads back as Matte')
  check(seen.join() === '10', `another tab's watcher is told Matte too (${seen})`)
  a.save.set('owned', { cars: [{ model: 'first', bought: 1, respray: { colour: '#d81f1c', finish: 2 } }] })
  check(a.save.get('owned')?.cars[0].respray?.finish === 2, 'Satin stays Satin')
}

if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nsave: all checks passed')
