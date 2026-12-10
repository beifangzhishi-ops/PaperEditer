from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlparse, unquote, parse_qs
import json, hashlib, mimetypes, uuid, os, threading, re, datetime, base64, traceback, contextlib, stat
from workspace import Package, OBJECT
from document import Document, content, object_value, create_document, EXAMPLE_IMAGE, REF, validate_annotation_locations, path_status, path_key, registered_history_paths
from merge import merge_content, strip_annotation_titles
from local_runtime import user_dir, service_settings, validate_port_settings, bind_server, write_json, runtime_path, ensure_git, check_profile, prepare_profile, FROZEN
import secrets, hmac, socket, gzip
from document import file_lock, COPY_ASSET, IMAGE_TYPES, OPEN_TIMING, open_mark
import export_jobs
import bundles
import tables
import time
import collaboration
import collab_branches
import contextvars
from concurrent.futures import ThreadPoolExecutor
from http.cookies import SimpleCookie
ROOT=Path(__file__).resolve().parent
VENDOR_ROOT=Path(os.environ.get('PAPEREDITER_VENDOR_DIR',str(ROOT/'node_modules'))).resolve()
WORKBENCH_SOURCES=tuple(ROOT/name for name in ('app.js','visual.js','table.js','review.js'))
_STATIC_CACHE={}
_STATIC_LOCK=threading.RLock()

def static_bytes(paths):
    with _STATIC_LOCK:
        stamp=tuple((s.st_mtime_ns,s.st_size,s.st_ino) for s in (p.stat() for p in paths))
        cached=_STATIC_CACHE.get(paths)
        if cached is None or cached[0]!=stamp:
            data=b'\n;\n'.join(p.read_bytes() for p in paths)
            cached=(stamp,data,'"'+hashlib.sha256(data).hexdigest()+'"')
            _STATIC_CACHE[paths]=cached
        return cached[1],cached[2]

def versioned_html():
    # Only public static code and styles are versioned. Session / document
    # responses are never cached. Public mounting happens after this rewrite.
    def version(match):
        path=match.group(1).decode('ascii')
        if path=='/workbench.js':sources=WORKBENCH_SOURCES
        elif path.startswith('/vendor/'):sources=(VENDOR_ROOT/path[len('/vendor/'):],)
        elif path in ('/style.css','/visual.css'):sources=(ROOT/path[1:],)
        else:return match.group(0)
        try:_,etag=static_bytes(sources)
        except OSError:return match.group(0)
        return match.group(1)+b'?v='+etag.strip('"').encode('ascii')+b'"'
    return re.sub(rb'(/(?:vendor/[^"?]+|workbench\.js|style\.css|visual\.css))(?:\?[^"]*)?"',version,(ROOT/'index.html').read_bytes())

NATIVE_LOCAL_ONLY=os.environ.get('PAPEREDITER_NATIVE_LOCAL_ONLY')=='1'
DEFAULT_WORKSPACE_DIR=user_dir()/'workspaces'
DATA=Path(os.environ.get('PAPEREDITER_DATA_DIR',str(user_dir()/'data'))).expanduser().resolve()
PACKAGE=None
CONFIG=user_dir()/'settings.json'
RUNTIME=None
STOPPING=False
SERVICE_EXIT=threading.Event()
STOP_LOCK=threading.Lock()
POST_DRAIN=threading.Condition()
ACTIVE_POSTS=0
WORKSPACE_ERROR=None
LOCK=threading.RLock()
CHANGE_EVENT=threading.Condition()
CHANGE_GENERATION=0
PUBLIC_DOC=contextvars.ContextVar("public_document",default=None)
PUBLIC_HTTP=None
PUBLIC_MANAGER=None
PUBLIC_DOCS={}
ACCOUNT_DOCS={}
ACCOUNT_SYNC_WAKE=threading.Condition()
ACCOUNT_SYNC_PENDING=set()
ACCOUNT_SYNC_ACTIVE=set()
ACCOUNT_SYNC_GENERATION=0
ACCOUNT_SYNC_EVENTS={}
NATIVE_JOBS_WAKE=threading.Event()
NATIVE_JOBS_LOCK=threading.Condition()
NATIVE_JOBS_ACTIVE=set()

def request_account_sync(ident):
    global ACCOUNT_SYNC_GENERATION
    with ACCOUNT_SYNC_WAKE:
        ACCOUNT_SYNC_PENDING.add(ident)
        ACCOUNT_SYNC_GENERATION+=1
        ACCOUNT_SYNC_EVENTS[ident]=ACCOUNT_SYNC_GENERATION
        ACCOUNT_SYNC_WAKE.notify_all()


def account_sync_events(cursor):
    if type(cursor) is not int or not 0<=cursor<=2**63-1:raise ValueError("Invalid event cursor")
    with ACCOUNT_SYNC_WAKE:
        if cursor==ACCOUNT_SYNC_GENERATION:
            ACCOUNT_SYNC_WAKE.wait_for(lambda:ACCOUNT_SYNC_GENERATION!=cursor or STOPPING,timeout=5)
        ids=sorted(i for i,g in ACCOUNT_SYNC_EVENTS.items() if g>cursor or cursor>ACCOUNT_SYNC_GENERATION)
        return {"cursor":ACCOUNT_SYNC_GENERATION,"documents":ids}


def resident_documents():
    return list({id(d):d for d in [*PUBLIC_DOCS.values(),*ACCOUNT_DOCS.values(),PACKAGE] if isinstance(d,Document)}.values())
NATIVE_IDLE_SECONDS=30*60
# None is used only by the in-process test listener. The isolated worker
# starts with an empty access set, independent of its replica registrations.
PUBLIC_ACCESS_IDS=None
REQUEST_DOC=contextvars.ContextVar("request_document",default=None)

def touch_resident(doc):
    # All registry and lease changes are serialized by LOCK.
    if doc._native_buffer:
        doc._resident_access=time.monotonic()
        if doc._account_replica and getattr(doc,"_native_job_wake",None) is not NATIVE_JOBS_WAKE:
            doc._native_job_wake=NATIVE_JOBS_WAKE
            NATIVE_JOBS_WAKE.set()

@contextlib.contextmanager
def registered_scope(ident, *, local=True):
    with LOCK:
        open_mark("registry_service_lock_wait")
        doc=registered_document(ident,local=local)
        doc._resident_users=getattr(doc,"_resident_users",0)+1
    try:
        yield doc
    finally:
        with LOCK:
            doc._resident_users-=1
            touch_resident(doc)

@contextlib.contextmanager
def background_resident(doc):
    # A snapshot taken by either worker may predate eviction.
    with LOCK:
        valid=PUBLIC_DOCS.get(doc.id) is doc or PACKAGE is doc or any(value is doc for value in ACCOUNT_DOCS.values())
        if valid:doc._resident_users=getattr(doc,"_resident_users",0)+1
    try:
        yield valid
    finally:
        if valid:
            with LOCK:doc._resident_users-=1

def evict_idle_native(now=None):
    """Drop only clean, unused native instances; never evict active leases."""
    if not NATIVE_LOCAL_ONLY:return []
    now=time.monotonic() if now is None else now
    evicted=[]
    with LOCK:
        if STOPPING:return evicted
        for ident,doc in list(PUBLIC_DOCS.items()):
            if doc is PACKAGE or not doc._native_buffer or getattr(doc,"_resident_users",0):continue
            if now-getattr(doc,"_resident_access",now)<NATIVE_IDLE_SECONDS:continue
            status=doc.native_status()
            if status["sourcePending"] or status["sourceError"] or status["historyPending"]:continue
            if doc._account_replica and doc._account_sync.get("status")!="synced":continue
            del PUBLIC_DOCS[ident]
            evicted.append(ident)
    return evicted

def request_document_id(handler):
    query=parse_qs(urlparse(handler.path).query)
    return query.get('doc',[None])[0] or handler.headers.get('X-PaperEditer-Document')

@contextlib.contextmanager
def local_document_scope(handler):
    path=urlparse(handler.path).path
    ident=request_document_id(handler)
    local=collaboration.ACTOR.get() is None
    editor=local and (path.startswith('/assets/') or path.startswith('/api/history') or
                       path in ('/api/state','/api/save','/api/review',
                                '/api/annotation-order','/api/upload','/api/merge','/api/native-source-review','/api/native-memory-snapshot'))
    with collab_branches.editor_scope(editor if local else True):
        if not ident or not local or not path.startswith(('/api/','/assets/')):
            yield
            return
        with registered_scope(ident) as doc:
            token=REQUEST_DOC.set(doc)
            try:yield
            finally:REQUEST_DOC.reset(token)


def current_package():
    return PUBLIC_DOC.get() if collaboration.ACTOR.get() is not None else REQUEST_DOC.get() or PACKAGE

def current_error():
    return (None if current_package() is not None else "Choose a registered document") if collaboration.ACTOR.get() is not None else None if REQUEST_DOC.get() is not None else WORKSPACE_ERROR

def personal_settings():
    actor=collaboration.ACTOR.get()
    return collaboration.Accounts().preferences(actor["id"]) if actor else settings_load()

def save_personal_settings(settings):
    actor=collaboration.ACTOR.get()
    if actor:collaboration.Accounts().save_preferences(actor["id"],settings)
    else:settings_save(settings)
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

def collaboration_available():
    if not NATIVE_LOCAL_ONLY:return True
    from native_public import binding
    return binding() is not None


def shared_kind(filename):
    return bool(filename) and (Path(filename).suffix.lower()=='.tex')==NATIVE_LOCAL_ONLY


def public_identity(ident):
    if NATIVE_LOCAL_ONLY:
        from native_public import public_id
        return public_id(ident)
    return ident


def local_identity(ident):
    if NATIVE_LOCAL_ONLY:
        from native_public import local_id
        return local_id(ident)
    return ident


def shared_ids():
    """Private, stable document identities; never stored in document history."""
    if not collaboration_available():return set()
    with LOCK:
        path=CONFIG.with_name('document-sharing.json')
        registry=registered_history_paths()
        if not path.exists():
            write_json(path, [] if NATIVE_LOCAL_ONLY else sorted(i for i,p in registry.items() if shared_kind(p)))
        return {i for i in json.loads(path.read_text(encoding='utf-8')) if shared_kind(registry.get(i))}

def shared_documents():
    with LOCK:
        ids=shared_ids()
        return {i:p for i,p in registered_history_paths().items() if i in ids and shared_kind(p)}

def replica_documents():
    """Once provisioned, keep synchronizing even with public access closed."""
    if not collaboration_available():return {}
    with LOCK:
        path=CONFIG.with_name('document-replicas.json')
        shared=shared_ids()
        ids=set(json.loads(path.read_text(encoding='utf-8'))) if path.exists() else set()
        if not path.exists() or not shared.issubset(ids):
            ids.update(shared)
            write_json(path,sorted(ids))
        return {i:p for i,p in registered_history_paths().items() if i in ids and shared_kind(p)}

def save_sharing(ident, enabled):
    with LOCK:
        ids=shared_ids()
        # Persist the replica registration before changing access, including
        # when closing a document on the first run after upgrading.
        replica_documents()
        if enabled:ids.add(ident)
        else:ids.discard(ident)
        write_json(CONFIG.with_name('document-sharing.json'),sorted(ids))
        replica_documents()

def document_sharing(payload):
    ident=payload['id']
    if ident not in registered_history_paths():raise ValueError('Unknown registered document')
    if not collaboration_available() or not shared_kind(registered_history_paths()[ident]):raise ValueError('Document is local-only in this profile')
    enabled=payload['shared']
    if type(enabled) is not bool:raise ValueError('Invalid sharing state')
    manager=PUBLIC_MANAGER
    if manager is None:raise RuntimeError('Public replica manager unavailable')
    with manager.lock:
        if enabled:
            save_sharing(ident,True)
            manager.publish_document(public_identity(ident))
        elif ident in shared_ids():
            save_sharing(ident,False)
            manager.update_visibility()
        notify_change()
        return {'shared':enabled}
REVIEW_SHORTCUTS={'上一处':{'ctrl':False,'alt':False,'shift':False,'key':'pageup'},'下一处':{'ctrl':False,'alt':False,'shift':False,'key':'pagedown'}}
SHORTCUT_TOOLS={'切换查看/编辑模式','剪切','复制','粘贴','新建批注','添加公式','复制交叉引用','撤销','重做','显示/隐藏工具栏'}|set(REVIEW_SHORTCUTS)
def shortcut_settings(settings):
    values=settings.get('toolShortcuts')
    if isinstance(values,dict):
        values=dict(values)
        if '新建批注/知识块' in values:values.setdefault('新建批注',values.pop('新建批注/知识块'))
        values.pop('插入批注/知识块',None)
        for label,default in REVIEW_SHORTCUTS.items():values.setdefault(label,dict(default))
        values={label:value for label,value in values.items() if label in SHORTCUT_TOOLS}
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
        settings=personal_settings();current=shortcut_settings(settings)
        if current['revision']!=payload['revision']:return 409,{'error':'其他设备已修改快捷键，请重新打开设置后再修改。'}
        settings['toolShortcuts']=values;save_personal_settings(settings)
        return 200,shortcut_settings(settings)
def workspace_path(filename):
    if not isinstance(filename,str):raise ValueError('请输入 PE 项目目录或 main.tex 的绝对路径')
    filename=filename.strip()
    if len(filename)>1 and filename[0]==filename[-1]=='"':filename=filename[1:-1]
    p=Path(filename)
    if not p.is_absolute() or filename.startswith(('\\\\?\\','\\\\.\\')):raise ValueError('请输入有效的 PE 项目绝对路径')
    return (p/"main.tex").resolve() if p.is_dir() and (p/"main.tex").is_file() else p.resolve()
def workspace_name(filename):
    path=Path(filename)
    return path.parent.name if path.name=="main.tex" else path.name

def workspace_kind(filename):
    return {"native":True} if Path(filename).name=="main.tex" else {}

def workspace_info():
    if current_package() is None:return {'id':'directory','name':'示例工作区'}
    metadata=public_star_metadata(current_package().id) if collaboration.ACTOR.get() is not None and isinstance(current_package(),Document) else None
    return {'id':current_package().id if isinstance(current_package(),Document) else sha(str(current_package().filename))[:24],'name':metadata['name'] if metadata else workspace_name(current_package().filename),**workspace_kind(current_package().filename),'path':current_package().id if collaboration.ACTOR.get() is not None else str(current_package().filename),'history':isinstance(current_package(),Document) and not (collaboration.ACTOR.get() or {}).get('guest')}
def reconcile_file_records(settings):
    # External relocation may update the history registry before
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
def catalog_title(filename):
    try:
        if Path(filename).suffix.lower()==".tex":
            from tex_document import ProjectReader
            entry=Path(filename)
            title,_=ProjectReader(entry.parent)._entry(entry.read_text(encoding="utf-8"))
            return entry.parent.name if not title.strip() or title=="PaperEditer" else title
        with open(filename,encoding="utf-8") as f:title=json.load(f).get("title")
        return title if isinstance(title,str) and title.strip() else Path(filename).stem
    except (OSError,ValueError,AttributeError):return workspace_name(filename)

def workspace_catalog():
    settings=settings_load();files=[]
    if reconcile_file_records(settings):settings_save(settings)
    favorites=settings.get('favorites',[])
    sharing=shared_ids()
    for filename in dict.fromkeys(favorites+settings.get('recent',[])):
        if isinstance(filename,str) and (not NATIVE_LOCAL_ONLY or Path(filename).name=="main.tex"):
            ident=settings.get('recordIds',{}).get(path_key(filename))
            files.append({'id':ident,'path':filename,'name':workspace_name(filename),**workspace_kind(filename),'title':catalog_title(filename),'active':current_package() is not None and path_key(filename)==path_key(current_package().filename),'favorite':filename in favorites,'availability':path_status(filename),'shared':ident in sharing})
    return {'files':files,'current':workspace_info(),'error':current_error(),'nativeProfile':NATIVE_LOCAL_ONLY,'lastDocument':available_last_document(settings,files)}

def available_last_document(prefs,files):
    ident=prefs.get('lastDocument')
    return ident if ident and any(f['id']==ident and f['availability']=='present' for f in files) else None

def remember_document(payload):
    if not isinstance(payload,dict) or set(payload)!={'id'} or not isinstance(payload['id'],str):
        raise ValueError('Invalid document ID')
    ident=payload['id'];actor=collaboration.ACTOR.get()
    if actor and actor.get('guest'):raise ValueError('Login required')
    catalog=public_documents() if actor else registered_documents()
    path=catalog.get(ident)
    if not path or (not (actor and public_star_metadata(ident)) and path_status(path)!='present'):raise ValueError('Document unavailable')
    prefs=personal_settings()
    if prefs.get('lastDocument')!=ident:
        prefs['lastDocument']=ident;save_personal_settings(prefs)
    return {'lastDocument':ident}
def record_workspace(p,remember=True,activate=True,previous=None,legacy_id=None,rid=None):
    settings=settings_load();filename=str(p);key=path_key(filename)
    reconcile_file_records(settings)
    if previous and path_key(previous)!=key:
        for field in ('recent','favorites'):
            settings[field]=list(dict.fromkeys(filename if path_key(x)==path_key(previous) else x for x in settings.get(field,[]) if isinstance(x,str)))
        if settings.get('workspace') and path_key(settings['workspace'])==path_key(previous):
            settings['workspace']=filename
    if activate and not NATIVE_LOCAL_ONLY:settings['workspace']=filename
    if NATIVE_LOCAL_ONLY:settings.pop('workspace',None)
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
    p=workspace_path(filename)
    if NATIVE_LOCAL_ONLY and p.name!="main.tex":raise ValueError("Open a PeTeX project directory or main.tex")
    candidate=next((d for d in PUBLIC_DOCS.values() if path_key(d.filename)==path_key(p)),None) if p.suffix.lower()==".tex" and not (attach_from or new_copy) else None
    if candidate is None:
        candidate=open_registered_source(p,attach_from,new_copy)
    record_workspace(candidate.filename,activate=False,previous=candidate.previous_path,rid=candidate.id)
    if candidate._tex is not None:
        candidate.enable_native_buffer()
        PUBLIC_DOCS[candidate.id]=candidate
        touch_resident(candidate)
    if candidate._account_replica:request_account_sync(candidate.id)
    return {'id':candidate.id,'path':str(candidate.filename),'name':workspace_name(candidate.filename),**workspace_kind(candidate.filename),'history':True}
def open_workspace(filename,remember=True,attach_from=None,new_copy=False):
    global PACKAGE,WORKSPACE_ERROR
    p=workspace_path(filename)
    if NATIVE_LOCAL_ONLY and p.name!="main.tex":raise ValueError("Open a PeTeX project directory or main.tex")
    candidate=next((d for d in PUBLIC_DOCS.values() if path_key(d.filename)==path_key(p)),None) if p.suffix.lower()==".tex" and not (attach_from or new_copy) else None
    if candidate is None:candidate=open_registered_source(p,attach_from,new_copy)
    if candidate._tex is not None:
        candidate.enable_native_buffer()
        PUBLIC_DOCS[candidate.id]=candidate
        touch_resident(candidate)
    previous,previous_error=PACKAGE,WORKSPACE_ERROR
    try:
        PACKAGE=candidate
        initialize_data();state()
        record_workspace(p,remember,previous=candidate.previous_path,rid=candidate.id)
        WORKSPACE_ERROR=None
    except BaseException:
        PACKAGE,WORKSPACE_ERROR=previous,previous_error
        raise
    if candidate._account_replica:request_account_sync(candidate.id)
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
def create_workspace(filename,blank=False,template=None):
    if isinstance(filename,str) and not filename.strip():
        if NATIVE_LOCAL_ONLY:raise ValueError('Specify a project directory or main.tex')
        DEFAULT_WORKSPACE_DIR.mkdir(parents=True,exist_ok=True)
        path=DEFAULT_WORKSPACE_DIR/('Untitled-'+uuid.uuid4().hex+'.json')
    else:
        path=workspace_path(filename)
    if NATIVE_LOCAL_ONLY:
        if path.suffix.lower()==".json":raise ValueError("Create a PE-TeX project, not a JSON document")
        if path.name!="main.tex":
            if path.suffix:raise ValueError("Specify a project directory or main.tex")
            path=path/"main.tex"
        return create_document(path,validate_document_state,template=template or "article")
    return create_document(path,validate_document_state,None if blank else example_content(),template=template)
def new_workspace(filename,activate=True,blank=False,template=None):
    doc=create_workspace(filename,blank,template)
    if activate:return open_workspace(str(doc.filename))
    record_workspace(doc.filename,activate=False,rid=doc.id)
    return {'id':doc.id,'path':str(doc.filename),'name':workspace_name(doc.filename),**workspace_kind(doc.filename),'history':True}
def reading_position():
    return personal_settings().get('reading',{}).get(workspace_info()['id'])
def save_reading(position):
    if not isinstance(position,dict) or position.get('view') not in ('thesis','blocks') or not isinstance(position.get('panes'),list) or not 1<=len(position['panes'])<=2 or len(json.dumps(position))>500000:raise ValueError('Invalid reading position')
    settings=personal_settings();settings.setdefault('reading',{})[workspace_info()['id']]=position;save_personal_settings(settings)
def review_state():
    return personal_settings().get('reviews',{}).get(workspace_info()['id'],{'version':0,'state':None})
def save_review(payload):
    settings=personal_settings();reviews=settings.setdefault('reviews',{});key=workspace_info()['id']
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
    result={'version':previous['version']+1,'state':value};reviews[key]=result;save_personal_settings(settings)
    return 200,result
def package_name(p): return p.relative_to(DATA).as_posix()
def read(p):
    if current_package() is not None and p.is_relative_to(DATA):return current_package().read(package_name(p)).decode('utf-8').replace('\r\n','\n').replace('\r','\n')
    return p.read_text(encoding='utf-8')
def exists(p):
    if current_package() is not None and p.is_relative_to(DATA):return current_package().exists(package_name(p))
    return p.exists()
def glob_data(p,pattern):
    if current_package() is not None:
        from fnmatch import fnmatch
        prefix=package_name(p)+'/'
        return [DATA/name for name in current_package().names(prefix) if '/' not in name[len(prefix):] and fnmatch(name[len(prefix):],pattern)]
    return list(p.glob(pattern))
def workspace_tx(write=False):
    return current_package().transaction(write) if current_package() is not None else contextlib.nullcontext()
def load(p): return json.loads(read(p))
def sha(s): return hashlib.sha256(s.encode('utf-8')).hexdigest()
def atomic(p,s):
    if current_package() is not None and p.is_relative_to(DATA):
        current_package().write(package_name(p),s.encode('utf-8'));return
    t=p.with_name(p.name+'.'+uuid.uuid4().hex+'.tmp')
    t.write_text(s,encoding='utf-8')
    os.replace(t,p)
def dump(p,o): atomic(p,json.dumps(o,ensure_ascii=False,indent=2)+'\n')
def initialize_data():
    """Initialize a new workspace only; never overwrite an existing one."""
    if isinstance(current_package(),Document):return
    required=['outline.json','blocks.json','original_labels.json','import-report.json']
    if current_package() is not None:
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

def validate_virtual_paths(names,space):
    """Batch the ordinary virtual names; resolve unusual paths individually."""
    prefix=space+"/"
    leaves=[]
    for name in names:
        if not isinstance(name,str) or not name.startswith(prefix):
            break
        leaf=name[len(prefix):]
        if not re.fullmatch(r"[A-Za-z0-9_.-]+\.md",leaf):
            break
        if leaf.split(".",1)[0].upper() in {"CON","PRN","AUX","NUL",
                *(f"COM{i}" for i in range(10)),*(f"LPT{i}" for i in range(10))}:
            break
        leaves.append(leaf)
    else:
        key=str.casefold if os.name=="nt" else lambda x:x
        wanted={key(n) for n in leaves}
        if len(wanted)!=len(leaves):raise ValueError("Duplicate path")
        folder=(DATA/space).resolve()
        ordinary=True
        try:
            with os.scandir(folder) as entries:
                for item in entries:
                    if key(item.name) not in wanted:continue
                    info=item.stat(follow_symlinks=False)
                    if not stat.S_ISREG(info.st_mode) or getattr(info,"st_file_attributes",0)&stat.FILE_ATTRIBUTE_REPARSE_POINT:
                        ordinary=False
                        break
        except FileNotFoundError:
            pass
        if ordinary:return
    resolved=[path({"file":name},space) for name in names]
    if len(set(resolved))!=len(resolved):raise ValueError("Duplicate path")

def state():
    if isinstance(current_package(),Document):return current_package().state()
    with workspace_tx():
        out={}
        for space in ['thesis','blocks']:
            out[space]=[dict(n,body=read(path(n,space))) for n in load(idx(space))]
        out['trash']=[]
        strip_annotation_titles(out)
        out['revision']=sha(json.dumps(out,sort_keys=True,ensure_ascii=False))
        return out
def check(nodes,space):
    if not isinstance(nodes,list) or len(nodes)>4000:raise ValueError('Invalid nodes')
    ids=set();files=[]
    for n in nodes:
        if not re.fullmatch(r'[\w:.-]{1,160}',n.get('id','')) or n['id'] in ids:raise ValueError('Duplicate or invalid ID')
        ids.add(n['id'])
        if space=='thesis' and (not isinstance(n.get('title'),str) or len(n['title'])>500):raise ValueError('Invalid title')
        if 'deletedAt' in n and (space!='blocks' or not isinstance(n['deletedAt'],str) or not n['deletedAt'] or len(n['deletedAt'])>64):raise ValueError('Invalid annotation deletion timestamp')
        if 'numbered' in n and (space!='thesis' or type(n['numbered']) is not bool):raise ValueError('Invalid section numbering')
        if not isinstance(n.get('body'),str) or len(n['body'])>3000000:raise ValueError('Invalid body')
        for match in OBJECT.finditer(n['body']):
            if match[1]=='table':
                try:tables.parse(match[4])
                except (KeyError,TypeError,ValueError,OverflowError) as exc:raise ValueError('Invalid structured table: '+match[2]) from exc
        files.append(n['file'])
    validate_virtual_paths(files,space)
    byid={n['id']:n for n in nodes}
    for n in nodes:
        seen={n['id']};par=n.get('parent')
        while par:
            if par not in byid or par in seen:raise ValueError('Invalid parent/cycle')
            seen.add(par);par=byid[par].get('parent')
    return ids
def validate_document_state(payload):
        title=payload.get("title")
        if title is not None and (not isinstance(title,str) or not title.strip() or len(title)>1000 or any(c in title for c in "\r\n")):raise ValueError("Invalid document title")
        active_ids=check(payload['thesis'],'thesis');block_ids=check(payload['blocks'],'blocks')
        if active_ids&block_ids:raise ValueError('Duplicate cross-space ID')
        if payload.get('trash',[]) != []:raise ValueError('Legacy recycle-bin writes are no longer supported')

def copied_asset_registration(name):
    match=COPY_ASSET.fullmatch(name)
    if not match or len(name)>512 or Path(name).suffix.lower() not in IMAGE_TYPES:return None
    ident, asset=match.groups()
    # The public worker can only resolve its own registered replica catalog.
    # The private server never opens public JSON or accepts client paths.
    try:
        actor=collaboration.ACTOR.get()
        if actor and public_star_metadata(ident):
            if ident not in public_documents():return None
            source=star_account_document(ident,actor,wait=False)
            if source is None:return None
        else:source=public_document(ident) if actor is not None else registered_document(ident,local=True)
        return source.asset_registration(asset)
    except (ValueError, OSError, TimeoutError):
        return None


def save(payload):
    with LOCK:
        if isinstance(current_package(),Document):return current_package().save(payload,message='审阅：拒绝修改' if payload.get('reviewAction')=='reject' else 'Automatic save',source='review' if payload.get('reviewAction')=='reject' else 'editor',asset_resolver=copied_asset_registration,concurrent=payload.get("collaborationProtocol")==1,defer_history=True)
        return save_legacy(payload)

def save_legacy(payload):
    with LOCK,workspace_tx(True):
        old=state()
        if old['revision']!=payload.get('revision'):
            return 409,{'error':'其他网页或 Agent 已修改文件。请复制当前草稿，刷新后合并。'}
        validate_document_state(payload)
        strip_annotation_titles(payload)
        validate_annotation_locations(payload)
        for space in ['thesis','blocks']:
            prior={n['id']:n for n in old[space]}
            for n in payload[space]:
                prev=prior.get(n['id'])
                if prev and prev['file']!=n['file']:raise ValueError('Existing path cannot change')
                if not prev and exists(path(n,space)):
                    # Allow restoring previously removed node from history, but never overwrite unrelated ID.
                    if not any(any(x['id']==n['id'] and x['file']==n['file'] for x in load(h)[space]) for h in glob_data(DATA/'history','*.json')):
                        raise ValueError('Existing file conflict')
        if all(old[s]==payload[s] for s in ['thesis','blocks']):return 200,{'revision':old['revision']}
        stamp=now().replace(':','-')+'-'+uuid.uuid4().hex[:8]
        dump(DATA/'history'/(stamp+'.json'),old)
        for space in ['thesis','blocks']:
            prior={n['id']:n for n in old[space]}
            for i,n in enumerate(payload[space]):
                n['order']=i
                if n['id'] not in prior or prior[n['id']]['body']!=n['body']:atomic(path(n,space),n['body'])
            dump(idx(space),[{k:v for k,v in n.items() if k!='body'} for n in payload[space]])
        return 200,{'revision':state()['revision']}
class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    def log_message(self,fmt,*args):print(now(),fmt%args,flush=True)
    def respond(self,code,data,ct='application/json; charset=utf-8',etag=None,cache_control=None):
        trace=OPEN_TIMING.get()
        if trace is not None:trace["status"]=code
        open_mark("response_prepare")
        if not isinstance(data,bytes):data=json.dumps(data,ensure_ascii=False).encode('utf-8')
        if trace is not None:trace["bytes"]=len(data)
        open_mark("response_encode")
        compressible=(self.command=="GET" and code==200 and
                      urlparse(self.path).path in ("/api/state","/api/history/item") and
                      ct.startswith("application/json"))
        accepts_gzip=False
        if compressible and len(data)>=32768:
            for encoding in self.headers.get("Accept-Encoding","").split(","):
                name,*params=encoding.lower().split(";")
                if name.strip()!="gzip":continue
                try:accepts_gzip=all(float(p.split("=",1)[1])>0 for p in params if p.strip().startswith("q="))
                except (ValueError,IndexError):accepts_gzip=False
        compressed=gzip.compress(data,compresslevel=1,mtime=0) if accepts_gzip else None
        if compressed is not None and len(compressed)<len(data):data=compressed
        else:compressed=None
        if trace is not None:trace["wire_bytes"]=len(data)
        if accepts_gzip:open_mark("response_compress")
        self.send_response(code);self.send_header('Content-Type',ct)
        if compressible:self.send_header("Vary","Accept-Encoding")
        if compressed is not None:self.send_header("Content-Encoding","gzip")
        if getattr(self,'session_cookie',None):self.send_header('Set-Cookie',self.session_cookie)
        if code!=304:self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control',cache_control or ('private, no-cache' if etag else 'no-store'));self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        if etag:self.send_header('ETag',etag)
        self.send_header('Connection','close');self.close_connection=True
        self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers();self.wfile.write(data)
        open_mark("response_write")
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
                if collaboration.ACTOR.get() is not None and not self.web_account():break
                with CHANGE_EVENT:
                    changed=CHANGE_EVENT.wait_for(lambda:CHANGE_GENERATION!=generation,timeout=15)
                    generation=CHANGE_GENERATION
                self.wfile.write(b'event: change\ndata: update\n\n' if changed else b': heartbeat\n\n');self.wfile.flush()
        except (OSError,ConnectionError):pass
    def static_response(self, data, etag, ct):
        version=parse_qs(urlparse(self.path).query).get('v')
        cache='private, max-age=31536000, immutable' if version==[etag.strip('"')] else 'private, no-cache'
        if self.headers.get('If-None-Match')==etag:
            return self.respond(304,b'',ct,etag=etag,cache_control=cache)
        return self.respond(200,data,ct,etag=etag,cache_control=cache)

    def file(self,p,root):
        p=p.resolve()
        if not p.is_relative_to(root.resolve()) or not p.is_file():return self.respond(404,{'error':'Not found'})
        ct=mimetypes.guess_type(str(p))[0] or 'application/octet-stream'
        if p.suffix=='.js':ct='text/javascript'
        if p==ROOT/'index.html':return self.respond(200,versioned_html(),'text/html; charset=utf-8')
        data,etag=static_bytes((p,))
        return self.static_response(data,etag,ct)
    def is_admin(self):
        return not isinstance(self,PublicHandler) and collaboration.ACTOR.get() is None
    def do_GET(self):
        u=urlparse(self.path)
        if u.path!='/api/state' or parse_qs(u.query).get('bootstrap')!=['1']:
            return self._get_document_scoped()
        started=time.perf_counter()
        ident=request_document_id(self)
        trace={"doc":ident if ident and re.fullmatch(r"[0-9a-f]{32}",ident) else None,
               "cache":"unknown","status":None,"phases":[],"last":started}
        token=OPEN_TIMING.set(trace)
        try:
            return self._get_document_scoped()
        finally:
            open_mark("finish")
            trace.pop("last")
            trace["total_ms"]=round((time.perf_counter()-started)*1000,2)
            OPEN_TIMING.reset(token)
            print(now(),"Document open:",json.dumps(trace,separators=(',',':')),flush=True)

    def _get_document_scoped(self):
        try:
            with local_document_scope(self):return self.get_scoped()
        except (OSError,ValueError,RuntimeError) as exc:return self.respond(409,{'error':str(exc)})
    def get_scoped(self):
        try:
            u=urlparse(self.path);p=unquote(u.path)
            if p=='/api/runtime/identity':
                nonce=parse_qs(u.query).get('nonce',[''])[0]
                if not RUNTIME or not re.fullmatch(r'[a-f0-9]{64}',nonce):return self.respond(404,{'error':'Not found'})
                proof=hmac.new(RUNTIME['token'].encode(),nonce.encode(),hashlib.sha256).hexdigest()
                return self.respond(200,{'instance':RUNTIME['instance'],'proof':proof})
            if STOPPING and p.startswith('/api/'):
                return self.respond(503,{'error':'Service is stopping'})
            if not collaboration_available() and p in ('/api/share','/api/collaboration','/api/collaboration/credentials','/api/settings/replica-status'):
                return self.respond(404,{'error':'Not found'})
            if p=='/api/settings/service':
                with LOCK:return self.respond(200,service_status(self))
            if p=='/api/settings/ai-rules':
                if not NATIVE_LOCAL_ONLY or not self.is_admin():return self.respond(404,{'error':'Not found'})
                from petex import ai_rules
                with LOCK:return self.respond(200,ai_rules())
            if p=='/api/settings/replica-status':
                if not self.is_admin():return self.respond(403,{'error':'Administrator required'})
                return self.respond(200,replica_status())
            if p=='/api/account-sync':
                if not self.is_admin():return self.respond(403,{'error':'Administrator required'})
                return self.respond(200,manage_account_sync({"action":"list"}))
            if p=='/api/share':
                ident=request_document_id(self)
                return self.respond(200,{'shareUrl':managed_share_url(),'anonymousEnabled':collaboration.config()['anonymousEnabled'],'shared':ident in shared_ids(),'publicId':public_identity(ident)})
            if p=='/api/collaboration':
                return self.respond(200,collaboration_status())
            if p=='/api/collaboration/credentials':
                ident=parse_qs(u.query).get('id',[None])[0]
                return self.respond(200,{'accounts':managed_accounts('credentials',id=ident),'shareUrl':managed_share_url()})
            if p=='/api/session':return self.respond(200,{'public':False,'user':collaboration.identity()})
            if p=='/session.js':return self.session_script(False,collaboration.identity())
            if p=='/api/events':return self.events()
            if p=='/api/exports':
                with LOCK:
                    info=workspace_info()
                    if parse_qs(u.query).get('workspace')!=[info['id']]:return self.respond(409,{'error':'工作区已切换'})
                    doc=str(current_package().filename) if isinstance(current_package(),Document) else None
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
                with LOCK:return self.respond(200,shortcut_settings(personal_settings()))
            if p=='/api/state':
                package=current_package()
                native=isinstance(package,Document) and package._native_buffer
                with LOCK,(contextlib.nullcontext() if native else workspace_tx()):
                    open_mark("state_service_lock_wait")
                    if current_error():return self.respond(409,{'error':current_error()})
                    s=package.native_state(metadata=True,response=True) if native else state();q=parse_qs(u.query)
                    open_mark("state_projection")
                    if isinstance(current_package(),Document) and current_package()._tex is not None:s['assetVersion']=current_package()._native_asset_versions
                    if (collaboration.ACTOR.get() or {}).get('guest'):
                        s['trash']=[]
                        active={n['id'] for n in s['blocks']}
                        s['annotationAuthors']={i:a for i,a in s.get('annotationAuthors',{}).items() if i in active}
                    info=workspace_info()
                    prefs=personal_settings()
                    review=prefs.get('reviews',{}).get(info['id'],{'version':0,'state':None})
                    open_mark("workspace_preferences")
                    if q.get('since')==[s['revision']] and q.get('workspace')==[info['id']]:
                        return self.respond(200,{'unchanged':True,'revision':s['revision'],'workspace':info,'reviewState':review,'collaborationBranch':bool(s.get('collaborationBranch')),'historyPending':s.get('historyPending'),'sourcePending':s.get('sourcePending',False),'sourceError':s.get('sourceError'),'assetVersion':s.get('assetVersion'),'syncStatus':s.get('syncStatus')})
                    if native:pass
                    elif isinstance(current_package(),Document):
                        s['assetPaths']=current_package().local.doc['assets'];s['originalLabels']=current_package().local.doc['originalLabels'];s['importReport']={} if collaboration.ACTOR.get() is not None else current_package().local.doc['importReport']
                    else:
                        s['originalLabels']=load(DATA/'original_labels.json');s['importReport']=load(DATA/'import-report.json')
                    s['workspace']=info
                    s['readingPosition']=prefs.get('reading',{}).get(info['id'])
                    s['reviewState']=review
                    if q.get('bootstrap')==['1'] and collaboration.ACTOR.get() is None:
                        doc=str(current_package().filename) if isinstance(current_package(),Document) else None
                        try:s['exports']=export_jobs.listing(s['workspace']['id'],doc,include_jobs=not native)
                        except (OSError,ValueError,KeyError,TypeError) as e:
                            s['exports']={'enabled':False,'bundleEnabled':bool(doc),'jobs':[],'error':str(e)}
                        open_mark("bootstrap_exports")
                return self.respond(200,s)
            if p=='/api/annotation-order':
                package=current_package()
                native=isinstance(package,Document) and package._native_buffer
                with LOCK,(contextlib.nullcontext() if native else workspace_tx()):
                    package=current_package()
                    if parse_qs(u.query).get('workspace')!=[workspace_info()['id']]:return self.respond(409,{'error':'工作区已切换'})
                    ids=[n['id'] for n in state()['blocks']]
                return self.respond(200,package.history.annotation_order(ids) if isinstance(package,Document) else {'ids':[],'indexing':False})
            if p=='/api/history':
                with LOCK:
                    package=current_package()
                    if isinstance(package,Document):
                        q=parse_qs(u.query)
                        if q.get('workspace')!=[workspace_info()['id']]:return self.respond(409,{'error':'工作区已切换'})
                    else:return self.respond(200,[f.stem for f in sorted(glob_data(DATA/'history','*.json'),reverse=True)][:150])
                offset=max(0,int(q.get('offset',['0'])[0]))
                limit=min(200,max(1,int(q.get('limit',['100'])[0])))
                object_id=q.get('object',[None])[0]
                head=q.get('head',[None])[0]
                started=time.perf_counter()
                if package._native_buffer and not object_id:
                    result=package.browser_history_list(offset,limit,head)
                else:
                    result=package.history_list(offset,limit,object_id,partial=q.get('partial')==['1'],list_head=head)
                elapsed=(time.perf_counter()-started)*1000
                if elapsed>=100:self.log_message("History list: %.1fms",elapsed)
                return self.respond(200,result)
            if p=='/api/history/item':
                key=parse_qs(u.query).get('id',[''])[0]
                if not re.fullmatch(r'[\w.+-]+',key):raise ValueError('Invalid history ID')
                with LOCK:
                    package=current_package()
                    if not isinstance(package,Document):return self.respond(200,load(DATA/'history'/(key+'.json')))
                    if parse_qs(u.query).get('workspace')!=[workspace_info()['id']]:return self.respond(409,{'error':'工作区已切换'})
                # The request already owns its document scope. Native Git
                # snapshots are immutable and need no global service lock.
                started=time.perf_counter()
                past=package.history_item(key)
                if collaboration.ACTOR.get() is not None:past={**content(past),'paragraphs':past.get('paragraphs',{}),'originalLabels':past.get('originalLabels',{}),'annotationAuthors':past.get('annotationAuthors',{}),'assetPaths':past.get('assets',{})}
                elapsed=(time.perf_counter()-started)*1000
                if elapsed>=100:self.log_message("History item: %.1fms",elapsed)
                return self.respond(200,past)
            if p.startswith('/assets/'):
                historic=parse_qs(u.query).get('history',[None])[0]
                if historic:
                    with LOCK:
                        package=current_package()
                    if isinstance(package,Document) and package._native_buffer:
                        name=p[len('/assets/'):]
                        if not re.fullmatch(r'[\w.-]+',name):return self.respond(404,{'error':'Not found'})
                        if collaboration.identity().get('guest'):return self.respond(403,{'error':'Login required for history'})
                        try:data=package.historical_asset(historic,name)
                        except (FileNotFoundError,PermissionError,ValueError):return self.respond(404,{'error':'Historical image unavailable'})
                        return self.image_response(data,name)
                with LOCK:
                    if current_package() is not None:
                        name=p[len('/assets/'):]
                        if isinstance(current_package(),Document):
                            if not re.fullmatch(r'[\w.-]+',name):return self.respond(404,{'error':'Not found'})
                            historic=parse_qs(u.query).get('history',[None])[0]
                            if historic:
                                if collaboration.identity().get('guest'):return self.respond(403,{'error':'Login required for history'})
                                try:data=current_package().historical_asset(historic,name)
                                except (FileNotFoundError,PermissionError,ValueError):return self.respond(404,{'error':'Historical image unavailable'})
                                return self.image_response(data,name)
                            try:data=current_package().asset(name)
                            except (FileNotFoundError,PermissionError):
                                # The editor renders immediately, before the debounced save
                                # registers the alias. Only resolve through this service's catalog.
                                entry=copied_asset_registration(name)
                                if entry is None:return self.respond(404,{'error':'Not found'})
                                try:data=Path(entry[0]).read_bytes()
                                except (FileNotFoundError,PermissionError):return self.respond(404,{'error':'Not found'})
                        else:
                            if not re.fullmatch(r'[\w.-]+',name) or not current_package().exists('assets/'+name):return self.respond(404,{'error':'Not found'})
                            data=current_package().read('assets/'+name)
                    else:
                        name=p[len('/assets/'):];target=(DATA/'assets'/name).resolve()
                        if not target.is_relative_to((DATA/'assets').resolve()) or not target.is_file():return self.respond(404,{'error':'Not found'})
                        data=target.read_bytes()
                return self.image_response(data,name)
            if p.startswith('/vendor/'):return self.file(VENDOR_ROOT/p[len('/vendor/'):],VENDOR_ROOT)
            if p=='/workbench.js':
                data,etag=static_bytes(WORKBENCH_SOURCES)
                return self.static_response(data,etag,'text/javascript; charset=utf-8')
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
    def session_script(self,public,actor):
        data=json.dumps({'public':public,'user':actor,'basePath':self.base_path() if public else '', 'nativeProfile':NATIVE_LOCAL_ONLY,'collaborationAvailable':collaboration_available()},ensure_ascii=True).replace('<','\\u003c')
        bootstrap=";(()=>{const id=new URLSearchParams(location.search).get('doc');if(id){const u=window.papereditSession.basePath+'/api/state?'+new URLSearchParams({bootstrap:'1',doc:id});window.papereditBootstrap={id,promise:fetch(u).then(r=>r.ok?r.json():null).catch(()=>null)}}})();"
        return self.respond(200,('window.papereditSession='+data+bootstrap).encode('utf-8'),'text/javascript; charset=utf-8')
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
            if current_error() or (current_package() is not None and self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']):return self.respond(409,{'error':'Workspace changed'})
            target=DATA/'assets'/name
            if isinstance(current_package(),Document):
                if staged:current_package().stage_upload(name,data)
                else:current_package().upload(name,data);notify_change()
            elif not exists(target):
                if current_package() is not None:current_package().write(package_name(target),data)
                else:
                    temp=target.with_suffix('.tmp');temp.write_bytes(data);os.replace(temp,target)
            resource_path=None
            if isinstance(current_package(),Document):
                doc=current_package().local.doc
                resource_path=doc['assets'].get(name) or str(Path(doc['uploadDirectory'])/name)
        return self.respond(200,{'url':'/assets/'+name,**({'path':resource_path} if resource_path else {})})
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
            try:
                with local_document_scope(self):self.dispatch_post()
            except (OSError,ValueError,RuntimeError) as exc:self.respond(409,{'error':str(exc)})
        finally:
            with POST_DRAIN:
                ACTIVE_POSTS-=1
                POST_DRAIN.notify_all()
    def dispatch_post(self):
        global STOPPING
        try:
            if self.headers.get('Origin') and collaboration.ACTOR.get() is None:
                origin=urlparse(self.headers['Origin'])
                if origin.netloc.lower()!=self.headers.get('Host','').lower():return self.respond(403,{'error':'Origin mismatch'})
            n=int(self.headers.get('Content-Length',0))
            ct=self.headers.get('Content-Type','').split(';')[0]
            if (not collaboration_available() and self.path in ('/api/share','/api/collaboration')) or (NATIVE_LOCAL_ONLY and self.path in ('/api/bundle/upload','/api/bundle/import')):
                return self.respond(404,{'error':'Not found'})
            if self.path=='/api/upload' and ct=='application/octet-stream':
                if not 0<n<=20*1024*1024:return self.respond(413,{'error':'Invalid request size'})
                return self.upload_image(self.rfile.read(n),staged=True)
            if self.path=='/api/bundle/upload' and ct=='application/octet-stream':
                if not 0<n<=bundles.MAX_BYTES:return self.respond(413,{'error':'Invalid bundle size'})
                with LOCK:
                    info=workspace_info()
                    if not isinstance(current_package(),Document) or self.headers.get('X-PaperEditer-Workspace')!=info['id']:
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
            if self.path=='/api/settings/ai-rules':
                if not NATIVE_LOCAL_ONLY or not self.is_admin():return self.respond(404,{'error':'Not found'})
                from petex import save_ai_rules
                with LOCK:return self.respond(200,save_ai_rules(payload))
            if self.path=='/api/collaboration':
                if not self.is_admin():return self.respond(403,{'error':'Administrator required'})
                if payload.get('action') in ('branch-list','branch-cases','branch-case','branch-review','branch-retry','branch-image'):
                    result=manage_recovery(payload)
                    if payload['action']=='branch-image':
                        if result is None:return self.respond(404,{'error':'Missing archived image'})
                        return self.respond(200,{'data':base64.b64encode(result).decode('ascii')})
                    return self.respond(200,result)
                return self.respond(200,manage_collaboration(payload))
            if self.path=='/api/account-sync':
                if not self.is_admin():return self.respond(403,{'error':'Administrator required'})
                return self.respond(200,manage_account_sync(payload))
            if self.path=='/api/share':
                if not self.is_admin():return self.respond(403,{'error':'Administrator required'})
                return self.respond(200,document_sharing(payload))
            if self.path=='/api/bundle/import':
                with LOCK:
                    info=workspace_info()
                    if not isinstance(current_package(),Document) or self.headers.get('X-PaperEditer-Workspace')!=info['id']:
                        return self.respond(409,{'error':'Workspace changed'})
                    token=payload.get('token','')
                    if not re.fullmatch(r'[0-9a-f]{32}',token):raise ValueError('Invalid import token')
                    target=user_dir()/'bundle-imports'/info['id']/(token+'.zip')
                    if payload.get('cancel'):
                        target.unlink(missing_ok=True)
                        return self.respond(200,{'cancelled':True})
                    if payload.get('mode')=='new':
                        if collaboration.ACTOR.get() is not None:return self.respond(403,{'error':'Create documents from the local editor'})
                        doc=bundles.open_bundle(target,workspace_path(payload['path']),validate_document_state)
                        result=register_workspace(str(doc.filename)) if REQUEST_DOC.get() is not None else open_workspace(str(doc.filename))
                        target.unlink(missing_ok=True)
                        notify_change()
                        return self.respond(200,result)
                    code,result=bundles.plan_import(current_package(),target,payload.get('mode'),payload.get('base'),payload.get('choices'),payload.get('revision'),payload.get('commit',False))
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
                    if current_error() or not isinstance(current_package(),Document) or self.headers.get('X-PaperEditer-Workspace')!=info['id']:
                        return self.respond(409,{'error':'工作区已切换'})
                    with current_package().transaction() as doc:
                        current=current_package().state()
                        if payload.get('revision')!=current['revision']:return self.respond(409,{'error':'文档版本已变化，请同步后重试'})
                        snapshot={k:doc[k] for k in ('thesis','assets','sources')}
                        snapshot['assetHashes']=doc.get('assetHashes',{})
                        snapshot['revision']=current['revision']
                        if payload.get('format')=='bundle':
                            snapshot={'revision':current['revision'],'document':doc,'commit':current_package().history.head()}
                        job=export_jobs.start(info['id'],str(current_package().filename),snapshot,payload.get('format'),current_package(),
                                              template=payload.get('template'),mapping=payload.get('mapping'))
                return self.respond(202,job)
            if self.path=='/api/settings/stop':
                if not self.is_admin():return self.respond(403,{'error':'Management service required'})
                with STOP_LOCK:
                    with POST_DRAIN:
                        first=not STOPPING
                        STOPPING=True
                        POST_DRAIN.notify_all()
                        POST_DRAIN.wait_for(lambda:ACTIVE_POSTS==0)
                    if first:
                        try:
                            with ACCOUNT_SYNC_WAKE:
                                ACCOUNT_SYNC_WAKE.notify_all()
                                if not ACCOUNT_SYNC_WAKE.wait_for(lambda:not ACCOUNT_SYNC_ACTIVE,timeout=60):
                                    raise RuntimeError('????????????????')
                            drain_native_jobs()
                            with LOCK:
                                documents=resident_documents()
                            for doc in documents:doc.flush_native_source()
                            manager=PUBLIC_MANAGER
                            if manager is not None and manager.supervisor.running():
                                manager.supervisor.control.call("flush-account-sources")
                        except Exception as exc:
                            with POST_DRAIN:
                                STOPPING=False
                                POST_DRAIN.notify_all()
                            notify_change()
                            return self.respond(409,{'error':str(exc)})
                    try:
                        self.respond(200,{'ok':True})
                    finally:
                        if first:threading.Thread(target=self.server.shutdown,daemon=True).start()
                return
            if self.path=='/api/settings/service':
                if not self.is_admin():return self.respond(403,{'error':'Management service required'})
                with LOCK:
                    values=validate_port_settings(payload);settings=settings_load()
                    previous=service_settings(settings)
                    remote=collaboration.config()
                    if values['portMode']=='fixed' and remote['enabled'] and values['preferredPort']==remote['port']:
                        raise ValueError('Management and collaboration ports must differ')
                    if values['portMode']=='fixed' and values['preferredPort']!=self.server.server_port:
                        with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as probe:
                            probe.bind(('127.0.0.1',values['preferredPort']))
                    settings['service']={**previous,**values}
                    if previous['preferredPort']!=values['preferredPort'] or previous['portMode']!=values['portMode']:settings['service']['lastPort']=None
                    settings_save(settings)
                    return self.respond(200,service_status(self))
            if self.path=='/api/shortcuts':
                code,result=save_shortcuts(payload);return self.respond(code,result)
            if self.path=='/api/workspaces/open':
                with LOCK:
                    op=register_workspace if payload.get('browser') else open_workspace
                    result=op(payload['path'],attach_from=payload.get('attachFrom'),new_copy=payload.get('newCopy',False))
                    if not payload.get('browser'):notify_change()
                return self.respond(200,result)
            if self.path=='/api/workspaces/remember':
                with LOCK:return self.respond(200,remember_document(payload))
            if self.path=='/api/workspaces/new':
                with LOCK:
                    result=new_workspace(payload['path'],activate=not (payload.get('background',False) or payload.get('browser')),blank=payload.get('blank',False),template=payload.get('template'))
                    if not (payload.get('background',False) or payload.get('browser')):notify_change()
                return self.respond(200,result)
            if self.path=='/api/workspaces/favorite':
                with LOCK:return self.respond(200,favorite_workspace(payload['path'],payload['favorite']))
            if self.path=='/api/workspaces/reorder':
                with LOCK:return self.respond(200,reorder_favorites(payload['paths']))
            if self.path=='/api/workspaces/forget':
                with LOCK:return self.respond(200,forget_workspace(payload['path']))
            if self.path=='/api/reading':
                with LOCK:
                    if current_error() or self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']:return self.respond(409,{'error':'工作区已切换，请刷新。'})
                    save_reading(payload);return self.respond(200,{'ok':True})
            if self.path=='/api/review':
                with LOCK:
                    if current_error() or not isinstance(current_package(),Document) or self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']:return self.respond(409,{'error':'工作区已切换，请刷新。'})
                    code,result=save_review(payload)
                    if code==200:notify_change()
                    return self.respond(code,result)
            if self.path=='/api/native-memory-snapshot':
                doc=current_package()
                ident=request_document_id(self)
                if (not self.is_admin() or not isinstance(doc,Document) or not doc._native_buffer
                    or ident!=doc.id or self.headers.get('X-PaperEditer-Workspace')!=doc.id):
                    return self.respond(403,{'error':'Local PeTeX document required'})
                return self.respond(200,doc.save_native_memory_snapshot())
            if self.path=='/api/native-source-review':
                with LOCK:
                    doc=current_package()
                    if not self.is_admin() or not isinstance(doc,Document) or self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']:
                        return self.respond(403,{'error':'Local document required'})
                    token=payload.get('token')
                    if token is not None and not isinstance(token,str):
                        raise ValueError("Invalid source review token")
                    apply=payload.get('apply') is True
                    result=doc.native_source_review(token,payload.get('choices'),apply)
                    if apply:notify_change()
                    return self.respond(200,result)
            if self.path=='/api/save':
                started=time.perf_counter()
                with LOCK:
                    if current_error() or (current_package() is not None and self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']):return self.respond(409,{'error':'工作区已切换，请先保存草稿并刷新。'})
                    code,result=save(payload)
                    if code==200 and result.get('revision')!=payload.get('revision'):notify_change()
                if "saveTiming" in result:
                    phases=result["saveTiming"]
                    self.log_message("PeTeX save total=%.1fms source=%.1fms history=%.1fms pending=%s",
                                     (time.perf_counter()-started)*1000,phases.get("sourceWriteMs",0),
                                     phases.get("historyMs",0),result.get("historyPending") or "no")
                return self.respond(code,result)
            if self.path in ('/api/history/tag','/api/history/restore','/api/merge'):
                with LOCK:
                    if not isinstance(current_package(),Document) or current_error() or self.headers.get('X-PaperEditer-Workspace')!=workspace_info()['id']:return self.respond(409,{'error':'工作区已切换或不支持历史'})
                    if self.path=='/api/merge':
                        for key in ('base','local','remote'):validate_document_state(payload[key])
                        return self.respond(200,merge_content(payload['base'],payload['local'],payload['remote'],payload.get('choices')))
                    if self.path=='/api/history/tag':
                        return self.respond(200,{'tag':current_package().tag(payload.get('id'),payload.get('name'),payload.get('clear',False),payload.get('revision'))})
                    code,result=current_package().restore(payload['id'],payload['revision'],payload.get('object'))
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
    if NATIVE_LOCAL_ONLY and os.name=="nt":
        allow_reuse_address=False

    def server_bind(self):
        if NATIVE_LOCAL_ONLY and os.name=="nt":
            self.allow_reuse_address=False
            self.socket.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
        return super().server_bind()



def registered_documents():
    """Only locally registered documents, never user-supplied filesystem paths."""
    settings=settings_load()
    if reconcile_file_records(settings):settings_save(settings)
    records=settings.get('recordIds',{})
    registry=registered_history_paths()
    result={}
    for filename in dict.fromkeys(settings.get('recent',[])+settings.get('favorites',[])+[settings.get('workspace')]):
        if not isinstance(filename,str):continue
        ident=records.get(path_key(filename))
        if ident and registry.get(ident) and path_key(registry[ident])==path_key(filename):
            result[ident]=filename
    if isinstance(PACKAGE,Document):result[PACKAGE.id]=str(PACKAGE.filename)
    return result


def open_registered_source(entry,attach_from=None,new_copy=False):
    if NATIVE_LOCAL_ONLY and Path(entry).name=="main.tex":
        from account_replicas import open_local
        doc=open_local(entry,validate_document_state,attach_from=attach_from,new_copy=new_copy)
        doc._account_commit_callback=request_account_sync
        return doc
    return Document(entry,validate_document_state,attach_from,new_copy,background_history=Path(entry).suffix.lower()==".tex")


def registered_document(ident,local=False):
    filename=(registered_history_paths() if local else registered_documents()).get(ident)
    open_mark("registry_lookup")
    if not filename:raise ValueError('Unknown registered document')
    if NATIVE_LOCAL_ONLY and Path(filename).name!="main.tex":raise ValueError("Open a PeTeX project directory or main.tex")
    doc=PUBLIC_DOCS.get(ident)
    if doc is None and isinstance(PACKAGE,Document) and path_key(PACKAGE.filename)==path_key(filename) and PACKAGE.id==ident:
        doc=PUBLIC_DOCS[ident]=PACKAGE
    cold=doc is None or path_key(doc.filename)!=path_key(filename)
    trace=OPEN_TIMING.get()
    if trace is not None:trace["cache"]="cold" if cold else "resident"
    if cold:
        entry=workspace_path(filename)
        open_mark("workspace_path")
        doc=open_registered_source(entry) if local else Document(entry,validate_document_state)
        if doc.id!=ident:raise ValueError('Document registration changed')
        PUBLIC_DOCS[ident]=doc
        if doc._account_replica:request_account_sync(ident)
    if local and doc._tex is not None:
        doc.enable_native_buffer()
        touch_resident(doc)
    open_mark("resident_setup")
    return doc


def public_documents():
    import document
    catalog={i:p for i,p in registered_documents().items() if Path(p).suffix.lower()!='.tex' or document.ISOLATED_HISTORY}
    if PUBLIC_ACCESS_IDS is None:return catalog
    return {i:p for i,p in catalog.items() if i in PUBLIC_ACCESS_IDS}


def public_star_metadata(ident):
    import document
    if document.ISOLATED_HISTORY:
        from account_replicas import star_registration
        return star_registration(ident)
    return None


def star_account_document(ident,actor,*,wait=True):
    from account_replicas import open_star_account, request_public_account
    key=(ident,collab_branches.account_key(actor))
    deadline=time.monotonic()+75
    requested=False
    while True:
        with LOCK:
            filename=registered_documents().get(ident)
            if not filename or not public_star_metadata(ident):raise ValueError("Unknown star document")
            doc=ACCOUNT_DOCS.get(key)
            if doc is None:
                doc=open_star_account(ident,filename,validate_document_state,actor)
                if doc is not None:
                    ACCOUNT_DOCS[key]=doc
                    doc._account_commit_callback=request_account_sync
                    request_account_sync(ident)
            if doc is not None:
                doc._account_actor={k:actor[k] for k in ("id","name","guest") if k in actor}
                touch_resident(doc)
                return doc
            if not wait:return None
            if not requested:
                request_public_account(ident,actor)
                requested=True
        if STOPPING or time.monotonic()>=deadline:raise RuntimeError("?????????????")
        # Wait without the registry lock so the host can provision this account.
        with ACCOUNT_SYNC_WAKE:ACCOUNT_SYNC_WAKE.wait(.2)


def public_document(ident):
    import document
    if Path(registered_documents().get(ident,'')).suffix.lower()=='.tex' and not document.ISOLATED_HISTORY:raise ValueError('Native TeX projects are local-only outside the isolated worker')
    if PUBLIC_ACCESS_IDS is not None and ident not in PUBLIC_ACCESS_IDS:
        raise ValueError('Document is not shared')
    actor=collaboration.ACTOR.get()
    if public_star_metadata(ident):
        if not actor:raise ValueError("Star documents require an account")
        return star_account_document(ident,actor)
    with LOCK:
        doc=registered_document(ident)
        if document.ISOLATED_HISTORY and doc._tex is not None and actor:
            return public_account_document(doc,actor)
        return doc


def public_account_document(shared,actor):
    from account_replicas import open_public
    key=(shared.id,collab_branches.account_key(actor))
    with LOCK:
        if public_star_metadata(shared.id):raise RuntimeError("Document synchronization route changed; reopen")
        doc=ACCOUNT_DOCS.get(key)
        if doc is None:
            doc=open_public(shared,actor)
            ACCOUNT_DOCS[key]=doc
            doc._account_commit_callback=request_account_sync
            request_account_sync(shared.id)
        else:
            doc._account_actor={k:actor[k] for k in ("id","name","guest") if k in actor}
        touch_resident(doc)
        return doc


def public_catalog(actor):
    prefs=collaboration.Accounts().preferences(actor['id'])
    favorites=prefs.get('favorites',[])
    catalog=public_documents()
    order=[i for i in favorites if i in catalog]+[i for i in catalog if i not in favorites]
    files=[]
    for ident in order:
        path=catalog[ident]
        metadata=public_star_metadata(ident)
        files.append({'id':ident,'path':ident,'name':metadata['name'] if metadata else workspace_name(path),
                      'title':metadata['title'] if metadata else catalog_title(path),
                      'active':bool(current_package() and current_package().id==ident),
                      'favorite':ident in favorites,'availability':'present' if metadata else path_status(path)})
    return {'files':files,'current':None,'error':None,'lastDocument':None if actor.get('guest') else available_last_document(prefs,files)}


def managed_accounts(action, **values):
    if PUBLIC_MANAGER is not None:
        result=PUBLIC_MANAGER.account(action, **values)
        if result is not None:return result
        if PUBLIC_MANAGER.supervisor.meta.is_file():
            raise RuntimeError('Public account store unavailable')
    accounts=collaboration.Accounts()
    if action=='accounts':return accounts.listing()
    if action=='credentials':return accounts.credentials(values.get('id'))
    if action=='account-create':return accounts.create(values['name'],values['password'])
    if action=='account-update':
        ident=values.pop('id')
        return accounts.update(ident,**values)
    raise ValueError('Unknown account action')


def managed_observed_url():
    if PUBLIC_MANAGER is not None:
        try:
            value=PUBLIC_MANAGER.observed_url()
            if value:collaboration.observe_url(value)
        except (OSError,RuntimeError,ValueError):pass
    return collaboration.observed_url()


def managed_share_url():
    return collaboration.config()['publicUrl'] or managed_observed_url()


def replica_status():
    manager=PUBLIC_MANAGER
    with LOCK:documents=[{'id':i,'name':workspace_name(p),'shared':i in shared_ids()} for i,p in replica_documents().items()]
    return {'enabled':collaboration.config()['enabled'],
            'running':bool(manager.supervisor.running() and manager.supervisor.public_enabled) if manager else False,
            'documents':documents,
            'replica':{'paused':manager.paused,'error':manager.error,'documents':{local_identity(i):v for i,v in manager.statuses.items()}} if manager else None}


def collaboration_status():
    cfg=collaboration.config()
    manager=PUBLIC_MANAGER
    observed=managed_observed_url()
    try:accounts=managed_accounts('accounts')
    except (OSError,RuntimeError,ValueError):accounts=[]
    with LOCK:documents=[{'id':i,'name':workspace_name(p),'shared':i in shared_ids()} for i,p in replica_documents().items()]
    return {'config':cfg,'accounts':accounts,
            'running':bool(manager.supervisor.running() and manager.supervisor.public_enabled) if manager else PUBLIC_HTTP is not None,
            'configPath':str(collaboration.config_path()),
            'observedUrl':observed,'shareUrl':cfg['publicUrl'] or observed,
            'documents':documents,
            'replica':{'paused':manager.paused,'error':manager.error,'documents':{local_identity(i):v for i,v in manager.statuses.items()}} if manager else None}


def service_status(handler):
    runtime=RUNTIME or {}
    port=runtime.get('port',handler.server.server_port)
    return {'service':service_settings(settings_load()),'port':port,'listenAddress':'127.0.0.1',
            'configPath':str(CONFIG),'buildType':runtime.get('buildType','source'),'dataDir':str(user_dir())}


def recovery_request(payload, *, replica=False):
    """Administrator-only, bounded, data-only branch access."""
    from document import recovery_store
    action=payload.get('action')
    catalog=registered_documents() if replica else registered_history_paths()
    def store(ident):
        if ident not in catalog:raise ValueError('Unknown registered document')
        return recovery_store(catalog[ident],ident)
    if action=='branch-list':
        return {'items':[dict(item,document=ident,name=Path(path).name,
                              **({'active':False} if replica and public_star_metadata(ident) else {}))
                         for ident,path in catalog.items()
                         for item in store(ident).listing(include_inactive=True)]}
    ident=payload.get('id')
    branch_store=store(ident)
    if action=='branch-cases':
        return {'items':branch_store.cases(payload['key'])}
    if action=='branch-case':
        return branch_store.case(payload['key'],payload['case'])
    if action=='branch-image':
        return branch_store.archived_image(payload['digest'])
    if action in ('branch-review','branch-retry'):
        if replica and public_star_metadata(ident):raise ValueError('??????????????????')
        with registered_scope(ident,local=not replica) as doc:
            if action=='branch-review':
                choices=payload.get('choices')
                if choices is not None and (not isinstance(choices,dict) or any(v not in ('local','remote') for v in choices.values())):
                    raise ValueError('Invalid branch merge choices')
                result=doc.review_branch(payload['key'],choices,payload.get('versions'))
                if result['status']=='merged':notify_change()
                return result
            merged=doc.retry_branches()
            if merged:notify_change()
            return {'merged':merged}
    raise ValueError('Unknown recovery action')


def manage_recovery(payload):
    """The private server never opens paths supplied by the public worker."""
    action=payload.get('action')
    if action=='branch-list':
        result=recovery_request(payload)
        rows=[dict(x,side='local') for x in result['items']]
        manager=PUBLIC_MANAGER
        if manager is not None:
            try:
                with manager.lock:
                    if manager.supervisor.running():
                        remote=manager.supervisor.control.call('branch-list')
                        catalog=registered_history_paths()
                        for item in remote['items']:
                            ident=local_identity(item.get('document'))
                            if ident in catalog and collab_branches.KEY.fullmatch(item.get('key','')):
                                rows.append({**item,'document':ident,'side':'public','name':workspace_name(catalog[ident])})
            except (OSError,RuntimeError,ValueError,KeyError,TypeError):
                return {'items':rows,'publicUnavailable':True}
        return {'items':rows}
    side=payload.get('side')
    if side not in ('local','public'):raise ValueError('Invalid branch side')
    if side=='local':
        return recovery_request(payload)
    if payload.get('id') not in registered_history_paths():raise ValueError('Unknown registered document')
    manager=PUBLIC_MANAGER
    if manager is None:raise ValueError('Public worker unavailable')
    fields={k:payload[k] for k in ('id','key','case','choices','versions','digest') if k in payload}
    fields['id']=public_identity(fields['id'])
    with manager.lock:
        if not manager.supervisor.running():raise ValueError('Public worker unavailable')
        return manager.supervisor.control.call(action,**fields,binary=action=='branch-image',missing=action=='branch-image')


def manage_collaboration(payload):
    manager=PUBLIC_MANAGER
    action=payload.get('action')
    if action=='create':managed_accounts('account-create',name=payload['name'],password=payload['password'])
    elif action=='update':managed_accounts('account-update',id=payload['id'],**{k:payload[k] for k in ('name','password','enabled') if k in payload})
    elif action=='config':
        with (manager.lock if manager is not None else collaboration.LOCK):
            changes=payload['config']
            if not isinstance(changes,dict) or not changes or set(changes)-set(collaboration.DEFAULTS):raise ValueError('Invalid collaboration settings')
            value=collaboration.validate_config({**collaboration.config(),**changes})
            local=service_settings(settings_load())
            if value['enabled'] and local['portMode']=='fixed' and value['port']==local['preferredPort']:raise ValueError('Management and collaboration ports must differ')
            if any(x['name'].casefold()==value['adminName'].casefold() for x in managed_accounts('accounts')):raise ValueError('Administrator name is already in use')
            apply_public_settings(value,save=True)
    elif manager is not None and action=='sync-review':
        return manager.review(public_identity(payload['id']),payload.get('choices'),payload.get('versions'))
    elif manager is not None and action in ('sync-now','sync-pause','sync-resume'):
        with manager.lock:
            if action=='sync-pause':manager.paused=True
            elif action=='sync-resume':manager.paused=False
            elif action=='sync-now':
                if not manager.supervisor.running():raise RuntimeError('Public replica is offline')
                manager.sync_once()
    else:raise ValueError('Unknown account management action')
    notify_change()
    return collaboration_status()


LOGIN_HTML=b'''<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PaperEditer</title><link rel="stylesheet" href="/login.css"><script defer src="/login.js"></script></head><body><main><h1>PaperEditer</h1><form id="login"><label for="name">&#29992;&#25143;&#21517;</label><input id="name" autocomplete="username" required autofocus><label for="password">&#23494;&#30721;</label><input id="password" type="password" autocomplete="current-password" required><button>&#30331;&#24405;</button><p role="alert" id="message"></p></form></main></body></html>'''
LOGIN_CSS=b'''html{color-scheme:light dark;font:16px system-ui}body{margin:0;min-height:100vh;display:grid;place-items:center}main{width:min(340px,85vw);padding:24px;border:1px solid #8886;border-radius:12px}form{display:grid;gap:10px}input,button{font:inherit;padding:10px;border-radius:6px;border:1px solid #8888}button{cursor:pointer}#message{margin:0;min-height:1.4em;color:#b44}'''
LOGIN_JS=b'''document.querySelector('form').onsubmit=async e=>{e.preventDefault();const b=e.target.querySelector('button'),m=document.querySelector('#message');b.disabled=true;m.textContent='';try{const r=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:document.querySelector('#name').value,password:document.querySelector('#password').value})});if(r.ok){location.reload();return}m.textContent=(await r.json()).error||'Login failed'}catch{m.textContent='Connection failed'}finally{b.disabled=false}};'''


class PublicHandler(Handler):
    """Separate listener, explicit positive route list; no local management API."""
    GET_ROUTES={'/api/state','/api/events','/api/history','/api/history/item','/api/annotation-order','/api/shortcuts'}
    POST_ROUTES={'/api/save','/api/merge','/api/reading','/api/review','/api/shortcuts','/api/history/tag','/api/history/restore',
                 '/api/upload'}
    STATIC={'/','/index.html','/workbench.js','/app.js','/visual.js','/style.css','/visual.css','/manifest.webmanifest','/app-icon-192.png','/app-icon-512.png'}

    def valid_origin(self):
        origin=self.headers.get('Origin')
        host=self.headers.get('Host','').lower()
        local={f'127.0.0.1:{self.server.server_port}',f'localhost:{self.server.server_port}'}
        if not re.fullmatch(r'[a-z0-9.-]+(?::[0-9]{1,5})?',host):return False
        return not origin or origin=='https://'+host or (host in local and origin=='http://'+host)

    def base_path(self):
        return getattr(self,'_mount','')

    def external_url(self):
        return 'https://'+self.headers['Host'].lower()+self.base_path()

    def mounted_html(self,data):
        prefix=self.base_path().encode('ascii')
        data=data.replace(b'</head>',b'<link rel="icon" href="/app-icon-192.png"></head>')
        return data.replace(b'href="/',b'href="'+prefix+b'/').replace(b'src="/',b'src="'+prefix+b'/')

    def session_token(self):
        try:
            cookie=SimpleCookie();cookie.load(self.headers.get('Cookie',''))
            item=cookie.get(collaboration.SESSION_COOKIE)
            return item.value if item else None
        except (ValueError,TypeError):return None

    def web_account(self):
        cfg=collaboration.config()
        if not cfg['enabled']:return None
        accounts=collaboration.Accounts();token=self.session_token()
        actor=accounts.session(token)
        if actor:return actor
        if cfg['anonymousEnabled'] and token and token.startswith('g_'):return accounts.guest(token)[0]
        return None

    def set_session(self,token):
        self.session_cookie=f'{collaboration.SESSION_COOKIE}={token or ""}; Path={self.base_path()}/; HttpOnly; Secure; SameSite=Strict; Max-Age={collaboration.SESSION_SECONDS if token else 0}'

    def json_body(self,limit=32*1024*1024):
        if self.headers.get('Content-Type','').split(';')[0]!='application/json':raise ValueError('JSON required')
        n=int(self.headers.get('Content-Length',0))
        if not 0<n<=limit:raise ValueError('Invalid request size')
        return json.loads(self.rfile.read(n))

    def ready(self):
        if STOPPING or not collaboration.config()['enabled']:
            self.respond(503,{'error':'Public service is stopped'});return False
        if not self.valid_origin():
            self.respond(403,{'error':'Invalid origin'});return False
        # Discover a path-preserving reverse proxy mount from the request,
        # independently of the address used to share invitations.
        path=urlparse(self.path).path
        reserved={'api','assets','vendor','mcp','index.html','workbench.js','app.js','visual.js','style.css','visual.css','session.js','manifest.webmanifest','app-icon-192.png','app-icon-512.png','login.css','login.js'}
        parts=path.split('/')[1:];boundary=next((i for i,p in enumerate(parts) if p in reserved),None)
        if boundary is None:
            prefix=path.rstrip('/')
            if not re.fullmatch(r'(?:/[A-Za-z0-9_-]+)*',prefix) or self.command!='GET':
                self.respond(404,{'error':'Not found'});return False
            if prefix and not path.endswith('/'):
                self.send_response(308);self.send_header('Location',prefix+'/'+('?' + urlparse(self.path).query if urlparse(self.path).query else ''));self.send_header('Content-Length','0');self.end_headers();return False
        else:prefix='/'+'/'.join(parts[:boundary]) if boundary else ''
        if not re.fullmatch(r'(?:/[A-Za-z0-9_-]+)*',prefix):self.respond(404,{'error':'Not found'});return False
        self._mount=prefix
        self.path=self.path[len(prefix):]
        return True

    @contextlib.contextmanager
    def scope(self,actor,document=True):
        with collaboration.as_actor(actor):
            ident=request_document_id(self)
            if not ident and self.command=='GET':ident=parse_qs(urlparse(self.path).query).get('workspace',[None])[0]
            if not ident and self.command=='POST':ident=self.headers.get('X-PaperEditer-Workspace')
            doc=public_document(ident) if document and ident else None
            token=PUBLIC_DOC.set(doc)
            try:yield
            finally:PUBLIC_DOC.reset(token)

    def do_GET(self):
        try:
            if not self.ready():return
            path=unquote(urlparse(self.path).path)
            if path=='/login.css':return self.respond(200,LOGIN_CSS,'text/css; charset=utf-8')
            if path in ('/app-icon-192.png','/app-icon-512.png'):return self.file(ROOT/path[1:],ROOT)
            if path=='/login.js':
                observe=b"if(location.protocol==='https:')fetch('/api/access/observe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url:location.origin+location.pathname.replace(/\\/index\\.html$|\\/$/,'')})}).catch(()=>{});"
                script=(observe+LOGIN_JS).replace(b"fetch('/api/",b"fetch('"+self.base_path().encode('ascii')+b"/api/")
                return self.respond(200,script,'text/javascript; charset=utf-8')
            actor=self.web_account()
            if not actor:
                if path in ('/','/index.html'):
                    if collaboration.config()['anonymousEnabled']:
                        actor,token=collaboration.Accounts().guest(create=True);self.set_session(token)
                    else:return self.respond(200,self.mounted_html(LOGIN_HTML),'text/html; charset=utf-8')
                else:return self.respond(401,{'error':'请登录'})
            guest=actor.get('guest',False)
            if path=='/session.js':return self.session_script(True,actor)
            if path=='/api/session':return self.respond(200,{'public':True,'user':actor})
            if path=='/api/share':return self.respond(200,{'shareUrl':collaboration.share_url(),'anonymousEnabled':collaboration.config()['anonymousEnabled']})
            if path in ('/','/index.html'):return self.respond(200,self.mounted_html(versioned_html()),'text/html; charset=utf-8')
            if path=='/manifest.webmanifest':
                manifest=json.loads((ROOT/'manifest.webmanifest').read_text(encoding='utf-8'))
                prefix=self.base_path()
                for key in ('id','start_url','scope'):manifest[key]=prefix+manifest[key]
                for icon in manifest['icons']:icon['src']=prefix+icon['src']
                return self.respond(200,json.dumps(manifest,ensure_ascii=False).encode('utf-8'),'application/manifest+json')
            if path in self.STATIC or path.startswith('/vendor/'):return Handler.do_GET(self)
            if guest and path in ('/api/history','/api/history/item'):return self.respond(403,{'error':'Login required for history'})
            if path not in self.GET_ROUTES and path!='/api/workspaces' and not re.fullmatch(r'/assets/[\w.-]+',path):
                return self.respond(404,{'error':'Not found'})
            with self.scope(actor,document=path not in ('/api/workspaces','/api/events','/api/shortcuts')):
                if path=='/api/workspaces':
                    with LOCK:return self.respond(200,public_catalog(actor))
                if path not in ('/api/events','/api/shortcuts') and current_package() is None:return self.respond(409,{'error':'Choose a registered document'})
                return Handler.do_GET(self)
        except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):pass
        except Exception as exc:
            traceback.print_exc();return self.respond(400,{'error':str(exc)})

    def do_POST(self):
        try:
            if not self.ready():return
            path=self.path
            accounts=collaboration.Accounts()
            if path=='/api/access/observe':
                payload=self.json_body(4096);url=payload.get('url')
                if self.headers.get('Origin')=='https://'+self.headers['Host'].lower() and self.headers.get('Sec-Fetch-Site')=='same-origin' and url==self.external_url() and self.headers['Host'].split(':')[0].lower() not in ('localhost','127.0.0.1'):
                    collaboration.observe_url(url)
                return self.respond(200,{'ok':True})
            if path=='/api/auth/login':
                payload=self.json_body(8192)
                token=accounts.login(payload.get('name'),payload.get('password'))
                if not token:return self.respond(401,{'error':'用户名或密码错误，或尝试过于频繁'})
                self.set_session(token);return self.respond(200,{'ok':True})
            actor=self.web_account()
            if not actor:return self.respond(401,{'error':'请登录'})
            if actor.get('guest') and path not in ('/api/save','/api/merge','/api/reading','/api/shortcuts','/api/auth/logout','/api/workspaces/open','/api/workspaces/favorite','/api/workspaces/reorder'):
                return self.respond(403,{'error':'Login required'})
            if path=='/api/auth/logout':
                accounts.logout(self.session_token());self.set_session(None);return self.respond(200,{'ok':True})
            if path=='/api/account/password':
                payload=self.json_body(8192)
                proof=accounts.login(actor['name'],payload.get('oldPassword'))
                if not proof:return self.respond(403,{'error':'当前密码错误'})
                accounts.logout(proof);accounts.update(actor['id'],password=payload['password']);self.set_session(None)
                return self.respond(200,{'ok':True})
            with self.scope(actor,document=path in self.POST_ROUTES and path!='/api/shortcuts'):
                if path=='/api/workspaces/remember':
                    payload=self.json_body(4096)
                    with LOCK:return self.respond(200,remember_document(payload))
                if path in ('/api/workspaces/open','/api/workspaces/favorite','/api/workspaces/reorder'):
                    payload=self.json_body(65536)
                    if path.endswith('/open'):
                        if set(payload)!={'path'}:raise ValueError('Only registered documents can be opened')
                        doc=public_document(payload['path'])
                        metadata=public_star_metadata(doc.id)
                        return self.respond(200,{'id':doc.id,'path':doc.id,'name':metadata['name'] if metadata else workspace_name(doc.filename),**workspace_kind(doc.filename),'history':not actor.get('guest')})
                    with LOCK:
                        prefs=personal_settings();catalog=public_documents()
                        favorites=[x for x in prefs.get('favorites',[]) if x in catalog]
                        if path.endswith('/favorite'):
                            ident=payload['path']
                            if ident not in catalog or type(payload['favorite']) is not bool:raise ValueError('Invalid document')
                            favorites=[x for x in favorites if x!=ident]+([ident] if payload['favorite'] else [])
                        else:
                            order=payload['paths']
                            if not isinstance(order,list) or sorted(order)!=sorted(favorites):raise ValueError('Favorites changed')
                            favorites=order
                        prefs['favorites']=favorites;save_personal_settings(prefs)
                        return self.respond(200,public_catalog(actor))
                if path not in self.POST_ROUTES:return self.respond(404,{'error':'Not found'})
                if current_package() is None and path!='/api/shortcuts':return self.respond(409,{'error':'Choose a registered document'})
                return Handler.do_POST(self)
        except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):pass
        except Exception as exc:
            traceback.print_exc();return self.respond(400,{'error':str(exc)})

def apply_public_settings(value,save=False):
    global PUBLIC_HTTP
    if not collaboration_available() and value['enabled']:
        raise RuntimeError("This native development profile is local-only")
    if PUBLIC_MANAGER is not None:
        with PUBLIC_MANAGER.lock:
            PUBLIC_MANAGER.configure(value)
            if save:collaboration.save_config(value)
        return
    # Only an explicitly constructed in-process test listener may be updated.
    previous=PUBLIC_HTTP
    if value['enabled'] and (previous is None or previous.server_port!=value['port']):
        raise RuntimeError('Public service requires isolated runtime')
    if save:collaboration.save_config(value)
    if previous is not None and not value['enabled']:
        PUBLIC_HTTP=None
        def close():previous.shutdown();previous.server_close()
        threading.Thread(target=close,daemon=True).start()


def _account_status(doc, result):
    value={"status":result.get("status","error"),
           "conflicts":len(result.get("conflicts",[]) or [])}
    if result.get("history") is not None:value["history"]=result["history"]
    with doc._native_live_lock:
        if value["status"]=="synced" and not doc.account_ready():
            value={"status":"waiting"}
        changed=doc._account_sync!=value
        doc._account_sync=value
    if changed:notify_change()
    return result


def account_sync_rows():
    with LOCK:
        docs=resident_documents()
    return [{"document":doc.id,"key":collab_branches.account_key(doc._account_actor),
             "name":workspace_name(doc.filename),"actor":doc._account_actor,
             **doc._account_sync}
            for doc in docs if doc._account_replica]


def account_sync_review(payload, *, public=False):
    from account_replicas import sync_local,sync_public,public_accounts
    ident=payload.get("id")
    key=payload.get("key")
    if not isinstance(key,str) or not collab_branches.KEY.fullmatch(key):
        raise ValueError("Invalid account")
    choices=payload.get("choices")
    versions=payload.get("versions")
    if choices is not None and (not isinstance(choices,dict) or any(v not in ("local","remote") for v in choices.values())):
        raise ValueError("Invalid conflict choices")
    if public:
        with LOCK:
            shared=registered_document(ident)
            actor=next((a for a in public_accounts(ident) if collab_branches.account_key(a)==key),None)
            if actor is None:raise ValueError("Unknown account replica")
            doc=public_account_document(shared,actor)
        result=sync_public(shared,doc,choices=choices,expected=versions,preview=choices is None)
    else:
        if key!=collab_branches.account_key(collaboration.administrator()):raise ValueError("Unknown administrator replica")
        with LOCK:doc=registered_document(ident,local=True)
        if not doc._account_replica:raise ValueError("Not an account replica")
        result=sync_local(doc,choices=choices,expected=versions,preview=choices is None)
    if choices is not None:_account_status(doc,result)
    return result


def manage_account_sync(payload):
    action=payload.get("action")
    manager=PUBLIC_MANAGER
    if action=="list":
        rows=[dict(row,side="local") for row in account_sync_rows()]
        if manager is not None and manager.supervisor.running():
            try:
                remote=manager.supervisor.control.call("account-sync-list")
                for row in remote["items"]:
                    ident=local_identity(row["document"])
                    if ident in registered_history_paths():
                        rows.append({**row,"document":ident,"side":"public"})
            except (OSError,RuntimeError,ValueError,KeyError,TypeError):
                return {"items":rows,"publicUnavailable":True}
        return {"items":rows}
    if action!="review":raise ValueError("Invalid synchronization action")
    side=payload.get("side")
    if side=="local":return account_sync_review(payload)
    if side!="public" or manager is None or not manager.supervisor.running():
        raise ValueError("Unknown account synchronization side")
    if payload.get("id") not in registered_history_paths():raise ValueError("Unknown document")
    fields={k:payload[k] for k in ("id","key","choices","versions") if k in payload}
    fields["id"]=public_identity(fields["id"])
    if manager.native:return manager.review_native_account(fields["id"],fields["key"],fields.get("choices"),fields.get("versions"))
    return manager.supervisor.control.call("account-sync-review",**fields)


def sync_account_document(ident, *, periodic=False):
    """One task per document; individual public accounts share its merge lock."""
    import document
    from account_replicas import account_folder,public_accounts,sync_local,sync_public
    from replica_sync import StaleReplica
    if SERVICE_EXIT.is_set() or STOPPING:return
    with LOCK:filename=(registered_history_paths() if NATIVE_LOCAL_ONLY else registered_documents()).get(ident)
    if not filename or Path(filename).name!="main.tex":return

    def attempt(doc, operation):
        with background_resident(doc) as valid:
            if not valid or STOPPING:return
            started=time.perf_counter()
            before=doc._account_sync.get("status")
            generation=getattr(doc,"_native_generation",0)
            try:
                result=operation()
                _account_status(doc,result)
            except StaleReplica:_account_status(doc,{"status":"waiting"})
            except Exception as exc:
                _account_status(doc,{"status":"error"})
                print("Account sync:",type(exc).__name__,str(exc),flush=True)
            elapsed=time.perf_counter()-started
            if getattr(doc,"_native_generation",0)!=generation:notify_change()
            after=doc._account_sync.get("status")
            if before!=after:
                print("Account sync timing:",ident,before,"->",after,
                      round(elapsed*1000),"ms",flush=True)

    if document.ISOLATED_HISTORY:
        if public_star_metadata(ident):return
        with LOCK:shared=registered_document(ident)
        actors={a["id"]:a for a in public_accounts(ident)}
        for row in shared.branches.listing():
            actor=row["actor"]
            actors.setdefault(actor["id"],actor)
        for actor in actors.values():
            if STOPPING or SERVICE_EXIT.is_set():break
            with LOCK:doc=public_account_document(shared,actor)
            attempt(doc,lambda:sync_public(shared,doc))
    elif NATIVE_LOCAL_ONLY:
        if (account_folder(ident,collaboration.administrator())/"project"/"main.tex").is_file():
            with LOCK:doc=registered_document(ident,local=True)
            attempt(doc,lambda:sync_local(doc,periodic=periodic))
        manager=PUBLIC_MANAGER
        if manager is not None and manager.native:
            manager.sync_native_document(public_identity(ident))


def sync_account_workspaces():
    """Coalesce commit events per document; periodically discover external changes."""
    active=ACCOUNT_SYNC_ACTIVE
    next_scan=0.0
    probes=set()

    def finished(ident,future):
        try:future.result()
        except Exception as exc:
            print("Account sync document:",type(exc).__name__,str(exc),flush=True)
        finally:
            with ACCOUNT_SYNC_WAKE:
                active.discard(ident)
                ACCOUNT_SYNC_WAKE.notify()

    with ThreadPoolExecutor(max_workers=3,thread_name_prefix="account-sync") as pool:
        while not SERVICE_EXIT.is_set():
            now=time.monotonic()
            if now>=next_scan and not STOPPING:
                try:
                    with LOCK:
                        catalog=registered_documents()
                        if NATIVE_LOCAL_ONLY and PUBLIC_MANAGER is not None:catalog={**catalog,**replica_documents()}
                    with ACCOUNT_SYNC_WAKE:
                        probes.update(ident for ident,path in catalog.items()
                                      if Path(path).name=="main.tex" and ident not in active)
                except Exception as exc:
                    print("Account sync catalog:",type(exc).__name__,str(exc),flush=True)
                next_scan=now+5
            with ACCOUNT_SYNC_WAKE:
                if not STOPPING:
                    events=ACCOUNT_SYNC_PENDING-active
                    candidates=list(events)+list(probes-active-events)
                    for ident in candidates[:max(0,3-len(active))]:
                        periodic=ident not in events
                        ACCOUNT_SYNC_PENDING.discard(ident)
                        probes.discard(ident)
                        active.add(ident)
                        future=(pool.submit(sync_account_document,ident,periodic=True) if periodic
                                else pool.submit(sync_account_document,ident))
                        future.add_done_callback(lambda f,i=ident:finished(i,f))
                ACCOUNT_SYNC_WAKE.wait(timeout=min(0.5,max(0,next_scan-time.monotonic())) if not STOPPING else 0.5)


def drain_native_jobs():
    """Called after STOPPING is set, before flushing accepted sources."""
    NATIVE_JOBS_WAKE.set()
    with NATIVE_JOBS_LOCK:
        if not NATIVE_JOBS_LOCK.wait_for(lambda:not NATIVE_JOBS_ACTIVE,timeout=60):
            raise RuntimeError("Native save jobs did not stop")


def run_native_jobs():
    """Dispatch due account writes independently of compatibility scans.

    The dispatcher reads only in-memory deadlines. A single in-flight job
    per document preserves ordering; a bounded pool limits disk contention.
    """
    retry={}
    errors={}

    def work(doc):
        with background_resident(doc) as valid:
            if not valid or STOPPING:return
            deadline=doc.native_job_deadline()
            if deadline is None or deadline>time.monotonic():return
            before=(doc._known_head,doc._native_asset_versions,doc._native_generation)
            try:
                doc.scan(lock_timeout=0)
            finally:
                if (doc._known_head,doc._native_asset_versions,doc._native_generation)!=before:
                    notify_change()

    def finished(doc,future):
        with NATIVE_JOBS_LOCK:
            try:
                future.result()
                retry.pop(doc,None)
                errors.pop(doc,None)
            except TimeoutError:
                retry[doc]=time.monotonic()+.1
            except Exception as exc:
                retry[doc]=time.monotonic()+1
                if errors.get(doc)!=str(exc):
                    errors[doc]=str(exc)
                    print("Native save job:",doc.id,type(exc).__name__,flush=True)
            finally:
                NATIVE_JOBS_ACTIVE.discard(doc)
                NATIVE_JOBS_LOCK.notify_all()
                NATIVE_JOBS_WAKE.set()

    with ThreadPoolExecutor(max_workers=4,thread_name_prefix="native-save") as pool:
        while not SERVICE_EXIT.is_set():
            NATIVE_JOBS_WAKE.clear()
            delay=.2  # discover new resident documents even without a wake
            if not STOPPING:
                # Do not wait behind a long-running registry operation.
                if LOCK.acquire(blocking=False):
                    try:
                        docs=[d for d in resident_documents() if d._native_buffer and d._account_replica]
                    finally:
                        LOCK.release()
                    with NATIVE_JOBS_LOCK:
                        for old in list(retry):
                            if old not in docs and old not in NATIVE_JOBS_ACTIVE:
                                retry.pop(old,None);errors.pop(old,None)
                        now=time.monotonic()
                        due=[]
                        for doc in docs:
                            doc._native_job_wake=NATIVE_JOBS_WAKE
                            if doc in NATIVE_JOBS_ACTIVE:continue
                            deadline=doc.native_job_deadline()
                            if deadline is None:continue
                            deadline=max(deadline,retry.get(doc,0))
                            if deadline<=now:due.append((deadline,doc))
                            else:delay=min(delay,deadline-now)
                        for _,doc in sorted(due,key=lambda row:row[0]):
                            if STOPPING or SERVICE_EXIT.is_set() or len(NATIVE_JOBS_ACTIVE)>=4:break
                            NATIVE_JOBS_ACTIVE.add(doc)
                            future=pool.submit(work,doc)
                            future.add_done_callback(lambda f,d=doc:finished(d,f))
                    docs.clear();due.clear();doc=None
            NATIVE_JOBS_WAKE.wait(delay)


def scan_workspaces():
    # Do not depend on an open browser. Observe the active document while the
    # service runs; failures are logged without overwriting invalid content.
    errors={}
    next_scan={}
    while not SERVICE_EXIT.is_set():
        for ident in evict_idle_native():
            errors.pop(ident,None)
            next_scan.pop(ident,None)
        with LOCK:
            documents=resident_documents()
        for doc in documents:
            if STOPPING:break
            # Account source and history are scheduled only when pending.
            # External committed changes enter through the sync layer.
            if doc._native_buffer and doc._account_replica:continue
            with background_resident(doc) as valid:
                if not valid:continue
                now=time.monotonic()
                key=(doc.id,str(doc.lockpath))
                due=next_scan.get(key,0)
                if not (doc.native_scan_due(now,due) if doc._native_buffer else now>=due):continue
                next_scan[key]=now+2
                before=(doc._known_head,doc._native_asset_versions,getattr(doc,"_native_generation",0))
                try:
                    doc.scan(lock_timeout=0)
                    errors.pop(key,None)
                except TimeoutError:pass
                except Exception as exc:
                    if errors.get(key)!=str(exc):
                        errors[key]=str(exc)
                        print('Document scan:',exc,flush=True)
                finally:
                    if (doc._known_head,doc._native_asset_versions,getattr(doc,"_native_generation",0))!=before:notify_change()
        delay=.2 if any(d._native_buffer and not d._account_replica for d in documents) else 2
        documents.clear();doc=None
        SERVICE_EXIT.wait(delay)

def warm_history_indexes():
    # Independent of the document scan and all write locks. Yield between
    # bounded batches; opened collaboration documents share the same cache.
    errors = {}
    while not SERVICE_EXIT.is_set():
        from petex import flush_editor_checks
        flush_editor_checks()
        with LOCK:
            documents = resident_documents()
        pending = False
        for doc in documents:
            if STOPPING:break
            with background_resident(doc) as valid:
                if not valid:
                    errors.pop(doc.id,None)
                    continue
                try:
                    if doc._native_buffer:doc.history.warm_browser_history(prewarm=True)
                    pending = doc.history.warm_history() or pending
                    errors.pop(doc.id, None)
                except Exception as exc:
                    if errors.get(doc.id) != str(exc):
                        errors[doc.id] = str(exc)
                        print('History index:', exc, flush=True)
        errors={ident:error for ident,error in errors.items() if any(d.id==ident for d in documents)}
        documents.clear();doc=None
        SERVICE_EXIT.wait(.2 if pending else 1)

def run_service():
    global PACKAGE,WORKSPACE_ERROR,RUNTIME,STOPPING,PUBLIC_HTTP,PUBLIC_MANAGER
    STOPPING=False
    SERVICE_EXIT.clear()
    check_profile()
    directory=prepare_profile(user_dir())
    ensure_git()
    with file_lock(directory/'service.lock',timeout=.1):
        shared_ids()
        settings=settings_load()
        http=bind_server(lambda address:WorkbenchServer(address,Handler),settings,os.environ.get('PAPEREDITER_PORT'))
        try:
            port=http.server_address[1]
            RUNTIME={'pid':os.getpid(),'port':port,'host':http.server_address[0],'instance':secrets.token_hex(16),'token':secrets.token_hex(32),'buildType':'release' if FROZEN else 'source'}
            settings['service']={**service_settings(settings),'lastPort':port}
            settings_save(settings)
            settings=settings_load()
            if reconcile_file_records(settings):settings_save(settings)
            if NATIVE_LOCAL_ONLY:
                # The homepage is a project picker, not a global active document.
                PACKAGE=None;WORKSPACE_ERROR=None
                if 'workspace' in settings:
                    settings.pop('workspace');settings_save(settings)
            else:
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
            def replica_catalog():
                return {public_identity(i):p for i,p in replica_documents().items()}
            def replica_visibility():
                return {public_identity(i):p for i,p in shared_documents().items()}
            def replica_document(ident):
                with LOCK:return registered_document(local_identity(ident),local=True)
            if collaboration_available():
                from replica_manager import Manager
                from native_public import binding
                runtime=binding() if NATIVE_LOCAL_ONLY else None
                PUBLIC_MANAGER=Manager(replica_catalog,replica_document,validate_document_state,notify_change,visibility=replica_visibility,runtime_root=runtime['runtimeRoot'] if runtime else None,native=NATIVE_LOCAL_ONLY,local_identity=local_identity,request_sync=request_account_sync)
                PUBLIC_MANAGER.start_background()
            threading.Thread(target=run_native_jobs,daemon=True).start()
            threading.Thread(target=scan_workspaces,daemon=True).start()
            threading.Thread(target=warm_history_indexes,daemon=True).start()
            if NATIVE_LOCAL_ONLY:threading.Thread(target=sync_account_workspaces,daemon=True).start()
            http.serve_forever()
        finally:
            SERVICE_EXIT.set()
            NATIVE_JOBS_WAKE.set()
            http.server_close()
            manager=PUBLIC_MANAGER;PUBLIC_MANAGER=None
            if manager is not None:manager.close()
            public=PUBLIC_HTTP;PUBLIC_HTTP=None
            if public is not None:public.shutdown();public.server_close()
            with LOCK:
                runtime_path().unlink(missing_ok=True)
                RUNTIME=None

if __name__=='__main__':
    run_service()
