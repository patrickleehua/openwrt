"""Export the board port and its source-only overlay from this checkout."""
import argparse
import io
import subprocess
import tarfile
from pathlib import Path

OPENWRT_BASE = "9b2171e9c4934faed2e074f9075c26686b55b505"


def add(archive, name, content, mode):
    info = tarfile.TarInfo(name)
    info.size = len(content)
    info.mode = mode
    archive.addfile(info, io.BytesIO(content))


def export(output):
    root = Path(__file__).resolve().parents[2]
    patch = subprocess.check_output(["git", "diff", "--binary", OPENWRT_BASE, "--",
                                    "target/linux/mediatek"], cwd=root)
    if not patch:
        raise ValueError("板级差异为空，请从开发工作树导出")
    # git diff includes staged additions. Newly created DTS/DTSI files may still be untracked.
    paths = subprocess.check_output(["git", "ls-files", "-z", "--others", "--exclude-standard",
                                     "--", "target/linux/mediatek/dts/*nradio-c8-660*"], cwd=root)
    with tarfile.open(output, "w:gz") as archive:
        add(archive, "c8-board.patch", patch, 0o644)
        for item in paths.split(b"\0"):
            if item:
                name = item.decode("utf-8")
                add(archive, name, (root / name).read_bytes().replace(b"\r\n", b"\n"), 0o644)
        for folder in ["contrib/c8-660", "package/network/utils/c8-cellular", "package/luci-theme-aurora"]:
            for path in sorted((root / folder).rglob("*")):
                if path.is_file() and "__pycache__" not in path.parts and "node_modules" not in path.parts:
                    name = path.relative_to(root).as_posix()
                    data = path.read_bytes().replace(b"\r\n", b"\n")
                    add(archive, name, data, 0o755 if data.startswith(b"#!") else 0o644)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    export(parser.parse_args().output)
