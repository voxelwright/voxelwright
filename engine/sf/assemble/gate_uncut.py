# The uncut route's gate (#1002), one file.
#   python -I gate_uncut.py <maskgate.json> <lampgate.json> <wheelgate.json> <zebra-car.json> <crease.json> <out gate.json> [<lampshape.json>]
#                           [--coregate <coregate.json>] [--source-zebra <zebra-source.json>] [--interiorgate <interiorgate.json>] [--badgegate <badgegate.json>]
#                           [--paintgate <paintgate.json>]
# glass IoU against the key views (maskgate.py), lamp area on each side (lampgate.py, its 250 cm2 floor unchanged), wheel fit (wheelgate_uncut.py),
# paint reflection (zebra.py on car.glb: the PAINT stripe-edge stray p95 in every view with enough paint measured, within its 15 mm limit, and
# with --source-zebra within one pixel of zebra's render of the faired source's own reading in that view: #976, the 15 mm limit passed every car
# whose 8-bit map kinked its lines at the low mesh's triangles, the Rove's side reading 11.9 mm against its source's 5.4) and
# glass reflection (zebra.py on car.glb, reading actual glass pixels from extras.maskTexture R >= 0.5: stripe-edge stray p95 <= 15 mm in every
# view with >= 0.05 m2 of glass measured, #976), crease (crease.py: the car keeps at least 80% of the faired source's turn across its character
# lines, the source drawn from its own geometry), cabin (interiorgate.py, #1214: what a person on the street sees through the glass below the
# beltline is the cabin, not the body's bare inside) and, with --ref-views, tail-lamp shape (lampshape.py: each side's game lamp against the
# reference rear view's red lamp pixels, IoU at least 0.7). The two-mesh rows (cabin share, panes, pane gap, poke, overlap, smoothness, bend,
# texel size) do not exist here: there is one sealed mesh. With --badgegate, the brand badge (badgegate.py, #1373): a chrome emblem on the nose and
# the tailgate when the car has a brand, nothing changed when it has none ("not present" passes). With --paintgate, the source paint's colour
# outside glass and lamps is marked paint (paintgate.py, #2004).
import sys, json
argv = list(sys.argv[1:])
cc_path = src_path = ig_path = bg_path = pg_path = None
pos = []
i = 0
while i < len(argv):
    if argv[i] == '--coregate' and i + 1 < len(argv):
        cc_path = argv[i + 1]
        i += 2
    elif argv[i] == '--source-zebra' and i + 1 < len(argv):
        src_path = argv[i + 1]
        i += 2
    elif argv[i] == '--interiorgate' and i + 1 < len(argv):
        ig_path = argv[i + 1]
        i += 2
    elif argv[i] == '--badgegate' and i + 1 < len(argv):
        bg_path = argv[i + 1]
        i += 2
    elif argv[i] == '--paintgate' and i + 1 < len(argv):
        pg_path = argv[i + 1]
        i += 2
    else:
        pos.append(argv[i])
        i += 1
mg, lg, wg, zg, cg, outp = pos[:6]
ls = pos[6] if len(pos) > 6 else None
m, l, w, z, c = (json.load(open(p)) for p in (mg, lg, wg, zg, cg))
lim = z['limit_edge_mm_p95']
sv = json.load(open(src_path))['views'] if src_path else None
def _region_views(views, key): return {vn: vv[key]['edge_mm_p95'] for vn, vv in views.items() if vv.get(key, {}).get('measured_m2', 0) >= 0.05}
paint = _region_views(z['views'], 'paint')
paint_missing = sorted(vn for vn in (_region_views(sv, 'paint') if sv else ()) if vn not in paint or paint[vn] is None)
paint_ok = bool(paint) and not paint_missing and all(v is not None and v <= lim for v in paint.values())
added = {}
if sv is not None:   # what the car adds over its own source, at most one pixel of zebra's render of that view
    added = {vn: round(paint[vn] - sv[vn]['paint']['edge_mm_p95'], 1)
             for vn in paint if paint[vn] is not None and vn in sv and sv[vn].get('paint', {}).get('edge_mm_p95') is not None}
    over = {vn: a for vn, a in added.items() if a > z['views'][vn]['mm_per_px']}
    paint_ok = paint_ok and len(added) == len(paint) and not over
glass = _region_views(z['views'], 'glass')
glass_src = z.get('glass_source', 'heuristic')
glass_missing = sorted(vn for vn in (_region_views(sv, 'glass') if sv else ()) if vn not in glass or glass[vn] is None)
glass_added = {}
if sv is not None:
    # Actual glass pixels from car.glb's extras.maskTexture R >= 0.5 (never the dark-pixel heuristic).
    # On an uncut sealed body the mask can span interior B-pillars or frame edges that already bend in the 5M source,
    # so gate that reduction + normal baking adds at most one zebra pixel over the faired source's own reading on the same pixels.
    glass_added = {vn: round(glass[vn] - sv[vn]['glass']['edge_mm_p95'], 1)
                   for vn in glass if glass[vn] is not None and vn in sv and sv[vn].get('glass', {}).get('edge_mm_p95') is not None}
    glass_over = {vn: a for vn, a in glass_added.items() if a > z['views'][vn]['mm_per_px']}
    glass_ok = glass_src in ('mask', 'pane') and bool(glass) and not glass_missing and len(glass_added) == len(glass) and not glass_over
else:
    glass_ok = glass_src in ('mask', 'pane') and bool(glass) and all(v is not None and v <= lim for v in glass.values())
glass_why = ((f'glass reflection lines stay within a zebra pixel of the faired source ({glass_added} mm, from {glass_src})' if sv is not None
              else f'glass reflection lines stray at most {lim} mm (p95) in every view (from {glass_src})') if glass_ok
             else (f'glass reflection was not measured from a mask or pane ({glass_src})' if glass_src not in ('mask', 'pane')
                   else (f'glass reflection lost coverage in source-eligible view(s) {glass_missing}: see work/zebra/' if glass_missing
                         else (f'glass reflection lines stray over a zebra pixel more than the faired source ({glass_added} mm): see work/zebra/' if sv is not None
                               else f'glass reflection lines stray over {lim} mm (p95) or no glass measured ({glass}): see work/zebra/'))))
share = c['min_share_of_ref']['car']
paint_why = ((f'paint reflection lines stray at most {lim} mm (p95) in every view, and at most a zebra pixel more than the source\'s' if sv is not None
              else f'paint reflection lines stray at most {lim} mm (p95) in every view') if paint_ok
             else (f'paint reflection lost coverage in source-eligible view(s) {paint_missing}: see work/zebra/' if paint_missing
                   else (f'paint reflection lines stray over {lim} mm (p95), or over a zebra pixel more than the faired source\'s ({added} mm): see work/zebra/' if sv is not None
                         else f'paint reflection lines stray over {lim} mm (p95): see work/zebra/')))
rows = {'glass_iou': {'pass': bool(m['PASS']), 'why': m['why'], 'iou': m['glass_rows']},
        'lamps': {'pass': bool(l['PASS']), 'why': l['why']},
        'wheel_fit': {'pass': bool(w['pass']), 'why': 'every wheel sits in its arch, one ground plane' if w['pass'] else 'see wheelgate.json'},
        'paint_reflection': {'pass': paint_ok, 'edge_mm_p95': paint, 'limit_mm': lim, 'added_over_source_mm': added,
                             'missing_views': paint_missing, 'why': paint_why},
        'glass_reflection': {'pass': glass_ok, 'edge_mm_p95': glass, 'limit_mm': lim, 'added_over_source_mm': glass_added,
                             'missing_views': glass_missing, 'glass_source': glass_src, 'why': glass_why},
        'crease': {'pass': bool(c['pass_at_0.8']['car']), 'share_of_source': share, 'why': 'the car keeps at least 80% of the faired source\'s crease turn'}}
if ig_path:
    ig = json.load(open(ig_path))
    rows['entry'] = {'pass': ig.get('entry') is True, 'why': 'both doorways and seat supports checked' if ig.get('entry') else ig['why']}
    rows['cabin'] = {'pass': bool(ig['PASS']), 'why': ig['why'], 'share': ig['share'], 'worst_view': ig['worst_view']}
if pg_path:
    pg = json.load(open(pg_path))
    pbr = pg.get('pbr_classes')
    pbr_ok = True if not isinstance(pbr, dict) else bool(pbr.get('PASS', True))
    row_pg = {'pass': bool(pg['PASS']) and pbr_ok, 'why': pg['why'], 'unpainted_cm2': pg.get('unpainted_cm2'), 'limit_cm2': pg.get('limit_cm2')}
    if isinstance(pbr, dict):
        row_pg['pbr_classes'] = pbr
        if not pbr_ok and pbr.get('why'):
            row_pg['why'] = f"{row_pg['why']}; {pbr['why']}"
    rows['paint_coverage'] = row_pg
if bg_path:
    bg = json.load(open(bg_path))
    rows['badge'] = {'pass': bool(bg['PASS']), 'why': bg['why'], 'present': bg['present'], 'expected': bg['expect'],
                     'rows': {k: v['pass'] for k, v in bg['rows'].items()}}
if cc_path:
    cc = json.load(open(cc_path))
    rows['coarse_core'] = {'pass': bool(cc['PASS']), 'why': cc.get('why', 'see gates/coregate.json'), 'checks': cc.get('pass', {})}
if ls:
    t = json.load(open(ls))
    rows['tail_lamp_shape'] = {'pass': bool(t['PASS']), 'why': t['why'], 'iou': {k: v['iou'] for k, v in t['sides'].items()}, 'floor': t['iou_floor']}
res = {'route': 'uncut', 'rows': rows, 'PASS': all(r['pass'] for r in rows.values())}
json.dump(res, open(outp, 'w'), indent=1); print(json.dumps({k: (v['pass'] if isinstance(v, dict) else v) for k, v in {**rows, 'PASS': res['PASS']}.items()}))
