"""Keep shadowed concrete in the picture and test its finish in matching light."""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from PIL import Image

from street_checks import ASPHALT, CONCRETE, measure, verdicts


class StreetLight(unittest.TestCase):
    def compare(self, normal, direct):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        png = Path(folder.name) / "view.png"
        for file, grey in [(png, normal), (png.with_stem("view@sun"), direct)]:
            if grey is not None:
                image = Image.new("L", (120, 90), 125)
                image.paste(grey, (60, 0, 120, 90))
                image.save(file)
        grid = [[x, y, ASPHALT if x < 60 else CONCRETE, 6, 100, x, y]
                for x in range(6, 120, 12) for y in range(5, 90, 9)]
        return measure(png, {"grid": grid, "camera": {}, "sunControl": True}, None)

    def test_sunlit_road_beside_a_shaded_walk(self):
        result = self.compare(116, 208)
        self.assertEqual(verdicts("street", result, 0.81), [])
        self.assertEqual(result["litSamples"], [50, 0])
        self.assertEqual(result["sunControl"]["samples"], [50, 40])

    def test_dark_pavement_fails_even_in_complete_shadow(self):
        result = self.compare(70, 120)
        self.assertTrue(any("control asphalt" in s for s in verdicts("street", result, 0.81)))

    def test_real_sunlight_is_judged_even_if_the_control_passes(self):
        result = self.compare(140, 162)
        self.assertTrue(any("sunlit asphalt" in s for s in verdicts("street", result, 0.81)))

    def test_missing_control_is_an_error(self):
        with self.assertRaises(FileNotFoundError):
            self.compare(116, None)
