from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlparse, unquote, parse_qs
import json, hashlib, mimetypes, uuid, os, threading, re, datetime, base64, traceback, contextlib
from workspace import Package, OBJECT
from document import Document, content, object_value, create_document, EXAMPLE_IMAGE, REF, validate_annotation_locations, path_status, path_key, registered_history_paths
from merge import merge_content, strip_annotation_titles
from local_runtime import user_dir, service_settings, validate_port_settings, bind_server, write_json, runtime_path, ensure_git, check_profile, FROZEN
import secrets, hmac
from document import file_lock
import export_jobs
import bundles
import tables
import time
ROOT=Path(__file__).resolve().parent
DEFAULT_WORKSPACE_DIR=user_dir()/'workspaces'
DATA=Path(os.environ.get('PAPEREDITER_DATA_DIR',str(user_dir()/'data'))).expanduser().resolve()
PACKAGE=None
CONFIG=user_dir()/'settings.json'
RUNTIME=None
STOPPING=False
POST_DRAIN=threading.Condition()
ACTIVE_POSTS=0
WORKSPACE_ERROR=None
LOCK=threading.RLock()
CHANGE_EVENT=threading.Condition()
CHANGE_GENERATION=0
def notify_change():
    global CHANGE_GENERATION
    with CHANGE_EVENT:
        CHANGE_GENERATION+=1
        CHANGE_EVENT.notify_all()
def settings_load():
    return json.loads(CONFIG.read_text(encoding='utf-8')) if CONFIG.is_file() else {}
def settings_save(settings):
    settings.pop('roots',None)
    write_json(CONFIG,settings)
REVIEW_SHORTCUTS={'上一处':{'ctrl':False,'alt':False,'shift':False,'key':'pageup'},'下一处':{'ctrl':False,'alt':False,'shift':False,'key':'pagedown'}}
SHORTCUT_TOOLS={'切换查看/编辑模式','剪切','复制','粘贴','新建批注','添加公式','复制交叉引用','撤销','重做','显示/隐藏工具栏'}|set(REVIEW_SHORTCUTS)
def shortcut_settings(settings):
    values=settings.get('toolShortcuts')
    if isinstance(values,dict):
        values=dict(values)
        if '新建批注/知识块' in values:values.setdefault('新建批注',values.pop('新建批注/知识块'))
        values.pop('插入批注/知识块',None)
        for label,default in REVIEW_SHORTCUTS.items():values.setdefault(label,dict(default))
    return {'shortcuts':values,'revision':None if values is None else sha(json.dumps(values,sort_keys=True))}
def save_shortcuts(payload):
    if not isinstance(payload,dict) or set(payload)!={'revision','shortcuts'}:raise ValueError('Invalid shortcut settings')
    values=payload['shortcuts']
    if not isinstance(values,dict) or set(values)!=SHORTCUT_TOOLS:raise ValueError('Invalid shortcut tools')
    seen=set()
    for label,value in values.items():
        if value is None:continue
        if not isinstance(value,dict) or set(value)!={'ctrl','alt','shift','key'} or any(type(value[k]) is not bool for k in ('ctrl','alt','shift')) or not isinstance(value['key'],str) or not re.fullmatch(r'(?:[a-z0-9=]|pageup|pagedown)',value['key']) or not (value['ctrl'] or value['alt'] or label in REVIEW_SHORTCUTS and value['key'] in ('pageup','pagedown')):raise ValueError('Invalid shortcut')
        combo=(value['ctrl'],value['alt'],value['shift'],value['key'])
        if combo in seen or (combo[:3]==(True,False,False) and combo[3] in ('s','r','w','t','l','n')):raise ValueError('Duplicate or reserved shortcut')
        seen.add(combo)
    with LOCK:
        settings=settings_load();current=shortcut_settings(settings)
        if current['revision']!=payload['revision']:return 409,{'error':'其他设备已修改快捷键，请重新打开设置后再修改。'}
        settings['toolShortcuts']=values;settings_save(settings)
        return 200,shortcut_settings(settings)
def workspace_path(filename):
    if not isinstance(filename,str):raise ValueError('请输入 .json 文件绝对路径')
    filename=filename.strip()
    if len(filename)>1 and filename[0]==filename[-1]=='"':filename=filename[1:-1]
    p=Path(filename)
    if not p.is_absolute() or filename.startswith(('\\\\?\\','\\\\.\\')):raise ValueError('请输入有效的 .json 文件绝对路径')
    return p.resolve()
def workspace_info():
    if PACKAGE is None:return {'id':'directory','name':'示例工作区'}
    return {'id':PACKAGE.id if isinstance(PACKAGE,Document) else sha(str(PACKAGE.filename))[:24],'name':PACKAGE.filename.name,'path':str(PACKAGE.filename),'history':isinstance(PACKAGE,Document)}
def reconcile_file_records(settings):
    # Direct offline CLI relocation may update the history registry before
    # the server sees the new path. Favorites follow the internal record.
    ids=settings.get('recordIds',{})
    if not ids:return False
    paths=registered_history_paths()
    changed=False
    for field in ('recent','favorites','workspace'):
        values=settings.get(field,[] if field!='workspace' else None)
        if values is None:continue
        source=[values] if field=='workspace' else values
        result=[]
        for old in source:
            rid=ids.get(path_key(old))
            new=paths.get(rid,old)
            if new!=old:
                ids[path_key(new)]=rid
                changed=True
            result.append(new)
        settings[field]=result[0] if field=='workspace' else list(dict.fromkeys(result))
    return changed
def workspace_catalog():
    settings=settings_load();files=[]
    if reconcile_file_records(settings):settings_save(settings)
    favorites=settings.get('favorites',[])
    for filename in dict.fromkeys(favorites+settings.get('recent',[])):
        if isinstance(filename,str):
            files.append({'path':filename,'name':Path(filename).name,'active':PACKAGE is not None and path_key(filename)==path_key(PACKAGE.filename),'favorite':filename in favorites,'availability':path_status(filename)})
    return {'files':files,'current':workspace_info(),'error':WORKSPACE_ERROR}
def record_workspace(p,remember=True,activate=True,previous=None,legacy_id=None,rid=None):
    settings=settings_load();filename=str(p);key=path_key(filename)
    reconcile_file_records(settings)
    if previous and path_key(previous)!=key:
        for field in ('recent','favorites'):
            settings[field]=list(dict.fromkeys(filename if path_key(x)==path_key(previous) else x for x in settings.get(field,[]) if isinstance(x,str)))
        if settings.get('workspace') and path_key(settings['workspace'])==path_key(previous):
            settings['workspace']=filename
    if activate:settings['workspace']=filename
    if remember:settings['recent']=[filename]+[x for x in settings.get('recent',[]) if isinstance(x,str) and path_key(x)!=key]
    if rid:
        settings.setdefault('recordIds',{})[key]=rid
        reading=settings.setdefault('reading',{})
        old_key=sha(str(p))[:24]
        if old_key in reading and rid not in reading:reading[rid]=reading[old_key]
    settings_save(settings)
def forget_workspace(filename):
    if not isinstance(filename,str) or not filename:raise ValueError('Invalid recent path')
    settings=settings_load();key=path_key(filename)
    for field in ('recent','favorites'):
        settings[field]=[x for x in settings.get(field,[]) if isinstance(x,str) and path_key(x)!=key]
    settings_save(settings)
    return workspace_catalog()
def favorite_workspace(filename, enabled):
    filename=str(workspace_path(filename))
    settings=settings_load()
    if not any(path_key(x)==path_key(filename) for x in settings.get('recent',[])+settings.get('favorites',[])):
        raise ValueError('Unknown file record')
    values=settings.get('favorites',[])
    values=[x for x in values if path_key(x)!=path_key(filename)]
    if enabled:values.append(filename)
    settings['favorites']=values
    settings_save(settings)
    return workspace_catalog()
def reorder_favorites(paths):
    settings=settings_load();old=settings.get('favorites',[])
    if not isinstance(paths,list) or any(not isinstance(x,str) for x in paths) or sorted(paths)!=sorted(old):
        raise ValueError('Favorites changed; refresh the list')
    settings['favorites']=paths;settings_save(settings)
    return workspace_catalog()
def register_workspace(filename,attach_from=None,new_copy=False):
    candidate=Document(workspace_path(filename),validate_document_state,attach_from,new_copy)
    record_workspace(candidate.filename,activate=False,previous=candidate.previous_path,rid=candidate.id)
    return {'id':candidate.id,'path':str(candidate.filename),'name':candidate.filename.name,'history':True}
def open_workspace(filename,remember=True,attach_from=None,new_copy=False):
    global PACKAGE,WORKSPACE_ERROR
    p=workspace_path(filename)
    candidate=Document(p,validate_document_state,attach_from,new_copy)
    previous,previous_error=PACKAGE,WORKSPACE_ERROR
    try:
        PACKAGE=candidate
        initialize_data();state()
        record_workspace(p,remember,previous=candidate.previous_path,rid=candidate.id)
        WORKSPACE_ERROR=None
    except BaseException:
        PACKAGE,WORKSPACE_ERROR=previous,previous_error
        raise
    return workspace_info()
def example_content():
    # Read the tracked fixture without modifying it. Each new document has
    # its own identity and history at the requested path.
    template=Package(ROOT/'example.json')
    with template.transaction():
        initial={space:[dict(n,body=template.read(n['file']).decode('utf-8').replace('/assets/demo.png','/assets/'+EXAMPLE_IMAGE)) for n in json.loads(template.read(index))] for space,index in [('thesis','outline.json'),('blocks','blocks.json')]}
    start,method=initial['thesis']
    start['title']='示例：正文与对象'
    start['body']=start['body'].replace('Synthetic color swatches','示例图：可复制整图或子图').replace('\n:::\n\n:::table','\n\n![Second swatch](/assets/'+EXAMPLE_IMAGE+' "wb-id:demo-subfig-2")\n:::\n\n:::table')
    method['title']='示例：交叉引用与批注'
    method['body']+='\n\n普通段落，**粗体**、*斜体*，行内公式 $a^2+b^2=c^2$。\n\n章节 [[ref:demo-start]]，公式 [[eqref:demo-eq]]，图 [[ref:demo-fig]]，子图 [[ref:demo-subfig]]，表 [[ref:demo-table]]，文献 [[cite:example2026]]。\n\n[[embed:demo-independent]]\n'
    initial['blocks'].append(dict(id='demo-independent',parent=None,level=1,number='',file='blocks/demo-independent.md',source='',order=2,body='批注：选中标签或浮窗可以复制、剪切和删除。'))
    initial['blocks'].append(dict(id='demo-object',parent=None,level=1,number='',file='blocks/demo-object.md',source='',order=3,body='这是公式对象上的批注。',objectBindings=[{'targetId':'demo-eq','floatOffset':{'x':14,'y':8}}]))
    return initial
def create_workspace(filename,blank=False):
    if isinstance(filename,str) and not filename.strip():
        DEFAULT_WORKSPACE_DIR.mkdir(parents=True,exist_ok=True)
        path=DEFAULT_WORKSPACE_DIR/('Untitled-'+uuid.uuid4().hex+'.json')
    else:
        path=workspace_path(filename)
    return create_document(path,validate_document_state,None if blank else example_content())
def new_workspace(filename,activate=True,blank=False):
    doc=create_workspace(filename,blank)
    if activate:return open_workspace(str(doc.filename))
    record_workspace(doc.filename,activate=False,rid=doc.id)
    return {'id':doc.id,'path':str(doc.filename),'name':doc.filename.name,'history':True}
def reading_position():
    return settings_load().get('reading',{}).get(workspace_info()['id'])
def save_reading(position):
    if not isinstance(position,dict) or position.get('view') not in ('thesis','blocks') or not isinstance(position.get('panes'),list) or not 1<=len(position['panes'])<=2 or len(json.dumps(position))>500000:raise ValueError('Invalid reading position')
    settings=settings_load();settings.setdefault('reading',{})[workspace_info()['id']]=position;settings_save(settings)
def review_state():
    return settings_load().get('reviews',{}).get(workspace_info()['id'],{'version':0,'state':None})
def save_review(payload):
    settings=settings_load();reviews=settings.setdefault('reviews',{});key=workspace_info()['id']
    previous=reviews.get(key,{'version':0,'state':None})
    if payload.get('version')!=previous['version']:
        return 409,previous
    value=payload.get('state')
    if value is not None:
        if not isinstance(value,dict) or not isinstance(value.get('entry'),dict) or not re.fullmatch(r'[0-9a-f]{40,64}',str(value['entry'].get('id',''))) or not isinstance(value.get('units'),dict) or len(json.dumps(value))>4000000:
            raise ValueError('Invalid review state')
        for k,v in value['units'].items():
            if not isinstance(k,str) or not isinstance(v,dict) or v.get('status') not in ('pending','accepted') or not isinstance(v.get('owner'),str) or not isinstance(v.get('signature'),str):
                raise ValueError('Invalid review unit')
    result={'version':previous['version']+1,'state':value};reviews[key]=result;settings_save(settings)
    return 200,result
def package_name(p): return p.relative_to(DATA).as_posix()
def read(p):
    if PACKAGE is not None and p.is_relative_to(DATA):return PACKAGE.read(package_name(p)).decode('utf-8').replace('\r\n','\n').replace('\r','\n')
    return p.read_text(encoding='utf-8')
def exists(p):
    if PACKAGE is not None and p.is_relative_to(DATA):return PACKAGE.exists(package_name(p))
    return p.exists()
def glob_data(p,pattern):
    if PACKAGE is not None:
        from fnmatch import fnmatch
        prefix=package_name(p)+'/'
        return [DATA/name for name in PACKAGE.names(prefix) if '/' not in name[len(prefix):] and fnmatch(name[len(prefix):],pattern)]
    return list(p.glob(pattern))
def workspace_tx(write=False):
    return PACKAGE.transaction(write) if PACKAGE is not None else contextlib.nullcontext()
def load(p): return json.loads(read(p))
def sha(s): return hashlib.sha256(s.encode('utf-8')).hexdigest()
def atomic(p,s):
    if PACKAGE is not None and p.is_relative_to(DATA):
        PACKAGE.write(package_name(p),s.encode('utf-8'));return
    t=p.with_name(p.name+'.'+uuid.uuid4().hex+'.tmp')
    t.write_text(s,encoding='utf-8')
    os.replace(t,p)
def dump(p,o): atomic(p,json.dumps(o,ensure_ascii=False,indent=2)+'\n')
def initialize_data():
    """Initialize a new workspace only; never overwrite an existing one."""
    if isinstance(PACKAGE,Document):return
    required=['outline.json','blocks.json','original_labels.json','import-report.json']
    if PACKAGE is not None:
        if not all(exists(DATA/name) for name in required):raise RuntimeError('Incomplete workspace package')
        return
    if DATA.exists() and any(DATA.iterdir()):
        if not all((DATA/name).is_file() for name in required):
            raise RuntimeError('Incomplete data directory. Restore from backup or use a new empty directory.')
        for name in ['thesis','blocks','assets','original','history']:
            (DATA/name).mkdir(exist_ok=True)
        return
    DATA.mkdir(parents=True,exist_ok=True)
    for name in ['thesis','blocks','assets','original','history']:
        (DATA/name).mkdir(exist_ok=True)
    node={'id':'demo-start','title':'开始写作','parent':None,'level':1,'number':'','file':'thesis/demo-start.md','source':'','order':0}
    atomic(DATA/node['file'],'这是一个通用示例工作区。点击正文直接编辑，也可以通过目录新建章节。\n\n行内公式示例：$E=mc^2$。\n')
    dump(DATA/'outline.json',[node])
    dump(DATA/'blocks.json',[])
    dump(DATA/'original_labels.json',{})
    dump(DATA/'assets.json',{})
    dump(DATA/'import-report.json',{'source':'demo','sections':1,'assets':0,'warnings':[]})
def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds')
def idx(space): return DATA/('outline.json' if space=='thesis' else 'blocks.json')
def path(n,space):
    p=(DATA/n['file']).resolve()
    if p.parent!=(DATA/space).resolve() or p.suffix!='.md':raise ValueError('Invalid path')
    return p
def state():
    if isinstance(PACKAGE,Document):return PACKAGE.state()
    with workspace_tx():
        out={}
        for space in ['thesis','blocks']:
            out[space]=[dict(n,body=read(path(n,space))) for n in load(idx(space))]
        out['trash']=load(DATA/'trash.json') if exists(DATA/'trash.json') else []
        strip_annotation_titles(out)
        out['revision']=sha(json.dumps(out,sort_keys=True,ensure_ascii=False))
        return out
def check(nodes,space):
    if not isinstance(nodes,list) or len(nodes)>4000:raise ValueError('Invalid nodes')
    ids=set();files=set()
    for n in nodes:
        if not re.fullmatch(r'[\w:.-]{1,160}',n.get('id','')) or n['id'] in ids:raise ValueError('Duplicate or invalid ID')
        ids.add(n['id'])
        if space=='thesis' and (not isinstance(n.get('title'),str) or len(n['title'])>500):raise ValueError('Invalid title')
        if not isinstance(n.get('body'),str) or len(n['body'])>3000000:raise ValueError('Invalid body')
        for match in OBJECT.finditer(n['body']):
            if match[1]=='table':
                try:tables.parse(match[4])
                except (KeyError,TypeError,ValueError,OverflowError) as exc:raise ValueError('Invalid structured table: '+match[2]) from exc
        p=path(n,space)
        if p in files:raise ValueError('Duplicate path')
        files.add(p)
    byid={n['id']:n for n in nodes}
    for n in nodes:
        seen={n['id']};par=n.get('parent')
        while par:
            if par not in byid or par in seen:raise ValueError('Invalid parent/cycle')
            seen.add(par);par=byid[par].get('parent')
    return ids
def valid_trash_token(token):
    matches=list(REF.finditer(token))
    return bool(matches) and ''.join(m[0] for m in matches)==token and all(m[1]!='cite' for m in matches)

def validate_document_state(payload):
        active_ids=check(payload['thesis'],'thesis');block_ids=check(payload['blocks'],'blocks')
        if active_ids&block_ids:raise ValueError('Duplicate cross-space ID')
        trash=payload.get('trash',[])
        if not isinstance(trash,list) or len(trash)>4000:raise ValueError('Invalid trash')
        seen=active_ids|block_ids;entry_ids=set()
        for entry in trash:
            if not isinstance(entry,dict) or not isinstance(entry.get('id'),str) or entry['id'] in entry_ids or not isinstance(entry.get('deletedAt'),str):raise ValueError('Invalid trash entry')
            entry_ids.add(entry['id'])
            nodes=entry.get('nodes')
            if not isinstance(nodes,list) or not nodes:raise ValueError('Invalid trash nodes')
            ids={n['id'] for n in nodes}
            if seen&check([dict(n,parent=n.get('parent') if n.get('parent') in ids else None) for n in nodes],'blocks'):raise ValueError('Duplicate trash node')
            seen|=ids
            anchors=entry.get('anchors')
            if not isinstance(anchors,list) or any(not isinstance(a,dict) or not all(isinstance(a.get(k),str) for k in ('owner','left','right','token')) or type(a.get('at')) is not int or a['at']<len(a['left']) or not valid_trash_token(a['token']) for a in anchors):raise ValueError('Invalid trash anchors')
            bindings=entry.get('bindings',[])
            if not isinstance(bindings,list) or any(not isinstance(b,dict) or not isinstance(b.get('owner'),str) or b.get('field') not in ('annotation','objectBindings','freePlacements') or not isinstance(b.get('values'),list) or not b['values'] or any(not isinstance(v,dict) for v in b['values']) or (b['field']=='annotation' and len(b['values'])!=1) for b in bindings):raise ValueError('Invalid trash bindings')

def save(payload):
    with LOCK:
        if isinstance(PACKAGE,Document):return PACKAGE.save(payload,message='审阅：拒绝修改' if payload.get('reviewAction')=='reject' else 'Automatic save',source='review' if payload.get('reviewAction')=='reject' else 'editor')
        return save_legacy(payload)

def save_legacy(payload):
    with LOCK,workspace_tx(True):
        old=state()
        if old['revision']!=payload.get('revision'):
            return 409,{'error':'其他网页或 Agent 已修改文件。请复制当前草稿，刷新后合并。'}
        trash=payload.get('trash',old['trash'])
        strip_annotation_titles({**payload,'trash':trash})
        validate_document_state({**payload,'trash':trash})
        validate_annotation_locations(payload)
        for space in ['thesis','blocks']:
            prior={n['id']:n for n in old[space]}
            for n in payload[space]:
                prev=prior.get(n['id'])
                if prev and prev['file']!=n['file']:raise ValueError('Existing path cannot change')
                if not prev and exists(path(n,space)):
                    # Allow restoring previously removed node from history, but never overwrite unrelated ID.
                    from_trash=space=='blocks' and any(x['id']==n['id'] and x['file']==n['file'] for e in old['trash'] for x in e['nodes'])
                    if not from_trash and not any(any(x['id']==n['id'] and x['file']==n['file'] for x in load(h)[space]) for h in glob_data(DATA/'history','*.json')):
                        raise ValueError('Existing file conflict')
        if all(old[s]==payload[s] for s in ['thesis','blocks']) and old['trash']==trash:return 200,{'revision':old['revision']}
        stamp=now().replace(':','-')+'-'+uuid.uuid4().hex[:8]
        dump(DATA/'history'/(stamp+'.json'),old)
        for space in ['thesis','blocks']:
            prior={n['id']:n for n in old[space]}
            for i,n in enumerate(payload[space]):
                n['order']=i
                if n['id'] not in prior or prior[n['id']]['body']!=n['body']:atomic(path(n,space),n['body'])
            dump(idx(space),[{k:v for k,v in n.items() if k!='body'} for n in payload[space]])
        if old['trash']!=trash:dump(DATA/'trash.json',trash)
        return 200,{'revision':state()['revision']}
class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    def log_message(self,fmt,*args):print(now(),fmt%args,flush=True)
    def respond(self,code,data,ct='application/json; charset=utf-8',etag=None):
        if not isinstance(data,bytes):data=json.dumps(data,ensure_ascii=False).encode('utf-8')
        self.send_response(code);self.send_header('Content-Type',ct)
        if code!=304:self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','private, no-cache' if etag else 'no-store');self.send_header('X-Content-Type-Options','nosniff')
        if etag:self.send_header('ETag',etag)
        self.send_header('Connection','close');self.close_connection=True
        self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers();self.wfile.write(data)
    def image_response(self,data,name):
        etag='"'+hashlib.sha256(data).hexdigest()+'"'
        if self.headers.get('If-None-Match')==etag:return self.respond(304,b'',etag=etag)
        return self.respond(200,data,mimetypes.guess_type(name)[0] or 'application/octet-stream',etag=etag)
    def export_download(self,result):
        if not result:return self.respond(404,{'error':'Export file unavailable'})
        path,name=result
        with path.open('rb') as f:
            size=os.fstat(f.fileno()).st_size
            start,end=0,size-1
            requested=self.headers.get('Range') if self.command in ('GET','HEAD') else None
            # Immutable job results support native browser resume and partial reads.
            if requested:
                m=re.fullmatch(r'bytes=(\d{0,20})-(\d{0,20})',requested)
                valid=bool(m and (m[1] or m[2]))
                if valid:
                    if m[1]:start=int(m[1]);end=min(size-1,int(m[2])) if m[2] else size-1
                    else:start=max(0,size-int(m[2]));end=size-1
                    valid=0<=start<=end<size
                if not valid:
                    self.send_response(416);self.send_header('Content-Range',f'bytes */{size}');self.send_header('Content-Length','0');self.send_header('Cache-Control','no-store');self.send_header('Connection','close');self.close_connection=True;self.end_headers();return
            length=end-start+1
            self.send_response(206 if requested else 200)
            self.send_header('Content-Type','application/pdf' if path.suffix=='.pdf' else 'application/zip')
            self.send_header('Content-Length',str(length))
            from urllib.parse import quote
            fallback=re.sub(r'[^A-Za-z0-9_.-]', '_', name)
            self.send_header('Content-Disposition',f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(name)}")
            self.send_header('Accept-Ranges','bytes')
            if requested:self.send_header('Content-Range',f'bytes {start}-{end}/{size}')
            self.send_header('Cache-Control','private, no-store, no-transform');self.send_header('X-Content-Type-Options','nosniff')
            self.send_header('X-Accel-Buffering','no')
            self.send_header('Connection','close');self.close_connection=True;self.end_headers();self.wfile.flush()
            if self.command=='HEAD':return
            f.seek(start)
            while length:
                chunk=f.read(min(length,1024*1024))
                if not chunk:break
                self.wfile.write(chunk);length-=len(chunk)
    def events(self):
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream; charset=utf-8')
        self.send_header('Cache-Control','no-cache, no-transform')
        self.send_header('X-Accel-Buffering','no')
        self.send_header('Connection','close');self.close_connection=True
        self.end_headers()
        try:
            with CHANGE_EVENT: generation=CHANGE_GENERATION
            self.wfile.write(b'retry: 1000\nevent: change\ndata: ready\n\n');self.wfile.flush()
            while True:
                with CHANGE_EVENT:
                    changed=CHANGE_EVENT.wait_for(lambda:CHANGE_GENERATION!=generation,timeout=15)
                    generation=CHANGE_GENERATION
                self.wfile.write(b'event: change\ndata: update\n\n' if changed else b': heartbeat\n\n');self.wfile.flush()
        except (OSError,ConnectionError):pass
    def file(self,p,root):
        p=p.resolve()
        if not p.is_relative_to(root.resolve()) or not p.is_file():return self.respond(404,{'error':'Not found'})
        ct=mimetypes.guess_type(str(p))[0] or 'application/octet-stream'
        if p.suffix=='.js':ct='text/javascript'
        self.respond(200,p.read_bytes(),ct)
    def is_admin(self):
        return bool(RUNTIME and self.headers.get('Host')==f"127.0.0.1:{RUNTIME['port']}" and re.fullmatch(r'[a-f0-9]{64}',self.headers.get('X-PaperEditer-Admin','')) and hmac.compare_digest(self.headers['X-PaperEditer-Admin'],RUNTIME['token']))
    def do_GET(self):
        try:
            u=urlparse(self.path);p=unquote(u.path)
            if p=='/api/runtime/identity':
                nonce=parse_qs(u.query).get('nonce',[''])[0]
                if not RUNTIME or not re.fullmatch(r'[a-f0-9]{64}',nonce):return self.respond(404,{'error':'Not found'})
                proof=hmac.new(RUNTIME['token'].encode(),nonce.encode(),hashlib.sha256).hexdigest()
                return self.respond(200,{'instance':RUNTIME['instance'],'proof':proof})
            if STOPPING and p.startswith('/api/'):
                return self.respond(503,{'error':'Service is stopping'})
            if p=='/api/settings/service':
                if not self.is_admin():return self.respond(403,{'error':'Open local launcher for service settings'})
                with LOCK:return self.respond(200,{'service':service_settings(settings_load()),'port':RUNTIME['port'],'dataDir':str(user_dir()),'buildType':RUNTIME.get('buildType','source')})
            if p=='/api/events':return self.events()
            if p=='/api/exports':
                with LOCK:
                    info=workspace_info()
                    if parse_qs(u.query).get('workspace')!=[info['id']]:return self.respond(409,{'error':'工作区已切换'})
                    doc=str(PACKAGE.filename) if isinstance(PACKAGE,Document) else None
                    return self.respond(200,export_jobs.listing(info['id'],doc))
            if p.startswith('/api/exports/download/'):
                with LOCK:
                    info=workspace_info()
                    if parse_qs(u.query).get('workspace')!=[info['id']]:return self.respond(409,{'error':'工作区已切换'})
                    result=export_jobs.download(p.rsplit('/',1)[-1],info['id'])
                return self.export_download(result)
            if p=='/api/workspaces':
                with LOCK:return self.respond(200,workspace_catalog())
            if p=='/api/shortcuts':
                with LOCK:return self.respond(200,shortcut_settings(settings_load()))
            if p=='/api/state':
                with LOCK,workspace_tx():
                    if WORKSPACE_ERROR:return self.respond(409,{'error':WORKSPACE_ERROR})
                    s=state();q=parse_qs(u.query)
                    if q.get('since')==[s['revision']] and q.get('workspace')==[workspace_info()['id']]:
                        return self.respond(200,{'unchanged':True,'revision':s['revision'],'workspace':workspace_info(),'reviewState':review_state()})
                    if isinstance(PACKAGE,Document):
                        s['originalLabels']=PACKAGE.local.doc['originalLabels'];s['importReport']=PACKAGE.local.doc['importReport']
                    else:
                        s['originalLabels']=load(DATA/'original_labels.json');s['importReport']=load(DATA/'import-report.json')
                    s['workspace']=workspace_info()
                    s['readingPosition']=reading_position()
                    s['reviewState']=review_state()
                    if q.get('bootstrap')==['1']:
                        doc=str(PACKAGE.filename) if isinstance(PACKAGE,Document) else None
                        try:s['exports']=export_jobs.listing(s['workspace']['id'],doc)
                        except (OSError,ValueError,KeyError,TypeError) as e:
                            s['exports']={'enabled':False,'bundleEnabled':bool(doc),'jobs':[],'error':str(e)}
                return self.respond(200,s)
            if p=='/api/history':
                with LOCK:
                    if isinstance(PACKAGE,Document):
                        q=parse_qs(u.query)
                        if q.get('workspace')!=[workspace_info()['id']]:return self.respond(409,{'error':'工作区已切换'})
                        return self.respond(200,PACKAGE.history_list(max(0,int(q.get('offset',['0'])[0])),min(200,max(1,int(q.get('limit',['100'])[0]))),q.get('object',[None])[0]))
                    return self.respond(200,[f.stem for f in sorted(glob_data(DATA/'history','*.json'),reverse=True)][:150])
            if p=='/api/history/item':
                key=parse_qs(u.query).get('id',[''])[0]
                if not re.fullmatch(r'[\w.+-]+',key):raise ValueError('Invalid history ID')
                with LOCK:
                    if isinstance(PACKAGE,Document):
                        if parse_qs(u.query).get('workspace')!=[workspace_info()['id']]:return self.respond(409,{'error':'工作区已切换'})
                        return self.respond(200,PACKAGE.history_item(key))
                    return self.respond(200,load(DATA/'history'/(key+'.json')))
            if p.startswith('/assets/'):
                with LOCK:
                    if PACKAGE is not None:
                        name=p[len('/assets/'):]
                        if isinstance(PACKAGE,Document):
                            if not re.fullmatch(r'[\w.-]+',name):return self.respond(404,{'error':'Not found'})
                            try:data=PACKAGE.asset(name)
                            except FileNotFoundError:return self.respond(404,{'error':'Not found'})
                        else:
                            if not re.fullmatch(r'[\w.-]+',name) or not PACKAGE.exists('assets/'+name):return self.respond(404,{'error':'Not found'})
                            data=PACKAGE.read('assets/'+name)
                    else:
                        name=p[len('/assets/'):];target=(DATA/'assets'/name).resolve()
                        if not target.is_relative_to((DATA/'assets').resolve()) or not target.is_file():return self.respond(404,{'error':'Not found'})
                        data=target.read_bytes()
                return self.image_response(data,name)
            if p.startswith('/vendor/'):return self.file(ROOT/'node_modules'/p[len('/vendor/'):],ROOT/'node_modules')
            if p=='/workbench.js':
                return self.respond(200,('\n;\n'.join(read(ROOT/name) for name in ('app.js','visual.js','table.js','review.js'))).encode('utf-8'),'text/javascript; charset=utf-8')
            if p=='/manifest.webmanifest':return self.respond(200,(ROOT/'manifest.webmanifest').read_bytes(),'application/manifest+json')
            if p in ['/','/index.html','/app.js','/visual.js','/style.css','/visual.css','/app-icon-192.png','/app-icon-512.png']:return self.file(ROOT/('index.html' if p=='/' else p[1:]),ROOT)
            return self.respond(404,{'error':'Not found'})
        except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):pass
        except TimeoutError as e:self.respond(503,{'error':str(e)})
        except Exception as e: traceback.print_exc();self.respond(500,{'error':str(e)})
    def do_HEAD(self):
        if urlparse(self.path).path.startswith('/api/exports/download/'):
            return self.do_GET()
        self.send_response(405);self.send_header('Content-Length','0');self.end_headers()
    def upload_image(self,data,staged=False):
        if len(data)>20*1024*1024:raise ValueError('Image too large')
        import io
        from PIL import Image
        with Image.open(io.BytesIO(data)) as img:
            if img.width*img.height>50000000:raise ValueError('Image too large')
            img.load();kind=img.format
            if kind not in ['PNG','JPEG','WEBP','GIF']:raise ValueError('Unsupported image type')
        ext={'PNG':'png','JPEG':'jpg','WEBP':'webp','GIF':'gif'}[kind]
        name=hashlib.sha256(data).hexdigest()[:24]+'.'+ext
        with LOCK,workspace_tx(True):
            if WORKSPACE_ERROR or (PACKAGE is not None and self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']):return self.respond(409,{'error':'Workspace changed'})
            target=DATA/'assets'/name
            if isinstance(PACKAGE,Document):
                if staged:PACKAGE.stage_upload(name,data)
                else:PACKAGE.upload(name,data);notify_change()
            elif not exists(target):
                if PACKAGE is not None:PACKAGE.write(package_name(target),data)
                else:
                    temp=target.with_suffix('.tmp');temp.write_bytes(data);os.replace(temp,target)
        return self.respond(200,{'url':'/assets/'+name})
    def do_POST(self):
        global ACTIVE_POSTS
        if self.path=='/api/settings/stop':return self.dispatch_post()
        with POST_DRAIN:
            stopping=STOPPING
            if not stopping:ACTIVE_POSTS+=1
        if stopping:
            # Closing a TCP socket with unread request bytes can reset the
            # connection before the client receives the 503 (notably on Windows).
            # Consume a bounded body outside the drain lock; never execute it.
            try:
                remaining=int(self.headers.get('Content-Length',0))
                if 0<remaining<=32*1024*1024:
                    self.connection.settimeout(2)
                    while remaining:
                        chunk=self.rfile.read(min(remaining,65536))
                        if not chunk:break
                        remaining-=len(chunk)
                return self.respond(503,{'error':'Service is stopping'})
            except (OSError,ValueError):return
        try:
            self.dispatch_post()
        finally:
            with POST_DRAIN:
                ACTIVE_POSTS-=1
                POST_DRAIN.notify_all()
    def dispatch_post(self):
        global STOPPING
        try:
            if self.headers.get('Origin'):
                origin=urlparse(self.headers['Origin'])
                if origin.netloc.lower()!=self.headers.get('Host','').lower():return self.respond(403,{'error':'Origin mismatch'})
            n=int(self.headers.get('Content-Length',0))
            ct=self.headers.get('Content-Type','').split(';')[0]
            if self.path=='/api/upload' and ct=='application/octet-stream':
                if not 0<n<=20*1024*1024:return self.respond(413,{'error':'Invalid request size'})
                return self.upload_image(self.rfile.read(n),staged=True)
            if self.path=='/api/bundle/upload' and ct=='application/octet-stream':
                if not 0<n<=bundles.MAX_BYTES:return self.respond(413,{'error':'Invalid bundle size'})
                with LOCK:
                    info=workspace_info()
                    scoped=self.headers.get('X-PaperEditer-Document-Path')
                    if scoped:
                        p=workspace_path(unquote(scoped))
                        owner=PACKAGE if isinstance(PACKAGE,Document) and path_key(p)==path_key(PACKAGE.filename) else Document(p,validate_document_state)
                        if self.headers.get('X-PaperEditer-Workspace')!=owner.id:
                            return self.respond(409,{'error':'Document history changed'})
                        info={'id':owner.id}
                    elif not isinstance(PACKAGE,Document) or self.headers.get('X-PaperEditer-Workspace')!=info['id']:
                        return self.respond(409,{'error':'Workspace changed'})
                token=uuid.uuid4().hex
                folder=user_dir()/'bundle-imports'/info['id']
                folder.mkdir(parents=True,exist_ok=True)
                # Unfinished uploads are temporary, including a browser closed
                # before its cancellation request could arrive.
                cutoff=time.time()-7*86400
                for stale in folder.glob('*.zip'):
                    try:
                        if stale.stat().st_mtime<cutoff:stale.unlink()
                    except OSError:pass
                target=folder/(token+'.zip')
                try:
                    with target.open('xb') as f:
                        remaining=n
                        while remaining:
                            data=self.rfile.read(min(remaining,1024*1024))
                            if not data:raise ValueError('Incomplete bundle upload')
                            f.write(data);remaining-=len(data)
                    manifest=bundles.read_bundle(target)
                    return self.respond(200,{'token':token,'exportedAt':manifest.get('exportedAt'),'commit':manifest.get('commit')})
                except Exception:
                    target.unlink(missing_ok=True)
                    raise
            if ct!='application/json':return self.respond(415,{'error':'JSON required'})
            if not 0<n<=32*1024*1024:return self.respond(413,{'error':'Invalid request size'})
            payload=json.loads(self.rfile.read(n))
            if self.path=='/api/bundle/import':
                with LOCK:
                    info=workspace_info()
                    if not isinstance(PACKAGE,Document) or self.headers.get('X-PaperEditer-Workspace')!=info['id']:
                        return self.respond(409,{'error':'Workspace changed'})
                    token=payload.get('token','')
                    if not re.fullmatch(r'[0-9a-f]{32}',token):raise ValueError('Invalid import token')
                    target=user_dir()/'bundle-imports'/info['id']/(token+'.zip')
                    if payload.get('cancel'):
                        target.unlink(missing_ok=True)
                        return self.respond(200,{'cancelled':True})
                    if payload.get('mode')=='new':
                        doc=bundles.open_bundle(target,workspace_path(payload['path']),validate_document_state)
                        result=open_workspace(str(doc.filename))
                        target.unlink(missing_ok=True)
                        notify_change()
                        return self.respond(200,result)
                    code,result=bundles.plan_import(PACKAGE,target,payload.get('mode'),payload.get('base'),payload.get('choices'),payload.get('revision'),payload.get('commit',False))
                    if code==200 and payload.get('commit') and not result['conflicts']:
                        target.unlink(missing_ok=True)
                        if result.get('changed'):notify_change()
                    return self.respond(code,result)
            if self.path=='/api/exports/cancel':
                with LOCK:
                    info=workspace_info()
                    if self.headers.get('X-PaperEditer-Workspace')!=info['id']:return self.respond(409,{'error':'工作区已切换'})
                    job=export_jobs.cancel(payload.get('job'),info['id'])
                return self.respond(200,job) if job else self.respond(404,{'error':'Export job not found'})
            if self.path=='/api/exports':
                with LOCK:
                    info=workspace_info()
                    if WORKSPACE_ERROR or not isinstance(PACKAGE,Document) or self.headers.get('X-PaperEditer-Workspace')!=info['id']:
                        return self.respond(409,{'error':'工作区已切换'})
                    with PACKAGE.transaction() as doc:
                        current=PACKAGE.state()
                        if payload.get('revision')!=current['revision']:return self.respond(409,{'error':'文档版本已变化，请同步后重试'})
                        snapshot={k:doc[k] for k in ('thesis','assets','sources')}
                        snapshot['assetHashes']=doc.get('assetHashes',{})
                        snapshot['revision']=current['revision']
                        if payload.get('format')=='bundle':
                            snapshot={'revision':current['revision'],'document':doc,'commit':PACKAGE.history.head()}
                        job=export_jobs.start(info['id'],str(PACKAGE.filename),snapshot,payload.get('format'),PACKAGE,
                                              template=payload.get('template'),mapping=payload.get('mapping'))
                return self.respond(202,job)
            if self.path=='/api/settings/stop':
                if not self.is_admin():return self.respond(403,{'error':'Local launcher required'})
                with POST_DRAIN:
                    first=not STOPPING
                    STOPPING=True
                    POST_DRAIN.notify_all()
                    POST_DRAIN.wait_for(lambda:ACTIVE_POSTS==0)
                try:
                    self.respond(200,{'ok':True})
                finally:
                    if first:threading.Thread(target=self.server.shutdown,daemon=True).start()
                return
            if self.path=='/api/settings/service':
                if not self.is_admin():return self.respond(403,{'error':'Open local launcher for service settings'})
                with LOCK:
                    values=validate_port_settings(payload);settings=settings_load()
                    previous=service_settings(settings)
                    settings['service']={**previous,**values}
                    if previous['preferredPort']!=values['preferredPort'] or previous['portMode']!=values['portMode']:settings['service']['lastPort']=None
                    settings_save(settings)
                    return self.respond(200,{'service':settings['service'],'port':RUNTIME['port'],'dataDir':str(user_dir()),'buildType':RUNTIME.get('buildType','source')})
            if self.path=='/api/shortcuts':
                code,result=save_shortcuts(payload);return self.respond(code,result)
            if self.path=='/api/workspaces/open':
                with LOCK:
                    result=open_workspace(payload['path'],attach_from=payload.get('attachFrom'),new_copy=payload.get('newCopy',False));notify_change()
                return self.respond(200,result)
            if self.path=='/api/workspaces/new':
                with LOCK:
                    result=new_workspace(payload['path'],activate=not payload.get('background',False),blank=payload.get('blank',False))
                    if not payload.get('background',False):notify_change()
                return self.respond(200,result)
            if self.path=='/api/document':
                # Explicit path CLI operations never depend on the selected UI document.
                with LOCK:
                    path=workspace_path(payload['path'])
                    active=isinstance(PACKAGE,Document) and path_key(path)==path_key(PACKAGE.filename)
                    doc=PACKAGE if active else Document(path,validate_document_state)
                    if not active and path_key(doc.previous_path)!=path_key(path):record_workspace(path,remember=False,activate=False,previous=doc.previous_path,rid=doc.id)
                    if payload.get('id') and payload['id']!=doc.id:
                        return self.respond(409,{'error':'Document history changed; reopen it'})
                    action=payload['action']
                    if action=='state':
                        result=doc.state()
                        result['workspace']={'id':doc.id,'path':str(doc.filename),'name':doc.filename.name,'history':True}
                        return self.respond(200,result)
                    if action=='bundle-import':
                        token=payload.get('token','')
                        if not re.fullmatch(r'[0-9a-f]{32}',token):raise ValueError('Invalid import token')
                        target=user_dir()/'bundle-imports'/doc.id/(token+'.zip')
                        if payload.get('cancel'):
                            target.unlink(missing_ok=True)
                            return self.respond(200,{'cancelled':True})
                        if payload.get('mode')=='new':
                            peer=bundles.open_bundle(target,workspace_path(payload['target']),validate_document_state)
                            record_workspace(peer.filename,activate=False,rid=peer.id)
                            target.unlink(missing_ok=True)
                            return self.respond(200,{'path':str(peer.filename),'revision':peer.state()['revision']})
                        code,result=bundles.plan_import(doc,target,payload.get('mode'),payload.get('base'),payload.get('choices'),payload.get('revision'),payload.get('commit',False))
                        if code==200 and payload.get('commit') and not result['conflicts']:
                            target.unlink(missing_ok=True)
                            if active and result.get('changed'):notify_change()
                        return self.respond(code,result)
                    if action=='export-list':return self.respond(200,export_jobs.listing(doc.id,str(doc.filename)))
                    if action=='export-status':
                        job=export_jobs.status(payload.get('job'),doc.id)
                        return self.respond(200,job) if job else self.respond(404,{'error':'Export job not found'})
                    if action=='export-cancel':
                        job=export_jobs.cancel(payload.get('job'),doc.id)
                        return self.respond(200,job) if job else self.respond(404,{'error':'Export job not found'})
                    if action=='export-start':
                        with doc.transaction() as saved:
                            current=doc.state()
                            if payload.get('revision')!=current['revision']:return self.respond(409,{'error':'Document revision changed'})
                            snapshot={k:saved[k] for k in ('thesis','assets','sources')}
                            snapshot['assetHashes']=saved.get('assetHashes',{})
                            snapshot['revision']=current['revision']
                            if payload.get('format')=='bundle':
                                snapshot={'revision':current['revision'],'document':saved,'commit':doc.history.head()}
                            job=export_jobs.start(doc.id,str(doc.filename),snapshot,payload.get('format'),doc,
                                                  template=payload.get('template'),mapping=payload.get('mapping'))
                        return self.respond(202,job)
                    if action=='export-download':
                        result=export_jobs.download(payload.get('job'),doc.id)
                        # Stream outside the workspace lock below.
                        if not result:return self.respond(404,{'error':'Export file unavailable'})
                    elif action=='history':return self.respond(200,doc.history_list(payload.get('offset',0),payload.get('limit',100),payload.get('object')))
                    elif action=='item':return self.respond(200,doc.history_item(payload['version']))
                    elif action=='tag':return self.respond(200,{'tag':doc.tag(payload.get('version'),payload.get('name'),payload.get('clear',False),payload.get('revision'))})
                    elif action in ('edit','restore'):
                        if action=='edit':code,result=doc.edit(payload['operations'],payload['revision'],payload.get('message'))
                        else:code,result=doc.restore(payload['version'],payload['revision'],payload.get('object'))
                        if active and code==200 and result.get('revision')!=payload.get('revision'):notify_change()
                        return self.respond(code,result)
                    else:raise ValueError('Unknown document action')
                return self.export_download(result)
            if self.path=='/api/workspaces/register':
                with LOCK:return self.respond(200,register_workspace(payload['path']))
            if self.path=='/api/workspaces/favorite':
                with LOCK:return self.respond(200,favorite_workspace(payload['path'],payload['favorite']))
            if self.path=='/api/workspaces/reorder':
                with LOCK:return self.respond(200,reorder_favorites(payload['paths']))
            if self.path=='/api/workspaces/forget':
                with LOCK:return self.respond(200,forget_workspace(payload['path']))
            if self.path=='/api/reading':
                with LOCK:
                    if WORKSPACE_ERROR or self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']:return self.respond(409,{'error':'工作区已切换，请刷新。'})
                    save_reading(payload);return self.respond(200,{'ok':True})
            if self.path=='/api/review':
                with LOCK:
                    if WORKSPACE_ERROR or not isinstance(PACKAGE,Document) or self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']:return self.respond(409,{'error':'工作区已切换，请刷新。'})
                    code,result=save_review(payload)
                    if code==200:notify_change()
                    return self.respond(code,result)
            if self.path=='/api/save':
                with LOCK:
                    if WORKSPACE_ERROR or (PACKAGE is not None and self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']):return self.respond(409,{'error':'工作区已切换，请先保存草稿并刷新。'})
                    code,result=save(payload)
                    if code==200 and result.get('revision')!=payload.get('revision'):notify_change()
                return self.respond(code,result)
            if self.path in ('/api/history/tag','/api/history/restore','/api/cli/edit','/api/merge'):
                with LOCK:
                    if not isinstance(PACKAGE,Document) or WORKSPACE_ERROR or self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']:return self.respond(409,{'error':'工作区已切换或不支持历史'})
                    if self.path=='/api/merge':
                        for key in ('base','local','remote'):validate_document_state(payload[key])
                        return self.respond(200,merge_content(payload['base'],payload['local'],payload['remote'],payload.get('choices')))
                    if self.path=='/api/history/tag':
                        return self.respond(200,{'tag':PACKAGE.tag(payload.get('id'),payload.get('name'),payload.get('clear',False),payload.get('revision'))})
                    if self.path=='/api/history/restore':
                        code,result=PACKAGE.restore(payload['id'],payload['revision'],payload.get('object'))
                    else:code,result=PACKAGE.edit(payload['operations'],payload['revision'],payload.get('message'))
                    if code==200 and result.get('revision')!=payload.get('revision'):notify_change()
                return self.respond(code,result)
            if self.path=='/api/upload':
                return self.upload_image(base64.b64decode(payload['data'],validate=True))
            return self.respond(404,{'error':'Not found'})
        except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):pass
        except TimeoutError as e:self.respond(503,{'error':str(e)})
        except Exception as e:traceback.print_exc();self.respond(400,{'error':str(e)})
class WorkbenchServer(ThreadingHTTPServer):
    request_queue_size=128
    daemon_threads=True

def scan_workspaces():
    # Do not depend on an open browser. Observe the active document while the
    # service runs; failures are logged without overwriting invalid content.
    previous_error=None
    while not STOPPING:
        try:
            with LOCK:
                if STOPPING:return
                if isinstance(PACKAGE,Document):
                    before=PACKAGE._known_head;PACKAGE.scan(lock_timeout=0)
                    if PACKAGE._known_head!=before:notify_change()
            previous_error=None
        except TimeoutError:
            pass
        except Exception as e:
            if str(e)!=previous_error:
                previous_error=str(e);print('Document scan:',previous_error,flush=True)
        threading.Event().wait(2)

def run_service():
    global PACKAGE,WORKSPACE_ERROR,RUNTIME,STOPPING
    STOPPING=False
    check_profile()
    ensure_git()
    directory=user_dir()
    directory.mkdir(parents=True,exist_ok=True,mode=0o700)
    with file_lock(directory/'service.lock',timeout=.1):
        settings=settings_load()
        http=bind_server(lambda address:WorkbenchServer(address,Handler),settings,os.environ.get('PAPEREDITER_PORT'))
        try:
            port=http.server_address[1]
            RUNTIME={'pid':os.getpid(),'port':port,'host':'127.0.0.1','instance':secrets.token_hex(16),'token':secrets.token_hex(32),'buildType':'release' if FROZEN else 'source'}
            settings['service']={**service_settings(settings),'lastPort':port}
            settings_save(settings)
            settings=settings_load()
            if reconcile_file_records(settings):settings_save(settings)
            filename=os.environ.get('PAPEREDITER_WORKSPACE')
            if not filename:filename=settings.get('workspace')
            if filename:
                try:
                    open_workspace(filename,remember=filename!=settings.get('workspace'))
                except Exception:
                    PACKAGE=None;WORKSPACE_ERROR='上次打开的工作区无法读取，请重新选择文件。'
            elif 'PAPEREDITER_DATA_DIR' in os.environ:initialize_data()
            else:WORKSPACE_ERROR='尚未打开文档，请输入服务器上的 .json 文件路径。'
            write_json(runtime_path(),RUNTIME)
            print(f'PaperEditer 127.0.0.1:{port}',flush=True)
            threading.Thread(target=scan_workspaces,daemon=True).start()
            http.serve_forever()
        finally:
            http.server_close()
            with LOCK:
                runtime_path().unlink(missing_ok=True)
                RUNTIME=None

if __name__=='__main__':
    run_service()
