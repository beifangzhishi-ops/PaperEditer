"""First PE-TeX codec: native sections, prose and equations.

The existing editor's body syntax is an in-memory projection only. The
project contains compilable TeX, never a serialized editor document.
"""
from dataclasses import dataclass, field
import hashlib
from paragraphs import prose_spans
import copy
import math
import json
from urllib.parse import quote, unquote
from pathlib import Path
import re
import unicodedata

from pe_tex_parser import (
    parse, Text, Macro, Math, Environment, Group, ParseError,
)

from functools import lru_cache
from document_core import free_page_id, safe_id, validate_node_fields
from latex_provider import SHARED_MATH, HEADINGS, ESC, OBJECT, IMAGE, ROOT, Converter, escape, prose, math_tex
from latex_provider import SYMBOL_SEPARATOR, body_prose, INLINE, REFERENCE, EMBED, citation_key, subcaption_tex
import tables

VERSION = 1
IDENT = re.compile(r"[A-Za-z0-9_.:-]{1,160}\Z")
# Windows paths cannot contain ':'; encode IDs injectively in file names.
def section_path(ident):
    if not IDENT.fullmatch(ident):
        raise ValueError("Invalid section identity")
    name = "".join(c if c in "abcdefghijklmnopqrstuvwxyz0123456789-." else
                   "_" + format(ord(c), "02x") for c in ident)
    return "sections/sec-" + name + ".tex"


ANCHOR = re.compile(r"\[\[(embed|endembed):([A-Za-z0-9_.:-]+)\]\]|<!--.*?-->", re.S)
ESCAPED = {v: k for k, v in ESC.items()}


def nodes(source, *, first_only=False):
    return parse(source, first_only=first_only)


def raw(source, node):
    return source[node.pos:node.pos + node.len]


def argument(source, node, i=0):
    arg = node.nodeargd.argnlist[i]
    if not isinstance(arg, Group):
        raise ValueError("Expected braced argument")
    return source[arg.pos + 1:arg.pos + arg.len - 1]


def encode_inline(source):
    if EMBED.search(source):
        raise ValueError("Invalid annotation marker")
    parts, at = [], 0
    for match in INLINE.finditer(source):
        parts.append(escape(source[at:match.start()]))
        value=match[0]
        ref=REFERENCE.fullmatch(value)
        if ref:
            keys=ref[2].split(',') if ref[1]=='cite' else [ref[2]]
            validate=citation_key if ref[1]=='cite' else safe_id
            parts.append(command(ref[1],','.join(validate(key) for key in keys)))
        elif value.startswith('**'):
            parts.append(command('textbf',encode_inline(value[2:-2])))
        elif value.startswith('*'):
            parts.append(command('emph',encode_inline(value[1:-1])))
        else:
            parts.append(math_tex(value))
        at=match.end()
    parts.append(escape(source[at:]))
    return ''.join(parts)


def encode_prose(source):
    parts, at = [], 0
    for match in ANCHOR.finditer(source):
        parts.append(encode_inline(source[at:match.start()]))
        if match[1] is None:
            parts.append(command("PEhidden",escape(match[0][4:-3])))
        else:
            name = "PEanchor" if match[1] == "embed" else "PEendanchor"
            parts.append("\\" + name + "{" + safe_id(match[2]) + "}")
        at = match.end()
    parts.append(encode_inline(source[at:]))
    return "".join(parts)


def decode_nodes(source, items, *, layout=None):
    body = layout is not None
    parts = []
    i = 0
    while i < len(items):
        node = items[i]
        i += 1
        value = raw(source, node)
        if isinstance(node, Text):
            if re.search(r"[&#_^~]",value):raise ValueError("Unescaped special character in prose")
            parts.append(value)
        elif isinstance(node, Math):
            parts.append(value)
        elif isinstance(node, Macro):
            name = node.macroname
            if body and name == "noindent":
                pair = items[i:i+2]
                if len(pair) != 2 or any(not isinstance(n, Macro) for n in pair) or [n.macroname for n in pair] != ["makebox", "parbox"]:
                    raise ValueError("Expected aligned symbol paragraph")
                label, meaning = pair
                row = decode_arg(source,label,2)+SYMBOL_SEPARATOR+decode_arg(source,meaning,2)
                end = meaning.pos+meaning.len
                if (node.pos and source[node.pos-2:node.pos]!="\n\n") or (source[end:] not in ("", "\n") and not source.startswith("\n\n",end)):
                    raise ValueError("Invalid aligned symbol paragraph")
                parts.append(row)
                i += 2
            elif body and name == "PEfigure":
                parts.append(decode_figure(source, node))
                layout.append((parts[-1],value))
            elif name in ("PEcellbreak", "PEcellhtmlbreak", "PEcellpipe"):
                parts.append({"PEcellbreak":"\n", "PEcellhtmlbreak":"<br>", "PEcellpipe":r"\|"}[name])
            elif value in ESCAPED:
                parts.append(ESCAPED[value])
            elif name in ("textbf", "emph"):
                mark = "**" if name == "textbf" else "*"
                parts.append(mark + decode_arg(source, node) + mark)
            elif name == "PEhidden":
                parts.append("<!--"+decode_arg(source,node)+"-->")
            elif name in ("ref", "eqref", "cite", "PEanchor", "PEendanchor"):
                kind = {"PEanchor": "embed", "PEendanchor": "endembed"}.get(name, name)
                parts.append("[[" + kind + ":" + argument(source, node) + "]]")
            else:
                raise ValueError("Unsupported prose macro: " + name)
        elif body and isinstance(node, Environment) and node.environmentname == "PEtable":
            parts.append(decode_table(source,node))
            layout.append((parts[-1],value))
        elif body and isinstance(node, Environment) and node.environmentname in ("equation", "equation*"):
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
            layout.append((parts[-1], value))
        else:
            raise ValueError("Unsupported TeX node: " + type(node).__name__)
    return "".join(parts)


PLAIN_TEX = re.compile(r"[\\{}$%&#_^~]")
ESCAPE_ALTERNATION = "|".join(re.escape(k) for k in sorted(ESCAPED,key=len,reverse=True))
LITERAL_ESCAPE = re.compile(ESCAPE_ALTERNATION)
LITERAL_REMAINDER = PLAIN_TEX

def literal_projection(source):
    """Fast path only for escaped literal text, not general TeX."""
    if not PLAIN_TEX.search(source):
        return source
    result=[]
    at=0
    for match in LITERAL_ESCAPE.finditer(source):
        gap=source[at:match.start()]
        if LITERAL_REMAINDER.search(gap):
            return None
        result.extend((gap,ESCAPED[match[0]]))
        at=match.end()
    gap=source[at:]
    if LITERAL_REMAINDER.search(gap):
        return None
    result.append(gap)
    return "".join(result)


def decode_prose(source):
    literal=literal_projection(source)
    if literal is not None:return literal
    return decode_nodes(source, nodes(source))


def decode_arg(source,node,i=0):
    arg=node.nodeargd.argnlist[i]
    if not isinstance(arg,Group):
        raise ValueError("Expected braced argument")
    return decode_nodes(source,arg.nodelist)


@lru_cache(maxsize=512)
def decode_body_layout(source):
    """Decode the body independently of nonprinting paragraph identities."""
    source = PARAGRAPH_MARK.sub("", source)
    literal=literal_projection(source)
    if literal is not None:return literal,()
    layout=[]
    body=decode_nodes(source,nodes(source),layout=layout)
    return body,tuple(layout)


def decode_body(source):
    return decode_body_layout(source)[0]


def command(name, *args):
    return "\\" + name + "".join("{" + str(a) + "}" for a in args)


def macros(items, name):
    """Find semantic markers inside real layout groups, not inside math."""
    for n in items:
        if isinstance(n, Macro):
            if n.macroname == name:
                yield n
                continue
            for a in getattr(n.nodeargd, "argnlist", ()) or ():
                if isinstance(a,Group):
                    yield from macros(a.nodelist,name)
        elif isinstance(n,(Environment,Group)):
            yield from macros(n.nodelist,name)


def one(items, name):
    found=list(macros(items,name))
    if len(found)!=1:
        raise ValueError("Expected one "+name)
    return found[0]


def args(source,node):
    return [argument(source,node,i) for i in range(len(node.nodeargd.argnlist))]


class FigureCodec(Converter):
    def __init__(self):
        pass

    def image(self, mark, graphic=None):
        # Converter.figure calls image(key) to produce the actual graphics path,
        # then codec.image(mark, graphic) to add only editor-specific metadata.
        if graphic is None:
            if not re.fullmatch(r"[A-Za-z0-9_.-]+", mark) or mark in (".",".."):
                raise ValueError("Unsupported asset name")
            return "figures/"+mark
        alt=mark[0][2:mark[0].index("]")]
        metadata=mark[2] or ""
        # The visible subcaption is written exactly once, as native LaTeX.
        metadata=re.sub(r"(?<=wb-caption:)[^\s\"]*","",metadata)
        metadata=re.sub(r"(?<=wb-id:)[^\s\"]+","",metadata)
        return command("PEimage",escape(alt),escape(metadata),"1" if mark[2] is not None else "0",graphic)

    def caption(self, value):
        return encode_prose(value)

    def subcaption(self, value):
        return command("PEsubcaption",subcaption_tex(value))

    def note(self,value):
        return command("PEfignote",encode_prose(value))


def encode_figure(ident, body):
    cap, sep, rest=body.partition("\n")
    if not sep or (rest and not rest.endswith("\n")):
        raise ValueError("Invalid figure body")
    for line in rest.splitlines():
        images=list(IMAGE.finditer(line))
        if images:
            if ' '.join(m[0] for m in images)!=line:
                raise ValueError("Invalid image row")
            for image in images:
                meta=image[2] or ""
                caps=re.findall(r"(?:^|\s)wb-caption:([^\s\"]*)",meta)
                if meta.count('wb-caption:')!=len(caps) or len(caps)>1:
                    raise ValueError("Invalid subcaption metadata")
                if caps and quote(unquote(caps[0]),safe="~!*'()-._")!=caps[0]:
                    raise ValueError("Invalid subcaption encoding")
        elif not line.strip() and line:
            raise ValueError("Invalid blank figure row")
    shape="".join("I" if IMAGE.search(line) else "N" if line.strip() else "B"
                  for line in rest.splitlines())
    codec=FigureCodec()
    rendered=codec.figure(safe_id(ident),cap,rest,codec=codec)
    # Preserve editor blank rows without a second copy of the figure.
    return rendered[:-1]+command("PEfigshape",shape)+"\n}"


def decode_figure(source,node):
    cap, labels, content=node.nodeargd.argnlist
    label_nodes=iter(macros(labels.nodelist,"label"))
    ident=safe_id(argument(source,next(label_nodes)))
    sublabels=iter([*label_nodes,*macros(content.nodelist,"label")])
    inside=content.nodelist
    shape=argument(source,one(inside,"PEfigshape"))
    image_rows=[]
    for row in macros(inside,"PEfigurerow"):
        row_nodes=row.nodeargd.argnlist[0].nodelist
        image_nodes=list(macros(row_nodes,"PEimage"))
        caption_nodes=list(macros(row_nodes,"PEsubcaption"))
        caps=iter(caption_nodes)
        marks=[]
        for im in image_nodes:
            alt,meta=decode_arg(source,im,0),decode_arg(source,im,1)
            present=argument(source,im,2)
            sub=next(sublabels,None)
            if sub is None:
                raise ValueError("Missing subfigure label in "+ident)
            subid=safe_id(argument(source,sub))
            meta=meta.replace("wb-id:", "wb-id:"+subid, 1)
            graphic=im.nodeargd.argnlist[3]
            g=one(graphic.nodelist,"includegraphics")
            path=argument(source,g,1)
            if not path.startswith("figures/"):
                raise ValueError("Invalid figure asset path")
            key=path[len("figures/"):]
            if not re.fullmatch(r"[A-Za-z0-9_.-]+",key) or key in (".",".."):
                raise ValueError("Invalid asset name")
            if present not in ("0","1") or present=="0" and meta:
                raise ValueError("Invalid image metadata")
            if "wb-caption:" in meta:
                caption=decode_arg(source,next(caps))
                encoded=quote(caption,safe="~!*'()-._")
                meta=meta.replace("wb-caption:","wb-caption:"+encoded,1)
            marks.append("!["+alt+"](/assets/"+key+(' "'+meta+'"' if present=="1" else "")+")")
        if next(caps,None) is not None:
            raise ValueError("Unexpected subcaption")
        if marks:image_rows.append(" ".join(marks))
    if next(sublabels,None) is not None:raise ValueError("Extra subfigure label in "+ident)
    note_nodes=list(macros(inside,"PEfignote"))
    notes=decode_arg(source,note_nodes[0]).split("\n") if note_nodes else []
    if len(note_nodes)>1:
        raise ValueError("Duplicate figure note")
    im_iter, note_iter=iter(image_rows),iter(notes)
    lines=[]
    for token in shape:
        if token=="I":lines.append(next(im_iter))
        elif token=="N":lines.append(next(note_iter))
        elif token=="B":lines.append("")
        else:raise ValueError("Invalid figure row shape")
    if next(im_iter,None) is not None or next(note_iter,None) is not None:
        raise ValueError("Incomplete figure row shape")
    body=decode_arg(source,node,0)+"\n"+"".join(line+"\n" for line in lines)
    return ":::figure "+ident+"\n"+body+":::"


class TableCodec:
    def text(self,value):
        parts=re.split(r"(\n|<br>|\\\|)",value)
        tokens={"\n":r"\PEcellbreak{}","<br>":r"\PEcellhtmlbreak{}",r"\|":r"\PEcellpipe{}"}
        return "".join(tokens[p] if p in tokens else encode_prose(p) for p in parts)

    def cell(self,cell,text):
        edges=cell.get("edges")
        e="-" if edges is None else "+"+",".join(k+"="+str(v) for k,v in edges.items())
        return command("PEcell",safe_id(cell["id"]),cell["r"],cell["c"],cell["rs"],cell["cs"],
                       cell["align"],cell["valign"],e,text)

    def note(self,text):
        return command("PEtablenote",text)


def legacy_table_layout(body,ident):
    """Retain old Markdown spacing/separators, but store cell text only once."""
    cap,model=tables.parse(tables.from_markdown(body))
    # Older Markdown tables have no cell identities. Synthesize deterministic
    # IDs for TeX layout; they do not enter the legacy Markdown projection.
    for kind,items in (("row",model["rows"]),("col",model["cols"]),("cell",model["cells"])):
        for i,item in enumerate(items):
            item["id"]=hashlib.sha256(f"{ident}:{kind}:{i}".encode("utf-8")).hexdigest()[:32]
    rest=body.partition("\n")[2]
    row=0;shape=[];count=0
    for line in rest.splitlines(keepends=True):
        if not line.strip():
            shape.append(line)
            continue
        if row==1:
            # The alignment row is all punctuation/spacing.
            if not re.fullmatch(r"[ \t|:\-\r\n]+",line):
                raise ValueError("Unsupported Markdown separator")
            shape.append(line)
        else:
            match=re.fullmatch(r"([ \t]*\|)(.*?)(\|[ \t]*(?:\r?\n)?)",line)
            if not match:raise ValueError("Unsupported Markdown row")
            fields=re.split(r"(?<!\\)\|",match[2])
            out=[]
            for field in fields:
                leading=len(field)-len(field.lstrip())
                trailing=len(field)-len(field.rstrip()) if field.strip() else 0
                out.append(field[:leading]+"@"+(field[len(field)-trailing:] if trailing else ""))
                count+=1
            shape.append(match[1]+"|".join(out)+match[3])
        row+=1
    layout="".join(shape)
    if count!=len(model["cells"]) or not re.fullmatch(r"[ \t|:@\-\r\n]*",layout):
        raise ValueError("Unsupported legacy grid layout")
    return cap,model,layout


def encode_table(ident,body):
    parsed=tables.parse(body)
    layout=None
    if parsed is None:
        cap,model,layout=legacy_table_layout(body,ident)
    else:
        cap,model=parsed
    if model["v"]!=1:
        raise ValueError("Unsupported table version")
    meta=command("PEtablemeta",model["header"],model["width"],model["style"])
    lines=[r"\begin{PEtable}",meta]
    if layout is not None:lines.append(command("PElegacygrid",layout))
    lines.extend(command("PErow",safe_id(r["id"]),r["height"]) for r in model["rows"])
    lines.extend(command("PEcol",safe_id(c["id"]),c["width"]) for c in model["cols"])
    lines.append(tables.latex(model,cap,safe_id(ident),encode_prose,codec=TableCodec()))
    lines.append(r"\end{PEtable}")
    return "\n".join(lines)


def number(value):
    return int(value) if re.fullmatch(r"-?[0-9]+",value) else float(value)


def decode_table(source,node):
    items=node.nodelist
    header,width,style=args(source,one(items,"PEtablemeta"))
    rows=[dict(id=i,height=number(h)) for i,h in (args(source,n) for n in macros(items,"PErow"))]
    cols=[dict(id=i,width=number(w)) for i,w in (args(source,n) for n in macros(items,"PEcol"))]
    cells={}
    for n in macros(items,"PEcell"):
        i,r,c,rs,cs,a,v,e,text=args(source,n)
        cell=dict(id=i,r=int(r),c=int(c),rs=int(rs),cs=int(cs),text=decode_arg(source,n,8),align=a,valign=v)
        if e.startswith("+"):
            cell["edges"]={k:number(w) for k,w in (x.split("=") for x in e[1:].split(",") if x)}
        elif e!="-":raise ValueError("Invalid cell edges")
        if i in cells:raise ValueError("Duplicate cell ID")
        cells[i]=cell
    note_nodes=list(macros(items,"PEtablenote"))
    if len(note_nodes)>1:raise ValueError("Duplicate table note")
    note=decode_arg(source,note_nodes[0]) if note_nodes else ""
    model=dict(v=1,rows=rows,cols=cols,header=int(header),width=number(width),style=style,
               note=note,cells=list(cells.values()))
    tables.validate(model)
    cap=decode_arg(source,one(items,"caption"))
    ident=safe_id(argument(source,one(items,"label")))
    old=list(macros(items,"PElegacygrid"))
    if old:
        if len(old)!=1:raise ValueError("Duplicate legacy grid layout")
        layout=argument(source,old[0])
        if not re.fullmatch(r"[ \t|:@\-\r\n]*",layout) or layout.count("@")!=len(cells):
            raise ValueError("Invalid legacy grid layout")
        text=iter(c["text"] for c in model["cells"])
        body=cap+"\n"+re.sub("@",lambda m:next(text),layout)
    else:
        body=cap+"\n\n"+tables.PREFIX+json.dumps(model,ensure_ascii=False,separators=(",",":"))+"\n"
    return ":::table "+ident+"\n"+body+":::"

PARAGRAPH_MARK = re.compile(r"^% PE-paragraph: (para-[0-9a-f]{32})\n", re.M)


def paragraph_markers(source, body, layout):
    """A comment owns only the prose immediately following its line."""
    if "% PE-paragraph:" not in source:
        return {}
    offsets = {}
    removed = 0
    for match in PARAGRAPH_MARK.finditer(source):
        pos = match.start() - removed
        if pos in offsets:
            raise ValueError("Multiple paragraph markers at the same position")
        offsets[pos] = match[1]
        removed += len(match[0])
    clean = PARAGRAPH_MARK.sub("", source)
    markers = {}
    for start, _, _, raw, index in source_paragraphs(clean, body, layout):
        line = clean.rfind("\n", 0, index) + 1
        if line in offsets and not clean[line:index].strip():
            markers[start] = offsets.pop(line)
    if offsets:
        raise ValueError("Orphan paragraph marker: " + next(iter(offsets.values())))
    return markers


def source_paragraphs(source, body, layout):
    """Match source ranges only within prose. Objects may contain arbitrary blank lines."""
    def scan(text, projected, offset, base):
        spans = prose_spans(projected)
        raw = []
        cursor = 0
        for part in re.split(r"(\r?\n[ \t]*\r?\n+)", text):
            value = part.strip()
            if value and not re.fullmatch(r"\\PEanchor\{[^}]+\}", value):
                raw.append((cursor + len(part) - len(part.lstrip()), value))
            cursor += len(part)
        if len(spans) != len(raw):
            raise ValueError("Cannot identify paragraph boundaries in TeX")
        for (start, end, value), (index, original) in zip(spans, raw):
            yield start + offset, end + offset, value, original, base + index

    source = PARAGRAPH_MARK.sub("", source)
    a = b = 0
    for value, original in layout:
        i, j = source.index(original, a), body.index(value, b)
        yield from scan(source[a:i], body[b:j], b, a)
        a, b = i + len(original), j + len(value)
    yield from scan(source[a:], body[b:], b, a)


def encode_body(source, *, layout=(), records=()):
    shared = SHARED_MATH.get()
    if not records:
        return _encode_body_cached(source,shared,layout)
    objects = tuple((k,v) for k,v in layout if isinstance(k,str))
    keep = dict(layout)
    output = []
    at = 0
    spans = prose_spans(source)
    if len(records) != len(spans):
        raise ValueError("Paragraph identities do not match the body being saved")
    for (start, end, value), record in zip(spans, records):
        key = record["id"]
        if not re.fullmatch(r"para-[0-9a-f]{32}", key):
            raise ValueError("Invalid paragraph identity")
        line = source.rfind("\n", 0, start) + 1
        if line < at or source[line:start].strip():
            raise ValueError("Paragraph must begin on a separate line")
        output.append(_encode_body_cached(source[at:line],shared,objects))
        output.append(f"% PE-paragraph: {key}\n")
        output.append(source[line:start])
        if not shared and (start,end) in keep:
            output.append(keep[start,end])
        else:
            output.append(body_prose(value,encode_prose))
        at = end
    output.append(_encode_body_cached(source[at:], shared, objects))
    return "".join(output)


@lru_cache(maxsize=512)
def _encode_body_cached(source,shared_math,layout):
    if not isinstance(source,str) or "\r" in source:
        raise ValueError("Body must use LF text")
    parts, at = [], 0
    preserved=dict(layout)
    for match in OBJECT.finditer(source):
        parts.append(body_prose(source[at:match.start()],encode_prose))
        kind, ident, options, expression = match.groups()
        header=":::"+kind+" "+ident+(" "+options if options else "")
        if not match[0].startswith(header+"\n") or not match[0].endswith("\n:::"):
            raise ValueError("Invalid object boundary")
        if match[0] in preserved:
            parts.append(preserved[match[0]])
            at=match.end()
            continue
        if kind in ("figure","table") and not options:
            parts.append(encode_figure(ident,expression) if kind=="figure" else encode_table(ident,expression))
            at=match.end()
            continue
        if kind != "equation" or options not in (None, "", "unnumbered"):
            raise ValueError("Unsupported PE object in first codec: " + kind)
        safe_id(ident)
        if not expression.endswith("\n"):raise ValueError("Invalid equation body")
        unnumbered = options == "unnumbered"
        env = "equation*" if unnumbered else "equation"
        marker = "PEid" if unnumbered else "label"
        encoded="\\begin{" + env + "}\n\\" + marker + "{" + ident + "}\n"+math_tex(expression)+"\\end{" + env + "}"
        parts.append(encoded)
        at = match.end()
    parts.append(body_prose(source[at:],encode_prose))
    return "".join(parts)


def encode_title(title):
    if not isinstance(title,str) or any(c in title for c in "\r\n"):
        raise ValueError("Unsupported title")
    return encode_prose(title)


@dataclass
class Section:
    id: str
    title: str
    level: int
    numbered: bool
    body: str
    header: str
    body_tex: str
    layout: tuple


def encode_section(node, headings=HEADINGS, *, layout=(), records=()):
    ident = safe_id(node["id"])
    level = node["level"]
    if type(level) is not int or not 1 <= level <= len(headings):
        raise ValueError("Unsupported heading level")
    numbered = node.get("numbered", True)
    if type(numbered) is not bool:
        raise ValueError("Invalid numbering")
    header = "\\" + headings[level-1] + ("" if numbered else "*") + "{" + encode_title(node["title"]) + "}\n"
    header += "\\label{" + ident + "}\n"
    return header + encode_body(node["body"],layout=layout,records=records)


def decode_header(source, headings=HEADINGS):
    # Parse only the heading, never traverse the section body.
    items = nodes(source, first_only=True)
    if not items or not isinstance(items[0], Macro) or items[0].macroname not in headings:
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
    return SectionHeader(match[1], title, headings.index(heading.macroname)+1,
                         numbered, source[:end], tex)


@dataclass(frozen=True)
class SectionHeader:
    id: str
    title: str
    level: int
    numbered: bool
    header: str
    body_tex: str


def decode_section(source, headings=HEADINGS):
    h = decode_header(source, headings)
    body,layout=decode_body_layout(h.body_tex)
    return Section(h.id,h.title,h.level,h.numbered,body,h.header,h.body_tex,layout)



def annotation_path(ident):
    return section_path(ident).replace("sections/sec-", "annotations/note-", 1)


def meta_text(value):
    if not isinstance(value,str) or "\n" in value or "\r" in value:
        raise ValueError("Expected single-line annotation metadata")
    return escape(value)


def meta_number(value):
    if type(value) not in (int,float) or not math.isfinite(value):
        raise ValueError("Invalid annotation coordinate")
    return str(value)


def offset_args(meta):
    if "floatOffset" not in meta:
        return "-", "-"
    o=meta["floatOffset"]
    if set(o)!={"x","y"}:
        raise ValueError("Invalid annotation offset")
    return meta_number(o["x"]),meta_number(o["y"])


def read_offset(x,y):
    if (x,y)==("-","-"):
        return {}
    result={"x":number(x),"y":number(y)}
    for v in result.values():meta_number(v)
    return {"floatOffset":result}


def encode_annotation(note, author=None, *, layout=(), records=()):
    validate_node_fields(note,"blocks")
    if type(note["order"]) is not int or note["order"]<0 or type(note["level"]) is not int or note["level"]<1:
        raise ValueError("Invalid annotation order or level")
    lines=[command("PEannotation",safe_id(note["id"]),safe_id(note["parent"]) if note["parent"] is not None else "",
                   note["order"],note["level"])]
    if "deletedAt" in note:
        if not note["deletedAt"]:raise ValueError("Invalid deletion timestamp")
        lines.insert(0,command("PEdeleted",meta_text(note["deletedAt"])))
    for k in ("number","file","source"):
        if k in note:lines.append(command("PElegacyfield",k,meta_text(note[k])))
    if author is not None:
        if set(author)!={"created","modified"}:
            raise ValueError("Invalid annotation attribution")
        for role in ("created","modified"):
            a=author[role]
            if set(a)!={"id","name"}:raise ValueError("Invalid author")
            lines.append(command("PEauthor",role,meta_text(a["id"]),meta_text(a["name"])))
    if "floatSize" in note:
        size=note["floatSize"]
        if not isinstance(size,dict) or set(size)!={"width","height"} or any(type(v) is not int or v<=0 for v in size.values()):
            raise ValueError("Invalid annotation size")
        lines.append(command("PEfloatsize",size["width"],size["height"]))
    if "annotation" in note:
        a=note["annotation"]
        if set(a)-{"owner","floatOffset"}:raise ValueError("Unsupported text binding")
        safe_id(a["owner"])
        lines.append(command("PEtextoffset",*offset_args(a)))
    for field,macro,keys in (("objectBindings","PEobjectplacement",{"targetId","floatOffset"}),
                             ("freePlacements","PEfreeplacement",{"id","pageId","x","y","floatOffset"})):
        if field not in note:continue
        if not isinstance(note[field],list):raise ValueError("Invalid annotation placement list")
        if not note[field]:lines.append(command("PEemptyplacement",field))
        for a in note[field]:
            if set(a)-keys:raise ValueError("Unsupported annotation binding")
            v=[safe_id(a["targetId"])] if field=="objectBindings" else [
                safe_id(a["id"]),free_page_id(a["pageId"]),meta_number(a["x"]),meta_number(a["y"])]
            lines.append(command(macro,*v,*offset_args(a)))
    lines.append(command("PEbody",""))
    result="\n".join(lines)+"\n"+encode_body(note["body"],layout=layout,records=records)
    return result


@dataclass(frozen=True)
class AnnotationHeader:
    id: str
    metadata: dict
    author: dict | None
    header: str
    body_tex: str


ANNOTATION_ARITY = {"PEdeleted":1,"PEannotation":4,"PEbody":1,"PElegacyfield":2,
                    "PEauthor":3,"PEtextoffset":2,"PEemptyplacement":1,
                    "PEobjectplacement":3,"PEfreeplacement":6,"PEfloatsize":2}
ANNOTATION_ARG = r"\{((?:[^\\{}$%\r\n]|"+ESCAPE_ALTERNATION+r")*)\}"
ANNOTATION_RECORD = {name:re.compile(r"\\"+name+ANNOTATION_ARG*arity+r"\Z")
                     for name,arity in ANNOTATION_ARITY.items()}
ANNOTATION_NAME = re.compile(r"\\([A-Za-z]+)")


def annotation_record(line):
    match=ANNOTATION_NAME.match(line)
    pattern=ANNOTATION_RECORD.get(match[1]) if match else None
    record=pattern.fullmatch(line) if pattern else None
    if record:return match[1],list(record.groups())
    items=nodes(line)
    if len(items)!=1 or not isinstance(items[0],Macro):
        raise ValueError("Invalid annotation metadata line")
    n=items[0]
    return n.macroname,args(line,n)


def decode_annotation_header(source):
    at=0
    note=None
    author={}
    empty=set()
    deleted_at=None
    while at<len(source):
        end=source.find("\n",at)
        if end<0:break
        line=source[at:end]
        macro,v=annotation_record(line)
        at=end+1
        if macro=="PEdeleted" and note is None and deleted_at is None:
            deleted_at=decode_prose(v[0])
            if not deleted_at:raise ValueError("Invalid deletion timestamp")
            continue
        if macro=="PEannotation" and note is None:
            ident,parent,order,level=v
            note=dict(id=safe_id(ident),parent=safe_id(parent) if parent else None,order=int(order),level=int(level))
            if note["order"]<0 or note["level"]<1:raise ValueError("Invalid annotation hierarchy")
            if deleted_at is not None:note["deletedAt"]=deleted_at
            continue
        if note is None:raise ValueError("Missing annotation identity")
        if macro=="PEbody" and v==[""]:
            if author and set(author)!={"created","modified"}:raise ValueError("Incomplete attribution")
            return AnnotationHeader(note["id"],note,author or None,source[:at],source[at:])
        if macro=="PElegacyfield":
            k,value=v
            if k not in ("file","source","number") or k in note:raise ValueError("Invalid legacy field")
            note[k]=decode_prose(value)
        elif macro=="PEauthor":
            role,i,name=v
            if role not in ("created","modified") or role in author:raise ValueError("Invalid author role")
            author[role]=dict(id=decode_prose(i),name=decode_prose(name))
        elif macro=="PEfloatsize":
            if "floatSize" in note or any(not re.fullmatch(r"[1-9][0-9]*",x) for x in v):raise ValueError("Invalid annotation size")
            note["floatSize"]=dict(width=int(v[0]),height=int(v[1]))
        elif macro=="PEtextoffset":
            if "annotation" in note:raise ValueError("Duplicate text placement")
            note["annotation"]=read_offset(*v)
        elif macro=="PEemptyplacement":
            k=v[0]
            if k not in ("objectBindings","freePlacements") or k in note:raise ValueError("Invalid empty placement")
            note[k]=[]
            empty.add(k)
        elif macro in ("PEobjectplacement","PEfreeplacement"):
            if macro=="PEobjectplacement":
                target,x,y=v
                k="objectBindings"
                a=dict(targetId=safe_id(target),**read_offset(x,y))
            else:
                i,page,px,py,x,y=v
                k="freePlacements"
                a=dict(id=safe_id(i),pageId=free_page_id(page),x=number(px),y=number(py),**read_offset(x,y))
                meta_number(a["x"]);meta_number(a["y"])
            if k in empty:raise ValueError("Contradictory placement metadata")
            note.setdefault(k,[]).append(a)
        else:raise ValueError("Unknown annotation metadata")
    raise ValueError("Missing annotation body delimiter")


def annotation_order(entries, section_ids):
    """Order independent note files without a shared, merge-prone manifest."""
    by_id={row["id"]:(row,p) for row,p in entries}
    if len(by_id)!=len(entries) or section_ids.intersection(by_id):
        raise ValueError("Duplicate annotation identity")
    children={}
    for row,p in entries:
        parent=row["parent"]
        if parent is not None and parent not in by_id:raise ValueError("Missing annotation parent")
        children.setdefault(parent,[]).append((row,p))
    result=[]
    def walk(parent,level):
        for row,p in sorted(children.get(parent,[]),key=lambda item:(item[0]["order"],item[0]["id"])):
            if row["level"]!=level:raise ValueError("Invalid annotation level")
            result.append((row,p));walk(row["id"],level+1)
    walk(None,1)
    if len(result)!=len(entries):raise ValueError("Cyclic annotation hierarchy")
    return result

PREAMBLE = r"""% PaperEditer TeX v1
\documentclass{ctexbook}
\usepackage{amsmath,graphicx,subcaption,booktabs,longtable,multirow,array}
\usepackage{hyperref}
\newcommand{\PEid}[1]{}
\newcommand{\PEanchor}[1]{}
\newcommand{\PEendanchor}[1]{}
\newcommand{\PEhidden}[1]{}
\newcommand{\PEfigshape}[1]{}
\newcommand{\PEimage}[4]{#4}
\newcommand{\PEsubcaption}[1]{#1}
\newcommand{\PEfignote}[1]{#1}
\newenvironment{PEtable}{}{}
\newcommand{\PEtablemeta}[3]{}
\newcommand{\PElegacygrid}[1]{}
\newcommand{\PErow}[2]{}
\newcommand{\PEcol}[2]{}
\newcommand{\PEcell}[9]{#9}
\newcommand{\PEtablenote}[1]{#1}
\newcommand{\PEcellbreak}[1]{\newline{}}
\newcommand{\PEcellhtmlbreak}[1]{\newline{}}
\newcommand{\PEcellpipe}[1]{|}
\input{figure-layout.tex}
\begin{document}
"""
END = "\\end{document}\n"
# Template is a property of the native source, not of an export job.
# Keep the original v1 book readable without silently rewriting its source.
NATIVE_BIB = r"\usepackage[backend=biber,style=numeric,sorting=none]{biblatex}"+"\n"+r"\addbibresource{refs.bib}"+"\n"
BOOK_PREAMBLE = PREAMBLE.replace("amsmath,graphicx","amsmath,amssymb,bm,graphicx").replace(r"\usepackage{hyperref}",NATIVE_BIB+r"\usepackage{hyperref}")
ARTICLE_PREAMBLE = BOOK_PREAMBLE.replace(r"\documentclass{ctexbook}",r"\documentclass[11pt,a4paper]{article}"+"\n"+r"\usepackage[UTF8,scheme=plain]{ctex}"+"\n"+r"\usepackage[margin=25mm]{geometry}")
TEMPLATES = {
    "legacy-book":(PREAMBLE,HEADINGS,END),
    "book":(BOOK_PREAMBLE,HEADINGS,r"\printbibliography"+"\n"+END),
    "article":(ARTICLE_PREAMBLE,HEADINGS[1:],r"\printbibliography"+"\n"+END),
}

CUSTOM_HEADINGS = re.compile(r"(?m)^% PE-headings: ([a-z,]+)\n")
CUSTOM_END = "% PE-end-body\n"


def custom_entry_parts(main):
    matches = list(CUSTOM_HEADINGS.finditer(main))
    if not matches:
        return None
    if len(matches) != 1 or main.count(CUSTOM_END) != 1:
        raise ValueError("Invalid custom template boundaries")
    marker = matches[0]
    end = main.index(CUSTOM_END)
    headings = tuple(marker[1].split(","))
    if not headings or len(set(headings)) != len(headings) or any(h not in HEADINGS for h in headings):
        raise ValueError("Invalid custom template headings")
    if tuple(h for h in HEADINGS if h in headings) != headings:
        raise ValueError("Custom template headings must follow LaTeX hierarchy")
    if end < marker.end():
        raise ValueError("Invalid custom template body range")
    return main[:marker.end()], headings, main[end:]


def entry_parts(main):
    parts = custom_entry_parts(main)
    return parts if parts is not None else TEMPLATES[project_template(main)]


def project_template(main):
    if custom_entry_parts(main) is not None:
        return "custom"
    for ident,(prefix,headings,suffix) in TEMPLATES.items():
        if main.startswith(prefix) and main.endswith(suffix):return ident
    raise ValueError("Not a PE TeX project; use native import for ordinary LaTeX")

def native_headings(main):
    return entry_parts(main)[1]

LAYOUT_MARKER = "% PE-layout: stable-v1\n"
NUMBERED_LAYOUT_MARKER = "% PE-layout: numbered-v1\n"
# Only portable project-relative paths. No TeX metacharacters or traversal.
SECTION_FILE = re.compile(r"sections/(?:[\w.-]+/)*[\w.-]+\.tex",re.UNICODE)
INCLUDE = re.compile(r"\\input\{(sections/[^{}\r\n]+\.tex)\}\n")


def section_file(name):
    return bool(SECTION_FILE.fullmatch(name)) and all(
        part not in (".","..") and not part.endswith(".")
        for part in name.split("/"))


def project_layout(main):
    if "\n\\maketitle\n"+LAYOUT_MARKER in main:return "stable"
    if "\n\\maketitle\n"+NUMBERED_LAYOUT_MARKER in main:return "numbered"
    return "legacy"


def title_slug(title):
    title=unicodedata.normalize("NFC",title.casefold())
    slug=re.sub(r"-+","-","".join(c if c.isalnum() else "-" for c in title)).strip("-")
    # Bound filename length even for deep trees and Windows temporary names.
    slug=slug[:36].strip("-") or "section"
    if slug in {"index","con","prn","aux","nul",*(f"com{i}" for i in range(1,10)),*(f"lpt{i}" for i in range(1,10))}:
        slug="section-"+slug
    return slug


def section_paths(sections,layout="stable"):
    if layout in ("stable","legacy"):
        paths={n["id"]:section_path(n["id"]) for n in sections}
        if len(paths)!=len(sections):raise ValueError("Duplicate section identity")
        return paths
    # Previous snapshots retain their historical paths. New saves use IDs.
    if layout!="numbered":raise ValueError("Unknown section layout")
    children={}
    for n in sections:children.setdefault(n.get("parent"),[]).append(n)
    result={}
    def visit(parent,directory,prefix,numbered):
        siblings=children.get(parent,[])
        counts={}
        entries=[]
        index=0
        for n in siblings:
            formal=numbered and n.get("numbered",True)
            if formal:index+=1
            number=(*prefix,index) if formal else ()
            slug=title_slug(n["title"])
            stem=(".".join(f"{x:02d}" for x in number)+"-" if number else "")+slug
            counts[stem]=counts.get(stem,0)+1
            entries.append((n,stem,number))
        used=set()
        for n,stem,number in entries:
            if counts[stem]>1:
                stem+="--"+hashlib.sha256(n["id"].encode("utf-8")).hexdigest()[:12]
            if stem in used or n["id"] in result:raise ValueError("Duplicate section path or identity")
            used.add(stem)
            base=directory+"/"+stem
            has_children=bool(children.get(n["id"]))
            result[n["id"]]=base+("/index.tex" if has_children else ".tex")
            if has_children:visit(n["id"],base,number,bool(number))
    visit(None,"sections",(),True)
    if len(result)!=len(sections):raise ValueError("Invalid section tree")
    return result


def included_paths(main):
    return decode_entry(main)[1]


def paths_by_id(files):
    main=files["main.tex"]
    if isinstance(main,bytes):main=main.decode("utf-8")
    result={}
    for name in included_paths(main):
        source=files[name]
        if isinstance(source,bytes):source=source.decode("utf-8")
        ident=decode_header(source,native_headings(main)).id
        if ident in result:raise ValueError("Duplicate section ID")
        result[ident]=name
    return result


def number_text(value, style):
    if style == "arabic":
        return str(value)
    if style == "Roman":
        result = ""
        for amount, symbol in zip((1000,900,500,400,100,90,50,40,10,9,5,4,1),
                                  ("M","CM","D","CD","C","XC","L","XL","X","IX","V","IV","I")):
            count, value = divmod(value, amount)
            result += symbol * count
        return result
    if style == "chinese":
        digits = "零一二三四五六七八九"
        result = ""
        for power, unit in enumerate("万千百十个"):
            digit, value = divmod(value, 10**(4-power))
            if digit:
                if not (digit == 1 and unit == "十" and not result):
                    result += digits[digit]
                if power < 4:
                    result += unit
            elif result and value and not result.endswith("零"):
                result += "零"
        return result
    result = ""
    while value:
        value, digit = divmod(value-1, 26)
        result = chr(ord("a" if style == "alph" else "A")+digit) + result
    return result


class SectionNumbers:
    def __init__(self, series):
        self.series = series
        self.counters = {}
        self.appendix = False

    def advance(self, node, parent_number=None):
        parent = node.get("parent")
        style, value = self.counters.get(parent, ("arabic", 0))
        role = self.series.get(node["id"]) if not parent else None
        rule = node.get("restart")
        if role and not rule and (role != "appendix" or not self.appendix):
            style, value = ("Alph" if role == "appendix" else role), 0
            self.counters[parent] = style, value
        if role == "appendix":
            self.appendix = True
        if not node.get("numbered",True) or (parent and not parent_number):
            return None
        if rule and rule != "auto":
            style, start = rule.split(":")
            value = int(start)-1
        self.counters[parent] = style, value+1
        return (parent_number+"." if parent else "") + number_text(value+1, style)


START_RULES = "% PE-begin-numbering\n"
END_RULES = "% PE-end-numbering\n"


def entry_restarts(main):
    if START_RULES not in main:
        return {}
    body = main.split(START_RULES,1)[1].split(END_RULES,1)[0]
    rules = {}
    for ident,rule in re.findall(r"^% PE-restart ([\w.:-]+) (\S+)$",body,re.M):
        validate_node_fields({"restart":rule},"thesis")
        if ident in rules:
            raise ValueError("Duplicate numbering start")
        rules[ident] = rule
    return rules


def numbering_source(sections, mapping, headings, series):
    """Install counter changes at file entry, after template matter switches."""
    if not any("restart" in n for n in sections):
        return ""
    rules = []
    numbers = SectionNumbers(series)
    labels = {}
    overrides = {}
    for n in sections:
        validate_node_fields(n,"thesis")
        ident, parent, level = n["id"], n.get("parent"), n["level"]
        labels[ident] = numbers.advance(n, labels.get(parent))
        rule = n.get("restart")
        if rule:
            rules.append(f"% PE-restart {ident} {rule}\n")
        code = ""
        for depth in sorted(overrides):
            if depth >= level and (depth > level or overrides[depth] != parent):
                name = headings[depth-1]
                code += rf"\let\the{name}\PEoriginal{name}\let\theH{name}\PEoriginalH{name}"
                del overrides[depth]
        if rule and labels[ident]:
            name = headings[level-1]
            style, start = numbers.counters[parent]
            if parent and level not in overrides:
                code += rf"\let\PEoriginal{name}\the{name}\let\PEoriginalH{name}\theH{name}"
                overrides[level] = parent
            prefix = "" if not parent else rf"\the{headings[level-2]}."
            label = (rf"\csname int_to_{style}:n\endcsname{{\value{{{name}}}}}"
                     if style in ("Alph","alph") else rf"\{style}{{{name}}}")
            code += rf"\setcounter{{{name}}}{{{start-1}}}\renewcommand{{\the{name}}}{{{prefix}{label}}}"
            code += rf"\def\theH{name}{{pe{len(rules)}.\arabic{{{name}}}}}"
            if name == "chapter":
                code += r"\ifdefined\ctexset\ctexset{chapter/number=\thechapter}\fi"
        if code:
            filename = mapping[ident].split("/")[-1]
            rules.append(rf"\AddToHook{{file/{filename}/before}}{{{code}}}"+"\n")
    return START_RULES+"".join(rules)+END_RULES


def project_sources(title, sections, *, series=None, annotations=(), authors=None, template='legacy-book', layout='stable', entry_source=None, reuse=None, paragraphs=None):
    reuse=reuse or {}
    prefix,headings,suffix=entry_parts(entry_source) if entry_source is not None else TEMPLATES[template]
    paths, files, stack = [], {}, []
    mapping=section_paths(sections,layout)
    for node in sections:
        path = mapping[node["id"]]
        level = node["level"]
        if path in files or level < 1 or level > len(stack)+1:
            raise ValueError("Invalid section tree")
        stack = stack[:level-1]
        parent = stack[-1] if stack else None
        if node.get("parent") != parent:
            raise ValueError("Section order must match its parent")
        stack.append(node["id"])
        paths.append(path)
        files[path] = reuse[path] if path in reuse else encode_section(node,headings,layout=reuse.get(("layout",path),()),records=(paragraphs or {}).get(node["id"],()))
    main = prefix + "\\title{" + encode_title(title) + "}\n\\maketitle\n"
    if layout=="stable":main+=LAYOUT_MARKER
    elif layout=="numbered":main+=NUMBERED_LAYOUT_MARKER
    main += numbering_source(sections,mapping,headings,series or {})
    main += "".join("\\input{" + path + "}\n" for path in paths) + suffix
    authors=authors or {}
    notes=[]
    for note in annotations:
        path=annotation_path(note["id"])
        if path in files:raise ValueError("Duplicate annotation path")
        files[path]=reuse[path] if path in reuse else encode_annotation(note,authors.get(note["id"]),layout=reuse.get(("layout",path),()),records=(paragraphs or {}).get(note["id"],()))
        notes.append((note,None))
    annotation_order(notes,{n["id"] for n in sections})
    return {"main.tex": reuse.get("main.tex",main), "figure-layout.tex": reuse["figure-layout.tex"] if "figure-layout.tex" in reuse else read_text(ROOT / "figure-layout.tex").replace("\r\n","\n"), **files}


def read_text(path):
    return path.read_bytes().decode("utf-8")


def decode_entry(main):
    prefix,headings,suffix=entry_parts(main)
    rest = main[len(prefix):-len(suffix)]
    items = nodes(rest, first_only=True)
    if not items or not isinstance(items[0], Macro) or items[0].macroname != "title":
        raise ValueError("Missing document title")
    first = items[0]
    title = decode_prose(argument(rest, first))
    rest = rest[first.pos+first.len:]
    if not rest.startswith("\n\\maketitle\n"):
        raise ValueError("Invalid document entry")
    rest = rest[len("\n\\maketitle\n"):]
    layout=project_layout(main)
    if layout=="stable":rest=rest[len(LAYOUT_MARKER):]
    elif layout=="numbered":rest=rest[len(NUMBERED_LAYOUT_MARKER):]
    if rest.startswith(START_RULES):
        block, marker, rest = rest.partition(END_RULES)
        if not marker:
            raise ValueError("Incomplete numbering block")
    paths, seen, at = [], set(), 0
    for match in INCLUDE.finditer(rest):
        if match.start() != at or match[1].casefold() in seen or not section_file(match[1]):
            raise ValueError("Invalid section list")
        at = match.end()
        paths.append(match[1])
        seen.add(match[1].casefold())
    if at != len(rest):
        raise ValueError("Invalid section list")
    return title, paths
