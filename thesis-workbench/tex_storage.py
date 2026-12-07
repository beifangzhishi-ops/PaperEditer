"""Local-only native TeX storage with a recoverable multi-file transaction.

The JSON projection is transient. The private journal contains only file
bytes and a path manifest, never an authoritative JSON document.
All mutating calls require the enclosing Document's OS lock.
"""
import copy
import hashlib
import json
from pathlib import Path
import re
import shutil

import tex_document as tex
import tex_snapshot as codec
from workspace import replace_bytes

TEXT_NAME = re.compile(r"(?:main\.tex|figure-layout\.tex|refs\.bib|(?:annotations|metadata)/[a-zA-Z0-9_.-]+\.tex|sections/(?:[\w.-]+/)*[\w.-]+\.tex)")
ASSET_NAME = re.compile(r"[\w.-]+\.(?:png|jpg|jpeg|gif|webp)",re.I)
LOCAL = ".pe-local/local.tex"
IGNORE = b"/.pe-local/\n/main.tex.lock\n/main.aux\n/main.log\n/main.out\n/main.toc\n/main.pdf\n/main.xdv\n/main.fls\n/main.fdb_latexmk\n/main.synctex.gz\n"


def checksum(data):
    return hashlib.sha256(data).hexdigest()


class TexStorage:
    def __init__(self, entry, *, template=None):
        self.entry=Path(entry).resolve()
        self.root=self.entry.parent
        if self.entry.name!="main.tex":raise ValueError("Open the PE project's main.tex")
        self.pending=self.root/".pe-local"/"transaction"
        self.initial_template=template

    def path(self,name):
        if not (TEXT_NAME.fullmatch(name) or name==LOCAL or
                name.startswith("figures/") and ASSET_NAME.fullmatch(name[8:])):
            raise ValueError("Invalid managed path: "+name)
        if name.startswith("sections/") and not tex.section_file(name):raise ValueError("Invalid section path")
        p=self.root/name
        # Refuse symlinks/junctions rather than following them outside the project.
        if p.resolve()!=p or not p.resolve().is_relative_to(self.root):
            raise ValueError("Managed path escapes project: "+name)
        return p

    def text_map(self):
        names=["main.tex","figure-layout.tex",LOCAL]
        if self.path("refs.bib").exists():names.append("refs.bib")
        names.extend(tex.included_paths(self.entry.read_bytes().decode("utf-8")))
        for folder in ("annotations","metadata"):
            directory=self.root/folder
            if directory.resolve()!=directory:raise ValueError("Linked source folder")
            if directory.exists():names.extend(folder+"/"+p.name for p in sorted(directory.glob("*.tex")))
        return {n:self.path(n).read_bytes() for n in names}

    def project_doc(self, data):
        private={"local.tex":data[LOCAL].decode("utf-8")}
        files={n:b.decode("utf-8") for n,b in data.items() if n!=LOCAL}
        doc=codec.decode_snapshot(files,private)
        for name,relative in doc["assets"].items():
            if not ASSET_NAME.fullmatch(name) or relative!="figures/"+name:
                raise ValueError("Nonportable image registration")
            doc["assets"][name]=str(self.path(relative))
        if doc.get("uploadDirectory")!=".pe-local/uploads":
            raise ValueError("Invalid PE upload directory")
        uploads=self.root/".pe-local"/"uploads"
        if uploads.resolve()!=uploads:raise ValueError("Linked upload directory")
        doc["uploadDirectory"]=str(uploads)
        return doc

    def read(self):
        data=self.text_map()
        return self.project_doc(data),data

    def encode(self,doc,*,layout=None):
        portable=copy.deepcopy(doc)
        portable["assets"]={name:"figures/"+name for name in doc["assets"]}
        portable["uploadDirectory"]=".pe-local/uploads"
        template=tex.project_template(self.entry.read_bytes().decode("utf-8")) if self.entry.exists() else (self.initial_template or "book")
        if layout is None:layout=tex.project_layout(self.entry.read_bytes().decode("utf-8")) if self.entry.exists() else "numbered"
        files,private=codec.encode_snapshot(portable,template=template,layout=layout)
        result={**{n:s.encode("utf-8") for n,s in files.items()},LOCAL:private["local.tex"].encode("utf-8")}
        if template!="legacy-book":
            bib=self.path("refs.bib")
            if bib.exists():result["refs.bib"]=bib.read_bytes()
            elif self.entry.exists():raise ValueError("Native bibliography file missing")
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
        canonical=self.encode(doc)
        if canonical!=data:raise ValueError("Noncanonical source; refusing template rewrite")
        portable=copy.deepcopy(doc)
        portable["assets"]={name:"figures/"+name for name in doc["assets"]}
        portable["uploadDirectory"]=".pe-local/uploads"
        files,private=codec.encode_snapshot(portable,template=template,layout=tex.project_layout(data["main.tex"].decode("utf-8")))
        target={n:s.encode("utf-8") for n,s in files.items()}
        target[LOCAL]=private["local.tex"].encode("utf-8")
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

    def prepare_assets(self,doc):
        """Copy registered resources, preserving exact image bytes and names."""
        assets={}
        for name,source in doc["assets"].items():
            if not ASSET_NAME.fullmatch(name):raise ValueError("Unsupported asset name")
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
        if (pending/"committed").exists():
            self._discard(pending)
            return
        if not manifest.is_file():
            # No target changes occur until the manifest is published.
            self._discard(pending)
            return
        rows=json.loads(manifest.read_bytes())
        if not isinstance(rows,list):raise ValueError("Invalid transaction journal")
        for i,row in enumerate(rows):
            if set(row)!={"name","before","after"}:raise ValueError("Invalid journal entry")
            target=self.path(row["name"])
            before=(pending/f"{i}.old").read_bytes() if row["before"] is not None else None
            if before is not None and checksum(before)!=row["before"]:raise ValueError("Corrupt rollback file")
            actual=target.read_bytes() if target.exists() else None
            sig=checksum(actual) if actual is not None else None
            if sig not in (row["before"],row["after"]):
                raise RuntimeError("External edit during interrupted save; journal retained")
        if not (pending/"committed").exists():
            for i,row in enumerate(rows):
                target=self.path(row["name"])
                if row["before"] is None:target.unlink(missing_ok=True)
                else:replace_bytes(target,(pending/f"{i}.old").read_bytes())
        # Rollback is complete. The manifest is the publication marker.
        self._discard(pending)

    def _discard(self,pending):
        # Invalidate the manifest BEFORE removing backup files. If cleanup
        # is interrupted the next opener can discard an unpublished journal.
        # Do not depend on renaming a directory on Windows.
        import time
        for attempt in range(8):
            try:
                (pending/"manifest.json").unlink(missing_ok=True)
                shutil.rmtree(pending)
                return
            except PermissionError:
                if attempt==7:raise
                time.sleep(.05*(attempt+1))

    def commit(self,changes,expected):
        if not changes:return
        pending=self._journal_path()
        if pending.exists():raise RuntimeError("Unrecovered transaction")
        pending.mkdir(parents=True)
        rows=[]
        try:
            for i,(name,after) in enumerate(sorted(changes.items())):
                target=self.path(name)
                before=expected[name]
                actual=target.read_bytes() if target.exists() else None
                if actual!=before:raise RuntimeError("Project changed during save: "+name)
                if before is not None:replace_bytes(pending/f"{i}.old",before)
                if after is not None:replace_bytes(pending/f"{i}.new",after)
                rows.append({"name":name,"before":checksum(before) if before is not None else None,
                             "after":checksum(after) if after is not None else None})
            replace_bytes(pending/"manifest.json",json.dumps(rows).encode("utf-8"))
            for i,row in enumerate(rows):
                target=self.path(row["name"])
                actual=target.read_bytes() if target.exists() else None
                sig=checksum(actual) if actual is not None else None
                if sig!=row["before"]:raise RuntimeError("Project changed during save: "+row["name"])
                after=changes[row["name"]]
                if after is None:target.unlink(missing_ok=True)
                else:replace_bytes(target,(pending/f"{i}.new").read_bytes())
            replace_bytes(pending/"committed",b"1")
        except BaseException:
            self.recover()
            raise
        try:self._discard(pending)
        except PermissionError:pass

    def save(self,doc,old,data):
        current=self.text_map()
        if current!=data:raise RuntimeError("Project changed during save; reopen and retry")
        assets=self.prepare_assets(doc)
        prior=self.encode(old)
        new=self.encode(doc)
        # Unrelated files retain their original bytes. Refuse destructive
        # normalization of externally edited, noncanonical source.
        changes={}
        for name in set(prior)|set(new):
            if prior.get(name)==new.get(name):continue
            if data.get(name)!=prior.get(name):
                raise ValueError("Noncanonical source requires import: "+name)
            changes[name]=new.get(name)
        expected={n:data.get(n) for n in changes}
        for name,value in assets.items():
            changes[name]=value;expected[name]=None
        candidate=dict(data)
        for name,value in changes.items():
            if name.startswith("figures/"):continue
            if value is None:candidate.pop(name,None)
            else:candidate[name]=value
        if self.project_doc(candidate)!=doc:
            raise ValueError("TeX save would change the editor projection")
        self.commit(changes,expected)
        self.prune_section_dirs(changes)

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
