"""Native Git synchronization of independently saved, trusted local replicas.

Only committed versions cross the boundary. The main worktree is never staged
or committed by this coordinator. Public transport must use validated portable
data rather than this local Git object transport.
"""
from dataclasses import dataclass
import os
from pathlib import Path
import subprocess
import tempfile
import threading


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

    def command(self, *args, allowed=(0,), data=None):
        result = subprocess.run(
            [self.git, "-c", "core.hooksPath=" + os.devnull,
             "-c", "gc.auto=0", "-c", "commit.gpgSign=false",
             "-c", "protocol.file.allow=always", "-C", str(self.root), *map(str, args)],
            input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=self.env, timeout=120,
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


def create_replica(master, destination):
    """Create an independent repository from committed files, never a dirty copy."""
    destination = Path(destination).resolve()
    if destination.exists():
        raise FileExistsError(destination)
    if destination.is_relative_to(master.root) or master.root.is_relative_to(destination):
        raise ValueError("Replica and master must have separate directories")
    destination.parent.mkdir(parents=True, exist_ok=True)
    master.command("clone", "--no-local", "--no-hardlinks", "--no-tags",
                   "--single-branch", "--", str(master.root), str(destination))
    replica = Repository(destination, master.git)
    replica.command("remote", "remove", "origin")
    return replica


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
        # A detached scratch worktree makes the full candidate available to
        # the same source validator used for an ordinary PeTeX project.
        with tempfile.TemporaryDirectory(prefix="pe-merge-", dir=repo.root.parent) as tmp:
            tree = Path(tmp) / "candidate"
            repo.command("worktree", "add", "--detach", str(tree), commit)
            try:
                self.validate(tree / "main.tex")
            finally:
                repo.command("worktree", "remove", "--force", str(tree))

    def sync(self, master, replica, *, ready=lambda: True):
        with self.lock:
            a, b = master.version(), replica.version()
            versions = [a.commit, b.commit]
            def result(status, **fields):
                return dict(status=status, versions=versions, **fields)
            def unchanged():
                return (ready() and master.version() == a and replica.version() == b
                        and master.clean() and replica.clean())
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
                if merged.returncode:
                    return result("conflict", detail=merged.stdout.decode("utf-8", "replace"))
                tree = merged.stdout.split(b"\0", 1)[0].decode("ascii").strip()
                candidate = replica.output("commit-tree", tree, "-p", a.commit, "-p", b.commit,
                                           "-m", "Synchronize PaperEditer replica")
            try:
                self._validate(replica, candidate)
            except (ValueError, GitFailure) as exc:
                return result("conflict", detail=str(exc))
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
            if not ready() or not replica.advance(b, candidate):
                return result("waiting", head=candidate)
            return result("synced", head=candidate)
