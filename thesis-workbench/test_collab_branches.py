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
        self.assertEqual(self.write(ALICE,base,"Alice.\n\nSecond.\n")[0],200)
        code,r=self.write(BOB,base,"Bob.\n\nSecond.\n")
        self.assertEqual(code,200,r);self.assertTrue(r["collaborationBranch"])
        self.assertEqual(self.read(ALICE)["thesis"][0]["body"],"Alice.\n\nSecond.\n")
        bob=self.read(BOB)
        self.assertTrue(bob["collaborationBranch"])
        self.assertEqual(bob["thesis"][0]["body"],"Bob.\n\nSecond.\n")
        self.assertEqual(self.write(BOB,bob,"Bob.\n\nMore.\n")[0],200)
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"Bob.\n\nMore.\n")
        reopened=type(self.doc)(self.doc.filename,server.validate_document_state)
        with collaboration.as_actor(BOB):
            self.assertEqual(reopened.state()["thesis"][0]["body"],"Bob.\n\nMore.\n")
            self.assertGreaterEqual(reopened.history_list()["total"],3)
        key=collab_branches.account_key(BOB)
        self.assertEqual(len(self.doc.branches.listing()),1)
        case=self.doc.branches.cases(key)[0]
        self.assertEqual(self.doc.branches.case(key,case["id"])["snapshots"]["local"]["state"]["thesis"][0]["body"],"Bob.\n\nSecond.\n")
        preview=self.doc.review_branch(key)
        self.assertTrue(preview["conflicts"])
        choices={x["key"]:"remote" for x in preview["conflicts"]}
        result=self.doc.review_branch(key,choices,preview["versions"])
        self.assertEqual(result["status"],"merged",result)
        self.assertFalse(self.doc.branches.active(key))
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"Alice.\n\nMore.\n")
        self.assertEqual(self.read(ALICE)["thesis"][0]["body"],"Alice.\n\nMore.\n")
        self.assertGreaterEqual(len(self.doc.branches.cases(key)),2)

    def test_same_user_conflict_archived_no_branch(self):
        base=self.doc.state()
        self.assertEqual(self.write(ALICE,base,"Alice one.\n\nSecond.\n")[0],200)
        code,r=self.write(ALICE,base,"Alice two.\n\nSecond.\n")
        self.assertEqual(code,409);self.assertIn("recoveryCase",r)
        self.assertFalse(self.doc.branches.listing())
        key=collab_branches.account_key(ALICE)
        c=self.doc.branches.case(key,r["recoveryCase"])
        self.assertEqual(c["outcome"]["status"],"self-conflict")
        self.assertEqual(c["snapshots"]["local"]["state"]["thesis"][0]["body"],"Alice two.\n\nSecond.\n")

    def test_merge_exception_does_not_block_cross_user(self):
        base=self.doc.state()
        self.assertEqual(self.write(ALICE,base,"Alice.\n\nSecond.\n")[0],200)
        with patch("document.merge_content",side_effect=RuntimeError("forced merge failure")):
            code,r=self.write(BOB,base,"Bob.\n\nSecond.\n")
        self.assertEqual(code,200,r)
        self.assertTrue(r["collaborationBranch"])
        bob=self.read(BOB)
        self.assertEqual(self.write(BOB,bob,"Bob.\n\nAgain.\n")[0],200)
        self.assertEqual(self.read(BOB)["thesis"][0]["body"],"Bob.\n\nAgain.\n")
        key=collab_branches.account_key(BOB)
        c=self.doc.branches.cases(key)[0]
        self.assertIn("forced merge failure",self.doc.branches.case(key,c["id"])["outcome"]["error"])

    def test_concurrent_auto_merge_archives_original(self):
        base=self.doc.state()
        self.assertEqual(self.write(ALICE,base,"Alice.\n\nSecond.\n")[0],200)
        code,r=self.write(BOB,base,"First.\n\nBob.\n")
        self.assertEqual(code,200,r);self.assertFalse(r["collaborationBranch"])
        self.assertEqual(self.doc.state()["thesis"][0]["body"],"Alice.\n\nBob.\n")
        key=collab_branches.account_key(BOB)
        c=self.doc.branches.cases(key)[0]
        self.assertEqual(self.doc.branches.case(key,c["id"])["snapshots"]["local"]["state"]["thesis"][0]["body"],"First.\n\nBob.\n")

    def test_branch_stale_second_tab_and_review_cas(self):
        base=self.doc.state()
        self.write(ALICE,base,"Alice.\n\nSecond.\n")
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
        self.write(ALICE,base,"Alice.\n\nSecond.\n")
        with collaboration.as_actor(BOB):
            code,r=self.doc.edit([{"op":"update","id":"sec","body":"Bob.\n\nSecond.\n"}],base["revision"])
            self.assertEqual(code,200,r);self.assertTrue(r["collaborationBranch"])
            self.assertEqual(self.doc.edit([{"op":"update","id":"sec","body":"Bob next.\n"}],r["revision"])[0],200)
            self.assertEqual(self.doc.state()["thesis"][0]["body"],"Bob next.\n")
        self.assertEqual(self.doc.state()["thesis"][0]["body"],"Alice.\n\nSecond.\n")

if __name__=="__main__":unittest.main()
