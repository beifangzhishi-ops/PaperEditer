"""Real Windows sandbox + independent Git profile integration, opt-in."""
import json
import contextlib
import os
from pathlib import Path
import socket
import tempfile
import threading
import time
import subprocess
import shutil
import unittest
from unittest.mock import patch
import urllib.request
import urllib.error

import collaboration
import replica_manager
import replica_sync
from replica_transport import RemoteEndpoint
from document import create_document
from local_runtime import prepare_profile
import server


@unittest.skipUnless(os.name == "nt" and os.environ.get("PAPEREDITER_SANDBOX_PROBE") == "1", "Opt-in Windows integration")
class IntegrationTests(unittest.TestCase):
    native = False
    def test_real_public_runtime(self):
        with tempfile.TemporaryDirectory(prefix="pe-replica-integration-") as tmp:
            root = Path(tmp)
            profile = root/"private-profile"
            prepare_profile(profile)
            with patch.dict(os.environ, {"PAPEREDITER_USER_DIR": str(profile), "PAPEREDITER_HISTORY_DIR": str(profile/"history")}):
                with socket.socket() as s:
                    s.bind(("127.0.0.1", 0))
                    port = s.getsockname()[1]
                cfg = {**collaboration.DEFAULTS, "enabled":True, "port":port, "anonymousEnabled":True}
                collaboration.save_config(cfg)
                account = collaboration.Accounts().create("Test user", "Example-password-123")
                master = create_document(root/"private-paper"/"main.tex" if self.native else root/"private-paper.json", server.validate_document_state)
                state = master.state()
                state["title"] = "Example"
                state["thesis"] = [dict(id="sec", title="Chapter", parent=None, level=1, order=0,
                                        number="", file="thesis/sec.md", source="", body="First.\n\nSecond.\n")]
                self.assertEqual(master.save(state)[0], 200)
                original=master.history.head()
                private_version=master.history.log_rows(original)[1][0]
                supervisor = replica_manager.Supervisor(profile/"runtime"/"public-isolation")
                try:
                    control = supervisor.start(cfg)
                    self.assertEqual(control.call("accounts")[0]["id"], account)
                    local = replica_sync.document_endpoint(master, profile/"incoming", incoming_public=True)
                    remote = RemoteEndpoint(control, master.id, master.filename.name, server.validate_document_state, native=self.native)
                    coordinator = replica_sync.Coordinator(profile/"journal", server.validate_document_state)
                    self.assertEqual(coordinator.sync(master.id, local, remote)["status"], "synced")
                    self.assertEqual(local.read(), remote.read())
                    control.call("visibility",ids=[master.id])
                    url = "http://127.0.0.1:"+str(port)
                    def req(path, body=None, cookie=None, extra=None):
                        headers = {"Content-Type":"application/json", **(extra or {})}
                        if cookie:
                            headers["Cookie"] = cookie
                        request = urllib.request.Request(url+path, data=json.dumps(body).encode() if body is not None else None, headers=headers)
                        with urllib.request.urlopen(request, timeout=15) as response:
                            return response.read(), response.headers
                    _, headers = req("/api/auth/login", {"name":"Test user","password":"Example-password-123"})
                    cookie = headers["Set-Cookie"].split(";")[0]
                    catalog, _ = req("/api/workspaces", cookie=cookie)
                    self.assertEqual(json.loads(catalog)["files"][0]["id"], master.id)
                    payload = json.loads(req("/api/state?doc="+master.id, cookie=cookie)[0])
                    payload["thesis"][0]["body"] = "First.\n\nPublic.\n"
                    headers = {"Content-Type":"application/json", "Cookie":cookie, "X-PaperEditer-Workspace":master.id}
                    request = urllib.request.Request(url+"/api/save", data=json.dumps(payload).encode(), headers=headers)
                    with urllib.request.urlopen(request, timeout=15) as response:
                        self.assertEqual(response.status, 200)
                    self.assertEqual(master.state()["thesis"][0]["body"], "First.\n\nSecond.\n")
                    self.assertEqual(coordinator.sync(master.id, local, remote)["status"], "synced")
                    self.assertEqual(master.state()["thesis"][0]["body"], "First.\n\nSecond.\n")
                    # Exercise history and browser saves inside AppContainer.
                    ident=master.id
                    hurl="/api/history?workspace="+ident+"&doc="+ident
                    scope={"X-PaperEditer-Workspace":ident,"X-PaperEditer-Document":ident}
                    def webstate():
                        return json.loads(req("/api/state?doc="+ident,cookie=cookie)[0])
                    def save_public(body):
                        st=webstate();st["thesis"][0]["body"]=body
                        return json.loads(req("/api/save",st,cookie,scope)[0])
                    def publish():
                        branches=control.call("branch-list")["items"]
                        item=next(x for x in branches if x["document"]==ident and x["active"] and x["actor"]["id"]==account)
                        args={"id":ident,"key":item["key"]}
                        self.assertEqual(control.call("branch-retry",id=ident),{"merged":[]})
                        preview=control.call("branch-review",**args)
                        self.assertFalse(preview["conflicts"],preview)
                        self.assertEqual(control.call("branch-review",**args,versions=preview["versions"],choices={})["status"],"merged")
                    history=json.loads(req(hurl,cookie=cookie)[0])["items"]
                    self.assertEqual(history[0]["authorId"],account)
                    self.assertGreaterEqual(len(history),2)
                    self.assertNotIn(private_version,[r['id'] for r in history])
                    with self.assertRaises(urllib.error.HTTPError):
                        req('/api/history/item?id='+private_version+'&workspace='+ident+'&doc='+ident,cookie=cookie)
                    previous=history[-1]["id"]
                    req("/api/history/tag",{"id":history[0]["id"],"name":"Reviewed"},cookie,scope)
                    self.assertEqual(json.loads(req(hurl,cookie=cookie)[0])["items"][0]["tag"]["name"],"Reviewed")
                    past=json.loads(req("/api/history/item?id="+previous+"&workspace="+ident+"&doc="+ident,cookie=cookie)[0])
                    self.assertEqual(past["thesis"][0]["body"],"First.\n\nSecond.\n")
                    save_public("First.\n\nPublic revised.\n")
                    self.assertEqual(webstate()["thesis"][0]["body"],"First.\n\nPublic revised.\n")
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    self.assertEqual(master.state()["thesis"][0]["body"],"First.\n\nSecond.\n")
                    # The personal branch survives a real worker restart.
                    supervisor.stop()
                    control=supervisor.start(cfg)
                    control.call("visibility",ids=[ident])
                    remote=RemoteEndpoint(control,ident,master.filename.name,server.validate_document_state,native=self.native)
                    self.assertTrue(webstate()["collaborationBranch"])
                    self.assertEqual(webstate()["thesis"][0]["body"],"First.\n\nPublic revised.\n")
                    publish()
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    self.assertEqual(master.state()["thesis"][0]["body"],"First.\n\nPublic revised.\n")
                    # A new personal edit remains isolated from later master edits.
                    save_public("First.\n\nRemote revised.\n")
                    a=master.state();a["thesis"][0]["body"]="Local.\n\nPublic revised.\n";self.assertEqual(master.save(a)[0],200)
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    self.assertEqual(webstate()["thesis"][0]["body"],"First.\n\nRemote revised.\n")
                    self.assertEqual(master.state()["thesis"][0]["body"],"Local.\n\nPublic revised.\n")
                    publish()
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    self.assertEqual(master.state()["thesis"][0]["body"],"Local.\n\nRemote revised.\n")
                    # Restore shared history privately, then publish explicitly.
                    req("/api/history/restore",{"id":original,"revision":webstate()["revision"]},cookie,scope)
                    self.assertEqual(webstate()["thesis"][0]["body"],"First.\n\nSecond.\n")
                    publish()
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    a=master.state();a["thesis"][0]["body"]="Master changed.\n\nSecond.\n";self.assertEqual(master.save(a)[0],200)
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    self.assertEqual(webstate()["thesis"][0]["body"],"Master changed.\n\nSecond.\n")
                    # Restart same generation: account, document and history persist.
                    supervisor.stop()
                    control=supervisor.start(cfg)
                    control.call("visibility",ids=[ident])
                    self.assertEqual(webstate()["thesis"][0]["body"],"Master changed.\n\nSecond.\n")
                    self.assertGreaterEqual(len(json.loads(req(hurl,cookie=cookie)[0])["items"]),5)
                    with self.assertRaises(urllib.error.HTTPError) as exc:
                        req("/api/collaboration", cookie=cookie)
                    self.assertEqual(exc.exception.code, 404)
                    # Closing access does not remove the replica or its history.
                    remote=RemoteEndpoint(control, ident, master.filename.name, server.validate_document_state, native=self.native)
                    save_public("Unsynced edit.\n")
                    control.call("visibility",ids=[])
                    self.assertIsNotNone(remote.read())
                    self.assertEqual(json.loads(req("/api/workspaces",cookie=cookie)[0])["files"],[])
                    with self.assertRaises(urllib.error.HTTPError):webstate()
                    with self.assertRaises(urllib.error.HTTPError):req(hurl,cookie=cookie)
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    self.assertEqual(master.state()["thesis"][0]["body"],"Master changed.\n\nSecond.\n")
                    publish()
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    self.assertEqual(master.state()["thesis"][0]["body"],"Unsynced edit.\n")
                    a=master.state();a["thesis"][0]["body"]="Hidden local edit.\n";self.assertEqual(master.save(a)[0],200)
                    self.assertEqual(coordinator.sync(ident,local,remote)["status"],"synced")
                    self.assertEqual(local.read(),remote.read())
                    control.call("visibility",ids=[ident])
                    self.assertEqual(webstate()["thesis"][0]["body"],"Hidden local edit.\n")
                    history=json.loads(req(hurl,cookie=cookie)[0])["items"]
                    self.assertEqual(history,master.history_list()['items'][:len(history)])
                    self.assertNotIn(private_version,[r['id'] for r in history])
                    if os.environ.get("PAPEREDITER_COLLAB_BROWSER")=="1":
                        with contextlib.ExitStack() as stack:
                            for name,value in {"CONFIG":profile/"settings.json","PACKAGE":master,"PUBLIC_DOCS":{},"WORKSPACE_ERROR":None,"STOPPING":False}.items():
                                stack.enter_context(patch.object(server,name,value))
                            server.record_workspace(master.filename,rid=master.id)
                            server.shared_ids()
                            private=server.new_workspace(str(root/"new-private.json"),activate=False,blank=True)
                            self.assertNotIn(private["id"],server.shared_ids())
                            manager=replica_manager.Manager(server.replica_documents,lambda i:server.registered_document(i,local=True),server.validate_document_state,server.notify_change,visibility=server.shared_documents)
                            manager.supervisor=supervisor
                            manager.coordinator=coordinator
                            stack.enter_context(patch.object(server,"PUBLIC_MANAGER",manager))
                            collaboration.save_config({**cfg,"publicUrl":"https://papers.example.test/pe"})
                            http=server.WorkbenchServer(("127.0.0.1",0),server.Handler)
                            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
                            try:
                                result=subprocess.run([shutil.which("node"),"test_sharing_state_ui.cjs",f"http://127.0.0.1:{http.server_port}",url,private["id"],"Example-password-123"],cwd=Path(__file__).parent,capture_output=True,text=True,encoding="utf-8",timeout=90)
                                self.assertEqual(result.returncode,0,result.stdout+result.stderr)
                            finally:
                                http.shutdown();http.server_close();thread.join(3)
                except BaseException:
                    # Test-only diagnostics; never read a real untrusted
                    # runtime's log from the trusted service.
                    for log in (profile/"runtime"/"public-isolation").glob("data-*/worker-error.log"):
                        print(log.read_text(encoding="utf-8"))
                    raise
                finally:
                    supervisor.stop()
                    if supervisor.meta.is_file():
                        import replica_sandbox
                        ident = json.loads(supervisor.meta.read_bytes())["id"]
                        replica_sandbox.userenv.DeleteAppContainerProfile("PaperEditer.Public."+ident)


@unittest.skipUnless(os.name == "nt" and os.environ.get("PAPEREDITER_SANDBOX_PROBE") == "1", "Opt-in Windows integration")
class NativeMigrationTests(unittest.TestCase):
    def test_legacy_example_without_registered_builtin(self):
        import native_public_migrate as migration
        import document
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory(prefix="pe-example-migration-") as tmp:
            root=prepare_profile(Path(tmp))
            with patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(root),"PAPEREDITER_HISTORY_DIR":str(root/"history")}):
                initial=server.example_content()
                # The persisted legacy replica has already normalized range metadata.
                document.strip_legacy_annotation_ranges(initial)
                snapshot=replica_sync.snapshot_document({**initial,"assets":{},"paragraphs":document.rebuild({"thesis":[],"blocks":[]},initial)},server.validate_document_state)
                old=Mock();old.read.return_value=snapshot
                ident="2"*32
                with patch.object(server,"record_workspace"):
                    local=migration.example_master(old,ident)
                    self.assertEqual(migration.example_master(old,ident),local)
                self.assertEqual(migration.example_snapshot(snapshot)["images"],{document.EXAMPLE_IMAGE:replica_sync.file_hash(document.EXAMPLE_IMAGE_PATH)})
                self.assertEqual(snapshot["images"],{})

    def test_offline_cutover_preserves_account_and_link(self):
        import native_public_migrate as migration
        import native_public
        import document
        from local_runtime import write_json
        with tempfile.TemporaryDirectory(prefix="pe-migration-integration-") as tmp:
            root=Path(tmp)
            old_profile=prepare_profile(root/"legacy")
            native_profile=prepare_profile(root/"native")
            runtime=old_profile/"runtime"/"public-isolation"
            supervisor=replica_manager.Supervisor(runtime)
            with socket.socket() as listener:
                listener.bind(("127.0.0.1",0));port=listener.getsockname()[1]
            cfg={**collaboration.DEFAULTS,"enabled":True,"port":port,"anonymousEnabled":True}
            try:
                with patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(old_profile),"PAPEREDITER_HISTORY_DIR":str(old_profile/"history")}):
                    collaboration.save_config(cfg)
                    account=collaboration.Accounts().create("Migration test user","Example-password-123")
                    initial=server.example_content()
                    demo=root/"demo.png"
                    shutil.copy2(document.EXAMPLE_IMAGE_PATH,demo)
                    initial["assets"]={document.EXAMPLE_IMAGE:str(demo)}
                    old=create_document(root/"legacy-paper.json",server.validate_document_state,initial)
                    local=replica_sync.document_endpoint(old,old_profile/"resources",incoming_public=True)
                    control=supervisor.start(cfg)
                    remote=RemoteEndpoint(control,old.id,"legacy-paper.json",server.validate_document_state)
                    coordinator=replica_sync.Coordinator(old_profile/"journal",server.validate_document_state)
                    self.assertTrue(coordinator.sync(old.id,local,remote)["history"]["done"])
                    first=old.history.head()
                    old.tag(first,"Legacy milestone")
                    self.assertTrue(coordinator.sync(old.id,local,remote)["history"]["done"])
                    baseline=remote.read()
                    expected=control.call("native-migration-status",id=old.id)["revision"]
                    write_json(old_profile/"document-sharing.json",[old.id])
                    supervisor.stop()
                    # The migration verifies this marker is present; only the
                    # native profile runs the new worker, never the old one.
                    write_json(old_profile/"native-migration-freeze.json",{"version":1})
                with patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(native_profile),"PAPEREDITER_HISTORY_DIR":str(native_profile/"history")}), patch.object(server,"NATIVE_LOCAL_ONLY",True),patch.object(server,"CONFIG",native_profile/"settings.json"),patch.object(server,"PACKAGE",None),patch.object(server,"PUBLIC_DOCS",{}):
                    master=create_document(root/"native-paper"/"main.tex",server.validate_document_state,server.example_content())
                    state=master.state();state["thesis"][0]["body"]+="\n\nNative update.\n";self.assertEqual(master.save(state)[0],200)
                    master_ep=replica_sync.document_endpoint(master,native_profile/"resources",incoming_public=True)
                    wanted=master_ep.read()
                    migration.run(old_profile,{old.id:master.id},[],{old.id:expected})
                    self.assertEqual(native_public.public_id(master.id),old.id)
                    self.assertEqual(server.shared_ids(),{master.id})
                    control=supervisor.start(cfg)
                    control.call("visibility",ids=[old.id])
                    native=RemoteEndpoint(control,old.id,"Native paper",server.validate_document_state,native=True)
                    self.assertEqual(native.read(),wanted)
                    self.assertEqual(control.call("status")["documents"],[old.id])
                    self.assertEqual(control.call("accounts")[0]["id"],account)
                    self.assertEqual(native.history_catalog()["entries"][0]["id"],first)
                    self.assertEqual(native.history_catalog()["entries"][0]["tag"]["name"],"Legacy milestone")
                    login=urllib.request.Request(f"http://127.0.0.1:{port}/api/auth/login",data=json.dumps({"name":"Migration test user","password":"Example-password-123"}).encode(),headers={"Content-Type":"application/json"})
                    with urllib.request.urlopen(login,timeout=10) as response:cookie=response.headers["Set-Cookie"].split(";")[0]
                    req=urllib.request.Request(f"http://127.0.0.1:{port}/api/state?doc="+old.id,headers={"Cookie":cookie})
                    with urllib.request.urlopen(req,timeout=10) as response:public=json.load(response)
                    self.assertIn("Native update.",public["thesis"][0]["body"])
                    supervisor.stop()
                    migration.undo(old_profile)
                    self.assertIsNone(native_public.binding())
                    control=supervisor.start(cfg)
                    remote=RemoteEndpoint(control,old.id,"legacy-paper.json",server.validate_document_state)
                    self.assertEqual(remote.read(),baseline)
                    self.assertEqual(control.call("accounts")[0]["id"],account)
                    self.assertEqual(control.call("status")["documents"],[old.id])
            except BaseException:
                for log in runtime.glob("data-*/worker-error.log"):
                    print(log.read_text(encoding="utf-8"),flush=True)
                raise
            finally:
                supervisor.stop()
                if supervisor.meta.is_file():
                    import replica_sandbox
                    ident=json.loads(supervisor.meta.read_bytes())["id"]
                    replica_sandbox.userenv.DeleteAppContainerProfile("PaperEditer.Public."+ident)


class NativeIntegrationTests(IntegrationTests):
    native = True

    def test_real_public_runtime(self):
        with tempfile.TemporaryDirectory(prefix='pe-account-integration-') as tmp:
            root=Path(tmp); profile=prepare_profile(root/'private')
            with patch.dict(os.environ,{'PAPEREDITER_USER_DIR':str(profile),'PAPEREDITER_HISTORY_DIR':str(profile/'history')}):
                with socket.socket() as listener:
                    listener.bind(('127.0.0.1',0));port=listener.getsockname()[1]
                cfg={**collaboration.DEFAULTS,'enabled':True,'port':port,'anonymousEnabled':True}
                collaboration.save_config(cfg)
                account=collaboration.Accounts().create('Test user','Example-password-123')
                master=create_document(root/'paper'/'main.tex',server.validate_document_state,server.example_content())
                local=replica_sync.document_endpoint(master,profile/'resources',incoming_public=True)
                coordinator=replica_sync.Coordinator(profile/'journal',server.validate_document_state)
                supervisor=replica_manager.Supervisor(profile/'runtime'/'public-isolation')
                try:
                    control=supervisor.start(cfg)
                    remote=RemoteEndpoint(control,master.id,'Example',server.validate_document_state,native=True)
                    self.assertEqual(coordinator.sync(master.id,local,remote)['status'],'synced')
                    control.call('visibility',ids=[master.id])
                    url='http://127.0.0.1:'+str(port)
                    def req(path,body=None,cookie=None):
                        headers={'Content-Type':'application/json','X-PaperEditer-Workspace':master.id,'X-PaperEditer-Document':master.id}
                        if cookie:headers['Cookie']=cookie
                        request=urllib.request.Request(url+path,data=json.dumps(body).encode() if body is not None else None,headers=headers)
                        try:
                            with urllib.request.urlopen(request,timeout=20) as response:return json.load(response),response.headers
                        except urllib.error.HTTPError as exc:
                            print('HTTP',path,exc.code,exc.read().decode('utf-8',errors='replace'),flush=True)
                            raise
                    _,headers=req('/api/auth/login',{'name':'Test user','password':'Example-password-123'})
                    cookie=headers['Set-Cookie'].split(';')[0]
                    def state():return req('/api/state?doc='+master.id,cookie=cookie)[0]
                    initial=state(); initial['thesis'][0]['body']+='\n\nPublic account edit.\n'
                    req('/api/save',initial,cookie)
                    self.assertIn('Public account edit.',state()['thesis'][0]['body'])
                    self.assertNotIn('Public account edit.',master.state()['thesis'][0]['body'])
                    # No publication request: only the ordinary periodic account sync.
                    def wait_for(predicate):
                        deadline=time.monotonic()+60
                        while time.monotonic()<deadline:
                            coordinator.sync(master.id,local,remote)
                            if predicate():return
                            time.sleep(.5)
                        self.fail('Automatic account synchronization did not converge')
                    wait_for(lambda:'Public account edit.' in master.state()['thesis'][0]['body'])
                    wait_for(lambda:any(r['authorId']==account for r in local.history_catalog()['entries']))
                    with self.assertRaises(urllib.error.HTTPError) as exc:req('/api/account-sync',cookie=cookie)
                    self.assertEqual(exc.exception.code,404)
                    supervisor.stop();control=supervisor.start(cfg)
                    control.call('visibility',ids=[master.id])
                    self.assertIn('Public account edit.',state()['thesis'][0]['body'])
                    self.assertIn('syncStatus',state())
                finally:
                    supervisor.stop()
                    if supervisor.meta.is_file():
                        import replica_sandbox
                        ident=json.loads(supervisor.meta.read_bytes())['id']
                        replica_sandbox.userenv.DeleteAppContainerProfile('PaperEditer.Public.'+ident)


@unittest.skipUnless(os.name=="nt" and os.environ.get("PAPEREDITER_SANDBOX_PROBE")=="1","Opt-in Windows integration")
class StarIntegrationTests(unittest.TestCase):
    def test_star_accounts_without_shared_or_admin_worktree(self):
        import queue
        from concurrent.futures import ThreadPoolExecutor
        from collab_branches import account_key
        from account_replicas import open_local
        from star_sync import CanonicalEndpoint
        with tempfile.TemporaryDirectory(prefix="pe-star-integration-") as tmp:
            root=Path(tmp)
            profile=prepare_profile(root/"private")
            with patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(profile),"PAPEREDITER_HISTORY_DIR":str(profile/"history")}):
                with socket.socket() as listener:
                    listener.bind(("127.0.0.1",0));port=listener.getsockname()[1]
                cfg={**collaboration.DEFAULTS,"enabled":True,"port":port,"anonymousEnabled":False}
                collaboration.save_config(cfg)
                a=collaboration.Accounts().create("Alice","Example-password-123")
                b=collaboration.Accounts().create("Bob","Example-password-123")
                master=create_document(root/"paper"/"main.tex",server.validate_document_state,server.example_content())
                ident=master.id
                events=queue.Queue()
                def no_bridge(_):raise AssertionError("Star sync must not open an administrator bridge")
                manager=replica_manager.Manager(lambda:{ident:str(master.filename)},no_bridge,
                    server.validate_document_state,lambda:None,native=True,
                    request_sync=events.put,runtime_root=profile/"runtime"/"public-isolation")
                try:
                    control=manager.supervisor.start(cfg)
                    manager.update_visibility()
                    manager.start_background()
                    self.assertEqual(events.get(timeout=15),ident)
                    manager.sync_native_document(ident)
                    self.assertEqual(control.call("star-info",id=ident)["state"],"star")
                    with self.assertRaises(RuntimeError):control.call("read",id=ident)
                    url="http://127.0.0.1:"+str(port)
                    def req(path,body=None,cookie=None):
                        headers={"Content-Type":"application/json","X-PaperEditer-Workspace":ident,"X-PaperEditer-Document":ident}
                        if cookie:headers["Cookie"]=cookie
                        request=urllib.request.Request(url+path,data=json.dumps(body).encode() if body is not None else None,headers=headers)
                        try:
                            with urllib.request.urlopen(request,timeout=100) as response:return json.load(response),response.headers
                        except urllib.error.HTTPError as exc:
                            self.fail("Star request "+path+": "+str(exc.code)+" "+exc.read().decode("utf-8",errors="replace"))
                    def login(name):
                        _,headers=req("/api/auth/login",{"name":name,"password":"Example-password-123"})
                        return headers["Set-Cookie"].split(";")[0]
                    ca,cb=login("Alice"),login("Bob")
                    def state(cookie):return req("/api/state?doc="+ident,cookie=cookie)[0]
                    def drive(predicate,timeout=180):
                        deadline=time.monotonic()+timeout
                        while time.monotonic()<deadline:
                            if predicate():return
                            try:doc=events.get(timeout=5)
                            except queue.Empty:doc=ident # ordinary fallback
                            manager.sync_native_document(doc)
                        self.fail("Star accounts failed to converge: "+repr(manager.statuses))
                    with ThreadPoolExecutor(max_workers=2) as pool:
                        fa,fb=pool.submit(state,ca),pool.submit(state,cb)
                        drive(lambda:fa.done() and fb.done())
                        va,vb=fa.result(),fb.result()
                    va["thesis"][0]["body"]+="\n\nAlice direct edit.\n"
                    vb["thesis"][1]["body"]+="\n\nBob direct edit.\n"
                    req("/api/save",va,ca)
                    req("/api/save",vb,cb)
                    def merged():
                        state=master.state()
                        return "Alice direct edit." in state["thesis"][0]["body"] and "Bob direct edit." in state["thesis"][1]["body"]
                    drive(merged)
                    canonical=CanonicalEndpoint(ident,master.filename,profile/"resources",server.validate_document_state)
                    def history_ready():
                        entries=canonical.history_catalog()["entries"]
                        return {a,b}<={row["authorId"] for row in entries}
                    drive(history_ready)
                    def peers_ready():
                        sa,sb=state(ca),state(cb)
                        return all("Alice direct edit." in x["thesis"][0]["body"] and "Bob direct edit." in x["thesis"][1]["body"] and x["syncStatus"]["status"]=="synced" for x in (sa,sb))
                    drive(peers_ready)
                    self.assertFalse((profile/"account-replicas"/ident).exists())
                    self.assertEqual(len(control.call("star-info",id=ident)["keys"]),2)
                    # The local admin, when first opened, inherits the actual
                    # canonical Git and imported author histories.
                    admin=open_local(master.filename,server.validate_document_state)
                    self.assertIn("Alice direct edit.",admin.state()["thesis"][0]["body"])
                    self.assertIn("Bob direct edit.",admin.state()["thesis"][1]["body"])
                    from replica_versions import Mirror
                    self.assertTrue({a,b}<={row["authorId"] for row in Mirror(admin.history).visible()})
                finally:
                    manager.close()
                    if manager.supervisor.meta.is_file():
                        import replica_sandbox
                        generation=json.loads(manager.supervisor.meta.read_bytes())["id"]
                        replica_sandbox.userenv.DeleteAppContainerProfile("PaperEditer.Public."+generation)


if __name__ == "__main__":
    unittest.main()
