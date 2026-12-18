"""Stable private account identity used by replica paths and RPC validation."""
import hashlib
import re

KEY=re.compile(r"[0-9a-f]{64}")

def account_key(actor):
    return hashlib.sha256(actor["id"].encode("utf-8")).hexdigest()


def valid_resolution(value):
    return value in ("local","remote") or (isinstance(value,dict) and set(value)=={"text"} and isinstance(value["text"],str))

def record_resolution(ident,side,key,payload,result):
    if result["status"]!="synced" or not payload.get("choices") or payload.get("previewOnly"):return
    import json,sqlite3,contextlib
    from local_runtime import user_dir
    row={"document":ident,"side":side,"key":key,"versions":payload["versions"],
         "choices":{k:"merged" if isinstance(v,dict) else v for k,v in payload["choices"].items()},
         "status":"synced"}
    try:
        with contextlib.closing(sqlite3.connect(user_dir()/"sync-resolutions.sqlite")) as db,db:
            db.execute("CREATE TABLE IF NOT EXISTS resolutions (data TEXT NOT NULL)")
            db.execute("INSERT INTO resolutions VALUES (?)",(json.dumps(row),))
    except sqlite3.Error as exc:
        print("Resolution history:",exc,flush=True)


def resolution_history():
    import json,sqlite3,contextlib
    from local_runtime import user_dir
    path=user_dir()/"sync-resolutions.sqlite"
    if not path.exists():return []
    with contextlib.closing(sqlite3.connect(path)) as db:
        return [json.loads(r[0]) for r in db.execute("SELECT data FROM resolutions ORDER BY rowid DESC")]
