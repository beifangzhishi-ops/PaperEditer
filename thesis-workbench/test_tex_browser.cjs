// Real local HTTP backend and headless Chrome; no mocked document APIs.
const path=require('node:path');
const assert=require('node:assert/strict');
const modules=process.env.PE_NATIVE_BROWSER_MODULES;
const {chromium}=require(path.join(modules,'playwright-core'));
(async()=>{
    const executablePath=process.env.PAPEREDITER_CHROME_PATH||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined);
    const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    try{
        const context=await browser.newContext({viewport:{width:1280,height:900}});
        const page=await context.newPage();
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        // Use installed, unmodified vendor bundles from the primary worktree.
        await context.route('**/vendor/**',async r=>{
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
        // The test server has no scan loop: the ACK must be from memory.
        assert.equal(await page.evaluate(()=>savedStatus),'\u5df2\u63a5\u6536');
        assert.equal(await page.evaluate(()=>db.sourcePending),true);
        assert.equal(await page.evaluate(()=>db.historyPending),'queued');
        await page.close();
        const reopened=await context.newPage();
        reopened.on('pageerror',e=>errors.push(e.message));
        await reopened.goto(url);
        await reopened.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.[0]?.body?.includes('Native browser edit.'));
        assert.equal(await reopened.evaluate(()=>db.sourcePending),true);
        await reopened.close();
        assert.deepEqual(errors,[]);
        console.log('PASS: real browser input, memory ACK, tab closure and reopen');
    }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
