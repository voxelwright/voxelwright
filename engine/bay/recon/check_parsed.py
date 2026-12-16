"""Says what cannot be true of a parsed front. A fault found by eye belongs here as a rule, so the next front is caught by a program.

    check_parsed.py PARSED.json [FRONT.json]      exit 1 and one line a fault

FRONT.json is the lidar front of the same building: it brings the street addresses and the pavement's height."""
import json
import sys

DOOR = (.65, 4.0, 1.9, 3.2)     # narrowest and widest (a garage or a pair), lowest and tallest, metres
STEP = .25                      # a shop's threshold stands at most this far off the pavement; a stoop says so itself
LEDGE = .12                     # how far an edge may be moved from where the photographs put it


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
    return out


if __name__ == '__main__':
    found = faults(*[json.load(open(p)) for p in sys.argv[1:3]])
    print('\n'.join(found) or 'nothing impossible found')
    sys.exit(bool(found))
