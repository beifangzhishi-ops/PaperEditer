"""Project-local Git history for native PE documents.

Only managed TeX sources and registered image bytes are committed.
Private local metadata is stored beside Git objects, not in the tree.
The existing History read/list/tag API is reused; no JSON snapshot repo.
"""
from pathlib import Path
import uuid

import collaboration
from document import History, OID, revision
from tex_storage import TexStorage, TEXT_NAME, LOCAL, ASSET_NAME
from workspace import replace_bytes


class NativeHistory(History):
    def __init__(self,entry,*,read_only=False):
        self.storage=TexStorage(entry)
        self.root=self.storage.root
        super().__init__(self.root/".git",read_only=read_only,native_project=self.root)

    def _private(self,oid):
        if not OID.fullmatch(oid):raise ValueError("Invalid history commit")
        return self.path/"pe-private"/(oid+".tex")

    def _tree(self,oid):
        raw=self.run("ls-tree","-r","-z",oid)
        result={}
        for row in raw.split(b"\0"):
            if not row:continue
            info,name=row.split(b"\t",1)
            mode,kind,blob=info.split()
            path=name.decode("utf-8")
            if mode!=b"100644" or kind!=b"blob":raise ValueError("Unsupported native history file mode")
            result[path]=blob.decode("ascii")
        return result

    def _text_files(self,oid):
        tree=self._tree(oid)
        names=[n for n in tree if TEXT_NAME.fullmatch(n)]
        # Use one batch read instead of one subprocess per source file.
        raw=self.run("cat-file","--batch",data="".join(tree[n]+"\n" for n in names).encode("ascii"))
        files={};at=0
        for name in names:
            end=raw.index(b"\n",at)
            h=raw[at:end].split()
            if len(h)!=3 or h[1]!=b"blob":raise ValueError("Missing native source blob")
            size=int(h[2]);at=end+1
            files[name]=raw[at:at+size];at+=size+1
        files[LOCAL]=self._private(oid).read_bytes()
        return files

    def _snapshot(self,oid):
        return self.storage.project_doc(self._text_files(oid))

    def item(self,oid):
        if not isinstance(oid,str) or not OID.fullmatch(oid):raise ValueError("Invalid history commit")
        if oid not in self.run("rev-list",self.ref).decode().splitlines():
            raise ValueError("Unknown native history commit")
        return self._snapshot(oid)

    def current(self,head=None):
        head=self.head() if head is None else head
        return self._snapshot(head) if head else None

    def native_versions(self,ids):
        for oid in ids:yield self._snapshot(oid)

    def versions(self,ids):
        yield from self.native_versions(ids)

    def historical_image(self,oid,name):
        if not ASSET_NAME.fullmatch(name) or name not in self.item(oid)["assets"]:
            raise FileNotFoundError(name)
        return self.run("show",oid+":figures/"+name)

    def append(self,doc,message,source="editor",date=None):
        previous=self.head()
        files=self.storage.text_map()
        if self.storage.project_doc(files)!=doc:raise ValueError("History must match current TeX project")
        if previous and self._text_files(previous)==files:return previous
        names=sorted(n for n in files if n!=LOCAL)
        for name in sorted(doc["assets"]):
            target=self.storage.path("figures/"+name)
            if not target.is_file():raise FileNotFoundError(name)
            names.append("figures/"+name)
        names.extend(n for n in (".gitignore",".gitattributes") if (self.root/n).is_file())
        # Build the precise tree in a private temporary index. Never add
        # arbitrary directories or include external source paths/private data.
        env=dict(self.env)
        temp=self.path/("pe-index-"+uuid.uuid4().hex)
        env["GIT_INDEX_FILE"]=str(temp)
        try:
            self.run("read-tree","--empty",env=env)
            self.run("--work-tree="+str(self.root),"--literal-pathspecs","add","-f","--pathspec-from-file=-","--pathspec-file-nul",
                     data=b"".join(n.encode("utf-8")+b"\0" for n in names),env=env)
            tree=self.run("write-tree",env=env).decode().strip()
            actor=collaboration.git_identity(self.env,local=source in ("external","migration","initial"))
            if date:actor.update(GIT_AUTHOR_DATE=date,GIT_COMMITTER_DATE=date)
            msg=(str(message or "Save").replace("\x00","")[:1000]+"\n\nPaperEditer-Source: "+source+
                 "\nPaperEditer-Revision: "+revision(doc)+"\n").encode("utf-8")
            args=["commit-tree",tree]+(["-p",previous] if previous else [])
            oid=self.run(*args,data=msg,env=actor).decode().strip()
            # Preserve private metadata before publishing the Git ref.
            replace_bytes(self._private(oid),files[LOCAL])
            if self._text_files(oid)!=files:raise ValueError("Native Git source bytes are not lossless")
            self.run("update-ref",self.ref,oid,previous or "0"*len(oid))
            # PE owns the native index in this phase; it is a derived cache,
            # not the history publication boundary.
            try:replace_bytes(self.path/"index",temp.read_bytes())
            except OSError:pass
            return oid
        finally:
            temp.unlink(missing_ok=True)
