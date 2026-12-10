"""Persistent native account worktrees, separate from the registered source."""
import contextlib
import copy
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import threading
import uuid

import collaboration
import collab_branches
from document import Document, resolve_native_history, file_lock
from local_runtime import user_dir, ensure_git, write_json

_locks = {}
_locks_guard = threading.Lock()


def _lock(key):
    with _locks_guard:
        return _locks.setdefault(key, threading.RLock())


def account_folder(ident, actor):
    return user_dir() / "account-replicas" / ident / collab_branches.account_key(actor)[:32]


def _identity(actor):
    return {k: actor[k] for k in ("id", "name", "guest") if k in actor}


def _copy_history_metadata(master, replica):
    """The local trust boundary includes historical private sidecars."""
    source = master.root / ".git"
    target = replica.root / ".git"
    if not source.is_dir():
        return
    if master.output("for-each-ref", "--format=%(refname)", "refs/pe-import/"):
        replica.command("fetch", "--no-tags", "--no-write-fetch-head", str(master.root),
                        "refs/pe-import/*:refs/pe-import/*")
    for name in ("paperediter-mirror.json", "paperediter-shared-start.json"):
        if (source / name).is_file():
            shutil.copy2(source / name, target / name)
    if (source / "pe-private").is_dir():
        shutil.copytree(source / "pe-private", target / "pe-private", dirs_exist_ok=True)
    sidecar = source / "pe-private" / (replica.version().commit + ".tex")
    if sidecar.is_file():
        private = replica.root / ".pe-local"
        private.mkdir(exist_ok=True)
        shutil.copy2(sidecar, private / "local.tex")


def open_local(filename, validator, *, attach_from=None, new_copy=False):
    from git_replica import Repository, create_replica, publish_directory
    filename = Path(filename).resolve()
    if attach_from:
        raise ValueError("Native project history is independent")
    # Initial registration of a project without Git is the only time PE
    # initializes the original repository. Existing dirty repositories
    # are never committed on open or on synchronization.
    if not (filename.parent / ".git").exists():
        Document(filename, validator, new_copy=new_copy)
        new_copy = False
    ident, _, _ = resolve_native_history(filename, new_copy=new_copy)
    actor = collaboration.administrator()
    folder = account_folder(ident, actor)
    entry = folder / "project" / "main.tex"
    folder.mkdir(parents=True, exist_ok=True)
    with file_lock(folder / "provision.lock"):
        if not entry.exists():
            master = Repository(filename.parent, ensure_git())
            master.version()
            with tempfile.TemporaryDirectory(prefix="pe-provision-", dir=user_dir()) as tmp:
                replica = create_replica(master, Path(tmp) / "project")
                _copy_history_metadata(master, replica)
                publish_directory(replica.root,entry.parent)
        write_json(folder / "account.json", _identity(actor))
    doc = Document(filename, validator, background_history=True, replica_entry=entry,
                   account_actor=_identity(actor))
    doc.enable_native_buffer()
    return doc


def _validate(entry):
    from petex import check
    errors = check(entry)
    if errors:
        raise ValueError("; ".join(f"{name}: {message}" for name, _, message in errors[:10]))


@contextlib.contextmanager
def _apply_guard(doc):
    with doc.lock, doc._native_live_lock, file_lock(doc.lockpath):
        yield


def _adopt(doc):
    doc._primary_read()
    doc._native_live = doc._native_base = copy.deepcopy(doc._tex_doc)
    doc._native_generation += 1
    doc._native_projection_cache = None
    doc.refresh_native_asset_versions(doc._tex_doc)


def sync_local(doc, *, choices=None, expected=None, preview=False):
    from git_replica import Coordinator, Repository
    git = ensure_git()
    master = Repository(doc.filename.parent, git)
    replica = Repository(doc._tex.root, git)
    # Only the final fast-forward holds the editor's write lock. Preparing a
    # candidate never blocks the editor or rewrites either live worktree.
    from star_sync import document_merge_lock
    with document_merge_lock(doc.id):
        return Coordinator(_validate).sync(master, replica, ready=doc.account_ready,
                                          guard=lambda: _apply_guard(doc), applied=lambda: _adopt(doc),
                                          choices=choices, expected=expected, preview=preview)


def _public_sync_id(ident, actor):
    return hashlib.sha256((ident + ":" + actor["id"]).encode("utf-8")).hexdigest()[:32]


def _public_coordinator(validator):
    from replica_sync import Coordinator
    return Coordinator(user_dir() / "account-sync", validator)


def _copy_public_project(shared, target):
    """Copy only committed public files and their in-sandbox Git history."""
    target.mkdir()
    history = shared.history
    for name in history._tree(history.head()):
        source = shared._tex.root / name
        if not source.resolve().is_relative_to(shared._tex.root) or not source.is_file():
            raise ValueError("Invalid public source path")
        dest = target / name
        if not dest.resolve().is_relative_to(target):
            raise ValueError("Invalid public replica path")
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, dest)
    shutil.copytree(history.path, target / ".git")


@contextlib.contextmanager
def _public_staging(folder):
    # Python 3.13's Windows mode=0700 for mkdtemp installs a restrictive
    # ACL that excludes the AppContainer SID. Inherit the generation's
    # existing restricted ACL instead; never relax the isolation boundary.
    path=folder/("provision-"+uuid.uuid4().hex[:12])
    path.mkdir()
    try:yield path
    finally:shutil.rmtree(path)


def open_public(shared, actor):
    from replica_sync import snapshot_document, token
    actor = _identity(actor)
    folder = account_folder(shared.id, actor)
    entry = folder / "project" / "main.tex"
    coord = _public_coordinator(shared.validator)
    sync_id = _public_sync_id(shared.id, actor)
    folder.mkdir(parents=True, exist_ok=True)
    with file_lock(folder / "provision.lock"):
        if not entry.exists():
            with collab_branches.editor_scope(False), collaboration.as_actor(None), shared.transaction() as current:
                if not shared.flush_native_history(current, force=True):
                    raise RuntimeError("Shared public history is pending")
                base = snapshot_document(current, shared.validator)
                # Preserve any earlier independent account work, rather than
                # silently substituting the shared version for a saved draft.
                old = shared.branches.active(collab_branches.account_key(actor))
                with _public_staging(folder) as tmp:
                    staging = tmp / "project"
                    if old:
                        key = collab_branches.account_key(actor)
                        frozen = shared.branches.get_snapshot(old.get("frozenBase", old["base"]), key)
                        base = snapshot_document(frozen, shared.validator)
                        shutil.copytree(shared.branches.document_path(key).parent, staging)
                    else:
                        _copy_public_project(shared, staging)
                    # The baseline is written before publishing the project.
                    # A failed provision is retried from the same source.
                    coord._save(sync_id, {"status":"retrying", "base":base})
                    staging.rename(entry.parent)
        write_json(folder / "account.json", actor)
    with collab_branches.editor_scope(False):
        doc = Document(shared.filename, shared.validator, background_history=True,
                       replica_entry=entry, account_actor=actor)
    doc.enable_native_buffer()
    return doc


def public_accounts(ident):
    """Enumerate persisted accounts even when their browsers are closed."""
    root = user_dir() / "account-replicas" / ident
    if not root.is_dir():
        return []
    result = []
    for folder in root.iterdir():
        if len(folder.name)!=32 or any(c not in "0123456789abcdef" for c in folder.name):
            continue
        marker = folder / "account.json"
        if marker.is_file() and (folder / "project" / "main.tex").is_file():
            actor = json.loads(marker.read_bytes())
            if collab_branches.account_key(actor)[:32] == folder.name:
                result.append(actor)
    return result


def sync_public(shared, account, *, choices=None, expected=None, preview=False):
    from replica_sync import document_endpoint
    coordinator = _public_coordinator(shared.validator)
    key = _public_sync_id(shared.id, account._account_actor)
    folder = account_folder(shared.id, account._account_actor)
    a = document_endpoint(shared, folder / "shared-resources")
    b = document_endpoint(account, folder / "resources")
    with _lock(("public", shared.id)), collab_branches.editor_scope(False), collaboration.as_actor(None):
        if not account.account_ready():
            return {"status":"waiting"}
        if preview:
            return coordinator.preview(key, a, b)
        return coordinator.sync(key, a, b, choices=choices, expected=expected)
