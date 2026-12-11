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
from decimal import Decimal

import tex_document as tex
import tex_snapshot as codec
from workspace import replace_bytes, save_mark, save_fields

TEMPLATE_NAME = re.compile(r"template/(?:[a-zA-Z0-9_.-]+/)*[a-zA-Z0-9_.-]+\.(?:tex|cls|sty|clo|def|cfg|fd|bst|bbx|cbx|lbx)")
TEXT_NAME = re.compile(r"(?:main\.tex|figure-layout\.tex|refs\.bib|(?:annotations|metadata)/[a-zA-Z0-9_.-]+\.tex|sections/(?:[\w.-]+/)*[\w.-]+\.tex|" + TEMPLATE_NAME.pattern + ")")
ASSET_NAME = re.compile(r"[\w.-]+\.(?:png|jpg|jpeg|gif|webp)",re.I)
LOCAL = ".pe-local/local.tex"
RESOURCES = "metadata/resources.tex"
IGNORE = b"/.pe-local/\n/main.tex.lock\n/main.aux\n/main.log\n/main.out\n/main.toc\n/main.pdf\n/main.xdv\n/main.fls\n/main.fdb_latexmk\n/main.synctex.gz\n"


def checksum(data):
    return hashlib.sha256(data).hexdigest()


def equivalent_table_metadata(source, canonical):
    """Accept exact decimal spelling differences in generated table metadata only."""
    if source is None or canonical is None:return False
    pattern=re.compile(rb"(?m)^(\\PE(?:col|row)\{[^{}\r\n]+\}\{)(-?[0-9]+(?:\.[0-9]+)?)(\})(?=\r?$)")
    def normalize(data):
        def number(match):
            value=format(Decimal(match[2].decode('ascii')), 'f')
            if '.' in value:value=value.rstrip('0').rstrip('.')
            return match[1]+value.encode('ascii')+match[3]
        return pattern.sub(number,data)
    return normalize(source)==normalize(canonical)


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

    def validate_name(self,name):
        if not (TEXT_NAME.fullmatch(name) or name==LOCAL or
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
        names.extend(tex.included_paths(main.decode("utf-8")))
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
            with os.scandir(directory) as entries:
                indexed={entry.name:entry for entry in entries}
            for name,p in items:
                entry=indexed.get(p.name)
                if entry is not None:
                    info=entry.stat(follow_symlinks=False)
                    if stat.S_ISREG(info.st_mode) and not getattr(info,"st_file_attributes",0)&stat.FILE_ATTRIBUTE_REPARSE_POINT:
                        result[name]=p.read_bytes()
                        continue
                result[name]=self.path(name).read_bytes()
        return {name:result[name] for name in names}

    def project_doc(self, data):
        # Legacy private data is optional. The portable resource registry
        # overrides the old registration; absolute machine paths stay local.
        local=data.get(LOCAL,b"").decode("utf-8")
        if RESOURCES in data:
            local=local_records(local).decode("utf-8")
            local+=portable_records(data[RESOURCES].decode("utf-8"))
        files={n:b.decode("utf-8") for n,b in data.items() if n not in (LOCAL,RESOURCES)}
        doc=codec.decode_snapshot(files,{"local.tex":local})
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
        folder=self.root/"figures"
        if folder.resolve()!=folder:raise ValueError("Linked figures directory")
        names=sorted(p.name for p in folder.iterdir() if ASSET_NAME.fullmatch(p.name) and p.is_file()) if folder.exists() else []
        desired=resource_records(names)
        changes={}
        if data.get(RESOURCES)!=desired:changes[RESOURCES]=desired
        if LOCAL in data:
            cleaned=local_records(data[LOCAL].decode("utf-8"))
            if cleaned!=data[LOCAL]:changes[LOCAL]=cleaned
        return {**data,**changes},changes

    def ensure_portable(self, data):
        """Initialize portable resources under the Document lock after recovery."""
        candidate,changes=self.portable_candidate(data)
        if changes:
            # Do not write resource metadata into an invalid PeTeX project.
            self.project_doc(candidate)
            self.commit(changes,{n:data.get(n) for n in changes})
        return candidate

    def encoded_files(self,files,private,doc):
        result={n:s.encode("utf-8") for n,s in files.items()}
        result[RESOURCES]=resource_records(doc["assets"])
        # Empty machine-local fields are implicit on a clean clone.
        extra={k:v for k,v in doc.items() if k in ("sources","sourceHashes","importReport","remoteEdited") and (v or k in ("sourceHashes","remoteEdited"))}
        if extra or self.path(LOCAL).exists():
            result[LOCAL]=local_records(private["local.tex"])
        return result

    def read(self):
        data=self.text_map()
        return self.project_doc(data),data

    def encode(self,doc,*,layout=None):
        portable=copy.deepcopy(doc)
        portable["assets"]={name:"figures/"+name for name in doc["assets"]}
        portable["uploadDirectory"]=".pe-local/uploads"
        source=self.entry.read_bytes().decode("utf-8") if self.entry.exists() else None
        template=tex.project_template(source) if source is not None else (self.initial_template or "book")
        if layout is None:layout=tex.project_layout(source) if source is not None else "numbered"
        files,private=codec.encode_snapshot(portable,template=template,layout=layout,entry_source=source if template=="custom" else None)
        result=self.encoded_files(files,private,doc)
        if template=="custom":
            result["figure-layout.tex"]=self.path("figure-layout.tex").read_bytes()
        if source is not None:
            for name in self.template_paths():result[name]=self.path(name).read_bytes()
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
        canonical=self.encode(doc)
        if canonical!=data:raise ValueError("Noncanonical source; refusing template rewrite")
        portable=copy.deepcopy(doc)
        portable["assets"]={name:"figures/"+name for name in doc["assets"]}
        portable["uploadDirectory"]=".pe-local/uploads"
        files,private=codec.encode_snapshot(portable,template=template,layout=tex.project_layout(data["main.tex"].decode("utf-8")))
        target=self.encoded_files(files,private,doc)
        from latex_provider import bibliography
        target["refs.bib"]=data["refs.bib"] if "refs.bib" in data else bibliography(doc).encode("utf-8")
        if self.project_doc(target)!=doc:raise ValueError("Template conversion would change content")
        changes={n:target.get(n) for n in set(data)|set(target) if data.get(n)!=target.get(n)}
        self.commit(changes,{n:data.get(n) for n in changes})
        return True

    def normalize_layout(self,doc):
        """Explicit, lossless upgrade of legacy section paths, not history."""
        data=self.text_map()
        if self.project_doc(data)!=doc:raise ValueError("Document changed")
        if tex.project_layout(data["main.tex"].decode("utf-8"))=="numbered":return False
        if self.encode(doc)!=data:raise ValueError("Noncanonical source; refusing directory migration")
        target=self.encode(doc,layout="numbered")
        if self.project_doc(target)!=doc:raise ValueError("Directory migration would change content")
        changes={n:target.get(n) for n in set(data)|set(target) if data.get(n)!=target.get(n)}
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

    def save(self,doc,old,data,*,asset_updates=None):
        current=self.text_map()
        save_fields(managed_files=len(current))
        save_mark("reread_source")
        if current!=data:raise RuntimeError("Project changed during save; reopen and retry")
        asset_updates=asset_updates or {}
        assets=self.prepare_assets(doc,old,prepared=asset_updates)
        save_mark("prepare_assets")
        from latex_provider import SHARED_MATH
        policy=SHARED_MATH.get()
        cached=getattr(self,"_save_canonical",None)
        hit=bool(cached and cached[0]==data and cached[1]==old and cached[3]==policy)
        save_fields(prior_encode_cached=hit)
        prior=cached[2] if hit else self.encode(old)
        save_mark("encode_prior")
        new=self.encode(doc)
        save_mark("encode_candidate")
        # Unrelated files retain their original bytes. Refuse destructive
        # normalization of externally edited, noncanonical source.
        changes={}
        for name in set(prior)|set(new):
            if prior.get(name)==new.get(name):continue
            if data.get(name)!=prior.get(name) and not equivalent_table_metadata(data.get(name),prior.get(name)):
                raise ValueError("Noncanonical source requires import: "+name)
            changes[name]=new.get(name)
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
        for name,value in changes.items():
            if name.startswith("figures/"):continue
            if value is None:candidate.pop(name,None)
            else:candidate[name]=value
        save_mark("compute_changes")
        if self.project_doc(candidate)!=doc:
            raise ValueError("TeX save would change the editor projection")
        save_mark("verify_roundtrip")
        self.commit(changes,expected)
        self.prune_section_dirs(changes)
        self._save_canonical=(candidate,copy.deepcopy(doc),new,policy)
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
        if store.project_doc(files)!=doc:raise ValueError("TeX creation is not lossless")
        changes={**assets,**files}
        store.commit(changes,{n:None for n in changes})
        replace_bytes(root/".gitignore",IGNORE)
        replace_bytes(root/".gitattributes",b"*.tex -text diff merge\n*.bib -text diff merge\n")
        return store.entry
