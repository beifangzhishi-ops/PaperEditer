const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const [local,remote,id,password]=process.argv.slice(2);
async function main(){
    const executablePath=process.env.PAPEREDITER_CHROME_PATH||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined);
    const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    try{
        const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];
        page.on('pageerror',e=>errors.push(String(e)));
        await page.goto(local+'/?doc='+id);
        await page.waitForFunction(id=>typeof db!=='undefined'&&db&&currentWorkspace?.id===id&&!document.querySelector('header').hasAttribute('inert'),id);
        await page.evaluate(()=>{copy=async text=>{window.__copied=text}});
        const login=await fetch(remote+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'Test user',password})});
        assert.equal(login.status,200);
        const cookie=login.headers.get('set-cookie').split(';')[0];
        const headers={'Content-Type':'application/json','Cookie':cookie,'X-PaperEditer-Document':id,'X-PaperEditer-Workspace':id};
        const req=(path,body)=>fetch(remote+path,{headers,...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});
        const listed=async()=>{const r=await req('/api/workspaces');assert(r.ok);return (await r.json()).files.some(f=>f.id===id)};
        const publicEdit=async title=>{
            const r=await req('/api/state?doc='+id);assert(r.ok);
            const st=await r.json();st.title=title;
            const save=await req('/api/save',st);assert(save.ok,await save.text());
        };
        await page.locator('#shareButton').click();
        const toggle=page.getByLabel('共享文档',{exact:true});
        await page.getByRole('button',{name:'复制分享信息',exact:true}).waitFor();
        await page.waitForFunction(()=>!document.querySelector('.shareState input').disabled);
        assert.equal(await toggle.isChecked(),false);assert.equal(await listed(),false);
        await page.getByRole('button',{name:'复制分享信息',exact:true}).click();
        await page.waitForFunction(id=>window.__copied?.includes('/?doc='+id),id);
        assert.equal(await toggle.isChecked(),true);assert.equal(await listed(),true);
        await publicEdit('Discard this public title');
        await toggle.click();
        await page.getByRole('button',{name:'丢弃公网修改并关闭',exact:true}).click();
        await page.waitForFunction(()=>!document.querySelector('.shareState input').checked&&!document.querySelector('.shareState input').disabled);
        assert.equal(await listed(),false);assert.equal((await req('/api/state?doc='+id)).ok,false);
        await toggle.click();
        await page.waitForFunction(()=>document.querySelector('.shareState input').checked&&!document.querySelector('.shareState input').disabled);
        assert.equal(await listed(),true);
        await publicEdit('Merge this public title');
        await toggle.click();
        await page.getByRole('button',{name:'合并并关闭共享',exact:true}).click();
        await page.waitForFunction(()=>!document.querySelector('.shareState input').checked&&!document.querySelector('.shareState input').disabled);
        assert.equal(await listed(),false);
        const master=await fetch(local+'/api/state?doc='+id);
        assert.equal((await master.json()).title,'Merge this public title');
        assert.deepEqual(errors,[]);
        console.log('Document sharing state, copy activation, discard, merge and revoke OK');
    }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
