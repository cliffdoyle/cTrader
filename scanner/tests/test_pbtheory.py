"""Tests for PB Theory (engine/pbtheory.py): 1H FVG retest and 5m inversion, on hand-built 5m candles.
Run: python -m unittest discover -s tests -v"""
import unittest
from datetime import datetime, timedelta, timezone

from ictscan.engine import pbtheory
from ictscan.engine.core import Bar
from ictscan.engine.m4h import aggregate

T0 = datetime(2026, 11, 2, 0, 0, tzinfo=timezone.utc)
M5 = timedelta(minutes=5)
W = 0.02  # wick on every 5m candle


def hours(spec, mirror=False):
    """spec: list of (open, close) per hour; 12 straight-line 5m candles each (a steep hour leaves 5m gaps)."""
    out = []
    for k, (o, c) in enumerate(spec):
        s = (c - o) / 12
        for m in range(12):
            a, b = o + m * s, o + (m + 1) * s
            h, lo = max(a, b) + W, min(a, b) - W
            if mirror:
                a, b, h, lo = -a, -b, -lo, -h
            t = T0 + timedelta(hours=k) + m * M5
            out.append(Bar(t, t + M5, a, h, lo, b))
    return out


FLAT = [(100.0, 100.1), (100.1, 100.0)] * 15                                    # hours 0-29
ZONE = [(100.0, 101.0), (101.0, 104.0), (104.0, 105.0)]                          # H1 FVG 101.02 – 103.98
PULL = [(105.0, 105.5), (105.5, 103.5), (103.5, 101.6)]                          # gentle up, then steep down into it
UP = [(101.6, 104.0), (104.0, 106.0), (106.0, 110.0), (110.0, 112.0)]


def bars(spec, mirror=False):
    m5 = hours(spec, mirror)
    return {"m5": m5, "h1": aggregate(m5, 3600), "h4": aggregate(m5, 14400)}


def the_zone(spec, mirror=False):
    res = pbtheory.run(bars(spec, mirror))
    z = [r for r in res if r["tf"] == "h1" and r["dir"] == ("bearish" if mirror else "bullish")
         and r["t"] == T0 + timedelta(hours=31)]
    return z[0] if z else None


class PB(unittest.TestCase):
    def test_retest_and_inversion_triggers_a_long(self):
        r = the_zone(FLAT + ZONE + PULL + UP)
        self.assertAlmostEqual(r["lo"], 101.0 + W)
        self.assertAlmostEqual(r["hi"], 104.0 - W)
        self.assertEqual(r["state"], "triggered")
        self.assertGreater(r["gaps"], 0)
        self.assertAlmostEqual(r["trigger"], 105.5 - 0.5 / 12 - W)  # top gap: the leg's top candle low vs 2 later
        self.assertGreater(r["entry"], r["trigger"])
        self.assertAlmostEqual(r["stop"], 101.6 - W)
        self.assertEqual(r["trades"]["T1R"]["outcome"], "target")
        self.assertEqual(r["trades"]["T2R"]["outcome"], "open")

    def test_close_through_the_zone_invalidates_it(self):
        r = the_zone(FLAT + ZONE + [(105.0, 105.5), (105.5, 103.0), (103.0, 100.5)] + UP)
        self.assertEqual(r["state"], "invalidated")

    def test_no_5m_gap_in_the_leg_no_trade(self):
        slow = [(105.0, 104.8 - 0.3 * k) for k in range(1)] + [(104.8 - 0.3 * k, 104.5 - 0.3 * k) for k in range(9)]
        r = the_zone(FLAT + ZONE + slow)
        self.assertEqual(r["state"], "watching")
        self.assertEqual(r["gaps"], 0)

    def test_bearish_mirror(self):
        r = the_zone(FLAT + ZONE + PULL + UP, mirror=True)
        self.assertEqual(r["state"], "triggered")
        self.assertAlmostEqual(r["hi"], -(101.0 + W))
        self.assertAlmostEqual(r["stop"], -(101.6 - W))
        self.assertLess(r["entry"], r["trigger"])
        self.assertEqual(r["trades"]["T1R"]["outcome"], "target")


if __name__ == "__main__":
    unittest.main()
