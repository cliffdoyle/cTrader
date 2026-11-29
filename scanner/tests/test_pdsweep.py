"""Tests for the previous-day sweep scanner (engine/pdsweep.py) on hand-built M5 candles.
Run: python -m unittest discover -s tests -v"""
import unittest
from datetime import datetime, timedelta, timezone

from ictscan.engine import pdsweep, pdsweep_live
from ictscan.engine.core import Bar

DAY0 = datetime(2026, 11, 24, 22, 0, tzinfo=timezone.utc)  # Tue 24 Nov 17:00 NY = start of Wednesday's trading day
M5 = timedelta(minutes=5)
PREV = [Bar(DAY0 - timedelta(days=1), DAY0, 100, 110, 90, 105)]  # PDH 110, PDL 90


def hours(*closes, high=None):
    """M5 candles for consecutive hours from DAY0: each hour opens at the previous close and ends at `close`;
    high[k] = that hour's highest price (one candle), default max(open, close)."""
    out, o = [], 105.0
    for k, c in enumerate(closes):
        hi = (high or {}).get(k, max(o, c))
        for m in range(12):
            t = DAY0 + timedelta(hours=k) + m * M5
            x = o + (c - o) * (m + 1) / 12
            h = hi if m == 6 else max(x, o + (c - o) * m / 12)
            out.append(Bar(t, t + M5, o + (c - o) * m / 12, h, min(x, o + (c - o) * m / 12), x))
        o = c
    return out


def scan(m5, now=None):
    return pdsweep.scan(PREV, [], m5, now or m5[-1].end)


class Sweeps(unittest.TestCase):
    def test_wick_through_and_1h_close_back_inside_is_a_sweep(self):
        row = scan(hours(106, 108, 109, high={2: 111.5}))
        s = row["sides"]["high"]
        self.assertEqual(s["state"], "swept")
        self.assertEqual(s["extreme"], 111.5)
        self.assertEqual(s["confirmed_t"], DAY0 + timedelta(hours=3))
        self.assertNotIn("low", row["sides"])
        self.assertEqual((row["pdh"], row["pdl"], row["mid"]), (110, 90, 100))

    def test_close_beyond_is_only_taken(self):
        s = scan(hours(106, 108, 111))["sides"]["high"]
        self.assertEqual((s["state"], s["confirmed_t"]), ("taken", None))

    def test_back_beyond_after_a_sweep_is_accepted(self):
        s = scan(hours(106, 108, 111, 109, 112))["sides"]["high"]
        self.assertEqual(s["state"], "accepted")
        self.assertEqual([e[0] for e in s["events"]], ["swept", "accepted"])

    def test_forming_hour_does_not_confirm(self):
        m5 = hours(106, 108, 109, high={2: 111.5})
        row = scan(m5[:-1], now=m5[-2].end)  # the 3rd hour has not closed
        self.assertEqual(row["sides"]["high"]["state"], "taken")

    def test_low_side_mirror(self):
        m5 = hours(100, 92, 91)
        self.assertNotIn("low", scan(m5)["sides"])
        m5[30] = Bar(m5[30].t, m5[30].end, m5[30].o, m5[30].h, 88.0, m5[30].c)  # wick below PDL in hour 2
        low = scan(m5)["sides"]["low"]
        self.assertEqual((low["state"], low["extreme"]), ("swept", 88.0))

    def test_yesterday_does_not_count(self):
        old = [Bar(DAY0 - M5, DAY0, 109, 115, 108, 109)]  # above PDH but before today's open
        self.assertEqual(scan(old + hours(106))["sides"], {})


class Records(unittest.TestCase):
    def test_record_and_pop_up_stage(self):
        row = scan(hours(106, 108, 109, high={2: 111.5}))
        b = pdsweep_live.board_row("EURUSD", row)
        (rec,) = pdsweep_live.records(b, row)
        self.assertEqual(rec["id"], f"EURUSD-PDS-high-{int(DAY0.timestamp())}")
        self.assertEqual((rec["dir"], rec["stage"]), ("bearish", "swept"))
        self.assertEqual(b["sides"]["high"]["beyond_pips"], 15000.0)  # 1.5 price units at EURUSD's 0.0001 pip


if __name__ == "__main__":
    unittest.main()
