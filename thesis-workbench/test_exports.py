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
            root=Path(tmp);doc=root/'fiction.json';provider=root/'provider.py';beat=root/'heartbeat'
            child="from pathlib import Path\nimport time,sys\np=Path(sys.argv[1])\nwhile True:\n p.write_text(str(time.monotonic()));time.sleep(.05)\n"
            provider.write_text('import subprocess,sys,time,json\nfrom pathlib import Path\nsubprocess.Popen([sys.executable,"-c",'+repr(child)+','+repr(str(beat))+'])\nprint(json.dumps(dict(progress=30,stage="compiling")),flush=True)\ntime.sleep(60)\n',encoding='utf-8')
            (root/'export-providers.json').write_text(json.dumps([{'document':str(doc),'command':[sys.executable,str(provider)]}]),encoding='utf-8')
            with patch.object(export_jobs,'user_dir',return_value=root),patch.object(export_jobs,'JOBS',{}):
                job=export_jobs.start('fiction',doc,{'revision':'saved','thesis':[]},'pdf')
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
            doc=root/'fiction.json'
            provider=root/'provider.py'
            provider.write_text("""import argparse,json,time
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('--snapshot');p.add_argument('--format');p.add_argument('--result')
a=p.parse_args()
print(json.dumps({'progress':30,'stage':'compiling'}),flush=True)
time.sleep(1)
s=json.loads(Path(a.snapshot).read_text(encoding='utf-8'))
Path(a.result).write_text(s['thesis'][0]['body'],encoding='utf-8')
print(json.dumps({'progress':100,'stage':'complete','warnings':['example-ref']}),flush=True)
""",encoding='utf-8')
            (root/'export-providers.json').write_text(json.dumps([{'document':str(doc),'command':[sys.executable,str(provider)]}]),encoding='utf-8')
            with patch.object(export_jobs,'user_dir',return_value=root),patch.object(export_jobs,'JOBS',{}):
                snapshot={'revision':'example-rev','thesis':[{'body':'original'}],'assets':{},'sources':{},'assetHashes':{}}
                started=time.monotonic()
                job=export_jobs.start('fiction',doc,snapshot,'pdf')
                self.assertLess(time.monotonic()-started,.8)
                self.assertEqual(job['state'],'running')
                snapshot['thesis'][0]['body']='edited later'
                with self.assertRaisesRegex(ValueError,'already running'):
                    export_jobs.start('fiction',doc,snapshot,'latex')
                self.assertIsNone(export_jobs.download(job['id'],'other'))
                self.assertFalse(export_jobs.listing('other',root/'other.json')['enabled'])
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
        from contextlib import contextmanager
        class FakeDocument:
            id='fiction'
            filename=Path('fiction.json').resolve()
            def state(self):return {'revision':'saved'}
            @contextmanager
            def transaction(self):
                yield {'thesis':[],'assets':{},'sources':{},'assetHashes':{}}
        fake=FakeDocument()
        with patch.object(server,'Document',FakeDocument),patch.object(server,'PACKAGE',fake),patch.object(server,'WORKSPACE_ERROR',None),patch.object(server,'STOPPING',False),patch.object(export_jobs,'start',return_value={'id':'job','state':'running'}) as start:
            with server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
                thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
                def post(revision,workspace):
                    conn=HTTPConnection('127.0.0.1',http.server_port,timeout=5)
                    try:
                        conn.request('POST','/api/exports',json.dumps({'revision':revision,'format':'latex'}),{'Content-Type':'application/json','X-PaperEditer-Workspace':workspace})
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

