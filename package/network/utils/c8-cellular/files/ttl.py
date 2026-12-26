#!/usr/bin/python3
"""Apply opt-in TTL and hop-limit values to forwarded C8 cellular traffic."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from nat6 import BOARD, NET, RUN, call, read, valid_dev, write


CONF = Path("/etc/c8-cellular/ttl.json")
RULES = RUN / "ttl.rules"
STATE = RUN / "ttl-status"
OWNER = RUN / "ttl-owner"
CHAIN = "mangle_postrouting"
COMMENT = "c8-cellular TTL"
DEFAULT = dict(enabled=False, ttl=0, hop_limit=0)
BOARDS = ("nradio,c8-660", "nradio,c8-660-64m")
DRIVERS = {"qmi_wwan", "cdc_ether", "cdc_ncm"}


def config(args):
    enabled, ttl, limit = (args[key] for key in ("enabled", "ttl", "hop_limit"))
    if type(enabled) is not bool or any(type(n) is not int or not 0 <= n <= 255 for n in (ttl, limit)):
        raise ValueError("TTL 和跳数限制须为 0 至 255 的整数")
    if enabled and not (ttl or limit):
        raise ValueError("开启时至少配置 IPv4 或 IPv6 中的一项")
    return dict(enabled=enabled, ttl=ttl, hop_limit=limit)


def discover():
    interfaces = json.loads(call("ubus", "call", "network.interface", "dump"))["interface"]
    devices = {i["interface"]: i.get("l3_device") for i in interfaces if i.get("up")}
    lan, dev = devices.get("lan"), devices.get("cellular")
    if not valid_dev(lan) or not valid_dev(dev) or lan == dev:
        return None
    node = NET / dev / "device"
    if (node / "driver").resolve().name not in DRIVERS:
        return None
    usb = next((p for p in node.resolve().parents if (p / "idVendor").exists()), None)
    if not usb or (usb / "idVendor").read_text().strip().lower() != "2c7c":
        return None
    return lan, int((NET / lan / "ifindex").read_text()), dev, int((NET / dev / "ifindex").read_text())


def render(settings, link):
    lan, lan_index, dev, dev_index = link
    scope = f'iifname "{lan}" meta iif {lan_index} oifname "{dev}" meta oif {dev_index}'
    rules = {}
    for key, field, exclusion in (
        ("ttl", "ip ttl", "ip daddr != { 169.254.0.0/16, 224.0.0.0/4, 255.255.255.255 }"),
        ("hop_limit", "ip6 hoplimit", "ip6 daddr != { fe80::/10, ff00::/8 }"),
    ):
        value = settings[key]
        if value:
            tag = f"{COMMENT} {key} {lan_index} {dev_index} {value}"
            rules[tag] = f'{scope} {exclusion} {field} set {value} counter comment "{tag}"\n'
    return rules


def active_tags():
    raw = call("nft", "-j", "list", "chain", "inet", "fw4", CHAIN, optional=True)
    tags = [item.get("rule", {}).get("comment", "") for item in json.loads(raw or "{}").get("nftables", [])]
    return {tag for tag in tags if tag.startswith(COMMENT + " ")}


def offload_configured():
    # Offloaded established packets can bypass the mangle path. Respect the site's firewall configuration.
    return any(call("uci", "-q", "get", f"firewall.@defaults[0].{option}", optional=True) in ("1", "on", "true", "yes")
               for option in ("flow_offloading", "flow_offloading_hw"))


def set_rules(rules):
    content = "".join(rules.values())
    wanted = set(rules)
    current = RULES.read_text() if RULES.exists() else ""
    if current == content and active_tags() == wanted:
        return
    if content:
        write(RULES, content)
    else:
        RULES.unlink(missing_ok=True)
    call("fw4", "reload")
    if active_tags() != wanted:
        raise ValueError("firewall4 未确认 TTL 规则，请检查自动加载配置")


def reconcile(settings, stopping=False):
    link = None
    reason = "已关闭"
    enabled = settings["enabled"] and not stopping
    if not enabled and not RULES.exists() and not OWNER.exists():
        return dict(settings, active=False, device="", reason=reason)
    if enabled:
        if not OWNER.exists():
            write(OWNER, "1")
        if BOARD.read_text().strip() not in BOARDS:
            reason = "仅支持已适配的 C8-660"
        elif offload_configured():
            reason = "等待关闭防火墙流量分载，分载会绕过 TTL 规则"
        else:
            link = discover()
            reason = "规则已生效" if link else "等待已确认的蜂窝出口与 LAN"
    set_rules(render(settings, link) if link else {})
    if not enabled:
        OWNER.unlink(missing_ok=True)
    return dict(settings, active=bool(link), device=link[2] if link else "", reason=reason)


def apply(method, args):
    RUN.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (RUN / "ttl.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Recheck under the same lock as stop, including an in-flight timer.
        if method == "periodic":
            if not (RUN / "ttl.on").exists():
                return {}
            method = "refresh"
        settings = config(read(CONF, DEFAULT))
        if method == "setTtl":
            if BOARD.read_text().strip() not in BOARDS:
                raise ValueError("仅支持已适配的 C8-660")
            settings = config(args)
            write(CONF, json.dumps(settings))
        elif method == "ttlStatus":
            return read(STATE, dict(settings, active=False, device="", reason="等待服务启动"))
        elif method not in ("refresh", "stop"):
            raise ValueError("未知操作")
        try:
            result = reconcile(settings, stopping=method == "stop")
        except (KeyError, ValueError, OSError, subprocess.SubprocessError) as exc:
            try:
                set_rules({})
            except (ValueError, OSError, subprocess.SubprocessError):
                reason = "TTL 规则回收未确认，服务将重试"
            else:
                reason = str(exc)
            result = dict(settings, active=False, device="", reason=reason)
        if read(STATE, {}) != result:
            write(STATE, json.dumps(result))
        return result


if __name__ == "__main__":
    os.umask(0o077)
    method = sys.argv[1]
    if method == "monitor":
        while True:
            try:
                apply("refresh", {})
            except (KeyError, ValueError, OSError, subprocess.SubprocessError) as exc:
                print(str(exc), file=sys.stderr, flush=True)
            time.sleep(15)
    else:
        try:
            print(json.dumps(apply(method, json.load(sys.stdin) if method == "setTtl" else {}), ensure_ascii=False))
        except (KeyError, ValueError, OSError, subprocess.SubprocessError) as exc:
            print(json.dumps({"error": str(exc)}, ensure_ascii=False))
