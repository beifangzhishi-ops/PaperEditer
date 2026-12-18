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
    def setUp(self):
        from test_replica_sync import MemoryEndpoint
        tmp=tempfile.TemporaryDirectory(prefix="pe-star-git-test-")
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        env=patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(self.root/"profile"),
                                   "PAPEREDITER_HISTORY_DIR":str(self.root/"history")})
        env.start();self.addCleanup(env.stop)
        self.doc=document.create_document(self.root/"master"/"main.tex",
                                          server.validate_document_state,server.example_content())
        self.master=CanonicalEndpoint(self.doc.id,self.doc.filename,self.root/"resources",server.validate_document_state)
        self.ident=self.doc.id
        self.key="1"*64
        self.remote=MemoryEndpoint()
        self.events=[]
        self.coord=StarCoordinator(self.root/"journal",server.validate_document_state,
                                   changed=lambda ident,key:self.events.append((ident,key)))
        self.repo=self.master.document.repo
        self.base=self.master.read()
        self.initial=self.repo.version().commit

    def sync(self, **kwargs):
        return self.coord.sync(self.ident,self.key,self.master,self.remote,include_history=False,**kwargs)

    def edit(self, snapshot, section, suffix):
        value=copy.deepcopy(snapshot)
        value["state"]["thesis"][section]["body"]+="\n\n"+suffix+"\n"
        value["paragraphs"]=rebuild(snapshot["state"]|{"paragraphs":snapshot["paragraphs"]},value["state"])
        return value

    def agent_edit(self, section, suffix):
        value=self.master.read()
        self.master.compare_and_swap(token(value),self.edit(value,section,suffix),self.master.image)
        return self.repo.version().commit

    def test_two_accounts_merge_directly_into_one_canonical(self):
        from test_replica_sync import MemoryEndpoint
        bob=MemoryEndpoint()
        bkey="2"*64
        def sync_b():return self.coord.sync(self.ident,bkey,self.master,bob,include_history=False)
        # No semantic fallback is allowed, even for initial synchronization.
        with patch("replica_sync.reconcile",side_effect=AssertionError("semantic merge")):
            self.assertEqual(self.sync()["status"],"synced")
            self.assertEqual(sync_b()["status"],"synced")
            self.remote.value=self.edit(self.remote.read(),0,"Alice direct change.")
            bob.value=self.edit(bob.read(),1,"Bob direct change.")
            self.assertEqual(self.sync()["status"],"synced")
            first=self.repo.version().commit
            self.assertEqual(sync_b()["status"],"synced")
            parents=self.repo.output("show","-s","--format=%P","HEAD").split()
            self.assertEqual(len(parents),2)
            self.assertEqual(parents[0],first)
            self.assertEqual(self.repo.output("merge-base",*parents),self.initial)
            self.assertEqual(self.sync()["status"],"synced")
        value=self.master.read()
        self.assertIn("Alice direct change.",value["state"]["thesis"][0]["body"])
        self.assertIn("Bob direct change.",value["state"]["thesis"][1]["body"])
        self.assertEqual(self.remote.value,value)
        self.assertEqual(bob.value,value)
        self.assertEqual(self.events,[(self.ident,self.key),(self.ident,bkey)])

    def test_unknown_baseline_is_not_guessed(self):
        self.remote.value=self.edit(self.base,0,"Unknown edit.")
        with self.assertRaises(StaleReplica):self.sync()
        self.assertEqual(self.repo.version().commit,self.initial)
        self.assertEqual(self.remote.writes,0)

    def test_git_conflict_preview_and_stale_choice(self):
        self.assertEqual(self.sync()["status"],"synced")
        original=self.remote.read()
        left=self.agent_edit(0,"Local conflicting paragraph.")
        self.remote.value=self.edit(original,0,"Public conflicting paragraph.")
        before=token(self.remote.read())
        result=self.sync()
        self.assertEqual(result["status"],"conflict")
        self.assertTrue(result["conflicts"])
        view=self.sync(preview=True)
        self.assertTrue(any("Public conflicting paragraph." in str(c["rendered"]["remote"]) for c in view["conflicts"]))
        from replica_manager import editor_sync_reply
        from replica_transport import validate_sync_operation
        public=editor_sync_reply(view,True)
        self.assertTrue(all("local" not in c and "remote" not in c and c["portable"] for c in public["conflicts"]))
        with self.assertRaises(ValueError):validate_sync_operation({"action":"sync","key":"another account"})
        with self.assertRaises(ValueError):validate_sync_operation({"action":"review","versions":view["versions"],"choices":{"x":{"text":"secret"}}})
        choices={c["key"]:"remote" for c in view["conflicts"]}
        custom={c["key"]:{"text":c["remote"].replace("Public conflicting paragraph.","Combined text.")} for c in view["conflicts"]}
        combined=self.sync(choices=custom,expected=view["versions"],preview=True)
        self.assertEqual(combined["status"],"ready",combined.get("detail"))
        self.assertIn("Combined text.",str(combined["resolved"]))
        checked=self.sync(choices=choices,expected=view["versions"],preview=True)
        self.assertEqual(checked["status"],"ready",checked.get("detail"))
        self.assertEqual(self.repo.version().commit,left)
        self.assertEqual(token(self.remote.read()),before)
        self.remote.value=self.edit(original,0,"Revised public paragraph.")
        self.assertEqual(self.sync(choices=choices,expected=view["versions"])["status"],"waiting")
        latest=self.sync(preview=True)
        resolved=self.sync(choices={c["key"]:"remote" for c in latest["conflicts"]},expected=latest["versions"])
        self.assertEqual(resolved["status"],"synced",resolved.get("detail"))
        self.assertIn("Revised public paragraph.",self.master.read()["state"]["thesis"][0]["body"])
        self.assertEqual(self.master.read(),self.remote.read())
        self.assertEqual(self.repo.output("show","-s","--format=%P","HEAD").split()[0],left)

    def test_legacy_baseline_migration_uses_actual_ancestor(self):
        self.assertEqual(self.sync()["status"],"synced")
        journal,peer=self.coord._peer(self.ident,self.key)
        journal.save(peer,{"status":"synced","base":self.base})
        local=self.agent_edit(0,"Agent after legacy baseline.")
        self.remote.value=self.edit(self.base,1,"Public after legacy baseline.")
        result=self.sync()
        self.assertEqual(result["status"],"synced",result.get("detail"))
        parents=self.repo.output("show","-s","--format=%P","HEAD").split()
        self.assertEqual(parents[0],local)
        self.assertEqual(self.repo.output("merge-base",*parents),self.initial)
        self.assertEqual(result["baseCommit"],self.repo.version().commit)

    def test_remote_edit_during_cas_reuses_imported_parent(self):
        self.assertEqual(self.sync()["status"],"synced")
        self.agent_edit(0,"Agent change.")
        self.remote.value=self.edit(self.base,1,"Public first change.")
        def race():
            self.remote.value=self.edit(self.remote.read(),1,"Public racing change.")
        self.remote.fail=race
        result=self.sync()
        self.assertEqual(result["status"],"retrying")
        self.assertTrue(self.repo.ancestor(result["baseCommit"],self.repo.version().commit))
        self.assertEqual(self.sync()["status"],"synced")
        value=self.master.read()
        self.assertIn("Agent change.",value["state"]["thesis"][0]["body"])
        self.assertIn("Public first change.",value["state"]["thesis"][1]["body"])
        self.assertIn("Public racing change.",value["state"]["thesis"][1]["body"])
        self.assertEqual(self.remote.read(),value)

    def test_lost_response_preserves_pending_and_recovers(self):
        self.assertEqual(self.sync()["status"],"synced")
        self.agent_edit(0,"Agent update for lost response.")
        self.remote.value=self.edit(self.base,1,"Public update for lost response.")
        apply=self.remote.compare_and_swap
        def lost(*args):
            apply(*args)
            raise OSError("Lost acknowledgement")
        with patch.object(self.remote,"compare_and_swap",side_effect=lost):
            with self.assertRaises(OSError):self.sync()
        head=self.repo.version().commit
        self.assertTrue(self.coord.status(self.ident,self.key)["gitPending"]["inflight"])
        result=self.sync()
        self.assertEqual(result["status"],"synced")
        self.assertEqual(result["baseCommit"],head)
        self.assertEqual(self.remote.read(),self.master.read())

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


class StarWorkerTests(unittest.TestCase):
    def setUp(self):
        import replica_worker
        from test_replica_sync import snapshot
        self.tmp=tempfile.TemporaryDirectory(prefix="pe-star-worker-")
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        env=patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(self.root),
                                  "PAPEREDITER_HISTORY_DIR":str(self.root/"history")})
        env.start();self.addCleanup(env.stop)
        for obj,key,value in ((document,"ISOLATED_HISTORY",True),
                              (server,"CONFIG",self.root/"settings.json"),
                              (server,"PUBLIC_DOCS",{}),(server,"ACCOUNT_DOCS",{}),
                              (server,"PACKAGE",None),(server,"PUBLIC_ACCESS_IDS",None),
                              (server,"NATIVE_LOCAL_ONLY",False),(server,"STOPPING",False),
                              (server,"ACCOUNT_SYNC_PENDING",set()),
                              (server,"ACCOUNT_SYNC_EVENTS",{}),(server,"ACCOUNT_SYNC_GENERATION",0),
                              (replica_worker,"ROOT",self.root/"replicas")):
            ctx=patch.object(obj,key,value);ctx.start();self.addCleanup(ctx.stop)
        self.worker=replica_worker
        self.handler=object.__new__(replica_worker.ControlHandler)
        self.ident="a"*32
        self.actor={"id":"b"*32,"name":"Alice"}
        self.base=snapshot()

    def call(self,action,**kwargs):
        return self.handler.dispatch({"action":action,**kwargs})

    def test_metadata_only_registration_and_direct_account_creation(self):
        import collaboration
        from account_replicas import request_public_account, account_folder
        from account_identity import account_key
        key=account_key(self.actor)
        ident=self.ident
        self.assertEqual(self.call("star-register",id=ident,name="Paper",title="Example"),
                         {"state":"star","keys":[]})
        logical=Path(server.registered_documents()[ident])
        self.assertFalse(logical.exists())
        self.assertFalse(logical.parent.joinpath(".git").exists())
        request_public_account(ident,self.actor)
        self.assertEqual(self.call("star-info",id=ident)["keys"],[key])
        self.assertIsNone(self.call("read",id=ident,account=key))
        self.call("apply",id=ident,account=key,name="Paper",native=True,expected=None,snapshot=self.base)
        self.assertEqual(token(self.call("read",id=ident,account=key)),token(self.base))
        self.assertFalse(logical.exists())
        with self.assertRaises(ValueError):self.call("read",id=ident)
        self.assertTrue((account_folder(ident,self.actor)/"project"/".git").is_dir())
        with collaboration.as_actor(self.actor):
            account=server.public_document(ident)
            self.assertEqual(account.id,ident)
            self.assertEqual(server.workspace_info()["name"],"Paper") if server.current_package() else None
        self.assertEqual(account.history.log_rows(account.history.head())[0][-1],"initial")
        events=self.call("account-events",cursor=0)
        self.assertIn(ident,events["documents"])
        self.assertGreater(events["cursor"],0)

    def test_registration_does_not_overwrite_existing_replica(self):
        ident=self.ident
        endpoint=self.worker.create_replica(ident,"Paper",self.base,native=True)
        path=endpoint.document.filename
        before=path.read_bytes()
        with self.assertRaises(ValueError):
            self.call("star-register",id=ident,name="Paper",title="Example")
        self.assertEqual(path.read_bytes(),before)
        self.assertEqual(self.call("star-info",id=ident)["state"],"legacy")


if __name__ == "__main__":
    unittest.main()
