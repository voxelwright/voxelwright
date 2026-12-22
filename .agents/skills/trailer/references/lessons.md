# What went wrong, and the fix

From the three versions of the San Francisco trailer (December 21, 2026). The left column is what the owner or the frames said.

| What was wrong | What fixed it |
| --- | --- |
| "Big words make it look like a launch trailer, while it is an early alpha" | No headlines. Two phone notifications carry the plot, and "early alpha" stands under the last picture. |
| A good animation "for no reason" | The story gives the reason first: police behind, roadblock ahead, water to the side, then he jumps. |
| The jump was tiny in the frame | Three cuts instead of one wide shot, the last from low on his own line. |
| A shot began with an empty second | Trim to where the thing arrives, or give it more `pre`. |
| The same action seen twice across a cut | Count it in frames on both sides (`cut/joins.jpg`) and trim one side. |
| Slow motion stuttered | Slow the world (`rate`), so that every frame is simulated. Stretched frames always show. |
| The camera shook | A held lens (`engine.film.lens`), smoothed by world time and not by frames. |
| A yellow building looked unfinished | Move the camera. Check walls and roofs in the scouting stills, not in the finished take. |
| Cars came through a wall | Read where they drive with `d.pos` before filming, and frame the way out. |
| Fingers were wrong near the lens | Film hands from behind or from over 3 m away. |
| People sat beside their chairs | Fixed in the game (#2364). `d.sitting = false` still leaves them out of a shot. |
| Notification unreadable on a phone | Draw it 2.5 times its size in the game. |
| Effects as loud as the song: noise | `s.trim` per shot, `s.duck` on five or six hits only, and look at the table `master` prints. |
| The one quiet sound was lost | `solo=True` and `s.hush`: everything else goes down 15 dB for it. |
| Colours changed at a cut | Takes, overlays and film are all marked BT.709 limited range. Do not mix in a take made another way. |
| The film stood still for one frame | Found by `film.mjs check`, not by eye. Film that take again. |
