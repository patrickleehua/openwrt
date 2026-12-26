"""Relay against a local fake upstream speaking all three protocols; no network or API key needed."""
import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import relay as r

STATE = {"device": "d:0123456789ab", "ts": 1, "trigger": "perf_drop", "bucket": "wd19", "config": "unlock",
         "serving": {"rat": "LTE", "cell": "c:5be210", "band": 3, "rsrp": -104, "sinr": 2, "lockable": True},
         "neighbors": [{"cell": "c:91bd07", "rat": "LTE", "rsrp": -95, "lockable": True}],
         "kpi_15m": {"q": 38.5}, "history": [{"cell": "c:91bd07", "q": 81.2, "w": 3.5, "out": 0.0}],
         "last_action": None, "policy_ver": 41}
POLICY = {"ttl_min": 360, "slots": [{"hours": "00-24", "prefer": ["c:91bd07", "c:ffffff", "unlock"]}],
          "explore": {"allowed": False}, "explain": "c:91bd07 历史质量更高"}


class Upstream:
    """Fake model server; answers in the shape of whichever endpoint was called."""

    def __init__(self):
        self.requests = []
        self.text = json.dumps(POLICY, ensure_ascii=False)
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                outer.requests.append(("GET", self.path, self.headers, None))
                self.send(200, {"data": [{"id": "model-a", "display_name": "Model A"}, {"id": "model-b"},
                                         {"id": "model-a"}], "has_more": True})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                outer.requests.append(("POST", self.path, self.headers, body))
                if self.path.endswith("/messages"):
                    reply = {"content": [{"type": "text", "text": outer.text}], "stop_reason": "end_turn",
                             "usage": {"input_tokens": 900, "output_tokens": 120, "cache_read_input_tokens": 800}}
                elif self.path.endswith("/responses"):
                    reply = {"output": [{"type": "message", "content": [{"type": "output_text", "text": outer.text}]}],
                             "usage": {"input_tokens": 900, "output_tokens": 120,
                                       "input_tokens_details": {"cached_tokens": 512}}}
                else:
                    fenced = "```json\n" + outer.text + "\n```" if outer.text.startswith("{") else outer.text
                    reply = {"choices": [{"message": {"role": "assistant", "content": fenced}}],
                             "usage": {"prompt_tokens": 900, "completion_tokens": 120}}
                self.send(200, reply)

            def send(self, code, value):
                raw = json.dumps(value).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def posts(self):
        return [req for req in self.requests if req[0] == "POST"]


def provider(protocol, upstream, **extra):
    base = upstream.url if protocol == "anthropic_messages" else upstream.url + "/v1"
    return dict(protocol=protocol, base_url=base, model="model-a", api_key="sk-test", allow_http=True,
                timeout=5, **extra)


class ProtocolTests(unittest.TestCase):
    def setUp(self):
        self.upstream = Upstream()
        self.addCleanup(self.upstream.server.server_close)
        self.addCleanup(self.upstream.server.shutdown)

    def test_three_protocols_build_and_parse(self):
        expectations = {"anthropic_messages": "/v1/messages", "openai_responses": "/v1/responses",
                        "openai_chat_completions": "/v1/chat/completions"}
        for protocol, path in expectations.items():
            with self.subTest(protocol=protocol):
                text, usage = r.complete(provider(protocol, self.upstream), r.SYSTEM, "档案", "状态", 512, "d|decide")
                self.assertEqual(r.extract_json(text)["ttl_min"], 360)
                self.assertEqual(usage["input"], 900)
                method, seen, headers, body = self.upstream.requests[-1]
                self.assertEqual((method, seen), ("POST", path))
                self.assertEqual(body["model"], "model-a")
                if protocol == "anthropic_messages":
                    self.assertEqual((headers["x-api-key"], headers["anthropic-version"]), ("sk-test", "2023-06-01"))
                    self.assertNotIn("Authorization", headers)
                    self.assertEqual(body["max_tokens"], 512)
                    self.assertEqual([b["text"] for b in body["system"]], [r.SYSTEM, "档案"])
                    self.assertEqual(body["system"][-1]["cache_control"], {"type": "ephemeral"})
                    self.assertNotIn("fallbacks", body)
                    self.assertEqual(usage["cache_read"], 800)
                else:
                    self.assertEqual(headers["Authorization"], "Bearer sk-test")
                if protocol == "openai_responses":
                    self.assertEqual((body["store"], body["max_output_tokens"]), (False, 512))
                    self.assertTrue(body["instructions"].endswith("档案"))
                    self.assertRegex(body["prompt_cache_key"], "^[0-9a-f]{32}$")
                    self.assertNotIn("d|decide", json.dumps(body))
                    self.assertEqual(usage["cache_read"], 512)
                if protocol == "openai_chat_completions":
                    self.assertEqual(body["max_completion_tokens"], 512)
                    self.assertEqual([m["role"] for m in body["messages"]], ["system", "user"])

    def test_json_modes_effort_and_official_anthropic_fallbacks(self):
        url, body, extra = r.build_request(dict(provider("openai_chat_completions", self.upstream), json_mode="object",
                                                max_tokens_field="max_tokens"), "s", "", "u", 100, "x")
        self.assertEqual((body["response_format"], body["max_tokens"]), ({"type": "json_object"}, 100))
        _, body, _ = r.build_request(dict(provider("openai_responses", self.upstream), json_mode="schema",
                                          effort="low"), "s", "", "u", 100, "x", r.POLICY_SCHEMA)
        self.assertEqual((body["text"]["format"]["type"], body["reasoning"]), ("json_schema", {"effort": "low"}))
        official = dict(provider("anthropic_messages", self.upstream), base_url="https://api.anthropic.com",
                        effort="low", json_mode="schema")
        url, body, extra = r.build_request(official, "s", "", "u", 100, "x", r.POLICY_SCHEMA)
        self.assertEqual(url, "https://api.anthropic.com/v1/messages")
        self.assertEqual((body["fallbacks"], extra["anthropic-beta"]), ("default", "server-side-fallback-2026-07-01"))
        self.assertEqual(body["output_config"]["effort"], "low")
        self.assertEqual(body["output_config"]["format"]["type"], "json_schema")
        self.assertNotIn("fallbacks", r.build_request(dict(official, fallbacks=False), "s", "", "u", 1, "x")[1])

    def test_refusals_and_empty_answers_raise(self):
        with self.assertRaisesRegex(r.ModelError, "拒绝"):
            r.parse_response("anthropic_messages", {"stop_reason": "refusal", "content": [],
                                                    "stop_details": {"category": "cyber"}})
        with self.assertRaisesRegex(r.ModelError, "拒绝"):
            r.parse_response("openai_chat_completions", {"choices": [{"message": {"refusal": "no"}}]})
        with self.assertRaisesRegex(r.ModelError, "没有返回"):
            r.parse_response("openai_responses", {"output": []})
        self.assertEqual(r.parse_response("openai_responses", {"output_text": "{}"})[0], "{}")

    def test_model_catalog(self):
        for protocol, path in (("anthropic_messages", "/v1/models"), ("openai_responses", "/v1/models")):
            items, truncated = r.list_models(provider(protocol, self.upstream))
            self.assertEqual(items, [("model-a", "Model A"), ("model-b", "model-b")])
            self.assertTrue(truncated)
            self.assertEqual(self.upstream.requests[-1][1], path)
        self.assertEqual(self.upstream.requests[-2][2]["x-api-key"], "sk-test")
        self.assertEqual(self.upstream.requests[-1][2]["Authorization"], "Bearer sk-test")

    def test_policy_normalisation(self):
        policy = r.validate_policy(json.loads(json.dumps(POLICY)), r.codes_in(STATE))
        self.assertEqual(policy["slots"][0]["prefer"], ["c:91bd07", "unlock"], "codes the device never sent are dropped")
        empty = r.validate_policy(dict(POLICY, ttl_min=5, slots=[{"hours": "00-24", "prefer": ["c:ffffff"]}],
                                       explore={"allowed": True, "cell": "c:ffffff", "window": "10-16"}), set())
        self.assertEqual((empty["ttl_min"], empty["slots"][0]["prefer"], empty["explore"]), (10, ["unlock"], {"allowed": False}))
        for bad in ({"slots": []}, {"ttl_min": "60"}, {"slots": [{"hours": "7-9", "prefer": []}]}):
            with self.assertRaises(ValueError):
                r.validate_policy(dict(POLICY, **bad), set())
        self.assertEqual(r.extract_json('好的：\n```json\n{"a": 1}\n```'), {"a": 1})


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.upstream = Upstream()
        self.addCleanup(self.upstream.server.server_close)
        self.addCleanup(self.upstream.server.shutdown)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.config = dict(tokens={"device-token": ["d:0123456789ab"], "fleet-token": "*"}, data_dir=tmp.name,
                           provider=provider("openai_chat_completions", self.upstream))
        self.relay = r.Relay(self.config)
        server = ThreadingHTTPServer(("127.0.0.1", 0), r.handler(self.relay))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_address[1]}"

    def call(self, method, path, body=None, token="device-token"):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self.base + path, data, {"Authorization": "Bearer " + token,
                                                                  "Content-Type": "application/json"}, method=method)
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read())

    def test_decide_reuse_policy_and_auth(self):
        code, reply = self.call("POST", "/v1/decide", STATE)
        self.assertEqual(code, 200)
        policy = reply["policy"]
        self.assertEqual(policy["policy_ver"], 42)
        self.assertEqual(policy["slots"][0]["prefer"], ["c:91bd07", "unlock"])
        self.assertEqual(len(self.upstream.posts()), 1)
        self.assertEqual(self.call("POST", "/v1/decide", STATE)[1]["policy"]["policy_ver"], 42)
        self.assertEqual(len(self.upstream.posts()), 1, "the same situation reuses the cached answer")
        changed = dict(STATE, kpi_15m={"q": 70})
        self.assertEqual(self.call("POST", "/v1/decide", changed)[1]["policy"]["policy_ver"], 43)
        self.assertEqual(self.call("GET", "/v1/policy?device=d:0123456789ab")[1]["policy"]["policy_ver"], 43)
        self.assertEqual(self.call("POST", "/v1/decide", STATE, token="wrong")[0], 401)
        self.assertEqual(self.call("POST", "/v1/decide", dict(STATE, device="d:ffffffffffff"))[0], 401)
        self.assertEqual(self.call("POST", "/v1/decide", dict(STATE, device="d:ffffffffffff"), token="fleet-token")[0], 200)
        self.assertEqual(self.call("POST", "/v1/decide", dict(STATE, device="bad"))[0], 400)
        self.assertEqual(self.call("POST", "/v1/decide", dict(STATE, kpi_15m="x", trigger="x"))[0], 400)
        self.assertEqual(self.call("GET", "/healthz")[1], {"ok": True})

    def test_bad_model_output_means_no_new_policy(self):
        self.upstream.text = "我觉得应该锁 c:91bd07"
        code, reply = self.call("POST", "/v1/decide", STATE)
        self.assertEqual((code, reply), (200, {"policy": None}))
        log = (Path(self.config["data_dir"]) / "d_0123456789ab" / "decisions.jsonl").read_text(encoding="utf-8")
        self.assertIn("没有 JSON", log)
        self.assertEqual(self.call("GET", "/v1/policy?device=d:0123456789ab")[1], {"policy": None})

    def test_report_starts_one_daily_profile_job(self):
        self.upstream.text = "- 晚高峰 c:91bd07 最好"
        for _ in range(3):
            self.assertEqual(self.call("POST", "/v1/report", {"device": "d:0123456789ab", "cells": [], "outcomes": []})[0], 200)
        for _ in range(50):
            profile = r.read_json(Path(self.config["data_dir"]) / "d_0123456789ab" / "profile.json", {})
            if profile.get("text"):
                break
            time.sleep(0.05)
        self.assertEqual(profile["text"], "- 晚高峰 c:91bd07 最好")
        self.assertEqual(len(self.upstream.posts()), 1)
        self.assertIn("站点档案", self.upstream.posts()[0][3]["messages"][0]["content"])
        self.upstream.text = json.dumps(POLICY)
        self.call("POST", "/v1/decide", STATE)
        self.assertIn("晚高峰 c:91bd07 最好", self.upstream.posts()[-1][3]["messages"][0]["content"])


class DeviceCompatibilityTests(unittest.TestCase):
    def test_device_accepts_relay_policy(self):
        files = Path(__file__).resolve().parents[3] / "package/network/utils/c8-cellular/files"
        sys.path.insert(0, str(files))
        try:
            import optimizer
        except ImportError as exc:
            self.skipTest(f"device module unavailable: {exc}")
        policy = dict(policy_ver=42, **r.validate_policy(json.loads(json.dumps(POLICY)), r.codes_in(STATE)), issued=1)
        self.assertEqual(optimizer.validate_policy({"policy": policy}, 41)["slots"][0]["prefer"], ["c:91bd07", "unlock"])


if __name__ == "__main__":
    unittest.main()
