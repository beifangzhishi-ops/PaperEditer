"""Single-file PaperEditer document, protected atomic writes and local Git history."""
import contextlib
import contextvars
import copy
import datetime
import difflib
import hashlib
import json
import os
import re
import stat
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path

from local_runtime import user_dir, ensure_git, git_executable
from workspace import Package, json_bytes, replace_bytes, OBJECT, IMAGE, save_profile, save_mark, save_fields
from merge import merge_content, block_label, strip_annotation_titles
from paragraphs import paragraph_index_valid, rebuild, paragraph_value
import collaboration
import collab_branches
import traceback

# Request-local startup diagnostics; idle polling and background scans are untraced.
OPEN_TIMING = contextvars.ContextVar("document_open_timing", default=None)

def open_mark(stage):
    trace = OPEN_TIMING.get()
    if trace is not None:
        now = time.perf_counter()
        trace["phases"].append([stage, round((now - trace["last"]) * 1000, 2)])
        trace["last"] = now

VERSION = 3
SPACES = ("thesis", "blocks")
IMAGE_TYPES = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
OID = re.compile(r"[0-9a-f]{40,64}")
ASSET = re.compile(r"[\w.-]+")
# A copied resource is a local alias, not a filesystem path supplied by a client.
COPY_ASSET = re.compile(r"pe-copy-([0-9a-f]{32})--([\w.-]+)")
COPY_REF = re.compile(r'!\[[^\]\n]*\]\(/assets/(pe-copy-[0-9a-f]{32}--[\w.-]+)(?=[\s)])')


def copied_asset_names(doc):
    nodes = doc["thesis"] + doc["blocks"]
    return {name for node in nodes for name in COPY_REF.findall(node["body"])}

UPLOADED_ASSET = re.compile(r"[0-9a-f]{24}\.(?:png|jpg|webp|gif)")
UPLOADED_REF = re.compile(r'!\[[^\]\n]*\]\(/assets/([0-9a-f]{24}\.(?:png|jpg|webp|gif))(?=[\s)])')
TAG = re.compile(r"[0-9a-f]{32}")
REF = re.compile(r"\[\[(ref|eqref|embed|endembed|cite):([^\]\n]+)\]\]")



def annotation_locations(doc):
    """Count actual placements, not the metadata describing a text anchor."""
    notes = {n["id"]: n for n in doc["blocks"]}
    locations = {key: [] for key in notes}
    for owner in doc["thesis"] + doc["blocks"]:
        for m in REF.finditer(owner["body"]):
            if m[1] == "embed" and m[2] in notes:
                locations[m[2]].append(("text", owner, m.start(), m.end()))
    for key, n in notes.items():
        locations[key].extend(("object", b) for b in (n.get("objectBindings") or []))
        locations[key].extend(("free", b) for b in (n.get("freePlacements") or []))
    return locations


def validate_annotation_locations(doc):
    if any(len(places) > 1 for places in annotation_locations(doc).values()):
        raise ValueError("An annotation may have only one placement; copy it to create another")
    for owner in doc["thesis"] + doc["blocks"]:
        starts, ends = set(), set()
        for m in REF.finditer(owner["body"]):
            if m[1] == "embed":
                starts.add(m[2])
            elif m[1] == "endembed":
                if m[2] not in starts or m[2] in ends:
                    raise ValueError("Invalid annotation end anchor")
                ends.add(m[2])


def split_annotation_locations(doc):
    """Preserve every legacy placement with a distinct annotation identity.

    Only active placements are migrated. Historical snapshots remain intact.
    """
    locations = annotation_locations(doc)
    if not any(len(places) > 1 for places in locations.values()):
        return False
    notes = {n["id"]: n for n in doc["blocks"]}
    replacements = {}
    for key, places in locations.items():
        if len(places) < 2:
            continue
        note = notes[key]
        original = copy.deepcopy(note)
        meta = [b for b in [original.get("annotation", {}), *(original.get("textBindings") or [])] if isinstance(b, dict)]
        for i, place in enumerate(places):
            current = note if i == 0 else copy.deepcopy(original)
            for field in ("annotation", "textBindings", "objectBindings", "freePlacements"):
                current.pop(field, None)
            if i:
                new_id = "block-" + uuid.uuid4().hex
                current.update(id=new_id, parent=None, level=1, order=len(doc["blocks"]), file="blocks/" + new_id + ".md")
                ids = {m[2]: m[1] + "-" + uuid.uuid4().hex for m in OBJECT.finditer(current["body"])}
                ids.update({m[1]: "subfig-" + uuid.uuid4().hex for m in re.finditer(r'wb-id:([^\s"]+)', current["body"])})
                body = OBJECT.sub(lambda m: m[0].replace(":::" + m[1] + " " + m[2], ":::" + m[1] + " " + ids[m[2]], 1), current["body"])
                body = re.sub(r'wb-id:([^\s"]+)', lambda m: "wb-id:" + ids[m[1]], body)
                # Nested legacy markers belong to the original annotation; do
                # not create extra placements by copying its text.
                current["body"] = REF.sub(lambda m: block_label(notes[m[2]]["body"]) if m[1] == "embed" and m[2] in notes else "[[" + m[1] + ":" + ids.get(m[2], m[2]) + "]]", body)
                doc["blocks"].append(current)
            if place[0] == "text":
                _, owner, start, end = place
                match = next((b for b in meta if b.get("owner") == owner["id"] and b.get("quote") and owner["body"][end:].startswith(b["quote"])), None)
                match = match or next((b for b in meta if b.get("owner") == owner["id"]), None)
                if match:
                    current["annotation"] = dict(copy.deepcopy(match), mode=match.get("mode", "selection" if match.get("quote") else "caret"))
                if i:
                    replacements.setdefault(owner["id"], []).append((owner, start, end, current["id"]))
            elif place[0] == "object":
                current["objectBindings"] = [copy.deepcopy(place[1])]
            else:
                current["freePlacements"] = [copy.deepcopy(place[1])]
    for edits in replacements.values():
        for owner, start, end, key in sorted(edits, key=lambda x: x[1], reverse=True):
            owner["body"] = owner["body"][:start] + "[[embed:" + key + "]]" + owner["body"][end:]
    validate_annotation_locations(doc)
    return True

def preserve_range_anchors(owner_body, old, replacement, *, include_points=False, point_ids=(), only_ids=None, ref_ids=()):
    """Map omitted range anchors through one text replacement."""
    paired = {m[2] for m in REF.finditer(owner_body) if m[1] == "endembed" or m[1] == "embed" and (include_points or m[2] in point_ids)}
    if only_ids is not None:
        paired &= set(only_ids)
    if not paired and not ref_ids:
        return replacement

    def extract(text):
        marks = []
        removed = 0
        def strip(m):
            nonlocal removed
            if not (m[1] in ("embed", "endembed") and m[2] in paired or m[1] in ("ref", "eqref") and m[2] in ref_ids):
                return m[0]
            marks.append((m.start() - removed, m[1], m[2], m[0]))
            removed += len(m[0])
            return ""
        return REF.sub(strip, text), marks

    before, old_marks = extract(old)
    if not old_marks:
        return replacement
    after, new_marks = extract(replacement)
    explicit = {(kind, key) for _, kind, key, _ in new_marks}
    if all((kind, key) in explicit for _, kind, key, _ in old_marks):
        return replacement
    changes = difflib.SequenceMatcher(None, before, after, autojunk=len(before) > 2000).get_opcodes()

    def map_offset(at, kind):
        for op, a, b, c, d in changes:
            if op == "insert" and at == a:
                return d if kind == "embed" else c
        for op, a, b, c, d in changes:
            if a <= at <= b:
                if op == "equal":
                    return c + at - a
                if at == a:
                    return c
                if at == b:
                    return d
                return c if kind == "embed" else d
        return len(after)

    marks = [(at, kind, key, raw) for at, kind, key, raw in new_marks]
    for at, kind, key, raw in old_marks:
        if (kind, key) not in explicit:
            marks.append((map_offset(at, kind), kind, key, raw))
    # At the same position, a start must precede its own end.
    marks.sort(key=lambda m: (m[0], m[1] == "endembed"))
    out, cursor = [], 0
    for at, _, _, raw in marks:
        out.extend((after[cursor:at], raw))
        cursor = at
    out.append(after[cursor:])
    return "".join(out)


def collapse_empty_annotation_ranges(body, *, discard_orphans=False):
    starts, ends = {}, set()
    def replace(m):
        kind, key = m[1], m[2]
        if kind == "embed":
            starts[key] = m.end()
        elif kind == "endembed":
            start = starts.get(key)
            if start is None or key in ends:
                return "" if discard_orphans else m[0]
            ends.add(key)
            inside = REF.sub(lambda token: "" if token[1] in ("embed", "endembed") else token[0], body[start:m.start()])
            if not inside.strip():
                return ""
        return m[0]
    return REF.sub(replace, body)


def strip_legacy_annotation_ranges(doc):
    """Remove obsolete matching metadata, retaining popup positioning."""
    changed = False
    for note in doc["blocks"]:
        if "textBindings" in note:
            note.pop("textBindings")
            changed = True
        meta = note.get("annotation")
        if isinstance(meta, dict):
            clean = {k: meta[k] for k in ("owner", "floatOffset") if k in meta}
            if clean != meta:
                note["annotation"] = clean
                changed = True
    return changed


def migrate_current_annotation_ranges(doc):
    """Convert exact old anchors in the current document once, not on restore."""
    owners = {n["id"]: n for n in doc["thesis"]}
    edits = {}

    def parts(body):
        result = []
        def prose(start, end):
            at = start
            for raw in re.split(r"(\r?\n[ \t]*\r?\n+)", body[start:end]):
                if raw.strip():
                    a = at + len(raw) - len(raw.lstrip())
                    result.append((a, a + len(raw.strip()), True))
                at += len(raw)
        at = 0
        for m in OBJECT.finditer(body):
            prose(at, m.start())
            result.append((m.start(), m.end(), False))
            at = m.end()
        prose(at, len(body))
        return result

    math_pattern = re.compile(r"(?<!\\)\$([^\n$]+)\$|\\\((.*?)\\\)")
    def matched_end(body, start, limit, segment):
        quote = segment.get("mathQuote")
        if quote:
            cursor = start
            for i, value in enumerate(quote.split("\ufffc")):
                if i % 2:
                    try:
                        tex = json.loads(value)
                    except (ValueError, TypeError):
                        return None
                    m = math_pattern.match(body, cursor, limit)
                    if not m or (m[1] if m[1] is not None else m[2]) != tex:
                        return None
                    cursor = m.end()
                else:
                    if i == len(quote.split("\ufffc")) - 1:
                        value = value.rstrip("\r\n")
                    if not body.startswith(value, cursor, limit):
                        return None
                    cursor += len(value)
            return cursor if cursor > start else None
        quote = segment.get("quote", "").rstrip("\r\n")
        return start + len(quote) if quote and body.startswith(quote, start, limit) else None

    for note in doc["blocks"]:
        for binding in (note.get("annotation"), *(note.get("textBindings") or [])):
            if not isinstance(binding, dict):
                continue
            owner = owners.get(binding.get("owner"))
            if not owner:
                continue
            body = owner["body"]
            start_token = "[[embed:" + note["id"] + "]]"
            end_token = "[[endembed:" + note["id"] + "]]"
            if body.count(start_token) != 1 or end_token in body:
                continue
            start = body.index(start_token) + len(start_token)
            spans = parts(body)
            first = next((i for i, (a, b, prose) in enumerate(spans) if prose and a <= start <= b), None)
            if first is None:
                continue
            segments = binding.get("segments") or [binding]
            end = None
            for segment in segments:
                offset = segment.get("partOffset", 0)
                if not isinstance(offset, int) or offset < 0 or first + offset >= len(spans):
                    end = None
                    break
                a, b, prose = spans[first + offset]
                end = matched_end(body, start if offset == 0 else a, b, segment) if prose else None
                if end is None:
                    break
            if end is not None and end > start:
                edits.setdefault(owner["id"], []).append((end, end_token))
                break
    for owner, positions in edits.items():
        n = owners[owner]
        for at, token in sorted(positions, reverse=True):
            n["body"] = n["body"][:at] + token + n["body"][at:]
    return strip_legacy_annotation_ranges(doc) or bool(edits)


# A portable, reserved resource for the built-in example. Ordinary user
# assets remain document-local; never fall back to other users' files.
EXAMPLE_IMAGE = "paperediter-example-swatches.png"
EXAMPLE_IMAGE_PATH = Path(__file__).resolve().parent / "example-data" / "assets" / "demo.png"


def register_example_resource(doc):
    if EXAMPLE_IMAGE not in doc["assets"] and any(
        "/assets/" + EXAMPLE_IMAGE in n["body"] for space in SPACES for n in doc[space]
    ):
        doc["assets"][EXAMPLE_IMAGE] = str(EXAMPLE_IMAGE_PATH.resolve())


def create_document(filename, validator, initial=None, *, record_id=None, template=None):
    filename = Path(filename)
    if filename.suffix.lower()==".tex":
        return create_tex_document(filename,validator,initial,record_id=record_id,template=template or "book")
    if not filename.is_absolute() or filename.suffix.lower() != ".json":
        raise ValueError("Specify an absolute .json file path")
    filename = filename.resolve()
    if not filename.parent.is_dir():
        raise FileNotFoundError("Parent directory does not exist")
    history = filename.with_name(filename.name + ".history.git")
    with history_index() as index:
        registered = any(path_key(row["path"]) == path_key(filename) for row in index.values())
    if filename.exists() or history.exists() or registered:
        raise FileExistsError("Document or history already exists")
    with file_lock(filename.with_name(filename.name + ".lock")):
        if filename.exists() or history.exists():
            raise FileExistsError("Document or history already exists")
        doc = dict(format="paperediter", version=VERSION,
                   thesis=[], blocks=[], trash=[], originalLabels={}, importReport={},
                   assets={}, sources={}, uploadDirectory=str(filename.with_name(filename.stem + "-assets")))
        if initial is not None:
            for key in (*SPACES, "title", "originalLabels", "importReport", "assets", "sources", "assetHashes", "sourceHashes"):
                if key in initial:
                    doc[key] = copy.deepcopy(initial[key])
        strip_annotation_titles(doc)
        split_annotation_locations(doc)
        migrate_current_annotation_ranges(doc)
        register_example_resource(doc)
        doc["paragraphs"] = copy.deepcopy(initial.get("paragraphs", {})) if initial else {}
        if not paragraph_index_valid(doc):
            doc["paragraphs"] = rebuild(None, doc)
        check_document(doc, validator)
        with filename.open("xb") as f:
            f.write(json_bytes(doc))
            f.flush()
            os.fsync(f.fileno())
        readonly(filename)
    return Document(filename, validator, new_copy=True, record_id=record_id)



def create_tex_document(filename,validator,initial=None,*,record_id=None,template="book",user_template=False):
    """Create a fresh native project; only the isolated worker may assign a replica ID."""
    from tex_storage import TexStorage
    filename=Path(filename)
    if not filename.is_absolute() or filename.name!="main.tex":
        raise ValueError("Specify an absolute path to a new PE main.tex")
    if collaboration.ACTOR.get() is not None or (record_id is not None and (not ISOLATED_HISTORY or not isinstance(record_id,str) or not TAG.fullmatch(record_id))):
        raise ValueError("Native project creation requires a trusted registration")
    filename=filename.resolve()
    with history_index() as index:
        if record_id in index or any(path_key(row["path"])==path_key(filename) for row in index.values()):
            raise FileExistsError("Document history already exists")
    doc=dict(format="paperediter",version=VERSION,thesis=[],blocks=[],trash=[],
             originalLabels={},importReport={},assets={},sources={},
             uploadDirectory=str(filename.parent/".pe-local"/"uploads"))
    if initial:
        for k in (*SPACES,"title","originalLabels","importReport","assets","sources",
                  "assetHashes","sourceHashes","annotationAuthors","remoteEdited"):
            if k in initial:doc[k]=copy.deepcopy(initial[k])
    strip_annotation_titles(doc)
    split_annotation_locations(doc)
    migrate_current_annotation_ranges(doc)
    register_example_resource(doc)
    doc["paragraphs"]=copy.deepcopy(initial.get("paragraphs",{})) if initial else {}
    if not paragraph_index_valid(doc):doc["paragraphs"]=rebuild(None,doc)
    check_document(doc,validator)
    # Separate creation lock: target must be empty, including hidden files.
    filename.parent.parent.mkdir(parents=True,exist_ok=True)
    with file_lock(filename.parent.with_name(filename.parent.name+".pe-create.lock")):
        if user_template:
            from native_templates import create_from_template
            create_from_template(filename.parent,template,validator)
        else:
            if template not in ("article","book"):raise ValueError("Invalid native project template")
            TexStorage.create(filename.parent,doc,template=template)
    return Document(filename,validator,new_copy=True,record_id=record_id)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def revision(value):
    return digest(json.dumps(value, sort_keys=True, ensure_ascii=False).encode("utf-8"))


def content(doc):
    return strip_annotation_titles({key: copy.deepcopy(doc[key]) for key in (*SPACES, "trash", "title") if key in doc})


def validate_guest_save(old, new, actor):
    # Guest access is annotation-only. Compare the actual locked current
    # document, not an untrusted browser's claimed base or revision.
    if old.get("title") != new.get("title"):raise ValueError("Visitors cannot change the document title")
    before={n['id']:n for n in old['blocks']};after={n['id']:n for n in new['blocks']}
    authors=old.get('annotationAuthors',{})
    if not before.keys()<=after.keys():raise ValueError('Visitors cannot delete annotations')
    owned={i for i in before if authors.get(i,{}).get('created',{}).get('id')==actor['id']}| (after.keys()-before.keys())
    marker=re.compile(r'\[\[(?:embed|endembed):([^\]\n]+)\]\]')
    def without_owned(body):return marker.sub(lambda m:'' if m[1] in owned else m[0],body)
    def protected(node):return {**node,'body':without_owned(node['body'])}
    if [protected(n) for n in old['thesis']]!=[protected(n) for n in new['thesis']]:
        raise ValueError('Visitors may annotate but cannot change the thesis')
    if [n['id'] for n in new['blocks'] if n['id'] in before]!=[n['id'] for n in old['blocks']]:raise ValueError('Visitors cannot reorder annotations')
    for ident,node in before.items():
        changed=after[ident]
        if node.get('deletedAt') != changed.get('deletedAt') or node.get('deletedAt') and node != changed:
            raise ValueError('Visitors cannot delete, restore or edit deleted annotations')
        if ident not in owned:
            if protected(node)!=protected(changed):raise ValueError('Visitors cannot edit other authors\' annotations')
        else:
            def foreign_markers(value):return [m[0] for m in marker.finditer(value) if m[1] not in owned]
            if foreign_markers(node['body'])!=foreign_markers(changed['body']):raise ValueError('Visitors cannot move other authors\' annotation anchors')
    for ident in after.keys()-before.keys():
        n=after[ident]
        if n.get('deletedAt'):
            raise ValueError('Visitors cannot create deleted annotations')
        if not ident.startswith('block-') or n.get('file')!='blocks/'+ident+'.md' or n.get('source','') or any(m[1] not in owned for m in marker.finditer(n['body'])):
            raise ValueError('Invalid visitor annotation')


def reject_encoding_loss(old, new):
    """Catch likely lossy text transport, not ordinary question marks."""
    before = {n["id"]: n for space in SPACES for n in old[space]}
    for space in SPACES:
        for node in new[space]:
            original = before.get(node["id"], {})
            for field in ("title", "body"):
                a, b = original.get(field, ""), node.get(field, "")
                if a == b:
                    continue
                loss = sum(ord(c) > 127 for c in a) - sum(ord(c) > 127 for c in b)
                runs = lambda s: sum(len(m.group()) for m in re.finditer(r"\?{3,}", s))
                added_runs = runs(b) - runs(a)
                added_replacements = b.count("\ufffd") - a.count("\ufffd")
                # Exact ASCII replacement also catches short Chinese titles.
                exact_loss = a and a.encode("ascii", "replace").decode("ascii") == b and loss >= 2
                if (exact_loss or (loss >= 5 and added_runs >= 8)
                        or (added_runs >= 24 and re.search(r"\?{12,}", b))
                        or (added_replacements >= 3 and loss >= 3)):
                    raise ValueError("Possible encoding loss in " + node["id"] + ":" + field
                                     + "; write UTF-8 JSON bytes, verify the draft and retry. No changes saved.")


def readonly(path, enabled=True):
    mode = stat.S_IMODE(path.stat().st_mode)
    wanted = mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH) if enabled else mode | stat.S_IWUSR
    if mode != wanted:
        os.chmod(path, wanted)


@contextlib.contextmanager
def file_lock(path, timeout=15):
    """OS byte-range lock: no stale PID/lock-file existence checks."""
    with path.open("a+b") as f:
        f.seek(0, 2)
        if f.tell() == 0:
            f.write(b"\0")
            f.flush()
        deadline = time.monotonic() + timeout
        while True:
            f.seek(0)
            try:
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("Document is busy")
                time.sleep(.05)
        try:
            yield
        finally:
            f.seek(0)
            if os.name == "nt":
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(f, fcntl.LOCK_UN)


ISOLATED_HISTORY = False


class History:
    """Private bare Git repository. Only the canonical document is committed."""
    ref = "refs/heads/main"

    def __init__(self, path, *, read_only=False, native_project=None):
        self.path = path
        self.read_only = read_only
        self._log_head = None
        self._log_rows = []
        self._object_histories = {}
        self._list_lock = threading.Lock()
        self._node_history_changes = None
        self._node_history_tip = None
        self._node_history_values = None
        self._node_index_error = None
        self._node_index_complete_head = None
        self.env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                        GIT_AUTHOR_NAME="PaperEditer", GIT_AUTHOR_EMAIL="paperediter@localhost",
                        GIT_COMMITTER_NAME="PaperEditer", GIT_COMMITTER_EMAIL="paperediter@localhost",
                        GIT_TERMINAL_PROMPT="0")
        if native_project is not None:
            # Native projects and the Agent use the same Git configuration
            # (especially attributes, excludes and Windows line endings).
            self.env.pop("GIT_CONFIG_NOSYSTEM",None)
            self.env.pop("GIT_CONFIG_GLOBAL",None)
        if read_only:
            self.env['GIT_OPTIONAL_LOCKS'] = '0'
            if not path.is_dir():
                raise FileNotFoundError('Document history repository is missing')
        elif not path.exists():
            if native_project is None:self.run("init", "--bare", "--initial-branch=main", str(path), bare=False)
            else:self.run("init","--initial-branch=main",str(native_project),bare=False)
        expected=b"true" if native_project is None else b"false"
        if self.run("rev-parse", "--is-bare-repository").strip() != expected:
            raise ValueError("Unexpected history repository type")
        if native_project is None and self.run("remote").strip():
            raise ValueError("PaperEditer history must not have remote repositories")

    def run(self, *args, data=None, bare=True, allowed=(0,), env=None):
        if self.read_only and args[0] not in ('rev-parse', 'remote', 'rev-list', 'show', 'cat-file', 'for-each-ref', 'log', 'ls-tree', 'diff', 'symbolic-ref'):
            raise ValueError('Read-only history operation')
        if ISOLATED_HISTORY:
            from replica_history import run
            return run(self.path, args, data, env or self.env, allowed)
        cmd = [git_executable() if self.read_only else ensure_git(), "-c", "core.longpaths=true", "-c", "core.hooksPath=" + os.devnull, "-c", "gc.auto=0",
               "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false"]
        if bare:
            cmd += ["--git-dir=" + str(self.path)]
        p = subprocess.run(cmd + list(args), input=data, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, env=env or self.env, timeout=300 if "fast-import" in args else 60,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if p.returncode not in allowed:
            raise RuntimeError("Git history: " + p.stderr.decode("utf-8", "replace").strip())
        return p.stdout

    def head(self):
        # This repository uses the standard files backend. Reading the ref
        # avoids spawning Git during every idle browser poll.
        loose = self.path / self.ref
        if loose.is_file():
            value = loose.read_text(encoding="ascii").strip()
            if OID.fullmatch(value):
                return value
        packed = self.path / "packed-refs"
        if packed.is_file():
            for line in packed.read_text(encoding="ascii").splitlines():
                if line.endswith(" " + self.ref):
                    value = line.split(" ", 1)[0]
                    if OID.fullmatch(value):
                        return value
        return self.run("rev-parse", "--verify", "--quiet", self.ref, allowed=(0, 1)).decode().strip()

    def item(self, oid):
        if not OID.fullmatch(oid):
            raise ValueError("Invalid history commit")
        from replica_versions import Mirror
        mirror = Mirror(self)
        imported = mirror.archive.read_many([oid])
        if oid in imported:
            # Staged snapshots are not exposed before their manifest is published.
            if any(e['id'] == oid for e in mirror.manifest()['entries']):
                return imported[oid]
            raise ValueError('Unknown history commit')
        # Require a commit reachable from our history (not arbitrary blob or ref).
        if oid not in self.run("rev-list", self.ref).decode().splitlines():
            raise ValueError("Unknown history commit")
        return json.loads(self.run("show", oid + ":document.json"))

    def current(self, head=None):
        head = self.head() if head is None else head
        return json.loads(self.run("show", head + ":document.json")) if head else None

    def versions(self, ids):
        from replica_versions import Mirror
        imported = Mirror(self).archive.read_many(ids)
        native = [oid for oid in ids if oid not in imported]
        values = iter(self.native_versions(native))
        for oid in ids:
            yield imported[oid] if oid in imported else next(values)

    def native_versions(self, ids):
        if not ids:
            return
        raw = self.run("cat-file", "--batch", data="".join(x + ":document.json\n" for x in ids).encode())
        pos = 0
        for oid in ids:
            end = raw.index(b"\n", pos)
            header = raw[pos:end].split()
            if len(header) != 3 or header[1] != b"blob":
                raise ValueError("Missing history document")
            size = int(header[2])
            pos = end + 1
            yield json.loads(raw[pos:pos + size])
            pos += size + 1

    def append(self, doc, message, source="editor", date=None):
        previous = self.head()
        if previous and self.current(previous) == doc:
            return previous
        blob = self.run("hash-object", "-w", "--stdin", data=json_bytes(doc)).decode().strip()
        tree = self.run("mktree", data=f"100644 blob {blob}\tdocument.json\n".encode()).decode().strip()
        env = collaboration.git_identity(self.env,local=source in ('external','migration','initial'))
        if date:
            env.update(GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
        msg = (str(message or "Save").replace("\x00", "")[:1000] + "\n\nPaperEditer-Source: " + source + "\nPaperEditer-Revision: " + revision(doc) + "\n")
        args = ["commit-tree", tree] + (["-p", previous] if previous else [])
        commit = self.run(*args, data=msg.encode("utf-8"), env=env).decode().strip()
        self.run("update-ref", self.ref, commit, previous or "0" * len(commit))
        return commit

    def import_snapshots(self, snapshots):
        """One Git process for legacy histories, preserving each distinct state."""
        if self.head():
            raise ValueError("Migration requires empty history")
        stream = bytearray()
        previous = None
        for doc, message, source, date in snapshots:
            if doc == previous:
                continue
            timestamp = int(date.timestamp()) if date else int(time.time())
            msg = (message + "\n\nPaperEditer-Source: " + source + "\nPaperEditer-Revision: " + revision(doc) + "\n").encode("utf-8")
            raw = json_bytes(doc)
            stream.extend(f"commit {self.ref}\ncommitter PaperEditer <paperediter@localhost> {timestamp} +0000\ndata {len(msg)}\n".encode())
            stream.extend(msg)
            stream.extend(f"M 100644 inline document.json\ndata {len(raw)}\n".encode())
            stream.extend(raw)
            stream.extend(b"\n\n")
            previous = doc
        stream.extend(b"done\n")
        self.run("fast-import", "--quiet", "--done", data=bytes(stream))

    def find_revision_commit(self, expected):
        if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
            return None, None
        oid = self.run("log", "-1", "--format=%H", "--grep=^PaperEditer-Revision: " + expected + "$", self.ref).decode().strip()
        if oid:
            doc = self.current(oid)
            if revision(doc) == expected:
                return oid, doc
        return None, None

    def find_revision(self, expected):
        return self.find_revision_commit(expected)[1]

    def native_tags(self):
        result = {}
        raw = self.run("for-each-ref", "--format=%(refname:short)%00%(objectname)%00%(*objectname)%00%(contents:subject)", "refs/tags")
        for line in raw.decode("utf-8").splitlines():
            name, obj, peeled, label = line.split("\0", 3)
            if name.startswith("version-") and TAG.fullmatch(name[8:]) and peeled:
                result[peeled] = {"id": name, "name": label}
        return result

    def tags(self):
        from replica_versions import Mirror
        result = self.native_tags()
        for e in Mirror(self).manifest()['entries']:
            if e['tag'] is None:result.pop(e['id'],None)
            else:result[e['id']]=e['tag']
        return result

    def tag(self, oid, name=None, clear=False):
        from replica_versions import Mirror
        mirror=Mirror(self)
        oid=mirror.entry_id(oid)
        self.item(oid)
        handled, value=mirror.update_tag(oid,name,clear)
        if handled:return value
        old = self.tags().get(oid)
        if clear:
            if old:
                self.run("tag", "-d", old["id"])
            return None
        if name is None and old:
            return old
        name = str(name or datetime.datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")).strip()
        if not name or len(name) > 200 or any(c in name for c in "\r\n\x00"):
            raise ValueError("Version name must be 1–200 characters on one line")
        key = old["id"] if old else "version-" + uuid.uuid4().hex
        self.run("tag", "-a", "-f", key, oid, "-F", "-", data=name.encode("utf-8"),env=collaboration.git_identity(self.env))
        return {"id": key, "name": name}

    def export_tag(self, oid, timestamp):
        from replica_versions import Mirror
        mirror=Mirror(self)
        oid=mirror.entry_id(oid)
        self.item(oid)
        handled,_=mirror.update_tag(oid,timestamp,export=True)
        if handled:return
        key = "export-" + uuid.uuid4().hex
        label = "\u5bfc\u51fa\u6587\u6863\u5305 \u00b7 " + timestamp
        self.run("tag", "-a", key, oid, "-F", "-", data=label.encode("utf-8"),env=collaboration.git_identity(self.env))

    def native_export_tags(self):
        result = {}
        raw = self.run("for-each-ref", "--format=%(refname:short)%00%(*objectname)%00%(contents:subject)", "refs/tags/export-*")
        for line in raw.decode("utf-8").splitlines():
            name, oid, label = line.split("\0", 2)
            if oid:
                result.setdefault(oid, []).append({"id": name, "name": label})
        return result

    def export_tags(self):
        from replica_versions import Mirror
        result=self.native_export_tags()
        for e in Mirror(self).manifest()['entries']:
            result[e['id']]=e['exportTags']
        return result

    def invalidate_mirror_index(self, before, after):
        if before==after:return
        with self._list_lock:
            old_parents={oid:before[i-1] if i else None for i,oid in enumerate(before)}
            new_parents={oid:after[i-1] if i else None for i,oid in enumerate(after)}
            changes=self.load_node_index()
            for oid in list(changes):
                if oid not in new_parents or oid not in old_parents or old_parents[oid]!=new_parents[oid]:del changes[oid]
            self._node_history_tip=None
            self._node_history_values=None
            self._node_index_complete_head=None
            self._node_index_error=None
            self._object_histories.clear()
            if not self.read_only:
                try:replace_bytes(self.node_index_path,json_bytes({'version':1,'changes':changes,'sha256':hashlib.sha256(json_bytes(changes)).hexdigest()}))
                except OSError:self.node_index_path.unlink(missing_ok=True)

    def visible_rows(self):
        from replica_versions import Mirror
        mirror=Mirror(self)
        if not mirror.path.is_file():return self.log_rows(self.head())
        return [(e['id'],e['time'],e['message'],e['author'],e['authorId']+'@paperediter.local',e['source']) for e in reversed(mirror.visible())]

    def log_rows(self, head):
        if self._log_head != head:
            raw = self.run("log", "--format=%H%x00%aI%x00%s%x00%an%x00%ae%x00%(trailers:key=PaperEditer-Source,valueonly,separator=%x20)%x1e", head)
            rows = [tuple(entry.strip("\r\n").split("\0", 5)) for entry in raw.decode("utf-8").split("\x1e") if entry.strip("\r\n")]
            self._log_head, self._log_rows = head, rows
        return self._log_rows

    def object_history(self, rows, head, object_id):
        # Git commits are immutable. Continue from the last indexed commit
        # rather than decoding the same document snapshots on every page.
        cached = self._object_histories.pop(object_id, None)
        previous, filtered = None, set()
        pending = rows
        if cached:
            old_head, old_value, old_filtered = cached
            boundary = next((i for i, row in enumerate(rows) if row[0] == old_head), None)
            if boundary is not None:
                previous, filtered, pending = old_value, old_filtered.copy(), rows[:boundary]
        chronological = list(reversed(pending))
        for start in range(0, len(chronological), 32):
            batch = chronological[start:start + 32]
            for row, doc in zip(batch, self.versions([r[0] for r in batch])):
                value = object_value(doc, object_id)
                if value != previous:
                    filtered.add(row[0])
                previous = value
        self._object_histories[object_id] = (head, previous, filtered)
        while len(self._object_histories) > 8:
            del self._object_histories[next(iter(self._object_histories))]
        return [row for row in rows if row[0] in filtered]

    @property
    def node_index_path(self):
        return self.path / 'paperediter-node-index.json'

    def load_node_index(self):
        if self._node_history_changes is not None:
            return self._node_history_changes
        try:
            wrapper = json.loads(self.node_index_path.read_bytes())
            changes = wrapper['changes']
            digest = hashlib.sha256(json_bytes(changes)).hexdigest()
            if wrapper['version'] != 1 or wrapper['sha256'] != digest or not isinstance(changes, dict):
                raise ValueError('Invalid history index')
            if not all(OID.fullmatch(key) and isinstance(value, list) and all(isinstance(i, str) for i in value)
                       for key, value in changes.items()):
                raise ValueError('Invalid history index entries')
        except (OSError, ValueError, KeyError, TypeError):
            changes = {}
        self._node_history_changes = changes
        return changes

    @staticmethod
    def node_values(doc):
        return {node['id']: (space, {k: v for k, v in node.items() if space != 'blocks' or k != 'title'})
                for space in SPACES for node in doc[space]}

    def index_node_batch(self, rows, batch_size=16):
        # A commit's changes depend only on its immutable snapshot and its
        # parent. Work newest first so a partial index is a useful prefix.
        changes = self.load_node_index()
        start = next((i for i, row in enumerate(rows) if row[0] not in changes), len(rows))
        if start == len(rows):
            return False
        end = start
        while end < min(start + batch_size, len(rows)) and rows[end][0] not in changes:
            end += 1
        ids = [row[0] for row in rows[start:min(end + 1, len(rows))]]
        # Reuse the boundary snapshot when a new save extends a warm index.
        boundary = ids[-1] if end < len(rows) else None
        cached_boundary = boundary is not None and boundary == self._node_history_tip
        pending = ids[:-1] if cached_boundary else ids
        values = [self.node_values(doc) for doc in self.versions(pending)]
        if cached_boundary:
            values.append(self._node_history_values)
        if end == len(rows):
            values.append({})
        if len(values) != end - start + 1:
            raise ValueError('Incomplete history snapshots')
        for i, oid in enumerate(ids[:end-start]):
            current, previous = values[i], values[i+1]
            changes[oid] = sorted(key for key in current.keys() | previous.keys() if current.get(key) != previous.get(key))
        if start == 0:
            self._node_history_tip, self._node_history_values = ids[0], values[0]
        # Cache entries are keyed by immutable commit IDs; discard unreachable
        # entries if the repository history has changed.
        reachable = {row[0] for row in rows}
        for oid in changes.keys() - reachable:
            del changes[oid]
        if not self.read_only:
            try:
                replace_bytes(self.node_index_path, json_bytes({'version': 1, 'changes': changes,
                              'sha256': hashlib.sha256(json_bytes(changes)).hexdigest()}))
            except OSError:
                # A derived cache must not prevent history access.
                pass
        return any(row[0] not in changes for row in rows[end:])

    def warm_history(self):
        # The service calls this outside the document and global locks.
        # A busy history reader takes priority over background work.
        if not self._list_lock.acquire(blocking=False):
            return True
        try:
            rows = self.visible_rows()
            head = rows[0][0] if rows else None
            if head == self._node_index_complete_head:
                return False
            more = self.index_node_batch(rows)
            if not more:
                self._node_index_complete_head = head
            self._node_index_error = None
            return more
        except Exception as exc:
            self._node_index_error = str(exc)
            raise
        finally:
            self._list_lock.release()

    def node_history(self, rows, object_id, partial=False):
        changes = self.load_node_index()
        if partial and self._node_index_error:
            raise RuntimeError(self._node_index_error)
        if not partial:
            while self.index_node_batch(rows):
                pass
        prefix = next((i for i, row in enumerate(rows) if row[0] not in changes), len(rows))
        return [row for row in rows[:prefix] if object_id in changes[row[0]]], prefix < len(rows)

    def annotation_order(self, ids):
        """Latest recorded change first, using the shared newest-first index."""
        with self._list_lock:
            rows = self.visible_rows()
            changes = self.load_node_index()
            if self._node_index_error:
                raise RuntimeError(self._node_index_error)
            remaining = set(ids)
            order = []
            for oid, *_ in rows:
                if not remaining or oid not in changes:
                    break
                found = remaining.intersection(changes[oid])
                order.extend(sorted(found))
                remaining.difference_update(found)
            return {'ids': order, 'indexing': bool(remaining and any(oid not in changes for oid, *_ in rows))}

    def list(self, offset=0, limit=100, object_id=None, node_scope=False, partial=False, list_head=None):
        with self._list_lock:
            return self._list(offset, limit, object_id, node_scope, partial, list_head)

    def _list(self, offset, limit, object_id, node_scope, partial, list_head):
        rows = self.visible_rows()
        head = rows[0][0] if rows else None
        if partial and list_head and list_head != head:
            boundary = next((i for i, row in enumerate(rows) if row[0] == list_head), None)
            if boundary is None:
                raise ValueError('History changed; reopen the history list')
            head, rows = list_head, rows[boundary:]
        indexing = False
        if object_id:
            if node_scope or any(object_id in ids for ids in self.load_node_index().values()):
                rows, indexing = self.node_history(rows, object_id, partial)
            else:
                rows = self.object_history(rows, head, object_id)
        tags = self.tags()
        exports = self.export_tags()
        items = []
        admin = None
        for oid, date, message, author, email, source in rows[offset:offset + limit]:
            if email.endswith('@paperediter.local'):
                actor = {'id':email.split('@')[0], 'name':author}
            else:
                if admin is None:
                    admin = collaboration.administrator()
                actor = admin
            items.append(dict(id=oid, time=date, message=message, source=source.strip(), author=actor['name'], authorId=actor['id'], tag=tags.get(oid), exportTags=exports.get(oid, [])))
        result = {"items": items, "more": offset + limit < len(rows), "total": len(rows)}
        if partial:
            result.update(indexing=indexing, head=head)
        return result


def object_value(doc, object_id):
    if object_id.startswith("para-"):
        value = paragraph_value(doc, object_id)
        if value:
            # Position changes alone do not make a new text version.
            return {k:v for k,v in value.items() if k not in ("start", "end")}
    for space in SPACES:
        for node in doc[space]:
            if node["id"] == object_id:
                return {"space": space, "node": {k: copy.deepcopy(v) for k, v in node.items() if space != "blocks" or k != "title"}}
            for m in OBJECT.finditer(node["body"]):
                if m[2] == object_id:
                    return {"space": space, "owner": node["id"], "raw": m[0], "kind": m[1]}
    return None


def annotation_targets(nodes):
    targets = {n["id"] for n in nodes}
    targets.update(m[2] for n in nodes for m in OBJECT.finditer(n["body"]))
    targets.update(m[1] for n in nodes for m in re.finditer(r'wb-id:([^\s"]+)', n["body"]))
    return targets


def purge_annotations(doc, ids):
    """Remove selected annotation nodes and their references, not history."""
    ids = set(ids)
    targets = annotation_targets([n for n in doc["blocks"] if n["id"] in ids])
    doc["blocks"] = [n for n in doc["blocks"] if n["id"] not in ids]
    for n in doc["thesis"] + doc["blocks"]:
        n["body"] = REF.sub(lambda m: "" if m[1] != "cite" and m[2] in targets else m[0], n["body"])
        if n.get("parent") in ids:
            n["parent"] = None
        for field, key, selected in (("objectBindings", "targetId", targets), ("freePlacements", "pageId", ids)):
            if field in n:
                n[field] = [b for b in n[field] if b.get(key) not in selected]
        if n.get("annotation", {}).get("owner") in ids:
            n.pop("annotation")
    by_id = {n["id"]: n for n in doc["blocks"]}
    for i, n in enumerate(doc["blocks"]):
        n["order"] = i
        level, parent = 1, n.get("parent")
        while parent in by_id:
            level += 1
            parent = by_id[parent].get("parent")
        n["level"] = level


def active_annotations(doc):
    return [n for n in doc["blocks"] if not n.get("deletedAt")]


def read_object(doc, object_id, historical=False):
    """Read an object and the full annotations visible in its reading scope."""
    value = object_value(doc, object_id)
    if value is None or (value["space"] == "blocks" and not any(n["id"] == value.get("owner", object_id) for n in active_annotations(doc))):
        raise ValueError("Object not found")
    paragraph = paragraph_value(doc, object_id) if value.get("kind") == "paragraph" else None
    owner_id = value.get("owner", object_id)
    owner = next(n for space in SPACES for n in doc[space] if n["id"] == owner_id)
    body = owner["body"]
    whole = "node" in value
    start, end = 0, len(body)
    if paragraph:
        start, end = paragraph["start"], paragraph["end"]
    elif not whole:
        obj = next(m for m in OBJECT.finditer(body) if m[2] == object_id)
        start, end = obj.span()
    targets = {owner_id: -1} if whole else {}
    for obj in OBJECT.finditer(body):
        if start <= obj.start() and obj.end() <= end:
            targets[obj[2]] = obj.start()
            if obj[1] == "figure":
                for img in IMAGE.finditer(obj[0]):
                    subfigure = re.search(r'(?:^|\s)wb-id:([^\s"]+)', img[3] or "")
                    if subfigure:
                        targets[subfigure[1]] = obj.start() + img.start()
    notes = {n["id"]: n for n in active_annotations(doc)}
    entries = []
    markers = list(REF.finditer(body))
    ends = {m[2]: m for m in markers if m[1] == "endembed"}
    for m in markers:
        if m[1] != "embed" or m[2] not in notes:
            continue
        closing = ends.get(m[2])
        ranged = closing is not None and closing.start() >= m.end()
        stop = closing.end() if ranged else m.end()
        if not whole and not (m.start() < end and stop > start):
            continue
        anchor = body[m.end():closing.start()] if ranged else ""
        anchor = re.sub(r'\[\[(?:endembed|embed):[^\]\n]+\]\]', '', anchor)
        entries.append((m.start(), 0, {
            "id": m[2], "type": "range" if ranged else "position",
            "owner": owner_id, "start": m.start(), "end": stop, "anchor": anchor,
            "body": notes[m[2]]["body"],
        }))
    for note in notes.values():
        for binding in note.get("objectBindings") or []:
            target = binding.get("targetId")
            if target in targets:
                entries.append((targets[target], 1, {
                    "id": note["id"], "type": "object", "owner": owner_id,
                    "targetId": target, "body": note["body"],
                }))
        if whole:
            for placement in note.get("freePlacements") or []:
                if placement.get("pageId") == owner_id:
                    entries.append((len(body), 2, {
                        "id": note["id"], "type": "free", "owner": owner_id,
                        "placement": copy.deepcopy(placement), "body": note["body"],
                    }))
    entries.sort(key=lambda item: (item[0], item[1],
        item[2].get("placement", {}).get("y", 0)))
    return {"revision": revision(doc) if historical else doc["revision"],
            "value": value, "annotations": [entry[2] for entry in entries]}


def section_numbered(node):
    return node.get('numbered', not node['id'].startswith(('abstract-', 'front-', 'back-')))


def objects(doc, *, include_deleted=False):
    for space in SPACES:
        for n in doc[space]:
            if space == "blocks" and n.get("deletedAt") and not include_deleted:
                continue
            yield {"id": n["id"], "kind": "section" if space == "thesis" else "block", "space": space, **({"title": n["title"], "numbered": section_numbered(n)} if space == "thesis" else {}), "parent": n.get("parent"), "body": n["body"]}
            for m in OBJECT.finditer(n["body"]):
                yield {"id": m[2], "kind": m[1], "owner": n["id"], "space": space, "body": m[0]}
            for record in doc.get("paragraphs", {}).get(n["id"], []):
                value = paragraph_value(doc, record["id"])
                if value:
                    yield {"id": record["id"], "kind": "paragraph", "owner": n["id"], "space": space, "body": value["raw"]}


def apply_operations(doc, operations):
    """Atomic batch of ID-based edits. All mutations happen on a private copy."""
    if not isinstance(operations, list) or not operations or len(operations) > 1000:
        raise ValueError("Provide 1–1000 operations")
    doc = strip_annotation_titles(copy.deepcopy(doc))
    def locate(id):
        for space in SPACES:
            for n in doc[space]:
                if n["id"] == id:
                    return space, n, None
                for m in OBJECT.finditer(n["body"]):
                    if m[2] == id:
                        return space, n, m
        raise ValueError("Unknown object: " + str(id))
    def normalize(space):
        nodes = doc[space]
        ordered = []
        def visit(parent, level):
            for n in nodes:
                if (n.get("parent") or None) == parent and n not in ordered:
                    ordered.append(n)
                    n["level"] = level
                    visit(n["id"], level + 1)
        visit(None, 1)
        if len(ordered) != len(nodes):
            raise ValueError("Invalid parent/cycle")
        doc[space] = ordered
        for i, n in enumerate(ordered):
            n["order"] = i
    for op in operations:
        before = copy.deepcopy(doc)
        kind = op.get("op")
        if kind == "rename-document":
            if not isinstance(op.get("title"),str) or not op["title"].strip():raise ValueError("Invalid document title")
            doc["title"] = op["title"].strip()
            continue
        para = paragraph_value(doc, op.get("id", "")) if kind in ("update", "delete") else None
        if para:
            if "numbered" in op:
                raise ValueError("Numbering applies only to sections")
            n = next(n for n in doc[para["space"]] if n["id"] == para["owner"])
            replacement = op["body"] if kind == "update" else ""
            if op.get("preserveAnchors", True):
                replacement = preserve_range_anchors(n["body"], n["body"][para["start"]:para["end"]], replacement, point_ids={x["id"] for x in doc["blocks"] if x.get("deletedAt")})
            n["body"] = n["body"][:para["start"]] + replacement + n["body"][para["end"]:]
            n["body"] = collapse_empty_annotation_ranges(n["body"])
            doc["paragraphs"] = rebuild(before, doc)
            continue
        if kind == "create":
            space = op.get("space", "thesis")
            if space not in SPACES:
                raise ValueError("Invalid space")
            id = op.get("id") or ("sec-" if space == "thesis" else "block-") + uuid.uuid4().hex
            if any(x["id"] == id for x in objects(doc, include_deleted=True)):
                raise ValueError("Duplicate object ID")
            body = op.get("body", "")
            n = dict(id=id,
                     body=body, parent=op.get("parent"), order=len(doc[space]), level=1,
                     file=space + "/" + id + ".md")
            if space == "thesis":
                n["title"] = op.get("title", "")
                n["numbered"] = op.get("numbered", True)
            elif "numbered" in op:
                raise ValueError("Numbering applies only to sections")
            doc[space].append(n)
            normalize(space)
        elif kind == "resource":
            name, path = op["name"], op["path"]
            if not Path(path).is_absolute() or not Path(path).is_file():
                raise ValueError("Resource must be an existing absolute file")
            if op.get("type", "image") == "image":
                if not ASSET.fullmatch(name) or Path(path).suffix.lower() not in IMAGE_TYPES:
                    raise ValueError("Invalid image resource")
                doc["assets"][name] = str(Path(path).resolve())
            else:
                doc["sources"][name] = str(Path(path).resolve())
        elif kind == "upload-directory":
            p = Path(op["path"])
            if not p.is_absolute():
                raise ValueError("Upload directory must be absolute")
            doc["uploadDirectory"] = str(p.resolve())
        elif kind == "repath":
            old, new = Path(op["old"]), Path(op["new"])
            if not old.is_absolute() or not new.is_absolute():
                raise ValueError("Path prefixes must be absolute")
            for key in ("assets", "sources"):
                for name, path in doc[key].items():
                    p = Path(path)
                    if p.is_relative_to(old):
                        doc[key][name] = str(new / p.relative_to(old))
            p = Path(doc["uploadDirectory"])
            if p.is_relative_to(old):
                doc["uploadDirectory"] = str(new / p.relative_to(old))
        else:
            space, n, m = locate(op.get("id"))
            if kind == "update":
                if "numbered" in op and (m is not None or space != "thesis"):
                    raise ValueError("Numbering applies only to sections")
                if m:
                    body = op["body"]
                    # Accept a complete explicit object, or replace its content.
                    full = OBJECT.fullmatch(body)
                    if full:
                        if full[1] != m[1] or full[2] != m[2]:
                            raise ValueError("Object identity cannot change")
                        replacement = body
                    else:
                        replacement = ":::" + m[1] + " " + m[2] + ((" " + m[3]) if m[3] else "") + "\n" + body.rstrip("\n") + "\n:::"
                    n["body"] = n["body"][:m.start()] + replacement + n["body"][m.end():]
                else:
                    for k in ("title", "numbered", "body", "annotation", "objectBindings", "freePlacements"):
                        if k in op and (k != "title" or space == "thesis"):
                            value = copy.deepcopy(op[k])
                            if k == "body" and op.get("preserveAnchors", True):
                                value = preserve_range_anchors(n["body"], n["body"], value, point_ids={x["id"] for x in doc["blocks"] if x.get("deletedAt")})
                            n[k] = collapse_empty_annotation_ranges(value) if k == "body" else value
            elif kind == "move" and m is None:
                n["parent"] = op.get("parent")
                nodes = doc[space]
                nodes.remove(n)
                after = op.get("after")
                if after:
                    i = next((i for i, x in enumerate(nodes) if x["id"] == after and x.get("parent") == n["parent"]), None)
                    if i is None:
                        raise ValueError("Invalid sibling")
                    nodes.insert(i + 1, n)
                else:
                    nodes.append(n)
                normalize(space)
            elif kind == "bind" and m is None and space == "blocks":
                target = op["target"]
                locate(target)
                if target == n["id"]:
                    raise ValueError("Cannot bind to self")
                bindings = n.setdefault("objectBindings", [])
                if not any(b.get("targetId") == target for b in bindings):
                    bindings.append({"targetId": target})
            elif kind == "restore-annotation" and m is None and space == "blocks":
                n.pop("deletedAt", None)
            elif kind == "purge-annotation" and m is None and space == "blocks":
                if not n.get("deletedAt"):
                    raise ValueError("Delete the annotation before purging it")
                purge_annotations(doc, {n["id"]})
            elif kind == "delete":
                if m:
                    n["body"] = n["body"][:m.start()] + n["body"][m.end():]
                    doc["paragraphs"] = rebuild(before, doc)
                    continue
                if space == "blocks":
                    if not n.get("deletedAt"):
                        n["deletedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
                    continue
                ids = {n["id"]}
                while True:
                    more = {x["id"] for x in doc[space] if x.get("parent") in ids}
                    if more <= ids:
                        break
                    ids |= more
                doc[space] = [x for x in doc[space] if x["id"] not in ids]
                normalize(space)
            else:
                raise ValueError("Unsupported operation: " + str(kind))
        doc["paragraphs"] = rebuild(before, doc)
    return doc


def check_document(doc, validator):
    if not isinstance(doc, dict) or doc.get("format") != "paperediter" or doc.get("version") != VERSION:
        raise ValueError("Not a single-file PaperEditer document")
    if "id" in doc and (not isinstance(doc["id"], str) or not re.fullmatch(r"[0-9a-f]{32}", doc["id"])):
        raise ValueError("Invalid document ID")
    validator(content(doc))
    for key in ("originalLabels", "importReport", "assets", "sources"):
        if not isinstance(doc.get(key), dict):
            raise ValueError("Invalid document " + key)
    for name, path in doc["assets"].items():
        if not ASSET.fullmatch(name) or Path(name).suffix.lower() not in IMAGE_TYPES or not isinstance(path, str) or not Path(path).is_absolute() or Path(path).suffix.lower() not in IMAGE_TYPES:
            raise ValueError("Invalid image resource")
    for path in doc["sources"].values():
        if not isinstance(path, str) or not Path(path).is_absolute():
            raise ValueError("Invalid source path")
    if not isinstance(doc.get("uploadDirectory"), str) or not Path(doc["uploadDirectory"]).is_absolute():
        raise ValueError("Invalid upload directory")
    return doc


def history_root():
    return Path(os.environ.get("PAPEREDITER_HISTORY_DIR", str(user_dir() / "history"))).resolve()


def path_key(path):
    return os.path.normcase(os.path.normpath(str(path)))


def content_hash(doc):
    # Stable across JSON formatting and removal of the legacy document UUID.
    return revision({k: v for k, v in doc.items() if k != "id"})


def path_status(path):
    try:
        Path(path).stat()
        return "present"
    except FileNotFoundError:
        # An unavailable network share/drive is not evidence of a move.
        anchor = Path(path).anchor
        try:
            Path(anchor).stat()
        except OSError:
            return "unknown"
        return "missing"
    except OSError:
        return "unknown"


@contextlib.contextmanager
def history_index():
    root = history_root()
    root.mkdir(parents=True, exist_ok=True)
    with file_lock(root / "index.lock", timeout=120):
        path = root / "index.json"
        index = json.loads(path.read_bytes()) if path.exists() else {}
        before = copy.deepcopy(index)
        yield index
        if index != before:
            replace_bytes(path, json_bytes(index))


_registered_paths_cache = {}

def _registry_stamp(path):
    stat = path.stat()
    return stat.st_mtime_ns, stat.st_size, stat.st_ino

def registered_history_paths():
    root = history_root()
    path = root / "index.json"
    try:
        stamp = _registry_stamp(path)
    except FileNotFoundError:
        _registered_paths_cache.pop(path, None)
        return {}
    cached = _registered_paths_cache.get(path)
    if cached is not None and cached[0] == stamp:
        return dict(cached[1])
    with file_lock(root / "index.lock", timeout=120):
        if not path.exists():
            return {}
        stamp = _registry_stamp(path)
        result = {rid: row["path"] for rid, row in json.loads(path.read_bytes()).items()}
        _registered_paths_cache[path] = (stamp, result)
        return dict(result)


def index_versions(history):
    head = history.head()
    ids = history.run("rev-list", history.ref).decode().splitlines() if head else []
    ids.reverse()
    result = {}
    # Large histories can contain gigabytes of uncompressed JSON. Bound
    # each Git batch instead of buffering the entire document history.
    for start in range(0, len(ids), 32):
        batch = ids[start:start + 32]
        for oid, doc in zip(batch, history.versions(batch)):
            result[content_hash(doc)] = oid
    return result


def resolve_history(filename, doc=None, attach_from=None, recover=False, new_copy=False, record_id=None):
    """Resolve identity under the registry lock; never rewrite old commits."""
    filename = Path(filename).resolve()
    root = history_root()
    key = path_key(filename)
    legacy = filename.with_name(filename.name + ".history.git")
    with history_index() as index:
        found = next(((rid, row) for rid, row in index.items() if path_key(row["path"]) == key), None)
        if attach_from:
            if found or legacy.exists():
                raise ValueError("Target already has a history; refusing to overwrite it")
            matches = [(rid, row) for rid, row in index.items() if path_key(row["path"]) == path_key(attach_from)]
            if len(matches) != 1 or path_status(matches[0][1]["path"]) == "present":
                raise ValueError("Select an unavailable registered source history")
            found = matches[0]
        if found:
            if new_copy:raise ValueError("This path already has a history; open it normally")
            rid, row = found
            target = root / (rid + ".git")
            if (legacy.exists() or row.get("versions") or attach_from) and not target.exists():
                raise ValueError("Registered history repository is missing; refusing to create a replacement")
            old_path = row["path"]
            row["path"] = str(filename)
            return rid, target, old_path
        if not legacy.exists() and doc is not None:
            h = content_hash(doc)
            matches = [(rid, row) for rid, row in index.items() if h in row.get("versions", {})]
            absent = [(rid, row) for rid, row in matches if path_status(row["path"]) != "present"]
            if len(absent) == 1 and len(matches) == 1 and path_status(absent[0][1]["path"]) == "missing" and absent[0][1].get("headHash") == h:
                rid, row = absent[0]
                if not (root / (rid + ".git")).is_dir():
                    raise ValueError("Matched history repository is missing")
                old_path = row["path"]
                row["path"] = str(filename)
                return rid, root / (rid + ".git"), old_path
            if absent:
                raise ValueError("History match is ambiguous or not the latest version. Use Relocate on the original record, or open as a new copy.")
        if recover and not legacy.exists():
            raise FileNotFoundError("No document history")
        # Keep the old internal identifier if unique so reading positions survive.
        old_id = doc.get("id") if doc else None
        rid = old_id if old_id and old_id not in index and not (root / (old_id + ".git")).exists() else uuid.uuid4().hex
        if record_id is not None:
            if not new_copy or not isinstance(record_id, str) or not re.fullmatch(r"[0-9a-f]{32}", record_id) or record_id in index or (root / (record_id + ".git")).exists():
                raise ValueError("Invalid or occupied replica history ID")
            rid = record_id
        target = root / (rid + ".git")
        row = {"path": str(filename), "versions": {}, "headHash": None}
        if legacy.exists():
            source = History(legacy)
            current = source.current()
            if doc and current and doc.get("id") and current.get("id") and doc["id"] != current["id"]:
                raise ValueError("Legacy history belongs to a different document")
            source.run("fsck", "--full")
            row["versions"] = index_versions(source)
            row["headHash"] = content_hash(current) if current else None
            # Copy and verify first, then publish the registry; retain the old
            # directory until the index is durable (cleanup below).
            # The index is the publication boundary; an unregistered
            # target is not visible to the editor. Copy directly to its
            # final unique directory, avoiding Windows directory rename
            # failures from virus scanners holding Git object handles.
            shutil.copytree(legacy, target)
            copied = History(target)
            copied.run("fsck", "--full")
            if copied.run("show-ref", allowed=(0, 1)) != source.run("show-ref", allowed=(0, 1)):
                raise RuntimeError("Legacy history changed during migration")
        index[rid] = row
    return rid, target, str(filename)



def resolve_native_history(filename,*,new_copy=False,record_id=None):
    """Register a native project under its own ID, independent of JSON history."""
    filename=Path(filename).resolve()
    target=filename.parent/".git"
    with history_index() as index:
        found=next(((rid,row) for rid,row in index.items() if path_key(row["path"])==path_key(filename)),None)
        if found:
            rid,row=found
            if new_copy or (record_id is not None and record_id != rid):raise ValueError("Native project already registered")
            if row.get("versions") and not target.is_dir():raise ValueError("Native Git history is missing")
        else:
            rid=record_id or uuid.uuid4().hex
            if record_id is not None and (not ISOLATED_HISTORY or not TAG.fullmatch(record_id) or record_id in index):
                raise ValueError("Invalid native replica registration")
            index[rid]={"path":str(filename),"versions":{},"headHash":None}
        return rid,target,str(filename)


def update_history_index(rid, filename, history, doc, oid):
    with history_index() as index:
        row = index[rid]
        if path_key(row["path"]) != path_key(filename):
            raise ValueError("Document was relocated; reopen it")
        # Initial v2 import and old repositories need all historical hashes.
        if not row["versions"] and Path(filename).suffix.lower()!=".tex":
            row["versions"] = index_versions(history)
        h = content_hash(doc)
        row["versions"][h] = oid
        row["headHash"] = h


def assert_history_path(rid, filename):
    # Coordinate with index replacement, including Windows file sharing.
    root = history_root()
    with file_lock(root / "index.lock", timeout=120):
        index = json.loads((root / "index.json").read_bytes())
        if path_key(index[rid]["path"]) != path_key(filename):
            raise ValueError("Document was relocated; reopen it")


def cleanup_legacy(filename, history):
    legacy = filename.with_name(filename.name + ".history.git")
    if legacy.exists():
        source = History(legacy)
        # Ensure every old ref is still present, allowing a new migration commit.
        refs = source.run("show-ref", allowed=(0, 1)).decode().splitlines()
        for line in refs:
            oid, ref = line.split()
            if ref == History.ref:
                history.run("merge-base", "--is-ancestor", oid, History.ref)
            elif history.run("rev-parse", ref).decode().strip() != oid:
                raise ValueError("Legacy history ref mismatch; original retained")
        def clear_readonly(func, path, exc):
            os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
            func(path)
        for attempt in range(12):
            try:
                shutil.rmtree(legacy, onerror=clear_readonly)
                break
            except OSError:
                if not legacy.exists():break
                if attempt == 11:raise
                time.sleep(min(.25 * (attempt + 1), 2))


def recovery_store(filename, ident):
    if Path(filename).suffix.lower()==".tex" and ISOLATED_HISTORY:
        from native_collab import NativeStore
        return NativeStore(history_root()/(ident+'.git'),ident)
    return collab_branches.Store(history_root()/(ident+'.git'),ident)


class SnapshotDocument:
    """Read saved v3 bytes and existing history without locks or initialization."""
    def __init__(self, filename, validator):
        self.filename = Path(filename).resolve()
        self.validator = validator
        self._history = None
        self.id = None

    def _registered_id(self):
        root=history_root()
        try:
            index=json.loads((root/'index.json').read_bytes())
        except (FileNotFoundError,PermissionError):
            return None
        matches=[rid for rid,row in index.items() if path_key(row['path'])==path_key(self.filename)]
        return matches[0] if len(matches)==1 and TAG.fullmatch(matches[0]) else None

    def _recovery_store(self):
        if not collab_branches.enabled():
            return None
        ident=self._registered_id()
        if not ident:return None
        store=recovery_store(self.filename,ident)
        return store if store.active() else None

    def state(self):
        store=self._recovery_store()
        target=store.document_path() if store else self.filename
        if target.suffix.lower()==".tex":
            from tex_storage import TexStorage
            backend=TexStorage(target)
            if backend.pending.exists():raise ValueError("Open the native project in PE to recover its transaction")
            doc,files=backend.read()
            if backend.pending.exists() or backend.text_map()!=files:
                raise ValueError("Native project changed during read; retry")
            doc=check_document(doc,self.validator)
        else:doc=check_document(json.loads(target.read_bytes()),self.validator)
        if not paragraph_index_valid(doc):
            raise ValueError('Invalid paragraph index; open the document in PaperEditer to repair it')
        result=document_state(doc)
        if store:result["collaborationBranch"]=True
        return result

    def existing_history(self):
        if self._history is None:
            root=history_root()
            self.id=self._registered_id()
            if not self.id:
                raise ValueError('No registered history for this document; open it in PaperEditer first')
            if self.filename.suffix.lower()==".tex":
                from tex_history import native_history_class
                store=self._recovery_store()
                self._history=native_history_class()(store.document_path() if store else self.filename,read_only=True)
            else:
                store=self._recovery_store()
                self._history=History(store.history_path() if store else root/(self.id+'.git'),read_only=True)
        return self._history

    def history_list(self, offset=0, limit=100, object_id=None):
        doc = self.state()
        node_scope = bool(object_id and any(n['id'] == object_id for space in SPACES for n in doc[space]))
        return self.existing_history().list(offset, limit, object_id, node_scope)

    def history_item(self, oid):
        return strip_annotation_titles(self.existing_history().item(oid))


def document_state(doc):
    result = content(doc)
    result['revision'] = revision(doc)
    result['paragraphs'] = copy.deepcopy(doc['paragraphs'])
    result['annotationAuthors'] = copy.deepcopy(doc.get('annotationAuthors', {}))
    return result


class Document:
    def __init__(self, filename, validator, attach_from=None, new_copy=False, record_id=None, *, background_history=False, replica_entry=None, account_actor=None):
        self.filename = Path(filename).resolve()
        self.validator = validator
        self._account_replica = replica_entry is not None
        self._account_actor = account_actor
        self._account_sync = {"status":"waiting"} if self._account_replica else None
        self._account_commit_callback = None
        self._tex = None
        if self.filename.suffix.lower()==".tex":
            if collaboration.ACTOR.get() is not None and not ISOLATED_HISTORY:
                raise ValueError("Native collaboration requires the isolated worker")
            from tex_storage import TexStorage
            self._tex=TexStorage(replica_entry or self.filename)
        self._native_background=bool(self._tex is not None and background_history)
        self._native_scan_ready=not self._native_background
        self._native_buffer=False
        self._native_live_lock=threading.RLock()
        self._history_first_edit=None
        self._history_last_edit=None
        self._native_asset_versions=None
        self.lock = threading.RLock()
        self.local = threading.local()
        physical = self._tex.entry if self._tex is not None else self.filename
        self.lockpath = physical.with_name(physical.name + ".lock")
        self._known = None
        self._known_head = None
        self._last_gc = time.monotonic()
        self._writes_since_gc = 0
        self._resource_cache = {}
        self._cached_raw = None
        self._cached_doc = None
        open_mark("document_setup")
        with self.lock, file_lock(self.lockpath):
            open_mark("document_lock_wait")
            raw = self._primary_read()
            index = json.loads(raw)
            legacy_v2 = index.get("format") == "paperediter" and index.get("version") == 2
            if not legacy_v2:
                check_document(index, self.validator)
            open_mark("document_validation")
            if self._tex is not None:
                if attach_from or (record_id is not None and not ISOLATED_HISTORY):raise ValueError("Native project history is independent")
                self.id,self.historypath,self.previous_path=resolve_native_history(self.filename,new_copy=new_copy,record_id=record_id)
                open_mark("history_registration")
                from tex_history import native_history_class
                self._main_history=native_history_class()(self._tex.entry)
                if self._account_replica:self.historypath=self._main_history.path
                open_mark("git_init")
            else:
                self.id, self.historypath, self.previous_path = resolve_history(
                    self.filename, None if legacy_v2 or new_copy else index, attach_from, new_copy=new_copy, record_id=record_id)
                if legacy_v2:self.migrate(raw)
                self._main_history = History(self.historypath)
            doc = index if self._tex is not None else self.read_doc()
            if self._native_background:self.history.pending_reason="opening"
            self.branches = recovery_store(self.filename,self.id)
            self._branch_histories = {}
            self.legacy_id = doc.get("id")
            if "id" in doc:
                # Preserve the pre-migration version and its commit identity.
                self.record(doc, "Initial version", "initial")
                doc.pop("id")
                self.replace(self._primary_read(), doc)
                self.record(doc, "Remove document UUID", "migration")
            if self._tex is None:cleanup_legacy(self.filename, self.history)
            open_mark("initial_metadata")
            if not paragraph_index_valid(doc):
                old = self.history.current()
                doc["paragraphs"] = rebuild(old, doc)
                self.replace(self._primary_read(), doc)
            open_mark("paragraph_index")
            self.record(doc, "Initial version", "initial")
            open_mark("initial_history")
            original = copy.deepcopy(doc)
            strip_annotation_titles(doc)
            if doc != original:
                self.replace(self._primary_read(), doc)
                self.record(doc, "Normalize annotations and retire legacy trash", "migration")
            original = copy.deepcopy(doc)
            migrated = split_annotation_locations(doc)
            if migrate_current_annotation_ranges(doc) or migrated:
                doc["paragraphs"] = rebuild(original, doc)
                self.replace(self._primary_read(), doc)
                self.record(doc, "Migrate annotation anchors", "migration")
            self._primary_readonly()
            if self._tex is not None and self._tex_doc==doc:
                self._cached_raw,self._cached_doc=self._tex_raw,copy.deepcopy(doc)
        open_mark("annotation_normalization")

    def migrate(self, raw):
        old = Package(self.filename)
        # The old manifest and all referenced files remain untouched except
        # for replacing the manifest only after a verified migration.
        with old.transaction() as tx:
            index = tx["index"]
            def load(name, default=None):
                return json.loads(old.read(name)) if old.exists(name) else default
            doc = dict(format="paperediter", version=VERSION,
                       thesis=[], blocks=[], trash=load("trash.json", []),
                       originalLabels=load("original_labels.json", {}), importReport=load("import-report.json", {}),
                       assets={}, sources={}, uploadDirectory=str(self.filename.with_name(self.filename.stem + "-assets")))
            for space, key in (("thesis", "outline.json"), ("blocks", "blocks.json")):
                doc[space] = [dict(n, body=old.read(n["file"]).decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")) for n in load(key)]
            for logical, relative in index["files"].items():
                target = str(old.resolve(relative))
                if logical.startswith("assets/") and Path(target).suffix.lower() in IMAGE_TYPES:
                    doc["assets"][Path(logical).name] = target
                elif logical.startswith("original/") or logical == "references.bib":
                    doc["sources"][logical] = target
            for relative in index.get("sourceFiles", []):
                doc["sources"][relative] = str(old.resolve(relative))
            for obj in index.get("objects", []):
                for key in ("sourcePath", "originalPath"):
                    if obj.get("id") and obj.get(key):
                        doc["sources"][obj["id"] + ":" + key] = str(old.resolve(obj[key]))
            snapshots = []
            previous = None
            for name in old.names("history/"):
                if name.endswith(".json"):
                    prior = load(name)
                    past = {**doc, **{k: prior.get(k, [] if k == "trash" else None) for k in (*SPACES, "trash")}}
                    check_document(past, self.validator)
                    past["paragraphs"] = rebuild(previous, past)
                    snapshots.append((name, past))
                    previous = past
            doc["paragraphs"] = rebuild(previous, doc)
            check_document(doc, self.validator)
        backup = self.filename.with_name(self.filename.name + ".v2-" + uuid.uuid4().hex[:8] + ".backup")
        with backup.open("xb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        if self.historypath.exists():
            raise FileExistsError("History path already exists; migration was not applied")
        staging = self.historypath.with_name(self.historypath.name + ".migration-" + uuid.uuid4().hex[:8])
        history = History(staging)
        versions = []
        for name, past in snapshots:
            date = None
            try:
                date = datetime.datetime.fromisoformat(Path(name).stem[:10] + "T" + Path(name).stem[11:23].replace("-", ":", 2) + "+00:00")
            except ValueError:
                pass
            versions.append((past, "Migrated " + Path(name).stem, "migration", date))
        versions.append((doc, "Migrated current document", "migration", None))
        history.import_snapshots(versions)
        if history.current() != doc:
            raise RuntimeError("Migration verification failed")
        # Re-read old editable files after the potentially long history import.
        # A legacy editor must not race migration and silently lose a change.
        with old.transaction():
            for space, key in (("thesis", "outline.json"), ("blocks", "blocks.json")):
                actual = [dict(n, body=old.read(n["file"]).decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")) for n in json.loads(old.read(key))]
                if actual != doc[space]:
                    raise RuntimeError("Legacy document changed during migration")
            actual_trash = json.loads(old.read("trash.json")) if old.exists("trash.json") else []
            if actual_trash != doc["trash"]:
                raise RuntimeError("Legacy trash changed during migration")
        if self.filename.read_bytes() != raw:
            raise RuntimeError("Legacy manifest changed during migration")
        # Windows may briefly retain a handle to the newly created Git files
        # (e.g. a scanner). Retry the same atomic rename, never replace an
        # existing history directory or hide a persistent permission error.
        for attempt in range(8):
            try:
                staging.rename(self.historypath)
                break
            except PermissionError as exc:
                if os.name != 'nt' or getattr(exc, 'winerror', None) not in (5, 32, 33) or self.historypath.exists() or attempt == 7:
                    raise
                time.sleep(.15 * (attempt + 1))
        self.replace(raw, doc)

    def _primary_read(self):
        if self._tex is None:return self.filename.read_bytes()
        self._tex.recover()
        save_mark("recover")
        open_mark("source_recovery")
        data=self._tex.text_map()
        save_mark("read_source")
        open_mark("tex_read")
        data=self._tex.ensure_portable(data)
        save_mark("resource_check")
        open_mark("resource_check")
        if getattr(self,"_tex_data",None)!=data:
            doc=self._tex.project_doc(data)
            save_mark("decode_source")
            open_mark("tex_decode")
            self._tex_doc,self._tex_data=doc,data
            self._tex_raw=json_bytes(doc)
            save_mark("encode_projection")
            open_mark("projection_encode")
        return self._tex_raw

    def _primary_readonly(self):
        if self._tex is None:readonly(self.filename)

    def read_doc(self):
        return check_document(json.loads(self._primary_read()),self.validator)

    @property
    def history(self):
        return getattr(self.local, "branch_history", None) or self._main_history

    def branch_history(self,key):
        if key not in self._branch_histories:
            self._branch_histories[key]=self.branches.history(key) if self._tex is not None else History(self.branches.history_path(key))
        return self._branch_histories[key]

    def record(self, doc, message, source, *, background=False, force=False):
        if getattr(self.local,"branch",None):
            return self.history.append(doc,message,source)
        head = self.history.head()
        if self._tex is not None and not background and source in ("initial","external") and (self._native_background or getattr(self,"_queued_history",None)):
            return head
        native_files=(self._tex_data if background else self._tex.text_map()) if self._tex is not None else None
        pending=self._tex is not None and self.history.pending_reason
        if pending and not force and source=="external" and time.monotonic()<self.history.pending_retry_at:
            return head
        same=not pending and self._known == doc and self._known_head == head and getattr(self,"_known_tex",None)==native_files
        if background and self._tex is not None:
            # HEAD alone cannot reveal uncommitted worktree changes (including
            # image-only edits). Let Git inspect its own incremental index.
            if (self._account_replica and not ISOLATED_HISTORY and
                    getattr(self,"_queued_history",None) and
                    self.history.has_saved_projection(native_files,doc)):
                # The account source has just been read or written under
                # its disk lock. Append checks the real Git index itself;
                # no separate status scan or duplicate source decode.
                oid=self.history.append(doc,message,source,prepared=native_files)
            else:
                dirty=self.history.worktree_dirty()
                if same and not dirty:return head
                if head and not dirty:
                    oid=head
                    self.history.pending_reason=None
                else:oid=self.history.append(doc,message,source)
        else:
            if same:return head
            oid=self.history.append(doc, message, source)
        if oid is None and self._tex is not None:
            return head
        self._known_tex=native_files
        if not self._account_replica:
            update_history_index(self.id, self.filename, self.history, doc, oid)
        if oid != head:
            self._writes_since_gc += 1
        self._known, self._known_head = copy.deepcopy(doc), oid
        if self._account_replica and self._account_commit_callback and (oid != head or pending):
            self._account_commit_callback(self.id)
        return oid

    def enable_native_buffer(self):
        """One live projection per registered server document, never a JSON file."""
        if self._tex is None or self._native_buffer:return
        with self.lock, self._native_live_lock:
            self._native_live=copy.deepcopy(self._tex_doc)
            self._native_base=self._native_live
            self._native_error=None
            self._native_history_error=None
            self._native_due=0
            self._native_first=None
            self._native_message=("Automatic save","editor")
            self._native_generation=0
            self._native_buffer=True
            self._native_scan_ready=True

    def native_status(self):
        with self._native_live_lock:
            result={"sourcePending":self._native_live is not self._native_base,
                    "sourceError":self._native_error,
                    "restoreEpoch":getattr(self,"_native_restore_epoch",None),
                    "historyPending":"queued" if self._native_live is not self._native_base else self.history.pending_reason}
            if self._account_replica:result["syncStatus"]=dict(self._account_sync)
            return result

    def account_ready(self):
        if not self._account_replica:return True
        with self._native_live_lock:
            return (self._native_live is self._native_base and not self._native_error
                    and not self.history.pending_reason)

    def save_native_memory_snapshot(self):
        """Explicit local recovery copy; never flush, merge or encode TeX."""
        if not self._native_buffer:
            raise ValueError("Not a resident PeTeX document")
        with self._native_live_lock:
            live=copy.deepcopy(self._native_live)
            base=copy.deepcopy(self._native_base)
            status=self.native_status()
            captured=datetime.datetime.now(datetime.timezone.utc)
            entry=str(self.filename)
        rev=revision(live)
        stamp=captured.strftime("%Y%m%d-%H%M%S-%f")
        target=user_dir()/"manual-recovery"/self.id/(stamp+"-"+uuid.uuid4().hex+".json")
        data=dict(format="petex-memory-snapshot",version=1,documentId=self.id,
                  source=entry,capturedAt=captured.isoformat(),revision=rev,
                  status=status,document=live,base=base)
        encoded=json_bytes(data)
        backup_path=None
        backup_error=None
        try:
            replace_bytes(target,encoded)
            backup_path=str(target)
        except OSError as exc:
            # A failed local recovery write must not prevent browser recovery.
            backup_error=str(exc)
        filename=f"petex-{self.id}-{stamp}-{target.stem.rsplit('-',1)[-1]}.json"
        return dict(path=backup_path,backupError=backup_error,filename=filename,
                    snapshotJson=encoded.decode("utf-8"),revision=rev,
                    capturedAt=data["capturedAt"],**status)

    def _native_projection(self):
        # The live model is replaced, never mutated in place. Cache a detached
        # projection by object identity; Git / persistence status stays dynamic.
        doc=self._native_live
        cached=getattr(self,"_native_projection_cache",None)
        if cached is None or cached[0] is not doc:
            state=document_state(doc)
            metadata=dict(assetPaths=copy.deepcopy(doc["assets"]),
                          originalLabels=copy.deepcopy(doc["originalLabels"]),
                          importReport=copy.deepcopy(doc["importReport"]))
            cached=(doc,state,metadata)
            self._native_projection_cache=cached
        return cached[1],cached[2]

    def native_state(self, metadata=False, *, response=False):
        with self._native_live_lock:
            open_mark("live_lock_wait")
            state,extra=self._native_projection()
            result={**state,**self.native_status()}
            if metadata:result.update(extra)
            # HTTP only adds top-level request-specific fields and serializes
            # the detached snapshot. Other callers get independent copies.
            return result if response else copy.deepcopy(result)

    def _accept_native(self,payload,message,source,asset_resolver):
        with save_profile("accept",self.id), self._native_live_lock:
            save_mark("live_lock_wait")
            doc=self._native_live
            epoch=getattr(self,"_native_restore_epoch",None)
            if epoch is not None and payload.get("restoreEpoch")!=epoch:
                return 409,{"error":"Document was restored; reload before saving"}
            if payload.get("revision")!=self._native_projection()[0]["revision"]:
                save_fields(result="revision_conflict")
                return 409,{"error":"Native project revision changed; synchronize before saving"}
            save_mark("revision_check")
            target=self._prepare_save(doc,payload,source,asset_resolver)
            save_mark("prepare_complete")
            save_fields(result="unchanged")
            if target!=doc:
                now=time.monotonic()
                self._native_last_accept=now
                if self._account_replica:self._account_sync={"status":"waiting"}
                if self._native_first is None:self._native_first=now
                self._native_live=target
                # _prepare_save has checked this exact immutable snapshot.
                # Later browser edits replace it, never mutate it in place.
                self._native_validated_target=copy.deepcopy(target)
                self._native_message=(message,source)
                self._native_due=min(now+0.6,self._native_first+2.0)
                self._note_history_edit(now)
                self._native_generation+=1
                self._wake_native_jobs()
                save_fields(result="accepted",generation=self._native_generation)
            save_mark("publish_memory")
            result={**self._save_result(target,source=source),**self.native_status()}
            save_mark("prepare_response")
            return 200,result

    def _native_work(self,disk,force=False):
        """Called under the disk lock; do not hold the live lock during I/O."""
        with self._native_live_lock:
            base,target=self._native_base,self._native_live
            proof=getattr(self,"_native_validated_target",None)
            validated=target==proof
            message,source=self._native_message
            now=time.monotonic()
            save_mark("select_live_snapshot")
            if target is not base and not force and now<self._native_due and not (
                    not self._native_error and self._history_max_due(now)):
                save_fields(result="debounce")
                return disk,False
            if target is not base:
                accepted=getattr(self,"_native_last_accept",now)
                save_fields(target_generation=self._native_generation,
                            accepted_to_work_ms=round((now-accepted)*1000,2),
                            work_deadline_lateness_ms=round((now-self._native_due)*1000,2))
        if target is base:
            with self._native_live_lock:
                if self._native_live is target:
                    if disk!=target:
                        self._native_live=self._native_base=copy.deepcopy(disk)
                        self._native_generation+=1
                    if self._native_error:
                        self._native_error=None
                        self._native_generation+=1
            return disk,True
        try:
            if disk==base:
                candidate=copy.deepcopy(target)
            else:
                candidate,conflicts=self._merge_full(base,target,disk)
                if conflicts:raise ValueError("External TeX edit conflicts with received edits; both versions retained")
            save_mark("prepare_candidate")
            if candidate!=disk:
                self.replace(self.local.raw,candidate,validated=proof if validated and disk==base else None)
                save_mark("replace_complete")
                self.queue_native_history(message,source)
                save_mark("queue_history")
            saved=candidate
        except Exception as exc:
            save_fields(result="failed",error_type=type(exc).__name__)
            with self._native_live_lock:
                error=str(exc)
                if self._native_error!=error:self._native_generation+=1
                self._native_error=error
                self._native_due=time.monotonic()+2
            if force:raise
            return disk,False
        with self._native_live_lock:
            if self._native_live is target:
                self._native_live=self._native_base=copy.deepcopy(saved)
                self._native_first=None
                if not self.history.pending_reason and not getattr(self,"_queued_history",None):
                    self._history_first_edit=self._history_last_edit=None
            else:
                # Later edits were based on target, not the merged/normalized
                # disk projection. Rebase those edits on the next pass.
                self._native_base=target
            self._native_error=None
            self._native_generation+=1
            save_fields(result="persisted",source_pending=self._native_live is not self._native_base)
        if self._account_replica and candidate==disk and self.account_ready() and self._account_commit_callback:
            self._account_commit_callback(self.id)
        save_mark("publish_saved_status")
        return saved,True

    def _wake_native_jobs(self):
        wake=getattr(self,"_native_job_wake",None)
        if wake is not None:wake.set()

    def native_job_deadline(self):
        """Only pending source/history work, never periodic source scans."""
        # A busy receiver must not delay the dispatcher for other documents.
        if not self._native_live_lock.acquire(blocking=False):
            return time.monotonic()+.05
        try:
            if self._native_live is not self._native_base:
                due=self._native_due
                if not self._native_error and self._history_first_edit is not None:
                    due=min(due,self._history_first_edit+30.0)
                return due
            if self.history.pending_reason:
                return self.history.pending_retry_at
            return None
        finally:
            self._native_live_lock.release()

    def native_scan_due(self,now,idle_due):
        if self._account_replica:
            due=self.native_job_deadline()
            return due is not None and now>=due
        with self._native_live_lock:
            if self._native_live is not self._native_base:
                return now>=self._native_due or (not self._native_error and self._history_max_due(now))
            if self.history.pending_reason and now>=self.history.pending_retry_at:return True
            return now>=idle_due

    def flush_native_source(self):
        if self._native_buffer:
            with self._native_live_lock:
                pending=self._native_live is not self._native_base
            if pending:
                with self.transaction(True):pass

    def native_source_review(self, token=None, choices=None, apply=False):
        """Review and resolve a live/disk conflict without a second store."""
        if not self._native_buffer:
            raise ValueError("Not a resident PeTeX document")
        with self.lock, self._native_live_lock:
            with self._disk_transaction(True) as disk:
                base,live=self._native_base,self._native_live
                current=hashlib.sha256(json_bytes([self._native_generation,base,live,disk])).hexdigest()
                if token is not None and token!=current:
                    raise ValueError("Versions changed; reopen the source conflict review")
                if apply and token is None:
                    raise ValueError("Review the current source versions first")
                if live is base:
                    return {"token":current,"conflicts":[],"pending":False}
                if choices is None:choices={}
                if not isinstance(choices,dict) or any(v not in ("local","remote") for v in choices.values()):
                    raise ValueError("Invalid source conflict choices")
                candidate,conflicts=self._merge_full(base,live,disk,choices) if disk!=base else (live,[])
                if not apply:
                    return {"token":current,"conflicts":conflicts,"pending":True}
                if conflicts:
                    raise ValueError("Unresolved source conflicts")
                if candidate!=disk:
                    self.replace(self.local.raw,candidate)
                    self.queue_native_history("Resolve source conflict","editor")
                self._native_live=self._native_base=copy.deepcopy(candidate)
                self._native_first=None
                self._native_error=None
                self._native_generation+=1
                return {"pending":False,"conflicts":[]}

    @contextlib.contextmanager
    def transaction(self, write=False, lock_timeout=15):
        if not self._native_buffer or getattr(self.local,"doc",None) is not None:
            with self._disk_transaction(write,lock_timeout) as doc:yield doc
            return
        # Explicit file-dependent operations are a barrier. Ordinary editor
        # acceptance and state reads never enter this transaction.
        with self.lock, self._native_live_lock:
            with self._disk_transaction(write,lock_timeout) as disk:
                saved,_=self._native_work(disk,force=True)
                self.local.doc,self.local.raw=saved,self._tex_raw
                try:yield saved
                finally:
                    if write:
                        self._primary_read()
                        actual=self._tex_doc
                        if self._account_replica:self.refresh_native_asset_versions(actual)
                    else:actual=self._tex_doc
                    if actual!=self._native_live:
                        self._native_live=self._native_base=copy.deepcopy(actual)
                        self._native_generation+=1

    @contextlib.contextmanager
    def _disk_transaction(self, write=False, lock_timeout=15):
        if self._tex is not None and collaboration.ACTOR.get() is not None and not ISOLATED_HISTORY:
            raise ValueError("Native collaboration requires the isolated worker")
        existing = getattr(self.local, "doc", None)
        if existing is not None:
            yield existing
            return
        with self.lock, file_lock(self.lockpath, timeout=lock_timeout):
            save_mark("disk_lock_wait")
            assert_history_path(self.id, self.filename)
            save_mark("assert_history_path")
            key=collab_branches.account_key(collab_branches.actor()) if not self._account_replica and (self._tex is None or ISOLATED_HISTORY) and collab_branches.enabled() else None
            branch=self.branches.active(key) if key else None
            if branch:
                target=self.branches.document_path(key)
                if self._tex is not None:
                    from tex_storage import TexStorage
                    storage=TexStorage(target)
                    storage.recover()
                    data=storage.ensure_portable(storage.text_map())
                    doc=check_document(storage.project_doc(data),self.validator)
                    raw=json_bytes(doc)
                    self.local.branch_storage,self.local.branch_data=storage,data
                else:
                    raw=target.read_bytes()
                    doc=check_document(json.loads(raw),self.validator)
                self.local.branch,self.local.branch_path,self.local.branch_history=branch,target,self.branch_history(key)
                self.local.doc,self.local.raw=doc,raw
                try:
                    self.record(doc,"Recovered user branch save","recovery")
                    normalized=strip_annotation_titles(copy.deepcopy(doc))
                    if normalized!=doc:
                        self.replace(raw,normalized)
                        self.record(normalized,"Retire legacy trash","migration")
                        doc=normalized
                        self.local.doc=doc
                        self.local.raw=json_bytes(doc) if self._tex is not None else target.read_bytes()
                    yield doc
                finally:
                    self.local.doc=self.local.raw=self.local.branch=self.local.branch_path=self.local.branch_history=None
                    self.local.branch_storage=self.local.branch_data=None
                return
            raw = self._primary_read()
            if raw == self._cached_raw:
                doc = copy.deepcopy(self._cached_doc)
            else:
                doc = check_document(json.loads(raw), self.validator)
                if "id" in doc:
                    doc.pop("id")
                    self.replace(raw, doc)
                    raw = self._primary_read()
                if not paragraph_index_valid(doc):
                    old = self.history.current()
                    doc["paragraphs"] = rebuild(old, doc)
                    self.replace(raw, doc)
                    raw = self._primary_read()
                original = copy.deepcopy(doc)
                strip_annotation_titles(doc)
                if doc != original:
                    self.record(original, "Before normalizing annotations", "external")
                    self.replace(raw, doc)
                    raw = self._primary_read()
                    self.record(doc, "Normalize annotations and retire legacy trash", "migration")
                original = copy.deepcopy(doc)
                migrated = split_annotation_locations(doc)
                if migrate_current_annotation_ranges(doc) or migrated:
                    self.record(original, "Before migrating annotation anchors", "external")
                    doc["paragraphs"] = rebuild(original, doc)
                    self.replace(raw, doc)
                    self.record(doc, "Migrate annotation anchors", "migration")
                    raw = self._primary_read()
                legacy_sections=[n for n in doc["thesis"] if "numbered" not in n and not section_numbered(n)]
                if legacy_sections:
                    self.record(doc, "Before migrating section numbering", "external")
                    for n in legacy_sections:n["numbered"]=False
                    self.replace(raw, doc)
                    self.record(doc, "Migrate section numbering", "migration")
                    raw = self._primary_read()
                self._cached_raw, self._cached_doc = raw, copy.deepcopy(doc)
            self._primary_readonly()
            self.record(doc, "External modification / recovered save", "external")
            self.local.doc = doc
            self.local.raw = raw
            save_mark("disk_transaction_ready")
            try:
                yield doc
            finally:
                self.local.doc = self.local.raw = None

    def replace(self, expected, doc, *, asset_updates=None, validated=None):
        if asset_updates and self._tex is None:
            raise ValueError("Prepared images require a native project")
        from server import validate_document_state, validate_virtual_paths
        if validated is not None and doc==validated and self.validator is validate_document_state:
            # The exact accepted content is already validated. Recheck
            # only the filesystem-dependent part at the write boundary.
            for space in SPACES:
                validate_virtual_paths([n["file"] for n in doc[space]],space)
            save_fields(reused_accept_validation=True)
        else:
            check_document(doc, self.validator)
            save_fields(reused_accept_validation=False)
        save_mark("validate_before_write")
        target=getattr(self.local,"branch_path",None)
        if target:
            if self._tex is not None:
                storage=self.local.branch_storage
                data=self.local.branch_data
                old=storage.project_doc(data)
                if json_bytes(old)!=expected:raise RuntimeError("Personal native version changed; retry")
                self.branches.save_snapshot(doc)
                self.local.branch_data=storage.save(doc,old,data,asset_updates=asset_updates)
                self.branches.save_snapshot(doc)
                return
            if target.read_bytes()!=expected:
                raise RuntimeError("User branch changed during save; retry")
            self.branches.save_snapshot(doc)
            replace_bytes(target,json_bytes(doc))
            return
        if self._tex is not None:
            if self._tex_raw!=expected:
                raise RuntimeError("Document changed during save; retry")
            data=self._tex.save(doc,self._tex_doc,self._tex_data,asset_updates=asset_updates)
            # Reuse the just-validated, transactionally written projection.
            self._tex_data=data
            self._tex_doc=copy.deepcopy(doc)
            self._tex_raw=json_bytes(doc)
            self._cached_raw=self._tex_raw
            self._cached_doc=copy.deepcopy(doc)
            save_mark("update_projection_cache")
            # The editor validator and lossless round-trip have already
            # established legality. Publish a content proof, not another
            # full source check; Git will verify the committed bytes.
            if not ISOLATED_HISTORY:
                from server import validate_document_state
                if self.validator is validate_document_state:
                    from petex import remember_saved_projection
                    remember_saved_projection(data, self._tex_doc, self._tex._save_canonical[2])
            save_mark("remember_validation")
            self.history.remember_projection(data, self._tex_doc)
            save_mark("remember_history_projection")
            return
        if self.filename.read_bytes() != expected:
            raise RuntimeError("Document changed during save; retry")
        try:
            readonly(self.filename, False)
            replace_bytes(self.filename, json_bytes(doc))
        finally:
            readonly(self.filename)

    def state(self):
        if self._native_buffer and getattr(self.local,"doc",None) is None:return self.native_state()
        with self.transaction() as doc:
            result=document_state(doc)
            if self._tex is not None:
                result["historyPending"]=self.history.pending_reason
                self._native_scan_ready=True
            if getattr(self.local,"branch",None):
                result["collaborationBranch"]=True
            return result

    def _prepare_save(self, doc, payload, source, asset_resolver):
        if payload.get("trash"):
            raise ValueError("Legacy recycle-bin writes are no longer supported; refresh the editor")
        next_doc = {**copy.deepcopy(doc), **{k: copy.deepcopy(payload.get(k, doc[k])) for k in SPACES}, "trash":[] }
        if "title" in payload:
            if payload["title"] is None:next_doc.pop("title", None)
            else:next_doc["title"]=payload["title"]
        actor=collaboration.ACTOR.get()
        if actor and actor.get('guest'):
            if source!='editor' or payload.get('trash'):raise ValueError('Visitors cannot restore or delete content')
            validate_guest_save(doc,next_doc,actor)
        if source == "review":
            # Rejecting prose is not rejecting its annotations. Re-map
            # existing anchors; never resurrect historical annotations.
            previous = {n["id"]: n for n in doc["thesis"]}
            for n in next_doc["thesis"]:
                old = previous.get(n["id"])
                if old and old["body"] != n["body"]:
                    n["body"] = collapse_empty_annotation_ranges(
                        preserve_range_anchors(old["body"], old["body"], n["body"], include_points=True))
            next_doc["blocks"] = copy.deepcopy(doc["blocks"])
        for space in SPACES:
            for i, n in enumerate(next_doc[space]):
                n["order"] = i
        strip_annotation_titles(next_doc)
        next_doc["paragraphs"] = rebuild(doc, next_doc)
        save_mark("rebuild_paragraphs")
        strip_legacy_annotation_ranges(next_doc)
        register_example_resource(next_doc)
        self.register_staged_images(next_doc)
        clipboard = payload.get("clipboardAssets", {})
        if not isinstance(clipboard, dict):
            raise ValueError("Invalid clipboard resources")
        if asset_resolver or clipboard:
            # Only resources newly inserted by this explicit editor save.
            # A public replica's unresolved aliases must not trigger private
            # resource registration merely because the master later saves.
            added = copied_asset_names(next_doc) - copied_asset_names(doc) - next_doc["assets"].keys()
            for name in sorted(added):
                path = clipboard.get(name)
                if collaboration.ACTOR.get() is None and isinstance(path, str) and len(path) <= 4096 and "\x00" not in path and Path(path).is_absolute() and Path(path).suffix.lower() in IMAGE_TYPES:
                    entry = (path, None)
                else:
                    entry = asset_resolver(name) if asset_resolver else None
                if entry is not None:
                    path, fingerprint = entry
                    next_doc["assets"][name] = path
                    if fingerprint:
                        next_doc.setdefault("assetHashes", {})[name] = fingerprint
        collaboration.stamp_annotations(doc,next_doc)
        save_mark("prepare_metadata_resources")
        check_document(next_doc, self.validator)
        save_mark("validate_received_document")
        validate_annotation_locations(next_doc)
        reject_encoding_loss(doc, next_doc)
        save_mark("validate_annotations_encoding")
        return next_doc

    def _save_result(self,doc,*,source="editor",branch=False,submitted=None):
        result={"revision":revision(doc),"paragraphs":doc["paragraphs"],
                "annotationAuthors":doc.get("annotationAuthors",{}),"assetPaths":doc["assets"],
                "collaborationBranch":branch}
        if self._tex is not None:result["historyPending"]=self.history.pending_reason
        if (collaboration.ACTOR.get() or {}).get("guest"):
            active={n["id"] for n in doc["blocks"]}
            result["annotationAuthors"]={k:v for k,v in result["annotationAuthors"].items() if k in active}
        if source=="review":result["reviewDocument"]=content(doc)
        if submitted is not None:
            result["submittedRevision"]=revision(submitted)
            result["submittedParagraphs"]=submitted["paragraphs"]
            result["savedState"]={**document_state(doc),"assetPaths":doc["assets"],
                    "originalLabels":doc["originalLabels"],"importReport":{} if collaboration.ACTOR.get() is not None else doc["importReport"],
                    "collaborationBranch":branch}
            if (collaboration.ACTOR.get() or {}).get("guest"):
                result["savedState"]["trash"]=[]
                active={n["id"] for n in doc["blocks"]}
                result["savedState"]["annotationAuthors"]={k:v for k,v in result["annotationAuthors"].items() if k in active}
                result["annotationAuthors"]=result["savedState"]["annotationAuthors"]
        return result

    def _base_for_submission(self,expected):
        oid,base=self.history.find_revision_commit(expected)
        if base is not None:return oid,base
        if self.history is not self._main_history:
            oid,base=self._main_history.find_revision_commit(expected)
            if base is not None:return None,base
        base=self.branches.get_snapshot(expected)
        if base is not None:return None,base
        key=collab_branches.account_key(collab_branches.actor())
        if self.branches.history_path(key).exists():
            return None,self.branch_history(key).find_revision(expected)
        return None,None

    def _needs_personal_branch(self):
        return (not self._account_replica and (self._tex is None or ISOLATED_HISTORY) and collab_branches.enabled()
                and collab_branches.actor()["id"] != collaboration.ADMIN_ID
                and not getattr(self.local,"branch",None))

    def _commit_personal(self,base,local,main,*,message,source):
        """Create a personal head from the exact revision the editor saw.
        This path intentionally never invokes the merge algorithm.
        The document lock protects the one-head-per-account invariant.
        """
        if local == base:
            return 200,self._save_result(main,source=source,submitted=local if main!=base else None)
        case=self.branches.attempt(base,local,main,source=source)
        saved=self.branches.activate(case,local,message=message,source=source)
        result=local if saved is None else saved
        self.branches.finish(case,result=result,status="branched")
        return 200,self._save_result(result,source=source,branch=True,submitted=local)

    def _history_max_due(self,now):
        return self._history_first_edit is not None and now>=self._history_first_edit+30.0

    def _history_edit_deadline(self):
        return min(self._history_last_edit+2.0,self._history_first_edit+30.0)

    def _note_history_edit(self,now):
        # Called under the live lock. The history clock begins at acceptance,
        # not after the (independently coalesced) source write completes.
        if self._history_first_edit is None:self._history_first_edit=now
        self._history_last_edit=now
        if self.history.pending_reason=="queued":
            self.history.pending_retry_at=self._history_edit_deadline()
            self._wake_native_jobs()

    def queue_native_history(self,message,source):
        with self._native_live_lock:
            if not self._native_buffer or self._history_first_edit is None:
                if not self._native_buffer and not getattr(self,"_queued_history",None):
                    self._history_first_edit=None
                self._note_history_edit(time.monotonic())
            self._queued_history=(message,source)
            self.history.pending_reason="queued"
            self.history.pending_retry_at=self._history_edit_deadline()
            self._wake_native_jobs()

    def flush_native_history(self,doc,*,force=False):
        if self._tex is None:return True
        if getattr(self.local,"branch",None):
            return bool(self.record(doc,"Recovered personal source","recovery"))
        with self._native_live_lock:
            queued=getattr(self,"_queued_history",None)
            started=time.monotonic()
            last_edit=self._history_last_edit
            first_edit=self._history_first_edit
            if not force:
                if started<self.history.pending_retry_at:return False
                if self._native_buffer and self._native_live is not self._native_base and not self._history_max_due(started):
                    return False
        message,source=queued or ("External modification / recovered save","external")
        if self._account_replica and self._account_actor:
            # A background writer has no HTTP request context. Attribute
            # saved account source to its actual owner, including recovery.
            with collaboration.as_actor(self._account_actor):
                oid=self.record(doc,message,source if queued else "editor",background=True,force=force)
        else:
            oid=self.record(doc,message,source,background=True,force=force)
        if self.history.pending_reason:return False
        with self._native_live_lock:
            self._queued_history=None
            if self._native_buffer and self._native_live is not self._native_base:
                # Edits accepted during disk I/O/commit belong to the next
                # batch. Start a new bounded window without losing them.
                self._history_first_edit=min(started,self._history_last_edit or started)
            else:
                self._history_first_edit=self._history_last_edit=None
        if queued and oid and last_edit is not None:
            print("Native history timing:",self.id,json.dumps({
                "last_edit_to_start_ms":round((started-last_edit)*1000,1),
                "batch_age_ms":round((started-first_edit)*1000,1),
                "commit_ms":round((time.monotonic()-started)*1000,1),
            }),flush=True)
        return bool(oid)

    def _commit_change(self,doc,next_doc,*,message,source,defer_history=False):
        if self._needs_personal_branch():
            return self._commit_personal(doc,next_doc,doc,message=message,source=source)
        timings={}
        if next_doc!=doc:
            started=time.perf_counter()
            self.replace(self.local.raw,next_doc)
            written=time.perf_counter()
            if self._tex is not None and defer_history and not getattr(self.local,"branch",None):
                self.queue_native_history(message,source)
            else:
                self.record(next_doc,message,source)
                if self._tex is not None and not getattr(self.local,"branch",None) and not self.history.pending_reason:
                    with self._native_live_lock:
                        self._queued_history=None
                        if not self._native_buffer or self._native_live is self._native_base:
                            self._history_first_edit=self._history_last_edit=None
            if self._tex is not None:
                timings={"sourceWriteMs":round((written-started)*1000,1),
                         "historyMs":round((time.perf_counter()-written)*1000,1)}
        result=self._save_result(next_doc,source=source,branch=bool(getattr(self.local,"branch",None)))
        if self._tex is not None:result["saveTiming"]=timings
        return 200,result

    def _merge_full(self,base,local,remote,choices=None):
        choices=choices or {}
        plan=merge_content(content(base),content(local),content(remote),choices)
        conflicts=plan["conflicts"]
        result={**remote,**plan["state"]}
        if "title" not in plan["state"]:result.pop("title",None)
        missing=object()
        for field in ("assets","sources","assetHashes","sourceHashes"):
            maps=[d.get(field,{}) for d in (base,local,remote)]
            merged={}
            for name in dict.fromkeys(k for m in maps for k in m):
                o,a,b=(m.get(name,missing) for m in maps)
                if a==b or b==o:v=a
                elif a==o:v=b
                else:
                    key="resource:"+field+":"+name
                    selected=choices.get(key)
                    if selected not in ("local","remote"):
                        conflicts.append({"key":key,"label":"Resource "+name,"local":None if a is missing else a,"remote":None if b is missing else b})
                    v=b if selected=="remote" else a
                if v is not missing:merged[name]=v
            if merged or field in result:result[field]=merged
        def notes(d):
            return {n["id"]:{k:v for k,v in n.items() if k!="order"} for n in d["blocks"]}
        old,a,b=map(notes,(base,local,remote))
        authors=dict(remote.get("annotationAuthors",{}))
        for ident,value in local.get("annotationAuthors",{}).items():
            if a.get(ident)!=old.get(ident) or ident not in authors:
                if ident not in b or b.get(ident)==old.get(ident) or a.get(ident)==b.get(ident):
                    authors[ident]=value
        if authors:result["annotationAuthors"]=authors
        if local.get("remoteEdited") or remote.get("remoteEdited"):result["remoteEdited"]=True
        if not conflicts:
            result["paragraphs"]=rebuild(remote,result)
            strip_legacy_annotation_ranges(result)
            register_example_resource(result)
            self.register_staged_images(result)
            check_document(result,self.validator)
            validate_annotation_locations(result)
            reject_encoding_loss(remote,result)
        return result,conflicts

    def _submit_concurrent(self,oid,base,local,doc,*,message,source):
        # Durable original snapshots and resource bytes precede experimental
        # merging, even if the eventual merge succeeds or raises.
        case=self.branches.attempt(base,local,doc,source=source)
        try:
            result,conflicts=self._merge_full(base,local,doc)
            if not conflicts and (collaboration.ACTOR.get() or {}).get("guest"):
                validate_guest_save(doc,result,collaboration.ACTOR.get())
            error=None
        except Exception:
            result=None
            conflicts=[]
            error=traceback.format_exc()
        if conflicts or error:
            self.branches.finish(case,conflicts=conflicts,error=error,status="self-conflict")
            return 409,{"error":"Concurrent edit conflict; original submission retained","conflicts":conflicts,"recoveryCase":case["id"]}
        if result!=doc:
            self.replace(self.local.raw,result)
            self.record(result,message,source)
        self.branches.finish(case,result=result,status="merged")
        return 200,self._save_result(result,source=source,branch=bool(getattr(self.local,"branch",None)),submitted=local)

    def save(self, payload, message="Automatic save", source="editor", asset_resolver=None, concurrent=True, defer_history=False):
        if self._native_buffer and defer_history:
            return self._accept_native(payload,message,source,asset_resolver)
        with self.transaction(True) as doc:
            if payload.get("revision") != revision(doc):
                # Older clients cannot adopt an arbitrary merged response.
                # The first personal save is exact, so no cross-user merge is
                # needed even if the shared head moved since the page opened.
                personal=self._needs_personal_branch()
                if self._tex is not None and not ISOLATED_HISTORY:return 409,{"error":"Native project revision changed; refresh before saving"}
                if not collab_branches.enabled() or source!="editor" or (not concurrent and not personal):
                    return 409, {"error": "Document revision changed"}
                oid,base=self._base_for_submission(payload.get("revision"))
                if base is None:
                    return 409, {"error":"Unknown document revision; original browser draft retained","missingBase":True}
                local=self._prepare_save(base,payload,source,asset_resolver)
                if personal:
                    if not concurrent and local==base:
                        return 409,{"error":"Document revision changed"}
                    return self._commit_personal(base,local,doc,message=message,source=source)
                return self._submit_concurrent(oid,base,local,doc,message=message,source=source)
            next_doc=self._prepare_save(doc,payload,source,asset_resolver)
            return self._commit_change(doc,next_doc,message=message,source=source,defer_history=defer_history)

    def review_branch(self,key,choices=None,versions=None,*,automatic=False):
        if automatic:
            return {"status":"manual-required"}
        with collab_branches.editor_scope(False),self.transaction(True) as main:
            head=self.branches.active(key)
            if not head:raise ValueError("No active user recovery branch")
            local=check_document(self.branches.read_current(key),self.validator)
            base=self.branches.get_snapshot(head.get("frozenBase",head["base"]),key)
            native_local=self.branches.archive_projection(local) if self._tex is not None else local
            native_main=self.branches.archive_projection(main) if self._tex is not None else main
            current=[revision(native_local),revision(native_main)]
            if choices is not None and versions!=current:
                return {"status":"changed","versions":current}
            case=self.branches.attempt(base,local,main,source="branch-review" if choices is None else "branch-merge",key=key)
            try:
                if self._tex is not None:
                    merged,conflicts=self._merge_full(base,native_local,native_main,choices)
                else:merged,conflicts=self._merge_full(base,local,main,choices)
                error=None
            except Exception:
                merged=None;conflicts=[];error=traceback.format_exc()
            if choices is None:
                self.branches.finish(case,result=merged if not conflicts and not error else None,conflicts=conflicts,error=error,status="preview",key=key)
                return {"status":"review","versions":current,"conflicts":conflicts,"error":error}
            if conflicts or error:
                self.branches.finish(case,conflicts=conflicts,error=error,status="conflict",key=key)
                return {"status":"conflict","versions":current,"conflicts":conflicts,"error":error}
            if self._tex is not None:
                merged,updates=self.branches.prepare_current(self._tex,main,merged)
            else:updates=None
            if merged!=main or updates:
                self.replace(self.local.raw,merged,asset_updates=updates)
                self.record(merged,"Merge user recovery branch","recovery-merge")
            self.branches.finish(case,result=merged,status="merged",key=key)
            self.branches.deactivate(key,case)
            return {"status":"merged","revision":revision(merged)}

    def retry_branches(self):
        # Compatibility with older management clients: never publish without
        # an explicit administrator review and version-checked confirmation.
        return []

    def edit(self, operations, expected, message=None):
        with self.transaction(True) as doc:
            if expected == revision(doc):
                next_doc = apply_operations(doc, operations)
            else:
                if self._tex is not None and not ISOLATED_HISTORY:return 409,{"error":"Native project revision changed; read and retry"}
                if collab_branches.enabled():
                    oid,base=self._base_for_submission(expected)
                    if not base:return 409,{"error":"Document revision changed; read and retry"}
                    local=apply_operations(base,operations)
                    strip_legacy_annotation_ranges(local)
                    register_example_resource(local)
                    self.register_staged_images(local)
                    collaboration.stamp_annotations(base,local)
                    check_document(local,self.validator)
                    validate_annotation_locations(local)
                    reject_encoding_loss(base,local)
                    if self._needs_personal_branch():
                        return self._commit_personal(base,local,doc,message=message or "Agent edit",source="agent")
                    return self._submit_concurrent(oid,base,local,doc,message=message or "Agent edit",source="agent")
                base = self.history.find_revision(expected)
                if not base:
                    return 409, {"error": "Document revision changed; read and retry"}
                local = apply_operations(base, operations)
                reject_encoding_loss(base, local)
                plan = merge_content(content(base), content(local), content(doc))
                if plan["conflicts"]:
                    return 409, {"error": "Concurrent edit conflict; read and resolve", "conflicts": plan["conflicts"]}
                next_doc = {**doc, **plan["state"]}
                if not plan["state"].get("title"):next_doc.pop("title", None)
                next_doc["paragraphs"] = rebuild(doc, next_doc)
                for key in ("assets", "sources", "uploadDirectory"):
                    if local[key] != base[key]:
                        if doc[key] != base[key] and local[key] != doc[key]:
                            return 409, {"error": "Concurrent resource registration conflict"}
                        next_doc[key] = local[key]
            strip_legacy_annotation_ranges(next_doc)
            register_example_resource(next_doc)
            collaboration.stamp_annotations(doc,next_doc)
            check_document(next_doc, self.validator)
            validate_annotation_locations(next_doc)
            reject_encoding_loss(doc, next_doc)
            return self._commit_change(doc,next_doc,message=message or "Agent edit",source="agent")

    def _restore_resident(self,oid,expected):
        # Restore is deliberately NOT a transaction() barrier: pending edits
        # are discarded, not encoded or committed. Keep the disk and live
        # locks until both the exact native tree and its projection agree.
        with self.lock, self._native_live_lock, file_lock(self.lockpath,timeout=15):
            if expected!=revision(self._native_live):
                return 409,{"error":"Document revision changed; synchronize before restoring"}
            assert_history_path(self.id,self.filename)
            if self.history.git_operation() or (self.history.path/"index.lock").exists() or self.history.run("diff","--cached","--name-only"):
                return 409,{"error":"Finish active Git operations before restoring"}
            past=strip_annotation_titles(self.history.item(oid))
            check_document(past,self.validator)
            validate_annotation_locations(past)
            if not paragraph_index_valid(past):raise ValueError("Invalid historical paragraph index")
            self._primary_read()
            restored=self.history.restore_files(oid,self._tex_data)
            if restored!=past:raise RuntimeError("Historical projection changed")
            self._primary_read()
            self._native_live=self._native_base=copy.deepcopy(self._tex_doc)
            self._native_first=None
            self._native_due=0
            self._native_validated_target=None
            self._native_error=None
            self._native_history_error=None
            self._native_generation+=1
            self._native_restore_epoch=uuid.uuid4().hex
            self._queued_history=None
            self._history_first_edit=self._history_last_edit=None
            self.history.pending_reason=None
            self.history.pending_retry_at=0
            self.refresh_native_asset_versions(self._native_live)
            if self._account_replica:self._account_sync={"status":"waiting"}
            self.queue_native_history("Restore native project "+oid[:12],"restore")
            self.flush_native_history(self._native_live,force=True)
            result=self._save_result(self._native_live,source="restore")
            result["restoredState"]={**self.native_state(metadata=True),"assetVersion":self._native_asset_versions}
            return 200,result

    def restore(self, oid, expected, object_id=None):
        if self._native_buffer and not object_id and not self._needs_personal_branch() and not self.history.imported_commit(oid):
            return self._restore_resident(oid,expected)
        with self.transaction(True) as doc:
            if expected != revision(doc):
                return 409, {"error": "Document revision changed; synchronize before restoring"}
            if self._tex is not None and not self.flush_native_history(doc,force=True):
                return 409,{"error":"Git history is pending; finish Git operations before restoring"}
            past = strip_annotation_titles(self.history.item(oid))
            if self._tex is not None and self._needs_personal_branch():
                if object_id:raise ValueError("Create your personal version before restoring a single object")
                desired=self.branches.archive_projection(past,image=lambda name:self.history.history_image_bytes(oid,name))
                desired["uploadDirectory"]=doc["uploadDirectory"]
                check_document(desired,self.validator)
                validate_annotation_locations(desired)
                return self._commit_personal(doc,desired,doc,message="Restore shared version "+oid[:12],source="restore")
            if self._tex is not None and not object_id and self.history.imported_commit(oid):
                # Remote portable history contains the shared editor content,
                # not the master's private preamble, bibliography or paths.
                # Restore only the portable projection and versioned figures.
                next_doc=copy.deepcopy(doc)
                for space in SPACES:
                    prior={n["id"]:n for n in doc[space]}
                    next_doc[space]=copy.deepcopy(past[space])
                    for node in next_doc[space]:
                        if node["id"] in prior:
                            for field in ("file","source"):
                                if field in prior[node["id"]]:node[field]=prior[node["id"]][field]
                if "title" in past:next_doc["title"]=past["title"]
                else:next_doc.pop("title",None)
                next_doc["paragraphs"]=copy.deepcopy(past["paragraphs"])
                next_doc["trash"]=[]
                if "annotationAuthors" in past:next_doc["annotationAuthors"]=copy.deepcopy(past["annotationAuthors"])
                else:next_doc.pop("annotationAuthors",None)
                updates={}
                for name in past["assets"]:
                    target=self._tex.path("figures/"+name)
                    before=target.read_bytes() if target.is_file() else None
                    after=self.history.history_image_bytes(oid,name)
                    next_doc["assets"][name]=str(target)
                    updates[name]=(before,after)
                check_document(next_doc,self.validator)
                validate_annotation_locations(next_doc)
                if not paragraph_index_valid(next_doc):raise ValueError("Invalid historical paragraph index")
                self.replace(self.local.raw,next_doc,asset_updates=updates)
                self.record(next_doc,"Restore shared native version "+oid[:12],"restore")
                return 200,self._save_result(next_doc,source="restore")
            if self._tex is not None and not object_id:
                # Whole-project restore is an exact native source restore,
                # including preamble/template and bibliography changes that
                # the legacy editor projection cannot represent.
                check_document(past,self.validator)
                validate_annotation_locations(past)
                if not paragraph_index_valid(past):
                    raise ValueError("Invalid historical paragraph index")
                restored=self.history.restore_files(oid,self.local.branch_data if getattr(self.local,"branch",None) else self._tex_data)
                if restored!=past:raise RuntimeError("Historical projection changed")
                if getattr(self.local,"branch",None):self.local.branch_data=self.local.branch_storage.text_map()
                self.record(restored,"Restore native project "+oid[:12],"restore")
                return 200,self._save_result(restored,source="restore")
            if object_id:
                old, current = object_value(past, object_id), object_value(doc, object_id)
                if not old or not current:
                    raise ValueError("Object missing in one version; restore whole document for structural changes")
                next_doc = copy.deepcopy(doc)
                if "node" in old and "node" in current:
                    # Restore content/metadata, keep the current tree position.
                    n = next(n for n in next_doc[current["space"]] if n["id"] == object_id)
                    restored = {**old["node"], **{k: n.get(k) for k in ("parent", "level", "order", "file")}}
                    n.clear()
                    n.update(restored)
                    next_doc["paragraphs"][object_id] = copy.deepcopy(past["paragraphs"].get(object_id, []))
                elif old.get("kind") == current.get("kind") == "paragraph":
                    next_doc = apply_operations(doc, [{"op":"update","id":object_id,"body":old["raw"],"preserveAnchors":False}])
                elif "raw" in old and "raw" in current and old["kind"] == current["kind"]:
                    n = next(n for n in next_doc[current["space"]] if n["id"] == current["owner"])
                    m = next(m for m in OBJECT.finditer(n["body"]) if m[2] == object_id)
                    n["body"] = n["body"][:m.start()] + old["raw"] + n["body"][m.end():]
                    next_doc["paragraphs"] = rebuild(doc, next_doc)
                else:
                    raise ValueError("Object type changed")
                # Restore referenced resources if no current mapping exists.
                for key in ("assets", "sources"):
                    next_doc[key] = {**past[key], **next_doc[key]}
            else:
                next_doc = {k: v for k, v in past.items() if k != "id"}
                next_doc["assets"] = {**doc["assets"], **past["assets"]}
                if "assetHashes" in doc or "assetHashes" in past:
                    next_doc["assetHashes"] = {**doc.get("assetHashes", {}), **past.get("assetHashes", {})}
            for n in next_doc["thesis"] + next_doc["blocks"]:
                n["body"] = collapse_empty_annotation_ranges(n["body"], discard_orphans=True)
            split = split_annotation_locations(next_doc)
            strip_legacy_annotation_ranges(next_doc)
            if split or not paragraph_index_valid(next_doc):
                next_doc["paragraphs"] = rebuild(doc, next_doc)
            collaboration.stamp_annotations(doc,next_doc)
            check_document(next_doc, self.validator)
            validate_annotation_locations(next_doc)
            return self._commit_change(doc,next_doc,message="Restore " + (object_id + " " if object_id else "") + oid[:12],source="restore")

    def upload(self, name, data):
        if not ASSET.fullmatch(name) or Path(name).suffix.lower() not in IMAGE_TYPES:
            raise ValueError("Invalid asset name")
        with self.transaction(True) as doc:
            if name in doc["assets"]:
                target = Path(doc["assets"][name])
                if target.read_bytes() != data:
                    raise ValueError("Asset collision")
                return
            target = Path(doc["uploadDirectory"]) / name
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.exists():
                if target.read_bytes() != data:
                    raise ValueError("Asset collision")
            else:
                with target.open("xb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
            next_doc = copy.deepcopy(doc)
            next_doc["assets"][name] = str(target.resolve())
            next_doc.setdefault("assetHashes", {})[name] = digest(data)
            self._commit_change(doc,next_doc,message="Register image",source="editor")

    def stage_upload(self, name, data):
        """Durably stage bytes without changing the document revision.

        The next save referencing the content-addressed image registers it in
        the same commit as the text. Staged files survive draft reload/restart.
        """
        if not UPLOADED_ASSET.fullmatch(name) or digest(data)[:24] != name.split('.')[0]:
            raise ValueError("Invalid uploaded image name")
        with self.transaction() as doc:
            target = Path(doc['assets'].get(name) or Path(doc['uploadDirectory']) / name)
            if target.exists():
                if target.read_bytes() != data:
                    raise ValueError("Asset collision")
            elif name in doc['assets']:
                raise FileNotFoundError(name)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                replace_bytes(target, data)

    def staged_image(self, doc, name):
        if not UPLOADED_ASSET.fullmatch(name):
            raise FileNotFoundError(name)
        target = Path(doc['uploadDirectory']) / name
        if not target.is_file() or target.stat().st_size > 20 * 1024 * 1024:
            raise FileNotFoundError(name)
        data = target.read_bytes()
        h = digest(data)
        if h[:24] != name.split('.')[0]:
            raise FileNotFoundError(name)
        return target, data, h

    def register_staged_images(self, doc):
        nodes = doc['thesis'] + doc['blocks']
        names = {name for node in nodes for name in UPLOADED_REF.findall(node['body'])}
        missing = names - doc['assets'].keys()
        if not missing:
            return
        doc['assets'] = dict(doc['assets'])
        doc['assetHashes'] = dict(doc.get('assetHashes', {}))
        for name in missing:
            try:
                target, _, h = self.staged_image(doc, name)
            except FileNotFoundError:
                continue  # Preserve existing behavior for unresolved references.
            doc['assets'][name] = str(target.resolve())
            doc['assetHashes'][name] = h

    def asset_registration(self, name):
        """Resolve a registered image without reading or copying its bytes."""
        if not ASSET.fullmatch(name) or Path(name).suffix.lower() not in IMAGE_TYPES:
            return None
        with self.live_read() as doc:
            path = doc["assets"].get(name)
            if path:
                return path, doc.get("assetHashes", {}).get(name)
            if name == EXAMPLE_IMAGE:
                return str(EXAMPLE_IMAGE_PATH.resolve()), None
            # A just-uploaded source image may still be waiting for autosave.
            if UPLOADED_ASSET.fullmatch(name):
                try:
                    target, _, fingerprint = self.staged_image(doc, name)
                    return str(target.resolve()), fingerprint
                except (FileNotFoundError, PermissionError):
                    pass
            return None

    @contextlib.contextmanager
    def live_read(self):
        if self._native_buffer:
            with self._native_live_lock:doc=self._native_live
            yield doc
        else:
            with self.transaction() as doc:yield doc

    def asset(self, name):
        with self.live_read() as doc:
            path = doc["assets"].get(name)
            if not path and name == EXAMPLE_IMAGE:
                path = EXAMPLE_IMAGE_PATH
            if not path:
                return self.staged_image(doc, name)[1]
            return Path(path).read_bytes()

    def historical_asset(self, oid, name):
        if self._native_buffer:return self.history.historical_image(oid,name)
        with self.transaction():
            if self._tex is not None:return self.history.historical_image(oid,name)
            past=self.history.item(oid)
            path=past['assets'].get(name)
            if not path:raise FileNotFoundError(name)
            data=Path(path).read_bytes()
            expected=past.get('assetHashes',{}).get(name)
            if expected and hashlib.sha256(data).hexdigest()!=expected:raise FileNotFoundError(name)
            return data

    def browser_history_list(self,offset=0,limit=100,list_head=None):
        # Browser reads never flush source or force Git commits. Background
        # scan owns completeness and history maintenance.
        if not self._native_buffer:
            return self.history_list(offset,limit,partial=True,list_head=list_head)
        result=self.history.browser_list(offset,limit,list_head)
        status=self.native_status()
        error=status["sourceError"] or self._native_history_error
        reason=status["historyPending"]
        if error:history_status={"state":"error","reason":error}
        elif reason or status["sourcePending"] or not self._known_head or self._known_head!=result["nativeHead"]:
            history_status={"state":"pending","reason":reason or "checking"}
        else:history_status={"state":"complete","reason":None}
        result.pop("nativeHead")
        result["historyStatus"]=history_status
        return result

    def history_list(self, offset=0, limit=100, object_id=None, partial=False, list_head=None):
        with self.live_read() as doc:
            node_scope=bool(object_id and any(n["id"]==object_id for space in SPACES for n in doc[space]))
            history=self.history
        # Git snapshots are immutable; the potentially expensive index scan
        # must not retain the document write lock.
        return history.list(offset,limit,object_id,node_scope,partial,list_head)

    def history_item(self, oid):
        if self._native_buffer:return strip_annotation_titles(self.history.item(oid))
        with self.transaction():
            return strip_annotation_titles(self.history.item(oid))

    def checkpoint_history(self, expected):
        with self.transaction() as doc:
            if expected != revision(doc):
                raise ValueError("Document revision changed; synchronize before clearing trash")
            if self._tex is None or self._needs_personal_branch():
                raise ValueError("Native Git history required")
            if not self.flush_native_history(doc,force=True) or self.history.pending_reason:
                raise ValueError("Current version is saved but Git history is pending")
            return {"id":self.history.head()}

    def tag(self, oid=None, name=None, clear=False, expected=None):
        with self.transaction() as doc:
            if expected and expected != revision(doc):
                raise ValueError("Document revision changed; synchronize before tagging")
            if self._needs_personal_branch():
                raise ValueError("Save your own edits before naming a version; shared history is administrator-managed")
            if self._tex is not None and not oid:self.flush_native_history(doc,force=True)
            if self._tex is not None and not oid and self.history.pending_reason:
                raise ValueError("Current version is saved but Git history is pending")
            return self.history.tag(oid or self.history.head(), name, clear)

    def refresh_native_asset_versions(self,doc):
        # Live image invalidation is independent of Git's history queue.
        # Stat signatures are transient HTTP cache keys, not image history.
        versions={}
        for name,filename in sorted(doc["assets"].items()):
            try:
                stat=Path(filename).stat()
                versions[name]="-".join(format(n,"x") for n in
                    (stat.st_size,stat.st_mtime_ns,stat.st_ctime_ns,stat.st_ino))
            except OSError:
                versions[name]="missing"
        self._native_asset_versions=versions

    def _prepared_account_due(self):
        if not self._account_replica or ISOLATED_HISTORY:return False
        with self._native_live_lock:
            return (self._native_live is self._native_base and not self._native_error and
                    self.history.pending_reason=="queued" and
                    time.monotonic()>=self.history.pending_retry_at and
                    self._native_base==self._tex_doc and
                    self.history.has_saved_projection(self._tex_data,self._tex_doc))

    def _flush_prepared_account(self,lock_timeout):
        """Commit a completed account save without reading all sources again.

        Native status and staged blob IDs still detect unexpected external
        changes. No working-tree files are modified by history publication.
        """
        if not self._prepared_account_due():return False
        from tex_history import PreparedSnapshotChanged
        with self.lock, file_lock(self.lockpath,timeout=lock_timeout):
            if not self._prepared_account_due() or self._tex.pending.exists():return False
            assert_history_path(self.id,self.filename)
            try:
                self.flush_native_history(self._tex_doc)
            except PreparedSnapshotChanged:
                # No ref was published. Reopen the disk projection and
                # perform the normal reconciliation of external changes.
                return False
            self._native_history_error=None
            return True

    def scan(self, lock_timeout=15):
        if self._native_buffer:
            with self._native_live_lock:
                pending=self._native_live is not self._native_base
                now=time.monotonic()
                accepted=getattr(self,"_native_last_accept",now)
                due=self._native_due
                generation=self._native_generation
            if pending:
                with save_profile("persist",self.id,result="attempt",
                                  generation=generation,
                                  accepted_to_scan_ms=round((now-accepted)*1000,2),
                                  deadline_lateness_ms=round((now-due)*1000,2)):
                    return self._scan(lock_timeout)
        return self._scan(lock_timeout)

    def _scan(self, lock_timeout=15):
        if self._native_buffer:
            source_checked=False
            try:
                if self._prepared_account_due():
                    source_checked=True
                    if self._flush_prepared_account(lock_timeout):return
                    source_checked=False
                with self._disk_transaction(True,lock_timeout) as disk:
                    self.refresh_native_asset_versions(disk)
                    save_mark("image_versions")
                    saved,complete=self._native_work(disk)
                    source_checked=True
                    if complete:
                        if self._account_replica and saved!=disk:
                            self.refresh_native_asset_versions(saved)
                            save_mark("saved_image_versions")
                        self.flush_native_history(saved)
                        save_mark("history_job")
                        self._native_history_error=None

            except (OSError,ValueError,RuntimeError) as exc:
                if source_checked:self._native_history_error=str(exc)
                if not source_checked:
                    with self._native_live_lock:
                        if self._native_error!=str(exc):self._native_generation+=1
                        self._native_error=str(exc)
                        self._native_due=time.monotonic()+2
                raise
            return
        if self._tex is not None and not self._native_scan_ready:return
        with self.transaction(True, lock_timeout=lock_timeout) as doc:
            if self._tex is not None:
                self.refresh_native_asset_versions(doc)
                self.flush_native_history(doc)
                return
            hashes = {}
            for name, filename in doc["assets"].items():
                path = Path(filename)
                try:
                    s = path.stat()
                    signature = (filename, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
                    old = self._resource_cache.get(name)
                    if old and old[0] == signature:
                        h = old[1]
                    else:
                        with path.open("rb") as f:
                            h = hashlib.file_digest(f, "sha256").hexdigest() if hasattr(hashlib, "file_digest") else digest(f.read())
                    self._resource_cache[name] = (signature, h)
                    hashes[name] = h
                except OSError:
                    hashes[name] = None
            if hashes != doc.get("assetHashes", {}):
                next_doc = {**doc, "assetHashes": hashes}
                self.replace(self.local.raw, next_doc)
                self.record(next_doc, "External resource fingerprint update", "external")
            # GC on a separate low-frequency schedule, not each save.
            if time.monotonic() - self._last_gc > 86400 or self._writes_since_gc >= 200:
                self.history.run("gc", "--no-detach", "--prune=never")
                self._last_gc = time.monotonic()
                self._writes_since_gc = 0


def recover_document(filename, validator, oid=None):
    """Explicit recovery only: retain a byte-for-byte copy of corrupt input."""
    filename = Path(filename).resolve()
    if filename.suffix.lower()==".tex":
        raise ValueError("Native project recovery uses the PE transaction journal; JSON recovery is unavailable")
    lockpath = filename.with_name(filename.name + ".lock")
    with file_lock(lockpath):
        rid, historypath, _ = resolve_history(filename, recover=True)
        if not historypath.is_dir():
            raise FileNotFoundError("No document history")
        history = History(historypath)
        head = history.current()
        target = history.item(oid) if oid else head
        check_document(target, validator)
        target.pop("id", None)
        strip_annotation_titles(target)
        raw = filename.read_bytes() if filename.exists() else None
        if raw is not None:
            try:
                check_document(json.loads(raw), validator)
            except (ValueError, TypeError, KeyError, UnicodeError):
                pass
            else:
                raise ValueError("Document is valid; use normal restore")
            backup = filename.with_name(filename.name + ".corrupt-" + uuid.uuid4().hex[:8] + ".backup")
            with backup.open("xb") as f:
                f.write(raw)
                f.flush()
                os.fsync(f.fileno())
            if filename.read_bytes() != raw:
                raise RuntimeError("File changed during recovery")
            readonly(filename, False)
        try:
            replace_bytes(filename, json_bytes(target))
        finally:
            if filename.exists():
                readonly(filename)
        oid = history.append(target, "Recover corrupt document", "restore")
        update_history_index(rid, filename, history, target, oid)
        cleanup_legacy(filename, history)
        return {"revision": revision(target), "backup": str(backup) if raw is not None else None}
