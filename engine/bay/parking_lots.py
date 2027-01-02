"""Extract surface parking lot polygons from open geodata for asphalt paved-lot rendering (#3232).

Intersects OSM `highway=service` + `service=parking_aisle` corridors with non-park DataSF
Land Use parcels (`open_space=False`), fills accidental aisle-buffer gaps, subtracts surveyed
building footprints, cuts real planted islands and shrub beds backed by OSM mapped landcover
or NAIP aerial leaf (`NDVI > 0.12`, rejecting blue/cyan painted vehicles) + lidar elevation
evidence, preserves clipped parking aisle segments (for aligned painted stall markings), and
writes compact `PKL1` records (`engine/sf/parking-lots.bin`).

Binary layout (`PKL1`, little-endian, 10 cm cell coordinates):
  b'PKL1'  u32 count
  For each polygon:
    i32 low_x, i32 low_z, i32 high_x, i32 high_z
    u16 vert_count (>= 3, <= 64)
    u8  hole_count (<= 32)
    u8  aisle_count (<= 16)
    vert_count * (i16 dx, i16 dz)              # exterior ring delta from (low_x, low_z)
    hole_count * (u16 h_verts, h_verts * (i16 dx, i16 dz))  # interior holes (real planted islands/beds)
    aisle_count * (i16 ax, i16 az, i16 bx, i16 bz)          # clipped aisle segments delta from (low_x, low_z)

  ~/.village/engine/bay/venv/bin/python3 engine/bay/parking_lots.py
"""

import argparse
from collections import deque
from dataclasses import dataclass
import gzip
import io
import json
import math
import struct
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image
import shapely
from pyproj import Transformer
from shapely.geometry import LineString, Polygon, box, shape

from coverage import bounds as square_bounds

SF = Path(__file__).resolve().parents[1] / "sf"
OUT = SF / "parking-lots.bin"
INPUTS = Path.home() / ".village/engine/bay/sf-450-city/inputs"
MAGIC = b"PKL1"
AISLE_BUFFER_CELLS = 80.0  # 8.0 m: 3.0 m half aisle + 5.0 m perpendicular parking stall
MIN_AREA_CELLS2 = 6000.0  # 60 m^2 minimum open lot patch
MIN_HOLE_AREA_CELLS2 = 200.0  # 2.0 m^2 minimum preserved planted island / shrub bed
MIN_SHRUB_BED_PIXELS = 8  # 8 pixels at 0.5 m NAIP spacing = 2.0 m^2 minimum aerial shrub/hedge bed
LEAF_NDVI_MIN = 0.12  # matches bake.py aerial foliage threshold
LEAF_BLUE_OVER_GREEN_MAX = 22.0  # rejects bright blue/cyan painted cars whose red absorption spikes raw NDVI
LEAF_BLUE_MAX = 180.0
SHRUB_MIN_HEIGHT_M = 0.5
SHRUB_MAX_HEIGHT_M = 3.5
BED_BUFFER_CELLS = 2.5  # 0.25 m margin around real leaf bed so bush edges stay intact without wide concrete halo
MIN_LEAFY_RING_FRAC = 0.25  # minimum real-leaf fraction for an aisle-surrounded median ring to survive
MIN_AISLE_SEG_CELLS = 30.0  # 3.0 m minimum aisle segment for stall markings
SIMPLIFY_CELLS = 12.0  # 1.2 m polygon simplification tolerance
MAX_VERTS = 64
MAX_HOLES = 32
MAX_AISLES = 16

OSM_GREEN_LANDUSE = {"grass", "greenery", "flowerbed", "meadow", "forest", "village_green"}
OSM_GREEN_NATURAL = {"wood", "scrub", "heath", "grassland"}
OSM_GREEN_LEISURE = {"garden", "park"}

TO_UTM = Transformer.from_crs("EPSG:4326", "EPSG:32610", always_xy=True)


@dataclass
class ParkingLotPoly:
    verts: list[tuple[int, int]]
    holes: list[list[tuple[int, int]]]
    aisles: list[tuple[tuple[int, int], tuple[int, int]]]


@dataclass
class SquareAerial:
    west_cells: float
    north_cells: float
    pad: int
    rgb: np.ndarray
    nir: np.ndarray
    gnd: np.ndarray
    top: np.ndarray
    frame: dict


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


def fill_all_holes(geom):
    """Strips every interior ring from a polygonal geometry (filling accidental buffer gaps / interior cutouts)."""
    parts = [Polygon(pg.exterior) for pg in iter_polygons(geom)]
    if not parts:
        return Polygon()
    out = shapely.union_all(parts)
    return out if out.is_valid else shapely.make_valid(out)


def real_leaf_mask(rgb: np.ndarray, nir: np.ndarray) -> np.ndarray:
    """Identifies real aerial foliage pixels using NAIP NDVI while rejecting blue/cyan painted vehicles."""
    r = rgb[:, :, 0].astype(np.float32)
    g = rgb[:, :, 1].astype(np.float32)
    b = rgb[:, :, 2].astype(np.float32)
    ndvi = (nir - r) / (nir + r + 1.0)
    return (ndvi > LEAF_NDVI_MIN) & ((b - g) <= LEAF_BLUE_OVER_GREEN_MAX) & (b < LEAF_BLUE_MAX)


def load_square_aerial(zf: zipfile.ZipFile, square_name: str) -> SquareAerial | None:
    names = set(zf.namelist())
    if not {"naip.png", "naip-nir.png", "ground.npy", "top_mm.npy", "frame.json"}.issubset(names):
        return None
    w, n, _e, _s = [v * 10.0 for v in square_bounds(square_name)]
    rgb = np.asarray(Image.open(io.BytesIO(zf.read("naip.png"))).convert("RGB"))
    nir = np.asarray(Image.open(io.BytesIO(zf.read("naip-nir.png"))).convert("RGB"))[:, :, 0].astype(np.float32)
    gnd = np.load(io.BytesIO(zf.read("ground.npy")))
    top = np.load(io.BytesIO(zf.read("top_mm.npy")))
    frame = json.loads(zf.read("frame.json"))
    pad = (rgb.shape[0] - 2000) // 2
    return SquareAerial(west_cells=w, north_cells=n, pad=pad, rgb=rgb, nir=nir, gnd=gnd, top=top, frame=frame)


def ring_leaf_fraction(ring_poly: Polygon, aerial: SquareAerial) -> float:
    """Returns the fraction of 0.5 m NAIP pixels inside `ring_poly` with real foliage evidence."""
    minx, minz, maxx, maxz = ring_poly.bounds
    c0 = max(0, int(math.floor((minx - aerial.west_cells) / 5.0)) + aerial.pad)
    c1 = min(aerial.rgb.shape[1], int(math.ceil((maxx - aerial.west_cells) / 5.0)) + aerial.pad + 1)
    r0 = max(0, int(math.floor((minz - aerial.north_cells) / 5.0)) + aerial.pad)
    r1 = min(aerial.rgb.shape[0], int(math.ceil((maxz - aerial.north_cells) / 5.0)) + aerial.pad + 1)
    if c1 <= c0 or r1 <= r0:
        return 0.0
    xs = np.arange(c0, c1, dtype=np.float64)
    ys = np.arange(r0, r1, dtype=np.float64)
    gx, gy = np.meshgrid(
        aerial.west_cells + (xs - aerial.pad) * 5.0 + 2.5,
        aerial.north_cells + (ys - aerial.pad) * 5.0 + 2.5,
    )
    inside = shapely.contains_xy(ring_poly, gx, gy)
    n_inside = int(inside.sum())
    if n_inside == 0:
        return 0.0
    leaf = real_leaf_mask(aerial.rgb[r0:r1, c0:c1], aerial.nir[r0:r1, c0:c1])
    return float((leaf & inside).sum()) / float(n_inside)


def extract_aerial_shrub_beds(pg: Polygon, aerial: SquareAerial) -> list[Polygon]:
    """Extracts connected real-leaf elevated shrub/hedge beds (>= 2.0 m^2, 0.5..3.5 m tall) inside `pg`.

    High overhanging tree crowns (> 3.5 m) are intentionally excluded so asphalt stalls beneath outer
    tree overhang stay paved while surveyed trunks + tree wells + overhead crowns are preserved at load
    time in `Pack::apply_parking_lots`. Non-leafy or blue/cyan parked cars are rejected by `real_leaf_mask`.
    """
    minx, minz, maxx, maxz = pg.bounds
    c0 = max(0, int(math.floor((minx - aerial.west_cells) / 5.0)) + aerial.pad)
    c1 = min(aerial.rgb.shape[1], int(math.ceil((maxx - aerial.west_cells) / 5.0)) + aerial.pad + 1)
    r0 = max(0, int(math.floor((minz - aerial.north_cells) / 5.0)) + aerial.pad)
    r1 = min(aerial.rgb.shape[0], int(math.ceil((maxz - aerial.north_cells) / 5.0)) + aerial.pad + 1)
    if c1 <= c0 or r1 <= r0:
        return []

    leaf = real_leaf_mask(aerial.rgb[r0:r1, c0:c1], aerial.nir[r0:r1, c0:c1])
    if not leaf.any():
        return []

    ys, xs = np.where(leaf)
    cx = aerial.west_cells + (c0 + xs - aerial.pad) * 5.0 + 2.5
    cz = aerial.north_cells + (r0 + ys - aerial.pad) * 5.0 + 2.5
    ue = 500000.0 + cx / 10.0
    un = 4250000.0 - cz / 10.0
    fr = aerial.frame
    gx = np.clip(np.rint((ue - fr["west"]) / fr["groundStep"]).astype(int), 0, aerial.gnd.shape[1] - 1)
    gy = np.clip(np.rint((fr["north"] - un) / fr["groundStep"]).astype(int), 0, aerial.gnd.shape[0] - 1)
    tx = np.clip(np.rint((ue - fr["west"]) / fr["step"]).astype(int), 1, aerial.top.shape[1] - 2)
    ty = np.clip(np.rint((fr["north"] - un) / fr["step"]).astype(int), 1, aerial.top.shape[0] - 2)
    t_max = (
        np.maximum.reduce([aerial.top[ty + dy, tx + dx] for dy in (-1, 0, 1) for dx in (-1, 0, 1)]) / 1000.0
    )
    dh = t_max - aerial.gnd[gy, gx]
    keep = (dh >= SHRUB_MIN_HEIGHT_M) & (dh <= SHRUB_MAX_HEIGHT_M)
    if not keep.any():
        return []

    ys = ys[keep]
    xs = xs[keep]
    inside = shapely.contains_xy(pg, cx[keep], cz[keep])
    ys = ys[inside]
    xs = xs[inside]
    if len(ys) < MIN_SHRUB_BED_PIXELS:
        return []

    mask = np.zeros(leaf.shape, dtype=bool)
    mask[ys, xs] = True
    h, ww = mask.shape
    seen = np.zeros_like(mask)
    beds: list[Polygon] = []
    for y0, x0 in zip(ys, xs):
        y_i, x_i = int(y0), int(x0)
        if seen[y_i, x_i]:
            continue
        q = deque([(y_i, x_i)])
        seen[y_i, x_i] = True
        pts: list[tuple[int, int]] = []
        while q:
            cy, cx_i = q.popleft()
            pts.append((cy, cx_i))
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    if dy == 0 and dx == 0:
                        continue
                    ny, nx = cy + dy, cx_i + dx
                    if 0 <= ny < h and 0 <= nx < ww and mask[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        q.append((ny, nx))
        if len(pts) < MIN_SHRUB_BED_PIXELS:
            continue
        boxes = [
            box(
                aerial.west_cells + (c0 + px - aerial.pad) * 5.0,
                aerial.north_cells + (r0 + py - aerial.pad) * 5.0,
                aerial.west_cells + (c0 + px - aerial.pad + 1) * 5.0,
                aerial.north_cells + (r0 + py - aerial.pad + 1) * 5.0,
            )
            for py, px in pts
        ]
        bed = shapely.union_all(boxes).buffer(BED_BUFFER_CELLS, join_style="mitre", mitre_limit=2.0)
        bed = fill_all_holes(bed).simplify(5.0, preserve_topology=True)
        for bp in iter_polygons(bed):
            if bp.area >= MIN_HOLE_AREA_CELLS2:
                beds.append(bp)
    return beds


def extract_osm_green_islands(osm: dict) -> list[Polygon]:
    """Extracts mapped OSM planted islands / green landcover / hedges in 10 cm cell coordinates."""
    nodes = osm.get("nodes", {})
    out: list[Polygon] = []
    for way in osm.get("ways", {}).values():
        tags = way.get("tags", {})
        is_area = (
            tags.get("landuse") in OSM_GREEN_LANDUSE
            or tags.get("natural") in OSM_GREEN_NATURAL
            or tags.get("leisure") in OSM_GREEN_LEISURE
        )
        is_hedge = tags.get("barrier") == "hedge"
        if not (is_area or is_hedge):
            continue
        pts = [to_cell_xy(nodes[str(nid)][0], nodes[str(nid)][1]) for nid in way.get("nodes", []) if str(nid) in nodes]
        if len(pts) < 2:
            continue
        if len(pts) >= 4 and pts[0] == pts[-1]:
            g = Polygon(pts)
            if not g.is_valid:
                g = shapely.make_valid(g)
        elif is_hedge:
            g = LineString(pts).buffer(5.0, cap_style="flat")
        else:
            continue
        for pg in iter_polygons(g):
            if pg.area >= MIN_HOLE_AREA_CELLS2:
                out.append(pg)
    return out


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
    """Extracts a validated exterior ring, real planted island holes, and clipped aisle segments."""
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

    # Preserve verified planted island / shrub bed holes.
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


def build_lot_with_verified_islands(
    parcel,
    aisle_area,
    bldg_union,
    osm_green_union,
    aerial: SquareAerial | None,
):
    """Computes clean surface parking lot polygons for a parcel.

    Fills accidental buffer-gap holes between parallel parking aisles and interior building rings
    (buildings are already protected by `BUILT` in `Pack::class`), and cuts ONLY real planted
    islands/shrub beds backed by mapped OSM landcover or real NAIP leaf + lidar evidence.
    """
    lot_raw = parcel.intersection(aisle_area)
    if lot_raw.area < MIN_AREA_CELLS2:
        return []

    # Preserve aisle-surrounded median rings ONLY when backed by real aerial leaf evidence or OSM landcover.
    verified_medians: list[Polygon] = []
    for raw_pg in iter_polygons(lot_raw):
        for intr in raw_pg.interiors:
            ring_pg = Polygon(intr)
            if ring_pg.area < MIN_HOLE_AREA_CELLS2:
                continue
            if bldg_union is not None and ring_pg.intersects(bldg_union):
                if ring_pg.intersection(bldg_union).area >= ring_pg.area * 0.5:
                    continue
            backed_osm = osm_green_union is not None and ring_pg.intersects(osm_green_union)
            backed_leaf = aerial is not None and ring_leaf_fraction(ring_pg, aerial) >= MIN_LEAFY_RING_FRAC
            if backed_osm or backed_leaf:
                verified_medians.append(ring_pg)

    # Fill accidental aisle-buffer gaps first, then notch out perimeter buildings and strip interior rings.
    lot = fill_all_holes(lot_raw)
    if bldg_union is not None and lot.intersects(bldg_union):
        lot = lot.difference(bldg_union)
    if lot.area < MIN_AREA_CELLS2:
        return []
    lot = fill_all_holes(lot)
    lot = lot.simplify(SIMPLIFY_CELLS, preserve_topology=True)

    result_polys: list[Polygon] = []
    for pg in iter_polygons(lot):
        if pg.area < MIN_AREA_CELLS2:
            continue
        islands: list[Polygon] = []
        for med in verified_medians:
            if pg.intersects(med):
                islands.append(med)
        if osm_green_union is not None and pg.intersects(osm_green_union):
            for gp in iter_polygons(pg.intersection(osm_green_union)):
                if gp.area >= MIN_HOLE_AREA_CELLS2:
                    islands.append(gp)
        if aerial is not None:
            islands.extend(extract_aerial_shrub_beds(pg, aerial))

        if islands:
            island_union = shapely.union_all(islands)
            if not island_union.is_valid:
                island_union = shapely.make_valid(island_union)
            cut = pg.difference(island_union)
            for out_pg in iter_polygons(cut):
                if out_pg.area >= MIN_AREA_CELLS2:
                    result_polys.append(out_pg)
        else:
            result_polys.append(pg)
    return result_polys


def collect_square_parking_lots(inputs_dir: Path) -> list[ParkingLotPoly]:
    """Derives clean surface parking lot polygons (with verified planted islands & aisle segments) across SF."""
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

        osm_green = extract_osm_green_islands(osm)
        osm_green_union = shapely.union_all(osm_green) if osm_green else None
        if osm_green_union is not None and not osm_green_union.is_valid:
            osm_green_union = shapely.make_valid(osm_green_union)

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

            aerial: SquareAerial | None = None
            aerial_loaded = False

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
                if not aerial_loaded:
                    aerial = load_square_aerial(zf, name)
                    aerial_loaded = True
                lot_polys = build_lot_with_verified_islands(parcel, aisle_area, bldg_union, osm_green_union, aerial)
                if not lot_polys:
                    continue
                if lot_id:
                    seen_parcels.add(lot_id)
                for pg in lot_polys:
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
    max_holes = max((len(r.holes) for r in polys), default=0)
    print(
        f"wrote {args.out}: {len(polys)} parking lot polygons, {total_verts} verts, "
        f"{total_holes} verified planted islands (max {max_holes}/lot), {total_aisles} aisle segments ({len(payload)} bytes)"
    )


if __name__ == "__main__":
    main()
