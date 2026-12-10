"""Canonical star endpoint tests using independent disposable projects."""
from pathlib import Path
import copy
import os
import tempfile
import unittest
from unittest.mock import patch

import document
import server
from replica_sync import StaleReplica, token
from paragraphs import rebuild
from star_sync import CanonicalEndpoint, StarCoordinator, document_merge_lock


class CanonicalEndpointTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="pe-star-test-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(self.root/"profile"),
                                      "PAPEREDITER_HISTORY_DIR": str(self.root/"history")})
        env.start()
        self.addCleanup(env.stop)
        self.master = document.create_document(self.root/"master"/"main.tex",
                                               server.validate_document_state, server.example_content())
        self.endpoint = CanonicalEndpoint(self.master.id, self.master.filename,
                                          self.root/"resources", server.validate_document_state)

    def change(self, base, text):
        desired = copy.deepcopy(base)
        desired["state"]["thesis"][0]["body"] += "\n\n" + text + "\n"
        desired["paragraphs"] = rebuild(base["state"] | {"paragraphs": base["paragraphs"]},
                                        desired["state"])
        return desired

    def test_direct_candidate_updates_only_committed_master(self):
        base = self.endpoint.read()
        old = self.endpoint.document.repo.version()
        desired = self.change(base, "Public peer change.")
        self.endpoint.compare_and_swap(token(base), desired, lambda digest: None)
        new = self.endpoint.document.repo.version()
        self.assertNotEqual(old.commit, new.commit)
        self.assertTrue(self.endpoint.document.repo.ancestor(old.commit, new.commit))
        self.assertEqual(token(self.endpoint.read()), token(desired))
        self.assertTrue(self.endpoint.document.repo.clean())

    def test_dirty_master_never_committed(self):
        base = self.endpoint.read()
        old = self.endpoint.document.repo.version()
        pending = self.master.filename.parent/"agent-uncommitted.txt"
        pending.write_text("Agent draft", encoding="utf-8")
        desired = self.change(base, "Public peer change.")
        with self.assertRaises(StaleReplica):
            self.endpoint.compare_and_swap(token(base), desired, lambda digest: None)
        self.assertEqual(self.endpoint.document.repo.version(), old)
        self.assertEqual(pending.read_text(encoding="utf-8"), "Agent draft")
        self.assertEqual(self.endpoint.document.repo.output("diff","--cached","--name-only"), "")

    def test_document_lock_identity(self):
        self.assertIs(document_merge_lock(self.master.id), document_merge_lock(self.master.id))
        self.assertIsNot(document_merge_lock(self.master.id), document_merge_lock("different"))


class StarCoordinatorTests(unittest.TestCase):
    def test_two_accounts_merge_directly_into_one_canonical(self):
        from test_replica_sync import MemoryEndpoint, snapshot, change
        with tempfile.TemporaryDirectory(prefix="pe-star-coord-") as tmp:
            events=[]
            coord=StarCoordinator(Path(tmp),server.validate_document_state,
                                  changed=lambda ident,key:events.append((ident,key)))
            ident="a"*32
            a,b="1"*64,"2"*64
            base=snapshot()
            master,alice,bob=(MemoryEndpoint(base) for _ in range(3))
            coord.establish(ident,a,master,alice,base)
            coord.establish(ident,b,master,bob,base)
            change(alice,"Alice.\n\nSecond.\n")
            change(bob,"First.\n\nBob.\n")
            self.assertEqual(coord.sync(ident,a,master,alice)["status"],"synced")
            self.assertEqual(coord.sync(ident,b,master,bob)["status"],"synced")
            self.assertEqual(master.value["state"]["thesis"][0]["body"],"Alice.\n\nBob.\n")
            self.assertEqual(coord.sync(ident,a,master,alice)["status"],"synced")
            self.assertEqual(alice.value,master.value)
            self.assertEqual(bob.value,master.value)
            self.assertEqual(events,[(ident,a),(ident,b)])

    def test_unknown_baseline_is_not_guessed(self):
        from test_replica_sync import MemoryEndpoint, snapshot
        with tempfile.TemporaryDirectory(prefix="pe-star-coord-") as tmp:
            coord=StarCoordinator(Path(tmp),server.validate_document_state)
            master=MemoryEndpoint(snapshot())
            peer=MemoryEndpoint(snapshot("Edited."))
            with self.assertRaises(StaleReplica):
                coord.sync("a"*32,"1"*64,master,peer)
            self.assertEqual(master.writes,0)
            self.assertEqual(peer.writes,0)

    def test_rpc_is_bound_to_account(self):
        from replica_transport import RemoteEndpoint
        from unittest.mock import Mock
        from test_replica_sync import snapshot
        control=Mock()
        control.call.return_value=snapshot()
        remote=RemoteEndpoint(control,"a"*32,"test",server.validate_document_state,
                              native=True,account="1"*64)
        self.assertEqual(remote.read(),control.call.return_value)
        control.call.assert_called_once_with("read",id="a"*32,account="1"*64)
        with self.assertRaises(ValueError):
            RemoteEndpoint(control,"a"*32,"test",server.validate_document_state,account="../other")


if __name__ == "__main__":
    unittest.main()
