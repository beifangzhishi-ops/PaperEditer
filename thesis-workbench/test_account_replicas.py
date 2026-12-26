"""Account replica persistence and synchronization with actual PeTeX projects."""
import copy
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

import collaboration
import document
import server
from account_replicas import open_local,open_public,sync_local,sync_public


class AccountReplicaTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory(prefix=".test-accounts-")
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        env=patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(self.root/"profile"),
                                  "PAPEREDITER_HISTORY_DIR":str(self.root/"history")})
        env.start();self.addCleanup(env.stop)
        for key,value in (("CONFIG",self.root/"profile"/"settings.json"),
                          ("PACKAGE",None),("PUBLIC_DOCS",{}),("ACCOUNT_DOCS",{}),
                          ("WORKSPACE_ERROR",None)):
            ctx=patch.object(server,key,value);ctx.start();self.addCleanup(ctx.stop)
        self.validator=server.validate_document_state

    def create(self):
        return document.create_document(self.root/"master"/"main.tex",self.validator,server.example_content())

    def test_manual_review_reserves_background_document_slot(self):
        active={"document"};waiters={};condition=threading.Condition()
        entered=threading.Event();release=threading.Event()
        def review():
            with server.account_sync_review_slot("document"):
                entered.set()
                release.wait(5)
        with patch.multiple(server,ACCOUNT_SYNC_ACTIVE=active,ACCOUNT_SYNC_REVIEW_WAITERS=waiters,
                            ACCOUNT_SYNC_WAKE=condition,STOPPING=False,SERVICE_EXIT=threading.Event()):
            worker=threading.Thread(target=review)
            worker.start()
            try:
                with condition:
                    self.assertTrue(condition.wait_for(lambda:bool(waiters),timeout=5))
                    self.assertFalse(entered.is_set())
                    active.discard("document");condition.notify_all()
                self.assertTrue(entered.wait(5))
                with condition:
                    self.assertEqual(active,{"document"})
                    self.assertFalse(waiters)
            finally:
                release.set();worker.join(5)
            self.assertFalse(worker.is_alive())
            self.assertFalse(active)
            with self.assertRaisesRegex(ValueError,"review failure"):
                with server.account_sync_review_slot("document"):
                    raise ValueError("review failure")
            self.assertFalse(active)

    def edit(self,doc,section,paragraph,actor=None):
        with collaboration.as_actor(actor):
            state=doc.state()
            state["thesis"][section]["body"]+="\n\n"+paragraph+"\n"
            status,result=doc.save(state,defer_history=True)
            self.assertEqual(status,200,result)
        return result

    def finish(self,doc):
        doc.flush_native_source()
        with doc.transaction() as saved:
            self.assertTrue(doc.flush_native_history(saved,force=True))
        self.assertTrue(doc.account_ready())

    def test_direct_tex_edits_keep_identity_after_live_adoption(self):
        import petex, petex_live, paragraphs, tex_document
        from tex_storage import TexStorage
        master = self.create()
        account = open_local(master.filename, self.validator)
        self.finish(account)
        first = "demo-start"
        path = tex_document.section_path(first)
        original = master._tex.path(path).read_bytes()
        title, label, body = original.split(b"\n", 2)
        a, b, rest = body.split(b"\n\n", 2)
        self.assertTrue(a.startswith(b"% PE-paragraph: para-"))
        before = account.state()["paragraphs"][first]
        changed = b"\n".join([title,label]) + b"\n" + b"\n\n".join([b,b"Agent insertion.",a,rest])
        head = self.commit_file(master,path,changed)
        self.assertEqual(petex.check(master.filename), [])
        self.assertEqual(sync_local(account)["status"], "synced")
        current = account.state()
        self.assertTrue(paragraphs.paragraph_index_valid(current))
        after = current["paragraphs"][first]
        self.assertEqual([after[i] for i in (2,0)], before[:2])
        self.assertEqual(after, TexStorage(master.filename).read()[0]["paragraphs"][first])
        self.assertEqual(account.history.item(head)["paragraphs"][first],after)
        for q in [dict(command="outline", target=first),dict(command="notes",section=first),
                  dict(command="read",ids=["demo-fig"]),dict(command="read",ids=[after[1]["id"]])]:
            status, reply=petex_live.execute(account,q)
            self.assertEqual(status,200)
            self.assertTrue(reply["items"])
        self.assertEqual(reply["items"][0]["body"],"Agent insertion.")
        self.assertEqual(account._tex.path(path).read_bytes(), changed)
        self.assertEqual(account.history.head(),head)
        self.assertEqual(master._tex.path(path).read_bytes(),changed)

    def test_project_sync_flushes_and_adopts_commits(self):
        master=self.create()
        request={"action":"project","entry":str(master.filename)}
        with patch.multiple(server,NATIVE_LOCAL_ONLY=True,ACCOUNT_SYNC_PENDING=set()):
            server.record_workspace(master.filename,activate=False,rid=master.id)
            account=server.registered_document(master.id,local=True)
            self.edit(account,0,"Before reading.")
            self.assertEqual(server.manage_account_sync(request)["status"],"synced")
            self.assertEqual(account.history.head(),master.history.head())
            state=master.state()
            self.assertIn("Before reading.",state["thesis"][0]["body"])
            state["thesis"][1]["body"]+="\n\nAfter commit.\n"
            self.assertEqual(master.save(state)[0],200)
            with patch.object(server,"notify_change") as signal:
                result=server.manage_account_sync(request)
                self.assertTrue(signal.called)
            self.assertEqual(result["head"],master.history.head())
            self.assertIn("After commit.",account.state()["thesis"][1]["body"])
            self.edit(account,0,"Pending.")
            with patch.object(account,"flush_native_history",return_value=False), \
                    self.assertRaisesRegex(ValueError,"副本提交未完成"):
                server.manage_account_sync(request)

    def test_local_save_and_sync_keep_original_history(self):
        master=self.create()
        with patch.object(server,"NATIVE_LOCAL_ONLY",True):
            server.record_workspace(master.filename,activate=False,rid=master.id)
            account=server.registered_document(master.id,local=True)
            self.assertTrue(account._account_replica)
            self.assertEqual(account.filename,master.filename)
            self.assertNotEqual(account._tex.root,master._tex.root)
            base=master.history.head()
            self.finish(account)
            result=self.edit(account,0,"Human edit.")
            self.assertTrue(result["sourcePending"])
            self.assertEqual(sync_local(account)["status"],"waiting")
            with patch.object(server,"ACCOUNT_SYNC_PENDING",set()):
                self.finish(account)
                self.assertEqual(server.ACCOUNT_SYNC_PENDING,{master.id})
            personal=account.history.head()
            self.assertNotEqual(personal,base)
            self.assertEqual(master.history.head(),base)
            self.assertNotIn("Human edit.",master.state()["thesis"][0]["body"])
            state=master.state()
            state["thesis"][1]["body"]+="\n\nAgent edit.\n"
            self.assertEqual(master.save(state)[0],200)
            agent=master.history.head()
            output=io.StringIO()
            with redirect_stdout(output):
                result=sync_local(account)
            self.assertEqual(result["status"],"synced",result)
            breakdown=json.loads(next(line.split(f"Account sync breakdown: {master.id} ",1)[1]
                                      for line in output.getvalue().splitlines()
                                      if line.startswith(f"Account sync breakdown: {master.id} ")))
            self.assertAlmostEqual(breakdown["total_ms"], breakdown["merge_lock_ms"]+
                                   breakdown["source_sync_ms"]+breakdown["history_sync_ms"],delta=1)
            self.assertIn("Agent edit.",account.state()["thesis"][1]["body"])
            self.assertIn("Human edit.",master.state()["thesis"][0]["body"])
            self.assertEqual(account.history.head(),master.history.head())
            self.assertEqual(account._known_head,account.history.head())
            self.assertIsNone(account.native_job_deadline())
            with patch.object(account._tex,"text_map",side_effect=AssertionError("Idle account source scan")):
                self.assertEqual(sync_local(account)["status"],"synced")
            # If an adoption was interrupted after the fast-forward,
            # matching heads must not prevent recovery of the projection.
            account._known_head=personal
            self.assertEqual(sync_local(account)["status"],"synced")
            self.assertEqual(account._known_head,account.history.head())
            ids={row[0] for row in account.history.log_rows(account.history.head())}
            self.assertTrue({base,personal,agent}<=ids)
            reopened=open_local(master.filename,self.validator)
            self.assertEqual(reopened.history.head(),account.history.head())
            self.assertEqual(reopened._tex.root,account._tex.root)

    def test_editor_commit_and_sync_without_candidate_checkout(self):
        from git_replica import Repository
        master=self.create()
        with patch.object(server,"NATIVE_LOCAL_ONLY",True):
            server.record_workspace(master.filename,activate=False,rid=master.id)
            account=server.registered_document(master.id,local=True)
            self.finish(account)
            self.edit(account,0,"Validated editor change.")
            account.flush_native_source()
            account.history.pending_retry_at=0
            # Git history must reuse the already checked source projection.
            with patch.object(account.history.storage,"project_doc",side_effect=AssertionError("Duplicate source decode")), \
                    patch.object(account.history.storage,"text_map",side_effect=AssertionError("Duplicate source scan")), \
                    patch.object(account._tex,"text_map",side_effect=AssertionError("Duplicate account disk scan")), \
                    patch.object(account.history,"run",wraps=account.history.run) as commands, \
                    patch.object(account.history,"_make_prepared_commit",wraps=account.history._make_prepared_commit) as prepared:
                account.scan()
                self.assertTrue(account.account_ready())
                prepared.assert_called_once()
                self.assertFalse(any(call.args[0] in ("write-tree","ls-tree","commit-tree") for call in commands.call_args_list))
                self.assertEqual(sum("status" in call.args for call in commands.call_args_list),1)
            # Check the new commit's full reachable object graph. Some
            # portable Git clones have an unrelated dangling origin/HEAD.
            repo=Repository(account._tex.root)
            self.assertFalse(any(line.startswith("?") for line in
                                 repo.output("rev-list","--objects","--missing=print","HEAD").splitlines()))
            self.assertTrue(repo.clean())
            output=io.StringIO()
            original=Repository.command
            def command(repo,*args,**kwargs):
                if args[0] in ("read-tree","checkout-index","merge-base"):
                    raise AssertionError("Verified content must not be materialized")
                return original(repo,*args,**kwargs)
            with patch("petex.check",side_effect=AssertionError("Duplicate source check")), \
                    patch.object(account._tex,"text_map",side_effect=AssertionError("Unchanged account reloaded")), \
                    patch.object(Repository,"command",command), redirect_stdout(output):
                self.assertEqual(sync_local(account)["status"],"synced")
            self.assertIn("Validated editor change.",master.state()["thesis"][0]["body"])

    def commit_file(self, doc, name, data):
        from git_replica import Repository
        repo=Repository(doc._tex.root)
        (repo.root/name).write_bytes(data)
        repo.command("add","--",name)
        repo.command("commit","-m","External source update")
        return repo.version().commit

    def test_git_exchanges_unreadable_source_and_repairs_without_opening(self):
        from tex_document import section_paths
        master=self.create()
        with patch.multiple(server,NATIVE_LOCAL_ONLY=True,STOPPING=False,PUBLIC_MANAGER=None,COLD_ACCOUNT_SYNC={}):
            server.record_workspace(master.filename,activate=False,rid=master.id)
            account=open_local(master.filename,self.validator)
            self.finish(account)
            name=next(iter(section_paths(master.state()["thesis"]).values()))
            good=master._tex.path(name).read_bytes()
            bad=self.commit_file(master,name,good+rb"\unsupportedCommand{}")
            with patch("server.open_registered_source",side_effect=AssertionError("Cold Git opened document")), \
                    patch("petex.check",side_effect=AssertionError("Local sync invoked CLI")):
                server.sync_account_document(master.id,periodic=True)
                self.assertEqual(account.history.head(),bad)
                fixed=self.commit_file(master,name,good+b"\nRepaired source.\n")
                server.sync_account_document(master.id,periodic=True)
                self.assertEqual(account.history.head(),fixed)
            self.assertIn("Repaired source.",open_local(master.filename,self.validator).state()["thesis"][0]["body"])

    def test_resident_error_preserves_other_edits_and_recovers_after_git_sync(self):
        from tex_document import section_paths
        from tex_storage import TexStorage
        master=self.create()
        account=open_local(master.filename,self.validator)
        self.finish(account)
        first,second=list(section_paths(master.state()["thesis"]).values())[:2]
        good=master._tex.path(second).read_bytes()
        broken=good+rb"\unsupportedCommand{}"
        bad=self.commit_file(master,second,broken)
        with patch("petex.check",side_effect=AssertionError("Git cannot require a projection")):
            self.assertEqual(sync_local(account)["status"],"synced")
        self.assertEqual(account.history.head(),bad)
        state=account.state()
        self.assertIn(second,state["projectionError"])
        self.assertIsNone(state["sourceError"])
        with self.assertRaises(ValueError):
            account.restore(bad,state["revision"])
        self.assertEqual(account.history.head(),bad)
        self.edit(account,0,"Unaffected section.")
        with patch.object(TexStorage,"project_doc",side_effect=AssertionError("Reverse projection")):
            self.finish(account)
        self.assertEqual(account._tex.path(second).read_bytes(),broken)
        self.assertIn(b"Unaffected section.",account._tex.path(first).read_bytes())
        self.assertEqual(sync_local(account)["status"],"synced")
        self.assertIn(b"Unaffected section.",master._tex.path(first).read_bytes())
        self.commit_file(master,second,good+b"\nNew readable content.\n")
        self.assertEqual(sync_local(account)["status"],"synced")
        state=account.state()
        self.assertIsNone(state["projectionError"])
        self.assertIn("New readable content.",state["thesis"][1]["body"])
        self.assertIn("Unaffected section.",state["thesis"][0]["body"])

    def test_idle_probe_skips_redundant_work_and_detects_agent_commit(self):
        from git_replica import Repository
        master=self.create()
        with patch.object(server,"NATIVE_LOCAL_ONLY",True):
            server.record_workspace(master.filename,activate=False,rid=master.id)
            account=server.registered_document(master.id,local=True)
            self.finish(account)
            server._account_status(account,sync_local(account))
            # A completed sync with unchanged immutable refs is not another
            # authorization to write; the periodic probe does not run status.
            with patch.object(Repository,"clean",side_effect=AssertionError("Repeated status")), \
                    patch("account_replicas._sync_trusted_history",side_effect=AssertionError("Repeated history sync")):
                self.assertEqual(sync_local(account,periodic=True)["status"],"synced")
            self.edit(master,0,"New committed Agent change.")
            self.finish(master)
            self.assertEqual(sync_local(account,periodic=True)["status"],"synced")
            self.assertIn("New committed Agent change.",account.state()["thesis"][0]["body"])
            # Explicit synchronization must check actual cleanliness even if
            # the previous observation is recent.
            (master.filename.parent/"uncommitted.txt").write_text("agent draft",encoding="utf-8")
            self.assertEqual(sync_local(account)["status"],"waiting")

    def test_account_commit_defers_for_external_staged_changes(self):
        from git_replica import Repository
        master=self.create()
        with patch.object(server,"NATIVE_LOCAL_ONLY",True):
            server.record_workspace(master.filename,activate=False,rid=master.id)
            account=server.registered_document(master.id,local=True)
            self.finish(account)
            repo=Repository(account._tex.root)
            head=account.history.head()
            self.edit(account,0,"Uncommitted editor change.")
            account.flush_native_source()
            (repo.root/"external.txt").write_bytes(b"External work")
            repo.command("add","external.txt")
            index=(repo.root/".git/index").read_bytes()
            with account.transaction() as saved:
                self.assertFalse(account.flush_native_history(saved,force=True))
            self.assertEqual(account.history.pending_reason,"staged-changes")
            self.assertEqual((repo.root/".git/index").read_bytes(),index)
            self.assertEqual(account.history.head(),head)
            repo.command("commit","-m","External change")
            self.finish(account)
            self.assertEqual(repo.output("show","HEAD:external.txt"),"External work")
            self.assertTrue(repo.clean())

    @unittest.skipUnless(os.environ.get("PE_NATIVE_BROWSER_MODULES"),"Optional browser test needs installed node modules")
    def test_rendered_git_conflict_browser_review(self):
        master=self.create()
        with patch.object(server,"NATIVE_LOCAL_ONLY",True),patch.object(server,"VENDOR_ROOT",Path(os.environ["PE_NATIVE_BROWSER_MODULES"]).resolve()):
            common="\n\n".join("Unchanged paragraph "+str(i)+"." for i in range(12))+"\n\n"
            state=master.state()
            state["thesis"][0]["body"]+=common+"Original text.\n"
            self.assertEqual(master.save(state)[0],200)
            server.record_workspace(master.filename,activate=False,rid=master.id)
            account=server.registered_document(master.id,local=True)
            self.finish(account)
            state=master.state()
            state["thesis"][0]["body"]=state["thesis"][0]["body"].replace("Original text.","Shared change with $x^2$.")
            self.assertEqual(master.save(state)[0],200)
            state=account.state()
            state["thesis"][0]["body"]=state["thesis"][0]["body"].replace("Original text.","Account change with $y^2$.")
            self.assertEqual(account.save(state,defer_history=True)[0],200)
            self.finish(account)
            result=sync_local(account)
            self.assertEqual(result["status"],"conflict")
            server._account_status(account,result)
            with server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
                thread=threading.Thread(target=http.serve_forever,daemon=True)
                thread.start()
                try:
                    subprocess.run(["node",str(Path(__file__).with_name("test_tex_browser.cjs")),f"http://127.0.0.1:{http.server_port}",master.id,"--account-conflict"],check=True,timeout=90)
                finally:
                    http.shutdown();thread.join(timeout=5)
            self.assertIn("Account change with $y^2$.",master.state()["thesis"][0]["body"])
            self.assertEqual(master.history.head(),account.history.head())

    def test_public_account_sync_and_attribution(self):
        with patch.object(document,"ISOLATED_HISTORY",True),patch.object(document,"ensure_git",side_effect=AssertionError("Native Git invoked")):
            master=self.create()
            alice={"id":"a"*32,"name":"Alice"}
            bob={"id":"b"*32,"name":"Bob"}
            a=open_public(master,alice);b=open_public(master,bob)
            self.assertNotEqual(a._tex.root,b._tex.root)
            self.finish(a);self.finish(b)
            self.edit(a,0,"Alice edit.",alice)
            self.edit(b,1,"Bob edit.",bob)
            self.finish(a);self.finish(b)
            personal=a.history.head()
            self.assertEqual(a.history.log_rows(personal)[0][3],"Alice")
            self.assertNotIn("Alice edit.",master.state()["thesis"][0]["body"])
            for _ in range(3):
                self.assertEqual(sync_public(master,a)["status"],"synced")
                self.assertEqual(sync_public(master,b)["status"],"synced")
            for doc in (master,a,b):
                self.assertIn("Alice edit.",doc.state()["thesis"][0]["body"])
                self.assertIn("Bob edit.",doc.state()["thesis"][1]["body"])
            self.assertEqual(master.history.item(personal)["thesis"][0]["body"],a.history.item(personal)["thesis"][0]["body"])
            self.assertEqual(open_public(master,alice)._tex.root,a._tex.root)

    def test_native_jobs_independent_deadlines_and_no_idle_scans(self):
        import time
        from contextlib import nullcontext
        from unittest.mock import Mock
        first=threading.Event()
        release=threading.Event()
        other=threading.Event()
        again=threading.Event()
        wake=threading.Event()
        stop=threading.Event()
        def fake(ident):
            doc=Mock(id=ident,_native_buffer=True,_account_replica=True,
                     _known_head=None,_native_asset_versions=None,_native_generation=0)
            doc.deadline=None
            doc.native_job_deadline.side_effect=lambda:doc.deadline
            return doc
        a,b,idle=(fake(name) for name in ("a","b","idle"))
        def save_a(**kwargs):
            if a.scan.call_count==1:
                first.set()
                release.wait(5)
            else:
                a.deadline=None
                again.set()
        def save_b(**kwargs):
            b.deadline=None
            other.set()
        a.scan.side_effect=save_a
        b.scan.side_effect=save_b
        with patch.object(server,"SERVICE_EXIT",stop),patch.object(server,"STOPPING",False), \
                patch.object(server,"NATIVE_JOBS_WAKE",wake),patch.object(server,"NATIVE_JOBS_ACTIVE",set()), \
                patch.object(server,"resident_documents",return_value=[a,b,idle]), \
                patch.object(server,"background_resident",side_effect=lambda doc:nullcontext(True)):
            worker=threading.Thread(target=server.run_native_jobs)
            worker.start()
            try:
                a.deadline=time.monotonic()+.25
                wake.set()
                self.assertFalse(first.wait(.1))
                self.assertTrue(first.wait(2))
                b.deadline=time.monotonic()
                wake.set()
                self.assertTrue(other.wait(2))
                self.assertEqual(a.scan.call_count,1)
                idle.scan.assert_not_called()
                release.set()
                self.assertTrue(again.wait(2))
                self.assertEqual(a.scan.call_count,2)
                idle.scan.assert_not_called()
            finally:
                release.set()
                stop.set()
                wake.set()
                worker.join(5)
            self.assertFalse(worker.is_alive())
            self.assertFalse(server.NATIVE_JOBS_ACTIVE)

    def test_native_account_save_jobs_persist_and_commit_without_idle_scan(self):
        import time
        master=self.create()
        with patch.object(server,"NATIVE_LOCAL_ONLY",True):
            server.record_workspace(master.filename,activate=False,rid=master.id)
            account=server.registered_document(master.id,local=True)
            self.finish(account)
            self.assertIsNone(account.native_job_deadline())
            stop=threading.Event()
            wake=threading.Event()
            committed=threading.Event()
            with patch.object(server,"SERVICE_EXIT",stop),patch.object(server,"STOPPING",False), \
                    patch.object(server,"NATIVE_JOBS_WAKE",wake),patch.object(server,"NATIVE_JOBS_ACTIVE",set()), \
                    patch.object(account,"_account_commit_callback",side_effect=lambda ident:committed.set()), \
                    patch.object(account,"scan",wraps=account.scan) as scans:
                worker=threading.Thread(target=server.run_native_jobs)
                worker.start()
                try:
                    time.sleep(.45)
                    scans.assert_not_called()
                    self.edit(account,0,"Deadline job edit.")
                    self.assertTrue(committed.wait(15))
                    self.assertTrue(account.account_ready())
                    self.assertIsNone(account.native_job_deadline())
                    time.sleep(.45)
                    count=scans.call_count
                    time.sleep(.45)
                    self.assertEqual(scans.call_count,count)
                    self.assertIn("Deadline job edit.",account.history.item(account.history.head())["thesis"][0]["body"])
                finally:
                    stop.set();wake.set();worker.join(5)
                self.assertFalse(worker.is_alive())

    def test_sync_scheduler_coalesces_same_document_and_runs_others(self):
        first=threading.Event()
        release=threading.Event()
        other=threading.Event()
        again=threading.Event()
        calls=[]
        def sync(ident):
            calls.append(ident)
            if ident=="a":
                if calls.count("a")==1:
                    first.set()
                    release.wait(5)
                else:again.set()
            elif ident=="b":other.set()
        stop=threading.Event()
        with patch.object(server,"SERVICE_EXIT",stop),patch.object(server,"STOPPING",False),patch.object(server,"ACCOUNT_SYNC_PENDING",set()),patch.object(server,"ACCOUNT_SYNC_ACTIVE",set()),patch.object(server,"registered_documents",return_value={}),patch.object(server,"sync_account_document",side_effect=sync):
            worker=threading.Thread(target=server.sync_account_workspaces)
            worker.start()
            try:
                server.request_account_sync("a")
                self.assertTrue(first.wait(2))
                server.request_account_sync("a")
                server.request_account_sync("a")
                server.request_account_sync("b")
                self.assertTrue(other.wait(2))
                self.assertEqual(calls.count("a"),1)
                release.set()
                self.assertTrue(again.wait(2))
                self.assertEqual(calls.count("a"),2)
            finally:
                release.set()
                stop.set()
                with server.ACCOUNT_SYNC_WAKE:server.ACCOUNT_SYNC_WAKE.notify()
                worker.join(5)
            self.assertFalse(worker.is_alive())


if __name__=="__main__":unittest.main()
