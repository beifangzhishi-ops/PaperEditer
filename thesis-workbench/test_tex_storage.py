"""Local native storage integration tests using the existing server API."""
import copy
import hashlib
import json
import os
from pathlib import Path
import tempfile
import subprocess
import threading
import unittest
from unittest.mock import patch

import server
from document import Document, SnapshotDocument, create_document, EXAMPLE_IMAGE, EXAMPLE_IMAGE_PATH
from tex_storage import TexStorage, checksum
import tex_document as tex
from workspace import replace_bytes


class NativeStorageTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix=".test-native-",dir=Path(__file__).parent)
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        env=patch.dict(os.environ,{"PAPEREDITER_HISTORY_DIR":str(self.root/"history")})
        env.start();self.addCleanup(env.stop)
        for key,val in (("CONFIG",self.root/"settings.json"),("PACKAGE",None),
                        ("WORKSPACE_ERROR",None),("DATA",self.root/"data")):
            ctx=patch.object(server,key,val);ctx.start();self.addCleanup(ctx.stop)

    def test_create_gui_save_cli_edit_and_reopen(self):
        entry=self.root/"native"/"main.tex"
        info=server.new_workspace(str(entry))
        doc=server.PACKAGE
        self.assertIsNotNone(doc._tex)
        self.assertEqual(info["path"],str(entry))
        initial=server.state()
        self.assertEqual(len(initial["thesis"]),2)
        owner=initial["thesis"][0]["id"]
        before=doc._tex.text_map()
        initial["thesis"][0]["body"]+="\n\nNative edit.\n"
        code,saved=server.save(initial)
        self.assertEqual(code,200)
        after=doc._tex.text_map()
        changed={name for name in set(before)|set(after) if before.get(name)!=after.get(name)}
        self.assertIn(tex.section_path(owner),changed)
        self.assertNotIn("main.tex",changed)
        self.assertNotIn(tex.section_path(initial["thesis"][1]["id"]),changed)
        # A saved image is now a project-relative native resource.
        self.assertEqual(doc.asset(EXAMPLE_IMAGE),EXAMPLE_IMAGE_PATH.read_bytes())
        self.assertTrue((entry.parent/"figures"/EXAMPLE_IMAGE).is_file())
        self.assertEqual(saved["revision"],server.state()["revision"])
        s=server.state()
        code,result=doc.edit([dict(op="update",id=owner,body="CLI edit.\n")],s["revision"])
        self.assertEqual(code,200)
        self.assertEqual(doc.state()["thesis"][0]["body"],"CLI edit.\n")
        self.assertEqual(doc.edit([dict(op="update",id=owner,body="stale")],s["revision"])[0],409)
        server.open_workspace(str(entry))
        self.assertEqual(server.state(),doc.state())
        self.assertEqual(SnapshotDocument(entry,server.validate_document_state).state(),doc.state())
        self.assertFalse(any(entry.parent.rglob("document.json")))
        self.assertNotIn(info["id"],server.shared_ids())
        self.assertNotIn(info["id"],server.public_documents())
        with self.assertRaisesRegex(ValueError,"local-only"):
            server.document_sharing({"id":info["id"],"shared":True})

    @unittest.skipUnless(os.environ.get("PE_NATIVE_BROWSER_MODULES"),"Optional browser test needs installed node modules")
    def test_real_browser_save_and_reload(self):
        entry=self.root/"browser"/"main.tex"
        info=server.new_workspace(str(entry))
        script=Path(__file__).with_name("test_tex_browser.cjs")
        with server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            try:
                subprocess.run(["node",str(script),f"http://127.0.0.1:{http.server_port}",info["id"]],
                               check=True,timeout=90)
            finally:
                http.shutdown();thread.join(timeout=5)
        self.assertIn("Native browser edit.",Document(entry,server.validate_document_state).state()["thesis"][0]["body"])


    def test_article_template_and_native_compile_input(self):
        import export_jobs
        from tex_document import project_template,section_path
        entry=self.root/"article"/"main.tex"
        initial=server.example_content()
        # Remove the example's unresolved citation for the compile fixture.
        for n in initial["thesis"]:n["body"]=n["body"].replace("[[cite:example2026]]","")
        doc=create_document(entry,server.validate_document_state,initial,template="article")
        self.assertEqual(project_template(entry.read_text(encoding="utf-8")),"article")
        self.assertTrue((entry.parent/"refs.bib").is_file())
        state=doc.state()
        self.assertTrue((entry.parent/section_path(state["thesis"][0]["id"])).read_text(encoding="utf-8").startswith(r"\section"))
        self.assertFalse(export_jobs.listing(doc.id,str(entry))["templates"])
        staging=self.root/"staged"
        export_jobs.stage_native_compile(doc,{"revision":state["revision"]},staging)
        self.assertEqual((staging/"main.tex").read_bytes(),entry.read_bytes())
        for n in state["thesis"]:
            p=section_path(n["id"])
            self.assertEqual((staging/p).read_bytes(),(entry.parent/p).read_bytes())
        first=doc.history.head()
        with doc.transaction(True) as saved:
            self.assertTrue(doc._tex.change_template(saved,"book"))
            doc.record(saved,"Change project template","migration")
        self.assertNotEqual(doc.history.head(),first)
        self.assertEqual(doc.history.item(first)["thesis"],doc.read_doc()["thesis"])
        self.assertEqual(project_template(entry.read_text(encoding="utf-8")),"book")


    def test_project_git_history(self):
        entry=self.root/"native"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        history=doc.history
        first=history.head()
        self.assertEqual(history.path,entry.parent/".git")
        self.assertFalse((self.root/"history"/(doc.id+".git")).exists())
        names=history.run("ls-tree","-r","--name-only",first).decode().splitlines()
        self.assertIn("main.tex",names)
        self.assertIn("figures/"+EXAMPLE_IMAGE,names)
        self.assertNotIn("document.json",names)
        self.assertFalse(any(n.startswith(".pe-local/") for n in names))
        self.assertEqual(doc.historical_asset(first,EXAMPLE_IMAGE),EXAMPLE_IMAGE_PATH.read_bytes())
        state=doc.state()
        first_body=state["thesis"][0]["body"]
        owner=state["thesis"][0]["id"]
        state["thesis"][0]["body"]+="\n\nNew Git edit.\r\nPreserve line endings.\r\n"
        self.assertEqual(doc.save(state)[0],200)
        second=history.head()
        self.assertNotEqual(first,second)
        self.assertEqual(history.item(second)["thesis"][0]["body"],state["thesis"][0]["body"])
        self.assertEqual(history.item(first)["thesis"][0]["body"],first_body)
        self.assertEqual(doc.history_list()["total"],2)
        self.assertEqual(doc.tag(second,"Native version")["name"],"Native version")
        self.assertEqual(SnapshotDocument(entry,server.validate_document_state).history_item(first)["thesis"][0]["body"],first_body)
        self.assertEqual(doc.restore(first,doc.state()["revision"])[0],200)
        self.assertEqual(doc.state()["thesis"][0]["body"],first_body)
        self.assertEqual(doc.history_list()["total"],3)
        self.assertEqual(Document(entry,server.validate_document_state).history_list()["total"],3)


    def test_native_source_diff(self):
        from tex_document import section_path
        entry=self.root/"native-diff"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content(),template="article")
        first=doc.history.head()
        state=doc.state()
        owner=state["thesis"][0]["id"]
        other=state["thesis"][1]["id"]
        state["thesis"][0]["body"]+="\n\nNative Git difference.\n"
        state["thesis"][1]["body"]+="\n\nOther chapter difference.\n"
        self.assertEqual(doc.save(state)[0],200)
        second=doc.history.head()
        result=doc.source_diff(first)
        self.assertEqual(result["format"],"tex")
        self.assertEqual(result["target"],second)
        self.assertIn("+Native Git difference.",result["diff"])
        self.assertIn("Other chapter difference.",result["diff"])
        self.assertNotIn("document.json",result["diff"])
        self.assertNotIn(".pe-local",result["diff"])
        self.assertTrue(any(f["path"]==section_path(owner) for f in result["files"]))
        scoped=doc.source_diff(first,second,owner)
        self.assertIn("Native Git difference.",scoped["diff"])
        self.assertNotIn("Other chapter difference.",scoped["diff"])
        self.assertNotIn(section_path(other),scoped["diff"])
        self.assertEqual(doc.source_diff(second,second)["files"],[])
        with self.assertRaises(ValueError):doc.source_diff("HEAD")
        with self.assertRaises(ValueError):doc.source_diff("0"*40)
        snapshot=SnapshotDocument(entry,server.validate_document_state)
        self.assertEqual(snapshot.source_diff(first,second),result)
        self.assertEqual(snapshot.source_diff(first),result)
        # Source-only bibliography edits must be visible even if the
        # legacy editor projection has the same revision.
        with doc.transaction(True) as saved:
            (entry.parent/"refs.bib").write_text("@article{native, title={Native reference}}\n",encoding="utf-8")
            doc.record(saved,"Bibliography edit","external")
        third=doc.history.head()
        self.assertNotEqual(third,second)
        self.assertIn("Native reference",doc.source_diff(second,third)["diff"])
        # Whole-project restore includes source-only changes, not merely
        # the editor projection.
        self.assertEqual(doc.restore(second,doc.state()["revision"])[0],200)
        self.assertNotIn("Native reference",(entry.parent/"refs.bib").read_text(encoding="utf-8"))
        self.assertNotEqual(doc.history.head(),third)
        self.assertFalse(doc.source_diff(second)["diff"])
        with doc.transaction(True) as saved:
            self.assertTrue(doc._tex.change_template(saved,"book"))
            doc.record(saved,"Book template","migration")
        self.assertTrue((entry).read_text(encoding="utf-8").startswith(tex.BOOK_PREAMBLE))
        self.assertEqual(doc.restore(second,doc.state()["revision"])[0],200)
        self.assertEqual(tex.project_template(entry.read_text(encoding="utf-8")),"article")



    def test_rollback_and_external_edit(self):
        entry=self.root/"native"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        store=doc._tex
        before=store.text_map()
        owner=doc.state()["thesis"][0]["id"]
        path=tex.section_path(owner)
        old=before[path]
        new=old+b"\nExtra paragraph.\n"
        # Simulate power/process interruption after one of two replacements.
        pending=store.pending
        pending.mkdir(parents=True)
        replace_bytes(pending/"0.old",old)
        rows=[{"name":path,"before":checksum(old),"after":checksum(new)}]
        replace_bytes(pending/"manifest.json",json.dumps(rows).encode())
        replace_bytes(store.path(path),new)
        reopened=Document(entry,server.validate_document_state)
        self.assertEqual(reopened._tex.text_map(),before)
        self.assertFalse(pending.exists())
        # Ordinary external native edits can be read and paragraph IDs repaired.
        replace_bytes(store.path(path),new)
        state=reopened.state()
        self.assertIn("Extra paragraph.",state["thesis"][0]["body"])
        state["thesis"][0]["body"]+="\nGUI edit.\n"
        self.assertEqual(reopened.save(state)[0],200)
        self.assertIn("GUI edit.",Document(entry,server.validate_document_state).state()["thesis"][0]["body"])

    def test_blank_soft_delete_restore_and_upload(self):
        entry=self.root/"blank"/"main.tex"
        doc=create_document(entry,server.validate_document_state)
        state=doc.state()
        ops=[dict(op="create",space="thesis",id="ch",title="Chapter",body="First."),
             dict(op="create",space="blocks",id="n",body="Note.")]
        self.assertEqual(doc.edit(ops,state["revision"])[0],200)
        state=doc.state()
        state["thesis"][0]["body"]="First [[embed:n]]words[[endembed:n]]."
        self.assertEqual(doc.save(state)[0],200)
        before=doc._tex.text_map()
        s=doc.state()
        s["blocks"][0]["deletedAt"]="2026-12-07T00:00:00Z"
        self.assertEqual(doc.save(s)[0],200)
        self.assertEqual(before[tex.section_path("ch")],doc._tex.text_map()[tex.section_path("ch")])
        s=doc.state();del s["blocks"][0]["deletedAt"]
        self.assertEqual(doc.save(s)[0],200)
        data=EXAMPLE_IMAGE_PATH.read_bytes()
        name=hashlib.sha256(data).hexdigest()[:24]+".png"
        doc.stage_upload(name,data)
        s=doc.state()
        s["thesis"][0]["body"]+="\n\n:::figure fig\nCaption\n\n![Demo](/assets/"+name+")\n:::\n"
        self.assertEqual(doc.save(s)[0],200)
        self.assertEqual(doc.asset(name),data)
        self.assertEqual((entry.parent/"figures"/name).read_bytes(),data)
        self.assertEqual(Document(entry,server.validate_document_state).state(),doc.state())


if __name__=="__main__":unittest.main()
