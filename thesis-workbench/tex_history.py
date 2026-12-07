"""Project-local Git history for native PE documents.

Track the Git project, using Git's incremental index and index lock.
Private local metadata is stored beside Git objects, not in the tree.
The existing History read/list/tag API is reused; no JSON snapshot repo.
"""
from pathlib import Path
import hashlib
import os
import shutil
import time
import uuid

import collaboration
import tex_document as tex
from tex_snapshot import section_meta_path
from document import History, OID, revision, object_value
from tex_storage import TexStorage, TEXT_NAME, LOCAL, ASSET_NAME, RESOURCES, resource_names, resource_records, local_records
from workspace import replace_bytes


class NativeHistory(History):
    def __init__(self,entry,*,read_only=False):
        self.storage=TexStorage(entry)
        self.root=self.storage.root
        super().__init__(self.root/".git",read_only=read_only,native_project=self.root)
        ref=self.run("symbolic-ref","--quiet","HEAD",allowed=(0,1)).decode().strip()
        if not ref.startswith("refs/heads/"):raise ValueError("Open a native project on a Git branch")
        self.ref=ref
        self.pending_reason=None
        self.pending_retry_at=0

    def _private(self,oid):
        if not OID.fullmatch(oid):raise ValueError("Invalid history commit")
        return self.path/"pe-private"/(oid+".tex")

    def _tree(self,oid):
        raw=self.run("ls-tree","-r","-z",oid)
        result={}
        for row in raw.split(b"\0"):
            if not row:continue
            info,name=row.split(b"\t",1)
            mode,kind,blob=info.split()
            path=name.decode("utf-8")
            if mode not in (b"100644",b"100755") or kind!=b"blob":
                if TEXT_NAME.fullmatch(path) or (path.startswith("figures/") and ASSET_NAME.fullmatch(path[8:])):
                    raise ValueError("Unsupported native source file mode")
                continue
            result[path]=blob.decode("ascii")
        return result

    def _text_files(self,oid):
        tree=self._tree(oid)
        names=[n for n in tree if TEXT_NAME.fullmatch(n)]
        # Use one batch read instead of one subprocess per source file.
        raw=self.run("cat-file","--batch",data="".join(tree[n]+"\n" for n in names).encode("ascii"))
        files={};at=0
        for name in names:
            end=raw.index(b"\n",at)
            h=raw[at:end].split()
            if len(h)!=3 or h[1]!=b"blob":raise ValueError("Missing native source blob")
            size=int(h[2]);at=end+1
            files[name]=raw[at:at+size];at+=size+1
        sidecar=self._private(oid)
        if sidecar.is_file():
            files[LOCAL]=sidecar.read_bytes()
        # Old commits without the optional PE sidecar still have their
        # image blobs. No history reconstruction or rewriting is required.
        if RESOURCES not in files and LOCAL not in files:
            files[RESOURCES]=resource_records(resource_names(tree),{})
        return files

    def _snapshot(self,oid):
        return self.storage.project_doc(self._text_files(oid))

    def require_commit(self,oid,reachable=None):
        if not isinstance(oid,str) or not OID.fullmatch(oid):raise ValueError("Invalid history commit")
        if reachable is None:reachable=set(self.run("rev-list",self.ref).decode().splitlines())
        if oid not in reachable:raise ValueError("Unknown native history commit")
        return oid

    def item(self,oid):
        return self._snapshot(self.require_commit(oid))

    def visible_rows(self):
        # Native projects have no replica archive or JSON history mirror.
        head=self.head()
        return self.log_rows(head) if head else []

    def source_diff(self,base,target=None,object_id=None):
        """Git patch + file changes over committed, portable project sources."""
        target=target or self.head()
        reachable=set(self.run("rev-list",self.ref).decode().splitlines())
        self.require_commit(base,reachable)
        self.require_commit(target,reachable)
        paths=set(self._tree(base))|set(self._tree(target))
        paths={p for p in paths if TEXT_NAME.fullmatch(p) or
               p in (".gitignore",".gitattributes") or
               (p.startswith("figures/") and ASSET_NAME.fullmatch(p[8:]))}
        scope=None
        if object_id:
            owners=set()
            for oid in (base,target):
                value=object_value(self._snapshot(oid),object_id)
                if value is None:continue
                if "node" in value:owner=value["node"]["id"]
                else:owner=value["owner"]
                if value["space"]=="thesis":
                    p=tex.paths_by_id(self._text_files(oid))[owner]
                    m=section_meta_path(owner)
                else:
                    p=tex.annotation_path(owner)
                    m=p.replace("annotations/","metadata/",1)
                owners.update((p,m))
            if not owners:raise ValueError("Object missing in both versions")
            paths.intersection_update(owners)
            scope={"object":object_id,"files":sorted(paths)}
        result={"format":"tex","base":base,"target":target,"scope":scope,
                "files":[],"diff":"","truncated":False}
        if not paths:return result
        # Explicit paths with literal pathspecs. No external diff helpers or
        # filters; do not expose unrelated private files from a Git tree.
        env=dict(self.env,GIT_LITERAL_PATHSPECS="1")
        args=["diff","--no-ext-diff","--no-textconv","--no-renames",
              "--no-color","--src-prefix=a/","--dst-prefix=b/"]
        # Use directory paths for the full native project only if they
        # contain exclusively the verified managed files. Explicit paths
        # also avoid accidental disclosure of future unmanaged files.
        # Windows command lines have a finite length; use batches of paths.
        changed=self.run("diff","--name-only","-z","--no-ext-diff","--no-textconv","--no-renames",
                         base,target,"--")
        selected=sorted(paths.intersection(p.decode("utf-8") for p in changed.split(b"\0") if p))
        patches=[]
        for start in range(0,len(selected),64):
            batch=selected[start:start+64]
            suffix=[base,target,"--",*batch]
            raw=self.run(*args,"--numstat","-z",*suffix,env=env)
            for line in raw.split(b"\0"):
                if not line:continue
                added,removed,path=line.split(b"\t",2)
                result["files"].append({"path":path.decode("utf-8"),
                    "added":int(added) if added!=b"-" else None,
                    "removed":int(removed) if removed!=b"-" else None})
            if raw:patches.append(self.run(*args,"--patch",*suffix,env=env))
        patch=b"".join(patches)
        limit=2*1024*1024
        result["truncated"]=len(patch)>limit
        result["diff"]=patch[:limit].decode("utf-8",errors="replace")
        return result

    def restore_files(self,oid,expected):
        """Restore the managed source tree and registered image bytes.

        The caller holds the Document lock and has validated the historical
        projection. Unregistered files are left alone; Git history is never
        reset or rewritten. Journal rollback covers text and image changes.
        """
        self.require_commit(oid)
        target=self._text_files(oid)
        past=self.storage.project_doc(target)
        if self.storage.text_map()!=expected:
            raise ValueError("Native project changed before restore")
        changes={n:target.get(n) for n in set(expected)|set(target) if expected.get(n)!=target.get(n)}
        before={n:expected.get(n) for n in changes}
        tree=self._tree(oid)
        current=self.storage.project_doc(expected)
        for name in current["assets"].keys()-past["assets"].keys():
            path="figures/"+name
            f=self.storage.path(path)
            if f.is_file():
                changes[path]=None;before[path]=f.read_bytes()
        for name in past["assets"]:
            path="figures/"+name
            f=self.storage.path(path)
            previous=f.read_bytes() if f.exists() else None
            blob=tree.get(path)
            if not blob:raise ValueError("Missing historical resource: "+name)
            if previous is not None:
                h=hashlib.sha1() if len(blob)==40 else hashlib.sha256()
                h.update(("blob "+str(len(previous))+"\0").encode("ascii"));h.update(previous)
                if h.hexdigest()==blob:continue
            data=self.run("cat-file","blob",blob)
            digest=past.get("assetHashes",{}).get(name)
            if digest and hashlib.sha256(data).hexdigest()!=digest:
                raise ValueError("Historical resource hash mismatch: "+name)
            changes[path]=data;before[path]=previous
        self.storage.commit(changes,before)
        self.storage.prune_section_dirs(changes)
        return past

    def current(self,head=None):
        head=self.head() if head is None else head
        return self._snapshot(head) if head else None

    def native_versions(self,ids):
        for oid in ids:yield self._snapshot(oid)

    def versions(self,ids):
        yield from self.native_versions(ids)

    def historical_image(self,oid,name):
        if not ASSET_NAME.fullmatch(name) or name not in self.item(oid)["assets"]:
            raise FileNotFoundError(name)
        return self.run("show",oid+":figures/"+name)

    def defer(self,reason):
        self.pending_reason=reason
        self.pending_retry_at=time.monotonic()+1.0
        return None

    def active_ref(self):
        # Git checkout/switch also uses the real index lock. Check the
        # symbolic HEAD again while holding that lock before publication.
        head=(self.path/"HEAD").read_text(encoding="ascii").strip()
        if head.startswith("ref: refs/heads/"):return head[5:]
        if OID.fullmatch(head):return None
        raise ValueError("Invalid Git HEAD")

    def head(self):
        self.ref=self.active_ref() or "HEAD"
        return super().head()

    def git_operation(self):
        return any((self.path/name).exists() for name in
                   ("MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","rebase-merge",
                    "rebase-apply","sequencer","BISECT_START"))

    def append(self,doc,message,source="editor",date=None):
        if self.git_operation():return self.defer("git-operation")
        index=self.path/"index"
        lock=self.path/"index.lock"
        # Respect exactly the lock used by Git itself. Never remove an
        # existing lock or replace an index while another writer owns it.
        try:fd=os.open(lock,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        except FileExistsError:return self.defer("index-locked")
        os.close(fd)
        owns_lock=True
        temp=self.path/("pe-index-"+uuid.uuid4().hex)
        env=dict(self.env,GIT_INDEX_FILE=str(temp),GIT_OPTIONAL_LOCKS="0")
        try:
            if self.git_operation():return self.defer("git-operation")
            ref=self.active_ref()
            if not ref:return self.defer("detached-head")
            previous=self.head()
            if index.is_file():
                shutil.copyfile(index,temp)
            else:
                self.run("read-tree",previous or "--empty",env=env)
            files=self.storage.text_map()
            if self.storage.project_doc(files)!=doc:raise ValueError("History must match current TeX project")
            # Git status compares against the copied real index. Only
            # changed files are staged; unchanged binary blobs are reused.
            work=["--work-tree="+str(self.root),"-C",str(self.root)]
            runtime={"main.tex.lock","main.aux","main.log","main.out","main.toc",
                     "main.pdf","main.xdv","main.fls","main.fdb_latexmk",
                     "main.synctex.gz","main.bbl","main.blg","main.bcf","main.run.xml"}
            listed=self.run(*work,"status","--porcelain=v1","-z","--untracked-files=all",
                            "--no-renames","--ignore-submodules=none",env=env)
            paths=set()
            for row in listed.split(b"\0"):
                if not row:continue
                flags,name=row[:2],row[3:]
                if flags!=b"??" and flags[:1]!=b" ":
                    return self.defer("staged-changes")
                if name.startswith(b".pe-local/") or name.decode("utf-8") in runtime:continue
                paths.add(name)
            if paths:
                self.run(*work,"--literal-pathspecs","add","-A","--pathspec-from-file=-",
                         "--pathspec-file-nul",data=b"\0".join(sorted(paths))+b"\0",env=env)
            tree=self.run("write-tree",env=env).decode().strip()
            # Validate the exact managed text blobs without decoding and
            # reading the entire Git snapshot again.
            blobs=self._tree(tree)
            for name,value in files.items():
                if name==LOCAL:continue
                blob=blobs.get(name,"")
                h=hashlib.sha256() if len(blob)==64 else hashlib.sha1()
                h.update(("blob "+str(len(value))+"\0").encode("ascii"))
                h.update(value)
                if h.hexdigest()!=blob:raise ValueError("Git source bytes changed: "+name)
            for name in doc["assets"]:
                if "figures/"+name not in blobs:raise ValueError("Missing Git image: "+name)
            if self.storage.text_map()!=files:raise ValueError("Native project changed during Git snapshot")
            if self.active_ref()!=ref or self.git_operation():return self.defer("git-operation")
            same=previous and self.run("rev-parse",previous+"^{tree}").decode().strip()==tree
            if same:
                # Private diagnostics must not create a new source version.
                with lock.open("wb") as f:
                    f.write(temp.read_bytes())
                os.replace(lock,index)
                owns_lock=False
                self.pending_reason=None
                return previous
            actor=collaboration.git_identity(self.env,local=source in ("external","migration","initial"))
            if date:actor.update(GIT_AUTHOR_DATE=date,GIT_COMMITTER_DATE=date)
            msg=(str(message or "Save").replace("\x00","")[:1000]+"\n\nPaperEditer-Source: "+source+
                 "\nPaperEditer-Revision: "+revision(doc)+"\n").encode("utf-8")
            args=["commit-tree",tree]+(["-p",previous] if previous else [])
            oid=self.run(*args,data=msg,env=actor).decode().strip()
            if LOCAL in files:replace_bytes(self._private(oid),files[LOCAL])
            # Prepare the replacement under Git's real lock, then use a
            # compare-and-swap ref update. An intervening commit cannot be
            # overwritten. Publish the index only after that succeeds.
            with lock.open("wb") as f:
                f.write(temp.read_bytes())
                f.flush()
                os.fsync(f.fileno())
            try:self.run("update-ref",ref,oid,previous or "0"*len(oid))
            except RuntimeError:
                if self.head()!=previous:return self.defer("head-changed")
                raise
            os.replace(lock,index)
            owns_lock=False
            self.pending_reason=None
            return oid
        finally:
            temp.unlink(missing_ok=True)
            if owns_lock:lock.unlink(missing_ok=True)
