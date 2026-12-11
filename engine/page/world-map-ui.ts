// Pure BayOS Navigation World Map UI helpers (#1340):
//   - Warm frosted-obsidian + Golden Gate Vermilion visual tokens (software exception, isolated from hardware craft)
//   - Compact imperial distance & city-pace ETA formatting with tabular-nums copy
//   - Quick-Jump flagship landmark ordering & live distance rows
//   - Semantic destination detail & service-tag resolver (Garages, DoorSmash, Parks, Landmarks, Hospitals)
//   - Strict 2-phase mobile bottom-sheet snap physics (1:1 tracking + rubberBand + velocity projection)
//   - Keyboard-aware visualViewport detection & dynamic DoorSmash shift detection
import { projectMomentum, rubberBand } from '../kit/src/core/motion.js'
import type { MapPlace } from './nav-data.ts'
import type { GpsStop } from './gps.ts'
import type { SearchIconId } from './map-search.ts'

export const BAYOS_MAP_TOKENS = {
  bg: '#121215',
  surface: 'rgba(18, 18, 21, 0.88)',
  surfaceSolid: '#121215',
  surfaceHi: 'rgba(22, 22, 26, 0.94)',
  surfaceHiSolid: '#16161A',
  well: 'rgba(28, 28, 33, 0.88)',
  wellSolid: '#1C1C21',
  border: 'rgba(244, 241, 234, 0.12)',
  borderHi: 'rgba(244, 241, 234, 0.24)',
  ink: '#F4F1EA',
  inkDim: '#A3A09A',
  accent: '#FF5533',
  accentHi: '#FF6B4A',
  accentLo: '#E04322',
  green: '#2EE578',
  amber: '#FF9F2E',
  blur: 'blur(16px)',
} as const

/** Flagship Quick-Jump order shown first & unclipped on desktop and in mobile half-sheet. */
export const QUICK_JUMP_ORDER: readonly string[] = [
  'Golden Gate Bridge',
  'Transamerica Pyramid',
  'Salesforce Tower',
  'Pier 39',
  'Ferry Building',
  'Coit Tower',
  'Palace of Fine Arts',
  'Lombard Street',
]

export type SheetSnap = 'dismissed' | 'peek' | 'half'

export interface SheetDragInput {
  readonly state: SheetSnap
  /** Finger travel since the press, CSS px, down positive. */
  readonly dy: number
  /** Release velocity, CSS px per ms, down positive. */
  readonly vy: number
  readonly moved: boolean
  readonly hasDestination: boolean
}

export interface SheetSnapResult {
  readonly snap: SheetSnap
  readonly clearSelection: boolean
}

export interface ServiceTag {
  readonly icon: 'spray' | 'star' | 'wrench' | 'bag' | 'pin' | 'tree' | 'cross'
  readonly label: string
}

export interface DestinationDetails {
  readonly icon: SearchIconId
  readonly accent: string
  readonly subtitle: string
  readonly tags: readonly ServiceTag[]
}

export interface QuickJumpRow {
  readonly name: string
  readonly x: number
  readonly z: number
  readonly kind: MapPlace['kind']
  readonly distM: number
  readonly distLabel: string
  readonly icon: SearchIconId
}

/** Compact imperial distance matching BayOS Navigation cards (`0.6 mi`, `3.1 mi`, `240 ft`). */
export function formatCompactDistance(metres: number): string {
  const m = Number.isFinite(metres) ? Math.max(0, metres) : 0
  const feet = m * 3.28084
  if (feet < 528) return `${Math.max(10, Math.round(feet / 10) * 10)} ft`
  const miles = m / 1609.344
  return `${miles.toFixed(1)} mi`
}

/** Compact city-pace driving ETA (`1 min`, `2 min`, `12 min`). */
export function formatRouteEta(metres: number): string {
  const m = Number.isFinite(metres) ? Math.max(0, metres) : 0
  const mins = Math.max(1, Math.round(m / 420))
  return `${mins} min`
}

/** Formats the active route status line (`Route active · 0.6 mi · 2 min`). */
export function formatRouteStatus(metres: number): string {
  return `Route active · ${formatCompactDistance(metres)} · ${formatRouteEta(metres)}`
}

/** Orders featured landmarks with the 4 flagship BayOS Quick-Jump landmarks first. */
export function orderQuickJumpPlaces<T extends { readonly name: string }>(places: readonly T[]): T[] {
  const rank = new Map<string, number>()
  QUICK_JUMP_ORDER.forEach((name, idx) => rank.set(name.toLowerCase(), idx))
  return [...places].sort((a, b) => {
    const ra = rank.get(a.name.toLowerCase()) ?? 999
    const rb = rank.get(b.name.toLowerCase()) ?? 999
    return ra - rb
  })
}

/** Builds live distance-annotated Quick-Jump rows for the mobile half-sheet. */
export function buildQuickJumpRows(
  places: readonly MapPlace[],
  playerX: number,
  playerZ: number,
  limit = 6,
): QuickJumpRow[] {
  const ordered = orderQuickJumpPlaces(places)
  const out: QuickJumpRow[] = []
  const seen = new Set<string>()
  for (const p of ordered) {
    if (seen.has(p.name)) continue
    seen.add(p.name)
    const distM = Math.hypot(p.x - playerX, p.z - playerZ)
    out.push({
      name: p.name,
      x: p.x,
      z: p.z,
      kind: p.kind,
      distM,
      distLabel: formatCompactDistance(distM),
      icon: p.kind === 'park' ? 'tree' : p.kind === 'hospital' ? 'cross' : 'star',
    })
    if (out.length >= limit) break
  }
  return out
}

const GARAGE_NAME_RE = /\b(auto ?body|body shop|collision|garage|tires?|automotive|autohaus|smog|mechanic\w*|fix auto|auto (?:repair|service|care|works|tech|expert|reconstruct\w*|safety))\b/i

/** Resolves semantic icon, accent color, subtitle, and service tags for any selected destination. */
export function resolveDestinationDetails(info: {
  readonly name: string
  readonly categoryId?: string
  readonly categoryLabel?: string
  readonly address?: string
  readonly neighborhood?: string
  readonly kind?: string
  readonly isGarage?: boolean
  readonly isDoorSmash?: boolean
}): DestinationDetails {
  // The name is only a guess for a spot that came with no category ("The Body Shop" is a shop).
  const isGarage = Boolean(info.isGarage || (info.categoryId ? info.categoryId === 'garages' : info.isGarage === undefined && GARAGE_NAME_RE.test(info.name)))
  if (isGarage) {
    const loc = info.address || info.neighborhood || 'San Francisco'
    return {
      icon: 'wrench',
      accent: BAYOS_MAP_TOKENS.amber,
      subtitle: `${loc} · Body Shop & Respray`,
      tags: [
        { icon: 'spray', label: 'Free Respray' },
        { icon: 'star', label: 'Clear Wanted Heat' },
      ],
    }
  }
  if (info.isDoorSmash || info.categoryId === 'doorsmash') {
    const loc = info.address || info.neighborhood || 'San Francisco'
    return {
      icon: 'bag',
      accent: BAYOS_MAP_TOKENS.accent,
      subtitle: `${loc} · ${info.categoryLabel || 'DoorSmash Hotspot'}`,
      tags: [
        { icon: 'bag', label: 'DoorSmash Pickup' },
        { icon: 'star', label: 'Surge Hotspot' },
      ],
    }
  }
  if (info.categoryId === 'parks' || info.kind === 'park') {
    const loc = info.address || info.neighborhood || 'San Francisco'
    return {
      icon: 'tree',
      accent: BAYOS_MAP_TOKENS.green,
      subtitle: `${loc} · Public Park`,
      tags: [{ icon: 'tree', label: 'Public Park' }],
    }
  }
  if (info.categoryId === 'hospitals' || info.kind === 'hospital') {
    const loc = info.address || info.neighborhood || 'San Francisco'
    return {
      icon: 'cross',
      accent: BAYOS_MAP_TOKENS.accent,
      subtitle: `${loc} · Medical Center`,
      tags: [{ icon: 'cross', label: 'Medical Center' }],
    }
  }
  if (info.categoryId === 'landmarks' || info.kind === 'landmark') {
    const loc = info.address || info.neighborhood || 'San Francisco'
    return {
      icon: 'star',
      accent: BAYOS_MAP_TOKENS.accent,
      subtitle: `${loc} · Landmark`,
      tags: [{ icon: 'star', label: 'SF Landmark' }],
    }
  }
  const loc = info.address || info.neighborhood || ''
  const cat = info.categoryLabel || 'San Francisco'
  const subtitle = loc && loc.toLowerCase() !== cat.toLowerCase() ? `${loc} · ${cat}` : cat
  const icon: SearchIconId =
    info.categoryId === 'coffee' ? 'coffee'
      : info.categoryId === 'restaurants' ? 'utensils'
        : info.categoryId === 'fast_food' ? 'burger'
          : info.categoryId === 'barbershop' ? 'scissors'
            : info.categoryId === 'gas' ? 'fuel'
              : info.categoryId === 'bars' ? 'martini'
                : info.categoryId === 'groceries' ? 'bag'
                  : 'pin'
  return {
    icon,
    accent: BAYOS_MAP_TOKENS.accent,
    subtitle,
    tags: [],
  }
}

/**
 * Where the route's chevrons fall on one screen segment from (ax, ay) to (bx, by), keeping only those on a w x h
 * picture (all CSS px). `first` is how far along the segment the next one is due; `next` is the same for the segment
 * after. The work follows what is on screen: in 3D a point near the camera plane projects millions of px away.
 */
export function chevronsOnSegment(
  ax: number, ay: number, bx: number, by: number, first: number, spacing: number, w: number, h: number,
): { readonly at: [number, number][]; readonly next: number } {
  const dx = bx - ax, dy = by - ay
  const len = Math.hypot(dx, dy)
  const due = first <= len ? Math.floor((len - first) / spacing) + 1 : 0
  const next = first + due * spacing - len
  // The part of the segment on the picture, as a share of its length (Liang-Barsky), with a chevron's width to spare.
  const pad = 8
  let t0 = 0, t1 = 1
  for (const [p, q] of [[-dx, ax + pad], [dx, w + pad - ax], [-dy, ay + pad], [dy, h + pad - ay]]) {
    if (p === 0) { if (q < 0) return { at: [], next } } else if (p < 0) t0 = Math.max(t0, q / p)
    else t1 = Math.min(t1, q / p)
  }
  const at: [number, number][] = []
  if (due > 0 && t0 <= t1 && len > 0) {
    const from = Math.max(0, Math.ceil((t0 * len - first) / spacing))
    const to = Math.min(due - 1, Math.floor((t1 * len - first) / spacing))
    for (let k = from; k <= to; k++) {
      const u = (first + k * spacing) / len
      at.push([ax + dx * u, ay + dy * u])
    }
  }
  return { at, next }
}

/** Phase 1 drag clamping: 1:1 pointer tracking with gentle rubberBand past top/bottom limits. */
export function clampSheetDragOffset(dy: number, state: SheetSnap, canDismiss = true): number {
  const upLimit = state === 'half' ? 0 : -240
  if (dy < upLimit) return upLimit + rubberBand(dy - upLimit, 140, 0.55)
  if (!canDismiss && dy > 24) return 24 + rubberBand(dy - 24, 140, 0.55)
  return dy
}

/** Fast sheet deceleration (matching UIScrollView.DecelerationRate.fast = 0.99, ~99 ms projection). */
const SHEET_MOMENTUM_DECAY = 0.99

/** Phase 2 release projection: velocity-seeded snap across dismissed <-> peek <-> half (~52% sheet). */
export function resolveSheetSnap(input: SheetDragInput): SheetSnapResult {
  const { state, dy, vy, moved, hasDestination } = input
  if (!moved) {
    if (state === 'half') return { snap: hasDestination ? 'peek' : 'dismissed', clearSelection: false }
    return { snap: 'half', clearSelection: false }
  }
  const projected = projectMomentum(dy, vy, SHEET_MOMENTUM_DECAY)
  if (state === 'dismissed') {
    if (projected < -36 || dy < -28) return { snap: 'half', clearSelection: false }
    return { snap: 'dismissed', clearSelection: false }
  }
  if (state === 'peek') {
    if (projected < -44 || dy < -34) return { snap: 'half', clearSelection: false }
    if (projected > 68 || dy > 56) return { snap: 'dismissed', clearSelection: hasDestination }
    return { snap: 'peek', clearSelection: false }
  }
  // state === 'half'
  if (projected > 210 || dy > 175) {
    return { snap: 'dismissed', clearSelection: hasDestination }
  }
  if (projected > 46 || dy > 40) {
    return { snap: hasDestination ? 'peek' : 'dismissed', clearSelection: false }
  }
  return { snap: 'half', clearSelection: false }
}

/** Returns true when a mobile virtual keyboard has shrunk visualViewport while search is focused. */
export function isVirtualKeyboardOpen(opts: {
  readonly baseHeight: number
  readonly viewportHeight: number
  readonly searchFocused: boolean
  readonly mobileLayout: boolean
}): boolean {
  if (!opts.searchFocused || !opts.mobileLayout) return false
  if (!Number.isFinite(opts.baseHeight) || !Number.isFinite(opts.viewportHeight)) return false
  if (opts.baseHeight <= 0 || opts.viewportHeight <= 0) return false
  return opts.viewportHeight < opts.baseHeight * 0.78 || (opts.baseHeight - opts.viewportHeight) > 120
}

/** Detects whether a DoorSmash delivery shift is active from explicit override, engine runtime, waypoints, or PhoneOS chip. */
export function detectShiftActive(opts: {
  readonly override: boolean | null
  readonly callback?: () => boolean
  readonly waypoints: readonly GpsStop[]
  readonly phoneChipText?: string | null
  readonly engineOnShift?: boolean
}): boolean {
  if (opts.override !== null) return opts.override
  if (opts.callback) return Boolean(opts.callback())
  // The delivery engine knows: after signing off it keeps an accepted order's stops, which are not a shift.
  if (opts.engineOnShift !== undefined) return opts.engineOnShift
  if (opts.waypoints.some((w) => w.kind === 'pickup' || w.kind === 'dropoff' || w.kind === 'shop')) return true
  if (opts.phoneChipText && /on shift/i.test(opts.phoneChipText)) return true
  return false
}

/** Crisp inline SVG icons for service tags, Fast Travel bolt, and map chrome buttons. */
export function uiIconSvg(
  kind: 'bolt' | 'spray' | 'star' | 'wrench' | 'bag' | 'pin' | 'tree' | 'cross' | 'recenter' | 'close' | 'chevron-up' | 'mouse',
  size = 14,
): string {
  const paths: Record<typeof kind, string> = {
    bolt: '<path d="M13 2 4.5 13.5h6.2L9.8 22 19.5 10.5h-6.2L13 2Z" fill="currentColor" stroke="none"/>',
    spray: '<path d="M5 19 14 10"/><path d="M14 5h4v4h-4z"/><path d="M12 7 9 4"/><path d="M18 11l3 3"/><circle cx="6.5" cy="17.5" r="2.5"/>',
    star: '<path d="m12 3.5 2.6 5.3 5.9.8-4.2 4.1 1 5.8L12 16.7 6.7 19.5l1-5.8-4.2-4.1 5.9-.8L12 3.5Z"/>',
    wrench: '<path d="M21 6.5a5 5 0 0 1-6.8 6.4L7.2 20a2.1 2.1 0 0 1-3-3l7.1-7a5 5 0 0 1 6.4-6.8l-3 3 .5 2.4 2.4.5 3.4-2.6Z"/>',
    bag: '<path d="M5 8h14l-1.2 12H6.2L5 8Z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
    pin: '<path d="M12 21s6.5-5.6 6.5-11a6.5 6.5 0 1 0-13 0c0 5.4 6.5 11 6.5 11Z"/><circle cx="12" cy="10" r="2.2"/>',
    tree: '<path d="M12 3 6.5 11h3L5.5 17h13l-4-6h3L12 3Z"/><path d="M12 17v4"/>',
    cross: '<path d="M9.5 4h5v5.5H20v5h-5.5V20h-5v-5.5H4v-5h5.5V4Z"/>',
    recenter: '<circle cx="12" cy="12" r="5.5"/><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/>',
    close: '<path d="M6 6 18 18M18 6 6 18"/>',
    'chevron-up': '<path d="m6 14 6-6 6 6"/>',
    mouse: '<rect x="7" y="3" width="10" height="18" rx="5"/><path d="M12 7v3.5"/>',
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[kind]}</svg>`
}
