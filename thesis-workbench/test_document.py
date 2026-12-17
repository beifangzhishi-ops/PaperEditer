import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import server
from document import Document, create_tex_document, revision, content, annotation_locations, migrate_current_annotation_ranges, strip_legacy_annotation_ranges, validate_annotation_locations, preserve_range_anchors, collapse_empty_annotation_ranges
from document import read_object
from paragraphs import rebuild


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

    def test_range_anchor_replacement(self):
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
        self.file=self.root/"paper"/"main.tex"
        node=dict(id="demo-start",title="Test",parent=None,level=1,number="",file="thesis/demo-start.md",source="",order=0,body="First.\n")
        self.doc=create_tex_document(self.file,server.validate_document_state,dict(title="Test paper",thesis=[node],blocks=[]))
        state=self.doc.state()
        state["thesis"][0]["body"]="First.\n\n:::equation eq-test\nx=1\n:::\n"
        self.assertEqual(self.doc.save(state)[0],200)
        state=self.doc.state()
        state["thesis"][0]["body"]+="\nLast.\n"
        self.assertEqual(self.doc.save(state)[0],200)

    def test_document_title_history_and_merge(self):
        old=self.doc.state()
        head=self.doc.history.head()
        self.assertEqual(old['title'],'Test paper')
        self.assertEqual(self.doc.save({**old,'title':'New title'})[0],200)
        renamed=self.doc.state()
        self.assertEqual(renamed['title'],'New title')
        self.assertEqual(self.file.name,'main.tex')
        self.assertEqual(self.doc.history_item(head)['title'],'Test paper')
        self.assertEqual(self.doc.edit([{'op':'rename-document','title':'Another title'}],renamed['revision'])[0],200)
        current=self.doc.state()
        self.assertEqual(current['title'],'Another title')
        self.assertEqual(self.doc.restore(head,current['revision'])[0],200)
        self.assertEqual(self.doc.state()['title'],'Test paper')
        from merge import merge_content
        local={**old,'title':'Local'};remote={**old,'title':'Remote'}
        self.assertEqual(merge_content(old,local,remote)['conflicts'][0]['key'],'document:title')
        self.assertEqual(merge_content(old,local,remote,{'document:title':'remote'})['state']['title'],'Remote')
        self.assertRaises(ValueError,server.validate_document_state,{**self.doc.state(),'title':' '})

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
        oid=self.doc.history.head()
        self.assertNotIn("title",self.doc.history_item(oid)["blocks"][0])
        self.assertEqual(self.doc.edit([dict(op="update", id="body-note", title="Ignored update", body="Changed body")], state["revision"])[0], 200)
        state = self.doc.state()
        self.assertEqual(self.doc.restore(oid, state["revision"], "body-note")[0], 200)
        state = self.doc.state()
        self.assertEqual(state["blocks"][0]["body"], "Original body")
        self.assertNotIn("title", state["blocks"][0])
        state["blocks"][0]["title"] = "Ignored save"
        self.assertEqual(self.doc.save(state)[0], 200)
        self.assertNotIn("title", self.doc.read_doc()["blocks"][0])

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

    def test_history_tags_and_pagination(self):
        rows=self.doc.history_list(limit=1)
        self.assertEqual(rows["total"],3)
        self.assertTrue(rows["more"])
        self.assertEqual(self.doc.history_list(object_id="eq-test")["total"],1)
        oid=rows["items"][0]["id"]
        tag=self.doc.tag(oid,"Named version")
        self.assertEqual(self.doc.tag(oid)["id"],tag["id"])
        self.assertEqual(self.doc.tag(oid,"Renamed")["id"],tag["id"])
        self.assertEqual(self.doc.history_list()["items"][0]["tag"]["name"],"Renamed")
        self.doc.tag(oid,clear=True)
        self.assertIsNone(self.doc.history_list()["items"][0]["tag"])
        self.doc.history.run("fsck","--full")

    def test_shared_merge_paragraph_identity_and_stale_agent(self):
        initial = self.doc.state()
        owner = initial["thesis"][0]["id"]
        paragraph = initial["paragraphs"][owner][0]["id"]
        self.assertEqual(self.doc.edit([dict(op="update",id="eq-test",body="x=5")],initial["revision"])[0],200)
        self.assertEqual(self.doc.edit([dict(op="update",id=paragraph,body="Edited paragraph.")],initial["revision"])[0],409)
        self.assertEqual(self.doc.edit([dict(op="update",id=paragraph,body="Edited paragraph.")],self.doc.state()["revision"])[0],200)
        state = self.doc.state()
        self.assertIn("x=5",state["thesis"][0]["body"])
        self.assertIn("Edited paragraph.",state["thesis"][0]["body"])
        self.assertEqual(state["paragraphs"][owner][0]["id"],paragraph)
        self.assertGreaterEqual(self.doc.history_list(object_id=paragraph)["total"],2)
        self.assertEqual(self.doc.edit([dict(op="update",id=paragraph,body="Other edit.")],initial["revision"])[0],409)

    def test_annotation_single_placement(self):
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
            server.validate_document_state(duplicate)
        self.assertEqual(self.doc.state(), before)
    def test_invalid_source_never_overwritten(self):
        raw=self.file.read_bytes()
        self.file.write_bytes(b"invalid")
        with self.assertRaises(ValueError):self.doc.scan()
        self.assertEqual(self.file.read_bytes(),b"invalid")
        self.file.write_bytes(raw)
        self.assertEqual(self.doc.state()["title"],"Test paper")

if __name__ == "__main__":
    unittest.main()
