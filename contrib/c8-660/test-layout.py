"""Exercise the shipped platform checker with a temporary sysfs/MTD fixture."""
import io
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path


class Layout(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.fs = Path(self.temp.name)
        source = Path("target/linux/mediatek/filogic/base-files/lib/upgrade/platform.sh").read_text()
        board = self.fs / "platform.sh"
        board.write_text(source.replace("/sys/class/", str(self.fs) + "/"))
        self.partition = self.fs / "mtd/mtd5"
        self.partition.mkdir(parents=True)
        self.ubi = self.fs / "ubi/ubi0"
        self.ubi.mkdir(parents=True)
        (self.partition / "offset").write_text(str(0x580000))
        (self.partition / "size").write_text(str(0x1da80000))
        (self.ubi / "mtd_num").write_text("5")
        self.model = "nradio,c8-660"
        self.archive("nradio_c8-660")

    def archive(self, model):
        with tarfile.open(self.fs / "image", "w") as tar:
            payload = ("BOARD=" + model).encode()
            info = tarfile.TarInfo("sysupgrade-" + model + "/CONTROL")
            info.size = len(payload)
            tar.addfile(info, io.BytesIO(payload))

    def check(self, expected, extra="", stage="platform_check_image", valid=True):
        shell = """
            . ./platform.sh
            board_name() { echo "$model"; }
            find_mtd_index() {
                [ "$1" = ubi ] && echo 5
                [ -n "$extra" ] && [ "$1" = "$extra" ] && echo 6
                return 0
            }
            nand_do_platform_check() { [ "$1" = "$model" ] && [ "$2" = image ] && [ "$valid" = yes ]; }
            nand_do_upgrade() { touch would_write; }
            "$stage" image
        """
        result = subprocess.run(["sh", "-c", shell], cwd=self.fs,
                                env={"PATH": "/usr/bin:/bin", "extra": extra, "stage": stage, "model": self.model,
                                     "valid": "yes" if valid else "no"}, capture_output=True)
        self.assertEqual(result.returncode == 0, expected, result.stdout + result.stderr)
        self.assertEqual((self.fs / "would_write").exists(), stage == "platform_do_upgrade" and expected)

    def test_matched(self):
        self.check(True)
        self.check(True, stage="platform_do_upgrade")

    def test_wrong_archive(self):
        self.archive("nradio_c8-668gl")
        self.check(False)
        self.check(False, stage="platform_do_upgrade")

    def test_64m(self):
        self.model = "nradio,c8-660-64m"
        (self.partition / "size").write_text(str(0x4000000))
        self.archive("nradio_c8-660-64m")
        self.check(True)
        self.check(True, stage="platform_do_upgrade")

    def test_cross_layout_refused_before_write(self):
        for self.model, size, wrong in [
            ("nradio,c8-660", 0x1da80000, "nradio_c8-660-64m"),
            ("nradio,c8-660-64m", 0x4000000, "nradio_c8-660"),
        ]:
            with self.subTest(board=self.model):
                (self.partition / "size").write_text(str(size))
                self.archive(wrong)
                self.check(False)
                self.check(False, stage="platform_do_upgrade")

    def test_64m_requires_stock_capacity(self):
        self.model = "nradio,c8-660-64m"
        self.archive("nradio_c8-660-64m")
        self.check(False)
        self.check(False, stage="platform_do_upgrade")

    def test_missing_or_changed_offsets(self):
        (self.partition / "offset").unlink()
        self.check(False)
        (self.partition / "offset").write_text("0")
        self.check(False)

    def test_other_layout(self):
        self.check(False, extra="ubi_oem")
        self.check(False, extra="app_data")
        (self.partition / "size").write_text("1024")
        self.check(False)

    def test_wrong_active_device_or_invalid_image(self):
        self.check(False, valid=False)
        (self.ubi / "mtd_num").write_text("6")
        self.check(False, stage="platform_do_upgrade")


if __name__ == "__main__":
    unittest.main()
