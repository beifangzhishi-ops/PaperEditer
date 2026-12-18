"""Background document export through the built-in LaTeX converter."""
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import shutil
import sys
import threading
import uuid
from datetime import datetime, timezone

from local_runtime import user_dir, write_json
from export_process import ProcessTree
import latex_provider
import collaboration

LOCK=threading.RLock()
JOBS={}
MAX_RUNNING=1

# One successful build in memory. Never restore XDV or PDF, so XeLaTeX
# always reads the fresh snapshot, even for same-second source edits.
AUX_FILES=('main.aux','main.toc','main.lof','main.lot','main.out','main.bbl',
           'main.bcf','main.run.xml','main.fdb_latexmk')
last_build=None


def build_key(owner,files):
    inputs=[(name,hashlib.sha256(data).digest() if not name.startswith('sections/') else None)
            for name,data in sorted(files.items())]
    return user_dir(),owner._tex.root,inputs


def remember_build(key,source):
    global last_build
    try:
        files={}
        size=0
        for name in AUX_FILES:
            path=source/name
            if path.is_symlink() or not path.is_file():continue
            size+=path.stat().st_size
            if size>32*1024*1024:return
            files[name]=path.read_bytes()
        last_build=key,files
    except OSError:
        pass


def restore_build(key,source):
    global last_build
    if not key or not last_build or key!=last_build[0]:return
    # A failed warm build leaves the next attempt with a clean start.
    _,files=last_build
    last_build=None
    for name,data in files.items():
        (source/name).write_bytes(data)


def builtin_command():
    # The Windows source service is hosted by a renamed pythonw executable.
    # Use the console interpreter so the provider's JSON stdout is available.
    executable=Path(sys.base_prefix)/'python.exe' if os.name=='nt' else Path(sys.executable)
    return [str(executable),str(Path(latex_provider.__file__).resolve())]

def public(job):
    return {k:job[k] for k in ('id','workspace','revision','format','state','progress','stage','warnings','error','created','filename')}

def saved_job(ident):
    if not isinstance(ident,str) or not re.fullmatch(r'[a-f0-9]{32}',ident):return None
    directory=user_dir()/'exports'/ident
    try:
        job=json.loads((directory/'job.json').read_text(encoding='utf-8'))
        if job['id']!=ident or job['format']!='pdf' or job['state'] not in ('complete','failed','cancelled'):return None
        job=public(job)
        job['result']=directory/'result.pdf'
        if job['state']=='complete' and not job['result'].is_file():return None
        return job
    except (OSError,ValueError,KeyError,TypeError):return None

def known_job(ident):
    return JOBS.get(ident) or saved_job(ident)

def all_jobs():
    jobs=dict(JOBS)
    for file in (user_dir()/'exports').glob('*/job.json'):
        ident=file.parent.name
        if ident not in jobs:
            job=saved_job(ident)
            if job:jobs[ident]=job
    return jobs

def listing(workspace,document,*,include_jobs=True):
    enabled=bool(document and Path(document).name=='main.tex')
    if not include_jobs:
        return {'enabled':enabled,'jobs':[],'jobsDeferred':True}
    with LOCK:
        rows=[public(j) for j in all_jobs().values() if j['workspace']==workspace and j['format']=='pdf']
    rows.sort(key=lambda j:j['created'],reverse=True)
    latest=next((j for j in rows if j['state']=='complete'),None)
    rows=[j for j in rows if j['state']!='complete' or j==latest]
    recent=rows[:12]
    if latest and latest not in recent:recent.append(latest)
    return {'enabled':enabled,'jobs':recent}

def retire_previous_output(job):
    # Called only after the new successful result and its metadata are durable.
    # Keep other formats and workspaces untouched.
    for ident,old in all_jobs().items():
        if (ident==job['id'] or old['workspace']!=job['workspace']
                or old['format']!=job['format'] or old['state']!='complete'
                or old['created']>job['created']):
            continue
        try:
            old['result'].unlink(missing_ok=True)
        except OSError as e:
            # A file may still be in use by a download on Windows.
            print('Previous export cleanup:',e,flush=True)
        else:
            JOBS.pop(ident,None)

def stage_figure(target,data,cache,used):
    # Only link private copies. Never share a writable inode with the project.
    key=hashlib.sha256(data).hexdigest()
    used.add(key)
    cached=cache/key
    try:
        if cached.is_file() and not cached.is_symlink() and cached.read_bytes()==data:
            os.link(cached,target)
            return
    except OSError:
        pass
    target.write_bytes(data)
    try:
        cached.unlink(missing_ok=True)
        os.link(target,cached)
    except OSError:
        pass  # A filesystem without hard links still has a complete snapshot.


def stage_native_compile(owner, snapshot, directory):
    """Compile a stable local source snapshot, including unreadable editor fragments."""
    from document import file_lock,revision
    store=owner._tex
    owner.flush_native_source()
    with owner.lock,file_lock(owner.lockpath):
        with owner._native_live_lock:
            saved=owner._native_live if owner._native_buffer else owner._tex_doc
            if revision(saved)!=snapshot["revision"] or owner._native_buffer and owner._native_live is not owner._native_base:
                raise ValueError("Document revision changed")
        files=store.compile_files()
        images=store.image_names()
        for name,data in files.items():
            target=directory/name
            target.parent.mkdir(parents=True,exist_ok=True)
            target.write_bytes(data)
        def stamp(path):
            info=path.stat()
            return info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns
        stamps={}
        used=set()
        cache=user_dir()/'pdf-figure-cache'
        if images:
            (directory/'figures').mkdir(parents=True,exist_ok=True)
            cache.mkdir(parents=True,exist_ok=True)
        for name in images:
            path=store.path("figures/"+name)
            stamps[name]=stamp(path)
            stage_figure(directory/"figures"/name,path.read_bytes(),cache,used)
        if images!=store.image_names() or any(stamp(store.path("figures/"+name))!=stamps[name] for name in images):
            raise ValueError("Image changed during compilation snapshot")
        if store.compile_files()!=files:
            raise ValueError("Native source changed while capturing compile input")

    # One active export per profile. Keep only the last input set.
    if cache.is_dir():
        for item in cache.iterdir():
            if re.fullmatch('[a-f0-9]{64}',item.name) and item.name not in used:
                try:item.unlink()
                except OSError:pass
    return build_key(owner,files)


def start(workspace,document,snapshot,kind,owner=None):
    if collaboration.ACTOR.get() is not None:raise ValueError('Export is available only in the local editor')
    if kind!='pdf' or owner is None or getattr(owner,'_tex',None) is None:
        raise ValueError('A PeTeX project and PDF format are required')
    command=builtin_command()
    ident=uuid.uuid4().hex
    directory=user_dir()/'exports'/ident
    stamp=datetime.now().strftime('%Y%m%d_%H%M%S')
    job=dict(id=ident,workspace=workspace,revision=snapshot['revision'],format=kind,
             state='running',progress=0,stage='snapshot',warnings=[],error='',
             created=datetime.now(timezone.utc).isoformat(),
             filename=f'{Path(document).parent.name}_{stamp}.pdf',
             result=directory/'result.pdf')
    thread=threading.Thread(target=run,args=(job,command,owner,copy.deepcopy(snapshot)),daemon=True)
    with LOCK:
        if sum(j['state'] in ('running','cancelling') for j in JOBS.values())>=MAX_RUNNING:
            raise ValueError('An export is already running')
        JOBS[ident]=job
        try:thread.start()
        except BaseException:
            JOBS.pop(ident)
            raise
        return public(job)

def run(job,command,owner,snapshot):
    final={'state':'complete','progress':100,'stage':'complete'}
    tree=None
    snap=job['result'].parent/'snapshot.json'
    try:
        snap.parent.mkdir(parents=True,exist_ok=False)
        source=snap.parent/'native-source'
        if job['state']=='cancelling':return
        key=stage_native_compile(owner,snapshot,source)
        restore_build(key,source)
        snap.write_text(json.dumps({'revision':job['revision'],'nativeSource':str(source)}),encoding='utf-8')
        env=os.environ.copy()
        env['PYTHONIOENCODING']='utf-8'
        with LOCK:
            if job['state']=='cancelling':return
            cwd=Path(command[-1]).parent
            tree=ProcessTree(command+['--snapshot',str(snap),'--format',job['format'],'--result',str(job['result'])],
                             cwd=str(cwd),env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                             text=True,encoding='utf-8',errors='replace',bufsize=1)
            job['tree']=tree
        with tree.proc as proc:
            # Log stage output locally; a browser refresh does not affect the process.
            with (snap.parent/'provider.log').open('w',encoding='utf-8') as log:
                for line in proc.stdout:
                    log.write(line);log.flush()
                    try:event=json.loads(line)
                    except (ValueError,TypeError):continue
                    if not isinstance(event,dict):continue
                    with LOCK:
                        if job['state']=='cancelling':continue
                        n=event.get('progress')
                        if type(n) in (int,float):job['progress']=max(job['progress'],min(99,max(0,int(n))))
                        if isinstance(event.get('stage'),str):job['stage']=event['stage'][:80]
                        if isinstance(event.get('warnings'),list):job['warnings']=[str(x)[:300] for x in event['warnings'][:100]]
                        if isinstance(event.get('error'),str):job['error']=event['error'][:2000]
                code=proc.wait()
        if code or not job['result'].is_file() or not job['result'].stat().st_size:
            raise RuntimeError(job['error'] or f'Export provider failed ({code})')
        if key and job['state']=='running':remember_build(key,source)
    except Exception as e:
        final={'state':'failed','stage':'failed','error':str(e)[:2000]}
    finally:
        with LOCK:
            if tree:tree.close()
            job.pop('tree',None)
            if job['state']=='cancelling':
                final={'state':'cancelled','stage':'cancelled','error':''}
                # Only discard partial results belonging to this cancelled job.
                for p in (job['result'],job['result'].with_suffix(job['result'].suffix+'.part')):
                    try:p.unlink(missing_ok=True)
                    except OSError:pass
            try:snap.unlink(missing_ok=True)
            except OSError:pass
            source=snap.parent/'native-source'
            if source.is_dir():
                try:
                    for name in ('latexmk.log','main.log','main.blg'):
                        log=source/name
                        if log.is_file():log.replace(snap.parent/name)
                except OSError as e:
                    # Keep the source until the compiler diagnostics can be recovered.
                    print('Export compiler log preservation:',e,flush=True)
                else:shutil.rmtree(source,ignore_errors=True)
            job.update(final)
            try:write_json(snap.parent/'job.json',public(job))
            except OSError as e:print('Export metadata:',e,flush=True)
            else:
                if job['state']=='complete':retire_previous_output(job)

def download(ident,workspace):
    if not isinstance(ident,str) or not re.fullmatch(r'[a-f0-9]{32}',ident):return None
    with LOCK:
        j=known_job(ident)
        if not j or j['workspace']!=workspace or j['state']!='complete':return None
        if not j['result'].is_file():return None
        return j['result'],j['filename']

def status(ident,workspace):
    if not isinstance(ident,str) or not re.fullmatch(r'[a-f0-9]{32}',ident):return None
    with LOCK:
        j=known_job(ident)
        return public(j) if j and j['workspace']==workspace else None

def cancel(ident,workspace):
    if not isinstance(ident,str) or not re.fullmatch(r'[a-f0-9]{32}',ident):return None
    with LOCK:
        j=known_job(ident)
        if not j or j['workspace']!=workspace:return None
        if j['state']=='running':
            if j.get('tree'):j['tree'].terminate()
            j.update(state='cancelling',stage='cancelling')
        return public(j)

