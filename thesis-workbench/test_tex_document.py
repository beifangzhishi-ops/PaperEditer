"""Synthetic round-trip and native Git project tests."""
import subprocess
import shutil
import tempfile
import unittest
from pathlib import Path

import tex_document as tex


class CodecTests(unittest.TestCase):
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

    def test_unsupported_does_not_silently_drop(self):
        with self.assertRaises(ValueError):
            tex.encode_body(":::figure fig:one\nCaption\n:::\n")
        with self.assertRaises(ValueError):
            tex.encode_body("before <!-- hidden --> after")
        with self.assertRaises(ValueError):
            tex.decode_body(r"\unknown{test}")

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
                             [root / tex.section_path("chapter-one")])
            diff = git("diff","--").decode()
            self.assertIn("-Second.",diff)
            self.assertIn("+Changed.",diff)
            with self.assertRaisesRegex(ValueError,"revision"):
                tex.update_body(root,"chapter-one","Stale",state["revision"])
            # External source edits are visible through the same read API.
            target = root / tex.section_path("chapter-two")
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
                                  ":::equation eq:x\nx=1\n:::\n")]
            tex.create_project(root,"Example",sections,git=False)
            result=subprocess.run(["xelatex","-no-shell-escape","-interaction=nonstopmode",
                                   "-halt-on-error","main.tex"],cwd=root,capture_output=True,
                                   timeout=60)
            self.assertEqual(result.returncode,0,result.stdout.decode(errors="replace")[-4000:])
            self.assertTrue((root/"main.pdf").exists())

    def test_invalid_tree_does_not_create_project(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "invalid"
            with self.assertRaises(ValueError):
                tex.create_project(root,"Test",[dict(id="orphan",level=2,title="Orphan",body="")],git=False)
            self.assertFalse(root.exists())


if __name__ == "__main__":
    unittest.main()
