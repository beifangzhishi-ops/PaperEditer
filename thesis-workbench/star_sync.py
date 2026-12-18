"""Trusted canonical endpoint for star-shaped account synchronization.

Public peers exchange only validated portable state and image bytes.
The Agent's worktree is never staged or committed by this endpoint.
"""
from contextlib import contextmanager
from pathlib import Path
import shutil
import hashlib
import json
import os
import re
import tempfile
import threading
from types import SimpleNamespace

from document import check_document, file_lock
from git_replica import Repository, create_replica, Version, Coordinator as GitCoordinator, GitFailure
from local_runtime import ensure_git, write_json
from replica_sync import (NativeDocumentEndpoint, StaleReplica, ID, token, validate,
                          project, referenced_assets, MAX_IMAGE, image_bytes)
from tex_history import NativeHistory
from tex_storage import TexStorage, LOCAL
from workspace import json_bytes


_locks = {}
_lock_guard = threading.Lock()


def document_merge_lock(ident):
    """All peers of one canonical project share its merge lock."""
    with _lock_guard:
        return _locks.setdefault(ident, threading.RLock())


def _validate(entry):
    from petex import check
    errors = check(entry)
    if errors:
        raise ValueError("; ".join(f"{name}: {message}" for name, _, message in errors[:10]))


def validate_merge_tree(repo, commit):
    """Check the combined TeX tree before either worktree is updated."""
    from petex import verified_git_content
    if verified_git_content(repo.root, commit):
        return
    with tempfile.TemporaryDirectory(prefix="pe-public-", dir=repo.root.parent) as tmp:
        tree = Path(tmp) / "candidate"
        tree.mkdir()
        env = dict(repo.env, GIT_INDEX_FILE=str(Path(tmp) / "index"))
        repo.command("read-tree", commit, env=env)
        repo.command("checkout-index", "--all", "--prefix="+tree.as_posix()+"/", env=env)
        _validate(tree / "main.tex")


class CanonicalProject:
    """A source/history adapter that never normalizes or commits live files."""
    _account_replica = False

    def __init__(self, entry, validator, *, candidate=False, git=None):
        self.filename = Path(entry).resolve()
        self.validator = validator
        self._tex = TexStorage(self.filename)
        self.repo = Repository(self._tex.root, git or ensure_git())
        if not (self._tex.root / ".git").is_dir():
            raise ValueError("Canonical project requires its own Git repository")
        self.history = NativeHistory(self.filename)
        self.local = SimpleNamespace()
        self.candidate = candidate
        self._lock = threading.RLock()

    def ready_version(self):
        if self._tex.pending.exists() or not self.repo.clean():
            raise StaleReplica("Canonical project has uncommitted source")
        return self.repo.version()

    @contextmanager
    def transaction(self, write=False):
        with self._lock:
            if getattr(self.local, "doc", None) is not None:
                yield self.local.doc
                return
            with file_lock(self.filename.with_name("main.tex.lock")):
                version = self.ready_version()
                data = self._tex.text_map()
                # Reading a canonical Agent project must never write it.
                # Legacy resource registries are ignored; the Git/filesystem
                # inventory is sufficient even before a migration commit.
                doc = check_document(self._tex.project_doc(data), self.validator)
                self.history.remember_projection(data,doc)
                self.local.doc, self.local.raw, self.local.data = doc, json_bytes(doc), data
                try:
                    yield doc
                finally:
                    self.local.doc = self.local.raw = self.local.data = None
                    if not self.candidate and self.ready_version() != version:
                        raise StaleReplica("Canonical project changed during read")

    def flush_native_history(self, doc, *, force=False):
        # An Agent commit is authoritative. Never create an implicit one.
        if getattr(self.local,'doc',None) is None:self.ready_version()
        return True

    def replace(self, expected, doc, *, asset_updates=None):
        if not self.candidate:
            raise RuntimeError("Canonical writes require an isolated candidate")
        if expected != self.local.raw:
            raise StaleReplica("Candidate changed")
        data=self._tex.save(doc, self.local.doc, self.local.data, asset_updates=asset_updates)
        self.local.changed_text={name for name,value in data.items()
                                 if name not in self.local.data or value!=self.local.data[name]}
        self.history.remember_projection(data,doc)

    def record(self, doc, message, source, **kwargs):
        if not self.candidate:
            raise RuntimeError("Canonical writes require an isolated candidate")
        commit = self.history.append(doc, message, source, candidate_changes=self.local.changed_text)
        if not commit or self.history.pending_reason:
            raise StaleReplica("Candidate commit is pending")
        return commit


class CanonicalEndpoint(NativeDocumentEndpoint):
    """CAS portable changes through a temporary trusted Git candidate."""

    def __init__(self, ident, entry, resource_dir, validator, *, trusted=False):
        self.ident = ident
        super().__init__(CanonicalProject(entry, validator), resource_dir, incoming_public=not trusted)

    def change_stamp(self):
        return self.document.ready_version()

    def read(self):
        # Public transport exposes the committed tree, never ignored or
        # uncommitted files that happen to be in the Agent's worktree.
        master=self.document
        with file_lock(master.filename.with_name("main.tex.lock")):
            version=master.ready_version()
            snapshot=portable_commit(master.repo,master.history,master.validator,version.commit)
            if master.ready_version()!=version:
                raise StaleReplica("Canonical version changed during read")
            return snapshot

    def compare_and_swap(self, expected, snapshot, image):
        master = self.document
        with document_merge_lock(self.ident):
            version = master.ready_version()
            if token(self.read()) != expected:
                raise StaleReplica("Canonical content changed")
            if token(snapshot) == expected:
                return
            # Use a clean clone rather than staging the Agent's files. All
            # encoding and full candidate validation precede fast-forward.
            self.resources.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="pe-star-", dir=self.resources) as tmp:
                replica = create_replica(master.repo, Path(tmp) / "project")
                if replica.version().commit != version.commit or master.ready_version() != version:
                    raise StaleReplica("Canonical version changed during candidate preparation")
                private = master._tex.path(LOCAL)
                private_before = private.read_bytes() if private.exists() else None
                if private_before is not None:
                    target = replica.root / LOCAL
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(private_before)
                candidate = CanonicalProject(replica.root / "main.tex", master.validator,
                                             candidate=True, git=replica.git)
                adapter = NativeDocumentEndpoint(candidate, self.resources, incoming_public=True)
                adapter.compare_and_swap(expected, snapshot, image)
                _validate(candidate.filename)
                result = replica.version()
                if token(adapter.read()) != token(snapshot):
                    raise ValueError("Candidate does not match the portable version")
                if not replica.ancestor(version.commit, result.commit):
                    raise ValueError("Candidate is not a descendant of the canonical version")
                with file_lock(master.filename.with_name("main.tex.lock")):
                    if master.ready_version() != version:
                        raise StaleReplica("Canonical version changed before merge")
                    # The source and private metadata are independently
                    # checked. The existing local metadata is not overwritten.
                    if (private.read_bytes() if private.exists() else None) != private_before:
                        raise StaleReplica("Canonical private metadata changed")
                    master.repo.fetch(replica, result)
                    sidecar = candidate.history._private(result.commit)
                    if sidecar.is_file():
                        dest = master.history._private(result.commit)
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        if not dest.exists():
                            from workspace import replace_bytes
                            replace_bytes(dest,sidecar.read_bytes())
                    if not master.repo.advance(version, result.commit):
                        raise StaleReplica("Canonical version changed during merge")


def portable_commit(repo, history, validator, commit):
    """Project the immutable trusted tree, never read a live image by name."""
    doc=check_document(history._snapshot(commit),validator)
    state=project(doc)
    index={k:[{"id":p["id"],"hash":p["hash"]} for p in seq]
           for k,seq in doc["paragraphs"].items()}
    images={}
    tree=history._tree(commit)
    for name in referenced_assets(state):
        oid=tree.get("figures/"+name)
        if oid:
            if int(repo.output("cat-file","-s",oid))>MAX_IMAGE:
                raise ValueError("Replica image too large")
            data=repo.command("cat-file","blob",oid).stdout
            images[name]=hashlib.sha256(data).hexdigest()
    return validate({"state":state,"images":images,"paragraphs":index},validator)


class PeerJournal:
    """Private host journal; the public worker cannot choose Git identities."""
    def __init__(self, path):
        self.path=path

    def status(self, peer):
        path=self.path/(peer+".json")
        return json.loads(path.read_bytes()) if path.is_file() else {"status":"new"}

    def save(self, peer, record):
        write_json(self.path/(peer+".json"),record)
        return record


class StarCoordinator:
    """One canonical merge lock, independent durable common bases per account.

    The controller supplies only host-registered document IDs and account keys.
    No public shared worktree is involved in a synchronization.
    """
    def __init__(self, directory, validator, *, changed=lambda ident, key: None):
        self.directory = Path(directory)
        self.validator = validator
        self.changed = changed

    def _peer(self, ident, key):
        if not isinstance(ident,str) or not ID.fullmatch(ident):
            raise ValueError("Invalid canonical document identity")
        if not isinstance(key,str) or not re.fullmatch(r"[0-9a-f]{64}",key):
            raise ValueError("Invalid account identity")
        # Independent coordinators avoid a global lock across documents.
        return PeerJournal(self.directory / ident), hashlib.sha256(key.encode("ascii")).hexdigest()[:32]

    def status(self, ident, key):
        coord, peer = self._peer(ident, key)
        with document_merge_lock(ident):
            return coord.status(peer)

    def establish(self, ident, key, master, remote, baseline):
        """Establish a baseline only from an explicitly verified common state."""
        validate(baseline, self.validator)
        coord, peer = self._peer(ident, key)
        with document_merge_lock(ident):
            if coord.status(peer)["status"] != "new":
                raise ValueError("Account baseline already exists")
            expected = token(baseline)
            if token(master.read()) != expected or token(remote.read()) != expected:
                raise StaleReplica("Account and canonical baseline do not agree")
            return coord.save(peer, {"status":"synced","base":baseline,
                                    "baseCommit":master.change_stamp().commit})

    def _snapshot(self, master, commit):
        doc=master.document
        return portable_commit(doc.repo,doc.history,self.validator,commit)

    def _base_commit(self, master, version, record, local):
        """Migrate old portable journals only via an exact historical match."""
        baseline=record.get("base")
        if baseline is None:
            return None
        repo=master.document.repo
        commit=record.get("baseCommit")
        if commit:
            if not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})",commit) or not repo.ancestor(commit,version.commit):
                raise StaleReplica("Public common Git commit is no longer an ancestor")
            return commit
        if token(baseline)==token(local):
            return version.commit
        wanted=token(baseline)
        for commit in repo.output("rev-list",version.commit).splitlines():
            try:
                if token(self._snapshot(master,commit))==wanted:
                    return commit
            except (ValueError,KeyError,GitFailure):
                continue
        raise StaleReplica("Cannot prove the old public baseline in canonical Git history")

    def _synced(self, journal, peer, snapshot, commit):
        return journal.save(peer,{"status":"synced","base":snapshot,"baseCommit":commit})

    def _retry(self, journal, peer, record, *, applied):
        pending=record["gitPending"]
        base=pending["source"] if applied else record.get("base")
        commit=pending["sourceCommit"] if applied else record.get("baseCommit")
        if base is None and applied:
            return journal.save(peer,{**record,"status":"interrupted"})
        return journal.save(peer,{"status":"retrying","base":base,"baseCommit":commit})

    def _finish(self, journal, peer, master, remote, record):
        """Resume CAS using actual Git ancestry, not a new semantic merge.

        The journal precedes the canonical fast-forward. After that write,
        the imported public parent is a proven common ancestor even if
        the public account edited again before receiving the merged state.
        """
        pending=record["gitPending"]
        repo=master.document.repo
        head=pending["head"]
        version=master.change_stamp()
        source=pending["source"]
        desired=pending["desired"]
        observed=remote.read()
        current=token(observed)
        previous=token(source)
        target=token(desired)
        applied=repo.ancestor(head,version.commit)
        if not applied:
            if pending.get("inflight"):
                return journal.save(peer,{**record,"status":"interrupted"})
            if version.commit!=pending["canonical"] or current not in (previous,target):
                return self._retry(journal,peer,record,applied=False)
            with file_lock(master.document.filename.with_name("main.tex.lock")):
                if master.change_stamp()!=version or not repo.advance(version,head):
                    return {"status":"waiting"}
        if current==target:
            return self._synced(journal,peer,desired,head)
        if pending.get("inflight") and current!=previous:
            # A lost response followed by another edit cannot be assigned
            # a base safely. Keep both histories and the unresolved intent.
            return journal.save(peer,{**record,"status":"interrupted"})
        if current!=previous:
            return self._retry(journal,peer,record,applied=True)
        def image(digest):
            names=[n for n,h in desired["images"].items() if h==digest]
            if not names:raise ValueError("Unexpected public image request")
            oid=master.document.history._tree(head).get("figures/"+names[0])
            if not oid or int(repo.output("cat-file","-s",oid))>MAX_IMAGE:
                raise ValueError("Missing or oversized committed image")
            return image_bytes(repo.command("cat-file","blob",oid).stdout,digest,names[0])
        pending["inflight"]=True
        journal.save(peer,record)
        try:
            remote.compare_and_swap(current,desired,image)
        except StaleReplica:
            pending.pop("inflight",None)
            return self._retry(journal,peer,record,applied=True)
        return self._synced(journal,peer,desired,head)

    def _start(self, journal, peer, master, remote, record, version, source,
               source_commit, desired, head, *, staging=None):
        repo=master.document.repo
        # Pin only host-generated Git objects until both acknowledgements.
        # Never fetch anything from the public runtime or a peer path.
        if staging is not None:
            ref="refs/pe-sync/candidate"
            staging.command("update-ref",ref,head)
            repo.fetch(staging,Version(ref,head))
        repo.command("update-ref","refs/pe-public/"+peer,head)
        record={**record,"status":"applying","gitPending":{
            "canonical":version.commit,"head":head,"source":source,
            "sourceCommit":source_commit,"desired":desired}}
        journal.save(peer,record)
        return self._finish(journal,peer,master,remote,record)

    def _content(self, journal, peer, master, remote, *, choices, expected, preview):
        record=journal.status(peer)
        if record.get("gitPending"):
            if preview:
                return {"status":record["status"],"detail":"A previous Git synchronization is awaiting confirmation."}
            return self._finish(journal,peer,master,remote,record)
        version=master.change_stamp()
        a,b=master.read(),remote.read()
        if master.change_stamp()!=version:
            raise StaleReplica("Canonical version changed during read")
        validate(a,self.validator)
        if b is not None:validate(b,self.validator)
        # Never discard an ambiguous old in-flight semantic transaction.
        if record.get("pending"):
            old=record["pending"]
            if token(a)==token(b)==token(old["desired"]):
                if preview or choices is not None:return {"status":"waiting"}
                return self._synced(journal,peer,a,version.commit)
            elif not old.get("written") and old.get("inflight") is None and [token(a),token(b)]==[old["local"],old["remote"]]:
                record={"status":"retrying","base":record.get("base")}
            else:
                return {"status":"interrupted","detail":"Previous public synchronization requires baseline verification."}
        if record["status"]=="new" and b is not None:
            raise StaleReplica("Existing account requires a verified common baseline")
        if token(a)==token(b):
            if preview or choices is not None:return {"status":"synced"}
            if record.get("baseCommit")==version.commit and record["status"]=="synced" and token(record.get("base"))==token(a):
                return record
            return self._synced(journal,peer,a,version.commit)
        base_commit=self._base_commit(master,version,record,a)
        versions=[version.commit,token(b),base_commit]
        if expected is not None and expected!=versions:
            return {"status":"waiting","versions":versions,"detail":"Document changed during conflict review"}
        if choices is not None and expected is None:
            raise ValueError("Conflict choices require preview versions")
        if b is None:
            if record.get("base") is not None:
                return {"status":"missing"}
            if preview:return {"status":"waiting"}
            return self._start(journal,peer,master,remote,record,version,None,None,a,version.commit)
        if base_commit is None:
            raise StaleReplica("No proven public common Git commit")
        record={"status":record["status"],"base":record["base"],"baseCommit":base_commit,
                **({"versions":record["versions"],"conflicts":record.get("conflicts",[])}
                   if "versions" in record else {})}
        if not preview and choices is None and record["status"]=="conflict" and record.get("versions")==versions:
            return record
        if token(b)==token(record["base"]):
            # Public has not edited; outbound data is the exact committed
            # canonical projection. No temporary checkout or merge is needed.
            if preview or choices is not None:return {"status":"waiting","versions":versions}
            return self._start(journal,peer,master,remote,record,version,b,base_commit,a,version.commit)
        master.resources.mkdir(parents=True,exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="pe-public-merge-",dir=master.resources) as tmp:
            staging=create_replica(master.document.repo,Path(tmp)/"project")
            if staging.version().commit!=version.commit or master.change_stamp()!=version:
                raise StaleReplica("Canonical version changed during candidate preparation")
            staging.command("switch","-c","public-incoming",base_commit)
            # Reconstruct the remote's change on its proven common Git
            # ancestor using the existing bounded, validated encoder.
            # Unknown files, private templates, and the original worktree
            # are never provided by the public peer.
            private=master.document.history._private(base_commit)
            if private.is_file():
                target=staging.root/LOCAL
                target.parent.mkdir(parents=True,exist_ok=True)
                target.write_bytes(private.read_bytes())
            candidate=CanonicalProject(staging.root/"main.tex",self.validator,candidate=True,git=staging.git)
            adapter=NativeDocumentEndpoint(candidate,master.resources,incoming_public=True)
            if token(adapter.read())!=token(record["base"]):
                raise StaleReplica("The common Git tree does not reproduce the public baseline")
            adapter.compare_and_swap(token(record["base"]),b,remote.image)
            incoming=staging.version().commit
            if token(adapter.read())!=token(b) or not staging.ancestor(base_commit,incoming):
                raise ValueError("Public candidate does not match the validated portable snapshot")
            engine=GitCoordinator()
            prepared=engine.prepare_merge(staging,version.commit,incoming,choices)
            def current():
                return master.change_stamp()==version and token(remote.read())==token(b)
            if prepared["status"]=="conflict":
                if not current():return {"status":"waiting","versions":versions}
                result={**prepared,"versions":versions}
                if not preview:
                    journal.save(peer,{**record,"status":"conflict","versions":versions,
                                       "conflicts":[{"key":c["key"]} for c in result.get("conflicts",[])]})
                return result
            head=prepared["head"]
            if choices is not None and not prepared["paths"]:
                return {"status":"waiting","versions":versions,"detail":"Conflict set changed"}
            try:
                validate_merge_tree(staging,head)
                desired=portable_commit(staging,candidate.history,self.validator,head)
            except (ValueError,GitFailure,KeyError) as exc:
                return {"status":"conflict","versions":versions,"detail":str(exc),"conflicts":[]}
            if not current():
                return {"status":"waiting","versions":versions}
            if preview:
                return {"status":"ready","versions":versions,"conflicts":[],
                        "resolved":engine.render_candidate(staging,version.commit,incoming,prepared)}
            return self._start(journal,peer,master,remote,record,version,b,incoming,desired,head,staging=staging)

    def sync(self, ident, key, master, remote, *, choices=None, expected=None, preview=False, include_history=True):
        coord, peer = self._peer(ident, key)
        with document_merge_lock(ident):
            stamp=master.change_stamp
            before=stamp()
            try:
                result=self._content(coord,peer,master,remote,choices=choices,expected=expected,preview=preview)
                if not preview and include_history and result["status"]=="synced" and hasattr(remote,"history_catalog"):
                    from replica_versions import synchronize
                    try:
                        history=synchronize(master,remote,result["base"])
                    except StaleReplica:
                        history={"done":False,"remaining":None,"incoming":None}
                    return {**result,"history":history}
                return result
            finally:
                # The first write may have succeeded even if the second
                # peer write fails. Notify other peers whenever the canonical
                # state actually changed, without assuming full completion.
                try:
                    after = stamp()
                except StaleReplica:
                    after = None
                if after is not None and before != after:
                    self.changed(ident,key)
