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

