"""Persistent native account worktrees, separate from the registered source."""
import contextlib
import copy
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import threading
import time
import uuid

import collaboration
import account_identity
from document import Document, resolve_native_history, file_lock
from local_runtime import user_dir, ensure_git, write_json

_locks = {}
_locks_guard = threading.Lock()


def _lock(key):
    with _locks_guard:
        return _locks.setdefault(key, threading.RLock())


def account_folder(ident, actor):
    return user_dir() / "account-replicas" / ident / account_identity.account_key(actor)[:32]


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
    from tex_storage import TexStorage
    filename = Path(filename).resolve()
    TexStorage(filename).require_schema()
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


@contextlib.contextmanager
def _apply_guard(doc):
    with doc.lock, doc._native_live_lock, file_lock(doc.lockpath):
        yield


def _adopt(doc):
    # The sync layer owns adoption and the known-head marker. An unchanged
    # committed account does not need a periodic source read.
    head=doc.history.head()
    if (head==doc._known_head and getattr(doc,"_known_tex",None)==doc._tex_data
            and doc._native_base==doc._tex_doc):
        return
    doc._primary_read()
    doc._native_live = doc._native_base = copy.deepcopy(doc._tex_doc)
    doc._known_tex=doc._tex_data
    doc._known,doc._known_head=copy.deepcopy(doc._tex_doc),head
    doc._native_generation += 1
    doc._native_projection_cache = None
    doc.refresh_native_asset_versions(doc._tex_doc)


def _history_sync_key(master, replica):
    """Read only refs and metadata stamps; never authorize a Git write."""
    def stamp(path):
        try:
            s=path.stat()
            return s.st_mtime_ns,s.st_ctime_ns,s.st_size
        except FileNotFoundError:
            return None
    result=[]
    for repo in (master,replica):
        git=repo.root/".git"
        if not git.is_dir():return None
        result.append((repo.version(), *(stamp(git/name) for name in (
            "pe-private","paperediter-mirror.json","paperediter-shared-start.json",
            "packed-refs","refs/tags","refs/pe-import"))))
    return tuple(result)


def local_sync_probe(ident, filename):
    """Observe committed sources without opening a document projection."""
    from git_replica import Repository
    git=ensure_git()
    return _history_sync_key(Repository(Path(filename).parent,git),
                             Repository(account_folder(ident,collaboration.administrator())/"project",git))


def sync_closed(ident,filename,**review):
    """Exchange committed trees under the server's per-source opening gate."""
    from git_replica import Coordinator, Repository
    from star_sync import document_merge_lock
    from tex_storage import TexStorage
    git=ensure_git()
    TexStorage(Path(filename)).require_schema()
    master=Repository(Path(filename).parent,git)
    entry=account_folder(ident,collaboration.administrator())/"project"/"main.tex"
    replica=Repository(entry.parent,git)
    with document_merge_lock(ident),file_lock(entry.with_name("main.tex.lock")):
        store=TexStorage(entry)
        if store.pending.exists() or not replica.clean():
            # Unfinished editor writes belong to the normal recovery worker.
            return None,None
        store.require_schema()
        result=Coordinator().sync(master,replica,document_id=ident,**review)
        observation=None
        if result["status"]=="synced":
            _copy_private_history(master,replica)
            key=_history_sync_key(master,replica)
            if key and all(row[0].commit==result["head"] for row in key):
                observation=key
        return result,observation


def sync_local(doc, *, choices=None, expected=None, preview=False, periodic=False):
    from git_replica import Coordinator, Repository
    git = ensure_git()
    master = Repository(doc.filename.parent, git)
    replica = Repository(doc._tex.root, git)
    # Only the final fast-forward holds the editor's write lock. Preparing a
    # candidate never blocks the editor or rewrites either live worktree.
    from star_sync import document_merge_lock
    started = time.perf_counter()
    with document_merge_lock(doc.id):
        acquired = time.perf_counter()
        # Periodic discovery observes committed Agent changes. Unchanged
        # refs need neither worktree scans nor a semantic history roundtrip.
        # Explicit events/reviews and periodic health checks still use the
        # complete coordinator; no cached observation permits a write.
        if periodic and not preview and choices is None and expected is None:
            key=_history_sync_key(master,replica)
            previous=getattr(doc,"_idle_sync_observation",None)
            if (key is not None and previous is not None and key==previous[0]
                    and acquired-previous[1]<60 and doc.account_ready()
                    and doc._known_head==key[1][0].commit
                    and doc._account_sync.get("status")=="synced"):
                return dict(previous[2])
        cache=getattr(doc,"_git_conflict_cache",None)
        if cache is None:
            cache=doc._git_conflict_cache={}
        result=Coordinator(conflict_cache=cache).sync(master, replica, ready=doc.account_ready,
                                           guard=lambda: _apply_guard(doc), applied=lambda: _adopt(doc),
                                           needs_adopt=lambda head: doc._known_head!=head,
                                           choices=choices, expected=expected, preview=preview,
                                           document_id=doc.id)
        if result["status"]=="synced" and not preview:cache.clear()
        source_done = time.perf_counter()
        if result["status"]=="synced" and not preview:
            key=_history_sync_key(master,replica)
            previous=getattr(doc,"_history_sync_observation",None)
            if key is not None and previous is not None and key==previous[0]:
                if previous[1] is not None:result["history"]=dict(previous[1])
            else:
                _sync_trusted_history(doc,master,replica,result)
            after=_history_sync_key(master,replica)
            history=result.get("history")
            if (key is not None and key==after and all(v[0].commit==result.get("head") for v in key)
                    and (history is None or history.get("done"))):
                doc._history_sync_observation=(key,dict(history) if history is not None else None)
                doc._idle_sync_observation=(key,time.perf_counter(),copy.deepcopy(result))
            else:
                doc._history_sync_observation=doc._idle_sync_observation=None
        elif not preview:
            doc._idle_sync_observation=None
        done = time.perf_counter()
        if done-started >= 3 or len(set(result.get("versions", []))) > 1:
            print("Account sync breakdown:", doc.id, json.dumps({
                "status": result["status"],
                "merge_lock_ms": round((acquired-started)*1000, 1),
                "source_sync_ms": round((source_done-acquired)*1000, 1),
                "history_sync_ms": round((done-source_done)*1000, 1),
                "total_ms": round((done-started)*1000, 1),
            }), flush=True)
        return result


def _sync_trusted_history(doc,master,replica,result):
    """Share logical public history with the administrator without exporting private history."""
    _copy_private_history(master,replica)
    if doc._projection_error:
        return
    _sync_mirror_history(doc,master,replica,result)


def _copy_private_history(master,replica):
    from replica_versions import OID
    # Native commits are already exchanged through Git. The private sidecars
    # and receiver-created logical history refs are separate Git metadata.
    for source,target in ((master,replica),(replica,master)):
        directory=source.root/".git"/"pe-private"
        if directory.is_dir():
            for file in directory.glob("*.tex"):
                if not OID.fullmatch(file.stem):continue
                dest=target.root/".git"/"pe-private"/file.name
                if not dest.exists():
                    from workspace import replace_bytes
                    dest.parent.mkdir(parents=True,exist_ok=True)
                    replace_bytes(dest,file.read_bytes())


def _sync_mirror_history(doc,master,replica,result):
    from star_sync import CanonicalEndpoint
    from replica_sync import document_endpoint, StaleReplica, token
    from replica_versions import Mirror, synchronize
    if not any((r.root/".git"/"paperediter-mirror.json").is_file() for r in (master,replica)):
        return
    resources=account_folder(doc.id,doc._account_actor)/"trusted-history"
    canonical=CanonicalEndpoint(doc.id,doc.filename,resources/"canonical",doc.validator,trusted=True)
    admin=document_endpoint(doc,resources/"account")
    try:
        base=canonical.read()
        if token(admin.read())!=token(base):raise StaleReplica("Administrator changed")
        history=synchronize(canonical,admin,base,trusted=True)
        result["history"]=history
        # Existing sharing started on the former administrator bridge.
        # Adopt its verified boundary on the canonical project, never infer
        # permission to publish an earlier private prefix.
        cm=Mirror(canonical.document.history)
        am=Mirror(doc.history)
        if history["done"] and not cm.start_path.is_file() and am.start_path.is_file():
            start=json.loads(am.start_path.read_bytes())["id"]
            if any(e["id"]==start for e in cm.visible()):
                write_json(cm.start_path,{"id":start})
    except StaleReplica:
        result["history"]={"done":False,"incoming":None,"remaining":None}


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
            with collaboration.as_actor(None), shared.transaction() as current:
                if not shared.flush_native_history(current, force=True):
                    raise RuntimeError("Shared public history is pending")
                base = snapshot_document(current, shared.validator)
                with _public_staging(folder) as tmp:
                    staging=tmp/"project"
                    _copy_public_project(shared,staging)
                    # The baseline is written before publishing the project.
                    # A failed provision is retried from the same source.
                    coord._save(sync_id, {"status":"retrying", "base":base})
                    staging.rename(entry.parent)
        write_json(folder / "account.json", actor)
    doc = Document(shared.filename, shared.validator, background_history=True,
                   replica_entry=entry, account_actor=actor)
    doc.enable_native_buffer()
    return doc


def public_accounts(ident, *, pending=False):
    """Enumerate persisted accounts even when their browsers are closed."""
    root = user_dir() / "account-replicas" / ident
    if not root.is_dir():
        return []
    result = []
    for folder in root.iterdir():
        if len(folder.name)!=32 or any(c not in "0123456789abcdef" for c in folder.name):
            continue
        marker = folder / "account.json"
        if marker.is_file() and (pending or (folder / "project" / "main.tex").is_file()):
            actor = json.loads(marker.read_bytes())
            if account_identity.account_key(actor)[:32] == folder.name:
                result.append(actor)
    return result


def sync_public(shared, account, *, choices=None, expected=None, preview=False):
    from replica_sync import document_endpoint
    coordinator = _public_coordinator(shared.validator)
    key = _public_sync_id(shared.id, account._account_actor)
    folder = account_folder(shared.id, account._account_actor)
    a = document_endpoint(shared, folder / "shared-resources")
    b = document_endpoint(account, folder / "resources")
    with _lock(("public", shared.id)), collaboration.as_actor(None):
        if star_registration(shared.id) is not None or not account.account_ready():
            return {"status":"waiting"}
        if preview:
            return coordinator.preview(key, a, b, choices=choices, expected=expected)
        return coordinator.sync(key, a, b, choices=choices, expected=expected)


def star_registration(ident):
    """Metadata-only public registration; legacy source is never its seed."""
    from replica_sync import ID
    if not isinstance(ident,str) or not ID.fullmatch(ident):raise ValueError("Invalid document identity")
    path=user_dir()/"star-catalog"/(ident+".json")
    if not path.is_file():return None
    value=json.loads(path.read_bytes())
    if not isinstance(value,dict) or set(value)!={"name","title"} or any(
        not isinstance(v,str) or len(v)>1000 for v in value.values()):
        raise ValueError("Invalid star registration")
    return value


def register_star(ident, name, title):
    from document import registered_history_paths
    if not isinstance(name,str) or not 1<=len(name)<=240 or any(ord(c)<32 for c in name):
        raise ValueError("Invalid document name")
    if not isinstance(title,str) or len(title)>1000:raise ValueError("Invalid document title")
    existing=registered_history_paths().get(ident)
    filename=Path(existing) if existing else user_dir()/"replicas"/ident/"native"/"main.tex"
    resolve_native_history(filename,record_id=ident)
    import server
    server.record_workspace(filename,activate=False,rid=ident)
    write_json(user_dir()/"star-catalog"/(ident+".json"),{"name":name,"title":title})
    return filename


def request_public_account(ident, actor):
    """Persist a provisioning request before notifying the trusted host."""
    actor=_identity(actor)
    folder=account_folder(ident,actor)
    folder.mkdir(parents=True,exist_ok=True)
    with file_lock(folder/"provision.lock"):
        marker=folder/"account.json"
        if not marker.is_file() or json.loads(marker.read_bytes())!=actor:write_json(marker,actor)
    import server
    server.request_account_sync(ident)
    return folder/"project"/"main.tex"


def open_star_account(ident, filename, validator, actor):
    folder=account_folder(ident,actor)
    entry=folder/"project"/"main.tex"
    if not entry.is_file():return None
    with collaboration.as_actor(None):
        doc=Document(filename,validator,background_history=True,replica_entry=entry,
                     account_actor=_identity(actor))
    doc.enable_native_buffer()
    return doc


def provision_star_account(ident, filename, validator, actor, snapshot, image):
    """Create an independent native account from the canonical portable state."""
    from replica_sync import validate, image_bytes
    from document import VERSION, check_document
    from tex_storage import TexStorage
    snapshot=validate(snapshot,validator)
    folder=account_folder(ident,actor)
    entry=folder/"project"/"main.tex"
    with file_lock(folder/"provision.lock"):
        if entry.exists():raise FileExistsError("Account was already provisioned")
        with _public_staging(folder) as tmp:
            initial=copy.deepcopy(snapshot["state"])
            if not initial["title"]:initial.pop("title")
            initial.update(format="paperediter",version=VERSION,paragraphs=copy.deepcopy(snapshot["paragraphs"]),
                           originalLabels={},importReport={},assets={},sources={},
                           uploadDirectory=str(tmp/"project"/".pe-local"/"uploads"))
            resources=tmp/"resources";resources.mkdir()
            for name,digest in snapshot["images"].items():
                target=resources/name
                target.write_bytes(image_bytes(image(digest),digest,name))
                initial["assets"][name]=str(target)
            check_document(initial,validator)
            TexStorage.create(tmp/"project",initial)
            (tmp/"project").rename(entry.parent)
    return open_star_account(ident,filename,validator,actor)
