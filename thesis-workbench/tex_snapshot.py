"""Complete snapshot projection for the PE-native TeX storage prototype.

The file map is the text codec boundary, not a resource-copying or
authorization API. Machine-local paths/provenance are deliberately returned
in a separate private map and MUST NOT be published or committed to the
portable project repository. No document JSON is written.
"""
import copy
import re
from pathlib import Path
from collections import defaultdict

import tex_document as t

# All metadata commands have a fixed field schema. Text is escaped TeX,
# including line breaks; no JSON serialization or executable metadata.
ARITY = {
    "PEschema":2,"PEdocumentid":1,"PEtitleabsent":0,"PEsectionfield":2,
    "PEparagraphs":0,"PEparagraph":2,"PEoriginal":3,
    "PEreportstring":2,"PEreportint":2,"PEreportlist":1,"PEreportitem":2,
    "PEasset":2,"PEsource":2,"PEassethash":2,"PEsourcehash":2,
    "PEresourcegroup":1,"PEupload":1,"PEremoteedited":1,
    "PEattribution":5,"PEdeleted":4,"PElegacyanchor":5,"PElegacybindings":0,
    "PElegacybinding":2,"PElegacyvalue":2,"PElegacyoffset":3,
    "PElegacytext":2,"PElegacysegment":2,"PElegacysize":2,
    "PElegacybody":1,"PElegacyemptysegments":0,
}
from pylatexenc.macrospec import MacroSpec
t.CONTEXT.add_context_category("pe-snapshot",macros=[
    MacroSpec(k,"{"*v) for k,v in ARITY.items()
]+[MacroSpec("PEnewline","{"),MacroSpec("PEreturn","{"),MacroSpec("PEtab","{")])

# Metadata strings are literal, not editor prose. Decode only known escapes
# and our three whitespace escapes; do not interpret arbitrary macros.
def literal(value):
    if not isinstance(value,str):raise ValueError("Expected metadata string")
    return t.escape(value).replace("\r",r"\PEreturn{}").replace("\n",r"\PEnewline{}").replace("\t",r"\PEtab{}")


# Fixed-schema metadata is not general LaTeX. A strict lexical parser
# recognizes only the writer's literal escapes, avoiding thousands of
# LatexWalker instances for path registrations and paragraph fingerprints.
LITERAL_ESCAPES = {**t.ESCAPED, r"\PEreturn{}":"\r",
                   r"\PEnewline{}":"\n", r"\PEtab{}":"\t"}
ESCAPE_PATTERN = "|".join(re.escape(k) for k in sorted(LITERAL_ESCAPES,key=len,reverse=True))
LITERAL_TOKEN = re.compile(ESCAPE_PATTERN)
ARGUMENT = r"\{((?:[^\\{}$%&#_~^\r\n\t]|"+ESCAPE_PATTERN+r")*)\}"
RECORD = {name:re.compile(r"\\"+name+ARGUMENT*arity+r"\Z") for name,arity in ARITY.items()}
RECORD_NAME = re.compile(r"\\([A-Za-z]+)")


def rec(name,*values):
    if name not in ARITY or len(values)!=ARITY[name]:raise ValueError("Invalid metadata command")
    return t.command(name,*(literal(str(v)) for v in values))+"\n"


def records(source):
    for line in source.split("\n"):
        if not line:continue
        head=RECORD_NAME.match(line)
        pattern=RECORD.get(head[1]) if head else None
        match=pattern.fullmatch(line) if pattern else None
        if not match:raise ValueError("Invalid metadata record")
        yield head[1],[LITERAL_TOKEN.sub(lambda m:LITERAL_ESCAPES[m[0]],v) for v in match.groups()]


def section_meta_path(ident):
    return t.section_path(ident).replace("sections/","metadata/",1)


def encode_placement(owner,field,values):
    result=rec("PElegacybinding",owner,field)
    if field not in ("annotation","objectBindings","freePlacements"):raise ValueError("Unknown legacy binding")
    for v in values:
        # Explicit keys for the historical placement records; no untyped payload.
        result+=rec("PElegacyvalue","begin","")
        for k,x in v.items():
            if k=="floatOffset":
                if set(x)!={"x","y"}:raise ValueError("Unsupported offset")
                result+=rec("PElegacyoffset",k,t.meta_number(x["x"]),t.meta_number(x["y"]))
            elif k in ("x","y"):
                result+=rec("PElegacyvalue",k,t.meta_number(x))
            elif k in ("owner","targetId","pageId","id","mode","quote","mathQuote"):
                result+=rec("PElegacyvalue",k,x)
            else:raise ValueError("Unsupported historical binding field "+k)
    return result


def encode_deleted(note,author,entry,index,entry_order):
    """Deleted notes keep their identity/path; only legacy imports need extra recovery metadata."""
    source=copy.deepcopy(note)
    prefix=rec("PEdeleted",entry["id"],entry["deletedAt"],entry_order,index)
    if index==0:
        if "bindings" in entry:prefix+=rec("PElegacybindings")
        for a in entry["anchors"]:
            if set(a)!={"owner","at","token","left","right"}:raise ValueError("Unsupported old anchor")
            prefix+=rec("PElegacyanchor",a["owner"],a["at"],a["token"],a["left"],a["right"])
        for b in entry.get("bindings",[]):
            if set(b)!={"owner","field","values"}:raise ValueError("Unsupported old binding")
            prefix+=encode_placement(b["owner"],b["field"],b["values"])
    if "floatSize" in source:
        size=source.pop("floatSize")
        if set(size)!={"width","height"}:raise ValueError("Invalid legacy size")
        prefix+=rec("PElegacysize",size["width"],size["height"])
    if "annotation" in source:
        a=source["annotation"]
        for k in ("mode","quote","mathQuote"):
            if k in a:prefix+=rec("PElegacytext",k,a.pop(k))
        if "segments" in a:
            segments=a.pop("segments")
            if not segments:prefix+=rec("PElegacyemptysegments")
            for seg in segments:
                if set(seg)!={"partOffset","quote"}:raise ValueError("Unsupported old segment")
                prefix+=rec("PElegacysegment",seg["partOffset"],seg["quote"])
    try:
        body=t.encode_body(source["body"])
    except (ValueError,t.LatexWalkerParseError,KeyError,StopIteration):
        # Preserve unsupported historical editor syntax as escaped literal,
        # never silently drop it. It remains deleted and must be normalized
        # before being made an active, compilable annotation.
        prefix+=rec("PElegacybody",source["body"])
        source["body"]=""
        body=""
    return prefix+t.encode_annotation(source,author,_body_tex=body)


def split_note(source):
    """The deleted header is separate from the regular annotation header/body."""
    if not source.startswith(r"\PEdeleted{"):
        h=t.decode_annotation_header(source)
        return dict(h.metadata,body=t.decode_body(h.body_tex)),h.author,None
    at=source.find("\n"+r"\PEannotation{")
    if at<0:raise ValueError("Missing deleted annotation")
    h=t.decode_annotation_header(source[at+1:])
    note=dict(h.metadata,body=t.decode_body(h.body_tex))
    entry=None; index=None; order=None; binding=None; value=None
    for name,a in records(source[:at+1]):
        if name=="PEdeleted" and entry is None:
            ident,date,order,index=a
            order,index=int(order),int(index)
            entry=dict(id=ident,deletedAt=date,nodes=[],anchors=[])
        elif entry is None:raise ValueError("Missing deletion metadata")
        elif name=="PElegacyanchor":
            owner,pos,token,left,right=a
            entry["anchors"].append(dict(owner=owner,at=int(pos),token=token,left=left,right=right))
        elif name=="PElegacybindings":entry["bindings"]=[]
        elif name=="PElegacybinding":
            owner,field=a
            binding=dict(owner=owner,field=field,values=[])
            entry.setdefault("bindings",[]).append(binding)
        elif name=="PElegacyvalue":
            k,x=a
            if k=="begin":
                value={};binding["values"].append(value)
            else:value[k]=t.number(x) if k in ("x","y") else x
        elif name=="PElegacyoffset":
            k,x,y=a;value[k]=dict(x=t.number(x),y=t.number(y))
        elif name=="PElegacysize":note["floatSize"]=dict(width=t.number(a[0]),height=t.number(a[1]))
        elif name=="PElegacytext":note["annotation"][a[0]]=a[1]
        elif name=="PElegacyemptysegments":note["annotation"]["segments"]=[]
        elif name=="PElegacysegment":
            note["annotation"].setdefault("segments",[]).append(dict(partOffset=int(a[0]),quote=a[1]))
        elif name=="PElegacybody":
            if note["body"]:raise ValueError("Duplicate deleted body")
            note["body"]=a[0]
        else:raise ValueError("Invalid deleted metadata")
    return note,h.author,(entry,order,index)


def mark_deleted(source,entry_id,deleted_at,order=0):
    """Soft-delete a canonical active note without touching the owner source."""
    if not source.startswith(r"\PEannotation{"):raise ValueError("Not an active note")
    return rec("PEdeleted",entry_id,deleted_at,order,0)+source


def unmark_deleted(source):
    note,author,deleted=split_note(source)
    if deleted is None:raise ValueError("Not a deleted note")
    entry,_,_=deleted
    if entry["anchors"] or entry.get("bindings") or "floatSize" in note or set(note.get("annotation",{}))-{"owner","floatOffset"}:
        raise ValueError("Legacy deletion needs explicit anchor restoration")
    result=t.encode_annotation(note,author)
    return result


def encode_snapshot(doc):
    """Return portable TeX sources and private local TeX metadata separately."""
    allowed={"format","version","id","title","thesis","blocks","trash","originalLabels",
             "importReport","assets","sources","assetHashes","sourceHashes","uploadDirectory",
             "paragraphs","annotationAuthors","remoteEdited"}
    if set(doc)-allowed:raise ValueError("Unknown document fields: "+str(set(doc)-allowed))
    if doc["format"]!="paperediter" or doc["version"]!=3:raise ValueError("Unsupported JSON version")
    authors=doc.get("annotationAuthors",{})
    files=t.project_sources(doc.get("title","PaperEditer"),doc["thesis"],annotations=doc["blocks"],authors=authors)
    meta=rec("PEschema",doc["format"],doc["version"])
    if "id" in doc:meta+=rec("PEdocumentid",doc["id"])
    if "title" not in doc:meta+=rec("PEtitleabsent")
    for k in ("paragraphs","annotationAuthors"):
        if k in doc:meta+=rec("PEresourcegroup",k)
    if "originalLabels" in doc:
        meta+=rec("PEresourcegroup","originalLabels")
        for key,v in doc["originalLabels"].items():
            if set(v)!={"number","page"}:raise ValueError("Unsupported original label")
            meta+=rec("PEoriginal",key,v["number"],v["page"])
    for i,n in enumerate(doc["thesis"]):
        allowed_node={"id","title","level","parent","order","body","numbered","number","file","source"}
        if set(n)-allowed_node:raise ValueError("Unsupported section fields")
        m=""
        for k in ("number","file","source"):
            if k in n:m+=rec("PEsectionfield",k,n[k])
        m+=rec("PEsectionfield","order",n["order"])
        if "numbered" not in n:m+=rec("PEsectionfield","numbered","absent")
        files[section_meta_path(n["id"])]=m
    by_id={n["id"] for n in doc["blocks"]}
    for i,e in enumerate(doc["trash"]):
        if set(e)-{"id","deletedAt","nodes","anchors","bindings"} or not e["nodes"]:
            raise ValueError("Unsupported deletion record")
        for j,n in enumerate(e["nodes"]):
            name=t.annotation_path(n["id"])
            if name in files:raise ValueError("Duplicate active/deleted annotation identity")
            files[name]=encode_deleted(n,authors.get(n["id"]),e,j,i)
            by_id.add(n["id"])
    for ident,a in authors.items():
        if ident not in by_id:
            meta+=rec("PEattribution",ident,a["created"]["id"],a["created"]["name"],a["modified"]["id"],a["modified"]["name"])
    for ident,items in doc.get("paragraphs",{}).items():
        name=section_meta_path(ident) if ident in {n["id"] for n in doc["thesis"]} else t.annotation_path(ident).replace("annotations/","metadata/",1)
        files[name]=files.get(name,"")+rec("PEparagraphs")
        for item in items:
            if set(item)!={"id","hash"}:raise ValueError("Unsupported paragraph metadata")
            files[name]+=rec("PEparagraph",item["id"],item["hash"])
    files["metadata/document.tex"]=meta
    # Local path registry and import diagnostics stay outside the portable
    # source tree, as do server-owned remote provenance/asset fingerprints.
    private=""
    for k,command in (("assets","PEasset"),("sources","PEsource"),("assetHashes","PEassethash"),("sourceHashes","PEsourcehash")):
        if k in doc:
            private+=rec("PEresourcegroup",k)
            for name,path in doc[k].items():private+=rec(command,name,path)
    if "uploadDirectory" in doc:private+=rec("PEupload",doc["uploadDirectory"])
    if "remoteEdited" in doc:private+=rec("PEremoteedited",int(doc["remoteEdited"]))
    if "importReport" in doc:
        private+=rec("PEresourcegroup","importReport")
        for key,value in doc["importReport"].items():
            if isinstance(value,str):private+=rec("PEreportstring",key,value)
            elif type(value) is int:private+=rec("PEreportint",key,value)
            elif isinstance(value,list) and all(isinstance(x,str) for x in value):
                private+=rec("PEreportlist",key)
                for x in value:private+=rec("PEreportitem",key,x)
            else:raise ValueError("Unsupported import report field")
    return files,{"local.tex":private}


def decode_snapshot(files,private):
    """Full legacy in-memory projection, with no filesystem or network reads."""
    title,paths=t.ProjectReader(Path("."))._entry(files["main.tex"])
    doc=dict(title=title,thesis=[],blocks=[],trash=[])
    stack=[];notes=[];authors={};deleted=defaultdict(list);paragraphs={}
    for name in paths:
        s=t.decode_section(files[name])
        if t.section_path(s.id)!=name or s.level>len(stack)+1:raise ValueError("Invalid section tree")
        stack=stack[:s.level-1]
        n=dict(id=s.id,title=s.title,level=s.level,numbered=s.numbered,parent=stack[-1] if stack else None,
               order=len(doc["thesis"]),body=s.body)
        stack.append(s.id)
        for macro,a in records(files[section_meta_path(s.id)]):
            if macro=="PEsectionfield":
                k,v=a
                if k=="numbered" and v=="absent":n.pop("numbered",None)
                elif k=="order":n[k]=int(v)
                elif k in ("number","file","source"):n[k]=v
                else:raise ValueError("Unexpected section field")
            elif macro=="PEparagraphs":paragraphs[s.id]=[]
            elif macro=="PEparagraph":paragraphs[s.id].append(dict(id=a[0],hash=a[1]))
            else:raise ValueError("Invalid section metadata")
        doc["thesis"].append(n)
    for name,source in files.items():
        if not name.startswith("annotations/"):continue
        n,a,d=split_note(source)
        if t.annotation_path(n["id"])!=name:raise ValueError("Invalid annotation filename")
        if a is not None:authors[n["id"]]=a
        if d is None:
            notes.append((n,None))
            m=files.get(name.replace("annotations/","metadata/",1),"")
            for macro,v in records(m):
                if macro=="PEparagraphs":paragraphs[n["id"]]=[]
                elif macro=="PEparagraph":paragraphs[n["id"]].append(dict(id=v[0],hash=v[1]))
                else:raise ValueError("Invalid annotation paragraph metadata")
        else:
            e,order,index=d;deleted[e["id"]].append((order,index,e,n))
    doc["blocks"]=[n for n,p in t.annotation_order(notes,{n["id"] for n in doc["thesis"]})]
    entries=[]
    for group in deleted.values():
        group.sort(key=lambda item:item[1])
        order,index,e,n=group[0]
        if index!=0 or [x[1] for x in group]!=list(range(len(group))):raise ValueError("Invalid deletion group")
        if any(x[0]!=order or x[2]["deletedAt"]!=e["deletedAt"] for x in group):raise ValueError("Inconsistent deletion metadata")
        e["nodes"]=[x[3] for x in group]
        entries.append((order,e["id"],e))
    doc["trash"]=[e for _,_,e in sorted(entries)]
    for macro,v in records(files["metadata/document.tex"]):
        if macro=="PEschema":doc.update(format=v[0],version=int(v[1]))
        elif macro=="PEdocumentid":doc["id"]=v[0]
        elif macro=="PEtitleabsent":doc.pop("title",None)
        elif macro=="PEresourcegroup":
            if v[0] not in ("paragraphs","annotationAuthors","originalLabels"):raise ValueError("Invalid portable metadata group")
            doc[v[0]]={}
        elif macro=="PEoriginal":doc["originalLabels"][v[0]]=dict(number=v[1],page=v[2])
        elif macro=="PEattribution":authors[v[0]]=dict(created=dict(id=v[1],name=v[2]),modified=dict(id=v[3],name=v[4]))
        else:raise ValueError("Invalid document metadata")
    if "paragraphs" in doc:doc["paragraphs"]=paragraphs
    if "annotationAuthors" in doc:doc["annotationAuthors"]=authors
    groups={"PEasset":"assets","PEsource":"sources","PEassethash":"assetHashes","PEsourcehash":"sourceHashes"}
    for macro,v in records(private["local.tex"]):
        if macro=="PEresourcegroup":
            if v[0] not in (*groups.values(),"importReport"):raise ValueError("Invalid local group")
            doc[v[0]]={}
        elif macro in groups:doc[groups[macro]][v[0]]=v[1]
        elif macro=="PEupload":doc["uploadDirectory"]=v[0]
        elif macro=="PEremoteedited":
            if v[0] not in ("0","1"):raise ValueError("Invalid provenance")
            doc["remoteEdited"]=v[0]=="1"
        elif macro=="PEreportstring":doc["importReport"][v[0]]=v[1]
        elif macro=="PEreportint":doc["importReport"][v[0]]=int(v[1])
        elif macro=="PEreportlist":doc["importReport"][v[0]]=[]
        elif macro=="PEreportitem":doc["importReport"][v[0]].append(v[1])
        else:raise ValueError("Invalid private metadata")
    return doc
