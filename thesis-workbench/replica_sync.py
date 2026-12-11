"""Trusted per-document replica synchronization (transport independent).

Only portable snapshots and image hashes cross the trust boundary. The
journal must be stored outside the public runtime and never writable by it.
"""
import copy
import contextlib
import hashlib
import io
import os
import json
import re
import threading
from pathlib import Path

from document import (ASSET, COPY_ASSET, IMAGE_TYPES, content, revision, validate_annotation_locations,
                      check_document)
from merge import merge_content
from local_runtime import write_json
from paragraphs import paragraph_index_valid, rebuild
from workspace import IMAGE
import collaboration

MAX_STATE = 32 * 1024 * 1024
MAX_IMAGE = 32 * 1024 * 1024
ID = re.compile(r"[0-9a-f]{32}")
HASH = re.compile(r"[0-9a-f]{64}")
FIELDS = {"id", "title", "parent", "level", "order", "number", "numbered",
          "file", "source", "body", "annotation", "textBindings",
          "objectBindings", "freePlacements", "deletedAt"}


def referenced_assets(state):
    return {m[2][len("/assets/"):] for n in state["thesis"] + state["blocks"]
            for m in IMAGE.finditer(n["body"])}

def file_hash(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for data in iter(lambda:f.read(1024*1024), b""):
            h.update(data)
    return h.hexdigest()


def node_projection(node, space):
    result = {k: copy.deepcopy(v) for k, v in node.items() if k in FIELDS}
    result["file"] = space + "/" + hashlib.sha256(node["id"].encode()).hexdigest() + ".md"
    result["source"] = ""
    return result


def project(doc):
    state = content(doc)
    for space in ("thesis", "blocks"):
        state[space] = [node_projection(n, space) for n in state[space]]
    # Legacy trash is local; soft-delete state travels with the original nodes.
    state["trash"] = []
    state.setdefault("title", "")
    return state


def validate(snapshot, validator, *, historical=False):
    if not isinstance(snapshot, dict) or set(snapshot) != {"state", "images", "paragraphs"}:
        raise ValueError("Invalid replica snapshot")
    if len(json.dumps(snapshot, ensure_ascii=False).encode()) > MAX_STATE:
        raise ValueError("Replica snapshot too large")
    state = snapshot["state"]
    if not isinstance(state, dict) or set(state) != {"thesis", "blocks", "trash", "title"} or state["trash"] != [] or not isinstance(state["title"], str):
        raise ValueError("Invalid replica state")
    for space in ("thesis", "blocks"):
        if not isinstance(state[space], list):
            raise ValueError("Invalid replica nodes")
        for node in state[space]:
            if not isinstance(node, dict) or not isinstance(node.get("id"), str) or set(node) - FIELDS:
                raise ValueError("Invalid replica node")
            if node != node_projection(node, space):
                raise ValueError("Nonportable node metadata")
    value = copy.deepcopy(state)
    if value.get("title") == "":
        value.pop("title")
    validator(value)
    # Historical snapshots can predate annotation-anchor migrations. They
    # remain immutable; restoring one still passes the live restore checks.
    if not historical:
        validate_annotation_locations(state)
    if not paragraph_index_valid({**state, "paragraphs": snapshot["paragraphs"]}) or any(set(p) != {"id", "hash"} for seq in snapshot["paragraphs"].values() for p in seq):
        raise ValueError("Invalid replica paragraph index")
    images = snapshot["images"]
    refs = referenced_assets(state)
    # Unavailable or out-of-sandbox resources keep their body references,
    # without a transferable byte identity.
    if not isinstance(images, dict) or set(images) - refs or any(not ASSET.fullmatch(key) or Path(key).suffix.lower() not in IMAGE_TYPES for key in refs):
        raise ValueError("Invalid replica image map")
    for name, digest in images.items():
        if not ASSET.fullmatch(name) or Path(name).suffix.lower() not in IMAGE_TYPES or not isinstance(digest, str) or not HASH.fullmatch(digest):
            raise ValueError("Invalid replica image identity")
    return snapshot


def token(snapshot):
    return revision(snapshot) if snapshot is not None else None


def reconcile(base, local, remote, validator, choices=None, *, blocked_images=(), native_images=False):
    for snapshot in (base, local, remote):
        validate(snapshot, validator)
    result = merge_content(base["state"], local["state"], remote["state"], choices or {})
    state = result["state"]
    state.setdefault("title", "")
    conflicts = result["conflicts"]
    images = {}
    for key in referenced_assets(state):
        if key in blocked_images:
            continue
        a, b, o = (x["images"].get(key) for x in (local, remote, base))
        if native_images:
            # Native Git stores image bytes by version. A same-name image can
            # change on one side; only divergent replacements need a choice.
            if a == b: selected = a
            elif a is None or b is None: selected = a or b
            elif a == o: selected = b
            elif b == o: selected = a
            else:
                key_id = "image:" + key
                choice = (choices or {}).get(key_id)
                if choice not in ("local", "remote"):
                    conflicts.append({"key": key_id, "label": "Concurrent image replacement", "local": a, "remote": b, "base": o})
                selected = b if choice == "remote" else a
            if selected: images[key] = selected
            continue
        # Preserve the immutable identity of resources in historical views.
        if len({v for v in (a, b, o) if v is not None}) > 1:
            conflicts.append({"key": "image:" + key, "label": "Image identity collision", "local": a, "remote": b, "base": o})
        if a or b:images[key] = a or b
    if conflicts:
        return None, conflicts
    from collections import Counter
    index = rebuild({**local["state"], "paragraphs": local["paragraphs"]}, state)
    existing = {p["id"] for seq in local["paragraphs"].values() for p in seq}
    used = {p["id"] for seq in index.values() for p in seq if p["id"] in existing}
    for owner, records in index.items():
        incoming = remote["paragraphs"].get(owner, [])
        counts = Counter(p["hash"] for p in incoming)
        own = Counter(p["hash"] for p in records)
        by_hash = {p["hash"]: p["id"] for p in incoming if counts[p["hash"]] == 1}
        for p in records:
            candidate = by_hash.get(p["hash"])
            if p["id"] not in existing and candidate and candidate not in used and own[p["hash"]] == 1:
                p["id"] = candidate
                used.add(candidate)
    return validate({"state": state, "images": images, "paragraphs": index}, validator), []


class StaleReplica(RuntimeError):
    pass


class Coordinator:
    """CAS on both sides with a durable intent written before either write.

    Endpoints implement read(), compare_and_swap(expected, snapshot, image),
    and image(hash). They must validate and atomically apply the snapshot.
    A partial transaction never advances the baseline until both sides
    acknowledge it. A known concurrent edit is retried from the appropriate
    common baseline; only conflicts or uncertain transaction outcomes need review.
    """
    def __init__(self, directory, validator):
        self.directory = Path(directory)
        self.validator = validator
        self.lock = threading.RLock()

    def _path(self, ident):
        if not isinstance(ident, str) or not ID.fullmatch(ident):
            raise ValueError("Invalid replica document ID")
        return self.directory / (ident + ".json")

    def status(self, ident):
        path = self._path(ident)
        if not path.exists():
            return {"status": "new"}
        return json.loads(path.read_bytes())

    def _save(self, ident, record):
        write_json(self._path(ident), record)
        return record

    def _finish(self, ident, record, local, remote):
        pending = record["pending"]
        desired = pending["desired"]
        desired_token = token(desired)
        sides = ((local, pending["local"]), (remote, pending["remote"]))
        observed = [token(endpoint.read()) for endpoint, _ in sides]
        # Recover a confirmed write after a process/transport interruption.
        # If the in-flight write may have succeeded and then been edited, its
        # ancestry is unknowable from tokens alone: retain the journal for review.
        written = set(pending.get("written", []))
        inflight = pending.get("inflight")
        if inflight is not None:
            if observed[inflight] == desired_token:
                written.add(inflight)
            elif observed[inflight] != sides[inflight][1]:
                return self._save(ident, {**record, "status": "interrupted"})
            pending.pop("inflight", None)
        for i, (_, previous) in enumerate(sides):
            if previous != desired_token and observed[i] == desired_token:
                written.add(i)
        pending["written"] = sorted(written)
        def retry():
            # After one successful CAS, the untouched side's original snapshot
            # is the baseline: its subsequent edit must not be mistaken for
            # a conflict with its own change already copied to the other side.
            sources = pending.get("sources")
            if sources is None:
                return self._save(ident, {**record, "status": "interrupted"})
            base = record.get("base")
            if len(written) == 1:
                base = sources[1 - next(iter(written))]
            elif len(written) == 2:
                base = desired
            return self._save(ident, {"status": "retrying", "base": base})
        if set(desired["images"]) & local.blocked_images():
            return retry()
        if any(current not in (previous, desired_token) or (i in written and current != desired_token)
               for i, (current, (_, previous)) in enumerate(zip(observed, sides))):
            return retry()
        def image(digest):
            for endpoint, _ in sides:
                data = endpoint.image(digest)
                if data is not None:
                    if len(data) > MAX_IMAGE or hashlib.sha256(data).hexdigest() != digest:
                        raise ValueError("Invalid replica resource bytes")
                    return data
            raise ValueError("Missing replica image")
        for i, ((endpoint, _), current) in enumerate(zip(sides, observed)):
            if current != desired_token:
                pending["inflight"] = i
                self._save(ident, record)
                try:
                    endpoint.compare_and_swap(current, desired, image)
                except StaleReplica:
                    pending.pop("inflight", None)
                    return retry()
                written.add(i)
                pending["written"] = sorted(written)
                pending.pop("inflight", None)
                self._save(ident, record)
        return self._save(ident, {"status": "synced", "base": desired})

    def sync(self, ident, local, remote, *, choices=None, expected=None, include_history=True):
        if self.status(ident)['status']=='new' and hasattr(local,'history_mark_start'):
            local.history_mark_start()
        record = self._sync_content(ident, local, remote, choices=choices, expected=expected)
        if include_history and record['status'] == 'synced' and hasattr(local,'history_catalog') and hasattr(remote,'history_catalog'):
            from replica_versions import synchronize
            try:
                history = synchronize(local, remote, record['base'])
            except StaleReplica:
                history = {'done':False,'remaining':None,'incoming':None}
            return {**record,'history':history}
        return record

    def _sync_content(self, ident, local, remote, *, choices=None, expected=None):
        with self.lock:
            record = self.status(ident)
            if record.get("pending"):
                if record["status"] != "interrupted":
                    return self._finish(ident, record, local, remote)
                if choices is None:
                    return record
                if not record.get("base"):
                    raise ValueError("Interrupted initial sync requires explicit rebuild")
            a, b = local.read(), remote.read()
            validate(a, self.validator)
            if b is not None:
                validate(b, self.validator)
            versions = [token(a), token(b)]
            if expected is not None and expected != versions:
                raise StaleReplica("Document changed during conflict review")
            if record["status"] == "paused" and choices is None and record.get("versions") == versions:
                return record
            if choices is not None and expected is None:
                raise ValueError("Conflict choices require both preview versions")
            base = record.get("base")
            if base is None:
                if b is not None:
                    return self._save(ident, {"status": "uninitialized", "versions": versions})
                desired = a
            elif b is None:
                return self._save(ident, {**record, "status": "missing"})
            elif token(a) == token(b):
                if record["status"] == "synced" and token(base) == token(a):
                    return record
                return self._save(ident, {"status": "synced", "base": a})
            else:
                desired, conflicts = reconcile(base, a, b, self.validator, choices, blocked_images=local.blocked_images(), native_images=getattr(local,"native_images",False))
                if conflicts:
                    return self._save(ident, {"status": "paused", "base": base, "versions": versions, "conflicts": conflicts})
            pending = {"local": versions[0], "remote": versions[1], "desired": desired,
                       "sources": [a, b], "written": []}
            record = self._save(ident, {"status": "applying", "base": base, "pending": pending})
            return self._finish(ident, record, local, remote)

    def preview(self, ident, local, remote):
        with self.lock:
            record = self.status(ident)
            if record["status"] not in ("paused", "interrupted") or not record.get("base"):
                raise ValueError("Document has no reviewable common baseline")
            a, b = local.read(), remote.read()
            desired, conflicts = reconcile(record["base"], a, b, self.validator, blocked_images=local.blocked_images(), native_images=getattr(local,"native_images",False))
            return {"versions": [token(a), token(b)], "conflicts": conflicts, "automatic": desired,
                    "status": record["status"]}

def image_bytes(data, digest, name):
    """Validate bytes before materializing any remote resource on the host."""
    from PIL import Image
    if not isinstance(data, bytes) or len(data) > MAX_IMAGE or hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("Invalid image bytes")
    formats = {"JPEG", "PNG", "GIF", "WEBP"}
    if Path(name).suffix.lower() not in IMAGE_TYPES:
        raise ValueError("Invalid image suffix")
    with Image.open(io.BytesIO(data)) as img:
        if img.format not in formats or img.width * img.height > 50_000_000:
            raise ValueError("Invalid image format or dimensions")
        img.verify()
    return data


def snapshot_document(doc, validator, resource_path=Path):
    state = project(doc)
    images = {}
    for key in referenced_assets(state):
        try:
            path = resource_path(doc["assets"][key])
            if path is None:
                continue
            size = path.stat().st_size
        except (KeyError, FileNotFoundError, PermissionError):
            continue
        if size > MAX_IMAGE:
            raise ValueError("Replica image too large")
        # Current registrations are immutable; a changed external source is
        # detected and rejected rather than silently changing historical images.
        try:
            fingerprint = file_hash(path)
        except (FileNotFoundError, PermissionError):
            continue
        if doc.get("assetHashes", {}).get(key) not in (None, fingerprint):
            raise ValueError("Registered image changed outside PaperEditer")
        images[key] = fingerprint
    index = {k: [{"id": p["id"], "hash": p["hash"]} for p in seq]
             for k, seq in doc["paragraphs"].items()}
    return validate({"state": state, "images": images, "paragraphs": index}, validator)


class DocumentEndpoint:
    """Adapter for a locally trusted Document object.

    On the public side this adapter must run *inside* the untrusted sandbox.
    The host must not construct a Document against the public filesystem.
    """
    def __init__(self, document, resource_dir, *, incoming_public=False):
        self.document = document
        self.resources = Path(resource_dir).resolve()
        self.incoming_public = incoming_public
        self.resource_roots = ((document._tex.root if document._tex is not None else document.filename.parent).resolve(), self.resources)

    @contextlib.contextmanager
    def _transaction(self, write=False):
        document=self.document
        if getattr(document,"_account_replica",False):
            # A synchronization or history RPC is not an explicit user save.
            # Do not let a racing edit force the source/commit debounce early.
            with document.lock, document._native_live_lock:
                if not document.account_ready():raise StaleReplica("Account is editing or saving")
                with document.transaction(write) as current:yield current
        else:
            with document.transaction(write) as current:yield current

    def resource_path(self, value):
        path = Path(value)
        if not self.incoming_public:
            return path
        # Check lexical containment before resolving, so unrelated UNC paths
        # and files outside the trusted roots are never opened by sync.
        if not path.is_absolute() or not any(path.is_relative_to(root) for root in self.resource_roots):
            return None
        try:
            path = path.resolve()
        except (OSError, RuntimeError, ValueError):
            return None
        return path if any(path.is_relative_to(root) for root in self.resource_roots) else None

    def blocked_images(self):
        if not self.incoming_public:
            return set()
        with self._transaction() as doc:
            return {name for name, path in doc["assets"].items() if self.resource_path(path) is None}

    def read(self):
        with self._transaction() as doc:
            return snapshot_document(doc, self.document.validator, self.resource_path)

    def image(self, digest):
        if not isinstance(digest, str) or not HASH.fullmatch(digest):
            raise ValueError("Invalid resource hash")
        with self._transaction() as doc:
            for key, path in doc["assets"].items():
                known = doc.get("assetHashes", {}).get(key)
                if known is not None and known != digest:
                    continue
                path = self.resource_path(path)
                if path is not None and path.is_file() and path.stat().st_size <= MAX_IMAGE and file_hash(path) == digest:
                    data = path.read_bytes()
                    if hashlib.sha256(data).hexdigest() == digest:
                        return data
        return None

    def history_catalog(self):
        from replica_versions import Mirror
        with self._transaction():
            return Mirror(self.document.history).catalog()

    def history_mark_start(self):
        from replica_versions import Mirror
        with self._transaction():
            Mirror(self.document.history).mark_start()

    def history_shared_entries(self, entries, public_entries):
        from replica_versions import Mirror
        with self._transaction():
            return Mirror(self.document.history).shared_entries(entries, public_entries)

    def history_missing(self, ids):
        from replica_versions import Mirror
        with self._transaction():
            return Mirror(self.document.history).missing(ids)

    def history_publish(self, expected, entries):
        from replica_versions import Mirror
        with self._transaction():
            Mirror(self.document.history).publish(expected, entries)

    def _historical_hash(self, doc, name):
        """Respect the same lexical and real-path sandbox as live sync."""
        path = self.resource_path(doc['assets'].get(name,''))
        if path is None:
            return None
        try:
            st=path.stat()
            if not path.is_file() or st.st_size > MAX_IMAGE:
                return None
            cache=getattr(self.document,'_replica_history_hashes',None)
            if cache is None:
                cache=self.document._replica_history_hashes={}
            sig=(st.st_size,st.st_mtime_ns,st.st_ctime_ns)
            old=cache.get(str(path))
            fingerprint=old[1] if old and old[0]==sig else file_hash(path)
            cache[str(path)]=(sig,fingerprint)
            if doc.get('assetHashes',{}).get(name) not in (None,fingerprint):
                return None
            return fingerprint
        except (OSError,ValueError):
            return None

    def history_get(self, ids):
        from replica_versions import OID, BATCH, checked_actor, Mirror
        if not isinstance(ids,list) or not 0<len(ids)<=BATCH or any(not isinstance(i,str) or not OID.fullmatch(i) for i in ids):
            raise ValueError('Invalid history page')
        with self._transaction():
            h=self.document.history
            if Mirror(h).missing(ids):
                raise ValueError('Unknown historical version')
            result=[]
            for ident,doc in zip(ids,h.versions(ids)):
                state=project(doc)
                index={k:[{'id':p['id'],'hash':p['hash']} for p in seq] for k,seq in doc.get('paragraphs',{}).items()}
                if not paragraph_index_valid({**state,'paragraphs':index}):
                    index=rebuild(None,state)
                images={}
                for name in referenced_assets(state):
                    if name not in doc['assets']:continue
                    if hasattr(h, 'history_image_bytes'):
                        data=h.history_image_bytes(ident,name)
                        fingerprint=hashlib.sha256(data).hexdigest() if len(data)<=MAX_IMAGE else None
                    else:fingerprint=self._historical_hash(doc,name)
                    if fingerprint:images[name]=fingerprint
                snapshot=validate({'state':state,'images':images,'paragraphs':index},self.document.validator,historical=True)
                notes={n['id'] for n in state['blocks']}
                authors={}
                for key,value in doc.get('annotationAuthors',{}).items():
                    if key in notes and isinstance(value,dict):
                        try:authors[key]={k:checked_actor(value[k]) for k in ('created','modified')}
                        except (KeyError,ValueError):pass
                result.append({'id':ident,'snapshot':snapshot,'authors':authors})
            return result

    def history_image(self, ident, digest):
        from replica_versions import OID, Mirror
        if not isinstance(ident,str) or not OID.fullmatch(ident) or not isinstance(digest,str) or not HASH.fullmatch(digest):
            raise ValueError('Invalid history image identity')
        with self._transaction():
            h=self.document.history
            if Mirror(h).missing([ident]):
                # A newly synthesized version can share the current resources.
                return self.image(digest)
            doc=next(h.versions([ident]))
            for name in referenced_assets(project(doc)):
                if name not in doc['assets']:continue
                if hasattr(h, 'history_image_bytes'):
                    data=h.history_image_bytes(ident,name)
                elif self._historical_hash(doc,name)==digest:
                    path=self.resource_path(doc['assets'][name])
                    data=path.read_bytes()
                else:continue
                if len(data)<=MAX_IMAGE and hashlib.sha256(data).hexdigest()==digest:return data
            return None

    def history_put(self, values, image, *, legacy=False):
        from replica_versions import Mirror, OID, BATCH, checked_actor
        if not isinstance(values,list) or not 0<len(values)<=BATCH:
            raise ValueError('Invalid history page')
        with self._transaction() as current:
            mirror=Mirror(self.document.history)
            if any(not isinstance(v,dict) or set(v)!={'id','snapshot','authors'} or not isinstance(v['id'],str) or not OID.fullmatch(v['id']) for v in values):
                raise ValueError('Invalid history snapshot identity')
            ids=[v['id'] for v in values]
            if len(set(ids))!=len(ids):raise ValueError('Duplicate history snapshot')
            missing=set(mirror.missing(ids)); docs={}
            for value in values:
                ident=value['id']
                if ident not in missing:continue
                snap=validate(value['snapshot'],self.document.validator,historical=True)
                state=copy.deepcopy(snap['state']); assets={}; hashes={}
                for name,digest in snap['images'].items():
                    self.resources.mkdir(parents=True,exist_ok=True)
                    target=self.resources/(digest+Path(name).suffix.lower())
                    if self.incoming_public and self.resource_path(target)!=target:
                        raise ValueError('Invalid historical resource path')
                    if target.exists():
                        if self._historical_hash({'assets':{name:str(target)},'assetHashes':{name:digest}},name)!=digest:raise ValueError('Corrupted historical resource')
                    else:
                        data=image_bytes(image(ident,digest),digest,name)
                        # Exclusive creation makes retries safe; content is checked before write.
                        try:
                            with target.open('xb') as stream:stream.write(data);stream.flush();os.fsync(stream.fileno())
                        except BaseException:
                            target.unlink(missing_ok=True);raise
                    assets[name]=str(target);hashes[name]=digest
                doc={k:copy.deepcopy(current[k]) for k in ('format','version','uploadDirectory','originalLabels','importReport','sources')}
                if not self.incoming_public:
                    doc.update(originalLabels={},importReport={},sources={})
                # Imported paths are always receiver-generated. Existing
                # private node metadata may be retained on the master only.
                if self.incoming_public:
                    for space in ('thesis','blocks'):
                        prior={n['id']:n for n in current[space]}
                        for n in state[space]:
                            if n['id'] in prior:
                                n['file']=prior[n['id']]['file'];n['source']=prior[n['id']].get('source','')
                doc.update(state,paragraphs=copy.deepcopy(snap['paragraphs']),assets=assets,assetHashes=hashes)
                if not doc['title']:doc.pop('title')
                authors=value['authors']; notes={n['id'] for n in doc['blocks']}
                if not isinstance(authors,dict) or set(authors)-notes:raise ValueError('Invalid history annotation authors')
                doc['annotationAuthors']={k:{field:checked_actor(v[field],public=self.incoming_public) for field in ('created','modified')} for k,v in authors.items() if isinstance(v,dict) and set(v)=={'created','modified'}}
                check_document(doc,self.document.validator)
                docs[ident]=doc
            if docs:
                if legacy:
                    if type(legacy) is not bool or not hasattr(self.document.history,"replica_archive"):
                        raise ValueError("Legacy source archives require native Git")
                    mirror.archive.put(docs,legacy=True)
                else:mirror.archive.put(docs)

    def compare_and_swap(self, expected, snapshot, image):
        document = self.document
        validate(snapshot, document.validator)
        with self._transaction(True) as old:
            current = snapshot_document(old, document.validator, self.resource_path)
            if token(current) != expected:
                raise StaleReplica("Document changed during synchronization")
            if current == snapshot:
                return
            state = copy.deepcopy(snapshot["state"])
            next_doc = copy.deepcopy(old)
            for space in ("thesis", "blocks"):
                by_id = {n["id"]: n for n in old[space]}
                for node in state[space]:
                    prior = by_id.get(node["id"])
                    if prior is not None:
                        node["file"] = prior["file"]
                        if "source" in prior:
                            node["source"] = prior["source"]
                next_doc[space] = state[space]
            if state["title"]:
                next_doc["title"] = state["title"]
            else:
                next_doc.pop("title", None)
            next_doc["trash"] = []
            next_doc["paragraphs"] = copy.deepcopy(snapshot["paragraphs"])
            hashes = next_doc.setdefault("assetHashes", {})
            if not self.incoming_public:
                # A private-side exclusion must not be reintroduced by an
                # already registered public copy. Keep historical bytes.
                for name in referenced_assets(state) - snapshot["images"].keys():
                    next_doc["assets"].pop(name, None)
                    hashes.pop(name, None)
            for name, digest in snapshot["images"].items():
                if name in old["assets"]:
                    existing_path = self.resource_path(old["assets"][name])
                    if existing_path is None:
                        raise StaleReplica("Local resource is outside synchronization roots")
                    try:
                        existing = file_hash(existing_path)
                    except (FileNotFoundError, PermissionError):
                        if not COPY_ASSET.fullmatch(name):
                            raise
                    else:
                        if existing != digest:
                            raise ValueError("Image identity collision with local history")
                        continue
                data = image_bytes(image(digest), digest, name)
                self.resources.mkdir(parents=True, exist_ok=True)
                target = self.resources / (digest + Path(name).suffix.lower())
                if self.incoming_public and self.resource_path(target) != target:
                    raise ValueError("Invalid managed replica resource path")
                if target.exists():
                    if file_hash(target) != digest:
                        raise ValueError("Corrupted local replica resource")
                else:
                    try:
                        with target.open("xb") as f:
                            f.write(data)
                            f.flush()
                            os.fsync(f.fileno())
                    except BaseException:
                        target.unlink(missing_ok=True)
                        raise
                next_doc["assets"][name] = str(target)
                hashes[name] = digest
            validate_annotation_locations(next_doc)
            if self.incoming_public:
                # Do not accept a public claim to be a local administrator.
                with collaboration.as_actor({"id": "public-sync", "name": "Public synchronization"}):
                    collaboration.stamp_annotations(old, next_doc)
                    check_document(next_doc, document.validator)
                    document.replace(document.local.raw, next_doc)
                    document.record(next_doc, "Merge public replica", "public-sync")
            else:
                collaboration.stamp_annotations(old, next_doc)
                check_document(next_doc, document.validator)
                document.replace(document.local.raw, next_doc)
                document.record(next_doc, "Synchronize private master", "replica-sync")


class NativeDocumentEndpoint(DocumentEndpoint):
    """Portable, revision-checked source updates for a native TeX worktree.

    No peer paths, TeX programs, or Git objects cross the boundary. Images
    are verified before the native multi-file transaction begins.
    """
    native_images = True

    def history_legacy_ids(self, ids):
        with self._transaction():
            return self.document.history.replica_archive().legacy_ids(ids)

    def _committed_snapshot(self, doc):
        # An image-only external edit has no semantic revision change. Commit
        # it before exposing a synchronization version that might overwrite
        # its bytes. If an Agent owns the index, leave the worktree untouched.
        if self.document._account_replica and not self.document.account_ready():
            raise StaleReplica("Account is editing or saving")
        if not self.document.flush_native_history(doc, force=True):
            raise StaleReplica("Native Git history is pending")
        return snapshot_document(doc, self.document.validator, self.resource_path)

    def read(self):
        if self.document._account_replica and not self.document.account_ready():
            raise StaleReplica("Account is editing or saving")
        with self._transaction() as doc:
            return self._committed_snapshot(doc)

    def compare_and_swap(self, expected, snapshot, image):
        document = self.document
        validate(snapshot, document.validator)
        if document._account_replica and not document.account_ready():
            raise StaleReplica("Account is editing or saving")
        with self._transaction(True) as old:
            current = self._committed_snapshot(old)
            if token(current) != expected:
                raise StaleReplica("Document changed during synchronization")
            if current == snapshot:
                return
            state = copy.deepcopy(snapshot["state"])
            next_doc = copy.deepcopy(old)
            for space in ("thesis", "blocks"):
                prior = {n["id"]: n for n in old[space]}
                for node in state[space]:
                    if node["id"] in prior:
                        node["file"] = prior[node["id"]]["file"]
                        if "source" in prior[node["id"]]:
                            node["source"] = prior[node["id"]]["source"]
                    else:
                        from tex_snapshot import virtual_file
                        node["file"]=virtual_file(space,node["id"])
                next_doc[space] = state[space]
            if state["title"]:
                next_doc["title"] = state["title"]
            else:
                next_doc.pop("title", None)
            next_doc["trash"] = []
            next_doc["paragraphs"] = copy.deepcopy(snapshot["paragraphs"])
            updates = {}
            names = set(snapshot["images"])
            # The public worktree must not retain bytes excluded by the
            # trusted master. Unreferenced images remain in native history.
            if not self.incoming_public:
                names |= referenced_assets(state) & old["assets"].keys()
            for name in names:
                desired = snapshot["images"].get(name)
                existing = current["images"].get(name)
                if desired == existing:
                    continue
                target = document._tex.path("figures/" + name)
                if self.resource_path(target) != target:
                    raise ValueError("Invalid managed native image path")
                before = target.read_bytes() if target.is_file() else None
                if existing is not None and (before is None or hashlib.sha256(before).hexdigest() != existing):
                    raise StaleReplica("Native image changed during synchronization")
                if name in old["assets"] and self.resource_path(old["assets"][name]) != target:
                    raise StaleReplica("Local resource is outside synchronization roots")
                if desired is None:
                    if self.incoming_public:
                        continue
                    next_doc["assets"].pop(name, None)
                    updates[name] = (before, None)
                else:
                    after = image_bytes(image(desired), desired, name)
                    if self.incoming_public and existing is None and before is not None and before != after:
                        raise ValueError("Unreferenced local image identity collision: " + name)
                    next_doc["assets"][name] = str(target)
                    updates[name] = (before, after)
            validate_annotation_locations(next_doc)
            actor = {"id": "public-sync", "name": "Public synchronization"} if self.incoming_public else None
            with collaboration.as_actor(actor):
                collaboration.stamp_annotations(old, next_doc)
                check_document(next_doc, document.validator)
                try:
                    document.replace(document.local.raw, next_doc, asset_updates=updates)
                except RuntimeError as exc:
                    if "Project changed" in str(exc):
                        raise StaleReplica(str(exc)) from exc
                    raise
                document.record(next_doc, "Synchronize native source", "public-sync" if self.incoming_public else "replica-sync", background=True, force=True)
            if token(snapshot_document(next_doc, document.validator, self.resource_path)) != token(snapshot):
                raise RuntimeError("Native replica did not retain desired snapshot")


def document_endpoint(document, resource_dir, *, incoming_public=False):
    cls = NativeDocumentEndpoint if document._tex is not None else DocumentEndpoint
    return cls(document, resource_dir, incoming_public=incoming_public)
