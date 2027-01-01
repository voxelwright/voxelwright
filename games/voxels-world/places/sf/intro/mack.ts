// Acts 1 and 2. The intro owns the camera only inside Bay 2 and during the cut to North Beach.
// Each saved scene can be reconstructed without the pursuit, a living Thing id or a pending callback.
import { ground, unpin } from '../../../../../engine/page/bay.ts'
import { playDeliverySfx } from '../../../../../engine/page/delivery-sound.ts'
import type { GaragesFeature } from '../features/garages.ts'
import { DELIVERY_GARAGE, outOf, standing, toWorld, type Bay } from '../garages.ts'
import { huskStreet } from '../../../../../engine/page/husk-car.ts'
import { expectModel } from '../../../../../engine/page/husk-residency.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { PlayFeaturesDeps } from '../main/play-features.ts'
import { headingQuat } from '../../../../../engine/page/main/types.ts'
import { FREE_ROAM, pickupSettled } from '../north-beach-course.ts'
import { coatOf, type Respray } from '../../../../../engine/page/paint.ts'
import { chosenSkin, mySkin, setSkin } from '../../../../../engine/page/player-look.ts'
import type { PhoneOS } from '../../../../../engine/page/phone.ts'
import { save } from '../../../../../engine/page/save.ts'
import { TORO } from './act-zero.ts'
import { bayStage, MACK, MACK_SKIN, type BayStage, type Shot } from './bay-stage.ts'
import { FACES, STARTERS, checkpoint, starterCar, type BayCheckpoint, type Driver, type Identity, type Starter } from '../../../../../engine/page/driver.ts'
import { mackUi, type MackUi } from './mack-ui.ts'
import { mackMessage } from './messages.ts'
import { modelSettled, OPENING_WAIT_S, waitForOpeningCar } from './opening.ts'
import { localSpeech } from './radio.ts'

const speech = {
  arrival: "Hah—half the force locks down the bridges and you still bring it in clean.",
  core: "…Okay. Nobody seals two bridges over a V12. What is this brick under the hood?",
  case: "Buyer needs time to figure out what we pulled from Oakland. Locking it up—you're on every scanner now.",
  name: "What's your name? We're burning your old record.",
  id: "Pick a face, punch in a name—make it something you'll answer to.",
  hash: (name: string) => `Nice to meet you, ${name}. Bad news: bridge grid's dead with live ID checks—you're stuck in SF until the hash clears.`,
  offer: "You'll need clean wheels. Customer never showed—take your pick.",
  keys: 'Solid choice. Keys are in it, plates are clean.',
  heat: "If the cops clock you again, duck in here unfollowed and I'll swap your tags. Go.",
}

/** The car the picker opens on. Its model loads while Mack talks, and the camera stays on him until it has. */
const FIRST: Starter = 'hoshi_wrt'
/** The longest he is held past his line (seconds). A car later than this is the picker's to explain. */
const HOLD_S = 6

const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))

type Scene = BayCheckpoint['stage']
export interface MackStory {
  readonly scene: Scene | null
  readonly resuming: boolean
  begin(toro: Thing | null): void
  tick(dt: number): void
  lights(sink: LocalLightSink): void
  skip(): void
  destroy(): void
}

export function mackStory(d: PlayFeaturesDeps, garages: GaragesFeature, phone: PhoneOS,
  reach: (x: number, z: number) => Promise<void>, installValet: () => void, finish: (scene: string) => void): MackStory {
  const { alive, avatar, carSummon } = d
  const voice = () => d.getEars()?.voice ?? null
  const speaker = localSpeech()
  const saved = checkpoint(save)
  let scene: Scene | null = null
  let bay: Bay, ui: MackUi, stage: BayStage | null = null
  let identity: Identity, driver: Driver
  let shot: Shot | null = null, elapsed = 0, duration = 0, held = false
  let unexpect: (() => void) | null = null
  let toro: Thing | null = null, starter: Thing | null = null
  let servicePaint: Respray | null | undefined
  let wanted: Starter | null = null, showing: Starter | null = null, bringing = false
  let currentFace = 0, generation = 0, streetTime = 0, ping = false
  let waitingForDriver = false
  let leave: (() => void) | null = null
  const modal = (on: boolean) => {
    if (on && !leave) {
      phone.closePhone()
      leave = d.controls.push({ name: 'mack', solid: true, text: true, still: true, neutralMovement: true })
    }
    if (!on && leave) { leave(); leave = null }
    document.documentElement.classList.toggle('mack-scene', on)
    alive.race.hold = on
    alive.race.keep = on
    if (on && alive.riding) d.carWheels.cool(alive.riding.id)
  }
  const remember = (value: BayCheckpoint) => {
    if (!d.opening.resumeAt('driver' in value ? { ...value, respray: servicePaint } : value)) return false
    scene = value.stage
    return true
  }
  const discard = (car: Thing | null) => {
    if (car?.alive) alive.vanish(car, { suppressDismount: true })
  }
  function removeStage() {
    speaker.stop()
    stage?.destroy()
    stage = null
    shot = null
    unexpect?.()
    unexpect = null
    void avatar.setNpc(MACK, null)
  }
  function destroy() {
    if (!scene) return
    generation++
    removeStage()
    if (starter && starter !== alive.riding) discard(starter)
    modal(false)
    garages.reserveBay(false)
    ui.destroy()
    scene = null
  }
  function skip() {
    if (!scene) return
    const from = scene
    destroy()
    finish(from)
  }
  function error(message: string, retry: () => void) {
    if (!scene) return
    shot = null
    speaker.stop()
    modal(true)
    ui.error(message, retry)
    d.finishLoading()
  }

  async function face(index: number) {
    if (shot !== 'id') return
    const token = ++generation
    currentFace = index
    stage?.setPhoto(null, index)
    try {
      // Mack has already loaded the character renderer. A photo is a scene
      // actor with its own skin, never an override on a roaming city resident.
      await d.folk.characters!.load(FACES[index])
      if (token !== generation) return
      stage?.setPhoto(FACES[index], index)
      ui.ready()
    } catch {
      if (token === generation) ui.ready('Photo unavailable. Try another face.')
    }
  }
  async function print(name: string) {
    if (!name || shot !== 'id') return
    const token = ++generation
    const next = { name, avatar: FACES[currentFace] }
    try {
      await avatar.use(next.avatar)
      if (token !== generation) return
      identity = next
      if (!remember({ stage: 'starter', identity })) return
      // The face on a new ID is the one worn from now on, whatever was picked before it (#2447).
      setSkin(next.avatar)
      playDeliverySfx(voice(), 'scan')
      cue('hash')
    } catch {
      if (token === generation) ui.ready('Couldn’t print. Select a face to retry.')
    }
  }

  async function make(model: Starter, outside = false) {
    const at = standing(bay)
    if (outside) {
      const [x, z] = toWorld(bay.fit, bay.lane, -65)
      at.x = x; at.z = z; at.y = d.core.feet_at(x, z)
      at.yaw -= Math.PI / 2
    }
    return build(model, at)
  }
  async function build(model: Starter, at: ReturnType<typeof standing>) {
    const choice = starterCar(model, servicePaint)
    const car = await carSummon.remake({ model, color: choice.color, respray: choice.respray && coatOf(choice.respray) }, at, null, undefined, true)
    if (car) d.carKinds.set(car, { from: 'summon', ...choice })
    return car
  }
  // One live body on the mark at a time. Superseded async loads are retired before the
  // next preview, and a button can only award the exact car currently on the floor.
  const showcasing = () => shot === 'offer' || shot === 'cars'
  const describe = (model: Starter) => {
    if (shot !== 'cars') return
    ui.ready()
    speaker.say(voice(), 'Mack', STARTERS[model].bark)
  }
  async function preview(model: Starter) {
    if (!showcasing()) return
    if (model === showing && starter?.alive && !starter.state?.wrecked) { describe(model); return }
    wanted = model
    if (bringing) return
    bringing = true
    while (wanted && showcasing()) {
      const asked: Starter = wanted
      wanted = null
      discard(starter)
      starter = null
      showing = null
      const car = await make(asked).catch(() => null)
      const live = () => showcasing() && !wanted
      const loaded = car && await waitForOpeningCar(alive, car, live)
      if (!live()) { discard(car); continue }
      if (!loaded || !car) {
        discard(car)
        ui.ready('Car unavailable. Pick another or tap again.')
        break
      }
      showing = asked
      starter = car
      unexpect?.()
      unexpect = null
      describe(asked)
    }
    bringing = false
  }
  function seat(car: Thing) {
    carSummon.adopt(car)
    alive.mount(car)
    if (alive.riding !== car) return false
    // A story mount (including a reload) has no previous on-foot body.
    // Let the normal door animation place the player on their first exit.
    d.exitOnFoot()
    waitingForDriver = false
    // Mount pushes its own input mode. Keys and heat dialogue still own the controls.
    if (leave) { leave(); leave = null; modal(true) }
    return true
  }
  async function take() {
    if (shot !== 'cars' || bringing) return
    if (!showing || !starter?.alive || starter.state?.wrecked) {
      ui.ready('Car unavailable. Pick another or tap again.')
      return
    }
    const car = starter, token = ++generation
    driver = { ...identity, starter: showing }
    ui.wait()
    const result = await d.opening.giveKeys(driver, () =>
      generation === token && car.alive && !car.state?.wrecked && seat(car)).catch(() => false)
    if (token !== generation) return
    if (!result) {
      error('Couldn’t hand over the keys. Try choosing your car again.', () => cue('cars'))
      return
    }
    scene = 'keys'
    playDeliverySfx(voice(), 'seal')
    cue('keys')
  }
  function cue(next: Shot) {
    speaker.stop()
    shot = next
    elapsed = 0
    duration = Infinity
    held = false
    if (next === 'shutter' || next === 'open') {
      ui.wait()
      duration = next === 'shutter' ? 1.4 : 0.68
    } else if (next === 'id') {
      if (!remember({ stage: 'id' })) return
      ui.id(speech.id)
      speaker.say(voice(), 'Mack', speech.id)
    } else if (next === 'keys' && save.state !== 'kept') {
      // This line waits for acknowledgement. Further checkpoints retry the write.
      ui.line('This browser couldn’t save your ID and keys. You can drive now, but reloading may lose your choice.',
        'Save unavailable', 'Continue this visit')
    } else if (next === 'cars') {
      ui.cars()
    } else {
      if (next === 'offer') {
        discard(toro)
        toro = null
        void preview(FIRST)
      }
      const text = next === 'hash' ? speech.hash(identity.name) : speech[next]
      ui.line(text, next === 'hash' ? 'Mack  ·  Hash queued — Propagating…' : 'Mack',
        next === 'name' ? 'Use terminal' : next === 'offer' ? 'Choose car' : next === 'heat' ? 'Drive out' : 'Continue')
      speaker.say(voice(), 'Mack', text)
      duration = Math.max(3.0, text.split(' ').length / 3.4 + 0.6)
    }
    stage?.update(next, 0, 0)
  }
  function next() {
    switch (shot) {
      case 'shutter': cue('arrival'); break
      case 'arrival': cue('core'); break
      case 'core': cue('case'); break
      case 'case': cue('name'); break
      case 'name': cue('id'); break
      case 'hash':
        // The next shot is the car itself.
        if (!modelSettled(huskStreet(), FIRST) && elapsed < duration + HOLD_S) {
          if (!held) ui.line(speech.hash(identity.name), 'Mack', 'Bringing it out…')
          held = true
        } else cue('offer')
        break
      case 'offer': cue('cars'); break
      case 'keys': cue('heat'); break
      case 'heat': cue('open'); break
      case 'open': drive(); break
    }
  }
  function directions() {
    if (scene === 'exit') ui.banner('Mack’s Bay 2', 'Drive out onto South Van Ness')
    else ui.banner('South Van Ness', 'Take your new ride for a spin')
  }
  function drive() {
    removeStage()
    if (!remember({ stage: 'exit', driver })) return
    modal(false)
    directions()
  }
  function street() {
    garages.reserveBay(false)
    if (!remember({ stage: 'street', driver })) return
    streetTime = 0
    directions()
  }
  function message() {
    if (!remember({ stage: 'message', driver })) return
    phone.registerApp(mackMessage(() => {
      if (scene !== 'message') return false
      // BayOS can mount Valet during the chime. Only the issued car belongs
      // in its cached list, even when a replay lets you drive another one.
      const issued = save.get('driver') ?? driver
      if (issued.starter !== driver.starter) servicePaint = undefined
      if (!remember({ stage: 'handoff', driver: issued })) return false
      ui.dismissMessage()
      Object.assign(d.garageChoice, starterCar(issued.starter, servicePaint))
      installValet()
      elapsed = 0
      return save.state === 'kept' ? true : 'visit'
    }))
    ui.message()
    ping = true
  }
  // Use the delivery's physical landing check, but leave the order, destination and wages alone.
  async function arrive() {
    const token = ++generation
    if (phone.activeAppId === 'messages') phone.goHome()
    modal(true)
    ui.banner('Valet installed — Summon your ride anywhere', save.state === 'kept' ? 'North Beach' : 'This visit only · Progress couldn’t be saved', true)
    const x = Math.round(FREE_ROAM.x * 10), z = Math.round(FREE_ROAM.z * 10)
    const inner = d.getInner(), pins: object[] = []
    let fresh: Thing | null = null
    try {
      const issued = save.get('driver')
      if (issued && mySkin() !== driver.avatar) await avatar.use(mySkin())
      if (generation !== token) return
      driver = issued ?? driver
      await reach(x, z)
      const missing = await ground(inner, x - 50, z - 50, x + 51, z + 51, 1, 8000, pins)
      if (generation !== token) return
      const y = d.core.feet_at(x, z)
      if (missing || inner !== d.getInner() || !(y > 0)) throw new Error('Street unavailable')
      d.getStreetLife()?.warmAt(x, z)
      if (!starter?.alive || starter.state?.wrecked || alive.riding !== starter || starter.modelId !== driver.starter) {
        fresh = await build(driver.starter, { x, y, z, yaw: FREE_ROAM.yaw })
        if (!fresh || !await waitForOpeningCar(alive, fresh, () => generation === token)) throw new Error('Starter unavailable')
        if (generation !== token) { discard(fresh); return }
        discard(starter)
        if (!seat(fresh)) throw new Error('Seat unavailable')
        starter = fresh
      }
      const car = starter
      const settled = pickupSettled(car.state, x, y, z)
      alive.place(car, [x, y + 8, z], headingQuat(car.motor.front, FREE_ROAM.yaw - Math.PI / 2))
      const until = performance.now() + 10000
      while (performance.now() < until) {
        await frame()
        if (generation !== token) return
        if (!car.alive || car.state?.wrecked || alive.riding !== car || inner !== d.getInner()) break
        // A slow mover can report five positions inside the landing zone
        // while the car is still falling. Resume scoring on wheel contact.
        if (!settled(car.state, alive.where(car, 'solver')?.at, alive.asleep(car)) || (car.state?.feet ?? 0) < 2) continue
        const banner = ui
        d.resetTaa()
        scene = null
        modal(false)
        finish('done')
        d.finishLoading()
        banner.banner('Intro complete', save.state === 'kept' ? 'Welcome to San Francisco' : 'Playing this visit only · Couldn’t save progress')
        setTimeout(() => banner.destroy(), 4800)
        return
      }
      throw new Error('Car has not landed')
    } catch (e) {
      if (fresh && fresh !== alive.riding) discard(fresh)
      // The player gets one message for every reason. Which it was is for whoever has to mend it.
      console.warn(`North Beach: ${e instanceof Error ? e.message : e}`)
      if (token === generation) error('North Beach didn’t load. Try the drive again.', () => void arrive())
    } finally { unpin(pins) }
  }

  async function load(point: BayCheckpoint) {
    const token = ++generation
    const live = () => token === generation
    modal(true)
    ui.wait()
    scene = point.stage
    shot = null
    try {
      if ('driver' in point) {
        driver = point.driver
        servicePaint = point.respray
        await avatar.use(chosenSkin() ?? driver.avatar)
        if (!live()) return
        if (point.stage === 'handoff') {
          Object.assign(d.garageChoice, starterCar(driver.starter, servicePaint))
          elapsed = -Infinity
          garages.reserveBay(false)
          await arrive()
          return
        }
      }
      garages.reserveBay(true)
      const end = performance.now() + 12000
      while (live()) {
        const found = garages.bays.find(b => b.site.id === DELIVERY_GARAGE)
        if (found) { bay = found; break }
        if (performance.now() > end) throw new Error('Bay unavailable')
        await frame()
      }
      if (!live()) return
      const outside = point.stage === 'street' || point.stage === 'message'
      if ('driver' in point) {
        discard(starter)
        const car = await make(driver.starter, outside)
        if (!live()) { discard(car); return }
        starter = car
        if (!car || !await waitForOpeningCar(alive, car, live) || !seat(car)) throw new Error('Starter unavailable')
        if (!live()) return
        if (outside || point.stage === 'exit') {
          modal(false)
          if (point.stage === 'exit') drive()
          else {
            garages.reserveBay(false)
            if (point.stage === 'street') street()
            else message()
          }
          d.finishLoading()
          return
        }
      } else if (point.stage === 'reveal') {
        const [x, z] = toWorld(bay.fit, bay.lane, 40)
        const at = { x, z, y: bay.fit.floorYCells, yaw: standing(bay).yaw + Math.PI }
        if (toro?.alive) alive.place(toro, [x, at.y + 8, z], headingQuat(toro.motor.front, at.yaw - Math.PI / 2))
        else {
          const car = await carSummon.remake({ model: TORO.model, respray: coatOf(TORO.respray), bareMounts: true }, at)
          if (!live()) { discard(car); return }
          toro = car
        }
        if (!toro || !await waitForOpeningCar(alive, toro, live)) throw new Error('Toro unavailable')
        // The player steps out during the camera cut. Park the delivered
        // body without moving the camera or starting the usual walk-out.
        if (live() && alive.riding === toro) alive.mount(null, { suppressDismount: true })
      } else if (point.stage === 'starter') {
        identity = point.identity
        await avatar.use(chosenSkin() ?? identity.avatar)
      }
      if (!live()) return
      await avatar.setNpc(MACK, MACK_SKIN)
      if (!live()) { void avatar.setNpc(MACK, null); return }
      if (point.stage !== 'keys') unexpect ??= expectModel(FIRST)
      if (point.stage === 'starter') {
        const until = performance.now() + OPENING_WAIT_S * 1000
        while (live() && !modelSettled(huskStreet(), FIRST) && performance.now() < until) await frame()
        if (!live()) return
      }
      stage = bayStage(d, bay, toro, ui)
      cue(point.stage === 'reveal' ? 'shutter' : point.stage === 'id' ? 'id' : point.stage === 'starter' ? 'cars' : 'keys')
      d.finishLoading()
    } catch {
      if (!live()) return
      removeStage()
      error('Couldn’t open Bay 2. Try again or skip to free roam.', () => void load(point))
    }
  }
  function tick(dt: number) {
    if (!scene || ui.mode === 'error' || document.hidden) return
    speaker.check(voice())
    if (document.documentElement.matches('.drawer,.map-open,.choosing')) return
    if (shot && stage) {
      elapsed += dt
      stage.update(shot, elapsed, dt)
      if (held || elapsed >= duration && (!speaker.speaking || elapsed > duration + 3)) next()
      return
    }
    // Service remakes the car a second time to face the door. Remember that
    // final body when control returns, even if the phone is still stowed.
    if (leave || (garages.phase !== 'idle' && garages.phase !== 'leaving')) return
    if (!starter?.alive && alive.riding?.modelId === driver.starter && alive.riding.alive && !alive.riding.state?.wrecked) {
      starter = alive.riding
      const kind = d.carKinds.get(starter)
      if (kind?.from === 'summon' && (scene === 'street' || scene === 'message')) {
        servicePaint = kind.respray ?? null
        if (!remember({ stage: scene, driver })) return
      }
    }
    if (garages.phase !== 'idle') return
    if (scene === 'exit' || scene === 'street') {
      if (!starter?.alive || starter.state?.wrecked) {
        error('Your ride needs a repair. Return to Bay 2?', () => void load({ stage: 'exit', driver, respray: servicePaint }))
        return
      }
      if (alive.riding !== starter) {
        if (!waitingForDriver) ui.banner(STARTERS[driver.starter].name, 'Get back in to continue')
        waitingForDriver = true
        return
      }
      if (waitingForDriver) { waitingForDriver = false; directions() }
      const at = alive.where(starter)?.at
      if (scene === 'exit') {
        if (at && outOf(bay, at)) street()
      } else if (at && outOf(bay, at) && !phone.open && Math.abs(starter.state?.speed ?? 0) > 3) {
        streetTime += dt
        if (streetTime >= 3) message()
      }
    } else if (scene === 'message' && ping && !phone.open) {
      phone.openPhone('messages', false)
      if (phone.activeAppId === 'messages' && phone.open) {
        ping = false
        playDeliverySfx(voice(), 'chat')
      }
    } else if (scene === 'handoff' && (elapsed += dt) > 1.65) {
      elapsed = -Infinity
      void arrive()
    }
  }
  return {
    resuming: !!saved,
    get scene() { return scene },
    begin(car) {
      if (scene) return
      toro = car
      ui = mackUi({ skip, next, face, print, preview, take, openPhone: () => phone.openPhone('messages') })
      if (!saved && !remember({ stage: 'reveal' })) return
      void load(saved ?? { stage: 'reveal' })
    },
    tick, skip, destroy,
    lights(sink) { stage?.lights(sink) },
  }
}
