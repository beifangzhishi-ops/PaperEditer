"""PeTeX 本地管理员内存读写协议。客户端无需加载文档引擎。"""
import json
from pathlib import Path
import sys


def arguments(commands, outline):
    outline.add_argument("target", nargs="?", help="章节编号、ID 或离线 main.tex 路径")
    outline.add_argument("--depth", type=int)
    outline.add_argument("--offline", action="store_true", help="只读取磁盘目录")
    for name in ("objects", "figures", "equations", "tables"):
        outline.add_argument("--" + name, action="store_true")
    read = commands.add_parser("read", help="按编号或稳定 ID 读取对象及关联批注")
    read.add_argument("ids", nargs="+")
    read.add_argument("--recursive", action="store_true")
    read.add_argument("--context", type=int, help="前后对象数")
    read.add_argument("--raw", action="store_true", help="仅输出单个对象正文")
    search = commands.add_parser("search", help="查找正文、标题、批注或反向引用")
    search.add_argument("query", nargs="?")
    search.add_argument("--type", choices=["section","paragraph","equation","figure","table","note"])
    for cmd in (search, read):
        cmd.add_argument("--refs", action="store_true")
    notes = commands.add_parser("notes", help="批注与关联正文")
    notes.add_argument("--brief", action="store_true")
    notes.add_argument("--context", type=int, default=0)
    for cmd in (search, notes):
        cmd.add_argument("--section")
    edit = commands.add_parser("edit", help="按读取版本原子修改管理员内存文档")
    edit.add_argument("id", nargs="?")
    edit.add_argument("--body")
    edit.add_argument("--revision", help="读取结果中的版本，单对象编辑必填")
    edit.add_argument("--file", help="UTF-8 JSON 操作集，- 表示标准输入")
    edit.add_argument("-m", "--message", help="必填的单行提交标题，批量操作也可在文件中填写 message")
    for cmd in (outline, read, search, notes, edit):
        dest = cmd.add_mutually_exclusive_group()
        dest.add_argument("--doc", help="已登记的文档 ID")
        dest.add_argument("--project", help="原项目目录或 main.tex，默认当前目录")
        cmd.add_argument("--json", action="store_true")


def edit_title(value):
    if not isinstance(value, str) or not value.strip() or len(value.splitlines())>1 or "\0" in value:
        raise ValueError("请用 -m 或 message 填写单行修改标题")
    return value.strip()


def run(args, request):
    q = vars(args).copy()
    cmd = args.command
    if cmd == "outline" and args.target and args.target.endswith(".tex"):
        if args.project or args.doc:
            raise ValueError("请只指定一个项目")
        q["project"], q["target"] = args.target, None
        q["offline"] = True
    entry = Path(q.pop("project") or ".").resolve()
    if entry.is_dir():
        entry /= "main.tex"
    q["entry"] = str(entry)
    if cmd == "outline" and q["offline"]:
        if q["target"] or args.doc or any(q[k] for k in ("depth","objects","figures","equations","tables")):
            raise ValueError("离线目录只支持项目路径及 --json")
        args.entry = entry
        return False
    if cmd == "edit":
        if args.file:
            if args.id or args.body is not None or args.revision:
                raise ValueError("批量编辑请在文件内指定版本和操作")
            batch = json.loads(sys.stdin.read() if args.file == "-" else Path(args.file).read_text("utf-8-sig"))
            if not isinstance(batch, dict):
                raise ValueError("需要包含 revision 和 operations 的对象")
            q.update(revision=batch["revision"], operations=batch["operations"],
                     message=args.message or batch.get("message"))
        else:
            if not args.id or args.body is None or not args.revision:
                raise ValueError("需要 ID、--body 和 --revision，或 --file")
            q["operations"] = [dict(op="update", id=args.id, body=q.pop("body"))]
        q["message"] = edit_title(q.get("message"))
    if cmd == "read" and args.raw and (args.json or len(args.ids)!=1 or args.recursive):
        raise ValueError("--raw 只用于单个对象")
    if cmd == "search" and not args.query:
        raise ValueError("需要关键词或被引用的 ID")
    if (q.get("context") or 0)<0 or (q.get("depth") is not None and q["depth"]<1):
        raise ValueError("邻文数量不能为负，目录深度至少为 1")
    try:
        result = request(q, "/api/petex")
    except RuntimeError as exc:
        if (cmd == "outline" and not args.doc and not q["target"] and entry.is_file()
                and not any(q[k] for k in ("depth","objects","figures","equations","tables"))
                and ("not running" in str(exc) or "项目未登记" in str(exc))):
            print("未连接在线文档，读取磁盘目录", file=sys.stderr)
            args.entry = entry
            return False
        raise
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    elif cmd == "read" and args.raw:
        sys.stdout.write(result["items"][0]["body"])
    else:
        print(f'{result["title"]} [{result["doc"]}] 管理员内存版本 {result["revision"]}')
        if cmd == "edit":
            print("已接受" if result["changed"] else "内容未变", result["count"], "项操作")
        print("源码", result.get("sourceError") or ("待写入" if result["sourcePending"] else "已同步"),
              "历史", result.get("historyPending") or "无排队任务")
        for item in result.get("items", []):
            print("  " * (item.get("level", 1)-1) + " ".join(str(item[k]) for k in
                  ("path","number","id","title","source","preview","body") if item.get(k)))
            for name, label in (("context","邻文"), ("references","引用"), ("refs","被引用"),
                                ("annotations","批注"), ("targets","位置")):
                if item.get(name):
                    print("  "+label, json.dumps(item[name], ensure_ascii=False))
    return True


def execute(doc, q):
    from document import apply_operations
    if not doc._native_buffer:
        raise ValueError("需要 PeTeX 内存文档")
    with doc._native_live_lock:
        live = doc._native_live
        status = doc.native_status()
        rev = doc._native_projection()[0]["revision"]
    epoch = status.get("restoreEpoch")
    def version(value):
        return f"{doc.id}.{epoch or 0}.{value}"
    result = dict(doc=doc.id, title=live.get("title",""), revision=version(rev), **status)
    if q["command"] != "edit":
        result["items"] = query(dict(live, revision=rev), q)
        return 200, result
    if q.get("revision") != result["revision"]:
        return 409, {"error":"文档或版本已变，请重新读取并合并后提交"}
    ops = q["operations"]
    allowed = {"update","replace","insert","create","move","delete","bind","rename-document"}
    if not isinstance(ops, list) or any(not isinstance(op,dict) or op.get("op") not in allowed for op in ops):
        raise ValueError("不支持的编辑操作")
    # 在不可变快照上准备批次，发布时由网页保存入口再次验证版本和恢复代次。
    message = edit_title(q.get("message"))
    target = apply_operations(live, ops)
    target.update(revision=rev, restoreEpoch=epoch)
    code, saved = doc._accept_native(target, message, "agent", None)
    if code != 200:
        return code, saved
    result.update(revision=version(saved["revision"]), changed=rev!=saved["revision"],
                  count=len(ops), title=target.get("title",""))
    for key in status:
        result[key] = saved.get(key)
    return code, result


def preview(text):
    return " ".join(text.split())[:96]


def query(doc, q):
    from document import OBJECT, REF, read_object, active_annotations, section_numbered
    from document_core import DOCUMENT_ROOT
    from paragraphs import prose_spans
    from tex_document import section_path
    cmd = q["command"]
    from tex_document import SectionNumbers
    sections, numbers = {}, {}
    counter=SectionNumbers(doc.get("chapterSeries",{}))
    for node in doc["thesis"]:
        oid, parent = node["id"], node.get("parent")
        ancestor = sections.get(parent, {})
        num=counter.advance({**node,"numbered":section_numbered(node)},ancestor.get("number"))
        if num:
            numbers[num] = oid
        path = (ancestor.get("path","")+" / " if parent else "") + (num+" " if num else "") + node["title"]
        sections[oid] = dict(id=oid, kind="section", number=num, title=node["title"],
                             level=node["level"], parent=parent, path=path, source=section_path(oid),
                             body=node["body"])
    scope = q.get("section") or q.get("target")
    scope = numbers.get(scope, scope)
    if scope and scope not in sections:
        raise ValueError("找不到章节 " + scope)
    selected = set()
    for oid, s in sections.items():
        if not scope or oid==scope or s["parent"] in selected:
            selected.add(oid)
    kinds = {k for k in ("figure","equation","table") if q.get(k+"s")}
    rows, groups = dict(sections), {}
    notes = {n["id"]:dict(id=n["id"], kind="note", body=n["body"], targets=[])
             for n in active_annotations(doc)}
    wanted = {numbers.get(k,k) for k in q.get("ids", [])}
    # 读取指定段落或章节时，跳过无关章节的正文解析。
    narrow = (cmd=="read" and not q.get("refs") and not wanted.intersection(notes)
              and all(k in sections or k.startswith("para-") for k in wanted))
    outline = []
    for oid, s in sections.items():
        if oid not in selected:
            continue
        if narrow and not any(r["id"] in wanted for r in doc["paragraphs"].get(oid, [])):
            continue
        if cmd == "outline":
            if q.get("depth") is not None and s["level"] > q["depth"]:
                continue
            if not kinds:
                outline.append({k:v for k,v in s.items() if k not in ("body","path")})
            if not (scope or kinds or q.get("objects")):
                continue
        parts = [(m.start(), m.end(), m[2], m[1], m[0]) for m in OBJECT.finditer(s["body"])]
        if not kinds:
            for record, (a,b,raw) in zip(doc["paragraphs"][oid], prose_spans(s["body"]), strict=True):
                parts.append((a,b,record["id"],"paragraph",raw))
        groups[oid] = []
        for a,b,key,kind,raw in sorted(parts):
            row = dict(id=key, owner=oid, kind=kind, path=s["path"], body=raw, start=a, end=b)
            if key in rows or key in notes:
                raise ValueError(f"重复的对象 ID {key}，请检查 {s['source']}")
            rows[key] = row
            groups[oid].append(row)
            if cmd=="outline" and (not kinds or kind in kinds):
                outline.append(dict(id=key, owner=oid, kind=kind, level=s["level"]+1,
                                    preview=preview(raw), path=s["path"] if kinds else ""))
    if cmd=="outline":
        return outline
    rows.update(notes)
    def nearby(row, count):
        if not count or not row.get("owner"):
            return []
        group = groups[row["owner"]]
        i = group.index(row)
        return [dict(id=r["id"],body=r["body"]) for r in group[max(i-count,0):i+count+1] if r!=row]
    if cmd=="notes" or (cmd=="search" and scope) or any(k in notes for k in q.get("ids", [])):
        if not scope:
            for n in active_annotations(doc):
                for place in n.get("freePlacements", []):
                    if place["pageId"] == DOCUMENT_ROOT:
                        notes[n["id"]]["targets"].append(dict(type="free", owner=DOCUMENT_ROOT,
                                                              placement=place, path="全文"))
        for oid in sections:
            if oid not in selected:
                continue
            for anchor in read_object(doc,oid)["annotations"]:
                note = notes[anchor["id"]]
                hit = rows.get(anchor.get("figureId") or anchor.get("targetId"))
                if not hit:
                    hit = next((r for r in groups[oid] if r["start"]<=anchor.get("start",-1)<r["end"]),None)
                target = {k:v for k,v in anchor.items() if k not in ("body","id")}
                target["path"] = sections[oid]["path"]
                if hit:
                    target["id"] = hit["id"]
                    if not q.get("brief"):
                        target.update(body=hit["body"], context=nearby(hit,q.get("context")))
                note["targets"].append(target)
    if cmd=="notes":
        return [n for n in notes.values() if not scope or n["targets"]]
    def links(text):
        return [m[2] for m in REF.finditer(text) if m[1] in ("ref","eqref")]
    def matches(r):
        if r["kind"]=="section" and r["id"] not in selected:
            return False
        if scope and r["kind"]=="note" and not r["targets"]:
            return False
        text = r.get("title",r["body"])
        return q["query"] in links(text) if q.get("refs") else q["query"].casefold() in text.casefold()
    if cmd=="search":
        return [dict(id=r["id"],kind=r["kind"],path=r.get("path",""),preview=preview(r.get("title",r["body"])))
                for r in rows.values() if (not q.get("type") or q["type"]==r["kind"]) and matches(r)]
    if cmd!="read":
        raise ValueError("未知命令")
    ids = []
    for key in q["ids"]:
        key = numbers.get(key,key)
        if key not in rows:
            raise ValueError("找不到对象 "+key)
        ids.append(key)
        if q.get("recursive") and key in sections:
            subtree = {key}
            for child, s in sections.items():
                if s["parent"] in subtree:
                    subtree.add(child)
                    ids.append(child)
    output = []
    for key in dict.fromkeys(ids):
        row = rows[key]
        item = dict(row, annotations=read_object(doc,key)["annotations"], references=links(row["body"]))
        obj = row["kind"] in ("figure","table","equation")
        item["context"] = nearby(row, q["context"] if q.get("context") is not None else int(obj))
        if q.get("refs") or obj:
            item["refs"] = [dict(id=r["id"],preview=preview(r["body"])) for r in rows.values()
                            if r["kind"]!="section" and key in links(r["body"])]
        output.append(item)
    return output
