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
        if(process.argv.includes('--branch-only')){
            async function login(p,name){
                await p.goto(remote+'/?doc='+first);
                await p.locator('#login #name').fill(name);
                await p.locator('#password').fill(name+'-password-123');
                await p.locator('#login button').click();
                await ready(p);
            }
            await login(alice,'Alice');await login(bob,'Bob');
            // Freeze Bob's polling temporarily so both clients edit the same
            // actual base revision before either save is accepted.
            assert.equal(await alice.evaluate(()=>db.revision),await bob.evaluate(()=>db.revision));
            await bob.evaluate(()=>{
                syncNow=async()=>{};
                find('demo-start').body='Bob independent edit.\n\n'+find('demo-start').body;
                change(true);clearTimeout(timer);syncNeeded=false;
            });
            await alice.evaluate(async()=>{
                find('demo-start').body='Alice shared edit.\n\n'+find('demo-start').body;
                change(true);clearTimeout(timer);await save();
            });
            await alice.waitForFunction(()=>!dirty&&!saving);
            await bob.evaluate(async()=>{syncNeeded=false;await save()});
            await bob.waitForFunction(()=>!dirty&&!saving&&db.collaborationBranch,null,{timeout:30000});
            assert.equal(await bob.evaluate(()=>conflict||dialog.open),false);
            assert(await bob.evaluate(()=>find('demo-start').body.startsWith('Bob independent edit.')));
            assert(await alice.evaluate(()=>find('demo-start').body.startsWith('Alice shared edit.')));
            await bob.reload();await ready(bob);
            assert(await bob.evaluate(()=>db.collaborationBranch&&find('demo-start').body.startsWith('Bob independent edit.')));
            await bob.evaluate(async()=>{find('demo-start').body+='\nBob saved after refresh.';change(true);clearTimeout(timer);await save()});
            await bob.waitForFunction(()=>!dirty&&!saving);
            await owner.goto(local+'/?doc='+first);await ready(owner);
            await owner.evaluate(()=>serviceSettingsDialog());
            const panel=owner.locator('.networkSettingsSection').filter({has:owner.getByRole('heading',{name:'\u7528\u6237\u72ec\u7acb\u7248\u672c',exact:true})});
            await panel.locator('.networkAddressRow').filter({hasText:'Alice'}).getByRole('button',{name:'\u5904\u7406',exact:true}).click({timeout:30000});
            await owner.getByRole('button',{name:'\u786e\u8ba4\u5408\u5e76',exact:true}).click();
            await alice.waitForFunction(()=>!db.collaborationBranch);
            assert(await bob.evaluate(()=>db.collaborationBranch&&find('demo-start').body.startsWith('Bob independent edit.')));
            await owner.evaluate(()=>serviceSettingsDialog());
            await panel.locator('.networkAddressRow').filter({hasText:'Bob'}).getByRole('button',{name:'\u5904\u7406',exact:true}).click({timeout:30000});
            await owner.locator('.conflictItem select').first().waitFor();
            for(const select of await owner.locator('.conflictItem select').all())await select.selectOption('local');
            await owner.getByRole('button',{name:'\u786e\u8ba4\u5408\u5e76',exact:true}).click();
            await bob.waitForFunction(()=>!db.collaborationBranch&&find('demo-start').body.includes('Bob saved after refresh.'),null,{timeout:30000});
            assert.deepEqual(errors,[]);
            console.log('PASS: independent account branch, no blocking conflict dialog, reload, subsequent save and administrator merge');
            return;
        }
        await owner.goto(local+'/?doc='+second);await ready(owner);
        await owner.locator('#shortcutSettings').click();await owner.getByRole('button',{name:'AI 规则',exact:true}).click();
        const rules=owner.getByRole('textbox',{name:'AI 规则'});
        await rules.waitFor();await owner.waitForFunction(()=>!document.querySelector('textarea[aria-label="AI 规则"]').disabled);
        const defaults=await rules.inputValue();assert(defaults.includes('AI：'));
        await rules.fill('custom global rule');
        await owner.locator('#dialogBody').getByRole('button',{name:'保存',exact:true}).click();
        await owner.getByText('已保存。',{exact:true}).waitFor();
        await owner.evaluate(()=>dialog.close());
        await owner.locator('#shortcutSettings').click();await owner.getByRole('button',{name:'AI 规则',exact:true}).click();
        await owner.waitForFunction(()=>document.querySelector('textarea[aria-label="AI 规则"]')?.value==='custom global rule');
        await owner.getByRole('button',{name:'恢复默认',exact:true}).click();assert.equal(await rules.inputValue(),defaults);
        await owner.locator('#dialogBody').getByRole('button',{name:'保存',exact:true}).click();
        await owner.getByText('已保存。',{exact:true}).waitFor();
        await owner.evaluate(()=>dialog.close());
        await owner.locator('#shortcutSettings').click();await owner.getByRole('button',{name:'账号管理',exact:true}).click();
        const cards=owner.locator('.accountCards .collaborationAccountRow');await cards.first().waitFor();
        assert(await owner.locator('.collaborationSettings').getByText('协作账号',{exact:true}).isVisible());
        const firstCard=cards.first(),user=firstCard.locator('input').nth(0),password=firstCard.locator('input').nth(1),save=firstCard.getByRole('button',{name:'保存',exact:true});
        assert.equal(await user.inputValue(),'Alice');assert.equal(await password.inputValue(),'Alice-password-123');assert(await save.isDisabled());
        await owner.evaluate(()=>{copy=async value=>{window.__copiedCredentials=value}});
        await owner.setViewportSize({width:390,height:844});
        await firstCard.getByRole('button',{name:'随机生成',exact:true}).click();assert.notEqual(await password.inputValue(),'Alice-password-123');assert(await save.isEnabled());
        await firstCard.getByRole('button',{name:'复制登录信息',exact:true}).click();await owner.waitForFunction(()=>window.__copiedCredentials?.includes('Alice-password-123'));
        await password.fill('Alice-password-123');assert(await save.isDisabled());
        await user.fill('Alice temporary');assert(await save.isEnabled());await user.fill('Alice');assert(await save.isDisabled());
        assert(await firstCard.evaluate(row=>row.scrollWidth<=row.clientWidth+1),'Account card fits mobile viewport');
        const create=owner.locator('.collaborationSettings > .collaborationAccountRow');await create.locator('input').nth(0).fill('Charlie');await create.getByRole('button',{name:'创建账号',exact:true}).click();
        await owner.waitForFunction(()=>document.querySelectorAll('.accountCards .collaborationAccountRow').length===3);
        const third=cards.last();await third.locator('input').nth(0).fill('Charlie renamed');await third.locator('input').nth(1).fill('New-Charlie-password-123');await third.getByRole('button',{name:'保存',exact:true}).click();
        await owner.waitForFunction(()=>!document.querySelector('.accountCards .collaborationAccountRow:last-child input').disabled&&document.querySelector('.accountCards .collaborationAccountRow:last-child button.active')===null);
        await owner.evaluate(()=>dialog.close());
        await owner.setViewportSize({width:1440,height:900});
        await owner.locator('#shortcutSettings').click();await owner.getByRole('button',{name:'账号管理',exact:true}).click();await cards.last().waitFor();
        assert.equal(await cards.last().locator('input').nth(0).inputValue(),'Charlie renamed');assert.equal(await cards.last().locator('input').nth(1).inputValue(),'New-Charlie-password-123');
        await cards.last().getByRole('button',{name:'复制登录信息',exact:true}).click();await owner.waitForFunction(()=>window.__copiedCredentials?.includes('New-Charlie-password-123'));
        await owner.evaluate(()=>dialog.close());
        assert(await owner.locator('#exportButton').isVisible());
        async function login(p,name){await p.goto(remote+'/?doc='+first);await p.locator('#login #name').fill(name);await p.locator('#password').fill(name+'-password-123');await p.locator('#login button').click();await ready(p);assert(await p.evaluate(()=>publicEditor));assert.equal(await p.evaluate(()=>appBasePath),'/paperediter');}
        await login(alice,'Alice');await login(bob,'Bob');
        for(const p of [alice,bob]){
            assert(!await p.locator('#exportButton').isVisible());assert(!await p.locator('#importButton').isVisible());
            await p.locator('#aiCollaborationButton').click();await p.locator('.collaborationSettings').getByText('MCP 地址',{exact:true}).waitFor();
            assert(!await p.locator('.collaborationSettings').getByText('协作账号',{exact:true}).isVisible());
            await p.evaluate(()=>dialog.close());
        }
        async function choose(p,id){await p.goto(remote+'/?doc='+encodeURIComponent(id));await ready(p);await p.waitForFunction(id=>currentWorkspace?.id===id,id);}
        await choose(alice,first);await choose(bob,second);assert.equal(await alice.evaluate(()=>currentWorkspace.id),first);
        await alice.evaluate(()=>openWorkspaceDialog());
        const link=alice.locator('.workspaceRecentList a.workspaceRecent[href$="doc='+second+'"]');
        assert((await link.getAttribute('href')).includes('doc='+second));
        const [sibling]=await Promise.all([alice.context().waitForEvent('page'),link.click({modifiers:['Control']})]);
        sibling.on('pageerror',e=>errors.push(String(e)));await ready(sibling);
        assert.equal(await sibling.evaluate(()=>currentWorkspace.id),second);
        await sibling.locator('#blockTab').click();
        await sibling.waitForFunction(async()=>(await api('/api/state')).readingPosition?.view==='blocks');
        assert.equal(await alice.evaluate(()=>currentWorkspace.id),first);
        await sibling.reload();await ready(sibling);assert.equal(await sibling.evaluate(()=>view),'blocks');
        await sibling.close();await alice.evaluate(()=>dialog.close());
        await alice.evaluate(()=>{select('demo-start');if(!editingEnabled)toggleEditMode()});
        const image=alice.locator('.pane img[src*="/paperediter/assets/"]').first();await image.scrollIntoViewIfNeeded();await image.evaluate(img=>img.decode());assert(await image.evaluate(img=>img.naturalWidth>0));
        const area=alice.locator('.pane .visualDocument .part-text .richText').first();await area.waitFor();await area.click();await alice.keyboard.press('End');await alice.keyboard.type(' Browser collaboration smoke.');
        await alice.waitForFunction(()=>!dirty&&!saving&&find('demo-start').body.includes('Browser collaboration smoke.'),null,{timeout:25000});
        const history=await alice.evaluate(()=>api(historyURL('/api/history',{limit:1})));
        assert.equal(history.items[0].author,'Alice');
        await choose(bob,first);assert(await bob.evaluate(()=>!find('demo-start').body.includes('Browser collaboration smoke.')));
        await owner.locator('#shortcutSettings').click();await owner.getByRole('button',{name:'网络服务',exact:true}).click();
        const anon=owner.getByLabel('允许匿名查看及批注',{exact:true});await anon.waitFor();assert(!await anon.isChecked());
        const portRow=owner.locator('.networkPortRow'),copyAddress=owner.getByRole('button',{name:'复制外部访问地址',exact:true});
        for(const width of [1440,390]){
            await owner.setViewportSize({width,height:900});
            const a=await portRow.locator('select').boundingBox(),b=await portRow.locator('input').boundingBox();
            assert(Math.abs(a.y-b.y)<2&&a.x+a.width<=b.x,'Port mode and number must stay on one row');
            assert(await owner.locator('.networkSettings').evaluate(n=>n.scrollWidth<=n.clientWidth+1),'Network settings fit viewport');
        }
        await copyAddress.click();await owner.waitForFunction(()=>window.__copiedCredentials==='https://papers.example.test/paperediter/');
        const externalInput=owner.getByLabel('外部访问地址（选填）',{exact:true});await externalInput.fill('');
        await owner.getByRole('button',{name:'保存并应用',exact:true}).click();
        await owner.getByText('自动识别地址：https://auto.example.test/paperediter',{exact:true}).waitFor();
        await copyAddress.click();await owner.waitForFunction(()=>window.__copiedCredentials==='https://auto.example.test/paperediter/');
        await owner.setViewportSize({width:1440,height:900});
        assert(await owner.getByRole('button',{name:'停止服务',exact:true}).isEnabled());assert(await owner.getByRole('button',{name:'保存管理服务设置',exact:true}).isEnabled());
        assert.equal(await owner.locator('.collaborationSettings input[type=checkbox]').count(),2);
        await anon.check();await owner.getByText('开启后访客无需登录即可查看所有已共享文档及添加批注。',{exact:true}).waitFor();
        assert(!await owner.getByText('配置文件：',{exact:false}).count());assert(!await owner.getByRole('button',{name:'复制转发目标',exact:true}).count());
        owner.once('dialog',d=>d.accept());await owner.getByRole('button',{name:'保存并应用',exact:true}).click();
        await owner.waitForFunction(async ()=>(await api('/api/collaboration')).config.anonymousEnabled);
        await owner.evaluate(()=>dialog.close());
        const guest=await browser.newPage({viewport:{width:1440,height:900}});guest.on('pageerror',e=>errors.push(String(e)));
        await guest.goto(remote+'/?doc='+first);await ready(guest);await guest.getByRole('button',{name:'匿名查看并批注',exact:true}).waitFor();
        assert(await guest.evaluate(()=>guestEditor&&!editingEnabled&&!!db.thesis.length));
        await guest.getByRole('button',{name:'匿名查看并批注',exact:true}).click();
        const initial=await guest.evaluate(()=>currentWorkspace.id),other=initial===first?second:first;
        await guest.evaluate(()=>openWorkspaceDialog());const nextFile=guest.locator('.workspaceRecentList a.workspaceRecent[href$="doc='+other+'"]');await nextFile.waitFor();
        await nextFile.click();await guest.waitForURL(u=>u.searchParams.get('doc')===other);await ready(guest);await guest.waitForFunction(id=>currentWorkspace?.id===id,other);
        await choose(guest,first);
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
