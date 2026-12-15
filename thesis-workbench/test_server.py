import os
import tempfile
import json
from http.client import HTTPConnection
import threading
import urllib.request
import urllib.error
import urllib.parse
import unittest
from pathlib import Path
from unittest.mock import patch

import server


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix=".test-native-service-")
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        scope=patch.dict(os.environ,{"PAPEREDITER_HISTORY_DIR":str(self.root/"history"),"PAPEREDITER_USER_DIR":str(self.root/"profile")})
        scope.start();self.addCleanup(scope.stop)
        for name,value in (("CONFIG",self.root/"settings.json"),("PACKAGE",None),("PUBLIC_DOCS",{}),("WORKSPACE_ERROR",None),("STOPPING",False)):
            ctx=patch.object(server,name,value);ctx.start();self.addCleanup(ctx.stop)

    def test_stop_drains_posts_even_if_client_disconnects(self):
        entered=threading.Event();release=threading.Event();stopping=threading.Event()
        original=server.Handler.respond
        def respond(handler,code,data,*args,**kwargs):
            if handler.path=='/api/settings/stop' and code==200:
                stopping.set()
                raise ConnectionAbortedError('simulated lost stop response')
            return original(handler,code,data,*args,**kwargs)
        def slow_save(payload):
            entered.set()
            if not release.wait(15):raise RuntimeError('test save not released')
            return 200,{'revision':'saved'}
        with patch.object(server,'STOPPING',False),patch.object(server,'ACTIVE_POSTS',0),patch.object(server,'PACKAGE',None),patch.object(server,'WORKSPACE_ERROR',None),patch.object(server.Handler,'is_admin',return_value=True),patch.object(server.Handler,'respond',respond),patch.object(server,'save',slow_save):
            with server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
                thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
                url=f'http://127.0.0.1:{http.server_port}'
                def post(path):
                    req=urllib.request.Request(url+path,data=b'{"revision":"old"}',headers={'Content-Type':'application/json'})
                    try:
                        with urllib.request.urlopen(req,timeout=8) as r:return r.status
                    except urllib.error.HTTPError as r:return r.code
                    except OSError:return None
                results=[]
                save_thread=threading.Thread(target=lambda:results.append(post('/api/save')),daemon=True)
                stop_thread=threading.Thread(target=lambda:post('/api/settings/stop'),daemon=True)
                try:
                    save_thread.start();self.assertTrue(entered.wait(3));stop_thread.start()
                    with server.POST_DRAIN:self.assertTrue(server.POST_DRAIN.wait_for(lambda:server.STOPPING,timeout=3))
                    # A real request may send its body separately from its headers.
                    # Verify the entire 503 response even with a large queued body.
                    conn=HTTPConnection('127.0.0.1',http.server_port,timeout=8)
                    try:
                        body=json.dumps({'revision':'old','body':'x'*512*1024}).encode()
                        conn.putrequest('POST','/api/save')
                        conn.putheader('Content-Type','application/json')
                        conn.putheader('Content-Length',str(len(body)))
                        conn.endheaders()
                        conn.send(body)
                        response=conn.getresponse()
                        self.assertEqual(response.status,503)
                        self.assertEqual(json.loads(response.read()),{'error':'Service is stopping'})
                    finally:
                        conn.close()
                    self.assertEqual(post('/api/save'),503)
                    self.assertFalse(stopping.is_set())
                    release.set();save_thread.join(5);stop_thread.join(5);thread.join(5)
                    self.assertEqual(results,[200]);self.assertTrue(stopping.is_set());self.assertFalse(thread.is_alive())
                finally:
                    release.set();http.shutdown();thread.join(5)

    def test_create_register_and_favorite_native_projects(self):
        a=self.root/"a"/"main.tex";b=self.root/"b"/"main.tex"
        first=server.new_workspace(str(a),template="article")
        self.assertTrue(a.is_file())
        self.assertTrue(first["native"])
        self.assertEqual(server.state()["thesis"],[])
        self.assertEqual(server.workspace_info()["id"],first["id"])
        second=server.new_workspace(str(b),activate=False,template="book")
        self.assertTrue(b.is_file())
        self.assertNotEqual(first["id"],second["id"])
        self.assertEqual(server.workspace_info()["id"],first["id"])
        for path in (a,b):server.favorite_workspace(str(path),True)
        server.reorder_favorites([str(b),str(a)])
        self.assertEqual([r["id"] for r in server.workspace_catalog()["files"]],[second["id"],first["id"]])
        server.save_reading({"view":"thesis","panes":[{}]})
        server.open_workspace(str(b.parent))
        self.assertIsNone(server.reading_position())
        server.open_workspace(str(a))
        self.assertEqual(server.reading_position(),{"view":"thesis","panes":[{}]})
        server.forget_workspace(str(b))
        self.assertTrue(b.is_file())
        self.assertTrue((b.parent/".git").is_dir())

    def test_legacy_storage_is_not_a_service_document(self):
        old=self.root/"legacy.json"
        raw=b'{"format":"paperediter","version":3}'
        old.write_bytes(raw)
        for method in (server.open_workspace,server.register_workspace,server.new_workspace):
            with self.assertRaisesRegex(ValueError,"PeTeX"):method(str(old))
        self.assertEqual(old.read_bytes(),raw)
        for value in ("","relative","invalid.json"):
            with self.assertRaises(ValueError):server.new_workspace(value)
        with server.WorkbenchServer(("127.0.0.1",0),server.Handler) as http:
            thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
            try:
                url=f"http://127.0.0.1:{http.server_port}/api/state"
                with self.assertRaises(urllib.error.HTTPError) as error:urllib.request.urlopen(url,timeout=5)
                self.assertEqual(error.exception.code,409)
            finally:http.shutdown();thread.join(5)

    def test_native_save_isolated_by_document(self):
        from document import create_tex_document
        from tex_storage import TexStorage
        a=self.root/"one"/"main.tex";b=self.root/"two"/"main.tex"
        for entry in (a,b):create_tex_document(entry,server.validate_document_state,server.example_content())
        first=server.open_workspace(str(a))
        second=server.register_workspace(str(b))
        state=server.state();before=TexStorage(b).text_map()
        state["thesis"][0]["body"]+="\n\nChanged one."
        self.assertEqual(server.save(state)[0],200)
        server.PACKAGE.flush_native_source()
        self.assertIn("Changed one.",TexStorage(a).read()[0]["thesis"][0]["body"])
        self.assertEqual(TexStorage(b).text_map(),before)
        self.assertEqual(server.registered_document(second["id"],local=True).id,second["id"])
        self.assertEqual(server.workspace_info()["id"],first["id"])

    def test_review_progress_is_workspace_scoped_and_versioned(self):
        config=Path(self.tmp.name)/'review-settings.json'
        with patch.object(server,'CONFIG',config), patch.object(server,'workspace_info',return_value={'id':'doc-a'}):
            self.assertEqual(server.review_state(),{'version':0,'state':None})
            value={'taskId':'test','entry':{'id':'a'*40},'units':{'p':{'status':'pending','owner':'sec','signature':'abc'}}}
            code,record=server.save_review({'version':0,'state':value})
            self.assertEqual(code,200)
            self.assertEqual(server.review_state(),record)
            self.assertEqual(server.save_review({'version':0,'state':None}),(409,record))
            with patch.object(server,'workspace_info',return_value={'id':'doc-b'}):
                self.assertEqual(server.review_state(),{'version':0,'state':None})
            self.assertEqual(server.save_review({'version':1,'state':None})[0],200)
            self.assertEqual(server.review_state(),{'version':2,'state':None})

    def test_shared_shortcuts_http(self):
        config=Path(self.tmp.name)/'settings.json'
        with patch.object(server,'CONFIG',config), patch.object(server,'WORKSPACE_ERROR','No document open'):
            server.settings_save({'recent':['synthetic.json'],'reading':{'demo':{'view':'thesis'}}})
            with server.WorkbenchServer(('127.0.0.1',0),server.Handler) as http:
                thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
                try:
                    url=f'http://127.0.0.1:{http.server_port}/api/shortcuts'
                    def request(payload=None,workspace='a'):
                        req=urllib.request.Request(url,data=None if payload is None else json.dumps(payload).encode(),headers={'Content-Type':'application/json','X-PaperEditer-Workspace':workspace})
                        try:
                            with urllib.request.urlopen(req,timeout=5) as r:return r.status,json.load(r)
                        except urllib.error.HTTPError as r:return r.code,json.load(r)
                    empty={'revision':None,'shortcuts':None}
                    self.assertEqual(request(),(200,empty))
                    values=dict.fromkeys(server.SHORTCUT_TOOLS)
                    values['复制']={'ctrl':True,'alt':True,'shift':False,'key':'b'}
                    values['添加公式']={'ctrl':False,'alt':True,'shift':False,'key':'='}
                    values['复制上下文']={'ctrl':True,'alt':True,'shift':False,'key':'c'}
                    values.update(server.REVIEW_SHORTCUTS)
                    old_values={k:v for k,v in values.items() if k not in server.REVIEW_SHORTCUTS and k!='复制上下文'}
                    self.assertEqual(server.shortcut_settings({'toolShortcuts':old_values})['shortcuts'],values)
                    collision={**old_values,'复制':values['复制上下文']}
                    self.assertIsNone(server.shortcut_settings({'toolShortcuts':collision})['shortcuts']['复制上下文'])
                    removed={**values,'新建同级目录':{'ctrl':True,'alt':True,'shift':False,'key':'n'},'新建子目录':None}
                    self.assertEqual(server.shortcut_settings({'toolShortcuts':removed})['shortcuts'],values)
                    code,first=request({'revision':None,'shortcuts':values});self.assertEqual(code,200)
                    self.assertEqual(request(workspace='b'),(200,first))
                    self.assertEqual(server.shortcut_settings(server.settings_load()),first)
                    self.assertEqual(request({'revision':None,'shortcuts':values},'b')[0],409)
                    for invalid in ({**values,'剪切':values['复制']},{**values,'复制':{'ctrl':True,'alt':False,'shift':False,'key':'s'}},{**values,'复制':{'ctrl':1,'alt':True,'shift':False,'key':'b'}},{**values,'复制':server.REVIEW_SHORTCUTS['上一处']},{**values,'下一处':values['上一处']},{}):
                        self.assertEqual(request({'revision':first['revision'],'shortcuts':invalid})[0],400)
                    self.assertEqual(request(),(200,first))
                    code,second=request({'revision':first['revision'],'shortcuts':dict.fromkeys(values)},'b')
                    self.assertEqual(code,200);self.assertNotEqual(second['revision'],first['revision'])
                    self.assertEqual(request(),(200,second))
                    self.assertEqual(server.settings_load()['recent'],['synthetic.json'])
                    self.assertEqual(server.settings_load()['reading'],{'demo':{'view':'thesis'}})
                finally:
                    http.shutdown();thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()
