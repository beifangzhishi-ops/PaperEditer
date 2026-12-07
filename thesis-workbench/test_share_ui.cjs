const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const [local,remote,first,second]=process.argv.slice(2);
async function main(){
    const executablePath=process.env.PAPEREDITER_CHROME_PATH||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined);
    const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    const errors=[];
    try{
        async function page(){const p=await browser.newPage({viewport:{width:1440,height:900}});p.on('pageerror',e=>errors.push(String(e)));return p}
        async function ready(p,id){await p.waitForFunction(id=>typeof db!=='undefined'&&db&&currentWorkspace?.id===id&&!document.querySelector('header').hasAttribute('inert'),id)}
        async function picker(p){await p.locator('.workspaceRecentList a.workspaceRecent').first().waitFor()}
        const owner=await page();
        await owner.goto(local+'/?doc='+second);await ready(owner,second);
        await owner.evaluate(()=>{copy=async value=>{window.__copiedCredentials=value}});
        await owner.locator('#shareButton').click();
        assert.equal(await owner.getByRole('button',{name:'复制 AI 协作邀请',exact:true}).isDisabled(),true);
        await owner.getByRole('button',{name:'复制分享信息',exact:true}).click();
        await owner.waitForFunction(id=>window.__copiedCredentials?.includes('https://papers.example.test/paperediter/?doc='+id)&&!window.__copiedCredentials.includes('密码：'),second);
        await owner.getByLabel('协作账号',{exact:true}).selectOption({label:'Alice'});
        await owner.evaluate(()=>api('/api/collaboration',{action:'config',config:{publicUrl:'https://new.example.test/pe'}}));
        await owner.getByRole('button',{name:'复制分享信息',exact:true}).click();
        await owner.waitForFunction(id=>window.__copiedCredentials?.includes('https://new.example.test/pe/?doc='+id)&&window.__copiedCredentials.includes('Alice-password-123'),second);
        await owner.getByRole('button',{name:'复制 AI 协作邀请',exact:true}).click();
        await owner.waitForFunction(id=>window.__copiedCredentials?.includes('document ID：'+id)&&window.__copiedCredentials.includes('https://new.example.test/pe/mcp')&&window.__copiedCredentials.includes('tools/list')&&window.__copiedCredentials.includes('User-Agent: PaperEditer-Agent/1.0')&&window.__copiedCredentials.includes('Alice-password-123'),second);
        assert.equal(await owner.locator('#aiCollaborationButton').isHidden(),true);
        await owner.evaluate(()=>dialog.close());
        const loginHome=await page();
        await loginHome.goto(remote+'/');await loginHome.locator('#name').fill('Alice');await loginHome.locator('#password').fill('Alice-password-123');await loginHome.locator('#login button').click();await picker(loginHome);
        await loginHome.close();
        const loginDoc=await page();
        await loginDoc.goto(remote+'/?doc='+first);await loginDoc.locator('#name').fill('Alice');await loginDoc.locator('#password').fill('Alice-password-123');await loginDoc.locator('#login button').click();await ready(loginDoc,first);
        await loginDoc.evaluate(()=>{copy=async value=>{window.__copiedCredentials=value}});
        await loginDoc.locator('#aiCollaborationButton').click();
        await loginDoc.getByRole('button',{name:'复制 AI 协作邀请',exact:true}).click();
        const invitation=await loginDoc.evaluate(()=>window.__copiedCredentials);
        assert(invitation.includes('document ID：'+first));
        const config=JSON.parse(invitation.split('MCP 配置：\n')[1]).mcpServers.PaperEditer;
        assert.equal(config.url,remote+'/mcp');
        assert.equal(config.headers['User-Agent'],'PaperEditer-Agent/1.0');
        assert(invitation.includes('User-Agent: PaperEditer-Agent/1.0'));
        const rpc=async (body)=>{
            const r=await fetch(config.url,{method:'POST',headers:{...config.headers,'Content-Type':'application/json','Accept':'application/json, text/event-stream'},body:JSON.stringify(body)});
            assert(r.ok);return r.status===202?null:await r.json();
        };
        const calls=invitation.split('\n').filter(line=>/^(initialize|通知|发现工具|先读取全局 AI 规则|工具调用示例)：/.test(line)).map(line=>JSON.parse(line.slice(line.indexOf('：')+1).split('（HTTP')[0]));
        assert.equal(calls.length,5);
        const initialized=await rpc(calls[0]);assert.equal(initialized.result.protocolVersion,'2025-03-26');
        await rpc(calls[1]);
        const tools=await rpc(calls[2]);assert(tools.result.tools.some(t=>t.name==='edit'));
        const rules=await rpc(calls[3]);assert.equal(rules.result.isError,false);
        const status=await rpc(calls[4]);assert.equal(status.result.isError,false);assert.equal(JSON.parse(status.result.content[0].text).document,first);
        await loginDoc.evaluate(()=>dialog.close());
        await loginDoc.locator('#shareButton').click();
        await loginDoc.getByRole('button',{name:'复制分享信息',exact:true}).waitFor();
        assert.equal(await loginDoc.getByLabel('协作账号',{exact:true}).count(),0);
        await loginDoc.close();
        await owner.evaluate(()=>api('/api/collaboration',{action:'config',config:{anonymousEnabled:true}}));
        const guestHome=await page();
        await guestHome.goto(remote+'/');await guestHome.getByRole('button',{name:'匿名查看并批注',exact:true}).click();await picker(guestHome);
        await guestHome.reload();await picker(guestHome);await guestHome.close();
        const guestDoc=await page();
        await guestDoc.goto(remote+'/?doc='+first);await ready(guestDoc,first);
        await guestDoc.getByRole('button',{name:'匿名查看并批注',exact:true}).click();
        assert(await guestDoc.evaluate(()=>guestEditor&&!editingEnabled&&currentWorkspace.id===new URLSearchParams(location.search).get('doc')));
        await guestDoc.locator('#shareButton').click();await guestDoc.getByRole('button',{name:'复制分享信息',exact:true}).waitFor();
        assert.equal(await guestDoc.getByLabel('协作账号',{exact:true}).count(),0);
        assert.equal(await guestDoc.locator('#aiCollaborationButton').isHidden(),true);
        assert.deepEqual(errors,[]);
        console.log('Document sharing and login/guest landing OK');
    }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
