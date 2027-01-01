# First play

Run one local, solo SF attempt. Give a fresh player a goal, the input grammar below and
each full PNG in order. Keep the driver, build, logs and any advice out of their context.
Use a neutral output path. The protocol limits what the player sees through it. The
driver must also withhold shell, filesystem and Studio access from an unbriefed player.

## Driver

From the repo root, use a pinned local SF build. Leave it unchanged for the run.
`--dist` is the folder containing `sf/index.html` and `sf/current.json`. `--out`
must be a **new** directory under an existing parent outside the served build.

```sh
node scripts/first-play.ts --dist DIR --out DIR
```

Queue the **driver** at low priority. The queue detaches stdin, so the driver opens
its own pipe to the player CLI and passes on the inherited GPU turn. Here is a
non-interactive smoke check with a local build at `/tmp/sf-qa`. It waits once and
quits. For a playtest, have the player inspect each returned frame and choose the
next line instead. Keep the first attempt even if it fails.

```sh
run=$(mktemp -d)
node engine/heavy.ts gpu --prio low -- node --input-type=module -e '
  import { spawn } from "node:child_process"
  import { createInterface } from "node:readline"
  const child = spawn(process.execPath, ["scripts/first-play.ts",
    "--dist", process.argv[1], "--out", process.argv[2]])
  child.on("exit", code => { process.exitCode = code ?? 1 })
  let first = true
  for await (const line of createInterface({ input: child.stdout })) {
    const reply = JSON.parse(line)
    if (reply.status !== "ok") break
    child.stdin.write(JSON.stringify(first ? {type:"wait", ms:500} : {type:"quit"}) + "\n")
    first = false
  }
' /tmp/sf-qa "$run/attempt"
```

## Player protocol

Read the first reply before sending input. Send one JSON object per line and wait
for a reply each time. Use integer pixels in a 1280 × 720 screen, starting at the
top left. Positive deltas go right and down. Times are whole milliseconds from
1 through 3000.

| Input | Effect |
| --- | --- |
| `{"type":"move","x":10,"y":20}` | Move to x 0–1279, y 0–719. |
| `{"type":"click","x":10,"y":20,"button":"left","ms":80}` | Move, press and release. Omit both coordinates to stay put. Button and time are optional, defaulting to left and 80 ms. Right is also available as `"right"`. |
| `{"type":"turn","dx":30,"dy":-5}` | Move the mouse by up to ±600 horizontally and ±340 vertically. The game decides how to respond. |
| `{"type":"hold","keys":["ShiftLeft","KeyA"],"ms":100}` | Press 1–4 distinct physical keys in order, hold together, release in reverse. |
| `{"type":"wait","ms":500}` | Let time pass. |
| `{"type":"quit"}` | End this session. |

While the game locks the pointer, `turn` changes aim, `move` returns `invalid`,
and a click fires at the current aim even if coordinates were supplied. The
record omits unused coordinates. Screen coordinates work again after unlock.
A free cursor stops at the edge of the screen, so a later click without
coordinates still lands inside it.

Keys are `KeyA`–`KeyZ`, `Digit0`–`Digit9`, `ArrowLeft`, `ArrowRight`, `ArrowUp`,
`ArrowDown`, `ShiftLeft`, `ShiftRight`, `Space`, `Tab`, `Enter`, `Escape`, `Backspace`,
`Backquote` and `Slash`. No additional fields are accepted.

The initial screen and each completed action return
`{"status":"ok","frame":"/absolute/path/0000.png"}` with a new frame number.
`{"status":"invalid"}` means no action was taken. A line over 512 bytes ends the
session with an error. Quit, EOF, 90 seconds without a complete command, 120 lines
(including invalid lines) or 10 minutes total end with `{"status":"closed"}`.
Failures return `{"status":"error"}` and a nonzero exit code.

## Private evidence

The directory is mode 0700. Frames and `inputs.jsonl` are mode 0600. Keep them
local. The first record identifies the build by release manifest digest, HTML and
pointer hashes and stamped commit when present. Subsequent records give elapsed
milliseconds, inputs **before** dispatch, frame names after capture, rejected lines
without their contents and the ending reason and phase. A failed build check may
leave only the end record. No initial frame means the attempt failed to start.

The harness runs a fresh headless browser at a loopback origin. Studio's key and
look operations can change engine state directly, so this path uses browser
keyboard and mouse events instead. It mirrors WebGPU into the browser screenshot
to include the world and HUD. When the full map or open feedback form stops
the renderer, capture uses the visible overlay and the last mirrored world.
An unexplained missing world frame is still an error.
The world keeps running between commands during play. These
stills cannot establish play speed, smoothness or what happened between frames.

Run the CPU checks with `node --test scripts/first-play.test.ts`.
