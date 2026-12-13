"""Git history indexing and tag queries, independent of source persistence."""
import datetime
import hashlib
from itertools import pairwise
import json
import os
import re
import subprocess
import threading
import time
import uuid

import collaboration
from workspace import json_bytes, replace_bytes
SPACES = ("thesis", "blocks")

OID = re.compile(r"[0-9a-f]{40,64}")
TAG = re.compile(r"[0-9a-f]{32}")

def _object_value(*args):
    from document import object_value
    return object_value(*args)

def _revision(value):
    from document import revision
    return revision(value)

class History:
    """Shared project Git history queries, indexes, and tags."""
    ref = "refs/heads/main"

    def __init__(self, path, *, read_only=False, native_project):
        self.path = path
        self.read_only = read_only
        self._log_head = None
        self._log_rows = []
        self._object_histories = {}
        self._list_lock = threading.Lock()
        self._node_history_changes = None
        self._node_history_tip = None
        self._node_history_values = None
        self._node_index_error = None
        self._node_index_scanned_head = None
        self._node_snapshot_errors = {}
        self.env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                        GIT_AUTHOR_NAME="PaperEditer", GIT_AUTHOR_EMAIL="paperediter@localhost",
                        GIT_COMMITTER_NAME="PaperEditer", GIT_COMMITTER_EMAIL="paperediter@localhost",
                        GIT_TERMINAL_PROMPT="0")
        # Native projects and the Agent use the same Git configuration.
        self.env.pop("GIT_CONFIG_NOSYSTEM",None)
        self.env.pop("GIT_CONFIG_GLOBAL",None)
        if read_only:
            self.env['GIT_OPTIONAL_LOCKS'] = '0'
            if not path.is_dir():
                raise FileNotFoundError('Document history repository is missing')
        elif not path.exists():
            self.run("init","--initial-branch=main",str(native_project),bare=False)
        if self.run("rev-parse", "--is-bare-repository").strip() != b"false":
            raise ValueError("Unexpected history repository type")

    def run(self, *args, data=None, bare=True, allowed=(0,), env=None):
        if self.read_only and args[0] not in ('rev-parse', 'remote', 'rev-list', 'show', 'cat-file', 'for-each-ref', 'log', 'ls-tree', 'diff', 'symbolic-ref'):
            raise ValueError('Read-only history operation')
        import document
        if document.ISOLATED_HISTORY:
            from replica_history import run
            return run(self.path, args, data, env or self.env, allowed)
        cmd = [document.git_executable() if self.read_only else document.ensure_git(), "-c", "core.longpaths=true", "-c", "core.hooksPath=" + os.devnull, "-c", "gc.auto=0",
               "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false"]
        if bare:
            cmd += ["--git-dir=" + str(self.path)]
        p = subprocess.run(cmd + list(args), input=data, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, env=env or self.env, timeout=300 if "fast-import" in args else 60,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if p.returncode not in allowed:
            raise RuntimeError("Git history: " + p.stderr.decode("utf-8", "replace").strip())
        return p.stdout

    def head(self):
        # This repository uses the standard files backend. Reading the ref
        # avoids spawning Git during every idle browser poll.
        loose = self.path / self.ref
        if loose.is_file():
            value = loose.read_text(encoding="ascii").strip()
            if OID.fullmatch(value):
                return value
        packed = self.path / "packed-refs"
        if packed.is_file():
            for line in packed.read_text(encoding="ascii").splitlines():
                if line.endswith(" " + self.ref):
                    value = line.split(" ", 1)[0]
                    if OID.fullmatch(value):
                        return value
        return self.run("rev-parse", "--verify", "--quiet", self.ref, allowed=(0, 1)).decode().strip()

    def versions(self, ids):
        from replica_versions import Mirror
        imported = Mirror(self).archive.read_many(ids)
        native = [oid for oid in ids if oid not in imported]
        values = iter(self.native_versions(native))
        for oid in ids:
            yield imported[oid] if oid in imported else next(values)

    def find_revision_commit(self, expected):
        if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
            return None, None
        oid = self.run("log", "-1", "--format=%H", "--grep=^PaperEditer-Revision: " + expected + "$", self.ref).decode().strip()
        if oid:
            doc = self.current(oid)
            if _revision(doc) == expected:
                return oid, doc
        return None, None

    def find_revision(self, expected):
        return self.find_revision_commit(expected)[1]

    def native_tags(self):
        result = {}
        raw = self.run("for-each-ref", "--format=%(refname:short)%00%(objectname)%00%(*objectname)%00%(contents:subject)", "refs/tags")
        for line in raw.decode("utf-8").splitlines():
            name, obj, peeled, label = line.split("\0", 3)
            if name.startswith("version-") and TAG.fullmatch(name[8:]) and peeled:
                result[peeled] = {"id": name, "name": label}
        return result

    def tags(self):
        from replica_versions import Mirror
        result = self.native_tags()
        for e in Mirror(self).manifest()['entries']:
            if e['tag'] is None:result.pop(e['id'],None)
            else:result[e['id']]=e['tag']
        return result

    def tag(self, oid, name=None, clear=False):
        from replica_versions import Mirror
        mirror=Mirror(self)
        oid=mirror.entry_id(oid)
        self.item(oid)
        handled, value=mirror.update_tag(oid,name,clear)
        if handled:return value
        old = self.tags().get(oid)
        if clear:
            if old:
                self.run("tag", "-d", old["id"])
            return None
        if name is None and old:
            return old
        name = str(name or datetime.datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")).strip()
        if not name or len(name) > 200 or any(c in name for c in "\r\n\x00"):
            raise ValueError("Version name must be 1–200 characters on one line")
        key = old["id"] if old else "version-" + uuid.uuid4().hex
        self.run("tag", "-a", "-f", key, oid, "-F", "-", data=name.encode("utf-8"),env=collaboration.git_identity(self.env))
        return {"id": key, "name": name}

    def export_tag(self, oid, timestamp):
        from replica_versions import Mirror
        mirror=Mirror(self)
        oid=mirror.entry_id(oid)
        self.item(oid)
        handled,_=mirror.update_tag(oid,timestamp,export=True)
        if handled:return
        key = "export-" + uuid.uuid4().hex
        label = "\u5bfc\u51fa\u6587\u6863\u5305 \u00b7 " + timestamp
        self.run("tag", "-a", key, oid, "-F", "-", data=label.encode("utf-8"),env=collaboration.git_identity(self.env))

    def native_export_tags(self):
        result = {}
        raw = self.run("for-each-ref", "--format=%(refname:short)%00%(*objectname)%00%(contents:subject)", "refs/tags/export-*")
        for line in raw.decode("utf-8").splitlines():
            name, oid, label = line.split("\0", 2)
            if oid:
                result.setdefault(oid, []).append({"id": name, "name": label})
        return result

    def export_tags(self):
        from replica_versions import Mirror
        result=self.native_export_tags()
        for e in Mirror(self).manifest()['entries']:
            result[e['id']]=e['exportTags']
        return result

    def invalidate_mirror_index(self, before, after):
        if before==after:return
        with self._list_lock:
            old_parents={oid:before[i-1] if i else None for i,oid in enumerate(before)}
            new_parents={oid:after[i-1] if i else None for i,oid in enumerate(after)}
            self._invalidate_node_comparisons(old_parents, new_parents)

    def _invalidate_node_comparisons(self, before, after):
        changes = self.load_node_index()
        for oid in list(changes):
            if oid not in after or oid not in before or after[oid] != before[oid]:
                del changes[oid]
        for oid in self._node_snapshot_errors.keys() - after.keys():
            del self._node_snapshot_errors[oid]
        self._node_history_tip = self._node_history_values = self._node_index_scanned_head = None
        self._node_index_error = None
        self._object_histories.clear()
        self._save_node_index(invalidated=True)

    def visible_rows(self):
        from replica_versions import Mirror
        mirror=Mirror(self)
        if not mirror.path.is_file():return self.log_rows(self.head())
        return [(e['id'],e['time'],e['message'],e['author'],e['authorId']+'@paperediter.local',e['source']) for e in reversed(mirror.visible())]

    def log_rows(self, head):
        if self._log_head != head:
            raw = self.run("log", "--format=%H%x00%aI%x00%s%x00%an%x00%ae%x00%(trailers:key=PaperEditer-Source,valueonly,separator=%x20)%x1e", head)
            rows = [tuple(entry.strip("\r\n").split("\0", 5)) for entry in raw.decode("utf-8").split("\x1e") if entry.strip("\r\n")]
            self._log_head, self._log_rows = head, rows
        return self._log_rows

    def object_history(self, rows, head, object_id):
        # Git commits are immutable. Continue from the last indexed commit
        # rather than decoding the same document snapshots on every page.
        cached = self._object_histories.pop(object_id, None)
        previous, filtered = None, set()
        pending = rows
        if cached:
            old_head, old_value, old_filtered = cached
            boundary = next((i for i, row in enumerate(rows) if row[0] == old_head), None)
            if boundary is not None:
                previous, filtered, pending = old_value, old_filtered.copy(), rows[:boundary]
        chronological = list(reversed(pending))
        for start in range(0, len(chronological), 32):
            batch = chronological[start:start + 32]
            for row, doc in zip(batch, self.versions([r[0] for r in batch])):
                value = _object_value(doc, object_id)
                if value != previous:
                    filtered.add(row[0])
                previous = value
        self._object_histories[object_id] = (head, previous, filtered)
        while len(self._object_histories) > 8:
            del self._object_histories[next(iter(self._object_histories))]
        return [row for row in rows if row[0] in filtered]

    @property
    def node_index_path(self):
        return self.path / 'paperediter-node-index.json'

    def load_node_index(self):
        if self._node_history_changes is not None:
            return self._node_history_changes
        try:
            wrapper = json.loads(self.node_index_path.read_bytes())
            changes = wrapper['changes']
            digest = hashlib.sha256(json_bytes(changes)).hexdigest()
            if wrapper['version'] != 1 or wrapper['sha256'] != digest or not isinstance(changes, dict):
                raise ValueError('Invalid history index')
            if not all(OID.fullmatch(key) and isinstance(value, list) and all(isinstance(i, str) for i in value)
                       for key, value in changes.items()):
                raise ValueError('Invalid history index entries')
        except (OSError, ValueError, KeyError, TypeError):
            changes = {}
        self._node_history_changes = changes
        return changes

    def _save_node_index(self, *, invalidated=False):
        if self.read_only:
            return
        changes = self._node_history_changes
        try:
            replace_bytes(self.node_index_path, json_bytes({'version': 1, 'changes': changes,
                          'sha256': hashlib.sha256(json_bytes(changes)).hexdigest()}))
        except OSError:
            if invalidated:
                self.node_index_path.unlink(missing_ok=True)

    @staticmethod
    def node_values(doc):
        return {node['id']: (space, {k: v for k, v in node.items() if space != 'blocks' or k != 'title'})
                for space in SPACES for node in doc[space]}

    def _node_snapshots(self, ids):
        return self.versions(ids)

    def index_node_batch(self, rows, batch_size=16):
        # A comparison needs both adjacent visible snapshots. A failed
        # snapshot blocks its two comparisons, never the rest of the chain.
        changes = self.load_node_index()
        errors = self._node_snapshot_errors
        def pending(i):
            oid = rows[i][0]
            return (oid not in changes and oid not in errors
                    and (i + 1 == len(rows) or rows[i+1][0] not in errors))
        start = next((i for i in range(len(rows)) if pending(i)), len(rows))
        if start == len(rows):
            return False
        end = start
        while end < min(start + batch_size, len(rows)) and pending(end):
            end += 1
        ids = [row[0] for row in rows[start:min(end + 1, len(rows))]]
        boundary = end < len(rows) and ids[-1] == self._node_history_tip
        def values():
            # Capture the previous tip before publishing the new one.
            cached = self._node_history_values
            needed = ids[:-1] if boundary else ids
            for oid, doc in zip(needed, self._node_snapshots(needed), strict=True):
                value = self.node_values(doc) if doc is not None else None
                if start == 0 and oid == ids[0] and value is not None:
                    self._node_history_tip, self._node_history_values = oid, value
                yield value
            if boundary:
                yield cached
            elif end == len(rows):
                yield {}

        count = len(changes)
        try:
            for oid, (current, previous) in zip(ids[:end-start], pairwise(values()), strict=True):
                if current is not None and previous is not None:
                    changes[oid] = sorted(key for key in current.keys() | previous.keys()
                                          if current.get(key) != previous.get(key))
        finally:
            # Even an interrupted Git read must not discard completed pairs.
            if len(changes) != count:
                reachable = {row[0] for row in rows}
                for oid in changes.keys() - reachable:
                    del changes[oid]
                self._save_node_index()
        return any(pending(i) for i in range(end, len(rows)))

    def warm_history(self):
        # The service calls this outside the document and global locks.
        # A busy history reader takes priority over background work.
        if not self._list_lock.acquire(blocking=False):
            return True
        try:
            rows = self.visible_rows()
            head = rows[0][0] if rows else None
            self._node_index_error = None
            if head == self._node_index_scanned_head:
                return False
            failures = len(self._node_snapshot_errors)
            more = self.index_node_batch(rows)
            if not more:
                self._node_index_scanned_head = head
        except Exception as exc:
            self._node_index_error = str(exc)
            raise
        else:
            # Report new gaps once to the worker without marking the whole
            # index unavailable or scheduling another read of those commits.
            if len(self._node_snapshot_errors) > failures:
                raise ValueError(next(reversed(self._node_snapshot_errors.values())))
            return more
        finally:
            self._list_lock.release()

    def _check_node_gap(self, rows, pos):
        for oid, *_ in rows[pos:pos+2]:
            if oid in self._node_snapshot_errors:
                raise ValueError(self._node_snapshot_errors[oid])

    def node_history(self, rows, object_id, partial=False):
        changes = self.load_node_index()
        if partial and self._node_index_error:
            raise RuntimeError(self._node_index_error)
        if not partial:
            while self.index_node_batch(rows):
                pass
        prefix = next((i for i, row in enumerate(rows) if row[0] not in changes), len(rows))
        self._check_node_gap(rows, prefix)
        return [row for row in rows[:prefix] if object_id in changes[row[0]]], prefix < len(rows)

    def annotation_order(self, ids):
        """Latest recorded change first, using the shared newest-first index."""
        with self._list_lock:
            rows = self.visible_rows()
            changes = self.load_node_index()
            if self._node_index_error:
                raise RuntimeError(self._node_index_error)
            remaining = set(ids)
            order = []
            for i, (oid, *_) in enumerate(rows):
                if not remaining:
                    break
                if oid not in changes:
                    self._check_node_gap(rows, i)
                    return {'ids': order, 'indexing': True}
                found = remaining.intersection(changes[oid])
                order.extend(sorted(found))
                remaining.difference_update(found)
            return {'ids': order, 'indexing': False}

    def list(self, offset=0, limit=100, object_id=None, node_scope=False, partial=False, list_head=None):
        with self._list_lock:
            return self._list(offset, limit, object_id, node_scope, partial, list_head)

    def _list(self, offset, limit, object_id, node_scope, partial, list_head):
        rows = self.visible_rows()
        head = rows[0][0] if rows else None
        if partial and list_head and list_head != head:
            boundary = next((i for i, row in enumerate(rows) if row[0] == list_head), None)
            if boundary is None:
                raise ValueError('History changed; reopen the history list')
            head, rows = list_head, rows[boundary:]
        indexing = False
        if object_id:
            if node_scope or any(object_id in ids for ids in self.load_node_index().values()):
                rows, indexing = self.node_history(rows, object_id, partial)
            else:
                rows = self.object_history(rows, head, object_id)
        tags = self.tags()
        exports = self.export_tags()
        items = []
        admin = None
        for oid, date, message, author, email, source in rows[offset:offset + limit]:
            if email.endswith('@paperediter.local'):
                actor = {'id':email.split('@')[0], 'name':author}
            else:
                if admin is None:
                    admin = collaboration.administrator()
                actor = admin
            items.append(dict(id=oid, time=date, message=message, source=source.strip(), author=actor['name'], authorId=actor['id'], tag=tags.get(oid), exportTags=exports.get(oid, [])))
        result = {"items": items, "more": offset + limit < len(rows), "total": len(rows)}
        if partial:
            result.update(indexing=indexing, head=head)
        return result
