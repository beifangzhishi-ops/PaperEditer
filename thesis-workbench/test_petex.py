import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.request import urlopen, Request
from urllib.error import HTTPError

import petex
import tex_document as tex
import tex_snapshot as snapshot
from tex_storage import TexStorage, RESOURCE_VIEW


class PeTeXCommandTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        env = patch.dict(os.environ, {'PAPEREDITER_USER_DIR': str(self.root/'profile')})
        env.start(); self.addCleanup(env.stop)
        self.entry = self.root / 'main.tex'
        self.section = dict(id='sec:method', title='Method', level=1, parent=None, order=0, file='thesis/sec-method.md',
                            body='Text [[embed:note]]here[[endembed:note]].\n')
        doc = dict(format='paperediter', version=3, id='a'*32, title='Example',
                   thesis=[self.section], blocks=[dict(id='note', parent=None, order=0, level=1,
                   body='Check 4.81%.\n', file='blocks/note.md', annotation=dict(owner='sec:method'))], trash=[],
                   originalLabels={}, importReport={}, assets={}, sources={}, uploadDirectory=str(self.root/'uploads'))
        for name, raw in TexStorage(self.entry, template='article').encode(doc).items():
            if name == RESOURCE_VIEW:continue
            path = self.root/name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(raw)

    def files(self):
        return {p.relative_to(self.root):p.read_bytes() for p in self.root.rglob('*')
                if p.is_file() and not p.is_relative_to(self.root/'profile')}

    def test_rules_exact_authoring_file(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(petex.main(['rules']), 0)
        self.assertTrue(out.getvalue().startswith(petex.RULES.read_text(encoding='utf-8').rstrip()+'\n\n'))
        self.assertIn(petex.DEFAULT_AI_RULES, out.getvalue())
        self.assertNotIn('PAPEREDITER_NATIVE_LOCAL_ONLY', out.getvalue())
        self.assertFalse(petex.ai_rules_path().exists())

    def test_user_template_discovery_and_copy(self):
        from native_templates import template_root, list_templates, create_from_template
        from server import validate_document_state
        import shutil
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(petex.main(['template']), 0)
        root = template_root()
        self.assertEqual(out.getvalue().strip(), str(root))
        self.assertEqual(list_templates(), ['article', 'book'])
        for name in list_templates():
            self.assertEqual(petex.check(root/name/'main.tex'), [])
        custom = root/'custom'
        shutil.copytree(root/'article', custom)
        main = custom/'main.tex'
        source = main.read_bytes().replace(b'\\begin{document}', b'% custom preamble\n\\begin{document}').replace(b'\\printbibliography', b'% custom suffix\n\\printbibliography')
        main.write_bytes(source)
        layout = custom/'figure-layout.tex'
        layout.write_bytes(layout.read_bytes()+b'\n% custom layout\n')
        styles = custom/'template'
        styles.mkdir()
        (styles/'paper.sty').write_bytes(b'% local style\n')
        self.assertEqual(petex.check(main), [])
        a = create_from_template(self.root/'copy-a', 'custom', validate_document_state)
        b = create_from_template(self.root/'copy-b', 'custom', validate_document_state)
        self.assertEqual(a.read_bytes(), source)
        self.assertEqual(b.read_bytes(), source)
        self.assertFalse((a.parent/'.git').exists())
        self.assertEqual((a.parent/'figure-layout.tex').read_bytes(), layout.read_bytes())
        self.assertEqual((a.parent/'template'/'paper.sty').read_bytes(), b'% local style\n')
        store = TexStorage(a)
        old, data = store.read()
        import copy
        new = copy.deepcopy(old)
        new['title'] = 'Changed'
        new['thesis'] = [dict(id='sec-test', title='Methods', level=1, parent=None,
                              order=0, file='thesis/sec-test.md', body='Text.\n', numbered=True)]
        store.save(new, old, data)
        self.assertIn(b'% custom preamble', a.read_bytes())
        self.assertIn(b'% custom suffix', a.read_bytes())
        self.assertIn(b'\\input{sections/sec-sec-test.tex}', a.read_bytes())
        self.assertEqual(petex.check(a), [])
        self.assertEqual(b.read_bytes(), source)
        main.write_bytes(source+b'% later edit\n')
        self.assertNotEqual(main.read_bytes(), b.read_bytes())
        self.assertEqual(template_root(), root)
        self.assertEqual(main.read_bytes(), source+b'% later edit\n')

    def test_outline_reads_only_headers_and_matches_editor_numbering(self):
        store = TexStorage(self.entry)
        old, data = store.read()
        import copy
        new = copy.deepcopy(old)
        for ident, parent, level, numbered in (
            ("unnumbered", None, 1, False),
            ("hidden-child", "unnumbered", 2, True),
            ("next", None, 1, True),
            ("child", "next", 2, True),
            ("hidden", "next", 2, False),
            ("child-two", "next", 2, True),
        ):
            new["thesis"].append(dict(id=ident,title=ident,parent=parent,level=level,
                numbered=numbered,order=len(new["thesis"]),body="Text.\n",
                file=f"thesis/{ident}.md"))
        store.save(new,old,data)
        before = self.files()
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(petex.main(["outline",str(self.entry),"--json"]),0)
        rows=json.loads(out.getvalue())
        self.assertEqual([r["number"] for r in rows],["1",None,None,"2","2.1",None,"2.2"])
        self.assertEqual(rows[-1]["path"],tex.section_path("child-two"))
        self.assertEqual(rows[-1]["parent"],"next")
        self.assertEqual(self.files(),before)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(petex.main(["outline",str(self.entry)]),0)
        self.assertIn("2.2\tchild-two\tsections/sec-child-two.tex",out.getvalue())

    def test_invalid_user_template_rejected_before_creation(self):
        from native_templates import template_root, create_from_template
        from server import validate_document_state
        root = template_root()
        entry = root/'book'/'main.tex'
        entry.write_bytes(entry.read_bytes().replace(b'% PE-end-body', b'% broken marker'))
        self.assertTrue(petex.check(entry))
        target = self.root/'invalid-copy'
        with self.assertRaises(ValueError):
            create_from_template(target, 'book', validate_document_state)
        self.assertFalse(target.exists())
        with self.assertRaises(ValueError):
            create_from_template(target, '../book', validate_document_state)

    def test_empty_arguments_start_service(self):
        import local_runtime
        out = io.StringIO()
        with patch.object(local_runtime, 'discover', return_value=None), \
                patch.object(local_runtime, 'launch', return_value='http://127.0.0.1:12345') as launch, \
                patch.dict(os.environ), contextlib.redirect_stdout(out):
            self.assertEqual(petex.main([]), 0)
            self.assertEqual(os.environ['PAPEREDITER_NATIVE_LOCAL_ONLY'], '1')
            launch.assert_called_once_with(background=True)
        self.assertIn("sync", out.getvalue())
        self.assertIn('http://127.0.0.1:12345', out.getvalue())

    def test_empty_arguments_reuse_service(self):
        import local_runtime
        with patch.object(local_runtime, 'discover', return_value={'url':'http://127.0.0.1:12345'}), \
                patch.object(local_runtime, 'launch') as launch, contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(petex.main([]), 0)
            launch.assert_not_called()
        self.assertIn('http://127.0.0.1:12345', out.getvalue())

    def test_explicit_help_does_not_start_service(self):
        import local_runtime
        with patch.object(local_runtime, 'discover') as discover, patch.object(local_runtime, 'launch') as launch:
            with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as exc:
                petex.main(['--help'])
            self.assertEqual(exc.exception.code, 0)
            discover.assert_not_called()
            launch.assert_not_called()

    def test_empty_arguments_startup_failure(self):
        import local_runtime
        with patch.object(local_runtime, 'discover', return_value=None), \
                patch.object(local_runtime, 'launch', side_effect=RuntimeError('startup error')), \
                patch.dict(os.environ), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            self.assertEqual(petex.main([]), 1)
        self.assertIn('startup error', err.getvalue())
        self.assertIn('Logs:', err.getvalue())

    def test_sync_uses_management_api(self):
        import server
        import local_runtime
        versions = ["a" * 40, "b" * 40]
        key = "admin"
        ident = "a" * 32
        path = "sections/研究.tex"
        base = {"action":"review", "id":ident, "key":key, "side":"local"}
        rows = {"items":[{"document":ident, "key":key, "side":"local", "status":"conflict"}]}
        preview = {"status":"conflict", "versions":versions, "conflicts":[{"key":path,"base":"a","local":"b","remote":"c"}]}
        requests = []
        def manage(payload):
            requests.append(payload)
            if payload == {"action":"list"}: return rows
            if payload == base: return preview
            self.assertEqual(payload, {**base, "versions":versions, "choices":{path:"local"}})
            return {"status":"synced", "versions":versions}
        with server.WorkbenchServer(('127.0.0.1', 0), server.Handler) as http:
            thread = threading.Thread(target=http.serve_forever, daemon=True)
            thread.start()
            try:
                with patch.object(local_runtime, 'discover', return_value={'url':f'http://127.0.0.1:{http.server_port}'}), patch.object(server, 'manage_account_sync', side_effect=manage), patch.object(server.Handler, 'log_message'):
                    for args, expected in [(['sync'], rows), (['sync',ident,key,'--side','local'], preview),
                                           (['sync',ident,key,'--side','local','--versions',*versions,'--choice',path+'=local'], {'status':'synced','versions':versions})]:
                        out = io.StringIO()
                        with contextlib.redirect_stdout(out):
                            self.assertEqual(petex.main(args), 0)
                        self.assertEqual(json.loads(out.getvalue()), expected)
            finally:
                http.shutdown(); thread.join(timeout=5)
        self.assertEqual(len(requests), 3)

    def test_public_preview_and_filter(self):
        target=["sync","doc","account","--side","public"]
        with patch.object(petex,"sync_request") as request, contextlib.redirect_stdout(io.StringIO()):
            request.return_value={"status":"ready"}
            self.assertEqual(petex.main(target+["--preview","--versions","a","b","c","--choice","x=remote"]),0)
            self.assertEqual(request.call_args.args[0]["versions"],["a","b","c"])
            self.assertTrue(request.call_args.args[0]["previewOnly"])
            request.return_value={"items":[dict(document="doc",key="account",side="public",status="conflict")]}
            self.assertEqual(petex.main(target+["--conflicts"]),0)

    def test_project_sync_requires_success(self):
        for status in ("synced","waiting","conflict"):
            with patch.object(petex,"sync_request",return_value={"status":status}) as request, contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(petex.main(["sync","--project",str(self.root)]),int(status!="synced"))
                request.assert_called_once_with({"action":"project","entry":str(self.entry)})

    def test_sync_requires_exact_versions_and_choices(self):
        target = ['sync','document','account','--side','local']
        with patch.object(petex, 'sync_request') as request, contextlib.redirect_stderr(io.StringIO()):
            for args in (target+['--choice','file=local'], target+['--versions','a','b'],
                         target+['--versions','a','b','--choice','file=other'],
                         target+['--versions','a','b','--choice','file=local','--choice','file=remote']):
                with self.assertRaises(SystemExit) as exc:
                    petex.main(args)
                self.assertEqual(exc.exception.code, 2)
            request.assert_not_called()
            request.return_value = {'status':'waiting', 'versions':['c','d']}
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(petex.main(target+['--versions','a','b','--choice','file=local']), 1)
            self.assertEqual(json.loads(out.getvalue())['status'], 'waiting')

    def test_virtual_path_checks_batch_normal_paths_and_reject_escape(self):
        import server
        data=self.root/"virtual"
        (data/"thesis").mkdir(parents=True)
        (data/"blocks").mkdir()
        (data/"thesis"/"existing.md").write_text("test",encoding="utf-8")
        paths={"thesis":["thesis/existing.md","thesis/missing.md","thesis/sec:methods.md","thesis/CON.md"],"blocks":["blocks/note.md"]}
        with patch.object(Path,"resolve",side_effect=AssertionError("Per-file resolve")):
            for space,names in paths.items():server.validate_virtual_paths(names,space)
        with self.assertRaises(ValueError):server.validate_virtual_paths(["thesis/../escape.md"],"thesis")
        with self.assertRaises(ValueError):server.validate_virtual_paths(["thesis/existing.md"]*2,"thesis")

    def test_rule_api_and_cli_use_same_profile(self):
        import server
        with patch.object(server, 'NATIVE_LOCAL_ONLY', True), server.WorkbenchServer(('127.0.0.1', 0), server.Handler) as http:
            thread = threading.Thread(target=http.serve_forever, daemon=True)
            thread.start()
            url = 'http://127.0.0.1:'+str(http.server_port)+'/api/settings/ai-rules'
            try:
                with urlopen(url, timeout=10) as response:
                    self.assertEqual(json.load(response)['rules'], petex.DEFAULT_AI_RULES)
                self.assertFalse(petex.ai_rules_path().exists())
                value = '自定义测试规则：保留符号。'
                def save(payload):
                    return urlopen(Request(url, data=json.dumps(payload).encode(), headers={'Content-Type':'application/json'}), timeout=10)
                with save({'rules':value}) as response:
                    self.assertEqual(json.load(response)['rules'], value)
                result = subprocess.check_output([sys.executable, '-X', 'utf8', '-B', str(Path(petex.__file__)), 'rules'], encoding='utf-8')
                self.assertIn(value, result)
                self.assertNotIn(petex.DEFAULT_AI_RULES, result)
                for invalid in ({'rules':1}, {'rules':'x'*32769}, {'rules':'ok','extra':True}):
                    with self.assertRaises(HTTPError) as err: save(invalid)
                    self.assertIn(err.exception.code, (400, 409))
                self.assertEqual(petex.ai_rules()['rules'], value)
                with save({'rules':''}): pass
                self.assertEqual(petex.ai_rules()['rules'], '')
                with save({'rules':petex.DEFAULT_AI_RULES}): pass
                self.assertEqual(petex.ai_rules()['rules'], petex.DEFAULT_AI_RULES)
                with patch.object(server, 'NATIVE_LOCAL_ONLY', False):
                    with self.assertRaises(HTTPError) as err: urlopen(url, timeout=10)
                    self.assertEqual(err.exception.code, 404)
                    with self.assertRaises(HTTPError) as err: save({'rules':value})
                    self.assertEqual(err.exception.code, 404)
            finally:
                http.shutdown(); thread.join(timeout=5)

    @unittest.skipUnless(os.environ.get('PE_NATIVE_BROWSER_MODULES'), 'Optional browser test needs installed node modules')
    def test_ai_rules_browser(self):
        import server
        with patch.object(server, 'NATIVE_LOCAL_ONLY', True), patch.object(server, 'CONFIG', self.root/'profile'/'settings.json'), patch.object(server, 'PACKAGE', None), patch.object(server, 'WORKSPACE_ERROR', None), patch.object(server, 'VENDOR_ROOT', Path(os.environ['PE_NATIVE_BROWSER_MODULES']).resolve()), server.WorkbenchServer(('127.0.0.1', 0), server.Handler) as http:
            thread = threading.Thread(target=http.serve_forever, daemon=True)
            thread.start()
            try:
                subprocess.run(['node', str(Path(__file__).with_name('test_tex_browser.cjs')), f'http://127.0.0.1:{http.server_port}', '--ai-rules-only'], check=True, timeout=65)
                self.assertEqual(petex.ai_rules_path().read_text(encoding='utf-8'), petex.DEFAULT_AI_RULES)
            finally:
                http.shutdown(); thread.join(timeout=5)

    def test_check_is_read_only_and_discovers_resources(self):
        self.assertFalse((self.root/'metadata/resources.tex').exists())
        # A stale legacy registry must not affect the read-only check.
        legacy=self.root/'metadata/resources.tex'
        legacy.write_bytes(b"obsolete registry\n")
        before = self.files()
        self.assertEqual(petex.check(self.entry), [])
        self.assertEqual(self.files(), before)
        self.assertFalse((self.root/'.git').exists())

    def test_check_referenced_figure_uses_actual_file(self):
        section=self.root/tex.section_paths([self.section])['sec:method']
        node={**self.section, "body": self.section["body"]+"\n:::figure fig\nCaption\n\n![Image](/assets/demo.png)\n:::\n"}
        section.write_bytes(tex.encode_section(node, tex.native_headings(self.entry.read_text(encoding="utf-8"))).encode("utf-8"))
        self.assertTrue(any("Missing figure file: demo.png" in error[2] for error in petex.check(self.entry)))
        figures=self.root/"figures"
        figures.mkdir(exist_ok=True)
        (figures/"demo.png").write_bytes(b"image")
        self.assertEqual(petex.check(self.entry), [])
        self.assertFalse((self.root/"metadata/resources.tex").exists())

    def test_three_independent_errors_and_exit_status(self):
        section = self.root/tex.section_paths([self.section])['sec:method']
        section.write_bytes(section.read_bytes().replace(b'\n', b'\r\n'))
        meta = 'metadata/document.tex'
        (self.root/meta).unlink()
        note = self.root/'annotations/note-note.tex'
        note.write_bytes(note.read_bytes().replace(b'\\%', b'%'))
        before = self.files()
        errors = petex.check(self.entry)
        self.assertEqual(len(errors), 3, errors)
        self.assertTrue(any(n == meta and 'Missing' in msg for n, _, msg in errors))
        self.assertTrue(any(n == section.relative_to(self.root).as_posix() and line == 1 and 'LF' in msg for n, line, msg in errors))
        self.assertTrue(any(n == 'annotations/note-note.tex' and line is not None for n, line, _ in errors))
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(petex.main(['check', str(self.entry)]), 1)
        self.assertIn('FAIL: 3 error(s)', out.getvalue())
        self.assertEqual(self.files(), before)

    def test_source_first_paragraphs_and_direct_section(self):
        import copy
        import paragraphs
        section = self.root/tex.section_path("sec:method")
        section.write_bytes(section.read_bytes()+b"\n*sample*\n\nOld neighbour.\n")
        extra = tex.section_path("extra")
        (self.root/extra).write_bytes(b"\\section{Extra}\n\\label{extra}\nPlain TeX.\n")
        source = self.entry.read_bytes()
        old = b"\\input{"+tex.section_path("sec:method").encode()+b"}\n"
        self.entry.write_bytes(source.replace(old,old+b"\\input{"+extra.encode()+b"}\n"))
        self.assertEqual(petex.check(self.entry),[])
        self.assertEqual(petex.project_outline(self.entry)[-1]["id"], "extra")
        store=TexStorage(self.entry)
        doc,data=store.read()
        updated=copy.deepcopy(doc)
        updated["thesis"][0]["body"]=doc["thesis"][0]["body"].replace("Old neighbour.","New neighbour.")
        updated["paragraphs"]=paragraphs.rebuild(doc,updated)
        store.save(updated,doc,data)
        self.assertIn(b"*sample*",section.read_bytes())
        self.assertNotIn(b"\\emph{sample}",section.read_bytes())
        self.assertIn(b"New neighbour.",section.read_bytes())
        self.assertNotIn(b"PEparagraph",b"".join(p.read_bytes() for p in (self.root/"metadata").glob("*.tex")))
        self.assertFalse((self.root/snapshot.section_meta_path("extra")).exists())
        self.assertEqual(store.read()[0],updated)

    def test_reject_old_schema_without_migration(self):
        meta=self.root/"metadata/document.tex"
        meta.write_bytes(b"\\PEschema{paperediter}{3}\n")
        before=self.files()
        self.assertTrue(petex.check(self.entry))
        with self.assertRaisesRegex(ValueError,"PeTeX 1"):
            TexStorage(self.entry).read()
        self.assertEqual(self.files(),before)

    def test_source_links_and_identity_errors(self):
        section=self.root/tex.section_path("sec:method")
        raw=section.read_bytes()
        eq=b"\n\\begin{equation}\n\\label{same}\nx=1\n\\end{equation}\n"
        mark=b"% PE-paragraph: para-"+b"a"*32+b"\n"
        for fragment in (eq+eq, b"\\ref{absent}", b"\\PEanchor{missing}",mark+b"\n\nText.",mark+b"One.\n\n"+mark+b"Two."):
            with self.subTest(fragment=fragment):
                section.write_bytes(raw+b"\n"+fragment)
                self.assertTrue(petex.check(self.entry))

    def test_unpaired_end_anchor_is_rejected_by_shared_check(self):
        section = self.root/tex.section_paths([self.section])['sec:method']
        raw=section.read_bytes()
        marker=br"\PEanchor{note}"
        self.assertIn(marker,raw)
        section.write_bytes(raw.replace(marker,b'',1))
        errors=petex.check(self.entry)
        self.assertTrue(any('Invalid annotation end anchor' in msg for _,_,msg in errors),errors)

    def test_missing_source(self):
        (self.root/tex.section_paths([self.section])['sec:method']).unlink()
        self.assertTrue(petex.check(self.entry))

    def test_check_cache_shared_across_processes_and_invalidated_by_edits(self):
        self.assertEqual(petex.check(self.entry), [])
        self.assertTrue(petex._cache_file().is_file())
        with patch.object(petex, '_check_uncached', side_effect=AssertionError('cache miss')):
            self.assertEqual(petex.check(self.entry), [])
        # A distinct process must consume the same successful result.
        script = ("import petex,sys; "
                  "petex._check_uncached=lambda *a: (_ for _ in ()).throw(AssertionError('cache miss')); "
                  "assert petex.check(sys.argv[1]) == []")
        subprocess.run([sys.executable, '-c', script, str(self.entry)], check=True,
                       cwd=Path(__file__).parent)
        section = self.root/tex.section_paths([self.section])['sec:method']
        raw = section.read_bytes()
        section.write_bytes(raw.replace(b'\n', b'\r\n'))
        self.assertTrue(petex.check(self.entry))
        section.write_bytes(raw)
        with patch.object(petex, '_check_uncached', side_effect=AssertionError('cache miss')):
            self.assertEqual(petex.check(self.entry), [])
        pending = TexStorage(self.entry).pending
        pending.mkdir(parents=True)
        self.assertTrue(petex.check(self.entry))

    def test_check_cache_resource_inventory_and_validator_change(self):
        self.assertEqual(petex.check(self.entry), [])
        figures = self.root/'figures'
        figures.mkdir(exist_ok=True)
        (figures/'new.png').write_bytes(b'image')
        with patch.object(petex, '_check_uncached', wraps=petex._check_uncached) as actual:
            self.assertEqual(petex.check(self.entry), [])
            actual.assert_called_once()
        with patch.object(petex, '_validator_fingerprint', return_value='changed-validator'), \
                patch.object(petex, '_check_uncached', wraps=petex._check_uncached) as actual:
            self.assertEqual(petex.check(self.entry), [])
            actual.assert_called_once()

    def test_check_cache_failure_is_not_success(self):
        self.assertEqual(petex.check(self.entry), [])
        petex._cache_file().write_bytes(b'invalid database')
        with patch.object(petex, '_check_uncached', wraps=petex._check_uncached) as actual:
            self.assertEqual(petex.check(self.entry), [])
            actual.assert_called_once()

    def test_agent_check_before_commit_certifies_portable_git_content(self):
        from git_replica import Repository
        from tex_storage import LOCAL
        repo = Repository(self.root)
        repo.command("init", "--initial-branch=main")
        (self.root/".gitattributes").write_bytes(b"*.tex -text diff merge\n*.bib -text diff merge\n")
        local = self.root/LOCAL
        local.parent.mkdir(exist_ok=True)
        local.write_bytes(snapshot.rec("PEremoteedited", "1").encode())
        self.assertEqual(petex.check(self.entry), [])
        repo.command("add", "--", ".gitattributes", *[n for n in TexStorage(self.entry).text_map() if n not in (LOCAL, RESOURCE_VIEW)])
        repo.command("commit", "-m", "Checked by Agent")
        self.assertTrue(petex.verified_git_content(self.root, repo.version().commit))
        # A changed private record does not alter the portable tree.
        local.write_bytes(snapshot.rec("PEremoteedited", "0").encode())
        self.assertTrue(petex.verified_git_content(self.root, repo.version().commit))
        # Never transfer the proof to different committed content.
        note = self.root/"metadata/extra.tex"
        note.write_bytes(b"invalid metadata\n")
        repo.command("add", "--", "metadata/extra.tex")
        repo.command("commit", "-m", "Unchecked edit")
        self.assertFalse(petex.verified_git_content(self.root, repo.version().commit))

    def test_editor_save_does_not_certify_unparsed_source(self):
        store = TexStorage(self.entry)
        data = store.text_map()
        doc = store.project_doc(data)
        store.save(doc,doc,data)
        key = petex._portable_source_key(data,doc["assets"])
        self.assertIsNone(petex._checked(key))


if __name__ == '__main__':
    unittest.main()
