#!/usr/bin/python3
"""C8-660 network optimizer: guarded cell locking, cloud policy and placement aid.

Runtime data lives in RAM under /var/run/c8-cellular. The statistics table reaches flash
at most once every 24 hours and on a clean stop; settings only when the user saves them.
Every lock change is a trial that is rolled back unless the link proves itself.
"""
import csv
import fcntl
import hashlib
import hmac
import http.client
import ipaddress
import json
import math
import os
import random
import re
import secrets
import signal
import socket
import ssl
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from collections import deque
from pathlib import Path

import cellular
import llm
import placement
import pressure
import wifi

RUN = cellular.RUN
STORE = Path("/etc/c8-cellular")
CONF = STORE / "optimizer.json"
STATS = STORE / "opt-stats.json"
TZFILE = Path("/etc/TZ")

PERSIST_SECONDS = 86400
HALF_LIFE = 14 * 86400
SETTLE_SECONDS = 30
NO_DATA_ROLLBACK = 90
OBSERVE_SECONDS = 180
EVALUATE_SECONDS = 900
GUARD_UNLOCK_SECONDS = 60
RESET_SECONDS = 600
RESET_INTERVAL = 3600
COOLDOWN = 6 * 3600
PAUSE = 24 * 3600
MAX_SWITCH_HOUR = 2
MAX_SWITCH_DAY = 8
IDLE_KBPS = 1000
VISIBLE_SECONDS = 600
MIN_RSRP = -110
HISTORY_MIN_WEIGHT = 0.4
OUTAGE_RATE = 0.25
CLOUD_MIN_INTERVAL = 600
CLOUD_DAILY = 50
PLACEMENT_SECONDS = 600
WIFI_SCAN_SECONDS = 1800
WIFI_DWELL = 6 * 3600
WIFI_MAX_DAY = 2
WIFI_AVOID = 86400          # a channel switch that did not stick is not retried for a day
WIFI_DFS_OFF = 7 * 86400    # nor is DFS on that radio for a week (each try costs a minute of radar check)
DEFAULT_PROBES = ("223.5.5.5", "119.29.29.29")
SCS_KHZ = {0: 15, 1: 30, 2: 60, 3: 120, 4: 240}
MODES = ("off", "suggest", "auto")
DEFAULTS = dict(mode="off", decision_minutes=5, min_dwell_minutes=45, gain_percent=15, quiet_hours="",
                speedtest_url="", speedtest_daily_mb=300, cloud_enabled=False, cloud_mode="direct", cloud_url="",
                cloud_token="", provider_protocol="openai_chat_completions", provider_base_url="", provider_model="",
                provider_api_key="", provider_json_mode="prompt", provider_effort="",
                wifi_enabled=False, wifi_allow_dfs=False)
SECRETS = ("cloud_token", "provider_api_key")


# ---------------------------------------------------------------- files

def ram(name):
    return RUN / name


def write_file(path, data, durable=False):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        try:
            json.dump(data, tmp, ensure_ascii=False, separators=(",", ":"))
            if durable:
                tmp.flush()
                os.fsync(tmp.fileno())
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def read_file(path, fallback):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return fallback


def read_lines(path, limit=4000):
    try:
        lines = path.read_text().splitlines()[-limit:]
    except OSError:
        return []
    rows = []
    for line in lines:
        try:
            rows.append(json.loads(line))
        except ValueError:
            continue
    return rows


def append_line(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.open("a") as handle:
        handle.write(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")


TZ_OFFSET = None


def posix_offset(spec):
    """UTC offset in seconds from a POSIX TZ string such as CST-8 (UTC+8); daylight rules are ignored."""
    match = re.match(r"(?:<[^>]+>|[A-Za-z]{3,})([+-]?)(\d{1,2})(?::(\d{2}))?", spec or "")
    if not match:
        return None
    seconds = int(match[2]) * 3600 + int(match[3] or 0) * 60
    return seconds if match[1] == "-" else -seconds


def setup_timezone():
    """Read the router's time zone once.

    procd services do not inherit the shell TZ, and OpenWrt's musl Python has no time.tzset(),
    so local hours are computed from the offset in /etc/TZ instead of the C library.
    """
    global TZ_OFFSET
    try:
        TZ_OFFSET = posix_offset(os.environ.get("TZ") or (TZFILE.read_text().strip() if TZFILE.exists() else ""))
    except OSError:
        TZ_OFFSET = None


def localtime(wall):
    return time.gmtime(wall + TZ_OFFSET) if TZ_OFFSET is not None else time.localtime(wall)


# ---------------------------------------------------------------- settings

def load_settings():
    data = read_file(CONF, {})
    settings = dict(DEFAULTS)
    if isinstance(data, dict):
        for key, value in data.items():
            if key in DEFAULTS and type(value) is type(DEFAULTS[key]):
                settings[key] = value
        if isinstance(data.get("salt"), str) and re.fullmatch(r"[0-9a-f]{32}", data["salt"]):
            settings["salt"] = data["salt"]
    return settings


def public(settings):
    shown = {k: settings[k] for k in DEFAULTS if k not in SECRETS}
    return dict(shown, cloud_token_configured=bool(settings["cloud_token"]),
                provider_api_key_configured=bool(settings["provider_api_key"]))


def carrier_dns():
    """(IPv4 DNS servers handed out by the cellular link, its netdev) for lookups that skip the local resolver."""
    status = read_file(ram("status"), {})
    servers = []
    for value in status.get("dns") or []:
        try:
            if ipaddress.ip_address(value).version == 4:
                servers.append(value)
        except ValueError:
            continue
    device = status.get("l3_device") if re.fullmatch(r"[\w.-]{1,15}", str(status.get("l3_device") or "")) else None
    return servers[:2], device


def provider_config(settings, timeout=45):
    """The direct-mode model endpoint as llm.py expects it."""
    dns, device = carrier_dns()
    return dict(protocol=settings["provider_protocol"], base_url=settings["provider_base_url"],
                model=settings["provider_model"], api_key=settings["provider_api_key"],
                json_mode=settings["provider_json_mode"], effort=settings["provider_effort"],
                timeout=timeout, max_tokens=1024, dns=dns, device=device)


def same_origin(a, b):
    """Whether two URLs reach the same service: a stored credential must never travel to another one."""
    a, b = urllib.parse.urlsplit(a), urllib.parse.urlsplit(b)
    return (a.scheme, a.netloc.lower()) == (b.scheme, b.netloc.lower())


def check_provider(args, current, need_model):
    """Validate protocol / base URL / model / key from an RPC; an empty key reuses the saved one."""
    protocol = args.get("protocol")
    if protocol not in llm.PROTOCOLS:
        raise ValueError("请选择模型协议")
    key = llm.check_key(args.get("api_key", ""))
    base = llm.check_base_url(args.get("base_url"))
    provider = dict(protocol=protocol, base_url=base,
                    api_key=key or (current["provider_api_key"] if same_origin(base, current["provider_base_url"]) else ""),
                    timeout=25, max_tokens=1024,
                    json_mode=args.get("json_mode") or "prompt", effort=args.get("effort") or "")
    if provider["json_mode"] not in llm.JSON_MODES or provider["effort"] not in llm.EFFORTS:
        raise ValueError("JSON 模式或推理强度无效")
    if need_model:
        provider["model"] = llm.check_model(args.get("model"))
    provider["dns"], provider["device"] = carrier_dns()
    return provider


def valid_url(value, schemes):
    if not isinstance(value, str) or len(value) > 512 or any(ord(c) < 33 or ord(c) > 126 for c in value):
        return False
    url = urllib.parse.urlsplit(value)
    try:
        _ = url.port
    except ValueError:
        return False
    return url.scheme in schemes and bool(url.hostname) and not url.username and not url.password and not url.fragment


def hours_spec(value):
    match = re.fullmatch(r"([01]\d|2[0-3])-([01]\d|2[0-4])", value or "")
    if not match or int(match[1]) == int(match[2]):
        return None
    return int(match[1]), int(match[2])


def in_hours(hour, spec):
    start, end = spec
    return start <= hour < end if start < end else hour >= start or hour < end


def number(args, key, low, high):
    value = args.get(key)
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{key} 超出范围 {low}~{high}")
    return value


def validate(args, current):
    if args.get("mode") not in MODES:
        raise ValueError("工作模式无效")
    for key in ("cloud_enabled", "clear_cloud_token", "clear_provider_api_key"):
        if type(args.get(key)) is not bool:
            raise ValueError("开关值无效")
    quiet = args.get("quiet_hours")
    if not isinstance(quiet, str) or quiet and hours_spec(quiet) is None:
        raise ValueError("勿扰时段格式为 23-07，留空表示不限制")
    speed = args.get("speedtest_url")
    if not isinstance(speed, str) or speed and not valid_url(speed, ("http", "https")):
        raise ValueError("测速地址须为完整的 http(s) 下载地址")
    url = args.get("cloud_url")
    if not isinstance(url, str) or url and not valid_url(url, ("https",)):
        raise ValueError("中转地址须为 HTTPS 地址")
    token = args.get("cloud_token")
    if not isinstance(token, str) or len(token) > 256 or any(ord(c) < 33 or ord(c) > 126 for c in token):
        raise ValueError("令牌须为 256 个以内的可见 ASCII 字符")
    settings = dict(current, mode=args["mode"], quiet_hours=quiet, speedtest_url=speed,
                    cloud_enabled=args["cloud_enabled"], cloud_url=url.rstrip("/"),
                    decision_minutes=number(args, "decision_minutes", 1, 30),
                    min_dwell_minutes=number(args, "min_dwell_minutes", 10, 720),
                    gain_percent=number(args, "gain_percent", 5, 100),
                    speedtest_daily_mb=number(args, "speedtest_daily_mb", 0, 2048))
    if args["clear_cloud_token"]:
        settings["cloud_token"] = ""
    elif token:
        settings["cloud_token"] = token
    elif settings["cloud_url"] and not same_origin(settings["cloud_url"], current["cloud_url"]):
        settings["cloud_token"] = ""
    if args.get("cloud_mode") not in ("direct", "relay"):
        raise ValueError("请选择直连模型或自建中转")
    if args.get("provider_protocol") not in llm.PROTOCOLS:
        raise ValueError("模型协议无效")
    if args.get("provider_json_mode") not in llm.JSON_MODES or args.get("provider_effort") not in llm.EFFORTS:
        raise ValueError("JSON 模式或推理强度无效")
    base = args.get("provider_base_url")
    model = args.get("provider_model")
    if not isinstance(base, str) or not isinstance(model, str):
        raise ValueError("模型地址或模型名称无效")
    key = llm.check_key(args.get("provider_api_key", ""))
    settings.update(cloud_mode=args["cloud_mode"], provider_protocol=args["provider_protocol"],
                    provider_base_url=llm.check_base_url(base) if base else "",
                    provider_model=llm.check_model(model) if model.strip() else "",
                    provider_json_mode=args["provider_json_mode"], provider_effort=args["provider_effort"])
    if args["clear_provider_api_key"]:
        settings["provider_api_key"] = ""
    elif key:
        settings["provider_api_key"] = key
    elif settings["provider_base_url"] and not same_origin(settings["provider_base_url"], current["provider_base_url"]):
        settings["provider_api_key"] = ""
    if settings["cloud_enabled"] and settings["cloud_mode"] == "relay" and not settings["cloud_url"]:
        raise ValueError("自建中转模式需要中转地址")
    if settings["cloud_enabled"] and settings["cloud_mode"] == "direct":
        if not settings["provider_base_url"] or not settings["provider_model"]:
            raise ValueError("直连模型需要填写模型地址和模型名称")
        if settings["provider_protocol"] == "anthropic_messages" and not settings["provider_api_key"]:
            raise ValueError("Anthropic 协议需要 API Key")
    if not settings.get("salt"):
        settings["salt"] = secrets.token_hex(16)
    return settings


# ---------------------------------------------------------------- modem parsing

def csv_row(line):
    body = line.partition(":")[2] if line.startswith("+") else line
    return next(csv.reader([body], skipinitialspace=True), [])


def parse_lock(lines4, lines5):
    """Read AT+QNWLOCK common/4g and common/5g answers into lockable parameters."""
    def fields(lines, name):
        return next((row[1:] for row in map(csv_row, lines) if row[:1] == [name]), [])
    locks = cellular.parse_cell_locks(fields(lines4, "common/4g"), fields(lines5, "common/5g"))
    if len(locks) != 2:
        raise ValueError("模组未确认 LTE 和 NR 小区锁定状态")
    nr = locks["nr"]
    return dict(lte=[(row["channel"],row["pci"]) for row in locks["lte"]],
                nr=tuple(nr[0][key] for key in ("pci","channel","scs","band")) if nr else None)


def lock_key(state):
    if state is None:
        return None
    if state["nr"]:
        pci, arfcn = state["nr"][0], state["nr"][1]
        return f"NR:{arfcn}:{pci}"
    if state["lte"]:
        earfcn, pci = state["lte"][0]
        return f"LTE:{earfcn}:{pci}"
    return "unlock"


def lock_meta(state):
    if state and state["nr"]:
        pci, arfcn, scs, band = state["nr"]
        return dict(rat="NR", channel=arfcn, pci=pci, scs=scs, band=band)
    if state and state["lte"]:
        earfcn, pci = state["lte"][0]
        return dict(rat="LTE", channel=earfcn, pci=pci)
    return None


def parse_scs(lines):
    for line in lines:
        row = csv_row(line)
        if row[:1] == ["servingcell"]:
            row = row[2:]
        if row[:1] == ["NR5G-SA"] and len(row) > 13 and row[13].isdigit():
            return SCS_KHZ.get(int(row[13]))
    return None


def parse_qcainfo(lines):
    bands = []
    for line in lines:
        row = csv_row(line)
        if len(row) >= 4 and row[0] in ("PCC", "SCC"):
            match = re.search(r"(LTE|NR5G)\s+BAND\s+(\d+)", row[3], re.I)
            if match:
                bands.append(("B" if match[1].upper() == "LTE" else "n") + match[2])
    return bands


def integers(row, *names):
    return all(type(row.get(name)) is int for name in names)


def serving_info(status):
    """Return (config key, lockable metadata, radio metrics) of the primary serving cell."""
    rows = status.get("signals") or []
    sa = next((r for r in rows if r.get("technology") == "NR5G-SA"), None)
    lte = next((r for r in rows if r.get("technology") == "LTE"), None)
    nsa = next((r for r in rows if r.get("technology") == "NR5G-NSA"), None)
    if sa and integers(sa, "channel", "pci"):
        meta = dict(rat="NR", channel=sa["channel"], pci=sa["pci"])
        scs = parse_scs(status.get("serving") or [])
        if type(sa.get("band")) is int and scs:
            meta.update(band=sa["band"], scs=scs)
        return f"NR:{sa['channel']}:{sa['pci']}", meta, dict(tech="NR SA", **pick(sa))
    if lte and integers(lte, "channel", "pci"):
        meta = dict(rat="LTE", channel=lte["channel"], pci=lte["pci"])
        measured = pick(nsa) if nsa and (nsa.get("sinr") is not None or nsa.get("rsrp") is not None) else pick(lte)
        return f"LTE:{lte['channel']}:{lte['pci']}", meta, dict(tech="NR NSA" if nsa else "LTE", **measured)
    return None, None, dict(tech=None, rsrp=None, rsrq=None, sinr=None, band=None)


def pick(row):
    return {name: row.get(name) if type(row.get(name)) is int else None for name in ("rsrp", "rsrq", "sinr", "band")}


def neighbour_keys(status):
    for row in status.get("neighbours") or []:
        if not integers(row, "channel", "pci"):
            continue
        rat = "LTE" if row.get("technology") == "LTE" else "NR"
        meta = dict(rat=rat, channel=row["channel"], pci=row["pci"])
        yield f"{rat}:{row['channel']}:{row['pci']}", meta, row.get("rsrp")


def lockable(meta):
    if not meta:
        return False
    if meta.get("rat") == "LTE":
        return integers(meta, "channel", "pci")
    return integers(meta, "channel", "pci", "band", "scs")


def lock_args(meta):
    if meta["rat"] == "LTE":
        return dict(technology="lte", pci=meta["pci"], channel=meta["channel"], scs=0, band=0)
    return dict(technology="nr", pci=meta["pci"], channel=meta["channel"], scs=meta["scs"], band=meta["band"])


def cell_label(key):
    if key in (None, "unlock"):
        return "自动选网"
    rat, channel, pci = key.split(":")
    return f"{rat} {channel}/{pci}"


def parse_ping(text):
    match = re.search(r"(\d+) packets transmitted, (\d+) (?:packets )?received", text)
    sent, received = (int(match[1]), int(match[2])) if match else (0, 0)
    return sent, received, [float(v) for v in re.findall(r"time[=<]([\d.]+) ?ms", text)]


def percentile(values, pct):
    if not values:
        return None
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, math.ceil(pct / 100 * len(ordered)) - 1))
    return round(ordered[index], 1)


def bucket_of(wall):
    tm = localtime(wall)
    return ("we" if tm.tm_wday >= 5 else "wd") + f"{tm.tm_hour:02d}"


def quality(k):
    """0..100 link quality from radio score, tail latency, loss, drops and dead time."""
    if not k or k.get("sig") is None:
        return None
    sig = k["sig"]
    latency = placement.clamp(1 - (k["rtt95"] - 30) / 270) if k.get("rtt95") is not None else sig
    score = 100 * (0.7 * sig + 0.3 * latency) - 4 * (k.get("loss") or 0) - 10 * k.get("drops", 0) - 50 * k.get("fault", 0)
    return round(max(0.0, min(100.0, score)), 1)


# ---------------------------------------------------------------- statistics

class Stats:
    """Per cell x hour-of-week quality with exponential time decay (half-life 14 days)."""

    def __init__(self, data=None):
        ok = isinstance(data, dict) and data.get("v") == 1
        self.data = data if ok else {"v": 1, "cells": {}, "meta": {}}

    @staticmethod
    def decay(entry, now):
        factor = 0.5 ** (max(0.0, now - entry["t"]) / HALF_LIFE)
        for name in ("w", "wdl", "out"):
            entry[name] *= factor
        entry["t"] = now

    def add(self, key, bucket, now, weight, q, sig, rtt=None, loss=None, dl=None, outage=0.0):
        entry = self.data["cells"].setdefault(key, {}).setdefault(
            bucket, dict(w=0.0, q=0.0, sig=0.0, rtt=None, loss=0.0, dl=None, wdl=0.0, out=0.0, t=now))
        self.decay(entry, now)
        total = entry["w"] + weight
        if weight > 0 and q is not None:
            entry["q"] = (entry["q"] * entry["w"] + q * weight) / total
            entry["sig"] = (entry["sig"] * entry["w"] + (sig or 0) * weight) / total
            entry["loss"] = (entry["loss"] * entry["w"] + (loss or 0) * weight) / total
            if rtt is not None:
                entry["rtt"] = rtt if entry["rtt"] is None else (entry["rtt"] * entry["w"] + rtt * weight) / total
            entry["w"] = total
        if dl is not None:
            entry["dl"] = dl if entry["dl"] is None else (entry["dl"] * entry["wdl"] + dl) / (entry["wdl"] + 1)
            entry["wdl"] += 1
        entry["out"] += outage

    def get(self, key, bucket, now):
        entry = self.data["cells"].get(key, {}).get(bucket)
        if not entry:
            return None
        copy = dict(entry)
        self.decay(copy, now)
        return copy

    def remember(self, key, meta, now):
        known = self.data["meta"].get(key, {})
        merged = dict(known, **{k: v for k, v in meta.items() if v is not None}, seen=int(now))
        self.data["meta"][key] = merged
        if len(self.data["meta"]) > 64:
            oldest = sorted(self.data["meta"], key=lambda k: self.data["meta"][k].get("seen", 0))
            for stale in oldest[:len(self.data["meta"]) - 64]:
                self.data["meta"].pop(stale, None)
                self.data["cells"].pop(stale, None)

    def meta(self, key):
        return self.data["meta"].get(key)

    def snapshot(self):
        def tidy(value):
            return round(value, 3) if isinstance(value, float) else value
        cells = {key: {b: {k: tidy(v) for k, v in e.items()} for b, e in buckets.items()}
                 for key, buckets in self.data["cells"].items()}
        snapshot = {"v": 1, "cells": cells, "meta": self.data["meta"]}
        if self.data.get("model"):
            snapshot["model"] = self.data["model"]
        return snapshot


# ---------------------------------------------------------------- judgment model

FEATURES = ("偏置", "SINR", "RSRP", "RSRQ", "时段·正弦", "时段·余弦", "周末", "断网率")
MODEL_KIND = "在线贝叶斯回归 + Thompson 采样"
MODEL_PRIOR = 0.01
MODEL_FORGET = 0.998
MODEL_READY = 50
EXPLORE_BUDGET = 1


def solve_linear(matrix, vector):
    """Gaussian elimination with partial pivoting for the small model systems."""
    n = len(vector)
    rows = [list(map(float, row)) + [float(value)] for row, value in zip(matrix, vector)]
    for col in range(n):
        pivot = max(range(col, n), key=lambda r: abs(rows[r][col]))
        if abs(rows[pivot][col]) < 1e-12:
            raise ValueError("模型矩阵奇异")
        rows[col], rows[pivot] = rows[pivot], rows[col]
        for r in range(n):
            if r != col and rows[r][col]:
                factor = rows[r][col] / rows[col][col]
                rows[r] = [a - factor * b for a, b in zip(rows[r], rows[col])]
    return [rows[i][n] / rows[i][i] for i in range(n)]


def normal_cdf(z):
    return 0.5 * (1 + math.erf(z / math.sqrt(2)))


class JudgeModel:
    """The on-device judgment model: Bayesian ridge regression of link quality (0-100) on eight
    radio and time features, updated online with exponential forgetting.

    Predictions carry their own uncertainty, so a cell never seen at this hour can still be judged
    from its signal, and Thompson sampling can decide when trying it is worth a rollback-protected trial.
    """

    def __init__(self, data=None):
        n = len(FEATURES)
        ok = isinstance(data, dict) and len(data.get("A") or []) == n and len(data.get("b") or []) == n
        self.A = [list(map(float, row)) for row in data["A"]] if ok else \
            [[MODEL_PRIOR if i == j else 0.0 for j in range(n)] for i in range(n)]
        self.b = list(map(float, data["b"])) if ok else self.prior_b()
        self.n = int(data.get("n", 0)) if ok else 0
        self.noise = float(data.get("noise", 100.0)) if ok else 100.0
        self.updated = int(data.get("updated", 0)) if ok else 0
        self.cache = None

    @staticmethod
    def prior_b():
        # A weak prior centred on 50 points for the bias and zero for every effect.
        return [MODEL_PRIOR * 50.0] + [0.0] * (len(FEATURES) - 1)

    @staticmethod
    def features(sinr, rsrp, rsrq, wall, outage):
        tm = localtime(wall)
        hour = tm.tm_hour + tm.tm_min / 60
        values = [placement.norm(sinr, -10, 30), placement.norm(rsrp, -125, -70), placement.norm(rsrq, -20, -3)]
        missing = sum(v is None for v in values)
        x = [1.0] + [0.5 if v is None else v for v in values] + [
            math.sin(2 * math.pi * hour / 24), math.cos(2 * math.pi * hour / 24),
            1.0 if tm.tm_wday >= 5 else 0.0, min(1.0, max(0.0, outage))]
        return x, missing

    def posterior(self):
        if self.cache is None:
            mean = solve_linear(self.A, self.b)
            self.cache = mean
        return self.cache

    def predict(self, x, missing=0):
        mean = sum(w * v for w, v in zip(self.posterior(), x))
        # Predictive variance sigma^2 (1 + x' A^-1 x); unknown inputs widen it further.
        spread = sum(a * b for a, b in zip(x, solve_linear(self.A, x)))
        variance = self.noise * (1 + spread) + 25.0 * missing
        return max(0.0, min(100.0, mean)), variance

    def update(self, x, y, wall):
        error = y - self.predict(x)[0] if self.n else 0.0
        if self.n:
            self.noise = max(4.0, min(900.0, 0.95 * self.noise + 0.05 * error * error))
        prior = self.prior_b()
        n = len(FEATURES)
        for i in range(n):
            for j in range(n):
                self.A[i][j] = MODEL_FORGET * self.A[i][j] + (MODEL_PRIOR * (1 - MODEL_FORGET) if i == j else 0.0) + x[i] * x[j]
            self.b[i] = MODEL_FORGET * self.b[i] + (1 - MODEL_FORGET) * prior[i] + x[i] * y
        self.n += 1
        self.updated = int(wall)
        self.cache = None

    def to_dict(self):
        return dict(A=[[round(v, 6) for v in row] for row in self.A], b=[round(v, 6) for v in self.b],
                    n=self.n, noise=round(self.noise, 3), updated=self.updated)

    def summary(self):
        weights = self.posterior()
        return dict(name="判断模型", kind=MODEL_KIND, samples=self.n, updated=self.updated,
                    ready=self.n >= MODEL_READY, residual_sd=round(math.sqrt(self.noise), 1),
                    features=[dict(name=name, weight=round(w, 2)) for name, w in zip(FEATURES, weights)])


# ---------------------------------------------------------------- network helpers

def probe_round(rows, mono):
    """Keep raw measurements. Exclude an isolated outlier only with two full controls."""
    valid = {ip: (s, r, times) for ip, s, r, times in rows if s > 0 and 0 <= r <= s}
    complete = sum(s == r == 3 for s, r, _ in valid.values())
    scored = [v for v in valid.values() if complete < 2 or v[0] == v[1]]
    return dict(mono=mono, sent=sum(s for s, _, _ in scored),
                received=sum(r for _, r, _ in scored),
                rtts=[t for _, _, times in scored for t in times],
                targets={ip: (s, r) for ip, (s, r, _) in valid.items()})


class Probes:
    """Run pings through the cellular netdev without blocking the supervisor loop."""

    def __init__(self):
        self.procs = []
        self.started = 0.0

    def start(self, targets, device, mono):
        if self.procs:
            return
        self.started = mono
        for target in targets:
            try:
                self.procs.append(subprocess.Popen(["ping", "-c", "3", "-W", "2", "-I", device, target],
                                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True))
            except OSError:
                continue

    def poll(self, mono):
        if not self.procs:
            return None
        if any(p.poll() is None for p in self.procs):
            if mono - self.started < 15:
                return None
            for p in self.procs:
                p.kill()
        rows = []
        for p in self.procs:
            out = p.communicate()[0] or ""
            rows.append((p.args[-1], *parse_ping(out)))
        self.procs = []
        return probe_round(rows, mono)


def probe_targets(status):
    targets = []
    for value in status.get("dns") or []:
        try:
            if ipaddress.ip_address(value).version == 4:
                targets.append(value)
                break
        except ValueError:
            continue
    return list(dict.fromkeys(targets + list(DEFAULT_PROBES) + ["1.12.12.12"]))[:3]


def set_wifi_country(country):
    """Set the country of every wifi-device and reload Wi-Fi (clients drop for about ten seconds)."""
    out = subprocess.run(["uci", "-q", "show", "wireless"], capture_output=True, text=True, timeout=10).stdout
    radios = re.findall(r"^wireless\.([\w-]+)=wifi-device$", out, re.M)
    if not radios:
        raise ValueError("没有找到无线射频配置")
    for name in radios:
        if f"wireless.{name}.country='{country}'" not in out.splitlines():
            subprocess.run(["uci", "set", f"wireless.{name}.channel=auto"], check=True, timeout=10)
        subprocess.run(["uci", "set", f"wireless.{name}.country={country}"], check=True, timeout=10)
    subprocess.run(["uci", "commit", "wireless"], check=True, timeout=10)
    subprocess.Popen(["/sbin/wifi", "reload"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True)
    return radios


DIAG_AT = ("AT+CGMR", "AT+QNWCFG=?", "AT+CGACT?", "AT+CGEQOSRDP=1", "AT+C5GQOSRDP=1", "AT+CGEQOSRDP=4", "AT+C5GQOSRDP=4", "AT+CGEQOSRDP", "AT+C5GQOSRDP", "AT+CGEQOS?", "AT+C5GQOS?", 'AT+QNWCFG="nr5g_ambr"')
MAC = re.compile(r"\b([0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b", re.I)


def diagnose():
    """One text block with what a remote look at Wi-Fi switching and bearer QoS needs; no keys, MACs masked."""
    parts = []

    def section(title, fn):
        try:
            body = fn()
        except Exception as exc:  # noqa: BLE001 - one failing probe must not hide the others
            body = f"失败：{type(exc).__name__}: {exc}"
        parts.append(f"## {title}\n{str(body).strip()}\n")

    def release():
        text = Path("/etc/openwrt_release").read_text()
        return "\n".join(l for l in text.splitlines() if l.startswith(("DISTRIB_DESCRIPTION", "DISTRIB_REVISION")))

    def radios():
        lines = []
        for name, radio in sorted(wifi.ubus("network.wireless", "status").items()):
            config = radio.get("config", {})
            keep = {k: config.get(k) for k in ("band", "channel", "htmode", "country", "cell_density", "disabled")}
            ifaces = [f"{i.get('ifname')}({i.get('config', {}).get('mode')})" for i in radio.get("interfaces", [])]
            lines.append(f"{name}: up={radio.get('up')} {json.dumps(keep, ensure_ascii=False)} {' '.join(ifaces)}")
        return "\n".join(lines)

    def channels():
        lines = []
        for radio in wifi.radios():
            info = wifi.ubus("iwinfo", "info", {"device": radio["ifname"]})
            lines.append(f"{radio['ifname']}: channel={info.get('channel')} freq={info.get('frequency')} "
                         f"htmode={info.get('htmode')} country={info.get('country')}")
            rows = wifi.ubus("iwinfo", "freqlist", {"device": radio["ifname"]}).get("results", [])
            lines.append("  " + " ".join(f"{r.get('channel')}{'*' if r.get('restricted') else ''}" for r in rows)
                         + "   (* = restricted/NO-IR)")
        return "\n".join(lines)

    def log():
        out = subprocess.run(["logread"], capture_output=True, text=True, timeout=10).stdout
        pick = [l for l in out.splitlines()
                if re.search(r"DFS|CAC|radar|CSA|switch|AP-(EN|DIS)ABLED|regulatory|country|c8-optimizer", l, re.I)]
        return "\n".join(pick[-60:]) or "（无相关日志）"

    def modem():
        def ask():
            lines = []
            for command in DIAG_AT:
                try:
                    rows = cellular.at(command, 3)
                    if command == "AT+QNWCFG=?":
                        rows = [row for row in rows if re.search(r"qos|qci|5qi|ambr", row, re.I)]
                        rows = rows or ["未列出 QoS 或 AMBR 相关查询项"]
                    lines.append(f"> {command}\n" + "\n".join(rows))
                except (OSError, ValueError) as exc:
                    lines.append(f"> {command}\n{exc}")
            return "\n".join(lines)
        return Modem().locked(ask, wait=10)

    def state():
        data = read_file(ram("opt-insights"), {}).get("wifi") or {}
        return json.dumps(data, ensure_ascii=False)[:6000]

    section("固件", release)
    section("iw reg get", lambda: wifi.call("iw", "reg", "get", timeout=8))
    section("无线配置", radios)
    section("实际信道与可用信道", channels)
    section("相关日志", log)
    section("模组 QoS", modem)
    section("优化器无线状态", state)
    return MAC.sub("xx:xx:xx:xx:xx:xx", "\n".join(parts))


def measure_wifi():
    """The slow half of a Wi-Fi pass: read every AP radio's channel, neighbours, busy time and clients."""
    try:
        found = wifi.radios()
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        return dict(error=f"读取无线状态失败：{exc}")
    regs = wifi.regdomain()
    radios = []
    for radio in found:
        item = dict(radio=radio, reg=wifi.reg_for(regs, radio["ifname"]))
        try:
            item.update(current=wifi.current_channel(radio["ifname"]), neighbours=wifi.scan(radio["ifname"]),
                        allowed=wifi.allowed_channels(radio["ifname"]), busy=wifi.survey(radio["ifname"]))
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
            item["error"] = str(exc)
        else:
            item["clients"] = wifi.clients(radio["ifname"])
        radios.append(item)
    return dict(radios=radios)


def speedtest(url, device=None, seconds=3.0, cap_bytes=30 << 20, timeout=8):
    """Download through the cellular netdev for a few seconds and return (Mbps, bytes)."""
    parts = urllib.parse.urlsplit(url)
    host = parts.hostname
    port = parts.port or (443 if parts.scheme == "https" else 80)
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        # The router's resolver can be down while the link is fine (e.g. a proxy app owns dnsmasq).
        found = llm.resolve_direct(host, *carrier_dns())
        if not found:
            raise ValueError(f"无法解析测速地址 {host}：{llm.DNS_HINT}") from None
        infos = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", (found[0], port))]
    family, kind, proto, _, address = next((i for i in infos if i[0] == socket.AF_INET), infos[0])
    raw = socket.socket(family, kind, proto)
    try:
        if device:
            raw.setsockopt(socket.SOL_SOCKET, getattr(socket, "SO_BINDTODEVICE", 25), device.encode())
        raw.settimeout(timeout)
        raw.connect(address)
        sock = ssl.create_default_context().wrap_socket(raw, server_hostname=host) if parts.scheme == "https" else raw
    except (OSError, ssl.SSLError):
        raw.close()
        raise
    conn = http.client.HTTPConnection(host, port, timeout=timeout)
    conn.sock = sock
    try:
        path = (parts.path or "/") + ("?" + parts.query if parts.query else "")
        conn.request("GET", path, headers={"User-Agent": "c8-netopt", "Cache-Control": "no-cache"})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError(f"测速地址返回 HTTP {response.status}")
        total, first = 0, None
        while True:
            chunk = response.read1(65536)
            if not chunk:
                break
            now = time.monotonic()
            first = first or now
            total += len(chunk)
            if total >= cap_bytes or now - first >= seconds:
                break
        elapsed = time.monotonic() - (first or time.monotonic())
    finally:
        conn.close()
    if total < 65536 or elapsed <= 0.2:
        raise ValueError("测速数据太少，请换一个更大的下载地址")
    return round(total * 8 / elapsed / 1e6, 1), total


def file_lock(name):
    RUN.mkdir(mode=0o700, parents=True, exist_ok=True)
    handle = (RUN / name).open("a")
    fcntl.flock(handle, fcntl.LOCK_EX)
    return handle


def budget(settings, now, add=0):
    """Track today's speed-test bytes in RAM and return how many bytes are still allowed."""
    with file_lock("opt-budget.lock"):
        today = time.strftime("%Y-%m-%d", localtime(now))
        state = read_file(ram("opt-budget"), {})
        used = state.get("bytes", 0) if state.get("date") == today else 0
        if add:
            used += add
            write_file(ram("opt-budget"), {"date": today, "bytes": used})
    return max(0, settings["speedtest_daily_mb"] * 1048576 - used)


def speed_allowed(settings, now):
    if pressure.level():
        return "内存压力较高，暂缓主动测速"
    if not settings["speedtest_url"]:
        return "未配置测速地址"
    if budget(settings, now) < 1048576:
        return "今日测速流量额度已用完"
    usage = read_file(ram("extras-status"), {}).get("usage", {})
    if usage.get("hold"):
        return "已达流量额度，暂停主动测速"
    used = usage.get("used", (usage.get("rx") or 0) + (usage.get("tx") or 0))
    if usage.get("quota_mib") and used >= 0.8 * usage["quota_mib"] * 1048576:
        return "本期套餐流量剩余不足 20%，暂停主动测速"
    today = usage.get("today") if isinstance(usage.get("today"), dict) else {}
    if usage.get("daily_quota_mib") and usage.get("daily_used", sum(today.values())) >= 0.8 * usage["daily_quota_mib"] * 1048576:
        return "今日流量剩余不足 20%，暂停主动测速"
    return None


def run_speedtest(settings, device, now):
    reason = speed_allowed(settings, now)
    if reason:
        raise ValueError(reason)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,14}", device or ""):
        raise ValueError("蜂窝数据接口未就绪")
    cap = min(30 << 20, budget(settings, now))
    try:
        mbps, used = speedtest(settings["speedtest_url"], device, cap_bytes=cap)
    except (OSError, ssl.SSLError, http.client.HTTPException) as exc:
        raise ValueError("测速失败：" + (str(exc) or type(exc).__name__)) from exc
    budget(settings, now, add=used)
    return mbps, used


# ---------------------------------------------------------------- cloud relay

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def http_json(method, url, token, payload=None, timeout=15):
    body = None if payload is None else json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    headers = {"Accept": "application/json", "User-Agent": "c8-netopt/1"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(url, body, headers, method=method)
    with urllib.request.build_opener(NoRedirect).open(request, timeout=timeout) as response:
        if not 200 <= response.status < 300:
            raise ValueError(f"中转返回 HTTP {response.status}")
        raw = response.read(65537)
    if len(raw) > 65536:
        raise ValueError("中转响应过大")
    return json.loads(raw or b"{}")


class Cloud:
    """One relay request at a time on a worker thread; the supervisor collects the result."""

    def __init__(self, transport=http_json):
        self.transport = transport
        self.busy = False
        self.result = None
        self.guard = threading.Lock()

    def submit(self, kind, method, url, token, payload=None):
        with self.guard:
            if self.busy:
                return False
            self.busy = True
        threading.Thread(target=self.work, args=(kind, method, url, token, payload), daemon=True).start()
        return True

    def call(self, kind, fn):
        """Run fn() on the worker thread; used for direct model calls."""
        with self.guard:
            if self.busy:
                return False
            self.busy = True
        threading.Thread(target=self.work, args=(kind, None, None, None, None, fn), daemon=True).start()
        return True

    def work(self, kind, method, url, token, payload, fn=None):
        try:
            outcome = (kind, True, fn() if fn else self.transport(method, url, token, payload))
        except (OSError, ValueError, http.client.HTTPException, llm.ModelError) as exc:
            outcome = (kind, False, str(exc) or type(exc).__name__)
        with self.guard:
            self.result = outcome
            self.busy = False

    def take(self):
        with self.guard:
            outcome, self.result = self.result, None
        return outcome


CODE = re.compile(r"c:[0-9a-f]{6}")


def validate_policy(data, last_version):
    """Accept only the documented policy fields with bounded values; reject everything else."""
    policy = data.get("policy", data) if isinstance(data, dict) else None
    if not isinstance(policy, dict):
        raise ValueError("策略不是 JSON 对象")
    version, ttl = policy.get("policy_ver"), policy.get("ttl_min")
    if type(version) is not int or version < 0:
        raise ValueError("策略版本无效")
    if version < last_version:
        raise ValueError("策略版本回退")
    if type(ttl) is not int or not 10 <= ttl <= 1440:
        raise ValueError("策略有效期须为 10~1440 分钟")
    slots = policy.get("slots", [])
    if not isinstance(slots, list) or len(slots) > 24:
        raise ValueError("时段列表无效")
    result = dict(policy_ver=version, ttl_min=ttl, slots=[])
    for slot in slots:
        if not isinstance(slot, dict) or hours_spec(slot.get("hours")) is None:
            raise ValueError("时段格式无效")
        prefer = slot.get("prefer")
        if (not isinstance(prefer, list) or not 1 <= len(prefer) <= 8
                or any(p != "unlock" and not (isinstance(p, str) and CODE.fullmatch(p)) for p in prefer)):
            raise ValueError("首选小区列表无效")
        item = dict(hours=slot["hours"], prefer=prefer)
        if "min_sinr" in slot:
            if type(slot["min_sinr"]) is not int or not -20 <= slot["min_sinr"] <= 40:
                raise ValueError("min_sinr 无效")
            item["min_sinr"] = slot["min_sinr"]
        result["slots"].append(item)
    for key, low, high in (("switch_if_gain_pct", 0, 200), ("min_dwell_min", 10, 720)):
        if key in policy:
            if type(policy[key]) is not int or not low <= policy[key] <= high:
                raise ValueError(f"{key} 无效")
            result[key] = policy[key]
    explore = policy.get("explore")
    if isinstance(explore, dict) and explore.get("allowed") is True:
        if not (isinstance(explore.get("cell"), str) and CODE.fullmatch(explore["cell"])) or hours_spec(explore.get("window")) is None:
            raise ValueError("探索设置无效")
        result["explore"] = dict(cell=explore["cell"], window=explore["window"])
    elif explore is not None and not (isinstance(explore, dict) and explore.get("allowed") is False):
        raise ValueError("探索设置无效")
    explain = policy.get("explain", "")
    if not isinstance(explain, str) or len(explain) > 300:
        raise ValueError("策略说明无效")
    result["explain"] = explain
    return result


# ---------------------------------------------------------------- modem access

class Modem:
    """Serialised AT access, sharing the link supervisor's lock."""

    def __init__(self, wait=20.0):
        self.wait = wait

    def locked(self, fn, wait=None):
        deadline = time.monotonic() + (self.wait if wait is None else wait)
        while True:
            try:
                with cellular.locked():
                    return fn()
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.5)

    def lock_state(self, wait=None):
        return self.locked(lambda: parse_lock(cellular.at('AT+QNWLOCK="common/4g"'),
                                              cellular.at('AT+QNWLOCK="common/5g"')), wait=wait)

    def apply(self, meta):
        def change():
            # Only clear the locks that exist: some firmware answers +CME ERROR to clearing an absent lock.
            try:
                state = parse_lock(cellular.at('AT+QNWLOCK="common/4g"'), cellular.at('AT+QNWLOCK="common/5g"'))
            except ValueError:
                state = dict(lte=[None], nr=True)
            if state["nr"]:
                cellular.at('AT+QNWLOCK="common/5g",0')
            if state["lte"]:
                cellular.at('AT+QNWLOCK="common/4g",0')
            if meta:
                cellular.cell_lock(lock_args(meta), verify=False)
        self.locked(change)

    def reset(self):
        self.locked(lambda: cellular.at("AT+CFUN=1,1", 5))

    def extras(self):
        return self.locked(lambda: (cellular.query("AT+QCAINFO", "+QCAINFO:"),
                                    cellular.query("AT+QRSRP", "+QRSRP:")), wait=0)

    def placement_sample(self):
        return self.locked(lambda: (cellular.query("AT+QRSRP", "+QRSRP:"),
                                    cellular.query('AT+QENG="servingcell"', "+QENG:")), wait=0)


# ---------------------------------------------------------------- supervisor

class Engine:
    """Sampling, L0 guard, trial executor, local rule and cloud policy in one state machine."""

    def __init__(self, settings, stats, modem, cloud, clock=time.time, mono=time.monotonic):
        self.settings, self.stats, self.modem, self.cloud = settings, stats, modem, cloud
        self.clock, self.mono = clock, mono
        self.ephemeral = secrets.token_hex(16)
        self.samples = deque(maxlen=1080)
        self.probe_results = deque(maxlen=360)
        self.speeds = deque(maxlen=48)
        previous_log = read_file(ram("opt-log"), [])
        self.log = deque(previous_log if isinstance(previous_log, list) else [], maxlen=500)
        self.outcomes = deque(maxlen=50)
        self.updates = []
        self.seen = {}
        self.status = {}
        self.observed = None
        self.last_sample = None
        self.serving = (None, None, {})
        self.lock = None
        self.lock_checked = False
        self.owner = None
        self.expected = "unlock"
        self.trial = None
        self.fault_since = None
        self.switch_times = deque(maxlen=16)
        self.last_switch = None
        self.cooldown = {}
        self.streak = {}
        self.pause_until = 0.0
        self.policy = None
        self.policy_ver = 0
        self.policy_fetched = False
        self.cloud_times = deque(maxlen=CLOUD_DAILY)
        self.last_cloud = None
        self.cloud_note = ""
        self.pending_trigger = None
        self.last_reset = None
        self.suggestions = {}
        self.decision = dict(text="等待数据", t=0)
        self.bands = []
        self.chains = {}
        self.capabilities = {}
        self.explored = None
        self.speed_thread = None
        self.speed_result = None
        self.last_spot_speed = None
        self.last_update = None
        self.model = JudgeModel(self.stats.data.get("model"))
        self.rng = random.Random()
        self.analysis = None
        self.exchanges = deque(maxlen=20)
        self.wifi = {}
        self.wifi_changes = {}
        self.wifi_job = None        # running scan: {started, result, thread}
        self.wifi_inline = False    # tests measure on the calling thread
        self.phase_errors = {}
        self.wifi_avoid = {}        # (radio, channel) -> wall time until which that target is skipped
        self.wifi_dfs_off = {}      # radio -> wall time until which DFS stays off after a failed radar move
        self.next_wifi = None
        self.pending_exchange = None
        self.probes = Probes()
        self.placing = False
        self.conf_mtime = None
        self.saved_at = 0
        self.flash_digest = None
        self.log_dirty = False
        path = read_file(ram("opt-path"), [])
        self.path = path if isinstance(path, list) else []   # [wall time, lock key or None while off], one per change
        start = self.mono()
        self.next = dict(status=start, probe=start + 20, extra=start + 5, lock=start + 3,
                         decision=start + 60, report=start + 3600, write=start)
        self.last_persist = start
        self.last_ram_stats = start

    # ---- small helpers
    def note(self, kind, text):
        self.log.append(dict(t=int(self.clock()), kind=kind, msg=text))
        self.log_dirty = True

    def suggest(self, text, mono):
        if mono - self.suggestions.get(text, -1e9) < 3600:
            return
        if len(self.suggestions) > 64:
            self.suggestions.clear()
        self.suggestions[text] = mono
        self.note("suggest", text)

    def salt(self):
        return bytes.fromhex(self.settings.get("salt") or self.ephemeral)

    def code(self, key):
        if key in (None, "unlock"):
            return "unlock"
        return "c:" + hmac.new(self.salt(), key.encode(), hashlib.sha256).hexdigest()[:6]

    def key_for(self, code):
        if code == "unlock":
            return "unlock"
        return next((key for key in self.stats.data["meta"] if self.code(key) == code), None)

    def device(self):
        return "d:" + hmac.new(self.salt(), b"device", hashlib.sha256).hexdigest()[:12]

    def data_ok(self):
        s = self.status
        return bool(s.get("enabled", True) and s.get("up") and (s.get("ipv4") or s.get("ipv6")))

    def config_key(self):
        return lock_key(self.lock) if self.lock is not None else self.expected

    def idle(self, mono):
        rows = [s for s in self.samples if mono - s["mono"] <= 30 and s["rx"] is not None]
        return not rows or max(s["rx"] + s["tx"] for s in rows) < IDLE_KBPS

    def fast(self, now, mono):
        recent = self.last_switch is not None and mono - self.last_switch < 300
        return bool(self.trial or self.fault_since is not None or self.placing or recent)

    def active_policy(self, now):
        if self.policy and self.policy["expires"] > now and self.settings["cloud_enabled"]:
            return self.policy
        return None

    def cellular_busy(self):
        redial = read_file(ram("redial"), {})
        scan = read_file(ram("scan"), {})
        return bool(read_file(ram("quota-hold"), {}).get("reason") or read_file(ram("trial"), {})) or redial.get("state") in ("queued", "running") \
            or scan.get("state") in ("queued", "running")

    def outage_rate(self, key, bucket, now, floor=1.5):
        h = self.stats.get(key, bucket, now)
        if not h or h["out"] < floor:
            return 0.0
        return h["out"] / max(h["w"], 1.0)

    def history(self, key, bucket, now):
        h = self.stats.get(key, bucket, now)
        return h if h and h["w"] >= HISTORY_MIN_WEIGHT else None

    def eligible(self, key, mono, min_sinr=None):
        if key == "unlock":
            return True
        if not lockable(self.stats.meta(key)) or self.cooldown.get(key, 0) > mono:
            return False
        seen = self.seen.get(key)
        if not seen or mono - seen[0] > VISIBLE_SECONDS or seen[1] is not None and seen[1] < MIN_RSRP:
            return False
        if min_sinr is not None and key == self.serving[0]:
            sinr = self.serving[2].get("sinr")
            return sinr is not None and sinr >= min_sinr
        return True

    def candidates(self, mono):
        return [key for key in self.seen if self.eligible(key, mono)]

    def recent_speed(self, mono, seconds, key=None):
        values = [s["mbps"] for s in self.speeds if mono - s["mono"] <= seconds and (key is None or s["key"] == key)]
        return round(statistics.median(values), 1) if values else None

    def kpi(self, mono, seconds):
        rows = [s for s in self.samples if mono - s["mono"] <= seconds]
        if len(rows) < 3:
            return None
        sig = [s["sig"] for s in rows if s["sig"] is not None]
        probes = [p for p in self.probe_results if mono - p["mono"] <= seconds]
        sent = sum(p["sent"] for p in probes)
        received = sum(p["received"] for p in probes)
        rtts = [r for p in probes for r in p["rtts"]]
        totals = {}
        for probe in probes:
            for ip, (count, replies) in probe.get("targets", {}).items():
                row = totals.setdefault(ip, [0, 0])
                row[0] += count
                row[1] += replies
        raw_sent = sum(s for s, _ in totals.values())
        raw_lost = sum(s-r for s, r in totals.values())

        def median(name):
            values = [s[name] for s in rows if s[name] is not None]
            return statistics.median(values) if values else None

        peaks = [s["rx"] for s in rows if s["rx"] is not None]
        return dict(n=len(rows), sig=round(statistics.fmean(sig), 3) if sig else None,
                    raw_loss=round(100 * raw_lost / raw_sent, 1) if raw_sent else None,
                    targets=totals,
                    fault=round(sum(not s["ok"] for s in rows) / len(rows), 3), drops=sum(s["drop"] for s in rows),
                    rtt50=percentile(rtts, 50), rtt95=percentile(rtts, 95),
                    loss=round(100 * (sent - received) / sent, 1) if sent else None,
                    dl=self.recent_speed(mono, seconds), rsrp=median("rsrp"), sinr=median("sinr"), rsrq=median("rsrq"),
                    peak_kbps=round(max(peaks)) if peaks else None)

    # ---- inputs
    def reload_settings(self):
        try:
            mtime = CONF.stat().st_mtime_ns
        except OSError:
            mtime = None
        if mtime == self.conf_mtime:
            return
        self.conf_mtime = mtime
        previous = self.settings["mode"]
        self.settings = load_settings()
        if self.settings["mode"] != previous:
            names = {"off": "关闭", "suggest": "只建议", "auto": "自动"}
            self.note("info", f"工作模式改为{names[self.settings['mode']]}")
            if self.settings["mode"] != "auto" and (self.trial or self.owner == "optimizer"):
                # Without the auto-mode guard, a lock set by the optimizer would be left unprotected.
                self.trial = None
                try:
                    self.apply("unlock")
                    self.note("action", "已撤销优化器设置的锁定，恢复自动选网")
                except (BlockingIOError, OSError, ValueError, subprocess.SubprocessError) as exc:
                    self.note("error", f"撤销锁定失败：{exc}")

    def read_commands(self, now, mono):
        path = ram("opt-command")
        command = read_file(path, None)
        if command is not None:
            path.unlink(missing_ok=True)
        if isinstance(command, dict) and command.get("command") == "release":
            self.pause_until = now + PAUSE
            self.trial = None
            try:
                self.apply("unlock")
                self.note("action", "已按要求恢复自动选网，自动优化暂停 24 小时")
            except (BlockingIOError, OSError, ValueError, subprocess.SubprocessError) as exc:
                self.note("error", f"恢复自动选网失败：{exc}")
            self.settle("已恢复自动选网", now)
        elif isinstance(command, dict) and command.get("command") == "wifi_scan":
            self.next_wifi = mono
        elif isinstance(command, dict) and command.get("command") == "wifi_reset":
            # The regulatory domain changed: earlier failures say nothing about the new rules.
            self.wifi_avoid.clear()
            self.wifi_dfs_off.clear()
            self.next_wifi = mono + 45
            self.note("wifi", "无线国家码已更新，无线重新加载后约 45 秒重新扫描")
        elif isinstance(command, dict) and command.get("command") == "resume":
            self.pause_until = 0.0
            self.note("info", "已恢复自动优化")
        speeds = ram("opt-speed")
        if speeds.exists():
            taking = ram("opt-speed.taking")
            os.replace(speeds, taking)
            for row in read_lines(taking):
                if isinstance(row.get("mbps"), (int, float)):
                    self.speeds.append(dict(mono=mono, mbps=row["mbps"], key=row.get("key")))
            taking.unlink(missing_ok=True)

    def on_status(self, status, now, mono):
        self.status, self.observed = status, status.get("observed")
        if not status.get("enabled", True):
            return
        ok = self.data_ok()
        drop = bool(self.last_sample and self.last_sample["ok"] and not ok)
        if ok:
            self.fault_since = None
        elif self.fault_since is None:
            self.fault_since = mono
        key, meta, metrics = serving_info(status)
        if key:
            self.stats.remember(key, meta, now)
            self.seen[key] = (mono, metrics.get("rsrp"))
        for other, meta_other, rsrp in neighbour_keys(status):
            self.seen[other] = (mono, rsrp)
            if meta_other["rat"] == "LTE" or self.stats.meta(other):
                self.stats.remember(other, meta_other, now)
        if drop:
            bucket = bucket_of(now)
            for previous in {self.last_sample.get("key"), self.last_sample.get("cfg")} - {None, "unlock"}:
                self.stats.add(previous, bucket, now, 0.0, None, None, outage=1.0)
        traffic = status.get("traffic") or {}
        traffic = {k: traffic[k] for k in ("rx", "tx") if type(traffic.get(k)) is int}
        rx = tx = None
        last = self.last_sample
        if last and len(traffic) == 2 and len(last["traffic"]) == 2 and now > last["t"]:
            delta = [traffic[k] - last["traffic"][k] for k in ("rx", "tx")]
            if min(delta) >= 0:
                rx, tx = (round(d * 8 / (now - last["t"]) / 1000, 1) for d in delta)
        sample = dict(mono=mono, t=now, ok=ok, drop=drop, key=key, cfg=self.config_key(),
                      sig=placement.signal_score(metrics["sinr"], metrics["rsrp"], metrics["rsrq"]),
                      rsrp=metrics["rsrp"], rsrq=metrics["rsrq"], sinr=metrics["sinr"], rx=rx, tx=tx, traffic=traffic)
        self.samples.append(sample)
        self.last_sample = sample
        self.serving = (key, meta, metrics)

    def collect(self, now, mono):
        result = self.probes.poll(mono)
        if result:
            self.probe_results.append(result)
        outcome, self.speed_result = self.speed_result, None
        if outcome:
            if outcome["ok"]:
                self.speeds.append(dict(mono=mono, mbps=outcome["mbps"], key=outcome["key"]))
                self.note("info", f"测速 {outcome['mbps']} Mbps（{outcome['purpose']}）")
            else:
                self.note("info", "测速未完成：" + outcome["error"])
        fast = self.fast(now, mono)
        device = self.status.get("l3_device", "")
        if self.data_ok() and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,14}", device or "") and mono >= self.next["probe"]:
            self.next["probe"] = mono + (30 if fast else 60)
            self.probes.start(probe_targets(self.status), device, mono)
        if mono >= self.next["extra"] and self.status:
            self.next["extra"] = mono + (15 if fast else 60)
            try:
                ca, chains = self.modem.extras()
                self.bands = parse_qcainfo(ca)
                self.chains = placement.parse_qrsrp(chains)
                self.capabilities.update(qcainfo=bool(ca), qrsrp=bool(chains))
            except BlockingIOError:
                self.next["extra"] = mono + 5
            except (OSError, ValueError, subprocess.SubprocessError):
                pass
        if mono >= self.next["lock"] and self.status:
            self.next["lock"] = mono + (60 if self.trial else 600)
            self.check_lock(now, mono)
        spot_due = self.last_spot_speed is None or mono - self.last_spot_speed >= 8 * 3600
        if self.settings["speedtest_url"] and spot_due and self.data_ok() and self.idle(mono) and not self.trial and not pressure.level():
            self.last_spot_speed = mono
            self.start_speed("定时抽查", now)

    def start_speed(self, purpose, now):
        if self.speed_thread and self.speed_thread.is_alive():
            return False
        settings, device, key = dict(self.settings), self.status.get("l3_device", ""), self.serving[0]

        def work():
            try:
                mbps, _ = run_speedtest(settings, device, now)
                self.speed_result = dict(ok=True, mbps=mbps, key=key, purpose=purpose)
            except (ValueError, OSError) as exc:
                self.speed_result = dict(ok=False, error=str(exc), purpose=purpose)

        self.speed_thread = threading.Thread(target=work, daemon=True)
        self.speed_thread.start()
        return True

    def check_lock(self, now, mono):
        try:
            # A routine read must not stall placement sampling behind a long modem scan.
            state = self.modem.lock_state(wait=3)
        except BlockingIOError:
            self.next["lock"] = mono + 5
            return
        except (OSError, ValueError, subprocess.SubprocessError):
            self.capabilities["lock_query"] = False
            return
        self.capabilities["lock_query"] = True
        key, first = lock_key(state), not self.lock_checked
        self.lock, self.lock_checked = state, True
        if first:
            if key != "unlock":
                self.owner, self.expected = "inherited", key
                self.stats.remember(key, lock_meta(state), now)
                self.note("info", f"启动时模组已锁定 {cell_label(key)}，沿用该锁定并纳入兜底保护")
            return
        if key != self.expected and not self.trial:
            previous, self.expected = self.expected, key
            self.owner = None if key == "unlock" else "manual"
            if key != "unlock":
                self.stats.remember(key, lock_meta(state), now)
            if self.settings["mode"] == "auto":
                self.pause_until = now + PAUSE
                self.note("info", f"检测到锁定被手动改为 {cell_label(key)}（原为 {cell_label(previous)}），自动优化暂停 24 小时")
            else:
                self.note("info", f"检测到锁定被手动改为 {cell_label(key)}")

    # ---- actions
    def apply(self, target):
        meta = None if target == "unlock" else self.stats.meta(target)
        if target != "unlock" and not lockable(meta):
            raise ValueError("缺少锁定所需的小区参数")
        try:
            self.modem.apply(meta)
        except ValueError as exc:
            # The modem may refuse a command yet already be where we want it; trust the read-back.
            try:
                reached = lock_key(self.modem.lock_state())
            except (BlockingIOError, OSError, ValueError, subprocess.SubprocessError):
                reached = None
            if reached != target:
                raise
            self.note("info", f"模组对 {cell_label(target)} 的指令回复 {exc}，回读确认已是目标状态")
        self.expected = target
        self.owner = None if target == "unlock" else "optimizer"
        try:
            self.lock = self.modem.lock_state()
        except BlockingIOError:
            self.lock = None
            return
        if lock_key(self.lock) != target:
            raise ValueError(f"模组回读为 {cell_label(lock_key(self.lock))}，与目标不一致")

    def restore(self, previous):
        for target in dict.fromkeys((previous, "unlock")):
            try:
                self.apply(target)
                return
            except (BlockingIOError, OSError, ValueError, subprocess.SubprocessError) as exc:
                self.note("error", f"恢复 {cell_label(target)} 失败：{exc}")

    def guard(self, now, mono):
        s = self.status
        if not s or not s.get("enabled", True) or self.trial or now - (s.get("observed") or 0) > 180:
            return
        if self.fault_since is None or self.cellular_busy():
            return
        down = mono - self.fault_since
        cfg = self.config_key()
        auto = self.settings["mode"] == "auto"
        if cfg != "unlock" and down >= GUARD_UNLOCK_SECONDS:
            if not auto:
                self.suggest(f"锁定 {cell_label(cfg)} 时已无数据 {int(down)} 秒，建议解锁", mono)
                return
            try:
                self.apply("unlock")
            except (BlockingIOError, OSError, ValueError, subprocess.SubprocessError) as exc:
                self.note("error", f"兜底解锁失败：{exc}")
                return
            self.cooldown[cfg] = mono + COOLDOWN
            self.stats.add(cfg, bucket_of(now), now, 0.0, None, None, outage=1.0)
            self.outcomes.append(dict(t=int(now), action="guard_unlock", cell=self.code(cfg), result="unlocked"))
            self.note("guard", f"锁定 {cell_label(cfg)} 时无数据超过 {GUARD_UNLOCK_SECONDS} 秒，已恢复自动选网")
            self.pending_trigger = "guard_unlock"
        elif (cfg == "unlock" and auto and down >= RESET_SECONDS and s.get("sim") == "READY"
              and (self.last_reset is None or mono - self.last_reset >= RESET_INTERVAL)):
            self.last_reset = mono
            try:
                self.modem.reset()
            except (BlockingIOError, OSError, ValueError, subprocess.SubprocessError) as exc:
                self.note("error", f"重启模组失败：{exc}")
                return
            self.note("guard", f"持续 {int(down // 60)} 分钟无数据，已重启模组")

    def start_trial(self, target, reason, source, explore, baseline, now, mono):
        previous = self.config_key()
        try:
            self.apply(target)
        except BlockingIOError:
            self.decision = dict(text="模组正忙，下个周期再切换", t=int(now))
            return
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            self.cooldown[target] = mono + COOLDOWN
            self.note("error", f"切换到 {cell_label(target)} 失败：{exc}")
            self.restore(previous)
            return
        self.trial = dict(target=target, previous=previous, start=mono, wall=int(now), phase="observe", settled=None,
                          baseline=baseline, dl_before=self.recent_speed(mono, 1800), source=source,
                          explore=explore, reason=reason, speed_started=False)
        self.last_switch = mono
        self.switch_times.append(now)
        self.streak.clear()
        self.note("action", f"切换到 {cell_label(target)}：{reason}")
        self.decision = dict(text=f"正在验证 {cell_label(target)}", t=int(now))

    def trial_step(self, now, mono):
        t = self.trial
        if not t:
            return
        elapsed = mono - t["start"]
        ok = self.data_ok()
        if t["phase"] == "observe":
            if ok and (t["target"] == "unlock" or self.serving[0] == t["target"]):
                if t["settled"] is None:
                    t["settled"] = mono
                if mono - t["settled"] >= SETTLE_SECONDS:
                    if t["target"] == "unlock":
                        self.finish(now, None, "数据已恢复")
                        return
                    t.update(phase="evaluate", eval_start=mono)
                    self.note("info", f"{cell_label(t['target'])} 已恢复数据，开始 {EVALUATE_SECONDS // 60} 分钟评估")
                return
            t["settled"] = None
            if not ok and elapsed >= NO_DATA_ROLLBACK:
                self.rollback(f"切换后 {int(elapsed)} 秒仍无数据", now, mono)
            elif elapsed >= OBSERVE_SECONDS:
                self.rollback("切换后未能驻留到目标小区", now, mono)
            return
        if self.fault_since is not None and mono - self.fault_since >= GUARD_UNLOCK_SECONDS:
            self.rollback(f"评估期间断网超过 {GUARD_UNLOCK_SECONDS} 秒", now, mono)
            return
        running = mono - t["eval_start"]
        if (t["dl_before"] is not None and not t["speed_started"] and running >= EVALUATE_SECONDS - 300
                and self.idle(mono)):
            t["speed_started"] = self.start_speed("切换评估", now)
        if running < EVALUATE_SECONDS:
            return
        q_new = quality(self.kpi(mono, running))
        dl_after = self.recent_speed(mono, running)
        need = -2 if t["explore"] else 0 if t["source"] == "cloud" else 2
        dl_ok = not (t["dl_before"] and dl_after) or dl_after >= 0.9 * t["dl_before"]
        detail = f"质量 {t['baseline']:.0f}→{'—' if q_new is None else f'{q_new:.0f}'} 分"
        if t["dl_before"] and dl_after:
            detail += f"，下载 {t['dl_before']}→{dl_after} Mbps"
        if q_new is not None and q_new >= t["baseline"] + need and dl_ok:
            self.finish(now, q_new, detail)
        else:
            self.rollback("评估未达标：" + detail, now, mono)

    def finish(self, now, q_new, detail):
        t, self.trial = self.trial, None
        if t["explore"]:
            self.explored = time.strftime("%Y-%m-%d", localtime(now))
        self.outcomes.append(dict(t=int(now), action="unlock" if t["target"] == "unlock" else "lock",
                                  cell=self.code(t["target"]), result="kept", q_before=t["baseline"], q_after=q_new))
        self.note("action", f"已确认 {cell_label(t['target'])}：{detail}")
        self.settle(f"已换到 {cell_label(t['target'])}", now)
        self.pending_trigger = "trial_done"

    def rollback(self, reason, now, mono):
        t, self.trial = self.trial, None
        self.cooldown[t["target"]] = mono + COOLDOWN
        self.restore(t["previous"])
        if t["explore"]:
            self.explored = time.strftime("%Y-%m-%d", localtime(now))
        self.outcomes.append(dict(t=int(now), action="lock", cell=self.code(t["target"]), result="rolled_back",
                                  q_before=t["baseline"]))
        self.note("rollback", f"已回退到 {cell_label(t['previous'])}：{reason}")
        self.settle(f"已回退到 {cell_label(t['previous'])}", now)
        self.pending_trigger = "trial_done"

    def settle(self, text, now):
        """The last analysis argued for the switch that has just ended; it says nothing about what to do next."""
        self.decision = dict(text=text, t=int(now))
        if self.analysis:
            self.analysis = dict(self.analysis, candidates=[],
                                 choice=dict(action="keep", target_label=cell_label(self.config_key()), reason=text,
                                             source="local", blocked=None, confirmations=None))

    # ---- decisions
    def update_stats(self, now, mono):
        since = self.last_update if self.last_update is not None else mono - 300
        seconds = max(60.0, min(1800.0, mono - since))
        self.last_update = mono
        window = [s for s in self.samples if mono - s["mono"] <= seconds]
        if len(window) < 3:
            return
        k = self.kpi(mono, seconds)
        q = quality(k)
        if q is None:
            return
        bucket = bucket_of(now)
        hours = (mono - window[0]["mono"] + 10) / 3600
        counts = {}
        for s in window:
            if s["key"]:
                counts[s["key"]] = counts.get(s["key"], 0) + 1
        keys = []
        dominant = max(counts, key=counts.get) if counts else None
        if dominant and counts[dominant] >= 0.8 * len(window):
            keys.append(dominant)
        if sum(s["cfg"] == "unlock" for s in window) >= 0.8 * len(window):
            keys.append("unlock")
        if dominant and dominant in keys:
            x, missing = JudgeModel.features(k["sinr"], k["rsrp"], k.get("rsrq"), now,
                                             self.outage_rate(dominant, bucket, now, floor=0.0))
            if missing < 3:
                self.model.update(x, q, now)
                self.stats.data["model"] = self.model.to_dict()
        for key in keys:
            dl = self.recent_speed(mono, seconds, None if key == "unlock" else key)
            self.stats.add(key, bucket, now, hours, q, k["sig"], k["rtt95"], k["loss"], dl)
            self.updates.append(dict(cell=self.code(key), bucket=bucket, q=q, sig=k["sig"], rtt95=k["rtt95"],
                                     loss=k["loss"], drops=k["drops"], dl=dl, w=round(hours, 3)))
        del self.updates[:-200]

    def choose(self, now, mono, q_now):
        cfg = self.config_key()
        tm = localtime(now)
        bucket = bucket_of(now)
        policy = self.active_policy(now)
        gain = (policy or {}).get("switch_if_gain_pct", self.settings["gain_percent"]) / 100
        if policy:
            slot = next((s for s in policy["slots"] if in_hours(tm.tm_hour, hours_spec(s["hours"]))), None)
            if slot:
                for code in slot["prefer"]:
                    key = self.key_for(code)
                    if key and self.eligible(key, mono, slot.get("min_sinr")):
                        if key == cfg:
                            break
                        return key, f"云端策略 v{policy['policy_ver']}：{policy['explain'] or '此时段首选'}", "cloud", False
            explore = policy.get("explore")
            if explore and self.explored != time.strftime("%Y-%m-%d", tm) and in_hours(tm.tm_hour, hours_spec(explore["window"])):
                key = self.key_for(explore["cell"])
                # Locking onto the cell that already serves us teaches nothing; skip such an "exploration".
                if key and key not in (cfg, self.serving[0]) and self.eligible(key, mono):
                    return key, "云端安排的探索：试用样本较少的小区，变差自动回退", "cloud", True
            if slot:
                return None
        if cfg != "unlock":
            risk = self.outage_rate(cfg, bucket, now)
            if tm.tm_min >= 50:
                risk = max(risk, self.outage_rate(cfg, bucket_of(now + 600), now))
            if risk >= OUTAGE_RATE:
                return "unlock", f"{cell_label(cfg)} 在这个时段有断网记录，提前恢复自动选网", "local", False
            auto = self.history("unlock", bucket, now)
            if auto and auto["q"] >= q_now * (1 + gain) and auto["q"] >= q_now + 5:
                return "unlock", f"自动选网在此时段历史质量 {auto['q']:.0f} 分，高于当前 {q_now:.0f} 分", "local", False
        rows = self.evaluate(now, mono, q_now, gain)
        options = [r for r in rows if not r["current"] and r["p_better"] is not None
                   and self.outage_rate(r["key"], bucket, now) < OUTAGE_RATE]
        best = max(options, key=lambda r: r["p_better"], default=None)
        if best and best["p_better"] >= 0.8 and (best["history_q"] is not None or self.model.n >= MODEL_READY):
            source = "local" if best["history_q"] is not None else "model"
            return best["key"], (f"判断模型：{best['label']} 比当前更好的概率 {best['p_better']:.0%}"
                                 f"（预计 {best['mean']:.0f} 分，当前 {q_now:.0f} 分）"), source, False
        today = time.strftime("%Y-%m-%d", tm)
        if (self.settings["mode"] == "auto" and self.model.n >= MODEL_READY and self.explored != today and options):
            # Thompson sampling: draw one plausible quality per candidate and try the winner if it is uncertain.
            drawn = max(options, key=lambda r: self.rng.gauss(r["mean"], math.sqrt(r["variance"])))
            if 0.3 <= drawn["p_better"] < 0.8 and math.sqrt(drawn["variance"]) >= 6:
                return drawn["key"], (f"判断模型探索：{drawn['label']} 预计 {drawn['mean']:.0f}±{math.sqrt(drawn['variance']):.0f} 分，"
                                      f"更好的概率 {drawn['p_better']:.0%}，试用后变差会自动回退"), "model", True
        return None

    def evaluate(self, now, mono, q_now, gain):
        """Score every visible lockable cell: hour-of-week history fused with the judgment model."""
        cfg = self.config_key()
        bucket = bucket_of(now)
        target = max(q_now * (1 + gain), q_now + 5)
        baseline_var = self.model.noise / 3
        serving_key, _, metrics = self.serving
        rows = []
        # The current cell is always listed as the baseline, even when its own signal is below the candidate floor.
        baseline = [cfg] if cfg != "unlock" else [serving_key] if serving_key else []
        for key in dict.fromkeys(baseline + self.candidates(mono)):
            if key == serving_key:
                sinr, rsrp, rsrq = metrics.get("sinr"), metrics.get("rsrp"), metrics.get("rsrq")
            else:
                sinr, rsrp, rsrq = None, (self.seen.get(key) or (0, None))[1], None
            x, missing = JudgeModel.features(sinr, rsrp, rsrq, now, self.outage_rate(key, bucket, now, floor=0.0))
            mean_m, var_m = self.model.predict(x, missing)
            h = self.history(key, bucket, now)
            if h:
                var_h = self.model.noise / max(1.0, h["w"] * 12)
                variance = 1 / (1 / var_m + 1 / var_h)
                mean = variance * (mean_m / var_m + h["q"] / var_h)
            else:
                mean, variance = mean_m, var_m
            current = key == cfg or cfg == "unlock" and key == serving_key
            rows.append(dict(key=key, label=cell_label(key), current=current,
                             history_q=round(h["q"], 1) if h else None, history_hours=round(h["w"], 2) if h else None,
                             outages=round(h["out"], 1) if h else None, predicted_q=round(mean_m, 1),
                             predicted_sd=round(math.sqrt(var_m), 1), mean=round(mean, 1), variance=variance,
                             expected=round(mean, 1), spread=round(math.sqrt(variance + baseline_var), 1),
                             p_better=None if current else round(normal_cdf((mean - target) / math.sqrt(variance + baseline_var)), 3),
                             visible_rsrp=(self.seen.get(key) or (0, None))[1]))
        return rows

    def gate(self, target, now, mono):
        if target == "unlock":
            return None
        quiet = hours_spec(self.settings["quiet_hours"])
        if quiet and in_hours(localtime(now).tm_hour, quiet):
            return "现在是勿扰时段"
        policy = self.active_policy(now) or {}
        dwell = 60 * policy.get("min_dwell_min", self.settings["min_dwell_minutes"])
        if self.last_switch is not None and mono - self.last_switch < dwell:
            return f"距上次切换不足 {dwell // 60} 分钟"
        if (sum(now - t < 3600 for t in self.switch_times) >= MAX_SWITCH_HOUR
                or sum(now - t < 86400 for t in self.switch_times) >= MAX_SWITCH_DAY):
            return "已达到切换次数上限"
        if self.cooldown.get(target, 0) > mono:
            return "该小区切换失败后还在冷却"
        if not self.idle(mono):
            return "当前流量较大，等待空闲"
        return None

    def decide(self, now, mono):
        self.update_stats(now, mono)
        q_now = quality(self.kpi(mono, 900))
        if self.trial or self.placing:
            return
        if q_now is None or not self.data_ok():
            self.decision = dict(text="数据不足或链路未就绪，暂不决策", t=int(now))
            return
        if now < self.pause_until:
            self.decision = dict(text="自动优化已暂停", t=int(now))
            return
        cfg = self.config_key()
        policy = self.active_policy(now)
        gain = (policy or {}).get("switch_if_gain_pct", self.settings["gain_percent"])
        choice = self.choose(now, mono, q_now)
        k = self.kpi(mono, 900) or {}
        h = self.history(cfg, bucket_of(now), now)
        self.analysis = dict(t=int(now), q_now=q_now, gain_required_pct=gain,
                             gate=round(max(q_now * (1 + gain / 100), q_now + 5), 1),
                             kpi={name: k.get(name) for name in ("sig", "rtt50", "rtt95", "loss", "drops", "fault", "dl",
                                                                 "rsrp", "sinr", "n")},
                             current=dict(label=cell_label(cfg), history_q=round(h["q"], 1) if h else None,
                                          history_hours=round(h["w"], 2) if h else None),
                             candidates=[{k2: v for k2, v in row.items() if k2 not in ("key", "variance", "mean")}
                                         for row in self.evaluate(now, mono, q_now, gain / 100)],
                             policy=dict(source="cloud" if policy else "local",
                                         version=policy["policy_ver"] if policy else None,
                                         explain=policy["explain"] if policy else ""),
                             choice=dict(action="keep", target_label=cell_label(cfg), reason="", source="local",
                                         blocked=None, confirmations=None))
        if not choice:
            self.streak.clear()
            self.decision = dict(text=f"保持 {cell_label(cfg)}（质量 {q_now:.0f} 分）", t=int(now))
            self.analysis["choice"]["reason"] = "没有候选小区达到切换门槛"
            return
        target, reason, source, explore = choice
        count = self.streak.get(target, 0) + 1
        self.streak = {target: count}
        needed = 1 if source == "cloud" or target == "unlock" or explore else 3
        label = cell_label(target)
        blocked = self.gate(target, now, mono)
        self.analysis["choice"] = dict(action="unlock" if target == "unlock" else "explore" if explore else "switch",
                                       target_label=label, reason=reason, source=source, blocked=blocked,
                                       confirmations=f"{min(count, needed)}/{needed}")
        if blocked:
            self.decision = dict(text=f"倾向切换到 {label}，但{blocked}", t=int(now))
        elif count < needed:
            self.decision = dict(text=f"倾向切换到 {label}（{count}/{needed} 次确认）：{reason}", t=int(now))
        elif self.settings["mode"] == "suggest":
            self.suggest(f"建议切换到 {label}：{reason}", mono)
            self.decision = dict(text=f"建议切换到 {label}：{reason}", t=int(now))
        else:
            self.start_trial(target, reason, source, explore, q_now, now, mono)

    # ---- cloud
    def cloud_trigger(self, now, mono):
        if self.pending_trigger:
            return self.pending_trigger
        if not self.active_policy(now):
            return "expired"
        q = quality(self.kpi(mono, 900))
        h = self.stats.get(self.config_key(), bucket_of(now), now)
        if q is not None and h and h["w"] >= 1 and q < 0.7 * h["q"]:
            return "perf_drop"
        hour = localtime(now).tm_hour
        slot = next((s for s in self.policy["slots"] if in_hours(hour, hours_spec(s["hours"]))), None)
        first = self.key_for(slot["prefer"][0]) if slot else None
        if first and first != "unlock" and not self.eligible(first, mono):
            return "cell_change"
        return None

    def cloud_state(self, trigger, now, mono):
        key, meta, metrics = self.serving
        k = self.kpi(mono, 900) or {}
        bucket = bucket_of(now)
        visible = sorted(((other, v[1]) for other, v in self.seen.items()
                          if other != key and mono - v[0] <= VISIBLE_SECONDS and v[1] is not None),
                         key=lambda item: -item[1])[:6]
        history = []
        for cell in list(self.stats.data["cells"]):
            h = self.stats.get(cell, bucket, now)
            if h and h["w"] > 0.05:
                history.append(dict(cell=self.code(cell), q=round(h["q"], 1), w=round(h["w"], 2),
                                    out=round(h["out"], 2), dl=None if h["dl"] is None else round(h["dl"], 1)))
        return dict(device=self.device(), ts=int(now), trigger=trigger, bucket=bucket,
                    config=self.code(self.config_key()),
                    serving=dict(rat=metrics.get("tech"), cell=self.code(key) if key else None, band=metrics.get("band"),
                                 rsrp=metrics.get("rsrp"), rsrq=metrics.get("rsrq"), sinr=metrics.get("sinr"),
                                 ca=self.bands, lockable=lockable(meta)),
                    neighbors=[dict(cell=self.code(other), rat=other.split(":")[0], rsrp=rsrp,
                                    lockable=lockable(self.stats.meta(other))) for other, rsrp in visible],
                    kpi_15m=dict(q=quality(k), sig=k.get("sig"), rtt_ms_p95=k.get("rtt95"), loss_pct=k.get("loss"),
                                 drops=k.get("drops"), dl_mbps=k.get("dl")),
                    history=sorted(history, key=lambda h: -h["w"])[:8],
                    last_action=self.outcomes[-1] if self.outcomes else None, policy_ver=self.policy_ver)

    def begin_exchange(self, kind, mode, trigger, request, now, mono):
        self.pending_exchange = dict(t=int(now), kind=kind, mode=mode, trigger=trigger, ok=None, latency_ms=None,
                                     usage=None, request=request, response=None, raw_text=None, error=None, started=mono)

    def end_exchange(self, kind, ok, data):
        exchange, self.pending_exchange = self.pending_exchange, None
        if not exchange or exchange["kind"] != kind:
            exchange = dict(t=int(self.clock()), kind=kind, mode=self.settings["cloud_mode"], trigger=None, ok=None,
                            latency_ms=None, usage=None, request=None, response=None, raw_text=None, error=None,
                            started=self.mono())
        exchange["ok"] = ok
        exchange["latency_ms"] = int((self.mono() - exchange.pop("started")) * 1000)
        if not ok:
            exchange["error"] = str(data)
        elif kind == "direct":
            exchange["response"], exchange["usage"] = data[0], data[1]
            exchange["latency_ms"] = data[2]
            exchange["raw_text"] = data[3][:8000] if len(data) > 3 and isinstance(data[3], str) else None
        else:
            exchange["response"] = data
        self.exchanges.append(exchange)

    def cloud_result(self, outcome, now):
        kind, ok, data = outcome
        self.end_exchange(kind, ok, data)
        names = {"policy": "读取策略", "decide": "请求决策", "report": "上报统计", "direct": "调用模型"}
        if not ok:
            self.cloud_note = f"{names[kind]}失败：{data}"
            if kind != "report":
                self.note("cloud", self.cloud_note)
            return
        if kind == "report":
            self.cloud_note = "已上报统计"
            return
        if kind == "direct":
            policy, usage, latency = data[:3]
            data = dict(policy, policy_ver=self.policy_ver + 1)
            self.cloud_note = f"模型用时 {latency / 1000:.1f} 秒，输入 {usage.get('input', 0)} / 输出 {usage.get('output', 0)} token"
        if not isinstance(data, dict) or "policy" in data and data["policy"] is None or not data:
            self.cloud_note = "中转暂无策略"
            return
        try:
            policy = validate_policy(data, self.policy_ver)
        except ValueError as exc:
            self.cloud_note = f"策略被拒绝：{exc}"
            self.note("cloud", self.cloud_note)
            return
        policy["expires"] = now + 60 * policy["ttl_min"]
        self.policy, self.policy_ver = policy, policy["policy_ver"]
        if kind != "direct":
            self.cloud_note = f"已收到策略 v{policy['policy_ver']}"
        self.note("cloud", f"收到云端策略 v{policy['policy_ver']}，有效 {policy['ttl_min']} 分钟"
                  + (f"：{policy['explain']}" if policy["explain"] else ""))

    def cloud_step(self, now, mono):
        s = self.settings
        direct = s["cloud_mode"] == "direct"
        ready = s["provider_base_url"] and s["provider_model"] if direct else s["cloud_url"]
        if not (s["cloud_enabled"] and ready):
            return
        outcome = self.cloud.take()
        if outcome:
            self.cloud_result(outcome, now)
        if self.cloud.busy:
            return
        base, token = s["cloud_url"], s["cloud_token"]
        if not direct and not self.policy_fetched:
            self.policy_fetched = True
            if self.cloud.submit("policy", "GET", base + "/v1/policy?device=" + self.device(), token):
                self.begin_exchange("policy", "relay", "startup", {"device": self.device()}, now, mono)
            return
        trigger = self.cloud_trigger(now, mono)
        calls = sum(now - t < 86400 for t in self.cloud_times)
        spaced = self.last_cloud is None or mono - self.last_cloud >= CLOUD_MIN_INTERVAL
        if trigger and spaced and calls < CLOUD_DAILY and self.data_ok():
            state, provider, scope = self.cloud_state(trigger, now, mono), provider_config(s), self.device() + "|decide"
            if direct:
                submitted = self.cloud.call("direct", lambda: llm.decide_full(provider, state, scope=scope))
            else:
                submitted = self.cloud.submit("decide", "POST", base + "/v1/decide", token, state)
            if submitted:
                self.begin_exchange("direct" if direct else "decide", "direct" if direct else "relay", trigger, state, now, mono)
                self.last_cloud = mono
                self.cloud_times.append(now)
                self.pending_trigger = None
            return
        if not direct and mono >= self.next["report"] and (self.updates or self.outcomes):
            self.next["report"] = mono + 3600
            payload = dict(device=self.device(), ts=int(now), cells=self.updates[-200:], outcomes=list(self.outcomes)[-20:])
            if self.cloud.submit("report", "POST", base + "/v1/report", token, payload):
                self.begin_exchange("report", "relay", "hourly", payload, now, mono)
                self.updates = []

    # ---- placement sampling
    def placement_tick(self, now):
        session = read_file(ram("opt-placement"), None)
        if not (isinstance(session, dict) and session.get("until", 0) > now):
            self.placing = False
            return False
        self.placing = True
        try:
            qrsrp, serving = self.modem.placement_sample()
        except (BlockingIOError, OSError, ValueError, subprocess.SubprocessError):
            return True
        chains = placement.parse_qrsrp(qrsrp)
        _, _, metrics = serving_info(dict(signals=cellular.signal_rows(serving), serving=serving))
        metric = placement.antenna_metric(chains)
        rsrp = metrics["rsrp"] if metrics["rsrp"] is not None else metric
        sample = dict(t=round(now, 2), score=placement.live_score(metrics["sinr"], rsrp), metric=metric,
                      rsrp=rsrp, rsrq=metrics["rsrq"], sinr=metrics["sinr"], tech=metrics["tech"], ant=chains)
        append_line(ram("opt-trace"), sample)
        write_file(ram("opt-live"), dict(sample, until=session["until"]))
        return True

    # ---- outputs
    def describe(self, now, mono):
        mode = self.settings["mode"]
        k = self.kpi(mono, 900)
        cfg = self.config_key()
        key, _, metrics = self.serving
        if mode == "off":
            state = "已关闭"
        elif now < self.pause_until:
            state = "已暂停，" + time.strftime("%m-%d %H:%M", localtime(self.pause_until)) + " 自动恢复"
        elif not self.status:
            state = "等待蜂窝状态"
        elif mode == "suggest":
            state = "学习中（只建议，不改设置）"
        else:
            state = "自动优化中"
        trial = None
        if self.trial:
            t = self.trial
            trial = dict(target=cell_label(t["target"]), previous=cell_label(t["previous"]), phase=t["phase"],
                         elapsed=int(mono - t["start"]), reason=t["reason"], baseline=t["baseline"],
                         evaluated=int(mono - t["eval_start"]) if t["phase"] == "evaluate" else None,
                         evaluate_seconds=EVALUATE_SECONDS)
        bucket = bucket_of(now)
        candidates = []
        for other in dict.fromkeys([cfg] + self.candidates(mono)):
            h = self.stats.get(other, bucket, now)
            candidates.append(dict(label=cell_label(other), current=other == cfg,
                                   q=None if not h else round(h["q"], 1), hours=None if not h else round(h["w"], 2),
                                   outages=None if not h else round(h["out"], 1)))
        policy = self.active_policy(now)
        return dict(observed=int(now), mode=mode, state=state,
                    config=dict(label=cell_label(cfg), owner=self.owner), trial=trial, decision=self.decision,
                    serving=dict(label=cell_label(key), tech=metrics.get("tech"), band=metrics.get("band"),
                                 rsrp=metrics.get("rsrp"), rsrq=metrics.get("rsrq"), sinr=metrics.get("sinr"),
                                 ca="+".join(self.bands)),
                    kpi=dict(k or {}, q=quality(k)),
                    policy=dict(source="cloud" if policy else "local", version=policy["policy_ver"] if policy else None,
                                expires=int(policy["expires"]) if policy else None,
                                explain=policy["explain"] if policy else ""),
                    cloud=dict(enabled=self.settings["cloud_enabled"], note=self.cloud_note,
                               mode=self.settings["cloud_mode"],
                               model=self.settings["provider_model"] if self.settings["cloud_mode"] == "direct" else "",
                               calls_today=sum(now - t < 86400 for t in self.cloud_times)),
                    switches_today=sum(now - t < 86400 for t in self.switch_times),
                    pause_until=int(self.pause_until) if self.pause_until > now else 0,
                    sampling=15 if self.fast(now, mono) else 60, saved=self.saved_at,
                    candidates=candidates[:6], chains=self.chains, capabilities=self.capabilities)

    def wifi_step(self, now, mono):
        """Scan neighbouring Wi-Fi every 30 minutes and move a radio to a clearly quieter channel.

        The scans take up to a minute (longer while a radio restarts), so they run in a worker thread; the
        main loop keeps guarding the link and publishing, and applies the result once the worker is done.
        """
        if not self.settings["wifi_enabled"] or self.placing:
            return
        job = self.wifi_job
        if job is not None:
            if job["thread"].is_alive():
                return
            self.wifi_job = None
            self.apply_wifi(job, now, mono)
            return
        if self.next_wifi is None:
            self.next_wifi = mono + 120
        if mono < self.next_wifi:
            return
        if pressure.level() >= 2:
            self.next_wifi = mono + 30
            return
        self.next_wifi = mono + WIFI_SCAN_SECONDS
        job = dict(started=int(now), result=None)
        if self.wifi_inline:
            job["result"] = measure_wifi()
            self.apply_wifi(job, now, mono)
            return
        job["thread"] = threading.Thread(target=lambda: job.update(result=measure_wifi()), daemon=True)
        self.wifi_job = job
        job["thread"].start()

    def apply_wifi(self, job, now, mono):
        result = job["result"] or dict(error="无线扫描异常结束")
        if result.get("error"):
            self.note("error", result["error"])
            return
        for item in result["radios"]:
            radio = item["radio"]
            name = radio["radio"]
            entry = dict(radio=name, band=radio["band"], ifname=radio["ifname"], configured=radio["configured"],
                         width=radio["width"], last_scan=job["started"],
                         last_change=self.wifi.get(name, {}).get("last_change"), country=radio.get("country"))
            in_china = radio.get("country") == "CN"
            reg_country, dfs_region = item.get("reg") or (None, None)
            entry.update(reg_country=reg_country, dfs_region=dfs_region)
            if not radio.get("country") and radio["band"] == "5g":
                entry["region_note"] = "无线国家码未设置，请在扫描按钮旁选择设备所在地区。"
            band = "2.4G" if radio["band"] == "2g" else "5G"
            if item.get("error"):
                self.wifi[name] = dict(entry, error=f"扫描失败：{item['error']}")
                continue
            current, neighbours = item["current"], item["neighbours"]
            try:
                self.check_wifi_change(name, band, current, entry, now)
                dfs_off = self.wifi_dfs_off.get(name, 0) > now
                # Without a DFS region the radar check cannot run; a DFS move would only bounce back.
                no_region = dfs_region == "UNSET"
                if no_region and self.settings["wifi_allow_dfs"] and radio["band"] == "5g":
                    entry["dfs_note"] = "当前生效的无线规则没有 DFS 区域，DFS 信道不可用"
                allowed = wifi.regional(radio["band"], item["allowed"], in_china)
                rows, here = wifi.evaluate(radio, current, neighbours, allowed, item["busy"],
                                           self.settings["wifi_allow_dfs"] and not dfs_off and not no_region)
            except (ValueError, KeyError, TypeError) as exc:
                self.wifi[name] = dict(entry, error=f"扫描失败：{exc}")
                continue
            if dfs_off and self.settings["wifi_allow_dfs"]:
                entry["dfs_off_until"] = int(self.wifi_dfs_off[name])
            entry.update(channel=current, clients=item["clients"], neighbors=len(neighbours),
                         candidates=rows[:10], current=here, error=None)
            target = wifi.better([r for r in rows if self.wifi_avoid.get((name, r["channel"]), 0) <= now], here)
            changes = [t for t in self.wifi_changes.get(name, []) if now - t < 86400]
            last = changes[-1] if changes else None
            if not target:
                entry["decision"] = dict(t=int(now), text=f"{band} 保持信道 {current}（干扰分 {here['score'] if here else '—'}）")
            elif last is not None and now - last < WIFI_DWELL:
                entry["decision"] = dict(t=int(now), text=f"{band} 倾向信道 {target['channel']}，距上次调整不足 6 小时")
            elif len(changes) >= WIFI_MAX_DAY:
                entry["decision"] = dict(t=int(now), text=f"{band} 倾向信道 {target['channel']}，今日已调整 {WIFI_MAX_DAY} 次")
            else:
                reason = (f"{band} 信道 {current} 干扰分 {here['score']}（{here['aps']} 个 AP），"
                          f"信道 {target['channel']} 为 {target['score']}（{target['aps']} 个 AP）")
                busy_clients = entry["clients"] is None or entry["clients"] > 0
                if self.settings["mode"] != "auto":
                    # Switching follows the optimizer mode; with the optimizer off Wi-Fi only advises.
                    self.suggest(f"建议把 {reason}，切到 {target['channel']}", mono)
                    entry["decision"] = dict(t=int(now), text=f"建议切换：{reason}")
                elif target["dfs"] and busy_clients:
                    # A DFS move restarts the radio for the radar check; wait until nobody is connected.
                    waiting = "终端数未知" if entry["clients"] is None else f"{entry['clients']} 个终端在线"
                    entry["decision"] = dict(t=int(now), text=f"{band} DFS 信道 {target['channel']} 更干净，切换需雷达检测"
                                                             f"约 1 分钟会断线，{waiting}，等无终端时再切")
                else:
                    try:
                        wifi.switch(radio, target, force=target["dfs"])
                    except (OSError, ValueError, subprocess.SubprocessError) as exc:
                        entry["decision"] = dict(t=int(now), text=f"{band} 切换信道失败：{exc}")
                        self.note("error", f"{band} 切换信道失败：{exc}")
                    else:
                        self.wifi_changes[name] = changes + [now]
                        entry["last_change"] = dict(t=int(now), previous=current, channel=target["channel"],
                                                    channels=target["channels"], method="cac" if target["dfs"] else "csa")
                        if target["dfs"]:
                            entry["decision"] = dict(t=int(now), text=f"正在切换（DFS 雷达检测约 1 分钟）：{reason}")
                            self.note("wifi", f"把 {reason}，切到 DFS 信道 {target['channel']}；无终端在线，"
                                              "射频重启做雷达检测，约 1 分钟后恢复")
                        else:
                            entry["decision"] = dict(t=int(now), text=f"已切换：{reason}")
                            self.note("wifi", f"已用信道切换通告把 {reason}，切到 {target['channel']}，终端不断线")
            self.wifi[name] = entry

    def check_wifi_change(self, name, band, current, entry, now):
        """On the first scan after a switch, confirm the radio really runs on the new channel.

        A DFS move can fail its radar check, and a wireless reload puts the configured channel back; either way
        retrying would just repeat the outage, so the target (and DFS, after a radar move) is set aside.
        """
        last = entry.get("last_change")
        if not last or last.get("result") or current is None:
            return
        last = dict(last)
        if current in last.get("channels", [last["channel"]]):
            last["result"] = "ok"
        else:
            last["result"] = "reverted"
            self.wifi_avoid[(name, last["channel"])] = now + WIFI_AVOID
            if last.get("method") == "cac":
                self.wifi_dfs_off[name] = now + WIFI_DFS_OFF
                self.note("error", f"{band} 切到 DFS 信道 {last['channel']} 未生效，射频现在在信道 {current}"
                                   "（雷达检测未通过或配置被重新加载），7 天内不再自动使用 DFS")
            else:
                self.note("error", f"{band} 切到信道 {last['channel']} 未生效，射频现在在信道 {current}"
                                   "（可能无线配置被重新加载），24 小时内不再尝试该信道")
        entry["last_change"] = last

    def track(self, now):
        """Remember which configuration was in force, so the page can draw today's route."""
        if self.settings["mode"] != "off" and not self.lock_checked:
            return
        key = None if self.settings["mode"] == "off" else self.config_key()
        if self.path and self.path[-1][1] == key or not self.path and key is None:
            return
        midnight = now - self.day_seconds(now)
        # Keep the entry that was already in force at midnight; drop the ones it replaced.
        while len(self.path) > 1 and self.path[1][0] <= midnight or len(self.path) >= 64:
            self.path.pop(0)
        self.path.append([int(now), key])
        write_file(ram("opt-path"), self.path)

    @staticmethod
    def day_seconds(now):
        tm = localtime(now)
        return tm.tm_hour * 3600 + tm.tm_min * 60 + tm.tm_sec

    def lanes(self, now, mono):
        """Hour-by-hour quality of the cells worth comparing, and the configurations used today."""
        current = self.config_key()
        midnight = now - self.day_seconds(now)
        keep = [k for k in (current, self.trial and self.trial["target"], self.trial and self.trial["previous"]) if k]
        # Whatever was used today needs a row, otherwise the route could not be drawn.
        keep += [k for i, (t, k) in enumerate(self.path)
                 if k and (i + 1 == len(self.path) or self.path[i + 1][0] > midnight)][::-1][:4]
        keep += self.candidates(mono)
        today = bucket_of(now)[:2]
        # Weight decays with one factor per entry, so ranking needs the decayed value only for today's buckets.
        weight = {}
        for key, buckets in self.stats.data["cells"].items():
            weight[key] = sum(e["w"] * 0.5 ** (max(0.0, now - e["t"]) / HALF_LIFE)
                              for b, e in buckets.items() if b[:2] == today)
        ranked = sorted(weight, key=lambda k: -weight[k])
        keys = list(dict.fromkeys(["unlock"] + keep + [k for k in ranked if weight[k] > 0.05]))[:6]
        rows = []
        for key in keys:
            seen = self.seen.get(key)
            row = dict(label=cell_label(key), current=key == current,
                       rsrp=seen[1] if seen and mono - seen[0] <= VISIBLE_SECONDS else None)
            for day in ("wd", "we"):
                hours = [self.stats.get(key, f"{day}{h:02d}", now) for h in range(24)]
                row[day] = [None if not e or e["w"] <= 0.05 else [round(e["q"]), round(e["w"], 1)] for e in hours]
            rows.append(row)
        elapsed = now - midnight
        route = [[round(max(0, t - midnight) / 3600, 3), None if key is None else cell_label(key)]
                 for i, (t, key) in enumerate(self.path)
                 if t >= midnight or i + 1 == len(self.path) or self.path[i + 1][0] > midnight]
        return dict(day=today, now=round(elapsed / 3600, 3), cells=rows, route=route)

    def insights(self, now, mono):
        model = self.model.summary()
        today = time.strftime("%Y-%m-%d", localtime(now))
        model["explore"] = dict(today=1 if self.explored == today else 0, budget=EXPLORE_BUDGET)
        return dict(analysis=self.analysis, model=model, exchanges=list(reversed(self.exchanges)),
                    lanes=self.lanes(now, mono),
                    wifi=dict(enabled=self.settings["wifi_enabled"], allow_dfs=self.settings["wifi_allow_dfs"],
                              scanning=self.wifi_job["started"] if self.wifi_job else None,
                              radios=[self.wifi[k] for k in sorted(self.wifi)]))

    def persist(self, now, mono, force=False):
        if force or mono - self.last_ram_stats >= 300:
            self.last_ram_stats = mono
            write_file(ram("opt-stats"), self.stats.snapshot())
        if force or mono - self.last_persist >= PERSIST_SECONDS:
            self.last_persist = mono
            snapshot = self.stats.snapshot()
            digest = hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest()
            if (snapshot["cells"] or snapshot["meta"]) and digest != self.flash_digest:
                write_file(STATS, dict(snapshot, saved=int(now)), durable=True)
                self.flash_digest, self.saved_at = digest, int(now)

    def publish(self, now, mono, placing):
        if mono < self.next["write"]:
            return
        self.next["write"] = mono + 5
        write_file(ram("opt-status"), self.describe(now, mono))
        write_file(ram("opt-insights"), self.insights(now, mono))
        if self.log_dirty:
            write_file(ram("opt-log"), list(self.log))
            self.log_dirty = False
        if self.settings["mode"] != "off" and self.fast(now, mono) or placing:
            write_file(ram("opt-fast"), {"until": int(now) + 60})

    def step(self):
        now, mono = self.clock(), self.mono()
        self.read_commands(now, mono)
        placing = self.placement_tick(now)
        if mono >= self.next["status"]:
            self.next["status"] = mono + 5
            self.reload_settings()
            status = read_file(ram("status"), {})
            if status.get("observed") != self.observed:
                self.on_status(status, now, mono)
        if self.settings["mode"] != "off":
            # Each phase is isolated: one failing step must not starve the guard, the cloud or Wi-Fi.
            self.phase(self.collect, now, mono)
            self.phase(self.guard, now, mono)
            self.phase(self.trial_step, now, mono)
            if mono >= self.next["decision"]:
                self.next["decision"] = mono + 60 * self.settings["decision_minutes"]
                self.phase(self.decide, now, mono)
            self.phase(self.cloud_step, now, mono)
        # Wi-Fi has its own switch; it does not depend on the cellular mode.
        self.phase(self.wifi_step, now, mono)
        self.track(now)
        self.persist(now, mono)
        self.publish(now, mono, placing)
        return placing

    def phase(self, fn, now, mono):
        try:
            fn(now, mono)
        except Exception as exc:  # noqa: BLE001 - reported once per 10 minutes, the loop goes on
            text = f"优化服务异常（{getattr(fn, '__name__', 'step')}）：{type(exc).__name__}: {exc}"
            if mono - self.phase_errors.get(text, -1e9) >= 600:
                self.phase_errors[text] = mono
                self.note("error", text)
                print(text, file=sys.stderr, flush=True)

    def shutdown(self):
        for proc in self.probes.procs:
            proc.kill()
        self.persist(self.clock(), self.mono(), force=True)
        if self.log_dirty:
            write_file(ram("opt-log"), list(self.log))


def serve():
    setup_timezone()
    RUN.mkdir(mode=0o700, parents=True, exist_ok=True)
    stats = Stats(read_file(ram("opt-stats"), None) or read_file(STATS, None))
    engine = Engine(load_settings(), stats, Modem(), Cloud())
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    signal.signal(signal.SIGINT, lambda *_: stopping.set())
    last_error = {}
    while not stopping.is_set():
        placing = False
        try:
            placing = engine.step()
        except Exception as exc:  # noqa: BLE001 - the guard must keep running; procd gives up after repeated crashes
            text = f"优化服务异常：{type(exc).__name__}: {exc}"
            if time.monotonic() - last_error.get(text, -1e9) >= 600:
                last_error[text] = time.monotonic()
                engine.note("error", text)
                print(text, file=sys.stderr, flush=True)
        stopping.wait(0.4 if placing else 1.0)
    engine.shutdown()


# ---------------------------------------------------------------- rpc

def placement_state(now):
    session = read_file(ram("opt-placement"), {})
    active = isinstance(session, dict) and session.get("until", 0) > now
    return dict(active=active, session=session if active else {},
                live=read_file(ram("opt-live"), {}) if active else {}, spots=read_file(ram("opt-spots"), []))


def valid_headings(value):
    if not isinstance(value, list) or len(value) > 3000:
        raise ValueError("方向数据无效")
    for item in value:
        if (not isinstance(item, list) or len(item) != 2
                or any(type(v) not in (int, float) or not math.isfinite(v) for v in item)
                or not 0 <= item[0] <= 3600000 or not -720 <= item[1] <= 720):
            raise ValueError("方向数据无效")
    return value


def placement_action(args, now):
    action = args.get("action")
    if action == "start":
        RUN.mkdir(mode=0o700, parents=True, exist_ok=True)
        ram("opt-trace").write_text("")
        write_file(ram("opt-spots"), [])
        write_file(ram("opt-placement"), dict(started=now, until=now + PLACEMENT_SECONDS))
        write_file(ram("opt-fast"), {"until": int(now) + PLACEMENT_SECONDS})
        return placement_state(now)
    if action == "stop":
        ram("opt-placement").unlink(missing_ok=True)
        return placement_state(now)
    session = read_file(ram("opt-placement"), {})
    if not (isinstance(session, dict) and session.get("until", 0) > now):
        raise ValueError("请先开始摆放向导")
    if action == "rotate_start":
        session["rotate_start"] = now
        session.pop("rotation", None)
        write_file(ram("opt-placement"), session)
        return placement_state(now)
    if action == "rotate_stop":
        start = session.pop("rotate_start", None)
        if start is None:
            raise ValueError("请先开始旋转扫描")
        turns = args.get("turns")
        if type(turns) is not int or not 1 <= turns <= 3:
            raise ValueError("圈数须为 1~3")
        result = placement.rotation_result(read_lines(ram("opt-trace")), start, now, turns,
                                           valid_headings(args.get("headings", [])))
        session["rotation"] = result
        write_file(ram("opt-placement"), session)
        return dict(placement_state(now), rotation=result)
    spots = read_file(ram("opt-spots"), [])
    if action == "spot":
        label = args.get("label") or f"位置 {len(spots) + 1}"
        if not isinstance(label, str) or len(label) > 24 or not label.isprintable():
            raise ValueError("位置名称须为 24 个以内的可显示字符")
        summary = placement.spot_summary(read_lines(ram("opt-trace")), now)
        if not summary:
            raise ValueError("采样不足：请在新位置静置 10 秒后再记录")
        entry = dict(summary, label=label.strip() or f"位置 {len(spots) + 1}", t=int(now))
        entry.update(placement.compare_spot(entry, spots))
        spots.append(entry)
        write_file(ram("opt-spots"), spots[-30:])
        return dict(placement_state(now), comparison=entry)
    if action == "speedtest":
        status = read_file(ram("status"), {})
        mbps, _ = run_speedtest(load_settings(), status.get("l3_device", ""), now)
        append_line(ram("opt-speed"), {"mbps": mbps, "key": None})
        if spots:
            spots[-1]["mbps"] = mbps
            write_file(ram("opt-spots"), spots)
        return dict(placement_state(now), mbps=mbps)
    if action == "reset":
        write_file(ram("opt-spots"), [])
        return placement_state(now)
    raise ValueError("未知的摆放操作")


def main(method, args):
    now = time.time()
    if method == "optStatus":
        log = read_file(ram("opt-log"), [])
        return dict(settings=public(load_settings()),
                    status=read_file(ram("opt-status"), {}) or dict(state="等待优化服务启动"),
                    log=list(reversed(log[-80:])) if isinstance(log, list) else [])
    if method == "saveOptimizer":
        with file_lock("opt-settings.lock"):
            settings = validate(args, load_settings())
            write_file(CONF, settings, durable=True)
        return dict(settings=public(settings))
    if method == "optInsights":
        data = read_file(ram("opt-insights"), None)
        if not isinstance(data, dict):
            stats = read_file(ram("opt-stats"), None) or read_file(STATS, None) or {}
            model = JudgeModel(stats.get("model")).summary()
            model["explore"] = dict(today=None, budget=EXPLORE_BUDGET)
            settings = load_settings()
            data = dict(analysis=None, model=model, exchanges=[], lanes=None,
                        wifi=dict(enabled=settings["wifi_enabled"], allow_dfs=settings["wifi_allow_dfs"], radios=[]))
        test = read_file(ram("opt-test-exchange"), None)
        if isinstance(test, dict):
            data["exchanges"] = sorted([test] + list(data.get("exchanges") or []), key=lambda e: -e.get("t", 0))[:20]
        return data
    if method in ("optModels", "optTestModel"):
        provider = check_provider(args, load_settings(), method == "optTestModel")
        try:
            if method == "optModels":
                items, truncated = llm.list_models(provider)
                return dict(models=[dict(id=model, name=name) for model, name in items], truncated=truncated)
            policy, usage, latency, text = llm.decide_full(provider, llm.SAMPLE_STATE, scope="test")
        except llm.ModelError as exc:
            write_file(ram("opt-test-exchange"), dict(t=int(now), kind="test", mode="direct", trigger="manual", ok=False,
                                                      latency_ms=None, usage=None, request=llm.SAMPLE_STATE,
                                                      response=None, raw_text=None, error=str(exc)))
            raise ValueError(str(exc)) from exc
        write_file(ram("opt-test-exchange"), dict(t=int(now), kind="test", mode="direct", trigger="manual", ok=True,
                                                  latency_ms=latency, usage=usage, request=llm.SAMPLE_STATE,
                                                  response=policy, raw_text=text[:8000], error=None))
        return dict(ok=True, latency_ms=latency, policy=policy, usage=usage)
    if method == "saveWifi":
        if type(args.get("enabled")) is not bool or type(args.get("allow_dfs")) is not bool:
            raise ValueError("开关值无效")
        with file_lock("opt-settings.lock"):
            settings = dict(load_settings(), wifi_enabled=args["enabled"], wifi_allow_dfs=args["allow_dfs"])
            if not settings.get("salt"):
                settings["salt"] = secrets.token_hex(16)
            write_file(CONF, settings, durable=True)
        return dict(settings=public(settings))
    if method == "optCommand":
        command = args.get("command")
        if command == "wifi_scan":
            if pressure.level() >= 2:
                raise ValueError("内存压力较高，暂缓无线扫描")
            if not load_settings()["wifi_enabled"]:
                raise ValueError("请先启用无线信道优化")
            write_file(ram("opt-command"), {"command": command, "t": int(now)})
            return {"queued": command}
        if command in ("release", "resume"):
            if load_settings()["mode"] == "off":
                raise ValueError("请先开启智能优化")
            write_file(ram("opt-command"), {"command": command, "t": int(now)})
            return {"queued": command}
        if command == "wifi_country":
            country = args.get("country", "CN")
            if country not in ("CN", "HK", "TW", "JP", "SG", "US", "GB", "DE"):
                raise ValueError("请选择支持的国家或地区")
            radios = set_wifi_country(country)
            write_file(ram("opt-command"), {"command": "wifi_reset", "t": int(now)})
            return {"country": country, "radios": radios}
        if command == "diagnose":
            return {"text": diagnose()}
        if command == "speedtest":
            status = read_file(ram("status"), {})
            mbps, _ = run_speedtest(load_settings(), status.get("l3_device", ""), now)
            append_line(ram("opt-speed"), {"mbps": mbps, "key": serving_info(status)[0]})
            return {"mbps": mbps}
        raise ValueError("未知命令")
    if method == "placementStatus":
        return placement_state(now)
    if method == "placement":
        with file_lock("opt-placement.lock"):
            return placement_action(args, now)
    raise ValueError("未知操作")


if __name__ == "__main__":
    os.umask(0o077)
    setup_timezone()
    if sys.argv[1] == "monitor":
        serve()
    else:
        try:
            result = main(sys.argv[1], json.load(sys.stdin))
        except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError) as exc:
            result = {"error": str(exc) or "操作失败"}
        except Exception as exc:  # noqa: BLE001 - rpcd shows an empty reply as "ubus code 5"; report the cause instead
            import traceback
            try:
                subprocess.run(["logger", "-t", "c8-optimizer", traceback.format_exc()[-1500:]], check=False, timeout=5)
            except (OSError, subprocess.SubprocessError):
                pass
            result = {"error": f"优化服务内部错误：{type(exc).__name__}: {exc}（详情见 logread -e c8-optimizer）"}
        print(json.dumps(result, ensure_ascii=False))
