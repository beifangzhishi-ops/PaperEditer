
import copy
import json
import os
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import bundles
import export_jobs
import server
from document import create_document, revision, content

class BundleTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix="bundle-test-",dir=Path(__file__).parent)
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        env=patch.dict(os.environ,{"PAPEREDITER_HISTORY_DIR":str(self.root/"history")})
        env.start();self.addCleanup(env.stop)
        data=patch.object(server,"DATA",self.root/"data")
        data.start();self.addCleanup(data.stop)
        self.doc=create_document(self.root/"paper.json",server.validate_document_state)
        self.node=dict(id="sec",title="Example",parent=None,level=1,order=0,number="",file="thesis/sec.md",source="",body="First.\n\nSecond.\n")
        state=self.doc.state()
        state["thesis"]=[self.node]
        self.assertEqual(self.doc.save(state)[0],200)
        self.base=self.doc.history.head()

    def export(self, doc, name):
        out=self.root/name
        with doc.transaction() as state:
            bundles.write_bundle(state,out,doc.history.head(),"2026-11-30 12:45:32")
        return out

    def change(self,doc,body):
        s=doc.state();s["thesis"][0]["body"]=body
        self.assertEqual(doc.save(s)[0],200)

    def test_soft_deleted_annotations_are_not_exported_and_survive_import(self):
        state = self.doc.state()
        self.assertEqual(self.doc.edit([dict(op="create", space="blocks", id="hidden-note", body="Private recycled note")], state["revision"])[0], 200)
        state = self.doc.state()
        raw = "First. [[embed:hidden-note]]Second."
        state["thesis"][0]["body"] = raw
        self.assertEqual(self.doc.save(state)[0], 200)
        state = self.doc.state()
        self.assertEqual(self.doc.edit([dict(op="delete", id="hidden-note")], state["revision"])[0], 200)
        deleted = self.doc.state()
        path = self.export(self.doc, "soft.zip")
        with zipfile.ZipFile(path) as archive:
            manifest = json.loads(archive.read(bundles.MANIFEST))
        self.assertEqual(manifest["state"]["blocks"], [])
        self.assertNotIn("hidden-note", manifest["state"]["thesis"][0]["body"])
        code, _ = bundles.plan_import(self.doc, path, "replace", expected=deleted["revision"], commit=True)
        self.assertEqual(code, 200)
        restored = self.doc.state()
        self.assertEqual(restored["blocks"], deleted["blocks"])
        self.assertEqual(restored["thesis"][0]["body"], raw)

    def test_merge_replace_cancel_and_stale(self):
        original=self.export(self.doc,"original.zip")
        peer=bundles.open_bundle(original,self.root/"peer.json",server.validate_document_state)
        self.change(peer,"First.\n\nTeacher.\n")
        remote=self.export(peer,"review.zip")
        self.change(self.doc,"Mine.\n\nSecond.\n")
        current=self.doc.state()
        code,plan=bundles.plan_import(self.doc,remote,"merge",self.base)
        self.assertEqual(code,200)
        self.assertEqual(plan["conflicts"],[])
        self.assertEqual(plan["state"]["thesis"][0]["body"],"Mine.\n\nTeacher.\n")
        self.assertEqual(self.doc.state(),current)
        self.change(self.doc,"Mine again.\n\nSecond.\n")
        self.assertEqual(bundles.plan_import(self.doc,remote,"merge",self.base,expected=plan["revision"],commit=True)[0],409)
        code,plan=bundles.plan_import(self.doc,remote,"merge",self.base)
        code,result=bundles.plan_import(self.doc,remote,"merge",self.base,expected=plan["revision"],commit=True)
        self.assertEqual(code,200);self.assertTrue(result["changed"])
        self.assertEqual(self.doc.state()["thesis"][0]["body"],"Mine again.\n\nTeacher.\n")
        before=self.doc.history.head()
        code,result=bundles.plan_import(self.doc,remote,"replace",expected=self.doc.state()["revision"],commit=True)
        self.assertTrue(result["changed"])
        self.assertEqual(self.doc.history.item(before)["thesis"][0]["body"],"Mine again.\n\nTeacher.\n")

    def test_resources_collision_and_portable_paths(self):
        from document import digest
        name="image.png"
        self.doc.upload(name,b"first")
        self.change(self.doc,"![image](/assets/image.png)\n")
        original=self.export(self.doc,"original.zip")
        manifest=bundles.read_bundle(original)
        self.assertNotIn(str(self.root),json.dumps(manifest))
        self.assertEqual(manifest["state"]["trash"],[])
        peer=bundles.open_bundle(original,self.root/"peer.json",server.validate_document_state)
        self.assertEqual(peer.asset(name),b"first")
        with peer.transaction(True) as doc:
            target=self.root/"other.png";target.write_bytes(b"second")
            next_doc={**doc,"assets":{name:str(target)},"assetHashes":{name:digest(b"second")}}
            peer.replace(peer.local.raw,next_doc)
            peer.record(next_doc,"Change synthetic asset","test")
        remote=self.export(peer,"review.zip")
        code,result=bundles.plan_import(self.doc,remote,"replace",expected=self.doc.state()["revision"],commit=True)
        self.assertTrue(result["changed"])
        self.assertEqual(self.doc.asset(name),b"first")
        changed=digest(b"second")+".png"
        self.assertIn(changed,self.doc.state()["thesis"][0]["body"])
        self.assertEqual(self.doc.asset(changed),b"second")
        with zipfile.ZipFile(remote,"a") as archive:archive.writestr("../escape",b"bad")
        with self.assertRaises(ValueError):bundles.read_bundle(remote)

    def test_http_preview_cancel_apply(self):
        import threading
        from http.client import HTTPConnection
        archive=self.export(self.doc,"review.zip")
        self.change(self.doc,"Edited locally.")
        with patch.object(server,"PACKAGE",self.doc),patch.object(server,"WORKSPACE_ERROR",None),patch.object(server,"STOPPING",False),patch.object(server,"user_dir",return_value=self.root):
            with server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
                thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
                try:
                    def upload():
                        conn=HTTPConnection("127.0.0.1",http.server_port,timeout=10)
                        try:
                            conn.request("POST","/api/bundle/upload",archive.read_bytes(),{"Content-Type":"application/octet-stream","X-PaperEditer-Workspace":self.doc.id})
                            response=conn.getresponse()
                            self.assertEqual(response.status,200)
                            return json.loads(response.read())["token"]
                        finally:conn.close()
                    def apply(token,**params):
                        conn=HTTPConnection("127.0.0.1",http.server_port,timeout=10)
                        try:
                            conn.request("POST","/api/bundle/import",json.dumps({"token":token,**params}),{"Content-Type":"application/json","X-PaperEditer-Workspace":self.doc.id})
                            response=conn.getresponse()
                            self.assertEqual(response.status,200)
                            return json.loads(response.read())
                        finally:conn.close()
                    token=upload()
                    preview=apply(token,mode="replace",commit=False)
                    self.assertEqual(self.doc.state()["thesis"][0]["body"],"Edited locally.")
                    result=apply(token,mode="replace",commit=True,revision=preview["revision"])
                    self.assertTrue(result["changed"])
                    self.assertEqual(self.doc.state()["thesis"][0]["body"],self.node["body"])
                    self.assertEqual(list((self.root/"bundle-imports"/self.doc.id).glob("*.zip")),[])
                    conn=HTTPConnection("127.0.0.1",http.server_port,timeout=10)
                    try:
                        conn.request("POST","/api/bundle/upload",archive.read_bytes(),{"Content-Type":"application/octet-stream","X-PaperEditer-Workspace":self.doc.id})
                        response=conn.getresponse()
                        self.assertEqual(response.status,200)
                        token=json.loads(response.read())["token"]
                        conn.request("POST","/api/bundle/import",json.dumps({"token":token,"cancel":True}),{"Content-Type":"application/json","X-PaperEditer-Workspace":self.doc.id})
                        response=conn.getresponse();self.assertEqual(response.status,200);response.read()
                    finally:conn.close()
                finally:http.shutdown();thread.join(5)

    def test_unchanged_incoming_image_preserves_local_change(self):
        from document import digest
        self.doc.upload("figure.png",b"original")
        self.change(self.doc,"![image](/assets/figure.png)\n")
        base=self.doc.history.head()
        original=self.export(self.doc,"original.zip")
        with self.doc.transaction(True) as doc:
            target=self.root/"local-change.png";target.write_bytes(b"local")
            next_doc={**doc,"assets":{**doc["assets"],"figure.png":str(target)},"assetHashes":{**doc["assetHashes"],"figure.png":digest(b"local")}}
            self.doc.replace(self.doc.local.raw,next_doc)
            self.doc.record(next_doc,"Local image change","test")
        before=self.doc.state()
        code,plan=bundles.plan_import(self.doc,original,"merge",base,expected=before["revision"],commit=True)
        self.assertEqual(code,200)
        self.assertEqual(plan["conflicts"],[])
        self.assertFalse(plan["changed"])
        self.assertEqual(self.doc.asset("figure.png"),b"local")

    def test_conflicts_and_export_tags(self):
        original=self.export(self.doc,"original.zip")
        peer=bundles.open_bundle(original,self.root/"peer.json",server.validate_document_state)
        self.change(self.doc,"Mine.\n\nSecond.\n")
        self.change(peer,"Teacher.\n\nSecond.\n")
        remote=self.export(peer,"review.zip")
        code,plan=bundles.plan_import(self.doc,remote,"merge",self.base)
        self.assertTrue(plan["conflicts"])
        choices={c["key"]:"remote" for c in plan["conflicts"]}
        code,plan=bundles.plan_import(self.doc,remote,"merge",self.base,choices,plan["revision"],True)
        self.assertEqual(code,200);self.assertEqual(plan["conflicts"],[])
        with patch.object(export_jobs,"user_dir",return_value=self.root),patch.object(export_jobs,"JOBS",{}):
            for i in range(2):
                with self.doc.transaction() as doc:
                    job=export_jobs.start(self.doc.id,self.doc.filename,{"revision":revision(doc),"document":doc,"commit":self.doc.history.head()},"bundle",self.doc)
                until=time.monotonic()+15
                while export_jobs.status(job["id"],self.doc.id)["state"]=="running" and time.monotonic()<until:time.sleep(.05)
                status=export_jobs.status(job["id"],self.doc.id)
                self.assertEqual(status["state"],"complete",status)
                path,filename=export_jobs.download(job["id"],self.doc.id)
                manifest=bundles.read_bundle(path)
                self.assertIn(manifest["exportedAt"].replace(" ","_").replace(":","-"),filename)
            self.assertEqual(len(self.doc.history_list()["items"][0]["exportTags"]),2)

if __name__=="__main__":unittest.main()
