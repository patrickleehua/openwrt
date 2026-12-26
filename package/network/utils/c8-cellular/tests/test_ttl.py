"""Validate opt-in TTL settings and firewall4 reconciliation without a modem."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import ttl as t


class TtlTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.replace("RUN", root / "run")
        self.replace("CONF", root / "etc" / "ttl.json")
        self.replace("RULES", t.RUN / "ttl.rules")
        self.replace("STATE", t.RUN / "ttl-status")
        self.replace("OWNER", t.RUN / "ttl-owner")
        self.replace("BOARD", root / "board")
        t.BOARD.write_text("nradio,c8-660-64m")
        self.link = ("br-lan", 7, "wwan0", 12)
        self.replace("discover", return_value=self.link)
        self.offload = self.replace("offload_configured", return_value=False)
        self.tags = set()
        self.replace("active_tags", side_effect=lambda: self.tags)
        self.reloads = 0
        self.replace("call", side_effect=self.reload)

    def replace(self, name, *args, **kwargs):
        p = patch.object(t, name, *args, **kwargs)
        self.addCleanup(p.stop)
        return p.start()

    def reload(self, *args, **kwargs):
        self.assertEqual(args, ("fw4", "reload"))
        self.reloads += 1
        text = t.RULES.read_text() if t.RULES.exists() else ""
        self.tags = {line.split('comment "')[1][:-1] for line in text.splitlines()}

    def test_input_and_scope(self):
        for invalid in (True, -1, 256, "64"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                t.config(dict(enabled=True, ttl=invalid, hop_limit=64))
        with self.assertRaises(ValueError):
            t.config(dict(enabled=True, ttl=0, hop_limit=0))
        lines = "".join(t.render(dict(ttl=64, hop_limit=63), self.link).values())
        self.assertEqual(lines.count('iifname "br-lan" meta iif 7 oifname "wwan0" meta oif 12'), 2)
        self.assertIn("ip ttl set 64", lines)
        self.assertIn("ip6 hoplimit set 63", lines)
        self.assertIn("fe80::/10, ff00::/8", lines)
        self.assertNotIn("ip6", "".join(t.render(dict(ttl=64, hop_limit=0), self.link).values()))

    def test_persist_readback_and_remove(self):
        settings = dict(enabled=True, ttl=64, hop_limit=65)
        result = t.apply("setTtl", settings)
        self.assertTrue(result["active"])
        self.assertEqual(result["device"], "wwan0")
        self.assertEqual(json.loads(t.CONF.read_text()), settings)
        self.assertEqual(t.apply("ttlStatus", {}), result)
        self.assertEqual(t.apply("refresh", {}), result)
        self.assertEqual(self.reloads, 1)
        # A firewall restart which drops the include is reconciled at the next tick.
        self.tags.clear()
        self.assertTrue(t.apply("refresh", {})["active"])
        self.assertEqual(self.reloads, 2)
        result = t.apply("setTtl", dict(settings, enabled=False))
        self.assertFalse(result["active"])
        self.assertFalse(t.RULES.exists())
        self.assertFalse(self.tags)
        self.assertFalse(t.OWNER.exists())

    def test_disabled_service_does_not_query_nft(self):
        with patch.object(t, "active_tags") as nft:
            self.assertFalse(t.apply("refresh", {})["active"])
            self.assertFalse(t.apply("refresh", {})["active"])
        nft.assert_not_called()
        self.assertFalse(t.OWNER.exists())

    def test_suspend_flows_during_offload_and_resume(self):
        settings = dict(enabled=True, ttl=64, hop_limit=0)
        self.assertTrue(t.apply("setTtl", settings)["active"])
        self.offload.return_value = True
        result = t.apply("refresh", {})
        self.assertTrue(result["enabled"])
        self.assertFalse(result["active"])
        self.assertIn("分载", result["reason"])
        self.assertFalse(t.RULES.exists())
        self.offload.return_value = False
        self.assertTrue(t.apply("refresh", {})["active"])
        self.assertFalse(t.apply("stop", {})["active"])
        self.assertFalse(t.RULES.exists())


if __name__ == "__main__":
    unittest.main()
