// Real local HTTP backend and headless Chrome; no mocked document APIs.
const path=require('node:path');
const assert=require('node:assert/strict');
const modules=process.env.PE_NATIVE_BROWSER_MODULES;
const {chromium}=require(path.join(modules,'playwright-core'));
(async()=>{
    const executablePath=process.env.PAPEREDITER_CHROME_PATH||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined);
    const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    try{
        const page=await browser.newPage({viewport:{width:1280,height:900}});
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        // Use installed, unmodified vendor bundles from the primary worktree.
        await page.route('**/vendor/**',async r=>{
            const pathname=new URL(r.request().url()).pathname;
            const file=path.resolve(modules,pathname.slice('/vendor/'.length));
            if(!file.startsWith(path.resolve(modules)+path.sep))return r.abort();
            await r.fulfill({path:file});
        });
        const url=process.argv[2]+'/?doc='+process.argv[3];
        await page.goto(url);
        await page.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.length===2);
        await page.evaluate(()=>{select(db.thesis[0].id);if(!editingEnabled)toggleEditMode()});
        const editor=page.locator('.pane .visualDocument .richText[contenteditable="true"]').first();
        await editor.waitFor({timeout:15000});
        await editor.fill('Native browser edit.');
        await page.waitForFunction(()=>db.thesis[0].body.includes('Native browser edit.')&&!dirty&&!saving,{},{timeout:30000});
        // A durable save is shown as saved even before history is recorded.
        assert.equal(await page.evaluate(()=>savedStatus),'\u5df2\u4fdd\u5b58');
        assert.equal(await page.evaluate(()=>db.historyPending),'queued');
        await page.evaluate(()=>showHistory());
        const historyStatus=page.locator('#dialogBody .historyControls [role="status"]');
        await historyStatus.waitFor();
        assert.match(await historyStatus.textContent(),/\u5386\u53f2\u5df2\u66f4\u65b0/);
        assert.equal(await page.evaluate(()=>savedStatus),'\u5df2\u4fdd\u5b58');
        await page.reload();
        await page.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.[0]?.body?.includes('Native browser edit.'));
        assert.deepEqual(errors,[]);
        console.log('PASS: real browser input, HTTP save, reload');
    }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
