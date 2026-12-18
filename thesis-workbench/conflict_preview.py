"""Read-only conflict projections from immutable Git and replica snapshots.

The preview never parses conflict markers and never reads the live document's
images. Its source values are still the exact inputs to the merge engine.
"""
import base64
import hashlib
import io
from urllib.parse import unquote

import tex_document as tex
from tex_storage import ASSET_NAME, TEXT_NAME
from workspace import IMAGE


def thumbnail(data):
    if not data:
        return None
    from PIL import Image, ImageOps
    try:
        with Image.open(io.BytesIO(data)) as img:
            if img.format not in ("PNG", "JPEG", "GIF", "WEBP") or img.width*img.height > 50_000_000:
                return None
            img=ImageOps.exif_transpose(img)
            img.thumbnail((640,640))
            out=io.BytesIO()
            img.convert("RGBA").save(out,format="PNG",optimize=True)
        return "data:image/png;base64,"+base64.b64encode(out.getvalue()).decode("ascii")
    except (OSError,ValueError,Image.DecompressionBombError):
        return None


def body_images(body):
    return {unquote(m[2][len("/assets/"):]) for m in IMAGE.finditer(body or "")
            if ASSET_NAME.fullmatch(unquote(m[2][len("/assets/"):]))}


def node_view(node, *, note=False):
    return {"title":"批注" if note else node.get("title","章节"),"body":node.get("body",""),
            "id":node.get("id"),"deleted":bool(node.get("deletedAt")),
            "fields":{k:node[k] for k in ("level","numbered","restart","parent","textBindings","objectBindings","freePlacements","annotation","deletedAt") if k in node}}


def outline_rows(nodes, at_risk=(), image_lookup=None):
    rows=[]
    for n in nodes:
        row={"key":n["id"],"label":n.get("title") or "批注","level":n.get("level",1),
             "numbered":n.get("numbered",True),"parent":n.get("parent")}
        if n["id"] in at_risk:
            row["body"]=n.get("body","")
            if image_lookup:row["images"]=image_lookup(row["body"])
        rows.append(row)
    return rows


class GitConflictPreview:
    def __init__(self,repo,versions):
        self.repo=repo
        self.versions=versions
        self.trees={}
        self.docs={}
        self.thumbs={}
        self.outlines={}
        self._history=None

    def tree(self,side):
        if side not in self.trees:
            oid=self.versions.get(side)
            result={}
            if oid:
                for row in self.repo.command("ls-tree","-r","-z",oid).stdout.split(b"\0"):
                    if not row:continue
                    header,name=row.split(b"\t",1)
                    mode,kind,blob=header.split()
                    if kind==b"blob" and mode in (b"100644",b"100755"):
                        result[name.decode("utf-8")]=blob.decode("ascii")
            self.trees[side]=result
        return self.trees[side]

    def read(self,side,path):
        blob=self.tree(side).get(path)
        if blob:return self.repo.command("cat-file","blob",blob).stdout
        return None

    def text(self,side,path):
        value=self.read(side,path)
        return value.decode("utf-8") if value is not None else None

    def snapshot(self,side):
        if side not in self.docs:
            doc=None
            if self.versions.get(side):
                try:
                    from tex_history import NativeHistory
                    if self._history is None:
                        self._history=NativeHistory(self.repo.root/"main.tex",read_only=True)
                    doc=self._history._snapshot(self.versions[side])
                except (ValueError,TypeError,KeyError,RuntimeError,OSError,IndexError,StopIteration,OverflowError):
                    pass
            self.docs[side]=doc
        return self.docs[side]

    def image(self,side,name):
        path="figures/"+name
        blob=self.tree(side).get(path)
        if not blob:return None
        if blob not in self.thumbs:
            size=int(self.repo.output("cat-file","-s",blob))
            self.thumbs[blob]=thumbnail(self.repo.command("cat-file","blob",blob).stdout) if size<=32*1024*1024 else None
        return {"identity":blob,"preview":self.thumbs[blob]}

    def images(self,side,body,candidate=False):
        result={}
        for name in sorted(body_images(body)):
            selected=side
            if candidate:
                a,b,o=(self.tree(s).get("figures/"+name) for s in ("local","remote","base"))
                # Follow an automatic three-way image merge. A divergent
                # image has its own choice; its exact final image is supplied
                # by the combined candidate preview.
                if a==o:selected="remote"
                elif b==o:selected="local"
                elif a!=b:
                    result[name]={"identity":None,"preview":None,"pending":True}
                    continue
            result[name]=self.image(selected,name)
        return result

    def headings(self,side):
        main=self.text(side,"main.tex")
        try:return tex.native_headings(main)
        except (ValueError,TypeError,AttributeError):return tex.HEADINGS

    def included(self,side):
        if side not in self.outlines:
            try:self.outlines[side]=set(tex.decode_entry(self.text(side,"main.tex"))[1])
            except (ValueError,TypeError,AttributeError):self.outlines[side]=set()
        return self.outlines[side]

    def outline(self,side,value,candidate):
        title,paths=tex.decode_entry(value)
        headings=tex.native_headings(value)
        rows=[]
        for path in paths:
            source=self.text(side,path)
            if candidate:
                other="remote" if side=="local" else "local"
                original=self.text("base",path)
                incoming=self.text(other,path)
                if source==original:source=incoming
            if source is None:
                rows.append({"key":path,"label":"缺少章节文件："+path,"level":1})
                continue
            try:
                h=tex.decode_header(source,headings)
                row={"key":h.id,"label":h.title,"level":h.level,"numbered":h.numbered}
                if any(path not in self.included(s) for s in self.versions):
                    row["body"]=tex.decode_body(h.body_tex)
                    row["images"]=self.images(side,row["body"],candidate)
                rows.append(row)
            except ValueError:
                rows.append({"key":path,"label":path,"level":1})
        return {"title":title,"rows":rows,"kind":"outline"}

    def project(self,path,side,value,*,candidate=False):
        if value is None:return None
        try:
            if path.startswith("figures/") and ASSET_NAME.fullmatch(path[8:]):
                return {"title":path[8:],"image":self.image(side,path[8:]),"kind":"image"}
            if path=="metadata/resources.tex":
                from tex_snapshot import records
                from tex_storage import portable_records
                entries={}
                for macro,args in records(portable_records(value)):
                    if macro in ("PEasset","PEassethash"):
                        name,data=args
                        entries.setdefault(name,{"name":name})["path" if macro=="PEasset" else "hash"]=data
                return {"title":"图片资源登记","entries":[entries[n] for n in sorted(entries)]}
            if path=="main.tex":
                return self.outline(side,value,candidate)
            if path=="template/cover.tex":
                from tex_cover import read
                return {"title":"封面信息","fields":read(value)}
            if tex.section_file(path) or path.startswith("annotations/") and path.endswith(".tex"):
                note=path.startswith("annotations/")
                doc=self.snapshot(side) if not candidate else None
                if note:
                    header=tex.decode_annotation_header(value)
                    ident=header.id
                    node=next((n for n in doc["blocks"] if n["id"]==ident),None) if doc else None
                    if node is None:node={**header.metadata,"id":ident,"body":tex.decode_body(header.body_tex)}
                else:
                    header=tex.decode_header(value,self.headings(side))
                    ident=header.id
                    node=next((n for n in doc["thesis"] if n["id"]==ident),None) if doc else None
                    if node is None:node={"id":ident,"title":header.title,"level":header.level,
                                         "numbered":header.numbered,"body":tex.decode_body(header.body_tex)}
                view=node_view(node,note=note)
                # The section file controls its own heading and content;
                # tree parentage is previewed by the entry file.
                view["fields"].pop("parent",None)
                view["images"]=self.images(side,view["body"],candidate)
                return view
            if path.startswith("metadata/") and TEXT_NAME.fullmatch(path):
                from tex_snapshot import records
                rows=[]
                for macro,args in records(value):
                    rows.append({"key":macro+":"+str(len(rows)),"label":macro,"value":" · ".join(args)})
                return {"title":"文档元数据","rows":rows,"kind":"metadata"}
        except (ValueError,TypeError,KeyError,IndexError,RuntimeError,StopIteration,OverflowError):
            pass
        # A failure affects only this side; other valid sides still render.
        return {"title":path,"source":value,"kind":"source"}


def replica_conflicts(conflicts, snapshots, endpoints, *, desired=None, choices=None):
    """Public transport already merges semantic objects; project those exact
    conflict values through the same UI, rather than displaying JSON/Markdown."""
    thumbs={}
    def image(digest):
        if not digest:return None
        if digest not in thumbs:
            data=None
            for endpoint in endpoints:
                try:
                    candidate=endpoint.image(digest)
                except (OSError,RuntimeError,ValueError):
                    continue
                if isinstance(candidate,bytes) and len(candidate)<=32*1024*1024 and hashlib.sha256(candidate).hexdigest()==digest:
                    data=candidate
                    break
            thumbs[digest]=thumbnail(data)
        return {"identity":digest,"preview":thumbs[digest]}
    def project(c,side):
        value=c.get(side)
        if value is None:return None
        key=c["key"]
        snapshot=snapshots[side]
        if key.startswith("image:"):
            return {"title":key[6:],"kind":"image","image":image(value)}
        if ":body:" in key or key.endswith(":body"):
            view={"title":c["label"],"body":value}
        elif isinstance(value,dict) and isinstance(value.get("body"),str):
            view=node_view(value,note=key.startswith("blocks:"))
        elif isinstance(value,list) and all(isinstance(n,dict) and "id" in n for n in value):
            versions=[{n["id"]:n for n in seq} for seq in (c.get("local") or [],c.get("remote") or [],c.get("base") or [])]
            risk={n["id"] for n in value if any(n["id"] not in m for m in versions)}
            return {"title":c["label"],"kind":"outline","rows":outline_rows(value,risk,lambda body:images(snapshot,body))}
        elif key=="identity-transaction" and isinstance(value,dict):
            nodes=value.get("thesis",[])+value.get("blocks",[])
            return {"title":c["label"],"kind":"outline","rows":outline_rows(nodes,{n["id"] for n in nodes},lambda body:images(snapshot,body))}
        else:
            return {"title":c["label"],"fields":{"内容":value}}
        view["images"]=images(snapshot,view["body"])
        return view
    def images(snapshot,body):
        return {name:image(snapshot["images"].get(name)) for name in body_images(body)}
    if desired is not None:
        snapshots={**snapshots,"candidate":desired}
        resolved={}
        for c in conflicts:
            key=c["key"]
            value=c.get(choices[key])
            if key.startswith("structure:"):value=desired["state"][key.split(":",1)[1]]
            elif key=="identity-transaction":value=desired["state"]
            elif key.startswith("image:"):value=desired["images"].get(key[6:])
            resolved[key]=project({**c,"candidate":value},"candidate")
        return resolved
    return [{**c,"rendered":{side:project(c,side) for side in ("local","remote","base")},
             "resolutionMode":"fragment"} for c in conflicts]
