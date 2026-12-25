# Game HUD sources

Primary platform, UX, and accessibility references supporting `SKILL.md`. **Opened** means the page text was read directly.

| Source | Verdict | Used for |
|---|---|---|
| Apple HIG, [Game controls](https://developer.apple.com/design/human-interface-guidelines/game-controls) | **Opened** | Reduce virtual controls overlapping game content; hide unavailable controls; float virtual thumbstick where the thumb lands and hide at rest; frequent buttons near right thumb, secondary menus at top; `44×44 pt` frequent / `28×28 pt` minimum touch targets; press glow visible past covering thumb; prioritize single-key commands and number keys for inventory categories; respect Home indicator and Dynamic Island safe areas; replace travel with fades under Reduce Motion. |
| Apple HIG, Layout (tvOS safe insets) | **Opened** | Corner/edge framing (`60 pt` vertical / `80 pt` horizontal insets) keeping centre screen clear. |
| Xbox Accessibility Guidelines, [XAG 101](https://learn.microsoft.com/en-us/gaming/accessibility/xbox-accessibility-guidelines/101), [XAG 102](https://learn.microsoft.com/en-us/gaming/accessibility/xbox-accessibility-guidelines/102), [XAG 107](https://learn.microsoft.com/en-us/gaming/accessibility/xbox-accessibility-guidelines/107) | **Opened** | Contextual prompts beside the actor; >= 18 px text at 1080p on PC; >= 4.5:1 contrast for standard text; non-aiming/menu routes for directional input; keyboard-only access and remapping; ~15 mm phone touch targets. |
| [Game Accessibility Guidelines (GAG) full list](https://gameaccessibilityguidelines.com/full-list/) | **Opened** | Provide tap/latch alternatives to sustained button holds; allow toggling/hiding non-interactive HUD elements; full keyboard access and remapping. |
| Android Accessibility, [Touch target size](https://support.google.com/accessibility/android/answer/7101858) | **Opened** | `48×48 dp` touch targets with `>= 8 dp` separation. |
| Callahan et al. (1988), cited via Wikipedia [Pie menu](https://en.wikipedia.org/wiki/Pie_menu) | **Opened** (secondary) | Radial/pie menus (3–12 slices) are ~15% faster with fewer selection errors than linear menus due to directional muscle memory and short cursor travel. |
| Steven Hoober, [How Do Users Really Hold Mobile Devices?](https://www.uxmatters.com/mt/archives/2013/02/how-do-users-really-hold-mobile-devices.php) (UXmatters, 2013) | **Opened** | Hand-grip observation (780 users: 49% one-handed, 36% cradled, 15% two-handed; browsing context, informing thumb reach awareness). |

Standard open-world interaction patterns applied in `SKILL.md` (contextual auto-hiding HUD, optional minimal HUD toggles, 8-bay radial weapon selection with single-player time slow, floating vs locked virtual thumbstick, and customizable mobile driving layouts) are verified directly in Voxelwright's own HUD test suite (`engine/test/sf-hud.mjs`, `hud-glass.mjs`, `drive-touch.mjs`, `weapon-wheel.mjs`).
