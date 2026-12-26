#!/usr/bin/env python3
"""C8-660 network optimizer relay: device API in front, one of three model protocols behind.

Device side (see ../netopt-relay.md): GET /v1/policy, POST /v1/decide, POST /v1/report.
Model side: anthropic_messages, openai_responses or openai_chat_completions over plain HTTPS.
Standard library only, so it runs on a VPS, a NAS or any box with Python 3.10+.
"""
import argparse
import hashlib
import hmac
import json
import os
import re
import secrets
import ssl
import sys
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
# llm.py is shared with the router; next to this file when deployed, in the package tree in the repository.
for _candidate in (HERE, HERE.parents[2] / "package/network/utils/c8-cellular/files"):
    if (_candidate / "llm.py").exists():
        sys.path.insert(0, str(_candidate))
        break
from llm import decide as llm_decide  # noqa: E402
from llm import (PROFILE_SYSTEM, POLICY_SCHEMA, PROTOCOLS, SAMPLE_STATE, SYSTEM, ModelError,  # noqa: E402,F401
                 build_request, codes_in, complete, extract_json, list_models, normalize_policy, parse_response)

validate_policy = normalize_policy
DEVICE = re.compile(r"d:[0-9a-f]{12}")
MAX_BODY = 64 * 1024
PROFILE_SECONDS = 86400
REUSE_SECONDS = 1800


# ---------------------------------------------------------------- utilities

def now():
    return time.time()


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False, encoding="utf-8") as tmp:
        try:
            json.dump(data, tmp, ensure_ascii=False)
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def read_json(path, fallback):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return fallback


def append_line(path, data, keep_bytes=2 << 20):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.stat().st_size > keep_bytes:
        lines = path.read_text(encoding="utf-8").splitlines()
        path.write_text("\n".join(lines[len(lines) // 2:]) + "\n", encoding="utf-8")
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")


# ---------------------------------------------------------------- relay state

class Relay:
    def __init__(self, config, opener=None):
        self.config = config
        self.provider = config["provider"]
        self.data = Path(config.get("data_dir", "relay-data"))
        self.opener = opener
        self.locks = {}
        self.guard = threading.Lock()

    def lock(self, device):
        with self.guard:
            return self.locks.setdefault(device, threading.Lock())

    def folder(self, device):
        return self.data / device.replace(":", "_")

    def authorize(self, header, device):
        token = header[7:] if header.startswith("Bearer ") else ""
        for allowed, devices in self.config.get("tokens", {}).items():
            if hmac.compare_digest(token.encode(), allowed.encode()):
                return devices in ("*", None) or device in devices
        return False

    def policy(self, device):
        stored = read_json(self.folder(device) / "policy.json", None)
        if stored and stored.get("expires", 0) > now():
            return {k: v for k, v in stored.items() if k not in ("expires", "digest")}
        return None

    def decide(self, device, state):
        folder = self.folder(device)
        with self.lock(device):
            stored = read_json(folder / "policy.json", {})
            kpi = state.get("kpi_15m") or {}
            digest = hashlib.sha256(json.dumps([state.get("trigger"), state.get("config"),
                                                (state.get("serving") or {}).get("cell"),
                                                round((kpi.get("q") or 0) / 5)]).encode()).hexdigest()
            # The same situation within half an hour reuses the answer instead of paying for another call.
            if stored.get("digest") == digest and stored.get("expires", 0) > now() and \
                    now() - stored.get("issued", 0) < REUSE_SECONDS and state.get("trigger") != "trial_done":
                append_line(folder / "decisions.jsonl", dict(t=int(now()), trigger=state.get("trigger"), reused=True))
                return {k: v for k, v in stored.items() if k not in ("expires", "digest")}
            profile = read_json(folder / "profile.json", {}).get("text", "")
            context = "站点档案：\n" + profile if profile else ""
            user = "当前状态：\n" + json.dumps(state, ensure_ascii=False, separators=(",", ":"))
            try:
                text, usage = complete(self.provider, SYSTEM, context, user, self.provider.get("max_tokens", 1024),
                                       device + "|decide", POLICY_SCHEMA, self.opener)
                policy = validate_policy(extract_json(text), codes_in(state))
            except (ModelError, ValueError) as exc:
                append_line(folder / "decisions.jsonl", dict(t=int(now()), trigger=state.get("trigger"), error=str(exc)))
                return None
            version = max(stored.get("policy_ver", 0), int(state.get("policy_ver") or 0)) + 1
            issued = now()
            policy = dict(policy_ver=version, **policy)
            write_json(folder / "policy.json", dict(policy, issued=int(issued), expires=issued + 60 * policy["ttl_min"],
                                                    digest=digest))
            append_line(folder / "decisions.jsonl", dict(t=int(issued), trigger=state.get("trigger"), usage=usage,
                                                         policy=policy))
            return dict(policy, issued=int(issued))

    def report(self, device, payload):
        folder = self.folder(device)
        append_line(folder / "reports.jsonl", dict(payload, received=int(now())))
        profile = read_json(folder / "profile.json", {})
        if now() - profile.get("updated", 0) >= PROFILE_SECONDS:
            # Claim the slot first so concurrent reports do not start several profile jobs.
            write_json(folder / "profile.json", dict(profile, updated=int(now())))
            threading.Thread(target=self.update_profile, args=(device,), daemon=True).start()

    def update_profile(self, device):
        folder = self.folder(device)
        with self.lock(device):
            previous = read_json(folder / "profile.json", {})
            try:
                rows = (folder / "reports.jsonl").read_text(encoding="utf-8").splitlines()[-48:]
            except OSError:
                return
            provider = dict(self.provider, model=self.provider.get("profile_model") or self.provider["model"])
            user = "旧档案：\n" + (previous.get("text") or "暂无") + "\n\n最近的上报（每行一小时）：\n" + "\n".join(rows)
            try:
                text, usage = complete(provider, PROFILE_SYSTEM, "", user[:60000], 2048, device + "|profile",
                                       opener=self.opener)
            except ModelError as exc:
                append_line(folder / "decisions.jsonl", dict(t=int(now()), profile_error=str(exc)))
                return
            write_json(folder / "profile.json", dict(text=text.strip()[:6000], updated=int(now()), usage=usage))


# ---------------------------------------------------------------- HTTP front

def handler(relay):
    class Handler(BaseHTTPRequestHandler):
        server_version = "c8-netopt-relay"

        def log_message(self, fmt, *args):
            if relay.config.get("access_log"):
                super().log_message(fmt, *args)

        def reply(self, code, value):
            raw = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def body(self):
            length = int(self.headers.get("Content-Length") or 0)
            if not 0 < length <= MAX_BODY:
                raise ValueError("请求体大小无效")
            value = json.loads(self.rfile.read(length))
            if not isinstance(value, dict):
                raise ValueError("请求体须为 JSON 对象")
            return value

        def device(self, value):
            if not isinstance(value, str) or not DEVICE.fullmatch(value):
                raise ValueError("设备代号无效")
            if not relay.authorize(self.headers.get("Authorization", ""), value):
                raise PermissionError
            return value

        def do_GET(self):
            url = urllib.parse.urlsplit(self.path)
            try:
                if url.path == "/healthz":
                    return self.reply(200, {"ok": True})
                if url.path != "/v1/policy":
                    return self.reply(404, {"error": "not found"})
                device = self.device(urllib.parse.parse_qs(url.query).get("device", [""])[0])
                return self.reply(200, {"policy": relay.policy(device)})
            except PermissionError:
                return self.reply(401, {"error": "unauthorized"})
            except ValueError as exc:
                return self.reply(400, {"error": str(exc)})

        def do_POST(self):
            path = urllib.parse.urlsplit(self.path).path
            try:
                if path not in ("/v1/decide", "/v1/report"):
                    return self.reply(404, {"error": "not found"})
                payload = self.body()
                device = self.device(payload.get("device"))
                if path == "/v1/report":
                    relay.report(device, payload)
                    return self.reply(200, {"ok": True})
                # A failed model call answers "no new policy"; the device keeps its cached or local rule.
                return self.reply(200, {"policy": relay.decide(device, payload)})
            except PermissionError:
                return self.reply(401, {"error": "unauthorized"})
            except (ValueError, TypeError, AttributeError) as exc:
                return self.reply(400, {"error": str(exc) or "请求内容无效"})

    return Handler


def load_config(path):
    config = json.loads(Path(path).read_text(encoding="utf-8"))
    provider = config.get("provider") or {}
    if provider.get("protocol") not in PROTOCOLS:
        raise SystemExit("provider.protocol 须为 " + " / ".join(PROTOCOLS))
    if not provider.get("model") or not provider.get("base_url"):
        raise SystemExit("provider.base_url 和 provider.model 必填")
    if urllib.parse.urlsplit(provider["base_url"]).scheme != "https" and not provider.get("allow_http"):
        raise SystemExit("provider.base_url 须为 https（本机测试可设 allow_http）")
    if provider.get("json_mode", "prompt") not in ("prompt", "object", "schema"):
        raise SystemExit("provider.json_mode 须为 prompt / object / schema")
    if not config.get("tokens"):
        raise SystemExit("tokens 至少配置一个设备令牌")
    return config


def serve(config):
    relay = Relay(config)
    server = ThreadingHTTPServer((config.get("listen", "127.0.0.1"), config.get("port", 8787)), handler(relay))
    if config.get("tls_cert"):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(config["tls_cert"], config.get("tls_key"))
        server.socket = context.wrap_socket(server.socket, server_side=True)
    print(f"listening on {server.server_address[0]}:{server.server_address[1]} "
          f"({config['provider']['protocol']} · {config['provider']['model']})", flush=True)
    server.serve_forever()


def main(argv=None):
    parser = argparse.ArgumentParser(description="C8-660 智能优化中转")
    parser.add_argument("command", choices=("serve", "models", "check", "token"))
    parser.add_argument("-c", "--config", default="relay.json")
    args = parser.parse_args(argv)
    if args.command == "token":
        print(secrets.token_urlsafe(32))
        return 0
    config = load_config(args.config)
    if args.command == "serve":
        serve(config)
        return 0
    try:
        if args.command == "models":
            items, truncated = list_models(config["provider"])
            for model, name in items:
                print(model if model == name else f"{model}\t{name}")
            if truncated:
                print("（仅显示第一页）", file=sys.stderr)
            return 0
        policy, usage, latency = llm_decide(config["provider"], SAMPLE_STATE, scope="check")
        usage["latency_ms"] = latency
        print(json.dumps({"policy": policy, "usage": usage}, ensure_ascii=False, indent=2))
        return 0
    except (ModelError, ValueError) as exc:
        print("失败：" + str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
