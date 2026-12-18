"""    python engine/bay/recon/test_colab_draw.py

The parts of colab_draw.py that run without Colab. The builds and sessions here are made up."""
import contextlib
import io
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np

import colab_draw as draw

HASH = 'ab12'
TILE = f'sf/releases/{HASH}/packs/y1_2.pack'
MINE = '[mine] gpu-t4-s-x1 | Hardware: T4 | Shape: Standard | Variant: GPU\n'
OTHER = '[?] gpu-t4-s-y2 | Hardware: T4 | Shape: Standard | Variant: GPU\n'


class Files(unittest.TestCase):
    def test_links_are_followed(self):
        with tempfile.TemporaryDirectory() as t:
            real, dist = Path(t, 'real'), Path(t, 'dist')
            (real / 'tiles').mkdir(parents=True), (real / 'tiles/a.bay').write_text('a'), (dist / 'sf').mkdir(parents=True)
            (dist / 'sf/tiles').symlink_to(real / 'tiles'), (dist / 'sf/index.html').symlink_to(real / 'tiles/a.bay')
            self.assertEqual(draw.listing(dist), ['sf/index.html', 'sf/tiles/a.bay'])

    def test_the_code_sent_is_whole(self):
        """Every file of ours that a sent file imports is sent too: one left out shows only once a card is held."""
        for f in draw.CODE:
            for said in re.findall(r"(?:from|import\()\s*'(\.[^']+)'", (draw.ENGINE / f).read_text()):
                to = (draw.ENGINE / f).parent.joinpath(said).resolve().relative_to(draw.ENGINE.resolve()).as_posix()
                self.assertIn(to, draw.CODE, f'{f} imports {to}')

    def test_first(self):
        files = ['assets/main-1.js', 'bay/kerbs.bin', 'landing/film.mp4', 'sf/index.html', 'sf/husk/saloon.bin',
                 f'sf/releases/{HASH}/manifest.json', TILE, f'sf/releases/{HASH}/packs/y9_9.pack']
        shell = ['assets/main-1.js', 'bay/kerbs.bin', 'sf/index.html', f'sf/releases/{HASH}/manifest.json']
        self.assertEqual(draw.first(files, HASH, ['5_6'], {}), shell)
        # What was learned on another release is found in this one, for cameras in the same square only.
        needs = draw.learn({}, 'old', ['5_6'], [TILE.replace(HASH, 'old'), 'assets/main-0.js', 'sf/husk/gone.bin'])
        self.assertEqual(needs, {'5_6': ['sf/husk/gone.bin', TILE.replace(HASH, '*')]})
        self.assertEqual(draw.first(files, HASH, ['5_6'], needs), shell + [TILE])
        self.assertEqual(draw.first(files, HASH, ['5_7'], needs), shell)

    def test_near(self):
        # Square 254_354 starts 50,800 m east and 70,800 m south: 250 m tile 203_283, 1 km tile 50_70.
        tile = lambda level, at: draw.near(f'sf/releases/{HASH}/tiles/{level}/{at}.bay', ['0_0', '254_354'])
        self.assertTrue(tile(0, '203_283') and tile(0, '205_281') and tile(1, '50_70') and tile(0, '-1_2'))
        self.assertFalse(tile(0, '206_283') or tile(0, '203_280') or tile(1, '50_73') or draw.near('sf/index.html', ['0_0']))

    def test_square(self):
        self.assertEqual(draw.square({'centre': [50980.6, 22.2, 70924.7]}), '254_354')


class Parts(unittest.TestCase):
    def test_parts_join_to_the_whole(self):
        with tempfile.TemporaryDirectory() as t:
            pack = Path(t, 'send.tar.zst')
            whole = bytes(range(256)) * 10
            pack.write_bytes(whole)
            parts = list(draw.parts(pack, 1000))
            self.assertEqual([p.stat().st_size for p in parts], [1000, 1000, 560])
            self.assertEqual(b''.join(p.read_bytes() for p in sorted(parts)), whole)


class Repeat(unittest.TestCase):
    def test_each_shot_is_drawn_fresh_and_after_another(self):
        with tempfile.TemporaryDirectory() as t:
            shots, to = Path(t, 'shots'), Path(t, 'to')
            shots.mkdir(), to.mkdir()
            for n in ('shade', 'sun'):
                (shots / f'{n}.json').write_text(json.dumps([{'name': n, 'centre': [1, 2, 3]}]))
            names = draw.repeats(shots, to)
            self.assertEqual(names['sun'], ['sun-fresh1', 'sun-fresh2', 'sun-fresh3', 'sun-after'])
            self.assertEqual(len(list(to.glob('*.json'))), 8)
            # The one before it is another camera, under a name that no other file writes.
            self.assertEqual([s['name'] for s in draw.shots_of(to / 'sun-after.json')], ['sun-after-before', 'sun-after'])
            # Both orders a page can load in are forced, not left to how fast each browser happened to be.
            self.assertEqual([draw.shots_of(to / f'sun-{n}.json')[-1].get('far_columns') for n in ('fresh1', 'fresh2', 'fresh3', 'after')],
                             [None, 'made', 'skipped', None])

    def test_one_moved_picture_is_found(self):
        still = np.full((100, 100, 3), 90, np.uint8)
        spot = still.copy()
        spot[0, :11] = 120                                # .11% of the pixels, a mean of .03
        def bad(odd):
            with contextlib.redirect_stdout(io.StringIO()):
                return draw.same({'x': ['x-a', 'x-b', 'x-c']}, '', lambda p: odd if p.stem == 'x-c' else still)
        self.assertEqual(bad(still), [])
        self.assertEqual(bad(spot), [('x-a', 'x-c'), ('x-b', 'x-c')])
        self.assertEqual(bad(still + 1), [('x-a', 'x-c'), ('x-b', 'x-c')])


class Moving(unittest.TestCase):
    def test_a_kept_moving_picture_is_named(self):
        with tempfile.TemporaryDirectory() as t:
            at = Path(t, 'x.json')
            self.assertFalse(draw.moves(at))
            for agree, said in (({'mean': .1}, False), ({'mean': .2, 'moving': True}, True)):
                at.write_text(json.dumps({'settled': {'agree': agree}}))
                self.assertEqual(draw.moves(at), said)
            at.write_text(json.dumps({'settled': None}))
            self.assertFalse(draw.moves(at))


class Rounds(unittest.TestCase):
    def test_settle(self):
        good = {'ok': True, 'missing': [], 'error': None}
        short = {'ok': False, 'missing': ['b', 'a'], 'error': 'files are missing'}
        self.assertEqual(draw.settle({'x': good, 'y': short}, ['x', 'y', 'z']), (['y', 'z'], ['a', 'b']))
        self.assertEqual(draw.settle({'x': good}, ['x']), ([], []))
        with self.assertRaisesRegex(RuntimeError, 'y: a software adapter'):
            draw.settle({'x': good, 'y': {'ok': False, 'missing': [], 'error': 'a software adapter (google swiftshader)'}}, ['x', 'y'])


class Sessions(unittest.TestCase):
    """A stand-in for the command line: `says` answers each `colab sessions` in turn, the last one for good."""
    def machine(self, *says, hang=False):
        m, self.calls, self.limits = draw.Machine('mine', 'c.json', '.'), [], {}
        says = list(says)

        def colab(*args, timeout=60, **_):
            self.calls.append(args[0])
            self.limits[args[0]] = timeout
            if args[0] == 'new' and hang:
                raise subprocess.TimeoutExpired('colab', timeout)
            return (says.pop(0) if len(says) > 1 else says[0]) if args[0] == 'sessions' else 'Allocation refused'
        m.colab = colab
        return m

    def start(self, m, gpus=('T4', 'L4')):
        with contextlib.redirect_stdout(io.StringIO()):
            return m.start(gpus)

    def test_start(self):
        m = self.machine(OTHER, OTHER, OTHER + MINE)
        self.assertEqual(self.start(m), 'L4')
        self.assertTrue(m.mine)
        # The command line's own four tries and the waits between them must end before it is cut off.
        self.assertGreater(self.limits['new'], 4 * 120 + 10 + 20 + 40)

    def test_refused(self):
        m = self.machine(OTHER, hang=True)
        with self.assertRaisesRegex(RuntimeError, 'no GPU'):
            self.start(m)
        self.assertFalse(m.mine)

    def test_account_is_full(self):
        with self.assertRaisesRegex(RuntimeError, '2 is the most'):
            self.start(self.machine(OTHER + OTHER.replace('y2', 'z3')))
        self.assertNotIn('new', self.calls)

    def test_late_session_under_no_name(self):
        with self.assertRaisesRegex(RuntimeError, 'z3'):
            self.start(self.machine(OTHER, OTHER + OTHER.replace('y2', 'z3'), hang=True))

    def test_stop_is_checked(self):
        self.machine(MINE + OTHER, OTHER).stop()
        with self.assertRaisesRegex(RuntimeError, 'STILL RUNNING'):
            self.machine(MINE).stop()


class Pictures(unittest.TestCase):
    def test_apart(self):
        a = np.zeros((10, 10, 3), np.uint8)
        b = a.copy()
        self.assertEqual(draw.apart(a, b), (0, 0))
        b[0, 0] = [0, 0, 60]
        b[0, 1] = [9, 0, 0]
        self.assertEqual(draw.apart(a, b), (69 / 300, .01))


class Machine(unittest.TestCase):
    """colab_draw.mjs, in Node, with no browser."""
    def node(self, body):
        url = (draw.HERE / 'colab_draw.mjs').as_uri()
        done = subprocess.run(['node', '--input-type=module', '-e', f'import {{ refuse, watch }} from {json.dumps(url)}\n{body}'], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)

    def test_adapters(self):
        card = {'vendor': 'nvidia', 'architecture': 'lovelace', 'device': '', 'description': '', 'fallback': False}
        got = self.node(f"""const card = {json.dumps(card)}
            console.log(JSON.stringify([card, null, {{ ...card, vendor: 'google', architecture: 'swiftshader' }}, {{ ...card, vendor: 'mesa', description: 'llvmpipe (LLVM 20)' }}, {{ ...card, fallback: true }}, {{ ...card, vendor: 'intel' }}].map(refuse)))""")
        self.assertIsNone(got[0])
        self.assertTrue(all(got[1:]), got)

    def test_missing_is_not_absent(self):
        with tempfile.TemporaryDirectory() as t:
            Path(t, 'here.bin').write_text('1')
            got = self.node(f"""const w = watch({json.dumps(t)}, ['here.bin', 'sf/away.bin'])
                const said = ['/here.bin', '/sf/away.bin', '/weather'].map(w.fail)
                console.log(JSON.stringify([said, [...w.asked], [...w.missing]]))""")
        self.assertEqual(got, [[None, 404, None], ['here.bin', 'sf/away.bin'], ['sf/away.bin']])


if __name__ == '__main__':
    unittest.main()
