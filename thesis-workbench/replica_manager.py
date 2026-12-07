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
from replica_sync import Coordinator, DocumentEndpoint, ID, StaleReplica, token, reconcile
from replica_transport import ControlClient, RemoteEndpoint
import replica_sandbox as sandbox

ROOT = Path(__file__).resolve().parent
PUBLIC_PY = ("server.py", "workspace.py", "document.py", "merge.py", "paragraphs.py",
             "local_runtime.py", "export_jobs.py", "export_process.py", "latex_provider.py",
             "bundles.py", "tables.py", "collaboration.py", "mcp_api.py",
             "replica_sync.py", "replica_transport.py", "replica_worker.py", "replica_entry.py", "replica_history.py", "replica_versions.py")
PUBLIC_STATIC = ("index.html", "app.js", "visual.js", "table.js", "review.js",
                 "style.css", "visual.css", "manifest.webmanifest",
                 "app-icon-192.png", "app-icon-512.png")
VENDORS = ("diff", "dompurify", "katex", "marked", "mathlive")
INTERVAL = 10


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
        version = fingerprint([ROOT/name for name in PUBLIC_PY+PUBLIC_STATIC]+[ROOT/"node_modules"/n/"package.json" for n in VENDORS])
        code = root / ("app-" + version)
        if not (code/".ready").is_file():
            code.mkdir(parents=True, exist_ok=True)
            for name in PUBLIC_PY+PUBLIC_STATIC:
                shutil.copy2(ROOT/name, code/name)
            (code/"node_modules").mkdir(exist_ok=True)
            for name in VENDORS:
                _copy_tree(ROOT/"node_modules"/name, code/"node_modules"/name, dirs_exist_ok=True)
            # Only the one built-in demo image is used by document.py.
            (code/"example-data"/"assets").mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT/"example-data"/"assets"/"demo.png", code/"example-data"/"assets"/"demo.png")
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
            self.stop()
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

    def stop(self):
        if self.process:
            self.process.close()
        self.process = self.control = None
        self.port = None
        self.public_enabled = False


class Manager:
    def __init__(self, catalog, get_document, validator, notify):
        self.supervisor = Supervisor()
        self.coordinator = Coordinator(user_dir()/"private-replica-sync", validator)
        self.catalog, self.get_document, self.validator, self.notify = catalog, get_document, validator, notify
        self.lock = threading.RLock()
        self.stop_event = threading.Event()
        self.statuses = {}
        self.closing = set()
        self.paused = False
        self.error = None
        self.thread = None

    def configure(self, config):
        with self.lock:
            if config["enabled"] or self.supervisor.meta.is_file():
                self.supervisor.configure(config)
                self.error = None
            else:
                self.supervisor.stop()

    def start_background(self):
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

    def endpoints(self, ident):
        catalog = self.catalog()
        if ident not in catalog:
            raise ValueError("Unknown registered document")
        if not self.supervisor.running():
            raise RuntimeError("Public replica is offline")
        doc = self.get_document(ident)
        local = DocumentEndpoint(doc, user_dir()/"private-replica-resources"/ident, incoming_public=True)
        remote = RemoteEndpoint(self.supervisor.control, ident, Path(catalog[ident]).name, self.validator)
        return local, remote

    def sync_once(self):
        control = self.supervisor.control
        catalog = self.catalog()
        remote_ids = control.call("status")["documents"]
        if not isinstance(remote_ids,list) or any(not isinstance(i,str) or not ID.fullmatch(i) for i in remote_ids):
            raise RuntimeError("Invalid public catalog")
        for ident in set(remote_ids)-set(catalog):
            # Revoke orphaned registrations without destroying unreviewed data.
            control.call("hide",id=ident)
        for ident in catalog:
            if self.stop_event.is_set() or self.paused:
                return
            if ident in self.closing:continue
            try:
                before=self.coordinator.status(ident)
                record = self.coordinator.sync(ident, *self.endpoints(ident))
                self.statuses[ident] = {"status": record["status"], "conflicts": len(record.get("conflicts", [])), "updated": time.time(), **({'history':record['history']} if 'history' in record else {})}
                if record["status"] == "synced" and record != before:
                    self.notify()
            except Exception as exc:
                self.statuses[ident] = {"status": "error", "error": type(exc).__name__}
        self.statuses = {i:v for i,v in self.statuses.items() if i in catalog}

    def publish_document(self, ident):
        with self.lock:
            self.closing.discard(ident)
            cfg=collaboration.config()
            if not cfg["enabled"]:return
            if not self.supervisor.running():self.configure(cfg)
            record=self.coordinator.sync(ident,*self.endpoints(ident))
            self.statuses[ident]={"status":record["status"],"conflicts":len(record.get("conflicts",[])),**({'history':record['history']} if 'history' in record else {})}
            if record["status"] not in ("synced","paused","interrupted"):
                raise RuntimeError("Public replica not ready")

    def close_share(self, ident, decision=None, versions=None, choices=None):
        """Check the last common baseline and revoke by CAS, not by stale UI state."""
        with self.lock:
            if not self.supervisor.running():
                if not self.supervisor.meta.is_file() and self.coordinator.status(ident)["status"]=="new":
                    return {"shared":False}
                self.configure(collaboration.config())
            local,remote=self.endpoints(ident)
            record=self.coordinator.status(ident)
            a,b=local.read(),remote.read()
            observed=[token(a),token(b)]
            base=record.get("base")
            dirty=b is not None and token(b)!=token(a) and (base is None or token(b)!=token(base) or bool(record.get("pending")))
            history_expected=None
            if b is not None and hasattr(local,'history_catalog') and hasattr(remote,'history_catalog'):
                from replica_versions import SYNTHETIC, merge_metadata
                la,rb=local.history_catalog(),remote.history_catalog()
                history_expected=rb['stamp']
                observed += [la['stamp'],history_expected]
                known={e['id']:e for e in la['entries']+la['pending']}
                dirty=dirty or any(e['id'] not in known and e['source'] not in SYNTHETIC|{'initial','migration','external'} for e in rb['pending'])
                dirty=dirty or any(e['id'] in known and merge_metadata(known[e['id']],e)!=known[e['id']] for e in rb['entries'])
            if decision is not None and (decision not in ("merge","discard") or versions!=observed):
                raise StaleReplica("Document changed; check sharing again")
            if dirty and decision is None:
                conflicts=[]
                if base is not None:
                    _,conflicts=reconcile(base,a,b,self.validator,blocked_images=local.blocked_images())
                self.closing.add(ident)
                return {"shared":True,"requiresDecision":True,"versions":observed,"conflicts":conflicts,"canMerge":base is not None}
            expected=observed[1]
            if dirty and decision=="merge":
                if base is None:raise ValueError("No common synchronization baseline")
                record=self.coordinator.sync(ident,local,remote,choices=choices or {},expected=observed[:2])
                if record["status"]!="synced":
                    raise StaleReplica("Merge not completed; check sharing again")
                if record.get('history') and record['history'].get('incoming')!=0:
                    raise StaleReplica('Public history has not finished importing; check sharing again')
                expected=token(record["base"])
                if history_expected is not None:
                    # Do not revoke any edit made after the merge. A full
                    # outgoing backfill is not needed when closing sharing.
                    la,rb=local.history_catalog(),remote.history_catalog()
                    known={e['id']:e for e in la['entries']+la['pending']}
                    if any(e['id'] not in known and e['source'] not in SYNTHETIC|{'initial','migration','external'} for e in rb['pending']) or any(e['id'] in known and merge_metadata(known[e['id']],e)!=known[e['id']] for e in rb['entries']):
                        raise StaleReplica('Public history changed; check sharing again')
                    history_expected=rb['stamp']
            if b is None and record.get("pending"):
                raise RuntimeError("Public replica missing during synchronization")
            self.supervisor.control.call("unpublish",id=ident,expected=expected,**({'historyExpected':history_expected} if history_expected is not None else {}))
            self.coordinator._path(ident).unlink(missing_ok=True)
            self.statuses.pop(ident,None)
            self.closing.discard(ident)
            self.notify()
            return {"shared":False}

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
        with self.lock:
            if ident in self.closing:raise ValueError("Finish or cancel closing document sharing first")
            endpoints = self.endpoints(ident)
            if choices is None:
                return self.coordinator.preview(ident, *endpoints)
            record = self.coordinator.sync(ident, *endpoints, choices=choices, expected=versions)
            self.statuses[ident] = {"status": record["status"], "conflicts": len(record.get("conflicts", [])), **({'history':record['history']} if 'history' in record else {})}
            self.notify()
            return self.statuses[ident]

    def rebuild(self):
        with self.lock:
            # Rotate the isolation identity and use fresh account storage.
            # Never reuse untrusted executable files, history, or credentials.
            self.paused = True
            self.supervisor.stop()
            self.supervisor.start(collaboration.config(), reset=True)
            old = self.coordinator.directory
            if old.exists():
                old.rename(old.with_name(old.name + "-old-" + secrets.token_hex(8)))
            self.statuses.clear()
            self.paused = False
            self.sync_once()

    def close(self):
        self.stop_event.set()
        with self.lock:
            self.supervisor.stop()
