import contextlib
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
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
        for name,value in {'CONFIG':root/'settings.json','PACKAGE':None,'WORKSPACE_ERROR':None,'STOPPING':False,'PUBLIC_DOCS':{},'PUBLIC_HTTP':None,'DATA':root/'data','RUNTIME':None}.items():
            stack.enter_context(patch.object(server,name,value))
        self.first=server.new_workspace(str(root/'first.json'))
        self.second=server.new_workspace(str(root/'second.json'))
        self.local=self.start(server.Handler)
        server.RUNTIME={'port':int(self.local.rsplit(':',1)[1]),'host':'127.0.0.1','instance':'test-instance','token':'a'*64}
        server.write_json(server.runtime_path(),server.RUNTIME)
        self.public=self.start(server.PublicHandler)
        collaboration.save_config({'enabled':True,'port':int(self.public.rsplit(':',1)[1]),'publicUrl':'https://papers.example.test/paperediter','adminName':'Owner'})
        self.public_root=self.public
        self.public+='/paperediter'
        self.accounts=collaboration.Accounts()
        self.alice=self.accounts.create('Alice','Alice-password-123')
        self.bob=self.accounts.create('Bob','Bob-password-123')

    def start(self,handler):
        http=server.WorkbenchServer(('127.0.0.1',0),handler)
        if handler is server.PublicHandler:server.PUBLIC_HTTP=http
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

    def test_retired_agent_endpoints(self):
        a=self.login('Alice')
        for path in ('/api/settings/ai-rules','/api/cli/edit','/api/document','/api/workspaces/register'):
            self.assertEqual(self.req(path,local=True)[0],404)
            self.assertEqual(self.req(path,{},local=True)[0],404)
        for path in ('/mcp','/api/account','/api/account/rotate'):
            self.assertEqual(self.req(path,cookie=a)[0],404)
            self.assertEqual(self.req(path,{},cookie=a)[0],404)

    def test_public_routes_and_account_management(self):
        self.assertIn(b'id="login"',self.req('/')[1]);self.assertEqual(self.req('/api/state')[0],401)
        with urllib.request.urlopen(self.public_root+'/another-mount/',timeout=10) as response:
            self.assertIn(b'/another-mount/login.js',response.read())
        a=self.login('Alice');self.assertEqual(self.req('/api/collaboration',cookie=a)[0],404)
        self.assertEqual(self.req('/api/collaboration/credentials',cookie=a)[0],404)
        self.assertEqual(self.req('/api/state?doc='+self.first['id'],cookie=a,headers={'Host':'papers.example.test','Origin':'https://papers.example.test'})[0],200)
        self.assertIn(b'/paperediter/workbench.js',self.req('/',cookie=a)[1])
        self.assertIn(b'/paperediter/',self.req('/manifest.webmanifest',cookie=a)[1])
        self.assertEqual(self.req('/api/settings/stop',{},cookie=a)[0],404)
        self.assertEqual(self.req('/api/settings/service',{'portMode':'fixed','preferredPort':8199},cookie=a)[0],404)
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

    def test_web_identity_isolation_and_revisions(self):
        a,b=self.login('Alice'),self.login('Bob')
        self.select(a,self.first);self.select(b,self.second)
        state=self.req('/api/state?doc='+self.first['id'],cookie=a)[1]
        self.assertEqual(state['workspace']['id'],self.first['id']);self.assertEqual(self.req('/api/state?doc='+self.second['id'],cookie=b)[1]['workspace']['id'],self.second['id'])
        self.assertEqual(self.req('/api/state',local=True)[1]['workspace']['id'],self.second['id'])
        reading={'view':'thesis','panes':[{'id':'demo-start','scroll':123}]}
        self.assertEqual(self.req('/api/reading',reading,cookie=a,headers={'X-PaperEditer-Workspace':self.first['id']})[0],200)
        self.select(b,self.first)
        self.assertIsNone(self.req('/api/state?doc='+self.first['id'],cookie=b)[1]['readingPosition'])
        self.assertEqual(self.req('/api/state?doc='+self.first['id'],cookie=a)[1]['readingPosition'],reading)
        old=state['revision'];state['thesis'][0]['body']+='\nAlice addition.\n';state['blocks'][0]['body']+='\nAlice note.'
        code,saved,_=self.req('/api/save',state,cookie=a,headers={'X-PaperEditer-Workspace':self.first['id']})
        self.assertEqual(code,200,saved);self.assertEqual(saved['annotationAuthors'][state['blocks'][0]['id']]['modified']['id'],self.alice)
        self.assertNotIn('Alice addition',self.req('/api/state?doc='+self.first['id'],cookie=b)[1]['thesis'][0]['body'])
        state=self.req('/api/state?doc='+self.first['id'],cookie=b)[1]
        state['thesis'][1]['body']+='\nBob addition.'
        self.assertEqual(self.req('/api/save',state,cookie=b,headers={'X-PaperEditer-Workspace':self.first['id']})[0],200)
        latest=self.req('/api/state?doc='+self.first['id'],cookie=b)[1]
        self.assertNotIn('Alice addition',latest['thesis'][0]['body']);self.assertIn('Bob addition',latest['thesis'][1]['body'])
        alice=self.req('/api/state?doc='+self.first['id'],cookie=a)[1]
        self.assertIn('Alice addition',alice['thesis'][0]['body']);self.assertNotIn('Bob addition',alice['thesis'][1]['body'])
        history=self.req('/api/history?workspace='+self.first['id']+'&doc='+self.first['id'],cookie=b)[1]
        self.assertEqual(history['items'][0]['author'],'Bob')
        self.assertEqual(history['items'][0]['authorId'],self.bob)
        self.assertNotEqual(self.req('/api/history/item?id='+history['items'][0]['id']+'&workspace='+self.first['id'],cookie=a)[0],200)
        self.assertEqual(self.req('/api/history/item?id='+history['items'][0]['id']+'&workspace='+self.first['id'],cookie=b)[0],200)
        self.assertEqual(self.req('/api/collaboration',{'action':'update','id':self.bob,'password':'New-password-123'},local=True)[0],200)
        self.assertEqual(self.req('/api/state',cookie=b)[0],401)

    def test_same_account_independent_document_routes_and_reading(self):
        a=self.login('Alice')
        first,second=self.first['id'],self.second['id']
        self.assertEqual(self.req('/api/state',cookie=a)[0],409)
        self.assertEqual(self.req('/api/state?doc=unknown',cookie=a)[0],400)
        self.select(a,self.first);self.select(a,self.second)
        self.assertNotIn('workspace',self.accounts.preferences(self.alice))
        for local in (False,True):
            auth={'local':local,**({} if local else {'cookie':a})}
            def get(ident):return self.req('/api/state?doc='+ident,**auth)[1]
            def headers(ident):return {'X-PaperEditer-Workspace':ident,'X-PaperEditer-Document':ident}
            one,two=get(first),get(second)
            self.assertEqual(one['workspace']['id'],first)
            self.assertEqual(two['workspace']['id'],second)
            for ident,chapter in ((first,'demo-start'),(second,'demo-method')):
                position={'view':'thesis','panes':[{'id':chapter,'reading':{'top':135}}]}
                self.assertEqual(self.req('/api/reading',position,headers=headers(ident),**auth)[0],200)
                self.assertEqual(get(ident)['readingPosition'],position)
            self.assertEqual(get(first)['readingPosition']['panes'][0]['id'],'demo-start')
            self.assertEqual(get(second)['readingPosition']['panes'][0]['id'],'demo-method')
            one['thesis'][0]['body']+='\nIndependent document '+str(local)
            code,result,_=self.req('/api/save',one,headers=headers(first),**auth)
            self.assertEqual(code,200,result)
            self.assertIn('Independent document '+str(local),get(first)['thesis'][0]['body'])
            self.assertEqual(get(second)['revision'],two['revision'])
            self.assertEqual(self.req('/api/save',one,headers={**headers(first),'X-PaperEditer-Workspace':second},**auth)[0],409)
            self.assertEqual(self.req('/api/history?workspace='+first+'&doc='+first,**auth)[0],200)
            self.assertEqual(self.req('/api/history?workspace='+first+'&doc='+second,**auth)[0],409)
            self.assertEqual(self.req('/assets/'+server.EXAMPLE_IMAGE+'?doc='+first,**auth)[0],200)
        opened=self.req('/api/workspaces/open',{'path':self.first['path'],'browser':True},local=True)
        self.assertEqual(opened[0],200)
        self.assertEqual(self.req('/api/state',local=True)[1]['workspace']['id'],second)
        # A second browser login to the same account resumes that document,
        # rather than taking over another tab's active document.
        a2=self.login('Alice')
        self.assertEqual(self.req('/api/state?doc='+first,cookie=a2)[1]['readingPosition']['panes'][0]['id'],'demo-start')

    def test_last_document_is_account_scoped_and_available(self):
        a=self.login('Alice');b=self.login('Bob')
        first,second=self.first['id'],self.second['id']
        def catalog(cookie):return self.req('/api/workspaces',cookie=cookie)[1]['lastDocument']
        def remember(cookie,ident):return self.req('/api/workspaces/remember',{'id':ident},cookie=cookie)
        self.assertIsNone(catalog(a));self.assertIsNone(catalog(b))
        self.assertEqual(remember(a,first)[0],200)
        self.assertEqual(catalog(self.login('Alice')),first)
        self.assertIsNone(catalog(b))
        self.assertEqual(remember(b,second)[0],200)
        self.assertEqual(remember(a,second)[0],200)
        self.assertEqual(catalog(a),second)
        self.assertNotEqual(remember(a,'unknown')[0],200)
        self.assertEqual(catalog(a),second)
        with patch.object(server,'PUBLIC_ACCESS_IDS',{first}):
            self.assertIsNone(catalog(a))
            self.assertNotEqual(remember(a,second)[0],200)
        self.assertEqual(catalog(b),second)
        self.assertIsNone(self.req('/api/workspaces',local=True)[1]['lastDocument'])
        self.assertEqual(self.req('/api/workspaces/remember',{'id':first},local=True)[0],200)
        self.assertEqual(self.req('/api/workspaces',local=True)[1]['lastDocument'],first)
        self.assertEqual(catalog(a),second)

    def test_public_export_and_import_are_unavailable(self):
        a=self.login('Alice')
        self.select(a,self.first)
        self.assertNotIn('exports',self.req('/api/state?bootstrap=1&doc='+self.first['id'],cookie=a)[1])
        for path in ('/api/exports?workspace='+self.first['id'],'/api/exports/download/'+'a'*32+'?workspace='+self.first['id']):
            self.assertEqual(self.req(path,cookie=a)[0],404)
        for path in ('/api/exports','/api/exports/cancel','/api/bundle/upload','/api/bundle/import'):
            self.assertEqual(self.req(path,{},cookie=a)[0],404)
        self.assertTrue(self.req('/api/state?bootstrap=1',local=True)[1]['exports']['enabled'])

    def test_shared_formula_guard(self):
        from latex_provider import validate_shared_math
        for formula in (r'\frac{\alpha}{\sqrt{x}}',r'\begin{aligned}x&=y\\z&=1\end{aligned}',r'\left\{x\right\}',r'\text{rate: }x'):
            validate_shared_math(formula)
        for formula in (r'\input{private}',r'\csname input\endcsname',r'^^5cinput{private}',r'\end{document}',r'x}\\{',r'\begin{matrix}x\end{array}',r'x%hide',r'\let\x\input'):
            with self.assertRaises(ValueError,msg=formula):validate_shared_math(formula)

    def test_external_url_and_accounts(self):
        def config(**changes):
            code,result,_=self.req('/api/collaboration',{'action':'config','config':changes},local=True)
            self.assertEqual(code,200,result)
            return result
        def status():
            return self.req('/api/collaboration',local=True)[1]
        self.assertEqual(config(publicUrl='')['shareUrl'],'')
        url='https://papers.example.test/paperediter'
        headers={'Host':'papers.example.test','Origin':'https://papers.example.test','Sec-Fetch-Site':'same-origin'}
        self.assertEqual(self.req('/api/access/observe',{'url':url},headers=headers)[0],200)
        self.assertEqual(status()['shareUrl'],url)
        url2='https://new.example.test/paperediter'
        headers2={'Host':'new.example.test','Origin':'https://new.example.test','Sec-Fetch-Site':'same-origin'}
        self.assertEqual(self.req('/api/access/observe',{'url':url2},headers=headers2)[0],200)
        self.assertEqual(status()['shareUrl'],url2)
        config(publicUrl='https://fixed.example.test/pe')
        self.assertEqual(self.req('/api/access/observe',{'url':url},headers=headers)[0],200)
        self.assertEqual(status()['observedUrl'],url)
        self.assertEqual(status()['shareUrl'],'https://fixed.example.test/pe')
        self.assertEqual(config(publicUrl='')['shareUrl'],url)
        self.assertEqual(self.req('/api/share?doc='+self.first['id'],local=True)[1],{'shareUrl':url,'anonymousEnabled':False,'shared':True,'publicId':self.first['id']})
        self.assertEqual(self.req('/api/share')[0],401)
        self.assertEqual(self.req('/api/share',cookie=self.login('Alice'))[1],{'shareUrl':url,'anonymousEnabled':False})
        self.assertTrue(config(anonymousEnabled=True)['config']['anonymousEnabled'])
        self.assertFalse(config(anonymousEnabled=False)['config']['anonymousEnabled'])
        def account(action,**params):
            code,result,_=self.req('/api/collaboration',{'action':action,**params},local=True)
            self.assertEqual(code,200,result)
            return result['accounts']
        users=account('create',name='Charlie',password='Test-Charlie-123')
        ident=next(a['id'] for a in users if a['name']=='Charlie')
        self.assertEqual(self.req('/api/collaboration/credentials?id='+ident,local=True)[1]['accounts'][0]['password'],'Test-Charlie-123')
        self.assertTrue(all('password' not in a for a in status()['accounts']))
        self.assertFalse(next(a for a in account('update',id=ident,enabled=False) if a['id']==ident)['enabled'])
        self.assertTrue(next(a for a in account('update',id=ident,enabled=True) if a['id']==ident)['enabled'])
        self.assertEqual(next(a for a in account('update',id=ident,name='Charles') if a['id']==ident)['name'],'Charles')
        account('update',id=ident,password='Replacement-password-456')
        self.assertEqual(self.req('/api/collaboration/credentials?id='+ident,local=True)[1]['accounts'][0]['password'],'Replacement-password-456')
        self.assertEqual(config(publicUrl='https://other.example.test/pe')['shareUrl'],'https://other.example.test/pe')

    def test_recoverable_credentials(self):
        def credential(ident):
            return self.req('/api/collaboration/credentials?id='+ident,local=True)[1]['accounts'][0]
        self.assertEqual(credential(self.alice)['password'],'Alice-password-123')
        with self.accounts.db() as db:
            encrypted=db.execute('SELECT ciphertext FROM credentials WHERE account=?',(self.alice,)).fetchone()[0]
            self.assertNotIn(b'Alice-password-123',encrypted)
            db.execute('DELETE FROM credentials WHERE account=?',(self.alice,))
        self.assertIsNone(credential(self.alice)['password'])
        self.assertIsNone(self.accounts.login('Alice','incorrect-password'))
        self.assertIsNone(credential(self.alice)['password'])
        cookie=self.login('Alice');self.assertEqual(credential(self.alice)['password'],'Alice-password-123')
        self.assertEqual(self.req('/api/collaboration/credentials',cookie=cookie)[0],404)
        result=self.req('/api/collaboration',{'action':'update','id':self.alice,'name':'Alice renamed','password':'Replacement-password-456'},local=True)[1]
        self.assertTrue(all('password' not in a for a in result['accounts']))
        self.assertEqual(credential(self.alice)['password'],'Replacement-password-456')
        self.assertEqual(self.req('/api/session',cookie=cookie)[0],401)
        self.assertIsNotNone(self.accounts.login('Alice renamed','Replacement-password-456'))
        self.assertEqual(collaboration.Accounts().credentials(self.alice)[0]['password'],'Replacement-password-456')

    def test_recovery_branch_http_and_admin(self):
        a,b=self.login('Alice'),self.login('Bob')
        ident=self.first['id']
        self.select(a,self.first);self.select(b,self.first)
        head={'X-PaperEditer-Workspace':ident}
        def get(cookie):
            code,state,_=self.req('/api/state?doc='+ident,cookie=cookie)
            self.assertEqual(code,200,state)
            return state
        def save(cookie,state,body):
            state=copy.deepcopy(state)
            state['thesis'][0]['body']=body
            return self.req('/api/save',{**state,'collaborationProtocol':1},cookie=cookie,headers=head)
        base=get(a)
        first='Alice shared body.\\n\\nCommon second.\\n'
        second='Bob isolated body.\\n\\nCommon second.\\n'
        self.assertEqual(save(a,base,first)[0],200)
        code,result,_=save(b,base,second)
        self.assertEqual(code,200,result);self.assertTrue(result['collaborationBranch'])
        self.assertEqual(result['savedState']['thesis'][0]['body'],second)
        self.assertEqual(get(a)['thesis'][0]['body'],first)
        bob=get(b);self.assertTrue(bob['collaborationBranch'])
        self.assertEqual(bob['thesis'][0]['body'],second)
        # A fresh session for the same account sees the same branch.
        b2=self.login('Bob')
        self.assertEqual(get(b2)['revision'],bob['revision'])
        self.assertEqual(save(b2,bob,second+'\\nBob subsequent edit.')[0],200)
        self.assertIn('subsequent',get(b)['thesis'][0]['body'])
        self.assertNotIn('subsequent',get(a)['thesis'][0]['body'])
        self.assertNotEqual(self.req('/api/collaboration',{'action':'branch-list'},cookie=b)[0],200)
        code,listing,_=self.req('/api/collaboration',{'action':'branch-list'},local=True)
        self.assertEqual(code,200,listing)
        item=next(x for x in listing['items'] if x['document']==ident and x['active'] and x['actor']['id']==self.bob)
        alice=next(x for x in listing['items'] if x['document']==ident and x['active'] and x['actor']['id']==self.alice)
        alice_request={'side':alice['side'],'id':ident,'key':alice['key'],'action':'branch-review'}
        _,ap,_=self.req('/api/collaboration',alice_request,local=True)
        self.assertFalse(ap['conflicts'])
        self.assertEqual(self.req('/api/collaboration',{**alice_request,'versions':ap['versions'],'choices':{}},local=True)[1]['status'],'merged')
        self.assertEqual(item['actor']['id'],self.bob)
        request={'side':item['side'],'id':ident,'key':item['key']}
        _,cases,_=self.req('/api/collaboration',{**request,'action':'branch-cases'},local=True)
        case=cases['items'][0]['id']
        _,archived,_=self.req('/api/collaboration',{**request,'action':'branch-case','case':case},local=True)
        self.assertEqual(archived['snapshots']['local']['state']['thesis'][0]['body'],second)
        _,preview,_=self.req('/api/collaboration',{**request,'action':'branch-review'},local=True)
        self.assertTrue(preview['conflicts'])
        choices={c['key']:'local' for c in preview['conflicts']}
        code,merged,_=self.req('/api/collaboration',{**request,'action':'branch-review','versions':preview['versions'],'choices':choices},local=True)
        self.assertEqual(code,200,merged);self.assertEqual(merged['status'],'merged')
        self.assertFalse(get(b).get('collaborationBranch'))
        self.assertEqual(get(a)['revision'],get(b)['revision'])
        self.assertIn('Bob subsequent edit.',get(a)['thesis'][0]['body'])

    def test_guest_annotation_permission(self):
        legacy=collaboration.config();legacy.pop('anonymousEnabled');legacy['guestDocument']=self.first['id']
        collaboration.write_json(collaboration.config_path(),legacy)
        self.assertFalse(collaboration.config()['anonymousEnabled'])
        self.assertEqual(self.req('/api/state')[0],401)
        collaboration.save_config({**collaboration.config(),'anonymousEnabled':True})
        code,html,headers=self.req('/');self.assertEqual(code,200);self.assertIn(b'/paperediter/workbench.js',html)
        cookie=headers['Set-Cookie'].split(';',1)[0]
        actor=self.req('/api/session',cookie=cookie)[1]['user'];self.assertTrue(actor['guest'])
        catalog=self.req('/api/workspaces',cookie=cookie)[1]
        self.assertEqual({f['path'] for f in catalog['files']},{self.first['id'],self.second['id']})
        self.assertEqual(self.req('/api/workspaces/open',{'path':self.first['id']},cookie=cookie)[0],200)
        state=self.req('/api/state?doc='+self.first['id'],cookie=cookie)[1];self.assertEqual(state['workspace']['id'],self.first['id']);self.assertFalse(state['workspace']['history'])
        self.assertEqual(state['trash'],[])
        for route in ('/api/history','/api/history/item'):self.assertEqual(self.req(route,cookie=cookie)[0],403)
        self.assertEqual(self.req('/api/workspaces/open',{'path':self.second['id']},cookie=cookie)[0],200)
        self.assertEqual(self.req('/api/state?doc='+self.second['id'],cookie=cookie)[1]['workspace']['id'],self.second['id'])
        self.assertEqual(self.req('/api/workspaces/open',{'path':self.first['path']},cookie=cookie)[0],400)
        self.assertEqual(self.req('/api/workspaces/open',{'path':self.first['id']},cookie=cookie)[0],200)
        head={'X-PaperEditer-Workspace':self.first['id']}
        invalid=copy.deepcopy(state);invalid['thesis'][0]['body']+='Unauthorized edit'
        self.assertEqual(self.req('/api/save',invalid,cookie=cookie,headers=head)[0],400)
        invalid=copy.deepcopy(state);invalid['blocks'][0]['body']+='Unauthorized edit'
        self.assertEqual(self.req('/api/save',invalid,cookie=cookie,headers=head)[0],400)
        note='block-guesttest';node={'id':note,'parent':None,'level':1,'number':'','file':'blocks/'+note+'.md','source':'','order':len(state['blocks']),'body':'Guest note\n'}
        state['blocks'].append(node);state['thesis'][0]['body']+='[[embed:'+note+']]'
        code,saved,_=self.req('/api/save',state,cookie=cookie,headers=head);self.assertEqual(code,200,saved)
        self.assertEqual(saved['annotationAuthors'][note]['created']['id'],actor['id'])
        state=self.req('/api/state?doc='+self.first['id'],cookie=cookie)[1];state['blocks'][-1]['body']='Updated guest note\n'
        self.assertEqual(self.req('/api/save',state,cookie=cookie,headers=head)[0],200)
        other=self.req('/')[2]['Set-Cookie'].split(';',1)[0];self.req('/api/workspaces/open',{'path':self.first['id']},cookie=other);state=self.req('/api/state?doc='+self.first['id'],cookie=other)[1];state['blocks'][-1]['body']='Not mine'
        self.assertEqual(self.req('/api/save',state,cookie=other,headers=head)[0],400)
        collaboration.save_config({**collaboration.config(),'anonymousEnabled':False})
        self.assertEqual(self.req('/api/state',cookie=cookie)[0],401)

    @unittest.skipUnless(os.environ.get('PAPEREDITER_COLLAB_BROWSER')=='1','Run with PAPEREDITER_COLLAB_BROWSER=1 for browser checks')
    def test_browser_recovery_branch(self):
        result=subprocess.run([shutil.which('node'),'test_collaboration_ui.cjs',self.local,self.public,self.first['id'],self.second['id'],'--branch-only'],cwd=Path(__file__).resolve().parent,capture_output=True,text=True,encoding='utf-8',timeout=150)
        self.assertEqual(result.returncode,0,result.stdout+'\n'+result.stderr)

    @unittest.skipUnless(os.environ.get('PAPEREDITER_COLLAB_BROWSER')=='1','Run with PAPEREDITER_COLLAB_BROWSER=1 for browser checks')
    def test_browser_document_share(self):
        result=subprocess.run([shutil.which('node'),'test_share_ui.cjs',self.local,self.public,self.first['id'],self.second['id']],cwd=Path(__file__).resolve().parent,capture_output=True,text=True,encoding='utf-8',timeout=90)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)

    @unittest.skipUnless(os.environ.get('PAPEREDITER_COLLAB_BROWSER')=='1','Run with PAPEREDITER_COLLAB_BROWSER=1 for browser checks')
    def test_browser_login_and_edit(self):
        collaboration.write_json(collaboration.user_dir()/'collaboration-address.json',{'url':'https://auto.example.test/paperediter'})
        result=subprocess.run([shutil.which('node'),'test_collaboration_ui.cjs',self.local,self.public,self.first['id'],self.second['id']],cwd=Path(__file__).resolve().parent,capture_output=True,text=True,encoding='utf-8',timeout=120)
        self.assertEqual(result.returncode,0,result.stdout+'\n'+result.stderr)


if __name__=='__main__':unittest.main()
