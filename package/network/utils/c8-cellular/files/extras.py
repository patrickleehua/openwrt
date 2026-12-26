#!/usr/bin/python3
"""C8-660 data accounting, IPv4 uplink tracking, SMS and redacted reports."""
import calendar
import contextlib
import copy
import datetime
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import tempfile
import time
import urllib.parse
import threading
import pressure
from pathlib import Path

import serial
import cellular
import forwarding


RUN = cellular.RUN
STORE = Path("/etc/c8-cellular")
BOOT = Path("/proc/sys/kernel/random/boot_id")
NET = Path("/sys/class/net")
SLOTS = ("external", "internal1", "internal2")
# Counters and the notification queue live in RAM; flash gets one checkpoint a day and one on stop.
PERSIST_SECONDS = 86400
DEFAULTS = dict(failover=False, probe="1.1.1.1", notify_enabled=False, notify_network=False,
                notify_quota=False, webhook="")


def read(path, fallback):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return fallback


def put(path, obj):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        try:
            json.dump(obj, tmp, ensure_ascii=False)
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


@contextlib.contextmanager
def lock(name):
    RUN.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (RUN / name).open("a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def checked(*args, timeout=8):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, errors="replace")
    if result.returncode:
        raise ValueError(f"{args[0]} 操作失败 ({result.returncode})")
    return result.stdout.strip()


def interface(name):
    try:
        return json.loads(checked("ubus", "call", "network.interface." + name, "status"))
    except (ValueError, OSError, subprocess.SubprocessError):
        return {}


def valid_dev(name):
    return isinstance(name, str) and bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,14}", name))


def ipv4_link(name):
    base = interface(name)
    for info in (base, interface(name + "_4") if base.get("up") else {}):
        dev = info.get("l3_device", "")
        if not info.get("up") or not valid_dev(dev):
            continue
        for route in info.get("route", []):
            if route.get("target") != "0.0.0.0" or route.get("mask") != 0:
                continue
            try:
                gateway = str(ipaddress.IPv4Address(route.get("nexthop", "0.0.0.0")))
            except ValueError:
                continue
            return {"up": True, "device": dev, "gateway": gateway}
    dev = base.get("l3_device", "")
    return {"up": False, "device": dev if valid_dev(dev) else ""}


def billing_date(today, day):
    return today.replace(day=min(day, calendar.monthrange(today.year, today.month)[1]))


def cycle_start(today, day):
    if today < billing_date(today, day):
        today = today.replace(day=1) - datetime.timedelta(days=1)
    return billing_date(today, day)


def counted(pair, mode):
    return pair[mode] if mode in ("rx", "tx") else pair["rx"] + pair["tx"]


def account(ledger, dev, slot, boot, today, quota, cycle_day, daily_quota=0, mode="total"):
    days = ledger.setdefault("days", {})
    start = cycle_start(today, cycle_day)
    until = billing_date(start.replace(day=28) + datetime.timedelta(days=4), cycle_day)
    start_key = start.isoformat()
    date_key = today.isoformat()
    if valid_dev(dev):
        try:
            path = NET / dev
            pair = [int((path / "statistics" / (key + "_bytes")).read_text()) for key in ("rx", "tx")]
            device_id = [boot, dev, int((path / "ifindex").read_text())]
        except (ValueError, OSError):
            pair = None
        if pair is not None:
            previous = ledger.get("sample", {})
            last = previous.get("pair", pair)
            if previous.get("device") != device_id:
                # New boot or new netdev starts its counters at zero.
                last = [0, 0] if previous else pair
            key = slot if slot in SLOTS and previous.get("slot", slot) == slot else "unknown"
            bucket = days.setdefault(date_key, {}).setdefault(key, {"rx": 0, "tx": 0})
            for i, field in enumerate(("rx", "tx")):
                bucket[field] += pair[i] - last[i] if pair[i] >= last[i] else pair[i]
            ledger["sample"] = dict(device=device_id, pair=pair, slot=slot)
    cutoff = (today - datetime.timedelta(days=95)).isoformat()
    for date in list(days):
        if date < cutoff:
            del days[date]
    summary = dict(rx=0, tx=0, cycle_start=start_key, cycle_end=until.isoformat(), cycle_day=cycle_day, daily={},
                   by_slot={}, cycles={}, quota_mib=quota, daily_quota_mib=daily_quota, date=date_key)
    for date, slots in sorted(days.items()):
        if date < start_key:
            cycle = cycle_start(datetime.date.fromisoformat(date), cycle_day).isoformat()
            history = summary["cycles"].setdefault(cycle, {"rx": 0, "tx": 0})
            for pair in slots.values():
                for direction in ("rx", "tx"):
                    history[direction] += pair[direction]
        if not start_key <= date <= date_key:
            continue
        daily = summary["daily"][date] = {"rx": 0, "tx": 0}
        for key, pair in slots.items():
            per_slot = summary["by_slot"].setdefault(key, {"rx": 0, "tx": 0})
            for field in ("rx", "tx"):
                daily[field] += pair[field]
                per_slot[field] += pair[field]
                summary[field] += pair[field]
    corrections = ledger.setdefault("adjustments", {})
    for key in list(corrections):
        if key.split("/", 1)[0] < cutoff:
            del corrections[key]
    summary["mode"] = mode
    recent = {}
    begin = max(min(days, default=date_key), (today - datetime.timedelta(days=30)).isoformat())
    date = today
    while date.isoformat() >= begin:
        key = date.isoformat()
        buckets = days.get(key, {}).values()
        recent[key] = {field: sum(pair[field] for pair in buckets) for field in ("rx", "tx")}
        date -= datetime.timedelta(days=1)
    summary["recent_days"] = recent
    summary["days_left"] = (until - today).days
    summary["adjustment"] = corrections.get(f"{start_key}/{cycle_day}/{mode}", 0)
    summary["used"] = max(0, counted(summary, mode) + summary["adjustment"])
    summary["cycle_used"] = {key: max(0, counted(pair, mode) + corrections.get(f"{key}/{cycle_day}/{mode}", 0))
                             for key, pair in summary["cycles"].items()}
    summary["exceeded"] = bool(quota and summary["used"] >= quota * 1048576)
    summary["today"] = summary["daily"].get(date_key, {"rx": 0, "tx": 0})
    summary["daily_used"] = counted(summary["today"], mode)
    summary["daily_exceeded"] = bool(daily_quota and summary["daily_used"] >= daily_quota * 1048576)
    return summary


def config():
    return {**DEFAULTS, **read(STORE / "settings.json", {})}


def public(cfg):
    keys = ("failover", "probe", "notify_enabled", "notify_network", "notify_quota")
    return {k: cfg[k] for k in keys} | {"webhook_configured": bool(cfg["webhook"]),
            "forward_channels": {k:forwarding.settings(cfg)[k] for k in ("telegram","email","sms","webhook_on")}}


def require_switches(a, keys):
    if any(type(a.get(key)) is not bool for key in keys):
        raise ValueError("开关值无效")


def save(a, failover=True, notifications=True):
    with lock("settings.lock"):
        cfg = config()
        if failover:
            require_switches(a, ("failover",))
            probe = ipaddress.IPv4Address(a["probe"])
            if probe.is_multicast or probe.is_unspecified or probe.is_loopback or probe.is_reserved:
                raise ValueError("探测地址无效")
            cfg.update(failover=a["failover"], probe=str(probe))
        if notifications:
            update_notifications(cfg, a)
        put(STORE / "settings.json", cfg)
        return public(cfg) | ({"forward":forwarding.visible(cfg)} if "forward" in a else {})


def update_notifications(cfg, a):
    require_switches(a, ("notify_enabled", "notify_network", "notify_quota", "clear_webhook"))
    previous = (cfg["notify_enabled"], cfg["webhook"])
    webhook = a["webhook"] or cfg["webhook"]
    if a["clear_webhook"]:
        webhook = ""
    if webhook:
        url = urllib.parse.urlsplit(webhook)
        if (len(webhook) > 2048 or any(ord(c) < 33 or ord(c) > 126 for c in webhook)
                or url.scheme != "https" or not url.hostname or url.username or url.password or url.fragment):
            raise ValueError("请输入完整 HTTPS 地址")
        _ = url.port
    if "forward" in a:
        options = forwarding.updated(cfg, a["forward"], webhook)
        if options != forwarding.settings(cfg):
            cfg["generation"] = secrets.token_hex(12)
        cfg["forward"] = options
    if a["notify_enabled"] and not forwarding.targets({**cfg, "webhook": webhook}):
        raise ValueError("启用转发需要配置至少一个渠道")
    if (a["notify_network"] or a["notify_quota"]) and not webhook:
        raise ValueError("启用通知需要 HTTPS 地址")
    for name in ("network", "quota"):
        option = "notify_" + name
        if cfg[option] != a[option] or cfg["webhook"] != webhook:
            cfg[name + "_epoch"] = secrets.token_hex(12)
        cfg[option] = a[option]
    cfg.update(notify_enabled=a["notify_enabled"], webhook=webhook)
    if previous != (cfg["notify_enabled"], webhook):
        cfg["generation"] = secrets.token_hex(12)


def test_notifications():
    """Exercise the configured receiver without exposing SMS contents."""
    with lock("settings.lock"):
        webhook = config()["webhook"]
    if not webhook:
        raise ValueError("请先保存 HTTPS Webhook 地址")
    token = secrets.token_hex(16)
    deliver_webhook(webhook, {"event": "test", "id": token, "time": int(time.time())}, token)
    return {"ok": True, "message": "测试通知已送达接收端"}


def traffic_plan():
    def number(key, minimum, maximum, default):
        try:
            return cellular.integer(int(cellular.cfg("main." + key, str(default))), minimum, maximum)
        except ValueError:
            return default

    return dict(name=cellular.cfg("main.plan_name"),
                daily_quota_mib=number("daily_quota_mib", 0, 2147483647, 0),
                quota_mib=number("quota_mib", 0, 2147483647, 0),
                cycle_day=number("cycle_day", 1, 31, 1), **traffic_policy())


def save_traffic_plan(a):
    name = a.get("name")
    if not isinstance(name, str) or len(name.strip()) > 48 or (name and not name.isprintable()):
        raise ValueError("套餐名称须为 48 个以内的可显示字符")
    plan = dict(name=name.strip(), daily_quota_mib=cellular.integer(a["daily_quota_mib"], 0, 2147483647),
                quota_mib=cellular.integer(a["quota_mib"], 0, 2147483647),
                cycle_day=cellular.integer(a["cycle_day"], 1, 31))
    with cellular.locked():
        if cellular.load_trial():
            raise ValueError("正在验证拨号配置，请稍后保存流量套餐")
        cellular.commit_settings({"main.plan_name": plan["name"], "main.daily_quota_mib": plan["daily_quota_mib"],
                                  "main.quota_mib": plan["quota_mib"], "main.cycle_day": plan["cycle_day"]})
    return {"plan": plan}


def traffic_policy():
    return {"mode": "total", "warn": 90, "daily_cut": False, "cycle_cut": False,
            **read(STORE / "traffic-policy.json", {})}


def save_traffic_policy(a):
    require_switches(a, ("daily_cut", "cycle_cut"))
    if a["mode"] not in ("total", "rx", "tx"):
        raise ValueError("请选择有效的计量方向")
    policy = dict(mode=a["mode"], warn=cellular.integer(a["warn"], 1, 100),
                  daily_cut=a["daily_cut"], cycle_cut=a["cycle_cut"])
    with lock("usage.lock"):
        put(STORE / "traffic-policy.json", policy)
    return policy


def load_ledger():
    ledger = read(RUN / "usage-ledger", None)
    return ledger if ledger is not None else read(STORE / "usage.json", {})


def sample_usage(ledger, dev, plan):
    snap = cellular.read_json("status")
    slot = snap.get("active") if abs(time.time()-snap.get("observed", 0)) < 90 else None
    usage = account(ledger, dev, slot, BOOT.read_text().strip(), datetime.date.today(),
                    plan["quota_mib"], plan["cycle_day"], plan["daily_quota_mib"], plan["mode"])
    usage["warn"] = plan.get("warn", 90)
    return usage


def edit_usage(a):
    with lock("usage.lock"):
        plan = traffic_plan()
        ledger = load_ledger()
        usage = sample_usage(ledger, ipv4_link("cellular")["device"], plan)
        if a["operation"] == "clear":
            ledger.pop("days", None)
            ledger.pop("adjustments", None)
            ledger.pop("warned", None)
            ledger.pop("daily_warned", None)
        elif a["operation"] == "calibrate":
            if a["cycle"] != usage["cycle_start"] or a["mode"] != plan["mode"]:
                raise ValueError("账期或计量方向已变更，请刷新页面")
            if not re.fullmatch(r"[0-9]{1,16}", a["bytes"]):
                raise ValueError("请输入有效的用量")
            amount = cellular.integer(int(a["bytes"]), 0, 1000000 * 2**30)
            key = f'{usage["cycle_start"]}/{plan["cycle_day"]}/{plan["mode"]}'
            ledger["adjustments"][key] = amount - counted(usage, plan["mode"])
        else:
            raise ValueError("未知流量操作")
        put(STORE / "usage.json", ledger)
        put(RUN / "usage-ledger", ledger)
        return {"usage": sample_usage(ledger, "", plan)}


def fingerprint(slot, msg):
    content = json.dumps([slot, msg], ensure_ascii=False, sort_keys=True).encode()
    return hashlib.sha256(content).hexdigest()


def identity():
    slot = cellular.active_slot()
    if slot not in SLOTS:
        raise ValueError("当前卡槽未确认")
    ids = cellular.query("AT+QCCID", "+QCCID:")
    if len(ids) != 1 or not re.fullmatch(r"[0-9]{18,22}F?", ids[0], re.I):
        raise ValueError("无法确认当前 SIM，请稍后重试")
    return slot, hashlib.sha256(ids[0].upper().encode()).hexdigest()


def merge_parts(rows, sim):
    groups = {}
    for row in rows:
        if row["total"] > 1 and row["reference"] is not None and not row["error"]:
            key = (row["number"], row["reference"], row["total"])
            groups.setdefault(key, []).append(row)
    merged, consumed = [], set()
    for (_, _, total), parts in groups.items():
        parts.sort(key=lambda p: p["part"])
        # Reused reference numbers or missing segments are ambiguous. Keep originals.
        if [p["part"] for p in parts] != list(range(1, total+1)):
            continue
        try:
            times = [datetime.datetime.fromisoformat(p["date"].replace("Z", "+00:00")) for p in parts]
        except ValueError:
            continue
        if max(times)-min(times) > datetime.timedelta(hours=24):
            continue
        joined = dict(parts[0], message="".join(p["message"] for p in parts),
                      indices=[p["index"] for p in parts], assembled=True)
        joined["token"] = fingerprint(sim, [p["token"] for p in parts])
        consumed.update(joined["indices"])
        merged.append(joined)
    return sorted([r for r in rows if r["index"] not in consumed] + merged, key=lambda r: r["index"])


def inbox():
    slot, sim = identity()
    result = json.loads(checked("sms_tool", "-d", cellular.port(), "-f", "%Y-%m-%dT%H:%M:%SZ", "-j", "recv", timeout=18))
    if not isinstance(result.get("msg"), list):
        raise ValueError("收件箱格式无效")
    rows = []
    for raw in result["msg"]:
        msg = dict(index=int(raw["index"]), number=raw.get("sender", ""), date=raw.get("timestamp", ""),
                   message=raw.get("content", ""), part=raw.get("part", 1), total=raw.get("total", 1),
                   reference=raw.get("reference"), error=raw.get("error"))
        msg["token"] = fingerprint((slot, sim), msg)
        rows.append(msg)
    return slot, sim, merge_parts(rows, sim)


def archive_sms(slot, sim, received=(), sent=None):
    path = STORE / "sms-pool.json"
    key = slot + "." + sim
    with lock("sms-pool.lock"):
        pool = read(path, {})
        current = pool.pop(key, {})
        previous = current.copy()
        for row in received:
            current[row["token"]] = row
        if sent:
            current[sent["token"]] = sent
        current = dict(sorted(current.items(), key=lambda entry: entry[1]["date"])[-300:])
        pool[key] = current
        if current != previous:
            put(path, dict(list(pool.items())[-8:]))
        return list(current.values())


def sms_archives(mailbox):
    pool = read(STORE / "sms-pool.json", {})
    boxes = []
    for key, records in pool.items():
        slot, _, sim = key.partition(".")
        if slot not in SLOTS or not records:
            continue
        token = fingerprint(slot, sim)
        if mailbox == token:
            return {"messages": [dict(row, local_only=True) for row in records.values()]}
        boxes.append({"slot": slot, "mailbox": token, "count": len(records),
                      "latest": max(row["date"] for row in records.values())})
    if mailbox:
        raise ValueError("归档已变化，请重新选择")
    return {"archives": sorted(boxes, key=lambda box: box["latest"], reverse=True)}


def remove_sms_archive(slot, sim, tokens=None):
    path = STORE / "sms-pool.json"
    with lock("sms-pool.lock"):
        pool = read(path, {})
        key = slot + "." + sim
        current = pool.get(key)
        if current is not None:
            if tokens is None:
                del pool[key]
            else:
                for token in tokens:
                    current.pop(token, None)
            put(path, pool)
    return {"ok": True}


def delete_messages(items, slot, sim, rows):
    if not isinstance(items, list) or not 1 <= len(items) <= 1024:
        raise ValueError("请选择要删除的短信，一次最多 1024 条")
    current = {row["index"]: row for row in rows}
    parts = {}
    remaining = {}
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("短信选择无效")
        index = item.get("index")
        row = current.get(index) if type(index) is int and 0 <= index <= 65535 else None
        if not row or row["token"] != item.get("token") or index in remaining:
            raise ValueError("卡槽或短信已变化，请刷新收件箱")
        indices = row.get("indices", [index])
        remaining[index] = len(indices)
        for part in indices:
            if part in parts:
                raise ValueError("短信分段重复，请刷新收件箱")
            parts[part] = index
    port = cellular.port()
    deleted = []
    try:
        # A compacting store leaves lower indices valid when deleting in descending order.
        for part in sorted(parts, reverse=True):
            if identity() != (slot, sim):
                raise ValueError("SIM 已更换")
            checked("sms_tool", "-d", port, "delete", str(part))
            index = parts[part]
            remaining[index] -= 1
            if remaining[index] == 0:
                deleted.append(current[index]["token"])
    except (ValueError, OSError, subprocess.SubprocessError):
        return {"deleted": deleted, "warning": "操作已停止，部分分段可能已删除。请以刷新后的收件箱为准。"}
    return {"deleted": deleted, "ok": True}


def sms_pdus(number, message, reference):
    if not isinstance(number, str) or not re.fullmatch(r"\+?[0-9]{3,15}", number):
        raise ValueError("收件号码无效")
    if not isinstance(message, str) or not message.strip() or len(message) > 500:
        raise ValueError("请输入 1 至 500 个字符")
    digits = number.lstrip("+")
    padded = digits + ("F" if len(digits) % 2 else "")
    recipient = bytes([len(digits), 0x91 if number.startswith("+") else 0x81])
    recipient += bytes.fromhex("".join(padded[i+1] + padded[i] for i in range(0, len(padded), 2)))
    encoded = message.encode("utf-16-be")
    if len(encoded) <= 140:
        parts = [encoded]
    else:
        parts = [bytearray()]
        for char in message:
            data = char.encode("utf-16-be")
            if len(parts[-1]) + len(data) > 134:
                parts.append(bytearray())
            parts[-1].extend(data)
    for index, part in enumerate(parts, 1):
        header = bytes([5, 0, 3, reference, len(parts), index]) if len(parts) > 1 else b""
        data = header + part
        yield bytes([0, 0x41 if header else 1, 0]) + recipient + bytes([0, 8, len(data)]) + data


def await_response(tty, prompt=False, timeout=4):
    deadline = time.monotonic() + timeout
    data = bytearray()
    while time.monotonic() < deadline and len(data) < 8192:
        data.extend(tty.read(max(1, min(512, tty.in_waiting))))
        if re.search(rb"(?:^|[\r\n])(?:ERROR|\+CM[ES] ERROR:[^\n]*)[\r\n]", data):
            raise ValueError("模组拒绝本次短信操作")
        if prompt and re.search(rb"(?:^|[\r\n])> ?", data):
            return
        if not prompt and b"\r\nOK\r\n" in data:
            return data
    raise TimeoutError("等待模组确认超时")


def remember_job(job):
    with lock("sms-job.lock"):
        jobs = read(RUN / "sms-jobs", {})
        jobs[job["id"]] = job.copy()
        put(RUN / "sms-jobs", dict(list(jobs.items())[-128:]))


def submit(a, expected_sim=None):
    name = a["request_id"]
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", name):
        raise ValueError("提交编号无效")
    pdus = list(sms_pdus(a["number"], a["message"], secrets.randbelow(256)))
    with lock("sms-job.lock"):
        jobs = read(RUN / "sms-jobs", {})
        if name in jobs:
            return {"job": jobs[name]}
        if any(j["state"] in ("queued", "sending") and time.time()-j["when"] < 600 for j in jobs.values()):
            raise ValueError("已有短信正在发送")
        with cellular.locked():
            sim = identity()
            if expected_sim and tuple(sim) != tuple(expected_sim):
                raise ValueError("等待接收短信的 SIM 卡恢复")
        job = dict(id=name, state="queued", sent=0, total=len(pdus), when=int(time.time()))
        jobs[name] = job
        put(RUN / "sms-jobs", dict(list(jobs.items())[-128:]))
        try:
            proc = subprocess.Popen([sys.executable, __file__, "sms-worker"], stdin=subprocess.PIPE,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            proc.stdin.write(json.dumps([sim, job, [p.hex() for p in pdus], a["number"], a["message"]]).encode())
            proc.stdin.close()
        except OSError:
            job.update(state="failed", error="未能启动发送任务")
            jobs[name] = job
            put(RUN / "sms-jobs", jobs)
        return {"job": job}


def send_worker(sim, job, pdus, number=None, message=None):
    submitted = False
    try:
        with cellular.locked(blocking=True):
            if identity() != tuple(sim):
                raise ValueError("SIM 已切换")
            with serial.Serial(cellular.port(), 115200, timeout=.25, write_timeout=2) as tty:
                tty.reset_input_buffer()
                tty.write(b"AT+CMGF=0\r")
                await_response(tty)
                for pdu in pdus:
                    job.update(state="sending", when=int(time.time()))
                    remember_job(job)
                    tty.write(f"AT+CMGS={len(pdu)//2-1}\r".encode("ascii"))
                    await_response(tty, prompt=True)
                    submitted = True
                    tty.write(pdu.upper().encode("ascii") + b"\x1a")
                    if b"+CMGS:" not in await_response(tty, timeout=60):
                        raise TimeoutError("未收到发送回执")
                    submitted = False
                    job["sent"] += 1
                    remember_job(job)
                job["state"] = "sent"
    except (OSError, ValueError):
        job.update(state="uncertain" if submitted else "failed", error="短信未获完整确认，请检查已提交分段数")
    if job["state"] == "sent" and number is not None:
        try:
            archive_sms(*sim, sent=dict(token=job["id"], number=number, message=message,
                        date=datetime.datetime.now(datetime.timezone.utc).isoformat(), direction="sent"))
        except (OSError, ValueError):
            job["error"] = "短信已发出，本地历史写入失败"
    remember_job(job)


def post(url, payload, token):
    import urllib.request
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None
    req = urllib.request.Request(url, json.dumps(payload, ensure_ascii=False).encode(),
                                 {"Content-Type": "application/json", "Idempotency-Key": token})
    with urllib.request.build_opener(NoRedirect).open(req, timeout=4) as response:
        if not 200 <= response.status < 300:
            raise ValueError("接收端未确认")


def delivery_log(event, target, result):
    with lock("delivery-log.lock"):
        path = RUN / "delivery-log"
        entries = read(path, [])
        entries.append(dict(time=int(time.time()), event=event, target=target, result=result))
        put(path, entries[-100:])


def deliver_webhook(url, payload, token):
    result = "已送达"
    try:
        post(url, payload, token)
    except (ValueError, OSError, TimeoutError):
        result = "投递失败"
        raise
    finally:
        delivery_log(payload["event"], "webhook", result)


def forward_delivery(target, cfg, payload, expected_sim):
    options = forwarding.settings(cfg)
    fields = forwarding.fields_for(options, payload)
    token = payload["id"]
    if target == "sms":
        marker = "[C8] "
        if payload.get("number", "").lstrip("+") == options["phone"].lstrip("+") or payload.get("message", "").startswith(marker):
            return "已过滤"
        message = (marker + fields["message"]).encode("utf-16-be")[:140].decode("utf-16-be", errors="ignore")
        job = submit(dict(request_id=fingerprint(token, cfg.get("generation", "")), number=options["phone"],
                          message=message), expected_sim)["job"]
        return {"sent":"已送达", "failed":"发送失败", "uncertain":"回执未知"}.get(job["state"])
    if target == "email":
        forwarding.send_email(options, fields["message"])
    else:
        forwarding.send_http(target, cfg, options, payload, token, fields)
    return "已送达"


def forward_step(cfg, item, checkpoint=None):
    now = int(time.time())
    for target, attempt in list(item["targets"].items()):
        if now < attempt.get("after", 0):
            continue
        if target == "sms":
            # A lost RAM job after reboot cannot prove whether a paid message was submitted.
            boot = BOOT.read_text().strip()
            if attempt.get("boot", boot) != boot:
                delivery_log(item["payload"]["event"], target, "重启后回执未知")
                del item["targets"][target]
                if checkpoint:
                    checkpoint()
                continue
            if "boot" not in attempt:
                attempt["boot"] = boot
                if checkpoint:
                    checkpoint()
        try:
            result = forward_delivery(target, cfg, item["payload"], item.get("sim"))
        except (OSError, ValueError, subprocess.SubprocessError):
            count = attempt.get("count", 0) + 1
            if count < 10:
                attempt.update(count=count, after=now+min(3600, 30*2**(count-1)))
                result = "等待重试"
            else:
                result = "投递失败"
        if result is None:
            continue
        if result != "等待重试":
            del item["targets"][target]
        delivery_log(item["payload"]["event"], target, result)
        if checkpoint:
            checkpoint()


def collect_forward_rows(cfg, state, slot, sim, rows):
    key = slot + "." + sim
    known = state["slots"].get(key)
    tokens = [row["token"] for row in rows]
    if known is None:
        state["slots"][key] = tokens
        put(STORE / "notification.json", state)
        return "已记录当前卡槽的已有短信"
    previous = copy.deepcopy(state)
    pending = state.setdefault("pending", [])
    seen = set(known)
    for row in rows:
        if row["token"] in seen or row["error"] or (row["total"] > 1 and not row.get("assembled")):
            continue
        if not forwarding.matches(forwarding.settings(cfg), row):
            delivery_log("sms", "rules", "已过滤")
        elif len(pending) >= 100:
            break
        else:
            payload = {"event":"sms", "id":row["token"], "slot":slot,
                       **{k:row[k] for k in ("number", "date", "message", "part", "total")}}
            pending.append(dict(payload=payload, sim=[slot, sim], targets={k:{} for k in forwarding.targets(cfg)}))
        seen.add(row["token"])
    state["slots"][key] = [t for t in tokens if t in seen]
    if state != previous:
        put(STORE / "notification.json", state)
    return "等待新短信"


def notify(cfg, state):
    generation = cfg.get("generation")
    if not cfg["notify_enabled"]:
        return {"enabled": False, "configured": bool(forwarding.targets(cfg))}
    if not state.get("slots") or state.get("generation") != generation:
        state.clear()
        state.update(generation=generation, slots={})
    try:
        with cellular.locked():
            mailbox = inbox()
        last_result = collect_forward_rows(cfg, state, *mailbox)
    except (OSError, ValueError, subprocess.SubprocessError):
        last_result = "等待收件箱可读"
    pending = state.setdefault("pending", [])
    pending[:] = [item for item in pending if item["targets"]]
    now = int(time.time())
    for item in pending:
        if not any(x.get("after", 0) <= now for x in item["targets"].values()):
            continue
        actual = config()
        if not actual["notify_enabled"] or actual.get("generation") != generation:
            break
        forward_step(actual, item, lambda: put(STORE / "notification.json", state))
        if not item["targets"]:
            pending.remove(item)
            put(STORE / "notification.json", state)
        break
    return {"enabled":True, "configured":True, "pending_sms":len(pending),
            "last_result":"等待投递" if pending else last_result}


def queue_forward_test():
    with lock("forward-tests.lock"):
        cfg = config()
        channels = forwarding.targets(cfg)
        if not channels:
            raise ValueError("请先保存转发渠道")
        if read(RUN / "forward-test", {}):
            raise ValueError("已有测试等待投递")
        payload = dict(event="test", id=secrets.token_hex(16), date=datetime.datetime.now().isoformat(timespec="seconds"))
        put(RUN / "forward-test", dict(generation=cfg.get("generation"), payload=payload, targets={k:{} for k in channels}))
    return {"ok":True, "message":"测试已排队，请查看各渠道的投递日志"}


def forward_test_tick():
    path = RUN / "forward-test"
    item = read(path, {})
    if not item:
        return
    cfg = config()
    if item.get("generation") == cfg.get("generation"):
        forward_step(cfg, item, lambda: put(path, item))
    else:
        item["targets"].clear()
    if not item["targets"]:
        path.unlink(missing_ok=True)


# Rules are below administrator policy rules and above Linux's default main lookup.
# The first rule preserves LAN/VPN/connected routes; only the default is overridden.
TABLE = "20660"
PROTO = "197"
RULES = [("32762", "lookup", "main", "suppress_prefixlength", "0"),
         ("32763", "lookup", TABLE)]


def remove_override():
    for rule in reversed(RULES):
        subprocess.run(["ip", "-4", "rule", "del", "pref", *rule, "protocol", PROTO], capture_output=True)
    subprocess.run(["ip", "-4", "route", "flush", "table", TABLE, "proto", PROTO], capture_output=True)


def override(link):
    rules = json.loads(checked("ip", "-N", "-j", "-4", "rule", "show"))
    for row in rules:
        if str(row.get("priority")) in (RULES[0][0], RULES[1][0]) and str(row.get("protocol")) != PROTO:
            raise ValueError("策略路由优先级已占用")
    result = subprocess.run(["ip", "-N", "-j", "-4", "route", "show", "table", TABLE],
                            capture_output=True, text=True)
    # An empty/uninstantiated FIB table returns ENOENT on recent iproute2.
    if result.returncode and "FIB table does not exist" not in result.stderr:
        raise ValueError("无法检查故障切换路由表")
    routes = json.loads(result.stdout or "[]") if not result.returncode else []
    if any(str(r.get("protocol")) != PROTO for r in routes):
        raise ValueError("故障切换路由表已占用")
    dst = ["default"]
    if link["gateway"] != "0.0.0.0":
        dst.extend(["via", link["gateway"], "dev", link["device"], "onlink"])
    else:
        dst.extend(["dev", link["device"]])
    checked("ip", "-4", "route", "replace", *dst, "proto", PROTO, "table", TABLE)
    try:
        for rule in RULES:
            if not any(str(row.get("priority")) == rule[0] for row in rules):
                checked("ip", "-4", "rule", "add", "pref", *rule, "protocol", PROTO)
    except (ValueError, OSError, subprocess.SubprocessError):
        remove_override()
        raise


def wan_tick(cfg, state, links):
    enabled = cfg["failover"]
    changed = (enabled, cfg["probe"]) != tuple(state.get("policy", ()))
    if changed:
        remove_override()
        state.clear()
        state["policy"] = [enabled, cfg["probe"]]
    health = {}
    for name, link in links.items():
        healthy = None
        if enabled:
            previous = state.setdefault(name, {})
            reachable = False
            if link["up"]:
                reachable = subprocess.run(["ping", "-I", link["device"], "-c", "1", "-W", "2", cfg["probe"]],
                                           capture_output=True, timeout=4).returncode == 0
            if previous.get("dev") != link["device"]:
                previous.clear()
                previous["dev"] = link["device"]
            previous["good"] = previous.get("good", 0) + 1 if reachable else 0
            previous["bad"] = 0 if reachable else previous.get("bad", 0) + 1
            if not link["up"] or previous["bad"] >= 3:
                previous["healthy"] = False
            elif previous["good"] >= 2:
                previous["healthy"] = True
            healthy = previous.get("healthy")
        health[name] = {"up": link["up"], "device": link["device"], "healthy": healthy}
    if enabled:
        # Read main independently of our policy rule so recovery restores the
        # route priority selected in Network, for either WAN or cellular.
        routes = json.loads(checked("ip", "-j", "-4", "route", "show", "table", "main", "default"))
        preferred = min(routes, key=lambda row: row.get("metric", 0), default={}).get("dev")
        primary = next((name for name, link in links.items() if link["device"] == preferred), None)
        target = None
        if primary and health[primary]["healthy"] is False:
            target = next((name for name in links if name != primary and health[name]["healthy"] is True), None)
        if target:
            override(links[target])
        elif state.get("override"):
            remove_override()
        state["override"] = target
    result = subprocess.run(["ip", "-j", "-4", "route", "get", cfg["probe"]], capture_output=True, text=True)
    route = json.loads(result.stdout or "[]") if result.returncode == 0 else []
    dev = route[0].get("dev") if route else None
    active = next((name for name, link in links.items() if link["up"] and dev == link["device"]), None)
    return {"enabled": enabled, "active": active, "health": health, "family": "ipv4"}


def latest_job():
    jobs = read(RUN / "sms-jobs", {})
    if not jobs:
        return {}
    job = next(reversed(jobs.values()))
    if job["state"] in ("sending", "queued") and time.time()-job["when"] >= 600:
        return {**job, "state": "uncertain", "error": "任务状态过期，请检查手机收件记录"}
    return job


def connectivity(links, health):
    """Return unknown when netifd itself cannot be queried."""
    try:
        interfaces = json.loads(checked("ubus", "call", "network.interface", "dump"))["interface"]
    except (KeyError, ValueError, OSError, subprocess.SubprocessError):
        return None
    for name, link in links.items():
        if link["up"] and health.get(name, {}).get("healthy") is not False:
            return True
    for info in interfaces:
        if not info.get("up") or info.get("interface") not in ("wan", "wan6", "wan_6", "cellular", "cellular_6"):
            continue
        for route in info.get("route", []):
            if route.get("target") in ("::", "::0") and route.get("mask") == 0:
                return True
    return False


def checkpoint(path, value, saved):
    """Write value to flash only when it differs from the last saved copy."""
    if value == saved:
        return saved
    put(path, value)
    return copy.deepcopy(value)


def event_tick(cfg, state, runtime, connected, usage, now):
    """Record transitions in RAM before network access; do not enqueue mailbox content."""
    queue = state.setdefault("queue", [])
    dirty = False
    for name in ("network", "quota"):
        epoch = cfg.get(name + "_epoch")
        if epoch != state.get(name + "_epoch"):
            queue[:] = [ev for ev in queue if ev["category"] != name]
            state[name + "_epoch"] = epoch
            state.pop(name, None)
            if name == "quota":
                state.pop("daily_quota", None)
                state.pop("quota_warning", None)
                state.pop("daily_quota_warning", None)
            runtime.pop(name, None)
            dirty = True

    def event(name, kind, **fields):
        queue.append({"category":name, "event":kind, "time":int(time.time()), "id":secrets.token_hex(16), **fields})
        # Bound disk use during long outages and keep recent, actionable transitions.
        del queue[:-64]

    if cfg["notify_network"] and connected is not None:
        tracker = runtime.setdefault("network", {})
        tracker["count"] = tracker.get("count", 0) + 1 if tracker.get("sample") == connected else 1
        tracker["sample"] = connected
        if tracker["count"] >= 2 and state.get("network") != connected:
            if "network" in state:
                event("network", "network_recovered" if connected else "network_offline")
            state["network"] = connected
            dirty = True
    elif connected is None:
        runtime.pop("network", None)
    if cfg["notify_quota"] and usage.get("warn"):
        for category, date, quota, used in (("quota", "cycle_start", "quota_mib", "used"),
                                            ("daily_quota", "date", "daily_quota_mib", "daily_used")):
            limit = usage[quota] * 1048576
            if limit and usage["warn"] * limit <= usage[used] * 100 < 100 * limit:
                marker = [usage[date], usage[quota], usage["mode"], usage["warn"]]
                key = category + "_warning"
                if marker != state.get(key):
                    state[key] = marker
                    event("quota", key, period=usage[date], quota_mib=usage[quota], used=usage[used],
                          mode=usage["mode"], percent=usage["warn"])
                    dirty = True
    if cfg["notify_quota"] and usage.get("exceeded"):
        marker = [usage["cycle_start"], usage["quota_mib"]]
        if marker != state.get("quota"):
            state["quota"] = marker
            event("quota", "quota_exceeded", cycle_start=marker[0], quota_mib=marker[1],
                  rx=usage["rx"], tx=usage["tx"])
            dirty = True
    if cfg["notify_quota"] and usage.get("daily_exceeded"):
        marker = [usage["date"], usage["daily_quota_mib"]]
        if marker != state.get("daily_quota"):
            state["daily_quota"] = marker
            event("quota", "daily_quota_exceeded", date=marker[0], quota_mib=marker[1], **usage["today"])
            dirty = True
    if dirty:
        put(RUN / "events", state)
    if queue and now >= runtime.get("next", 0):
        item = queue[0]
        name = item["category"]
        # A request changing a subscription or destination takes effect before the next POST.
        with lock("settings.lock"):
            actual = config()
            if actual["notify_" + name] and actual.get(name + "_epoch") == state.get(name + "_epoch"):
                try:
                    post(actual["webhook"], {k:v for k,v in item.items() if k != "category"}, item["id"])
                except (ValueError, OSError):
                    failures = runtime["failures"] = min(runtime.get("failures", 0) + 1, 6)
                    runtime["next"] = now + 15 * 2**failures
                    runtime["result"] = "提醒已排队，网络恢复后重试"
                else:
                    queue.pop(0)
                    put(RUN / "events", state)
                    runtime.update(failures=0, next=now+30, result="已发送网络或流量提醒")
    return {"pending":len(queue), "last_result":runtime.get("result")}


def diagnostics():
    # Explicit allowlist. Raw AT/QENG, UCI, IP routes, SMS and device IDs stay local.
    board = json.loads(checked("ubus", "call", "system", "board"))
    modem = cellular.read_json("status")
    saved = read(RUN / "extras-status", {})
    radio = {}
    for key in ("model", "vendor", "technology", "band"):
        value = modem.get(key)
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9 _.,/+()-]{1,80}", value) and not re.search(r"\d{7,}", value):
            radio[key] = value
    for key in ("up", "pending"):
        radio[key] = bool(modem.get(key))
    for key in ("sim", "active"):
        if modem.get(key) in (*SLOTS, "READY", "SIM PIN", "SIM PUK", "NOT INSERTED"):
            radio[key] = modem[key]
    return {"report": {"time": int(time.time()), "board": board.get("board_name"),
                       "openwrt": board.get("release", {}).get("version"), "kernel": board.get("kernel"),
                       "cellular": radio, "wan": saved.get("wan", {}),
                       "quota_exceeded": saved.get("usage", {}).get("exceeded"),
                       "notification_enabled": config()["notify_enabled"]}}


def forward_monitor(stop):
    state = read(STORE / "notification.json", {})
    while not stop.is_set():
        cfg = config()
        if state and not cfg["notify_enabled"]:
            state.clear()
            put(STORE / "notification.json", state)
        try:
            status = notify(cfg, state)
        except (ValueError, OSError, subprocess.SubprocessError):
            status = {"enabled": cfg["notify_enabled"], "last_result":"暂时无法读取收件箱",
                      "pending_sms": len(state.get("pending", []))}
        put(RUN / "forward-status", status)
        forward_test_tick()
        stop.wait(15)


def background(stop):
    # Each worker owns its blocking calls and retry timer. No modem control here.
    import ttl
    import nat6
    memory = pressure.Pressure()

    def worker(name, task, delay):
        while not stop.is_set():
            try:
                task()
            except Exception as exc:
                print(f"{name}: {type(exc).__name__}", file=sys.stderr, flush=True)
            stop.wait(delay)

    def poll(module, name):
        if (RUN / (name + ".on")).exists():
            module.apply("periodic", {})

    for name, task, delay in (
            ("memory", lambda: put(pressure.STATE, memory.snapshot()), pressure.INTERVAL),
            ("forward", lambda: forward_monitor(stop), 15),
            ("ttl", lambda: poll(ttl, "ttl"), 15),
            ("nat6", lambda: poll(nat6, "nat6"), 15)):
        threading.Thread(name=name, target=worker, args=(name, task, delay), daemon=True).start()


def monitor():
    RUN.mkdir(mode=0o700, parents=True, exist_ok=True)
    STORE.mkdir(mode=0o700, parents=True, exist_ok=True)
    seen_events = read(STORE / "events.json", {})
    events = read(RUN / "events", None)
    if events is None:
        events = copy.deepcopy(seen_events)
    event_runtime = {}
    seen_disk = read(STORE / "usage.json", {})
    next_checkpoint = time.monotonic() + PERSIST_SECONDS
    state = {}
    status = {}
    stopping = threading.Event()
    def stop(*_):
        stopping.set()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    background(stopping)
    try:
        while not stopping.is_set():
            now = time.monotonic()
            cfg = config()
            links = {name: ipv4_link(name) for name in ("wan", "cellular")}
            try:
                with lock("usage.lock"):
                    ledger = load_ledger()
                    plan = traffic_plan()
                    usage = sample_usage(ledger, links["cellular"]["device"], plan)
                    reason = ("周期额度" if usage["exceeded"] and plan["cycle_cut"] else
                              "每日额度" if usage["daily_exceeded"] and plan["daily_cut"] else "")
                    previous = read(RUN / "quota-hold", {}).get("reason", "")
                    if reason != previous:
                        if reason:
                            seen_disk = checkpoint(STORE / "usage.json", ledger, seen_disk)
                        put(RUN / "quota-hold", {"reason": reason})
                        (RUN / "kick").touch()
                    usage["hold"] = reason
                    put(RUN / "usage-ledger", ledger)
                    if now >= next_checkpoint:
                        seen_disk = checkpoint(STORE / "usage.json", ledger, seen_disk)
                quota = plan["quota_mib"]
                key = [usage["cycle_start"], quota]
                if usage["exceeded"] and state.get("warned") != key:
                    subprocess.run(["logger", "-t", "c8-cellular", "蜂窝流量已达到本期配额"], check=False)
                    state["warned"] = key
                key = [usage["date"], plan["daily_quota_mib"]]
                if usage["daily_exceeded"] and state.get("daily_warned") != key:
                    subprocess.run(["logger", "-t", "c8-cellular", "蜂窝流量已达到今日配额"], check=False)
                    state["daily_warned"] = key
                status["usage"] = usage
            except (ValueError, OSError, subprocess.SubprocessError):
                status["usage"] = {"error": "流量计数暂不可读"}
            if now >= next_checkpoint:
                next_checkpoint = now + PERSIST_SECONDS
                try:
                    seen_events = checkpoint(STORE / "events.json", events, seen_events)
                except OSError:
                    pass
            try:
                status["wan"] = wan_tick(cfg, state, links)
            except (ValueError, OSError, subprocess.SubprocessError):
                remove_override()
                state.pop("override", None)
                status["wan"] = {"enabled": cfg["failover"], "error": "无法探测链路或设置故障切换路由"}
            status["notify"] = read(RUN / "forward-status", {})
            connected = connectivity(links, status["wan"].get("health", {})) if cfg["notify_network"] else None
            delivery = event_tick(cfg, events, event_runtime, connected, status["usage"], now)
            status.setdefault("notify", {})["pending_events"] = delivery["pending"]
            if delivery["last_result"] and not cfg["notify_enabled"]:
                status["notify"]["last_result"] = delivery["last_result"]
            status["observed"] = int(time.time())
            put(RUN / "extras-status", status)
            stopping.wait(15)
    finally:
        stopping.set()
        remove_override()
        with lock("usage.lock"):
            checkpoint(STORE / "usage.json", load_ledger(), read(STORE / "usage.json", {}))
        checkpoint(STORE / "events.json", events, seen_events)


def main(method, a):
    if method == "smsArchives":
        return sms_archives(a.get("mailbox", ""))
    if method == "diagnostics":
        return diagnostics()
    if method == "extrasStatus":
        return {**read(RUN / "extras-status", {}), "settings": public(config()), "sms_job": latest_job(),
                "traffic_plan": traffic_plan(), "delivery_log": read(RUN / "delivery-log", [])}
    if method == "saveExtras":
        return save(a)
    if method == "saveFailover":
        return save(a, notifications=False)
    if method == "saveNotifications":
        return save(a, failover=False)
    if method == "forwardSettings":
        return forwarding.visible(config())
    if method == "queueForwardTest":
        return queue_forward_test()
    if method == "clearForwardLog":
        with lock("delivery-log.lock"):
            put(RUN / "delivery-log", [])
        return {"ok": True}
    if method == "testNotifications":
        return test_notifications()
    if method == "saveTrafficPlan":
        return save_traffic_plan(a)
    if method == "saveTrafficPolicy":
        return save_traffic_policy(a)
    if method == "editTrafficUsage":
        return edit_usage(a)
    if method == "smsSend":
        return submit(a)
    if method in ("smsList", "smsDelete", "smsDeleteBatch", "smsClearLocal"):
        with cellular.locked():
            if method == "smsClearLocal":
                slot, sim = identity()
                if a["mailbox"] != fingerprint(slot, sim):
                    raise ValueError("SIM 已切换，请重新同步")
                return remove_sms_archive(slot, sim)
            slot, sim, rows = inbox()
            if method == "smsList":
                live = {row["token"] for row in rows}
                history = archive_sms(slot, sim, rows)
                return {"slot": slot, "mailbox": fingerprint(slot, sim), "messages":
                        [dict(row, local_only=True) for row in history if row["token"] not in live] + rows}
            result = delete_messages(a["items"] if method == "smsDeleteBatch" else [a], slot, sim, rows)
            if result["deleted"]:
                remove_sms_archive(slot, sim, result["deleted"])
            return result
    raise ValueError("未知操作")


if __name__ == "__main__":
    os.umask(0o077)
    method = sys.argv[1]
    if method == "monitor":
        monitor()
    elif method == "forward-monitor":
        forward_monitor(threading.Event())
    elif method == "sms-worker":
        send_worker(*json.load(sys.stdin))
    else:
        try:
            print(json.dumps(main(method, json.load(sys.stdin)), ensure_ascii=False))
        except BlockingIOError:
            print(json.dumps({"error": "模块正忙，请稍后重试"}, ensure_ascii=False))
        except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError) as exc:
            if isinstance(exc, (TimeoutError, subprocess.TimeoutExpired)):
                message = "操作超时"
            elif type(exc) is ValueError and str(exc) and not str(exc).isascii():
                message = str(exc)
            else:
                message = "操作失败，请检查配置和模块状态"
            print(json.dumps({"error": message}, ensure_ascii=False))
