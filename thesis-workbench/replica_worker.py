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
import shutil
import stat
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
import server
import document
from document import create_document
from local_runtime import user_dir, write_json
from replica_sync import DocumentEndpoint, HASH, ID, MAX_IMAGE, StaleReplica, image_bytes, token, validate
from replica_transport import MAX_RPC

CONTROL_SECRET = os.environ.get("PAPEREDITER_REPLICA_CONTROL", "")
ROOT = user_dir() / "replicas"
SYNC_LOCK = threading.RLock()


def document_id(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise ValueError("Invalid replica ID")
    return value


def get_endpoint(ident):
    with server.LOCK:
        if ident not in server.registered_documents():
            return None
        doc = server.public_document(ident)
    return DocumentEndpoint(doc, ROOT / ident / "resources")


def cached_image(ident, digest):
    if not isinstance(digest, str) or not HASH.fullmatch(digest):
        raise ValueError("Invalid image digest")
    path = ROOT / ident / "incoming" / digest
    if path.is_file() and path.stat().st_size <= MAX_IMAGE:
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() == digest:
            return data
    endpoint = get_endpoint(ident)
    return endpoint.image(digest) if endpoint else None


def name_check(value):
    if not isinstance(value, str) or len(value) > 240 or not re.fullmatch(r'[^\\/:*?"<>|\x00-\x1f]+\.json', value, re.I) or value.startswith("."):
        raise ValueError("Invalid replica filename")
    return value


def create_replica(ident, name, snapshot):
    name = name_check(name)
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
        doc = create_document(directory/name, server.validate_document_state, initial, record_id=ident)
        server.record_workspace(doc.filename, activate=False, rid=ident)
        server.PUBLIC_DOCS[ident] = doc
    return DocumentEndpoint(doc, resource_dir)

def remove_replica(ident, expected, history_expected=None):
    """Only disposable worker data; never touches the trusted master or its history."""
    with server.LOCK:
        endpoint=get_endpoint(ident)
        if token(endpoint.read() if endpoint else None)!=expected:
            raise StaleReplica("Replica revision changed")
        if history_expected is not None and (endpoint is None or endpoint.history_catalog()['stamp']!=history_expected):
            raise StaleReplica('Replica history changed')
        filename=server.registered_documents().get(ident)
        if filename:
            server.forget_workspace(filename)
            server.PUBLIC_DOCS.pop(ident,None)
        def writable_remove(func,path,exc):
            os.chmod(path,stat.S_IWRITE|stat.S_IREAD)
            func(path)
        with document.history_index() as index:
            index.pop(ident,None)
        for path in (ROOT/ident,document.history_root()/(ident+".git")):
            if path.exists():shutil.rmtree(path,onerror=writable_remove)
    server.notify_change()

class ReplicaPublicHandler(server.PublicHandler):
    def do_POST(self):
        # Serialize public saves and MCP calls with revision-checked revocation.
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
            with SYNC_LOCK:
                result = self.dispatch(payload)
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
        if action == "status":
            return {"documents": sorted(server.registered_documents()), "observedUrl": collaboration.observed_url(),
                    "accounts": collaboration.Accounts().listing()}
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
        if action == "read":
            endpoint = get_endpoint(ident)
            return endpoint.read() if endpoint else None
        if action.startswith('history-'):
            from replica_versions import packed, unpacked
            endpoint=get_endpoint(ident)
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
                endpoint.history_put(unpacked(payload['page']),lambda version,digest:cached_image(ident,digest))
                return {'ok':True}
            if action=='history-publish':
                endpoint.history_publish(payload['expected'],unpacked(payload['entries']))
                server.notify_change()
                return {'ok':True}
            raise ValueError('Unknown history action')
        if action == "image":
            data = cached_image(ident, payload["digest"])
            return data if data is not None else MISSING
        if action == "missing-images":
            digests = payload["digests"]
            if not isinstance(digests, list) or len(digests) > 20000:
                raise ValueError("Invalid image list")
            return [h for h in digests if cached_image(ident, h) is None]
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
            snapshot = validate(payload["snapshot"], server.validate_document_state)
            endpoint = get_endpoint(ident)
            if endpoint is None:
                if payload["expected"] is not None:
                    raise StaleReplica("Replica missing")
                endpoint = create_replica(ident, payload["name"], snapshot)
            else:
                endpoint.compare_and_swap(payload["expected"], snapshot, lambda h:cached_image(ident, h))
            if token(endpoint.read()) != token(snapshot):
                raise RuntimeError("Replica did not retain desired snapshot")
            server.notify_change()
            return {"ok": True}
        if action == "unpublish":
            remove_replica(ident,payload["expected"],payload.get('historyExpected'))
            return {"ok": True}
        if action == "hide":
            with server.LOCK:
                filename=server.registered_documents().get(ident)
                if filename:
                    server.forget_workspace(filename)
                    server.PUBLIC_DOCS.pop(ident,None)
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
    control = delegated_server(sockets["control"], ControlHandler)
    public = delegated_server(sockets["public"], ReplicaPublicHandler) if sockets.get("public") else None
    if public:
        server.PUBLIC_HTTP = public
        threading.Thread(target=public.serve_forever, daemon=True).start()
    threading.Thread(target=server.warm_history_indexes, daemon=True).start()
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
