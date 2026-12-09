"""Trusted native-profile public service binding. Never populated by a peer."""
import json
import re
from pathlib import Path

from local_runtime import user_dir

ID = re.compile(r"[0-9a-f]{32}")


def binding():
    path = user_dir() / "native-public.json"
    if not path.is_file():return None
    value = json.loads(path.read_bytes())
    if not isinstance(value,dict) or set(value) != {"version", "runtimeRoot", "aliases"} or value["version"] != 1:
        raise ValueError("Invalid native public binding")
    root = Path(value["runtimeRoot"])
    aliases = value["aliases"]
    if not root.is_absolute() or root.name != "public-isolation" or not isinstance(aliases,dict):
        raise ValueError("Invalid native public runtime")
    if any(not ID.fullmatch(k) or not isinstance(v,str) or not ID.fullmatch(v) for k,v in aliases.items()) or len(set(aliases.values())) != len(aliases):
        raise ValueError("Invalid native public identities")
    if any(k in aliases.values() and k != v for k,v in aliases.items()):
        raise ValueError("Overlapping native public identities")
    return value


def public_id(ident):
    value = binding()
    if value:
        return next((k for k,v in value["aliases"].items() if v == ident),ident)
    return ident


def local_id(ident):
    value = binding()
    return value["aliases"].get(ident,ident) if value else ident
