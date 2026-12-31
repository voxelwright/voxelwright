// What the rest of the page reads and sets of the hands' aim and its marks on the screen (combat-spells.ts makes it).
import type { CombatThermalMode } from '../../../../../engine/page/combat-optics.ts'
import type { HudModeId, ShooterTelemetry, ZoomStage } from '../../../../../engine/page/hud-shell.ts'

export const EMPTY_SHOOTER: ShooterTelemetry = {
  weaponName: '',
  active: false,
  spreadRad: 0.002,
  moveSpeed: 0,
  accurateThreshold: 15.5,
  accurate: true,
  recoilPitchDeg: 0,
  recoilYawDeg: 0,
  mag: null,
  magSize: null,
  reserve: null,
  reloading: false,
  hasScope: false,
  zoomStage: 0,
  zoomFactor: 1,
  ads: false,
  fovDeg: 70,
}

export interface ShooterApi {
  readonly active: boolean
  readonly hudMode: HudModeId
  readonly telemetry: ShooterTelemetry
  readonly zoomStage: ZoomStage
  setZoomStage(stage: ZoomStage): void
  readonly ads: boolean
  setAds(on: boolean): void
  readonly viewkickRad: readonly [number, number]
  readonly hitmarkers: boolean
  setHitmarkers(on: boolean): void
  flashHitmarker(headshot?: boolean): void
  readonly thermalMode: CombatThermalMode
  setThermalMode(mode: CombatThermalMode): void
  cycleThermalMode(): CombatThermalMode
  readonly reducedFlash: boolean
  setReducedFlash(on: boolean | null): void
  readonly adsBokeh: number | null
  setAdsBokeh(strength: number | null): void
  readonly ambientRim: number
  setAmbientRim(strength: number): void
  triggerHitPulse(angleRad: number, strength?: number): void
  setSuppression(strength: number): void
}
