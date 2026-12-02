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
        await owner.locator('#collaborationButton').click();
        await owner.locator('.collaborationSettings').getByText('Alice',{exact:true}).waitFor();
        assert(await owner.locator('.collaborationSettings').getByText('公网账号',{exact:true}).isVisible());
        await owner.evaluate(()=>dialog.close());
        assert(await owner.locator('#exportButton').isVisible());
        async function login(p,name){await p.goto(remote+'/');await p.locator('#login #name').fill(name);await p.locator('#password').fill(name+'-password-123');await p.locator('#login button').click();await ready(p);assert(await p.evaluate(()=>publicEditor));assert.equal(await p.evaluate(()=>appBasePath),'/paperediter');}
        await login(alice,'Alice');await login(bob,'Bob');
        for(const p of [alice,bob]){
            assert(!await p.locator('#exportButton').isVisible());assert(!await p.locator('#importButton').isVisible());
            await p.locator('#collaborationButton').click();await p.locator('.collaborationSettings').getByText('MCP 地址',{exact:true}).waitFor();
            assert(!await p.locator('.collaborationSettings').getByText('公网账号',{exact:true}).isVisible());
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
        assert.deepEqual(errors,[]);
        assert.deepEqual(outside,[],'All collaboration requests must stay under the service path');
        console.log('Browser login, management, account isolation, edit and history OK');
    }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
