import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "files"))
import cellular as c


class RadioTests(unittest.TestCase):
    def read(self, lte, nr):
        with patch.object(c, "query", side_effect=[lte,nr]):
            return c.read_cell_locks()

    def test_lock_transcripts(self):
        state = self.read(['"common/4g",2,1850,0,1800,503'], ['"common/5g",529,627264,30,78'])
        self.assertEqual(state["lte"], [dict(channel=1850,pci=0),dict(channel=1800,pci=503)])
        self.assertEqual(state["nr"], [dict(channel=627264,pci=529,band=78,scs=30)])
        state = self.read(['"common/4g",0'], ['"common/5g",0'])
        self.assertEqual(state, {"lte":[],"nr":[]})
        for lte, nr in (([], []), (['"common/4g",2,1850,0'], ['"common/5g",0,0,0,0']),
                        (['"common/4g",1,9999999,12'], ['"common/5g",15,12345,0,78'])):
            self.assertEqual(self.read(lte,nr), {})

    def test_lock_write_needs_matching_readback(self):
        request = dict(technology="nr",pci=529,channel=627264,scs=30,band=78)
        for band in (78,79):
            actual = {"nr":[dict(pci=529,channel=627264,scs=30,band=band)]}
            with patch.object(c, "require_quectel"), patch.object(c, "at") as at, patch.object(c, "read_cell_locks",return_value=actual):
                result = c.cell_lock(request)
                at.assert_called_once_with('AT+QNWLOCK="common/5g",529,627264,30,78')
                self.assertEqual(result["verified"], band == 78)

    def test_restore_preserves_unknown_defaults_and_reports_mismatch(self):
        actual = {"mode_pref":"AUTO","nr5g_disable_mode":"0","lte_band":"3:1","nr5g_band":"79",
                  "locks":{"lte":[], "nr":[]}}
        with patch.object(c, "require_quectel"), patch.object(c, "at") as at, patch.object(c,"radio_readback",return_value=actual), \
             patch.object(c, "query", return_value=['"lte_band",1:3','"nr5g_band",invalid']), \
             patch.object(c,"cfg",side_effect=lambda key: "78" if key.endswith(".original_nr5g_band") else ""):
            result = c.reset_radio()
            self.assertEqual(result["skipped_bands"], ["nsa_nr5g_band"])
            self.assertEqual(result["unverified"], ["nr5g_band"])
            self.assertIn(('AT+QNWPREFCFG="nr5g_band",78',), [item.args for item in at.call_args_list])
            self.assertFalse(any("nsa_nr5g_band" in item.args[0] for item in at.call_args_list))

    def test_persistence_checks_both_radios(self):
        with patch.object(c, "require_quectel"), patch.object(c, "at") as at, patch.object(c, "lock_fields",return_value=["1","0"]):
            self.assertFalse(c.set_cell_persistence(True)["verified"])
            at.assert_called_once_with('AT+QNWLOCK="save_ctrl",1,1')
