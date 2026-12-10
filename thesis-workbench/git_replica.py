"""Native Git synchronization of independently saved, trusted local replicas.

Only committed versions cross the boundary. The main worktree is never staged
or committed by this coordinator. Public transport must use validated portable
data rather than this local Git object transport.
"""
from contextlib import nullcontext
from dataclasses import dataclass
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time


class GitFailure(RuntimeError):
    pass


@dataclass(frozen=True)
class Version:
    ref: str
    commit: str


class Repository:
    def __init__(self, root, git="git"):
        self.root = Path(root).resolve()
        self.git = str(git)
        self.env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
        self.env.update(GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0",
                        GIT_AUTHOR_NAME="PaperEditer synchronization",
                        GIT_AUTHOR_EMAIL="sync@paperediter.local",
                        GIT_COMMITTER_NAME="PaperEditer synchronization",
                        GIT_COMMITTER_EMAIL="sync@paperediter.local")

    def command(self, *args, allowed=(0,), data=None, env=None):
        result = subprocess.run(
            [self.git, "-c", "core.longpaths=true", "-c", "core.hooksPath=" + os.devnull,
             "-c", "gc.auto=0", "-c", "commit.gpgSign=false",
             "-c", "protocol.file.allow=always", "-C", str(self.root), *map(str, args)],
            input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=self.env if env is None else env, timeout=120,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if result.returncode not in allowed:
            raise GitFailure(result.stderr.decode("utf-8", "replace").strip()
                             or result.stdout.decode("utf-8", "replace").strip())
        return result

    def output(self, *args):
        return self.command(*args).stdout.decode("utf-8").strip()

    def version(self):
        ref = self.output("symbolic-ref", "HEAD")
        if not ref.startswith("refs/heads/"):
            raise GitFailure("Expected checked-out branch")
        return Version(ref, self.output("rev-parse", ref))

    def clean(self):
        git_dir = self.root / ".git"
        if not git_dir.is_dir():
            git_dir = Path(self.output("rev-parse", "--absolute-git-dir"))
        if any((git_dir / name).exists() for name in
               ("index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD",
                "rebase-merge", "rebase-apply", "sequencer", "BISECT_START")):
            return False
        return not self.command("status", "--porcelain=v1", "-z",
                                "--untracked-files=all", "--ignore-submodules=none").stdout

    def ancestor(self, older, newer):
        return self.command("merge-base", "--is-ancestor", older, newer,
                            allowed=(0, 1)).returncode == 0

    def fetch(self, source, version):
        self.command("fetch", "--no-tags", "--no-write-fetch-head",
                     str(source.root), version.commit)

    def advance(self, expected, target):
        """Never force a checkout or reset a dirty working tree."""
        if self.version() != expected or not self.clean():
            return False
        if expected.commit != target:
            try:
                self.command("merge", "--ff-only", "--no-edit", "--no-overwrite-ignore", target)
            except GitFailure:
                if self.version() != expected or not self.clean():
                    return False
                raise
        return self.version() == Version(expected.ref, target) and self.clean()


def publish_directory(staging,destination):
    for attempt in range(20):
        try:
            staging.rename(destination)
            return
        except PermissionError:
            if os.name!='nt' or destination.exists() or attempt==19:raise
            time.sleep(.15)


def create_replica(master, destination):
    """Create an independent repository from committed files, never a dirty copy."""
    destination = Path(destination).resolve()
    if destination.exists():
        raise FileExistsError(destination)
    if destination.is_relative_to(master.root) or master.root.is_relative_to(destination):
        raise ValueError("Replica and master must have separate directories")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="pe-clone-", dir=destination.parent) as tmp:
        staging = Path(tmp) / "project"
        master.command("clone", "--no-local", "--no-hardlinks",
                       "--single-branch", "--", str(master.root), str(staging))
        replica = Repository(staging, master.git)
        replica.command("config", "core.longpaths", "true")
        replica.command("remote", "remove", "origin")
        publish_directory(staging,destination)
    return Repository(destination, master.git)


class Coordinator:
    """Prepare candidate off the live worktrees; apply only if both are ready.

    Each successful update is a fast-forward. Interrupted updates can be
    resumed from Git ancestry without copying over subsequent edits.
    A conflict leaves both worktrees and branch heads unchanged.
    """
    def __init__(self, validate):
        self.validate = validate
        self.lock = threading.RLock()

    def _validate(self, repo, commit):
        # An independent index materializes the exact candidate without
        # creating another Git directory or changing either live worktree.
        with tempfile.TemporaryDirectory(prefix="pe-merge-", dir=repo.root.parent) as tmp:
            tree = Path(tmp) / "candidate"
            tree.mkdir()
            env = dict(repo.env, GIT_INDEX_FILE=str(Path(tmp) / "index"))
            repo.command("read-tree", commit, env=env)
            repo.command("checkout-index", "--all", "--prefix="+tree.as_posix()+"/", env=env)
            self.validate(tree / "main.tex")

    @staticmethod
    def _entry(repo, commit, path):
        row = repo.command("--literal-pathspecs", "ls-tree", "-z", commit, "--", path).stdout
        if not row:
            return None
        rows = row.rstrip(b"\0").split(b"\0")
        if len(rows) != 1:
            raise ValueError("Cannot resolve a directory conflict as a file")
        fields, name = rows[0].split(b"\t", 1)
        mode, kind, oid = fields.decode("ascii").split()
        if name.decode("utf-8") != path or kind != "blob":
            raise ValueError("Unsupported file conflict")
        return mode, oid

    def _conflict_value(self, repo, commit, path):
        if not commit:
            return None
        entry = self._entry(repo, commit, path)
        if entry is None:
            return None
        mode, oid = entry
        size = int(repo.output("cat-file", "-s", oid))
        if size > 200000:
            return f"Git blob {oid} ({size} bytes)"
        value = repo.command("cat-file", "blob", oid).stdout
        if b"\0" in value:
            return f"Git blob {oid} ({size} bytes)"
        try:
            return value.decode("utf-8")
        except UnicodeDecodeError:
            return f"Git blob {oid} ({size} bytes)"

    def _resolve_tree(self, repo, tree, paths, a, b, choices):
        with tempfile.TemporaryDirectory(prefix="pe-resolve-", dir=repo.root.parent) as tmp:
            env = dict(repo.env, GIT_INDEX_FILE=str(Path(tmp) / "index"))
            repo.command("read-tree", tree, env=env)
            for path in paths:
                entry = self._entry(repo, a if choices[path]=="local" else b, path)
                if entry is None:
                    repo.command("update-index", "--force-remove", "--", path, env=env)
                else:
                    mode, oid = entry
                    repo.command("update-index", "--add", "--cacheinfo", mode, oid, path, env=env)
            return repo.command("write-tree", env=env).stdout.decode("ascii").strip()

    def sync(self, master, replica, *, ready=lambda: True, guard=nullcontext,
             applied=lambda: None, choices=None, expected=None, preview=False):
        with self.lock:
            a, b = master.version(), replica.version()
            versions = [a.commit, b.commit]
            def result(status, **fields):
                return dict(status=status, versions=versions, **fields)
            def unchanged():
                return (ready() and master.version() == a and replica.version() == b
                        and master.clean() and replica.clean())
            if expected is not None and expected != versions:
                return result("waiting")
            if choices is not None and expected is None:
                raise ValueError("Conflict review requires both commit IDs")
            if not unchanged():
                return result("waiting")
            if a.commit == b.commit:
                return result("synced", head=a.commit)
            replica.fetch(master, a)
            if replica.ancestor(a.commit, b.commit):
                candidate = b.commit
            elif replica.ancestor(b.commit, a.commit):
                candidate = a.commit
            else:
                merged = replica.command("merge-tree", "--write-tree", "--name-only", "-z",
                                         a.commit, b.commit, allowed=(0, 1))
                fields = merged.stdout.split(b"\0")
                tree = fields[0].decode("ascii").strip()
                if merged.returncode:
                    paths=[]
                    for field in fields[1:]:
                        if not field:break
                        paths.append(field.decode("utf-8"))
                    paths=list(dict.fromkeys(paths))
                    if not paths:
                        return result("conflict", detail=merged.stdout.decode("utf-8", "replace"), conflicts=[])
                    if choices is None or set(choices)!=set(paths) or any(v not in ("local","remote") for v in choices.values()):
                        base=replica.output("merge-base", a.commit, b.commit)
                        conflicts=[{"key":p,"label":p,"local":self._conflict_value(replica,a.commit,p),
                                    "remote":self._conflict_value(replica,b.commit,p),
                                    "base":self._conflict_value(replica,base,p)} for p in paths]
                        return result("conflict", conflicts=conflicts)
                    tree=self._resolve_tree(replica,tree,paths,a.commit,b.commit,choices)
                candidate = replica.output("commit-tree", tree, "-p", a.commit, "-p", b.commit,
                                           "-m", "Synchronize PaperEditer replica", "-m", "PaperEditer-Source: replica-sync")
            try:
                self._validate(replica, candidate)
            except (ValueError, GitFailure) as exc:
                return result("conflict", detail=str(exc), conflicts=[])
            if preview:
                return result("ready", conflicts=[])
            if not unchanged():
                return result("waiting")
            master.fetch(replica, Version(b.ref, b.commit))
            if candidate not in (a.commit, b.commit):
                # Make the merge commit reachable for local upload-pack.
                # The original account branch remains untouched.
                pending = "refs/pe-sync/candidate"
                replica.command("update-ref", pending, candidate)
                try:
                    master.fetch(replica, Version(pending, candidate))
                finally:
                    replica.command("update-ref", "-d", pending, candidate)
            if not unchanged() or not master.advance(a, candidate):
                return result("waiting")
            # New browser edits or commits after the first update are not
            # included in the just-prepared merge. Keep them for the next round.
            with guard():
                if not ready() or not replica.advance(b, candidate):
                    return result("waiting", head=candidate)
                applied()
            return result("synced", head=candidate)
