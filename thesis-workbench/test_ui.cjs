// Isolated browser regression tests: example.json is read only, saves are mocked.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const data=JSON.parse(execFileSync('python',['-c',
    "import json,base64,hashlib;from pathlib import Path;from merge import strip_annotation_titles;r=Path('example-data');s={k:[dict(n,body=(r/n['file']).read_text(encoding='utf-8')) for n in json.loads((r/f).read_text(encoding='utf-8'))] for k,f in [('thesis','outline.json'),('blocks','blocks.json')]};s['trash']=[];strip_annotation_titles(s);s['revision']=hashlib.sha256(json.dumps(s,sort_keys=True,ensure_ascii=False).encode()).hexdigest();s.update(workspace={'id':'test','name':'example.json'},originalLabels={},importReport={});print(json.dumps({'state':s,'image':base64.b64encode((r/'assets/demo.png').read_bytes()).decode()}))"
],{cwd:__dirname,encoding:'utf8'}));
let origin='http://127.0.0.1:18761';
async function fixture(browser,mobile=false,shared=null,legacy=null,guest=false){
    const context=await browser.newContext({viewport:mobile?{width:390,height:844}:{width:1280,height:900},hasTouch:mobile,isMobile:mobile,permissions:['clipboard-read','clipboard-write']});
    const p=await context.newPage(),errors=[];
    if(guest)await context.addInitScript(()=>{window.papereditSession={public:true,user:{id:'guest',guest:true}};sessionStorage.setItem('pe:guest-view:','1')});
    await context.addInitScript(()=>{window.openTestHistory=(entry,past,comparison=null,pi=1)=>openHistoricalVersion(entry,past,comparison,pi)});
    let ownState=structuredClone(data.state),rev=0;
    const shortcutStore=shared||{};
    if(shared?.delayMathDefinition)await context.addInitScript(()=>{
        const define=customElements.define.bind(customElements);
        customElements.define=(name,ctor,options)=>{
            if(name==='math-field'){
                window.releaseMathDefinition=()=>define(name,ctor,options);
                return
            }
            return define(name,ctor,options)
        }
    });
    if(shared?.headerTest)await context.addInitScript(()=>{
        window.headerFrames=[];
        function frame(){
            const h=document.querySelector('header');
            if(h){
                const initializing=h.hasAttribute('data-initializing');
                const ids=[...h.querySelectorAll('button')].filter(b=>b.getClientRects().length&&getComputedStyle(b).visibility==='visible').map(b=>b.id);
                window.headerFrames.push({initializing,ids});
                if(!initializing)return;
            }
            requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
    });
    if(legacy)await context.addInitScript(values=>{if(!localStorage.getItem('wb:tool-shortcuts:v2'))localStorage.setItem('wb:tool-shortcuts:v2',JSON.stringify(values))},legacy);
    function currentState(id){
        if(!shared)return ownState;
        const workspace=shared.recent?.find(x=>x.id===id)||shared.workspace;
        return {...(shared.state||data.state),workspace,readingPosition:shared.reading[workspace.id]||null,reviewState:shared.reviewState||{version:0,state:null}};
    }
    p.setDefaultTimeout(12000);
    p.on('pageerror',e=>errors.push(e.message));
    p.on('dialog',d=>{if(d.message().startsWith('未完成审阅：')&&shared?.reviewTest){shared.reviewPrompts=(shared.reviewPrompts||0)+1;return shared.cancelReviewPrompt?d.dismiss():d.accept()}if(d.type()!=='beforeunload'&&!(shared?.allowRestore&&d.message().startsWith('恢复整个文档至此版本？')))errors.push('Unexpected dialog: '+d.message());d.accept()});
    await p.route(origin+'/**',async r=>{
        const u=new URL(r.request().url()),name=u.pathname;
        if(shared?.exportTest&&name.startsWith('/api/exports')){
            const request=r.request(),id=shared.workspace.id;
            if(request.method()==='POST'){
                assert.equal(u.search,'','POST export routes must have no query string');
                assert.equal(request.headers()['x-paperediter-document'],id);
                assert.equal(request.headers()['x-paperediter-workspace'],id);
            }else{
                assert.equal(u.searchParams.get('doc'),id);
                assert.equal(u.searchParams.get('workspace'),id);
            }
        }
        if(name==='/api/exports/download/previous-pdf'&&shared?.exportTest)return r.continue();
        if(name==='/api/exports/cancel'&&shared?.exportTest){
            const job=shared.exportJobs.find(j=>j.id===r.request().postDataJSON().job);
            job.state='cancelled';job.stage='cancelled';return r.fulfill({json:job});
        }
        if(name==='/api/exports'){
            if(!shared?.exportTest)return r.fulfill({json:{enabled:false,jobs:[]}});
            if(r.request().method()==='GET'){
                if(shared.headerTest)await shared.exportGate;
                return r.fulfill({json:{enabled:shared.exportEnabled!==false,jobs:shared.exportJobs||[]}});
            }
            const payload=r.request().postDataJSON();
            assert.equal(payload.revision,currentState().revision);
            shared.lastExportPayload=payload;
            const job={id:'test-job-'+(shared.exportJobs.length+1),workspace:currentState().workspace.id,revision:payload.revision,format:payload.format,state:'running',progress:20,stage:'converting',created:new Date().toISOString(),filename:'test.pdf',warnings:[]};
            shared.exportJobs=[job,...shared.exportJobs];return r.fulfill({status:202,json:job});
        }
        if(name==='/api/shortcuts'){
            const current=shortcutStore.shortcuts||{revision:null,shortcuts:null};
            if(r.request().method()==='GET'){
                if(shared?.headerTest)await shared.shortcutGate;
                return r.fulfill({json:current});
            }
            if(shortcutStore.failShortcutSave)return r.fulfill({status:500,json:{error:'Test save failure'}});
            const payload=r.request().postDataJSON();
            if(payload.revision!==current.revision)return r.fulfill({status:409,json:{error:'其他设备已修改快捷键，请重新打开设置后再修改。'}});
            shortcutStore.shortcuts={revision:String(Number(current.revision||0)+1),shortcuts:payload.shortcuts};
            return r.fulfill({json:shortcutStore.shortcuts});
        }
        if(name==='/api/state'){
            if(shared?.unavailable)return r.fulfill({status:503,json:{error:'Service is stopping'}});
            if(shared?.projectionFailure)return r.fulfill({status:422,json:{error:'section read failed',projectionError:'sections/example.tex: unsupported command'}});
            const state=currentState(u.searchParams.get('doc'));if(u.searchParams.get('since')===state.revision&&u.searchParams.get('workspace')===state.workspace.id)return r.fulfill({json:{unchanged:true,revision:state.revision,workspace:state.workspace,syncStatus:state.syncStatus,sourcePending:state.sourcePending,reviewState:state.reviewState}});
            if(u.searchParams.get('bootstrap')==='1'){
                if(shared?.headerTest){shared.bootstrapRequests=(shared.bootstrapRequests||0)+1;await new Promise(r=>setTimeout(r,250))}
            return r.fulfill({json:{...state,exports:{enabled:!!shared?.exportTest&&shared.exportEnabled!==false,jobs:shared?.exportJobs||[]}}});
            }
            return r.fulfill({json:state});
        }
        if(name==='/api/reading'){
            if(shared)shared.reading[r.request().headers()['x-paperediter-workspace']]=r.request().postDataJSON();
            return r.fulfill({json:{ok:true}})
        }
        if(name==='/api/review'){
            const old=shared?.reviewState||ownState.reviewState||{version:0,state:null},req=r.request().postDataJSON();
            if(req.version!==old.version)return r.fulfill({status:409,json:old});
            const next={version:old.version+1,state:req.state};
            if(shared)shared.reviewState=next;else ownState.reviewState=next;
            return r.fulfill({json:next})
        }
        if(shared&&name==='/api/workspaces')return r.fulfill({json:{files:shared.recent.map(x=>({...x,active:x.id===shared.workspace.id})),current:shared.workspace}});
        if(shared&&name==='/api/workspaces/reorder'){
            const {paths}=r.request().postDataJSON();
            shared.recent=[...paths.map(p=>shared.recent.find(x=>x.path===p)),...shared.recent.filter(x=>!x.favorite)];
            return r.fulfill({json:{files:shared.recent,current:shared.workspace}});
        }
        if(shared&&name==='/api/workspaces/new'){
            const requested=r.request().postDataJSON().path;shared.requestedNew=requested;
            const filename=requested||'C:/PaperEditer/workspaces/Untitled-test.json';
            if(shared.recent.some(x=>x.path===filename))return r.fulfill({status:400,json:{error:'文件已存在'}});
            shared.workspace={id:filename,name:filename.split(/[\\/]/).pop(),path:filename,history:true};shared.recent=[shared.workspace,...shared.recent];
            shared.state=structuredClone(data.state);shared.state.revision='new-example';
            return r.fulfill({json:shared.workspace})
        }
        if(shared&&name==='/api/workspaces/forget'){
            const filename=r.request().postDataJSON().path;shared.recent=shared.recent.filter(x=>x.path!==filename);
            return r.fulfill({json:{files:shared.recent.map(x=>({...x,active:x.id===shared.workspace.id})),current:shared.workspace}})
        }
        if(shared&&name==='/api/workspaces/open'){
            const filename=r.request().postDataJSON().path;shared.requested=filename;
            if(filename.endsWith('missing.json'))return r.fulfill({status:400,json:{error:'文件不存在'}});
            shared.workspace={id:filename,name:filename.split(/[\\/]/).pop(),path:filename};shared.recent=[shared.workspace,...shared.recent.filter(x=>x.path!==filename)];
            return r.fulfill({json:shared.workspace})
        }
        if(name==='/api/save'){
            if(shared?.projectionFailure)return r.fulfill({status:422,json:{error:'section read failed',projectionError:'sections/example.tex: unsupported command'}});
            if(shared?.unavailable)return r.fulfill({status:503,json:{error:'Service is stopping'}});
            const payload=r.request().postDataJSON(),state=currentState(r.request().headers()['x-paperediter-workspace']);
            if(payload.revision!==state.revision||r.request().headers()['x-paperediter-workspace']!==state.workspace.id)return r.fulfill({status:409,json:{error:'版本冲突'}});
            const revision='mock-'+(shared?(shared.rev=(shared.rev||0)+1):++rev),next={...state,...payload,revision};
            next.assetPaths={...state.assetPaths,...payload.clipboardAssets};delete next.clipboardAssets;
            if(shared?.sectionCopy)shared.lastClipboardAssets=payload.clipboardAssets;
            if(shared)shared.state=next;else ownState=next;
            return r.fulfill({json:{revision,assetPaths:next.assetPaths}});
        }
        if(shared?.annotationOrder&&name==='/api/annotation-order'){
            shared.annotationOrderRequests=(shared.annotationOrderRequests||0)+1;
            return r.fulfill({json:shared.annotationOrder});
        }
        if(shared?.history&&name==='/api/history'){
            (shared.historyRequests??=[]).push(u.searchParams.get('object'));
            if(shared.historyFailures>0){shared.historyFailures--;return r.fulfill({status:503,json:{error:'Test history unavailable'}})}
            if(shared.historyGate){const gate=shared.historyGate;shared.historyGate=null;await gate}
            const offset=Number(u.searchParams.get('offset')||0),limit=shared.historyPageSize||Number(u.searchParams.get('limit')||100);
            if(shared.historyVersion){
                const head=u.searchParams.get('head'),index=head?shared.history.findIndex(e=>e.id===head):0;
                if(index<0)return r.fulfill({status:409,json:{error:'History changed'}});
                assert.equal(u.searchParams.has('refreshHistory'),false,'History reads must not force Git');
                const entries=shared.history.slice(index);
                return r.fulfill({json:{items:entries.slice(offset,offset+limit),more:offset+limit<entries.length,total:entries.length,head:entries[0]?.id||null,version:shared.historyVersion,historyStatus:shared.historyStatus}})
            }
            return r.fulfill({json:{items:shared.history.slice(offset,offset+limit),more:offset+limit<shared.history.length,total:shared.history.length}})
        }
        if(shared?.history&&name==='/api/history/item'){
            const id=u.searchParams.get('id');(shared.historyItemRequests??=[]).push(id);
            if(shared.historyItemGate)await shared.historyItemGate;
            return r.fulfill({json:shared.versions[id]})
        }
        if(shared?.history&&name==='/api/history/tag'){
            if(shared.unavailable)return r.fulfill({status:503,json:{error:'Service is stopping'}});
            const req=r.request().postDataJSON(),entry=shared.history.find(x=>x.id===req.id)||shared.history[0];
            shared.tagCalls=(shared.tagCalls||0)+1;
            if(req.clear)entry.tag=null;else entry.tag={id:'mock-tag',name:req.name||entry.tag?.name||'2026-11-26 10:00:00'};
            return r.fulfill({json:{tag:entry.tag}});
        }
        if(shared?.history&&name==='/api/history/restore'){
            const req=r.request().postDataJSON();assert.equal(req.object,undefined);shared.restoreCalls=(shared.restoreCalls||0)+1;
            shared.state={...shared.versions[req.id],revision:'restore-'+shared.restoreCalls};return r.fulfill({json:{revision:shared.state.revision}});
        }
        if(name==='/api/upload'&&shared?.sectionCopy){(shared.imageUploads??=[]).push(r.request().headers()['x-paperediter-document']);return r.fulfill({status:500,json:{error:'Clipboard must not upload images'}})}
        if(name.startsWith('/assets/')&&shared?.sectionCopy)(shared.assetReads??=[]).push({name,doc:u.searchParams.get('doc')});
        if(name==='/assets/demo.png'||name==='/assets/pe-copy-test--demo.png'||(shared?.sectionCopy&&currentState().assetPaths?.[name.slice('/assets/'.length)]==='C:/source/original.png'))return r.fulfill({body:Buffer.from(data.image,'base64'),contentType:'image/png'});
        if(name.startsWith('/assets/pe-copy-'))return r.fulfill({status:404,body:'Missing image'});
        if(name==='/workbench.js')return r.fulfill({body:(shared?.perfSources?Object.keys(shared.perfSources):['document-index.js','editor-sync.js','navigation.js','app.js','drafts.js','history-ui.js','collaboration-ui.js','visual.js','table.js','review.js']).map(n=>shared?.perfSources?.[n]||fs.readFileSync(path.join(__dirname,n),'utf8')).join('\n;\n'),contentType:'text/javascript'});
        const vendor=name.startsWith('/vendor/'),root=vendor?path.resolve(process.env.PE_NATIVE_BROWSER_MODULES||path.join(__dirname,'node_modules')):__dirname;
        const file=name==='/'?'index.html':vendor?name.slice(8):name.slice(1);
        const resolved=path.resolve(root,file);
        if(!resolved.startsWith(root+path.sep)||!fs.existsSync(resolved))return r.fulfill({status:404});
        const ext=path.extname(resolved),type={'.js':'text/javascript','.css':'text/css','.html':'text/html','.woff2':'font/woff2','.woff':'font/woff'}[ext];
        return r.fulfill({path:resolved,...(type?{contentType:type}:{})});
    });
    await p.goto(origin+'/?doc='+encodeURIComponent(shared?.workspace.id||ownState.workspace.id));
    if(shared?.startBeforeReady)return {p,context,errors};
    await p.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.length===2&&!document.querySelector('header').hasAttribute('data-initializing')).catch(async e=>{console.error('fixture startup',errors,await p.locator('#status').textContent());throw e});
    return {p,context,errors};
}
async function headerControl(p,id,method='click'){
    const control=p.locator('#'+id);
    if(!await control.isVisible()&&await p.locator('#headerMore').isVisible())await p.locator('#headerMore').click();
    await control[method]();
}
const menu=(p,name)=>p.locator('#menu').getByRole('button',{name,exact:true});
async function contextAt(p,loc){await loc.click({button:'right'});await p.locator('#menu').waitFor({state:'visible'})}
async function checkSectionCopy(p){
    await p.evaluate(()=>{
        const root=find('demo-start'),child=find('demo-method'),m=newTableData(1,1);
        m.cells[0].text='[[ref:demo-method]]';
        root.body='Root [[ref:demo-method]] [[eqref:copy-eq]] [[ref:copy-child-image]] [[embed:demo-note]]\n\n:::table copy-table\nCaption\n\n'+tablePrefix+JSON.stringify(m)+'\n:::\n';
        child.body='Child [[ref:demo-start]] [[ref:copy-table]]\n\n:::equation copy-eq\nx=1\n:::\n\n:::figure copy-fig\nImage\n\n![image](/assets/demo.png "wb-id:copy-child-image wb-caption:'+encodeURIComponent('See [[eqref:copy-eq]]')+'")\n:::\n';
        change(true);select(root.id)
    });
    const original=await p.evaluate(()=>({thesis:clone(db.thesis),notes:clone(db.blocks)}));
    const row=p.locator('#nav .treeNavRow[data-node-id="demo-start"]');
    await row.click();await p.keyboard.press('Control+c');
    await p.waitForFunction(async()=> (await navigator.clipboard.readText()).startsWith('PaperEditer-section-v1:'));
    const clip=await p.evaluate(()=>navigator.clipboard.readText());
    await p.keyboard.press('Control+v');await p.waitForFunction(()=>db.thesis.length===4);
    const verify=()=>p.evaluate(()=>{
        const [root,child,newRoot,newChild]=db.thesis,eq=objectList(newChild).find(x=>x.kind==='equation'),fig=objectList(newChild).find(x=>x.kind==='figure'),table=objectList(newRoot).find(x=>x.kind==='table'),img=[...fig.body.matchAll(figureImagePattern())][0],imgId=figureImageId(img[3],fig.id,0),model=tableData(table.body);
        return newRoot.parent===root.parent&&newChild.parent===newRoot.id&&numbers.get(newRoot.id)==='2'&&numbers.get(newChild.id)==='2.1'&&
            newRoot.title===root.title&&newChild.title===child.title&&root.id!==newRoot.id&&child.id!==newChild.id&&eq.id!=='copy-eq'&&fig.id!=='copy-fig'&&table.id!=='copy-table'&&imgId!=='copy-child-image'&&
            newRoot.body.includes('[[ref:'+newChild.id+']]')&&newRoot.body.includes('[[eqref:'+eq.id+']]')&&newRoot.body.includes('[[ref:'+imgId+']]')&&!newRoot.body.includes('[[embed:')&&
            newChild.body.includes('[[ref:'+newRoot.id+']]')&&newChild.body.includes('[[ref:'+table.id+']]')&&model.cells[0].text==='[[ref:'+newChild.id+']]'&&model.cells[0].id!==tableData(objectList(root)[0].body).cells[0].id&&
            subfigureCaption(img[3])==='See [[eqref:'+eq.id+']]'&&panes[active].id===newRoot.id
    });
    assert(await verify());
    await p.keyboard.press('Control+z');await p.waitForFunction(()=>db.thesis.length===2);
    assert.deepEqual(await p.evaluate(()=>db.thesis),original.thesis);
    assert.deepEqual(await p.evaluate(()=>db.blocks),original.notes);
    // Paste under a lower-level anchor, preserving the relative subtree.
    await p.evaluate(()=>{open.add('demo-start');renderNav()});
    await p.locator('#nav .treeNavRow[data-node-id="demo-method"]').click();
    await contextAt(p,p.locator('#nav .treeNavRow.selected'));await menu(p,'粘贴章节').click();
    await p.waitForFunction(()=>db.thesis.length===4);
    assert(await p.evaluate(()=>{const [r,c,n,k]=db.thesis;return n.parent===r.id&&k.parent===n.id&&numbers.get(n.id)==='1.2'&&numbers.get(k.id)==='1.2.1'}));
    await p.evaluate(()=>undo(false));await p.waitForFunction(()=>db.thesis.length===2);
    // Copy from a true historical version (including the historical title).
    await p.evaluate(()=>{const past=clone(db);past.thesis[0].title='Historical root';past.thesis[0].numbered=false;openTestHistory({id:'a'.repeat(40),time:'2026-12-01T10:00:00Z',message:'History fixture'},past,{entry:null,doc:{thesis:[],blocks:[]}},1)});
    await p.locator('#nav .treeNavRow[data-node-id="demo-start"]').click();
    await p.keyboard.press('Control+c');await p.waitForFunction(async()=> (await navigator.clipboard.readText()).includes('Historical root'));
    await p.evaluate(()=>switchPane(0));
    await p.locator('#nav .treeNavRow[data-node-id="demo-start"]').click();await p.keyboard.press('Control+v');await p.waitForFunction(()=>db.thesis.length===4);
    assert(await p.evaluate(()=>db.thesis[2].title==='Historical root'&&db.thesis[2].numbered===false&&!numbers.get(db.thesis[2].id)&&!numbers.get(db.thesis[3].id)));
    await p.evaluate(()=>undo(false));await p.waitForFunction(()=>db.thesis.length===2);
    return clip;
}
async function checkSectionMenu(p){
    await p.evaluate(()=>select('demo-start'));
    const expected=['分屏打开','复制交叉引用','复制上下文','复制章节','粘贴章节','自动编号','重新编号…','无编号','新建同级目录','新建子目录','删除'];
    const heading=p.locator('.pane .editableHeading').first();
    const child=p.locator('details.child[data-section-id="demo-method"] > summary');
    const check=async()=>assert.deepEqual(await p.locator('#menu button').allTextContents(),expected);
    await heading.locator('.sectionMore').click();await check();
    const numbering=p.locator('#menu').getByRole('menuitemcheckbox',{name:'自动编号'});
    assert.equal(await numbering.getAttribute('aria-checked'),'true');
    await p.locator('#menu').getByRole('menuitemcheckbox',{name:'无编号'}).click();
    assert.equal(await heading.locator('.headingNumber').count(),0);
    assert.equal(await child.locator('.headingNumber').count(),0);
    await heading.locator('.sectionMore').click();
    assert.equal(await numbering.getAttribute('aria-checked'),'false');await numbering.click();
    assert.equal(await heading.locator('.headingNumber').textContent(),'1');
    const title=heading.locator('.editableTitle'),original=await title.inputValue();
    await title.focus();await title.evaluate(t=>t.setSelectionRange(0,0));await p.keyboard.press('Backspace');
    assert.equal(await title.inputValue(),original);
    assert.equal(await heading.locator('.headingNumber').count(),0);
    assert(await title.evaluate(t=>document.activeElement===t&&t.selectionStart===0));
    await p.keyboard.press('Control+z');await p.waitForFunction(()=>numbers.get('demo-start')==='1');
    await p.keyboard.press('Control+y');await p.waitForFunction(()=>!numbers.get('demo-start'));
    await heading.locator('.sectionMore').click();await numbering.click();
    assert.equal(await child.locator('.headingNumber').textContent(),'1.1');
    await contextAt(p,heading.locator('.editableTitle'));await check();
    await child.locator('.sectionMore').click();await check();
    await contextAt(p,child.locator('.editableTitle'));await check();
    await menu(p,'复制交叉引用').click();
    await p.waitForFunction(async()=>await navigator.clipboard.readText()==='[[ref:demo-method]]');
    const area=p.locator('.pane .visualDocument .part-text .richText').first();
    await area.click();await p.keyboard.press('Home');await p.keyboard.press('Control+v');
    const ref=area.locator('.visualRef[data-token="[[ref:demo-method]]"]');
    await ref.waitFor();assert.equal(await ref.textContent(),'1.1');
    await p.evaluate(()=>setSectionNumbered(find('demo-method'),false));
    assert.equal(await ref.textContent(),await p.evaluate(()=>find('demo-method').title));
    await p.evaluate(()=>setSectionNumbered(find('demo-method'),true));
    assert.equal(await ref.textContent(),'1.1');
    assert(await p.evaluate(()=>find('demo-start').body.includes('[[ref:demo-method]]')));
    await ref.click();await p.waitForFunction(()=>panes[active].id==='demo-method');
    await p.evaluate(()=>select('demo-start'));
    await p.evaluate(()=>{document.querySelector('details.child[data-section-id="demo-method"]').open=false});
    await contextAt(p,child.locator('.childCollapsedTitle'));await check();
    await menu(p,'新建同级目录').click();
    const sibling=await p.evaluate(()=>panes[active].id);
    assert(await p.evaluate(id=>find(id).parent==='demo-start'&&find(id).title===''&&find(id).body===''&&!dialog.open,sibling));
    await p.locator('.pane .sectionMore').first().click();await check();
    await menu(p,'新建子目录').click();
    const nested=await p.evaluate(()=>panes[active].id);
    assert(await p.evaluate(([id,parent])=>find(id).parent===parent&&find(id).title===''&&find(id).body===''&&!dialog.open,[nested,sibling]));
    await p.evaluate(id=>select(id),sibling);
    await p.locator('.pane .sectionMore').first().click();await menu(p,'删除').click();
    assert(await p.evaluate(([id,child])=>!find(id)&&!find(child),[sibling,nested]));
}
async function checkTreeMenuDrag(p){
    await p.evaluate(()=>select('demo-start'));
    const row=p.locator('#nav .navrow').first();
    const childRow=p.locator('#nav .treeNavRow[data-node-id="demo-method"]');
    await p.evaluate(()=>open.add('demo-start'));await p.evaluate(()=>renderNav());
    await childRow.locator('.navlabel').click();
    await p.evaluate(()=>navigator.clipboard.writeText('before shortcut'));
    await p.keyboard.press('Control+Alt+r');
    assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),'[[ref:demo-method]]');
    await p.evaluate(()=>renderNav());
    await p.evaluate(()=>navigator.clipboard.writeText('before redraw shortcut'));
    await p.keyboard.press('Control+Alt+r');
    assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),'[[ref:demo-method]]');
    await row.locator('.navlabel').click();
    await p.keyboard.press('Control+Alt+r');
    await p.waitForFunction(async()=>await navigator.clipboard.readText()==='[[ref:demo-start]]');
    const body=p.locator('.pane.activepane .part-text .richText').first();
    await body.click();await p.keyboard.press('Home');await p.keyboard.press('Control+v');
    await body.locator('.visualRef[data-token="[[ref:demo-start]]"]').waitFor();
    await p.evaluate(()=>navigator.clipboard.writeText('body clipboard'));
    await body.click();await p.keyboard.press('Control+Alt+r');
    assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),'body clipboard');
    await row.locator('button').last().click();
    assert.deepEqual(await p.locator('#menu button').allTextContents(),['分屏打开','复制交叉引用','复制上下文','复制章节','粘贴章节','自动编号','重新编号…','无编号','新建同级目录','新建子目录','删除']);
    await menu(p,'复制交叉引用').click();
    await p.waitForFunction(async()=>await navigator.clipboard.readText()==='[[ref:demo-start]]');
    await contextAt(p,row);
    assert(await menu(p,'复制交叉引用').isEnabled());
    assert(await menu(p,'删除').isEnabled());
    await menu(p,'复制交叉引用').click();
    await row.locator('button').last().click();
    await menu(p,'新建同级目录').click();
    const sibling=await p.evaluate(()=>panes[active].id);
    assert(await p.evaluate(id=>find(id).title===''&&find(id).body===''&&find(id).parent===null&&!dialog.open&&children('thesis',null).at(-1).id===id,sibling));
    await contextAt(p,p.locator('#nav .navrow.selected'));
    assert.deepEqual(await p.locator('#menu button').allTextContents(),['分屏打开','复制交叉引用','复制上下文','复制章节','粘贴章节','自动编号','重新编号…','无编号','新建同级目录','新建子目录','删除']);
    await menu(p,'新建子目录').click();
    const child=await p.evaluate(()=>panes[active].id);
    assert(await p.evaluate(([id,parent])=>find(id).parent===parent&&find(id).title===''&&find(id).body===''&&!dialog.open,[child,sibling]));
    await p.locator('.pane .editableTitle').first().focus();await p.locator('.pane .editableTitle').first().fill('Temporary child');
    assert.equal(await p.evaluate(id=>find(id).title,child),'Temporary child');
    const drag=async (pos,hold,leave=false)=>{
        await p.evaluate(([id,pos])=>{
            select(id);const source=document.querySelector('#nav .navrow.selected'),target=document.querySelector('#nav .navrow');
            const r=target.getBoundingClientRect(),dt=new DataTransfer();window.treeDrag={source,target,dt,y:r.top+r.height*pos};
            source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:dt}));
            target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt,clientY:window.treeDrag.y}));
        },[sibling,pos]);
        const expected=pos<.5?'drop-before':'drop-after';
        const preview=p.locator('#nav .'+expected);
        assert.equal(await preview.count(),1);
        assert.equal(await preview.getAttribute('data-node-id'),pos<.5?'demo-start':'demo-method');
        assert.equal(await preview.evaluate(row=>getComputedStyle(row,'::after').left),'0px');
        if(hold){await p.waitForFunction(()=>document.querySelector('.drop-inside'));assert.equal(await preview.count(),0)}
        if(leave)await p.evaluate(()=>{const {target,dt,y}=window.treeDrag;target.dispatchEvent(new DragEvent('dragleave',{bubbles:true,dataTransfer:dt}));target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt,clientY:y}))});
        await p.evaluate(()=>{const {target,dt,y}=window.treeDrag;target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt,clientY:y}))});
    };
    await drag(.4,false);assert(await p.evaluate(id=>find(id).parent===null&&children('thesis',null)[0].id===id,sibling));
    await p.evaluate(id=>moveTo(id,'demo-start','after'),sibling);
    await drag(.6,true,true);assert.equal(await p.evaluate(id=>find(id).parent,sibling),null);
    await drag(.6,true);assert.equal(await p.evaluate(id=>find(id).parent,sibling),'demo-start');
    // Moving out of an expanded parent uses the very same insertion line.
    await drag(.9,false);assert.equal(await p.evaluate(id=>find(id).parent,sibling),null);
    await p.evaluate(id=>select(id),sibling);
    await p.locator('#nav .navrow.selected button').last().click();
    await menu(p,'删除').click();
    assert(await p.evaluate(([a,b])=>!find(a)&&!find(b)&&!!find('demo-start'),[sibling,child]));
    await p.evaluate(()=>undo(false));assert(await p.evaluate(([a,b])=>!!find(a)&&!!find(b),[sibling,child]));
}
async function checkCleanBody(p,mobile=false){
    await p.evaluate(()=>select('demo-start'));
    const child=p.locator('details.child[data-section-id="demo-method"]'),summary=child.locator(':scope > summary'),title=summary.locator('.editableTitle');
    assert.equal(await child.locator(':scope > .childbody > .editableHeading').count(),0);
    assert.equal(await title.inputValue(),'Example method');
    assert(await title.isVisible());assert(!(await summary.locator('.childCollapsedTitle').isVisible()));
    assert.equal(await p.locator('.visualDocument .insertPlus,.visualDocument .visualBottom').count(),0);
    if(mobile){await summary.locator('.headingNumber').tap()}else{await summary.locator('.headingNumber').click()}
    await p.waitForFunction(()=>!document.querySelector('details.child').open);
    assert(await summary.locator('.childCollapsedTitle').isVisible());assert(!(await title.isVisible()));
    if(mobile){await summary.locator('.childCollapsedTitle').tap()}else await summary.locator('.childCollapsedTitle').click();
    await title.focus();await title.fill('Updated method');assert(await child.evaluate(d=>d.open));
    await summary.locator('.headingNumber').click();assert.equal(await summary.locator('.childCollapsedTitle').innerText(),'1.1 Updated method');
    await summary.locator('.childCollapsedTitle').click();
    const area=child.locator('.richText').first();
    await contextAt(p,area);
    assert.deepEqual(await p.locator('#menu button').allTextContents(),['剪切','复制','粘贴','添加公式','添加独立公式','插入交叉引用','新建批注']);
    await menu(p,'插入交叉引用').click();
    assert.equal(await p.locator('#dialog .visualPickList button').filter({hasText:'Example annotation'}).count(),0);
    await p.locator('#dialog .visualPickList button').filter({hasText:'Example measurements'}).click();
    await p.locator('#dialog').waitFor({state:'hidden'});
    await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert(await p.evaluate(()=>find('demo-method').body.includes('[[ref:demo-table]]')));
    await area.evaluate(a=>{
        a.focus();const t=[...a.querySelector('p').childNodes].find(n=>n.nodeType===Node.TEXT_NODE&&n.length),r=document.createRange();r.setStart(t,1);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r);
        const b=r.getBoundingClientRect(),e=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:b.left,clientY:b.top+2});e.useCurrentSelection=true;a.dispatchEvent(e)
    });
    await p.locator('#menu').waitFor({state:'visible'});
    await menu(p,'新建批注').click();await p.locator('#dialog .richText').first().fill('New annotation');await p.evaluate(()=>closeWorkbenchDialog());
    assert(await p.evaluate(()=>db.blocks.some(n=>n.body.includes('New annotation')&&find('demo-method').body.includes('[[embed:'+n.id+']]'))));
}
async function checkNetwork(p){
    await p.evaluate(()=>select('demo-note'));
    await p.locator('#nav .navrow.selected button').last().click();
    assert.deepEqual(await p.locator('#menu button').allTextContents(),['复制上下文','定位批注','分屏打开','删除批注']);
    await menu(p,'定位批注').click();
    await p.waitForFunction(()=>panes[active].id==='demo-start'&&dialog.open&&dialog._noteId==='demo-note');
    await p.evaluate(()=>closeWorkbenchDialog());
    await p.evaluate(()=>select('demo-free'));
    await p.locator('.pane .annotationLocation').click();
    await p.waitForFunction(()=>dialog.open&&dialog._noteId==='demo-free'&&document.querySelector('.freeNoteMarker.networkJumpHighlight'));
    await p.evaluate(()=>closeWorkbenchDialog());
    await p.evaluate(()=>setView('blocks'));
    assert.equal(await p.locator('.graph,.blockNetwork').count(),0);
    assert.equal(await p.locator('.annotationRow').count(),2);
}
async function checkTrashReferences(p){
    await p.evaluate(()=>{
        const note=find('demo-note'),other=find('demo-free'),chapter=find('demo-start');
        note.body+='\n\n:::equation trash-eq\nx=1\n:::\n\n:::figure trash-fig\nCaption\n\n![Demo](/assets/demo.png "wb-id:trash-sub")\n:::';
        chapter.body+='\n\n[[ref:demo-note]][[eqref:trash-eq]] [[ref:trash-sub]] [[cite:demo-note]] [[eqref:demo-eq]]';
        other.objectBindings=[{targetId:'trash-eq'},{targetId:'demo-eq'}];
        other.annotation={owner:'demo-note',mode:'caret'};
        other.freePlacements=[{id:'trash-placement',pageId:'demo-note',x:0,y:0},...other.freePlacements];
        change(true);window.beforeTrash=JSON.stringify(editableSnapshot());deleteNode(note);
    });
    await p.waitForFunction(()=>deletedAnnotation('demo-note')&&trashEntries().length===1);
    assert.equal(await p.evaluate(()=>{
        const before=JSON.parse(window.beforeTrash),after=editableSnapshot();
        delete after.blocks.find(n=>n.id==='demo-note').deletedAt;
        return syncEqual(before,after)
    }),true);
    await p.evaluate(()=>{select('demo-start');});
    assert.equal(await p.locator('.pane .inlineAnnotation[data-note-id="demo-note"]').count(),0);
    assert(await p.locator('.pane [data-token="[[embed:demo-note]]"]').count()>0);
    await p.evaluate(()=>restoreTrash(trashEntries()[0]));
    assert.equal(await p.evaluate(()=>syncEqual(JSON.parse(window.beforeTrash),editableSnapshot())),true);
    await p.evaluate(()=>{closeWorkbenchDialog();deleteNode(find('demo-note'));});
    await p.evaluate(()=>{window.confirm=()=>true;purgeTrash(trashEntries()[0])});
    assert.equal(await p.evaluate(()=>!find('demo-note')&&!trashEntries().length&&!find('demo-start').body.includes('[[embed:demo-note]]')),true);
    assert.equal(await p.evaluate(()=>find('demo-start').body.includes('[[cite:demo-note]]')&&find('demo-start').body.includes('[[eqref:demo-eq]]')),true);
}
async function checkMixedRange(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    const original='Alpha start $a+b$ [[eqref:range-eq]]\n\n:::equation range-eq\nx^2\n:::\n\n:::figure range-fig\nA figure\n\n![Swatches](/assets/demo.png "wb-id:range-sub wb-width:20")\n:::\n\n:::table range-tab\nA table\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n:::\n\n[[embed:demo-free]]\n\nOmega end\n';
    await p.evaluate(raw=>{find('demo-start').body=raw;reindex();select('demo-start')},original);
    const doc=p.locator('.pane .visualDocument').first();
    const first=doc.locator('.part-text .richText').first(),last=doc.locator('.part-text .richText').last();
    const textPoint=async(loc,offset)=>loc.evaluate((a,i)=>{const n=a.querySelector('p').firstChild,r=document.createRange();r.setStart(n,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},offset);
    if(mobile){
        const cdp=await context.newCDPSession(p);let start=await textPoint(first,2);
        const assertVisibleTextPoint=async(point,loc)=>assert.equal(await p.evaluate(({x,y,selector})=>{const pane=document.querySelector('.pane.activepane'),box=pane.getBoundingClientRect(),hit=document.elementFromPoint(x,y);return x>=box.left&&x<=box.right&&y>=box.top&&y<=box.bottom&&hit?.closest('.richText')===document.querySelector(selector)}, {x:point.x,y:point.y,selector:await loc.evaluate(a=>{a.dataset.testTouchTarget='1';return '[data-test-touch-target="1"]'})}),true,'touch point must hit visible prose');
        await assertVisibleTextPoint(start,first);
        await p.evaluate(()=>{window.__touchSelections=[];document.addEventListener('selectionchange',()=>{const s=getSelection();if(s&&!s.isCollapsed)window.__touchSelections.push(s.toString())})});
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});
        await p.locator('.rangeEnd:visible').waitFor();
        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        const endpoints=()=>doc.evaluate(d=>{const r=d._mixedRange();return r&&[r.startContainer.textContent,r.startOffset,r.endContainer.textContent,r.endOffset]});
        const initial=await endpoints();assert(initial);
        const swipe=async(a,b)=>{await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[a]});await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[b]});await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})};
        const pane=await p.locator('.pane.activepane').boundingBox(),scrollBefore=await p.locator('.pane.activepane').evaluate(x=>x.scrollTop);
        await swipe(start,{x:start.x+8,y:Math.max(pane.y+10,start.y-130)});await p.waitForTimeout(100);
        assert((await p.locator('.pane.activepane').evaluate(x=>x.scrollTop))>scrollBefore,'vertical prose swipe scrolls the pane');
        assert.deepEqual(await endpoints(),initial,'same-prose scroll preserves logical selection endpoints');
        const copyButton=p.locator('#floatingTools [data-tool="复制"]');await copyButton.tap();await p.waitForFunction(()=>localClipboard?.includes('Alpha'));
        assert((await p.evaluate(()=>localClipboard)).includes('Alpha'),'copy uses the original selection after scrolling');
        assert.deepEqual(await endpoints(),initial,'copy leaves the original logical selection intact');
        const outside=await p.locator('.pane .toolbar').first().boundingBox();
        await swipe({x:outside.x+outside.width/2,y:outside.y+outside.height/2},{x:outside.x+outside.width/2+20,y:outside.y+outside.height/2});
        assert.deepEqual(await endpoints(),initial,'outside-document swipe preserves logical selection');
        await p.waitForTimeout(600);
        await p.locator('.pane.activepane').evaluate((x,v)=>{x.scrollTop=v},scrollBefore);
        await first.scrollIntoViewIfNeeded();
        const fresh=await textPoint(first,9);
        await assertVisibleTextPoint(fresh,first);
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[fresh]});await p.waitForFunction(([old])=>{const d=document.querySelector('.pane .visualDocument'),r=d._mixedRange();return !!r&&(r.startOffset!==old[1]||r.endOffset!==old[3])},[initial]);
        assert.notDeepEqual(await endpoints(),initial,'new long press selects a different word without an intervening tap');
        assert.equal(await p.evaluate(()=>getSelection().isCollapsed||getSelection().toString()===''),true,'custom handles leave no stale native text selection');
        assert.deepEqual(await p.evaluate(()=>window.__touchSelections),[],'native selection never appears while custom handles are shown');
        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        const freshSelection=await endpoints();assert.deepEqual(await endpoints(),freshSelection,'long-press release keeps the newly selected word');
        const cancelTap=await textPoint(first,11);await assertVisibleTextPoint(cancelTap,first);await p.touchscreen.tap(cancelTap.x,cancelTap.y);
        await p.waitForFunction(()=>!document.querySelector('.pane .visualDocument')._mixedRange(),'tap clears logical selection');
        const caret=await textPoint(first,7);await assertVisibleTextPoint(caret,first);await p.touchscreen.tap(caret.x,caret.y);
        assert.equal(await p.evaluate(()=>getSelection().isCollapsed&&getSelection().anchorNode?.nodeType===Node.TEXT_NODE),true,'edit tap places a usable native caret');
        start=await textPoint(first,2);await assertVisibleTextPoint(start,first);
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});await p.locator('.rangeEnd:visible').waitFor();
        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        assert(!(await p.locator('#menu').isVisible()));
        await p.waitForTimeout(550);
        // Keep both the initial handle and target visible on the phone.
        await p.evaluate(()=>{for(const c of document.querySelectorAll('.pane .part-table'))c._setFolded(true,false)});
        await last.scrollIntoViewIfNeeded();
        const handle=await p.locator('.rangeEnd:visible').boundingBox(),dest=await textPoint(last,5);
        if(!handle)throw Error('missing range handle');
        const hpoint={x:handle.x+handle.width/2,y:handle.y+10};
        assert.equal(await p.evaluate(({x,y})=>document.elementFromPoint(x,y)?.classList.contains('rangeHandle'),hpoint),true);
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[hpoint]});
        await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:dest.x,y:dest.y+10}]});
        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    }else{
        await first.evaluate(a=>{a.focus();const n=a.querySelector('p').firstChild;getSelection().collapse(n,6)});
        await last.scrollIntoViewIfNeeded();const dest=await textPoint(last,5);await p.keyboard.down('Shift');await p.mouse.click(dest.x,dest.y);await p.keyboard.up('Shift');
    }
    const waitForRange=()=>p.waitForFunction(()=>document.querySelectorAll('.rangeSelected').length===3&&document.querySelector('.part-text .inlineAnnotation.rangeNoteSelected[data-note-id="demo-free"]'));
    await waitForRange();
    assert.equal(await first.locator('.inlineMathAtom.rangeMathSelected').count(),1,'cross-object range highlights inline formula on desktop and mobile');
    if(mobile){
        const button=p.locator('#floatingTools [data-tool="复制"]');
        await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="复制"]').getAttribute('aria-disabled')==='false');
        await button.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        await p.waitForTimeout(150);
        await button.tap();
    }else await p.keyboard.press('Control+C');
    await p.waitForFunction(()=>localClipboard?.includes(':::table '));
    const copy=await p.evaluate(()=>localClipboard);
    assert(copy.includes(':::equation ')&&copy.includes(':::figure ')&&copy.includes('Omega')&&!copy.includes(':::equation range-eq')&&copy.includes('$a+b$')&&copy.includes('[[embed:demo-free]]'));
    const newEq=copy.match(/:::equation ([^\n]+)/)[1];assert(copy.includes('[[eqref:'+newEq+']]'));
    assert.deepEqual(errors,[]);
    if(!mobile){
        await p.keyboard.press('Control+X');
        await p.waitForFunction(()=>!find('demo-start').body.includes(':::figure range-fig'));
        const cut=await p.evaluate(()=>localClipboard);
        assert(cut.includes(':::equation range-eq')&&cut.includes(':::figure range-fig')&&cut.includes(':::table range-tab'));
        assert.equal(await p.evaluate(()=>find('demo-start').body),'Alpha  end\n');
        await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,original);
        await last.evaluate(a=>{a.focus();const n=a.querySelector('p').firstChild;getSelection().collapse(n,5)});
        await first.scrollIntoViewIfNeeded();const dest=await textPoint(first,6);
        await p.keyboard.down('Shift');await p.mouse.click(dest.x,dest.y);await p.keyboard.up('Shift');
        await waitForRange();
        await p.keyboard.press('ArrowLeft');
        await p.waitForFunction(()=>!document.querySelector('.rangeSelected'));
        assert.equal(await p.evaluate(()=>find('demo-start').body),original);
        // Shift+Arrow from a prose boundary includes the entire adjacent object.
        await first.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a);r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
        await p.keyboard.press('Shift+ArrowRight');await p.waitForFunction(()=>document.querySelector('.part-equation.rangeSelected'));
        await p.keyboard.press('Shift+ArrowRight');await p.waitForFunction(()=>document.querySelector('.part-figure.rangeSelected'));
        await p.keyboard.press('Escape');await p.waitForFunction(()=>!document.querySelector('.rangeSelected'));
        assert.equal(await p.evaluate(()=>find('demo-start').body),original);
    }else{
        const cut=p.locator('#floatingTools [data-tool="剪切"]');
        assert.equal(await cut.getAttribute('aria-disabled'),'false');
        // The touch selection starts with the whole word "Alpha".
        assert.equal(await doc.evaluate(d=>d._mixedRange().startOffset),0);
        await cut.tap();
        await p.waitForFunction(()=>find('demo-start').body===' end\n');
        await p.evaluate(()=>undo(false));
        assert.equal(await p.evaluate(()=>find('demo-start').body),original);
    }
    await context.close();
}
async function checkContinuousTouchRange(browser){
    for(const guest of [false,true]){
        const {p,context,errors}=await fixture(browser,true,null,null,guest);
        try{
            await p.evaluate(()=>{find('demo-start').body='Alpha beta gamma delta epsilon zeta\n\n:::equation touch-eq\nx^2\n:::\n\nOmega end\n';reindex();select('demo-start')});
            const doc=p.locator('.pane .visualDocument').first(),areas=doc.locator('.part-text .richText'),cdp=await context.newCDPSession(p);
            const at=(i,offset)=>areas.nth(i).evaluate((a,j)=>{const r=document.createRange();r.setStart(a.querySelector('p').firstChild,j);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},offset);
            const state=()=>doc.evaluate(d=>({text:d._mixedRange()?.toString(),keyboard:document.activeElement===d.querySelector('.rangeInput'),native:getSelection().toString()}));
            const dispatch=(type,point)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:point?[point]:[]});
            await areas.first().scrollIntoViewIfNeeded();
            await dispatch('touchStart',await at(0,2));
            await doc.locator('.rangeEnd:visible').waitFor();
            assert.equal((await state()).text,'Alpha');
            await dispatch('touchMove',await at(0,16));
            await p.waitForFunction(()=>document.querySelector('.pane .visualDocument')._mixedRange()?.toString()==='Alpha beta gamma');
            await dispatch('touchMove',await at(1,5));
            await p.waitForFunction(()=>document.querySelector('.pane .part-equation').classList.contains('rangeSelected'));
            await dispatch('touchEnd');
            await p.waitForTimeout(650);
            assert.match((await state()).text,/^Alpha[\s\S]*Omega$/);
            assert.equal((await state()).keyboard,false,'drag release must not enable the keyboard');
            assert.equal((await state()).native.replace(/\u200b/g,''),'','only the keyboard input sentinel may be natively selected');
            await doc.locator('.rangeEnd:visible').waitFor();
            assert.deepEqual(errors,[]);
        }finally{await context.close()}
    }
}
async function mockSystemKeyboard(p,visible){
    await p.evaluate(visible=>{
        if(visible){
            Object.defineProperty(visualViewport,'height',{configurable:true,get:()=>innerHeight-300})
        }else delete visualViewport.height;
        visualViewport.dispatchEvent(new Event('resize'))
    },visible);
    await p.waitForFunction(visible=>observedSystemKeyboard===visible,visible);
}
async function checkMobileRangeKeyboard(browser){
    const {p,context,errors}=await fixture(browser,true);
    await p.evaluate(()=>{find('demo-start').body='Alpha beta gamma\n';reindex();select('demo-start')});
    const doc=p.locator('.pane .visualDocument').first(),area=doc.locator('.part-text .richText').first(),cdp=await context.newCDPSession(p);
    const at=offset=>area.evaluate((a,i)=>{const r=document.createRange();r.setStart(a.querySelector('p').firstChild,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},offset);
    const longPress=async(offset=2)=>{await area.scrollIntoViewIfNeeded();await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[await at(offset)]});await doc.locator('.rangeEnd:visible').waitFor();await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})};
    const focused=()=>doc.evaluate(d=>document.activeElement===d.querySelector('.rangeInput'));
    const keyboard=p.locator('#systemKeyboardToggle');
    await keyboard.tap();
    assert.equal(await keyboard.getAttribute('aria-pressed'),null);
    await mockSystemKeyboard(p,true);
    await p.evaluate(()=>{window.keyboardHideCalls=0;const vk=navigator.virtualKeyboard;if(vk)Object.defineProperty(vk,'hide',{configurable:true,value:()=>window.keyboardHideCalls++})});
    await keyboard.tap();
    assert.equal(await p.evaluate(()=>mobileKeyboardRequested&&document.activeElement.matches(systemKeyboardControls)),true);
    assert.equal(await p.evaluate(()=>window.keyboardHideCalls),0,'repeated taps never hide the keyboard');
    await mockSystemKeyboard(p,false);
    assert.equal(await p.evaluate(()=>!mobileKeyboardRequested),true,'system dismissal clears the keyboard request');
    await longPress();
    const readingRange=await doc.evaluate(d=>d._mixedRange()?.toString());
    await p.waitForTimeout(550);
    assert.equal(await p.evaluate(()=>mobileKeyboardRequested),false);
    assert.equal(await area.getAttribute('inputmode'),'none');
    await keyboard.tap();
    assert.equal(await p.evaluate(()=>mobileKeyboardRequested),true);
    assert.equal(await focused(),true,'explicit keyboard opening focuses the logical selection');
    await mockSystemKeyboard(p,true);
    assert.equal(await doc.evaluate(d=>d._mixedRange()?.toString()),readingRange);
    const handle=await doc.locator('.rangeEnd:visible').boundingBox(),dest=await at(10);
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:handle.x+handle.width/2,y:handle.y+10}]});
    assert.equal(await focused(),true,'grabbing the handle keeps the keyboard input focused');
    await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:dest.x,y:dest.y+10}]});
    assert.equal(await focused(),true,'dragging the handle keeps the keyboard input focused');
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    assert.equal(await focused(),true,'drag release retains keyboard input');
    assert.equal(await p.evaluate(()=>mobileKeyboardRequested),true);
    await keyboard.tap();
    assert.equal(await p.evaluate(()=>mobileKeyboardRequested),true,'repeat tap is open-only');
    assert.equal(await focused(),true);
    await mockSystemKeyboard(p,false);
    assert.equal(await p.evaluate(()=>mobileKeyboardRequested),false);
    assert.equal(await doc.locator('.rangeInput').getAttribute('inputmode'),'none');
    assert.equal(await doc.evaluate(d=>d._mixedRange()?.toString()),'Alpha beta');
    await keyboard.tap();
    assert.equal(await doc.evaluate(d=>d._mixedRange()?.toString()),'Alpha beta');
    await cdp.send('Input.insertText',{text:'Replacement'});
    await p.waitForFunction(()=>find('demo-start').body==='Replacement gamma\n');
    assert.equal(await doc.evaluate(d=>!!d._mixedRange()),false);
    await p.waitForTimeout(550);await longPress();
    await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
    assert.equal(await p.evaluate(()=>find('demo-start').body),'Replacement gamma\n','composition preview does not modify the document');
    await cdp.send('Input.insertText',{text:'\u4e2d\u6587'});
    await p.waitForFunction(()=>find('demo-start').body==='\u4e2d\u6587 gamma\n');
    await p.waitForTimeout(550);await longPress(1);
    await doc.locator('.rangeInput').evaluate(a=>a.dispatchEvent(new InputEvent('beforeinput',{inputType:'deleteContentBackward',bubbles:true,cancelable:true})));
    await p.waitForFunction(()=>find('demo-start').body.trim()==='gamma');
    assert.deepEqual(errors,[]);await context.close()
}
async function checkSelectionReplacement(browser){
    const {p,context,errors}=await fixture(browser);
    const original='Alpha start\n\n:::equation selection-eq\nx^2\n:::\n\nOmega end\n';
    await p.evaluate(raw=>{find('demo-start').body=raw;reindex();select('demo-start');},original);
    const doc=p.locator('.pane .visualDocument').first(),areas=doc.locator('.part-text .richText');
    const at=(i,offset)=>areas.nth(i).evaluate((a,i)=>{const r=document.createRange();r.setStart(a.querySelector('p').firstChild,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},offset);
    const drag=async(i,a,j,b)=>{const start=await at(i,a),end=await at(j,b);await p.mouse.move(start.x,start.y);await p.mouse.down();await p.mouse.move(end.x,end.y,{steps:15});await p.mouse.up()};
    await drag(0,5,0,0);
    assert.equal(await p.evaluate(()=>getSelection().toString()),'Alpha');
    assert(await areas.first().evaluate(a=>a===document.activeElement&&getSelection().anchorOffset===5&&getSelection().focusOffset===0));
    await p.keyboard.insertText('Beta');await p.waitForFunction(()=>find('demo-start').body.startsWith('Beta start'));
    await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,original);
    await drag(0,6,1,5);
    assert.equal(await doc.locator('.part-equation.rangeSelected').count(),1);
    assert(await doc.evaluate(d=>!!d._mixedRange()&&document.activeElement===d));
    await p.keyboard.press('Delete');await p.waitForFunction(()=>find('demo-start').body==='Alpha  end\n');
    assert.deepEqual(errors,[]);await context.close()
}
async function checkSelectAllRange(browser){
    const {p,context,errors}=await fixture(browser);
    const original='Alpha start $a+b$\n\n:::equation all-eq\nx^2\n:::\n\n:::figure all-fig\nA figure\n\n![Swatches](/assets/demo.png)\n:::\n\n[[embed:demo-free]]\n\nOmega end\n';
    await p.evaluate(raw=>{find('demo-start').body=raw;reindex();select('demo-start')},original);
    const doc=p.locator('.pane .visualDocument').first(),first=doc.locator('.part-text .richText').first();
    await first.evaluate(a=>{a.focus();getSelection().collapse(a.querySelector('p').firstChild,3)});
    await p.keyboard.press('Control+A');
    await p.waitForFunction(()=>document.querySelectorAll('.pane .rangeSelected').length===2&&document.querySelector('.part-text .inlineAnnotation.rangeNoteSelected[data-note-id="demo-free"]'));
    assert.equal(await doc.evaluate(d=>{const r=d._mixedRange();return !!r&&r.startContainer===d.querySelector('.part-text .richText')&&r.startOffset===0&&r.endContainer===[...d.querySelectorAll('.part-text .richText')].at(-1)&&r.endOffset===r.endContainer.childNodes.length}),true);
    await p.keyboard.press('Control+C');
    await p.waitForFunction(()=>localClipboard?.includes('Omega end'));
    const copied=await p.evaluate(()=>localClipboard);
    assert(copied.includes('Alpha start $a+b$')&&copied.includes(':::equation ')&&copied.includes(':::figure ')&&copied.includes('[[embed:'));
    assert(!copied.includes(':::equation all-eq'));
    await p.keyboard.press('Control+X');
    await p.waitForFunction(()=>!find('demo-start').body.trim());
    assert((await p.evaluate(()=>localClipboard)).includes(':::equation all-eq'));
    await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,original);
    await first.focus();await p.keyboard.press('Control+A');await p.keyboard.press('Delete');
    await p.waitForFunction(()=>!find('demo-start').body.trim());
    await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,original);
    const formula=doc.locator('.part-equation math-field').first();
    await formula.focus();await p.keyboard.press('Control+A');
    assert.equal(await doc.evaluate(d=>!!d._mixedRange()),false);
    assert.equal(await formula.evaluate(f=>f.getValue(f.selection,'latex')),await formula.evaluate(f=>f.value));
    const title=p.locator('.pane .editableTitle').first();await title.focus();await p.keyboard.press('Control+A');
    assert.equal(await title.evaluate(t=>t.selectionStart===0&&t.selectionEnd===t.value.length),true);
    await p.evaluate(()=>{find('demo-start').body='Only one paragraph\n';reindex();select('demo-start')});
    await first.focus();await p.keyboard.press('Control+A');await p.keyboard.press('Backspace');
    await p.waitForFunction(()=>!find('demo-start').body.trim());
    assert.deepEqual(errors,[]);await context.close();
}
async function checkInlineMathCaret(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    const raw='Alpha $a+b$ middle $c^2$ Omega\n\nBefore $x$\\(y\\) after\n\n01234567890123456789\n\nPrefix $abcdefghijklmnop$ suffix';
    await p.evaluate(raw=>{find('demo-start').body=raw;clearAnnotationPlacement(find('demo-free'));reindex();select('demo-start');},raw);
    const areas=p.locator('.pane .part-text .richText'),area=areas.first(),field=area.locator('math-field').first();
    await field.waitFor();await p.waitForFunction(()=>document.querySelector('.pane .richText math-field')?.lastOffset===3);
    await p.evaluate(async()=>{await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))});
    const setText=async(loc,index,offset)=>loc.evaluate((a,[i,o])=>{a.focus();getSelection().collapse(a.querySelector('p').childNodes[i],o)},[index,offset]);
    const textAt=async(text,offset)=>p.waitForFunction(([t,o])=>{const s=getSelection();return document.activeElement?.classList.contains('richText')&&s.isCollapsed&&s.focusNode?.data===t&&s.focusOffset===o},[text,offset]);
    const mathAt=async(loc,offset)=>{await p.waitForFunction(()=>document.activeElement?.tagName==='MATH-FIELD');assert.equal(await loc.evaluate(f=>document.activeElement===f),true);await p.waitForFunction(o=>document.activeElement?.position===o,offset)};
    for(const [index,offset,key,near,entry,exit,far] of [[0,5,'ArrowRight',6,0,' middle ',0],[2,1,'ArrowLeft',0,3,'Alpha ',6]]){
        await setText(area,index,offset);
        await p.keyboard.press(key);await textAt(index===0?'Alpha ':' middle ',near);
        await p.keyboard.press(key);await mathAt(field,entry);
        for(let i=1;i<=3;i++){await p.keyboard.press(key);await mathAt(field,key==='ArrowRight'?i:3-i)}
        await p.keyboard.press(key);await textAt(exit,far);
        await p.keyboard.press(key);await textAt(exit,far+(key==='ArrowRight'?1:-1))
    }
    // Pointer clicks next to the formula must land in the surrounding text,
    // not the nested contenteditable or the start of the paragraph.
    for(const [index,offset,text] of [[0,4,'Alpha '],[2,2,' middle ']]){
        const pos=await area.evaluate((a,[i,o])=>{const r=document.createRange();r.setStart(a.querySelector('p').childNodes[i],o);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:(b.top+b.bottom)/2}},[index,offset]);
        if(mobile)await p.touchscreen.tap(pos.x,pos.y);else await p.mouse.click(pos.x,pos.y);
        await textAt(text,offset)
    }
    const adjacent=areas.nth(1),adjacentFields=adjacent.locator('math-field');
    await adjacent.evaluate(a=>{a.focus();const atom=a.querySelector('.inlineMathAtom');getSelection().collapse(atom.previousSibling,atom.previousSibling.length)});
    await p.keyboard.press('ArrowRight');await mathAt(adjacentFields.first(),0);
    await p.keyboard.press('ArrowRight');await mathAt(adjacentFields.first(),1);
    await p.keyboard.press('ArrowRight');
    await p.waitForFunction(()=>document.activeElement?.classList.contains('richText'));
    await p.keyboard.press('ArrowRight');await mathAt(adjacentFields.nth(1),0);
    await p.keyboard.press('ArrowRight');await mathAt(adjacentFields.nth(1),1);
    await p.keyboard.press('ArrowRight');await textAt(' after',0);
    // Align the caret in the previous paragraph with the interior of a
    // formula on the next line. ArrowDown should land beside that formula.
    const from=areas.nth(2),to=areas.nth(3);
    await to.scrollIntoViewIfNeeded();
    const dest=await to.locator('.inlineMathAtom').boundingBox();
    await from.evaluate((a,x)=>{a.focus();const n=a.querySelector('p').firstChild;let best=0,d=Infinity;for(let i=0;i<=n.length;i++){const r=document.createRange();r.setStart(n,i);r.collapse(true);const delta=Math.abs(r.getBoundingClientRect().x-x);if(delta<d){best=i;d=delta}}getSelection().collapse(n,best)},dest.x+dest.width*.3);
    await p.keyboard.press('ArrowDown');await textAt('Prefix ',7);
    assert.equal(await p.evaluate(()=>find('demo-start').body),raw);
    assert.deepEqual(errors,[]);await context.close()
}
async function checkDisplayMathCaret(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    const raw='Before\n\n:::equation eq-one\na+b\n:::\n\n:::equation eq-two\nx+y\n:::\n\nAfter';
    await p.evaluate(raw=>{find('demo-start').body=raw;clearAnnotationPlacement(find('demo-free'));reindex();select('demo-start');},raw);
    const areas=p.locator('.pane .part-text .richText'),one=p.locator('[data-object="eq-one"] math-field'),two=p.locator('[data-object="eq-two"] math-field');
    await p.waitForFunction(()=>document.querySelector('[data-object="eq-one"] math-field')?.lastOffset===3);
    const textAt=async(text,end)=>{await p.waitForFunction(([text,end])=>{const a=document.activeElement,s=getSelection();if(!a?.classList.contains('richText')||a.innerText.trim()!==text||!s.rangeCount||!s.isCollapsed||!a.contains(s.anchorNode))return false;
        const r=s.getRangeAt(0).cloneRange();if(end)r.setEndAfter(a.lastChild);else r.setStartBefore(a.firstChild);
        return !r.toString().replace(/[\r\n]/g,'')},[text,end])};
    const mathAt=async(loc,offset)=>{const id=await loc.evaluate(f=>f.closest('.visualCard').dataset.object);await p.waitForFunction(([id,o])=>document.activeElement?.closest('.visualCard')?.dataset.object===id&&document.activeElement?.position===o,[id,offset])};
    await areas.first().evaluate(a=>{a.focus();const n=a.querySelector('p').firstChild;getSelection().collapse(n,n.length)});
    await p.keyboard.press('ArrowRight');await mathAt(one,0);
    for(let i=1;i<=3;i++){await p.keyboard.press('ArrowRight');await mathAt(one,i)}
    await p.keyboard.press('ArrowRight');await mathAt(two,0);
    for(let i=1;i<=3;i++){await p.keyboard.press('ArrowRight');await mathAt(two,i)}
    await p.keyboard.press('ArrowRight');await textAt('After',false);
    await p.keyboard.press('ArrowLeft');await mathAt(two,3);
    for(let i=2;i>=0;i--){await p.keyboard.press('ArrowLeft');await mathAt(two,i)}
    await p.keyboard.press('ArrowLeft');await mathAt(one,3);
    for(let i=2;i>=0;i--){await p.keyboard.press('ArrowLeft');await mathAt(one,i)}
    await p.keyboard.press('ArrowLeft');await textAt('Before',true);
    // Vertical entry must use the adjacent display formula, not skip to the
    // next prose card; a single-line formula exits in both directions.
    await areas.first().evaluate(a=>{a.focus();const n=a.querySelector('p').firstChild;getSelection().collapse(n,2)});
    await p.keyboard.press('ArrowDown');await mathAt(one,0);
    await p.keyboard.press('ArrowDown');await mathAt(two,0);
    await p.keyboard.press('ArrowDown');await textAt('After',false);
    await p.keyboard.press('ArrowUp');await mathAt(two,3);
    await p.keyboard.press('ArrowUp');await mathAt(one,3);
    await p.keyboard.press('ArrowUp');await textAt('Before',true);
    assert.equal(await p.evaluate(()=>find('demo-start').body),raw);
    await p.keyboard.type('!');assert.match(await p.evaluate(()=>find('demo-start').body),/^Before!\n/);
    assert.deepEqual(errors,[]);await context.close()
}
async function checkInlineMathRange(browser){
    const {p,context,errors}=await fixture(browser);
    const raw='Alpha $a+b$ middle $c^2$ Omega\n\n:::equation range-math\nx^2\n:::\n\nLast paragraph\n';
    await p.evaluate(raw=>{find('demo-start').body=raw;clearAnnotationPlacement(find('demo-free'));reindex();select('demo-start')},raw);
    const doc=p.locator('.pane .visualDocument').first(),area=doc.locator('.part-text .richText').first(),atoms=area.locator('.inlineMathAtom');
    await atoms.nth(1).waitFor();
    const key=key=>p.keyboard.press('Shift+'+key);
    const boundary=(i,after)=>area.evaluate((a,[i,after])=>{
        a.focus();const atom=a.querySelectorAll('.inlineMathAtom')[i],r=inlineMathEdge(atom,after);
        getSelection().collapse(r.startContainer,r.startOffset)
    },[i,after]);
    const checkFocus=(i,after)=>area.evaluate((a,[i,after])=>{
        const r=inlineMathEdge(a.querySelectorAll('.inlineMathAtom')[i],after),s=getSelection();
        return s.focusNode===r.startContainer&&s.focusOffset===r.startOffset&&document.activeElement===a
    },[i,after]);
    for(const [i,forward,reverse] of [[0,'ArrowRight','ArrowLeft'],[1,'ArrowLeft','ArrowRight']]){
        const right=forward==='ArrowRight';await boundary(i,!right);
        await key(forward);assert(await checkFocus(i,right),'Shift+Arrow crosses an inline atom');
        await p.waitForFunction(()=>document.querySelectorAll('.inlineMathAtom.rangeMathSelected').length===1);
        await key(forward);assert(!await checkFocus(i,right),'Shift+Arrow continues into text');
        await key(reverse);assert(await checkFocus(i,right),'reverse extension shrinks text');
        await key(reverse);assert(await checkFocus(i,!right),'reverse extension shrinks the atom');
        assert(await p.evaluate(()=>getSelection().isCollapsed));
        await p.waitForFunction(()=>!document.querySelector('.rangeMathSelected'));
    }
    // Cross an independent formula, then return through the last inline atom.
    await area.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a);r.collapse(false);getSelection().collapse(r.startContainer,r.startOffset)});
    await key('ArrowRight');await p.waitForFunction(()=>document.querySelector('.part-equation.rangeSelected'));
    await key('ArrowLeft');await p.waitForFunction(()=>!document.querySelector('.part-equation.rangeSelected'));
    for(let i=0;i<12;i++)await key('ArrowLeft');
    await p.waitForFunction(()=>document.querySelectorAll('.inlineMathAtom.rangeMathSelected').length===1);
    await p.keyboard.press('ArrowRight');
    await area.scrollIntoViewIfNeeded();
    await p.evaluate(async()=>{await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))});
    const count=()=>area.locator('.rangeMathSelected').count();
    const at=async(n,i)=>area.evaluate((a,[n,i])=>{const t=[...a.querySelector('p').childNodes].filter(x=>x.nodeType===3)[n],r=document.createRange();r.setStart(t,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},[n,i]);
    const start=await at(0,2),middle=await at(1,3),end=await at(2,3);
    const initial=await atoms.first().boundingBox();
    await p.mouse.move(start.x,start.y);await p.mouse.down();await p.mouse.move(end.x,end.y,{steps:16});
    await p.waitForFunction(()=>document.querySelectorAll('.inlineMathAtom.rangeMathSelected').length===2).catch(async err=>{console.log('inline range',errors,await p.evaluate(({start,end})=>({selection:getSelection().toString(),anchor:getSelection().anchorNode?.nodeName,focus:getSelection().focusNode?.nodeName,atoms:[...document.querySelectorAll('.inlineMathAtom')].map(a=>({cls:a.className,rect:a.getBoundingClientRect().toJSON()})),hits:[start,end].map(({x,y})=>document.elementFromPoint(x,y)?.outerHTML.slice(0,300))}),{start,end}));throw err});
    assert.deepEqual(await atoms.first().boundingBox(),initial,'range highlight must not change layout');
    assert.equal(await atoms.first().evaluate(a=>getComputedStyle(a).outlineWidth),'2px');
    await p.mouse.move(middle.x,middle.y,{steps:10});await p.mouse.up();
    await p.waitForFunction(()=>document.querySelectorAll('.inlineMathAtom.rangeMathSelected').length===1);
    assert.equal(await atoms.first().evaluate(a=>a.classList.contains('rangeMathSelected')),true);
    // A range ending just before the atom must not select it.
    await area.evaluate(a=>{const p=a.querySelector('p'),r=document.createRange();r.setStart(p.firstChild,0);r.setEndBefore(p.querySelector('.inlineMathAtom'));getSelection().removeAllRanges();getSelection().addRange(r)});
    await p.waitForFunction(()=>!document.querySelector('.rangeMathSelected'));
    await p.mouse.move(end.x,end.y);await p.mouse.down();await p.mouse.move(start.x,start.y,{steps:16});await p.mouse.up();
    await p.waitForFunction(()=>document.querySelectorAll('.inlineMathAtom.rangeMathSelected').length===2);
    await p.mouse.click(middle.x,middle.y);await p.waitForFunction(()=>!document.querySelector('.rangeMathSelected'));
    const field=atoms.first().locator('math-field');await field.focus();await p.keyboard.press('Control+A');
    assert.equal(await field.evaluate(f=>f.getValue(f.selection,'latex')),await field.evaluate(f=>f.value));
    assert.equal(await count(),0,'MathLive internal selection is not an outer atom selection');
    await area.focus();await p.keyboard.press('Control+A');await p.waitForFunction(()=>document.querySelectorAll('.inlineMathAtom.rangeMathSelected').length===2&&document.querySelector('.part-equation.rangeSelected'));
    await p.keyboard.press('Escape');await p.waitForFunction(()=>!document.querySelector('.rangeMathSelected'));
    assert.equal(await p.evaluate(()=>find('demo-start').body),raw);assert.deepEqual(errors,[]);await context.close();
}
async function checkMouseRange(browser){
    const {p,context,errors}=await fixture(browser);
    const original='Alpha start\n\nMiddle paragraph\n\n:::equation drag-eq\nx^2\n:::\n\nOmega end\n';
    await p.evaluate(raw=>{find('demo-start').body=raw;clearAnnotationPlacement(find('demo-free'));reindex();select('demo-start')},original);
    const doc=p.locator('.pane .visualDocument').first(),areas=doc.locator('.part-text .richText');
    const at=(i,offset)=>areas.nth(i).evaluate((a,i)=>{const r=document.createRange();r.setStart(a.querySelector('p').firstChild,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},offset);
    const drag=async(i,a,j,b)=>{const start=await at(i,a),end=await at(j,b);await p.mouse.move(start.x,start.y);await p.mouse.down();await p.mouse.move(end.x,end.y,{steps:15});await p.mouse.up()};
    const mixed=()=>doc.evaluate(d=>!!d._mixedRange());
    await drag(0,0,0,5);assert.equal(await mixed(),false);assert.equal(await p.evaluate(()=>getSelection().toString()),'Alpha');
    await drag(0,6,1,6);assert.equal(await mixed(),true);await p.keyboard.press('Control+C');
    await p.waitForFunction(()=>localClipboard==='start\n\nMiddle');
    await drag(2,5,0,6);assert.equal(await mixed(),true);assert.equal(await doc.locator('.part-equation.rangeSelected').count(),1);
    await p.keyboard.press('Control+X');await p.waitForFunction(()=>find('demo-start').body==='Alpha  end\n');
    assert((await p.evaluate(()=>localClipboard)).includes(':::equation drag-eq'));
    await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,original);
    const start=await at(0,0),far=await at(1,6),back=await at(0,5);
    await p.mouse.move(start.x,start.y);await p.mouse.down();await p.mouse.move(far.x,far.y,{steps:10});assert.equal(await mixed(),true);
    await p.mouse.move(back.x,back.y,{steps:10});await p.mouse.up();assert.equal(await mixed(),false);assert.equal(await p.evaluate(()=>getSelection().toString()),'Alpha');
    await drag(0,6,2,5);await p.keyboard.press('Delete');await p.waitForFunction(()=>find('demo-start').body==='Alpha  end\n');
    assert.deepEqual(errors,[]);await context.close();
}
async function checkDragSelectionPerformance(browser){
    const {p,context,errors}=await fixture(browser);
    try{
        await p.evaluate(()=>{
            const n=find('demo-start');
            n.body=['Alpha beta gamma delta','Second paragraph text',...Array.from({length:80},(_,i)=>'Unchanged paragraph '+i)].join('\n\n');
            clearAnnotationPlacement(find('demo-free'));reindex();select(n.id);
            const past=structuredClone(db);past.thesis.find(x=>x.id===n.id).body=n.body.replace('Unchanged paragraph 79','Old paragraph 79');
            openLiveDiff({id:'a'.repeat(40),message:'Before'},past);
            if(!floatingToolsEnabled)toggleFloatingTools();
        });
        const areas=p.locator('.pane .visualDocument').first().locator('.part-text .richText');
        const at=(i,offset)=>areas.nth(i).evaluate((a,offset)=>{const r=document.createRange();r.setStart(a.querySelector('p').firstChild,offset);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},offset);
        const start=await at(0,0),mid=await at(0,6),end=await at(0,16),cross=await at(1,6);
        await p.evaluate(()=>{
            window.dragCost={clones:0,reviews:0,toolbars:0};
            const clone=Range.prototype.cloneContents,units=reviewUnits,toolbar=currentToolbarItems;
            Range.prototype.cloneContents=function(){dragCost.clones++;return clone.call(this)};
            reviewUnits=(...a)=>{dragCost.reviews++;return units(...a)};
            currentToolbarItems=(...a)=>{dragCost.toolbars++;return toolbar(...a)};
        });
        await p.mouse.move(start.x,start.y);await p.mouse.down();await p.mouse.move(mid.x,mid.y,{steps:5});
        await p.waitForFunction(()=>mouseRangeDragActive);
        await p.evaluate(()=>{dragCost.clones=dragCost.reviews=dragCost.toolbars=0});
        await p.mouse.move(end.x,end.y,{steps:15});await p.mouse.move(cross.x,cross.y,{steps:15});
        await p.waitForFunction(()=>document.querySelector('.pane .visualDocument')._mixedRange());
        assert.deepEqual(await p.evaluate(()=>({...dragCost})),{clones:0,reviews:0,toolbars:0});
        await p.mouse.move(end.x,end.y,{steps:10});await p.mouse.up();
        assert.equal(await p.evaluate(()=>getSelection().toString()),'Alpha beta gamma');
        await p.waitForFunction(()=>!mouseRangeDragActive&&dragCost.toolbars>0&&dragCost.reviews>0);
        assert.deepEqual(errors,[]);
    }finally{await context.close()}
}
async function checkReviewGestureCache(browser){
    const {p,context,errors}=await fixture(browser);
    try{
        await p.evaluate(()=>{
            const n=find('demo-start'),past=structuredClone(db);
            n.body='Alpha beta gamma delta epsilon zeta. [[embed:demo-note]]';
            past.thesis.find(x=>x.id===n.id).body='Old text gamma delta epsilon zeta. [[embed:demo-note]]';
            find('demo-note').body='New note';past.blocks.find(x=>x.id==='demo-note').body='Old note';
            for(let i=0;i<8;i++){
                const id='stress-'+i,note='stress-note-'+i,anchor=' [[embed:'+note+']]';
                db.thesis.push({...n,id,parent:null,title:id,order:i+2,body:'ABCDEF '.repeat(700)+anchor});
                past.thesis.push({...n,id,parent:null,title:id,order:i+2,body:'UVWXYZ '.repeat(700)+anchor});
                db.blocks.push({id:note,body:'Same note',parent:null,order:i+5,level:1});
                past.blocks.push({id:note,body:'Same note',parent:null,order:i+5,level:1});
            }
            clearAnnotationPlacement(find('demo-free'));reindex();select(n.id);
            openLiveDiff({id:'a'.repeat(40),time:'2026-12-01T00:00:00Z'},past);
            setReviewMode('additions');
            window.gestureCost={builds:0,alignments:0,projections:0,remember:0,frameMs:0};
            const build=buildReviewUnits,chars=Diff.diffChars,project=refreshReviewProjection,remember=reviewRememberCaret;
            buildReviewUnits=(...args)=>{gestureCost.builds++;return build(...args)};
            Diff.diffChars=(a,b,...args)=>{if(a.length>4000&&b.length>4000)gestureCost.alignments++;return chars(a,b,...args)};
            refreshReviewProjection=(...args)=>{gestureCost.projections++;return project(...args)};
            reviewRememberCaret=(...args)=>{gestureCost.remember++;return remember(...args)};
            document.addEventListener('pointerdown',()=>{const start=performance.now();requestAnimationFrame(()=>gestureCost.frameMs=performance.now()-start)},true);
        });
        const area=p.locator('.pane .visualDocument .richText').first();
        const at=offset=>area.evaluate((a,i)=>{const walker=document.createTreeWalker(a.querySelector('p'),NodeFilter.SHOW_TEXT),r=document.createRange();let t;while(t=walker.nextNode()){if(t.length&&i<=t.length)break;i-=t.length}r.setStart(t,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},offset);
        for(const mode of ['additions','diff']){
            await p.evaluate(mode=>{setReviewMode(mode);gestureCost.builds=gestureCost.alignments=gestureCost.projections=gestureCost.remember=0},mode);
            const a=await at(0),b=await at(16);
            await p.mouse.move(a.x,a.y);await p.mouse.down();await p.mouse.move(b.x,b.y,{steps:8});
            assert.equal(await p.evaluate(()=>gestureCost.remember),0);
            assert.equal(await p.evaluate(()=>gestureCost.builds),0);
            await p.mouse.up();
            await p.waitForFunction(()=>gestureCost.remember>0);
            assert.equal(await p.evaluate(()=>getSelection().toString()),'Alpha beta gamma');
            assert.equal(await p.evaluate(()=>gestureCost.builds),0);
            console.log(mode,'drag',JSON.stringify(await p.evaluate(()=>gestureCost)));
            await p.evaluate(()=>{
                window.savedBodyRanges=[...CSS.highlights.get('paper-review-added')].filter(r=>paneBox.contains(r.startContainer));
                gestureCost.projections=0;
            });
            await p.locator('.pane .inlineAnnotation[data-note-id="demo-note"]').first().click();
            await p.waitForFunction(()=>dialog.open&&dialog._noteId==='demo-note');
            assert.equal(await p.evaluate(()=>gestureCost.projections),0);
            assert(await p.evaluate(()=>savedBodyRanges.every(r=>CSS.highlights.get('paper-review-added').has(r))));
            assert(await p.evaluate(()=>[...CSS.highlights.get('paper-review-added')].some(r=>dialog.contains(r.startContainer))));
            await p.evaluate(()=>closeWorkbenchDialog());
            await p.waitForFunction(()=>!dialog.open&&[...CSS.highlights.get('paper-review-added')].every(r=>!dialog.contains(r.startContainer)));
            assert(await p.evaluate(()=>savedBodyRanges.every(r=>CSS.highlights.get('paper-review-added').has(r))));
        }
        const cache=await p.evaluate(()=>{
            const base=paneLiveComparison().past,first=reviewUnits(base,db,true);
            const same=first===reviewUnits(base,db,true);
            gestureCost.builds=gestureCost.alignments=0;
            find('demo-start').title+=' edited';reindex();
            const next=reviewUnits(base,db,true),unrelated=gestureCost.alignments;
            find('stress-0').body+=' more';reindex();reviewUnits(base,db,true);
            return {same,invalidated:first!==next,title:next.some(u=>u.kind==='title'&&u.owner==='demo-start'),unrelated,changed:gestureCost.alignments,builds:gestureCost.builds}
        });
        assert.deepEqual(cache,{same:true,invalidated:true,title:true,unrelated:0,changed:1,builds:2});
        assert.deepEqual(errors,[]);
    }finally{await context.close()}
}
async function checkAnnotationLines(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    try{
        const original='Alpha\n\n[[embed:demo-note]]\n\nOmega\n';
        const reset=raw=>p.evaluate(raw=>{
            clearAnnotationPlacement(find('demo-free'));find('demo-note').annotation={owner:'demo-start'};
            find('demo-start').body=raw;reindex();select('demo-start');renderPanes();undoStack=[];redoStack=[];
            if(!floatingToolsEnabled)toggleFloatingTools()
        },raw);
        const doc=p.locator('.pane.activepane .visualDocument').first(),areas=doc.locator('.part-text .richText');
        const body=()=>p.evaluate(()=>find('demo-start').body);
        const press=loc=>loc[mobile?'tap':'click']();
        const marker=id=>areas.locator('.inlineAnnotation[data-note-id="'+id+'"]');
        const indices=()=>doc.locator('.part-text').evaluateAll(cards=>cards.map(c=>c.dataset.paragraphIndex??null));
        await reset(original);
        assert.deepEqual(await indices(),['0',null,'1']);
        assert.deepEqual(await p.evaluate(()=>reviewParts(find('demo-start').body).map(p=>p.paragraphIndex)),[0,1]);
        assert.equal(await doc.locator('[data-object],.partFold:visible').count(),0);
        assert(!await p.evaluate(()=>pageFoldTargets(0).includes('object:demo-start:demo-note')));
        assert.equal((await areas.nth(1).innerText()).trim(),'※');
        await press(marker('demo-note'));
        await p.locator('#dialog[open] .richText').first().waitFor();
        assert.equal(await p.evaluate(()=>dialog._noteId),'demo-note');
        await p.evaluate(()=>closeWorkbenchDialog());
        assert.equal(await body(),original);
        await areas.nth(1).evaluate(a=>{a.focus();getSelection().collapse(a.querySelector('p'),0)});
        await p.keyboard.insertText('Added');
        assert.equal(await body(),original.replace('[[embed:', 'Added[[embed:'));
        assert.deepEqual(await indices(),['0','1','2']);
        await p.evaluate(()=>undo(false));
        assert.equal(await body(),original);
        assert.deepEqual(await indices(),['0',null,'1']);
        await p.evaluate(()=>deleteNode(find('demo-note')));
        assert(await areas.nth(1).isHidden());
        await p.evaluate(()=>undo(false));
        assert(await marker('demo-note').isVisible());
        const commit=async label=>{
            await p.locator('#dialog[open] .richText').first().fill(label);
            await p.evaluate(()=>closeWorkbenchDialog());
            const note=await p.evaluate(label=>db.blocks.find(n=>n.body.trim()===label),label);
            assert.equal(note.annotation?.owner,'demo-start',label);
            assert(!note.freePlacements?.length,label);
            assert.equal(await marker(note.id).count(),1,label);
            return note.id
        };
        for(const method of mobile?['shortcut','toolbar']:['shortcut','toolbar','context']){
            await reset(original);
            await press(areas.first());await p.keyboard.press('End');await p.keyboard.press('Enter');
            if(method!=='shortcut')await p.keyboard.press('Enter');
            const before=await body();
            if(method==='shortcut')await p.keyboard.press('Control+f');
            if(method==='toolbar')await press(p.locator('#floatingTools [data-tool="新建批注"]'));
            if(method==='context'){
                await contextAt(p,areas.first().locator('p:has(>br:only-child)').first());
                await menu(p,'新建批注').click()
            }
            const id=await commit('Blank '+method);
            const at=method==='context'?before.indexOf('<br>'):before.lastIndexOf('<br>');
            const expected=before.slice(0,at)+'[[embed:'+id+']]'+before.slice(at);
            assert.equal(await body(),expected,method);
            await p.evaluate(()=>undo(false));assert.equal(await body(),before);
            await p.evaluate(()=>undo(true));assert.equal(await body(),expected);
            await p.waitForFunction(()=>!dirty&&!saving);
            await p.reload();await p.waitForFunction(()=>typeof db!=='undefined'&&db&&readingReady);
            await p.evaluate(()=>select('demo-start'));
            assert.equal(await body(),expected);
            assert(await marker(id).isVisible());assert(await marker('demo-note').isVisible())
        }
        const eq=':::equation line-eq\nx=1\n:::\n';
        await reset(eq);
        const enter=async()=>{await press(doc.locator('.part-equation .visualCardHead'));await p.keyboard.press('Enter');await p.keyboard.press('Control+f')};
        await enter();await p.locator('#dialog[open] .richText').first().waitFor();
        await p.evaluate(()=>closeWorkbenchDialog());
        await p.locator('.pane .editableHeading .editableTitle').first().focus();
        await areas.first().waitFor({state:'detached'});
        assert.equal(await body(),eq);
        await enter();const id=await commit('After equation');
        assert.equal(await body(),eq+'\n[[embed:'+id+']]<br>\n');
        assert.deepEqual(errors,[])
    }finally{await context.close()}
}
async function checkRangeAnnotations(browser){
    const {p,context,errors}=await fixture(browser);
    const raw='Alpha start [[embed:demo-note]]\n\n:::equation drag-eq\nx^2\n:::\n\n:::figure drag-fig\nCaption\n\n![Demo](/assets/demo.png "wb-id:drag-sub")\n:::\n\n:::table drag-tab\nCaption\n\n| A |\n| --- |\n| 1 |\n:::\n\n[[embed:standalone-note]]\n\nOmega end\n';
    await p.evaluate(raw=>{
        const make=(id,body,extra={})=>db.blocks.push({id,body,parent:null,level:1,order:db.blocks.length,file:'blocks/'+id+'.md',...extra});
        make('standalone-note','Standalone note');make('bound-note','Bound note',{objectBindings:[{targetId:'drag-sub'}]});
        find('demo-start').body=raw;clearAnnotationPlacement(find('demo-free'));reindex();select('demo-start');
        for(const card of document.querySelectorAll('.pane .visualCard[data-object]'))card._setFolded(true,false);
        const page=document.querySelector('.pane .page'),card=page.querySelector('.part-table');find('demo-free').freePlacements=[{id:'free-range',pageId:'demo-start',x:.03,y:card.getBoundingClientRect().top-page.getBoundingClientRect().top+8}];refreshFreeNotes();
    },raw);
    const doc=p.locator('.pane .visualDocument').first(),areas=doc.locator('.part-text .richText');
    const at=(i,offset)=>areas.nth(i).evaluate((a,i)=>{const r=document.createRange();r.setStart(a.querySelector('p').firstChild,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},offset);
    const drag=async()=>{const start=await at(0,6),end=await at(-1,5);await p.mouse.move(start.x,start.y);await p.mouse.down();await p.mouse.move(end.x,end.y,{steps:20});await p.mouse.up()};
    const ids=['demo-note','standalone-note','bound-note','demo-free'];
    await drag();await p.waitForFunction(()=>document.querySelectorAll('.visualCard.rangeSelected').length===3);
    assert(await p.evaluate(()=>['demo-note','standalone-note','demo-free'].every(id=>document.querySelector('.rangeNoteSelected[data-note-id="'+id+'"]'))));
    await p.keyboard.press('Control+C');await p.waitForFunction(()=>rangeNoteClipboardValue(localClipboard)?.notes.length===4);
    const copy=await p.evaluate(()=>localClipboard);assert(copy.includes(':::equation ')&&copy.includes(':::figure ')&&copy.includes(':::table '));
    const paste=async()=>{await p.evaluate(()=>select('demo-method'));await p.locator('.pane .richText').first().evaluate(a=>{a.focus();const data=new DataTransfer();data.setData('text/plain',localClipboard);a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}))})};
    await paste();await p.waitForFunction(()=>db.blocks.length===8);
    assert(await p.evaluate(ids=>ids.every(id=>annotationLocations(find(id)).length===1)&&db.blocks.every(n=>annotationLocations(n).length===1)&&db.blocks.filter(n=>n.body==='Bound note').some(n=>n.id!=='bound-note'&&resolve(n.objectBindings[0].targetId)?.owner==='demo-method'),ids));
    await p.evaluate(()=>undo(false));await p.waitForFunction(()=>db.blocks.length===4);await p.evaluate(()=>{select('demo-start');for(const card of document.querySelectorAll('.pane .visualCard[data-object]'))card._setFolded(true,false)});
    await drag();await p.keyboard.press('Control+X');await p.waitForFunction(()=>find('demo-start').body==='Alpha  end\n');
    assert(await p.evaluate(ids=>ids.every(id=>!annotationLocations(find(id)).length),ids));
    await paste();await p.waitForFunction(()=>find('demo-method').body.includes(':::equation drag-eq'));
    assert(await p.evaluate(ids=>db.blocks.length===4&&ids.every(id=>annotationLocations(find(id)).length===1)&&resolve(find('bound-note').objectBindings[0].targetId)?.owner==='demo-method',ids));
    await p.evaluate(()=>{undo(false);undo(false);select('demo-start');for(const card of document.querySelectorAll('.pane .visualCard[data-object]'))card._setFolded(true,false)});
    await drag();await p.keyboard.press('Delete');await p.waitForFunction(()=>trashEntries().length===4&&activeAnnotations().length===0);
    await p.evaluate(()=>undo(false));assert.equal(await p.evaluate(()=>find('demo-start').body),raw);assert.equal(await p.evaluate(()=>db.blocks.length),4);
    assert.deepEqual(errors,[]);await context.close();
}
async function checkCodeAnnotationRedo(browser){
    const {p,context,errors}=await fixture(browser);
    try{
        const raw='**Auxiliary:** `C > C_eq and precipitation`\n';
        await p.evaluate(raw=>{find('demo-start').body=raw;reindex();select('demo-start')},raw);
        const area=p.locator('.pane .part-text .richText').first();
        await area.evaluate(a=>{
            const t=a.querySelector('code').firstChild,r=document.createRange();
            r.setStart(t,4);r.setEnd(t,t.length);const binding=a.closest('.visualDocument')._rangeAnnotationBinding(r);
            const b=r.getBoundingClientRect();newAnnotation(binding,{clientX:b.left,clientY:b.bottom})
        });
        await p.locator('#dialog .richText').first().fill('Code range note');
        await p.evaluate(()=>closeWorkbenchDialog());
        const after=await p.evaluate(()=>find('demo-start').body);
        assert.match(after,/\[\[embed:[^\]]+\]\]C_eq and precipitation\[\[endembed:[^\]]+\]\]/);
        await p.evaluate(()=>undo(false));
        await p.waitForFunction(raw=>find('demo-start').body===raw,raw);
        await p.evaluate(()=>undo(true));
        await p.waitForFunction(after=>find('demo-start').body===after,after);
        await p.evaluate(()=>select('demo-start'));
        await p.waitForFunction(()=>textAnnotationRanges.some(x=>x.chip.isConnected&&x.range.toString()==='C_eq and precipitation'));
        const result=await area.evaluate((a,source)=>{
            const historical=el('div'),preview=el('div');historyMarkdown(source,historical);markdown(source,preview);
            return {source:richMarkdown(a),start:!!a.querySelector('code .inlineAnnotation'),end:!!a.querySelector('code .annotationEnd'),
                highlighted:textAnnotationRanges.some(x=>x.chip.isConnected&&x.range.toString()==='C_eq and precipitation'),
                historyStart:!!historical.querySelector('code .historicalAnnotation'),historyEnd:!!historical.querySelector('code .historicalAnnotationEnd'),
                leaked:[a,historical,preview].some(h=>h.textContent.includes('data-wb-token')||h.querySelector('[data-wb-token]'))}
        },after);
        assert.deepEqual(result,{source:after.trim(),start:true,end:true,highlighted:true,historyStart:true,historyEnd:true,leaked:false});
        assert.deepEqual(errors,[])
    }finally{await context.close()}
}
async function checkLocalRangeAnnotations(browser){
    const {p,context,errors}=await fixture(browser);
    const raw='Alpha [[embed:demo-note]]marked words[[endembed:demo-note]] Omega\n';
    await p.evaluate(raw=>{clearAnnotationPlacement(find('demo-free'));const note=find('demo-note');clearAnnotationPlacement(note);note.annotation={owner:'demo-start'};find('demo-start').body=raw;reindex();select('demo-start')},raw);
    await p.waitForFunction(()=>textAnnotationRanges.some(x=>x.chip.isConnected&&x.chip.dataset.noteId==='demo-note'));
    const at=offset=>p.evaluate(offset=>{const {range}=textAnnotationRanges.find(x=>x.chip.isConnected&&x.chip.dataset.noteId==='demo-note');const r=document.createRange();r.setStart(range.startContainer.childNodes[range.startOffset],offset);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},offset);
    const drag=async(a,b)=>{const start=await at(a),end=await at(b);await p.mouse.move(start.x,start.y);await p.mouse.down();await p.mouse.move(end.x,end.y,{steps:12});await p.mouse.up();assert(await p.evaluate(()=>!(document.querySelector('.rangeNoteSelected[data-note-id="demo-note"]')||selectedNoteId||dialog.open)));assert.equal(await p.evaluate(()=>getSelection().toString()),'marked words'.slice(Math.min(a,b),Math.max(a,b)))};
    await drag(2,9);assert.equal(await p.evaluate(()=>dialog.open),false);
    assert.equal(await p.evaluate(()=>CSS.highlights.get('paper-annotation')?.size),1);
    await p.keyboard.press('Control+C');assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),'rked wo');
    await drag(9,2);await p.keyboard.press('Control+X');await p.waitForFunction(()=>find('demo-start').body.includes('mards[[endembed:demo-note]]'));
    assert.equal(await p.evaluate(()=>annotationLocations(find('demo-note')).length),1);
    await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,raw);
    await p.waitForFunction(()=>textAnnotationRanges.some(x=>x.chip.isConnected&&x.chip.dataset.noteId==='demo-note'));
    await drag(2,9);await p.keyboard.press('Delete');await p.waitForFunction(()=>find('demo-start').body.includes('mards[[endembed:demo-note]]')&&!!find('demo-note'));
    await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw&&!!find('demo-note'),raw);
    await p.waitForFunction(()=>textAnnotationRanges.some(x=>x.chip.isConnected&&x.chip.dataset.noteId==='demo-note'));
    const dragAcrossAnchors=async()=>{
        const coords=await p.evaluate(()=>{const area=document.querySelector('.pane .part-text .richText'),p=area.querySelector('p'),at=(n,i)=>{const r=document.createRange();r.setStart(n,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}};return [at(p.firstChild,3),at(p.lastChild,3)]});
        await p.mouse.move(coords[0].x,coords[0].y);await p.mouse.down();await p.mouse.move(coords[1].x,coords[1].y,{steps:15});await p.mouse.up();
        await p.waitForFunction(()=>document.querySelector('.pane .visualDocument')._mixedRange());
        assert.equal(await p.evaluate(()=>!!document.querySelector('.rangeNoteSelected[data-note-id="demo-note"]')),false);
    };
    await dragAcrossAnchors();await p.keyboard.press('Delete');
    await p.waitForFunction(()=>find('demo-start').body.includes('[[embed:demo-note]]')&&!find('demo-start').body.includes('[[endembed:demo-note]]')&&!!find('demo-note'));
    await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,raw);
    await p.waitForFunction(()=>textAnnotationRanges.some(x=>x.chip.isConnected&&x.chip.dataset.noteId==='demo-note'));
    await dragAcrossAnchors();await p.keyboard.press('Control+X');
    await p.waitForFunction(()=>find('demo-start').body.includes('[[embed:demo-note]]')&&!find('demo-start').body.includes('[[endembed:demo-note]]'));
    assert.equal(await p.evaluate(()=>localClipboard),'ha marked words Om');
    assert.equal(await p.evaluate(()=>annotationLocations(find('demo-note')).length),1);
    await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,raw);
    // Cross-paragraph selection must not select a range note either, even when it covers both anchors.
    const multi='Alpha [[embed:demo-note]]marked words\n\nsecond line[[endembed:demo-note]] Omega\n';
    await p.evaluate(multi=>{find('demo-start').body=multi;renderPanes()},multi);
    await p.waitForFunction(()=>textAnnotationRanges.filter(x=>x.chip.dataset.noteId==='demo-note').length===2);
    const positions=await p.evaluate(()=>[...document.querySelectorAll('.pane .part-text .richText')].slice(0,2).map((a,i)=>{const n=i?a.querySelector('p').lastChild:a.querySelector('p').firstChild,r=document.createRange();r.setStart(n,3);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}}));
    await p.mouse.move(positions[0].x,positions[0].y);await p.mouse.down();await p.mouse.move(positions[1].x,positions[1].y,{steps:15});await p.mouse.up();
    assert.equal(await p.evaluate(()=>!!document.querySelector('.rangeNoteSelected[data-note-id="demo-note"]')),false);
    await p.keyboard.press('Control+C');await p.waitForFunction(()=>localClipboard.includes('second line'));
    assert.equal(await p.evaluate(()=>localClipboard),'ha marked words\n\nsecond line Om');
    await p.keyboard.press('Delete');await p.waitForFunction(()=>find('demo-start').body.includes('[[embed:demo-note]]')&&!find('demo-start').body.includes('[[endembed:demo-note]]'));
    assert.equal(await p.evaluate(()=>annotationLocations(find('demo-note')).length),1);
    assert.deepEqual(errors,[]);await context.close();
}
async function checkNewlineDeletion(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    const reset=async body=>{await p.evaluate(body=>{find('demo-start').body=body;select('demo-start');renderPanes()},body)};
    const areas=p.locator('.pane .part-text .richText');
    const caret=async(i,end)=>areas.nth(i).evaluate((area,end)=>{area.focus();const r=document.createRange();r.selectNodeContents(end?area.lastElementChild:area.firstElementChild);r.collapse(!end);const s=getSelection();s.removeAllRanges();s.addRange(r)},end);
    const del=async key=>{if(mobile)await p.evaluate(key=>document.activeElement.dispatchEvent(new InputEvent('beforeinput',{bubbles:true,cancelable:true,inputType:key==='Delete'?'deleteContentForward':'deleteContentBackward'})),key);else await p.keyboard.press(key)};
    const raw=()=>p.evaluate(()=>find('demo-start').body);
    for(const key of ['Backspace','Delete']){
        await reset('Alpha **bold**\n\nOmega [[ref:demo-method]] $x^2$\n\nThird\n');
        const count=await areas.count();await caret(key==='Delete'?0:1,key==='Delete');await del(key);
        assert.equal(await raw(),'Alpha **bold**Omega [[ref:demo-method]] $x^2$\n\nThird\n');
        assert.equal(await areas.count(),count-1);
        const atJoin=await p.evaluate(()=>{const r=getSelection().getRangeAt(0),left=r.cloneRange();left.selectNodeContents(document.activeElement);left.setEnd(r.startContainer,r.startOffset);return left.toString()});
        assert.equal(atJoin,'Alpha bold');
        if(!mobile){await p.keyboard.type('!');assert.equal(await raw(),'Alpha **bold!**Omega [[ref:demo-method]] $x^2$\n\nThird\n');await p.evaluate(()=>undo(false));await p.evaluate(()=>undo(false));assert.equal(await raw(),'Alpha **bold**\n\nOmega [[ref:demo-method]] $x^2$\n\nThird\n')}
    }
    await reset('Alpha\n\nOmega\n');await caret(1,true);await del('Backspace');if(!mobile)assert.equal(await raw(),'Alpha\n\nOmeg\n');
    await reset('Alpha\n\n:::equation keep-eq\nx^2\n:::\n\nOmega\n');await caret(1,true);await del('Delete');assert((await raw()).includes(':::equation keep-eq'));
    assert.deepEqual(errors,[]);await context.close();
}
async function checkIndependentHomeLayout(browser,mobile){
    const workspace={id:'independent-layout',name:'example.json',history:true};
    const entry={id:'a'.repeat(40),message:'Previous',time:'2026-11-26T10:00:00Z'};
    const state=structuredClone(data.state),past=structuredClone(state);
    past.thesis[0].body='Previous document text';
    const shared={workspace,state,reading:{},recent:[workspace],history:[entry],versions:{[entry.id]:past}};
    const {p,context,errors}=await fixture(browser,mobile,shared);
    await p.evaluate(()=>{select('demo-start',0);$('dual').click();select('demo-method',1)});
    await headerControl(p,'blockTab');
    assert.equal(await p.locator('#panes > .pane').count(),1);
    assert.equal(await p.locator('[data-annotation-list]').count(),1);
    assert.equal(await p.locator('#dual').getAttribute('hidden'),'');
    await p.evaluate(()=>select('demo-note'));
    assert.equal(await p.locator('#panes > .pane').count(),1);
    await p.waitForFunction(()=>positionSnapshot().home?.panes.length===2);
    await p.waitForTimeout(650);
    assert.deepEqual(shared.reading[workspace.id].home.panes.map(x=>x.id),['demo-start','demo-method']);
    await p.reload();await p.waitForFunction(()=>readingReady&&view==='blocks');
    assert.equal(await p.locator('#panes > .pane').count(),1);
    await headerControl(p,'treeTab');
    assert.deepEqual(await p.evaluate(()=>[active,...panes.map(x=>x.id)]),[1,'demo-start','demo-method']);
    await p.evaluate(([entry,past])=>openTestHistory(entry,past),[entry,past]);
    await headerControl(p,'blockTab');
    assert.equal(await p.locator('#panes > .pane').count(),1);
    assert.equal(await p.locator('.historicalPane').count(),0);
    await p.waitForTimeout(650);
    assert.equal(shared.reading[workspace.id].home.panes[1].history.entry.id,entry.id);
    await p.reload();await p.waitForFunction(()=>readingReady&&view==='blocks');
    assert.equal(await p.locator('.historicalPane').count(),0);
    await headerControl(p,'treeTab');
    assert.equal(await p.locator('.historicalPane').count(),1);
    assert.equal(await p.evaluate(()=>panes[1].history.entry.id),entry.id);
    await p.evaluate(()=>exitHistoricalDiff(1));
    assert.deepEqual(await p.evaluate(()=>panes.map(x=>x.id)),['demo-start','demo-method']);
    assert.deepEqual(errors,[]);await context.close();
}
async function checkTreeReturn(browser,mobile){
    const state=JSON.parse(JSON.stringify(data.state));
    state.thesis.find(n=>n.id==='demo-method').body=Array.from({length:80},(_,i)=>'Reading paragraph '+i+' with enough text to scroll.').join('\n\n');
    const workspace={id:'tree-return',name:'example.json'},shared={workspace,reading:{},recent:[workspace],state};
    const first=await fixture(browser,mobile,shared),p=first.p;
    const clickTab=async(page,id)=>headerControl(page,id.slice(1),mobile?'tap':'click');
    const scroll=()=>document.querySelector('.pane.activepane').scrollTop;
    await p.evaluate(()=>select('demo-method'));
    await p.evaluate(()=>{document.querySelector('.pane.activepane').scrollTop=1100});
    const top=await p.evaluate(scroll);assert(top>500);
    await clickTab(p,'#blockTab');
    await p.waitForFunction(()=>view==='blocks'&&panes[active].id===null);
    await p.evaluate(()=>select('demo-note'));
    await clickTab(p,'#treeTab');
    await p.waitForFunction(()=>panes[active].id==='demo-method'&&Math.abs(document.querySelector('.pane.activepane').scrollTop-1100)<30);
    await p.waitForTimeout(1800);
    assert(Math.abs(await p.evaluate(scroll)-top)<30);
    // A switch away immediately after restoration must not overwrite the saved anchor.
    await clickTab(p,'#blockTab');
    await p.waitForFunction(()=>view==='blocks'&&homeLayout?.panes[0].id==='demo-method');
    await p.evaluate(()=>flushReading());
    assert.equal(shared.reading[workspace.id].home.panes[0].id,'demo-method');
    const second=await fixture(browser,!mobile,shared);
    await headerControl(second.p,'treeTab');
    await second.p.waitForFunction(()=>panes[active].id==='demo-method'&&document.querySelector('.pane.activepane').scrollTop>500);
    await second.p.waitForTimeout(1800);
    assert.equal(await second.p.evaluate(()=>panes[active].id),'demo-method');
    // Explicit network navigation must still take precedence over the remembered chapter.
    await clickTab(p,'#blockTab');await p.evaluate(()=>select('demo-note'));
    await p.locator('.pane .annotationLocation').click();
    await p.waitForFunction(()=>panes[active].id==='demo-start'&&dialog.open);
    await p.evaluate(()=>closeWorkbenchDialog());
    await clickTab(p,'#blockTab');await clickTab(p,'#treeTab');
    assert.equal(await p.evaluate(()=>panes[active].id),'demo-start');
    assert.deepEqual(first.errors,[]);assert.deepEqual(second.errors,[]);
    await first.context.close();await second.context.close();
}
async function checkAnnotationImages(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    const original='Note before.\n\n![Legacy image](/assets/demo.png "wb-width:45")\n\n:::figure private-fig\nPrivate figure\n\n![Another image](/assets/demo.png "wb-id:private-sub wb-width:40")\n:::\n\n:::equation private-eq\nx^2\n:::\n\n:::table private-tab\nPrivate table\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n:::\n\nNote after.\n';
    await p.evaluate(raw=>{find('demo-note').body=raw;reindex();select('demo-start')},original);
    assert(await p.evaluate(()=>!resolve('demo-note')&&!['private-fig','private-sub','private-eq','private-tab'].some(id=>resolve(id))));
    const activate=async loc=>mobile?loc.tap():loc.click();
    const note=p.locator('.pane .inlineAnnotation[data-token="[[embed:demo-note]]"]').first();
    const images=p.locator('#dialog .visualImages img');
    await activate(note);await images.first().waitFor();assert.equal(await images.count(),2);
    await activate(images.first());
    await p.waitForFunction(()=>document.querySelector('#dialog .selectedImage img')?.alt==='Legacy image');
    assert.equal(await p.locator('#dialog .selectedImage .resizeHandle').count(),4);
    assert.equal(await p.locator('#dialog .visualNum').count(),0);
    await contextAt(p,images.first());
    assert.equal(await menu(p,'复制交叉引用').count(),0);
    await menu(p,'复制').click();
    await p.waitForFunction(()=>localClipboard?.startsWith(':::subfigure')&&localClipboard.includes('/assets/demo.png'));
    const copied=await p.evaluate(()=>localClipboard);
    await p.evaluate(()=>closeWorkbenchDialog());
    assert.equal(await p.evaluate(()=>find('demo-note').body),original);
    const area=p.locator('.pane .visualDocument .part-text .richText').first();
    await contextAt(p,area);await menu(p,'粘贴').click();
    await p.waitForFunction(()=>find('demo-start').body.includes('Legacy image'));
    const formal=await p.evaluate(()=>[...targets.values()].find(t=>t.kind==='figure'&&t.body.includes('Legacy image')));
    assert(formal?.number);assert.notEqual(formal.id,'private-fig');
    const formalSub=await p.evaluate(id=>[...targets.values()].find(t=>t.parentId===id),formal.id);
    assert(formalSub?.number);assert(copied.includes(formalSub.id));
    await contextAt(p,p.locator('[data-subfigure="'+formalSub.id+'"] img'));
    assert.equal(await menu(p,'复制交叉引用').count(),1);
    await menu(p,'复制交叉引用').click();
    await p.waitForFunction(id=>localClipboard===`[[ref:${id}]]`,formalSub.id);
    await contextAt(p,p.locator('[data-subfigure="'+formalSub.id+'"] img'));
    assert.equal(await menu(p,'复制交叉引用').count(),1);
    await menu(p,'复制').click();
    await p.waitForFunction(id=>localClipboard?.startsWith(':::subfigure')&&!localClipboard.includes(id),formalSub.id);
    await activate(note);await images.first().waitFor();
    await contextAt(p,p.locator('#dialog .part-text .richText').first());await menu(p,'粘贴').click();
    await p.waitForFunction(()=>document.querySelectorAll('#dialog .visualImages img').length===3);
    await activate(images.first());await p.waitForFunction(()=>!!document.querySelector('#dialog .selectedImage'));
    await p.keyboard.press('Delete');await p.waitForFunction(()=>document.querySelectorAll('#dialog .visualImages img').length===2);
    await p.evaluate(()=>closeWorkbenchDialog());
    const saved=await p.evaluate(()=>find('demo-note').body);assert(saved.includes('wb-id:'));assert(saved.includes('Note before.')&&saved.includes('Note after.'));
    await p.evaluate(()=>{select('demo-note')});
    assert.equal(await p.locator('.pane .visualNum').count(),0);
    assert(await p.evaluate(()=>objectIds(find('demo-note')).every(id=>!resolve(id))));
    assert.deepEqual(errors,[]);await context.close();
}
async function checkAnnotationSelection(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    const click=async loc=>mobile?loc.tap():loc.click();
    await p.evaluate(()=>select('demo-start'));
    const marker=id=>p.locator('.pane .inlineAnnotation[data-note-id="'+id+'"]').first();
    const original=marker('demo-note');
    const selected=async loc=>{await click(loc);await p.waitForFunction(()=>!!document.querySelector('.selectedNoteLabel'));assert.equal(await p.locator('#dialog').isVisible(),true);assert.equal(await loc.getAttribute('aria-pressed'),'true');assert.equal(await p.locator('#dialog .noteWindowHandle').getAttribute('aria-pressed'),'true');assert.equal(await p.evaluate(()=>document.activeElement.matches('.noteWindowHandle')),true)};
    const paste=async()=>{await p.evaluate(()=>closeWorkbenchDialog());const area=p.locator('.pane .part-text .richText').nth(1);await area.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a);r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r);const data=new DataTransfer();data.setData('text/plain',localClipboard);a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}))})};
    await selected(original);await p.keyboard.press('Control+C');await p.waitForFunction(()=>localClipboard?.startsWith(ANNOTATION_CLIPBOARD));
    await paste();await p.waitForFunction(()=>db.blocks.length===3);
    const duplicate=await p.evaluate(()=>db.blocks.find(n=>!['demo-note','demo-free'].includes(n.id)).id);
    assert(await p.evaluate(id=>find(id).body===find('demo-note').body&&annotationLocations(find(id)).length===1&&annotationLocations(find('demo-note')).length===1,duplicate));
    await p.evaluate(()=>undo(false));await p.waitForFunction(()=>db.blocks.length===2);
    await selected(original);await p.keyboard.press('Control+X');await p.waitForFunction(()=>!annotationLocations(find('demo-note')).length);
    await paste();await p.waitForFunction(()=>annotationLocations(find('demo-note')).length===1);assert.equal(await p.evaluate(()=>db.blocks.length),2);
    await selected(original);await p.locator('#dialog .richText').first().waitFor({state:'visible'});
    const handle=p.locator('#dialog .noteWindowHandle');await click(handle);await p.waitForFunction(()=>document.querySelector('#dialog .noteWindowHandle.selectedNoteLabel'));
    await p.keyboard.press('Control+C');await p.waitForFunction(()=>annotationClipboardValue(localClipboard)?.id==='demo-note');
    await click(p.locator('#dialog .richText').first());assert.equal(await handle.evaluate(e=>e.classList.contains('selectedNoteLabel')),false);assert.equal(await original.getAttribute('aria-pressed'),'false');await p.keyboard.press('Backspace');assert(await p.evaluate(()=>!!find('demo-note')));
    await click(handle);await p.waitForFunction(()=>document.querySelector('#dialog .noteWindowHandle.selectedNoteLabel'));
    await p.keyboard.press('Delete');await p.waitForFunction(()=>deletedAnnotation('demo-note')&&trashEntries().length===1&&!dialog.open);
    await p.evaluate(()=>{const n={...clone(find('demo-free')),id:'test-object-note',file:'blocks/test-object-note.md',body:'Object note',parent:null,order:db.blocks.length};clearAnnotationPlacement(n);n.objectBindings=[{targetId:'demo-eq'}];db.blocks.push(n);change(true)});
    const object=p.locator('.objectNoteMarker[data-note-id="test-object-note"]');await selected(object);await p.keyboard.press('Delete');await p.waitForFunction(()=>deletedAnnotation('test-object-note'));
    const free=p.locator('.freeNoteMarker[data-note-id="demo-free"]');await selected(free);await p.keyboard.press('Backspace');await p.waitForFunction(()=>deletedAnnotation('demo-free'));
    await p.evaluate(()=>setView('blocks'));assert.equal(await p.locator('.pane h1').innerText(),'批注一览');assert.equal(await p.locator('.graph,.blockNetwork').count(),0);
    assert.equal(await p.evaluate(()=>trashEntries().length),3);assert.deepEqual(errors,[]);await context.close();
}
async function checkAnnotationNavDoubleClick(browser){
    const {p,context,errors}=await fixture(browser);
    try{
        const row=id=>p.locator('#nav .annotationNavRow[data-node-id="'+id+'"]');
        const openList=()=>headerControl(p,'blockTab');
        await openList();
        await row('demo-note').locator('.navlabel').click();
        assert(await p.evaluate(()=>view==='blocks'&&panes[active].id==='demo-note'&&!dialog.open));
        assert(await row('demo-note').evaluate(e=>document.activeElement===e));
        await openList();
        await row('demo-note').locator('.navlabel').dblclick();
        await p.waitForFunction(()=>view==='thesis'&&dialog.open&&document.querySelector('.inlineAnnotation[data-note-id="demo-note"].networkJumpHighlight'));
        await p.evaluate(()=>closeWorkbenchDialog());
        await p.evaluate(()=>{const n={...clone(find('demo-free')),id:'test-nav-object',body:'Object note'};clearAnnotationPlacement(n);n.objectBindings=[{targetId:'demo-eq'}];db.blocks.push(n);const u={...clone(n),id:'test-nav-unplaced',body:'Unplaced note'};clearAnnotationPlacement(u);db.blocks.push(u)});
        for(const [id,selector] of [['demo-free','.freeNoteMarker'],['test-nav-object','.objectNoteMarker']]){
            await openList();await row(id).locator('.navlabel').dblclick();
            await p.waitForFunction(({id,selector})=>view==='thesis'&&dialog.open&&document.querySelector(selector+'[data-note-id="'+id+'"].networkJumpHighlight'),{id,selector});
            await p.evaluate(()=>closeWorkbenchDialog());
        }
        await openList();await row('test-nav-unplaced').locator('.navlabel').dblclick();
        assert(await p.evaluate(()=>view==='blocks'&&panes[active].id==='test-nav-unplaced'&&!dialog.open));
        await row('demo-note').locator('button').dblclick();
        assert(await p.evaluate(()=>view==='blocks'&&!dialog.open));
        assert.deepEqual(errors,[]);
    }finally{await context.close()}
}
async function checkAnnotationFullDocumentJump(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    try{
        await p.evaluate(()=>{
            const n={...clone(find('demo-note')),id:'test-figure-note',body:'Figure note'};
            clearAnnotationPlacement(n);n.objectBindings=[{targetId:'demo-subfig'}];db.blocks.push(n);
            reindex();select(DOCUMENT_ROOT);setView('blocks');select(n.id);
        });
        await p.locator('.pane .annotationLocation').click();
        await p.waitForFunction(()=>view==='thesis'&&panes[active].id===DOCUMENT_ROOT&&dialog.open&&document.querySelector('.activepane .objectNoteMarker[data-note-id="test-figure-note"].networkJumpHighlight'));
        await p.evaluate(()=>{closeWorkbenchDialog();setView('blocks');select('test-figure-note')});
        await p.locator('.pane .annotationLocation').click({modifiers:['Control']});
        await p.waitForFunction(()=>view==='thesis'&&panes.length===2&&panes.every(p=>p.id===DOCUMENT_ROOT)&&document.querySelectorAll('.fullDocumentPage').length===2&&document.querySelector('.objectNoteMarker[data-note-id="test-figure-note"].networkJumpHighlight'));
        await p.evaluate(()=>{if(dialog.open)closeWorkbenchDialog();closePane(1-active);setView('blocks');select('demo-note')});
        await p.locator('.pane .annotationLocation').click();
        await p.waitForFunction(()=>view==='thesis'&&panes[active].id===DOCUMENT_ROOT&&dialog.open&&document.querySelector('.activepane .inlineAnnotation[data-note-id="demo-note"].networkJumpHighlight'));
        await p.evaluate(()=>{closeWorkbenchDialog();setView('blocks');select('demo-free')});
        await p.locator('.pane .annotationLocation').click();
        await p.waitForFunction(()=>view==='thesis'&&dialog.open&&document.querySelector('.activepane .freeNoteMarker[data-note-id="demo-free"].networkJumpHighlight'));
        assert.deepEqual(errors,[]);
    }finally{await context.close()}
}
async function checkAnnotationSort(browser,mobile){
    const state=structuredClone(data.state);
    state.blocks.reverse();
    const shared={workspace:{...data.state.workspace,history:true},state,reading:{},recent:[],annotationOrder:{ids:['demo-free','demo-note'],indexing:false}};
    const {p,context,errors}=await fixture(browser,mobile,shared);
    try{
        await p.evaluate(()=>setView('blocks'));
        const ids=()=>p.evaluate(()=>[...document.querySelectorAll('.annotationRow')].map(e=>e.dataset.noteId));
        const navIds=()=>p.evaluate(()=>[...document.querySelectorAll('.annotationNavRow')].map(e=>e.dataset.nodeId));
        assert.deepEqual(await ids(),['demo-note','demo-free']);
        assert.deepEqual(await navIds(),await ids());
        await p.locator('.blockOverviewActions button').filter({hasText:'修改时间'}).click();
        await p.waitForFunction(()=>document.querySelector('.annotationRow')?.dataset.noteId==='demo-free');
        assert.deepEqual(await navIds(),await ids());
        assert.equal(shared.annotationOrderRequests,1);
        await p.locator('.blockOverviewActions button').filter({hasText:'正文顺序'}).click();
        assert.deepEqual(await ids(),['demo-note','demo-free']);
        assert.deepEqual(await navIds(),await ids());
        assert.equal(await p.locator('#nav > button').count(),0);
        await p.evaluate(()=>{for(let i=0;i<60;i++)db.blocks.push({id:'sort-scroll-'+i,body:'Scroll test '+i,parent:null,level:1,order:db.blocks.length});renderNav()});
        if(mobile)await p.locator('#drawer').click();
        await p.locator('#sidebar').evaluate(e=>e.scrollTop=e.scrollHeight);
        await p.waitForFunction(()=>document.getElementById('sidebar').scrollTop>100);
        const sort=p.locator('#sideTools button').filter({hasText:'修改时间'});
        await p.waitForFunction(()=>{const e=document.querySelector('#sideTools .annotationSortControls button:nth-child(2)'),r=e.getBoundingClientRect(),s=document.getElementById('search').getBoundingClientRect();return r.top>=s.bottom&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))});
        await sort.click();
        assert.equal(await sort.getAttribute('aria-pressed'),'true');
        await p.locator('#sidebar').evaluate(e=>e.scrollTop=0);
        await p.locator('#nav .annotationNavRow[data-node-id="demo-note"] .navlabel').click();
        assert.equal(await p.evaluate(()=>panes[active].id),'demo-note');
        await headerControl(p,'blockTab');
        assert.equal(await p.locator('.pane h1').innerText(),'批注一览');
        assert.deepEqual(errors,[]);
    }finally{await context.close()}
}
async function checkAnnotationListDelete(p){
    await headerControl(p,'blockTab');
    const row=id=>p.locator('.annotationRow[data-note-id="'+id+'"]');
    const navRow=id=>p.locator('#nav .annotationNavRow[data-node-id="'+id+'"]');
    assert(await p.evaluate(()=>db.blocks.every(n=>!Object.hasOwn(n,'title'))));
    assert.equal(await row('demo-note').locator('.annotationExcerpt').count(),1);
    assert(await p.evaluate(()=>!Object.hasOwn(annotationClipboardValue(annotationClipboard(find('demo-note'))),'title')));
    await row('demo-note').click({position:{x:3,y:3}});
    assert.equal(await row('demo-note').evaluate(e=>document.activeElement===e),true);
    await p.evaluate(()=>{const host=document.querySelector('[data-annotation-list]');delete host.dataset.key;renderAnnotationList(host)});
    assert.equal(await row('demo-note').evaluate(e=>document.activeElement===e),true);
    await p.evaluate(()=>renderPanes());
    assert.equal(await row('demo-note').evaluate(e=>document.activeElement===e),true);
    await row('demo-note').click({position:{x:3,y:3}});
    await p.keyboard.press('Delete');
    await p.waitForFunction(()=>deletedAnnotation('demo-note')&&trashEntries().length===1);
    assert.equal(await p.evaluate(()=>find('demo-start').body.includes('[[embed:demo-note]]')),true);
    await p.keyboard.press('Delete');
    assert.equal(await row('demo-free').count(),1);
    await p.evaluate(()=>undo(false));
    await p.waitForFunction(()=>find('demo-note')&&!trashEntries().length&&find('demo-start').body.includes('[[embed:demo-note]]'));
    await row('demo-free').focus();
    await p.keyboard.press('Delete');
    await p.waitForFunction(()=>deletedAnnotation('demo-free')&&trashEntries().length===1);
    await p.locator('#search').focus();
    await p.keyboard.press('Delete');
    assert.equal(await row('demo-note').count(),1);
    await p.evaluate(()=>undo(false));
    await p.waitForFunction(()=>db.blocks.length===2&&!trashEntries().length);
    await navRow('demo-note').locator('.navlabel').click();
    assert.equal(await navRow('demo-note').evaluate(e=>document.activeElement===e),true);
    await p.evaluate(()=>renderNav());
    assert.equal(await navRow('demo-note').evaluate(e=>document.activeElement===e),true);
    await p.keyboard.press('Delete');
    await p.waitForFunction(()=>deletedAnnotation('demo-note')&&trashEntries().length===1);
    await p.keyboard.press('Delete');
    assert.equal(await p.evaluate(()=>!!find('demo-free')),true);
    await p.evaluate(()=>undo(false));
    await p.waitForFunction(()=>db.blocks.length===2&&!trashEntries().length);
    await headerControl(p,'blockTab');
    await row('demo-free').locator('.annotationExcerpt').click();
    assert.equal(await navRow('demo-free').evaluate(e=>document.activeElement===e),true);
    await p.locator('.pane .richText').first().click();
    await p.keyboard.press('Delete');
    assert.equal(await p.evaluate(()=>!!find('demo-free')&&!trashEntries().length),true);
    await navRow('demo-free').locator('.navlabel').click();
    await p.keyboard.press('Delete');
    await p.waitForFunction(()=>deletedAnnotation('demo-free')&&trashEntries().length===1);
}
async function checkUndoLocation(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    try{
        await p.evaluate(()=>{
            find('demo-start').body=Array.from({length:70},(_,i)=>'Paragraph '+i+' text.').join('\n\n');
            select('demo-start',0);undoStack=[];redoStack=[]
        });
        const area=p.locator('.visualDocument').first().locator('.part-text .richText').nth(50);
        await area.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
        await p.keyboard.type(' Changed');
        await p.evaluate(()=>select('demo-method',0));
        await p.evaluate(()=>toolbarUndo(false));
        const location=()=>p.evaluate(()=>{
            const area=document.activeElement,card=area.closest('.visualCard'),pane=card?.closest('.pane'),selection=getSelection();
            const rect=card?.getBoundingClientRect(),bounds=pane?.getBoundingClientRect();
            return {owner:card?.closest('.visualDocument')?._owner,index:card?.dataset.paragraphIndex,text:area.textContent.trim(),visible:!!rect&&rect.bottom>bounds.top&&rect.top<bounds.bottom,offset:selection.anchorOffset}
        });
        assert.deepEqual(await location(),{owner:'demo-start',index:'50',text:'Paragraph 50 text.',visible:true,offset:18});
        await p.evaluate(()=>select('demo-method',0));
        await p.evaluate(()=>toolbarUndo(true));
        assert.deepEqual(await location(),{owner:'demo-start',index:'50',text:'Paragraph 50 text. Changed',visible:true,offset:18});
        await p.evaluate(()=>{
            checkpoint(null,'demo-start');find('demo-start').body+='\n\n:::equation eq-undo-location\nx+1\n:::';change(true);
            select('demo-method',0);toolbarUndo(false);toolbarUndo(true)
        });
        assert(await p.evaluate(()=>{const card=document.querySelector('.visualCard[data-object="eq-undo-location"]');return card?.classList.contains('selectedObject')&&card.closest('.pane').classList.contains('activepane')}));
        assert.deepEqual(errors,[])
    }finally{await context.close()}
}
async function checkSoftAnnotationUndoViewport(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    try{
        await p.evaluate(()=>{
            const n=find('demo-start');
            n.body=Array.from({length:80},(_,i)=>'Paragraph '+i+' '+('long text '.repeat(8))+(i===1?'[[embed:demo-note]]':'' )).join('\n\n');
            reindex();select(n.id,0);
        });
        await p.waitForFunction(()=>document.querySelectorAll('.pane.activepane .part-text').length>=80);
        await p.evaluate(()=>{
            const pane=document.querySelector('.pane.activepane'),cards=[...pane.querySelectorAll('.part-text')];
            pane._restoringReading=false;pane.scrollTop+=cards[40].getBoundingClientRect().top-pane.getBoundingClientRect().top-100;
            window.softUndoPane=pane;window.softUndoCard=cards[40];window.softUndoBody=find('demo-start');
            undoStack=[];redoStack=[];
        });
        const state=()=>p.evaluate(()=>({view,active,id:panes[active].id,top:softUndoPane.scrollTop,offset:softUndoCard.getBoundingClientRect().top,
            same:softUndoPane===paneBox.children[active]&&softUndoCard.isConnected&&softUndoBody===find('demo-start'),deleted:!!find('demo-note').deletedAt,
            marker:!!softUndoPane.querySelector('.inlineAnnotation[data-note-id="demo-note"]'),hidden:!!softUndoPane.querySelector('.hiddenAnnotationToken[data-token="[[embed:demo-note]]"]')}));
        const before=await state();assert(before.same&&before.marker&&before.top>0,JSON.stringify(before));
        await p.evaluate(()=>deleteNode(find('demo-note')));
        for(const [action,deleted] of [[null,true],[false,false],[true,true],[false,false]]){
            if(action!==null)await p.evaluate(redo=>toolbarUndo(redo),action);
            await p.waitForTimeout(450);
            const after=await state();
            assert(after.same&&after.view===before.view&&after.active===before.active&&after.id===before.id&&Math.abs(after.offset-before.offset)<=3&&after.deleted===deleted&&after.marker===!deleted&&after.hidden===deleted,JSON.stringify({mobile,action,before,after}));
        }
        assert.deepEqual(errors,[]);
    }finally{await context.close()}
}
async function checkFullTextUndoAnchor(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    try{
        await p.evaluate(()=>{
            db.thesis=Array.from({length:6},(_,i)=>({
                id:'chapter-'+i,title:'Chapter '+i,order:i,parent:null,level:1,
                body:Array.from({length:40},(_,j)=>'Line '+i+'-'+j+' sample text.'.repeat(j===8||j===10?90:1)).join('\n\n')+'\n'
            }));
            reindex();select(DOCUMENT_ROOT,0);renderPanes();
            scrollFullDocumentTarget(0,'chapter-3',null,true)
        });
        const doc=p.locator('.visualDocument').filter({hasText:'Line 3-0 '}).first();
        const focus=async (i,end)=>doc.locator('.part-text .richText').nth(i).evaluate((a,end)=>{
            a.scrollIntoView({block:'center'});a.focus({preventScroll:true});
            const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(!end);
            getSelection().removeAllRanges();getSelection().addRange(r)
        },end);
        await focus(5,true);await p.keyboard.press('Enter');
        assert.equal(await doc.locator('.part-text').count(),41);
        await p.keyboard.insertText('New paragraph');
        assert.equal((await doc.locator('.part-text .richText').nth(6).innerText()).trim(),'New paragraph');
        const state=()=>p.evaluate(()=>{
            const a=document.activeElement;
            return {y:a.getBoundingClientRect().top,owner:a.closest('.visualDocument')?._owner,
                same:window.originalDoc===a.closest('.visualDocument'),body:find('chapter-3').body}
        });
        for(const key of ['x','Backspace']){
            await focus(16,false);
            await doc.evaluate(d=>{window.originalDoc=d});
            const original=await state();
            await p.keyboard.press(key);
            const changed=await state();
            assert.notEqual(changed.body,original.body);
            for(const shortcut of ['Control+z','Control+y','Control+z']){
                await p.keyboard.press(shortcut);
                for(const wait of [0,350]){
                    if(wait)await p.waitForTimeout(wait);
                    const current=await state();
                    assert.equal(current.body,shortcut==='Control+y'?changed.body:original.body);
                    assert.equal(current.owner,'chapter-3');
                    if(key==='x')assert(current.same);
                    assert(Math.abs(current.y-changed.y)<=3,JSON.stringify({mobile,key,shortcut,wait,y:current.y,expected:changed.y}))
                }
            }
        }
        for(const [i,key,y] of [[11,'Enter',140],[9,'Shift+Enter',740]]){
            const before=await doc.locator('.part-text .richText').nth(i).evaluate((a,y)=>{
                a.focus({preventScroll:true});
                getSelection().collapse(a.querySelector('p').firstChild,320);
                const pane=a.closest('.pane');
                pane.scrollTop+=caretBounds(getSelection().getRangeAt(0)).top-y;
                return a.getBoundingClientRect().top
            },y);
            await p.keyboard.press(key);
            for(const wait of [0,350]){
                if(wait)await p.waitForTimeout(wait);
                const after=await p.evaluate(()=>{
                    const a=document.activeElement,pane=a.closest('.pane');
                    const card=a.closest('.visualCard'),previous=card.previousElementSibling.querySelector('.richText');
                    return {top:previous.getBoundingClientRect().top,visible:scopeVisibleRect(pane,proseLineRects(a)[0]),index:card.dataset.paragraphIndex}
                });
                assert.equal(+after.index,i+1);
                assert(after.visible&&Math.abs(after.top-before)<=1,JSON.stringify({mobile,key,wait,before,after}))
            }
        }
        assert.deepEqual(errors,[])
    }finally{await context.close()}
}
async function checkUndoViewport(browser,mobile){
    await checkFullTextUndoAnchor(browser,mobile);
    const {p,context,errors}=await fixture(browser,mobile);
    try{
        await p.evaluate(()=>{
            const n=find('demo-start'),past=structuredClone(db);
            n.body=Array.from({length:38},(_,i)=>'Paragraph '+i+' text.').join('\n\n');
            past.thesis.find(x=>x.id===n.id).body=n.body.replace('Paragraph 12 text.','Paragraph 12 old text.');
            select(n.id,0);openLiveDiff({id:'a'.repeat(40),time:'2026-12-01T00:00:00Z'},past);
        });
        const state=()=>p.evaluate(()=>{
            const pane=document.querySelector('.pane.activepane'),r=caretBounds(getSelection().getRangeAt(0)),bounds=pane.getBoundingClientRect(),top=pane.querySelector('.toolbar').getBoundingClientRect().bottom;
            return {scroll:pane.scrollTop,visible:!!r&&r.top>=top-1&&r.bottom<=bounds.bottom+1,index:document.activeElement.closest('.visualCard')?.dataset.paragraphIndex}
        });
        for(const mode of ['diff','additions','normal']){
            await p.evaluate(mode=>{setReviewMode(mode);undoStack=[];redoStack=[]},mode);
            const area=p.locator('.pane.activepane .visualDocument').first().locator('.part-text .richText').nth(12);
            await area.evaluate(a=>{
                a.focus({preventScroll:true});const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r);
                const pane=a.closest('.pane');pane._restoringReading=false;pane.scrollTop+=a.getBoundingClientRect().top-pane.querySelector('.toolbar').getBoundingClientRect().bottom-100
            });
            await p.keyboard.type('X');
            const before=await state();
            assert(before.visible,JSON.stringify({mobile,mode,before}));
            for(const redo of [false,true]){
                await p.evaluate(redo=>toolbarUndo(redo),redo);
                await p.waitForTimeout(450);
                const after=await state();
                assert(after.visible&&after.index==='12'&&Math.abs(after.scroll-before.scroll)<=3,JSON.stringify({mobile,mode,redo,before,after}));
            }
            // A caret hidden above the sticky toolbar is revealed, as is a caret below the viewport.
            await p.evaluate(()=>{const pane=document.querySelector('.pane.activepane');pane._restoringReading=false;pane.scrollTop=pane.scrollHeight});
            await p.evaluate(()=>toolbarUndo(false));
            assert((await state()).visible,JSON.stringify({mobile,mode,above:await state()}));
            await p.evaluate(()=>{const pane=document.querySelector('.pane.activepane');pane._restoringReading=false;pane.scrollTop=0});
            await p.evaluate(()=>toolbarUndo(true));
            assert((await state()).visible,JSON.stringify({mobile,mode,below:await state()}));
            await p.evaluate(()=>toolbarUndo(false));
        }
        // A formula within a long wrapped paragraph must reveal the formula,
        // not the first ordinary text node after its serialized TeX.
        await p.evaluate(()=>{
            setReviewMode('normal');
            find('demo-start').body='Before '.repeat(400)+'$x+1$'+' after'.repeat(400)+'\n\n:::equation eq-viewport\nx+1\n:::\n\n'+'End '.repeat(500);
            select('demo-start',0);undoStack=[];redoStack=[];
        });
        for(const selector of ['.inlineMathAtom math-field','[data-object="eq-viewport"] math-field']){
            const field=p.locator('.pane.activepane '+selector);
            await field.evaluate(f=>{const pane=f.closest('.pane');pane._restoringReading=false;pane.scrollTop+=f.getBoundingClientRect().top-pane.querySelector('.toolbar').getBoundingClientRect().bottom-80;f.focus({preventScroll:true});f.position=f.lastOffset;f.insert('2')});
            const formulaState=()=>field.evaluate(f=>{const pane=f.closest('.pane'),r=f.getBoundingClientRect();return {scroll:pane.scrollTop,visible:r.bottom>pane.querySelector('.toolbar').getBoundingClientRect().bottom&&r.top<pane.getBoundingClientRect().bottom,tex:f.dataset.tex}});
            const before=await formulaState();assert(before.visible&&before.tex.includes('2'),JSON.stringify(before));
            for(const redo of [false,true]){
                await p.evaluate(redo=>toolbarUndo(redo),redo);await p.waitForTimeout(450);
                const after=await formulaState();assert(after.visible&&Math.abs(after.scroll-before.scroll)<=3&&after.tex.includes('2')===redo,JSON.stringify({mobile,selector,redo,before,after}));
            }
        }
        assert.deepEqual(errors,[]);
    }finally{await context.close()}
}
async function checkObjectUndoViewport(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    try{
        await p.evaluate(()=>{
            const n=find('demo-start'),past=structuredClone(db),m=newTableData(2,2);
            m.note='Note';m.cells[0].text='Cell';
            n.body=Array.from({length:22},(_,i)=>'Paragraph '+i).join('\n\n')+'\n\n:::figure undo-fig\nFigure caption\n\n![A](/assets/demo.png "wb-id:undo-a wb-width:40 wb-caption:Subcaption") ![B](/assets/demo.png "wb-id:undo-b wb-width:40")\n:::\n\n:::table undo-table\nTable caption\n\n'+tablePrefix+JSON.stringify(m)+'\n:::\n\n'+Array.from({length:24},(_,i)=>'After '+i).join('\n\n');
            past.thesis.find(x=>x.id===n.id).body=n.body.replace('Figure caption','Old caption');
            select(n.id,0);openLiveDiff({id:'a'.repeat(40),time:'2026-12-01T00:00:00Z'},past);
            ensureChapterOwner(document.querySelector('.pane.activepane'),n.id)._finishChapterLoading?.()
        });
        const selectors=['[data-object="undo-fig"] > .visualCardContent > .richText','[data-subfigure="undo-a"] .subfigureCaptionInput','[data-object="undo-table"] .tableCaption','[data-object="undo-table"] [data-cell] .richText','[data-object="undo-table"] .academicTableNote'];
        for(const mode of ['normal','diff','additions']){
            await p.evaluate(mode=>{setReviewMode(mode);undoStack=[];redoStack=[]},mode);
            for(const selector of selectors){
                const field=p.locator('.pane.activepane '+selector).first();
                await field.evaluate(a=>{
                    const pane=a.closest('.pane');a.focus({preventScroll:true});
                    if(a.matches('textarea'))a.setSelectionRange(a.value.length,a.value.length);
                    else{const r=document.createRange();r.selectNodeContents(a);r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)}
                    pane._restoringReading=false;pane.scrollTop+=a.getBoundingClientRect().top-pane.querySelector('.toolbar').getBoundingClientRect().bottom-100;
                    window.undoObjectPane=pane;window.undoObjectNeighbor=pane.querySelector('.part-text')
                });
                await p.keyboard.type('X');
                const state=()=>field.evaluate(a=>{const pane=a.closest('.pane'),r=a.getBoundingClientRect();return {scroll:pane.scrollTop,visible:r.bottom>pane.querySelector('.toolbar').getBoundingClientRect().bottom&&r.top<pane.getBoundingClientRect().bottom,focused:document.activeElement===a,text:a.matches('textarea')?a.value:richMarkdown(a),retained:window.undoObjectPane===pane&&window.undoObjectNeighbor.isConnected}});
                const before=await state();assert(before.visible&&before.text.endsWith('X'),JSON.stringify({mode,selector,before}));
                for(const redo of [false,true]){
                    await p.evaluate(redo=>toolbarUndo(redo),redo);await p.waitForTimeout(250);
                    const after=await state();
                    assert(after.visible&&after.focused&&after.retained&&Math.abs(after.scroll-before.scroll)<=3&&after.text.endsWith('X')===redo,JSON.stringify({mobile,mode,selector,redo,before,after}))
                }
                await p.evaluate(()=>toolbarUndo(false))
            }
        }
        assert.deepEqual(errors,[]);
    }finally{await context.close()}
}
async function checkFormulaUndoAdditions(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    try{
        await p.evaluate(()=>{
            const n=find('demo-start'),past=structuredClone(db);
            n.body=Array.from({length:66},(_,i)=>'Paragraph '+i+' ordinary prose.').join('\n\n')+'\n\n'+'Before '.repeat(40)+'$a+b$ and $25\\,\\mathrm{mm}\\times10\\,\\mathrm{mm}\\times50\\,\\mathrm{mm}$'+' after'.repeat(40)+'\n\n'+'End '.repeat(300);
            past.thesis.find(x=>x.id===n.id).body=n.body.replace('50\\,\\mathrm{mm}','40\\,\\mathrm{mm}');
            select(n.id,0);openLiveDiff({id:'b'.repeat(40),time:'2026-12-01T00:00:00Z'},past);setReviewMode('additions');
            ensureChapterOwner(document.querySelector('.pane.activepane'),n.id);undoStack=[];redoStack=[];
        });
        const field=p.locator('.pane.activepane .inlineMathAtom math-field').last();
        await field.evaluate(f=>{const pane=f.closest('.pane');pane._restoringReading=false;pane.scrollTop+=f.getBoundingClientRect().top-pane.querySelector('.toolbar').getBoundingClientRect().bottom-100;f.focus({preventScroll:true});f.select();f.insert('25\\,\\mathrm{mm}\\times10\\,\\mathrm{mm}\\times4000\\,\\mathrm{mm}',{format:'latex',insertionMode:'replaceSelection'})});
        const state=()=>field.evaluate(f=>{const pane=f.closest('.pane'),r=f.getBoundingClientRect();return {scroll:pane.scrollTop,y:r.top,tex:f.dataset.tex,visible:r.bottom>pane.querySelector('.toolbar').getBoundingClientRect().bottom&&r.top<pane.getBoundingClientRect().bottom}});
        await p.waitForTimeout(2500);const before=await state();assert(before.visible&&before.tex.includes('4000'),JSON.stringify(before));
        await p.keyboard.press('Control+z');await p.waitForTimeout(2500);const native=await state();assert(native.visible&&Math.abs(native.scroll-before.scroll)<=3&&!native.tex.includes('4000'),JSON.stringify({mobile,before,native}));
        await field.evaluate(f=>{f.focus({preventScroll:true});f.select();f.insert('25\\,\\mathrm{mm}\\times10\\,\\mathrm{mm}\\times4000\\,\\mathrm{mm}',{format:'latex',insertionMode:'replaceSelection'})});
        await p.waitForTimeout(2500);const beforeDoc=await state();
        await p.evaluate(()=>{window.undoPane=document.querySelector('.pane.activepane');window.undoNeighbor=undoPane.querySelector('.part-text');window.undoDoc=undoNeighbor.closest('.visualDocument')});
        for(const redo of [false,true]){
            await p.evaluate(redo=>toolbarUndo(redo),redo);await p.waitForTimeout(2500);
            const afterDoc=await state();assert(afterDoc.visible&&Math.abs(afterDoc.scroll-beforeDoc.scroll)<=3&&afterDoc.tex.includes('4000')===redo,JSON.stringify({mobile,redo,beforeDoc,afterDoc}));
            assert(await p.evaluate(()=>undoPane===document.querySelector('.pane.activepane')&&undoNeighbor.isConnected&&undoDoc.isConnected),'Undo must retain the pane and unaffected cards');
        }
        assert.deepEqual(errors,[]);
    }finally{await context.close()}
}
async function checkGroupedUndo(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    await p.evaluate(()=>{find('demo-start').body='Alpha\n\nBeta\n';select('demo-start',0);undoStack=[];redoStack=[]});
    const area=p.locator('.pane .visualDocument .part-text .richText').first();
    const end=loc=>loc.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p')||a);r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
    const raw=()=>p.evaluate(()=>find('demo-start').body);
    const history=redo=>p.evaluate(redo=>toolbarUndo(redo),redo);
    await end(area);await p.keyboard.type('abc');assert.equal(await raw(),'Alphaabc\n\nBeta\n');
    assert.equal(await p.evaluate(()=>undoStack.length),1);
    await p.waitForTimeout(1100);await p.keyboard.type('def');assert.equal(await p.evaluate(()=>undoStack.length),2);
    await history(false);assert.equal(await raw(),'Alphaabc\n\nBeta\n');await history(false);assert.equal(await raw(),'Alpha\n\nBeta\n');
    await history(true);await history(true);assert.equal(await raw(),'Alphaabcdef\n\nBeta\n');
    await end(area);await p.keyboard.press('Backspace');await p.keyboard.press('Backspace');await p.keyboard.press('Backspace');assert.equal(await raw(),'Alphaabc\n\nBeta\n');
    await history(false);assert.equal(await raw(),'Alphaabcdef\n\nBeta\n');
    await end(area);await p.keyboard.type('X');await p.keyboard.press('ArrowLeft');await p.keyboard.type('Y');
    await history(false);assert.equal(await raw(),'AlphaabcdefX\n\nBeta\n');await history(false);assert.equal(await raw(),'Alphaabcdef\n\nBeta\n');
    await end(area);await p.keyboard.type('q');await end(p.locator('.pane .visualDocument .part-text .richText').nth(1));await p.keyboard.type('r');
    await history(false);assert.equal(await raw(),'Alphaabcdefq\n\nBeta\n');await history(false);assert.equal(await raw(),'Alphaabcdef\n\nBeta\n');
    await end(area);await p.keyboard.type('s');await area.evaluate(a=>{const dt=new DataTransfer();dt.setData('text/plain','PASTE');a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}))});await p.keyboard.type('t');
    await history(false);assert.equal(await raw(),'AlphaabcdefsPASTE\n\nBeta\n');await history(false);assert.equal(await raw(),'Alphaabcdefs\n\nBeta\n');await history(false);assert.equal(await raw(),'Alphaabcdef\n\nBeta\n');
    // Model the interim input events of a Chinese IME, including a long pause.
    await end(area);await area.evaluate(a=>{a.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));const node=a.querySelector('p').firstChild;node.appendData('n');a.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',data:'n',isComposing:true}))});
    await p.waitForTimeout(1100);await area.evaluate(a=>{const node=a.querySelector('p').firstChild;node.replaceData(node.length-1,1,'\u4f60');a.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertCompositionText',data:'\u4f60',isComposing:true}));a.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'\u4f60'}))});
    await history(false);assert.equal(await raw(),'Alphaabcdef\n\nBeta\n');await history(true);assert.equal(await raw(),'Alphaabcdef\u4f60\n\nBeta\n');
    await p.evaluate(()=>{select('demo-method',0)});
    const title=p.locator('.pane .editableTitle').first();const originalTitle=await title.inputValue();await title.focus();await title.press('End');await p.keyboard.type('XYZ');await history(false);assert.equal(await title.inputValue(),originalTitle);
    await p.evaluate(()=>{newNode('blocks')});const note=p.locator('#dialog .richText').first();await note.waitFor();await end(note);await p.keyboard.type('note');
    await history(false);assert.equal((await note.innerText()).trim(),'');await history(true);assert.equal((await note.innerText()).trim(),'note');
    assert.deepEqual(errors,[]);await context.close()
}
async function checkHistoryPointDiff(browser,mobile){
    const workspace={...data.state.workspace,history:true};
    const entries=['e','d','c','b','a'].map((x,i)=>({id:x.repeat(40),time:'2026-11-26T10:'+String(10-i*2).padStart(2,'0')+':00Z',source:i===0||i===4?'agent':'editor',message:x,tag:i===0||i===4?{id:x,name:x.toUpperCase()}:null}));
    const versions=Object.fromEntries(entries.map((e,i)=>{const s=structuredClone(data.state);s.thesis[0].body='Version '+e.message.toUpperCase()+'\n';return [e.id,s]}));
    const shared={workspace,state:structuredClone(data.state),reading:{},recent:[],history:entries,versions,historyPageSize:2};
    const {p,context,errors}=await fixture(browser,mobile,shared);
    const open=async()=>{if(await p.locator('#historyPanel').isHidden())await headerControl(p,'historyButton',mobile?'tap':'click');await p.locator('.historyGroup').first().waitFor()};
    const close=()=>p.evaluate(()=>exitHistoricalDiff(active));
    const diff=(old,now)=>p.waitForFunction(([old,now])=>{const h=panes[active]?.history;return h?.entry.message===now&&h.comparison?.entry?.message===old&&document.querySelector('.historyPageDiff')?.textContent.includes('Version')},[old,now]);
    await open();await p.locator('.historyRow.named .historyTitle').first().click();await diff('d','e');
    assert.equal(await p.locator('#panes > .pane').count(),1);
    assert.equal(await p.locator('#historyPanel').isVisible(),!mobile);
    if(!mobile){
        assert(await p.evaluate(()=>!dialog.open&&$('panes').getBoundingClientRect().right<=$('historyPanel').getBoundingClientRect().left));
        await p.getByRole('button',{name:'只看标记'}).click();
        assert.equal(await p.locator('.historyGroup').count(),0);
        await p.getByRole('button',{name:'只看标记'}).click();
        await p.locator('#historyButton').click();
        assert(await p.locator('#historyPanel').isHidden());
    }
    assert.equal(shared.historyItemRequests.length,2);
    await open();await p.locator('.historyRow.named .historyTitle').first().click();await diff('d','e');
    assert.equal(shared.historyItemRequests.length,2);
    assert.equal(await p.locator('#panes > .pane').count(),1);
    await close();
    await open();await p.locator('.historyGroupTitle').click();await diff('a','d');
    assert.equal(shared.historyItemRequests.length,3);
    assert((await p.locator('.historyPageDiff .historyRemoved').allTextContents()).join('').includes('A'));
    assert((await p.locator('.historyPageDiff .historyAdded').allTextContents()).join('').includes('D'));
    await p.evaluate(()=>{find('demo-start').body='Live edit';change(false)});
    assert(!(await p.locator('.historyPageDiff').textContent()).includes('Live edit'));await close();
    await open();await p.evaluate(()=>{document.querySelector('.historyGroup').open=true});await p.locator('.historyGroup .historyTitle').first().click();await diff('c','d');await close();
    await open();await p.evaluate(()=>{document.querySelector('.historyGroup').open=true});await p.locator('.historyGroup .historyRow').first().locator('.historyMore').click();await menu(p,'查看差异').click();
    await p.waitForFunction(()=>liveDiff?.entry.message==='d'&&liveDiff.mode==='diff'&&panes.length===1&&!reviewTask);assert.match((await p.locator('.reviewGhost').allTextContents()).join(' '),/Version D/);
    await p.evaluate(()=>exitLiveDiff());await open();while(await p.getByRole('button',{name:'加载更多',exact:true}).count()){await p.getByRole('button',{name:'加载更多',exact:true}).click();await p.getByText('加载历史…',{exact:true}).waitFor({state:'hidden'})}await p.locator('.historyRow[data-commit="'+entries.at(-1).id+'"] .historyTitle').click();
    await p.waitForFunction(()=>panes[0]?.history?.entry.message==='a'&&panes[0].history.comparison?.entry===null);assert((await p.locator('.historyPageDiff .historyAdded').allTextContents()).join('').includes('Version A'));
    assert.deepEqual(errors,[]);await context.close()
}
async function checkCloseSecondPane(browser,mobile){
    const {p,context,errors}=await fixture(browser,mobile);
    await p.evaluate(()=>select('demo-start',0));
    await headerControl(p,'dual',mobile?'tap':'click');
    await p.evaluate(()=>select('demo-method',1));
    const close=p.locator('#panes > .pane').nth(1).getByRole('button',{name:'关闭本页',exact:true});
    assert.equal(await p.locator('#panes > .pane').first().locator('.closePane').count(),1);
    await close[mobile?'tap':'click']();
    assert.equal(await p.locator('#panes > .pane').count(),1);
    assert(await p.evaluate(()=>panes.length===1&&active===0&&panes[0].id==='demo-start'));
    await headerControl(p,'dual',mobile?'tap':'click');await p.evaluate(()=>{select('demo-method',1);activateReviewPane(0)});
    await p.locator('#panes > .pane').first().getByRole('button',{name:'关闭本页',exact:true})[mobile?'tap':'click']();
    assert.equal(await p.locator('#panes > .pane').count(),1);assert(await p.evaluate(()=>panes[0].id==='demo-method'&&active===0));assert.deepEqual(errors,[]);await context.close()
}
async function run(){
    const executablePath=process.env.PAPEREDITER_CHROME_PATH||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined);
    const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    if(process.argv.includes('--direct-edit-only')){
        try{
            for(const mobile of [false,true])for(const guest of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile,null,null,guest);
                await p.evaluate(()=>select('demo-start'));
                const area=p.locator('.pane.activepane .part-text .richText').first();
                const before=await p.evaluate(()=>find('demo-start').body);
                assert.equal(await p.locator('#editModeToggle').count(),0);
                assert.equal(await p.evaluate(()=>Object.hasOwn(defaultShortcuts,'切换查看/编辑模式')),false);
                await area[mobile?'tap':'click']();
                assert.equal(await area.evaluate(a=>a.isContentEditable),!guest);
                await p.keyboard.press('Control+Alt+E');
                await p.keyboard.insertText('DirectInput');
                if(guest)assert.equal(await p.evaluate(()=>find('demo-start').body),before);
                else await p.waitForFunction(()=>find('demo-start').body.includes('DirectInput'));
                assert.deepEqual(errors,[]);await context.close()
            }
            console.log('PASS: desktop and mobile direct input and guest protection');return
        }finally{await browser.close()}
    }
    if(process.argv.includes('--soft-annotation-undo-viewport-only')){
        try{for(const mobile of [false,true])await checkSoftAnnotationUndoViewport(browser,mobile);console.log('PASS: soft annotation delete, undo and redo preserve the mounted reading viewport on desktop/mobile');return}finally{await browser.close()}
    }
    if(process.argv.includes('--lazy-body-input-only')){
        try{
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const n=find('demo-start');
                        n.body=Array.from({length:50},(_,i)=>'Paragraph '+i+' text.\n\n:::equation lazy-eq-'+i+'\nx^2\n:::\n').join('\n');
                        reindex();select(n.id,0);
                        if(!floatingToolsEnabled)toggleFloatingTools();
                        document.activeElement?.blur();getSelection().removeAllRanges();
                    });
                    await p.waitForFunction(()=>document.querySelectorAll('.pane.activepane math-field').length>=50&&[...document.querySelectorAll('.pane.activepane math-field')].every(f=>f.shadowRoot?.querySelector('[part="keyboard-sink"]')));
                    await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
                    await p.waitForTimeout(250);
                    const areas=p.locator('.pane.activepane .part-text .richText'),math=p.locator('.pane.activepane math-field');
                    await p.evaluate(()=>{
                        window.modeNodes=[...document.querySelectorAll('.pane.activepane .richText,.pane.activepane math-field')];
                        window.modeBody=find('demo-start').body;
                    });
                    await areas.first()[mobile?'tap':'click']();
                    await p.waitForFunction(()=>document.activeElement?.isContentEditable);
                    assert.equal(await areas.evaluateAll(a=>a.filter(x=>x.isContentEditable).length),1);
                    await areas.nth(1)[mobile?'tap':'click']();
                    await p.waitForFunction(()=>document.activeElement===document.querySelectorAll('.pane.activepane .part-text .richText')[1]);
                    assert.equal(await areas.evaluateAll(a=>a.filter(x=>x.isContentEditable).length),1);
                    await math.first()[mobile?'tap':'click']();
                    await p.waitForFunction(()=>document.activeElement===document.querySelector('.pane.activepane math-field')&&!document.activeElement.readOnly);
                    assert.equal(await areas.evaluateAll(a=>a.filter(x=>x.isContentEditable).length),0);
                    assert.equal(await math.evaluateAll(a=>a.filter(x=>!x.readOnly).length),1);
                    assert.equal(await p.evaluate(()=>modeBody===find('demo-start').body&&modeNodes.every(n=>n.isConnected)),true);
                    await p.evaluate(()=>newNode('blocks',null,''));
                    const note=p.locator('#dialog .richText').first();await note.fill('Independent annotation');
                    await p.evaluate(()=>closeWorkbenchDialog());
                    await p.waitForFunction(()=>db.blocks.some(n=>n.body.includes('Independent annotation')));
                    const id=await p.evaluate(()=>db.blocks.find(n=>n.body.includes('Independent annotation')).id);
                    await p.evaluate(id=>deleteNode(find(id)),id);
                    assert.equal(await p.evaluate(id=>!!find(id).deletedAt,id),true);
                    await p.evaluate(()=>undo(false));
                    assert.equal(await p.evaluate(id=>!find(id).deletedAt,id),true);
                    await p.evaluate(()=>undo(true));
                    assert.equal(await p.evaluate(id=>!!find(id).deletedAt,id),true);
                    await p.evaluate(id=>restoreTrash({id}),id);
                    assert.equal(await p.evaluate(id=>!find(id).deletedAt,id),true);
                    assert.equal(await p.evaluate(()=>modeBody===find('demo-start').body),true);
                    assert.deepEqual(errors,[]);
                    console.log('PASS: '+(mobile?'mobile':'desktop')+' lazy body inputs, independent annotation delete/restore/undo');
                }finally{await context.close()}
            }
            await checkSelectionReplacement(browser);
            console.log('PASS: lazy body inputs and preserved selection');return
        }finally{await browser.close()}
    }
    if(process.argv.includes('--mobile-keyboard-response-only')){
        try{
            const {p,context,errors}=await fixture(browser,true);
            try{
                await p.evaluate(()=>{const n=find('demo-start');n.body='Before $x^2$ after $y^2$.\n\nSecond $z^2$.\n';reindex();select(n.id)});
                const keyboard=p.locator('#systemKeyboardToggle'),fields=p.locator('.pane.activepane math-field');
                await p.waitForFunction(()=>document.querySelectorAll('.pane.activepane math-field').length===3);
                assert.equal(await fields.evaluateAll(a=>a.every(f=>f.readOnly)),true);
                await fields.first().tap();
                await p.waitForFunction(()=>document.activeElement===document.querySelector('.pane.activepane math-field')&&!document.activeElement.readOnly);
                assert.deepEqual(await fields.evaluateAll(a=>a.map(f=>f.readOnly)),[false,true,true]);
                await keyboard.tap();
                assert.equal(await keyboard.getAttribute('aria-pressed'),null);
                await mockSystemKeyboard(p,true);
                await keyboard.tap();
                assert.equal(await p.evaluate(()=>mobileKeyboardRequested&&document.activeElement===document.querySelector('.pane.activepane math-field')),true);
                await mockSystemKeyboard(p,false);
                assert.equal(await p.evaluate(()=>!mobileKeyboardRequested),true);
                await keyboard.tap();
                assert.equal(await p.evaluate(()=>document.activeElement===document.querySelector('.pane.activepane math-field')&&mobileKeyboardRequested),true);
                await mockSystemKeyboard(p,true);
                await mockSystemKeyboard(p,false);
                await fields.nth(1).tap();
                await p.waitForFunction(()=>document.activeElement===document.querySelectorAll('.pane.activepane math-field')[1]&&!document.activeElement.readOnly);
                assert.deepEqual(await fields.evaluateAll(a=>a.map(f=>f.readOnly)),[true,false,true]);
                await p.evaluate(()=>{document.activeElement.executeCommand('selectAll');document.activeElement.insert('q',{format:'latex'})});
                await p.waitForFunction(()=>find('demo-start').body.includes('$q$'));
                assert.deepEqual(errors,[]);
            }finally{await context.close()}
            await checkMobileRangeKeyboard(browser);
            console.log('PASS: open-only keyboard, system dismissal, selection retention, and per-formula activation');return
        }finally{await browser.close()}
    }
    if(process.argv.includes('--mobile-interaction-latency-only')){
        try{
            const baseline=process.env.PE_PERF_BASELINE;
            for(const variant of baseline?['baseline','current']:['current']){
                const state=structuredClone(data.state),shared={workspace:state.workspace,state,reading:{}};
                if(variant==='baseline')shared.perfSources=Object.fromEntries(['app.js','visual.js','table.js','review.js'].map(n=>[n,execFileSync('git',['show',baseline+':thesis-workbench/'+n],{cwd:__dirname,encoding:'utf8'})]));
                const {p,context,errors}=await fixture(browser,true,shared);
                try{
                    await p.evaluate(()=>{
                        const n=find('demo-method'),past=structuredClone(db);
                        n.body=Array.from({length:70},(_,i)=>'Paragraph '+i+' '+('Text with a long line of words. '.repeat(8))+' $a+b=c$ and $x^2+y^2=z^2$.').join('\n\n');
                        past.thesis.find(x=>x.id===n.id).body=n.body.replaceAll('Text with','Old text with');
                        reindex();select(n.id,0);
                        openLiveDiff({id:'a'.repeat(40),time:'2026-12-01T00:00:00Z'},past);
                        setReviewMode('additions')
                    });
                    await p.waitForFunction(()=>document.querySelectorAll('.pane.activepane math-field').length>=140);
                    await p.waitForTimeout(500);
                    const cdp=await context.newCDPSession(p);
                    await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
                    await p.evaluate(()=>{
                        window.latency={fields:0,lines:0,lineMs:0,frames:[]};
                        const set=setEditorControlMode,lines=updateViewportLines;
                        window.setEditorControlMode=function(...args){latency.fields++;return set.apply(this,args)};
                        window.updateViewportLines=function(...args){latency.lines++;const t=performance.now();try{return lines.apply(this,args)}finally{latency.lineMs+=performance.now()-t}};
                        document.addEventListener('pointerdown',e=>{
                            if(e.target.closest('#systemKeyboardToggle')){
                                latency.start=performance.now();latency.frames=[];
                                requestAnimationFrame(()=>requestAnimationFrame(()=>{latency.frames.push(performance.now()-latency.start)}))
                            }
                        },true);
                        window.testKeyboardHeight=visualViewport.height;
                        Object.defineProperty(visualViewport,'height',{configurable:true,get:()=>window.testKeyboardHeight});
                    });
                    const sample=async(id,label,height)=>{
                        await p.evaluate(()=>{latency.fields=latency.lines=latency.lineMs=0;latency.frames=[]});
                        if(id)await p.locator('#'+id).tap();
                        else await p.evaluate(()=>{latency.start=performance.now();requestAnimationFrame(()=>requestAnimationFrame(()=>latency.frames.push(performance.now()-latency.start)))});
                        if(height!=null)await p.evaluate(h=>{testKeyboardHeight=h;visualViewport.dispatchEvent(new Event('resize'))},height);
                        await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))));
                        await p.waitForTimeout(180);
                        const stats=await p.evaluate(()=>({fields:latency.fields,lines:latency.lines,lineMs:Math.round(latency.lineMs),frameMs:Math.round(latency.frames[0]||0),requested:mobileKeyboardRequested}));
                        console.log('LATENCY '+variant+' '+label+' '+JSON.stringify(stats));
                        return stats
                    };
                    await p.locator('.pane.activepane .part-text .richText').first().tap();
                    const initial=await p.evaluate(()=>visualViewport.height);
                    const opened=await sample('systemKeyboardToggle','open',380);
                    const closed=await sample(variant==='baseline'?'systemKeyboardToggle':null,'close',initial);
                    assert(opened.requested&&!closed.requested);
                    if(variant==='current'){assert(opened.fields<=2&&closed.fields<=2,'keyboard toggles must not update the entire chapter')}
                    assert.deepEqual(errors,[]);
                    await cdp.send('Emulation.setCPUThrottlingRate',{rate:1})
                }finally{await context.close()}
            }
            console.log('PASS: mobile toolbar interactions with 140 formulas in additions mode');return
        }finally{await browser.close()}
    }
    if(process.argv.includes('--interaction-perf-only')){
        try{
            const baseline=process.env.PE_PERF_BASELINE;
            for(const variant of baseline?['baseline','current']:['current']){
                const state=structuredClone(data.state);
                for(const node of state.thesis)node.body=Array.from({length:16},(_,i)=>'Synthetic paragraph '+i+' with $x^2+y^2=z^2$ and $a+b=c$.').join('\n\n');
                const shared={workspace:state.workspace,state,reading:{}};
                if(variant==='baseline')shared.perfSources=Object.fromEntries(['app.js','visual.js','table.js','review.js'].map(n=>[n,execFileSync('git',['show',baseline+':thesis-workbench/'+n],{cwd:__dirname,encoding:'utf8'})]));
                const {p,context,errors}=await fixture(browser,true,shared);
                try{
                    await p.evaluate(()=>{select('demo-start',0);$('dual').click();select('demo-method',1)});
                    await p.waitForFunction(()=>document.querySelectorAll('.pane math-field').length>=64);
                    await p.waitForTimeout(200);
                    const result=await p.evaluate(async()=>{
                        const originals=[...paneBox.children],navRows=[...nav.querySelectorAll('.treeNavRow')],bodyBefore=JSON.stringify(db.thesis);
                        const samples=[],counts={renderPanes:0,renderNav:0,setEditorControlMode:0};
                        for(const name of Object.keys(counts)){const old=window[name];window[name]=function(...args){counts[name]++;return old.apply(this,args)}}
                        for(const name of ['page'])for(let i=0;i<4;i++){
                            const t=performance.now();
                            switchPane(1-active);
                            samples.push({name,ms:performance.now()-t});
                            await new Promise(resolve=>setTimeout(resolve,80))
                        }
                        switchPane(1-active);
                        const visible=paneBox.children[active],correct=[...visible.querySelectorAll('.richText')].every(x=>x.isContentEditable===(x===activeEditorControl))&&[...visible.querySelectorAll('math-field')].every(x=>x.readOnly===(x!==activeEditorControl));
                        return {samples,counts,correct,bodyUnchanged:bodyBefore===JSON.stringify(db.thesis),samePanes:originals.every((x,i)=>x===paneBox.children[i]),sameNav:navRows.every((x,i)=>x===nav.querySelectorAll('.treeNavRow')[i]),selected:nav.querySelector('.treeNavRow.selected')?.dataset.nodeId===panes[active].id,math:document.querySelectorAll('.pane math-field').length}
                    });
                    console.log('PERF '+variant+' '+JSON.stringify(result));
                    assert(result.correct&&result.bodyUnchanged&&result.samePanes&&result.selected);
                    if(variant==='current'){assert(result.counts.setEditorControlMode<=8);assert(result.sameNav);assert.equal(result.counts.renderPanes,0);assert.equal(result.counts.renderNav,0)}
                    assert.deepEqual(errors,[])
                }finally{await context.close()}
            }
            console.log('PASS: mobile pane identity, navigation selection, on-demand edit state and unchanged content');return
        }finally{await browser.close()}
    }
    if(process.argv.includes('--replica-sync-only')){
        try{
            const workspace={...data.state.workspace,history:true},shared={workspace,state:structuredClone(data.state),reading:{},recent:[workspace]};
            workspace.native=true;
            shared.state.syncStatus={status:'synced'};
            const {p,context,errors}=await fixture(browser,false,shared);
            await p.evaluate(()=>{syncLoading=true});
            assert.equal(await p.locator('#status').textContent(),'已同步');
            await p.locator('#status').click();
            assert.equal(await p.locator('#masterState').textContent(),'正本：已同步');
            for(const [flags,text] of [[{dirty:true},'待发送'],[{dirty:false,sourcePending:true},'已发送'],[{sourcePending:false,status:'conflict'},'已保存 · 同步冲突']]){
                await p.evaluate(flags=>{
                    if('dirty' in flags)dirty=flags.dirty;
                    if('sourcePending' in flags)db.sourcePending=flags.sourcePending;
                    if(flags.status)db.syncStatus.status=flags.status;
                    syncStatus();
                },flags);
                assert.equal(await p.locator('#status').textContent(),text);
            }
            assert(await p.locator('#reviewOwnConflict').isVisible());
            assert(await p.locator('#markCurrentVersion').isVisible());
            assert.deepEqual(errors,[]);await context.close();console.log('PASS: delivery, persistence and own sync status');return;
        }finally{await browser.close()}
    }
    if(process.argv.includes('--full-document-only')){
        try{
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                if(mobile)await p.locator('#drawer').click();
                await p.locator('.documentRoot').click();
                await p.waitForFunction(()=>panes[active].id===DOCUMENT_ROOT&&document.querySelectorAll('.fullDocumentPage > details.child').length>=1);
                const scope=p.locator('.activepane .documentScopeButton');
                assert.equal(await scope.getAttribute('aria-pressed'),'true');
                await p.evaluate(()=>{window.scopePane=paneBox.children[active];open.add('demo-start');renderNav()});
                if(mobile)await p.locator('#drawer').click();
                await p.locator('.treeNavRow[data-node-id="demo-method"]').click();
                await p.waitForFunction(()=>panes[active].id===DOCUMENT_ROOT&&paneBox.children[active]===window.scopePane&&document.querySelector('.treeNavRow.selected')?.dataset.nodeId==='demo-method');
                await scope.click();
                await p.waitForFunction(()=>panes[active].id==='demo-method');
                assert.equal(await scope.getAttribute('aria-pressed'),'false');
                await scope.click();
                await p.waitForFunction(()=>panes[active].id===DOCUMENT_ROOT);
                // A real selection in a visible child chapter must take precedence
                // over the previous directory jump, and survive both scope changes.
                await p.evaluate(()=>{
                    const pane=paneBox.children[active],doc=ensureChapterOwner(pane,'demo-method'),area=doc.querySelector('.part-text .richText');
                    area.scrollIntoView({block:'center'});focusEditorControl(area,{preventScroll:true});
                    const n=document.createTreeWalker(area,NodeFilter.SHOW_TEXT).nextNode();
                    getSelection().setBaseAndExtent(n,2,n,6);
                    pane._scopeScrolled=false;
                });
                await p.waitForFunction(()=>directorySelection(active)==='demo-method'&&scopeCursor(paneBox.children[active])?.textOffset===6);
                await scope.click();
                await p.waitForFunction(()=>panes[active].id==='demo-method'&&scopeCursor(paneBox.children[active])?.textOffset===6);
                assert.equal(await p.evaluate(()=>getSelection().toString()),'is c');
                await scope.click();
                await p.waitForFunction(()=>panes[active].id===DOCUMENT_ROOT&&scopeCursor(paneBox.children[active])?.textOffset===6);
                assert.equal(await p.evaluate(()=>getSelection().toString()),'is c');
                // Explicit scrolling away wins even if the old selection still exists.
                await p.evaluate(()=>{const pane=paneBox.children[active];pane.dispatchEvent(new WheelEvent('wheel',{deltaY:-500,bubbles:true}));pane.scrollTop=0});
                await p.waitForFunction(()=>!scopeCursor(paneBox.children[active])&&directorySelection(active)!=='demo-method');
                await scope.click();
                await p.waitForFunction(()=>panes[active].id==='demo-start');
                await scope.click();
                await p.waitForFunction(()=>panes[active].id===DOCUMENT_ROOT);
                if(mobile)await p.locator('#drawer').click();
                await p.locator('.documentRoot').click();
                await p.waitForFunction(()=>panes[active].id===DOCUMENT_ROOT&&paneBox.children[active].scrollTop<2&&document.querySelector('.documentRoot.selected'));
                const title=p.locator('.activepane .documentTitleInput');
                assert.equal(await title.inputValue(),'example');
                await title.focus();await title.fill('   ');await title.blur();
                assert.equal(await p.evaluate(()=>documentTitle()),'example');
                await title.focus();await title.fill('A revised title');
                await p.waitForFunction(()=>db.title==='A revised title'&&document.querySelector('#workspaceName').textContent===db.title);
                await p.evaluate(()=>undo(false));
                await p.waitForFunction(()=>!db.title&&panes[active].id===DOCUMENT_ROOT);
                await p.evaluate(()=>undo(true));
                await p.waitForFunction(()=>db.title==='A revised title');
                await p.evaluate(()=>{select('demo-method',active,null,false,true)});
                assert.equal(await p.evaluate(()=>panes[active].id), '@document');
                await p.waitForFunction(()=>Array.from(document.querySelectorAll('.fullDocumentPage .visualDocument')).some(d=>d._owner==='demo-method'));
                await p.evaluate(()=>{const old=clone(db);old.title='Old title';openLiveDiff({id:'c'.repeat(40),time:new Date().toISOString()},old);});
                await p.waitForFunction(()=>document.querySelector('.activepane .documentTitleInput.reviewTitleAdded'));
                await p.evaluate(()=>{jumpReview(currentReviewUnits().find(u=>u.owner===DOCUMENT_ROOT));});
                assert.equal(await p.evaluate(()=>panes[active].id),'@document');
                await p.evaluate(()=>exitLiveDiff());
                if(mobile)await p.evaluate(()=>document.getElementById('dual').click());else await p.locator('#dual').click();
                await p.waitForFunction(()=>panes.length===2&&panes.every(p=>p.id===DOCUMENT_ROOT));
                await p.evaluate(()=>{scrollFullDocumentTarget(active,'demo-method',null,true);toggleDocumentScope(active)});
                assert.equal(await p.evaluate(()=>panes[0].id),'@document');
                assert.equal(await p.evaluate(()=>panes[1].id),'demo-method');
                await p.evaluate(()=>closePane(1));
                await p.evaluate(()=>{const old=clone(db);old.title='Old title';openHistoricalVersion({id:'a'.repeat(40),time:new Date().toISOString(),message:'Title'},clone(db),{entry:{id:'b'.repeat(40)},doc:old},active,DOCUMENT_ROOT)});
                await p.waitForSelector('.activepane .documentTitleHistory');
                assert.match(await p.locator('.activepane .documentTitleHistory').textContent(),/Old title|A revised title/);
                await p.evaluate(()=>{window.scopePane=paneBox.children[active];open.add('demo-start');renderNav()});
                if(mobile)await p.locator('#drawer').click();
                await p.locator('.treeNavRow[data-node-id="demo-method"]').click();
                await p.waitForFunction(()=>panes[active].id===DOCUMENT_ROOT&&paneBox.children[active]===window.scopePane&&document.querySelector('.treeNavRow.selected')?.dataset.nodeId==='demo-method');
                await scope.click();await p.waitForFunction(()=>panes[active].id==='demo-method'&&panes[active].history);
                await scope.click();await p.waitForFunction(()=>panes[active].id===DOCUMENT_ROOT&&panes[active].history);
                assert.deepEqual(errors,[]);await context.close();
            }
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                // Two short siblings reproduce a last chapter whose heading
                // cannot reach the sticky toolbar because scrollTop is clamped.
                await p.evaluate(()=>{
                    const first=find('demo-start'),second=find('demo-method');
                    first.body='First chapter text.\n';second.parent=null;second.level=1;
                    second.body='Second chapter text.\n\n:::figure scope-fig\nExample figure\n\n![Swatches](/assets/demo.png "wb-id:scope-subfig")\n:::\n';
                    reindex();select(DOCUMENT_ROOT);scrollFullDocumentTarget(active,'demo-start',null,true);
                    ensureChapterOwner(paneBox.children[active],'demo-method');
                });
                const scope=p.locator('.activepane .documentScopeButton');
                const image=p.locator('.activepane .resizeImage[data-subfigure="scope-subfig"] img');
                if(mobile)await image.tap();else await image.click();
                await p.waitForFunction(()=>directorySelection(active)==='demo-method'&&paneBox.children[active]._scopeAnchor?.subfigure==='scope-subfig');
                // Loss of focus / native caret must not discard object position.
                await p.evaluate(()=>{getSelection().removeAllRanges();document.activeElement.blur()});
                assert.equal(await p.evaluate(()=>scopeCursor(paneBox.children[active])),null);
                for(let i=0;i<3;i++){
                    await scope.click();
                    await p.waitForFunction(()=>panes[active].id==='demo-method'&&paneBox.children[active]._scopeAnchor?.subfigure==='scope-subfig');
                    await scope.click();
                    await p.waitForFunction(()=>panes[active].id===DOCUMENT_ROOT&&directorySelection(active)==='demo-method'&&paneBox.children[active]._scopeAnchor?.subfigure==='scope-subfig');
                    await p.waitForTimeout(250);
                    assert.equal(await p.evaluate(()=>directorySelection(active)),'demo-method');
                }
                // Explicit navigation and user scrolling remain authoritative.
                await p.evaluate(()=>scrollFullDocumentTarget(active,'demo-start',null,true));
                await p.waitForFunction(()=>directorySelection(active)==='demo-start');
                await scope.click();await p.waitForFunction(()=>panes[active].id==='demo-start');
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: full-document scope, caret and image focus-loss round trip, scrolling, history on desktop/mobile');return
        }finally{await browser.close()}
    }
    try{
        if(process.argv.includes('--section-delete-only')||process.argv.length===2){
            const {p,context,errors}=await fixture(browser);
            try{
                const child=await p.evaluate(()=>{return createEmptyThesis('demo-start')});
                const row=p.locator('.treeNavRow[data-node-id="demo-start"]');
                const intact=()=>p.evaluate(id=>!!find('demo-start')&&!!find(id),child);
                await p.locator('#search').focus();await p.keyboard.press('Delete');
                assert(await intact());
                await row.click();await p.locator('.activepane .editableTitle').first().focus();await p.keyboard.press('Delete');
                assert(await intact());
                await row.click();await p.keyboard.press('Delete');
                await p.waitForFunction(id=>!find('demo-start')&&!find(id),child);
                await p.evaluate(()=>undo(false));
                await p.waitForFunction(id=>!!find('demo-start')&&!!find(id),child);
                await row.click();await row.locator('button').last().click();await menu(p,'删除').click();
                await p.waitForFunction(id=>!find('demo-start')&&!find(id),child);
                await p.evaluate(()=>undo(false));
                await p.waitForFunction(id=>!!find('demo-start')&&!!find(id),child);
                assert.deepEqual(errors,[]);
                const outside=await p.evaluate(id=>{const outside=createEmptyThesis(null);find(outside).body='[[ref:'+id+']] [[eqref:demo-eq]]';change(true);return outside},child);
                let warnings=0,accept=false;
                p.removeAllListeners('dialog');
                p.on('dialog',d=>{warnings++;if(d.type()!=='confirm'||!d.message().includes('1 个节点中的交叉引用失效'))errors.push('Unexpected dialog: '+d.message());return accept?d.accept():d.dismiss()});
                await row.click();await p.keyboard.press('Delete');
                assert.equal(warnings,1);assert(await intact());
                accept=true;
                await row.locator('button').last().click();await menu(p,'删除').click();
                await p.waitForFunction(id=>!find('demo-start')&&!find(id),child);
                assert.equal(warnings,2);
                assert(await p.evaluate(id=>find(id).body.includes('[[eqref:demo-eq]]'),outside));
                await p.evaluate(()=>undo(false));
                await p.waitForFunction(id=>!!find('demo-start')&&!!find(id),child);
                await p.evaluate(()=>{const past=clone(db);openHistoricalVersion({id:'a'.repeat(40),time:new Date().toISOString(),message:'History'},past,null,active,'demo-start')});
                await row.click();await p.keyboard.press('Delete');
                assert(await intact());assert.equal(warnings,2);
                assert.deepEqual(errors,[]);
            }finally{await context.close()}
            console.log('PASS: direct section Delete and menu, external reference warning and cancellation, undo, read-only and input isolation');
            if(process.argv.includes('--section-delete-only'))return
        }
        if(process.argv.includes('--section-shortcuts-only')||process.argv.length===2){
            const {p,context,errors}=await fixture(browser);
            await p.evaluate(()=>{select('demo-start');});
            const row=p.locator('.treeNavRow[data-node-id="demo-start"]');await row.click();
            await p.keyboard.press('Control+Alt+N');await p.keyboard.press('Control+Alt+Shift+N');
            assert.equal(await p.evaluate(()=>db.thesis.length),2);
            await p.keyboard.press('Enter');
            assert(await p.evaluate(()=>{const n=find(panes[active].id);return db.thesis.length===3&&n.parent===find('demo-start').parent&&document.activeElement.matches('.editableTitle')}));
            const created=await p.evaluate(()=>panes[active].id);
            await p.locator('.activepane .editableTitle').first().focus();await p.locator('.activepane .editableTitle').first().fill('New section');
            await p.keyboard.press('Enter');assert.equal(await p.evaluate(()=>db.thesis.length),3);
            await p.locator('.treeNavRow[data-node-id="'+created+'"]').click();
            await p.keyboard.press('Backspace');await p.waitForFunction(id=>!find(id),created);
            const root=p.locator('.documentRoot');await root.click();
            assert(await root.evaluate(e=>document.activeElement===e));
            await p.keyboard.press('Backspace');await p.keyboard.press('Delete');assert.equal(await p.evaluate(()=>db.thesis.length),2);
            await p.keyboard.press('Enter');
            assert(await p.evaluate(()=>db.thesis.length===3&&panes[active].id===DOCUMENT_ROOT&&!find(document.activeElement.closest('.editableHeading').dataset.bindObject).parent&&document.activeElement.matches('.editableTitle')));
            const childRow=p.locator('.treeNavRow[data-node-id="demo-method"]');await row.click();await childRow.click();await p.keyboard.press('Enter');
            assert(await p.evaluate(()=>db.thesis.length===4&&panes[active].id===DOCUMENT_ROOT&&find(document.activeElement.closest('.editableHeading').dataset.bindObject).parent===find('demo-method').parent));
            assert.deepEqual(errors,[]);await context.close();console.log('PASS: directory Enter, Backspace, root, title focus');
            if(process.argv.includes('--section-shortcuts-only'))return
        }
        if(process.argv.includes('--split-navigation-only')){
            for(const mobile of [false,true]){
                const workspace={id:'split-navigation',name:'example.json',history:true},state=structuredClone(data.state);
                const a={id:'a'.repeat(40),time:'2026-12-01T12:00:00Z',message:'Old',source:'agent',tag:{name:'Old'}},b={id:'b'.repeat(40),time:'2026-12-02T12:00:00Z',message:'New',source:'agent',tag:{name:'New'}};
                const past=structuredClone(state);past.thesis.push({id:'history-only',title:'History only',body:'History-only chapter',parent:null,order:99,level:1});
                past.thesis.find(n=>n.id==='demo-start').body+='\n\n[[ref:history-only]]';
                const shared={workspace,state,reading:{},recent:[workspace],history:[b,a],versions:{[a.id]:state,[b.id]:past}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                const show=async(entry,split=false)=>{
                    if(await p.locator('#historyPanel').isHidden())await headerControl(p,'historyButton',mobile?'tap':'click');
                    const row=p.locator('.historyRow[data-commit="'+entry.id+'"]');
                    if(split){await row.locator('.historyMore').click();await menu(p,'分屏打开').click()}
                    else await row.locator('.historyTitle').click();
                    await p.waitForFunction(()=>!document.querySelector('.historyList[aria-busy]'))
                };
                try{
                    await p.evaluate(()=>select('demo-start',0));
                    await show(b);
                    assert(await p.evaluate(()=>panes.length===1&&active===0&&panes[0].history.entry.message==='New'));
                    await p.evaluate(()=>stepNavigation(-1));
                    assert(await p.evaluate(()=>panes.length===1&&paneTargetVersion(panes[0])==='live'));
                    await show(b,true);
                    assert(await p.evaluate(m=>panes.length===2&&active===(m?1:0)&&paneTargetVersion(panes[0])==='live'&&panes[1].history.entry.message==='New',mobile));
                    await p.evaluate(()=>switchPane(1));
                    await show(a);
                    assert(await p.evaluate(()=>panes.length===2&&active===1&&paneTargetVersion(panes[0])==='live'&&panes[1].history.entry.message==='Old'));
                    await show(b);
                    await p.evaluate(()=>{window.sourcePane=panes[1];window.sourceDOM=paneBox.children[1]});
                    if(mobile)await p.locator('#drawer').tap();
                    const row=p.locator('.treeNavRow[data-node-id="history-only"]');
                    await row.locator('button').last().click();await menu(p,'分屏打开').click();
                    assert(await p.evaluate(m=>active===(m?0:1)&&panes[1]===sourcePane&&paneBox.children[1]===sourceDOM&&panes[0].id==='history-only'&&panes[0].history.entry.message==='New',mobile));
                    await p.evaluate(()=>stepNavigation(-1));
                    assert(await p.evaluate(()=>paneTargetVersion(panes[0])==='live'&&panes[1]===sourcePane));
                    await p.evaluate(()=>stepNavigation(1));
                    assert(await p.evaluate(()=>panes[0].id==='history-only'&&panes[0].history.entry.message==='New'&&panes[1]===sourcePane));
                    await p.evaluate(()=>{exitHistoricalDiff(0);exitHistoricalDiff(1);select('demo-start',0);togglePageLock()});
                    assert(await p.evaluate(()=>lockedPages()));
                    await p.evaluate(()=>jump('demo-method',true));
                    assert(await p.evaluate(m=>!lockedPages()&&panes[0].id==='demo-start'&&panes[1].id==='demo-method'&&active===(m?1:0),mobile));
                    await p.evaluate(()=>{switchPane(0);openSearchHit('demo-method','cross-references',null,true)});
                    assert(await p.evaluate(()=>panes[0].id==='demo-start'&&panes[1].id==='demo-method'));
                    await p.evaluate(()=>{setView('blocks');const n=db.blocks.find(n=>annotationLocations(n).length);if(!n)throw Error('Missing example note');jumpAnnotation(n.id,annotationLocations(n)[0],true)});
                    assert(await p.evaluate(()=>view==='thesis'&&panes.length===2));
                    assert.deepEqual(errors,[])
                }finally{await context.close()}
            }
            console.log('PASS: explicit split navigation, active history, versions, source preservation, lock and back/forward on desktop/mobile');return
        }
        if(process.argv.includes('--navigation-history-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const back=p.locator('#navBack'),forward=p.locator('#navForward');
                    assert(await back.isDisabled());assert(await forward.isDisabled());
                    const state=()=>p.evaluate(()=>({id:panes[active].id,active,ids:panes.map(p=>p.id),versions:panes.map(paneTargetVersion),top:paneBox.children[active].scrollTop}));
                    await p.evaluate(()=>{
                        find('demo-start').body=Array.from({length:60},(_,i)=>'Paragraph '+i+' with several words.').join('\n\n')+'\n\n'+find('demo-start').body;
                        reindex();select('demo-start',0);
                        paneBox.children[0].scrollTop=700;
                    });
                    const initial=await state();
                    assert(initial.top>500);
                    assert(await back.isDisabled());
                    const row=id=>p.locator('#nav [data-node-id="'+id+'"]');
                    async function nav(id){if(mobile)await p.locator('#drawer').click();await row(id).click()}
                    await nav('demo-method');assert.equal((await state()).id,'demo-method');assert(await back.isEnabled());assert(await forward.isDisabled());
                    if(mobile)await back.tap();else await p.keyboard.press('Alt+ArrowLeft');
                    await p.waitForFunction(t=>panes[active].id==='demo-start'&&Math.abs(paneBox.children[active].scrollTop-t)<10,initial.top);
                    assert(await forward.isEnabled());assert(await back.isDisabled());
                    if(mobile)await forward.tap();else await p.keyboard.press('Alt+ArrowRight');
                    assert.equal((await state()).id,'demo-method');
                    await back.click();await nav('demo-method');assert(await forward.isDisabled());
                    // A split jump records the destination's prior state without changing the source.
                    await p.evaluate(()=>{resetNavigationHistory();select('demo-start',0);jump('demo-method',true)});
                    assert.deepEqual((await state()).ids,['demo-start','demo-method']);assert.equal((await state()).active,mobile?1:0);
                    await back.click();assert.equal((await state()).active,1);assert.deepEqual((await state()).ids,['demo-start','demo-start']);
                    await forward.click();assert.equal((await state()).active,1);assert.deepEqual((await state()).ids,['demo-start','demo-method']);
                    // Locking syncs both pages and the reading state is restored together.
                    await p.evaluate(()=>{togglePageLock();select('demo-start',0);resetNavigationHistory()});
                    await nav('demo-method');assert.deepEqual((await state()).ids,['demo-method','demo-method']);
                    await back.click();assert.deepEqual((await state()).ids,['demo-start','demo-start']);
                    assert(await p.evaluate(()=>lockedPages()));
                    await p.evaluate(()=>{togglePageLock();select('demo-method',1);resetNavigationHistory()});
                    // Historical navigation retains the immutable target version.
                    await p.evaluate(()=>{const past=structuredClone(db);openTestHistory({id:'a'.repeat(40),time:'2026-12-01T10:00:00Z',message:'History fixture'},past,{entry:null,doc:{thesis:[],blocks:[]}},1);resetNavigationHistory()});
                    await nav('demo-start');assert.equal((await state()).id,'demo-start');
                    await back.click();assert.equal((await state()).id,'demo-method');assert.equal((await state()).versions[1],'a'.repeat(40));
                    // The next historical difference is a navigation entry too.
                    await p.evaluate(()=>{resetNavigationHistory();const h=panes[1].history;selectHistoricalPage('demo-start',null,1);stepHistoryReview(panes[1].history,1)});
                    if(await back.isEnabled()){await back.click();assert.equal((await state()).id,'demo-start')}
                    // Search and annotation location share the same stack.
                    await p.evaluate(()=>{exitHistoricalDiff(1);resetNavigationHistory();select('demo-start',1);openSearchHit('demo-method','cross-references')});
                    await back.click();assert.equal((await state()).id,'demo-start');
                    await p.evaluate(()=>{setView('blocks');resetNavigationHistory();const n=db.blocks.find(n=>annotationLocations(n).length);if(n){select(n.id);jumpAnnotation(n.id,annotationLocations(n)[0])}});
                    if(await back.isEnabled()){await p.evaluate(()=>{if(dialog.open)closeWorkbenchDialog()});await back.click();assert.equal(await p.evaluate(()=>view),'blocks')}
                    // An ordinary caret in editable text is restored without rewriting the document.
                    await p.evaluate(()=>{setView('thesis');select('demo-start',0);resetNavigationHistory();
                        const area=paneBox.children[0].querySelector('.richText');area.focus();const text=area.querySelector('p').firstChild;getSelection().collapse(text,5)});
                    await nav('demo-method');await back.click();
                    await p.waitForFunction(()=>document.activeElement?.closest('.richText')&&getSelection().isCollapsed&&getSelection().anchorOffset===5).catch(async e=>{console.log('caret restore',mobile,await p.evaluate(()=>({focus:document.activeElement?.className,offset:getSelection().anchorOffset,anchor:getSelection().anchorNode?.textContent,history:navigationForward.map(x=>x.caret),current:panes[active].id})));throw e});
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: session navigation history on desktop and mobile, scroll restore, forward branch, dual panes, history and search');return;
        }
        if(process.argv.includes('--mobile-keyboard-only')){
            const {p,context,errors}=await fixture(browser,true);
            try{
                await p.evaluate(()=>{const n=find('demo-method');n.body=('A paragraph of ordinary words. '.repeat(15)+'\n\n').repeat(18);select(n.id,0)});
                const area=p.locator('.pane.activepane .part-text .richText').nth(3);
                const initial=await area.evaluate(a=>{
                    const pane=a.closest('.pane'),t=a.querySelector('p').firstChild,r=document.createRange();
                    pane._restoringReading=false;a.focus({preventScroll:true});r.setStart(t,t.length-1);r.collapse(true);
                    getSelection().removeAllRanges();getSelection().addRange(r);
                    pane.scrollTop+=caretBounds(r).bottom-pane.getBoundingClientRect().bottom+35;
                    return {scroll:pane.scrollTop,height:pane.clientHeight,viewport:visualViewport.height,offset:r.startOffset};
                });
                // Headless Chromium has no OS keyboard. Simulate the visual-only
                // viewport resize while retaining the original layout viewport.
                await p.evaluate(()=>{window.testKeyboardHeight=visualViewport.height;Object.defineProperty(visualViewport,'height',{configurable:true,get:()=>window.testKeyboardHeight})});
                const resize=async height=>{
                    await p.evaluate(h=>{window.testKeyboardHeight=h;visualViewport.dispatchEvent(new Event('resize'))},height);
                    await p.waitForFunction(h=>document.querySelector('.pane.activepane').clientHeight===h,initial.height-Math.round(initial.viewport-height));
                    await p.waitForFunction(()=>{
                        const b=document.querySelector('#floatingTools'),v=visualViewport,r=b.getBoundingClientRect();
                        return Math.abs(r.bottom-(v.offsetTop+v.height-2/v.scale))<=2&&new Set([...b.querySelectorAll('button')].map(n=>n.offsetTop)).size===1
                    });
                    return area.evaluate(a=>({scroll:a.closest('.pane').scrollTop,offset:getSelection().anchorOffset,active:document.activeElement===a}));
                };
                for(const height of [640,500,380]){
                    const result=await resize(height);
                    assert(Math.abs(result.scroll-initial.scroll)<=1,JSON.stringify({height,initial,result}));
                    assert.equal(result.offset,initial.offset);
                    assert(result.active);
                }
                // Closing preserves the position after intentional manual scrolling.
                const beforeClose=await area.evaluate(a=>{const pane=a.closest('.pane');pane.scrollTop+=90;return pane.scrollTop});
                for(const height of [520,700,initial.viewport]){
                    const result=await resize(height);
                    assert(Math.abs(result.scroll-beforeClose)<=1,JSON.stringify({height,beforeClose,result}));
                }
                // Android can pan the visual viewport independently of resizing.
                // The pane must reach its visible bottom, just like the floating toolbar.
                await resize(380);
                await p.evaluate(()=>{window.testKeyboardOffset=0;Object.defineProperty(visualViewport,'offsetTop',{configurable:true,get:()=>window.testKeyboardOffset})});
                for(const offset of [160,90,0]){
                    await p.evaluate(y=>{window.testKeyboardOffset=y;visualViewport.dispatchEvent(new Event('scroll'))},offset);
                    await p.waitForFunction(()=>{const pane=document.querySelector('.pane.activepane'),v=visualViewport;return Math.abs(pane.getBoundingClientRect().bottom-v.offsetTop-v.height)<=2});
                }
                await p.evaluate(()=>{delete visualViewport.offsetTop});
                await resize(initial.viewport);
                // A real touch drag within the viewport must not change the
                // reading position, even if the simulated IME resizes again.
                await resize(380);
                const cdp=await context.newCDPSession(p);
                const position=await area.evaluate(a=>{
                    const pane=a.closest('.pane'),n=a.querySelector('p').firstChild,r=document.createRange();
                    r.setStart(n,3);r.collapse(true);a.focus({preventScroll:true});getSelection().collapse(n,3);
                    pane.scrollTop+=r.getBoundingClientRect().top-180;
                    const at=i=>{r.setStart(n,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.left,y:(b.top+b.bottom)/2}};
                    return {top:pane.scrollTop,start:at(3),end:at(14)}
                });
                const stable=async()=>assert(Math.abs(await area.evaluate(a=>a.closest('.pane').scrollTop)-position.top)<=3,'selection must not jump the scroll position');
                await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[position.start]});
                await p.waitForFunction(()=>[...document.querySelectorAll('.pane .visualDocument')].some(d=>d._mixedRange()));
                await stable();
                await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[position.end]});
                await stable();await resize(350);await stable();
                await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                await p.waitForTimeout(350);await stable();
                await resize(initial.viewport);await stable();
                await p.evaluate(()=>{delete visualViewport.height;visualViewport.dispatchEvent(new Event('resize'))});
                assert.deepEqual(errors,[]);
            }finally{await context.close()}
            console.log('PASS: mobile keyboard viewport resizing without scroll translation, stable touch selection');return;
        }
        if(process.argv.includes('--native-history-refresh-only')){
            for(const mobile of [false,true]){
                const entry={id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',source:'agent',message:'History',tag:{name:'Named'}};
                const shared={workspace:{...data.state.workspace,history:true,native:true},state:structuredClone(data.state),reading:{},recent:[],history:[entry,{...entry,id:'b'.repeat(40)}],historyPageSize:1,historyVersion:'1',historyStatus:{state:'pending',reason:'queued'}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                await headerControl(p,'historyButton',mobile?'tap':'click');
                await p.locator('.historyRow').first().waitFor();
                const handle=p.locator('#historySplitHandle'),panel=p.locator('#historyPanel');
                assert.equal(await handle.isVisible(),!mobile);
                if(!mobile){
                    const before=await panel.boundingBox(),edge=await handle.boundingBox();
                    assert(Math.abs(edge.x+edge.width/2-before.x)<1);
                    await p.mouse.move(before.x,before.y+100);await p.mouse.down();
                    await p.mouse.move(before.x-100,before.y+100,{steps:5});await p.mouse.up();
                    assert.equal((await panel.boundingBox()).width,before.width+100);
                    await handle.press('ArrowRight');
                    assert.equal((await panel.boundingBox()).width,before.width+84);
                    await p.reload();await headerControl(p,'historyButton');
                    await p.locator('.historyRow').first().waitFor();
                    assert.equal((await panel.boundingBox()).width,before.width+84);
                    await handle.dblclick();
                    assert.equal((await panel.boundingBox()).width,before.width);
                }
                await p.evaluate(()=>window.firstHistoryRow=document.querySelector('.historyRow'));
                await p.getByRole('button',{name:'加载更多',exact:true}).click();
                await p.waitForFunction(()=>document.querySelectorAll('.historyRow').length===2);
                shared.history.unshift({...entry,id:'c'.repeat(40),message:'New version'});shared.historyVersion='2';shared.historyStatus={state:'complete',reason:null};
                await p.waitForFunction(()=>document.querySelectorAll('.historyRow').length===3&&document.querySelector('.historyRow').dataset.commit==='c'.repeat(40));
                assert(await p.evaluate(()=>document.querySelectorAll('.historyRow')[1]===window.firstHistoryRow),'Background refresh must preserve unchanged row DOM');
                await p.evaluate(()=>closeHistoryPanel());
                await headerControl(p,'historyButton',mobile?'tap':'click');
                await p.locator('.historyRow').first().waitFor();
                assert.equal(await p.locator('.historyRow').first().getAttribute('data-commit'),'c'.repeat(40));
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: native history cached opening, background refresh, pinned pagination and DOM reuse');return;
        }
        if(process.argv.includes('--history-loading-only')){
            for(const mobile of [false,true]){
                const entry={id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',source:'agent',message:'History',tag:{name:'Named'}};
                const shared={workspace:{...data.state.workspace,history:true},state:structuredClone(data.state),reading:{},recent:[],history:[entry,{...entry,id:'b'.repeat(40)}],historyPageSize:1,historyFailures:1};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                const list=p.locator('.historyList'),retry=list.getByRole('button',{name:'重试',exact:true});
                await headerControl(p,'historyButton',mobile?'tap':'click');
                await retry.waitFor();
                assert.match(await list.textContent(),/Test history unavailable/);
                assert(!((await list.textContent()).includes('加载历史…')));
                await retry.click();await list.locator('.historyRow').first().waitFor();
                await p.evaluate(()=>window.firstHistoryRow=document.querySelector('.historyRow'));
                shared.historyFailures=1;
                await list.getByRole('button',{name:'加载更多'}).click();await retry.waitFor();
                assert.equal(await list.locator('.historyRow').count(),1);
                await retry.click();await p.waitForFunction(()=>document.querySelectorAll('.historyList .historyRow').length===2);
                assert(await p.evaluate(()=>document.querySelector('.historyRow')===window.firstHistoryRow),'Pagination must preserve the existing row DOM');
                await p.evaluate(()=>closeHistoryPanel());
                await p.evaluate(()=>{const original=window.setTimeout;window.setTimeout=(fn,ms,...args)=>{if(ms===45000){window.setTimeout=original;return original(fn,100,...args)}return original(fn,ms,...args)}});
                let finishTimeout;shared.historyGate=new Promise(r=>finishTimeout=r);
                await headerControl(p,'historyButton',mobile?'tap':'click');
                await retry.waitFor();
                assert.match(await list.textContent(),/请求超时/);
                finishTimeout();
                await retry.click();await list.locator('.historyRow').first().waitFor();
                await p.evaluate(()=>closeHistoryPanel());
                let release;shared.historyGate=new Promise(r=>release=r);
                await headerControl(p,'historyButton',mobile?'tap':'click');
                await p.waitForFunction(()=>document.querySelector('.historyList').textContent.includes('加载历史…'));
                await p.evaluate(()=>closeHistoryPanel());
                await headerControl(p,'historyButton',mobile?'tap':'click');
                await list.locator('.historyRow').first().waitFor();release();
                assert.equal(await p.getByRole('combobox',{name:'历史范围'}).count(),0);
                assert.equal(await list.locator('.historyRow').count(),1);
                await list.getByRole('button',{name:'加载更多'}).click();
                await p.waitForFunction(()=>document.querySelectorAll('.historyList .historyRow').length===2);
                assert(shared.historyRequests.every(id=>id===null));
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: desktop/mobile full history initial failure, pagination retry, timeout and stale history panel response');return;
        }
        if(process.argv.includes('--progressive-chapter-only')){
            const state=structuredClone(data.state),entry={id:'b'.repeat(40),time:'2026-12-02T00:00:00Z',message:'Large chapter',source:'editor'};
            state.thesis[0].body=Array.from({length:100},(_,i)=>`Paragraph ${i}: current value, inline $x_${i}$ and stable words.`).join('\n\n')+'\n\n:::equation late-equation\nx=42\n:::\n\nFinal unmounted paragraph.';
            const shared={workspace:{...data.state.workspace,history:true},state,reading:{},recent:[],history:[entry],versions:{}};
            const {p,context,errors}=await fixture(browser,false,shared);
            try{
                const first=await p.evaluate(()=>{
                    const root=find('demo-start');
                    for(let i=0;i<7;i++)db.thesis.push({...clone(root),id:'progress-child-'+i,parent:root.id,level:root.level+1,order:100+i,title:'Child '+i,body:Array.from({length:18},(_,j)=>`Child ${i}, paragraph ${j}: current value and $y^2$.`).join('\n\n')});
                    reindex();select(root.id,0);const pane=paneBox.firstElementChild,doc=pane.querySelector('.visualDocument');
                    const before=doc.querySelectorAll('.visualCard').length,expected=visualParts(root.body).length;
                    const area=doc.querySelector('.richText');area.focus();const r=document.createRange();r.selectNodeContents(area.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r);document.execCommand('insertText',false,' EARLY');
                    const atom=area.querySelector('.inlineMathAtom'),cut=document.createRange();cut.selectNode(atom);getSelection().removeAllRanges();getSelection().addRange(cut);
                    const data=new DataTransfer();area.dispatchEvent(new ClipboardEvent('cut',{bubbles:true,cancelable:true,clipboardData:data}));
                    return {before,expected,pending:!!doc._finishChapterLoading,children:pane.querySelectorAll('details.child[data-loaded]').length,tail:root.body.endsWith('Final unmounted paragraph.\n'),text:root.body.includes(' EARLY'),cut:data.getData('text/plain'),removed:!root.body.includes('$x_0$')}
                });
                console.log('Initial progressive render:',JSON.stringify(first));
                assert(first.pending&&first.before<first.expected&&first.children===0&&first.tail&&first.text&&first.removed);assert.equal(first.cut,'$x_0$');
                assert(await p.evaluate(async()=>await flushDocument()));
                assert(shared.state.thesis[0].body.includes('Final unmounted paragraph.'));
                await p.waitForFunction(()=>!paneBox.querySelector('.chapterLoading'),null,{timeout:30000});
                assert(await p.evaluate(()=>{const doc=paneBox.querySelector('.visualDocument');return doc.querySelectorAll('.visualCard').length===visualParts(find('demo-start').body).length&&doc.querySelector('[data-object="late-equation"]')&&paneBox.querySelectorAll('details.child[data-loaded]').length>=7}));
                assert(await p.evaluate(()=>document.activeElement===paneBox.querySelector('.richText')));
                await p.evaluate(()=>{select('demo-start',0);const doc=ensureChapterOwner(paneBox.firstElementChild,'progress-child-6');if(!doc?.querySelector('.richText'))throw Error('Deferred target missing')});
                await p.evaluate(()=>{select('demo-start',0,'late-equation');if(!paneBox.querySelector('[data-object="late-equation"]'))throw Error('Deferred object missing')});
                await p.evaluate(()=>{select('demo-start',0);$('dual').click();window.retainedPane=paneBox.firstElementChild;select('demo-method',1);if(paneBox.firstElementChild!==window.retainedPane)throw Error('Other pane rebuilt');closePane(1);select('demo-start',0)});
                const past=await p.evaluate(()=>{const old=editableSnapshot();for(const n of old.thesis)n.body=n.body.replaceAll('current value','previous value');return old});
                shared.versions[entry.id]=past;
                const diff=await p.evaluate(({entry,past})=>{openLiveDiff(entry,past);const doc=paneBox.querySelector('.visualDocument');return {pending:!!doc._finishChapterLoading,ghost:!!doc.querySelector('.reviewInlineGhost'),green:!!CSS.highlights.get('paper-review-added')?.size}}, {entry,past});
                console.log('Initial Diff:',JSON.stringify(diff));assert(diff.pending&&diff.green);
                await p.waitForFunction(()=>!paneBox.querySelector('.chapterLoading'),null,{timeout:30000});
                assert(await p.evaluate(()=>{const last=[...paneBox.querySelectorAll('.visualDocument')].find(d=>d._owner==='progress-child-6');return [...CSS.highlights.get('paper-review-added')].some(r=>last.contains(r.startContainer))}));
                await p.evaluate(({entry,past})=>openTestHistory(entry,past,{entry:{id:'c'.repeat(40)},doc:past}),{entry,past});
                assert(await p.evaluate(()=>!!paneBox.children[1].querySelector('.historyPageDiff')._finishHistoryLoading));
                await p.waitForFunction(()=>!paneBox.children[1].querySelector('.chapterLoading'),null,{timeout:30000});
                assert(await p.evaluate(()=>paneBox.children[1].querySelectorAll('.viewportDiffPart').length>=100));
                await p.evaluate(()=>{closePane(1);select('demo-start',0);window.discardedPane=paneBox.firstElementChild;select('demo-method',0)});
                await p.waitForTimeout(300);
                assert(await p.evaluate(()=>!window.discardedPane.isConnected&&!window.discardedPane._chapterJobs?.length));
                assert.deepEqual(errors,[]);console.log('PASS: progressive chapter/cards, editing and save, deferred targets, independent panes, Diff, history and cancellation');
            }finally{await context.close()}
            return
        }
        if(process.argv.includes('--formula-style-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{const n=find('demo-start');n.body='Before $abc$ after.\n\n:::equation style-eq\nxyz\n:::\n';reindex();select(n.id,0);});
                    for(const [selector,letters] of [['.inlineMathAtom math-field','abc'],['.part-equation math-field','xyz']]){
                        const field=p.locator('.pane '+selector).first();await field.focus();
                        await field.evaluate(f=>{f.selection={ranges:[[0,f.lastOffset]],direction:'forward'}});
                        const button=p.locator('.mathPalette').getByRole('button',{name:'切换正体/斜体',exact:true});
                        const toggle=()=>mobile?button.tap():p.keyboard.press(letters==='abc'?'Control+i':'Meta+i');
                        await toggle();
                        assert.equal(await field.evaluate(f=>f.queryStyle({variantStyle:'up'})),'all');
                        assert.match(await field.evaluate(f=>f.value),/\\mathrm\{/);
                        assert.equal(await field.evaluate(f=>f.dataset.tex),await field.evaluate(f=>f.value));
                        assert((await p.evaluate(()=>find('demo-start').body)).includes(await field.evaluate(f=>f.value)));
                        assert.equal(await field.evaluate(f=>f.selectionIsCollapsed),false);
                        await toggle();
                        assert.equal(await field.evaluate(f=>f.queryStyle({variantStyle:'italic'})),'all');
                        assert.equal(await field.evaluate(f=>f.dataset.tex),await field.evaluate(f=>f.value));
                        assert((await p.evaluate(()=>find('demo-start').body)).includes(await field.evaluate(f=>f.value)));
                        assert.equal(await field.evaluate(f=>f.getValue(f.selection,'latex').replace(/\\(?:mathit|mathnormal)\{|\}/g,'')),letters);
                        await field.evaluate(f=>{f.position=f.lastOffset});
                        await toggle();
                        assert.equal(await field.evaluate(f=>f.queryStyle({variantStyle:'up'})),'all');
                        await p.keyboard.type('q');
                        assert.match(await field.evaluate(f=>f.value),/\\mathrm\{q\}/);
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: formula style toggle, selection and document persistence (desktop/mobile)');return;
        }
        if(process.argv.includes('--formula-selection-only')){
            const {p,context,errors}=await fixture(browser,false);
            try{
                const original='Before x^2+y^2 after.\n\nz=1\n\nExisting $a+b$ here.\n\nNote [[embed:demo-note]]';
                const noteOriginal='Note a^2+b^2 end.';
                await p.evaluate(({original,noteOriginal})=>{find('demo-start').body=original;find('demo-note').body=noteOriginal;reindex();select('demo-start',0);},{original,noteOriginal});
                const doc=p.locator('.pane .visualDocument').first(),areas=doc.locator('.part-text .richText');
                const selectText=async(area,text)=>area.evaluate((a,text)=>{
                    a.focus();const w=document.createTreeWalker(a,NodeFilter.SHOW_TEXT);let n;
                    while((n=w.nextNode()))if(n.data.includes(text)){const i=n.data.indexOf(text),r=document.createRange();r.setStart(n,i);r.setEnd(n,i+text.length);getSelection().removeAllRanges();getSelection().addRange(r);return}throw Error('Missing selection '+text)
                },text);
                const key=()=>p.keyboard.press('Alt+Equal');
                const body=()=>p.evaluate(()=>find('demo-start').body.trim());
                const setBody=value=>p.evaluate(value=>{find('demo-start').body=value;reindex();select('demo-start',0)},value);
                await setBody('Before 123%+5% after.');
                await selectText(areas.first(),'123%+5%');await key();
                const converted=areas.first().locator('math-field');
                assert.equal(await converted.evaluate(f=>f.dataset.tex),'123\\%+5\\%');
                await p.waitForFunction(()=>document.activeElement?.matches('.pane .inlineMathAtom math-field'));
                await p.keyboard.press('4');
                await p.waitForFunction(()=>find('demo-start').body.includes('123\\%+5\\%4'));
                assert.equal(await converted.evaluate(f=>f.shadowRoot.querySelector('.ML__base').textContent.match(/%/g)?.length),2);
                await setBody('Before 1~2 after.');
                await selectText(areas.first(),'1~2');await key();
                await p.waitForFunction(()=>document.activeElement?.matches('.pane .inlineMathAtom math-field'));
                assert.equal(await body(),'Before $1\\sim2$ after.');
                await p.keyboard.press('3');
                await p.waitForFunction(()=>document.querySelector('.pane .inlineMathAtom math-field').shadowRoot.querySelector('.ML__base').textContent.includes('∼23'));
                await p.waitForFunction(()=>/1\\sim\s*23/.test(find('demo-start').body));
                await setBody('Before 123% after.');
                await selectText(areas.first(),'123%');await key();
                assert.equal(await body(),'Before $123\\%$ after.');
                await p.keyboard.press('Control+Z');assert.equal(await body(),'Before 123% after.');
                for(const [input,expected] of [
                    ['a~b','$a\\sim b$'],['1～2','$1\\sim2$'],['1〜2','$1\\sim2$'],
                    ['\\sim x','$\\sim x$'],['$a~b$','$a~b$'],
                    ['A&B#3','$A\\&B\\#3$'],['$5','\\(\\$5\\)'],
                    ['x_1^2+50\\%','$x_1^2+50\\%$'],
                    ['\\begin{matrix}a&b\\end{matrix}','$\\begin{matrix}a&b\\end{matrix}$']
                ]){
                    await setBody('Before placeholder after.');
                    await areas.first().evaluate((a,t)=>a.querySelector('p').textContent='Before '+t+' after.',input);
                    await selectText(areas.first(),input);await key();
                    assert.equal(await body(),'Before '+expected+' after.')
                }
                await setBody(original);
                await selectText(areas.first(),'x^2+y^2');await key();
                const inline=areas.first().locator('math-field');assert.equal(await inline.count(),1);assert.equal(await inline.evaluate(f=>f.dataset.tex),'x^2+y^2');
                await p.waitForFunction(()=>document.activeElement?.matches('.pane .inlineMathAtom math-field'));
                assert.match(await body(),/^Before \$x\^2\+y\^2\$ after\./);
                await p.keyboard.press('Control+Z');assert.equal(await body(),original);
                await p.keyboard.press('Control+Y');assert.match(await body(),/^Before \$x\^2\+y\^2\$ after\./);
                await selectText(areas.nth(1),'z=1');await key();
                const display=doc.locator('.part-equation math-field');assert.equal(await display.count(),1);assert.equal(await display.evaluate(f=>f.dataset.tex),'z=1');await p.waitForFunction(()=>document.activeElement?.matches('.pane .part-equation math-field'));
                await p.keyboard.press('Control+Z');assert.equal(await display.count(),0);assert.match(await body(),/\n\nz=1\n\n/);
                const existing=areas.nth(2);await existing.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a);getSelection().removeAllRanges();getSelection().addRange(r)});
                const before=await body();await key();assert.equal(await body(),before);
                await existing.locator('math-field').focus();await key();assert.equal(await existing.locator('math-field').count(),1);assert.equal(await body(),before);
                await p.evaluate(()=>{const n=find('demo-note');openAnnotationNote(n,document.querySelector('.inlineAnnotation'),{clientX:200,clientY:200})});
                const note=p.locator('#dialogBody .richText').first();await note.waitFor();await selectText(note,'a^2+b^2');await key();
                assert.equal(await note.locator('math-field').evaluate(f=>f.dataset.tex),'a^2+b^2');await p.waitForFunction(()=>document.activeElement?.matches('#dialogBody math-field'));
                await p.keyboard.press('Control+Z');assert.equal(await note.locator('math-field').count(),0);assert.equal((await note.innerText()).trim(),noteOriginal);
                await p.evaluate(()=>closeWorkbenchDialog());
                await p.evaluate(()=>{
                    const n=find('demo-start');n.body='Before x^2+y^2 after.\n\nz=1';reindex();select(n.id,0);
                    const past=structuredClone(db);past.thesis.find(x=>x.id===n.id).body='Before x^2+old+y^2 after.\n\nz=0';
                    openLiveDiff({id:'a'.repeat(40),time:'2026-11-30T12:00:00Z',message:'Before'},past);
                });
                await areas.first().locator('.reviewInlineGhost').waitFor();
                // Select across the read-only deleted projection; only current text becomes math.
                await areas.first().evaluate(a=>{
                    a.focus();const w=document.createTreeWalker(a,NodeFilter.SHOW_TEXT),nodes=[];let n;
                    while((n=w.nextNode()))nodes.push(n);
                    const first=nodes.find(n=>n.data.includes('x^2+')),last=nodes.find(n=>n.data.includes('y^2'));
                    const r=document.createRange();r.setStart(first,first.data.indexOf('x^2+'));r.setEnd(last,last.data.indexOf('y^2')+3);getSelection().removeAllRanges();getSelection().addRange(r)
                });
                await key();await p.waitForFunction(()=>document.activeElement?.matches('.pane .inlineMathAtom math-field'));
                assert.equal(await inline.evaluate(f=>f.dataset.tex),'x^2+y^2');assert.match(await body(),/^Before \$x\^2\+y\^2\$ after\./);
                await p.evaluate(()=>setReviewMode('additions'));await selectText(areas.nth(1),'z=1');await key();
                await p.waitForFunction(()=>document.activeElement?.matches('.pane .part-equation math-field'));assert.equal(await display.evaluate(f=>f.dataset.tex),'z=1');
                await p.keyboard.press('Control+Z');assert.equal(await display.count(),0);
                await p.evaluate(()=>setReviewMode('normal'));
                await selectText(areas.nth(1),'z=1');await p.keyboard.press('ArrowRight');await key();
                assert.equal(await areas.nth(1).locator('math-field').evaluate(f=>f.dataset.tex),'\\square');
                assert.deepEqual(errors,[]);
            }finally{await context.close()}
            console.log('PASS: selected text to inline/display formula, focus, undo/redo, object protection, annotation, Diff/additions and empty insertion');return;
        }
        if(process.argv.includes('--numbered-search-only')){
            const {p,context,errors}=await fixture(browser,false);
            try{
                await p.evaluate(()=>{
                    const n=find('demo-start');
                    n.body=Array.from({length:25},(_,i)=>':::figure search-fig-'+i+'\nEarlier figure\n:::\n\n').join('')+n.body;
                    reindex();renderNav();renderPanes();
                });
                const input=p.locator('#search'),result=id=>p.locator('#nav [data-search-object="'+id+'"]');
                const empty=p.locator('#nav [role="status"]');
                async function checkEmptySearch(){
                    await input.fill('不存在的检索词');
                    assert.equal(await empty.innerText(),'未找到匹配内容');
                    await p.locator('#clearSearch').click();
                    assert.equal(await empty.count(),0);
                }
                await checkEmptySearch();
                await input.fill('图 1-26');assert.equal(await result('demo-fig').count(),1);assert.equal(await result('demo-subfig').count(),0);
                await input.fill('1.26');assert.equal(await result('demo-fig').count(),1);assert.equal(await result('demo-subfig').count(),0);
                assert.match(await result('demo-fig').innerText(),/1\.26/);
                await input.fill('\u56fe1.26');await result('demo-fig').click();await p.locator('.pane [data-object="demo-fig"].highlight').waitFor();
                await input.fill('1.26a');await result('demo-subfig').click();await p.locator('.pane [data-object="demo-subfig"].highlight').waitFor();
                await input.fill('\u8868 1.1');await result('demo-table').click();await p.locator('.pane [data-object="demo-table"].highlight').waitFor();
                await input.fill('\u516c\u5f0f1.1');await result('demo-eq').click();await p.locator('.pane [data-object="demo-eq"].highlight').waitFor();
                await p.evaluate(()=>{
                    const n=find('demo-method'),model=newTableData(1,1);
                    model.cols[0].width=12.5;model.cells[0].text='Measured $2.5$ MPa';model.note='Unique table note';
                    n.body+='\n\n沸腾'+'远'.repeat(120)+'气泡在壁面附近发生沸腾。\n\n:::table search-private-table\n'+tableSource('Unique table caption',model)+'\n:::\n\n:::figure search-private-figure\nUnique figure caption\n\n'+figureImageMarkup('hidden filename','/assets/demo.png','wb-width:25 wb-caption:'+encodeURIComponent('Unique subcaption'),'search-private-image')+'\n:::';
                    reindex();renderNav();renderPanes();
                });
                const method=p.locator('#nav [data-node-id="demo-method"]');
                assert.equal(await p.evaluate(()=>searchBodyText('Measured $2.5$ MPa, uncertainty $6.3\\%$.')),'Measured 2.5 MPa, uncertainty 6.3%.');
                await input.fill('沸腾　 气泡');
                assert.match(await method.locator('.searchhit').innerText(),/气泡在壁面附近发生沸腾/);
                await method.click();
                assert.deepEqual(await p.evaluate(()=>[...CSS.highlights.get('paper-search-hit')].map(r=>r.toString())),['气泡','沸腾']);
                assert.equal(await p.evaluate(()=>searchWindow('沸腾'+'远'.repeat(97)+'气泡','沸腾 气泡')),null);
                await input.fill('气泡 缺失词');assert.equal(await method.count(),0);
                assert.equal(await empty.innerText(),'未找到匹配内容');
                for(const term of ['wb-table','valign','12.5','search-private-table','wb-width','search-private-image','hidden filename']){
                    await input.fill(term);assert.equal(await method.count(),0,term);
                }
                for(const term of ['Measured 2.5 MPa','Unique table note','Unique table caption','Unique figure caption','Unique subcaption']){
                    await input.fill(term);assert.equal(await method.count(),1,term);
                    assert.equal(await empty.count(),0);
                    const excerpt=await method.locator('.searchhit').innerText();assert.ok(excerpt.includes(term),excerpt);assert.ok(!excerpt.includes('wb-table:'),excerpt);
                }
                await input.fill('cross-references');assert.equal(await p.locator('#nav [data-node-id="demo-method"]').count(),1);
                await p.evaluate(()=>{
                    const n=find('demo-method');
                    n.body=Array.from({length:30},(_,i)=>'Unrelated paragraph '+i+'.').join('\n\n')+'\n\n'+n.body+'\n\n'+Array.from({length:30},(_,i)=>'Following paragraph '+i+'.').join('\n\n');
                    reindex();renderNav();renderPanes();
                });
                await p.locator('#nav [data-node-id="demo-method"]').click();
                const hit=await p.evaluate(()=>{
                    const h=CSS.highlights.get('paper-search-hit'),range=[...h][0],r=range.getClientRects()[0],pane=document.querySelector('.activepane'),v=pane.getBoundingClientRect(),toolbar=pane.querySelector('.toolbar').offsetHeight;
                    return {text:range.toString(),offset:Math.abs(r.top+r.height/2-v.top-(toolbar+pane.clientHeight)/2)};
                });
                assert.equal(hit.text,'cross-references');assert.ok(hit.offset<8,JSON.stringify(hit));
                await p.waitForFunction(()=>!CSS.highlights.has('paper-search-hit'),null,{timeout:4000});
                await p.locator('#nav [data-node-id="demo-method"]').click();
                await p.locator('#clearSearch').click();
                assert.equal(await input.inputValue(),'');assert.equal(await p.locator('#clearSearch').isVisible(),false);
                assert.equal(await p.evaluate(()=>CSS.highlights.has('paper-search-hit')),false);
                await input.fill('1.26');await p.evaluate(()=>{const n=find('demo-start');n.body=n.body.replace(':::figure search-fig-0\nEarlier figure\n:::\n\n','');change()});
                assert.equal(await result('demo-fig').count(),0);await input.fill('\u56fe1.25');assert.equal(await result('demo-fig').count(),1);
                await p.evaluate(()=>{
                    const past=structuredClone(db);
                    openTestHistory({id:'a'.repeat(40),time:'2026-12-01T10:00:00Z',message:'Search fixture'},past,{entry:null,doc:{thesis:[],blocks:[]}});
                });
                await checkEmptySearch();
                await input.fill('沸腾 气泡');assert.equal(await method.count(),1);
                await input.fill('valign');assert.equal(await method.count(),0);
                await input.fill('Measured 2.5 MPa');assert.equal(await method.count(),1);assert.match(await method.locator('.searchhit').innerText(),/Measured 2.5 MPa/);
                await input.fill('cross-references');await p.locator('#nav [data-node-id="demo-method"]').click();
                assert.equal(await p.evaluate(()=>[...CSS.highlights.get('paper-search-hit')][0].toString()),'cross-references');
                assert.ok(await p.evaluate(()=>document.querySelector('.historicalPane.activepane').contains([...CSS.highlights.get('paper-search-hit')][0].startContainer)));
                await p.locator('#clearSearch').click();assert.equal(await p.evaluate(()=>CSS.highlights.has('paper-search-hit')),false);
                await p.evaluate(()=>setView('blocks'));
                await checkEmptySearch();
                assert.deepEqual(errors,[]);console.log('PASS: empty results, numbered object search, direct jump, text search and live renumbering');
            }finally{await context.close()}return;
        }
        if(process.argv.includes('--academic-table-scroll-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const m=newTableData(5,6);m.cells.forEach((c,i)=>c.text=i<6?'H'+i:'1');
                        find('demo-start').body=':::table wide-table\n'+tableSource('A caption',m)+'\n:::\n';
                        reindex();select('demo-start');
                    });
                    const card=p.locator('[data-object="wide-table"]'),wrap=card.locator('.academicTableWrap'),table=wrap.locator('table'),hint=card.locator('.academicTableScrollHint');
                    await table.waitFor();
                    const measure=()=>wrap.evaluate(e=>{const f=e.querySelector('.academicTableFrame'),t=f.querySelector('table'),s=getComputedStyle(f);return {visible:e.clientWidth,total:e.scrollWidth,width:t.getBoundingClientRect().width,available:f.clientWidth-parseFloat(s.paddingLeft)-parseFloat(s.paddingRight)}});
                    const verify=async()=>{const g=await measure();assert(Math.abs(g.width-g.available)<1,JSON.stringify(g));assert(g.total<=g.visible+1,JSON.stringify(g));await hint.waitFor({state:'hidden'})};
                    await verify();
                    if(!mobile){await p.setViewportSize({width:700,height:900});await verify();await p.setViewportSize({width:1600,height:900});await verify()}
                    const read=await p.evaluate(()=>{
                        const part=visualParts(find('demo-start').body).find(p=>p.id==='wide-table'),host=el('div');host.style.width='400px';document.body.append(host);
                        const m=tableData(part.body);m.width=50;renderAcademicTable(tableSource('Short',m),host,historyMarkdown);
                        const w=host.querySelector('.academicTableRead'),f=w.querySelector('.academicTableFrame'),t=f.querySelector('table'),s=getComputedStyle(f),result={width:t.getBoundingClientRect().width,available:f.clientWidth-parseFloat(s.paddingLeft)-parseFloat(s.paddingRight),total:w.scrollWidth,visible:w.clientWidth};host.remove();return result
                    });
                    assert(Math.abs(read.width-read.available/2)<1,JSON.stringify(read));assert(read.total<=read.visible+1);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: responsive academic table width in edit, view, history and narrow panes');return;
        }
        if(process.argv.includes('--academic-table-only')){
            const {p,context,errors}=await fixture(browser,false);
            try{
                await p.evaluate(()=>{const m=newTableData(3,3);m.cells.forEach((c,i)=>c.text='V'+i);find('demo-start').body=':::table academic-test\n'+tableSource('Caption',m)+'\n:::\n';reindex();select('demo-start')});
                const card=p.locator('.part-table[data-object="academic-test"]'),frame=card.locator('.academicTableFrame'),cells=frame.locator('[data-cell]');
                const model=()=>p.evaluate(()=>tableData(visualParts(find('demo-start').body).find(p=>p.id==='academic-test').body));
                const tools=card.locator('.academicTableTools'),table=card.locator('.academicTable');
                assert.equal(await tools.isVisible(),false);assert.equal(await frame.locator('.tableColHandles').isVisible(),false);assert.equal(await card.locator('.tableNoteEmpty').isVisible(),false);
                const initialBox=await table.boundingBox(),initial=await model();
                await cells.first().click();assert.equal(await tools.isVisible(),true);assert.equal(await frame.locator('.tableColHandles').isVisible(),true);assert.equal(await card.locator('.tableNoteEmpty').isVisible(),true);assert(Math.abs((await table.boundingBox()).width-initialBox.width)<1);
                const dragBoundary=async(axis,index,delta)=>{const h=frame.locator(`.tableCellResize[data-axis="${axis}"][data-index="${index}"]`).first();await h.scrollIntoViewIfNeeded();const box=await h.boundingBox(),x=box.x+box.width/2,y=box.y+box.height/2;await p.mouse.move(x,y);await p.mouse.down();await p.mouse.move(x+(axis==='c'?delta:0),y+(axis==='r'?delta:0),{steps:6});await p.mouse.up()};
                const pxPerPercent=initialBox.width/initial.width;
                const physical=m=>m.cols.map(c=>pxPerPercent*m.width*c.width/m.cols.reduce((s,c)=>s+c.width,0));
                const near=(a,b)=>assert(Math.abs(a-b)<1,`${a} != ${b}`);
                const actual=()=>table.locator('tr').first().locator('[data-cell]').evaluateAll(cs=>cs.map(c=>c.getBoundingClientRect().width));
                const original=physical(initial);
                await dragBoundary('c',0,30);assert.deepEqual(await model(),initial);
                await dragBoundary('c',0,-40);let sized=await model();assert(sized.width<initial.width);assert(physical(sized)[0]<original[0]);near(physical(sized)[1],original[1]);near(physical(sized)[2],original[2]);
                near((await table.boundingBox()).width,pxPerPercent*sized.width);(await actual()).forEach((w,i)=>near(w,physical(sized)[i]));
                const slider=card.getByLabel('表格总宽度');near(Number(await slider.inputValue()),sized.width);
                assert.equal(await card.locator('.tableWidthControl .small').last().textContent(),Number(sized.width.toFixed(1))+'%');
                const shrunk=sized;await dragBoundary('c',0,15);sized=await model();assert(sized.width>shrunk.width);near(physical(sized)[1],original[1]);near(physical(sized)[2],original[2]);
                const beforeLast=physical(sized);await dragBoundary('c',2,-30);sized=await model();assert(physical(sized)[2]<beforeLast[2]);near(physical(sized)[0],beforeLast[0]);near(physical(sized)[1],beforeLast[1]);
                const ratios=sized.cols.map(c=>c.width);await slider.focus();await p.keyboard.press('End');sized=await model();assert.equal(sized.width,100);assert.deepEqual(sized.cols.map(c=>c.width),ratios);(await actual()).forEach((w,i)=>near(w,physical(sized)[i]));
                await slider.focus();await p.keyboard.press('Home');sized=await model();assert.equal(sized.width,10);assert.deepEqual(sized.cols.map(c=>c.width),ratios);
                await dragBoundary('c',0,-30);assert.deepEqual(await model(),sized);
                await slider.focus();await p.keyboard.press('End');
                await dragBoundary('r',0,22);sized=await model();assert(sized.rows[0].height>0);
                await card.locator('.partLabel').click();assert.equal(await tools.isVisible(),true);
                await cells.first().click();await cells.nth(1).click({modifiers:['Shift']});assert.equal(await frame.locator('.tableCellSelected').count(),2);
                await card.getByRole('button',{name:'合并',exact:true}).click();assert.equal(await cells.count(),8);let m=await model();assert.equal(m.cells[0].cs,2);assert.equal(m.cells[0].text,'V0\n\nV1');
                await card.getByRole('button',{name:'拆分',exact:true}).click();assert.equal(await cells.count(),9);m=await model();assert.equal(m.cells[0].text,'V0\n\nV1');
                const sig=await p.evaluate(()=>tableContentSignature(visualParts(find('demo-start').body)[0]));
                await card.getByLabel('表格样式',{exact:true}).click();await menu(p,'全边框').waitFor({state:'visible'});assert.equal(await tools.isVisible(),true);await menu(p,'全边框').click();assert.equal((await model()).style,'grid');assert.equal(await p.evaluate(()=>tableContentSignature(visualParts(find('demo-start').body)[0])),sig);
                await card.getByLabel('边框线宽',{exact:true}).click();await menu(p,'1.5 pt').click();await card.getByLabel('边框位置',{exact:true}).click();await menu(p,'上边框').click();assert.equal((await model()).cells[0].edges.top,1.5);
                await cells.nth(3).dblclick();await p.keyboard.press('End');await p.keyboard.type('z');assert((await model()).cells.some(c=>c.text==='V3z'));
                await p.keyboard.press('Tab');assert.equal(await p.evaluate(()=>document.activeElement.closest('[data-cell]')?.dataset.cell),(await model()).cells.find(c=>c.r===1&&c.c===1).id);
                await p.keyboard.press('Escape');await cells.nth(4).click();await frame.evaluate(f=>{const d=new DataTransfer();d.setData('text/plain','X\tY\nZ\tW');f.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}))});m=await model();assert.equal(m.cells.find(c=>c.r===1&&c.c===1).text,'X',JSON.stringify({cells:m.cells.map(c=>[c.r,c.c,c.text]),errors}));assert.equal(m.cells.find(c=>c.r===2&&c.c===2).text,'W');
                const diff=await p.evaluate(()=>{const a=newTableData(2,2);a.cells[0].text='Old value';a.cells[1].text='Unchanged';const b=structuredClone(a);b.cells[0].text='New value';b.width=75;const raw=m=>':::table diff-tab\n'+tableSource('Title',m)+'\n:::';const host=el('div');historyDiffBody(raw(a),raw(b),host);const cell=host.querySelector('[data-cell="'+a.cells[0].id+'"]');return {tables:host.querySelectorAll('table').length,red:cell.querySelectorAll('.historyRemoved').length,green:cell.querySelectorAll('.historyAdded').length,unrelated:host.querySelector('[data-cell="'+a.cells[1].id+'"]').querySelectorAll('.historyRemoved,.historyAdded').length}});assert.equal(diff.tables,1);assert(diff.red&&diff.green);assert.equal(diff.unrelated,0);
                await card.getByRole('button',{name:'行列操作',exact:true}).click();await menu(p,'在下方插入行').click();assert.equal((await model()).rows.length,4);
                await contextAt(p,card.locator('.partLabel'));await menu(p,'插入表格').click();await p.getByRole('button',{name:'2 行 3 列',exact:true}).click();assert.equal(await p.locator('.part-table .academicTable').count(),2);
                const second=p.locator('.part-table').last();await cells.first().click();assert.equal(await tools.isVisible(),true);await second.locator('.academicTable td,.academicTable th').first().click();assert.equal(await tools.isVisible(),false);assert.equal(await second.locator('.academicTableTools').isVisible(),true);assert.equal(await frame.locator('.tableCellSelected').count(),0);
                await p.locator('.editableTitle').first().click();assert.equal(await second.locator('.academicTableTools').isVisible(),false);
                assert.deepEqual(errors,[]);console.log('PASS: academic table selection, contextual tools, boundary resizing, menus, merge/split, native editing');
            }finally{await context.close()}
            const mobileFixture=await fixture(browser,true),mp=mobileFixture.p;
            try{
                await mp.evaluate(()=>{const m=newTableData(2,2);m.cells[0].text='First';find('demo-start').body=':::table academic-touch\n'+tableSource('Caption',m)+'\n:::\n\nOutside table';reindex();select('demo-start');});
                const mc=mp.locator('[data-object="academic-touch"]'),mt=mc.locator('.academicTableTools');assert.equal(await mt.isVisible(),false);
                await mc.locator('[data-cell]').first().tap();assert.equal(await mt.isVisible(),true);
                await mc.getByLabel('表格样式',{exact:true}).tap();await menu(mp,'全边框').waitFor({state:'visible'});await menu(mp,'全边框').tap();assert.equal(await mp.evaluate(()=>tableData(visualParts(find('demo-start').body)[0].body).style),'grid');
                await mc.getByLabel('表格样式',{exact:true}).tap();await menu(mp,'三线表').tap();assert.equal(await mp.evaluate(()=>tableData(visualParts(find('demo-start').body)[0].body).style),'three');
                await mp.locator('.part-text .richText').first().tap();assert.equal(await mt.isVisible(),false);assert.deepEqual(mobileFixture.errors,[]);console.log('PASS: touch table selection and repeated menus');
            }finally{await mobileFixture.context.close()}return;
        }
        if(process.argv.includes('--literal-slashes-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const samples=['// start','middle // end','end //',String.raw`\\ start`,String.raw`middle \\ end`,String.raw`end \\`,String.raw`\\server\share`,String.raw`\\(x\\)`,String.raw`\\[x\\]`,String.raw`\\\\`];
                    await p.evaluate(samples=>{
                        find('demo-note').body=samples.join('\n\n');
                        reindex();select('demo-note');
                    },samples);
                    const areas=p.locator('.pane .richText');
                    assert.deepEqual((await areas.allTextContents()).map(s=>s.trim()),samples);
                    await areas.first().evaluate(e=>{
                        e.querySelector('p').append(String.fromCharCode(92,92)+' // typed');
                        e.dispatchEvent(new Event('input',{bubbles:true}));
                    });
                    samples[0]+=String.fromCharCode(92,92)+' // typed';
                    assert.equal(await p.evaluate(()=>find('demo-note').body.trimEnd()),samples.join('\n\n'));
                    await p.evaluate(()=>{select('demo-start');select('demo-note')});
                    assert.deepEqual((await areas.allTextContents()).map(s=>s.trim()),samples);
                    const checks=await p.evaluate(samples=>samples.map(s=>{
                        const editor=visualRich(s,()=>{}),preview=el('div'),history=el('div');
                        markdown(s,preview);historyMarkdown(s,history);
                        return [editor.textContent.trim(),richMarkdown(editor),preview.textContent.trim(),history.textContent.trim()];
                    }),samples);
                    assert.deepEqual(checks,samples.map(s=>[s,s,s,s]));
                    const mathCheck=await p.evaluate(()=>{
                        const s=String.raw`\(\frac{a}{b}\)`,editor=visualRich(s,()=>{}),preview=el('div'),history=el('div');
                        markdown(s,preview);historyMarkdown(s,history);
                        return [editor.querySelector('math-field')?.dataset.tex,!!preview.querySelector('.katex'),!!history.querySelector('.historicalMath .katex')];
                    });
                    assert.deepEqual(mathCheck,[String.raw`\frac{a}{b}`,true,true]);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: literal slash runs survive annotation editing, redraw and all Markdown views on desktop/mobile');return
        }
        if(process.argv.includes('--note-diff-navigation-only')){
            for(const mobile of [false,true]){
                const past=structuredClone(data.state),now=structuredClone(data.state),note=now.blocks[0];
                for(const state of [past,now]){
                    const n=state.blocks[0];delete n.objectBindings;delete n.freePlacements;n.annotation={owner:state.thesis[0].id};
                    state.thesis[0].body=(state===past?'Old alpha.':'New alpha.')+'\n\nUnchanged middle. [[embed:'+note.id+']]\n\n'+(state===past?'Old omega.':'New omega.');
                    n.body=state===past?'Old note.':'New note.';
                }
                const entry={id:'a'.repeat(40),time:'2026-12-01T01:00:00Z',message:'Before',source:'editor'};
                const shared={workspace:{...data.state.workspace,history:true},state:now,reading:{},recent:[],reviewTest:true,history:[entry],versions:{[entry.id]:past}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    await p.evaluate(async e=>{select('demo-start',0);openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id));},entry);
                    const pane=p.locator('#panes > .pane').first(),marker=pane.locator('.inlineAnnotation').first();
                    const chosen=()=>p.evaluate(()=>currentReviewUnits().find(u=>u.key===reviewSelected)?.newParts?.[0]?.raw);
                    const caret=()=>pane.locator('.richText').filter({hasText:'Unchanged middle.'}).first().evaluate(e=>{
                        e.scrollIntoView({block:'center'});e.focus({preventScroll:true});
                        const r=document.createRange();r.selectNodeContents(e.querySelector('p')||e);r.collapse(true);
                        getSelection().removeAllRanges();getSelection().addRange(r);document.dispatchEvent(new Event('selectionchange'));
                    });
                    for(const mode of ['diff','additions']){
                        await p.evaluate(m=>setPaneReviewMode(0,m),mode);
                        await caret();await marker.click();await p.locator('#dialog[open] .richText').first().click();
                        await p.evaluate(()=>closeWorkbenchDialog());await p.keyboard.press('PageDown');assert.equal(await chosen(),'New omega.');
                        await caret();await marker.click();
                        await pane.locator('[data-review-action="prev"]').click();assert.equal(await chosen(),'New alpha.');
                        assert.equal(await p.locator('#dialog[open]').count(),0);
                        await caret();await p.evaluate(()=>{setView('blocks');openAnnotationFromList(db.blocks[0].id);setView('thesis')});
                        await p.keyboard.press('PageDown');assert.equal(await chosen(),'New omega.');
                        await caret();await p.evaluate(()=>{setView('blocks');openAnnotationFromList(db.blocks[0].id);setView('thesis')});
                        await pane.locator('[data-review-action="prev"]').click();assert.equal(await chosen(),'New alpha.');
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: caret-relative Diff navigation after closing notes and returning from annotation overview (desktop/mobile)');return
        }
        if(process.argv.includes('--review-navigation-only')){
            for(const mobile of [false,true]){
                const id='a'.repeat(40),past=structuredClone(data.state),now=structuredClone(data.state);
                past.thesis[0].body='Old alpha.\n\nUnchanged middle.\n\nOld omega.';
                now.thesis[0].body='New alpha.\n\nUnchanged middle.\n\nNew omega.';
                past.thesis[1].body='Old child first.\n\nChild middle.\n\nOld child last.\n\nUnchanged ending.';
                now.thesis[1].body='New child first.\n\nChild middle.\n\nNew child last.\n\nUnchanged ending.';
                const entry={id,time:'2026-12-01T01:00:00Z',message:'Before',source:'editor'};
                const shared={workspace:{...data.state.workspace,history:true},state:now,reading:{},recent:[],reviewTest:true,history:[entry],versions:{[id]:past}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    const pane=i=>p.locator('#panes > .pane').nth(i);
                    const toggle=i=>pane(i).locator('[data-review-toggle]');
                    const action=(i,a)=>pane(i).locator('[data-review-action="'+a+'"]');
                    const chosen=()=>p.evaluate(()=>currentReviewUnits().find(u=>u.key===reviewSelected)?.newParts?.[0]?.raw);
                    const assertSingle=async()=>{
                        assert.equal(await p.locator('#panes .reviewSelected').count(),1);
                        assert.equal(await p.locator('#panes .networkJumpHighlight').count(),0)
                    };
                    await p.evaluate(async e=>{select('demo-start',0);openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id));},entry);
                    assert.equal(await toggle(0).getAttribute('title'),'对照版本：aaaaaaaa · 当前 Diff · 切换为增量');
                    await action(0,'next').click();assert.equal(await chosen(),'New alpha.');await assertSingle();
                    await action(0,'next').click();assert.equal(await chosen(),'New omega.');await assertSingle();
                    await action(0,'prev').click();assert.equal(await chosen(),'New alpha.');await assertSingle();
                    await action(0,'prev').click();assert.equal(await chosen(),'New child last.');await assertSingle();
                    await action(0,'next').click();assert.equal(await chosen(),'New alpha.');await assertSingle();
                    // A manual chapter jump must discard the previous stop.
                    await p.evaluate(()=>select('demo-method',0));
                    await action(0,'next').click();assert.equal(await chosen(),'New child first.');await assertSingle();
                    await action(0,'next').click();assert.equal(await chosen(),'New child last.');
                    await p.evaluate(()=>select('demo-start',0));
                    await action(0,'next').click();assert.equal(await chosen(),'New alpha.');
                    // An actual caret in unchanged prose is between the two
                    // differences, even after jumping to another chapter.
                    async function caret(i,text){
                        await pane(i).locator('.richText').filter({hasText:text}).first().evaluate(e=>{
                            e.scrollIntoView({block:'center'});e.focus({preventScroll:true});
                            const r=document.createRange();r.selectNodeContents(e.querySelector('p')||e);r.collapse(true);
                            getSelection().removeAllRanges();getSelection().addRange(r);
                            document.dispatchEvent(new Event('selectionchange'));
                        })
                    }
                    await caret(0,'Unchanged middle.');await action(0,'next').click();assert.equal(await chosen(),'New omega.');
                    await caret(0,'Unchanged middle.');await action(0,'prev').click();assert.equal(await chosen(),'New alpha.');await assertSingle();
                    await p.evaluate(()=>select('demo-method',0));
                    await caret(0,'Unchanged ending.');await action(0,'next').click();assert.equal(await chosen(),'New alpha.');await assertSingle();
                    assert.equal(await action(0,'prev').getAttribute('aria-keyshortcuts'),'PageUp');
                    assert.equal(await action(0,'next').getAttribute('aria-keyshortcuts'),'PageDown');
                    await caret(0,'Unchanged middle.');await p.keyboard.press('PageDown');assert.equal(await chosen(),'New omega.');await assertSingle();
                    await p.keyboard.press('PageUp');assert.equal(await chosen(),'New alpha.');await assertSingle();
                    await headerControl(p,'shortcutSettings');
                    const nextKey=p.getByRole('textbox',{name:'下一处快捷键',exact:true});
                    assert.equal(await nextKey.inputValue(),'Page Down');
                    await nextKey.press('Control+Alt+J');
                    await p.locator('#dialog').getByRole('button',{name:'保存',exact:true}).click();
                    await p.waitForFunction(()=>!dialog.open&&toolShortcuts['下一处'].key==='j');
                    await caret(0,'Unchanged middle.');await p.keyboard.press('Control+Alt+J');assert.equal(await chosen(),'New omega.');
                    assert.equal(await toggle(0).textContent(),'Diff');
                    await toggle(0).click();
                    assert.equal(await toggle(0).textContent(),'增量');
                    assert.equal(await p.evaluate(()=>reviewPaneMode(0)),'additions');
                    await p.evaluate(()=>select('demo-start',0));
                    await action(0,'next').click();assert.equal(await chosen(),'New alpha.');
                    await action(0,'prev').click();assert.equal(await chosen(),'New child last.');
                    await action(0,'next').click();assert.equal(await chosen(),'New alpha.');
                    await toggle(0).click();
                    assert.equal(await toggle(0).textContent(),'Diff');
                    await action(0,'exit').click();
                    assert.equal(await p.evaluate(()=>liveDiff),null);
                    assert.equal(await p.evaluate(()=>{
                        const event=new KeyboardEvent('keydown',{key:'j',ctrlKey:true,altKey:true,cancelable:true,bubbles:true});
                        document.body.dispatchEvent(event);return event.defaultPrevented
                    }),false);
                    await p.evaluate(async e=>openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id)),entry);
                    await p.evaluate(()=>$('dual').click());
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['diff','normal']);
                    assert.equal(await pane(1).locator('.reviewGhost').count(),0);
                    assert.equal(await pane(1).locator('.reviewModes button').count(),1);
                    assert.equal(await toggle(1).textContent(),'Diff');
                    assert.equal(await action(1,'exit').isVisible(),false);
                    await toggle(1).click();
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['diff','diff']);
                    await toggle(1).click();
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['diff','additions']);
                    await action(1,'exit').click();
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['diff','normal']);
                    await p.evaluate(()=>setReviewMode('review',1));
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['diff','review']);
                    await p.evaluate(()=>select('demo-start',1));
                    await action(1,'next').click();assert.equal(await chosen(),'New alpha.');
                    await action(1,'accept').click();
                    assert.equal(await p.evaluate(()=>currentReviewUnits(1).length),3);
                    assert.equal(await p.evaluate(()=>currentReviewUnits(0).length),4);
                    await action(1,'exit').click();
                    assert.equal(await pane(1).locator('.reviewGhost').count(),0);
                    assert(await pane(0).locator('.reviewGhost').count()>0);
                    await p.evaluate(()=>setReviewMode('review',0));
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['review','normal']);
                    await p.evaluate(()=>activateReviewPane(1));await toggle(1).click();
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['review','diff']);
                    assert.equal(await p.evaluate(()=>currentReviewUnits(0).length),3);
                    assert.equal(await p.evaluate(()=>currentReviewUnits(1).length),4);
                    await p.waitForFunction(()=>!reviewWritePending&&!reviewWriteFlight);
                    await p.evaluate(async()=>{rememberPosition();await flushReading()});
                    await p.reload();await p.waitForFunction(()=>readingReady&&liveDiff&&panes.length===2);
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['review','diff']);
                    assert.equal(await p.evaluate(()=>currentReviewUnits(0).length),3);
                    assert.equal(await p.evaluate(()=>currentReviewUnits(1).length),4);
                    // The same boundary behavior applies to read-only history comparisons.
                    await p.evaluate(({entry,past,now})=>{
                        openTestHistory({...entry,id:'b'.repeat(40)},now,{entry,doc:past},1);
                        selectHistoricalPage('demo-start',null,1)
                    },{entry,past,now});
                    const historyAction=a=>pane(1).locator('[data-history-review-action="'+a+'"]');
                    const historyChosen=()=>p.evaluate(()=>historyReviewUnits(panes[1].history).find(u=>u.key===panes[1].history.reviewSelected)?.newParts?.[0]?.raw);
                    for(const mode of ['diff','additions']){
                        if(mode==='additions')await pane(1).locator('[data-history-review-toggle]').click();
                        const hint=await pane(1).locator('[data-history-review-toggle]').getAttribute('title');
                        assert.equal(hint,'对照版本：aaaaaaaa · '+(mode==='additions'?'当前增量 · 切换为 Diff':'当前 Diff · 切换为增量'));
                        await p.evaluate(()=>selectHistoricalPage('demo-start',null,1));
                        await historyAction('next').click();assert.equal(await historyChosen(),'New alpha.');
                        await historyAction('prev').click();assert.equal(await historyChosen(),'New child last.');
                        await historyAction('next').click();assert.equal(await historyChosen(),'New alpha.');
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: single selection, caret-relative review navigation, independent dual-pane modes and persistence (desktop/mobile)');return
        }
        if(process.argv.includes('--additions-view-only')){
            for(const mobile of [false,true]){
                const past=structuredClone(data.state),now=structuredClone(data.state);
                const note=now.blocks[0],old=past.blocks[0];
                old.body='Old note text';note.body='New note text';
                for(const state of [past,now]){
                    const n=state.blocks[0];delete n.objectBindings;delete n.freePlacements;n.annotation={owner:state.thesis[0].id};
                }
                const anchor=' [[embed:'+note.id+']]';
                past.thesis[0].body='Old text'+anchor+'\n\nKeep paragraph.\n\nDeleted paragraph.';
                now.thesis[0].body='New text'+anchor+'\n\nKeep paragraph.';
                past.blocks.push({...structuredClone(old),id:'block-deleted-example',body:'Deleted note text'});
                const entry={id:'a'.repeat(40),time:'2026-11-30T12:00:00Z',message:'Before',source:'editor'};
                const shared={workspace:{...data.state.workspace,history:true},state:now,reading:{},recent:[],reviewTest:true,history:[entry],versions:{[entry.id]:past}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    await p.evaluate(async e=>{select('demo-start',0);openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id));},entry);
                    const toggle=p.locator('[data-review-toggle]');
                    assert.equal(await toggle.textContent(),'Diff');
                    await toggle.click();
                    assert.equal(await toggle.textContent(),'增量');
                    const left=p.locator('.pane').first();
                    assert.equal(await left.locator('.reviewGhost,.historyRemoved,[data-note-diff="removed"]').count(),0);
                    assert.match(await p.evaluate(()=>[...(CSS.highlights.get('paper-review-added')||[])].map(r=>r.toString()).join('')),/New/);
                    assert(await p.evaluate(()=>currentReviewUnits(0).every(u=>u.side!=='old'&&(u.kind!=='note'||u.now))));
                    const noteMarker=left.locator('.inlineAnnotation[data-note-diff="modified"]').first();
                    await noteMarker.evaluate(chip=>{window.notePointerGeometry=[];for(const type of ['pointerdown','pointerup'])document.addEventListener(type,()=>{const r=chip.getBoundingClientRect(),bar=chip.closest('.pane').querySelector('.toolbar');notePointerGeometry.push([r.x,r.y,bar.getBoundingClientRect().height])},{capture:true,once:true})});
                    await noteMarker.click();
                    const noteDoc=p.locator('#dialogBody .visualDocument');
                    await noteDoc.waitFor();
                    const geometry=await p.evaluate(()=>notePointerGeometry);assert.equal(geometry.length,2);assert(geometry[0].every((v,i)=>Math.abs(v-geometry[1][i])<1),JSON.stringify(geometry));
                    if(mobile){await p.evaluate(()=>closeWorkbenchDialog());await noteMarker.tap();await noteDoc.waitFor()}
                    assert.equal(await noteDoc.locator('.reviewGhost,.historyRemoved').count(),0);
                    assert.equal(await p.locator('#dialogBody .reviewNoteTabs').count(),0);
                    assert.match(await p.evaluate(()=>[...(CSS.highlights.get('paper-review-added')||[])].filter(r=>dialog.contains(r.startContainer)).map(r=>r.toString()).join('')),/New/);
                    const editor=noteDoc.locator('.richText').first();
                    await editor.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
                    await p.keyboard.insertText(' NEW');
                    await p.waitForFunction(()=>[...(CSS.highlights.get('paper-review-added')||[])].filter(r=>dialog.contains(r.startContainer)).map(r=>r.toString()).join('').includes(' NEW'));
                    assert.equal(await noteDoc.locator('.reviewGhost,.historyRemoved').count(),0);
                    await p.evaluate(()=>closeWorkbenchDialog());
                    assert.match(await p.evaluate(id=>find(id).body,note.id),/NEW/);
                    await p.evaluate(()=>$('dual').click());
                    await p.locator('.pane').last().locator('[data-review-toggle]').click();
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['additions','diff']);
                    assert.equal(await left.locator('.reviewGhost,.historyRemoved,[data-note-diff="removed"]').count(),0);
                    assert(await p.locator('.pane').last().locator('.reviewGhost').count()>0);
                    await p.evaluate(async()=>{rememberPosition();await flushReading()});
                    await p.reload();await p.waitForFunction(()=>readingReady&&liveDiff&&panes.length===2);
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['additions','diff']);
                    assert.deepEqual(await p.locator('[data-review-toggle]').allTextContents(),['增量','Diff']);
                    await p.evaluate(()=>activateReviewPane(0));
                    await left.locator('[data-review-action="exit"]').click();
                    assert.deepEqual(await p.evaluate(()=>panes.map((_,i)=>reviewPaneMode(i))),['normal','diff']);
                    await p.evaluate(()=>activateReviewPane(1));
                    await p.locator('.pane').last().locator('[data-review-action="exit"]').click();
                    assert.equal(await p.evaluate(()=>liveDiff),null);
                    assert.equal(await p.locator('[data-review-toggle]').count(),0);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: green-only view, deleted notes, independent panes and persistence (desktop/mobile)');return
        }
        if(process.argv.includes('--mixed-cut-performance-only')){
            for(const mode of ['diff','additions']){
                const past=structuredClone(data.state),now=structuredClone(data.state);
                const paragraphs=Array.from({length:32},(_,i)=>`Paragraph ${i}: NEW $x_${i}$ tail.`);
                const original=paragraphs.join('\n\n')+'\n';
                now.thesis[0].body=original;
                // Exact context anchors distinguish the removed paragraphs from
                // unrelated changed paragraphs whose absolute indices shift.
                past.thesis[0].body=paragraphs.map((s,i)=>i%3===0?s:s.replace('NEW','OLD')).join('\n\n')+'\n';
                for(const doc of [past,now])for(const note of doc.blocks){delete note.freePlacements;delete note.annotation;delete note.textBindings;delete note.objectBindings}
                const entry={id:'a'.repeat(40),time:'2026-12-02T00:00:00Z',message:'Before',source:'editor'};
                const shared={workspace:{...data.state.workspace,history:true},state:now,reading:{},recent:[],reviewTest:true,history:[entry],versions:{[entry.id]:past}};
                const {p,context,errors}=await fixture(browser,false,shared);
                try{
                    await p.evaluate(async ({entry,mode})=>{select('demo-start',0);openLiveDiff(entry,await historySnapshot(currentWorkspace.id,entry.id));setReviewMode(mode);}, {entry,mode});
                    await p.waitForFunction(()=>!paneBox.querySelector('.chapterLoading')&&paneBox.querySelectorAll('.part-text math-field').length>=32);
                    for(const cross of [false,true]){
                        const result=await p.evaluate(async cross=>{
                            const doc=paneBox.querySelector('.visualDocument'),cards=[...doc.querySelectorAll('.part-text')],a=cards[1].querySelector('.richText'),b=cards[cross?2:1].querySelector('.richText');
                            const unchanged=cards[4],formula=unchanged.querySelector('math-field');
                            a.focus({preventScroll:true});const r=document.createRange();
                            if(cross){r.setStart(a.querySelector('p'),0);r.setEnd(b.querySelector('p'),b.querySelector('p').childNodes.length)}
                            else{r.setStart(a.querySelector('p').firstChild,0);r.setEndAfter(a.querySelector('.inlineMathAtom'))}
                            getSelection().removeAllRanges();getSelection().addRange(r);
                            refreshReviewProjection();
                            const h=CSS.highlights.get('paper-review-added'),retained=[...h].find(r=>unchanged.contains(r.startContainer));
                            const units=buildReviewUnits,pair=reviewPairDOM,counts={units:0,pairs:0};
                            buildReviewUnits=(...args)=>{counts.units++;return units(...args)};reviewPairDOM=(...args)=>{counts.pairs++;return pair(...args)};
                            try{
                                const data=new DataTransfer(),t=performance.now();a.dispatchEvent(new ClipboardEvent('cut',{bubbles:true,cancelable:true,clipboardData:data}));
                                const ms=performance.now()-t,syncUnits=counts.units;
                                await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
                                return {ms,syncUnits,counts,clipboard:data.getData('text/plain'),body:find('demo-start').body,retained:CSS.highlights.get('paper-review-added')?.has(retained),sameCard:unchanged.isConnected,sameFormula:formula.isConnected&&unchanged.querySelector('math-field')===formula,navPending:reviewInputNavTimer!==null}
                            }finally{buildReviewUnits=units;reviewPairDOM=pair}
                        },cross);
                        console.log('MIXED CUT '+mode+' cross='+cross+' '+JSON.stringify({...result,body:undefined}));
                        assert.equal(result.clipboard,cross?paragraphs.slice(1,3).join('\n\n'):paragraphs[1].replace(' tail.',''));
                        const expected=paragraphs.slice();if(cross)expected.splice(1,2);else expected[1]=' tail.';
                        assert.equal(result.body,expected.join('\n\n')+'\n');
                        assert(result.sameCard&&result.sameFormula&&result.retained);assert.equal(result.syncUnits,0);assert.equal(result.counts.units,0);assert(result.navPending);assert(result.counts.pairs<=2);
                        await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,original);
                        await p.evaluate(()=>undo(true));await p.waitForFunction(raw=>find('demo-start').body===raw,result.body);
                        await p.evaluate(()=>undo(false));await p.waitForFunction(raw=>find('demo-start').body===raw,original);
                        await p.waitForFunction(()=>!paneBox.querySelector('.chapterLoading'));
                        await p.waitForFunction(()=>reviewProjectionTimer===null);
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: mixed cut only replaces affected cards, preserves MathLive and unchanged highlights, defers global navigation, undo/redo');return;
        }
        if(process.argv.includes('--diff-input-performance-only')){
            for(const mode of ['diff','additions']){
                const past=structuredClone(data.state),now=structuredClone(data.state);
                past.thesis[0].body=Array.from({length:80},(_,i)=>`Paragraph ${i}: before value and unchanged words.`).join('\n\n');
                now.thesis[0].body=past.thesis[0].body.replaceAll('before value','after value');
                const entry={id:'a'.repeat(40),time:'2026-12-02T00:00:00Z',message:'Before',source:'editor'};
                const shared={workspace:{...data.state.workspace,history:true},state:now,reading:{},recent:[],reviewTest:true,history:[entry],versions:{[entry.id]:past}};
                const {p,context,errors}=await fixture(browser,false,shared);
                try{
                    await p.evaluate(async ({entry,mode})=>{select('demo-start',0);openLiveDiff(entry,await historySnapshot(currentWorkspace.id,entry.id));setReviewMode(mode);}, {entry,mode});
                    await p.waitForFunction(()=>!paneBox.querySelector('.chapterLoading'));
                    await p.evaluate(async ()=>{
                        const areas=[...document.querySelectorAll('.pane .visualDocument .part-text .richText')],area=areas[0],other=areas[1];
                        area.focus();const r=document.createRange();r.selectNodeContents(area.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r);
                        const caret=()=>{const s=getSelection(),prefix=document.createRange();prefix.selectNodeContents(area);prefix.setEnd(s.focusNode,s.focusOffset);return {prefix:prefix.toString(),node:s.focusNode.nodeName,offset:s.focusOffset}};
                        const before=caret();refreshReviewProjection();const projected=caret();
                        const frame=()=>new Promise(requestAnimationFrame);await frame();await frame();const settled=caret();
                        window.inputPerfState={};
                        const unaffected=[...CSS.highlights.get('paper-review-added')].find(r=>other.contains(r.startContainer));
                        const ghost=area.querySelector('.reviewInlineGhost');
                        const counts={units:0,pairs:0,lines:0},samples=[];
                        const units=buildReviewUnits,pair=reviewPairDOM,lines=updateViewportLines;
                        buildReviewUnits=(...a)=>{counts.units++;return units(...a)};
                        reviewPairDOM=(...a)=>{counts.pairs++;return pair(...a)};
                        updateViewportLines=(...a)=>{counts.lines++;return lines(...a)};
                        window.inputPerfState.begin=()=>performance.now();
                        window.inputPerfState.sample=async start=>{await frame();await frame();samples.push(performance.now()-start)};
                        window.inputPerfState.result=()=>{try{
                            const h=CSS.highlights.get('paper-review-added');
                            return {before,projected,settled,counts,samples,retained:h.has(unaffected),ghostRetained:!ghost||ghost.isConnected,green:[...h].filter(r=>area.contains(r.startContainer)).map(r=>r.toString()).join(''),text:richMarkdown(area),other:[...h].filter(r=>other.contains(r.startContainer)).map(r=>r.toString()).join('')}
                        }finally{buildReviewUnits=units;reviewPairDOM=pair;updateViewportLines=lines}};
                    });
                    for(const ch of 'XYZABCDE'){
                        const start=await p.evaluate(()=>inputPerfState.begin());
                        await p.keyboard.insertText(ch);
                        await p.evaluate(start=>inputPerfState.sample(start),start);
                    }
                    const actual=await p.evaluate(()=>inputPerfState.result());
                    console.log(mode,JSON.stringify(actual));
                    assert.equal(actual.projected.prefix,actual.before.prefix);assert.equal(actual.settled.prefix,actual.before.prefix);
                    assert(actual.green.includes('XYZABCDE'));assert(actual.text.endsWith('XYZABCDE'));assert(actual.other);assert(actual.ghostRetained);
                    assert.equal(actual.counts.units,0);assert.equal(actual.counts.pairs,8);assert(actual.retained);
                    await p.waitForFunction(()=>reviewProjectionTimer===null);
                    await p.waitForFunction(()=>[...CSS.highlights.get('paper-review-added')].some(r=>r.toString().includes('XYZABCDE')));
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: 80 changed paragraphs, local native typing and stable unrelated highlights in Diff and additions');return;
        }
        if(process.argv.includes('--live-diff-additions-only')){
            for(const mobile of [false,true]){
                const past=structuredClone(data.state),now=structuredClone(data.state);
                past.thesis[0].body=now.thesis[0].body='First paragraph.\n\nSecond paragraph.';
                const entry={id:'a'.repeat(40),time:'2026-11-30T12:00:00Z',message:'Before',source:'editor'};
                const shared={workspace:{...data.state.workspace,history:true},state:now,reading:{},recent:[],reviewTest:true,history:[entry],versions:{[entry.id]:past}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    await p.evaluate(async e=>{select('demo-start',0);openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id));},entry);
                    const area=p.locator('.pane .part-text .richText').first();
                    const paint=()=>p.evaluate(()=>[...(CSS.highlights.get('paper-review-added')||[])].map(r=>r.toString()).join(''));
                    await area.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
                    await p.keyboard.insertText(' NEW');
                    await p.waitForFunction(()=>[...(CSS.highlights.get('paper-review-added')||[])].map(r=>r.toString()).join('')===' NEW',null,{timeout:1000});
                    await p.keyboard.insertText(' TEXT');
                    await p.waitForFunction(()=>[...(CSS.highlights.get('paper-review-added')||[])].map(r=>r.toString()).join('')===' NEW TEXT',null,{timeout:1000});
                    assert(await p.evaluate(()=>reviewProjectionTimer!==null));
                    assert.equal(await area.evaluate(a=>richMarkdown(a)),'First paragraph. NEW TEXT');
                    await p.waitForFunction(()=>reviewProjectionTimer===null);
                    assert.equal(await paint(),' NEW TEXT');
                    for(let i=0;i<9;i++)await p.keyboard.press('Backspace');
                    await p.waitForFunction(()=>!CSS.highlights.get('paper-review-added'),null,{timeout:1000});
                    assert.equal(await area.evaluate(a=>richMarkdown(a)),'First paragraph.');
                    await area.evaluate(a=>{const r=document.createRange();r.setStart(a.querySelector('p').firstChild,0);r.setEnd(a.querySelector('p').firstChild,5);getSelection().removeAllRanges();getSelection().addRange(r)});
                    await p.keyboard.insertText('Other');
                    await p.waitForFunction(()=>!!CSS.highlights.get('paper-review-added'),null,{timeout:1000});
                    const replacement=await paint();assert(replacement.includes('O'),replacement);
                    await p.waitForFunction(()=>reviewProjectionTimer===null);
                    assert.equal(await paint(),replacement);
                    assert(await area.locator('.reviewInlineGhost').count());
                    assert.equal(await area.evaluate(a=>richMarkdown(a)),'Other paragraph.');
                    await p.evaluate(()=>setReviewMode('normal'));
                    assert.equal(await paint(),'');
                    await p.evaluate(()=>setReviewMode('diff'));
                    assert.equal(await paint(),replacement);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: immediate live Diff additions, continued typing, idle repaint and removal (desktop/mobile)');return;
        }
        if(process.argv.includes('--inline-diff-anchor-only')){
            for(const mobile of [false,true]){
                const past=structuredClone(data.state),now=structuredClone(data.state);
                const prefix='Chen [[cite:Chen2026Preferential]] $\\alpha_g$ \u7814\u7a76\u53d1\u73b0\u5c3d\u7ba1\u603b\u4f53\u542b\u6c14\u7387\u6781\u4f4e';
                const deleted='\uff08\u53ea\u6709 0.003%\uff09',middle='\uff0c\u8fd1\u58c1\u5fae\u6c14\u6ce1\u4ecd\u53ef\u5bf9\u6d41\u52a8\u963b\u529b\u4ea7\u751f';
                const old=prefix+deleted+middle+'\u975e\u5e38\u660e\u663e\u5f71\u54cd\u3002';
                const current=prefix+middle+'\u660e\u663e\u5f71\u54cd\u3002';
                past.thesis[0].body=old;now.thesis[0].body=current;
                const entry={id:'a'.repeat(40),time:'2026-11-30T12:00:00Z',message:'Before',source:'editor'};
                const shared={workspace:{...data.state.workspace,history:true},state:now,reading:{},recent:[],reviewTest:true,history:[entry],versions:{[entry.id]:past}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    await p.evaluate(async e=>{select('demo-start',0);openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id))},entry);
                    const area=p.locator('.pane .part-text .richText').first();
                    const inspect=()=>area.evaluate(a=>{
                        const ghosts=[...a.querySelectorAll('.reviewInlineGhost')];
                        return {raw:richMarkdown(a),fragments:ghosts.map(g=>{
                            const r=document.createRange();r.selectNodeContents(a);r.setEndBefore(g);
                            const holder=el('div');holder.append(r.cloneContents());
                            return {removed:g.shadowRoot.lastElementChild.textContent,before:richMarkdown(holder,true),visible:g.getBoundingClientRect().width>0,editable:g.isContentEditable,empty:!g.textContent}
                        }),blocks:a.closest('.visualCard').querySelectorAll('.reviewGhost:not(.reviewInlineGhost)').length}
                    });
                    for(const mode of ['diff','review']){
                        await p.evaluate(mode=>setReviewMode(mode),mode);
                        let result=await inspect();
                        assert.equal(result.raw,current,JSON.stringify(result));
                        assert.equal(result.blocks,0,JSON.stringify(result));
                        assert.equal(result.fragments.length,2,JSON.stringify(result));
                        assert.deepEqual(result.fragments.map(x=>x.removed),[deleted,'\u975e\u5e38']);
                        assert.equal(result.fragments[0].before,prefix);
                        assert.equal(result.fragments[1].before,prefix+middle);
                        assert(result.fragments.every(x=>x.visible&&!x.editable&&x.empty));
                    }
                    const copied=await area.evaluate(a=>{
                        a.focus();const r=document.createRange();r.selectNodeContents(a);const s=getSelection();s.removeAllRanges();s.addRange(r);
                        const d=new DataTransfer();a.dispatchEvent(new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:d}));return d.getData('text/plain')
                    });
                    assert.equal(copied,current);
                    // Ordinary typing and deletion must retain both red fragments
                    // in the same paragraph while the idle projection is pending.
                    await area.evaluate(a=>{a._testGhosts=[...a.querySelectorAll('.reviewInlineGhost')];const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
                    await p.keyboard.insertText('X');
                    await p.waitForFunction(()=>reviewProjectionTimer!==null&&[...(CSS.highlights.get('paper-review-added')||[])].some(r=>r.toString().includes('X')));
                    assert.equal(await area.evaluate(a=>richMarkdown(a)),current+'X');
                    assert(await area.evaluate(a=>a._testGhosts.every(g=>g.isConnected)));
                    await p.keyboard.press('Backspace');
                    assert.equal(await area.evaluate(a=>richMarkdown(a)),current);
                    assert(await area.evaluate(a=>a._testGhosts.every(g=>g.isConnected)));
                    // Backspace beside an old fragment must delete live text,
                    // not consume the projection marker or restore old text.
                    await area.evaluate(a=>{const g=a.querySelector('.reviewInlineGhost'),r=document.createRange();a.focus();r.setStartAfter(g);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r)});
                    await p.keyboard.press('Backspace');
                    const expected=prefix.slice(0,-1)+middle+'\u660e\u663e\u5f71\u54cd\u3002';
                    await p.waitForFunction(expected=>find('demo-start').body.trim()===expected,expected);
                    assert(await area.evaluate(a=>a._testGhosts[1].isConnected));
                    await p.waitForFunction(()=>reviewProjectionTimer===null&&document.querySelector('.reviewInlineGhost'));
                    assert.equal((await inspect()).raw,expected);
                    await p.evaluate(()=>exitLiveDiff());
                    assert.equal(await area.locator('.reviewInlineGhost').count(),0);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: inline deletion anchors, isolated clipboard and native Backspace in live Diff/review on desktop/mobile');return;
        }
        if(process.argv.includes('--layout-diff-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const result=await p.evaluate(()=>{
                        const mark=(id,width,version='same')=>`![${id}](/assets/demo.png?v=${version} "wb-id:${id} wb-width:${width}")`;
                        const figure=(a,b,sep)=>':::figure layout-fig\nCaption\n\n'+a+sep+b+'\n:::';
                        const old=figure(mark('a',40),mark('b',60),' ');
                        const resized=figure(mark('a',25),mark('b',75),' ');
                        const reflow=figure(mark('a',80),mark('b',100),'\n\n<br>\n\n');
                        const replaced=figure(mark('a',80,'new'),mark('b',100),'\n\n');
                        const doc=body=>({thesis:[{id:'layout',body,title:'Layout',parent:null}],blocks:[]});
                        const diff=(a,b)=>{
                            const host=document.createElement('div'),changed=historyDiffBody(a,b,host);
                            return {changed,units:reviewUnits(doc(a),doc(b)).length,marks:host.querySelectorAll('.historyAdded,.historyRemoved').length,
                                rows:[...host.querySelectorAll('.figureImageRow')].map(r=>r.children.length),images:host.querySelectorAll('.historicalFigureImage').length,
                                unchanged:[...host.querySelectorAll('[data-subfigure="b"]')].every(n=>!n.closest('.historyAdded,.historyRemoved')),
                                widths:[...host.querySelectorAll('.historicalFigureImage')].map(n=>n.style.width)};
                        };
                        return {resize:diff(old,resized),reflow:diff(old,reflow),replace:diff(old,replaced),
                            reorder:diff(old,figure(mark('b',60),mark('a',40),' ')),
                            text:diff('Alpha beta\n\n中文正文','Alpha\n\nbeta\n\n中文\n正文\n\n<br>'),
                            mixed:diff('Alpha beta\n\n'+old,'Alpha\n\nbeta\n\n'+replaced),
                            edit:diff('Alpha beta','Alpha gamma')};
                    });
                    for(const key of ['resize','reflow','text'])assert.deepEqual([result[key].changed,result[key].units,result[key].marks],[false,0,0],JSON.stringify(result));
                    assert.deepEqual(result.reflow.rows,[1,0,1]);
                    assert.equal(result.resize.images,2);
                    assert.match(result.resize.widths[0],/0\.25/);
                    for(const key of ['replace','mixed']){assert.equal(result[key].units,1);assert.equal(result[key].marks,2);assert.equal(result[key].unchanged,true)}
                    for(const key of ['edit','reorder']){assert.equal(result[key].changed,true);assert.equal(result[key].units,1);assert(result[key].marks>0)}
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: layout-only image width, row breaks and prose line breaks; real text/image changes on desktop/mobile');return;
        }
        if(process.argv.includes('--annotation-diff-popup-only')){
            for(const mobile of [false,true]){
                const id='a'.repeat(40),past=structuredClone(data.state),now=structuredClone(data.state);
                const note=now.blocks[0],old=past.blocks[0];
                old.body='Old note text';note.body='New note text';
                for(const state of [past,now]){
                    state.thesis[0].body='Paragraph [[embed:'+note.id+']]';
                    const n=state.blocks[0];delete n.objectBindings;delete n.freePlacements;n.annotation={owner:state.thesis[0].id};
                }
                const deleted={...structuredClone(old),id:'block-deleted-example',body:'Deleted note text'};
                past.blocks.push(deleted);
                const figure='\n\n:::figure deleted-note-fig\nCaption\n\n![A](/assets/demo.png "wb-id:deleted-note-a wb-width:40") ![B](/assets/demo.png "wb-id:deleted-note-b wb-width:40")\n:::';
                for(const state of [past,now])state.thesis[0].body+='\n\nBefore anchor'+(state===past?'[[embed:deleted-inline-note]]':'')+' after anchor'+figure;
                past.blocks.push({id:'deleted-inline-note',body:'Deleted inline note',annotation:{owner:past.thesis[0].id},parent:null,level:1,order:past.blocks.length});
                past.blocks.push({id:'deleted-subfigure-note',body:'Deleted subfigure note',objectBindings:[{targetId:'deleted-note-b'}],parent:null,level:1,order:past.blocks.length});
                past.blocks.push({id:'deleted-free-note',body:'Deleted free note',freePlacements:[{id:'deleted-place',pageId:past.thesis[0].id,x:.5,y:180}],parent:null,level:1,order:past.blocks.length});
                const unchanged={...structuredClone(old),id:'block-unchanged-example',body:'Unchanged note text'};
                for(const state of [past,now]){
                    state.blocks.push(structuredClone(unchanged));
                    state.thesis[0].body+='\n\nUnchanged anchor [[embed:'+unchanged.id+']]';
                }
                const entry={id,time:'2026-11-30T12:00:00Z',message:'Before',source:'editor'};
                const shared={workspace:{...data.state.workspace,history:true},state:now,reading:{},recent:[],reviewTest:true,history:[entry],versions:{[id]:past}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    await p.evaluate(async e=>{select('demo-start',0);openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id))},entry);
                    const sub=p.locator('.resizeImage[data-subfigure="deleted-note-b"] > [data-deleted-note-id="deleted-subfigure-note"]');
                    await sub.waitFor();
                    assert.equal(await p.locator('.resizeImage[data-subfigure="deleted-note-a"] .reviewNoteFallback').count(),0);
                    const inline=p.locator('.richText [data-deleted-note-id="deleted-inline-note"]');
                    await inline.waitFor();
                    assert.equal(await inline.evaluate(e=>e.previousSibling?.textContent),'Before anchor');
                    assert.equal(await inline.evaluate(e=>e.nextSibling?.textContent),' after anchor');
                    assert.equal(await p.locator('.page > .reviewFreeNote[data-deleted-note-id="deleted-free-note"]').count(),1);
                    await sub.click();
                    assert.match(await p.locator('#dialogBody .reviewNoteDiffPreview').innerText(),/Deleted subfigure note/);
                    await p.evaluate(()=>closeWorkbenchDialog());
                    const marker=p.locator('.inlineAnnotation[data-note-diff="modified"]').first();
                    await marker.waitFor();
                    assert.equal(await p.locator('.reviewGhost .historyNotePreview').count(),0);
                    await marker.click();
                    const editor=p.locator('#dialogBody .richText').first();
                    await editor.waitFor();
                    assert.equal(await editor.getAttribute('contenteditable'),'true');
                    assert.equal(await p.locator('#dialogBody .reviewNoteTabs').count(),0);
                    assert.match(await editor.locator('.reviewInlineGhost').evaluateAll(gs=>gs.map(g=>g.shadowRoot.textContent).join(' ')),/Old/);
                    const green=()=>p.evaluate(()=>[...(CSS.highlights.get('paper-review-added')||[])].filter(r=>dialog.contains(r.startContainer)).map(r=>r.toString()).join(''));
                    assert.match(await green(),/New/);
                    await editor.fill('Edited current note');
                    await p.waitForFunction(()=>[...(CSS.highlights.get('paper-review-added')||[])].some(r=>dialog.contains(r.startContainer)&&r.toString().includes('Edited')));
                    assert.match(await green(),/Edited/);
                    assert.match(await p.evaluate(id=>find(id).body,note.id),/New note text/);
                    await p.waitForFunction(()=>dialog.querySelector('.reviewGhost')&&reviewProjectionTimer===null);
                    assert.match(await p.evaluate(()=>dialog._noteValue()),/Edited current note/);
                    await p.evaluate(()=>closeWorkbenchDialog());
                    assert.match(await p.evaluate(id=>find(id).body,note.id),/Edited current note/);
                    await p.locator('.inlineAnnotation[data-note-id="block-unchanged-example"]').first().click();
                    await editor.waitFor();assert.equal(await green(),'');
                    await editor.fill('Unchanged note text with new addition');
                    await p.waitForFunction(()=>[...(CSS.highlights.get('paper-review-added')||[])].some(r=>dialog.contains(r.startContainer)&&r.toString().includes('new addition')));
                    await p.evaluate(()=>closeWorkbenchDialog());
                    assert.match(await p.evaluate(()=>find('block-unchanged-example').body),/new addition/);
                    await p.locator('[data-deleted-note-id="block-deleted-example"]').click();
                    const preview=p.locator('#dialogBody .reviewNoteDiffPreview');
                    await preview.waitFor();assert.match(await preview.innerText(),/Deleted note text/);
                    assert.equal(await preview.locator('[contenteditable=true],math-field').count(),0);
                    await p.evaluate(()=>{closeWorkbenchDialog();setReviewMode('normal')});
                    assert.equal(await p.locator('[data-note-diff],.reviewNoteFallback').count(),0);
                    await p.locator('.inlineAnnotation[data-note-id="block-unchanged-example"]').first().click();
                    await editor.waitFor();assert.equal(await green(),'');
                    assert.equal(await p.locator('#dialogBody .reviewGhost').count(),0);
                    await p.evaluate(()=>closeWorkbenchDialog());
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: editable annotation diff popup, deleted note and normal mode');return
        }
        if(process.argv.includes('--unified-version-panes-only')){
            for(const mobile of [false,true]){
                const workspace={id:'unified-versions',name:'example.json',history:true},state=structuredClone(data.state);
                const entries=['c','b','a'].map(x=>({id:x.repeat(40),time:'2026-12-01T12:00:00Z',message:x,source:'agent',tag:{name:'Version '+x}}));
                const versions=Object.fromEntries(entries.map(e=>{const doc=structuredClone(state);doc.thesis[0].body='Unique version '+e.message;return [e.id,doc]}));
                versions[entries[1].id].thesis.push({id:'old-only',title:'Old only',body:'Historical chapter',parent:null,order:99,level:1});
                state.thesis[0].body='Live text';
                const shared={workspace,state,reading:{},recent:[workspace],history:entries,versions,historyPageSize:2};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                const pane=i=>p.locator('#panes > .pane').nth(i);
                const history=async(x,compare=false,split=false)=>{
                    if(await p.locator('#historyPanel').isHidden())await headerControl(p,'historyButton',mobile?'tap':'click');
                    const row=p.locator('.historyRow[data-commit="'+x.repeat(40)+'"]');
                    await p.locator('.historyRow').first().waitFor();
                    if(!await row.count())await p.getByRole('button',{name:'加载更多',exact:true}).click();
                    if(compare||split){await row.locator('.historyMore').click();await menu(p,split?'分屏打开':'查看差异').click()}else await row.locator('.historyTitle').click();
                    await p.waitForFunction(()=>!document.querySelector('.historyList[aria-busy]'));
                };
                const exit=i=>pane(i).getByRole('button',{name:'退出 Diff',exact:true}).click();
                try{
                    await p.evaluate(()=>select('demo-start',0));
                    await p.evaluate(()=>{window.originalLivePane=panes[0];window.originalLiveDOM=paneBox.children[0]});
                    await history('b',false,true);await p.evaluate(()=>switchPane(1));assert(await p.evaluate(()=>panes.length===2&&active===1&&panes[0]===originalLivePane&&paneBox.children[0]===originalLiveDOM&&paneTargetVersion(panes[0])==='live'&&panes[1].version.target.entry.message==='b'&&panes[1].version.base.entry.message==='a'));
                    assert.equal(await pane(0).locator('.closePane').count(),1);
                    await p.evaluate(()=>activateReviewPane(0));await history('b',false,true);await p.evaluate(()=>switchPane(1));assert(await p.evaluate(()=>active===1&&panes[0]===originalLivePane&&panes[1].history.entry.message==='b'));
                    await history('c',true);assert(await p.evaluate(()=>panes.length===2&&panes[1].history.entry.message==='c'&&panes[1].history.comparison.entry.message==='b'));
                    await history('a',true);assert(await p.evaluate(()=>panes[1].history.entry.message==='c'&&panes[1].history.comparison.entry.message==='a'));
                    assert.match(await pane(1).locator('.paneVersion').textContent(),/Version c/);
                    await exit(1);assert(await p.evaluate(()=>panes.length===2&&panes.every(x=>paneTargetVersion(x)==='live'&&x.version.mode==='normal')));
                    await p.evaluate(()=>switchPane(0));await history('b');assert(await p.evaluate(()=>active===0&&panes[0].history.entry.message==='b'&&!panes[1].history));
                    await p.evaluate(()=>activateReviewPane(1));await history('c',false,true);await p.evaluate(()=>switchPane(0));assert(await p.evaluate(()=>active===0&&panes[0].history.entry.message==='c'&&!panes[1].history));
                    await exit(0);await p.evaluate(()=>closePane(1));
                    await history('a',true);await p.evaluate(()=>$('dual').click());await history('b',true);
                    assert.deepEqual(await p.evaluate(()=>panes.map(x=>x.liveComparison.entry.message)),['a','b']);
                    assert.match((await pane(0).locator('.reviewGhost').allTextContents()).join(' '),/a/);
                    assert.match((await pane(1).locator('.reviewGhost').allTextContents()).join(' '),/b/);
                    await p.evaluate(async()=>{rememberPosition();await flushReading()});await p.reload();
                    await p.waitForFunction(()=>readingReady&&panes.length===2&&panes.every(x=>x.liveComparison));
                    assert.deepEqual(await p.evaluate(()=>panes.map(x=>x.liveComparison.entry.message)),['a','b']);
                    await p.evaluate(()=>activateReviewPane(0));await history('b',false,true);await p.evaluate(()=>switchPane(1));await history('a',true);
                    assert(await p.evaluate(()=>panes[0].liveComparison.entry.message==='a'&&panes[1].history.entry.message==='b'&&panes[1].history.comparison.entry.message==='a'));
                    assert.equal(await pane(0).locator('.closePane').count(),1);assert.equal(await pane(1).locator('.closePane').count(),1);
                    await p.evaluate(()=>selectHistoricalPage('old-only',null,1));await exit(1);
                    assert(await p.evaluate(()=>panes.length===2&&!panes[1].history&&!panes[1].liveComparison&&find(panes[1].id)&&panes[0].liveComparison.entry.message==='a'));
                    await p.evaluate(()=>activateReviewPane(0));await history('c',false,true);await p.evaluate(()=>activateReviewPane(0));
                    await pane(0).locator('.closePane').click();
                    assert(await p.evaluate(()=>panes.length===1&&panes[0].history.entry.message==='c'&&!lockedPages()));
                    assert.equal(await pane(0).locator('.closePane').count(),0);
                    await p.evaluate(async()=>{rememberPosition();await flushReading()});
                    assert(!('previous' in shared.reading[workspace.id].panes[0].history));
                    await p.reload();await p.waitForFunction(()=>readingReady&&panes.length===1&&panes[0].history?.entry.message==='c');
                    await exit(0);assert(await p.evaluate(()=>panes.length===1&&!panes[0].history&&!liveDiff));
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: active-pane single and arbitrary history, independent live bases, symmetric close, exit to latest and persistence on desktop/mobile');return
        }
        if(process.argv.includes('--symmetric-history-only')){
            for(const mobile of [false,true]){
                const workspace={id:'symmetric-history',name:'example.json',history:true},state=structuredClone(data.state);
                const first={id:'a'.repeat(40),time:'2026-11-30T12:00:00Z',message:'Older',source:'agent',tag:{name:'Old version'}},second={id:'b'.repeat(40),time:'2026-12-01T12:00:00Z',message:'Newer',source:'agent',tag:{name:'Named version'}};
                const older=structuredClone(state),newer=structuredClone(state);
                older.thesis[0].title='Old title';newer.thesis[0].title='Historical title';
                for(let i=0;i<45;i++)newer.thesis.push({id:'long-nav-'+i,title:'Chapter '+i,body:'Text',parent:null,level:1,order:40+i});
                newer.thesis.push({id:'historical-only',title:'Historical only chapter',body:'Historical content',parent:null,level:1,order:99});
                older.thesis.push({id:'deleted-in-target',title:'Deleted chapter',body:'Deleted content',parent:null,level:1,order:98});
                const shared={workspace,state,reading:{},recent:[workspace],history:[second,first],versions:{[first.id]:older,[second.id]:newer}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    await p.evaluate(()=>{select('demo-start',0);$('dual').click();activateReviewPane(1)});
                    await headerControl(p,'historyButton',mobile?'tap':'click');
                    await p.locator('.historyRow[data-commit="' + second.id + '"] .historyMore').click();await menu(p,'分屏打开').click();await p.waitForFunction(()=>!document.querySelector('.historyList[aria-busy]'));await p.evaluate(()=>switchPane(0));
                    await p.waitForFunction(()=>panes[0]?.history?.entry.id==='b'.repeat(40)&&panes.length===2&&!panes[1].history);
                    assert.match(await p.locator('#panes > .pane').nth(0).locator('.paneVersion').textContent(),/Named version · bbbbbbbb/);
                    assert.equal(await p.locator('#panes > .pane').nth(1).locator('.paneVersion').textContent(),'最新版本');
                    assert.equal(await p.locator('.treeNavRow[data-node-id="demo-start"] .navlabel').textContent(),'1 Historical title');
                    assert.equal(await p.locator('.treeNavRow[data-node-id="deleted-in-target"].historyNavRemoved').count(),1);
                    if(mobile)await p.locator('#drawer').tap();
                    const chapter=p.locator('.treeNavRow[data-node-id="historical-only"] .navlabel');
                    await chapter.scrollIntoViewIfNeeded();
                    // Force layout while the tree is empty so scroll clamping is deterministic.
                    const top=await p.evaluate(()=>{
                        const replace=nav.replaceChildren;
                        nav.replaceChildren=function(...nodes){
                            delete this.replaceChildren;
                            replace.apply(this,nodes);
                            void $('sidebar').offsetHeight;
                        };
                        return $('sidebar').scrollTop
                    });
                    assert(top>0);
                    await chapter.click();
                    assert(await p.evaluate(()=>panes[0].id==='historical-only'&&panes[1].id==='demo-start'));
                    assert.equal(await p.locator('#sidebar').evaluate(side=>side.scrollTop),top);
                    assert.match(await p.locator('#panes > .pane').nth(0).locator('.historyPageDiff').textContent(),/Historical content/);
                    await p.locator('#panes > .pane').nth(0).locator('[data-history-review-toggle]').click();
                    assert.equal(await p.locator('.treeNavRow[data-node-id="deleted-in-target"]').count(),0);
                    await p.evaluate(()=>activateReviewPane(1));
                    assert.equal(await p.locator('.treeNavRow[data-node-id="historical-only"]').count(),0);
                    assert.match(await p.locator('.treeNavRow[data-node-id="demo-start"] .navlabel').textContent(),/Example thesis/);
                    await p.evaluate(({second,newer,first,older})=>openTestHistory(second,newer,{entry:first,doc:older},1),{second,newer,first,older});
                    assert(await p.evaluate(()=>panes.every(p=>p.history)&&panes[0].history.mode==='additions'&&panes[1].history.mode==='diff'));
                    await p.evaluate(()=>{window.leftHistoryPane=panes[0]});
                    if(await p.locator('#historyPanel').isHidden())await headerControl(p,'historyButton',mobile?'tap':'click');
                    await p.locator('.historyRow[data-commit="' + second.id + '"] .historyTitle').click();
                    await p.waitForFunction(()=>!dialog.open&&active===1&&panes[0]===leftHistoryPane&&panes[1].history?.entry.message==='Newer');
                    assert(await p.locator('#pageLock').isEnabled());
                    await p.evaluate(()=>togglePageLock());
                    assert(await p.evaluate(()=>lockedPages()&&panes[0].id===panes[1].id));
                    assert.equal(await p.locator('.historyPageDiff').count(),2);
                    await p.evaluate(()=>selectHistoricalPage('demo-start',null,1));
                    assert(await p.evaluate(()=>panes.every(p=>p.id==='demo-start')));
                    await p.waitForTimeout(700);await p.reload();
                    await p.waitForFunction(()=>readingReady&&panes.every(p=>p.history)&&lockedPages());
                    assert(await p.evaluate(()=>panes[0].history.mode==='additions'&&panes[1].history.mode==='diff'));
                    await p.evaluate(()=>exitHistoricalDiff(0));
                    assert(await p.evaluate(()=>!panes[0].history&&panes[1].history&&!lockedPages()));
                    await p.evaluate(()=>exitHistoricalDiff(1));
                    assert(await p.evaluate(()=>panes.every(p=>!p.history)));
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: symmetric history panes, target version labels, historical navigation, independent modes, same-version lock, reload and closing on desktop/mobile');return
        }
        if(process.argv.includes('--page-lock-only')){
            for(const mobile of [false,true]){
                const workspace={id:'page-lock',name:'example.json',history:true},state=structuredClone(data.state);
                state.thesis[0].body=Array.from({length:45},(_,i)=>'Paragraph '+i+' '+('Long example text. '.repeat(15))).join('\n\n');
                const past=structuredClone(state),entry={id:'a'.repeat(40),time:'2026-11-30T12:00:00Z',message:'Before',source:'editor'};
                past.thesis[0].body='Old text.\n\n'+past.thesis[0].body;
                state.thesis[0].body+='\n\n:::equation lock-equation\nx=1\n:::';
                state.thesis.find(n=>n.id==='demo-method').body+='\n\nIndependent history navigation example.';
                const shared={workspace,state,reading:{},recent:[workspace],history:[entry],versions:{[entry.id]:past}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                assert(await p.locator('#pageLock').isHidden());
                await p.evaluate(()=>select('demo-start',0));
                await headerControl(p,'dual');
                await p.evaluate(()=>{select('demo-start',0);const pane=paneBox.children[0];pane.scrollTop=1400;capturePane(pane)});
                const left=await p.evaluate(()=>clone(panes[0].reading));assert(left.top>500);
                await p.evaluate(()=>select('demo-method',1));
                assert(await p.evaluate(()=>!lockedPages()&&panes[0].id==='demo-start'&&panes[1].id==='demo-method'));
                await headerControl(p,'pageLock');
                assert(await p.evaluate(()=>pageLocked&&panes[0].id==='demo-start'&&panes[1].id==='demo-start'));
                assert.equal(await p.locator('#pageLock').getAttribute('aria-pressed'),'true');
                await p.waitForFunction(a=>panes[1].reading?.anchor?.owner===a.owner&&panes[1].reading?.anchor?.index===a.index,left.anchor);
                await p.evaluate(()=>select('demo-method',1));
                assert(await p.evaluate(()=>panes.every(p=>p.id==='demo-method')&&active===1));
                await p.evaluate(()=>select('demo-start',0));
                assert(await p.evaluate(()=>panes.every(p=>p.id==='demo-start')&&active===0));
                await p.evaluate(()=>{const other=panes[1].reading?.top||0;paneBox.children[0].scrollTop=1200;window.peerTop=other});
                await p.waitForTimeout(400);
                assert(await p.evaluate(()=>(panes[1].reading?.top||0)===window.peerTop));
                await p.evaluate(()=>setView('blocks'));
                assert(await p.evaluate(()=>homeLayout.pageLocked&&!pageLocked));
                await p.evaluate(()=>setView('thesis'));
                assert(await p.evaluate(()=>pageLocked));
                await p.evaluate(({entry,past})=>openLiveDiff(entry,past),{entry,past});
                assert(await p.evaluate(()=>lockedPages()));
                await p.evaluate(()=>select('demo-start',0,'lock-equation'));
                assert(await p.evaluate(()=>panes[1].reading?.anchor?.object==='lock-equation'||panes[1].reading?.top>500));
                await p.evaluate(()=>{const unit=currentReviewUnits().find(u=>u.newParts?.some(x=>x.id==='lock-equation'));if(!unit)throw Error('Missing equation diff');jumpReview(unit)});
                assert(await p.evaluate(()=>panes[1].reading?.anchor?.object==='lock-equation'||panes[1].reading?.top>500));
                await p.waitForTimeout(700);
                assert.equal(shared.reading[workspace.id].pageLocked,true);
                await p.reload();await p.waitForFunction(()=>readingReady&&lockedPages());
                await p.evaluate(({entry,past})=>openTestHistory(entry,past,{entry:null,doc:{thesis:[],blocks:[]}}),{entry,past});
                assert(await p.locator('#pageLock').isDisabled());
                assert(await p.evaluate(()=>!pageLocked));
                await p.evaluate(()=>select('demo-start',0));
                await p.evaluate(()=>activateReviewPane(1));
                if(mobile)await p.locator('#drawer').tap();
                await p.locator('.treeNavRow[data-node-id="demo-method"] .navlabel').click();
                assert(await p.evaluate(()=>active===1&&panes[0].id==='demo-start'&&panes[1].id==='demo-method'));
                assert(await p.evaluate(()=>[...document.querySelectorAll('.historicalPane .historyDiffSection')].some(s=>s._viewportOwner==='demo-method')));
                await p.evaluate(()=>select('demo-method',0));
                await p.evaluate(()=>select('demo-start',1));
                assert(await p.evaluate(()=>panes[0].id==='demo-method'&&panes[1].id==='demo-start'));
                await p.waitForTimeout(700);await p.reload();
                await p.waitForFunction(()=>readingReady&&panes[1]?.history&&panes[0].id==='demo-method'&&panes[1].id==='demo-start');
                await p.evaluate(({entry,past})=>{openTestHistory(entry,past);select('demo-method',1);const h=panes[1].history,pane=paneBox.children[1],unit=historyReviewUnits(h).find(u=>u.owner==='demo-method');if(!unit)throw Error('Missing method diff');h.reviewSelected=unit.key;historyReviewTarget(pane,unit).scrollIntoView({block:'center',behavior:'instant'});updateHistoryReviewToolbar(pane,h)},{entry,past});
                await p.locator('.historicalPane [data-history-review-action="prev"]').click();
                assert(await p.evaluate(()=>panes[0].id==='demo-method'&&panes[1].id==='demo-start'));
                await p.evaluate(()=>exitHistoricalDiff(1));assert(await p.evaluate(()=>!pageLocked&&!pageLockButton.disabled));
                await p.evaluate(()=>togglePageLock());await p.evaluate(()=>closePane(1));
                assert(await p.evaluate(()=>!pageLocked&&panes.length===1));assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: left-first page lock, bidirectional navigation, independent scroll, review display, reading restoration, version mismatch and mobile');return
        }
        if(process.argv.includes('--review-only')){
            for(const mobile of [false,true]){
                const a='a'.repeat(40),b='b'.repeat(40),past=structuredClone(data.state),now=structuredClone(data.state);
                past.thesis[0].body='Old first paragraph.\n\nOld second paragraph.';
                now.thesis[0].body='New first paragraph.\n\nNew second paragraph.';
                now.blocks[0].body='New annotation';
                const entry={id:a,time:'2026-11-30T12:00:00Z',message:'Before',source:'editor'};
                const other={...entry,id:b,message:'Another'};
                const shared={workspace:{...data.state.workspace,history:true},state:now,reading:{},recent:[],reviewTest:true,history:[entry,other],versions:{[a]:past,[b]:past}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    await p.evaluate(async e=>{select('demo-start',0);openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id))},entry);
                    assert(await p.evaluate(()=>liveDiff.mode==='diff'&&!reviewTask&&panes.length===1));
                    assert.equal(await p.locator('[data-review-mode="review"]').count(),0);
                    await p.evaluate(async e=>openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id),true),entry);
                    assert(await p.evaluate(()=>liveDiff.mode==='diff'&&!reviewTask));
                    await p.evaluate(()=>setReviewMode('review'));
                    assert.equal(await p.evaluate(()=>reviewPendingCount()),2);
                    await p.locator('[data-review-action="next"]').click();
                    assert(await p.evaluate(()=>!!reviewSelected));
                    await p.locator('[data-review-action="accept"]').click();
                    assert.equal(await p.evaluate(()=>reviewPendingCount()),1);
                    await p.evaluate(()=>undo(false));assert.equal(await p.evaluate(()=>reviewPendingCount()),2);
                    await p.locator('[data-review-action="reject"]').click();
                    await p.waitForFunction(()=>!reviewBusy&&find('demo-start').body.includes('Old first paragraph.'));
                    assert.equal(await p.evaluate(()=>reviewPendingCount()),1);
                    await p.evaluate(()=>undo(false));assert.equal(await p.evaluate(()=>reviewPendingCount()),2);
                    assert.match(await p.evaluate(()=>find('demo-start').body),/New first paragraph/);
                    await p.evaluate(()=>setReviewMode('diff'));assert.equal(await p.evaluate(()=>currentReviewUnits().length),3);
                    await p.waitForFunction(()=>!dirty&&!saving&&!reviewWritePending&&!reviewWriteFlight);
                    await p.waitForTimeout(650);
                    await p.reload();await p.waitForFunction(()=>readingReady&&liveDiff?.mode==='diff');
                    assert.equal(await p.evaluate(()=>reviewPendingCount()),2);
                    shared.cancelReviewPrompt=true;
                    await p.evaluate(async e=>openLiveDiff(e,await historySnapshot(currentWorkspace.id,e.id)),other);
                    assert.equal(shared.reviewPrompts,1);assert.equal(await p.evaluate(()=>liveDiff.entry.id),'a'.repeat(40));
                    await p.evaluate(()=>exitLiveDiff());assert.equal(await p.evaluate(()=>reviewPendingCount()),2);
                    // Moving pending prose to another chapter must not
                    // silently turn it into an accepted local insertion.
                    await p.evaluate(()=>{
                        const source=find('demo-start'),dest=find('demo-method');
                        checkpoint();source.body=source.body.replace('New first paragraph.','Old first paragraph.');
                        dest.body+='\n\nNew first paragraph.';change(true)
                    });
                    assert(await p.evaluate(()=>reviewUnits(reviewBase,db).some(u=>u.owner==='demo-method'&&reviewTask.units[u.key]?.status==='pending')));
                    // Split pending prose; both pieces require review.
                    await p.evaluate(()=>{
                        const dest=find('demo-method');checkpoint();
                        dest.body=dest.body.replace('New first paragraph.','New first\n\nparagraph.');change(true)
                    });
                    assert(await p.evaluate(()=>reviewUnits(reviewBase,db).some(u=>u.owner==='demo-method'&&u.newParts?.some(x=>x.raw.includes('paragraph.'))&&reviewTask.units[u.key]?.status==='pending')));
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: live review lifecycle, coarse navigation, accept/reject/undo, note exclusion, refresh and loss guard (desktop/mobile)');return
        }
        if(process.argv.includes('--citation-wrap-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const result=await p.evaluate(()=>{
                        const prefix='ABCDEFGHIJKLM Liu and Bankoff',key='Liu1993Structure',raw=prefix+'[[cite:'+key+']] tail';
                        const probe=el('div','historyPreview');probe.style.cssText='position:absolute;left:0;top:0;width:700px;font:16px/1.9 Arial;visibility:hidden';document.body.append(probe);
                        const live=visualRich(raw,()=>{}),history=el('div');probe.append(live,history);historyMarkdown(raw,history);
                        const rows=[live,history].map(host=>{
                            const para=host.querySelector('p'),ref=para.querySelector('.citationRef'),r=document.createRange();
                            r.selectNodeContents(para.firstChild);const width=r.getBoundingClientRect().width+10;
                            host.style.width=width+'px';
                            r.setStart(para.firstChild,prefix.indexOf('Bankoff'));r.setEnd(para.firstChild,prefix.length);
                            const author=r.getBoundingClientRect();r.setStart(para.firstChild,0);r.setEnd(para.firstChild,1);const first=r.getBoundingClientRect();
                            return {authorOnFirst:Math.abs(author.y-first.y)<1,referenceOnNext:ref.getBoundingClientRect().top>author.top+10,refText:ref.textContent};
                        });
                        const long=visualRich('[[cite:'+'VeryLongCitationKey'.repeat(8)+']]',()=>{});long.contentEditable='true';long.style.width='120px';probe.append(long);
                        const atom=long.querySelector('.citationRef'),r=document.createRange();r.selectNodeContents(atom);const fragments=r.getClientRects().length;
                        const layoutRows=viewportTextLayout(long).rows.length,caretRows=proseLineRects(long).length,serialized=richMarkdown(live).trim();
                        probe.remove();return {rows,fragments,layoutRows,caretRows,serialized,raw};
                    });
                    for(const row of result.rows){assert(row.authorOnFirst&&row.referenceOnNext,JSON.stringify(result));assert.equal(row.refText,'[Liu1993Structure]')}
                    assert(result.fragments>1);assert.equal(result.layoutRows,result.fragments);assert.equal(result.caretRows,result.fragments);assert.equal(result.serialized,result.raw);assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: citation wrapping independent of author, historical rendering, long citations and unchanged serialization on desktop/mobile');return;
        }
        if(process.argv.includes('--menu-size-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                const cdp=await context.newCDPSession(p);
                const minHeight=mobile?48:40;
                for(const zoom of mobile?[1,2,5]:[1]){
                    await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:zoom});
                    await p.waitForFunction(s=>Math.abs(visualViewport.scale-s)<.01,zoom);
                    await p.evaluate(()=>{
                        const v=visualViewport;
                        menuAt({clientX:v.offsetLeft+v.width-1,clientY:v.offsetTop+v.height-1},
                            Array.from({length:25},(_,i)=>['复制',()=>{window.menuPicked=i}]));
                    });
                    const result=await p.evaluate(()=>{
                        const m=document.querySelector('#menu'),v=visualViewport,r=m.getBoundingClientRect(),
                            a=m.children[0].getBoundingClientRect(),b=m.children[1].getBoundingClientRect(),s=v.scale;
                        return {width:r.width*s,height:a.height*s,gap:(b.top-a.bottom)*s,
                            font:parseFloat(getComputedStyle(m.children[0]).fontSize),
                            bounded:r.left>=v.offsetLeft-1&&r.top>=v.offsetTop-1&&r.right<=v.offsetLeft+v.width+1&&r.bottom<=v.offsetTop+v.height+1,
                            scrollable:m.scrollHeight>m.clientHeight};
                    });
                    assert(result.width>=199&&result.height>=minHeight-.5&&result.gap>=2.5&&result.font>=15&&result.bounded&&result.scrollable,JSON.stringify({mobile,zoom,result}));
                    if(zoom===1){
                        const last=p.locator('#menu button').last();
                        await last.scrollIntoViewIfNeeded();
                        await (mobile?last.tap():last.click());
                        assert.equal(await p.evaluate(()=>window.menuPicked),24);
                    }
                }
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: spacious desktop/mobile menu, long-menu scrolling and edge bounds at 1x/2x/5x');return
        }
        if(process.argv.includes('--annotation-sort-only')){await checkAnnotationSort(browser,false);await checkAnnotationSort(browser,true);console.log('PASS: annotation document and modification order, synchronized sidebar and overview on desktop/mobile');return}
        if(process.argv.includes('--annotation-nav-double-click-only')){await checkAnnotationNavDoubleClick(browser);console.log('PASS: native annotation navigation double-click, text/object/free/unplaced notes and menu isolation');return}
        if(process.argv.includes('--annotation-full-document-jump-only')){for(const mobile of [false,true])await checkAnnotationFullDocumentJump(browser,mobile);console.log('PASS: annotation overview to full document, subfigure/text/free placement and split navigation on desktop/mobile');return}
        if(process.argv.includes('--annotation-preview-refs-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const expected=await p.evaluate(()=>{
                        const note=find('demo-note');
                        const sub=[...targets.values()].find(t=>t.kind==='subfigure'&&t.parentId==='demo-fig');
                        if(!sub)throw new Error('Missing example subfigure');
                        note.body='See [[ref:'+sub.id+']] / [[eqref:demo-eq]] / [[ref:demo-table]] / [[cite:key]]';
                        reindex();setView('blocks');
                        return 'See '+resolve(sub.id).number+' / ('+resolve('demo-eq').number+') / '+resolve('demo-table').number+' / [key]';
                    });
                    const nav=p.locator('.annotationNavRow[data-node-id="demo-note"] .navlabel');
                    const excerpt=p.locator('.annotationRow[data-note-id="demo-note"] .annotationExcerpt');
                    assert.equal(await nav.textContent(),expected.slice(0,36));
                    assert.equal(await excerpt.textContent(),expected);
                    const updated=await p.evaluate(()=>{
                        const eq=resolve('demo-eq'),owner=find(eq.owner);
                        owner.body=':::equation preview-test-eq\nx=1\n:::\n\n'+owner.body;
                        reindex();refreshObjectLabels();refreshAnnotationLists();
                        const sub=[...targets.values()].find(t=>t.kind==='subfigure'&&t.parentId==='demo-fig');
                        return 'See '+sub.number+' / ('+resolve('demo-eq').number+') / '+resolve('demo-table').number+' / [key]';
                    });
                    assert.notEqual(updated,expected);
                    assert.equal(await nav.textContent(),updated.slice(0,36));
                    assert.equal(await excerpt.textContent(),updated);
                    await p.evaluate(()=>select('demo-note'));
                    assert.equal(await p.locator('.pane .visualRef[data-token="[[eqref:demo-eq]]"]').textContent(),await p.evaluate(()=> '('+resolve('demo-eq').number+')'));
                    assert.equal(await p.locator('.pane .visualRef[data-token="[[ref:demo-table]]"]').textContent(),await p.evaluate(()=>resolve('demo-table').number));
                    assert.equal(await p.evaluate(()=>blockLabel('[[ref:missing]]')), '〔未解析：missing〕');
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: desktop/mobile annotation previews retain resolved references and refresh after renumbering');return
        }
        if(process.argv.includes('--note-references-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const activate=loc=>mobile?loc.tap():loc.click();
                    await p.evaluate(()=>{find('demo-note').body='See [[eqref:demo-eq]] and [[ref:demo-table]].';reindex();select('demo-start',0)});
                    await activate(p.locator('.pane .inlineAnnotation[data-token="[[embed:demo-note]]"]').first());
                    const eq=p.locator('#dialog [data-token="[[eqref:demo-eq]]"]');
                    await eq.waitFor();
                    assert.equal(await eq.textContent(),await p.evaluate(()=> '('+resolve('demo-eq').number+')'));
                    assert.equal(await eq.evaluate(e=>getComputedStyle(e).textDecorationLine),'underline');
                    const area=p.locator('#dialog .richText').first();
                    await area.evaluate(e=>{e.querySelector('p').append(' Draft edit');e.dispatchEvent(new Event('input',{bubbles:true}))});
                    await activate(eq);
                    await p.waitForFunction(()=>!dialog.open&&view==='thesis'&&document.querySelector('[data-object="demo-eq"].highlight'));
                    assert.match(await p.evaluate(()=>find('demo-note').body),/Draft edit/);
                    await p.evaluate(()=>select('demo-note'));
                    const table=p.locator('.pane [data-token="[[ref:demo-table]]"]');
                    assert.equal(await table.textContent(),await p.evaluate(()=>resolve('demo-table').number));
                    assert.equal(await table.evaluate(e=>getComputedStyle(e).cursor),'pointer');
                    if(!mobile){
                        await contextAt(p,table);
                        assert.equal(await menu(p,'当前页定位').count(),1);
                        await menu(p,'当前页定位').click();
                    }else await activate(table);
                    await p.waitForFunction(()=>view==='thesis'&&document.querySelector('[data-object="demo-table"].highlight'));
                    await p.evaluate(()=>select('demo-note'));
                    await p.locator('.pane .richText').first().evaluate(e=>{
                        e.focus();const r=document.createRange();r.selectNodeContents(e.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r);
                        const data=new DataTransfer();data.setData('text/plain',' [[ref:demo-method]]');e.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
                    });
                    const section=p.locator('.pane [data-token="[[ref:demo-method]]"]');
                    assert.equal(await section.evaluate(e=>getComputedStyle(e).textDecorationLine),'underline');
                    await activate(section);
                    await p.waitForFunction(()=>view==='thesis'&&panes[active].id==='demo-method');
                    assert.match(await p.evaluate(()=>find('demo-note').body),/\[\[ref:demo-method\]\]/);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: annotation reference styling, popup draft commit, object and section navigation, paste, desktop/mobile');return
        }
        if(process.argv.includes('--document-open-perf-only')){
            for(const mobile of [false,true]){
                const workspace={...data.state.workspace,history:true};
                const entry={id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',source:'agent',message:'Baseline'};
                const state=structuredClone(data.state),past=structuredClone(state);
                state.thesis[0].body='Opening preview with $x^2$ and current content.\n\n'+state.thesis[0].body;
                const reading={view:'thesis',active:0,open:[],panes:[
                    {id:state.thesis[0].id,reviewMode:'additions',liveComparison:{entry}},
                    {id:state.thesis[1].id,reviewMode:'normal'}],
                    liveDiff:{entry,mode:'additions'}};
                let releaseHistory;
                const shared={workspace,state,reading:{[workspace.id]:reading},recent:[workspace],history:[entry],
                    versions:{[entry.id]:past},startBeforeReady:true,delayMathDefinition:true,
                    historyItemGate:new Promise(r=>releaseHistory=r)};
                let context;
                try{
                    const f=await fixture(browser,mobile,shared);context=f.context;const {p,errors}=f;
                    await p.waitForFunction(()=>document.querySelector('.pane .visualDocument')&&document.querySelector('.pane').textContent.includes('Opening preview'));
                    assert(await p.evaluate(()=>paneBox.inert&&!readingReady&&!customElements.get('math-field')));
                    assert.equal(shared.historyItemRequests.length,1);
                    releaseHistory();
                    await p.waitForFunction(()=>readingReady&&!syncLoading&&!document.querySelector('header').hasAttribute('data-initializing'));
                    assert(await p.evaluate(()=>!paneBox.inert&&reviewPaneMode(0)==='additions'&&!customElements.get('math-field')));
                    assert.equal(shared.historyItemRequests.length,1);
                    assert.equal(await p.evaluate(()=>!!paneBox.children[1]._startupDeferred),mobile);
                    await p.waitForFunction(()=>typeof window.releaseMathDefinition==='function');
                    await p.evaluate(()=>window.releaseMathDefinition());
                    await p.waitForFunction(()=>[...paneBox.querySelectorAll('math-field')].some(f=>f.dataset.tex==='x^2'&&f.value==='x^2'&&!f.inert));
                    if(mobile){
                        await p.evaluate(()=>switchPane(1));
                        await p.waitForFunction(()=>paneBox.children[1]._readingPane===panes[1]&&!!paneBox.children[1].querySelector('.visualDocument'));
                        await p.evaluate(()=>switchPane(0));
                        assert(await p.evaluate(()=>reviewPaneMode(0)==='additions'));
                    }
                    assert.deepEqual(errors,[]);
                }finally{releaseHistory();if(context)await context.close()}
            }
            console.log('PASS: live preview while baseline is delayed; MathLive definition never blocks startup; one snapshot request; mobile deferred peer activation');return
        }
        if(process.argv.includes('--header-bootstrap-only')){
            for(const mobile of [false,true]){
                const shared={workspace:{...data.state.workspace,history:true},state:structuredClone(data.state),reading:{},recent:[],exportTest:true,headerTest:true,exportJobs:[]};
                let releaseShortcuts,releaseExports;
                shared.shortcutGate=new Promise(r=>releaseShortcuts=r);shared.exportGate=new Promise(r=>releaseExports=r);
                let context;
                try{
                    const f=await fixture(browser,mobile,shared);context=f.context;const {p,errors}=f;
                    async function check(enabled){
                        await p.waitForFunction(()=>window.headerFrames?.some(f=>!f.initializing));
                        const frames=await p.evaluate(()=>window.headerFrames);
                        assert(frames.filter(f=>f.initializing).every(f=>f.ids.length===0),'No partial toolbar while loading');
                        const first=frames.find(f=>!f.initializing).ids;
                        for(const id of ['navBack','navForward',...(mobile?['headerMore']:['headerActions','fullscreenToggle','shortcutSettings'])])assert(first.includes(id),'First frame missing '+id);
                        assert.equal(first.includes('openWorkspace'),!mobile);
                        if(!mobile)assert(first.includes('historyButton')&&first.includes('dual'));
                        else{assert(await p.evaluate(()=>['navBack','navForward','headerMore'].every(id=>{const r=$(id).getBoundingClientRect();return r.left>=0&&r.right<=innerWidth})), 'Mobile header controls must fit the viewport');await p.locator('#headerMore').click();assert(await p.locator('#historyButton').isVisible());assert(await p.locator('#openWorkspace').isVisible());await p.locator('#headerMore').click()}
                        await p.locator('#workspaceName').click();assert.equal(await p.locator('#compilePdf').isVisible(),enabled);assert(await p.locator('#saveVersion').isVisible());await p.keyboard.press('Escape');
                        assert.deepEqual(errors,[]);
                    }
                    await check(true);assert.equal(shared.bootstrapRequests,1);
                    shared.exportEnabled=false;
                    await p.reload();await p.waitForFunction(()=>!document.querySelector('header').hasAttribute('data-initializing'));
                    await check(false);assert.equal(shared.bootstrapRequests,2);
                }finally{releaseShortcuts();releaseExports();if(context)await context.close()}
            }
            console.log('PASS: atomic first header frame on desktop/mobile with delayed independent requests, including page reload');return;
        }
        if(process.argv.includes('--exports-only')){
            const pdfBytes=Buffer.from('%PDF-1.4\n%%EOF\n');
            const downloadServer=require('node:http').createServer((req,res)=>{
                if(!req.url.startsWith('/api/exports/download/previous-pdf?')){res.writeHead(404);res.end();return}
                res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="previous.pdf"','Content-Length':pdfBytes.length});res.end(pdfBytes);
            });
            await new Promise(resolve=>downloadServer.listen(0,'127.0.0.1',resolve));
            origin='http://127.0.0.1:'+downloadServer.address().port;
            try{
            for(const mobile of [false,true]){
                const shared={workspace:{...data.state.workspace,history:true,native:true},state:structuredClone(data.state),reading:{},recent:[],exportTest:true,exportJobs:[]};
                shared.exportJobs.push({id:'previous-pdf',workspace:shared.workspace.id,revision:'previous-revision',format:'pdf',state:'complete',progress:100,stage:'complete',created:'2026-01-01T00:00:00Z',filename:'previous.pdf',warnings:[]});
                const failed={...shared.exportJobs[0],id:'failed-pdf',state:'failed',stage:'failed',error:'test compile error'};
                shared.exportJobs.push({...failed,id:'obsolete-error'});
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    await headerControl(p,'openWorkspace');
                    assert(await p.locator('#compilePdf').isVisible());
                    const previousPdf=p.getByRole('link',{name:'下载 PDF',exact:true});
                    await previousPdf.waitFor();
                    await previousPdf.evaluate(a=>{window.previousExportLink=a});
                    const clearError=p.getByRole('button',{name:'清除错误',exact:true});
                    assert.equal(await clearError.count(),0);
                    shared.exportJobs.unshift(failed);
                    await p.evaluate(()=>pollExports());
                    await clearError.click();
                    await p.evaluate(()=>pollExports());
                    assert.equal(await p.locator('#exportPanel .danger').count(),0);
                    shared.exportJobs.unshift({...failed,id:'next-error'});
                    await p.evaluate(()=>pollExports());
                    await clearError.waitFor();
                    await p.getByRole('button',{name:'编译 PDF',exact:true}).click();
                    await p.locator('#exportPanel progress').waitFor();
                    assert.equal(await clearError.count(),0);
                    assert.equal(shared.lastExportPayload.format,'pdf');
                    assert.deepEqual(Object.keys(shared.lastExportPayload).sort(),['format','revision']);
                    assert.equal(await p.locator('#exportPanel progress').getAttribute('value'),'20');
                    Object.assign(shared.exportJobs[0],{progress:55,stage:'XeLaTeX · 第 2 轮 · 页码 17'});
                    await p.locator('#exportPanel progress[value="55"]').waitFor();
                    assert.match(await p.locator('#exportPanel').innerText(),/第 2 轮 · 页码 17/);
                    await p.getByRole('button',{name:'取消导出',exact:true}).click();
                    await p.waitForFunction(()=>!document.querySelector('#exportPanel progress')&&document.querySelector('#openWorkspace').textContent==='文件');
                    assert.equal(await p.locator('#exportPanel progress').count(),0);
                    assert.equal(await p.locator('#exportPanel .exportJobTitle').filter({hasText:'已取消'}).count(),0);
                    assert.equal(await clearError.count(),0);
                    assert(await previousPdf.evaluate(a=>a===window.previousExportLink));
                    const download=p.waitForEvent('download',{timeout:5000});
                    await p.evaluate(()=>{touchMenuAt=Date.now()});
                    await previousPdf.click();
                    const downloaded=await download;
                    assert.equal(downloaded.suggestedFilename(),'previous.pdf');
                    assert.equal(await downloaded.failure(),null);
                    assert.deepEqual(fs.readFileSync(await downloaded.path()),pdfBytes);
                    // End the simulated long press before clicking outside the download panel.
                    await p.evaluate(()=>{touchMenuAt=0});
                    await p.getByRole('button',{name:'编译 PDF',exact:true}).click();
                    await p.locator('#exportPanel progress').waitFor();
                    const missing='fig:test-missing-reference';
                    shared.exportJobs=shared.exportJobs.map(j=>j.id==='previous-pdf'?{...j,warnings:[missing]}:j);
                    const warning=p.locator('#exportPanel .exportJob[data-job-id="previous-pdf"] .danger');
                    await warning.waitFor();
                    // Even when an editor object still owns focus, a native
                    // selection outside the editor must take precedence.
                    await p.evaluate(()=>{
                        const card=document.querySelector('.pane .part-equation');
                        if(card?._selectWhole){card._selectWhole();card.closest('.visualDocument').focus({preventScroll:true})}
                    });
                    await warning.evaluate((node,value)=>{
                        const text=node.firstChild,r=document.createRange(),i=text.data.indexOf(value);
                        r.setStart(text,i);r.setEnd(text,i+value.length);
                        const s=getSelection();s.removeAllRanges();s.addRange(r);
                        window.__exportSelectedNode=text;
                    },missing);
                    shared.exportJobs[0]={...shared.exportJobs[0],progress:48,stage:'bibliography'};
                    await p.waitForFunction(()=>document.querySelector('#exportPanel progress')?.value===48);
                    await p.waitForTimeout(1500);
                    assert.equal(await p.evaluate(()=>getSelection().toString()),missing);
                    assert(await warning.evaluate(node=>node.firstChild===window.__exportSelectedNode));
                    await p.evaluate(()=>navigator.clipboard.writeText('stale'));
                    await p.keyboard.press('Control+C');
                    assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),missing);
                    assert(await warning.evaluate(node=>{const r=node.getBoundingClientRect();return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===node}));
                    assert(await warning.evaluate(node=>node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))));
                    await p.evaluate(()=>getSelection().removeAllRanges());
                    await p.keyboard.press('Escape');
                    assert.equal(await p.locator('#exportPanel').isVisible(),false);
                    await p.evaluate(()=>{find('demo-start').body+='\n\nLater edit';change();});
                    await p.waitForFunction(()=>document.querySelector('#status').textContent==='已保存');
                    await headerControl(p,'openWorkspace');
                    await p.locator('#exportPanel progress').waitFor();
                    assert.equal(await previousPdf.count(),1);
                    const newest={...shared.exportJobs[0],state:'complete',progress:100,stage:'complete',filename:'new.pdf'};
                    shared.exportJobs=[newest,...shared.exportJobs.slice(1).filter(j=>j.id!=='previous-pdf')];
                    await p.waitForFunction(()=>!document.querySelector('#exportPanel progress')&&document.querySelector('#exportPanel .exportDownload[download="new.pdf"]'));
                    assert.equal(await previousPdf.count(),1);
                    assert.equal(await p.locator('#exportPanel .exportJob[data-job-id="previous-pdf"]').count(),0);
                    assert.deepEqual(errors,[]);
                    const bounds=await p.locator('#exportPanel').boundingBox();assert(bounds.x>=0&&bounds.x+bounds.width<= (mobile?390:1280));
                    if(mobile){assert.equal((await p.locator('#dialog').boundingBox()).width,390);assert(!await p.locator('#headerMorePanel').isVisible())}
                    await p.reload();await p.waitForFunction(()=>!document.querySelector('header').hasAttribute('data-initializing'));await headerControl(p,'openWorkspace');await p.getByRole('link',{name:'下载 PDF'}).waitFor();
                    assert.equal(await previousPdf.count(),1);
                    assert.equal(await previousPdf.getAttribute('download'),'new.pdf');
                    await p.keyboard.press('Escape');
                    await headerControl(p,'shortcutSettings');
                    const description=p.locator('#dialogBody > p.small').first();
                    const text=await description.evaluate(node=>{const s=getSelection(),r=document.createRange();r.selectNodeContents(node);s.removeAllRanges();s.addRange(r);return s.toString()});
                    assert(text.length>0);
                    await p.evaluate(()=>navigator.clipboard.writeText('stale'));
                    await p.keyboard.press('Control+C');
                    assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),text);
                    assert(await description.evaluate(node=>node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))));
                    assert.equal(await p.locator('#menu').isVisible(),false);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            }finally{downloadServer.closeAllConnections();await new Promise(resolve=>downloadServer.close(resolve))}
            console.log('PASS: file panel compilation, progress, editing, download and refresh (desktop/mobile)');return;
        }
        if(process.argv.includes('--block-boundaries-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const reset=raw=>p.evaluate(raw=>{find('demo-start').body=raw;select('demo-start',0);renderPanes();undoStack=[];redoStack=[]},raw);
                    const raw=()=>p.evaluate(()=>find('demo-start').body),doc=p.locator('.pane .visualDocument').first(),areas=doc.locator('.part-text .richText'),title=p.locator('.pane .editableHeading .editableTitle').first();
                    const source=':::figure boundary-fig\nCaption\n\n![A](/assets/demo.png "wb-id:boundary-a")\n:::\n';
                    await reset(source);await title.press('Enter');assert.equal(await raw(),source);
                    assert(await areas.first().evaluate(a=>a===document.activeElement&&a.closest('.visualCard').nextElementSibling.dataset.object==='boundary-fig'));
                    await p.keyboard.insertText('Intro');assert.equal(await raw(),'Intro\n\n'+source);
                    const fig=doc.locator('[data-object="boundary-fig"]');
                    await fig.locator('.visualCardHead')[mobile?'tap':'click']();await p.keyboard.press('Enter');
                    assert.equal(await raw(),'Intro\n\n'+source);
                    assert(await areas.last().evaluate(a=>a===document.activeElement&&a.closest('.visualCard').previousElementSibling.dataset.object==='boundary-fig'));
                    await p.keyboard.insertText('After');assert.equal(await raw(),'Intro\n\n'+source.trim()+'\n\nAfter\n');
                    await fig.locator('.visualCardHead')[mobile?'tap':'click']();await p.keyboard.press('ArrowDown');assert.equal(await areas.count(),2);assert(await areas.last().evaluate(a=>a===document.activeElement&&getSelection().isCollapsed));
                    await reset(source);await fig.locator('.resizeImage img')[mobile?'tap':'click']();await p.keyboard.press('Enter');assert.equal(await fig.locator('.figureEmptyRow').count(),1);assert.equal(await areas.count(),0);
                    await reset(source);const point=await doc.evaluate(d=>{const b=d.getBoundingClientRect();return {x:b.left+24,y:b.bottom-6}});
                    if(mobile)await p.touchscreen.tap(point.x,point.y);else await p.mouse.click(point.x,point.y);
                    assert.equal(await raw(),source);assert(await areas.first().evaluate(a=>a===document.activeElement));
                    await title.focus();await p.waitForFunction(()=>!Array.from(document.querySelectorAll('.pane .visualDocument')).find(d=>d._owner==='demo-start').querySelector('.part-text'));assert.equal(await raw(),source);
                    for(const object of [':::equation boundary-eq\nx+1\n:::\n',':::table boundary-table\nCaption\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n:::\n']){
                        await reset(object);await doc.locator('.visualCardHead').first()[mobile?'tap':'click']();await p.keyboard.press('Enter');assert(await areas.first().evaluate(a=>a===document.activeElement));await p.keyboard.insertText('Following');assert.equal(await raw(),object.trim()+'\n\nFollowing\n')
                    }
                    assert.deepEqual(errors,[])
                }finally{await context.close()}
            }
            console.log('PASS: block boundaries, heading Enter, subfigure Enter, temporary prose on desktop/mobile');return
        }
        if(process.argv.includes('--blank-line-position-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const reset=raw=>p.evaluate(raw=>{find('demo-start').body=raw;select('demo-start',0);renderPanes();undoStack=[];redoStack=[]},raw);
                    const raw=()=>p.evaluate(()=>find('demo-start').body),doc=p.locator('.pane .visualDocument').first(),areas=doc.locator('.part-text .richText');
                    const clickLine=async loc=>{const b=await loc.boundingBox(),x=b.x+Math.min(70,b.width/2),y=b.y+b.height/2;if(mobile)await p.touchscreen.tap(x,y);else await p.mouse.click(x,y)};
                    for(const mounted of [true,false]){
                        await reset(mounted?'<br>\n':Array(5).fill('<br>').join('\n\n')+'\n');
                        if(mounted){await areas.first().focus();for(let i=0;i<4;i++)await p.keyboard.press('Enter')}
                        assert.equal(await raw(),Array(5).fill('<br>').join('\n\n')+'\n');
                        const lines=doc.locator('.part-text .richText > :is(p,div)');
                        assert.equal(await lines.count(),5);await clickLine(lines.nth(1));
                        assert(await lines.nth(1).evaluate(n=>n.contains(getSelection().anchorNode)));
                        await p.keyboard.press('Enter');await p.keyboard.insertText('Third');
                        assert.equal(await raw(),['<br>','<br>','Third','<br>','<br>','<br>'].join('\n\n')+'\n');
                        await clickLine(lines.nth(1));assert(await lines.nth(1).evaluate(n=>n.contains(getSelection().anchorNode)),`second click missed row: mobile=${mobile}, mounted=${mounted}`);await p.keyboard.insertText('Second');
                        assert.equal(await raw(),['<br>','Second','Third','<br>','<br>','<br>'].join('\n\n')+'\n');
                    }
                    assert.deepEqual(errors,[])
                }finally{await context.close()}
            }
            console.log('PASS: precise insertion into adjacent blank lines before and after remount on desktop/mobile');return
        }
        if(process.argv.includes('--blank-lines-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const reset=raw=>p.evaluate(raw=>{find('demo-start').body=raw;select('demo-start');renderPanes();undoStack=[];redoStack=[]},raw);
                    const doc=p.locator('.pane .visualDocument').first(),areas=doc.locator('.part-text .richText');
                    const raw=()=>p.evaluate(()=>find('demo-start').body);
                    const start=loc=>loc.evaluate(a=>{a.focus();const r=document.createRange();r.setStart(a.firstElementChild||a,0);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r)});
                    const backspace=()=>mobile?p.evaluate(()=>document.activeElement.dispatchEvent(new InputEvent('beforeinput',{inputType:'deleteContentBackward',bubbles:true,cancelable:true}))):p.keyboard.press('Backspace');
                    await reset('Alpha\n');await start(areas.first());await p.keyboard.press('Enter');
                    assert.equal(await raw(),'<br>\n\nAlpha\n');
                    await start(areas.first());await backspace();assert.equal(await raw(),'Alpha\n');
                    assert.equal(await areas.first().evaluate(a=>a.children.length),1);
                    await p.evaluate(()=>toolbarUndo(false));assert.equal(await raw(),'<br>\n\nAlpha\n');
                    await start(areas.first());await backspace();assert.equal(await raw(),'Alpha\n');
                    await reset('<br>\n');await start(areas.first());await backspace();assert.equal((await raw()).trim(),'');
                    const add=p.locator('.pane .editableHeading .emptyBodyAdd').first();
                    const noRow=()=>p.evaluate(()=>{updateViewportLines();const doc=[...document.querySelectorAll('.pane .visualDocument')].find(d=>d._owner==='demo-start');return doc.querySelector('.visualCard').getBoundingClientRect().height===0&&!document.querySelector('.viewportLineNumber[data-viewport-owner="demo-start"]')});
                    assert(await noRow());
                    await reset('');assert(await noRow());
                    assert.equal(await p.evaluate(()=>{updateViewportLines();return document.querySelector('.viewportLineNumber[data-viewport-owner="demo-method"]')?.dataset.viewportLine}),'1');
                    await add[mobile?'tap':'click']();assert(await areas.first().evaluate(a=>a===document.activeElement&&a.getBoundingClientRect().height>0));
                    await backspace();assert(await noRow());
                    await add[mobile?'tap':'click']();await p.keyboard.type('New text');assert.equal(await raw(),'New text\n');
                    assert.equal(await add.isVisible(),false);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const source='A $x+y$ B\n\n:::equation blank-eq\na+b\n:::\n\n:::figure blank-fig\nCaption\n\n![A](/assets/demo.png "wb-id:blank-a")\n:::';
                    await p.evaluate(source=>{find('demo-start').body=source;reindex();select('demo-start');if(!floatingToolsEnabled)toggleFloatingTools()},source);
                    const inline=p.locator('.pane .inlineMathAtom math-field').first(),display=p.locator('[data-object="blank-eq"] math-field'),fig=p.locator('[data-object="blank-fig"]');
                    const body=()=>p.evaluate(()=>find('demo-start').body);
                    const softEnter=field=>field.evaluate(f=>{const sink=f.shadowRoot.querySelector('[part="keyboard-sink"]');if(sink.dispatchEvent(new InputEvent('beforeinput',{inputType:'insertParagraph',bubbles:true,composed:true,cancelable:true})))sink.dispatchEvent(new InputEvent('input',{inputType:'insertParagraph',bubbles:true,composed:true}))});
                    await inline.focus();await inline.evaluate(f=>f.position=1);
                    if(mobile)await softEnter(inline);else await p.keyboard.press('Enter');
                    await p.waitForFunction(()=>find('demo-start').body.includes('$x+y$\n\n'));
                    assert.equal(await inline.evaluate(f=>f.value),'x+y');
                    assert.equal(await p.evaluate(()=>document.activeElement?.classList.contains('richText')),true);
                    await p.keyboard.press('End');await p.keyboard.press('Enter');await p.keyboard.press('Shift+Enter');
                    await p.waitForFunction(()=>find('demo-start').body.includes('<br>\n\n<br>'));
                    await p.evaluate(()=>renderPanes());
                    const blanks=p.locator('.pane .part-text .richText').filter({has:p.locator('p:has(>br:only-child)')});
                    assert.equal(await blanks.count(),2);
                    const blank=blanks.first(),noteTool=p.locator('#floatingTools [data-tool="新建批注"]');
                    if(mobile)await blank.tap();else await blank.click();
                    await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="新建批注"]').getAttribute('aria-disabled')==='false');
                    await noteTool.click();await p.locator('#dialog .richText').first().fill('Blank line note');await p.evaluate(()=>closeWorkbenchDialog());
                    await p.waitForFunction(()=>db.blocks.some(n=>n.body.includes('Blank line note')&&n.annotation?.owner==='demo-start'));
                    const note=await p.evaluate(()=>db.blocks.find(n=>n.body.includes('Blank line note')).id);
                    assert((await body()).includes('[[embed:'+note+']]<br>'));
                    await p.evaluate(()=>{renderPanes()});
                    assert.equal(await p.locator('.pane .part-text .inlineAnnotation[data-note-id="'+note+'"]').count(),1);
                    const remaining=p.locator('.pane .part-text .richText').filter({has:p.locator('p:has(>br:only-child)')}).last();
                    await remaining.focus();await remaining.evaluate(a=>{const r=document.createRange();r.setStart(a.querySelector('p'),0);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r)});
                    await p.keyboard.press('Backspace');assert.equal(await blanks.count(),0);
                    assert.equal((await body()).match(/<br>/g).length,1);
                    await display.focus();await display.evaluate(f=>f.position=f.lastOffset);
                    if(mobile)await softEnter(display);else await p.keyboard.press('Enter');
                    await p.waitForFunction(()=>{const f=document.querySelector('[data-object="blank-eq"] math-field');return f._mathfield?.model?.parentEnvironment?.rowCount===2});
                    await p.keyboard.press('Backspace');await p.waitForFunction(()=>{const f=document.querySelector('[data-object="blank-eq"] math-field');return f._mathfield?.model?.parentEnvironment?.rowCount===1||!f._mathfield?.model?.parentEnvironment});
                    const image=fig.locator('.resizeImage img');if(mobile)await image.tap();else await image.click();
                    if(mobile){await p.locator('#toolbarMore').tap();await menu(p,'插入空行').tap()}else await p.keyboard.press('Enter');
                    assert.equal(await fig.locator('.figureEmptyRow').count(),1);
                    const saved=await body();assert(saved.includes('wb-id:blank-a")\n\n<br>'));
                    await p.evaluate(()=>renderPanes());assert.equal(await fig.locator('.figureEmptyRow').count(),1);
                    const row=fig.locator('.figureEmptyRow');if(mobile)await row.tap();else await row.click();
                    await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="新建批注"]').getAttribute('aria-disabled')==='false');
                    await noteTool.click();await p.locator('#dialog .richText').first().fill('Figure blank note');await p.evaluate(()=>closeWorkbenchDialog());
                    await p.waitForFunction(()=>db.blocks.some(n=>n.body.includes('Figure blank note')&&n.objectBindings?.some(b=>b.targetId==='blank-fig')));
                    await row.focus();
                    if(mobile){await p.locator('#toolbarMore').tap();await menu(p,'删除空行').tap()}else await p.keyboard.press('Delete');
                    assert.equal(await fig.locator('.figureEmptyRow').count(),0);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: prose blank lines, point annotations, inline Enter, display rows and figure blank rows on desktop/mobile');return
        }
        if(process.argv.includes('--formula-annotation-binding-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const original='Before $a+b$ between $c+d$ after.\n\n:::equation binding-eq\nx+y\n:::';
                    await p.evaluate(original=>{find('demo-start').body=original;reindex();select('demo-start');if(!floatingToolsEnabled)toggleFloatingTools()},original);
                    const inline=p.locator('.pane .inlineMathAtom math-field').nth(1),display=p.locator('[data-object="binding-eq"] math-field');
                    for(const [field,method,label] of [[inline,'shortcut','Inline shortcut'],[inline,mobile?'toolbar':'context','Inline menu'],[display,'shortcut','Display shortcut'],[display,mobile?'toolbar':'context','Display menu']]){
                        await p.evaluate(()=>{closeWorkbenchDialog();clearNoteLabel()});
                        await field[mobile?'tap':'click']();
                        await field.focus();
                        await field.evaluate(f=>{f.position=1});
                        if(method==='shortcut')await p.keyboard.press('Control+f');
                        else if(method==='context'){await contextAt(p,field);await menu(p,'新建批注').click()}
                        else await p.locator('#floatingTools [data-tool="新建批注"]').tap();
                        const note=p.locator('#dialog .richText').first();await note.waitFor();await note.fill(label);
                        await p.evaluate(()=>closeWorkbenchDialog());
                        const result=await p.evaluate(label=>{const n=db.blocks.find(n=>n.body.trim()===label);return {n,body:find('demo-start').body}},label);
                        assert(result.n,label);assert(!result.n.freePlacements?.length,label);
                        if(field===inline){
                            assert.equal(result.n.annotation?.owner,'demo-start');
                            assert(result.body.includes('$c+d$[[embed:'+result.n.id+']]')||result.body.match(/\$c\+d\$(?:\[\[embed:[^\]]+\]\])+ after/)&&result.body.includes('[[embed:'+result.n.id+']]'),result.body);
                            assert(!result.body.includes('$a+b$[[embed:'+result.n.id+']]'));
                        }else assert.equal(result.n.objectBindings?.[0]?.targetId,'binding-eq');
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: formula caret annotations bind inline formula edge or display equation via shortcut, context menu and mobile toolbar');return
        }
        if(process.argv.includes('--annotation-toolbar-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                const del=p.locator('#floatingTools [data-tool="删除批注"]');
                const press=async locator=>mobile?locator.tap():locator.click();
                await p.evaluate(()=>{if(!floatingToolsEnabled)toggleFloatingTools();});
                await del.waitFor({state:'visible'});
                assert.deepEqual(await del.evaluate(b=>[b.previousElementSibling.previousElementSibling.dataset.tool,b.previousElementSibling.dataset.tool]),['新建批注','语音批注']);
                await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="删除批注"]').getAttribute('aria-disabled')==='true');
                await press(p.locator('.pane .inlineAnnotation[data-note-id="demo-note"]').first());
                await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="删除批注"]').getAttribute('aria-disabled')==='false');
                await press(del);
                await p.waitForFunction(()=>deletedAnnotation('demo-note')&&trashEntries().length===1&&find('demo-start').body.includes('[[embed:demo-note]]'));
                const reading=await p.evaluate(()=>({view,ids:panes.map(p=>p.id),active,scroll:paneBox.children[active].scrollTop}));
                assert.equal(reading.view,'thesis');
                await p.evaluate(()=>undo(false));
                await p.waitForFunction(()=>find('demo-note')&&!trashEntries().length);
                assert.deepEqual(await p.evaluate(()=>({view,ids:panes.map(p=>p.id),active,scroll:paneBox.children[active].scrollTop})),reading);
                assert.equal(await p.locator('.pane .inlineAnnotation[data-note-id="demo-note"]').count(),1);
                await p.evaluate(()=>undo(true));
                await p.waitForFunction(()=>deletedAnnotation('demo-note'));
                assert.deepEqual(await p.evaluate(()=>({view,ids:panes.map(p=>p.id),active,scroll:paneBox.children[active].scrollTop})),reading);
                await p.evaluate(()=>undo(false));
                await p.evaluate(()=>setView('blocks'));
                await p.locator('.annotationRow[data-note-id="demo-note"]').focus();
                await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="删除批注"]').getAttribute('aria-disabled')==='false');
                await press(del);
                await p.waitForFunction(()=>deletedAnnotation('demo-note')&&trashEntries().length===1&&!!find('demo-free'));
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: desktop/mobile annotation deletion toolbar, adjacency, disabled state, trash and undo');return
        }
        if(process.argv.includes('--selection-replacement-only')){await checkSelectionReplacement(browser);await checkMobileRangeKeyboard(browser);console.log('PASS: desktop and mobile selection replacement');return}
        if(process.argv.includes('--history-formula-scroll-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const n=find('demo-method'),long=Array(60).fill('x^2').join('+');
                        n.body='Before $C=(1+\\zeta)H(T)p_{N_2}$, $\\frac{a}{b}$ and $'+long+'$.\n\n:::equation eq-scroll\n'+long+'\n:::\n\nAfter.';
                        select(n.id,0);const past=structuredClone(db);
                        openTestHistory({id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Formula scroll'},past);
                    });
                    const history=p.locator('.historyPageDiff');
                    await history.locator('span.historicalMath').first().waitFor();
                    await p.evaluate(()=>document.fonts.ready);
                    const inline=history.locator('span.historicalMath');
                    assert.equal(await inline.count(),3);
                    for(const info of await inline.evaluateAll(nodes=>nodes.map(n=>({x:getComputedStyle(n).overflowX,y:getComputedStyle(n).overflowY}))))assert.deepEqual(info,{x:'visible',y:'visible'});
                    const display=history.locator('div.historicalMath').first();
                    assert(await display.evaluate(n=>{n.scrollLeft=100;return n.scrollWidth>n.clientWidth+100&&n.scrollLeft>40}));
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: history inline formulas do not scroll or clip; long display formulas remain scrollable (desktop/mobile)');return;
        }
        if(process.argv.includes('--mobile-formula-scroll-only')){
            const {p,context,errors}=await fixture(browser,true,null,null,true);
            try{
                const body='Before.\n\n:::equation eq-scroll\n'+Array(30).fill('x^2').join('+')+'\n:::\n\nAfter.';
                await p.evaluate(body=>{find('demo-method').body=body;select('demo-method',0);},body);
                const field=p.locator('.part-equation math-field');
                await field.scrollIntoViewIfNeeded();
                await p.waitForFunction(()=>{const f=document.querySelector('.part-equation math-field'),c=f.shadowRoot?.querySelector('[part=content]');return c&&c.scrollWidth>c.clientWidth+100});
                const info=()=>field.evaluate(f=>{const c=f.shadowRoot.querySelector('[part=content]'),r=c.getBoundingClientRect();return {left:r.left,right:r.right,y:(r.top+r.bottom)/2,scroll:c.scrollLeft,width:c.clientWidth,total:c.scrollWidth,touch:getComputedStyle(c).touchAction,containerTouch:getComputedStyle(c.parentElement).touchAction}});
                const before=await info(),cdp=await context.newCDPSession(p);
                const swipe=async(a,b)=>{await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:a,y:before.y}]});for(let i=1;i<=8;i++){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:a+(b-a)*i/8,y:before.y}]});await p.waitForTimeout(30)}await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})};
                await swipe(before.right-25,before.left+25);
                await p.waitForFunction(()=>document.querySelector('.part-equation math-field').shadowRoot.querySelector('[part=content]').scrollLeft>40).catch(async e=>{console.log('scroll',before,await info());throw e});
                assert.equal(await p.locator('.part-equation.selectedObject').count(),0);
                await p.touchscreen.tap((before.left+before.right)/2,before.y);
                await p.waitForFunction(()=>document.querySelector('.part-equation.selectedObject'));
                assert.equal(await p.evaluate(()=>find('demo-method').body),body);
                assert.deepEqual(errors,[]);
            }finally{await context.close()}
            console.log('PASS: native mobile readonly formula swipe and tap selection');return
        }
        if(process.argv.includes('--mobile-object-tap-only')){
            const {p,context,errors}=await fixture(browser,true,null,null,true);
            try{
                const body='Alpha $x^2$ beta $y^3$.\n\n:::equation eq-tap\nz^4\n:::\n\n:::figure fig-tap\nCaption\n\n![Demo](/assets/demo.png "wb-width:70 wb-id:subfig-tap")\n:::\n\n:::table tab-tap\nTable\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n:::';
                await p.evaluate(body=>{find('demo-start').body=body;reindex();select('demo-start');if(!floatingToolsEnabled)toggleFloatingTools()},body);
                const copy=p.locator('#floatingTools [data-tool="\u590d\u5236"]');
                const checkCopy=async pattern=>{await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="\u590d\u5236"]').getAttribute('aria-disabled')==='false');await p.evaluate(()=>navigator.clipboard.writeText('stale'));await copy.tap();await p.waitForFunction(async source=>new RegExp(source).test(await navigator.clipboard.readText()),pattern.source)};
                const atoms=p.locator('.pane .inlineMathAtom');
                const firstField=atoms.first().locator('math-field');
                await firstField.tap({position:{x:1,y:8}});assert.equal(await atoms.first().evaluate(n=>n.classList.contains('selectedInlineObject')),true);await checkCopy(/x\^2/);
                const selectionStyle=async locator=>locator.evaluate(n=>{const s=getComputedStyle(n);return [s.outlineWidth,s.outlineStyle,s.outlineColor,s.outlineOffset]});
                const inlineStyle=await selectionStyle(atoms.first());
                assert.equal(await p.evaluate(()=>document.activeElement.tagName==='MATH-FIELD'||document.activeElement.isContentEditable),false);
                await atoms.nth(1).locator('math-field').tap();assert.equal(await p.locator('.selectedInlineObject').count(),1);await checkCopy(/y\^3/);
                await p.keyboard.press('Control+c');assert.match(await p.evaluate(()=>navigator.clipboard.readText()),/y\^3/);
                await p.locator('.part-equation math-field').tap();assert.equal(await p.locator('.part-equation.selectedObject').count(),1);assert.deepEqual(inlineStyle,await selectionStyle(p.locator('.part-equation.selectedObject')));await checkCopy(/z\^4/);
                await p.locator('.part-figure .resizeImage img').tap();assert.equal(await p.locator('.resizeImage.selectedImage').count(),1);await checkCopy(/:::subfigure/);
                await p.locator('.part-table td .richText').first().tap();assert.equal(await p.locator('.part-table.selectedObject').count(),1);await checkCopy(/:::table/);
                await p.keyboard.press('Delete');assert.equal(await p.evaluate(()=>find('demo-start').body),body);
                await atoms.first().locator('math-field').tap();await p.locator('.part-text .richText').first().tap({position:{x:5,y:5}});assert.equal(await p.locator('.selectedInlineObject').count(),0);
                assert.deepEqual(errors,[]);
            }finally{await context.close()}
            console.log('PASS: mobile tap selects inline formula, display formula, image and table; guest copy protection');return;
        }
        if(process.argv.includes('--continuous-touch-range-only')){await checkContinuousTouchRange(browser);console.log('PASS: uninterrupted long-press drag for editors and guests');return}
        if(process.argv.includes('--mobile-range-keyboard-only')){await checkContinuousTouchRange(browser);await checkMobileRangeKeyboard(browser);console.log('PASS: touch selection keyboard focus and replacement');return}
        if(process.argv.includes('--empty-formula-object-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const original='Before $x$ after.\n\n:::equation empty-eq\ny\n:::\n\nTail.';
                    const reset=async()=>p.evaluate(original=>{find('demo-start').body=original;reindex();select('demo-start',0);},original);
                    const doc=p.locator('.pane .visualDocument').first(),inline=doc.locator('.inlineMathAtom math-field'),display=doc.locator('[data-object="empty-eq"] math-field');
                    const raw=()=>p.evaluate(()=>find('demo-start').body.trim());
                    const backspace=field=>mobile?field.evaluate(f=>{
                        const sink=f.shadowRoot.querySelector('[part="keyboard-sink"]');
                        if(sink.dispatchEvent(new InputEvent('beforeinput',{inputType:'deleteContentBackward',bubbles:true,composed:true,cancelable:true})))sink.dispatchEvent(new InputEvent('input',{inputType:'deleteContentBackward',bubbles:true,composed:true}));
                    }):p.keyboard.press('Backspace');
                    for(const field of [inline,display]){
                        await reset();await field.focus();await field.evaluate(f=>f.position=f.lastOffset);
                        await backspace(field);assert.equal(await field.evaluate(f=>f.value),'');
                        const before=await raw();assert.equal(await field.count(),1);
                        await backspace(field);await p.waitForFunction(selector=>!document.querySelector(selector),field===inline?'.pane .inlineMathAtom math-field':'[data-object="empty-eq"] math-field');
                        assert.equal(await field.count(),0);assert(await p.evaluate(()=>document.activeElement?.matches('.richText')&&getSelection().isCollapsed));
                        assert.equal(await raw(),field===inline?'Before  after.\n\n:::equation empty-eq\ny\n:::\n\nTail.':'Before $x$ after.\n\nTail.');
                        await p.keyboard.press('Control+Z');assert.equal(await raw(),before);assert.equal(await field.count(),1);
                    }
                    await reset();const area=doc.locator('.part-text .richText').last();
                    await area.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
                    await p.keyboard.press('Alt+Equal');const placeholder=area.locator('math-field');await placeholder.waitFor();await placeholder.focus();
                    await backspace(placeholder);assert.equal(await placeholder.count(),0);assert.match(await raw(),/Tail\.$/);
                    await reset();await display.focus();await display.evaluate(f=>{f.value='';f.dispatchEvent(new Event('input',{bubbles:true}))});
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: empty inline and standalone formula Backspace, new placeholder, caret, undo and readonly (desktop/mobile)');return;
        }
        if(process.argv.includes('--mobile-math-delete-only')){
            const {p,context,errors}=await fixture(browser,true);
            try{
                await p.evaluate(()=>{find('demo-start').body='Inline $abc$.\n\n:::equation mobile-eq\nabc\n:::';reindex();select('demo-start');});
                const inline=p.locator('.pane .inlineMathAtom math-field').first(),display=p.locator('[data-object="mobile-eq"] math-field');
                const softDelete=(field,inputType='deleteContentBackward',cancelable=true)=>field.evaluate((f,{inputType,cancelable})=>{
                    const sink=f.shadowRoot.querySelector('[part="keyboard-sink"]');
                    if(sink.dispatchEvent(new InputEvent('beforeinput',{inputType,bubbles:true,composed:true,cancelable})))sink.dispatchEvent(new InputEvent('input',{inputType,bubbles:true,composed:true}));
                },{inputType,cancelable});
                for(const field of [inline,display]){
                    await field.tap();await field.focus();await field.evaluate(f=>{f.value='abc';f.position=f.lastOffset});
                    await softDelete(field);assert.equal(await field.evaluate(f=>f.value),'ab');
                    await p.keyboard.press('Backspace');assert.equal(await field.evaluate(f=>f.value),'a','physical keyboard deletes once');
                    await field.evaluate(f=>{f.value='abc';f.position=0});
                    await softDelete(field,'deleteContentForward');assert.equal(await field.evaluate(f=>f.value),'bc');
                    await field.evaluate(f=>{f.value='abc';f.position=f.lastOffset});
                    await softDelete(field,'deleteContentBackward',false);assert.equal(await field.evaluate(f=>f.value),'ab','noncancelable system input');
                    await field.evaluate(f=>{f.value='abc';f.selection={ranges:[[1,3]],direction:'forward'}});
                    await softDelete(field);assert.equal(await field.evaluate(f=>f.value),'a','selected atoms are deleted');
                    await p.waitForFunction(()=>document.activeElement?.tagName==='MATH-FIELD');
                }
                await display.evaluate(f=>{f.value=String.raw`\begin{aligned}&a+b\\&\\&=c\end{aligned}`;const m=f._mathfield.model;f.position=m.offsetOf(Array.from({length:f.lastOffset+1},(_,i)=>m.at(i)).find(a=>a.parent?.type==='array'&&a.parentBranch?.[0]===1&&a.type==='first'))});
                await softDelete(display);
                await p.waitForFunction(()=>document.querySelector('[data-object="mobile-eq"] math-field').value.replace(/\s/g,'')===String.raw`\begin{aligned}&a+b\\&=c\end{aligned}`);
                await p.waitForFunction(()=>find('demo-start').body.includes('=c'));
                await display.evaluate(f=>f.executeCommand('undo'));
                assert.equal(await display.evaluate(f=>f.value.replace(/\s/g,'')),String.raw`\begin{aligned}&a+b\\&\\&=c\end{aligned}`);
                assert.deepEqual(errors,[]);
            }finally{await context.close()}
            console.log('PASS: mobile system keyboard formula deletion, selection, empty row, undo and readonly');return
        }
        if(process.argv.includes('--math-row-delete-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{find('demo-start').body=':::equation row-eq\n'+String.raw`\begin{aligned}&a+b\\&\\&=c\end{aligned}`+'\n:::';reindex();select('demo-start');});
                    const field=p.locator('[data-object="row-eq"] math-field');
                    await field.waitFor();await field.focus();
                    for(const [key,col,command] of [['Backspace',1,null],['Delete',0,null],['Backspace',1,'deleteBackward']]){
                        await field.evaluate((f,col)=>{
                            f.value=String.raw`\begin{aligned}&a+b\\&\\&=c\end{aligned}`;
                            const m=f._mathfield.model;
                            const cell=Array.from({length:f.lastOffset+1},(_,i)=>m.at(i)).find(a=>a.parent?.type==='array'&&a.parentBranch?.[0]===1&&a.parentBranch?.[1]===col&&a.type==='first');
                            if(!cell)throw Error('Missing empty aligned cell');f.position=m.offsetOf(cell);
                        },col);
                        if(command)await field.evaluate((f,c)=>f.executeCommand(c),command);else await p.keyboard.press(key);
                        await p.waitForFunction(()=>document.querySelector('[data-object="row-eq"] math-field').value.replace(/\s/g,'')===String.raw`\begin{aligned}&a+b\\&=c\end{aligned}`);
                        await p.waitForFunction(()=>find('demo-start').body.includes('=c')&&!find('demo-start').body.includes('\\\\&\\\\'));
                        assert.equal(await field.evaluate(f=>document.activeElement===f),true);
                    }
                    await field.evaluate(f=>{
                        const m=f._mathfield.model;
                        const cell=Array.from({length:f.lastOffset+1},(_,i)=>m.at(i)).find(a=>a.parent?.type==='array'&&a.parentBranch?.[0]===0&&a.parentBranch?.[1]===0&&a.type==='first');
                        f.position=m.offsetOf(cell);
                    });
                    const before=await field.evaluate(f=>f.value);await p.keyboard.press('Backspace');
                    assert.equal(await field.evaluate(f=>f.value),before,'empty alignment cell in nonempty row is not removed');
                    await field.evaluate(f=>{f.value=String.raw`\begin{aligned}&a+b\\&\\&=c\end{aligned}`;const m=f._mathfield.model;f.position=m.offsetOf(Array.from({length:f.lastOffset+1},(_,i)=>m.at(i)).find(a=>a.parent?.type==='array'&&a.parentBranch?.[0]===1&&a.type==='first'))});
                    await p.keyboard.press('Backspace');await p.waitForFunction(()=>document.querySelector('[data-object="row-eq"] math-field').value.replace(/\s/g,'')===String.raw`\begin{aligned}&a+b\\&=c\end{aligned}`);
                    await field.evaluate(f=>f.executeCommand('undo'));
                    assert.equal(await field.evaluate(f=>f.value.replace(/\s/g,'')),String.raw`\begin{aligned}&a+b\\&\\&=c\end{aligned}`,'undo restores the empty aligned row');
                    for(const col of [0,1]){
                        const original=String.raw`\begin{aligned}&a+b\\&=c\\&+d\end{aligned}`;
                        await field.evaluate((f,{original,col})=>{
                            f.value=original;const m=f._mathfield.model;
                            f.position=m.offsetOf(Array.from({length:f.lastOffset+1},(_,i)=>m.at(i)).find(a=>a.type==='first'&&a.parent?.type==='array'&&a.parentBranch?.[0]===1&&a.parentBranch?.[1]===col));
                        },{original,col});
                        if(mobile)await field.evaluate(f=>{
                            const sink=f.shadowRoot.querySelector('[part="keyboard-sink"]');
                            sink.dispatchEvent(new InputEvent('beforeinput',{inputType:'deleteContentBackward',bubbles:true,composed:true,cancelable:true}));
                        });else await p.keyboard.press('Backspace');
                        const joined=String.raw`\begin{aligned}&a+b=c\\&+d\end{aligned}`;
                        await p.waitForFunction(joined=>document.querySelector('[data-object="row-eq"] math-field').value.replace(/\s/g,'')===joined,joined);
                        assert.equal(await field.evaluate(f=>f._mathfield.model.at(f.position).value),'b','caret stays at the join');
                        await p.waitForFunction(joined=>find('demo-start').body.replace(/\s/g,'').includes(joined),joined);
                        await field.evaluate(f=>f.executeCommand('undo'));
                        assert.equal(await field.evaluate(f=>f.value.replace(/\s/g,'')),original,'undo restores the line break and content');
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: aligned empty row deletion, keyboard and MathLive command, desktop/mobile');return
        }
        if(process.argv.includes('--math-fence-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{find('demo-start').body='Text $(x)$ here.\n\n:::equation fence-eq\n(x)\n:::\n\n[[embed:demo-note]]';find('demo-note').body='Note $(x)$ here.';reindex();select('demo-start');});
                    const exercise=async field=>{
                        await field.waitFor();await field.focus();
                        const reset=(value,position)=>field.evaluate((f,{value,position})=>{f.value=value;f.position=position},{value,position});
                        const value=()=>field.evaluate(f=>f.value);
                        for(const [tex,expected] of [['(x)','\\left(x\\right)'],['((x))','\\left(\\left(x\\right)\\right)'],['[x]','\\left\\lbrack x\\right\\rbrack']]){
                            await reset('',0);
                            for(const key of tex)await p.keyboard.press(key);
                            assert.equal(await value(),expected);
                            assert(await field.evaluate(f=>f.position===f.lastOffset));
                            await p.keyboard.press('+');await p.keyboard.press('y');
                            assert.equal(await value(),expected+'+y');
                        }
                        await reset('x',1);await p.keyboard.press(')');assert.equal(await value(),'x)');
                        // System text input uses the native MathLive path for both delimiters.
                        await reset('',0);await p.keyboard.insertText('(');await p.keyboard.insertText('x');await p.keyboard.insertText(')');
                        assert.equal(await value(),'(x)');
                    };
                    await exercise(p.locator('.pane .part-text math-field').first());
                    await exercise(p.locator('[data-object="fence-eq"] math-field'));
                    const note=p.locator('.pane .inlineAnnotation[data-token="[[embed:demo-note]]"]').first();
                    await (mobile?note.tap():note.click());await exercise(p.locator('#dialog math-field').first());
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: native smart fences, nested fences, continued typing and system text input in inline, display and annotation math on desktop/mobile');return
        }
        if(process.argv.includes('--math-space-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{find('demo-start').body='Text $ab$ here.\n\n:::equation space-eq\nab\n:::\n\n[[embed:demo-note]]';find('demo-note').body='Note $ab$ here.';reindex();select('demo-start');});
                    const exercise=async field=>{
                        await field.waitFor();await field.focus();
                        await field.evaluate(f=>{f.position=1});
                        await p.keyboard.press('Space');await p.keyboard.press('Space');
                        assert.equal(await field.evaluate(f=>f.value),'a\\,\\,b');
                        assert.equal(await field.evaluate(f=>f===document.activeElement),true);
                        await p.keyboard.press('ArrowRight');await p.keyboard.press('c');
                        assert.equal(await field.evaluate(f=>f.value),'a\\,\\,bc');
                    };
                    await exercise(p.locator('.pane .part-text math-field').first());
                    await exercise(p.locator('[data-object="space-eq"] math-field'));
                    const note=p.locator('.pane .inlineAnnotation[data-token="[[embed:demo-note]]"]').first();
                    await (mobile?note.tap():note.click());
                    await exercise(p.locator('#dialog math-field').first());
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: repeated math spaces, caret and continued typing in inline, display and annotation formulas on desktop/mobile');return
        }
        if(process.argv.includes('--image-preview-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{find('demo-start').body=':::figure preview-fig\nCaption\n\n![demo.png](/assets/demo.png "wb-width:60 wb-caption:First wb-id:preview-image") ![same](/assets/demo.png "wb-width:40 wb-id:same")\n:::\n';select('demo-start',0)});
                    const image=p.locator('.pane [data-object="preview-fig"] [data-subfigure="preview-image"] img'),modal=p.locator('#dialog'),preview=modal.locator('.imagefull');
                    const open=async()=>{await image.dblclick();await preview.waitFor({state:'visible'});await p.waitForFunction(()=>document.querySelector('.imagefull')?.naturalWidth>0)};
                    const closed=()=>modal.waitFor({state:'hidden'});
                    const copyObject=async()=>{
                        await image.click();await p.keyboard.press('Control+C');
                        await p.waitForFunction(async()=> (await navigator.clipboard.readText()).startsWith(':::subfigure'));
                        assert.match(await p.evaluate(()=>navigator.clipboard.readText()),/\/assets\/demo\.png/);
                    };
                    await copyObject();
                    await open();
                    const appearance=await modal.evaluate(d=>({background:getComputedStyle(d).backgroundColor,backdrop:getComputedStyle(d,'::backdrop').backgroundColor,fit:d.querySelector('.imagefull').getBoundingClientRect().width<=innerWidth}));
                    assert.equal(appearance.background,'rgba(0, 0, 0, 0)');assert.equal(appearance.backdrop,'rgba(0, 0, 0, 0.76)');assert(appearance.fit);
                    await preview.click();assert(await modal.isVisible());
                    if(mobile){
                        const cdp=await context.newCDPSession(p);
                        const touch=(type,...touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
                        const base=await preview.boundingBox(),cx=base.x+base.width/2,cy=base.y+base.height/2;
                        const waitScale=scale=>p.waitForFunction(width=>Math.abs(document.querySelector('.imagefull').getBoundingClientRect().width-width)<2,base.width*scale);
                        const pair=(mid,r)=>[{id:1,x:mid-r,y:cy},{id:2,x:mid+r,y:cy}];
                        await touch('touchStart',...pair(cx,36));
                        await touch('touchMove',...pair(cx+15,72));
                        await waitScale(2);
                        const big=await preview.boundingBox();
                        assert(Math.abs(big.width-2*base.width)<2);
                        assert(Math.abs(big.x+big.width/2-cx-15)<2);
                        await touch('touchMove',...pair(cx,18));
                        await waitScale(.5);
                        await touch('touchEnd');
                        await p.evaluate(()=>{
                            const area=document.querySelector('.imagePreviewViewport');
                            area.addEventListener('pointerdown',e=>{area.lastTouch=e.pointerId},true)
                        });
                        await touch('touchStart',...pair(cx,85));
                        await touch('touchMove',...pair(cx,170));
                        await waitScale(1);
                        // CDP ends all touches together. Lift only the second pointer first.
                        await p.evaluate(()=>{
                            const area=document.querySelector('.imagePreviewViewport');
                            area.dispatchEvent(new PointerEvent('pointerup',{pointerId:area.lastTouch,pointerType:'touch'}))
                        });
                        const beforeDrag=await preview.boundingBox();
                        await touch('touchMove',{id:1,x:cx-140,y:cy},{id:2,x:cx+170,y:cy});
                        await p.waitForFunction(left=>Math.abs(document.querySelector('.imagefull').getBoundingClientRect().left-left)<2,beforeDrag.x+30);
                        await waitScale(1);
                        await touch('touchEnd');
                        assert.equal(await p.evaluate(()=>visualViewport.scale),1);
                        await p.touchscreen.tap(10,cy);await closed();await open()
                    }
                    const checkImageCopy=async (action,sideways=false)=>{
                        await p.evaluate(()=>navigator.clipboard.writeText('stale'));
                        await action();
                        await p.waitForFunction(async()=> (await navigator.clipboard.read()).some(i=>i.types.includes('image/png')));
                        await p.waitForFunction(()=>document.querySelector('.imagePreviewStatus')?.textContent==='图像已复制');
                        const copied=await p.evaluate(async()=>{const items=await navigator.clipboard.read();const blob=await items[0].getType('image/png');const img=await createImageBitmap(blob);return [img.width,img.height]});
                        assert.deepEqual(copied,await preview.evaluate((i,swap)=>swap?[i.naturalHeight,i.naturalWidth]:[i.naturalWidth,i.naturalHeight],sideways));
                        assert.equal(await p.evaluate(()=>localClipboard),null);
                        assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),'');
                    };
                    await checkImageCopy(()=>p.keyboard.press('Control+C'));
                    await checkImageCopy(()=>p.keyboard.press('Meta+C'));
                    await checkImageCopy(()=>modal.getByRole('button',{name:'复制图像',exact:true}).click());
                    const pending=p.waitForEvent('download');await modal.getByRole('button',{name:'保存图像',exact:true}).click();const download=await pending;
                    assert.equal(download.suggestedFilename(),'demo.png');assert.deepEqual(fs.readFileSync(await download.path()),Buffer.from(data.image,'base64'));
                    const turn=async side=>{
                        const button=modal.getByRole('button',{name:'向'+side+'旋转 90°'});
                        if(mobile)await button.tap();else await button.click()
                    };
                    const angle=()=>preview.evaluate(i=>i.style.rotate);
                    await turn('右');assert.equal(await angle(),'90deg');
                    const box=await preview.boundingBox();
                    assert(box.height>box.width&&box.y>=0&&box.y+box.height<=p.viewportSize().height+1);
                    await checkImageCopy(()=>p.keyboard.press('Control+C'),true);
                    const rotated=p.waitForEvent('download');
                    await modal.getByRole('button',{name:'保存图像'}).click();
                    const saved=await rotated,bytes=fs.readFileSync(await saved.path());
                    assert.equal(saved.suggestedFilename(),'demo-rotated.png');
                    assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],[90,240]);
                    await turn('左');assert.equal(await angle(),'0deg');
                    await turn('左');assert.equal(await angle(),'270deg');
                    await modal.getByRole('button',{name:'关闭',exact:true}).click();await closed();
                    await copyObject();
                    await open();assert.equal(await angle(),'');await p.keyboard.press('Escape');await closed();
                    await open();await p.mouse.click(2,2);await closed();
                    const apply=modal.getByRole('button',{name:'应用到正文'});
                    const original=await p.evaluate(()=>find('demo-start').body);
                    await open();assert(await apply.isDisabled());
                    await turn('左');
                    await p.route('**/api/upload',r=>r.fulfill({status:500,json:{error:'Failed'}}),{times:1});
                    await apply.click();
                    await closed();await p.waitForFunction(()=>document.querySelector('#toast').textContent.includes('上传失败'));
                    assert.equal(await p.evaluate(()=>find('demo-start').body),original);
                    await open();await turn('左');
                    let release;
                    const blocked=new Promise(resolve=>release=resolve);
                    await p.route('**/api/upload',async r=>{await blocked;await r.fulfill({json:{version:'rotated'}})});
                    await p.route('**/assets/upload-*',r=>r.fulfill({body:Buffer.from(data.image,'base64'),contentType:'image/png'}));
                    const pendingUpload=p.waitForRequest('**/api/upload');
                    await apply.click();await closed();await pendingUpload;
                    assert.equal(await p.evaluate(()=>find('demo-start').body),original);
                    const caption=p.locator('.pane [data-subfigure="same"] .subfigureCaptionInput');
                    await caption.focus();
                    release();
                    await p.waitForFunction(()=>find('demo-start').body.includes('/assets/upload-'));
                    assert(await caption.evaluate(c=>c===document.activeElement));
                    await caption.blur();
                    const updated=await p.evaluate(()=>find('demo-start').body);
                    assert.match(updated,/upload-[a-f0-9]{32}\.png/);
                    assert.equal(updated.replace(/upload-[a-f0-9]{32}\.png/,'demo.png'),original);
                    await p.keyboard.press('Control+z');
                    await p.waitForFunction(body=>find('demo-start').body===body,original);
                    await p.route('**/assets/large.jpg*',async route=>{
                        const large=await p.evaluate(()=>{
                            const c=document.createElement('canvas');c.width=3200;c.height=2400;
                            return c.toDataURL('image/jpeg').split(',')[1]
                        });
                        await route.fulfill({body:Buffer.from(large,'base64'),contentType:'image/jpeg'})
                    });
                    await p.evaluate(()=>showImagePreview('/assets/large.jpg','large.jpg'));
                    await p.waitForFunction(()=>document.querySelector('.imagefull').naturalWidth===3200);
                    for(let i=0;i<4;i++){
                        await turn('右');
                        assert(await modal.evaluate(d=>{
                            const r=d.querySelector('.imagefull').getBoundingClientRect();
                            return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight+1&&d.scrollWidth<=d.clientWidth+1
                        }))
                    }
                    await p.keyboard.press('Escape');await closed();
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: immersive image preview, quarter turns, rotated download, Ctrl/Cmd+C image clipboard, object clipboard outside preview, byte-identical download, close button, Escape and backdrop (desktop/mobile)');return
        }
        if(process.argv.includes('--tree-alignment-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const parent=find('demo-start'),base=find('demo-method');
                        for(const [id,title,order,owner] of [
                            ['test-leaf','Short leaf',100,parent.id],
                            ['test-branch','A long branch title '.repeat(8),101,parent.id],
                            ['test-child','Nested child',102,'test-branch']
                        ])db.thesis.push({...base,id,title,body:'',parent:owner,order});
                        open.add(parent.id);open.delete('test-branch');renderNav();
                    });
                    if(mobile)await p.locator('#drawer').click();
                    const leaf=p.locator('#nav [data-node-id="test-leaf"]'),branch=p.locator('#nav [data-node-id="test-branch"]');
                    const check=async()=>{
                        const a=await leaf.locator('.navlabel').boundingBox(),b=await branch.locator('.navlabel').boundingBox();
                        const x=await leaf.locator('.navToggle').boundingBox(),y=await branch.locator('.navToggle').boundingBox();
                        assert(Math.abs(a.x-b.x)<1,'same-depth labels align');
                        assert.equal(x.width,y.width);assert.equal(x.width,20);
                        assert(b.height>a.height,'long title wraps');
                        assert(Math.abs(y.y-b.y)<1,'toggle aligns with first line');
                    };
                    await check();await branch.locator('.navToggle').click();await check();
                    const child=await p.locator('#nav [data-node-id="test-child"] .navlabel').boundingBox();
                    const parent=await branch.locator('.navlabel').boundingBox();
                    assert(Math.abs(child.x-parent.x-12)<1,'child keeps one level of indent');
                    await branch.locator('.navToggle').click();assert.equal(await p.locator('#nav [data-node-id="test-child"]').count(),0);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: tree label alignment, wrapped titles, nested indentation and toggle behavior on desktop/mobile');return
        }
        if(process.argv.includes('--display-math-caret-only')){
            await checkDisplayMathCaret(browser,false);await checkDisplayMathCaret(browser,true);
            console.log('PASS: display math horizontal/vertical caret entry/exit, adjacent formulas and prose editing on desktop/mobile');return
        }
        if(process.argv.includes('--inline-math-caret-only')){
            await checkInlineMathCaret(browser,false);await checkInlineMathCaret(browser,true);
            console.log('PASS: inline math caret entry, exit, adjacent formulas, pointer placement and vertical navigation on desktop/mobile');return
        }
        if(process.argv.includes('--close-second-pane-only')){await checkCloseSecondPane(browser,false);await checkCloseSecondPane(browser,true);console.log('PASS: close only secondary pane on desktop/mobile, retain primary selection');return}
        if(process.argv.includes('--object-undo-viewport-only')){await checkObjectUndoViewport(browser,false);await checkObjectUndoViewport(browser,true);console.log('PASS: figure, subfigure, table caption, cell and note undo viewport on desktop/mobile');return}
        if(process.argv.includes('--formula-undo-additions-only')){await checkFormulaUndoAdditions(browser,false);await checkFormulaUndoAdditions(browser,true);console.log('PASS: formula undo in large additions view on desktop/mobile');return}
        if(process.argv.includes('--undo-location-only')){await checkUndoViewport(browser,false);await checkUndoViewport(browser,true);await checkUndoLocation(browser,false);await checkUndoLocation(browser,true);console.log('PASS: undo and redo restore the changed paragraph, caret, scroll and object on desktop/mobile');return}
        if(process.argv.includes('--grouped-undo-only')){await checkGroupedUndo(browser,false);await checkGroupedUndo(browser,true);console.log('PASS: grouped typing, deletion, pauses, caret movement, paragraph, paste, IME, title, note undo and redo on desktop/mobile');return}
        if(process.argv.includes('--history-render-memory-only')){
            const {p,context}=await fixture(browser);
            try{
                const cdp=await context.newCDPSession(p);
                const measure=async()=>{
                    await cdp.send('HeapProfiler.collectGarbage');
                    return {...await cdp.send('Runtime.getHeapUsage'),...await cdp.send('Memory.getDOMCounters')};
                };
                await p.evaluate(()=>select('demo-method',0));
                const before=await measure();
                const content=await p.evaluate(()=>{
                    const owner='demo-method';
                    const paragraphs=Array.from({length:100},(_,i)=>'Paragraph '+i+': '+('The result is consistent with the observed data. '.repeat(4)));
                    const formulas=Array.from({length:30},(_,i)=>':::equation mem-'+i+'\n'+String.raw`\frac{\alpha_i+\beta_i}{1+x_i^2}=\sum_{k=1}^n \frac{k}{n} + \sqrt{y_i}`+'\n:::');
                    const body=[...paragraphs,...formulas].join('\n\n');
                    const entry=i=>({id:i.toString(16).padStart(40,'0')});
                    for(let i=1;i<=10;i++){
                        const old=structuredClone(db),next=structuredClone(db);
                        old.thesis.find(n=>n.id===owner).body=body;
                        next.thesis.find(n=>n.id===owner).body=body.replace('Paragraph '+i+':','Revised paragraph '+i+':');
                        const h={mode:'diff',entry:entry(i),past:next,comparison:{entry:entry(i+20),doc:old}};
                        renderHistoryDiff(historyRenderHost(h),h);
                    }
                    let nodes=0,html=0;
                    for(const host of historyRenderCache.values()){
                        const walker=document.createTreeWalker(host,NodeFilter.SHOW_ALL);while(walker.nextNode())nodes++;
                        html+=new TextEncoder().encode(host.outerHTML).length;
                    }
                    return {characters:body.length,entries:historyRenderCache.size,nodes,htmlBytes:html};
                });
                const after=await measure();
                const delta=Object.fromEntries(Object.keys(before).filter(k=>typeof before[k]==='number'&&typeof after[k]==='number').map(k=>[k,after[k]-before[k]]));
                console.log(JSON.stringify({content,before,after,delta}));
                return;
            }finally{await context.close()}
        }
        if(process.argv.includes('--history-render-cache-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const result=await p.evaluate(()=>{
                        const owner='demo-method',n=find(owner);n.body='Current text';select(owner,0);
                        const past=structuredClone(db),base=structuredClone(db);
                        past.thesis.find(x=>x.id===owner).body='Historical text $x^2$.';
                        base.thesis.find(x=>x.id===owner).body='Older text.';
                        const entry=i=>({id:i.toString(16).padStart(40,'0'),time:'2026-11-26T10:00:00Z',message:'Test'});
                        const compare=(i,previous=null)=>openTestHistory(entry(i),past,previous);
                        const diff=()=>document.querySelector('.historyPageDiff');
                        compare(1);const live=diff(),first=live.firstChild,key=historyRenderKey(panes[1].history);
                        closePane(1);
                        const detached=!live.isConnected&&!live.parentNode;
                        compare(1);const reused=diff()===live&&live.firstChild===first;
                        n.body='Changed current text';renderHistoryDiff(live,panes[1].history);
                        const updated=diff()===live&&live.firstChild!==first&&historyRenderCache.size===1&&live.textContent.includes('Changed');
                        closePane(1);n.body='Changed while closed';compare(1);
                        const reopened=diff()===live&&live.textContent.includes('while closed')&&historyRenderCache.size===1;
                        compare(1,{entry:entry(2),doc:base});const historical=diff(),historicalFirst=historical.firstChild;
                        closePane(1);compare(1,{entry:entry(2),doc:base});
                        const pairReused=diff()===historical&&historical.firstChild===historicalFirst&&historical!==live;
                        compare(1);
                        for(let i=3;i<=11;i++)compare(i);
                        const lru=historyRenderCache.size===10&&historyRenderCache.get(key)===live&&![...historyRenderCache.values()].includes(historical);
                        const countBefore=historyRenderCache.size;
                        compare(1,{entry:entry(2),doc:base});
                        const evicted=diff()!==historical&&historyRenderCache.size===countBefore;
                        closePane(1);
                        return {detached,reused,updated,reopened,pairReused,lru,evicted};
                    });
                    assert.deepEqual(result,{detached:true,reused:true,updated:true,reopened:true,pairReused:true,lru:true,evicted:true});
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: rendered history LRU, live pair replacement, closed update, live and historical diff reuse on desktop/mobile');return;
        }
        if(process.argv.includes('--history-point-only')){await checkHistoryPointDiff(browser,false);await checkHistoryPointDiff(browser,true);console.log('PASS: previous point, folded group across pagination, expanded row, initial version and live comparison on desktop/mobile');return}
        if(process.argv.includes('--subfigure-caption-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const source=':::figure cap-fig\nTotal\n\n![A](/assets/demo.png "wb-id:cap-a wb-width:40") ![B](/assets/demo.png "wb-id:cap-b wb-width:40")\n:::';
                    await p.evaluate(source=>{find('demo-start').body=source;reindex();select('demo-start',0);},source);
                    const fig=p.locator('.pane [data-object="cap-fig"]'),a=fig.locator('[data-subfigure="cap-a"]'),b=fig.locator('[data-subfigure="cap-b"]');
                    assert.deepEqual(await fig.locator('.subfigureCaptionNumber').allTextContents(),['(a)','(b)']);
                    const input=a.locator('.subfigureCaptionInput'),caption='实验 50% & x_1 (A) "B"';
                    const click=loc=>mobile?loc.tap():loc.click();
                    const assertCompactCaption=async wrap=>{
                        const metrics=await wrap.locator('.subfigureCaption').evaluate(line=>({height:line.getBoundingClientRect().height,lineHeight:parseFloat(getComputedStyle(line).lineHeight)}));
                        assert(metrics.height<=metrics.lineHeight+1,`Empty subfigure caption occupies ${metrics.height}px instead of one ${metrics.lineHeight}px line`);
                    };
                    await assertCompactCaption(a);
                    await assertCompactCaption(b);
                    await a.locator('img').evaluate(img=>img.decode());
                    await click(a.locator('.subfigureCaptionNumber'));
                    assert(await input.evaluate(x=>x===document.activeElement));
                    await input.press('Enter');
                    await assertCompactCaption(a);
                    assert.equal(await p.evaluate(()=>subfigureCaption([...find('demo-start').body.matchAll(figureImagePattern())][0][3])),null);
                    await click(input);
                    assert(await input.evaluate(x=>x===document.activeElement));
                    await p.keyboard.insertText(caption);
                    await input.press('Enter');
                    const value=()=>p.evaluate(()=>{const m=[...find('demo-start').body.matchAll(figureImagePattern())][0];return {caption:subfigureCaption(m[3]),id:figureImageId(m[3],'cap-fig',0),width:figureWidth(m[3])}});
                    assert.deepEqual(await value(),{caption,id:'cap-a',width:40});
                    await p.evaluate(()=>renderPanes());
                    assert.equal(await input.inputValue(),caption);
                    const diff=await p.evaluate(source=>{
                        const old=historyRenderedPart(visualParts(source)[0]),now=historyRenderedPart(visualParts(find('demo-start').body)[0]),h=el('div');
                        historyDiffDOM(old,now,h);
                        return {added:h.querySelector('.subfigureCaption .historyAdded')?.textContent,images:h.querySelectorAll('.historicalFigureImage').length}
                    },source);
                    assert.deepEqual(diff,{added:caption,images:2});
                    await click(a.locator('.subfigureCaptionText'));
                    await input.fill('$x_1$ 方向');
                    await input.press('Enter');
                    await a.locator('.subfigureCaptionText .katex').waitFor();
                    await click(a.locator('.subfigureCaptionText .katex'));
                    assert.equal(await input.inputValue(),'$x_1$ 方向');
                    assert(await input.evaluate(x=>x===document.activeElement));
                    await input.fill(caption);
                    await input.press('Enter');
                    await contextAt(p,a.locator('img'));
                    await p.locator('#menu').getByText('复制',{exact:true}).click();
                    await p.waitForFunction(caption=>localClipboard?.startsWith(':::subfigure')&&subfigureCaption([...localClipboard.matchAll(figureImagePattern())][0][3])===caption,caption);
                    await assertCompactCaption(b);
                    await contextAt(p,a.locator('img'));
                    await p.locator('#menu').getByText('仅显示子图编号',{exact:true}).click();
                    assert.equal((await value()).caption,'');
                    await contextAt(p,a.locator('img'));
                    await p.locator('#menu').getByText('删除子图题',{exact:true}).click();
                    assert.equal((await value()).caption,null);
                    assert.equal(await input.inputValue(),'');
                    await assertCompactCaption(a);
                    await click(a.locator('.subfigureCaptionNumber'));
                    await p.keyboard.insertText('Recreated');
                    await input.press('Enter');
                    assert.equal((await value()).caption,'Recreated');
                    assert.equal(await b.locator('.subfigureCaptionNumber').innerText(),'(b)');
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: independent child captions, encoding, editing, history diff, clipboard, number-only and read-only on desktop/mobile');return
        }
        if(process.argv.includes('--annotation-image-enter-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const source=':::figure note-fig\nCaption\n\n![A](/assets/demo.png "wb-id:note-a") ![B](/assets/demo.png "wb-id:note-b")\n:::\n';
                    await p.evaluate(source=>{find('demo-note').body=source;reindex();select('demo-start')},source);
                    const note=p.locator('.pane .inlineAnnotation[data-token="[[embed:demo-note]]"]').first(),fig=p.locator('#dialog [data-object="note-fig"]');
                    const click=loc=>mobile?loc.tap():loc.click(),open=async()=>{await click(note);await fig.waitFor()};
                    const shape=()=>fig.locator('.figureImageRow').evaluateAll(rs=>rs.map(r=>[...r.querySelectorAll('.resizeImage')].map(w=>w.dataset.subfigure)));
                    const first=fig.locator('[data-subfigure="note-a"] img'),key=mobile?'Enter':'Shift+Enter';
                    await open();await click(first);await p.keyboard.press(key);
                    assert.deepEqual(await shape(),[['note-a'],['note-b']]);
                    assert(await p.evaluate(()=>dialog.open));
                    await p.keyboard.press(key);assert.deepEqual(await shape(),[['note-a'],[],['note-b']]);
                    await p.keyboard.press('Backspace');assert.deepEqual(await shape(),[['note-a'],['note-b']]);
                    await click(fig.locator('.figureRowBreak'));await p.keyboard.press('Backspace');assert.deepEqual(await shape(),[['note-a','note-b']]);
                    await click(fig.locator('.figureImageGap'));await p.keyboard.press(key);assert.deepEqual(await shape(),[['note-a'],['note-b']]);
                    await fig.evaluate(c=>c._selectWhole());await p.keyboard.press(key);
                    assert(await p.evaluate(()=>dialog.open&&document.activeElement.matches('.part-text .richText')&&dialog.contains(document.activeElement)));
                    await p.keyboard.type('After image');
                    if(mobile)await p.evaluate(()=>closeWorkbenchDialog());else await p.keyboard.press('Enter');
                    assert.equal(await p.evaluate(()=>dialog.open),false);
                    assert.match(await p.evaluate(()=>find('demo-note').body),/After image/);
                    await open();await click(first);
                    if(!mobile){
                        await p.keyboard.press('Enter');assert.equal(await p.evaluate(()=>dialog.open),false);
                        await open();assert.deepEqual(await shape(),[['note-a'],['note-b']]);
                        await click(fig.locator('.figureRowBreak'));await p.keyboard.press('Enter');assert.equal(await p.evaluate(()=>dialog.open),false);
                        await open();assert.deepEqual(await shape(),[['note-a'],['note-b']]);
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: annotation image breaks follow editor Enter policy, save closes without layout edits, whole-object prose boundary, desktop/mobile');return
        }
        if(process.argv.includes('--figure-rows-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                const source=':::figure row-fig\nCaption\n\n![A](/assets/demo.png "wb-id:row-a")\n\n![B](/assets/demo.png "wb-id:row-b") ![C](/assets/demo.png "wb-id:row-c")\n:::';
                await p.evaluate(source=>{find('demo-start').body=source;select('demo-start',0);},source);
                const fig=p.locator('.pane [data-object="row-fig"]'),rows=fig.locator('.figureImageRow'),images=fig.locator('.resizeImage');
                const shape=()=>rows.evaluateAll(rs=>rs.map(r=>[...r.querySelectorAll('.resizeImage')].map(w=>w.dataset.subfigure)));
                const click=loc=>mobile?loc.tap():loc.click();
                assert.deepEqual(await shape(),[['row-a'],['row-b','row-c']]);
                await click(fig.locator('.figureRowBreak'));
                await p.keyboard.press('Backspace');
                assert.deepEqual(await shape(),[['row-a','row-b','row-c']]);
                const boxes=await images.evaluateAll(ws=>ws.map(w=>({x:w.offsetLeft,y:w.offsetTop,width:w.offsetWidth})));
                assert(boxes.every(b=>b.y===boxes[0].y&&b.width>0)&&boxes[2].x>boxes[1].x&&boxes[1].x>boxes[0].x);
                await click(fig.locator('.figureImageGap[data-slot="1"]'));await p.keyboard.press('Enter');
                assert.deepEqual(await shape(),[['row-a'],['row-b','row-c']]);
                await click(fig.locator('.figureRowBreak'));await p.keyboard.press('Delete');
                assert.deepEqual(await shape(),[['row-a','row-b','row-c']]);
                if(!mobile){
                    const a=fig.locator('[data-subfigure="row-a"] img'),c=fig.locator('[data-subfigure="row-c"] img');
                    await a.scrollIntoViewIfNeeded();const ab=await a.boundingBox(),cb=await c.boundingBox();
                    await p.mouse.move(ab.x+ab.width/2,ab.y+ab.height/2);await p.mouse.down();await p.mouse.move(cb.x+cb.width-2,cb.y+cb.height/2,{steps:12});await p.mouse.up();
                    assert.deepEqual(await shape(),[['row-b','row-c','row-a']]);
                }
                const b=fig.locator('[data-subfigure="row-b"]');
                const widths=()=>images.evaluateAll(ws=>Object.fromEntries(ws.map(w=>[w.dataset.subfigure,w.offsetWidth])));
                const before=await widths();
                const resize=async dx=>{
                    await click(b.locator('img'));const h=b.locator('.resizeHandle.se'),hb=await h.boundingBox(),x=hb.x+hb.width/2,y=hb.y+hb.height/2;
                    if(mobile){
                        const cdp=await context.newCDPSession(p);
                        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
                        for(let i=1;i<=8;i++)await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+dx*i/8,y}]});
                        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await cdp.detach()
                    }else{
                        await p.mouse.move(x,y);await p.mouse.down();await p.mouse.move(x+dx,y,{steps:8});await p.mouse.up()
                    }
                };
                await resize(-30);const smaller=await widths();
                assert(smaller['row-b']<before['row-b']);
                for(const id of ['row-a','row-c'])assert.equal(smaller[id],before[id]);
                const siblingSource=()=>p.evaluate(()=>[...find('demo-start').body.matchAll(figureImagePattern())].filter(m=>!m[3].includes('row-b')).map(m=>m[0]));
                const siblingsBefore=await siblingSource();
                await resize(15);const bigger=await widths();
                assert(bigger['row-b']>smaller['row-b'],JSON.stringify({mobile,before,smaller,bigger,source:await p.evaluate(()=>find('demo-start').body)}));
                for(const id of ['row-a','row-c'])assert.equal(bigger[id],before[id]);
                assert.deepEqual(await siblingSource(),siblingsBefore);
                await resize(100);const capped=await widths();
                for(const id of ['row-a','row-c'])assert.equal(capped[id],before[id]);
                assert(Math.abs(capped['row-b']-before['row-b'])<=1);
                const saved=await p.evaluate(()=>find('demo-start').body);
                await p.evaluate(()=>renderPanes());assert.equal(await rows.count(),1);
                assert.equal(await p.evaluate(()=>find('demo-start').body),saved);
                assert.deepEqual(await widths(),capped);
                const historical=await p.evaluate(()=>{const part=visualParts(find('demo-start').body)[0],h=historyRenderedPart(part);return [...h.querySelectorAll('.figureImageRow')].map(r=>[...r.children].map(w=>w.dataset.subfigure))});
                assert.deepEqual(historical,await shape());
                await p.waitForFunction(()=>!document.querySelector('.pane.activepane')?._restoringReading);
                await images.first().locator('img').scrollIntoViewIfNeeded();
                await click(images.first().locator('img'));
                assert(await images.first().evaluate(w=>w.classList.contains('selectedImage')),JSON.stringify({mobile,state:await p.evaluate(()=>({focus:document.activeElement?.className,dialog:dialog.open,selection:document.querySelector('.selectedImage')?.dataset.subfigure,menu:!$('menu').hidden}))}));
                await p.keyboard.press('Delete');
                assert.equal(await images.count(),2,JSON.stringify({mobile,focus:await p.evaluate(()=>document.activeElement?.className)}));
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: figure rows, break insertion/deletion, drag reorder, resize, persistence, history, mobile and single-image deletion');return
        }
        if(process.argv.includes('--history-moved-annotation-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const owner='demo-method',objects='\n\n:::equation move-a\nx=1\n:::\n\n:::equation move-b\ny=2\n:::';
                        const old='Alpha [[embed:move-text]] beta gamma delta.\n\nRange [[embed:move-range]] start middle [[endembed:move-range]] finish.\n\nStable [[embed:move-stable]] anchor.'+objects;
                        const next='Alpha beta gamma [[embed:move-text]] delta.\n\nRange [[embed:move-range]] start middle finish[[endembed:move-range]].\n\nInserted prefix. Stable [[embed:move-stable]] anchor.'+objects;
                        const add=(id,body,extra={})=>db.blocks.push({id,body,parent:null,level:1,order:db.blocks.length,...extra});
                        add('move-text','New text comment');add('move-range','Range comment');add('move-stable','Stable comment');
                        add('move-object','Object comment',{objectBindings:[{targetId:'move-b',floatOffset:{x:14,y:8}}]});
                        add('move-free','Free comment',{freePlacements:[{id:'move-free-place',pageId:owner,x:.8,y:180,floatOffset:{x:14,y:8}}]});
                        find(owner).body=next;reindex();select(owner,0);
                        const past=structuredClone(db);past.thesis.find(n=>n.id===owner).body=old;
                        past.blocks.find(n=>n.id==='move-text').body='Old text comment';
                        past.blocks.find(n=>n.id==='move-object').objectBindings[0].targetId='move-a';
                        past.blocks.find(n=>n.id==='move-free').freePlacements[0].y=110;
                        window.movePast=past;window.moveLive=structuredClone(db);
                        openTestHistory({id:'d'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Move test'},past);
                    });
                    const host=p.locator('.historicalPane .historyPageDiff'),records=host.locator(':scope > .historyDiffSection');
                    for(const historical of [false,true]){
                        if(historical)await p.evaluate(()=>openTestHistory({id:'e'.repeat(40),time:'2026-11-26T11:00:00Z',message:'New'},window.moveLive,{entry:{id:'d'.repeat(40)},doc:window.movePast}));
                        for(const label of ['Range comment','Object comment','Free comment']){
                            const pair=records.filter({hasText:label});assert.equal(await pair.count(),2);
                            assert.equal(await pair.first().evaluate(s=>s.classList.contains('historyRemoved')),true);
                            assert.equal(await pair.last().evaluate(s=>s.classList.contains('historyAdded')),true);
                            assert.equal(await pair.locator('.historyAnnotationJump').count(),2);
                        }
                        const stable=records.filter({hasText:'Stable comment'});assert.equal(await stable.count(),1);
                        assert.equal(await stable.evaluate(s=>s.matches('.historyAdded,.historyRemoved')),false);
                        for(const [side,label,cls] of [['old','Old text comment','historyRemoved'],['new','New text comment','historyAdded']]){
                            const record=records.filter({hasText:label});assert.equal(await record.count(),1);assert(await record.evaluate((s,c)=>s.classList.contains(c),cls));
                            await record.locator('.historyAnnotationJump').click();
                            const marker=host.locator('.historicalAnnotation[data-note-id="move-text"][data-history-side="'+side+'"]');
                            assert(await marker.evaluate(n=>n.classList.contains('networkJumpHighlight')));
                            await marker.click();assert.match(await p.locator('#dialog .historyPageDiff').innerText(),new RegExp(label));
                            await p.evaluate(()=>dialog.close());
                        }
                        for(const [index,target] of [[0,'move-a'],[1,'move-b']]){
                            await records.filter({hasText:'Object comment'}).nth(index).locator('.historyAnnotationJump').click();
                            assert(await host.locator('.historicalObject.networkJumpHighlight').evaluateAll(nodes=>nodes.map(n=>n.closest('.viewportDiffPart')._viewportPart.id)).then(ids=>ids.includes(target)));
                        }
                        assert.deepEqual(errors,[]);
                    }
                }finally{await context.close()}
            }
            console.log('PASS: moved text, range, object and free annotations, unchanged shifted anchors, old/new jumps in live and historical diff on desktop/mobile');return;
        }
        if(process.argv.includes('--history-annotation-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const owner='demo-method',old='Alpha stable [[embed:demo-note]] words.\n\nUnchanged [[embed:stable-note]] text.\n\n[[embed:standalone-old]]\n\nSame [[embed:unchanged-jump-note]]',next='Alpha stable [[embed:demo-free]] words.\n\nUnchanged [[embed:stable-note]] text.\n\n[[embed:standalone-new]]\n\nSame [[embed:unchanged-jump-note]]';
                    await p.evaluate(({owner,old,next})=>{
                        db.blocks.push({id:'stable-note',body:'Keep fresh wording here.',parent:null,level:1,order:db.blocks.length});
                        db.blocks.push({id:'unchanged-jump-note',body:'Completely unchanged note',parent:null,level:1,order:db.blocks.length});
                        db.blocks.push({id:'standalone-new',body:'Newly created note',parent:null,level:1,order:db.blocks.length});
                        const formula='\n\n:::equation diff-jump-formula\nx=1\n:::';
                        db.blocks.push({id:'object-jump-note',body:'Object location',objectBindings:[{targetId:'diff-jump-formula',floatOffset:{x:14,y:8}}],parent:null,level:1,order:db.blocks.length});
                        db.blocks.push({id:'free-jump-note',body:'Free location',freePlacements:[{id:'diff-jump-place',pageId:owner,x:.8,y:150,floatOffset:{x:14,y:8}}],parent:null,level:1,order:db.blocks.length});
                        find(owner).body=next+formula;reindex();select(owner,0);
                        const past=structuredClone(db);past.thesis.find(n=>n.id===owner).body=old+formula;past.blocks.find(n=>n.id==='stable-note').body='Keep old wording here.';
                        past.blocks=past.blocks.filter(n=>n.id!=='standalone-new');past.blocks.push({id:'standalone-old',body:'Deleted historical note',parent:null,level:1,order:past.blocks.length});
                        openTestHistory({id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},past);
                    },{owner,old,next});
                    const section=p.locator('.historyDiffSection').first(),markers=section.locator('.historicalAnnotation');
                    assert.equal(await markers.count(),6);
                    assert.deepEqual(await markers.allTextContents(),Array(6).fill('\u203b'));
                    assert.equal(await section.locator('.historicalAnnotation[data-note-id="demo-note"].historyRemoved').count(),1);
                    assert.equal(await section.locator('.historicalAnnotation[data-note-id="demo-free"].historyAdded').count(),1);
                    assert(await section.locator('.historicalAnnotation[data-note-id="standalone-new"]').evaluate(n=>!!n.closest('.historyAdded')));
                    assert(await section.locator('.historicalAnnotation[data-note-id="standalone-old"]').evaluate(n=>!!n.closest('.historyRemoved')));
                    assert.equal(await section.locator('.historicalAnnotation[data-note-id="stable-note"]').evaluate(n=>!!n.closest('.historyAdded,.historyRemoved')),false);
                    const stable=section.locator('.historicalAnnotation[data-note-id="stable-note"]');
                    assert.equal(await stable.evaluate(n=>n.classList.contains('historicalAnnotationChanged')),true);
                    const jumpFor=id=>p.locator('.historyPageDiff > .historyDiffSection').filter({has:p.locator('.historyAnnotationJump')}).filter({hasText:id});
                    for(const [label,id] of [['Newly created note','standalone-new'],['Deleted historical note','standalone-old'],['Completely unchanged note','unchanged-jump-note']]){
                        await jumpFor(label).locator('.historyAnnotationJump').click();
                        assert(await section.locator('.historicalAnnotation[data-note-id="'+id+'"]').evaluate(n=>n.classList.contains('networkJumpHighlight')));
                    }
                    const stableJump=jumpFor('Keep').locator('.historyAnnotationJump');
                    await stableJump.click();
                    assert(await stable.evaluate(n=>n.classList.contains('networkJumpHighlight')));
                    assert(await p.evaluate(()=>!!panes[1]?.history&&!dialog.open));
                    const removedJump=p.locator('.historyPageDiff > .historyDiffSection').filter({has:p.locator('.historyAnnotationJump')});
                    const removedIndex=await removedJump.evaluateAll(sections=>sections.findIndex(s=>s._viewportOwner==='demo-note'));
                    assert(removedIndex>=0);
                    await removedJump.nth(removedIndex).locator('.historyAnnotationJump').click();
                    assert(await section.locator('.historicalAnnotation[data-note-id="demo-note"]').evaluate(n=>n.classList.contains('networkJumpHighlight')));
                    await stable.click();
                    const preview=p.locator('#dialog .historyPageDiff');
                    assert.equal(await preview.locator('.historyAnnotationJump').count(),0);
                    const popup=p.locator('#dialog');
                    assert.equal(await popup.evaluate(d=>d.open&&!d.matches(':modal')&&d.classList.contains('floatingDialog')&&getComputedStyle(d).position==='fixed'),true);
                    await p.waitForFunction(()=>{const d=dialog.getBoundingClientRect(),m=document.querySelector('.historicalAnnotation[data-note-id="stable-note"]').getBoundingClientRect();return Math.abs(d.left-Math.max(8,Math.min(m.left+14,innerWidth-d.width-8)))<2&&Math.abs(d.top-Math.max(8,Math.min(m.bottom+8,innerHeight-d.height-8)))<2});
                    assert.match(await preview.locator('.historyAdded').innerText(),/fresh/);
                    assert.match(await preview.locator('.historyRemoved').innerText(),/old/);
                    assert.equal(await preview.locator('[contenteditable=true],math-field').count(),0);
                    if(!mobile){
                        const handle=await popup.locator('#dialogBody > h2').boundingBox(),before=await popup.boundingBox();
                        await p.mouse.move(handle.x+15,handle.y+10);await p.mouse.down();await p.mouse.move(handle.x-65,handle.y+10,{steps:5});await p.mouse.up();
                        assert.ok((await popup.boundingBox()).x<before.x-50);
                    }
                    await p.evaluate(()=>dialog.close());
                    const removedNote=section.locator('.historicalAnnotation[data-note-id="demo-note"]');
                    await removedNote.click();
                    assert.equal(await preview.locator('.historyDiffSection.historyRemoved').count(),1);
                    await p.evaluate(()=>dialog.close());
                    assert.doesNotMatch(await section.innerText(),/demo-note|demo-free|stable-note|standalone-/);
                    assert.equal(await markers.first().evaluate(n=>getComputedStyle(n).verticalAlign),'super');
                    await p.waitForFunction(()=>document.querySelector('.pane:not(.historicalPane) .inlineAnnotation.historyLiveAdded[data-token="[[embed:demo-free]]"]'));
                    await jumpFor('Object location').locator('.historyAnnotationJump').click();
                    assert.equal(await section.locator('.historicalObject.networkJumpHighlight').count(),1);
                    await jumpFor('Free location').locator('.historyAnnotationJump').click();
                    await p.waitForFunction(()=>dialog.open&&dialog._noteId==='free-jump-note'&&!!panes[1]?.history);
                    assert.equal(await p.evaluate(owner=>find(owner).body,owner),next+'\n\n:::equation diff-jump-formula\nx=1\n:::');
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: compact historical annotation markers, atomic ID diff, standalone notes, live mirror and read-only history on desktop/mobile');return;
        }
        if(process.argv.includes('--history-image-diff-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const mark=(id,version)=>`![${id}](/assets/demo.png?v=${version} "wb-id:${id} wb-width:50")`;
                    const fig=(version,extra=false)=>':::figure diff-fig\nCaption\n\n'+mark('changed',version)+' '+mark('unchanged','same')+(extra?'\n\n'+mark('inserted','new'):'')+'\n:::';
                    await p.evaluate(({old,now})=>{
                        const n=find('demo-method'),past=structuredClone(db);past.thesis.find(x=>x.id===n.id).body=old;
                        n.body=now;select(n.id,0);openTestHistory({id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Image replacement'},past);
                        if(!floatingToolsEnabled)toggleFloatingTools();
                    },{old:fig('old'),now:fig('new',true)});
                    const history=p.locator('.historicalPane .historyPageDiff'),old=history.locator('.historicalFigureImage.historyRemoved[data-subfigure="changed"]'),now=history.locator('.historicalFigureImage.historyAdded[data-subfigure="changed"]');
                    assert.equal(await old.count(),1);assert.equal(await now.count(),1);
                    const unchanged=history.locator('.historicalFigureImage[data-subfigure="unchanged"]');
                    assert.equal(await unchanged.count(),1);assert.equal(await unchanged.evaluate(n=>!!n.closest('.historyAdded,.historyRemoved')),false);
                    assert.equal(await history.locator('.historyAdded .historicalFigureImage[data-subfigure="inserted"]').count(),1);
                    for(const theme of ['light','dark']){
                        await p.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
                        for(const [loc,kind,opacity] of [[old,'removed','0.55'],[now,'added','1']]){
                            const style=await loc.evaluate((n,kind)=>{const c=getComputedStyle(n),probe=document.createElement('div');probe.style.color=`var(--pe-${kind}-text)`;n.append(probe);const color=getComputedStyle(probe).color;probe.remove();return {border:c.borderLeftWidth,borderColor:c.borderLeftColor,color,bg:c.backgroundColor,padding:c.paddingTop,opacity:getComputedStyle(n.querySelector('img')).opacity}},kind);
                            assert.equal(style.border,'3px');assert.equal(style.borderColor,style.color);assert.notEqual(style.bg,'rgba(0, 0, 0, 0)');assert.equal(style.padding,'4px');assert.equal(style.opacity,opacity);
                        }
                    }
                    const layout=await history.locator('.historicalFigureDiffSlot').evaluate(n=>{const [a,b]=n.children,r=n.parentElement.getBoundingClientRect(),s=n.getBoundingClientRect(),u=n.parentElement.lastElementChild.getBoundingClientRect();return {stack:b.getBoundingClientRect().top>a.getBoundingClientRect().bottom,fit:s.left>=r.left-1&&u.right<=r.right+1&&s.right<=u.left+1}});
                    assert.deepEqual(layout,{stack:true,fit:true});
                    for(const [loc,version] of [[old,'old'],[now,'new']]){
                        await loc.locator('img')[mobile?'tap':'click']();
                        assert.equal(await loc.evaluate(n=>n.classList.contains('selectedHistoricalObject')&&getComputedStyle(n).outlineWidth==='2px'&&getComputedStyle(n).borderLeftWidth==='3px'),true);
                        const copy=p.locator('#floatingTools [data-tool="\u590d\u5236"]');await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="\u590d\u5236"]').getAttribute('aria-disabled')==='false');await copy[mobile?'tap':'click']();
                        assert.match(await p.evaluate(()=>navigator.clipboard.readText()),new RegExp('demo\\.png\\?v='+version));
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: historical figure image replacements, side-specific copy, unchanged/added rows, themes and mobile layout');return;
        }

        if(process.argv.includes('--readonly-range-copy-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const inline='Alpha $a^2$ [[cite:JHTDB]] [[ref:demo-start]] Omega';
                    await p.evaluate(inline=>{
                        const m=newTableData(1,1);m.cells[0].text='Cell $c^2$ [[ref:demo-start]]';m.note='Note $n^2$';
                        db.assetPaths={'demo.png':'C:/example/demo.png'};
                        find('demo-method').body=inline+'\n\n:::equation eq-readonly\nx^2\n:::\n\n:::figure fig-readonly\nCaption $b^2$\n\n![Demo](/assets/demo.png "wb-id:subfig-readonly")\n:::\n\n:::table tab-readonly\nTable $t^2$\n\n'+tablePrefix+JSON.stringify(m)+'\n:::\n\nEnd';
                        select('demo-method',0);if(!floatingToolsEnabled)toggleFloatingTools()
                    },inline);
                    const selectRange=async(selector,contents=true)=>p.locator(selector).first().evaluate((node,contents)=>{
                        document.activeElement?.blur();const r=document.createRange();
                        if(contents)r.selectNodeContents(node);else r.selectNode(node);
                        getSelection().removeAllRanges();getSelection().addRange(r)
                    },contents);
                    const payload=raw=>raw.replace(/\r\n/g,'\n').split('\n\n<!-- PaperEditer-object-transfer-v1:')[0];
                    async function nativeCopy(){
                        return p.evaluate(()=>{
                            const d=new DataTransfer(),e=new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:d});
                            document.body.dispatchEvent(e);
                            return {handled:e.defaultPrevented,raw:d.getData('text/plain')}
                        })
                    }
                    const copyButton=p.locator('#floatingTools [data-tool="\u590d\u5236"]');
                    async function copyCheck(selector,check,{contents=true,toolbar=false}={}){
                        await selectRange(selector,contents);const result=await nativeCopy();
                        assert.equal(result.handled,true,selector+' '+JSON.stringify(result));check(payload(result.raw),result.raw);
                        if(!mobile){
                            await p.evaluate(()=>navigator.clipboard.writeText('stale'));
                            await p.keyboard.press('Control+c');const raw=await p.evaluate(()=>navigator.clipboard.readText());check(payload(raw),raw)
                        }
                        if(toolbar){
                            await selectRange(selector,contents);
                            await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="\u590d\u5236"]').getAttribute('aria-disabled')==='false');
                            await copyButton[mobile?'tap':'click']();const raw=await p.evaluate(()=>navigator.clipboard.readText());check(payload(raw),raw)
                        }
                        return result.raw
                    }
                    const includes=(...values)=>(text)=>{for(const value of values)assert(text.includes(value),JSON.stringify({value,text}))};
                    const checkInline=text=>assert.equal(text,inline);
                    const checkAll=(text,raw)=>{
                        includes(':::equation ','x^2',':::figure ','/assets/demo.png','Caption $b^2$',':::table ','Table $t^2$','Cell $c^2$','Note $n^2$','[[cite:JHTDB]]','[[ref:demo-start]]','End')(text);
                        assert(raw.includes('PaperEditer-object-transfer-v1'),raw)
                    };
                    const live='.pane:not(.historicalPane) .visualDocument';
                    await copyCheck(live+' .part-text .richText',checkInline,{toolbar:true});
                    await copyCheck(live+' .part-figure .richText',includes('Caption $b^2$'));
                    await copyCheck(live+' .part-table .tableCaption',includes('Table $t^2$'));
                    await copyCheck(live+' .part-table [data-cell] .richText',includes('Cell $c^2$','[[ref:demo-start]]'));
                    await copyCheck(live+' .part-table .academicTableNote',includes('Note $n^2$'));
                    await copyCheck(live+' .visualBody',checkAll);
                    await p.evaluate(()=>{
                        const past=structuredClone(db);past.thesis.find(n=>n.id==='demo-method').body=past.thesis.find(n=>n.id==='demo-method').body.replace('x^2','x^1');
                        openTestHistory({id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Clipboard audit'},past)
                    });
                    const history='.historicalPane .historyPageDiff';
                    await copyCheck(history+' .historicalMarkdown',checkInline,{toolbar:true});
                    // The range may begin/end inside KaTeX's rendered descendants.
                    await p.locator(history+' .historicalMarkdown .historicalMath').first().evaluate(atom=>{
                        const r=document.createRange(),walker=document.createTreeWalker(atom,NodeFilter.SHOW_TEXT),text=walker.nextNode();
                        r.setStart(text,0);r.setEnd(text,text.length);getSelection().removeAllRanges();getSelection().addRange(r)
                    });
                    const inside=await nativeCopy();assert.equal(payload(inside.raw),'$a^2$');
                    await copyCheck(history+' .historyRemoved .historicalObject',includes(':::equation ','x^1'),{contents:false});
                    await copyCheck(history+' .historyAdded .historicalObject',includes(':::equation ','x^2'),{contents:false});
                    await copyCheck(history+' .historicalObject:has(.figureImageRows) .historicalMarkdown',includes('Caption $b^2$'));
                    await copyCheck(history+' .tableCaption .historicalMarkdown',includes('Table $t^2$'));
                    await copyCheck(history+' [data-cell] .historicalMarkdown',includes('Cell $c^2$','[[ref:demo-start]]'));
                    await copyCheck(history+' .academicTableNote .historicalMarkdown',includes('Note $n^2$'));
                    const copied=await copyCheck(history+' .historyDiffSection',checkAll);
                    await p.locator(history).evaluate(h=>h.classList.add('historyAdditionsOnly'));
                    await copyCheck(history+' .historyDiffSection',(text,raw)=>{checkAll(text,raw);assert(!text.includes('x^1'),text)});
                    await p.locator(history).evaluate(h=>h.classList.remove('historyAdditionsOnly'));
                    await p.evaluate(raw=>{
                        getSelection().removeAllRanges();select('demo-start',0);
                        const a=document.querySelector('.pane:not(.historicalPane) .part-text .richText');a.focus();
                        const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r);
                        const d=new DataTransfer();d.setData('text/plain',raw);a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}))
                    },copied);
                    const pasted=await p.evaluate(()=>find('demo-start').body);checkAll(pasted,copied);
                    assert.deepEqual(errors,[])
                }finally{await context.close()}
            }
            console.log('PASS: native, keyboard and toolbar read-only range copy, historical atomic source and structured paste, desktop/mobile');return
        }
        if(process.argv.includes('--readonly-object-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile,null,null,true);
                try{
                    const click=mobile?'tap':'click';
                    const body='Inline $a^2$. [[embed:demo-note]]\n\n:::equation eq-readonly\nx^2\n:::\n\n:::figure fig-readonly\nFigure\n\n![Demo](/assets/demo.png "wb-width:70 wb-id:subfig-readonly")\n:::\n\n:::table tab-readonly\nTable\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n:::';
                    await p.evaluate(body=>{find('demo-method').body=body;find('demo-note').body=':::equation eq-note-readonly\nz^3\n:::';select('demo-method',0);if(!floatingToolsEnabled)toggleFloatingTools()},body);
                    const copyButton=p.locator('#floatingTools [data-tool="\u590d\u5236"]');
                    const copy=async pattern=>{await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="\u590d\u5236"]').getAttribute('aria-disabled')==='false');await copyButton[click]();assert.match(await p.evaluate(()=>navigator.clipboard.readText()),pattern)};
                    const eq=p.locator('.visualCard.part-equation .partLabel');await eq[click]();assert.equal(await p.locator('.visualCard.part-equation.selectedObject').count(),1);await copy(/x\^2/);
                    const img=p.locator('.visualCard.part-figure .resizeImage img');await img[click]();assert.equal(await p.locator('.resizeImage.selectedImage').count(),1);await copy(/:::subfigure/);
                    const table=p.locator('.visualCard.part-table .partLabel');await table[click]();assert.equal(await p.locator('.visualCard.part-table.selectedObject').count(),1);await copy(/:::table/);
                    await p.keyboard.press('Delete');assert.equal(await p.evaluate(()=>find('demo-method').body),body);
                    await p.evaluate(()=>{const past=structuredClone(db);past.thesis.find(n=>n.id==='demo-method').body=past.thesis.find(n=>n.id==='demo-method').body.replace('x^2','x^1');openTestHistory({id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Object selection'},past)});
                    const history=p.locator('.historicalPane .historyPageDiff');
                    for(const [selector,pattern] of [['.historyRemoved .historicalObject',/x\^1/],['.historyAdded .historicalObject',/x\^2/],['.historicalFigureImage',/:::subfigure/],['.historicalObject:has(table)',/:::table/],['.historicalMarkdown .historicalMath',/a\^2/]]){
                        const object=history.locator(selector).first();await object[click]();assert.equal(await history.locator('.selectedHistoricalObject').count(),1);await copy(pattern);
                        if(!mobile){await p.evaluate(()=>navigator.clipboard.writeText('stale'));await p.keyboard.press('Control+c');assert.match(await p.evaluate(()=>navigator.clipboard.readText()),pattern)}
                        await p.keyboard.press('Delete');assert.equal(await p.evaluate(()=>find('demo-method').body),body)
                    }
                    await history.locator('.historicalAnnotation[data-note-id="demo-note"]').first()[click]();
                    await p.locator('#dialog .historicalObject').first()[click]();await copy(/z\^3/);
                    await p.evaluate(()=>dialog.close());
                    assert.equal(await p.locator('.historyPreview [contenteditable=true],.historyPreview math-field').count(),0);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: selectable and copyable read-only objects on current, diff and annotation pages, desktop/mobile');return;
        }
        if(process.argv.includes('--history-copy-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const n=find('demo-method'),past=structuredClone(db);
                        past.thesis.find(x=>x.id===n.id).body='Shared text old wording.';
                        n.body='Shared text new wording.';select(n.id,0);
                        openTestHistory({id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Copy test'},past);
                        if(!floatingToolsEnabled)toggleFloatingTools();
                    });
                    const history=p.locator('.historicalPane .historyPageDiff'),added=history.locator('.historyAdded').first();
                    const selectText=async locator=>locator.evaluate(node=>{const r=document.createRange();r.selectNodeContents(node);getSelection().removeAllRanges();getSelection().addRange(r);return getSelection().toString()});
                    const expected=await selectText(added);assert.match(expected,/new/);
                    const copyButton=p.locator('#floatingTools [data-tool="\u590d\u5236"]');
                    await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="\u590d\u5236"]').getAttribute('aria-disabled')==='false');
                    await p.evaluate(()=>navigator.clipboard.writeText('stale'));
                    if(!mobile){await p.keyboard.press('Control+c');assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),expected)}
                    await selectText(added);await copyButton[mobile?'tap':'click']();
                    assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),expected);
                    const removed=history.locator('.historyRemoved').first(),old=await selectText(removed);assert.match(old,/old/);
                    if(!mobile){await removed.click({button:'right'});await p.locator('#menu button').first().click();assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),old)}
                    assert.equal(await p.locator('.historicalPane [contenteditable=true],.historicalPane math-field').count(),0);
                    if(!mobile){
                        await p.evaluate(()=>{
                            const newer=structuredClone(db),older=structuredClone(db);
                            openTestHistory({id:'b'.repeat(40),time:'2026-11-27T10:00:00Z',message:'Named historical target',tag:{name:'Named version'}},newer,{entry:{id:'a'.repeat(40)},doc:older});
                        });
                        const id=p.locator('.historicalPane .paneVersionId');
                        await id.dblclick();
                        assert.equal(await p.evaluate(()=>getSelection().toString()),'bbbbbbbb');
                        await p.evaluate(()=>navigator.clipboard.writeText('stale'));
                        await p.keyboard.press('Control+c');
                        assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),'bbbbbbbb');
                        assert.equal(await p.evaluate(()=>getSelection().toString()),'bbbbbbbb');
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: read-only diff selection copy, keyboard, context menu, native version ID copy and mobile toolbar');return;
        }
        if(process.argv.includes('--history-new-paragraph-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const n=find('demo-method');n.body='Original paragraph.\n\nOther paragraph.';select(n.id,0);
                        const past=structuredClone(db);past.thesis.find(x=>x.id===n.id).body='Original paragraph.\n\nOther paragraph.';
                        openTestHistory({id:'f'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},past);
                        active=0;renderPanes();
                    });
                    const area=p.locator('.pane:not(.historicalPane) .richText').first();
                    await area.press('End');await area.press('Enter');await p.keyboard.insertText('NEW paragraph.');
                    const marked=()=>p.evaluate(()=>[...(CSS.highlights.get('paper-history-added')||[])].map(r=>r.toString()).join('|'));
                    await p.waitForFunction(()=>historyDiffTimer!==null&&[...(CSS.highlights.get('paper-history-added')||[])].some(r=>r.toString().includes('NEW')));
                    await p.waitForFunction(()=>historyDiffTimer===null);
                    await p.waitForFunction(()=>[...(CSS.highlights.get('paper-history-added')||[])].some(r=>r.toString().includes('NEW')));
                    assert.match(await marked(),/NEW paragraph/);assert.doesNotMatch(await marked(),/Other/);assert.doesNotMatch(await marked(),/Original/);
                    const lineNumbers=()=>p.evaluate(mobile=>{
                        const panes=[...document.querySelectorAll('#panes > .pane')];
                        // Measure the history page at its visible mobile width while
                        // keeping the original editing host intact for the next edit.
                        if(mobile){panes[0].classList.remove('activepane');panes[1].classList.add('activepane')}
                        try{
                            updateViewportLines();
                            return panes.map(pane=>[...pane.querySelectorAll('.viewportLineNumber[data-viewport-owner="demo-method"]')].flatMap(n=>n.dataset.viewportLine.split(',')).map(Number).filter(Number.isFinite));
                        }finally{if(mobile){panes[1].classList.remove('activepane');panes[0].classList.add('activepane')}}
                    },mobile);
                    let [left,right]=await lineNumbers();assert.equal(left.length,3);assert.deepEqual(right,left);
                    assert.equal(await area.count(),1);
                    await area.press('End');await area.press('Enter');await p.keyboard.insertText('SECOND paragraph.');
                    await p.waitForFunction(()=>historyDiffTimer===null&&[...(CSS.highlights.get('paper-history-added')||[])].some(r=>r.toString().includes('SECOND')));
                    assert.match(await marked(),/NEW paragraph/);assert.match(await marked(),/SECOND paragraph/);
                    [left,right]=await lineNumbers();assert.equal(left.length,4);assert.deepEqual(right,left);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: new paragraphs retain live diff marks after debounce on desktop/mobile');return;
        }
        if(process.argv.includes('--ime-only')){
            const {p,context,errors}=await fixture(browser,false);
            try{
                await p.evaluate(()=>{
                    const n=find('demo-method');n.body='Alpha $x$ omega.\n';select(n.id,0);
                    const past=structuredClone(db);past.thesis.find(x=>x.id===n.id).body='Alpha $x$ old.\n';
                    openTestHistory({id:'f'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},past);
                    active=0;renderPanes();undoStack=[];
                    const area=document.querySelector('.pane:not(.historicalPane) .richText');
                    area.focus();getSelection().collapse(area.querySelector('p').lastChild,7);
                    window.imeHost=area;window.imeEnded=0;
                    area.addEventListener('compositionend',()=>window.imeEnded++);
                });
                const cdp=await context.newCDPSession(p);
                const raw=()=>p.evaluate(()=>find('demo-method').body);
                const compose=text=>cdp.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length});
                for(let i=0;i<12;i++){
                    const before=await raw();
                    const ended=await p.evaluate(()=>window.imeEnded);
                    for(const text of ['b','bi','bia','biao']){
                        await compose(text);
                        assert.equal(await raw(),before);
                        assert(await p.evaluate(()=>editorComposing&&document.activeElement===imeHost&&imeHost.isConnected));
                    }
                    if(i===0){await p.waitForTimeout(2400);assert.equal(await raw(),before);assert.equal(await p.evaluate(()=>window.imeEnded),ended)}
                    await cdp.send('Input.insertText',{text:'\u8868'});
                    await p.waitForFunction(before=>find('demo-method').body!==before,before);
                    assert.equal(await raw(),before.replace(/ omega\.(\u8868*)/,' omega.$1\u8868'));
                    assert.equal(await p.evaluate(()=>window.imeEnded),ended+1);
                }
                await p.waitForFunction(()=>historyDiffTimer===null);
                assert(await p.evaluate(()=>document.activeElement===imeHost&&imeHost.isConnected&&!editorComposing));
                assert.equal(await p.evaluate(()=>undoStack.length),12);
                assert.deepEqual(errors,[]);
            }finally{await context.close()}
            console.log('PASS: native Chromium IME, repeated composition, committed-only model, diff and undo');return;
        }
        if(process.argv.includes('--history-live-incremental-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const n=find('demo-method');n.body='Alpha fresh omega.\n\nMath $x$ here.\n\nUnchanged $a+b$ paragraph.\n\nOther changed $y$ paragraph.';
                        const past=structuredClone(db);past.thesis.find(x=>x.id===n.id).body=n.body.replace('fresh','old').replace('$y$','$z$');
                        select(n.id,0);openTestHistory({id:'f'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},past);
                        active=0;renderPanes();
                        window.diffParts=()=>[...document.querySelectorAll('.historyPageDiff .viewportDiffPart')].filter(g=>g.parentElement._viewportOwner===n.id&&g._viewportIndex>=0);
                        window.originalParts=diffParts();window.originalMath=math;window.mathCalls=0;
                        math=(...args)=>{window.mathCalls++;return window.originalMath(...args)};
                    });
                    const marks=()=>p.evaluate(()=>[...(CSS.highlights.get('paper-history-added')||[])].map(r=>r.toString()).join('|'));
                    await p.waitForFunction(()=>CSS.highlights.get('paper-history-added')?.size>0);
                    const area=p.locator('.pane:not(.historicalPane) .richText').first();
                    // New typing is green immediately, whether inside a green
                    // run or surrounded by unchanged prose.
                    await area.focus();await area.fill('Alpha freNEWsh omega END.');
                    await p.waitForFunction(()=>historyDiffTimer!==null&&[...(CSS.highlights.get('paper-history-added')||[])].map(r=>r.toString()).join('').includes('NEW'));
                    assert.match(await marks(),/END/);assert.doesNotMatch(await marks(),/Alpha|omega/);
                    await p.evaluate(()=>{
                        const field=document.querySelector('.pane:not(.historicalPane) math-field');field.value='x^2';field.dispatchEvent(new Event('input',{bubbles:true}));
                    });
                    await p.waitForFunction(()=>historyDiffTimer!==null&&document.querySelector('.pane:not(.historicalPane) .inlineMathAtom')?.classList.contains('historyLiveAdded'));
                    assert(await p.evaluate(()=>diffParts()[0]===originalParts[0]&&diffParts()[1]===originalParts[1]&&mathCalls===0));
                    await p.waitForFunction(()=>historyDiffTimer===null&&diffParts()[1]!==originalParts[1]);
                    assert(await p.evaluate(()=>diffParts()[0]!==originalParts[0]&&diffParts()[2]===originalParts[2]&&diffParts()[3]===originalParts[3]&&mathCalls===2));
                    // A restored historical value is green provisionally, then
                    // the completed comparison clears its highlight.
                    await p.evaluate(()=>{const field=document.querySelector('.pane:not(.historicalPane) math-field');field.value='x';field.dispatchEvent(new Event('input',{bubbles:true}))});
                    await p.waitForFunction(()=>historyDiffTimer!==null&&document.querySelector('.pane:not(.historicalPane) .inlineMathAtom')?.classList.contains('historyLiveAdded'));
                    await p.waitForFunction(()=>historyDiffTimer===null&&!document.querySelector('.pane:not(.historicalPane) .inlineMathAtom')?.classList.contains('historyLiveAdded'));
                    assert(await p.evaluate(()=>diffParts()[2]===originalParts[2]&&diffParts()[3]===originalParts[3]));
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: immediate new prose and formula marks, debounced correction, reuse unchanged and changed formula paragraphs on desktop/mobile');return;
        }
        if(process.argv.includes('--history-idle-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const n=find('demo-method');n.body='Original paragraph.';select(n.id,0);
                        const past=structuredClone(db);
                        openTestHistory({id:'f'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},past);
                        active=0;renderPanes();
                        window.initialDiff=document.querySelector('.historyPageDiff').firstChild;
                        window.initialDiffHost=document.querySelector('.historyPageDiff');window.initialRenderCacheSize=historyRenderCache.size;
                    });
                    const area=p.locator('.pane:not(.historicalPane) .richText').first();
                    await area.focus();await area.fill('Original paragraph. First edit');
                    await p.waitForTimeout(1200);
                    await area.focus();await area.fill('Original paragraph. Final edit');
                    await p.waitForTimeout(1200);
                    assert(await p.evaluate(()=>document.querySelector('.historyPageDiff').firstChild===window.initialDiff));
                    assert(!(await p.locator('.historyPageDiff').textContent()).includes('Final edit'));
                    await p.waitForFunction(()=>document.querySelector('.historyPageDiff').textContent.includes('Final edit')&&historyDiffTimer===null);
                    assert(await p.evaluate(()=>document.querySelector('.historyPageDiff')===window.initialDiffHost&&historyRenderCache.size===window.initialRenderCacheSize));
                    await p.waitForFunction(()=>[...(CSS.highlights.get('paper-history-added')||[])].map(r=>r.toString()).join('').includes('Final edit'));
                    await area.focus();await area.fill('Original paragraph. Pending edit');
                    await p.evaluate(()=>document.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true})));
                    await p.waitForTimeout(2400);
                    assert(!(await p.locator('.historyPageDiff').textContent()).includes('Pending edit'));
                    await p.evaluate(()=>document.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true})));
                    await p.waitForFunction(()=>document.querySelector('.historyPageDiff').textContent.includes('Pending edit'));
                    await area.focus();await area.fill('Original paragraph. Last edit');
                    await p.evaluate(()=>closePane(1));
                    assert(await p.evaluate(()=>historyDiffTimer===null));
                    assert.equal(await p.locator('.historyPageDiff').count(),0);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: idle live diff, mirrored highlight, IME and pane closure on desktop/mobile');return;
        }
        if(process.argv.includes('--equation-reference-paste-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        find('demo-start').body='Cross chapter [[eqref:move-eq]] and [[cite:move-eq]].';
                        find('demo-method').body='Destination [[ref:move-eq]] text.\n\n:::equation move-eq\nx^2+y^2\n:::\n\nTail.';
                        find('demo-note').body='Note [[eqref:move-eq]].';
                        select('demo-method',0);active=0;renderPanes();
                    });
                    const doc=p.locator('.pane .visualDocument').first(),area=doc.locator('.part-text .richText').first();
                    const transfer=type=>doc.locator('[data-object="move-eq"]').evaluate((card,type)=>{
                        card._selectWhole();const root=card.closest('.visualDocument'),d=new DataTransfer();
                        root.dispatchEvent(new ClipboardEvent(type,{bubbles:true,cancelable:true,clipboardData:d}));return d.getData('text/plain')
                    },type);
                    const paste=(raw,blank=false)=>area.evaluate((a,{raw,blank})=>{
                        a.focus();const r=document.createRange();
                        if(blank){const b=document.createElement('div');b.append(document.createElement('br'));a.append(b);r.setStart(b,0)}
                        else{r.selectNodeContents(a.querySelector('p'));r.collapse(false)}
                        r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r);
                        const d=new DataTransfer();d.setData('text/plain',raw);a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}));
                    },{raw,blank});
                    const read=()=>p.evaluate(()=>({body:find('demo-method').body,other:find('demo-start').body,note:find('demo-note').body,exists:!!resolve('move-eq')}));
                    const copy=await transfer('copy');assert(!copy.includes('move-eq'));await paste(copy);
                    assert((await read()).exists);assert.match((await read()).other,/\[\[eqref:move-eq\]\]/);
                    const cut=await transfer('cut');assert.match(cut,/:::equation move-eq/);await paste(cut,true);
                    assert((await read()).exists);assert.match((await read()).other,/\[\[eqref:move-eq\]\]/);
                    const cutAgain=await transfer('cut');const before=await read();assert(!before.exists);await paste(cutAgain);
                    const result=await read();assert(!result.exists);
                    assert.match(result.body,/Destination \$x\^2\+y\^2\$ text/);assert.equal((result.body.match(/\$x\^2\+y\^2\$/g)||[]).length,3);
                    assert.equal(result.other,'Cross chapter $x^2+y^2$ and [[cite:move-eq]].');assert.equal(result.note,'Note $x^2+y^2$.');
                    assert.equal(await doc.locator('[data-token="[[ref:move-eq]]"]').count(),0);
                    assert.equal(await area.locator('.inlineMathAtom').count(),3);
                    await p.evaluate(()=>undo(false));assert.deepEqual(await read(),before);
                    await p.evaluate(()=>undo(true));assert.deepEqual(await read(),result);
                    // The mixed-range clipboard handler must perform the same
                    // conversion, including another open copy of the chapter.
                    await p.evaluate(()=>{undo(false);undo(false);panes.push(makePane({id:'demo-start',edit:false}));active=0;renderPanes()});
                    assert((await read()).exists);
                    const moved=await transfer('cut');
                    await area.evaluate((a,raw)=>{
                        a.focus();const r=document.createRange();r.selectNode(a.querySelector('.inlineMathAtom'));
                        getSelection().removeAllRanges();getSelection().addRange(r);
                        const d=new DataTransfer();d.setData('text/plain',raw);a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}));
                    },moved);
                    assert(!((await read()).exists));assert.equal((await read()).other,result.other);
                    const second=p.locator('#panes > .pane').nth(1);
                    assert.equal(await second.locator('[data-token="[[eqref:move-eq]]"],[data-token="[[ref:move-eq]]"],[data-object="move-eq"]').count(),0);
                    await p.evaluate(()=>{panes.splice(1);active=0;renderPanes()});
                    await p.evaluate(()=>select('demo-start',0));
                    assert.equal(await p.locator('.pane .visualDocument').first().locator('.inlineMathAtom').count(),1);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: moved equation references convert with inline paste; copy, standalone ID, cross-chapter and note refs, undo/redo on desktop/mobile');return;
        }
        if(process.argv.includes('--math-diff-paste-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const n=find('demo-method');n.body='Text $y$ here.\n\n:::equation eq-math-diff\ny\n:::\n\nDestination';select(n.id,0);
                        const past=structuredClone(db);past.thesis.find(x=>x.id===n.id).body=n.body.replace('$y$','$x$').replace('\ny\n','\nx\n');
                        openTestHistory({id:'f'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},past);
                        active=0;renderPanes();
                    });
                    const live=p.locator('.pane:not(.historicalPane)'),inline=live.locator('.inlineMathAtom'),eq=live.locator('[data-object="eq-math-diff"]');
                    await p.waitForFunction(()=>document.querySelector('.inlineMathAtom.historyLiveAdded')&&document.querySelector('[data-object="eq-math-diff"].historyLiveAdded'));
                    await p.evaluate(()=>{
                        window.oldDiff=document.querySelector('.historyPageDiff').firstChild;
                        for(const f of document.querySelectorAll('.pane:not(.historicalPane) math-field')){f.value='z^2';f.dispatchEvent(new Event('input',{bubbles:true}))}
                    });
                    await p.waitForTimeout(150);
                    assert(await p.evaluate(()=>historyDiffTimer!==null&&document.querySelector('.historyPageDiff').firstChild===window.oldDiff));
                    assert.equal(await inline.evaluate(a=>a.classList.contains('historyLiveAdded')),true);
                    assert.equal(await eq.evaluate(a=>a.classList.contains('historyLiveAdded')),true);
                    await p.waitForFunction(()=>historyDiffTimer===null&&document.querySelector('.historyPageDiff').firstChild!==window.oldDiff);
                    await p.waitForFunction(()=>document.querySelector('.inlineMathAtom.historyLiveAdded')&&document.querySelector('[data-object="eq-math-diff"].historyLiveAdded'));
                    await p.evaluate(()=>closePane(1));
                    const areas=live.locator('.part-text .richText'),dest=areas.last();
                    const raw=await eq.evaluate(c=>c._part.raw);
                    await dest.evaluate((a,raw)=>{
                        a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r);
                        const d=new DataTransfer();d.setData('text/plain',raw);a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}));
                    },raw);
                    assert.equal(await dest.locator('.inlineMathAtom math-field').evaluate(f=>f.value),'z^2');
                    assert.equal(await live.locator('.part-equation').count(),1);
                    // A blank paragraph in a prose host is a standalone destination.
                    await dest.evaluate(a=>{
                        const blank=document.createElement('div');blank.append(document.createElement('br'));a.append(blank);a.focus();const r=document.createRange();r.setStart(blank,0);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r);
                        const d=new DataTransfer();d.setData('text/plain','$a+b$');a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}));
                    });
                    assert.equal(await live.locator('.part-equation').count(),2);
                    assert.equal(await live.locator('.part-equation math-field').last().evaluate(f=>f.value),'a+b');
                    assert.match(await p.evaluate(()=>find('demo-method').body),/Destination\$z\^2\$/);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: formula highlight survives idle diff, whole equation to inline, inline to blank standalone line on desktop/mobile');return;
        }
        if(process.argv.includes('--history-mirror-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const owner='demo-method',old='Alpha old omega.\n\nMath $x$ here.\n\n:::equation eq-mirror\nx\n:::\n\nDeleted paragraph.\n\nUnchanged.',next='Alpha fresh omega.\n\nMath $y$ here.\n\n:::equation eq-mirror\ny\n:::\n\nAdded paragraph.\n\nUnchanged.';
                    await p.evaluate(({owner,old,next})=>{
                        const n=find(owner);n.body=next;n.title='New title';select(owner,0);
                        const past=structuredClone(db),previous=past.thesis.find(n=>n.id===owner);previous.body=old;previous.title='Old title';
                        openTestHistory({id:'f'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},past);
                    },{owner,old,next});
                    const marks=()=>p.evaluate(()=>[...(CSS.highlights.get('paper-history-added')||[])].map(r=>r.toString()).join('|'));
                    await p.waitForFunction(()=>CSS.highlights.get('paper-history-added')?.size>0);
                    assert.match(await marks(),/fresh/);assert.match(await marks(),/Added/);assert.doesNotMatch(await marks(),/Alpha|omega|Deleted|Unchanged/);
                    assert.equal(await p.locator('.pane:not(.historicalPane) .inlineMathAtom.historyLiveAdded').count(),1);
                    assert.equal(await p.locator('.pane:not(.historicalPane) .part-equation.historyLiveAdded').count(),1);
                    assert.equal(await p.locator('.pane:not(.historicalPane) .editableTitle.historyLiveAdded').count(),1);
                    assert.equal(await p.evaluate(owner=>find(owner).body,owner),next);
                    // Historical-to-historical comparison: never mark the live pane,
                    // even when the selected historical version exactly matches it.
                    await p.evaluate(({owner,old})=>{
                        const selected=structuredClone(db),base=structuredClone(db);base.thesis.find(n=>n.id===owner).body=old;
                        openTestHistory({id:'e'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},selected,{entry:null,doc:base});
                    },{owner,old});
                    await p.waitForFunction(()=>!CSS.highlights.has('paper-history-added')&&!document.querySelector('.historyLiveAdded'));
                    assert.match((await p.locator('.historyPageDiff .historyAdded').allTextContents()).join(' '),/fresh/);
                    await p.evaluate(()=>{panes[1].history.past=panes[1].history.comparison.doc;panes[1].history.comparison=null;renderPanes()});
                    await p.waitForFunction(()=>CSS.highlights.has('paper-history-added'));
                    await p.evaluate(()=>closePane(1));
                    await p.waitForFunction(()=>!CSS.highlights.has('paper-history-added')&&!document.querySelector('.historyLiveAdded'));
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: mirrored live comparison only, text, inline math, objects, title, history-only isolation and cleanup on desktop/mobile');return;
        }
        if(process.argv.includes('--history-layout-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const result=await p.evaluate(()=>{
                        const owner='demo-method',same='\u8131\u79bb\u58c1\u9762\u540e\u5fae\u6c14\u6ce1\u968f\u6db2\u76f8\u6d41\u52a8\u3002'.repeat(12);
                        const old=structuredClone(db),next=structuredClone(db);
                        old.thesis.find(n=>n.id===owner).body=same+'\n\nStable prefix. Old wording. Stable suffix.\n\n:::equation eq-layout\nx\n:::';
                        next.thesis.find(n=>n.id===owner).body=same+'\n\nStable prefix. New $y$ wording. Stable suffix.\n\n:::equation eq-layout\ny\n:::\n\n'+same;
                        select(owner,0);openTestHistory({id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},next,{entry:null,doc:old});
                        updateViewportLines();
                        const page=document.querySelector('.historicalPane .page'),groups=[...page.querySelectorAll('.viewportDiffPart')];
                        const first=groups[0],last=groups.at(-1),mixed=groups[1];
                        function check(group){
                            const node=group.querySelector('.historicalMarkdown p').firstChild,r=document.createRange();r.selectNodeContents(node);
                            const rows=[...r.getClientRects()].filter(r=>r.width>.1&&r.height>0).length;
                            const marks=[...page.querySelectorAll('.viewportLineNumber')].filter(n=>n.dataset.viewportPart===String(group._viewportIndex));
                            return {rows,marks:marks.map(n=>n.dataset.viewportLine),cached:!!group._viewportBaseline};
                        }
                        const baseline=mixed._viewportBaseline;
                        updateViewportLines();
                        return {first:check(first),last:check(last),cached:!!baseline&&baseline===mixed._viewportBaseline,added:[...mixed.querySelectorAll('.historyAdded')].map(n=>n.textContent).join(''),removed:[...mixed.querySelectorAll('.historyRemoved')].map(n=>n.textContent).join(''),numbers:[...page.querySelectorAll('.viewportLineNumber')].flatMap(n=>n.dataset.viewportLine.split(',')).map(Number).filter(Number.isFinite)};
                    });
                    for(const part of [result.first,result.last]){assert(part.rows>1);assert.equal(part.marks.length,part.rows);assert(part.marks.every(x=>!x.includes(',')));assert.equal(part.cached,false)}
                    assert.equal(result.cached,true);assert.match(result.added,/New/);assert.match(result.removed,/Old/);assert.doesNotMatch(result.added+result.removed,/Stable prefix|Stable suffix/);
                    assert.deepEqual(result.numbers,Array.from({length:result.numbers.length},(_,i)=>i+1));assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: historical CJK wrapping, unchanged/added visual rows, inline math diff and cached mixed baseline on desktop/mobile');return;
        }
        if(process.argv.includes('--page-lines-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const root=find('demo-start'),child=find('demo-method');
                        root.body='First paragraph.\n\nSecond paragraph.';child.body='Child paragraph.';
                        db.thesis.push({...child,id:'demo-sibling',title:'Sibling',body:'Sibling paragraph.',order:child.order+1});
                        select(root.id,0);
                        const past=structuredClone(db);past.thesis.find(n=>n.id===root.id).body='Removed paragraph.\n\nFirst paragraph.\n\nSecond paragraph.';
                        openTestHistory({id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},past);
                    });
                    const read=()=>p.evaluate(()=>{
                        updateViewportLines();
                        return [...document.querySelectorAll('#panes > .pane')].map(pane=>{
                            const result={};
                            for(const n of pane.querySelectorAll('.viewportLineNumber')){
                                (result[n.dataset.viewportOwner]??=[]).push(...n.dataset.viewportLine.split(',').filter(x=>x!=='–').map(Number));
                            }
                            return result;
                        });
                    });
                    const body=(page)=>['demo-start','demo-method','demo-sibling'].flatMap(id=>page[id]||[]);
                    let [left,right]=await read();
                    assert.deepEqual(body(left),[1,2,3,4]);assert.deepEqual(body(right),body(left));
                    const notes=Object.entries(right).filter(([id])=>!['demo-start','demo-method','demo-sibling'].includes(id)).flatMap(([,v])=>v);
                    assert(notes.length>0);assert.deepEqual(notes,Array.from({length:notes.length},(_,i)=>i+5));
                    assert(await p.locator('.historicalPane .viewportLineNumber[data-viewport-line="–"]').count()>0);
                    await p.evaluate(()=>{document.querySelector('details.child[data-section-id="demo-method"]').open=false});
                    [left,right]=await read();assert.deepEqual(body(left),[1,2,3]);assert.deepEqual(body(right),body(left));
                    assert.deepEqual(left['demo-sibling'],[3]);assert.deepEqual(right['demo-sibling'],[3]);assert(!right['demo-method']?.length);
                    await p.evaluate(()=>{document.querySelector('details.child[data-section-id="demo-method"]').open=true});
                    [left,right]=await read();assert.deepEqual(body(left),[1,2,3,4]);assert.deepEqual(body(right),body(left));
                    await p.evaluate(()=>{
                        const selected=structuredClone(db),base=structuredClone(db);
                        base.thesis.find(n=>n.id==='demo-start').body='Old paragraph.';
                        find('demo-start').body='Live paragraph.\n\nAnother live paragraph.\n\nThird live paragraph.';
                        openTestHistory({id:'b'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},selected,{entry:null,doc:base});
                    });
                    [,right]=await read();assert.deepEqual(body(right),[1,2,3,4]);
                    await p.evaluate(()=>{closePane(1);select('demo-method',0)});
                    [left]=await read();assert.deepEqual(left['demo-method'],[1]);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: continuous page lines, folded sections, live diff projection, appended notes and independent historical page on desktop/mobile');return;
        }
        if(process.argv.includes('--viewport-lines-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                const owner='demo-method';
                const prose='A long paragraph with words and inline **formatting** and $x^2$ that wraps naturally. '.repeat(18);
                const next=prose+'\n\n:::equation eq-viewport\nx^2\n:::\n\nLast paragraph.\n';
                const old='Removed paragraph that must not consume a number.\n\n'+prose.replace('A long paragraph','A shorter paragraph')+'\n\n:::equation eq-viewport\nx\n:::\n\nLast paragraph.\n';
                await p.evaluate(({owner,next,old})=>{
                    find(owner).body=next;select(owner,0);
                    const past=structuredClone(db);past.thesis.find(n=>n.id===owner).body=old;
                    openTestHistory({id:'d'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},past)
                },{owner,next,old});
                const read=()=>p.evaluate(owner=>[...document.querySelectorAll('#panes > .pane')].map(pane=>[...pane.querySelectorAll(`.viewportLineNumber[data-viewport-owner="${owner}"]`)].map(n=>n.dataset.viewportLine).flatMap(s=>s.split(',')).filter(s=>s!=='–').map(Number)),owner);
                await p.waitForFunction(owner=>document.querySelectorAll(`.historicalPane .viewportLineNumber[data-viewport-owner="${owner}"]`).length>4,owner);
                let [left,right]=await read();assert(left.length>4);assert.deepEqual(right,left);assert.deepEqual(left,Array.from({length:left.length},(_,i)=>i+1));
                assert(await p.locator('.historicalPane .viewportLineNumber[data-viewport-line="–"]').count()>0);
                if(!mobile){
                    const nav=p.locator('#sidebar'),navHandle=p.locator('#navSplitHandle'),paneHandle=p.locator('#paneSplitHandle');
                    const widths=()=>p.evaluate(()=>[document.querySelector('#sidebar').clientWidth,...[...document.querySelectorAll('#panes > .pane')].map(e=>e.clientWidth)]);
                    async function drag(handle,dx){const r=await handle.boundingBox();assert(r);await p.mouse.move(r.x+r.width/2,r.y+r.height/2);await p.mouse.down();await p.mouse.move(r.x+r.width/2+dx,r.y+r.height/2,{steps:5});await p.mouse.up()}
                    const original=await widths();await drag(navHandle,80);let sized=await widths();assert(sized[0]>original[0]+65);assert(sized[1]<original[1]);
                    await drag(paneHandle,100);let split=await widths();assert(split[1]>sized[1]+85);assert(split[2]<sized[2]-85);assert.equal(split[0],sized[0]);
                    await p.waitForFunction(owner=>{const a=[...document.querySelectorAll('#panes > .pane')].map(pane=>[...pane.querySelectorAll(`.viewportLineNumber[data-viewport-owner="${owner}"]`)].flatMap(n=>n.dataset.viewportLine.split(',')).filter(n=>n!=='–'));return a[0].length>4&&a[0].join(',')===a[1].join(',')},owner);
                    [left,right]=await read();assert.deepEqual(left,right);
                    const stored=await p.evaluate(()=>JSON.parse(localStorage.getItem('wb:split-widths:v1')));assert(stored.nav>350&&stored.pane>.5);
                    await p.evaluate(()=>renderPanes());await p.waitForFunction(()=>!document.getElementById('paneSplitHandle').hidden);assert.deepEqual(await widths(),split);
                    assert(await nav.isVisible());
                }else{assert(!await p.locator('#navSplitHandle').isVisible());assert(!await p.locator('#paneSplitHandle').isVisible())}
                if(mobile)await p.locator('.pane.activepane .paneSwitch').tap();
                const pane=p.locator('#panes > .pane').first();await pane.evaluate(e=>{e.scrollTop=e.scrollHeight});
                assert.deepEqual((await read())[0],left);
                await p.evaluate(()=>{select('demo-start',0);select('demo-method',0)});
                await p.waitForFunction(owner=>document.querySelectorAll(`.pane:not(.historicalPane) .viewportLineNumber[data-viewport-owner="${owner}"]`).length>4,owner);
                assert.deepEqual((await read())[0],left);
                assert.equal(await p.evaluate(()=>document.querySelector('.visualDocument').contains(document.querySelector('.viewportLineGutter'))),false);
                // History-to-history numbering must not borrow the start of
                // a matching trailing part from a differently wrapped live page.
                const historical=await p.evaluate(owner=>{
                    const selected=structuredClone(db),base=structuredClone(db);
                    selected.thesis.find(n=>n.id===owner).body='New short paragraph.\n\nLast paragraph.';
                    base.thesis.find(n=>n.id===owner).body='Deleted paragraph.\n\nOld short paragraph.\n\nLast paragraph.';
                    find(owner).body='Long live paragraph '.repeat(180)+'\n\nLast paragraph.';
                    openTestHistory({id:'e'.repeat(40),time:'2026-11-26T10:00:00Z',message:'Example'},selected,{entry:null,doc:base});
                    updateViewportLines();
                    return [...document.querySelectorAll('.historicalPane .viewportLineNumber')].map(n=>n.dataset.viewportLine);
                },owner);
                const numbers=historical.flatMap(s=>s.split(',')).map(Number).filter(Number.isFinite);
                assert.deepEqual(numbers,[1,2]);
                await p.evaluate(owner=>{find(owner).body='New short paragraph.\n\nLast paragraph.';renderPanes();updateViewportLines()},owner);
                assert.deepEqual(await p.locator('.historicalPane .viewportLineNumber').evaluateAll(nodes=>nodes.map(n=>n.dataset.viewportLine)),historical);
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: desktop/mobile viewport lines, current-version diff mapping, deletion, wrapping, page switch and scroll');return;
        }
        if(process.argv.includes('--math-selection-color-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                await p.evaluate(()=>{find('demo-start').body='Text $a+b+c$ end\n\n:::equation color-eq\na+b+c\n:::\n';reindex();select('demo-start');});
                for(const [theme,bg,fg] of [['light','rgb(128, 172, 235)','#10213a'],['dark','rgb(61, 106, 169)','#fff']]){
                    if(theme==='light'){await p.emulateMedia({colorScheme:'dark'});await p.waitForFunction(()=>document.documentElement.dataset.theme==='dark')}
                    if(await p.locator('html').getAttribute('data-theme')!==theme)await headerControl(p,'themeToggle');
                    await p.waitForFunction(theme=>document.documentElement.dataset.theme===theme,theme);
                    await p.emulateMedia({colorScheme:theme==='light'?'dark':'light'});
                    for(const selector of ['.pane .part-text math-field','.pane .part-equation math-field']){
                        const field=p.locator(selector).first();await field.waitFor();
                        await field.click();await field.evaluate(f=>{f.focus();f.selection={ranges:[[1,3]],direction:'forward'}});
                        await p.waitForFunction(([sel,bg])=>{const f=document.querySelector(sel),r=f?.shadowRoot?.querySelector('.ML__selection');return r&&getComputedStyle(r).backgroundColor===bg},[selector,bg]);
                        const style=await field.evaluate(f=>({bg:getComputedStyle(f.shadowRoot.querySelector('.ML__selection')).backgroundColor,fg:getComputedStyle(f).getPropertyValue('--selection-color').trim(),selection:f.getValue(f.selection.ranges[0])}));
                        assert.equal(style.bg,bg);assert.equal(style.fg,fg);assert.equal(style.selection,'+b');
                    }
                }
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: native math selection color in inline/display, light/dark and desktop/mobile');return;
        }
        if(process.argv.includes('--theme-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                await p.emulateMedia({colorScheme:'light'});
                await p.waitForFunction(()=>document.documentElement.dataset.theme==='light');
                const before=await p.evaluate(()=>find('demo-start').body);
                await headerControl(p,'themeToggle');
                assert.equal(await p.locator('html').getAttribute('data-theme'),'dark');
                assert.equal(await p.locator('body').getAttribute('theme'),'dark');
                assert.equal(await p.locator('header').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(30, 34, 39)');
                assert.equal(await p.locator('.pane').first().evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(30, 34, 39)');
                assert.equal(await p.locator('body').evaluate(e=>getComputedStyle(e).color),'rgb(225, 230, 237)');
                assert.equal(await p.locator('meta[name="theme-color"]').getAttribute('content'),'#1e2227');
                await p.evaluate(()=>select('demo-start',0));
                await p.locator('.pane .inlineAnnotation').first().click();
                assert.equal(await p.locator('#dialog').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(30, 34, 39)');
                await p.reload();await p.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.length===2);
                assert.equal(await p.locator('html').getAttribute('data-theme'),'dark');
                assert.equal(await p.evaluate(()=>find('demo-start').body),before);
                await headerControl(p,'themeToggle');
                assert.equal(await p.locator('html').getAttribute('data-theme'),'light');
                assert.equal(await p.locator('header').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(255, 255, 255)');
                await p.emulateMedia({colorScheme:'dark'});
                assert.equal(await p.locator('html').getAttribute('data-theme'),'light');
                await p.evaluate(()=>localStorage.removeItem('wb:theme'));
                await p.reload();await p.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.length===2);
                assert.equal(await p.locator('html').getAttribute('data-theme'),'dark');
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: theme desktop/mobile, note surfaces, persistence, system default and unchanged document');return;
        }
        if(process.argv.includes('--annotation-access-only')){
            for(const mobile of [true,false]){
                const {p,context,errors}=await fixture(browser,mobile);
                await p.evaluate(()=>{if(!floatingToolsEnabled)toggleFloatingTools();select('demo-start',0)});
                const target=p.locator('.pane .part-text .richText').first();
                const tool=name=>p.locator(`#floatingTools [data-tool="${name}"]`);
                const original=await p.evaluate(()=>find('demo-start').body);
                assert.equal(await target.evaluate(a=>a.isContentEditable),false);
                await p.locator('.pane .inlineAnnotation').first().click();
                const noteId=await p.evaluate(()=>dialog._noteId);
                const note=p.locator('#dialog .part-text .richText').first();
                assert.equal(await note.getAttribute('contenteditable'),'true');
                await note.fill('Edited annotation');
                async function finishNote(area){
                    await area.press('End');await area.press('Enter');
                    if(mobile){
                        assert(await p.evaluate(()=>dialog.open));
                        await p.keyboard.insertText('Second line');
                        assert.match(await p.evaluate(()=>dialog.querySelector('.visualDocument').innerText),/\n+Second line/);
                        const outside=await p.evaluate(()=>{const r=dialog.getBoundingClientRect();return r.top>8?{x:Math.round(r.left+r.width/2),y:4}:r.bottom<innerHeight-8?{x:Math.round(r.left+r.width/2),y:innerHeight-4}:r.left>8?{x:4,y:Math.round(r.top+r.height/2)}:{x:innerWidth-4,y:Math.round(r.top+r.height/2)}});
                        await p.touchscreen.tap(outside.x,outside.y);
                    }
                }
                await finishNote(note);
                await p.waitForFunction(id=>!dialog.open&&find(id).body.includes('Edited annotation'),noteId);
                if(mobile)assert.match(await p.evaluate(id=>find(id).body,noteId),/\n+Second line/);
                assert.equal(await p.evaluate(()=>find('demo-start').body),original);
                await target.evaluate(a=>{const r=document.createRange(),t=a.querySelector('p').firstChild;r.setStart(t,0);r.setEnd(t,9);getSelection().removeAllRanges();getSelection().addRange(r);scheduleToolbarUpdate()});
                await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="新建批注"]').getAttribute('aria-disabled')==='false');
                assert.equal(await tool('剪切').getAttribute('aria-disabled'),'false');
                await tool('新建批注').click();
                const fresh=p.locator('#dialog .part-text .richText').first();
                await fresh.fill('New annotation');await finishNote(fresh);
                await p.waitForFunction(()=>!dialog.open&&db.blocks.some(n=>n.body.includes('New annotation')));
                const created=await p.evaluate(()=>db.blocks.find(n=>n.body.includes('New annotation')));
                if(mobile)assert.match(created.body,/\n+Second line/);
                assert.equal(created.annotation.owner,'demo-start');
                assert(!('quote' in created.annotation));
                assert((await p.evaluate(()=>find('demo-start').body)).includes('[[endembed:'+created.id+']]'));
                assert((await p.evaluate(()=>find('demo-start').body)).includes('[[embed:'+created.id+']]'));
                await p.waitForFunction(()=>!dirty&&!saving);
                await p.evaluate(id=>{setView('blocks');select(id,0)},created.id);
                const pageNote=p.locator('.pane.activepane .richText').first();
                assert.equal(await pageNote.getAttribute('contenteditable'),'true');
                await pageNote.fill('Edited from annotation list');
                await p.waitForFunction(id=>find(id).body.includes('Edited from annotation list'),created.id);
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: bound annotation creation and popup and page editing');return
        }
        if(process.argv.includes('--mobile-status-only')){
            for(const width of [320,390,600])for(const history of [false,true]){
                const {p,context,errors}=await fixture(browser,true);
                await p.setViewportSize({width,height:844});
                await p.evaluate(enabled=>{
                    document.body.classList.toggle('historyEnabled',enabled);
                    saveVersion.hidden=!enabled;document.querySelector('#historyButton').hidden=!enabled;
                    const status=document.querySelector('#status');
                    status.textContent='网络断开 · 暂停编辑';
                },history);
                await p.evaluate(()=>{workspaceChanged=false;dirty=false;syncStatus()});
                await p.waitForFunction(()=>document.querySelector('#status').textContent==='已同步');
                assert(await p.locator('#status').isVisible());
                assert.equal(await p.locator('header > button:visible,header nav button:visible').evaluateAll(nodes=>nodes.map(n=>n.id).join(',')),'drawer,navBack,navForward,headerMore');
                assert(await p.locator('#headerMorePanel').isHidden());
                const states=await p.evaluate(()=>['已加载','已同步','待保存','保存中','已保存','已保存版本','网络断开'].map(value=>{
                    status(value);
                    const e=document.querySelector('#status'),r=e.getBoundingClientRect(),name=document.querySelector('#workspaceName').getBoundingClientRect(),h=document.querySelector('header').getBoundingClientRect();
                    return {value,fits:e.scrollWidth<=e.clientWidth+1,ellipsized:getComputedStyle(e).textOverflow==='ellipsis',visible:r.width>0&&r.height>0&&r.top>=name.bottom&&r.bottom<=h.bottom};
                }));
                assert(states.every(s=>s.visible&&(s.fits||(width===320&&s.ellipsized))),JSON.stringify(states));
                await context.setOffline(true);
                await p.waitForFunction(()=>document.querySelector('#status').textContent.includes('网络断开'));

                assert(await p.locator('#headerMore').evaluate(e=>e.classList.contains('statusError')));
                assert(await p.locator('#status').isVisible());
                assert(await p.locator('header > button:visible,header nav button:visible,header #workspaceName').evaluateAll(nodes=>nodes.every(e=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1})));
                await p.locator('#headerMore').tap();
                const metrics=await p.evaluate(()=>{
                    const status=document.querySelector('#headerStatusDetail'),r=status.getBoundingClientRect(),h=document.querySelector('header').getBoundingClientRect();
                    const controls=[...document.querySelectorAll('header button')].map(x=>x.getBoundingClientRect()).filter(x=>x.width&&x.height);
                    return {width:innerWidth,status:{left:r.left,right:r.right,top:r.top,bottom:r.bottom,scrollWidth:status.scrollWidth,clientWidth:status.clientWidth},header:h.height,layout:document.querySelector('#layout').getBoundingClientRect().top,aside:getComputedStyle(document.querySelector('aside')).top,controls:controls.map(x=>({left:x.left,right:x.right,top:x.top,bottom:x.bottom})),display:getComputedStyle(status).display};
                });
                assert.notEqual(metrics.display,'none',`${width}px history=${history}`);
                assert(metrics.status.left>=0&&metrics.status.right<=width,JSON.stringify(metrics));
                assert(metrics.status.scrollWidth<=metrics.status.clientWidth+1,JSON.stringify(metrics));
                assert(metrics.controls.every(c=>c.bottom<=metrics.status.top||c.top>=metrics.status.bottom||c.right<=metrics.status.left||c.left>=metrics.status.right),JSON.stringify(metrics));
                assert.equal(metrics.layout,metrics.header);
                assert.equal(Number.parseFloat(metrics.aside),metrics.header);
                assert.equal(metrics.header,54);
                assert.equal(await p.locator('#headerStatusDetail').innerText(),await p.locator('#status').innerText());
                assert(await p.locator('#openWorkspace').isVisible());
                for(const id of ['treeTab','blockTab','headerActions','fullscreenToggle'])assert(await p.locator('#headerMorePanel #'+id).isVisible());
                assert.equal(await p.locator('#historyButton').isVisible(),history);
                assert.equal(await p.locator('#headerMorePanel #saveVersion').count(),0);
                await p.keyboard.press('Escape');assert(!await p.locator('#headerMorePanel').isVisible());
                await p.locator('#headerMore').tap();
                await p.locator('#workspaceName').tap();assert(!await p.locator('#headerMorePanel').isVisible());
                assert(await p.locator('.workspaceFiles').isVisible());await p.keyboard.press('Escape');
                if(width===390&&history){
                    const pressed=await p.locator('#headerActions').getAttribute('aria-pressed');
                    for(const id of ['blockTab','treeTab','headerActions','headerActions','fullscreenToggle','fullscreenToggle']){
                        await headerControl(p,id,'tap');
                        assert(await p.locator('#headerMorePanel').isHidden());
                        if(id.endsWith('Tab'))assert(await p.locator('#'+id).evaluate(e=>e.classList.contains('active')));
                    }
                    assert.equal(await p.locator('#headerActions').getAttribute('aria-pressed'),pressed);
                }
                if(width===320&&history){
                    await p.evaluate(()=>document.body.classList.add('fullscreenHeaderHidden'));
                    const hidden=await p.evaluate(()=>({top:document.querySelector('#layout').getBoundingClientRect().top,height:document.querySelector('#layout').getBoundingClientRect().height,aside:getComputedStyle(document.querySelector('aside')).top}));
                    assert.equal(hidden.top,0);assert.equal(hidden.height,844);assert.equal(Number.parseFloat(hidden.aside),0,JSON.stringify(hidden));
                    await p.evaluate(()=>document.body.classList.remove('fullscreenHeaderHidden'));
                    assert.equal(await p.locator('#layout').evaluate(e=>e.getBoundingClientRect().top),54);
                }
                assert.deepEqual(errors,[]);await context.close();
            }
            const {p,context,errors}=await fixture(browser,false);
            assert(await p.locator('header > #status').isVisible());
            await p.setViewportSize({width:390,height:844});
            await p.locator('#headerIdentity > #status').waitFor({state:'visible'});
            await p.setViewportSize({width:1280,height:900});
            await p.locator('header > #status').waitFor({state:'visible'});
            for(const id of ['treeTab','blockTab','headerActions','fullscreenToggle'])assert(await p.locator('#'+id).isVisible());
            await headerControl(p,'headerActions');
            assert.equal(await p.locator('#floatingTools [aria-label="复制交叉引用"]').count(),0);
            assert.deepEqual(errors,[]);await context.close();
            console.log('PASS: mobile status visibility and header offsets at 320/390/600px, with and without history; floating toolbar omits cross-reference');return
        }
        if(process.argv.includes('--object-actions-only')){
            const {p,context,errors}=await fixture(browser,true);
            p.setDefaultTimeout(12000);
            const area=p.locator('.pane .part-text .richText').first();
            await area.tap();await p.locator('#toolbarMore').tap();
            const chooserPromise=p.waitForEvent('filechooser');
            await menu(p,'插入图片').tap();
            const chooser=await chooserPromise;
            assert(chooser.isMultiple());
            await p.route('**/api/upload',route=>route.fulfill({json:{version:'preview'}}));
            await p.route('**/assets/upload-*',route=>route.fulfill({body:Buffer.from(data.image,'base64'),contentType:'image/png'}));
            await chooser.setFiles(['first.png','second.png'].map(name=>({name,mimeType:'image/png',buffer:Buffer.from(data.image,'base64')})));
            await p.waitForFunction(()=>{
                const images=document.querySelector('.pane .part-text').nextElementSibling.querySelectorAll('img[src*="/assets/upload-"]');
                return images.length===2&&[...images].every(img=>img.naturalWidth>0)
            });
            const fig=p.locator('.pane .part-text + .part-figure').first(),images=fig.locator('.resizeImage img');
            const second=await images.nth(1).getAttribute('src');
            await images.first().tap();
            await p.locator('#systemKeyboardToggle').tap();
            await p.waitForSelector('.rangeInput:focus');
            await p.evaluate(()=>document.activeElement.dispatchEvent(new InputEvent('beforeinput',{inputType:'deleteContentBackward',bubbles:true,cancelable:true})));
            assert.equal(await images.count(),1);
            assert.equal(await images.first().getAttribute('src'),second);
            await p.locator('#floatingTools [data-tool="撤销"]').tap();
            await p.waitForFunction(()=>document.querySelectorAll('.pane .part-text + .part-figure img[src*="upload-"]').length===2);
            await images.last().scrollIntoViewIfNeeded();
            const box=await images.last().boundingBox(),cdp=await context.newCDPSession(p);
            await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:box.x+box.width/2,y:box.y+box.height/2}]});
            await menu(p,'删除图片').waitFor();
            await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
            assert.equal(await menu(p,'删除组图').count(),0);
            await menu(p,'删除图片').tap();
            assert.equal(await images.count(),1);
            assert.notEqual(await images.first().getAttribute('src'),second);
            await images.first().tap();await p.locator('#toolbarMore').tap();
            await menu(p,'插入图片').waitFor();
            const append=p.waitForEvent('filechooser');
            await menu(p,'插入图片').tap();
            await (await append).setFiles({name:'extra.png',mimeType:'image/png',buffer:Buffer.from(data.image,'base64')});
            await images.nth(1).waitFor();
            await images.first().tap();await p.locator('#systemKeyboardToggle').tap();
            await p.locator('.rangeInput:focus').evaluate(t=>t.dispatchEvent(new InputEvent('beforeinput',{inputType:'insertLineBreak',bubbles:true,cancelable:true})));
            assert.equal(await fig.locator('.figureImageRow').count(),2);
            await fig.locator('.visualCardHead').tap();
            await p.locator('#toolbarMore').tap();
            await menu(p,'删除组图').tap();
            assert.equal(await p.locator('img[src*="upload-"]').count(),0);
            assert.deepEqual(errors,[]);await context.close();
            const desktop=await fixture(browser);
            for(const [kind,label] of [['table','删除表格'],['equation','删除独立公式']]){
                const card=desktop.p.locator('.pane .part-'+kind).first();
                await card.locator('.visualCardHead').click({button:'right'});
                await menu(desktop.p,label).click();
                assert.equal(await card.count(),0);
            }
            await desktop.p.evaluate(()=>{
                const m=newTableData(2,2);m.cells.forEach((c,i)=>c.text='V'+i);
                find('demo-start').body=':::table cells-test\n'+tableSource('Caption',m)+'\n:::';reindex();select('demo-start')
            });
            const cells=desktop.p.locator('.pane [data-object="cells-test"] [data-cell]');
            await cells.first().click();await desktop.p.keyboard.press('Backspace');
            assert.deepEqual(await cells.allTextContents(),['','V1','V2','V3']);
            await cells.nth(1).click({button:'right'});
            assert.equal(await menu(desktop.p,'删除表格').count(),0);
            assert.deepEqual(desktop.errors,[]);await desktop.context.close();
            console.log('PASS: mobile image picker, soft backspace, undo, long press, group deletion and desktop object menus');return
        }
        if(process.argv.includes('--selection-toolbar-only')){
            const {p,context,errors}=await fixture(browser,true);
            await p.evaluate(()=>{find('demo-start').body=find('demo-start').body.replace('A fictional example','Alpha beta gamma');reindex();select('demo-start')});
            const area=p.locator('.pane .part-text .richText').first(),more=p.locator('#toolbarMore');
            const cdp=await context.newCDPSession(p);
            const point=await area.evaluate(a=>{const t=a.querySelector('p').firstChild,r=document.createRange();r.setStart(t,2);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}});
            await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
            await p.locator('.rangeEnd:visible').waitFor();
            await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
            await p.waitForTimeout(600);
            assert(!(await p.locator('#menu').isVisible()));
            assert.equal(await more.getAttribute('aria-disabled'),'false');
            await p.locator('#floatingTools [data-tool="复制"]').tap();
            await p.waitForFunction(()=>localClipboard==='Alpha');
            const caret=()=>area.evaluate(a=>{a.closest('.visualDocument')._clearMixed();focusEditorControl(a);const t=a.querySelector('p').firstChild,r=document.createRange();r.setStart(t,1);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r);scheduleToolbarUpdate()});
            await caret();
            await p.waitForFunction(()=>document.querySelector('#toolbarMore').getAttribute('aria-disabled')==='false');
            await more.tap();await p.locator('#menu').waitFor({state:'visible'});
            assert.deepEqual(await p.locator('#menu button').allTextContents(),['加粗','复制上下文','添加公式','添加独立公式','插入图片','插入交叉引用','开启公式键盘']);
            const n=await area.locator('math-field').count();
            await menu(p,'添加公式').tap();assert.equal(await area.locator('math-field').count(),n+1);
            await area.tap({position:{x:110,y:14}});await caret();await more.tap();await menu(p,'添加独立公式').tap();
            assert.equal(await p.locator('.pane .part-equation').count(),2);
            await caret();await more.tap();await menu(p,'插入交叉引用').tap();
            await p.locator('#dialog .visualPickList button').filter({hasText:'Example measurements'}).tap();
            await p.waitForFunction(()=>find('demo-start').body.includes('[[ref:demo-table]]'));
            assert.deepEqual(errors,[]);await context.close();
            console.log('PASS: touch selection without popup, copy, toolbar more and all three insertion actions');return
        }
        if(process.argv.includes('--toolbar-zoom-only')){
            for(const screenWidth of [320,390,414,0]){
                const mobile=!!screenWidth;
                const {p,context,errors}=await fixture(browser,mobile);
                if(mobile)await p.setViewportSize({width:screenWidth,height:844});
                await p.evaluate(()=>select('demo-start'));
                const bar=p.locator('#floatingTools');
                if(!await bar.isVisible())await headerControl(p,'headerActions');
                if(mobile)await p.waitForFunction(w=>Math.abs(visualViewport.width-w)<1,screenWidth);
                await p.evaluate(()=>positionFloatingTools());
                const cdp=await context.newCDPSession(p);
                const measure=()=>p.evaluate(()=>{
                    const v=visualViewport,b=document.querySelector('#floatingTools'),r=b.getBoundingClientRect(),button=b.querySelector('button').getBoundingClientRect();
                    return {scale:v.scale,width:r.width*v.scale,height:r.height*v.scale,buttonWidth:button.width*v.scale,buttonHeight:button.height*v.scale,rows:new Set([...b.querySelectorAll('button')].map(b=>b.offsetTop)).size,bottom:(v.offsetTop+v.height-r.bottom)*v.scale,center:(r.left+r.width/2-v.offsetLeft-v.width/2)*v.scale,transform:b.style.transform};
                });
                const initial=await measure();
                if(mobile){
                    assert.equal(initial.rows,1,JSON.stringify({screenWidth,initial}));
                    assert(initial.bottom>=0&&initial.bottom<=3,JSON.stringify({screenWidth,initial}));
                    for(const scale of [2,3,5,1]){
                        await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:scale});
                        await p.waitForFunction(s=>Math.abs(visualViewport.scale-s)<.01&&Math.abs(document.querySelector('#floatingTools').getBoundingClientRect().height*visualViewport.scale-document.querySelector('#floatingTools').offsetHeight)<1,scale);
                        // A far-right viewport offset can leave the previous fixed left near the
                        // layout viewport edge. It must not constrain the next toolbar layout.
                        if(scale>1)await p.evaluate(()=>{const b=document.querySelector('#floatingTools');b.style.left=(innerWidth-40)+'px';positionFloatingTools();positionFloatingTools()});
                        const result=await measure();
                        for(const k of ['width','height','buttonWidth','buttonHeight','bottom','center'])assert(Math.abs(result[k]-initial[k])<2,JSON.stringify({screenWidth,k,initial,result}));
                        assert.equal(result.rows,initial.rows,JSON.stringify({screenWidth,initial,result}));
                        const hit=await p.evaluate(()=>{const r=document.querySelector('#toolbarMore').getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')?.id});
                        assert.equal(hit,'toolbarMore');
                    }
                }else assert.equal(initial.transform,'');
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: mobile toolbar dimensions, rows, screen position and hit target at 1x/2x/3x/5x on 320/390/414px screens; desktop unchanged');return
        }
        if(process.argv.includes('--inline-math-cut-paste-only')){
            const {p,context,errors}=await fixture(browser);
            const original='Before move $E_3=0.01$; after tail.\n\nDestination here.\n';
            const reset=()=>p.evaluate(raw=>{find('demo-start').body=raw;clearAnnotationPlacement(find('demo-free'));reindex();select('demo-start');renderPanes()},original);
            const areas=p.locator('.pane .visualDocument').first().locator('.part-text .richText');
            const raw=()=>p.evaluate(()=>find('demo-start').body);
            const selectFragment=()=>areas.first().evaluate(a=>{a.focus();const para=a.querySelector('p'),r=document.createRange();r.setStart(para.firstChild,7);r.setEnd(para.lastChild,8);getSelection().removeAllRanges();getSelection().addRange(r)});
            const fragment='move $E_3=0.01$; after ';
            await reset();await selectFragment();await p.keyboard.press('Control+C');
            assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),fragment);
            assert.equal(await raw(),original);
            await selectFragment();await p.keyboard.press('Control+X');
            await p.waitForFunction(()=>find('demo-start').body==='Before tail.\n\nDestination here.\n');
            assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),fragment);
            await p.keyboard.press('Control+V');
            await p.waitForFunction(raw=>find('demo-start').body===raw,original);
            assert.equal(await areas.count(),2);
            assert.equal(await areas.first().locator('math-field').evaluate(f=>f.value),'E_3=0.01');
            await selectFragment();await p.keyboard.press('Control+X');
            await p.waitForFunction(()=>find('demo-start').body==='Before tail.\n\nDestination here.\n');
            await areas.nth(1).evaluate(a=>{a.focus();const r=document.createRange();r.setStart(a.querySelector('p').firstChild,12);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r)});
            await p.keyboard.press('Control+V');
            await p.waitForFunction(()=>find('demo-start').body==='Before tail.\n\nDestination move $E_3=0.01$; after here.\n');
            assert.equal(await areas.count(),2);
            await p.keyboard.type('!');
            assert.equal(await raw(),'Before tail.\n\nDestination move $E_3=0.01$; after !here.\n');
            await reset();await selectFragment();
            await areas.first().evaluate(a=>{const d=new DataTransfer();d.setData('text/plain','first \\(a^2\\) and $b$ ');a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}))});
            assert.equal(await areas.first().locator('math-field').count(),2);
            assert.equal(await raw(),'Before first \\(a^2\\) and $b$ tail.\n\nDestination here.\n');
            assert.deepEqual(errors,[]);await context.close();console.log('PASS: inline math mixed text copy/cut/paste at caret, selection replacement and paragraph preservation');return
        }
        if(process.argv.includes('--mixed-math-paste-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                const source='Alpha $a+b$ [[cite:JHTDB]] and $c^2$ [[eqref:range-eq]] Omega';
                const raw=source+'\n\nDestination\n\n:::equation range-eq\nx^2\n:::\n';
                await p.evaluate(raw=>{find('demo-start').body=raw;clearAnnotationPlacement(find('demo-free'));reindex();select('demo-start');},raw);
                const areas=p.locator('.pane .part-text .richText'),from=areas.first(),dest=areas.nth(1);
                await from.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p'));getSelection().removeAllRanges();getSelection().addRange(r)});
                if(mobile)await p.locator('#floatingTools [data-tool="\u590d\u5236"]').tap();else await p.keyboard.press('Control+c');
                await p.waitForFunction(source=>!!localClipboard&&(objectTransferValue(localClipboard)?.raw||localClipboard)===source,source);
                await dest.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
                if(mobile)await p.locator('#floatingTools [data-tool="\u7c98\u8d34"]').tap();else await p.keyboard.press('Control+v');
                await p.waitForFunction(source=>find('demo-start').body.includes('Destination'+source),source);
                assert.deepEqual(await dest.locator('math-field').evaluateAll(fs=>fs.map(f=>f.dataset.tex)),['a+b','c^2']);
                assert.deepEqual(await dest.locator('[data-token]').evaluateAll(xs=>xs.map(x=>x.dataset.token)),['[[cite:JHTDB]]','[[eqref:range-eq]]']);
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: mixed prose, formulas and references round trip through desktop clipboard and mobile toolbar');return
        }
        if(process.argv.includes('--formula-paste-caret-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    const reset=body=>p.evaluate(body=>{find('demo-start').body=body;reindex();select('demo-start');},body);
                    const area=p.locator('.pane .part-text .richText').first();
                    const paste=(offset)=>area.evaluate((a,offset)=>{a.focus({preventScroll:true});const r=document.createRange(),para=a.querySelector('p');if(para.firstChild?.nodeType===3)r.setStart(para.firstChild,offset);else r.setStart(para,0);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r);const d=new DataTransfer();d.setData('text/plain','$$ x+1 $$');a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}))},offset);
                    const type=async()=>{await p.waitForTimeout(300);assert(await p.evaluate(()=>document.activeElement.classList.contains('richText')&&getSelection().isCollapsed&&document.activeElement.contains(getSelection().anchorNode)&&!getSelection().anchorNode.parentElement.closest('math-field')));await p.keyboard.insertText('Z')};
                    await reset('ABCD');await paste(2);await type();assert.equal(await p.evaluate(()=>find('demo-start').body.trim()),'AB$x+1$ZCD');
                    await reset('AB');await paste(2);await type();assert.equal(await p.evaluate(()=>find('demo-start').body.trim()),'AB$x+1$Z');
                    await reset('');await paste(0);await type();assert.match(await p.evaluate(()=>find('demo-start').body),/:::equation [^\n]+\nx\+1\n:::\n\nZ/);
                    await reset('AB\n\nCD');await p.locator('.pane .visualDocument').first().evaluate(d=>{d.focus({preventScroll:true});getSelection().removeAllRanges();const e=new DataTransfer();e.setData('text/plain','$$ x+1 $$');d.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:e}))});await type();assert.match(await p.evaluate(()=>find('demo-start').body),/AB\n\n:::equation [^\n]+\nx\+1\n:::\n\nZCD/);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: paste formula then continue typing at the exact prose boundary, inline and standalone, desktop/mobile');return
        }
        if(process.argv.includes('--formula-image-copy-only')){
            const {p,context,errors}=await fixture(browser);
            await p.evaluate(()=>select('demo-start'));
            const field=p.locator('[data-object="demo-eq"] math-field');
            await field.waitFor();
            const tex='\\frac{a}{b}+\\sum_{i=1}^N x_i';
            await field.evaluate((f,t)=>{f.value=t;f.dispatchEvent(new Event('input',{bubbles:true}));f.focus();f.selection={ranges:[[0,0]],direction:'forward'}},tex);
            await contextAt(p,field);await menu(p,'复制为图片').click();
            await p.locator('#toast').filter({hasText:'已复制公式图片'}).waitFor();
            const info=await p.evaluate(async()=>{
                const items=await navigator.clipboard.read(),bitmap=await createImageBitmap(await items[0].getType('image/png'));
                const c=document.createElement('canvas');c.width=bitmap.width;c.height=bitmap.height;const ctx=c.getContext('2d');ctx.drawImage(bitmap,0,0);
                const data=ctx.getImageData(0,0,c.width,c.height).data;let ink=0,transparent=0;
                for(let i=0;i<data.length;i+=4){if(!data[i+3])transparent++;else if(data[i]<80&&data[i+1]<80&&data[i+2]<80)ink++}
                bitmap.close();return {width:c.width,height:c.height,ink,transparent,types:items[0].types}
            });
            assert.deepEqual(info.types,['image/png']);assert(info.width>100&&info.height>100&&info.ink>100&&info.transparent>100,JSON.stringify(info));
            assert.equal(await field.evaluate(f=>f.value),tex);
            assert.deepEqual(errors,[]);await context.close();console.log('PASS: formula image clipboard PNG has transparent background and visible ink',info);return
        }
        if(process.argv.includes('--math-clipboard-only')){
            const {p,context,errors}=await fixture(browser);
            await p.evaluate(()=>select('demo-start'));
            const source=p.locator('[data-object="demo-eq"] math-field');
            const area=p.locator('.pane .part-text .richText').first();
            const fragment='\\frac{a}{b}';
            await source.evaluate((f,tex)=>{
                f.focus();f.value='x+'+tex+'+y';
                f.dispatchEvent(new Event('input',{bubbles:true}));
                for(let i=0;i<f.lastOffset;i++)for(let j=i+1;j<=f.lastOffset;j++){
                    if(f.getValue([i,j],'latex')===tex){f.selection={ranges:[[i,j]],direction:'forward'};return}
                }
                throw Error('No matching formula fragment');
            },fragment);
            assert.equal(await source.evaluate(f=>f.getValue(f.selection,'latex')),fragment);
            await p.keyboard.press('Control+c');
            assert.match(await p.evaluate(()=>navigator.clipboard.readText()),/\\frac\{a\}\{b\}/);
            const setCaret=()=>area.evaluate(a=>{a.focus();const t=a.querySelector('p').firstChild,r=document.createRange();r.setStart(t,2);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r)});
            await setCaret();
            await p.keyboard.press('Control+v');
            const inline=area.locator('math-field');
            await inline.waitFor();
            assert.equal(await inline.evaluate(f=>f.value),fragment);
            assert.equal(await p.evaluate(()=>document.activeElement.classList.contains('richText')),true);
            assert.match(await p.evaluate(()=>find('demo-start').body),/^A \$\\frac\{a\}\{b\}\$fictional example/);
            // Native paste into another formula keeps the selected fraction.
            const other=p.locator('.pane .part-text math-field').last();
            await other.click();
            await other.evaluate(f=>f.executeCommand('selectAll'));
            assert.equal(await other.evaluate(f=>document.activeElement===f),true);
            await p.keyboard.press('Control+v');
            assert.equal(await other.evaluate(f=>f.value),fragment);
            // Right-click copy uses the same recognizable fallback format.
            await inline.click();
            await inline.evaluate(f=>f.executeCommand('selectAll'));
            await contextAt(p,inline);await menu(p,'复制').click();
            assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),'$$ '+fragment+' $$');
            await setCaret();await contextAt(p,area);await menu(p,'粘贴').click();
            await p.waitForFunction(()=>document.querySelector('.pane .part-text .richText').querySelectorAll('math-field').length===2);
            await other.click();await other.evaluate(f=>{f.value='w';f.dispatchEvent(new Event('input',{bubbles:true}));f.executeCommand('selectAll')});
            const eqCount=await p.locator('.pane .part-equation').count();
            await contextAt(p,other);await menu(p,'粘贴').click();
            await p.waitForFunction(tex=>[...document.querySelectorAll('.pane .part-text math-field')].at(-1)?.value===tex,fragment);
            assert.equal(await other.evaluate(f=>f.value),fragment);
            assert.equal(await p.locator('.pane .part-equation').count(),eqCount);
            const doc=area.locator('xpath=ancestor::div[contains(@class,"visualDocument")]').first();
            await doc.evaluate(d=>{d.focus();getSelection().removeAllRanges()});
            await p.keyboard.press('Control+v');
            const newEq=p.locator('.pane .part-equation:not([data-object="demo-eq"])');
            await newEq.waitFor();
            assert.equal(await newEq.locator('math-field').evaluate(f=>f.value),fragment);
            assert.notEqual(await newEq.getAttribute('data-object'),'demo-eq');
            // Typed MIME can identify math even when plain text has no delimiters.
            await setCaret();
            await area.evaluate(a=>{const d=new DataTransfer();d.setData('application/x-latex','z^2');d.setData('text/plain','z^2');a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}))});
            assert.equal(await area.locator('math-field').first().evaluate(f=>f.value),'z^2');
            // The same unmarked prose must still be treated as ordinary text.
            await setCaret();
            await area.evaluate(a=>{const d=new DataTransfer();d.setData('text/plain','ordinary text');a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}))});
            assert.equal(await area.locator('math-field').count(),3);
            assert.match(await area.innerText(),/ordinary text/);
            assert.deepEqual(errors,[]);await context.close();
            const mobile=await fixture(browser,true),q=mobile.p;
            await q.evaluate(()=>{select('demo-start');});
            const mf=q.locator('[data-object="demo-eq"] math-field');
            await mf.tap();await mf.evaluate(f=>{f.selection={ranges:[[0,1]],direction:'forward'}});
            const selected=await mf.evaluate(f=>f.getValue(f.selection,'latex'));
            assert.ok(selected&&selected!=='E=mc^2');
            await q.locator('#floatingTools [data-tool="复制"]').tap();
            await q.waitForFunction(tex=>localClipboard==='$$ '+tex+' $$',selected);
            const dest=q.locator('.pane .part-text .richText').first();
            await dest.tap();
            await dest.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r)});
            await q.locator('#floatingTools [data-tool="粘贴"]').tap();
            await dest.locator('math-field').waitFor();
            assert.equal(await dest.locator('math-field').evaluate(f=>f.value),selected);
            assert.deepEqual(mobile.errors,[]);await mobile.context.close();
            console.log('PASS: selected formula fragment, native copy/paste to prose and math, context-menu copy/paste, independent equation, typed LaTeX and ordinary text');return
        }
        if(process.argv.includes('--math-accent-only')){
            const {p,context,errors}=await fixture(browser);
            await p.evaluate(()=>{select('demo-start');});
            const field=p.locator('[data-object="demo-eq"] math-field');
            async function reset(value='a+'){
                await field.evaluate((f,value)=>{f.value=value},value);
                await field.click();await field.evaluate(f=>{f.focus();f.position=f.lastOffset});await p.waitForFunction(()=>document.activeElement?.matches('math-field'));
            }
            async function typeLatex(latex){
                for(const c of latex)await field.press(c);
            }
            async function command(name,confirm){
                await typeLatex('\\'+name);assert.equal(await field.evaluate(f=>f.mode),'latex');await field.press(confirm);
            }
            const value=()=>field.evaluate(f=>f.value);
            for(const name of ['vec','bar','overline','hat','widehat','tilde','widetilde','dot','ddot']){
                for(const confirm of ['Enter','Space']){
                    await reset();await command(name,confirm);
                    assert.match(await value(),/\\placeholder/);
                    await field.press('x');
                    assert.equal(await value(),'a+\\'+name+'{x}');
                    await field.press('ArrowRight');
                    await p.keyboard.type('+y');
                    assert.equal(await value(),'a+\\'+name+'{x}+y');
                }
            }
            await reset();await typeLatex('\\vec{x}');
            assert.equal(await value(),'a+\\vec{x}');
            await reset();await command('alpha','Enter');assert.equal(await value(),'a+\\alpha');
            await reset();await p.locator('.mathPalette').getByRole('button',{name:'\u77e2\u91cf',exact:true}).click();
            await field.press('x');assert.equal(await value(),'a+\\vec{x}');
            assert.deepEqual(errors,[]);await context.close();
            console.log('PASS: accent placeholders, Enter/Space, complete LaTeX, normal commands, cursor exit and palette');return
        }
        if(process.argv.includes('--math-only')){
            const {p,context,errors}=await fixture(browser);
            await p.evaluate(()=>select('demo-start'));
            const area=p.locator('.pane .part-text .richText').first();
            await area.click();
            await p.evaluate(()=>{const a=document.activeElement,r=document.createRange();r.selectNodeContents(a);r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
            const count=await area.locator('math-field').count();
            await p.keyboard.press('Alt+Equal');
            assert.equal(await area.locator('math-field').count(),count+1);
            const field=area.locator('math-field').last();
            await p.locator('.mathPalette').waitFor({state:'visible'});
            await p.keyboard.press('a');await p.keyboard.press('Slash');await p.keyboard.press('b');
            assert.match(await field.evaluate(f=>f.value),/\\frac\{a\}\{b\}/);
            await p.keyboard.press('ArrowRight');
            await p.keyboard.press('ArrowRight');
            await p.waitForFunction(()=>document.activeElement?.classList.contains('richText'));
            await p.keyboard.type(' after');
            assert.match(await p.evaluate(()=>find('demo-start').body),/after/);
            await contextAt(p,area);
            await menu(p,'添加独立公式').click();
            const eq=p.locator('.pane .part-equation:not([data-object="demo-eq"])');
            const eqField=eq.locator('math-field');
            await p.locator('.mathPalette').getByRole('button',{name:'根号',exact:true}).click();
            await p.keyboard.type('x');
            assert.equal(await eqField.evaluate(f=>f.value),'\\sqrt{x}');
            await p.keyboard.press('Escape');
            assert.equal(await eq.evaluate(c=>c.classList.contains('selectedObject')),true);
            await p.keyboard.press('Delete');
            assert.equal(await eq.count(),0);
            assert.equal(await p.locator('.pane .part-equation').count(),1);
            assert.deepEqual(errors,[]);await context.close();
            const mobile=await fixture(browser,true);
            await mobile.p.evaluate(()=>{select('demo-start');});
            const mp=mobile.p,mf=mp.locator('.pane .part-text math-field').first(),more=mp.locator('#toolbarMore');
            await mf.tap();
            await mp.locator('.mathPalette').waitFor({state:'visible'});
            await mp.waitForFunction(()=>!window.mathVirtualKeyboard.visible&&document.activeElement?.mathVirtualKeyboardPolicy==='manual');
            assert.equal(await mf.evaluate(f=>f.shadowRoot.querySelector('[part="keyboard-sink"]').inputMode),'none');
            assert.equal(await mp.locator('.mathPalette').getByRole('button',{name:'数学键盘',exact:true}).count(),0);
            await more.tap();await menu(mp,'开启公式键盘').tap();
            await mp.waitForFunction(()=>window.mathVirtualKeyboard.visible);
            assert.equal(await mf.evaluate(f=>f.mathVirtualKeyboardPolicy),'auto');
            assert.equal(await mf.evaluate(f=>f.shadowRoot.querySelector('[part="keyboard-sink"]').inputMode),'none');
            await more.tap();await menu(mp,'关闭公式键盘').tap();
            await mp.waitForFunction(()=>!window.mathVirtualKeyboard.visible);
            assert.equal(await mf.evaluate(f=>f.mathVirtualKeyboardPolicy),'manual');
            await mp.locator('.pane .part-equation math-field').first().tap();
            await mp.waitForFunction(()=>document.activeElement?.matches('math-field.displayMath'));
            assert.equal(await mp.evaluate(()=>window.mathVirtualKeyboard.visible),false);
            assert.deepEqual(mobile.errors,[]);await mobile.context.close();
            console.log('PASS: formula shortcut, native fraction, move-out, shared formula palette, object selection/delete and mobile keyboard toggle');return
        }
        if(process.argv.includes('--annotation-selection-only')){
            await checkAnnotationSelection(browser,false);await checkAnnotationSelection(browser,true);
            console.log('PASS: single-location annotations, label and window selection, copy/cut/paste/delete, desktop/mobile');return
        }
        if(process.argv.includes('--annotation-images-only')){
            await checkAnnotationImages(browser,false);await checkAnnotationImages(browser,true);
            console.log('PASS: note images, private object IDs, selection, copy/paste across spaces and deletion on desktop/mobile');return
        }
        if(process.argv.includes('--shortcuts-only')||process.argv.length===2){
            const shared={workspace:data.state.workspace,reading:{},recent:[]};
            const desktop=await fixture(browser,false,shared,{'复制':{ctrl:true,alt:true,shift:false,key:'b'}});
            const mobile=await fixture(browser,true,shared,{'复制':{ctrl:true,alt:true,shift:false,key:'d'}});
            const a=desktop.p,b=mobile.p;
            const open=p=>headerControl(p,'shortcutSettings');
            const copy=p=>p.getByRole('textbox',{name:'复制快捷键',exact:true});
            const save=p=>p.locator('#dialog').getByRole('button',{name:'保存',exact:true}).click();
            assert.equal(await b.evaluate(()=>shortcutLabel(toolShortcuts['复制'])),'Ctrl+Alt+B');
            await open(a);await open(b);
            await copy(a).press('Control+Alt+G');await save(a);await a.waitForFunction(()=>!dialog.open);
            await b.waitForFunction(()=>toolShortcuts['复制'].key==='g');
            await copy(b).press('Control+Alt+H');await save(b);
            await b.getByText(/保存失败：其他设备已修改快捷键/).waitFor();
            assert.equal(shared.shortcuts.shortcuts['复制'].key,'g');
            await b.evaluate(()=>dialog.close());await open(b);
            assert.equal(await copy(b).inputValue(),'Ctrl+Alt+G');
            await b.locator('.shortcutRow').filter({has:copy(b)}).getByRole('button',{name:'清除',exact:true}).click();
            shared.failShortcutSave=true;await save(b);await b.getByText(/Test save failure/).waitFor();
            assert.equal(shared.shortcuts.shortcuts['复制'].key,'g');
            shared.failShortcutSave=false;await save(b);await b.waitForFunction(()=>!dialog.open);
            await a.waitForFunction(()=>toolShortcuts['复制']===null);
            await a.reload();await a.waitForFunction(()=>db?.thesis?.length===2);assert.equal(await a.evaluate(()=>toolShortcuts['复制']),null);
            await open(a);await a.getByRole('button',{name:'恢复默认',exact:true}).click();await save(a);await a.waitForFunction(()=>!dialog.open);
            await b.waitForFunction(()=>shortcutLabel(toolShortcuts['复制'])==='Ctrl+C');
            assert.deepEqual(desktop.errors,[]);assert.deepEqual(mobile.errors,[]);
            await desktop.context.close();await mobile.context.close();
            console.log('PASS: shared shortcuts migration, desktop/mobile live sync, stale save conflict, failed save, clearing, reload and reset');
            if(process.argv.includes('--shortcuts-only'))return;
        }
        if(process.argv.includes('--history-reading-only')){
            const workspace={id:'history-reading',name:'example.json',history:true};
            const a={id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',source:'agent',message:'Selected',tag:null};
            const b={...a,id:'b'.repeat(40),message:'Base'};
            const past=structuredClone(data.state),base=structuredClone(data.state);
            const body=Array.from({length:60},(_,i)=>'Paragraph '+i+' '+('Long example text for a responsive reading position. '.repeat(5))).join('\n\n');
            past.thesis[0].body=body;past.thesis[1].body=body;
            base.thesis[0].body=body.replace('Paragraph 3','Changed paragraph 3');
            base.thesis[1].body=body;
            const state=structuredClone(past);state.thesis[0].body=body.replace('Paragraph 5','Live paragraph 5');
            const shared={workspace,state,reading:{},recent:[workspace],history:[a,b],versions:{[a.id]:past,[b.id]:base}};
            const desktop=await fixture(browser,false,shared),p=desktop.p;
            await p.evaluate(()=>{select('demo-start',0);$('dual').click();activateReviewPane(0)});
            await headerControl(p,'historyButton');
            await p.locator('.historyRow[data-commit="'+a.id+'"] .historyMore').click();await menu(p,'分屏打开').click();await p.waitForFunction(()=>!document.querySelector('.historyList[aria-busy]'));await p.evaluate(()=>switchPane(1));
            const right=p.locator('.historicalPane');
            await right.waitFor();
            await right.evaluate(x=>x.querySelector('.historyPageDiff')?._finishHistoryLoading?.());
            await right.hover();await p.mouse.wheel(0,2200);
            await p.waitForFunction(()=>panes[1]?.history?.reading?.top>1000&&panes[1].history.reading.anchor);
            await p.waitForTimeout(600);
            const saved=structuredClone(shared.reading[workspace.id]);
            assert.equal(saved.active,1);assert.equal(saved.panes.length,2);
            assert.equal(saved.panes[1].history.entry.id,a.id);
            assert.equal(saved.panes[1].history.comparison.entry.id,b.id);
            assert(!('past' in saved.panes[1].history));assert(!('doc' in saved.panes[1].history.comparison));
            const anchor=saved.panes[1].history.reading.anchor;assert(anchor);
            await p.reload();await p.waitForFunction(()=>readingReady&&panes[1]?.history?.comparison?.entry?.id==='b'.repeat(40));
            const mobile=await fixture(browser,true,shared),q=mobile.p;
            await q.waitForFunction(()=>readingReady&&document.querySelector('.historicalPane.activepane'));
            for(const page of [p,q])await page.waitForFunction(a=>{
                const pane=document.querySelector('.historicalPane'),section=[...pane.querySelectorAll('.historyDiffSection')].find(x=>x._viewportOwner===a.owner),part=section?.querySelectorAll('.viewportDiffPart')[a.index];
                if(!part)return false;
                const rect=part.getBoundingClientRect();
                return Math.abs((pane.getBoundingClientRect().top-rect.top)/Math.max(1,rect.height)-a.fraction)<.15;
            },anchor);
            await q.locator('.historicalPane .closePane').tap();
            await q.waitForTimeout(600);
            assert.equal(shared.reading[workspace.id].panes.length,1);
            assert.deepEqual(mobile.errors,[]);await mobile.context.close();
            await p.reload();await p.waitForFunction(()=>readingReady&&panes.length===1);
            if(await p.locator('#historyPanel').isHidden())await headerControl(p,'historyButton');
            await p.locator('.historyRow[data-commit="'+a.id+'"] .historyMore').click();
            await menu(p,'查看差异').click();
            await p.waitForFunction(()=>liveDiff?.mode==='diff'&&panes.length===1);
            await p.waitForTimeout(600);assert.equal(shared.reading[workspace.id].liveDiff.entry.id,a.id);
            await p.reload();await p.waitForFunction(()=>readingReady&&liveDiff?.mode==='diff'&&panes.length===1);
            assert.equal(shared.reading[workspace.id].liveDiff.mode,'diff');
            const left=p.locator('#panes > .pane').first(),liveToggle=left.locator('[data-review-toggle]');
            await p.evaluate(()=>{$('dual').click();activateReviewPane(0)});
            if(await p.locator('#historyPanel').isHidden())await headerControl(p,'historyButton');
            await p.locator('.historyRow[data-commit="'+a.id+'"] .historyMore').click();await menu(p,'分屏打开').click();await p.waitForFunction(()=>!document.querySelector('.historyList[aria-busy]'));await p.evaluate(()=>switchPane(1));
            await right.waitFor();
            const historyToggle=right.locator('[data-history-review-toggle]');
            assert.equal(await liveToggle.innerText(),'Diff');
            assert(await left.locator('.historyRemoved:visible').count()>0);
            assert(await right.locator('.historyRemoved:visible').count()>0);
            await historyToggle.click();
            assert.equal(await historyToggle.innerText(),'增量');
            assert.equal(await right.locator('.historyRemoved:visible').count(),0);
            assert(await right.locator('.historyAdded:visible').count()>0);
            assert(await left.locator('.historyRemoved:visible').count()>0);
            assert.equal(await right.locator('[contenteditable=true],math-field').count(),0);
            await liveToggle.click();
            assert.equal(await liveToggle.innerText(),'增量');
            await p.waitForTimeout(600);
            await p.reload();await p.waitForFunction(()=>readingReady&&panes[1]?.history?.mode==='additions'&&reviewPaneMode(0)==='additions');
            assert.equal(await historyToggle.innerText(),'增量');
            await historyToggle.click();
            assert(await right.locator('.historyRemoved:visible').count()>0);
            await right.getByRole('button',{name:'退出 Diff',exact:true}).click();
            assert.equal(await liveToggle.innerText(),'增量');
            assert.deepEqual(desktop.errors,[]);assert.deepEqual(mobile.errors,[]);
            await desktop.context.close();
            console.log('PASS: persisted historical diff, scroll anchor, desktop reload, mobile reopen, closing, live diff only');return;
        }
        if(process.argv.includes('--history-only')){
            const workspace={...data.state.workspace,history:true},a={id:'a'.repeat(40),time:'2026-11-26T10:00:00Z',source:'editor',message:'Automatic save',tag:null},b={id:'b'.repeat(40),time:'2026-11-26T09:58:00Z',source:'editor',message:'Automatic save',tag:null},c={id:'c'.repeat(40),time:'2026-11-26T09:55:00Z',source:'agent',message:'Agent edit',tag:{id:'v',name:'Named'}};
            const past=structuredClone(data.state);past.thesis[0].body='Historical body.\n\n:::equation history-eq\nx^2\n:::';
            past.thesis[1].body='**Historical child**.';
            const shared={workspace,state:structuredClone(data.state),reading:{},recent:[],history:[a,b,c],versions:{[a.id]:data.state,[b.id]:past,[c.id]:past},allowRestore:true};
            const {p,context,errors}=await fixture(browser,false,shared);
            const historyLabel='历史版本';
            for(const selector of ['.pane .part-text .richText','.pane [data-object="demo-eq"] .partLabel','.pane [data-subfigure="demo-subfig"] img','#nav [data-node-id="demo-start"] .navlabel']){
                await contextAt(p,p.locator(selector).first());
                assert(!(await p.locator('#menu button').allTextContents()).includes(historyLabel),selector);
            }
            await p.evaluate(()=>{setView('blocks')});
            await contextAt(p,p.locator('.annotationRow').first());
            assert(!(await p.locator('#menu button').allTextContents()).includes(historyLabel));
            await p.evaluate(()=>{setView('thesis');select('demo-start',0);$('menu').hidden=true});
            await p.locator('#workspaceName').click();await p.locator('#saveVersion').click();
            await p.getByText('已保存版本：2026-11-26 10:00:00',{exact:true}).waitFor();
            assert.equal(shared.tagCalls,1);assert.equal(await p.locator('#dialog').isVisible(),false);
            await headerControl(p,'historyButton','click');
            await p.locator('.historyRow.named').first().waitFor();
            assert.equal(await p.getByRole('combobox',{name:'历史范围'}).count(),0);
            assert.equal(await p.getByRole('combobox',{name:'修改者'}).count(),1);
            assert.equal(shared.historyRequests.at(-1),null);
            await p.evaluate(()=>{closeHistoryPanel();select('demo-method',0)});
            await headerControl(p,'historyButton','click');
            await p.locator('.historyRow.named').first().waitFor();
            assert.equal(shared.historyRequests.at(-1),null);
            await p.evaluate(()=>{closeHistoryPanel();select('demo-start',0)});
            await headerControl(p,'historyButton','click');
            await p.locator('.historyRow.named').first().waitFor();
            assert.equal(await p.locator('.historyGroup').count(),1);
            assert.equal(await p.locator('.historyGroup').evaluate(x=>x.open),false);
            assert.equal(await p.locator('.historyGroup .historyRow').count(),0,'Collapsed groups must not render rows');
            const group=p.locator('.historyGroup'),summary=group.locator('summary');
            await summary.click({button:'right'});
            assert.deepEqual(await p.locator('#menu button').allTextContents(),['展开版本组','打开历史','分屏打开','查看差异']);
            await menu(p,'展开版本组').click();
            assert.equal(await group.evaluate(x=>x.open),true);
            const groupedRow=group.locator('.historyRow').first();await groupedRow.waitFor();const groupedId=await groupedRow.getAttribute('data-commit');
            await groupedRow.click({button:'right'});
            assert(await menu(p,'查看差异').isVisible());
            assert(await menu(p,'设置版本名称').isVisible());
            assert.equal(await menu(p,'查看历史版本').count(),0);
            await menu(p,'复制版本 ID').click();
            await p.waitForFunction(id=>localClipboard===id,groupedId);
            await summary.click({button:'right'});await menu(p,'折叠版本组').click();
            assert.equal(await group.evaluate(x=>x.open),false);
            await p.locator('.historyDate').click({button:'right'});
            assert.equal(await p.locator('#menu').isVisible(),false);
            const row=p.locator('.historyRow').filter({hasText:'Named'});
            await row.click({button:'right'});await menu(p,'设置版本名称').click();
            const rename=p.getByRole('textbox',{name:'版本名称'});await rename.fill('Renamed');await rename.press('Enter');
            await p.locator('.historyRow').filter({hasText:'Renamed'}).waitFor();
            const liveBody=await p.evaluate(()=>find('demo-start').body);
            await p.locator('.historyRow').filter({hasText:'Renamed'}).click({button:'right'});await menu(p,'查看差异').click();
            await p.locator('.reviewControls').waitFor();
            assert.equal(await p.locator('#panes > .pane').count(),1);
            assert((await p.locator('.reviewGhost').allTextContents()).join(' ').includes('Historical body.'));
            assert.equal(await p.locator('#dialog').isVisible(),false);
            assert(await p.locator('.reviewGhost .historyRemoved .katex').count()>0);
            assert(await p.locator('.reviewGhost .historyRemoved strong').count()>0);
            assert.equal(await p.locator('.reviewGhost [contenteditable=true],.reviewGhost math-field').count(),0);
            assert.equal(await p.evaluate(()=>find('demo-start').body),liveBody);
            assert.equal(await p.evaluate(()=>positionSnapshot().panes.length),1);
            assert.equal(await p.evaluate(()=>positionSnapshot().liveDiff.entry.id),c.id);
            assert.equal(await p.evaluate(()=>positionSnapshot().liveDiff.mode),'diff');
            await p.locator('#nav [data-node-id="demo-method"] .navlabel').click();
            assert((await p.locator('.reviewGhost').allTextContents()).join(' ').includes('Historical child'));
            assert(!(await p.locator('.reviewGhost').allTextContents()).join(' ').includes('Historical body.'));
            await p.evaluate(()=>{find('demo-method').body='Live edited child.';change(true)});
            await p.waitForFunction(()=>document.querySelector('.richText')?.innerText.includes('Live edited child.'));
            await p.evaluate(()=>select('demo-start',0));
            assert.equal(await p.getByRole('button',{name:'查看历史版本',exact:true}).count(),0);
            assert.equal(await p.locator('.reviewControls').count(),1);
            await p.getByRole('button',{name:'退出 Diff',exact:true}).click();
            assert.equal(await p.locator('#panes > .pane').count(),1);
            if(await p.locator('#historyPanel').isHidden())await headerControl(p,'historyButton','click');
            await p.locator('.historyRow').filter({hasText:'Renamed'}).waitFor();
            await p.locator('.historyRow').filter({hasText:'Renamed'}).click({button:'right'});await menu(p,'查看差异').click();
            await p.locator('.reviewControls').waitFor();assert((await p.locator('.reviewGhost').allTextContents()).join(' ').includes('Historical body.'));
            await p.getByRole('button',{name:'退出 Diff',exact:true}).click();
            if(await p.locator('#historyPanel').isHidden())await headerControl(p,'historyButton','click');
            await p.locator('.historyRow').filter({hasText:'Renamed'}).click({button:'right'});await menu(p,'恢复版本').click();
            await p.waitForFunction(()=>find('demo-start').body.startsWith('Historical body.'));
            assert.equal(shared.restoreCalls,1);assert.deepEqual(errors,[]);await context.close();
            const mobile=await fixture(browser,true,shared);await headerControl(mobile.p,'historyButton','tap');
            await mobile.p.locator('.historyRow.named').first().waitFor();assert.equal(await mobile.p.locator('#headerMorePanel #saveVersion').count(),0);
            await mobile.p.locator('.historyGroup summary').click({button:'right'});
            await menu(mobile.p,'展开版本组').tap();
            assert.equal(await mobile.p.locator('.historyGroup').evaluate(x=>x.open),true);
            const mobileRow=mobile.p.locator('.historyGroup .historyRow').first(),mobileId=await mobileRow.getAttribute('data-commit');
            await mobileRow.locator('.historyMore').tap();
            assert(await menu(mobile.p,'查看差异').isEnabled());
            await menu(mobile.p,'复制版本 ID').tap();
            await mobile.p.waitForFunction(id=>localClipboard===id,mobileId);
            await mobile.p.locator('.historyRow').filter({hasText:'Renamed'}).locator('.historyMore').tap();await menu(mobile.p,'分屏打开').tap();
            await mobile.p.locator('.historicalPane.activepane').waitFor();
            assert(await mobile.p.locator('.historyPreview').isVisible());
            assert(await mobile.p.locator('.historyPageDiff').isVisible());
            for(const [id,body,count] of [[a.id,data.state.thesis[0].body,2],[b.id,past.thesis[0].body,3]]){
                await headerControl(mobile.p,'historyButton','tap');
                await mobile.p.locator('.historyGroup summary').click({button:'right'});await menu(mobile.p,'展开版本组').tap();
                await mobile.p.locator(`.historyRow[data-commit="${id}"] .historyMore`).tap();
                assert(await menu(mobile.p,'恢复版本').isEnabled());
                await menu(mobile.p,'恢复版本').tap();
                await mobile.p.waitForFunction(({body,count})=>find('demo-start').body===body&&db.revision==='restore-'+count,{body,count});
                assert.equal(shared.restoreCalls,count);
                assert(await mobile.p.locator('.historicalPane.activepane').isVisible());
                assert.equal(await mobile.p.locator('.historyPreview [contenteditable=true],.historyPreview math-field').count(),0);
            }
            await mobile.p.locator('.historicalPane').getByRole('button',{name:'退出 Diff',exact:true}).tap();
            assert(await mobile.p.locator('#panes > .pane').nth(1).isVisible());
            assert.equal(await mobile.p.locator('#panes > .pane').count(),2);
            assert(await mobile.p.evaluate(()=>panes.every(p=>!p.history&&p.version.mode==='normal')));
            await mobile.p.locator('.pane.activepane .paneSwitch').tap();
            assert(await mobile.p.locator('#panes > .pane').first().isVisible());
            assert.deepEqual(mobile.errors,[]);await mobile.context.close();
            console.log('PASS: direct save tag, grouping, inline rename, rendered scoped diff, live updates, restore, mobile history');return
        }
        if(process.argv.includes('--formula-paste-scroll-only')||process.argv.includes('--paste-viewport-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                await p.evaluate(()=>{const n=find('demo-method');n.body='Long paragraph '+('some words '.repeat(450))+' end.\n\n\n\n:::equation source-eq\n\\frac{a}{b}\n:::\n\n'+('Tail paragraph\n\n'.repeat(35));select(n.id,0)});
                const area=p.locator('.pane.activepane .part-text .richText').first();
                const before=await area.evaluate(a=>{const pane=a.closest('.pane');pane._restoringReading=false;a.focus({preventScroll:true});const r=document.createRange(),t=a.querySelector('p').firstChild;r.setStart(t,t.length-5);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r);pane.scrollTop+=caretBounds(r).top-pane.querySelector('.toolbar').getBoundingClientRect().bottom-100;return pane.scrollTop});
                await area.evaluate(a=>{const d=new DataTransfer();d.setData('application/x-latex','\\frac{a}{b}');d.setData('text/plain','$$ \\frac{a}{b} $$');a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}))});
                await p.waitForTimeout(500);
                const result=await area.evaluate(a=>{const pane=a.closest('.pane'),atom=a.querySelector('.inlineMathAtom'),s=getSelection();return {scroll:pane.scrollTop,atom:atom?.getBoundingClientRect().toJSON(),area:a.getBoundingClientRect().toJSON(),caret:caretBounds(s.getRangeAt(0))?.toJSON(),top:pane.querySelector('.toolbar').getBoundingClientRect().bottom,bottom:pane.getBoundingClientRect().bottom}});
                assert(result.atom&&result.atom.top>=result.top&&result.atom.bottom<=result.bottom,JSON.stringify(result));assert(Math.abs(result.scroll-before)<=3,JSON.stringify({mobile,before,...result}));assert.deepEqual(errors,[]);await context.close()
            }
            console.log('PASS: inline formula paste preserves visible insertion scroll on desktop and mobile');if(process.argv.includes('--formula-paste-scroll-only'))return
        }
        if(process.argv.includes('--clipboard-viewport-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                try{
                    await p.evaluate(()=>{
                        const n=find('demo-method'),past=structuredClone(db);
                        const paragraphs=Array.from({length:40},(_,i)=>'Paragraph '+i+' '+('some words '.repeat(12)));
                        n.body=paragraphs.join('\n\n');past.thesis.find(x=>x.id===n.id).body=paragraphs.map((v,i)=>i===8?v+' OLD':v).join('\n\n');
                        select(n.id,0);openLiveDiff({id:'a'.repeat(40),time:'2026-12-01T00:00:00Z'},past);
                    });
                    for(const mode of ['diff','additions','normal']){
                        await p.evaluate(mode=>{const n=find('demo-method');n.body=Array.from({length:40},(_,i)=>'Paragraph '+i+' '+('some words '.repeat(12))).join('\n\n');select(n.id,0);setReviewMode(mode)},mode);
                        const selectRange=()=>p.evaluate(()=>{
                            const pane=document.querySelector('.pane.activepane'),areas=pane.querySelectorAll('.part-text .richText'),a=areas[8],b=areas[10],r=document.createRange();
                            a.focus({preventScroll:true});r.setStart(a.querySelector('p').firstChild,0);r.setEnd(b.querySelector('p').firstChild,10);
                            const s=getSelection();s.removeAllRanges();s.addRange(r);
                            pane._restoringReading=false;pane.scrollTop+=b.getBoundingClientRect().top-pane.querySelector('.toolbar').getBoundingClientRect().bottom-100;
                            return {top:pane.scrollTop,body:find('demo-method').body}
                        });
                        const before=await selectRange();
                        const action=async(type)=>{
                            if(!mobile){await p.keyboard.press(type==='copy'?'Control+c':'Control+x');return}
                            await p.evaluate(async type=>{
                                const s=getSelection(),root=s.anchorNode.parentElement.closest('.visualDocument');
                                const target=s.anchorNode.parentElement;
                                const item=root._clipboardMenu({target,useCurrentSelection:true,preview:true}).find(i=>i[0]===(type==='copy'?'\u590d\u5236':'\u526a\u5207'));
                                if(!item||item[2])throw Error('Unavailable '+type);
                                await item[1]()
                            },type)
                        };
                        const check=async(before)=>{await p.waitForTimeout(450);const top=await p.evaluate(()=>document.querySelector('.pane.activepane').scrollTop);assert(Math.abs(top-before.top)<=3,JSON.stringify({mobile,mode,before:before.top,top}))};
                        await action('copy');await check(before);assert.equal(await p.evaluate(()=>find('demo-method').body),before.body);
                        assert.match(await p.evaluate(()=>navigator.clipboard.readText()),/Paragraph 8/);
                        const cutBefore=await selectRange();await action('cut');await check(cutBefore);
                        assert.notEqual(await p.evaluate(()=>find('demo-method').body),cutBefore.body);
                        assert.match(await p.evaluate(()=>navigator.clipboard.readText()),/Paragraph 8/);
                        await p.waitForTimeout(2300);
                        assert.equal(await p.evaluate(()=>panes[active].id),'demo-method');
                    }
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: copy and cut preserve the reading viewport in Diff, additions and normal modes on desktop and mobile');return
        }
        if(process.argv.includes('--paste-viewport-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                await p.evaluate(()=>{const n=find('demo-method');n.body=Array.from({length:25},(_,i)=>'Paragraph '+i+' '+('some words '.repeat(15))).join('\n\n');select(n.id,0)});
                const area=p.locator('.pane.activepane .part-text .richText').nth(5);
                const paste=async(text)=>area.evaluate((a,text)=>{placeCaret();const pane=a.closest('.pane'),top=pane.querySelector('.toolbar').getBoundingClientRect().bottom;pane.scrollTop+=a.getBoundingClientRect().top-top-80;const before=pane.scrollTop,d=new DataTransfer();d.setData('text/plain',text);a.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}));return before;function placeCaret(){a.focus({preventScroll:true});const r=document.createRange();r.selectNodeContents(a.querySelector('p')||a);r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)}},text);
                const checkUnchanged=async(before)=>{await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))));const result=await p.evaluate(()=>{const pane=document.querySelector('.pane.activepane'),r=caretBounds(getSelection().getRangeAt(0)),top=pane.querySelector('.toolbar').getBoundingClientRect().bottom;return {scroll:pane.scrollTop,visible:!!r&&r.top>=top&&r.bottom<=pane.getBoundingClientRect().bottom}});assert(result.visible,JSON.stringify(result));assert(Math.abs(result.scroll-before)<=3,JSON.stringify({mobile,before,...result}))};
                await checkUnchanged(await paste(' pasted end'));
                assert((await p.evaluate(()=>find('demo-method').body)).includes('pasted end'));
                await checkUnchanged(await paste(':::equation paste-visible-eq\nx^2\n:::\n\nShort pasted paragraph'));
                const before=await paste(':::equation paste-long-eq\nx^2\n:::\n\n'+Array.from({length:30},(_,i)=>'Long pasted paragraph '+i+' '+('some words '.repeat(15))).join('\n\n')+'\n\nLast pasted paragraph');
                await p.waitForTimeout(500);
                const result=await p.evaluate(()=>{const pane=document.querySelector('.pane.activepane'),s=getSelection(),r=s.getRangeAt(0),rect=caretBounds(r);return {scroll:pane.scrollTop,anchor:s.anchorNode.textContent,offset:s.anchorOffset,offscreen:rect.top>=pane.getBoundingClientRect().bottom}});
                assert(result.anchor.includes('Last pasted paragraph')&&result.offscreen,JSON.stringify(result));
                assert(Math.abs(result.scroll-before)<=3,JSON.stringify({mobile,before,...result}));
                const plainBefore=await paste(' long plain paste '+('words '.repeat(1500)));
                await p.waitForTimeout(500);
                assert(Math.abs(await p.evaluate(()=>document.querySelector('.pane.activepane').scrollTop)-plainBefore)<=3);
                assert((await p.evaluate(()=>find('demo-method').body)).includes('long plain paste'));
                const manualBefore=await paste(' another paste');
                await p.evaluate(()=>{const pane=document.querySelector('.pane.activepane');pane.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:150}));pane.scrollTop+=150});
                await p.waitForTimeout(400);
                assert(await p.evaluate(before=>document.querySelector('.pane.activepane').scrollTop>before+100,manualBefore));
                assert.deepEqual(errors,[]);await context.close()
            }
            console.log('PASS: plain/structured paste preserves viewport even when the insertion end is offscreen on desktop and mobile');return
        }
        if(process.argv.includes('--annotation-figure-highlight-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                const raw='Before [[embed:demo-note]]Alpha\n\n:::figure anchor-fig\nCaption\n\n![Demo](/assets/demo.png "wb-id:anchor-sub wb-width:50")\n:::\n\nGamma[[endembed:demo-note]] after';
                await p.evaluate(raw=>{clearAnnotationPlacement(find('demo-free'));clearAnnotationPlacement(find('demo-note'));find('demo-start').body=raw;reindex();select('demo-start')},raw);
                const card=p.locator('.pane .part-figure'),img=card.locator('img');
                await p.waitForFunction(()=>textAnnotationRanges.length===3&&document.querySelector('.part-figure img')?.naturalWidth>0);
                const textOnly=key=>p.evaluate(key=>{const ranges=[...(CSS.highlights.get(key)||[])];return ranges.length===2&&ranges.every(r=>!r.intersectsNode(document.querySelector('.part-figure img')))},key);
                assert.equal(await textOnly('paper-annotation'),true,'annotation text paint must exclude the image');
                assert.equal(await card.evaluate(c=>getComputedStyle(c).backgroundColor),'rgb(255, 240, 179)');
                await p.evaluate(()=>selectNoteLabel(document.querySelector('.pane .inlineAnnotation[data-note-id="demo-note"]')));
                assert.equal(await textOnly('paper-annotation-selected'),true);
                assert.equal(await card.evaluate(c=>getComputedStyle(c).backgroundColor),'rgb(200, 226, 250)');
                await p.evaluate(()=>clearNoteLabel());
                await p.evaluate(()=>{find('demo-start').body=find('demo-start').body.replace('[[embed:demo-note]]','').replace('[[endembed:demo-note]]','');renderPanes()});
                await p.waitForFunction(()=>!document.querySelector('.part-figure.annotationMathHighlight')&&!CSS.highlights.get('paper-annotation')?.size);
                assert(await img.evaluate(i=>i.complete&&i.naturalWidth>0));
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: annotated images stay outside text paint on desktop and mobile');return
        }
        if(process.argv.includes('--annotation-lines-only')||process.argv.includes('--annotation-anchor-only')){
            for(const mobile of [false,true])await checkAnnotationLines(browser,mobile);
            console.log('PASS: inline note-only lines and caret binding after Enter on desktop and mobile');
            if(process.argv.includes('--annotation-lines-only'))return;
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                await p.evaluate(()=>{clearAnnotationPlacement(find('demo-free'));const n=find('demo-note');n.annotation={owner:'demo-start',quote:'Old quote'};find('demo-start').body='[[embed:demo-note]]Old quote';reindex();select('demo-start')});
                await p.waitForFunction(()=>!CSS.highlights.get('paper-annotation')?.size);
                await p.evaluate(()=>{find('demo-start').body='Before [[embed:demo-note]]Alpha beta\n\nMiddle\n\n:::equation anchor-eq\nx+1\n:::\n\nGamma[[endembed:demo-note]] after';renderPanes()});
                await p.waitForFunction(()=>textAnnotationRanges.length===4);
                assert.equal(await p.locator('.part-equation.annotationMathHighlight').count(),1);
                await p.evaluate(()=>{const a=document.querySelector('.pane .part-text .richText'),n=a.querySelector('p').lastChild;n.data=n.data.replace('Alpha beta','Edited words');a.dispatchEvent(new Event('input',{bubbles:true}))});
                await p.waitForFunction(()=>textAnnotationRanges.some(x=>x.range.toString().includes('Edited words')));
                // Use the real editor insertion path inside the annotated interval.
                await p.locator('.pane .part-text .richText').nth(1).evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a.querySelector('p'));r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)});
                await p.keyboard.press('Enter');await p.keyboard.insertText('Inserted paragraph');
                await p.waitForFunction(()=>find('demo-start').body.includes('Inserted paragraph')&&textAnnotationRanges.some(x=>x.range.toString().includes('Inserted paragraph')));
                await p.locator('.pane .part-text .richText').nth(1).evaluate(a=>{const root=a.closest('.visualDocument');root._contentInsertMenu({target:a,useCurrentSelection:true})[1][1]()});
                await p.waitForFunction(()=>document.querySelectorAll('.part-equation.annotationMathHighlight').length===2).catch(async e=>{console.error('anchor insertion',mobile,errors,await p.evaluate(()=>({body:find('demo-start').body,ranges:textAnnotationRanges.map(x=>x.card._part.kind),equations:document.querySelectorAll('.part-equation').length})));throw e});
                await p.evaluate(()=>renderPanes());
                await p.waitForFunction(()=>textAnnotationRanges.some(x=>x.range.toString().includes('Edited words')));
                assert(await p.evaluate(()=>find('demo-start').body.includes('[[endembed:demo-note]]')));
                assert.deepEqual(errors,[]);await context.close()
            }
            console.log('PASS: anchor spans edited text, paragraphs and objects; old quote-only note is a point');return
        }
        if(process.argv.includes('--annotation-math-highlight-only')){
            for(const mobile of [false,true]){
                const {p,context,errors}=await fixture(browser,mobile);
                await p.evaluate(()=>{clearAnnotationPlacement(find('demo-free'));const n=find('demo-note');clearAnnotationPlacement(n);n.annotation={owner:'demo-start',quote:'Alpha  Omega',mode:'selection'};find('demo-start').body='[[embed:demo-note]]Alpha $a+b$ Omega[[endembed:demo-note]] then $c^2$ end';reindex();select('demo-start')});
                const area=p.locator('.pane .part-text .richText').first(),atoms=area.locator('.inlineMathAtom');
                await p.waitForFunction(()=>document.querySelectorAll('.annotationMathHighlight').length===1);
                assert.equal(await atoms.first().evaluate(a=>a.classList.contains('annotationMathHighlight')),true);
                assert.equal(await atoms.first().evaluate(a=>getComputedStyle(a).backgroundColor),'rgb(255, 240, 179)');
                await area.locator('.inlineAnnotation').evaluate(chip=>chip._openNote());
                await p.waitForFunction(()=>document.querySelector('.annotationMathSelected'));
                await p.evaluate(()=>{closeWorkbenchDialog();clearNoteLabel()});
                await p.waitForFunction(()=>!document.querySelector('.annotationMathSelected'));
                // New annotations ending at an atom preserve that endpoint, including formula-only selections.
                await area.evaluate(a=>{const atom=a.querySelectorAll('.inlineMathAtom')[1],r=document.createRange();r.selectNode(atom);const binding=a.closest('.visualDocument')._rangeAnnotationBinding(r);if(!binding?.end)throw Error('missing formula binding');const b=atom.getBoundingClientRect();newAnnotation(binding,{clientX:b.left,clientY:b.bottom})});
                await p.locator('#dialog .richText').first().fill('Formula annotation');
                await p.evaluate(()=>closeWorkbenchDialog());
                await p.waitForFunction(()=>document.querySelectorAll('.annotationMathHighlight').length===2);
                await p.evaluate(()=>renderPanes());
                await p.waitForFunction(()=>document.querySelectorAll('.annotationMathHighlight').length===2);
                assert.equal(await atoms.nth(1).evaluate(a=>a.classList.contains('annotationMathHighlight')),true);
                await p.evaluate(()=>{const note=db.blocks.find(n=>n.id!=='demo-note'&&n.body.includes('Formula annotation'));deleteNode(note)});
                await p.waitForFunction(()=>document.querySelectorAll('.annotationMathHighlight').length===1);
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: legacy and formula-only annotation math highlights on desktop/mobile');return
        }
        if(process.argv.includes('--annotation-highlight-only')){
            for(const isMobile of [false,true]){
                const {p,context,errors}=await fixture(browser,isMobile);
                await p.evaluate(()=>select('demo-start'));
                const area=p.locator('.pane .part-text .richText').first();
                const original=await p.evaluate(()=>find('demo-start').body);
                const selectQuote=()=>area.evaluate((a,mobile)=>{
                    a.focus();const t=a.querySelector('p').firstChild,r=document.createRange();
                    r.setStart(t,0);r.setEnd(t,9);getSelection().removeAllRanges();getSelection().addRange(r);
                    if(!mobile){const b=r.getBoundingClientRect(),e=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:b.left+2,clientY:b.top+2});e.useCurrentSelection=true;a.dispatchEvent(e)}
                    scheduleToolbarUpdate();return r.toString();
                },isMobile);
                const createNote=async()=>{if(isMobile){await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="新建批注"]').getAttribute('aria-disabled')==='false');await p.locator('#floatingTools [data-tool="新建批注"]').tap()}else await menu(p,'新建批注').click()};
                const quote=await selectQuote();
                assert(quote.length);
                await createNote();
                await p.locator('#dialog .richText').first().fill('New selected-text note');
                await p.evaluate(()=>closeWorkbenchDialog());
                await p.waitForFunction(quote=>[...(CSS.highlights.get('paper-annotation')||[])].some(r=>r.toString()===quote),quote);
                assert(await p.evaluate(quote=>db.blocks.some(n=>n.annotation?.owner==='demo-start'&&find('demo-start').body.includes('[[embed:'+n.id+']]'+quote+'[[endembed:'+n.id+']]')),quote));
                await p.evaluate(()=>renderPanes());
                await p.waitForFunction(quote=>[...(CSS.highlights.get('paper-annotation')||[])].some(r=>r.toString()===quote),quote);
                await p.evaluate(()=>undo(false));
                await p.waitForFunction(original=>find('demo-start').body===original,original);
                await p.waitForFunction(()=>!CSS.highlights.get('paper-annotation')?.size);
                await selectQuote();
                await createNote();
                await p.locator('#dialog .richText').first().fill('New selected-text note');
                await p.evaluate(()=>closeWorkbenchDialog());
                await p.waitForFunction(quote=>[...(CSS.highlights.get('paper-annotation')||[])].some(r=>r.toString()===quote),quote);
                assert(await p.evaluate(quote=>db.blocks.some(n=>n.annotation?.owner==='demo-start'&&find('demo-start').body.includes('[[embed:'+n.id+']]'+quote+'[[endembed:'+n.id+']]')),quote));
                await p.waitForFunction(()=>textAnnotationRanges.length>0);
                const noteId=await p.evaluate(()=>textAnnotationRanges[0].chip.dataset.noteId);
                const point=await p.evaluate(()=>{const r=textAnnotationRanges[0].range.getClientRects()[0];return {x:r.left+r.width/2,y:r.top+r.height/2}});
                await p.locator('.pane .inlineAnnotation[data-note-id="'+noteId+'"]').evaluate(chip=>chip._openNote());
                await p.waitForFunction(id=>dialog.open&&selectedNoteId===id&&dialog._noteId===id,noteId);
                assert.equal(await p.evaluate(()=>CSS.highlights.get('paper-annotation-selected')?.size),1);
                assert.equal(await p.locator('.pane .inlineAnnotation[data-note-id="'+noteId+'"]').getAttribute('aria-pressed'),'true');
                const edit=p.locator('#dialog .richText').first();
                if(isMobile)await edit.tap();else await edit.click();
                await p.waitForFunction(()=>!selectedNoteId&&!CSS.highlights.has('paper-annotation-selected'));
                await edit.fill('Edited annotation');await p.keyboard.press('Backspace');
                assert(await p.evaluate(id=>!!find(id),noteId));
                const handle=p.locator('#dialog .noteWindowHandle');
                if(isMobile)await handle.tap();else await handle.click();
                await p.waitForFunction(id=>selectedNoteId===id,noteId);
                await p.keyboard.press(isMobile?'Backspace':'Delete');
                await p.waitForFunction(id=>deletedAnnotation(id)&&!dialog.open&&!CSS.highlights.get('paper-annotation')?.size,noteId);
                assert.equal(await p.evaluate(()=>visibleAnnotationBody(find('demo-start').body,deletedAnnotationTargets)),original);
                await p.evaluate(()=>undo(false));
                await p.waitForFunction(quote=>[...(CSS.highlights.get('paper-annotation')||[])].some(r=>r.toString()===quote),quote);
                assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: selected text annotation highlights, rerender and undo on desktop/mobile');return
        }
        if(process.argv.includes('--reconnect-only')){
            for(const mobile of [false,true]){
                const shared={workspace:{...data.state.workspace,history:true},state:structuredClone(data.state),reading:{},recent:[],history:[{id:'test-head',tag:null}]};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                try{
                    async function exportDraft(){
                        if(await p.locator('#status').isVisible())await p.locator('#status').click();
                        else await headerControl(p,'headerStatusDetail','tap');
                        const download=p.waitForEvent('download');
                        await p.getByRole('button',{name:'导出草稿',exact:true}).click();
                        const file=await download;
                        assert.match(file.suggestedFilename(),/^petex-draft-.*\.json$/);
                        const draft=JSON.parse(fs.readFileSync(await file.path(),'utf8'));
                        assert.equal(draft.documentId,shared.workspace.id);
                        assert.deepEqual(draft.local,await p.evaluate(()=>db?editableSnapshot():unopenedDraft.local));
                        await p.locator('#closeDialog').click();
                        return draft;
                    }
                    await exportDraft();
                    await p.evaluate(()=>select('demo-start'));
                    if(!mobile){
                        // Server accepted the edit but its response never reached the tab.
                        await p.evaluate(async()=>{
                            const original=window.fetch;
                            window.fetch=async(url,options)=>{
                                const response=await original(url,options);
                                if(!String(url).includes('/api/save'))return response;
                                window.fetch=original;
                                return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason)));
                            };
                            find('demo-start').body+=' accepted';change(true);clearTimeout(timer);await save();
                        });
                        assert(await p.evaluate(()=>reconnecting&&$('layout').inert));
                        await p.waitForFunction(()=>!dirty&&!reconnecting);
                        assert(await p.evaluate(()=>!lostDraft&&find('demo-start').body.endsWith(' accepted')));
                    }
                    await context.setOffline(true);
                    await p.waitForFunction(()=>reconnecting&&$('layout').inert);
                    const before=await p.evaluate(()=>editableSnapshot());
                    await p.keyboard.type('blocked');
                    assert.deepEqual(await p.evaluate(()=>editableSnapshot()),before);
                    await context.setOffline(false);
                    await p.waitForFunction(()=>!reconnecting&&!$('layout').inert);
                    shared.unavailable=true;
                    await p.evaluate(async()=>{find('demo-start').body+='\nLocal offline edit.';change(true);clearTimeout(timer);await save()});
                    await p.waitForFunction(()=>reconnecting&&dirty&&document.querySelector('#status').textContent.includes('网络断开'));
                    await p.evaluate(()=>draftQueue);
                    assert.equal(await p.evaluate(async()=>!!(await draftAccess(draftKey(),null,true))?.local.thesis.find(n=>n.id==='demo-start').body.includes('Local offline edit.')),true);
                    const downloaded=await exportDraft();
                    assert(downloaded.local.thesis.find(n=>n.id==='demo-start').body.includes('Local offline edit.'));
                    assert(!downloaded.base.thesis.find(n=>n.id==='demo-start').body.includes('Local offline edit.'));
                    assert(await p.evaluate(()=>dirty&&reconnecting));
                    shared.projectionFailure=true;shared.unavailable=false;
                    await p.waitForFunction(()=>!reconnecting&&document.querySelector('#status').textContent.includes('转换失败'));
                    await exportDraft();
                    shared.projectionFailure=false;
                    await p.waitForFunction(()=>!reconnecting&&!dirty&&find('demo-start').body.includes('Local offline edit.'));
                    assert(shared.state.thesis.find(n=>n.id==='demo-start').body.includes('Local offline edit.'));
                    shared.projectionFailure=true;
                    await p.evaluate(async()=>{find('demo-start').body+='\nEdit before reload.';change(true);clearTimeout(timer);await save();await draftQueue});
                    assert(await p.evaluate(()=>dirty&&!reconnecting&&db.projectionError.includes('example.tex')));
                    await p.reload();
                    await p.waitForFunction(()=>!db&&retryProjection&&unopenedDraft);
                    const retained=await exportDraft();
                    assert(retained.local.thesis.find(n=>n.id==='demo-start').body.includes('Edit before reload.'));
                    shared.projectionFailure=false;
                    await p.waitForFunction(()=>db&&!dirty&&find('demo-start').body.includes('Edit before reload.'));
                    shared.unavailable=true;await p.evaluate(()=>markVersion());
                    await p.waitForFunction(()=>reconnecting);
                    shared.unavailable=false;
                    await p.waitForFunction(()=>!reconnecting&&!syncNeeded);
                    await p.evaluate(()=>markVersion());assert.equal(shared.tagCalls,1);
                    assert.deepEqual(errors,[]);
                }finally{await context.close()}
            }
            console.log('PASS: desktop/mobile automatic reconnect, draft recovery and manual version retry');return;
        }
        if(process.argv.includes('--sync-only')){
            const shared={workspace:data.state.workspace,state:structuredClone(data.state),reading:{},recent:[]};
            const desktop=await fixture(browser,false,shared),mobile=await fixture(browser,true,shared),p=desktop.p,q=mobile.p;
            const edit=async(page,id,body)=>page.evaluate(([id,body])=>{find(id).body=body;change(true);clearTimeout(timer)},[id,body]);
            const a='Paragraph A.\n\n:::equation sync-eq\nx=1\n:::\n\nParagraph B.\n';
            await edit(p,'demo-start',a);await p.evaluate(()=>save());await q.waitForFunction(a=>find('demo-start').body===a,a);
            // An idle caret must not hold a remote update until blur. Preserve
            // an unchanged paragraph, and do not interrupt an active IME.
            await p.evaluate(()=>{select('demo-start');const area=document.querySelector('.pane .part-text .richText');area.focus();const r=document.createRange();r.setStart(area.querySelector('p').firstChild,4);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r);area.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))});
            const remoteBody=a.replace('Paragraph B.','Remote paragraph B.');
            await edit(q,'demo-start',remoteBody);await q.evaluate(()=>save());await p.evaluate(()=>signalSync());
            await p.waitForFunction(()=>syncNeeded);assert.equal(await p.evaluate(()=>find('demo-start').body),a);
            await p.evaluate(()=>document.activeElement.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true})));
            await p.waitForFunction(remote=>find('demo-start').body===remote&&!syncNeeded,remoteBody,{timeout:3500});
            assert.equal(await p.evaluate(()=>document.activeElement.matches('.richText')&&getSelection().anchorOffset===4),true);
            await edit(q,'demo-start',a);await q.evaluate(()=>save());await p.waitForFunction(a=>find('demo-start').body===a,a);
            // A stale tab follows the server and offers its discarded input once.
            for(const suffix of ['one','two']){
                await q.waitForFunction(()=>!syncBusy&&!syncLoading);await q.evaluate(()=>{syncBusy=true});
                await edit(q,'demo-start','mobile '+suffix);
                await edit(p,'demo-start','desktop '+suffix);await p.evaluate(()=>save());
                await p.waitForFunction(()=>!dirty&&!saving);
                await q.evaluate(()=>{syncBusy=false;return save()});
                await q.waitForFunction(()=>!syncBusy&&!saving);
                await q.waitForFunction(text=>!dirty&&!dialog.open&&find('demo-start').body===text,'desktop '+suffix);
                await q.evaluate(()=>draftQueue);
                await q.reload();await q.locator('#lostDraft').waitFor();
                if(suffix==='one'){
                    await q.getByRole('button',{name:'关闭草稿提示'}).tap();
                    assert(await q.locator('#lostDraft').isHidden());
                    await q.evaluate(()=>draftQueue);await q.reload();await q.waitForFunction(()=>db&&!syncLoading);
                    assert(await q.locator('#lostDraft').isHidden());
                    await q.locator('#status').tap();
                }
                const downloading=q.waitForEvent('download');
                await q.locator(suffix==='one'?'#downloadLostDraft':'#lostDraft button:first-child').tap();
                const draft=JSON.parse(fs.readFileSync(await (await downloading).path(),'utf8'));
                assert.equal(draft.local.thesis.find(n=>n.id==='demo-start').body,'mobile '+suffix);
                if(suffix==='one')await q.locator('#closeDialog').tap();
            }
            await q.evaluate(()=>{firstEditAt=Date.now()-11000;lastEditAt=Date.now()});
            await edit(q,'demo-start','continued');await q.evaluate(()=>save());
            await q.waitForFunction(()=>!dirty&&$('lostDraft').hidden);
            await q.evaluate(()=>draftQueue);await q.reload();await q.waitForFunction(()=>db&&!syncLoading);
            assert.equal(await q.locator('#lostDraft').isVisible(),false);
            assert.deepEqual(desktop.errors,[]);assert.deepEqual(mobile.errors,[]);await desktop.context.close();await mobile.context.close();console.log('PASS: desktop/mobile live refresh, server authority, latest lost draft download, reload and expiry');return;
        }
        if(process.argv.includes('--independent-layout-only')){await checkIndependentHomeLayout(browser,false);await checkIndependentHomeLayout(browser,true);console.log('PASS: independent document/annotation layouts, dual and diff restored after reload on desktop/mobile');return}
        if(process.argv.includes('--reading-switch-only')){await checkTreeReturn(browser,false);await checkTreeReturn(browser,true);console.log('PASS: tree return and shared position across desktop/mobile; explicit network jump');return}
        if(process.argv.includes('--caret-handle-only')){
            const {p,context,errors}=await fixture(browser,true);
            const original='Outside [[embed:demo-note]]Highlighted words[[endembed:demo-note]] tail.\n';
            await p.evaluate(raw=>{const n=find('demo-note');clearAnnotationPlacement(n);n.annotation={owner:'demo-start',mode:'selection'};find('demo-start').body=raw;reindex();select('demo-start')},original);
            const area=p.locator('.pane .part-text .richText').first(),handle=p.locator('.caretHandle:visible');
            const point=(text,offset)=>area.evaluate((a,{text,offset})=>{const w=document.createTreeWalker(a,NodeFilter.SHOW_TEXT);let t;while(t=w.nextNode()){if(t.data.startsWith(text)){const r=document.createRange();r.setStart(t,offset);r.collapse(true);const b=caretBounds(r);return {x:b.left,y:(b.top+b.bottom)/2}}}throw Error('missing text '+text)},{text,offset});
            const check=(text,offset)=>p.waitForFunction(({text,offset})=>{const s=getSelection();return s.isCollapsed&&s.anchorNode?.textContent.startsWith(text)&&s.anchorOffset===offset},{text,offset});
            const cdp=await context.newCDPSession(p);
            const drag=async(text,offset)=>{await handle.waitFor();const h=await handle.boundingBox(),from={x:h.x+h.width/2,y:h.y+15},dest=await point(text,offset),current=await p.evaluate(()=>{const b=caretBounds(getSelection().getRangeAt(0));return {x:b.left,y:(b.top+b.bottom)/2}}),to={x:dest.x+from.x-current.x,y:dest.y+from.y-current.y};await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[from]});for(let i=1;i<=5;i++)await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:from.x+(to.x-from.x)*i/5,y:from.y+(to.y-from.y)*i/5}]});await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await check(text,offset);await handle.waitFor();assert.equal(await p.evaluate(()=>dialog.open),false)};
            const start=await point('Outside',3);await p.touchscreen.tap(start.x,start.y);await check('Outside',3);
            await handle.waitFor();
            const icon=await handle.evaluate(h=>{const stem=getComputedStyle(h,'::before'),knob=getComputedStyle(h,'::after'),r=h.getBoundingClientRect(),c=getSelection().getRangeAt(0).getBoundingClientRect();return {stem:parseFloat(stem.left)+parseFloat(stem.width)/2+new DOMMatrix(stem.transform).m41,knob:parseFloat(knob.left)+parseFloat(knob.width)/2+new DOMMatrix(knob.transform).m41,center:r.width/2,caretCenter:c.left+c.width/2,handleCenter:r.left+r.width/2}});
            assert.equal(icon.stem,icon.center);assert.equal(icon.knob,icon.center);assert(Math.abs(icon.caretCenter-icon.handleCenter)<0.5,JSON.stringify(icon));

            await drag('Outside',3);await drag('Highlighted',6);assert.equal(await area.evaluate(a=>document.activeElement===a),true,JSON.stringify(await p.evaluate(()=>({active:document.activeElement?.outerHTML.slice(0,200),anchor:getSelection().anchorNode?.parentElement?.outerHTML.slice(0,200),handles:[...document.querySelectorAll('.caretHandle')].map(h=>({hidden:h.hidden,owner:h.parentElement._owner}))}))));
            await p.keyboard.insertText('X');await p.waitForFunction(()=>find('demo-start').body.includes('HighliXghted words'));
            const hit=await point('HighliXghted',5);await p.touchscreen.tap(hit.x,hit.y);await check('HighliXghted',5);
            assert.equal(await p.evaluate(()=>dialog.open),false);
            await area.locator('.inlineAnnotation').tap();await p.waitForFunction(()=>dialog.open&&dialog._noteId==='demo-note');
            assert.deepEqual(errors,[]);await context.close();console.log('PASS: mobile caret handle, drag into annotation, edit at caret and open note from marker');return
        }
        if(process.argv.includes('--reading-caret-only')){
            const {p,context,errors}=await fixture(browser,true,null,null,true);
            await p.evaluate(()=>select('demo-start'));
            const area=p.locator('.pane .part-text .richText').first(),caret=p.locator('.readingCaret:visible');
            const original=await p.evaluate(()=>find('demo-start').body);
            const tapAt=async offset=>{
                await area.scrollIntoViewIfNeeded();
                const point=await area.evaluate((a,i)=>{const t=a.querySelector('p').firstChild,r=document.createRange();r.setStart(t,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.left,y:(b.top+b.bottom)/2}},offset);
                await p.touchscreen.tap(point.x,point.y);
                await p.waitForFunction(i=>{const s=getSelection();return s.isCollapsed&&s.anchorOffset===i&&s.anchorNode?.nodeType===3&&!!s.anchorNode.parentElement.closest('.richText')},offset);
                await caret.waitFor({state:'visible'});
            };
            await tapAt(2);await tapAt(5);
            assert.equal(await area.evaluate(a=>a.isContentEditable),false);
            assert.equal(await p.evaluate(()=>document.activeElement?.isContentEditable),false);
            await p.keyboard.press('Delete');await p.keyboard.insertText('X');
            assert.equal(await p.evaluate(()=>find('demo-start').body),original);
            await tapAt(5);
            const note=p.locator('#floatingTools [data-tool="新建批注"]');
            await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="新建批注"]').getAttribute('aria-disabled')==='false');
            await note.tap();await p.locator('#dialog .richText').first().fill('Guest caret note');
            await p.evaluate(()=>closeWorkbenchDialog());
            await p.waitForFunction(()=>db.blocks.some(n=>n.body.includes('Guest caret note')));
            const result=await p.evaluate(()=>{const n=db.blocks.find(n=>n.body.includes('Guest caret note'));return {annotation:n.annotation,body:find('demo-start').body,id:n.id}});
            assert.equal(result.annotation.owner,'demo-start');assert(!result.body.includes('[[endembed:'+result.id+']]'));
            assert.equal(result.body.replace('[[embed:'+result.id+']]',''),original);
            assert.equal(result.body.indexOf('[[embed:'+result.id+']]'),5);
            assert.deepEqual(errors,[]);await context.close();console.log('PASS: mobile read-only tap caret, exact inline annotation, no editable focus or body changes');return
        }
        if(process.argv.includes('--reading-range-note-only')){
            const {p,context,errors}=await fixture(browser,true,null,null,true);
            const original='Alpha first paragraph.\n\nBeta middle paragraph.\n\nGamma final paragraph.\n';
            await p.evaluate(raw=>{find('demo-start').body=raw;reindex();select('demo-start')},original);
            const doc=p.locator('.pane .visualDocument').first(),areas=doc.locator('.part-text .richText');
            const point=(loc,i)=>loc.evaluate((a,i)=>{const t=a.querySelector('p').firstChild,r=document.createRange();r.setStart(t,i);r.collapse(true);const b=r.getBoundingClientRect();return {x:b.x,y:b.y+b.height/2}},i);
            const cdp=await context.newCDPSession(p),start=await point(areas.first(),2);
            await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});await p.locator('.rangeEnd:visible').waitFor();
            await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
            await p.waitForTimeout(600);
            const h=await p.locator('.rangeEnd:visible').boundingBox(),dest=await point(areas.last(),5);
            await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:h.x+h.width/2,y:h.y+10}]});
            await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:dest.x,y:dest.y+10}]});
            await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
            await p.waitForFunction(()=>document.querySelector('.pane .visualDocument')._rangeAnnotationBinding(document.querySelector('.pane .visualDocument')._mixedRange())?.end);
            const expected=await doc.evaluate(d=>{const r=d._mixedRange();return [...d.querySelectorAll('.part-text .richText')].map(a=>{const local=document.createRange();local.selectNodeContents(a);if(a.contains(r.startContainer))local.setStart(r.startContainer,r.startOffset);if(a.contains(r.endContainer))local.setEnd(r.endContainer,r.endOffset);return local.toString().trim()})});
            const tool=name=>p.locator(`#floatingTools [data-tool="${name}"]`);
            await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="新建批注"]').getAttribute('aria-disabled')==='false');
            assert.equal(await tool('剪切').getAttribute('aria-disabled'),'true');
            await tool('新建批注').tap();await p.locator('#dialog .richText').first().fill('Cross paragraph note');await p.evaluate(()=>closeWorkbenchDialog());
            const note=await p.evaluate(()=>db.blocks.find(n=>n.body.includes('Cross paragraph note')));
            assert(!('segments' in note.annotation));
            assert((await p.evaluate(()=>find('demo-start').body)).includes('[[endembed:'+note.id+']]'));
            assert.equal(await p.evaluate(id=>find('demo-start').body.replace('[[embed:'+id+']]','').replace('[[endembed:'+id+']]',''),note.id),original);
            const check=()=>p.waitForFunction(({id,expected})=>JSON.stringify(textAnnotationRanges.filter(x=>x.chip.dataset.noteId===id).map(x=>x.range.toString().trim()))===JSON.stringify(expected),{id:note.id,expected});
            await check();await p.waitForFunction(()=>!dirty&&!saving);await p.reload();await p.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.length===2);await check();
            const hit=await p.evaluate(id=>{const b=textAnnotationRanges.filter(x=>x.chip.dataset.noteId===id)[1].range.getClientRects()[0];return {x:b.left+b.width/2,y:b.top+b.height/2}},note.id);
            await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[hit]});
            await p.locator('.rangeEnd:visible').waitFor();
            await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
            assert.equal(await p.evaluate(()=>!!(selectedNoteId||document.querySelector('.rangeNoteSelected')||dialog.open)),false);
            await p.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="复制"]').getAttribute('aria-disabled')==='false');
            await tool('复制').tap();await p.waitForFunction(()=>!!localClipboard);
            assert(await p.evaluate(()=>!rangeNoteClipboardValue(localClipboard)&&!localClipboard.includes('[[embed:')&&!localClipboard.includes('[[endembed:')));
            await doc.evaluate(d=>{d._clearMixed();getSelection().removeAllRanges()});
            await p.touchscreen.tap(hit.x,hit.y);await p.waitForFunction(id=>dialog.open&&dialog._noteId===id,note.id);
            assert.equal(await p.evaluate(()=>guestEditor),true);assert.deepEqual(errors,[]);await context.close();console.log('PASS: read-only mobile drag selection creates one annotation, highlights three paragraphs after reload, opens from middle paragraph');return
        }
        if(process.argv.includes('--newline-only')){await checkNewlineDeletion(browser,false);await checkNewlineDeletion(browser,true);console.log('PASS: paragraph joins, caret, undo, inline objects, desktop and mobile beforeinput');return}
        if(process.argv.includes('--code-annotation-redo-only')){await checkCodeAnnotationRedo(browser);console.log('PASS: code span annotation creation, undo, redo, serialization and historical rendering');return}
        if(process.argv.includes('--local-annotation-range-only')){await checkLocalRangeAnnotations(browser);await checkCodeAnnotationRedo(browser);console.log('PASS: native and cross-paragraph ranges exclude range annotations; copy, cut, delete and undo preserve notes');return}
        if(process.argv.includes('--inline-math-range-only')){await checkInlineMathRange(browser);await checkMixedRange(browser,false);await checkMixedRange(browser,true);console.log('PASS: inline math range highlight, reverse and shrink, native MathLive editing, desktop and mobile mixed ranges');return}
        if(process.argv.includes('--review-gesture-cache-only')){await checkReviewGestureCache(browser);console.log('PASS: cached Diff/additions gestures, local note opening and per-chapter invalidation');return}
        if(process.argv.includes('--drag-performance-only')){await checkDragSelectionPerformance(browser);console.log('PASS: long Diff document drag avoids serialization, review and toolbar rebuilds until release');return}
        if(process.argv.includes('--mouse-range-only')){await checkMouseRange(browser);await checkRangeAnnotations(browser);await checkLocalRangeAnnotations(browser);console.log('PASS: mouse drag across paragraphs, objects and annotations, reverse, copy, cut, delete and undo');return}
        if(process.argv.includes('--select-all-range-only')){await checkSelectAllRange(browser);console.log('PASS: full document range, copy, cut, delete, undo, single paragraph and native controls');return}
        if(process.argv.includes('--mixed-range-only')){await checkMixedRange(browser,false);await checkMixedRange(browser,true);console.log('PASS: desktop Shift and mobile long-press cross-object selection, copy, cut and undo');return}
        if(process.argv.includes('--recent-selection-only')){
            const workspace={id:'current',name:'Current',path:'C:/Projects/current/main.tex',favorite:true};
            const favorite={id:'favorite',name:'Favorite',path:'C:/Projects/favorite/main.tex',favorite:true};
            const recent={id:'recent',name:'Recent',path:'C:/Projects/recent/main.tex'};
            const shared={workspace,recent:[workspace,favorite,recent],reading:{}};
            const {p,context,errors}=await fixture(browser,false,shared);
            await headerControl(p,'openWorkspace','click');
            const rows=p.locator('.workspaceRecentRow');
            await rows.nth(2).waitFor();
            for(let i=0;i<3;i++){
                const row=rows.nth(i),link=row.locator('.workspaceRecent'),label=link.locator('span.small');
                assert.equal(await row.evaluate(n=>n.draggable),false);
                assert.equal(await link.evaluate(n=>n.draggable),false);
                assert.equal(await label.evaluate(n=>getComputedStyle(n).userSelect),'text');
                await label.scrollIntoViewIfNeeded();
                const points=await label.evaluate(n=>{
                    const r=document.createRange(),t=n.firstChild;
                    r.setStart(t,0);r.collapse(true);const a=r.getBoundingClientRect();
                    r.setStart(t,t.length);r.collapse(true);const b=r.getBoundingClientRect();
                    return [{x:a.x+.1,y:a.y+a.height/2},{x:b.x-.1,y:b.y+b.height/2}];
                });
                await p.mouse.move(points[0].x,points[0].y);await p.mouse.down();
                await p.mouse.move(points[1].x,points[1].y,{steps:15});await p.mouse.up();
                assert.equal(await p.evaluate(()=>getSelection().toString()),shared.recent[i].path);
                await p.keyboard.press('Control+c');
                assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),shared.recent[i].path);
                assert(await p.evaluate(()=>dialog.open));
            }
            await rows.nth(0).locator('button[title="\u5411\u4e0b\u79fb\u52a8\u6536\u85cf"]').click();
            await p.waitForFunction(()=>document.querySelector('.workspaceRecentRow .workspaceRecent span.small').textContent==='C:/Projects/favorite/main.tex');
            const link=rows.nth(1).locator('a.workspaceRecent');
            assert.equal(await link.evaluate(n=>new URL(n.href).searchParams.get('doc')),'current');
            await context.route(origin+'/**',r=>r.fulfill({contentType:'text/html',body:'<title>New tab</title>'}));
            const [popup]=await Promise.all([context.waitForEvent('page',{timeout:5000}),link.locator('strong').click({modifiers:['Control']})]);
            await popup.close();
            await link.locator('strong').click();assert.equal(await p.evaluate(()=>dialog.open),false);
            assert.deepEqual(errors,[]);await context.close();
            console.log('PASS: favorite and recent paths select and copy, favorite reorder, modified and normal link clicks');return;
        }
        if(process.argv.includes('--recent-layout-only')){
            const initial='C:\\Projects\\'+('LongDirectory\\'.repeat(8))+'example.json';
            const network='\\\\server\\share\\'+('LongDirectory\\'.repeat(8))+'network.json';
            for(const [mobile,width] of [[false,1280],[true,390],[true,320]]){
                const workspace={id:initial,name:'example.json',path:initial};
                const shared={workspace,recent:[workspace,{id:network,name:'network.json',path:network}],reading:{}};
                const {p,context,errors}=await fixture(browser,mobile,shared);
                await p.setViewportSize({width,height:844});
                await headerControl(p,'openWorkspace','click');
                await p.locator('.workspaceRecentRow').nth(1).waitFor();
                const layout=await p.locator('.workspaceRecentRow').evaluateAll(rows=>rows.map(row=>{
                    const list=row.parentElement,open=row.querySelector('.workspaceRecent'),remove=row.querySelector('.workspaceForget'),label=open.querySelector('span');
                    const a=open.getBoundingClientRect(),b=remove.getBoundingClientRect(),r=row.getBoundingClientRect();
                    return {listWidth:list.clientWidth,scrollWidth:list.scrollWidth,openWidth:a.width,removeWidth:b.width,removeRight:b.right,rowRight:r.right,openRight:a.right,removeLeft:b.left,pathHeight:label.offsetHeight,pathWidth:label.offsetWidth,rowHeight:r.height};
                }));
                for(const x of layout){
                    assert(x.openWidth>x.removeWidth,JSON.stringify(x));
                    assert(x.removeRight<=x.rowRight+1&&x.openRight<=x.removeLeft,JSON.stringify(x));
                    assert(x.scrollWidth<=x.listWidth+1,JSON.stringify(x));
                    assert(x.pathWidth>100&&x.pathHeight<180&&x.rowHeight<230,JSON.stringify(x));
                }
                await p.locator('.workspaceRecentRow').nth(1).locator('.workspaceForget').click();
                await p.locator('.workspaceRecentRow').nth(1).waitFor({state:'detached'});
                assert.equal(shared.recent.length,1);assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: recent file layout with long local and UNC paths at desktop, 390px and 320px widths; delete remains usable');return;
        }
        if(process.argv.includes('--workspace-only')){
            const initial='C:\\Projects\\example.json',network='\\\\server\\share\\network.json';
            const shared={workspace:{id:initial,name:'example.json',path:initial},recent:[],reading:{}};shared.recent=[shared.workspace];
            const desktop=await fixture(browser,false,shared);
            await headerControl(desktop.p,'openWorkspace','click');
            await desktop.p.getByRole('textbox',{name:'服务器文件路径'}).fill(network);
            await desktop.p.locator('.workspacePathForm button[type=submit]').click();
            await desktop.p.waitForFunction(()=>typeof currentWorkspace!=='undefined'&&currentWorkspace?.name==='network.json');assert.equal(shared.requested,network);
            await desktop.p.locator('#blockTab').click();
            await desktop.p.waitForTimeout(650);assert.equal(shared.reading[network].view,'blocks');
            const mobile=await fixture(browser,true,shared);
            assert.equal(await mobile.p.evaluate(()=>view),'blocks');
            await headerControl(mobile.p,'openWorkspace','tap');
            await mobile.p.getByRole('textbox',{name:'服务器文件路径'}).fill('C:\\Projects\\missing.json');
            await mobile.p.locator('.workspacePathForm button[type=submit]').tap();
            await mobile.p.getByText('文件不存在',{exact:true}).waitFor();assert.equal(await mobile.p.evaluate(()=>currentWorkspace.name),'network.json');
            await mobile.p.locator('.workspaceRecent').filter({hasText:'example.json'}).tap();
            await mobile.p.waitForFunction(()=>typeof currentWorkspace!=='undefined'&&currentWorkspace?.name==='example.json');assert.equal(new URL(mobile.p.url()).searchParams.get('doc'),initial);
            assert.equal(await desktop.p.evaluate(()=>currentWorkspace.id),network);
            assert.deepEqual(desktop.errors,[]);assert.deepEqual(mobile.errors,[]);await desktop.context.close();await mobile.context.close();console.log('PASS: desktop and mobile path input, UNC forwarding, shared history and reading, invalid path preserves document');return;
        }
        if(process.argv.includes('--new-workspace-only')){
            for(const mobile of [false,true]){
                const initial='C:\\Projects\\existing.json',target='C:\\Projects\\new.json';
                const shared={workspace:{id:initial,name:'existing.json',path:initial},recent:[],reading:{}};shared.recent=[shared.workspace];
                const {p,context,errors}=await fixture(browser,mobile,shared);
                await headerControl(p,'openWorkspace','click');
                await p.locator('.workspacePathForm button[type=submit]').click();assert.equal(shared.requested,undefined);
                await p.getByRole('textbox',{name:'服务器文件路径'}).fill(initial);
                await p.getByRole('button',{name:'新建文件',exact:true}).click();await p.getByText('文件已存在',{exact:true}).waitFor();
                assert.equal(await p.evaluate(()=>currentWorkspace.name),'existing.json');
                await p.getByRole('textbox',{name:'服务器文件路径'}).fill(target);
                await p.getByRole('button',{name:'新建文件',exact:true}).click();await p.waitForFunction(()=>typeof currentWorkspace!=='undefined'&&currentWorkspace?.name==='new.json'&&db.thesis.length===2&&db.blocks.length>0);
                assert.equal(shared.requestedNew,target);
                await headerControl(p,'openWorkspace','click');assert.equal(await p.getByRole('button',{name:'打开示例文件',exact:true}).count(),0);
                await p.getByRole('textbox',{name:'服务器文件路径'}).fill('   ');
                await p.getByRole('button',{name:'新建文件',exact:true}).click();
                await p.waitForFunction(()=>typeof currentWorkspace!=='undefined'&&currentWorkspace?.name==='Untitled-test.json');
                assert.equal(shared.requestedNew,'');
                await headerControl(p,'openWorkspace','click');
                await p.getByRole('button',{name:'删除打开记录 Untitled-test.json',exact:true}).click();
                await p.getByRole('button',{name:'删除打开记录 existing.json',exact:true}).click();await p.waitForFunction(()=>!document.querySelector('.workspaceRecentRow [aria-label="删除打开记录 existing.json"]'));
                await p.getByRole('button',{name:'删除打开记录 new.json',exact:true}).click();await p.getByText('暂无打开记录。',{exact:true}).waitFor();
                assert.equal(shared.recent.length,0);assert.equal(await p.evaluate(()=>currentWorkspace.name),'Untitled-test.json');assert.deepEqual(errors,[]);await context.close();
            }
            console.log('PASS: desktop/mobile default and explicit new paths, collision preserves current document, seeded creation and deleting recent records');return;
        }
        const {p,context,errors}=await fixture(browser);
        if(process.argv.includes('--incremental-prose-only')){
            const result=await p.evaluate(()=>{
                const n=find('demo-start'),other=db.thesis.find(x=>x.id!==n.id);
                const root=[...paneBox.querySelectorAll('.visualDocument')].find(x=>x._owner===n.id);
                if(!other||!root)throw new Error('Missing test chapters');
                reindex();const prior=draftContent(),otherProjection=ownerProjection(other);
                const priorBody=n.body,otherDraft=prior.thesis.find(x=>x.id===other.id);
                const old={reindex,refreshObjectLabels,refreshObjectAnnotations,refreshFreeNotes};
                let full=0,globalRefresh=0;
                reindex=(...a)=>{full++;return old.reindex(...a)};
                refreshObjectLabels=(...a)=>{globalRefresh++;return old.refreshObjectLabels(...a)};
                refreshObjectAnnotations=(...a)=>{globalRefresh++;return old.refreshObjectAnnotations(...a)};
                refreshFreeNotes=(...a)=>{globalRefresh++;return old.refreshFreeNotes(...a)};
                try{
                    n.body+='\n\nIncremental plain prose.';
                    change(false,root);
                    const next=draftContent();
                    const facts={full,globalRefresh,untouchedOwner:otherProjection===ownerProjection(other),
                        untouchedDraft:otherDraft===next.thesis.find(x=>x.id===other.id),
                        previousImmutable:prior.thesis.find(x=>x.id===n.id).body===priorBody,
                        currentDraft:next.thesis.find(x=>x.id===n.id).body===n.body};
                    n.body+=' [[eqref:demo-eq]]';change(false,root);
                    facts.referenceReindexed=full===1;
                    return facts
                }finally{
                    reindex=old.reindex;refreshObjectLabels=old.refreshObjectLabels;
                    refreshObjectAnnotations=old.refreshObjectAnnotations;refreshFreeNotes=old.refreshFreeNotes;
                }
            });
            assert.deepEqual(result,{full:0,globalRefresh:0,untouchedOwner:true,untouchedDraft:true,previousImmutable:true,currentDraft:true,referenceReindexed:true});
            await p.evaluate(()=>flushDocument());assert.deepEqual(errors,[]);await context.close();
            console.log('PASS: prose reuses untouched owner and draft, no global object refresh; reference change rebuilds');return
        }
        if(process.argv.includes('--object-transfer-only')){
            await p.evaluate(()=>{
                db.assetPaths={'demo.png':'C:/source/original.png'};
                const m=newTableData(1,1);m.cells[0].text='[[ref:transfer-fig]]';
                find('demo-start').body='Start [[eqref:transfer-eq]] [[ref:transfer-image]] [[cite:source-key]]\n\n:::equation transfer-eq\nx=1\n:::\n\n:::figure transfer-fig\nCaption\n\n![image](/assets/demo.png "wb-id:transfer-image wb-caption:'+encodeURIComponent('See [[eqref:transfer-eq]]')+'")\n:::\n\n:::table transfer-table\nTable\n\n'+tablePrefix+JSON.stringify(m)+'\n:::\n\nEnd';
                change(true);select('demo-start',0)
            });
            const src=p.locator('.pane .visualDocument').first();
            const oldCell=await p.evaluate(()=>tableData(objectList(find('demo-start')).find(o=>o.kind==='table').body).cells[0].id);
            // Native single-image copy and mixed-range copy.
            await src.locator('.resizeImage img').click();await p.keyboard.press('Control+c');
            const imageClip=await p.evaluate(()=>navigator.clipboard.readText());
            assert(imageClip.startsWith(':::subfigure'));assert(imageClip.includes('PaperEditer-object-transfer-v1'));assert(decodeURIComponent(imageClip).includes('C:/source/original.png'));
            await src.locator('.richText').first().click();await p.keyboard.press('Control+a');await p.keyboard.press('Control+c');
            const mix=await p.evaluate(()=>navigator.clipboard.readText());
            assert(mix.includes(':::table')&&mix.includes('PaperEditer-object-transfer-v1'),mix);
            const shared={workspace:{id:'destination',name:'Destination'},state:structuredClone(data.state),reading:{},recent:[],sectionCopy:true};
            const other=await fixture(browser,false,shared);
            try{
                const d=other.p;
                await d.evaluate(()=>{find('demo-start').body='Destination';change(true);select('demo-start',0)});
                const before=await d.evaluate(()=>find('demo-start').body);
                const area=d.locator('.pane .richText').first();
                await p.bringToFront();
                await src.locator('.resizeImage img').dblclick();
                await p.locator('.imagePreviewCopy').click();
                await p.waitForFunction(()=>document.querySelector('.imagePreviewStatus')?.textContent==='图像已复制');
                assert.deepEqual(await p.evaluate(async()=> (await navigator.clipboard.read())[0].types),['image/png']);
                await d.bringToFront();
                let uploaded;
                await d.route('**/api/upload',route=>{
                    uploaded=route.request().postDataBuffer();
                    shared.state.revision='upload-before-save';
                    return route.fulfill({json:{version:'preview'}})
                });
                await d.route('**/assets/upload-*',route=>uploaded?route.fulfill({body:uploaded,contentType:'image/png'}):route.fulfill({status:404}));
                await area.click();await d.keyboard.press('End');await d.keyboard.press('Control+v');
                await d.waitForFunction(()=>document.querySelector('img[src*="/assets/upload-"]')?.naturalWidth>0);
                assert.equal(uploaded.subarray(1,4).toString(),'PNG');
                await d.waitForFunction(()=>!dirty);
                assert(await d.evaluate(()=>!lostDraft&&find('demo-start').body.includes('/assets/upload-')));
                assert(shared.state.thesis.find(n=>n.id==='demo-start').body.includes('/assets/upload-'));
                await d.keyboard.press('Control+z');await d.waitForFunction(b=>find('demo-start').body===b,before);
                await d.unroute('**/api/upload');
                await area.click();await d.keyboard.press('End');await d.evaluate(text=>navigator.clipboard.writeText(text),imageClip);
                await d.keyboard.press('Control+v');
                await d.waitForFunction(()=>/\/assets\/pe-copy-[0-9a-f]{32}--image\.png/.test(find('demo-start').body));
                await d.waitForFunction(()=>!dirty);
                assert(Object.values(shared.state.assetPaths||{}).includes('C:/source/original.png'));
                await d.waitForFunction(()=>{const img=document.querySelector('img[src*="pe-copy-"]');return img?.complete&&img.naturalWidth>0});
                const roundtrip=await d.evaluate(()=>objectTransferClipboard(find('demo-start').body));
                assert(decodeURIComponent(roundtrip).includes('C:/source/original.png'));

                assert(!shared.assetReads?.some(x=>x.doc==='test'));assert.deepEqual(shared.imageUploads||[],[]);
                await d.keyboard.press('Control+z');await d.waitForFunction(b=>find('demo-start').body===b,before);
                await area.click();await d.keyboard.press('End');await d.evaluate(text=>navigator.clipboard.writeText(text),mix);await d.keyboard.press('Control+v');
                await d.waitForFunction(()=>objectList(find('demo-start')).length===3);
                const result=await d.evaluate(()=>{
                    const n=find('demo-start'),eq=objectList(n).find(o=>o.kind==='equation'),fig=objectList(n).find(o=>o.kind==='figure'),table=objectList(n).find(o=>o.kind==='table'),img=[...fig.body.matchAll(figureImagePattern())][0],cell=tableData(table.body).cells[0];
                    return {body:n.body,eq:eq.id,fig:fig.id,img:figureImageId(img[3],fig.id,0),caption:subfigureCaption(img[3]),cell:cell.id,cellText:cell.text}
                });
                assert(result.body.includes('[[eqref:'+result.eq+']]')&&result.body.includes('[[ref:'+result.img+']]')&&result.body.includes('[[cite:source-key]]'));
                assert.equal(result.caption,'See [[eqref:'+result.eq+']]');assert.equal(result.cellText,'[[ref:'+result.fig+']]');assert.notEqual(result.cell,oldCell);
                assert(!result.body.includes('PaperEditer-object-transfer-v1'));assert(!shared.assetReads?.some(x=>x.doc==='test'));assert.deepEqual(shared.imageUploads||[],[]);
                await d.keyboard.press('Control+z');await d.waitForFunction(b=>find('demo-start').body===b,before);
                // A different service may not have access to the source.
                // The body still inserts, and normal image loading may fail.
                const broken=await d.evaluate(()=>{
                    const raw=':::figure missing-fig\nMissing\n\n![missing](/assets/demo.png "wb-id:missing-child")\n:::';
                    return raw+OBJECT_TRANSFER_TRAILER+encodeURIComponent(JSON.stringify({workspace:'missing',origin:'https://other.example'}))+' -->'
                });
                await area.click();await d.keyboard.press('End');await d.evaluate(text=>navigator.clipboard.writeText(text),broken);await d.keyboard.press('Control+v');
                assert(await d.evaluate(()=>find('demo-start').body.includes('/assets/pe-copy-missing--demo.png')));
                await d.waitForFunction(()=>{const img=document.querySelector('img[src*="pe-copy-missing--demo.png"]');return img?.complete&&img.naturalWidth===0});
                assert.deepEqual(shared.imageUploads||[],[]);assert(!shared.assetReads?.some(x=>x.doc==='missing'));
                await d.keyboard.press('Control+z');await d.waitForFunction(b=>find('demo-start').body===b,before);
                assert.deepEqual(other.errors,[]);assert.deepEqual(errors,[]);
            }finally{await other.context.close();await context.close()}
            console.log('PASS: cross-document image and mixed object clipboard, remapped references, table IDs and undo');return
        }
        if(process.argv.includes('--section-copy-only')){
            await p.evaluate(()=>{db.assetPaths={'demo.png':'C:/source/original.png'}});
            const clip=await checkSectionCopy(p);assert.deepEqual(errors,[]);await context.close();
            const shared={workspace:{id:'destination',name:'Destination'},state:structuredClone(data.state),reading:{},recent:[],sectionCopy:true};
            const other=await fixture(browser,false,shared);
            try{
                await other.p.evaluate(text=>navigator.clipboard.writeText(text),clip);
                await other.p.locator('#nav .treeNavRow[data-node-id="demo-start"]').click();await other.p.keyboard.press('Control+v');
                await other.p.waitForFunction(()=>db.thesis.length===4);
                assert(await other.p.evaluate(()=>/\/assets\/pe-copy-[0-9a-f]{32}--image\.png/.test(db.thesis[3].body)));
                await other.p.waitForFunction(()=>!dirty);assert(Object.values(shared.state.assetPaths||{}).includes('C:/source/original.png'));
                assert(!shared.assetReads?.some(x=>x.doc==='test'));assert.deepEqual(shared.imageUploads||[],[]);assert.deepEqual(other.errors,[]);
            }finally{await other.context.close()}
            console.log('PASS: section clipboard, same-level placement, full subtree IDs and refs, undo, history and cross-document images');return
        }
        if(process.argv.includes('--section-menu-only')){await checkSectionMenu(p);assert.deepEqual(errors,[]);await context.close();console.log('PASS: heading and collapsed child menus, blank creation and subtree deletion');return}
        if(process.argv.includes('--tree-menu-only')){await checkTreeMenuDrag(p);assert.deepEqual(errors,[]);await context.close();console.log('PASS: tree menu, blank creation, reorder, nesting delay/reset, subtree deletion and undo');return}
        if(process.argv.includes('--clean-body-only')){
            await checkCleanBody(p);assert.deepEqual(errors,[]);await context.close();
            const mobile=await fixture(browser,true);await checkCleanBody(mobile.p,true);assert.deepEqual(mobile.errors,[]);await mobile.context.close();
            console.log('PASS: one child heading, collapse/rename, context insertion, no inline plus controls (desktop/mobile)');return
        }
        if(process.argv.includes('--trash-refs-only')){await checkTrashReferences(p);assert.deepEqual(errors,[]);await context.close();console.log('PASS: trash cross-reference cleanup and restore');return}
        if(process.argv.includes('--annotation-list-delete-only')){await checkAnnotationListDelete(p);assert.deepEqual(errors,[]);await context.close();console.log('PASS: annotation list Delete, undo and focus isolation');return}
        if(process.argv.includes('--network-only')){await checkNetwork(p);assert.deepEqual(errors,[]);await context.close();console.log('PASS: block menu, relation network, note jumps and highlight');return}
        if(!process.argv.includes('--fullscreen-only')){
        const area=p.locator('.pane .part-text .richText').first();
        await area.evaluate(a=>{
            a.focus();const r=document.createRange(),t=a.querySelector('p').firstChild;
            r.setStart(t,0);r.setEnd(t,9);getSelection().removeAllRanges();getSelection().addRange(r);
            const b=r.getBoundingClientRect();a.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:b.left+1,clientY:b.top+1}));
        });
        await menu(p,'复制').click();
        await p.waitForFunction(()=>localClipboard==='A fiction');
        await area.evaluate(a=>{
            a.focus();const r=document.createRange(),t=a.querySelector('p').firstChild;
            r.setStart(t,0);r.setEnd(t,9);getSelection().removeAllRanges();getSelection().addRange(r);
            const b=r.getBoundingClientRect();a.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:b.left+1,clientY:b.top+1}));
        });
        await menu(p,'剪切').click();
        await p.waitForFunction(()=>!find('demo-start').body.startsWith('A fiction'));
        await contextAt(p,area);await menu(p,'粘贴').click();
        await p.waitForFunction(()=>find('demo-start').body.includes('A fiction'));
        const eq=p.locator('[data-object="demo-eq"] .partLabel');
        const equationTex=await eq.evaluate(e=>e.closest('.visualCard')._part.body.trim());
        await contextAt(p,eq);await menu(p,'剪切').click();
        await p.waitForFunction(()=>!find('demo-start').body.includes(':::equation demo-eq'));
        const inlineBefore=await p.locator('.pane .inlineMathAtom').count();
        await contextAt(p,p.locator('.pane .part-text .richText').first());await menu(p,'粘贴').click();
        await p.waitForFunction(({tex,count})=>document.querySelectorAll('.pane .inlineMathAtom').length>count&&find('demo-start').body.includes(inlineFormulaSource(tex)),{tex:equationTex,count:inlineBefore});
        assert.equal(await eq.count(),0);
        const image=p.locator('[data-subfigure="demo-subfig"] img');
        await contextAt(p,image);await menu(p,'复制').click();
        await p.waitForFunction(()=>localClipboard.startsWith(':::subfigure')&&!localClipboard.includes('wb-id:demo-subfig'));
        await contextAt(p,image);await menu(p,'粘贴').click();
        await p.waitForFunction(()=>document.querySelectorAll('.pane [data-subfigure]').length===2);
        await contextAt(p,image);await menu(p,'剪切').click();
        await p.waitForFunction(()=>!find('demo-start').body.includes('wb-id:demo-subfig'));
        await contextAt(p,p.locator('[data-object="demo-fig"] .partLabel'));await menu(p,'粘贴').click();
        await p.waitForFunction(()=>find('demo-start').body.includes('wb-id:demo-subfig'));
        await p.locator('.pane .inlineAnnotation').first().click();
        await contextAt(p,p.locator('#dialog .richText').first());
        await menu(p,'删除批注').click();
        await p.waitForFunction(()=>deletedAnnotation('demo-note')&&find('demo-start').body.includes('[[embed:demo-note]]'));
        await p.waitForFunction(()=>trashEntries().length===1);
        assert.equal(await p.locator('#sideTools .trashButton').count(),0);
        assert.equal(await p.locator('.pane .trashButton').count(),0);
        await headerControl(p,'blockTab');
        await p.locator('.pane .blockOverviewActions').getByRole('button',{name:'回收站 (1)',exact:true}).click();
        await p.locator('#dialog').getByRole('button',{name:'恢复',exact:true}).click();
        await p.waitForFunction(()=>find('demo-note')&&find('demo-start').body.includes('[[embed:demo-note]]')&&!trashEntries().length);
        await p.locator('#closeDialog').click();
        await p.evaluate(()=>undo(false));
        await p.waitForFunction(()=>deletedAnnotation('demo-note')&&trashEntries().length===1);
        await p.evaluate(()=>undo(true));
        await p.waitForFunction(()=>find('demo-note')&&!trashEntries().length);
        await checkNetwork(p);
        await p.evaluate(()=>deleteNode(find('demo-note')));
        await p.evaluate(()=>select('demo-free'));
        await contextAt(p,p.locator('.pane .richText').first());
        assert(await menu(p,'删除批注').isVisible());
        await p.evaluate(()=>setView('blocks'));
        await contextAt(p,p.locator('.annotationRow').first());
        await menu(p,'删除批注').click();
        await p.waitForFunction(()=>activeAnnotations().length===0);
        assert.equal(await p.evaluate(()=>trashEntries().length),2);
        await headerControl(p,'headerActions');
        const desktopTool=p.locator('#floatingTools [data-tool="复制"]');
        await desktopTool.hover();
        await p.locator('#toolHint').waitFor({state:'visible'});
        assert.match(await p.locator('#toolHint').innerText(),/复制.*Ctrl\+C/);
        await p.locator('#workspaceName').hover();
        await p.locator('#toolHint').waitFor({state:'hidden'});
        }
        const full=p.locator('#fullscreenToggle');
        await full.click();
        await p.waitForFunction(()=>!!document.fullscreenElement);
        assert.equal(await full.getAttribute('aria-pressed'),'true');
        if(process.argv.includes('--fullscreen-only')){
            await p.locator('.pane.activepane').hover({position:{x:10,y:100}});
            await p.mouse.wheel(0,100);
            await p.locator('header').waitFor({state:'hidden'});
            await p.mouse.wheel(0,-100);
            await p.locator('header').waitFor({state:'visible'});
        }
        await p.evaluate(()=>document.exitFullscreen());
        await p.waitForFunction(()=>document.querySelector('#fullscreenToggle').getAttribute('aria-pressed')==='false');
        assert.deepEqual(errors,[]);await context.close();
        console.log(process.argv.includes('--fullscreen-only')?'PASS: desktop native fullscreen and browser exit':'PASS: desktop editing and native fullscreen');
        const mobile=await fixture(browser,true),q=mobile.p;
        const fullMobile=q.locator('#headerMorePanel #fullscreenToggle');
        assert(await fullMobile.isHidden());
        assert(await q.locator('#headerMorePanel').isHidden());
        assert.equal(await fullMobile.getAttribute('aria-pressed'),'false');
        const originalHeight=await q.locator('header').evaluate(e=>e.offsetHeight);
        await q.evaluate(()=>{document.documentElement.requestFullscreen=()=>Promise.reject(new Error('Denied'))});
        await headerControl(q,'fullscreenToggle','tap');
        await q.waitForFunction(()=>document.body.classList.contains('immersiveMode'));
        assert.equal(await q.locator('header').evaluate(e=>e.offsetHeight),originalHeight);
        assert.equal(await fullMobile.getAttribute('aria-pressed'),'true');
        async function swipePane(preferredY,dx,dy){
            // The gutter can contain free annotation buttons. Hit-test the
            // current layout so the gesture actually starts on the page.
            const result=await q.evaluate(({preferredY,dx,dy})=>{
                const pane=document.querySelector('.pane.activepane'),r=pane.getBoundingClientRect();
                for(const offset of [0,-24,24,-48,48,-72,72,-96,96]){
                    const y=preferredY+offset;
                    for(const x of [r.left+12,r.right-12]){
                        if(y<=r.top||y>=r.bottom||y+dy<=r.top||y+dy>=r.bottom||x+dx<=r.left||x+dx>=r.right)continue;
                        const hit=document.elementFromPoint(x,y);
                        if(hit!==pane&&!(hit?.matches('.page')&&pane.contains(hit)))continue;
                        // Exercise the real bubbling touch listeners without
                        // CDP's compositor replaying coordinates from a prior
                        // gesture. Preserve a single touch target throughout.
                        const touch=(px,py)=>new Touch({identifier:0,target:hit,clientX:px,clientY:py});
                        const send=(type,t,ended=false)=>hit.dispatchEvent(new TouchEvent(type,{bubbles:true,cancelable:true,touches:ended?[]:[t],targetTouches:ended?[]:[t],changedTouches:[t]}));
                        send('touchstart',touch(x,y));
                        for(let i=1;i<=5;i++)send('touchmove',touch(x+dx*i/5,y+dy*i/5));
                        send('touchend',touch(x+dx,y+dy),true);
                        return true;
                    }
                }
                return null;
            },{preferredY,dx,dy});
            assert(result,'No unobstructed page area for fullscreen swipe');
        }
        const h=q.locator('header'),reveal=q.locator('#revealFullscreenHeader');
        await swipePane(350,90,0);
        assert(await h.isVisible());
        await swipePane(350,0,-140);
        await h.waitFor({state:'hidden'});
        assert(await reveal.isVisible());
        assert(await q.locator('#layout').evaluate(e=>e.offsetHeight>=innerHeight-2));
        await swipePane(220,0,140);
        await h.waitFor({state:'visible'});
        assert(await q.locator('#headerMore').isVisible());
        await swipePane(350,0,-140);
        await h.waitFor({state:'hidden'});
        await reveal.tap();
        await h.waitFor({state:'visible'});
        await headerControl(q,'fullscreenToggle','tap');
        await q.waitForFunction(()=>!document.body.classList.contains('immersiveMode'));
        assert.equal(await q.locator('header').evaluate(e=>e.offsetHeight),originalHeight);
        await q.evaluate(()=>{document.documentElement.requestFullscreen=undefined;document.documentElement.webkitRequestFullscreen=undefined});
        await headerControl(q,'fullscreenToggle','tap');
        await q.waitForFunction(()=>document.body.classList.contains('immersiveMode'));
        await headerControl(q,'fullscreenToggle','tap');
        await q.waitForFunction(()=>!document.body.classList.contains('immersiveMode'));
        assert.equal(await q.locator('link[rel="manifest"]').getAttribute('href'),'/manifest.webmanifest');
        await q.evaluate(()=>{delete document.documentElement.requestFullscreen;delete document.documentElement.webkitRequestFullscreen});
        await swipePane(350,0,-140);
        assert(await h.isVisible());
        const install=q.locator('#installApp');
        await headerControl(q,'installApp','tap');
        assert(await q.getByRole('heading',{name:'安装 PaperEditer',exact:true}).isVisible());
        await q.locator('#closeDialog').tap();
        await q.evaluate(()=>{
            const e=new Event('beforeinstallprompt',{cancelable:true});
            e.prompt=async()=>{window.testInstallCalled=true};
            e.userChoice=Promise.resolve({outcome:'accepted'});
            window.dispatchEvent(e);
        });
        await headerControl(q,'installApp','tap');
        await q.waitForFunction(()=>window.testInstallCalled===true);
        console.log('PASS: mobile fullscreen fallback, swipe hide/reveal, exit, install instructions and prompt');
        if(process.argv.includes('--fullscreen-only')){assert.deepEqual(mobile.errors,[]);await mobile.context.close();return}
        assert(await q.locator('header button:visible').evaluateAll(buttons=>buttons.every(b=>{const r=b.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth})));
        const tools=q.locator('#floatingTools'),toggle=q.locator('#headerActions'),tool=name=>tools.getByRole('button',{name,exact:true});
        await tools.waitFor({state:'visible'});
        assert.equal(await toggle.getAttribute('aria-pressed'),'true');
        assert.equal(await tools.locator('button').count(),9);
        assert.equal(await tools.locator('button svg').count(),9);
        assert.equal((await tools.innerText()).trim(),'');
        assert.equal(await tools.getByRole('button',{name:'历史',exact:true}).count(),0);
        await headerControl(q,'headerActions','tap');await tools.waitFor({state:'hidden'});
        assert.equal(await toggle.getAttribute('aria-pressed'),'false');
        await q.reload();await q.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.length===2);
        await tools.waitFor({state:'hidden'});
        await headerControl(q,'headerActions','tap');await tools.waitFor({state:'visible'});
        const target=q.locator('.part-text .richText').first();
        assert.equal(await target.evaluate(a=>a.isContentEditable),false);
        assert(await q.locator('.editableTitle').first().evaluate(a=>a.readOnly));
        console.log('Mobile: verifying read-only formula fields');
        await q.waitForFunction(()=>Array.from(document.querySelectorAll('math-field')).every(f=>f.readOnly&&f.mathVirtualKeyboardPolicy==='manual'));
        await target.tap();
        await target.evaluate(a=>{const r=document.createRange(),t=a.querySelector('p').firstChild;r.setStart(t,0);r.setEnd(t,9);getSelection().removeAllRanges();getSelection().addRange(r)});
        console.log('Mobile: verifying copy');
        await q.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="复制"]').getAttribute('aria-disabled')==='false');
        await tool('复制').tap();await q.waitForFunction(()=>localClipboard==='A fiction');
        await q.locator('.pane .inlineAnnotation').first().tap();
        console.log('Mobile: verifying editable annotation');
        await q.locator('#dialog .richText').waitFor({state:'visible'});
        assert.equal(await q.locator('#dialog .richText').first().getAttribute('contenteditable'),'true');
        await q.locator('#workspaceName').tap();if(await q.locator('.workspaceFiles').isVisible())await q.keyboard.press('Escape');
        await q.waitForFunction(()=>!document.querySelector('#dialog').open);
        await target.tap();
        assert.equal(await target.getAttribute('contenteditable'),'true');
        assert.equal(await q.evaluate(()=>document.activeElement?.isContentEditable),true);
        await q.waitForFunction(()=>Array.from(document.querySelectorAll('math-field')).every(f=>f.readOnly===(f!==activeEditorControl)&&f.mathVirtualKeyboardPolicy==='manual'));
        await q.evaluate(()=>{localClipboard=null;document.activeElement?.blur();getSelection().removeAllRanges();scheduleToolbarUpdate()});
        await q.waitForFunction(()=>document.querySelector('#floatingTools').getBoundingClientRect().bottom>=innerHeight-25,undefined,{timeout:5000});
        const dock=await tools.boundingBox();
        const original=await q.evaluate(()=>find('demo-start').body);
        await target.evaluate(a=>{
            a.focus();const r=document.createRange(),t=a.querySelector('p').firstChild;
            r.setStart(t,0);r.setEnd(t,9);getSelection().removeAllRanges();getSelection().addRange(r)
        });
        await q.waitForFunction(y=>Math.abs(document.querySelector('#floatingTools').getBoundingClientRect().top-y)<3,dock.y);
        const selectionPosition=await tools.boundingBox();
        assert(selectionPosition.y>=0&&selectionPosition.y+selectionPosition.height<=844);
        const cdp=await mobile.context.newCDPSession(q);
        async function hold(locator,label){
            // Wait for the fixed mobile toolbar layout before raw touch input.
            await locator.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
            const rect=await locator.boundingBox(),x=Math.round(rect.x+rect.width/2),y=Math.round(rect.y+rect.height/2);
            await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y,id:0}]});
            await q.locator('#toolHint').waitFor({state:'visible'});
            assert.equal(await q.locator('#toolHint').innerText(),label);
            await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
            await q.waitForTimeout(100);
            assert.equal(await q.locator('#toolHint').innerText(),label);
        }
        await hold(tool('剪切'),'剪切');
        assert.equal(await q.evaluate(()=>find('demo-start').body),original);
        assert.equal(await q.evaluate(()=>localClipboard),null);
        await tool('复制').tap();await q.waitForFunction(()=>localClipboard==='A fiction');
        await tool('剪切').tap();await q.waitForFunction(()=>!find('demo-start').body.startsWith('A fiction'));
        const cut=await q.evaluate(()=>find('demo-start').body);
        await tool('撤销').tap();await q.waitForFunction(original=>find('demo-start').body===original,original);
        await tool('重做').tap();await q.waitForFunction(cut=>find('demo-start').body===cut,cut);
        await tool('撤销').tap();
        await target.evaluate(a=>{a.focus();const r=document.createRange();r.selectNodeContents(a);r.collapse(true);getSelection().removeAllRanges();getSelection().addRange(r)});
        await q.waitForFunction(()=>document.querySelector('#floatingTools [data-tool="复制"]').getAttribute('aria-disabled')==='true');
        assert(await tool('粘贴').isEnabled());
        await hold(tool('复制'),'复制');
        assert.equal(await q.evaluate(()=>localClipboard),'A fiction');
        const bar=await tools.boundingBox();
        assert(bar.x>=0&&bar.x+bar.width<=390&&bar.y>=0&&bar.y+bar.height<=844);
        assert.equal(await tool('更多操作').count(),1);
        const rect=await target.boundingBox();
        const x=Math.round(rect.x+20),y=Math.round(rect.y+10);
        await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y,id:0}]});
        await q.locator('.rangeEnd:visible').waitFor();
        await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        assert(!(await q.locator('#menu').isVisible()));
        await q.waitForTimeout(550);
        await headerControl(q,'shortcutSettings','tap');
        await tools.waitFor({state:'hidden'});
        assert.equal(await q.locator('.shortcutRow').count(),12);
        assert.equal(await q.locator('.shortcutRow').filter({hasText:'切换查看/编辑模式'}).count(),0);
        const copyShortcut=q.getByRole('textbox',{name:'复制快捷键',exact:true});
        await copyShortcut.focus();await copyShortcut.press('Control+Alt+B');
        assert.equal(await copyShortcut.inputValue(),'Ctrl+Alt+B');
        await q.locator('#dialog').getByRole('button',{name:'保存',exact:true}).tap();
        await q.waitForFunction(()=>toolShortcuts['复制'].key==='b');
        await target.evaluate(a=>{a.focus();const r=document.createRange(),t=a.querySelector('p').firstChild;r.setStart(t,0);r.setEnd(t,1);getSelection().removeAllRanges();getSelection().addRange(r)});
        await q.keyboard.press('Control+Alt+B');await q.waitForFunction(()=>localClipboard==='A');
        await q.reload();await q.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.length===2);
        assert.equal(await q.evaluate(()=>shortcutLabel(toolShortcuts['复制'])),'Ctrl+Alt+B');
        assert.deepEqual(mobile.errors,[]);await mobile.context.close();
        console.log('PASS: mobile icon toolbar, hold hints without actions, context menu, selection states, undo/redo, custom shortcuts and persistence');
    }finally{await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
