"""Build or verify a raw C8-660 64 MiB UBI using a board-specific sysupgrade."""
import argparse
import hashlib
import os
from pathlib import Path
import struct
import subprocess
import tarfile
import tempfile
import zlib


BOARD = "nradio_c8-660-64m"
PEB = 131072
PAGE = 2048
LEB = PEB - 2 * PAGE
PARTITION_PEBS = 512
LAYOUT = 0x7fffefff
NAMES = ("kernel", "rootfs", "rootfs_data")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def load_source(path):
    with tarfile.open(path) as archive:
        def member(name):
            item = archive.getmember(f"sysupgrade-{BOARD}/{name}")
            require(item.isfile() and 0 < item.size <= PARTITION_PEBS * LEB,
                    f"invalid source member {name}")
            return archive.extractfile(item).read()

        require(member("CONTROL") == f"BOARD={BOARD}\n".encode(), "wrong board")
        images = [member("kernel"), member("root")]
    require(images[0].startswith(bytes.fromhex("d00dfeed")), "expected FIT kernel")
    require(images[1].startswith(b"hsqs"), "expected squashfs")
    return images


def check_crc(data):
    expected, = struct.unpack_from(">I", data, len(data) - 4)
    require(expected == (zlib.crc32(data[:-4]) ^ 0xffffffff), "invalid UBI CRC")


def verify(image, images):
    blocks, leftover = divmod(len(image), PEB)
    require(not leftover and 2 < blocks <= PARTITION_PEBS, "invalid PEB count")
    volumes = {key: {} for key in (0, 1, LAYOUT)}
    for offset in range(0, len(image), PEB):
        block = image[offset:offset + PEB]
        ec, vid = block[:64], block[PAGE:PAGE+64]
        check_crc(ec)
        check_crc(vid)
        require(ec[:5] == b"UBI#\x01" and vid[:6] == b"UBI!\x01\x01",
                "invalid header or non-dynamic volume")
        require(ec[16:28] == struct.pack(">III", PAGE, PAGE * 2, 1),
                "invalid geometry or sequence")
        vol, index = struct.unpack_from(">II", vid, 8)
        require(vol in volumes and index not in volumes[vol], "unexpected VID")
        volumes[vol][index] = block[PAGE * 2:]

    tables = volumes[LAYOUT]
    require(set(tables) == {0, 1} and tables[0] == tables[1], "bad table copies")
    reserved = 0
    for index in range(128):
        record = tables[0][index * 172:(index+1) * 172]
        check_crc(record)
        if index >= len(NAMES):
            require(record[:-4] == bytes(168), "unexpected volume table entry")
            continue
        name = NAMES[index]
        count, align, pad, kind, marker, length = struct.unpack_from(">IIIBBH", record)
        require(record[16:16+length] == name.encode(), f"wrong volume {index}")
        require((align, pad, kind, marker, record[144]) ==
                (1, 0, 1, 0, int(index == 2)), f"invalid {name} settings")
        size = len(images[index]) if index < 2 else 1024 * 1024
        require(count == (size + LEB - 1) // LEB, f"wrong {name} reservation")
        reserved += count
        if index < 2:
            pages = volumes[index]
            require(set(pages) == set(range(count)), f"missing {name} data")
            payload = b"".join(pages[i] for i in range(count))
            require(payload[:size] == images[index] and
                    payload[size:] == b"\xff" * (len(payload) - size),
                    f"incorrect {name} content")
            print(f"{name}: {size} bytes, {count} LEB, SHA256 {sha(payload[:size])}")
        else:
            print(f"{name}: {count} LEB reserved, empty, autoresize")
    require(reserved + 2 < PARTITION_PEBS, "no space for UBI overhead")
    print(f"factory: {len(image)} bytes, {blocks}/{PARTITION_PEBS} PEB, SHA256 {sha(image)}")
    print(f"{PARTITION_PEBS - reserved - 2} PEB beyond initial volumes and layout copies,"
          " before bad blocks and UBI reserves")


def build(output, images, ubinize):
    with tempfile.TemporaryDirectory(dir=output.parent) as directory:
        work = Path(directory)
        config = []
        for i, name in enumerate(NAMES):
            config.extend([f"[{name}]", "mode=ubi", f"vol_id={i}",
                           "vol_type=dynamic", f"vol_name={name}"])
            if i < 2:
                (work / name).write_bytes(images[i])
                config.append(f"image={name}")
            else:
                config.extend(["vol_size=1MiB", "vol_flags=autoresize"])
        (work / "layout.ini").write_text("\n".join(config) + "\n")
        subprocess.run([ubinize, "-m", str(PAGE), "-p", str(PEB), "-s", str(PAGE),
                        "-O", str(PAGE), "-Q", "1", "-o", "factory.ubi", "layout.ini"],
                       cwd=work, check=True)
        generated = work / "factory.ubi"
        verify(generated.read_bytes(), images)
        os.replace(generated, output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sysupgrade", type=Path)
    parser.add_argument("factory", type=Path)
    parser.add_argument("--verify-only", action="store_true")
    parser.add_argument("--ubinize", default="ubinize")
    args = parser.parse_args()
    sources = load_source(args.sysupgrade)
    if args.verify_only:
        verify(args.factory.read_bytes(), sources)
    else:
        build(args.factory.resolve(), sources, args.ubinize)
