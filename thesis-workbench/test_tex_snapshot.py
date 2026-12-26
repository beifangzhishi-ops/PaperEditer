"""Complete JSON/TeX round-trip and soft deletion regressions."""
import unittest
import copy
import tempfile
from pathlib import Path
import tex_snapshot as codec
import tex_document as tex


def fixture():
    section=dict(id="ch",title="Example",numbered=True,level=1,parent=None,order=0,
                 file="old.md",source="original",body="Text [[embed:a]]here[[endembed:a]].\n")
    note=dict(id="a",parent=None,order=0,level=1,body="A note.",
              annotation=dict(owner="ch",floatOffset=dict(x=1,y=2)),floatSize=dict(width=460,height=280))
    old=dict(id="b",parent=None,order=1,level=1,body="Old note.",file="old-note.md",
             annotation=dict(owner="ch",mode="selection",quote="Text\nhere",floatOffset=dict(x=2,y=3),
                             segments=[dict(partOffset=2,quote="Text")]),floatSize=dict(width=300,height=100))
    deleted=dict(id="deletion",deletedAt="2026-01-01T00:00:00Z",nodes=[old],
                 anchors=[dict(owner="ch",at=1,token="[[embed:b]]",left="a\n",right=r"\textbf{x}")],
                 bindings=[dict(owner="a",field="objectBindings",values=[dict(targetId="eq:1",floatOffset=dict(x=1,y=2))])])
    author=dict(created=dict(id="user-a",name="\u5f20 & A"),modified=dict(id="user-b",name="B"))
    from paragraphs import rebuild
    return dict(format="paperediter",version=3,id="a"*32,thesis=[section],blocks=[note],trash=[deleted],
                originalLabels={"eq:1":{"number":"1.1","page":"2"}},importReport={"source":"old","warnings":["one\n two"],"sections":1},
                assets={"a.png":r"C:\private\a.png"},sources={"source key":r"D:\private\a.docx"},
                assetHashes={"a.png":"a"*64},sourceHashes={},uploadDirectory=r"C:\private\upload",
                paragraphs=rebuild(None,dict(thesis=[section],blocks=[note])),
                annotationAuthors={"a":author,"b":author,"not-present":author},remoteEdited=True)


class SnapshotTests(unittest.TestCase):
    def test_series_from_template(self):
        source = r"""% PE-numbering: first arabic
\prop_gput:Nnn \g_pe_thesis_roles_prop {app:a}{appendix}
% \prop_gput:Nnn \g_pe_thesis_roles_prop {ignored}{appendix}
% PE-numbering: next Alph
% PE-numbering: last alph"""
        self.assertEqual(codec.chapter_series(source),
                         {"first":"arabic","app:a":"appendix","next":"Alph","last":"alph"})
        with self.assertRaises(ValueError):
            codec.chapter_series("% PE-numbering: first unknown")

    def test_restart_at_nested_heading(self):
        doc=fixture()
        doc["thesis"][0].update(numbered=True,restart="Alph:3")
        for i,(ident,parent,rule) in enumerate([("child","ch","Roman:4"),("again","ch",None),
                                                ("next",None,None),("plain","next",None)],1):
            node=dict(id=ident,title=ident,parent=parent,level=2 if parent else 1,order=i,body="",numbered=True)
            if rule:node["restart"]=rule
            doc["thesis"].append(node)
        files,local=codec.encode_snapshot(doc)
        back=codec.decode_snapshot(files,local)
        self.assertEqual(back["thesis"],doc["thesis"])
        counter=tex.SectionNumbers({})
        labels={}
        for node in back["thesis"]:
            labels[node["id"]]=counter.advance(node,labels.get(node.get("parent")))
        self.assertEqual(list(labels.values()),["C","C.IV","C.V","D","D.1"])
        self.assertEqual(tex.number_text(27,"alph"),"aa")
        self.assertEqual(tex.number_text(101,"chinese"),"一百零一")
        altered={**files,"main.tex":files["main.tex"].replace("Alph:3","Alph:2")}
        with self.assertRaises(ValueError):codec.decode_snapshot(altered,local)
        for invalid in ["Alph:0","Roman:-1","other:3",{},1]:
            doc["thesis"][0]["restart"]=invalid
            with self.assertRaises(ValueError):codec.encode_snapshot(doc)

    def test_complete_snapshot(self):
        original=fixture()
        files,local=codec.encode_snapshot(original)
        self.assertEqual(codec.decode_snapshot(files,local),dict(original,trash=[]))
        self.assertEqual(codec.encode_snapshot(dict(original,trash=[])),(files,local))
        self.assertNotIn("private", "\n".join(files.values()))
        self.assertNotIn(tex.annotation_path("b"),files)
        self.assertNotIn("annotations/",files["main.tex"])
        self.assertNotIn(r"\PElegacyanchor","".join(files.values()))

    def test_reused_section_metadata_does_not_bypass_field_validation(self):
        original=fixture()
        files,_=codec.encode_snapshot(original)
        original["thesis"][0]["unknown"]="not representable"
        with self.assertRaisesRegex(ValueError,"Unsupported thesis fields"):
            codec.encode_snapshot(original,reuse=files)

    def test_soft_delete_only_changes_note(self):
        original=fixture()
        files,local=codec.encode_snapshot(original)
        path=tex.annotation_path("a")
        active=files[path]
        files[path]=codec.mark_deleted(active,"2026-02-01T00:00:00Z")
        self.assertEqual(files[path].split("\n",1)[1],active)
        projected=codec.decode_snapshot(files,local)
        self.assertEqual(projected["thesis"],original["thesis"])
        self.assertEqual(projected["blocks"],[dict(original["blocks"][0],deletedAt="2026-02-01T00:00:00Z")])
        self.assertEqual(projected["trash"],[])
        self.assertEqual(codec.encode_snapshot(projected),(files,local))
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            for name,value in files.items():
                p=root/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(value.encode("utf-8"))
            self.assertEqual(__import__("test_tex_document").project_state(root)["blocks"],projected["blocks"])
        files[path]=codec.unmark_deleted(files[path])
        self.assertEqual(files[path],active)
        self.assertEqual(codec.decode_snapshot(files,local),dict(original,trash=[]))
        with self.assertRaises(ValueError):codec.unmark_deleted(active)

    def test_legacy_markdown_table(self):
        raw=":::table tbl:a\nCaption\n\n|  A | B |\n| --- | :---: |\n| x | y |\n|  | z |\n:::\n"
        rendered=tex.encode_body(raw)
        self.assertEqual(tex.encode_body(raw),rendered)
        self.assertEqual(tex.decode_body(rendered),raw)
        self.assertIn(r"\begin{longtable}",rendered)
        self.assertIn(r"\PElegacygrid",rendered)

    def test_literal_records(self):
        val=r"C:\a_b\{q\}%$&#~^"+"\n\t\r \u5b57"
        self.assertEqual(list(codec.records(codec.rec("PEasset","x",val))),[("PEasset",["x",val])])
        with self.assertRaises(ValueError):list(codec.records(r"\PEasset{x}{\input{secret}}"))
        with self.assertRaises(ValueError):list(codec.records(r"\PEasset{x}{bad%comment}"))


if __name__=="__main__":unittest.main()
