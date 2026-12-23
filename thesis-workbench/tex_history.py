"""Project-local Git history for native PE documents.

Track the Git project, using Git's incremental index and index lock.
Private local metadata is stored beside Git objects, not in the tree.
The existing History read/list/tag API is reused; no JSON snapshot repo.
"""
from pathlib import Path
import hashlib
import copy
import threading
from collections import OrderedDict
from concurrent.futures import Future
import json
import os
import shutil
import time
import uuid

import collaboration
import tex_document as tex
from history_core import History
from document import OID, revision, json_bytes
from tex_storage import TexStorage, TEXT_NAME, LOCAL, ASSET_NAME, RESOURCES, RESOURCE_VIEW, resource_names, resource_records, local_records
from workspace import replace_bytes


RUNTIME_FILES={"main.tex.lock","main.aux","main.log","main.out","main.toc",
               "main.pdf","main.xdv","main.fls","main.fdb_latexmk",
               "main.synctex.gz","main.bbl","main.blg","main.bcf","main.run.xml"}


class PreparedSnapshotChanged(ValueError):
    """The exact saved projection no longer matches the account index."""


def runtime_path(name):
    return name.startswith((b".pe-local/", b"attachments/")) or name.decode("utf-8") in RUNTIME_FILES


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
        self._log_cache_loaded=False
        self._annotation_order_cache=None
        self._browser_cache=None
        self._browser_refresh_lock=threading.Lock()
        self._snapshot_lock=threading.Lock()
        self._snapshot_cache=OrderedDict()
        self._snapshot_pending={}
        self._reachable_cache=None
        self._prewarmed_head=None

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

    def _text_files(self,oid,*,projection=False):
        tree=self._tree(oid)
        names=[n for n in tree if TEXT_NAME.fullmatch(n) and n!=RESOURCES]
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
        files[RESOURCE_VIEW]=resource_records(resource_names(tree))
        return files

    def _snapshot(self,oid):
        return self.storage.project_doc(self._text_files(oid,projection=True))

    def require_commit(self,oid,reachable=None):
        if not isinstance(oid,str) or not OID.fullmatch(oid):raise ValueError("Invalid history commit")
        if reachable is None:
            # Validate against a specific immutable head, not a mutable ref.
            head=self.head()
            cached=self._reachable_cache
            if cached is None or cached[0]!=head:
                reachable=frozenset(self.run("rev-list",head).decode().splitlines()) if head else frozenset()
                self._reachable_cache=(head,reachable)
            else:reachable=cached[1]
        if oid not in reachable:raise ValueError("Unknown native history commit")
        return oid

    def replica_archive(self):
        from native_replica_archive import NativeArchive
        return NativeArchive(self)

    def imported_commit(self,oid):
        return self.replica_archive().resolve(oid)

    def item(self,oid):
        imported=self.imported_commit(oid)
        if imported:
            from replica_versions import Mirror
            if not any(e["id"]==oid for e in Mirror(self).manifest()["entries"]):
                raise ValueError("Unknown history commit")
            commit=imported
            load=lambda:self.replica_archive().snapshot(commit)
        else:
            commit=self.require_commit(oid)
            load=lambda:self._snapshot(commit)
        # Authorization above is deliberately repeated even on a cache hit.
        # Callers can mutate projections (restore, strip titles); never hand
        # them the shared cached object. Separate commits decode in parallel.
        with self._snapshot_lock:
            value=self._snapshot_cache.get(commit)
            if value is not None:
                self._snapshot_cache.move_to_end(commit)
            else:
                pending=self._snapshot_pending.get(commit)
                owner=pending is None
                if owner:
                    pending=Future()
                    self._snapshot_pending[commit]=pending
        if value is None:
            if owner:
                try:
                    value=load()
                    with self._snapshot_lock:
                        self._snapshot_cache[commit]=value
                        self._snapshot_cache.move_to_end(commit)
                        while len(self._snapshot_cache)>6:self._snapshot_cache.popitem(last=False)
                    pending.set_result(value)
                except BaseException as exc:
                    pending.set_exception(exc)
                    raise
                finally:
                    with self._snapshot_lock:self._snapshot_pending.pop(commit,None)
            else:value=pending.result()
        return copy.deepcopy(value)

    def _browser_signature(self):
        from replica_versions import Mirror
        def stamp(path):
            try:
                stat=path.stat()
                return (stat.st_mtime_ns,stat.st_ctime_ns,stat.st_size)
            except FileNotFoundError:return None
        tags=self.path/"refs"/"tags"
        refs=tuple((p.name,stamp(p)) for p in sorted(tags.glob("*"))
                   if p.name.startswith(("version-","export-")))
        return (self.head(),stamp(Mirror(self).path),stamp(self.path/"packed-refs"),refs)

    def warm_browser_history(self, *, force=False, prewarm=False):
        """Publish immutable list metadata independently of the node index."""
        cached=self._browser_cache
        signature=self._browser_signature()
        if force or cached is None or cached["signature"]!=signature:
            with self._browser_refresh_lock:
                cached=self._browser_cache
                signature=self._browser_signature()
                if force or cached is None or cached["signature"]!=signature:
                    # The node index and list share the incremental Git log.
                    # A cached browser read never waits on this lock.
                    with self._list_lock:
                        result=self._list(0,2**63-1,None,False,True,None)
                        if self._log_head==signature[0]:
                            self._reachable_cache=(self._log_head,frozenset(r[0] for r in self._log_rows))
                    changed=cached is None or cached["items"]!=result["items"]
                    cached={**result,"nativeHead":signature[0],"signature":signature,
                            "version":uuid.uuid4().hex if changed else cached["version"]}
                    self._browser_cache=cached
        if prewarm and cached and self._prewarmed_head!=cached["head"]:
            for entry in cached["items"][:2]:
                try:self.item(entry["id"])
                except (ValueError,KeyError):
                    # An optional preview must not block the list or the
                    # independent index. Explicit item reads report errors.
                    continue
            self._prewarmed_head=cached["head"]
        return cached

    def browser_list(self,offset,limit,list_head=None):
        cached=self._browser_cache
        if cached is None:cached=self.warm_browser_history()
        items=cached["items"]
        head=cached["head"]
        if list_head and list_head!=head:
            boundary=next((i for i,e in enumerate(items) if e["id"]==list_head),None)
            if boundary is None:raise ValueError("History changed; reopen the history list")
            items=items[boundary:]
            head=list_head
        return {"items":copy.deepcopy(items[offset:offset+limit]),
                "more":offset+limit<len(items),"total":len(items),
                "head":head,"indexing":False,"version":cached["version"],
                "nativeHead":cached["nativeHead"]}

    def visible_rows(self):
        from replica_versions import Mirror
        if Mirror(self).path.is_file():return super().visible_rows()
        head=self.head()
        return self.log_rows(head) if head else []

    def annotation_order(self, ids):
        """Order notes by their latest Git file change, without decoding chapters."""
        from replica_versions import Mirror
        if Mirror(self).path.is_file():return History.annotation_order(self,ids)
        head=self.head()
        cached=self._annotation_order_cache
        if cached is None or cached[0]!=head:
            ranks={}
            if head:
                raw=self.run("log","--full-history","--diff-merges=first-parent",
                             "--format=%H","--name-only","-z","--no-renames",head,
                             "--","annotations/",":(glob)metadata/note-*.tex")
                rank=-1
                for field in raw.split(b"\0"):
                    field=field.lstrip(b"\n")
                    if not field:continue
                    name=field.decode("utf-8")
                    if OID.fullmatch(name):rank+=1
                    else:ranks.setdefault(name,rank)
            self._annotation_order_cache=cached=(head,ranks)
        ranks=cached[1]
        order=[]
        for ident in set(ids):
            name=tex.annotation_path(ident)
            rank=min(ranks.get(name,float("inf")),
                     ranks.get(name.replace("annotations/","metadata/",1),float("inf")))
            if rank!=float("inf"):order.append((rank,ident))
        return {"ids":[ident for _,ident in sorted(order)],"indexing":False}

    @property
    def log_cache_path(self):
        return self.path/"paperediter-log-cache.json"

    def log_rows(self,head):
        # Commit IDs are immutable. A normal linear extension needs only its
        # new commits; after a merge/rewrite the actual Git order is authoritative.
        if not self._log_cache_loaded:
            self._log_cache_loaded=True
            try:
                wrapper=json.loads(self.log_cache_path.read_bytes())
                payload=wrapper["data"]
                if wrapper["sha256"]!=hashlib.sha256(json_bytes(payload)).hexdigest():raise ValueError("Invalid Git log cache")
                cached_head,rows=payload["head"],payload["rows"]
                if not OID.fullmatch(cached_head) or not rows or rows[0][0]!=cached_head or not all(isinstance(row,list) and len(row)==6 and OID.fullmatch(row[0]) and all(isinstance(v,str) for v in row) for row in rows):raise ValueError("Invalid Git log rows")
                self._log_head,self._log_rows=cached_head,[tuple(row) for row in rows]
            except (OSError,ValueError,KeyError,TypeError,IndexError):pass
        if self._log_head==head:return self._log_rows
        old_head,old_rows=self._log_head,self._log_rows
        extended=False
        if old_head:
            raw=self.run("log","--format=%H%x00%aI%x00%s%x00%an%x00%ae%x00%(trailers:key=PaperEditer-Source,valueonly,separator=%x20)%x00%P%x1e",old_head+".."+head,allowed=(0,128))
            delta=[tuple(entry.strip("\r\n").split("\0",6)) for entry in raw.decode("utf-8").split("\x1e") if entry.strip("\r\n")]
            if delta and delta[0][0]==head and all(len(row)==7 and row[6]==(delta[i+1][0] if i+1<len(delta) else old_head) for i,row in enumerate(delta)):
                self._log_rows=[row[:6] for row in delta]+old_rows
                self._log_head=head
                extended=True
        if not extended:
            super().log_rows(head)
            if old_rows:
                old_next={r[0]:old_rows[i+1][0] if i+1<len(old_rows) else None for i,r in enumerate(old_rows)}
                new_next={r[0]:self._log_rows[i+1][0] if i+1<len(self._log_rows) else None for i,r in enumerate(self._log_rows)}
                self._invalidate_node_comparisons(old_next,new_next)
        if not self.read_only:
            payload={"head":head,"rows":self._log_rows}
            try:replace_bytes(self.log_cache_path,json_bytes({"data":payload,"sha256":hashlib.sha256(json_bytes(payload)).hexdigest()}))
            except OSError:pass
        return self._log_rows

    def figure_tree(self,head):
        # Git's tree ID changes only if figure names or contents change.
        return self.run("rev-parse","--verify","--quiet",head+":figures",allowed=(0,1,128)).decode().strip() if head else ""

    def worktree_dirty(self):
        if self.git_operation() or (self.path/"index.lock").exists() or not self.active_ref():return True
        listed=self.run("--work-tree="+str(self.root),"-C",str(self.root),"status","--porcelain=v1","-z","--untracked-files=all","--no-renames","--ignore-submodules=none",env=dict(self.env,GIT_OPTIONAL_LOCKS="0"))
        return any(row and not runtime_path(row[3:]) for row in listed.split(b"\0"))

    def restore_files(self,oid,expected,*,restore_epoch=None,expected_projection):
        """Restore the managed source tree and registered image bytes.

        The caller holds the Document lock and has validated the historical
        projection. Unregistered files are left alone; Git history is never
        reset or rewritten. Journal rollback covers text and image changes.
        """
        self.require_commit(oid)
        target=self._text_files(oid,projection=True)
        past=self.storage.project_doc(target)
        if past!=expected_projection:raise RuntimeError("Historical projection changed")
        if self.storage.text_map()!=expected:
            raise ValueError("Native project changed before restore")
        changes={n:target.get(n) for n in set(expected)|set(target) if n!=RESOURCE_VIEW and expected.get(n)!=target.get(n)}
        before={n:expected.get(n) for n in changes}
        tree=self._tree(oid)
        for name in set(self.storage.image_names())-past["assets"].keys():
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
        if restore_epoch is not None:self.storage.add_restore_epoch(changes,before,restore_epoch)
        self.storage.commit(changes,before)
        self.storage.prune_section_dirs(changes)
        return past,target

    def current(self,head=None):
        head=self.head() if head is None else head
        return self._snapshot(head) if head else None

    def native_versions(self,ids):
        for oid in ids:yield self._snapshot(oid)

    def versions(self,ids):
        imported=self.replica_archive().read_many(ids)
        for oid in ids:yield imported[oid] if oid in imported else self._snapshot(oid)

    def _node_snapshots(self,ids):
        # Resolve imported IDs once, then decode each version independently.
        # Keep errors on this instance only, so a new decoder can retry them.
        archive=self.replica_archive()
        refs=archive.refs()
        for oid in ids:
            commit=refs.get(oid,oid)
            with self._snapshot_lock:
                value=self._snapshot_cache.get(commit)
            if value is None:
                try:
                    value=archive.snapshot(commit) if oid in refs else self._snapshot(commit)
                except (ValueError,KeyError) as exc:
                    self._node_snapshot_errors[oid]=f"History {oid[:12]}: {exc}"
            yield value

    def history_image_bytes(self,oid,name):
        if not ASSET_NAME.fullmatch(name):raise ValueError("Invalid historical image name")
        commit=self.imported_commit(oid) or self.require_commit(oid)
        return self.run("show",commit+":figures/"+name)

    def historical_image(self,oid,name):
        if not ASSET_NAME.fullmatch(name) or name not in self.item(oid)["assets"]:
            raise FileNotFoundError(name)
        return self.history_image_bytes(oid,name)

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

    def remember_projection(self, files, doc):
        # Pin source bytes for the next commit, independently of whether
        # all fragments of this generation could be displayed.
        self._verified_projection = (dict(files), copy.deepcopy(doc))

    def matches_projection(self, files, doc):
        return self.has_saved_projection(files,doc) or self.storage.project_doc(files) == doc

    def has_saved_projection(self, files, doc):
        verified = getattr(self, "_verified_projection", None)
        return verified is not None and verified[0] == files and verified[1] == doc

    def _prepared_tree(self, temp, previous, files, doc):
        """Read the already staged native index in-process.

        Git still stages changed paths so attributes, ignore rules and file
        modes are honored. Only the PE-owned account uses this shortcut.
        """
        from dulwich.repo import Repo
        from dulwich.index import Index, TreeExtension
        from dulwich.objects import Commit
        with Repo(str(self.root)) as repo:
            if repo.object_store.object_format.name != "sha1":
                return None
            index = Index(str(temp))
            # Split/sparse indexes and required extensions are Git's domain.
            if any(not isinstance(ext, TreeExtension) for ext in index._extensions):
                return None
            entries = list(index.iterobjects())
            blobs = {}
            for path, oid, mode in entries:
                name = path.decode("utf-8")
                if mode not in (0o100644, 0o100755):
                    return None
                blobs[name] = oid.decode("ascii")
            self._verify_staged(blobs, files, doc)
            tree = index.commit(repo.object_store).decode("ascii")
            parent = repo[previous.encode("ascii")] if previous else None
            if parent is not None and not isinstance(parent, Commit):
                return None
            return tree, parent is not None and parent.tree.decode("ascii")==tree

    @staticmethod
    def _verify_staged(blobs,files,doc):
        for name,value in files.items():
            if name in (LOCAL,RESOURCE_VIEW):continue
            blob=blobs.get(name,"")
            h=hashlib.sha256() if len(blob)==64 else hashlib.sha1()
            h.update(("blob "+str(len(value))+"\0").encode("ascii"))
            h.update(value)
            if h.hexdigest()!=blob:raise ValueError("Git source bytes changed: "+name)
        for name in doc["assets"]:
            if "figures/"+name not in blobs:raise ValueError("Missing Git image: "+name)

    def _make_prepared_commit(self, tree, previous, msg, actor):
        from dulwich.repo import Repo
        from replica_history import dispatch
        args=["commit-tree",tree]+(["-p",previous] if previous else [])
        with Repo(str(self.root)) as repo:
            return dispatch(repo,args,msg,actor,(0,)).decode("ascii").strip()

    @staticmethod
    def _commit_message(doc,message,source):
        return (str(message or "Save").replace("\x00","")[:1000]+"\n\nPaperEditer-Source: "+source+
                "\nPaperEditer-Revision: "+revision(doc)+"\n").encode("utf-8")

    def _intermediate_commits(self,previous,tree,files,doc,steps):
        """从最终暂存树复用未变文件。中间版本仅写 Git 对象，不切换工作区或索引。"""
        from dulwich.index import commit_tree
        from dulwich.object_store import iter_tree_contents
        from dulwich.objects import Blob
        from dulwich.repo import Repo
        from replica_history import dispatch
        with Repo(str(self.root)) as repo:
            store=repo.object_store
            base={item.path:(item.sha,item.mode) for item in iter_tree_contents(store,tree.encode("ascii"))}
            parent_tree=repo[previous.encode("ascii")].tree if previous else None
            for _,snapshot,title,source,date in steps:
                owned,reuse=self.storage.source_reuse(doc,snapshot,files)
                encoded=self.storage.encode(snapshot,reuse=reuse)
                entries=base.copy()
                for path in owned-encoded.keys():
                    entries.pop(path.encode(),None)
                for name in doc["assets"].keys()-snapshot["assets"].keys():
                    entries.pop(("figures/"+name).encode(),None)
                for name,data in encoded.items():
                    if name in (LOCAL,RESOURCE_VIEW) or files.get(name)==data:continue
                    key=name.encode()
                    blob=Blob.from_string(data)
                    store.add_object(blob)
                    entries[key]=(blob.id,base.get(key,(None,0o100644))[1])
                current=commit_tree(store,((key,sha,mode) for key,(sha,mode) in entries.items()))
                if current==parent_tree:continue
                actor=collaboration.git_identity(self.env,local=False)
                actor.update(GIT_AUTHOR_DATE=date,GIT_COMMITTER_DATE=date)
                args=["commit-tree",current.decode("ascii")]+(["-p",previous] if previous else [])
                msg=self._commit_message(snapshot,title,source)
                previous=dispatch(repo,args,msg,actor,(0,)).decode("ascii").strip()
                if LOCAL in encoded:replace_bytes(self._private(previous),encoded[LOCAL])
                parent_tree=current
            return previous,parent_tree==tree.encode("ascii")

    def append(self,doc,message,source="editor",date=None,*,prepared=None,earlier=(),candidate_changes=()):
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
            fast = prepared is not None and self.has_saved_projection(prepared,doc)
            files=prepared if fast else self.storage.text_map()
            if prepared is not None and files!=prepared:
                raise PreparedSnapshotChanged("Source changed before Git snapshot")
            # Git status compares against the copied real index. Only
            # changed files are staged; unchanged binary blobs are reused.
            work=["--work-tree="+str(self.root),"-C",str(self.root)]
            listed=self.run(*work,"status","--porcelain=v1","-z","--untracked-files=all",
                            "--no-renames","--ignore-submodules=none",env=env)
            paths=set()
            for row in listed.split(b"\0"):
                if not row:continue
                flags,name=row[:2],row[3:]
                if flags!=b"??" and flags[:1]!=b" ":
                    return self.defer("staged-changes")
                if runtime_path(name):continue
                paths.add(name)
            if paths:
                self.run(*work,"--literal-pathspecs","add","-A","--pathspec-from-file=-",
                         "--pathspec-file-nul",data=b"\0".join(sorted(paths))+b"\0",env=env)
            # A just-checked-out staging clone can have identical file sizes
            # and timestamps across a rewrite. Rehash known changed sources
            # from the encoder even when the index stat cache reports clean.
            changed=[name.encode() for name in candidate_changes if TEXT_NAME.fullmatch(name) and name in files]
            if changed:
                self.run(*work,"--literal-pathspecs","add","--renormalize","--pathspec-from-file=-",
                         "--pathspec-file-nul",data=b"\0".join(changed)+b"\0",env=env)
            # Unknown external changes use the original full native path.
            # Deletions of managed text are safe: the real index and current
            # projection already describe them. Other files (including
            # images) retain the normal snapshot checks.
            fast = fast and all(p.decode("utf-8") in files or
                                TEXT_NAME.fullmatch(p.decode("utf-8")) and
                                not (self.root/p.decode("utf-8")).exists()
                                for p in paths)
            built=None
            if fast:
                try:built=self._prepared_tree(temp,previous,files,doc)
                except ValueError as exc:raise PreparedSnapshotChanged(str(exc)) from exc
                except (ImportError,AttributeError,KeyError,TypeError,RuntimeError,OSError):
                    pass
            fast=built is not None
            if fast:
                tree,same=built
            else:
                tree=self.run("write-tree",env=env).decode().strip()
                try:
                    self._verify_staged(self._tree(tree),files,doc)
                    if self.storage.text_map()!=files:raise ValueError("Native project changed during Git snapshot")
                except ValueError as exc:
                    if prepared is not None:raise PreparedSnapshotChanged(str(exc)) from exc
                    raise
                same=previous and self.run("rev-parse",previous+"^{tree}").decode().strip()==tree
            if self.active_ref()!=ref or self.git_operation():return self.defer("git-operation")
            parent=previous
            if earlier:
                parent,same=self._intermediate_commits(previous,tree,files,doc,earlier)
            if same and parent==previous:
                # Private diagnostics must not create a new source version.
                with lock.open("wb") as f:
                    f.write(temp.read_bytes())
                os.replace(lock,index)
                owns_lock=False
                self.pending_reason=None
                return previous
            actor=collaboration.git_identity(self.env,local=source in ("external","migration","initial"))
            if date:actor.update(GIT_AUTHOR_DATE=date,GIT_COMMITTER_DATE=date)
            msg=self._commit_message(doc,message,source)
            args=["commit-tree",tree]+(["-p",parent] if parent else [])
            if same:
                oid=parent
            elif fast:
                try:oid=self._make_prepared_commit(tree,parent,msg,actor)
                except (ImportError,AttributeError,KeyError,TypeError,RuntimeError,OSError,ValueError):
                    oid=self.run(*args,data=msg,env=actor).decode().strip()
            else:oid=self.run(*args,data=msg,env=actor).decode().strip()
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
            self._prepared_head=oid if fast else None
            return oid
        finally:
            temp.unlink(missing_ok=True)
            if owns_lock:lock.unlink(missing_ok=True)


def native_history_class():
    from document import ISOLATED_HISTORY
    if ISOLATED_HISTORY:
        from isolated_tex_history import IsolatedNativeHistory
        return IsolatedNativeHistory
    return NativeHistory
