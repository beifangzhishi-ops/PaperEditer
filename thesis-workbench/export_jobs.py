"""Background document export through the built-in LaTeX converter."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import contextvars
import uuid
from datetime import datetime, timezone

from local_runtime import user_dir, write_json
from document import path_key
from bundles import write_bundle, stamp as bundle_stamp
from export_process import ProcessTree
import latex_provider
import collaboration

LOCK=threading.RLock()
JOBS={}
MAX_RUNNING=1

def settings_path(document):
    key=hashlib.sha256(path_key(document).encode('utf-8')).hexdigest()
    return user_dir()/'latex-mappings'/(key+'.json')

def export_settings(document):
    if not document:return {'template':'article','mappings':{}}
    path=settings_path(document)
    if not path.is_file():return {'template':'article','mappings':{}}
    value=json.loads(path.read_text(encoding='utf-8'))
    if value.get('template') not in latex_provider.IDS or not isinstance(value.get('mappings'),dict):
        raise ValueError('Invalid LaTeX export settings')
    return value

def save_settings(document,template,mapping):
    value=export_settings(document)
    value['template']=template
    value['mappings'][template]=mapping
    write_json(settings_path(document),value)

def builtin_command():
    if getattr(sys,'frozen',False):
        return [str(Path(sys.executable).with_name('paperedit.exe')),'--internal-latex-export']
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
        if job['id']!=ident or job['format'] not in ('pdf','latex','bundle') or job['state'] not in ('complete','failed','cancelled'):return None
        job=public(job)
        job['result']=directory/('result.pdf' if job['format']=='pdf' else 'result.zip')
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

def listing(workspace,document):
    settings=export_settings(document)
    with LOCK:
        jobs=all_jobs()
        rows=[public(j) for j in jobs.values() if j['workspace']==workspace]
    rows.sort(key=lambda j:j['created'],reverse=True)
    # PDF and LaTeX are replaceable outputs; document bundles are versions.
    latest_outputs=set()
    visible=[]
    for row in rows:
        kind=row['format']
        if row['state']=='complete' and kind in ('pdf','latex'):
            if kind in latest_outputs:continue
            latest_outputs.add(kind)
        visible.append(row)
    rows=visible
    recent=rows[:12]
    # Cancellation/failure history must never displace the last usable export.
    for kind in ('pdf','latex','bundle'):
        latest=next((j for j in rows if j['format']==kind and j['state']=='complete'),None)
        if latest and latest not in recent:recent.append(latest)
    return {'enabled':bool(document),'settings':settings,
            'templates':latex_provider.catalog() if document else [],
            'bundleEnabled':bool(document),'jobs':recent}

def retire_previous_output(job):
    # Called only after the new successful result and its metadata are durable.
    # Keep other formats, workspaces and document bundles untouched.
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

def start(workspace,document,snapshot,kind,owner=None,template=None,mapping=None):
    if kind not in ('pdf','latex','bundle'):raise ValueError('Invalid export format')
    command=None
    if kind!='bundle':
        settings=export_settings(document)
        template=template or settings['template']
        mapping=settings['mappings'].get(template,{}) if mapping is None else mapping
        # A public edit must not later be compiled with unrestricted local
        # privileges. Keep the restriction after the listener is disabled.
        shared_content=collaboration.ACTOR.get() is not None
        if owner is not None:
            with owner.transaction() as saved:
                shared_content=shared_content or bool(saved.get('remoteEdited'))
        if kind=='pdf' and shared_content:
            raise ValueError('PDF compilation of shared content requires an isolated TeX runtime; export a LaTeX package instead')
        latex_provider.validate_mapping(template,mapping,snapshot['thesis'])
        # Do not let a public export replace the trusted local template settings.
        snapshot={**snapshot,'latexTemplate':template,'latexMapping':mapping}
        command=builtin_command()
    if kind=='bundle' and owner is None:raise ValueError('Bundle requires a document')
    with LOCK:
        if sum(j['state'] in ('running','cancelling') for j in JOBS.values())>=MAX_RUNNING:
            raise ValueError('An export is already running')
        if kind!='bundle' and collaboration.ACTOR.get() is None:save_settings(document,template,mapping)
        ident=uuid.uuid4().hex
        directory=user_dir()/'exports'/ident
        directory.mkdir(parents=True,exist_ok=False)
        snap=directory/'snapshot.json'
        snap.write_text(json.dumps(snapshot,ensure_ascii=False),encoding='utf-8')
        ext='pdf' if kind=='pdf' else 'zip'
        result=directory/('result.'+ext)
        stamp=datetime.now().strftime('%Y%m%d_%H%M%S')
        job=dict(id=ident,workspace=workspace,revision=snapshot['revision'],format=kind,
                 state='running',progress=0,stage='queued',warnings=[],error='',
                 created=datetime.now(timezone.utc).isoformat(),
                 filename=f'{"review" if kind=="pdf" else "latex"}_{stamp}.{ext}',
                 result=result)
        if kind=='bundle':
            timestamp=bundle_stamp()
            job['filename']=Path(document).stem+'_'+timestamp.replace(' ','_').replace(':','-')+'.zip'
            ctx=contextvars.copy_context()
            thread=threading.Thread(target=ctx.run,args=(run_bundle,job,owner,snap,snapshot['commit'],timestamp),daemon=True)
        else:
            thread=threading.Thread(target=run,args=(job,command,snap),daemon=True)
        JOBS[ident]=job
        thread.start()
        return public(job)

def start_document(doc,expected,kind,template=None,mapping=None):
    with doc.transaction() as saved:
        current=doc.state()
        if expected!=current['revision']:raise ValueError('Document revision changed; synchronize before exporting')
        snapshot={k:saved[k] for k in ('thesis','assets','sources')}
        snapshot['assetHashes']=saved.get('assetHashes',{})
        snapshot['revision']=current['revision']
        if kind=='bundle':snapshot={'revision':current['revision'],'document':saved,'commit':doc.history.head()}
        return start(doc.id,str(doc.filename),snapshot,kind,doc,template=template,mapping=mapping)

def run_bundle(job,owner,snap,oid,timestamp):
    final={'state':'complete','progress':100,'stage':'complete'}
    def cancelled():
        with LOCK:return job['state']=='cancelling'
    def progress(n):
        with LOCK:
            if job['state']=='running':job.update(progress=n,stage='compressing')
    try:
        write_bundle(json.loads(snap.read_bytes())['document'],job['result'],oid,timestamp,cancelled,progress)
        with owner.transaction():
            with LOCK:
                if job['state']=='cancelling':raise InterruptedError('Cancelled')
                owner.history.export_tag(oid,timestamp)
                # Publish the completed result and marker together while
                # cancellation is excluded by the job lock.
                snap.unlink(missing_ok=True)
                job.update(final)
                write_json(snap.parent/'job.json',public(job))
                return
    except Exception as e:
        final={'state':'failed','stage':'failed','error':str(e)[:2000]}
    finally:
        with LOCK:
            if job['state']=='complete' and final['state']=='complete':return
            if job['state']=='cancelling':final={'state':'cancelled','stage':'cancelled','error':''}
            if final['state']!='complete':job['result'].unlink(missing_ok=True)
            snap.unlink(missing_ok=True)
            job.update(final)
            write_json(snap.parent/'job.json',public(job))

def run(job,command,snap):
    final={'state':'complete','progress':100,'stage':'complete'}
    tree=None
    try:
        env=os.environ.copy()
        env['PYTHONIOENCODING']='utf-8'
        if command[1]=='--internal-latex-export':env['PYINSTALLER_RESET_ENVIRONMENT']='1'
        with LOCK:
            if job['state']=='cancelling':return
            cwd=Path(command[0]).parent if command[1]=='--internal-latex-export' else Path(command[1]).parent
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

