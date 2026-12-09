"""Per-account PeTeX worktrees; recovery cases remain immutable evidence."""
import copy
import hashlib
from pathlib import Path

from collab_branches import Store, account_key, actor, now
from local_runtime import write_json
from tex_storage import TexStorage, ASSET_NAME
from workspace import replace_bytes


class NativeStore(Store):
    def document_path(self, key=None):
        return self.folder(key) / "project" / "main.tex"

    def history_path(self, key=None):
        return self.document_path(key).parent / ".git"

    def read_current(self, key=None):
        storage = TexStorage(self.document_path(key))
        storage.recover()
        return storage.project_doc(storage.ensure_portable(storage.text_map()))

    def history(self, key=None, *, read_only=False):
        from tex_history import native_history_class
        return native_history_class()(self.document_path(key), read_only=read_only)

    def archive_projection(self, doc, *, image=None):
        """Freeze image identities before a three-way merge or restore."""
        result = copy.deepcopy(doc)
        result.pop("assetHashes", None)
        for name, path in doc["assets"].items():
            if not ASSET_NAME.fullmatch(name):raise ValueError("Invalid recovery image name")
            data = image(name) if image else Path(path).read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            target = self.root / "native-resources" / (digest + Path(name).suffix.lower())
            target.parent.mkdir(parents=True, exist_ok=True)
            if not target.exists():replace_bytes(target, data)
            elif target.read_bytes() != data:raise ValueError("Recovery image digest collision")
            result["assets"][name] = str(target)
        return result

    def prepare_current(self, storage, old, proposed):
        """Apply a frozen projection to this worktree without touching another."""
        proposed = copy.deepcopy(proposed)
        proposed.pop("assetHashes", None)
        proposed["uploadDirectory"] = old["uploadDirectory"]
        updates = {}
        for name in old["assets"].keys() | proposed["assets"].keys():
            target = storage.path("figures/" + name)
            before = target.read_bytes() if target.is_file() else None
            after = Path(proposed["assets"][name]).read_bytes() if name in proposed["assets"] else None
            if name in proposed["assets"]:proposed["assets"][name] = str(target)
            if before != after:updates[name] = (before, after)
        return proposed, updates

    def activate(self, case, local, key=None, *, message="Original user submission", source="recovery"):
        key = account_key(actor()) if key is None else key
        if self.active(key):raise RuntimeError("Recovery branch already active")
        base = self.get_snapshot(case["revisions"]["base"], key)
        frozen = self.archive_projection(base)
        frozen_id = self.save_snapshot(frozen, key)
        entry = self.document_path(key)
        if not entry.exists():
            TexStorage.create(entry.parent, frozen, template="book")
        storage = TexStorage(entry)
        storage.recover()
        history = self.history(key)
        old, data = storage.read()
        baseline, updates = self.prepare_current(storage, old, frozen)
        if baseline != old or updates:
            data = storage.save(baseline, old, data, asset_updates=updates)
        if not history.append(baseline, "Recovery common baseline", "recovery-base"):
            raise RuntimeError("Cannot record recovery baseline")
        desired, updates = self.prepare_current(storage, baseline, local)
        storage.save(desired, baseline, data, asset_updates=updates)
        if not history.append(desired, message, source):raise RuntimeError("Cannot record personal submission")
        self.save_snapshot(desired, key)
        write_json(self.folder(key) / "head.json", dict(active=True, actor=actor(), base=case["revisions"]["base"], frozenBase=frozen_id, case=case["id"], time=now()))
        return desired
