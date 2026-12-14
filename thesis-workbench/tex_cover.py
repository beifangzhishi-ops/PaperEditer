"""Project the SJTU cover's editable data without transporting template code."""
import re
from datetime import date

PATH = "template/cover.tex"
FIELDS = ("en/title", "zh/author", "en/author", "zh/supervisor", "en/supervisor",
          "id", "zh/major", "en/major", "zh/department", "en/department",
          "zh/degree", "en/degree", "date")
INFO = re.compile(r"(?m)^[ \t]*\\sjtusetup\s*\{\s*info\s*=\s*\{")
KEY = re.compile(r"\s*([a-zA-Z][a-zA-Z0-9/-]*)\s*=\s*\{")

def validate(fields):
    if not isinstance(fields, dict) or not fields or not set(fields) <= set(FIELDS):
        raise ValueError("Invalid cover fields")
    for key,value in fields.items():
        if not isinstance(value, str) or len(value)>1000 or any(ord(c)<32 for c in value):
            raise ValueError("Invalid cover value")
        if key == "date":
            if not re.fullmatch(r"\d{4}-\d{2}(?:-\d{2})?",value):raise ValueError("Use an ISO cover date (YYYY-MM or YYYY-MM-DD)")
            try:date.fromisoformat(value if len(value)==10 else value+"-01")
            except ValueError as exc:raise ValueError("Invalid cover date") from exc
        from tex_document import encode_title, decode_prose
        if decode_prose(encode_title(value)) != value:
            raise ValueError("Cover value cannot be represented")

def _group_end(source, start):
    depth=1
    i=start
    while i<len(source):
        c=source[i]
        if c=="\\":
            i+=2
            continue
        if c=="%":
            end=source.find("\n",i)
            if end<0:break
            i=end+1
            continue
        if c=="{":depth+=1
        if c=="}":
            depth-=1
            if not depth:return i
        i+=1
    raise ValueError("Unclosed cover field")

def _entries(source):
    matches=list(INFO.finditer(source))
    if not matches:return None
    if len(matches)!=1:raise ValueError("Duplicate cover info")
    start=matches[0].end()
    end=_group_end(source,start)
    rows={}
    pos=start
    while pos<end:
        if not source[pos:end].strip():break
        match=KEY.match(source,pos,end)
        if not match:raise ValueError("Expected braced cover info field")
        key=match[1]; first=match.end(); last=_group_end(source,first)
        if last>=end or key in rows:raise ValueError("Invalid or duplicate cover field")
        rows[key]=(first,last)
        pos=last+1
        while pos<end and source[pos].isspace():pos+=1
        if pos<end:
            if source[pos]!=",":raise ValueError("Expected cover field separator")
            pos+=1
    return start,end,rows

def read(source):
    from tex_document import decode_prose
    parsed=_entries(source)
    if parsed is None:return {}
    values={key:decode_prose(source[a:b]) for key,(a,b) in parsed[2].items() if key in FIELDS}
    if values:validate(values)
    return values

def render(fields, source=None):
    from tex_document import encode_title
    if fields:validate(fields)
    elif fields!={}:raise ValueError("Invalid cover fields")
    if source is None:
        return "\\sjtusetup{info={\n"+",\n".join("  "+k+"={"+encode_title(fields[k])+"}" for k in FIELDS if k in fields)+"\n}}\n"
    parsed=_entries(source)
    if parsed is None:
        if not fields:return source
        raise ValueError("Template has no editable cover info")
    start,end,rows=parsed
    before=read(source)
    # Existing template fields retain their exact source unless their value changes.
    if before==fields:return source
    # Preserve all unknown entries and code outside the info group.
    for key in sorted(set(before)-set(fields)):
        start,end,rows=_entries(source)
        a,b=rows[key]
        assignment=re.search(r"(?m)"+re.escape(key)+r"\s*=\s*\{\Z",source[start:a])
        if assignment is None:raise ValueError("Invalid cover assignment")
        left=start+assignment.start()
        right=b+1
        while right<end and source[right].isspace():right+=1
        if right<end and source[right]==",":
            right+=1
        else:
            prior=left-1
            while prior>=start and source[prior].isspace():prior-=1
            if prior>=start and source[prior]==",":left=prior
            right=b+1
        source=source[:left]+source[right:]
    start,end,rows=_entries(source)
    added=[k for k in FIELDS if k in fields and k not in rows]
    if added:
        tail=source[start:end].rstrip()
        trailing=source[start+len(tail):end]
        extra=(",\n" if tail and not tail.endswith(",") else "\n")+",\n".join("  "+k+"={"+encode_title(fields[k])+"}" for k in added)
        source=source[:start]+tail+extra+trailing+source[end:]
    for key,(a,b) in sorted(rows.items(),key=lambda row:row[1][0],reverse=True):
        if key in fields and before[key]!=fields[key]:
            source=source[:a]+encode_title(fields[key])+source[b:]
    return source
