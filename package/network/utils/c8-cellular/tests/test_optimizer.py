"""Optimizer state machine with a simulated modem, clock and relay; no hardware or network."""
import calendar
import json
import struct
import socket
import ssl
import io
from contextlib import nullcontext
import math
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import cellular as c
import optimizer as o

os.environ["TZ"] = "UTC"
time.tzset()
MONDAY_10 = calendar.timegm((2026, 11, 30, 10, 0, 0))
SA = '"servingcell","NOCONN","NR5G-SA","TDD",460,1,ABC,225,FA,625000,78,11,-88,-10,21,1,-'
SETTINGS = dict(mode="auto", decision_minutes=5, min_dwell_minutes=45, gain_percent=15, quiet_hours="",
                speedtest_url="", speedtest_daily_mb=300, cloud_enabled=False, cloud_mode="direct", cloud_url="",
                cloud_token="secret", clear_cloud_token=False, provider_protocol="openai_chat_completions",
                provider_base_url="", provider_model="", provider_api_key="", clear_provider_api_key=False,
                provider_json_mode="prompt", provider_effort="")


class FakeModem:
    def __init__(self):
        self.state = dict(lte=[], nr=None)
        self.applied = []
        self.queries = 0
        self.resets = 0

    def lock_state(self, wait=None):
        self.queries += 1
        return dict(lte=list(self.state["lte"]), nr=self.state["nr"])

    def apply(self, meta):
        self.applied.append(meta)
        if meta is None:
            self.state = dict(lte=[], nr=None)
        elif meta["rat"] == "LTE":
            self.state = dict(lte=[(meta["channel"], meta["pci"])], nr=None)
        else:
            self.state = dict(lte=[], nr=(meta["pci"], meta["channel"], meta["scs"], meta["band"]))

    def reset(self):
        self.resets += 1

    def extras(self):
        return [], []

    def placement_sample(self):
        raise BlockingIOError


class FakeCloud:
    def __init__(self):
        self.busy = False
        self.sent = []
        self.result = None

    def submit(self, kind, method, url, token, payload=None):
        self.sent.append((kind, method, url, payload))
        return True

    def call(self, kind, fn):
        self.sent.append((kind, "CALL", None, fn))
        return True

    def take(self):
        result, self.result = self.result, None
        return result


class Clock:
    def __init__(self):
        self.wall, self.mono = float(MONDAY_10), 1000.0

    def advance(self, seconds):
        self.wall += seconds
        self.mono += seconds


def lte_status(clock, pci=35, rsrp=-95, sinr=10, rsrq=-10, ok=True, neighbours=(), rx=0):
    return dict(observed=int(clock.wall), enabled=True, up=ok, ipv4=["192.0.2.2"] if ok else [], ipv6=[],
                sim="READY", l3_device="wwan0", dns=[],
                signals=[dict(technology="LTE", pci=pci, channel=1850, band=3, rsrp=rsrp, rsrq=rsrq, sinr=sinr)],
                neighbours=[dict(technology="LTE", channel=1850, pci=n, rsrp=r, rsrq=-11) for n, r in neighbours],
                traffic=dict(rx=rx, tx=0))


class ParsingTests(unittest.TestCase):
    def test_probes_require_independent_controls(self):
        for dns in ([], ["223.5.5.5"], ["120.80.80.80"]):
            self.assertEqual(len(set(o.probe_targets({"dns": dns}))), 3)
        for replies, expected in [([0,3,3], (6,6)), ([1,3,3], (6,6)),
                                  ([0,2,3], (9,5)), ([0,0,0], (9,0)), ([0,3], (6,3))]:
            p = o.probe_round([(str(i),3,r,[]) for i,r in enumerate(replies)], 0)
            self.assertEqual((p["sent"],p["received"]), expected)
        p = o.probe_round([("a",0,0,[]), ("b",3,1,[3]), ("c",3,3,[4])], 0)
        self.assertEqual((p["sent"],p["received"]), (6,4))

    def test_lock_serving_and_carrier_parsers(self):
        state = o.parse_lock(['+QNWLOCK: "common/4g",1,1850,35'], ['+QNWLOCK: "common/5g",0'])
        self.assertEqual(state, dict(lte=[(1850, 35)], nr=None))
        self.assertEqual(o.lock_key(state), "LTE:1850:35")
        nr = o.parse_lock(['+QNWLOCK: "common/4g",0'], ['+QNWLOCK: "common/5g",529,627264,30,78'])
        self.assertEqual(o.lock_key(nr), "NR:627264:529")
        self.assertEqual(o.lock_meta(nr), dict(rat="NR", channel=627264, pci=529, scs=30, band=78))
        with self.assertRaises(ValueError):
            o.parse_lock(['+QNWLOCK: "common/4g",0'], [])
        self.assertIsNone(o.lock_key(None))

        key, meta, metrics = o.serving_info(dict(signals=c.signal_rows([SA]), serving=[SA]))
        self.assertEqual((key, meta["scs"], meta["band"], metrics["sinr"]), ("NR:625000:225", 30, 78, 21))
        self.assertTrue(o.lockable(meta))
        short = SA.rsplit(",", 2)[0]
        self.assertFalse(o.lockable(o.serving_info(dict(signals=c.signal_rows([short]), serving=[short]))[1]))
        nsa = ['"servingcell","NOCONN","LTE","FDD",460,1,ABC,35,1850,3,5,5,12,-97,-11,-65,16',
               '"NR5G-NSA",460,1,64,-90,20,-12,640000,78']
        key, meta, metrics = o.serving_info(dict(signals=c.signal_rows(nsa), serving=nsa))
        self.assertEqual((key, metrics["tech"], metrics["sinr"], metrics["rsrp"]), ("LTE:1850:35", "NR NSA", 20, -90))
        self.assertEqual(o.parse_qcainfo(['"PCC",1850,100,"LTE BAND 3",1,35,-90,-10,-60,15',
                                          '"SCC",627264,12,"NR5G BAND 78",1,529,-88,-10,-60,20']), ["B3", "n78"])
        busybox = ("64 bytes from 223.5.5.5: seq=0 ttl=116 time=25.442 ms\n64 bytes from 223.5.5.5: seq=1 ttl=116 time=31.0 ms\n"
                   "--- 223.5.5.5 ping statistics ---\n3 packets transmitted, 2 packets received, 33% packet loss")
        self.assertEqual(o.parse_ping(busybox), (3, 2, [25.442, 31.0]))
        self.assertEqual(o.parse_ping("3 packets transmitted, 3 received, 0% packet loss")[:2], (3, 3))
        self.assertEqual(o.percentile([10, 20, 30, 40], 95), 40)

    def test_settings_validation_keeps_token_and_adds_salt(self):
        current = o.validate(SETTINGS, dict(o.DEFAULTS))
        self.assertRegex(current["salt"], "^[0-9a-f]{32}$")
        self.assertNotIn("cloud_token", o.public(current))
        self.assertTrue(o.public(current)["cloud_token_configured"])
        self.assertEqual(o.validate(dict(SETTINGS, cloud_token=""), current)["cloud_token"], "secret")
        self.assertEqual(o.validate(dict(SETTINGS, cloud_token="", clear_cloud_token=True), current)["cloud_token"], "")
        self.assertEqual(o.validate(dict(SETTINGS, cloud_enabled=True, cloud_mode="relay", cloud_url="https://relay.example/"), current)["cloud_url"],
                         "https://relay.example")
        for bad in (dict(mode="x"), dict(decision_minutes=0), dict(decision_minutes=True), dict(quiet_hours="25-01"),
                    dict(quiet_hours="07-07"), dict(cloud_url="http://relay.example"), dict(cloud_enabled=True),
                    dict(speedtest_url="ftp://x.example/f"), dict(cloud_token="has space"), dict(gain_percent=101)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                o.validate(dict(SETTINGS, **bad), current)

    def test_policy_validation_rejects_anything_unexpected(self):
        good = dict(policy_ver=3, ttl_min=60, slots=[dict(hours="00-24", prefer=["c:0a1b2c", "unlock"], min_sinr=3)],
                    switch_if_gain_pct=20, explore=dict(allowed=False), explain="说明", extra="dropped")
        policy = o.validate_policy(good, 2)
        self.assertNotIn("extra", policy)
        self.assertNotIn("explore", policy)
        self.assertEqual(o.validate_policy({"policy": good}, 3)["policy_ver"], 3)
        for bad in (dict(policy_ver=1), dict(ttl_min=5), dict(slots=[dict(hours="25-01", prefer=["unlock"])]),
                    dict(slots=[dict(hours="00-24", prefer=["LTE:1850:35"])]),
                    dict(slots=[dict(hours="00-24", prefer=[])]), dict(explore=dict(allowed=True, cell="c:0a1b2c")),
                    dict(switch_if_gain_pct=500), dict(explain="x" * 301)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                o.validate_policy(dict(good, **bad), 2)
        self.assertTrue(o.in_hours(23, o.hours_spec("23-07")))
        self.assertTrue(o.in_hours(3, o.hours_spec("23-07")))
        self.assertFalse(o.in_hours(7, o.hours_spec("23-07")))

    def test_stats_weighted_mean_decay_and_trim(self):
        stats = o.Stats()
        stats.add("LTE:1:1", "wd10", 0, 1.0, 80, 0.8, rtt=40, loss=0)
        stats.add("LTE:1:1", "wd10", 0, 1.0, 60, 0.6, rtt=60, loss=2)
        entry = stats.get("LTE:1:1", "wd10", 0)
        self.assertEqual((entry["q"], entry["w"], entry["rtt"], entry["loss"]), (70, 2.0, 50, 1))
        stats.add("LTE:1:1", "wd10", 0, 0.0, None, None, outage=1.0)
        later = stats.get("LTE:1:1", "wd10", o.HALF_LIFE)
        self.assertAlmostEqual(later["w"], 1.0)
        self.assertAlmostEqual(later["out"], 0.5)
        self.assertEqual(later["q"], 70)
        for i in range(70):
            stats.remember(f"LTE:1:{i}", dict(rat="LTE", channel=1, pci=i), i)
        self.assertEqual(len(stats.data["meta"]), 64)
        self.assertNotIn("LTE:1:1", stats.data["cells"])
        self.assertIsInstance(json.dumps(stats.snapshot()), str)


class ProviderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name, value in (("RUN", self.root / "run"), ("CONF", self.root / "etc" / "optimizer.json")):
            p = patch.object(o, name, value)
            p.start()
            self.addCleanup(p.stop)

    def test_timezone_works_without_tzset(self):
        tzfile = self.root / "TZ"
        tzfile.write_text("CST-8\n")
        saved = os.environ.pop("TZ")
        try:
            with patch.object(o, "TZFILE", tzfile), patch.object(o, "TZ_OFFSET", None), \
                    patch.object(o.time, "tzset", None):
                o.setup_timezone()
                self.assertEqual(o.TZ_OFFSET, 8 * 3600)
                self.assertEqual(o.bucket_of(MONDAY_10), "wd18")
        finally:
            os.environ["TZ"] = saved
        self.assertEqual(o.posix_offset("EST5EDT,M3.2.0,M11.1.0"), -5 * 3600)
        self.assertEqual(o.posix_offset("<+0530>-5:30"), 19800)
        self.assertIsNone(o.posix_offset("garbage"))

    def test_provider_settings_are_validated_and_key_is_write_only(self):
        direct = dict(SETTINGS, cloud_enabled=True, provider_base_url="https://api.deepseek.com/v1/",
                      provider_model="deepseek-chat", provider_api_key="sk-live")
        saved = o.validate(direct, dict(o.DEFAULTS))
        self.assertEqual((saved["provider_base_url"], saved["provider_api_key"]), ("https://api.deepseek.com/v1", "sk-live"))
        shown = o.public(saved)
        self.assertNotIn("provider_api_key", shown)
        self.assertTrue(shown["provider_api_key_configured"])
        self.assertEqual(o.validate(dict(direct, provider_api_key=""), saved)["provider_api_key"], "sk-live")
        moved = o.validate(dict(direct, provider_base_url="https://api.moonshot.cn/v1", provider_api_key=""), saved)
        self.assertEqual(moved["provider_api_key"], "", "a saved key never follows the address to another service")
        relay = dict(SETTINGS, cloud_enabled=True, cloud_mode="relay", cloud_url="https://relay.example/a", cloud_token="t0ken")
        kept = o.validate(relay, dict(o.DEFAULTS))
        self.assertEqual(o.validate(dict(relay, cloud_url="https://relay.example/b", cloud_token=""), kept)["cloud_token"], "t0ken")
        self.assertEqual(o.validate(dict(relay, cloud_url="https://other.example/a", cloud_token=""), kept)["cloud_token"], "")
        cleared = o.validate(dict(direct, provider_api_key="", clear_provider_api_key=True), saved)
        self.assertEqual(cleared["provider_api_key"], "")
        local = o.validate(dict(direct, provider_base_url="http://192.168.1.50:11434/v1", provider_api_key=""),
                           dict(o.DEFAULTS))
        self.assertEqual(local["provider_base_url"], "http://192.168.1.50:11434/v1")
        for bad in (dict(provider_base_url="http://8.8.8.8/v1"), dict(provider_model=""),
                    dict(provider_protocol="gemini"), dict(provider_json_mode="xml"), dict(cloud_mode="both"),
                    dict(provider_protocol="anthropic_messages", provider_api_key=""),
                    dict(provider_base_url="https://x.example/v1?key=1"), dict(provider_api_key="has space")):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                o.validate(dict(direct, **bad), dict(o.DEFAULTS))
        relay = o.validate(dict(SETTINGS, cloud_enabled=True, cloud_mode="relay", cloud_url="https://relay.example"),
                           dict(o.DEFAULTS))
        self.assertEqual(relay["cloud_mode"], "relay")

    def test_model_rpcs_use_saved_key_and_report_errors(self):
        o.main("saveOptimizer", dict(SETTINGS, provider_base_url="https://api.deepseek.com/v1",
                                     provider_model="deepseek-chat", provider_api_key="sk-saved"))
        args = dict(protocol="openai_chat_completions", base_url="https://api.deepseek.com/v1", api_key="")
        with patch.object(o.llm, "list_models", return_value=([("deepseek-chat", "deepseek-chat")], False)) as listing:
            self.assertEqual(o.main("optModels", args),
                             {"models": [{"id": "deepseek-chat", "name": "deepseek-chat"}], "truncated": False})
        self.assertEqual(listing.call_args[0][0]["api_key"], "sk-saved")
        with patch.object(o.llm, "list_models", return_value=([], False)) as listing:
            o.main("optModels", dict(args, base_url="https://api.moonshot.cn/v1"))
        self.assertEqual(listing.call_args[0][0]["api_key"], "", "the saved key stays with the service it belongs to")
        policy = dict(ttl_min=60, slots=[dict(hours="00-24", prefer=["unlock"])], explore=dict(allowed=False), explain="x")
        test = dict(args, model="deepseek-chat", api_key="sk-new", json_mode="object", effort="")
        with patch.object(o.llm, "decide_full", return_value=(policy, {"input": 1}, 640, "{}")) as decide:
            self.assertEqual(o.main("optTestModel", test)["latency_ms"], 640)
        self.assertEqual((decide.call_args[0][0]["api_key"], decide.call_args[0][0]["json_mode"]), ("sk-new", "object"))
        with patch.object(o.llm, "list_models", side_effect=o.llm.ModelError("模型服务返回 HTTP 401（Key 无效）")):
            with self.assertRaisesRegex(ValueError, "401"):
                o.main("optModels", args)
        with self.assertRaisesRegex(ValueError, "模型名称"):
            o.main("optTestModel", dict(test, model=""))


class RetryTests(unittest.TestCase):
    PROVIDER = dict(protocol="openai_chat_completions", base_url="https://api.example.com/v1", api_key="k", model="m")

    def opener(self, *outcomes):
        calls = []

        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        class Opener:
            def open(self, request, timeout=None):
                calls.append(request.full_url)
                outcome = outcomes[len(calls) - 1]
                if isinstance(outcome, BaseException):
                    raise outcome
                return Response(outcome)
        return Opener(), calls

    def test_dropped_tls_is_retried(self):
        eof = o.llm.urllib.error.URLError(ssl.SSLEOFError(8, "[SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred"))
        opener, calls = self.opener(eof, b'{"ok": 1}')
        waits = []
        self.assertEqual(o.llm.http(self.PROVIDER, "GET", "https://api.example.com/v1/models", opener=opener,
                                    sleep=waits.append), {"ok": 1})
        self.assertEqual((len(calls), waits), (2, [1.0]))
        opener, calls = self.opener(eof, eof, eof)
        with self.assertRaisesRegex(o.llm.ModelError, "已重试 2 次"):
            o.llm.http(self.PROVIDER, "GET", "https://api.example.com/v1/models", opener=opener, sleep=waits.append)
        self.assertEqual(len(calls), 3)

    def test_dns_wire_format(self):
        query = o.llm.dns_query("api.example.com", 0x1234)
        self.assertEqual(query[:4], b"\x12\x34\x01\x00")
        self.assertIn(b"\x03api\x07example\x03com\x00", query)
        answer = (struct.pack(">HHHHHH", 0x1234, 0x8180, 1, 2, 0, 0) + query[12:]
                  + b"\xc0\x0c" + struct.pack(">HHIH", 5, 1, 60, 6) + b"\x03cdn\xc0\x10"
                  + b"\xc0\x2d" + struct.pack(">HHIH", 1, 1, 60, 4) + bytes([203, 0, 113, 7]))
        self.assertEqual(o.llm.dns_answers(answer, 0x1234), ["203.0.113.7"])
        self.assertEqual(o.llm.dns_answers(answer, 0x9999), [], "an answer to another query is ignored")
        failed = struct.pack(">HHHHHH", 0x1234, 0x8183, 1, 0, 0, 0) + query[12:]
        self.assertEqual(o.llm.dns_answers(failed, 0x1234), [])

    def test_router_dns_failure_falls_back_to_the_carrier(self):
        # Field report with OpenClash on: "无法连接模型服务：[Errno -3] Try again".
        again = o.llm.urllib.error.URLError(socket.gaierror(-3, "Try again"))
        broken, calls = self.opener(again)
        working, direct = self.opener(b'{"ok": 1}')
        provider = dict(self.PROVIDER, dns=["10.0.0.1"], device="wwan0")
        with patch.object(o.llm, "resolve_direct", return_value=["203.0.113.7"]) as resolve, \
                patch.object(o.llm, "pinned_opener", return_value=working) as pin:
            self.assertEqual(o.llm.http(provider, "GET", "https://api.example.com/v1/models", opener=broken,
                                        sleep=lambda d: None), {"ok": 1})
        resolve.assert_called_once_with("api.example.com", ["10.0.0.1"], "wwan0")
        pin.assert_called_once_with("203.0.113.7")
        broken, calls = self.opener(again)
        with patch.object(o.llm, "resolve_direct", return_value=[]):
            with self.assertRaisesRegex(o.llm.ModelError, "OpenClash"):
                o.llm.http(provider, "GET", "https://api.example.com/v1/models", opener=broken, sleep=lambda d: None)
        broken, calls = self.opener(again, again, again)
        with self.assertRaisesRegex(o.llm.ModelError, "OpenClash"):
            o.llm.http(self.PROVIDER, "GET", "https://api.example.com/v1/models", opener=broken, sleep=lambda d: None)
        self.assertEqual(len(calls), 3, "without carrier DNS a temporary failure is still retried")

    def test_other_failures_are_not_retried(self):
        refused = o.llm.urllib.error.URLError(ConnectionRefusedError(111, "Connection refused"))
        opener, calls = self.opener(refused)
        with self.assertRaisesRegex(o.llm.ModelError, "无法连接模型服务"):
            o.llm.http(self.PROVIDER, "GET", "https://api.example.com/v1/models", opener=opener, sleep=lambda d: None)
        self.assertEqual(len(calls), 1)
        half = o.llm.IncompleteRead(b"{")
        opener, calls = self.opener(half, b"{}")
        self.assertEqual(o.llm.http(self.PROVIDER, "GET", "https://api.example.com/v1/models", opener=opener,
                                    sleep=lambda d: None), {})


class JudgeModelTests(unittest.TestCase):
    def test_learns_signal_effect_and_reports_uncertainty(self):
        model = o.JudgeModel()
        rng = __import__("random").Random(3)
        fresh = model.predict(o.JudgeModel.features(10, -90, -10, MONDAY_10, 0)[0])
        for i in range(300):
            rsrp = rng.uniform(-120, -70)
            x, _ = o.JudgeModel.features(rng.uniform(-5, 25), rsrp, -10, MONDAY_10 + 600 * i, 0)
            model.update(x, 10 + 80 * o.placement.norm(rsrp, -125, -70) + rng.gauss(0, 2), MONDAY_10 + 600 * i)
        weights = {f["name"]: f["weight"] for f in model.summary()["features"]}
        self.assertAlmostEqual(weights["RSRP"], 80, delta=8)
        self.assertLess(abs(weights["SINR"]), 8)
        strong, strong_var = model.predict(o.JudgeModel.features(10, -75, -10, MONDAY_10, 0)[0])
        weak, _ = model.predict(o.JudgeModel.features(10, -118, -10, MONDAY_10, 0)[0])
        self.assertGreater(strong - weak, 50)
        self.assertLess(strong_var, fresh[1] / 10, "uncertainty shrinks with data")
        self.assertLess(model.summary()["residual_sd"], 4)
        x, missing = o.JudgeModel.features(None, -75, None, MONDAY_10, 0)
        self.assertEqual(missing, 2)
        self.assertGreater(model.predict(x, missing)[1], strong_var + 40, "unknown inputs widen the prediction")
        clone = o.JudgeModel(json.loads(json.dumps(model.to_dict())))
        self.assertAlmostEqual(clone.predict(x, missing)[0], model.predict(x, missing)[0], places=3)
        self.assertEqual(len(model.summary()["features"]), len(o.FEATURES))
        self.assertTrue(model.summary()["ready"])


class MonitorIntervalTests(unittest.TestCase):
    def test_fast_while_changing_slow_when_stable(self):
        s = dict(up=True, ipv4=["192.0.2.2"], link_action="已连接", signals=[dict(pci=1, rsrp=-90, sinr=10)])
        self.assertEqual(c.monitor_interval(s, False, 0, 100, 400, 60, True), 60)
        for args in ((s, True, 0, 100, 400, 60, True), (s, False, 200, 100, 400, 60, True),
                     (s, False, 0, 100, 200, 60, True), (dict(s, up=False), False, 0, 100, 400, 60, True),
                     (dict(s, link_action="正在拨号"), False, 0, 100, 400, 60, True), (s, False, 0, 100, 400, 60, False)):
            self.assertEqual(c.monitor_interval(*args), c.FAST_SECONDS)
        moved = dict(signals=[dict(pci=1, rsrp=-93, sinr=10)])
        self.assertFalse(c.signal_moved(s, dict(signals=[dict(pci=1, rsrp=-91, sinr=11)])))
        self.assertTrue(c.signal_moved(s, moved))
        self.assertTrue(c.signal_moved(s, dict(signals=[dict(pci=2, rsrp=-90, sinr=10)])))


class EngineTests(unittest.TestCase):
    def test_isolated_loss_remains_visible_but_does_not_penalize_quality(self):
        self.feed(60)
        mono = self.clock.mono
        self.engine.probe_results.append(o.probe_round(
            [("a",3,0,[]), ("b",3,3,[15]*3), ("c",3,3,[15]*3)], mono))
        k = self.engine.kpi(mono,900)
        self.assertEqual((k["raw_loss"], k["loss"], k["targets"]["a"]), (33.3, 0, [3,0]))
        self.assertIsNone(self.engine.kpi(mono+901, 900))

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for name, value in (("RUN", root / "run"), ("STORE", root / "etc"), ("CONF", root / "etc" / "optimizer.json"),
                            ("STATS", root / "etc" / "opt-stats.json")):
            p = patch.object(o, name, value)
            p.start()
            self.addCleanup(p.stop)
        o.RUN.mkdir(parents=True)
        self.clock, self.modem, self.cloud = Clock(), FakeModem(), FakeCloud()
        self.engine = o.Engine(dict(o.DEFAULTS, mode="auto", salt="00" * 16), o.Stats(), self.modem, self.cloud,
                               clock=lambda: self.clock.wall, mono=lambda: self.clock.mono)

    def now(self):
        return self.clock.wall, self.clock.mono

    def feed(self, seconds, step=10, **status):
        for _ in range(int(seconds // step)):
            self.clock.advance(step)
            self.engine.on_status(lte_status(self.clock, **status), *self.now())
            self.engine.guard(*self.now())
            self.engine.trial_step(*self.now())

    def messages(self, kind=None):
        return [entry["msg"] for entry in self.engine.log if kind in (None, entry["kind"])]

    def test_guard_unlocks_a_dead_lock_only_in_auto_mode(self):
        self.modem.state = dict(lte=[(1850, 36)], nr=None)
        self.feed(10, pci=36)
        self.engine.check_lock(*self.now())
        self.assertEqual((self.engine.owner, self.engine.config_key()), ("inherited", "LTE:1850:36"))
        (o.RUN / "trial").write_text('{"phase":"start"}')
        self.feed(120, ok=False, pci=36)
        self.assertEqual(self.modem.applied, [], "SIM trials of the link supervisor own the outage")
        (o.RUN / "trial").write_text("{}")
        self.engine.fault_since = None
        self.feed(50, ok=False, pci=36)
        self.assertEqual(self.modem.applied, [])
        self.feed(30, ok=False, pci=36)
        self.assertEqual(self.modem.applied, [None])
        self.assertEqual(self.engine.config_key(), "unlock")
        self.assertIn("LTE:1850:36", self.engine.cooldown)
        self.assertGreaterEqual(self.engine.stats.get("LTE:1850:36", o.bucket_of(self.clock.wall), self.clock.wall)["out"], 1)
        self.assertTrue(any("已恢复自动选网" in m for m in self.messages("guard")))

        self.engine.settings["mode"] = "suggest"
        self.modem.state = dict(lte=[(1850, 36)], nr=None)
        self.engine.check_lock(*self.now())
        self.feed(90, ok=False, pci=36)
        self.assertEqual(self.modem.applied, [None])
        self.assertTrue(any("建议解锁" in m for m in self.messages("suggest")))

    def test_long_outage_resets_module_at_most_hourly(self):
        self.feed(10)
        self.engine.check_lock(*self.now())
        self.feed(620, ok=False)
        self.assertEqual(self.modem.resets, 1)
        self.feed(1200, ok=False)
        self.assertEqual(self.modem.resets, 1)
        self.feed(2400, ok=False)
        self.assertEqual(self.modem.resets, 2)

    def test_trial_without_data_rolls_back_and_cools_down(self):
        self.feed(10, neighbours=[(36, -92)])
        self.engine.check_lock(*self.now())
        self.engine.start_trial("LTE:1850:36", "测试", "local", False, 50.0, *self.now())
        self.assertEqual(self.modem.state["lte"], [(1850, 36)])
        self.feed(100, ok=False, pci=36)
        self.assertIsNone(self.engine.trial)
        self.assertEqual(self.modem.state, dict(lte=[], nr=None))
        self.assertGreater(self.engine.cooldown["LTE:1850:36"], self.clock.mono)
        self.assertTrue(any("仍无数据" in m for m in self.messages("rollback")))

    def test_trial_keeps_a_better_cell_and_drops_a_worse_one(self):
        self.feed(900, sinr=0, rsrp=-106, neighbours=[(36, -88)])
        self.engine.check_lock(*self.now())
        baseline = o.quality(self.engine.kpi(self.clock.mono, 900))
        self.engine.start_trial("LTE:1850:36", "测试", "local", False, baseline, *self.now())
        self.feed(40, pci=36, sinr=20, rsrp=-85)
        self.assertEqual(self.engine.trial["phase"], "evaluate")
        self.feed(900, pci=36, sinr=20, rsrp=-85)
        self.assertIsNone(self.engine.trial)
        self.assertEqual(self.engine.config_key(), "LTE:1850:36")
        self.assertEqual(self.engine.outcomes[-1]["result"], "kept")

        self.engine.start_trial("LTE:1850:35", "测试", "local", False, 95.0, *self.now())
        self.feed(940, pci=35, sinr=0, rsrp=-106)
        self.assertIsNone(self.engine.trial)
        self.assertEqual(self.engine.config_key(), "LTE:1850:36")
        self.assertTrue(any("评估未达标" in m for m in self.messages("rollback")))

    def test_local_rule_needs_history_and_three_confirmations(self):
        self.engine.stats.add("LTE:1850:36", o.bucket_of(self.clock.wall), self.clock.wall, 2.0, 90.0, 0.9)
        self.feed(900, sinr=2, rsrp=-104, neighbours=[(36, -90), (37, -91)])
        self.engine.check_lock(*self.now())
        texts = []
        for _ in range(3):
            self.feed(300, sinr=2, rsrp=-104, neighbours=[(36, -90), (37, -91)])
            self.engine.decide(*self.now())
            texts.append(self.engine.decision["text"])
        self.assertIn("1/3", texts[0])
        self.assertIn("2/3", texts[1])
        self.assertEqual(self.engine.trial["target"], "LTE:1850:36")
        self.assertEqual(self.modem.state["lte"], [(1850, 36)])
        self.assertNotEqual(self.engine.trial["target"], "LTE:1850:37", "no history means no local exploration")

    def test_gates(self):
        self.feed(60)
        wall, mono = self.now()
        self.assertIsNone(self.engine.gate("LTE:1850:36", wall, mono))
        self.engine.last_switch = mono
        self.assertIn("不足 45 分钟", self.engine.gate("LTE:1850:36", wall, mono))
        self.engine.last_switch = mono - 10000
        self.engine.switch_times.extend([wall - 100, wall - 200])
        self.assertIn("上限", self.engine.gate("LTE:1850:36", wall, mono))
        self.engine.switch_times.clear()
        self.engine.cooldown["LTE:1850:36"] = mono + 10
        self.assertIn("冷却", self.engine.gate("LTE:1850:36", wall, mono))
        self.engine.cooldown.clear()
        self.engine.settings["quiet_hours"] = "09-11"
        self.assertIn("勿扰", self.engine.gate("LTE:1850:36", wall, mono))
        self.engine.settings["quiet_hours"] = ""
        self.feed(10, rx=10)
        self.feed(10, rx=10 + 50 * 2**20)
        self.assertIn("流量", self.engine.gate("LTE:1850:36", *self.now()))
        self.assertIsNone(self.engine.gate("unlock", *self.now()))

    def test_manual_lock_change_pauses_auto_mode(self):
        self.feed(30)
        self.engine.check_lock(*self.now())
        self.modem.state = dict(lte=[(1850, 99)], nr=None)
        self.engine.check_lock(*self.now())
        self.assertEqual(self.engine.owner, "manual")
        self.assertAlmostEqual(self.engine.pause_until, self.clock.wall + o.PAUSE)
        self.feed(900)
        self.engine.decide(*self.now())
        self.assertEqual(self.engine.decision["text"], "自动优化已暂停")

    def test_outage_history_unlocks_before_the_cell_goes_dark(self):
        self.modem.state = dict(lte=[(1850, 36)], nr=None)
        self.feed(900, pci=36)
        self.engine.check_lock(*self.now())
        bucket = o.bucket_of(self.clock.wall)
        self.engine.stats.add("LTE:1850:36", bucket, self.clock.wall, 1.0, 70, 0.7, outage=2.0)
        self.engine.decide(*self.now())
        self.assertEqual(self.modem.applied, [None])
        self.assertEqual(self.engine.trial["target"], "unlock")
        self.feed(40)
        self.assertIsNone(self.engine.trial)
        self.assertTrue(any("断网记录" in m for m in self.messages("action")))

    def test_cloud_policy_flow_and_privacy(self):
        self.engine.settings.update(cloud_enabled=True, cloud_mode="relay", cloud_url="https://relay.example",
                                    cloud_token="t")
        self.feed(900, neighbours=[(36, -90)])
        self.engine.check_lock(*self.now())
        self.engine.cloud_step(*self.now())
        self.assertEqual(self.cloud.sent[-1][:2], ("policy", "GET"))
        self.cloud.result = ("policy", True, {"policy": None})
        self.engine.cloud_step(*self.now())
        self.assertEqual(self.engine.cloud_note, "中转暂无策略")
        kind, method, url, payload = self.cloud.sent[-1]
        self.assertEqual((kind, method, url, payload["trigger"]), ("decide", "POST", "https://relay.example/v1/decide", "expired"))
        text = json.dumps(payload)
        self.assertNotIn("1850", text)
        self.assertNotIn("192.0.2.2", text)
        code = self.engine.code("LTE:1850:36")
        self.assertIn(code, [n["cell"] for n in payload["neighbors"]])
        self.engine.cloud_step(*self.now())
        self.assertEqual(len(self.cloud.sent), 2, "requests are spaced at least ten minutes apart")

        policy = dict(policy_ver=3, ttl_min=60, slots=[dict(hours="00-24", prefer=[code, "unlock"])], explain="晚高峰首选")
        self.cloud.result = ("decide", True, policy)
        self.engine.cloud_step(*self.now())
        self.assertEqual(self.engine.active_policy(self.clock.wall)["policy_ver"], 3)
        self.engine.decide(*self.now())
        self.assertEqual(self.engine.trial["target"], "LTE:1850:36")
        self.assertEqual(self.engine.trial["source"], "cloud")
        self.cloud.result = ("decide", True, dict(policy, policy_ver=1))
        self.engine.cloud_step(*self.now())
        self.assertIn("版本回退", self.engine.cloud_note)
        self.assertEqual(self.engine.policy_ver, 3)

    def test_wifi_runs_with_the_optimizer_off_and_survives_a_failing_phase(self):
        self.engine.settings["mode"] = "off"
        with patch.object(self.engine, "wifi_step") as step:
            self.engine.step()
        step.assert_called_once()
        self.engine.settings["mode"] = "auto"
        with patch.object(self.engine, "decide", side_effect=RuntimeError("boom")), \
                patch.object(self.engine, "wifi_step") as step:
            self.engine.next["decision"] = 0
            self.engine.step()
        step.assert_called_once()
        self.assertTrue(any("boom" in m for m in self.messages("error")))

    def test_cloud_exploration_skips_the_serving_cell(self):
        # Field log 04:23-04:27: the policy "explored" the cell already serving us and the lock was refused.
        self.engine.settings.update(cloud_enabled=True)
        self.feed(900, neighbours=[(36, -90)])
        self.engine.check_lock(*self.now())
        serving = self.engine.serving[0]
        self.assertEqual(serving, "LTE:1850:35")
        self.engine.policy = dict(policy_ver=4, expires=self.clock.wall + 3600, slots=[], explain="x",
                                  explore=dict(allowed=True, cell=self.engine.code(serving), window="00-24"))
        self.assertIsNone(self.engine.choose(*self.now(), 60.0))
        self.engine.policy["explore"]["cell"] = self.engine.code("LTE:1850:36")
        self.assertEqual(self.engine.choose(*self.now(), 60.0)[0], "LTE:1850:36")

    def test_refused_lock_command_is_accepted_when_the_read_back_matches(self):
        self.feed(60, neighbours=[(36, -90)])
        self.engine.check_lock(*self.now())
        refuse = ValueError("模块拒绝指令 +CME ERROR: 904")
        with patch.object(self.modem, "apply", side_effect=refuse):
            self.engine.apply("unlock")
            self.assertEqual(self.engine.config_key(), "unlock")
            self.assertTrue(any("回读确认已是目标状态" in m for m in self.messages("info")))
            with self.assertRaisesRegex(ValueError, "904"):
                self.engine.apply("LTE:1850:36")

    def test_modem_only_clears_locks_that_exist(self):
        sent = []

        def at(command, timeout=None):
            sent.append(command)
            if command == 'AT+QNWLOCK="common/4g"':
                return ['+QNWLOCK: "common/4g",0']
            if command == 'AT+QNWLOCK="common/5g"':
                return ['+QNWLOCK: "common/5g",0']
            return []
        modem = o.Modem()
        with patch.object(o.cellular, "at", side_effect=at), patch.object(o.cellular, "locked", return_value=nullcontext()), \
                patch.object(o.cellular, "require_quectel"):
            modem.apply(None)
            self.assertEqual(sent, ['AT+QNWLOCK="common/4g"', 'AT+QNWLOCK="common/5g"'], "nothing to clear")
            sent.clear()
            modem.apply(dict(rat="LTE", channel=1850, pci=36))
            self.assertEqual(sent[-1], 'AT+QNWLOCK="common/4g",1,1850,36')
            self.assertNotIn('AT+QNWLOCK="common/5g",0', sent)

    def test_direct_mode_calls_the_model_without_a_relay(self):
        self.engine.settings.update(cloud_enabled=True, cloud_mode="direct", provider_base_url="https://api.example.com/v1",
                                    provider_model="m", provider_api_key="k")
        self.feed(900, neighbours=[(36, -90)])
        self.engine.check_lock(*self.now())
        self.engine.cloud_step(*self.now())
        kind, method, _, fn = self.cloud.sent[-1]
        self.assertEqual((kind, method, len(self.cloud.sent)), ("direct", "CALL", 1), "no relay GET in direct mode")
        code = self.engine.code("LTE:1850:36")
        policy = dict(ttl_min=60, slots=[dict(hours="00-24", prefer=[code, "unlock"])], explore=dict(allowed=False),
                      explain="直连模型建议")
        with patch.object(o.llm, "decide_full", return_value=(policy, {"input": 900, "output": 80}, 1200, "{...}")) as decide:
            self.assertEqual(fn()[2], 1200)
        provider, state = decide.call_args[0][:2]
        self.assertEqual((provider["model"], provider["api_key"], state["trigger"]), ("m", "k", "expired"))
        self.assertNotIn("1850", json.dumps(state))
        self.cloud.result = ("direct", True, (policy, {"input": 900, "output": 80}, 1200))
        self.engine.cloud_step(*self.now())
        self.assertEqual(self.engine.active_policy(self.clock.wall)["policy_ver"], 1)
        self.assertIn("1.2 秒", self.engine.cloud_note)
        self.engine.decide(*self.now())
        self.assertEqual(self.engine.trial["target"], "LTE:1850:36")
        self.cloud.result = ("direct", False, "模型服务返回 HTTP 429（限流或额度不足）")
        self.engine.cloud_step(*self.now())
        self.assertIn("调用模型失败", self.engine.cloud_note)
        self.assertEqual(self.engine.policy_ver, 1, "a failed call keeps the current policy")

    def train_on_rsrp(self, samples=120):
        for i in range(samples):
            rsrp = -120 + (i % 25) * 2
            x, _ = o.JudgeModel.features(None, rsrp, None, self.clock.wall, 0)
            self.engine.model.update(x, 10 + 80 * o.placement.norm(rsrp, -125, -70), self.clock.wall)

    def test_model_judges_cells_without_history_and_explores_once_a_day(self):
        self.feed(900, rsrp=-112, sinr=-2, neighbours=[(36, -74), (37, -108)])
        self.engine.check_lock(*self.now())
        choice = self.engine.choose(*self.now(), 30.0)
        self.assertIsNone(choice, "an untrained model neither switches nor explores")
        self.train_on_rsrp()
        target, reason, source, explore = self.engine.choose(*self.now(), 30.0)
        self.assertEqual((target, source, explore), ("LTE:1850:36", "model", False))
        self.assertIn("更好的概率", reason)
        rows = {r["label"]: r for r in self.engine.evaluate(*self.now(), 30.0, 0.15)}
        self.assertGreater(rows["LTE 1850/36"]["p_better"], 0.8)
        self.assertLess(rows["LTE 1850/37"]["p_better"], min(0.8, rows["LTE 1850/36"]["p_better"] - 0.3))
        self.assertIsNone(rows["LTE 1850/35"]["p_better"], "the current cell is the baseline")

        uncertain = [dict(key="LTE:1850:38", label="LTE 1850/38", current=False, history_q=None, p_better=0.5,
                          mean=40.0, variance=150.0)]
        with patch.object(self.engine, "evaluate", return_value=uncertain):
            target, reason, source, explore = self.engine.choose(*self.now(), 30.0)
            self.assertEqual((target, source, explore), ("LTE:1850:38", "model", True))
            self.engine.explored = time.strftime("%Y-%m-%d", o.localtime(self.clock.wall))
            self.assertIsNone(self.engine.choose(*self.now(), 30.0), "one exploration per day")
            self.engine.settings["mode"] = "suggest"
            self.engine.explored = None
            self.assertIsNone(self.engine.choose(*self.now(), 30.0), "suggest mode never explores")

    def test_a_finished_trial_retires_the_analysis_that_asked_for_it(self):
        wall, mono = self.now()
        for end in (lambda: self.engine.finish(wall, 80.0, "质量 60→80 分"), lambda: self.engine.rollback("断网", wall, mono)):
            self.engine.analysis = dict(t=int(wall), q_now=60.0, candidates=[dict(label="LTE 1850/36", p_better=.9)],
                                        choice=dict(action="switch", target_label="LTE 1850/36", confirmations="3/3"))
            self.engine.trial = dict(target="LTE:1850:36", previous="unlock", explore=False, baseline=60.0)
            end()
            self.assertEqual((self.engine.analysis["choice"]["action"], self.engine.analysis["candidates"]), ("keep", []))
            self.assertNotIn("等待", self.engine.decision["text"])
        self.engine.analysis["choice"] = dict(action="switch", target_label="LTE 1850/36", confirmations="3/3")
        o.write_file(o.ram("opt-command"), {"command": "release", "t": int(wall)})
        self.engine.read_commands(wall, mono)
        self.assertEqual(self.engine.analysis["choice"]["action"], "keep")

    def test_lanes_show_hourly_history_and_todays_route(self):
        wall, mono = self.now()
        self.assertEqual(self.engine.path, [])
        self.engine.track(wall)
        self.assertEqual(self.engine.path, [], "nothing is recorded before the modem lock was read")
        self.engine.lock_checked = True
        self.engine.track(wall - 86400)                       # in force since yesterday
        self.engine.stats.add("LTE:1850:36", "wd18", wall, 2.0, 81.4, 0.9)
        self.engine.stats.add("LTE:1850:36", "we09", wall, 1.0, 40.0, 0.4)
        self.engine.stats.add("NR:627264:529", "wd18", wall, 0.01, 90.0, 0.9)
        self.engine.expected = "LTE:1850:36"
        self.engine.track(wall)
        self.engine.track(wall + 5)
        lanes = self.engine.lanes(wall + 5400, mono)
        self.assertEqual((lanes["day"], lanes["now"]), ("wd", 11.5))
        self.assertEqual(lanes["route"], [[0.0, "自动选网"], [10.0, "LTE 1850/36"]])
        rows = {row["label"]: row for row in lanes["cells"]}
        self.assertEqual(list(rows), ["自动选网", "LTE 1850/36"], "a cell with almost no samples is left out")
        self.assertTrue(rows["LTE 1850/36"]["current"])
        self.assertEqual(rows["LTE 1850/36"]["wd"][18], [81, 2.0])
        self.assertEqual(rows["LTE 1850/36"]["we"][9], [40, 1.0])
        self.assertIsNone(rows["LTE 1850/36"]["wd"][9])
        self.engine.settings["mode"] = "off"
        self.engine.track(wall + 7200)
        self.assertEqual(self.engine.lanes(wall + 7200, mono)["route"][-1], [12.0, None])
        self.assertEqual(o.read_file(o.ram("opt-path"), None), self.engine.path)
        self.engine.settings["mode"] = "auto"
        self.engine.track(wall + 86400)
        self.assertEqual(len(self.engine.path), 2, "changes that ended before midnight are dropped")
        for i in range(100):
            self.engine.expected = f"LTE:1850:{i}"
            self.engine.track(wall + 86400 + i)
        self.assertLessEqual(len(self.engine.path), 64)

    def test_insights_record_analysis_model_and_exchanges(self):
        self.engine.settings.update(cloud_enabled=True, cloud_mode="direct", provider_base_url="https://api.example.com/v1",
                                    provider_model="m", provider_api_key="k")
        self.engine.stats.add("LTE:1850:36", o.bucket_of(self.clock.wall), self.clock.wall, 2.0, 90.0, 0.9)
        self.feed(900, sinr=2, rsrp=-104, neighbours=[(36, -90)])
        self.engine.check_lock(*self.now())
        self.engine.decide(*self.now())
        analysis = self.engine.analysis
        self.assertEqual(analysis["choice"]["action"], "switch")
        self.assertEqual(analysis["choice"]["confirmations"], "1/3")
        labels = {c["label"]: c for c in analysis["candidates"]}
        self.assertEqual(labels["LTE 1850/36"]["history_q"], 90.0)
        self.assertIsNotNone(labels["LTE 1850/36"]["predicted_q"])
        self.assertNotIn("key", labels["LTE 1850/36"])
        self.engine.cloud_step(*self.now())
        policy = dict(ttl_min=60, slots=[dict(hours="00-24", prefer=["unlock"])], explore=dict(allowed=False), explain="x")
        self.cloud.result = ("direct", True, (policy, {"input": 900, "output": 80}, 950, '{"ttl_min":60}'))
        self.clock.advance(1)
        self.engine.cloud_step(*self.now())
        exchange = self.engine.exchanges[-1]
        self.assertEqual((exchange["kind"], exchange["mode"], exchange["trigger"], exchange["ok"]),
                         ("direct", "direct", "expired", True))
        self.assertIn("kpi_15m", exchange["request"])
        self.assertEqual((exchange["latency_ms"], exchange["raw_text"]), (950, '{"ttl_min":60}'))
        self.assertEqual(exchange["response"]["explain"], "x")
        self.assertNotIn("started", exchange)
        self.engine.publish(*self.now(), False)
        data = o.main("optInsights", {})
        self.assertEqual(data["exchanges"][0]["usage"], {"input": 900, "output": 80})
        self.assertEqual(data["model"]["kind"], o.MODEL_KIND)
        self.assertEqual(data["model"]["explore"], {"today": 0, "budget": 1})
        self.assertEqual(data["analysis"]["choice"]["target_label"], "LTE 1850/36")
        o.write_file(o.RUN / "opt-test-exchange", dict(t=int(self.clock.wall) + 5, kind="test", ok=False, error="401"))
        self.assertEqual(o.main("optInsights", {})["exchanges"][0]["kind"], "test")

    def test_flash_written_once_a_day_and_on_stop_only_when_changed(self):
        stats = self.engine.stats
        stats.add("LTE:1850:35", "wd10", self.clock.wall, 1.0, 50.0, 0.5)
        self.engine.persist(*self.now())
        self.assertFalse(o.STATS.exists())
        self.clock.advance(301)
        self.engine.persist(*self.now())
        self.assertTrue((o.RUN / "opt-stats").exists())
        self.assertFalse(o.STATS.exists())
        self.clock.advance(o.PERSIST_SECONDS)
        self.engine.persist(*self.now())
        first = json.loads(o.STATS.read_text())["saved"]
        self.clock.advance(o.PERSIST_SECONDS)
        self.engine.persist(*self.now())
        self.engine.shutdown()
        self.assertEqual(json.loads(o.STATS.read_text())["saved"], first, "unchanged data is not rewritten")
        stats.add("LTE:1850:35", "wd10", self.clock.wall, 1.0, 60.0, 0.6)
        self.engine.shutdown()
        self.assertGreater(json.loads(o.STATS.read_text())["saved"], first)

    def test_leaving_auto_mode_releases_only_optimizer_locks(self):
        self.feed(10, neighbours=[(36, -92)])
        self.engine.check_lock(*self.now())
        self.engine.start_trial("LTE:1850:36", "测试", "local", False, 50.0, *self.now())
        o.main("saveOptimizer", dict(SETTINGS, mode="suggest"))
        self.engine.reload_settings()
        self.assertEqual(self.engine.settings["mode"], "suggest")
        self.assertIsNone(self.engine.trial)
        self.assertEqual(self.modem.state, dict(lte=[], nr=None))
        self.modem.state = dict(lte=[(1850, 99)], nr=None)
        self.engine.check_lock(*self.now())
        self.clock.advance(1)
        os.utime(o.CONF, None)
        o.main("saveOptimizer", dict(SETTINGS, mode="off"))
        self.engine.reload_settings()
        self.assertEqual(self.modem.state["lte"], [(1850, 99)], "a manual lock is the user's to keep")

    def test_off_mode_is_inert(self):
        self.engine.settings["mode"] = "off"
        o.RUN.mkdir(parents=True, exist_ok=True)
        (o.RUN / "status").write_text(json.dumps(lte_status(self.clock, ok=False)))
        for _ in range(130):
            self.clock.advance(1)
            self.engine.step()
        self.assertEqual((self.modem.queries, self.modem.applied), (0, []))
        self.assertEqual(json.loads((o.RUN / "opt-status").read_text())["state"], "已关闭")
        self.assertFalse((o.RUN / "opt-fast").exists())

    def test_rpc_commands_and_placement_session(self):
        with self.assertRaisesRegex(ValueError, "开启"):
            o.main("optCommand", {"command": "release"})
        saved = o.main("saveOptimizer", SETTINGS)["settings"]
        self.assertNotIn("cloud_token", saved)
        self.assertEqual(json.loads(o.CONF.read_text())["cloud_token"], "secret")
        self.assertEqual(o.main("optStatus", {})["status"]["state"], "等待优化服务启动")
        self.assertEqual(o.main("optCommand", {"command": "release"}), {"queued": "release"})
        self.modem.state = dict(lte=[(1850, 36)], nr=None)
        self.engine.read_commands(*self.now())
        self.assertEqual(self.modem.applied, [None])
        self.assertGreater(self.engine.pause_until, self.clock.wall)
        with self.assertRaisesRegex(ValueError, "测速地址"):
            o.main("optCommand", {"command": "speedtest"})

        now = 5000.0
        with self.assertRaisesRegex(ValueError, "开始"):
            o.placement_action({"action": "spot"}, now)
        self.assertTrue(o.placement_action({"action": "start"}, now)["active"])
        for i in range(12):
            o.append_line(o.RUN / "opt-trace", dict(t=now + i, score=50.0, rsrp=-95, sinr=10, metric=-96))
        first = o.placement_action({"action": "spot", "label": "桌面"}, now + 11)["comparison"]
        self.assertEqual((first["verdict"], first["label"]), ("first", "桌面"))
        for i in range(12):
            o.append_line(o.RUN / "opt-trace", dict(t=now + 20 + i, score=70.0, rsrp=-88, sinr=18, metric=-89))
        second = o.placement_action({"action": "spot", "label": ""}, now + 31)
        self.assertEqual(second["comparison"]["verdict"], "better")
        self.assertEqual([s["label"] for s in second["spots"]], ["桌面", "位置 2"])
        o.placement_action({"action": "rotate_start"}, now + 40)
        for i in range(97):
            o.append_line(o.RUN / "opt-trace", dict(t=now + 40 + i / 4, metric=-95 + 3 * math.cos(math.radians(15 * i / 4)),
                                                         score=50))
        rotation = o.placement_action({"action": "rotate_stop", "turns": 1, "headings": []}, now + 64)["rotation"]
        self.assertTrue(rotation["ok"])
        o.placement_action({"action": "rotate_start"}, now + 65)
        with self.assertRaisesRegex(ValueError, "方向"):
            o.placement_action({"action": "rotate_stop", "turns": 1, "headings": [[0, "x"]]}, now + 70)
        self.assertFalse(o.placement_action({"action": "stop"}, now + 80)["active"])


if __name__ == "__main__":
    unittest.main()
