import datetime
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import extras


class ExtrasTests(unittest.TestCase):
    def test_archive_browser_keeps_replacement_sims_separate_without_modem(self):
        for sim in ("old", "new"):
            extras.archive_sms("external", sim, [dict(token=sim, date="2026-11-29", message=sim)])
        boxes = extras.main("smsArchives", {})["archives"]
        self.assertEqual(len(boxes), 2)
        self.assertNotIn("message", boxes[0])
        messages = extras.main("smsArchives", {"mailbox":extras.fingerprint("external", "old")})["messages"]
        self.assertEqual([(r["message"],r["local_only"]) for r in messages], [("old",True)])
        with self.assertRaises(ValueError):
            extras.main("smsArchives", {"mailbox":"missing"})

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for attr in ("NET", "RUN", "STORE"):
            p = patch.object(extras, attr, self.root / attr)
            p.start()
            self.addCleanup(p.stop)

    def test_events_stay_in_ram_and_checkpoint_skips_unchanged(self):
        cfg = {**extras.DEFAULTS, "notify_network": True, "webhook": "https://receiver.example/hook", "network_epoch": "e"}
        state, runtime = {}, {}
        with patch.object(extras, "post", side_effect=OSError("offline")):
            for tick, connected in enumerate((True, True, False, False)):
                extras.event_tick(cfg, state, runtime, connected, {}, tick)
        self.assertTrue((extras.RUN / "events").exists())
        self.assertFalse((extras.STORE / "events.json").exists())
        self.assertEqual(state["queue"][0]["event"], "network_offline")
        saved = extras.checkpoint(extras.STORE / "events.json", state, {})
        self.assertEqual(json.loads((extras.STORE / "events.json").read_text()), state)
        with patch.object(extras, "put") as put:
            self.assertIs(extras.checkpoint(extras.STORE / "events.json", state, saved), saved)
        put.assert_not_called()
        self.assertEqual(extras.PERSIST_SECONDS, 86400)

    def test_month_rollover_and_reset(self):
        dev = extras.NET / "wwan0"
        (dev / "statistics").mkdir(parents=True)
        (dev / "ifindex").write_text("13")
        ledger = {}

        def sample(date, rx, tx, slot="external", boot="first"):
            for key, count in (("rx", rx), ("tx", tx)):
                (dev / "statistics" / (key + "_bytes")).write_text(str(count))
            return extras.account(ledger, "wwan0", slot, boot, datetime.date.fromisoformat(date), 1, 10)

        sample("2027-01-09", 1000, 400)
        before = sample("2027-01-09", 2000, 500)
        self.assertEqual(before["cycle_start"], "2026-12-10")
        self.assertEqual(before["cycle_end"], "2027-01-10")
        self.assertEqual(before["rx"], 1000)
        after = sample("2027-01-10", 2000 + 2**20, 650)
        self.assertEqual(after["cycle_start"], "2027-01-10")
        self.assertTrue(after["exceeded"])
        self.assertEqual(after["by_slot"]["external"]["tx"], 150)
        self.assertEqual(after["cycles"], {"2026-12-10": {"rx": 1000, "tx": 100}})
        swapped = sample("2027-01-10", 2000 + 2**20 + 321, 910, "internal1")
        self.assertEqual(swapped["by_slot"]["unknown"], {"rx": 321, "tx": 260})
        resumed = sample("2027-01-10", 80, 42, "internal1", "second")
        self.assertEqual(resumed["by_slot"]["internal1"], {"rx": 80, "tx": 42})
        repeated = sample("2027-01-10", 80, 42, "internal1", "second")
        self.assertEqual(resumed, repeated)

    def test_daily_quota_and_cycle_boundaries_use_existing_ledger(self):
        ledger = {"days": {
            "2027-02-27": {"external": {"rx": 2**20, "tx": 0}},
            "2027-02-28": {"external": {"rx": 2**19, "tx": 2**19}},
        }}
        today = datetime.date(2027, 2, 28)
        feb = extras.account(ledger, "", None, "", today, 2, 28, 1)
        self.assertEqual(feb["cycle_end"], "2027-03-28")
        self.assertTrue(feb["daily_exceeded"])
        self.assertFalse(feb["exceeded"])
        self.assertEqual(feb["today"], {"rx": 2**19, "tx": 2**19})
        mar = extras.account(ledger, "", None, "", datetime.date(2027, 3, 1), 2, 28, 1)
        self.assertFalse(mar["daily_exceeded"])
        self.assertEqual(mar["today"], {"rx": 0, "tx": 0})
        self.assertEqual(mar["daily"], feb["daily"])

    def test_sms_archive_isolates_sim_even_in_the_same_slot(self):
        first = {"token": "first", "date": "2026-11-01", "message": "first"}
        second = {"token": "second", "date": "2026-11-02", "message": "second"}
        extras.archive_sms("external", "sim-a", [first])
        extras.archive_sms("external", "sim-b", sent=second)
        self.assertEqual(extras.archive_sms("external", "sim-a"), [first])
        extras.remove_sms_archive("external", "sim-a")
        self.assertEqual(extras.archive_sms("external", "sim-a"), [])
        self.assertEqual(extras.archive_sms("external", "sim-b"), [second])

    def test_traffic_plan_validates_all_values_before_commit(self):
        with patch.object(extras.cellular, "RUN", self.root), \
                patch.object(extras.cellular, "load_trial", return_value={}) as load, \
                patch.object(extras.cellular, "commit_settings") as commit:
            plan = dict(name="  5G user's plan  ", daily_quota_mib=128, quota_mib=1024, cycle_day=9)
            saved = extras.main("saveTrafficPlan", plan)["plan"]
            self.assertEqual(saved, {**plan, "name": "5G user's plan"})
            commit.assert_called_once_with({"main.plan_name": saved["name"], "main.daily_quota_mib": 128,
                                            "main.quota_mib": 1024, "main.cycle_day": 9})
            for invalid in ({"name": "cross\nline"}, {"name": "月"*49}, {"daily_quota_mib": True}, {"cycle_day":32}):
                with self.assertRaises(ValueError):
                    extras.main("saveTrafficPlan", {**plan, **invalid})
            load.return_value = {"phase": "validate"}
            with self.assertRaisesRegex(ValueError, "正在验证"):
                extras.main("saveTrafficPlan", plan)
            self.assertEqual(commit.call_count, 1)

    def test_traffic_short_month_direction_and_correction(self):
        mib = 2**20
        ledger = {"days": {"2028-02-28": {"external": {"rx": mib, "tx": 2*mib}},
                           "2028-02-29": {"internal1": {"rx": mib, "tx": 3*mib}}},
                  "adjustments": {"2028-01-31/31/rx": mib, "2028-02-29/31/rx": -mib}}
        date = datetime.date(2028, 2, 29)
        result = extras.account(ledger, "", None, "", date, 2, 31, 2, "rx")
        self.assertEqual((result["cycle_start"], result["cycle_end"]), ("2028-02-29", "2028-03-31"))
        self.assertEqual((result["used"], result["daily_used"], result["rx"]), (0, mib, mib))
        self.assertEqual(result["cycle_used"], {"2028-01-31": 2*mib})
        self.assertFalse(result["daily_exceeded"])
        result = extras.account(ledger, "", None, "", date, 2, 31, 2, "tx")
        self.assertTrue(result["exceeded"] and result["daily_exceeded"])
        self.assertEqual(result["used"], 3*mib)
        self.assertEqual(result["recent_days"]["2028-02-28"]["tx"], 2*mib)

    def test_edit_usage_validates_cycle_and_clear_preserves_sample(self):
        date = datetime.date.today()
        key = date.replace(day=1).isoformat()
        ledger = {"days": {date.isoformat(): {"external": {"rx": 100, "tx": 50}}},
                  "sample": {"device": ["boot","wwan0",17], "pair": [100,50], "slot":"external"}}
        extras.put(extras.RUN / "usage-ledger", ledger)
        plan = dict(quota_mib=1, daily_quota_mib=1, cycle_day=1, mode="rx")
        with patch.object(extras, "traffic_plan", return_value=plan), patch.object(extras, "ipv4_link", return_value={"device": ""}):
            args = dict(operation="calibrate", bytes="4096", cycle=key, mode="rx")
            with self.assertRaises(ValueError):
                extras.edit_usage({**args, "cycle":"2000-01-01"})
            result = extras.edit_usage(args)["usage"]
            self.assertEqual((result["used"], result["rx"], result["daily_used"]), (4096,100,100))
            self.assertEqual(extras.edit_usage({**args,"operation":"clear"})["usage"]["used"], 0)
            self.assertEqual(extras.load_ledger()["sample"], ledger["sample"])
            self.assertEqual(extras.load_ledger(), extras.read(extras.STORE / "usage.json", {}))

    def test_sections_update_without_overwriting_other_settings(self):
        notifications = dict(webhook="https://receiver.example", clear_webhook=False, notify_network=True,
                             notify_quota=False, notify_enabled=False)
        extras.main("saveNotifications", notifications)
        before = extras.config()
        extras.main("saveFailover", dict(failover=True, probe="8.8.8.8"))
        after = extras.config()
        self.assertEqual(after, {**before, "failover": True, "probe": "8.8.8.8"})
        changed = extras.main("saveNotifications", {**notifications, "notify_quota": True, "webhook": ""})
        self.assertTrue(changed["notify_quota"])
        self.assertTrue(changed["failover"])
        self.assertEqual(changed["probe"], "8.8.8.8")
        self.assertNotIn("webhook", changed)

    def test_daily_webhook_event_independent_by_date(self):
        state, runtime = {}, {}
        cfg = dict(extras.DEFAULTS, notify_quota=True, webhook="https://receiver.example")
        usage = dict(daily_exceeded=True, daily_quota_mib=1, today={"rx": 1048576, "tx": 12})
        with patch.object(extras, "config", return_value=cfg), patch.object(extras, "post") as post:
            for tick, day in ((20, "2027-01-01"), (60, "2027-01-01"), (100, "2027-01-02")):
                extras.event_tick(cfg, state, runtime, None, {**usage, "date": day}, tick)
            payloads = [call.args[1] for call in post.call_args_list]
            self.assertEqual([p["date"] for p in payloads], ["2027-01-01", "2027-01-02"])
            self.assertTrue(all(p["event"] == "daily_quota_exceeded" and p["quota_mib"] == 1 for p in payloads))

    def test_utf16_submit_parts(self):
        text = "汉" * 66 + "📶" + "乙" * 70
        parts = list(extras.sms_pdus("+12345", text, 33))
        self.assertEqual(len(parts), 3)
        decoded = []
        for index, pdu in enumerate(parts, 1):
            self.assertEqual(pdu[:8], bytes.fromhex("00410005912143f5"))
            self.assertEqual(pdu[8:10], bytes([0, 8]))
            self.assertEqual(pdu[10], len(pdu[11:]))
            self.assertLessEqual(pdu[10], 140)
            self.assertEqual(pdu[11:17], bytes([5, 0, 3, 33, len(parts), index]))
            decoded.append(pdu[17:].decode("utf-16-be"))
        self.assertEqual("".join(decoded), text)
        single, = extras.sms_pdus("12345", "汉" * 70, 255)
        self.assertEqual(single[1], 1)
        self.assertEqual(single[4], 0x81)
        self.assertEqual(single[10], 140)
        for number in ("+12", "123\n", "1 2345", "AT+123"):
            with self.assertRaises(ValueError):
                list(extras.sms_pdus(number, "a", 1))

    def test_webhook_secret_and_generation(self):
        args = dict(failover=True, probe="1.1.1.1", notify_enabled=True, notify_network=False, notify_quota=False,
                    webhook="https://receiver.example/token", clear_webhook=False)
        public = extras.save(args)
        self.assertTrue(public["webhook_configured"])
        self.assertNotIn("receiver", json.dumps(public))
        previous = extras.config()["generation"]
        extras.save({**args, "webhook":"", "probe":"8.8.8.8"})
        self.assertEqual(extras.config()["generation"], previous)
        with self.assertRaises(ValueError):
            extras.save({**args, "webhook":"http://receiver.example/other"})
        self.assertEqual(extras.config()["generation"], previous)
        extras.save({**args, "notify_enabled": False, "clear_webhook": True})
        self.assertFalse(extras.config()["webhook"])
        self.assertNotEqual(extras.config()["generation"], previous)

    def test_notification_test_uses_configured_receiver_without_sms_content(self):
        extras.put(extras.STORE / "settings.json", {**extras.DEFAULTS, "webhook": "https://receiver.example/hook"})
        with patch.object(extras, "post") as send:
            result = extras.test_notifications()
        self.assertTrue(result["ok"])
        url, payload, token = send.call_args.args
        self.assertEqual(url, "https://receiver.example/hook")
        self.assertEqual(payload["event"], "test")
        self.assertEqual(payload["id"], token)
        self.assertNotIn("message", payload)
        extras.put(extras.STORE / "settings.json", extras.DEFAULTS)
        with self.assertRaisesRegex(ValueError, "Webhook"):
            extras.test_notifications()

    def test_old_inbox_not_forwarded_and_swapped_card_rebaselined(self):
        cfg = dict(notify_enabled=True, webhook="https://receiver.example", generation="1")
        state = {}
        rows = [{"token":"test-1", "error":None}]
        mailboxes = [("external", "card1", rows), ("external", "card1", rows), ("external", "card2", rows)]
        with (
            patch.object(extras.cellular, "locked", extras.contextlib.nullcontext),
            patch.object(extras, "inbox", side_effect=mailboxes),
            patch("urllib.request.build_opener") as opener,
        ):
            for _ in range(3):
                extras.notify(cfg, state)
            opener.assert_not_called()
            self.assertEqual(set(state["slots"]), {"external.card1", "external.card2"})

    def test_failover_hysteresis_and_recovery(self):
        cfg = {"probe": "1.1.1.1", "failover": True}
        links = {"wan": {"up": True, "device": "eth1"}, "cellular": {"up": True, "device": "wwan0"}}

        def fake_run(args, **_):
            if args[0] == "ip":
                if "show" in args:
                    return subprocess.CompletedProcess(args, 0, json.dumps([
                        {"dev": links[backup]["device"], "metric": 60},
                        {"dev": links[primary]["device"], "metric": 30}]), "")
                return subprocess.CompletedProcess(args, 0, '[{"dev":"wwan0"}]', "")
            return subprocess.CompletedProcess(args, int(args[2] == links[primary]["device"] and broken), "", "")

        with (
            patch.object(extras, "remove_override") as remove,
            patch.object(extras, "override") as apply,
            patch.object(extras.subprocess, "run", side_effect=fake_run),
        ):
            for primary, backup in (("wan", "cellular"), ("cellular", "wan")):
                broken = True
                status = {}
                apply.reset_mock()
                remove.reset_mock()
                for _ in range(2):
                    extras.wan_tick(cfg, status, links)
                apply.assert_not_called()
                extras.wan_tick(cfg, status, links)
                apply.assert_called_once_with(links[backup])
                broken = False
                extras.wan_tick(cfg, status, links)
                self.assertEqual(status["override"], backup)
                extras.wan_tick(cfg, status, links)
                self.assertFalse(status["override"])
                self.assertGreaterEqual(remove.call_count, 2)

    def test_reused_sim_index_cannot_delete_a_different_message(self):
        rows = [{"index": 12, "token": "new-fingerprint"}]
        with (
            patch.object(extras.cellular, "locked", extras.contextlib.nullcontext),
            patch.object(extras, "inbox", return_value=("external", "card", rows)),
            patch.object(extras, "checked") as checked,
        ):
            with self.assertRaises(ValueError):
                extras.main("smsDelete", {"index":12, "token":"old-fingerprint"})
            checked.assert_not_called()

    def test_batch_delete_checks_all_tokens_before_any_deletion(self):
        rows = [{"index": 1, "token": "a"}, {"index": 2, "token": "b"}]
        with patch.object(extras, "checked") as checked:
            for items in ([], [rows[0], rows[0]], [rows[0], {"index": 2, "token": "old"}]):
                with self.assertRaises(ValueError):
                    extras.delete_messages(items, "external", "sim1", rows)
            checked.assert_not_called()

    def test_batch_delete_multipart_uses_global_descending_order_and_skips_unselected(self):
        rows = [{"index": 2, "indices": [2, 7], "token": "a"}, {"index": 3, "token": "keep"},
                {"index": 4, "token": "b"}]
        with (
            patch.object(extras.cellular, "port", return_value="port"),
            patch.object(extras, "identity", return_value=("external", "sim1")),
            patch.object(extras, "checked") as checked,
        ):
            reply = extras.delete_messages([rows[0], rows[2]], "external", "sim1", rows)
            self.assertEqual(reply, {"deleted":["b", "a"], "ok":True})
            self.assertEqual([call.args[-1] for call in checked.call_args_list], ["7", "4", "2"])

    def test_batch_delete_stops_on_sim_change_and_reports_confirmed_messages(self):
        rows = [{"index": 2, "token": "a"}, {"index": 4, "token": "b"}]
        with (
            patch.object(extras.cellular, "port", return_value="port"),
            patch.object(extras, "identity", side_effect=[("external","sim1"), ("external","sim2")]),
            patch.object(extras, "checked") as checked,
        ):
            reply = extras.delete_messages(rows, "external", "sim1", rows)
            self.assertEqual(reply["deleted"], ["b"])
            self.assertIn("warning", reply)
            checked.assert_called_once_with("sms_tool", "-d", "port", "delete", "4")

    def test_replayed_send_returns_existing_job(self):
        completed = dict(id="request_123", state="sent", sent=1, total=1, when=1)
        extras.remember_job(completed)
        with patch.object(extras.subprocess, "Popen") as start:
            reply = extras.main("smsSend", dict(number="+12345", message="测试", request_id="request_123"))
            self.assertEqual(reply["job"], completed)
            start.assert_not_called()

    def test_multipart_reassembly_rejects_ambiguous_reference(self):
        first = dict(index=5, part=1, total=2, reference=123, number="12345", message="甲",
                     error=None, token="first", date="2027-01-01T00:00:00Z")
        second = dict(first, index=3, part=2, message="乙", token="second")
        joined, = extras.merge_parts([second, first], "card")
        self.assertEqual(joined["indices"], [5, 3])
        self.assertEqual(joined["message"], "甲乙")
        duplicate = dict(first, index=7, message="丙", token="third")
        rows = extras.merge_parts([second, first, duplicate], "card")
        self.assertEqual(len(rows), 3)
        self.assertFalse(any(row.get("assembled") for row in rows))

    def test_status_treats_ipv6_only_as_connected(self):
        links = {"wan":{"up":False}, "cellular":{"up":False}}
        dump = {"interface":[{"interface":"cellular_6","up":True,"route":[{"target":"::","mask":0}]}]}
        with patch.object(extras, "checked", return_value=json.dumps(dump)):
            self.assertTrue(extras.connectivity(links, {}))
        with patch.object(extras, "checked", side_effect=ValueError("netifd")):
            self.assertIsNone(extras.connectivity(links, {}))

    def test_offline_recovery_queue_and_quota_independent_from_sms(self):
        cfg = dict(extras.DEFAULTS, notify_network=True, notify_quota=True, network_epoch="net",
                   quota_epoch="quota", webhook="https://receiver.example")
        state, runtime = {}, {}
        usage = dict(exceeded=False, rx=1024, tx=4096, quota_mib=1, cycle_start="2027-01-01")
        extras.put(extras.STORE / "settings.json", cfg)
        with patch.object(extras, "post", side_effect=[OSError("offline"),None,None,None]) as post:
            for now, connected in [(0,True),(15,True),(30,False),(45,False),(60,True),(75,True)]:
                extras.event_tick(cfg, state, runtime, connected, usage, now)
            self.assertEqual(post.call_args_list[0].args[1]["id"], post.call_args_list[1].args[1]["id"])
            self.assertEqual(post.call_args_list[0].args[1]["event"], "network_offline")
            extras.event_tick(cfg, state, runtime, True, dict(usage, exceeded=True), 105)
            extras.event_tick(cfg, state, runtime, True, dict(usage, exceeded=True), 135)
            extras.event_tick(cfg, state, runtime, True, dict(usage, exceeded=True), 180)
            self.assertEqual([c.args[1]["event"] for c in post.call_args_list],
                             ["network_offline","network_offline","network_recovered","quota_exceeded"])
            self.assertFalse(state["queue"])
        with patch.object(extras, "inbox") as read_inbox:
            extras.notify(cfg, {})
            read_inbox.assert_not_called()


if __name__ == "__main__":
    unittest.main()
