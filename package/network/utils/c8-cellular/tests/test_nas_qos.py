"""Default-flow selection, APN matching and cache invalidation on captured 5GSM messages."""
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import cellular
import nas_qos


# Actual IMS establishment accept through the DNN IE, with optional non-QoS IEs omitted.
IMS = bytes.fromhex("2e010ac212000901000631200101ff0106017530017530"
                    "790009012042070150010105250403494d53")
# Synthetic data accept with dedicated QFI 2 before default QFI 1.
DATA = bytes.fromhex("2e020ac213000901000631200101ff01060603e8060064"
                     "2905010a00000179000c02204101010301204101010925060533676e6574")


class NasQoSTest(unittest.TestCase):
    def test_default_data_flow_and_fresh_address(self):
        with TemporaryDirectory() as tmp, patch.object(cellular, "RUN", Path(tmp)), patch.object(nas_qos.time, "monotonic", return_value=100):
            nas_qos.record(DATA)
            nas_qos.record(IMS)
            info = {"uptime": 20, "ipv4-address": [{"address": "10.0.0.1"}]}
            ambr = {"dnn": "3gnet", "dl_ambr_kbps": 1000000}
            result = cellular.session_grade(info, ambr, 110)
            self.assertEqual((result["value"], result["qfi"], result["dnn"], result["dl_ambr_kbps"]), (9, 1, "3gnet", 1000000))
            self.assertIs(cellular.session_grade(info, ambr, 300), ambr)
            self.assertIs(cellular.session_grade(dict(info, **{"ipv4-address": []}), ambr, 110), ambr)
            self.assertIsNone(cellular.session_grade(info, None, 300))
            self.assertEqual(cellular.session_grade(info, {"dnn":"other"}, 110), {"dnn":"other"})
            nas_qos.record(bytes.fromhex("2e0200d3"))
            self.assertIs(cellular.session_grade(info, ambr, 110), ambr)

    def test_log_mask_wire_format_and_restore(self):
        import struct
        count = 0x9ff
        original = struct.pack("<II", 11, count) + bytes((count+7)//8)
        enabled = bytearray(original)
        enabled[8+0x800//8] |= 1
        enabled[8+0x80a//8] |= 4
        with patch.object(nas_qos, "DiagnosticPort") as cls:
            dm = cls.return_value
            dm.mask.side_effect = [original, None, bytes(enabled), None]
            dm.frames.side_effect = KeyboardInterrupt
            with self.assertRaises(KeyboardInterrupt):
                nas_qos.listen(object())
            self.assertEqual([c.args for c in dm.mask.call_args_list],
                             [(4,), (3, enabled[4:]), (4,), (3, original[4:])])

    def test_ims_only_and_malformed_frames(self):
        self.assertIsNone(nas_qos.decode_accept(IMS))
        with TemporaryDirectory() as tmp, patch.object(cellular, "RUN", Path(tmp)):
            for length in range(len(DATA)):
                nas_qos.record(DATA[:length])
            self.assertFalse((Path(tmp) / nas_qos.CACHE).exists())
        frame = bytearray(23)
        frame[0] = 16
        frame[6:8] = bytes.fromhex("0ab8")
        frame[16] = 1
        wrapped = bytes.fromhex("9801000001000000") + frame + bytes.fromhex("7e006801") + len(DATA).to_bytes(2, "big") + DATA
        self.assertEqual(nas_qos.nas_message(wrapped), DATA)
