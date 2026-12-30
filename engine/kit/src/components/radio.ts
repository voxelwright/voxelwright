// Radio group. Each choice is a latching push-button with its lamp in its cap, standing in a
// steel collar: the checkbox's button with its corners stepped. The chosen one is latched down,
// level with its collar, and its lamp is on; choosing another lets it up again, as the buttons of
// a radio do, which is where the name is from.
// Tool: key (a cap, drawn by cap()) and lamp. The object is `latch` in checkbox.ts; the two are a pair.
// Markup: <fieldset class="vx-radios" role="radiogroup">
//           <legend>Deploy to</legend>
//           <label class="vx-radio"><input type="radio" name="where" value="fra" checked><span class="vx-dot"></span>Frankfurt</label>
//           <label class="vx-radio"><input type="radio" name="where" value="iad"><span class="vx-dot"></span>Virginia</label>
//         </fieldset>
// The inputs are real radios of one name, so the browser gives the group its keys: one tab stop
// (the chosen one, or the first), arrow keys that move the choice and go round at the ends, Space
// to choose the one in focus. This part only draws what the inputs say.

import { halo } from '../core/light.ts';
import { cue } from '../core/sound.ts';
import { watchFieldsets, listeners } from './util.ts';
import { latch, latchPose, latchTo, latchHold } from './checkbox.ts';

import { pilotRadio, posePilot } from './pilot-radio.ts';
import type { Live, PartDefinition } from '../core/stage.ts';
import type { LatchState } from './checkbox.ts';

/** What a radio keeps in `live.state`. */
export interface RadioState extends LatchState {
  input: HTMLInputElement | null;
  /** It has been drawn once. */
  built?: boolean;
  /** Lights the pilot in its cap, or not: only the kind with a pilot (pilot-radio.ts) has it. */
  tintPilot?: ((on: boolean) => void) | null;
  /** Go where the input says, without a sound. Missing where there is no input. */
  sync?: () => void;
}

/** A `change` from anywhere in the page: what sent it need not be an input. */
type ChangeEvent = Event & { target: (EventTarget & Partial<Pick<HTMLInputElement, 'type' | 'name' | 'form'>>) | null };

const GLOW = 0.06, REACH = 3; // the checkbox's own light

const level = (input: HTMLInputElement | null) => (input?.checked ? 1 : 0);
const inputOf = (el: HTMLElement) => el.parentElement!.querySelector<HTMLInputElement>('input[type="radio"]'); // it stands in its label
/** The radios an input is one of: the same name, in the same form (or in none). */
const group = (input: HTMLInputElement) => (input.name
  ? [...(input.getRootNode() as Document | ShadowRoot).querySelectorAll<HTMLInputElement>('input[type="radio"]')].filter((r) => r.name === input.name && r.form === input.form)
  : [input]);

export const radio = {
  name: 'radio',
  selector: '.vx-dot',
  pad: 7,
  glowRadius: REACH,
  glowStrength: halo(GLOW),

  build(live, m) {
    const input = live.state.input = inputOf(live.el);
    live.state.tintPilot = null;
    const build = live.el.hasAttribute('data-vx-pilot-radio') ? pilotRadio : latch;
    build(live, m, { r: 2, off: !!input?.matches(':disabled') });
    // the first drawing is as it is, with nothing moving
    const s = live.spring('on', level(input));
    if (live.state.built === undefined) s.snap(level(input));
    live.state.built = true;
  },

  pose(live) {
    if (live.state.tintPilot) posePilot(live);
    else latchPose(live);
  },

  bind(live) {
    const on = listeners();
    const input = inputOf(live.el);
    if (!input) return on.done;
    // with less motion asked for the cap does not travel: it is down, or it is up (latchTo sees to that)
    const set = () => { latchTo(live, level(input)); };
    latchHold(live, input, on);
    live.state.sync = set;
    // Choosing one radio empties another, and the one that is emptied is told nothing: no event,
    // no property set. So each listens for a choice anywhere in its group.
    const mine = (e: ChangeEvent): e is ChangeEvent & { target: HTMLInputElement } => e.target?.type === 'radio' && e.target.name === input.name && e.target.form === input.form;
    on(input.getRootNode(), 'change', (e: ChangeEvent) => {
      if (!mine(e)) return;
      const pilot = live.el.hasAttribute('data-vx-pilot-radio');
      if (e.target === input) cue('tick');
      else if (pilot && e.isTrusted && live.spring('on').target === 1) cue('release');
      if (pilot && e.target.matches(':focus-visible')) {
        live.spring('on').snap(level(input));
        live.invalidate();
      } else set();
    });
    // set from code: the whole group follows, without a sound
    on.heed(input, 'checked', () => { for (const r of group(input)) (live.stage.lives.get(r.parentElement?.querySelector('.vx-dot')!) as Live<HTMLElement, RadioState> | undefined)?.state.sync?.(); }); // a dot is this part's; no dot has no Live
    // a form put back to how it began: the inputs change after the event, so look a moment later
    if (input.form) on(input.form, 'reset', () => setTimeout(set));
    on.watch(input, { attributes: true, attributeFilter: ['disabled'] }, () => live.rebuild());
    watchFieldsets(input, on, () => live.rebuild());
    return on.done;
  },
} satisfies PartDefinition<HTMLElement, RadioState>;
