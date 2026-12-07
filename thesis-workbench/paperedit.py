"""PaperEditer CLI. Active documents use the API; explicit inactive files use the same locked core."""
import argparse
import difflib
import json
import os
import shutil
import secrets
import stat
import sys
import textwrap
import time
import uuid
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import server
from local_runtime import discover, launch, stop, check_profile, prepare_profile, user_dir
from document import Document, SnapshotDocument, objects, object_value, read_object, revision, recover_document, REFERENCE_GUIDANCE, IMAGE_GUIDANCE, RULES_GUIDANCE


READ_COMMANDS = frozenset(('status', 'list', 'search', 'read', 'history', 'diff', 'export-status'))
SNAPSHOT_COMMANDS = READ_COMMANDS - {'export-status'}


class APIError(RuntimeError):
    def __init__(self, status, message):
        self.status = status
        super().__init__("HTTP " + str(status) + ": " + message)


class Client:
    def __init__(self, filename, url, offline=False, read_only=False):
        self.url = url.rstrip("/")
        self.info = None
        self.doc = None
        self.scoped = False
        if filename is not None:
            filename = str(server.workspace_path(filename))
        local_url = urllib.parse.urlparse(self.url).hostname in ("127.0.0.1", "localhost", "::1")
        if not offline:
            try:
                if filename and local_url:
                    result = self.request("/api/document", {"path": filename, "action": "state"})
                    self.info = result["workspace"]
                    self.scoped = True
                else:
                    active = self.request("/api/state")
                    if active.get("workspace", {}).get("history"):
                        info = active["workspace"]
                        if filename is None or Path(filename).resolve() == Path(info["path"]).resolve():
                            self.info = info
                    if self.info is None:
                        raise ValueError("No active single-file document; specify --workspace")
            except urllib.error.URLError as exc:
                # Only a refused local connection may fall back to the core.
                if not local_url or not isinstance(exc.reason, ConnectionRefusedError):
                    raise
        if self.info is None:
            if filename is None:
                try:
                    filename = server.settings_load().get("workspace")
                except PermissionError as exc:
                    if read_only:
                        raise PermissionError('Cannot discover the current document; specify --workspace with its absolute PE project main.tex or legacy JSON path') from exc
                    raise
            if not filename:
                raise ValueError("Specify --workspace with an absolute PE project main.tex or legacy JSON path")
            if not read_only and not user_dir().exists():
                prepare_profile(user_dir())
            cls = SnapshotDocument if read_only else Document
            self.doc = cls(server.workspace_path(str(filename)), server.validate_document_state)
            self.info = dict(id=self.doc.id, path=str(self.doc.filename), name=self.doc.filename.name, history=True)

    def request(self, endpoint, payload=None):
        headers = {"Accept": "application/json"}
        if self.info:
            headers["X-PaperEditer-Workspace"] = self.info["id"]
        if payload is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.url + endpoint, data=json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            try:
                result = json.load(e)
                message = json.dumps(result, ensure_ascii=False) if result.get("conflicts") else result.get("error", str(e))
            except Exception:
                message = str(e)
            raise APIError(e.code, message) from e

    def query(self, endpoint, **params):
        return self.request(endpoint + "?" + urllib.parse.urlencode(dict(workspace=self.info["id"], **{k:v for k,v in params.items() if v is not None})))

    def scoped_request(self, action, **params):
        return self.request("/api/document", dict(path=self.info["path"], id=self.info["id"], action=action, **params))

    def state(self):
        if self.scoped:return self.scoped_request("state")
        if self.doc:
            return self.doc.state()
        state = self.request("/api/state")
        if state.get("workspace", {}).get("id") != self.info["id"]:
            raise RuntimeError("Active workspace changed; use --workspace and retry")
        return state

    def history(self, offset=0, limit=100, object_id=None):
        if self.scoped:return self.scoped_request("history", offset=offset, limit=limit, object=object_id)
        if self.doc:
            result = self.doc.history_list(offset, limit, object_id)
            self.info['id'] = self.doc.id
            return result
        return self.query("/api/history", offset=offset, limit=limit, object=object_id)

    def item(self, oid):
        if self.scoped:return self.scoped_request("item", version=oid)
        return self.doc.history_item(oid) if self.doc else self.query("/api/history/item", id=oid)

    def source_diff(self,base,target=None,object_id=None):
        if self.scoped:return self.scoped_request("source-diff",base=base,target=target,object=object_id)
        if self.doc:return self.doc.source_diff(base,target,object_id)
        return self.query("/api/history/source-diff",base=base,target=target,object=object_id)

    def edit(self, operations, expected, message):
        if self.scoped:return self.scoped_request("edit", operations=operations, revision=expected, message=message)
        if self.doc:
            code, result = self.doc.edit(operations, expected, message)
            if code != 200:
                raise RuntimeError(json.dumps(result, ensure_ascii=False))
            return result
        return self.request("/api/cli/edit", dict(operations=operations, revision=expected, message=message))

    def tag(self, oid=None, name=None, clear=False, expected=None):
        if self.scoped:return self.scoped_request("tag", version=oid, name=name, clear=clear, revision=expected)["tag"]
        if self.doc:
            return self.doc.tag(oid, name, clear, expected)
        return self.request("/api/history/tag", dict(id=oid, name=name, clear=clear, revision=expected))["tag"]

    def restore(self, oid, expected, object_id):
        if self.scoped:return self.scoped_request("restore", version=oid, revision=expected, object=object_id)
        if self.doc:
            code, result = self.doc.restore(oid, expected, object_id)
            if code != 200:
                raise RuntimeError(result["error"])
            return result
        return self.request("/api/history/restore", dict(id=oid, revision=expected, object=object_id))

    def import_bundle(self, filename, **params):
        path=Path(filename)
        with path.open("rb") as f:
            headers={"Content-Type":"application/octet-stream","Content-Length":str(path.stat().st_size),
                     "X-PaperEditer-Workspace":self.info["id"],
                     "X-PaperEditer-Document-Path":urllib.parse.quote(self.info["path"],safe="")}
            req=urllib.request.Request(self.url+"/api/bundle/upload",data=f,headers=headers,method="POST")
            with urllib.request.urlopen(req,timeout=180) as response:
                token=json.load(response)["token"]
        try:
            return self.scoped_request("bundle-import",token=token,**params)
        finally:
            try:self.scoped_request("bundle-import",token=token,cancel=True)
            except Exception:pass

    def export_request(self, action, **params):
        if self.doc:
            raise ValueError("Export requires the running PaperEditer service")
        return self.scoped_request(action, **params)

    def export_download(self, job, output=None):
        status = self.export_request("export-status", job=job)
        if status["state"] != "complete":
            raise ValueError("Export is not complete: " + status["state"])
        filename = status["filename"]
        if Path(filename).name != filename:
            raise ValueError("Invalid export filename")
        path = Path(output or filename).expanduser().resolve()
        if path.is_dir():
            path = path / filename
        if path.exists():
            raise FileExistsError("Output already exists: " + str(path))
        if not path.parent.is_dir():
            raise ValueError("Output directory does not exist: " + str(path.parent))
        payload = dict(path=self.info["path"], id=self.info["id"], action="export-download", job=job)
        req = urllib.request.Request(self.url + "/api/document", data=json.dumps(payload).encode("utf-8"), headers={"Content-Type":"application/json", "X-PaperEditer-Workspace":self.info["id"]})
        temp = path.with_name('.'+path.name+'.'+uuid.uuid4().hex+'.part')
        try:
            with urllib.request.urlopen(req, timeout=60) as response, temp.open('xb') as f:
                shutil.copyfileobj(response, f, 1024*1024)
                if response.headers.get('Content-Length') and f.tell()!=int(response.headers['Content-Length']):
                    raise IOError('Incomplete export download')
            # Link atomically without overwriting an existing caller file.
            os.link(temp, path)
        finally:
            temp.unlink(missing_ok=True)
        return dict(status, output=str(path), bytes=path.stat().st_size)


def emit(value):
    # Windows PowerShell 5 decodes native pipes using its console codepage.
    # Escaped JSON remains lossless even if the caller does not select UTF-8.
    escaped = os.name == "nt" and not sys.stdout.isatty()
    sys.stdout.buffer.write((json.dumps(value, ensure_ascii=escaped, indent=2) + "\n").encode("utf-8"))


def add_management_commands(sub):
    service=sub.add_parser('service',help='Manage the local management and collaboration listeners')
    commands=service.add_subparsers(dest='action',required=True)
    for action in ('status','start','stop','restart','sync-now','sync-pause','sync-resume'):commands.add_parser(action)
    p=commands.add_parser('sync-review',help='Preview or resolve a paused document');p.add_argument('id');p.add_argument('--choices');p.add_argument('--versions')
    cfg=commands.add_parser('config',help='Read or update service settings')
    cfg.add_argument('--admin-port',type=int)
    cfg.add_argument('--port-mode',choices=['auto','fixed'])
    cfg.add_argument('--collab-port',type=int)
    cfg.add_argument('--collab-enabled',choices=['true','false'])
    cfg.add_argument('--public-url',help='HTTPS invitation URL; auto or empty selects automatic discovery')
    cfg.add_argument('--anonymous-enabled',choices=['true','false'],help='Allow anonymous viewing and annotations of all registered documents, or disable it')
    cfg.add_argument('--restart',action='store_true',help='Restart after saving management listener settings')
    account=sub.add_parser('account',help='Manage collaboration identities locally')
    commands=account.add_subparsers(dest='action',required=True)
    commands.add_parser('list')
    p=commands.add_parser('credentials',help='Explicitly retrieve saved login information for one account');p.add_argument('id')
    for action in ('create','rename','reset-password','enable','disable'):
        p=commands.add_parser(action)
        if action=='create':p.add_argument('name')
        else:p.add_argument('id',help='Account ID from account list')
        if action=='rename':p.add_argument('name')
        if action in ('create','reset-password'):p.add_argument('--password-stdin',action='store_true',help='Read UTF-8 password from stdin; otherwise generate one')
    p=commands.add_parser('admin-name');p.add_argument('name')


def management_command(args):
    check_profile()
    if args.offline or args.url:raise ValueError('Service and account management uses the discovered local service, not --url or --offline')
    action=args.action
    if args.command=='service' and action in ('start','stop','restart'):
        if action in ('stop','restart'):stopped=stop()
        if action=='stop':emit({'stopped':stopped});return
        emit({'url':launch(True)});return
    record=discover()
    if not record:
        if args.command=='service' and action=='status':
            emit({'running':False,'management':server.service_settings(server.settings_load()),'collaboration':server.collaboration.config(),'observedUrl':server.collaboration.observed_url()});return
        raise ValueError('Start the local service first with paperedit service start')
    def request(endpoint,payload=None):
        headers={'Accept':'application/json'}
        if payload is not None:headers['Content-Type']='application/json'
        req=urllib.request.Request(record['url']+endpoint,data=json.dumps(payload,ensure_ascii=False).encode('utf-8') if payload is not None else None,headers=headers)
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=60) as response:return json.load(response)
        except urllib.error.HTTPError as exc:
            try:message=json.load(exc).get('error',str(exc))
            except ValueError:message=str(exc)
            raise APIError(exc.code,message) from exc
    endpoint='/api/collaboration'
    if args.command=='service':
        if action.startswith('sync-'):
            payload={'action':action}
            if action=='sync-review':
                payload['id']=args.id
                if args.choices:
                    if not args.versions:raise ValueError('Resolution requires preview versions')
                    payload['choices']=json.loads(Path(args.choices).read_bytes())
                    payload['versions']=json.loads(Path(args.versions).read_bytes())
            emit(request(endpoint,payload));return
        local=request('/api/settings/service');remote=request(endpoint)
        if action=='config':
            local_changes={}
            if args.admin_port is not None:local_changes.update(preferredPort=args.admin_port,portMode=args.port_mode or 'fixed')
            elif args.port_mode is not None:local_changes['portMode']=args.port_mode
            changes={}
            if args.collab_port is not None:changes['port']=args.collab_port
            if args.collab_enabled is not None:changes['enabled']=args.collab_enabled=='true'
            if args.public_url is not None:changes['publicUrl']='' if args.public_url=='auto' else args.public_url
            values={k:local['service'][k] for k in ('portMode','preferredPort')};values.update(local_changes)
            server.validate_port_settings(values)
            candidate=server.collaboration.validate_config({**remote['config'],**changes})
            if candidate['enabled'] and values['portMode']=='fixed' and candidate['port']==values['preferredPort']:raise ValueError('Management and collaboration ports must differ')
            if args.anonymous_enabled is not None:changes['anonymousEnabled']=args.anonymous_enabled=='true'
            if changes:remote=request(endpoint,{'action':'config','config':changes})
            if local_changes:local=request('/api/settings/service',values)
            if args.restart:
                stop();launch(True);record=discover();local=request('/api/settings/service');remote=request(endpoint)
        emit({'running':True,'management':local,'collaboration':remote['config'],'collaborationRunning':remote['running'],'observedUrl':remote['observedUrl'],'shareUrl':remote['shareUrl'],'documents':remote['documents'],'replica':remote.get('replica'),'restartRequired':local['service']['portMode']=='fixed' and local['service']['preferredPort']!=local['port']});return
    state=request(endpoint)
    if action=='list':emit({'administrator':state['config']['adminName'],'accounts':state['accounts'],'shareUrl':state['shareUrl']});return
    if action=='credentials':
        result=request(endpoint+'/credentials?'+urllib.parse.urlencode({'id':args.id}));accounts=result['accounts']
        if not accounts:raise ValueError('Unknown account ID')
        user=accounts[0];emit({'account':{k:v for k,v in user.items() if k!='password'},'login':{'url':result['shareUrl'] or None,'username':user['name'],'password':user['password']}});return
    if action=='admin-name':emit(request(endpoint,{'action':'config','config':{'adminName':args.name}}));return
    password=None
    if action in ('create','reset-password'):
        password=sys.stdin.buffer.read().decode('utf-8').rstrip('\r\n') if args.password_stdin else secrets.token_urlsafe(24)
    if action=='create':payload={'action':'create','name':args.name,'password':password}
    else:
        old=next((a for a in state['accounts'] if a['id']==args.id),None)
        if not old:raise ValueError('Unknown account ID')
        payload={'action':'update','id':args.id}
        if action=='rename':payload['name']=args.name
        elif action=='reset-password':payload['password']=password
        else:payload['enabled']=action=='enable'
    result=request(endpoint,payload)
    name=server.collaboration.username(args.name) if action in ('create','rename') else old['name']
    user=next(a for a in result['accounts'] if a['name']==name) if action=='create' else next(a for a in result['accounts'] if a['id']==args.id)
    output={'account':user}
    if password is not None:
        output['login']={'url':result['shareUrl'] or None,'username':user['name'],'password':password}
    emit(output)


def main():
    import collab_branches
    with collab_branches.editor_scope(False):
        return _main()


def _main():
    parser = argparse.ArgumentParser(prog="paperedit", description=__doc__+" "+RULES_GUIDANCE+" Run paperedit rules.")
    parser.add_argument("--workspace", help="Absolute server-side path; independent of browser tabs")
    parser.add_argument("--url", default=os.environ.get("PAPEREDITER_URL"))
    parser.add_argument("--offline", action="store_true", help="Use the shared locked document core directly")
    sub = parser.add_subparsers(dest="command", required=True)
    add_management_commands(sub)
    p = sub.add_parser("rules", help="Read or update global AI rules")
    p.add_argument("--file", help="Replace global rules from a UTF-8 text file; - for stdin")
    p.add_argument("--reset", action="store_true", help="Restore default global AI rules")
    p = sub.add_parser("launch", help="Start or reuse the local service and open the browser")
    p.add_argument("--background", action="store_true", help="Start without opening a browser")
    sub.add_parser("stop", help="Stop the local service after saving open documents")
    p = sub.add_parser("open", help="Set the default CLI document")
    p.add_argument("path")
    p = sub.add_parser("new", help="Create a document and set the default CLI target; omit path to use the user data workspaces directory")
    p.add_argument("path", nargs="?", default="")
    p.add_argument("--background", action="store_true", help="Register without changing the default CLI document")
    p.add_argument("--blank", action="store_true", help="Create an empty delivery document")
    p = sub.add_parser("register", help="Register an existing document without switching the web document")
    p.add_argument("path")
    p = sub.add_parser("forget", help="Remove an exact path from recent opens without deleting the file")
    p.add_argument("path")
    sub.add_parser("status", help="Show current workspace, revision and history head")
    p = sub.add_parser("list", help="List sections, blocks, paragraphs and objects")
    p.add_argument("--space", choices=["thesis", "blocks"])
    p = sub.add_parser("search", help="Search document content")
    p.add_argument("query")
    p.add_argument("--space", choices=["thesis", "blocks"])
    p = sub.add_parser("read", help="Read an object by ID with its anchored annotations (full bodies), optionally at a history commit")
    p.add_argument("id")
    p.add_argument("--version")
    p = sub.add_parser("edit", help="Apply an atomic revision-checked JSON batch",
        formatter_class=argparse.RawDescriptionHelpFormatter, epilog="\n\n".join(
            textwrap.fill(paragraph, width=78, break_on_hyphens=False, break_long_words=False)
            for paragraph in (REFERENCE_GUIDANCE, IMAGE_GUIDANCE, "Before editing, read paperedit rules once per session.",
                'For local images not yet registered in the target document, include a resource operation in the same edit batch: '
                '{"op":"resource","name":"example.png","path":"C:/absolute/path/example.png"}. '
                'Use the registered name in /assets/example.png.',
                'Rename document title with {"op":"rename-document","title":"New title"}; the file path stays unchanged.',
                'Section create/update accepts boolean numbered; false omits numbering for the section and its descendants. Descendants retain their own settings.')
        ))
    p.add_argument("--file", required=True, help="JSON operation batch with revision and operations; - for stdin")
    p.add_argument("--revision")
    p.add_argument("-m", "--message")
    p = sub.add_parser("history", help="List document or object history")
    p.add_argument("id", nargs="?")
    p.add_argument("--offset", type=int, default=0)
    p.add_argument("--limit", type=int, default=100)
    p = sub.add_parser("diff", help="Compare two versions, or a version with current content")
    p.add_argument("version")
    p.add_argument("other", nargs="?")
    p.add_argument("--object")
    p = sub.add_parser("tag", help="Name, rename or clear a version")
    p.add_argument("version", nargs="?")
    p.add_argument("--name")
    p.add_argument("--clear", action="store_true")
    p.add_argument("--revision")
    p = sub.add_parser("restore", help="Restore a document or object with revision verification")
    p.add_argument("version")
    p.add_argument("--object")
    p.add_argument("--revision", required=True)
    p = sub.add_parser("recover", help="Explicit recovery of a damaged or missing document; retains original bytes")
    p.add_argument("--version")
    p = sub.add_parser("export", help="Start a background PDF or LaTeX ZIP export of the saved revision")
    p.add_argument("format", choices=["pdf", "latex", "bundle"])
    p.add_argument("--revision", help="Expected saved revision (default: current saved revision)")
    p.add_argument("--template", choices=["article","sjtu-doctor"], help="LaTeX template")
    p.add_argument("--mapping", type=Path, help="UTF-8 document mapping JSON")
    p.add_argument("--wait", action="store_true", help="Wait for completion; print stage progress to stderr")
    p.add_argument("--output", help="Download completed result to this new file or existing directory (implies --wait)")
    p = sub.add_parser("import", help="Preview or import a portable document bundle")
    p.add_argument("file")
    p.add_argument("--mode", choices=["replace","merge","new"], required=True)
    p.add_argument("--base")
    p.add_argument("--choices", help="JSON file of conflict choices")
    p.add_argument("--revision", help="Revision from preview; required to apply")
    p.add_argument("--apply", action="store_true")
    p.add_argument("--target", help="New absolute PE project main.tex or legacy JSON path for independent import")
    p = sub.add_parser("export-status", help="List export jobs or query one job")
    p.add_argument("job", nargs="?")
    p = sub.add_parser("export-cancel", help="Cancel a running export and its compiler processes")
    p.add_argument("job")
    p = sub.add_parser("export-download", help="Download a completed export job")
    p.add_argument("job")
    p.add_argument("--output", help="New output file or existing directory (default: current directory)")
    if len(sys.argv) == 1:
        parser.print_help()
        return
    args = parser.parse_args()
    if args.command == 'rules':
        if args.file is not None and args.reset:
            parser.error('--file and --reset are mutually exclusive')
        if args.file is None and not args.reset:
            if args.url:
                raise ValueError('Use the public MCP get_rules tool for remote rules')
            emit(server.collaboration.ai_rules())
        else:
            if args.url or args.offline:
                raise ValueError('Rule updates require the discovered local management service')
            record = discover()
            if not record:
                raise ValueError('Start the local service first with paperedit service start')
            value = server.collaboration.DEFAULT_AI_RULES if args.reset else (
                sys.stdin.buffer.read().decode('utf-8') if args.file == '-' else Path(args.file).read_text(encoding='utf-8'))
            req = urllib.request.Request(record['url']+'/api/settings/ai-rules',
                data=json.dumps({'rules':value}).encode('utf-8'), headers={'Content-Type':'application/json'})
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=60) as response:
                emit(json.load(response))
        return
    if args.command in ('service','account'):
        management_command(args);return
    if args.command == "launch":
        emit({"url": launch(args.background)})
        return
    if args.command == "stop":
        emit({"stopped": stop()})
        return
    read_only = args.command in READ_COMMANDS
    # Explicit local read commands use the saved document directly, without
    # opening the user profile or discovering a service. History is lazy.
    if args.url is None and ((args.workspace and args.command in SNAPSHOT_COMMANDS) or args.command in ('edit','tag','restore','import')):
        args.offline = True
    if args.url is None:
        if not read_only:
            check_profile()
        record = None if args.offline else discover()
        if record:
            args.url = record["url"]
        else:
            args.offline = True
            args.url = "http://127.0.0.1:0"

    if args.command in ("open", "new", "forget", "register"):
        if args.offline:
            if args.command != "new":
                raise ValueError("Opening a web workspace requires the service")
            if not user_dir().exists():
                prepare_profile(user_dir())
            doc = server.create_workspace(args.path, args.blank)
            emit(dict(id=doc.id, path=str(doc.filename), name=doc.filename.name, history=True))
            return
        c = object.__new__(Client)
        c.url, c.info = args.url.rstrip("/"), None
        payload = {"path": args.path}
        if args.command == "new":
            payload.update(background=args.background, blank=args.blank)
        emit(c.request("/api/workspaces/" + args.command, payload))
        return
    if args.command == "recover":
        if not args.workspace:
            raise ValueError("Recover requires --workspace with an explicit absolute path")
        emit(recover_document(server.workspace_path(args.workspace), server.validate_document_state, args.version))
        return
    cmd = args.command
    if cmd=="import" and args.mode=="new" and args.offline:
        import bundles
        if not args.target or not args.apply:raise ValueError("Independent import requires --target and --apply")
        if not user_dir().exists():
            prepare_profile(user_dir())
        doc=bundles.open_bundle(args.file,server.workspace_path(args.target),server.validate_document_state)
        emit({"path":str(doc.filename),"revision":doc.state()["revision"]})
        return
    # Direct local CLI operations use the same administrator recovery head as
    # the browser; replica maintenance and explicit repair remain master-only.
    import collab_branches
    collab_branches.EDITOR.set(True)
    c = Client(args.workspace, args.url, args.offline, read_only=read_only)
    if cmd == "import":
        import bundles
        choices=json.loads(Path(args.choices).read_bytes()) if args.choices else {}
        if args.mode=="new" and (not args.target or not args.apply):
            raise ValueError("Independent import requires --target and --apply")
        if c.doc and args.mode=="new":
            doc=bundles.open_bundle(args.file,server.workspace_path(args.target),server.validate_document_state)
            result={"path":str(doc.filename),"revision":doc.state()["revision"]}
            code=200
        elif c.doc:
            code,result=bundles.plan_import(c.doc,args.file,args.mode,args.base,choices,args.revision,args.apply)
        else:
            result=c.import_bundle(args.file,mode=args.mode,base=args.base,choices=choices,revision=args.revision,commit=args.apply,target=args.target)
            code=200
        emit(result)
        if code!=200 or result.get("conflicts"):raise SystemExit(1)
    elif cmd == "export":
        if c.doc:raise ValueError("Export requires the running PaperEditer service")
        job = c.export_request("export-start", format=args.format, revision=args.revision or c.state()["revision"],
                               template=args.template,mapping=json.loads(args.mapping.read_text(encoding="utf-8")) if args.mapping else None)
        if args.wait or args.output:
            previous = None
            while True:
                current = (job["progress"], job["stage"])
                if current != previous:
                    print(f"{job['id']} {current[0]}% {current[1]}", file=sys.stderr, flush=True)
                    previous = current
                if job["state"] not in ("running", "cancelling"):break
                time.sleep(1.2)
                job = c.export_request("export-status", job=job["id"])
            if job["state"] != "complete":raise RuntimeError(job.get("error") or ("Export cancelled" if job["state"]=="cancelled" else "Export failed"))
            if args.output:job = c.export_download(job["id"], args.output)
        emit(job)
    elif cmd == "export-status":
        emit(c.export_request("export-status", job=args.job) if args.job else c.export_request("export-list"))
    elif cmd == "export-cancel":
        emit(c.export_request("export-cancel", job=args.job))
    elif cmd == "export-download":
        emit(c.export_download(args.job, args.output))
    elif cmd == "status":
        state = c.state()
        history = c.history(limit=1)
        snapshot = isinstance(c.doc, SnapshotDocument)
        emit(dict(workspace={**c.info,"title":state.get("title") or Path(c.info["name"]).stem}, revision=state["revision"], head=history["items"][0] if history["items"] else None, mode="snapshot" if snapshot else "local-core" if c.doc else "api", protected=not bool(c.doc.filename.stat().st_mode & stat.S_IWUSR) if snapshot else True))
    elif cmd in ("list", "search"):
        state = c.state()
        rows = []
        for obj in objects(state):
            if args.space and obj["space"] != args.space:
                continue
            body = obj.pop("body")
            if cmd == "search":
                haystack = (obj.get("title", "") + "\n" + body)
                index = haystack.casefold().find(args.query.casefold())
                if index < 0:
                    continue
                obj["excerpt"] = haystack[max(0, index - 80):index + len(args.query) + 120]
            rows.append(obj)
        emit(dict(revision=state["revision"], items=rows))
    elif cmd == "read":
        state = c.item(args.version) if args.version else c.state()
        emit(read_object(state, args.id, historical=bool(args.version)))
    elif cmd == "edit":
        # Decode the byte stream as JSON (UTF-8/16/32 with optional BOM),
        # independently of the Windows console's legacy text encoding.
        batch = json.loads(sys.stdin.buffer.read()) if args.file == "-" else json.loads(Path(args.file).read_text(encoding="utf-8-sig"))
        operations = batch if isinstance(batch, list) else batch["operations"]
        expected = args.revision or (batch.get("revision") if isinstance(batch, dict) else None)
        if not expected:
            raise ValueError("Edit requires the revision returned by read/list/status; do not guess")
        emit(c.edit(operations, expected, args.message))
    elif cmd == "history":
        emit(c.history(max(0, args.offset), min(200, max(1, args.limit)), args.id))
    elif cmd == "diff" and Path(c.info["path"]).name=="main.tex":
        emit(c.source_diff(args.version,args.other,args.object))
    elif cmd == "diff":
        a, b = c.item(args.version), c.item(args.other) if args.other else c.state()
        if args.object:
            a, b = object_value(a, args.object), object_value(b, args.object)
        else:
            a, b = {k:a[k] for k in ("thesis", "blocks", "trash")}, {k:b[k] for k in ("thesis", "blocks", "trash")}
        text = "".join(difflib.unified_diff(json.dumps(a, ensure_ascii=False, indent=2).splitlines(True), json.dumps(b, ensure_ascii=False, indent=2).splitlines(True), fromfile=args.version, tofile=args.other or "current"))
        emit({"diff": text})
    elif cmd == "tag":
        expected = args.revision
        if not args.version and not expected:
            expected = c.state()["revision"]
        emit({"tag": c.tag(args.version, args.name, args.clear, expected)})
    elif cmd == "restore":
        emit(c.restore(args.version, args.revision, args.object))


if __name__ == "__main__":
    try:
        if len(sys.argv)>1 and sys.argv[1]=='--internal-latex-export':
            from latex_provider import main as latex_main
            raise SystemExit(latex_main(sys.argv[2:]))
        main()
    except Exception as e:
        message = str(e)
        if os.name == "nt" and not sys.stderr.isatty():
            message = message.encode("ascii", "backslashreplace").decode("ascii")
        sys.stderr.buffer.write((message + "\n").encode("utf-8"))
        sys.exit(1)
