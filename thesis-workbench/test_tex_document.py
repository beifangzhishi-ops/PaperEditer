"""Synthetic round-trip and native Git project tests."""
import subprocess
import shutil
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

import tex_document as tex


class CodecTests(unittest.TestCase):
    def test_aligned_symbol_rows(self):
        body=("[[embed:note-a]]$A$[[endembed:note-a]]\u2003Area, $\\mathrm{m^2}$.\n\n"
              "$\\rho$\u2003**Density**, [[embed:note-b]]mass per volume[[endembed:note-b]].\n\n"
              "$x$: ordinary prose.\n")
        encoded=tex.encode_body(body)
        self.assertIn(r"\noindent\makebox[.25\linewidth][l]{\PEanchor{note-a}$A$\PEendanchor{note-a}}",encoded)
        self.assertIn(r"\parbox[t]{.75\linewidth}{\textbf{Density}, \PEanchor{note-b}mass per volume\PEendanchor{note-b}.}",encoded)
        self.assertIn("$x$: ordinary prose.",encoded)
        self.assertEqual(tex.decode_body(encoded),body)
        for invalid in (encoded.replace(r".25\linewidth",r".20\linewidth",1),
                        encoded.replace(r"\parbox[t]",r"\parbox[b]",1),
                        encoded.replace(r"\noindent",r"\noindent\noindent",1)):
            with self.subTest(source=invalid),self.assertRaises(ValueError):
                tex.decode_body(invalid)

    def test_prose_and_equations(self):
        body = ("\u5b9e\u9a8c **bold** and *emphasis*, $x^2$; "
                "[[ref:eq:one]] [[cite:test]]; % & # _ ~ ^ { } \\ .\n\n"
                "[[embed:note-one]]Range[[endembed:note-one]].\n\n"
                ":::equation eq:one\n"
                r"\frac{a}{b}=x" "\n:::\n\n"
                ":::equation eq:two unnumbered\n"
                "y=1\n:::\n")
        encoded = tex.encode_body(body)
        self.assertIn(r"\begin{equation*}", encoded)
        self.assertIn(r"\PEid{eq:two}", encoded)
        self.assertIn(r"\label{eq:one}", encoded)
        self.assertEqual(tex.decode_body(encoded), body)

    def test_encoder_does_not_decode_its_output(self):
        body="A **bold** $x$ [[embed:note-a]]text[[endembed:note-a]].\n"
        note=dict(id="note-a",parent=None,level=1,order=0,body="Note.")
        with patch.object(tex,"decode_body",side_effect=AssertionError("Reverse decode")), patch.object(tex,"decode_annotation_header",side_effect=AssertionError("Reverse decode")), patch.object(tex,"decode_prose",side_effect=AssertionError("Reverse decode")):
            encoded=tex.encode_body(body)
            encoded_note=tex.encode_annotation(note)
            self.assertEqual(tex.encode_title("Title"),"Title")
        self.assertEqual(tex.decode_body(encoded),body)
        self.assertEqual(tex.decode_annotation_header(encoded_note).metadata,{k:v for k,v in note.items() if k!="body"})
        for invalid in (r"$\frac{a}{b$", "[[embed:invalid id]]", "[[cite: key]]", ":::figure f\nCaption\nextra ![a](/assets/a.png)\n:::"):
            with self.subTest(invalid=invalid),self.assertRaises(ValueError):
                tex.encode_body(invalid)

    def test_unsupported_does_not_silently_drop(self):
        self.assertEqual(tex.decode_body(tex.encode_body("before <!-- hidden --> after")),
                         "before <!-- hidden --> after")
        with self.assertRaises(ValueError):
            tex.decode_body(r"\unknown{test}")

    def test_empty_figure_roundtrip(self):
        for content in ("", "\n", "\n\n", "\nA note.\n\nSecond note.\n"):
            for caption in ("Caption", ""):
                with self.subTest(content=content,caption=caption):
                    body=":::figure fig:one\n"+caption+"\n"+content+":::\n"
                    encoded=tex.encode_body(body)
                    self.assertIn(r"\label{fig:one}",encoded)
                    self.assertNotIn(r"\includegraphics",encoded)
                    self.assertEqual(tex.decode_body(encoded),body)

    def test_pe_parser_opaque_math_and_boundaries(self):
        raw = ("Inline $\\frac{a_{i}}{b}$ and \\(\\text{\\$}\\).\n\n"
               ":::equation eq:aligned\n"
               "\\begin{aligned} a &= \\frac{1}{2} \\\\\n"
               "b &= \\left\\{x\\right\\} \\end{aligned}\n"
               ":::\n")
        source=tex.encode_body(raw)
        self.assertIn(r"\begin{equation}",source)
        self.assertEqual(tex.decode_body(source), raw)
        # Formula commands do not become semantic PE nodes.
        self.assertEqual(tex.decode_body(r"$\custommath{a}$"),r"$\custommath{a}$")
        for bad in (r"\unknown{test}", r"\textbf{unclosed", r"$\frac{a}{b$",
                    r"\begin{equation}"+"\n"+r"\label{eq:x}"+"\n"+r"\begin{aligned}x\end{cases}"+"\n"+r"\end{equation}",
                    r"\begin{itemize}\item Text\end{itemize}",
                    r"\PEanchor{note}"+ "% non-PE comment"):
            with self.subTest(source=bad),self.assertRaises(ValueError):
                tex.decode_body(bad)

    def test_native_project_and_edit(self):
        sections = [
            dict(id="chapter-one",title="Methods",parent=None,level=1,body="First.\n\nSecond.\n"),
            dict(id="sec:one",title="Setup",parent="chapter-one",level=2,numbered=False,
                 body=":::equation eq:x\nx=1\n:::\n"),
            dict(id="chapter-two",title="Results",parent=None,level=1,body="Results.\n"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "thesis"
            state = tex.create_project(root, "Example", sections)
            self.assertTrue((root / ".git").is_dir())
            self.assertEqual(state["title"], "Example")
            self.assertEqual(state["thesis"], [
                dict(n,numbered=n.get("numbered",True),order=i) for i,n in enumerate(sections)
            ])
            before = {p:p.read_bytes() for p in root.rglob("*.tex")}
            self.assertEqual(tex.update_body(root,"chapter-one",sections[0]["body"],state["revision"]),state)
            self.assertEqual(before,{p:p.read_bytes() for p in root.rglob("*.tex")})
            def git(*args):
                return subprocess.check_output(["git","-C",str(root),*args])
            git("add","main.tex","sections")
            git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-m","baseline")
            changed = tex.update_body(root,"chapter-one","First.\n\nChanged.\n",state["revision"])
            self.assertNotEqual(changed["revision"],state["revision"])
            self.assertEqual([p for p,b in before.items() if p.read_bytes()!=b],
                             [root / tex.section_paths(sections)["chapter-one"]])
            diff = git("diff","--").decode()
            self.assertIn("-Second.",diff)
            self.assertIn("+Changed.",diff)
            with self.assertRaisesRegex(ValueError,"revision"):
                tex.update_body(root,"chapter-one","Stale",state["revision"])
            # External source edits are visible through the same read API.
            target = root / tex.section_paths(sections)["chapter-two"]
            target.write_bytes(target.read_bytes().replace(b"Results.\n",b"New result.\n"))
            self.assertEqual(tex.read_project(root)["thesis"][2]["body"],"New result.\n")

    def test_native_merge(self):
        sections = [
            dict(id="a",title="First",level=1,parent=None,body="Original A.\n"),
            dict(id="b",title="Second",level=1,parent=None,body="Original B.\n"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "project"
            tex.create_project(root, "Example", sections)
            def git(*args):
                return subprocess.check_output(["git","-C",str(root),"-c","user.name=Test",
                    "-c","user.email=test@example.invalid",*args],stderr=subprocess.STDOUT)
            git("add",".")
            git("commit","-m","base")
            git("switch","-c","agent")
            tex.update_body(root,"a","Agent A.\n",tex.read_project(root)["revision"])
            git("commit","-am","agent edits A")
            git("switch","main")
            tex.update_body(root,"b","Human B.\n",tex.read_project(root)["revision"])
            git("commit","-am","human edits B")
            git("merge","--no-edit","agent")
            self.assertEqual([n["body"] for n in tex.read_project(root)["thesis"]],
                             ["Agent A.\n","Human B.\n"])
            self.assertEqual(git("status","--porcelain"),b"")

    @unittest.skipUnless(shutil.which("xelatex"),"XeLaTeX unavailable")
    def test_standard_latex_compiles(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "project"
            sections = [dict(id="ch",title="\u5b9e\u9a8c",level=1,parent=None,
                             body="\u5b9e\u9a8c **text** [[embed:note]]$x$[[endembed:note]].\n\n"
                                  ":::equation eq:x\nx=1\n:::\n"),
                        dict(id="symbols",title="Symbols",level=1,parent=None,numbered=False,
                             body="$A$\u2003Area, $\\mathrm{m^2}$.\n\n$\\rho$\u2003Density, mass per unit volume.\n")]
            tex.create_project(root,"Example",sections,git=False)
            result=subprocess.run(["xelatex","-no-shell-escape","-interaction=nonstopmode",
                                   "-halt-on-error","main.tex"],cwd=root,capture_output=True,
                                   timeout=60)
            self.assertEqual(result.returncode,0,result.stdout.decode(errors="replace")[-4000:])
            self.assertTrue((root/"main.pdf").exists())

    def test_demand_and_invalidation(self):
        sections = [dict(id=ident,title=ident,level=1,parent=None,body=ident+" body.\n")
                    for ident in ("a","b","c")]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "project"
            tex.create_project(root,"Example",sections,git=False)
            reader = tex.ProjectReader(root)
            with patch.object(tex,"decode_body",wraps=tex.decode_body) as decode:
                first = reader.snapshot()
                self.assertEqual(decode.call_count,0)
                self.assertNotIn("body",first.outline()["thesis"][0])
                self.assertEqual([n["id"] for n in first.read(["c","a"])["sections"]],["c","a"])
                self.assertEqual(decode.call_count,2)
                self.assertIs(reader.snapshot(),first)
                first.section("a")
                self.assertEqual(decode.call_count,2)
                p = root / tex.section_paths(sections)["b"]
                p.write_bytes(p.read_bytes().replace(b"b body.",b"b changed."))
                second = reader.snapshot()
                self.assertNotEqual(first.revision,second.revision)
                self.assertEqual(decode.call_count,2)
                self.assertEqual(second.section("b")["body"],"b changed.\n")
                self.assertEqual(first.section("b")["body"],"b body.\n")
                self.assertEqual(decode.call_count,4)
                second.section("c")
                self.assertEqual(decode.call_count,4)
                p = root / "sections/01-a.tex"
                p.write_bytes(p.read_bytes().replace(b"\\chapter{a}",b"\\chapter{A}"))
                third = reader.snapshot()
                self.assertEqual(third.section("a")["title"],"A")
                self.assertEqual(decode.call_count,4)
                third.state()
                self.assertEqual(decode.call_count,4)

    def test_partial_save_only_decodes_target(self):
        sections = [dict(id=ident,title=ident,level=1,parent=None,body=ident+" body.\n")
                    for ident in ("a","b","c")]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "project"
            tex.create_project(root,"Example",sections,git=False)
            reader = tex.ProjectReader(root)
            snapshot = reader.snapshot()
            with patch.object(tex,"decode_body",wraps=tex.decode_body) as decode:
                result = reader.update_body("b","New body.\n",snapshot.revision)
                self.assertEqual([n["id"] for n in result["sections"]],["b"])
                self.assertEqual(result["sections"][0]["body"],"New body.\n")
                self.assertTrue(all("a body." not in c.args[0] and "c body." not in c.args[0]
                                    for c in decode.call_args_list))
                count = decode.call_count
                reader.snapshot().section("b")
                self.assertEqual(decode.call_count,count)
                reader.snapshot().state()
                self.assertEqual(decode.call_count,count+2)

    def test_outline_without_parsing_unsupported_body(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "project"
            tex.create_project(root,"Example",[
                dict(id="a",title="A",level=1,parent=None,body="Valid.")
            ],git=False)
            p = root / "sections/01-a.tex"
            p.write_bytes(p.read_bytes().replace(b"Valid.",b"\\unsupported{"))
            snapshot = tex.ProjectReader(root).snapshot()
            self.assertEqual(snapshot.outline()["thesis"][0]["title"],"A")
            with self.assertRaises((ValueError, tex.ParseError)):
                snapshot.section("a")

    def test_figure_table_roundtrip_and_compile(self):
        import tables
        from PIL import Image
        cap, model = tables.parse(tables.from_markdown("Table caption\n| A | B |\n| --- | --- |\n| value | $x^2$ |"))
        model["cells"][2]["text"]="one\nsecond<br>third"
        model["cells"][2]["edges"]={"bottom":1.5}
        model["note"]="A note."
        model["rows"][1]["height"]=25
        model["cols"][1]["width"]=1.5
        import json
        table=cap+"\n\n"+tables.PREFIX+json.dumps(model,ensure_ascii=False,separators=(",",":"))+"\n"
        figure=(':::figure fig:one\nFigure caption\n\n'
                '![Image A](/assets/a.png "wb-width:42 wb-id:sub-a wb-caption:First") '
                '![Image B](/assets/b.png "wb-caption:Second wb-width:42 wb-id:sub-b")\n\n'
                '![Image A](/assets/a.png "wb-id:sub-c")\n:::\n')
        body=figure+"\n:::figure fig:empty\nPending image\n\nA note.\n:::\n\nSee [[ref:fig:empty]].\n\n:::table table:one\n"+table+":::\n"
        encoded=tex.encode_body(body)
        self.assertIn(r"\includegraphics",encoded)
        self.assertIn(r"\begin{longtable}",encoded)
        self.assertNotIn(tables.PREFIX,encoded)
        self.assertEqual(tex.decode_body(encoded),body)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/"project"
            tex.create_project(root,"Example",[dict(id="ch",title="Test",level=1,parent=None,body=body)],git=False)
            self.assertEqual(tex.read_project(root)["thesis"][0]["body"],body)
            (root/"figures").mkdir()
            for name in ("a.png","b.png"):
                Image.new("RGB",(40,20),"white").save(root/"figures"/name)
            if shutil.which("xelatex"):
                result=subprocess.run(["xelatex","-no-shell-escape","-interaction=nonstopmode",
                    "-halt-on-error","main.tex"],cwd=root,capture_output=True,timeout=60)
                self.assertEqual(result.returncode,0,result.stdout.decode(errors="replace")[-5000:])
                self.assertTrue((root/"main.pdf").exists())

    def test_annotation_files_and_merge(self):
        section=dict(id="ch",title="Example",level=1,parent=None,
                     body="Text [[embed:note-a]]here[[endembed:note-a]].\n")
        note=dict(id="note-a",parent=None,level=1,order=0,number="",file="blocks/note-a.md",
                  source="",body="Private note $x$.\n",annotation=dict(owner="ch",floatOffset=dict(x=14,y=-8)))
        object_note=dict(id="note-b",parent=None,level=1,order=1,body="Object note.",
                         objectBindings=[dict(targetId="eq:a",floatOffset=dict(x=1.25,y=0))])
        free_note=dict(id="note-c",parent=None,level=1,order=2,body="Free note.",
                       freePlacements=[dict(id="place-1",pageId="ch",x=.25,y=80,floatOffset=dict(x=14,y=8))])
        unbound=dict(id="note-d",parent="note-c",level=2,order=3,body="Unbound.",objectBindings=[])
        notes=[note,object_note,free_note,unbound]
        author=dict(created=dict(id="creator",name="\u5f20 & A"),modified=dict(id="editor",name="B_2"))
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/"project"
            state=tex.create_project(root,"Example",[section],annotations=notes,authors={"note-a":author})
            self.assertEqual(state["blocks"],notes)
            self.assertEqual(state["annotationAuthors"],{"note-a":author})
            self.assertNotIn("annotations/",(root/"main.tex").read_text(encoding="utf-8"))
            reader=tex.ProjectReader(root)
            before=reader.snapshot()
            self.assertNotIn("body",before.outline()["blocks"][0])
            self.assertEqual(before.section("note-a"),note)
            files={p:p.read_bytes() for p in root.rglob("*.tex")}
            def git(*args):
                return subprocess.check_output(["git","-C",str(root),"-c","user.name=Test",
                    "-c","user.email=test@example.invalid",*args],stderr=subprocess.STDOUT)
            git("add",".");git("commit","-m","base")
            git("switch","-c","note-edit")
            update=reader.update_body("note-a","New note.",before.revision)
            self.assertEqual(update["sections"][0]["body"],"New note.")
            self.assertEqual([p for p,b in files.items() if p.read_bytes()!=b],
                             [root/tex.annotation_path("note-a")])
            self.assertEqual(reader.snapshot().state()["annotationAuthors"],{"note-a":author})
            self.assertEqual(before.section("note-a"),note)
            git("commit","-am","note edit")
            git("switch","main")
            reader.update_body("ch",section["body"]+"More text.\n",reader.snapshot().revision)
            git("commit","-am","section edit")
            git("merge","--no-edit","note-edit")
            final=tex.read_project(root)
            self.assertEqual(final["blocks"][0]["body"],"New note.")
            self.assertEqual(final["thesis"][0]["body"],section["body"]+"More text.\n")

    def test_annotation_order_and_validation(self):
        a=dict(id="a",parent=None,level=1,order=0,body="A")
        b=dict(id="b",parent=None,level=1,order=0,body="B")
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/"p"
            state=tex.create_project(root,"Example",[],annotations=[b,a],git=False)
            self.assertEqual([n["id"] for n in state["blocks"]],["a","b"])
            with self.assertRaises(ValueError):
                tex.project_sources("Example",[],annotations=[dict(a,parent="missing")])
            with self.assertRaises(ValueError):
                tex.encode_annotation(dict(a,annotation={"owner":"ch","unknown":1}))

    def test_invalid_tree_does_not_create_project(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "invalid"
            with self.assertRaises(ValueError):
                tex.create_project(root,"Test",[dict(id="orphan",level=2,title="Orphan",body="")],git=False)
            self.assertFalse(root.exists())


if __name__ == "__main__":
    unittest.main()
