"""Contract and native Git format parity for the public history backend."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import collaboration
import document
from document import History, revision
from local_runtime import git_executable


class IsolatedHistoryTests(unittest.TestCase):
    def test_history_contract(self):
        with tempfile.TemporaryDirectory(prefix="pe-isolated-history-") as tmp:
            path=Path(tmp)/"history.git"
            with patch.object(document,"ISOLATED_HISTORY",True):
                with patch.object(document,"ensure_git",side_effect=AssertionError("Native Git invoked")):
                    h=History(path)
                    self.assertEqual(h.head(),"")
                    self.assertEqual(h.list()["items"],[])
                    d1={"thesis":[],"blocks":[],"trash":[]}
                    d2={**d1,"title":"Test title"}
                    a=h.append(d1,"Initial","initial")
                    with collaboration.as_actor({"id":"collaborator","name":"Test editor"}):
                        b=h.append(d2,"Public edit","editor")
                        self.assertEqual(h.append(d2,"No change"),b)
                        self.assertEqual(h.find_revision(revision(d1)),d1)
                        self.assertEqual(h.find_revision("a"*64),None)
                        self.assertEqual(h.item(a),d1)
                        self.assertEqual(h.current(),d2)
                        self.assertEqual(list(h.versions([a,b])),[d1,d2])
                        tag=h.tag(b,"Reviewed")
                        self.assertEqual(h.tag(b),tag)
                        self.assertEqual(h.tag(b,"Revised")["id"],tag["id"])
                        h.export_tag(a,"2026-12-04 12:00:00")
                        rows=h.list()["items"]
                        self.assertEqual([r["id"] for r in rows],[b,a])
                        self.assertEqual(rows[0]["authorId"],"collaborator")
                        self.assertEqual(rows[0]["source"],"editor")
                        self.assertEqual(rows[0]["tag"]["name"],"Revised")
                        self.assertEqual(len(rows[1]["exportTags"]),1)
                        h.tag(b,clear=True)
                        self.assertNotIn(b,h.tags())
                        c=h.append(h.item(a),"Restore","restore")
                        self.assertEqual(h.current(c),d1)
                        self.assertNotEqual(c,a)
                        self.assertEqual(h.list()["total"],3)
                        with self.assertRaises(RuntimeError):
                            h.run("update-ref",h.ref,b,a)
                        self.assertEqual(h.head(),c)
                        with self.assertRaises(ValueError):
                            h.run("config","core.hooksPath","anything")
                    self.assertEqual(History(path,read_only=True).current(),d1)
            native=History(path,read_only=True)
            self.assertEqual(native.head(),c)
            self.assertEqual(native.item(a),d1)
            self.assertEqual(native.item(b),d2)
            self.assertEqual(native.list()["items"][0]["source"],"restore")
            subprocess.run([git_executable(),"--git-dir="+str(path),"fsck","--full"],check=True,capture_output=True)
if __name__=="__main__":unittest.main()
