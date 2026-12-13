"""Stable private account identity used by replica paths and RPC validation."""
import hashlib
import re

KEY=re.compile(r"[0-9a-f]{64}")

def account_key(actor):
    return hashlib.sha256(actor["id"].encode("utf-8")).hexdigest()
