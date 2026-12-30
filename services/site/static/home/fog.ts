// The front page's fog (#2288): what a visitor sees of the wait. Three banks lie over the still and thin as the live
// city comes; where the pointer goes they part, the far bank first and the near one after it, and close again behind.
//
// All of it is moved by the compositor. Each bank has a hole cut in it once (home.css `.fog-bank`, a mask that never
// changes); the bank is carried so that its hole lies under the pointer, and what is in it is carried back by as much,
// so the fog itself stands still and only the hole moves. A frame writes six transforms and paints nothing.

/** The fog over the page, for as long as the live city is waited for. */
export interface Veil {
  /** Thins the fog by how far the city has come, 0 to 1. */
  thin(share: number): void;
  /** Lifts the fog off the page. Resolves when it is gone. */
  clear(): Promise<void>;
}

/** How fast each bank's hole follows the pointer (share of the way a second), far to near, and how far it leans away. */
const FOLLOW = [9, 5.5, 3.2], LEAN = [0.006, 0.014, 0.028];
/** Where the holes go while no pointer has been seen: a slow round over the skyline, so a phone's fog opens too. */
const wander = (t: number, w: number, h: number): [x: number, y: number] => [w * (0.56 + 0.3 * Math.sin(t * 0.23)), h * (0.36 + 0.13 * Math.sin(t * 0.37 + 1))];

/** @param root the `.fog` element: its banks, and in each the fog that is carried back (generator/home.ts) */
export function fog(root: HTMLElement): Veil {
  const banks = [...root.children as HTMLCollectionOf<HTMLElement>].map((bank) => ({ bank, held: bank.firstElementChild as HTMLElement, x: 0, y: 0 }));
  let pointer: [x: number, y: number] | null = null, last = performance.now(), asked = 0, share = 0, shown = 0;
  const start = last;
  for (const b of banks) [b.x, b.y] = wander(0, innerWidth, innerHeight);
  const seen = (e: PointerEvent) => { pointer = [e.clientX, e.clientY]; };
  const gone = () => { pointer = null; };
  addEventListener("pointermove", seen, { passive: true });
  addEventListener("pointerdown", seen, { passive: true });
  document.documentElement.addEventListener("pointerleave", gone);
  // A finger that has left the glass leads no more; a mouse stays where it is.
  const up = (e: PointerEvent) => { if (e.pointerType !== "mouse") gone(); };
  addEventListener("pointerup", up, { passive: true });
  addEventListener("pointercancel", up, { passive: true });

  const frame = (now: number) => {
    asked = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000), w = innerWidth, h = innerHeight;
    last = now;
    const [tx, ty] = pointer ?? wander((now - start) / 1000, w, h);
    banks.forEach((b, i) => {
      const k = 1 - Math.exp(-FOLLOW[i] * dt), lean = LEAN[i];
      b.x += (tx - b.x) * k;
      b.y += (ty - b.y) * k;
      // The bank is twice the window each way with its hole in the middle: at the pointer, it still covers the window.
      b.bank.style.transform = `translate3d(${(b.x - w).toFixed(1)}px,${(b.y - h).toFixed(1)}px,0)`;
      b.held.style.transform = `translate3d(${(w - b.x - (b.x - w / 2) * lean).toFixed(1)}px,${(h - b.y - (b.y - h / 2) * lean).toFixed(1)}px,0)`;
    });
    // What has come is told in steps, with one long one (the picture's program being made for this graphics card): the
    // fog thins evenly through them, and a little by itself, so that it never stands still.
    const waited = 0.8 * (1 - Math.exp((start - now) / 7000));
    shown += (Math.max(share, waited) - shown) * (1 - Math.exp(-1.6 * dt));
    // (Never thin enough to be taken for gone: that it goes is how the page says the city is there.)
    root.style.opacity = (1 - 0.45 * shown).toFixed(3);
  };
  asked = requestAnimationFrame(frame);

  let over: Promise<void> | null = null;
  return {
    thin(to) { share = Math.max(share, Math.min(1, to)); },
    /** The city stands: the banks lift, spread and are gone, and nothing of the fog is left running. */
    clear() {
      return over ??= new Promise((done) => {
        const at = root.style.opacity;
        const end = () => {
          cancelAnimationFrame(asked);
          removeEventListener("pointermove", seen);
          removeEventListener("pointerdown", seen);
          removeEventListener("pointerup", up);
          removeEventListener("pointercancel", up);
          document.documentElement.removeEventListener("pointerleave", gone);
          root.remove();
          done();
        };
        share = shown = 0;
        // (The banks go on answering the pointer while they lift: only the whole is animated.)
        const lift = root.animate([{ opacity: at || 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(1.18)" }], { duration: 1500, easing: "cubic-bezier(.45,0,.25,1)", fill: "forwards" });
        lift.finished.then(end, end);
      });
    },
  };
}
