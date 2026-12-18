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
class NativeIntegrationTests(unittest.TestCase):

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
        from account_identity import account_key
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
                    server.validate_document_state,lambda:None,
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
                        print("Waiting for",predicate.__name__,flush=True)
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
                    def sync(cookie,**op):
                        response=req("/api/document-sync",op,cookie)[0]
                        print("Current document",op["action"],response["status"],flush=True)
                        return response
                    self.assertEqual(sync(ca,action="sync")["status"],"synced")
                    va,vb=state(ca),state(cb)
                    for v,cookie,text in ((va,ca,"Alice version."),(vb,cb,"Bob version.")):
                        v["thesis"][0]["body"]=v["thesis"][0]["body"].replace("Alice direct edit.",text)
                        req("/api/save",v,cookie)
                    self.assertEqual(sync(ca,action="sync")["status"],"synced")
                    self.assertEqual(sync(cb,action="sync")["status"],"conflict")
                    conflict=sync(cb,action="review")
                    self.assertTrue(conflict["conflicts"])
                    self.assertTrue(all(c["portable"] and "local" not in c for c in conflict["conflicts"]))
                    op=dict(action="review",versions=conflict["versions"],choices={c["key"]:"remote" for c in conflict["conflicts"]})
                    self.assertEqual(sync(cb,previewOnly=True,**op)["status"],"ready")
                    self.assertEqual(sync(cb,**op)["status"],"synced")
                    self.assertIn("Bob version.",master.state()["thesis"][0]["body"])
                    self.assertFalse((profile/"account-replicas"/ident).exists())
                    self.assertEqual(len(control.call("star-info",id=ident)["keys"]),2)
                    # The local admin, when first opened, inherits the actual
                    # canonical Git and imported author histories.
                    admin=open_local(master.filename,server.validate_document_state)
                    self.assertIn("Bob version.",admin.state()["thesis"][0]["body"])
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
