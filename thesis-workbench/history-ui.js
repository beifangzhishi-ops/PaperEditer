function applyRestoredState(remote){
    clearTimeout(timer);timer=null;clearTimeout(syncRetryTimer);syncRetryTimer=null;
    syncSignalPending=false;syncNeeded=false;setDisconnected(false);
    undoStack=[];redoStack=[];endTypingUndo();db.clipboardAssets={};
    applySynced(remote,snapshotContent(remote));refreshNativeImages(remote.assetVersion);
    persistDraft();
}
async function restoreHistory(entry){
    if(syncLoading||!confirm('恢复整个文档至此版本？尚未提交的修改将被放弃，已有 Git 历史不受影响。'))return;
    const native=!!currentWorkspace?.native;
    if(!native&&!await flushDocument())return;
    syncLoading=true;clearTimeout(timer);timer=null;
    try{
        while(saving||syncBusy)await new Promise(r=>setTimeout(r,40));
        const result=await api('/api/history/restore',{id:entry.id,revision:db.revision});
        closeHistoryPanel();
        if(result.restoredState)applyRestoredState(result.restoredState);
        else if(native){const remote=await api('/api/state');applyRestoredState(remote)}
        showToast('已恢复历史版本');
    }catch(e){showToast(e.message)}
    finally{syncLoading=false;if(native&&dirty&&!workspaceChanged){clearTimeout(timer);timer=setTimeout(save,150)}else if(!native)await syncNow(true)}
}
let lastHistoryList=null;
function setHistoryPanelOpen(open){
    const panel=$('historyPanel');
    if(panel.hidden===!open)return;
    if(splitDesktop.matches)for(const pane of paneBox.children)capturePane(pane);
    panel.hidden=!open;
    if(!open)panel.replaceChildren();
    $('historyButton').setAttribute('aria-expanded',String(open));
    applySplitWidths();
    if(splitDesktop.matches)restoreLayoutReading();
}
function closeHistoryPanel(){setHistoryPanelOpen(false)}
document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!e.defaultPrevented&&!dialog.open&&$('menu').hidden&&!$('historyPanel').hidden){
        closeHistoryPanel();
    }
});
document.addEventListener('pointerdown',e=>{
    if(!splitDesktop.matches&&!$('historyPanel').hidden&&!dialog.open&&!e.target.closest('#historyPanel,#historyButton,#menu,#headerMore,#headerMorePanel'))closeHistoryPanel();
});
async function showHistory(){
    if(guestEditor||!currentWorkspace?.history||!db)return;
    if(dialog.open)closeWorkbenchDialog();
    mobileClose();
    const workspace=currentWorkspace.id,d=$('historyPanel');
    if(!d.hidden)return;
    setHistoryPanelOpen(true);
    const top=el('div','historyControls'),close=btn('×',closeHistoryPanel);
    close.setAttribute('aria-label','关闭历史');
    top.append(el('strong','','历史版本'),btn('标记当前版本',markVersion),close);d.append(top);
    const heading=el('div','historyControls');
    const expand=btn('全部展开',()=>{const groups=[...list.querySelectorAll('details.historyGroup')];const opened=groups.every(x=>x.open);groups.forEach(x=>{x.open=!opened;renderGroup(x)});expand.textContent=opened?'全部展开':'全部折叠'});
    const authorFilter=el('select');authorFilter.setAttribute('aria-label','\u4fee\u6539\u8005');authorFilter.append(el('option','','\u5168\u90e8\u4fee\u6539\u8005'));authorFilter.firstChild.value='';authorFilter.onchange=()=>draw(true);
    const marked=btn('只看标记',()=>{
        marked.setAttribute('aria-pressed',String(!markedOnly()));draw(true);
    });
    const markedOnly=()=>marked.getAttribute('aria-pressed')==='true';
    marked.setAttribute('aria-pressed','false');
    heading.append(authorFilter,marked,expand);d.append(heading);
    const native=!!currentWorkspace.native;
    let historyNotice=null,historyRefresh=null;
    if(native){
        const stateRow=el('div','historyControls');
        historyNotice=el('span','small','\u6b63\u5728\u68c0\u67e5\u5df2\u4fdd\u5b58\u5185\u5bb9\u7684 Git \u5386\u53f2\u2026');
        historyNotice.setAttribute('role','status');
        historyRefresh=btn('\u5237\u65b0\u5386\u53f2',()=>refreshList(true));
        stateRow.append(historyNotice,historyRefresh);d.append(stateRow);
    }
    function showHistoryStatus(result){
        if(!historyNotice)return;
        const h=result?.historyStatus;
        const reasons={
            'staged-changes':'Agent \u5df2\u6709\u6682\u5b58\u53d8\u66f4',
            'index-locked':'Git \u7d22\u5f15\u88ab\u5360\u7528',
            'git-operation':'Git \u6b63\u5728\u5408\u5e76\u6216\u6267\u884c\u5176\u4ed6\u64cd\u4f5c',
            'detached-head':'Git HEAD \u672a\u6307\u5411\u5206\u652f',
            'head-changed':'Git \u7248\u672c\u5df2\u53d8\u5316',checking:'正在后台检查'
        };
        historyNotice.textContent=h?.state==='complete'
            ?'最近一次后台检查：已保存内容均已记录'
            :h?.state==='pending'
            ?'\u6700\u65b0\u5df2\u4fdd\u5b58\u5185\u5bb9\u5c1a\u672a\u5b8c\u6574\u8bb0\u5f55'+(reasons[h.reason]?'\uff08'+reasons[h.reason]+'\uff09':'')
            :h?.state==='error'
            ?'\u5386\u53f2\u8bb0\u5f55\u5f02\u5e38\uff1a'+h.reason
            :'\u6682\u65f6\u65e0\u6cd5\u786e\u8ba4\u5386\u53f2\u662f\u5426\u5b8c\u6574';
    }
    const list=el('div','historyList'),body=el('div'),footer=el('div');list.append(body,footer);d.append(list);
    const cached=native&&lastHistoryList?.workspace===workspace?lastHistoryList.result:null;
    let entries=cached?[...cached.items]:[],more=cached?!!cached.more:true,loading=null,loadError='',viewSequence=0,listHead=cached?.head||null,listVersion=cached?.version||null,listTotal=cached?.total||0;
    let refreshing=false,previewing=false,rendered=0,day='',group=null,last=null;
    const rowCache=new Map(),dateCache=new Map(),clockCache=new Map();
    const valid=()=>!d.hidden&&d.contains(list)&&list.isConnected&&workspace===currentWorkspace?.id;
    function date(t){if(!dateCache.has(t))dateCache.set(t,new Date(t).toLocaleDateString());return dateCache.get(t)}
    function clock(t){if(!clockCache.has(t))clockCache.set(t,new Date(t).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'}));return clockCache.get(t)}
    const auto=entry=>!entry.tag&&!entry.exportTags?.length&&['editor','migration','initial'].includes(entry.source);
    const sameGroup=(newer,older)=>auto(newer)&&auto(older)&&newer.authorId===older.authorId&&date(newer.time)===date(older.time)&&Math.abs(new Date(newer.time)-new Date(older.time))<=5*60*1000;
    async function preview(entry,grouped=false,compareTarget=false,other=false){
        const token=++viewSequence;previewing=true;list.setAttribute('aria-busy','true');
        try{
            const source=view==='blocks'?homeLayout?.panes[homeLayout.active]:panes[active],target=source?.history;
            if(compareTarget&&target?.comparison){
                if(entry.id===target.entry.id){showToast('已在查看该版本，请选择其他历史版本');return}
                const past=await historySnapshot(workspace,entry.id);
                if(!valid()||token!==viewSequence)return;
                const currentIndex=entries.findIndex(e=>e.id===target.entry.id),selectedIndex=entries.findIndex(e=>e.id===entry.id);
                let selectedNewer;
                if(currentIndex>=0&&selectedIndex>=0)selectedNewer=selectedIndex<currentIndex;
                else{ // The active commit may not appear in a paginated history list.
                    let offset=0;
                    while(true){const r=await api(historyURL('/api/history',{offset,limit:100}));if(!valid()||token!==viewSequence)return;
                        const first=r.items.find(e=>e.id===entry.id||e.id===target.entry.id);
                        if(first){selectedNewer=first.id===entry.id;break}
                        if(!r.more||!r.items.length)throw new Error('无法确定两个历史版本的先后关系');offset+=r.items.length;
                    }
                }
                const [newer,newDoc,older,oldDoc]=selectedNewer?[entry,past,target.entry,target.past]:[target.entry,target.past,entry,past];
                if(view==='blocks')switchView('thesis');
                const destination=navigationDestination(false);openHistoricalVersion(newer,newDoc,{entry:older,doc:oldDoc},destination.pi);if(!splitDesktop.matches)closeHistoryPanel();return;
            }
            let base=null;
            if(!compareTarget){
                let i=entries.findIndex(x=>x.id===entry.id);
                if(i<0)return;
                while(true){
                    if(i+1>=entries.length&&more){if(!await fetchMore()||!valid()||token!==viewSequence)return;continue}
                    if(grouped&&entries[i+1]&&sameGroup(entries[i],entries[i+1])){i++;continue}
                    base=entries[i+1]||null;break;
                }
            }
            const [past,baseDoc]=await Promise.all([historySnapshot(workspace,entry.id),base?historySnapshot(workspace,base.id):null]);
            if(!valid()||token!==viewSequence)return;
            if(compareTarget){recordNavigation();if(!openLiveDiff(entry,past))return;}
            else {
                if(view==='blocks')switchView('thesis');
                const sectionId=panes[active]?.id,destination=navigationDestination(other,{inherit:false});
                openHistoricalVersion(entry,past,{entry:base,doc:baseDoc||{thesis:[],blocks:[]}},destination.pi,sectionId);finishNavigation(destination);
            }
            if(!splitDesktop.matches)closeHistoryPanel();
        }catch(e){if(valid())showToast(e.message)}finally{if(token===viewSequence){previewing=false;list.removeAttribute('aria-busy')}}
    }
    function row(entry){
        if(rowCache.has(entry))return rowCache.get(entry);
        const author=entry.source==='agent'?'AI':entry.author;
        const r=el('div','historyRow'),name=el('span','historyName',entry.tag?.name||entry.exportTags?.map(t=>t.name).join(' / ')||entry.message||'自动保存'),meta=el('span','small',[clock(entry.time),author,entry.id.slice(0,8)].filter(Boolean).join(' · '));r.dataset.commit=entry.id;
        const title=el('div','historyTitle');title.append(name,meta);if(entry.tag&&entry.exportTags?.length)title.append(el('span','small',entry.exportTags.map(t=>t.name).join(' / ')));r.append(title);
        title.onclick=e=>preview(entry,false,false,e.ctrlKey||e.metaKey);
        async function setName(value,clear=false){
            try{const result=await api('/api/history/tag',{id:entry.id,name:value,clear});entry.tag=result.tag;rowCache.delete(entry);draw(true)}
            catch(e){showToast(e.message)}
        }
        function rename(){
            const input=el('input','historyRename');input.value=entry.tag?.name||new Date(entry.time).toLocaleString();input.maxLength=200;input.setAttribute('aria-label','版本名称');
            name.replaceWith(input);input.focus();input.select();
            for(const type of ['contextmenu','pointerdown'])input.addEventListener(type,e=>e.stopPropagation());
            input.onkeydown=e=>{e.stopPropagation();if(e.key==='Enter'){e.preventDefault();const value=input.value.trim();if(value)setName(value);else showToast('请输入版本名称')}else if(e.key==='Escape'){e.preventDefault();input.replaceWith(name)}};
            input.onblur=()=>{if(input.isConnected)input.replaceWith(name)};
        }
        const menu=()=>[['打开历史',()=>preview(entry)],['分屏打开',()=>preview(entry,false,false,true)],['查看差异',()=>preview(entry,false,true)],['复制版本 ID',()=>copy(entry.id)],['恢复版本',()=>restoreHistory(entry)],['设置版本名称',rename],...(entry.tag?[['清除版本名称',()=>setName(null,true)]]:[])];
        context(r,menu,null,true);
        r.append(btn('⋯',e=>menuAt(e,menu()),'historyMore'));if(entry.tag||entry.exportTags?.length)r.classList.add('named');rowCache.set(entry,r);return r;
    }
    function renderGroup(g){
        if(!g.open)return;
        while(g._rendered<g._entries.length)g.append(row(g._entries[g._rendered++]));
    }
    function draw(reset=false){
        const opened=new Set(reset?[...body.querySelectorAll('details[open]')].flatMap(x=>x._entries.map(e=>e.id)):[]);
        if(reset){body.replaceChildren();rendered=0;day='';group=null;last=null}
        const selectedAuthor=authorFilter.value;
        const authors=new Map(entries.filter(x=>x.authorId).map(x=>[x.authorId,x.author]));
        const authorKey=JSON.stringify([...authors]);
        if(authorFilter._key!==authorKey){
            authorFilter._key=authorKey;authorFilter.replaceChildren();
            const all=el('option','','全部修改者');all.value='';authorFilter.append(all);
            for(const [id,name] of authors){const option=el('option','',name);option.value=id;authorFilter.append(option)}
            authorFilter.value=selectedAuthor;
        }
        for(;rendered<entries.length;rendered++){
            const entry=entries[rendered];
            if((authorFilter.value&&entry.authorId!==authorFilter.value)||(markedOnly()&&!entry.tag&&!entry.exportTags?.length)){group=null;last=null;continue}
            const nextDay=date(entry.time);
            if(day!==nextDay){day=nextDay;group=null;body.append(el('h4','historyDate',day))}
            if(!auto(entry)){group=null;body.append(row(entry))}
            else{
                if(!group||!last||!sameGroup(last,entry)){
                    group=el('details','historyGroup');group.dataset.group=entry.id;group.open=opened.has(entry.id);
                    const summary=el('summary'),versions=group,groupTitle=btn('',e=>{e.preventDefault();e.stopPropagation();preview(entry,true,false,e.ctrlKey||e.metaKey)},'historyGroupTitle');summary.append(groupTitle);group.append(summary);group._summary=groupTitle;group._entries=[];group._rendered=0;group._first=entry.time;body.append(group);
                    context(summary,()=>[[versions.open?'折叠版本组':'展开版本组',()=>{versions.open=!versions.open}],['打开历史',()=>preview(entry,true)],['分屏打开',()=>preview(entry,true,false,true)],['查看差异',()=>preview(entry,true,true)]],null,true);
                    versions.addEventListener('toggle',()=>{renderGroup(versions);expand.textContent=[...body.querySelectorAll('details.historyGroup')].every(x=>x.open)?'全部折叠':'全部展开'});
                }
                group._entries.push(entry);
                if(opened.has(entry.id))group.open=true;
                renderGroup(group);
                group._summary.textContent=clock(entry.time)+'–'+clock(group._first)+' · '+(entry.author?entry.author+' · ':'')+group._entries.length+' 个自动版本';
            }
            last=entry;
        }
        expand.disabled=!body.querySelector('.historyGroup');
        expand.textContent=!expand.disabled&&!body.querySelector('.historyGroup:not([open])')?'全部折叠':'全部展开';
        footer.replaceChildren();
        if(loading)footer.append(el('p','small','加载历史…'));
        else if(loadError){footer.append(el('p','small','历史加载失败：'+loadError),btn('重试',fetchMore))}
        else{
            if(!body.childElementCount)footer.append(el('p','muted',more?'已加载的版本中没有匹配项':'没有匹配的历史版本'));
            if(more)footer.append(btn('加载更多',fetchMore));
        }
    }
    async function refreshList(manual=false){
        if(!valid()||loading||refreshing||previewing||list.querySelector('.historyRename'))return;
        if(!entries.length&&loadError){if(manual)await fetchMore();return}
        refreshing=true;if(historyRefresh)historyRefresh.disabled=true;
        const token=viewSequence,length=entries.length;
        const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),45000);
        const still=()=>valid()&&token===viewSequence&&!previewing&&!loading&&entries.length===length&&!list.querySelector('.historyRename');
        try{
            const first=await api(historyURL('/api/history',{offset:0,limit:100,partial:1}),undefined,controller.signal);
            if(!still())return;
            showHistoryStatus(first);
            if(first.version===listVersion&&first.head===listHead)return;
            const next=[...first.items];let hasMore=first.more;
            const oldHeadIndex=next.findIndex(e=>e.id===listHead);
            const targetLength=length+Math.max(0,oldHeadIndex,first.total-listTotal);
            while(hasMore&&next.length<targetLength){
                const r=await api(historyURL('/api/history',{offset:next.length,limit:100,partial:1,head:first.head}),undefined,controller.signal);
                if(!still()||r.version!==first.version)return;
                next.push(...r.items);hasMore=r.more&&r.items.length>0;
            }
            if(!still())return;
            // Keep unchanged entry objects and their row DOM when the head or tags change.
            const existing=new Map(entries.map(e=>[e.id,e]));
            entries=next.map(e=>{const old=existing.get(e.id);return old&&JSON.stringify(old)===JSON.stringify(e)?old:e});
            const keep=new Set(entries);for(const e of rowCache.keys())if(!keep.has(e))rowCache.delete(e);
            listHead=first.head||null;listVersion=first.version||null;listTotal=first.total;more=!!hasMore;loadError='';
            lastHistoryList={workspace,result:first};
            draw(true);
        }catch(e){if(valid()&&manual)showHistoryStatus({historyStatus:{state:'error',reason:e.message||'网络连接失败'}})}
        finally{clearTimeout(timeout);refreshing=false;if(valid()&&historyRefresh)historyRefresh.disabled=false}
    }
    async function pollHistory(){
        if(!valid())return;
        await refreshList();
        if(valid())setTimeout(pollHistory,2000);
    }
    async function fetchMore(){
        if(!valid())return false;if(loading)return loading;
        loadError='';
        if(historyRefresh)historyRefresh.disabled=true;
        const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),45000);
        loading=(async()=>{
            try{
                const result=await api(historyURL('/api/history',{offset:entries.length,limit:100,partial:1,...(listHead?{head:listHead}:{})}),undefined,controller.signal);
                if(!valid())return false;
                if(result.historyStatus)showHistoryStatus(result);
                if(native&&!entries.length){lastHistoryList={workspace,result};listVersion=result.version||null;listTotal=result.total}
                listHead=result.head||listHead;entries.push(...result.items);more=!!result.more&&result.items.length>0;
                return true;
            }
            catch(e){if(valid())loadError=controller.signal.aborted?'请求超时，请重试':e.message||'网络连接失败';return false}
        })();
        draw();
        try{return await loading}finally{
            clearTimeout(timeout);loading=null;
            if(valid()){if(historyRefresh)historyRefresh.disabled=false;if(loadError&&!entries.length)showHistoryStatus(null);draw()}
        }
    }
    if(cached){draw();await refreshList()}
    else await fetchMore();
    if(native&&valid())setTimeout(pollHistory,2000);
}
