"""Per-account recovery branches and immutable three-way merge submissions.

The document's existing file lock serializes all head and journal updates.
No client controls storage paths or the actor identity. A recovery branch is
a private Git repository plus a durable current document. The shared master
and replica transport never read a user branch implicitly.
"""
import contextlib
import contextvars
import copy
import datetime
import hashlib
import json
import re
import uuid
from pathlib import Path

import collaboration
from local_runtime import write_json
from workspace import replace_bytes

EDITOR = contextvars.ContextVar("paperediter_recovery_editor", default=None)
KEY = re.compile(r"[0-9a-f]{64}")
CASE = re.compile(r"[0-9a-f]{32}")


@contextlib.contextmanager
def editor_scope(enabled=True):
    token = EDITOR.set(enabled)
    try:
        yield
    finally:
        EDITOR.reset(token)


def enabled():
    value = EDITOR.get()
    return bool(collaboration.ACTOR.get()) if value is None else value


def actor():
    a = collaboration.identity()
    return {k: a[k] for k in ("id", "name")}


def account_key(a):
    return hashlib.sha256(a["id"].encode("utf-8")).hexdigest()


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def read(path):
    return json.loads(path.read_bytes())


class Store:
    def __init__(self, historypath, ident):
        self.parent = Path(historypath).parent
        self.ident = ident
        self.root = self.parent / "branches" / ident

    def folder(self, key=None):
        key = account_key(actor()) if key is None else key
        if not isinstance(key, str) or not KEY.fullmatch(key):
            raise ValueError("Invalid recovery account")
        return self.root / key

    def head(self, key=None):
        p = self.folder(key) / "head.json"
        return read(p) if p.exists() else None

    def active(self, key=None):
        h = self.head(key)
        return h if h and h["active"] else None

    def document_path(self, key=None):
        return self.folder(key) / "current.json"

    def read_current(self, key=None):
        return read(self.document_path(key))

    def history_path(self, key=None):
        key = account_key(actor()) if key is None else key
        self.folder(key)  # validate before constructing the path
        return self.parent / ("b-" + hashlib.sha256((self.ident + key).encode("ascii")).hexdigest()[:32])

    def snapshot(self, doc, key=None):
        from document import revision
        ident = revision(doc)
        p = self.folder(key) / "snapshots" / (ident + ".json")
        if not p.exists():
            write_json(p, doc)
        return ident

    def save_snapshot(self, doc, key=None):
        ident=self.snapshot(doc,key)
        p=self.folder(key)/"snapshots"/(ident+".images.json")
        if not p.exists():
            write_json(p,self.archive_images(doc,key))
        return ident

    def get_snapshot(self, ident, key=None):
        if not isinstance(ident,str) or not KEY.fullmatch(ident):
            return None
        p = self.folder(key) / "snapshots" / (ident + ".json")
        if not p.exists():
            return None
        from document import revision
        value = read(p)
        if revision(value) != ident:
            raise ValueError("Corrupt recovery snapshot")
        return value

    def archive_images(self, doc, key=None):
        # Use only the server-owned validated resource registry, never paths
        # supplied by the browser. Store content-addressed bytes once per doc.
        from document import ASSET, IMAGE_TYPES
        refs = re.compile(r'/assets/([\w.-]+)(?=[\s)])')
        nodes = doc["thesis"] + doc["blocks"]
        names = {name for n in nodes for name in refs.findall(n["body"])}
        result = {}
        for name in sorted(names):
            if not ASSET.fullmatch(name) or Path(name).suffix.lower() not in IMAGE_TYPES:
                continue
            path = doc["assets"].get(name)
            expected = doc.get("assetHashes", {}).get(name)
            target = self.root / "images" / expected if isinstance(expected,str) and KEY.fullmatch(expected) else None
            if target and target.is_file():
                result[name] = {"sha256": expected}
                continue
            try:
                if not path:
                    raise FileNotFoundError(name)
                p = Path(path)
                if not p.is_file():
                    raise FileNotFoundError(name)
                data = p.read_bytes()
                digest = hashlib.sha256(data).hexdigest()
                target = self.root / "images" / digest
                target.parent.mkdir(parents=True, exist_ok=True)
                if not target.exists():
                    replace_bytes(target,data)
                result[name] = {"sha256":digest, **({"expected":expected} if expected and digest!=expected else {})}
            except OSError:
                result[name] = {"missing":True, "expected":expected}
        return result

    def attempt(self, base, local, remote, *, source, key=None):
        key = account_key(actor()) if key is None else key
        folder = self.folder(key)
        ident = uuid.uuid4().hex
        import merge
        code = Path(merge.__file__)
        algorithm = hashlib.sha256(code.read_bytes()).hexdigest() if code.is_file() else "packaged"
        refs = {name:self.save_snapshot(doc,key) for name,doc in (("base",base),("local",local),("remote",remote))}
        images = {name:read(self.folder(key)/"snapshots"/(rev+".images.json")) for name,rev in refs.items()}
        record = dict(id=ident, actor=actor(), time=now(), source=source,
                      algorithm=algorithm, revisions=refs, images=images)
        # Record the original submissions before invoking any merge code.
        write_json(folder/"cases"/(ident+".json"),record)
        return record

    def finish(self, case, *, result=None, conflicts=None, error=None, status, key=None):
        folder = self.folder(key)
        info = dict(status=status,time=now(),conflicts=conflicts or [])
        if result is not None:
            info["revision"] = self.save_snapshot(result,key)
            info["images"] = read(self.folder(key)/"snapshots"/(info["revision"]+".images.json"))
        if error:
            info["error"] = error
        write_json(folder/"cases"/(case["id"]+".result.json"),info)

    def activate(self, case, local, key=None, *, message="Original user submission", source="recovery"):
        from document import History
        key=account_key(actor()) if key is None else key
        if self.active(key):
            raise RuntimeError("Recovery branch already active")
        folder=self.folder(key)
        history=History(self.history_path(key))
        base=self.get_snapshot(case["revisions"]["base"],key)
        history.append(base,"Recovery common baseline","recovery-base")
        history.append(local,message,source)
        write_json(self.document_path(key),local)
        write_json(folder/"head.json",dict(active=True,actor=actor(),
                   base=case["revisions"]["base"],case=case["id"],time=now()))

    def deactivate(self,key,case):
        h=self.active(key)
        if h:
            write_json(self.folder(key)/"head.json",{**h,"active":False,"resolved":case["id"],"resolvedAt":now()})

    def listing(self, include_inactive=False):
        if not self.root.is_dir():
            return []
        result=[]
        for p in sorted(self.root.iterdir()):
            if not p.is_dir() or not KEY.fullmatch(p.name):
                continue
            h=self.head(p.name)
            cases=p/"cases"
            count=sum(1 for f in cases.glob("*.json") if CASE.fullmatch(f.stem))
            if not h:
                if not include_inactive or not count:
                    continue
                latest=max((f for f in cases.glob("*.json") if CASE.fullmatch(f.stem)),key=lambda f:f.stat().st_mtime)
                item=read(latest);h={"active":False,"actor":item["actor"],"time":item["time"],"case":item["id"]}
            if h["active"] or include_inactive:
                from document import revision
                value={"key":p.name,**h,"cases":count}
                if h["active"]:
                    value["revision"]=revision(self.read_current(p.name))
                result.append(value)
        return result

    def archived_image(self,digest):
        if not isinstance(digest,str) or not KEY.fullmatch(digest):
            raise ValueError("Invalid archived image")
        target=self.root/"images"/digest
        if not target.is_file():
            return None
        data=target.read_bytes()
        if hashlib.sha256(data).hexdigest()!=digest:
            raise ValueError("Damaged archived image")
        return data

    def cases(self,key):
        result=[]
        for p in sorted((self.folder(key)/"cases").glob("*.json"),key=lambda p:p.stat().st_mtime,reverse=True):
            if not CASE.fullmatch(p.stem):
                continue
            item=read(p)
            outcome=p.with_name(p.stem+".result.json")
            item["status"]=read(outcome)["status"] if outcome.exists() else "pending"
            result.append(item)
        return result

    def case(self,key,ident):
        if not isinstance(ident,str) or not CASE.fullmatch(ident):
            raise ValueError("Invalid recovery case")
        folder=self.folder(key)/"cases"
        result=read(folder/(ident+".json"))
        f=folder/(ident+".result.json")
        if f.exists():
            result["outcome"]=read(f)
        # Full editor content plus original attribution and resource digests;
        # do not return absolute local paths to clients.
        from document import content
        snapshots={}
        for label,rev in result["revisions"].items():
            doc=self.get_snapshot(rev,key)
            snapshots[label]={"state":content(doc),"annotationAuthors":doc.get("annotationAuthors",{}),
                              "paragraphs":doc.get("paragraphs",{})}
        if result.get("outcome",{}).get("revision"):
            doc=self.get_snapshot(result["outcome"]["revision"],key)
            snapshots["result"]={"state":content(doc),"annotationAuthors":doc.get("annotationAuthors",{}),
                                 "paragraphs":doc.get("paragraphs",{})}
        return {**result,"snapshots":snapshots}
