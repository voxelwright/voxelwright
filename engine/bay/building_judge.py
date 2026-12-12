r"""Private SF checkpoint. Run from the repo with the bay Python environment.

python engine/bay/building_judge.py --refs one.webp two.webp three.png \
    --dist engine/dist-sf --out ~/.cache/sf-judge/checkpoint-1

Use a fresh output directory and the current SF publication. Uses the recognition
panel's private inputs and cache. Exit 2 leaves an explicitly incomplete sheet
and measurements if any panel photos are missing. Keep the whole directory local.
"""
import argparse
import json
from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageFont, ImageOps

from building_checks import geometry, pixels
from building_evidence import coverage
from neighbourhood_panel import CITY, PANEL, external_photo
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


def cameras(rows):
    return {r["place"]: {"street": [*ROAD_EYES.get(r["place"], EYES[r["image"]]), r["yaw"], 0],
                         "road": r["place"] in ROAD_EYES} for r in rows}


def photographs(rows, inputs, panel, out):
    out.mkdir()
    missing = []
    for row in rows:
        name, image = row["place"], row["image"]
        path = out / (name + ".jpg")
        cached = panel / "references" / path.name
        if cached.exists():
            with Image.open(cached) as photo:
                if photo.size != (960, 540):
                    raise ValueError(f"Wrong panel reference size for {name}")
                photo.verify()
            path.write_bytes(cached.read_bytes())
            continue
        try:
            source = external_photo(inputs, panel / "photos", row)
        except FileNotFoundError:
            missing.append(name)
            continue
        x, z = reference(inputs, out, name, row["square"], image, row["yaw"], source)
        u, _, v = EYES[image]
        if abs(x-u) > 0.11 or abs(z-v) > 0.11:
            raise ValueError(f"{name} has moved from its surveyed street camera")
    return missing


def captions(c):
    return [
        "Separate houses    longest identical run {longestRun} / {pairs} pairs".format(**c["Separate houses"]),
        "Hill stepping    median {medianStepM:.2f} m    plain base up to {maxPlainBaseM:.2f} m".format(**c["Hill stepping"]),
        "Walls    grain RMS {grainRms:.2f}    angled edge {edgeResidualPx:.2f} px".format(**c["Walls"]),
        "Distance    edges at 30 m {nearShare:.1%}    at 100-300 m {farShare:.1%}".format(**c["Distance"]),
        "Windows    row variance {meanVariance:.1f}    lit {lit}/{windows}".format(**c["Windows"]),
        "Shops    repeated tenant type or room {repeated}/{pairs}".format(**c["Shops"]),
        "Colour    S/V {wallSV[0]:.0%}/{wallSV[1]:.0%}    palette {paletteSV[0]:.0%}/{paletteSV[1]:.0%}    shade {corniceDrop:.1f}".format(**c["Colour"]),
        "Rooflines    {cornicesPer100m:.2f} caps / 100 m    blank {blank}/{largeWalls}".format(**c["Rooflines"]),
        "Entrances    raised on sloping lots {raised}/{slopedLots}".format(**c["Entrances"]),
        "Ironwork    dark area {darkShare:.1%}".format(**c["Ironwork"]),
    ]


def sheet(out, refs, rows, report):
    w, h, gap, header = 416, 234, 10, 224
    lines = len(ANCHORS) + (len(rows)+1)//2
    canvas = Image.new("RGB", (4*w+5*gap, header+lines*(h+40)), "#10151b")
    draw = ImageDraw.Draw(canvas)

    def label(x, y, text, colour="#eaf0f5", size=17):
        draw.text((x, y), text, font=ImageFont.load_default(size=size), fill=colour)

    missing = report["missingPhotos"]
    status = f"INCOMPLETE    {len(missing)} missing photos" if missing else "All photos present"
    label(12, 10, f'SF buildings    /    {report["commit"]}    /    High 1920 x 1080    /    {status}', "#f5be71", 24)
    for i, line in enumerate(captions(report["checks"])):
        label(14+(i//5)*850, 54+(i%5)*26, f"{i+1:02}    {line}")
    label(12, 192, "Private comparisons    /    Street photos by Mapillary contributors, CC BY-SA 4.0    /    Image IDs below", "#8ac8df")

    def tile(r, col, title, path):
        x, y = gap+col*(w+gap), header+r*(h+40)
        label(x, y, title, "#8ac8df" if col % 2 == 0 else "#ebf0f5")
        if path is None:
            label(x+18, y+h//2, "Missing street photograph", "#f5be71")
            return
        with Image.open(path) as img:
            im = ImageOps.contain(img.convert("RGB"), (w, h), Image.Resampling.LANCZOS)
            canvas.paste(im, (x+(w-im.width)//2, y+28+(h-im.height)//2))

    for r, (name, title) in enumerate(ANCHORS.items()):
        tile(r, 0, title, out / (name+".png"))
        for i, ref in enumerate(refs, 1):
            tile(r, i, f"Reference {i}", ref)
    for i, row in enumerate(rows):
        name = row["place"]
        r, col = len(ANCHORS)+i//2, 2*(i%2)
        tile(r, col, f'{name}    /    {row["yaw"]} degrees', out / (name+".png"))
        tile(r, col+1, row["image"], None if name in missing else out / "photos" / (name+".jpg"))
    canvas.save(out / "sheet.jpg", quality=94, subsampling=0)


def capture(out, dist, poses, rows):
    # The handheld can lose the browser to memory pressure as it crosses the
    # city. Close it between batches. Never reuse files from an earlier run.
    groups = [list(ANCHORS)] + [[r["place"] for r in rows[i:i+8]] for i in range(0, len(rows), 8)]
    sources = set()
    for i, names in enumerate(groups):
        subprocess.run(["node", ENGINE / "test/style-c-anchors.mjs", "--building-poses", poses,
                        "--settle-frames", "12", "--profile", "desktop", "--prefs", "high",
                        "--dist", dist, "--out", out, "--only", ",".join(names)], check=True)
        file = (out / "summary.json").rename(out / f"session-{i+1}.json")
        summary = json.loads(file.read_text())
        sources.add((summary["commit"], summary["query"]))
    if len(sources) != 1:
        raise ValueError("Source or page query changed between camera sessions")


def report_run(out, dist, pointer, refs, rows, data, missing):
    checks = geometry(data["lots"], data["shops"]) | pixels(out, data["palette"])
    state = json.loads((out / "columbus.json").read_text())
    report = dict(commit=state["commit"], query=state["query"], release=pointer["release"], roadEyes=ROAD_EYES,
                  checks=checks, evidence=coverage(dist / "sf" / pointer["manifest"]), missingPhotos=missing)
    if pointer != json.loads((dist / "sf/current.json").read_text()):
        raise ValueError("SF publication changed during capture")
    sheet(out, refs, rows, report)
    (out / "checks.json").write_text(json.dumps(report, indent=2, allow_nan=False)+"\n")
    print(out / "sheet.jpg", out / "checks.json", sep="\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--refs", type=Path, nargs=3, required=True)
    parser.add_argument("--inputs", type=Path, default=CITY / "inputs")
    parser.add_argument("--panel", type=Path, default=PANEL)
    parser.add_argument("--dist", type=Path, default=ENGINE / "dist-sf")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    out, dist = args.out.resolve(), args.dist.resolve()
    if out.is_relative_to(ENGINE.parent) or args.panel.resolve().is_relative_to(ENGINE.parent):
        parser.error("Keep the private output and panel cache outside the checkout")
    for ref in args.refs:
        with Image.open(ref) as img:
            img.verify()
    pointer = json.loads((dist / "sf/current.json").read_text())
    if pointer != json.loads((ENGINE / "sf/pilot/current.json").read_text()):
        parser.error("Stale SF publication. Rebuild --dist from this checkout.")
    out.mkdir(parents=True, mode=0o700)
    rows = json.loads((HERE / "neighbourhoods.json").read_text())
    poses = out / "poses.json"
    poses.write_text(json.dumps(cameras(rows), indent=2))
    data = json.loads(subprocess.check_output(["node", HERE / "building_faces.mjs", dist, poses]))
    missing = photographs(rows, args.inputs, args.panel, out / "photos")
    capture(out, dist, poses, rows)
    report_run(out, dist, pointer, args.refs, rows, data, missing)
    if missing:
        parser.error("Incomplete comparisons. Missing photos for " + ", ".join(missing))


if __name__ == "__main__":
    main()
