"""Bounded data-only loopback transport from the trusted host to its replica.

Never follows redirects or accepts a peer-supplied path, URL or Git repository.
The worker receives a separate host-delegated listener for control RPC.
"""
import base64
import http.client
import json
from pathlib import Path

from replica_sync import HASH, ID, MAX_IMAGE, MAX_STATE, StaleReplica, validate

MAX_RPC = 48 * 1024 * 1024


class ControlError(RuntimeError):
    pass


class ControlClient:
    def __init__(self, port, secret):
        self.port, self.secret = port, secret

    def call(self, action, *, binary=False, missing=False, timeout=30, **values):
        raw = json.dumps({"action": action, **values}, ensure_ascii=False).encode()
        if len(raw) > MAX_RPC:
            raise ValueError("Replica RPC request too large")
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request("POST", "/control", raw, {"Authorization": "Bearer " + self.secret,
                                                     "Content-Type": "application/json", "Connection": "close"})
            response = conn.getresponse()
            limit = MAX_IMAGE if binary else MAX_RPC
            if response.status == 404 and missing:
                return None
            if response.status == 409:
                raise StaleReplica("Replica revision changed")
            if response.status != 200:
                # Remote error text is untrusted; avoid leaking it into logs
                # or treating it as an instruction or path.
                raise ControlError("Replica control HTTP " + str(response.status))
            data = response.read(limit+1)
            if len(data) > limit:
                raise ControlError("Replica RPC response too large")
            return data if binary else json.loads(data)
        finally:
            conn.close()


class AccountControl:
    """Bind a validated account identity to document-only RPC calls."""
    def __init__(self, control, key):
        import re
        if not isinstance(key,str) or not re.fullmatch(r"[0-9a-f]{64}",key):
            raise ValueError("Invalid replica account key")
        self.control,self.key=control,key

    def call(self, action, **values):
        if "id" not in values or "account" in values:
            raise ValueError("Account RPC requires a document identity")
        return self.control.call(action, account=self.key, **values)


class RemoteEndpoint:
    def __init__(self, control, ident, name, validator, *, native=False, account=None):
        if not ID.fullmatch(ident):
            raise ValueError("Invalid replica ID")
        self.control, self.ident, self.name, self.validator = (AccountControl(control,account) if account is not None else control), ident, name, validator
        self.native = native

    def read(self):
        value = self.control.call("read", id=self.ident)
        if value is not None:
            validate(value, self.validator)
        return value

    def history_catalog(self):
        from replica_versions import checked_entries
        value=self.control.call('history-catalog',id=self.ident)
        if not isinstance(value,dict) or set(value)!={'stamp','head','entries','pending'} or not isinstance(value['stamp'],str) or not HASH.fullmatch(value['stamp']):
            raise ControlError('Invalid replica history catalog')
        checked_entries(value['entries']);checked_entries(value['pending'])
        return value

    def history_missing(self, ids):
        result=self.control.call('history-missing',id=self.ident,ids=ids)
        if not isinstance(result,list) or len(set(result))!=len(result) or any(i not in ids for i in result):
            raise ControlError('Invalid replica history missing list')
        return result

    def history_get(self, ids):
        from replica_versions import unpacked
        values=unpacked(self.control.call('history-get',id=self.ident,ids=ids,timeout=180))
        if not isinstance(values,list) or [v.get('id') for v in values]!=ids:
            raise ControlError('Invalid replica history page')
        return values

    def history_image(self, ident, digest):
        from replica_versions import OID
        if not OID.fullmatch(ident) or not HASH.fullmatch(digest):raise ValueError('Invalid history image')
        return self.control.call('history-image',id=self.ident,version=ident,digest=digest,binary=True,missing=True)

    def history_put(self, values, image):
        from replica_versions import packed
        from replica_sync import image_bytes
        resources={h:(v['id'],name) for v in values for name,h in v['snapshot']['images'].items()}
        missing=self.control.call('history-missing-images',id=self.ident,resources={h:name for h,(_,name) in resources.items()})
        if not isinstance(missing,list) or any(h not in resources for h in missing):raise ControlError('Invalid history resource list')
        for h in set(missing):
            ident,name=resources[h]
            data=image_bytes(image(ident,h),h,name)
            self.control.call('put-image',id=self.ident,name=name,digest=h,data=base64.b64encode(data).decode('ascii'))
        self.control.call('history-put',id=self.ident,page=packed(values),timeout=180)

    def history_publish(self, expected, entries):
        from replica_versions import packed
        self.control.call('history-publish',id=self.ident,expected=expected,entries=packed(entries),timeout=120)

    def image(self, digest):
        if not HASH.fullmatch(digest):
            raise ValueError("Invalid image digest")
        return self.control.call("image", id=self.ident, digest=digest, binary=True, missing=True)

    def compare_and_swap(self, expected, snapshot, image):
        validate(snapshot, self.validator)
        digests = set(snapshot["images"].values())
        missing = self.control.call("missing-images", id=self.ident, digests=sorted(digests))
        if not isinstance(missing, list) or any(not isinstance(h,str) or h not in digests for h in missing):
            raise ControlError("Invalid missing image response")
        from replica_sync import image_bytes
        names = {h: n for n, h in snapshot["images"].items()}
        for digest in set(missing):
            data = image_bytes(image(digest), digest, names[digest])
            self.control.call("put-image", id=self.ident, name=names[digest], digest=digest,
                              data=base64.b64encode(data).decode("ascii"))
        values = {"native": True} if self.native else {}
        self.control.call("apply", id=self.ident, name=self.name, expected=expected, snapshot=snapshot, **values)

def validate_sync_operation(op):
    if op=={"action":"sync"} or op=={"action":"review"}:return
    if (not isinstance(op,dict) or op.get("action")!="review" or
            set(op)-{"action","versions","choices","previewOnly"} or
            type(op.get("previewOnly",False)) is not bool):
        raise ValueError("Invalid synchronization request")
    choices=op.get("choices")
    versions=op.get("versions")
    if (not isinstance(choices,dict) or not 0<len(choices)<=4096 or
            any(not isinstance(k,str) or len(k)>1024 or v not in ("local","remote") for k,v in choices.items()) or
            not isinstance(versions,list) or len(versions) not in (2,3) or
            any(not isinstance(v,str) or not 1<=len(v)<=128 for v in versions)):
        raise ValueError("Invalid conflict selection")
