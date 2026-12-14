"""Three-way document merge, used by the service."""
import collections
import copy
import difflib
import re

from workspace import OBJECT

MISSING = object()
SPACES = ("thesis", "blocks")


def node_content(node):
    return {k: v for k, v in node.items() if k not in ("parent", "order", "level")} if node is not None else MISSING


def chunks(raw):
    out, end = [], 0
    def prose(s):
        out.extend(x for x in re.split(r"(\n[ \t]*\n+)", s) if x)
    for m in OBJECT.finditer(raw):
        prose(raw[end:m.start()])
        out.append(m[0])
        end = m.end()
    prose(raw[end:])
    return out


ANCHOR = re.compile(r"\[\[(?:embed|endembed):([^\]]+)\]\]")


def merge_added_anchors(base, local, remote):
    """Independent annotation insertions need not conflict inside one paragraph."""
    original = {m[1] for m in ANCHOR.finditer(base)}
    def additions(raw):
        ids, gaps, parts, end, size = set(), {}, [], 0, 0
        for m in ANCHOR.finditer(raw):
            if m[1] in original:
                continue
            part = raw[end:m.start()]
            parts.append(part)
            size += len(part)
            ids.add(m[1])
            gaps.setdefault(size, []).append(m[0])
            end = m.end()
        parts.append(raw[end:])
        return (ids, gaps) if ''.join(parts) == base else (None, None)
    a, left = additions(local)
    b, right = additions(remote)
    if a is None or b is None or a & b:
        return None
    parts, end = [], 0
    for at in sorted(left.keys() | right.keys()):
        parts.extend([base[end:at], *left.get(at, []), *right.get(at, [])])
        end = at
    return ''.join(parts) + base[end:]


def merge_added_nodes(original, mine, theirs):
    """Merge disjoint insertions while preserving each side's existing layout."""
    base = {n['id']: n for n in original}
    layout = lambda seq: [(n['id'], n.get('parent') or None) for n in seq]
    def additions(seq):
        if layout([n for n in seq if n['id'] in base]) != layout(original):
            return None
        gaps, at = {}, 0
        for n in seq:
            if n['id'] in base:
                at += 1
            else:
                gaps.setdefault(at, []).append(n)
        return gaps
    left, right = additions(mine), additions(theirs)
    if left is None or right is None:
        return None
    ids = lambda gaps: {n['id'] for seq in gaps.values() for n in seq}
    if ids(left) & ids(right):
        return None
    result = []
    for at in range(len(original) + 1):
        result.extend(left.get(at, []))
        result.extend(right.get(at, []))
        if at < len(original):
            result.append(original[at])
    return result


def merge_body(base, local, remote, choose):
    anchors = merge_added_anchors(base, local, remote)
    if anchors is not None:
        return anchors
    original, a, b = chunks(base), chunks(local), chunks(remote)
    def edits(value, side):
        # Compare only the changed span. Common prefix/suffix are exact
        # anchors, even when the entire section is very large.
        start=0
        end,other_end=len(original),len(value)
        while start<min(end,other_end) and original[start]==value[start]:
            start+=1
        while end>start and other_end>start and original[end-1]==value[other_end-1]:
            end-=1
            other_end-=1
        before,after=original[start:end],value[start:other_end]
        if not before and not after:return []
        # Bound ambiguous massive replacements without discarding independent
        # edits outside the changed span. Popular separators need not anchor
        # a large diff; unique paragraph/object fragments still do.
        size=max(len(before),len(after))
        def diff(before,after,offset):
            size=max(len(before),len(after))
            if before==after:return []
            if size<=12000:
                matcher=difflib.SequenceMatcher(None,before,after,autojunk=size>3000)
                return [(offset+i,offset+j,after[k:l],side)
                        for op,i,j,k,l in matcher.get_opcodes() if op!="equal"]
            # Unique unchanged fragments provide ordered anchors even when
            # a changed span exceeds the bounded local diff size.
            counts=collections.Counter(before);other=collections.Counter(after)
            common={x for x,count in counts.items() if count==1 and other[x]==1}
            left=[(i,x) for i,x in enumerate(before) if x in common]
            right=[(i,x) for i,x in enumerate(after) if x in common]
            if not left:return [(offset,offset+len(before),after,side)]
            matcher=difflib.SequenceMatcher(None,[x for _,x in left],[x for _,x in right],autojunk=False)
            result=[];i=j=0
            for block in matcher.get_matching_blocks():
                for k in range(block.size):
                    p,q=left[block.a+k][0],right[block.b+k][0]
                    result.extend(diff(before[i:p],after[j:q],offset+i))
                    i,j=p+1,q+1
            if i==j==0:return [(offset,offset+len(before),after,side)]
            result.extend(diff(before[i:],after[j:],offset+i))
            return result
        return diff(before,after,start)
    remaining = edits(a, "local") + edits(b, "remote")
    combined = []
    def overlap(x, y):
        i, j, _, _ = x
        k, l, _, _ = y
        return i == k or max(i, k) < min(j, l) or (i == j and k <= i <= l) or (k == l and i <= k <= j)
    while remaining:
        group = [remaining.pop(0)]
        for x in group:
            for i in range(len(remaining) - 1, -1, -1):
                y = remaining[i]
                if x[3] != y[3] and overlap(x, y):
                    group.append(remaining.pop(i))
        start, end = min(x[0] for x in group), max(x[1] for x in group)
        left = [x for x in group if x[3] == "local"]
        right = [x for x in group if x[3] == "remote"]
        if not left or not right:
            combined.extend(group)
            continue
        def apply(edits):
            value = original[start:end]
            for i, j, values, _ in sorted(edits, key=lambda x: x[0], reverse=True):
                value[i-start:j-start] = values
            return "".join(value)
        l, r = apply(left), apply(right)
        combined.append((start, end, [l if l == r else choose("body:" + str(start) + ":" + str(end), l, r, "".join(original[start:end]))], "both"))
    value = original[:]
    for i, j, values, _ in sorted(combined, key=lambda x: x[0], reverse=True):
        value[i:j] = values
    return "".join(value)


def block_label(body):
    text = re.sub(r"\[\[(?:ref|eqref|embed|endembed|cite):[^\]]+\]\]", "", body)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", text)
    text = re.sub(r"^:::[^\n]*$", "", text, flags=re.M)
    # The visual editor limits to 36 UTF-16 units.
    text = re.sub(r"\s+", " ", text).strip()
    return text.encode("utf-16-le")[:72].decode("utf-16-le", "ignore") or "批注"


def strip_annotation_titles(state):
    for n in state["blocks"]:
        n.pop("title", None)
    # Version-3 wire compatibility only. Old recycle-bin entries are retired.
    if "trash" in state:state["trash"]=[]
    return state


def merge_content(base, local, remote, choices=None):
    base, local, remote = (strip_annotation_titles(copy.deepcopy(s)) for s in (base, local, remote))
    choices = choices or {}
    if local == remote or base == local:
        return {"state": remote, "conflicts": []}
    if base == remote:
        return {"state": local, "conflicts": []}
    conflicts = []
    def choose(key, label, a, b, original=MISSING):
        if choices.get(key) not in ("local", "remote"):
            conflicts.append(dict(key=key, label=label, local=None if a is MISSING else a, remote=None if b is MISSING else b, base=None if original is MISSING else original))
        return b if choices.get(key) == "remote" else a
    def select(key, label, o, a, b):
        if a == b or b == o:
            return a
        if a == o:
            return b
        return choose(key, label, a, b, o)
    result = {}
    title = select("document:title", "\u6587\u6863\u6807\u9898", base.get("title"), local.get("title"), remote.get("title"))
    if title is not None:result["title"] = title
    cover={}
    maps=[s.get("cover",{}) for s in (base,local,remote)]
    for key in dict.fromkeys(k for m in maps for k in m):
        value=select("document:cover:"+key,"Cover: "+key,*(m.get(key,MISSING) for m in maps))
        if value is not MISSING:cover[key]=value
    if cover:result["cover"]=cover
    for space in SPACES:
        original, mine, theirs = (x[space] for x in (base, local, remote))
        om, lm, rm = ({n["id"]: n for n in seq} for seq in (original, mine, theirs))
        def layout(seq):
            return [(n["id"], n.get("parent") or None) for n in seq]
        ol, ll, rl = map(layout, (original, mine, theirs))
        delete_edit = any((id not in lm and id in rm and node_content(n) != node_content(rm[id])) or
                          (id not in rm and id in lm and node_content(n) != node_content(lm[id])) for id, n in om.items())
        additions = merge_added_nodes(original, mine, theirs) if space == 'blocks' and not delete_edit else None
        if additions is not None and ol != ll and ol != rl and ll != rl:
            selected = additions
        elif delete_edit or (ol != ll and ol != rl and ll != rl):
            selected = choose("structure:" + space, ("文档树" if space == "thesis" else "知识块") + "：目录结构或删除冲突", mine, theirs, original)
        else:
            selected = theirs if ol == ll else mine
        result[space] = []
        for i, n in enumerate(selected):
            id = n["id"]
            o, a, b = (m.get(id) for m in (om, lm, rm))
            oc, ac, bc = map(node_content, (o, a, b))
            prefix, label = space + ":" + id, (block_label(n["body"]) if space == "blocks" else n.get("title")) or id
            if a is None or b is None:
                value = node_content(n)
            elif o is None:
                value = select(prefix, label, MISSING, ac, bc)
            elif ac == bc or bc == oc:
                value = ac
            elif ac == oc:
                value = bc
            else:
                value = {}
                for field in dict.fromkeys([*oc, *ac, *bc]):
                    x, y, z = (m.get(field, MISSING) for m in (oc, ac, bc))
                    if field == "body" and x != y and x != z and y != z:
                        v = merge_body(x, y, z, lambda key, l, r, original: choose(prefix + ":" + key, label + "：正文对象", l, r, original))
                    else:
                        v = select(prefix + ":" + field, label + "：" + field, x, y, z)
                    if v is not MISSING:
                        value[field] = v
            result[space].append(dict(value, parent=n.get("parent") or None, order=i, level=n["level"]))
    result["trash"] = []
    def identities(s):
        counts = collections.Counter()
        for space in SPACES:
            for n in s[space]:
                counts[n["id"]] += 1
                counts.update(m[2] for m in OBJECT.finditer(n["body"]))
                counts.update(re.findall(r'wb-id:([^\s"]+)', n["body"]))
        return counts
    counts = [identities(s) for s in (base, local, remote)]
    if any(count > max(1, *(c[id] for c in counts)) for id, count in identities(result).items()):
        conflicts.clear()
        state = choose("identity-transaction", "对象移动或复制冲突（避免重复 ID）", local, remote, base)
        return {"state": state, "conflicts": conflicts}
    return {"state": result, "conflicts": conflicts}
