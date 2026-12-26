"""Local native storage integration tests using the existing server API."""
import copy
import hashlib
import gzip
import json
import os
from pathlib import Path
import tempfile
import subprocess
import threading
from http.client import HTTPConnection
import re
import unittest
from unittest.mock import patch

import server
from document import Document, SnapshotDocument, create_document, EXAMPLE_IMAGE, EXAMPLE_IMAGE_PATH
from tex_storage import TexStorage, checksum
import tex_document as tex
from workspace import replace_bytes


class NativeStorageTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix=".test-native-")
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        env=patch.dict(os.environ,{"PAPEREDITER_HISTORY_DIR":str(self.root/"history"),"PAPEREDITER_USER_DIR":str(self.root)})
        env.start();self.addCleanup(env.stop)
        for key,val in (("CONFIG",self.root/"settings.json"),("PACKAGE",None),
                        ("WORKSPACE_ERROR",None),("PUBLIC_DOCS",{})):
            ctx=patch.object(server,key,val);ctx.start();self.addCleanup(ctx.stop)

    def new_example(self,entry):
        if server.NATIVE_LOCAL_ONLY:return server.new_workspace(entry)
        create_document(Path(entry),server.validate_document_state,server.example_content())
        return server.open_workspace(entry)

    def test_petex_live(self):
        import contextlib
        import io
        import petex
        entry = self.root/"虚构项目"/"main.tex"
        initial = server.example_content()
        initial["blocks"].append(dict(id="note-subfig",parent=None,level=1,number="",
            file="blocks/note-subfig.md",source="",order=len(initial["blocks"]),body="第二幅子图",
            objectBindings=[dict(targetId="demo-subfig-2",floatOffset=dict(x=14,y=8))]))
        create_document(entry,server.validate_document_state,initial,template="article")
        with patch.object(server,"NATIVE_LOCAL_ONLY",True), server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            ident = server.open_workspace(str(entry))["id"]
            doc = server.PACKAGE
            thread = threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            url = f"http://127.0.0.1:{http.server_port}"
            def cli(*args, error=False):
                out = io.StringIO()
                with patch("local_runtime.discover",return_value={"url":url}), contextlib.redirect_stdout(out):
                    rc = petex.main([*args,"--project",str(entry.parent),"--json"])
                self.assertEqual(rc,int(error))
                if not error:return json.loads(out.getvalue().splitlines()[-1])
            try:
                tree = cli("outline","1")
                self.assertEqual(tree["doc"],ident)
                self.assertIn("demo-eq",[x["id"] for x in tree["items"]])
                self.assertTrue(cli("read","demo-eq")["items"][0]["refs"])
                def subfigure_target(*args):
                    notes = cli(*args)["items"]
                    return next(n for n in notes if n["id"]=="note-subfig")["targets"][0]
                target = subfigure_target("notes","--section","1","--context","1")
                self.assertEqual(target["targetId"],"demo-subfig-2")
                self.assertEqual(target["id"],"demo-fig")
                self.assertEqual(target["body"],cli("read","demo-fig")["items"][0]["body"])
                self.assertIn("wb-id:demo-subfig-2",target["body"])
                self.assertEqual([r["id"] for r in target["context"]],["demo-eq","demo-table"])
                brief = subfigure_target("notes","--brief")
                self.assertEqual(brief["targetId"],"demo-subfig-2")
                self.assertNotIn("body",brief)
                self.assertEqual(subfigure_target("read","note-subfig")["body"],target["body"])
                pid = cli("search","fictional")["items"][0]["id"]
                rev = tree["revision"]
                batch = self.root/"操作.json"
                ops = [dict(op="replace",id=pid,old="fictional",body="虚构"),
                       dict(op="update",id="demo-object",body="AI：已核对公式\n这是公式对象上的批注。")]
                batch.write_text(json.dumps(dict(revision=rev,operations=ops+[dict(op="delete",id="missing")])),encoding="utf-8")
                cli("edit","--file",str(batch),"-m","验证原子操作",error=True)
                self.assertEqual(cli("read",pid)["revision"],rev)
                batch.write_text(json.dumps(dict(revision=rev,operations=ops)),encoding="utf-8")
                cli("edit","--file",str(batch),error=True)
                saved = cli("edit","--file",str(batch),"-m","核对公式与段落")
                self.assertTrue(saved["sourcePending"])
                self.assertIn("虚构",doc._native_live["thesis"][0]["body"])
                self.assertIn("AI：已核对公式",cli("read","demo-object")["items"][0]["body"])
                cli("edit",pid,"--body","旧稿","--revision",rev,"-m","旧稿",error=True)
                self.assertTrue(cli("search","虚构")["items"])
                current = cli("search","虚构")
                pid = current["items"][0]["id"]
                self.assertIn("虚构",cli("read",pid)["items"][0]["body"])
                ops = [dict(op="insert",id=pid,body="新增测试段落"),
                       dict(op="update",id="demo-object",body="【已解决】原文仍然可见")]
                batch.write_text(json.dumps(dict(revision=current["revision"],operations=ops,message="插入测试段落")),encoding="utf-8")
                cli("edit","--file",str(batch))
                self.assertTrue(cli("search","新增测试段落")["items"])
                self.assertIn("demo-object",[n["id"] for n in cli("notes")["items"]])
                self.assertTrue(cli("search","--refs","demo-eq")["items"])
                self.assertTrue(cli("read","1","--recursive")["items"])
                self.assertTrue(cli("outline","--figures")["items"])
                doc.flush_native_source()
                with doc.transaction(True) as disk:
                    self.assertTrue(doc.flush_native_history(disk,force=True))
                self.assertEqual([r[2] for r in doc.history.log_rows(doc.history.head())[:2]],
                                 ["插入测试段落","核对公式与段落"])
                if os.environ.get("PE_NATIVE_BROWSER_MODULES"):
                    with patch.object(server,"VENDOR_ROOT",Path(os.environ["PE_NATIVE_BROWSER_MODULES"]).resolve()):
                        subprocess.run(["node",str(Path(__file__).with_name("test_tex_browser.cjs")),
                                        url,ident,"--live-cli"],check=True,timeout=60)
                doc.flush_native_source()
                self.assertFalse(doc.native_status()["sourcePending"])
            finally:
                http.shutdown()
                thread.join(5)

    def test_live_annotation_pages_and_line_endings(self):
        import petex
        from petex_live import query
        entry=self.root/"placements"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content(),template="article")
        doc.enable_native_buffer()
        state=doc.state()
        free=next(n for n in state["blocks"] if n["id"]=="demo-free")
        place=free["freePlacements"][0]
        for invalid in (dict(freePlacements=[dict(place,pageId="@other")]),
                        dict(freePlacements=[dict(place,id="@document")]),
                        dict(objectBindings=[dict(targetId="@document")]),
                        dict(annotation=dict(owner="@document"))):
            with self.subTest(invalid=invalid):
                bad=copy.deepcopy(state)
                n=next(n for n in bad["blocks"] if n["id"]=="demo-free")
                del n["freePlacements"]
                n.update(invalid)
                with self.assertRaisesRegex(ValueError,"Invalid LaTeX identifier"):
                    doc.save(bad,defer_history=True)
                self.assertEqual(doc.state()["revision"],state["revision"])
                self.assertFalse(doc.native_status()["sourcePending"])
        place["pageId"]="@document"
        free["body"]="First\r\nSecond\rThird\n\nLast.\r\n"
        bound=next(n for n in state["blocks"] if n["id"]=="demo-note")
        bound["body"]="A\r\nB $x$\r\n"
        state["thesis"][0]["body"]+="\r\nExtra paragraph.\r\n"
        code,result=doc.save(state,defer_history=True)
        self.assertEqual(code,200)
        live=doc.state()
        self.assertEqual(result["revision"],live["revision"])
        self.assertTrue(live["thesis"][0]["body"].endswith("\nExtra paragraph.\n"))
        notes={n["id"]:n for n in live["blocks"]}
        self.assertEqual(notes["demo-free"]["body"],"First\nSecond\nThird\n\nLast.\n")
        self.assertEqual(notes["demo-note"]["body"],"A\nB $x$\n")
        self.assertEqual(notes["demo-note"]["annotation"],bound["annotation"])
        self.assertEqual(free["body"],"First\r\nSecond\rThird\n\nLast.\r\n")
        rows=query(live,dict(command="notes"))
        root=next(n for n in rows if n["id"]=="demo-free")
        self.assertEqual(root["targets"][0]["placement"],place)
        self.assertNotIn("demo-free",[n["id"] for n in query(live,dict(command="notes",section="1"))])
        doc.flush_native_source()
        with doc.transaction(True) as disk:
            self.assertTrue(doc.flush_native_history(disk,force=True))
        self.assertFalse(doc.native_status()["sourceError"])
        self.assertEqual(petex.check(entry),[])
        for stored in (doc.history.item(doc.history.head()),Document(entry,server.validate_document_state).state()):
            self.assertEqual(stored["blocks"],live["blocks"])
            self.assertEqual(stored["thesis"],live["thesis"])

    def test_agent_history_boundaries(self):
        doc=create_document(self.root/"交错"/"main.tex",server.validate_document_state,server.example_content())
        doc.enable_native_buffer()
        h=doc.history
        start=h.head()
        def edit(label,source):
            state=doc.state()
            state["thesis"][0]["body"]+="\n\n"+label
            self.assertEqual(doc.save(state,label,source,defer_history=True)[0],200)
        for label,source in zip("甲乙丙丁戊己",["editor","editor","agent","agent","editor","agent"]):
            edit(label,source)
        with patch.object(doc._tex,"save",wraps=doc._tex.save) as save:
            doc.flush_native_source()
            self.assertEqual(h.head(),start)
            with doc.transaction(True) as disk:
                with patch.object(h,"git_operation",return_value=True):
                    self.assertFalse(doc.flush_native_history(disk,force=True))
                self.assertTrue(doc.flush_native_history(disk,force=True))
            self.assertEqual(save.call_count,1)
        rows=h.log_rows(h.head())[:5][::-1]
        self.assertEqual([row[2] for row in rows],list("乙丙丁戊己"))
        self.assertEqual([row[5].strip() for row in rows],["editor","agent","agent","editor","agent"])
        for i,row in enumerate(rows,2):
            body=h.item(row[0])["thesis"][0]["body"]
            self.assertTrue(body.rstrip().endswith("\n\n".join("甲乙丙丁戊己"[:i])))
        self.assertFalse(doc._history_steps)
        self.assertFalse(h.worktree_dirty())
        # 最终内容与起点相同，仍要保留往返两次 AI 操作。
        title=doc.state().get("title")
        for value,label in (("往返测试","修改标题"),(title,"还原标题")):
            state=doc.state()
            state["title"]=value
            self.assertEqual(doc.save(state,label,"agent",defer_history=True)[0],200)
        doc.flush_native_source()
        append=h.append
        def during_commit(*args,**kwargs):
            edit("庚","agent")
            return append(*args,**kwargs)
        with patch.object(h,"append",side_effect=during_commit):
            self.assertTrue(doc.flush_native_history(doc._tex_doc,force=True))
        self.assertEqual([r[2] for r in h.log_rows(h.head())[:2]],["还原标题","修改标题"])
        self.assertEqual([s.message for s in doc._history_steps],["庚"])
        doc.flush_native_source()
        self.assertTrue(doc.flush_native_history(doc._tex_doc,force=True))
        self.assertEqual([r[2] for r in h.log_rows(h.head())[:3]],["庚","还原标题","修改标题"])

    def test_large_section_disjoint_merge(self):
        from merge import merge_body
        rows=[f"Paragraph {i}." for i in range(1501)]
        base="\n\n".join(rows)
        left=base.replace(rows[0],"Local first.",1)
        right=base.replace(rows[-1],"Remote last.",1)
        def conflict(*args):self.fail(f"Independent edits conflict: {args[0]}")
        result=merge_body(base,left,right,conflict)
        self.assertEqual(result,"\n\n".join(["Local first.",*rows[1:-1],"Remote last."]))

    def test_very_large_section_disjoint_merge(self):
        from merge import merge_body
        for count in (6000,6001,15000):
            rows=[f"Paragraph {i}." for i in range(count)]
            left=rows[:];right=rows[:];expected=rows[:]
            left[0]=expected[0]="Local first."
            left[-1]=expected[-1]="Local last."
            right[count//2]=expected[count//2]="Remote middle."
            def conflict(*args):self.fail(f"Independent edits conflict: {args[0]}")
            self.assertEqual(merge_body(*("\n\n".join(x) for x in (rows,left,right)),conflict),"\n\n".join(expected))

    def test_unknown_section_fields_rejected_before_accept(self):
        info=self.new_example(str(self.root/"unknown-section"/"main.tex"))
        doc=server.PACKAGE
        original=doc.state()
        bad=copy.deepcopy(original)
        bad["thesis"][0]["unknown"]="not representable"
        with self.assertRaisesRegex(ValueError,"Unsupported thesis fields"):
            doc.save(bad,defer_history=True)
        self.assertEqual(doc.state(),original)
        # A subsequent valid edit remains persistable.
        edit=copy.deepcopy(original);edit["thesis"][0]["body"]+="\n\nValid edit."
        self.assertEqual(doc.save(edit,defer_history=True)[0],200)
        doc.flush_native_source()
        self.assertFalse(doc.native_status()["sourcePending"])

    def test_cold_document_open_does_not_block_other_document(self):
        first=self.new_example(str(self.root/"cold-a"/"main.tex"))
        second=self.new_example(str(self.root/"resident-b"/"main.tex"))
        resident=server.PACKAGE
        server.PACKAGE=None
        server.PUBLIC_DOCS.pop(first["id"])
        entered=threading.Event();release=threading.Event();done=threading.Event()
        errors=[]
        real_open=server.open_registered_source
        def open_source(entry,*args,**kwargs):
            if Path(entry).parent.name=="cold-a":
                entered.set()
                if not release.wait(10):raise TimeoutError("Cold open test timed out")
            return real_open(entry,*args,**kwargs)
        def open_first():
            try:
                with server.registered_scope(first["id"]) as doc:self.assertEqual(doc.id,first["id"])
            except BaseException as exc:errors.append(exc)
        def open_second():
            try:
                with server.registered_scope(second["id"]) as doc:
                    self.assertIs(doc,resident);doc.state()
            except BaseException as exc:errors.append(exc)
            finally:done.set()
        with patch.object(server,"open_registered_source",side_effect=open_source):
            slow=threading.Thread(target=open_first);fast=threading.Thread(target=open_second)
            slow.start()
            try:
                self.assertTrue(entered.wait(5))
                fast.start()
                self.assertTrue(done.wait(3),"Unrelated document was blocked by cold open")
            finally:
                release.set();slow.join(15)
                if fast.ident is not None:fast.join(15)
            self.assertFalse(slow.is_alive());self.assertFalse(fast.is_alive())
            self.assertEqual(errors,[])

    def test_incremental_source_projection(self):
        entry=self.root/"incremental-projection"/"main.tex"
        create_document(entry,server.validate_document_state,server.example_content())
        store=TexStorage(entry)
        old,data=store.read()
        name=next(n for n in data if n.startswith("sections/"))
        changed=dict(data)
        source=data[name].decode("utf-8")
        section=tex.decode_section(source,tex.native_headings(data["main.tex"].decode("utf-8")))
        # A legitimate external edit touches a single section source.
        node=next(n for n in old["thesis"] if n["id"]==section.id)
        changed[name]=tex.encode_section(dict(node,body=node["body"]+"\n\nAgent edit."),tex.native_headings(data["main.tex"].decode("utf-8"))).encode("utf-8")
        with patch.object(tex,"decode_section",wraps=tex.decode_section) as sections,patch.object(tex,"decode_annotation_header",wraps=tex.decode_annotation_header) as notes:
            projected=store.project_doc(changed)
            self.assertEqual(sections.call_count,1)
            self.assertEqual(notes.call_count,0)
        self.assertEqual(projected,TexStorage(entry).project_doc(changed))
        self.assertEqual(store.project_doc(data),old)

    def test_incremental_paragraph_hashing(self):
        import paragraphs
        old={"thesis":[{"id":f"s{i}","body":f"Section {i}"} for i in range(1000)],"blocks":[]}
        old["paragraphs"]=paragraphs.rebuild(None,old)
        new=copy.deepcopy(old)
        new["thesis"][5]["body"]="Edited section"
        with patch.object(paragraphs,"fingerprint",wraps=paragraphs.fingerprint) as fingerprint:
            result=paragraphs.rebuild(old,new,trusted=True)
            self.assertEqual(fingerprint.call_count,2)
        self.assertEqual(result["s4"],old["paragraphs"]["s4"])
        self.assertEqual(result["s5"][0]["id"],old["paragraphs"]["s5"][0]["id"])
        new["paragraphs"]=result
        self.assertTrue(paragraphs.paragraph_index_valid(new))

    def test_native_virtual_colon_identity_reopens(self):
        from petex import check
        entry=self.root/"colon-id"/"main.tex"
        initial=server.example_content()
        node=dict(id="sec:methods",title="Methods",parent=None,level=1,number="",file="thesis/sec:methods.md",source="",order=len(initial["thesis"]),body="Methods.\n")
        initial["thesis"].append(node)
        create_document(entry,server.validate_document_state,initial,template="article")
        self.assertEqual(check(entry),[])
        from tex_storage import TexStorage
        from tex_snapshot import section_meta_path
        data=TexStorage(entry).text_map()
        self.assertNotIn(section_meta_path("demo-start"), data)
        self.assertNotIn(b"PEsectionfield{file}",data[section_meta_path(node["id"])])
        server.open_workspace(str(entry))
        state=server.state()
        self.assertEqual(next(n for n in state["thesis"] if n["id"]==node["id"])["file"],node["file"])

    def test_save_empty_figure_and_reopen(self):
        from petex import check
        entry=self.root/"empty-figure"/"main.tex"
        create_document(entry,server.validate_document_state,server.example_content())
        server.open_workspace(str(entry))
        doc=server.PACKAGE
        state=server.state()
        body="Figure [[ref:fig-empty]].\n\n:::figure fig-empty\nPending image\n\n\n:::\n"
        state["thesis"][0]["body"]+="\n\n"+body
        body=state["thesis"][0]["body"]
        code,saved=server.save(state)
        self.assertEqual(code,200,saved)
        doc.flush_native_source()
        self.assertEqual(check(doc._tex.entry),[])
        from tex_storage import TexStorage
        self.assertEqual(TexStorage(doc._tex.entry).read()[0]["thesis"][0]["body"],body)

    def test_aligned_symbols_native_templates_and_compile_snapshot(self):
        import export_jobs
        from petex import check
        for template in ('article','book'):
            with self.subTest(template=template):
                entry=self.root/template/'main.tex'
                initial=server.example_content()
                initial['thesis'][0]['body']+='\n\n$A$\u2003Area, $\\mathrm{m^2}$.\n\n$\\rho$\u2003Density.\n'
                initial['thesis'][0]['numbered']=False
                doc=create_document(entry,server.validate_document_state,initial,template=template)
                self.assertEqual(check(entry),[])
                state=doc.state()
                section=tex.section_paths(state['thesis'])[state['thesis'][0]['id']]
                source=(entry.parent/section).read_bytes()
                self.assertIn(b'\\makebox[.25\\linewidth][l]{$A$}',source)
                staging=self.root/(template+'-staged')
                export_jobs.stage_native_compile(doc,{'revision':state['revision']},staging)
                self.assertEqual((staging/section).read_bytes(),source)
                self.assertEqual(state['thesis'][0]['body'],initial['thesis'][0]['body'])

    @unittest.skipUnless(os.environ.get('PE_NATIVE_BROWSER_MODULES'),'Optional browser test needs installed node modules')
    def test_cover_fields_browser(self):
        from test_tex_cover import SOURCE
        import tex_cover
        entry=self.root/'cover-browser'/'main.tex'
        create_document(entry,server.validate_document_state,server.example_content(),template='article')
        cover=entry.parent/tex_cover.PATH
        cover.parent.mkdir(exist_ok=True)
        cover.write_text(SOURCE,encoding='utf-8',newline='\n')
        info=server.open_workspace(str(entry))
        doc=server.PACKAGE
        with patch.object(server,'VENDOR_ROOT',Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()), server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
            try:
                subprocess.run(['node',str(Path(__file__).with_name('test_tex_browser.cjs')),f'http://127.0.0.1:{http.server_port}',info['id'],'--cover-fields'],check=True,timeout=90)
            finally:
                http.shutdown();thread.join(timeout=5)
        doc.flush_native_source()
        self.assertEqual(tex_cover.read(cover.read_text(encoding='utf-8')),{'en/title':'Updated English title','zh/author':'Updated author','id':'123','date':'2027-03'})

    @unittest.skipUnless(os.environ.get('PE_NATIVE_BROWSER_MODULES'),'Optional browser test needs installed node modules')
    def test_chapter_series_browser(self):
        entry=self.root/'series'/'main.tex'
        create_document(entry,server.validate_document_state,server.example_content(),template='book')
        layout=entry.parent/'template'/'layout.tex'
        layout.parent.mkdir(exist_ok=True)
        layout.write_text(r"\prop_gput:Nnn \g_pe_thesis_roles_prop {demo-start}{appendix}",encoding='utf-8')
        info=server.open_workspace(str(entry))
        with patch.object(server,'VENDOR_ROOT',Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()), server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
            try:
                subprocess.run(['node',str(Path(__file__).with_name('test_tex_browser.cjs')),f'http://127.0.0.1:{http.server_port}',info['id'],'--series'],check=True,timeout=60)
            finally:
                http.shutdown();thread.join(timeout=5)

        from petex import project_outline
        server.PACKAGE.flush_native_source()
        rows=project_outline(entry)
        self.assertEqual([row["number"] for row in rows],["C","C.IV"])
        self.assertEqual(TexStorage(entry).read()[0]["thesis"][1]["restart"],"Roman:4")

    @unittest.skipUnless(os.environ.get('PE_NATIVE_BROWSER_MODULES'),'Optional browser test needs installed node modules')
    def test_copy_context_browser(self):
        entry=self.root/'copy-context'/'main.tex'
        create_document(entry,server.validate_document_state,server.example_content(),template='article')
        info=server.open_workspace(str(entry))
        with patch.object(server,'VENDOR_ROOT',Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()), server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
            try:
                subprocess.run(['node',str(Path(__file__).with_name('test_tex_browser.cjs')),f'http://127.0.0.1:{http.server_port}',info['id'],'--copy-context'],check=True,timeout=60)
            finally:
                http.shutdown();thread.join(timeout=5)

    @unittest.skipUnless(os.environ.get('PE_NATIVE_BROWSER_MODULES'),'Optional browser test needs installed node modules')
    def test_document_note_browser(self):
        entry=self.root/'document-note'/'main.tex'
        create_document(entry,server.validate_document_state,server.example_content(),template='article')
        info=server.open_workspace(str(entry))
        doc=server.PACKAGE
        with patch.object(server,'VENDOR_ROOT',Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()), server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
            try:
                subprocess.run(['node',str(Path(__file__).with_name('test_tex_browser.cjs')),f'http://127.0.0.1:{http.server_port}',info['id'],'--document-note'],check=True,timeout=90)
            finally:
                http.shutdown();thread.join(timeout=5)
        doc.flush_native_source()
        saved,_=TexStorage(entry).read()
        free=next(n for n in saved["blocks"] if n["body"].startswith("Root note"))
        bound=next(n for n in saved["blocks"] if n["body"].startswith("Bound note"))
        self.assertEqual(free["freePlacements"][0]["pageId"],"@document")
        self.assertNotIn("deletedAt",free)
        self.assertEqual(bound["annotation"]["owner"],"demo-start")
        self.assertIn("[[embed:"+bound["id"]+"]]",saved["thesis"][0]["body"])
        self.assertEqual(saved["blocks"],doc.state()["blocks"])

    @unittest.skipUnless(os.environ.get('PE_NATIVE_BROWSER_MODULES'),'Optional browser test needs installed node modules')
    def test_clear_trash_browser(self):
        entry=self.root/'clear-trash'/'main.tex'
        create_document(entry,server.validate_document_state,server.example_content(),template='article')
        info=server.open_workspace(str(entry))
        doc=server.PACKAGE
        with patch.object(server,'VENDOR_ROOT',Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()), server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
            try:
                subprocess.run(['node',str(Path(__file__).with_name('test_tex_browser.cjs')),f'http://127.0.0.1:{http.server_port}',info['id'],'--clear-trash'],check=True,timeout=90)
            finally:
                http.shutdown();thread.join(timeout=5)
        doc.flush_native_source()
        from tex_storage import TexStorage
        saved,_=TexStorage(doc._tex.entry).read()
        self.assertTrue(any(n['id']=='keep-note' for n in saved['blocks']))
        self.assertFalse(any(n['id'] in ('trash-a','trash-b') for n in saved['blocks']))
        self.assertNotIn('[[embed:trash-a]]',saved['thesis'][0]['body'])

    @unittest.skipUnless(os.environ.get('PE_NATIVE_BROWSER_MODULES'),'Optional browser test needs installed node modules')
    def test_aligned_symbols_browser(self):
        entry=self.root/'symbols-browser'/'main.tex'
        info=self.new_example(str(entry))
        state=server.state()
        state['thesis'][0]['body']+='\n\n$A$\u2003Area.\n\n$\\rho$\u2003Density with a long definition that wraps on a narrow screen, $\\mathrm{kg}/\\mathrm{m}^3$.\n'
        code,saved=server.save(state)
        self.assertEqual(code,200,saved)
        doc=server.PACKAGE
        doc.flush_native_source()
        script=Path(__file__).with_name('test_tex_browser.cjs')
        with patch.object(server,'VENDOR_ROOT',Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()),server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            try:
                subprocess.run(['node',str(script),f'http://127.0.0.1:{http.server_port}',info['id'],'--symbols'],check=True,timeout=60)
            finally:
                http.shutdown();thread.join(timeout=5)
        doc.flush_native_source()
        from petex import check
        self.assertEqual(check(entry),[])
        reopened=Document(entry,server.validate_document_state).state()
        self.assertIn(' revised.',reopened['thesis'][0]['body'])
        self.assertTrue(any('\u4e2d\u6587\u6279\u6ce8' in n['body'] for n in reopened['blocks']))
        self.assertTrue(any('\u6b63\u6587\u6279\u6ce8' in n['body'] for n in reopened['blocks']))

    def test_create_gui_save_core_edit_and_reopen(self):
        entry=self.root/"native"/"main.tex"
        info=self.new_example(str(entry))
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
        self.assertTrue(saved["sourcePending"])
        self.assertEqual(before,doc._tex.text_map())
        self.assertEqual(server.state()["revision"],saved["revision"])
        doc.flush_native_source()
        after=doc._tex.text_map()
        changed={name for name in set(before)|set(after) if before.get(name)!=after.get(name)}
        self.assertIn(tex.section_paths(initial["thesis"])[owner],changed)
        self.assertNotIn("main.tex",changed)
        self.assertNotIn(tex.section_paths(initial["thesis"])[initial["thesis"][1]["id"]],changed)
        # A saved image is now a project-relative native resource.
        self.assertEqual(doc.asset(EXAMPLE_IMAGE),EXAMPLE_IMAGE_PATH.read_bytes())
        self.assertTrue((entry.parent/"figures"/EXAMPLE_IMAGE).is_file())
        self.assertEqual(saved["revision"],server.state()["revision"])
        s=server.state()
        code,result=doc.edit([dict(op="update",id=owner,body="Core edit.\n")],s["revision"])
        self.assertEqual(code,200)
        self.assertEqual(doc.state()["thesis"][0]["body"],"Core edit.\n")
        self.assertEqual(doc.edit([dict(op="update",id=owner,body="stale")],s["revision"])[0],409)
        server.open_workspace(str(entry))
        self.assertEqual(server.state(),doc.state())
        # The snapshot reader reports document content, not live queue status.
        live=doc.state()
        self.assertIsNone(live.pop("historyPending",None))
        self.assertFalse(live.pop("sourcePending"))
        self.assertIsNone(live.pop("sourceError"))
        self.assertIsNone(live.pop("projectionError"))
        self.assertIsNone(live.pop("restoreEpoch"))
        self.assertEqual(SnapshotDocument(entry,server.validate_document_state).state(),live)
        self.assertFalse(any(entry.parent.rglob("document.json")))
        self.assertNotIn(info["id"],server.shared_ids())
        self.assertNotIn(info["id"],server.public_documents())
        with self.assertRaisesRegex(RuntimeError,"Public replica manager unavailable"):
            server.document_sharing({"id":info["id"],"shared":True})

    @unittest.skipUnless(os.environ.get("PE_NATIVE_BROWSER_MODULES"),"Optional browser test needs installed node modules")
    def test_attachment_browser(self):
        entry=self.root/"attachments-example"/"main.tex"
        info=self.new_example(str(entry))
        with patch.object(server,"VENDOR_ROOT",Path(os.environ["PE_NATIVE_BROWSER_MODULES"]).resolve()), server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            try:
                subprocess.run(["node",str(Path(__file__).with_name("test_tex_browser.cjs")),f"http://127.0.0.1:{http.server_port}",info["id"],"--attachments"],check=True,timeout=90)
            finally:
                http.shutdown();thread.join(timeout=5)
        doc=server.PACKAGE
        doc._native_due=0
        doc.scan()
        notes=Document(entry,server.validate_document_state).state()["blocks"]
        self.assertEqual(sum(n["body"].count("[[file:") for n in notes),6)
        tree=doc.history._tree(doc.history.head())
        self.assertFalse(any(path.startswith("attachments/") for path in tree))
        self.assertTrue(any(b"[[file:" in doc.history.run("cat-file","blob",oid)
                            for path,oid in tree.items() if path.startswith("annotations/")))

    @unittest.skipUnless(os.environ.get("PE_NATIVE_BROWSER_MODULES"),"Optional browser test needs installed node modules")
    def test_heading_shortcuts(self):
        info=self.new_example(str(self.root/'headings'/'main.tex'))
        with patch.object(server,'VENDOR_ROOT',Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()), server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
            try:
                subprocess.run(['node',str(Path(__file__).with_name('test_tex_browser.cjs')),f'http://127.0.0.1:{http.server_port}',info['id'],'--headings'],check=True,timeout=60)
            finally:
                http.shutdown();thread.join(timeout=5)

    @unittest.skipUnless(os.environ.get("PE_NATIVE_BROWSER_MODULES"),"Optional browser test needs installed node modules")
    def test_real_browser_save_and_reload(self):
        entry=self.root/"browser"/"main.tex"
        info=self.new_example(str(entry))
        script=Path(__file__).with_name("test_tex_browser.cjs")
        with patch.object(server,"VENDOR_ROOT",Path(os.environ["PE_NATIVE_BROWSER_MODULES"]).resolve()), patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(self.root)}), server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            try:
                subprocess.run(["node",str(script),f"http://127.0.0.1:{http.server_port}",info["id"]],
                               check=True,timeout=90)
            finally:
                http.shutdown();thread.join(timeout=5)
        doc=server.PACKAGE
        self.assertTrue(doc.state()["sourcePending"])
        doc._native_due=0
        doc.scan()
        self.assertFalse(doc.state()["sourcePending"])
        self.assertIn("Native browser edit.",Document(entry,server.validate_document_state).state()["thesis"][0]["body"])


    @unittest.skipUnless(os.environ.get('PE_NATIVE_BROWSER_MODULES'),'Optional browser test needs installed node modules')
    def test_responsive_tablet_browser(self):
        entry=self.root/'responsive-tablet'/'main.tex'
        info=self.new_example(str(entry))
        with patch.object(server,'VENDOR_ROOT',Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()), server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            try:
                subprocess.run(['node',str(Path(__file__).with_name('test_tex_browser.cjs')),f'http://127.0.0.1:{http.server_port}',info['id'],'--responsive'],check=True,timeout=90)
            finally:
                http.shutdown();thread.join(timeout=5)

    @unittest.skipUnless(os.environ.get('PE_NATIVE_BROWSER_MODULES'),'Optional browser test needs installed node modules')
    def test_resume_document_browser(self):
        with patch.object(server,'NATIVE_LOCAL_ONLY',True), patch.object(server,'VENDOR_ROOT',Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()):
            first=self.new_example(str(self.root/'first'/'main.tex'))
            second=self.new_example(str(self.root/'second'/'main.tex'))
            with server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
                thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
                try:
                    subprocess.run(['node',str(Path(__file__).with_name('test_tex_browser.cjs')),f'http://127.0.0.1:{http.server_port}',first['id'],'--resume-only',second['id']],check=True,timeout=90)
                finally:
                    http.shutdown();thread.join(timeout=5)

    def test_cached_native_open_state_and_static_assets(self):
        info=self.new_example(str(self.root/"cache"/"main.tex"))
        doc=server.PACKAGE
        first=doc.native_state(metadata=True,response=True)
        with patch("document.document_state",side_effect=AssertionError("unnecessary projection")):
            self.assertEqual(first,doc.native_state(metadata=True,response=True))
            detached=doc.state()
            detached["thesis"][0]["body"]="not a live edit"
            self.assertEqual(first,doc.native_state(metadata=True,response=True))
        edited=doc.state()
        edited["thesis"][0]["body"]+="\n\n"+("New paragraph. "*3000)+"\n"
        code,ack=server.save(edited)
        self.assertEqual(code,200)
        updated=doc.native_state(metadata=True,response=True)
        self.assertNotEqual(first["revision"],updated["revision"])
        self.assertEqual(updated["revision"],ack["revision"])
        self.assertTrue(updated["sourcePending"])
        self.assertNotEqual(first["thesis"],updated["thesis"])
        with patch.object(server.export_jobs,"all_jobs",side_effect=AssertionError("bootstrap scanned export jobs")):
            with server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
                th=threading.Thread(target=http.serve_forever,daemon=True);th.start()
                def get(path,headers=None):
                    c=HTTPConnection("127.0.0.1",http.server_port,timeout=15)
                    try:
                        c.request("GET",path,headers=headers or {})
                        r=c.getresponse()
                        return r.status,dict(r.getheaders()),r.read()
                    finally:c.close()
                try:
                    code,headers,html=get("/?doc="+info["id"])
                    self.assertEqual(code,200)
                    self.assertEqual(headers["Cache-Control"],"no-store")
                    match=re.search(rb'/workbench\.js\?v=([a-f0-9]{64})',html)
                    self.assertIsNotNone(match)
                    url=match.group(0).decode("ascii")
                    code,headers,js=get(url)
                    self.assertEqual(code,200)
                    self.assertEqual(headers["ETag"],'"'+hashlib.sha256(js).hexdigest()+'"')
                    self.assertIn("immutable",headers["Cache-Control"])
                    self.assertEqual(get(url,{"If-None-Match":headers["ETag"]})[0],304)
                    self.assertNotIn("immutable",get("/workbench.js?v=old")[1]["Cache-Control"])
                    code,headers,session=get("/session.js")
                    self.assertEqual(headers["Cache-Control"],"no-store")
                    self.assertIn(b"papereditBootstrap",session)
                    code,headers,raw=get("/api/state?bootstrap=1&doc="+info["id"])
                    self.assertEqual(code,200)
                    self.assertEqual(headers["Cache-Control"],"no-store")
                    result=json.loads(raw)
                    self.assertEqual(result["revision"],updated["revision"])
                    self.assertTrue(result["exports"]["jobsDeferred"])
                    self.assertTrue(result["exports"]["enabled"])
                    self.assertTrue(result["sourcePending"])
                    url="/api/state?bootstrap=1&doc="+info["id"]
                    code,headers,compressed=get(url,{"Accept-Encoding":"gzip"})
                    self.assertEqual(code,200)
                    self.assertEqual(headers["Content-Encoding"],"gzip")
                    self.assertEqual(headers["Vary"],"Accept-Encoding")
                    self.assertEqual(headers["Cache-Control"],"no-store")
                    self.assertEqual(json.loads(gzip.decompress(compressed)),result)
                    self.assertLess(len(compressed),len(raw)//2)
                    code,headers,plain=get(url,{"Accept-Encoding":"gzip;q=0"})
                    self.assertNotIn("Content-Encoding",headers)
                    self.assertEqual(json.loads(plain),result)
                finally:http.shutdown();th.join(timeout=5)

    def test_batched_tex_read_matches_checked_paths(self):
        root=self.root/"batch"
        root.mkdir()
        (root/"main.tex").write_text("test",encoding="utf-8")
        (root/"figure-layout.tex").write_bytes(b"layout")
        (root/"metadata").mkdir()
        (root/"annotations").mkdir()
        for i in range(300):
            folder="metadata" if i%2 else "annotations"
            (root/folder/f"test-{i}.tex").write_bytes(str(i).encode())
        storage=TexStorage(root/"main.tex")
        from tex_storage import RESOURCE_VIEW,resource_records
        with patch.object(tex,"decode_entry",side_effect=AssertionError("Byte inventory decoded TeX")):
            data=storage.text_map()
            self.assertEqual(data.pop(RESOURCE_VIEW),resource_records([]))
            self.assertEqual(len(data),302)
            self.assertEqual(data,{n:storage.path(n).read_bytes() for n in data})
            target=root/"annotations"/"test-0.tex"
            target.write_bytes(b"changed")
            self.assertEqual(storage.text_map()["annotations/test-0.tex"],b"changed")
            target.unlink()
            self.assertNotIn("annotations/test-0.tex",storage.text_map())
            external=self.root/"external.tex"
            external.write_bytes(b"external")
            try:target.symlink_to(external)
            except OSError:return # Symlink creation may be disabled on Windows.
            with self.assertRaises(ValueError):storage.text_map()

    def test_document_open_timing_logs_cold_resident_and_error(self):
        info=self.new_example(str(self.root/"timing"/"main.tex"))
        server.PACKAGE=None
        server.PUBLIC_DOCS.clear()
        traces=[]
        logged=threading.Event()
        def capture(*args,**kwargs):
            if len(args)==3 and args[1]=="Document open:":
                traces.append(json.loads(args[2]))
                logged.set()
        with patch.object(server,"print",side_effect=capture,create=True), server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            th=threading.Thread(target=http.serve_forever,daemon=True);th.start()
            def get(path):
                c=HTTPConnection("127.0.0.1",http.server_port,timeout=15)
                try:
                    c.request("GET",path)
                    r=c.getresponse()
                    return r.status,json.loads(r.read())
                finally:c.close()
            def bootstrap(ident,status):
                logged.clear()
                code,data=get("/api/state?bootstrap=1&doc="+ident)
                self.assertEqual(code,status)
                self.assertTrue(logged.wait(5))
                return traces[-1],data
            try:
                cold,data=bootstrap(info["id"],200)
                self.assertEqual(cold["cache"],"cold")
                self.assertEqual(cold["doc"],info["id"])
                self.assertEqual(cold["status"],200)
                phases=dict(cold["phases"])
                self.assertTrue({"registry_service_lock_wait","document_lock_wait","tex_read","tex_decode","git_init","state_projection","response_encode","response_write"}<=phases.keys())
                self.assertTrue(all(ms>=0 for ms in phases.values()))
                self.assertGreater(cold["bytes"],0)
                self.assertAlmostEqual(sum(ms for _,ms in cold["phases"]),cold["total_ms"],delta=1)
                resident,_=bootstrap(info["id"],200)
                self.assertEqual(resident["cache"],"resident")
                self.assertNotIn("tex_decode",dict(resident["phases"]))
                self.assertEqual(get("/api/state?since="+data["revision"]+"&workspace="+info["id"]+"&doc="+info["id"])[0],200)
                failed,_=bootstrap("0"*32,409)
                self.assertEqual(failed["status"],409)
                self.assertEqual(len(traces),3)
                self.assertNotIn(str(self.root),json.dumps(traces))
            finally:http.shutdown();th.join(timeout=5)

    def test_cross_document_image_resolution_outside_write_lock(self):
        from concurrent.futures import ThreadPoolExecutor
        a=self.new_example(str(self.root/"cross-a"/"main.tex"))
        b=self.new_example(str(self.root/"cross-b"/"main.tex"))
        da=server.registered_document(a["id"],local=True)
        db=server.registered_document(b["id"],local=True)
        barrier=threading.Barrier(2)
        def submit(target,source):
            payload=target.state()
            name=f"pe-copy-{source.id}--{EXAMPLE_IMAGE}"
            payload["thesis"][0]["body"]+=f"\n\n![Cross image](/assets/{name})\n"
            def resolve(alias):
                self.assertFalse(target._native_live_lock._is_owned())
                self.assertFalse(target.lock._is_owned())
                barrier.wait(5)
                return server.copied_asset_registration(alias)
            code,result=target.save(payload,asset_resolver=resolve,defer_history=True)
            self.assertEqual(code,200,result)
            self.assertIn(name,result["assetPaths"])
        with ThreadPoolExecutor(2) as pool:
            jobs=[pool.submit(submit,da,db),pool.submit(submit,db,da)]
            for job in jobs:job.result(15)

    def test_path_and_id_open_share_instance_without_global_block(self):
        from concurrent.futures import ThreadPoolExecutor
        first=self.new_example(str(self.root/"resident-a"/"main.tex"))
        old=server.PACKAGE
        entry=self.root/"resident-b"/"main.tex"
        created=create_document(entry,server.validate_document_state,server.example_content())
        entered=threading.Event()
        release=threading.Event()
        original=server.open_registered_source
        calls=[]
        def slow(path,*args,**kwargs):
            calls.append(path)
            if Path(path)==entry:
                entered.set()
                if not release.wait(10):raise RuntimeError("test release timed out")
            return original(path,*args,**kwargs)
        with patch.object(server,"open_registered_source",side_effect=slow),ThreadPoolExecutor(3) as pool:
            opening=pool.submit(server.register_workspace,str(entry))
            try:
                self.assertTrue(entered.wait(5))
                by_id=pool.submit(server.registered_document,created.id,True)
                other=pool.submit(server.registered_document,first["id"],True)
                self.assertIs(other.result(3),old)
                self.assertFalse(by_id.done())
            finally:release.set()
            info=opening.result(15)
            doc=by_id.result(15)
        self.assertEqual(len(calls),1)
        self.assertIs(server.PUBLIC_DOCS[info["id"]],doc)
        payload=doc.state()
        payload["thesis"][0]["body"]+="\n\nSame instance."
        self.assertEqual(doc.save(payload,defer_history=True)[0],200)
        server.open_workspace(str(entry))
        self.assertIs(server.PACKAGE,doc)
        self.assertIn("Same instance.",server.PACKAGE.state()["thesis"][0]["body"])

    def test_restore_publishes_committed_projection_without_reread(self):
        self.new_example(str(self.root/"restore-publish"/"main.tex"))
        doc=server.PACKAGE
        first=doc.history.head()
        original=doc.state()
        changed=doc.state()
        changed["thesis"][0]["body"]+="\n\nNew committed content."
        self.assertEqual(doc.save(changed,defer_history=True)[0],200)
        doc.flush_native_source()
        with doc.transaction() as saved:doc.flush_native_history(saved,force=True)
        draft=doc.state()
        draft["thesis"][0]["body"]+="\n\nDiscard only on successful restore."
        self.assertEqual(doc.save(draft,defer_history=True)[0],200)
        read=doc._primary_read
        restored=False
        commit=doc.history.restore_files
        def restore(*args,**kwargs):
            nonlocal restored
            result=commit(*args,**kwargs)
            restored=True
            return result
        def read_before_commit_only():
            if restored:raise OSError("post-commit read failed")
            return read()
        with patch.object(doc.history,"restore_files",side_effect=restore),patch.object(doc,"_primary_read",side_effect=read_before_commit_only):
            code,result=doc.restore(first,doc.state()["revision"])
            self.assertEqual(code,200,result)
            live=doc.state()
            self.assertEqual(live["thesis"],original["thesis"])
            self.assertEqual(live["restoreEpoch"],result["restoredState"]["restoreEpoch"])
            self.assertFalse(live["sourcePending"])
        self.assertEqual(doc._tex.project_doc(doc._tex.text_map())["thesis"],original["thesis"])
        self.assertEqual(doc._restore_epoch_path.read_text(encoding="ascii"),live["restoreEpoch"])

    def test_buffer_accepts_during_disk_write_and_reopens(self):
        entry=self.root/"buffer"/"main.tex"
        info=self.new_example(str(entry))
        doc=server.PACKAGE
        disk=doc._tex.text_map()
        first=doc.state()
        first["thesis"][0]["body"]+="\n\nFirst received.\n"
        with patch.object(doc._tex,"save",side_effect=AssertionError("Foreground disk save")):
            code,ack=server.save(first)
        self.assertEqual(code,200)
        self.assertTrue(ack["sourcePending"])
        self.assertEqual(doc._tex.text_map(),disk)
        self.assertIs(server.registered_document(info["id"],local=True),doc)
        server.open_workspace(str(entry))
        self.assertIs(server.PACKAGE,doc)
        self.assertEqual(doc.state()["revision"],ack["revision"])
        entered=threading.Event();release=threading.Event()
        original=doc._tex.save
        def slow(*args,**kwargs):
            entered.set()
            if not release.wait(10):raise RuntimeError("test release timed out")
            return original(*args,**kwargs)
        doc._native_due=0
        with patch.object(doc._tex,"save",side_effect=slow):
            worker=threading.Thread(target=doc.scan,daemon=True)
            worker.start()
            try:
                self.assertTrue(entered.wait(5))
                second=doc.state()
                second["thesis"][1]["body"]+="\n\nSecond received.\n"
                outcome=[]
                sender=threading.Thread(target=lambda:outcome.append(server.save(second)),daemon=True)
                sender.start();sender.join(3)
                self.assertFalse(sender.is_alive(),"acceptance waited for disk I/O")
                self.assertEqual(outcome[0][0],200)
                self.assertTrue(outcome[0][1]["sourcePending"])
                self.assertIn("Second received.",doc.state()["thesis"][1]["body"])
            finally:
                release.set();worker.join(10)
            self.assertFalse(worker.is_alive())
        self.assertTrue(doc.state()["sourcePending"])
        doc._native_due=0
        doc.scan()
        self.assertFalse(doc.state()["sourcePending"])
        saved=doc._tex.project_doc(doc._tex.text_map())
        self.assertIn("First received.",saved["thesis"][0]["body"])
        self.assertIn("Second received.",saved["thesis"][1]["body"])
        doc.history.pending_retry_at=0
        doc.scan()
        doc.history.warm_browser_history()
        result=doc.browser_history_list()
        self.assertEqual(result["historyStatus"]["state"],"complete")

    def test_idle_native_eviction_and_reopen(self):
        from account_replicas import sync_local
        entry=self.root/"idle"/"main.tex"
        create_document(entry,server.validate_document_state,server.example_content())
        with patch.object(server,"NATIVE_LOCAL_ONLY",True),patch.object(server,"STOPPING",False):
            info=server.open_workspace(str(entry))
            doc=server.PACKAGE
            server.PACKAGE=None
            ident=info["id"]
            def synchronize():
                server._account_status(doc,sync_local(doc))
                self.assertEqual(doc._account_sync["status"],"synced")
            doc.scan();synchronize()
            original=doc.state()
            def age(seconds=server.NATIVE_IDLE_SECONDS):
                doc._resident_access=100
                return server.evict_idle_native(100+seconds)
            self.assertEqual(age(server.NATIVE_IDLE_SECONDS-1),[])
            with server.registered_scope(ident) as leased:
                self.assertIs(leased,doc)
                self.assertEqual(age(),[])
            self.assertGreater(doc._resident_access,100)
            with server.background_resident(doc) as valid:
                self.assertTrue(valid)
                self.assertEqual(age(),[])
            # Background work must not refresh browser activity.
            self.assertEqual(doc._resident_access,100)
            edited=doc.state()
            edited["thesis"][0]["body"]+="\n\nRetain buffered edits.\n"
            self.assertEqual(doc.save(edited,defer_history=True)[0],200)
            self.assertTrue(doc.native_status()["sourcePending"])
            self.assertEqual(age(),[])
            doc._native_due=0
            doc.scan()
            self.assertFalse(doc.native_status()["sourcePending"])
            self.assertEqual(age(),[]) # queued Git metadata
            doc.history.pending_retry_at=0
            doc.scan()
            self.assertFalse(doc.native_status()["historyPending"])
            synchronize()
            with patch.object(doc,"_native_error","source conflict"):
                self.assertEqual(age(),[])
            revision=doc.state()["revision"]
            self.assertNotEqual(revision,original["revision"])
            self.assertEqual(age(),[ident])
            self.assertNotIn(ident,server.PUBLIC_DOCS)
            with server.background_resident(doc) as valid:self.assertFalse(valid)
            reopened=server.registered_document(ident,local=True)
            self.assertIsNot(reopened,doc)
            self.assertEqual(reopened.state()["revision"],revision)
            self.assertIn("Retain buffered edits.",reopened.state()["thesis"][0]["body"])
            self.assertEqual(server.evict_idle_native(reopened._resident_access+1),[])

    def test_periodic_sync_does_not_keep_editor_resident(self):
        entry=self.root/"cold-sync"/"main.tex"
        create_document(entry,server.validate_document_state,server.example_content())
        with patch.object(server,"NATIVE_LOCAL_ONLY",True),patch.object(server,"STOPPING",False),patch.object(server,"PUBLIC_MANAGER",None),patch.object(server,"COLD_ACCOUNT_SYNC",{}):
            info=server.open_workspace(str(entry))
            doc=server.PACKAGE
            server.PACKAGE=None
            ident=info["id"]
            doc.scan()
            doc._resident_access=100
            server.sync_account_document(ident,periodic=True)
            self.assertEqual(doc._resident_access,100)
            self.assertEqual(doc._account_sync["status"],"synced")
            self.assertIn(ident,server.COLD_ACCOUNT_SYNC)
            self.assertEqual(server.evict_idle_native(100+server.NATIVE_IDLE_SECONDS),[ident])
            with patch.object(server,"open_registered_source",side_effect=AssertionError("cold projection opened")):
                server.sync_account_document(ident,periodic=True)
            self.assertNotIn(ident,server.PUBLIC_DOCS)
            # An Agent commit must still invalidate the cold observation.
            section=next((entry.parent/"sections").rglob("*.tex"))
            section.write_bytes(section.read_bytes()+b"\n")
            subprocess.run(["git","-C",str(entry.parent),"add","-A"],check=True)
            subprocess.run(["git","-C",str(entry.parent),"-c","user.name=Agent","-c","user.email=agent@example.test","commit","-m","Agent edit"],check=True)
            server.sync_account_document(ident,periodic=True)
            self.assertNotIn(ident,server.PUBLIC_DOCS)
            self.assertEqual(doc.history.head(),subprocess.check_output(["git","-C",str(entry.parent),"rev-parse","HEAD"]).decode().strip())

    def test_native_event_request_pins_document(self):
        info=self.new_example(str(self.root/"idle-events"/"main.tex"))
        doc=server.PACKAGE
        server.PACKAGE=None
        doc.scan()
        entered=threading.Event()
        release=threading.Event()
        finished=threading.Event()
        def events(handler):
            entered.set()
            try:
                if not release.wait(10):raise RuntimeError("test release timed out")
                return handler.respond(200,{"ok":True})
            finally:finished.set()
        with patch.object(server,"NATIVE_LOCAL_ONLY",True),patch.object(server,"STOPPING",False),patch.object(server.Handler,"events",events),server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            worker=threading.Thread(target=http.serve_forever,daemon=True)
            worker.start()
            conn=HTTPConnection("127.0.0.1",http.server_port,timeout=10)
            try:
                conn.request("GET","/api/events?doc="+info["id"])
                self.assertTrue(entered.wait(5))
                doc._resident_access=100
                self.assertEqual(server.evict_idle_native(100+server.NATIVE_IDLE_SECONDS),[])
                release.set()
                response=conn.getresponse()
                self.assertEqual(response.status,200)
                response.read()
                self.assertTrue(finished.wait(5))
            finally:
                release.set();conn.close();http.shutdown();worker.join(5)
        self.assertEqual(doc._resident_users,0)
        self.assertGreater(doc._resident_access,100)

    def test_buffer_merges_external_edits_and_retains_conflict(self):
        entry=self.root/"external-buffer"/"main.tex"
        self.new_example(str(entry))
        doc=server.PACKAGE
        state=doc.state()
        state["thesis"][0]["body"]+="\n\nGUI change.\n"
        self.assertEqual(server.save(state)[0],200)
        agent=Document(entry,server.validate_document_state)
        a=agent.state()
        other=a["thesis"][1]["id"]
        self.assertEqual(agent.edit([dict(op="update",id=other,body="Agent change.\n")],a["revision"])[0],200)
        with patch.object(doc,"replace",wraps=doc.replace) as replace:
            doc.flush_native_source()
            replace.assert_called_once()
        self.assertIn("GUI change.",doc.state()["thesis"][0]["body"])
        self.assertIn("Agent change.",doc.state()["thesis"][1]["body"])
        state=doc.state()
        owner=state["thesis"][1]["id"]
        state["thesis"][1]["body"]="GUI conflicting change.\n"
        self.assertEqual(server.save(state)[0],200)
        a=agent.state()
        self.assertEqual(agent.edit([dict(op="update",id=owner,body="Agent conflicting change.\n")],a["revision"])[0],200)
        disk=doc._tex.text_map()
        doc._native_due=0
        doc.scan()
        current=doc.state()
        self.assertTrue(current["sourcePending"])
        self.assertTrue(current["sourceError"])
        self.assertEqual(current["thesis"][1]["body"],"GUI conflicting change.\n")
        self.assertEqual(doc._tex.text_map(),disk)
        with self.assertRaisesRegex(ValueError,"conflicts"):
            doc.flush_native_source()
        # Resolving the live content to the disk version clears the conflict.
        current["thesis"][1]["body"]="Agent conflicting change.\n"
        self.assertEqual(server.save(current)[0],200)
        doc.flush_native_source()
        self.assertFalse(doc.state()["sourcePending"])
        self.assertIsNone(doc.state()["sourceError"])

    def test_buffer_retries_failed_write_and_stop_drains(self):
        import urllib.request
        entry=self.root/"stop-buffer"/"main.tex"
        self.new_example(str(entry))
        doc=server.PACKAGE
        state=doc.state()
        state["thesis"][0]["body"]+="\n\nPersist on stop.\n"
        self.assertEqual(server.save(state)[0],200)
        doc._native_due=0
        with patch.object(doc._tex,"save",side_effect=OSError("test disk failure")):
            doc.scan()
            self.assertTrue(doc.state()["sourcePending"])
            self.assertEqual(doc.state()["sourceError"],"test disk failure")
            with self.assertRaises(OSError):doc.flush_native_source()
        with patch.object(server,"STOPPING",False),server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            try:
                req=urllib.request.Request(f"http://127.0.0.1:{http.server_port}/api/settings/stop",data=b"{}",headers={"Content-Type":"application/json"})
                with urllib.request.urlopen(req,timeout=20) as response:self.assertEqual(response.status,200)
                thread.join(10)
                self.assertFalse(thread.is_alive())
            finally:
                http.shutdown();thread.join(5)
        self.assertFalse(doc.state()["sourcePending"])
        self.assertIsNone(doc.state()["sourceError"])
        self.assertIn("Persist on stop.",doc._tex.project_doc(doc._tex.text_map())["thesis"][0]["body"])

    def test_restore_discards_failed_resident_edits_without_saving(self):
        entry=self.root/'failed-restore'/'main.tex'
        create_document(entry,server.validate_document_state,server.example_content(),template='article')
        server.open_workspace(str(entry))
        doc=server.PACKAGE
        first=doc.history.head()
        original=doc.state()
        edit=copy.deepcopy(original)
        edit['thesis'][0]['body']+='\n\nCommitted before restore.'
        self.assertEqual(server.save(edit)[0],200)
        doc.flush_native_source()
        with doc.transaction() as saved:
            self.assertTrue(doc.flush_native_history(saved,force=True))
        previous=doc.history.head()
        self.assertNotEqual(first,previous)
        bad=doc.state();bad['thesis'][0]['body']+='\n\nDo not save this.'
        self.assertEqual(server.save(bad)[0],200)
        doc._native_due=0
        with patch.object(doc._tex,'save',side_effect=OSError('test disk failure')):
            doc.scan()
            failed=doc.state()
            self.assertTrue(failed['sourcePending']);self.assertEqual(failed['sourceError'],'test disk failure')
            # Fail after the journal has written the new epoch, but before
            # the source replacement completes. Both must roll back.
            from tex_storage import RESTORE_EPOCH
            old_epoch=doc._native_restore_epoch
            disk_before=doc._tex.text_map()
            real_replace=replace_bytes
            injected=False
            def fail_source(path,data):
                nonlocal injected
                if not injected and Path(path).suffix==".tex" and "sections" in Path(path).parts:
                    injected=True
                    self.assertTrue(doc._restore_epoch_path.is_file())
                    raise OSError("restore write failure")
                return real_replace(path,data)
            with patch("tex_storage.replace_bytes",side_effect=fail_source):
                with self.assertRaisesRegex(OSError,"restore write failure"):
                    doc.restore(first,failed["revision"])
            self.assertTrue(injected)
            self.assertEqual(doc._native_restore_epoch,old_epoch)
            self.assertFalse(doc._tex.path(RESTORE_EPOCH).exists())
            self.assertEqual(doc._tex.text_map(),disk_before)
            self.assertEqual(doc.state(),failed)
            code,result=doc.restore(first,failed['revision'])
        self.assertEqual(code,200,result)
        state=doc.state();self.assertFalse(state['sourcePending']);self.assertIsNone(state['sourceError'])
        self.assertEqual(state['thesis'],original['thesis'])
        self.assertEqual(result['restoredState']['restoreEpoch'],state['restoreEpoch'])
        self.assertEqual(doc.history.run('diff',first,doc.history.head(),'--'),b'')
        self.assertEqual(doc.history.run('rev-parse','HEAD^').decode().strip(),previous)
        stale=copy.deepcopy(original);stale['thesis'][0]['body']+='\n\nStale tab edit.'
        self.assertEqual(server.save(stale)[0],409)
        reopened=Document(entry,server.validate_document_state)
        reopened.enable_native_buffer()
        self.assertEqual(reopened.state()["restoreEpoch"],state["restoreEpoch"])
        self.assertEqual(reopened.save(stale,defer_history=True)[0],409)
        doc.scan();self.assertEqual(doc.state()['thesis'],original['thesis'])
        state['thesis'][0]['body']+='\n\nFresh edit.'
        self.assertEqual(server.save(state)[0],200)

    def test_save_retains_unchanged_table_layout_without_reverse_projection(self):
        import copy, tables
        from tex_storage import TexStorage
        entry=self.root/"normalization"/"main.tex"
        initial=server.example_content()
        model=dict(v=1,rows=[dict(id="row",height=0)],cols=[dict(id="col",width=.1)],header=1,width=100,style="three",note="",cells=[dict(id="cell",r=0,c=0,rs=1,cs=1,text="value",align="center",valign="middle")])
        initial["thesis"][0]["body"]="Text.\n\n:::figure fig:one\nPending image\n\nA note.\n:::\n\n:::table table-one\nCaption\n\n"+tables.PREFIX+json.dumps(model,separators=(",",":"))+"\n:::\n"
        create_document(entry,server.validate_document_state,initial)
        store=TexStorage(entry)
        doc,data=store.read()
        name=next(n for n,v in data.items() if b"\\PEcol{col}{0.1}" in v)
        source=store.path(name)
        original=data[name].replace(b"\\PEcol{col}{0.1}",b"\\PEcol{col}{0.10}").replace(rb"\PEfigshape{BN}",rb"\PEfigshape{BN}\hspace{0pt}")
        self.assertIn(rb"\PEfigshape{BN}\hspace{0pt}",original)
        source.write_bytes(original)
        doc,data=store.read()
        changed=copy.deepcopy(doc)
        changed["thesis"][0]["body"]=changed["thesis"][0]["body"].replace("Text.","Edited.")
        with patch.object(store,"project_doc",side_effect=AssertionError("Reverse projection")), patch.object(tex,"encode_section",wraps=tex.encode_section) as encode_section, patch.object(tex,"encode_annotation",wraps=tex.encode_annotation) as encode_annotation:
            saved=store.save(changed,doc,data)
            again=copy.deepcopy(changed)
            again["thesis"][0]["body"]=again["thesis"][0]["body"].replace("Edited.","Twice.")
            store.save(again,changed,saved)
        self.assertEqual(source.read_bytes(),original.replace(b"Text.",b"Twice."))
        changed=again
        self.assertEqual([c.args[0]["id"] for c in encode_section.call_args_list],[changed["thesis"][0]["id"]]*2)
        self.assertEqual(encode_annotation.call_count,0)
        actual,_=store.read()
        self.assertEqual(actual,changed)
        self.assertIn(b"\\PEcol{col}{0.10}",source.read_bytes())
        source.write_bytes(source.read_bytes().replace(b"\\begin{longtable}",b"\\par\\begin{longtable}"))
        self.assertEqual(store.read()[0],changed)

    def test_projection_diagnostic_over_http_then_repair(self):
        entry=self.root/"projection-api"/"main.tex"
        info=self.new_example(str(entry))
        doc=server.PACKAGE
        section=doc._tex.path(next(iter(tex.section_paths(doc.state()["thesis"]).values())))
        good=section.read_bytes()
        server.PACKAGE=None
        server.PUBLIC_DOCS.clear()
        section.write_bytes(good+rb"\unknownCommand{}")
        with server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            try:
                def fetch(save=False):
                    client=HTTPConnection("127.0.0.1",http.server_port,timeout=10)
                    try:
                        if save:
                            client.request("POST","/api/save",json.dumps({"body":"x"*512000}),{
                                "Content-Type":"application/json","X-PaperEditer-Document":info["id"]})
                        else:client.request("GET","/api/state?bootstrap=1&doc="+info["id"])
                        r=client.getresponse()
                        return r.status,json.loads(r.read())
                    finally:client.close()
                status,data=fetch()
                self.assertEqual(status,422,data)
                self.assertIn(section.name,data["projectionError"])
                self.assertEqual(fetch(save=True),(422,data))
                section.write_bytes(good)
                self.assertEqual(fetch()[0],200)
            finally:
                http.shutdown();thread.join(5)

    def test_unreadable_external_section_keeps_bytes_and_blocks_overwrite_only(self):
        entry=self.root/"source-overlap"/"main.tex"
        self.new_example(str(entry))
        doc=server.PACKAGE
        state=doc.state()
        path=doc._tex.path(next(iter(tex.section_paths(state["thesis"]).values())))
        good=path.read_bytes()
        broken=good+rb"\unsupportedCommand{}"
        path.write_bytes(broken)
        state["thesis"][0]["body"]+="\nLocal content.\n"
        self.assertEqual(doc.save(state,defer_history=True)[0],200)
        with self.assertRaisesRegex(RuntimeError,"conflicts"):
            doc.flush_native_source()
        self.assertEqual(path.read_bytes(),broken)
        self.assertTrue(doc.state()["sourcePending"])
        self.assertIn("Local content.",doc.state()["thesis"][0]["body"])
        path.write_bytes(good)
        doc.flush_native_source()
        self.assertIsNone(doc.state()["projectionError"])
        self.assertIn(b"Local content.",path.read_bytes())

    def test_compiler_receives_raw_tex_without_editor_read(self):
        import export_jobs
        entry=self.root/"source-only"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        state=doc.state()
        path=next(iter(tex.section_paths(state["thesis"]).values()))
        raw=rb"\section{A}\LaTeX{} \texttt{Arbitrary source}"
        doc._tex.path(path).write_bytes(raw)
        staging=self.root/"compile-source"
        with patch.object(TexStorage,"project_doc",side_effect=AssertionError("Compiler opened editor")), \
                patch.object(tex,"encode_section",side_effect=AssertionError("Compiler regenerated source")):
            export_jobs.stage_native_compile(doc,{"revision":state["revision"]},staging)
        self.assertEqual((staging/path).read_bytes(),raw)

    def test_source_review_requires_current_versions_and_preserves_other_edits(self):
        entry=self.root/"source-review"/"main.tex"
        self.new_example(str(entry))
        doc=server.PACKAGE
        state=doc.state()
        state["thesis"][0]["body"]="GUI version.\n"
        state["thesis"][1]["body"]="Other GUI edit.\n"
        self.assertEqual(server.save(state)[0],200)
        agent=Document(entry,server.validate_document_state)
        a=agent.state()
        self.assertEqual(agent.edit([dict(op="update",id=a["thesis"][0]["id"],body="Agent version.\n")],a["revision"])[0],200)
        doc._native_due=0
        doc.scan()
        preview=doc.native_source_review()
        self.assertTrue(preview["conflicts"])
        choices={c["key"]:"remote" for c in preview["conflicts"]}
        with self.assertRaisesRegex(ValueError,"Unresolved"):
            doc.native_source_review(preview["token"],{},True)
        a=agent.state()
        self.assertEqual(agent.edit([dict(op="update",id=a["thesis"][0]["id"],body="Agent updated.\n")],a["revision"])[0],200)
        with self.assertRaisesRegex(ValueError,"Versions changed"):
            doc.native_source_review(preview["token"],choices,True)
        preview=doc.native_source_review()
        self.assertTrue(doc.native_source_review(preview["token"],{c["key"]:"remote" for c in preview["conflicts"]})["pending"])
        doc.native_source_review(preview["token"],{c["key"]:"remote" for c in preview["conflicts"]},True)
        self.assertFalse(doc.state()["sourcePending"])
        self.assertIsNone(doc.state()["sourceError"])
        saved=doc._tex.project_doc(doc._tex.text_map())
        self.assertEqual(saved["thesis"][0]["body"],"Agent updated.\n")
        self.assertEqual(saved["thesis"][1]["body"],"Other GUI edit.\n")

    @unittest.skipUnless(os.environ.get("PE_NATIVE_BROWSER_MODULES"),"Optional browser test needs installed node modules")
    def test_source_conflict_browser_review(self):
        entry=self.root/"source-browser"/"main.tex"
        info=self.new_example(str(entry))
        doc=server.PACKAGE
        state=doc.state()
        state["thesis"][0]["body"]="GUI version.\n"
        state["thesis"][1]["body"]="Other GUI edit.\n"
        self.assertEqual(server.save(state)[0],200)
        agent=Document(entry,server.validate_document_state)
        a=agent.state()
        self.assertEqual(agent.edit([dict(op="update",id=a["thesis"][0]["id"],body="Agent version.\n")],a["revision"])[0],200)
        doc._native_due=0
        doc.scan()
        self.assertTrue(doc.state()["sourceError"])
        script=Path(__file__).with_name("test_tex_browser.cjs")
        with patch.object(server,"NATIVE_LOCAL_ONLY",True), patch.object(server,"VENDOR_ROOT",Path(os.environ["PE_NATIVE_BROWSER_MODULES"]).resolve()), patch.dict(os.environ,{"PAPEREDITER_USER_DIR":str(self.root)}), server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            try:
                subprocess.run(["node",str(script),f"http://127.0.0.1:{http.server_port}",info["id"],"--source-conflict"],check=True,timeout=90)
            finally:
                http.shutdown();thread.join(timeout=5)
        self.assertFalse(doc.state()["sourcePending"])
        saved=doc._tex.project_doc(doc._tex.text_map())
        self.assertEqual(saved["thesis"][0]["body"],"Agent version.\n")
        self.assertEqual(saved["thesis"][1]["body"],"Other GUI edit.\n")

    def test_native_profile_does_not_open_legacy_documents(self):
        legacy=self.root/"legacy.json"
        legacy.write_text('{"format":"paperediter","version":3}',encoding='utf-8')
        ident="a"*32
        for open_fn in (server.open_workspace,server.register_workspace,server.new_workspace):
            with self.assertRaisesRegex(ValueError,"PeTeX"):
                open_fn(str(legacy))
        with patch.object(server,"NATIVE_LOCAL_ONLY",True),patch.object(server,"registered_history_paths",return_value={ident:str(legacy)}):
            with self.assertRaisesRegex(ValueError,"PeTeX"):
                server.registered_document(ident,local=True)
            self.assertEqual(server.workspace_catalog()["files"],[])
            self.assertEqual(server.shared_ids(),set())
            self.assertEqual(server.replica_documents(),{})

    def test_native_memory_snapshot_without_source_write(self):
        entry=self.root/"memory-backup"/"main.tex"
        info=self.new_example(str(entry))
        doc=server.PACKAGE
        state=doc.state()
        original=copy.deepcopy(doc._native_base)
        state["thesis"][0]["body"]+="\n\nMemory-only recovery edit.\n"
        state["blocks"][0]["floatSize"]={"width":420,"height":240}
        code,ack=server.save(state)
        self.assertEqual(code,200)
        disk=doc._tex.text_map()
        doc._native_due=0
        with patch.object(doc._tex,"save",side_effect=OSError("test disk failure")):
            doc.scan()
            self.assertTrue(doc.state()["sourcePending"])
            self.assertEqual(doc.state()["sourceError"],"test disk failure")
            with patch.object(doc,"transaction",side_effect=AssertionError("snapshot must not flush")), patch.object(server,"STOPPING",False),server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
                worker=threading.Thread(target=http.serve_forever,daemon=True)
                worker.start()
                try:
                    def post(ident):
                        c=HTTPConnection("127.0.0.1",http.server_port,timeout=15)
                        try:
                            c.request("POST","/api/native-memory-snapshot",body="{}",headers={"Content-Type":"application/json","X-PaperEditer-Document":info["id"],"X-PaperEditer-Workspace":ident})
                            response=c.getresponse()
                            return response.status,json.loads(response.read())
                        finally:c.close()
                    self.assertEqual(post("0"*32)[0],403)
                    code,result=post(info["id"])
                    self.assertEqual(code,200,result)
                    path=Path(result["path"])
                    self.assertTrue(path.is_relative_to(self.root/"manual-recovery"/info["id"]))
                    self.assertEqual(path.read_bytes(),result["snapshotJson"].encode("utf-8"))
                    self.assertIsNone(result["backupError"])
                    self.assertTrue(result["filename"].endswith(".json"))
                    snapshot=json.loads(result["snapshotJson"])
                    self.assertEqual(snapshot["document"],doc._native_live)
                    self.assertEqual(snapshot["base"],original)
                    self.assertEqual(snapshot["revision"],ack["revision"])
                    self.assertEqual(snapshot["status"]["sourceError"],"test disk failure")
                    self.assertTrue(result["sourcePending"])
                    code,another=post(info["id"])
                    self.assertEqual(code,200)
                    self.assertNotEqual(another["path"],result["path"])
                    with patch("document.replace_bytes",side_effect=OSError("backup disk failure")):
                        code,failed=post(info["id"])
                    self.assertEqual(code,200)
                    self.assertIsNone(failed["path"])
                    self.assertEqual(failed["backupError"],"backup disk failure")
                    self.assertEqual(json.loads(failed["snapshotJson"])["document"],doc._native_live)
                finally:http.shutdown();worker.join(5)
        self.assertEqual(doc._tex.text_map(),disk)
        self.assertTrue(doc.state()["sourcePending"])
        self.assertEqual(doc.state()["sourceError"],"test disk failure")

    def test_native_export_flushes_resized_annotation(self):
        import export_jobs
        entry=self.root/"resized-note"/"main.tex"
        self.new_example(str(entry))
        doc=server.PACKAGE
        state=doc.state()
        ident=state["blocks"][0]["id"]
        size={"width":460,"height":280}
        state["blocks"][0]["floatSize"]=size
        code,ack=server.save(state)
        self.assertEqual(code,200)
        self.assertTrue(ack["sourcePending"])
        staging=self.root/"staged-note"
        export_jobs.stage_native_compile(doc,{"revision":ack["revision"]},staging)
        self.assertFalse(doc.state()["sourcePending"])
        self.assertIsNone(doc.state()["sourceError"])
        self.assertEqual(next(n for n in doc.read_doc()["blocks"] if n["id"]==ident)["floatSize"],size)
        self.assertIn(r"\PEfloatsize{460}{280}",(entry.parent/tex.annotation_path(ident)).read_text(encoding="utf-8"))
        self.assertFalse((staging/"annotations").exists())

    def test_gui_custom_template_project_identity_and_compile(self):
        import export_jobs
        from native_templates import template_root
        root=template_root()
        template=root/"article"
        entry=template/"main.tex"
        entry.write_bytes(entry.read_bytes().replace(b"\\begin{document}",b"% custom\n\\begin{document}"))
        style=template/"template"
        style.mkdir()
        (style/"paper.sty").write_bytes(b"% template style\n")
        with patch.object(server,"NATIVE_LOCAL_ONLY",True):
            self.assertIn("article",server.workspace_catalog()["nativeTemplates"])
            a=server.create_workspace(str(self.root/"copy-a"),template="article")
            b=server.create_workspace(str(self.root/"copy-b"),template="article")
        self.assertNotEqual(a.id,b.id)
        self.assertEqual(a.filename.read_bytes(),entry.read_bytes())
        self.assertEqual(b.filename.read_bytes(),entry.read_bytes())
        staging=self.root/"custom-staged"
        export_jobs.stage_native_compile(a,{"revision":a.state()["revision"]},staging)
        self.assertEqual((staging/"main.tex").read_bytes(),entry.read_bytes())
        self.assertEqual((staging/"template"/"paper.sty").read_bytes(),b"% template style\n")

    def test_legacy_book_compile_copies_source_without_injecting_bibliography(self):
        import export_jobs
        entry=self.root/"original-book"/"main.tex"
        create_document(entry,server.validate_document_state,server.example_content(),template="book")
        main=entry.read_text(encoding="utf-8").replace(tex.BOOK_PREAMBLE,tex.PREAMBLE,1).replace(tex.TEMPLATES["book"][2],tex.END)
        entry.write_bytes(main.encode("utf-8"))
        (entry.parent/"refs.bib").unlink()
        self.assertEqual(tex.project_template(main),"legacy-book")
        doc=Document(entry,server.validate_document_state)
        before=doc._tex.text_map()
        staging=self.root/"original-book-staged"
        with patch.object(export_jobs.latex_provider,"bibliography",side_effect=AssertionError("Compilation must not generate bibliography")):
            export_jobs.stage_native_compile(doc,{"revision":doc.state()["revision"]},staging)
        self.assertEqual((staging/"main.tex").read_bytes(),before["main.tex"])
        self.assertFalse((staging/"refs.bib").exists())
        self.assertEqual(doc._tex.text_map(),before)

    def test_export_preserves_native_table_pagination(self):
        import export_jobs
        entry=self.root/"table"/"main.tex"
        initial=server.example_content()
        node=initial["thesis"][0]
        create_document(entry,server.validate_document_state,initial,template="article")
        path=tex.section_paths(initial["thesis"])[node["id"]]
        section=entry.parent/path
        current=section.read_bytes()
        self.assertIn(rb"\endfirsthead",current)
        doc=Document(entry,server.validate_document_state)
        staging=self.root/"compiled"
        export_jobs.stage_native_compile(doc,{"revision":doc.state()["revision"]},staging)
        self.assertEqual((staging/path).read_bytes(),current)
        rendered=(staging/path).read_text(encoding="utf-8")
        self.assertIn(r"\endfirsthead",rendered)
        self.assertIn(r"续表~\thetable",rendered)
        self.assertEqual(section.read_bytes(),current)
        section.write_bytes(current.replace(rb"\endhead",rb"\par\endhead"))
        self.assertEqual(Document(entry,server.validate_document_state).state()["thesis"],doc.state()["thesis"])

    def test_article_template_and_native_compile_input(self):
        import export_jobs
        from tex_document import project_template,section_paths
        entry=self.root/"article"/"main.tex"
        initial=server.example_content()
        # Remove the example's unresolved citation for the compile fixture.
        for n in initial["thesis"]:n["body"]=n["body"].replace("[[cite:example2026]]","")
        doc=create_document(entry,server.validate_document_state,initial,template="article")
        self.assertEqual(project_template(entry.read_text(encoding="utf-8")),"article")
        self.assertTrue((entry.parent/"refs.bib").is_file())
        state=doc.state()
        self.assertTrue((entry.parent/section_paths(state["thesis"])[state["thesis"][0]["id"]]).read_text(encoding="utf-8").startswith(r"\section"))
        self.assertNotIn("templates",export_jobs.listing(doc.id,str(entry)))
        staging=self.root/"staged"
        export_jobs.stage_native_compile(doc,{"revision":state["revision"]},staging)
        self.assertEqual((staging/"main.tex").read_bytes(),entry.read_bytes())
        self.assertEqual((staging/"refs.bib").read_bytes(),(entry.parent/"refs.bib").read_bytes())
        self.assertEqual((staging/"figure-layout.tex").read_bytes(),(entry.parent/"figure-layout.tex").read_bytes())
        for n in state["thesis"]:
            p=section_paths(state["thesis"])[n["id"]]
            self.assertEqual((staging/p).read_bytes(),(entry.parent/p).read_bytes())
        first=doc.history.head()
        with doc.transaction(True) as saved:
            self.assertTrue(doc._tex.change_template(saved,"book"))
            doc.record(saved,"Change project template","migration")
        self.assertNotEqual(doc.history.head(),first)
        self.assertEqual(doc.history.item(first)["thesis"],doc.read_doc()["thesis"])
        self.assertEqual(project_template(entry.read_text(encoding="utf-8")),"book")


    def test_portable_project_without_private_files(self):
        import shutil
        import subprocess
        from tex_storage import RESOURCES,LOCAL
        entry=self.root/"origin"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content(),template="article")
        original=doc.state()
        self.assertFalse((entry.parent/RESOURCES).exists())
        copied=self.root/"copy"
        shutil.copytree(entry.parent,copied,ignore=shutil.ignore_patterns(".git",".pe-local","*.lock"))
        # Simulate an old project with a stale derived registry.
        (copied/RESOURCES).write_text("obsolete registry\n",encoding="utf-8")
        opened=Document(copied/"main.tex",server.validate_document_state)
        self.assertEqual(opened.state()["thesis"],original["thesis"])
        self.assertEqual(opened.asset(EXAMPLE_IMAGE),EXAMPLE_IMAGE_PATH.read_bytes())
        self.assertFalse((copied/RESOURCES).exists())
        first=opened.history.head()
        state=opened.state()
        state["thesis"][0]["body"]+="\n\nPortable edit.\n"
        self.assertEqual(opened.save(state)[0],200)
        self.assertNotEqual(opened.history.head(),first)
        clone=self.root/"clone"
        subprocess.run(["git","clone","--quiet",str(copied),str(clone)],check=True)
        self.assertFalse((clone/LOCAL).exists())
        cloned=Document(clone/"main.tex",server.validate_document_state)
        self.assertEqual(cloned.state()["thesis"],opened.state()["thesis"])
        self.assertEqual(cloned.asset(EXAMPLE_IMAGE),EXAMPLE_IMAGE_PATH.read_bytes())
        self.assertEqual(cloned.history.head(),opened.history.head(),cloned.history.run("diff","--stat",opened.history.head(),cloned.history.head()).decode())
        # A standard agent commit has no PE private sidecar.
        (clone/"refs.bib").write_text("@article{agent,title={Agent bibliography}}\n",encoding="utf-8")
        subprocess.run(["git","-C",str(clone),"add","refs.bib"],check=True)
        subprocess.run(["git","-C",str(clone),"-c","user.name=Agent","-c","user.email=agent@localhost","commit","-qm","Agent edit"],check=True)
        agent=cloned.history.head()
        self.assertFalse(cloned.history._private(agent).exists())
        self.assertEqual(cloned.history.item(agent)["thesis"],cloned.state()["thesis"])
        self.assertEqual(cloned.history.head(),agent)
        state=cloned.state()
        state["thesis"][0]["body"]+="\n\nAfter agent.\n"
        self.assertEqual(cloned.save(state)[0],200)
        self.assertNotEqual(cloned.history.head(),agent)
        self.assertEqual(cloned.history.item(agent)["thesis"],opened.state()["thesis"])
        # The agent can add an actual figure without an internal PE API.
        image=clone/"figures"/"agent-added.png"
        image.write_bytes(EXAMPLE_IMAGE_PATH.read_bytes())
        cloned.state()
        self.assertEqual(cloned.asset(image.name),image.read_bytes())
        self.assertIn("figures/agent-added.png",cloned.history.run("ls-tree","-r","--name-only",cloned.history.head()).decode())
        # Remove its registration by removing the file itself.
        image.unlink()
        cloned.state()
        self.assertNotIn(image.name,cloned.read_doc()["assets"])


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
        with self.assertRaisesRegex(ValueError,"Body must use LF text"):
            doc.save(state)
        self.assertEqual(history.head(),first)
        state["thesis"][0]["body"]=state["thesis"][0]["body"].replace("\r\n","\n")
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


    def test_native_commit_clock_overlaps_persistence_and_bounds_continuous_edits(self):
        import time
        doc=create_document(self.root/"commit-clock"/"main.tex",server.validate_document_state,server.example_content())
        doc.enable_native_buffer()
        history=doc.history
        original=history.head()
        start=time.monotonic()
        now=[start]
        def edit(text):
            state=doc.state()
            state["thesis"][0]["body"]+="\n\n"+text+".\n"
            self.assertEqual(doc.save(state,defer_history=True)[0],200)
        with patch("document.time",wraps=time) as clock:
            clock.monotonic.side_effect=lambda:now[0]
            edit("First")
            now[0]=start+0.7
            doc.scan()
            self.assertFalse(doc.native_status()["sourcePending"])
            self.assertEqual(history.head(),original)
            self.assertAlmostEqual(history.pending_retry_at,start+2)
            now[0]=start+1.2
            edit("Second")
            now[0]=start+1.9
            doc.scan()
            self.assertAlmostEqual(history.pending_retry_at,start+3.2)
            self.assertEqual(history.head(),original)
            self.assertFalse(doc.native_scan_due(start+3.19,start+100))
            self.assertTrue(doc.native_scan_due(start+3.21,start+100))
            now[0]=start+3.21
            doc.scan()
            committed=history.head()
            self.assertNotEqual(committed,original)
            self.assertIsNone(doc._history_first_edit)

            # A continuous session may not indefinitely postpone a commit.
            batch=start+10
            now[0]=batch
            edit("Continuous start")
            now[0]=batch+0.7
            doc.scan()
            for i in range(1,16):
                now[0]=batch+i*1.9
                edit("Continuous "+str(i))
            now[0]=batch+29.6
            doc.scan()
            self.assertEqual(history.head(),committed)
            self.assertAlmostEqual(history.pending_retry_at,batch+30)
            now[0]=batch+29.9
            edit("At deadline")
            self.assertGreater(doc._native_due,batch+30)
            now[0]=batch+30
            self.assertTrue(doc.native_scan_due(now[0],batch+100))
            doc.scan()
            self.assertFalse(doc.native_status()["sourcePending"])
            self.assertIsNone(history.pending_reason)
            self.assertNotEqual(history.head(),committed)
            self.assertIn("At deadline.",history.item(history.head())["thesis"][0]["body"])
            self.assertIsNone(doc._history_first_edit)

    def test_native_save_profiles_separate_acceptance_and_persistence(self):
        import time
        import io
        from contextlib import redirect_stdout
        from workspace import SAVE_TIMING
        doc=create_document(self.root/"profile-save"/"main.tex",server.validate_document_state,server.example_content())
        doc.enable_native_buffer()
        state=doc.state()
        secret="Private sample paragraph for timing."
        state["thesis"][0]["body"]+="\n\n"+secret+"\n"
        output=io.StringIO()
        with redirect_stdout(output):
            self.assertEqual(doc.save(state,defer_history=True)[0],200)
            self.assertTrue(doc.native_status()["sourcePending"])
            doc._native_due=time.monotonic()-.05
            doc.scan()
            self.assertFalse(doc.native_status()["sourcePending"])
        profiles=[json.loads(line.split("Native save profile: ",1)[1])
                  for line in output.getvalue().splitlines() if line.startswith("Native save profile: ")]
        self.assertEqual([p["kind"] for p in profiles],["accept","persist"])
        accept,persist=profiles
        self.assertEqual(accept["result"],"accepted")
        self.assertEqual(persist["result"],"persisted")
        self.assertEqual(accept["generation"],persist["target_generation"])
        self.assertGreaterEqual(persist["deadline_lateness_ms"],50)
        self.assertGreater(persist["managed_files"],0)
        self.assertGreater(persist["changed_files"],0)
        self.assertFalse(persist["source_pending"])
        for profile,required in ((accept,{"live_lock_wait","check_request","prepare_response"}),
                                 (persist,{"disk_lock_wait","read_source","reread_source",
                                           "plan_source_changes","encode_candidate","journal_prepare",
                                           "journal_apply","journal_commit_marker","journal_cleanup","publish_saved_status"})):
            self.assertTrue(required <= dict(profile["phases_ms"]).keys())
            self.assertAlmostEqual(sum(ms for _,ms in profile["phases_ms"]),profile["total_ms"],delta=.3)
        self.assertNotIn(secret,output.getvalue())
        self.assertIsNone(SAVE_TIMING.get())

    def test_coalesced_browser_autosave(self):
        entry=self.root/"coalesced"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        h=doc.history
        first=h.head()
        for word in ("first autosave","second autosave","third autosave"):
            state=doc.state()
            state["thesis"][0]["body"]+="\n\n"+word+".\n"
            with patch.object(h,"append",side_effect=AssertionError("Foreground commit")):
                code,result=doc.save(state,defer_history=True)
                self.assertEqual(code,200)
                self.assertEqual(result["historyPending"],"queued")
                self.assertEqual(doc.state()["revision"],result["revision"])
            self.assertEqual(h.head(),first)
        h.pending_retry_at=0
        doc.scan()
        self.assertIsNone(h.pending_reason)
        self.assertEqual(doc.history_list()["total"],2)
        self.assertIn("third autosave",h.item(h.head())["thesis"][0]["body"])
        # A named version flushes a pending save before naming the head.
        state=doc.state()
        state["thesis"][0]["body"]+="\n\nNamed version.\n"
        self.assertEqual(doc.save(state,defer_history=True)[0],200)
        doc.tag(name="Milestone")
        self.assertIsNone(h.pending_reason)
        self.assertIn("Named version.",h.item(h.head())["thesis"][0]["body"])
        # A crash/reopen between file save and commit preserves the content.
        state=doc.state()
        state["thesis"][0]["body"]+="\n\nUncommitted but durable.\n"
        self.assertEqual(doc.save(state,defer_history=True)[0],200)
        reopened=Document(entry,server.validate_document_state)
        self.assertIn("Uncommitted but durable.",reopened.state()["thesis"][0]["body"])
        self.assertIn("Uncommitted but durable.",reopened.history.item(reopened.history.head())["thesis"][0]["body"])
        # The cache must not hide an external edit.
        path=tex.paths_by_id(reopened._tex.text_map())[state["thesis"][0]["id"]]
        target=entry.parent/path
        target.write_bytes(target.read_bytes()+b"\nExternal edit.\n")
        self.assertEqual(reopened.save(state,defer_history=True)[0],409)


    def test_browser_history_cache_never_flushes_and_validates_reachability(self):
        entry=self.root/"browser-cache"/"main.tex"
        create_document(entry,server.validate_document_state,server.example_content())
        info=server.open_workspace(str(entry))
        doc=server.PACKAGE;h=doc.history
        doc.scan()
        first=h.head()
        h.warm_browser_history(prewarm=True)
        with patch.object(h,"run",side_effect=AssertionError("cached list must not run Git")), patch.object(doc,"flush_native_history",side_effect=AssertionError("browser must not commit")):
            original=doc.browser_history_list()
            self.assertEqual(original["historyStatus"]["state"],"complete")
            self.assertEqual(original["items"][0]["id"],first)
            first_doc=doc.history_item(first)
            first_doc["thesis"][0]["body"]="Mutation must not leak."
            self.assertNotEqual(doc.history_item(first)["thesis"][0]["body"],first_doc["thesis"][0]["body"])
            state=doc.state();state["thesis"][0]["body"]+="\n\nPending browser edit.\n"
            self.assertEqual(server.save(state)[0],200)
            pending=doc.browser_history_list()
            self.assertEqual(pending["version"],original["version"])
            self.assertEqual(pending["historyStatus"]["state"],"pending")
            self.assertEqual(pending["items"],original["items"])
            self.assertTrue(doc.native_status()["sourcePending"])
        doc.flush_native_source()
        h.pending_retry_at=0;doc.scan()
        second=h.head();self.assertNotEqual(second,first)
        h.warm_browser_history(prewarm=True)
        new=doc.browser_history_list()
        self.assertNotEqual(new["version"],original["version"])
        self.assertEqual(new["items"][0]["id"],second)
        self.assertEqual(doc.browser_history_list(list_head=first)["items"],original["items"])
        h.tag(first,"Named")
        h.warm_browser_history()
        named=doc.browser_history_list()
        self.assertNotEqual(named["version"],new["version"])
        self.assertEqual(named["items"][1]["tag"]["name"],"Named")
        h.run("update-ref",h.ref,first,second)
        with self.assertRaisesRegex(ValueError,"Unknown native history commit"):
            doc.history_item(second)

    def test_browser_history_items_release_global_lock(self):
        entry=self.root/"parallel-history"/"main.tex"
        create_document(entry,server.validate_document_state,server.example_content())
        info=server.open_workspace(str(entry));doc=server.PACKAGE;h=doc.history
        first=h.head()
        state=doc.state();state["thesis"][0]["body"]+="\n\nSecond version.\n"
        self.assertEqual(server.save(state)[0],200)
        doc.flush_native_source()
        h.pending_retry_at=0;doc.scan()
        second=h.head();self.assertNotEqual(second,first)
        h._snapshot_cache.clear()
        barrier=threading.Barrier(2);original=h._snapshot
        def decode(oid):
            barrier.wait(timeout=10)
            return original(oid)
        results=[]
        with patch.object(h,"_snapshot",side_effect=decode), server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
            def get(oid):
                conn=HTTPConnection("127.0.0.1",http.server_port,timeout=20)
                try:
                    conn.request("GET","/api/history/item?workspace="+info["id"]+"&doc="+info["id"]+"&id="+oid)
                    response=conn.getresponse();results.append((oid,response.status));response.read()
                finally:conn.close()
            workers=[threading.Thread(target=get,args=(oid,)) for oid in (first,second)]
            try:
                for worker in workers:worker.start()
                for worker in workers:worker.join(22)
                self.assertEqual(dict(results),{first:200,second:200})
            finally:http.shutdown();thread.join(5)

    def test_history_view_reports_completeness(self):
        entry=self.root/"history-view"/"main.tex"
        create_document(entry,server.validate_document_state,server.example_content())
        server.open_workspace(str(entry))
        doc=server.PACKAGE;h=doc.history
        doc.scan();first=h.head();h.warm_browser_history()
        state=doc.state()
        state["thesis"][0]["body"]+="\n\nSaved before history view.\n"
        code,saved=doc.save(state,defer_history=True)
        self.assertEqual(code,200)
        self.assertEqual(saved["historyPending"],"queued")
        self.assertEqual(doc.browser_history_list()["items"][0]["id"],first)
        doc.flush_native_source()
        lock=h.path/"index.lock"
        lock.write_bytes(b"agent lock")
        try:
            h.pending_retry_at=0;doc.scan()
            result=doc.browser_history_list()
            self.assertEqual(result["historyStatus"],{"state":"pending","reason":"index-locked"})
            self.assertEqual(result["items"][0]["id"],first)
            self.assertEqual(doc.state()["revision"],saved["revision"])
            self.assertEqual(lock.read_bytes(),b"agent lock")
        finally:lock.unlink()
        with patch.object(h,"append",side_effect=RuntimeError("Git test failure")):
            h.pending_retry_at=0
            with self.assertRaisesRegex(RuntimeError,"Git test failure"):doc.scan()
            result=doc.browser_history_list()
            self.assertEqual(result["historyStatus"],{"state":"error","reason":"Git test failure"})
            self.assertEqual(result["items"][0]["id"],first)
        h.pending_retry_at=0;doc.scan();h.warm_browser_history()
        result=doc.browser_history_list()
        self.assertEqual(result["historyStatus"],{"state":"complete","reason":None})
        self.assertNotEqual(result["items"][0]["id"],first)
        self.assertEqual(doc.state()["revision"],saved["revision"])
        self.assertEqual(result["total"],2)

    def test_attachment_local_only(self):
        entry=self.root/"local-files"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        folder=entry.parent/"attachments"
        folder.mkdir()
        original=folder/("a"*64+".bin")
        original.write_bytes(b"local")
        self.assertEqual(subprocess.check_output(["git","-C",str(entry.parent),"status","--porcelain"]),b"")
        # A custom project ignore file may omit the default exclusion.
        ignore=entry.parent/".gitignore"
        ignore.write_bytes(ignore.read_bytes().replace(b"/attachments/\n",b""))
        state=doc.state()
        state["title"]="Changed title"
        self.assertEqual(doc.save(state,"edit","editor")[0],200)
        self.assertFalse(doc.history.worktree_dirty())
        self.assertFalse(any(path.startswith("attachments/") for path in doc.history._tree(doc.history.head())))
        self.assertEqual(original.read_bytes(),b"local")

    def test_incremental_git_agent_coordination(self):
        import subprocess
        entry=self.root/"shared-git"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        h=doc.history
        def git(*args):
            return subprocess.check_output(["git","-C",str(entry.parent),*args])
        first=h.head()
        # An Agent stages a file unrelated to PE's projection.
        extra=entry.parent/"agent-notes.txt"
        extra.write_text("agent work",encoding="utf-8")
        git("add",extra.name)
        index=h.path/"index"
        before=index.read_bytes()
        state=doc.state()
        state["thesis"][0]["body"]+="\n\nGUI edit while staged.\n"
        status,result=doc.save(state)
        self.assertEqual(status,200)
        self.assertEqual(result["historyPending"],"staged-changes")
        self.assertEqual(index.read_bytes(),before)
        self.assertEqual(h.head(),first)
        self.assertIn("GUI edit while staged.",doc.read_doc()["thesis"][0]["body"])
        # Agent's normal commit only contains their staged file.
        git("-c","user.name=Agent","-c","user.email=agent@localhost","commit","-qm","Agent stage")
        agent=h.head()
        self.assertNotEqual(first,agent)
        self.assertIn(extra.name,git("show","--pretty=format:","--name-only","HEAD").decode())
        self.assertNotIn("GUI edit while staged.",h.item(agent)["thesis"][0]["body"])
        h.pending_retry_at=0
        doc.state()
        self.assertIsNone(h.pending_reason)
        self.assertNotEqual(agent,h.head())
        self.assertEqual(git("rev-parse","HEAD^").decode().strip(),agent)
        self.assertIn("GUI edit while staged.",h.item(h.head())["thesis"][0]["body"])
        self.assertEqual(git("status","--porcelain"),b"")
        # Full-project history must retain auxiliary tracked files.
        self.assertEqual(git("show","HEAD:agent-notes.txt"),b"agent work")
        # A real Git lock must remain untouched; file saves still succeed.
        lock=h.path/"index.lock"
        lock.write_bytes(b"agent lock")
        try:
            state=doc.state()
            state["thesis"][0]["body"]+="\n\nSecond GUI edit.\n"
            status,result=doc.save(state)
            self.assertEqual(status,200)
            self.assertEqual(result["historyPending"],"index-locked")
            self.assertEqual(lock.read_bytes(),b"agent lock")
        finally:lock.unlink()
        h.pending_retry_at=0
        doc.state()
        self.assertIsNone(h.pending_reason)
        self.assertIn("Second GUI edit.",h.item(h.head())["thesis"][0]["body"])
        self.assertEqual(git("status","--porcelain"),b"")
        (entry.parent/"auxiliary.tex").write_text("Additional project source",encoding="utf-8")
        (entry.parent/".pe-local"/"private.txt").write_text("runtime",encoding="utf-8")
        (entry.parent/"main.pdf").write_bytes(b"test")
        # Simulate an in-progress Git operation. No commit may be made.
        merge=h.path/"MERGE_HEAD"
        before=h.head()
        merge.write_text(before+"\n",encoding="ascii")
        try:
            state=doc.state()
            state["thesis"][0]["body"]+="\n\nEdit during merge.\n"
            status,result=doc.save(state)
            self.assertEqual(status,200)
            self.assertEqual(result["historyPending"],"git-operation")
            self.assertEqual(h.head(),before)
        finally:merge.unlink()
        h.pending_retry_at=0
        doc.state()
        self.assertIsNone(h.pending_reason)
        self.assertEqual(git("show","HEAD:auxiliary.tex"),b"Additional project source")
        tracked=git("ls-tree","-r","--name-only","HEAD").decode()
        self.assertNotIn(".pe-local/private.txt",tracked)
        self.assertNotIn("main.pdf",tracked)



    def test_browser_open_defers_history_and_tracks_image_only_changes(self):
        entry=self.root/"fast-open"/"main.tex"
        original=create_document(entry,server.validate_document_state,server.example_content())
        first=original.history.head()
        image=entry.parent/"figures"/EXAMPLE_IMAGE
        image.write_bytes(image.read_bytes()+b"changed")
        with patch.object(server,"PUBLIC_DOCS",{}):
            with patch("tex_history.NativeHistory.append",side_effect=AssertionError("synchronous Git commit")):
                info=server.register_workspace(str(entry))
                doc=server.registered_document(info["id"],local=True)
                self.assertIs(doc,server.registered_document(info["id"],local=True))
                before=doc.state()
                self.assertEqual(doc.history.head(),first)
                self.assertNotIn("assetHashes",doc.read_doc())
            doc.scan()
            second=doc.history.head()
            self.assertNotEqual(first,second)
            self.assertNotEqual(doc.history.figure_tree(first),doc.history.figure_tree(second))
            self.assertIn(EXAMPLE_IMAGE,doc._native_asset_versions)
            self.assertEqual(doc.historical_asset(first,EXAMPLE_IMAGE),EXAMPLE_IMAGE_PATH.read_bytes())
            self.assertEqual(doc.historical_asset(second,EXAMPLE_IMAGE),image.read_bytes())
            self.assertEqual(before["revision"],doc.state()["revision"])
            with patch.object(doc.history,"append",side_effect=AssertionError("unchanged Git tree")):
                doc.scan()
            self.assertEqual(second,doc.history.head())

    def test_live_image_versions_independent_of_history(self):
        entry=self.root/"image-refresh"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        image=entry.parent/"figures"/EXAMPLE_IMAGE
        doc.scan()
        before=doc._native_asset_versions.copy()
        head=doc.history.head()
        with patch.object(doc,"flush_native_history",return_value=False):
            image.write_bytes(image.read_bytes()+b"changed")
            doc.scan()
            self.assertNotEqual(before[EXAMPLE_IMAGE],doc._native_asset_versions[EXAMPLE_IMAGE])
            self.assertEqual(head,doc.history.head())
            current=doc._native_asset_versions.copy()
            doc.scan()
            self.assertEqual(current,doc._native_asset_versions)

    @unittest.skipUnless(os.environ.get("PE_NATIVE_BROWSER_MODULES"),"Optional browser test needs installed node modules")
    def test_live_image_refresh_browser(self):
        entry=self.root/"image-browser"/"main.tex"
        info=self.new_example(str(entry))
        doc=server.PACKAGE
        state=doc.state()
        state["thesis"][0]["body"]=":::figure fig-live-refresh\nLive image\n\n![Demo](/assets/"+EXAMPLE_IMAGE+")\n:::\n"
        self.assertEqual(server.save(state)[0],200)
        doc.flush_native_source()
        doc.scan()
        doc.flush_native_history(doc._tex_doc,force=True)
        head=doc.history.head()
        image=entry.parent/"figures"/EXAMPLE_IMAGE
        script=Path(__file__).with_name("test_tex_browser.cjs")
        stop=threading.Event()
        def scan():
            while not stop.wait(.2):
                doc.scan()
        with patch.object(doc,"flush_native_history",return_value=False), patch.object(server,"NATIVE_LOCAL_ONLY",True), patch.object(server,"VENDOR_ROOT",Path(os.environ["PE_NATIVE_BROWSER_MODULES"]).resolve()), server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            scanner=threading.Thread(target=scan,daemon=True)
            thread.start();scanner.start()
            try:
                subprocess.run(["node",str(script),f"http://127.0.0.1:{http.server_port}",info["id"],"--image-refresh",str(image)],check=True,timeout=90)
            finally:
                stop.set();scanner.join(timeout=5);http.shutdown();thread.join(timeout=5)
        self.assertEqual(head,doc.history.head())

    @unittest.skipUnless(os.environ.get("PE_NATIVE_BROWSER_MODULES"),"Optional browser test needs installed node modules")
    def test_nonblocking_image_insertion_browser(self):
        entry=self.root/"nonblocking-image"/"main.tex"
        info=self.new_example(str(entry))
        script=Path(__file__).with_name("test_tex_browser.cjs")
        with patch.object(server,"VENDOR_ROOT",Path(os.environ["PE_NATIVE_BROWSER_MODULES"]).resolve()), server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True)
            thread.start()
            try:
                subprocess.run(["node",str(script),f"http://127.0.0.1:{http.server_port}",info["id"],"--nonblocking-image",str(EXAMPLE_IMAGE_PATH)],check=True,timeout=90)
            finally:
                http.shutdown();thread.join(timeout=5)
        doc=server.PACKAGE
        doc.flush_native_source()
        body=Document(entry,server.validate_document_state).state()["thesis"][0]["body"]
        names=re.findall(r"/assets/(upload-[0-9a-f]{32}\.png)",body)
        self.assertEqual(len(names),3)
        paths=[entry.parent/"figures"/name for name in names]
        self.assertEqual(sum(path.exists() for path in paths),2)
        originals=set((entry.parent/"figures").glob("upload-*.png"))-set(paths)
        self.assertEqual([path.read_bytes() for path in originals],[EXAMPLE_IMAGE_PATH.read_bytes()])
        from PIL import Image
        with Image.open(EXAMPLE_IMAGE_PATH) as source:
            expected=source.convert("RGBA").transpose(Image.Transpose.ROTATE_270)
        for path in paths:
            if path.exists():
                with Image.open(path) as image:
                    if image.size==expected.size:
                        self.assertEqual(image.convert("RGBA").tobytes(),expected.tobytes())
                        break
        else:self.fail("Rotated image missing from the saved TeX document")
        self.assertIn("Editing during upload.",body)

    def test_native_log_cache_reuses_head_and_reads_only_new_commits(self):
        from tex_history import NativeHistory
        entry=self.root/"cached-history"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        h=doc.history
        rows=h.visible_rows()
        first=rows[0][0]
        while h.warm_history():pass
        resumed=NativeHistory(entry)
        with patch.object(resumed,"run",side_effect=AssertionError("unchanged history must not invoke Git")):
            self.assertEqual(rows,resumed.visible_rows())
            self.assertFalse(resumed.warm_history())
        state=doc.state();state["thesis"][0]["body"]+="\n\nNew cached version."
        self.assertEqual(doc.save(state)[0],200)
        second=h.head()
        with patch.object(resumed,"run",wraps=resumed.run) as run:
            updated=resumed.visible_rows()
            self.assertEqual(updated[0][0],second)
            self.assertEqual(updated[1:],rows)
            self.assertEqual(run.call_count,1)
            self.assertIn(first+".."+second,run.call_args.args)
        self.assertEqual(NativeHistory(entry).visible_rows(),updated)
        self.assertEqual(h.figure_tree(first),h.figure_tree(second))

    def test_invalid_history_preserves_adjacent_changes_and_stops_git_reads(self):
        from tex_history import NativeHistory
        entry=self.root/"index-gap"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        h=doc.history
        first=h.head()
        owner=doc.state()["thesis"][0]["id"]
        chapter=entry.parent/tex.paths_by_id(doc._tex.text_map())[owner]
        original=chapter.read_bytes()
        invalid=re.sub(rb"\\label\{[^}]+\}",b"",original,count=1)
        self.assertNotEqual(original,invalid)
        def commit(source,message):
            chapter.write_bytes(source)
            h.run("--work-tree="+str(entry.parent),"-C",str(entry.parent),"add",chapter.relative_to(entry.parent).as_posix())
            tree=h.run("write-tree").decode().strip()
            parent=h.head()
            oid=h.run("commit-tree",tree,"-p",parent,data=message.encode()).decode().strip()
            h.run("update-ref",h.ref,oid,parent)
            return oid
        bad=commit(invalid,"Missing label")
        repair=commit(original,"Repair")
        changed=commit(original+b"\nNew paragraph.\n","Edit")
        latest=commit(original,"Edit again")
        rows=h.visible_rows()
        with self.assertRaisesRegex(ValueError,"stable label"):
            h.warm_history()
        self.assertEqual(set(h.load_node_index()),{first,changed,latest})
        self.assertIn(owner,h.load_node_index()[changed])
        self.assertIn(owner,h.load_node_index()[latest])
        self.assertEqual(NativeHistory(entry).load_node_index(),h.load_node_index())
        with patch.object(h,"run",side_effect=AssertionError("idle index retried Git")):
            for _ in range(5):
                self.assertFalse(h.warm_history())
            with self.assertRaisesRegex(ValueError,"stable label"):
                h.list(object_id=owner,node_scope=True)
        self.assertEqual([e["id"] for e in h.browser_list(0,10)["items"]],[r[0] for r in rows])
        with self.assertRaisesRegex(ValueError,"stable label"):
            h.item(bad)
        self.assertEqual(h.head(),latest)
        self.assertEqual(chapter.read_bytes(),original)
        newer=commit(original,"No content change")
        with patch.object(h,"_snapshot",wraps=h._snapshot) as snapshot:
            self.assertFalse(h.warm_history())
            self.assertEqual([c.args[0] for c in snapshot.call_args_list],[newer])
        self.assertEqual(h.load_node_index()[newer],[])
        self.assertNotIn(repair,h.load_node_index())
        self.assertNotIn(bad,h.load_node_index())

    def test_history_retry_resumes_after_io_error_and_skips_only_invalid_pairs(self):
        from document import History
        from tex_history import NativeHistory
        entry=self.root/"index-io"/"main.tex"
        h=create_document(entry,server.validate_document_state,server.example_content()).history
        ids=[f"{i:040x}" for i in range(24)]
        rows=[(oid,) for oid in ids]
        seen=[]
        def read(oid):
            seen.append(oid)
            if oid==ids[4] and seen.count(oid)==1:
                raise OSError("temporary read failure")
            if oid in (ids[19],ids[20]):
                raise ValueError("invalid section")
            return {"thesis":[{"id":"example","body":oid}],"blocks":[]}
        with patch.object(h,"visible_rows",return_value=rows),patch.object(h,"_snapshot",side_effect=read):
            with self.assertRaisesRegex(OSError,"temporary read failure"):
                h.warm_history()
            self.assertEqual(set(NativeHistory(entry).load_node_index()),set(ids[:3]))
            with self.assertRaisesRegex(ValueError,"invalid section"):
                h.warm_history()
            with self.assertRaisesRegex(ValueError,"invalid section"):
                h.warm_history()
            self.assertEqual(set(h.load_node_index()),set(ids)-set(ids[18:21]))
            self.assertEqual(seen[:6],ids[:5]+[ids[3]])
            self.assertEqual(seen.count(ids[4]),2)
            self.assertFalse(h.warm_history())
            self.assertEqual(seen.count(ids[19]),1)
            self.assertEqual(seen.count(ids[20]),1)
            with self.assertRaisesRegex(ValueError,"invalid section"):
                h.node_history(rows,"example",partial=True)
            with self.assertRaisesRegex(ValueError,"invalid section"):
                History.annotation_order(h,["unknown"])

    def test_native_annotation_order_independent_of_invalid_chapter_history(self):
        entry=self.root/"note-history"/"main.tex"
        info=self.new_example(str(entry))
        doc=server.PACKAGE
        h=doc.history
        for ident in ("sort-first","sort-second"):
            self.assertEqual(doc.edit([dict(op="create",space="blocks",id=ident,body=ident)],doc.state()["revision"])[0],200)
        def commit(message):
            subprocess.run(["git","-C",str(entry.parent),"add","-A"],check=True)
            subprocess.run(["git","-C",str(entry.parent),"-c","user.name=Agent","-c","user.email=agent@localhost","commit","-qm",message],check=True)
        chapter=entry.parent/tex.paths_by_id(doc._tex.text_map())[doc.state()["thesis"][0]["id"]]
        valid=chapter.read_bytes()
        invalid=re.sub(rb"\\label\{[^}]+\}",b"",valid,count=1)
        self.assertNotEqual(valid,invalid)
        chapter.write_bytes(invalid)
        commit("Invalid old chapter")
        chapter.write_bytes(valid)
        commit("Repair chapter")
        h.warm_browser_history(prewarm=True)
        with self.assertRaisesRegex(ValueError,"stable label"):
            h.warm_history()
        with patch.object(h,"run",side_effect=AssertionError("invalid preview retried Git")):
            for _ in range(3):
                h.warm_browser_history(prewarm=True)
                self.assertFalse(h.warm_history())
        expected={"ids":["sort-second","sort-first"],"indexing":False}
        with patch.object(h,"_snapshot",side_effect=AssertionError("No chapter decoding")):
            self.assertEqual(h.annotation_order(["sort-first","sort-second","unknown"]),expected)
            with patch.object(h,"run",side_effect=AssertionError("Cache should be reused")):
                self.assertEqual(h.annotation_order(["sort-first","sort-second"]),expected)
        self.assertEqual(doc.edit([dict(op="update",id="sort-first",body="Updated")],doc.state()["revision"])[0],200)
        other=sorted(n["id"] for n in doc.state()["blocks"] if n["id"] not in ("sort-first","sort-second"))
        expected={"ids":["sort-first","sort-second",*other],"indexing":False}
        with server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            th=threading.Thread(target=http.serve_forever,daemon=True);th.start()
            c=HTTPConnection("127.0.0.1",http.server_port,timeout=15)
            try:
                c.request("GET","/api/annotation-order?workspace="+info["id"]+"&doc="+info["id"])
                response=c.getresponse()
                self.assertEqual(response.status,200)
                self.assertEqual(json.loads(response.read()),expected)
            finally:c.close();http.shutdown();th.join(timeout=5)

    def test_native_source_only_restore(self):
        entry=self.root/"native-restore"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content(),template="article")
        state=doc.state()
        state["thesis"][0]["body"]+="\n\nNative Git difference.\n"
        state["thesis"][1]["body"]+="\n\nOther chapter difference.\n"
        self.assertEqual(doc.save(state)[0],200)
        second=doc.history.head()
        # Source-only bibliography edits must be recorded even if the
        # editor projection has the same revision.
        with doc.transaction(True) as saved:
            (entry.parent/"refs.bib").write_text("@article{native, title={Native reference}}\n",encoding="utf-8")
            doc.record(saved,"Bibliography edit","external")
        third=doc.history.head()
        self.assertNotEqual(third,second)
        self.assertIn(b"Native reference",doc.history.run("show",third+":refs.bib"))
        # Whole-project restore includes source-only changes, not merely
        # the editor projection.
        self.assertEqual(doc.restore(second,doc.state()["revision"])[0],200)
        self.assertNotIn("Native reference",(entry.parent/"refs.bib").read_text(encoding="utf-8"))
        self.assertNotEqual(doc.history.head(),third)
        self.assertEqual(doc.history.run("diff",second,doc.history.head(),"--"),b"")
        with doc.transaction(True) as saved:
            self.assertTrue(doc._tex.change_template(saved,"book"))
            doc.record(saved,"Book template","migration")
        self.assertTrue((entry).read_text(encoding="utf-8").startswith(tex.BOOK_PREAMBLE))
        self.assertEqual(doc.restore(second,doc.state()["revision"])[0],200)
        self.assertEqual(tex.project_template(entry.read_text(encoding="utf-8")),"article")



    def test_stable_layout_moves_and_history(self):
        entry=self.root/"outline"/"main.tex"
        doc=create_document(entry,server.validate_document_state)
        original=doc.state()
        nodes=[
            dict(op="create",id="abstract",title="\u6458\u8981",numbered=False,body="Abstract."),
            dict(op="create",id="one",title="\u7eea\u8bba",body="Intro."),
            dict(op="create",id="two",title="\u5b9e\u9a8c\u65b9\u6cd5",body="Methods."),
            dict(op="create",id="child",parent="two",title="\u6d4b\u91cf\u65b9\u6cd5",body="Text [[embed:note]]anchor[[endembed:note]]."),
            dict(op="create",id="note",space="blocks",body="Note."),
            dict(op="create",id="unnumbered",parent="two",title="Other",numbered=False,body="Other."),
            dict(op="create",id="descendant",parent="unnumbered",title="Child",body="Child."),
        ]
        self.assertEqual(doc.edit(nodes,original["revision"])[0],200)
        initial=doc.state()
        first=doc.history.head()
        before=doc._tex.text_map()
        paths=tex.paths_by_id(before)
        self.assertEqual(paths,{n["id"]:tex.section_path(n["id"]) for n in initial["thesis"]})
        self.assertFalse(any(b"\\PEsectionfield{order}" in v for k,v in before.items() if k.startswith("metadata/sec-")))
        self.assertEqual(doc.edit([dict(op="update",id="two",title="Renamed"),
                                  dict(op="move",id="one",parent="two",after="child")],
                                 initial["revision"])[0],200)
        after=doc._tex.text_map()
        updated=tex.paths_by_id(after)
        self.assertEqual(updated,paths)
        self.assertEqual({k for k in before.keys()|after.keys() if before.get(k)!=after.get(k)},
                         {"main.tex",paths["one"],paths["two"]})
        self.assertEqual(doc.history.item(first)["thesis"],initial["thesis"])
        self.assertEqual(doc.restore(first,doc.state()["revision"])[0],200)
        self.assertEqual(tex.paths_by_id(doc._tex.text_map()),paths)
        self.assertEqual(doc.state()["blocks"],initial["blocks"])
        # A legacy layout and its history remain readable; explicit upgrade
        # changes paths only, preserving the exact editor projection.
        with doc.transaction(True) as saved:
            legacy=doc._tex.encode(saved,layout="numbered")
            current=doc._tex.text_map()
            changes={n:legacy.get(n) for n in set(current)|set(legacy) if current.get(n)!=legacy.get(n)}
            doc._tex.commit(changes,{n:current.get(n) for n in changes})
            doc.record(saved,"Legacy path fixture","migration")
            old_head=doc.history.head()
            self.assertTrue(doc._tex.normalize_layout(saved))
            doc.record(saved,"Normalize paths","migration")
        self.assertEqual(doc.history.item(old_head),doc.read_doc())
        self.assertEqual(tex.paths_by_id(doc._tex.text_map()),paths)


    def test_batched_journal_durable_writes_and_rollback(self):
        import tex_storage
        import zipfile
        entry=self.root/"journal"/"main.tex"
        store=TexStorage(entry)
        a,b="metadata/a.tex","metadata/b.tex"
        x,y=store.path(a),store.path(b)
        replace_bytes(x,b"old-a")
        replace_bytes(y,b"old-b")
        before={a:b"old-a",b:b"old-b"}
        after={a:b"new-a",b:b"new-b"}
        with patch.object(os,"fsync",wraps=os.fsync) as flush:
            store.commit(after,before)
            self.assertEqual(flush.call_count,4)
        self.assertFalse(store.pending.exists())
        self.assertEqual((x.read_bytes(),y.read_bytes()),(b"new-a",b"new-b"))
        # Leave the real new journal published with a partial application.
        with patch.object(tex_storage,"replace_bytes",side_effect=lambda path,data:
                (_ for _ in ()).throw(OSError("interrupted")) if path==y else replace_bytes(path,data)), \
                patch.object(store,"recover",return_value=None):
            with self.assertRaises(OSError):
                store.commit(before,after)
        self.assertEqual((x.read_bytes(),y.read_bytes()),(b"old-a",b"new-b"))
        with zipfile.ZipFile(store.pending/"rollback.zip") as journal:
            self.assertEqual(journal.read("0.old"),b"new-a")
            self.assertEqual(journal.read("1.old"),b"new-b")
        # An external edit must never be overwritten by recovery.
        replace_bytes(y,b"external")
        with self.assertRaisesRegex(RuntimeError,"External edit"):
            store.recover()
        self.assertEqual(y.read_bytes(),b"external")
        self.assertTrue(store.pending.exists())
        replace_bytes(y,b"new-b")
        store.recover()
        self.assertEqual((x.read_bytes(),y.read_bytes()),(b"new-a",b"new-b"))
        self.assertFalse(store.pending.exists())
        # A completed save whose cleanup was interrupted must not roll back.
        with patch.object(store,"_discard",side_effect=PermissionError):
            store.commit(before,after)
        self.assertTrue((store.pending/"committed").exists())
        store.recover()
        self.assertEqual((x.read_bytes(),y.read_bytes()),(b"old-a",b"old-b"))
        self.assertFalse(store.pending.exists())

    def test_rollback_and_external_edit(self):
        entry=self.root/"native"/"main.tex"
        doc=create_document(entry,server.validate_document_state,server.example_content())
        store=doc._tex
        before=store.text_map()
        owner=doc.state()["thesis"][0]["id"]
        path=tex.paths_by_id(before)[owner]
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
        self.assertEqual(before[tex.paths_by_id(before)["ch"]],doc._tex.text_map()[tex.paths_by_id(before)["ch"]])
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
