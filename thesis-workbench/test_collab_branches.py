import contextlib
import copy
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import collaboration
import collab_branches
from document import create_document, apply_operations
from merge import merge_content
import server

ALICE={"id":"alice","name":"Alice"}
BOB={"id":"bob","name":"Bob"}

def node(i, body, space="thesis", order=0):
    n=dict(id=i, body=body, parent=None, level=1, order=order, file=space+"/"+i+".md", source="")
    if space=="thesis":n.update(title=i,number="")
    return n

class RecoveryTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory(prefix="recovery-test-",dir=Path(__file__).parent)
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        env=patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(root/"profile"),"PAPEREDITER_HISTORY_DIR":str(root/"history")})
        env.start();self.addCleanup(env.stop)
        self.doc=create_document(root/"test.json",server.validate_document_state,
            dict(thesis=[node("sec","First.\n\nSecond.\n")],blocks=[],trash=[]))

    def write(self, actor, base, body):
        data=copy.deepcopy(base)
        data["thesis"][0]["body"]=body
        with collaboration.as_actor(actor):
            return self.doc.save(data)

    def read(self, actor):
        with collaboration.as_actor(actor):return self.doc.state()

    def test_cross_user_branch_and_refresh(self):
        base=self.doc.state()
        self.assertFalse(self.doc.branches.listing())
        with patch("document.merge_content",side_effect=AssertionError("no cross-user merge")):
            self.assertTrue(self.write(ALICE,base,"Alice.\n\nSecond.\n")[1]["collaborationBranch"])
            code,r=self.write(BOB,base,"Bob.\n\nSecond.\n")
            self.assertEqual(code,200,r);self.assertTrue(r["collaborationBranch"])
        self.assertEqual(self.doc.state()["revision"],base["revision"])
        self.assertEqual(self.read(ALICE)["thesis"][0]["body"],"Alice.\n\nSecond.\n")
        bob=self.read(BOB)
        self.assertEqual(self.write(BOB,bob,"Bob.\n\nMore.\n")[0],200)
        reopened=type(self.doc)(self.doc.filename,server.validate_document_state)
        with collaboration.as_actor(BOB):
            self.assertEqual(reopened.state()["thesis"][0]["body"],"Bob.\n\nMore.\n")
            self.assertGreaterEqual(reopened.history_list()["total"],3)
        ka,kb=map(collab_branches.account_key,(ALICE,BOB))
        self.assertEqual(len(self.doc.branches.listing()),2)
        self.assertEqual(self.doc.retry_branches(),[])
        self.assertEqual(self.doc.review_branch(ka,automatic=True)["status"],"manual-required")
        self.assertEqual(self.doc.state()["revision"],base["revision"])
        preview=self.doc.review_branch(ka)
        self.assertFalse(preview["conflicts"])
        self.assertEqual(self.doc.state()["revision"],base["revision"])
        self.assertEqual(self.doc.review_branch(ka,{},preview["versions"])["status"],"merged")
        self.assertFalse(self.doc.branches.active(ka))
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"Bob.\n\nMore.\n")
        preview=self.doc.review_branch(kb)
        self.assertTrue(preview["conflicts"])
        choices={x["key"]:"remote" for x in preview["conflicts"]}
        self.assertEqual(self.doc.review_branch(kb,choices,preview["versions"])["status"],"merged")
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"Alice.\n\nMore.\n")
        self.assertEqual(self.read(ALICE)["thesis"][0]["body"],"Alice.\n\nMore.\n")
        self.assertGreaterEqual(len(self.doc.branches.cases(kb)),2)

    def test_same_user_conflict_archived(self):
        base=self.doc.state()
        self.assertEqual(self.write(ALICE,base,"Alice one.\n\nSecond.\n")[0],200)
        code,r=self.write(ALICE,base,"Alice two.\n\nSecond.\n")
        self.assertEqual(code,409);self.assertIn("recoveryCase",r)
        self.assertEqual(len(self.doc.branches.listing()),1)
        key=collab_branches.account_key(ALICE)
        c=self.doc.branches.case(key,r["recoveryCase"])
        self.assertEqual(c["outcome"]["status"],"self-conflict")
        self.assertEqual(c["snapshots"]["local"]["state"]["thesis"][0]["body"],"Alice two.\n\nSecond.\n")
        self.assertEqual(self.doc.state()["revision"],base["revision"])

    def test_merge_exception_does_not_block_different_accounts(self):
        base=self.doc.state()
        with patch("document.merge_content",side_effect=RuntimeError("forced merge failure")):
            self.assertEqual(self.write(ALICE,base,"Alice.\n\nSecond.\n")[0],200)
            code,r=self.write(BOB,base,"Bob.\n\nSecond.\n")
            self.assertEqual(code,200,r);self.assertTrue(r["collaborationBranch"])
            bob=self.read(BOB)
            self.assertEqual(self.write(BOB,bob,"Bob.\n\nAgain.\n")[0],200)
            self.assertEqual(self.doc.state()["revision"],base["revision"])
            key=collab_branches.account_key(BOB)
            preview=self.doc.review_branch(key)
            self.assertIn("forced merge failure",preview["error"])
            self.assertTrue(self.doc.branches.active(key))
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"Bob.\n\nAgain.\n")

    def test_only_same_account_auto_merges(self):
        base=self.doc.state()
        self.assertEqual(self.write(ALICE,base,"Alice.\n\nSecond.\n")[0],200)
        code,r=self.write(ALICE,base,"First.\n\nAlice other tab.\n")
        self.assertEqual(code,200,r);self.assertTrue(r["collaborationBranch"])
        self.assertEqual(self.read(ALICE)["thesis"][0]["body"],"Alice.\n\nAlice other tab.\n")
        with patch("document.merge_content",side_effect=AssertionError("must not auto merge")):
            code,r=self.write(BOB,base,"First.\n\nBob.\n")
            self.assertEqual(code,200,r);self.assertTrue(r["collaborationBranch"])
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"First.\n\nBob.\n")
        self.assertEqual(self.doc.state()["revision"],base["revision"])

    def test_stale_first_edit_keeps_exact_baseline_and_admin_direct(self):
        base=self.doc.state()
        with collab_branches.editor_scope(True):
            self.assertEqual(self.doc.edit([{"op":"update","id":"sec","body":"Admin.\n\nSecond.\n"}],base["revision"])[0],200)
        new=self.doc.state()
        self.assertFalse(self.doc.branches.listing())
        with patch("document.merge_content",side_effect=AssertionError("must not merge first save")):
            code,r=self.write(BOB,base,"First.\n\nBob.\n")
            self.assertEqual(code,200,r);self.assertTrue(r["collaborationBranch"])
        self.assertEqual(self.doc.state()["revision"],new["revision"])
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"First.\n\nBob.\n")
        key=collab_branches.account_key(BOB)
        self.assertEqual(self.doc.branches.active(key)["base"],base["revision"])
        preview=self.doc.review_branch(key)
        self.assertFalse(preview["conflicts"])
        self.assertEqual(self.doc.review_branch(key,{},preview["versions"])["status"],"merged")
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"Admin.\n\nBob.\n")
        # A new edit after publication creates a new head for the same user.
        self.assertEqual(self.write(BOB,self.read(BOB),"Admin.\n\nBob again.\n")[0],200)
        self.assertEqual(len(self.doc.branches.listing()),1)
        self.assertEqual(self.doc.state()["thesis"][0]["body"],"Admin.\n\nBob.\n")

    def test_branch_stale_second_tab_and_review_cas(self):
        base=self.doc.state()
        self.write(BOB,base,"Bob.\n\nSecond.\n")
        key=collab_branches.account_key(BOB)
        preview=self.doc.review_branch(key)
        b=self.read(BOB)
        self.assertEqual(self.write(BOB,b,"Bob new.\n\nSecond.\n")[0],200)
        code,r=self.write(BOB,b,"Bob stale.\n\nSecond.\n")
        self.assertEqual(code,409);self.assertIn("recoveryCase",r)
        self.assertEqual(self.doc.review_branch(key,{},preview["versions"])["status"],"changed")
        self.assertEqual(len(self.doc.branches.listing()),1)

    def test_mcp_edit_uses_same_branch(self):
        base=self.doc.state()
        with collaboration.as_actor(BOB):
            code,r=self.doc.edit([{"op":"update","id":"sec","body":"Bob.\n\nSecond.\n"}],base["revision"])
            self.assertEqual(code,200,r);self.assertTrue(r["collaborationBranch"])
            self.assertEqual(self.doc.edit([{"op":"update","id":"sec","body":"Bob next.\n"}],r["revision"])[0],200)
            self.assertEqual(self.doc.state()["thesis"][0]["body"],"Bob next.\n")
        self.assertEqual(self.doc.state()["revision"],base["revision"])

    def test_personal_version_tag_isolated_from_shared_history(self):
        base = self.doc.state()
        shared_id = self.doc.history.head()
        self.doc.tag(shared_id, "Shared milestone")
        with collaboration.as_actor(BOB):
            with self.assertRaisesRegex(ValueError, "administrator-managed"):
                self.doc.tag(shared_id, "Forbidden rename")
        self.assertEqual(self.write(BOB, base, "Bob draft.\n\nSecond.\n")[0], 200)
        with collaboration.as_actor(BOB):
            personal_id = self.doc.history_list()["items"][0]["id"]
            self.assertNotEqual(personal_id, shared_id)
            self.assertEqual(self.doc.tag(personal_id, "Bob milestone")["name"], "Bob milestone")
            self.assertEqual(self.doc.history_list()["items"][0]["tag"]["name"], "Bob milestone")
            with self.assertRaises(ValueError):
                self.doc.tag(shared_id, "Forbidden rename")
        self.assertEqual(self.doc.history.head(), shared_id)
        self.assertEqual(self.doc.history.tags()[shared_id]["name"], "Shared milestone")
        self.assertNotIn(personal_id, self.doc.history.tags())
        self.assertEqual(self.doc.state()["revision"], base["revision"])
        with collaboration.as_actor(ALICE):
            self.assertNotIn(personal_id, [r["id"] for r in self.doc.history_list()["items"]])
        key = collab_branches.account_key(BOB)
        preview = self.doc.review_branch(key)
        self.assertFalse(preview["conflicts"])
        self.assertEqual(self.doc.review_branch(key, {}, preview["versions"])["status"], "merged")
        self.assertEqual(self.doc.state()["thesis"][0]["body"], "Bob draft.\n\nSecond.\n")
        self.assertEqual(self.doc.branch_history(key).tags()[personal_id]["name"], "Bob milestone")

    def test_read_and_noop_do_not_create_branch(self):
        base=self.read(BOB)
        self.assertFalse(base.get("collaborationBranch"))
        self.assertEqual(self.write(BOB,base,base["thesis"][0]["body"])[0],200)
        self.assertFalse(self.doc.branches.listing())


class NativeRecoveryTests(RecoveryTests):
    def setUp(self):
        import document
        flag=patch.object(document,"ISOLATED_HISTORY",True)
        flag.start();self.addCleanup(flag.stop)
        tmp=tempfile.TemporaryDirectory(prefix="native-recovery-test-",dir=Path(__file__).parent)
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        env=patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(root/"profile"),"PAPEREDITER_HISTORY_DIR":str(root/"history")})
        env.start();self.addCleanup(env.stop)
        self.doc=create_document(root/"paper"/"main.tex",server.validate_document_state,
            dict(thesis=[node("sec","First.\n\nSecond.\n")],blocks=[],trash=[]))

    def test_native_personal_worktree_and_restart(self):
        from document import Document
        from native_collab import NativeStore
        self.assertIsInstance(self.doc.branches,NativeStore)
        base=self.doc.state()
        self.assertEqual(self.write(BOB,base,"Bob.\n\nSecond.\n")[0],200)
        key=collab_branches.account_key(BOB)
        path=self.doc.branches.document_path(key)
        self.assertEqual(path.name,"main.tex")
        self.assertTrue(path.is_file())
        self.assertTrue((path.parent/".git").is_dir())
        self.assertFalse((self.doc.branches.folder(key)/"current.json").exists())
        self.doc=Document(self.doc.filename,server.validate_document_state)
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"Bob.\n\nSecond.\n")
        self.assertEqual(self.doc.state()["revision"],base["revision"])
        preview=self.doc.review_branch(key)
        self.assertFalse(preview["conflicts"],preview)
        self.assertEqual(self.doc.review_branch(key,{},preview["versions"])["status"],"merged")
        self.assertEqual(self.doc.state()["thesis"][0]["body"],"Bob.\n\nSecond.\n")

if __name__=="__main__":unittest.main()
