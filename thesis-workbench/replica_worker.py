"""Untrusted-side public PE worker. Launched only inside the replica sandbox."""
import base64
import contextlib
import copy
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import socket
import sys
import threading
import traceback
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Python -I excludes the script directory. Only the immutable staged code
# directory is added, never the writable profile or working directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import collaboration
import collab_branches
import server
import document
from document import create_document
from local_runtime import user_dir, write_json
from replica_sync import document_endpoint, HASH, ID, MAX_IMAGE, StaleReplica, image_bytes, token, validate
from replica_transport import MAX_RPC

CONTROL_SECRET = os.environ.get("PAPEREDITER_REPLICA_CONTROL", "")
ROOT = user_dir() / "replicas"
SYNC_LOCK = threading.RLock()
RPC_LOCKS = {}
RPC_LOCK_GUARD = threading.Lock()

def rpc_lock(payload):
    ident=payload.get('id')
    if isinstance(ident,str) and ID.fullmatch(ident):
        with RPC_LOCK_GUARD:return RPC_LOCKS.setdefault(ident,threading.RLock())
    return SYNC_LOCK


def document_id(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise ValueError("Invalid replica ID")
    return value


def get_endpoint(ident, account=None):
    from account_replicas import public_accounts, account_folder, star_registration
    with server.LOCK:
        if ident not in server.registered_documents():
            return None
        star=star_registration(ident) if document.ISOLATED_HISTORY else None
        if account is not None:
            if not document.ISOLATED_HISTORY or not isinstance(account,str) or not collab_branches.KEY.fullmatch(account):
                raise ValueError("Invalid native account endpoint")
            actor=next((a for a in public_accounts(ident,pending=True) if collab_branches.account_key(a)==account),None)
            if actor is None:return None
            if star:
                doc=server.star_account_document(ident,actor,wait=False)
                if doc is None:return None
            else:
                shared=server.registered_document(ident)
                if shared._tex is None:raise ValueError("Invalid native account endpoint")
                doc=server.public_account_document(shared,actor)
            return document_endpoint(doc, account_folder(ident,actor)/"resources")
        if star:raise ValueError("Star document has no shared endpoint")
        doc=server.registered_document(ident)
    return document_endpoint(doc, ROOT / ident / "resources")


def star_info(ident):
    from account_replicas import star_registration, public_accounts
    filename=server.registered_documents().get(ident)
    star=star_registration(ident)
    # A crash between virtual registration and metadata publication must
    # not turn a new document into a nonexistent legacy worktree.
    legacy=filename is not None and Path(filename).is_file()
    return {"state":"star" if star else "legacy" if legacy else "new",
            "keys":sorted(collab_branches.account_key(a) for a in public_accounts(ident,pending=True))}


def register_star_document(ident, name, title):
    """Register a new metadata-only public document without rewriting old data."""
    from account_replicas import register_star, _lock
    if not document.ISOLATED_HISTORY:raise ValueError("Native runtime required")
    with server.LOCK, _lock(("public",ident)):
        info=star_info(ident)
        if info["state"]=="star":return info
        if info["state"]!="new" or info["keys"]:
            raise ValueError("Existing replica registration cannot be replaced")
        register_star(ident,name,title)
        server.PUBLIC_DOCS.pop(ident,None)
        server.notify_change()
        return star_info(ident)


def create_star_peer(ident, account, snapshot):
    from account_replicas import public_accounts, provision_star_account, account_folder
    if not server.public_star_metadata(ident):raise ValueError("Star registration required")
    actor=next((a for a in public_accounts(ident,pending=True) if collab_branches.account_key(a)==account),None)
    if actor is None:raise StaleReplica("Unknown account provisioning request")
    with server.LOCK:
        filename=server.registered_documents()[ident]
        doc=provision_star_account(ident,filename,server.validate_document_state,actor,snapshot,
                                   lambda h:cached_image(ident,h,account))
        if doc is None:raise RuntimeError("Account provisioning incomplete")
        server.ACCOUNT_DOCS[(ident,account)]=doc
        doc._account_commit_callback=server.request_account_sync
        # The first commit is a receiver-created baseline, not a human edit.
        with collab_branches.editor_scope(False), collaboration.as_actor(None), doc.transaction() as current:
            if not doc.record(current,"Initial account version","initial",background=True,force=True) or doc.history.pending_reason:
                raise StaleReplica("Account initial history pending")
        server.request_account_sync(ident)
        return document_endpoint(doc,account_folder(ident,actor)/"resources")


def cached_image(ident, digest, account=None):
    if not isinstance(digest, str) or not HASH.fullmatch(digest):
        raise ValueError("Invalid image digest")
    path = ROOT / ident / "incoming" / digest
    if path.is_file() and path.stat().st_size <= MAX_IMAGE:
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() == digest:
            return data
    endpoint = get_endpoint(ident, account)
    return endpoint.image(digest) if endpoint else None


def name_check(value):
    if not isinstance(value, str) or len(value) > 240 or not re.fullmatch(r'[^\\/:*?"<>|\x00-\x1f]+\.json', value, re.I) or value.startswith("."):
        raise ValueError("Invalid replica filename")
    return value


def create_replica(ident, name, snapshot, *, native=False):
    ident = document_id(ident)
    if type(native) is not bool:raise ValueError("Invalid replica storage kind")
    if native:
        if not isinstance(name,str) or not 1 <= len(name) <= 240 or any(ord(c)<32 for c in name):
            raise ValueError("Invalid native replica name")
    else:name = name_check(name)
    directory = ROOT / ident
    directory.mkdir(parents=True, exist_ok=True)
    resource_dir = directory / "resources"
    resource_dir.mkdir(exist_ok=True)
    initial = copy.deepcopy(snapshot["state"])
    if initial["title"] == "":
        initial.pop("title")
    initial["paragraphs"] = copy.deepcopy(snapshot["paragraphs"])
    initial["assets"] = {}
    initial["assetHashes"] = {}
    for key, digest in snapshot["images"].items():
        data = image_bytes(cached_image(ident, digest), digest, key)
        path = resource_dir / (digest + Path(key).suffix.lower())
        if not path.exists():
            with path.open("xb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
        elif hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError("Replica resource collision")
        initial["assets"][key] = str(path)
        initial["assetHashes"][key] = digest
    with server.LOCK:
        entry = directory/"native"/"main.tex" if native else directory/name
        doc = create_document(entry, server.validate_document_state, initial, record_id=ident)
        server.record_workspace(doc.filename, activate=False, rid=ident)
        server.PUBLIC_DOCS[ident] = doc
    return document_endpoint(doc, resource_dir)


class ReplicaPublicHandler(server.PublicHandler):
    def do_POST(self):
        # Serialize public saves with revision-checked revocation.
        with SYNC_LOCK:
            return super().do_POST()


def account_action(payload):
    accounts = collaboration.Accounts()
    action = payload["action"]
    if action == "accounts":
        return accounts.listing()
    if action == "credentials":
        ident = payload.get("id")
        if ident is not None:
            document_id(ident)
        return accounts.credentials(ident)
    if action == "account-create":
        accounts.create(payload["name"], payload["password"])
        return accounts.listing()
    if action == "account-update":
        accounts.update(document_id(payload["id"]), **{k: payload[k] for k in ("name", "password", "enabled") if k in payload})
        return accounts.listing()
    raise ValueError("Invalid account action")


class ControlHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, fmt, *args):
        # Never log control credentials or request payloads.
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def send(self, status, value, *, binary=False):
        raw = value if binary else json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/octet-stream" if binary else "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        if self.path != "/control" or not CONTROL_SECRET or not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + CONTROL_SECRET):
            return self.send(404, {"error": "Not found"})
        try:
            if self.headers.get("Content-Type") != "application/json" or self.headers.get("Transfer-Encoding"):
                raise ValueError("Invalid content type")
            n = int(self.headers.get("Content-Length", "0"))
            if not 0 < n <= MAX_RPC:
                raise ValueError("Invalid size")
            payload = json.loads(self.rfile.read(n))
            if payload.get('action')=='account-events':
                result=self.dispatch(payload)
            else:
                with rpc_lock(payload):result=self.dispatch(payload)
            if isinstance(result, bytes):
                return self.send(200, result, binary=True)
            if result is MISSING:
                return self.send(404, {"error": "Missing image"})
            self.send(200, result)
        except StaleReplica:
            self.send(409, {"error": "Revision changed"})
        except (OSError, ValueError, KeyError, TypeError, RuntimeError):
            # Details remain inside the untrusted runtime; the host treats
            # the result as a failed synchronization, not a command.
            with contextlib.suppress(OSError):
                (user_dir()/"worker-error.log").write_text(traceback.format_exc(),encoding="utf-8")
            self.send(400, {"error": "Invalid replica request"})

    def dispatch(self, payload):
        action = payload["action"]
        if action == "account-events":
            return server.account_sync_events(payload.get("cursor"))
        if action == "star-info":
            return star_info(document_id(payload["id"]))
        if action == "star-register":
            return register_star_document(document_id(payload["id"]),payload["name"],payload["title"])
        if action == "star-status":
            ident=document_id(payload["id"])
            key=payload["account"]
            if not isinstance(key,str) or not collab_branches.KEY.fullmatch(key):raise ValueError("Invalid account")
            from account_replicas import public_accounts
            actor=next((a for a in public_accounts(ident) if collab_branches.account_key(a)==key),None)
            if actor is None:raise StaleReplica("Unknown account")
            doc=server.star_account_document(ident,actor,wait=False)
            if doc is None:raise StaleReplica("Account is missing")
            result=payload["result"]
            if not isinstance(result,dict) or set(result)-{"status","conflicts","history"}:raise ValueError("Invalid sync status")
            if result.get("status") not in ("synced","waiting","paused","conflict","error","retrying","interrupted","missing","uninitialized","applying"):raise ValueError("Invalid sync status")
            count=result.get("conflicts",0)
            if type(count) is not int or not 0<=count<=100000:raise ValueError("Invalid conflict count")
            with doc.lock,doc._native_live_lock:
                status=result["status"]
                if status=="synced":
                    expected=payload.get("expected")
                    if not isinstance(expected,str) or not HASH.fullmatch(expected):raise ValueError("Invalid synchronized version")
                    try:
                        actual=token(document_endpoint(doc,ROOT/ident/"resources").read())
                        if actual!=expected:status="waiting"
                    except StaleReplica:status="waiting"
                server._account_status(doc,{"status":status,"conflicts":[None]*count,**({"history":result["history"]} if "history" in result else {})})
            return {"ok":True}
        if action == "account-peers":
            from account_replicas import public_accounts
            ident=document_id(payload["id"])
            if ident not in server.registered_documents():return {"keys":[]}
            return {"keys":sorted(collab_branches.account_key(a) for a in public_accounts(ident,pending=True))}
        if action == "account-sync-list":
            return {"items":server.account_sync_rows()}
        if action == "account-sync-review":
            return server.account_sync_review(payload,public=True)
        if action == "flush-account-sources":
            with server.POST_DRAIN:
                server.STOPPING=True
                server.POST_DRAIN.wait_for(lambda:server.ACTIVE_POSTS==0)
            try:
                server.drain_native_jobs()
                with server.LOCK:docs=server.resident_documents()
                for doc in docs:doc.flush_native_source()
            except BaseException:
                with server.POST_DRAIN:
                    server.STOPPING=False
                    server.POST_DRAIN.notify_all()
                raise
            return {"ok":True}
        if action in ("branch-list","branch-cases","branch-case","branch-review","branch-retry","branch-image"):
            result=server.recovery_request(payload,replica=True)
            return MISSING if result is None else result
        if action == "status":
            return {"documents": sorted(server.registered_documents()), "observedUrl": collaboration.observed_url(),
                    "accounts": collaboration.Accounts().listing()}
        if action == "visibility":
            ids = payload['ids']
            if not isinstance(ids,list) or len(ids)>100000:raise ValueError('Invalid visibility list')
            visible=frozenset(document_id(ident) for ident in ids)
            with server.LOCK:
                changed=visible!=server.PUBLIC_ACCESS_IDS
                server.PUBLIC_ACCESS_IDS=visible
            if changed:server.notify_change()
            return {'ok':True}
        if action == "configure":
            value = collaboration.validate_config(payload["config"])
            collaboration.save_config(value)
            return {"ok": True}
        if action.startswith("account") or action == "credentials":
            return account_action(payload)
        if action == "probe":
            private = Path(payload["canary"])
            try:
                with private.open("rb"):
                    blocked_read = False
            except OSError:
                blocked_read = True
            try:
                with private.open("r+b"):
                    blocked_write = False
            except OSError:
                blocked_write = True
            try:
                with socket.create_connection(("127.0.0.1", int(payload["port"])), timeout=1):
                    blocked_network = False
            except OSError:
                blocked_network = True
            return {"readDenied": blocked_read, "writeDenied": blocked_write, "loopbackDenied": blocked_network}
        ident = document_id(payload["id"])
        account = payload.get("account")
        if account is not None and action not in ("read","image","missing-images","put-image","apply",
                "history-catalog","history-missing","history-get","history-image","history-missing-images","history-put","history-publish"):
            raise ValueError("Invalid account endpoint action")
        if account is not None and (not isinstance(account,str) or not collab_branches.KEY.fullmatch(account)):
            raise ValueError("Invalid account identity")
        if action == "read":
            endpoint = get_endpoint(ident, account)
            return endpoint.read() if endpoint else None
        if action.startswith('history-'):
            from replica_versions import packed, unpacked
            endpoint=get_endpoint(ident, account)
            if endpoint is None:raise ValueError('Unknown replica document')
            if action=='history-catalog':return endpoint.history_catalog()
            if action=='history-missing':return endpoint.history_missing(payload['ids'])
            if action=='history-get':return packed(endpoint.history_get(payload['ids']))
            if action=='history-image':
                result=endpoint.history_image(payload['version'],payload['digest'])
                return result if result is not None else MISSING
            if action=='history-missing-images':
                from document import ASSET, IMAGE_TYPES
                resources=payload['resources']
                if not isinstance(resources,dict) or len(resources)>20000:raise ValueError('Invalid history resource map')
                missing=[]
                for digest,name in resources.items():
                    if not isinstance(digest,str) or not HASH.fullmatch(digest) or not isinstance(name,str) or not ASSET.fullmatch(name) or Path(name).suffix.lower() not in IMAGE_TYPES:raise ValueError('Invalid history resource identity')
                    target=endpoint.resources/(digest+Path(name).suffix.lower())
                    if not target.is_file() and not (ROOT/ident/'incoming'/digest).is_file():missing.append(digest)
                return missing
            if action=='history-put':
                legacy=payload.get('legacy',False)
                if type(legacy) is not bool:raise ValueError('Invalid archive format')
                endpoint.history_put(unpacked(payload['page']),lambda version,digest:cached_image(ident,digest,account),legacy=legacy)
                return {'ok':True}
            if action=='history-publish':
                endpoint.history_publish(payload['expected'],unpacked(payload['entries']))
                server.notify_change()
                return {'ok':True}
            raise ValueError('Unknown history action')
        if action == "image":
            data = cached_image(ident, payload["digest"],account)
            return data if data is not None else MISSING
        if action == "missing-images":
            digests = payload["digests"]
            if not isinstance(digests, list) or len(digests) > 20000:
                raise ValueError("Invalid image list")
            return [h for h in digests if cached_image(ident, h,account) is None]
        if action == "put-image":
            digest, name = payload["digest"], payload["name"]
            if not isinstance(digest, str) or not HASH.fullmatch(digest) or not isinstance(name, str):
                raise ValueError("Invalid image identity")
            data = image_bytes(base64.b64decode(payload["data"], validate=True), digest, name)
            directory = ROOT/ident/"incoming"
            directory.mkdir(parents=True, exist_ok=True)
            path = directory/digest
            if not path.exists():
                with path.open("xb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
            return {"ok": True}
        if action == "apply":
            if account is None and server.public_star_metadata(ident):raise ValueError("Star document has no shared endpoint")
            snapshot = validate(payload["snapshot"], server.validate_document_state)
            endpoint = get_endpoint(ident, account)
            if endpoint is None:
                if payload["expected"] is not None:
                    raise StaleReplica("Replica missing")
                if account is not None:
                    if payload.get("native") is not True:raise ValueError("Native account required")
                    endpoint=create_star_peer(ident,account,snapshot)
                else:
                    endpoint = create_replica(ident, payload["name"], snapshot, native=payload.get("native",False))
            else:
                if payload.get("native",False) != bool(endpoint.document._tex is not None):
                    raise ValueError("Replica storage kind changed; explicit migration required")
                endpoint.compare_and_swap(payload["expected"], snapshot, lambda h:cached_image(ident, h,account))
            if token(endpoint.read()) != token(snapshot):
                raise RuntimeError("Replica did not retain desired snapshot")
            server.notify_change()
            return {"ok": True}
        raise ValueError("Invalid control action")


MISSING = object()


def delegated_server(blob, handler):
    listener = socket.fromshare(base64.b64decode(blob, validate=True))
    address = listener.getsockname()
    http = server.WorkbenchServer(address, handler, bind_and_activate=False)
    http.socket.close()
    http.socket = listener
    http.server_address = address
    http.server_name, http.server_port = address[0], address[1]
    return http


def run():
    if not CONTROL_SECRET or len(CONTROL_SECRET) != 64:
        raise RuntimeError("Missing replica control token")
    handshake = Path(os.environ["PAPEREDITER_REPLICA_HANDSHAKE"])
    deadline = time.monotonic()+30
    while not handshake.exists():
        if time.monotonic() >= deadline:
            raise RuntimeError("Replica handshake timed out")
        time.sleep(.05)
    sockets = json.loads(handshake.read_bytes())
    import replica_history  # Verify the in-process dependency before listening.
    document.ISOLATED_HISTORY = True
    server.PUBLIC_ACCESS_IDS = frozenset()
    control = delegated_server(sockets["control"], ControlHandler)
    public = delegated_server(sockets["public"], ReplicaPublicHandler) if sockets.get("public") else None
    if public:
        server.PUBLIC_HTTP = public
        threading.Thread(target=public.serve_forever, daemon=True).start()
    threading.Thread(target=server.warm_history_indexes, daemon=True).start()
    threading.Thread(target=server.run_native_jobs, daemon=True).start()
    threading.Thread(target=server.scan_workspaces, daemon=True).start()
    threading.Thread(target=server.sync_account_workspaces, daemon=True).start()
    control.serve_forever()


if __name__ == "__main__":
    import traceback
    try:
        run()
    except BaseException:
        try:
            (user_dir()/"worker-error.log").write_text(traceback.format_exc(), encoding="utf-8")
        except OSError:
            pass
        raise
