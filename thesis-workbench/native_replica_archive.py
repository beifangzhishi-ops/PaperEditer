"""Imported portable history as immutable Git trees.

Each logical peer version maps to a receiver-created Git commit. Only the
bounded, validated portable projection and checked image bytes are encoded;
remote Git objects, arbitrary source files and machine paths are never used.
"""
import copy
import json
from pathlib import Path

import tex_snapshot
from document import OID
from tex_storage import ASSET_NAME, TEXT_NAME, RESOURCES, resource_records


PREFIX = "refs/pe-import/"
LEGACY = "legacy-projection.json"


class NativeArchive:
    def __init__(self, history):
        self.history = history

    def _has_refs(self):
        # Ordinary local-only histories should not gain a Git subprocess on
        # each item read merely because the shared archive feature exists.
        loose = self.history.path / "refs" / "pe-import"
        if loose.is_dir() and any(loose.iterdir()):
            return True
        packed = self.history.path / "packed-refs"
        return packed.is_file() and b" refs/pe-import/" in packed.read_bytes()

    def refs(self):
        if not self._has_refs():return {}
        raw = self.history.run("for-each-ref", "--format=%(refname)%00%(objectname)", PREFIX)
        result = {}
        for line in raw.decode("ascii").splitlines():
            ref, commit = line.split("\0")
            if ref.startswith(PREFIX) and OID.fullmatch(ref[len(PREFIX):]) and OID.fullmatch(commit):
                result[ref[len(PREFIX):]] = commit
        return result

    def contains(self, ids):
        return set(ids) & self.refs().keys() if ids else set()

    def resolve(self, ident):
        if not isinstance(ident, str) or not OID.fullmatch(ident):
            raise ValueError("Invalid imported version ID")
        if not self._has_refs():return None
        result = self.history.run("rev-parse", "--verify", "--quiet", PREFIX + ident, allowed=(0, 1)).decode("ascii").strip()
        if result and not OID.fullmatch(result):
            raise ValueError("Invalid imported Git commit")
        return result or None

    def snapshot(self, commit):
        tree=self.history._tree(commit)
        if LEGACY not in tree:return self.history._snapshot(commit)
        doc=json.loads(self.history.run("cat-file","blob",tree[LEGACY]))
        if doc.get("sources") or doc.get("uploadDirectory")!=".pe-local/uploads":
            raise ValueError("Invalid legacy archive metadata")
        for name,path in doc["assets"].items():
            if not ASSET_NAME.fullmatch(name) or path!="figures/"+name or path not in tree:
                raise ValueError("Invalid legacy archive image")
            doc["assets"][name]=str(self.history.storage.path(path))
        doc["uploadDirectory"]=str(self.history.root/".pe-local"/"uploads")
        return doc

    def legacy_ids(self, ids):
        refs=self.refs() if ids else {}
        return [ident for ident in ids if ident in refs and LEGACY in self.history._tree(refs[ident])]

    def read_many(self, ids):
        refs = self.refs() if ids else {}
        return {ident: self.snapshot(refs[ident]) for ident in ids if ident in refs}

    def tree(self, files):
        # Build the immutable tree in one in-process pass. This avoids a Git
        # subprocess for every section and figure during old-history import.
        from dulwich.repo import Repo
        from dulwich.objects import Blob
        from dulwich.index import commit_tree
        with Repo(str(self.history.root)) as repo:
            entries=[]
            for path,data in sorted(files.items()):
                if not (path==LEGACY or TEXT_NAME.fullmatch(path) or path.startswith("figures/") and ASSET_NAME.fullmatch(path[8:])) or any(part in ("", ".", "..") for part in path.split("/")):
                    raise ValueError("Invalid archive source path")
                blob=Blob.from_string(data)
                if blob.id not in repo.object_store:repo.object_store.add_object(blob)
                entries.append((path.encode("utf-8"),blob.id,0o100644))
            return commit_tree(repo.object_store,entries).decode("ascii")

    def put(self, documents, *, legacy=False):
        if self.history.read_only:
            raise ValueError("Read-only history archive")
        from replica_sync import image_bytes, project
        known = self.refs()
        for ident, original in documents.items():
            if not OID.fullmatch(ident):
                raise ValueError("Invalid imported version ID")
            if ident in known:
                continue
            portable = copy.deepcopy(original)
            images = {}
            for name, path in original["assets"].items():
                if not ASSET_NAME.fullmatch(name):
                    raise ValueError("Invalid archived image name")
                expected = original.get("assetHashes", {}).get(name)
                data = Path(path).read_bytes()
                if expected is None:
                    raise ValueError("Missing archived image fingerprint")
                images["figures/" + name] = image_bytes(data, expected, name)
            portable["assets"] = {name: "figures/" + name for name in original["assets"]}
            portable["uploadDirectory"] = ".pe-local/uploads"
            portable.pop("assetHashes", None)
            portable.pop("sourceHashes", None)
            portable.pop("remoteEdited", None)
            portable["sources"] = {}
            portable["importReport"] = {}
            portable["originalLabels"] = {}
            if legacy:
                # Original JSON-era history is evidence, never the active
                # document. Do not force old syntax through a new TeX codec.
                files={LEGACY:json.dumps(portable,ensure_ascii=False,sort_keys=True).encode("utf-8")}
            else:
                source, _ = tex_snapshot.encode_snapshot(portable, template="book")
                files = {name: body.encode("utf-8") for name, body in source.items()}
                files[RESOURCES] = resource_records(portable["assets"])
                files["refs.bib"] = b"\n"
                restored = self.history.storage.project_doc(files)
                if (project(restored) != project(original) or restored["paragraphs"] != original["paragraphs"]
                        or restored.get("annotationAuthors", {}) != original.get("annotationAuthors", {})
                        or set(restored["assets"]) != set(original["assets"])):
                    raise ValueError("Imported native history is not lossless")
            tree = self.tree({**files, **images})
            message = ("Import shared version " + ident + "\n").encode("ascii")
            commit = self.history.run("commit-tree", tree, data=message).decode("ascii").strip()
            self.history.run("update-ref", PREFIX + ident, commit, "0" * len(commit))
