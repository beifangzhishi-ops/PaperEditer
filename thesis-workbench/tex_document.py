"""First PE-TeX codec: native sections, prose and equations.

The existing editor's body syntax is an in-memory projection only. The
project contains compilable TeX, never a serialized editor document.
"""
from dataclasses import dataclass
import hashlib
from pathlib import Path
import re
import subprocess

from pylatexenc.latexwalker import (
    LatexWalker, LatexCharsNode, LatexMacroNode, LatexMathNode,
    LatexEnvironmentNode, LatexGroupNode,
)
from pylatexenc.macrospec import LatexContextDb, MacroSpec, EnvironmentSpec

from latex_provider import HEADINGS, ESC, OBJECT, prose, math_tex, safe_id
from workspace import replace_bytes

VERSION = 1
IDENT = re.compile(r"[A-Za-z0-9_.:-]{1,160}\Z")
# Windows paths cannot contain ':'; encode IDs injectively in file names.
def section_path(ident):
    if not IDENT.fullmatch(ident):
        raise ValueError("Invalid section identity")
    name = "".join(c if c in "abcdefghijklmnopqrstuvwxyz0123456789-." else
                   "_" + format(ord(c), "02x") for c in ident)
    return "sections/sec-" + name + ".tex"


CONTEXT = LatexContextDb()
CONTEXT.add_context_category("pe", macros=[
    *(MacroSpec(h, "*{") for h in HEADINGS),
    *(MacroSpec(m, "{") for m in (
        "label", "textbf", "emph", "ref", "eqref", "cite", "PEid",
        "PEanchor", "PEendanchor", "title", "textbackslash",
        "textasciitilde", "textasciicircum",
    )),
], environments=[EnvironmentSpec("equation"), EnvironmentSpec("equation*")])

ANCHOR = re.compile(r"\[\[(embed|endembed):([A-Za-z0-9_.:-]+)\]\]")
ESCAPED = {v: k for k, v in ESC.items()}


def nodes(source):
    result, pos, length = LatexWalker(
        source, latex_context=CONTEXT, tolerant_parsing=False
    ).get_latex_nodes()
    if pos != 0 or length != len(source):
        raise ValueError("Incomplete TeX parse")
    return result


def raw(source, node):
    return source[node.pos:node.pos + node.len]


def argument(source, node, i=0):
    arg = node.nodeargd.argnlist[i]
    if not isinstance(arg, LatexGroupNode):
        raise ValueError("Expected braced argument")
    return source[arg.pos + 1:arg.pos + arg.len - 1]


def encode_prose(source):
    parts, at = [], 0
    for match in ANCHOR.finditer(source):
        parts.append(prose(source[at:match.start()]))
        name = "PEanchor" if match[1] == "embed" else "PEendanchor"
        parts.append("\\" + name + "{" + safe_id(match[2]) + "}")
        at = match.end()
    parts.append(prose(source[at:]))
    return "".join(parts)


def decode_nodes(source, items, *, body=False):
    parts = []
    for node in items:
        value = raw(source, node)
        if isinstance(node, LatexCharsNode):
            parts.append(value)
        elif isinstance(node, LatexMathNode):
            parts.append(value)
        elif isinstance(node, LatexMacroNode):
            name = node.macroname
            if value in ESCAPED:
                parts.append(ESCAPED[value])
            elif name in ("textbf", "emph"):
                mark = "**" if name == "textbf" else "*"
                parts.append(mark + decode_prose(argument(source, node)) + mark)
            elif name in ("ref", "eqref", "cite", "PEanchor", "PEendanchor"):
                kind = {"PEanchor": "embed", "PEendanchor": "endembed"}.get(name, name)
                parts.append("[[" + kind + ":" + argument(source, node) + "]]")
            else:
                raise ValueError("Unsupported prose macro: " + name)
        elif body and isinstance(node, LatexEnvironmentNode) and node.environmentname in ("equation", "equation*"):
            unnumbered = node.environmentname.endswith("*")
            env = node.environmentname
            marker = "PEid" if unnumbered else "label"
            prefix = "\\begin{" + env + "}\n\\" + marker + "{"
            suffix = "\\end{" + env + "}"
            if not value.startswith(prefix) or not value.endswith(suffix):
                raise ValueError("Equation must have a stable identity")
            ident, sep, expression = value[len(prefix):-len(suffix)].partition("}\n")
            if not sep or not expression.endswith("\n"):
                raise ValueError("Invalid equation layout")
            safe_id(ident)
            parts.append(":::equation " + ident + (" unnumbered" if unnumbered else "") + "\n" + expression + ":::")
        else:
            raise ValueError("Unsupported TeX node: " + type(node).__name__)
    return "".join(parts)


def decode_prose(source):
    return decode_nodes(source, nodes(source))


def decode_body(source):
    return decode_nodes(source, nodes(source), body=True)


def encode_body(source):
    parts, at = [], 0
    for match in OBJECT.finditer(source):
        parts.append(encode_prose(source[at:match.start()]))
        kind, ident, options, expression = match.groups()
        if kind != "equation" or options not in (None, "", "unnumbered"):
            raise ValueError("Unsupported PE object in first codec: " + kind)
        safe_id(ident)
        unnumbered = options == "unnumbered"
        env = "equation*" if unnumbered else "equation"
        marker = "PEid" if unnumbered else "label"
        parts.append("\\begin{" + env + "}\n\\" + marker + "{" + ident + "}\n"
                     + math_tex(expression) + "\\end{" + env + "}")
        at = match.end()
    parts.append(encode_prose(source[at:]))
    result = "".join(parts)
    if decode_body(result) != source:
        raise ValueError("Body cannot be represented losslessly by this codec")
    return result


def encode_title(title):
    tex = encode_prose(title)
    if decode_prose(tex) != title or "\n" in title:
        raise ValueError("Unsupported title")
    return tex


@dataclass
class Section:
    id: str
    title: str
    level: int
    numbered: bool
    body: str
    header: str
    body_tex: str


def encode_section(node):
    ident = safe_id(node["id"])
    level = node["level"]
    if type(level) is not int or not 1 <= level <= len(HEADINGS):
        raise ValueError("Unsupported heading level")
    numbered = node.get("numbered", True)
    if type(numbered) is not bool:
        raise ValueError("Invalid numbering")
    header = "\\" + HEADINGS[level-1] + ("" if numbered else "*") + "{" + encode_title(node["title"]) + "}\n"
    header += "\\label{" + ident + "}\n"
    return header + encode_body(node["body"])


def decode_section(source):
    items = nodes(source)
    if not items or not isinstance(items[0], LatexMacroNode) or items[0].macroname not in HEADINGS:
        raise ValueError("Expected PE section heading")
    heading = items[0]
    title = decode_prose(argument(source, heading, 1))
    numbered = heading.nodeargd.argnlist[0] is None
    start = heading.pos + heading.len
    match = re.match(r"\n\\label\{([A-Za-z0-9_.:-]+)\}\n", source[start:])
    if not match:
        raise ValueError("Section requires a stable label")
    end = start + match.end()
    tex = source[end:]
    return Section(match[1], title, HEADINGS.index(heading.macroname)+1, numbered,
                   decode_body(tex), source[:end], tex)


PREAMBLE = r"""% PaperEditer TeX v1
\documentclass{ctexbook}
\usepackage{amsmath}
\usepackage{hyperref}
\newcommand{\PEid}[1]{}
\newcommand{\PEanchor}[1]{}
\newcommand{\PEendanchor}[1]{}
\begin{document}
"""
END = "\\end{document}\n"
INCLUDE = re.compile(r"\\input\{(sections/sec-[a-z0-9._-]+\.tex)\}\n")


def project_sources(title, sections):
    paths, files, stack = [], {}, []
    for node in sections:
        path = section_path(node["id"])
        level = node["level"]
        if path in files or level < 1 or level > len(stack)+1:
            raise ValueError("Invalid section tree")
        stack = stack[:level-1]
        parent = stack[-1] if stack else None
        if node.get("parent") != parent:
            raise ValueError("Section order must match its parent")
        stack.append(node["id"])
        paths.append(path)
        files[path] = encode_section(node)
    main = PREAMBLE + "\\title{" + encode_title(title) + "}\n\\maketitle\n"
    main += "".join("\\input{" + path + "}\n" for path in paths) + END
    return {"main.tex": main, **files}


def read_text(path):
    return path.read_bytes().decode("utf-8")


def create_project(root, title, sections, *, git=True):
    """Create only a new project; validate the projection before any write."""
    root = Path(root)
    files = project_sources(title, sections)
    root.mkdir(parents=True, exist_ok=True)
    if any(root.iterdir()):
        raise FileExistsError("Target project directory must be empty")
    for name, source in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(source.encode("utf-8"))
    if git:
        (root / ".gitattributes").write_bytes(b"*.tex text eol=lf\n*.bib text eol=lf\n")
        (root / ".gitignore").write_bytes(b"/main.aux\n/main.log\n/main.out\n/main.toc\n/main.pdf\n/main.xdv\n/main.fls\n/main.fdb_latexmk\n/main.synctex.gz\n")
        subprocess.run(["git", "init", "--initial-branch=main", str(root)],
                       check=True, capture_output=True)
    return read_project(root)


def read_project(root):
    root = Path(root).resolve()
    main = read_text(root / "main.tex")
    if not main.startswith(PREAMBLE) or not main.endswith(END):
        raise ValueError("Not a PE TeX v1 project")
    rest = main[len(PREAMBLE):-len(END)]
    first = nodes(rest)[0]
    if not isinstance(first, LatexMacroNode) or first.macroname != "title":
        raise ValueError("Missing document title")
    title = decode_prose(argument(rest, first))
    rest = rest[first.pos+first.len:]
    if not rest.startswith("\n\\maketitle\n"):
        raise ValueError("Invalid document entry")
    rest = rest[len("\n\\maketitle\n"):]
    result, stack, seen = [], [], set()
    digest = hashlib.sha256(main.encode("utf-8"))
    at = 0
    for match in INCLUDE.finditer(rest):
        if match.start() != at or match[1] in seen:
            raise ValueError("Invalid section list")
        at = match.end()
        seen.add(match[1])
        path = root / match[1]
        if not path.resolve().is_relative_to(root):
            raise ValueError("Section escapes project directory")
        source = read_text(path)
        sec = decode_section(source)
        if section_path(sec.id) != match[1] or sec.level > len(stack)+1:
            raise ValueError("Invalid section path or level")
        stack = stack[:sec.level-1]
        result.append(dict(id=sec.id,title=sec.title,level=sec.level,numbered=sec.numbered,
                           parent=stack[-1] if stack else None,order=len(result),body=sec.body))
        stack.append(sec.id)
        digest.update(match[1].encode("ascii") + b"\0" + source.encode("utf-8"))
    if at != len(rest):
        raise ValueError("Invalid section list")
    return dict(title=title, thesis=result, revision=digest.hexdigest())


def update_body(root, ident, body, expected):
    """Replace one canonical section body; leave all other files untouched."""
    root = Path(root).resolve()
    state = read_project(root)
    if state["revision"] != expected:
        raise ValueError("Project revision changed")
    if not any(n["id"] == ident for n in state["thesis"]):
        raise KeyError(ident)
    path = root / section_path(ident)
    source = read_text(path)
    sec = decode_section(source)
    if sec.body == body:
        return state
    # Do not rewrite noncanonical source or lose external formatting.
    if encode_body(sec.body) != sec.body_tex:
        raise ValueError("Noncanonical body requires source-preserving edit")
    replace_bytes(path, (sec.header + encode_body(body)).encode("utf-8"))
    return read_project(root)
