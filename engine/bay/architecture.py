"""Decide what kind of building stands on every outline of a built city, and in which colours (#2580).

A released tile says where a building is, how high it is and which walls face a street. The city's own records say
when it was built and what it is used for. From both, and from the neighbourhood it stands in, this picks one of the
architectural forms the core draws (`engine/core/src/bay/forms`), a colour scheme near the colour measured on the real
wall (`facade_colours.py`), and what the street storey is for, so that the room behind the glass fits the front.

The rules are data: `engine/sf/architecture/streets.json` has the types by use, year and neighbourhood, and
`schemes.json` the colours. The result is `engine/sf/architecture/city.bin.br` with the schemes its measured walls made
(`city-schemes.json`), which `engine/sf/architecture.mjs` ships behind the place rules.

  ~/.village/engine/bay/venv/bin/python engine/bay/architecture.py --dist <build> [--map map.png] [--only Mission]
  ~/.village/engine/bay/venv/bin/python engine/bay/architecture.py --outlines nhoods.geojson
      writes `neighbourhoods.json` from the city's Analysis Neighborhoods (DataSF, public domain).
"""

import argparse
import gzip
import json
import math
import struct
import subprocess
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
from shapely.geometry import Point, Polygon, shape
from shapely.strtree import STRtree

from shop_evidence import INPUTS, PLACES, outline
from street_sources import UTM

SF = Path(__file__).resolve().parents[1] / "sf"
DATA = SF / "architecture"
COLOURS = Path.home() / ".village/engine/bay/facade-colours/colours.jsonl"
PROGRAMMES = {
    "supermarket": "Supermarket", "grocery": "Grocery", "market": "Grocery", "corner_store": "CornerShop",
    "bank": "Bank", "restaurant": "Restaurant", "pizza": "Restaurant", "burger": "Restaurant", "coffee": "Cafe",
    "bakery": "Cafe", "ice_cream": "Cafe", "bar": "Bar",
}
# Whose room decides, where several tenants share one building.
FIRST = ["Supermarket", "Bank", "Grocery", "CornerShop", "Restaurant", "Bar", "Cafe"]
# Codes of registered trades: car dealers and motor repair, worship, schools.
DEALER, REPAIR, WORSHIP, SCHOOL = ("4411", "4412"), ("8111",), ("8131",), ("6111", "6112", "6113")


def mix(*parts):
    """One 32-bit number out of several: the same building always draws the same lot."""
    h = 0x811C9DC5
    for p in parts:
        h = ((h ^ (int(p) & 0xFFFFFFFF)) * 0x01000193) & 0xFFFFFFFF
        h ^= h >> 15
    h = (h * 0x2C1B3C6D) & 0xFFFFFFFF
    return h ^ h >> 13


def draw(weights, roll):
    """One name out of `{name: weight}`."""
    names = sorted(n for n, w in weights.items() if w > 0)
    at = (roll % 100003) / 100003 * sum(weights[n] for n in names)
    for n in names:
        at -= weights[n]
        if at < 0:
            return n
    return names[-1]


# ── What the tiles say ──
def outlines(dist, only=None):
    """Every ordinary outline of the near tiles, by its bounds: street front, storeys, corner, its use as baked."""
    pointer = json.loads((dist / "sf/current.json").read_text())
    manifest = dist / "sf" / pointer["manifest"]
    level = next(v for v in json.loads(manifest.read_text())["levels"] if v["level"] == 0)
    found = {}
    for tile in level["tiles"].values():
        data = (manifest.parent / tile["path"]).read_bytes()
        h = struct.unpack_from("<16i", data)
        if h[0] != 0x31594142:
            raise ValueError("expected a raw BAY1 tile: " + tile["path"])
        at = 64 + 2 * h[5] ** 2 + (4 + 2 * (h[15] & 1)) * h[9] ** 2
        rows = np.frombuffer(data, "<i4", 6 * h[12], at).reshape(-1, 6)
        verts = np.frombuffer(data, "<i4", 3 * h[13], at + 24 * h[12]).reshape(-1, 3)
        for first, count, wall, _, style, base in rows.tolist():
            own = verts[first : first + count]
            low, high = own[:, :2].min(0).tolist(), own[:, :2].max(0).tolist()
            key = (*low, *high)
            if key in found or style >> 17 & 3:
                continue
            found[key] = building(own.tolist(), wall, style, base)
    return found


def building(own, wall, style, base):
    storey = max(20, style & 255)
    walls, eaves, start = [], [], 0
    for i, (x, z, looks) in enumerate(own):
        nx, nz, _ = own[start] if looks & 4 else own[(i + 1) % len(own)]
        if looks & 4:
            start = i + 1
        if looks & 2:
            walls.append((math.hypot(nx - x, nz - z), math.atan2(nz - z, nx - x)))
            if looks & 128:
                eaves.append((looks >> 8 & 0xFFFF ^ 0x8000) - 0x8000)
    # A front with a step in it is several walls. All that look the same way are one front.
    main = max(walls, default=(0, 0))[1]
    front = sum(w[0] * abs(math.cos(w[1] - main)) for w in walls if math.cos(w[1] - main) > 0.9)
    # A corner building has a second street wall square to its front.
    corner = any(w[0] > 50 and abs(math.sin(w[1] - main)) > 0.7 for w in walls)
    high = sorted(eaves)[len(eaves) // 2] - base if eaves else storey * 2
    return {"verts": own, "front": front, "corner": corner, "storeys": max(1, round(high / storey)), "high": high / 10,
            "home": bool(style >> 16 & 1), "ground": style >> 20 & 7, "wall": wall, "base": base}


# ── What the city's records say ──
class Records:
    """Parcels with their use and year, and the trades registered on them, over every square."""

    def __init__(self, inputs):
        self.lots, shapes = [], []
        self.trades = defaultdict(set)
        seen = set()
        for archive in sorted(inputs.glob("*.zip")):
            stem = archive.with_suffix("")
            with zipfile.ZipFile(archive) as src:
                lots = json.loads(src.read("landuse.geojson"))["features"]
            assessed = json.load(gzip.open(f"{stem}.detail.json.gz"))["assessor2025"]
            for f in lots:
                p = f["properties"]
                if p["ludb_id"] in seen:
                    continue
                seen.add(p["ludb_id"])
                year, units, storeys = assessed.get(p.get("mapblklot"), (0, 0, 0))
                number = lambda k: float(p.get(k) or 0)
                self.lots.append({"year": year, "units": max(units, int(number("resunits"))), "storeys": storeys,
                                  **{k: number(k) for k in ("retail", "mips", "pdr", "cie", "med", "visitor")}, "garage": p.get("garage") is True})
                shapes.append(shape(f["geometry"]))
        self.tree = STRtree(shapes)
        done = set()
        for archive in sorted(inputs.glob("*.zip")):
            for b in json.load(gzip.open(f"{archive.with_suffix('')}.json.gz"))["businesses"]:
                code, at = b.get("self_reported_naics_code") or "", tuple(b["location"]["coordinates"])
                if len(code) < 4 or (code, at) in done:
                    continue
                done.add((code, at))
                for i in self.tree.query(Point(at), predicate="intersects"):
                    self.trades[int(i)].add(code[:4])

    def at(self, lonlat):
        found = self.tree.query(lonlat, predicate="intersects")
        return (self.lots[found[0]], self.trades.get(int(found[0]), set())) if len(found) else (None, set())


class Neighbourhoods:
    def __init__(self, path=DATA / "neighbourhoods.json"):
        rows = json.loads(path.read_text())
        self.names = [r["name"] for r in rows for _ in r["outlines"]]
        self.tree = STRtree([Polygon(o) for r in rows for o in r["outlines"]])

    def at(self, x, z):
        i = self.tree.nearest(Point(x / 10, z / 10))
        return self.names[i]


def tenants():
    """The trade on each shop front, from the storefront catalogue."""
    unpack = "process.stdout.write(require('zlib').brotliDecompressSync(require('fs').readFileSync(process.argv[1])))"
    raw = subprocess.run(["node", "-e", unpack, str(PLACES)], check=True, capture_output=True).stdout
    shops = json.loads(raw)["shops"]
    return STRtree([Point(s["x"] * 10, s["z"] * 10) for s in shops]), [PROGRAMMES.get(s["c"]) for s in shops]


# ── The decision ──
def use_of(b, lot):
    """What a building is for, by floor area where the records have it."""
    if lot is None:
        return "house" if b["home"] and b["front"] < 160 else "flats" if b["home"] else "shops" if b["ground"] == 1 else "industry"
    work = max(("office", lot["mips"]), ("industry", lot["pdr"]), ("civic", lot["cie"] + lot["med"]), ("shops", lot["retail"]), key=lambda v: v[1])
    homes = lot["units"]
    if lot["visitor"] > 5000 and lot["visitor"] > homes * 600:
        return "hotel"
    if homes and homes * 900 >= work[1] * 0.6:
        if (lot["retail"] > 0 or b["ground"] == 1) and homes > 1:
            return "mixed"
        return "house" if homes == 1 else "flats" if homes <= 4 else "apartments"
    if work[1] > 0:
        return work[0]
    return "shops" if b["ground"] == 1 else "flats" if b["home"] else "industry"


def year_of(lot, hood, roll):
    """The records write 1900 for a year nobody knew, which means before the fire of 1906."""
    year = lot["year"] if lot else 0
    if year == 1900:
        return (1883, 1889, 1893, 1896, 1902)[roll % 5]
    return year if 1840 < year < 2030 else hood["years"][roll % 3]


def form_of(b, use, year, trades, programme, hood, rules, roll):
    fits = lambda n: rules["types"][n]["storeys"][0] <= b["storeys"] <= rules["types"][n]["storeys"][1] and rules["types"][n]["front"][0] <= b["front"] <= rules["types"][n]["front"][1]
    # What happens inside decides some fronts by itself.
    if programme == "Supermarket" and use == "shops":
        for n in ("BigBox", "Supermarket"):
            if fits(n) and (n == "Supermarket" or b["front"] > 600):
                return n
    if programme == "Bank" and use in ("shops", "office") and year < 1935 and fits("BankHall"):
        return "BankHall"
    if trades & set(DEALER) and use in ("shops", "industry") and b["storeys"] <= 5 and fits("CarShowroom"):
        return "CarShowroom"
    if (trades & set(REPAIR) or use == "industry" and b["ground"] == 2) and use in ("shops", "industry") and year < 1960 and fits("GarageBuilding"):
        return "GarageBuilding"
    if use == "civic" and trades & set(WORSHIP) and fits("Church"):
        return "Church"
    if use == "civic" and trades & set(SCHOOL) and fits("School"):
        return "School"
    weights = next(m for last, m in rules["mixes"][use] if year <= last)
    # A neighbourhood's own types join in wherever their years do.
    weights = dict(weights)
    if year < 1945:
        for n in ("ChinatownShops", "ChinatownAssociation"):
            if n in hood.get("types", {}) and use in ("mixed", "shops", "apartments", "flats", "hotel", "civic"):
                weights[n] = 1 if n == "ChinatownShops" or b["storeys"] >= 3 else 0
        if "MissionRevival" in hood.get("types", {}) and use in ("shops", "mixed") and 1912 < year:
            weights.setdefault("MissionRevival", 1)
        if hood.get("types", {}).get("ResidentialHotel", 0) > 2 and use in ("apartments", "mixed"):
            weights["ResidentialHotel"] = 1
    weights = {n: w * hood.get("types", {}).get(n, 1) for n, w in weights.items()}
    fit = {n: w for n, w in weights.items() if w > 0 and fits(n)}
    if fit:
        return draw(fit, roll)
    # Too high or too wide for all of them: the nearest type of its years that does fit.
    tall = (["TerracottaOffice", "ApartmentHouse", "EdwardianFlats"] if year < 1945 else ["CurtainWall", "MidcenturyApartments", "TerracedBlock", "ModernInfill"])
    low = (["CommercialRow", "WorkersCottage"] if year < 1945 else ["MidcenturyHouse", "ModernInfill", "CommercialRow"])
    if use in ("house", "flats") and b["storeys"] <= 3:
        tall, low = low, tall
    return next((n for n in tall + low if fits(n)), "Plain")


# ── Colours ──
def lab(rgb):
    """Linear sRGB to CIE Lab (D65)."""
    m = np.array([[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]])
    t = np.asarray(rgb) @ m.T / np.array([0.9505, 1.0, 1.089])
    f = np.where(t > 0.008856, np.cbrt(t), 7.787 * t + 16 / 116)
    return np.stack([116 * f[..., 1] - 16, 500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])], -1)


MOST_SCHEMES = 4095


def dress(wall):
    """A wall as the game paints it, from the wall as it was photographed. Photographs of a narrow street are dark and
    their paint greyer than the eye takes it, so the wall gains light and colour but keeps its hue. White and pale grey
    walls become warm whites."""
    light, a, b = wall
    light += max(0.0, 80 - light) * 0.3
    colour = math.hypot(a, b)
    if colour < 5 and light > 62:
        return np.array([light, a + 1, max(b, 0) + 8])
    much = 1.0 if colour < 5 else 1.5 if colour < 30 else 1.2
    return np.array([light, a * much, b * much])


class Colours:
    """The designed schemes, the walls that were measured, and the schemes made by painting the one in the other's colour.

    A designed scheme says which colours go together. A measured wall says which colour the real one is. A building that
    was measured keeps the trim, sash and door of the scheme nearest to it and gets its own wall. One that was not takes
    after a measured one of its kind in its own neighbourhood."""

    def __init__(self, rules, measured=COLOURS):
        self.schemes = json.loads((DATA / "schemes.json").read_text())
        self.designed = len(self.schemes)
        script = "import('./engine/page/palette.ts').then(m=>console.log(JSON.stringify([...m.palette()])))"
        table = np.array(json.loads(subprocess.run(["node", "-e", script], check=True, capture_output=True, cwd=SF.parents[1]).stdout)).reshape(-1, 4)[:, :3]
        self.names = [f"g{i}" for i in range(15)] + [f"{h}.{t}" for h in range(24) for t in range(10)]
        self.table = lab(table[1:256])
        self.lab = np.array([self.of(s["body"]) for s in self.schemes])
        self.bold = np.array([s["id"] in rules["bold"] for s in self.schemes])
        self.fit = defaultdict(list)
        for i, s in enumerate(self.schemes):
            for f in dict.fromkeys(s["for"]):
                self.fit[f].append(i)
        self.made, self.pool = {}, defaultdict(list)
        self.walls = {}
        if measured.exists():
            for line in measured.open():
                r = json.loads(line)
                body, street = r.get("body"), r.get("street")
                # One sunlit view that agrees with itself is worth more than a guess.
                if body and (body["trust"] >= 1 or (body["lit"] >= 1 and body["spread"] < 10 and body["lab"][0] >= 45)):
                    x, z, w, d = r["key"]
                    self.walls[(x, z, x + w, z + d)] = (dress(body["lab"]), dress(street["lab"]) if street and street["trust"] >= 1 else None)

    def of(self, paint):
        return self.table[self.names.index(paint.split()[1])]

    def paint(self, wanted):
        """The palette's name for the colour nearest to `wanted`."""
        return self.names[int(np.argmin(np.linalg.norm((self.table - wanted) * (0.7, 1, 1), axis=1)))]

    def near(self, wall, form, taken, roll):
        """The scheme for a measured wall: one of the nearest designed ones, but not the one next door, in the wall's colour."""
        wanted, street = wall
        own = self.fit.get(form) or range(self.designed)
        off = {i: float(np.linalg.norm((self.lab[i] - wanted) * (0.6, 1, 1))) for i in own}
        best = sorted(own, key=off.get)
        close = [i for i in best if off[i] < off[best[0]] + 12][:4]
        free = [i for i in close if i not in taken] or close
        like = free[roll % len(free)]
        s = self.schemes[like]
        # Cedar, zinc and glass are what they are: only paint, stucco, stone and brick take a colour.
        if s["body"].split()[0] in ("wood", "steel", "glass") or off[like] < 6 and street is None:
            return like
        paint = lambda part, name: f"{s[part].split()[0]} {name}"
        body = paint("body", self.paint(wanted))
        base = s["base"]
        if street is not None:
            base = paint("base", self.paint(street))
        elif np.linalg.norm((self.of(s["base"]) - self.of(s["body"]))[1:]) < 15:
            # The street storey is the wall's own colour, a shade deeper, wherever the designed one is.
            base = paint("base", self.paint(self.of(body) - (12, 0, 0)))
        key = (like, body, base)
        if key not in self.made:
            if len(self.schemes) >= MOST_SCHEMES:
                return like
            self.made[key] = len(self.schemes)
            self.schemes.append({**s, "id": f"{s['id']}-{len(self.schemes)}", "body": body, "base": base})
        return self.made[key]

    def guess(self, form, hood, bold, taken, roll):
        pool = self.pool.get((hood, form), ())
        if len(pool) >= 6 and roll % 100 < 75:
            free = [i for i in pool if i not in taken] or pool
            return free[(roll >> 10) % len(free)]
        own = self.fit.get(form) or list(range(self.designed))
        some = [i for i in own if self.bold[i] == (roll % 1000 < bold * 1000)] or own
        free = [i for i in some if i not in taken] or some
        return free[(roll >> 10) % len(free)]


def plan(found, records, hoods, rules, colours, shops):
    tree, trades_on = shops
    out, taken, painted = {}, {}, []
    # Along a street first, so that the house next door is known.
    order = sorted(found, key=lambda k: ((k[0] + k[2]) // 1000, (k[1] + k[3]) // 1000, k))
    for key in order:
        b = found[key]
        poly = outline(b["verts"])
        c = poly.representative_point()
        name = hoods.at(c.x, c.y)
        hood = {**rules["neighbourhoods"]["default"], **rules["neighbourhoods"].get(name, {})}
        lot, trades = records.at(Point(UTM.transform(500000 + c.x / 10, 4250000 - c.y / 10)))
        roll = mix(*key)
        use, year = use_of(b, lot), year_of(lot, hood, roll >> 3)
        on = {trades_on[i] for i in tree.query(poly, predicate="dwithin", distance=15)} if b["ground"] == 1 else set()
        programme = next((p for p in FIRST if p in on), "Shop" if b["ground"] == 1 else "Lobby" if b["ground"] == 4 else "None")
        if trades & set(DEALER) and b["ground"] == 1:
            programme = "CarShowroom"
        elif trades & set(REPAIR) and b["ground"] in (1, 2, 3) and not b["home"]:
            programme = "CarRepair"
        elif programme in ("Shop", "Grocery") and b["corner"] and b["home"] and lot and lot["retail"] < 2500 and "Grocery" in on:
            programme = "CornerShop"
        # A builder put up a whole row at once: houses of one year on one block share their type.
        row = mix(key[0] // 700, key[1] // 700, year // 3, use == "house") if use in ("house", "flats") else roll
        form = form_of(b, use, year, trades, programme, hood, rules, row if b["front"] else roll) if b["front"] >= 20 else "Plain"
        if programme == "Supermarket" and form == "BigBox":
            programme = "BigBox"
        base = form if form != "Plain" else {"house": "EdwardianFlats", "industry": "IndustrialShed", "office": "TerracottaOffice"}.get(use, "EdwardianFlats" if year < 1920 else "StuccoRow" if year < 1995 else "ModernInfill")
        out[key] = {"form": form, "scheme": 0, "programme": programme, "age": (roll >> 21) % 3, "variant": roll >> 24 & 15, "hood": name, "use": use, "year": year, "measured": key in colours.walls}
        painted.append((key not in colours.walls, len(painted), key, base, (c.x, c.y), roll, hood["bold"]))
    # The measured walls first: the others take after them, and keep clear of the ones next door.
    for guessed, _, key, base, (x, z), roll, bold in sorted(painted):
        grid = (int(x) // 150, int(z) // 150)
        near = [s for i in (-1, 0, 1) for j in (-1, 0, 1) for (u, v), s in taken.get((grid[0] + i, grid[1] + j), []) if abs(u - x) + abs(v - z) < 160]
        name = out[key]["hood"]
        if guessed:
            scheme = colours.guess(base, name, bold, near, roll)
        else:
            scheme = colours.near(colours.walls[key], base, near, roll)
            colours.pool[name, base].append(scheme)
        taken.setdefault(grid, []).append(((x, z), scheme))
        out[key]["scheme"] = scheme
    return out


def encode(made):
    """The keys, ascending, then the words, as architecture.rs reads them."""
    kinds = json.loads((DATA / "forms.json").read_text())
    form, programme = ({n: i for i, n in enumerate(kinds[k])} for k in ("forms", "programmes"))
    corner = lambda v: min(2**21 - 1, max(0, v + 2**20))
    size = lambda v: min(2047, max(0, v))
    rows = sorted((corner(k[0]) << 43 | corner(k[1]) << 22 | size(k[2] - k[0]) << 11 | size(k[3] - k[1]),
                   form[r["form"]] | (r["scheme"] & 1023) << 6 | (r["scheme"] >> 10) << 27 | programme[r["programme"]] << 16 | r["age"] << 21 | r["variant"] << 23) for k, r in made.items())
    # Two outlines with the same bounds would be told apart by nothing.
    rows = [r for i, r in enumerate(rows) if not i or r[0] != rows[i - 1][0]]
    return np.array([r[0] for r in rows], "<u8").tobytes() + np.array([r[1] for r in rows], "<u4").tobytes(), len(rows)


def write_outlines(source):
    """The neighbourhoods in the world's own metres, to 8 m."""
    from pyproj import Transformer

    to = Transformer.from_crs(4326, 26910, always_xy=True)
    rows = []
    for f in json.loads(source.read_text())["features"]:
        parts = shape(f["geometry"])
        rings = []
        for p in getattr(parts, "geoms", [parts]):
            e, n = to.transform(*np.array(p.exterior.coords)[:, :2].T)
            ring = Polygon(np.stack([np.asarray(e) - 500000, 4250000 - np.asarray(n)], 1)).simplify(8)
            if ring.area > 20000:
                rings.append([[round(x), round(z)] for x, z in ring.exterior.coords[:-1]])
        rows.append({"name": f["properties"]["nhood"], "outlines": rings})
    rows.sort(key=lambda r: r["name"])
    (DATA / "neighbourhoods.json").write_text("[\n" + ",\n".join(json.dumps(r, separators=(",", ":")) for r in rows) + "\n]\n")
    print(f"  {len(rows)} neighbourhoods")


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    args.add_argument("--dist", type=Path)
    args.add_argument("--inputs", type=Path, default=INPUTS)
    args.add_argument("--colours", type=Path, default=COLOURS)
    args.add_argument("--outlines", type=Path)
    args.add_argument("--out", type=Path, default=DATA / "city.bin.br")
    args.add_argument("--report", type=Path, help="write every decision as JSON lines")
    args = args.parse_args()
    if args.outlines:
        write_outlines(args.outlines)
        raise SystemExit
    if not args.dist:
        raise SystemExit("--dist: the built city whose outlines are asked about")
    rules = json.loads((DATA / "streets.json").read_text())
    found = outlines(args.dist)
    print(f"  {len(found)} outlines")
    colours = Colours(rules, args.colours)
    made = plan(found, Records(args.inputs), Neighbourhoods(), rules, colours, tenants())
    raw, count = encode(made)
    pack = "const z=require('zlib'),f=require('fs');f.writeFileSync(process.argv[1],z.brotliCompressSync(f.readFileSync(0),{params:{[z.constants.BROTLI_PARAM_QUALITY]:11,[z.constants.BROTLI_PARAM_LGWIN]:24}}))"
    subprocess.run(["node", "-e", pack, str(args.out)], input=raw, check=True)
    # The schemes the measured walls made, numbered on from the designed ones.
    made_schemes = [{k: v for k, v in s.items() if k != "for"} for s in colours.schemes[colours.designed:]]
    beside = args.out.with_name(args.out.name.split(".")[0] + "-schemes.json")
    beside.write_text("[" + ",".join("\n  " + json.dumps(s) for s in made_schemes) + "\n]\n")
    print(f"  {count} buildings, {sum(r['measured'] for r in made.values())} with a measured wall -> {args.out} ({args.out.stat().st_size} bytes)")
    for name, of in sorted({r["hood"]: None for r in made.values()}.items()):
        rows = Counter(r["form"] for r in made.values() if r["hood"] == name)
        print(f"  {name}: {sum(rows.values())}  " + ", ".join(f"{n} {c * 100 // sum(rows.values())}%" for n, c in rows.most_common(6)))
    print("  programmes:", dict(Counter(r["programme"] for r in made.values())))
    if args.report:
        with args.report.open("w") as f:
            for k, r in made.items():
                f.write(json.dumps({"key": [k[0], k[1], k[2] - k[0], k[3] - k[1]], **r}) + "\n")
