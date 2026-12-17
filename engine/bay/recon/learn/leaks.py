"""Which judging photographs somebody looked at while making a label.

    leaks.py FOLDER ...       ROOT/reserved.json against every .py, .json, .md and .txt under the folders

A label's list of views says what it was read from. Its notes and the script that wrote it say more: E01's lower shop was
read from a withheld photograph named only there, by its first six digits (December 16, 2026). So this reads all of it
and takes a number of six digits or more as a photograph when it is the start of one id only. Exits 1 when a camera that
decides (`deciding` in reserved.json) was consulted: move it to `diagnostic`, for every route. A panorama also sees the
other side of the street: where somebody opened the cut and it never showed the front it decides, `cleared` says so."""
import json
import pathlib
import re
import sys

SEEN = {'.py', '.json', '.md', '.txt'}


def named(text, ids):
    """The photographs a text names, by id or by the start of one."""
    out = set()
    for n in set(re.findall(r'(?<!\d)\d{6,}(?!\d)', text)):
        m = [i for i in ids if i.startswith(n)]
        out |= set(m) if len(m) == 1 else set()
    return out


def consulted(folders, reserved, ids):
    """Reserved photograph: the files that name it."""
    out = {}
    for folder in folders:
        for p in sorted(pathlib.Path(folder).rglob('*')):
            if p.suffix in SEEN and p.is_file():
                for i in named(p.read_text(errors='ignore'), ids) & reserved:
                    out.setdefault(i, []).append(str(p))
    return out


def leaking(found, decides, cleared):
    return found.keys() & decides.keys() - cleared.keys()


if __name__ == '__main__':
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
    import world
    held = json.loads((world.ROOT / 'reserved.json').read_text())
    ids = [i['id'] for i in json.loads((world.ROOT / 'images.json').read_text())]
    found = consulted(sys.argv[1:], set(held['reserved']), ids)
    decides = {i: front for front, l in held['deciding'].items() for i in l}
    bad = leaking(found, decides, held.get('cleared', {}))
    for i, files in sorted(found.items()):
        print('DECIDES ' + decides[i] if i in bad else 'cleared' if i in decides else 'diagnostic', i, *files)
    print(f'{len(found)} of {len(held["reserved"])} consulted, {len(bad)} of them decide')
    sys.exit(bool(bad))
