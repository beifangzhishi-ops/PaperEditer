
"""Portable document bundles. Archives contain no machine-local resource paths."""
import copy
import hashlib
import json
import re
import zipfile
from pathlib import Path
from datetime import datetime

from document import (ASSET, IMAGE_TYPES, content, revision, digest,
                      check_document, validate_annotation_locations, create_document,
                      reject_encoding_loss, purge_annotations, preserve_range_anchors, annotation_targets, annotation_locations)
from merge import merge_content
from paragraphs import rebuild, paragraph_index_valid
from collections import Counter
import tempfile
import os
from workspace import IMAGE, OBJECT, json_bytes

MAX_BYTES = 1024 * 1024 * 1024
MANIFEST = "document.json"
FORMAT = "paperediter-bundle"

def stamp():
    return datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")

def referenced_assets(state):
    return {m[2][len("/assets/"):] for n in state["thesis"] + state["blocks"]
            for m in IMAGE.finditer(n["body"])}

def active_ids(state):
    nodes = state["thesis"] + state["blocks"]
    ids = {n["id"] for n in nodes}
    ids.update(m[2] for n in nodes for m in OBJECT.finditer(n["body"]))
    ids.update(m[1] for n in nodes for m in re.finditer(r'wb-id:([^\s"]+)', n["body"]))
    ids.update(m[1] for n in nodes for m in re.finditer(r'\[\[(?:ref|eqref):([^\]]+)\]\]', n["body"]))
    return ids

def file_hash(path, cancelled=lambda: False):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for data in iter(lambda:f.read(1024*1024), b""):
            if cancelled(): raise InterruptedError("Cancelled")
            h.update(data)
    return h.hexdigest()

def referenced_sources(state, sources):
    nodes = state["thesis"] + state["blocks"]
    keys = {n.get("source") for n in nodes if isinstance(n.get("source"), str)}
    ids = {m[2] for n in nodes for m in OBJECT.finditer(n["body"])}
    return {k for k in sources if k in keys or k.split(":", 1)[0] in ids
            or k in ("refs.bib", "references.bib")}

def safe_resource_key(key):
    return (isinstance(key, str) and 0 < len(key) <= 500 and
            not key.startswith(("/", "\\")) and "\\" not in key and
            not re.match(r"^[A-Za-z]:[/\\]", key) and
            ".." not in key.split("/") and not any(ord(c) < 32 for c in key))

def write_bundle(doc, output, oid, timestamp, cancelled=lambda: False, progress=lambda n: None):
    state = content(doc)
    state["trash"] = []
    state["paragraphs"] = copy.deepcopy(doc.get("paragraphs", {}))
    deleted = {n["id"] for n in state["blocks"] if n.get("deletedAt")}
    if deleted:
        purge_annotations(state, deleted)
        state["paragraphs"] = rebuild(doc, state)
    # Paragraph indexes are kept only for active nodes.
    active = {n["id"] for n in state["thesis"] + state["blocks"]}
    state["paragraphs"] = {k:v for k,v in state["paragraphs"].items() if k in active}
    assets = referenced_assets(state)
    source_paths = dict(doc["sources"])
    for n in state["thesis"] + state["blocks"]:
        key = n.get("source")
        if key and not safe_resource_key(key):
            # An absolute original source reference becomes a portable
            # logical key; the actual host path never leaves the machine.
            if key in source_paths:
                suffix = Path(source_paths[key]).suffix.lower()
                if not re.fullmatch(r"\.[a-z0-9]{1,12}", suffix): suffix = ".bin"
                logical = "portable-source/" + digest(key.encode("utf-8")) + suffix
                source_paths[logical] = source_paths[key]
                n["source"] = logical
            else:
                n["source"] = ""
    sources = referenced_sources(state, source_paths)
    entries = []
    for group, keys in (("assets", assets), ("sources", sources)):
        for key in sorted(keys):
            registry = doc["assets"] if group == "assets" else source_paths
            if not safe_resource_key(key) or key not in registry:
                raise ValueError("Missing or invalid resource: " + str(key))
            p = Path(registry[key])
            if not p.is_file():
                raise ValueError("Missing document resource: " + key)
            entries.append((group, key, p))
    total = sum(p.stat().st_size for _,_,p in entries)
    if total > MAX_BYTES:
        raise ValueError("Document bundle exceeds size limit")
    output = Path(output)
    maps = {"assets": {}, "sources": {}}
    written = set()
    done = 0
    with zipfile.ZipFile(output, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=4) as archive:
        for group, key, p in entries:
            if cancelled(): raise InterruptedError("Export cancelled")
            h = file_hash(p, cancelled)
            if group == "assets" and doc.get("assetHashes", {}).get(key) not in (None, h):
                raise ValueError("Image changed after saved snapshot: " + key)
            suffix = p.suffix.lower()
            if not re.fullmatch(r"\.[a-z0-9]{1,12}", suffix): suffix = ".bin"
            name = "resources/" + h + suffix
            if name not in written:
                verified = hashlib.sha256()
                with p.open("rb") as f, archive.open(name, "w", force_zip64=True) as target:
                    for data in iter(lambda:f.read(1024*1024), b""):
                        if cancelled(): raise InterruptedError("Export cancelled")
                        verified.update(data)
                        target.write(data)
                        done += len(data)
                        progress(min(95, 5 + int(90 * done / max(1, total))))
                if verified.hexdigest() != h:
                    raise ValueError("Resource changed during export: " + key)
                written.add(name)
            else:
                done += p.stat().st_size
            maps[group][key] = name
        if cancelled(): raise InterruptedError("Export cancelled")
        manifest = dict(format=FORMAT, version=1, exportedAt=timestamp,
                        commit=oid, state=state, originalLabels={k:v for k,v in doc["originalLabels"].items() if k in active_ids(state)}, **maps)
        raw = json_bytes(manifest)
        if len(raw) > 32*1024*1024 or len(raw)+total > MAX_BYTES:
            raise ValueError("Document bundle exceeds size limit")
        archive.writestr(MANIFEST, raw)
    return output

def read_bundle(path):
    with zipfile.ZipFile(path) as archive:
        infos = archive.infolist()
        names = {i.filename for i in infos}
        if len(names) != len(infos) or len(infos) > 20000 or MANIFEST not in names:
            raise ValueError("Invalid bundle entries")
        if sum(i.file_size for i in infos) > MAX_BYTES or any(i.flag_bits & 1 for i in infos):
            raise ValueError("Invalid bundle size or encryption")
        if archive.getinfo(MANIFEST).file_size > 32 * 1024 * 1024:
            raise ValueError("Document manifest too large")
        manifest = json.loads(archive.read(MANIFEST))
        if manifest.get("format") != FORMAT or manifest.get("version") != 1:
            raise ValueError("Not a PaperEditer document bundle")
        state = manifest["state"]
        if set(state)-{"title"} != {"thesis", "blocks", "trash", "paragraphs"} or state["trash"] != []:
            raise ValueError("Invalid portable document state")
        if not paragraph_index_valid(state):
            raise ValueError("Invalid paragraph identity index")
        if not isinstance(manifest.get("originalLabels"), dict) or set(manifest["originalLabels"]) - active_ids(state):
            raise ValueError("Invalid original labels")
        for n in state["thesis"] + state["blocks"]:
            if n.get("source") and not safe_resource_key(n["source"]):
                raise ValueError("Invalid portable source reference")
        used = {MANIFEST}
        for group in ("assets", "sources"):
            if not isinstance(manifest[group], dict): raise ValueError("Invalid resource map")
            for key, name in manifest[group].items():
                if not safe_resource_key(key) or not isinstance(name, str) or not re.fullmatch(r"resources/[0-9a-f]{64}\.[a-z0-9]{1,12}", name):
                    raise ValueError("Invalid resource path")
                if group == "assets" and (not ASSET.fullmatch(key) or Path(key).suffix.lower() not in IMAGE_TYPES or Path(name).suffix.lower() not in IMAGE_TYPES):
                    raise ValueError("Invalid image resource")
                if name not in names: raise ValueError("Missing archive resource")
                used.add(name)
        if names != used or set(manifest["assets"]) != referenced_assets(state):
            raise ValueError("Incomplete or unexpected bundle resources")
        if set(manifest["sources"]) != referenced_sources(state, manifest["sources"]):
            raise ValueError("Unexpected source resources")
        for name in used - {MANIFEST}:
            with archive.open(name) as f:
                h = hashlib.sha256()
                for chunk in iter(lambda:f.read(1024*1024), b""): h.update(chunk)
            if h.hexdigest() != Path(name).stem:
                raise ValueError("Resource checksum mismatch")
    return manifest

def incoming_state(manifest, local, base=None, choices=None):
    remote = copy.deepcopy(manifest["state"])
    assets = {}
    conflicts = []
    choices = choices or {}
    # Never reuse a logical image name with different bytes: historical views
    # resolve image URLs through the current registration map.
    occupied = local["assets"]
    for key, name in manifest["assets"].items():
        h = Path(name).stem
        target = key
        if key in occupied:
            try: current_hash = file_hash(occupied[key])
            except OSError: current_hash = None
            original_hash = (base or {}).get("assetHashes", {}).get(key)
            if base is not None and original_hash and current_hash and current_hash != h:
                if h == original_hash:
                    continue
                if current_hash != original_hash:
                    ck = "asset:" + key
                    decision = choices.get(ck)
                    if decision not in ("local", "remote"):
                        conflicts.append(dict(key=ck,label="Image: "+key,local=current_hash,remote=h))
                    if decision != "remote":
                        continue
            if current_hash != h:
                target = h + Path(key).suffix.lower()
                if target in occupied and file_hash(occupied[target]) != h:
                    raise ValueError("Image identity collision")
                for n in remote["thesis"] + remote["blocks"]:
                    n["body"] = IMAGE.sub(lambda m: m[0][:m.start(2)-m.start()] + "/assets/" + target + m[0][m.end(2)-m.start():] if m[2]=="/assets/"+key else m[0], n["body"])
        assets[target] = name
    if not paragraph_index_valid(remote):
        remote["paragraphs"] = rebuild(manifest["state"], remote)
    return remote, assets, conflicts

def materialize(path, maps, root):
    root = Path(root).resolve() / "bundle-resources"
    result = {}
    with zipfile.ZipFile(path) as archive:
        for key, name in maps.items():
            target = root / Path(name).name
            if target.exists():
                if file_hash(target) != Path(name).stem:
                    raise ValueError("Existing resource checksum mismatch")
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                fd, temp = tempfile.mkstemp(prefix=".bundle-", dir=target.parent)
                try:
                    h = hashlib.sha256()
                    with os.fdopen(fd, "wb") as out, archive.open(name) as stream:
                        for data in iter(lambda:stream.read(1024*1024), b""):
                            h.update(data)
                            out.write(data)
                        out.flush()
                        os.fsync(out.fileno())
                    if h.hexdigest() != Path(name).stem:
                        raise ValueError("Resource checksum mismatch")
                    os.replace(temp, target)
                finally:
                    Path(temp).unlink(missing_ok=True)
            result[key] = str(target)
    return result

def plan_import(document, path, mode, base=None, choices=None, expected=None, commit=False):
    if mode not in ("replace", "merge"): raise ValueError("Invalid import mode")
    manifest = read_bundle(path)
    with document.transaction(commit) as local:
        rev = revision(local)
        if expected and expected != rev:
            return 409, {"error": "Document revision changed; preview again", "revision": rev}
        if mode == "merge" and not base:
            raise ValueError("Choose a history base version")
        base_doc = document.history.item(base) if mode == "merge" else None
        remote, assets, resource_conflicts = incoming_state(manifest, local, base_doc, choices)
        document.validator(content(remote))
        validate_annotation_locations(remote)
        mine = content(local)
        # The sender's recycle bin is deliberately absent from the package.
        # Keep local trash unless its IDs are revived by the incoming content.
        remote["trash"] = copy.deepcopy(mine["trash"])
        incoming_ids = {n["id"] for n in remote["blocks"]}
        hidden = [n for n in mine["blocks"] if n.get("deletedAt") and n["id"] not in incoming_ids]
        if hidden:
            hidden_ids = {n["id"] for n in hidden}
            hidden_targets = annotation_targets(hidden)
            for n in hidden:
                remote["blocks"].insert(min(n["order"], len(remote["blocks"])), copy.deepcopy(n))
            incoming_ids.update(hidden_ids)
            prior = {n["id"]: n for n in mine["thesis"] + mine["blocks"]}
            for n in remote["thesis"] + remote["blocks"]:
                old = prior.get(n["id"])
                if old and n["id"] not in hidden_ids:
                    n["body"] = preserve_range_anchors(old["body"], old["body"], n["body"], point_ids=hidden_ids, only_ids=hidden_ids, ref_ids=hidden_targets)
                    if old.get("parent") in hidden_ids and not n.get("parent"):
                        n["parent"] = old["parent"]
            locations = annotation_locations(remote)
            for n in remote["blocks"]:
                old = prior.get(n["id"])
                if not old or n["id"] in hidden_ids or locations.get(n["id"]):
                    continue
                for field, key, targets in (("objectBindings", "targetId", hidden_targets), ("freePlacements", "pageId", hidden_ids)):
                    related = [b for b in old.get(field, []) if b.get(key) in targets]
                    if related:
                        n[field] = copy.deepcopy(related)
                if old.get("annotation", {}).get("owner") in hidden_ids:
                    n["annotation"] = copy.deepcopy(old["annotation"])
            by_id = {n["id"]: n for n in remote["blocks"]}
            for i, n in enumerate(remote["blocks"]):
                if n.get("parent") and n["parent"] not in incoming_ids:
                    n["parent"] = None
                n["order"] = i
                level, parent, seen = 1, n.get("parent"), {n["id"]}
                while parent in by_id and parent not in seen:
                    seen.add(parent)
                    level += 1
                    parent = by_id[parent].get("parent")
                n["level"] = level
            remote["paragraphs"] = rebuild(local, remote)
        if mode == "merge":
            original = content(base_doc)
            original["trash"] = copy.deepcopy(mine["trash"])
            merged = merge_content(original, mine, content(remote), choices)
            state, conflicts = merged["state"], merged["conflicts"] + resource_conflicts
        else:
            state, conflicts = content(remote), []
        active = {n["id"] for n in state["thesis"] + state["blocks"]}
        state["trash"] = [e for e in state["trash"] if not active.intersection(n["id"] for n in e["nodes"])]
        # Sources are logical registrations. Conflicting bytes at one key
        # must be selected explicitly, rather than silently overwriting.
        sources = dict(manifest["sources"])
        choices = choices or {}
        if mode == "merge":
            for key, name in list(sources.items()):
                if key not in local["sources"]: continue
                h = Path(name).stem
                try: current_h = file_hash(local["sources"][key])
                except OSError: current_h = None
                original_h = base_doc.get("sourceHashes", {}).get(key)
                if current_h == h or original_h and h == original_h:
                    sources.pop(key)
                    continue
                if original_h and current_h == original_h:
                    continue
                # If the baseline source has no recorded fingerprint,
                # ask rather than assume that one side is unchanged.
                ck = "source:" + key
                if choices.get(ck) == "local": sources.pop(key)
                elif choices.get(ck) != "remote":
                    conflicts.append(dict(key=ck, label="Source: " + key, local=current_h, remote=h))
        result = {"revision": rev, "before": document.history.head(), "state": state, "conflicts": conflicts}
        if not commit or conflicts: return 200, result
        if not expected: raise ValueError("Import requires preview revision")
        next_doc = {**local, **state}
        if "title" not in state:next_doc.pop("title",None)
        next_doc["paragraphs"] = rebuild(local, next_doc)
        # Use incoming paragraph identities for genuinely new prose, without
        # replacing already-established local identities.
        local_ids = {r["id"] for records in local["paragraphs"].values() for r in records}
        used = {r["id"] for records in next_doc["paragraphs"].values() for r in records if r["id"] in local_ids}
        for owner, records in next_doc["paragraphs"].items():
            peers = remote["paragraphs"].get(owner, [])
            counts = Counter(r["hash"] for r in peers)
            own_counts = Counter(r["hash"] for r in records)
            candidates = {r["hash"]:r["id"] for r in peers if counts[r["hash"]] == 1}
            for r in records:
                candidate = candidates.get(r["hash"])
                if r["id"] not in local_ids and candidate and candidate not in used and own_counts[r["hash"]] == 1:
                    r["id"] = candidate
                    used.add(candidate)
        next_doc["originalLabels"] = {**local["originalLabels"], **manifest["originalLabels"]}
        document.validator(content(next_doc))
        validate_annotation_locations(next_doc)
        reject_encoding_loss(local, next_doc)
        root = local["uploadDirectory"]
        # Keep old registrations and bytes for history/Diff; only add new
        # immutable resource paths and explicitly selected source versions.
        wanted = referenced_assets(state)
        # Do not register resources from rejected changes.
        assets = {k:v for k,v in assets.items() if k in wanted}
        sources = {k:v for k,v in sources.items() if k in referenced_sources(state, sources)}
        incoming_assets = materialize(path, assets, root)
        for key, target in list(incoming_assets.items()):
            if key in local["assets"] and Path(local["assets"][key]).is_file() and file_hash(local["assets"][key]) == file_hash(target):
                incoming_assets[key] = local["assets"][key]
        incoming_sources = materialize(path, sources, root)
        for key, target in list(incoming_sources.items()):
            if key in local["sources"] and Path(local["sources"][key]).is_file() and file_hash(local["sources"][key]) == file_hash(target):
                incoming_sources[key] = local["sources"][key]
        next_doc["assets"] = {**local["assets"], **incoming_assets}
        next_doc["sources"] = {**local["sources"], **incoming_sources}
        if incoming_sources and next_doc["sources"] != local["sources"]:
            next_doc["sourceHashes"] = {**local.get("sourceHashes", {}), **{k:file_hash(v) for k,v in incoming_sources.items()}}
        if incoming_assets and next_doc["assets"] != local["assets"]:
            next_doc["assetHashes"] = {**local.get("assetHashes", {}), **{k:file_hash(v) for k,v in incoming_assets.items()}}
        from collaboration import stamp_annotations
        stamp_annotations(local,next_doc)
        check_document(next_doc, document.validator)
        if next_doc != local:
            document.replace(document.local.raw, next_doc)
            document.record(next_doc, "Import bundle (" + mode + ")", "import")
        result.update(revision=revision(next_doc), changed=next_doc != local)
        return 200, result

def open_bundle(path, target, validator):
    manifest = read_bundle(path)
    target = Path(target)
    if not target.is_absolute() or target.suffix.lower() != ".json" or target.exists():
        raise ValueError("Choose a new absolute JSON document path")
    remote = copy.deepcopy(manifest["state"])
    validator(content(remote))
    validate_annotation_locations(remote)
    root = target.with_name(target.stem + "-assets")
    remote["originalLabels"] = manifest["originalLabels"]
    remote["assets"] = materialize(path, manifest["assets"], root)
    remote["sources"] = materialize(path, manifest["sources"], root)
    remote["assetHashes"] = {k:Path(v).stem for k,v in manifest["assets"].items()}
    remote["sourceHashes"] = {k:Path(v).stem for k,v in manifest["sources"].items()}
    return create_document(target, validator, remote)
