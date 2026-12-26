"""User-owned, ordinary PeTeX projects used as creation templates."""
import os
from pathlib import Path
import shutil
import time
import uuid

from tex_storage import TexStorage, LOCAL, IGNORE, ASSET_NAME
import tex_document as tex


def template_root():
    from local_runtime import user_dir
    root = user_dir().resolve() / "templates-petex-1"
    if root.exists():
        if not root.is_dir() or root.resolve() != root:
            raise ValueError("Invalid template directory")
        return root
    root.parent.mkdir(parents=True, exist_ok=True)
    staging = root.parent / (".templates-" + uuid.uuid4().hex)
    staging.mkdir()
    try:
        for name in ("article", "book"):
            folder = staging / name
            doc = dict(format="paperediter", version=3, title="PaperEditer",
                       thesis=[], blocks=[], trash=[], originalLabels={}, importReport={},
                       assets={}, sources={}, paragraphs={},
                       uploadDirectory=str(folder / ".pe-local" / "uploads"))
            entry = TexStorage.create(folder, doc, template=name)
            main = entry.read_text(encoding="utf-8")
            prefix, headings, suffix = tex.entry_parts(main)
            marked = prefix + "% PE-headings: " + ",".join(headings) + "\n" + main[len(prefix):-len(suffix)] + tex.CUSTOM_END + suffix
            entry.write_text(marked, encoding="utf-8", newline="\n")
            shutil.rmtree(folder / ".pe-local", ignore_errors=True)
        for attempt in range(5):
            try:
                os.rename(staging, root)
                break
            except OSError as exc:
                if root.is_dir():break
                if os.name!="nt" or getattr(exc,"winerror",None) not in (5,32,33) or attempt==4:
                    raise
                time.sleep(.02*(attempt+1))
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    if root.resolve() != root:
        raise ValueError("Linked template directory")
    return root


def list_templates():
    root = template_root()
    return sorted(p.name for p in root.iterdir()
                  if p.is_dir() and p.resolve() == p and (p / "main.tex").is_file())


def create_from_template(root, name, validator):
    from petex import check
    from document import check_document
    import tex_snapshot as codec
    if not isinstance(name, str) or name not in list_templates():
        raise ValueError("Unknown user template")
    source = TexStorage(template_root() / name / "main.tex")
    if source.root != template_root() / name:
        raise ValueError("Linked template entry")
    before = source.text_map()
    errors = check(source.entry)
    if errors:
        raise ValueError("Invalid template: " + "; ".join(f"{p}:{line or 1}: {msg}" for p,line,msg in errors))
    data, _ = source.portable_candidate(before)
    doc = source.project_doc(data)
    check_document(doc, validator)
    from tex_storage import RESOURCE_VIEW
    if tex.project_layout(data["main.tex"].decode("utf-8"))!="stable":
        # Normalize only the new project copy. The user-owned template and
        # its preamble, class, cover and layout files stay untouched.
        owned,reuse=source.source_reuse(doc,doc,data)
        target=source.encode(doc,reuse=reuse)
        data={n:raw for n,raw in data.items() if n not in owned}
        data.update(target)
        if source.project_doc(data)!=doc:
            raise ValueError("Section migration would change template content")
    files = {n: raw for n,raw in data.items() if n not in (LOCAL, RESOURCE_VIEW)}
    # Project identity and private metadata belong to the new document.
    meta = files["metadata/document.tex"].decode("utf-8")
    files["metadata/document.tex"] = "".join(codec.rec(m,*v) for m,v in codec.records(meta) if m != "PEdocumentid").encode("utf-8")
    for asset in doc["assets"]:
        if not ASSET_NAME.fullmatch(asset):
            raise ValueError("Invalid template resource")
        rel = "figures/" + asset
        files[rel] = source.path(rel).read_bytes()
    if source.text_map() != before or source.pending.exists():
        raise ValueError("Template changed during creation; retry")
    root = Path(root).resolve()
    if root == source.root or root.is_relative_to(template_root()):
        raise ValueError("Create projects outside the template directory")
    if root.exists() and any(root.iterdir()):
        raise FileExistsError("Target project must be empty")
    root.mkdir(parents=True, exist_ok=True)
    target = TexStorage(root / "main.tex")
    target.commit(files, {n: None for n in files})
    from workspace import replace_bytes
    replace_bytes(root / ".gitignore", IGNORE)
    replace_bytes(root / ".gitattributes", b"*.tex -text diff merge\n*.bib -text diff merge\n")
    return target.entry
