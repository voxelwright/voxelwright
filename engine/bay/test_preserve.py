"""#1867: a save is only called saved when every byte is in the backup. Needs rclone, and uses folders as the remote.
Run: `python3 -m unittest test_preserve` from engine/bay."""
import contextlib
import io
import json
import os
import shutil
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import originals
import preserve


def jpeg(wide, tall):
    return (b'\xff\xd8\xff\xe0\x00\x04ab\xff\xc0\x00\x0b\x08' + tall.to_bytes(2, 'big') + wide.to_bytes(2, 'big')
            + b'\x01\x01\x11\x00' + b'pixels' + b'\xff\xd9')


@unittest.skipUnless(shutil.which('rclone'), 'rclone is not installed')
class Preserve(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.local, self.remote = Path(tmp.name) / 'here', Path(tmp.name) / 'there'
        self.local.mkdir()
        self.remote.mkdir()
        self.sets = {'a': dict(local=self.local, remote='a', what='a test', licence='none', skip=['/venv/**'])}
        env = mock.patch.dict(os.environ, VW_BACKUP_REMOTE=str(self.remote), RCLONE_CONFIG=os.devnull)
        env.start()
        self.addCleanup(env.stop)

    def run_it(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = preserve.main(list(args), self.sets)
        return code, out.getvalue()

    def put(self, name, text):
        path = self.local / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    def test_saves_checks_and_lists(self):
        self.put('area/cameras.json', 'one')
        self.assertEqual(self.run_it('status')[0], 1)
        self.assertEqual(self.run_it('save')[0], 0)
        self.assertEqual(self.run_it('status')[0], 0)
        entry = json.loads((self.remote / 'sf-city/CATALOG.json').read_text())['sets']['a']
        self.assertEqual((entry['files'], entry['bytes'], entry['folder']), (1, 3, 'a'))

    def test_secrets_and_environments_stay_here(self):
        for name in ('ok.json', 'keys/x.json', 'deep/keys/y', 'mapillary.token', '.env.local', 'venv/lib.py', 'b/half.part'):
            self.put(name, 'x')
        self.assertEqual(self.run_it('save')[0], 0)
        held = [str(p.relative_to(self.remote / 'sf-city/a')) for p in (self.remote / 'sf-city/a').rglob('*') if p.is_file()]
        self.assertEqual(held, ['ok.json'])

    def test_a_changed_file_keeps_its_old_version(self):
        path = self.put('cameras.json', 'old')
        self.run_it('save')
        when = path.stat()
        path.write_text('new')      # the same size and date: only its hash tells
        os.utime(path, ns=(when.st_atime_ns, when.st_mtime_ns))
        self.assertEqual(self.run_it('status')[0], 1)
        self.assertEqual(self.run_it('save')[0], 0)
        self.assertEqual((self.remote / 'sf-city/a/cameras.json').read_text(), 'new')
        self.assertEqual([p.read_text() for p in (self.remote / 'sf-city/replaced').rglob('cameras.json')], ['old'])

    def test_a_file_deleted_here_stays_in_the_backup_and_comes_back(self):
        path = self.put('area/photo.jpg', 'pixels')
        self.put('area/other.jpg', 'more')
        self.run_it('save')
        path.unlink()
        self.assertEqual(self.run_it('save')[0], 0)
        # The catalogue says what the backup holds, not what is left on this disk.
        self.assertEqual(json.loads((self.remote / 'sf-city/CATALOG.json').read_text())['sets']['a']['files'], 2)
        self.assertEqual(self.run_it('restore', 'a', 'area')[0], 0)
        self.assertEqual(path.read_text(), 'pixels')

    def test_built_cities_stay_here_and_the_work_beside_them_is_saved(self):
        self.sets['a']['cities'] = True
        for name in ('steps/try [2]/sf/current.json', 'steps/try [2]/page/core.wasm', 'steps/solids/E01.json', 'steps/kerb.py'):
            self.put(name, 'x')
        self.assertEqual(self.run_it('save')[0], 0)
        there = self.remote / 'sf-city/a'
        self.assertEqual(sorted(str(p.relative_to(there)) for p in there.rglob('*') if p.is_file()),
                         ['steps/kerb.py', 'steps/solids/E01.json'])

    def test_a_set_that_outgrew_its_limit_is_refused_by_name(self):
        self.put('notes.md', 'small')
        self.put('city/tiles.bay', 'x' * 3000)
        self.sets['a']['most'] = 1e-6       # GB, so 1,000 bytes
        code, out = self.run_it('save')
        self.assertEqual(code, 1)
        self.assertIn('(city 0.0 GB', out)
        self.assertFalse((self.remote / 'sf-city').exists())
        self.sets['a']['skip'] = ['/city/**']
        self.assertEqual(self.run_it('save')[0], 0)

    def test_a_copy_that_fails_is_not_called_saved(self):
        self.put('a.json', 'one')
        (self.remote / 'sf-city').write_text('a file where the folder should be')
        code, out = self.run_it('save')
        self.assertEqual(code, 1)
        self.assertIn('NOT SAVED', out)

    def test_originals_leave_a_square_open_until_all_of_it_is_there(self):
        root, work = preserve.backup_remote(), self.local / 'work'
        work.mkdir()
        photo = jpeg(7680, 3840)
        good = lambda i, _: (i, dict(id=i, captured_at=1000, held=originals.jpeg_size(photo)), None if i == '3' else photo)
        with mock.patch.object(originals, 'WORK', work), contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(originals.fetch('sq', ['1', '2'], '', root, lambda i, t: good(i, t) if i == '1' else (i, None, '503')))
            self.assertFalse((self.remote / 'sf-city/mapillary-originals').exists())
            self.assertTrue(originals.fetch('sq', ['1', '2', '3'], '', root, good))
        there = self.remote / 'sf-city/mapillary-originals'
        note = json.loads((there / 'sq.json').read_text())
        self.assertEqual(([m['id'] for m in note['images']], [m['id'] for m in note['without_original']]), (['1', '2'], ['3']))
        with tarfile.open(there / 'sq.tar') as tar:
            self.assertEqual(tar.getnames(), ['1.jpg', '2.jpg'])
            self.assertEqual(tar.extractfile('1.jpg').read(), photo)
        self.assertEqual(list(work.iterdir()), [])


class Jpeg(unittest.TestCase):
    def test_size_comes_from_the_picture(self):
        self.assertEqual(originals.jpeg_size(jpeg(7680, 3840)), (7680, 3840))
        self.assertIsNone(originals.jpeg_size(jpeg(7680, 3840)[:-2]))
        # Some cameras pad the file with zeros after the picture, 12,901 bytes of it in photograph 1591503134383111.
        self.assertEqual(originals.jpeg_size(jpeg(4160, 2080) + b'\xd9' * 5 + bytes(12896)), (4160, 2080))
        self.assertIsNone(originals.jpeg_size(jpeg(4160, 2080)[:-2] + bytes(12901)))
        self.assertIsNone(originals.jpeg_size(b'<html>busy</html>'))


if __name__ == '__main__':
    unittest.main()
