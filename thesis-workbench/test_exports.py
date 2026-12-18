import json
import sys
import threading
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from http.client import HTTPConnection

import export_jobs
import server
from document import Document

class ExportTests(unittest.TestCase):
    @staticmethod
    def stage_fixture(owner,snapshot,directory):
        directory.mkdir()
        (directory/'fixture.json').write_text(json.dumps(snapshot),encoding='utf-8')

    @staticmethod
    def fixture_owner():
        from types import SimpleNamespace
        return SimpleNamespace(_tex=True)

    def test_failed_native_snapshot_leaves_no_source_copy(self):
        from types import SimpleNamespace
        with TemporaryDirectory(prefix='native-export-failure-',dir=Path(__file__).parent) as tmp:
            root=Path(tmp)
            def fail(owner,snapshot,directory):
                directory.mkdir(parents=True)
                (directory/'main.tex').write_text('test source',encoding='utf-8')
                raise ValueError('snapshot rejected')
            with patch.object(export_jobs,'user_dir',return_value=root),patch.object(export_jobs,'JOBS',{}),patch.object(export_jobs,'stage_native_compile',side_effect=fail):
                job=export_jobs.start('fiction',root/'main.tex',{'revision':'r'},'pdf',self.fixture_owner())
                state=self.wait_for_job(job,'fiction')
                self.assertEqual(state['state'],'failed')
                self.assertIn('snapshot rejected',state['error'])
                self.assertFalse((root/'exports'/job['id']/'native-source').exists())

    def wait_for_job(self,job,workspace):
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:
            state=export_jobs.status(job['id'],workspace)
            if state['state'] not in ('running','cancelling'):return state
            time.sleep(.02)
        self.fail('Job did not finish')

    def test_preparing_export_is_visible_and_cancellable(self):
        with TemporaryDirectory() as tmp:
            root=Path(tmp)
            entered=threading.Event();release=threading.Event()
            def stage(*args):
                entered.set()
                if not release.wait(5):raise RuntimeError("Snapshot test timeout")
            with patch.object(export_jobs,'user_dir',return_value=root),patch.object(export_jobs,'JOBS',{}),patch.object(export_jobs,'stage_native_compile',side_effect=stage),patch.object(export_jobs,'ProcessTree') as provider:
                job=export_jobs.start('a',root/'main.tex',{'revision':'r'},'pdf',self.fixture_owner())
                try:
                    self.assertTrue(entered.wait(2))
                    self.assertEqual(export_jobs.status(job['id'],'a')['stage'],'snapshot')
                    self.assertEqual(export_jobs.listing('b',root/'main.tex')['jobs'],[])
                    with self.assertRaisesRegex(ValueError,'already running'):
                        export_jobs.start('b',root/'main.tex',{'revision':'r'},'pdf',self.fixture_owner())
                    export_jobs.cancel(job['id'],'a')
                finally:release.set()
                self.assertEqual(self.wait_for_job(job,'a')['state'],'cancelled')
                provider.assert_not_called()

    def test_private_figure_reuse_and_invalidation(self):
        with TemporaryDirectory() as tmp:
            root=Path(tmp)
            cache=root/'cache'
            cache.mkdir()
            original=root/'original'
            original.write_bytes(b'first')
            used=set()
            def stage(name):
                export_jobs.stage_figure(root/name,original.read_bytes(),cache,used)
            stage('one')
            self.assertFalse(original.samefile(root/'one'))
            stage('two')
            self.assertTrue((root/'two').samefile(root/'one'))
            original.write_bytes(b'other')
            stage('three')
            self.assertEqual((root/'one').read_bytes(),b'first')
            self.assertEqual((root/'three').read_bytes(),b'other')
            (root/'three').write_bytes(b'bad')
            stage('four')
            self.assertEqual((root/'four').read_bytes(),b'other')
            with patch.object(export_jobs.os,'link',side_effect=OSError):
                stage('five')
            self.assertEqual((root/'five').read_bytes(),b'other')

    def test_warm_build_is_scoped_and_consumed(self):
        from types import SimpleNamespace
        with TemporaryDirectory() as tmp,patch.object(export_jobs,'last_build',None):
            root=Path(tmp)
            owner=SimpleNamespace(_tex=SimpleNamespace(root=root))
            def key(body=b'one',bib=b'a'):
                return export_jobs.build_key(owner,{'sections/a.tex':body,'refs.bib':bib})
            for name in ('main.aux','main.pdf','main.xdv'):
                (root/name).write_bytes(b'old')
            export_jobs.remember_build(key(),root)
            out=root/'next'
            out.mkdir()
            export_jobs.restore_build(key(bib=b'b'),out)
            self.assertFalse(list(out.iterdir()))
            export_jobs.restore_build(key(body=b'two'),out)
            self.assertEqual(list(out.iterdir()),[out/'main.aux'])
            self.assertIsNone(export_jobs.last_build)

    def test_reject_legacy_export(self):
        with self.assertRaisesRegex(ValueError,'PeTeX'):
            export_jobs.start('old',Path('old.json'),{'revision':'r'},'pdf')
        with self.assertRaisesRegex(ValueError,'PDF'):
            export_jobs.start('native',Path('main.tex'),{'revision':'r'},'latex',self.fixture_owner())


    def test_builtin_provider_uses_python_script(self):
        command = export_jobs.builtin_command()
        self.assertEqual(Path(command[1]), Path(export_jobs.latex_provider.__file__).resolve())
        self.assertTrue(Path(command[0]).is_file())

    def test_replace_only_successful_output_of_same_format_and_workspace(self):
        with TemporaryDirectory(prefix='replace-export-test-',dir=Path(__file__).parent) as tmp:
            root=Path(tmp);doc=root/'fiction'/'main.tex';provider=root/'provider.py'
            provider.write_text("""import argparse,json,time
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('--snapshot');p.add_argument('--format');p.add_argument('--result')
a=p.parse_args()
source=Path(a.snapshot).parent/'native-source'
s=json.loads((source/'fixture.json').read_text(encoding='utf-8'))
for name in ('latexmk.log','main.log','main.blg'):
    (source/name).write_text(s['revision']+name,encoding='utf-8')
time.sleep(.5)
if s.get('fail'):raise SystemExit(1)
Path(a.result).write_text(s['revision'],encoding='utf-8')
""",encoding='utf-8')
            def seed(i,kind,workspace='fiction'):
                ident=f'{i:032x}';directory=root/'exports'/ident;directory.mkdir(parents=True)
                result=directory/('result.pdf' if kind=='pdf' else 'result.zip');result.write_text(str(i),encoding='utf-8')
                job=dict(id=ident,workspace=workspace,revision=str(i),format=kind,state='complete',progress=100,stage='complete',warnings=[],error='',created=f'2026-01-{i:02d}T00:00:00Z',filename=result.name)
                (directory/'job.json').write_text(json.dumps(job),encoding='utf-8')
                return ident,result
            old_pdf,old_path=seed(1,'pdf')
            previous_pdf,previous_path=seed(2,'pdf')
            old_tex,old_tex_path=seed(3,'latex')
            bundle1,bundle1_path=seed(4,'bundle')
            bundle2,bundle2_path=seed(5,'bundle')
            other_pdf,other_path=seed(6,'pdf','other')
            with patch.object(export_jobs,'user_dir',return_value=root),patch.object(export_jobs,'JOBS',{}),patch.object(export_jobs,'builtin_command',return_value=[sys.executable,str(provider)]),patch.object(export_jobs,'stage_native_compile',side_effect=self.stage_fixture):
                def completed(kind):
                    return [j['id'] for j in export_jobs.listing('fiction',doc)['jobs'] if j['state']=='complete' and j['format']==kind]
                def wait(job):
                    until=time.monotonic()+10
                    while time.monotonic()<until:
                        state=export_jobs.status(job['id'],'fiction')['state']
                        if state not in ('running','cancelling'):return state
                        time.sleep(.05)
                    self.fail('Export did not finish')
                self.assertEqual(completed('pdf'),[previous_pdf])
                self.assertEqual(completed('bundle'),[])
                failed=export_jobs.start('fiction',doc,{'thesis':[],'revision':'failed','fail':True},'pdf',self.fixture_owner())
                self.assertEqual(completed('pdf'),[previous_pdf])
                self.assertEqual(wait(failed),'failed')
                for name in ('latexmk.log','main.log','main.blg'):
                    self.assertEqual((root/'exports'/failed['id']/name).read_text(encoding='utf-8'),'failed'+name)
                self.assertFalse((root/'exports'/failed['id']/'native-source').exists())
                self.assertTrue(previous_path.is_file())
                cancelled=export_jobs.start('fiction',doc,{'thesis':[],'revision':'cancelled'},'pdf',self.fixture_owner())
                export_jobs.cancel(cancelled['id'],'fiction')
                self.assertEqual(wait(cancelled),'cancelled')
                self.assertTrue(previous_path.is_file())
                new_pdf=export_jobs.start('fiction',doc,{'thesis':[],'revision':'new-pdf'},'pdf',self.fixture_owner())
                self.assertEqual(completed('pdf'),[previous_pdf])
                self.assertEqual(export_jobs.download(previous_pdf,'fiction')[0],previous_path)
                self.assertEqual(wait(new_pdf),'complete')
                for name in ('latexmk.log','main.log','main.blg'):
                    self.assertEqual((root/'exports'/new_pdf['id']/name).read_text(encoding='utf-8'),'new-pdf'+name)
                    self.assertTrue((root/'exports'/failed['id']/name).is_file())
                self.assertFalse((root/'exports'/new_pdf['id']/'native-source').exists())
                self.assertEqual(completed('pdf'),[new_pdf['id']])
                self.assertFalse(old_path.exists())
                self.assertFalse(previous_path.exists())
                self.assertIsNone(export_jobs.download(previous_pdf,'fiction'))
                self.assertEqual(completed('latex'),[])
                self.assertTrue(old_tex_path.exists())
                export_jobs.JOBS.clear()
                self.assertEqual(completed('pdf'),[new_pdf['id']])
                self.assertEqual(completed('bundle'),[])
                self.assertTrue(all(p.is_file() for p in (bundle1_path,bundle2_path,other_path)))
                self.assertEqual(export_jobs.download(other_pdf,'other')[0],other_path)

    def test_latest_success_survives_cancelled_history(self):
        with TemporaryDirectory(prefix='history-test-',dir=Path(__file__).parent) as tmp:
            root=Path(tmp);rows={}
            for i in range(16):
                ident=f'{i:032x}'
                rows[ident]=dict(id=ident,workspace='fiction',revision=str(i),format='pdf',state='complete' if i==0 else 'cancelled',progress=100,stage='complete' if i==0 else 'cancelled',warnings=[],error='',created=f'2026-11-{i+1:02d}T00:00:00Z',filename=f'{i}.pdf')
            with patch.object(export_jobs,'user_dir',return_value=root),patch.object(export_jobs,'JOBS',rows):
                listed=export_jobs.listing('fiction',None)['jobs']
                self.assertIn(rows['0'*32],listed)

    def test_cancel_process_tree(self):
        with TemporaryDirectory(prefix='cancel-test-',dir=Path(__file__).parent) as tmp:
            root=Path(tmp);doc=root/'fiction'/'main.tex';provider=root/'provider.py';beat=root/'heartbeat'
            child="from pathlib import Path\nimport time,sys\np=Path(sys.argv[1])\nwhile True:\n p.write_text(str(time.monotonic()));time.sleep(.05)\n"
            provider.write_text('import subprocess,sys,time,json\nfrom pathlib import Path\nsubprocess.Popen([sys.executable,"-c",'+repr(child)+','+repr(str(beat))+'])\nprint(json.dumps(dict(progress=30,stage="compiling")),flush=True)\ntime.sleep(60)\n',encoding='utf-8')
            with patch.object(export_jobs,'user_dir',return_value=root),patch.object(export_jobs,'JOBS',{}),patch.object(export_jobs,'builtin_command',return_value=[sys.executable,str(provider)]),patch.object(export_jobs,'stage_native_compile',side_effect=self.stage_fixture):
                job=export_jobs.start('fiction',doc,{'revision':'saved','thesis':[]},'pdf',self.fixture_owner())
                ident=job['id']
                try:
                    deadline=time.monotonic()+10
                    while not beat.exists() and time.monotonic()<deadline:time.sleep(.05)
                    self.assertTrue(beat.exists(),export_jobs.status(ident,'fiction'))
                    self.assertIsNone(export_jobs.cancel(ident,'other'))
                    self.assertIn(export_jobs.cancel(ident,'fiction')['state'],('cancelling','cancelled'))
                    deadline=time.monotonic()+10
                    while export_jobs.status(ident,'fiction')['state']=='cancelling' and time.monotonic()<deadline:time.sleep(.05)
                    self.assertEqual(export_jobs.status(ident,'fiction')['state'],'cancelled')
                    before=beat.read_bytes();time.sleep(.3);self.assertEqual(beat.read_bytes(),before)
                    self.assertIsNone(export_jobs.download(ident,'fiction'))
                    export_jobs.JOBS.clear()
                    self.assertEqual(export_jobs.status(ident,'fiction')['state'],'cancelled')
                finally:export_jobs.cancel(ident,'fiction')

    def test_download_ranges(self):
        with TemporaryDirectory(prefix='range-test-',dir=Path(__file__).parent) as tmp:
            path=Path(tmp)/'result.pdf';data=bytes(range(256))*100;path.write_bytes(data)
            with patch.object(server,'workspace_info',return_value={'id':'fiction'}),patch.object(export_jobs,'download',return_value=(path,'test.pdf')),patch.object(server,'STOPPING',False):
                with server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
                    thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
                    def request(method,headers=None):
                        conn=HTTPConnection('127.0.0.1',http.server_port,timeout=5)
                        try:
                            conn.request(method,'/api/exports/download/abc?workspace=fiction',headers=headers or {})
                            res=conn.getresponse();return res.status,dict(res.getheaders()),res.read()
                        finally:conn.close()
                    try:
                        code,h,body=request('GET');self.assertEqual((code,body),(200,data));self.assertEqual(h['X-Accel-Buffering'],'no');self.assertEqual(h['Accept-Ranges'],'bytes')
                        code,h,body=request('GET',{'Range':'bytes=5-14'});self.assertEqual((code,body),(206,data[5:15]));self.assertEqual(h['Content-Range'],f'bytes 5-14/{len(data)}')
                        self.assertEqual(request('GET',{'Range':'bytes=-10'})[2],data[-10:])
                        self.assertEqual(request('GET',{'Range':'bytes=999999-'})[0],416)
                        code,h,body=request('HEAD');self.assertEqual((code,body),(200,b''));self.assertEqual(h['Content-Length'],str(len(data)))
                    finally:http.shutdown();thread.join(5)

    def test_background_snapshot_and_download(self):
        with TemporaryDirectory(prefix='export-test-',dir=Path(__file__).parent) as tmp:
            root=Path(tmp)
            doc=root/'fiction'/'main.tex'
            provider=root/'provider.py'
            provider.write_text("""import argparse,json,time
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('--snapshot');p.add_argument('--format');p.add_argument('--result')
a=p.parse_args()
print(json.dumps({'progress':30,'stage':'compiling'}),flush=True)
time.sleep(1)
s=json.loads((Path(a.snapshot).parent/'native-source'/'fixture.json').read_text(encoding='utf-8'))
Path(a.result).write_text(s['thesis'][0]['body'],encoding='utf-8')
print(json.dumps({'progress':100,'stage':'complete','warnings':['example-ref']}),flush=True)
""",encoding='utf-8')
            with patch.object(export_jobs,'user_dir',return_value=root),patch.object(export_jobs,'JOBS',{}),patch.object(export_jobs,'builtin_command',return_value=[sys.executable,str(provider)]),patch.object(export_jobs,'stage_native_compile',side_effect=self.stage_fixture):
                snapshot={'revision':'example-rev','thesis':[{'body':'original'}],'assets':{},'sources':{},'assetHashes':{}}
                started=time.monotonic()
                job=export_jobs.start('fiction',doc,snapshot,'pdf',self.fixture_owner())
                self.assertLess(time.monotonic()-started,.8)
                self.assertEqual(job['state'],'running')
                snapshot['thesis'][0]['body']='edited later'
                with self.assertRaisesRegex(ValueError,'already running'):
                    export_jobs.start('fiction',doc,snapshot,'pdf',self.fixture_owner())
                self.assertIsNone(export_jobs.download(job['id'],'other'))
                self.assertTrue(export_jobs.listing('other',root/'other'/'main.tex')['enabled'])
                deadline=time.monotonic()+15
                while time.monotonic()<deadline:
                    state=export_jobs.listing('fiction',doc)['jobs'][0]
                    if state['state']!='running':break
                    time.sleep(.05)
                self.assertEqual(state['state'],'complete',state)
                self.assertEqual(state['progress'],100)
                self.assertEqual(state['warnings'],['example-ref'])
                self.assertEqual(export_jobs.download(job['id'],'fiction')[0].read_text(encoding='utf-8'),'original')
                self.assertFalse((root/'exports'/job['id']/'snapshot.json').exists())
                self.assertIsNone(export_jobs.download(job['id'],'other'))
                self.assertIsNone(export_jobs.download('../foo','fiction'))
                export_jobs.JOBS.clear()
                self.assertEqual(export_jobs.status(job['id'],'fiction')['state'],'complete')
                self.assertEqual(export_jobs.download(job['id'],'fiction')[0].read_text(encoding='utf-8'),'original')

    def test_api_rejects_stale_revision_and_cross_workspace(self):
        # Synthetic document transaction; no production workspace is opened.
        class FakeDocument:
            id='fiction'
            filename=Path('fiction/main.tex').resolve()
            _native_buffer=True
            def native_state(self,**kwargs):return {'revision':'saved'}
        fake=FakeDocument()
        with patch.object(server,'Document',FakeDocument),patch.object(server,'PACKAGE',fake),patch.object(server,'WORKSPACE_ERROR',None),patch.object(server,'STOPPING',False),patch.object(export_jobs,'start',return_value={'id':'job','state':'running'}) as start:
            with server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
                thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
                def post(revision,workspace):
                    conn=HTTPConnection('127.0.0.1',http.server_port,timeout=5)
                    try:
                        conn.request('POST','/api/exports',json.dumps({'revision':revision,'format':'pdf'}),{'Content-Type':'application/json','X-PaperEditer-Workspace':workspace})
                        response=conn.getresponse();response.read();return response.status
                    finally:conn.close()
                try:
                    self.assertEqual(post('older','fiction'),409)
                    self.assertEqual(post('saved','other'),409)
                    self.assertEqual(post('saved','fiction'),202)
                    start.assert_called_once()
                    self.assertEqual(start.call_args.args[2]['revision'],'saved')
                finally:http.shutdown();thread.join(5)

if __name__=='__main__':unittest.main()

