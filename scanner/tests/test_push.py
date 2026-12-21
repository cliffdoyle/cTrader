import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from ictscan import push as pushmod


def sub(n):
    return {"endpoint": f"https://push.example/{n}", "keys": {"p256dh": "k", "auth": "a"}}


@unittest.skipIf(pushmod.Vapid01 is None, "pywebpush not installed")
class PushTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = Path(self.tmp.name)
        self.push = pushmod.Push(str(d / "p.db"), d / "vapid.pem")

    def tearDown(self):
        self.tmp.cleanup()

    def wait(self, fn, n):
        for _ in range(100):
            if fn.call_count >= n:
                return
            time.sleep(0.02)

    def test_keys_persist_and_each_device_gets_only_its_kinds(self):
        key = self.push.public_key()
        self.assertEqual(len(key), 87)  # 65-byte uncompressed P-256 point, base64url without padding
        self.assertEqual(pushmod.Push(self.push.db_path, self.push.key_path).public_key(), key)
        self.push.subscribe(1, sub(1), ["ready", "entry", "bogus"])
        self.push.subscribe(2, sub(2), None)  # defaults
        self.assertEqual(self.push.device(1, sub(1)["endpoint"]), ["ready", "entry"])
        with self.assertRaises(ValueError):
            self.push.subscribe(1, {"endpoint": "http://plain"}, ["entry"])
        with mock.patch.object(pushmod, "webpush") as wp:
            self.push.send("entry", "NAS100 · IFVG long entry", "Buy at …")
            self.wait(wp, 2)
            self.assertEqual(sorted(c.kwargs["subscription_info"]["endpoint"] for c in wp.call_args_list), [sub(1)["endpoint"], sub(2)["endpoint"]])
            self.assertEqual(json.loads(wp.call_args.kwargs["data"])["title"], "NAS100 · IFVG long entry")
            wp.reset_mock()
            self.push.send("tap", "t", "b")  # nobody asked for taps
            self.push.send("price", "p", "b", users={2})
            self.wait(wp, 1)
            time.sleep(0.1)
            self.assertEqual([c.kwargs["subscription_info"]["endpoint"] for c in wp.call_args_list], [sub(2)["endpoint"]])

    def test_a_gone_subscription_is_dropped(self):
        self.push.subscribe(1, sub(1), ["entry"])
        gone = pushmod.WebPushException("gone", response=mock.Mock(status_code=410))
        with mock.patch.object(pushmod, "webpush", side_effect=gone) as wp:
            self.push.send("entry", "t", "b")
            self.wait(wp, 1)
            time.sleep(0.1)
        self.assertIsNone(self.push.device(1, sub(1)["endpoint"]))

    def test_devices_with_the_old_per_stage_kinds_get_the_ready_alert(self):
        import sqlite3
        from contextlib import closing
        with closing(sqlite3.connect(self.push.db_path)) as c, c:
            c.execute("INSERT INTO push_subs VALUES (?, 1, ?, ?, '')", (sub(5)["endpoint"], json.dumps(sub(5)), json.dumps(["sweep", "exit", "price"])))
            c.execute("INSERT INTO push_subs VALUES (?, 1, ?, ?, '')", (sub(6)["endpoint"], json.dumps(sub(6)), json.dumps(["price"])))
        pushmod.Push(self.push.db_path, self.push.key_path)
        self.assertEqual(self.push.device(1, sub(5)["endpoint"]), ["ready", "price"])
        self.assertEqual(self.push.device(1, sub(6)["endpoint"]), ["price"])
        self.push.subscribe(1, sub(7), ["entry", "trade"])  # opted out of "ready" with the new kinds: stays out
        pushmod.Push(self.push.db_path, self.push.key_path)
        self.assertEqual(self.push.device(1, sub(7)["endpoint"]), ["entry", "trade"])

    def test_disabled_members_receive_nothing(self):
        self.push.allowed = lambda uid: uid != 2
        self.push.subscribe(1, sub(1), ["entry"])
        self.push.subscribe(2, sub(2), ["entry"])
        self.assertEqual([t["user_id"] for t in self.push._targets("entry")], [1])


if __name__ == "__main__":
    unittest.main()
