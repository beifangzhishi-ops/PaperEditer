"""Trusted host supervisor for the disposable public PE runtime.

The supervisor never opens the replica's JSON, database, Git repository,
resource paths, or logs. All incoming content crosses bounded data-only RPC.
"""
import base64
import contextlib
import hashlib
import importlib.util
import importlib.metadata
import json
import re
import os
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time

import collaboration
from local_runtime import FROZEN, user_dir, write_json
from replica_sync import Coordinator, document_endpoint, ID, StaleReplica
from replica_transport import ControlClient, RemoteEndpoint
import replica_sandbox as sandbox

ROOT = Path(__file__).resolve().parent
PUBLIC_PY = ("server.py", "workspace.py", "document.py", "merge.py", "paragraphs.py",
             "local_runtime.py", "export_jobs.py", "export_process.py", "latex_provider.py",
             "bundles.py", "tables.py", "collaboration.py", "collab_branches.py",
             "replica_sync.py", "replica_transport.py", "replica_worker.py", "replica_entry.py", "replica_history.py", "replica_versions.py")
PUBLIC_STATIC = ("index.html", "app.js", "visual.js", "table.js", "review.js",
                 "style.css", "visual.css", "manifest.webmanifest",
                 "app-icon-192.png", "app-icon-512.png")
VENDORS = ("diff", "dompurify", "katex", "marked", "mathlive")
NATIVE_PUBLIC_FILES = ("tex_document.py", "tex_snapshot.py", "pe_tex_parser.py", "tex_storage.py",
                       "tex_history.py", "isolated_tex_history.py", "native_replica_archive.py", "native_collab.py", "account_replicas.py", "latex_templates/figure-layout.tex")
INTERVAL = 10


def migration_freeze():
    path=user_dir()/"native-migration-freeze.json"
    if not path.exists():return None
    value=json.loads(path.read_bytes())
    if value.get("version")!=1 or not isinstance(value.get("publicSource"),str):
        raise ValueError("Invalid native migration freeze; refusing synchronization")
    return value


def public_source():
    frozen=migration_freeze()
    root=Path(frozen["publicSource"]).resolve() if frozen else ROOT
    if not root.is_dir():raise RuntimeError("Pinned stable public source is unavailable")
    if frozen:
        names=(*PUBLIC_PY,*PUBLIC_STATIC,*(f"node_modules/{n}/package.json" for n in VENDORS))
        fingerprints=frozen.get("publicFiles")
        if not isinstance(fingerprints,dict) or set(fingerprints)!=set(names):
            raise RuntimeError("Invalid pinned public file inventory")
        if any(hashlib.sha256((root/name).read_bytes()).hexdigest()!=fingerprints[name] for name in names):
            raise RuntimeError("Stable public source changed during native migration")
    return root



def _copy_tree(source, target, **kwargs):
    if not source.is_dir():
        raise RuntimeError("Missing sandbox runtime dependency")
    shutil.copytree(source, target, **kwargs)


def _trusted_stage(root, sid_string):
    """Build immutable program trees; never stage from an untrusted profile."""
    def fingerprint(paths):
        h = hashlib.sha256()
        for p in paths:
            h.update(str(p).encode())
            h.update(p.read_bytes())
        return h.hexdigest()[:20]
    if FROZEN:
        # The installed onedir bundle contains only application resources.
        base = Path(sys.executable).parent
        version = fingerprint([base/"PaperEditer.exe"])
        code = root / ("release-" + version)
        if not (code/".ready").is_file():
            code.mkdir(parents=True, exist_ok=True)
            shutil.copy2(base/"PaperEditer.exe", code/"PaperEditer.exe")
            _copy_tree(base/"_internal", code/"_internal", dirs_exist_ok=True)
            (code/".ready").write_text("ready")
        sandbox.grant(code, sid_string, False)
        command = [code/"PaperEditer.exe", "--public-replica"]
        python_home = code
    else:
        base = Path(sys.base_prefix)
        dependency_versions = "|".join(importlib.metadata.version(n) for n in ("Pillow", "cryptography", "dulwich", "urllib3"))
        dependency_id = hashlib.sha256(dependency_versions.encode()).hexdigest()[:12]
        python_home = root / ("python-v3-dulwich-" + fingerprint([base/"python.exe"]) + "-" + dependency_id)
        if not (python_home/".ready").is_file():
            python_home.mkdir(parents=True, exist_ok=True)
            for p in [base/"python.exe", *base.glob("*.dll")]:
                shutil.copy2(p, python_home/p.name)
            _copy_tree(base/"Lib", python_home/"Lib", dirs_exist_ok=True,
                       ignore=shutil.ignore_patterns("site-packages", "__pycache__", "test", "tests", "idlelib", "tkinter", "turtledemo"))
            _copy_tree(base/"DLLs", python_home/"DLLs", dirs_exist_ok=True)
            # Copy only the public runtime's own dependencies, not the user's
            # entire Python site-packages directory or arbitrary .pth files.
            dst = python_home/"Lib"/"site-packages"
            dst.mkdir(exist_ok=True)
            for name in ("PIL", "cryptography", "cffi", "pycparser", "_cffi_backend", "dulwich", "urllib3"):
                spec = importlib.util.find_spec(name)
                if spec is None:
                    if name in ("dulwich", "urllib3"):raise RuntimeError("Install the pinned public history dependencies")
                    continue
                origin = Path(spec.origin)
                if spec.submodule_search_locations:
                    _copy_tree(origin.parent, dst/name, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__"))
                else:
                    shutil.copy2(origin, dst/origin.name)
                site = origin.parent.parent if spec.submodule_search_locations else origin.parent
                for lib in ("pillow.libs", "cryptography.libs"):
                    if (site/lib).is_dir():
                        _copy_tree(site/lib, dst/lib, dirs_exist_ok=True)
            (python_home/".ready").write_text("ready")
        sandbox.grant(python_home, sid_string, False)
        source=public_source()
        frozen = migration_freeze() is not None
        files = PUBLIC_PY + PUBLIC_STATIC + (() if frozen else NATIVE_PUBLIC_FILES)
        # A development worktree can use separately installed trusted assets.
        vendor = source/"node_modules" if frozen else Path(os.environ.get("PAPEREDITER_VENDOR_DIR", str(source/"node_modules"))).resolve()
        version = fingerprint([source/name for name in files]+[vendor/n/"package.json" for n in VENDORS])
        code = root / ("app-" + version)
        if not (code/".ready").is_file():
            code.mkdir(parents=True, exist_ok=True)
            for name in files:
                (code/name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source/name, code/name)
            (code/"node_modules").mkdir(exist_ok=True)
            for name in VENDORS:
                _copy_tree(vendor/name, code/"node_modules"/name, dirs_exist_ok=True)
            # Only the one built-in demo image is used by document.py.
            (code/"example-data"/"assets").mkdir(parents=True, exist_ok=True)
            shutil.copy2(source/"example-data"/"assets"/"demo.png", code/"example-data"/"assets"/"demo.png")
            (code/".ready").write_text("ready")
        sandbox.grant(code, sid_string, False)
        command = [python_home/"python.exe", "-I", "-B", code/"replica_entry.py"]
    return command, code, python_home


def _listener(port):
    sock = socket.socket()
    try:
        if os.name == "nt":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(("127.0.0.1", port))
        sock.listen(128)
        return sock
    except BaseException:
        sock.close()
        raise


class Supervisor:
    def __init__(self, root=None):
        self.root = Path(root) if root is not None else user_dir()/"runtime"/"public-isolation"
        self.meta = self.root/"generation.json"
        self.process = None
        self.control = None
        self.port = None
        self.public_enabled = False

    def _generation(self, reset=False):
        self.root.mkdir(parents=True, exist_ok=True)
        if self.meta.is_file() and not reset:
            ident = json.loads(self.meta.read_bytes())["id"]
            if not isinstance(ident,str) or not ID.fullmatch(ident):
                raise RuntimeError("Invalid public runtime generation")
            return ident, False
        ident = secrets.token_hex(16)
        return ident, True

    def start(self, config, *, reset=False):
        if os.name != "nt":
            raise RuntimeError("Public replica requires a verified Windows sandbox")
        self.stop()
        ident, fresh = self._generation(reset)
        profile_name = "PaperEditer.Public." + ident
        sid, sid_string = sandbox.profile(profile_name)
        try:
            # Root grants are non-inheritable. Trusted journal, generation
            # metadata and canary stay inaccessible to the worker.
            subprocess.run(["icacls", str(self.root), "/grant:r", "*" + sid_string + ":RX"],
                           check=True, capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
            program = self.root/"program"
            program.mkdir(exist_ok=True)
            subprocess.run(["icacls", str(program), "/grant:r", "*" + sid_string + ":RX"],
                           check=True, capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
            command, code, python_home = _trusted_stage(program, sid_string)
            data = self.root/("data-" + ident)
            if fresh:
                data.mkdir()
                (data/"tmp").mkdir()
                # Migrate only the public identity database once, before the
                # sandbox can mutate its new profile. Never copy it back.
                if not reset:
                    source = collaboration.Accounts()
                    with source.db() as src, contextlib.closing(sqlite3.connect(data/"accounts.sqlite3")) as dst:
                        src.backup(dst)
                    key = source.root/"credentials.key"
                    if key.is_file():
                        shutil.copy2(key, data/"credentials.key")
                write_json(data/"collaboration.json", {**config, "enabled": False})
                observed = collaboration.observed_url()
                if observed:
                    write_json(data/"collaboration-address.json", {"url": observed})
                sandbox.grant(data, sid_string, True)
                # Publish the generation only after provisioning succeeds.
                write_json(self.meta, {"id": ident})
            elif not data.is_dir():
                raise RuntimeError("Public runtime is missing; rebuild it explicitly")
            launch_dir = self.root/("launch-" + secrets.token_hex(12))
            launch_dir.mkdir()
            sandbox.grant(launch_dir, sid_string, False)
            handshake = launch_dir/"sockets.json"
            secret = secrets.token_hex(32)
            system = os.environ["SystemRoot"]
            env = {"SystemRoot": system, "WINDIR": system, "PATH": os.pathsep.join(map(str, (python_home, Path(system)/"System32"))),
                   "TEMP": str(data/"tmp"), "TMP": str(data/"tmp"), "HOME": str(data),
                   "USERPROFILE": str(data), "LOCALAPPDATA": str(data), "APPDATA": str(data),
                   "PAPEREDITER_USER_DIR": str(data), "PAPEREDITER_HISTORY_DIR": str(data/"history"),
                   "PAPEREDITER_DATA_DIR": str(data/"legacy-data"),
                   "PAPEREDITER_REPLICA_CONTROL": secret, "PAPEREDITER_REPLICA_HANDSHAKE": str(handshake)}
            if FROZEN:env["PYINSTALLER_RESET_ENVIRONMENT"]="1"
            with contextlib.ExitStack() as stack:
                ctrl = stack.enter_context(_listener(0))
                public = stack.enter_context(_listener(config["port"])) if config["enabled"] else None
                private = stack.enter_context(_listener(0))
                canary = self.root/"private-canary.txt"
                canary.write_bytes(b"PaperEditer private isolation canary")
                process = sandbox.launch(command, env, code, sid, lpac=False)
                self.process = process
                self.control = ControlClient(ctrl.getsockname()[1], secret)
                write_json(handshake, {"control": base64.b64encode(ctrl.share(process.pid)).decode("ascii"),
                                       "public": base64.b64encode(public.share(process.pid)).decode("ascii") if public else None})
                deadline = time.monotonic()+30
                while True:
                    if process.poll() is not None:
                        raise RuntimeError("Public sandbox process exited: " + str(process.poll()))
                    try:
                        # Do not transfer real data until access denial and
                        # the delegated control listener have been checked.
                        result = self.control.call("probe", canary=str(canary), port=private.getsockname()[1], timeout=3)
                        break
                    except (OSError, TimeoutError):
                        if time.monotonic() >= deadline:
                            raise RuntimeError("Public sandbox startup timed out")
                        time.sleep(.15)
                if result != {"readDenied": True, "writeDenied": True, "loopbackDenied": True}:
                    raise RuntimeError("Public sandbox isolation probe failed")
                self.control.call("configure", config=config)
                self.port, self.public_enabled = config["port"], config["enabled"]
            return self.control
        except BaseException:
            self.stop(drain=False)
            raise
        finally:
            sandbox.advapi.FreeSid(sid)

    def running(self):
        return bool(self.process and self.process.poll() is None and self.control)

    def configure(self, config):
        if self.running() and self.port == config["port"] and self.public_enabled == config["enabled"]:
            self.control.call("configure", config=config)
            return
        self.start(config)

    def stop(self, *, drain=True):
        if drain and self.running():
            self.control.call("flush-account-sources")
        if self.process:
            self.process.close()
        self.process = self.control = None
        self.port = None
        self.public_enabled = False


class Manager:
    def __init__(self, catalog, get_document, validator, notify, *, visibility=None, runtime_root=None, native=False, local_identity=None, request_sync=None):
        self.supervisor = Supervisor(runtime_root)
        self.coordinator = Coordinator(user_dir()/"private-replica-sync", validator)
        self.catalog, self.get_document, self.validator, self.notify = catalog, get_document, validator, notify
        self.lock = threading.RLock()
        self.stop_event = threading.Event()
        self.statuses = {}
        self.visibility = visibility if visibility is not None else catalog
        self._paused = False
        self.error = None
        self.thread = None
        self.native = native
        self.local_identity = local_identity or (lambda ident:ident)
        self.request_sync = request_sync or (lambda ident:None)
        if native:
            from star_sync import StarCoordinator
            self.star = StarCoordinator(user_dir()/"star-sync",validator,changed=lambda ident,key:self.request_sync(ident))

    @property
    def paused(self):
        return self._paused or migration_freeze() is not None

    @paused.setter
    def paused(self,value):
        if not value and migration_freeze() is not None:
            raise RuntimeError("Native migration freeze is active; content merge is required before resuming")
        self._paused=bool(value)

    def configure(self, config):
        with self.lock:
            if config["enabled"] or self.supervisor.meta.is_file():
                self.supervisor.configure(config)
                self.update_visibility()
                self.error = None
            else:
                self.supervisor.stop()

    def start_background(self):
        if self.native:
            self.thread=threading.Thread(target=self._native_events,daemon=True,name="PaperEditer account events")
            self.thread.start()
            return
        def run():
            while not self.stop_event.is_set():
                try:
                    with self.lock:
                        cfg = collaboration.config()
                        if not self.supervisor.running() and (cfg["enabled"] or self.supervisor.meta.is_file()):
                            self.configure(cfg)
                        if cfg["enabled"] and self.supervisor.running() and not self.paused:
                            self.sync_once()
                    self.error = None
                except Exception as exc:
                    self.error = type(exc).__name__ + ": " + str(exc)
                self.stop_event.wait(INTERVAL)
        self.thread = threading.Thread(target=run, daemon=True, name="PaperEditer replica sync")
        self.thread.start()

    def _native_events(self):
        """Host-owned long poll. Only document IDs cross the event channel."""
        control=None
        cursor=0
        while not self.stop_event.is_set():
            try:
                with self.lock:
                    cfg=collaboration.config()
                    if not self.supervisor.running() and (cfg["enabled"] or self.supervisor.meta.is_file()):
                        self.configure(cfg)
                    current=self.supervisor.control if cfg["enabled"] and not self.paused else None
                if current is None:
                    control=None
                    self.stop_event.wait(1)
                    continue
                if control is not current:
                    control=current
                    cursor=0
                    for ident in self.catalog():self.request_sync(self.local_identity(ident))
                value=control.call("account-events",cursor=cursor,timeout=10)
                ids=value["documents"]
                if type(value["cursor"]) is not int or not 0<=value["cursor"]<=2**63-1 or not isinstance(ids,list) or len(ids)>100000 or any(not isinstance(i,str) or not ID.fullmatch(i) for i in ids):
                    raise ValueError("Invalid account event response")
                cursor=value["cursor"]
                allowed=self.catalog()
                for ident in set(ids)&allowed.keys():self.request_sync(self.local_identity(ident))
                self.error=None
            except Exception as exc:
                self.error=type(exc).__name__+": "+str(exc)
                control=None
                self.stop_event.wait(1)

    def _star_info(self, control, ident):
        value=control.call("star-info",id=ident)
        keys=value["keys"]
        if value["state"] not in ("new","legacy","star") or not isinstance(keys,list) or len(keys)>100000 or any(not isinstance(k,str) or not re.fullmatch(r"[0-9a-f]{64}",k) for k in keys) or keys!=sorted(set(keys)):
            raise ValueError("Invalid star account catalog")
        return value

    def _canonical(self, ident):
        from star_sync import CanonicalEndpoint
        filename=self.catalog().get(ident)
        if filename is None:raise ValueError("Unknown registered document")
        return CanonicalEndpoint(self.local_identity(ident),filename,user_dir()/"private-replica-resources"/ident,self.validator)

    def _cutover_path(self, ident):
        return user_dir()/"star-cutover"/(ident+".json")

    def _cutover(self, control, ident, master, info):
        """Finish old links at a verified checkpoint before retiring them.

        The host stores the baseline before the worker's atomic activation.
        A process interruption cannot cause an existing account to be treated
        as a new replica; pending edits remain in the account's own project.
        """
        from replica_sync import token
        from account_replicas import sync_local
        from replica_versions import synchronize
        path=self._cutover_path(ident)
        local_id=self.local_identity(ident)
        name=Path(master.document.filename).parent.name[:240]
        if info["state"]=="new":
            baseline=master.read()
            master.history_mark_start()
            return control.call("star-activate",id=ident,name=name,title=baseline["state"]["title"],expected=None,keys=[])
        if info["state"]=="legacy":
            # Legacy transport uses the administrator's existing common base.
            # Only this one-time migration uses the former chain.
            admin=self.get_document(ident)
            old_local=document_endpoint(admin,user_dir()/"private-replica-resources"/ident,incoming_public=True)
            old_remote=RemoteEndpoint(control,ident,Path(admin.filename).name,self.validator,native=True)
            legacy=Coordinator(self.coordinator.directory,self.validator)
            if admin._account_replica and not admin.account_ready():raise StaleReplica("Administrator is saving")
            record=legacy.sync(ident,old_local,old_remote)
            if record["status"]!="synced":
                self.statuses[ident]={"status":record["status"],"conflicts":len(record.get("conflicts",[]))}
                return info
            merged=sync_local(admin)
            if merged["status"]!="synced" or not merged.get("history",{"done":True})["done"]:raise StaleReplica("Legacy administrator merge or history is pending")
            baseline=master.read()
            expected=token(baseline)
            if token(old_remote.read())!=expected or token(old_local.read())!=expected:
                raise StaleReplica("Legacy links have not converged")
            # Preserve public logical versions on the actual canonical Git
            # repository before the old shared project is archived.
            if not synchronize(master,old_remote,baseline)["done"]:
                raise StaleReplica("Legacy history is still transferring")
            info=self._star_info(control,ident)
            if info["state"]!="legacy":raise StaleReplica("Legacy registration changed")
            write_json(path,{"baseline":baseline,"keys":info["keys"]})
            info=control.call("star-activate",id=ident,name=name,title=baseline["state"]["title"],expected=expected,keys=info["keys"])
        if info["state"]=="star" and path.is_file():
            checkpoint=json.loads(path.read_bytes())
            for key in checkpoint["keys"]:
                self.star.adopt_cutover(local_id,key,checkpoint["baseline"])
        return info

    @staticmethod
    def _summary(record):
        return {"status":record["status"],"conflicts":len(record.get("conflicts",[]) or []),
                **({"history":record["history"]} if "history" in record else {})}

    def _native_peer(self, control, ident, key, master, **kwargs):
        remote=RemoteEndpoint(control,ident,master.document.filename.parent.name,self.validator,native=True,account=key)
        result=self.star.sync(self.local_identity(ident),key,master,remote,**kwargs)
        if not kwargs.get("preview"):
            from replica_sync import token
            control.call("star-status",id=ident,account=key,result=self._summary(result),expected=token(result.get("base")))
        return result

    def sync_native_document(self, ident):
        if not self.native or self.paused or self.stop_event.is_set() or not self.supervisor.running() or not self.supervisor.public_enabled:return
        if ident not in self.catalog():return
        from star_sync import document_merge_lock
        control=self.supervisor.control
        try:
            with document_merge_lock(self.local_identity(ident)):
                master=self._canonical(ident)
                info=self._cutover(control,ident,master,self._star_info(control,ident))
                if info["state"]!="star":return
                statuses=[]
                histories=[]
                for key in info["keys"]:
                    if self.stop_event.is_set() or self.paused or control is not self.supervisor.control:break
                    try:
                        result=self._native_peer(control,ident,key,master,include_history=False)
                        summary=self._summary(result)
                        statuses.append(summary)
                        if result["status"]=="synced":histories.append((key,result,summary))
                    except StaleReplica:
                        statuses.append({"status":"waiting","conflicts":0})
                    except Exception as exc:
                        statuses.append({"status":"error","conflicts":0})
                        print("Public account sync:",type(exc).__name__,str(exc),flush=True)
                # Finish content for every peer before performing history
                # backfill. A slow archive must not delay a new account's
                # first open or another account's current source update.
                from replica_versions import synchronize
                from replica_sync import token
                for key,result,summary in histories:
                    if self.stop_event.is_set() or self.paused or control is not self.supervisor.control:break
                    remote=RemoteEndpoint(control,ident,master.document.filename.parent.name,self.validator,native=True,account=key)
                    try:
                        base=result["base"]
                        if token(master.read())!=token(base):continue
                        history=synchronize(master,remote,base)
                        summary["history"]=history
                        control.call("star-status",id=ident,account=key,result=summary,expected=token(base))
                    except StaleReplica:
                        summary["history"]={"done":False,"incoming":None,"remaining":None}
                    except Exception as exc:
                        summary["history"]={"done":False,"incoming":None,"remaining":None}
                        print("Public account history:",type(exc).__name__,str(exc),flush=True)
                priority={"error":0,"paused":1,"conflict":1,"interrupted":1,"missing":2,"uninitialized":2,"applying":3,"retrying":3,"waiting":3,"synced":4}
                status=min(statuses,key=lambda r:priority.get(r["status"],0)) if statuses else {"status":"synced","conflicts":0}
                summary={**status,"conflicts":sum(r["conflicts"] for r in statuses)}
                previous=self.statuses.get(ident,{})
                if {k:v for k,v in previous.items() if k!="updated"}!=summary:
                    self.statuses[ident]={**summary,"updated":time.time()}
                    self.notify()
        except StaleReplica:
            self.statuses[ident]={"status":"waiting","conflicts":0}
        except Exception as exc:
            self.statuses[ident]={"status":"error","error":type(exc).__name__}
            print("Native document sync:",type(exc).__name__,str(exc),flush=True)

    def review_native_account(self, ident, key, choices=None, versions=None):
        from star_sync import document_merge_lock
        if self.paused and choices is not None:raise RuntimeError("Synchronization paused")
        control=self.supervisor.control
        with document_merge_lock(self.local_identity(ident)):
            info=self._star_info(control,ident)
            if info["state"]!="star":
                return control.call("account-sync-review",id=ident,key=key,**({"choices":choices,"versions":versions} if choices is not None else {}))
            if key not in info["keys"]:raise ValueError("Unknown account replica")
            master=self._canonical(ident)
            result=self._native_peer(control,ident,key,master,choices=choices,expected=versions,preview=choices is None)
        if choices is not None:self.request_sync(self.local_identity(ident))
        return result

    def endpoints(self, ident):
        catalog = self.catalog()
        if ident not in catalog:
            raise ValueError("Unknown registered document")
        if not self.supervisor.running():
            raise RuntimeError("Public replica is offline")
        doc = self.get_document(ident)
        local = document_endpoint(doc, user_dir()/"private-replica-resources"/ident, incoming_public=True)
        remote = RemoteEndpoint(self.supervisor.control, ident, Path(catalog[ident]).name, self.validator, native=doc._tex is not None)
        return local, remote

    def update_visibility(self):
        """Access policy only; no replica or synchronization state is removed."""
        with self.lock:
            if self.supervisor.running():
                self.supervisor.control.call('visibility',ids=sorted(self.visibility()))

    def sync_once(self):
        if self.paused:return
        if getattr(self,'native',False):
            for ident in self.catalog():self.request_sync(self.local_identity(ident))
            return
        control = self.supervisor.control
        catalog = self.catalog()
        remote_ids = control.call("status")["documents"]
        if not isinstance(remote_ids,list) or any(not isinstance(i,str) or not ID.fullmatch(i) for i in remote_ids):
            raise RuntimeError("Invalid public catalog")
        self.update_visibility()
        for ident in catalog:
            if self.stop_event.is_set() or self.paused:
                return
            try:
                endpoints=self.endpoints(ident)
                before=self.coordinator.status(ident)
                record = self.coordinator.sync(ident, *endpoints)
                self.statuses[ident] = {"status": record["status"], "conflicts": len(record.get("conflicts", [])), "updated": time.time(), **({'history':record['history']} if 'history' in record else {})}
                if record["status"] == "synced" and record != before:
                    self.notify()
            except StaleReplica:
                self.statuses[ident] = {"status":"waiting"}
            except Exception as exc:
                self.statuses[ident] = {"status": "error", "error": type(exc).__name__}
        self.statuses = {i:v for i,v in self.statuses.items() if i in catalog}

    def publish_document(self, ident):
        with self.lock:
            cfg=collaboration.config()
            if not cfg["enabled"]:return
            if not self.supervisor.running():self.configure(cfg)
            if self.native:
                self.request_sync(self.local_identity(ident))
                self.update_visibility()
                return
            # Already provisioned documents are continuously synchronized,
            # whether visible or not. Reopening only changes access policy.
            if ident in self.supervisor.control.call('status')['documents']:
                self.update_visibility()
                return
            if self.paused:raise RuntimeError("Synchronization paused; cannot provision a new replica")
            record=self.coordinator.sync(ident,*self.endpoints(ident))
            self.statuses[ident]={"status":record["status"],"conflicts":len(record.get("conflicts",[])),**({'history':record['history']} if 'history' in record else {})}
            if record["status"] not in ("synced","paused","interrupted"):
                raise RuntimeError("Public replica not ready")
            self.update_visibility()

    def account(self, action, **values):
        with self.lock:
            if not self.supervisor.running():
                cfg = collaboration.config()
                if cfg["enabled"] or self.supervisor.meta.is_file():
                    self.configure(cfg)
                else:
                    return None
            return self.supervisor.control.call(action, **values)

    def observed_url(self):
        with self.lock:
            if not self.supervisor.running():
                return ""
            value = self.supervisor.control.call("status").get("observedUrl", "")
            return collaboration.validate_url(value)

    def review(self, ident, choices=None, versions=None):
        if self.native:
            from star_sync import document_merge_lock
            with document_merge_lock(self.local_identity(ident)):
                if self._star_info(self.supervisor.control,ident)["state"]=="star":
                    raise ValueError("Review the individual account conflict")
                if self.paused and choices is not None:raise RuntimeError("Synchronization paused")
                endpoints=self.endpoints(ident)
                legacy=Coordinator(self.coordinator.directory,self.validator)
                if choices is None:return legacy.preview(ident,*endpoints)
                record=legacy.sync(ident,*endpoints,choices=choices,expected=versions)
                self.statuses[ident]=self._summary(record)
                self.request_sync(self.local_identity(ident))
                return self.statuses[ident]
        with self.lock:
            if self.paused and choices is not None:raise RuntimeError("Synchronization paused")
            endpoints = self.endpoints(ident)
            if choices is None:
                return self.coordinator.preview(ident, *endpoints)
            record = self.coordinator.sync(ident, *endpoints, choices=choices, expected=versions)
            self.statuses[ident] = {"status": record["status"], "conflicts": len(record.get("conflicts", [])), **({'history':record['history']} if 'history' in record else {})}
            self.notify()
            return self.statuses[ident]

    def rebuild(self):
        with self.lock:
            if migration_freeze() is not None:raise RuntimeError("Cannot rebuild the public replica during native migration")
            # Rotate the isolation identity and use fresh account storage.
            # Never reuse untrusted executable files, history, or credentials.
            self.paused = True
            self.supervisor.stop()
            self.supervisor.start(collaboration.config(), reset=True)
            old = self.coordinator.directory
            if old.exists():
                old.rename(old.with_name(old.name + "-old-" + secrets.token_hex(8)))
            if self.native:
                for name in ("star-sync","star-cutover"):
                    root=user_dir()/name
                    if root.exists():root.rename(root.with_name(name+"-old-"+secrets.token_hex(8)))
            self.statuses.clear()
            self.paused = False
            self.sync_once()

    def close(self):
        self.stop_event.set()
        with self.lock:
            self.supervisor.stop()
        if self.thread is not None and self.thread is not threading.current_thread():
            self.thread.join(timeout=12)
