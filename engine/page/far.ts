// The far model (#450): the city past the cell tiles' reach, as faces. Past a kilometre the world's cells are boxes
// of 6.4 m and more, and a tower is a plain mass; so the city is also baked outside the page as the outside faces
// of the lidar's columns, half a metre a cell (sf/far/bake.py, and #423's place matte.py for the Ina wedge), packed
// into tiles of 500 m on the frame's grid (sf/far/pack.ts). This draws them past `reach` from the eye, where the
// march leaves what its cells met in a tile this holds (march.ts `farCover`): cells near, faces far, never both.
//
// A tile comes in three bands by the size of its faces (4 m and over, 1 to 4 m, under 1 m): a far tile needs only
// the first, and the rest are fetched as the eye comes near. Each run is in descending LOD slices, so
// each frame draws a prefix of them: those at least `detail` pixels across at that distance. A face that looks away
// from the eye is dropped in the vertex shader. Faces are #423's (page/matte.ts on PR 433): 20 bytes each.
//
// A listing may also have the landing's own cut (`landing`, sf/far/landing.ts): of every band, only the faces seen
// from the landing's eye, one object a tile, about a hundredth of them. From that eye they draw the same skyline as
// every band together. While the eye is there and until `shown` (the page says it once the visitor leaves the first
// view: main.ts, #523), only they are fetched for the tiles in the view, the biggest on the screen first, and a tile
// they cover is whole; a tile draws them until every band it needs is here, and then lets them go. Away from that eye
// they are not used.
//
// In #423's wedge (`wedge`, sf/far/pack.ts) the faces are a quarter of a metre (half a metre past 700 m from its apex)
// and laid out with the streets, finer than the cells of 40 cm and more past 100 m: there they begin at `farnear`
// through a lens narrower than 50 degrees (NARROW). A cell of the march's boxes is a 512th to a 256th of its distance
// (world.ts: 16 sectors of 64 cells across, each box twice the last), so through the landing's 25 degree lens every
// cell is 3 to 7 pixels across and the foreground stood in steps against the streets; at 70 degrees they are one or
// two, and the cells (with their painted walls) are kept.
//
//   ?farreach=500        metres from the eye where faces begin (0: no far model)
//   ?farnear=100         metres from the eye where they begin in the wedge, from its apex
//   ?farlight=3.44,1.23  the faces' light, fill and gain (the listing's `light`: #423's, which their colours were fitted under)
//   ?fardetail=0.75      how many pixels across a face must be to be drawn
//   ?farlanding=<url>    a landing cut's landing.json (sf/far/landing.ts), for a release that does not list one
//   ?farcutfit=1.6       how many times taller than the cut's tallest picture it is still trusted as the whole of the landing's
import { DEPTH, FAR, NEAR, withShader, type Target } from '../probe/gpu.ts'
import { AIR, EDITED, EDITS, FOG, GLOBALS, HANDOVER, LANDMARK_LIGHT, LEAF_NIGHT, LIGHT, NEON_LIGHT, NEON_LIGHTS, NIGHT_WALL, NOISE, PANE_LIGHT, SCREEN, SHADE_EXTRA_BYTES, bounded, materials, type Marcher, type View } from './march.ts'
import { farHandoverHalfBand } from './march/wgsl-lib.ts'
import { SHADE_EXTRA_WGSL, SKY_AERIAL_WGSL, SKY_BASE_PHYS_WGSL, SKY_VIEW_SAMPLE_WGSL, SURFACE_AIR_WGSL } from './march-shade-wgsl.ts'
import { BUDGET as HELD, DEVICE, ON as BAY_ON, TIER, bayFile, lookaheadOf } from './bay.ts'
import { createVelocityTracker, lookahead } from './perf-mode.ts'
import { LOCAL } from './local.ts'
import { mark, FAR_UPLOAD } from './pace-probe.ts'
import { streamFar } from './stream-probe.ts'
import { uploadFaces } from './far-upload.ts'
import { FacePages, GROWN_WGSL, LEAF_BEND, createFarCull, shownWgsl, type AskedList, type FarCull, type ListName } from './far-cull.ts'
import { LOCKERS, SLOTS } from './lockers.ts'
import { DriveDetail, detailWithin, drivePackDistance, wantsFarDetail } from './far-stream.ts'
import type { StreamHint } from './road-stream.ts'
import { streamPackName } from './stream-packs.ts'
import { PACKS_ENABLED } from './pack.ts'
import { farFetcher } from './far-fetch.ts'
import { ownFar, ownKey, ownLandmark, withoutOwn } from './far-own.ts'
import { fetchStored } from './stored.ts'
import { releaseBuffer } from './wasm.ts'
import { excludeFar, type FarEdit } from './edit-reactions.ts'
import { palette } from './palette.ts'
import { createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

const query = new URLSearchParams(globalThis.location?.search ?? '')


// Mapterhorn DEM, sampled by bay/earth.py heights() at zoom 12 in the 10n4250 frame.
// The first node is (380000, 500000) cells. Step 500 m. Each north-to-south row
// is base64: 0 = water, 1..255 = 4 m steps above the realm's 1 m sea datum.
const BAY_ELEVATION = `
IBUPAwEADQcDBQEDFQUBAAAAAAAAAAAAAAAABBEICwEBAQEBAgMEBQYICQkSGSUkNjpLNSAPFSEfHyM+Jj9INy1MRDEtNkxPR2BlXFVARzEeGBIYDA==
Py8cDhQBAAEAAAAAAgEIAgAAAAAAAAAAAAAAAAcjDwEBAQEBAgMDBAUGBwkUHx0fMzk5R0MhGhgYKD9RPkJASD9FTjlHSFRSQl1bTmlXRkksHhYcEw==
QSgcNCAGAQEBAQEAAAAAAAAAAAAAAAAAAAAAAAgYBQEBAQEBAgIDBAUFBgcRHCslHiorREZEKRgYKio9P0M1QTY7OEBEP1JZOlBKTVluXkAkHhoREw==
WD0QERQNAgMAAQEBAAAAAAAAAAAAAAAAAAAAAAEDBgEBAQEBAQICAwQEBQUNGyg1NCEyNkJKNB4YGCk1NyxANyoqKkA9NkdFN0VCVU1SXEs1KiMRDg==
WzAxHBkNBgIBAQEBAAAAAAAAAAAAAAAAAAAAAAAAAAgCAQEBAQECAgMDBAQGDiIwPTcjPkdHSCMYGBolNig9MCo6Kjc3LjY1NDk+SmBkVDs4Lx8TDw==
TC0gNkMyFAMEAQEBAQAAAAAAAAAAAAAAAAAAAAAAAAAHAQABAQEBAgIDAwMEBgwoNj4vJ0FWSz8jGBgdIh04Lio5NSoqKisuTUhMRltOTzY0MyYYEA==
PjkiKh4lJQoaHgEBAQEGAAAAAAAAAAAAAAAAAAAAAAABDgEBAQEBAQECAgIEBQgNITI/KTNFUUpFKSQYJScxKitJPzlLQT1INzxNXVYzLi8oJS0pGQ==
IyUiFDAPFR8NFQEFGBccEAAAAAAAAAAAAAAAAAAAAAABERMBAAEAAQEBAQIDBwYKGCMtPCk3MkNSLzAYGSgsLC5HMzlDQT1CUlBIWUtOQTMyIB8tIw==
FQ0hEhcRGRANGBMHHicsHAIAAAAAAAAAAAAAAAAAAAABAAQFAAEAAQEAAQEBAgQHChgmNEApODpHOSQfGBogICkwOTArPT0/Mjg9OC41P0xLJRwcJg==
PBYICQYEFgcBAxMSBxAZDwAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAABBQIEBg8cKjw8LDpHUTYuISAYHCo8KCwuNUFNNissJSQlKjRBPSYZGg==
TDkjGRMCAwELBAgLAQgECRsBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAQEDBQgOIzFEQT1OWlNCPzInHxwvJDhDQ0VEOS0rNSweHiAwHCMXHQ==
PTglDQcHAQECAQ4BAQ0CDRwUBwAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAEAAAwCBQcPFCQ4Skk8S2leUkQxKhooIDcvPjc1LCMhJTQeGxsZFh0UFw==
FxY4JgsPDQEAAQIKAAAAAQkiHhQOCQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUEBQgMEBosOVFUSFNmdlNEOSMeJC0zNDgvJCEiHSIaGBYVFRQZEQ==
Cxo2LR4ZFgoBAQEIAAAAAAESHCUsEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQECBAYMERQfKUVdVlZeenBgTi0uHzI6NDw9KDYyJR4kJhcXFyAREA==
ExsxIBEHCRIBAAABAAAAAAABCBQZHAUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQECBAYIDhIXJ0NZY2qAdYp5WFM9KyMnPjVDNTEiISEsIxoeHxojIg==
Iis4GQgEAQEDAQAABgAAAAAAAAISGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAECAwUICxAUGyg+S0pUdIFsbnNVQikkMTg0NT0jJjg0JysjLh8cMw==
OiUpKScbEwISCwEAAAAAAAAOAQEBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAICAAEBAgYICg4QFBszLDdLZm9gT0dbRjczLjozOy8rQEI0Mzc5OCQdKQ==
Mg4vQjEzIQUgEgEDAQAAAAAAGQAAAAAACwIAAAAAAAAAAAAAAAAAAAAAAAABAQEBAgUHCQwPExYiOVJXTVtjbUQ7Pls7KDMuOzw/STwvLzgzKSogJg==
FA41QzMZDyEKGRQFAQAAAAAAAA4AAAANEBwAAAAAAAAAAAAAAAAAAAAAAAABAQIBAwUHCQoNEBUaMS45TWVQSFpKQUA1MCs8TkNDOjQ4LjctKyElIg==
CyI8LRQfFyc2HC4VFQQBAAAAAAAAAAweLiEBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgQGBwkMDxMXGzc4VUNoUGF6W0k3TEY3NkJNVD05LTw4NiMlLQ==
IyMoLCMMITRKQ0M1KiILDgAAAAAAAAAFDRYEAAAAAAAAAAAAAAAAAAAAAAAAAAABAgMFBggLDhATFiI6RThBZk9hc2JKSEVDOjE1Rjw2LTk/Lio1NA==
AAEmKRQSIjY2JyItSDQtFQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQMEBQgKDA8REhYlMjM9WmRkhm9xYkA0Ly8wMzQ4LT0xKS5BSw==
AAAiEQQREiY2Ew8vOyg1EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQIDBAYJCw0OFSAnJzlKRU9rYlZJT007MSwtKy4yMjAvLDpFPw==
AAAAAR5BQT0eCg4jJxg5JwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQEDBAYHCwsNERgfLilBPEBeZ0Q+TlBYVzopJy4qJzItMDU9Ow==
AAAAACIbISMOBSEUEC8rDwcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAQECBAYICQoOEBwgKzEyL0NdTFlGNU5HQkc8KCUlKD5GQEo6Nw==
AAAAAAIFCQcCAwoMHSw2EwEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQECBAYICAgODBEZMi0tQFFNQlVhWDY7STA5RSUkKDFKVjpJQw==
AAAAAAAAAQYJExceMhQSIQAAAAAAAAAAAAAAAAAAAAAAAAEBAAAAAAAAAAAAAAAAAQECBAQHBggJDQ8aKjM7MEZNYGxYUlY1QU0yMy0kJzk2Nz08Wg==
AAAAAAAAARQAAAIPLxcAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAAAAAAAAAAABAQEBAQEBAgMFBQYMCQsWHiMuMS9MVWlVR0RRMjNAKiskJS43NFBRUg==
AAAAAAAAAAAAAAAACgAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAABAAEBAQEBAgIDBAYJAwkNFh4eJyk4Tmtwc2E3UjQmNSYoJikwQERTUw==
AAAAAAAAAAcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQEBAQEBAQICAwcICAQLFhYfIzg1R09tb2ZRMk1NJDcpLSk1PDZEMg==
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAXDAAAAAAAAQABAQEBAQEBAgIBAAIEAQgPDxQWGiIxOklSYmFXVjM9PCJCUDcoLzpDNw==
AAAAAAAAAAAAAAAAAAAAAAwJAAAAAQABAQYDAQEBAAAAAAAAAAAAAAEBAAEBAQEBAQECAQMDAAABCA0NEREPFRgnJThNT0ZHQ1MzPysxREkoKD9FOA==
AAAAAAAAAAAAAAAAAAAAABQPAwEDAQEBAwUUBAgJAQAAAAAAAAAAAAAAAAEBAQEBAQEBAgMDAQADBgsNDhANEhUXHiMvTEpXUTkvMTghKjklPjQ5Kw==
AAAAAAAAAAAAAAAAAAAAABYVEggDBgYEBQgOGAgDAQAAAAAAAAAAAAAAAQAAAQEBAQEBAQECAQIDBggHERALDg8RFiQhNkFOUUo1Qyw0ISFAT0UwLA==
AAAAAAAAAAAAAAAAAAAAAhIUGRMHERgSFRYPGhACAQEAAAAAAAAAAAAAAQEBAQAAAAAAAAEBAQEDAggICQkMDA0PDxYaK0VEUVpaU0cjOSY/Oz0tLQ==
AAAAAAAAAAAAAAAAAAAHBAsMDBMXFxANEBIMDgcDAQEBAAAAAAAAAAAAAQEBAQEBAQEBAQEAAAEBAgMFBwcICgsMDw8dFjhFUEFVWDs7LikqLScmKA==
AAAAAAAAAAAAAAASHBMMCgoLDQ4RGQ4KCg8JBQMCBAQAAAAAAAAAAAAAAAEBAQEBAQEBAQEBAAABAAEDBAUIDAkKFAwLFCM+TDY9Tkc3KDchOTMsKw==
AAAAAAAAAAAAAAsTFRMOCwsNDg8UGBoNCAcFBAIBAQIAAAAAAAAAAAAAAAAAAQAAAQEBAQEBAQAAAAECAwQECAkNDAkIFRMZK0MiP0VBMiEhLyYjQw==
AAAAAAAAAAAAAAIIDQ8PDA4REhEXFhEOEggEAwIBAQAAAAAAAAAAAAAAAAAAAAAAAQEBAQECAgIBAQEBAgICAwUGBgYHCBkZHR0hJztELzskKiFGQA==
AAAAAAAAAAAAAAEFCQoKEBUSExQTExUUCwsDAgEBAAEBAAAAAAAAAAAAAAAAAAAAAAEBAQECAgICAgEBAQECAgIDAwQEBAcTJBYaICwyOi1COCE/JA==
AAAAAAAAAAAAAAEFCAsMDxERExUVFyMWCgUDAQUCAQEBAAAAAAAAAAAAAAAAAAAAAAABAAEBAQECAgIBAQEBAQECAgMDAwUIFB8UJiEoPik6RSEhFw==
AAAAAAAAAAAAAAEDCA0QERMUFh4qHBgNBwQDAgMNCQYBAAAAAAAAAAAAAAAAAAAAAAAAAAABAQEBAgIBAQEBAQEBAQICAwQFEBIUGiAlNjUtOTohIA==
AAAAAAAAAAAAAAADCA8TFBgoICw1PCUVFw8FBAMIFQICAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAQEBAQAAAQEBAQECAwQEBw0TFissJS8gN0ksOQ==
AAAAAAAAAAAAAAACBw0UGx0nKx0nNSkWEAwHBQQEDQQBAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAAAAAAEAAQEBAgMDBhMQIzExJygmMkRHMA==
AAAAAAAAAAAAAAACBgwTICInOicrNi0eEwoGBAMEAQABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAQEBAwAAAAEBAQECAgICAwkLGCgjNSMqGTlINw==
AAAAAAAAAAAAAAACCAsPFhkfISkrKCMoEwoIIhEBAQEBAQEAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAQEBAAABAQEBAQECAgMDAwQFDBksLCAZHy47Qw==
AAAAAAAAAAAAAAACBwcKDhMaGytBMywkKBMUEAsBAQIFAgEAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAQEAAQABAQEBAQECAgIDBAQFBggeGSYRLC0zKw==
AAAAAAAAAAAAAAADBAcJCw8UHC0sJCMSDw4MCgIGDwkLDQIAAAAAAAAAAAAAAAAAAAAAAAAAAAABAQEBAQABAQEBAQECAgMEBAQFBgcJGhEaLCskFw==
AAAAAAAAAAAAAAACAwUGCAsRGSIcGBAMCQwMDQgFBAQEBg4DAQAAAAAAAAAAAAAAAAAAAAAAAAAAAQEBAQABAAEBAQEBAgIDBAQFBgkYHSERIxERJw==
AAAAAAAAAAAAAAABAQEGAwoOERQWFw4KEBocEwsFAwEBAQIBAAAAAAAAAAAAAAAAAAAAAAAAAAABAQEBAAABAQABAQEBAgIDBAQEBQYWJjUvEREpHw==
AAAAAAAAAAAAAAAABAEGCAoQFRcZFQ0MEhkgFBcTBgMEAAABAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAABAQEBAQEBAgIDBAQEBQUJHhsvHxohKQ==
AAAAAAAAAAAAAAAADgIBCQwRIB4hFhAPExoVEg4QChUCAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAABAQABAQEBAgMDAwMEBAQEEBAhKBkXHw==
AAAAAAAAAAAAAAAADgsCBwsOERUXFRYWFREPBgUDBAQEAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQABAQADAgEBAgICAgMDAwQDAwkRHSEZEg==
AAAAAAAAAAAAAAAACBAFAwoQFh0aGyAnHhkKBQIBAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAADAwEBAgECAgICAwMDAgMJEx4aFQ==
AAAAAAAAAAAAAAAAAREMBAgPFyEmMDE7OikMAwEBAgEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAEBAQEBAQICAwMCAgIDChcbEA==
AAAAAAAAAAAAAAAAABEOBwsPFR8vHSssNTQcGgwBBQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAQEBAQECAgICAgIDAwsaEQ==
AAAAAAAAAAAAAAAAABYQDAgNERYSPThAOxoSFhgFAQMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEBAQEBAQEBAQICAgIDBAYPDw==
AAAAAAAAAAAAAAAAAB4dGA8MDw0UIjlXSSsSBgMBAQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgEBAQEBAQIDAwMEBAULDA==
AAAAAAAAAAAAAAAAABwlIhoRCw8TGSVGV0gYDxIFBQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQEBAQEBAQICAwMEBAUGCA==
`.trim()
const BAY_HORIZON_ORIGIN = [380000, 500000] as const
const BAY_HORIZON_STEP = 5000
const BAY_HORIZON_COLS = 85

/** How far under its height the backdrop lies where the far tiles have the city's own ground, 10 cm cells. */
const BAY_HORIZON_SUNK = 1000

/** Indexed backdrop geometry, in cells relative to the surveyed grid origin. One height for each 500 m tile's corner cuts
 * straight through a hill between them: in a tile of `ground` (the listing's keys) it is only what stands in while that
 * tile is on its way, and lies deep under it, or a flat sheet of it lay over the slope below Sutro Tower (#2580). */
export function bayHorizonMesh(ground: ReadonlySet<string> = new Set()) {
  const heights = BAY_ELEVATION.split('\n').map((row) => Uint8Array.from(atob(row), (byte) => byte.charCodeAt(0)))
  const nx = BAY_HORIZON_COLS, nz = heights.length
  // Taper relief at the edge of the extract so a rectangular cutoff cannot become a ridge.
  const at = (x: number, z: number) => {
    const h = heights[z][x]
    const edge = Math.min(x, nx - 1 - x, z, nz - 1 - z)
    return h === 0 ? -80 : h * 40 * Math.min(edge / 4, 1) - 0.01
  }
  // The first triangle is the screen-space carrier for the analytic sea plane.
  // A zero normal identifies those vertices, while the land normals have y = 1.
  const [tx, tz] = BAY_HORIZON_ORIGIN.map((v) => v / BAY_HORIZON_STEP)
  const verts = new Float32Array((3 + nx * nz * (ground.size ? 2 : 1)) * 6)
  verts.set([-1, -1, 0, 0, 0, 0, 3, -1, 0, 0, 0, 0, -1, 3, 0, 0, 0, 0])
  const faces = [0, 1, 2]
  for (let z = 0; z < nz; z++) {
    for (let x = 0; x < nx; x++) {
      const i = 3 + z * nx + x
      const left = Math.max(x - 1, 0), right = Math.min(x + 1, nx - 1)
      const north = Math.max(z - 1, 0), south = Math.min(z + 1, nz - 1)
      verts.set([
        x * BAY_HORIZON_STEP, at(x, z), z * BAY_HORIZON_STEP,
        (at(left, z) - at(right, z)) / ((right - left) * BAY_HORIZON_STEP), 1,
        (at(x, north) - at(x, south)) / ((south - north) * BAY_HORIZON_STEP),
      ], i * 6)
      if (ground.size) {
        verts.copyWithin((i + nx * nz) * 6, i * 6, (i + 1) * 6)
        const y = at(x, z)
        if (y > 0) verts[(i + nx * nz) * 6 + 1] = Math.max(y - BAY_HORIZON_SUNK, 1)
      }
      if (x + 1 === nx || z + 1 === nz) continue
      // Drop fully submerged quads. Keep their edge samples where they meet the coast.
      if (!(heights[z][x] || heights[z][x + 1] || heights[z + 1][x] || heights[z + 1][x + 1])) continue
      const k = ground.has(`${tx + x}_${tz + z}`) ? i + nx * nz : i
      faces.push(k, k + nx, k + 1, k + 1, k + nx, k + nx + 1)
    }
  }
  const indices = new Uint16Array(faces.length + (faces.length % 2))
  indices.set(faces)
  return { origin: BAY_HORIZON_ORIGIN, verts, indices, indexCount: faces.length }
}

/**
 * A path an address names for the far model or its landing cut (`?far=`, `?farlanding=`), where it is one of this
 * site's own: a path from here with no scheme, no `//`, no `..` and no backslash, that stays on this origin. Else null
 * (#81): a link must not swap the skyline for someone else's, or have the page tell another server who is looking.
 */
export function samePath(said: string | null | undefined, here: string = globalThis.location?.href ?? 'https://invalid/'): string | null {
  if (typeof said !== 'string' || !said || said.length > 512) return null
  let plain: string
  try { plain = decodeURIComponent(said) } catch { return null }
  for (const s of [said, plain]) if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.includes('//') || s.includes('\\') || /(^|\/)\.\.(\/|$)/.test(s) || /[\u0000-\u001f]/.test(s)) return null
  try { const u = new URL(said, here); return u.origin === new URL(here).origin ? u.href : null } catch { return null }
}

/**
 * How a far face is coloured (#1101; the far walls of #1103 go here too).
 * `farPaint` is the colour before light: `wall` the baked face colour, `glass` its style's pane, `pane` the share of
 * glass at this pixel, `up` the normal's y. `farFill` adds to the lit colour, given the same face lit by the sky alone.
 *
 * The bake's glass is near-black (sRGB 36 to 58) and covers a third to three quarters of a tower, and the faces toward
 * a noon camera are mostly in shade: downtown drew as black slabs, where the plates keep distant buildings mid-value.
 * Under Style C by day, glass is no darker than a mid blue-grey, a dark wall is lifted to a floor, a wall takes more of
 * the sky's light, and a pale flat top (a far roof, or pale far ground) comes down toward the near roofs' greys (bay.rs
 * `roof_tint`). Trees are left alone. By night the face is as it was. Numbers are linear light.
 *
 * A far tower's storeys are a few pixels tall while its bays are under one, and a single blur keyed to the finer of the
 * two wiped the floors with the bays: a broad face drew as one blank slab (#1101). Under Style C by day the window grid
 * is filtered per axis (`farPane`), so bays blend to their share and the storeys keep their rows.
 *
 * A far tower's outline is a staircase, and a step seen nearly edge on is a pixel or two wide: too thin to show a window,
 * and lit by its own way it drew a pale vertical streak down the face it steps along. `farWay` gives such a sliver the
 * way of that face (the wall square to it, toward the eye), and the storeys' rows of glass run on across it
 * (`farRows`). Thin shaded strips with no windows on a tower drew lines too, and take rows of glass (`farBlankGlass`).
 */
/** Under how many pixels across a far wall face, seen more edge on than the wall square to it, is a sliver. */
const FAR_SLIVER_PX = 2.5
/** The storey a far tower's blank strip takes rows of glass on: the bake's "tower" and "glass" styles (4 m, glass from 0.26
 * of it up for 0.55 of it). */
const FAR_STOREY_M = 4.0
const FAR_STOREY_TALL = 0.55
/** The least luminance (linear) a far wall is lifted to by day under Style C; and the most its glass may be, as a share
 * of the wall's. At 0.2 with the glass floored to a mid blue-grey a dark tower's wall and glass differed by a tenth and
 * its storeys did not read (#1101); at these the bands differ by about a third and the face is a little lighter. */
const FAR_WALL_FLOOR = '0.24'
const FAR_GLASS_STEP = '0.72'
/** Above this luminance (linear) a far wall's paint is held back by day under Style C, to a third of what it is over. The
 * bake's white is 0.8 and more: in full sun it left the tone map at white with its windows and its shaded side alike, and
 * a skyline drew as flat paper (#2571). Painted concrete is 0.5 to 0.6. */
const FAR_WALL_WHITE = '0.40'
/**
 * Style C's guessed walls far off (#1103), as the near draws them. A house nothing is known of takes a wall colour by
 * rule twice: near from bay/bake.py (`[3, 3, 4, 2, 4, 3, 16, 14, 9, 22, 1, 5][seed % 12]`, a grey for one in five) and
 * far from landing/ina/looks.py (`LOW[seed % 12]`), both seeded by the crc of the city's id for it, so a far house's LOW
 * colour says which guess the near made (LOW's first two are one colour, and both guesses are hue 3). Under Style C
 * core.wasm's `style_c_boost` moves a guessed hue onto the balanced hue spread while keeping its truthful pale tone (#2648);
 * the far house takes the same tone-0 hue and chroma at its own brightness, so it keeps its colour as it crosses into the cells.
 * Not matched (a pop at the far's edge, as before #1103): the near's one-in-five grey guesses, which the far cannot tell
 * from its data and draws in the slot's colour; the dusty pale third of the gold guesses, which the near draws coral by
 * their tone (the far knows the slot, not the tone); a guess `style_c_nudge` moved off its neighbour's hue; and flats, whose
 * LOW is seeded by `(seed >> 4) % 12` and whose near guess depends on a height the far's faces do not share.
 * engine/test/style-c-walls.mjs holds these tables to looks.py, bake.py and core.wasm.
 */
export const FAR_GUESS_LOW: readonly (readonly [number, number, number])[] = [[236, 232, 222], [236, 232, 222], [230, 224, 208], [226, 218, 198], [214, 208, 198], [198, 194, 188], [220, 204, 178], [206, 186, 168], [190, 200, 204], [214, 214, 196], [232, 226, 214], [176, 170, 164]]
/** The colour byte (kinds.rs: 16 + hue * 10 + tone) core.wasm's `style_c_boost` gives a tone-0 guessed wall of each slot. */
export const FAR_WALL_BYTES: readonly number[] = [46, 46, 146, 36, 146, 46, 136, 156, 106, 246, 26, 246]
/** The far's house window style (looks.py STYLES). */
const FAR_HOUSE = 1
/** Clear street-hall glass of a generated building (sf/far/houses.ts): dark mirror by day, warm hall glow by night. */
export const FAR_HALL = 12
/** Unlit coated/spandrel glass of a generated building (sf/far/houses.ts): mirrors the sky in its coat colour, dark by night. */
export const FAR_SPANDREL = 13
/** The style of a landmark's lamp (sf/far/landmark-faces.ts): its paint gives off its own light by night. */
export const FAR_LAMP = 14
/** Ground surface shading tags carried in `w3 >>> 24` for `layer: 'ground-own'` (`b.whole == 6`, sf/far/ground-tile.ts). */
const FAR_GROUND_ASPHALT = 1
const FAR_GROUND_GRASS = 2
const FAR_GROUND_WATER = 3
const FAR_GROUND_RISER = 4
const FAR_GROUND_ASPHALT_RISER = 5
const farGuessWgsl = (): string => {
  const lin = palette()
  const chroma = FAR_WALL_BYTES.map((c) => {
    const rgb = [lin[c * 4], lin[c * 4 + 1], lin[c * 4 + 2]], top = Math.max(...rgb)
    return `vec3f(${rgb.map((v) => (v / top).toFixed(5)).join(', ')})`
  })
  return `const FAR_LOW = array<u32, 12>(${FAR_GUESS_LOW.map(([r, g, b]) => `${(r << 16) | (g << 8) | b}u`).join(', ')});
const FAR_C_WALL = array<vec3f, 12>(${chroma.join(', ')});
// Which of the bake's twelve guesses a far house of LOW colour \`c\` was given: its LOW slot, \`seed % 12\` (12 if none).
fn farGuessSlot(c: u32) -> u32 {
  var low = FAR_LOW;
  var j = 12u;
  for (var i = 0u; i < 12u; i++) { if (low[i] == c && j == 12u) { j = i; } }
  return j;
}
// A far face's wall colour under Style C: a guessed house wall takes the near colour's hue and saturation at its own
// brightness; anything else is as baked.
fn farStyleCWall(rgbStyle: u32, n: vec3f) -> vec3f {
  let rgb = farRgb(rgbStyle);
  if (b.whole == 6u || abs(n.y) >= 0.5 || (rgbStyle >> 24u) != ${FAR_HOUSE}u) { return rgb; }
  let slot = farGuessSlot(rgbStyle & 0xffffffu);
  if (slot >= 12u) { return rgb; }
  var wall = FAR_C_WALL;
  return wall[slot] * max(rgb.r, max(rgb.g, rgb.b));
}`
}
const FAR_PAINT = /* wgsl */ `
fn farDay() -> f32 { return 1.0 - clamp(g.weather.z * 3.0, 0.0, 1.0); }
${farGuessWgsl()}
// Trees keep their own colour: a crown's section (leaf faces; bark stems stay wood), or a face with no windows
// (style 0) that is plainly greener than it is red or blue. (Some towers' glass was baked greenish too, and has windows.)
fn farLeafWeight(wall: vec3f, style: u32) -> f32 {
  if (b.whole == 2u) { return select(0.0, 1.0, wall.g > wall.r); }
  if (style != 0u) { return 0.0; }
  // Smoothly include both sunlit green and cool shaded hillside foliage (e.g. Angel Island) while excluding neutral/warm concrete roofs.
  let overR = smoothstep(1.01, 1.16, wall.g / max(wall.r, 0.001));
  let overB = smoothstep(0.68, 1.05, wall.g / max(wall.b, 0.001));
  let darkCool = (1.0 - smoothstep(0.10, 0.22, dot(wall, vec3f(0.2126, 0.7152, 0.0722)))) * smoothstep(1.01, 1.12, wall.g / max(wall.r, 0.001));
  return clamp(max(overR * overB, darkCool * 0.85), 0.0, 1.0);
}
fn farLeaf(wall: vec3f, style: u32) -> bool { return farLeafWeight(wall, style) > 0.5; }
fn farPaint(wall: vec3f, glass: vec3f, pane: f32, up: f32, style: u32, dist: f32) -> vec3f {
  let day = farDay();
  // Core-baked crowns and stems (b.whole == 2u): bark keeps its own colour; leaves match near cells (march-shade/surface.ts)
  // at the handover and blend into the distant-hill olive from 900 m to 2 km (#2836).
  if (b.whole == 2u) {
    if (wall.g <= wall.r) { return wall; }
    let nearOlive = vec3f(wall.r * 1.24 + wall.g * 0.10, wall.g * 0.93, wall.b * 0.78);
    let nearLum = dot(nearOlive, vec3f(0.2126, 0.7152, 0.0722));
    let nearLeaf = mix(wall, max(mix(nearOlive, vec3f(nearLum), 0.16), vec3f(0.042, 0.082, 0.024)), shadeExtra.skyReflect.z);
    let rawOlive = vec3f(wall.r * 1.02 + wall.g * 0.14, wall.g * 0.88 + wall.r * 0.08, wall.b * 0.44);
    let olive = clamp(rawOlive, vec3f(0.048, 0.068, 0.032), vec3f(0.145, 0.185, 0.072));
    let hillT = smoothstep(9000.0, 20000.0, dist);
    return mix(nearLeaf, mix(wall, olive, day * 0.92), hillT);
  }
  let y = dot(wall, vec3f(0.2126, 0.7152, 0.0722));
  // The floor scales the colour, so dark brick stays brick.
  var face = (wall + vec3f(0.01)) * (sqrt(y * y + ${FAR_WALL_FLOOR} * ${FAR_WALL_FLOOR}) / (y + 0.01));
  var paneRgb = max(glass, vec3f(0.15, 0.18, 0.22));
  let lit = dot(face, vec3f(0.2126, 0.7152, 0.0722));
  face *= min(1.0, (${FAR_WALL_WHITE} + (lit - ${FAR_WALL_WHITE}) * 0.33) / max(lit, 0.001));
  if (up > 0.5) { face = wall * (min(y, 0.07 + (y - 0.07) * 0.2) / max(y, 0.001)); }
  // A wall's glass stays a step darker than the wall it is set in, so its storeys read as bands (#1101): a dark tower's
  // wall lifted to the floor and its glass to the mid blue-grey came out the same grey.
  else { paneRgb *= min(1.0, ${FAR_GLASS_STEP} * dot(face, vec3f(0.2126, 0.7152, 0.0722)) / max(dot(paneRgb, vec3f(0.2126, 0.7152, 0.0722)), 0.0001)); }
  let built = mix(mix(wall, glass, pane), mix(face, paneRgb, pane), day);
  // Style C (#1159): broad, muted olive distant hillsides without pale-mint glare or high-contrast blue shadow spots (W-01).
  let leafW = farLeafWeight(wall, style);
  if (leafW <= 0.001) { return built; }
  let rawOlive = vec3f(wall.r * 1.02 + wall.g * 0.14, wall.g * 0.88 + wall.r * 0.08, wall.b * 0.44);
  let olive = clamp(rawOlive, vec3f(0.048, 0.068, 0.032), vec3f(0.145, 0.185, 0.072));
  let leafCol = mix(wall, olive, day * 0.92);
  return mix(built, leafCol, leafW);
}
fn clumpHash(c: vec3i, seed: u32) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u) ^ (seed * 2654435761u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
// How far a tree crown's boxes are bent at a place (cells): every corner by its place alone, so that boxes that share it keep it.
fn crownBend(at: vec3f) -> vec3f {
  let corner = vec3i(vec3f(g.fog.w, -g.sea, g.fogTint.a));
  let whole = vec3i(floor(vec3f(corner) / 1088.0));
  let p = (vec3f(corner - whole * 1088) + at) / 17.0;
  let c = whole * 64 + vec3i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  var sum = vec3f(0.0);
  for (var i = 0; i < 8; i++) {
    let o = vec3i(i & 1, (i >> 1u) & 1, i >> 2u);
    let w = mix(1.0 - u, u, vec3f(o));
    sum += (vec3f(clumpHash(c + o, 5u), clumpHash(c + o, 6u), clumpHash(c + o, 7u)) - 0.5) * (w.x * w.y * w.z);
  }
  return sum * vec3f(${(2 * LEAF_BEND).toFixed(1)}, ${(1.3 * LEAF_BEND).toFixed(1)}, ${(2 * LEAF_BEND).toFixed(1)});
}
// A crown is boxes of a metre with one flat green on each side. Its leaves lie in clumps: x is how far a place stands out of
// the crown (-1 a hollow, 1 a clump's top) and yzw which way the clump looks there, told by the place in the world, so that
// clumps go on round a box's edge. Gone where a clump is less than two pixels (foot: cells a pixel covers).
fn farClumps(at: vec3f, foot: f32) -> vec4f {
  let corner = vec3f(g.fog.w, -g.sea, g.fogTint.a);
  var sum = vec4f(0.0);
  var size = 26.0;
  var most = 0.62;
  for (var i = 0u; i < 2u; i++) {
    let whole = vec3i(floor(corner / (size * 64.0)));
    let p = (corner - vec3f(whole) * size * 64.0 + at) / size;
    let c = whole * 64 + vec3i(floor(p));
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    let du = 6.0 * f * (1.0 - f);
    let a = vec4f(clumpHash(c, i), clumpHash(c + vec3i(1, 0, 0), i), clumpHash(c + vec3i(0, 1, 0), i), clumpHash(c + vec3i(1, 1, 0), i));
    let b = vec4f(clumpHash(c + vec3i(0, 0, 1), i), clumpHash(c + vec3i(1, 0, 1), i), clumpHash(c + vec3i(0, 1, 1), i), clumpHash(c + vec3i(1), i));
    let z = mix(a, b, u.z);
    let dz = b - a;
    let y = mix(z.xy, z.zw, u.y);
    let value = mix(y.x, y.y, u.x);
    let slope = vec3f(y.y - y.x, mix(z.z - z.x, z.w - z.y, u.x), mix(mix(dz.x, dz.y, u.x), mix(dz.z, dz.w, u.x), u.y)) * du;
    let shown = most * (1.0 - smoothstep(0.25, 0.6, foot / size));
    sum += vec4f(value * 2.0 - 1.0, -slope) * shown;
    size = 9.0;
    most = 0.38;
  }
  return sum;
}
fn farFill(skyLit: vec3f, wall: vec3f, up: f32, style: u32, dist: f32) -> vec3f {
  let leafW = farLeafWeight(wall, style);
  let skyLum = dot(skyLit, vec3f(0.2126, 0.7152, 0.0722));
  let hillFill = mix(skyLit, vec3f(skyLum * 0.84, skyLum * 1.10, skyLum * 0.50), 0.72) * (0.28 * farDay());
  if (b.whole == 2u) {
    return hillFill * (leafW * smoothstep(9000.0, 20000.0, dist));
  }
  let builtFill = skyLit * (0.45 * farDay() * f32(abs(up) < 0.5));
  return mix(builtFill, hillFill, leafW);
}
// How much of a face is a sliver, 0 to 1: under FAR_SLIVER_PX across (fading in over a pixel, so a strip does not jump
// as the eye moves), and seen more edge on than the wall square to it (fading in over a few degrees). \`px\` is how many
// pixels across the face is on the screen.
fn farSliver(n: vec3f, seen: vec3f, px: f32) -> f32 {
  let look = normalize(seen.xz);
  let thin = 1.0 - smoothstep(${(FAR_SLIVER_PX - 0.5).toFixed(1)}, ${(FAR_SLIVER_PX + 0.5).toFixed(1)}, px);
  return thin * smoothstep(0.0, 0.1, abs(dot(vec2f(-n.z, n.x), look)) - abs(dot(n.xz, look)));
}
// Whether a face is a building's wall by day: not a flat top, a landmark or a tree.
fn farWall(n: vec3f, wall: vec3f, style: u32) -> bool {
  return farDay() > 0.5 && abs(n.y) < 0.5 && (b.whole == 0u || b.whole == 4u) && !farLeaf(wall, style) && style < ${FAR_HALL}u;
}
// Coated tower glass reflection matching march/wgsl-lib.ts coatMirror (#2580).
fn farCoatMirror(rd: vec3f, n: vec3f, coat: vec3f) -> vec3f {
  let facing = 1.0 - clamp(dot(-rd, n), 0.0, 1.0);
  let f2 = facing * facing;
  let glance = f2 * f2 * facing;
  let pale = max(max(coat.r, coat.g), max(coat.b, 0.001));
  let square = mix(0.16, 0.55, smoothstep(0.02, 0.2, pale));
  return mix(square * mix(vec3f(1.0), coat / pale, 0.7), vec3f(1.0), glance);
}
// The way a face is lit: its own, turned toward the wall square to it (the one toward the eye) as far as it is a
// sliver (\`k\`).
fn farWay(n: vec3f, seen: vec3f, k: f32) -> vec3f {
  var t = vec3f(-n.z, 0.0, n.x);
  if (dot(t, seen) > 0.0) { t = -t; }
  return normalize(mix(n, t, k));
}
// The glass a thin shaded strip with no windows takes: bare, it drew a pale line down the glass beside it on a tower. It
// takes rows of glass on a tower's storey (FAR_STOREY_M; \`fy\` is in those storeys and \`ay\` the storeys a pixel spans),
// so the rows of the faces beside it run on across it. \`px\` is how many pixels across it is and \`tall\` its height in the
// world's units; the glass comes in with that height (15 to 40 m), not with the height above the sea, so the walls of
// low buildings on a hill are as they were. A strip the sun is on keeps its own: a tower's lit side is made of them.
fn farBlankGlass(n: vec3f, px: f32, tall: f32, fy: f32, ay: f32, wall: vec3f, style: u32) -> f32 {
  if (style != 0u || !farWall(n, wall, style) || dot(n, v.sun) > 0.0) { return 0.0; }
  let thin = 1.0 - smoothstep(${(FAR_SLIVER_PX - 0.5).toFixed(1)}, ${(FAR_SLIVER_PX + 0.5).toFixed(1)}, px);
  return farRows(fy, ay, ${FAR_STOREY_TALL}) * smoothstep(150.0, 400.0, tall) * thin;
}
// A storey's row of glass (\`tall\` of the storey, from 0.26 up), filtered: under a few pixels a storey it blends to its
// share. \`fy\` is in storeys and \`ay\` the storeys a pixel spans.
fn farRows(fy: f32, ay: f32, tall: f32) -> f32 {
  return mix(within(fract(fy), 0.26, 0.26 + tall, ay), tall, smoothstep(0.3, 0.8, ay));
}
// A window grid's glass by day, filtered per axis: bays (\`fx\`, \`ax\`) finer than a pixel blend to their share (\`wide\`)
// while storeys a few pixels tall keep their rows. (One blur keyed to the finer of the two wiped a far tower's floors with
// its bays, #1101.)
fn farPane(fx: f32, fy: f32, ax: f32, ay: f32, wide: f32, tall: f32) -> f32 {
  return mix(within(fract(fx), 0.5 - wide * 0.5, 0.5 + wide * 0.5, ax), wide, smoothstep(0.3, 0.8, ax)) * farRows(fy, ay, tall);
}`

export const FAR_WGSL = /* wgsl */ `
struct V {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, reach: f32,
  forward: vec3f, shaded: f32,
  sun: vec3f, pixel: f32,
  wedge: vec4f, bear: vec4f, // bear.zw is the Bay DEM origin relative to the eye.
  light: vec4f,
  keep0: vec4f, keep1: vec4f,
  // xy: Halton NDC jitter [2*jx/resX, -2*jy/resY]; zw: pixel jitter [jx, jy] in render-res pixels.
  jitter: vec4f,
  edits: array<vec4f, ${2 * EDITS}>,
}
// A section: where its low corner is (from the anchor) and its cell; where it is in its own frame (for windows that
// run on from one to the next); its turn, a column at a time.
// A landmark's section (whole 1) has every face drawn, each at least a pixel across. A tree's crown (whole 2) is
// leaf: by night it takes the city's glow and the street's lamps (LEAF_NIGHT). A generated building (3 a tower, 4 a low
// one, sf/far/houses.ts) is painted as its cells are; a low one's windows by night are the surveyed city's.
struct B { pos: vec3f, cell: f32, nth: u32, u0: f32, w0: f32, whole: u32, c0: vec3f, born: f32, c2: vec3f, pad4: f32 }
struct Style { size: vec4f, glass: vec4f }
struct Styles { s: array<Style, 16> }
${SHADE_EXTRA_WGSL}
@group(0) @binding(0) var<uniform> v: V;
${GLOBALS}
@group(0) @binding(1) var<uniform> g: Globals;
@group(0) @binding(2) var<uniform> styles: Styles;
@group(0) @binding(3) var marched: texture_depth_2d;
@group(0) @binding(4) var screen: texture_2d<f32>;
// The eggs' lockers (lockers.ts): which windows hold an egg, as a table looked up by the window.
@group(0) @binding(5) var<storage, read> lockers: array<vec4u>;
// The march's own shade uniforms (its last frame's view for motion, the air's blend and exposure) and its aerial
// perspective table, so the faces past the handover take the very air the cells before it do (#1616: surfaceAir).
@group(0) @binding(6) var<uniform> shadeExtra: ShadeExtra;
@group(0) @binding(7) var skyAerialTex: texture_3d<f32>;
@group(0) @binding(8) var skyClampSampler: sampler;
// The sky's own look table: where the sea and the hills end (farAir).
@group(0) @binding(9) var skyViewTex: texture_2d<f32>;
@group(0) @binding(10) var skyViewSampler: sampler;
@group(1) @binding(0) var<uniform> b: B;
${GROWN_WGSL}
${LIGHT}
${AIR}
${HANDOVER}
${EDITED('v.edits')}
${NOISE}
${FOG}
${SKY_AERIAL_WGSL}
${SURFACE_AIR_WGSL}
${SKY_VIEW_SAMPLE_WGSL}
${SKY_BASE_PHYS_WGSL}
${SCREEN}
${NIGHT_WALL}
${LOCKERS}
${LANDMARK_LIGHT}
${NEON_LIGHT}
${LEAF_NIGHT}
${FAR_PAINT}
struct Out {
  @builtin(position) pos: vec4f,
  @location(0) seen: vec3f,
  @location(1) @interpolate(flat) n: vec3f,
  @location(2) @interpolate(flat) rgbStyle: u32,
  @location(3) @interpolate(flat) shade: f32,
  @location(4) high: f32,
  @location(5) @interpolate(flat) id: u32,
  @location(6) along: f32,
  @location(7) @interpolate(flat) way: u32,
  @location(8) @interpolate(flat) surveySkin: u32,
  // A wall face's breadth and height, in the world's units (a flat top's are not asked): for slivers (FAR_PAINT).
  @location(9) @interpolate(flat) span: vec2f,
}
fn farRgb(rgbStyle: u32) -> vec3f {
  return pow(vec3f(f32((rgbStyle >> 16u) & 255u), f32((rgbStyle >> 8u) & 255u), f32(rgbStyle & 255u)) / 255.0, vec3f(2.2));
}
// The march's depth (march.ts fs), to leave what its cells hide.
const NEAR = 1.0;
const FAR = 100000.0;
fn farVertex(vi: u32, w0: u32, w1: u32, w2: u32, w3: u32, w4: u32) -> Out {
  let x = f32(w0 & 0x7ffu);
  let z = f32((w0 >> 11u) & 0x7ffu);
  let y0 = f32(w1 & 0xffffu);
  let y1 = f32(w1 >> 16u);
  let axis = (w2 >> 10u) & 3u;
  let side = f32((w2 >> 12u) & 1u);
  var n: vec3f;
  var baseP: vec3f;
  if (axis == 0u) { baseP = vec3f(x, y1, z); n = vec3f(0.0, 1.0, 0.0); }
  else if (axis == 1u) { baseP = vec3f(x + side, y0, z); n = b.c0 * (side * 2.0 - 1.0); }
  else { baseP = vec3f(x, y0, z + side); n = b.c2 * (side * 2.0 - 1.0); }
  // Early backface reject (#957): dot(n, world) is constant across the planar quad (invariant to cu, cv and tangent grow).
  let baseWorld = b.pos + b.c0 * (baseP.x * b.cell) + vec3f(0.0, baseP.y, 0.0) + b.c2 * (baseP.z * b.cell) - v.eye;
  var out: Out;
  if (dot(n, baseWorld) >= 0.0) {
    out.pos = vec4f(0.0, 0.0, -1.0, 1.0);
    return out;
  }
  let lu = f32(w0 >> 22u);
  let lw = f32(w2 & 0x3ffu);
  let cu = f32(vi & 1u);
  let cv = f32((vi >> 1u) & 1u);
  // A landmark's faces are a cell high and its grid's breadth across: from far they are under a pixel and fall
  // between pixels, and the sky shows through the tower. Each is grown about its middle to a pixel each way.
  var grow = vec2f(0.0);
  if (grownToPixel(b.whole)) {
    let mid = b.pos + b.c0 * ((x + lu * 0.5) * b.cell) + vec3f(0.0, (y0 + y1) * 0.5, 0.0) + b.c2 * ((z + lw * 0.5) * b.cell) - v.eye;
    let least = max(dot(mid, v.forward), 1.0) * v.pixel;
    let across = select(select(vec2f(lu * b.cell, y1 - y0), vec2f(lw * b.cell, y1 - y0), axis == 1u), vec2f(lu * b.cell, lw * b.cell), axis == 0u);
    grow = max(vec2f(least) - across, vec2f(0.0)) * (vec2f(cu, cv) - 0.5);
  }
  var p: vec3f;
  if (axis == 0u) { p = vec3f(x + cu * lu + grow.x / b.cell, y1, z + cv * lw + grow.y / b.cell); }
  else if (axis == 1u) { p = vec3f(x + side, mix(y0, y1, cv) + grow.y, z + cu * lw + grow.x / b.cell); }
  else { p = vec3f(x + cu * lu + grow.x / b.cell, mix(y0, y1, cv) + grow.y, z + side); }
  var world = b.pos + b.c0 * (p.x * b.cell) + vec3f(0.0, p.y, 0.0) + b.c2 * (p.z * b.cell) - v.eye;
  if (b.whole == 2u && ((w3 >> 8u) & 255u) > ((w3 >> 16u) & 255u)) { world += crownBend(world + g.eye); }
  out.seen = world;
  var shadeN = n;
  var shadeY = f32((w2 >> 13u) & 0xffffu);
  if (b.whole == 5u && axis != 0u) {
    let code = (w2 >> 13u) & 0x3ffu;
    if (code != 0u) {
      let ang = f32(code - 1u) * (6.283185307 / 1023.0);
      shadeN = normalize(b.c0 * cos(ang) + b.c2 * sin(ang));
    }
    shadeY = 0.0;
  }
  out.n = shadeN;
  out.rgbStyle = w3;
  out.shade = shadeY;
  out.high = p.y;
  out.id = w4;
  out.surveySkin = (w2 >> 29u) & 1u;
  out.span = vec2f(select(lu, lw, axis == 1u) * b.cell, y1 - y0);
  out.way = select(2u + (axis - 1u) * 2u + u32(side), 1u, axis == 0u);
  out.along = select(select(b.u0 + p.x * b.cell * 0.1, b.w0 + p.z * b.cell * 0.1, axis == 1u), 0.0, axis == 0u);
  // Depth as one over the distance along the look: what is nearer wins (greater), and a tower 10 km off keeps as
  // much of it as a wall 500 m off.
  let d = dot(world, v.forward);
  out.pos = vec4f(
    dot(world, v.right) / (v.tanHalf * v.aspect) - v.jitter.x * d,
    dot(world, v.up) / v.tanHalf - v.jitter.y * d,
    1.0,
    d,
  );
  return out;
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @location(0) w0: u32, @location(1) w1: u32, @location(2) w2: u32, @location(3) w3: u32, @location(4) w4: u32) -> Out {
  return farVertex(vi, w0, w1, w2, w3, w4);
}
// Dedicated additive neon-wash vertex shader (#429): rejects faces outside every active neon emitter's cylinder before
// rasterization while keeping surviving faces' clip position bit-identical to vs so depthCompare == 'equal' hits.
@vertex fn vsNeon(@builtin(vertex_index) vi: u32, @location(0) w0: u32, @location(1) w1: u32, @location(2) w2: u32, @location(3) w3: u32, @location(4) w4: u32) -> Out {
  return neonVertex(vi, w0, w1, w2, w3, w4);
}
fn neonVertex(vi: u32, w0: u32, w1: u32, w2: u32, w3: u32, w4: u32) -> Out {
  var out = farVertex(vi, w0, w1, w2, w3, w4);
  if (out.pos.z < 0.0) { return out; }
  let x = f32(w0 & 0x7ffu);
  let z = f32((w0 >> 11u) & 0x7ffu);
  let lu = f32(w0 >> 22u);
  let y0 = f32(w1 & 0xffffu);
  let y1 = f32(w1 >> 16u);
  let lw = f32(w2 & 0x3ffu);
  let axis = (w2 >> 10u) & 3u;
  let side = f32((w2 >> 12u) & 1u);
  let mx = x + select(lu * 0.5, side, axis == 1u);
  let my = select((y0 + y1) * 0.5, y1, axis == 0u);
  let mz = z + select(select(side, lw * 0.5, axis == 1u), lw * 0.5, axis == 0u);
  let midAt = b.pos + b.c0 * (mx * b.cell) + vec3f(0.0, my, 0.0) + b.c2 * (mz * b.cell) - v.eye + g.eye;
  let halfXZ = max(lu, lw) * b.cell * 0.72 + 20.0;
  let halfY = (y1 - y0) * 0.5 + 20.0;
  var near = false;
  for (var i = 0u; i < ${NEON_LIGHTS}u; i++) {
    let h = g.neon[i];
    if (h.base.w <= 0.0) { break; }
    let r = inverseSqrt(max(h.cyan.w, 1e-12));
    let rxz = r + halfXZ;
    let dx = midAt.x - h.base.x;
    let dz = midAt.z - h.base.z;
    if (dx * dx + dz * dz <= rxz * rxz && midAt.y + halfY >= h.base.y - r && midAt.y - halfY <= max(h.base.y + h.base.w, h.top.y) + r) {
      near = true;
      break;
    }
  }
  if (!near) { out.pos = vec4f(0.0, 0.0, -1.0, 1.0); }
  return out;
}
// Whether this point is the far model's to draw: not behind what the march met, and past the reach; or a tenth nearer
// at most, on a look where the march met the ground or the sea only past the reach (the cells' coarse boxes and the faces do
// not agree to the metre where they meet, and a look the march hands over must find the far model's faces). Never
// nearer than the reach against the sky: what stands near the eye is the cells' to say.
fn ours(in: Out) -> bool {
  // How much this face's depth changes from one pixel to the next (taken first, while every pixel of the quad is here).
  let stepAlong = fwidth(dot(in.seen, v.forward));
  // Where the world was changed, the cells hold the change, however far off.
  if (edited(in.seen)) { return false; }
  // Smooth 0.25 s 4x4 Bayer screen-door dissolve-in when a newly streamed far-model tile or finer detail band arrives (#1613).
  if (b.born > 0.0 && v.light.w > 0.0) {
    let age = (v.light.w - b.born) / 0.25;
    if (age < 1.0 && bayer4x4(in.pos.xy + vec2f(f32((in.id ^ b.nth) & 3u), f32(((in.id ^ b.nth) >> 2u) & 3u))) > max(age, 0.0)) { return false; }
  }
  let dist = length(in.seen);
  let baseReach = reachAt(in.seen, v.reach, v.wedge, v.bear, v.keep0, v.keep1);
  let reach = select(baseReach, ditherReach(baseReach, in.pos.xy, shadeExtra.jitter.xy), v.light.w > 0.0);
  let z = textureLoad(marched, vec2i(in.pos.xy), 0);
  if (z <= 0.0) { return dist >= reach; }
  let along = dot(in.seen, v.forward);
  let met = NEAR / z;
  // Nearer than the reach, only a tenth short of it, and only on a look the march met nothing on before the reach where
  // it met something (a look it hands over meets the sea, kilometres off). Nearer, what the cells lack is not the far
  // model's to add: up Grant Ave, past where the far model begins 100 m off, the march had handed the street over and
  // the far model drew a building's columns 15 m off across it.
  let metAt = in.seen * (met / max(along, 1e-3));
  let metBaseReach = reachAt(metAt, v.reach, v.wedge, v.bear, v.keep0, v.keep1);
  let metReach = select(metBaseReach, ditherReach(metBaseReach, in.pos.xy, shadeExtra.jitter.xy), v.light.w > 0.0);
  if (dist < reach && (dist < reach * 0.9 || length(metAt) < metReach)) { return false; }
  // Both the march and far faces now share TAA's sub-pixel jitter, so a level far roof no longer shifts
  // frame-to-frame relative to the cells' depth; keep the grazing-angle margin so coarse-voxel roof
  // quantization stays with the cells without giving horizon land back to the sea behind it (#320).
  return along < met - min(stepAlong, along * 0.005);
}
struct Drawn { @location(0) colour: vec4f }
struct DrawnVel { @location(0) colour: vec4f, @location(1) vel: vec2f }
struct DrawnPortal { @location(0) colour: vec4f, @location(1) mask: f32 }
struct DrawnPortalVel { @location(0) colour: vec4f, @location(1) mask: f32, @location(2) vel: vec2f }
// Static camera-reprojected motion vector (prevUV - jitUV) emitted directly by far's colour pass (#1181),
// retiring the full-screen march-patch-vel pass. Adding v.jitter.zw cancels farVertex's NDC jitter so
// stationary skyline pixels emit exact (0, 0) velocity against the unjittered prevViewProj.
fn motionAt(pixel: vec2f, seen: vec3f) -> vec2f {
  if (shadeExtra.info.x < 0.5) { return vec2f(0.0); }
  let curUV = (pixel + v.jitter.zw) / g.res;
  let worldPos = g.eye + seen;
  let prevClip = shadeExtra.prevViewProj * vec4f(worldPos, 1.0);
  if (prevClip.w <= 1e-4) { return vec2f(2.0, 2.0); }
  let prevNdc = prevClip.xy / prevClip.w;
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return prevUV - curUV;
}
fn shadeFar(in: Out) -> vec4f {
  let style = in.rgbStyle >> 24u;
  let rgb = farStyleCWall(in.rgbStyle, in.n);
  // Windows: a pane in each bay of each storey. Where a bay is less than two pixels wide the wall is the two mixed.
  let st = styles.s[min(style, 15u)];
  let fx = in.along / max(st.size.y, 0.01);
  let fy = in.high * 0.1 / max(st.size.x, 0.01);
  let ax = max(fwidth(fx), 0.0001);
  let ay = max(fwidth(fy), 0.0001);
  // (How much of a metre along the wall and up it a pixel covers: for a landmark's glass, whose grid is its own.)
  let along1 = fwidth(in.along);
  let high1 = fwidth(in.high * 0.1);
  var pane = within(fract(fx), 0.5 - st.size.z * 0.5, 0.5 + st.size.z * 0.5, ax) * within(fract(fy), 0.26, 0.26 + st.size.w, ay);
  let blur = smoothstep(0.3, 0.8, max(ax, ay));
  // (Its glass as drawn sharp: a locker's light fills it, lockers.ts.)
  let sharp = pane;
  let isGroundOwn = b.whole == 6u;
  pane = mix(mix(pane, st.size.z * st.size.w, blur), farPane(fx, fy, ax, ay, st.size.z, st.size.w), farDay()) * f32(!isGroundOwn && style != 0u && style < ${FAR_HALL}u);
  let dist = max(length(in.seen), 1.0);
  let rd = in.seen / dist;
  // The bake's shadows are for its own sun: used only while the sun stands there (v.shaded), else a face is lit by
  // which way it looks.
  let lit = select(1.0, step(in.shade, in.high + 0.5), v.shaded > 0.5);
  var n = in.n;
  // The Pyramid's surveyed skin is all steps, and is left white as it is.
  if (in.surveySkin == 0u && !isGroundOwn) {
    // How many pixels across the face is on the screen: its breadth over the metres along it a pixel spans.
    let px = in.span.x * 0.1 / max(along1, 0.0001);
    let k = select(0.0, farSliver(in.n, in.seen, px), farWall(in.n, rgb, style));
    n = farWay(in.n, in.seen, k);
    // A sliver is too thin to hold a bay: the storeys' rows of glass run on across it.
    if (style != 0u && style < ${FAR_HALL}u) { pane = mix(pane, farRows(fy, ay, st.size.w) * st.size.z, k); }
    pane = max(pane, farBlankGlass(in.n, px, in.span.y, in.high * 0.1 / ${FAR_STOREY_M.toFixed(1)}, high1 / ${FAR_STOREY_M.toFixed(1)}, rgb, style));
  }
  var surface = rgb;
  var surfaceRoughness = 0.9;
  // Core-baked ground, streets, pavements, lawns, piers, and bridges (b.whole == 6u, #2838):
  // match near-cell Style C asphalt, lawn/hillside grass, terrain-riser normals, and inland water.
  if (isGroundOwn) {
    surfaceRoughness = 0.88;
    if (style == ${FAR_GROUND_ASPHALT}u || style == ${FAR_GROUND_ASPHALT_RISER}u) {
      let wet = smoothstep(0.05, 0.6, clamp(g.weather.y, 0.0, 1.0));
      let asphScale = mix(1.0, 0.66, shadeExtra.skyReflect.z) * mix(1.0, 0.72, wet);
      surface = surface * asphScale * mix(vec3f(1.0), vec3f(0.90, 0.965, 1.045), shadeExtra.skyReflect.z);
      surfaceRoughness = mix(0.855, 0.25, wet);
      if (style == ${FAR_GROUND_ASPHALT_RISER}u) { n = vec3f(0.0, 1.0, 0.0); }
    } else if (style == ${FAR_GROUND_GRASS}u) {
      let atG = in.seen + g.eye;
      let warmA = noise2(atG.xz * 0.006 + shadeExtra.patDeep4.zw);
      let warmB = noise2(atG.xz * 0.023 + shadeExtra.patPuddle.xy);
      let warmG = smoothstep(0.28, 0.78, warmA * 0.65 + warmB * 0.35);
      let patchG = noise2(atG.xz * 0.023 + shadeExtra.patPuddle.xy + vec2f(7.3, 1.9)) - 0.5;
      let coolHill = vec3f(0.105, 0.195, 0.046);
      let warmOlive = vec3f(0.255, 0.300, 0.068);
      var cleanGrass = mix(coolHill, warmOlive, clamp(warmG * 0.76 + patchG * 0.32 + 0.10, 0.0, 1.0)) * (0.94 + patchG * 0.12);
      let farHillG = smoothstep(8000.0, 22000.0, dist);
      let hillOliveG = mix(vec3f(0.042, 0.095, 0.022), vec3f(0.150, 0.215, 0.024), smoothstep(0.28, 0.74, warmA));
      cleanGrass = mix(cleanGrass, hillOliveG, farHillG * 0.94);
      surface = mix(surface, max(cleanGrass, vec3f(0.035, 0.072, 0.018)), shadeExtra.skyReflect.z);
      surfaceRoughness = 0.95;
      if (n.y < 0.88) {
        let riserTilt = mix(0.84, 0.98, farHillG);
        n = normalize(mix(n, vec3f(0.0, 1.0, 0.0), riserTilt * shadeExtra.skyReflect.z));
      }
    } else if (style == ${FAR_GROUND_RISER}u) {
      n = vec3f(0.0, 1.0, 0.0);
    }
  }
  if (b.whole == 2u && rgb.g > rgb.r) {
    let clumps = farClumps(in.seen + g.eye, dist * g.pixel);
    n = normalize(n + clumps.yzw * 0.9);
    surface = rgb * (1.0 + 0.45 * clumps.x);
  }
  let direct = max(dot(n, v.sun), 0.0) * lit;
  // On the Pyramid the Ina fit includes the shade and exposure of one afternoon.
  // Elsewhere light the quartz and aluminium in the current sky. The beacon's
  // taper bounds the louvres, leaving the lift wings in quartz.
  if (in.surveySkin != 0u) {
    surface = vec3f(0.82, 0.82, 0.80);
    let at = in.seen + g.eye;
    for (var i = 0u; i < 8u; i++) {
      let h = g.beacon[i];
      if (h.more.w <= 0.0) { break; }
      let q = (at - h.at.xyz) * 0.1;
      let t = clamp((q.y - h.span.x) / max(h.span.y - h.span.x, 1.0), 0.0, 1.0);
      if (h.span.w == 0.0 && q.y >= h.span.x && q.y <= h.span.y + 1.0 && length(q.xz) <= beaconRadius(h, t)) {
        surface = vec3f(0.76, 0.78, 0.80);
        surfaceRoughness = 0.5;
        pane = 0.0;
        break;
      }
    }
  }
  let isHouse = b.whole == 3u;
  let isHeroCoated = b.whole == 5u;
  let isHouseGlass = isHouse && (style == 15u || style == ${FAR_SPANDREL}u || style == ${FAR_HALL}u);
  let isCoatedGlass = isHouseGlass || (isHeroCoated && style == 15u);
  // A generated building's faces, tall or low, carry the colours its cells are drawn in: none of the photographed
  // city's corrections are for them (its pale roofs come down to a third, its panes up to a mid blue-grey).
  let generated = b.whole >= 3u;
  let photoFit = select(select(1.0, v.light.z, in.surveySkin != 0u), 0.0, generated || b.whole == 2u);
  let housePaint = mix(surface, st.glass.rgb, pane);
  var paint = select(farPaint(mix(surface, rgb, photoFit), st.glass.rgb, pane, in.n.y, style, dist), housePaint, generated);
  var rough = select(mix(select(surfaceRoughness, 0.95, b.whole == 2u && rgb.g > rgb.r), 0.35, pane), select(select(mix(0.85, 0.25, pane), 0.05, isCoatedGlass), surfaceRoughness, isGroundOwn), generated);
  pastGi = select(0.0, 1.0, (generated || b.whole == 2u) && shadeExtra.moonshotInfo.z > 0.001);
  var col = shade(paint, n, rd, v.sun, direct, 1.0, rough, 0.0);
  pastGi = 0.0;
  if (isGroundOwn && style == ${FAR_GROUND_WATER}u) {
    let up = vec3f(0.0, 1.0, 0.0);
    let reflected = skyBaseRaw(reflect(rd, up)) * g.skyGain.y;
    let fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(-rd, up), 0.0), 5.0);
    let body = shade(paint, up, rd, v.sun, max(v.sun.y, 0.0) * lit, 1.0, 0.06, 0.0);
    col = mix(body, reflected, fresnel * 0.76);
  }
  if (!generated) {
    col += farFill(shade(paint, n, rd, v.sun, 0.0, 1.0, rough, 0.0), rgb, in.n.y, style, dist);
  }
  // The light the faces' colours were fitted under (#423's light.json): the sky's and the ground's light fill times the
  // engine's, the whole gain times brighter. Drawn in the engine's own, the wedge's walls were a third darker than
  // the photograph, and its foreground (100 m on, through the park's lens) darker still. Only in the wedge, where the
  // faces take over at 100 m (HANDOVER): the photograph vouches for no more. Out of it (or through a wider lens),
  // downtown's faces lit so stood at 150 against the cells' 89 beside them.
  if (photoFit > 0.0 && (v.light.x != 1.0 || v.light.y != 1.0)) {
    if (inWedge(in.seen, v.wedge, v.bear)) {
      let fitted = (col + (v.light.x - 1.0) * shade(paint, n, rd, v.sun, 0.0, 1.0, rough, 0.0)) * v.light.y;
      col = mix(col, fitted, photoFit);
    }
  }
  if (isCoatedGlass) {
    // Generated building & coated landmark glass (#2580): match near march-shade/finish.ts (0.1 body + coatMirror/glassMirror reflection).
    // Distant faces do not trace neighbouring towers, so dim downward/level reflections toward dark urban canyon shade
    // while keeping upward reflections crisp sky-lit.
    let hasCoat = (in.rgbStyle & 0xffffffu) != 0u;
    let glassBase = select(vec3f(0.35, 0.55, 0.67), rgb, hasCoat);
    let ownGlass = shade(glassBase, in.n, rd, v.sun, direct, 1.0, 0.05, 0.0) * 0.1;
    let facing = 1.0 - clamp(dot(-rd, in.n), 0.0, 1.0);
    let f2 = facing * facing;
    let clearMirror = vec3f(0.75 * (0.08 + 0.92 * f2 * f2 * facing));
    let refl = select(clearMirror, farCoatMirror(rd, in.n, rgb), hasCoat);
    let reflDir = reflect(rd, in.n);
    let canyon = mix(0.28, 0.90, smoothstep(-0.18, 0.22, reflDir.y)) * select(1.0, 0.72, style == ${FAR_SPANDREL}u);
    // The sky as the near panes' own mirrors have it (march-trace/refl.ts reflSkyBasePhys: its gain, its whitening, and the
    // brighter band of the horizon). High over the roofs round it a pane shows nothing but that.
    let hDir = normalize(vec3f(reflDir.x, max(reflDir.y, 0.02), reflDir.z));
    var reflSky = skyBaseRaw(hDir) * g.skyGain.y * mix(1.0, 2.5, farDay());
    // (The near mirrors' sky is the physical one, a quarter paler still at the horizon than this one.)
    let whiten = 1.0 - 0.73 * (1.0 - clamp(shadeExtra.skyReflect.x, 0.0, 1.0));
    reflSky = mix(reflSky, vec3f(max(reflSky.r, max(reflSky.g, reflSky.b))), whiten);
    let above = (in.seen.y + g.eye.y) * 0.1;
    let openSky = select(smoothstep(60.0, 220.0, above), smoothstep(80.0, 200.0, above), isHeroCoated);
    col = ownGlass + reflSky * mix(select(0.7, 0.8, isHeroCoated) * canyon, 0.90, openSky) * refl;
  } else if (!isGroundOwn && style == 15u) {
    // A landmark's glass shows what is across from it, which from far is the sky a little darker.
    let facing = 1.0 - max(dot(-rd, in.n), 0.0);
    col = mix(col, skyBase(reflect(rd, in.n)) * 0.8, clamp(0.25 + 0.75 * (0.04 + 0.96 * pow(facing, 5.0)), 0.0, 1.0));
  }
  // A window that is one of the eggs' lockers (lockers.ts, eggs-lockers.ts) has its own light in its pane, by day as by
  // night, in place of its room's and of its glass; while the window screen is up it is one of the screen's panes.
  // Where its pane is under two pixels across, the pixel its bay falls in is lit whole: a point of light, not a smear.
  var locker = 0.0;
  let lockersShown = bitcast<f32>(lockers[0].z);
  if (lockersShown > 0.0 && !isGroundOwn && style != 0u && style < ${FAR_HALL}u && abs(in.n.y) < 0.5) {
    let found = lockerAt(in.id & 0xffffffu, in.way, i32(floor(fx)), i32(floor(fy)));
    if (found.x > 0u) {
      let glass = mix(sharp, 1.0, blur);
      let hot = select(0.0, 1.0, lockers[0].y == found.y + 1u);
      // (Its pane is its light, lockers.ts; under the pointer the light spills onto the wall round the pane, an eighth as
      // bright. It stays lit while the window screen is up only under the pointer: the rest are the screen's then.)
      let light = lockerLight(found, g.time, clamp(g.weather.z * 3.0, 0.0, 1.0));
      locker = glass * lockersShown * (1.0 - g.air.z * (1.0 - hot));
      col = mix(col, light, locker) + light * (1.0 - glass) * 0.12 * hot * lockersShown;
    }
  }
  var outAlpha = 1.0;
  let portalOn = g.portal.z > g.portal.x && g.air.z > 0.0;
  if (g.weather.z > 0.0 || portalOn) {
    let dark = clamp(g.weather.z * 3.0, 0.0, 1.0);
    // Where the point is as the march measures (from its corner near the eye), and how many metres a pixel is there.
    let at = in.seen + g.eye;
    let wide = max(dot(in.seen, v.forward), 1.0) * v.pixel * 0.1;
    // The wall's windows: a styled face's by its style. A landmark's glass has none (its faces come from its rule, which
    // draws its own), and while windows' light and the window screen were for styled faces alone, Salesforce Tower
    // stood dark over a lit city and took no part in what the city's windows show (the Matrix's rain, eggs.ts). So a
    // landmark's glass is given a grid of windows here and then goes the one way every wall goes, below: where its
    // rule says a storey and a bay (heroes.rs night: a wall of glass from floor to floor) by those, under its own
    // lit part; where it says none, its glass is its windows already, each face of it a room's.
    var lit = !isGroundOwn && style != 0u && style < ${FAR_HALL}u;
    var wx = fx; var wy = fy; var bx = ax; var by = ay;
    var pw = st.size.z; var y0 = 0.26; var ph = st.size.w;
    var panes = pane;
    var least = 0.0;
    // How much of the window screen its panes show: all of it, but a wall of glass from floor to floor is twice the
    // pane a wall with windows is, and showed the Matrix's rain two and a half times as strong as the towers round it.
    var shows = 1.0;
    if (!isGroundOwn && style == 15u && abs(in.n.y) < 0.5) {
      var storey = select(3.5, 3.8, isHouse);
      var bay = 3.0;
      var up = in.high * 0.1;
      var under = 1e9;
      pw = select(1.0, 0.82, isHouse);
      y0 = select(0.0, 0.16, isHouse);
      ph = select(1.0, 0.68, isHouse);
      if (!isHouse) {
        for (var i = 0u; i < 8u; i++) {
          let h = g.beacon[i];
          if (h.more.w <= 0.0) { break; }
          let q = (at - h.at.xyz) * 0.1;
          if (length(q.xz) > h.more.w) { continue; }
          up = q.y;
          // (A tower of glass from floor to floor is let to firms that work late: two fifths of it are lit, where a building's share falls out a sixth to a half. Left to that chance, Salesforce Tower drew a fifth and stood dim among brighter towers.)
          if (h.more.y > 0.0) { storey = h.more.y; bay = h.more.z; pw = 0.86; y0 = 0.2; ph = 0.62; least = 0.42; shows = 0.6; }
          if (h.colour.a > 0.0) { under = h.span.x; }
          break;
        }
      }
      lit = up < under;
      wx = in.along / bay; wy = up / storey; bx = max(along1 / bay, 0.0001); by = max(high1 / storey, 0.0001);
      panes = mix(within(fract(wx), 0.5 - pw * 0.5, 0.5 + pw * 0.5, bx) * within(fract(wy), y0, y0 + ph, by), pw * ph, smoothstep(0.3, 0.8, max(bx, by)));
    }
    // At night a room with someone home is lit (as the march's windows): rows of panes, a floor and a run of bays at
    // a time, which fade into the wall's own glow as they go under two pixels (march.ts NIGHT_WALL).
    if (lit) {
      let wall = nightWall(wx, wy, bx, by, pw, y0, ph, in.id + in.way * 7919u, least);
      let coatedNight = isHouse || isHeroCoated;
      let litDark = select(dark, g.weather.z, coatedNight);
      if (coatedNight && style == 15u) {
        col *= 1.0 - clamp(wall.a, 0.0, 1.0) * dark * 0.85;
      }
      // (A pane some pixels across is a lit room and no lamp, march.ts PANE_LIGHT: from a pixel and a half wide to four.)
      let near = smoothstep(1.5, 4.0, pw / bx);
      let paneGain = select(mix(mix(2.4, ${PANE_LIGHT}, near), 1.5, smoothstep(0.3, 0.8, bx)), mix(1.35, ${PANE_LIGHT}, near) * select(1.0, 0.68, isHeroCoated), coatedNight);
      let uv = in.pos.xy / g.res;
      if (portalOn) {
        // YouTube skyscraper portal: cut transparent glass holes inside g.portal so the live video behind the canvas
        // shines through individual skyscraper panes while mullions, spandrels, walls and sky stay 100% opaque.
        if (uv.x >= g.portal.x && uv.x <= g.portal.z && uv.y >= g.portal.y && uv.y <= g.portal.w) {
          let edgeX = smoothstep(g.portal.x, g.portal.x + 0.004, uv.x) * (1.0 - smoothstep(g.portal.z - 0.004, g.portal.z, uv.x));
          let edgeY = smoothstep(g.portal.y, g.portal.y + 0.006, uv.y) * (1.0 - smoothstep(g.portal.w - 0.006, g.portal.w, uv.y));
          let farLift = mix(1.0, 2.35, smoothstep(0.25, 0.75, max(bx, by)));
          let glass = clamp(panes * farLift, 0.0, 1.0);
          let hole = glass * g.air.z * edgeX * edgeY * 0.94;
          outAlpha = min(outAlpha, 1.0 - hole);
          col += wall.rgb * wall.a * litDark * paneGain * (1.0 - hole) * (1.0 - locker);
        } else {
          col += wall.rgb * wall.a * litDark * paneGain * (1.0 - g.air.z * 0.6) * (1.0 - locker);
        }
      } else {
        // The window screen (march.ts SCREEN, eggs.ts): the panes show the picture where they are in the view, and their
        // own lamps as much as it leaves on.
        let pic = screenAt(uv);
        col += wall.rgb * wall.a * litDark * paneGain * (1.0 - pic.a) * (1.0 - locker) + pic.rgb * panes * shows * 2.4;
      }
    }
    if (isHouse && style == ${FAR_HALL}u && abs(in.n.y) < 0.5) {
      // Street-floor hall glass (general.rs HALL_PANE): warm lit hall by night, matching windowGlow(251).
      col = col * (1.0 - dark * 0.85) + vec3f(1.0, 0.74, 0.42) * 0.90 * g.weather.z * ${PANE_LIGHT} * 0.85;
    }
    // A tree's crown in a city at night is not black (march.ts LEAF_NIGHT, matching lit-primary.ts * 0.6 on leaf faces).
    if (b.whole == 2u && rgb.g > rgb.r) { col += leafNight(paint, in.n, at, 1.0) * dark * 0.6; }
    // A landmark's own light (heroes.rs night, march.ts LANDMARK_LIGHT): its crown, its spire. Its lamps are the city's
    // too: what the windows show, the crown's screen shows, and its own light as much as that leaves on.
    let own = landmarkLight(at, wide);
    if (own.r + own.g + own.b > 0.0) {
      let uv = in.pos.xy / g.res;
      if (portalOn) {
        if (uv.x >= g.portal.x && uv.x <= g.portal.z && uv.y >= g.portal.y && uv.y <= g.portal.w) {
          let hole = min(own.g, 1.0) * 0.88 * g.air.z;
          outAlpha = min(outAlpha, 1.0 - hole);
          col += own * dark * (1.0 - hole);
        } else {
          col += own * dark * (1.0 - g.air.z * 0.5);
        }
      } else {
        let shown = screenAt(uv);
        // (As much of it as its own windows show, measured: half, where every pixel of a lit part is lamp and a wall is one
        // part in four pane. Whole, the crown was the brightest thing in the Matrix; a sixth was measured under its fog,
        // which lay over the shaft and not the crown, and under the cloud that replaced it the crown was a dark cap, #450.)
        col += own * dark * (1.0 - shown.a) + shown.rgb * min(own.g, 1.0) * 0.5;
      }
    }
    col += landmarkLamp(at) * dark + spanLight(at, n, paint, 0.0) * clamp(g.weather.z * 1.25, 0.0, 1.0);
    // A landmark's lamp, in its own colour as its cells are (lit-primary.ts, a sign's), and brighter where it is smaller than
    // the pixel it is given: from across the bay it is a point of light and not a dab of paint.
    if (!isGroundOwn && style == ${FAR_LAMP}u) { col += max(rgb + (rgb - vec3f(dot(rgb, vec3f(0.333)))) * 5.0, vec3f(0.0)) * mix(3.2, 7.0, smoothstep(0.2, 0.8, wide)) * dark; }
  }
  // The march's air, from the same function (march-shade-wgsl.ts surfaceAir): the height haze, blended with the sky's
  // aerial perspective table by day as the cells are (#1616). With the haze alone here the faces past 500 m were
  // hazed by another rule than the cells before them, a step in tone at the handover.
  col = surfaceAir(col, hazeColour(rd), rd, dist, (in.pos.xy + shadeExtra.jitter.xy) / g.res);
  // The march's fog (FOG), as over the cells: the faces begin 100 m off in the wedge, and the bank had stopped there.
  if (g.fog.x > 0.0) {
    col = inFog(col, rd, dist);
    if (outAlpha < 1.0) { outAlpha = mix(outAlpha, 1.0, fogged(rd, dist).x * 0.65); }
  }
  // Linear HDR radiance directly; glow.ts handles bloom and display mapping.
  return vec4f(max(col, vec3f(0.0)), outAlpha);
}
@vertex fn vsSeed(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
// Seeds ownDepth from the marched depth buffer inside the far pass (#957, #1181) so hardware Early-Z rejects
// far geometry behind foreground marched buildings and lets fsOpaque run with full Apple TBDR HSR (no discard).
// Offset 0.3% behind met so MERGE (depthCompare: 'greater') and march-patch-vel never mistake seeded pixels for far hits
// (depth32float near 0.0 keeps full 24-bit mantissa precision out past 1e5 cells; non-grounded/shoreline tiles where
// marched ground/sea remains past reach stay on fs/ours() via t.owned).
struct SeedOut { @location(0) colour: vec4f, @builtin(frag_depth) depth: f32 }
struct SeedVelOut { @location(0) colour: vec4f, @location(1) vel: vec2f, @builtin(frag_depth) depth: f32 }
struct SeedPortalOut { @location(0) colour: vec4f, @location(1) mask: f32, @builtin(frag_depth) depth: f32 }
struct SeedPortalVelOut { @location(0) colour: vec4f, @location(1) mask: f32, @location(2) vel: vec2f, @builtin(frag_depth) depth: f32 }
fn seedDepth(at: vec4f) -> f32 {
  let z = textureLoad(marched, vec2i(at.xy), 0);
  if (z <= 0.0) { return 0.0; }
  return clamp(z / (1.003 + 0.02 * z), 0.0, 1.0);
}
// Color outputs are masked off (writeMask: 0) but still declared in the return struct: WebKit's pipeline validator
// rejects a bare scalar @builtin(frag_depth) fragment return whenever fragment.targets is non-empty (#1267).
@fragment fn fsSeed(@builtin(position) at: vec4f) -> SeedOut {
  return SeedOut(vec4f(0.0), seedDepth(at));
}
@fragment fn fsSeedVel(@builtin(position) at: vec4f) -> SeedVelOut {
  return SeedVelOut(vec4f(0.0), vec2f(0.0), seedDepth(at));
}
@fragment fn fsSeedPortal(@builtin(position) at: vec4f) -> SeedPortalOut {
  return SeedPortalOut(vec4f(0.0), 0.0, seedDepth(at));
}
@fragment fn fsSeedPortalVel(@builtin(position) at: vec4f) -> SeedPortalVelOut {
  return SeedPortalVelOut(vec4f(0.0), 0.0, vec2f(0.0), seedDepth(at));
}
// Cheap depth-only boundary prepass (#1181): runs ours() + discard with writeMask: 0 so the subsequent
// depthCompare == 'equal' colour pass runs shadeFar with zero discard, restoring hardware Early-Z / TBDR HSR.
@fragment fn fsBoundaryDepth(in: Out) -> Drawn {
  if (!ours(in)) { discard; }
  return Drawn(vec4f(0.0));
}
@fragment fn fsBoundaryDepthVel(in: Out) -> DrawnVel {
  if (!ours(in)) { discard; }
  return DrawnVel(vec4f(0.0), vec2f(0.0));
}
@fragment fn fsBoundaryDepthPortal(in: Out) -> DrawnPortal {
  if (!ours(in)) { discard; }
  return DrawnPortal(vec4f(0.0), 0.0);
}
@fragment fn fsBoundaryDepthPortalVel(in: Out) -> DrawnPortalVel {
  if (!ours(in)) { discard; }
  return DrawnPortalVel(vec4f(0.0), 0.0, vec2f(0.0));
}
@fragment fn fs(in: Out) -> Drawn {
  let r = shadeFar(in);
  return Drawn(vec4f(r.rgb, 1.0));
}
@fragment fn fsVel(in: Out) -> DrawnVel {
  let r = shadeFar(in);
  return DrawnVel(vec4f(r.rgb, 1.0), motionAt(in.pos.xy, in.seen));
}
@fragment fn fsOpaque(in: Out) -> Drawn {
  let r = shadeFar(in);
  return Drawn(vec4f(r.rgb, 1.0));
}
@fragment fn fsOpaqueVel(in: Out) -> DrawnVel {
  let r = shadeFar(in);
  return DrawnVel(vec4f(r.rgb, 1.0), motionAt(in.pos.xy, in.seen));
}
@fragment fn fsPortal(in: Out) -> DrawnPortal {
  let r = shadeFar(in);
  return DrawnPortal(vec4f(r.rgb, 1.0), r.a);
}
@fragment fn fsPortalVel(in: Out) -> DrawnPortalVel {
  let r = shadeFar(in);
  return DrawnPortalVel(vec4f(r.rgb, 1.0), r.a, motionAt(in.pos.xy, in.seen));
}
@fragment fn fsOpaquePortal(in: Out) -> DrawnPortal {
  let r = shadeFar(in);
  return DrawnPortal(vec4f(r.rgb, 1.0), r.a);
}
@fragment fn fsOpaquePortalVel(in: Out) -> DrawnPortalVel {
  let r = shadeFar(in);
  return DrawnPortalVel(vec4f(r.rgb, 1.0), r.a, motionAt(in.pos.xy, in.seen));
}
// Dedicated additive night neon-wash fragment shader (#429): runs at the end of the far pass with depthCompare == 'equal'
// so only visible frontmost pixels near active neon emitters pay for neonLight, leaving shadeFar at full SIMD32 occupancy
// and exact front-to-back early-Z order. Air haze and marine fog are linear in scene radiance, so scaling the added term
// by (1 - haze) * (1 - fog) matches evaluating neonLight inside shadeFar.
fn neonFar(in: Out) -> vec4f {
  let dark = clamp(g.weather.z * 3.0, 0.0, 1.0);
  if (dark <= 0.0) { return vec4f(0.0); }
  let style = in.rgbStyle >> 24u;
  let rgb = farStyleCWall(in.rgbStyle, in.n);
  let st = styles.s[min(style, 15u)];
  let fx = in.along / max(st.size.y, 0.01);
  let fy = in.high * 0.1 / max(st.size.x, 0.01);
  let ax = max(fwidth(fx), 0.0001);
  let ay = max(fwidth(fy), 0.0001);
  var pane = within(fract(fx), 0.5 - st.size.z * 0.5, 0.5 + st.size.z * 0.5, ax) * within(fract(fy), 0.26, 0.26 + st.size.w, ay);
  pane = mix(pane, st.size.z * st.size.w, smoothstep(0.3, 0.8, max(ax, ay))) * f32(b.whole != 6u && style != 0u && style < ${FAR_HALL}u);
  let dist = max(length(in.seen), 1.0);
  let paint = select(farPaint(rgb, st.glass.rgb, pane, in.n.y, style, dist), rgb, b.whole >= 3u);
  let rough = mix(0.9, 0.35, pane);
  let rd = in.seen / dist;
  var add = neonLight(in.seen + g.eye, in.n, rd, paint, rough) * dark;
  if (add.r + add.g + add.b <= 0.0) { return vec4f(0.0); }
  add *= 1.0 - haze(rd, dist);
  if (g.fog.x > 0.0) { add *= 1.0 - fogged(rd, dist).x; }
  return vec4f(max(add, vec3f(0.0)), 0.0);
}
@fragment fn fsNeon(in: Out) -> Drawn {
  return Drawn(neonFar(in));
}
@fragment fn fsNeonVel(in: Out) -> DrawnVel {
  return DrawnVel(neonFar(in), vec2f(0.0));
}
@fragment fn fsNeonPortal(in: Out) -> DrawnPortal {
  return DrawnPortal(neonFar(in), 0.0);
}
@fragment fn fsNeonPortalVel(in: Out) -> DrawnPortalVel {
  return DrawnPortalVel(neonFar(in), 0.0, vec2f(0.0));
}
// Each pixel's window as the lockers know it (lockers.ts, Key): its building's number, its way, whether it is a
// wall with windows (flag 1) and in a pane's glass (flag 2); its bay; its storey; its style. Beside it, where the
// point is from the eye (cells). For placing the lockers where the landing's eye sees them (main.ts lockerWindows).
struct Keys { @location(0) key: vec4u, @location(1) at: vec4f }
@fragment fn fsKeys(in: Out) -> Keys {
  if (!ours(in)) { discard; }
  let style = in.rgbStyle >> 24u;
  let st = styles.s[min(style, 15u)];
  let fx = in.along / max(st.size.y, 0.01);
  let fy = in.high * 0.1 / max(st.size.x, 0.01);
  let ax = max(fwidth(fx), 0.0001);
  let ay = max(fwidth(fy), 0.0001);
  let pane = within(fract(fx), 0.5 - st.size.z * 0.5, 0.5 + st.size.z * 0.5, ax) * within(fract(fy), 0.26, 0.26 + st.size.w, ay);
  let flags = select(0u, 1u, b.whole != 6u && style != 0u && style < ${FAR_HALL}u && abs(in.n.y) < 0.5) | select(0u, 2u, pane > 0.5);
  return Keys(vec4u((in.id & 0xffffffu) | (in.way << 24u) | (flags << 28u), bitcast<u32>(i32(floor(fx))), bitcast<u32>(i32(floor(fy))), style), vec4f(in.seen, 1.0));
}
// Each pixel's building, and which way its face looks (1 up, 2 to 5 the walls): for measuring.
@fragment fn fsIds(in: Out) -> @location(0) vec4f {
  if (!ours(in)) { discard; }
  return vec4f(f32(in.id & 255u) / 255.0, f32((in.id >> 8u) & 255u) / 255.0, f32((in.id >> 16u) & 255u) / 255.0, f32(in.way) / 255.0);
}

// A backdrop pixel can belong to the sea plane or the DEM. The regular march
// remains authoritative at every depth it resolved. Reverse depth then lets
// nearer FAR1 faces (including islands and bridges) stand in front of both.
struct HorizonOut {
  @builtin(position) pos: vec4f,
  @location(0) seen: vec3f,
  @location(1) normal: vec3f,
  @location(2) height: f32,
  @location(3) @interpolate(flat) sea: u32,
}
@vertex fn vsHorizon(@location(0) point: vec3f, @location(1) normal: vec3f) -> HorizonOut {
  if (normal.y == 0.0) {
    // Conservatively clip the analytic sea carrier triangle to the NDC Y band where 0 < -rd.y <= (eye.y - sea) / 5000
    // so street-canyon views skip ~90% of fullscreen fragment invocations while staying bit-identical everywhere (#2646).
    if (g.eye.y <= g.sea) {
      return HorizonOut(vec4f(0.0, 0.0, -1.0, 1.0), vec3f(0.0), normal, 0.0, 1u);
    }
    var outPos = point.xy;
    if (v.up.y > 0.1 && v.tanHalf > 0.0) {
      let ty = v.tanHalf;
      let tx = ty * v.aspect;
      let rMax = sqrt(1.0 + tx * tx + ty * ty) * 1.02;
      let rollSlack = tx * abs(v.right.y);
      let invUy = 1.0 / (ty * v.up.y);
      let yHi = clamp((rollSlack - v.forward.y) * invUy + 0.02, -1.0, 1.0);
      let maxNegRy = ((g.eye.y - g.sea) / 5000.0) * rMax;
      let yLo = clamp((-maxNegRy - v.forward.y - rollSlack) * invUy - 0.02, -1.0, 1.0);
      if (yHi <= -1.0 || yLo >= 1.0 || yHi <= yLo) {
        return HorizonOut(vec4f(0.0, 0.0, -1.0, 1.0), vec3f(0.0), normal, 0.0, 1u);
      }
      outPos = vec2f(point.x, yLo + (point.y + 1.0) * 0.5 * (yHi - yLo));
    }
    return HorizonOut(vec4f(outPos, 0.0, 1.0), vec3f(0.0), normal, 0.0, 1u);
  }
  let at = point + vec3f(v.bear.z, g.sea - g.eye.y, v.bear.w);
  let d = dot(at, v.forward);
  return HorizonOut(vec4f(dot(at, v.right) / (v.tanHalf * v.aspect) - v.jitter.x * d,
                          dot(at, v.up) / v.tanHalf - v.jitter.y * d, NEAR, d), at, normal, point.y, 0u);
}
struct HorizonSample { colour: vec4f, depth: f32, seen: vec3f }
// The air over the sea and the hills past the city's own faces: the air every other surface has (surfaceAir), and past
// 16 km more and more of the sky they stand before, all of it at the edge of the world. The haze alone ended in a light
// 1.6 times the sky's: a white band along the horizon by day and a blue one by night (#2580).
fn farAir(col: vec3f, rd: vec3f, dist: f32, uv: vec2f) -> vec3f {
  let edge = skyBasePhys(normalize(vec3f(rd.x, 0.0, rd.z))) * stormSky(0.0);
  return mix(surfaceAir(col, edge, rd, dist, uv), edge, 1.0 - exp(-max(dist - 160000.0, 0.0) / 240000.0));
}
fn horizon(in: HorizonOut) -> HorizonSample {
  if (textureLoad(marched, vec2i(in.pos.xy), 0) > 0.0) { discard; }
  var seen = in.seen;
  var depth = in.pos.z;
  var rd = vec3f(0.0);
  var colour = vec3f(0.0);
  if (in.sea == 1u) {
    let uv = (in.pos.xy + v.jitter.zw) / g.res * 2.0 - 1.0;
    rd = normalize(v.forward + v.right * (uv.x * v.tanHalf * v.aspect) - v.up * (uv.y * v.tanHalf));
    if (rd.y >= 0.0 || g.eye.y <= g.sea) { discard; }
    let t = (g.sea - g.eye.y) / rd.y;
    depth = NEAR / (t * dot(rd, v.forward));
    seen = rd * min(t, 1600000.0);
    let up = vec3f(0.0, 1.0, 0.0);
    let water = vec3f(${materials().slice(5 * 8, 5 * 8 + 3).join(', ')});
    let reflected = skyBaseRaw(reflect(rd, up)) * g.skyGain.y;
    let fresnel = 0.02 + 0.98 * pow(1.0 + rd.y, 5.0);
    let body = shade(water, up, rd, g.sun, max(g.sun.y, 0.0), 1.0, 0.06, 0.0);
    colour = mix(body, reflected, fresnel * 0.76);
  } else {
    if (in.height <= 0.0 || edited(seen)) { discard; }
    rd = normalize(seen);
    let n = normalize(in.normal);
    let coastal = vec3f(0.105, 0.116, 0.115);
    let hillside = vec3f(0.082, 0.111, 0.055);
    let surface = mix(coastal, hillside, smoothstep(40.0, 850.0, in.height));
    colour = shade(surface, n, rd, g.sun, max(dot(n, g.sun), 0.0), 1.0, 0.95, 0.0);
  }
  let dist = length(seen);
  if (depth <= 0.0 || depth > 1.0 || dist < 5000.0) { discard; }
  var lit = farAir(colour, rd, dist, (in.pos.xy + shadeExtra.jitter.xy) / g.res);
  // The weather's fog, as over the far faces in shadeFar: the march drew before this, so its own cannot reach here.
  if (g.fog.x > 0.0) { lit = inFog(lit, rd, dist); }
  return HorizonSample(vec4f(lit, 1.0), depth, seen);
}
@fragment fn fsHorizon(in: HorizonOut) -> SeedOut {
  let hit = horizon(in);
  return SeedOut(hit.colour, hit.depth);
}
@fragment fn fsHorizonVel(in: HorizonOut) -> SeedVelOut {
  let hit = horizon(in);
  return SeedVelOut(hit.colour, motionAt(in.pos.xy, hit.seen), hit.depth);
}
@fragment fn fsHorizonPortal(in: HorizonOut) -> SeedPortalOut {
  let hit = horizon(in);
  return SeedPortalOut(hit.colour, 0.0, hit.depth);
}
@fragment fn fsHorizonPortalVel(in: HorizonOut) -> SeedPortalVelOut {
  let hit = horizon(in);
  return SeedPortalVelOut(hit.colour, 0.0, motionAt(in.pos.xy, hit.seen), hit.depth);
}

`

// What the far model drew, merged losslessly into the unified reversed-Z depth32float buffer (`NEAR / d`):
// every overlay and post pass (cars, people, signs, fog, froxels, clouds, crumbs) then sees both marched and far depth in one buffer.
const MERGE = /* wgsl */ `
@group(0) @binding(0) var faces: texture_depth_2d;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) at: vec4f) -> @builtin(frag_depth) f32 {
  let z = textureLoad(faces, vec2i(at.xy), 0);
  if (z <= 0.0) { discard; }
  return z;
}
`

/** The far model's listing (pack.ts `far.json`, the release manifest's `far` asked for on #450). */
export interface Listing {
  size: number
  bands: number[]
  lods: number[]
  tiles: Record<string, (Rec | null)[]>
  credit?: string
  /** The landing's cut: where its eye is (cells), and one object a tile, its paths from the manifest as the bands' are. */
  landing?: Landing
  /** #423's wedge, whose faces are finer: its apex (cells, x and z), the compass bearings it lies between and how far it reaches (metres). */
  wedge?: { at: [number, number]; from: number; to: number; far: number }
  /** The light the faces' colours were fitted under (#423's light.json): the sky's and the ground's light `fill` times the engine's, the whole `gain` times brighter. */
  light?: { fill: number; gain: number }
  /** Tiles that hold only landmarks' faces (pack.ts owner `hero`): drawn over the cells, which keep their ground. */
  landmarks?: string[]
  /** Listed tiles completely inside the packed survey. Older packs carry no footprint. */
  ground?: string[]
}
type Rec = { path: string; bytes: number; sha256: string; /** How many faces it holds, once it has been here. */ faces?: number }

/** A partial or legacy pack may draw faces over the cells without owning the surrounding ground. */
export const grounded = (listing: Listing): Set<string> => new Set(listing.ground ?? [])

/** Distance from a point to a box (cells), zero inside it: the far tiles' `d`. Allocation-free. */
export function boxAway(ex: number, ey: number, ez: number, lo: readonly number[], hi: readonly number[]): number {
  const dx = ex < lo[0] ? lo[0] - ex : ex > hi[0] ? ex - hi[0] : 0
  const dy = ey < lo[1] ? lo[1] - ey : ey > hi[1] ? ey - hi[1] : 0
  const dz = ez < lo[2] ? lo[2] - ez : ez > hi[2] ? ez - hi[2] : 0
  return Math.hypot(dx, dy, dz)
}
/**
 * How far a tile is for prefetching (#651): the nearer of its distance from the eye (`d`) and from the place the eye is
 * heading for (`ex + dx, ez + dz`, perf-mode.ts `lookahead`). A tile 400 m ahead of a car at 150 mph asks as if it were
 * under it, and one 400 m behind asks as far as it is. With no shift (`dx = dz = 0`) it is `d`, unchanged.
 */
export function prefetchAway(d: number, ex: number, ey: number, ez: number, dx: number, dz: number, lo: readonly number[], hi: readonly number[]): number {
  if (dx === 0 && dz === 0) return d
  const ahead = boxAway(ex + dx, ey, ez + dz, lo, hi)
  return ahead < d ? ahead : d
}

export interface FarWantSortItem {
  driveDistance?: number
  band: number
  d: number
  seen: number
  packUrl: string | null
  packHot: number
}

/**
 * Strict weak ordering for far-tile fetch requests (#544):
 * partitions seen before unseen, then by band (cut `-1`, coarse `0`, finer `1+`), then drains hot/in-flight
 * VXPK packs and groups cold packs contiguously within `band === 0` so a 16 MiB phone packCache never thrashes
 * across interleaved 4-7 MB packs. Every sort key is a per-element tuple, guaranteeing transitivity across
 * mixed seen/unseen and band 0 / band 1+ entries on all tiers.
 */
export function sortFarWants<T extends FarWantSortItem>(want: T[]): T[] {
  const packBestSeen = new Map<string, number>()
  const packMinDist = new Map<string, number>()
  for (let i = 0; i < want.length; i++) {
    const w = want[i]
    if (w.band !== 0 || !w.packUrl) continue
    const key = w.seen > 0 ? `s:${w.packUrl}` : `u:${w.packUrl}`
    if (w.seen > (packBestSeen.get(key) ?? -1)) packBestSeen.set(key, w.seen)
    if (w.d < (packMinDist.get(key) ?? Infinity)) packMinDist.set(key, w.d)
  }
  want.sort((a, b) => {
    const visDiff = (a.seen > 0 ? 0 : 1) - (b.seen > 0 ? 0 : 1)
    if (visDiff) return visDiff
    if (a.band !== b.band) return a.band - b.band
    if (a.band === 1 && a.driveDistance !== b.driveDistance) return (a.driveDistance ?? Infinity) - (b.driveDistance ?? Infinity)
    if (a.band === 0) {
      const hotDiff = b.packHot - a.packHot
      if (hotDiff) return hotDiff
      const aUrl = a.packUrl ?? ''
      const bUrl = b.packUrl ?? ''
      if (aUrl !== bUrl) {
        if (a.seen > 0) {
          const aScore = a.packUrl ? (packBestSeen.get(`s:${a.packUrl}`) ?? a.seen) : a.seen
          const bScore = b.packUrl ? (packBestSeen.get(`s:${b.packUrl}`) ?? b.seen) : b.seen
          if (bScore !== aScore) return bScore - aScore
        } else {
          const aDist = a.packUrl ? (packMinDist.get(`u:${a.packUrl}`) ?? a.d) : a.d
          const bDist = b.packUrl ? (packMinDist.get(`u:${b.packUrl}`) ?? b.d) : b.d
          if (aDist !== bDist) return aDist - bDist
        }
        return aUrl < bUrl ? -1 : 1
      }
    }
    return (a.seen > 0 ? b.seen - a.seen : 0) || a.d - b.d
  })
  return want
}

/** Conservative face-count reservation for a listed band record: 3x for finer bands (`band > 0`) to leave headroom, 1x for coarse/cut (#255). */
export const farBandReserve = (band: number, bytes: number): number => (band > 0 ? (bytes * 3) / 20 : bytes / 20)

export interface EvictCandidate {
  /** 0 = stale (unused > 120 frames), 1 = finer that is out of view or past where the view's detail goes, 2 = unseen coarse. */
  tier: 0 | 1 | 2
  band: number
  dist: number
  used: number
  faces: number
}

/**
 * Pure eviction planner for visible finer bands (#255, #431):
 * When returning to a viewpoint on a tight phone/tablet budget, unseen or stale bands from a previous area can sit
 * below `budget` so the over-budget trim never runs while `planFarFetches` rejects visible finer bands. Reclaims only
 * stale/unseen bands — never currently-needed visible bands — and only when reclaiming them actually frees enough
 * headroom to admit a waiting visible finer band.
 */
export function planVisibleFinerReclaim<
  W extends { band: number; seen: number; bytes: number },
  E extends EvictCandidate,
>(
  want: readonly W[],
  evictable: readonly E[],
  held: number,
  comingFaces: number,
  comingCount: number,
  budget: number,
  maxComing = 6,
): E[] {
  if (!evictable.length) return []
  const pool = [...evictable].sort(
    (a, b) =>
      a.tier - b.tier ||
      (a.tier === 0
        ? a.used - b.used || b.band - a.band
        : a.tier === 1
          ? b.band - a.band || b.dist - a.dist || a.used - b.used
          : b.dist - a.dist || a.used - b.used),
  )
  let poolFaces = 0
  for (const e of pool) poolFaces += e.faces
  const dropped: E[] = []
  let nextIdx = 0
  let reserved = held + comingFaces
  // Plan for up to the available fetch slots (at least 1 so `canFitFiner` stays true while concurrency is full).
  let budgetSlots = Math.max(1, maxComing - comingCount)
  for (const w of want) {
    if (budgetSlots <= 0) break
    if (!(w.seen > 0)) continue
    if (w.band <= 0) {
      if (w.band === 0) reserved += farBandReserve(0, w.bytes)
      budgetSlots--
      continue
    }
    const est = farBandReserve(w.band, w.bytes)
    const need = reserved + est - budget
    if (need <= 0) {
      reserved += est
      budgetSlots--
      continue
    }
    if (need > poolFaces) continue
    let freed = 0
    while (freed < need && nextIdx < pool.length) {
      const e = pool[nextIdx++]!
      dropped.push(e)
      freed += e.faces
      poolFaces -= e.faces
    }
    reserved = reserved - freed + est
    budgetSlots--
  }
  return dropped
}

/** What a section of a layer is to the shader (`B.whole`): 1 a landmark, 2 a tree's crown, 3 a generated tower, 4 a low
 * generated building or a tower's backing, 5 a coated landmark, 6 core-baked ground/roads/bridges, 0 the photographed
 * city. From 3 up it is painted as its cells are. */
export const farWhole = (layer: string): number => layer === 'hero' ? 1 : layer === 'hero-coated' ? 5 : layer === 'ground-own' ? 6 : layer.includes('crown') ? 2 : layer === 'house' ? 3 : layer === 'house-far' ? 4 : 0

/**
 * Pure admission & `whole` gate for `far.ts` (#255):
 * - S1: uses the same `farBandReserve` for both finer-band admission and `canFitFiner` so `whole` never hangs waiting
 *   for a finer band the fetch gate refuses.
 * - S2: unseen band-0 prefetches (`band === 0 && !seen`) are gated against `budget` so they never fight the
 *   `held > budget * 1.15` unseen band-0 trim in a drop/refetch loop after `left()`.
 */
export function planFarFetches<T extends { band: number; seen: number; bytes: number }>(
  want: readonly T[],
  held: number,
  comingFaces: number,
  comingCount: number,
  budget: number,
  seenMissingBase: boolean,
  seenComing: boolean,
  minMissingFiner: number,
  maxComing = 6,
  unseenBudget = budget,
): { admit: T[]; reserved: number; startedSeen: boolean; canFitFiner: boolean; whole: boolean } {
  let reserved = held + comingFaces
  let coming = comingCount
  let startedSeen = false
  const admit: T[] = []
  for (const w of want) {
    if (coming >= maxComing) break
    const est = farBandReserve(w.band, w.bytes)
    if (!w.seen) {
      if (reserved >= unseenBudget || reserved + est > unseenBudget) continue
    } else if (w.band > 0) {
      if (reserved >= budget || reserved + est > budget) continue
    }
    if (w.band >= 0) reserved += est
    coming++
    if (w.seen) startedSeen = true
    admit.push(w)
  }
  const canFitFiner = minMissingFiner < Infinity && reserved < budget && reserved + minMissingFiner <= budget
  const whole = !seenMissingBase && !seenComing && !startedSeen && !canFitFiner
  return { admit, reserved, startedSeen, canFitFiner, whole }
}

interface Landing { eye: [number, number, number]; tiles: Record<string, Rec>; reach?: number; fov?: number; size?: [number, number]; yaw?: number; pitch?: number; heights?: number[] }
export interface Section { layer: string; pos: [number, number, number]; cell: number; c0: number[]; c2: number[]; uw: [number, number]; start: number; count: number; runs: { way: number; start: number; count: number; lods: number[] }[]; lo: number[]; hi: number[] }
interface Head { sections: Section[]; styles: { storey: number; bay: number; wide: number; tall: number; glass: number[] }[]; sun: { vector: [number, number, number] } | null; grouped: boolean }

// ── The draw loop's list (#974) ──
// On a ROG Ally the loop over every held section and run cost about 1.1 ms of the page's thread a frame (0.67 of it the
// loop's own, most of that the first touch of each section's boxes), and gave the same answers frame after frame. A
// band's sections are laid flat in typed arrays once, the first time it is drawn; the draws the loop chose are kept, and
// issued again without a test while nothing the tests read has changed: the eye, the view's planes, the reach, the
// detail, the neon lights' boxes and the bands each drawn tile holds (the same objects in the same order: a band that
// arrived, left or was let go changes that). "Changed" is any change (exact equality), so the list is what the tests
// would give. Runs of one section drawn one after another whose faces are contiguous are one draw: the same faces, in
// the same order, with the same state.

/** A band's sections as the draw loop reads them, flat. Per section: `box` lo xyz hi xyz, `axes` c0 xyz c2 xyz,
 *  `slot`, `hero` (1: no detail levels), its runs from `runFrom[i]` to `runFrom[i + 1]`. Per run: `way`, `start`, and
 *  `counts[r * (L + 1)]` its count, then its count at each of the L detail levels (0 where it has none). */
export interface FarFlat { secs: number; box: Float64Array; axes: Float64Array; slot: Int32Array; hero: Uint8Array; runFrom: Int32Array; way: Int32Array; start: Int32Array; counts: Int32Array; L: number }
export interface FarDrawSection { s: Pick<Section, 'layer' | 'c0' | 'c2' | 'runs' | 'lo' | 'hi'>; slot: number; cutOwner?: string }
export interface FarDrawHeld { buffer: GPUBuffer; sections: FarDrawSection[]; landmarkOnly?: FarDrawHeld; flat?: FarFlat; born?: number; /** Its first face's place in `buffer`, where that is a page of many bands (far-cull.ts). */ first?: number }
export interface FarDrawTile { key: string; lo: number[]; hi: number[]; anyHeld: boolean; lastSeen: number; lastD: number; full: boolean; owned?: boolean; own?: boolean; listed: boolean[]; held: (FarDrawHeld | null | 'coming')[] }
/** What a frame's draw loop reads besides the tiles. `planes`: the view's four side planes (`setPlanes`). */
/** How near the landing's eye the eye must be for its cut and its wedge to be used, cells. */
const LANDED = 200
/** The lens (half its height's tangent) the wedge's faces begin nearer through: under 50 degrees, where at 720 pixels tall a cell of the march is over 3 pixels across (the realm's is 25). Not by the picture's own pixels: the page's scale moves with its load, and the foreground would flip between cells and faces. */
const NARROW = Math.tan((50 * Math.PI) / 360)
/**
 * Whether a view is the front page's own long look from the wedge's apex, whose faces begin a hundred metres off. By its
 * lens alone a window wider than 16:9, whose lens is kept low to hold its sides (fov.ts), had the baked city from a
 * hundred metres on wherever one played, every face of it drawn twice, and so had anyone who aimed (#2590).
 * `page`: the front page itself (`cutAlone`), whose eye flies hundreds of metres to a sign while its cells stay round the
 * apex: there the lens alone says it, or the roofs between the two reaches would be drawn by neither.
 */
export const looksFromWedge = (wedge: { at: readonly number[] }, x: number, z: number, tanHalf: number, page = false): boolean =>
  tanHalf < NARROW && (page || Math.hypot(x - wedge.at[0], z - wedge.at[1]) < LANDED)
/** Inner CPU culling reach in cells matching the shader's full `ditherReach` cross-fade band (#1657). */
export const farCutReach = (rawCutReach: number): number => Math.max(0, rawCutReach - farHandoverHalfBand(rawCutReach))

export interface FarDrawView { ex: number; ey: number; ez: number; planes: Float64Array; cutReach: number; inv10Focal: number; minFaceMetres?: number; exact: boolean; neededOwn?: ReadonlySet<string>; furthCells: number; changed: ReadonlySet<string>; changedTurn?: number; tileSize?: number; landmarkReach?: number; neonBoxes: Float64Array; neonCount: number; opaqueReach?: number; nowSec?: number; editBoxes?: Float64Array; editCount?: number }
/** The calls the loop makes on a render pass. */
export interface FarDrawPass { setVertexBuffer(slot: number, buffer: GPUBuffer): void; setBindGroup(index: number, group: GPUBindGroup, offsets: Uint32Array, start: number, length: number): void; draw(vertices: number, instances: number, firstVertex: number, firstInstance: number): void }

// A standalone is part of the exact view only when a visible regular band
// replaces an absent cut and had that landmark stripped at upload.
const hiddenAtLanding = (t: FarDrawTile, C: number, neededOwn?: ReadonlySet<string>): boolean =>
  t.own ? !neededOwn?.has(t.key) : !t.listed[C]

export function flattenBand(sections: readonly FarDrawSection[], L: number, first = 0): FarFlat {
  const secs = sections.length
  let runs = 0
  for (const { s } of sections) runs += s.runs.length
  const f: FarFlat = { secs, box: new Float64Array(secs * 6), axes: new Float64Array(secs * 6), slot: new Int32Array(secs), hero: new Uint8Array(secs), runFrom: new Int32Array(secs + 1), way: new Int32Array(runs), start: new Int32Array(runs), counts: new Int32Array(runs * (L + 1)), L }
  let r = 0
  for (let i = 0; i < secs; i++) {
    const { s, slot } = sections[i]
    for (let a = 0; a < 3; a++) { f.box[i * 6 + a] = s.lo[a]; f.box[i * 6 + 3 + a] = s.hi[a]; f.axes[i * 6 + a] = s.c0[a]; f.axes[i * 6 + 3 + a] = s.c2[a] }
    f.slot[i] = slot
    f.hero[i] = s.layer === 'hero' || s.layer === 'hero-coated' ? 1 : 0
    f.runFrom[i] = r
    for (const run of s.runs) {
      f.way[r] = run.way; f.start[r] = first + run.start
      const o = r * (L + 1)
      f.counts[o] = run.count
      for (let k = 0; k < L; k++) f.counts[o + 1 + k] = run.lods[k] ?? 0
      r++
    }
  }
  f.runFrom[secs] = r
  return f
}

/** How far cells fine enough to show a landmark (1.6 m) reach on every side of the eye (world.ts), 10 cm cells: past it nothing but the far model has one. */
const LANDMARK_CELLS = DEVICE === 'phone' ? 3000 : 7000
/** Whether a box on the ground reaches a tile that is the cells' whole (`changed`). A landmark's own tile (far-own.ts) spans
 *  several and is in none of them: its sections there are left to the cells one by one, as far as cells show a landmark. */
export const touchesChanged = (changed: ReadonlySet<string>, size: number, x0: number, z0: number, x1: number, z1: number): boolean => {
  if (!(size > 0)) return false
  for (let z = Math.floor(z0 / size); z * size < z1; z++) for (let x = Math.floor(x0 / size); x * size < x1; x++) if (changed.has(`${x}_${z}`)) return true
  return false
}

/** The far model's draws, kept from frame to frame (one per far model: `issue` each frame). */
export class FarDraws {
  /** How many times the sections' and runs' tests were run (the list rebuilt), and the section tests in all: for checks. */
  rebuilds = 0
  sectionTests = 0
  faces = 0
  sections = 0
  drawn = 0
  /** The draws: their band's buffer, section slot, first face and count; `opaque` the no-discard fast path (#957, #1181); `neon` the same for the neon pipeline. */
  private n = 0
  private bufs: (GPUBuffer | null)[] = []
  private slot = new Int32Array(256)
  private start = new Int32Array(256)
  private count = new Int32Array(256)
  private on = 0
  private oBufs: (GPUBuffer | null)[] = []
  private oSlot = new Int32Array(256)
  private oStart = new Int32Array(256)
  private oCount = new Int32Array(256)
  private nn = 0
  private nBufs: (GPUBuffer | null)[] = []
  private nSlot = new Int32Array(16)
  private nStart = new Int32Array(16)
  private nCount = new Int32Array(16)
  /** What the list was made from. */
  private made = false
  private key = new Float64Array(22)
  private keyNeon = new Float64Array(0)
  private keyEdits = new Float64Array(0)
  private bands: (FarDrawHeld | null)[] = []
  private bandTile = new Int32Array(64)
  private bandOpaque = new Uint8Array(64)
  private bandBox = new Float64Array(64 * 6)
  private readonly drawnOwn = new Set<string>()
  private bandN = 0
  private offset = new Uint32Array(1)
  /** Whether a box (lo xyz hi xyz at `o`) meets any of the neon lights' boxes (`hitsNeon`). */
  private static hits(b: Float64Array, o: number, boxes: Float64Array, count: number) {
    for (let i = 0; i < count; i++) {
      const q = i * 6
      if (b[o + 3] >= boxes[q] && b[o] <= boxes[q + 3] && b[o + 4] >= boxes[q + 1] && b[o + 1] <= boxes[q + 4] && b[o + 5] >= boxes[q + 2] && b[o + 2] <= boxes[q + 5]) return true
    }
    return false
  }
  private readonly lods: readonly number[]
  private readonly C: number
  constructor(lods: readonly number[], C: number) { this.lods = lods; this.C = C }

  private grow(which: 'draw' | 'opaque' | 'neon', at: number) {
    const twice = (a: Int32Array) => { const b = new Int32Array(a.length * 2); b.set(a); return b }
    if (which === 'draw') { if (at < this.slot.length) return; this.slot = twice(this.slot); this.start = twice(this.start); this.count = twice(this.count) }
    else if (which === 'opaque') { if (at < this.oSlot.length) return; this.oSlot = twice(this.oSlot); this.oStart = twice(this.oStart); this.oCount = twice(this.oCount) }
    else { if (at < this.nSlot.length) return; this.nSlot = twice(this.nSlot); this.nStart = twice(this.nStart); this.nCount = twice(this.nCount) }
  }
  /** Adds a draw, as one with the draw before it when it is the same band and section and its faces follow on. */
  private add(which: 'draw' | 'opaque' | 'neon', buf: GPUBuffer, slot: number, start: number, count: number) {
    const bufs = which === 'neon' ? this.nBufs : which === 'opaque' ? this.oBufs : this.bufs
    const m = which === 'neon' ? this.nn : which === 'opaque' ? this.on : this.n
    const slots = which === 'neon' ? this.nSlot : which === 'opaque' ? this.oSlot : this.slot
    const starts = which === 'neon' ? this.nStart : which === 'opaque' ? this.oStart : this.start
    const counts = which === 'neon' ? this.nCount : which === 'opaque' ? this.oCount : this.count
    if (m > 0 && bufs[m - 1] === buf && slots[m - 1] === slot && starts[m - 1] + counts[m - 1] === start) { counts[m - 1] += count; return }
    this.grow(which, m)
    const s2 = which === 'neon' ? this.nSlot : which === 'opaque' ? this.oSlot : this.slot
    const st2 = which === 'neon' ? this.nStart : which === 'opaque' ? this.oStart : this.start
    const c2 = which === 'neon' ? this.nCount : which === 'opaque' ? this.oCount : this.count
    bufs[m] = buf; s2[m] = slot; st2[m] = start; c2[m] = count
    if (which === 'neon') this.nn++; else if (which === 'opaque') this.on++; else this.n++
  }

  /** Rebuilds the kept draw lists when inputs change without issuing any GPU calls. */
  prepare(tiles: readonly FarDrawTile[], v: FarDrawView): void {
    const { ex, ey, ez, planes, cutReach, exact, furthCells, changed } = v, C = this.C
    const opaqueReach = v.opaqueReach ?? Infinity
    const nowSec = v.nowSec ?? 0
    const cutReach2 = cutReach * cutReach
    // The tiles drawn, and their bands (per tile: a few comparisons, no section read).
    let same = this.made, bandN = 0, drawn = 0, hasCut = false
    for (let ti = 0; ti < tiles.length; ti++) {
      const t = tiles[ti]
      if (!t.anyHeld || t.lastSeen <= 0 || t.lastD > furthCells || changed.has(t.key)) continue
      const fdx = Math.max(Math.abs(t.lo[0] - ex), Math.abs(t.hi[0] - ex))
      const fdy = Math.max(Math.abs(t.lo[1] - ey), Math.abs(t.hi[1] - ey))
      const fdz = Math.max(Math.abs(t.lo[2] - ez), Math.abs(t.hi[2] - ez))
      if (fdx * fdx + fdy * fdy + fdz * fdz < cutReach2) continue
      // Filter before comparing the cached bands, even at a stationary eye.
      if (exact && hiddenAtLanding(t, C, v.neededOwn)) continue
      drawn++
      const cut = t.held[C] === 'coming' ? null : t.held[C]
      const useCut = cut && (!t.full || exact)
      const cutBand = useCut ? cut : cut?.landmarkOnly
      if (cutBand) hasCut = true
      const kFrom = useCut ? C : 0, kTo = cutBand ? C + 1 : C
      for (let bk = kFrom; bk < kTo; bk++) {
        const h = bk === C ? cutBand : t.held[bk]
        if (!h || h === 'coming') continue
        if (bandN >= this.bandTile.length) {
          const b = new Int32Array(this.bandTile.length * 2); b.set(this.bandTile); this.bandTile = b
          const op = new Uint8Array(this.bandOpaque.length * 2); op.set(this.bandOpaque); this.bandOpaque = op
          const x = new Float64Array(this.bandBox.length * 2); x.set(this.bandBox); this.bandBox = x
        }
        // Only surveyed `far.ground`-owned full tiles (where the march hands off ground/buildings via farCover) use
        // zero-discard fsOpaque; landmark-only or non-grounded tiles keep `fs` (`ours()`) over marched sea/hills (#1181).
        const canOp = opaqueReach < Infinity && bk < C && t.full && t.owned !== false && !(h.born && h.born > 0 && nowSec > 0 && nowSec - h.born < 0.36) ? 1 : 0
        if (this.bands[bandN] !== h || this.bandTile[bandN] !== ti || this.bandOpaque[bandN] !== canOp) {
          same = false; this.bands[bandN] = h; this.bandTile[bandN] = ti; this.bandOpaque[bandN] = canOp
        }
        // (A tile's box grows as its bands come: the neon test reads it.)
        const bb = this.bandBox, o = bandN * 6
        if (bb[o] !== t.lo[0] || bb[o + 1] !== t.lo[1] || bb[o + 2] !== t.lo[2] || bb[o + 3] !== t.hi[0] || bb[o + 4] !== t.hi[1] || bb[o + 5] !== t.hi[2]) {
          same = false
          bb[o] = t.lo[0]; bb[o + 1] = t.lo[1]; bb[o + 2] = t.lo[2]; bb[o + 3] = t.hi[0]; bb[o + 4] = t.hi[1]; bb[o + 5] = t.hi[2]
        }
        bandN++
      }
    }
    if (bandN !== this.bandN) { same = false; for (let i = bandN; i < this.bandN; i++) this.bands[i] = null }
    this.bandN = bandN
    this.drawn = drawn
    const key = this.key
    const minFace = v.minFaceMetres ?? 0
    if (key[20] !== minFace) { same = false; key[20] = minFace }
    if (key[21] !== (v.changedTurn ?? 0)) { same = false; key[21] = v.changedTurn ?? 0 }
    if (key[0] !== ex || key[1] !== ey || key[2] !== ez || key[3] !== cutReach || key[4] !== v.inv10Focal || key[5] !== (exact ? 1 : 0) || key[6] !== furthCells || key[19] !== opaqueReach) {
      same = false
      key[0] = ex; key[1] = ey; key[2] = ez; key[3] = cutReach; key[4] = v.inv10Focal; key[5] = exact ? 1 : 0; key[6] = furthCells; key[19] = opaqueReach
    }
    for (let i = 0; i < 12; i++) if (key[7 + i] !== planes[i]) { same = false; key[7 + i] = planes[i] }
    const neonLen = v.neonCount * 6
    if (this.keyNeon.length !== neonLen) { same = false; this.keyNeon = new Float64Array(neonLen) }
    for (let i = 0; i < neonLen; i++) if (this.keyNeon[i] !== v.neonBoxes[i]) { same = false; this.keyNeon[i] = v.neonBoxes[i] }
    const editLen = (v.editCount ?? 0) * 6
    if (this.keyEdits.length !== editLen) { same = false; this.keyEdits = new Float64Array(editLen) }
    if (editLen > 0 && v.editBoxes) {
      for (let i = 0; i < editLen; i++) if (this.keyEdits[i] !== v.editBoxes[i]) { same = false; this.keyEdits[i] = v.editBoxes[i] }
    }
    if (!same) this.choose(v, tiles, hasCut)
  }
  /** The lists as they stand, for the GPU to test face by face (far-cull.ts). */
  lists(): { name: ListName; list: AskedList }[] {
    return [
      { name: 'opaque', list: { n: this.on, bufs: this.oBufs, slot: this.oSlot, start: this.oStart, count: this.oCount } },
      { name: 'draw', list: { n: this.n, bufs: this.bufs, slot: this.slot, start: this.start, count: this.count } },
      { name: 'neon', list: { n: this.nn, bufs: this.nBufs, slot: this.nSlot, start: this.nStart, count: this.nCount } },
    ]
  }
  /** Number of boundary/discard draws queued for `issueBoundary`. */
  get boundaryDraws(): number { return this.n }
  /** Issues already-prepared boundary/discard draws on `out`. */
  issueBoundary(out: FarDrawPass, blockBind: GPUBindGroup, blockStride: number): void {
    const offset = this.offset
    let lastBuf: GPUBuffer | null = null, lastSlot = -1
    for (let i = 0; i < this.n; i++) {
      const buf = this.bufs[i]!, slot = this.slot[i]
      if (buf !== lastBuf) { out.setVertexBuffer(0, buf); lastBuf = buf; lastSlot = -1 }
      if (slot !== lastSlot) { offset[0] = slot * blockStride; out.setBindGroup(1, blockBind, offset, 0, 1); lastSlot = slot }
      out.draw(4, this.count[i], 0, this.start[i])
    }
  }
  /** Chooses the frame's draws (again only when what they were chosen from changed) and issues boundary/discard draws on `out`. */
  issue(out: FarDrawPass, blockBind: GPUBindGroup, blockStride: number, tiles: readonly FarDrawTile[], v: FarDrawView): void {
    this.prepare(tiles, v)
    this.issueBoundary(out, blockBind, blockStride)
  }
  /** Number of no-discard Early-Z/HSR draws queued for `issueOpaque` (#957, #1181). */
  get opaqueDraws() { return this.on }
  issueOpaque(out: FarDrawPass, blockBind: GPUBindGroup, blockStride: number): void {
    const offset = this.offset
    let lastBuf: GPUBuffer | null = null, lastSlot = -1
    for (let i = 0; i < this.on; i++) {
      const buf = this.oBufs[i]!, slot = this.oSlot[i]
      if (buf !== lastBuf) { out.setVertexBuffer(0, buf); lastBuf = buf; lastSlot = -1 }
      if (slot !== lastSlot) { offset[0] = slot * blockStride; out.setBindGroup(1, blockBind, offset, 0, 1); lastSlot = slot }
      out.draw(4, this.oCount[i], 0, this.oStart[i])
    }
  }
  /** Whether the list holds draws for the neon pipeline; `issueNeon` issues them (after the pass has switched to it). */
  get neonDraws() { return this.nn }
  issueNeon(out: FarDrawPass, blockBind: GPUBindGroup, blockStride: number): void {
    const offset = this.offset
    let lastBuf: GPUBuffer | null = null, lastSlot = -1
    for (let i = 0; i < this.nn; i++) {
      const buf = this.nBufs[i]!, slot = this.nSlot[i]
      if (buf !== lastBuf) { out.setVertexBuffer(0, buf); lastBuf = buf }
      if (slot !== lastSlot) { offset[0] = slot * blockStride; out.setBindGroup(1, blockBind, offset, 0, 1); lastSlot = slot }
      out.draw(4, this.nCount[i], 0, this.nStart[i])
    }
  }

  /** The tests, as `pass` ran them before #974, on the flat sections, into the list. */
  private choose(v: FarDrawView, tiles: readonly FarDrawTile[], hasCut: boolean) {
    this.rebuilds++
    this.made = true
    const { ex, ey, ez, planes, cutReach, inv10Focal, neonBoxes, neonCount } = v, lods = this.lods, L = lods.length
    const opaqueReach = v.opaqueReach ?? Infinity
    const cutReach2 = cutReach * cutReach
    const landmarkReach = v.landmarkReach ?? 0
    const landmarkReach2 = landmarkReach * landmarkReach
    const editBoxes = v.editBoxes, editCount = v.editCount ?? 0
    const hits = FarDraws.hits
    this.n = 0; this.on = 0; this.nn = 0
    // A cut can show only one end of a landmark. When mixing sources, visit the
    // standalone bands (appended after the city) first. Only a model that issued
    // faces replaces its matching sections across all cuts.
    this.drawnOwn.clear()
    let bi = this.bandN
    if (hasCut) while (bi > 0 && tiles[this.bandTile[bi - 1]].own) bi--
    let faces = 0, sections = 0, tests = 0, lastTile = -1, tileNeon = false
    for (let i = 0; i < this.bandN; i++, bi++) {
      if (bi === this.bandN) bi = 0
      const h = this.bands[bi]!, ti = this.bandTile[bi], bandOp = this.bandOpaque[bi] === 1
      if (ti !== lastTile) {
        lastTile = ti
        tileNeon = neonCount > 0 && hits(this.bandBox, bi * 6, neonBoxes, neonCount)
      }
      const f = h.flat ??= flattenBand(h.sections, L, h.first)
      const box = f.box, axes = f.axes, buf = h.buffer
      const own = tiles[ti].own === true && v.changed.size > 0
      const before = faces
      for (let si = 0; si < f.secs; si++) {
        if (this.drawnOwn.size && f.hero[si]) {
          const owner = h.sections[si].cutOwner
          if (owner && this.drawnOwn.has(owner)) continue
        }
        tests++
        const o = si * 6
        const lo0 = box[o], lo1 = box[o + 1], lo2 = box[o + 2], hi0 = box[o + 3], hi1 = box[o + 4], hi2 = box[o + 5]
        const sfx = Math.max(Math.abs(lo0 - ex), Math.abs(hi0 - ex))
        const sfy = Math.max(Math.abs(lo1 - ey), Math.abs(hi1 - ey))
        const sfz = Math.max(Math.abs(lo2 - ez), Math.abs(hi2 - ez))
        const furthest2 = sfx * sfx + sfy * sfy + sfz * sfz
        if (furthest2 < cutReach2) continue
        if (own && furthest2 < landmarkReach2 && touchesChanged(v.changed, v.tileSize ?? 0, lo0, lo2, hi0, hi2)) continue
        // In view (`inView`).
        const l0 = lo0 - ex, l1 = lo1 - ey, l2 = lo2 - ez, h0 = hi0 - ex, h1 = hi1 - ey, h2 = hi2 - ez
        let seen = true
        for (let q = 0; q < 12; q += 3) {
          const nx = planes[q], ny = planes[q + 1], nz = planes[q + 2]
          if (nx * (nx > 0 ? h0 : l0) + ny * (ny > 0 ? h1 : l1) + nz * (nz > 0 ? h2 : l2) < 0) { seen = false; break }
        }
        if (!seen) continue
        // How far (`boxAway`), and so the detail level.
        const dx = ex < lo0 ? lo0 - ex : ex > hi0 ? ex - hi0 : 0
        const dy = ey < lo1 ? lo1 - ey : ey > hi1 ? ey - hi1 : 0
        const dz = ez < lo2 ? lo2 - ez : ez > hi2 ? ez - hi2 : 0
        const dMin = Math.sqrt(dx * dx + dy * dy + dz * dz)
        const least = Math.max(dMin * inv10Focal, v.minFaceMetres ?? 0)
        let k = -1
        if (!f.hero[si]) for (let li = 0; li < L; li++) if (lods[li] <= least) { k = li; break }
        const secNeon = tileNeon && hits(box, o, neonBoxes, neonCount)
        const secOpaque = bandOp && dMin >= opaqueReach && !(editCount > 0 && editBoxes && hits(box, o, editBoxes, editCount))
        const targetList = secOpaque ? 'opaque' : 'draw'
        const slot = f.slot[si]
        let bound = false
        for (let r = f.runFrom[si], end = f.runFrom[si + 1]; r < end; r++) {
          // Facing the eye (`facing`).
          const way = f.way[r]
          let faced: boolean
          if (way === 1) faced = ey > lo1
          else {
            const a = way < 4 ? o : o + 3
            const sign = way & 1 ? 1 : -1
            const sx = sign * axes[a], sy = sign * axes[a + 1], sz = sign * axes[a + 2]
            faced = sx * (ex - (sx > 0 ? lo0 : hi0)) + sy * (ey - (sy > 0 ? lo1 : hi1)) + sz * (ez - (sz > 0 ? lo2 : hi2)) > 0
          }
          if (!faced) continue
          const count = f.counts[r * (L + 1) + (k < 0 ? 0 : 1 + k)]
          if (!count) continue
          this.add(targetList, buf, slot, f.start[r], count)
          if (secNeon) this.add('neon', buf, slot, f.start[r], count)
          bound = true
          faces += count
        }
        if (bound) sections++
      }
      if (hasCut && tiles[ti].own && faces > before) this.drawnOwn.add(tiles[ti].key)
    }
    // Let go of the buffers of draws no longer listed (a band let go is destroyed: the list must not hold it).
    for (let i = this.n; i < this.bufs.length && this.bufs[i]; i++) this.bufs[i] = null
    for (let i = this.on; i < this.oBufs.length && this.oBufs[i]; i++) this.oBufs[i] = null
    for (let i = this.nn; i < this.nBufs.length && this.nBufs[i]; i++) this.nBufs[i] = null
    this.faces = faces; this.sections = sections; this.sectionTests += tests
  }
  /** Clears all cached draw-list buffer references after `releaseHeld()` destroys band GPU buffers (#1367). */
  reset(): void {
    this.n = 0; this.on = 0; this.nn = 0; this.bandN = 0
    this.faces = 0; this.sections = 0; this.drawn = 0; this.made = false
    this.bufs.fill(null); this.oBufs.fill(null); this.nBufs.fill(null); this.bands.fill(null)
  }
}

export interface Far {
  readonly listing: Listing | null
  /** Draws the far model into `to`, after the march (whose depth it reads) and before what is drawn among the cells. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, velocity?: GPUTextureView | null, ndcJitter?: readonly [number, number]): void
  /** Each pixel's building number and way as the far model draws it over `to`'s depth, into `ids` (cleared): for measuring. */
  drawIds(encoder: GPUCommandEncoder, ids: GPUTextureView, depth: GPUTextureView, size: readonly [number, number], view: View): void
  /** Each pixel's window (fsKeys) into `keys` (rgba32uint) and where it is from the eye into `at` (rgba32float), both cleared: for placing the eggs' lockers. Resolves once it is in `encoder`. */
  drawKeys(encoder: GPUCommandEncoder, keys: GPUTextureView, at: GPUTextureView, depth: GPUTextureView, size: readonly [number, number], view: View): Promise<void>
  /** The eggs' lockers (lockers.ts `table`): every window that holds one, laid in the table the faces look windows up in. */
  lockers(words: Uint32Array<ArrayBuffer>): void
  /** The lockers' header after its mask (lockers.ts `header`): the one under the pointer, how far they are shown, the flash. */
  lockerHeader(words: Uint32Array<ArrayBuffer>): void
  /** Metres from the eye where faces begin. */
  reach: number
  /**
   * Whether the landing's cut alone is the far model at its eye, whatever the lens (#708: zahynailo.dev's landing holds
   * only the cut, and an upright phone's lens is taller than the one it was cut for). Off, a view the cut was not made
   * for asks for the bands. Away from the cut's eye the bands are asked for either way.
   */
  cutAlone: boolean
  /** Metres from the eye where faces begin in the listing's wedge. */
  near: number
  /** Pixels across a face must be to be drawn. */
  detail: number
  fineDetail?: boolean
  /** Whether faces are tested one by one on the GPU before they are drawn, where the page can (far-cull.ts). Turned off, the same frame is drawn whole, for comparing. */
  culls: boolean
  /** What the last frame drew, and what is held. */
  readonly stats: { faces: number; sections: number; tiles: number; held: number; heldBytes: number; fetched: number; fetchedBytes: number; coming: number; covered: number; /** Tiles in view, wholly past the reach, that the march still draws as coarse cells though faces of theirs are here. */ cells: number; failed: number; error: string; /** 'on' while the faces drawn are tested one by one on the GPU (far-cull.ts), or why the last frame's were not. */ cull: string }
  /** Whether every band the view needs is here. */
  readonly whole: boolean
  /** Whether the first picture's share is here: at the landing, its cut of every tile in the view (each held, or asked and failed). */
  readonly ready: boolean
  /** The place was shown: from now each tile in the view has every band it needs where the landing's cut is not its whole picture. */
  shown(): void
  /** The first view was left (main.ts, #523): from now the rest is fetched (finer bands, the tiles out of the view). */
  left(): void
  /** The objects held now, by their addresses (the listing's paths from where it is): for counting what a view costs to send. */
  held(): string[]
  /** Destroys all resident far-band GPU face buffers and depth/mask textures when leaving SF for Studio (#1367). */
  releaseHeld(): void
  /** Destroys screen-sized far depth and portal mask textures (recreated on next draw) for orientation re-fit or background trim (#1733). */
  releaseScreenTargets(): void
  setStreamHint?(hint: StreamHint | null): void
  /** Pauses band-1/2 fetches and GPU uploads during sharp turn bursts so 100% of upload bandwidth goes to the newly swung forward frustum (#1617). */
  setTurnBurst?(active: boolean): void
  /** Releases all GPU buffers, textures, and held tile geometry owned by the far model (#1495). */
  destroy?(): void
  /**
   * The world changed in this box (finest cells, high corner exclusive): the far model leaves the box (a little wider)
   * to the cells, which hold the change, however far off; the rest of its tiles it draws as before. What is too small to
   * see from there (a knocked sign) stays the far model's. Boxes near one another are one, and past EDITS of them the two
   * that waste the least ground are; where that is more than a tile, the box's tiles are the cells' whole, as before #450's X tower
   * (a cell broken on the EXPLORE roof had taken the tower beside it out of the first view). `forget` (a reset) takes them back.
   */
  edited(box: readonly [number, number, number, number, number, number]): void
  applyEdit?(change: FarEdit): void
  forget(): void
  /** Snapshots active far-mesh exclusions (merged edit boxes + overflow fallback tiles) across `device.lost` recovery (#1495). */
  snapshotExclusions?(): { readonly edits: readonly (readonly number[])[]; readonly changed: readonly string[] }
  /** Restores previously snapshotted exclusions onto a replacement Far instance (#1495). */
  restoreExclusions?(snap: { readonly edits: readonly (readonly number[])[]; readonly changed: readonly string[] }): void
  /** A box (finest cells, low and high corners) that stays the cells' out to the reach in the wedge, or null: a lettering board's (boards.ts). */
  keep(box: readonly number[] | null): void
  /**
   * How far from the eye faces take over from cells for what stands at a point (finest cells, x and z), as the last
   * draw had it: the reach, or in the wedge through a narrow lens the nearer one. Cells; Infinity where nothing is drawn as faces.
   */
  handover(x: number, z: number): number
  /** Whether every 500 m far tile overlapping `[x0..x1, z0..z1]` is surveyed `far.ground` owned by the far model, with no overflow edits and no failed fetch (so a 404 immediately falls back to coarse cells via `onFallback`). */
  covers(x0: number, z0: number, x1: number, z1: number): boolean
  /** Called with `[x0, z0, x1, z1]` (finest cells) when a surveyed `far.ground` tile fails to fetch or overflows edits so the world streams fallback coarse cells immediately. */
  onFallback: ((x0: number, z0: number, x1: number, z1: number) => void) | null
  /** The far model's own depth as the last draw left it (one over the distance along the look; 0 where nothing), for the fog (fog.ts). */
  readonly depth: GPUTextureView | null
  /** Dedicated `r8unorm` window portal alpha mask written when `march.screen.portal` is active (works even on `rg11b10ufloat` HDR targets). */
  readonly portalMask: GPUTextureView | null
  /** Starts async background compilation of deferred `fsPortal` pipeline (idempotent). */
  warmSecondary?(): void
  /** Exercises far-model `-vel` (`fsSeedVel`, `fsOpaqueVel`, `fsBoundaryDepthVel`, `fsVel`, `fsHorizonVel`) and colour pipelines on hidden targets (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly velocityView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly width: number
      readonly height: number
      readonly deferDestroy: (resource: { destroy(): void }) => void
    },
  ): boolean
}

/** The far model whose listing is at `base`far.json (a folder beside the page) or in the release manifest `base` names, or one that draws nothing. */
export async function far(
  device: GPUDevice,
  format: GPUTextureFormat,
  march: Marcher | (() => Marcher),
  base: string | null,
  preloaded?: unknown,
  opts?: { readonly bayHorizon?: boolean },
): Promise<Far> {
  const getMarch = typeof march === 'function' ? march : () => march
  const stats = { faces: 0, sections: 0, tiles: 0, held: 0, heldBytes: 0, fetched: 0, fetchedBytes: 0, coming: 0, covered: 0, cells: 0, failed: 0, error: '', cull: 'off' }
  const none: Far = { listing: null, draw() {}, drawIds() {}, drawKeys: async () => {}, lockers() {}, lockerHeader() {}, reach: 0, cutAlone: false, near: 0, detail: 1, culls: false, stats, whole: true, ready: true, shown() {}, left() {}, depth: null, portalMask: null, held: () => [], releaseHeld() {}, releaseScreenTargets() {}, destroy() {}, edited() {}, forget() {}, keep() {}, handover: () => Infinity, covers: () => false, onFallback: null, warmSecondary() {} }
  const reachAsked = bounded(query.get('farreach'), 500, 0, 20_000)
  if (!base || reachAsked <= 0) return none
  // A folder with far.json in it, or a release's manifest (engine/sf/release.md), whose `far` is the same listing.
  const file = base.endsWith('.json') ? base : `${base}far.json`
  base = file.slice(0, file.lastIndexOf('/') + 1)
  const listing = (preloaded && typeof preloaded === 'object' ? (preloaded as Listing & { far?: Listing }) : null)
    ?? await fetchStored(file).then((r) => (r.ok ? (r.json() as Promise<Listing & { far?: Listing }>) : null)).then((l) => l?.far ?? l).catch(() => null)
  if (!listing || !Object.keys(listing.tiles).length) return none
  const useBayHorizon = (opts?.bayHorizon ?? false) && BAY_ON
  // The landing's cut: the release's, or one asked for by address (its own landing.json, its paths from there).
  const landingAt = samePath(query.get('farlanding'))
  const landing: (Landing & { base: string }) | null = landingAt
    ? await fetch(landingAt).then((r) => (r.ok ? (r.json() as Promise<Landing>) : null)).then((l) => (l ? { ...l, base: new URL('.', new URL(landingAt, location.href)).href } : null)).catch(() => null)
    : listing.landing ? { ...listing.landing, base } : null

  const vertexBuffers: GPUVertexBufferLayout[] = [{ arrayStride: 20, stepMode: 'instance', attributes: [0, 1, 2, 3, 4].map((n) => ({ shaderLocation: n, offset: n * 4, format: 'uint32' as const })) }]
  const F = GPUShaderStage.FRAGMENT, VF = GPUShaderStage.VERTEX | F
  const VEL_FORMAT: GPUTextureFormat = 'rg16float'
  const viewLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: VF, buffer: {} }, { binding: 1, visibility: VF, buffer: {} }, { binding: 2, visibility: F, buffer: {} }, { binding: 3, visibility: F, texture: { sampleType: 'depth' } }, { binding: 4, visibility: F, texture: {} }, { binding: 5, visibility: F, buffer: { type: 'read-only-storage' } }, { binding: 6, visibility: F, buffer: {} }, { binding: 7, visibility: F, texture: { viewDimension: '3d' } }, { binding: 8, visibility: F, sampler: {} }, { binding: 9, visibility: F, texture: {} }, { binding: 10, visibility: F, sampler: {} }] })
  const blockLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: VF, buffer: { hasDynamicOffset: true, minBindingSize: 64 } }] })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout, blockLayout] })
  const mergeBindLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: F, texture: { sampleType: 'depth' } }] })
  const mergeLayout = device.createPipelineLayout({ bindGroupLayouts: [mergeBindLayout] })
  const seedLayout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout] })
  const pipelineDesc = (mod: GPUShaderModule, entry: string, ...targets: GPUTextureFormat[]): GPURenderPipelineDescriptor => ({
    label: `far ${entry}`, layout, vertex: { module: mod, entryPoint: 'vs', buffers: vertexBuffers },
    fragment: { module: mod, entryPoint: entry, targets: targets.map((format) => ({ format })) },
    primitive: { topology: 'triangle-strip', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  })
  const equalPipelineDesc = (mod: GPUShaderModule, entry: string, ...targets: GPUTextureFormat[]): GPURenderPipelineDescriptor => ({
    label: `far ${entry}`, layout, vertex: { module: mod, entryPoint: 'vs', buffers: vertexBuffers },
    fragment: { module: mod, entryPoint: entry, targets: targets.map((format) => ({ format })) },
    primitive: { topology: 'triangle-strip', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'equal' },
  })
  const boundaryDepthDesc = (mod: GPUShaderModule, entry: string, ...targets: GPUTextureFormat[]): GPURenderPipelineDescriptor => ({
    label: `far ${entry}`, layout, vertex: { module: mod, entryPoint: 'vs', buffers: vertexBuffers },
    fragment: { module: mod, entryPoint: entry, targets: targets.map((format) => ({ format, writeMask: 0 })) },
    primitive: { topology: 'triangle-strip', cullMode: 'none' },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  })
  const seedPipelineDesc = (mod: GPUShaderModule, entry: string, ...targets: GPUTextureFormat[]): GPURenderPipelineDescriptor => ({
    label: `far ${entry}`, layout: seedLayout,
    vertex: { module: mod, entryPoint: 'vsSeed' },
    fragment: { module: mod, entryPoint: entry, targets: targets.map((format) => ({ format, writeMask: 0 })) },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
  })
  const horizonPipeline = (mod: GPUShaderModule, entryPoint: string, ...targets: GPUTextureFormat[]) => createRenderPipelineAsync(device, {
    label: `far ${entryPoint}`,
    layout: seedLayout,
    vertex: { module: mod, entryPoint: 'vsHorizon', buffers: [{ arrayStride: 24, attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' },
    ] }] },
    fragment: { module: mod, entryPoint, targets: targets.map((format) => ({ format })) },
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
  }, { warmPhase: 'boot' })
  // Compile critical Frame-1 far pipelines (no-discard 'equal' colour pass, depth-only boundary prepass, opaque fast path,
  // and depth seed — both plain and velocity MRT) in parallel; defer portal, neon, and diagnostic pipelines (#1181).
  const [{
    module,
    picture, pictureOpaque, boundaryDepth, seedPipe, horizonPipe,
    pictureVel, pictureOpaqueVel, boundaryDepthVel, seedVelPipe, horizonVelPipe,
  }, merging] = await Promise.all([
    withShader(device, 'far', FAR_WGSL, async (mod) => {
      const [
        picture, pictureOpaque, boundaryDepth, seedPipe, horizonPipe,
        pictureVel, pictureOpaqueVel, boundaryDepthVel, seedVelPipe, horizonVelPipe,
      ] = await Promise.all([
        createRenderPipelineAsync(device, equalPipelineDesc(mod, 'fs', format), { warmPhase: 'boot' }),
        createRenderPipelineAsync(device, pipelineDesc(mod, 'fsOpaque', format), { warmPhase: 'boot' }),
        createRenderPipelineAsync(device, boundaryDepthDesc(mod, 'fsBoundaryDepth', format), { warmPhase: 'boot' }),
        createRenderPipelineAsync(device, seedPipelineDesc(mod, 'fsSeed', format), { warmPhase: 'boot' }),
        useBayHorizon ? horizonPipeline(mod, 'fsHorizon', format) : null,
        createRenderPipelineAsync(device, equalPipelineDesc(mod, 'fsVel', format, VEL_FORMAT), { warmPhase: 'boot' }),
        createRenderPipelineAsync(device, pipelineDesc(mod, 'fsOpaqueVel', format, VEL_FORMAT), { warmPhase: 'boot' }),
        createRenderPipelineAsync(device, boundaryDepthDesc(mod, 'fsBoundaryDepthVel', format, VEL_FORMAT), { warmPhase: 'boot' }),
        createRenderPipelineAsync(device, seedPipelineDesc(mod, 'fsSeedVel', format, VEL_FORMAT), { warmPhase: 'boot' }),
        useBayHorizon ? horizonPipeline(mod, 'fsHorizonVel', format, VEL_FORMAT) : null,
      ])
      return {
        module: mod,
        picture, pictureOpaque, boundaryDepth, seedPipe, horizonPipe,
        pictureVel, pictureOpaqueVel, boundaryDepthVel, seedVelPipe, horizonVelPipe,
      }
    }),
    withShader(device, 'far depth', MERGE, (mergeModule) => createRenderPipelineAsync(device, {
      label: 'far depth', layout: mergeLayout, vertex: { module: mergeModule, entryPoint: 'vs' }, fragment: { module: mergeModule, entryPoint: 'fs', targets: [] },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'boot' })),
  ])
  const vertexNeon: GPUVertexState = { module, entryPoint: 'vsNeon', buffers: vertexBuffers }
  const pipelineFor = (entry: string, ...targets: GPUTextureFormat[]) => createRenderPipelineAsync(device, pipelineDesc(module, entry, ...targets), { warmPhase: 'boot' })
  let picturePortal: GPURenderPipeline | null = null, picturePortalOpaque: GPURenderPipeline | null = null, boundaryDepthPortal: GPURenderPipeline | null = null, seedPortalPipe: GPURenderPipeline | null = null
  let picturePortalVel: GPURenderPipeline | null = null, picturePortalOpaqueVel: GPURenderPipeline | null = null, boundaryDepthPortalVel: GPURenderPipeline | null = null, seedPortalVelPipe: GPURenderPipeline | null = null
  let horizonPortalPipe: GPURenderPipeline | null = null, horizonPortalVelPipe: GPURenderPipeline | null = null
  let picturePortalMaking = false
  const warmPortal = () => {
    if (picturePortal || picturePortalMaking) return
    picturePortalMaking = true
    void Promise.all([
      createRenderPipelineAsync(device, equalPipelineDesc(module, 'fsPortal', format, 'r8unorm'), { warmPhase: 'lazy' }),
      createRenderPipelineAsync(device, pipelineDesc(module, 'fsOpaquePortal', format, 'r8unorm'), { warmPhase: 'lazy' }),
      createRenderPipelineAsync(device, boundaryDepthDesc(module, 'fsBoundaryDepthPortal', format, 'r8unorm'), { warmPhase: 'lazy' }),
      createRenderPipelineAsync(device, seedPipelineDesc(module, 'fsSeedPortal', format, 'r8unorm'), { warmPhase: 'lazy' }),
      createRenderPipelineAsync(device, equalPipelineDesc(module, 'fsPortalVel', format, 'r8unorm', VEL_FORMAT), { warmPhase: 'lazy' }),
      createRenderPipelineAsync(device, pipelineDesc(module, 'fsOpaquePortalVel', format, 'r8unorm', VEL_FORMAT), { warmPhase: 'lazy' }),
      createRenderPipelineAsync(device, boundaryDepthDesc(module, 'fsBoundaryDepthPortalVel', format, 'r8unorm', VEL_FORMAT), { warmPhase: 'lazy' }),
      createRenderPipelineAsync(device, seedPipelineDesc(module, 'fsSeedPortalVel', format, 'r8unorm', VEL_FORMAT), { warmPhase: 'lazy' }),
      useBayHorizon ? horizonPipeline(module, 'fsHorizonPortal', format, 'r8unorm') : null,
      useBayHorizon ? horizonPipeline(module, 'fsHorizonPortalVel', format, 'r8unorm', VEL_FORMAT) : null,
    ]).then(
      ([p, po, bd, sp, pv, pov, bdv, spv, hp, hpv]) => {
        picturePortal = p; picturePortalOpaque = po; boundaryDepthPortal = bd; seedPortalPipe = sp
        picturePortalVel = pv; picturePortalOpaqueVel = pov; boundaryDepthPortalVel = bdv; seedPortalVelPipe = spv
        horizonPortalPipe = hp; horizonPortalVelPipe = hpv
      },
      (e) => { picturePortalMaking = false; console.error('far fsPortal pipeline failed', e) },
    )
  }
  let numbers: GPURenderPipeline | null = null
  const neonBlend: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } }
  const neonPipelineMake = (portal: boolean, hasVel: boolean) => {
    const entryPoint = portal ? (hasVel ? 'fsNeonPortalVel' : 'fsNeonPortal') : (hasVel ? 'fsNeonVel' : 'fsNeon')
    const targets: GPUColorTargetState[] = portal
      ? (hasVel ? [{ format, blend: neonBlend }, { format: 'r8unorm', writeMask: 0 }, { format: VEL_FORMAT, writeMask: 0 }] : [{ format, blend: neonBlend }, { format: 'r8unorm', writeMask: 0 }])
      : (hasVel ? [{ format, blend: neonBlend }, { format: VEL_FORMAT, writeMask: 0 }] : [{ format, blend: neonBlend }])
    return createRenderPipelineAsync(device, {
      label: `far ${entryPoint}`, layout, vertex: vertexNeon,
      fragment: { module, entryPoint, targets },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: false, depthCompare: 'equal' },
    }, { warmPhase: 'boot' })
  }
  // Compile additive neon-wash pipelines lazily on the first night frame with an active neon blade sign so boot and daytime pay zero compile cost (#429).
  const neonPipes: (GPURenderPipeline | null)[] = [null, null, null, null]
  const neonMaking = [false, false, false, false]
  const neonPipelineFor = (portal: boolean, hasVel: boolean): GPURenderPipeline | null => {
    const idx = (portal ? 2 : 0) | (hasVel ? 1 : 0)
    if (!neonPipes[idx] && !neonMaking[idx]) {
      neonMaking[idx] = true
      void neonPipelineMake(portal, hasVel).then((p) => { neonPipes[idx] = p }, (e) => { neonMaking[idx] = false; console.error(`far neon pipeline ${idx} failed`, e) })
    }
    return neonPipes[idx]
  }
  // (The windows' keys are for placing the eggs' lockers, by the tools: made the first time they are asked for.)
  let keyed: Promise<GPURenderPipeline> | null = null
  const mergeBinds = new WeakMap<GPUTextureView, GPUBindGroup>()
  const horizonMesh = useBayHorizon ? (() => {
    const { verts, indices, indexCount } = bayHorizonMesh(grounded(listing))
    const upload = (data: Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer>, usage: GPUBufferUsageFlags) => {
      const buffer = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true })
      new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(data.buffer))
      buffer.unmap()
      return buffer
    }
    return { vertex: upload(verts, GPUBufferUsage.VERTEX), index: upload(indices, GPUBufferUsage.INDEX), indexCount }
  })() : null
  let drewHorizon = false
  const uniforms = device.createBuffer({ size: 176 + EDITS * 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const windows = device.createBuffer({ size: 16 * 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const fallbackMotion = device.createBuffer({ label: 'far motion fallback', size: SHADE_EXTRA_BYTES, usage: GPUBufferUsage.UNIFORM })
  const aerialSampler = device.createSampler({ label: 'far aerial', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' })
  let boundAerial: GPUTextureView | null = null
  let boundLook: GPUTextureView | null = null
  // The lockers' table (lockers.ts): empty (mask 0) until the eggs lay theirs in it.
  const lockerTable = device.createBuffer({ label: 'lockers', size: (SLOTS + 1) * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  let styled = false
  let sunBaked: [number, number, number] | null = null

  // ── Shared dynamic-offset uniform buffer for all section blocks (#83, #2646) ──
  // Replaces thousands of per-section 64 B GPUBuffers and GPUBindGroups with one aligned slab and a slot free-list.
  // Bytes 0..63 hold uniform `B`; bytes 64..95 in the existing 256 B alignment padding hold conservative anchor-relative
  // section AABB `[lo - anchor - 1, hi - anchor + 1]` read by `far-cull.ts` for coarse section-level Hi-Z rejection.
  const blockStride = Math.max(128, device.limits.minUniformBufferOffsetAlignment)
  let blockCap = 512, blockUsed = 0
  const blockFree: number[] = []
  let blockMirror = new Uint8Array(blockCap * blockStride)
  let blockBuf = device.createBuffer({ label: 'far sections', size: blockCap * blockStride, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  let blockBind = device.createBindGroup({ layout: blockLayout, entries: [{ binding: 0, resource: { buffer: blockBuf, size: 64 } }] })
  const secBytes = new Uint8Array(96)
  const secF32 = new Float32Array(secBytes.buffer)
  const secU32 = new Uint32Array(secBytes.buffer)
  const allocBlock = (data: Uint8Array<ArrayBuffer>): number => {
    const slot = blockFree.length ? blockFree.pop()! : blockUsed++
    if (slot >= blockCap) {
      while (slot >= blockCap) blockCap *= 2
      const next = new Uint8Array(blockCap * blockStride)
      next.set(blockMirror)
      blockMirror = next
      blockBuf.destroy()
      blockBuf = device.createBuffer({ label: 'far sections', size: blockCap * blockStride, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(blockBuf, 0, blockMirror, 0, blockUsed * blockStride)
      blockBind = device.createBindGroup({ layout: blockLayout, entries: [{ binding: 0, resource: { buffer: blockBuf, size: 64 } }] })
    }
    blockMirror.set(data, slot * blockStride)
    device.queue.writeBuffer(blockBuf, slot * blockStride, data)
    return slot
  }

  // ── Tiles ──
  const size = listing.size, bands = listing.bands, lods = listing.lods
  interface Held extends FarDrawHeld { band: number; bytes: number; sections: { s: Section; slot: number; mid: number[]; cutOwner?: string }[]; landmarks: string[]; used: number; seenAt: number; letGo?: () => void }
  // The faces tested one by one on the GPU, each against what the march met, before any is drawn (far-cull.ts, #2590).
  // `?farcull=0` draws every asked section whole, for comparing; phones and the picture tools always do.
  const pages = DEVICE === 'desktop' && query.get('farcull') !== '0' ? new FacePages(device) : null
  let cull: FarCull | null = null, gone = false
  let shownPipes: Record<'opaque' | 'boundary' | 'picture' | 'neon', GPURenderPipeline>[] | null = null
  const warmCull = async () => {
    if (!pages) return
    const made = await createFarCull(device, pages, uniforms)
    if (gone) { made.destroy(); return }
    const shownLayout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout, made.layout] })
    const pipes = await withShader(device, 'far shown', shownWgsl(FAR_WGSL), (mod) => Promise.all([false, true].map(async (hasVel) => {
      const vel = hasVel ? 'Vel' : '', formats = hasVel ? [format, VEL_FORMAT] : [format]
      const of = (desc: GPURenderPipelineDescriptor, entryPoint = 'vsShown') => createRenderPipelineAsync(device, { ...desc, label: `${desc.label} shown`, layout: shownLayout, vertex: { module: mod, entryPoint } }, { warmPhase: 'first5m' })
      const neon = equalPipelineDesc(mod, `fsNeon${vel}`, ...formats)
      const [opaque, boundary, picture, washed] = await Promise.all([
        of(pipelineDesc(mod, `fsOpaque${vel}`, ...formats)), of(boundaryDepthDesc(mod, `fsBoundaryDepth${vel}`, ...formats)), of(equalPipelineDesc(mod, `fs${vel}`, ...formats)),
        of({ ...neon, fragment: { ...neon.fragment!, targets: hasVel ? [{ format, blend: neonBlend }, { format: VEL_FORMAT, writeMask: 0 }] : [{ format, blend: neonBlend }] } }, 'vsNeonShown'),
      ])
      return { opaque, boundary, picture, neon: washed }
    })))
    if (gone) { made.destroy(); return }
    shownPipes = pipes; cull = made
  }
  if (pages) void warmCull().catch((e) => { stats.error = `far cull: ${String((e as Error)?.message ?? e).slice(0, 180)}`; console.warn('far cull unavailable', e) })
  /** Lets a band's buffers go: destroys its face buffer and recycles its sections' uniform slots. */
  const drop = (h: Held) => { if (h.letGo) h.letGo(); else h.buffer.destroy(); for (const s of h.sections) blockFree.push(s.slot) }
  /** The tiles whose ground the far model draws: the march hands only these over (`grounded`). */
  const owned = grounded(listing)
  // A tile's slots: its bands, then (last) the landing's cut of it.
  interface Tile { key: string; x: number; z: number; lo: number[]; hi: number[]; bounded: boolean; listed: boolean[]; recs: (Rec | null)[]; held: (Held | null | 'coming')[]; retry: number[]; evictedUntil: number[]; horizonUntil: number; fails: number[]; full: boolean; owned: boolean; own?: boolean; lastD: number; lastSeen: number; anyHeld: boolean }
  const C = bands.length
  const tiles: Tile[] = Object.entries(listing.tiles).map(([key, listed]) => {
    const [x, z] = key.split('_').map(Number)
    const cut = landing?.tiles[key]
    const recs = [...listed, cut ? { ...cut, path: new URL(cut.path, new URL(landing!.base, location.href)).href } : null]
    return { key, x, z, lo: [x * size, -2000, z * size], hi: [(x + 1) * size, 6000, (z + 1) * size], bounded: false, listed: recs.map(Boolean), recs, held: recs.map(() => null), retry: recs.map(() => 0), evictedUntil: recs.map(() => 0), horizonUntil: 0, fails: recs.map(() => 0), full: false, owned: owned.has(key), lastD: 0, lastSeen: 0, anyHeld: false }
  })
  // A landmark whose faces ship with the page (far-own.ts): one more tile each, drawn over the cells, and the release's
  // own faces of it left out below (its landing cut is a picture made whole, and keeps them).
  const ours = ownFar(LOCAL?.bay?.far), ourIds = new Set(ours.map((r) => r.id))
  for (const r of ours) {
    const [x, z] = r.tile, recs = Array.from({ length: C + 1 }, (_, k): Rec | null => (k ? null : { path: new URL(bayFile(r.file), location.href).href, bytes: r.bytes, sha256: r.sha256 }))
    // (It is as long as its landmark, so it is looked for by what it fills from the start: by the tile its middle is in, a
    // bridge was not fetched by whoever saw only an end of it.)
    tiles.push({ key: ownKey(r.id), own: true, x, z, lo: [...r.lo], hi: [...r.hi], bounded: true, listed: recs.map(Boolean), recs, held: recs.map(() => null), retry: recs.map(() => 0), evictedUntil: recs.map(() => 0), horizonUntil: 0, fails: recs.map(() => 0), full: false, owned: false, lastD: 0, lastSeen: 0, anyHeld: false })
  }
  const keys = tiles.map((t) => [t.x, t.z])
  const corner: [number, number] = [Math.min(...keys.map((k) => k[0])), Math.min(...keys.map((k) => k[1]))]
  const anchor = [corner[0] * size, 0, corner[1] * size]
  const cover = new Uint32Array(128)
  /** Surveyed `owned` tiles whose far geometry failed to fetch (e.g. 404), so coarse cells must stand in until a retry succeeds. */
  const failedGround = new Set<string>()

  // Far tiles are fetched, their packs cached and their faces unpacked in a worker (#83, #974): no far response body
  // is received on the page's thread. The planner below still says what to ask for and when.
  const fetcher = farFetcher<Head>(() => HELD)

  // Release packs (#82): landing cut in one pack and band 0 in 2 km square packs (sf/build.ts), or an explicit
  // `?farpacks=<index.json>` override. Falls back cleanly to fetching individual .far objects if a pack is absent.
  const packs = PACKS_ENABLED && !query.has('far') ? LOCAL?.packs ?? null : null
  const packsAt = PACKS_ENABLED ? samePath(query.get('farpacks')) : null
  const packOf: Record<string, string> | null = packsAt
    ? await fetch(packsAt).then((r) => (r.ok ? (r.json() as Promise<Record<string, string>>) : null)).catch(() => null)
    : null
  const releaseBaseUrl = new URL(base, location.href)
  const packUrlOf = (t: Tile, band: number, rec: Rec): { packUrl: string; relPath: string } | null => {
    if (!PACKS_ENABLED || t.own) return null
    const relPath = band === C ? landing?.tiles[t.key]?.path : rec.path
    if (!relPath) return null
    let packUrl: string | null = null
    if (packOf?.[relPath] && packsAt) {
      packUrl = new URL(packOf[relPath], new URL(packsAt, location.href)).href
    } else if (packs) {
      if (band === C && !landingAt && packs.landing) {
        packUrl = new URL(packs.landing, releaseBaseUrl).href
      } else if (band === 0 || band === 1) {
        const kind = band === 0 ? 'far0' : 'far1'
        const side = packs[kind]
        if (side) {
          const name = streamPackName(kind, t.x, t.z, side)
          packUrl = new URL((packs.dir ?? 'packs/') + (packs.horizon?.[name] ?? name), releaseBaseUrl).href
        }
      }
    }
    return packUrl ? { packUrl, relPath } : null
  }

  // Pace GPU vertex/uniform uploads for unpacked .far tiles across frames by per-frame work budget so teleport/reset
  // bursts never clump 60 ms into one Worker.onmessage while small coarse tiles still load in batches instead of
  // stretching 340+ tiles across 5+ seconds at 1 tile/frame (#255).
  let uploadGate: Promise<void> = Promise.resolve()
  let uploadFrameStart = -1000
  let uploadFrameMs = 0
  let uploadFrameBytes = 0
  let hint: StreamHint | null = null
  let turnBurstPaused = false
  const UPLOAD_BUDGET_MS = 3
  const UPLOAD_BUDGET_BYTES = 1_500_000
  const waitUploadFrame = () => new Promise<void>((done) => {
    let settled = false
    const finish = () => { if (!settled) { settled = true; done() } }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish)
    setTimeout(finish, 20)
  })
  const withUploadSlot = <T>(bytes: number, work: () => T, band = 0): Promise<T> => {
    const enqueue = (): Promise<T> => {
      const run = uploadGate.then(async () => {
        const now = performance.now()
        if (now - uploadFrameStart >= 12) {
          uploadFrameStart = now
          uploadFrameMs = 0
          uploadFrameBytes = 0
        } else if (uploadFrameMs >= UPLOAD_BUDGET_MS || (uploadFrameBytes > 0 && uploadFrameBytes + bytes > UPLOAD_BUDGET_BYTES)) {
          await waitUploadFrame()
          uploadFrameStart = performance.now()
          uploadFrameMs = 0
          uploadFrameBytes = 0
        }
        const t0 = performance.now()
        const res = work()
        const ms = performance.now() - t0
        uploadFrameMs += ms
        uploadFrameBytes += bytes
        streamFar(ms, bytes)
        return res
      })
      uploadGate = run.then(() => {}, () => {})
      return run
    }
    // During a sharp turn burst (#1617), pause band-1/2 uploads BEFORE entering `uploadGate`
    // so band-0 horizon tiles are never head-of-line blocked while 100% bandwidth goes forward.
    if (turnBurstPaused && band > 0 && band < C) {
      return (async () => {
        while (turnBurstPaused) await waitUploadFrame()
        return enqueue()
      })()
    }
    return enqueue()
  }

  const pace = new DriveDetail()
  const detailKeys = tiles.map(t => t.recs[1] ? packUrlOf(t, 1, t.recs[1])?.packUrl ?? t.key : t.key)
  let finerComing = 0
  let releaseEpoch = 0
  const load = async (t: Tile, band: number) => {
    const epoch = releaseEpoch
    const rec = t.recs[band]!
    t.held[band] = 'coming'
    const finer = band > 0 && band < C
    if (finer) finerComing++
    stats.coming++
    try {
      // The tile from its pack when it holds one of the listed size, else from its own address (far-fetch.ts).
      const inPack = packUrlOf(t, band, rec)
      const { head, faces, wire: wireBytes } = await fetcher.read({ priority: finer ? 'low' : 'auto', url: new URL(rec.path, releaseBaseUrl).href, hash: rec.sha256, packHash: inPack && packs?.hashes ? packs.hashes[inPack.packUrl.slice(inPack.packUrl.lastIndexOf('/') + 1)] : undefined, pack: inPack?.packUrl ?? null, member: inPack?.relPath ?? null, size: rec.bytes ?? -1 })
      if (epoch !== releaseEpoch) {
        releaseBuffer(faces.buffer)
        // (`releaseHeld` has emptied its place: what is 'coming' there now is a later load's.)
        stats.coming = Math.max(0, stats.coming - 1)
        return
      }
      try {
        // A slice a call (far-upload.ts, #958): the tile is held once its last slice is in, never before.
        const bandSlot = <T>(bytes: number, work: () => T) => withUploadSlot(bytes, work, band)
        const run = pages?.take(faces.byteLength) ?? null
        const letGo = run ? () => run.give() : undefined
        await uploadFaces(device, `far ${t.key}/${band}`, faces, bandSlot, (buffer) => {
          if (epoch !== releaseEpoch) {
            if (letGo) letGo()
            else buffer.destroy()
            return
          }
          // The windows' styles from the first object that has them (a cut's are its bands').
          if (!styled && head.styles?.length) {
            const s = new Float32Array(16 * 8)
            for (const [k, st] of head.styles.slice(0, 16).entries()) s.set([st.storey, st.bay, st.wide, st.tall, ...st.glass.map((c) => (c / 255) ** 2.2), 0], k * 8)
            device.queue.writeBuffer(windows, 0, s)
            styled = true
          }
          if (head.sun && !sunBaked) sunBaked = head.sun.vector
          mark(FAR_UPLOAD)
          // A drawable standalone suppresses its cut faces immediately. Fading it in would
          // leave a hole. A split landmark can have a cut away from its centre tile.
          const replacesCut = t.own && tiles.some((city) => {
            const cut = city.held[C]
            return cut && cut !== 'coming' && cut.landmarks.includes(t.key)
          })
          const bornSec = !first && band < C && !replacesCut ? Math.max(0.01, (performance.now() - startPerf) * 0.001) : 0
          // Record dependencies for stripped bands and tag individual cut sections for drawing.
          const landmarks: string[] = []
          const cutFaces = band === C && ours.length ? new DataView(faces.buffer, faces.byteOffset, faces.byteLength) : null
          const sections = (band < C && !t.own ? withoutOwn(head.sections, faces, ourIds, ours, landmarks) : head.sections).map((s) => {
            const cutOwner = cutFaces ? ownLandmark(s, cutFaces, ourIds, ours, landmarks) : undefined
            secF32[0] = s.pos[0] - anchor[0]; secF32[1] = s.pos[1] - anchor[1]; secF32[2] = s.pos[2] - anchor[2]; secF32[3] = s.cell
            secU32[4] = 0
            secF32[5] = s.uw?.[0] ?? 0; secF32[6] = s.uw?.[1] ?? 0
            secU32[7] = farWhole(s.layer)
            secF32[8] = s.c0[0]; secF32[9] = s.c0[1]; secF32[10] = s.c0[2]; secF32[11] = bornSec
            secF32[12] = s.c2[0]; secF32[13] = s.c2[1]; secF32[14] = s.c2[2]; secF32[15] = 0
            const hasBounds = Number.isFinite(s.lo?.[0]) && Number.isFinite(s.lo?.[1]) && Number.isFinite(s.lo?.[2])
              && Number.isFinite(s.hi?.[0]) && Number.isFinite(s.hi?.[1]) && Number.isFinite(s.hi?.[2])
            if (hasBounds) {
              secF32[16] = Math.floor(s.lo[0] - anchor[0]) - 1
              secF32[17] = Math.floor(s.lo[1] - anchor[1]) - 1
              secF32[18] = Math.floor(s.lo[2] - anchor[2]) - 1
              secF32[19] = 1
              secF32[20] = Math.ceil(s.hi[0] - anchor[0]) + 1
              secF32[21] = Math.ceil(s.hi[1] - anchor[1]) + 1
              secF32[22] = Math.ceil(s.hi[2] - anchor[2]) + 1
              secF32[23] = 0
            } else {
              secF32[16] = 0; secF32[17] = 0; secF32[18] = 0; secF32[19] = 0
              secF32[20] = 0; secF32[21] = 0; secF32[22] = 0; secF32[23] = 0
            }
            const slot = allocBlock(secBytes)
            // The tile's box is what its faces fill, once any are here (a face may reach past its tile).
            if (!t.bounded) { t.lo = [...s.lo]; t.hi = [...s.hi]; t.bounded = true }
            for (let a = 0; a < 3; a++) { t.lo[a] = Math.min(t.lo[a], s.lo[a]); t.hi[a] = Math.max(t.hi[a], s.hi[a]) }
            return { s, slot, cutOwner, mid: [0, 1, 2].map((a) => (s.lo[a] + s.hi[a]) / 2) }
          })
          const rec = t.recs[band]
          if (rec) rec.faces = faces.byteLength / 20
          if (rec && band > 0 && band < C) { openedFaces += rec.faces!; openedBytes += rec.bytes }
          t.held[band] = { band, buffer, bytes: faces.byteLength, sections, landmarks, used: frame, seenAt: performance.now(), born: bornSec, first: run?.first ?? 0, letGo }
          stats.fetched++
          t.fails[band] = 0
          if (failedGround.has(t.key) && t.fails.every((f) => f === 0)) failedGround.delete(t.key)
          stats.fetchedBytes += wireBytes
        }, run, () => epoch !== releaseEpoch)
        if (epoch !== releaseEpoch) {
          stats.coming = Math.max(0, stats.coming - 1)
          return
        }
      } finally {
        releaseBuffer(faces.buffer)
      }
    } catch (e) {
      // A listed object that does not come is a load error (release.md): said, left out, and tried again later.
      stats.failed++
      stats.error = String((e as Error)?.message ?? e).slice(0, 200)
      t.held[band] = null
      // Tried again, but not before a while: twice as long after each failure, to a minute.
      t.retry[band] = performance.now() + Math.min(60_000, 1000 * 2 ** Math.min(6, (t.fails[band] = (t.fails[band] ?? 0) + 1)))
      if (owned.has(t.key) && !failedGround.has(t.key)) {
        failedGround.add(t.key)
        self.onFallback?.(t.x * size, t.z * size, (t.x + 1) * size, (t.z + 1) * size)
      }
    } finally {
      if (finer) finerComing--
    }
    stats.coming--
  }

  /** Zero-allocation scalar AABB distance to eye (cells). */
  const away = boxAway
  /** The eye's smoothed velocity, for streaming ahead of a fast one (#651): a car's 400 m ahead, not its 400 m behind. */
  const eyeVelocity = createVelocityTracker()
  const aheadParams = lookaheadOf(DEVICE === 'phone' ? 'phone' : TIER)
  const { planes, setPlanes, inView, coverage } = farVisibility()
  const neededOwn = new Set<string>()
  const ownTiles = new Map(tiles.filter(t => t.own).map(t => [t.key, t]))
  const missingOwn = (key: string) => {
    const h = ownTiles.get(key)?.held[0]
    return h === null || h === 'coming'
  }
  const needBuf: boolean[] = new Array(C).fill(false)
  const fetchBuf: boolean[] = new Array(C + 1).fill(false)
  /** How far out the view's detail goes, by what the last frame's tiles in view asked for (`detailWithin`), and what they asked. */
  let detailOut = Infinity, detailN = 0
  const detailAway = new Float64Array(tiles.length), detailFaces = new Float64Array(tiles.length)
  /** Faces a byte of a packed detail object has come to so far (an object not yet seen is reckoned a little over it); before any has come, as many as are kept free for one (`farBandReserve`). */
  let openedFaces = 0, openedBytes = 0
  const uBuf = new Float32Array(44)
  const boxBuf = new Float32Array(EDITS * 8)
  const prevCover = new Uint32Array(128)
  let coverInit = false, prevReach = -1, prevNear = -1, prevMapX = 0, prevMapZ = 0, prevKept: readonly number[] | null = null, prevEditsSig = ''
  let moveX = NaN, moveY = NaN, moveZ = NaN, lastMovedAt = 0
  /** Faces held at most, by device class (bay.ts `BUDGETS`: 20 bytes each, 60 MiB on a phone): past this the furthest tiles' finer bands are let go. */
  const BUDGET = bounded(query.get('farfaces'), HELD.faces, 100_000, 20_000_000, true)
  /** The faces' light (Listing `light`, or `?farlight=fill,gain`): the engine's own where neither says. */
  const lit = query.get('farlight')?.split(',').map(Number)
  const light = lit?.length === 2 && lit.every(Number.isFinite) ? { fill: lit[0], gain: lit[1] } : listing.light ?? { fill: 1, gain: 1 }
  /** How wide the view the landing's cut was made for is, up and across (the tangents of their halves, a hair over): any view if it does not say. */
  const cutTan = landing?.fov && landing.size ? { y: Math.tan((landing.fov * Math.PI) / 360) * 1.001, x: Math.tan((landing.fov * Math.PI) / 360) * (landing.size[0] / landing.size[1]) * 1.001 } : { y: Infinity, x: Infinity }
  /** Which way the eye the cut was made for looks, if it says. */
  const cutLook = landing?.yaw !== undefined && landing.pitch !== undefined ? [Math.sin(landing.yaw) * Math.cos(landing.pitch), Math.sin(landing.pitch), -Math.cos(landing.yaw) * Math.cos(landing.pitch)] : null
  /** The tallest picture the cut is trusted for, pixels: its own tallest (sf/far/landing.ts `--heights`) and some, `?farcutfit` times (a 1350 px picture of the cut was the bands' but for slivers at the edges, #523); a taller one draws finer faces than it kept. */
  const cutTall = landing?.heights?.length ? Math.max(...landing.heights) * Number(query.get('farcutfit') ?? 1.6) : 0
  /** Connection & tier hint (#82, #544): trim far radius to 6 km on Data Saver/slow links and 8 km on phones (covers every SF landmark including Golden Gate Bridge while cutting pack fetches 4x); keep 16 km skyline on desktop/tablet. */
  const conn = (globalThis.navigator as (Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }) | undefined)?.connection
  const defaultFarthest = conn?.saveData || conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '2g' || conn?.effectiveType === '3g' ? 6_000 : DEVICE === 'phone' ? 8_000 : 16_000
  /** How far past the reach a tile is still drawn, metres. */
  const FURTHEST = bounded(query.get('farthest'), defaultFarthest, 100, 50_000)
  const startPerf = performance.now()
  let frame = 0
  let whole = true
  /** Until `shown` only the landing's cut of the view is fetched (`ready` says when it is here); then what the view needs; after `left`, the rest. */
  let first = true, landed = true
  let ready = false
  /** Boxes the world was changed in since the last reset, a little wider (low and high corners, finest cells): the cells' (edited). */
  const edits: number[][] = []
  /** Tiles the world was changed in past EDITS boxes: the cells' whole (edited). */
  const changed = new Set<string>()
  /** Goes up with every change of `changed`. */
  let changedTurn = 0
  let kept: readonly number[] | null = null

  const self: Far = {
    listing, reach: reachAsked, cutAlone: false, near: bounded(query.get('farnear'), 100, 0, 5_000), detail: bounded(query.get('fardetail'), 0.75, 0.05, 16), culls: true, stats,
    get whole() { return whole },
    get ready() { return ready },
    shown() { first = false },
    left() { first = false; landed = false },
    setStreamHint(next) { hint = next },
    setTurnBurst(active: boolean) { turnBurstPaused = active },
    edited(box) { self.applyEdit!(excludeFar(edits, EDITS, size, box)) },
    applyEdit({ index, box, also, tiles }) {
      if (box) edits[index] = box
      if (also) edits[also.index] = also.box
      if (tiles) for (const [x, z] of tiles) {
        const k = `${x}_${z}`, fresh = !changed.has(k)
        changed.add(k)
        changedTurn++
        if (fresh && owned.has(k)) self.onFallback?.(x * size, z * size, (x + 1) * size, (z + 1) * size)
      }
    },
    forget() { edits.length = 0; changed.clear(); changedTurn++ },
    snapshotExclusions() {
      return { edits: edits.map((b) => [...b]), changed: [...changed] }
    },
    restoreExclusions(snap) {
      edits.length = 0
      for (const b of snap.edits) edits.push([...b])
      changed.clear()
      for (const k of snap.changed) changed.add(k)
      changedTurn++
    },
    keep(box) { kept = box },
    handover(x, z) {
      if (!handed) return Infinity
      const w = handed.wedge, dx = w ? x - w[0] : 0, dz = w ? z - w[1] : 0, b = Math.atan2(dx, -dz), bearing = b < 0 ? b + 2 * Math.PI : b
      return w && bearing > w[4] && bearing < w[5] && dx * dx + dz * dz < w[2] * w[2] ? Math.min(handed.reach, w[3]) : handed.reach
    },
    onFallback: null,
    covers(x0, z0, x1, z1) {
      if (!owned.size || x1 <= x0 || z1 <= z0) return false
      const tx0 = Math.floor(x0 / size), tx1 = Math.floor((x1 - 1) / size)
      const tz0 = Math.floor(z0 / size), tz1 = Math.floor((z1 - 1) / size)
      for (let tz = tz0; tz <= tz1; tz++) for (let tx = tx0; tx <= tx1; tx++) {
        const k = `${tx}_${tz}`
        if (!owned.has(k) || changed.has(k) || failedGround.has(k)) return false
      }
      return true
    },
    held: () => tiles.flatMap((t) => t.held.flatMap((h, k) => (h && h !== 'coming' ? [t.recs[k]!.path] : []))),
    releaseHeld() {
      releaseEpoch++
      turnBurstPaused = false
      for (const t of tiles) {
        for (let b = 0; b < t.held.length; b++) {
          const h = t.held[b]
          if (h && h !== 'coming') drop(h)
          t.held[b] = null
        }
        t.anyHeld = false
        t.full = false
      }
      draws.reset()
      // (Every band is let go, and an upload still under way stops at its next slice: the pages go too.)
      cull?.release()
      pages?.destroy()
      own?.texture.destroy()
      own = null
      maskTex?.texture.destroy()
      maskTex = null
      stats.held = 0
      stats.heldBytes = 0
      stats.faces = 0
      stats.sections = 0
      stats.tiles = 0
      stats.covered = 0
    },
    releaseScreenTargets() {
      cull?.screenGone()
      own?.texture.destroy()
      own = null
      maskTex?.texture.destroy()
      maskTex = null
    },
    destroy() {
      try { self.releaseHeld() } catch { /* ignore */ }
      try { fetcher.destroy?.() } catch { /* ignore */ }
      gone = true
      cull?.destroy(); cull = null
      pages?.destroy()
      for (const b of [uniforms, windows, fallbackMotion, lockerTable, blockBuf]) {
        try { b.destroy() } catch { /* ignore */ }
      }
      if (horizonMesh) {
        try { horizonMesh.vertex.destroy() } catch { /* ignore */ }
        try { horizonMesh.index.destroy() } catch { /* ignore */ }
      }
    },
    get depth() { return own?.view ?? null },
    get portalMask() { return maskTex?.view ?? null },
    warmSecondary() { warmPortal() },
    draw(encoder, to, view, velocity = null, ndcJitter) {
      const activeMarch = getMarch()
      const alloc = to.allocSize ?? to.size
      const usePortal = activeMarch.screen.portal && activeMarch.screen.up > 0
      const wantNeon = activeMarch.lights > 0 && activeMarch.neonLights.length > 0
      const hasVel = Boolean(velocity)
      if (usePortal && !picturePortal) warmPortal()
      if (usePortal && hasVel && picturePortalVel) {
        pass(encoder, [to.color, ownMask(alloc), velocity!], to.depth, to.size, alloc, view, picturePortalVel, false, true, wantNeon ? neonPipelineFor(true, true) : null, picturePortalOpaqueVel, seedPortalVelPipe, boundaryDepthPortalVel, ndcJitter)
      } else if (usePortal && picturePortal) {
        pass(encoder, [to.color, ownMask(alloc)], to.depth, to.size, alloc, view, picturePortal, false, true, wantNeon ? neonPipelineFor(true, false) : null, picturePortalOpaque, seedPortalPipe, boundaryDepthPortal, ndcJitter)
      } else if (hasVel) {
        pass(encoder, [to.color, velocity!], to.depth, to.size, alloc, view, pictureVel, false, false, wantNeon ? neonPipelineFor(false, true) : null, pictureOpaqueVel, seedVelPipe, boundaryDepthVel, ndcJitter)
      } else {
        pass(encoder, [to.color], to.depth, to.size, alloc, view, picture, false, false, wantNeon ? neonPipelineFor(false, false) : null, pictureOpaque, seedPipe, boundaryDepth, ndcJitter)
      }
      if ((!stats.faces && !drewHorizon) || !own) return
      let bind = mergeBinds.get(own.view)
      if (!bind) { bind = device.createBindGroup({ layout: mergeBindLayout, entries: [{ binding: 0, resource: own.view }] }); mergeBinds.set(own.view, bind) }
      const merge = encoder.beginRenderPass({ label: 'far depth', colorAttachments: [], depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' } })
      merge.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      merge.setScissorRect(0, 0, to.size[0], to.size[1])
      merge.setPipeline(merging)
      merge.setBindGroup(0, bind)
      merge.draw(3)
      merge.end()
    },
    drawIds(encoder, ids, depth, size, view) {
      // Diagnostic/tool readback outside `frame()`: compile `fsIds` lazily on first call.
      numbers ??= createRenderPipeline(device, pipelineDesc(module, 'fsIds', 'rgba8unorm'), { warmPhase: 'studio', allowSync: true })
      pass(encoder, [ids], depth, size, size, view, numbers, true)
    },
    async drawKeys(encoder, keys, at, depth, size, view) { pass(encoder, [keys, at], depth, size, size, view, await (keyed ??= pipelineFor('fsKeys', 'rgba32uint', 'rgba32float')), true) },
    lockers(words) { device.queue.writeBuffer(lockerTable, 0, words) },
    lockerHeader(words) { device.queue.writeBuffer(lockerTable, 4, words) },
  }
  /** The reach and the wedge of the last draw (pass): what `handover` answers from. */
  let handed: { reach: number; wedge: number[] | null } | null = null
  let viewBinds = new WeakMap<GPUTextureView, GPUBindGroup>()
  let own: { texture: GPUTexture; view: GPUTextureView; size: readonly [number, number] } | null = null
  let maskTex: { texture: GPUTexture; view: GPUTextureView; size: readonly [number, number] } | null = null
  const ownMask = (sz: readonly [number, number]) => {
    if (!maskTex || maskTex.size[0] !== sz[0] || maskTex.size[1] !== sz[1]) {
      maskTex?.texture.destroy()
      const texture = device.createTexture({ label: 'far portal mask', size: [...sz], format: 'r8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      maskTex = { texture, view: texture.createView(), size: [sz[0], sz[1]] }
    }
    return maskTex.view
  }
  const ownDepth = (s: readonly [number, number]) => {
    if (own && own.size[0] === s[0] && own.size[1] === s[1]) return own.view
    own?.texture.destroy()
    const texture = device.createTexture({ label: 'far depth', size: [s[0], s[1]], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    own = { texture, view: texture.createView(), size: [s[0], s[1]] }
    return own.view
  }

  const neonBoxes = new Float64Array(NEON_LIGHTS * 6)
  const editBoxes = new Float64Array(EDITS * 6)
  // The draws, kept from frame to frame (#974); the neon pipeline's (sections near a neon light) are issued after the
  // rest, so the pass switches pipeline at most once a frame (#429).
  const draws = new FarDraws(lods, C)
  const drawView: FarDrawView = { ex: 0, ey: 0, ez: 0, planes, cutReach: 0, inv10Focal: 0, exact: false, neededOwn, furthCells: 0, changed, changedTurn: 0, tileSize: size, landmarkReach: LANDMARK_CELLS, neonBoxes, neonCount: 0, opaqueReach: Infinity, nowSec: 0, editBoxes, editCount: 0 }
  const pass = (encoder: GPUCommandEncoder, colours: GPUTextureView[], depth: GPUTextureView, sz: readonly [number, number], allocSz: readonly [number, number], view: View, pipeline: GPURenderPipeline, clear: boolean, clearPortalMask = false, neonPipeline: GPURenderPipeline | null = null, opaquePipeline: GPURenderPipeline | null = null, depthSeedPipe: GPURenderPipeline | null = null, boundaryDepthPipe: GPURenderPipeline | null = null, ndcJitter?: readonly [number, number]) => {
    const activeMarch = getMarch()
    frame++
    const reach = self.reach * 10, aspect = sz[0] / sz[1], focal = sz[1] / (2 * view.tanHalf), eye = view.eye
    const ex = eye[0], ey = eye[1], ez = eye[2]
    setPlanes(view, aspect)
    // The march's map of held tiles is 64 a side round the eye's tile (the city is wider than that: 32 km).
    const mapX = Math.floor(ex / size) - 32, mapZ = Math.floor(ez / size) - 32
    const map: [number, number] = [mapX, mapZ]
    const shaded = sunBaked && activeMarch.sun.s ? sunBaked[0] * activeMarch.sun.s[0] + sunBaked[1] * activeMarch.sun.s[1] + sunBaked[2] * activeMarch.sun.s[2] > 0.999 : false
    const fromLanding = landing ? Math.hypot(ex - landing.eye[0], ey - landing.eye[1], ez - landing.eye[2]) : Infinity
    // (Where the cut is all there is, it is what is drawn wherever the eye goes.)
    const there = !!landing && (self.cutAlone || fromLanding < LANDED)
    const exact = there && (self.cutAlone || (fromLanding < 10 && !!cutLook && sz[1] <= cutTall && view.tanHalf <= cutTan.y && view.tanHalf * aspect <= cutTan.x && view.forward[0] * cutLook[0] + view.forward[1] * cutLook[1] + view.forward[2] * cutLook[2] > 0.99999))
    const want: (FarWantSortItem & { t: Tile; bytes: number })[] = []
    cover.fill(0)
    let short = false
    let held = 0, heldBytes = 0, comingFaces = 0, toCells = 0, baseFaces = 0
    let seenMissingBase = false, nearMissingBase = false, minMissingFarBase = Infinity, seenComing = false, minMissingFiner = Infinity
    /** Whether a tile draws the landing's cut, which holds no face nearer than the reach it was cut for. */
    let onCut = false
    const furthCells = FURTHEST * 10
    const nowPerf = performance.now()
    if (!(Math.hypot(ex - moveX, ey - moveY, ez - moveZ) < 10)) {
      moveX = ex; moveY = ey; moveZ = ez; lastMovedAt = nowPerf
    }
    const stationary = nowPerf - lastMovedAt >= 6_000
    const eyeV = eyeVelocity.update(ex, ez, nowPerf)
    const lead = lookahead(eyeV[0], eyeV[1], aheadParams), leadX = lead.dx, leadZ = lead.dz
    const driving = Math.hypot(eyeV[0], eyeV[1]) >= 100 || nowPerf - startPerf < 500
    // A reversal opens the detail pace once, before the tiles below read it (#1663).
    if (driving) pace.turned(view.forward[0], view.forward[2], nowPerf)
    const isPhone = DEVICE === 'phone'
    const unseenMaxD = isPhone ? 7_500 : 30_000
    const evictCooldownMs = isPhone ? 20_000 : 8_000
    const unseenBudget = isPhone ? Math.floor(BUDGET * (stationary ? 0.45 : 0.55)) : BUDGET
    neededOwn.clear()
    for (let ti = 0; ti < tiles.length; ti++) {
      const t = tiles[ti]
      const d = away(ex, ey, ez, t.lo, t.hi)
      const seen = d < furthCells && inView(ex, ey, ez, t.lo, t.hi) ? coverage(view, aspect, t.lo, t.hi) : 0
      // Unseen tiles are asked for by their distance from the nearer of the eye and where it is heading (#651), so a fast car prefetches ahead.
      let without = false
      let dPre = seen || hint ? d : prefetchAway(d, ex, ey, ez, leadX, leadZ, t.lo, t.hi)
      if (hint && d < 8000) {
        const a = hint.segments
        for (let i = 0; i < hint.end; i += 6) {
          const dist = boxAway((a[i] + a[i + 2]) * 10, ey, (a[i + 1] + a[i + 3]) * 10, t.lo, t.hi)
          dPre = Math.min(dPre, dist + 500 * (1 - a[i + 5]))
        }
      }
      t.lastD = dPre
      t.lastSeen = seen
      if (d >= furthCells || (!seen && dPre > unseenMaxD)) {
        for (let k = 0; k < C; k++) needBuf[k] = false
      } else {
        needBuf[0] = true
        const dx = Math.max(Math.abs(ex - t.lo[0]), Math.abs(ex - t.hi[0]))
        const dz = Math.max(Math.abs(ez - t.lo[2]), Math.abs(ez - t.hi[2]))
        let asked = 0
        for (let k = 1; k < C; k++) {
          const wants = wantsFarDetail(k, isPhone, self.fineDetail ?? self.detail < 1, seen > 0,
            d, dx * dx + dz * dz, reach, self.detail, bands[k - 1] * focal)
          const h = t.held[k], rec = t.recs[k]
          if (wants && rec) {
            asked += rec.faces ?? (openedBytes ? 1.15 * rec.bytes * openedFaces / openedBytes : farBandReserve(k, rec.bytes))
            // Past where the view's detail goes: not asked for, and the tile is the cells' unless it is here still.
            if (d >= detailOut && (h === null || h === 'coming')) without = true
          }
          needBuf[k] = wants && d < detailOut && (h !== null || pace.allowed(k, k === 1 ? detailKeys[ti] : t.key, nowPerf, driving))
        }
        if (asked > 0) { detailAway[detailN] = d; detailFaces[detailN++] = asked }
      }
      let all = true, baseAll = true, tileComing = false, tileMinFiner = Infinity, bandHeld = false, anyHeld = false
      for (let k = 0; k < C; k++) {
        const h = t.held[k]
        if (h === 'coming') comingFaces += farBandReserve(k, t.recs[k]?.bytes ?? 0)
        if (h && h !== 'coming') anyHeld = true
        if (k === 0 && seen > 0 && needBuf[0]) baseFaces += (t.recs[0]?.bytes ?? 0) / 20
        if (!t.listed[k]) continue
        if (needBuf[k]) {
          if (h === 'coming') { all = false; tileComing = true; if (k === 0) baseAll = false }
          else if (h === null) {
            all = false
            if (k === 0) baseAll = false
            else if (nowPerf >= t.retry[k]) {
              const est = farBandReserve(k, t.recs[k]?.bytes ?? 0)
              if (est < tileMinFiner) tileMinFiner = est
            }
          }
        }
        if (h && h !== 'coming') {
          held += h.bytes / 20; heldBytes += h.bytes
          if (needBuf[k]) {
            h.used = frame; bandHeld = true
            if (seen > 0) h.seenAt = nowPerf
          }
        }
      }
      if (without) all = false
      t.full = all
      // A regular tile can finish before its standalone model. Keep just the cut's
      // landmark draws alongside it until then, sharing the original buffer and slots.
      const cut = t.held[C]
      if (cut && cut !== 'coming' && (!there || (all && !exact))) {
        if (there && seen > 0 && cut.landmarks.some(missingOwn)) {
          cut.landmarkOnly ??= { buffer: cut.buffer, first: cut.first, sections: cut.sections.filter(s => s.cutOwner) }
        } else { drop(cut); t.held[C] = null }
      }
      const cutNow = t.held[C]
      if (cutNow === 'coming') comingFaces += (t.recs[C]?.bytes ?? 0) / 20
      const cutHeld = !!cutNow && cutNow !== 'coming'
      t.anyHeld = anyHeld || cutHeld
      if (cutHeld) {
        held += cutNow.bytes / 20; heldBytes += cutNow.bytes
        if (!all || exact) onCut = true
      }
      const cutting = there && t.listed[C]
      // The exact cut is authoritative, including landmarks omitted by occlusion.
      // Only regular bands standing in for an absent cut need their stripped models.
      // City tiles precede all standalone tiles, so this collects every part of a split model.
      if (exact && cutting && !cutHeld && seen > 0 && !changed.has(t.key) && !self.cutAlone) {
        for (let k = 0; k < C; k++) {
          const h = t.held[k]
          if (!h || h === 'coming') continue
          for (const key of h.landmarks) neededOwn.add(key)
        }
      }
      const hidden = exact && hiddenAtLanding(t, C, neededOwn)
      const enough = exact && !t.fails[C]
      const seenBool = seen > 0
      for (let k = 0; k < C; k++) {
        // Before `shown()` (`first`), when at the landing viewpoint (`there`), fetch ONLY the landing cut (`k === C`,
        // `landing.pack`) — never 3-4 MB of `far0-*.pack` band-0 tiles on upright/non-exact lenses before `seen.near` (#840).
        if (first) fetchBuf[k] = k === 0 && seenBool && !there
        else if (landed) fetchBuf[k] = needBuf[k] && seenBool && (cutting ? !enough : !hidden)
        else fetchBuf[k] = needBuf[k] && !(t.own && hidden)
      }
      fetchBuf[C] = !all && seenBool && cutting
      for (let k = 0; k <= C; k++) {
        const h = t.held[k]
        if (!fetchBuf[k] || !t.listed[k] || (h !== null && h !== 'coming')) continue
        const canFetch = h === null && nowPerf >= t.retry[k] && (seenBool || nowPerf >= t.evictedUntil[k]) && !(k === 0 && d > 25_000 && nowPerf < t.horizonUntil)
        if (canFetch) {
          const pInfo = k <= 1 || k === C ? packUrlOf(t, k, t.recs[k]!) : null
          const packUrl = pInfo?.packUrl ?? null
          const driveDistance = driving && k === 1 && packs?.far1
            ? drivePackDistance(t.x, t.z, packs.far1, size, ex, ez, view.forward[0], view.forward[2], reach)
            : undefined
          want.push({ t, driveDistance, band: k === C ? -1 : k, d: dPre, seen, bytes: t.recs[k]?.bytes ?? 0, packUrl, packHot: packUrl && fetcher.hot(packUrl) ? 1 : 0 })
        }
        if (k === C && first && (h === 'coming' || !t.fails[k])) short = true
      }
      if (!all && !(exact && cutHeld) && !hidden && seenBool) {
        if (!baseAll) {
          seenMissingBase = true
          if (d <= 25_000) nearMissingBase = true
          else if (t.held[0] === null && nowPerf >= t.retry[0] && nowPerf >= t.horizonUntil) {
            const est = (t.recs[0]?.bytes ?? 0) / 20
            if (est < minMissingFarBase) minMissingFarBase = est
          }
        }
        if (tileComing) seenComing = true
        if (tileMinFiner < minMissingFiner) minMissingFiner = tileMinFiner
      }
      const replaces = (all && bandHeld) || (exact && (cutHeld || hidden))
      if (replaces && d < furthCells && !changed.has(t.key) && owned.has(t.key)) {
        const bx = t.x - mapX, bz = t.z - mapZ
        if (bx >= 0 && bx < 64 && bz >= 0 && bz < 64) { const bit = bz * 64 + bx; cover[bit >> 5] |= 1 << (bit & 31) }
      } else if (seen > 0 && d >= reach && bandHeld && owned.has(t.key) && !changed.has(t.key)) toCells++
    }
    stats.cells = toCells
    detailOut = detailWithin(detailAway, detailFaces, detailN, BUDGET - baseFaces)
    detailN = 0
    // Ready once every object of the cut the first picture asks is held, or was asked and failed (a load error is said, not waited on).
    ready = !first || !short
    stats.held = held; stats.heldBytes = heldBytes
    // What the view holds before what it does not; in it the cut, then the coarse band before the finer, the biggest on the screen first.
    // For band-0 tiles backed by VXPK packs, drain already-cached/in-flight packs first and group cold packs together
    // so a 16 MiB phone packCache never thrashes across 6+ interleaved 4-7 MB packs (#544).
    sortFarWants(want)
    // Reclaim stale/unseen bands when a visible finer band needs budget headroom (e.g. returning to the park on a phone
    // after visiting North Beach, where unseen North Beach tiles sit just under BUDGET and would otherwise starve the
    // visible foreground wedge tiles indefinitely, #431). Only run when a fetch slot is actually open (`stats.coming < 6`)
    // so saturated concurrency never wipes out unseen tiles at 60 FPS before any new fetch can be admitted (#544).
    const evictHeld = (t: Tile, h: Held, k: number) => {
      const invalidatedCover = h.used === frame && !(exact && ((t.held[C] && t.held[C] !== 'coming') || !t.listed[C]))
      drop(h)
      t.held[k] = null
      t.evictedUntil[k] = nowPerf + evictCooldownMs
      held -= h.bytes / 20
      heldBytes -= h.bytes
      t.anyHeld = t.held.some((x) => x && x !== 'coming')
      if (invalidatedCover) {
        const bx = t.x - mapX, bz = t.z - mapZ
        if (bx >= 0 && bx < 64 && bz >= 0 && bz < 64) { const bit = bz * 64 + bx; cover[bit >> 5] &= ~(1 << (bit & 31)) }
      }
    }
    const horizonBudget = Math.floor(BUDGET * 0.9)
    const phoneCapHorizon = isPhone && !first && !landed
    let fetchWant = want
    if (phoneCapHorizon) {
      let horizonAcc = held + comingFaces
      fetchWant = []
      for (let i = 0; i < want.length; i++) {
        const w = want[i]
        if (w.band === 0 && w.seen > 0) {
          const est = w.bytes / 20
          if (w.d > 25_000 && horizonAcc + est > horizonBudget) continue
          horizonAcc += est
        }
        fetchWant.push(w)
      }
    }
    const baseMaxComing = isPhone ? 6 : 12
    const maxComing = first && fetchWant.length > 0 && fetchWant.every((w) => w.band < 0) ? Math.max(baseMaxComing, fetchWant.length) : baseMaxComing
    const needsVisibleFinerReclaim = minMissingFiner < Infinity && fetchWant.some((w) => w.seen > 0 && w.band > 0 && held + comingFaces + farBandReserve(w.band, w.bytes) > BUDGET)
    if (stats.coming < baseMaxComing && needsVisibleFinerReclaim) {
      const evictable: { t: Tile; h: Held; k: number; tier: 0 | 1 | 2; band: number; dist: number; used: number; faces: number }[] = []
      const phoneBaseStaleMs = 8_000
      const phoneBaseFarCells = 25_000
      for (let ti = 0; ti < tiles.length; ti++) {
        const t = tiles[ti]
        for (let k = 0; k < C; k++) {
          const h = t.held[k]
          if (!h || h === 'coming') continue
          // On phones, never evict a recently-seen nearby band-0 tile just to admit a transient finer band:
          // turning slightly would re-fetch dozens of band-0 tiles across 4-7 MB packs in a thrash loop (#544).
          if (isPhone && k === 0 && nowPerf - h.seenAt < phoneBaseStaleMs && t.lastD <= phoneBaseFarCells) continue
          // (Detail past where the view's goes is given up for nearer detail at once.)
          const tier: 0 | 1 | 2 | null = h.used < frame - 120 ? 0 : k > 0 && (t.lastSeen <= 0 || h.used < frame) ? 1 : t.lastSeen <= 0 ? 2 : null
          if (tier === null) continue
          evictable.push({ t, h, k, tier, band: k, dist: t.lastD, used: h.used, faces: h.bytes / 20 })
        }
      }
      const reclaim = planVisibleFinerReclaim(fetchWant, evictable, held, comingFaces, stats.coming, BUDGET)
      for (const e of reclaim) evictHeld(e.t, e.h, e.k)
    }
    const effMissingBase = phoneCapHorizon
      ? nearMissingBase || (minMissingFarBase < Infinity && held + comingFaces + minMissingFarBase <= horizonBudget)
      : seenMissingBase
    // All landing-cut slices share one deduplicated `landing.pack` HTTP fetch and pace GPU uploads via `withUploadSlot`,
    // so admit them in one pass instead of stalling across 10+ full-screen render frames (#840).
    const plan = planFarFetches(fetchWant, held, comingFaces, stats.coming, BUDGET, effMissingBase, seenComing, minMissingFiner, maxComing, unseenBudget)
    for (const w of plan.admit) {
      if (w.band > 0) {
        // Pause band-1/2 fetches while a sharp turn burst funnels bandwidth into the newly swung forward frustum (#1617).
        if (turnBurstPaused) continue
        // Leave slots for near terrain even if its first request starts mid-flight.
        const key = w.packUrl ?? w.t.key
        if (finerComing >= 2 || !pace.allowed(w.band, key, nowPerf, driving)) continue
        pace.start(w.band, key, nowPerf, view.forward[0], view.forward[2])
      }
      void load(w.t, w.band < 0 ? C : w.band)
    }
    // Whole once every visible tile has its cut (if exact) or its coarse band plus every finer band that fits within BUDGET.
    // While concurrency is saturated (`stats.coming >= baseMaxComing`) and a visible finer band still waits on reclaim headroom, keep
    // `whole = false` until a fetch slot opens and reclaim runs (#544).
    whole = plan.whole && !(stats.coming >= baseMaxComing && needsVisibleFinerReclaim)
    // Over the budget: drop stale bands first, then finest out-of-view / furthest bands, then furthest out-of-view band 0
    // (and on phones, horizon band-0 tiles past 2.5 km when wide panoramas still exceed BUDGET, trimmed down to 95% with
    // fetch admission gated at 90% so evicted horizon tiles never oscillate, #83, #255, #544).
    if (held > BUDGET) {
      const loose = tiles.flatMap((t) => t.held.map((h, k) => ({ t, h, k }))).filter((e) => e.k < C && e.h && e.h !== 'coming' && (e.k === 0 && isPhone ? nowPerf - e.h.seenAt >= 6_000 : e.h.used < frame - 120)) as { t: Tile; h: Held; k: number }[]
      loose.sort((a, b) => b.k - a.k || a.h.seenAt - b.h.seenAt)
      for (const e of loose) { if (held <= BUDGET * 0.9) break; evictHeld(e.t, e.h, e.k) }
      const trimOver = phoneCapHorizon && stationary ? 1.0 : 1.05
      if (held > BUDGET * trimOver) {
        const finer = tiles.flatMap((t) => {
          const d = t.lastD, vis = t.lastSeen > 0 ? 1 : 0
          return t.held.map((h, k) => ({ t, h, k, d, vis }))
        }).filter((e) => e.k > 0 && e.k < C && e.h && e.h !== 'coming') as { t: Tile; h: Held; k: number; d: number; vis: number }[]
        finer.sort((a, b) => a.vis - b.vis || b.k - a.k || b.d - a.d)
        for (const e of finer) { if (held <= BUDGET * 0.95) break; evictHeld(e.t, e.h, e.k); if (isPhone && e.vis) e.t.retry[e.k] = Math.max(e.t.retry[e.k], nowPerf + 4_000) }
      }
      if (held > BUDGET * (isPhone ? trimOver : 1.15)) {
        const coarse = tiles.flatMap((t) => {
          const d = t.lastD, vis = t.lastSeen > 0 ? 1 : 0
          return t.held.map((h, k) => ({ t, h, k, d, vis }))
        }).filter((e) => e.k === 0 && e.vis === 0 && e.h && e.h !== 'coming') as { t: Tile; h: Held; k: number; d: number; vis: number }[]
        coarse.sort((a, b) => b.d - a.d || a.h.seenAt - b.h.seenAt)
        for (const e of coarse) { if (held <= BUDGET) break; evictHeld(e.t, e.h, e.k) }
      }
      if (phoneCapHorizon && held > BUDGET * trimOver) {
        const farVis = tiles.flatMap((t) => {
          const d = t.lastD, vis = t.lastSeen > 0 ? 1 : 0
          return t.held.map((h, k) => ({ t, h, k, d, vis }))
        }).filter((e) => e.k === 0 && e.vis === 1 && e.d > 25_000 && e.h && e.h !== 'coming') as { t: Tile; h: Held; k: number; d: number; vis: number }[]
        farVis.sort((a, b) => b.d - a.d)
        for (const e of farVis) { if (held <= BUDGET * 0.95) break; evictHeld(e.t, e.h, e.k); e.t.horizonUntil = Math.max(e.t.horizonUntil, nowPerf + 10_000) }
      }
    }
    if (isPhone && held > unseenBudget) {
      // On phones, proactively drop long-unseen out-of-view bands (finer >= 4 s; band-0 >= 8 s while moving,
      // >= 6 s when stationary) down to `unseenBudget` (72% while moving to avoid far0 pack re-fetch thrash,
      // 50% once stationary for both prefetch admission and trim so settled tiles never oscillate, #544).
      const staleUnseen: { t: Tile; h: Held; k: number; d: number }[] = []
      const baseStaleMs = stationary ? 6_000 : 8_000
      for (let ti = 0; ti < tiles.length; ti++) {
        const t = tiles[ti]
        if (t.lastSeen > 0) continue
        for (let k = 0; k < C; k++) {
          const h = t.held[k]
          if (!h || h === 'coming') continue
          const staleMs = k > 0 ? 4_000 : baseStaleMs
          if (nowPerf - h.seenAt >= staleMs) staleUnseen.push({ t, h, k, d: t.lastD })
        }
      }
      if (staleUnseen.length) {
        staleUnseen.sort((a, b) => b.k - a.k || b.d - a.d || a.h.seenAt - b.h.seenAt)
        for (const e of staleUnseen) {
          if (held <= unseenBudget) break
          evictHeld(e.t, e.h, e.k)
        }
      }
    }
    stats.held = held; stats.heldBytes = heldBytes
    // The faces' light was read off a clear afternoon: it is theirs as far as the day is clear (the march's own overcast).
    const fair = Math.max(0, Math.min(1, activeMarch.day)) * (1 - activeMarch.dull)
    const w = listing.wedge && looksFromWedge(listing.wedge, ex, ez, view.tanHalf, self.cutAlone) ? listing.wedge : null
    const near = Math.min(reach, 10 * Math.max(self.near, onCut || exact ? landing?.reach ?? self.reach : 0))
    const wedge = w ? [w.at[0], w.at[1], w.far * 10, near, (w.from * Math.PI) / 180, (w.to * Math.PI) / 180] : null
    const photoFit = w && cutTan.y < NARROW ? fair * Math.max(0, 1 - Math.hypot(ex - w.at[0], ez - w.at[1]) / LANDED)
      * Math.min(1, Math.max(0, (NARROW - view.tanHalf) / (NARROW - cutTan.y))) : 0
    if (!clear) handed = { reach, wedge }
    uBuf[0] = ex - anchor[0]; uBuf[1] = ey - anchor[1]; uBuf[2] = ez - anchor[2]; uBuf[3] = view.tanHalf
    uBuf[4] = view.right[0]; uBuf[5] = view.right[1]; uBuf[6] = view.right[2]; uBuf[7] = aspect
    uBuf[8] = view.up[0]; uBuf[9] = view.up[1]; uBuf[10] = view.up[2]; uBuf[11] = reach
    uBuf[12] = view.forward[0]; uBuf[13] = view.forward[1]; uBuf[14] = view.forward[2]; uBuf[15] = shaded ? 1 : 0
    uBuf[16] = activeMarch.sun.s[0]; uBuf[17] = activeMarch.sun.s[1]; uBuf[18] = activeMarch.sun.s[2]; uBuf[19] = (2 * view.tanHalf) / sz[1]
    if (wedge) {
      uBuf[20] = wedge[0] - ex; uBuf[21] = wedge[1] - ez; uBuf[22] = wedge[2]; uBuf[23] = wedge[3]
      uBuf[24] = wedge[4]; uBuf[25] = wedge[5]
    } else {
      uBuf[20] = 0; uBuf[21] = 0; uBuf[22] = 0; uBuf[23] = 0; uBuf[24] = 0; uBuf[25] = 0
    }
    uBuf[26] = BAY_HORIZON_ORIGIN[0] - ex; uBuf[27] = BAY_HORIZON_ORIGIN[1] - ez
    uBuf[28] = 1 + (light.fill - 1) * fair; uBuf[29] = 1 + (light.gain - 1) * fair; uBuf[30] = photoFit; uBuf[31] = !clear && !exact ? Math.max(0.01, (nowPerf - startPerf) * 0.001) : 0
    if (kept && wedge) {
      uBuf[32] = kept[0] - ex; uBuf[33] = kept[1] - ey; uBuf[34] = kept[2] - ez; uBuf[35] = 0
      uBuf[36] = kept[3] - ex; uBuf[37] = kept[4] - ey; uBuf[38] = kept[5] - ez; uBuf[39] = 1
    } else {
      uBuf[32] = 0; uBuf[33] = 0; uBuf[34] = 0; uBuf[35] = 0; uBuf[36] = 0; uBuf[37] = 0; uBuf[38] = 0; uBuf[39] = 0
    }
    if (clear || !ndcJitter) {
      uBuf[40] = 0; uBuf[41] = 0; uBuf[42] = 0; uBuf[43] = 0
    } else {
      uBuf[40] = ndcJitter[0]; uBuf[41] = ndcJitter[1]
      uBuf[42] = ndcJitter[0] * sz[0] * 0.5; uBuf[43] = -ndcJitter[1] * sz[1] * 0.5
    }
    device.queue.writeBuffer(uniforms, 0, uBuf)
    boxBuf.fill(0)
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i], o = i * 8
      boxBuf[o] = e[0] - ex; boxBuf[o + 1] = e[1] - ey; boxBuf[o + 2] = e[2] - ez; boxBuf[o + 3] = 0
      boxBuf[o + 4] = e[3] - ex; boxBuf[o + 5] = e[4] - ey; boxBuf[o + 6] = e[5] - ez; boxBuf[o + 7] = 1
    }
    device.queue.writeBuffer(uniforms, 176, boxBuf)
    const wedgeNear = wedge ? near : 0
    const editsSig = edits.length ? edits.join(';') : ''
    let coverDirty = !coverInit || reach !== prevReach || wedgeNear !== prevNear || mapX !== prevMapX || mapZ !== prevMapZ || kept !== prevKept || editsSig !== prevEditsSig
    if (!coverDirty) {
      for (let i = 0; i < 128; i++) if (cover[i] !== prevCover[i]) { coverDirty = true; break }
    }
    if (coverDirty) {
      coverInit = true; prevReach = reach; prevNear = wedgeNear; prevMapX = mapX; prevMapZ = mapZ; prevKept = kept; prevEditsSig = editsSig
      prevCover.set(cover)
      activeMarch.farCover(map, size, reach, cover, wedge, kept, edits.map((e) => [...e]))
      let cnt = 0
      for (let i = 0; i < 128; i++) { for (let v = cover[i]; v; v &= v - 1) cnt++ }
      stats.covered = cnt
    }

    // The sky's aerial table is attached after boot (and swapped with the preset): a bind group made with the old one is dropped.
    const aerial = activeMarch.aerialView, look = activeMarch.skyView
    if (aerial !== boundAerial || look !== boundLook) { viewBinds = new WeakMap(); boundAerial = aerial; boundLook = look }
    let bind = viewBinds.get(depth)
    if (!bind) {
      const motionBuf = (activeMarch as { shadeExtra?: GPUBuffer }).shadeExtra ?? fallbackMotion
      bind = device.createBindGroup({ layout: viewLayout, entries: [{ binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: { buffer: activeMarch.globals } }, { binding: 2, resource: { buffer: windows } }, { binding: 3, resource: depth }, { binding: 4, resource: activeMarch.screen.view }, { binding: 5, resource: { buffer: lockerTable } }, { binding: 6, resource: { buffer: motionBuf } }, { binding: 7, resource: aerial }, { binding: 8, resource: aerialSampler }, { binding: 9, resource: look }, { binding: 10, resource: activeMarch.skyViewSampler }] })
      viewBinds.set(depth, bind)
    }
    let neonCount = 0
    if (neonPipeline && activeMarch.lights > 0 && activeMarch.neonLights.length > 0) {
      const list = activeMarch.neonLights
      for (let i = 0; i < list.length && neonCount < NEON_LIGHTS; i++) {
        const nl = list[i]
        if (nl.span <= 0 || nl.range <= 0) continue
        const o = neonCount * 6, r = nl.range
        let x0 = nl.from[0] - r, y0 = nl.from[1] - r, z0 = nl.from[2] - r
        let x1 = nl.from[0] + r, y1 = nl.from[1] + nl.span + r, z1 = nl.from[2] + r
        if (nl.topPower > 0) {
          const rt = r * 0.67
          x0 = Math.min(x0, nl.top[0] - rt); y0 = Math.min(y0, nl.top[1] - rt); z0 = Math.min(z0, nl.top[2] - rt)
          x1 = Math.max(x1, nl.top[0] + rt); y1 = Math.max(y1, nl.top[1] + rt); z1 = Math.max(z1, nl.top[2] + rt)
        }
        neonBoxes[o] = x0; neonBoxes[o + 1] = y0; neonBoxes[o + 2] = z0
        neonBoxes[o + 3] = x1; neonBoxes[o + 4] = y1; neonBoxes[o + 5] = z1
        neonCount++
      }
    }
    const canOpaque = Boolean(!clear && !wedge && !exact && opaquePipeline && depthSeedPipe)
    const rawCutReach = wedge ? near : reach
    const cutReach = farCutReach(rawCutReach)
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i], o = i * 6
      editBoxes[o] = e[0]; editBoxes[o + 1] = e[1]; editBoxes[o + 2] = e[2]
      editBoxes[o + 3] = e[3]; editBoxes[o + 4] = e[4]; editBoxes[o + 5] = e[5]
    }
    const dv = drawView
    dv.ex = ex; dv.ey = ey; dv.ez = ez; dv.cutReach = cutReach; dv.inv10Focal = self.detail / (10 * focal); dv.exact = exact; dv.furthCells = furthCells; dv.neonCount = neonCount; dv.changedTurn = changedTurn
    // A 500 m section can contain the eye. Its near corner would opt the entire section into
    // full detail even though ours() rejects faces closer than 90% of the inner handover.
    // On Min apply that bound up to the base band's threshold. Keep every landmark, the
    // landing cut and exact views at their original detail.
    dv.minFaceMetres = activeMarch.fastShade && !onCut && !exact
      ? Math.min(bands[0] ?? 0, 0.9 * cutReach * dv.inv10Focal) : 0
    dv.opaqueReach = canOpaque ? reach * 1.15 : Infinity
    dv.nowSec = uBuf[31]
    dv.editCount = edits.length
    draws.prepare(tiles, dv)
    // (Through a portal, in the landing's cut and for the picture tools it is drawn whole, as it always was.)
    const pipes = canOpaque && !clearPortalMask && self.culls && cull ? shownPipes?.[colours.length === 2 ? 1 : 0] : null
    const tested = Boolean(pipes && cull && cull.test(encoder, depth, sz, allocSz, draws.lists(), blockBuf, blockStride, 0.9 * cutReach))
    if (!clear) stats.cull = tested ? 'on' : !pages || !self.culls ? 'off' : !shownPipes ? 'pipelines not made' : !pipes ? `drawn whole${clearPortalMask ? ' through a portal' : exact ? ' at the landing' : ''}` : cull!.stats.refused
    const out = encoder.beginRenderPass({
      label: 'far',
      colorAttachments: colours.map((view, idx) => ({
        view,
        loadOp: clear || (clearPortalMask && idx === 1) ? 'clear' as const : 'load' as const,
        storeOp: 'store' as const,
        clearValue: clearPortalMask && idx === 1 ? [1, 1, 1, 1] : [0, 0, 0, 0],
      })),
      depthStencilAttachment: { view: ownDepth(allocSz), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
    })
    out.setViewport(0, 0, sz[0], sz[1], 0, 1)
    out.setScissorRect(0, 0, sz[0], sz[1])
    out.setBindGroup(0, bind)
    // Issue zero-discard opaque draws BEFORE boundary draws so Apple TBDR HSR populates tile depth first (#1181).
    if (tested && cull && pipes) {
      if (cull.has('opaque')) {
        out.setPipeline(depthSeedPipe!)
        cull.issueSeed(out)
        out.setPipeline(pipes.opaque)
        cull.issue(out, 'opaque')
      }
      if (cull.has('draw')) {
        out.setPipeline(pipes.boundary)
        cull.issue(out, 'draw')
        out.setPipeline(pipes.picture)
        cull.issue(out, 'draw')
      }
      if (cull.has('neon')) {
        out.setPipeline(pipes.neon)
        cull.issue(out, 'neon')
      }
    } else if (canOpaque && draws.opaqueDraws > 0) {
      out.setPipeline(depthSeedPipe!)
      out.draw(3)
      out.setPipeline(opaquePipeline!)
      draws.issueOpaque(out, blockBind, blockStride)
    }
    // Split boundary sections into cheap depth-only prepass (ours() + discard, writeMask: 0) followed by
    // zero-discard depthCompare == 'equal' colour pass so shadeFar runs once per frontmost surviving pixel (#1181).
    if (!tested && draws.boundaryDraws > 0) {
      if (boundaryDepthPipe) {
        out.setPipeline(boundaryDepthPipe)
        draws.issueBoundary(out, blockBind, blockStride)
      }
      out.setPipeline(pipeline)
      draws.issueBoundary(out, blockBind, blockStride)
    }
    if (!tested && draws.neonDraws > 0) {
      out.setPipeline(neonPipeline!)
      draws.issueNeon(out, blockBind, blockStride)
    }
    const horizonPipeForView = clearPortalMask
      ? (colours.length === 3 ? horizonPortalVelPipe : horizonPortalPipe)
      : (colours.length === 2 ? horizonVelPipe : horizonPipe)
    drewHorizon = false
    if (!clear && !activeMarch.under && horizonMesh && horizonPipeForView) {
      out.setPipeline(horizonPipeForView)
      out.setVertexBuffer(0, horizonMesh.vertex)
      out.setIndexBuffer(horizonMesh.index, 'uint16')
      out.drawIndexed(horizonMesh.indexCount)
      drewHorizon = true
    }
    out.end()
    stats.faces = draws.faces; stats.sections = draws.sections; stats.tiles = draws.drawn
  }
  self.warmDraw = (encoder, ctx) => {
    const activeMarch = getMarch()
    const motionBuf = (activeMarch as { shadeExtra?: GPUBuffer }).shadeExtra ?? fallbackMotion
    const tmpViewBind = device.createBindGroup({
      layout: viewLayout,
      entries: [
        { binding: 0, resource: { buffer: uniforms } },
        { binding: 1, resource: { buffer: activeMarch.globals } },
        { binding: 2, resource: { buffer: windows } },
        { binding: 3, resource: ctx.depthView },
        { binding: 4, resource: activeMarch.screen.view },
        { binding: 5, resource: { buffer: lockerTable } },
        { binding: 6, resource: { buffer: motionBuf } },
        { binding: 7, resource: activeMarch.aerialView },
        { binding: 8, resource: aerialSampler },
        { binding: 9, resource: activeMarch.skyView },
        { binding: 10, resource: activeMarch.skyViewSampler },
      ],
    })
    const tmpBlockBuf = device.createBuffer({ label: 'warmup-far-block', size: 64, usage: GPUBufferUsage.UNIFORM })
    const tmpFaceBuf = device.createBuffer({ label: 'warmup-far-face', size: 20, usage: GPUBufferUsage.VERTEX })
    const tmpOwnDepth = device.createTexture({ label: 'warmup-far-depth', size: [Math.max(1, ctx.width), Math.max(1, ctx.height)], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
    ctx.deferDestroy(tmpBlockBuf)
    ctx.deferDestroy(tmpFaceBuf)
    ctx.deferDestroy(tmpOwnDepth)
    const tmpBlockBind = device.createBindGroup({
      layout: blockLayout,
      entries: [{ binding: 0, resource: { buffer: tmpBlockBuf, offset: 0, size: 64 } }],
    })
    const tmpOwnDepthView = tmpOwnDepth.createView()
    const runMode = (
      label: string,
      colorAttachments: GPURenderPassColorAttachment[],
      pSeed: GPURenderPipeline,
      pOpaque: GPURenderPipeline,
      pBound: GPURenderPipeline,
      pPic: GPURenderPipeline,
      pHorizon: GPURenderPipeline | null,
    ) => {
      const pass = encoder.beginRenderPass({
        label,
        colorAttachments,
        depthStencilAttachment: { view: tmpOwnDepthView, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
      })
      pass.setBindGroup(0, tmpViewBind)
      pass.setPipeline(pSeed)
      pass.draw(3)
      pass.setBindGroup(1, tmpBlockBind, [0])
      pass.setVertexBuffer(0, tmpFaceBuf)
      pass.setPipeline(pOpaque)
      pass.draw(4, 1)
      pass.setPipeline(pBound)
      pass.draw(4, 1)
      pass.setPipeline(pPic)
      pass.draw(4, 1)
      if (horizonMesh && pHorizon) {
        pass.setPipeline(pHorizon)
        pass.setVertexBuffer(0, horizonMesh.vertex)
        pass.setIndexBuffer(horizonMesh.index, 'uint16')
        pass.drawIndexed(3)
      }
      pass.end()
    }
    runMode(
      'warmup-far-vel',
      [
        { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
        { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
      ],
      seedVelPipe, pictureOpaqueVel, boundaryDepthVel, pictureVel, horizonVelPipe,
    )
    runMode(
      'warmup-far',
      [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
      seedPipe, pictureOpaque, boundaryDepth, picture, horizonPipe,
    )
    return true
  }
  return self
}

/** The same frustum and projected area for the live planner and headless drive. */
export function farVisibility() {
  /** Precomputed 4 side frustum plane normals for the current frame (zero per-tile allocations). */
  const planes = new Float64Array(12)
  const setPlanes = (view: View, aspect: number) => {
    const tx = view.tanHalf * aspect * 1.05, ty = view.tanHalf * 1.05
    const f0 = view.forward[0], f1 = view.forward[1], f2 = view.forward[2]
    const r0 = view.right[0], r1 = view.right[1], r2 = view.right[2]
    const u0 = view.up[0], u1 = view.up[1], u2 = view.up[2]
    planes[0] = f0 * tx - r0; planes[1] = f1 * tx - r1; planes[2] = f2 * tx - r2
    planes[3] = f0 * tx + r0; planes[4] = f1 * tx + r1; planes[5] = f2 * tx + r2
    planes[6] = f0 * ty - u0; planes[7] = f1 * ty - u1; planes[8] = f2 * ty - u2
    planes[9] = f0 * ty + u0; planes[10] = f1 * ty + u1; planes[11] = f2 * ty + u2
  }
  /** Whether an AABB is anywhere in the precomputed view frustum (zero allocations). */
  const inView = (ex: number, ey: number, ez: number, lo: readonly number[], hi: readonly number[]) => {
    const l0 = lo[0] - ex, l1 = lo[1] - ey, l2 = lo[2] - ez
    const h0 = hi[0] - ex, h1 = hi[1] - ey, h2 = hi[2] - ez
    for (let k = 0; k < 12; k += 3) {
      const nx = planes[k], ny = planes[k + 1], nz = planes[k + 2]
      if (nx * (nx > 0 ? h0 : l0) + ny * (ny > 0 ? h1 : l1) + nz * (nz > 0 ? h2 : l2) < 0) return false
    }
    return true
  }
  /**
   * How much of the screen a box covers, 0 to 1: the rectangle round its corners as the eye sees them, cut to the
   * screen. A box the eye is in or beside counts as the whole screen.
   */
  const coverage = (view: View, aspect: number, lo: readonly number[], hi: readonly number[]) => {
    const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
    const f0 = view.forward[0], f1 = view.forward[1], f2 = view.forward[2]
    const r0 = view.right[0], r1 = view.right[1], r2 = view.right[2]
    const u0 = view.up[0], u1 = view.up[1], u2 = view.up[2]
    const invTx = 1 / (view.tanHalf * aspect), invTy = 1 / view.tanHalf
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    for (let ix = 0; ix < 2; ix++) {
      const dx = (ix ? hi[0] : lo[0]) - ex
      for (let iy = 0; iy < 2; iy++) {
        const dy = (iy ? hi[1] : lo[1]) - ey
        for (let iz = 0; iz < 2; iz++) {
          const dz = (iz ? hi[2] : lo[2]) - ez
          const along = dx * f0 + dy * f1 + dz * f2
          if (along < 10) return 1
          const inv = 1 / along
          const sx = (dx * r0 + dy * r1 + dz * r2) * inv * invTx
          const sy = (dx * u0 + dy * u1 + dz * u2) * inv * invTy
          if (sx < x0) x0 = sx; if (sx > x1) x1 = sx
          if (sy < y0) y0 = sy; if (sy > y1) y1 = sy
        }
      }
    }
    return (Math.max(0, Math.min(1, x1) - Math.max(-1, x0)) * Math.max(0, Math.min(1, y1) - Math.max(-1, y0))) / 4
  }
  return { planes, setPlanes, inView, coverage }
}
