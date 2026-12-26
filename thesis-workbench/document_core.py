"""Pure PeTeX document validation shared by the CLI, editor and replica service."""
import os
import re
from pathlib import Path
from workspace import OBJECT
import tables

VERSION = 3
IMAGE_TYPES = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
ASSET = re.compile(r"[\w.-]+")
REF = re.compile(r"\[\[(ref|eqref|embed|endembed|cite):([^\]\n]+)\]\]")
SAFE_ID = re.compile(r'[A-Za-z0-9:_.-]+\Z')
DOCUMENT_ROOT = "@document"


def safe_id(value):
    if not isinstance(value, str) or not SAFE_ID.fullmatch(value):
        raise ValueError(f"Invalid LaTeX identifier: {value}")
    return value


def free_page_id(value):
    """A free annotation can be positioned on the whole document page."""
    return value if value == DOCUMENT_ROOT else safe_id(value)


def validate_placement_ids(note):
    if "annotation" in note:
        if not isinstance(note["annotation"], dict):
            raise ValueError("Invalid text placement")
        safe_id(note["annotation"].get("owner"))
    for field in ("objectBindings", "freePlacements"):
        if field not in note:
            continue
        if not isinstance(note[field], list):
            raise ValueError("Invalid annotation placement list")
        for placement in note[field]:
            if not isinstance(placement, dict):
                raise ValueError("Invalid annotation placement")
            if field == "freePlacements":
                safe_id(placement.get("id"))
                free_page_id(placement.get("pageId"))
            else:
                safe_id(placement.get("targetId"))


class ProjectionError(ValueError):
    """An editor read failed at one source file in the snapshot."""
    def __init__(self, name, error):
        self.name = name
        super().__init__(f"{name}: {str(error) or type(error).__name__}")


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


def source_targets(doc):
    """Index the labels visible to the editor and diagnose ambiguous definitions."""
    targets = {}
    def define(key, owner, kind):
        if key in targets:
            raise ValueError(f"Duplicate target {key} in {targets[key][0]} and {owner}")
        targets[key] = (owner, kind)
    for node in doc["thesis"] + doc["blocks"]:
        owner = node["id"]
        define(owner, owner, "node")
        for obj in OBJECT.finditer(node["body"]):
            define(obj[2], owner, obj[1])
            if obj[1] == "figure":
                from workspace import IMAGE
                for image in IMAGE.finditer(obj[0]):
                    sub = re.search(r'(?:^|\s)wb-id:([^\s"]+)', image[3] or "")
                    if sub:
                        define(sub[1], owner, "subfigure")
    return targets


def validate_source_links(doc):
    targets = source_targets(doc)
    notes = {n["id"] for n in doc["blocks"]}
    pages = notes | {n["id"] for n in doc["thesis"]} | {DOCUMENT_ROOT}
    for node in doc["thesis"] + doc["blocks"]:
        owner = node["id"]
        if node.get("deletedAt"):
            continue
        for m in REF.finditer(node["body"]):
            kind, key = m.groups()
            if kind == "cite":
                continue
            if kind in ("embed", "endembed"):
                if key not in notes:
                    raise ValueError(f"Missing annotation {key} in {owner}")
            elif key not in targets and key not in doc.get("originalLabels", {}):
                raise ValueError(f"Missing reference target {key} in {owner}")
        for binding in node.get("objectBindings", []):
            if binding["targetId"] not in targets:
                raise ValueError(f"Missing object {binding['targetId']} for {owner}")
        for placement in node.get("freePlacements", []):
            if placement["pageId"] not in pages:
                raise ValueError(f"Missing page {placement['pageId']} for {owner}")


def derive_text_owners(doc):
    """The actual anchor follows the moved text, including anchors inside notes."""
    locations = annotation_locations(doc)
    for note in doc["blocks"]:
        places = locations[note["id"]]
        if "annotation" in note and not isinstance(note["annotation"], dict):
            raise ValueError("Invalid annotation")
        if "annotation" in note and "owner" in note["annotation"]:
            safe_id(note["annotation"]["owner"])
        if len(places) == 1 and places[0][0] == "text" and "annotation" in note:
            note["annotation"]["owner"] = places[0][1]["id"]
        elif not places:
            note.pop("annotation", None)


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


def validate_virtual_paths(names,space):
    """Validate virtual Markdown identities without probing legacy directories."""
    seen=set()
    for name in names:
        if not isinstance(name,str) or not name.startswith(space+"/"):
            raise ValueError("Invalid path")
        leaf=name[len(space)+1:]
        # These are virtual identities, not Windows filenames. In particular,
        # stable TeX section IDs can contain colons (e.g. sec:methods).
        if (not leaf.endswith(".md") or len(leaf)<=3 or any(c in leaf for c in '/\\')
                or any(ord(c)<32 for c in leaf)):
            raise ValueError("Invalid path")
        key=leaf.casefold() if os.name=="nt" else leaf
        if key in seen:raise ValueError("Duplicate path")
        seen.add(key)


NODE_FIELDS = {
    "thesis":frozenset(("id","title","level","parent","order","body","numbered","restart","number","file","source")),
    "blocks":frozenset(("id","parent","order","level","body","annotation","objectBindings","freePlacements","number","file","source","deletedAt","floatSize")),
}


def validate_node_fields(node,space):
    if "restart" in node and (space != "thesis" or not node.get("numbered",True)
            or not isinstance(node["restart"],str)
            or not re.fullmatch(r"auto|(?:arabic|Alph|alph|Roman|chinese):[1-9][0-9]{0,3}",node["restart"])):
        raise ValueError("Invalid section numbering start")
    if set(node)-NODE_FIELDS[space]:raise ValueError("Unsupported "+space+" fields")


def check_nodes(nodes,space,*,request_only=False):
    if not isinstance(nodes,list) or len(nodes)>4000:raise ValueError('Invalid nodes')
    ids=set();files=[]
    for n in nodes:
        validate_node_fields(n,space)
        if space == "blocks":
            validate_placement_ids(n)
        if not re.fullmatch(r'[\w:.-]{1,160}',n.get('id','')) or n['id'] in ids:raise ValueError('Duplicate or invalid ID')
        ids.add(n['id'])
        if space=='thesis' and (not isinstance(n.get('title'),str) or len(n['title'])>500):raise ValueError('Invalid title')
        if 'deletedAt' in n and (space!='blocks' or not isinstance(n['deletedAt'],str) or not n['deletedAt'] or len(n['deletedAt'])>64):raise ValueError('Invalid annotation deletion timestamp')
        if 'numbered' in n and (space!='thesis' or type(n['numbered']) is not bool):raise ValueError('Invalid section numbering')
        if not isinstance(n.get('body'),str) or len(n['body'])>3000000:raise ValueError('Invalid body')
        files.append(n['file'])
        if request_only:continue
        for match in OBJECT.finditer(n['body']):
            if match[1]=='table':
                try:tables.parse(match[4])
                except (KeyError,TypeError,ValueError,OverflowError) as exc:raise ValueError('Invalid structured table: '+match[2]) from exc
    validate_virtual_paths(files,space)
    if request_only:return ids
    byid={n['id']:n for n in nodes}
    for n in nodes:
        seen={n['id']};par=n.get('parent')
        while par:
            if par not in byid or par in seen:raise ValueError('Invalid parent/cycle')
            seen.add(par);par=byid[par].get('parent')
    return ids


def check_editor_request(payload):
    """Local wire limits, field names and unique identities for routing writes."""
    title=payload.get("title")
    if title is not None and (not isinstance(title,str) or len(title)>1000):raise ValueError("Invalid document title")
    sections=check_nodes(payload["thesis"],"thesis",request_only=True)
    notes=check_nodes(payload["blocks"],"blocks",request_only=True)
    if sections & notes:raise ValueError("Duplicate cross-space ID")


def validate_document_state(payload):
    if "cover" in payload:
        from tex_cover import validate
        validate(payload["cover"])
    title=payload.get("title")
    if title is not None and (not isinstance(title,str) or not title.strip() or len(title)>1000 or any(c in title for c in "\r\n")):raise ValueError("Invalid document title")
    active_ids=check_nodes(payload['thesis'],'thesis');block_ids=check_nodes(payload['blocks'],'blocks')
    if active_ids&block_ids:raise ValueError('Duplicate cross-space ID')
    if payload.get('trash',[]) != []:raise ValueError('Legacy recycle-bin writes are no longer supported')
    validate_annotation_locations(payload)


def check_document(doc, validator=validate_document_state):
    if not isinstance(doc, dict) or doc.get("format") != "paperediter" or doc.get("version") != VERSION:
        raise ValueError("Not a single-file PaperEditer document")
    if "id" in doc and (not isinstance(doc["id"], str) or not re.fullmatch(r"[0-9a-f]{32}", doc["id"])):
        raise ValueError("Invalid document ID")
    validator(doc)
    if validator is not validate_document_state:validate_annotation_locations(doc)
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
