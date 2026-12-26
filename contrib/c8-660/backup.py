"""Stream the stock router's MTD devices to a new private directory on the PC."""
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def partitions_from(raw):
    partitions = []
    for line in raw.splitlines():
        if not line.startswith("mtd"):
            continue
        match = re.fullmatch(r'mtd(\d+):\s+([0-9a-fA-F]+)\s+[0-9a-fA-F]+\s+"([^"]+)"', line)
        if not match:
            raise ValueError("分区表格式不完整")
        partitions.append(match.groups())
    if len({idx for idx, _, _ in partitions}) != len(partitions):
        raise ValueError("分区表含重复编号")
    if not {"factory", "bdinfo", "ubi"} <= {name.lower() for _, _, name in partitions}:
        raise ValueError("分区表缺少 C8-660 的关键分区")
    return partitions


def verify(folder):
    manifest = json.loads((folder / "manifest.json").read_text())
    partitions = partitions_from((folder / "proc-mtd.txt").read_text())
    expected = [(f"mtd{i}.bin", name, int(size, 16)) for i, size, name in partitions]
    entries = manifest["partitions"]
    if [(e["file"], e["name"], e["size"]) for e in entries] != expected:
        raise ValueError("备份清单与原始分区表不一致")
    for entry in entries:
        path = folder / entry["file"]
        if path.parent != folder or path.stat().st_size != entry["size"] or digest(path) != entry["sha256"]:
            raise ValueError(f"备份校验失败 {path.name}")
    return manifest


def capture(folder, host):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.:-]*", host):
        raise ValueError("主机地址格式不正确")
    ssh = ["ssh", "-T", "-o", "ConnectTimeout=8", "root@" + host]
    raw = subprocess.check_output(ssh + ["cat /proc/mtd"], text=True)
    partitions = partitions_from(raw)
    folder.mkdir(mode=0o700, parents=True, exist_ok=False)
    (folder / "proc-mtd.txt").write_text(raw)
    entries = []
    for index, size, name in partitions:
        path = folder / f"mtd{index}.bin"
        print(f"读取 mtd{index} {name}", flush=True)
        with path.open("xb") as dest:
            subprocess.run(ssh + [f"cat /dev/mtd{index}"], stdout=dest, check=True)
        if path.stat().st_size != int(size, 16):
            raise ValueError(f"mtd{index} 长度不符，备份不完整")
        entries.append(dict(file=path.name, name=name, size=path.stat().st_size, sha256=digest(path)))
    (folder / "manifest.json").write_text(json.dumps({"partitions": entries}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--host", help="从启用了 SSH 的原厂系统建立新备份")
    parser.add_argument("--compare-bdinfo", type=Path, help="比较已有的本机 bdinfo 备份")
    options = parser.parse_args()
    if options.host:
        capture(options.folder, options.host)
    result = verify(options.folder)
    if options.compare_bdinfo:
        saved = next(e for e in result["partitions"] if e["name"].lower() == "bdinfo")
        if digest(options.compare_bdinfo) != saved["sha256"]:
            raise SystemExit("历史 bdinfo 与本次读取的分区内容不同")
        print("历史 bdinfo 与本次备份完全相同")
    print("所有分区文件大小及 SHA-256 均已校验")
