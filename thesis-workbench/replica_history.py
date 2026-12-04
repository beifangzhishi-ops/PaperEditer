"""In-process Git plumbing for the isolated public worker.

Only the fixed operations used by History are implemented; no shell, arbitrary
Git commands, remotes, configuration execution or native fallback.
"""
import datetime
import re
import time

from dulwich.objects import Blob, Commit, Tag, Tree
from dulwich.repo import Repo

REF = b"refs/heads/main"
ZERO = b"0" * 40
OID = re.compile(rb"[0-9a-f]{40}")
DOC = b"document.json"


def encode(value):
    return value.encode("utf-8")


def oid(value):
    value = encode(value) if isinstance(value, str) else value
    if not OID.fullmatch(value):
        raise ValueError("Invalid Git object ID")
    return value


def identity(env, role):
    name = re.sub(r"[<>\r\n\x00]", "", env["GIT_"+role+"_NAME"]).strip()
    email = re.sub(r"[<>\r\n\x00]", "", env["GIT_"+role+"_EMAIL"]).strip()
    return encode(name+" <"+email+">")


def date(env, role):
    value = env.get("GIT_"+role+"_DATE")
    if value:
        stamp = datetime.datetime.fromisoformat(value.replace("Z","+00:00")).astimezone() if not re.search(r"(?:Z|[+-]\d\d:\d\d)$",value) else datetime.datetime.fromisoformat(value.replace("Z","+00:00"))
    else:
        stamp = datetime.datetime.now().astimezone()
    return int(stamp.timestamp()), int(stamp.utcoffset().total_seconds())


def subject(message):
    return b" ".join(message.strip().split(b"\n\n",1)[0].splitlines())


def commits(repo, start):
    if not start:
        return
    raw=encode(start)
    head=repo.refs[raw] if raw.startswith(b"refs/") else oid(raw)
    # PE creates a single linear chain. Walk using the actual parents.
    seen=set()
    while head:
        if head in seen:
            raise ValueError("Cyclic history")
        seen.add(head)
        obj=repo[head]
        if not isinstance(obj,Commit) or len(obj.parents)>1:
            raise ValueError("Unexpected non-linear public history")
        yield obj
        head=obj.parents[0] if obj.parents else None


def blob(repo, spec):
    commit,sep,path=spec.partition(":")
    if not sep or path!="document.json":
        raise ValueError("Only canonical document snapshots are supported")
    obj=repo[oid(commit)]
    if not isinstance(obj,Commit):
        raise ValueError("Not a commit")
    mode, ident=repo[obj.tree][DOC]
    if mode!=0o100644 or not isinstance(repo[ident],Blob):
        raise ValueError("Invalid document tree")
    return repo[ident]


def run(path, args, data=None, env=None, allowed=(0,)):
    args=tuple(args)
    if args==("init","--bare","--initial-branch=main",str(path)):
        repo=Repo.init_bare(str(path),mkdir=True,default_branch=REF)
        repo.close()
        return b""
    repo=Repo(str(path))
    try:
        return dispatch(repo,args,data,env or {},allowed)
    finally:
        repo.close()


def dispatch(repo,args,data,env,allowed):
    cmd=args[0]
    if args==("rev-parse","--is-bare-repository"):
        return b"true\n" if repo.bare else b"false\n"
    if args==("remote",):
        return b"\n".join(section[1] for section in repo.get_config().sections() if section[0]==b"remote")
    if cmd=="rev-parse":
        name=encode(args[-1])
        try:
            value=repo.refs[name]
        except KeyError:
            if 1 in allowed:return b""
            raise ValueError("Unknown reference")
        return value+b"\n"
    if cmd=="rev-list" and len(args)==2:
        return b"".join(c.id+b"\n" for c in commits(repo,args[1]))
    if cmd=="show" and len(args)==2:
        return blob(repo,args[1]).data
    if args==("cat-file","--batch"):
        out=bytearray()
        for spec in data.decode("ascii").splitlines():
            obj=blob(repo,spec)
            out.extend(obj.id+b" blob "+str(len(obj.data)).encode()+b"\n"+obj.data+b"\n")
        return bytes(out)
    if args==("hash-object","-w","--stdin"):
        obj=Blob.from_string(data);repo.object_store.add_object(obj)
        return obj.id+b"\n"
    if args==("mktree",):
        match=re.fullmatch(rb"100644 blob ([0-9a-f]{40})\tdocument\.json\n",data)
        if not match or not isinstance(repo[match[1]],Blob):raise ValueError("Invalid document blob")
        obj=Tree();obj.add(DOC,0o100644,match[1]);repo.object_store.add_object(obj)
        return obj.id+b"\n"
    if cmd=="commit-tree" and (len(args)==2 or len(args)==4 and args[2]=="-p"):
        obj=Commit();obj.tree=oid(args[1]);obj.parents=[oid(args[3])] if len(args)==4 else []
        if not isinstance(repo[obj.tree],Tree):raise ValueError("Invalid commit tree")
        if any(not isinstance(repo[parent],Commit) for parent in obj.parents):raise ValueError("Invalid parent")
        obj.author=identity(env,"AUTHOR");obj.committer=identity(env,"COMMITTER")
        obj.author_time,obj.author_timezone=date(env,"AUTHOR")
        obj.commit_time,obj.commit_timezone=date(env,"COMMITTER")
        obj.message=data;repo.object_store.add_object(obj)
        return obj.id+b"\n"
    if cmd=="update-ref" and len(args)==4 and encode(args[1])==REF:
        new,old=oid(args[2]),oid(args[3])
        if not isinstance(repo[new],Commit):raise ValueError("Invalid commit")
        success=repo.refs.add_if_new(REF,new) if old==ZERO else repo.refs.set_if_equals(REF,old,new)
        if not success:raise RuntimeError("Public history changed concurrently")
        return b""
    if cmd=="log":
        if len(args)==5 and args[1:3]==("-1","--format=%H") and args[3].startswith("--grep=^PaperEditer-Revision: "):
            match=encode(args[3][len("--grep=^"):-1])
            for c in commits(repo,args[4]):
                if match in c.message.splitlines():return c.id+b"\n"
            return b""
        if len(args)==3 and args[1]=="--format=%H%x00%aI%x00%s%x00%an%x00%ae%x00%(trailers:key=PaperEditer-Source,valueonly,separator=%x20)%x1e":
            rows=[]
            for c in commits(repo,args[2]):
                name,_,email=c.author.rpartition(b" <")
                stamp=datetime.datetime.fromtimestamp(c.author_time,datetime.timezone(datetime.timedelta(seconds=c.author_timezone))).isoformat()
                source=b" ".join(line[len(b"PaperEditer-Source: "):] for line in c.message.splitlines() if line.startswith(b"PaperEditer-Source: "))
                rows.append(b"\0".join((c.id,encode(stamp),subject(c.message),name,email.rstrip(b">"),source))+b"\x1e\n")
            return b"".join(rows)
    if cmd=="tag":
        if len(args)==3 and args[1]=="-d":
            ref=b"refs/tags/"+encode(args[2]);old=repo.refs[ref]
            if not repo.refs.remove_if_equals(ref,old):raise RuntimeError("Tag changed")
            return b""
        if len(args) in (6,7) and args[1]=="-a" and args[-2:]==("-F","-"):
            key,target=args[-4:-2];ref=b"refs/tags/"+encode(key)
            tag=Tag();tag.name=encode(key);tag.object=(Commit,oid(target))
            if not isinstance(repo[tag.object[1]],Commit):raise ValueError("Invalid tag target")
            tag.tagger=identity(env,"COMMITTER");tag.tag_time,tag.tag_timezone=date(env,"COMMITTER")
            tag.message=data+b"\n";repo.object_store.add_object(tag)
            if "-f" in args:repo.refs[ref]=tag.id
            elif not repo.refs.add_if_new(ref,tag.id):raise RuntimeError("Tag exists")
            return b""
    if cmd=="for-each-ref" and len(args)==3:
        rows=[]
        for ref,ident in sorted(repo.get_refs().items()):
            if not ref.startswith(b"refs/tags/"):continue
            tag=repo[ident]
            if not isinstance(tag,Tag):continue
            key=ref[len(b"refs/tags/"):]
            if args[2]=="refs/tags/export-*":
                if key.startswith(b"export-"):rows.append(b"\0".join((key,tag.object[1],subject(tag.message))))
            elif args[2]=="refs/tags":rows.append(b"\0".join((key,ident,tag.object[1],subject(tag.message))))
            else:raise ValueError("Unsupported tag query")
        return b"".join(row+b"\n" for row in rows)
    # Public replicas are created from current portable snapshots. Legacy
    # migration, bundle export and maintenance commands remain host-only.
    raise ValueError("Unsupported isolated history operation: "+cmd)
