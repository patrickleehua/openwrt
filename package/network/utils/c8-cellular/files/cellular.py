#!/usr/bin/python3
"""C8-660 rpcd methods and procd link supervisor."""
import ipaddress
import csv
import errno
import shutil
import fcntl
import json
import os
import re
import shlex
import socket
import subprocess
import sys
import time
import tempfile
from contextlib import contextmanager
from pathlib import Path

import serial


RUN = Path("/var/run/c8-cellular")
JOURNAL = Path("/etc/c8-cellular/pending.json")
NETWORK_KEYS = ("cellular.proto", "cellular.device", "cellular.apn", "cellular.pdptype",
                "cellular.auth", "cellular.username", "cellular.password",
                "cellular6", "cellular6.proto", "cellular6.device", "cellular6.metric", "cellular6.auto")
GPIO = Path("/sys/class/gpio/cpe-sel0/value")
POWER = Path("/sys/class/gpio/cpe-pwr/value")
SLOTS = ("external", "internal1", "internal2")
REDIAL_TIMEOUT = 180
REDIAL_PENDING = ("queued", "running")
FAST_SECONDS = 10
# RPC methods that change modem or link state wake the supervisor early.
KICK_METHODS = frozenset(("redial", "power", "save", "saveProfile", "radio", "resetRadio", "cellLock", "pin", "cells"))


def run(*args, timeout=8, required=True, stdin=None):
    result = subprocess.run(args, input=stdin, text=True, errors="replace",
                            capture_output=True, timeout=timeout)
    if required and result.returncode:
        raise ValueError(f"{args[0]} 操作失败 ({result.returncode})")
    return result.stdout.strip()


def cfg(key, default=""):
    return run("uci", "-q", "get", "c8cell." + key, required=False) or default


def settings():
    count = integer(int(cfg("main.internal_count", "0")), 0, 2)
    slot = cfg("main.slot", "external")
    if slot not in SLOTS[:count+1]:
        slot = "external"
    profiles = {s: {"apn": cfg(s + ".apn"), "pdp": cfg(s + ".pdp", "ipv4v6"),
                    "auth": cfg(s + ".auth", "inherit")} for s in SLOTS}
    return dict(slot=slot, profiles=profiles, enabled=cfg("main.enabled", "1") == "1",
                internal_count=count,
                auto_switch=cfg("main.auto_switch") == "1",
                quota_mib=int(cfg("main.quota_mib", "0")), cycle_day=int(cfg("main.cycle_day", "1")))


@contextmanager
def locked(blocking=False):
    RUN.mkdir(mode=0o700, exist_ok=True)
    with (RUN / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        yield


def write_json(name, data):
    atomic_json(RUN / name, data)


def atomic_json(path, data, durable=False):
    path.parent.mkdir(mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        json.dump(data, tmp, ensure_ascii=False)
        if durable:
            tmp.flush()
            os.fsync(tmp.fileno())
    os.replace(tmp.name, path)
    if durable:
        sync_dir(path.parent)


def sync_dir(dirname):
    fd = os.open(dirname, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def read_json(name):
    try:
        return json.loads((RUN / name).read_text())
    except (OSError, ValueError):
        return {}


def modem_ports():
    ports = {}
    for entry in Path("/sys/class/tty").glob("ttyUSB*"):
        for parent in entry.resolve().parents:
            interface = parent / "bInterfaceNumber"
            vendor = parent.parent / "idVendor"
            if interface.exists() and vendor.exists() and vendor.read_text().strip().lower() == "2c7c":
                path = "/dev/" + entry.name
                ports[path] = interface.read_text().strip()
                break
    return ports


def port():
    configured = cfg("main.at_port")
    ports = [path for path, number in modem_ports().items()
             if (path == configured if configured else number == "02")]
    if len(ports) != 1:
        raise ValueError("无法唯一识别移远 AT 端口")
    return ports[0]


def adapter_settings():
    ports = modem_ports()
    raw = cfg("main.refresh_seconds", "10")
    interval = int(raw) if raw.isdecimal() and 5 <= int(raw) <= 60 else 10
    return dict(at_port=cfg("main.at_port"), ports=sorted(p for p in ports if ports[p] == "02"),
                refresh_seconds=interval)


def save_adapter(a):
    name = a["at_port"]
    seconds = integer(a["refresh_seconds"], 5, 60)
    previous = adapter_settings()
    if not isinstance(name, str) or name and name != previous["at_port"] and name not in previous["ports"]:
        raise ValueError("请选择当前识别的移远 AT 接口")
    if name != previous["at_port"] and (load_trial() or redial_status()["state"] in REDIAL_PENDING):
        raise ValueError("请等待当前卡槽或重拨任务结束")
    commit_settings({"main.at_port": name, "main.refresh_seconds": seconds})
    return adapter_settings()


def at(cmd, timeout=2):
    lines = []
    with serial.Serial(port(), 115200, timeout=0.25, write_timeout=1) as tty:
        tty.reset_input_buffer()
        tty.write((cmd + "\r").encode("ascii"))
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            line = tty.readline(4096).decode(errors="replace").strip()
            if line == "OK":
                return lines
            if line == "ERROR" or line.startswith(("+CME ERROR", "+CMS ERROR")):
                raise ValueError("模块拒绝指令 " + line)
            if line and line != cmd and len(lines) < 256:
                lines.append(line)
    raise ValueError("模块响应超时")


def query(cmd, prefix=""):
    try:
        return [s.removeprefix(prefix).strip() for s in at(cmd) if s.startswith(prefix)]
    except (OSError, ValueError):
        return []


def sim_state():
    try:
        lines = at("AT+CPIN?")
        return next((s.partition(":")[2].strip() for s in lines if s.startswith("+CPIN:")), None)
    except ValueError as exc:
        if re.search(r"\+CME ERROR:\s*(10|SIM not inserted)$", str(exc), re.I):
            return "NOT INSERTED"
        return None
    except OSError:
        return None


def active_slot():
    response = query("AT+QUIMSLOT?", "+QUIMSLOT:")
    if response == ["1"]:
        return "external"
    if response == ["2"] and GPIO.exists():
        return {"1": "internal1", "0": "internal2"}.get(GPIO.read_text().strip())
    return None


def choose(slot):
    if slot not in SLOTS:
        raise ValueError("卡槽无效")
    if active_slot() == slot:
        return
    (RUN / "nas-qos").unlink(missing_ok=True)
    if slot != "external":
        if active_slot() in SLOTS[1:]:
            at("AT+QUIMSLOT=1", 5)
        GPIO.write_text("1" if slot == "internal1" else "0")
    at("AT+QUIMSLOT=" + ("1" if slot == "external" else "2"), 5)
    for _ in range(6):
        if active_slot() == slot:
            return
        time.sleep(1)
    raise ValueError("模块未确认卡槽")


def network():
    raw = run("ubus", "call", "network.interface.cellular", "status", required=False)
    info = json.loads(raw or "{}")
    if info.get("up"):
        for suffix, key in (("_4","ipv4-address"),("_6","ipv6-address"),("6","ipv6-address")):
            if not info.get(key):
                raw = run("ubus", "call", "network.interface.cellular"+suffix, "status", required=False)
                child = json.loads(raw or "{}")
                if child.get("up"):
                    info[key] = child.get(key, [])
                    info["dns-server"] = list(dict.fromkeys(info.get("dns-server", []) + child.get("dns-server", [])))
    return info


def power(enabled):
    if type(enabled) is not bool or not POWER.exists():
        raise ValueError("无法设置模组供电")
    if load_trial():
        raise ValueError("请等拨号验证结束后操作")
    if not enabled:
        run("ifdown", "cellular6", required=False)
        run("ifdown", "cellular", required=False)
    previous = POWER.read_text().strip()
    POWER.write_text("1" if enabled else "0")
    try:
        commit_settings({"main.enabled":int(enabled)})
    except (OSError, ValueError, subprocess.SubprocessError):
        POWER.write_text(previous)
        raise
    return {"enabled":enabled}


def usb_device(path):
    return next((p for p in path.resolve().parents if (p / "idVendor").exists()), None)


def data_path():
    usb = usb_device(Path("/sys/class/tty") / Path(port()).name)
    if usb:
        for dev in Path("/sys/class/usbmisc").glob("cdc-wdm*"):
            if usb_device(dev) == usb and (dev / "device/driver").resolve().name == "qmi_wwan":
                return "qmi", "/dev/" + dev.name
        for dev in Path("/sys/class/net").iterdir():
            if usb_device(dev) == usb and (dev / "device/driver").resolve().name in ("cdc_ether", "cdc_ncm"):
                return "dhcp", dev.name
    raise ValueError("当前 USB 组合没有可用的 QMI/ECM 数据端口")


def automatic_apn():
    # Only keep the home PLMN prefix in memory; never cache the subscriber identity.
    identity = next((s[:5] for s in query("AT+CIMI") if re.fullmatch(r"[0-9]{14,15}", s)), "")
    if identity in ("46000", "46002", "46004", "46007", "46008"):
        return "cmnet"
    if identity in ("46001", "46006", "46009"):
        return "3gnet"
    if identity in ("46003", "46005", "46011"):
        return "ctnet"
    if identity == "46015":
        return "cbnet"
    return ""


def profile(slot, profiles):
    values = profiles[slot]
    changes = []
    proto, device = data_path()
    auth = values.get("auth", "inherit")
    if auth not in ("inherit", "none", "pap", "chap", "both"):
        raise ValueError("不支持的认证方式")
    if proto != "qmi" and auth in ("pap", "chap", "both"):
        raise ValueError("此拨号认证配置需要 QMI 数据接口")
    apn = values["apn"] or automatic_apn()
    pdp = values["pdp"]
    if not re.fullmatch(r"[A-Za-z0-9._-]{0,100}", apn) or pdp not in ("ip", "ipv6", "ipv4v6"):
        raise ValueError("APN/PDP 配置无效")
    if proto == "dhcp":
        at(f'AT+CGDCONT=1,"{pdp.upper()}","{apn}"')
        if any("RM500U" in line.upper() for line in query("AT+CGMM")):
            at("AT+QNETDEVCTL=1,1,1", 8)
    companion = proto == "dhcp" and pdp == "ipv4v6"
    if proto == "dhcp" and pdp == "ipv6":
        proto = "dhcpv6"
    options = {"proto":proto, "device":device, "apn":apn, "pdptype":pdp}
    if auth != "inherit":
        for key in ("username", "password"):
            options[key] = (values[key] if key in values else cfg(slot+"."+key)) if auth != "none" else ""
        options["auth"] = auth
    elif cfg("main.auth_managed") == "1":
        options.update({key:cfg("main.default_"+key) for key in ("auth", "username", "password")})
    for key, value in options.items():
        if run("uci", "-q", "get", "network.cellular." + key, required=False) != value:
            changes.append(f"set network.cellular.{key}={shlex.quote(value)}")
    if companion:
        companion_options = {"":"interface", ".proto":"dhcpv6", ".device":"@cellular", ".metric":"30", ".auto":"0"}
        for key, value in companion_options.items():
            path = "network.cellular6"+key
            if run("uci", "-q", "get", path, required=False) != value:
                changes.append(f"set {path}='{value}'")
    elif run("uci", "-q", "get", "network.cellular6.device", required=False) == "@cellular":
        # Keep unrelated options (e.g. delegated prefix settings) across a QMI/ECM switch.
        if run("uci", "-q", "get", "network.cellular6.auto", required=False) != "0":
            changes.append("set network.cellular6.auto='0'")
    if changes:
        run("uci", "batch", stdin="\n".join(changes + ["commit network", ""]))
        run("ubus", "call", "network", "reload")
    run("ifup", "cellular")
    if companion:
        run("ifup", "cellular6")


def activate(slot, profiles):
    if active_slot() is None:
        raise ValueError("无法读取当前卡槽")
    run("ifdown", "cellular6", required=False)
    run("ifdown", "cellular", required=False)
    choose(slot)
    if query("AT+CPIN?", "+CPIN:") == ["READY"]:
        profile(slot, profiles)


def signal_rows(lines):
    rows = []
    for row in csv.reader(lines, skipinitialspace=True):
        if row[:1] == ["servingcell"]:
            row = row[2:]
        if not row:
            continue
        indices = {
            "LTE": (5, 6, 7, 11, 12, 14),
            "NR5G-SA": (5, 7, 8, 10, 11, 12),
            "NR5G-NSA": (3, 7, 8, 4, 6, 5),
        }.get(row[0])
        if indices is None:
            continue
        item = dict(technology=row[0])
        if row[0] == "NR5G-SA" and len(row) > 13 and row[13] in ("0", "1", "2", "3", "4"):
            item["scs"] = 15 << int(row[13])
        for name, index in zip(("pci","channel","band","rsrp","rsrq","sinr"), indices):
            if index < len(row) and re.fullmatch(r"-?\d+", row[index]):
                value = int(row[index])
                if value in (-32768, 65535):
                    continue
                if name == "sinr":
                    if row[0] == "NR5G-SA":
                        # RM520N reports SA SINR in dB, nominally -20..30 but above 30 near the tower
                        # (field: RSRP -44, SINR 32). Treating it as an index turned 30 into 40 and dropped 32.
                        if not -20 <= value <= 50:
                            continue
                    else:
                        # Both shipped modem handlers use 2*n-20 for the LTE/NSA QENG SINR index.
                        if not 0 <= value <= (25 if row[0] == "LTE" else 30):
                            continue
                        value = 2 * value - 20
                item[name] = value
        metadata = {"LTE": (4, 10, 9), "NR5G-SA": (4, 6, 9)}.get(row[0])
        if metadata:
            for name, index in zip(("cell_id", "tac", "bandwidth_code"), metadata):
                if index < len(row) and re.fullmatch(r"[0-9a-fA-F]+", row[index]):
                    item[name] = row[index].upper()
        rows.append(item)
    return rows


def neighbour_rows(lines):
    cells = []
    for row in csv.reader(lines, skipinitialspace=True):
        if len(row) < 6 or not row[0].startswith("neighbourcell") or row[1] not in ("LTE", "NR5G", "NR5G-SA", "NR5G-NSA"):
            continue
        if not all(re.fullmatch(r"-?\d+", value) for value in row[2:6]):
            continue
        channel, pci, first, second = map(int, row[2:6])
        lte = row[1] == "LTE"
        if not 0 <= pci <= (503 if lte else 1007) or not 0 <= channel <= (262143 if lte else 3279165):
            continue
        rsrq, rsrp = (first, second) if lte else (None, None)
        if not lte:
            for value in (first, second):
                if -160 <= value < -45:
                    rsrp = value
                elif -19 <= value <= 0:
                    rsrq = value
        cells.append(dict(technology=row[1], channel=channel, pci=pci,
                          rsrp=rsrp if rsrp is not None and -160 <= rsrp <= -20 else None,
                          rsrq=rsrq if rsrq is not None and -45 <= rsrq <= 0 else None))
    return cells


def dashboard_system():
    mem = {}
    for line in Path("/proc/meminfo").read_text().splitlines():
        name, _, value = line.partition(":")
        if name in ("MemTotal", "MemAvailable"):
            mem[name] = int(value.split()[0]) * 1024
    cpu = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    disk = shutil.disk_usage("/overlay" if Path("/overlay").is_mount() else "/")
    leases = []
    lease_file = Path("/tmp/dhcp.leases")
    if lease_file.is_file():
        for line in lease_file.read_text(errors="replace").splitlines()[:128]:
            fields = line.split()
            if len(fields) >= 4 and fields[0].isdigit():
                expires = int(fields[0])
                if not expires or expires > time.time():
                    leases.append(dict(expires=expires, mac=fields[1], address=fields[2],
                                       host="" if fields[3] == "*" else fields[3]))
    sensors = []
    for zone in sorted(Path("/sys/class/thermal").glob("thermal_zone*")):
        try:
            sensors.append(dict(name=(zone / "type").read_text().strip(),
                                value=int((zone / "temp").read_text()) / 1000))
        except (OSError, ValueError):
            continue
    lan = json.loads(run("ubus", "call", "network.interface.lan", "status", required=False) or "{}")
    wireless = json.loads(run("ubus", "call", "network.wireless", "status", required=False) or "{}")
    access_points = []
    for radio in wireless.values():
        for interface in radio.get("interfaces", []):
            options = interface.get("config", {})
            if options.get("mode") == "ap":
                access_points.append(dict(ssid=options.get("ssid"), up=bool(radio.get("up") and interface.get("ifname")),
                                          hidden=bool(options.get("hidden"))))
    return dict(uptime=int(float(Path("/proc/uptime").read_text().split()[0])), cpu_total=sum(cpu),
                cpu_idle=sum(cpu[3:5]), memory=mem, storage=dict(total=disk.total, used=disk.used),
                leases=leases, sensors=sensors, access_points=access_points,
                lan=[item["address"] for item in lan.get("ipv4-address", []) if "address" in item])


def modem_identity():
    require_quectel()
    result = {}
    for name, command, prefix, pattern in (
        ("imei", "AT+CGSN", "", r"[0-9]{15}"),
        ("imsi", "AT+CIMI", "", r"[0-9]{14,15}"),
        ("iccid", "AT+QCCID", "+QCCID:", r"[0-9]{18,22}F?"),
    ):
        try:
            value = next((value for value in query(command, prefix) if re.fullmatch(pattern, value)), None)
            if value:
                result[name] = value
        except (OSError, ValueError):
            continue
    return result


def set_modem_field(a):
    if load_trial() or redial_status()["state"] in REDIAL_PENDING:
        raise ValueError("请等待拨号任务结束")
    if not any(re.fullmatch(r"RM520N-CN(?:\s.*)?", model, re.I) for model in query("AT+CGMM")):
        raise ValueError("此设置仅适用于已识别的 RM520N-CN")
    key, expected, value = a["field"], a["previous"], a["value"]
    if key == "imei":
        if active_slot() != "external":
            raise ValueError("旧版 RM520N 适配仅在外置卡槽开放此设置")
        if not isinstance(value, str) or not re.fullmatch(r"[0-9]{15}", value):
            raise ValueError("IMEI 需要 15 位数字")
        digits = [int(digit) * (2 if i % 2 else 1) for i, digit in enumerate(value)]
        if len(set(value)) == 1 or sum(n//10+n%10 for n in digits) % 10:
            raise ValueError("IMEI 校验位无效")
        def read_value():
            return next((s for s in query("AT+CGSN") if re.fullmatch(r"[0-9]{15}", s)), "")
        command = f'AT+EGMR=1,7,"{value}"'
    elif key == "ims" and value in ("0", "1"):
        def read_value():
            return next((row[1] for row in csv.reader(query('AT+QCFG="ims"', '+QCFG:'))
                         if len(row) >= 2 and row[0] == "ims" and row[1] in ("0","1","2")), "")
        command = f'AT+QCFG="ims",{value}'
    else:
        raise ValueError("无效的模组设置")
    current = read_value()
    if not current or current != expected:
        raise ValueError("模组读值已变化或不可用，请重新读取后再操作")
    if current != value:
        if key == "imei":
            try:
                at("AT*PROD=1", 5)
                at(command, 5)
            finally:
                try:
                    at("AT*PROD=0", 5)
                except (ValueError, OSError) as exc:
                    raise ValueError("模组未确认退出维护模式，请检查设备后再操作") from exc
        else:
            at(command, 5)
        if read_value() != value:
            raise ValueError("模组已接收写入，但回读未确认，请重新读取后核实")
    return {"verified":True}


QOS_SECONDS = 300
_qos = {"at": -1e9, "key": None, "value": None}


def qos_fields(line):
    body = line.partition(":")[2] if line.startswith("+") else line
    return [int(v) if re.fullmatch(r"\d+", v.strip()) else None for v in body.split(",")]


def qos_rows(lines4, lines5):
    """Bearer QoS from AT+C5GQOSRDP (5QI) or AT+CGEQOSRDP (QCI); AMBR values are in kbit/s.

    27.007 layouts: CGEQOSRDP <cid>,<QCI>,<DL_GBR>,<UL_GBR>,<DL_MBR>,<UL_MBR>,<DL_APN_AMBR>,<UL_APN_AMBR>
    and C5GQOSRDP <cid>,<5QI>,<DL_GFBR>,<UL_GFBR>,<DL_MFBR>,<UL_MFBR>,<DL_SAMBR>,<UL_SAMBR>.
    The data context (cid 1, otherwise the largest downlink AMBR) is reported.
    """
    for kind, lines in (("5QI", lines5), ("QCI", lines4)):
        rows = []
        for line in lines:
            f = qos_fields(line) + [None] * 8
            if f[0] is None or not f[1]:
                continue
            # An AMBR of 0 means the network did not signal one; show it as unknown rather than "0 kbps".
            rows.append(dict(kind=kind, cid=f[0], value=f[1], dl_ambr_kbps=f[6] or None, ul_ambr_kbps=f[7] or None))
        if rows:
            return next((r for r in rows if r["cid"] == 1), max(rows, key=lambda r: r["dl_ambr_kbps"] or 0))
    return None


def session_grade(info, value, now):
    capture = read_json("nas-qos")
    if not capture or not isinstance(info.get("uptime"), (float, int)):
        return value
    # netifd reports "up" after the accept; allow time for address setup.
    if capture.get("received", -1e9) < now - info["uptime"] - 60:
        return value
    dnn = capture.get("dnn", "")
    current = (value or {}).get("dnn")
    if current and dnn != current.lower() and not dnn.startswith(current.lower() + ".mnc"):
        return value
    addresses = {row.get("address") for row in info.get("ipv4-address", [])}
    match = capture.get("ipv4") and capture["ipv4"] in addresses
    for row in info.get("ipv6-address", []):
        try:
            iid = ipaddress.IPv6Address(row["address"]).packed[-8:].hex()
        except (KeyError, ValueError):
            continue
        match = match or iid == capture.get("iid")
    if not match:
        return value
    return dict(value or {}, kind="5QI", value=capture["value"], defined=False, source="nas",
                dnn=dnn, qfi=capture["qfi"], pdu=capture["pdu"])


def bearer_qos(info):
    """Query QoS only when the link is up, at most every 5 minutes or after the session changed."""
    if not info.get("up"):
        _qos.update(at=-1e9, key=None, value=None)
        return None
    key = (info.get("l3_device"), active_slot_cache(), (info.get("data") or {}).get("pdh_4"),
           (info.get("data") or {}).get("pdh_6"))
    now = time.monotonic()
    if key != _qos["key"] or now - _qos["at"] >= QOS_SECONDS or (info.get("uptime") or 0) < 30:
        found = qos_rows(qos_query("AT+CGEQOSRDP", "+CGEQOSRDP:"), qos_query("AT+C5GQOSRDP", "+C5GQOSRDP:"))
        value = dict(found or dict(kind=None, cid=None, value=None, dl_ambr_kbps=None, ul_ambr_kbps=None))
        if value["dl_ambr_kbps"] is None:
            # RM520N on SA answers neither 27.007 form; its own report carries the session AMBR.
            ambr = quectel_ambr(query('AT+QNWCFG="nr5g_ambr"', "+QNWCFG:"))
            if ambr:
                value.update(dnn=ambr["dnn"], dl_ambr_kbps=ambr["dl"], ul_ambr_kbps=ambr["ul"])
        # Some RM520N sessions use a CID other than 1. Match the data DNN before querying
        # another context so the IMS bearer's voice priority never becomes the data grade.
        data_cid = None
        if value.get("dnn"):
            for row in csv.reader(query("AT+CGDCONT?", "+CGDCONT:"), skipinitialspace=True):
                if len(row) < 3 or row[2].casefold() != value["dnn"].casefold() or not row[0].isdigit():
                    continue
                cid = int(row[0])
                if not 1 <= cid <= 255:
                    continue
                data_cid = cid
                if found and found["cid"] == cid:
                    break
                value.update(kind=None, cid=cid, value=None)
                if cid == 1:
                    break
                match = qos_rows(query(f"AT+CGEQOSRDP={cid}", "+CGEQOSRDP:"),
                                 query(f"AT+C5GQOSRDP={cid}", "+C5GQOSRDP:"))
                if match and match["cid"] == cid and match["value"]:
                    value.update(kind=match["kind"], cid=cid, value=match["value"])
                break
        if value["value"] is None:
            # Without negotiated values, the context's defined QoS still names its 5QI / QCI.
            defined = defined_qos(query("AT+C5GQOS?", "+C5GQOS:"), query("AT+CGEQOS?", "+CGEQOS:"), data_cid)
            if defined:
                value.update(defined)
        if value["value"] is None and value["dl_ambr_kbps"] is None and value["ul_ambr_kbps"] is None:
            value = None
        _qos.update(at=now, key=key, value=value)
    return session_grade(info, _qos["value"], now)


# Session-AMBR unit codes from 3GPP TS 24.501 9.11.4.14, in kbit/s (1 = 1 kbps ... 6 = 1 Mbps ... 11 = 1 Gbps).
AMBR_UNIT_KBPS = {1: 1, 2: 4, 3: 16, 4: 64, 5: 256, 6: 1000, 7: 4000, 8: 16000, 9: 64000, 10: 256000,
                  11: 10**6, 12: 4 * 10**6, 13: 16 * 10**6, 14: 64 * 10**6, 15: 256 * 10**6}


def quectel_ambr(lines):
    """The data session from AT+QNWCFG="nr5g_ambr": "nr5g_ambr",<DNN>,<DL unit>,<DL>,<UL unit>,<UL> per session.

    The IMS (voice) session is skipped; of the rest, the one with the largest downlink AMBR is the data DNN.
    """
    sessions = []
    for row in csv.reader(lines, skipinitialspace=True):
        if len(row) < 6 or row[0] != "nr5g_ambr" or row[1].strip().lower() == "ims":
            continue
        try:
            dl = int(row[3]) * AMBR_UNIT_KBPS[int(row[2])]
            ul = int(row[5]) * AMBR_UNIT_KBPS[int(row[4])]
        except (ValueError, KeyError):
            continue
        sessions.append(dict(dnn=row[1], dl=dl or None, ul=ul or None))
    return max(sessions, key=lambda s: s["dl"] or 0, default=None)


def defined_qos(lines5, lines4, cid=None):
    """5QI from +C5GQOS: <cid>,<5QI>,... or QCI from +CGEQOS: <cid>,<QCI>,...; the data context (cid 1) first."""
    for kind, lines in (("5QI", lines5), ("QCI", lines4)):
        rows = [f for f in (qos_fields(line) for line in lines) if len(f) > 1 and f[0] is not None and f[1] and (cid is None or f[0] == cid)]
        row = next((f for f in rows if f[0] == 1), rows[0] if rows else None)
        if row:
            return dict(kind=kind, cid=row[0], value=row[1], defined=True)
    return None


def qos_query(command, prefix):
    """Ask for the data context (cid 1) first: RM520N rejects the cid-less form that 27.007 also allows."""
    return query(command + "=1", prefix) or query(command, prefix)


def active_slot_cache():
    return read_json("status").get("active")


def snapshot():
    info = network()
    model = query("AT+CGMM")
    pin = sim_state()
    registration = ["LTE " + s for s in query("AT+CEREG?", "+CEREG:")]
    registration += ["NR " + s for s in query("AT+C5GREG?", "+C5GREG:")]
    nw = query("AT+QNWINFO", "+QNWINFO:")
    radio = next(csv.reader(nw), [])
    serving = query('AT+QENG="servingcell"', "+QENG:")
    try:
        neighbours = [line.removeprefix("+QENG:").strip() for line in at('AT+QENG="neighbourcell"', 3)
                      if line.startswith("+QENG:")]
    except (OSError, ValueError):
        neighbours = None
    parsed_neighbours = neighbour_rows(neighbours or [])
    temperatures = query("AT+QTEMP", "+QTEMP:")
    sensors = [int(r[-1]) for r in csv.reader(temperatures, skipinitialspace=True)
               if r and re.fullmatch(r"-?\d+", r[-1]) and -40 <= int(r[-1]) <= 140]
    stats = {}
    iface = info.get("l3_device", "")
    if re.fullmatch(r"[\w.-]+", iface):
        for kind in ("rx", "tx"):
            f = Path("/sys/class/net") / iface / "statistics" / (kind + "_bytes")
            if f.exists():
                stats[kind] = int(f.read_text())
    return dict(observed=int(time.time()), model=" ".join(model), vendor=" ".join(query("AT+CGMI")),
                revision=" ".join(query("AT+CGMR")), active=active_slot(),
                sim=pin, registration=registration,
                technology=radio[0] if radio else None, operator=radio[1] if len(radio)>1 else None,
                band=radio[2] if len(radio)>2 else None, serving=serving, signals=signal_rows(serving),
                neighbours=parsed_neighbours, neighbours_available=neighbours is not None,
                neighbours_unparsed=len(neighbours or []) > len(parsed_neighbours),
                temperature=temperatures, temperature_c=max(sensors, default=None), up=info.get("up", False),
                pending=info.get("pending", False), errors=info.get("errors", []),
                uptime=info.get("uptime"), l3_device=iface, dns=info.get("dns-server", []), traffic=stats,
                qos=bearer_qos(info),
                ipv4=[x["address"] for x in info.get("ipv4-address", [])],
                ipv6=[x["address"] for x in info.get("ipv6-address", [])])


def integer(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise ValueError("数值超出范围")
    return value


def save(a):
    count = integer(a["internal_count"], 0, 2)
    slot = a["slot"]
    if slot not in SLOTS[:count+1] or a["pdp"] not in ("ip", "ipv6", "ipv4v6"):
        raise ValueError("卡槽或 PDP 无效")
    if not re.fullmatch(r"[A-Za-z0-9._-]{0,100}", a["apn"]):
        raise ValueError("APN 格式无效")
    if type(a["auto_switch"]) is not bool:
        raise ValueError("自动切卡配置无效")
    values = {"main.slot": slot, "main.internal_count": count, "main.auto_switch": int(a["auto_switch"]),
              slot+".apn": a["apn"], slot+".pdp": a["pdp"]}
    # Older dashboards included both billing settings with every SIM change.
    if (a["quota_mib"], a["cycle_day"]) != (-1, -1):
        values["main.quota_mib"] = integer(a["quota_mib"], 0, 2147483647)
        values["main.cycle_day"] = integer(a["cycle_day"], 1, 31)
    require_quectel()
    previous = active_slot()
    pending = load_trial()
    if pending.get("phase") == "failed":
        pending.update(phase="rollback", attempts=0, rollback_retry=0)
        write_json("trial", pending)
        raise ValueError("已重新请求恢复原卡槽，恢复后再保存配置")
    if previous is None or pending:
        raise ValueError("卡槽状态未知或正在验证拨号，请稍后重试")
    old = settings()
    if slot != "external" and not GPIO.exists():
        raise ValueError("未检测到内置 SIM 选择线路")
    if slot == previous and all(old["profiles"][slot][key] == a[key] for key in ("apn", "pdp")):
        commit_settings(values)
        write_json("selection", {"slot":slot})
        return {"applied":slot}
    begin_trial(slot, previous, values)
    return {"pending":slot}


def save_profile(a):
    policy = settings()
    slot = a["slot"]
    if slot not in SLOTS[:policy["internal_count"]+1]:
        raise ValueError("SIM 卡槽未配置")
    if a["pdp"] not in ("ip", "ipv6", "ipv4v6") or not re.fullmatch(r"[A-Za-z0-9._-]{0,100}", a["apn"]):
        raise ValueError("APN 或地址类型无效")
    require_quectel()
    active = active_slot()
    if active is None or load_trial() or redial_status()["state"] in REDIAL_PENDING:
        raise ValueError("正在确认蜂窝连接，请稍后重试")
    values = {slot+".apn": a["apn"], slot+".pdp": a["pdp"]}
    previous = policy["profiles"][slot]
    changes = any(previous[k] != a[k] for k in ("apn", "pdp"))
    auth = a.get("auth") or previous.get("auth", "inherit")
    if auth not in ("inherit", "none", "pap", "chap", "both"):
        raise ValueError("不支持的认证方式")
    if auth != "inherit" or previous.get("auth","inherit") != auth:
        values[slot+".auth"] = auth
        if cfg("main.auth_managed") != "1":
            values["main.auth_managed"] = 1
            for key in ("auth", "username", "password"):
                values["main.default_"+key] = run("uci","-q","get","network.cellular."+key,required=False)
        changes |= previous.get("auth", "inherit") != auth
        for key in ("username", "password"):
            saved = cfg(slot+"."+key)
            supplied = a.get(key, "")
            if not isinstance(supplied, str) or not re.fullmatch(r"[^\s*?\[\]\x00-\x1f\x7f]{0,128}", supplied) or supplied.startswith("-"):
                raise ValueError("认证信息不能包含空白、控制字符、通配符或以减号开头")
            value = (supplied or saved) if auth not in ("inherit","none") else ""
            values[slot+"."+key] = value
            changes |= saved != value
    if active == slot and changes:
        begin_trial(slot, active, values)
        return {"pending": slot}
    commit_settings(values)
    return {"applied": slot}


def commit_settings(values):
    run("uci", "batch", stdin="\n".join([f"set c8cell.{k}={shlex.quote(str(v))}" for k,v in values.items()] + ["commit c8cell", ""]))


def begin_trial(slot, previous, values=None):
    if read_json("quota-hold").get("reason"):
        raise ValueError("已达到流量额度，请先调整流量套餐")
    previous_network = {}
    for key in NETWORK_KEYS:
        if run("uci", "-q", "show", "network."+key, required=False):
            previous_network[key] = run("uci", "-q", "get", "network."+key)
    journal = {"slot":slot, "previous":previous, "values":values or {}, "network":previous_network}
    atomic_json(JOURNAL, journal, durable=True)
    write_json("trial", dict(journal, phase="start", deadline=time.monotonic()+180))
    log_event(f"开始验证卡槽 {slot}，原卡槽 {previous}")


def log_event(message):
    run("logger", "-t", "c8-cellular", message, required=False)


def load_trial():
    trial = read_json("trial")
    if trial or not JOURNAL.exists():
        return trial
    journal = json.loads(JOURNAL.read_text())
    # RAM state disappears on reboot. Only finish a commit after the modem proved connectivity.
    phase = "commit" if journal.get("confirmed") else "rollback"
    trial = dict(journal, phase=phase, deadline=0)
    write_json("trial", trial)
    log_event("发现未完成的卡槽变更，继续提交" if phase == "commit" else "发现未完成的卡槽变更，恢复原配置")
    return trial


def finish_trial():
    JOURNAL.unlink(missing_ok=True)
    sync_dir(JOURNAL.parent)
    write_json("trial", {})


def restore_network(previous):
    for key in NETWORK_KEYS:
        path = "network."+key
        if key in previous:
            run("uci", "set", path+"="+previous[key])
        else:
            run("uci", "-q", "delete", path, required=False)
    run("uci", "commit", "network")
    run("ubus", "call", "network", "reload")


def require_quectel():
    if not supported_model(" ".join(query("AT+CGMM"))):
        raise ValueError("模组型号未确认或此操作暂不支持")


def supported_model(model):
    return bool(re.search(r"\bRM(?:520N|500U)", model, re.I))


def radio_settings(a):
    require_quectel()
    modes = {"auto":"AUTO","lte":"LTE","nr":"NR5G","sa":"NR5G","nsa":"LTE:NR5G"}
    cmds = []
    expected = {}
    mode = a.get("mode")
    if mode:
        if mode not in modes:
            raise ValueError("网络模式无效")
        cmds += [f'AT+QNWPREFCFG="mode_pref",{modes[mode]}',
                 'AT+QNWPREFCFG="nr5g_disable_mode",' + {"sa":"2","nsa":"1"}.get(mode,"0")]
        expected.update(mode_pref=modes[mode], nr5g_disable_mode={"sa":"2","nsa":"1"}.get(mode,"0"))
    backups = {}
    for key, field in (("lte","lte_band"),("nr","nr5g_band"),("nsa","nsa_nr5g_band")):
        value = a.get(key)
        if value:
            valid = r"[1-9][0-9]{0,2}(:[1-9][0-9]{0,2}){0,127}"
            backup_key = "main.original_"+field
            saved = cfg(backup_key)
            if value == "restore":
                value = saved
                if not saved:
                    raise ValueError("此频段尚未保存修改前的列表")
            if not re.fullmatch(valid, value):
                raise ValueError("频段格式无效")
            if not saved:
                original = query(f'AT+QNWPREFCFG="{field}"', "+QNWPREFCFG:")
                row = next(csv.reader(original, skipinitialspace=True), [])
                if len(row) != 2 or row[0] != field or not re.fullmatch(valid, row[1]):
                    raise ValueError("无法读取当前频段列表")
                backups[backup_key] = row[1]
            cmds.append(f'AT+QNWPREFCFG="{field}",{value}')
            expected[field] = value
    if a.get("roam"):
        if a["roam"] not in ("0","1"):
            raise ValueError("漫游值无效")
        cmds.append('AT+QNWCFG="data_roaming",' + {"1":"0","0":"1"}[a["roam"]])
        expected["data_roaming"] = {"1":"0","0":"1"}[a["roam"]]
    if backups:
        commit_settings(backups)
    for i, cmd in enumerate(cmds):
        try:
            at(cmd)
        except (OSError, ValueError) as e:
            raise ValueError(f"已应用 {i}/{len(cmds)} 项，后续设置失败：{e}") from e
    actual = radio_readback()
    return {"applied":len(cmds), "radio":actual, "unverified":unverified_prefs(actual, expected)}


def unverified_prefs(actual, expected):
    return [field for field, value in expected.items()
            if set(str(actual.get(field, "")).split(":")) != set(value.split(":"))]


def radio_readback():
    require_quectel()
    fields = ("mode_pref", "nr5g_disable_mode", "lte_band", "nr5g_band", "nsa_nr5g_band")
    result = {}
    for field in fields:
        try:
            rows = query(f'AT+QNWPREFCFG="{field}"', "+QNWPREFCFG:")
            row = next(csv.reader(rows, skipinitialspace=True), [])
            if len(row) == 2 and row[0] == field:
                result[field] = row[1]
        except (ValueError, OSError):
            continue
    result["locks"] = read_cell_locks()
    result["band_options"] = band_defaults()
    roam = next(csv.reader(query('AT+QNWCFG="data_roaming"', "+QNWCFG:"),skipinitialspace=True), [])
    if len(roam) == 2 and roam[0] == "data_roaming" and roam[1] in ("0","1"):
        result["data_roaming"] = roam[1]
    saved = lock_fields("save_ctrl")
    if saved in (["0","0"], ["1","0"], ["0","1"], ["1","1"]):
        result["persistence"] = [value == "1" for value in saved]
    return result


def lock_fields(field):
    for row in csv.reader(query(f'AT+QNWLOCK="{field}"', "+QNWLOCK:"), skipinitialspace=True):
        if row[:1] == [field]:
            return row[1:]
    return []


def read_cell_locks():
    return parse_cell_locks(lock_fields("common/4g"),lock_fields("common/5g"))


def parse_cell_locks(lte_fields, nr_fields):
    state = {}
    for rat, fields in (("lte",lte_fields), ("nr",nr_fields)):
        if fields == ["0"]:
            state[rat] = []
        elif fields and all(s.isascii() and s.isdigit() and len(s) <= 7 for s in fields):
            values = list(map(int, fields))
            if rat == "lte" and len(values) == 1 + 2 * values[0]:
                pairs = list(zip(values[1::2], values[2::2]))
                if all(ch <= 262143 and pci <= 503 for ch, pci in pairs):
                    state[rat] = [dict(channel=ch, pci=pci) for ch, pci in pairs]
            elif rat == "nr" and len(values) == 4:
                pci, ch, scs, band = values
                if pci <= 1007 and ch <= 3279165 and scs in (15,30,60,120,240) and 1 <= band <= 512:
                    state[rat] = [dict(channel=ch, pci=pci, scs=scs, band=band)]
    return state


def set_cell_persistence(enabled):
    require_quectel()
    if type(enabled) is not bool:
        raise ValueError("请选择是否保存锁定")
    flag = str(int(enabled))
    at(f'AT+QNWLOCK="save_ctrl",{flag},{flag}')
    return {"verified":lock_fields("save_ctrl") == [flag,flag]}


def band_defaults():
    fields = ("lte_band", "nr5g_band", "nsa_nr5g_band")
    policy = {row[0]:row[1] for row in csv.reader(query('AT+QNWPREFCFG="policy_band"', "+QNWPREFCFG:"), skipinitialspace=True)
              if len(row) == 2 and row[0] in fields}
    defaults = {}
    for field in fields:
        for value in (policy.get(field), cfg("main.original_"+field)):
            if value and re.fullmatch(r"[1-9][0-9]{0,2}(:[1-9][0-9]{0,2}){0,127}", value):
                defaults[field] = value
                break
    return defaults


def reset_radio():
    require_quectel()
    defaults = band_defaults()
    settings = {"mode_pref":"AUTO", "nr5g_disable_mode":"0"}
    settings.update(defaults)
    skipped = [field for field in ("lte_band","nr5g_band","nsa_nr5g_band") if field not in defaults]
    commands = ['AT+QNWLOCK="common/5g",0','AT+QNWLOCK="common/4g",0']
    commands.extend(f'AT+QNWPREFCFG="{field}",{value}' for field, value in settings.items())
    for index, command in enumerate(commands):
        try:
            at(command)
        except (OSError, ValueError) as exc:
            raise ValueError(f"恢复在第 {index+1}/{len(commands)} 项中断，已下发 {index} 项。请重新读取模组设置。{exc}") from exc
    actual = radio_readback()
    pending = unverified_prefs(actual, settings)
    pending.extend(rat for rat in ("lte","nr") if actual["locks"].get(rat) != [])
    return {"radio":actual, "unverified":pending, "skipped_bands":skipped}


def cell_lock(a, *, verify=True):
    require_quectel()
    technology = a["technology"]
    if technology == "unlock":
        at('AT+QNWLOCK="common/5g",0')
        try:
            at('AT+QNWLOCK="common/4g",0')
        except (OSError, ValueError) as exc:
            raise ValueError(f"已下发 NR 解锁，LTE 解锁失败。请重新读取模组设置。{exc}") from exc
        expected = {"lte":[], "nr":[]}
    elif technology == "lte":
        pci = integer(a["pci"], 0, 503)
        channel = integer(a["channel"], 0, 262143)
        at(f'AT+QNWLOCK="common/4g",1,{channel},{pci}')
        expected = {"lte":[dict(channel=channel, pci=pci)]}
    elif technology == "nr":
        pci = integer(a["pci"], 0, 1007)
        channel = integer(a["channel"], 0, 3279165)
        band = integer(a["band"], 1, 512)
        scs = integer(a["scs"], 15, 240)
        if scs not in (15, 30, 60, 120, 240):
            raise ValueError("SCS 无效")
        at(f'AT+QNWLOCK="common/5g",{pci},{channel},{scs},{band}')
        expected = {"nr":[dict(channel=channel, pci=pci, scs=scs, band=band)]}
    else:
        raise ValueError("小区制式无效")
    if not verify:
        return {"ok":True}
    locks = read_cell_locks()
    return {"ok":True, "locks":locks, "verified":all(locks.get(k) == v for k,v in expected.items())}


def run_scan():
    write_json("scan", {"state":"running", "observed":int(time.time())})
    try:
        lines = at("AT+QSCAN=3,0", 180)
        result = {"state":"done", "cells":[s for s in lines if s.startswith("+QSCAN:")]}
    except (OSError, ValueError) as exc:
        result = {"state":"failed", "error":str(exc)}
    write_json("scan", dict(result, observed=int(time.time())))


def scan_rows(lines):
    cells = {}
    for line in lines:
        if not line.startswith("+QSCAN:"):
            continue
        row = next(csv.reader([line.partition(":")[2]], skipinitialspace=True), [])
        if len(row) < 7 or row[0] not in ("LTE", "NR5G"):
            continue
        rat, mcc, mnc = row[:3]
        if not re.fullmatch(r"[0-9]{3}", mcc) or not re.fullmatch(r"[0-9]{2,3}", mnc):
            continue
        if not all(re.fullmatch(r"-?[0-9]+", field) for field in row[3:7]):
            continue
        channel, pci, rsrp, rsrq = map(int, row[3:7])
        if not 0 <= pci <= (503 if rat == "LTE" else 1007) or not 0 <= channel <= (262143 if rat == "LTE" else 3279165):
            continue
        cell = cells.setdefault((rat, channel, pci), dict(technology=rat, channel=channel, pci=pci, operators=[]))
        plmn = mcc + mnc
        if plmn not in cell["operators"]:
            cell["operators"].append(plmn)
        if -160 <= rsrp <= -20 and rsrp > cell.get("rsrp", -161):
            cell["rsrp"] = rsrp
            cell["rsrq"] = rsrq if -45 <= rsrq <= 0 else None
    return list(cells.values())


def scan_status():
    scan = read_json("scan") or {"state":"idle"}
    if scan["state"] in ("queued","running") and time.time() - scan["observed"] > 240:
        return {"state":"failed","error":"扫描结果已过期"}
    if scan["state"] == "done":
        scan["rows"] = scan_rows(scan.get("cells", []))
    return scan


def update_leds(s):
    radio = [item["technology"] for item in s["signals"]]
    nr = any("NR5G" in name for name in radio + [s["technology"] or ""])
    lte = "LTE" in radio or "LTE" in (s["technology"] or "")
    for suffix, on in ((0, nr), (1, lte and not nr)):
        led = Path("/sys/class/leds") / ("blue:indicator-" + str(suffix))
        if led.is_dir():
            if "[none]" not in (led / "trigger").read_text():
                (led / "trigger").write_text("none")
            desired = "1" if s["up"] and on else "0"
            if (led / "brightness").read_text().strip() != desired:
                (led / "brightness").write_text(desired)


def trial_step(trial, policy, s, now):
    slot = trial["slot"]
    profiles = dict(policy["profiles"])
    values = trial["values"]
    if values:
        profiles[slot] = {**profiles[slot], **{k.split(".",1)[1]:v for k,v in values.items() if k.startswith(slot+".")}}
    if trial["phase"] == "failed":
        return "连续三次恢复失败，检查模组后按立即重拨重试"
    if trial["phase"] == "commit":
        if values:
            commit_settings(values)
        write_json("selection", {"slot":slot, "cooldown":now+300})
        finish_trial()
        log_event("拨号已验证，已提交首选卡槽及配置")
        return "已确认卡槽、SIM 和拨号地址"
    absent = s.get("active") == slot and s.get("sim") == "NOT INSERTED" and now >= trial.get("absent_after", float("inf"))
    if trial["phase"] == "rollback" or now >= trial["deadline"] or absent:
        previous = trial["previous"]
        if now < trial.get("rollback_retry", 0):
            return "等待恢复原卡槽"
        attempts = trial.get("attempts", 0)
        if attempts >= 3:
            trial["phase"] = "failed"
            write_json("trial", trial)
            log_event("三次恢复原卡槽失败，等待人工重试")
            return "连续三次恢复失败，检查模组后按立即重拨重试"
        trial.update(phase="rollback", rollback_retry=now+30, attempts=attempts+1)
        write_json("trial", trial)
        restore_network(trial["network"])
        run("ifdown", "cellular6", required=False)
        run("ifdown", "cellular", required=False)
        choose(previous)
        if sim_state() == "READY":
            run("ifup", "cellular")
            if trial["network"].get("cellular.proto") == "dhcp" and trial["network"].get("cellular.pdptype") == "ipv4v6":
                run("ifup", "cellular6", required=False)
        write_json("selection", {"slot":previous, "last_attempt":slot, "cooldown":now+180})
        finish_trial()
        log_event("已恢复原卡槽和拨号配置")
        return "拨号失败，已恢复原卡槽和配置"
    try:
        if trial["phase"] == "start":
            activate(slot, profiles)
            trial.update(phase="wait", retry=now+45, absent_after=now+30)
            write_json("trial", trial)
        elif s["active"] == slot and s["sim"] == "READY":
            if s["up"] and (s["ipv4"] or s["ipv6"]):
                trial.update(phase="commit", confirmed=True)
                atomic_json(JOURNAL, trial, durable=True)
                write_json("trial", trial)
                return "拨号已验证，准备保存"
            if now >= trial["retry"] and not s["pending"]:
                trial["retry"] = now+45
                write_json("trial", trial)
                profile(slot, profiles)
    except (OSError, ValueError, subprocess.SubprocessError):
        if trial.get("confirmed"):
            raise
        trial["phase"] = "rollback"
        write_json("trial", trial)
        raise
    return "正在验证目标卡槽和拨号地址"


def redial_status():
    job = read_json("redial")
    return {key: job[key] for key in ("state", "observed", "slot", "error", "ipv4", "ipv6")
            if key in job} or {"state":"idle"}


def queue_redial(automatic=False):
    if read_json("quota-hold").get("reason"):
        raise ValueError("已达到流量额度，请先调整流量套餐")
    job = read_json("redial")
    if job.get("state") in REDIAL_PENDING:
        return dict(redial_status(), ok=True)
    if not settings()["enabled"]:
        raise ValueError("模组供电已关闭")
    trial = load_trial()
    if trial and trial["phase"] != "failed":
        raise ValueError("正在验证目标卡槽拨号")
    job = dict(state="queued", observed=int(time.time()), deadline=time.monotonic()+REDIAL_TIMEOUT,
               automatic=automatic)
    if trial:
        trial.update(phase="rollback", attempts=0, rollback_retry=0)
        write_json("trial", trial)
        job.update(phase="rollback", slot=trial["previous"])
    write_json("redial", job)
    return dict(redial_status(), ok=True)


def redial_step(job, policy, s, now):
    """Advance a queued redial from fresh modem and netifd observations."""
    phase = job.get("phase")
    try:
        if now >= job["deadline"]:
            raise ValueError("重拨超时，未确认拨号地址")
        if not supported_model(s.get("model", "")):
            return
        if phase == "rollback":
            trial = load_trial()
            if trial.get("phase") == "failed":
                raise ValueError("恢复原卡槽失败")
            if trial:
                job["state"] = "running"
            elif s["active"] == job["slot"] and s["sim"] == "READY" and s["up"] and (s["ipv4"] or s["ipv6"]):
                job.update(state="done", ipv4=bool(s["ipv4"]), ipv6=bool(s["ipv6"]))
        elif phase is None:
            if s["active"] is None or s["sim"] != "READY":
                raise ValueError("SIM 未就绪")
            run("ifdown", "cellular6", required=False)
            run("ifdown", "cellular")
            job.update(state="running", phase="wait_down", slot=s["active"])
        elif s["active"] != job["slot"] or s["sim"] != "READY":
            raise ValueError("重拨时卡槽或 SIM 状态发生变化")
        elif phase == "wait_down" and not s["up"] and not s["pending"]:
            profile(job["slot"], policy["profiles"])
            job["phase"] = "wait_up"
        elif phase == "wait_up" and s["up"] and (s["ipv4"] or s["ipv6"]):
            job.update(state="done", ipv4=bool(s["ipv4"]), ipv6=bool(s["ipv6"]))
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        job.update(state="failed", error="重拨操作超时" if isinstance(exc, subprocess.TimeoutExpired) else str(exc))
    job["observed"] = int(time.time())
    write_json("redial", job)


def stable_seconds():
    raw = cfg("main.stable_seconds", "60")
    return int(raw) if raw.isdecimal() and 10 <= int(raw) <= 300 else 60


def signal_moved(s, previous):
    """True when the serving cell changed or RSRP/SINR moved by 3 dB or more."""
    def first(state):
        rows = state.get("signals") or []
        return next(((r.get("pci"), r.get("rsrp"), r.get("sinr")) for r in rows), (None, None, None))
    now, before = first(s), first(previous)
    if now[0] != before[0]:
        return True
    return any(a is not None and b is not None and abs(a - b) >= 3 for a, b in zip(now[1:], before[1:]))


def monitor_interval(s, busy, hint_until, now, uptime, stable, calm):
    """Poll every 10 s while anything is changing, otherwise at the stable interval."""
    connected = s.get("up") and (s.get("ipv4") or s.get("ipv6"))
    if busy or not connected or hint_until > now or uptime < 300 or s.get("link_action") != "已连接" or not calm:
        return FAST_SECONDS
    return stable


def wait(interval):
    """Sleep up to interval seconds; an RPC kick or an optimizer fast hint ends the wait early."""
    def stamp():
        try:
            return (RUN / "kick").stat().st_mtime_ns
        except OSError:
            return None
    start = stamp()
    deadline = time.monotonic() + interval
    while time.monotonic() < deadline:
        time.sleep(1)
        if stamp() != start:
            return
        if interval > FAST_SECONDS and read_json("opt-fast").get("until", 0) > time.time():
            return


def cellular_reachable(device):
    """Test two independent IPv4 paths without DNS, ICMP or the wired fallback."""
    for address in ("223.5.5.5", "1.12.12.12"):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.settimeout(2)
            # A local setup error must never count as a failed Internet check.
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, device.encode() + b"\0")
            try:
                probe.connect((address, 443))
                return True
            except TimeoutError:
                continue
            except ConnectionError:
                # An explicit rejection proves a return path exists.
                return True
            except OSError as exc:
                if exc.errno not in (errno.ENETUNREACH, errno.EHOSTUNREACH, errno.ETIMEDOUT):
                    raise
    return False


def radio_label(status):
    return "+".join(sorted(f"{row.get('technology')}@{row.get('channel')}/{row.get('pci')}"
                           for row in status.get("signals") or [])) or "无服务小区读数"


def tx_counters(device):
    root = Path("/sys/class/net") / device
    try:
        return tuple(int((root / key).read_text()) for key in
                     ("queues/tx-0/tx_timeout", "statistics/tx_errors", "statistics/rx_errors"))
    except (OSError, ValueError):
        return None


class LinkHealth:
    """Only redial a previously working session after sustained loss of data."""

    def __init__(self):
        self.session = None
        self.next_check = 0
        self.cooldown = 0
        self.armed = False
        self.failures = 0
        self.last_rx = None
        self.verifying = None
        self.last_redial = None
        self.counters = None
        self.fast_until = 0

    def check(self, status, busy, now):
        device = status.get("l3_device", "")
        rx = status.get("traffic", {}).get("rx")
        path = (device, status.get("active"), status.get("apn"))
        if status.get("sim") != "READY" or (self.verifying and path[1:] != self.verifying[1:]):
            self.verifying = None
        if (busy or not status.get("up") or status.get("pending") or not status.get("ipv4")
                or status.get("sim") != "READY" or not status.get("active")
                or not re.fullmatch(r"wwan[0-9]+", device) or rx is None
                or (status.get("uptime") or 0) < 90):
            self.session = None
            self.counters = None
            return False
        session = (path, tuple(status["ipv4"]))
        current = tx_counters(device)
        old, self.counters = self.counters, current
        if self.session == session and old and current and current[0] > old[0]:
            cell = next(iter(status.get("signals") or []), {})
            log_event(f"{device} 发送超时新增 {current[0]-old[0]} 次，累计 {current[0]}，"
                      f"TX/RX 错误累计 {current[1]}/{current[2]}，"
                      f"频点/PCI {cell.get('channel')}/{cell.get('pci')}，"
                      f"SINR {cell.get('sinr')}，温度 {status.get('temperature_c')}℃")
            # A timeout alone is not evidence that the Internet is still down.
            if not self.failures:
                self.next_check = now
            self.fast_until = now + 180
        if self.session != session:
            self.session = session
            # Only our own recovery may carry a verified path across a DHCP change.
            self.armed = self.verifying == path
            if not self.armed:
                self.verifying = None
            self.failures = 0
            self.last_rx = rx
            self.next_check = now
        if now < self.next_check:
            return False
        if now - self.next_check > 90:
            self.failures = 0
        self.next_check = now + 45
        received = rx - self.last_rx
        self.last_rx = rx
        if cellular_reachable(device):
            if self.failures or self.verifying:
                log_event(f"{device} 蜂窝公网探测已恢复")
            self.verifying = None
            self.armed = True
            self.failures = 0
            return False
        if not self.armed or received < 0 or received >= 131072:
            self.failures = 0
            return False
        if self.failures < 3:
            self.failures += 1
            log_event(f"{device} IPv4 双目标探测失败 {self.failures}/3，接收 {received} 字节，"
                      f"重拨冷却剩余 {max(0, int(self.cooldown-now))} 秒")
        return self.failures >= 3 and now >= self.cooldown

    def recover(self, status, now):
        # Probes run without the modem lock. Recheck state before queueing work.
        with locked():
            if (load_trial() or scan_status()["state"] in REDIAL_PENDING
                    or redial_status()["state"] in REDIAL_PENDING
                    or read_json("quota-hold").get("reason") or not settings()["enabled"]):
                return
            info = network()
            if (not info.get("up") or info.get("pending") or info.get("l3_device") != status["l3_device"]
                    or [row["address"] for row in info.get("ipv4-address", [])] != status["ipv4"]
                    or active_slot() != status["active"] or (info.get("uptime") or 0) < status["uptime"]):
                return
            queue_redial(automatic=True)
            self.verifying = (status["l3_device"], status["active"], status.get("apn"))
            self.session = None
            delay = 300 if self.last_redial is None or now - self.last_redial >= 3600 else 1800
            self.cooldown = now + delay
            self.last_redial = now
            self.armed = False
            self.failures = 0
            log_event(f"蜂窝接口仍有地址但持续无响应，已请求重拨，等待公网验证，冷却 {delay//60} 分钟")


def monitor():
    health = LinkHealth()
    failures = 0
    retry = 0
    action = ""
    previous = {}
    calm_after = 0.0
    while True:
        interval = FAST_SECONDS
        try:
            with locked():
                policy = settings()
                job = read_json("redial")
                now = time.monotonic()
                if job.get("state") in REDIAL_PENDING and (now >= job["deadline"] or not policy["enabled"]):
                    job.update(state="failed", observed=int(time.time()),
                               error="重拨超时，未确认拨号地址" if policy["enabled"] else "模组供电已关闭")
                    write_json("redial", job)
                    action = job["error"]
                if not policy["enabled"]:
                    health = LinkHealth()
                    if POWER.exists() and POWER.read_text().strip() != "0":
                        POWER.write_text("0")
                    interval = stable_seconds()
                    s = dict(enabled=False, up=False, signals=[], technology=None, observed=int(time.time()),
                             link_action="模组供电已关闭", interval=interval)
                    write_json("status", s)
                    update_leds(s)
                    continue
                # If the boot loader already powered up the module, leave the line alone.
                if (POWER.exists() and time.monotonic() >= 30
                        and not any(Path("/sys/class/tty").glob("ttyUSB*"))):
                    if POWER.read_text().strip() == "0":
                        POWER.write_text("1")
                s = snapshot()
                s["enabled"] = True
                s["configured_slots"] = list(SLOTS[:policy["internal_count"]+1])
                s["apn"] = policy["profiles"].get(s["active"], {}).get("apn")
                s["selector_available"] = GPIO.exists()
                now = time.monotonic()
                trial = load_trial()
                selection = read_json("selection")
                desired = selection.get("slot", policy["slot"])
                slot_states = read_json("slot-states")
                if s["active"]:
                    slot_states[s["active"]] = {"sim":s["sim"], "observed":s["observed"]}
                    write_json("slot-states", slot_states)
                s["slot_states"] = slot_states
                redial_pending = job.get("state") in REDIAL_PENDING
                if trial or not job.get("automatic") or read_json("quota-hold").get("reason"):
                    health.verifying = None
                if trial and (trial["phase"] == "commit" or supported_model(s["model"])):
                    action = trial_step(trial, policy, s, now)
                    if redial_pending:
                        redial_step(job, policy, s, now)
                    failures = 0
                    retry = now+30
                elif redial_pending:
                    redial_step(job, policy, s, now)
                    action = {"done":"重拨完成，已确认地址", "failed":job.get("error", "重拨失败")}.get(job["state"], "正在重拨")
                    failures = 0
                    retry = now+30
                elif read_json("quota-hold").get("reason"):
                    if s["up"] or s["pending"]:
                        run("ifdown", "cellular6", required=False)
                        run("ifdown", "cellular")
                    action = "已达流量额度，暂停蜂窝拨号"
                    failures = 0
                    retry = 0
                elif supported_model(s["model"]) and s["active"] and now >= retry:
                    retry = now+45
                    faults = not (s["up"] and (s["ipv4"] or s["ipv6"]))
                    failures = failures + 1 if faults else 0
                    if desired != s["active"]:
                        begin_trial(desired, s["active"])
                        action = "正在恢复已选卡槽"
                    elif (failures >= 3 and policy["auto_switch"] and policy["internal_count"] > 0
                          and now >= selection.get("cooldown",0)):
                        slots = SLOTS[:policy["internal_count"]+1]
                        last = selection.get("last_attempt", desired)
                        choices = [slots[(slots.index(last)+i) % len(slots)] for i in range(1,len(slots)+1)] if last in slots else slots
                        candidate = next((v for v in choices if v != desired), None)
                        if candidate:
                            begin_trial(candidate, s["active"])
                            action = "持续掉线，尝试备用 SIM"
                        failures = 0
                    elif faults and s["sim"] == "READY" and (not s["pending"] or failures >= 3):
                        activate(desired, policy["profiles"])
                        action = "正在拨号"
                    elif not faults:
                        action = "已连接"
                elif not supported_model(s["model"]):
                    action = "等待支持的移远模组"
                s["link_action"] = action
                if previous.get("enabled") and radio_label(previous) != radio_label(s):
                    log_event(f"服务小区采样变化 {radio_label(previous)} → {radio_label(s)}，"
                              f"接口在线 {int(bool(s['up']))}，{action}")
                if signal_moved(s, previous):
                    calm_after = time.monotonic() + 300
                busy = (bool(read_json("trial")) or read_json("redial").get("state") in REDIAL_PENDING
                        or scan_status()["state"] in REDIAL_PENDING)
                uptime = float(Path("/proc/uptime").read_text().split()[0])
                interval = monitor_interval(s, busy, read_json("opt-fast").get("until", 0), time.time(), uptime,
                                            stable_seconds(), time.monotonic() >= calm_after)
                s["interval"] = interval
                previous = s
                write_json("status", s)
                update_leds(s)
                if scan_status()["state"] == "queued" and not read_json("trial") and not redial_pending:
                    run_scan()
            if health.check(s, busy or action != "已连接", time.monotonic()):
                health.recover(s, time.monotonic())
                interval = FAST_SECONDS
            elif health.failures or health.verifying or time.monotonic() < health.fast_until:
                interval = FAST_SECONDS
        except BlockingIOError:
            pass
        except (OSError, ValueError, subprocess.SubprocessError) as e:
            cached = read_json("status")
            cached["error"] = str(e)
            cached["stale"] = True
            write_json("status", cached)
        finally:
            wait(interval)


AT_QUERIES = frozenset((
    "AT", "AT+QNWCFG=?", "AT+CFUN?", "AT+CPIN?", "AT+CGMI", "AT+CGMM", "AT+CGMR",
    "AT+CSQ", "AT+CESQ", "AT+CEREG?", "AT+C5GREG?", "AT+COPS?", "AT+CGATT?",
    "AT+CGACT?", "AT+CGDCONT?", 'AT+QCFG="USBNET"', 'AT+QENG="SERVINGCELL"',
    'AT+QENG="NEIGHBOURCELL"', 'AT+QNWINFO', "AT+QCCID", "AT+CIMI", "AT+CGSN",
    "AT+CNUM", "AT+CGPADDR=1", "AT+CGCONTRDP=1", "AT+CGEQOSRDP=1", "AT+C5GQOSRDP=1",
    'AT+QNWLOCK="COMMON/4G"', 'AT+QNWLOCK="COMMON/5G"',
    # Bearer QoS without a cid, and Quectel's own AMBR report (RM520N answers neither 27.007 form for SA).
    "AT+CGEQOSRDP", "AT+C5GQOSRDP", "AT+CGCONTRDP", 'AT+QNWCFG="NR5G_AMBR"', 'AT+QNWCFG="LTE_AMBR"',
))


def at_diagnostics(value, confirmed=False):
    if not isinstance(value, str) or not re.fullmatch(r"[ -~]{2,80}", value):
        raise ValueError("请输入一条支持的 AT 查询")
    command = value.strip().upper()
    scan = command == "AT+QSCAN=3,0"
    change = re.fullmatch(r'AT\+QNWPREFCFG="MODE_PREF",(AUTO|LTE|NR5G)', command)
    read_only = command in AT_QUERIES or re.fullmatch(r"AT\+[A-Z][A-Z0-9]{0,30}\?", command)
    if not read_only and not (scan or change):
        raise ValueError("仅支持页面列出的只读 AT 查询")
    if redial_status()["state"] in REDIAL_PENDING or load_trial():
        raise ValueError("请等待拨号任务结束")
    require_quectel()
    if scan or change:
        if confirmed is not True:
            return {"confirm":"全频扫描最长约三分钟，蜂窝数据可能短暂中断。" if scan else "切换制式可能导致重新驻网或暂时失联。"}
        if scan:
            state = scan_status()["state"]
            if state not in ("queued","running"):
                write_json("scan", {"state":"queued","observed":int(time.time())})
                (RUN / "kick").touch()
            return {"scan":True}
        at('AT+QNWPREFCFG="mode_pref",'+change[1], 5)
        rows = query('AT+QNWPREFCFG="mode_pref"', '+QNWPREFCFG:')
        if ["mode_pref",change[1]] not in list(csv.reader(rows,skipinitialspace=True)):
            raise ValueError("模组已接收设置，但未确认目标制式")
        return {"output":'+QNWPREFCFG: '+rows[0]}
    # Command keywords are case-insensitive. Preserve the known Quectel selector spelling.
    wire_command = re.sub(r'"([^"]+)"', lambda match: '"' + match[1].lower() + '"', command)
    lines = at(wire_command, 3)
    return {"output": "\n".join(lines)[:16384]}


def platform_info():
    status = read_json("status")
    board = Path("/tmp/sysinfo/board_name")
    iface = status.get("l3_device", "")
    driver = Path("/sys/class/net") / iface / "device/driver"
    info = dict(board=board.read_text().strip() if board.exists() else "", model=status.get("model", ""),
                firmware=status.get("revision", ""), data_device=iface, observed=status.get("observed", 0),
                usb_driver=driver.resolve().name if re.fullmatch(r"[a-zA-Z0-9_.-]{1,15}", iface) and driver.is_symlink() else "",
                usb_mode="", ims="")
    if not supported_model(info["model"]) or not status.get("enabled"):
        return info
    try:
        with locked():
            if redial_status()["state"] in REDIAL_PENDING or load_trial():
                return info
            for key, option in (("usb_mode", "usbnet"), ("ims", "ims")):
                rows = query(f'AT+QCFG="{option}"', "+QCFG:")
                for row in csv.reader(rows, skipinitialspace=True):
                    if len(row) >= 2 and row[0] == option and all(v.isdecimal() for v in row[1:]):
                        info[key] = ",".join(row[1:])
                        break
    except BlockingIOError:
        pass
    return info


def serving_sample(serving, registration):
    """Match QENG to its registration domain. NOCONN is a valid idle cell."""
    rows = list(csv.reader(serving, skipinitialspace=True))
    state = next((r[1] for r in rows if r[:1] == ["servingcell"] and len(r) > 1), None)
    if state in ("SEARCH", "LIMSRV"):
        return {"state": "searching" if state == "SEARCH" else "limited"}
    if state not in ("NOCONN", "CONNECT"):
        return {"state": "unavailable"}
    cells = signal_rows(serving)
    domain = "NR" if any(r["technology"] == "NR5G-SA" for r in cells) else "LTE"
    if registration.get(domain) not in (1, 5):
        return {"state": {0: "unregistered", 2: "searching", 3: "denied"}.get(
            registration.get(domain), "unavailable")}
    valid = [r for r in cells if -156 <= r.get("rsrp", 0) <= -31]
    if not valid:
        return {"state": "unavailable"}
    signal = next((r for r in valid if r["technology"].startswith("NR")), valid[0])
    for row in rows:
        fields = row[2:] if row[:1] == ["servingcell"] else row
        if fields[:1] != [signal["technology"]]:
            continue
        index = 1 if fields[0] == "NR5G-NSA" else 2
        plmn = "".join(fields[index:index + 2])
        if re.fullmatch(r"[0-9]{5,6}", plmn):
            signal["operator"] = plmn
    return {"state": "registered", "signal": signal}


def live_signal():
    try:
        with locked():
            if cfg("main.enabled", "1") != "1":
                return {"state": "off"}
            if redial_status()["state"] in REDIAL_PENDING or read_json("trial").get("phase") in ("start", "wait", "rollback"):
                return {"state": "dialing"}
            cached = read_json("live-signal")
            now = time.monotonic()
            if 0 <= now - cached.get("sampled", -2) < 1:
                return cached
            sim = sim_state()
            if sim != "READY":
                return {"state": "sim" if sim else "unavailable", "sim": sim}
            serving = query('AT+QENG="servingcell"', "+QENG:")
            domain = "NR" if any("NR5G-SA" in line for line in serving) else "LTE"
            command = "+C5GREG" if domain == "NR" else "+CEREG"
            values = query("AT" + command + "?", command + ":")
            registration = {}
            for value in values:
                match = re.match(r"^\d+,\s*(\d+)(?:,|$)", value)
                if match:
                    registration[domain] = int(match[1])
            sample = serving_sample(serving, registration)
            sample.update(observed=int(time.time()), sampled=time.monotonic())
            write_json("live-signal", sample)
            return sample
    except BlockingIOError:
        return {"state": "busy"}


def link_counters():
    info = json.loads(run("ubus", "call", "network.interface.cellular", "status", required=False) or "{}")
    device = info.get("l3_device", "")
    if not info.get("up") or not re.fullmatch(r"[\w-][\w.-]{0,14}", device):
        return {}
    root = Path("/sys/class/net") / device
    try:
        return dict(device=device, ifindex=int((root / "ifindex").read_text()),
                    uptime=info.get("uptime"), sampled=time.monotonic(),
                    rx=int((root / "statistics/rx_bytes").read_text()),
                    tx=int((root / "statistics/tx_bytes").read_text()))
    except (OSError, ValueError):
        return {}


def main(method, a):
    if method == "dashboardSystem":
        return dashboard_system()
    if method == "liveSignal":
        return live_signal()
    if method == "linkCounters":
        return link_counters()
    if method == "adapterSettings":
        return adapter_settings()
    if method == "platformInfo":
        return platform_info()
    if method == "status":
        s = read_json("status")
        interval = s.get("interval") if type(s.get("interval")) is int else FAST_SECONDS
        s["stale"] = bool(s.get("stale") or time.time() - s.get("observed", 0) > max(60, 2 * interval + 15))
        return s
    if method == "settings":
        return settings()
    if method == "scanStatus":
        return scan_status()
    if method == "redialStatus":
        return redial_status()
    with locked():
        if method == "setModemField":
            return set_modem_field(a)
        if method == "modemIdentity":
            if load_trial() or redial_status()["state"] in REDIAL_PENDING:
                raise ValueError("请等待拨号任务结束")
            return modem_identity()
        if method == "radioReadback":
            return radio_readback()
        if method == "saveProfile":
            return save_profile(a)
        if method == "saveAdapter":
            return save_adapter(a)
        if method == "atQuery":
            return at_diagnostics(a.get("command"),a.get("confirmed",False))
        if method == "redial":
            return queue_redial()
        if method in ("power", "save", "radio", "cellLock", "pin") and redial_status()["state"] in REDIAL_PENDING:
            raise ValueError("正在重拨，请稍后再操作")
        if method == "power":
            return power(a["enabled"])
        if method == "save":
            return save(a)
        if method in ("resetRadio", "setCellPersistence"):
            if load_trial() or redial_status()["state"] in REDIAL_PENDING:
                raise ValueError("请等待拨号任务结束")
            return reset_radio() if method == "resetRadio" else set_cell_persistence(a.get("enabled"))
        if method == "radio":
            return radio_settings(a)
        if method == "cellLock":
            return cell_lock(a)
        if method == "pin":
            require_quectel()
            if not re.fullmatch(r"[0-9]{4,8}", a["pin"]):
                raise ValueError("PIN 需为 4 至 8 位数字")
            if query("AT+CPIN?", "+CPIN:") != ["SIM PIN"]:
                raise ValueError("当前 SIM 未请求 PIN")
            at('AT+CPIN="' + a["pin"] + '"', 5)
            return {"ok":True}
        if method == "cells":
            require_quectel()
            if a.get("scan"):
                if load_trial():
                    raise ValueError("请等拨号验证结束后再扫描")
                write_json("scan", {"state":"queued","observed":int(time.time())})
                return {"state":"queued"}
            lines = at('AT+QENG="neighbourcell"')
            return {"cells":lines, "rows":neighbour_rows(
                [line.removeprefix("+QENG:").strip() for line in lines if line.startswith("+QENG:")])}
        raise ValueError("未知操作")


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1] == "monitor":
        monitor()
    else:
        try:
            result = main(sys.argv[1], json.load(sys.stdin))
            if sys.argv[1] in KICK_METHODS:
                try:
                    (RUN / "kick").touch()
                except OSError:
                    pass
            print(json.dumps(result, ensure_ascii=False))
        except BlockingIOError:
            print(json.dumps({"error":"模块正忙，请稍后重试"},ensure_ascii=False))
        except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as exc:
            print(json.dumps({"error":"操作超时" if isinstance(exc, subprocess.TimeoutExpired) else str(exc)},ensure_ascii=False))
