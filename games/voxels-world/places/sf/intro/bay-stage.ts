import { crowdVariety } from '../../../../../kits/characters/character-anim.ts'
import { CLANK_SOUND, DOOR_SOUND, type Bay } from '../garages.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { PlayFeaturesDeps } from '../main/play-features.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import { quatMul, type Vec3 } from '../../../../../engine/page/ragdoll-bridge.ts'
import { SF_SPECIALIST_SKINS } from '../../../../../engine/page/sf-resident-roster.ts'
import type { Patch } from '../../../../../engine/page/sound/patch.ts'
import { bayProps, baySpace } from './bay-props.ts'
import type { MackUi } from './mack-ui.ts'

const WHISTLE: Patch = { how: 'blown', hard: 0.28, rough: 0.055, modes: [[1, 1], [2, 0.08]], pitch: 610, ring: 0.12, damp: 0.5, gain: 0.22 }
const HUM: Patch = { how: 'rubbed', hard: 0.14, rough: 0.09, modes: [[1, 1], [1.02, 0.45], [2, 0.36], [3, 0.16]], pitch: 162, ring: 0.25, damp: 0.4, gain: 0.16 }
export const MACK = 1086001
const PHOTO = 1086100
export const MACK_SKIN = SF_SPECIALIST_SKINS.clerk
export type Shot = 'shutter' | 'arrival' | 'core' | 'case' | 'name' | 'id' | 'hash' | 'bridges' | 'offer' | 'cars' | 'keys' | 'heat' | 'open'

const ease = (n: number) => n <= 0 ? 0 : n >= 1 ? 1 : n * n * (3 - 2 * n)
const lerp = (a: number, b: number, u: number) => a + u * (b - a)
const between = (a: Vec3, b: Vec3, u: number): Vec3 => [lerp(a[0], b[0], u), lerp(a[1], b[1], u), lerp(a[2], b[2], u)]
const yaw = (a: readonly number[], b: readonly number[]) => Math.atan2(b[0] - a[0], a[2] - b[2])
const turn = (a: number, b: number, u: number) => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * ease(u)

/** The camera tracks marks on the actual bay floor. Mack wears the city's rig with the walk,
 * car-open reach and reading clips. Both palms follow the solid Core during the lift and carry. */
export function bayStage(d: PlayFeaturesDeps, bay: Bay, toro: Thing | null, ui: MackUi) {
  const { point } = baySpace(bay), props = bayProps(d, bay, toro)
  const voice = () => d.getEars()?.voice
  const mack: Person = { seed: MACK, avatar: MACK_SKIN, at: point(16, 0, 19), yaw: 0 }
  const cast: Person[] = [mack]
  const actors = () => cast
  d.folk.from.push(actors)
  let photo: Person | null = null
  let shot: Shot = 'shutter', t = 0, time = 0, steam = 0
  let close = -1, latched = false, hum = 0, whistle = 0, cleared = false
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
  const lens = d.getFov(), { pose } = d
  let eye: Vec3 = [pose.x * 10, pose.y * 10, pose.z * 10]
  let angle = pose.yaw, pitch = pose.pitch, fov = lens
  const move = (from: Vec3, to: Vec3, fraction: number, pace: number) => {
    mack.at = between(from, to, Math.min(1, Math.max(0, fraction)))
    mack.yaw = yaw(from, to)
    mack.walking = fraction < 1 ? 1 : 0
    mack.pace = mack.walking * pace
    mack.stride = time * pace / 13.5
  }
  const stopHum = () => {
    if (hum) voice()?.release(hum)
    if (whistle) voice()?.release(whistle)
    hum = whistle = 0
  }
  const play = (patch: Patch, gain = 0.5) => voice()?.head(patch, { gain })
  function update(next: Shot, seconds: number, dt: number) {
    time += dt
    t = seconds
    if (next !== shot) {
      if (next === 'core' || next === 'keys') play(CLANK_SOUND)
      if (next === 'heat') play(DOOR_SOUND)
      shot = next
    }
    const closed = shot === 'shutter' ? 0.31 + 0.69 * Math.min(1, (t / 0.88) ** 2) : shot === 'heat' ? 1 - ease(t / 3.4) : shot === 'open' ? 0 : 1
    if (close < 0 && shot === 'shutter') play(DOOR_SOUND)
    if (closed === 1 && close >= 0 && close < 1) play(CLANK_SOUND, 0.86)
    if (close !== closed) { props.shutter(closed); close = closed }
    voice()?.setWorldHushFloor(closed * 0.97)
    if (shot === 'shutter' && t > 0.96) {
      if (!whistle) whistle = voice()?.hold(WHISTLE) ?? 0
      if (whistle) voice()?.glide(whistle, 680 - ease((t - 0.96) / 0.72) * 255)
    } else if (whistle) { voice()?.release(whistle); whistle = 0 }

    const reveal = shot === 'shutter' || shot === 'arrival' || shot === 'core' || shot === 'case' || shot === 'name'
    const portrait = shot === 'id'
    const display = shot === 'offer' || shot === 'cars' || shot === 'keys' || shot === 'heat' || shot === 'open'
    if (display && !cleared) {
      props.clearBench()
      cleared = true
      d.setVehiclePreview(true)
      const strip = (label: string, a: Vec3, b: Vec3, intensity: number, radius: number) => ({
        id: label, label, a, b, intensity, radius, enabled: true, color: [0.96, 0.98, 1] as Vec3,
      })
      d.march.tubeLights.setConfig({
        fixturesInScene: true, darkBackdrop: 0, floorGloss: 0, envDim: 0.94, stageCenter: point(0, 0, 44),
        tubes: [
          strip('ceiling', point(-16, 30, 36), point(16, 30, 36), 3.8, 1.2),
          strip('skylight', point(-12, 29, 16), point(-12, 29, 65), 1.8, 0.8),
          strip('left', point(-21, 23, 15), point(-21, 23, 70), 3.2, 0.8),
          strip('right', point(24, 22, 14), point(24, 22, 71), 4.2, 0.8),
          strip('bench', point(23, 8, 20), point(23, 8, 68), 4.2, 1.4),
          strip('shutter', point(-22, 24, 2), point(22, 24, 2), 2.5, 1.1),
        ],
      })
      d.resetTaa()
    }
    cast.length = 0
    if (portrait && photo) { photo.time = time; cast.push(photo) }
    else if (!portrait && shot !== 'cars' && shot !== 'open') cast.push(mack)
    mack.time = time
    mack.walking = 0
    mack.pace = 0
    mack.reading = 0
    mack.carEntry = undefined
    mack.carry = undefined
    const mark = point(1, 0, 67), consoleAt = point(-10, 0, 66)
    if (shot === 'shutter' || shot === 'arrival') {
      const walk = shot === 'shutter' ? t * 0.38 : t + 0.7
      const start = point(16.5, 0, 19), end = point(16.5, 0, 61)
      if (walk < 3) move(start, end, walk / 3, 14)
      else move(end, mark, (walk - 3) / 1.25, 13)
      if (walk >= 4.25) mack.yaw = yaw(mark, point(0, 6, 58))
    } else if (shot === 'core') {
      mack.at = mark
      mack.yaw = yaw(mark, point(-2, 7, 58))
      if (t < 1.15) mack.carEntry = { phase: 'open', t, duration: 1.15,
        grip: { hand: 'right', at: point(0, 6 + 5 * ease(t), 61), weight: Math.sin(Math.PI * t / 1.15) } }
      else mack.reading = 1
    } else if (shot === 'case') {
      if (t < 1) move(mark, consoleAt, t, 11)
      else { mack.at = consoleAt; mack.reading = t < 2.35 ? 1 : 0 }
      const walk = turn(yaw(mark, point(-2, 7, 58)), yaw(mark, consoleAt), t / 0.4)
      mack.yaw = turn(walk, yaw(consoleAt, point(-16, 12, 72)), (t - 0.65) / 0.53)
    } else {
      mack.at = display ? point(-17.5, 0, 35) : consoleAt
      mack.yaw = yaw(mack.at, display ? point(2, 12, 25) : point(8, 13, 48))
    }
    if (reveal && toro) {
      steam -= dt
      if (steam <= 0) { d.smoke.steam(point(7, 8, 27), 0.34); steam = 0.14 }
      const lidAngle = shot === 'core' ? ease((t - 0.3) / 0.85) : shot === 'case' || shot === 'name' ? 1 : 0
      props.frunk(lidAngle * 1.18)
    }
    if (!cleared) {
      const packed = shot === 'case' ? ease((t - 1.95) / 0.58) : reveal && shot !== 'name' ? 0 : 1
      props.pack(packed)
      if (packed === 1 && !latched) { if (shot === 'case') play(CLANK_SOUND); latched = true }
      const visible = shot === 'core' && t > 0.72 || shot === 'case' && packed < 1
      const core = props.core
      core.cell = visible ? 0.09 : 0
      if (visible) {
        const lifting = shot === 'core'
        const facing = mack.yaw, sx = Math.sin(facing), cz = Math.cos(facing)
        const [x, y, z] = mack.at
        const held: Vec3 = [x + sx * 4.15, y + 11.85 + Math.sin(time * 2.5) * 0.09, z - cz * 4.15]
        const place = lifting ? 0 : ease((t - 1) / 0.86)
        core.pos = lifting ? between(point(0, 7.2, 60.8), held, ease((t - 1.48) / 0.93))
          : between(held, point(-16, 11.5, 72), place)
        // Tip it into the light to inspect it, then set it level in the case.
        const tip = lifting ? ease((t - 2) / 1.25) * 0.19 : 0.19 * (1 - ease(t))
        core.rot = quatMul([0, -Math.sin(facing / 2), 0, Math.cos(facing / 2)], [Math.sin(tip), 0, 0, Math.cos(tip)])
        const palm = (side: number): Vec3 => [core.pos[0] + cz * side + sx * 0.25, core.pos[1] - 0.54, core.pos[2] + sx * side - cz * 0.25]
        mack.carry = { left: palm(-1.24), right: palm(1.24), weight: lifting ? ease((t - 1.15) / 0.33) : 1 - ease((t - 1.83) / 0.38) }
        if (!hum) hum = voice()?.hold(HUM) ?? 0
      } else if (hum) { voice()?.release(hum); hum = 0 }
    }
  }

  // Keep the subject in the visible window as the controls move below it on a phone.
  d.setShot({ after(dt) {
    const w = innerWidth, h = innerHeight, tall = h > w
    const box = ui.view
    const cx = box ? box.left + box.width / 2 : w / 2
    const cy = box ? box.top + box.height / 2 : h * (tall ? 0.37 : 0.41)
    let from: Vec3, to: Vec3, degrees = tall ? 72 : 49
    if (shot === 'shutter') {
      from = point(-8, 21, 83); to = point(1, 10, 26)
    } else if (shot === 'arrival') {
      from = point(-7, 20, 83); to = point(6, 10, 48 + ease(t / 5) * 10)
    } else if (shot === 'core') {
      const u = reduced ? 1 : ease((t - 0.45) / 2.3)
      from = point(-18 + u * 6, 15, 50 + u * 3); to = point(0, 10 + 3 * u, 63.5)
      degrees = tall ? 67 : 46
    } else if (shot === 'name') {
      from = point(-10, 17, 50); to = point(-25.5, 14.4, 56)
      degrees = tall ? 80 : 50
    } else if (shot === 'case' || shot === 'hash' || shot === 'bridges') {
      from = point(-22, 18, 50); to = point(-11, 13, 68)
    } else if (shot === 'id') {
      const stature = photo ? crowdVariety(photo.seed, photo.avatar!).heightScale * 17.6 : 18
      from = point(11, stature - 2.6, 52)
      to = point(11, stature - 4, 70)
      degrees = Math.min(86, Math.atan((5.1 / 18) * h / Math.max(100, box?.height ?? h)) * 360 / Math.PI)
    } else if (shot === 'heat' || shot === 'open') {
      from = point(17, 19, 87); to = point(-3, 11, 30)
    } else {
      from = point(24, 14, 4); to = point(0, 7.2, 49)
      const width = Math.max(150, box?.width ?? w)
      degrees = Math.max(36, Math.min(96, Math.atan(0.43 * h / width) * 360 / Math.PI))
    }
    const k = Math.tan(degrees * Math.PI / 360) * 2 / h
    const a = yaw(from, to) + Math.atan((w / 2 - cx) * k)
    const b = Math.atan2(to[1] - from[1], Math.hypot(to[0] - from[0], to[2] - from[2])) + Math.atan((cy - h / 2) * k)
    const u = reduced ? 1 : 1 - Math.exp(-dt * (shot === 'id' ? 11 : 7))
    eye = between(eye, from, u)
    angle += Math.atan2(Math.sin(a - angle), Math.cos(a - angle)) * u
    pitch = lerp(pitch, b, u)
    fov = lerp(fov, degrees, u)
    d.setFov(fov)
    d.jumpEye({ x: eye[0] / 10, y: eye[1] / 10, z: eye[2] / 10, yaw: angle, pitch })
  } })
  return {
    update,
    setPhoto(avatar: string | null, index: number) {
      const at = point(11, 0, 70)
      photo = avatar ? { seed: PHOTO + index, avatar, at, yaw: yaw(at, point(11, 14, 52)) } : null
    },
    lights(sink: LocalLightSink) {
      const add = (p: Vec3, r: number, g: number, b: number, range: number) => sink.addPoint(...p, r, g, b, range, 42, 0.6, 85)
      if (props.core.cell) add(props.core.pos, 0.06, 1.5, 2.3, 17)
      if (cleared) {
        add(point(0, 27, 37), 0.65, 0.68, 0.72, 56)
      } else if (shot === 'id') {
        add(point(4, 20, 57), 1.6, 1.43, 1.28, 32)
        add(point(19, 19, 72), 0.3, 1.15, 1.5, 25)
      } else {
        add(point(-6, 22, 49), 1.7, 1.24, 0.73, 56)
        add(point(-18, 20, 80), 0.36, 0.79, 1.08, 39)
      }
      if (close < 1) {
        const light = 1 - close
        add(point(0, 16, 3), light * 2, light * 3, light * 5, 66)
        add(point(1, 19, 26), light * 1.5, light * 3.5, light * 7, 46)
      }
    },
    destroy() {
      stopHum()
      voice()?.setWorldHushFloor(0)
      const i = d.folk.from.indexOf(actors)
      if (i >= 0) d.folk.from.splice(i, 1)
      if (cleared) { d.march.tubeLights.clear(); d.setVehiclePreview(false) }
      props.destroy()
      d.setShot(null)
      d.setFov(lens)
      d.resetTaa()
    },
  }
}

export type BayStage = ReturnType<typeof bayStage>
