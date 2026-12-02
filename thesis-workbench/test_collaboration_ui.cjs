const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const [local,remote,first,second]=process.argv.slice(2);
async function main(){
    const executablePath=process.env.PAPEREDITER_CHROME_PATH||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined);
    const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    const errors=[];
    try{
        const owner=await browser.newPage({viewport:{width:1440,height:900}});
        const alice=await browser.newPage({viewport:{width:1440,height:900}});
        const bob=await browser.newPage({viewport:{width:1440,height:900}});
        for(const p of [owner,alice,bob])p.on('pageerror',e=>errors.push(String(e)));
        const outside=[];
        for(const p of [alice,bob])p.on('request',r=>{const u=new URL(r.url());if(u.origin===new URL(remote).origin&&u.pathname!==new URL(remote).pathname&&!u.pathname.startsWith(new URL(remote).pathname+'/'))outside.push(u.pathname)});
        async function ready(p){await p.waitForFunction(()=>typeof db!=='undefined'&&db&&document.querySelector('header')&&!document.querySelector('header').hasAttribute('inert'))}
        await owner.goto(local);await ready(owner);
        await owner.locator('#shortcutSettings').click();await owner.getByRole('button',{name:'账号管理',exact:true}).click();
        await owner.locator('.collaborationSettings').getByText('Alice',{exact:true}).waitFor();
        assert(await owner.locator('.collaborationSettings').getByText('协作账号',{exact:true}).isVisible());
        await owner.evaluate(()=>dialog.close());
        assert(await owner.locator('#exportButton').isVisible());
        async function login(p,name){await p.goto(remote+'/');await p.locator('#login #name').fill(name);await p.locator('#password').fill(name+'-password-123');await p.locator('#login button').click();await ready(p);assert(await p.evaluate(()=>publicEditor));assert.equal(await p.evaluate(()=>appBasePath),'/paperediter');}
        await login(alice,'Alice');await login(bob,'Bob');
        for(const p of [alice,bob]){
            assert(!await p.locator('#exportButton').isVisible());assert(!await p.locator('#importButton').isVisible());
            await p.locator('#shortcutSettings').click();await p.getByRole('button',{name:'个人账号',exact:true}).click();await p.locator('.collaborationSettings').getByText('MCP 地址',{exact:true}).waitFor();
            assert(!await p.locator('.collaborationSettings').getByText('协作账号',{exact:true}).isVisible());
            await p.evaluate(()=>dialog.close());
        }
        async function choose(p,id){await p.evaluate(async id=>{await api('/api/workspaces/open',{path:id});await load(true)},id);await p.waitForFunction(id=>currentWorkspace?.id===id,id);}
        await choose(alice,first);await choose(bob,second);assert.equal(await alice.evaluate(()=>currentWorkspace.id),first);
        await alice.evaluate(()=>{select('demo-start');if(!editingEnabled)toggleEditMode()});
        const image=alice.locator('.pane img[src*="/paperediter/assets/"]').first();await image.scrollIntoViewIfNeeded();await image.evaluate(img=>img.decode());assert(await image.evaluate(img=>img.naturalWidth>0));
        const area=alice.locator('.pane .visualDocument .part-text .richText').first();await area.waitFor();await area.click();await alice.keyboard.press('End');await alice.keyboard.type(' Browser collaboration smoke.');
        await alice.waitForFunction(()=>!dirty&&!saving&&find('demo-start').body.includes('Browser collaboration smoke.'),null,{timeout:25000});
        const history=await alice.evaluate(()=>api(historyURL('/api/history',{limit:1})));
        assert.equal(history.items[0].author,'Alice');
        await choose(bob,first);assert(await bob.evaluate(()=>find('demo-start').body.includes('Browser collaboration smoke.')));
        await owner.evaluate(id=>api('/api/collaboration',{action:'config',config:{guestDocument:id}}),first);
        const guest=await browser.newPage({viewport:{width:1440,height:900}});guest.on('pageerror',e=>errors.push(String(e)));
        await guest.goto(remote+'/');await ready(guest);await guest.getByRole('button',{name:'匿名查看并批注',exact:true}).waitFor();
        assert(await guest.evaluate(()=>guestEditor&&!editingEnabled&&!!db.thesis.length));
        await guest.getByRole('button',{name:'匿名查看并批注',exact:true}).click();
        assert(!await guest.locator('#historyButton').isVisible());
        await guest.evaluate(()=>{select('demo-start');newAnnotation(null,{clientX:200,clientY:200,target:document.querySelector('.pane')})});
        await guest.locator('#dialog .richText').first().fill('Browser visitor annotation');await guest.evaluate(()=>closeWorkbenchDialog());
        await guest.waitForFunction(()=>!dirty&&!saving&&db.blocks.some(n=>n.body.includes('Browser visitor annotation')),null,{timeout:25000});
        assert(await guest.evaluate(()=>db.blocks.some(n=>n.body.includes('Browser visitor annotation')&&db.annotationAuthors[n.id]?.created.id===collaborationSession.user.id)));
        assert.deepEqual(errors,[]);
        assert.deepEqual(outside,[],'All collaboration requests must stay under the service path');
        console.log('Browser login, management, account isolation, edit and history OK');
    }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
