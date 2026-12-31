// The stage keeps one live voxel model per adopted element, and draws only what changed.
// At rest nothing runs: no frame loop, no timers.

import { Model } from './model.ts';
import { lookOf, lightOf } from './look.ts';
import { Spring, assemble, crumble, surfaceCourses, settle, reducedMotion } from './motion.ts';
import { listeners } from '../components/util.ts';
import type { Frame } from '../../../blocks/pass.ts';
import type { On } from '../components/util.ts';
import type { Look, PartDrawing } from './look.ts';
import type { Theme } from './materials.ts';
import type { Part } from './model.ts';
import type { EffectName, PlayOptions, SurfaceEffect } from './motion.ts';

/** What takes back what `bind` or `plain` did. */
export type Undo = () => void;

/**
 * A part: which elements it is for, how they are drawn, and what they do. E is its element. S is what it keeps in
 * `live.state` between its functions; a field that is read before anything sets it is optional.
 */
export interface PartDefinition<E extends HTMLElement = HTMLElement, S extends object = object> extends PartDrawing<E, S> {
  name: string;
  selector: string;
  /** Its key works by being held or tapped, not by staying down (components/lamp-key.ts). */
  momentary?: boolean;
  /** Whether this element gets voxels, for a part with `build`. Left out: it does. */
  draws?(el: E): boolean;
  /** The element that holds the canvas. Left out: the element itself. */
  canvasHost?(el: E): HTMLElement;
  /**
   * Give the element its behaviour, once; returns what takes it back. It runs before the first `build`, so there is no
   * `live.model` yet. A part, or an element, without voxels gets a Binding here, which has only el, def, stage and state.
   */
  bind?(live: Live<E, S>): Undo | null | undefined | void;
  /** Its behaviour where the page has no voxels. What `on` hears is dropped for it; it may return more to take back. */
  plain?(el: E, on: On): Undo | null | undefined | void;
  /** index.ts refresh() was called on an element of this part that is not drawn. */
  refresh?(binding: Binding<E, S>): void;
}

/** What the kit keeps for an element that has a part's behaviour and no voxels. `Stage.add` returns it. */
export interface Binding<E extends HTMLElement = HTMLElement, S extends object = object> {
  el: E;
  def: PartDefinition<E, S>;
  stage: Stage;
  state: S;
  unbind?: Undo | null | void;
}

type Unread<F> = F extends (...args: infer A) => infer R ? (...args: { [I in keyof A]: never }) => R : F;
/** Any part's definition, whatever its element and its state: to keep it and pass it on, not to call it. */
export type AnyPart = { [K in keyof PartDefinition]: Unread<PartDefinition[K]> };

/** What the stage draws with. index.ts use() says what each of these is for. */
export interface KitRenderer {
  ownsCanvas?: boolean;
  /** False: it could not draw this time, and is asked again. */
  draw(frame: Frame, target: HTMLCanvasElement | CanvasRenderingContext2D): boolean;
  onrestore?: () => void;
  onfail?: () => void;
}

/** Words that move with a face. */
export interface Label {
  node: HTMLElement;
  /** How high its face stands now, in voxels. */
  z: () => number;
  /** The transform it was last given. */
  last?: string;
  /** How far it is moved, in CSS px, with the nudge in it; and the nudge that puts it on whole pixels. */
  ax?: number;
  ay?: number;
  nx?: number;
  ny?: number;
}

/** What `live.play` acts on: a part or its name, several, or nothing for all of them. */
export type PlayParts = string | Part | readonly (string | Part)[] | null;

/** A run of `live.play`: its parts, and what to tell its caller, true if it landed and false if it was cut short. */
interface Waiter { list: Part[]; resolve: (landed: boolean) => void }

const MAX_CANVAS = 8192;

export const SHEAR = [0.5, 0.5]; // screen shift per voxel of height: right, down

const IDENTITY = [0, 0, 0, 1];

/** One element in voxels: its model, its springs and what it was last drawn with. */
export class Live<E extends HTMLElement = HTMLElement, S extends object = object> {
  declare el: E;
  declare def: PartDefinition<E, S>;
  declare stage: Stage;
  /** Springs by name: spring() makes one, and the stage steps them. */
  declare springs: Record<string, Spring>;
  declare labels: Label[];
  /** The part's own, kept when the model is built again. It starts empty. */
  declare state: S;
  /** On the screen, or near it. */
  declare visible: boolean;
  /** To be drawn again. */
  declare dirty: boolean;
  declare needsRetint: boolean;
  declare fxCount: number;
  /** Goes up each time the colours change and the shape does not. */
  declare tintRevision: number;
  declare canvas: HTMLCanvasElement;
  declare ctx: CanvasRenderingContext2D | null;
  declare unbind: Undo | null | undefined | void;
  declare destroyed?: boolean;

  // Read from the page by rebuild().
  /** CSS px a voxel. */
  declare vx: number;
  declare theme: Theme;
  declare look: Look;
  /** The definition with what the look draws in its own way. */
  declare form: PartDefinition<E, S>;
  /** The element's size, in CSS px and in whole voxels. */
  declare cssW: number;
  declare cssH: number;
  declare W: number;
  declare H: number;
  declare pad: number;

  // For `build` to set.
  /** How high the face with the words stands at rest, in voxels. */
  declare faceZ: number;
  /** The hole in the surface, [x0, y0, x1, y1] in voxels (light.ts hole). */
  declare well: number[] | null;
  // For the part to turn its own light up and down; left out, its definition's.
  declare glowStrength?: number;
  declare glowRadius?: number;
  /** A list has a rebuild on its way (components/list.ts). */
  declare building?: boolean;

  /** Missing only while `bind` runs, which is before the first build. */
  declare model: Model;
  /** The surface that is being built or taken apart. */
  declare surface?: SurfaceEffect | null;
  /** Missing until the first build. */
  declare waiters?: Waiter[];

  // What the renderer is given: see Frame.
  declare capacity: number;
  declare pos: Float32Array<ArrayBuffer>;
  declare col: Float32Array<ArrayBuffer>;
  declare ao: Uint32Array<ArrayBuffer>;
  declare normals: Int8Array<ArrayBuffer> | null;
  declare glows: boolean;
  declare wpx: number;
  declare hpx: number;
  declare s: number;
  declare ox: number;
  declare oy: number;
  declare bounds: number[];
  /** Where the canvas lies from the element's corner, in CSS px, and the nudge that puts it on whole pixels. */
  declare base: number;
  declare nudge: [number, number];

  constructor(el: E, def: PartDefinition<E, S>, stage: Stage) {
    this.el = el; this.def = def; this.stage = stage;
    this.springs = {};
    this.labels = []; // [{ node, z: () => number }]
    this.state = {} as S; // empty until the part fills it: see PartDefinition
    this.visible = true;
    this.dirty = true;
    this.needsRetint = false;
    this.fxCount = 0;
    this.tintRevision = 0;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'vx-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    // A renderer that owns the canvases (ownsCanvas) draws straight into each part's canvas with
    // its own context, so the kit must not take one: a canvas has only one kind of context.
    // Otherwise the renderer draws elsewhere and copies the picture into this 2D context.
    this.ctx = stage.renderer.ownsCanvas ? null : this.canvas.getContext('2d');
    (def.canvasHost ? def.canvasHost(el) : el).prepend(this.canvas);
    el.setAttribute('data-vx-live', '');
    this.unbind = def.bind ? def.bind(this) : null;
    this.rebuild();
  }

  /** Read the element's size and theme, and build the model again. Returns the surface it cut short, for `resume`. */
  rebuild(): SurfaceEffect | null | undefined {
    this.needsRetint = false;
    const el = this.el, def = this.def;
    const cs = getComputedStyle(el);
    this.vx = parseFloat(cs.getPropertyValue('--vx')) || 4;
    this.theme = cs.getPropertyValue('--vx-theme').trim() === 'night' ? 'night' : 'day';
    // the look it stands in, and that look's own model for this part, if it has one
    this.look = lookOf(cs);
    const other = this.look.parts[def.name];
    this.form = other ? { ...def, ...other } : def;
    const w = el.offsetWidth, h = el.offsetHeight;
    this.cssW = w; this.cssH = h;
    this.W = Math.max(1, Math.floor(w / this.vx + 0.01));
    this.H = Math.max(1, Math.floor(h / this.vx + 0.01));
    this.pad = this.form.pad ?? 6;
    this.faceZ = 0;
    this.well = null;
    const previousSurface = this.surface;
    this.stopMotion();
    this.model = new Model();
    for (const l of this.labels) { l.node.style.transform = ''; l.last = undefined; } // a label's nudge belongs to the model it was on
    this.labels.length = 0;
    this.form.build!(this, this.model); // Stage.add makes a Live only for a part that has it
    // how proud the face stands, for the stylesheet (a live key's focus ring frames its body)
    el.style.setProperty('--vx-face-z', String(this.faceZ));
    this.model.bake(this.theme, this.look);
    let n = 0, glows = false;
    for (const p of this.model.parts) { n += p.count; for (let i = 0; i < p.count; i++) if (p.col[i * 4 + 3] > 0) { glows = true; break; } }
    this.normals = this.model.parts.some((p) => p.normals) ? new Int8Array(n * 4) : null;
    this.capacity = n;
    this.pos = new Float32Array(n * 8);
    this.col = new Float32Array(n * 4);
    this.ao = new Uint32Array(n * 2);
    this.glows = glows;
    this.layout();
    this.form.pose?.(this);
    this.invalidate();
    return previousSurface;
  }

  /** Take the theme and the look from the page again. */
  retint(): SurfaceEffect | null | undefined {
    this.needsRetint = false;
    const cs = getComputedStyle(this.el);
    const theme = cs.getPropertyValue('--vx-theme').trim() === 'night' ? 'night' : 'day';
    if (lookOf(cs) !== this.look) return this.rebuild(); // another look is another shape
    if (theme === this.theme) return;
    this.theme = theme;
    this.recolor();
  }

  /** Colour it again in its look, whose colours have changed. */
  recolor(): void {
    this.tintRevision++;
    this.model.tint(this.theme, this.look);
    this.glows = this.model.parts.some((p) => p.col.some((channel, i) => i % 4 === 3 && channel > 0));
    this.invalidate();
  }

  layout(): void {
    const padPx = this.pad * this.vx;
    const cw = this.cssW + padPx * 2, ch = this.cssH + padPx * 2;
    // A canvas may be no larger than the smallest texture every GPU must allow (8192 px a side).
    // A part bigger than that at this screen's density (a long code block, a long list, on a
    // phone at 3x) is drawn at a lower one, a whole number of pixels a voxel: softer, never
    // missing. (Past 32768 CSS px, one pixel a voxel is still too many; no page has needed it.)
    // A part inside a CSS zoom (the game's HUD scale) is drawn that much larger on the screen: its pixels follow.
    const zoom = this.el.currentCSSZoom > 0 ? this.el.currentCSSZoom : 1;
    let dpr = Math.max(1, (window.devicePixelRatio || 1) * zoom);
    const most = Math.max(cw, ch);
    if (most * dpr > MAX_CANVAS) dpr = Math.max(1, Math.floor(this.vx * MAX_CANVAS / most)) / this.vx;
    // On a screen past two pixels a CSS pixel (a phone at 3x), nor does it hold more pixels than
    // the window has at two: a part past that (a panel that fills the screen) is drawn at a lower
    // density the same way, never under two. Each pixel is drawn through four samples of colour
    // and of depth, so the Settings panel at 1280 x 2304 px took 100 MB of the GPU's memory the
    // moment it opened. (A window with no size yet says nothing, and nothing is lowered.)
    const room = window.innerWidth * window.innerHeight * 4;
    if (dpr > 2 && room > 0 && cw * ch * dpr * dpr > room) dpr = Math.min(dpr, Math.max(2, Math.floor(this.vx * Math.sqrt(room / (cw * ch))) / this.vx));
    const c = this.canvas;
    this.wpx = Math.round(cw * dpr); this.hpx = Math.round(ch * dpr);
    if (c.width !== this.wpx) c.width = this.wpx;
    if (c.height !== this.hpx) c.height = this.hpx;
    c.style.width = cw + 'px'; c.style.height = ch + 'px';
    this.base = -padPx;
    this.nudge ??= [0, 0];
    c.style.left = this.base + this.nudge[0] + 'px'; c.style.top = this.base + this.nudge[1] + 'px';
    this.stage.resnapSoon();
    this.s = this.vx * dpr;
    // The face that carries the label sits exactly on the element's box when at rest.
    const lift = this.faceZ;
    const remX = (this.cssW - this.W * this.vx) / 2, remY = (this.cssH - this.H * this.vx) / 2;
    this.ox = Math.round((padPx + remX - lift * SHEAR[0] * this.vx) * dpr);
    this.oy = Math.round((padPx + remY - lift * SHEAR[1] * this.vx) * dpr);
    this.bounds = [-this.pad - lift, -this.pad - lift, this.W + this.pad + lift, this.H + this.pad + lift];
  }

  /** The spring of that name, made at x if it is not there yet. */
  spring(name: string, x = 0, k = 170, c = 26): Spring {
    return (this.springs[name] ??= new Spring(x, k, c));
  }

  /** Keep a DOM node glued to a face: it shifts with the face's height above its rest height. */
  label(node: HTMLElement | null | undefined, z: () => number): void {
    if (node) this.labels.push({ node, z });
  }

  /** Run a per-voxel effect on one part, or all. Returns a promise that resolves when it ends. */
  play(effect: EffectName, parts?: PlayParts, opts: PlayOptions = {}): Promise<boolean> {
    // An empty array literal takes nothing in, for the compiler; what it takes in here are names and parts.
    const list = parts ? [].concat(parts as never).map((p: string | Part) => (typeof p === 'string' ? this.model.byName[p] : p)).filter(Boolean) : this.model.parts;
    // every part builds on one grid of bricks, so the whole thing rises as one
    let top = 1;
    for (const p of this.model.parts) for (let i = 0; i < p.count; i++) top = Math.max(top, p.rest[i * 3 + 2] + 0.5);
    const shared = { W: this.W, H: this.H, top, ...opts };
    const out = effect === 'crumble' || effect === 'lower', still = reducedMotion();
    const surface = opts.surface ?? this.form.surface;
    const prior = this.surface ?? opts.resume;
    const contactInk = opts.contact && prior ? Number(this.el.style.getPropertyValue('--vx-surface-ink')) : undefined;
    this.clearSurface();
    // Resolve superseded runs now. Their callers can distinguish cancellation from landing.
    this.waiters = (this.waiters ?? []).filter((waiter) => {
      if (!waiter.list.some((part) => list.includes(part))) return true;
      waiter.resolve(false);
      return false;
    });
    for (const p of list) {
      if (surface) {
        let contactPose: Float32Array<ArrayBuffer> | undefined;
        if (!still && opts.contact && out && prior?.kind === 'assemble' && p.fx) {
          contactPose = new Float32Array(p.count * 8);
          p.fx.write(contactPose, 0, p);
        }
        p.fx = surfaceCourses(p, { duration: 0.3, ...shared, out, still, contactPose,
          rim: surface === 'rim', previousRelease: prior?.release, start: prior?.progress ?? (out ? 1 : 0),
          from: contactPose ? opts.from! : prior?.from ?? opts.from ?? [0, this.H] });
      } else if (still) p.fx = settle(p, { out });
      else p.fx = (out ? crumble : assemble)(p, shared);
      p.hidden = false;
    }
    if (surface && list.length) {
      this.surface = list[0].fx as SurfaceEffect; // the loop has just given it one
      if (contactInk !== undefined) this.surface.contactInk = contactInk;
      this.el.dataset.vxSurface = still ? 'still' : surface;
      this.paintSurface();
    }
    this.invalidate();
    if (!list.length) return Promise.resolve(true);
    return new Promise(resolve => this.waiters!.push({ list, resolve })); // set above
  }

  /** Tell the stylesheet how much of the surface stands. Only for one that has a surface in motion. */
  paintSurface(): void {
    const { progress, still, rim, release } = this.surface!; // both callers have looked
    const alpha = still ? progress : rim && release ? Math.min(1, progress * 2) : 1;
    const reveal = release ? (progress - 0.9) / 0.1 : (progress - 0.78) / 0.18;
    let ink = still || rim ? alpha : Math.max(0, Math.min(1, reveal));
    if (!still && this.surface!.contactInk !== undefined) {
      ink = this.surface!.contactInk * Math.max(0, 1 - this.surface!.t / Math.min(.10, this.surface!.end));
    }
    // setProperty turns a number into words by itself; its type asks for the words.
    this.el.style.setProperty('--vx-surface-alpha', alpha as unknown as string);
    this.el.style.setProperty('--vx-surface-ink', ink as unknown as string); // as above
  }

  /** Drop every effect. What waited for one hears that it did not land. */
  stopMotion(): void {
    this.clearSurface();
    for (const part of this.model?.parts ?? []) part.fx = null;
    for (const waiter of this.waiters ?? []) waiter.resolve(false);
    this.waiters = [];
  }

  clearSurface(): void {
    if (!this.surface) return;
    this.surface = null;
    delete this.el.dataset.vxSurface;
    this.el.style.removeProperty('--vx-surface-alpha');
    this.el.style.removeProperty('--vx-surface-ink');
  }

  /** Ask for a drawing. */
  invalidate(): void {
    if (this.destroyed) return;
    this.dirty = true;
    this.stage.wake(this);
  }

  /** One step of time. Returns true if this needs another frame. */
  step(dt: number): boolean {
    let moving = false;
    for (const spring of Object.values(this.springs)) {
      if (!spring.moving) continue;
      this.dirty = true; // draw the exact resting pose on the step which snaps to target
      if (spring.step(dt)) moving = true;
    }
    for (const p of this.model.parts) {
      if (!p.fx) continue;
      p.fx.t += dt;
      if (p.fx.t >= p.fx.end && (!this.visible || p.hidden || !p.count)) {
        // draw() skips hidden geometry, including a menu's inactive selection mark.
        if (p.fx.kind === 'crumble') p.hidden = true;
        p.fx = null;
        this.dirty = true;
        this.settled(p);
      } else moving = true;
    }
    if (this.form.step && this.form.step(this, dt)) moving = true;
    if (moving) this.dirty = true;
    return moving;
  }

  draw(): void {
    if (!this.dirty || !this.visible) return;
    this.form.pose?.(this);
    const pos = this.pos, col = this.col, ao = this.ao;
    let o = 0, n = 0;
    for (const p of this.model.parts) {
      if (p.hidden || !p.count) continue;
      const cnt = p.count;
      if (p.fx) {
        const done = p.fx.write(pos, o, p);
        if (done) {
          const kind = p.fx.kind;
          p.fx = null;
          if (kind === 'crumble') p.hidden = true;
          this.settled(p);
          if (p.hidden) continue; // nothing left to draw
          this.writeRest(p, o);
        }
      } else this.writeRest(p, o);
      if (this.normals) {
        if (p.normals) this.normals.set(p.normals, n * 4);
        else this.normals.fill(0, n * 4, (n + cnt) * 4);
      }
      col.set(p.col, n * 4);
      ao.set(p.ao, n * 2);
      o += cnt * 8; n += cnt;
    }
    const ok = this.stage.renderer.draw({
      pos, col, ao, normals: this.normals, count: n, wpx: this.wpx, hpx: this.hpx, ox: this.ox, oy: this.oy, s: this.s,
      bounds: this.bounds, light: lightOf(this.look, this.theme), shear: SHEAR, glows: this.glows,
      soft: this.form.soft, groundSoft: this.look.groundSoft, surfaceBytes: !!this.look.finishes,
      // a part may turn its own light up and down as it is used (live.glowStrength, live.glowRadius)
      glowRadius: this.glowRadius ?? this.form.glowRadius, glowStrength: this.glowStrength ?? this.form.glowStrength,
      well: this.well, groundShadow: this.well ? 0 : 1,
    }, this.ctx ?? this.canvas);
    if (ok && this.surface) {
      this.paintSurface();
      if (this.surface.t >= this.surface.end && this.surface.kind !== 'crumble') this.clearSurface();
    }
    // labels follow their faces
    const k = this.vx;
    for (const l of this.labels) {
      const dz = l.z() - this.faceZ;
      const tx = dz * SHEAR[0] * k, ty = dz * SHEAR[1] * k;
      // plus the nudge that puts the words on whole pixels (see Stage.resnap)
      l.ax = tx + (l.nx ?? 0); l.ay = ty + (l.ny ?? 0);
      const t = Math.abs(l.ax) < 0.01 && Math.abs(l.ay) < 0.01 ? '' : `translate(${l.ax.toFixed(3)}px, ${l.ay.toFixed(3)}px)`;
      if (l.last !== t) { l.node.style.transform = t; l.last = t; }
    }
    if (ok) this.dirty = false;
  }

  writeRest(p: Part, o: number): void {
    const pos = this.pos, rest = p.rest, sc = p.scales;
    // The encoder turns as one solid. Rotate cube centres and their normals about the same axle.
    if (p.axle) {
      const { x, y, angle } = p.axle;
      const c = Math.cos(angle), s = Math.sin(angle);
      const qz = Math.sin(angle / 2), qw = Math.cos(angle / 2);
      for (let i = 0; i < p.count; i++, o += 8) {
        const dx = rest[i * 3] - x, dy = rest[i * 3 + 1] - y;
        pos[o] = x + c * dx - s * dy + p.tx;
        pos[o + 1] = y + s * dx + c * dy + p.ty;
        pos[o + 2] = rest[i * 3 + 2] + p.tz;
        pos[o + 3] = 1;
        pos[o + 4] = pos[o + 5] = 0;
        pos[o + 6] = qz; pos[o + 7] = qw;
      }
      return;
    }
    for (let i = 0; i < p.count; i++, o += 8) {
      pos[o] = rest[i * 3] + p.tx; pos[o + 1] = rest[i * 3 + 1] + p.ty; pos[o + 2] = rest[i * 3 + 2] + p.tz;
      pos[o + 3] = sc ? sc[i] : 1; pos[o + 4] = 0; pos[o + 5] = 0; pos[o + 6] = 0; pos[o + 7] = 1;
    }
  }

  settled(part: Part): void {
    if (!this.waiters) return;
    this.waiters = this.waiters.filter((w) => {
      if (w.list.some((p) => p.fx)) return true;
      w.resolve(true);
      return false;
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.stopMotion();
    this.unbind?.();
    this.canvas.remove();
    this.el.removeAttribute('data-vx-live');
    this.el.removeAttribute('data-vx-cover-legends');
    this.el.style.removeProperty('--vx-face-z');
    for (const l of this.labels) l.node.style.transform = '';
  }
}

export class Stage {
  declare renderer: KitRenderer;
  /** What is in voxels, by element. */
  declare lives: Map<Element, Live>;
  /** What has behaviour and no voxels, by element and definition. */
  declare bindings: WeakMap<Element, Map<PartDefinition, Binding>>;
  /** The shadow roots with parts in them, by host. */
  declare shadowRoots: WeakMap<Element, ShadowRoot>;
  declare removals: MutationObserver;
  /** What moves or waits to be drawn. */
  declare awake: Set<Live>;
  declare raf: number;
  /** When the last frame was, in ms; 0 at rest. */
  declare last: number;
  /** What has another size now; true once the size has held for a frame. */
  declare resizing: Map<Live, boolean>;
  declare resize: ResizeObserver;
  declare resizeFrame?: number;
  declare seen: IntersectionObserver;
  declare dpr: number;
  declare snapping?: number;
  /** Frames are asked for by hand, with advance(). */
  declare manual?: boolean;
  /** The renderer can never draw again. */
  declare onfail?: () => void;

  /**
   * renderer: anything with draw(frame, target). target is the part's 2D context, or, if the
   * renderer says ownsCanvas: true, the part's canvas element itself. It may call its onrestore
   * after losing its context or device, and every part is drawn again; or its onfail if it can
   * never draw again, and every part goes back to plain CSS.
   */
  constructor(renderer: KitRenderer) {
    this.renderer = renderer;
    this.renderer.onrestore = () => { for (const l of this.lives.values()) l.invalidate(); };
    // The renderer calls this when it has lost its device for good. The stage's owner (index.ts)
    // sets onfail and gives every part back to plain CSS, so nothing is left without a face.
    this.renderer.onfail = () => this.onfail?.();
    this.lives = new Map();
    this.bindings = new WeakMap();
    this.shadowRoots = new WeakMap();
    const detached = new Set<Element>();
    let pruning = 0;
    this.removals = new MutationObserver((records) => {
      for (const record of records) for (const node of record.removedNodes) {
        if (node.nodeType !== 1 || (node.isConnected && node.ownerDocument === document)) continue;
        for (const el of this.boundUnder(node as Element)) detached.add(el);
      }
      if (detached.size && !pruning) pruning = setTimeout(() => {
        pruning = 0;
        for (const el of detached) if (!el.isConnected || el.ownerDocument !== document) this.remove(el);
        detached.clear();
      }, 0);
    });
    this.removals.observe(document, { childList: true, subtree: true });
    this.awake = new Set();
    this.raf = 0;
    this.last = 0;
    this.tick = this.tick.bind(this);
    this.resizing = new Map();
    this.resize = new ResizeObserver((entries) => {
      // add() watches only the elements of parts
      for (const e of entries as (ResizeObserverEntry & { target: HTMLElement })[]) {
        const live = this.lives.get(e.target);
        if (!live) continue;
        if (e.target.offsetWidth !== live.cssW || e.target.offsetHeight !== live.cssH) this.resizing.set(live, false);
        else this.resizing.delete(live);
      }
      this.settleSizes();
    });
    this.seen = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const live = this.lives.get(e.target);
        if (!live) continue;
        live.visible = e.isIntersecting;
        if (live.visible && live.needsRetint) live.retint();
        if (live.visible) this.resnapSoon(); // it may have been moved since it was last looked at
        if (live.visible && live.dirty) this.wake(live);
      }
    }, { rootMargin: '200px' });
    this.dpr = window.devicePixelRatio;
    addEventListener('resize', () => {
      this.resnapSoon();
      if (window.devicePixelRatio === this.dpr) return;
      this.dpr = window.devicePixelRatio;
      for (const l of this.lives.values()) { l.layout(); l.invalidate(); }
    });
    // The page says when it changes a CSS zoom its parts sit in (the game's HUD scale, `vx-zoom`): lay them out again.
    addEventListener('vx-zoom', () => { for (const l of this.lives.values()) { l.layout(); l.invalidate(); } this.resnapSoon(); });
    document.fonts?.addEventListener?.('loadingdone', () => this.resnapSoon());
    // text reflowing above a part moves it without resizing it; the page's height gives that away
    if (document.body) new ResizeObserver(() => this.resnapSoon()).observe(document.body);
    const retintLive = (l: Live) => {
      if (l.visible && l.el.isConnected) l.retint();
      else l.needsRetint = true;
    };
    const retintAll = () => { for (const l of this.lives.values()) retintLive(l); };
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', retintAll);
    new MutationObserver((records) => {
      if (!this.lives.size) return;
      let all = false;
      let containers: Set<Element> | null = null;
      let singles: Set<Live> | null = null;
      for (let i = 0; i < records.length; i++) {
        const t = records[i].target as Element; // it hears attributes, which only elements have
        if (t === document.documentElement || t === document.body) { all = true; break; }
        const own = this.lives.get(t);
        if (own) (singles ??= new Set()).add(own);
        if (t.childElementCount > 0) (containers ??= new Set()).add(t);
      }
      if (all) { retintAll(); return; }
      if (containers) {
        for (const l of this.lives.values()) {
          if (singles?.has(l)) { retintLive(l); continue; }
          for (const c of containers) {
            if (c.contains(l.el)) { retintLive(l); break; }
          }
        }
      } else if (singles) {
        for (const l of singles) retintLive(l);
      }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-vx-look', 'class'], subtree: true });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && this.awake.size) this.schedule(); });
  }

  /**
   * Put every part's canvas, and the words on it, on whole device pixels.
   * A page may leave a part on a fraction of a pixel: a gap in rem, a line of text above it, a
   * label before it in a row. Voxels and pixel lettering are sharp only on whole pixels, so each
   * canvas and each label is nudged by the fraction it is off. All reads, then all writes.
   */
  resnap(): void {
    this.snapping = 0;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const off = (v: number) => Math.round(v * dpr) / dpr - v;
    const todo: [Live, number, number, [Label, number, number][]][] = [];
    const range = document.createRange();
    for (const l of this.lives.values()) {
      if (!l.canvas.isConnected || !l.el.offsetParent && getComputedStyle(l.el).position !== 'fixed') continue;
      const c = l.canvas.getBoundingClientRect();
      // where the words themselves start, not their box: a label may be centred in a wider one
      const labels = l.labels.map((b): [Label, number, number] => { range.selectNodeContents(b.node); const r = range.getBoundingClientRect(); return [b, off(r.left - (b.ax ?? 0)), off(r.top - (b.ay ?? 0))]; });
      todo.push([l, off(c.left - l.nudge[0]), off(c.top - l.nudge[1]), labels]);
    }
    for (const [l, nx, ny, labels] of todo) {
      let moved = false;
      if (Math.abs(nx - l.nudge[0]) > 0.005 || Math.abs(ny - l.nudge[1]) > 0.005) {
        l.nudge = [nx, ny];
        l.canvas.style.left = l.base + nx + 'px'; l.canvas.style.top = l.base + ny + 'px';
      }
      for (const [b, x, y] of labels) {
        if (Math.abs(x - (b.nx ?? 0)) <= 0.005 && Math.abs(y - (b.ny ?? 0)) <= 0.005) continue;
        // Put the words there now. A part that is out of sight is not drawn, and its words would
        // otherwise wait off the pixel grid until it is scrolled to.
        const tx = (b.ax ?? 0) - (b.nx ?? 0), ty = (b.ay ?? 0) - (b.ny ?? 0);
        b.nx = x; b.ny = y; b.ax = tx + x; b.ay = ty + y;
        const t = Math.abs(b.ax) < 0.01 && Math.abs(b.ay) < 0.01 ? '' : `translate(${b.ax.toFixed(3)}px, ${b.ay.toFixed(3)}px)`;
        if (b.last !== t) { b.node.style.transform = t; b.last = t; }
        moved = true;
      }
      if (moved) l.invalidate(); // the next draw keeps them there as the face moves
    }
  }

  resnapSoon(): void {
    if (this.snapping) return;
    this.snapping = requestAnimationFrame(() => this.resnap());
  }

  /** Build a part again once its new size has held for a frame. */
  settleSizes(): void {
    if (this.resizeFrame || !this.resizing.size) return;
    this.resizeFrame = requestAnimationFrame(() => {
      this.resizeFrame = 0;
      for (const [live, quiet] of this.resizing) {
        if (!quiet) { this.resizing.set(live, true); continue; }
        this.resizing.delete(live);
        if (live.el.isConnected && (live.el.offsetWidth !== live.cssW || live.el.offsetHeight !== live.cssH)) live.rebuild();
      }
      this.settleSizes();
    });
  }

  /**
   * Give an element its part: voxels, or only behaviour if the part, or the element, has nothing to draw. Returns
   * what it has, the same one if it had it already, or null if the part does nothing for it.
   */
  add(el: HTMLElement, def: PartDefinition): Live | Binding | null {
    // A root may as well be the document or a loose fragment: the test of the loop tells, by nodeType and host.
    for (let root = el.getRootNode() as ShadowRoot; root.nodeType === 11 && root.host && !this.shadowRoots.has(root.host); root = root.host.getRootNode() as ShadowRoot) {
      this.shadowRoots.set(root.host, root);
      this.removals.observe(root, { childList: true, subtree: true });
    }
    if (!def.build || (def.draws && !def.draws(el))) {
      if (!def.bind && !def.plain) return null;
      let bindings = this.bindings.get(el);
      if (!bindings) this.bindings.set(el, bindings = new Map());
      if (bindings.has(def)) return bindings.get(def)!;
      const binding: Binding = { el, def, stage: this, state: {} };
      bindings.set(def, binding);
      if (def.bind) binding.unbind = def.bind(binding as Live); // the part knows it is not drawn: see PartDefinition.bind
      else {
        const on = listeners();
        const undo = def.plain!(el, on); // it has one or the other: tested above
        binding.unbind = () => { if (typeof undo === 'function') undo(); on.done(); };
      }
      return binding;
    }
    if (this.lives.has(el)) return this.lives.get(el)!;
    const live = new Live(el, def, this);
    this.lives.set(el, live);
    this.resize.observe(el, { box: 'border-box' });
    this.seen.observe(el);
    return live;
  }

  /** Give an element back to plain CSS, with no behaviour. */
  remove(el: Element): void {
    const bindings = this.bindings.get(el);
    this.bindings.delete(el);
    if (bindings) for (const binding of bindings.values()) binding.unbind?.();
    const live = this.lives.get(el);
    if (!live) return;
    this.resize.unobserve(el); this.seen.unobserve(el);
    this.awake.delete(live);
    this.resizing.delete(live);
    live.destroy();
    this.lives.delete(el);
  }

  /** Every element from root down that has a part, through shadow roots too. */
  boundUnder(root: ParentNode): Set<Element> {
    const bound = new Set<Element>(root === document ? this.lives.keys() : []);
    const visit = (tree: ParentNode) => {
      // a document or a shadow root may be looked up like an element: it has no part
      for (const el of [tree as Element, ...tree.querySelectorAll('*')]) {
        if (this.lives.has(el) || this.bindings.has(el)) bound.add(el);
        const shadow = this.shadowRoots.get(el);
        if (shadow) visit(shadow);
      }
    };
    visit(root);
    return bound;
  }

  wake(live: Live): void {
    this.awake.add(live);
    this.schedule();
  }

  schedule(): void {
    if (this.manual) return;
    if (!this.raf && !document.hidden) this.raf = requestAnimationFrame(this.tick);
  }

  /** Step time by hand: stage.manual = true, then advance(1 / 60) per frame. For filming and tests. */
  advance(dt: number): void {
    for (const live of [...this.awake]) {
      const moving = live.step(dt);
      live.draw();
      if (!moving && !live.dirty) this.awake.delete(live);
      else if (!live.visible && !moving) this.awake.delete(live);
    }
  }

  tick(now: number): void {
    this.raf = 0;
    const dt = this.last ? Math.min(0.05, (now - this.last) / 1000) : 1 / 60;
    this.last = now;
    for (const live of this.awake) {
      const moving = live.step(dt);
      live.draw();
      if (!moving && !live.dirty) this.awake.delete(live);
      else if (!live.visible && !moving) this.awake.delete(live);
    }
    if (this.awake.size) this.schedule(); else this.last = 0;
  }
}
