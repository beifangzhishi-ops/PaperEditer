"""Background document export through the built-in LaTeX converter."""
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
PREPARING=set()

def builtin_command():
    if getattr(sys,'frozen',False):
        return [str(Path(sys.executable).with_name('PaperEditer-LaTeX-Worker.exe'))]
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

def stage_native_compile(owner, snapshot, directory):
    """Copy saved native compilation sources byte-for-byte into an isolated tree."""
    from tex_storage import checksum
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
                encoded=tex.encode_section(node,headings)
                path=mapping[node["id"]]
                source=files[path].decode("utf-8")
                if not tex.equivalent_generated_table(source,encoded):
                    raise ValueError("Unsupported section source before compilation")
                # Apply current table widths in the export copy only.
                if source != encoded and r"\begin{PEtable}" in source:
                    files[path]=encoded.encode("utf-8")
            tex.encode_title(saved.get("title","PaperEditer"))
        finally:latex_provider.SHARED_MATH.reset(token)
        # Custom preambles and layout are local trusted template source;
        # public replicas cannot supply or modify either of these files.
        main=files["main.tex"].decode("utf-8")
        template=tex.project_template(main)
        expected_layout=tex.read_text(tex.ROOT/"figure-layout.tex").replace("\r\n","\n").encode("utf-8")
        if template!="custom" and files["figure-layout.tex"]!=expected_layout:raise ValueError("Unsupported figure layout; import required")
        for name,data in files.items():
            if name in ("main.tex","figure-layout.tex","refs.bib") or name.startswith(("sections/","template/")):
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


def start(workspace,document,snapshot,kind,owner=None):
    if collaboration.ACTOR.get() is not None:raise ValueError('Export is available only in the local editor')
    if kind!='pdf' or owner is None or getattr(owner,'_tex',None) is None:
        raise ValueError('A PeTeX project and PDF format are required')
    command=builtin_command()
    with LOCK:
        if len(PREPARING)+sum(j['state'] in ('running','cancelling') for j in JOBS.values())>=MAX_RUNNING:
            raise ValueError('An export is already running')
        ident=uuid.uuid4().hex
        PREPARING.add(ident)
    directory=user_dir()/'exports'/ident
    try:
        directory.mkdir(parents=True,exist_ok=False)
        snap=directory/'snapshot.json'
        source=directory/'native-source'
        stage_native_compile(owner,snapshot,source)
        snapshot={'revision':snapshot['revision'],'nativeSource':str(source)}
        snap.write_text(json.dumps(snapshot,ensure_ascii=False),encoding='utf-8')
        result=directory/'result.pdf'
        stamp=datetime.now().strftime('%Y%m%d_%H%M%S')
        job=dict(id=ident,workspace=workspace,revision=snapshot['revision'],format=kind,
                 state='running',progress=0,stage='queued',warnings=[],error='',
                 created=datetime.now(timezone.utc).isoformat(),
                 filename=f'{Path(document).parent.name}_{stamp}.pdf',
                 result=result)
        thread=threading.Thread(target=run,args=(job,command,snap),daemon=True)
        with LOCK:
            PREPARING.discard(ident)
            JOBS[ident]=job
            thread.start()
            return public(job)
    except BaseException:
        with LOCK:JOBS.pop(ident,None)
        shutil.rmtree(directory,ignore_errors=True)
        raise
    finally:
        with LOCK:PREPARING.discard(ident)

def run(job,command,snap):
    final={'state':'complete','progress':100,'stage':'complete'}
    tree=None
    try:
        env=os.environ.copy()
        env['PYTHONIOENCODING']='utf-8'
        if len(command)==1:env['PYINSTALLER_RESET_ENVIRONMENT']='1'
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

