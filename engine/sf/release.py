"""Assemble and pin a local static release from full_run.py's verified outputs."""

from contextlib import closing, nullcontext
import os
import argparse
import fcntl
import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bay"))
from compact_store import TileStore, link_libraries, read as read_base
import evidence_tile

CREDITS = [
    "U.S. Geological Survey 3DEP",
    "USGS, USDA, The National Map: Orthoimagery (NAIP)",
    "City and County of San Francisco (DataSF) — PDDL 1.0; parcel land use — CC0 1.0",
    "© OpenStreetMap contributors, Overture Maps Foundation — ODbL 1.0 (https://www.openstreetmap.org/copyright)",
    "Terrain: Mapterhorn (USGS 3DEP; https://mapterhorn.com/attribution/)",
    "Street colours and sign observations adapted from © Mapillary and contributing photographers (CC BY-SA 4.0)",
]
# What the generated buildings of a whole city go by, past what the survey they stand on is already credited with.
HOUSES_CREDIT = (
    "Generated buildings: designs of some towers read off photographs on Wikimedia Commons by Dead.rabbit, Minesweeper, "
    "The wub, DestinationFearFan, Eric Hunt, BriefEdits, Beyond My Ken, Clyde Charles Brown, Sanfranman59, mutante and "
    "Supercarwaar (CC BY-SA), Gianluca Cogoli and Wojtek Szkutnik (CC BY 3.0), Daderot and others (CC0, public domain); "
    "heights and floors: San Francisco Planning, DataSF"
)


def encode(data):
    return (
        json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        + "\n"
    ).encode()


def library(kind, source, inventory, record):
    """The `life` or `cars` section: its producer's index and every object it lists, the streetcar routes with life."""
    idx = source / "index.json"
    index_record = record(idx, f"{kind}/index.json")
    listing = json.loads(idx.read_text())
    if listing.get("version") != 1:
        raise ValueError(f"unknown {kind} index")
    if kind == "life":
        entries = list(listing["life"].items())
        if listing.get("frame") != inventory["frame"] or set(listing["life"]) != set(
            inventory["names"]
        ):
            raise ValueError("life index does not cover exactly this release")
        if "transit" in listing:
            entries.append(("transit", listing["transit"]))
    else:
        entries = [(r["id"], r) for r in listing["cars"]]
    objects = {}
    for key, row in entries:
        if (
            not re.fullmatch(r"[a-zA-Z0-9_.-]+", key)
            or key in (".", "..", "index")
            or key in objects
            or row["path"] != key + ".json"
        ):
            raise ValueError(f"invalid {kind} object")
        rec = record(source / row["path"], kind + "/" + row["path"])
        if rec["sha256"] != row["sha256"] or rec["bytes"] != row["bytes"]:
            raise ValueError(f"{kind}/{key} differs from its index")
        objects[key] = rec
        if kind == "cars":
            for name in hero_sidecars(json.loads((source / row["path"]).read_text())):
                side = record(source / name, "cars/" + name)
                if side["sha256"] != name.split(".")[0]:
                    raise ValueError(f"cars/{name} differs from its name")
                objects[name] = side
    return {"index": index_record, "objects": objects}


def hero_sidecars(car):
    """The files a baked hero car's record names beside it (sf/cars.mjs `writeBakedCar`): its mesh and far mesh
    (`.hms`), its sub-meshes and its surface mask (`.png`), each named by its own SHA-256 (#712: the Caliber
    Interceptor is the first hero car in a release, and the street draws it from them)."""
    refs = [car.get("heroMesh"), car.get("heroLod1"), car.get("heroSurfaceMask")]
    refs += [(sub or {}).get("descriptor") for sub in car.get("heroSubMeshes") or []]
    names = []
    husk = car.get("husk")
    if isinstance(husk, dict) and "desktop" in husk:
        for key in ("desktop", "phone", "wheel"):
            if key == "wheel" and key not in husk:
                continue
            ref = husk.get(key)
            url = ref.get("url") if isinstance(ref, dict) else None
            if not isinstance(url, str) or not re.fullmatch(r"[0-9a-f]{64}\.bin", url) or url[:-4] != ref.get("sha256"):
                raise ValueError(f"invalid Factory {key} pack: {url!r}")
            names.append(url)
    sculpted = car.get("sculpted")
    if isinstance(sculpted, dict):
        parts = [("base", ".vlod", sculpted.get("base")), ("hi", ".glb", sculpted.get("hi"))]
        if "lods" in sculpted:
            lods = sculpted["lods"]
            if not isinstance(lods, list) or len(lods) != 4:
                raise ValueError("invalid sculpted lods: expected L1-L4")
            parts.extend((f"L{i}", ".glb", ref) for i, ref in enumerate(lods, 1))
        if "understructure" in sculpted:
            parts.append(("understructure", ".glb", sculpted["understructure"]))
        for key, ext, ref in parts:
            url = ref.get("url") if isinstance(ref, dict) else None
            if (
                not isinstance(url, str)
                or not re.fullmatch(r"[0-9a-f]{64}" + re.escape(ext), url)
                or url[: -len(ext)] != ref.get("sha256")
            ):
                raise ValueError(f"invalid sculpted {key} sidecar: {url!r}")
            if url not in names:
                names.append(url)
    for ref in refs:
        if ref is None:
            continue
        url = ref.get("url") if isinstance(ref, dict) else None
        if not isinstance(url, str) or not re.fullmatch(r"[0-9a-f]{64}\.(hms|png)", url) or url.split(".")[0] != ref.get("sha256"):
            raise ValueError(f"invalid hero sidecar: {url!r}")
        if url not in names:
            names.append(url)
    return names


def shown(tiles):
    """The digest of a far listing's tiles, as sf/far/landing.mjs names the ones it cut its faces from."""
    lines = (" ".join([key, *(row["sha256"] if row else "-" for row in tiles[key])]) + "\n" for key in sorted(tiles))
    return hashlib.sha256("".join(lines).encode()).hexdigest()


def cut(source, far, record):
    """The `far.landing` section: sf/far/landing.mjs's listing, each tile's cut checked and recorded like a band's."""
    listing = json.loads((source / "landing.json").read_text())
    eye = listing.get("eye")
    if listing.get("version") != 1 or not (
        isinstance(eye, list) and len(eye) == 3 and all(isinstance(v, (int, float)) for v in eye)
    ):
        raise ValueError("unknown landing cut")
    if listing.get("of") != shown(far["tiles"]):
        raise ValueError("the landing was cut from other far tiles than this release has: cut it again")
    for key, row in listing["tiles"].items():
        path = f"far/landing/{key}.far"
        if key not in far["tiles"] or row["path"] != path or record(source / path, path) != row:
            raise ValueError(f"invalid landing object: {path}")
    return listing


def listed_tiles(listing, field):
    keys = listing.get(field, [])
    if not isinstance(keys, list) or any(not isinstance(k, str) or k not in listing["tiles"] for k in keys):
        raise ValueError(f"{field} must name tiles in this far listing")
    return set(keys)


def city(houses, survey, record):
    """The `houses` section: a whole-city pack of bay/bake_city.py, by the note beside it, made from `survey`."""
    note = json.loads(houses.with_suffix(".json").read_text())
    mine = record(houses, "houses/city.hse")
    if note.get("whole") is not True or note.get("sha256") != mine["sha256"]:
        raise ValueError(f"{houses} is not the whole city its note tells of")
    if note["survey"] != survey:
        raise ValueError(f"{houses} was made from survey {note['survey']}, and this release stands on {survey}")
    return {**mine, **{key: note[key] for key in ("whole", "survey", "houses", "buildings")}}


def restock(out, life=None, cars=None, landing=None, base=None, far=None, houses=None, coarse=None):
    """Stage a pinned release again with new street life, vehicles, far tiles or landing cut; every other object stays
    as it is. `far` is a far.json whose tiles replace the base's tiles of the same keys (each checked as `generate`
    checks them), along with the ground ownership of those keys. Its `wedge` and `light`, where supplied,
    replace the base's.

    `houses` is a generated building for every building of the city (bay/bake_city.py). It comes with the far tiles and
    the `coarse.json` tiles baked from that very pack (sf/far/houses.mjs, sf/far/coarse.mjs), so that no distance shows
    another city. After that, far and coarse tiles go in only with the pack they show.

    The candidate's tiles, names, graphs and far bands are the base release's own (OUT's pin unless --base names
    another), so its panel scores carry over unchanged; it is staged beside it (APFS clones, the old release untouched)
    and its digest printed, for sf/pilot/current.json to name."""
    release = base or json.loads((out / "current.json").read_text())["release"]
    old = out / "releases" / release
    body = (old / "manifest.json").read_bytes()
    if hashlib.sha256(body).hexdigest() != release:
        raise ValueError("base manifest differs from its digest")
    inventory = json.loads(body)
    files = {}

    def record(path, name):
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        files[name] = path, digest
        return {"path": name, "sha256": digest, "bytes": path.stat().st_size}

    def listed(folder, row, was):
        """The object a listing names. A baker writes the ones it changed; the rest are the base's or its survey's."""
        source = folder / row["path"]
        if not source.is_file():
            if row == was:
                return row
            source = out / "releases" / inventory.get("houses", {}).get("survey", release) / row["path"]
        return record(source, row["path"])

    replaced = [kind for kind, source in (("life", life), ("cars", cars)) if source]
    for kind in replaced:
        inventory[kind] = library(kind, life if kind == "life" else cars, inventory, record)
    gone = []
    if houses:
        inventory["houses"] = city(houses, inventory.get("houses", {}).get("survey", release), record)
        inventory["credits"] = [c for c in inventory.get("credits", []) if c != HOUSES_CREDIT] + [HOUSES_CREDIT]
        if not far or not coarse:
            raise ValueError("a new city needs the far and coarse tiles baked from it: pass --far and --coarse too")
        if set(json.loads(far.read_text())["tiles"]) != set(inventory.get("far", {}).get("tiles", {})):
            raise ValueError(f"{far} lists a part of the far model, and the rest would show the city before this one")
    for told in (far, coarse and coarse / "coarse.json"):
        if told and json.loads(told.read_text()).get("houses") != inventory.get("houses", {}).get("sha256"):
            raise ValueError(f"{told} shows other buildings than this release has: bake it from the release's own pack")
    if coarse:
        if (old / ".bay-store").exists():
            raise ValueError("export the compact store before its coarse tiles change")
        incoming = {level["level"]: level for level in json.loads((coarse / "coarse.json").read_text())["levels"]}
        if set(incoming) != {1, 2}:
            raise ValueError("coarse tiles are levels 1 and 2")
        for mine in inventory["levels"]:
            level = incoming.get(mine["level"])
            if not level:
                continue
            if {**level, "tiles": 0} != {**mine, "tiles": 0} or set(level["tiles"]) != set(mine["tiles"]):
                raise ValueError(f"level {mine['level']} is not the base's")
            for key, row in level["tiles"].items():
                was = mine["tiles"][key]
                if row["path"] != was["path"] or listed(coarse, row, was) != row:
                    raise ValueError(f"invalid coarse object: {row['path']}")
            mine["tiles"] = level["tiles"]
    if far:
        listing = json.loads(far.read_text())
        mine = inventory.get("far")
        if not mine or any(listing.get(k) != mine[k] for k in ("version", "size", "bands", "lods")):
            raise ValueError("far tiles need a release with the same far model")
        incoming = {field: listed_tiles(listing, field) for field in ("ground", "landmarks")}
        if incoming["ground"] & incoming["landmarks"]:
            raise ValueError("a landmark-only tile cannot certify ground coverage")
        changed = {key for key, bands in listing["tiles"].items() if bands != mine["tiles"].get(key)}
        for field, opposite in (("ground", "landmarks"), ("landmarks", "ground")):
            known = listed_tiles(mine, field)
            # An older producer cannot attest to coverage. Identical band bytes preserve
            # existing knowledge unless the incoming producer explicitly says otherwise.
            known.difference_update(listing["tiles"] if field in listing else changed)
            known.difference_update(incoming[opposite])
            known.update(incoming[field])
            if known or field in listing:
                mine[field] = sorted(known)
            else:
                mine.pop(field, None)
        for key, bands in listing["tiles"].items():
            if key not in mine["tiles"] or len(bands) != 3:
                raise ValueError(f"far tile {key} is not the base's")
            for band, row in enumerate(bands):
                path = f"far/{band}/{key}.far"
                if row is None:
                    gone.append(path)
                elif row["path"] != path or listed(far.parent, row, mine["tiles"][key][band]) != row:
                    raise ValueError(f"invalid far object: {path}")
            mine["tiles"][key] = bands
        # A cut holds the faces seen past the others, so any tile can change it, one it has nothing of too. Without a cut
        # the first view draws the tiles themselves.
        if changed:
            mine.pop("landing", None)
        for key in ("wedge", "light"):
            if key in listing:
                mine[key] = listing[key]
        if listing.get("credit"):
            # A partial restock can leave both generations of survey data in use.
            previous = mine.get("credit", "")
            sources = [source for line in (previous, listing["credit"]) for source in line.split("; ") if source]
            mine["credit"] = "; ".join(dict.fromkeys(sources))
            inventory["credits"] = [c for c in inventory.get("credits", []) if c != previous and c != mine["credit"]]
            inventory["credits"].append(mine["credit"])
    if landing:
        if "far" not in inventory:
            raise ValueError("a landing cut needs a release with a far model")
        inventory["far"]["landing"] = cut(landing, inventory["far"], record)
    if not files:
        raise ValueError("nothing to restock: pass --life, --cars, --far, --landing or --houses")
    manifest = encode(inventory)
    digest = hashlib.sha256(manifest).hexdigest()
    dest = out / "releases" / digest
    if dest.exists():
        raise ValueError(f"{dest} already exists")
    with TemporaryDirectory(prefix=".restock-", dir=dest.parent) as work:
        tmp = Path(work) / "release"
        tmp.mkdir()
        for entry in old.iterdir():
            if entry.name in (*replaced, "manifest.json") or entry.name.startswith(("panel-", ".")):
                continue
            target = tmp / entry.name
            written = {"far": far or landing, "tiles": coarse, "houses": houses}
            if entry.is_symlink() and not written.get(entry.name):
                target.symlink_to(os.readlink(entry))
            elif sys.platform == "darwin":
                subprocess.run(["/bin/cp", "-cRL", entry, target], check=True)
            elif entry.is_dir():
                shutil.copytree(entry, target)
            else:
                shutil.copy2(entry, target)
        if landing or (far and "landing" not in inventory["far"]):
            shutil.rmtree(tmp / "far" / "landing", ignore_errors=True)
        for path in gone:
            (tmp / path).unlink(missing_ok=True)
        if (old / ".bay-store").is_symlink():
            (tmp / ".bay-store").symlink_to(os.readlink(old / ".bay-store"))
        for name, (source, expected) in files.items():
            target = tmp / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.unlink(missing_ok=True)
            shutil.copyfile(source, target)
            with target.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                    raise ValueError(f"{name} changed while restocking")
        (tmp / "manifest.json").write_bytes(manifest)
        tmp.rename(dest)
    print(digest, "staged with", len(files), "new objects; everything else as", release)
    return digest


def generate(
    root,
    out,
    inventory_only=False,
    graph_dir=None,
    far_index=None,
    panel=None,
    core=None,
    life=None,
    cars=None,
    paint=None,
    compact_store=None,
    facades=None,
):
    packs = root / "packs"
    index = json.loads((packs / "tiles/index.json").read_text())
    state = json.loads((root / "state.json").read_text())
    verified = {k: v for task in state["done"].values() for k, v in task.items()}
    frame = "10n4250"
    reviews, credit = evidence_tile.load_reviewed(
        facades or Path(evidence_tile.__file__).with_name("evidence-reviewed-sf.json"), frame
    )
    credits = list(dict.fromkeys([*CREDITS, credit]))
    if any(path.endswith(".fixtures.json.gz") for path in verified):
        credits.append("Street lamps and trolley wires: San Francisco Public Works")
    files = {}
    verified_files = {}

    def record(path, name, checkpoint=True):
        if path.suffix == ".bay" and not path.exists():
            body = read_base(path)
            digest, length = hashlib.sha256(body).hexdigest(), len(body)
        else:
            with path.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
                length = path.stat().st_size
        if checkpoint and verified.get(str(path.relative_to(root))) != digest:
            raise ValueError(f"{path} absent or changed since verification")
        files[name] = path
        verified_files[name] = digest
        return {"path": name, "sha256": digest, "bytes": length}

    out.mkdir(parents=True, exist_ok=True)
    wall_faces = None
    if paint:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bay"))
        from city_panel import accepted_faces
        from paint_tile import apply, prototype

        wall_faces = accepted_faces(paint)
        structures = prototype(root)

    def finish_tile(data, reviewed):
        if wall_faces is not None:
            data = apply(data, wall_faces, structures)
        if reviewed:
            data = evidence_tile.apply(data, reviewed, reviewed=True)
        return data

    levels = []
    with (
        closing(TileStore(compact_store)) if compact_store else nullcontext(None)
    ) as store:
        for level, spec in enumerate(index["levels"]):
            tiles = {}
            for x, z in sorted(index["tiles"][level]):
                key = f"{x}_{z}"
                path = f"tiles/{level}/{key}.bay"
                if key in tiles:
                    raise ValueError("duplicate tile")
                source = packs / path
                reviewed = reviews.get((x, z)) if level == 0 else None
                if store is not None:
                    data = read_base(source)
                    if hashlib.sha256(data).hexdigest() != verified.get(
                        str(source.relative_to(root))
                    ):
                        raise ValueError(f"tile changed since checkpoint: {source}")
                    data = finish_tile(data, reviewed)
                    if shutil.disk_usage(out).free < 17 * 2**30:
                        raise ValueError(
                            "disk reserve reached before compact release tile"
                        )
                    tiles[key] = dict(
                        path=path, bytes=len(data), sha256=store.put(data)
                    )
                else:
                    tiles[key] = record(source, path)
                    if wall_faces is not None or reviewed:
                        if wall_faces is not None and shutil.disk_usage(out.parent).free < 17 * 2**30:
                            raise ValueError("disk reserve reached; staging can resume")
                        data = read_base(source)
                        if hashlib.sha256(data).hexdigest() != tiles[key]["sha256"]:
                            raise ValueError(f"tile changed since checkpoint: {source}")
                        blob = finish_tile(data, reviewed)
                        sha = hashlib.sha256(blob).hexdigest()
                        if sha != tiles[key]["sha256"]:
                            cache = out / ".paint-objects" / sha
                            cache.parent.mkdir(parents=True, exist_ok=True)
                            if not cache.exists():
                                import tempfile

                                with tempfile.NamedTemporaryFile(
                                    dir=cache.parent, delete=False
                                ) as f:
                                    f.write(blob)
                                    tmp = Path(f.name)
                                tmp.replace(cache)
                            tiles[key] = record(cache, path, False)
                            if tiles[key]["sha256"] != sha:
                                raise ValueError("paint tile cache changed")
            sea = sorted(f"{x}_{z}" for x, z in index["sea"][level])
            if len(set(sea)) != len(sea) or set(sea) & tiles.keys():
                raise ValueError("overlapping inventory")
            levels.append({**spec, "level": level, "tiles": tiles, "sea": sea})
    names = {
        s: record(packs / (s + ".json"), f"names/{s}.json")
        for s in sorted(index["squares"])
    }
    inventory = {
        "version": 1,
        "frame": frame,
        "levels": levels,
        "names": names,
        "credits": credits,
    }
    if graph_dir or (packs / "graph").is_dir():
        source = graph_dir or packs / "graph"
        inventory["graph"] = {
            s: record(source / (s + ".json"), f"graph/{s}.json", graph_dir is None)
            for s in names
        }
    for kind, source in (
        ("life", life or root / "life"),
        ("cars", cars or root / "cars"),
    ):
        if not source.exists() and not (life if kind == "life" else cars):
            continue
        inventory[kind] = library(
            kind,
            source,
            inventory,
            lambda path, name: record(path, name, False),
        )
    if far_index is None and state.get("farIndex") == "far.json":
        far_index = root / "far.json"
    if far_index:
        far = json.loads(far_index.read_text())
        if far.get("version") != 1 or far["size"] != 5000 or far["bands"] != [4, 1, 0]:
            raise ValueError("unsupported far inventory")
        if far.get("houses"):
            raise ValueError("these far tiles show generated buildings, which go into a release with their pack: --restock --houses")
        if listed_tiles(far, "ground") & listed_tiles(far, "landmarks"):
            raise ValueError("a landmark-only tile cannot certify ground coverage")
        for key, bands in far["tiles"].items():
            if (
                not re.fullmatch(r"-?(?:0|[1-9][0-9]*)_-?(?:0|[1-9][0-9]*)", key)
                or len(bands) != 3
            ):
                raise ValueError("invalid far tile key or bands")
            for band, row in enumerate(bands):
                if row is None:
                    continue
                path = f"far/{band}/{key}.far"
                if (
                    row["path"] != path
                    or record(far_index.parent / path, path, False) != row
                ):
                    raise ValueError(f"invalid far object: {path}")
        if far.get("credit"):
            inventory["credits"] = [*credits, far["credit"]]
        inventory["far"] = far
    manifest = encode(inventory)
    digest = hashlib.sha256(manifest).hexdigest()
    dest = out / "releases" / digest
    dest.mkdir(parents=True, exist_ok=True)
    with (out / f".stage-{digest}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if compact_store:
            locator = dest / ".bay-store"
            if locator.is_symlink():
                if locator.resolve() != Path(compact_store).resolve():
                    raise ValueError(
                        "release already references a different local store"
                    )
            else:
                locator.symlink_to(
                    os.path.relpath(Path(compact_store).resolve(), dest.resolve())
                )
        if compact_store and not inventory_only:
            link_libraries(Path(compact_store), dest, files, verified_files)
        elif not inventory_only:
            for name, source in files.items():
                path = dest / name
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.with_suffix(".part")
                if source.suffix == ".bay" and not source.exists():
                    tmp.write_bytes(read_base(source))
                elif sys.platform == "darwin":
                    # On the bake volume this produces an independent APFS clone.
                    subprocess.run(["/bin/cp", "-c", source, tmp], check=True)
                else:
                    shutil.copyfile(source, tmp)
                with tmp.open("rb") as stream:
                    if (
                        hashlib.file_digest(stream, "sha256").hexdigest()
                        != verified_files[name]
                    ):
                        raise ValueError(f"{name} changed while staging")
                tmp.replace(path)
        tmp = dest / "manifest.part"
        tmp.write_bytes(manifest)
        tmp.replace(dest / "manifest.json")
    # The manifest is available for a fixed-camera candidate run before promotion.
    # Recheck the preceding pin under the same lock that moves current.json.
    if panel is None or inventory_only:
        print(
            digest,
            len(files) + (sum(len(l["tiles"]) for l in levels) if compact_store else 0),
            "objects staged; panel required to promote",
        )
        return digest
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bay"))
    from panel_gate import check

    receipt = json.loads(panel.read_text())
    pointer = out / "current.json"
    with (out / ".promote.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = json.loads(pointer.read_text()) if pointer.exists() else {}
        prior = current.get("release")
        core = core or Path(__file__).resolve().parents[1] / "page/core.wasm"
        spec = Path(__file__).resolve().parents[1] / "bay/neighbourhoods.json"
        for name, source in (("coreSha256", core), ("panelSpecSha256", spec)):
            if hashlib.sha256(source.read_bytes()).hexdigest() != receipt.get(name):
                raise ValueError(
                    f"panel {name} differs from the tested renderer or camera panel"
                )
        if receipt["release"] != digest or receipt["previousRelease"] != prior:
            raise ValueError(
                "panel must describe this candidate and the current predecessor"
            )
        if prior is not None and not re.fullmatch("[a-f0-9]{64}", prior):
            raise ValueError("invalid predecessor digest")
        previous_hash = current.get("panelSha256")
        if previous_hash is not None and not re.fullmatch(
            "[a-f0-9]{64}", previous_hash
        ):
            raise ValueError("invalid predecessor panel digest")
        old = (
            out / "releases" / prior / f"panel-{previous_hash}.json"
            if previous_hash
            else None
        )
        floors = Path(__file__).resolve().parents[1] / "bay/panel-floors.json"
        if previous_hash is not None and (
            not old.is_file()
            or hashlib.sha256(old.read_bytes()).hexdigest() != current["panelSha256"]
        ):
            raise ValueError("preceding pin is missing its verified panel receipt")
        previous = (
            json.loads(old.read_text())["scores"]
            if old and old.exists()
            else json.loads(floors.read_text())
        )
        check(receipt["scores"], previous)
        # Save judge evidence outside the hashed runtime manifest.
        receipt_hash = hashlib.sha256(encode(receipt)).hexdigest()
        tmp = dest / "panel.part"
        tmp.write_bytes(encode(receipt))
        tmp.replace(dest / f"panel-{receipt_hash}.json")
        tmp = pointer.with_suffix(".part")
        tmp.write_bytes(
            encode(
                {
                    "version": 1,
                    "release": digest,
                    "panelSha256": receipt_hash,
                    "manifest": f"releases/{digest}/manifest.json",
                }
            )
        )
        tmp.replace(pointer)
    print(
        digest,
        len(files) + (sum(len(l["tiles"]) for l in levels) if compact_store else 0),
        "objects pinned; 32 views passed",
    )
    return digest


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("root", type=Path)
    cli.add_argument("out", type=Path)
    cli.add_argument(
        "--compact-store",
        type=Path,
        help="retain local tiles as shared zstd bases and SFPT rows",
    )
    cli.add_argument("--inventory-only", action="store_true")
    cli.add_argument(
        "--graphs",
        type=Path,
        help="standalone graph output for the original pilot checkpoint",
    )
    cli.add_argument(
        "--far", type=Path, help="far/far.json listing and its sibling band directories"
    )
    cli.add_argument("--panel", type=Path, help="scored release receipt for promotion")
    cli.add_argument(
        "--core", type=Path, help="tested core.wasm for this panel receipt"
    )
    cli.add_argument("--life", type=Path, help="life.py directory with its index")
    cli.add_argument("--cars", type=Path, help="cars.mjs directory with its index")
    cli.add_argument("--paint", type=Path, help="accepted city-paint batch receipt")
    cli.add_argument("--facades", type=Path, help="reviewed residential wall records (default: the SF set)")
    cli.add_argument(
        "--restock",
        action="store_true",
        help="stage OUT's pinned release again with only --life, --cars, --far, --landing or --houses new (ROOT unused)",
    )
    cli.add_argument("--landing", type=Path, help="sf/far/landing.mjs directory with its landing.json")
    cli.add_argument("--houses", type=Path, help="with --restock, a whole-city pack and its note (bay/bake_city.py)")
    cli.add_argument("--coarse", type=Path, help="with --houses, the sf/far/coarse.mjs directory baked from it")
    cli.add_argument("--base", help="with --restock, the staged release to start from instead of OUT's pin")
    args = cli.parse_args()
    if args.restock:
        if args.facades:
            cli.error("--facades needs a fresh tile stage")
        restock(args.out, args.life, args.cars, args.landing, args.base, args.far, args.houses, args.coarse)
        sys.exit()
    generate(
        args.root,
        args.out,
        args.inventory_only,
        args.graphs,
        args.far,
        args.panel,
        args.core,
        args.life,
        args.cars,
        args.paint,
        args.compact_store,
        args.facades,
    )
