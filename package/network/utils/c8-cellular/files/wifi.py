#!/usr/bin/python3
"""Wi-Fi channel selection for the optimizer.

Neighbouring access points are scanned through iwinfo, channels are scored by how much of their
spectrum overlaps strong neighbours (plus measured busy time when the driver reports a survey),
and a better channel is applied with a channel switch announcement (CSA) so clients stay connected.
Nothing is written to /etc/config: after a reboot the configured channel (or ACS) applies again.
"""
import json
import re
import subprocess

TWO_G = (1, 6, 11)
# 5 GHz blocks by bandwidth: (channels, centre channel). DFS channels are 52-144.
BLOCKS = {
    20: [((c,), c) for c in (36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140,
                             144, 149, 153, 157, 161, 165)],
    40: [((36, 40), 38), ((44, 48), 46), ((52, 56), 54), ((60, 64), 62), ((100, 104), 102), ((108, 112), 110),
         ((116, 120), 118), ((124, 128), 126), ((132, 136), 134), ((140, 144), 142), ((149, 153), 151), ((157, 161), 159)],
    80: [((36, 40, 44, 48), 42), ((52, 56, 60, 64), 58), ((100, 104, 108, 112), 106), ((116, 120, 124, 128), 122),
         ((132, 136, 140, 144), 138), ((149, 153, 157, 161), 155)],
}


def dfs(channel):
    return 52 <= channel <= 144


def frequency(channel):
    return 2407 + 5 * channel if channel <= 14 else 5000 + 5 * channel


UBUS_ERRORS = {2: "参数无效", 3: "方法不存在", 4: "对象不存在", 5: "无数据", 6: "无权限", 7: "超时", 8: "不支持"}


def call(*args, timeout=15):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        detail = (result.stderr or "").strip().splitlines()[-1:] or [UBUS_ERRORS.get(result.returncode, "")]
        raise ValueError(f"{args[0]} {' '.join(args[1:4])} 失败（{result.returncode}：{detail[0][:120]}）")
    return result.stdout


def ubus(path, method, payload=None, timeout=15):
    out = call("ubus", "call", path, method, json.dumps(payload or {}), timeout=timeout)
    return json.loads(out or "{}")


def bandwidth(htmode):
    match = re.search(r"(\d+)", htmode or "")
    return int(match[1]) if match else 20


# ---------------------------------------------------------------- reading the system

def radios():
    """Active AP radios: [{radio, band, ifname, configured, htmode, width}]."""
    status = ubus("network.wireless", "status")
    found = []
    for name, radio in sorted(status.items()):
        config = radio.get("config", {})
        ap = next((i for i in radio.get("interfaces", []) if i.get("ifname") and i.get("config", {}).get("mode") == "ap"), None)
        if not radio.get("up") or not ap:
            continue
        band = config.get("band") or ("2g" if str(config.get("hwmode", "")).endswith("g") else "5g")
        if band not in ("2g", "5g"):
            continue
        found.append(dict(radio=name, band=band, ifname=ap["ifname"], configured=str(config.get("channel", "auto")),
                          htmode=config.get("htmode", ""), width=bandwidth(config.get("htmode", "")),
                          country=str(config.get("country") or "").upper() or None))
    return found


def regdomain():
    """{"global" | "phyN": (country, dfs_region)} from `iw reg get`; dfs_region is "FCC", "ETSI", "JP" or "UNSET".

    With no country configured the kernel runs the world domain 00: no DFS region (so no radar check can run)
    and NO-IR on 52-64, 100-144 and 149-165, i.e. an AP may not start there.
    """
    try:
        out = call("iw", "reg", "get", timeout=8)
    except (ValueError, OSError, subprocess.SubprocessError):
        return {}
    found, scope = {}, "global"
    for line in out.splitlines():
        line = line.strip()
        match = re.match(r"(global|phy#(\d+))", line)
        if match:
            scope = "global" if match[1] == "global" else f"phy{match[2]}"
            continue
        match = re.match(r"country (\w\w):\s*DFS-(\w+)", line)
        if match and scope not in found:
            found[scope] = (match[1], match[2])
    return found


def reg_for(regs, ifname):
    return regs.get(ifname.split("-")[0]) or regs.get("global") or (None, None)


def current_channel(ifname):
    info = ubus("iwinfo", "info", {"device": ifname})
    return info.get("channel")


def allowed_channels(ifname):
    rows = ubus("iwinfo", "freqlist", {"device": ifname}).get("results", [])
    return {row["channel"] for row in rows if isinstance(row.get("channel"), int) and not row.get("restricted")}


def clients(ifname):
    """Associated stations from hostapd, or from the driver's station list when hostapd does not answer."""
    try:
        return len(ubus("hostapd." + ifname, "get_clients").get("clients", {}))
    except (ValueError, OSError, subprocess.SubprocessError):
        pass
    try:
        return len(ubus("iwinfo", "assoclist", {"device": ifname}).get("results", []))
    except (ValueError, OSError, subprocess.SubprocessError):
        return None


def scan(ifname):
    """Neighbour APs: [{channel, signal, width, center, ssid}] from one iwinfo scan."""
    rows = ubus("iwinfo", "scan", {"device": ifname}, timeout=25).get("results", [])
    neighbours = []
    for row in rows:
        channel, signal = row.get("channel"), row.get("signal")
        if not isinstance(channel, int) or not isinstance(signal, (int, float)):
            continue
        width, center = 20, channel
        vht = row.get("vht_operation") or {}
        ht = row.get("ht_operation") or {}
        if isinstance(vht.get("channel_width"), int) and vht.get("channel_width") >= 80:
            width = vht["channel_width"]
            center = vht.get("center_freq_1", channel)
        elif ht.get("channel_width") == 2040 or ht.get("channel_width") == 40:
            width = 40
            offset = {"above": 2, "below": -2}.get(ht.get("secondary_channel_offset"), 0)
            center = channel + offset
        neighbours.append(dict(channel=channel, signal=int(signal), width=width, center=center,
                               ssid=(row.get("ssid") or "")[:32]))
    return neighbours


def survey(ifname):
    """Busy share per channel from `iw survey dump`, when the driver provides it."""
    try:
        out = call("iw", "dev", ifname, "survey", "dump", timeout=8)
    except (ValueError, OSError, subprocess.SubprocessError):
        return {}
    busy, block = {}, {}
    for line in out.splitlines() + ["Survey data from"]:
        line = line.strip()
        if line.startswith("Survey data from") and block.get("freq"):
            if block.get("active"):
                busy[block["freq"]] = round(100 * block.get("busy", 0) / block["active"], 1)
            block = {}
        match = re.match(r"frequency:\s+(\d+)", line)
        if match:
            block["freq"] = int(match[1])
        match = re.match(r"channel (active|busy) time:\s+(\d+)", line)
        if match:
            block[match[1]] = int(match[2])
    return busy


# ---------------------------------------------------------------- scoring

def weight(signal):
    """A neighbour's weight: 1 at -60 dBm, x10 per 10 dB stronger, negligible below -90 dBm."""
    return 10 ** ((max(-95, min(-30, signal)) + 60) / 10)


def span(center, width):
    return center - width // 10, center + width // 10


def overlap(a, b):
    """Fraction of span a covered by span b (channel-number units, 5 MHz each)."""
    low, high = max(a[0], b[0]), min(a[1], b[1])
    return max(0.0, (high - low) / max(1, a[1] - a[0])) if high > low else 0.0


# 5 GHz channels open to Wi-Fi in mainland China (MIIT 2002/277 and 2012/620): 36-64 (52-64 with DFS) and 149-165.
# 100-144 is not allowed there, and phones sold in China cannot join an AP on it.
CN_5G = frozenset((36, 40, 44, 48, 52, 56, 60, 64, 149, 153, 157, 161, 165))


def regional(band, allowed, in_china):
    return set(allowed) & CN_5G if band == "5g" and in_china else set(allowed)


def candidates(band, width, allowed, allow_dfs):
    if band == "2g":
        return [((c,), c) for c in TWO_G if c in allowed]
    usable = []
    for block in BLOCKS.get(min(width, 80) if width in (20, 40, 80) else 80, BLOCKS[80]):
        channels, _ = block
        if all(c in allowed for c in channels) and (allow_dfs or not any(dfs(c) for c in channels)):
            usable.append(block)
    return usable


def score(block, band, width, neighbours, busy):
    """Interference score of one candidate block (lower is better) and the neighbour count it sees."""
    channels, center = block
    if band == "2g":
        mine = (center - 2, center + 2)            # a 20 MHz 2.4 GHz channel spans about 4 channel numbers
        others = lambda n: (n["center"] - 2 * n["width"] // 20, n["center"] + 2 * n["width"] // 20)
    else:
        mine = span(center, width)
        others = lambda n: span(n["center"], n["width"])
    total, seen = 0.0, 0
    for n in neighbours:
        share = overlap(mine, others(n))
        if share > 0:
            seen += 1
            total += weight(n["signal"]) * share
    measured = [busy[frequency(c)] for c in channels if frequency(c) in busy]
    if measured:
        total += max(measured) / 10     # 10 points per 100% busy, comparable to one strong neighbour
    return round(total, 2), seen, (max(measured) if measured else None)


def dfs_observed(neighbours, busy):
    """Whether this scan actually looked at DFS spectrum.

    Access-point scans often skip radar channels or only listen passively, so an empty DFS block
    means "unknown", not "clean", unless some AP or survey sample was seen there.
    """
    return any(dfs(n["channel"]) for n in neighbours) or any(5260 <= f <= 5720 for f in busy)


def evaluate(radio, current, neighbours, allowed, busy, allow_dfs):
    """Score every usable block; returns rows sorted best first and the current block's row."""
    width = radio["width"] if radio["band"] == "5g" else 20
    observed = dfs_observed(neighbours, busy)
    rows = []
    for block in candidates(radio["band"], width, allowed, allow_dfs):
        value, seen, load = score(block, radio["band"], width, neighbours, busy)
        radar = any(dfs(c) for c in block[0])
        rows.append(dict(channel=block[0][0], channels=list(block[0]), center=block[1], score=value, aps=seen,
                         busy=load, dfs=radar, verified=not radar or observed, current=current in block[0]))
    rows.sort(key=lambda r: (r["score"], r["dfs"], r["channel"]))
    now = next((r for r in rows if r["current"]), None)
    if now is None and current:
        # The radio sits on a channel outside the candidate set (e.g. DFS when not allowed): score it too.
        block = next(((tuple(b[0]), b[1]) for b in BLOCKS.get(width, BLOCKS[20]) if current in b[0]), ((current,), current))
        value, seen, load = score(block, radio["band"], width, neighbours, busy)
        now = dict(channel=current, channels=list(block[0]), center=block[1], score=value, aps=seen, busy=load,
                   dfs=dfs(current), current=True)
    return rows, now


def better(rows, now, gain=0.3, floor=1.0):
    """The block to move to, or None.

    It must cut interference by at least gain (30%) and floor points. A non-DFS block wins whenever one
    qualifies, because it can be reached seamlessly; DFS blocks need a radar check (CAC) and are only
    offered when no non-DFS block qualifies and the scan actually covered DFS spectrum.
    """
    if not rows or now is None:
        return None
    need = max(floor, gain * now["score"])
    usable = [r for r in rows if not r["current"] and r["channel"] not in now["channels"]
              and r.get("verified", True) and now["score"] - r["score"] >= need]
    plain = [r for r in usable if not r["dfs"]]
    return (plain or usable or [None])[0]


def switch(radio, row, count=10, force=False):
    """Move the radio with a channel switch announcement; clients follow without a reconnect.

    hostapd refuses a CSA into a DFS channel that has not passed its radar check. With force it falls
    back to restarting the radio on the new channel, which runs the CAC (about a minute offline).
    """
    width = radio["width"] if radio["band"] == "5g" else min(radio["width"], 40)
    htmode = (radio["htmode"] or "").upper()
    payload = dict(freq=frequency(row["channel"]), bcn_count=count, bandwidth=width,
                   ht=True, vht=radio["band"] == "5g" and htmode.startswith(("VHT", "HE", "EHT")),
                   he=htmode.startswith(("HE", "EHT")))
    if width >= 40:
        payload["center_freq1"] = frequency(row["center"]) if radio["band"] == "5g" else frequency(
            row["channel"] + (2 if row["channel"] <= 7 else -2))
        payload["sec_channel_offset"] = 1 if payload["center_freq1"] > payload["freq"] else -1
    if force:
        payload["force"] = True
    ubus("hostapd." + radio["ifname"], "switch_chan", payload)
    return payload
