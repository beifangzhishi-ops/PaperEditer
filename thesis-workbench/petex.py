"""PeTeX authoring rules, project validation and account synchronization."""
import argparse
from contextlib import closing
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time


RULES = Path(__file__).resolve().with_name("PE-TEX.md")
DEFAULT_AI_RULES = (
    "阅读正文时同时查看关联批注。默认仅在依据批注实际修改文档后，在原批注正文开头以“AI：”简洁回复实际处理结果，保留原文及此前讨论，不重复回复。未经用户要求不删除批注。\n\n"
    "当已有图片有助于表达正文、方案或提案时，主动插入实际图片，而不是仅列出图片名称、路径或 ID。\n\n"
    "LaTeX 公式中的正体文字使用 \\mathrm{...}，不用 \\rm。"
)
MAX_AI_RULES = 32768


def ai_rules_path():
    from local_runtime import user_dir
    return user_dir() / "petex-ai-rules.md"


def validate_ai_rules(value):
    if not isinstance(value, str) or len(value) > MAX_AI_RULES or "\0" in value:
        raise ValueError("Invalid AI writing rules")
    try:
        value.encode("utf-8")
    except UnicodeError as exc:
        raise ValueError("Invalid AI writing rules encoding") from exc
    return value.replace("\r\n", "\n").replace("\r", "\n")


def ai_rules():
    try:
        value = ai_rules_path().read_text(encoding="utf-8")
    except FileNotFoundError:
        value = DEFAULT_AI_RULES
    return {"rules": validate_ai_rules(value), "default": DEFAULT_AI_RULES}


def save_ai_rules(payload):
    from workspace import replace_bytes
    if not isinstance(payload, dict) or set(payload) != {"rules"}:
        raise ValueError("Invalid AI writing rules payload")
    value = validate_ai_rules(payload["rules"])
    replace_bytes(ai_rules_path(), value.encode("utf-8"))
    return {"rules": value, "default": DEFAULT_AI_RULES}


@lru_cache(maxsize=1)
def _validator_fingerprint():
    """Separate successful results whenever the checker implementation changes."""
    root = Path(__file__).resolve().parent
    digest = hashlib.sha256(("petex-check-v1:" + sys.version + ":" + sys.platform).encode())
    try:
        # Conservative source-build invalidation includes the validator's
        # transitive local dependencies, rather than a hand-maintained version.
        if getattr(sys, "frozen", False):
            with Path(sys.executable).open("rb") as stream:
                digest.update(hashlib.file_digest(stream, "sha256").digest())
        else:
            for path in sorted(root.glob("*.py")):
                if not path.name.startswith("test_"):
                    digest.update(path.name.encode())
                    digest.update(hashlib.sha256(path.read_bytes()).digest())
    except OSError:
        return None
    return digest.hexdigest()


def _check_key(data, resources):
    version = _validator_fingerprint()
    if version is None:
        return None
    digest = hashlib.sha256(version.encode())
    for name, raw in sorted(data.items()):
        digest.update(name.encode("utf-8") + b"\0")
        digest.update(hashlib.sha256(raw).digest())
    digest.update(hashlib.sha256(resources).digest())
    return digest.hexdigest()


def _portable_key(blobs, names):
    """Fingerprint the validation inputs, independent of commit and checkout."""
    version = _validator_fingerprint()
    if version is None:
        return None
    digest = hashlib.sha256(("portable-v1:" + version).encode())
    for name, oid in sorted(blobs.items()):
        digest.update(name.encode("utf-8") + b"\0" + oid.encode("ascii") + b"\0")
    for name in sorted(names):
        digest.update(b"figure:" + name.encode("utf-8") + b"\0")
    return digest.hexdigest()


def _portable_source_key(data, names):
    from tex_storage import LOCAL, RESOURCE_VIEW
    # The standard Git blob identity lets an Agent check before committing
    # and lets synchronization recognize the result without a checkout.
    blobs = {name: hashlib.sha1(b"blob " + str(len(raw)).encode("ascii") + b"\0" + raw).hexdigest()
             for name, raw in data.items() if name not in (LOCAL, RESOURCE_VIEW)}
    return _portable_key(blobs, names)


@lru_cache(maxsize=512)
def _valid_metadata(raw):
    import tex_snapshot
    for _ in tex_snapshot.records(raw.decode("utf-8")):
        pass
    return True


def _check_image_references(doc):
    """Validate actual body image references, not a redundant registry."""
    from workspace import IMAGE
    missing={m[2][len("/assets/"):] for node in doc["thesis"]
             for m in IMAGE.finditer(node["body"])}-doc["assets"].keys()
    if missing:
        raise ValueError("Missing figure file: "+", ".join(sorted(missing)))


def _tree_key(repo, entries):
    from tex_storage import ASSET_NAME, TEXT_NAME
    blobs, names, spellings = {}, [], {}
    # Require the normal PeTeX checkout contract. If attributes
    # can transform the blob bytes, use the full on-disk checker.
    attributes = False
    for path, oid, mode in entries:
        name = path.decode("utf-8")
        if mode not in (0o100644, 0o100755):
            return None
        parts = name.split("/")
        if any(not part or part in (".", "..") or part.endswith((".", " "))
               or ":" in part or "\\" in part for part in parts):
            return None
        if len(parts) > 2 and parts[0] in ("metadata", "annotations") and parts[1].lower().endswith(".tex"):
            return None
        for i in range(1, len(parts) + 1):
            part = "/".join(parts[:i])
            old = spellings.setdefault(part.casefold(), part)
            if old != part:
                return None
        if parts[0].casefold() == ".pe-local":
            return None
        if parts[-1].casefold() == ".gitattributes":
            if name != ".gitattributes" or repo[oid].data != b"*.tex -text diff merge\n*.bib -text diff merge\n":
                return None
            attributes = True
        if TEXT_NAME.fullmatch(name):
            blobs[name] = oid.decode("ascii")
        elif len(parts) == 2 and parts[0] in ("metadata", "annotations") and parts[1].lower().endswith(".tex"):
            return None
        elif len(parts) == 2 and parts[0] == "figures" and ASSET_NAME.fullmatch(parts[1]):
            names.append(parts[1])
        elif name in ("annotations", "metadata", "sections", "figures"):
            return None
    if not attributes:
        return None
    return _portable_key(blobs, names)


def verified_git_content(root, commit):
    """Recognize exact portable source already checked locally."""
    try:
        from dulwich.repo import Repo
        from dulwich.objects import Commit, Tree
        from dulwich.object_store import iter_tree_contents
        with Repo(str(root)) as repo:
            obj = repo[commit.encode("ascii")]
            tree = obj.tree if isinstance(obj, Commit) else obj.id if isinstance(obj, Tree) else None
            if tree is None or len(tree) != 40:return False
            key = _tree_key(repo, ((item.path,item.sha,item.mode) for item in iter_tree_contents(repo.object_store,tree)))
        return _checked(key) is not None
    except Exception:
        return False


def _check_inputs(entry):
    """Read exactly the inputs the checker consumes, including filesystem safety."""
    from tex_storage import TexStorage, RESOURCE_VIEW
    store = TexStorage(entry)
    if store.pending.exists():
        return None
    data = store.text_map()
    uploads = store.root / ".pe-local" / "uploads"
    if uploads.resolve() != uploads or store.pending.exists():
        return None
    resources = data[RESOURCE_VIEW]
    return store, data, resources, _check_key(data, resources)


def _cache_file():
    from local_runtime import user_dir
    return user_dir() / "petex-check.sqlite3"


def _checked(key):
    if key is None:
        return None
    try:
        path = _cache_file()
        if not path.is_file():
            return None
        with closing(sqlite3.connect(path, timeout=.25)) as db:
            row = db.execute("SELECT 1 FROM checked_content WHERE key=?", (key,)).fetchone()
        if row is not None:
            return True
    except (OSError, ValueError, sqlite3.Error):
        pass
    return None


def _remember_check(key, *, portable=None):
    if key is None:
        return
    path = _cache_file()
    stamp = time.time_ns()
    entries = [(key, stamp)]
    if portable is not None and portable != key:
        entries.append((portable, stamp))
    _write_checks(path,entries)


def _write_checks(path, entries):
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path, timeout=.25)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS checked_content (key TEXT PRIMARY KEY, checked INTEGER NOT NULL)")
            db.executemany("INSERT INTO checked_content VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET checked=excluded.checked WHERE excluded.checked>=checked_content.checked",entries)
            db.execute("DELETE FROM checked_content WHERE key IN (SELECT key FROM checked_content ORDER BY checked DESC LIMIT -1 OFFSET 1024)")
    except (OSError, ValueError, sqlite3.Error):
        # An unavailable cache never blocks real validation.
        pass


def check(entry):
    """Share successful, exact-content checks between PE and Agent processes."""
    def current_inputs():
        try:
            return _check_inputs(entry)
        except (OSError, ValueError, RuntimeError, KeyError, IndexError, TypeError):
            return None

    inputs = current_inputs()
    key = inputs[3] if inputs is not None else None
    cached = _checked(key)
    if cached is not None:
        after = current_inputs()
        if after is not None and after[1:3] == inputs[1:3]:
            return []
        return [("main.tex", None, "Source changed during check; retry")]
    validated = {}
    errors = _check_uncached(entry, validated, inputs)
    if not errors:
        after = current_inputs()
        if after is None or after[1:3] != validated["snapshot"]:
            return [("main.tex", None, "Source changed during check; retry")]
        _remember_check(validated["key"], portable=validated["portable"])
    return errors


def _check_uncached(entry, validated, inputs=None):
    """Report independent source errors, then validate the complete GUI projection."""
    import tex_document as tex
    import tex_snapshot as snapshot
    from tex_storage import TexStorage, LOCAL, RESOURCES, RESOURCE_VIEW
    from document import check_document
    from document_core import validate_document_state

    if inputs is not None:
        # The successful path decodes the exact source map only once.
        # Full per-file diagnostics are needed only for invalid projects.
        store, data, resources, key = inputs
        try:
            for name, raw in data.items():
                if name in (RESOURCES, RESOURCE_VIEW):continue
                if name.endswith(".tex") and b"\r" in raw:
                    raise ValueError("Use LF line endings")
                if name == LOCAL or name.startswith("metadata/"):
                    _valid_metadata(raw)
            doc = check_document(store.project_doc(data), validate_document_state)
            _check_image_references(doc)
            validated.update(key=key, snapshot=(data, resources),
                             portable=_portable_source_key(data, doc["assets"]))
            return []
        except (OSError, ValueError, KeyError, IndexError, TypeError, OverflowError, RuntimeError, StopIteration):
            pass

    errors = []
    data = {}

    def report(name, exc, source=None, start=0, line=None):
        message = str(exc) if not isinstance(exc, KeyError) else "Missing required record or file: " + str(exc.args[0])
        offset = re.search(r" at source offset (\d+)$", message)
        if offset and source is not None:
            line = source.count("\n", 0, start + int(offset[1])) + 1
        errors.append((name, line, message))

    try:
        store = TexStorage(entry)
    except (OSError, ValueError) as exc:
        return [(str(entry), None, str(exc))]

    if store.pending.exists():
        return [(".pe-local/transaction", None, "A source transaction is pending; check again after it finishes")]

    def read(name, required=True):
        try:
            path = store.path(name)
            if not required and not path.exists():
                return None
            raw = path.read_bytes()
            data[name] = raw
            source = raw.decode("utf-8")
        except (OSError, ValueError) as exc:
            report(name, exc)
            return None
        # LF is the authoring convention. Normalize only for further diagnostics,
        # never for the final projection or a successful check.
        if name.endswith(".tex") and "\r" in source:
            report(name, "Use LF line endings, not CRLF or CR", line=source.count("\n", 0, source.index("\r")) + 1)
            source = source.replace("\r\n", "\n").replace("\r", "\n")
        return source

    main = read("main.tex")
    paths = []
    headings = ()
    if main is not None:
        try:
            paths = tex.included_paths(main)
            headings = tex.native_headings(main)
        except (ValueError, KeyError) as exc:
            report("main.tex", exc)
    read("figure-layout.tex")
    read("refs.bib", required=False)
    try:
        for name in store.template_paths():read(name)
    except (OSError, ValueError) as exc:
        report("template", exc)
    meta = set()
    ids = set()
    for name in paths:
        source = read(name)
        if source is None:
            continue
        try:
            header = tex.decode_header(source, headings)
            if header.id in ids:
                report(name, "Duplicate section ID: " + header.id, line=2)
            ids.add(header.id)
            meta.add(snapshot.section_meta_path(header.id))
        except (ValueError, KeyError) as exc:
            report(name, exc, source, line=1 if str(exc) != "Section requires a stable label" else 2)
            continue
        try:
            tex.decode_body(header.body_tex)
        except (ValueError, KeyError, IndexError, StopIteration, OverflowError) as exc:
            report(name, exc, source, len(header.header))

    def records(name, source):
        if source is None:
            return
        for i, line in enumerate(source.split("\n"), 1):
            try:
                list(snapshot.records(line))
            except (ValueError, KeyError) as exc:
                report(name, exc, line=i)

    for folder in ("annotations", "metadata"):
        directory = store.root / folder
        if directory.resolve() != directory:
            report(folder, "Linked source folder")
            continue
        try:
            for path in sorted(directory.glob("*.tex")):
                name = folder + "/" + path.name
                if name==RESOURCES:
                    # The obsolete registry is not a source dependency.
                    data[name]=store.path(name).read_bytes()
                    continue
                source = read(name)
                if source is None:
                    continue
                if folder == "metadata":
                    records(name, source)
                    continue
                try:
                    header = tex.decode_annotation_header(source)
                    if tex.annotation_path(header.id) != name:
                        report(name, "Invalid annotation filename", line=1)
                except (ValueError, KeyError, IndexError) as exc:
                    report(name, exc)
                    continue
                try:
                    tex.decode_body(header.body_tex)
                except (ValueError, KeyError, IndexError, StopIteration, OverflowError) as exc:
                    report(name, exc, source, len(header.header))
        except OSError as exc:
            report(folder, exc)
    for name in sorted(meta | {"metadata/document.tex"}):
        if name not in data and not any(error[0] == name for error in errors):
            report(name, "Missing required metadata file")
    records(LOCAL, read(LOCAL, required=False))

    if not errors:
        try:
            # Same resource discovery and full validation as the GUI, without
            # opening a live Document, recovering transactions or touching Git.
            from tex_storage import resource_records
            data[RESOURCE_VIEW]=resource_records(store.image_names())
            doc = check_document(store.project_doc(data), validate_document_state)
            _check_image_references(doc)
            if store.pending.exists() or store.text_map() != data:
                report("main.tex", "Source changed during check; retry")
            else:
                validated["key"] = _check_key(data, data[RESOURCE_VIEW])
                validated["snapshot"] = (data, data[RESOURCE_VIEW])
                validated["portable"] = _portable_source_key(data, doc["assets"])
        except (OSError, ValueError, KeyError, IndexError, TypeError, OverflowError, RuntimeError, StopIteration) as exc:
            report("main.tex", exc)
    return errors


def sync_request(payload=None, endpoint="/api/account-sync"):
    from local_runtime import discover
    from urllib.request import Request, build_opener, ProxyHandler
    from urllib.error import HTTPError
    runtime = discover()
    if runtime is None:
        raise RuntimeError("PaperEditer local management service is not running or could not be verified")
    request = Request(runtime["url"] + endpoint,
                      data=None if payload is None else json.dumps(payload).encode("utf-8"),
                      headers={"Content-Type": "application/json"})
    try:
        with build_opener(ProxyHandler({})).open(request, timeout=120) as response:
            return json.load(response)
    except HTTPError as exc:
        try:
            detail = json.load(exc).get("error", str(exc))
        except (ValueError, AttributeError):
            detail = str(exc)
        raise RuntimeError(detail) from exc


def sync_command(args, parser):
    payload = None
    if args.conflicts or args.all or args.log:
        if args.project or args.choice or args.versions or args.merged or args.preview or args.now or sum((args.conflicts,args.all,args.log))!=1:
            parser.error("Choose one list or batch operation")
        try:
            result=sync_request({"action":"log"}) if args.log else sync_request()
            rows=[row for row in result["items"] if
                  (not args.conflicts or row["status"] in ("paused","conflict","interrupted")) and
                  (not args.document or args.document==row["document"]) and
                  (not args.key or args.key==row["key"]) and (not args.side or args.side==row["side"])]
            if args.all:
                for row in rows:
                    try:
                        reply=sync_request({"action":"sync","id":row["document"],"key":row["key"],"side":row["side"]})
                        row.update(reply)
                    except (OSError,ValueError,RuntimeError) as exc:
                        row.update(status="error",detail=str(exc))
            print(json.dumps({**result,"items":rows},ensure_ascii=False,indent=2))
            return int(bool(args.all and (not rows or result.get("publicUnavailable") or any(r["status"]!="synced" for r in rows))))
        except (OSError,ValueError,RuntimeError) as exc:
            print(f"Sync failed: {exc}",file=sys.stderr)
            return 1
    if args.preview and not (args.choice or args.merged):parser.error("--preview needs conflict choices")
    if args.now and (args.choice or args.merged or args.versions):parser.error("--now cannot apply conflict choices")
    if (args.now or args.merged) and not args.document:parser.error("Specify DOCUMENT KEY --side")
    if args.project is not None:
        if args.document or args.key or args.side or args.versions or args.choice:
            parser.error("--project cannot be combined with conflict review")
        entry = Path(args.project).resolve()
        if entry.is_dir():
            entry /= "main.tex"
        if entry.name != "main.tex" or not entry.is_file():
            parser.error("--project requires a project directory or main.tex")
        payload = {"action": "project", "entry": str(entry)}
    elif args.document is None:
        if args.key is not None or args.side is not None or args.versions is not None or args.choice:
            parser.error("specify DOCUMENT KEY --side local|public to review or apply choices")
    else:
        if args.key is None or args.side is None:
            parser.error("review requires DOCUMENT KEY --side local|public from the sync list")
        payload = {"action": "review", "id": args.document, "key": args.key, "side": args.side}
        if args.now:payload["action"]="sync"
        if args.choice or args.merged or args.versions is not None:
            if len(args.versions or [])!=(3 if args.side=="public" else 2) or not (args.choice or args.merged):
                parser.error("applying choices requires --versions and at least one --choice")
            choices = {}
            for choice in args.choice:
                path, sep, side = choice.rpartition("=")
                if not sep or not path or side not in ("local", "remote") or path in choices:
                    parser.error("--choice must be a unique PATH=local or PATH=remote")
                choices[path] = side
            for spec in args.merged:
                path,sep,filename=spec.partition("=")
                if not sep or not path or path in choices:parser.error("--merged requires unique PATH=FILE")
                try:choices[path]={"text":Path(filename).read_bytes().decode("utf-8")}
                except (OSError,UnicodeError) as exc:parser.error(str(exc))
            payload.update(versions=args.versions, choices=choices)
            if args.preview:payload["previewOnly"]=True
    try:
        result = sync_request(payload)
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"Sync failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if payload and (args.now or args.project is not None or "choices" in payload) and result.get("status") != ("ready" if args.preview else "synced"):
        return 1
    return 0


def project_outline(entry="main.tex"):
    """Read the entry and section headings, using the editor's numbering."""
    import tex_document as tex
    import tex_snapshot as snapshot
    from tex_storage import TexStorage
    from document import section_numbered
    store = TexStorage(Path(entry))
    main = store.path("main.tex").read_bytes().decode("utf-8")
    headings = tex.native_headings(main)
    stack, rows, seen = [], [], set()
    root_counter = 0
    for path in tex.included_paths(main):
        # Heading and label occupy the first two lines; no body or images
        # need to be parsed or loaded into the document projection.
        with store.path(path).open(encoding="utf-8", newline="") as source:
            header = tex.decode_header(source.readline()+source.readline(), headings)
        if header.id in seen or header.level > len(stack)+1:
            raise ValueError("Invalid section tree at " + path)
        seen.add(header.id)
        stack = stack[:header.level-1]
        node = dict(id=header.id, numbered=header.numbered)
        meta = store.path(snapshot.section_meta_path(header.id)).read_bytes().decode("utf-8")
        for macro, values in snapshot.records(meta):
            if macro=="PEsectionfield" and values==["numbered","absent"]:
                node.pop("numbered",None)
        number = None
        parent = stack[-1] if stack else None
        if section_numbered(node) and (parent is None or parent["number"]):
            if parent is None:
                root_counter += 1
                number = str(root_counter)
            else:
                parent["children"] += 1
                number = parent["number"] + "." + str(parent["children"])
        rows.append(dict(number=number,title=header.title,path=path,id=header.id,
                         level=header.level,parent=parent["id"] if parent else None))
        stack.append(dict(id=header.id,number=number,children=0))
    return rows


def main(argv=None):
    parser = argparse.ArgumentParser(prog="petex", description=__doc__,
                                     epilog="With no arguments, show help and ensure PaperEditer is running in the background.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("rules", help="Print the PeTeX authoring specification")
    commands.add_parser("template", help="Print the user template directory path")
    outline = commands.add_parser("outline", help="List current section numbers, titles and source paths")
    from petex_live import arguments, run
    arguments(commands, outline)
    validate = commands.add_parser("check", help="Check a project's source without changing it")
    validate.add_argument("entry", nargs="?", default="main.tex", help="Path to main.tex (default: ./main.tex)")
    sync = commands.add_parser("sync", help="Synchronize a project or manage account conflicts",
        description="Without arguments, list account replicas. Specify DOCUMENT KEY --side to inspect three-way conflicts. "
                    "Supply every returned version ID and choose each conflicting file.")
    sync.add_argument("--conflicts",action="store_true",help="List conflicts, optionally filtered by document, account and side")
    sync.add_argument("--log",action="store_true",help="List confirmed conflict resolutions")
    sync.add_argument("--all",action="store_true",help="Synchronize every matching account")
    sync.add_argument("--now",action="store_true",help="Synchronize one account")
    sync.add_argument("--preview",action="store_true",help="Validate the combined choices without applying them")
    sync.add_argument("--merged",action="append",default=[],metavar="PATH=FILE",help="Resolve a TeX conflict with a complete UTF-8 file")
    sync.add_argument("--project", metavar="PATH", help="Flush accepted edits and synchronize the registered local project before reading or after committing")
    sync.add_argument("document", nargs="?", help="Document ID from the sync list")
    sync.add_argument("key", nargs="?", help="Account key from the sync list")
    sync.add_argument("--side", choices=("local", "public"), help="Replica side from the sync list")
    sync.add_argument("--versions", nargs="+", metavar="VERSION", help="Exact version IDs returned by the latest inspection")
    sync.add_argument("--choice", action="append", default=[], metavar="PATH=local|remote",
                      help="Keep the original (local) or account replica (remote) file; repeat for every conflict")
    argv = sys.argv[1:] if argv is None else argv
    if not argv:
        parser.print_help()
        sys.stdout.flush()
        from local_runtime import discover, launch, user_dir
        try:
            if not os.environ.get("PAPEREDITER_USER_DIR"):
                raise RuntimeError("Set PAPEREDITER_USER_DIR to the PeTeX GUI profile")
            runtime = discover()
            if runtime is not None:
                print(f"PaperEditer is running: {runtime['url']}")
            else:
                os.environ["PAPEREDITER_NATIVE_LOCAL_ONLY"] = "1"
                print(f"PaperEditer is running: {launch(background=True)}")
        except (OSError, ValueError, RuntimeError) as exc:
            print(f"PaperEditer startup failed: {exc}\nLogs: {user_dir() / 'logs'}", file=sys.stderr)
            return 1
        return 0
    args = parser.parse_args(argv)
    if args.command == "rules":
        sys.stdout.write(RULES.read_text(encoding="utf-8").rstrip() + "\n\n")
        sys.stdout.write("# 全局 AI 编写行为规则（用户设置）\n\n遵守上述固定格式规范；以下为用户设置的全局编写行为要求。\n\n")
        sys.stdout.write(ai_rules()["rules"] + "\n")
        return 0
    if args.command == "template":
        from native_templates import template_root
        try:
            print(template_root())
        except (OSError, ValueError, RuntimeError) as exc:
            print(f"Template directory: {exc}", file=sys.stderr)
            return 1
        return 0
    if args.command == "sync":
        return sync_command(args, sync)
    if args.command in ("read","search","notes","edit","outline"):
        try:
            if run(args, sync_request):
                return 0
        except (OSError, ValueError, RuntimeError, KeyError) as exc:
            print(f"PeTeX 操作失败：{exc}", file=sys.stderr)
            return 1
        # 兼容按路径读取离线目录。
        try:
            rows = project_outline(args.entry)
        except (OSError, ValueError, KeyError, RuntimeError) as exc:
            print(f"Outline failed: {exc}", file=sys.stderr)
            return 1
        if args.json:
            print(json.dumps(rows, ensure_ascii=False, indent=2))
        else:
            for row in rows:
                print(f"{row['number'] or '-'}\t{row['title']}\t{row['path']}")
        return 0
    errors = check(args.entry)
    for name, line, message in errors:
        print(f"{name}{':' + str(line) if line is not None else ''}: {message}")
    if errors:
        print(f"FAIL: {len(errors)} error(s)")
        return 1
    print("OK: PeTeX source check passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
