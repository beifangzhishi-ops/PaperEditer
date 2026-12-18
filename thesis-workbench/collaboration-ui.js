async function collaborationDialog(){
    if(guestEditor){guestLoginDialog();return}
    const d=showDialog('设置');settingsTabs(d,'collaboration');
    const content=el('div','collaborationSettings');d.append(content);const generation=dialogPlacementVersion;
    const valid=()=>dialog.open&&generation===dialogPlacementVersion;
    const error=el('p','small');
    async function run(fn){try{error.textContent='';await fn()}catch(e){error.textContent=e.message}}
    if(publicEditor){
        await run(async()=>{
            content.append(el('h3','',collaborationSession.user.name));
            const old=accountField('当前密码','password'),next=accountField('新密码','password');content.append(el('h3','','修改密码'),old.wrap,next.wrap,btn('修改密码',()=>run(async()=>{if(db&&!await flushDocument())return;await api('/api/account/password',{oldPassword:old.input.value,password:next.input.value});location.reload()})),btn('退出登录',()=>run(async()=>{if(db&&!await flushDocument())return;await api('/api/auth/logout',{});location.reload()})));
        });content.append(error);return
    }
    let result;
    function render(){
        if(!valid())return;
        content.replaceChildren();const cfg=result.config;
        const admin=accountField('管理员显示名称','text',cfg.adminName);
        let savedAdmin=cfg.adminName;
        const adminSave=btn('保存名称',()=>run(async()=>{
            adminSave.disabled=true;try{const r=await api('/api/collaboration',{action:'config',config:{adminName:admin.input.value.trim()}});savedAdmin=r.config.adminName;admin.input.value=savedAdmin;showToast('已保存名称')}finally{syncAdmin()}
        }));
        function syncAdmin(){const dirty=admin.input.value.trim()!==savedAdmin;adminSave.disabled=!dirty||!admin.input.value.trim();adminSave.classList.toggle('active',!adminSave.disabled)}
        admin.input.addEventListener('input',syncAdmin);syncAdmin();
        content.append(el('h3','','管理员账号'),el('p','small','本机和受信任内网共用此身份，无需登录。'),admin.wrap,adminSave);
        content.append(el('h3','','协作账号'));
        const accounts=el('div','accountCards');content.append(accounts);
        function accountCard(user){
            const row=el('div','collaborationAccountRow');row.dataset.accountId=user.id;
            const name=accountField('用户名','text',user.name),password=accountPasswordField(user.password||'');
            const state=el('p','small'),hint=el('p','small');let busy=false;
            const savedName=()=>name.input.value.trim().normalize('NFKC');
            const passwordChanged=()=>password.input.value!==(user.password||'');
            const changed=()=>savedName()!==user.name||passwordChanged();
            async function update(values){
                busy=true;sync();try{
                    const r=await api('/api/collaboration',{action:'update',id:user.id,...values});
                    const updated=r.accounts.find(a=>a.id===user.id);Object.assign(user,updated);result.shareUrl=r.shareUrl;
                    if('name' in values)name.input.value=user.name;
                    if('password' in values){user.password=values.password;password.input.value=user.password;password.mask()}
                    showToast('已保存账号')
                }finally{busy=false;sync()}
            }
            const save=btn('保存',()=>run(async()=>{
                const values={};if(savedName()!==user.name)values.name=savedName();if(passwordChanged())values.password=password.input.value;
                if(Object.keys(values).length)await update(values)
            }));
            const share=btn('复制登录信息',()=>run(async()=>{
                const latest=await api('/api/collaboration/credentials?id='+encodeURIComponent(user.id));const a=latest.accounts[0];if(!a)throw new Error('账号不存在');
                await copy(loginCredentials(latest.shareUrl,a.name,a.password))
            }));
            const enable=btn(user.enabled?'停用':'启用',()=>run(()=>update({enabled:!user.enabled})));
            function sync(){
                const dirty=changed(),canSave=dirty&&!!savedName()&&(!passwordChanged()||password.input.value.length>=8&&password.input.value.length<=256);
                save.disabled=busy||!canSave;save.classList.toggle('active',!save.disabled);
                name.input.disabled=password.input.disabled=busy;for(const b of password.wrap.querySelectorAll('button'))b.disabled=busy;
                share.disabled=enable.disabled=busy;enable.textContent=user.enabled?'停用':'启用';
                share.textContent=user.password===null?'复制网址和账号':result.shareUrl?'复制登录信息':'复制账号和密码';
                state.textContent=user.enabled?'正常':'已停用';
                password.input.placeholder=user.password===null?'旧密码尚未记录，可输入或随机生成':'';
                hint.textContent=dirty?'有未保存修改，复制的是已保存的登录信息。':user.password===null?'旧密码不可逆，用户下次登录后自动记录；也可输入密码或随机生成后保存。':'';
                hint.hidden=!hint.textContent;
            }
            name.input.addEventListener('input',sync);password.input.addEventListener('input',sync);
            const actions=el('div','edittools');actions.append(save,share,enable);row.append(state,name.wrap,password.wrap,actions,hint);sync();return row
        }
        for(const user of result.accounts)accounts.append(accountCard(user));
        const name=accountField('新用户名'),password=accountPasswordField(randomAccountPassword());
        const create=btn('创建账号',()=>run(async()=>{
            const username=name.input.value.trim().normalize('NFKC'),secret=password.input.value;create.disabled=true;
            try{const r=await api('/api/collaboration',{action:'create',name:username,password:secret});result.shareUrl=r.shareUrl;const user=r.accounts.find(a=>a.name===username);accounts.append(accountCard({...user,password:secret}));name.input.value='';password.input.value=randomAccountPassword();password.mask();showToast('账号已创建')}finally{syncCreate()}
        }));
        function syncCreate(){create.disabled=!name.input.value.trim()||password.input.value.length<8||password.input.value.length>256;create.classList.toggle('active',!create.disabled)}
        name.input.addEventListener('input',syncCreate);password.input.addEventListener('input',syncCreate);syncCreate();
        const form=el('div','collaborationAccountRow');form.append(name.wrap,password.wrap,create);content.append(el('h3','','创建账号'),form,error)
    }
    await run(async()=>{const status=await api('/api/collaboration'),credentials=await api('/api/collaboration/credentials');result={...status,...credentials};render()});if(!result)content.append(error)
}

function accountConflictSource(c){
    const details=el('details','renderedConflictSource'),summary=el('summary','','查看原始文件（高级）');
    details.append(summary);
    details.addEventListener('toggle',()=>{if(details.open&&details.children.length===1){
        const raw=conflictDiff(c);
        raw.views.local.panel.querySelector('h4').textContent='正本';
        raw.views.remote.panel.querySelector('h4').textContent='账户副本';
        details.append(raw.grid);
    }});
    return details;
}
function accountConflictPanels(){
    const grid=el('div','conflictDiffGrid renderedConflictGrid'),views={};
    for(const side of ['local','remote']){
        const panel=el('div','conflictDiffPanel'),pre=el('div','renderedConflictBody');
        panel.append(el('h4'),pre);grid.append(panel);views[side]={panel,pre};
    }
    return {grid,views,controls:el('div','renderedConflictControls')};
}
function conflictImageURL(view,src){
    if(!src.startsWith('/assets/'))return null;
    try{return view?.images?.[decodeURIComponent(src.slice(8))]?.preview||null}catch{return null}
}
function conflictImageNode(image,name){
    if(!image?.preview){
        const node=el('p','conflictImagePlaceholder',image?.pending?'（待确定图片版本）':'（图片预览不可用） '+name+(image?.identity?' · '+image.identity.slice(0,12):''));
        node.dataset.imageIdentity=image?.identity||'';return node
    }
    const img=el('img','conflictThumbnail');img.alt=name;img.src=image.preview;img.loading='lazy';
    img.dataset.imageIdentity=image.identity||'';return img
}
function conflictRenderedPart(part,view){
    const node=historyRenderedPart(part,src=>conflictImageURL(view,src));
    for(const img of node.querySelectorAll('img')){
        const src=img.dataset.conflictAsset||'';let name=src;
        try{if(src.startsWith('/assets/'))name=decodeURIComponent(src.slice(8))}catch{}
        const image=view?.images?.[name];
        if(!img.getAttribute('src'))img.replaceWith(conflictImageNode(image,img.alt||name));
        else img.dataset.imageIdentity=image?.identity||'';
    }
    return node;
}
function conflictPartSignature(part,view){
    const images=Object.entries(view?.images||{}).filter(([name])=>part.raw.includes('/assets/'+name)||part.raw.includes('/assets/'+encodeURIComponent(name)))
        .map(([name,image])=>[name,image?.identity||null,image?.pending||false]);
    return JSON.stringify([part.raw,images]);
}
const conflictFieldLabels={level:'章节级别',numbered:'自动编号',parent:'上级章节',textBindings:'文字绑定',objectBindings:'对象绑定',freePlacements:'自由放置',annotation:'批注属性',deletedAt:'删除时间'};
function conflictValueText(value){
    if(value===undefined||value===null)return '（无）';
    if(typeof value==='boolean')return value?'是':'否';
    return typeof value==='string'?value:JSON.stringify(value);
}
function conflictRows(view){
    if(!view)return [];
    if(view.entries)return view.entries.map(row=>({key:row.name,label:row.name,value:[row.path,row.hash].filter(Boolean).join(' · ')}));
    if(view.rows)return view.rows;
    if(view.fields)return Object.entries(view.fields).map(([key,value])=>({key,label:conflictFieldLabels[key]||key,value:conflictValueText(value)}));
    return [];
}
function conflictRowNode(row){
    const line=el('div','conflictStructuredRow');
    if(row.level)line.style.paddingInlineStart=Math.min(6,row.level-1)*14+'px';
    line.append(el('span','',row.label||row.key));
    if(row.numbered===false)line.append(el('span','small','（无编号）'));
    if(row.value!==undefined)line.append(el('div','small',row.value));
    if(typeof row.body==='string'){
        const content=el('div','conflictOutlineBody');
        for(const part of visualParts(row.body))content.append(conflictRenderedPart(part,row));
        line.append(content);
    }
    return line
}
function conflictMarkupDiff(oldNode,newNode,host){
    if(oldNode&&newNode)historyDiffDOM(oldNode,newNode,host);
    else if(oldNode){oldNode.classList.add('historyRemoved');host.append(oldNode)}
    else if(newNode){newNode.classList.add('historyAdded');host.append(newNode)}
}
function conflictStructuredDiff(old,now,host,all){
    const a=conflictRows(old).map((row,i)=>({kind:'row',id:row.key,raw:JSON.stringify(row),row,i}));
    const b=conflictRows(now).map((row,i)=>({kind:'row',id:row.key,raw:JSON.stringify(row),row,i}));
    let changed=false,skipped=0;
    const flush=()=>{if(skipped)host.append(el('p','conflictOmitted','… '+skipped+' 项相同内容 …'));skipped=0};
    for(const pair of historyPartPairs(a,b)){
        const different=pair.a?.raw!==pair.b?.raw;
        if(!all&&!different){skipped++;continue}
        flush();changed=changed||different;
        if(different)conflictMarkupDiff(pair.a&&conflictRowNode(pair.a.row),pair.b&&conflictRowNode(pair.b.row),host);
        else host.append(conflictRowNode(pair.b.row));
    }
    flush();return changed;
}
function conflictBodyDiff(old,now,host,all){
    const pairs=historyPartPairs(visualParts(old?.body||''),visualParts(now?.body||''));
    const changed=pairs.map(({a,b})=>!a||!b||conflictPartSignature(a,old)!==conflictPartSignature(b,now));
    let skipped=0;
    const flush=()=>{if(skipped)host.append(el('p','conflictOmitted','… '+skipped+' 段相同内容 …'));skipped=0};
    pairs.forEach(({a,b},i)=>{
        if(!all&&!changed[i]&&!changed[i-1]&&!changed[i+1]){skipped++;return}
        flush();
        if(!changed[i])host.append(conflictRenderedPart(b,now));
        else conflictMarkupDiff(a&&conflictRenderedPart(a,old),b&&conflictRenderedPart(b,now),host);
    });
    flush();return changed.some(Boolean)
}
function conflictSourceDelta(old,now,host,all){
    const a=old?.source??'',b=now?.source??'';
    const before=String(a),after=String(b);
    const diff=window.Diff?.diffLines(before,after,{timeout:250})||[{value:before,removed:true},{value:after,added:true}];
    const pre=el('div','conflictSourceLines');
    for(const chunk of diff){
        if(!all&&!chunk.added&&!chunk.removed){
            if(chunk.value)pre.append(el('div','conflictOmitted','… 相同源码已折叠 …'));
        }else if(chunk.value)pre.append(el('div',chunk.added?'historyAdded':chunk.removed?'historyRemoved':'',chunk.value));
    }
    host.append(pre);return before!==after
}
function accountConflictDelta(old,now,host,{all=false,showTitle=false}={}){
    host.replaceChildren();
    if(!old&&!now){host.append(el('p','conflictEmpty','（此版本不存在）'));return false}
    let changed=false;
    if(!now)host.append(el('p','conflictEmpty','（此版本不存在）'));
    if(old?.title!==now?.title){
        conflictMarkupDiff(old&&el('h3','',old.title),now&&el('h3','',now.title),host);changed=true;
    }else if(showTitle&&now?.title)host.append(el('h3','',now.title));
    if(old?.deleted!==now?.deleted&&(old?.deleted||now?.deleted)){
        const a=el('p','',old?.deleted?'已删除批注':'有效批注'),b=el('p','',now?.deleted?'已删除批注':'有效批注');
        conflictMarkupDiff(a,b,host);changed=true;
    }
    if(old?.kind==='image'||now?.kind==='image'){
        const a=old?.image,b=now?.image;
        if(a?.identity!==b?.identity||!old||!now){
            conflictMarkupDiff(old&&conflictImageNode(a,old.title),now&&conflictImageNode(b,now.title),host);changed=true;
        }else if(all&&now)host.append(conflictImageNode(b,now.title));
    }else if(old?.kind==='source'&&now?.kind==='source'||(!old||!now)&&(old?.kind==='source'||now?.kind==='source')){
        changed=conflictSourceDelta(old,now,host,all)||changed;
    }else if(old?.kind==='source'||now?.kind==='source'){
        host.append(el('p','small','一侧无法转换为文档视图，以下分别展示原始内容与可渲染内容。'));
        for(const [label,view] of [['原版本',old],['新版本',now]]){
            const section=el('div');section.append(el('h4','',label));
            const content=el('div');accountConflictDelta(view,view,content,{all:true,showTitle:true});section.append(content);host.append(section);
        }
        changed=true;
    }else{
        if(typeof old?.body==='string'||typeof now?.body==='string')changed=conflictBodyDiff(old,now,host,all)||changed;
        if(conflictRows(old).length||conflictRows(now).length)changed=conflictStructuredDiff(old,now,host,all)||changed;
    }
    if(!changed&&!all)host.append(el('p','small','无内容变化'));
    return changed;
}
function accountConflictView(c,side){
    if(c.rendered&&Object.hasOwn(c.rendered,side))return c.rendered[side];
    const value=c[side];
    if(value===null||value===undefined)return null;
    if(typeof value==='string')return {title:c.label||c.key,kind:'source',source:value};
    return {title:c.label||c.key,fields:{内容:value}};
}
function renderedAccountConflict(c){
    const result=accountConflictPanels(),{views,controls}=result;
    const local=accountConflictView(c,'local'),remote=accountConflictView(c,'remote');
    const hasBase=Object.hasOwn(c,'base')||Object.hasOwn(c.rendered||{},'base');
    const base=accountConflictView(c,'base');
    let full=false;
    function draw(){
        accountConflictDelta(hasBase?base:remote,local,views.local.pre,{all:full});
        accountConflictDelta(hasBase?base:local,remote,views.remote.pre,{all:full});
    }
    draw();
    if([views.local.pre,views.remote.pre].some(node=>node.querySelector('.conflictOmitted'))){
        const toggle=btn('展开相同段落',()=>{full=!full;toggle.textContent=full?'仅显示差异':'展开相同段落';draw()});
        controls.append(toggle);
    }
    if(hasBase){
        const original=el('details','renderedConflictSource'),summary=el('summary','','查看共同基线');
        original.append(summary);
        original.addEventListener('toggle',()=>{if(original.open&&original.children.length===1){
            const pre=el('div','renderedConflictBody');accountConflictDelta(base,base,pre,{all:true,showTitle:true});original.append(pre)
        }});
        controls.append(original);
    }
    if(!c.portable)controls.append(accountConflictSource(c));
    return result;
}
function selectedConflictPreview(c,side,host,resolved,exact=false){
    host.replaceChildren();
    if(!side)return;
    const outcome=exact?resolved:Object.hasOwn(c.resolutions||{},side)?c.resolutions[side]:accountConflictView(c,side);
    const title=el('h4','',exact?'最终合并结果':'当前选项的合并结果'),result=el('div','renderedConflictBody');
    accountConflictDelta(outcome,outcome,result,{all:true,showTitle:true});
    host.append(title,result);
    for(const [which,label] of [['local','正本'],['remote','账户副本']]){
        const details=el('details','conflictLoss'),summary=el('summary','',label+' → 合并结果（红色为移除，绿色为加入）');
        const delta=el('div','renderedConflictBody');
        const changed=accountConflictDelta(accountConflictView(c,which),outcome,delta);
        if(!changed)summary.textContent=label+'：内容全部保留';
        details.open=changed&&which!==side;details.append(summary,delta);host.append(details);
    }
}
async function reviewAccountSync(item){
    const d=showDialog('账户同步冲突'),body=el('div'),msg=el('p','small');d.append(msg,body);
    msg.setAttribute('role','status');msg.textContent='正在读取冲突…';
    const valid=()=>d.isConnected&&dialog.open;
    const request=(extra={})=>item.own?api('/api/document-sync',{action:'review',...extra}):api('/api/account-sync',{action:'review',side:item.side,id:item.document,key:item.key,...extra});
    try{
        const preview=await request();if(!valid())return;
        if(!preview.conflicts?.length){msg.textContent=preview.detail||accountSyncLabels[preview.status]||preview.status;return}
        const choices={},radios=[],rows=[];let busy=false,checked=false;
        const feedback=el('p','small');feedback.setAttribute('role','status');
        const complete=()=>preview.conflicts.every(c=>choices[c.key]);
        const state=()=>{inspect.disabled=busy||!complete();save.disabled=busy||!checked;for(const radio of radios)radio.disabled=busy};
        const inspect=btn('预览合并',async()=>{
            if(busy||!complete())return;
            busy=true;checked=false;state();inspect.textContent='正在校验预览…';feedback.textContent='正在生成完整合并结果并检查文档。';
            try{
                const result=await request({versions:preview.versions,choices,previewOnly:true});
                if(!valid())return;
                if(result.status!=='ready'){feedback.textContent=result.detail||'版本已变化或合并结果无效，请重新检查冲突';return}
                for(const [c,host] of rows){
                    const exact=Object.hasOwn(result.resolved||{},c.key);
                    selectedConflictPreview(c,choices[c.key],host,result.resolved?.[c.key],exact);
                }
                checked=true;feedback.textContent='合并结果已检查。确认前请核对红色删除及绿色新增内容。';
            }catch(e){if(valid())feedback.textContent='无法预览：'+e.message}
            finally{busy=false;inspect.textContent='预览合并';if(valid())state()}
        });
        const save=btn('确认合并',async()=>{
            if(busy||!checked)return;
            busy=true;state();save.textContent='正在合并…';save.setAttribute('aria-busy','true');
            feedback.textContent='已提交合并请求，正在校验版本并同步，请勿重复操作。';
            try{const result=await request({versions:preview.versions,choices});
                if(result.status==='synced'){if(valid())dialog.close();showToast('合并完成');if(item.own)await syncNow(true);return}
                if(valid()){feedback.textContent=result.detail||'版本已变化或仍有冲突，请重新检查';body.append(btn('重新检查',()=>reviewAccountSync(item)));}
            }catch(e){if(valid()){feedback.textContent='合并未确认：'+e.message;body.append(btn('重新检查',()=>reviewAccountSync(item)));}}
            finally{save.removeAttribute('aria-busy');save.textContent='确认合并';}
        });
        msg.textContent=item.name+(item.own?'':' · '+item.actor.name)+' · 双方分别与共同基线比较；红色表示删除，绿色表示新增。';
        for(const c of preview.conflicts){
            const row=el('div','conflictItem'),diff=renderedAccountConflict(c),outcome=el('div','conflictOutcome');
            const scope=c.resolutionMode==='hunks'?'（非冲突修改自动保留）':c.resolutionMode==='fragment'?'（仅此冲突片段）':'（整个冲突文件或对象）';
            const group='account-conflict-'+uid();
            rows.push([c,outcome]);
            diff.grid.setAttribute('role','group');diff.grid.setAttribute('aria-label',(c.label||c.key)+'：选择保留版本');
            for(const [side,name] of [['local','正本'],['remote','账户副本']]){
                const panel=diff.views[side].panel,heading=panel.querySelector('h4'),label=el('label','conflictVersionChoice');
                const radio=el('input');radio.type='radio';radio.name=group;radio.value=side;
                radio.setAttribute('aria-label','保留'+name);
                const selected=el('span','conflictVersionSelected','已选中');selected.setAttribute('aria-hidden','true');
                label.append(radio,el('span','','保留'+name),selected);
                heading.replaceChildren(label);radios.push(radio);
                radio.onchange=()=>{
                    if(!radio.checked||busy)return;
                    const wasChecked=checked;
                    choices[c.key]=side;checked=false;feedback.textContent='';
                    for(const which of ['local','remote'])diff.views[which].panel.classList.toggle('conflictVersionChosen',which===side);
                    // A changed choice invalidates any previously checked combined result.
                    if(wasChecked)for(const [other,host] of rows)selectedConflictPreview(other,choices[other.key],host);
                    else selectedConflictPreview(c,side,outcome);
                    state();
                };
            }
            row.append(el('h4','',c.label||c.key),el('p','small','请选择要保留的版本'+scope),diff.grid,diff.controls,outcome);body.append(row);
        }
        body.append(inspect,save,feedback);state();
    }catch(e){msg.textContent=e.message}
}

function accountSyncPanel(){
    const panel=el('section','networkSettingsSection'),list=el('div'),msg=el('p','small');
    const refresh=async()=>{
        try{const r=await api('/api/account-sync');list.replaceChildren();msg.textContent=r.publicUnavailable?'公网服务暂不可用':'';
            for(const item of r.items){const row=el('div','networkAddressRow');row.append(el('span','small',item.name+' · '+item.actor.name+' · '+(item.side==='public'?'公网':'本地')+' · '+(accountSyncLabels[item.status]||item.status)));if(['paused','conflict','interrupted'].includes(item.status))row.append(btn('处理',()=>reviewAccountSync(item)));list.append(row)}
            if(!r.items.length)list.append(el('p','small','暂无账户副本'));
        }catch(e){msg.textContent=e.message}
    };
    panel.append(el('h3','','账户副本同步'),el('p','small','各账户独立保存，无冲突自动同步；编辑者可处理自己的冲突。'),btn('刷新',refresh),msg,list);refresh();return panel;
}
async function serviceSettingsDialog(){
    const d=showDialog('设置');
    settingsTabs(d,'service');
    const generation=dialogPlacementVersion;
    const panel=el('div','collaborationSettings networkSettings');d.append(panel);
    const message=el('p','small','正在读取服务设置...');panel.append(message);
    const valid=()=>d.isConnected&&dialog.open&&generation===dialogPlacementVersion;
    const request=(body,endpoint='/api/settings/service')=>api(endpoint,body);
    try{
        const data=await request();
        if(!d.isConnected||!dialog.open||generation!==dialogPlacementVersion)return;
        message.textContent=data.buildType==='release'?'发行版':'开发版';
        const local=el('section','networkSettingsSection');local.append(el('h3','','管理服务'));
        const mode=el('select'),port=el('input');
        mode.append(new Option('自动选择端口','auto'),new Option('固定端口','fixed'));
        mode.value=data.service.portMode;mode.setAttribute('aria-label','端口模式');
        port.type='number';port.min=1024;port.max=65535;port.value=data.service.preferredPort;port.setAttribute('aria-label','端口');
        const msg=el('p','small','修改端口后下次启动生效。');
        const save=btn('保存管理服务设置',async()=>{
            save.disabled=true;
            try{await request({portMode:mode.value,preferredPort:Number(port.value)});msg.textContent='已保存，下次启动生效。'}
            catch(e){msg.textContent=e.message}finally{save.disabled=false}
        });
        const controls=el('div','networkPortRow');controls.append(mode,port);
        const exit=btn('停止服务',async()=>{
            if(!confirm('请确认其他窗口和设备已保存。停止后管理服务和协作服务都将关闭，所有设备断开连接。需要在服务器电脑或通过其他管理工具重新启动。继续？'))return;
            exit.disabled=true;
            try{
                if(db&&!(await flushDocument()))throw new Error('请先完成保存');
                await request({},'/api/settings/stop');
                syncEvents?.close();
                msg.textContent='服务已停止。可关闭网页，再次点击 PaperEditer 启动。';
                for(const control of panel.querySelectorAll('button,input,select'))control.disabled=true;
            }catch(e){msg.textContent=e.message;exit.disabled=false}
        });
        const address='http://127.0.0.1:'+data.port,locationRow=el('div','networkAddressRow');locationRow.append(el('span','small','当前监听：'+address),btn('复制地址',()=>copy(address)));
        local.append(el('p','small','完整管理权限，无需登录。仅监听回环地址，外部访问由独立转发工具控制；不要公开此端口。'),controls,locationRow);
        const localActions=el('div','networkActions');localActions.append(save,msg);local.append(localActions);panel.append(local);
        panel.append(accountSyncPanel());
        if(!collaborationAvailable){const process=el('section','networkSettingsSection');process.append(exit);panel.append(process);return}
        const remote=await api('/api/collaboration');if(!valid())return;
        const cfg=remote.config,section=el('section','networkSettingsSection');section.append(el('h3','','协作服务'));
        const enable=el('input');enable.type='checkbox';enable.checked=cfg.enabled;const line=el('label','accountEnable');line.append(enable,el('span','','启用协作服务'));
        const publicPort=accountField('监听端口','number',String(cfg.port)),url=accountField('外部访问地址（选填）','url',cfg.publicUrl);url.input.placeholder='留空自动识别';
        const result=el('p','small',remote.running?'协作服务运行中':'协作服务未启动'),observed=el('span','small');
        let externalAddress='';
        const copyExternal=btn('复制外部访问地址',async()=>{try{updateExternal(await api('/api/collaboration'));if(externalAddress)await copy(externalAddress.replace(/\/+$/,'')+'/')}catch(e){result.textContent=e.message}});
        const externalRow=el('div','networkAddressRow');externalRow.append(observed,copyExternal);
        function updateExternal(state){externalAddress=state.shareUrl||state.config.publicUrl||state.observedUrl||'';observed.textContent=(state.config.publicUrl?'手动地址：':'自动识别地址：')+(externalAddress||'尚未识别');copyExternal.disabled=!externalAddress}
        updateExternal(remote);
        const guest=el('input');guest.type='checkbox';guest.checked=cfg.anonymousEnabled;const guestLabel=el('label','accountEnable');guestLabel.append(guest,el('span','','允许匿名查看及批注'));
        const guestInfo=el('p','small','开启后访客无需登录即可查看所有已共享文档及添加批注。');
        const apply=btn('保存并应用',async()=>{if(guest.checked&&!cfg.anonymousEnabled&&!confirm('开启后，所有已共享的文档均可匿名查看及批注。继续？'))return;apply.disabled=true;try{const r=await api('/api/collaboration',{action:'config',config:{enabled:enable.checked,port:Number(publicPort.input.value),publicUrl:url.input.value.trim(),anonymousEnabled:guest.checked}});result.textContent=r.running?'协作服务运行中，设置已应用':'协作服务已关闭，设置已保存';url.input.value=r.config.publicUrl;updateExternal(r);Object.assign(cfg,r.config);if(r.running&&!r.config.publicUrl&&!r.observedUrl)alert('配置好反向代理后，建议手动访问一次外部登录页以自动识别网址，或手动输入外部访问地址。')}catch(e){result.textContent=e.message}finally{apply.disabled=false}});
        const remoteActions=el('div','networkActions');remoteActions.append(apply,result);
        section.append(line,publicPort.wrap,url.wrap,externalRow,guestLabel,guestInfo,remoteActions);panel.append(section);
        if(remote.replica){
            const syncPanel=el('section','networkSettingsSection'),info=el('div'),actions=el('div','networkActions');
            syncPanel.append(el('h3','','公网副本同步'),el('p','small','本体保留在内网。公网副本每 10 秒同步；冲突仅暂停对应文档，不影响双方保存。'),actions,info);
            panel.append(syncPanel);
            const call=payload=>api('/api/collaboration',payload);
            let syncState=remote;
            async function refresh(payload){
                try{syncState=payload?await call(payload):await api('/api/collaboration');if(info.isConnected)draw()}
                catch(e){info.prepend(el('p','small',e.message))}
            }
            function draw(){
                const r=syncState.replica;if(!r)return;
                actions.replaceChildren(btn('刷新',()=>refresh()),btn('立即同步',()=>refresh({action:'sync-now'})),
                    btn(r.paused?'恢复同步':'暂停同步',()=>refresh({action:r.paused?'sync-resume':'sync-pause'})));
                info.replaceChildren(el('p','small',r.error?'运行错误：'+r.error:r.paused?'同步已暂停':syncState.running?'自动同步已启用':'公网服务未启动'));
                for(const doc of syncState.documents){
                    const state=r.documents[doc.id],labels={synced:'已同步',retrying:'自动重试中',paused:'待处理冲突',interrupted:'同步中断',missing:'副本缺失',uninitialized:'等待初始化',error:'同步失败'};
                    const row=el('div','networkAddressRow');
                    const h=state?.history,history=h&&!h.done?' · 历史同步中'+(Number.isInteger(h.remaining)&&h.total?'（'+(h.total-h.remaining)+'/'+h.total+'）':''):'';
                    row.append(el('span','small',doc.name+(doc.shared===false?' · 未共享':'')+' · '+(labels[state?.status]||'等待同步')+history));
                    info.append(row);
                }
            }
            draw();
        }
        const process=el('section','networkSettingsSection');process.append(exit);panel.append(process);
    }catch(e){message.textContent=e.message||'无法读取服务设置。'}
}
