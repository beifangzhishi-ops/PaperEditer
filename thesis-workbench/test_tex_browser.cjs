// Real local HTTP backend and headless Chrome; no mocked document APIs.
const path=require('node:path');
const fs=require('node:fs');
const assert=require('node:assert/strict');
const modules=process.env.PE_NATIVE_BROWSER_MODULES;
const {chromium}=require(path.join(modules,'playwright-core'));
(async()=>{
    const executablePath=process.env.PAPEREDITER_CHROME_PATH||(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':undefined);
    const browser=await chromium.launch({headless:true,args:process.argv.includes('--attachments')?['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']:[],...(executablePath?{executablePath}:{})});
    try{
        const responsive=process.argv.includes('--responsive');
        const context=await browser.newContext(responsive?{viewport:{width:820,height:1180},hasTouch:true,isMobile:true}:process.argv.includes('--symbols')?{viewport:{width:384,height:853},hasTouch:true,isMobile:true}:{viewport:{width:1280,height:900}});
        const errors=[];
        await context.addInitScript(()=>{
            new MutationObserver((records,observer)=>{
                if(records.some(r=>r.target.matches?.('header')&&!r.target.hasAttribute('data-initializing'))){
                    performance.mark('pe-ready');observer.disconnect()
                }
            }).observe(document,{subtree:true,attributes:true,attributeFilter:['data-initializing']})
        });
        const url=process.argv[2]+'/?doc='+process.argv[3];
        async function openDocument(label){
            const page=await context.newPage(),requests=[];
            page.setDefaultTimeout(10000);
            page.on('pageerror',e=>{console.error(e.stack);errors.push(e.message)});
            page.on('request',r=>{const u=new URL(r.url());if(u.pathname==='/api/state'&&u.searchParams.get('bootstrap')==='1')requests.push(r.url())});
            await page.goto(url);
            await page.waitForFunction(resumeOnly=>typeof db!=='undefined'&&db&&(resumeOnly||db.thesis?.length===2)&&readingReady&&performance.getEntriesByName('pe-ready').length,process.argv.includes('--resume-only'));
            const metrics=await page.evaluate(()=>{
                const resources=performance.getEntriesByType('resource');
                const state=resources.find(x=>new URL(x.name).pathname==='/api/state'&&new URL(x.name).searchParams.get('bootstrap')==='1');
                const staticFiles=resources.filter(x=>/\/(?:vendor\/|workbench\.js|style\.css|visual\.css)/.test(new URL(x.name).pathname));
                return {ready:performance.getEntriesByName('pe-ready')[0].startTime,stateMs:state?.duration,stateStart:state?.startTime,staticTransfer:staticFiles.reduce((sum,x)=>sum+x.transferSize,0),staticCached:staticFiles.filter(x=>x.transferSize===0).length,staticCount:staticFiles.length}
            });
            assert.equal(requests.length,1);
            if(label==='warm'&&!process.env.PE_PERF_BASELINE_RUN)assert(metrics.staticCached>0,'Warm open must reuse versioned resources');
            console.log('OPEN '+label+' '+JSON.stringify(metrics));
            return page
        }
        if(process.argv.includes('--live-cli')){
            const page=await openDocument('cli');
            await page.getByText('虚构',{exact:false}).first().waitFor();
            const call=async payload=>{
                const response=await context.request.post(process.argv[2]+'/api/petex',
                    {data:{doc:process.argv[3],...payload}});
                assert(response.ok(),await response.text());
                return response.json();
            };
            const {items,revision}=await call({command:'search',query:'虚构'});
            const start=Date.now();
            const saved=await call({command:'edit',revision,message:'验证私网实时更新',
                operations:[{op:'replace',id:items[0].id,old:'虚构',body:'内存上屏验证'}]});
            assert(saved.sourcePending);
            await page.getByText('内存上屏验证',{exact:false}).first().waitFor();
            console.log('内存编辑至网页可见耗时',Date.now()-start);
            await page.locator('#historyButton').click();
            const row=page.locator('.historyRow').filter({hasText:'核对公式与段落'});
            await row.waitFor();
            assert.match(await row.innerText(),/· AI ·/);
            assert.deepEqual(errors,[]);
            return;
        }
        if(process.argv.includes('--ai-rules-only')){
            const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
            await page.goto(process.argv[2]+'/');
            await page.waitForFunction(()=>typeof nativeProfile!=='undefined'&&nativeProfile&&!document.querySelector('header').hasAttribute('data-initializing'));
            await page.locator('#closeDialog').click();
            await page.locator('#shortcutSettings').click();
            await page.getByRole('button',{name:'AI \u89c4\u5219',exact:true}).click();
            const rules=page.getByRole('textbox',{name:'AI \u89c4\u5219',exact:true});
            await page.waitForFunction(()=>!document.querySelector('textarea[aria-label="AI \u89c4\u5219"]').disabled);
            await rules.fill('Browser test rule.');
            await page.getByRole('button',{name:'保存',exact:true}).click();
            await page.getByText('已保存。',{exact:true}).waitFor();
            await page.getByRole('button',{name:'快捷键',exact:true}).click();
            await page.getByRole('button',{name:'AI \u89c4\u5219',exact:true}).click();
            await page.waitForFunction(()=>document.querySelector('textarea[aria-label="AI \u89c4\u5219"]')?.value==='Browser test rule.');
            await page.getByRole('button',{name:'恢复默认',exact:true}).click();
            assert.notEqual(await rules.inputValue(),'Browser test rule.');
            await page.getByRole('button',{name:'保存',exact:true}).click();
            await page.getByText('已保存。',{exact:true}).waitFor();
            assert.deepEqual(errors,[]);
            console.log('PASS: AI rules settings save, reopen and reset');
            return;
        }
        const page=await openDocument('cold');
        if(process.argv.includes('--attachments')){
            await page.locator('.treeNavRow[data-node-id="demo-start"]').click();
            const prose=page.locator('.pane.activepane .visualDocument .part-text .richText').first();
            const voice='Control+Shift+d';
            await context.grantPermissions(['microphone','clipboard-read','clipboard-write']);
            if(!await page.locator('#toolbarMore').isVisible())await page.locator('#headerActions').click();
            await prose.click();
            const mic=page.locator('#floatingTools [data-tool="语音批注"]');
            const cdp=await context.newCDPSession(page);
            await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true});
            async function holdMic(){
                await mic.click({trial:true});
                const {x,y,width,height}=await mic.boundingBox();
                await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:x+width/2,y:y+height/2}]});
                await page.locator('#menu').getByText('选择麦克风',{exact:true}).waitFor();
                await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                assert.equal(await page.locator('.voiceMeter').count(),0)
            }
            await holdMic();
            const options=page.locator('#menu [role=menuitemcheckbox]');
            await options.nth(1).click();
            const chosen=await page.evaluate(()=>preferredMicrophone());
            assert(chosen);
            await holdMic();
            assert.equal(await options.nth(1).getAttribute('aria-checked'),'true');
            await options.nth(1).click();
            await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:false});
            await page.evaluate(async()=>{
                const stream=await openVoiceStream();
                const actual=stream.getAudioTracks()[0].getSettings().deviceId;
                stream.getTracks().forEach(t=>t.stop());
                if(actual!==preferredMicrophone())throw Error('wrong input');
                localStorage.setItem(microphoneKey,'disconnected');
                const fallback=await openVoiceStream();
                fallback.getTracks().forEach(t=>t.stop())
            });
            await mic.hover();await page.mouse.down();
            await options.first().waitFor();await page.mouse.up();
            await options.first().click();
            assert.equal(await page.evaluate(()=>preferredMicrophone()),'');
            const stop=page.locator('dialog[open] .noteFileTools').getByText('停止并插入');
            const dismissVoice=async()=>{
                const point=await page.evaluate(()=>{
                    const r=dialog.getBoundingClientRect();
                    for(const x of [20,innerWidth-20])for(const y of [20,innerHeight-20]){
                        if((x<r.left||x>r.right||y<r.top||y>r.bottom)&&!isActionSurface(document.elementFromPoint(x,y)))return {x,y}
                    }
                    throw Error('no outside point')
                });
                await page.mouse.click(point.x,point.y);
                await page.waitForFunction(()=>!dialog.open&&!pendingVoiceFiles.size)
            };
            for(const select of [false,true]){
                await prose.click();
                await prose.evaluate((e,select)=>{
                    const text=document.createTreeWalker(e,NodeFilter.SHOW_TEXT,{acceptNode:n=>n.length>=2&&!n.parentElement.closest("[contenteditable=false]")?1:3}).nextNode();
                    getSelection().setBaseAndExtent(text,0,text,select?2:0)
                },select);
                await page.keyboard.press(voice);
                await stop.waitFor();await page.waitForTimeout(550);
                if(select)await dismissVoice();
                else{
                    await page.keyboard.press(voice);
                    await page.waitForFunction(()=>!dialog.open&&!pendingVoiceFiles.size)
                }
                assert(await page.evaluate(()=>db.blocks.at(-1).body.includes('录音-')&&db.thesis[0].body.includes(db.blocks.at(-1).id)))
            }
            const original=await page.evaluate(()=>{
                const n=db.blocks.at(-1);
                const chip=[...document.querySelectorAll('.inlineAnnotation')].find(el=>el.dataset.token==='[[embed:'+n.id+']]');
                openAnnotationNote(n,chip,chip.getBoundingClientRect());
                return {id:n.id,body:n.body}
            });
            await page.locator('dialog[open] .noteFileTools').getByText('录音',{exact:true}).click();
            await stop.waitFor();await page.waitForTimeout(550);
            await dismissVoice();
            const updated=await page.evaluate(id=>find(id).body,original.id);
            assert(updated.includes(original.body.trim()));
            assert.equal(updated.split('[[file:').length,3);
            await page.evaluate(()=>newNode('blocks',null,'测试'));
            const box=page.locator('dialog[open] .noteFileTools');
            const [chooser]=await Promise.all([page.waitForEvent('filechooser'),box.getByText('添加附件').click()]);
            await chooser.setFiles([
                {name:'资料_1.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.5')},
                {name:'test.wav',mimeType:'audio/wav',buffer:Buffer.from('RIFF12345678')},
                {name:'x.html',mimeType:'text/html',buffer:Buffer.from('<script>throw 1</script>')}
            ]);
            const cards=page.locator('dialog[open] .noteFile');
            await cards.nth(2).waitFor();
            await page.evaluate(()=>{
                const missing=noteFile('a'.repeat(64)+':123:missing.wav',true);
                missing.id='missing-file';document.body.append(missing)
            });
            const missing=page.locator('#missing-file');
            await missing.getByText('本地文件不存在').waitFor();
            assert.match(await missing.innerText(),/missing.wav/);
            assert.equal(await missing.locator('a,audio,video').count(),0);
            assert.equal(await missing.locator('button').count(),2);
            await missing.evaluate(node=>node.remove());
            const pdf=cards.filter({hasText:'资料_1.pdf'}).locator('a').first();
            assert.equal(await pdf.getAttribute('target'),'_blank');
            const [response]=await Promise.all([context.waitForEvent('response',r=>r.url().includes('/api/attachments/')&&r.url().includes('view=1')),pdf.click()]);
            assert.equal(response.headers()['content-type'],'application/pdf');
            assert.match(response.headers()['content-disposition'],/^inline/);
            const sound=await cards.locator('audio').getAttribute('src');
            const range=await context.request.get(new URL(sound,url).href,{headers:{Range:'bytes=4-7'}});
            assert.equal(range.status(),206);assert.equal((await range.body()).toString(),'1234');
            const download=await cards.filter({hasText:'x.html'}).locator('a').getAttribute('href');
            const html=await context.request.get(new URL(download+'&view=1',url).href);
            assert.match(html.headers()['content-disposition'],/^attachment/);
            await page.locator('dialog[open] .richText').first().click();
            let release;
            const hold=new Promise(resolve=>release=resolve);
            await page.route('**/api/attachments',async route=>{await hold;await route.continue()});
            await page.keyboard.press(voice);
            await box.getByText('停止并插入').waitFor();
            await page.setViewportSize({width:390,height:844});
            const meter=page.getByRole('button',{name:'停止录音并插入'});
            await meter.waitFor();
            await page.waitForFunction(()=>[...document.querySelectorAll('.voiceWave i')].some(b=>b.offsetHeight>3));
            const rect=await meter.boundingBox();
            assert(rect.x>=0&&rect.x+rect.width<=390&&rect.y+rect.height<=844);
            await meter.click();
            await meter.waitFor({state:'detached'});
            const recording=cards.filter({hasText:'录音-'}).locator('audio');
            const clip=cards.filter({hasText:'录音-'});
            const speaker=clip.getByRole('button',{name:'播放录音'});
            await speaker.waitFor();
            assert((await clip.boundingBox()).width<=40);
            assert.equal(await recording.isVisible(),false);
            await speaker.click();
            await recording.waitFor();
            await recording.evaluate(audio=>audio.paused?Promise.reject(Error('preview did not start')):null);
            await clip.getByRole('button',{name:'收起录音'}).click();
            assert(await recording.evaluate(audio=>audio.paused));
            await speaker.click();
            assert.match(await recording.getAttribute('src'),/^blob:/);
            release();await page.waitForFunction(()=>!pendingVoiceFiles.size);
            const token=await clip.getAttribute('data-token');
            await page.keyboard.press('Control+c');
            assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),token);
            const endOfNote=()=>page.locator('dialog[open] .richText').last().evaluate(area=>{
                area.focus();getSelection().collapse(area,area.childNodes.length)
            });
            await endOfNote();await page.keyboard.press('Control+v');
            assert.equal(await clip.count(),2);
            assert.equal(await clip.last().getAttribute('data-token'),token);
            await clip.last().locator('.voiceToggle').click();
            await page.keyboard.press('Control+x');
            assert.equal(await clip.count(),1);
            assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),token);
            await clip.locator('.voiceToggle').click({button:'right'});
            await page.locator('#menu').getByText('复制',{exact:true}).click();
            assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),token);
            if(!await clip.getByText('移除').isVisible())await clip.locator('.voiceToggle').click();
            await clip.getByText('移除').click();
            assert.equal(await cards.count(),3);
            await page.evaluate(async()=>{dialog._commitNote();await save()});
            await page.reload();await page.waitForFunction(()=>typeof db!=='undefined'&&db?.blocks.some(n=>n.body.includes('[[file:')));
            assert.equal(await page.evaluate(()=>noteParts(db.blocks.find(n=>n.body.includes('资料')).body).map(p=>p.raw).join('').split('[[file:').length),4);
            assert.equal(await page.evaluate(()=>db.blocks.filter(n=>n.body.includes('录音-')).length),2);
            await page.evaluate(async()=>{
                const note=db.blocks.find(n=>n.body.includes('录音-'));
                const card=noteFile(note.body.match(/\[\[file:(.*?)\]\]/)[1],true);
                document.body.append(card);
                const audio=card.querySelector('audio');
                card.querySelector('.voiceToggle').click();
                await audio.play();audio.pause();card.remove()
            });
            await page.setViewportSize({width:1280,height:900});
            await page.evaluate(()=>select('demo-start'));
            await prose.click();await page.keyboard.press('Control+v');
            assert.equal(await page.evaluate(()=>db.blocks.at(-1).body.trim()),token);
            assert(await page.evaluate(()=>annotationLocations(db.blocks.at(-1)).length===1));
            const unbound=await page.evaluate(async()=>{
                const n=db.blocks.find(n=>n.body.includes('资料'));
                await nodeMenu(n).find(([label])=>label==='剪切')[1]();
                return {id:n.id,count:db.blocks.length}
            });
            await prose.evaluate(area=>{area.focus();getSelection().collapse(area,0)});
            await page.keyboard.press('Control+v');
            assert.equal(await page.evaluate(()=>db.blocks.length),unbound.count);
            assert(await page.evaluate(id=>annotationLocations(find(id)).length===1,unbound.id));
            assert.deepEqual(errors,[]);return
        }
        if(process.argv.includes('--headings')){
            await page.evaluate(()=>select('demo-start'));
            const original=await page.evaluate(()=>db.thesis[0].body.trim());
            await page.locator('.activepane .editableHeading[data-bind-object=demo-start] .editableTitle').click();
            await page.keyboard.press('Enter');
            await page.keyboard.type('## ');
            assert.equal(await page.evaluate(()=>document.activeElement.classList.contains('editableTitle')),true);
            await page.keyboard.insertText('正文内容');
            await page.waitForFunction(()=>db.thesis[1].title==='正文内容'&&!dirty&&!saving);
            assert.equal(await page.evaluate(()=>db.thesis[1].parent),'demo-start');
            await page.keyboard.press('Control+a');await page.keyboard.press('Backspace');
            const headingId=await page.evaluate(()=>db.thesis[1].id);
            const heading=page.locator('.activepane .editableHeading[data-bind-object="'+headingId+'"]');
            assert.equal(await heading.locator('.headingNumber').count(),1);
            await page.keyboard.press('Backspace');
            assert.equal(await heading.locator('.headingNumber').count(),0);
            assert.equal(await heading.locator('.editableTitle').evaluate(t=>t===document.activeElement&&!t.value),true);
            assert.deepEqual(await page.evaluate(()=>[db.thesis.length,db.thesis[1].id,db.thesis[1].numbered]),[3,headingId,false]);
            await page.keyboard.press('Backspace');
            await page.waitForFunction(()=>db.thesis.length===2&&!dirty&&!saving);
            assert.equal(await page.evaluate(()=>document.activeElement.classList.contains('richText')),true);
            await page.keyboard.press('Control+z');
            await page.waitForFunction(()=>db.thesis.length===3);
            await page.keyboard.press('Control+y');
            await page.waitForFunction(()=>db.thesis.length===2);
            assert.equal(await page.evaluate(()=>db.thesis[0].body.trim()),original);
            const area=page.locator('.activepane .part-text .richText').first();
            await area.click();await page.keyboard.press('Control+Home');
            await page.keyboard.type('## ');
            assert.equal(await page.evaluate(()=>db.thesis.length),3);
            assert.equal(await page.evaluate(()=>db.thesis[1].body.trim()),original);
            await page.keyboard.insertText('第二节');
            await page.keyboard.press('Enter');
            await page.keyboard.insertText('前文');
            await page.keyboard.press('Enter');
            await page.keyboard.insertText('### 小标题');
            await page.keyboard.press('Enter');
            await page.waitForFunction(()=>db.thesis[2]?.title==='小标题'&&!dirty&&!saving);
            assert.equal(await page.evaluate(()=>db.thesis[1].body.trim()),'前文');
            assert.equal(await page.evaluate(()=>db.thesis[2].body.trim()),original);
            assert.equal(await page.evaluate(()=>document.activeElement.classList.contains('richText')),true);
            await page.evaluate(()=>select(DOCUMENT_ROOT));
            await page.locator('#newNode').click();
            await page.locator('.activepane .editableHeading .editableTitle').last().click();
            await page.keyboard.insertText('末章');
            await page.waitForFunction(()=>db.thesis.at(-1).title==='末章');
            const pane=page.locator('.pane.activepane');
            await pane.hover();
            await page.mouse.wheel(0,100000);
            await page.waitForFunction(()=>document.activeElement.getBoundingClientRect().bottom<=innerHeight/2);
            await page.keyboard.press('Enter');
            await page.keyboard.insertText('末章正文');
            await page.waitForFunction(()=>db.thesis.at(-1).body.trim()==='末章正文'&&!dirty&&!saving);
            assert.equal(await page.evaluate(()=>document.activeElement.classList.contains('richText')),true);
            for(const [level,chapter] of [[2],[3],[4],[5],[6],[6,true],[1,true]]){
                if(chapter){
                    await page.evaluate(()=>select(db.thesis.at(-1).id));
                    await page.locator('.activepane .part-text .richText').first().click();
                    await page.keyboard.press('End')
                }
                await page.keyboard.press('Enter');
                await page.keyboard.type('#'.repeat(level));
                const y=await page.evaluate(()=>{
                    const r=getSelection().getRangeAt(0).getBoundingClientRect();
                    return r.top+r.height/2
                });
                await page.keyboard.press('Space');
                const result=await page.evaluate(async()=>{
                    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
                    const input=document.activeElement,r=input.getBoundingClientRect();
                    return [input.classList.contains('editableTitle'),r.top+r.height/2,db.thesis.at(-1).level]
                });
                console.log('Heading position',level,y,result);
                assert.equal(result[0],true);
                assert.equal(result[2],level);
                assert(Math.abs(result[1]-y)<3);
                for(const expected of ['editableTitle','richText']){
                    await page.keyboard.press('Backspace');
                    const position=await page.evaluate(async()=>{
                        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
                        const area=document.activeElement,r=(area.querySelector('p')||area).getBoundingClientRect();
                        return [area.classList[0],r.top+r.height/2]
                    });
                    console.log('Backspace position',level,result[1],position);
                    assert.equal(position[0],expected);
                    assert(Math.abs(position[1]-result[1])<3)
                }
                await page.keyboard.type('#'.repeat(level)+' ');
                await page.keyboard.insertText('标题'+level);
                await page.keyboard.press('Enter');
                await page.keyboard.insertText('正文');
            }
            assert.deepEqual(errors,[]);return
        }
        if(process.argv.includes('--series')){
            const row=page.locator('.treeNavRow[data-node-id="demo-start"]');
            await row.click();
            assert.match(await row.innerText(),/A/);
            assert.equal(await page.locator('.pane.activepane .headingNumber').first().innerText(),'A');
            const result=await page.evaluate(()=>{
                const thesis=['one','two','app','skip','second','lower','restart'].map(id=>({id,body:'',numbered:id!=='skip'}));
                const sample=documentIndex({thesis,blocks:[],chapterSeries:{app:'appendix',second:'appendix',lower:'alph',restart:'arabic'}});
                return [[...sample.numbers.values()],numbers.get('demo-method'),...['demo-eq','demo-fig','demo-table'].map(id=>targets.get(id).number)];
            });
            assert.deepEqual(result,[['1','2','A','','B','a','1'],'A.1','A.1','A.1','A.1']);
            await page.locator('.treeNavRow[data-node-id="demo-method"]').click();
            assert.match(await page.locator('.pane.activepane').innerText(),/A\.1/);
            const menu=page.locator('#menu'),items=menu.getByRole('menuitemcheckbox');
            const openMenu=async (id,checked)=>{
                await page.locator('.treeNavRow[data-node-id="'+id+'"]').click({button:'right'});
                await items.first().waitFor();
                assert.deepEqual(await items.evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-checked'))),
                    [0,1,2].map(i=>String(i===checked)));
            };
            const moved=await page.evaluate(()=>{
                const first={id:'first',body:''},next={id:'next',body:''},start={id:'start',body:'',restart:'Alph:3'};
                const sample=documentIndex({thesis:[first,start,next],blocks:[]});
                const reordered=documentIndex({thesis:[start,first,next],blocks:[]});
                return [[...sample.numbers.values()],[...sample.starts.keys()],[...reordered.numbers.values()]];
            });
            assert.deepEqual(moved,[['1','C','D'],['start'],['C','D','E']]);
            await openMenu('demo-start',1);
            await items.nth(0).click();
            await page.waitForFunction(()=>numbers.get('demo-start')==='1');
            await openMenu('demo-start',0);
            await items.nth(2).click();
            await openMenu('demo-start',2);
            await items.nth(1).click();
            const form=page.locator('.numberingForm');
            await form.locator('select').selectOption('Alph');
            await form.locator('input').fill('3');
            assert.match(await form.locator('.numberingPreview').innerText(),/C\.1/);
            await form.getByText('应用').click();
            await page.waitForFunction(()=>numbers.get('demo-method')==='C.1');
            await page.keyboard.press('Control+z');
            await page.waitForFunction(()=>!numbers.get('demo-start'));
            await page.keyboard.press('Control+y');
            await page.waitForFunction(()=>numbers.get('demo-method')==='C.1');
            await openMenu('demo-method',0);
            await items.nth(1).click();
            await form.locator('select').selectOption('Roman');
            await form.locator('input').fill('4');
            await form.getByText('应用').click();
            await page.waitForFunction(()=>numbers.get('demo-method')==='C.IV'&&!dirty&&!saving);
            await page.reload();
            await page.waitForFunction(()=>readingReady&&numbers.get('demo-method')==='C.IV');
            await openMenu('demo-start',1);
            await items.nth(1).click();
            assert.equal(await form.locator('input').inputValue(),'3');
            await form.getByText('取消').click();
            assert.deepEqual(errors,[]);
            return;
        }
        if(process.argv.includes('--copy-context')){
            const before=await page.evaluate(()=>JSON.stringify([db.thesis,db.blocks]));
            const copied=()=>page.evaluate(()=>localClipboard);
            const verify=async(...texts)=>{const raw=await copied();assert(raw.startsWith('```\n')&&raw.endsWith('\n```'));const value=raw.slice(4,-4);for(const text of texts)assert(value.includes(text),`Missing ${text} in ${value}`);return value};
            await page.locator('.treeNavRow[data-node-id="demo-start"]').click();
            await page.keyboard.press('Control+Alt+c');
            const chapter=await verify('## 目录概览','[[ref:demo-start]]','目标章节');
            assert(chapter.startsWith(await page.evaluate(()=>db.thesis[0].body)));
            assert(!chapter.includes('# PaperEditer 上下文'));
            const prose=page.locator('.pane.activepane .visualDocument .part-text .richText').first();
            await prose.click();await prose.evaluate(e=>{const r=document.createRange();r.selectNodeContents(e);getSelection().removeAllRanges();getSelection().addRange(r)});
            await page.keyboard.press('Control+Alt+c');
            const id=await page.evaluate(()=>db.paragraphs['demo-start'][0].id);
            const selected=await verify('## 目录概览','[[ref:demo-start]]',id);
            assert(selected.indexOf('文档：')>0&&!selected.startsWith('# PaperEditer'));
            await prose.evaluate(e=>{const t=document.createTreeWalker(e,NodeFilter.SHOW_TEXT).nextNode();getSelection().setBaseAndExtent(t,0,t,2)});
            const snippet=await page.evaluate(()=>getSelection().toString());
            await page.keyboard.press('Control+Alt+c');
            assert((await verify(id,'目标所在段落或对象')).startsWith(snippet+'\n\n文档：'));
            const eq=page.locator('.pane.activepane .visualCard[data-object="demo-eq"]');
            await eq.click({button:'right'});await page.locator('#menu').getByRole('button',{name:'复制上下文',exact:true}).click();
            await verify('[[eqref:demo-eq]]','demo-object','这是公式对象上的批注');
            await page.evaluate(()=>{const chip=document.querySelector('[data-note-id="demo-object"]');chip?.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))});
            await page.locator('#menu').getByRole('button',{name:'复制上下文',exact:true}).click();
            assert((await verify('批注 ID：demo-object','## 批注绑定内容及前后文','[[eqref:demo-eq]]')).startsWith('这是公式对象上的批注'));
            const sample=await page.evaluate(()=>{
                const doc=structuredClone(db);
                doc.thesis=[
                    {id:'a',title:'引言',body:''},{id:'b',parent:'a',title:'背景',body:''},
                    {id:'c',title:'方法',body:''},{id:'d',parent:'c',title:'参数',body:'重复段落\n\n中间内容\n\n重复段落\n\n末段'}
                ];
                doc.blocks=[];doc.paragraphs={d:['p1','p2','p3','p4'].map(id=>({id}))};
                const args={doc,owner:'d',part:'重复段落',anchors:[{index:2}],version:'旧稿'};
                return [contextClipboard(args),contextClipboard({...args,selection:'重复段落\n\n末段',anchors:[{index:2},{index:3}]})];
            });
            const nested=await page.evaluate(()=>contextClipboard({owner:'demo-start',selection:'```tex\nx\n```'}));
            assert(nested.startsWith('````\n```tex\nx\n```\n')&&nested.endsWith('\n````'));
            assert(sample[0].startsWith('```\n重复段落\n\n文档：'));
            assert(sample[0].includes('段落 ID：p3')&&sample[0].includes('历史版本：旧稿（只读）'));
            assert(sample[0].includes('中间内容')&&sample[0].includes('末段')&&!sample[0].includes('背景'));
            assert(sample[1].includes('段落 ID：p3、p4')&&sample[1].split('末段').length===2);
            assert.equal(await page.evaluate(()=>JSON.stringify([db.thesis,db.blocks])),before);
            assert.deepEqual(errors,[]);console.log('PASS: context clipboard, shortcut, object and annotation menus');return;
        }
        if(process.argv.includes('--nonblocking-image')){
            const bytes=fs.readFileSync(process.argv[process.argv.indexOf('--nonblocking-image')+1]).toString('base64');
            await page.evaluate(()=>{select(db.thesis[0].id)});
            const editor=page.locator('.pane.activepane .visualDocument .part-text .richText').first();
            await editor.waitFor();
            let release,started;
            const gate=new Promise(resolve=>release=resolve),request=new Promise(resolve=>started=resolve);
            await page.route('**/api/upload',async route=>{
                started(route.request().headers()['x-paperediter-asset']);
                await gate;await route.continue()
            });
            const paste=()=>editor.evaluate((e,b64)=>{
                window.testUploadEditor=e;e.focus();const range=document.createRange();range.selectNodeContents(e);range.collapse(false);getSelection().removeAllRanges();getSelection().addRange(range);
                const d=new DataTransfer();d.items.add(new File([Uint8Array.from(atob(b64),x=>x.charCodeAt(0))],'pending.png',{type:'image/png'}));
                e.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}))
            },bytes);
            await paste();const name=await request;
            assert.match(name,/^upload-[0-9a-f]{32}\.png$/);
            const selector='img[src*="/assets/'+name+'"]';
            await page.locator(selector).first().waitFor();
            assert(await editor.evaluate(e=>e===testUploadEditor),'Image insertion rebuilt the existing prose DOM');
            await page.evaluate(sel=>{window.testUploadImg=document.querySelector(sel)},selector);
            assert(await page.evaluate(()=>flushDocument()),'An outstanding upload blocked document save');
            const state=await page.request.get(new URL('/api/state?doc='+process.argv[3],url).href);
            assert((await state.json()).thesis.some(n=>n.body.includes('/assets/'+name)));
            assert.equal((await page.request.get(new URL('/assets/'+name+'?doc='+process.argv[3],url).href)).status(),404);
            await editor.click();await page.keyboard.press('End');await page.keyboard.insertText(' Editing during upload.');
            assert(await page.evaluate(()=>flushDocument()),'An outstanding upload blocked further edits');
            const response=page.waitForResponse(r=>r.url().endsWith('/api/upload')&&r.request().method()==='POST');
            release();assert.equal((await response).status(),200);
            await page.waitForFunction(sel=>{const img=document.querySelector(sel);return img?.complete&&img.naturalWidth>0},selector);
            assert(await page.evaluate(sel=>document.querySelector(sel)===testUploadImg,selector),'Upload completion rebuilt the image');
            assert(await editor.evaluate(e=>e===testUploadEditor),'Upload completion rebuilt surrounding prose');
            await page.unroute('**/api/upload');
            // Force upload before save, then process the new revision.
            await context.grantPermissions(['clipboard-read','clipboard-write']);
            await page.locator(selector).first().dblclick();
            const preview=page.locator('#dialog .imagefull');
            await preview.waitFor();
            const base=await preview.boundingBox(),px=base.x+base.width*.7,py=base.y+base.height/2;
            const cx=base.x+base.width/2;
            const dragPreview=async(fromX,fromY,toX,toY)=>{
                await page.mouse.move(fromX,fromY);await page.mouse.down();
                await page.mouse.move(toX,toY);await page.mouse.up()
            };
            await dragPreview(cx,py,base.x,base.y);
            const corner=await preview.boundingBox();
            assert(Math.abs(corner.x+corner.width-cx)<2&&Math.abs(corner.y+corner.height-py)<2);
            await dragPreview(cx-10,py-10,cx-10+base.width/2,py-10+base.height/2);
            await page.mouse.move(px,py);
            await page.mouse.wheel(0,-240);
            await page.waitForFunction(w=>document.querySelector('.imagefull').getBoundingClientRect().width>w,base.width);
            const enlarged=await preview.boundingBox();
            assert(Math.abs(enlarged.x+enlarged.width*.7-px)<2);
            const outside=base.x+base.width+5;
            await page.mouse.move(outside,py);
            assert(await preview.evaluate((img,[x,y])=>document.elementFromPoint(x,y)===img,[outside,py]));
            await page.mouse.down();await page.mouse.move(outside-10,py);await page.mouse.up();
            const moved=await preview.boundingBox();
            assert(moved.x<enlarged.x);
            await dragPreview(cx,py,cx-100,py-100);
            const shifted=await preview.boundingBox();
            assert(Math.abs(shifted.x-moved.x+100)<2&&Math.abs(shifted.y-moved.y+100)<2);
            await page.mouse.wheel(0,600);
            await page.waitForFunction(w=>document.querySelector('.imagefull').getBoundingClientRect().width<w,base.width);
            await page.mouse.wheel(0,1800);
            await page.waitForFunction(w=>Math.abs(document.querySelector('.imagefull').getBoundingClientRect().width-w*.1)<1,base.width);
            const small=await preview.boundingBox();
            assert(Math.abs(small.x+small.width/2-base.x-base.width/2)<1);
            assert(Math.abs(small.y+small.height/2-py)<1);
            await dragPreview(cx,py,cx,page.viewportSize().height-1);
            const low=await preview.boundingBox(),bar=await page.locator('.imagePreviewActions').boundingBox();
            assert(low.y>py&&low.y+Math.min(30,low.height)<=bar.y+1);
            await dragPreview(cx,low.y+5,cx,py-small.height/2+5);
            await page.mouse.move(outside,py);
            await page.mouse.wheel(0,-2400);
            await page.waitForFunction(w=>document.querySelector('.imagefull').getBoundingClientRect().width>w,base.width);
            await dragPreview(cx,py,cx,py+100);
            assert(await page.locator('.imagePreviewActions').evaluate(bar=>{
                const area=document.querySelector('.imagePreviewViewport').getBoundingClientRect();
                const bounds=bar.getBoundingClientRect();
                return area.bottom===innerHeight&&bounds.bottom<=area.bottom&&
                    document.querySelector('.imagefull').getBoundingClientRect().bottom>bounds.top&&[...bar.querySelectorAll('button')].every(button=>{
                    const r=button.getBoundingClientRect();
                    return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===button
                })
            }));
            await page.keyboard.press('Control+c');
            await page.waitForFunction(()=>document.querySelector('.imagePreviewStatus')?.textContent==='图像已复制');
            assert.deepEqual(await page.evaluate(async()=> (await navigator.clipboard.read())[0].types),['image/png']);
            await page.keyboard.press('Escape');
            await editor.click();await page.keyboard.press('End');
            await page.waitForFunction(()=>!syncBusy&&!saving&&!dirty);
            await page.evaluate(()=>{syncBusy=true});
            const copied=page.waitForResponse(r=>r.url().endsWith('/api/upload'));
            await page.keyboard.press('Control+v');
            const uploaded=await copied;assert.equal(uploaded.status(),200);
            const asset=(await uploaded.json()).url;
            await page.evaluate(async()=>{syncBusy=false;await syncNow(true)});
            await page.waitForFunction(()=>!dirty&&!saving);
            assert(await page.evaluate(src=>!lostDraft&&db.thesis[0].body.includes(src),asset));
            let finishRotation;
            const rotationGate=new Promise(resolve=>finishRotation=resolve);
            await page.route('**/api/upload',async route=>{await rotationGate;await route.continue()},{times:1});
            await page.locator(selector).first().dblclick();
            await page.getByRole('button',{name:'向右旋转 90°'}).click();
            const rotation=page.waitForResponse(r=>r.url().endsWith('/api/upload'));
            await page.getByRole('button',{name:'应用到正文'}).click();
            await page.locator('#dialog').waitFor({state:'hidden'});
            await editor.click();await page.keyboard.press('End');await page.keyboard.insertText(' Editing during rotation.');
            const beforeRotation=await page.evaluate(()=>db.thesis[0].body);
            assert(beforeRotation.includes('Editing during rotation.'));
            finishRotation();
            const rotated=(await (await rotation).json()).url;
            await page.waitForFunction(src=>db.thesis[0].body.includes(src),rotated);
            assert.equal(await page.evaluate(()=>db.thesis[0].body),beforeRotation.replace('/assets/'+name,rotated));
            assert(await page.evaluate(()=>flushDocument()));
            let failed;
            const failure=new Promise(resolve=>failed=resolve);
            await page.route('**/api/upload',async route=>{failed(route.request().headers()['x-paperediter-asset']);await route.fulfill({status:500,json:{error:'Deliberate upload failure'}})});
            await paste();const missing=await failure;
            assert(await page.evaluate(()=>flushDocument()),'Failed upload prevented document save');
            await page.reload();await page.waitForFunction(()=>typeof db!=='undefined'&&db&&readingReady);
            await page.evaluate(()=>select(db.thesis[0].id));
            await page.waitForFunction(name=>db.thesis.some(n=>n.body.includes('/assets/'+name)),missing);
            await page.waitForFunction(src=>[...document.images].some(i=>i.src.includes(src)&&i.naturalWidth===90&&i.naturalHeight===240),rotated);
            assert.equal((await page.request.get(new URL('/assets/'+name+'?doc='+process.argv[3],url).href)).status(),200);
            const broken=page.locator('img[src*="/assets/'+missing+'"]');await broken.first().waitFor();
            await page.waitForFunction(name=>{const img=document.querySelector('img[src*="/assets/'+name+'"]');return img?.complete&&img.naturalWidth===0},missing);
            assert.deepEqual(errors,[]);console.log('PASS: immediate image reference, independent saving/editing, in-place image refresh and missing resource after reload');return;
        }
        if(process.argv.includes('--cover-fields')){
            await page.evaluate(()=>{select(DOCUMENT_ROOT)});
            const field=page.locator('.pane.activepane .coverFieldInput[data-cover-key="en/title"]');
            await field.click();
            assert.equal(await field.inputValue(),'Original & test');
            await field.fill('Updated English title');
            await page.evaluate(()=>endTypingUndo());
            await page.evaluate(()=>undo(false));
            assert.equal(await field.inputValue(),'Original & test');
            await page.evaluate(()=>undo(true));
            assert.equal(await field.inputValue(),'Updated English title');
            await page.locator('.pane.activepane .coverProperties summary').click();
            const author=page.locator('.pane.activepane .coverFieldInput[data-cover-key="zh/author"]');
            await author.click();await author.fill('Updated author');
            const date=page.locator('.pane.activepane .coverFieldInput[data-cover-key="date"]');
            await date.click();await date.fill('2027-03');await date.press('Enter');
            await page.waitForFunction(()=>db.cover?.date==='2027-03');
            assert(await page.evaluate(()=>flushDocument()));
            await page.reload();await page.waitForFunction(()=>db?.cover?.['en/title']==='Updated English title'&&readingReady);
            await page.evaluate(()=>{select(DOCUMENT_ROOT)});
            assert.equal(await field.inputValue(),'Updated English title');
            assert(await field.evaluate(e=>e.readOnly));
            assert.equal(await page.evaluate(()=>db.cover['zh/author']),'Updated author');
            assert.equal(await page.evaluate(()=>db.cover.date),'2027-03');
            assert.deepEqual(errors,[]);console.log('PASS: cover editing, undo/redo, date, reload and inactive field state');return;
        }
        if(process.argv.includes('--document-note')){
            const finishNote=()=>page.evaluate(()=>closeWorkbenchDialog());
            const create=async text=>{
                await page.locator('#menu').getByRole('button',{name:'新建批注',exact:true}).click();
                const editor=page.locator('#dialog .richText').first();
                await editor.click();
                await editor.evaluate((e,text)=>{
                    const data=new DataTransfer();data.setData('text/plain',text);
                    e.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
                },text);
                await finishNote();
                await page.locator('#dialog').waitFor({state:'hidden'});
                assert(await page.evaluate(()=>flushDocument()));
                const note=await page.evaluate(()=>db.blocks.at(-1));
                assert.equal(note.body,text.replace(/\r\n?/g,'\n')+'\n');
                return note;
            };
            await page.locator('.documentRoot').click();
            await page.locator('.fullDocumentPage .visualDocument').first().waitFor();
            await page.locator('.fullDocumentPage').click({button:'right',position:{x:10,y:60}});
            const free=await create('Root note $x$\r\nLine two\rLine three');
            assert.equal(free.freePlacements[0].pageId,'@document');
            const marker=page.locator('.freeNoteMarker[data-note-id="'+free.id+'"]');
            await marker.click({button:'right'});
            await page.locator('#menu').getByRole('button',{name:'删除批注',exact:true}).click();
            assert(await page.evaluate(()=>flushDocument()));
            await page.locator('#blockTab').click();
            await page.locator('#search').fill('unrelated-filter');
            await page.locator('.trashButton').click();
            await page.locator('.trashRow').filter({hasText:'Root note'}).getByRole('button',{name:'恢复',exact:true}).click();
            assert.equal(await page.locator('#search').inputValue(),'');
            assert.equal(await page.locator('.annotationNavRow[data-node-id="'+free.id+'"]').count(),1);
            await page.locator('#closeDialog').click();
            assert(await page.locator('.annotationRow[data-note-id="'+free.id+'"]').isVisible());
            await page.getByRole('button',{name:'定位批注 · 全文',exact:true}).click();
            await page.waitForFunction(id=>dialog.open&&dialog._noteId===id&&panes[active].id===DOCUMENT_ROOT,free.id);
            await finishNote();
            const prose=page.locator('.fullDocumentPage .part-text .richText').first();
            await prose.evaluate(area=>{
                const node=document.createTreeWalker(area,NodeFilter.SHOW_TEXT).nextNode();
                getSelection().setBaseAndExtent(node,0,node,3);
                const r=getSelection().getRangeAt(0).getBoundingClientRect();
                const e=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:r.left+1,clientY:r.top+2});
                e.useCurrentSelection=true;area.dispatchEvent(e);
            });
            const bound=await create('Bound note [[ref:demo-start]]\r\nNext line');
            assert.equal(bound.annotation.owner,'demo-start');
            const state=await page.evaluate(()=>api('/api/state'));
            assert.deepEqual(state.blocks.find(n=>n.id===free.id).freePlacements,free.freePlacements);
            assert.equal(state.blocks.find(n=>n.id===bound.id).body,bound.body);
            assert(await page.evaluate(id=>{
                const listed=scope=>historyPageNotes(db,historyPageNodes(db,scope),scope).some(n=>n.id===id);
                return listed(DOCUMENT_ROOT)&&!listed('demo-start')&&reviewNoteOwner(db,find(id))===DOCUMENT_ROOT;
            },free.id));
            assert.deepEqual(errors,[]);
            console.log('PASS: whole-document note, trash, restore, jump, bound note and multiline paste');
            return;
        }
        if(process.argv.includes('--clear-trash')){
            await page.evaluate(()=>{
                const owner=db.thesis[0];
                for(const id of ['trash-a','trash-b','keep-note'])db.blocks.push({id,parent:null,order:db.blocks.length,level:1,number:'',file:'blocks/'+id+'.md',source:'',body:'Note '+id,...(id==='keep-note'?{}:{deletedAt:'2026-12-11T00:00:00Z'})});
                owner.body+='\n\n[[embed:trash-a]]First[[endembed:trash-a]] [[embed:trash-b]]second [[embed:keep-note]]word.';
                change(true);setView('blocks');showTrash();
            });
            await page.locator('.trashRow').filter({hasText:'Note trash-a'}).getByRole('button',{name:'恢复',exact:true}).click();
            assert.equal(await page.locator('.annotationRow[data-note-id="trash-a"]').count(),1);
            assert.equal(await page.locator('.trashRow').count(),1);
            await page.evaluate(()=>undo(false));
            assert.equal(await page.locator('.trashRow').count(),2);
            page.once('dialog',d=>d.accept());
            await page.getByRole('button',{name:'清空回收站',exact:true}).click();
            await page.waitForFunction(()=>db.blocks.every(n=>!['trash-a','trash-b'].includes(n.id)));
            assert(await page.evaluate(()=>db.thesis[0].body.includes('First second [[embed:keep-note]]word.')&&!db.thesis[0].body.includes('trash-a')&&!db.thesis[0].body.includes('trash-b')&&db.blocks.some(n=>n.id==='keep-note')));
            await page.evaluate(()=>{closeWorkbenchDialog();undo(false)});
            assert(await page.evaluate(()=>db.blocks.some(n=>n.id==='trash-a'&&n.deletedAt)&&db.blocks.some(n=>n.id==='trash-b'&&n.deletedAt)&&db.thesis[0].body.includes('[[endembed:trash-a]]')));
            await page.evaluate(()=>undo(true));
            assert(await page.evaluate(()=>!db.blocks.some(n=>['trash-a','trash-b'].includes(n.id))));
            assert(await page.evaluate(()=>flushDocument()));
            assert.deepEqual(errors,[]);console.log('PASS: clear trash, preserve active note and text, undo and redo');return;
        }
        if(responsive){
            await page.evaluate(()=>{
                const host=document.createElement('div');
                host.className='visualCard';
                host.id='table-test';
                host.style.cssText='position:fixed;top:0;left:0;z-index:99999;background:white;border:0';
                document.body.append(host);
                const m=newTableData(2,7);
                m.cells[0].text='A1 长度/μm';
                m.cells[7].text='Test Case III';
                m.cells[1].text='甲\n乙';
                m.cells[2].text='甲\n\n乙';
                m.cells[3].text='\n甲\n';
                m.cells[4].text='甲<br>乙';
                m.cells[5].text='甲\n$x$';
                host._example={body:tableSource('示例',m)};
                editAcademicTable(host._example,host,host,host,false,()=>{},()=>{});
            });
            const example=page.locator('#table-test');
            assert.deepEqual(await example.evaluate(host=>{
                const cells=[...host.querySelectorAll('th .richText')].slice(1,6);
                return cells.map(e=>[richMarkdown(e),e.children.length])
            }),[['甲\n乙',2],['甲\n\n乙',3],['\n甲\n',3],['甲<br>乙',2],['甲\n$x$',2]]);
            await example.locator('th .richText').nth(1).evaluate(e=>{
                focusEditorControl(e);
                getSelection().collapse(e.firstChild.firstChild,1)
            });
            await page.keyboard.press('Enter');
            await page.keyboard.press('Shift+Enter');
            await page.keyboard.type('B');
            assert.deepEqual(await example.evaluate(host=>{
                const raw=tableData(host._example.body).cells[1].text;
                const preview=el('div');
                renderAcademicTable(host._example.body,preview,markdown);
                const lines=[...preview.querySelectorAll('th')[1].children].map(p=>p.textContent);
                return [raw,lines]
            }),['甲\n\nB\n乙',['甲','','B','乙']]);
            for(const width of [824,644,380]){
                const metrics=await page.locator('#table-test').evaluate((host,w)=>{
                    host.style.width=w+'px';
                    const table=host.querySelector('table'),cell=table.querySelector('th'),area=cell.querySelector('.richText');
                    const font=parseFloat(getComputedStyle(area).fontSize);
                    const inner=cell.clientWidth-2*parseFloat(getComputedStyle(cell).paddingLeft);
                    return {font,inner,lines:Math.round(area.offsetHeight/parseFloat(getComputedStyle(area).lineHeight)),width:table.offsetWidth}
                },width);
                console.log('TABLE',metrics);
                assert(Math.abs(metrics.inner/metrics.font-51/10.54)<.1);
                assert.equal(metrics.lines,2);
                assert(Math.abs(metrics.font-metrics.width*10.54/441)<.02);
                if(width===380)assert.equal(metrics.width,504);
            }
            await page.locator('#table-test').evaluate(host=>host.remove());
            const visiblePanes=()=>page.locator('#panes>.pane:visible').count();
            const drawer=page.locator('#drawer');
            const fitHeader=()=>page.evaluate(()=>{const header=document.querySelector('header'),r=header.getBoundingClientRect(),overflow=[...header.children].filter(e=>e.getClientRects().length&&e.id!=='headerMorePanel'&&e.getBoundingClientRect().right>r.right+1).map(e=>[e.id,e.getBoundingClientRect().right,r.right]);if(overflow.length)throw new Error('Header overflow '+JSON.stringify(overflow));return true});
            assert.equal(await visiblePanes(),1);
            assert.equal(await drawer.getAttribute('aria-expanded'),'false');
            assert.equal(await page.locator('#sidebar').evaluate(e=>e.inert),true);
            assert.equal(await fitHeader(),true);
            await drawer.tap();
            assert.equal(await drawer.getAttribute('aria-expanded'),'true');
            await page.locator('#overlay').tap({position:{x:650,y:200}});
            assert.equal(await drawer.getAttribute('aria-expanded'),'false');
            await page.locator('#headerMore').tap();
            await page.locator('#dual').tap();
            assert.equal(await visiblePanes(),1);
            await page.locator('.pane.activepane .paneSwitch').tap();
            await page.evaluate(()=>{window.tabletPanes=[...paneBox.children];window.tabletModels=[...panes];window.tabletActive=active});
            await page.setViewportSize({width:1180,height:820});
            await page.waitForFunction(()=>splitDesktop.matches&&drawer.getAttribute('aria-expanded')==='true'&&document.querySelectorAll('#panes>.pane').length===2&&[...paneBox.children].every(p=>p.clientWidth>0));
            assert.equal(await visiblePanes(),2);
            assert.equal(await drawer.getAttribute('aria-expanded'),'true');
            assert.equal(await fitHeader(),true);
            const sidebarWidth=await page.locator('#sidebar').evaluate(e=>e.clientWidth);
            assert(sidebarWidth>0);
            const before=await page.locator('#panes').evaluate(e=>e.clientWidth);
            await drawer.tap();
            assert.equal(await page.locator('#sidebar').evaluate(e=>e.clientWidth),0);
            assert.equal(await page.locator('#navSplitHandle').isVisible(),false);
            assert.equal(await page.locator('#paneSplitHandle').isVisible(),true);
            assert(await page.locator('#panes').evaluate(e=>e.clientWidth)>before);
            await drawer.tap();
            assert.equal(await page.locator('#sidebar').evaluate(e=>e.clientWidth),sidebarWidth);
            await page.evaluate(()=>{const area=paneBox.children[active].querySelector('.richText');const text=document.createTreeWalker(area,NodeFilter.SHOW_TEXT).nextNode();const r=document.createRange();r.setStart(text,0);r.setEnd(text,Math.min(3,text.length));getSelection().removeAllRanges();getSelection().addRange(r);window.tabletSelection=getSelection().toString()});
            await page.setViewportSize({width:820,height:1180});
            await page.waitForFunction(()=>!splitDesktop.matches&&drawer.getAttribute('aria-expanded')==='false'&&[...paneBox.children].filter(p=>p.clientWidth>0).length===1);
            assert.equal(await page.evaluate(()=>getSelection().toString()),await page.evaluate(()=>window.tabletSelection));
            assert.equal(await drawer.getAttribute('aria-expanded'),'false');
            await page.setViewportSize({width:1180,height:820});
            await page.waitForFunction(()=>splitDesktop.matches&&[...paneBox.children].every(p=>p.clientWidth>0));
            assert(await page.evaluate(()=>tabletPanes.every((p,i)=>p===paneBox.children[i])&&tabletModels.every((p,i)=>p===panes[i])&&tabletActive===active));
            await page.setViewportSize({width:1280,height:900});
            await page.waitForFunction(()=>!compactHeaderQuery.matches&&document.querySelector('#headerMore').hidden);
            assert.equal(await fitHeader(),true);
            await page.setViewportSize({width:390,height:844});
            await page.waitForFunction(()=>!splitDesktop.matches&&compactHeaderQuery.matches);
            assert.equal(await visiblePanes(),1);
            assert.equal(await fitHeader(),true);
            assert.equal(await page.locator('#floatingTools').isVisible(),true);
            assert.deepEqual(errors,[]);
            console.log('PASS: tablet portrait/landscape, sidebar toggle, dual panes, selection and DOM identity, desktop/phone header and touch dock');
            return;
        }
        if(process.argv.includes('--symbols')){
            await page.evaluate(()=>{select(db.thesis[0].id)});
            const rows=page.locator('.pane .richText .symbolRow');
            await rows.nth(1).waitFor();
            const alignment=await rows.evaluateAll(rs=>rs.map(p=>{
                const math=p.querySelector('.symbolLabel'),text=math.nextSibling,range=document.createRange();
                range.setStart(text,1);range.setEnd(text,2);
                return {label:math.getBoundingClientRect().left,meaning:range.getBoundingClientRect().left,expected:p.getBoundingClientRect().left+p.clientWidth*.25};
            }));
            assert(Math.abs(alignment[0].meaning-alignment[1].meaning)<1,JSON.stringify(alignment));
            assert(Math.abs(alignment[0].meaning-alignment[0].expected)<3,JSON.stringify(alignment));
            await page.waitForFunction(()=>[...document.querySelectorAll('.symbolRow math-field')].every(f=>f.shadowRoot?.querySelector('[part="content"]')));
            const checkFormulaIndent=()=>page.evaluate(()=>[...document.querySelectorAll('.symbolRow math-field')].map(f=>({tex:f.dataset.tex,indent:getComputedStyle(f).textIndent,contentIndent:getComputedStyle(f.shadowRoot.querySelector('[part="content"]')).textIndent})));
            const assertNoIndent=items=>{assert.equal(items.length,3);for(const item of items){assert.equal(item.indent,'0px',JSON.stringify(item));assert.equal(item.contentIndent,'0px',JSON.stringify(item))}};
            assertNoIndent(await checkFormulaIndent());
            await page.evaluate(()=>{
                const row=document.querySelector('.pane .richText .symbolRow');
                const host=row.closest('.richText');
                row.querySelector('.symbolLabel').nextSibling.data='\u2003Area revised.';
                host.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}));
            });
            await page.waitForFunction(()=>db.thesis[0].body.includes('$A$\u2003Area revised.')&&!dirty&&!saving,{},{timeout:30000});
            assert.equal(await rows.count(),2);
            assertNoIndent(await checkFormulaIndent());
            await page.evaluate(()=>{
                const row=document.querySelector('.pane .richText .symbolRow');
                row.scrollIntoView({block:'end'});
                const text=row.querySelector('.symbolLabel').nextSibling,r=document.createRange();
                r.setStart(text,1);r.setEnd(text,5);
                const s=getSelection();s.removeAllRanges();s.addRange(r);
                const b=r.getBoundingClientRect();
                newAnnotation(annotationBinding({target:row,clientX:b.left,clientY:b.top,useCurrentSelection:true},row.closest('.pane')),{target:row,clientX:b.left,clientY:b.top});
            });
            const note=page.locator('#dialog .richText');
            await note.waitFor();
            await page.waitForFunction(()=>document.activeElement===document.querySelector('#dialog .richText'));
            assert.equal(await note.getAttribute('inputmode'),'none','keyboard is initially suppressed');
            assert.equal(await note.getAttribute('virtualkeyboardpolicy'),null,'native prose must not use manual VK policy');
            await page.locator('#systemKeyboardToggle').tap();
            assert(await note.evaluate(e=>e===document.activeElement));
            assert.equal(await note.getAttribute('inputmode'),'text');
            assert.equal(await note.getAttribute('virtualkeyboardpolicy'),null);
            // Emulate the visual viewport shrink without changing the layout
            // viewport, as Android does when its IME opens.
            await page.evaluate(()=>{
                const v=window.visualViewport;
                Object.defineProperty(v,'height',{configurable:true,get:()=>310});
                v.dispatchEvent(new Event('resize'));
            });
            await page.waitForFunction(()=>{const r=dialog.getBoundingClientRect();return r.top>=7&&r.bottom<=310&&document.querySelector('#dialog .richText').getBoundingClientRect().top<310});
            assert(await page.evaluate(()=>document.activeElement===document.querySelector('#dialog .richText')));

            const cdp=await context.newCDPSession(page);
            for(const text of ['z','zh','zhong']){
                await cdp.send('Input.imeSetComposition',{text,selectionStart:text.length,selectionEnd:text.length});
                assert.equal(await note.getAttribute('inputmode'),'text');
                assert(await page.evaluate(()=>document.activeElement===document.querySelector('#dialog .richText')&&editorComposing));
            }
            assert(await page.evaluate(()=>editorComposing&&document.activeElement===document.querySelector('#dialog .richText')));
            await cdp.send('Input.insertText',{text:'\u4e2d\u6587\u6279\u6ce8'});
            assert.match(await note.textContent(),/\u4e2d\u6587\u6279\u6ce8/);
            await page.evaluate(()=>{delete window.visualViewport.height;window.visualViewport.dispatchEvent(new Event('resize'))});
            await page.waitForFunction(()=>!mobileKeyboardRequested);
            assert.equal(await note.getAttribute('inputmode'),'none','system dismissal suppresses subsequent automatic opening');
            await page.locator('#systemKeyboardToggle').tap();
            assert.equal(await note.getAttribute('inputmode'),'text');
            assert.equal(await note.getAttribute('virtualkeyboardpolicy'),null);
            await cdp.send('Input.imeSetComposition',{text:'abc',selectionStart:3,selectionEnd:3});
            await cdp.send('Input.insertText',{text:'abc'});
            await cdp.send('Input.imeSetComposition',{text:'ceshi',selectionStart:5,selectionEnd:5});
            await cdp.send('Input.insertText',{text:'\u6d4b\u8bd5'});
            assert.match(await note.textContent(),/\u4e2d\u6587\u6279\u6ce8abc\u6d4b\u8bd5/);
            await page.evaluate(()=>{delete window.visualViewport.height;window.visualViewport.dispatchEvent(new Event('resize'));closeWorkbenchDialog()});
            await page.waitForFunction(()=>db.blocks.some(n=>n.body.includes('\u4e2d\u6587\u6279\u6ce8'))&&!dirty&&!saving);
            // The same note editor is used for ordinary prose and free notes.
            await page.evaluate(()=>{
                const row=[...document.querySelectorAll('.pane .richText p')].find(p=>!p.matches('.symbolRow')&&p.textContent.trim());
                row.scrollIntoView({block:'end'});
                const b=row.getBoundingClientRect();
                newAnnotation(null,{target:row,clientX:b.left+10,clientY:b.bottom});
            });
            await note.waitFor();
            await page.waitForFunction(()=>document.activeElement===document.querySelector('#dialog .richText'));
            await page.evaluate(()=>{
                showSystemKeyboard();
                const v=window.visualViewport;
                Object.defineProperty(v,'height',{configurable:true,get:()=>310});
                v.dispatchEvent(new Event('resize'));
            });
            await page.waitForFunction(()=>dialog.getBoundingClientRect().bottom<=310);
            await cdp.send('Input.imeSetComposition',{text:'ceshi',selectionStart:5,selectionEnd:5});
            await cdp.send('Input.insertText',{text:'\u6b63\u6587\u6279\u6ce8'});
            assert.match(await note.textContent(),/\u6b63\u6587\u6279\u6ce8/);
            await page.evaluate(()=>{delete window.visualViewport.height;window.visualViewport.dispatchEvent(new Event('resize'));closeWorkbenchDialog()});
            await page.waitForFunction(()=>db.blocks.some(n=>n.body.includes('\u6b63\u6587\u6279\u6ce8'))&&!dirty&&!saving);
            const historical=await page.evaluate(()=>{
                const host=document.createElement('div');document.body.append(host);historyMarkdown('$A$\u2003Area revised.\n\n$\\rho$\u2003Density $\\mathrm{kg}/\\mathrm{m}^3$.',host);
                const labels=[...host.querySelectorAll('.symbolLabel')].map(p=>p.dataset.tex);
                const indents=[...host.querySelectorAll('.historicalMath,.katex')].map(p=>getComputedStyle(p).textIndent);host.remove();
                return {labels,indents};
            });
            assert.deepEqual(historical.labels,['A','\\rho']);
            assert(historical.indents.length>=6&&historical.indents.every(n=>n==='0px'),JSON.stringify(historical));
            await page.reload();
            await page.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.[0]?.body?.includes(' revised.')&&db.blocks.some(n=>n.body.includes('\u4e2d\u6587\u6279\u6ce8'))&&readingReady);
            assert.deepEqual(errors,[]);
            console.log('PASS: symbol alignment, mobile note viewport, Chinese IME in symbol and prose notes, save and history');
            return;
        }
        if(process.argv.includes('--account-conflict')){
            await page.locator('#status').click();
            await page.locator('#refresh').click();
            await page.locator('#reviewOwnConflict:enabled').click();
            const allRows=page.locator('.conflictItem');
            // Non-body metadata also has a collapsed preview. Find the
            // actual prose conflict rather than assuming only one panel.
            const row=allRows.filter({has:page.locator('.renderedConflictBody').filter({hasText:'Shared change'})});
            await row.first().waitFor();
            assert.equal(await row.count(),1);
            assert.match(await row.locator('.renderedConflictBody').first().textContent(),/Shared change/);
            assert.match(await row.locator('.renderedConflictBody').last().textContent(),/Account change/);
            assert.equal(await row.locator('.renderedConflictBody .historicalMath').count(),2);
            assert(await row.locator('.renderedConflictBody .conflictOmitted').count()>=2);
            assert.equal(await row.locator('pre').count(),0);
            assert.equal(await allRows.locator('pre').count(),0);
            await row.getByRole('button',{name:'展开相同段落'}).click();
            assert.match(await row.locator('.renderedConflictBody').first().textContent(),/Unchanged paragraph 0/);
            await row.getByRole('button',{name:'仅显示差异'}).click();
            const resource=await page.evaluate(()=>{
                const common={name:'common.png',path:'figures/common.png'};
                const c={local:'raw left',remote:'raw right',rendered:{local:{entries:[common,{name:'shared.png',path:'figures/shared.png'}]},remote:{entries:[common,{name:'account.png',path:'figures/account.png'}]}}};
                const preview=renderedAccountConflict(c);
                return {text:preview.grid.textContent,raw:preview.controls.querySelector('pre')!==null};
            });
            assert.match(resource.text,/shared\.png/);assert.match(resource.text,/account\.png/);
            assert.doesNotMatch(resource.text,/common\.png|raw left|raw right/);assert.equal(resource.raw,false);
            const choices=page.locator('.conflictItem input[type=radio]');
            assert.equal(await choices.count(),2*await allRows.count());
            assert.equal(await page.locator('.conflictItem input:checked').count(),0);
            assert(await page.getByRole('button',{name:'预览合并',exact:true}).isDisabled());
            const left=row.getByRole('radio',{name:'保留正本',exact:true});
            const right=row.getByRole('radio',{name:'保留账户副本',exact:true});
            assert.equal(await left.locator('xpath=ancestor::div[contains(@class,"conflictDiffPanel")]').locator('.renderedConflictBody').count(),1);
            await left.check();
            assert(await left.isChecked());assert(!await right.isChecked());
            assert.match(await row.locator('.conflictVersionChosen .renderedConflictBody').textContent(),/Shared change/);
            for(let i=0;i<await allRows.count();i++)await allRows.nth(i).getByRole('radio',{name:'保留账户副本',exact:true}).check();
            assert(!await left.isChecked());assert(await right.isChecked());
            assert.match(await row.locator('.conflictVersionChosen .renderedConflictBody').textContent(),/Account change/);
            assert.equal(await page.locator('.conflictVersionChosen').count(),await allRows.count());
            assert(await page.getByRole('button',{name:'确认合并',exact:true}).isDisabled());
            assert.match(await row.locator('.conflictOutcome').textContent(),/Shared change|Account change/);
            assert(await row.locator('.conflictOutcome .historyRemoved').count()>0);
            await page.getByRole('button',{name:'预览合并',exact:true}).click();
            await page.getByRole('status').filter({hasText:'合并结果已检查'}).waitFor();
            assert.match(await row.locator('.conflictOutcome').textContent(),/最终合并结果/);
            assert(await page.getByRole('button',{name:'确认合并',exact:true}).isEnabled());
            let release;
            const gate=new Promise(resolve=>{release=resolve});
            await page.route('**/api/document-sync',async route=>{
                if(route.request().method()==='POST'&&route.request().postDataJSON()?.choices)await gate;
                await route.continue();
            });
            try{
                await page.getByRole('button',{name:'确认合并',exact:true}).click();
                const busy=page.getByRole('button',{name:'正在合并…',exact:true});
                assert(await busy.isDisabled());assert.equal(await busy.getAttribute('aria-busy'),'true');
                assert(await choices.first().isDisabled());
                assert.match(await page.getByRole('status').filter({hasText:'已提交合并请求'}).textContent(),/正在校验版本并同步/);
            }finally{release()}
            await page.waitForFunction(()=>!dialog.open);
            assert.deepEqual(errors,[]);
            console.log('PASS: rendered account conflict, collapsed context and real Git resolution');
            return;
        }
        if(process.argv.includes('--resume-only')){
            const base=process.argv[2],id=process.argv[3],other=process.argv[process.argv.indexOf('--resume-only')+1];
            assert.equal(await page.locator('#accountSyncIndicator').count(),0);
            await page.locator('#status').click();
            await page.locator('#nativeSaveDetails').waitFor();
            assert.equal(await page.locator('#nativeSaveDetails p').count(),3);
            await page.locator('#closeDialog').click();
            await page.waitForFunction(async id=>(await (await fetch('/api/workspaces')).json()).lastDocument===id,id);
            const another=await browser.newPage();another.on('pageerror',e=>errors.push(e.message));
            await another.goto(base+'/');
            await another.waitForFunction(id=>typeof db!=='undefined'&&db&&currentWorkspace?.id===id&&readingReady&&!location.search.includes('resume='),id);
            await another.locator('#openWorkspace').click();
            const locationField=another.locator('.workspacePathForm input');
            const source=await another.locator('.workspaceRecent[href*="doc='+other+'"] .small').first().innerText();
            await locationField.fill(path.dirname(path.dirname(source)));
            await another.getByRole('button',{name:'浏览',exact:true}).click();
            const folder=another.locator('.serverEntry').filter({hasText:/^second$/});
            await folder.click();
            const entry=another.locator('.serverEntry[data-kind=file]');
            await entry.waitFor();
            assert.equal(await entry.innerText(),'main.tex');
            assert.equal(await locationField.inputValue(),path.dirname(source));
            await entry.press('Backspace');
            await folder.waitFor();
            await folder.press('Enter');
            await entry.waitFor();
            await another.getByRole('button',{name:'收起',exact:true}).click();
            await another.locator('.workspaceRecent[href*="doc='+other+'"]').click();
            await another.waitForFunction(id=>typeof db!=='undefined'&&db&&currentWorkspace?.id===id&&readingReady,other);
            await another.waitForFunction(async id=>(await (await fetch('/api/workspaces')).json()).lastDocument===id,other);
            assert.equal(await page.evaluate(()=>currentWorkspace.id),id);
            await another.goto(base+'/?list=1');
            await another.locator('.workspaceRecent[href*="doc='+other+'"]').waitFor();
            assert.equal(new URL(another.url()).searchParams.get('doc'),null);
            await another.goto(base+'/?doc='+id);
            await another.waitForFunction(id=>typeof db!=='undefined'&&db&&currentWorkspace?.id===id&&readingReady,id);
            assert.deepEqual(errors,[]);
            console.log('PASS: account resume, document switch, explicit list and direct document URL');
            return;
        }
        if(process.argv.includes('--image-refresh')){
            const file=process.argv[process.argv.indexOf('--image-refresh')+1],name=path.basename(file);
            const selector='img[src*="/assets/'+name+'"]';
            await page.waitForFunction(sel=>{const img=document.querySelector(sel);return img?.complete&&img.naturalWidth>0&&new URL(img.src).searchParams.has('peVersion')},selector);
            const before=await page.evaluate(sel=>{window.testLiveImage=document.querySelector(sel);return {src:testLiveImage.src,revision:db.revision}},selector);
            fs.appendFileSync(file,Buffer.from('updated image bytes'));
            await page.waitForFunction(({sel,src})=>{const img=document.querySelector(sel);return img?.src!==src&&img?.complete&&img.naturalWidth>0},{sel:selector,src:before.src},{timeout:20000});
            const after=await page.evaluate(sel=>{const img=document.querySelector(sel),host=document.createElement('div');setMarkdownHTML(host,'<img src="/assets/'+new URL(img.src).pathname.split('/').pop()+'">');return {same:img===testLiveImage,src:img.src,rendered:host.querySelector('img').src,revision:db.revision}},selector);
            assert(after.same,'Image replacement must preserve the DOM node');
            assert.equal(after.revision,before.revision);
            assert.equal(after.src,after.rendered);
            assert.deepEqual(Buffer.from(await (await page.request.get(after.src)).body()),fs.readFileSync(file));
            await page.locator('#historyButton').click();
            await page.locator('.historyGroup,.historyRow').first().waitFor({state:'attached'});
            await page.evaluate(()=>document.querySelectorAll('.historyGroup').forEach(g=>g.open=true));
            const row=page.locator('.historyRow').first(),commit=await row.getAttribute('data-commit');
            await row.locator('.historyTitle').click();
            const thumb=page.locator('.historyPreview .historicalFigureImage '+selector+'[src*="history='+commit+'"]').first();
            await thumb.click();
            assert(await thumb.evaluate(img=>!!img.closest('.selectedHistoricalObject')));
            const src=await thumb.evaluate(img=>img.src);
            assert.equal(new URL(src).searchParams.get('history'),commit);
            for(const method of ['double','menu']){
                if(method==='double')await thumb.dblclick();
                else{
                    await thumb.click({button:'right'});
                    await page.locator('#menu').getByText('查看原图',{exact:true}).click();
                }
                const full=page.locator('#dialog .imagefull');
                await full.waitFor();
                assert.equal(await full.evaluate(async img=>{await img.decode();return img.src}),src);
                assert.equal(await page.locator('#dialog .imagePreviewApply').count(),0);
                await page.locator('.imagePreviewActions').getByText('关闭',{exact:true}).click();
            }
            assert.deepEqual(errors,[]);
            console.log('PASS: read-only history preview via double-click and context menu');
            console.log('PASS: live image updated in place without Git commit; newly rendered URL matches');
            return;
        }
        if(process.argv.includes('--source-conflict')){
            assert.equal(await page.evaluate(()=>nativeProfile),true);
            await page.locator('#shortcutSettings').click();
            assert.equal(await page.getByRole('button',{name:'账号管理',exact:true}).count(),0);
            await page.getByRole('button',{name:'网络服务',exact:true}).click();
            await page.getByRole('heading',{name:'管理服务',exact:true}).waitFor();
            assert.equal(await page.getByRole('heading',{name:'协作服务',exact:true}).count(),0);
            await page.locator('#closeDialog').click();
            await page.waitForFunction(()=>!!db?.sourceError);
            await page.locator('#status').click();
            await page.locator('#reviewSourceError').click();
            await page.getByText('处理 TeX 落盘异常',{exact:true}).waitFor();
            const backup=page.waitForResponse(r=>r.url().endsWith('/api/native-memory-snapshot')&&r.request().method()==='POST');
            const download=page.waitForEvent('download');
            await page.getByRole('button',{name:'下载内存快照 (JSON)',exact:true}).click();
            const response=await backup;assert.equal(response.status(),200);
            const result=await response.json();assert.equal(result.sourcePending,true);assert(result.sourceError);
            const file=await download;assert.equal(file.suggestedFilename(),result.filename);
            assert.equal(fs.readFileSync(await file.path(),'utf8'),result.snapshotJson);
            assert.equal(fs.readFileSync(result.path,'utf8'),result.snapshotJson);
            await page.getByText('已发起 JSON 下载；服务器备份：'+result.path,{exact:true}).waitFor();
            assert.equal(await page.evaluate(()=>db.sourcePending),true);
            await page.locator('#closeDialog').click();
            await page.setViewportSize({width:390,height:844});
            await page.locator('#headerMore').click();
            await page.locator('#headerStatusDetail').click();
            const draft=page.waitForEvent('download');
            await page.getByRole('button',{name:'导出草稿',exact:true}).click();
            const exported=JSON.parse(fs.readFileSync(await (await draft).path(),'utf8'));
            assert.equal(exported.local.thesis[0].body,'GUI version.\n');
            assert.equal(exported.local.thesis[1].body,'Other GUI edit.\n');
            assert(await page.evaluate(()=>db.sourcePending&&!!db.sourceError));
            await page.getByRole('button',{name:'处理落盘异常',exact:true}).click();
            await page.getByText('处理 TeX 落盘异常',{exact:true}).waitFor();
            await page.getByText('服务端内存版本',{exact:true}).first().waitFor();
            await page.getByText('磁盘 TeX 版本',{exact:true}).first().waitFor();
            while(await page.getByRole('button',{name:'采用磁盘版本',exact:true}).count()){
                await page.getByRole('button',{name:'采用磁盘版本',exact:true}).first().click();
                await page.getByText('检查磁盘与内存版本…',{exact:true}).waitFor({state:'hidden'});
            }
            await page.getByRole('button',{name:'确认合并并落盘',exact:true}).click();
            await page.waitForFunction(()=>!db.sourcePending&&!db.sourceError&&db.thesis[0].body.includes('Agent version.'),{},{timeout:15000});
            assert.deepEqual(errors,[]);
            console.log('PASS: resolve resident/disk conflict in browser');
            return;
        }
        await page.locator('#historyButton').click();
        await page.locator('.historyGroup,.historyRow').first().waitFor({state:'attached'});
        await page.evaluate(()=>document.querySelectorAll('.historyGroup').forEach(g=>g.open=true));
        await page.locator('.historyRow .historyMore').first().click();
        assert.equal(await page.getByText('\u6e90\u6587\u4ef6\u5dee\u5f02',{exact:true}).count(),0);
        assert.equal(await page.getByText('\u67e5\u770b\u5dee\u5f02',{exact:true}).count(),1);
        await page.keyboard.press('Escape');
        await page.getByRole('button',{name:'关闭历史'}).click();
        assert.equal(await page.locator('#aiCollaborationButton').count(),0);
        await page.locator('#shortcutSettings').click();
        assert.equal(await page.getByRole('button',{name:'AI \u89c4\u5219',exact:true}).count(),await page.evaluate(()=>nativeProfile)?1:0);
        await page.evaluate(()=>dialog.close());
        await page.evaluate(()=>{select(db.thesis[0].id)});
        const editor=page.locator('.pane.activepane .visualDocument .part-text .richText').first();
        await editor.click();
        assert(await editor.evaluate(e=>e.isContentEditable));
        await editor.fill('Native browser edit.');
        if(!await page.locator('#toolbarMore').isVisible())await page.locator('#headerActions').click();
        await page.keyboard.press('Home');
        await page.keyboard.press('Shift+End');
        await page.locator('#toolbarMore').click();
        await page.locator('#menu').getByText('加粗',{exact:true}).click();
        assert.equal(await editor.locator('b,strong').innerText(),'Native browser edit.');
        await page.keyboard.press('Control+b');
        assert.equal(await editor.locator('b,strong').count(),0);
        await page.keyboard.press('Control+b');
        await page.locator('#toolbarMore').click();
        await page.locator('#menu').getByText('取消加粗',{exact:true}).click();
        assert.equal(await editor.locator('b,strong').count(),0);
        await page.keyboard.press('End');
        await page.keyboard.press('Control+b');
        await page.keyboard.type('Bold');
        await page.keyboard.press('Control+b');
        await page.keyboard.type(' plain');
        assert.equal(await editor.locator('b,strong').innerText(),'Bold');
        await page.waitForFunction(()=>db.thesis[0].body.includes('**Bold** plain'));
        await page.waitForFunction(()=>db.thesis[0].body.includes('Native browser edit.')&&!dirty&&!saving,{},{timeout:30000});
        // The test server has no scan loop: the ACK must be from memory.
        assert.equal(await page.locator('#status').textContent(),'已发送');
        assert.equal(await page.evaluate(()=>db.sourcePending),true);
        assert.equal(await page.evaluate(()=>db.historyPending),'queued');
        await page.locator('#status').click({timeout:5000});
        const draftDownload=page.waitForEvent('download');
        await page.getByRole('button',{name:'导出草稿',exact:true}).click();
        const localDraft=JSON.parse(fs.readFileSync(await (await draftDownload).path(),'utf8'));
        assert(localDraft.local.thesis[0].body.includes('Native browser edit.'));
        assert.equal(localDraft.documentId,process.argv[3]);
        assert.equal(await page.locator('#nativeSaveDetails p').nth(1).textContent(),'TeX 源码：保存中');
        assert(await page.locator('#masterState').isHidden());
        await page.keyboard.press('Escape');
        await page.locator('#blockTab').click();
        await page.locator('#sideTools .annotationSortControls button:nth-child(2)').click();
        await page.waitForFunction(()=>annotationTimeOrder?.key===annotationOrderKey()&&!annotationTimeOrder.error);
        await page.evaluate(async()=>{
            const snapshot=editableSnapshot();
            snapshot.blocks.push({id:'browser-pending-note',parent:null,order:snapshot.blocks.length,level:1,number:'',file:'blocks/browser-pending-note.md',source:'',body:'New pending annotation.'});
            await api('/api/save',{...snapshot,revision:db.revision,collaborationProtocol:1});
        });
        await page.waitForFunction(()=>annotationTimeOrder?.key===annotationOrderKey()&&document.querySelector('.annotationNavRow')?.dataset.nodeId==='browser-pending-note'&&document.querySelector('.annotationList .annotationRow')?.dataset.noteId==='browser-pending-note');
        await page.close();
        const reopened=await openDocument('warm');
        await reopened.waitForFunction(()=>typeof db!=='undefined'&&db?.thesis?.[0]?.body?.includes('Native browser edit.'));
        assert(await reopened.evaluate(()=>db.thesis[0].body.includes('**Bold** plain')));
        assert.equal(await reopened.evaluate(()=>db.sourcePending),true);
        await reopened.locator('#blockTab').click();
        await reopened.waitForFunction(()=>annotationTimeOrder?.key===annotationOrderKey()&&document.querySelector('.annotationNavRow')?.dataset.nodeId==='browser-pending-note');
        await reopened.close();
        assert.deepEqual(errors,[]);
        console.log('PASS: real browser input, memory ACK, tab closure and reopen');
    }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
