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
        raw.views.local.panel.querySelector('h4').textContent='共享版本';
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
function resourceAccountConflict(c){
    const result=accountConflictPanels(),{views,controls}=result;
    const entries=side=>new Map((c.rendered[side]?.entries||[]).map(entry=>[entry.name,entry]));
    const a=entries('local'),b=entries('remote');
    const names=[...new Set([...a.keys(),...b.keys()])].sort();
    const changed=names.filter(name=>JSON.stringify(a.get(name))!==JSON.stringify(b.get(name)));
    for(const [side,items] of [['local',a],['remote',b]]){
        const pre=views[side].pre;
        pre.append(el('p','small',`图片资源 ${items.size} 项 · 相同登记 ${names.length-changed.length} 项`));
        for(const name of changed){
            const item=items.get(name),row=el('div','renderedConflictChanged');
            row.append(el('p','',name));
            row.append(el('p','small',item?(item.path||'已登记'):'（此版本未登记）'));
            if(item?.hash)row.append(el('p','small','内容标识：'+item.hash));
            pre.append(row);
        }
        if(!changed.length)pre.append(el('p','small','图片登记一致'));
    }
    controls.append(accountConflictSource(c));return result;
}
function renderedAccountConflict(c){
    if(!c.rendered){
        const result=accountConflictPanels();
        for(const side of ['local','remote'])result.views[side].pre.append(el('p','small',c[side]===null?'（此版本不存在）':'此文件不是可排版的正文或批注，请展开原始文件比较。'));
        result.controls.append(accountConflictSource(c));return result;
    }
    if(c.rendered.local?.entries||c.rendered.remote?.entries)return resourceAccountConflict(c);
    const a=c.rendered.local,b=c.rendered.remote;
    const grid=el('div','conflictDiffGrid renderedConflictGrid'),views={};
    for(const [side,value] of [['local',a],['remote',b]]){
        const panel=el('div','conflictDiffPanel'),pre=el('div','renderedConflictBody');
        panel.append(el('h4'),pre);grid.append(panel);views[side]={panel,pre};
        if(value===null)pre.append(el('p','conflictEmpty','（此版本不存在）'));
        else if(value.deleted)pre.append(el('p','conflictEmpty','（此版本已删除批注）'));
    }
    const pairs=historyPartPairs(visualParts(a?.body||''),visualParts(b?.body||''));
    const changed=pairs.map(({a,b})=>!a||!b||a.raw!==b.raw);
    const visible=changed.map((v,i)=>v||changed[i-1]||changed[i+1]);
    const render=(part,changed)=>{
        const node=historyRenderedPart(part);
        // Conflicts may concern a different document or a divergent
        // commit. Never show an unrelated current-workspace image.
        for(const img of node.querySelectorAll('img')){
            const placeholder=el('span','conflictImagePlaceholder','〔图像：'+(img.alt||'见图题')+'〕');
            img.replaceWith(placeholder);
        }
        if(changed)node.classList.add('renderedConflictChanged');
        return node;
    };
    if(a?.title!==b?.title)for(const [side,value] of [['local',a],['remote',b]]){
        if(value)views[side].pre.append(el('h3','renderedConflictChanged',value.title));
    }
    function appendPairs(all){
        let skipped=0;
        const flush=()=>{if(!skipped)return;for(const side of ['local','remote'])views[side].pre.append(el('p','conflictOmitted','… '+skipped+' 段相同内容 …'));skipped=0};
        pairs.forEach((pair,i)=>{
            if(!all&&!visible[i]){skipped++;return}flush();
            for(const [side,part] of [['local',pair.a],['remote',pair.b]]){
                if(part)views[side].pre.append(render(part,changed[i]));
                else views[side].pre.append(el('p','conflictEmpty','（此处无对应内容）'));
            }
        });
        flush();
    }
    appendPairs(false);
    const controls=el('div','renderedConflictControls');
    if(visible.some(v=>!v)){
        let full=false;
        const toggle=btn('展开相同段落',()=>{
            full=!full;toggle.textContent=full?'仅显示差异':'展开相同段落';
            for(const [side,value] of [['local',a],['remote',b]]){
                views[side].pre.replaceChildren();
                if(value===null)views[side].pre.append(el('p','conflictEmpty','（此版本不存在）'));
                else{
                    if(value.deleted)views[side].pre.append(el('p','conflictEmpty','（此版本已删除批注）'));
                    if(a?.title!==b?.title)views[side].pre.append(el('h3','renderedConflictChanged',value.title));
                }
            }
            appendPairs(full);
        });
        controls.append(toggle);
    }
    if(!changed.some(Boolean)&&a?.title===b?.title&&a?.deleted===b?.deleted)
        controls.append(el('p','small','正文渲染一致；文件可能存在批注属性或源码结构差异。'));
    controls.append(accountConflictSource(c));
    return {grid,views,controls};
}
async function reviewAccountSync(item){
    const d=showDialog('账户同步冲突'),body=el('div'),msg=el('p','small');d.append(msg,body);
    msg.setAttribute('role','status');msg.textContent='正在读取冲突…';
    const valid=()=>d.isConnected&&dialog.open;
    const request=(extra={})=>api('/api/account-sync',{action:'review',side:item.side,id:item.document,key:item.key,...extra});
    try{
        const preview=await request();if(!valid())return;
        if(!preview.conflicts?.length){msg.textContent=preview.detail||accountSyncLabels[preview.status]||preview.status;return}
        const choices={},selects=[];let busy=false;
        const feedback=el('p','small');feedback.setAttribute('role','status');
        const save=btn('确认合并',async()=>{
            if(busy)return;
            busy=true;save.disabled=true;save.textContent='正在合并…';save.setAttribute('aria-busy','true');
            for(const select of selects)select.disabled=true;
            feedback.textContent='已提交合并请求，正在校验版本并同步，请勿重复操作。';
            try{const result=await request({versions:preview.versions,choices});
                if(result.status==='synced'){if(valid())dialog.close();showToast('合并完成');return}
                if(valid()){feedback.textContent=result.detail||'版本已变化或仍有冲突，请重新检查';body.append(btn('重新检查',()=>reviewAccountSync(item)));}
            }catch(e){if(valid()){feedback.textContent='合并未确认：'+e.message;body.append(btn('重新检查',()=>reviewAccountSync(item)));}}
            finally{save.removeAttribute('aria-busy');save.textContent='确认合并';}
        });
        msg.textContent=item.name+' · '+item.actor.name+' · 请选择每个冲突文件要保留的版本（高亮为不同内容，相同段落默认折叠）';
        for(const c of preview.conflicts){
            const row=el('div','conflictItem'),diff=renderedAccountConflict(c),select=el('select');
            diff.views.local.panel.querySelector('h4').textContent='共享版本';diff.views.remote.panel.querySelector('h4').textContent='账户副本';
            select.append(new Option('请选择',''),new Option('保留共享版本','local'),new Option('保留账户副本','remote'));
            selects.push(select);select.onchange=()=>{choices[c.key]=select.value;save.disabled=busy||preview.conflicts.some(c=>!choices[c.key])};
            row.append(el('h4','',c.label||c.key),diff.grid);if(diff.controls)row.append(diff.controls);row.append(select);body.append(row);
        }
        save.disabled=true;body.append(save,feedback);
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
    panel.append(el('h3','','账户副本同步'),el('p','small','各账户独立保存，无冲突自动同步；冲突由管理员处理。'),btn('刷新',refresh),msg,list);refresh();return panel;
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
