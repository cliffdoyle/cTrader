import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from ictscan import ai, ai_lab
from ictscan.accounts import Accounts
from ictscan.ai_lab import AILab, LabError


class FakeCharts:
    def __init__(self, cov):
        self.cov = cov  # (sym, tf) → (first, last)

    def coverage(self, sym, tf):
        return self.cov.get((sym, tf), (None, None))


class FakeBacktests:
    def __init__(self, accounts):
        self.accounts, self.bodies = accounts, []

    def submit(self, uid, body):
        self.bodies.append(body)
        bid = f"bt{len(self.bodies)}"
        self.accounts.save_backtest(bid, uid, body["name"], {"strategy": "ifvg", "symbols": body["symbols"], "params": body["params"]})
        trades = [{"symbol": "NAS100", "dir": "long", "t_entry": 1735900000 + i * 86400, "t_exit": 1735903600 + i * 86400,
                   "entry": 1, "stop": 0, "target": 3, "exit": 3 if i % 3 == 0 else 0, "r": 2.0 if i % 3 == 0 else -1.0,
                   "outcome": "target" if i % 3 == 0 else "stop"} for i in range(9)]
        self.accounts.update_backtest(bid, status="done", summary={"trades": 9, "avg_r": 0.0}, result={
            "summary": {"trades": 9, "win_rate": 33.3, "avg_r": 0.0, "total_r": 0.0, "profit_factor": 1.0}, "trades": trades})
        return bid


def day(s):
    from datetime import datetime, timezone
    return int(datetime.fromisoformat(s).replace(tzinfo=timezone.utc).timestamp())


class AILabTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.accounts = Accounts(Path(self.tmp.name) / "platform.db")
        self.uid = self.accounts.create("admin", "password1", role="admin")["id"]
        full = {(s, tf): (day("2019-06-01"), day("2026-12-18")) for s in ("NAS100",) for tf in ("d1", "h4", "h1", "m5", "m1")}
        full.update({("EURUSD", tf): (day("2026-12-01"), day("2026-12-18")) for tf in ("d1", "h4", "h1", "m5")})
        self.bt = FakeBacktests(self.accounts)
        self.lab = AILab(self.accounts, self.bt, None, FakeCharts(full))
        self.patch = mock.patch.object(ai, "configured", return_value=True)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def wait(self, cid):
        for _ in range(200):
            if cid not in self.lab.running:
                return self.lab.view(self.uid, cid)
            time.sleep(0.02)
        self.fail("chat did not finish")

    def test_tool_loop_passes_reasoning_back_and_the_chat_shows_each_step(self):
        sent = []
        replies = iter([
            ({"role": "assistant", "content": "", "reasoning_content": "need the rule",
              "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "get_strategy", "arguments": "{}"}}]}, {"prompt_tokens": 10}),
            ({"role": "assistant", "content": "The live rule needs **obvious** 4H FVGs.", "reasoning_content": "done"}, {"prompt_tokens": 20}),
        ])

        def chat(messages, tools, system, tool_choice=None):
            sent.append(json.loads(json.dumps(messages)))
            return next(replies)
        with mock.patch.object(ai, "chat", side_effect=chat):
            cid = self.lab.ask(self.uid, None, "What is the live rule?")
            v = self.wait(cid)
        self.assertEqual(v["status"], "done")
        self.assertEqual([i["kind"] for i in v["items"]], ["user", "tool", "assistant"])
        self.assertEqual(v["items"][1]["summary"], "Read the live rule and settings")
        # DeepSeek thinking mode: the earlier assistant message goes back with its reasoning; our bookkeeping keys don't
        second = sent[1]
        self.assertEqual(second[1]["reasoning_content"], "need the rule")
        self.assertEqual(json.loads(second[2]["content"])["live_params"]["zone_max_atr"], 2.0)
        self.assertFalse(any(k.startswith("_") for m in second for k in m))
        self.assertEqual(v["usage"]["prompt_tokens"], 30)

    def test_step_limit_forces_an_answer_without_tools(self):
        choices = []
        call = {"role": "assistant", "content": "", "tool_calls": [{"id": "x", "type": "function",
                                                                     "function": {"name": "data_coverage", "arguments": "{}"}}]}

        def chat(messages, tools, system, tool_choice=None):
            choices.append(tool_choice)
            if tool_choice == "none":
                return {"role": "assistant", "content": "summary"}, {}
            return json.loads(json.dumps(call)), {}
        with mock.patch.object(ai_lab, "MAX_STEPS", 3), mock.patch.object(ai, "chat", side_effect=chat):
            v = self.wait(self.lab.ask(self.uid, None, "loop"))
        self.assertEqual(choices, [None, None, None, "none"])
        self.assertEqual(v["items"][-1], {"kind": "assistant", "text": "summary"})

    def test_backtests_stay_inside_the_cached_candles(self):
        rep, line, link = self.lab.t_run_backtest(self.uid, "c", ["NAS100"], start="2018-01-01", params={"zone_min_atr": 1.25})
        body = self.bt.bodies[-1]
        self.assertEqual(body["start"], "2019-07-31")  # first cached d1 + the 60-day warm-up
        self.assertEqual(body["end"], "2026-12-18")
        self.assertEqual(body["params"]["zone_min_atr"], 1.25)
        self.assertEqual(body["params"]["levels"], "h4")  # everything else = the live rule
        self.assertEqual(rep["summary"]["n"], 9)
        self.assertEqual(rep["by_year"]["2025"]["n"], 9)
        self.assertEqual(link, "#/backtest/bt1")
        with self.assertRaisesRegex(LabError, "no cached m1"):  # no 1m cached: refused, never downloaded
            self.lab.t_run_backtest(self.uid, "c", ["EURUSD"])
        with self.assertRaisesRegex(LabError, "unknown parameters"):
            self.lab.t_run_backtest(self.uid, "c", ["NAS100"], params={"risk": 5})
        self.assertEqual(len(self.bt.bodies), 1)

    def test_old_tool_results_are_dropped_first_when_the_context_grows(self):
        msgs = [{"role": "user", "content": "q"},
                {"role": "assistant", "content": "", "reasoning_content": "r" * 50, "tool_calls": []},
                {"role": "tool", "tool_call_id": "a", "content": "x" * 5000, "_summary": "s"},
                {"role": "tool", "tool_call_id": "b", "content": "y" * 5000}]
        with mock.patch.object(ai_lab, "CONTEXT_CHARS", 6000):
            out = AILab._for_model(msgs)
        self.assertIn("dropped", out[2]["content"])
        self.assertEqual(out[3]["content"], "y" * 5000)
        self.assertEqual(out[1]["reasoning_content"], "r" * 50)
        self.assertNotIn("_summary", out[2])

    def test_a_tool_call_cut_off_by_a_restart_gets_a_stub_reply_before_the_next_question(self):
        msgs = [{"role": "user", "content": "q"},
                {"role": "assistant", "content": "", "reasoning_content": "r", "tool_calls": [
                    {"id": "a", "type": "function", "function": {"name": "get_strategy", "arguments": "{}"}},
                    {"id": "b", "type": "function", "function": {"name": "run_backtest", "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": "a", "content": "{}"},
                {"role": "user", "content": "again"}]
        out = AILab._for_model(msgs)
        self.assertEqual([m["role"] for m in out], ["user", "assistant", "tool", "tool", "user"])
        self.assertEqual(out[3]["tool_call_id"], "b")
        self.assertIn("interrupted", out[3]["content"])


if __name__ == "__main__":
    unittest.main()
