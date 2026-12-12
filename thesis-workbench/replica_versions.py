"""Logical history shared by the master and its isolated replica.

Native Git commits are never rewritten. A published ordered manifest refers
to native commits or locally materialized portable snapshots; imported data
cannot name a filesystem path or a Git object to execute.
"""
import copy
import datetime
import hashlib
import json
import re
import sqlite3
import uuid
import zlib
from pathlib import Path

from local_runtime import write_json

OID = re.compile(r"[0-9a-f]{40,64}")
ACTOR = re.compile(r"(?:admin|public-sync|replica-sync|guest_[0-9a-f]{32}|[0-9a-f]{32})")
STAMP = re.compile(r"[0-9]{20}:[0-9a-f]{32}")
TAG = re.compile(r"(?:version|export)-[0-9a-f]{32}")
SYNTHETIC = {"public-sync", "replica-sync"}
BATCH = 16
MAX_BATCH = 32 * 1024 * 1024


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def digest(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def packed(value):
    import base64
    raw = encoded(value)
    if len(raw) > MAX_BATCH:
        raise ValueError("History batch too large")
    return base64.b64encode(zlib.compress(raw, 3)).decode("ascii")


def unpacked(value):
    import base64
    if not isinstance(value, str) or len(value) > MAX_BATCH * 2:
        raise ValueError("Invalid history batch")
    dec = zlib.decompressobj()
    raw = dec.decompress(base64.b64decode(value, validate=True), MAX_BATCH + 1)
    if len(raw) > MAX_BATCH or not dec.eof or dec.unused_data:
        raise ValueError("Invalid compressed history batch")
    return json.loads(raw)


def valid_text(value, limit, *, empty=False):
    return (isinstance(value, str) and (empty or bool(value.strip())) and len(value) <= limit
            and not any(ord(c) < 32 or ord(c) == 127 for c in value))


def checked_actor(value, *, public=False):
    if not isinstance(value, dict) or set(value) != {"id", "name"}:
        raise ValueError("Invalid history actor")
    ident, name = value["id"], value["name"]
    if not isinstance(ident, str) or not ACTOR.fullmatch(ident) or not valid_text(name, 200):
        raise ValueError("Invalid history actor")
    if public and ident in {"admin", "replica-sync", "public-sync"}:
        return {"id": "public-sync", "name": "Public synchronization"}
    return {"id": ident, "name": name}


def checked_tag(value, kind):
    if value is None and kind == "version":
        return None
    if (not isinstance(value, dict) or set(value) != {"id", "name"}
            or not isinstance(value["id"], str) or not TAG.fullmatch(value["id"])
            or not value["id"].startswith(kind + "-") or not valid_text(value["name"], 200)):
        raise ValueError("Invalid history tag")
    return value


def checked_entry(value, *, public=False):
    keys = {"id", "time", "message", "source", "author", "authorId", "tag", "exportTags", "tagStamp", "parent"}
    if not isinstance(value, dict) or set(value) != keys:
        raise ValueError("Invalid history entry")
    ident, parent = value["id"], value["parent"]
    if not isinstance(ident, str) or not OID.fullmatch(ident) or (parent is not None and (not isinstance(parent, str) or not OID.fullmatch(parent))):
        raise ValueError("Invalid history version ID")
    stamp = value["time"]
    if not isinstance(stamp, str) or len(stamp) > 40 or datetime.datetime.fromisoformat(stamp).tzinfo is None:
        raise ValueError("Invalid history time")
    if not valid_text(value["message"], 2000, empty=True) or not valid_text(value["source"], 80, empty=True):
        raise ValueError("Invalid history description")
    actor = checked_actor({"id": value["authorId"], "name": value["author"]}, public=public)
    tag_stamp = value["tagStamp"]
    if not isinstance(tag_stamp, str) or (tag_stamp and not STAMP.fullmatch(tag_stamp)):
        raise ValueError("Invalid history tag version")
    exports = value["exportTags"]
    if not isinstance(exports, list) or len(exports) > 1000:
        raise ValueError("Invalid history export tags")
    return {**value, "author": actor["name"], "authorId": actor["id"],
            "tag": checked_tag(value["tag"], "version"),
            "exportTags": [checked_tag(t, "export") for t in exports]}


def checked_entries(values, *, public=False):
    if not isinstance(values, list) or len(values) > 100000:
        raise ValueError("Invalid history manifest")
    result = [checked_entry(v, public=public) for v in values]
    if len({v["id"] for v in result}) != len(result):
        raise ValueError("Duplicate history version")
    return result


class Archive:
    """Deduplicate unchanged sections, paragraph indexes and resource maps.

    Thousands of versions of a long thesis need not duplicate every body.
    Only the receiving endpoint writes its own trusted database.
    """
    def __init__(self, path):
        self.path = path / "paperediter-mirror.sqlite3"

    def connect(self, create=False):
        if not create and not self.path.is_file():
            return None
        db = sqlite3.connect(self.path, timeout=30)
        if create:
            db.execute("CREATE TABLE IF NOT EXISTS chunks (id TEXT PRIMARY KEY, data BLOB NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY, data BLOB NOT NULL)")
        return db

    def contains(self, ids):
        db = self.connect()
        if db is None:
            return set()
        try:
            found = set()
            ids = list(ids)
            for i in range(0, len(ids), 500):
                part = ids[i:i+500]
                if part:
                    found.update(row[0] for row in db.execute("SELECT id FROM versions WHERE id IN (" + ",".join("?" for _ in part) + ")", part))
            return found
        finally:
            db.close()

    def put(self, documents):
        db = self.connect(True)
        try:
            with db:
                chunks = {}
                manifests = []
                def chunk(value):
                    raw = encoded(value)
                    key = hashlib.sha256(raw).hexdigest()
                    chunks.setdefault(key, raw)
                    return key
                for ident, doc in documents.items():
                    if not OID.fullmatch(ident):
                        raise ValueError("Invalid history version ID")
                    data = dict(doc)
                    for field in ("thesis", "blocks"):
                        data[field] = [chunk(n) for n in doc[field]]
                    data["paragraphs"] = {k: chunk(v) for k, v in doc["paragraphs"].items()}
                    for field in ("assets", "assetHashes", "annotationAuthors", "originalLabels", "importReport", "sources", "trash"):
                        if field in doc:
                            data[field] = chunk(doc[field])
                    manifests.append((ident, zlib.compress(encoded(data), 3)))
                # Avoid compressing all already stored chunks on each page.
                keys = list(chunks)
                known = set()
                for i in range(0, len(keys), 500):
                    part = keys[i:i+500]
                    if part:
                        known.update(r[0] for r in db.execute("SELECT id FROM chunks WHERE id IN (" + ",".join("?" for _ in part) + ")", part))
                db.executemany("INSERT OR IGNORE INTO chunks VALUES (?,?)", ((k,zlib.compress(v,3)) for k,v in chunks.items() if k not in known))
                db.executemany("INSERT OR IGNORE INTO versions VALUES (?,?)", manifests)
        finally:
            db.close()

    def read_many(self, ids):
        db = self.connect()
        if db is None:
            return {}
        try:
            result, cache = {}, {}
            def chunk(key):
                if key not in cache:
                    row = db.execute("SELECT data FROM chunks WHERE id=?", (key,)).fetchone()
                    if row is None:
                        raise ValueError("Missing mirrored history chunk")
                    cache[key] = json.loads(zlib.decompress(row[0]))
                return copy.deepcopy(cache[key])
            for ident in ids:
                row = db.execute("SELECT data FROM versions WHERE id=?", (ident,)).fetchone()
                if row is None:
                    continue
                doc = json.loads(zlib.decompress(row[0]))
                for field in ("thesis", "blocks"):
                    doc[field] = [chunk(k) for k in doc[field]]
                doc["paragraphs"] = {k: chunk(v) for k,v in doc["paragraphs"].items()}
                for field in ("assets", "assetHashes", "annotationAuthors", "originalLabels", "importReport", "sources", "trash"):
                    if field in doc:
                        doc[field] = chunk(doc[field])
                result[ident] = doc
            return result
        finally:
            db.close()


class Mirror:
    def __init__(self, history):
        self.history = history
        self.path = history.path / "paperediter-mirror.json"
        self.archive = history.replica_archive() if hasattr(history, "replica_archive") else Archive(history.path)
        self.start_path = history.path / 'paperediter-shared-start.json'

    def mark_start(self):
        """Record the first shared version before provisioning the replica."""
        if not self.start_path.exists():
            write_json(self.start_path, {'id':self.entry_id(self.history.head())})

    def shared_entries(self, entries, public_entries):
        """Keep private history intact; expose only the permanent shared suffix."""
        if not entries:return []
        if not self.start_path.exists():
            # Upgrade an existing replica: preserve published versions and
            # already imported public edits, not an unfinished private backfill.
            known={e['id'] for e in public_entries}
            start=next((e['id'] for e in entries if e['id'] in known),entries[-1]['id'])
            write_json(self.start_path,{'id':start})
        start=json.loads(self.start_path.read_bytes())['id']
        pos=next((i for i,e in enumerate(entries) if e['id']==start),None)
        if pos is None:raise ValueError('Shared history start is missing')
        result=copy.deepcopy(entries[pos:])
        result[0]['parent']=None
        return result

    def manifest(self):
        return json.loads(self.path.read_bytes()) if self.path.is_file() else {"through": None, "entries": []}

    def native_entries(self, through=None):
        import collaboration
        h = self.history
        rows = h.log_rows(h.head())
        if through:
            # The published manifest already covers the entire reachable log.
            if rows and rows[0][0] == through:
                return []
            if not any(r[0] == through for r in rows):
                raise ValueError("Native history changed; refusing to discard versions")
            old=set(h.run("rev-list",through).decode().splitlines())
            rows=[r for r in rows if r[0] not in old]
        if not rows:
            return []
        tags, exports = h.native_tags(), h.native_export_tags()
        entries = []
        parent = through
        for ident, time, message, author, email, source in reversed(rows):
            actor = {"id": email.split("@")[0], "name": author} if email.endswith("@paperediter.local") else collaboration.administrator()
            # Old native history may contain a legacy local author. Preserve
            # the displayed name while assigning a non-privileged origin ID.
            if not ACTOR.fullmatch(actor["id"]):
                actor = {"id": hashlib.sha256(actor["id"].encode()).hexdigest()[:32], "name": actor["name"]}
            entries.append(checked_entry({"id": ident, "time": time, "message": message[:2000], "source": source.strip(),
                            "author": actor["name"], "authorId": actor["id"], "tag": tags.get(ident),
                            "exportTags": exports.get(ident, []), "tagStamp": "", "parent": parent}))
            parent = ident
        return entries

    def catalog(self):
        manifest = self.manifest()
        head = self.history.head()
        pending = self.native_entries(manifest["through"])
        # Include the native tail and metadata in the compare-and-swap stamp.
        return {"stamp": digest([manifest, head, pending]), "head": head,
                "entries": manifest["entries"], "pending": pending}

    def visible(self):
        manifest = self.manifest()
        entries = manifest["entries"]
        pending = self.native_entries(manifest["through"])
        if self.path.is_file():
            known = {e["id"] for e in entries}
            pending = [e for e in pending if e["id"] not in known and e["source"] not in SYNTHETIC]
        return entries + pending

    def missing(self, ids):
        if not isinstance(ids, list) or len(ids) > 100000 or any(not isinstance(i,str) or not OID.fullmatch(i) for i in ids):
            raise ValueError("Invalid history ID list")
        native = {row[0] for row in self.history.log_rows(self.history.head())}
        absent = set(ids) - native
        present = self.archive.contains(absent)
        return [i for i in ids if i in absent and i not in present]

    def publish(self, expected, entries):
        from replica_sync import StaleReplica
        current = self.catalog()
        if expected != current["stamp"]:
            raise StaleReplica("History changed during synchronization")
        entries = checked_entries(entries)
        if self.missing([e["id"] for e in entries]):
            raise ValueError("History is missing snapshots")
        value = {"through": current["head"], "entries": entries}
        if value != self.manifest() or not self.path.is_file():
            before=[e['id'] for e in self.visible()]
            write_json(self.path, value)
            self.history.invalidate_mirror_index(before,[e['id'] for e in entries])

    def entry_id(self, ident):
        manifest = self.manifest()
        if self.path.is_file() and ident == manifest["through"] and manifest["entries"]:
            if not any(e["id"] == ident for e in manifest["entries"]):
                return manifest["entries"][-1]["id"]
        return ident

    def update_tag(self, ident, name=None, clear=False, export=False):
        ident = self.entry_id(ident)
        manifest = self.manifest()
        entry = next((e for e in manifest["entries"] if e["id"] == ident), None)
        if entry is None:
            return False, None
        if export:
            label = "导出文档包 · " + name
            tag = checked_tag({"id": "export-" + uuid.uuid4().hex, "name": label}, "export")
            entry["exportTags"].append(tag)
        else:
            old = entry["tag"]
            if name is None and old and not clear:
                return True, old
            if clear:
                tag = None
            else:
                label = str(name or datetime.datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")).strip()
                tag = checked_tag({"id": old["id"] if old else "version-" + uuid.uuid4().hex, "name": label}, "version")
            entry["tag"] = tag
            entry["tagStamp"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d%H%M%S%f") + ":" + uuid.uuid4().hex
        write_json(self.path, manifest)
        return True, tag


def merge_metadata(local, public):
    # Only tag metadata can be edited on a known version. Its origin,
    # author, parent and timestamp are immutable on the trusted master.
    if public is None:
        return local
    result = copy.deepcopy(local)
    if public["tagStamp"] > local["tagStamp"]:
        result["tag"], result["tagStamp"] = public["tag"], public["tagStamp"]
    result["exportTags"] = list({v["id"]:v for v in public["exportTags"] + local["exportTags"]}.values())
    return result


def synchronize(local, remote, base, *, trusted=False):
    """Reconcile histories after content CAS, then publish one master order.

    The public initial backfill is bounded per pass; pending public edits
    are imported before its native cursor can advance. A failed publication
    leaves both native histories intact and is retried idempotently.
    """
    from replica_sync import StaleReplica, token
    a, b = local.history_catalog(), remote.history_catalog()
    existing = checked_entries(a["entries"])
    remote_base = checked_entries(b["entries"])
    if existing and not a['pending'] and not b['pending']:
        shared=existing if trusted else local.history_shared_entries(existing,remote_base)
        if shared == remote_base:
            return {'done':True,'incoming':0,'remaining':0,'total':len(shared)}
    remote_pending = checked_entries(b["pending"], public=not trusted)
    remote_meta = {e["id"]: e for e in remote_base + remote_pending}
    known = {e["id"] for e in existing}
    local_pending = checked_entries(a["pending"])
    local_ids = known | {e["id"] for e in local_pending}
    incoming = [checked_entry(e,public=not trusted) for e in remote_meta.values() if e["id"] not in local_ids and (trusted or e["source"] not in SYNTHETIC | {"initial", "migration", "external"})]
    need = local.history_missing([e["id"] for e in incoming])
    if need:
        ids = need[:BATCH]
        legacy=remote.history_legacy_ids(ids) if trusted and hasattr(remote,"history_legacy_ids") else []
        native=[i for i in ids if i not in legacy]
        if legacy:local.history_put(remote.history_get(legacy),remote.history_image,legacy=True)
        if native:local.history_put(remote.history_get(native),remote.history_image)
        if len(need) > BATCH:
            return {"done": False, "incoming": len(need)-len(ids), "remaining": None}
    entries = [merge_metadata(e, remote_meta.get(e["id"])) for e in existing]
    # Keep the pre-existing native history; newly generated sync-only commits
    # are omitted unless they represent a genuinely new merged state.
    entries += [e for e in local_pending if e["id"] not in known and (not existing or e["source"] not in SYNTHETIC)]
    entries += incoming
    if not entries:
        raise ValueError("History has no initial version")
    # A remote version may be based on a different parent. Preserve that
    # original snapshot and add the actual merged state as the final version.
    last = entries[-1]["id"]
    # If the canonical tail has not changed and no native save has occurred,
    # the previous successful publication already checked its current state.
    last_matches = bool(existing and not local_pending and not incoming)
    if not last_matches:
        last_data = local.history_get([last])[0]["snapshot"]
        last_matches = token(last_data) == token(base)
    if not last_matches:
        head = a["head"]
        row = next((e for e in reversed(local_pending) if e["id"] == head), None)
        if row is None:
            row = next((e for e in reversed(entries) if e["id"] == head), None)
        if row is None or head in {e["id"] for e in entries}:
            # The master head can already be in the common list (e.g. a
            # conflict was resolved entirely in favor of the master).
            merge_id = digest(["merge", last, head, token(base)])[:40]
            value = local.history_get([head])[0]
            value["id"] = merge_id
            local.history_put([value], local.history_image)
            row = {"id": merge_id, "time": (row or entries[-1])["time"], "message": "Merge shared history", "source": "public-sync", "author": "Synchronization", "authorId": "public-sync", "tag": None, "exportTags": [], "tagStamp": "", "parent": last}
        else:
            row = {**row, "parent": last}
        entries.append(row)
    # Do not advance either history cursor past a racing document edit.
    if (local_pending or remote_pending) and (token(local.read()) != token(base) or token(remote.read()) != token(base)):
        raise StaleReplica("Document changed during history synchronization")
    local.history_publish(a["stamp"], entries)
    entries=entries if trusted else local.history_shared_entries(entries,remote_base+remote_pending)
    ids = [e["id"] for e in entries]
    missing = remote.history_missing(ids)
    if missing:
        batch = missing[:BATCH]
        legacy=local.history_legacy_ids(batch) if hasattr(local,"history_legacy_ids") else []
        native=[i for i in batch if i not in legacy]
        if legacy:remote.history_put(local.history_get(legacy),local.history_image,legacy=True)
        if native:remote.history_put(local.history_get(native),local.history_image)
        if len(missing) > BATCH:
            return {"done": False, "incoming": 0, "remaining": len(missing)-len(batch), "total": len(ids)}
    remote.history_publish(b["stamp"], entries)
    return {"done": True, "incoming": 0, "remaining": 0, "total": len(ids)}
