/** What `on` can listen to: any event target, or a stand-in whose removeEventListener undoes something else. */
export interface ListenTarget {
  addEventListener(type: string, fn: (e: Event) => void, opts?: ListenOptions): void;
  removeEventListener(type: string, fn: (e: Event) => void, opts?: ListenOptions): void;
}
export type ListenOptions = boolean | AddEventListenerOptions;

/**
 * What `bind` and `plain` listen with: on(target, type, fn). Everything it hears is dropped by one `done()`.
 * The event has its own type where the target is the window, the document or an HTML element and the type is one the
 * browser knows (write a list of types `as const`). Anything else, such as an event of the kit's own, is an Event, or
 * what fn says it takes: on(el, 'vx-change', (e: CustomEvent<{ index: number }>) => …).
 */
export interface On {
  <K extends keyof WindowEventMap>(target: Window, type: K, fn: (e: WindowEventMap[K]) => unknown, opts?: ListenOptions): void;
  <K extends keyof DocumentEventMap>(target: Document, type: K, fn: (e: DocumentEventMap[K]) => unknown, opts?: ListenOptions): void;
  <K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, fn: (e: HTMLElementEventMap[K]) => unknown, opts?: ListenOptions): void;
  <E extends Event = Event>(target: ListenTarget, type: string, fn: (e: E) => unknown, opts?: ListenOptions): void;
  /** Hear a node or its attributes change. */
  watch(target: Node, opts: MutationObserverInit, fn: MutationCallback): void;
  /** Hear a property being set from code: see heed(). */
  heed<E extends HTMLElement>(el: E, prop: keyof E & string, fn: () => void): void;
  /** Drop them all. It needs no `this`, so a part's `bind` can return it. */
  done: () => void;
}

/** Wrap an element's own content in a span the stage can move with a face. */
export function wrapLabel(el: HTMLElement, cls = 'vx-label'): HTMLElement {
  let label = el.querySelector<HTMLElement>(`:scope > .${cls}`);
  if (label) return label;
  label = document.createElement('span');
  label.className = cls;
  for (const n of [...el.childNodes]) if (!(n.nodeType === 1 && (n as Element).classList.contains('vx-canvas'))) label.append(n);
  el.append(label);
  return label;
}

/** Collect listeners so a component can drop them all at once. */
export function listeners(): On {
  const off: (() => void)[] = [];
  // The overloads of On say which event a type brings; the browser is told only that it is one.
  const on = (target: ListenTarget, type: string, fn: (e: never) => unknown, opts?: ListenOptions) => { target.addEventListener(type, fn as EventListener, opts); off.push(() => target.removeEventListener(type, fn as EventListener, opts)); };
  on.watch = (target: Node, opts: MutationObserverInit, fn: MutationCallback) => { const m = new MutationObserver(fn); m.observe(target, opts); off.push(() => m.disconnect()); };
  on.heed = <E extends HTMLElement>(el: E, prop: keyof E & string, fn: () => void) => { off.push(heed(el, prop, fn)); };
  on.done = () => { for (const f of off) f(); };
  return on;
}

/** A control inherits disabled from each enclosing fieldset (except its first legend). */
export function watchFieldsets(el: Element, on: On, sync: () => void): void {
  for (let set: HTMLFieldSetElement | null | undefined = el.closest('fieldset'); set; set = set.parentElement?.closest('fieldset')) {
    on.watch(set, { attributes: true, attributeFilter: ['disabled'] }, sync);
  }
}

export const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

/**
 * Hear a property being set from code (input.value = 3, input.checked = true), which fires no
 * event. Returns an undo. The element keeps working exactly as before; fn runs after each set.
 */
export function heed<E extends HTMLElement>(el: E, prop: keyof E & string, fn: () => void): () => void {
  const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), prop);
  if (!d?.set || Object.hasOwn(el, prop)) return () => {};
  // An element's property that can be set can also be read, so where there is a setter there is a getter.
  Object.defineProperty(el, prop, { configurable: true, enumerable: d.enumerable, get() { return d.get!.call(this); }, set(v) { const was = d.get!.call(this); d.set!.call(this, v); if (d.get!.call(this) !== was) fn(); } });
  return () => { delete (el as Partial<E>)[prop]; }; // this takes off the one defined above; the prototype's stays
}
