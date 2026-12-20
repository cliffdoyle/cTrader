"""Helpers shared by the live setup records (MMXM, previous-day sweeps, PB theory): NY time labels and stage timelines.

The original S1–S4 detectors lived here; they were removed on 2026-12-20 (muted since 2026-10-17, no edge in the backtest
or in ~3000 filter combinations — see the skill's findings.md). Git history has the code.
"""
from __future__ import annotations

from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")


def ny(t):
    return t.astimezone(NY).strftime("%a %d %b %H:%M")


def stage(s, name, t, note, price=None):
    s["timeline"].append({"stage": name, "t": t.isoformat(), "ny": ny(t), "note": note, "price": price})
    s["stage"], s["stage_t"] = name, t.isoformat()
