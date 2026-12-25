// Street trees that have come down (#2647, Slice A7). The solver says that a surveyed tree fell, by its ID, and which
// body it is (`FELLED` with `TREE`, core/src/bodies/timber.rs). This keeps which trees are down and the body each one
// is; street-trees.ts leaves their standing instances out and draws the same ones where the body is.
//
// It is kept apart from the meshes because it outlives them: a tree may fall before their code has come, in a tile that
// is not held, or while the device is being made again. No imports, so that what hears the solver pays nothing for it.

type V3 = readonly [number, number, number]

/** In `Felled.how`: `what` is the ID of a surveyed tree, and `toward` how high it was parted and how much still stands. */
export const FELL_TREE = 1 << 9
/** The most bodies drawn as trees at once: what the solver lets lie about on a desktop (`lie_about`, timber.rs), and room
 * for those that fall in one step before it takes others away. */
export const MAX_DOWN = 16
/** The most trees remembered as down. Past it the one that fell first is forgotten. */
const MOST = 1024
/** How long after a fall the world is asked whether the tree stands (seconds): its cells may still be on their way out. */
const SETTLED = 1

/** The part of a drawn piece (pieces/types.ts) that a tree is drawn from. */
export interface TreePiece {
  readonly born: { readonly low: V3; readonly com: V3 }
  pos: V3
  rot: readonly [number, number, number, number]
  meshDrawn?: boolean
  cellsCast?: boolean
}
export interface TreeFall {
  readonly id: number
  readonly what: number
  readonly at: V3
  readonly toward: readonly [number, number]
  readonly how: number
}
export interface DownTree {
  readonly id: number
  /** The ground's cell under its stem. */
  readonly foot: V3
  /** Cells over the foot: from where up it came loose, and how much of the stem still stands. */
  readonly cut: number
  stump: number
  /** The body it is, and the piece that body is drawn as. None once it is gone or broken: it is down all the same. */
  body: number
  piece: TreePiece | null
  /** Whether its mesh is drawn on the piece (street-trees.ts). */
  shown: boolean
  since: number
}

const WOOD = 10 // kinds.rs

export class FallenTrees {
  readonly trees = new Map<number, DownTree>()
  /** Changes when what stands or lies does. A body that moves changes nothing here. */
  revision = 0
  /** Called at once with every change, so that no frame shows a tree both standing and lying, or neither. */
  heard: (() => void) | null = null
  private clock = 0
  private askAt = Infinity

  owns(fall: { readonly how: number }): boolean { return (fall.how & FELL_TREE) !== 0 }

  /** Takes the solver's news of a fall. Returns whether it was a tree's, which is then nobody else's. */
  felled(fall: TreeFall, piece: TreePiece | undefined): boolean {
    if (!this.owns(fall)) return false
    const id = fall.what >>> 0, was = this.trees.get(id)
    if (was) this.release(was)
    this.trees.delete(id)
    if (this.trees.size >= MOST) {
      const [first] = this.trees.values()
      this.release(first)
      this.trees.delete(first.id)
    }
    this.trees.set(id, {
      id, foot: fall.at, cut: fall.toward[0], stump: fall.toward[1],
      body: piece ? fall.id : 0, piece: piece ?? null, shown: false, since: this.clock,
    })
    this.changed()
    this.tell()
    return true
  }

  /** Its body was told as born anew (cut, or charred). It is cells until the solver says again that it is a tree. */
  reborn(body: number): void { this.each(body, tree => this.release(tree)) }

  /** Its body has left the world. The mesh goes with it, and the piece is not shown as cells on its way out. */
  gone(body: number): void {
    this.each(body, (tree) => { tree.body = 0; tree.piece = null; tree.shown = false })
  }

  /** The same body is drawn as another piece (the device was made again). */
  rebind(body: number, piece: TreePiece): void {
    this.each(body, (tree) => { tree.piece = piece })
  }

  /** There is nothing to draw their meshes with: their bodies are seen as cells until there is. */
  asCells(): void {
    for (const tree of this.trees.values()) this.show(tree, false)
  }

  /** Every body is gone (the solver's worker was lost, or the world put back). What is down stays so until it is asked. */
  bodiless(): void {
    for (const tree of this.trees.values()) this.release(tree)
    this.changed()
    this.tell()
  }

  /** Another world, or this one begun again: every tree stands. */
  clear(): void {
    for (const tree of this.trees.values()) this.release(tree)
    this.trees.clear()
    this.askAt = Infinity
    this.tell()
  }

  /** Cells of the world changed: trees that are down may stand again, or lose their stumps. */
  changed(): void { this.askAt = Math.min(this.askAt, this.clock + SETTLED) }

  /** Moves on by `dt` seconds, and after a change asks the world's cells whether what is down still is. `kind` is what a
   * cell is made of and `held` whether this core knows the ground there. */
  step(dt: number, kind: (x: number, y: number, z: number) => number, held: (x: number, z: number) => boolean): void {
    this.clock += dt
    if (this.clock < this.askAt) return
    this.askAt = Infinity
    let news = false
    for (const tree of this.trees.values()) {
      const [x, y, z] = tree.foot
      // (Where nobody knows the ground, or the fall is still coming in, it is asked again later.)
      if (this.clock - tree.since < SETTLED || !held(x, z)) { this.askAt = this.clock + SETTLED; continue }
      const wood = (up: number) => {
        for (let d = 0; d < 9; d++) if ((kind(x + d % 3 - 1, y + up, z + Math.floor(d / 3) - 1) & 15) === WOOD) return true
        return false
      }
      if (wood(tree.cut + 2)) {
        this.release(tree)
        this.trees.delete(tree.id)
        news = true
      } else if (tree.stump > 0 && !wood(tree.stump)) {
        let up = 0
        while (up < tree.stump && wood(up + 1)) up++
        tree.stump = up
        news = true
      }
    }
    if (news) this.tell()
  }

  /** Draws a tree's mesh on its piece, or gives the piece back its cells. They cast its shadow either way. */
  show(tree: DownTree, shown: boolean): void {
    tree.shown = shown
    if (!tree.piece) return
    tree.piece.meshDrawn = shown
    tree.piece.cellsCast = shown
  }

  private release(tree: DownTree) {
    this.show(tree, false)
    tree.body = 0
    tree.piece = null
  }

  private each(body: number, act: (tree: DownTree) => void) {
    let any = false
    if (body) for (const tree of this.trees.values()) if (tree.body === body) { act(tree); any = true }
    if (any) this.tell()
  }

  private tell() {
    this.revision++
    this.heard?.()
  }
}

/** The page's own: one world is played at a time. */
export const fallenTrees = new FallenTrees()
