"""Synthetic round-trip and native Git project tests."""
import subprocess
import shutil
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

import tex_document as tex


def fixture_project(root,title,sections,*,git=True,annotations=(),authors=None):
    files=tex.project_sources(title,sections,annotations=annotations,authors=authors)
    root.mkdir(parents=True)
    for name,source in files.items():
        p=root/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(source.encode("utf-8"))
    if git:
        subprocess.run(["git","init","--initial-branch=main",str(root)],check=True,capture_output=True)
    return project_state(root)


def project_state(root):
    import hashlib
    main=(root/"main.tex").read_text(encoding="utf-8")
    title,paths=tex.decode_entry(main)
    headings=tex.native_headings(main)
    nodes=[];stack=[];seen=set();notes=[];authors={}
    digest=hashlib.sha256(main.encode())
    for name in paths:
        source=(root/name).read_text(encoding="utf-8")
        digest.update(source.encode())
        section=tex.decode_section(source,headings)
        stack=stack[:section.level-1]
        nodes.append(dict(id=section.id,title=section.title,level=section.level,numbered=section.numbered,
                          parent=stack[-1] if stack else None,order=len(nodes),body=section.body))
        stack.append(section.id);seen.add(section.id)
    for p in sorted((root/"annotations").glob("*.tex")):
        source=p.read_text(encoding="utf-8");digest.update(source.encode())
        header=tex.decode_annotation_header(source)
        n=dict(header.metadata,body=tex.decode_body(header.body_tex))
        notes.append((n,None))
        if header.author is not None:authors[n["id"]]=header.author
    from document_core import derive_text_owners
    derive_text_owners(dict(thesis=nodes,blocks=[n for n,_ in notes]))
    return dict(title=title,revision=digest.hexdigest(),thesis=nodes,
                blocks=[n for n,_ in tex.annotation_order(notes,seen)],annotationAuthors=authors)


def edit_source(root,ident,body,expected):
    state=project_state(root)
    if state["revision"]!=expected:raise ValueError("Project revision changed")
    sections=state["thesis"]
    if ident in {n["id"] for n in sections}:
        node=next(n for n in sections if n["id"]==ident)
        path=root/tex.section_paths(sections)[ident]
        headings=tex.native_headings((root/"main.tex").read_text(encoding="utf-8"))
        if node["body"]!=body:path.write_bytes(tex.encode_section(dict(node,body=body),headings).encode("utf-8"))
    else:
        node=next(n for n in state["blocks"] if n["id"]==ident)
        path=root/tex.annotation_path(ident)
        if node["body"]!=body:path.write_bytes(tex.encode_annotation(dict(node,body=body),state["annotationAuthors"].get(ident)).encode("utf-8"))
    return project_state(root)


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
        for layout in (encoded.replace(r".25\linewidth",r".20\linewidth",1),
                       encoded.replace(r"\parbox[t]",r"\parbox[b]",1)):
            self.assertEqual(tex.decode_body(layout),body)
        with self.assertRaises(ValueError):
            tex.decode_body(encoded.replace(r"\noindent",r"\noindent\noindent",1))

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
        for invalid in ("[[embed:invalid id]]", "[[cite: key]]", ":::figure f\nCaption\nextra ![a](/assets/a.png)\n:::"):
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
            state = fixture_project(root, "Example", sections)
            self.assertTrue((root / ".git").is_dir())
            self.assertEqual(state["title"], "Example")
            self.assertEqual(state["thesis"], [
                dict(n,numbered=n.get("numbered",True),order=i) for i,n in enumerate(sections)
            ])
            before = {p:p.read_bytes() for p in root.rglob("*.tex")}
            self.assertEqual(edit_source(root,"chapter-one",sections[0]["body"],state["revision"]),state)
            self.assertEqual(before,{p:p.read_bytes() for p in root.rglob("*.tex")})
            def git(*args):
                return subprocess.check_output(["git","-C",str(root),*args])
            git("add","main.tex","sections")
            git("-c","user.name=Test","-c","user.email=test@example.invalid","commit","-m","baseline")
            changed = edit_source(root,"chapter-one","First.\n\nChanged.\n",state["revision"])
            self.assertNotEqual(changed["revision"],state["revision"])
            self.assertEqual([p for p,b in before.items() if p.read_bytes()!=b],
                             [root / tex.section_paths(sections)["chapter-one"]])
            diff = git("diff","--").decode()
            self.assertIn("-Second.",diff)
            self.assertIn("+Changed.",diff)
            with self.assertRaisesRegex(ValueError,"revision"):
                edit_source(root,"chapter-one","Stale",state["revision"])
            # External source edits are visible through the same read API.
            target = root / tex.section_paths(sections)["chapter-two"]
            target.write_bytes(target.read_bytes().replace(b"Results.\n",b"New result.\n"))
            self.assertEqual(project_state(root)["thesis"][2]["body"],"New result.\n")

    def test_native_merge(self):
        sections = [
            dict(id="a",title="First",level=1,parent=None,body="Original A.\n"),
            dict(id="b",title="Second",level=1,parent=None,body="Original B.\n"),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "project"
            fixture_project(root, "Example", sections)
            def git(*args):
                return subprocess.check_output(["git","-C",str(root),"-c","user.name=Test",
                    "-c","user.email=test@example.invalid",*args],stderr=subprocess.STDOUT)
            git("add",".")
            git("commit","-m","base")
            git("switch","-c","agent")
            edit_source(root,"a","Agent A.\n",project_state(root)["revision"])
            git("commit","-am","agent edits A")
            git("switch","main")
            edit_source(root,"b","Human B.\n",project_state(root)["revision"])
            git("commit","-am","human edits B")
            git("merge","--no-edit","agent")
            self.assertEqual([n["body"] for n in project_state(root)["thesis"]],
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
            fixture_project(root,"Example",sections,git=False)
            result=subprocess.run(["xelatex","-no-shell-escape","-interaction=nonstopmode",
                                   "-halt-on-error","main.tex"],cwd=root,capture_output=True,
                                   timeout=60)
            self.assertEqual(result.returncode,0,result.stdout.decode(errors="replace")[-4000:])
            self.assertTrue((root/"main.pdf").exists())

    @unittest.skipUnless(shutil.which("xelatex"), "requires XeLaTeX")
    def test_multipage_table_registers_only_the_first_page(self):
        body=":::table tab:long\nLong demo\n| Heading | Value |\n| --- | --- |\n"+"| a | b |\n"*80+":::\n"
        encoded=tex.encode_body(body)
        self.assertEqual(encoded.count("Heading"),1)
        first, repeat=encoded.split(r"\endfirsthead")
        self.assertIn(r"\caption{Long demo}\label{tab:long}",first)
        self.assertIn(r"续表~\thetable",repeat)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            source=tex.PREAMBLE.split(r"\input{figure-layout.tex}")[0]
            source+=r"\setlength{\textheight}{440pt}\begin{document}\listoftables\clearpage"+"\n"
            source+=r"Start\label{before}\par\vspace*{315pt}"+"\n"
            short=":::table tab:short\nShort demo\n| A | B |\n| --- | --- |\n"+"| c | d |\n"*6+":::\n"
            source+=tex.encode_body(short)+r"\label{after}\clearpage"+"\n"
            source+=r"Start\par\vspace*{360pt}\noindent One\\Two\\Three\\Four\\Last\label{tail}\par"+"\n"
            across=short.replace("tab:short","tab:across")
            source+=tex.encode_body(across)+r"\clearpage"+"\n"
            (root/"main.tex").write_text(source+encoded+r"\end{document}",encoding="utf-8")
            for _ in range(2):
                result=subprocess.run(["xelatex","-no-shell-escape","-interaction=nonstopmode",
                    "-halt-on-error","main.tex"],cwd=root,capture_output=True,timeout=60)
                self.assertEqual(result.returncode,0,result.stdout[-2000:])
            self.assertEqual((root/"main.lot").read_text(encoding="utf-8").count("Long demo"),1)
            aux=(root/"main.aux").read_text(encoding="utf-8")
            self.assertEqual(aux.count(r"\newlabel{tab:long}"),1)
            def page(label):
                return aux.split(r"\newlabel{"+label+"}{{")[1].split("}{")[1].split("}")[0]
            self.assertNotEqual(page("before"),page("tab:short"))
            self.assertEqual(page("tab:short"),page("after"))
            self.assertEqual(page("tail"),page("tab:across"))

    def test_read_uses_pe_fields_independently_of_table_box_widths(self):
        body=":::table tab:demo\n示例\n| A | B |\n| --- | --- |\n| C | D |\n:::\n"
        current=tex.encode_body(body)
        changed=current.replace(r"\tabcolsep\relax",r"\tabcolsep-3pt\relax")
        self.assertNotEqual(current,changed)
        with patch.object(tex,"encode_table",side_effect=AssertionError("Reader invoked writer")):
            self.assertEqual(tex.decode_body(changed),body)
            with self.assertRaisesRegex(ValueError,"PEtablemeta"):
                tex.decode_body(changed.replace(next(line for line in changed.splitlines() if line.startswith(r"\PEtablemeta")),"",1))

    def test_figure_table_roundtrip_and_compile(self):
        import tables
        from PIL import Image
        cap, model = tables.parse(tables.from_markdown("Table caption\n| A | B |\n| --- | --- |\n| value | $x^2$ |"))
        model["cells"][2]["text"]="one\n\nsecond<br>third\n$x$"
        model["cells"][2]["edges"]={"bottom":1.5}
        model["note"]="A note."
        model["rows"][1]["height"]=25
        model["cols"][1]["width"]=1.5
        import json
        table=cap+"\n\n"+tables.PREFIX+json.dumps(model,ensure_ascii=False,separators=(",",":"))+"\n"
        figure=(':::figure fig:one\nFigure caption\n\n'
                '![Image A](/assets/a.png "wb-width:42 wb-id:sub-a wb-caption:%24x_1%24%20%26%2050%25") '
                '![Image B](/assets/b.png "wb-caption:%24y%24 wb-width:42 wb-id:sub-b")\n\n'
                '![Image A](/assets/a.png "wb-id:sub-c")\n:::\n')
        body=figure+"\n:::figure fig:empty\nPending image\n\nA note.\n:::\n\nSee [[ref:fig:empty]].\n\n:::table table:one\n"+table+":::\n"
        encoded=tex.encode_body(body)
        self.assertIn(r"\includegraphics",encoded)
        self.assertIn(r"\PEsubcaption{$x_1$ \& 50\%}",encoded)
        edited=tex.encode_body(tex.decode_body(encoded).replace('%24x_1%24','%24z%24'))
        self.assertIn(r"\PEsubcaption{$y$}",edited)
        self.assertIn(r"\PEsubcaption{$z$ \& 50\%}",edited)
        self.assertIn(r"one\PEcellbreak{}\PEcellbreak{}second\PEcellhtmlbreak{}third\PEcellbreak{}$x$",encoded)
        self.assertIn(r"\begin{longtable}",encoded)
        self.assertNotIn(tables.PREFIX,encoded)
        self.assertEqual(tex.decode_body(encoded),body)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/"project"
            fixture_project(root,"Example",[dict(id="ch",title="Test",level=1,parent=None,body=body)],git=False)
            self.assertEqual(project_state(root)["thesis"][0]["body"],body)
            (root/"figures").mkdir()
            for name in ("a.png","b.png"):
                Image.new("RGB",(40,20),"white").save(root/"figures"/name)
            if shutil.which("xelatex"):
                result=subprocess.run(["xelatex","-no-shell-escape","-interaction=nonstopmode",
                    "-halt-on-error","main.tex"],cwd=root,capture_output=True,timeout=60)
                self.assertEqual(result.returncode,0,result.stdout.decode(errors="replace")[-5000:])
                self.assertTrue((root/"main.pdf").exists())

    def test_document_page_is_only_valid_as_a_free_placement_page(self):
        place=dict(id="place-root",pageId="@document",x=0,y=60,floatOffset=dict(x=-2,y=8))
        note=dict(id="root-note",parent=None,level=1,order=0,body="Free note.\n",freePlacements=[place])
        for current in (note,dict(note,deletedAt="2026-01-01T00:00:00Z")):
            source=tex.encode_annotation(current)
            self.assertIn(r"\PEfreeplacement{place-root}{@document}",source)
            header=tex.decode_annotation_header(source)
            self.assertEqual(dict(header.metadata,body=tex.decode_body(header.body_tex)),current)
        for bad in (source.replace("@document","@another"),source.replace("place-root","@document"),
                    source.replace("root-note","@document")):
            with self.assertRaisesRegex(ValueError,"Invalid LaTeX identifier"):
                tex.decode_annotation_header(bad)
        with self.assertRaisesRegex(ValueError,"Invalid LaTeX identifier"):
            tex.encode_annotation(dict(note,freePlacements=[dict(place,pageId="@other")]))
        with self.assertRaisesRegex(ValueError,"Invalid LaTeX identifier"):
            tex.encode_body("[[ref:@document]]")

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
            state=fixture_project(root,"Example",[section],annotations=notes,authors={"note-a":author})
            self.assertEqual(state["blocks"],notes)
            self.assertEqual(state["annotationAuthors"],{"note-a":author})
            self.assertNotIn("annotations/",(root/"main.tex").read_text(encoding="utf-8"))
            before=project_state(root)
            self.assertEqual(before["blocks"][0],note)
            files={p:p.read_bytes() for p in root.rglob("*.tex")}
            def git(*args):
                return subprocess.check_output(["git","-C",str(root),"-c","user.name=Test",
                    "-c","user.email=test@example.invalid",*args],stderr=subprocess.STDOUT)
            git("add",".");git("commit","-m","base")
            git("switch","-c","note-edit")
            update=edit_source(root,"note-a","New note.",before["revision"])
            self.assertEqual(update["blocks"][0]["body"],"New note.")
            self.assertEqual([p for p,b in files.items() if p.read_bytes()!=b],
                             [root/tex.annotation_path("note-a")])
            self.assertEqual(project_state(root)["annotationAuthors"],{"note-a":author})
            self.assertEqual(before["blocks"][0],note)
            git("commit","-am","note edit")
            git("switch","main")
            edit_source(root,"ch",section["body"]+"More text.\n",project_state(root)["revision"])
            git("commit","-am","section edit")
            git("merge","--no-edit","note-edit")
            final=project_state(root)
            self.assertEqual(final["blocks"][0]["body"],"New note.")
            self.assertEqual(final["thesis"][0]["body"],section["body"]+"More text.\n")

    def test_annotation_order_and_validation(self):
        a=dict(id="a",parent=None,level=1,order=0,body="A")
        b=dict(id="b",parent=None,level=1,order=0,body="B")
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/"p"
            state=fixture_project(root,"Example",[],annotations=[b,a],git=False)
            self.assertEqual([n["id"] for n in state["blocks"]],["a","b"])
            with self.assertRaises(ValueError):
                tex.project_sources("Example",[],annotations=[dict(a,parent="missing")])
            with self.assertRaises(ValueError):
                tex.encode_annotation(dict(a,annotation={"owner":"ch","unknown":1}))

    def test_invalid_tree_does_not_create_project(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "invalid"
            with self.assertRaises(ValueError):
                fixture_project(root,"Test",[dict(id="orphan",level=2,title="Orphan",body="")],git=False)
            self.assertFalse(root.exists())


if __name__ == "__main__":
    unittest.main()
