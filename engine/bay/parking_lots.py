"""Extract surface parking lot polygons from open geodata for clean paved-lot rendering (#3232).

Intersects OSM `highway=service` + `service=parking_aisle` corridors with non-park DataSF
Land Use parcels (`open_space=False`), subtracts surveyed building footprints, and writes
compact `PKL1` polygons (`engine/sf/parking-lots.bin`) so surface parking lots render as
clean paved lots without grass, wildflowers, shrubs, or stray trees inside the lot while
preserving parks, civic plazas, street sidewalks, and residential yards.

Binary layout (`PKL1`, little-endian, 10 cm cell coordinates):
  b'PKL1'  u32 count
  For each polygon:
    i32 low_x, i32 low_z, i32 high_x, i32 high_z
    u16 vert_count (>= 3, <= 64)
    vert_count * (i16 dx, i16 dz)  # delta from (low_x, low_z) in cells

  ~/.village/engine/bay/venv/bin/python3 engine/bay/parking_lots.py
"""

import argparse
import gzip
import json
import struct
import zipfile
from pathlib import Path

import numpy as np
import shapely
from pyproj import Transformer
from shapely.geometry import LineString, Polygon, shape

SF = Path(__file__).resolve().parents[1] / "sf"
OUT = SF / "parking-lots.bin"
INPUTS = Path.home() / ".village/engine/bay/sf-450-city/inputs"
MAGIC = b"PKL1"
AISLE_BUFFER_CELLS = 85.0  # 8.5 m: half aisle + perpendicular parking stalls inside parcel
MIN_AREA_CELLS2 = 6000.0  # 60 m^2 minimum open lot patch
SIMPLIFY_CELLS = 12.0  # 1.2 m polygon simplification tolerance
MAX_VERTS = 64

TO_UTM = Transformer.from_crs("EPSG:4326", "EPSG:32610", always_xy=True)


def to_cell_xy(lon: float, lat: float) -> tuple[float, float]:
    e, n = TO_UTM.transform(lon, lat)
    return ((e - 500000.0) * 10.0, (4250000.0 - n) * 10.0)


def geom_to_cells(geom_dict: dict):
    g = shape(geom_dict)
    if not g.is_valid:
        g = shapely.make_valid(g)

    def xf(coords: np.ndarray) -> np.ndarray:
        e, n = TO_UTM.transform(coords[:, 0], coords[:, 1])
        return np.column_stack([(e - 500000.0) * 10.0, (4250000.0 - n) * 10.0])

    out = shapely.transform(g, xf)
    return out if out.is_valid else shapely.make_valid(out)


def iter_polygons(geom):
    if geom.is_empty:
        return
    if geom.geom_type == "Polygon":
        yield geom
    elif hasattr(geom, "geoms"):
        for sub in geom.geoms:
            yield from iter_polygons(sub)


def collect_square_parking_lots(inputs_dir: Path) -> list[list[tuple[int, int]]]:
    """Derives clean surface parking lot polygons across all SF survey squares."""
    seen_parcels: set[str] = set()
    polys: list[list[tuple[int, int]]] = []

    for zp in sorted(inputs_dir.glob("*.zip")):
        name = zp.stem
        osm_path = inputs_dir / f"{name}.json.gz"
        if not osm_path.exists():
            continue
        osm = json.loads(gzip.decompress(osm_path.read_bytes()))
        nodes = osm.get("nodes", {})
        aisle_lines: list[LineString] = []
        for way in osm.get("ways", {}).values():
            tags = way.get("tags", {})
            if tags.get("highway") == "service" and tags.get("service") == "parking_aisle":
                pts = [to_cell_xy(nodes[str(nid)][0], nodes[str(nid)][1]) for nid in way.get("nodes", []) if str(nid) in nodes]
                if len(pts) >= 2:
                    aisle_lines.append(LineString(pts))
        if not aisle_lines:
            continue
        aisle_area = shapely.union_all([line.buffer(AISLE_BUFFER_CELLS, cap_style="round") for line in aisle_lines])
        if not aisle_area.is_valid:
            aisle_area = shapely.make_valid(aisle_area)

        with zipfile.ZipFile(zp) as zf:
            landuse = json.loads(zf.read("landuse.geojson"))
            footprints = json.loads(zf.read("footprints.geojson"))

        bldg_geoms = []
        for f in footprints.get("features", []):
            if not f.get("geometry"):
                continue
            bg = geom_to_cells(f["geometry"])
            if bg.intersects(aisle_area):
                bldg_geoms.append(bg)
        bldg_union = shapely.union_all(bldg_geoms) if bldg_geoms else None
        if bldg_union is not None and not bldg_union.is_valid:
            bldg_union = shapely.make_valid(bldg_union)

        for f in landuse.get("features", []):
            if not f.get("geometry"):
                continue
            props = f.get("properties") or {}
            lot_id = str(props.get("mapblklot") or "")
            if lot_id and lot_id in seen_parcels:
                continue
            # Never touch parks or designated open spaces.
            if props.get("open_space"):
                continue
            parcel = geom_to_cells(f["geometry"])
            if not parcel.intersects(aisle_area):
                continue
            lot = parcel.intersection(aisle_area)
            if lot.area < MIN_AREA_CELLS2:
                continue
            if bldg_union is not None and lot.intersects(bldg_union):
                lot = lot.difference(bldg_union)
            if lot.area < MIN_AREA_CELLS2:
                continue
            if lot_id:
                seen_parcels.add(lot_id)
            simp = lot.simplify(SIMPLIFY_CELLS, preserve_topology=True)
            for pg in iter_polygons(simp):
                if pg.area < MIN_AREA_CELLS2:
                    continue
                ring = [(round(x), round(z)) for x, z in list(pg.exterior.coords)[:-1]]
                # Deduplicate consecutive identical vertices.
                clean: list[tuple[int, int]] = []
                for pt in ring:
                    if not clean or clean[-1] != pt:
                        clean.append(pt)
                if len(clean) >= 2 and clean[0] == clean[-1]:
                    clean.pop()
                if len(clean) < 3:
                    continue
                if len(clean) > MAX_VERTS:
                    # Re-simplify slightly more aggressively to fit wire bound.
                    tighter = pg.simplify(SIMPLIFY_CELLS * 2.5, preserve_topology=True)
                    clean = [(round(x), round(z)) for x, z in list(tighter.exterior.coords)[:-1]]
                    if len(clean) < 3 or len(clean) > MAX_VERTS:
                        continue
                xs = [p[0] for p in clean]
                zs = [p[1] for p in clean]
                if max(xs) - min(xs) > 32760 or max(zs) - min(zs) > 32760:
                    continue
                polys.append(clean)

    polys.sort(key=lambda r: (min(p[0] for p in r), min(p[1] for p in r), len(r)))
    return polys


def encode_pkl1(polys: list[list[tuple[int, int]]]) -> bytes:
    out = bytearray(MAGIC + struct.pack("<I", len(polys)))
    for ring in polys:
        xs = [p[0] for p in ring]
        zs = [p[1] for p in ring]
        lo_x, lo_z, hi_x, hi_z = min(xs), min(zs), max(xs), max(zs)
        out.extend(struct.pack("<iiiiH", lo_x, lo_z, hi_x, hi_z, len(ring)))
        for x, z in ring:
            out.extend(struct.pack("<hh", x - lo_x, z - lo_z))
    return bytes(out)


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("--inputs", type=Path, default=INPUTS)
    cli.add_argument("--out", type=Path, default=OUT)
    args = cli.parse_args()
    polys = collect_square_parking_lots(args.inputs)
    payload = encode_pkl1(polys)
    args.out.write_bytes(payload)
    total_verts = sum(len(r) for r in polys)
    print(f"wrote {args.out}: {len(polys)} parking lot polygons, {total_verts} verts ({len(payload)} bytes)")


if __name__ == "__main__":
    main()
