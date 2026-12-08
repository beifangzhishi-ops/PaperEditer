"""Read-only PeTeX authoring rules and project validation."""
import argparse
from pathlib import Path
import re
import sys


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


def check(entry):
    """Report independent source errors, then validate the complete GUI projection."""
    import tex_document as tex
    import tex_snapshot as snapshot
    from tex_storage import TexStorage, LOCAL
    from document import check_document
    from server import validate_document_state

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
            candidate, _ = store.portable_candidate(data)
            check_document(store.project_doc(candidate), validate_document_state)
            if store.pending.exists() or store.text_map() != data:
                report("main.tex", "Source changed during check; retry")
        except (OSError, ValueError, KeyError, IndexError, TypeError, OverflowError, RuntimeError, StopIteration) as exc:
            report("main.tex", exc)
    return errors


def main(argv=None):
    parser = argparse.ArgumentParser(prog="petex", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("rules", help="Print the PeTeX authoring specification")
    validate = commands.add_parser("check", help="Check a project's source without changing it")
    validate.add_argument("entry", nargs="?", default="main.tex", help="Path to main.tex (default: ./main.tex)")
    args = parser.parse_args(argv)
    if args.command == "rules":
        sys.stdout.write(RULES.read_text(encoding="utf-8").rstrip() + "\n\n")
        sys.stdout.write("# 全局 AI 编写行为规则（用户设置）\n\n遵守上述固定格式规范；以下为用户设置的全局编写行为要求。\n\n")
        sys.stdout.write(ai_rules()["rules"] + "\n")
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
