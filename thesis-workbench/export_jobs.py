"""Background document export through the built-in LaTeX converter."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import shutil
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

def listing(workspace,document,*,include_jobs=True):
    native=bool(document and Path(document).name=='main.tex')
    settings={} if native else export_settings(document)
    if not include_jobs:
        return {'enabled':bool(document),'settings':settings,
                'templates':latex_provider.catalog() if document and not native else [],
                'bundleEnabled':bool(document) and not native,'native':native,'jobs':[],'jobsDeferred':True}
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
            'templates':latex_provider.catalog() if document and not native else [],
            'bundleEnabled':bool(document) and not native,'native':native,'jobs':recent}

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

def stage_native_compile(owner, snapshot, directory):
    """Immutable compiler input from the saved native source, not a JSON export."""
    from tex_storage import LOCAL, checksum
    import tex_document as tex
    from workspace import replace_bytes
    store=owner._tex
    with owner.transaction() as saved:
        if owner.state()["revision"]!=snapshot["revision"]:
            raise ValueError("Document revision changed")
        files=store.text_map()
        original_files=dict(files)
        # Strict projection rejects unsupported native structural commands.
        if store.project_doc(files)!=saved:
            raise ValueError("Native sources changed during compilation snapshot")
        # Validate every active body with the existing formula policy. In
        # particular, remote-origin formulas must not gain native privileges.
        token=latex_provider.SHARED_MATH.set(bool(saved.get("remoteEdited")))
        try:
            headings=tex.native_headings(files["main.tex"].decode("utf-8"))
            mapping=tex.paths_by_id(files)
            for node in saved["thesis"]:
                if tex.encode_section(node,headings).encode("utf-8")!=files[mapping[node["id"]]]:
                    raise ValueError("Noncanonical section requires import before compilation")
            tex.encode_title(saved.get("title","PaperEditer"))
        finally:latex_provider.SHARED_MATH.reset(token)
        # Native entry/layout are restricted to the managed template. Never
        # compile a modified arbitrary preamble or an injected layout macro.
        main=files["main.tex"].decode("utf-8")
        template=tex.project_template(main)
        expected_layout=tex.read_text(tex.ROOT/"figure-layout.tex").replace("\r\n","\n").encode("utf-8")
        if files["figure-layout.tex"]!=expected_layout:raise ValueError("Unsupported figure layout; import required")
        # Compatibility for already-created v1 books: add bibliography to
        # the isolated build tree only. No section source is regenerated.
        if template=="legacy-book":
            files["main.tex"]=main.replace(tex.PREAMBLE,tex.BOOK_PREAMBLE,1).replace(tex.END,tex.TEMPLATES["book"][2]).encode("utf-8")
            files["refs.bib"]=latex_provider.bibliography(saved).encode("utf-8")
        for name,data in files.items():
            if name in ("main.tex","figure-layout.tex","refs.bib") or name.startswith("sections/"):
                replace_bytes(directory/name,data)
        for name,path in saved["assets"].items():
            target=store.path("figures/"+name)
            data=target.read_bytes()
            digest=saved.get("assetHashes",{}).get(name)
            if digest and checksum(data)!=digest:raise ValueError("Image changed; refresh before compiling: "+name)
            if target.suffix.lower() not in (".png",".jpg",".jpeg"):
                raise ValueError("Native compilation currently supports PNG and JPEG: "+name)
            replace_bytes(directory/"figures"/name,data)
        if store.text_map()!=original_files:
            raise ValueError("Native source changed while capturing compile input")


def start(workspace,document,snapshot,kind,owner=None,template=None,mapping=None):
    if collaboration.ACTOR.get() is not None:raise ValueError('Export is available only in the local editor')
    if kind not in ('pdf','latex','bundle'):raise ValueError('Invalid export format')
    native=bool(owner is not None and getattr(owner,'_tex',None) is not None)
    if native and kind!='pdf':raise ValueError('General TeX import/export is not implemented yet')
    command=builtin_command() if native else None
    if kind!='bundle' and not native:
        settings=export_settings(document)
        template=template or settings['template']
        mapping=settings['mappings'].get(template,{}) if mapping is None else mapping
        shared_content=False
        if owner is not None:
            with owner.transaction() as saved:
                shared_content=bool(saved.get('remoteEdited'))
        latex_provider.validate_mapping(template,mapping,snapshot['thesis'])
        snapshot={**snapshot,'latexTemplate':template,'latexMapping':mapping,'sharedContent':shared_content}
        if kind=='pdf':
            snapshot['pdfBuildCache']=str(user_dir()/'pdf-build-cache'/settings_path(document).stem/template)
        command=builtin_command()
    if kind=='bundle' and owner is None:raise ValueError('Bundle requires a document')
    with LOCK:
        if sum(j['state'] in ('running','cancelling') for j in JOBS.values())>=MAX_RUNNING:
            raise ValueError('An export is already running')
        if kind!='bundle' and not native:save_settings(document,template,mapping)
        ident=uuid.uuid4().hex
        directory=user_dir()/'exports'/ident
        directory.mkdir(parents=True,exist_ok=False)
        snap=directory/'snapshot.json'
        if native:
            source=directory/'native-source'
            stage_native_compile(owner,snapshot,source)
            snapshot={'revision':snapshot['revision'],'nativeSource':str(source)}
        snap.write_text(json.dumps(snapshot,ensure_ascii=False),encoding='utf-8')
        ext='pdf' if kind=='pdf' else 'zip'
        result=directory/('result.'+ext)
        stamp=datetime.now().strftime('%Y%m%d_%H%M%S')
        job=dict(id=ident,workspace=workspace,revision=snapshot['revision'],format=kind,
                 state='running',progress=0,stage='queued',warnings=[],error='',
                 created=datetime.now(timezone.utc).isoformat(),
                 filename=f'{Path(document).parent.name if native else ("review" if kind=="pdf" else "latex")}_{stamp}.{ext}',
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
            if (snap.parent/'native-source').is_dir():shutil.rmtree(snap.parent/'native-source',ignore_errors=True)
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

