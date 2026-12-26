"""Validate the built C8-660 tar, FIT device tree, rootfs and OpenWrt metadata."""
import argparse
import hashlib
import json
import re
import subprocess
import tarfile
import tempfile
from pathlib import Path


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def require(ok, message):
    if not ok:
        raise ValueError(message)


UBI_SIZE = {"nradio_c8-660-64m": 0x4000000, "nradio_c8-660": 0x1da80000}


def inspect(image, work, profile):
    compatible = profile.replace("_", ",")
    prefix = f"sysupgrade-{profile}/"
    with tarfile.open(image) as archive:
        require(archive.extractfile(prefix + "CONTROL").read().strip() == f"BOARD={profile}".encode(), "wrong CONTROL")
        for name in ("kernel", "root"):
            (work / name).write_bytes(archive.extractfile(prefix + name).read())
    tool = Path("staging_dir/host/bin/fwtool").resolve()
    subprocess.run([tool, "-i", work / "meta", image], check=True)
    meta = json.loads((work / "meta").read_text())
    require(meta["supported_devices"] == [compatible], "wrong supported_devices")
    require(meta["version"]["board"] == profile, "wrong profile metadata")
    require(meta["version"]["version"] == "25.12.7", "wrong base release")
    require(meta["version"]["revision"] == "r33553-be3d18fc70", "wrong OpenWrt revision")
    kernel = work / "kernel"
    config = output("fdtget", kernel, "/configurations", "default")
    fdt = output("fdtget", kernel, "/configurations/" + config, "fdt")
    dtb = work / "board.dtb"
    dtb.write_bytes(bytes(int(x, 16) for x in output("fdtget", "-t", "bx", kernel, "/images/" + fdt, "data").split()))
    require(output("fdtget", dtb, "/", "compatible").split()[0] == compatible, "wrong FIT board")
    dts = output("dtc", "-q", "-I", "dtb", "-O", "dts", dtb)
    if profile == "nradio_c8-660-64m":
        require(image.stat().st_size <= 48 * 1024**2, "64 MiB stock layout image budget exceeded")
        reserve = re.search(r"mediatek,bmt-max-reserved-blocks = <([^>]+)>", dts)
        require(reserve and int(reserve[1], 0) == 256, "wrong stock NMBM reserved blocks")
    for label, address, size in [("factory", 0x180000, 0x180000), ("bdinfo", 0x300000, 0x80000),
                                 ("FIP", 0x380000, 0x200000), ("ubi", 0x580000, UBI_SIZE[profile])]:
        node = dts.split(f"partition@{address:x} {{", 1)[1].split("};", 1)[0]
        require(f'label = "{label}"' in node, f"partition {label}")
        reg = re.search(r"reg = <([^>]+)>", node)
        require([int(v, 0) for v in reg[1].split()] == [address, size], f"range {label}")
        if label != "ubi":
            require("read-only;" in node, f"writable {label}")
    fs = work / "root"
    subprocess.run(["unsquashfs", "-no-progress", "-d", work / "rootfs", fs,
                    "etc", "usr", "www"], check=True)
    root = work / "rootfs"
    require(not any(root.rglob("*netguard*")), "unexpected guard files")
    if profile == "nradio_c8-660":
        for name in ("etc/init.d/zram", "etc/uci-defaults/94-c8-memory", "usr/lib/c8/pressure.py"):
            require((root / name).is_file(), f"missing {name}")
    menu = json.loads((root / "usr/share/luci/menu.d/c8-cellular.json").read_text())
    require(menu["admin/home"]["action"]["path"] == "c8cell_home", "missing standalone dashboard")
    require(all(menu[alias]["action"] == {"type":"alias", "path":"admin/home"} for alias in
                ("admin/network/c8cell", "admin/cellular/overview")), "wrong legacy menu alias")
    require(not (root / "www/luci-static/resources/view/status/include/80_c8cell_dashboard.js").exists(),
            "unexpected native status include")
    titles = {"optimizer":"智能优化", "locks":"网络锁定", "placement":"摆放向导", "sim":"SIM 卡", "sms":"短信", "sms/inbox":"收件箱",
              "sms/forward":"转发", "traffic":"流量", "traffic/usage":"用量", "traffic/plan":"套餐与限额", "advanced":"高级设置",
              "advanced/modem":"模组", "advanced/exit":"出口与 TTL", "advanced/at":"AT 终端"}
    require({key.removeprefix("admin/cellular/"):item["title"] for key, item in menu.items()
             if key.startswith("admin/cellular/") and "title" in item} == titles, "wrong cellular menu")
    for key, item in menu.items():
        action = item["action"]
        if action["type"] == "view":
            require((root / "www/luci-static/resources/view" / (action["path"] + ".js")).is_file(), f"missing view of {key}")
        elif action["type"] == "alias":
            require("title" not in item and menu[action["path"]]["action"]["type"] == "view", f"wrong alias {key}")
    for name in ["usr/lib/c8/cellular.py", "usr/lib/c8/extras.py", "usr/libexec/rpcd/c8.cellular",
                 "etc/init.d/c8cell", "etc/uci-defaults/95-c8-cellular", "www/luci-static/resources/c8cell/dashboard.js",
                 "www/luci-static/resources/cellular/ui-kit.js", "www/luci-static/resources/cellular/ui-kit.css",
                 "usr/lib/c8/ttl.py", "usr/share/nftables.d/chain-pre/mangle_postrouting/85-c8-cellular-ttl.nft",
                 "www/luci-static/aurora/main.css", "usr/share/ucode/luci/template/themes/aurora/header.ut",
                 "usr/bin/sms_tool"]:
        require((root / name).is_file(), f"missing {name}")
    require(any((root / "etc/rc.d").glob("S*c8cell")), "service not enabled")
    require(any((root / "etc/rc.d").glob("S*c8ttl")), "TTL monitor not enabled")
    require(any((root / "usr/lib").glob("python*/site-packages/serial/__init__.*")), "missing pyserial")
    with image.open("rb") as source:
        checksum = hashlib.file_digest(source, "sha256").hexdigest()
    print(json.dumps(dict(file=image.name, bytes=image.stat().st_size, sha256=checksum, ubi_bytes=UBI_SIZE[profile],
                          supported_devices=meta["supported_devices"], version=meta["version"]), indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", type=Path)
    parser.add_argument("--profile", choices=UBI_SIZE, default="nradio_c8-660")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        inspect(args.image.resolve(), Path(directory), args.profile)
