"""Delivery formats and configuration for SMS forwarding."""
import json
import re
import urllib.parse

DEFAULTS = dict(webhook_on=True, telegram=False, email=False, sms=False, chat="", bot="", host="",
                port=587, tls="starttls", user="", password="", sender="", recipient="", phone="",
                template="{text}\n-- {sender}, {time} ({device})", allow="", deny="", keywords="",
                fmt="json", body="", expect="", headers="", secret="", timeout=10)
SECRETS = {"password", "bot", "secret", "headers"}
CHANNELS = ("webhook", "telegram", "email", "sms")


def settings(cfg):
    return {**DEFAULTS, **cfg.get("forward", {})}


def visible(cfg):
    data = settings(cfg)
    for name in SECRETS:
        data[name + "_set"] = bool(data.pop(name))
    return data


def targets(cfg):
    data = settings(cfg)
    return (["webhook"] if cfg.get("webhook") and data["webhook_on"] else []) + [
        k for k in CHANNELS[1:] if data[k]]


def updated(cfg, changes, endpoint):
    options = settings(cfg)
    if not isinstance(changes, dict) or set(changes) - DEFAULTS.keys() - {"clear"}:
        raise ValueError("转发参数无效")
    clear = changes.get("clear", [])
    if not isinstance(clear, list) or not all(k in SECRETS for k in clear):
        raise ValueError("清除字段无效")
    if endpoint != cfg.get("webhook"):
        options.update(secret="", headers="")
    if changes.get("host", options["host"]) != options["host"] or changes.get("user", options["user"]) != options["user"]:
        options["password"] = ""
    for key, default in DEFAULTS.items():
        val = changes.get(key, options[key])
        if type(val) is not type(default) or isinstance(val, str) and len(val) > 4096:
            raise ValueError("转发设置格式无效")
        options[key] = ("" if key in clear else val or options[key]) if key in SECRETS else val
    d = options
    if d["fmt"] not in ("json", "form", "text") or d["tls"] not in ("starttls", "tls"):
        raise ValueError("传输格式无效")
    if not 1 <= d["timeout"] <= 120 or not 1 <= d["port"] <= 65535:
        raise ValueError("端口或超时时间无效")
    if d["telegram"] and (not re.fullmatch(r"[0-9]{5,20}:[A-Za-z0-9_\-]{20,100}", d["bot"]) or
                           not re.fullmatch(r"(?:-?[0-9]{1,20}|@[A-Za-z0-9_]{5,32})", d["chat"])):
        raise ValueError("请输入有效的 Bot token 和 Chat ID")
    if d["email"] and (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.\-]{0,252}", d["host"]) or
                       not all(re.fullmatch(r"[^\s@<>;,\x00-\x1f]+@[^\s@<>;,\x00-\x1f]+", d[k]) for k in ("sender", "recipient"))):
        raise ValueError("邮件服务器或收发地址无效")
    if d["sms"] and not re.fullmatch(r"\+?[0-9]{3,15}", d["phone"]):
        raise ValueError("收件手机号码无效")
    if d["expect"] and not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}=[^\r\n]{1,128}", d["expect"]):
        raise ValueError("回执条件请使用 字段=值")
    http_headers(d)
    if d["body"] and d["fmt"] == "json":
        try:
            json.loads(d["body"])
        except ValueError:
            raise ValueError("自定义 JSON 正文格式无效") from None
    return options


def http_headers(d):
    headers = {}
    for line in d["headers"].splitlines():
        name, sep, value = line.partition(":")
        if (not re.fullmatch(r"[A-Za-z0-9-]{1,80}", name) or not sep or not value.strip() or
                name.lower() in ("host", "content-length", "transfer-encoding", "connection", "idempotency-key") or
                not re.fullmatch(r"[\x20-\x7e]+", value)):
            raise ValueError("附加请求头无效")
        headers[name] = value.strip()
    return headers


def matches(d, row):
    sender = row.get("number", "")
    def words(value):
        return [s.strip() for s in re.split(r"[,\n]", value) if s.strip()]

    def sender_in(rules):
        return any(sender.startswith(rule[:-1]) if rule.endswith("*") else sender == rule for rule in rules)

    allow, deny, keywords = (words(d[k]) for k in ("allow", "deny", "keywords"))
    return not sender_in(deny) and (not allow or sender_in(allow)) and (
        not keywords or any(k.casefold() in row.get("message", "").casefold() for k in keywords))


def fill(template, fields):
    return re.sub(r"\{(sender|time|text|device|message|sim|kind|secret)\}",
                  lambda m: str(fields.get(m[1], m[0])), template)


def fields_for(d, payload):
    fields = dict(sender=payload.get("number", "C8-660"), time=payload.get("date", ""),
                  text=payload.get("message", "C8-660 转发测试"), device="C8-660", kind=payload["event"],
                  sim={"external":"外置 SIM","internal1":"内置 SIM 1","internal2":"内置 SIM 2"}.get(payload.get("slot"), ""))
    fields["message"] = fill(d["template"], fields)
    fields["secret"] = d["secret"]
    return fields


def request(url, body, headers, timeout, expect):
    import urllib.request
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None
    req = urllib.request.Request(url, body, headers)
    with urllib.request.build_opener(NoRedirect).open(req, timeout=timeout) as response:
        if not 200 <= response.status < 300:
            raise ValueError("接收端未确认")
        if expect:
            key, _, value = expect.partition("=")
            result = json.loads(response.read(65537))
            actual = result.get(key) if isinstance(result, dict) else None
            if actual is None or (json.dumps(actual) if not isinstance(actual, str) else actual) != value:
                raise ValueError("接收端回执不符")


def send_http(target, cfg, d, payload, token, fields):
    if target == "telegram":
        body = json.dumps({"chat_id":d["chat"], "text":fields["message"][:4096]}, ensure_ascii=False).encode()
        return request("https://api.telegram.org/bot"+d["bot"]+"/sendMessage", body,
                       {"Content-Type":"application/json"}, d["timeout"], "ok=true")
    fmt, template = d["fmt"], d["body"]
    if fmt == "json":
        if template:
            escaped = {k:json.dumps(str(v), ensure_ascii=False)[1:-1] for k,v in fields.items()}
            body = fill(template, escaped)
            json.loads(body)
        else:
            body = json.dumps({**payload, **{k:v for k,v in fields.items() if k != "secret"}} if "forward" in cfg else payload,
                              ensure_ascii=False)
    elif fmt == "form":
        body = (fill(template, {k:urllib.parse.quote_plus(str(v)) for k,v in fields.items()}) if template else
                urllib.parse.urlencode({k:v for k,v in fields.items() if k != "secret"}))
    else:
        body = fill(template, fields) if template else fields["message"]
    content_type = dict(json="application/json", form="application/x-www-form-urlencoded", text="text/plain; charset=utf-8")[fmt]
    return request(cfg["webhook"], body.encode(), {"Content-Type":content_type, "Idempotency-Key":token,
                   **http_headers(d)}, d["timeout"], d["expect"])


def send_email(d, text):
    import smtplib
    import ssl
    from email.message import EmailMessage
    msg = EmailMessage()
    msg["From"], msg["To"], msg["Subject"] = d["sender"], d["recipient"], "C8-660 短信转发"
    msg.set_content(text)
    ctx = ssl.create_default_context()
    client = (smtplib.SMTP_SSL(d["host"], d["port"], timeout=d["timeout"], context=ctx) if d["tls"] == "tls"
              else smtplib.SMTP(d["host"], d["port"], timeout=d["timeout"]))
    with client:
        if d["tls"] == "starttls":
            client.starttls(context=ctx)
        if d["user"]:
            client.login(d["user"], d["password"])
        client.send_message(msg)
