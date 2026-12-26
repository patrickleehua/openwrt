#!/usr/bin/python3
"""Model access shared by the router (direct mode) and the relay.

Three wire protocols over plain HTTPS with the standard library only:
anthropic_messages, openai_responses and openai_chat_completions.
"""
import hashlib
import ipaddress
import json
import os
import re
import socket
import ssl
import struct
import time
import urllib.error
import urllib.parse
import urllib.request
from http.client import HTTPConnection, HTTPException, HTTPSConnection, IncompleteRead, RemoteDisconnected

PROTOCOLS = ("anthropic_messages", "openai_responses", "openai_chat_completions")
JSON_MODES = ("prompt", "object", "schema")
EFFORTS = ("", "low", "medium", "high")
CODE = re.compile(r"c:[0-9a-f]{6}")

SYSTEM = """你是一台 5G/4G CPE（移远 RM520N-CN 模组）的网络优化顾问。设备每隔一段时间发来当前状态，你给出一份带有效期的小区锁定策略；设备在本地校验后执行，每次切换都会试运行，变差会自动回退。

输入：
- serving / neighbors / history 里的小区都用代号表示（c: 加 6 位十六进制），"unlock" 表示由模组自动选网。
- q 是 0~100 的链路质量，sig 是 0~1 的信号分，w 是该时段累计的样本小时数（越大越可信），out 是该时段的断网次数。
- bucket 是 wd（工作日）或 we（周末）加本地小时。trigger 说明这次请求的原因。
- last_action 是上一次切换的结果（kept 保留 / rolled_back 回退）。

规则：
1. 只能使用输入里出现过的小区代号，或 "unlock"。不要编造代号。
2. 每个时段的 prefer 都以 "unlock" 结尾，作为兜底。
3. 样本少（w < 0.5）的小区只能放进 explore，不能作为首选。
4. 某时段 out 较高的小区，在该时段不要首选。
5. 只有明显更好时才建议切换：历史质量高出至少 15%，或当前小区在该时段反复断网。
6. 刚回退过的小区，这次不要再首选。
7. 信息不足时，所有时段都返回 ["unlock"]。

只输出一个 JSON 对象，不要任何解释性文字或代码块标记。格式：
{"ttl_min": 10~1440 的整数,
 "slots": [{"hours": "HH-HH"（结束时刻不含，可写 24，可跨午夜）, "prefer": [代号或 "unlock", 最多 8 个], "min_sinr": 可选整数}],
 "switch_if_gain_pct": 可选 0~200, "min_dwell_min": 可选 10~720,
 "explore": {"allowed": false} 或 {"allowed": true, "cell": 代号, "window": "HH-HH"},
 "explain": 不超过 120 字的中文理由}
slots 应覆盖全天 00-24，时段之间不要重叠。"""

PROFILE_SYSTEM = """你维护一台 CPE 的站点档案。根据旧档案和最近一天的统计，写出新档案，供之后的决策参考。
包含：各时段（工作日/周末 × 小时段）表现最好的小区代号及质量；有断网记录的小区和时段；拥塞时段；近期切换的保留或回退情况；建议参数。
只写事实和结论，用中文要点列表，总长度不超过 1200 字。不要编造输入里没有的代号。"""

POLICY_SCHEMA = {
    "type": "object",
    "properties": {
        "ttl_min": {"type": "integer"},
        "slots": {"type": "array", "items": {"type": "object", "properties": {
            "hours": {"type": "string"}, "prefer": {"type": "array", "items": {"type": "string"}},
            "min_sinr": {"type": "integer"}}, "required": ["hours", "prefer"], "additionalProperties": False}},
        "switch_if_gain_pct": {"type": "integer"},
        "min_dwell_min": {"type": "integer"},
        "explore": {"type": "object", "properties": {"allowed": {"type": "boolean"}, "cell": {"type": "string"},
                                                     "window": {"type": "string"}},
                    "required": ["allowed"], "additionalProperties": False},
        "explain": {"type": "string"},
    },
    "required": ["ttl_min", "slots", "explore", "explain"],
    "additionalProperties": False,
}

SAMPLE_STATE = {"device": "d:000000000000", "trigger": "expired", "bucket": "wd10", "config": "unlock",
                "serving": {"rat": "LTE", "cell": "c:000001", "rsrp": -95, "sinr": 10, "lockable": True},
                "neighbors": [{"cell": "c:000002", "rat": "LTE", "rsrp": -92, "lockable": True}],
                "kpi_15m": {"q": 55}, "history": [{"cell": "c:000002", "q": 80, "w": 3, "out": 0}], "policy_ver": 0}


class ModelError(Exception):
    pass


# ---------------------------------------------------------------- configuration checks

def private_host(host):
    try:
        addresses = {info[4][0] for info in socket.getaddrinfo(host, None)}
    except OSError:
        return False
    try:
        return bool(addresses) and all(ipaddress.ip_address(a.split("%")[0]).is_private for a in addresses)
    except ValueError:
        return False


def check_base_url(value, allow_http_private=True):
    """HTTPS everywhere; plain HTTP only for a model server on the local network (e.g. Ollama)."""
    if not isinstance(value, str) or not value or len(value) > 512 or any(ord(c) < 33 or ord(c) > 126 for c in value):
        raise ValueError("模型地址须为完整的 URL")
    url = urllib.parse.urlsplit(value)
    try:
        _ = url.port
    except ValueError as exc:
        raise ValueError("模型地址端口无效") from exc
    if not url.hostname or url.username or url.password or url.fragment or url.query:
        raise ValueError("模型地址只填到路径，不要带账号、参数或 #")
    if url.scheme == "https" or url.scheme == "http" and allow_http_private and private_host(url.hostname):
        return value.rstrip("/")
    raise ValueError("模型地址须为 HTTPS（局域网内的服务可用 HTTP）")


def check_model(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 200 or not value.isprintable():
        raise ValueError("请填写模型名称")
    return value.strip()


def check_key(value):
    if not isinstance(value, str) or len(value) > 512 or any(ord(c) < 33 or ord(c) > 126 for c in value):
        raise ValueError("API Key 须为 512 个以内的可见 ASCII 字符")
    return value


# ---------------------------------------------------------------- transport

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def base_url(provider):
    base = provider["base_url"].rstrip("/")
    if provider["protocol"] == "anthropic_messages" and not base.endswith("/v1"):
        base += "/v1"
    return base


def api_key(provider):
    return provider.get("api_key") or os.environ.get(provider.get("api_key_env") or "", "")


def auth_headers(provider):
    key = api_key(provider)
    if provider["protocol"] == "anthropic_messages":
        if not key:
            raise ModelError("Anthropic 协议需要 API Key")
        return {"x-api-key": key, "anthropic-version": "2023-06-01"}
    # A local OpenAI-compatible server may run without a key.
    return {"Authorization": "Bearer " + key} if key else {}


def official_anthropic(provider):
    return urllib.parse.urlsplit(provider["base_url"]).hostname == "api.anthropic.com"


RETRY_DELAYS = (1.0, 3.0)


DNS_HINT = "路由器自身域名解析失败；如开启了 OpenClash 等代理，请确认其核心在运行、DNS 设置正常"


def unresolved(exc):
    return isinstance(getattr(exc, "reason", exc), socket.gaierror)


def transient(exc):
    """Connection-level failures worth one more try: dropped TLS, resets, half-sent responses, DNS "try again"."""
    reason = getattr(exc, "reason", exc)
    if isinstance(reason, (ssl.SSLEOFError, ConnectionResetError, ConnectionAbortedError, BrokenPipeError,
                           RemoteDisconnected, IncompleteRead)):
        return True
    if isinstance(reason, socket.gaierror):
        return reason.errno == getattr(socket, "EAI_AGAIN", -3)
    return isinstance(reason, ssl.SSLError) and "EOF" in str(reason)


# ---- direct DNS: used only when the router's own resolver fails (e.g. a proxy app has taken over dnsmasq)

def dns_query(host, qid):
    name = b"".join(bytes([len(label)]) + label for label in host.encode("idna").split(b".") if label) + b"\0"
    return struct.pack(">HHHHHH", qid, 0x0100, 1, 0, 0, 0) + name + struct.pack(">HH", 1, 1)


def skip_name(data, i):
    while True:
        length = data[i]
        if length == 0:
            return i + 1
        if length & 0xC0 == 0xC0:
            return i + 2
        i += length + 1


def dns_answers(data, qid):
    """IPv4 addresses in a DNS response (CNAME chains are followed by the server and listed in order)."""
    answer_id, flags, questions, answers = struct.unpack(">HHHH", data[:8])
    if answer_id != qid or not flags & 0x8000 or flags & 0x000F:
        return []
    i = 12
    for _ in range(questions):
        i = skip_name(data, i) + 4
    found = []
    for _ in range(answers):
        i = skip_name(data, i)
        kind, _, _, size = struct.unpack(">HHIH", data[i:i + 10])
        i += 10
        if kind == 1 and size == 4:
            found.append(socket.inet_ntoa(data[i:i + 4]))
        i += size
    return found


def resolve_direct(host, servers, device=None, timeout=3.0):
    """Ask the given DNS servers (the carrier's) for host's IPv4 addresses, bypassing the local resolver."""
    try:
        ipaddress.IPv4Address(host)
        return [host]
    except ValueError:
        pass
    for server in servers or []:
        try:
            ipaddress.IPv4Address(server)
        except ValueError:
            continue
        qid = int.from_bytes(os.urandom(2), "big")
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            if device:
                try:
                    sock.setsockopt(socket.SOL_SOCKET, getattr(socket, "SO_BINDTODEVICE", 25), device.encode())
                except OSError:
                    pass
            try:
                sock.settimeout(timeout)
                sock.sendto(dns_query(host, qid), (server, 53))
                found = dns_answers(sock.recvfrom(1500)[0], qid)
            except (OSError, UnicodeError, struct.error, IndexError):
                continue
        if found:
            return found
    return []


def pinned_opener(address):
    """An opener that connects to address but keeps the URL's host name for TLS (SNI + certificate) and Host."""
    class Secure(HTTPSConnection):
        def connect(self):
            sock = socket.create_connection((address, self.port), self.timeout)
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host)

    class Plain(HTTPConnection):
        def connect(self):
            self.sock = socket.create_connection((address, self.port), self.timeout)

    class SecureHandler(urllib.request.HTTPSHandler):
        def https_open(self, req):
            return self.do_open(Secure, req, context=self._context)

    class PlainHandler(urllib.request.HTTPHandler):
        def http_open(self, req):
            return self.do_open(Plain, req)

    return urllib.request.build_opener(NoRedirect, SecureHandler(), PlainHandler())


def http(provider, method, url, body=None, extra=None, opener=None, sleep=time.sleep):
    """One JSON request.

    Connection drops are retried twice (after 1 s and 3 s). When the router cannot resolve the host and
    provider["dns"] lists the carrier's DNS servers, the host is looked up there and connected to directly.
    """
    attempt, pinned = 0, False
    while True:
        try:
            return http_once(provider, method, url, body, extra, opener)
        except ModelError as exc:
            cause = exc.__cause__
            if unresolved(cause) and provider.get("dns") and not pinned:
                pinned = True
                host = urllib.parse.urlsplit(url).hostname
                found = resolve_direct(host, provider["dns"], provider.get("device"))
                if found:
                    opener = pinned_opener(found[0])
                    continue
                raise ModelError(f"{exc}（{DNS_HINT}；运营商 DNS 也没有解析到 {host}）") from cause
            if attempt >= len(RETRY_DELAYS) or not transient(cause):
                if unresolved(cause):
                    raise ModelError(f"{exc}（{DNS_HINT}）") from cause
                if attempt and transient(cause):
                    raise ModelError(f"{exc}（连接被对端中断，已重试 {attempt} 次；多为模型服务或中转站不稳定）") from cause
                raise
            sleep(RETRY_DELAYS[attempt])
            attempt += 1


def http_once(provider, method, url, body=None, extra=None, opener=None):
    headers = {"Accept": "application/json", "User-Agent": "c8-netopt/1", **auth_headers(provider), **(extra or {})}
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode()
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data, headers, method=method)
    key = api_key(provider)
    try:
        with (opener or urllib.request.build_opener(NoRedirect)).open(request, timeout=provider.get("timeout", 60)) as response:
            raw = response.read(4 << 20)
    except urllib.error.HTTPError as exc:
        detail = exc.read(2000).decode(errors="replace")
        if key:
            detail = detail.replace(key, "***")
        hint = {401: "（Key 无效）", 403: "（无权限）", 404: "（地址或模型不存在）", 429: "（限流或额度不足）"}.get(exc.code, "")
        raise ModelError(f"模型服务返回 HTTP {exc.code}{hint}：{detail[:240]}") from exc
    except (urllib.error.URLError, OSError, HTTPException) as exc:
        raise ModelError(f"无法连接模型服务：{getattr(exc, 'reason', exc)}") from exc
    try:
        return json.loads(raw)
    except ValueError as exc:
        raise ModelError("模型服务返回的不是 JSON，请检查地址和协议是否匹配") from exc


def cache_key(scope):
    return hashlib.sha256(scope.encode()).hexdigest()[:32]


def build_request(provider, system, context, user, max_tokens, scope, schema=None):
    """Return (url, body, extra headers) for one non-streaming completion."""
    protocol = provider["protocol"]
    base = base_url(provider)
    json_mode = provider.get("json_mode") or "prompt"
    effort = provider.get("effort") or ""
    if protocol == "anthropic_messages":
        blocks = [{"type": "text", "text": system}]
        if context:
            blocks.append({"type": "text", "text": context})
        # The stable prefix (instructions + site profile) ends in a cache breakpoint.
        blocks[-1]["cache_control"] = {"type": "ephemeral"}
        body = {"model": provider["model"], "max_tokens": max_tokens, "system": blocks,
                "messages": [{"role": "user", "content": user}]}
        output = {}
        if effort:
            output["effort"] = effort
        if json_mode == "schema" and schema:
            output["format"] = {"type": "json_schema", "schema": schema}
        if output:
            body["output_config"] = output
        extra = {}
        if official_anthropic(provider) and provider.get("fallbacks", True):
            body["fallbacks"] = "default"
            extra["anthropic-beta"] = "server-side-fallback-2026-07-01"
        return base + "/messages", body, extra
    instructions = system + ("\n\n" + context if context else "")
    if protocol == "openai_responses":
        body = {"model": provider["model"], "instructions": instructions,
                "input": [{"role": "user", "content": user}],
                "max_output_tokens": max_tokens, "store": False, "prompt_cache_key": cache_key(scope)}
        if effort:
            body["reasoning"] = {"effort": effort}
        if json_mode == "schema" and schema:
            body["text"] = {"format": {"type": "json_schema", "name": "policy", "schema": schema, "strict": False}}
        elif json_mode == "object":
            body["text"] = {"format": {"type": "json_object"}}
        return base + "/responses", body, {}
    if protocol == "openai_chat_completions":
        body = {"model": provider["model"], "messages": [{"role": "system", "content": instructions},
                                                         {"role": "user", "content": user}],
                provider.get("max_tokens_field") or "max_completion_tokens": max_tokens}
        if effort:
            body["reasoning_effort"] = effort
        if json_mode == "schema" and schema:
            body["response_format"] = {"type": "json_schema", "json_schema": {"name": "policy", "schema": schema}}
        elif json_mode == "object":
            body["response_format"] = {"type": "json_object"}
        return base + "/chat/completions", body, {}
    raise ModelError("不支持的协议 " + str(protocol))


def parse_response(protocol, data):
    """Return (text, usage) from a non-streaming response of any of the three protocols."""
    if not isinstance(data, dict):
        raise ModelError("模型响应格式无效")
    if protocol == "anthropic_messages":
        if data.get("stop_reason") == "refusal":
            raise ModelError("模型拒绝回答：" + str((data.get("stop_details") or {}).get("category")))
        text = "".join(b.get("text", "") for b in data.get("content") or [] if isinstance(b, dict) and b.get("type") == "text")
        usage = data.get("usage") or {}
        tokens = dict(input=usage.get("input_tokens", 0), output=usage.get("output_tokens", 0),
                      cache_read=usage.get("cache_read_input_tokens", 0))
    elif protocol == "openai_responses":
        text = data.get("output_text") or "".join(
            part.get("text", "") for item in data.get("output") or [] if isinstance(item, dict)
            for part in item.get("content") or [] if isinstance(part, dict) and part.get("type") == "output_text")
        usage = data.get("usage") or {}
        tokens = dict(input=usage.get("input_tokens", 0), output=usage.get("output_tokens", 0),
                      cache_read=(usage.get("input_tokens_details") or {}).get("cached_tokens", 0))
    else:
        choices = data.get("choices") or []
        message = choices[0].get("message", {}) if choices and isinstance(choices[0], dict) else {}
        if message.get("refusal"):
            raise ModelError("模型拒绝回答")
        text = message.get("content") or ""
        usage = data.get("usage") or {}
        tokens = dict(input=usage.get("prompt_tokens", 0), output=usage.get("completion_tokens", 0),
                      cache_read=(usage.get("prompt_tokens_details") or {}).get("cached_tokens", 0))
    if not isinstance(text, str) or not text.strip():
        raise ModelError("模型没有返回文本")
    return text, tokens


def complete(provider, system, context, user, max_tokens, scope, schema=None, opener=None):
    url, body, extra = build_request(provider, system, context, user, max_tokens, scope, schema)
    return parse_response(provider["protocol"], http(provider, "POST", url, body, extra, opener))


def list_models(provider, opener=None):
    """One page of the provider's model catalog: [(id, display name)] and a truncated flag."""
    url = provider.get("models_url") or base_url(provider) + "/models"
    data = http(provider, "GET", url, opener=opener)
    rows = data.get("data") if isinstance(data, dict) else None
    if not isinstance(rows, list):
        raise ModelError("该服务没有提供模型列表，请手动填写模型名称")
    seen, items = set(), []
    for row in rows:
        model = row.get("id") if isinstance(row, dict) else None
        if not isinstance(model, str) or not model or len(model) > 200 or model in seen:
            continue
        seen.add(model)
        name = row.get("display_name") if isinstance(row.get("display_name"), str) else model
        items.append((model, name))
        if len(items) >= 300:
            return items, True
    return items, bool(data.get("has_more") or data.get("next_page"))


# ---------------------------------------------------------------- policy output

def extract_json(text):
    """Take the outermost JSON object out of model text, tolerating code fences and stray words."""
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.S)
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("模型输出里没有 JSON 对象")
    value = json.loads(text[start:end + 1])
    if not isinstance(value, dict):
        raise ValueError("模型输出不是 JSON 对象")
    return value


def hours_spec(value):
    match = re.fullmatch(r"([01]\d|2[0-3])-([01]\d|2[0-4])", value or "") if isinstance(value, str) else None
    if not match or int(match[1]) == int(match[2]):
        return None
    return int(match[1]), int(match[2])


def normalize_policy(policy, allowed_codes):
    """Turn model output into a device-acceptable policy, or raise ValueError.

    Codes the device did not send are dropped; a slot left without cells falls back to "unlock".
    """
    if not isinstance(policy, dict):
        raise ValueError("策略不是 JSON 对象")
    ttl = policy.get("ttl_min")
    if type(ttl) is not int:
        raise ValueError("ttl_min 不是整数")
    slots = policy.get("slots")
    if not isinstance(slots, list) or not 1 <= len(slots) <= 24:
        raise ValueError("slots 须为 1~24 段")
    result = dict(ttl_min=max(10, min(1440, ttl)), slots=[])
    for slot in slots:
        if not isinstance(slot, dict) or hours_spec(slot.get("hours")) is None or not isinstance(slot.get("prefer"), list):
            raise ValueError("时段格式无效")
        prefer = [p for p in slot["prefer"] if p == "unlock" or isinstance(p, str) and CODE.fullmatch(p) and p in allowed_codes]
        prefer = list(dict.fromkeys(prefer))[:8] or ["unlock"]
        item = dict(hours=slot["hours"], prefer=prefer)
        if type(slot.get("min_sinr")) is int and -20 <= slot["min_sinr"] <= 40:
            item["min_sinr"] = slot["min_sinr"]
        result["slots"].append(item)
    for key, low, high in (("switch_if_gain_pct", 0, 200), ("min_dwell_min", 10, 720)):
        if type(policy.get(key)) is int:
            result[key] = max(low, min(high, policy[key]))
    explore = policy.get("explore")
    if (isinstance(explore, dict) and explore.get("allowed") is True and explore.get("cell") in allowed_codes
            and hours_spec(explore.get("window"))):
        result["explore"] = dict(allowed=True, cell=explore["cell"], window=explore["window"])
    else:
        result["explore"] = dict(allowed=False)
    explain = policy.get("explain")
    result["explain"] = explain[:300] if isinstance(explain, str) else ""
    return result


def codes_in(state):
    codes = set()
    serving = state.get("serving") or {}
    for item in [serving] + list(state.get("neighbors") or []) + list(state.get("history") or []):
        if isinstance(item, dict) and isinstance(item.get("cell"), str) and CODE.fullmatch(item["cell"]):
            codes.add(item["cell"])
    return codes


def decide_full(provider, state, profile="", scope="decide", opener=None):
    """One policy decision: returns (normalized policy, usage, latency in ms, the model's raw text)."""
    started = time.monotonic()
    context = "站点档案：\n" + profile if profile else ""
    user = "当前状态：\n" + json.dumps(state, ensure_ascii=False, separators=(",", ":"))
    text, usage = complete(provider, SYSTEM, context, user, provider.get("max_tokens", 1024), scope, POLICY_SCHEMA, opener)
    policy = normalize_policy(extract_json(text), codes_in(state))
    return policy, usage, int((time.monotonic() - started) * 1000), text


def decide(provider, state, profile="", scope="decide", opener=None):
    """One policy decision: returns (normalized policy, usage, latency in ms)."""
    return decide_full(provider, state, profile, scope, opener)[:3]
