r"""Private SF checkpoint. Run from the repo with the bay Python environment.

python engine/bay/building_judge.py --refs one.webp two.webp three.png \
    --dist engine/dist-sf --out ~/.cache/sf-judge/checkpoint-1

Use a fresh output directory with enough space for a temporary copy of --dist.
Finish the SF build before starting the judge. The judge reads the recognition
panel's private input archives and raw photos under --panel/photos. Place-only
JPEG projections cannot verify a panorama or yaw. Use --no-refs in place of
--refs on a host without the three owner references. Exit 2 leaves an incomplete
sheet and measurements for missing evidence. Exit 1 reports defects. Keep the
whole directory local.
After a power loss or forced shutdown of all processes, a .building-judge-*
temporary copy may remain inside that run's output directory.
"""
import argparse
from contextlib import contextmanager
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile

from PIL import Image, ImageDraw, ImageFont, ImageOps

from building_checks import facade_checks, geometry, pixels
from building_evidence import coverage
from neighbourhood_panel import BAY, CITY, PANEL, external_photo
from north_beach_stage import tree_digest
from recognition import reference

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parent

# Street x, eye height and z in metres from the frozen recognition gallery.
# Key by panorama so a replacement cannot silently inherit the previous pose.
EYES = {
    "253220090780749": [51399.6, 40.5, 66113.0],  # Russian Hill
    "1194860254413003": [51947.8, 27.4, 66207.3],  # North Beach
    "370214465301047": [52329.7, 81.9, 66001.2],  # Telegraph Hill
    "619120140004961": [52582.4, 6.2, 66777.5],  # Financial District
    "661375958590078": [51412.2, 98.3, 67021.4],  # Nob Hill
    "129322870156765": [52847.8, 4.0, 66020.2],  # Embarcadero
    "142445264954641": [51809.7, 4.2, 65275.0],  # Fishermans Wharf
    "1694521907789274": [52249.2, 22.3, 66692.0],  # Chinatown
    "292451567040937": [50969.3, 20.1, 70799.3],  # Mission
    "479114030992331": [48720.5, 90.4, 69661.1],  # Haight-Ashbury
    "1520309078384954": [49895.4, 70.1, 68852.9],  # Painted Ladies
    "5663758490384274": [49448.8, 9.6, 66164.5],  # Marina
    "461851530161717": [43527.2, 16.0, 70843.7],  # Outer Sunset
    "1353314272072543": [49764.5, 38.4, 70563.7],  # Castro
    "788789623602888": [53446.8, 12.9, 68298.4],  # SoMa
    "1188221963344760": [53859.0, 13.2, 70535.9],  # Dogpatch
}
# Panorama GPS puts these eyes on a plaza, under an awning, and hard
# against a bank. Shift across the street to the photographed traffic lane.
# Keep the source pose above for verification and keep the solved yaw.
ROAD_EYES = {
    "Financial District": [52582.4, 6.2, 66789.5],
    "Chinatown": [52245.4, 22.3, 66693.4],
    "Telegraph Hill": [52330.0, 81.9, 66003.2],
}
ANCHORS = {"columbus": "Columbus day", "grant": "Grant day", "rain": "Grant wet night",
           "homes": "Hillside homes", "hill-day-car": "Hill day with car"}
DIAGNOSTICS = ["union", "union-rain", "park-near", "park-far"]


def cameras(rows):
    return {r["place"]: {"street": [*ROAD_EYES.get(r["place"], EYES[r["image"]]), r["yaw"], 0],
                         "road": r["place"] in ROAD_EYES} for r in rows}


def photographs(rows, inputs, panel, out):
    """Project the selected panorama every time. A place-only JPEG has no yaw provenance."""
    out.mkdir()
    missing = {}
    for row in rows:
        name, image = row["place"], row["image"]
        # Seed a run-local cache from the panel's raw, ID-keyed source. The
        # panel downloader may replace both the metadata and the panorama.
        cache = out / "panoramas"
        for file in ("cameras.json", image + ".jpg"):
            src = panel / "photos" / name / file
            if src.is_file():
                (cache / name).mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, cache / name / file)
        try:
            source = external_photo(inputs, cache, row)
        except FileNotFoundError as exc:
            if exc.filename == str(BAY / "keys/mapillary.token"):
                missing[name] = "Mapillary token missing"
            elif exc.filename == str(inputs / (row["square"] + ".zip")):
                missing[name] = "Survey archive missing"
            else:
                raise
            continue
        except RuntimeError as exc:
            # frontage.fetch deliberately strips the URL and exposes only
            # the HTTP status. Never swallow auth or transport errors.
            if str(exc) != "HTTP 404":
                raise
            missing[name] = "Panorama unavailable (HTTP 404)"
            continue
        x, z = reference(inputs, out, name, row["square"], image, row["yaw"], source)
        u, _, v = EYES[image]
        if abs(x-u) > 0.11 or abs(z-v) > 0.11:
            raise ValueError(f"{name} has moved from its surveyed street camera")
    return missing


def captions(c, report):
    pairs = report["rows"]["pairs"]
    def summary(kind):
        results = [p["match"] for p in pairs if p["match"] and p["kind"] in kind]
        return f'{sum(p["repeated"] for p in results)}/{len(results)}' if results else "missing"
    s = report["structure"]
    controls = [p["match"] for p in report["rows"]["unrelated"] if p["match"]]
    base = f'{sum(p["repeated"] for p in controls)}/{len(controls)}' if controls else "missing"
    faces = report["distance"]
    usable = sum(r["reference"] >= 25 for r in faces)
    return [
        f'Upper window matches    adjoining lots {summary(["neighbours"])}    unrelated lots {base}',
        f'Hill stepping    {s["continuous"]} continuous bands    {s["reversed"]} reversals to inspect',
        "Walls    grain RMS {grainRms:.2f}    angled edge {edgeResidualPx:.2f} px".format(**c["Walls"]),
        f'Distance    {usable} matched faces    {sum(r["retained"] for r in faces)}/{sum(r["reference"] for r in faces)} changes retained',
        f'Windows    other upper repeats {summary(["upper"])}    estimated lit {c["Windows"]["lit"]}/{c["Windows"]["windows"]}',
        f'Shops    repeats {summary(["shop"])}    Union day {summary(["union"])}    wet {summary(["union-rain"])}    Union/Grant {summary(["crossStreet"])}',
        "Colour    S/V {wallSV[0]:.0%}/{wallSV[1]:.0%}    palette {paletteSV[0]:.0%}/{paletteSV[1]:.0%}    shade {corniceDrop:.1f}".format(**c["Colour"]),
        f'Blank spans    {s["blank"]}/{len(s["walls"])} surveyed walls    {s["visibleBlank"]} at least half visible',
        f'Entrances    approach offsets over 20 cm    {s["offsets"]}/{len(s["hill"]["approaches"])}',
        "Ironwork    dark area {darkShare:.1%}".format(**c["Ironwork"]),
    ]


def sheet(out, refs, rows, report):
    w, h, gap, header = 416, 234, 10, 224
    lines = len(ANCHORS) + (len(rows)+1)//2
    canvas = Image.new("RGB", (4*w+5*gap, header+lines*(h+40)), "#10151b")
    draw = ImageDraw.Draw(canvas)

    def label(x, y, text, colour="#eaf0f5", size=17):
        draw.text((x, y), text, font=ImageFont.load_default(size=size), fill=colour)

    status = "INCOMPLETE" if report["missing"] else "FAIL" if report["failures"] else "Measured"
    status += f'    {len(report["failures"])} findings    {len(report["missingPhotos"])} missing photos'
    label(12, 10, f'SF buildings    /    {report["commit"]}    /    High 1920 x 1080    /    {status}', "#f5be71", 24)
    for i, line in enumerate(captions(report["checks"], report)):
        label(14+(i//5)*850, 54+(i%5)*26, f"{i+1:02}    {line}")
    label(12, 192, "Private comparisons    /    Street photos by Mapillary contributors, CC BY-SA 4.0    /    Image IDs below", "#8ac8df")

    def tile(r, col, title, path, error=None):
        x, y = gap+col*(w+gap), header+r*(h+40)
        label(x, y, title, "#8ac8df" if col % 2 == 0 else "#ebf0f5")
        if error:
            label(x+18, y+h//2, error, "#f5be71")
            return
        with Image.open(path) as img:
            im = ImageOps.contain(img.convert("RGB"), (w, h), Image.Resampling.LANCZOS)
            canvas.paste(im, (x+(w-im.width)//2, y+28+(h-im.height)//2))

    for r, (name, title) in enumerate(ANCHORS.items()):
        tile(r, 0, title, out / (name+".png"))
        for i in range(1, 4):
            tile(r, i, f"Reference {i}", refs[i-1] if refs else None, None if refs else "Reference missing")
    for i, row in enumerate(rows):
        name = row["place"]
        r, col = len(ANCHORS)+i//2, 2*(i%2)
        tile(r, col, f'{name}    /    {row["yaw"]} degrees', out / (name+".png"))
        tile(r, col+1, row["image"], out / "photos" / (name+".jpg"), report["photoErrors"].get(name))
    canvas.save(out / "sheet.jpg", quality=94, subsampling=0)


def private_paths(dist, out, panel, inputs, refs):
    private = [p.resolve() for p in (out, panel, inputs, BAY / "keys", *refs)]
    if any(p.is_relative_to(dist.resolve()) for p in private):
        raise ValueError("Keep private data outside the served SF build")
    if any(p.resolve().is_relative_to(ENGINE.parent) for p in (out, panel)):
        raise ValueError("Keep the private output and panel cache outside the checkout")
    return private


def stage_build(dist, dest, private, *, physical=False):
    """Keep --fast release links, but reject links into private data and concurrent rebuilds."""
    def inventory():
        entries = {}

        def visit(path, parents):
            info = path.lstat()
            link = None
            if stat.S_ISLNK(info.st_mode):
                if physical:
                    raise ValueError("Expected physical copies in the private capture")
                target = path.resolve(strict=True)
                if any(target.is_relative_to(p) or p.is_relative_to(target) for p in private):
                    raise ValueError("SF build links to private data")
                link = (target, info.st_ino, info.st_ctime_ns)
                info = target.stat()
            key = (info.st_dev, info.st_ino)
            entries[path] = (key, info.st_size, info.st_ctime_ns, link)
            if stat.S_ISDIR(info.st_mode):
                if key in parents:
                    raise ValueError("Circular link in SF build")
                for child in path.iterdir():
                    visit(child, parents | {key})

        visit(dist, set())
        return entries

    # Check directories too. sf/build.mjs removes and recreates its output
    # even when the release pin and the sizes of generated files stay equal.
    before = inventory()
    if physical and sys.platform == "darwin":
        # APFS clones are independent files and share unchanged disk blocks.
        subprocess.run(["/bin/cp", "-cR", dist, dest], check=True)
    else:
        shutil.copytree(dist, dest, symlinks=physical)
    if inventory() != before:
        raise ValueError("SF build changed during staging. Rerun after the build finishes.")
    return dest


def source_digest(code, dist, expected=None):
    """Bind the overlay and the complete private build, including generated road paint."""
    combined = sha256()
    tree_digest(code, "engine", combined=combined)
    actual = tree_digest(dist, combined=combined)
    if expected is not None and actual != expected:
        raise ValueError("The study build differs from the files sealed at staging")
    return combined.hexdigest()


def stage_renderer_assets(dist):
    # The overlay rewrites street.ts and maker.mjs imports to root .js URLs.
    # A bundled build has only chunks and hashed assets. Provide the same
    # standalone files in both layouts, including uncompressed replacements.
    for path in ("sf-walks.mjs", "text.mjs", "page/brotli.wasm", "kit/voxelmorphism.css"):
        dest = dist / path.replace(".mjs", ".js")
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.with_name(dest.name + ".br").unlink(missing_ok=True)
        shutil.copyfile(ENGINE / path, dest)


def snapshot(code, dist, pointer, *, revision=None, expected=None):
    # Match sf-overlay.mjs and run both Node readers from this private copy.
    roots = ("page", "kit/src", "make", "probe", "blocks")
    files = ("package.json", "bay/building_faces.mjs", "player/serve.mjs", "test/style-c-anchors.mjs",
             "test/kit.mjs", "test/sf-overlay.mjs", "test/sf-towers.mjs")
    extensions = (".ts", ".mjs", ".js", ".json", ".wasm")
    if revision is None:
        # Ordinary judge runs can measure work in progress.
        commit = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], cwd=ENGINE, text=True).strip()
        for folder in roots:
            for src in (ENGINE / folder).rglob("*"):
                if src.is_file() and src.suffix in extensions:
                    dst = code / src.relative_to(ENGINE)
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(src, dst)
        for path in files:
            (code / path).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ENGINE / path, code / path)
    else:
        # A clean checkpoint must survive edits between preflight and the copy.
        # Read tracked sources from the study commit and the compiled core from its build.
        commit = revision
        args = ["git", "archive", "--format=tar", commit, "--", *roots, *files]
        with subprocess.Popen(args, cwd=ENGINE, stdout=subprocess.PIPE) as git:
            with tarfile.open(fileobj=git.stdout, mode="r|") as archive:
                for entry in archive:
                    if entry.isfile() and Path(entry.name).suffix in extensions:
                        archive.extract(entry, code, filter="data")
        if git.returncode:
            raise subprocess.CalledProcessError(git.returncode, args)
        shutil.copyfile(dist / "page/core.wasm", code / "page/core.wasm")
    for dep in ("playwright", "playwright-core"):
        shutil.copytree(ENGINE / "node_modules" / dep, code / "node_modules" / dep)
    return dict(commit=commit, snapshot=source_digest(code, dist, expected), release=pointer["release"])


@contextmanager
def staging_directory(out):
    # A separate owner can still remove its own directory after SIGKILL of
    # the judge. EOF arrives on normal close and on loss of the parent.
    owner = """
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
# Host shutdown may signal both processes. Let the parent's pipe closing
# trigger cleanup, and keep a second termination signal from interrupting it.
for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
    signal.signal(sig, signal.SIG_IGN)
with TemporaryDirectory(dir=".", prefix=".building-judge-") as tmp:
    print(Path(tmp).name, flush=True)
    sys.stdin.buffer.read()
"""
    with subprocess.Popen([sys.executable, "-I", "-c", owner], cwd=out, start_new_session=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as child:
        name = child.stdout.readline().rstrip("\n")
        if not name:
            raise RuntimeError("Could not create SF staging directory")
        yield out / name
    if child.returncode:
        raise RuntimeError("SF staging cleanup failed")


def run_session(args):
    # Keep the write end open until the browser finishes. communicate()
    # closes it immediately, which would signal cancellation to the runner.
    with subprocess.Popen(args, stdin=subprocess.PIPE) as child:
        if child.wait():
            raise subprocess.CalledProcessError(child.returncode, args)


def capture(out, dist, poses, rows, code, source, shop_windows=False, *, paired=None):
    # The handheld can lose the browser to memory pressure as it crosses the
    # city. Close it between batches. Never reuse files from an earlier run.
    groups = [paired] if paired else [list(ANCHORS), DIAGNOSTICS] + [
        [r["place"] for r in rows[i:i+4]] for i in range(0, len(rows), 4)]
    queries = set()
    for i, names in enumerate(groups):
        run_session(["node", code / "test/style-c-anchors.mjs", "--building-poses", poses,
                     "--building-source", json.dumps(source),
                     *(["--building-pairs"] if paired else []),
                     *(["--shop-windows"] if shop_windows else []),
                     "--settle-frames", "12", "--profile", "desktop", "--prefs", "high",
                     "--code", code, "--dist", dist, "--out", out, "--only", ",".join(names)])
        file = (out / "summary.json").rename(out / f"session-{i+1}.json")
        summary = json.loads(file.read_text())
        if any(summary[k] != v for k, v in source.items()) or source_digest(code, dist) != source["snapshot"]:
            raise ValueError("Source or SF publication changed between camera sessions")
        if set(summary["cameras"]) != set(names) or ("shopWindows=1" in summary["query"].split("&")) != shop_windows:
            raise ValueError("Missing camera or wrong shop window switch")
        queries.add(summary["query"])
    if len(queries) != 1:
        raise ValueError("Source or page query changed between camera sessions")


def checkpoint(study, pose_file, out):
    """Verify a single merged renderer against both physical builds of one notes-off study."""
    from north_beach import checkpoint_source
    from full_run import digest, save

    study, out = study.resolve(), out.resolve()
    if out.is_relative_to(study) or out.is_relative_to(ENGINE.parent):
        raise ValueError("Choose a fresh private --out outside the study and checkout")
    sides = {"before": study / "baseline", "after": study / "dist"}
    if any(d.is_symlink() or pose_file.resolve().is_relative_to(d) for d in sides.values()):
        raise ValueError("Use physical builds and keep private poses outside both")
    poses = json.loads(pose_file.read_text())
    if (set(poses) != {"A", "B"} or poses["A"] == poses["B"] or
            any(set(p) != {"street"} or len(p["street"]) != 5 or
                not all(type(x) in (float, int) and math.isfinite(x) for x in p["street"]) for p in poses.values())):
        raise ValueError("Provide two distinct anonymous street poses named A and B")
    comparison = (study / "comparison.json").read_bytes()
    pins = json.loads(comparison)
    report = pins["study"]
    if report["experiment"] != "checkpoint" or report["manualPhotoNotes"] is not False or pins["before"] == pins["after"]:
        raise ValueError("Expected a notes-off checkpoint and two distinct releases")
    builds = report.get("buildSha256", {})
    if not all(re.fullmatch("[0-9a-f]{64}", builds.get(side) or "") for side in sides):
        raise ValueError("Rebuild the checkpoint to pin both complete study builds")
    for square, data in report["squares"].items():
        if (data["manualPhotoNotes"] is not False or data["square"] != square or
                digest(study / square / "after-frontages.json") != data["after"]["sha256"]):
            raise ValueError("Check the study's automatic frontage inventories")
    core = digest(ENGINE / "page/core.wasm")
    identity = dict(commit=report["commit"], coreSha256=core, dirty=False)
    if any(report.get(k) != v for k, v in identity.items()):
        raise ValueError("Use the clean checkout and core that built the checkpoint")
    out.mkdir(mode=0o700, parents=True)
    cameras = out / "poses.json"
    save(cameras, poses)
    result = dict(**identity, posesSha256=digest(cameras), comparisonSha256=sha256(comparison).hexdigest())
    controls = ["A", "A-rain", "B", "B-rain", "columbus-road"]
    with staging_directory(out) as tmp:
        # Validate both private copies before opening a browser. A write to the
        # original study during a session cannot reach the files being served.
        copies = {}
        for side, path in sides.items():
            dist = copies[side] = stage_build(path, tmp / side, [out, pose_file], physical=True)
            if checkpoint_source(dist, core) != identity:
                raise ValueError(f"Rebuild {side} from the clean checkpoint revision")
            pointer = json.loads((dist / "sf/current.json").read_text())
            check_pointer(pointer, None if side == "before" else pins[side])
            if pointer["release"] != pins[side] or digest(dist / "sf" / pointer["manifest"]) != pins[side]:
                raise ValueError(f"Wrong {side} release or manifest")
        code = tmp / "engine"
        original = snapshot(code, copies["before"], {"release": pins["before"]},
                            revision=identity["commit"], expected=builds["before"])
        if digest(code / "page/core.wasm") != core:
            raise ValueError("Renderer changed during capture setup")
        candidate = dict(original, snapshot=source_digest(code, copies["after"], builds["after"]), release=pins["after"])
        for side, dist in copies.items():
            switched = side == "after"
            source = candidate if switched else original
            names = [*ANCHORS, "columbus-rain", "homes-rain", "hill-day-car-rain", *controls] if switched else controls
            folder = out / side
            capture(folder, dist, cameras, [], code, source, switched, paired=names)
            frames = {}
            for name in names:
                frame = json.loads((folder / f"{name}.json").read_text())
                if frame["camera"] != name or any(frame[k] != v for k, v in source.items()):
                    raise ValueError(f"Wrong source for {side} camera {name}")
                if ("shopWindows=1" in frame["query"].split("&")) != switched or frame["live"]["shopWindows"] is not switched:
                    raise ValueError(f"Wrong shop window switch for {side} camera {name}")
                path = folder / f"{name}.png"
                with Image.open(path) as image:
                    if image.size != (1920, 1080):
                        raise ValueError(f"Wrong image size for {side} camera {name}")
                    image.verify()
                frames[name] = digest(path)
            result[side] = dict(**source, buildSha256=builds[side], shopWindows=switched, frames=frames)
    if digest(cameras) != result["posesSha256"]:
        raise ValueError("Paired poses changed during capture")
    save(out / "checkpoint.json", result)
    print(out / "checkpoint.json")


def check_switched_displays(report):
    if "shopWindows=1" not in report["query"].split("&"):
        return
    rows = report["rows"]
    visible = [r["file"] for v in rows["views"].values() for r in v["regions"]
               if not r["face"]["form"] and r["display"] >= .25]
    report["switchedDisplays"] = visible
    for name in ("union", "union-rain"):
        left, right = rows["slots"][name]
        if left == right or left not in visible or right not in visible:
            report["missing"].append(f"Need visible switched glazing in both {name} displays")


def report_run(out, dist, pointer, refs, rows, data, missing):
    checks = geometry(data["lots"], data["shops"]) | pixels(out, data["palette"])
    state = json.loads((out / "columbus.json").read_text())
    report = dict(commit=state["commit"], query=state["query"], release=pointer["release"],
                  snapshot=state["snapshot"], roadEyes=ROAD_EYES,
                  checks=checks, evidence=coverage(dist / "sf" / pointer["manifest"]),
                  missingPhotos=list(missing), photoErrors=missing, **facade_checks(out, data))
    if missing:
        report["missing"].append(f"Missing {len(missing)} panel photographs")
    if not refs:
        report["missing"].append("Missing three owner references")
    check_switched_displays(report)
    if (pointer != json.loads((dist / "sf/current.json").read_text()) or
            sha256((dist / "sf" / pointer["manifest"]).read_bytes()).hexdigest() != pointer["release"]):
        raise ValueError("SF publication changed during capture")
    sheet(out, refs, rows, report)
    (out / "checks.json").write_text(json.dumps(report, indent=2, allow_nan=False)+"\n")
    print(out / "sheet.jpg", out / "checks.json", sep="\n")
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    references = parser.add_mutually_exclusive_group(required=True)
    references.add_argument("--refs", type=Path, nargs=3, default=[])
    references.add_argument("--no-refs", action="store_true", help="Record missing owner references")
    references.add_argument("--checkpoint", nargs=2, type=Path, metavar=("STUDY", "POSES"),
                            help="Capture the published controls and switched candidate together")
    parser.add_argument("--shop-windows", action="store_true", help="Capture the opt-in display path")
    parser.add_argument("--trial-release", help="Expected full manifest digest for a local notes-off trial")
    parser.add_argument("--inputs", type=Path, default=CITY / "inputs")
    parser.add_argument("--panel", type=Path, default=PANEL)
    parser.add_argument("--dist", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.checkpoint:
        if args.dist or args.trial_release or args.shop_windows:
            parser.error("--checkpoint chooses both releases and the candidate-only shop switch")
        return checkpoint(*args.checkpoint, args.out)
    out, dist = args.out.resolve(), (args.dist or ENGINE / "dist-sf").resolve()
    private = private_paths(dist, out, args.panel, args.inputs, args.refs)
    for ref in args.refs:
        with Image.open(ref) as img:
            img.verify()
    pointer = json.loads((dist / "sf/current.json").read_text())
    check_pointer(pointer, args.trial_release)
    out.mkdir(parents=True, mode=0o700)
    rows = json.loads((HERE / "neighbourhoods.json").read_text())
    poses = out / "poses.json"
    poses.write_text(json.dumps(cameras(rows), indent=2))
    missing = photographs(rows, args.inputs, args.panel, out / "photos")
    with staging_directory(out) as tmp:
        code = tmp / "engine"
        # Dereference links as well. The page, analysis and evidence reader
        # must all use identical bytes even if the original build changes.
        dist = stage_build(dist, tmp / "dist", private)
        stage_renderer_assets(dist)
        source = snapshot(code, dist, pointer)
        manifest = dist / "sf" / pointer["manifest"]
        if sha256(manifest.read_bytes()).hexdigest() != pointer["release"]:
            raise ValueError("SF manifest differs from the pinned release")
        data = json.loads(subprocess.check_output(["node", code / "bay/building_faces.mjs", dist, poses, manifest]))
        (out / "faces.json").write_text(json.dumps(data, allow_nan=False))
        capture(out, dist, poses, rows, code, source, args.shop_windows)
        report = report_run(out, dist, pointer, args.refs, rows, data, missing)
    if missing:
        reasons = [reason + " for " + ", ".join(k for k, v in missing.items() if v == reason)
                   for reason in sorted(set(missing.values()))]
        print("Incomplete comparisons. " + ". ".join(reasons), file=sys.stderr)
    for problem in report["failures"] + report["missing"]:
        print(problem, file=sys.stderr)
    sys.exit(2 if report["missing"] else int(bool(report["failures"])))


def check_pointer(pointer, trial):
    if trial is None:
        if pointer != json.loads((ENGINE / "sf/pilot/current.json").read_text()):
            raise ValueError("Stale SF publication. Rebuild --dist from this checkout.")
    elif (not re.fullmatch("[0-9a-f]{64}", trial) or
          pointer != dict(version=1, release=trial, manifest=f"releases/{trial}/manifest.json")):
        raise ValueError("Trial must match the supplied release digest and manifest path")


if __name__ == "__main__":
    main()
