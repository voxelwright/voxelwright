# Input: devices, bindings, glyphs, remapping

Depth for rules 1–6 of [reference.md](../reference.md). Sources in [sources.md](../sources.md). Where controls sit on a
touch screen is `game-hud`'s (rules 14–21 there).

## The three families, live at once

Voxelwright is opened in a browser that may have a keyboard, a mouse, a touch screen and a gamepad together: a
laptop with a touch screen, an iPad with a pad, a phone with a Bluetooth keyboard. Treat "which device" as a
fact that changes during play, not a property of the page.

- **What the platform gives.** The W3C Gamepad API has no button events: MDN says to "fetch the latest object
  from `Navigator.getGamepads()` in your animation loop", and that a pad already connected at load announces
  itself (`gamepadconnected`) only "when the user presses a button or moves an axis". The standard mapping puts
  button 0 at the "bottom button in right cluster", 1 right, 2 left, 3 top, 4–7 shoulders and triggers, 8–9 the
  centre cluster, 10–11 stick presses, 12–15 the D-pad, 16 the centre button; axes are normalised to `[-1, 1]`.
  `gamepad.ts` follows this and arms polling only after `gamepadconnected`.
- **Labels are a layout question.** The spec names positions, not letters: index 0 is "A/Cross" in `gamepad.ts`'s
  own comments, and Nintendo pads put a different letter there *(recall)*. A prompt that says "A" is wrong on
  some pads. Prefer a picture of the position (bottom
  button) or the device's own glyph; Apple's game-controls page asks to "avoid … controller-based naming like A,
  X, or R1 as artwork" for touch keys, which is the same lesson from the other side.
- **Last device wins, per input.** Steam Input lists "proper controller-specific glyphs" among what a game
  should do, and "any mix of mouse, keyboard, or gamepad input simultaneously". The pattern that follows: keep
  one `lastFamily` updated on each `keydown`, `pointerdown` (by `pointerType`) and pad edge, and let prompts and
  touch overlays read it. Debounce stick noise below the dead zone so a resting pad does not steal prompts.

**Chain this prevents.** Device decided once by `(pointer: coarse)` → a tablet with a pad shows thumb keys over
the picture and "Tap · …" cues → the player cannot tell which button does what → they leave. A laptop with a
touch screen is "fine" and never shows touch help when touched.

**When it does not apply.** Layout density (how big targets are) is right to follow the pointer media query: a
coarse pointer exists even while a pad is in hand.

## Bindings

- **One action table.** Every play action is a name (`jump`, `use`, `map`) with bindings per family. Handlers
  ask the table. Prompts render from the table. `keys.ts` already owns *which letter belongs to whom* and
  `test/keys.mjs` fails a letter used without being listed: extend that ownership, do not build a second one.
- **Physical keys for positions, printed labels for words.** MDN on `KeyboardEvent.code`: it "isn't altered by
  keyboard layout or the state of the modifier keys", and `KeyQ` is the `'` key on Dvorak and `A` on AZERTY.
  Bind WASD and slots by `code`. Showing the key's printed label on the player's layout needs a source this
  version did not open (check browser support before relying on one); until then a position diagram is
  honest, and `KeyW` printed raw never is.
- **Text modes take the keyboard whole.** While a text field has focus, no play action may fire (`input.ts`
  already reports no held keys in a text mode, and `gamepad.ts` suppresses buttons while `isText()`).

**Spot the root mistake.** A literal `'KeyX'`, `' '` or a pad index outside the table; a prompt string with a
key name typed into it. Today `play-hud.ts` `say` prints `[B] Fly` while pad B flies down, and `keys.ts` `OWN`
still labels `KeyP` as the portal though in San Francisco P opens the phone (`main.ts`, inside `if (!far)`).

## Remapping

GAG: remapping is "one of the best value accessibility features", for permanent, temporary and situational
impairments alike. XAG 107: after a remap, "the labelling of the new mapping is represented correctly across any
hints, tips, tutorials, or controller map schemes". Remapping is cheap once rule 1 holds and nearly impossible
before. Persist per family; resolve conflicts against `keys.ts` ownership; offer "reset to default".

## Pointer lock

- It needs a user gesture, and "if calling `requestPointerLock()` immediately after releasing the pointer lock
  via the default unlock gesture … the call will fail, even if a transient activation is available" (MDN).
- Request lock before fullscreen: fullscreen "will consume the state of transient activation" (MDN).
- Escape and losing focus leave lock; `pointerlockerror` fires on the document when it is refused.

**Chain.** An unhandled refusal leaves mouse look dead with no message; the player reads it as a freeze. A
re-lock on the same Escape loops between lock and refusal.

## Menus by pad and by keys

XAG 112: the UI "is fully navigable by keyboard and controller digital input alone", and moving past the last
item returns to the first. XAG 107: menus by "single, non-simultaneous key presses". In practice: D-pad and left
stick move focus with the same roving focus the kit's tabs use (`plain.js` `behave`); A/Cross confirms, B/Circle
backs out, Start opens Settings. Today Start (button 9) and D-pad left (14) are read but bound to nothing.

## Dead zones and curves

`gamepad.ts` uses a radial dead zone of `0.12` on the left stick, `0.04` on triggers, `0.14` for look, and a
cubic blend for steering. These are tuning, not rules: there was no source opened for a dead-zone value. A
setting for stick dead zone and look speed is the usual assist; GAG's assist modes ("optional settings to
compensate for lack of speed or precision") are the reason.
