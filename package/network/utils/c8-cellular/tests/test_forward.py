import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import extras
import forwarding as f


class ForwardTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        for key in ("RUN", "STORE"):
            p = patch.object(extras, key, Path(temp.name) / key)
            p.start()
            self.addCleanup(p.stop)

    def test_secrets_do_not_follow_replaced_destinations(self):
        cfg = dict(webhook="https://old", forward={"host":"old", "user":"a", "password":"mail",
                  "headers":"X-Key: token", "secret":"key", "bot":"bot-secret"})
        self.assertNotIn("bot-secret", json.dumps(f.visible(cfg)))
        result = f.updated(cfg, {"host":"other","bot":""}, "https://new")
        self.assertEqual([result[k] for k in ("headers","secret","password","bot")], ["","","","bot-secret"])
        self.assertEqual(f.updated(cfg, {"clear":["bot"]}, cfg["webhook"])["bot"], "")
        with self.assertRaises(ValueError):
            f.updated(cfg, {"headers":"Content-Length: 90"}, cfg["webhook"])

    def test_template_filter_and_escaped_json(self):
        cfg = dict(webhook="https://example",forward={"allow":"106*","deny":"10699","keywords":"验证码",
                   "body":'{"text":"{text}","auth":"{secret}"}',"secret":"stored-secret"})
        d = f.settings(cfg)
        payload = dict(event="sms", number="10600", message='验证码 "123"\n{secret}', id="x")
        self.assertTrue(f.matches(d, payload))
        self.assertFalse(f.matches(d, {**payload,"number":"10699"}))
        with patch.object(f, "request") as send:
            f.send_http("webhook",cfg,d,payload,"x",f.fields_for(d,payload))
        self.assertEqual(json.loads(send.call_args.args[1]), {"text":payload["message"],"auth":"stored-secret"})

    def test_partial_channel_failure_does_not_repeat_successful_channel(self):
        item = dict(payload=dict(event="sms",id="id"),targets={"email":{},"telegram":{}})
        def deliver(target,*_):
            if target == "email":
                raise OSError()
            return "已送达"
        with patch.object(extras, "forward_delivery", side_effect=deliver) as send:
            extras.forward_step({},item)
            self.assertEqual(set(item["targets"]), {"email"})
            extras.forward_step({},item)
            self.assertEqual(send.call_count,2)
            item["targets"]["email"]["after"] = 0
            extras.forward_step({},item)
            self.assertEqual(send.call_args.args[0], "email")
        logs = extras.read(extras.RUN / "delivery-log", [])
        self.assertEqual([x["target"] for x in logs], ["email","telegram","email"])

    def test_sms_loop_protection_slot_and_single_part(self):
        cfg = {"forward":{"phone":"+123456"}}
        payload = dict(event="sms",number="123456",message="test",id="x")
        with patch.object(extras,"submit",return_value={"job":{"state":"sent"}}) as send:
            self.assertEqual(extras.forward_delivery("sms",cfg,payload,["slot","sim"]), "已过滤")
            self.assertEqual(extras.forward_delivery("sms",cfg,{**payload,"number":"111","message":"[C8] hi"},None), "已过滤")
            self.assertEqual(extras.forward_delivery("sms",cfg,{**payload,"number":"111","message":"😄"*100},["slot","sim"]), "已送达")
            args, sim = send.call_args.args
            self.assertEqual(sim, ["slot","sim"])
            self.assertLessEqual(len(args["message"].encode("utf-16-be")),140)

    def test_test_queue_uses_saved_destinations_and_has_no_inbox_data(self):
        cfg = dict(extras.DEFAULTS, forward={"email":True}, generation="a")
        extras.put(extras.STORE / "settings.json",cfg)
        extras.queue_forward_test()
        with self.assertRaises(ValueError):
            extras.queue_forward_test()
        with patch.object(extras,"forward_delivery",return_value="已送达") as send:
            extras.forward_test_tick()
        self.assertEqual(send.call_args.args[0],"email")
        self.assertNotIn("message",send.call_args.args[2])
        self.assertFalse((extras.RUN / "forward-test").exists())
        extras.main("clearForwardLog",{})
        self.assertEqual(extras.read(extras.RUN / "delivery-log",None),[])
