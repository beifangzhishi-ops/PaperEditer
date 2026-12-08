"""Read-only PeTeX authoring rules and project validation."""
import argparse
from pathlib import Path
import re
import sys


RULES = Path(__file__).resolve().with_name("PE-TEX.md")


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
        sys.stdout.write(RULES.read_text(encoding="utf-8"))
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
