import { rotary } from '../components/rotary.ts';
import { listeners } from '../components/util.ts';

// The pinhole positions and zones are a dBFS scale, independent of the accent lamp.
const VU_FLOOR = -24;
const VU_THRESHOLDS = Array.from({ length: 13 }, (_, i) => VU_FLOOR + i * 2);
const zone = (threshold: number) => threshold >= -2 ? 'vermilion' : threshold >= -8 ? 'amber' : 'emerald';

/** One channel's row of lenses, and what it shows now. */
interface VuChannel {
  row: HTMLDivElement;
  lenses: HTMLSpanElement[];
  /** In dBFS. Not there until the first update. */
  level: number | undefined;
  /** The last lens that is on, or -1. */
  lastLit: number;
}

/** What bindHardwareRange gives for one range input. */
export interface HardwareRange { sync(): void; dispose(): void }

/** Mount two dBFS meters in a dedicated .vx-craft-vu host. Use -Infinity for silence. */
export function mountStereoVu(host: Element): (left: number, right: number) => void {
  const { ownerDocument: doc } = host;
  const channels = ['Left', 'Right'].map((name): VuChannel => {
    const row = doc.createElement('div');
    row.className = 'vx-craft-vu-row';
    row.setAttribute('role', 'meter');
    row.setAttribute('aria-label', name + ' level');
    row.setAttribute('aria-valuemin', String(VU_FLOOR));
    row.setAttribute('aria-valuemax', '0');
    const lenses = VU_THRESHOLDS.map((threshold) => {
      const lens = doc.createElement('span');
      lens.className = 'vx-craft-led';
      lens.setAttribute('aria-hidden', 'true');
      lens.setAttribute('data-vx-zone', zone(threshold));
      row.append(lens);
      return lens;
    });
    return { row, lenses, level: undefined, lastLit: -1 };
  });
  host.replaceChildren(...channels.map(({ row }) => row));
  function update(left: number, right: number) {
    [left, right].forEach((db, i) => {
      const channel = channels[i];
      const level = Number.isFinite(db) ? Math.min(0, db) : -Infinity;
      if (level === channel.level) return;
      channel.level = level;
      channel.row.setAttribute('aria-valuenow', String(Math.max(VU_FLOOR, level)));
      channel.row.setAttribute('aria-valuetext', level < VU_FLOOR ? 'Below −24 dBFS' : `${Math.round(level)} dBFS`);
      const lastLit = Math.max(-1, Math.floor((level - VU_FLOOR) / 2));
      // Update only the lenses that crossed a threshold.
      for (let j = Math.min(lastLit, channel.lastLit) + 1; j <= Math.max(lastLit, channel.lastLit); j++) {
        channel.lenses[j].toggleAttribute('data-on', j <= lastLit);
      }
      channel.lastLit = lastLit;
    });
  }
  update(-Infinity, -Infinity);
  return update;
}

/**
 * Project a real range input onto its .vx-craft-range housing. Call sync after programmatic
 * changes to value or bounds. Native input, focus, keyboard and screen reader behavior stay intact.
 */
export function bindHardwareRange(input: HTMLInputElement): HardwareRange {
  const housing = input.closest<HTMLElement>('.vx-craft-range')!; // the markup this is for always has it
  const segments = [...housing.querySelectorAll('.vx-craft-segments > .vx-craft-led')];
  const sync = () => {
    const min = input.min === '' ? 0 : Number(input.min);
    const max = input.max === '' ? 100 : Number(input.max);
    const fraction = max > min ? Math.max(0, Math.min(1, (input.valueAsNumber - min) / (max - min))) : 0;
    const position = Number.isFinite(fraction) ? fraction : 0;
    housing.style.setProperty('--vx-craft-position', String(position));
    const lit = Math.floor(position * segments.length);
    segments.forEach((segment, i) => segment.toggleAttribute('data-on', i < lit));
  };
  const on = listeners();
  if (housing.classList.contains('vx-craft-dial')) rotary.plain(housing, on, sync);
  else on(input, 'input', sync);
  const form = input.form;
  // Reset dispatches its event before the browser restores default input values, and a
  // microtask can still run first: wait for a new task.
  let pending: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    clearTimeout(pending);
    pending = setTimeout(sync);
  };
  if (form) on(form, 'reset', reset);
  sync();
  return {
    sync,
    dispose() {
      clearTimeout(pending);
      on.done();
    },
  };
}
