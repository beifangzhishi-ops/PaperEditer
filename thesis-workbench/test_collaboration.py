import contextlib
import json
import os
from pathlib import Path
import subprocess
import shutil
import tempfile
import threading
import time
import unittest
import urllib.request
import urllib.error
from unittest.mock import patch

import collaboration
import server


class CollaborationTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='collaboration-test-',dir=Path(__file__).resolve().parent)
        self.addCleanup(self.tmp.cleanup)
        root=Path(self.tmp.name)
        stack=contextlib.ExitStack();self.addCleanup(stack.close)
        stack.enter_context(patch.dict(os.environ,{'PAPEREDITER_USER_DIR':str(root/'profile'),'PAPEREDITER_HISTORY_DIR':str(root/'history')}))
        for name,value in {'CONFIG':root/'settings.json','PACKAGE':None,'WORKSPACE_ERROR':None,'STOPPING':False,'PUBLIC_DOCS':{},'PUBLIC_HTTP':None,'DATA':root/'data'}.items():
            stack.enter_context(patch.object(server,name,value))
        self.first=server.new_workspace(str(root/'first.json'))
        self.second=server.new_workspace(str(root/'second.json'))
        self.local=self.start(server.Handler)
        self.public=self.start(server.PublicHandler)
        collaboration.save_config({'enabled':True,'port':int(self.public.rsplit(':',1)[1]),'publicUrl':'https://papers.example.test/paperediter','adminName':'Owner'})
        self.public_root=self.public
        self.public+='/paperediter'
        self.accounts=collaboration.Accounts()
        self.alice=self.accounts.create('Alice','Alice-password-123')
        self.bob=self.accounts.create('Bob','Bob-password-123')

    def start(self,handler):
        http=server.WorkbenchServer(('127.0.0.1',0),handler)
        thread=threading.Thread(target=http.serve_forever,daemon=True);thread.start()
        self.addCleanup(lambda:(http.shutdown(),http.server_close(),thread.join(3)))
        return 'http://127.0.0.1:'+str(http.server_port)

    def req(self,path,payload=None,*,cookie=None,key=None,local=False,headers=None):
        headers=dict(headers or {})
        if cookie:headers['Cookie']=cookie
        if key:headers['Authorization']='Bearer '+key
        data=None if payload is None else json.dumps(payload).encode('utf-8')
        if data is not None:headers['Content-Type']='application/json'
        req=urllib.request.Request((self.local if local else self.public)+path,data=data,headers=headers)
        try:r=urllib.request.urlopen(req,timeout=15)
        except urllib.error.HTTPError as exc:r=exc
        with r:
            raw=r.read();result=json.loads(raw) if raw and r.headers.get('Content-Type','').startswith('application/json') else raw
            return r.status,result,r.headers

    def login(self,name):
        code,_,headers=self.req('/api/auth/login',{'name':name,'password':name+'-password-123'})
        self.assertEqual(code,200)
        cookie=headers['Set-Cookie'];self.assertIn('HttpOnly',cookie);self.assertIn('Secure',cookie);self.assertIn('SameSite=Strict',cookie);self.assertIn('Path=/paperediter/',cookie)
        return cookie.split(';',1)[0]

    def select(self,cookie,doc):
        code,result,_=self.req('/api/workspaces/open',{'path':doc['id']},cookie=cookie)
        self.assertEqual(code,200,result);self.assertEqual(result['id'],doc['id'])

    def rpc(self,key,method,params=None,ident=1):
        payload={'jsonrpc':'2.0','method':method,'params':params or {}}
        if ident is not None:payload['id']=ident
        return self.req('/mcp',payload,key=key)

    def tool(self,key,name,arguments):
        code,result,_=self.rpc(key,'tools/call',{'name':name,'arguments':arguments})
        self.assertEqual(code,200,result)
        return result['result']['isError'],json.loads(result['result']['content'][0]['text'])

    def test_public_routes_and_account_management(self):
        self.assertIn(b'id="login"',self.req('/')[1]);self.assertEqual(self.req('/api/state')[0],401)
        for path in ('/','/api/state','/paperediter-other/'):
            with self.assertRaises(urllib.error.HTTPError) as error:urllib.request.urlopen(self.public_root+path,timeout=10)
            self.assertEqual(error.exception.code,404)
        a=self.login('Alice');self.assertEqual(self.req('/api/collaboration',cookie=a)[0],404)
        self.assertEqual(self.req('/api/account',cookie=a)[1]['url'],'https://papers.example.test/paperediter/mcp')
        self.assertEqual(self.req('/api/state',cookie=a,headers={'Host':'papers.example.test','Origin':'https://papers.example.test'})[0],200)
        self.assertIn(b'/paperediter/workbench.js',self.req('/',cookie=a)[1])
        self.assertIn(b'/paperediter/',self.req('/manifest.webmanifest',cookie=a)[1])
        self.assertEqual(self.req('/api/settings/stop',{},cookie=a)[0],404)
        self.assertEqual(self.req('/api/document',{'path':self.first['path'],'action':'state'},cookie=a)[0],404)
        self.assertEqual(self.req('/api/workspaces/open',{'path':self.first['path']},cookie=a)[0],400)
        self.assertEqual(self.req('/api/workspaces/open',{'path':self.first['id'],'newCopy':True},cookie=a)[0],400)
        self.assertEqual(self.req('/api/workspaces/new',{'path':self.first['path']},cookie=a)[0],404)
        self.assertEqual(self.req('/api/state',cookie=a,headers={'Origin':'https://evil.example.test'})[0],403)
        catalog=self.req('/api/workspaces',cookie=a)[1]
        self.assertEqual({f['path'] for f in catalog['files']},{self.first['id'],self.second['id']})
        self.assertNotIn(self.first['path'],json.dumps(catalog))
        self.assertEqual(self.req('/api/collaboration',local=True)[0],200)
        self.assertEqual(self.req('/api/collaboration',{'action':'update','id':self.alice,'enabled':False},local=True)[0],200)
        self.assertEqual(self.req('/api/state',cookie=a)[0],401)

    def test_web_and_mcp_identity_isolation_and_revisions(self):
        a,b=self.login('Alice'),self.login('Bob')
        self.select(a,self.first);self.select(b,self.second)
        state=self.req('/api/state',cookie=a)[1]
        self.assertEqual(state['workspace']['id'],self.first['id']);self.assertEqual(self.req('/api/state',cookie=b)[1]['workspace']['id'],self.second['id'])
        self.assertEqual(self.req('/api/state',local=True)[1]['workspace']['id'],self.second['id'])
        reading={'view':'thesis','panes':[{'id':'demo-start','scroll':123}]}
        self.assertEqual(self.req('/api/reading',reading,cookie=a,headers={'X-PaperEditer-Workspace':self.first['id']})[0],200)
        self.select(b,self.first)
        self.assertIsNone(self.req('/api/state',cookie=b)[1]['readingPosition'])
        self.assertEqual(self.req('/api/state',cookie=a)[1]['readingPosition'],reading)
        old=state['revision'];state['thesis'][0]['body']+='\nAlice addition.\n';state['blocks'][0]['body']+='\nAlice note.'
        code,saved,_=self.req('/api/save',state,cookie=a,headers={'X-PaperEditer-Workspace':self.first['id']})
        self.assertEqual(code,200,saved);self.assertEqual(saved['annotationAuthors'][state['blocks'][0]['id']]['modified']['id'],self.alice)
        self.assertEqual(self.req('/api/save',state,cookie=b,headers={'X-PaperEditer-Workspace':self.first['id']})[0],409)
        key=self.req('/api/account',cookie=b)[1]['key']
        self.assertEqual(self.rpc(key,'initialize',{'protocolVersion':'2025-11-25'})[1]['result']['protocolVersion'],'2025-11-25')
        self.assertEqual(self.rpc(key,'notifications/initialized',ident=None)[0],202)
        self.assertIn('edit',[t['name'] for t in self.rpc(key,'tools/list')[1]['result']['tools']])
        failed,result=self.tool(key,'edit',{'document':self.first['id'],'revision':old,'operations':[{'op':'update','id':state['thesis'][1]['id'],'body':state['thesis'][1]['body']+'\nBob addition.'}]})
        self.assertFalse(failed,result)
        latest=self.req('/api/state',cookie=a)[1]
        self.assertIn('Alice addition',latest['thesis'][0]['body']);self.assertIn('Bob addition',latest['thesis'][1]['body'])
        failed,history=self.tool(key,'history',{'document':self.first['id']})
        self.assertFalse(failed);self.assertEqual([r['author'] for r in history['items'][:2]],['Bob','Alice'])
        self.assertEqual([r['authorId'] for r in history['items'][:2]],[self.bob,self.alice])
        failed,result=self.tool(key,'edit',{'document':self.first['id'],'revision':latest['revision'],'operations':[{'op':'resource','name':'private.png','path':self.first['path']}]})
        self.assertTrue(failed,result)
        failed,result=self.tool(key,'status',{'document':self.first['path']});self.assertTrue(failed)
        failed,result=self.tool(key,'export_start',{'document':self.first['id'],'format':'pdf','revision':latest['revision']});self.assertTrue(failed);self.assertIn('Unknown tool',result['error'])
        self.assertEqual(self.req('/api/history/item?id='+history['items'][0]['id']+'&workspace='+self.first['id'],cookie=a)[0],200)
        newkey=self.req('/api/account/rotate',{},cookie=b)[1]['key'];self.assertNotEqual(newkey,key)
        self.assertEqual(self.rpc(key,'tools/list')[0],401);self.assertEqual(self.rpc(newkey,'tools/list')[0],200)
        self.assertEqual(self.req('/api/collaboration',{'action':'update','id':self.bob,'password':'New-password-123'},local=True)[0],200)
        self.assertEqual(self.req('/api/state',cookie=b)[0],401)

    def test_public_export_and_import_are_unavailable(self):
        a=self.login('Alice');key=self.req('/api/account',cookie=a)[1]['key']
        self.select(a,self.first)
        self.assertNotIn('exports',self.req('/api/state?bootstrap=1',cookie=a)[1])
        for path in ('/api/exports?workspace='+self.first['id'],'/api/exports/download/'+'a'*32+'?workspace='+self.first['id']):
            self.assertEqual(self.req(path,cookie=a)[0],404)
            self.assertEqual(self.req(path,key=key)[0],401)
        for path in ('/api/exports','/api/exports/cancel','/api/bundle/upload','/api/bundle/import'):
            self.assertEqual(self.req(path,{},cookie=a)[0],404)
        names=[t['name'] for t in self.rpc(key,'tools/list')[1]['result']['tools']]
        self.assertFalse(any('export' in n or 'import' in n for n in names))
        self.assertTrue(self.req('/api/state?bootstrap=1',local=True)[1]['exports']['enabled'])

    def test_shared_formula_guard(self):
        from latex_provider import validate_shared_math
        for formula in (r'\frac{\alpha}{\sqrt{x}}',r'\begin{aligned}x&=y\\z&=1\end{aligned}',r'\left\{x\right\}',r'\text{rate: }x'):
            validate_shared_math(formula)
        for formula in (r'\input{private}',r'\csname input\endcsname',r'^^5cinput{private}',r'\end{document}',r'x}\\{',r'\begin{matrix}x\end{array}',r'x%hide',r'\let\x\input'):
            with self.assertRaises(ValueError,msg=formula):validate_shared_math(formula)

    @unittest.skipUnless(os.environ.get('PAPEREDITER_COLLAB_BROWSER')=='1','Run with PAPEREDITER_COLLAB_BROWSER=1 for browser checks')
    def test_browser_login_and_edit(self):
        result=subprocess.run([shutil.which('node'),'test_collaboration_ui.cjs',self.local,self.public,self.first['id'],self.second['id']],cwd=Path(__file__).resolve().parent,capture_output=True,text=True,encoding='utf-8',timeout=120)
        self.assertEqual(result.returncode,0,result.stdout+'\n'+result.stderr)


if __name__=='__main__':unittest.main()
