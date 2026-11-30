"""Background document export through explicitly configured local providers.

The trusted configuration is installed by the local owner; no HTTP request
or document content can select an executable, output path, or shell command.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import uuid
from datetime import datetime, timezone

from local_runtime import user_dir
from document import path_key

LOCK=threading.RLock()
JOBS={}
MAX_RUNNING=1

def provider_for(document):
    config=user_dir()/'export-providers.json'
    if not config.is_file():return None
    records=json.loads(config.read_text(encoding='utf-8'))
    for record in records:
        if path_key(record['document'])!=path_key(document):continue
        command=record['command']
        if not isinstance(command,list) or len(command)<2 or not all(isinstance(x,str) for x in command):
            raise ValueError('Invalid export provider configuration')
        if not all(Path(x).is_absolute() and Path(x).is_file() for x in command[:2]):
            raise ValueError('Export provider executable or script is unavailable')
        return list(command)
    return None

def public(job):
    return {k:job[k] for k in ('id','workspace','revision','format','state','progress','stage','warnings','error','created','filename')}

def listing(workspace,document):
    enabled=bool(document and provider_for(document))
    with LOCK:
        jobs=[public(j) for j in JOBS.values() if j['workspace']==workspace]
    return {'enabled':enabled,'jobs':list(reversed(jobs))[:12]}

def start(workspace,document,snapshot,kind):
    if kind not in ('pdf','latex'):raise ValueError('Invalid export format')
    command=provider_for(document)
    if not command:raise ValueError('No export provider is configured for this document')
    with LOCK:
        if sum(j['state']=='running' for j in JOBS.values())>=MAX_RUNNING:
            raise ValueError('An export is already running')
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
        JOBS[ident]=job
        thread=threading.Thread(target=run,args=(job,command,snap),daemon=True)
        thread.start()
        return public(job)

def run(job,command,snap):
    try:
        kwargs={}
        if os.name=='nt':
            kwargs['creationflags']=subprocess.CREATE_NO_WINDOW|subprocess.BELOW_NORMAL_PRIORITY_CLASS
        env=os.environ.copy()
        env['PYTHONIOENCODING']='utf-8'
        with subprocess.Popen(command+['--snapshot',str(snap),'--format',job['format'],'--result',str(job['result'])],
                              cwd=str(Path(command[1]).parent),env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
                              text=True,encoding='utf-8',errors='replace',bufsize=1,**kwargs) as proc:
            # Log stage output locally; a browser refresh does not affect the process.
            with (snap.parent/'provider.log').open('w',encoding='utf-8') as log:
                for line in proc.stdout:
                    log.write(line);log.flush()
                    try:event=json.loads(line)
                    except (ValueError,TypeError):continue
                    if not isinstance(event,dict):continue
                    with LOCK:
                        n=event.get('progress')
                        if type(n) in (int,float):job['progress']=max(job['progress'],min(99,max(0,int(n))))
                        if isinstance(event.get('stage'),str):job['stage']=event['stage'][:80]
                        if isinstance(event.get('warnings'),list):job['warnings']=[str(x)[:300] for x in event['warnings'][:100]]
                        if isinstance(event.get('error'),str):job['error']=event['error'][:2000]
                code=proc.wait()
        if code or not job['result'].is_file() or not job['result'].stat().st_size:
            raise RuntimeError(job['error'] or f'Export provider failed ({code})')
        with LOCK:
            job.update(state='complete',progress=100,stage='complete')
    except Exception as e:
        with LOCK:job.update(state='failed',stage='failed',error=str(e)[:2000])
    finally:
        # No saved manuscript snapshot is needed once the provider has exited.
        try:snap.unlink(missing_ok=True)
        except OSError:pass

def download(ident,workspace):
    if not re.fullmatch(r'[a-f0-9]{32}',ident):return None
    with LOCK:
        j=JOBS.get(ident)
        if not j or j['workspace']!=workspace or j['state']!='complete':return None
        if not j['result'].is_file():return None
        return j['result'],j['filename']

