"""Local-only native TeX storage with a recoverable multi-file transaction.

The JSON projection is transient. The private journal contains only file
bytes and a path manifest, never an authoritative JSON document.
All mutating calls require the enclosing Document's OS lock.
"""
import copy
import hashlib
import json
import os
import stat
from pathlib import Path
import re
import shutil
import zipfile

from paragraphs import paragraph_index_valid, rebuild
import tex_document as tex
import tex_snapshot as codec
from workspace import replace_bytes, save_mark, save_fields
from document_core import ProjectionError

TEMPLATE_NAME = re.compile(r"template/(?:[a-zA-Z0-9_.-]+/)*[a-zA-Z0-9_.-]+\.(?:tex|cls|sty|clo|def|cfg|fd|bst|bbx|cbx|lbx)")
TEXT_NAME = re.compile(r"(?:main\.tex|figure-layout\.tex|refs\.bib|(?:annotations|metadata)/[a-zA-Z0-9_.-]+\.tex|sections/(?:[\w.-]+/)*[\w.-]+\.tex|" + TEMPLATE_NAME.pattern + ")")
ASSET_NAME = re.compile(r"[\w.-]+\.(?:png|jpg|jpeg|gif|webp)",re.I)
LOCAL = ".pe-local/local.tex"
RESTORE_EPOCH = ".git/paperediter-restore-epoch"
RESOURCES = "metadata/resources.tex"  # retired on-disk registry
RESOURCE_VIEW = "@figures"  # transient source snapshot inventory; never a file
IGNORE = b"/.pe-local/\n/attachments/\n/main.tex.lock\n/main.aux\n/main.log\n/main.out\n/main.toc\n/main.pdf\n/main.xdv\n/main.fls\n/main.fdb_latexmk\n/main.synctex.gz\n"


def checksum(data):
    return hashlib.sha256(data).hexdigest()


def resource_records(assets,hashes=None):
    result=codec.rec("PEresourcegroup","assets")
    for name in sorted(assets):
        result+=codec.rec("PEasset",name,"figures/"+name)
    if hashes is not None:
        result+=codec.rec("PEresourcegroup","assetHashes")
        for name,value in sorted(hashes.items()):
            if value is not None:result+=codec.rec("PEassethash",name,value)
    return result.encode("utf-8")


def local_records(source):
    """Keep legacy import diagnostics and machine-local provenance private."""
    lines=[]
    for macro,values in codec.records(source):
        if macro in ("PEasset","PEassethash","PEupload"):continue
        if macro=="PEresourcegroup" and values[0] in ("assets","assetHashes"):continue
        lines.append(codec.rec(macro,*values))
    return "".join(lines).encode("utf-8")


def portable_records(source):
    """Decode only a legacy registry for conflict inspection."""
    for macro,values in codec.records(source):
        if macro not in ("PEasset","PEassethash","PEresourcegroup") or (macro=="PEresourcegroup" and values[0] not in ("assets","assetHashes")):
            raise ValueError("Invalid portable resource metadata")
    return source


def resource_names(tree):
    return sorted(p[8:] for p in tree if p.startswith("figures/") and ASSET_NAME.fullmatch(p[8:]))


class TexStorage:
    def __init__(self, entry, *, template=None):
        self.entry=Path(entry).resolve()
        self.root=self.entry.parent
        if self.entry.name!="main.tex":raise ValueError("Open the PE project's main.tex")
        self.pending=self.root/".pe-local"/"transaction"
        self.initial_template=template
        self._decode_cache={}

    def validate_name(self,name):
        if not (TEXT_NAME.fullmatch(name) or name in (LOCAL,RESTORE_EPOCH) or
                name.startswith("figures/") and ASSET_NAME.fullmatch(name[8:])):
            raise ValueError("Invalid managed path: "+name)
        if name.startswith("sections/") and not tex.section_file(name):raise ValueError("Invalid section path")
        if name.startswith("template/") and any(part in (".","..") or part.endswith(".") for part in name.split("/")):
            raise ValueError("Invalid template source path")
    def path(self,name):
        self.validate_name(name)
        p=self.root/name
        # Refuse symlinks/junctions rather than following them outside the project.
        resolved=p.resolve()
        if resolved!=p or not resolved.is_relative_to(self.root):
            raise ValueError("Managed path escapes project: "+name)
        return p

    def template_paths(self):
        folder=self.root/"template"
        if folder.resolve()!=folder:raise ValueError("Linked template directory")
        if not folder.exists():return []
        names=[]
        def visit(directory):
            for p in sorted(directory.iterdir()):
                if p.resolve()!=p:raise ValueError("Linked template source")
                if p.is_dir():visit(p)
                elif p.is_file():
                    name=p.relative_to(self.root).as_posix()
                    if not TEMPLATE_NAME.fullmatch(name):raise ValueError("Unsupported template source: "+name)
                    self.validate_name(name)
                    names.append(name)
        visit(folder)
        return names

    def text_map(self):
        names=["main.tex","figure-layout.tex",*self.template_paths()]
        if self.path(LOCAL).is_file():names.append(LOCAL)
        if self.path("refs.bib").exists():names.append("refs.bib")
        main=self.path("main.tex").read_bytes()
        # File discovery is independent of decoding the editor projection.
        names.extend(dict.fromkeys(name for name in tex.INCLUDE.findall(main.decode("utf-8",errors="replace"))
                                   if tex.section_file(name)))
        for folder in ("annotations","metadata"):
            directory=self.root/folder
            if directory.resolve()!=directory:raise ValueError("Linked source folder")
            if directory.exists():names.extend(folder+"/"+p.name for p in sorted(directory.glob("*.tex")))
        # Resolve each parent once. Directory entries already carry Windows
        # file attributes, so ordinary files need no per-file realpath calls.
        # Reparse points/symlinks and unusual files use the original checked
        # path rather than trusting enumeration.
        directories={}
        for name in names:
            self.validate_name(name)
            if name=="main.tex":continue
            p=self.root/name
            directories.setdefault(p.parent,[]).append((name,p))
        result={"main.tex":main}
        for directory,items in directories.items():
            if directory.resolve()!=directory:raise ValueError("Linked source folder")
            if not directory.exists() and all(n.startswith("sections/") for n,_ in items):continue
            with os.scandir(directory) as entries:
                indexed={entry.name:entry for entry in entries}
            for name,p in items:
                entry=indexed.get(p.name)
                if entry is None and name.startswith("sections/"):continue
                if entry is not None:
                    info=entry.stat(follow_symlinks=False)
                    if stat.S_ISREG(info.st_mode) and not getattr(info,"st_file_attributes",0)&stat.FILE_ATTRIBUTE_REPARSE_POINT:
                        result[name]=p.read_bytes()
                        continue
                result[name]=self.path(name).read_bytes()
        result[RESOURCE_VIEW]=resource_records(self.image_names())
        return result

    def compile_files(self):
        """Only project source, template and figure files can enter the build."""
        names=["main.tex",*self.template_paths()]
        for name in ("figure-layout.tex","refs.bib"):
            if self.path(name).is_file():names.append(name)
        def visit(directory):
            if directory.resolve()!=directory:raise ValueError("Linked section directory")
            if not directory.exists():return
            for child in directory.iterdir():
                if child.is_dir():visit(child)
                elif child.suffix==".tex":names.append(child.relative_to(self.root).as_posix())
        visit(self.root/"sections")
        return {name:self.path(name).read_bytes() for name in names}

    def image_names(self):
        """Discover portable image files; reject linked resources."""
        folder=self.root/"figures"
        if folder.resolve()!=folder:raise ValueError("Linked figures directory")
        names=[]
        if folder.exists():
            with os.scandir(folder) as entries:
                for item in entries:
                    if not ASSET_NAME.fullmatch(item.name):continue
                    info=item.stat(follow_symlinks=False)
                    if stat.S_ISREG(info.st_mode) and not getattr(info,"st_file_attributes",0)&getattr(stat,"FILE_ATTRIBUTE_REPARSE_POINT",0):
                        names.append(item.name)
                    elif item.is_file():
                        self.path("figures/"+item.name)
                        names.append(item.name)
        return sorted(names)

    def require_schema(self):
        codec.require_schema(self.path("metadata/document.tex").read_bytes().decode("utf-8"))

    def project_doc(self, data):
        # The inventory comes only from the actual filesystem or an immutable
        # Git tree. Old registries and private asset paths are not authoritative.
        local=local_records(data.get(LOCAL,b"").decode("utf-8")).decode("utf-8")
        view=data.get(RESOURCE_VIEW)
        if view is None:view=resource_records(self.image_names())
        local+=view.decode("utf-8")
        files={}
        for name,raw in data.items():
            if name in (LOCAL,RESOURCES,RESOURCE_VIEW):continue
            try:files[name]=raw.decode("utf-8")
            except UnicodeDecodeError as exc:raise ProjectionError(name,exc) from exc
        doc=codec.decode_snapshot(files,{"local.tex":local},derived_files=True,cache=self._decode_cache)
        doc.setdefault("assets",{})
        # Native image contents are versioned by Git, not a second hash registry.
        doc.pop("assetHashes",None)
        doc.setdefault("sources",{})
        doc.setdefault("importReport",{})
        for name,relative in doc["assets"].items():
            if not ASSET_NAME.fullmatch(name) or relative!="figures/"+name:
                raise ValueError("Nonportable image registration")
            doc["assets"][name]=str(self.path(relative))
        uploads=self.root/".pe-local"/"uploads"
        if uploads.resolve()!=uploads:raise ValueError("Linked upload directory")
        doc["uploadDirectory"]=str(uploads)
        return doc

    def portable_candidate(self, data):
        """Compute the portable resource projection without writing files."""
        changes={}
        if RESOURCES in data:changes[RESOURCES]=None
        if LOCAL in data:
            cleaned=local_records(data[LOCAL].decode("utf-8"))
            if cleaned!=data[LOCAL]:changes[LOCAL]=cleaned
        candidate={**data,**changes}
        for name,value in changes.items():
            if value is None:candidate.pop(name)
        if RESOURCE_VIEW not in candidate:candidate[RESOURCE_VIEW]=resource_records(self.image_names())
        return candidate,changes

    def ensure_portable(self, data):
        """Retire obsolete resource metadata under the Document lock."""
        candidate,changes=self.portable_candidate(data)
        if changes:
            # Do not migrate a project whose source cannot be decoded.
            self.project_doc(candidate)
            self.commit(changes,{n:data.get(n) for n in changes})
        return candidate

    def encoded_files(self,files,private,doc):
        result={n:s.encode("utf-8") for n,s in files.items()}
        result[RESOURCE_VIEW]=resource_records(doc["assets"])
        # Empty machine-local fields are implicit on a clean clone.
        extra={k:v for k,v in doc.items() if k in ("sources","sourceHashes","importReport","remoteEdited") and (v or k in ("sourceHashes","remoteEdited"))}
        if extra or self.path(LOCAL).exists():
            result[LOCAL]=local_records(private["local.tex"])
        return result

    def read(self):
        data=self.text_map()
        return self.project_doc(data),data

    def encode(self,doc,*,layout=None,reuse=None,entry_source=None):
        portable=copy.deepcopy(doc)
        portable["assets"]={name:"figures/"+name for name in doc["assets"]}
        portable["uploadDirectory"]=".pe-local/uploads"
        source=entry_source if entry_source is not None else self.entry.read_bytes().decode("utf-8") if self.entry.exists() else None
        template=tex.project_template(source) if source is not None else (self.initial_template or "book")
        if layout is None:layout="stable"
        files,private=codec.encode_snapshot(portable,template=template,layout=layout,entry_source=source if template=="custom" else None,reuse=reuse,derived_files=True)
        result=self.encoded_files(files,private,doc)
        if template=="custom":
            result["figure-layout.tex"]=self.path("figure-layout.tex").read_bytes()
        if source is not None:
            import tex_cover
            for name in self.template_paths():
                raw=self.path(name).read_bytes()
                if name==tex_cover.PATH:
                    raw=tex_cover.render(doc.get("cover",{}),raw.decode("utf-8")).encode("utf-8")
                result[name]=raw
        if template!="legacy-book":
            bib=self.path("refs.bib")
            if bib.exists():result["refs.bib"]=bib.read_bytes()
            elif self.entry.exists():
                if template!="custom":raise ValueError("Native bibliography file missing")
            else:
                from latex_provider import bibliography
                result["refs.bib"]=bibliography(doc).encode("utf-8")
        return result

    def change_template(self,doc,template):
        """Upgrade a managed project explicitly without changing its projection."""
        if template not in ("article","book"):raise ValueError("Invalid native template")
        data=self.text_map()
        if self.project_doc(data)!=doc:raise ValueError("Document changed")
        previous=tex.project_template(data["main.tex"].decode("utf-8"))
        if previous==template:return False
        if previous=="custom":raise ValueError("Edit custom project templates in source")
        layout=tex.project_layout(data["main.tex"].decode("utf-8"))
        _,reuse=self.source_reuse(doc,doc,data,target_layout=layout)
        canonical=self.encode(doc,layout=layout,reuse=reuse)
        if canonical!=data:raise ValueError("Unmanaged source; refusing template rewrite")
        _,reuse=self.source_reuse(doc,doc,data)
        reuse={name:value for name,value in reuse.items() if name.startswith(("metadata/","annotations/"))}
        portable=copy.deepcopy(doc)
        portable["assets"]={name:"figures/"+name for name in doc["assets"]}
        portable["uploadDirectory"]=".pe-local/uploads"
        files,private=codec.encode_snapshot(portable,template=template,derived_files=True,reuse=reuse)
        target=self.encoded_files(files,private,doc)
        from latex_provider import bibliography
        target["refs.bib"]=data["refs.bib"] if "refs.bib" in data else bibliography(doc).encode("utf-8")
        if self.project_doc(target)!=doc:raise ValueError("Template conversion would change content")
        changes={n:target.get(n) for n in set(data)|set(target) if n!=RESOURCE_VIEW and data.get(n)!=target.get(n)}
        self.commit(changes,{n:data.get(n) for n in changes})
        return True

    def normalize_layout(self,doc):
        """Transactionally normalize the current source, not its Git history."""
        data=self.text_map()
        if self.project_doc(data)!=doc:raise ValueError("Document changed")
        layout=tex.project_layout(data["main.tex"].decode("utf-8"))
        if layout=="stable":return False
        _,reuse=self.source_reuse(doc,doc,data,target_layout=layout)
        if self.encode(doc,layout=layout,reuse=reuse)!=data:raise ValueError("Unmanaged source; refusing directory migration")
        _,reuse=self.source_reuse(doc,doc,data)
        target=self.encode(doc,reuse=reuse)
        if self.project_doc(target)!=doc:raise ValueError("Directory migration would change content")
        changes={n:target.get(n) for n in set(data)|set(target) if n!=RESOURCE_VIEW and data.get(n)!=target.get(n)}
        self.commit(changes,{n:data.get(n) for n in changes})
        self.prune_section_dirs(changes)
        return True

    def prune_section_dirs(self,changes):
        # Only attempt to remove now-empty directories of deleted managed files.
        dirs=set()
        for name,value in changes.items():
            if value is None and name.startswith("sections/"):
                p=self.path(name).parent
                while p!=self.root/"sections":
                    dirs.add(p);p=p.parent
        for p in sorted(dirs,key=lambda p:len(p.parts),reverse=True):
            try:p.rmdir()
            except OSError:pass

    def prepare_assets(self,doc,old=None,*,prepared=()):
        """Copy registered resources, preserving exact image bytes and names."""
        assets={}
        for name,source in doc["assets"].items():
            if not ASSET_NAME.fullmatch(name):raise ValueError("Unsupported asset name")
            if name in prepared:
                if source!=str(self.path("figures/"+name)):
                    raise ValueError("Prepared image must use its project path")
                continue
            # Existing registrations were verified on transaction entry.
            # Only new/changed resources require path resolution and copy.
            if old is not None and old["assets"].get(name)==source and old.get("assetHashes",{}).get(name)==doc.get("assetHashes",{}).get(name):
                continue
            target=self.path("figures/"+name)
            source=Path(source).resolve()
            if source!=target:
                data=source.read_bytes()
                expected=doc.get("assetHashes",{}).get(name)
                if expected and checksum(data)!=expected:raise ValueError("Image changed: "+name)
                if target.exists():
                    if target.read_bytes()!=data:raise ValueError("Project image collision: "+name)
                else:assets["figures/"+name]=data
            elif not target.is_file():
                raise FileNotFoundError(name)
            doc["assets"][name]=str(target)
        # Incoming copied/uploaded assets were verified above; existing images
        # need no content hash in the native document projection.
        doc.pop("assetHashes",None)
        doc["uploadDirectory"]=str(self.root/".pe-local"/"uploads")
        return assets

    def _journal_path(self):
        if self.pending.resolve()!=self.pending:
            raise ValueError("Linked transaction directory")
        return self.pending

    def recover(self):
        """Rollback an interrupted save before another PE reader sees it."""
        pending=self._journal_path()
        if not pending.exists():return
        manifest=pending/"manifest.json"
        archive=pending/"rollback.zip"
        if (pending/"committed").exists():
            self._discard(pending)
            return
        if not manifest.is_file() and not archive.is_file():
            # No target changes occur until the manifest is published.
            self._discard(pending)
            return
        if archive.is_file():
            with zipfile.ZipFile(archive) as journal:
                rows=json.loads(journal.read("manifest.json"))
                self._rollback(rows,lambda i:journal.read(f"{i}.old"))
        else:
            # Recover journals left by earlier versions.
            rows=json.loads(manifest.read_bytes())
            self._rollback(rows,lambda i:(pending/f"{i}.old").read_bytes())
        self._discard(pending)

    def _rollback(self,rows,read_before):
        if not isinstance(rows,list):raise ValueError("Invalid transaction journal")
        for i,row in enumerate(rows):
            if set(row)!={"name","before","after"}:raise ValueError("Invalid journal entry")
            target=self.path(row["name"])
            before=read_before(i) if row["before"] is not None else None
            if before is not None and checksum(before)!=row["before"]:raise ValueError("Corrupt rollback file")
            actual=target.read_bytes() if target.exists() else None
            sig=checksum(actual) if actual is not None else None
            if sig not in (row["before"],row["after"]):
                raise RuntimeError("External edit during interrupted save; journal retained")
        for i,row in enumerate(rows):
            target=self.path(row["name"])
            if row["before"] is None:target.unlink(missing_ok=True)
            else:
                before=read_before(i)
                if target.exists() and target.read_bytes()==before:continue
                replace_bytes(target,before)

    def _discard(self,pending):
        # Invalidate the manifest BEFORE removing backup files. If cleanup
        # is interrupted the next opener can discard an unpublished journal.
        # Do not depend on renaming a directory on Windows.
        import time
        for attempt in range(8):
            try:
                (pending/"manifest.json").unlink(missing_ok=True)
                (pending/"rollback.zip").unlink(missing_ok=True)
                shutil.rmtree(pending)
                return
            except PermissionError:
                if attempt==7:raise
                time.sleep(.05*(attempt+1))

    def add_restore_epoch(self,changes,expected,epoch):
        path=self.path(RESTORE_EPOCH)
        expected[RESTORE_EPOCH]=path.read_bytes() if path.exists() else None
        changes[RESTORE_EPOCH]=epoch.encode("ascii")

    def commit(self,changes,expected):
        if not changes:return
        save_fields(changed_files=len(changes))
        pending=self._journal_path()
        if pending.exists():raise RuntimeError("Unrecovered transaction")
        pending.mkdir(parents=True)
        rows=[]
        try:
            # One durable rollback archive contains every previous file
            # and the manifest. New bytes need no separate durable copy:
            # each target is replaced atomically after journal publication.
            temp=pending/"rollback.tmp"
            with temp.open("xb") as stream:
                with zipfile.ZipFile(stream,"w",compression=zipfile.ZIP_STORED) as journal:
                    for i,(name,after) in enumerate(sorted(changes.items())):
                        target=self.path(name)
                        before=expected[name]
                        actual=target.read_bytes() if target.exists() else None
                        if actual!=before:raise RuntimeError("Project changed during save: "+name)
                        if before is not None:journal.writestr(f"{i}.old",before)
                        rows.append({"name":name,"before":checksum(before) if before is not None else None,
                                     "after":checksum(after) if after is not None else None})
                    journal.writestr("manifest.json",json.dumps(rows).encode("utf-8"))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temp,pending/"rollback.zip")
            save_mark("journal_prepare")
            for i,row in enumerate(rows):
                target=self.path(row["name"])
                actual=target.read_bytes() if target.exists() else None
                sig=checksum(actual) if actual is not None else None
                if sig!=row["before"]:raise RuntimeError("Project changed during save: "+row["name"])
                after=changes[row["name"]]
                if after is None:target.unlink(missing_ok=True)
                else:replace_bytes(target,after)
            save_mark("journal_apply")
            replace_bytes(pending/"committed",b"1")
            save_mark("journal_commit_marker")
        except BaseException:
            self.recover()
            raise
        try:self._discard(pending)
        except PermissionError:pass
        save_mark("journal_cleanup")

    def source_reuse(self,old,doc,data,*,target_layout="stable"):
        """Reuse unchanged source; moving a section does not rename its file."""
        from latex_provider import SHARED_MATH
        layout=tex.project_layout(data["main.tex"].decode("utf-8"))
        old_paths=tex.section_paths(old["thesis"],layout)
        new_paths=tex.section_paths(doc["thesis"],target_layout)
        owned={"main.tex","figure-layout.tex","metadata/document.tex",RESOURCES,LOCAL,*old_paths.values()}
        reuse={}
        def keep(target,source):
            if source in data:reuse[target]=data[source].decode("utf-8")
        def keep_layout(target,source,previous,node):
            if source not in data:
                return
            raw=data[source].decode("utf-8")
            if source.startswith("sections/"):
                header=tex.decode_header(raw,tex.native_headings(data["main.tex"].decode("utf-8")))
            else:
                header=tex.decode_annotation_header(raw)
            body,objects=tex.decode_body_layout(header.body_tex)
            if body != previous["body"]:
                raise ValueError("Source no longer matches the saved body: "+source)
            spans=list(tex.source_paragraphs(header.body_tex,body,objects))
            before=previous_paragraphs.get(node["id"],[])
            after=paragraphs.get(node["id"],[])
            by_id={p["id"]:(text,original) for p,(_,_,text,original,_) in zip(before,spans)}
            keep=list(objects)
            for i,(a,b,text) in enumerate(tex.prose_spans(node["body"])):
                prior=by_id.get(after[i]["id"]) if i<len(after) else None
                if prior and prior[0]==text:
                    keep.append(((a,b),prior[1]))
            reuse[("layout",target)]=tuple(keep)
        def fields(node,keys):return {k:node[k] for k in keys if k in node}
        old_nodes={n["id"]:n for n in old["thesis"]}
        previous_paragraphs=old.get("paragraphs",{})
        paragraphs=doc.get("paragraphs",{})
        for ident in old_nodes:owned.add(codec.section_meta_path(ident))
        for n in doc["thesis"]:
            ident=n["id"]; previous=old_nodes.get(ident)
            if previous is None:continue
            keys=("id","title","level","numbered","body")
            if fields(previous,keys)==fields(n,keys) and previous_paragraphs.get(ident)==paragraphs.get(ident) and not SHARED_MATH.get():
                keep(new_paths[ident],old_paths[ident])
            elif not SHARED_MATH.get():keep_layout(new_paths[ident],old_paths[ident],previous,n)
            keys=("number","file","source")
            if target_layout!="stable":keys+=("order",)
            if layout==target_layout and fields(previous,keys)==fields(n,keys):
                meta=codec.section_meta_path(ident);keep(meta,meta)
        previous_notes={n["id"]:n for n in old["blocks"]}
        old_authors=old.get("annotationAuthors",{}); authors=doc.get("annotationAuthors",{})
        for ident in previous_notes:
            owned.add(tex.annotation_path(ident))
        for n in doc["blocks"]:
            ident=n["id"];previous=previous_notes.get(ident); name=tex.annotation_path(ident)
            if previous==n and previous_paragraphs.get(ident)==paragraphs.get(ident) and old_authors.get(ident)==authors.get(ident) and not SHARED_MATH.get():keep(name,name)
            elif previous and not SHARED_MATH.get():keep_layout(name,name,previous,n)
        def numbering_inputs(nodes):
            return [(n["id"],n["level"],n.get("restart"),n.get("numbered",True)) for n in nodes]
        same_numbering=numbering_inputs(old["thesis"])==numbering_inputs(doc["thesis"])
        if same_numbering and target_layout==layout and old.get("title")==doc.get("title") and list(old_paths.values())==list(new_paths.values()) and not SHARED_MATH.get():keep("main.tex","main.tex")
        keys=("format","version","id","title","originalLabels","annotationAuthors")
        if (fields(old,keys)==fields(doc,keys)
                and previous_notes.keys()=={n["id"] for n in doc["blocks"]}):
            keep("metadata/document.tex","metadata/document.tex")
        keep("figure-layout.tex","figure-layout.tex")
        return owned,reuse

    def save(self,doc,old,data,*,asset_updates=None,restore_epoch=None,view=None):
        current=self.text_map()
        save_fields(managed_files=len(current))
        save_mark("reread_source")
        if current!=data:raise RuntimeError("Project changed during save; reopen and retry")
        if not paragraph_index_valid(doc):
            doc["paragraphs"] = rebuild(old,doc)
        asset_updates=asset_updates or {}
        assets=self.prepare_assets(doc,old,prepared=asset_updates)
        save_mark("prepare_assets")
        # Diff against the bytes represented by the visible model. Files
        # excluded by a failed read stay on disk, including external changes.
        base=data if view is None else view
        owned,reuse=self.source_reuse(old,doc,base)
        save_fields(reused_source_files=len(reuse))
        save_mark("plan_source_changes")
        new=self.encode(doc,reuse=reuse,entry_source=base["main.tex"].decode("utf-8"))
        save_mark("encode_candidate")
        changes={name:new.get(name) for name in owned|set(new) if name!=RESOURCE_VIEW and base.get(name)!=new.get(name)}
        if view is not None:
            overlap=sorted(name for name in changes if base.get(name)!=data.get(name))
            if overlap:
                raise RuntimeError("External TeX edit conflicts with received edits: "+", ".join(overlap))
        expected={n:data.get(n) for n in changes}
        for name,value in assets.items():
            changes[name]=value;expected[name]=None
        # Only trusted replica synchronization can replace registered image
        # bytes in place. The caller supplies the exact observed bytes, and
        # the source journal performs a second compare-and-swap on disk.
        for name,(before,after) in asset_updates.items():
            if not ASSET_NAME.fullmatch(name) or (after is not None)!=(name in doc["assets"]):
                raise ValueError("Invalid prepared image update")
            path="figures/"+name
            if before!=after:
                changes[path]=after;expected[path]=before
        candidate=dict(data)
        candidate[RESOURCE_VIEW]=new[RESOURCE_VIEW]
        for name,value in changes.items():
            if name.startswith("figures/"):continue
            if value is None:candidate.pop(name,None)
            else:candidate[name]=value
        save_mark("compute_changes")
        if restore_epoch is not None:self.add_restore_epoch(changes,expected,restore_epoch)
        self.commit(changes,expected)
        self.prune_section_dirs(changes)
        if view is not None:
            for name in changes:
                if name.startswith("figures/"):continue
                if name in candidate:view[name]=candidate[name]
                else:view.pop(name,None)
            view[RESOURCE_VIEW]=candidate[RESOURCE_VIEW]
        save_mark("finalize_source_cache")
        return candidate

    @classmethod
    def create(cls,root,doc,*,template="book"):
        root=Path(root).resolve()
        if root.exists() and any(root.iterdir()):
            raise FileExistsError("Target project must be empty")
        root.mkdir(parents=True,exist_ok=True)
        store=cls(root/"main.tex",template=template)
        doc=copy.deepcopy(doc)
        doc.pop("id",None)
        doc["trash"]=[]
        assets=store.prepare_assets(doc)
        files=store.encode(doc)
        files.pop(RESOURCE_VIEW)
        changes={**assets,**files}
        store.commit(changes,{n:None for n in changes})
        replace_bytes(root/".gitignore",IGNORE)
        replace_bytes(root/".gitattributes",b"*.tex -text diff merge\n*.bib -text diff merge\n")
        return store.entry
