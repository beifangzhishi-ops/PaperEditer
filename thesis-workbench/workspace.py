"""Shared editor body syntax, atomic byte replacement and save timings."""
import contextlib
import contextvars
import json
import os
import re
import time
import uuid

OBJECT = re.compile(r"^:::(equation|figure|table)\s+([^\s]+)(?:[ \t]+([^\n]*))?\r?\n([\s\S]*?)^:::[ \t]*$", re.M)
IMAGE = re.compile(r'!\[([^\]]*)\]\((/assets/[^\s)]+)(?:\s+"([^"]*)")?\)')


SAVE_TIMING = contextvars.ContextVar("save_timing", default=None)


def save_mark(stage):
    trace=SAVE_TIMING.get()
    if trace is not None:
        now=time.perf_counter()
        trace["phases"].append([stage,round((now-trace["last"])*1000,2)])
        trace["last"]=now


def save_fields(**fields):
    trace=SAVE_TIMING.get()
    if trace is not None:trace["fields"].update(fields)


@contextlib.contextmanager
def save_profile(kind,ident,**fields):
    started=time.perf_counter()
    trace={"last":started,"phases":[],"fields":fields}
    token=SAVE_TIMING.set(trace)
    try:
        yield
    except BaseException as exc:
        save_fields(error_type=type(exc).__name__)
        raise
    finally:
        save_mark("finish")
        SAVE_TIMING.reset(token)
        print("Native save profile:",json.dumps({
            "document":ident,"kind":kind,
            **fields,"total_ms":round((trace["last"]-started)*1000,2),
            "phases_ms":trace["phases"],
        }),flush=True)


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def replace_bytes(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name("." + path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        with temp.open("xb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        for attempt in range(5):
            try:
                os.replace(temp, path)
                break
            except PermissionError as exc:
                if os.name!="nt" or getattr(exc,"winerror",None) not in (5,32,33) or attempt==4:
                    raise
                time.sleep(0.02*(attempt+1))
    finally:
        temp.unlink(missing_ok=True)
