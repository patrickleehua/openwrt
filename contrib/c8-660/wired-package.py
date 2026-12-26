"""Package and verify the 64 MiB UBI build for C8660FlashTool, entirely offline."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import runpy
import tempfile
import zipfile


FIP_HASH = "e32bca5063150b37e04445e6eb7528e1befaabd1602da5aa9f218ea9d1e2a5ba"
UBI_NAME = "C8-660-64m-factory.ubi"
FIP_NAME = "General_Offical_C8_660_Uboot.bin"
META = "NRPackageInfo.json"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def descriptor(name, data):
    return {"filename": name, "size": len(data), "hash": digest(data).upper()}


def contents(args):
    check = runpy.run_path(str(Path(__file__).with_name("factory-ubi.py")))
    ubi = args.factory.read_bytes()
    check["verify"](ubi, check["load_source"](args.sysupgrade))
    with zipfile.ZipFile(args.stock_package) as archive:
        stock = json.loads(archive.read(META))
        fip = archive.read(FIP_NAME)
    if digest(fip) != FIP_HASH or stock["FIP"] != descriptor(FIP_NAME, fip):
        raise ValueError("Expected verified stock N4C8 FIP")
    backup = args.saved_fip.read_bytes()
    if len(backup) != 0x200000 or backup != fip.ljust(len(backup), b"\xff"):
        raise ValueError("Current device FIP does not match stock N4C8")
    manifest = {"UBI": descriptor(UBI_NAME, ubi), "FIP": descriptor(FIP_NAME, fip),
                "nandsize": "512MB", "ubootenvclean": False, "isoffical": False}
    return {UBI_NAME: ubi, FIP_NAME: fip, META: json.dumps(manifest, indent=2).encode()}


def verify(path, expected):
    with zipfile.ZipFile(path) as archive:
        if sorted(archive.namelist()) != sorted(expected):
            raise ValueError("Unexpected NRPKG members")
        for name, data in expected.items():
            if archive.read(name) != data:
                raise ValueError("NRPKG mismatch: " + name)


def build(path, expected):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        name = Path(temp.name)
    try:
        with zipfile.ZipFile(name, "w") as archive:
            for key, data in expected.items():
                info = zipfile.ZipInfo(key, date_time=(2026, 11, 29, 0, 0, 0))
                info.create_system = 0
                archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
        verify(name, expected)
        os.replace(name, path)
    finally:
        name.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sysupgrade", "factory", "stock_package", "saved_fip", "package"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    data = contents(args)
    if not args.verify_only:
        build(args.package, data)
    verify(args.package, data)
    print("NRPKG SHA256", digest(args.package.read_bytes()))
