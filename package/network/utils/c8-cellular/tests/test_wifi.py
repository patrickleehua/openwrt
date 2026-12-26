"""Wi-Fi channel scoring, CSA payloads and the optimizer's scan/switch loop, without radios."""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import optimizer as o
import wifi as w

os.environ["TZ"] = "UTC"
time.tzset()
ALL_5G = {36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165}
RADIO_2G = dict(radio="radio0", band="2g", ifname="phy0-ap0", configured="auto", htmode="HE20", width=20)
RADIO_5G = dict(radio="radio1", band="5g", ifname="phy1-ap0", configured="36", htmode="HE80", width=80)


def ap(channel, signal, width=20, center=None):
    return dict(channel=channel, signal=signal, width=width, center=center or channel, ssid="n")


class ScoringTests(unittest.TestCase):
    def test_2g_prefers_the_quiet_non_overlapping_channel(self):
        neighbours = [ap(1, -45), ap(6, -50), ap(3, -55), ap(11, -88)]
        rows, now = w.evaluate(RADIO_2G, 1, neighbours, {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}, {}, False)
        self.assertEqual([r["channel"] for r in rows], [11, 6, 1])
        self.assertEqual((now["channel"], rows[0]["aps"]), (1, 1))
        self.assertEqual(w.better(rows, now)["channel"], 11)
        self.assertEqual(rows[2]["aps"], 2, "channel 3 bleeds into channel 1")

    def test_5g_blocks_respect_width_dfs_and_regulatory_list(self):
        neighbours = [ap(36, -50, 80, 42), ap(149, -60)]
        rows, now = w.evaluate(RADIO_5G, 36, neighbours, ALL_5G, {}, False)
        self.assertEqual([r["channel"] for r in rows], [149, 36])
        self.assertFalse(any(r["dfs"] for r in rows))
        self.assertEqual(rows[0]["center"], 155)
        with_dfs, _ = w.evaluate(RADIO_5G, 36, neighbours, ALL_5G, {}, True)
        self.assertEqual(with_dfs[0]["channel"], 52, "an empty DFS block wins when DFS is allowed")
        limited, _ = w.evaluate(RADIO_5G, 36, neighbours, ALL_5G - {161}, {}, False)
        self.assertEqual([r["channel"] for r in limited], [36], "a block needs every channel allowed")

    def test_busy_time_and_switch_threshold(self):
        quiet = [ap(6, -60)]
        rows, now = w.evaluate(RADIO_2G, 1, quiet, {1, 6, 11}, {w.frequency(1): 70.0}, False)
        self.assertEqual(now["busy"], 70.0)
        self.assertEqual(w.better(rows, now)["channel"], 11)
        rows, now = w.evaluate(RADIO_2G, 1, [ap(1, -80), ap(11, -82)], {1, 6, 11}, {}, False)
        self.assertIsNone(w.better(rows, now), "tiny gains are not worth a switch")

    def test_unscanned_dfs_is_not_mistaken_for_clean(self):
        # The field report: 50 APs crowd 36-48, DFS blocks show 0 because the AP scan never looked there.
        crowded = [ap(36, -45, 80, 42)] * 10 + [ap(149, -50, 80, 155)] * 3
        rows, now = w.evaluate(RADIO_5G, 36, crowded, ALL_5G, {}, True)
        self.assertEqual(rows[0]["channel"], 52)
        self.assertFalse(rows[0]["verified"])
        self.assertEqual(w.better(rows, now)["channel"], 149, "a seamless non-DFS move wins over unverified DFS")
        busy_149 = crowded + [ap(149, -40, 80, 155)] * 20
        rows, now = w.evaluate(RADIO_5G, 36, busy_149, ALL_5G, {}, True)
        self.assertIsNone(w.better(rows, now), "unverified DFS blocks are never picked")
        seen = busy_149 + [ap(100, -85)]
        rows, now = w.evaluate(RADIO_5G, 36, seen, ALL_5G, {}, True)
        target = w.better(rows, now)
        self.assertTrue(target["dfs"] and target["verified"])
        with patch.object(w, "ubus") as bus:
            payload = w.switch(RADIO_5G, target, force=True)
        self.assertTrue(payload["force"])
        self.assertEqual(bus.call_args[0][2]["force"], True)

    def test_command_errors_carry_the_reason(self):
        failed = __import__("subprocess").CompletedProcess([], 8, "", "Command failed: Not supported")
        with patch.object(w.subprocess, "run", return_value=failed):
            with self.assertRaisesRegex(ValueError, "Not supported"):
                w.ubus("hostapd.phy1-ap0", "switch_chan", {"freq": 5500})

    def test_regulatory_domain_parsing(self):
        unset = "global\ncountry 00: DFS-UNSET\n\t(2402 - 2472 @ 40), (6, 20), (N/A)\n"
        managed = unset + "\nphy#1 (self-managed)\ncountry CN: DFS-FCC\n\t(5150 - 5250 @ 80), (N/A, 23), (N/A)\n"
        with patch.object(w, "call", return_value=unset):
            regs = w.regdomain()
        self.assertEqual(w.reg_for(regs, "phy1-ap0"), ("00", "UNSET"))
        with patch.object(w, "call", return_value=managed):
            regs = w.regdomain()
        self.assertEqual((w.reg_for(regs, "phy1-ap0"), w.reg_for(regs, "phy0-ap0")), (("CN", "FCC"), ("00", "UNSET")))
        with patch.object(w, "call", side_effect=ValueError("iw 失败")):
            self.assertEqual(w.reg_for(w.regdomain(), "phy0-ap0"), (None, None))

    def test_client_count_falls_back_to_the_driver(self):
        def bus(path, method, payload=None, timeout=15):
            if path.startswith("hostapd."):
                raise ValueError("ubus call 失败（4：Not found）")
            return {"results": [{"mac": "a"}, {"mac": "b"}]}
        with patch.object(w, "ubus", side_effect=bus):
            self.assertEqual(w.clients("phy1-ap0"), 2)

    def test_scan_and_survey_parsing(self):
        result = {"results": [
            {"ssid": "A", "channel": 36, "signal": -61, "vht_operation": {"channel_width": 80, "center_freq_1": 42}},
            {"ssid": "B", "channel": 6, "signal": -70, "ht_operation": {"channel_width": 2040, "secondary_channel_offset": "above"}},
            {"ssid": "C", "channel": "x", "signal": -50}]}
        with patch.object(w, "ubus", return_value=result):
            self.assertEqual(w.scan("phy0-ap0"), [
                dict(channel=36, signal=-61, width=80, center=42, ssid="A"),
                dict(channel=6, signal=-70, width=40, center=8, ssid="B")])
        dump = ("Survey data from phy0-ap0\n\tfrequency:\t\t\t2412 MHz [in use]\n\tchannel active time:\t\t1000 ms\n"
                "\tchannel busy time:\t\t250 ms\nSurvey data from phy0-ap0\n\tfrequency:\t\t\t2437 MHz\n")
        with patch.object(w, "call", return_value=dump):
            self.assertEqual(w.survey("phy0-ap0"), {2412: 25.0})

    def test_csa_payloads(self):
        with patch.object(w, "ubus") as bus:
            payload = w.switch(RADIO_5G, dict(channel=149, center=155))
        bus.assert_called_once_with("hostapd.phy1-ap0", "switch_chan", payload)
        self.assertEqual(payload, dict(freq=5745, bcn_count=10, bandwidth=80, ht=True, vht=True, he=True,
                                       center_freq1=5775, sec_channel_offset=1))
        with patch.object(w, "ubus"):
            self.assertEqual(w.switch(RADIO_2G, dict(channel=11, center=11)),
                             dict(freq=2462, bcn_count=10, bandwidth=20, ht=True, vht=False, he=True))


class LoopTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for name, value in (("RUN", root / "run"), ("CONF", root / "etc" / "optimizer.json")):
            p = patch.object(o, name, value)
            p.start()
            self.addCleanup(p.stop)
        o.RUN.mkdir(parents=True)
        self.wall, self.mono = 1_800_000_000.0, 1000.0
        self.engine = o.Engine(dict(o.DEFAULTS, mode="auto", wifi_enabled=True, salt="00" * 16), o.Stats(), None, None,
                               clock=lambda: self.wall, mono=lambda: self.mono)
        self.engine.wifi_inline = True
        fakes = dict(radios=[RADIO_2G], current_channel=1, scan=[ap(1, -45), ap(6, -50)], allowed_channels={1, 6, 11},
                     survey={}, clients=3)
        for name, value in fakes.items():
            p = patch.object(o.wifi, name, return_value=value)
            p.start()
            self.addCleanup(p.stop)
        self.switch = patch.object(o.wifi, "switch", return_value={}).start()
        self.addCleanup(patch.stopall)

    def run_scan(self, seconds):
        self.wall += seconds
        self.mono += seconds
        self.engine.wifi_step(self.wall, self.mono)

    def test_auto_mode_switches_with_csa_and_respects_dwell(self):
        self.run_scan(10)
        self.switch.assert_not_called()
        self.run_scan(120)
        self.switch.assert_called_once()
        self.assertEqual(self.switch.call_args[0][1]["channel"], 11)
        entry = self.engine.insights(self.wall, self.mono)["wifi"]["radios"][0]
        self.assertEqual((entry["channel"], entry["clients"], entry["last_change"]["channel"]), (1, 3, 11))
        self.assertTrue(any("终端不断线" in e["msg"] for e in self.engine.log))
        self.run_scan(o.WIFI_SCAN_SECONDS)
        self.assertEqual(self.switch.call_count, 1)
        self.assertIn("不足 6 小时", self.engine.wifi["radio0"]["decision"]["text"])

    def test_dfs_move_waits_for_an_empty_radio(self):
        crowded = [ap(36, -45, 80, 42)] * 10 + [ap(149, -40, 80, 155)] * 20 + [ap(100, -85)]
        with patch.object(o.wifi, "radios", return_value=[RADIO_5G]), patch.object(o.wifi, "current_channel", return_value=36),                 patch.object(o.wifi, "scan", return_value=crowded), patch.object(o.wifi, "allowed_channels", return_value=ALL_5G):
            self.engine.settings["wifi_allow_dfs"] = True
            self.run_scan(10)
            self.run_scan(120)
            self.switch.assert_not_called()
            self.assertIn("等无终端时再切", self.engine.wifi["radio1"]["decision"]["text"])
            with patch.object(o.wifi, "clients", return_value=0):
                self.run_scan(o.WIFI_SCAN_SECONDS)
            self.assertTrue(self.switch.call_args.kwargs["force"])
            self.assertEqual(self.engine.wifi["radio1"]["last_change"]["method"], "cac")
            self.assertTrue(any("雷达检测" in e["msg"] for e in self.engine.log))

    def test_a_switch_that_did_not_stick_is_not_repeated(self):
        # Field report: 36 -> 100 by radar check at 00:02, the radio was back on 36 later.
        crowded = [ap(36, -45, 80, 42)] * 10 + [ap(149, -40, 80, 155)] * 20 + [ap(100, -85)]
        with patch.object(o.wifi, "radios", return_value=[RADIO_5G]), patch.object(o.wifi, "current_channel", return_value=36), \
                patch.object(o.wifi, "scan", return_value=crowded), patch.object(o.wifi, "allowed_channels", return_value=ALL_5G), \
                patch.object(o.wifi, "clients", return_value=0):
            self.engine.settings["wifi_allow_dfs"] = True
            self.run_scan(10)
            self.run_scan(120)
            self.assertEqual(self.switch.call_count, 1)
            self.wall += o.WIFI_DWELL
            self.mono += o.WIFI_DWELL
            self.run_scan(o.WIFI_SCAN_SECONDS)
            entry = self.engine.wifi["radio1"]
            self.assertEqual(entry["last_change"]["result"], "reverted")
            self.assertEqual(self.switch.call_count, 1, "no second radar check")
            self.assertTrue(any("7 天内不再自动使用 DFS" in e["msg"] for e in self.engine.log))
            self.assertFalse(any(r["dfs"] for r in entry["candidates"]))
            self.assertIn("dfs_off_until", entry)

    def test_a_switch_that_stuck_is_marked(self):
        self.run_scan(10)
        self.run_scan(120)
        with patch.object(o.wifi, "current_channel", return_value=11):
            self.run_scan(o.WIFI_SCAN_SECONDS)
        self.assertEqual(self.engine.wifi["radio0"]["last_change"]["result"], "ok")

    def test_explicit_region_takes_priority_over_sim(self):
        # Field: the radio's country allowed 100-144 but not 149-165, and the move to 132 failed.
        jp = dict(RADIO_5G, country="JP")
        crowded = [ap(36, -45, 80, 42)] * 10 + [ap(100, -85), ap(52, -88)]
        legal = ALL_5G - {149, 153, 157, 161, 165}
        with patch.object(o.wifi, "radios", return_value=[jp]), patch.object(o.wifi, "current_channel", return_value=36), \
                patch.object(o.wifi, "scan", return_value=crowded), patch.object(o.wifi, "allowed_channels", return_value=legal), \
                patch.object(o.wifi, "clients", return_value=0):
            self.engine.settings["wifi_allow_dfs"] = True
            self.engine.status = {"operator": "46001"}
            self.run_scan(10)
            self.run_scan(120)
            entry = self.engine.wifi["radio1"]
            self.assertIn(100, {r["channel"] for r in entry["candidates"]})
            self.assertNotIn("region_note", entry)
            self.engine.status = {"operator": "26201"}
            self.engine.wifi.clear()
            self.run_scan(o.WIFI_SCAN_SECONDS)
            self.assertIn(100, {r["channel"] for r in self.engine.wifi["radio1"]["candidates"]}, "outside China all are kept")
            self.assertNotIn("region_note", self.engine.wifi["radio1"])

    def test_scans_run_off_the_main_loop(self):
        # Field: "立即扫描" looked dead; a slow radio scan blocked the whole loop and nothing was published.
        self.engine.wifi_inline = False
        gate = __import__("threading").Event()

        def slow_scan(ifname):
            gate.wait(5)
            return [ap(1, -45), ap(6, -50)]
        with patch.object(o.wifi, "scan", side_effect=slow_scan):
            self.run_scan(10)
            self.run_scan(120)
            self.assertIsNotNone(self.engine.wifi_job, "the scan is running in the background")
            self.assertEqual(self.engine.insights(self.wall, self.mono)["wifi"]["scanning"], int(self.wall))
            self.run_scan(5)
            self.assertEqual(self.engine.wifi, {}, "the loop goes on while the worker scans")
            gate.set()
            self.engine.wifi_job["thread"].join(5)
            self.run_scan(1)
        self.assertIsNone(self.engine.wifi_job)
        self.assertIsNone(self.engine.insights(self.wall, self.mono)["wifi"]["scanning"])
        self.assertEqual(self.engine.wifi["radio0"]["neighbors"], 2)
        self.switch.assert_called_once()

    def test_a_failing_radio_does_not_hide_the_others(self):
        def scan(ifname):
            if ifname == "phy1-ap0":
                raise ValueError("ubus call iwinfo scan 失败（7：超时）")
            return [ap(1, -45)]
        with patch.object(o.wifi, "radios", return_value=[RADIO_2G, RADIO_5G]), patch.object(o.wifi, "scan", side_effect=scan):
            self.run_scan(10)
            self.run_scan(120)
        self.assertIn("超时", self.engine.wifi["radio1"]["error"])
        self.assertEqual(self.engine.wifi["radio0"]["neighbors"], 1)

    def test_unset_country_blocks_dfs_and_offers_the_fix(self):
        # Field: country not set -> world domain 00, no DFS region; every DFS move bounced back to 36.
        crowded = [ap(36, -45, 80, 42)] * 10 + [ap(52, -88)]
        with patch.object(o.wifi, "radios", return_value=[RADIO_5G]), patch.object(o.wifi, "current_channel", return_value=36), \
                patch.object(o.wifi, "scan", return_value=crowded), patch.object(o.wifi, "clients", return_value=0), \
                patch.object(o.wifi, "allowed_channels", return_value={36, 40, 44, 48, 52, 56, 60, 64}), \
                patch.object(o.wifi, "regdomain", return_value={"global": ("00", "UNSET")}):
            self.engine.settings["wifi_allow_dfs"] = True
            self.engine.status = {"operator": "46001"}
            self.run_scan(10)
            self.run_scan(120)
        entry = self.engine.wifi["radio1"]
        self.switch.assert_not_called()
        self.assertFalse(any(r["dfs"] for r in entry["candidates"]))
        self.assertIn("未设置", entry["region_note"])
        self.assertEqual((entry["reg_country"], entry["dfs_region"]), ("00", "UNSET"))
        self.assertIn("DFS", entry["dfs_note"])

    def test_country_fix_resets_failed_moves(self):
        self.engine.wifi_dfs_off["radio1"] = self.wall + 999
        self.engine.wifi_avoid[("radio1", 52)] = self.wall + 999
        with patch.object(o.subprocess, "run") as run, patch.object(o.subprocess, "Popen") as popen:
            run.return_value = __import__("subprocess").CompletedProcess([], 0,
                "wireless.radio0=wifi-device\nwireless.radio0.band='2g'\nwireless.radio1=wifi-device\nwireless.default_radio0=wifi-iface\n", "")
            self.assertEqual(o.main("optCommand", {"command": "wifi_country"}), {"country": "CN", "radios": ["radio0", "radio1"]})
        commands = [c.args[0] for c in run.call_args_list]
        self.assertIn(["uci", "set", "wireless.radio1.country=CN"], commands)
        self.assertEqual(commands[-1], ["uci", "commit", "wireless"])
        self.assertEqual(popen.call_args[0][0], ["/sbin/wifi", "reload"])
        self.engine.read_commands(self.wall, self.mono)
        self.assertEqual((self.engine.wifi_dfs_off, self.engine.wifi_avoid), ({}, {}))
        self.assertEqual(self.engine.next_wifi, self.mono + 45)

    def test_diagnostics_never_fail_and_mask_macs(self):
        log = "Nov 30 13:08 hostapd: phy1-ap0: DFS-CAC-START freq=5660\nNov 30 13:08 hostapd: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff\n" \
              "Nov 30 13:09 hostapd: phy1-ap0: AP-DISABLED aa:bb:cc:dd:ee:ff\n"
        with patch.object(o.subprocess, "run", return_value=__import__("subprocess").CompletedProcess([], 0, log, "")), \
                patch.object(o.Modem, "locked", side_effect=BlockingIOError), \
                patch.object(o.wifi, "call", return_value="global\ncountry 00: DFS-UNSET\n"):
            text = o.main("optCommand", {"command": "diagnose"})["text"]
        for title in ("## 固件", "## iw reg get", "## 无线配置", "## 相关日志", "## 模组 QoS", "## 优化器无线状态"):
            self.assertIn(title, text)
        self.assertIn("DFS-CAC-START", text)
        self.assertNotIn("aa:bb:cc", text)
        self.assertNotIn("AP-STA-CONNECTED", text)

    def test_suggest_mode_and_disabled(self):
        self.engine.settings["mode"] = "suggest"
        self.run_scan(10)
        self.run_scan(120)
        self.switch.assert_not_called()
        self.assertTrue(any("建议把" in e["msg"] for e in self.engine.log))
        self.engine.settings["wifi_enabled"] = False
        self.engine.wifi.clear()
        self.run_scan(o.WIFI_SCAN_SECONDS)
        self.assertEqual(self.engine.wifi, {})

    def test_rpc_toggle_and_scan_command(self):
        with self.assertRaisesRegex(ValueError, "启用"):
            o.main("optCommand", {"command": "wifi_scan"})
        self.assertTrue(o.main("saveWifi", {"enabled": True, "allow_dfs": False})["settings"]["wifi_enabled"])
        self.assertEqual(o.main("optCommand", {"command": "wifi_scan"}), {"queued": "wifi_scan"})
        self.engine.next_wifi = self.mono + 999
        self.engine.read_commands(self.wall, self.mono)
        self.assertEqual(self.engine.next_wifi, self.mono)
        with self.assertRaises(ValueError):
            o.main("saveWifi", {"enabled": "yes", "allow_dfs": False})
        self.assertEqual(json.loads(o.CONF.read_text())["wifi_allow_dfs"], False)


if __name__ == "__main__":
    unittest.main()
