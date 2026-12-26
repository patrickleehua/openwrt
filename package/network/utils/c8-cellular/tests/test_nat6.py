import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import nat6


class Nat6Tests(unittest.TestCase):
    def test_target_iproute2_empty_table(self):
        for out, err in (("[]\n", "Dump terminated\n"),
                         ("", "Error: ipv6: FIB table does not exist.\nDump terminated")):
            with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 2, out, err)):
                self.assertEqual(nat6.table_routes(nat6.TABLE), [])
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 2, "[]", "permission denied")):
            with self.assertRaises(ValueError):
                nat6.table_routes(nat6.TABLE)

    def test_rule_ownership_requires_exact_prefix_and_protocol(self):
        base = dict(priority=int(nat6.PREF), protocol=nat6.PROTO, table=nat6.TABLE, iif="br-lan")
        self.assertTrue(nat6.owned(dict(base, dst="2000::", dstlen=3)))
        self.assertTrue(nat6.owned(dict(base, dst="2000::/3")))
        self.assertFalse(nat6.owned(dict(base, dst="2000::", dstlen=4)))
        self.assertFalse(nat6.owned(dict(base, dst="2000::/3", protocol="99")))

    def test_exclude_only_current_cellular_delegation_to_lan(self):
        current = {"address":"2001:db8:10::","mask":56,"preferred":100,
                   "assigned":{"lan":{"address":"2001:db8:10:3::","mask":64}}}
        deprecated = dict(current, address="2001:db8:20::", preferred=0,
                          assigned={"lan":{"address":"2001:db8:20:3::","mask":64}})
        unrelated = dict(current, assigned={"lan":{"address":"2001:db8:21:3::","mask":64}})
        self.assertEqual(nat6.delegated({"cellular_6":{"ipv6-prefix":[current, deprecated, unrelated]}}),
                         {"2001:db8:10:3::/64"})


if __name__ == "__main__":
    unittest.main()
