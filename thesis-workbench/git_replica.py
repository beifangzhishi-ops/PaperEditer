"""Native Git synchronization of independently saved, trusted replicas.

Only committed versions cross the boundary. The main worktree is never staged
or committed by this coordinator. Public transport reconstructs a trusted
input commit from validated portable data, then uses the same merge engine;
Git object transfer remains confined to trusted local repositories.
"""
from account_identity import valid_resolution
from contextlib import nullcontext
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time


_sync_timing = ContextVar("git_replica_sync_timing", default=None)


class SyncTiming:
    """One profile per synchronization attempt, isolated across workers."""
    def __init__(self, document_id=None):
        self.started = self.last = time.perf_counter()
        self.document_id = document_id
        self.phase = "lock_wait"
        self.phases = {}
        self.commands = {}
        self.versions = []

    def mark(self, phase):
        now = time.perf_counter()
        self.phases[self.phase] = self.phases.get(self.phase, 0) + now - self.last
        self.last, self.phase = now, phase

    def command(self, name, elapsed):
        row = self.commands.setdefault(name, [0, 0.0])
        row[0] += 1
        row[1] += elapsed

    def finish(self, status):
        self.mark("done")
        total = self.last - self.started
        # Periodic unchanged checks must not flood the service log.
        if total < 3 and status != "error" and len(set(self.versions)) < 2:
            return
        print(datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
              "Git replica sync profile:", json.dumps({
                  "document": self.document_id,
                  "status": status, "versions": [v[:12] for v in self.versions],
                  "total_ms": round(total * 1000, 1),
                  "phases_ms": {k: round(v * 1000, 1) for k, v in self.phases.items()},
                  "git_commands": {k: {"count": v[0], "ms": round(v[1] * 1000, 1)}
                                   for k, v in self.commands.items()},
              }), flush=True)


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
        timing = _sync_timing.get()
        started = time.perf_counter() if timing is not None else 0
        try:
            result = subprocess.run(
                [self.git, "-c", "core.longpaths=true", "-c", "core.hooksPath=" + os.devnull,
                 "-c", "gc.auto=0", "-c", "commit.gpgSign=false",
                 "-c", "protocol.file.allow=always", "-C", str(self.root), *map(str, args)],
                input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env=self.env if env is None else env, timeout=120,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        finally:
            if timing is not None:
                name = args[0] if args[0] != "--literal-pathspecs" else args[1]
                timing.command(name, time.perf_counter() - started)
        if result.returncode not in allowed:
            raise GitFailure(result.stderr.decode("utf-8", "replace").strip()
                             or result.stdout.decode("utf-8", "replace").strip())
        return result

    def output(self, *args):
        return self.command(*args).stdout.decode("utf-8").strip()

    def version(self):
        # Open a fresh view of refs on each call: an external Agent can
        # commit, pack refs or change branches between any two checks.
        timing = _sync_timing.get()
        started = time.perf_counter()
        try:
            from dulwich.repo import Repo
            with Repo(self.root) as repo:
                refs, commit = repo.refs.follow(b"HEAD")
                if len(refs) < 2 or not refs[-1].startswith(b"refs/heads/") or not commit:
                    raise GitFailure("Expected checked-out branch")
                return Version(refs[-1].decode("utf-8"), commit.decode("ascii"))
        except GitFailure:
            raise
        except Exception:
            # Keep native Git for repository formats not supported by Dulwich.
            return self._native_version()
        finally:
            if timing is not None:
                timing.command("dulwich.version", time.perf_counter() - started)

    def _native_version(self):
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
        status = self.command("status", "--porcelain=v1", "-z", "--no-renames",
                              "--untracked-files=all", "--ignore-submodules=none").stdout
        # Existing projects may have their own ignore rules. Never hide staged changes.
        return all(row.startswith(b"?? attachments/") for row in status.split(b"\0") if row)

    def recent_ancestor(self, older, newer):
        timing=_sync_timing.get()
        started=time.perf_counter()
        try:
            from dulwich.repo import Repo
            from dulwich.objects import Commit
            with Repo(str(self.root)) as repo:
                # Positive-only bounded traversal for ordinary recent
                # commits. Native Git handles all ambiguous/negative cases.
                if not (repo.get_shallow() or repo.refs.keys(b"refs/replace") or
                        (Path(repo.controldir())/"info"/"grafts").exists()):
                    current=newer.encode("ascii")
                    wanted=older.encode("ascii")
                    for _ in range(16):
                        if current==wanted:
                            if timing is not None:timing.command("dulwich.ancestor",time.perf_counter()-started)
                            return True
                        obj=repo[current]
                        if not isinstance(obj,Commit) or len(obj.parents)!=1:break
                        current=obj.parents[0]
        except Exception:
            pass
        return False

    def ancestor(self, older, newer):
        return self.recent_ancestor(older,newer) or self.native_ancestor(older,newer)

    def native_ancestor(self, older, newer):
        return self.command("merge-base", "--is-ancestor", older, newer,
                            allowed=(0, 1)).returncode == 0

    def fetch(self, source, version):
        # Both endpoints are independent trusted local repositories. Copy
        # only new reachable objects; no subprocess/pack negotiation is
        # needed for the usual small editor commit. Refs remain untouched.
        timing = _sync_timing.get()
        started = time.perf_counter()
        try:
            copied = self._copy_objects(source, version.commit)
        except Exception as exc:
            copied = None
            # Keep fallback diagnosable without printing private paths or
            # document content. The exception type suffices for telemetry.
            if timing is not None:
                timing.command("fetch.fallback."+type(exc).__name__, 0)
        if timing is not None:
            timing.command("dulwich.fetch" if copied else
                           "fetch.cached" if copied == 0 else "dulwich.fetch_fallback",
                           time.perf_counter()-started)
        if copied is not None:
            return
        self.command("fetch", "--no-tags", "--no-write-fetch-head",
                     str(source.root), version.commit)

    def _copy_objects(self, source, commit):
        from dulwich.repo import Repo
        from dulwich.objects import Commit, Tree, Blob

        def ordinary(repo):
            control = Path(repo.controldir())
            if (repo.get_shallow() or repo.object_store.alternates
                    or repo.refs.keys(b"refs/replace")
                    or (control/"info"/"grafts").exists()
                    or any(Path(repo.object_store.path).glob("pack/*.promisor"))):
                return False
            config = repo.get_config()
            for section in config.sections():
                if section == (b"extensions",):
                    try:
                        config.get(section, b"partialclone")
                    except KeyError:
                        pass
                    else:
                        return False
                if section[0] == b"remote":
                    try:
                        if config.get_boolean(section, b"promisor"):
                            return False
                    except KeyError:
                        pass
            return True

        with Repo(str(source.root)) as src, Repo(str(self.root)) as dst:
            if not ordinary(src) or not ordinary(dst):
                return None
            if src.object_store.object_format != dst.object_store.object_format:
                return None
            root = commit.encode("ascii")
            if not isinstance(src[root], Commit):
                return None
            store = dst.object_store
            count = size = 0
            visiting = set()

            def copy_missing(oid):
                nonlocal count, size
                # A normal non-shallow repository has the closure of every
                # existing object. Dependencies are always copied first,
                # including when an earlier attempt fell back to Git.
                # Dulwich 0.25's MIDX membership expects raw binary IDs.
                # Check loose object existence without inflating its bytes.
                if store.contains_packed(bytes.fromhex(oid.decode("ascii"))) or Path(store.path,oid[:2].decode("ascii"),oid[2:].decode("ascii")).is_file():
                    return
                if oid in visiting:
                    raise ValueError("Cyclic Git object graph")
                visiting.add(oid)
                obj = src[oid]
                count += 1
                size += obj.raw_length()
                if count > 1024 or size > 64*1024*1024:
                    raise ValueError("Large Git transfer uses native fetch")
                if isinstance(obj, Commit):
                    for parent in obj.parents:
                        copy_missing(parent)
                    copy_missing(obj.tree)
                elif isinstance(obj, Tree):
                    for entry in obj.iteritems():
                        if entry.mode != 0o160000:
                            copy_missing(entry.sha)
                elif not isinstance(obj, Blob):
                    raise ValueError("Unsupported Git object")
                if obj.get_id(store.object_format) != oid:
                    raise ValueError("Unexpected Git object identity")
                store.add_object(obj)
                visiting.remove(oid)

            copy_missing(root)
            return count

    def advance(self, expected, target):
        """Never force a checkout or reset a dirty working tree."""
        if self.version() != expected or not self.clean():
            return False
        if expected.commit == target:
            return True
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
    def __init__(self, *, conflict_cache=None):
        self.conflict_cache = conflict_cache
        self.lock = threading.RLock()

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
        from tex_storage import TEXT_NAME
        if not TEXT_NAME.fullmatch(path) and size > 200000:
            return f"Git blob {oid} ({size} bytes)"
        value = repo.command("cat-file", "blob", oid).stdout
        if b"\0" in value:
            return f"Git blob {oid} ({size} bytes)"
        try:
            return value.decode("utf-8")
        except UnicodeDecodeError:
            return f"Git blob {oid} ({size} bytes)"

    def _resolution_entries(self, repo, path, a, b, base):
        """Use native Git's favored hunks, not a whole-file checkout.

        Delete/modify, binary, mode and ambiguous-base conflicts still require
        whole-entry choices. Preview and application use this same function.
        """
        from tex_storage import TEXT_NAME
        left,right,original=(self._entry(repo,oid,path) if oid else None for oid in (a,b,base))
        result={"local":left,"remote":right}
        if not (TEXT_NAME.fullmatch(path) and left and right and original
                and left[0]==right[0]==original[0]):
            return result,"file"
        try:
            options={}
            for side,flag in (("local","--ours"),("remote","--theirs")):
                data=repo.command("merge-file","--object-id",flag,"-p",
                                  left[1],original[1],right[1]).stdout
                # The native result is a source blob, not a regenerated TeX file.
                data.decode("utf-8")
                if b"\0" in data:return result,"file"
                oid=repo.command("hash-object","-w","--stdin",data=data).stdout.decode("ascii").strip()
                options[side]=(left[0],oid)
            return options,"hunks"
        except (GitFailure,UnicodeDecodeError):
            return result,"file"

    def _conflicts(self, repo, paths, a, b, base):
        from conflict_preview import GitConflictPreview
        projector=GitConflictPreview(repo,{"local":a,"remote":b,"base":base})
        result=[]
        for path in paths:
            values={side:self._conflict_value(repo,oid,path) for side,oid in
                    (("local",a),("remote",b),("base",base))}
            item={"key":path,"label":path,**values}
            entries,mode=self._resolution_entries(repo,path,a,b,base)
            item["resolutionMode"]=mode
            item["rendered"]={side:projector.project(path,side,value) for side,value in values.items()}
            item["resolutions"]={}
            for side,entry in entries.items():
                if entry is None:
                    item["resolutions"][side]=None
                elif mode=="file":
                    item["resolutions"][side]=item["rendered"][side]
                else:
                    value=repo.command("cat-file","blob",entry[1]).stdout.decode("utf-8")
                    item["resolutions"][side]=projector.project(path,side,value,candidate=True)
            item["label"]=next((v["title"] for v in (item["rendered"]["local"],item["rendered"]["remote"],item["rendered"]["base"]) if v is not None),path)
            result.append(item)
        return result

    def _resolve_tree(self, repo, tree, paths, a, b, base, choices):
        with tempfile.TemporaryDirectory(prefix="pe-resolve-", dir=repo.root.parent) as tmp:
            env = dict(repo.env, GIT_INDEX_FILE=str(Path(tmp) / "index"))
            repo.command("read-tree", tree, env=env)
            for path in paths:
                entries,_=self._resolution_entries(repo,path,a,b,base)
                choice=choices[path]
                if isinstance(choice,dict):
                    from tex_storage import TEXT_NAME
                    if not TEXT_NAME.fullmatch(path) or not path.endswith(".tex") or "\0" in choice["text"]:
                        raise ValueError("Custom resolutions require TeX text")
                    oid=repo.command("hash-object","-w","--stdin",data=choice["text"].encode()).stdout.decode("ascii").strip()
                    entry=("100644",oid)
                else:entry=entries[choice]
                if entry is None:
                    repo.command("update-index", "--force-remove", "--", path, env=env)
                else:
                    mode, oid = entry
                    repo.command("update-index", "--add", "--cacheinfo", mode, oid, path, env=env)
            tree=repo.command("write-tree", env=env).stdout.decode("ascii").strip()
            if any(isinstance(v,dict) for v in choices.values()):
                self._update_paragraphs(repo,tree,a,env)
                tree=repo.command("write-tree", env=env).stdout.decode("ascii").strip()
            return tree

    @staticmethod
    def _update_paragraphs(repo,tree,parent,env):
        """Keep paragraph identities in the merged tree aligned with custom prose."""
        from tex_history import NativeHistory
        from tex_snapshot import section_meta_path,rec
        from tex_document import annotation_path
        from paragraphs import paragraph_index_valid,rebuild
        history=NativeHistory(repo.root/"main.tex",read_only=True)
        files=history._text_files(tree)
        doc=history.storage.project_doc(files)
        if paragraph_index_valid(doc):return
        index=rebuild(history._snapshot(parent),doc)
        sections={n["id"] for n in doc["thesis"]}
        for owner,rows in index.items():
            old=doc.get("paragraphs",{}).get(owner,[])
            if [p["hash"] for p in old]==[p["hash"] for p in rows] and owner in doc.get("paragraphs",{}):continue
            path=section_meta_path(owner) if owner in sections else annotation_path(owner).replace("annotations/","metadata/",1)
            lines=files.get(path,b"").decode().splitlines(keepends=True)
            text="".join(l for l in lines if not l.startswith(("\\PEparagraph{","\\PEparagraphs")))
            text+=rec("PEparagraphs")+"".join(rec("PEparagraph",r["id"],r["hash"]) for r in rows)
            blob=repo.command("hash-object","-w","--stdin",data=text.encode()).stdout.decode().strip()
            repo.command("update-index","--add","--cacheinfo","100644",blob,path,env=env)

    def prepare_merge(self, repo, a, b, choices=None):
        """Both inputs are trusted Git commits already in repo.

        This is the shared merge algorithm. It never advances a ref or
        touches a worktree; public transport builds its input commit on the
        trusted host before calling it.
        """
        paths=[]
        base=None
        if a==b or repo.recent_ancestor(a,b):
            candidate=b
        elif repo.recent_ancestor(b,a):
            candidate=a
        elif repo.native_ancestor(a,b):
            candidate=b
        elif repo.native_ancestor(b,a):
            candidate=a
        else:
            merged=repo.command("merge-tree","--write-tree","--name-only","-z",a,b,allowed=(0,1))
            fields=merged.stdout.split(b"\0")
            tree=fields[0].decode("ascii").strip()
            if merged.returncode:
                for field in fields[1:]:
                    if not field:break
                    paths.append(field.decode("utf-8"))
                paths=list(dict.fromkeys(paths))
                if not paths:
                    return {"status":"conflict","detail":merged.stdout.decode("utf-8","replace"),"conflicts":[]}
                bases=repo.output("merge-base","--all",a,b).splitlines()
                base=bases[0] if len(bases)==1 else None
                if choices is None or set(choices)!=set(paths) or any(not valid_resolution(v) for v in choices.values()):
                    return {"status":"conflict","conflicts":self._conflicts(repo,paths,a,b,base)}
                tree=self._resolve_tree(repo,tree,paths,a,b,base,choices)
            candidate=repo.output("commit-tree",tree,"-p",a,"-p",b,
                                  "-m","Synchronize PaperEditer replica","-m","PaperEditer-Source: replica-sync")
        return {"status":"ready","head":candidate,"paths":paths,"base":base}

    def render_candidate(self, repo, a, b, prepared):
        from conflict_preview import GitConflictPreview
        candidate=prepared["head"]
        projector=GitConflictPreview(repo,{"local":a,"remote":b,"base":prepared["base"],"candidate":candidate})
        return {path:projector.project(path,"candidate",self._conflict_value(repo,candidate,path))
                for path in prepared["paths"]}

    def sync(self, master, replica, *, ready=lambda: True, guard=nullcontext,
             applied=lambda: None, needs_adopt=lambda head: False, choices=None, expected=None, preview=False, document_id=None):
        timing = SyncTiming(document_id)
        token = _sync_timing.set(timing)
        status = "error"
        try:
            result = self._sync(master, replica, timing, ready=ready, guard=guard,
                                applied=applied, needs_adopt=needs_adopt, choices=choices, expected=expected, preview=preview)
            status = result["status"]
            return result
        finally:
            _sync_timing.reset(token)
            timing.finish(status)

    def _sync(self, master, replica, timing, *, ready, guard, applied, needs_adopt, choices, expected, preview):
        with self.lock:
            timing.mark("read_versions")
            a, b = master.version(), replica.version()
            versions = [a.commit, b.commit]
            timing.versions = versions
            def result(status, **fields):
                return dict(status=status, versions=versions, **fields)
            def unchanged():
                return (ready() and master.version() == a and replica.version() == b
                        and master.clean() and replica.clean())
            def same_versions():
                return ready() and master.version() == a and replica.version() == b
            if expected is not None and expected != versions:
                return result("waiting")
            if choices is not None and expected is None:
                raise ValueError("Conflict review requires both commit IDs")
            timing.mark("initial_readiness")
            if not same_versions():
                return result("waiting")
            if a.commit == b.commit:
                # Retry adoption after an interrupted update even if the
                # refs already match. Ordinary idle sync avoids holding
                # the editor lock during Git status.
                if not unchanged():return result("waiting")
                if not preview and needs_adopt(b.commit):
                    with guard():
                        if not unchanged():return result("waiting")
                        applied()
                return result("synced", head=a.commit)
            if choices is None and self.conflict_cache is not None:
                cached=self.conflict_cache.get("result")
                if cached is not None and cached["versions"]==versions:
                    if not unchanged():return result("waiting")
                    timing.mark("cached_conflict")
                    return cached
            timing.mark("fetch_from_master")
            replica.fetch(master, a)
            timing.mark("prepare_merge")
            prepared=self.prepare_merge(replica,a.commit,b.commit,choices)
            if prepared["status"]=="conflict":
                if not unchanged():return result("waiting")
                response={"versions":versions,**prepared}
                if choices is None and self.conflict_cache is not None:
                    self.conflict_cache["result"]=response
                return response
            candidate=prepared["head"]
            if choices and any(isinstance(v,dict) for v in choices.values()):
                from star_sync import validate_merge_tree
                validate_merge_tree(replica,candidate)
            if preview:
                if not unchanged():return result("waiting")
                if choices is not None:
                    final=self.render_candidate(replica,a.commit,b.commit,prepared)
                    return result("ready",conflicts=[],resolved=final)
                return result("ready", conflicts=[])
            timing.mark("recheck_before_transfer")
            # Object transfer is append-only; it cannot overwrite either
            # worktree. Check versions/readiness here, and check cleanliness
            # immediately before applying instead of scanning twice.
            if not (ready() and master.version() == a and replica.version() == b):
                return result("waiting")
            timing.mark("fetch_from_account")
            if candidate == b.commit:
                master.fetch(replica, b)
            elif candidate != a.commit:
                # Make the merge commit reachable for local upload-pack.
                # Its ancestors include both sides; fetching the account
                # head separately would repeat the same transfer.
                pending = "refs/pe-sync/candidate"
                replica.command("update-ref", pending, candidate)
                try:
                    master.fetch(replica, Version(pending, candidate))
                finally:
                    replica.command("update-ref", "-d", pending, candidate)
            timing.mark("recheck_before_apply")
            # advance() checks the destination before and after its Git
            # update. Check the other side once before touching the master;
            # it will be checked again under the editor lock.
            if not (ready() and master.version() == a and
                    replica.version() == b and replica.clean()):
                return result("waiting")
            timing.mark("advance_master")
            if not master.advance(a, candidate):
                return result("waiting")
            # New browser edits or commits after the first update are not
            # included in the just-prepared merge. Keep them for the next round.
            timing.mark("editor_lock_wait")
            with guard():
                timing.mark("advance_account")
                if not ready() or not replica.advance(b, candidate):
                    return result("waiting", head=candidate)
                timing.mark("adopt_projection")
                applied()
            return result("synced", head=candidate)
