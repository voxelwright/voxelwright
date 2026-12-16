"""Says what cannot be true of a parsed front. A fault found by eye belongs here as a rule, so the next front is caught by a program.

    check_parsed.py PARSED.json [FRONT.json]      exit 1 and one line a fault

FRONT.json is the lidar front of the same building: it brings the street addresses and the pavement's height."""
import json
import sys

DOOR = (.65, 4.0, 1.9, 3.2)     # narrowest and widest (a garage or a pair), lowest and tallest, metres
STEP = .25                      # a shop's threshold stands at most this far off the pavement; a stoop says so itself
LEDGE = .12                     # how far an edge may be moved from where the photographs put it


SILL = .15                      # glass that starts lower than this over the pavement is a door's, or has a door missing


def cover(a, b):
    """How far two ranges overlap, metres."""
    return min(a[1], b[1]) - max(a[0], b[0])


def warnings(parsed, front=None):
    """What is likely wrong but can be true: one street door may lead to several addresses."""
    doors, n = sum(m['kind'] == 'door' for m in parsed['marks']), len((front or {}).get('address', []))
    return [f"{n} street addresses but only {doors} door{'s' * (doors != 1)}: look for one behind what stands before the front"] if 0 < doors < n else []


def faults(parsed, front=None):
    front = front or {}
    ground, out = front.get('ground', parsed.get('ground')), []
    openings = [m for m in parsed['marks'] if m['kind'] in ('window', 'door')]
    doors = [m for m in openings if m['kind'] == 'door']
    if not doors:
        n = len(front.get('address', []))
        out.append(f"no door anywhere on the front{f', which has {n} street addresses' if n else ''}")
    for m in doors:
        wide, tall = m['a'][1] - m['a'][0], m['y'][1] - m['y'][0]
        if not (DOOR[0] <= wide <= DOOR[1] and DOOR[2] <= tall <= DOOR[3]):
            out.append(f"door at {m['a'][0]:.1f} m is {wide:.2f} wide and {tall:.2f} tall")
        if ground is not None and not m.get('stoop') and m['y'][0] - m.get('pavement', ground) > STEP:
            out.append(f"door at {m['a'][0]:.1f} m hangs {m['y'][0] - m.get('pavement', ground):.2f} m over the pavement")
    for m in openings:
        for side, (was, now) in enumerate(zip(m.get('measured', []), (m['a'][0], m['y'][0], m['a'][1], m['y'][1]))):
            if abs(was - now) > LEDGE and m.get('source') == 'seen':
                out.append(f"{m['kind']} at {m['a'][0]:.1f} m: its {('left', 'bottom', 'right', 'top')[side]} edge was moved {abs(was - now):.2f} m from where the photographs put it")
    for k, m in enumerate(parsed['marks']):
        base = m.get('pavement', ground)
        if m['kind'] == 'window' and base is not None:
            low = min(m['y'][0], m['measured'][1]) if m.get('measured') else m['y'][0]
            if low - base < SILL and m['y'][1] - base > DOOR[2]:
                out.append(f"window at {m['a'][0]:.1f} m reaches the pavement: no sill wall under it and no door in it")
        if m['kind'] == 'door':
            if base is not None and base - m['y'][0] > STEP:
                out.append(f"door at {m['a'][0]:.1f} m is sunk {base - m['y'][0]:.2f} m into the pavement")
            if m.get('transom') and m['transom'][0] < m['y'][1]:
                out.append(f"door at {m['a'][0]:.1f} m has its transom light {m['y'][1] - m['transom'][0]:.2f} m below its head")
            mouth = m.get('entry', m['a'])
            if mouth[0] > m['a'][0] + .01 or mouth[1] < m['a'][1] - .01:
                out.append(f"door at {m['a'][0]:.1f} m is wider than the entry that leads to it")
            for n, o in enumerate(parsed['marks']):
                if o is m or o.get('mass') != m.get('mass') or o.get('face') != m.get('face') or cover(o.get('y', m['y']), m['y']) < .1:
                    continue
                if o['kind'] == 'door' and n > k and cover(o['a'], m['a']) > .05:
                    out.append(f"doors at {m['a'][0]:.1f} and {o['a'][0]:.1f} m stand in the same place")
                if o['kind'] != 'door' and n > k and cover(o.get('a', mouth), mouth) > .05:
                    out.append(f"door at {m['a'][0]:.1f} m is covered by a {o['kind']} laid after it")
    return out


if __name__ == '__main__':
    given = [json.load(open(p)) for p in sys.argv[1:3]]
    found = faults(*given)
    for line in warnings(*given):
        print('warning:', line)
    print('\n'.join(found) or 'nothing impossible found')
    sys.exit(bool(found))
