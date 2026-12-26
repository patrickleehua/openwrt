"""Offline modem transcripts and simulated netifd/UCI state transitions."""
import json
import shutil
import sys
import tempfile
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import cellular as c


class ServingSampleTests(unittest.TestCase):
    sa = '"servingcell","NOCONN","NR5G-SA","FDD",460,01,815467480,660,810801,428910,1,3,-85,-11,-1,0,-'

    def test_idle_sa_uses_nr_registration_and_live_values(self):
        sample = c.serving_sample([self.sa], {"NR": 1, "LTE": 0})
        self.assertEqual(sample["state"], "registered")
        self.assertEqual(sample["signal"]["operator"], "46001")
        self.assertEqual(sample["signal"]["sinr"], -1)
        self.assertEqual(sample["signal"]["pci"], 660)

    def test_no_old_cell_while_searching_or_unregistered(self):
        for state in ("SEARCH", "LIMSRV"):
            self.assertNotIn("signal", c.serving_sample([self.sa.replace("NOCONN", state)], {"NR": 1}))
        for registration in ({"NR": 2, "LTE": 1}, {"NR": 3}, {}, {"NR": 0}):
            self.assertNotIn("signal", c.serving_sample([self.sa], registration))
        self.assertNotIn("signal", c.serving_sample([self.sa.replace("-85", "-32768")], {"NR": 1}))

    def test_nsa_uses_registered_lte_anchor(self):
        serving = ['"servingcell","CONNECT"', '"LTE","FDD",460,01,ABC,35,1850,3,5,5,12,-97,-11,-65,16',
                   '"NR5G-NSA",460,01,64,-95,15,-12,640000,78']
        self.assertEqual(c.serving_sample(serving, {"LTE": 5})["signal"]["technology"], "NR5G-NSA")
        self.assertNotIn("signal", c.serving_sample(serving, {"LTE": 2}))


class LinkHealthTests(unittest.TestCase):
    def setUp(self):
        self.health = c.LinkHealth()
        self.status = dict(up=True, pending=False, ipv4=["10.0.0.2"], sim="READY", active="external",
                           uptime=300, l3_device="wwan0", traffic={"rx": 1000})
        self.probe = self.enterContext(patch.object(c, "cellular_reachable", return_value=True))
        self.enterContext(patch.object(c, "log_event"))
        self.assertFalse(self.health.check(self.status, False, 0))
        self.probe.return_value = False

    def automatic_redial(self):
        for now in (45, 50, 90):
            self.assertFalse(self.health.check(self.status, False, now))
        self.assertTrue(self.health.check(self.status, False, 135))
        self.enterContext(patch.object(c, "locked", return_value=nullcontext()))
        self.enterContext(patch.object(c, "load_trial", return_value={}))
        self.enterContext(patch.object(c, "read_json", return_value={}))
        self.enterContext(patch.object(c, "settings", return_value={"enabled": True}))
        self.enterContext(patch.object(c, "active_slot", return_value="external"))
        queue = self.enterContext(patch.object(c, "queue_redial"))
        info = {"up": True, "uptime": 301, "l3_device": "wwan0", "ipv4-address": [{"address": "10.0.0.9"}]}
        self.enterContext(patch.object(c, "network", return_value=info))
        self.health.recover(self.status, 135)
        queue.assert_not_called()
        info["ipv4-address"][0]["address"] = "10.0.0.2"
        self.health.recover(self.status, 135)
        queue.assert_called_once()
        return queue, info

    def test_only_sustained_failure_queues_redial_and_cools_down(self):
        self.automatic_redial()
        self.probe.return_value = True
        self.health.check(self.status, False, 180)
        self.probe.return_value = False
        for now in (225, 270, 315, 360):
            self.assertFalse(self.health.check(self.status, False, now))

    def test_new_lease_without_internet_retries_and_backs_off(self):
        queue, info = self.automatic_redial()
        self.assertFalse(self.health.check(dict(self.status, up=False, l3_device=""), True, 145))
        self.status["ipv4"] = ["10.0.0.9"]
        info["ipv4-address"][0]["address"] = "10.0.0.9"
        self.assertFalse(self.health.check(dict(self.status, uptime=20), False, 180))
        for now in (255, 300, 345, 390):
            self.assertFalse(self.health.check(self.status, False, now))
        self.assertTrue(self.health.check(self.status, False, 435))
        self.health.recover(self.status, 435)
        self.assertEqual(queue.call_count, 2)
        self.assertEqual(self.health.cooldown, 2235)

    def test_recovery_does_not_follow_changed_path(self):
        self.automatic_redial()
        for now in (450, 495, 540, 585):
            self.assertFalse(self.health.check(dict(self.status, active="internal1"), False, now))
        self.assertFalse(self.health.armed)

    def test_dead_lease_still_eligible_after_original_thirty_minute_cooldown(self):
        self.automatic_redial()
        self.status["ipv4"] = ["10.0.0.9"]
        checks = [self.health.check(self.status, False, now) for now in range(255, 2200, 45)]
        self.assertTrue(any(checks[-4:]))

    def test_receiving_traffic_prevents_retry_even_after_cooldown(self):
        self.automatic_redial()
        self.status["ipv4"] = ["10.0.0.9"]
        for now in range(255, 2200, 45):
            self.status["traffic"]["rx"] += 200000
            self.assertFalse(self.health.check(self.status, False, now))
        self.assertEqual(self.health.failures, 0)

    def test_no_redial_for_active_traffic_busy_sessions_or_initially_blocked_probes(self):
        for now in (45, 90, 135):
            self.status["traffic"]["rx"] += 200000
            self.assertFalse(self.health.check(self.status, False, now))
        self.assertFalse(self.health.check(self.status, True, 180))
        for now in (225, 270, 315, 360):
            self.assertFalse(self.health.check(self.status, False, now))
        self.assertEqual(self.health.failures, 0)

    def test_success_or_late_sample_interrupts_failure_streak(self):
        self.probe.side_effect = [False, False, True, False, False, False]
        for now in (45, 90, 135, 180, 225, 500):
            self.assertFalse(self.health.check(self.status, False, now))
        self.assertEqual(self.health.failures, 1)

    def test_watchdog_accelerates_probe_without_bypassing_streak(self):
        with patch.object(c, "tx_counters", side_effect=[(9,540,100), (10,600,101),
                                                       (11,660,102), (0,0,0), None]):
            for now in (5, 10, 15, 20, 55):
                self.assertFalse(self.health.check(self.status, False, now))
            self.assertEqual(self.health.failures, 2)
            self.assertEqual(self.health.fast_until, 195)


class ATDiagnosticsTest(unittest.TestCase):
    def test_identity_write_compares_observed_value_and_checks_readback(self):
        initial, updated = "490154203237518", "356938035643809"
        a = {"field":"imei", "previous":initial, "value":updated}
        with patch.object(c,"load_trial",return_value={}), patch.object(c,"redial_status",return_value={"state":"idle"}), \
             patch.object(c,"active_slot",return_value="external"), patch.object(c,"at") as write, patch.object(c,"query") as read:
            read.side_effect = [["RM520N-CN"], [initial], [updated]]
            self.assertEqual(c.set_modem_field(a), {"verified":True})
            self.assertEqual([args.args[0] for args in write.call_args_list], ['AT*PROD=1','AT+EGMR=1,7,"'+updated+'"','AT*PROD=0'])
            write.reset_mock()
            read.side_effect = [["RM520N-CN"], [updated]]
            with self.assertRaisesRegex(ValueError,"已变化"):
                c.set_modem_field(a)
            write.assert_not_called()
            read.side_effect = [["RM520N-CN"], [initial], [initial]]
            with self.assertRaisesRegex(ValueError,"回读未确认"):
                c.set_modem_field(a)

    def test_allowlist_and_busy_state(self):
        with patch.object(c, "redial_status", return_value={"state": "idle"}), \
             patch.object(c, "load_trial", return_value={}), \
             patch.object(c, "require_quectel"), patch.object(c, "at", return_value=["+QENG: test"]) as at:
            for value in ('AT+CFUN=0', 'AT;+CSQ', 'AT\rAT+CSQ', 'AT+CGSN=2', None):
                with self.assertRaises(ValueError):
                    c.at_diagnostics(value)
            at.assert_not_called()
            self.assertEqual(c.at_diagnostics('at+qeng="servingcell"'), {"output": "+QENG: test"})
            at.assert_called_once_with('AT+QENG="servingcell"', 3)
            c.at_diagnostics('AT+CGSN')
            at.assert_called_with('AT+CGSN', 3)
            c.at_diagnostics('AT+QSIMSTAT?')
            at.assert_called_with('AT+QSIMSTAT?',3)
            at.reset_mock()
            self.assertIn("confirm",c.at_diagnostics('AT+QSCAN=3,0'))
            self.assertIn("confirm",c.at_diagnostics('AT+QNWPREFCFG="mode_pref",LTE'))
            at.assert_not_called()
        with patch.object(c, "redial_status", return_value={"state": "running"}):
            with self.assertRaisesRegex(ValueError, "拨号"):
                c.at_diagnostics("AT")


class Transcript:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.rows = iter(())
        self.written = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def reset_input_buffer(self):
        pass

    def write(self, data):
        command, results = next(self.responses)
        if data != (command + "\r").encode():
            raise AssertionError("Unexpected modem command")
        self.written.append(command)
        self.rows = iter((s+"\r\n").encode() for s in [command, *results])

    def readline(self, size):
        return next(self.rows)


class CellularTests(unittest.TestCase):
    def replace(self, obj, name, *args, **kwargs):
        p = patch.object(obj, name, *args, **kwargs)
        self.addCleanup(p.stop)
        return p.start()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.replace(c, "RUN", root/"run")
        self.replace(c, "JOURNAL", root/"flash"/"pending.json")
        self.replace(c, "GPIO", root/"select")
        c.GPIO.write_text("1")
        self.events = self.replace(c, "log_event")
        self.props = {s:{"pdp":"ipv4v6", "apn":"saved"} for s in c.SLOTS}
        self.values = {"main.slot":"internal1", "internal1.apn":"new", "internal1.pdp":"ip"}
        self.status = {"active":"internal1", "sim":"READY", "pending":False, "up":True,
                       "ipv4":["192.0.2.83"], "ipv6":[]}

    def serial(self, responses):
        tty = Transcript(responses)
        self.replace(c, "port", return_value="/dev/ttyUSB4")
        self.replace(c.serial, "Serial", return_value=tty)
        return tty

    def test_adapter_settings_validate_detected_ports_and_refresh(self):
        self.replace(c, "modem_ports", return_value={"/dev/ttyUSB2":"02", "/dev/ttyUSB1":"01"})
        self.replace(c, "cfg", side_effect=lambda key, default="": self.values.get(key, default))
        commit = self.replace(c, "commit_settings", side_effect=lambda changes: self.values.update(
            {key:str(value) for key, value in changes.items()}))
        self.assertEqual(c.adapter_settings()["ports"], ["/dev/ttyUSB2"])
        for port, seconds in (("/dev/ttyUSB1", 10), ("", 4), ("", 61)):
            with self.assertRaises(ValueError):
                c.save_adapter(dict(at_port=port, refresh_seconds=seconds))
        commit.assert_not_called()
        self.assertEqual(c.save_adapter(dict(at_port="/dev/ttyUSB2", refresh_seconds=5))["at_port"], "/dev/ttyUSB2")
        self.assertEqual(c.save_adapter(dict(at_port="", refresh_seconds=60))["at_port"], "")

    def test_platform_info_when_offline_or_busy(self):
        command = self.replace(c, "query")
        self.assertEqual(c.platform_info()["ims"], "")
        c.write_json("status", dict(enabled=True, model="RM520N-CN", revision="sample"))
        self.replace(c, "locked", side_effect=BlockingIOError)
        info = c.platform_info()
        self.assertEqual((info["firmware"], info["usb_mode"]), ("sample", ""))
        command.assert_not_called()

    def test_home_apn(self):
        cases = {"460001234567890":"cmnet", "460091234567890":"3gnet", "460111234567890":"ctnet",
                 "460151234567890":"cbnet", "310260123456789":"", "46000junk":""}
        self.serial([("AT+CIMI",[identity,"OK"]) for identity in cases])
        for identity, apn in cases.items():
            with self.subTest(identity=identity[:5]):
                self.assertEqual(c.automatic_apn(), apn)

    def test_qeng_lte_sa_nsa(self):
        self.assertEqual(c.signal_rows(['"servingcell","NOCONN","LTE","FDD",460,1,ABC,35,1850,3,5,5,12,-97,-11,-65,16']),
                         [dict(technology="LTE",pci=35,channel=1850,band=3,rsrp=-97,rsrq=-11,sinr=12,
                               cell_id="ABC",tac="12",bandwidth_code="5")])
        self.assertEqual(c.signal_rows(['"servingcell","NOCONN","NR5G-SA","TDD",460,1,ABC,225,FA,625000,78,11,-88,-10,21']),
                         [dict(technology="NR5G-SA",pci=225,channel=625000,band=78,rsrp=-88,rsrq=-10,sinr=21,
                               cell_id="ABC",tac="FA",bandwidth_code="11")])
        self.assertEqual(c.signal_rows(['"servingcell","NOCONN"','"NR5G-NSA",460,1,64,-32768,255,-12,640000,78']),
                         [dict(technology="NR5G-NSA",pci=64,rsrq=-12,channel=640000,band=78)])

    def test_sa_sinr_is_reported_in_db(self):
        # Field line from the user's RM520N-CN (2026-11-30): RSRP -44, RSRQ -10, SINR 32, SCS 30 kHz.
        row = c.signal_rows(['"servingcell","NOCONN","NR5G-SA","TDD",460,01,811597001,529,810801,627264,78,12,-44,-10,32,1,71'])[0]
        self.assertEqual((row["pci"], row["channel"], row["band"], row["rsrp"], row["rsrq"], row["sinr"], row["scs"]),
                         (529, 627264, 78, -44, -10, 32, 30))
        invalid = c.signal_rows(['"servingcell","NOCONN","NR5G-SA","TDD",460,01,1,529,1,627264,78,12,-90,-10,-32768,1,71'])[0]
        self.assertNotIn("sinr", invalid)

    def test_quectel_session_ambr(self):
        # Field output of AT+QNWCFG="nr5g_ambr" on the user's RM520N-CN (China Unicom, SA).
        lines = ['"nr5g_ambr","IMS",1,30000,1,30000', '"nr5g_ambr","3gnet",6,1000,6,100']
        self.assertEqual(c.quectel_ambr(lines), dict(dnn="3gnet", dl=1_000_000, ul=100_000))
        self.assertIsNone(c.quectel_ambr(['"nr5g_ambr","IMS",1,30000,1,30000']))
        self.assertIsNone(c.quectel_ambr(['"nr5g_ambr","cmnet",99,1,6,1', "garbage"]))
        answers = {"AT+CGEQOSRDP=1": [], "AT+CGEQOSRDP": [], "AT+C5GQOSRDP=1": [], "AT+C5GQOSRDP": [],
                   'AT+QNWCFG="nr5g_ambr"': lines}
        with patch.object(c, "query", side_effect=lambda cmd, prefix="": answers.get(cmd, [])), \
                patch.object(c, "read_json", return_value={}):
            c._qos.update(at=-1e9, key=None, value=None)
            qos = c.bearer_qos({"up": True, "l3_device": "wwan0", "uptime": 600})
        self.assertEqual((qos["value"], qos["dnn"], qos["dl_ambr_kbps"], qos["ul_ambr_kbps"]), (None, "3gnet", 1_000_000, 100_000))
        answers["AT+C5GQOS?"] = ["4,5", "1,9"]
        with patch.object(c, "query", side_effect=lambda cmd, prefix="": answers.get(cmd, [])), \
                patch.object(c, "read_json", return_value={}):
            c._qos.update(at=-1e9, key=None, value=None)
            qos = c.bearer_qos({"up": True, "l3_device": "wwan0", "uptime": 600})
        self.assertEqual((qos["kind"], qos["value"], qos["defined"], qos["dl_ambr_kbps"]), ("5QI", 9, True, 1_000_000))
        self.assertEqual(c.defined_qos([], ["1,0", "2,8"])["value"], 8, "QCI 0 means undefined")
        self.assertIsNone(c.defined_qos(["1,0"], []))

    def test_data_grade_matches_ambr_dnn(self):
        answers = {'AT+QNWCFG="nr5g_ambr"': ['"nr5g_ambr","3gnet",6,1000,6,100'],
                   "AT+CGDCONT?": ['1,"IP","IMS"', '4,"IPV4V6","3gnet"'],
                   "AT+CGEQOSRDP=1": ["1,5"], "AT+C5GQOSRDP=4": ["4,9"]}
        with patch.object(c, "query", side_effect=lambda cmd, prefix="": answers.get(cmd, [])), patch.object(c, "read_json", return_value={}):
            for expected in (9, None):
                c._qos.update(at=-1e9, key=None, value=None)
                qos = c.bearer_qos({"up": True, "uptime": 60})
                self.assertEqual((qos["cid"], qos["value"], qos["dl_ambr_kbps"]), (4, expected, 1_000_000))
                answers.pop("AT+C5GQOSRDP=4", None)
                answers["AT+CGEQOS?"] = ["1,5"]

    def test_bearer_qos_prefers_5qi_and_the_data_context(self):
        lte = ['+CGEQOSRDP: 2,5,0,0,0,0,0,0', '+CGEQOSRDP: 1,9,0,0,0,0,300000,50000']
        self.assertEqual(c.qos_rows(lte, []), dict(kind="QCI", cid=1, value=9, dl_ambr_kbps=300000, ul_ambr_kbps=50000))
        nr = ['+C5GQOSRDP: 1,9,,,,,1000000,200000']
        self.assertEqual(c.qos_rows(lte, nr)["kind"], "5QI")
        self.assertEqual(c.qos_rows(lte, nr)["dl_ambr_kbps"], 1000000)
        self.assertEqual(c.qos_rows(['+CGEQOSRDP: 3,8'], [])["dl_ambr_kbps"], None)
        self.assertIsNone(c.qos_rows([], ["garbage"]))
        # RM520N answers only the cid form; the bare form is the fallback.
        answers = {"AT+CGEQOSRDP=1": lte, "AT+C5GQOSRDP=1": [], "AT+C5GQOSRDP": []}
        with patch.object(c, "query", side_effect=lambda cmd, prefix="": answers.get(cmd, [])) as ask, \
                patch.object(c, "read_json", return_value={}):
            c._qos.update(at=-1e9, key=None, value=None)
            info = {"up": True, "l3_device": "wwan0", "uptime": 600}
            self.assertEqual(c.bearer_qos(info)["value"], 9)
            self.assertEqual(c.bearer_qos(info)["value"], 9)
        self.assertEqual([call.args[0] for call in ask.call_args_list],
                         ["AT+CGEQOSRDP=1", "AT+C5GQOSRDP=1", "AT+C5GQOSRDP"], "cached for five minutes")
        self.assertIsNone(c.bearer_qos({"up": False}))
        unsignalled = c.qos_rows(['+CGEQOSRDP: 1,9,0,0,0,0,0,0'], [])
        self.assertEqual((unsignalled["value"], unsignalled["dl_ambr_kbps"], unsignalled["ul_ambr_kbps"]), (9, None, None))

    def test_neighbour_rows_ignore_invalid_pci_and_unknown_formats(self):
        self.assertEqual(c.neighbour_rows([
            '"neighbourcell intra","LTE",1850,35,-11,-97,0',
            '"neighbourcell inter","NR5G",625000,529,-89,-11,0',
            '"neighbourcell intra","LTE",1850,65535,-11,-97,0',
            '"unrecognized","NR5G",625000,529,-89,-11,0',
        ]), [
            dict(technology="LTE",channel=1850,pci=35,rsrp=-97,rsrq=-11),
            dict(technology="NR5G",channel=625000,pci=529,rsrp=-89,rsrq=-11),
        ])

    def test_scan_rows_merge_operators_by_physical_cell(self):
        self.assertEqual(c.scan_rows([
            '+QSCAN: "NR5G",460,01,627264,529,-46,-11,71,1',
            '+QSCAN: "NR5G",460,11,627264,529,-47,-12,71,1',
            '+QSCAN: "NR5G",460,01,633984,529,-55,-11,66,1',
            '+QSCAN: "NR5G",460,01,627264,65535,-46,-11,71,1',
        ]), [
            dict(technology="NR5G",channel=627264,pci=529,operators=["46001","46011"],rsrp=-46,rsrq=-11),
            dict(technology="NR5G",channel=633984,pci=529,operators=["46001"],rsrp=-55,rsrq=-11),
        ])

    def test_pin_status_and_once_only(self):
        tty = self.serial([("AT+CPIN?",["+CME ERROR: 10"]),
                           ("AT+CGMM",["RM520N-CN","OK"]), ("AT+CPIN?",["+CPIN: SIM PIN","OK"]),
                           ('AT+CPIN="1234"',["+CME ERROR: incorrect password"]),
                           ("AT+CGMM",["RM520N-CN","OK"]), ("AT+CPIN?",["+CPIN: SIM PUK","OK"])])
        self.assertEqual(c.sim_state(), "NOT INSERTED")
        for _ in range(2):
            with self.assertRaises(ValueError):
                c.main("pin", {"pin":"1234"})
        self.assertEqual(tty.written.count('AT+CPIN="1234"'), 1)

    def test_unsupported_model_never_receives_mutation(self):
        tty = self.serial([("AT+CGMM",["UNKNOWN","OK"])])
        with self.assertRaises(ValueError):
            c.main("cellLock", {"technology":"unlock"})
        self.assertEqual(tty.written, ["AT+CGMM"])

    def test_netifd_dynamic_addresses(self):
        info = {"cellular":{"up":True,"l3_device":"wwan0","dns-server":["192.0.2.1"]},
                "cellular_4":{"up":True,"ipv4-address":[{"address":"192.0.2.3"}],"dns-server":["192.0.2.1"]},
                "cellular_6":{"up":True,"ipv6-address":[{"address":"2001:db8::2"}],"dns-server":["2001:db8::1"]}}
        self.replace(c, "run", side_effect=lambda *a, **kw: json.dumps(info.get(a[2].rsplit(".",1)[-1], {})))
        result = c.network()
        self.assertEqual(result["ipv4-address"],info["cellular_4"]["ipv4-address"])
        self.assertEqual(result["ipv6-address"],info["cellular_6"]["ipv6-address"])
        self.assertEqual(result["dns-server"],["192.0.2.1","2001:db8::1"])

    def prepare_trial(self):
        self.net = {"cellular.proto":"qmi", "cellular.apn":"previous",
                    "cellular.pdptype":"ipv4v6","cellular.device":"/dev/cdc-wdm2"}
        self.saved_net = self.net.copy()
        def fake(*args, **kwargs):
            if args[0] == "uci":
                last = args[-1]
                key = last.removeprefix("network.")
                if "show" in args or "get" in args:
                    return self.net.get(key, "")
                if "delete" in args:
                    self.net.pop(key, None)
                if "set" in args:
                    key, value = key.split("=",1)
                    self.net[key] = value
            return ""
        self.replace(c, "run", side_effect=fake)
        self.replace(c, "choose")
        self.replace(c, "sim_state", return_value="READY")
        self.activate = self.replace(c, "activate")
        self.commit = self.replace(c, "commit_settings")
        self.replace(c.time, "monotonic", return_value=100)
        c.begin_trial("internal1","external", self.values)

    def step(self, now, status=None):
        return c.trial_step(c.load_trial(), {"profiles":self.props}, self.status if status is None else status, now)

    def test_trial_commits_only_after_address_and_ready(self):
        self.prepare_trial()
        self.step(101)
        self.assertEqual(self.activate.call_args.args[1]["internal1"]["apn"], "new")
        self.step(106, dict(self.status, ipv4=[]))
        self.step(109, dict(self.status, sim="SIM PIN"))
        self.commit.assert_not_called()
        self.step(113, dict(self.status, ipv4=[], ipv6=["2001:db8::2"]))
        # Simulate power loss after verification but before final UCI commit.
        shutil.rmtree(c.RUN)
        self.step(1)
        self.commit.assert_called_once_with(self.values)
        self.assertFalse(c.JOURNAL.exists())
        self.assertEqual(c.read_json("selection")["slot"], "internal1")

    def test_timeout_or_reboot_restores_old_network_and_slot(self):
        self.prepare_trial()
        self.step(101)
        for reboot in (False, True):
            with self.subTest(reboot=reboot):
                if reboot:
                    c.begin_trial("internal1","external",self.values)
                    shutil.rmtree(c.RUN)
                self.net.update({"cellular.apn":"broken","cellular.proto":"dhcp",
                                 "cellular6":"interface","cellular6.proto":"dhcpv6"})
                self.step(1 if reboot else 281)
                self.assertEqual(self.net, self.saved_net)
                self.assertEqual(c.read_json("selection")["slot"],"external")
                self.assertFalse(c.JOURNAL.exists())
        self.commit.assert_not_called()

    def test_unpopulated_target_rolls_back_and_caps_hardware_retries(self):
        self.prepare_trial()
        self.step(101)
        absent = dict(self.status, sim="NOT INSERTED", ipv4=[], up=False)
        self.step(105, absent)
        self.assertEqual(c.load_trial()["phase"], "wait")
        c.choose.side_effect = ValueError("hardware offline")
        for now in (131,161,191):
            with self.assertRaises(ValueError):
                self.step(now, absent)
            self.step(now+1, absent)
        self.step(221, absent)
        self.step(251, absent)
        self.assertEqual(c.choose.call_count, 3)
        self.assertEqual(c.load_trial()["phase"],"failed")
        self.assertTrue(c.JOURNAL.exists())
        self.commit.assert_not_called()

    def prepare_redial(self):
        self.policy = {"enabled":True, "profiles":self.props}
        self.replace(c, "settings", return_value=self.policy)
        self.replace(c.time, "monotonic", return_value=100)
        self.run = self.replace(c, "run")
        self.redial_profile = self.replace(c, "profile")
        self.choose = self.replace(c, "choose")
        self.commit = self.replace(c, "commit_settings")
        self.status["model"] = "RM520N-CN"

    def redial_step(self, now, **status):
        c.redial_step(c.read_json("redial"), self.policy, dict(self.status, **status), now)
        return c.main("redialStatus", {})

    def test_redial_queues_once_and_rejects_stale_addresses(self):
        self.prepare_redial()
        self.assertEqual(c.main("redialStatus", {}), {"state":"idle"})
        first = c.main("redial", {})
        self.assertEqual(first["state"], "queued")
        self.assertEqual(c.main("redial", {}), first)
        self.run.assert_not_called()
        self.assertEqual(self.redial_step(101)["state"], "running")
        self.assertEqual(self.redial_step(111)["state"], "running")
        self.redial_profile.assert_not_called()
        self.assertEqual(self.redial_step(121, up=False, ipv4=[])["state"], "running")
        self.redial_profile.assert_called_once_with("internal1", self.props)
        job = self.redial_step(131, ipv4=[], ipv6=["2001:db8::2"])
        self.assertEqual((job["state"], job["ipv4"], job["ipv6"]), ("done", False, True))
        self.assertNotIn("deadline", job)
        self.choose.assert_not_called()
        self.commit.assert_not_called()

    def test_redial_failure_and_interlock(self):
        self.prepare_redial()
        c.main("redial", {})
        with self.assertRaisesRegex(ValueError, "正在重拨"):
            c.main("power", {"enabled":False})
        self.assertEqual(self.redial_step(101, model="UNKNOWN")["state"], "queued")
        self.run.assert_not_called()
        self.assertEqual(self.redial_step(280, model="UNKNOWN")["state"], "failed")
        self.run.assert_not_called()
        self.assertEqual(c.main("redial", {})["state"], "queued")
        job = self.redial_step(101, sim="SIM PIN")
        self.assertEqual((job["state"], job["error"]), ("failed", "SIM 未就绪"))
        self.run.assert_not_called()

    def test_redial_can_retry_failed_sim_rollback(self):
        self.prepare_redial()
        trial = {"phase":"wait", "previous":"external", "attempts":3}
        c.write_json("trial", trial)
        with self.assertRaisesRegex(ValueError, "正在验证"):
            c.main("redial", {})
        c.write_json("trial", dict(trial, phase="failed"))
        self.assertEqual(c.main("redial", {})["slot"], "external")
        self.assertEqual(c.load_trial()["phase"], "rollback")
        self.assertEqual(c.load_trial()["attempts"], 0)
        self.assertEqual(self.redial_step(101)["state"], "running")
        c.write_json("trial", {})
        self.assertEqual(self.redial_step(111)["state"], "running")
        self.assertEqual(self.redial_step(121, active="external")["state"], "done")
        self.redial_profile.assert_not_called()


if __name__ == "__main__":
    unittest.main()
