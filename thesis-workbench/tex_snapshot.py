"""Complete snapshot projection for the PE-native TeX storage prototype.

The file map is the text codec boundary, not a resource-copying or
authorization API. Machine-local paths/provenance are deliberately returned
in a separate private map and MUST NOT be published or committed to the
portable project repository. No document JSON is written.
"""
import re
import copy

import tex_document as t
from document_core import validate_node_fields, ProjectionError

# All metadata commands have a fixed field schema. Text is escaped TeX,
# including line breaks; no JSON serialization or executable metadata.
ARITY = {
    "PEschema":2,"PEdocumentid":1,"PEtitleabsent":0,"PEsectionfield":2,
    "PEparagraphs":0,"PEparagraph":2,"PEoriginal":3,
    "PEreportstring":2,"PEreportint":2,"PEreportlist":1,"PEreportitem":2,
    "PEasset":2,"PEsource":2,"PEassethash":2,"PEsourcehash":2,
    "PEresourcegroup":1,"PEupload":1,"PEremoteedited":1,
    "PEattribution":5,"PEdeleted":1,
}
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


def mark_deleted(source,deleted_at):
    """New JSON soft deletion: only the timestamp changes."""
    if not source.startswith(r"\PEannotation{"):raise ValueError("Not an active note")
    return rec("PEdeleted",deleted_at)+source


def unmark_deleted(source):
    if not source.startswith(r"\PEdeleted{"):
        raise ValueError("Not a soft-deleted note")
    line,sep,rest=source.partition("\n")
    if not sep or not rest.startswith(r"\PEannotation{"):
        raise ValueError("Invalid soft deletion")
    # Validate the one marker, not the entire annotation body.
    parsed=list(records(line))
    if len(parsed)!=1 or not parsed[0][1][0]:raise ValueError("Invalid deletion timestamp")
    return rest


def chapter_series(layout):
    """Read the template's series boundaries without evaluating TeX."""
    rules = {}
    role = re.compile(r"\\prop_gput:Nnn\s+\\g_pe_thesis_roles_prop\s*\{([A-Za-z0-9_.:-]+)\}\s*\{appendix\}")
    for line in layout.splitlines():
        line = line.strip()
        match = role.fullmatch(line.partition("%")[0].rstrip())
        if match:
            rules[match[1]] = "appendix"
        elif line.startswith("% PE-numbering:"):
            match = re.fullmatch(r"% PE-numbering:\s+([A-Za-z0-9_.:-]+)\s+(arabic|Alph|alph)", line)
            if not match:
                raise ValueError("Invalid PE-numbering declaration")
            rules[match[1]] = match[2]
    return rules


def encode_snapshot(doc, *, template='legacy-book', layout='stable', entry_source=None, reuse=None, derived_files=False):
    """Return portable TeX sources and private local TeX metadata separately."""
    allowed={"format","version","id","title","cover","thesis","blocks","trash","originalLabels",
             "importReport","assets","sources","assetHashes","sourceHashes","uploadDirectory",
             "paragraphs","annotationAuthors","remoteEdited","chapterSeries"}
    if set(doc)-allowed:raise ValueError("Unknown document fields: "+str(set(doc)-allowed))
    if doc["format"]!="paperediter" or doc["version"]!=3:raise ValueError("Unsupported JSON version")
    for space in ("thesis","blocks"):
        for node in doc[space]:validate_node_fields(node,space)
    authors=doc.get("annotationAuthors",{})
    annotations=doc["blocks"]
    if derived_files:
        annotations=[{k:v for k,v in n.items() if k!="file" or v!=virtual_file("blocks",n["id"])} for n in annotations]
    files=t.project_sources(doc.get("title","PaperEditer"),doc["thesis"],series=doc.get("chapterSeries"),annotations=annotations,authors=authors,template=template,layout=layout,entry_source=entry_source,reuse=reuse)
    if "cover" in doc:
        import tex_cover
        files[tex_cover.PATH]=tex_cover.render(doc["cover"])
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
    section_ids={n["id"] for n in doc["thesis"]}
    reuse=reuse or {}
    for n in doc["thesis"]:
        name=section_meta_path(n["id"])
        if name in reuse:
            files[name]=reuse[name]
            continue
        m=""
        for k in ("number","file","source"):
            if k in n and not (derived_files and k=="file" and n[k]==virtual_file("thesis",n["id"])):m+=rec("PEsectionfield",k,n[k])
        if layout!="stable":m+=rec("PEsectionfield","order",n["order"])
        if "numbered" not in n:m+=rec("PEsectionfield","numbered","absent")
        files[name]=m
    by_id={n["id"] for n in doc["blocks"]}
    for ident,a in authors.items():
        if ident not in by_id:
            meta+=rec("PEattribution",ident,a["created"]["id"],a["created"]["name"],a["modified"]["id"],a["modified"]["name"])
    for ident,items in doc.get("paragraphs",{}).items():
        name=section_meta_path(ident) if ident in section_ids else t.annotation_path(ident).replace("annotations/","metadata/",1)
        if name in reuse:
            files[name]=reuse[name]
            continue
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
    if reuse:
        files.update({name:source for name,source in reuse.items() if name in files})
    return files,{"local.tex":private}


def virtual_file(space,ident):
    return space+"/"+ident+".md"


def decode_snapshot(files,private,*,derived_files=False,cache=None):
    """Project exact source bytes; reuse decoded unchanged fragments per project."""
    previous=cache if cache is not None else {}
    next_cache={}
    def parsed(key,source,decode):
        old=previous.get(key)
        try:
            row=old if old is not None and old[0]==source else (source,decode())
        except (ValueError, KeyError, TypeError, IndexError, OverflowError, StopIteration) as exc:
            name=key[1] if len(key)>1 else tex_cover.PATH if key[0]=="cover" else "main.tex"
            raise ProjectionError(name,exc) from exc
        next_cache[key]=row
        return row[1]
    main=files["main.tex"]
    title,paths,headings,layout=parsed(("entry",),main,lambda:(
        *t.decode_entry(main),t.native_headings(main),t.project_layout(main)))
    def metadata(name,source):
        return parsed(("metadata",name),source,lambda:tuple(records(source)))
    doc=dict(title=title,thesis=[],blocks=[],trash=[])
    layout_path = "template/layout.tex"
    if layout_path in files:
        source = files[layout_path]
        series = parsed(("series", layout_path), source, lambda: chapter_series(source))
        if series:
            doc["chapterSeries"] = series.copy()
    import tex_cover
    if tex_cover.PATH in files:
        values=parsed(("cover",),files[tex_cover.PATH],lambda:tex_cover.read(files[tex_cover.PATH]))
        if values:doc["cover"]=copy.deepcopy(values)
    restarts=t.entry_restarts(main)
    stack=[];seen=set();notes=[];authors={};paragraphs={}
    for name in paths:
        if name not in files:raise ProjectionError(name,"Missing section source")
        source=files[name]
        s=parsed(("section",name),(source,headings),lambda:t.decode_section(source,headings))
        if s.layout:next_cache[("layout",name)]=s.layout
        if s.id in seen or s.level>len(stack)+1:raise ValueError("Invalid section tree")
        seen.add(s.id)
        stack=stack[:s.level-1]
        n=dict(id=s.id,title=s.title,level=s.level,numbered=s.numbered,parent=stack[-1] if stack else None,
               order=len(doc["thesis"]),body=s.body)
        stack.append(s.id)
        meta=section_meta_path(s.id)
        for macro,a in metadata(meta,files[meta]):
            if macro=="PEsectionfield":
                k,v=a
                if k=="numbered" and v=="absent":n.pop("numbered",None)
                elif k=="order" and layout!="stable":n[k]=int(v)
                elif k in ("number","file","source"):n[k]=v
                else:raise ValueError("Unexpected section field")
            elif macro=="PEparagraphs":paragraphs[s.id]=[]
            elif macro=="PEparagraph":paragraphs[s.id].append(dict(id=a[0],hash=a[1]))
            else:raise ValueError("Invalid section metadata")
        if s.id in restarts:
            n["restart"]=restarts[s.id]
            validate_node_fields(n,"thesis")
        doc["thesis"].append(n)
    if t.START_RULES in main:
        expected=t.numbering_source(doc["thesis"],t.section_paths(doc["thesis"],layout),headings,doc.get("chapterSeries",{}))
        if not expected or main.count(t.START_RULES)!=1 or expected not in main:
            raise ValueError("Numbering block does not match section rules")
    if list(t.section_paths(doc["thesis"],layout).values())!=paths:raise ValueError("Invalid section layout")
    for name,source in files.items():
        if not name.startswith("annotations/"):continue
        def decode_note():
            h=t.decode_annotation_header(source)
            return h,*t.decode_body_layout(h.body_tex)
        h,body,objects=parsed(("annotation",name),source,decode_note)
        if objects:next_cache[("layout",name)]=objects
        n=dict(copy.deepcopy(h.metadata),body=body)
        if t.annotation_path(n["id"])!=name:raise ValueError("Invalid annotation filename")
        if h.author is not None:authors[n["id"]]=copy.deepcopy(h.author)
        notes.append((n,None))
        meta=name.replace("annotations/","metadata/",1)
        for macro,v in metadata(meta,files.get(meta,"")):
            if macro=="PEparagraphs":paragraphs[n["id"]]=[]
            elif macro=="PEparagraph":paragraphs[n["id"]].append(dict(id=v[0],hash=v[1]))
            else:raise ValueError("Invalid annotation paragraph metadata")
    doc["blocks"]=[n for n,p in t.annotation_order(notes,seen)]
    for macro,v in metadata("metadata/document.tex",files["metadata/document.tex"]):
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
    if derived_files:
        for space in ("thesis","blocks"):
            for node in doc[space]:node.setdefault("file",virtual_file(space,node["id"]))
    if cache is not None:
        cache.clear()
        cache.update(next_cache)
    return doc
