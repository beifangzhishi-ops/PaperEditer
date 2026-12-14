"""Trusted canonical endpoint for star-shaped account synchronization.

Public peers exchange only validated portable state and image bytes.
The Agent's worktree is never staged or committed by this endpoint.
"""
from contextlib import contextmanager
from pathlib import Path
import shutil
import hashlib
import re
import tempfile
import threading
from types import SimpleNamespace

from document import check_document, file_lock
from git_replica import Repository, create_replica, Version
from local_runtime import ensure_git
from replica_sync import NativeDocumentEndpoint, StaleReplica, Coordinator, ID, token, validate
from tex_history import NativeHistory
from tex_storage import TexStorage, LOCAL
from workspace import json_bytes


_locks = {}
_lock_guard = threading.Lock()


def document_merge_lock(ident):
    """All peers of one canonical project share its merge lock."""
    with _lock_guard:
        return _locks.setdefault(ident, threading.RLock())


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
        self.history.remember_projection(data,doc)
        from document_core import validate_document_state
        if self.validator is validate_document_state:
            from petex import remember_saved_projection
            remember_saved_projection(data,doc,self._tex._saved_generated_files)

    def record(self, doc, message, source, **kwargs):
        if not self.candidate:
            raise RuntimeError("Canonical writes require an isolated candidate")
        commit = self.history.append(doc, message, source)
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

    def compare_and_swap(self, expected, snapshot, image):
        from account_replicas import _validate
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
        return Coordinator(self.directory / ident, self.validator), hashlib.sha256(key.encode("ascii")).hexdigest()[:32]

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
            return coord._save(peer, {"status":"synced","base":baseline})

    def sync(self, ident, key, master, remote, *, choices=None, expected=None, preview=False, include_history=True):
        coord, peer = self._peer(ident, key)
        with document_merge_lock(ident):
            stamp=getattr(master,'change_stamp',None) or (lambda:token(master.read()))
            before=stamp()
            if preview:
                return coord.preview(peer, master, remote, choices=choices, expected=expected)
            if coord.status(peer)["status"] == "new" and remote.read() is not None:
                raise StaleReplica("Existing account requires a verified common baseline")
            try:
                return coord.sync(peer, master, remote, choices=choices, expected=expected,include_history=include_history)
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
