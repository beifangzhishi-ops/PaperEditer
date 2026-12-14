"""Native PE source history for the isolated worker, using only in-process Git.

The public worker owns its worktree. Only managed source files and registered
figures are versioned; private metadata is never part of the Git tree.
"""
import os
import re
import uuid

from dulwich.index import Index, commit_tree, index_entry_from_stat
from dulwich.objects import Blob, Commit, Tree
from dulwich.object_store import iter_tree_contents
from dulwich.repo import Repo

import collaboration
from history_core import History
from document import revision
from replica_history import REF, dispatch, oid, commits
from tex_history import NativeHistory
from tex_storage import LOCAL, RESOURCE_VIEW
from workspace import replace_bytes


def tree_id(repo, value):
    obj = repo[oid(value)]
    if isinstance(obj, Commit):
        obj = repo[obj.tree]
    if not isinstance(obj, Tree):
        raise ValueError("Not a native source tree")
    return obj.id


def tree_files(repo, value):
    return {entry.path: (entry.mode, entry.sha)
            for entry in iter_tree_contents(repo.object_store, tree_id(repo, value))}


def source_blob(repo, spec):
    commit, sep, path = spec.partition(":")
    if not sep:
        obj = repo[oid(commit)]
    else:
        item = tree_files(repo, commit).get(path.encode("utf-8"))
        if item is None or item[0] not in (0o100644, 0o100755):
            raise ValueError("Unknown native source blob")
        obj = repo[item[1]]
    if not isinstance(obj, Blob):
        raise ValueError("Not a source blob")
    return obj


class IsolatedNativeHistory(NativeHistory):
    """Fixed native-source Git operations; no subprocess or arbitrary Git CLI."""
    def run(self, *args, data=None, bare=True, allowed=(0,), env=None):
        if self.read_only and args[0] not in ("rev-parse", "rev-list", "show", "cat-file", "for-each-ref", "log", "ls-tree", "symbolic-ref"):
            raise ValueError("Read-only history operation")
        if args == ("init", "--initial-branch=main", str(self.root)):
            with Repo.init(str(self.root), default_branch=REF):
                pass
            return b""
        with Repo(str(self.root)) as repo:
            if args == ("symbolic-ref", "--quiet", "HEAD"):
                ref = self.active_ref()
                return ref.encode("ascii") + b"\n" if ref else b""
            if args == ("rev-parse", "--is-bare-repository"):
                return b"false\n"
            if len(args) == 4 and args[:3] == ("ls-tree", "-r", "-z"):
                return b"".join(b"%06o blob %s\t%s\0" % (mode, sha, path)
                                for path, (mode, sha) in sorted(tree_files(repo, args[-1]).items()))
            if args[0] == "show" and len(args) == 2:
                return source_blob(repo, args[1]).data
            if args == ("cat-file", "--batch"):
                output = bytearray()
                for value in data.decode("ascii").splitlines():
                    obj = source_blob(repo, value)
                    output.extend(obj.id + b" blob " + str(len(obj.data)).encode("ascii") + b"\n" + obj.data + b"\n")
                return bytes(output)
            if len(args) == 3 and args[:2] == ("cat-file", "blob"):
                return source_blob(repo, args[2]).data
            if args[0] == "rev-parse" and args[-1].endswith("^{tree}"):
                return tree_id(repo, args[-1][:-7]) + b"\n"
            if args[0] == "rev-parse" and args[-1].endswith(":figures"):
                root = repo[tree_id(repo, args[-1][:-8])]
                try:
                    mode, value = root[b"figures"]
                except KeyError:
                    if 1 in allowed or 128 in allowed:
                        return b""
                    raise ValueError("No figures tree")
                if mode != 0o040000:
                    raise ValueError("Invalid figures tree")
                return value + b"\n"
            if args == ("for-each-ref", "--format=%(refname)%00%(objectname)", "refs/pe-import/"):
                return b"".join(ref + b"\0" + value + b"\n" for ref, value in sorted(repo.get_refs().items())
                                if re.fullmatch(rb"refs/pe-import/[0-9a-f]{40,64}", ref))
            if args == ("mktree", "-z"):
                tree = Tree()
                for row in data.split(b"\0"):
                    if not row:continue
                    match = re.fullmatch(rb"(100644|040000) (blob|tree) ([0-9a-f]{40})\t([^/\\\x00]+)", row)
                    if not match or match[4] in (b".", b".."):
                        raise ValueError("Invalid imported native tree entry")
                    mode, kind, sha, name = match.groups()
                    if (mode == b"100644" and kind == b"blob" and isinstance(repo[sha], Blob)):
                        tree.add(name, 0o100644, sha)
                    elif mode == b"040000" and kind == b"tree" and isinstance(repo[sha], Tree):
                        tree.add(name, 0o040000, sha)
                    else:raise ValueError("Invalid imported native tree object")
                repo.object_store.add_object(tree)
                return tree.id + b"\n"
            if len(args) == 4 and args[0] == "update-ref" and re.fullmatch(r"refs/pe-import/[0-9a-f]{40,64}", args[1]):
                if args[3] != "0" * 40 or not isinstance(repo[oid(args[2])], Commit):
                    raise ValueError("Only immutable archive references are permitted")
                if not repo.refs.add_if_new(args[1].encode("ascii"), oid(args[2])):
                    raise RuntimeError("Imported version already exists")
                return b""
            return dispatch(repo, args, data, env or self.env, allowed)

    def log_rows(self, head):
        # Public history is linear and has no external Git writers.
        return History.log_rows(self, head)

    def annotation_order(self, ids):
        # Track changes using the actual TeX blobs, not decoded old chapters.
        from replica_versions import Mirror
        if Mirror(self).path.is_file():return History.annotation_order(self,ids)
        head = self.head()
        cached = self._annotation_order_cache
        if cached is None or cached[0] != head:
            ranks = {}
            with Repo(str(self.root)) as repo:
                for rank, commit in enumerate(commits(repo, head)):
                    current = tree_files(repo, commit.id.decode("ascii"))
                    previous = tree_files(repo, commit.parents[0].decode("ascii")) if commit.parents else {}
                    for name in current.keys() | previous.keys():
                        if name.startswith((b"annotations/", b"metadata/note-")) and current.get(name) != previous.get(name):
                            ranks.setdefault(name.decode("utf-8"), rank)
            self._annotation_order_cache = cached = (head, ranks)
        import tex_document as tex
        ranks = cached[1]
        ordered = []
        for ident in set(ids):
            name = tex.annotation_path(ident)
            rank = min(ranks.get(name, float("inf")), ranks.get(name.replace("annotations/", "metadata/", 1), float("inf")))
            if rank != float("inf"):
                ordered.append((rank, ident))
        return {"ids": [ident for _, ident in sorted(ordered)], "indexing": False}

    def _files(self, doc, texts):
        result = {name: (self.storage.path(name), raw) for name, raw in texts.items() if name not in (LOCAL, RESOURCE_VIEW)}
        for name in doc["assets"]:
            path = self.storage.path("figures/" + name)
            result["figures/" + name] = (path, path.read_bytes())
        for name in (".gitignore", ".gitattributes"):
            path = self.root / name
            if path.resolve() != path:
                raise ValueError("Linked Git metadata")
            if path.is_file():
                result[name] = (path, path.read_bytes())
        return result

    def worktree_dirty(self):
        if self.git_operation() or (self.path / "index.lock").exists():
            return True
        doc, texts = self.storage.read()
        head = self.head()
        if not head:
            return True
        with Repo(str(self.root)) as repo:
            expected = tree_files(repo, head)
        actual = {name.encode("utf-8"): (0o100644, Blob.from_string(raw).id)
                  for name, (_, raw) in self._files(doc, texts).items()}
        return actual != expected

    def append(self, doc, message, source="editor", date=None):
        if self.read_only:
            raise ValueError("Read-only history operation")
        if self.git_operation() or self.active_ref() != REF.decode("ascii"):
            return self.defer("git-operation")
        lock = self.path / "index.lock"
        try:
            fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            return self.defer("index-locked")
        os.close(fd)
        temp = self.path / ("pe-index-" + uuid.uuid4().hex)
        try:
            previous = self.head()
            texts = self.storage.text_map()
            if not self.matches_projection(texts, doc):
                raise ValueError("History must match current TeX project")
            files = self._files(doc, texts)
            with Repo(str(self.root)) as repo:
                index = Index(str(temp), read=False)
                entries = []
                for name, (path, raw) in sorted(files.items()):
                    blob = Blob.from_string(raw)
                    repo.object_store.add_object(blob)
                    key = name.encode("utf-8")
                    entries.append((key, blob.id, 0o100644))
                    index[key] = index_entry_from_stat(path.stat(), blob.id, mode=0o100644)
                tree = commit_tree(repo.object_store, entries)
                index.write()
                if self._files(doc, self.storage.text_map()) != files:
                    raise ValueError("Native project changed during Git snapshot")
                if previous and tree_id(repo, previous) == tree:
                    result = previous
                else:
                    actor = collaboration.git_identity(self.env, local=source in ("external", "migration", "initial"))
                    if date:
                        actor.update(GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
                    msg = (str(message or "Save").replace("\x00", "")[:1000] + "\n\nPaperEditer-Source: " + source + "\nPaperEditer-Revision: " + revision(doc) + "\n").encode("utf-8")
                    args = ["commit-tree", tree.decode("ascii")] + (["-p", previous] if previous else [])
                    result = dispatch(repo, args, msg, actor, (0,)).decode("ascii").strip()
                    if LOCAL in texts:
                        replace_bytes(self._private(result), texts[LOCAL])
                    if self.active_ref() != REF.decode("ascii") or self.git_operation():
                        return self.defer("git-operation")
                    dispatch(repo, ["update-ref", self.ref, result, previous or "0" * 40], None, self.env, (0,))
            os.replace(temp, self.path / "index")
            self.pending_reason = None
            return result
        finally:
            temp.unlink(missing_ok=True)
            lock.unlink(missing_ok=True)
