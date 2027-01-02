"""Extract surface parking lot polygons from open geodata for asphalt paved-lot rendering (#3232).

Intersects OSM `highway=service` + `service=parking_aisle` corridors with non-park DataSF
Land Use parcels (`open_space=False`), subtracts surveyed building footprints, preserves
interior rings (planted islands / courtyards) and clipped parking aisle segments (for
aligned painted stall markings), and writes compact `PKL1` records (`engine/sf/parking-lots.bin`).

Binary layout (`PKL1`, little-endian, 10 cm cell coordinates):
  b'PKL1'  u32 count
  For each polygon:
    i32 low_x, i32 low_z, i32 high_x, i32 high_z
    u16 vert_count (>= 3, <= 64)
    u8  hole_count (<= 16)
    u8  aisle_count (<= 16)
    vert_count * (i16 dx, i16 dz)              # exterior ring delta from (low_x, low_z)
    hole_count * (u16 h_verts, h_verts * (i16 dx, i16 dz))  # interior holes (planted islands)
    aisle_count * (i16 ax, i16 az, i16 bx, i16 bz)          # clipped aisle segments delta from (low_x, low_z)

  ~/.village/engine/bay/venv/bin/python3 engine/bay/parking_lots.py
"""

import argparse
from dataclasses import dataclass
import gzip
import json
import math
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
AISLE_BUFFER_CELLS = 80.0  # 8.0 m: 3.0 m half aisle + 5.0 m perpendicular parking stall
MIN_AREA_CELLS2 = 6000.0  # 60 m^2 minimum open lot patch
MIN_HOLE_AREA_CELLS2 = 400.0  # 4 m^2 minimum preserved planted island / interior ring
MIN_AISLE_SEG_CELLS = 30.0  # 3.0 m minimum aisle segment for stall markings
SIMPLIFY_CELLS = 12.0  # 1.2 m polygon simplification tolerance
MAX_VERTS = 64
MAX_HOLES = 16
MAX_AISLES = 16

TO_UTM = Transformer.from_crs("EPSG:4326", "EPSG:32610", always_xy=True)


@dataclass
class ParkingLotPoly:
    verts: list[tuple[int, int]]
    holes: list[list[tuple[int, int]]]
    aisles: list[tuple[tuple[int, int], tuple[int, int]]]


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


def iter_lines(geom):
    if geom.is_empty:
        return
    if geom.geom_type == "LineString":
        yield geom
    elif hasattr(geom, "geoms"):
        for sub in geom.geoms:
            yield from iter_lines(sub)


def clean_ring_coords(coords, max_verts: int = MAX_VERTS) -> list[tuple[int, int]] | None:
    ring = [(round(x), round(z)) for x, z in list(coords)[:-1]]
    clean: list[tuple[int, int]] = []
    for pt in ring:
        if not clean or clean[-1] != pt:
            clean.append(pt)
    if len(clean) >= 2 and clean[0] == clean[-1]:
        clean.pop()
    if len(clean) < 3 or len(clean) > max_verts:
        return None
    return clean


def extract_polygon_record(pg: Polygon, aisle_lines: list[LineString]) -> ParkingLotPoly | None:
    """Extracts a validated exterior ring, preserved interior rings (holes), and clipped aisle segments."""
    if pg.area < MIN_AREA_CELLS2:
        return None
    clean = clean_ring_coords(pg.exterior.coords)
    if clean is None:
        tighter = pg.simplify(SIMPLIFY_CELLS * 2.5, preserve_topology=True)
        if tighter.geom_type != "Polygon":
            return None
        clean = clean_ring_coords(tighter.exterior.coords)
        if clean is None:
            return None
        pg = tighter

    xs = [p[0] for p in clean]
    zs = [p[1] for p in clean]
    lo_x, lo_z, hi_x, hi_z = min(xs), min(zs), max(xs), max(zs)
    if hi_x - lo_x > 32760 or hi_z - lo_z > 32760:
        return None

    def fits_i16(pt: tuple[int, int]) -> bool:
        return -32760 <= pt[0] - lo_x <= 32760 and -32760 <= pt[1] - lo_z <= 32760

    # Preserve interior rings (planted islands, tree medians, interior courtyards/buildings).
    hole_candidates: list[tuple[float, list[tuple[int, int]]]] = []
    for intr in pg.interiors:
        hpg = Polygon(intr)
        if hpg.area < MIN_HOLE_AREA_CELLS2:
            continue
        h_clean = clean_ring_coords(intr.coords)
        if h_clean is None:
            h_simp = hpg.simplify(SIMPLIFY_CELLS * 2.0, preserve_topology=True)
            if h_simp.geom_type == "Polygon":
                h_clean = clean_ring_coords(h_simp.exterior.coords)
        if h_clean is not None and all(fits_i16(p) for p in h_clean):
            hole_candidates.append((hpg.area, h_clean))
    hole_candidates.sort(key=lambda item: -item[0])
    holes = [h for _, h in hole_candidates[:MAX_HOLES]]

    # Extract clipped parking aisle segments so runtime can paint aligned stall markings cleanly.
    aisle_candidates: list[tuple[float, tuple[tuple[int, int], tuple[int, int]]]] = []
    clip_zone = pg.buffer(5.0)
    for line in aisle_lines:
        if not line.intersects(clip_zone):
            continue
        clipped = line.intersection(clip_zone)
        for seg_line in iter_lines(clipped):
            simp_line = seg_line.simplify(10.0, preserve_topology=True)
            coords = list(simp_line.coords)
            for a, b in zip(coords, coords[1:]):
                seg_len = math.hypot(b[0] - a[0], b[1] - a[1])
                if seg_len < MIN_AISLE_SEG_CELLS:
                    continue
                pa = (round(a[0]), round(a[1]))
                pb = (round(b[0]), round(b[1]))
                if pa != pb and fits_i16(pa) and fits_i16(pb):
                    aisle_candidates.append((seg_len, (pa, pb)))
    aisle_candidates.sort(key=lambda item: -item[0])
    aisles = [seg for _, seg in aisle_candidates[:MAX_AISLES]]

    return ParkingLotPoly(verts=clean, holes=holes, aisles=aisles)


def collect_square_parking_lots(inputs_dir: Path) -> list[ParkingLotPoly]:
    """Derives clean surface parking lot polygons (with preserved interior islands & aisle segments) across SF."""
    seen_parcels: set[str] = set()
    polys: list[ParkingLotPoly] = []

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
                rec = extract_polygon_record(pg, aisle_lines)
                if rec is not None:
                    polys.append(rec)

    polys.sort(key=lambda r: (min(p[0] for p in r.verts), min(p[1] for p in r.verts), len(r.verts), len(r.holes)))
    return polys


def encode_pkl1(polys: list[ParkingLotPoly]) -> bytes:
    out = bytearray(MAGIC + struct.pack("<I", len(polys)))
    for lot in polys:
        xs = [p[0] for p in lot.verts]
        zs = [p[1] for p in lot.verts]
        lo_x, lo_z, hi_x, hi_z = min(xs), min(zs), max(xs), max(zs)
        out.extend(struct.pack("<iiiiHBB", lo_x, lo_z, hi_x, hi_z, len(lot.verts), len(lot.holes), len(lot.aisles)))
        for x, z in lot.verts:
            out.extend(struct.pack("<hh", x - lo_x, z - lo_z))
        for hole in lot.holes:
            out.extend(struct.pack("<H", len(hole)))
            for x, z in hole:
                out.extend(struct.pack("<hh", x - lo_x, z - lo_z))
        for (ax, az), (bx, bz) in lot.aisles:
            out.extend(struct.pack("<hhhh", ax - lo_x, az - lo_z, bx - lo_x, bz - lo_z))
    return bytes(out)


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("--inputs", type=Path, default=INPUTS)
    cli.add_argument("--out", type=Path, default=OUT)
    args = cli.parse_args()
    polys = collect_square_parking_lots(args.inputs)
    payload = encode_pkl1(polys)
    args.out.write_bytes(payload)
    total_verts = sum(len(r.verts) for r in polys)
    total_holes = sum(len(r.holes) for r in polys)
    total_aisles = sum(len(r.aisles) for r in polys)
    print(
        f"wrote {args.out}: {len(polys)} parking lot polygons, {total_verts} verts, "
        f"{total_holes} interior islands, {total_aisles} aisle segments ({len(payload)} bytes)"
    )


if __name__ == "__main__":
    main()
