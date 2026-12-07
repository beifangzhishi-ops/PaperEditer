import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import server
from document import Document, History, readonly, revision, content, recover_document, annotation_locations, migrate_current_annotation_ranges, strip_legacy_annotation_ranges, validate_annotation_locations, preserve_range_anchors, collapse_empty_annotation_ranges
from workspace import pack
from document import read_object
from paragraphs import rebuild


class CLIHelpTests(unittest.TestCase):
    def test_no_arguments_prints_help(self):
        script = Path(__file__).with_name("paperedit.py")
        empty = subprocess.run([sys.executable, str(script)], capture_output=True)
        explicit = subprocess.run([sys.executable, str(script), "--help"], capture_output=True)
        self.assertEqual(empty.returncode, 0)
        self.assertEqual(empty.stderr, b"")
        self.assertEqual(empty.stdout, explicit.stdout)
        self.assertIn(b"usage: paperedit", empty.stdout)


class AnnotationAnchorTests(unittest.TestCase):
    def test_read_annotations_scope(self):
        body = ("First [[embed:range]]selected [[embed:point]]words\n\n"
                "Second[[endembed:range]] text\n\n"
                ":::equation eq-test\nx=1\n:::\n\n"
                ':::figure fig-test\nCaption\n![A](/assets/a.png "wb-id:sub-test")\n:::\n\n'
                "Unrelated")
        notes = [
            {"id": "free", "body": "Free note", "freePlacements": [{"pageId": "sec", "y": 10}]},
            {"id": "sub", "body": "Subfigure note", "objectBindings": [{"targetId": "sub-test"}]},
            {"id": "eq", "body": "Equation note", "objectBindings": [{"targetId": "eq-test"}]},
            {"id": "heading", "body": "Heading note", "objectBindings": [{"targetId": "sec"}]},
            {"id": "point", "body": "Position note"},
            {"id": "range", "body": "Full note\n\n$$x=1$$\n[[embed:nested]]"},
            {"id": "nested", "body": "Nested note"},
            {"id": "unplaced", "body": "Unplaced note"},
        ]
        doc = {"thesis": [{"id": "sec", "body": body}, {"id": "other", "body": "Other"}],
               "blocks": notes, "revision": "current"}
        doc["paragraphs"] = rebuild(None, doc)
        first, second, last = [r["id"] for r in doc["paragraphs"]["sec"]]
        def ids(id):
            return [n["id"] for n in read_object(doc, id)["annotations"]]
        self.assertEqual(ids("sec"), ["heading", "range", "point", "eq", "sub", "free"])
        self.assertEqual(ids(first), ["range", "point"])
        self.assertEqual(ids(second), ["range"])
        self.assertEqual(ids(last), [])
        self.assertEqual(ids("eq-test"), ["eq"])
        self.assertEqual(ids("fig-test"), ["sub"])
        self.assertEqual(ids("range"), ["nested"])
        self.assertEqual(ids("other"), [])
        result = read_object(doc, second)
        note = result["annotations"][0]
        self.assertEqual(note["body"], notes[5]["body"])
        self.assertEqual(note["anchor"], "selected words\n\nSecond")
        self.assertEqual(body[note["start"]:note["end"]], "[[embed:range]]selected [[embed:point]]words\n\nSecond[[endembed:range]]")
        self.assertEqual(result["revision"], "current")
        self.assertEqual(result["value"]["raw"], "Second[[endembed:range]] text")
        self.assertRaisesRegex(ValueError, "Object not found", read_object, doc, "missing")

    def test_legacy_trash_payload_rejected(self):
        with self.assertRaisesRegex(ValueError, "Legacy recycle-bin"):
            server.validate_document_state(dict(thesis=[],blocks=[],trash=[{"id":"old"}]))

    def test_cli_range_anchor_replacement(self):
        raw = "Before [[embed:note]]old words[[endembed:note]] after"
        result = preserve_range_anchors(raw, raw, "Before changed words after")
        self.assertEqual(result, "Before [[embed:note]]changed words[[endembed:note]] after")
        result = preserve_range_anchors(raw, raw, "Before  after")
        self.assertEqual(collapse_empty_annotation_ranges(result), "Before [[embed:note]] after")
        explicit = "Before [[embed:note]]changed[[endembed:note]] words after"
        self.assertEqual(preserve_range_anchors(raw, raw, explicit), explicit)
        raw = "A [[embed:note]]first\n\nlast[[endembed:note]] Z"
        first = "A [[embed:note]]first"
        self.assertEqual(preserve_range_anchors(raw, first, "A replacement"), "A [[embed:note]]replacement")

    def test_range_anchor_validation_and_current_migration(self):
        doc = {"thesis": [{"id": "chapter", "body": "Before [[embed:note]]Alpha $x+1$ beta\n\nSecond paragraph. Rest."}],
               "blocks": [{"id": "note", "body": "Note", "annotation": {"owner": "chapter", "segments": [
                   {"partOffset": 0, "mathQuote": 'Alpha '+chr(0xfffc)+'"x+1"'+chr(0xfffc)+' beta'},
                   {"partOffset": 1, "quote": "Second paragraph."}]}}]}
        # Only current documents receive this conversion.
        historical = json.loads(json.dumps(doc))
        self.assertTrue(migrate_current_annotation_ranges(doc))
        self.assertIn("Second paragraph.[[endembed:note]] Rest.", doc["thesis"][0]["body"])
        self.assertEqual(doc["blocks"][0]["annotation"], {"owner": "chapter"})
        self.assertEqual(len(annotation_locations(doc)["note"]), 1)
        validate_annotation_locations(doc)
        self.assertFalse(migrate_current_annotation_ranges(doc))
        self.assertTrue(strip_legacy_annotation_ranges(historical))
        self.assertNotIn("endembed", historical["thesis"][0]["body"])
        doc["thesis"][0]["body"] = "[[endembed:note]] orphan"
        with self.assertRaisesRegex(ValueError, "Invalid annotation end anchor"):
            validate_annotation_locations(doc)


class DocumentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix=".test-v3-", dir=Path(__file__).resolve().parent)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        scope = patch.dict(os.environ, {"PAPEREDITER_HISTORY_DIR": str(self.root / "history")})
        scope.start(); self.addCleanup(scope.stop)
        self.data = self.root / "data"
        p = patch.object(server, "DATA", self.data)
        p.start()
        self.addCleanup(p.stop)
        server.initialize_data()
        self.file = self.root / "demo.json"
        self.old = pack(self.data, self.file)
        with patch.object(server, "PACKAGE", self.old):
            state = server.state()
            state["thesis"][0]["body"] = "First.\n\n:::equation eq-test\nx=1\n:::\n"
            self.assertEqual(server.save(state)[0], 200)
            state = server.state()
            state["thesis"][0]["body"] += "\nLast.\n"
            self.assertEqual(server.save(state)[0], 200)
        self.original = self.file.read_bytes()
        self.doc = Document(self.file, server.validate_document_state)

    def test_document_title_history_and_merge(self):
        old=self.doc.state()
        head=self.doc.history.head()
        self.assertNotIn('title',old)
        self.assertEqual(self.doc.save({**old,'title':'New title'})[0],200)
        renamed=self.doc.state()
        self.assertEqual(renamed['title'],'New title')
        self.assertEqual(self.file.name,'demo.json')
        self.assertNotIn('title',self.doc.history_item(head))
        self.assertEqual(self.doc.edit([{'op':'rename-document','title':'Another title'}],renamed['revision'])[0],200)
        current=self.doc.state()
        self.assertEqual(current['title'],'Another title')
        self.assertEqual(self.doc.restore(head,current['revision'])[0],200)
        self.assertNotIn('title',self.doc.state())
        from merge import merge_content
        local={**old,'title':'Local'};remote={**old,'title':'Remote'}
        self.assertEqual(merge_content(old,local,remote)['conflicts'][0]['key'],'document:title')
        self.assertEqual(merge_content(old,local,remote,{'document:title':'remote'})['state']['title'],'Remote')
        self.assertRaises(ValueError,self.doc.save,{**self.doc.state(),'title':' '})

    def test_section_numbering_history(self):
        old=self.doc.state(); node=old['thesis'][0]['id']; head=self.doc.history.head()
        self.assertEqual(self.doc.edit([{'op':'update','id':node,'numbered':False}],old['revision'])[0],200)
        current=self.doc.state()
        self.assertIs(current['thesis'][0]['numbered'],False)
        self.assertRaises(ValueError,self.doc.edit,[{'op':'update','id':node,'numbered':'false'}],current['revision'])
        self.assertEqual(self.doc.restore(head,current['revision'])[0],200)
        self.assertIsNot(self.doc.state()['thesis'][0].get('numbered'),False)

    def test_annotation_body_only_and_old_history(self):
        state = self.doc.state()
        chapter_title = state["thesis"][0]["title"]
        self.assertEqual(self.doc.edit([dict(op="create", space="blocks", id="body-note", title="Ignored title", body="Original body")], state["revision"])[0], 200)
        state = self.doc.state()
        self.assertNotIn("title", state["blocks"][0])
        self.assertEqual(state["thesis"][0]["title"], chapter_title)
        # A historical snapshot may still contain an independent title.
        old = json.loads(self.file.read_bytes())
        old["blocks"][0]["title"] = "Old independent title"
        oid = self.doc.history.append(old, "Legacy note")
        self.assertNotIn("title", self.doc.history_item(oid)["blocks"][0])
        self.assertIn("title", self.doc.history.item(oid)["blocks"][0])
        self.assertEqual(self.doc.edit([dict(op="update", id="body-note", title="Ignored update", body="Changed body")], state["revision"])[0], 200)
        state = self.doc.state()
        self.assertEqual(self.doc.restore(oid, state["revision"], "body-note")[0], 200)
        state = self.doc.state()
        self.assertEqual(state["blocks"][0]["body"], "Original body")
        self.assertNotIn("title", state["blocks"][0])
        state["blocks"][0]["title"] = "Ignored save"
        self.assertEqual(self.doc.save(state)[0], 200)
        self.assertNotIn("title", json.loads(self.file.read_bytes())["blocks"][0])

    def test_review_rejection_preserves_annotations_and_history(self):
        state=self.doc.state()
        owner=state["thesis"][0]["id"]
        code,_=self.doc.edit([dict(op="create",space="blocks",id="review-note",body="Keep this note"),
                              dict(op="update",id=owner,body="New [[embed:review-note]]text.")],state["revision"])
        self.assertEqual(code,200)
        state=self.doc.state()
        before=self.doc.history.head()
        state["thesis"][0]["body"]="Old text."
        code,result=self.doc.save(state,message="Review: reject",source="review")
        self.assertEqual(code,200)
        self.assertIn("[[embed:review-note]]",result["reviewDocument"]["thesis"][0]["body"])
        self.assertEqual(result["reviewDocument"]["blocks"][0]["body"],"Keep this note")
        self.assertEqual(self.doc.history_list()["items"][0]["source"],"review")
        self.assertEqual(self.doc.history_item(before)["thesis"][0]["body"],"New [[embed:review-note]]text.")
        self.assertEqual(self.doc.save(state,source="review")[0],409)

    def test_annotation_soft_delete_restore_merge_and_purge(self):
        from merge import merge_content
        from replica_sync import project
        from document import objects
        state = self.doc.state()
        owner = state["thesis"][0]["id"]
        self.assertEqual(self.doc.edit([dict(op="create", space="blocks", id="soft-note", body="Note")], state["revision"])[0], 200)
        state = self.doc.state()
        original = "Before [[embed:soft-note]]selected[[endembed:soft-note]] after."
        state["thesis"][0]["body"] = original
        self.assertEqual(self.doc.save(state)[0], 200)
        base = self.doc.state()
        self.assertEqual(self.doc.edit([dict(op="delete", id="soft-note")], base["revision"])[0], 200)
        deleted = self.doc.state()
        self.assertEqual(deleted["thesis"][0]["body"], original)
        self.assertEqual(deleted["trash"], base["trash"])
        note = next(n for n in deleted["blocks"] if n["id"]=="soft-note")
        self.assertTrue(note["deletedAt"])
        self.assertFalse(any(n["id"]=="soft-note" for n in objects(deleted)))
        self.assertFalse(read_object(deleted, owner)["annotations"])
        self.assertRaises(ValueError, read_object, deleted, "soft-note")
        peer = json.loads(json.dumps(base))
        next(n for n in peer["blocks"] if n["id"]=="soft-note")["body"] = "Peer edit"
        merged = merge_content(content(base), content(deleted), content(peer))
        self.assertEqual(merged["conflicts"], [])
        merged_note = next(n for n in merged["state"]["blocks"] if n["id"]=="soft-note")
        self.assertEqual(merged_note["body"], "Peer edit")
        self.assertEqual(merged_note["deletedAt"], note["deletedAt"])
        self.assertEqual(next(n for n in project(deleted)["blocks"] if n["id"]=="soft-note")["deletedAt"], note["deletedAt"])
        self.assertEqual(self.doc.edit([dict(op="update", id=owner, body="Before revised after.")], deleted["revision"])[0], 200)
        changed = self.doc.state()
        self.assertIn("[[embed:soft-note]]", changed["thesis"][0]["body"])
        self.assertEqual(self.doc.edit([dict(op="restore-annotation", id="soft-note")], changed["revision"])[0], 200)
        restored = self.doc.state()
        self.assertEqual(restored["thesis"], changed["thesis"])
        self.assertEqual([n["id"] for n in read_object(restored, owner)["annotations"]], ["soft-note"])
        self.assertEqual(self.doc.edit([dict(op="delete", id="soft-note"), dict(op="purge-annotation", id="soft-note")], restored["revision"])[0], 200)
        purged = self.doc.state()
        self.assertFalse(any(n["id"]=="soft-note" for n in purged["blocks"]))
        self.assertNotIn("soft-note", purged["thesis"][0]["body"])

    def test_retire_legacy_trash_preserves_history_and_soft_deleted_notes(self):
        state = self.doc.state()
        self.assertEqual(self.doc.edit([dict(op='create', space='blocks', id='range-note', body='Note')], state['revision'])[0], 200)
        state = self.doc.state()
        original = 'Before [[embed:range-note]]selected text[[endembed:range-note]] after.'
        state['thesis'][0]['body'] = original
        self.assertEqual(self.doc.save(state)[0], 200)
        state = self.doc.state()
        state['blocks'][0]['deletedAt']='2026-12-07T00:00:00Z'
        self.assertEqual(self.doc.save(state)[0],200)
        state=self.doc.state()
        with self.assertRaisesRegex(ValueError, "Legacy recycle-bin"):
            self.doc.save(dict(state,trash=[{"id":"old"}]))
        # Inject a genuine pre-upgrade document into the synthetic workspace.
        old=json.loads(self.file.read_bytes())
        old["trash"]=[dict(id="old",deletedAt="2026-11-29T00:00:00Z",
                           nodes=[dict(old["blocks"][0],id="old-note")],anchors=[])]
        readonly(self.file,False)
        self.file.write_text(json.dumps(old,ensure_ascii=False),encoding="utf-8")
        readonly(self.file)
        reopened=Document(self.file,server.validate_document_state)
        current=reopened.state()
        self.assertEqual(current["trash"],[])
        self.assertEqual(json.loads(self.file.read_bytes())["trash"],[])
        self.assertEqual(current["thesis"][0]["body"],original)
        self.assertEqual(current["blocks"],state["blocks"])
        # Old Git versions remain readable byte-for-byte, not re-written.
        prior=reopened.history.find_revision(revision(old))
        self.assertIsNotNone(prior)
        self.assertEqual(prior["trash"],old["trash"])
        restored=current
        del restored["blocks"][0]["deletedAt"]
        self.assertEqual(reopened.save(restored)[0],200)
        self.assertEqual(reopened.state()["thesis"][0]["body"],original)

    def test_explicit_blank_lines_roundtrip(self):
        state = self.doc.state()
        owner = state['thesis'][0]['id']
        self.assertEqual(self.doc.edit([dict(op='create', space='blocks', id='blank-note', body='Note\n\n<br>')], state['revision'])[0], 200)
        state = self.doc.state()
        raw = 'First\n\n[[embed:blank-note]]<br>\n\n<br>\n\n:::figure blank-fig\nCaption\n\n<br>\n:::\n\nLast.\n'
        state['thesis'][0]['body'] = raw
        next(n for n in state['blocks'] if n['id'] == 'blank-note')['annotation'] = {'owner': owner}
        self.assertEqual(self.doc.save(state)[0], 200)
        stored = self.doc.state()
        reopened = Document(self.file, server.validate_document_state).state()
        self.assertEqual(reopened['thesis'][0]['body'], raw)
        self.assertEqual(reopened['paragraphs'][owner], stored['paragraphs'][owner])
        self.assertEqual(len(reopened['paragraphs'][owner]), 4)
        self.assertEqual(len(annotation_locations(reopened)['blank-note']), 1)
        self.assertEqual(next(n for n in reopened['blocks'] if n['id'] == 'blank-note')['body'], 'Note\n\n<br>')

    def test_empty_section_roundtrip(self):
        state = self.doc.state()
        owner = 'empty-section'
        self.assertEqual(self.doc.edit([dict(op='create', space='thesis', id=owner, title='Title only', body='<br>\n')], state['revision'])[0], 200)
        state = self.doc.state()
        next(n for n in state['thesis'] if n['id'] == owner)['body'] = '\n'
        self.assertEqual(self.doc.save(state)[0], 200)
        reopened = Document(self.file, server.validate_document_state).state()
        section = next(n for n in reopened['thesis'] if n['id'] == owner)
        self.assertEqual(section['title'], 'Title only')
        self.assertEqual(section['body'], '\n')
        self.assertEqual(reopened['paragraphs'][owner], [])

    def test_migration_history_and_tag(self):
        doc = json.loads(self.file.read_bytes())
        self.assertEqual(doc["version"], 3)
        self.assertNotIn("id", doc)
        self.assertEqual(self.doc.historypath.parent,self.root / "history")
        self.assertTrue(doc["thesis"][0]["body"].endswith("Last.\n"))
        self.assertEqual(len(list(self.root.glob("*.backup"))), 1)
        self.assertEqual(next(self.root.glob("*.backup")).read_bytes(), self.original)
        rows = self.doc.history_list()["items"]
        self.assertEqual(len(rows), 3)
        self.assertEqual(self.doc.history_item(rows[0]["id"]), doc)
        self.assertEqual(len(self.doc.history_list(object_id="eq-test")["items"]), 1)
        self.assertEqual(self.doc.history.run("remote"), b"")
        self.doc.history.run("fsck", "--full")
        tag = self.doc.tag(name="Named version")
        self.assertEqual(self.doc.tag()["id"], tag["id"])
        renamed = self.doc.tag(rows[0]["id"], "Renamed")
        self.assertEqual(renamed["id"], tag["id"])
        self.assertEqual(self.doc.history_list()["items"][0]["tag"]["name"], "Renamed")
        self.doc.tag(rows[0]["id"], clear=True)
        self.assertIsNone(self.doc.history_list()["items"][0]["tag"])
        self.assertFalse(self.file.stat().st_mode & stat.S_IWUSR)

    def test_save_edit_restore_and_external_scan(self):
        initial = self.doc.state()
        old_head = self.doc.history_list()["items"][0]["id"]
        code, result = self.doc.edit([{"op":"update","id":"eq-test","body":"x=2"}], initial["revision"], "Equation change")
        self.assertEqual(code, 200)
        self.assertEqual(self.doc.edit([{"op":"update","id":"eq-test","body":"x=3"}], initial["revision"])[0], 409)
        other = Document(self.file, server.validate_document_state)
        self.assertIn("x=2", other.state()["thesis"][0]["body"])
        self.assertEqual(other.restore(old_head, result["revision"], "eq-test")[0], 200)
        self.assertIn("x=1", self.doc.state()["thesis"][0]["body"])
        self.assertEqual(len(self.doc.history_list()["items"]), 5)
        current = json.loads(self.file.read_bytes())
        current["thesis"][0]["body"] += "\nExternal edit."
        readonly(self.file, False)
        self.file.write_text(json.dumps(current), encoding="utf-8")
        self.doc.scan()
        self.assertEqual(self.doc.history_list()["items"][0]["source"], "external")
        self.assertFalse(self.file.stat().st_mode & stat.S_IWUSR)
        latest = self.doc.state()
        self.assertEqual(self.doc.save(latest)[0], 200)
        self.assertEqual(len(self.doc.history_list()["items"]), 6)
        self.assertEqual(self.doc.restore(old_head, latest["revision"])[0], 200)

    def test_history_cache_pagination_new_commit_and_tags(self):
        history = self.doc.history
        with patch.object(history, 'versions', wraps=history.versions) as versions, patch.object(history, 'run', wraps=history.run) as run:
            first = self.doc.history_list(limit=1)
            self.assertEqual(first['total'], 3)
            self.assertTrue(first['more'])
            self.doc.history_list(offset=1, limit=1)
            self.assertEqual(sum(c.args[0] == 'log' for c in run.call_args_list), 1)
            scoped = self.doc.history_list(object_id='eq-test')
            self.assertEqual(scoped['total'], 1)
            versions.reset_mock()
            self.assertEqual(self.doc.history_list(object_id='eq-test'), scoped)
            versions.assert_not_called()
            current = self.doc.state()
            self.assertEqual(self.doc.edit([{'op':'update','id':'eq-test','body':'x=2'}], current['revision'])[0], 200)
            new = self.doc.history_list(object_id='eq-test', limit=1)
            self.assertEqual(new['total'], 2)
            self.assertEqual(versions.call_args.args[0], [new['items'][0]['id']])
            self.assertEqual(self.doc.history_list(object_id='eq-test', offset=1)['items'], scoped['items'])
            self.doc.tag(new['items'][0]['id'], 'Renamed')
            self.assertEqual(self.doc.history_list(object_id='eq-test')['items'][0]['tag']['name'], 'Renamed')
            self.doc.tag(new['items'][0]['id'], clear=True)
            self.assertIsNone(self.doc.history_list(object_id='eq-test')['items'][0]['tag'])
        self.assertNotIn("External edit", self.doc.state()["thesis"][0]["body"])

    def test_chapter_history_shared_index_and_unlocked_scan(self):
        history = self.doc.history
        state = self.doc.state()
        self.assertEqual(self.doc.edit([{"op":"create","space":"thesis","id":"second-test","title":"Second","body":"Second chapter."}], state["revision"])[0], 200)
        state = self.doc.state()
        first, second = (n["id"] for n in state["thesis"][:2])
        head = history.head()
        rows = history.log_rows(head)
        expected = {key: [r[0] for r in history.object_history(rows, head, key)] for key in (first, second)}
        started, release = threading.Event(), threading.Event()
        original = history.versions
        def slow_versions(ids):
            started.set()
            if not release.wait(10):
                raise RuntimeError("Test scan not released")
            yield from original(ids)
        with patch.object(history, "versions", side_effect=slow_versions) as versions, ThreadPoolExecutor(max_workers=2) as pool:
            query = pool.submit(self.doc.history_list, object_id=first)
            try:
                self.assertTrue(started.wait(5))
                self.assertEqual(pool.submit(self.doc.state).result(timeout=5)["revision"], state["revision"])
            finally:
                release.set()
            self.assertEqual([e["id"] for e in query.result(timeout=10)["items"]], expected[first])
            versions.reset_mock()
            self.assertEqual([e["id"] for e in self.doc.history_list(object_id=second)["items"]], expected[second])
            versions.assert_not_called()
            self.assertEqual(self.doc.edit([{"op":"update","id":first,"body":"New chapter text."}], state["revision"])[0], 200)
            latest = self.doc.history_list(object_id=first)["items"]
            self.assertEqual([e["id"] for e in latest[1:]], expected[first])
            self.assertEqual(versions.call_args.args[0], [latest[0]["id"]])
            versions.reset_mock()
            self.assertEqual([e["id"] for e in self.doc.history_list(object_id=second)["items"]], expected[second])
            versions.assert_not_called()

    def test_persistent_node_index_restart_partial_and_offline_commit(self):
        history = self.doc.history
        chapter = self.doc.state()['thesis'][0]['id']
        rows = history.log_rows(history.head())
        # Interrupt after one newest-first batch. Only the known prefix is
        # visible and it must not be reported as the entire history.
        self.assertTrue(history.index_node_batch(rows, batch_size=1))
        partial = self.doc.history_list(object_id=chapter, partial=True)
        self.assertTrue(partial['indexing'])
        self.assertEqual(partial['items'][0]['id'], rows[0][0])
        resumed = History(history.path)
        with patch.object(resumed, 'versions', wraps=resumed.versions) as versions:
            while resumed.warm_history():
                pass
            scanned = [oid for call in versions.call_args_list for oid in call.args[0]]
            self.assertNotIn(rows[0][0], scanned)
            self.assertIn(rows[-1][0], scanned)
        expected = resumed.list(object_id=chapter, node_scope=True)
        self.assertFalse(resumed.list(object_id=chapter, node_scope=True, partial=True)['indexing'])
        restarted = History(history.path)
        with patch.object(restarted, 'versions', wraps=restarted.versions) as versions:
            self.assertFalse(restarted.warm_history())
            self.assertEqual(restarted.list(object_id=chapter, node_scope=True), expected)
            versions.assert_not_called()
        # A different Document instance writes while the original service is
        # absent. Reopening the index reads only the new commit and its parent.
        offline = Document(self.file, server.validate_document_state)
        state = offline.state()
        self.assertEqual(offline.edit([{'op':'update','id':chapter,'body':'Offline change.'}],state['revision'])[0],200)
        latest = offline.history.head()
        fresh = History(history.path)
        with patch.object(fresh, 'versions', wraps=fresh.versions) as versions:
            self.assertFalse(fresh.warm_history())
            self.assertEqual(versions.call_args.args[0], [latest, rows[0][0]])
        self.assertEqual(fresh.list(object_id=chapter,node_scope=True)['items'][1:],expected['items'])
        pinned = fresh.list(object_id=chapter,node_scope=True,partial=True,list_head=rows[0][0])
        self.assertEqual(pinned['items'],expected['items'])
        # A corrupt cache is disposable and never modifies Git snapshots.
        fresh.node_index_path.write_text('{broken',encoding='utf-8')
        rebuilt = History(history.path)
        while rebuilt.warm_history():
            pass
        self.assertEqual(rebuilt.list(object_id=chapter,node_scope=True),fresh.list(object_id=chapter,node_scope=True))
        read_only = History(history.path,read_only=True)
        original = fresh.node_index_path.read_bytes()
        self.assertEqual(read_only.list(object_id=chapter,node_scope=True),fresh.list(object_id=chapter,node_scope=True))
        self.assertEqual(fresh.node_index_path.read_bytes(),original)

    def test_annotation_order_uses_shared_index(self):
        for ident in ('sort-first', 'sort-second'):
            self.assertEqual(self.doc.edit([dict(op='create', space='blocks', id=ident, body=ident)], self.doc.state()['revision'])[0], 200)
        history = self.doc.history
        while history.warm_history():
            pass
        with patch.object(history, 'versions', wraps=history.versions) as versions:
            self.assertEqual(history.annotation_order(['sort-first','sort-second']), {'ids':['sort-second','sort-first'],'indexing':False})
            versions.assert_not_called()
        self.assertEqual(self.doc.edit([dict(op='update', id='sort-first', body='Updated')], self.doc.state()['revision'])[0], 200)
        self.assertTrue(history.annotation_order(['sort-first','sort-second'])['indexing'])
        while history.warm_history():
            pass
        self.assertEqual(history.annotation_order(['sort-first','sort-second']), {'ids':['sort-first','sort-second'],'indexing':False})

    def test_service_warms_history_without_query(self):
        history = self.doc.history
        chapter = self.doc.state()['thesis'][0]['id']
        self.assertFalse(history.node_index_path.exists())
        finished = threading.Event()
        original = history.warm_history
        def warm():
            pending = original()
            if not pending:
                finished.set()
            return pending
        with patch.object(server, 'PACKAGE', self.doc), patch.object(server, 'PUBLIC_DOCS', {}), patch.object(server, 'STOPPING', False), patch.object(history, 'warm_history', side_effect=warm):
            worker = threading.Thread(target=server.warm_history_indexes, daemon=True)
            worker.start()
            try:
                self.assertTrue(finished.wait(15))
                self.assertTrue(history.node_index_path.exists())
                with patch.object(history, 'versions', wraps=history.versions) as versions:
                    self.assertTrue(self.doc.history_list(object_id=chapter)['items'])
                    versions.assert_not_called()
            finally:
                server.STOPPING = True
                worker.join(5)
            self.assertFalse(worker.is_alive())

    def test_shared_merge_paragraph_identity_and_stale_agent(self):
        initial = self.doc.state()
        owner = initial["thesis"][0]["id"]
        paragraph = initial["paragraphs"][owner][0]["id"]
        self.assertEqual(self.doc.edit([dict(op="update",id="eq-test",body="x=5")],initial["revision"])[0],200)
        # A stale but disjoint change can merge without clobbering the equation.
        self.assertEqual(self.doc.edit([dict(op="update",id=paragraph,body="Edited paragraph.")],initial["revision"])[0],200)
        state = self.doc.state()
        self.assertIn("x=5",state["thesis"][0]["body"])
        self.assertIn("Edited paragraph.",state["thesis"][0]["body"])
        self.assertEqual(state["paragraphs"][owner][0]["id"],paragraph)
        self.assertGreaterEqual(self.doc.history_list(object_id=paragraph)["total"],2)
        self.assertEqual(self.doc.edit([dict(op="update",id=paragraph,body="Other edit.")],initial["revision"])[0],409)

    def test_cli_offline_and_batch(self):
        script = Path(__file__).with_name("paperedit.py")
        def cli(*args):
            p = subprocess.run([sys.executable, str(script), "--offline", "--workspace", str(self.file), *args], capture_output=True, check=True)
            return json.loads(p.stdout)
        state = cli("status")
        batch = self.root / "batch.json"
        batch.write_text(json.dumps(dict(revision=state["revision"], operations=[
            dict(op="create", space="blocks", id="note", title="Note", body="A note"),
            dict(op="bind", id="note", target="eq-test"),
        ])), encoding="utf-8")
        cli("edit", "--file", str(batch), "-m", "Create note")
        self.assertEqual(cli("read", "note")["value"]["node"]["objectBindings"], [{"targetId":"eq-test"}])
        self.assertEqual(cli("history", "note")["total"], 1)
        self.assertEqual(cli("status")["head"]["message"], "Create note")
        before = self.doc.state()
        with self.assertRaises(ValueError):
            self.doc.edit([dict(op="update",id="note",body="Not committed"),dict(op="move",id="note",parent="note")], before["revision"])
        self.assertEqual(self.doc.state(), before)

    def test_annotation_single_placement_and_legacy_migration(self):
        initial = self.doc.state()
        chapter = initial['thesis'][0]['id']
        operations = [dict(op='create', space='blocks', id='single-note', title='Note', body='Note content'), dict(op='bind', id='single-note', target='eq-test')]
        self.assertEqual(self.doc.edit(operations, initial['revision'])[0], 200)
        before = self.doc.state()
        with self.assertRaisesRegex(ValueError, 'only one placement'):
            self.doc.edit([dict(op='bind', id='single-note', target=chapter)], before['revision'])
        duplicate = content(before)
        duplicate['revision'] = before['revision']
        duplicate['thesis'][0]['body'] += '\n\n[[embed:single-note]]\n'
        with self.assertRaisesRegex(ValueError, 'only one placement'):
            self.doc.save(duplicate)
        self.assertEqual(self.doc.state(), before)
        # Simulate a legacy on-disk document in the isolated test directory.
        raw = json.loads(self.file.read_bytes())
        raw['thesis'][0]['body'] += '\n\n[[embed:single-note]]\n'
        readonly(self.file, False)
        self.file.write_text(json.dumps(raw), encoding='utf-8')
        opened = Document(self.file, server.validate_document_state)
        result = opened.state()
        copies = [n for n in result['blocks'] if n['body'] == 'Note content']
        self.assertEqual(len(copies), 2)
        self.assertEqual({len(annotation_locations(result)[n['id']]) for n in copies}, {1})
        self.assertEqual(opened.history_list()['items'][0]['source'], 'migration')

    def test_legacy_v3_history_migration_preserves_commits_and_tags(self):
        from document import History
        import uuid
        path=self.root/'legacy.json'
        doc=json.loads(self.file.read_bytes())
        doc['id']=uuid.uuid4().hex
        path.write_text(json.dumps(doc),encoding='utf-8')
        legacy=path.with_name(path.name+'.history.git')
        repo=History(legacy)
        oid=repo.append(doc,'old version')
        tag=repo.tag(oid,'old tag')
        migrated=Document(path,server.validate_document_state)
        self.assertEqual(migrated.id,doc['id'])
        self.assertFalse(legacy.exists())
        self.assertNotIn('id',json.loads(path.read_bytes()))
        self.assertEqual(migrated.history.item(oid),doc)
        self.assertEqual(migrated.history.tags()[oid],tag)
        self.assertEqual(migrated.restore(oid,migrated.state()['revision'])[0],200)
        self.assertNotIn('id',json.loads(path.read_bytes()))
        migrated.history.run('fsck','--full')

    def test_resource_registration_and_invalid_external_change(self):
        image = self.root / "image.png"
        image.write_bytes(b"test")
        self.doc.edit([dict(op="resource",name="x.png",path=str(image))],self.doc.state()["revision"])
        self.assertEqual(self.doc.asset("x.png"), b"test")
        self.assertEqual(json.loads(self.file.read_bytes())["assets"]["x.png"], str(image))
        with self.assertRaises(FileNotFoundError):
            self.doc.asset("other.png")
        readonly(self.file, False)
        self.file.write_bytes(b"invalid")
        with self.assertRaises(ValueError):
            self.doc.scan()
        self.assertEqual(self.file.read_bytes(), b"invalid")
        result = recover_document(self.file, server.validate_document_state)
        self.assertEqual(Path(result["backup"]).read_bytes(), b"invalid")
        self.assertEqual(self.doc.state()["revision"],result["revision"])


if __name__ == "__main__":
    unittest.main()
