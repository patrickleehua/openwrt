#!/usr/bin/python3
"""Opt-in LAN IPv6 compatibility routing through a verified C8 Quectel QMI interface."""
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


RUN = Path("/var/run/c8-cellular")
CONF = Path("/etc/c8-cellular/nat6.json")
BOARD = Path("/tmp/sysinfo/board_name")
NET = Path("/sys/class/net")
INCLUDE = RUN / "nat6.rules"
REPLIES = RUN / "reply6.rules"
TABLE, PROTO, PREF = "20661", "198", "4294967294"
BACK_TABLE, BACK_PREF, BIT = "20662", "32765", "0x20000000"
COMMENT = "c8-cellular LAN IPv6 compatibility"


def call(*args, optional=False):
    p = subprocess.run(args, text=True, capture_output=True, timeout=12)
    if p.returncode and not optional:
        raise ValueError(f"{args[0]} {args[1]} 操作失败")
    return p.stdout.strip() if p.returncode == 0 else ""


def read(path, fallback):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return fallback


def write(path, content):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as tmp:
        try:
            tmp.write(content)
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def ip(*args, optional=False):
    return call("ip", "-6", *args, optional=optional)


def rules():
    return json.loads(ip("-N", "-j", "rule", "show"))


def table_routes(table):
    p = subprocess.run(["ip", "-6", "-N", "-j", "route", "show", "table", table],
                       capture_output=True, text=True, timeout=5)
    empty_table = (p.stdout.strip() == "[]" and p.stderr.strip() == "Dump terminated")
    if p.returncode and "FIB table does not exist" not in p.stderr and not empty_table:
        raise ValueError("不能检查 IPv6 专用路由表")
    return json.loads(p.stdout or "[]") if not p.returncode else []


def valid_dev(s):
    return isinstance(s, str) and bool(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}", s))


def verified_qmi(dev):
    node = NET / dev / "device"
    if (node / "driver").resolve().name != "qmi_wwan":
        return False
    parent = next((p for p in node.resolve().parents if (p / "idVendor").exists()), None)
    if not parent or (parent / "idVendor").read_text().strip().lower() != "2c7c":
        return False
    status = read(RUN / "status", {})
    return bool(re.search(r"\bRM(?:520N|500U)\b|\bRM(?:520N|500U)-", status.get("model", ""), re.I)
                and abs(time.time()-status.get("observed", 0)) < 180)


def delegated(items):
    native = set()
    for name in ("cellular", "cellular_6", "cellular6"):
        for row in items.get(name, {}).get("ipv6-prefix", []):
            if row.get("preferred") == 0 or row.get("valid") == 0:
                continue
            assignment = row.get("assigned", {}).get("lan", {})
            if assignment and assignment.get("address") and assignment.get("mask"):
                subnet = ipaddress.IPv6Network((assignment["address"], assignment["mask"]), strict=False)
                parent = ipaddress.IPv6Network((row["address"], row["mask"]), strict=False)
                if subnet.subnet_of(parent) and subnet.subnet_of(ipaddress.IPv6Network("2000::/3")):
                    native.add(str(subnet))
    return native


def discover():
    if BOARD.read_text().strip() not in ("nradio,c8-660", "nradio,c8-660-64m"):
        raise ValueError("仅支持已适配的 C8-660")
    interfaces = json.loads(call("ubus", "call", "network.interface", "dump"))["interface"]
    items = {i["interface"]: i for i in interfaces if i.get("up")}
    lan = items.get("lan", {}).get("l3_device")
    dev = items.get("cellular", {}).get("l3_device")
    if not valid_dev(lan) or not valid_dev(dev) or lan == dev or not verified_qmi(dev):
        return None
    defaults = []
    for r in json.loads(ip("-j", "route", "show", "table", "main", "dev", dev, "default")):
        if r.get("type", "unicast") != "unicast" or r.get("dst") != "default":
            continue
        gw = r.get("gateway") or ""
        if gw:
            addr = ipaddress.IPv6Address(gw)
            if addr.is_multicast or addr.is_unspecified or addr.is_loopback:
                continue
        if "linkdown" not in r.get("flags", []) and r.get("expires", 1) != 0:
            defaults.append((int(r.get("metric", 1024)), gw, r.get("from") or r.get("src")))
    if not defaults:
        return None
    addresses = json.loads(ip("-j", "addr", "show", "dev", dev, "scope", "global"))
    usable = [ipaddress.IPv6Address(a["local"]) for item in addresses for a in item.get("addr_info", [])
              if a.get("family") == "inet6" and a.get("preferred_life_time") != 0
              and not any(a.get(flag) for flag in ("tentative", "dadfailed", "deprecated"))]
    eligible = []
    native = delegated(items)
    for metric, gw, source in defaults:
        prefix = ipaddress.IPv6Network(source, strict=False) if source not in (None, "all") else None
        if any(prefix is None or a in prefix for a in usable):
            eligible.append((metric, gw))
            if prefix and 0 < prefix.prefixlen < 128:
                native.add(str(prefix))
    if not eligible:
        return None
    return dict(lan=lan, dev=dev, idx=int((NET / dev / "ifindex").read_text()), gw=min(eligible)[1],
                native=sorted(native))


def render(link):
    exclusions = ""
    if link["native"]:
        exclusions = "ip6 saddr != { " + ", ".join(link["native"]) + " } "
    return (f'meta nfproto ipv6 iifname "{link["lan"]}" oifname "{link["dev"]}" meta oif {link["idx"]} '
            f'ip6 saddr {{ 2000::/3, fc00::/7 }} ip6 daddr 2000::/3 {exclusions}ct mark set ct mark | {BIT} '
            f'counter masquerade comment "{COMMENT}"\n')


def render_reply(link):
    return (f'meta nfproto ipv6 iifname "{link["dev"]}" meta iif {link["idx"]} ct direction reply '
            f'ct status snat ct mark & {BIT} != 0 meta mark set meta mark | {BIT} counter '
            f'comment "{COMMENT} reply"\n')


def owned(rule):
    return (str(rule.get("priority")) == PREF and str(rule.get("protocol")) == PROTO
            and str(rule.get("table")) == TABLE and (rule.get("dst") == "2000::/3" or
            (rule.get("dst") == "2000::" and rule.get("dstlen") == 3)) and valid_dev(rule.get("iif")))


def owned_reply(rule):
    return (str(rule.get("priority")) == BACK_PREF and str(rule.get("protocol")) == PROTO
            and str(rule.get("table")) == BACK_TABLE and rule.get("fwmark") == BIT
            and rule.get("fwmask") == BIT and valid_dev(rule.get("iif")))


def delete_rule(rule):
    ip("rule", "del", "pref", PREF, "iif", rule["iif"], "to", "2000::/3", "table", TABLE, "protocol", PROTO)


def change_routes(link):
    rows = rules()
    routes = table_routes(TABLE)
    back = table_routes(BACK_TABLE)
    if link and (any(str(r.get("priority")) == PREF and not owned(r) for r in rows)
                 or any(str(r.get("priority")) == BACK_PREF and not owned_reply(r) for r in rows)
                 or any(str(r.get("protocol")) != PROTO for r in routes + back)):
        raise ValueError("IPv6 兼容路由表或规则优先级已被占用")
    for r in rows:
        if owned(r) and (not link or r["iif"] != link["lan"]):
            delete_rule(r)
        if owned_reply(r) and (not link or r["iif"] != link["dev"]):
            ip("rule", "del", "pref", BACK_PREF, "iif", r["iif"], "fwmark", BIT + "/" + BIT,
               "table", BACK_TABLE, "protocol", PROTO)
    if not link:
        if any(str(r.get("protocol")) == PROTO for r in routes):
            ip("route", "flush", "table", TABLE, "proto", PROTO)
        if any(str(r.get("protocol")) == PROTO for r in back):
            ip("route", "flush", "table", BACK_TABLE, "proto", PROTO)
        return
    target = ["default"]
    if link["gw"]:
        target.extend(["via", link["gw"]])
    target.extend(["dev", link["dev"]])
    if link["gw"]:
        target.append("onlink")
    existing = [r for r in routes if r.get("dst") == "default" and r.get("dev") == link["dev"]
                and r.get("gateway", "") == link["gw"]]
    if not existing:
        ip("route", "replace", *target, "table", TABLE, "proto", PROTO)
    for prefix in ("2000::/3", "fc00::/7"):
        if not any(r.get("dst") == prefix and r.get("dev") == link["lan"] for r in back):
            ip("route", "replace", prefix, "dev", link["lan"], "table", BACK_TABLE, "proto", PROTO)
    if not any(owned_reply(r) and r["iif"] == link["dev"] for r in rows):
        ip("rule", "add", "pref", BACK_PREF, "iif", link["dev"], "fwmark", BIT + "/" + BIT,
           "table", BACK_TABLE, "protocol", PROTO)
    if not any(owned(r) and r["iif"] == link["lan"] for r in rows):
        ip("rule", "add", "pref", PREF, "iif", link["lan"], "to", "2000::/3", "table", TABLE, "protocol", PROTO)


def nft_active(chain, name):
    raw = call("nft", "-j", "list", "chain", "inet", "fw4", chain, optional=True)
    return any(r.get("rule", {}).get("comment") == name for r in json.loads(raw or "{}").get("nftables", []))


def set_include(link):
    changed = False
    chains = ((INCLUDE, "srcnat", COMMENT, render), (REPLIES, "mangle_prerouting", COMMENT+" reply", render_reply))
    for path, chain, name, make in chains:
        desired = make(link) if link else ""
        current = path.read_text() if path.exists() else ""
        if desired != current:
            if desired:
                write(path, desired)
            else:
                path.unlink(missing_ok=True)
            changed = True
        if nft_active(chain, name) != bool(link):
            changed = True
    if changed:
        call("fw4", "reload")
        if any(nft_active(chain, name) != bool(link) for _,chain,name,_ in chains):
            raise ValueError("firewall4 未确认 IPv6 兼容规则，请检查 auto_includes")


def reconcile(enabled):
    if not enabled and not INCLUDE.exists() and not REPLIES.exists() and not (RUN / "nat6-owner").exists():
        return dict(enabled=False, active=False, device="", reason="已关闭")
    if enabled and not (RUN / "nat6-owner").exists():
        write(RUN / "nat6-owner", "1")
    try:
        link = discover() if enabled else None
        if link:
            set_include(link)
            change_routes(link)
        else:
            change_routes(None)
            set_include(None)
        if not enabled:
            (RUN / "nat6-owner").unlink(missing_ok=True)
        return dict(enabled=enabled, active=bool(link), device=link["dev"] if link else "",
                    reason="已启用" if link else "等待已确认的 QMI IPv6 默认路由" if enabled else "已关闭")
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as e:
        # Do not retain a stale policy route if the matching SNAT failed.
        try:
            change_routes(None)
            set_include(None)
        except (ValueError, OSError, subprocess.SubprocessError):
            raise ValueError("IPv6 配置回收未完成，服务将重试") from e
        raise


def apply(method, a):
    RUN.mkdir(mode=0o700, exist_ok=True)
    with (RUN / "nat6.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Recheck under the same lock as stop, including an in-flight timer.
        if method == "periodic":
            if not (RUN / "nat6.on").exists():
                return {}
            method = "refresh"
        enabled = read(CONF, {}).get("enabled") is True
        if method == "nat6Status":
            saved = read(RUN / "nat6-status", {})
            return dict(enabled=enabled, active=False, device="", reason="等待启动") | saved
        if method == "setNat6":
            if type(a.get("enabled")) is not bool:
                raise ValueError("开关值无效")
            enabled = a["enabled"]
            if enabled and BOARD.read_text().strip() not in ("nradio,c8-660", "nradio,c8-660-64m"):
                raise ValueError("仅支持已适配的 C8-660")
            write(CONF, json.dumps({"enabled":enabled}))
        try:
            result = reconcile(enabled and method != "stop")
        except (ValueError, KeyError, OSError, subprocess.SubprocessError) as exc:
            result = dict(enabled=enabled, active=False, device="", reason=str(exc))
        write(RUN / "nat6-status", json.dumps(result))
        return result


if __name__ == "__main__":
    os.umask(0o077)
    method = sys.argv[1]
    if method == "monitor":
        while True:
            apply("refresh", {})
            time.sleep(15)
    else:
        try:
            print(json.dumps(apply(method, {} if method in ("stop", "refresh") else json.load(sys.stdin))))
        except (KeyError, ValueError, OSError, subprocess.SubprocessError) as e:
            print(json.dumps({"error":str(e)}))
