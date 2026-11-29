"""Tests for Tom Camp's order blocks (engine/orderblocks.py) on hand-built H1 candles and their mirror image.
Run: python -m unittest discover -s tests -v"""
import unittest
from datetime import datetime, timedelta, timezone

from ictscan.engine import orderblocks
from ictscan.engine.core import Bar

T0 = datetime(2026, 11, 2, 0, 0, tzinfo=timezone.utc)
H = timedelta(hours=1)
# Drift down to a swing low; the last down candle (index 23, 101 → 100, low 99.5) is the OB; then a displacement up
# leaves an FVG (OB high 101.2 < low 102 of candle 25) and closes above the OB high; drift above.
DOWN = [(110 - k * 0.4, 110 - (k + 1) * 0.4) for k in range(23)]          # closes down to 100.8
OB = [(101.0, 100.0, 101.2, 99.5)]
UP = [(100.0, 103.0, 103.1, 99.9), (103.0, 105.0, 105.2, 102.0), (105.0, 106.0, 106.3, 104.8)]
HIGH = [(106.0, 106.5, 106.8, 105.5), (106.5, 106.2, 107.0, 105.9), (106.2, 106.4, 106.6, 105.8)] * 4


def bars(rows, mirror=False):
    out = []
    for n, r in enumerate(rows):
        o, c = r[0], r[1]
        h = r[2] if len(r) > 2 else max(o, c) + 0.1
        lo = r[3] if len(r) > 3 else min(o, c) - 0.1
        if mirror:
            o, h, lo, c = -o, -lo, -h, -c
        out.append(Bar(T0 + n * H, T0 + (n + 1) * H, o, h, lo, c))
    return out


def the_ob(rows, mirror=False):
    obs = [o for o in orderblocks.find(bars(rows, mirror)) if o["t"] == T0 + 23 * H]
    return obs[0] if obs else None


class OrderBlocks(unittest.TestCase):
    def test_last_down_candle_engulfed_with_fvg_is_fresh(self):
        o = the_ob(DOWN + OB + UP + HIGH)
        self.assertEqual(o["dir"], "bullish")
        self.assertEqual(o["zone"], [99.5, 101.2])
        self.assertEqual((o["entry"], o["stop"]), (101.2, 99.5))
        self.assertEqual(o["fvg"], [101.2, 102.0])
        self.assertEqual(o["state"], "fresh")
        self.assertEqual(o["valid_t"], T0 + 25 * H)  # candle 24 closes 103 > 101.2

    def test_not_valid_without_a_close_above_its_high(self):
        weak = [(100.0, 101.1, 101.15, 99.9)] + [(101.1, 100.9, 101.15, 100.7)] * 12
        self.assertIsNone(the_ob(DOWN + OB + weak))

    def test_retest_is_tapped_and_in_zone(self):
        o = the_ob(DOWN + OB + UP + HIGH + [(106.0, 101.5, 106.1, 101.0)])
        self.assertEqual((o["state"], o["in_zone"]), ("tapped", True))

    def test_close_below_the_low_removes_it(self):
        self.assertIsNone(the_ob(DOWN + OB + UP + HIGH + [(106.0, 99.0, 106.1, 98.8)]))

    def test_reasons(self):
        (o,) = [x for x in orderblocks.find(bars(DOWN + OB + UP + HIGH), digits=1) if x["t"] == T0 + 23 * H]
        self.assertIn("last down-close candle", o["why"][1])
        self.assertIn("closed 103.0, above the OB high 101.2", o["why"][2])
        self.assertTrue(o["why"][3].startswith("FVG 101.2 – 102.0"))
        (b,) = [x for x in orderblocks.find(bars(DOWN + OB + UP + HIGH, True), digits=1) if x["t"] == T0 + 23 * H]
        self.assertIn("closed -103.0, below the OB low -101.2", b["why"][2])
        self.assertTrue(b["why"][-1].startswith("Plan: sell at -101.2 (OB low), stop -99.5"))

    def test_fvg_closed_through_is_filled(self):
        o = the_ob(DOWN + OB + UP + HIGH + [(106.0, 100.5, 106.1, 100.2)])  # closes below the FVG low 101.2, above 99.5
        self.assertEqual(o["state"], "tapped")
        self.assertFalse(o["fvg_ok"])
        self.assertIsNotNone(o["fvg_filled_t"])
        self.assertTrue(the_ob(DOWN + OB + UP + HIGH)["fvg_ok"])

    def test_bearish_mirror(self):
        o = the_ob(DOWN + OB + UP + HIGH, mirror=True)
        self.assertEqual(o["dir"], "bearish")
        self.assertEqual(o["zone"], [-101.2, -99.5])
        self.assertEqual((o["entry"], o["stop"]), (-101.2, -99.5))


if __name__ == "__main__":
    unittest.main()
