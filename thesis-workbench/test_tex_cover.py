import copy
from pathlib import Path
import tempfile
import unittest
import tex_cover
from tex_storage import TexStorage
from document_core import validate_document_state
from merge import merge_content
from replica_sync import project

SOURCE = r"""% Cover info
\sjtusetup{info={
  en/title={Original \& test},
  zh/author={Author},
  id={123},
  custom-key={Nested {value}}
}}
\RenewDocumentCommand\title{m}{\sjtusetup{info={zh/title={#1}}}}
"""

class CoverTest(unittest.TestCase):
    def test_source_roundtrip(self):
        fields=tex_cover.read(SOURCE)
        self.assertEqual(fields,{"en/title":"Original & test","zh/author":"Author","id":"123"})
        self.assertEqual(tex_cover.render(fields,SOURCE),SOURCE)
        fields["en/title"]="New & 100% {title}"
        fields["date"]="2026-12-14"
        updated=tex_cover.render(fields,SOURCE)
        self.assertEqual(tex_cover.read(updated),fields)
        self.assertIn("custom-key={Nested {value}}",updated)
        self.assertIn(r"\RenewDocumentCommand\title",updated)
        self.assertEqual(tex_cover.read(tex_cover.render(fields)),fields)
        del fields['date']
        restored=tex_cover.render(fields,updated)
        self.assertEqual(tex_cover.read(restored),fields)
        self.assertIn('custom-key={Nested {value}}',restored)
        self.assertEqual(tex_cover.read(tex_cover.render({},restored)),{})

    def test_native_write_and_replica_projection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/"project"
            doc=dict(format="paperediter",version=3,title="Test",thesis=[],blocks=[],trash=[],originalLabels={},importReport={},assets={},sources={},paragraphs={},uploadDirectory=str(root/".pe-local"/"uploads"))
            entry=TexStorage.create(root,doc,template="book")
            store=TexStorage(entry)
            self.assertNotIn("cover",store.read()[0])
            path=root/tex_cover.PATH
            path.parent.mkdir(exist_ok=True)
            path.write_text(SOURCE,encoding="utf-8",newline="\n")
            old,data=store.read()
            self.assertEqual(old["cover"],tex_cover.read(SOURCE))
            edited=copy.deepcopy(old)
            edited["cover"]["en/title"]="Edited"
            edited["title"]="Chinese title"
            store.save(edited,old,data)
            fresh,_=store.read()
            self.assertEqual(fresh,edited)
            self.assertEqual(tex_cover.read(path.read_text(encoding="utf-8")),edited["cover"])
            self.assertIn("custom-key",path.read_text(encoding="utf-8"))
            peer=Path(tmp)/"peer"
            peer_doc=copy.deepcopy(edited)
            peer_doc["uploadDirectory"]=str(peer/".pe-local"/"uploads")
            peer_entry=TexStorage.create(peer,peer_doc,template="book")
            replica,_=TexStorage(peer_entry).read()
            self.assertEqual(project(replica),project(edited))
            self.assertNotIn("custom-key",(peer/tex_cover.PATH).read_text(encoding="utf-8"))
            validate_document_state(project(edited))

    def test_concurrent_field_edits(self):
        base=dict(title="Title",cover={"en/title":"Before","zh/author":"A"},thesis=[],blocks=[],trash=[])
        local=copy.deepcopy(base);remote=copy.deepcopy(base)
        local["cover"]["en/title"]="Left"
        remote["cover"]["zh/author"]="Right"
        merged=merge_content(base,local,remote)
        self.assertEqual(merged["conflicts"],[])
        self.assertEqual(merged["state"]["cover"],{"en/title":"Left","zh/author":"Right"})
        remote["cover"]["en/title"]="Other"
        self.assertEqual(merge_content(base,local,remote)["conflicts"][0]["key"],"document:cover:en/title")

    def test_validation(self):
        for value in ({"unknown":"bad"},{"en/title":"line\nbreak"},{"en/title":None},{}):
            with self.assertRaises(ValueError):tex_cover.validate(value)

if __name__=="__main__":unittest.main()
