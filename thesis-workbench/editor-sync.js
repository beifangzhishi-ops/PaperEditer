function stripAnnotationTitles(state){for(const n of state.blocks||[])delete n.title;if(Object.hasOwn(state,"trash"))state.trash=[];return state}
function snapshotContent(s){return clone({thesis:s.thesis,blocks:s.blocks,trash:[],...(s.title?{title:s.title}:{}),...(s.cover?{cover:s.cover}:{})})}
function editableSnapshot(){return snapshotContent(db)}
function captureSubmission(snapshot=editableSnapshot(),extra={}){
    return {...snapshot,title:snapshot.title??null,revision:db.revision,restoreEpoch:db.restoreEpoch??null,clipboardAssets:{...db.clipboardAssets},...extra};
}
function syncEqual(a,b){
    if(a===b)return true;
    if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
    const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&syncEqual(a[k],b[k]));
}
function refreshNativeImages(versions){
    if(versions==null||JSON.stringify(versions)===JSON.stringify(db?.assetVersion))return;
    db.assetVersion=versions;
    for(const img of document.querySelectorAll('img[src*="/assets/"]')){
        const url=new URL(img.src,window.location.href);
        if(url.searchParams.has('history'))continue;
        const next=nativeImageURL(assetSource(img));
        if(next!==url.pathname+url.search)img.src=next;
    }
}
function syncStatus(){status(dirty?'待发送':currentWorkspace?.native?'已保存':'已同步')}
function setDisconnected(value){
    if(value===reconnecting)return;
    reconnecting=value;
    for(const id of ['layout','floatingTools','menu'])$(id).inert=value;
    $('dialogBody').inert=value&&!$('nativeSaveDetails');
}
function waitForReconnect(){setDisconnected(true);syncNeeded=true;syncStatus()}
function reportProjectionError(message){
    setDisconnected(false);syncNeeded=true;db.projectionError=message;
    if(dirty)persistDraft();
    syncStatus();
}
function adoptSyncMetadata(remote){
    Object.assign(db,{revision:remote.revision,restoreEpoch:remote.restoreEpoch||null,chapterSeries:remote.chapterSeries,originalLabels:remote.originalLabels,importReport:remote.importReport,paragraphs:remote.paragraphs,annotationAuthors:remote.annotationAuthors||{},historyPending:remote.historyPending||null,sourcePending:!!remote.sourcePending,sourceError:remote.sourceError||null,projectionError:remote.projectionError||null,syncStatus:remote.syncStatus||null});
    acceptAssetPaths(remote.assetPaths);
}
function applySynced(remote,next,preserveEditor=false){
    const before=editableSnapshot();syncBase=next;
    const local=clone(next),redraw=!syncEqual(before,local)||!syncEqual(db.chapterSeries,remote.chapterSeries);
    const caret=redraw&&!preserveEditor?captureSyncCaret():null;
    if(redraw&&preserveEditor){for(const space of ['thesis','blocks'])for(let i=0;i<db[space].length;i++){const n=db[space][i],next=local[space][i];if(!syncEqual(n,next)){for(const k of Object.keys(n))if(!Object.hasOwn(next,k))delete n[k];Object.assign(n,next)}}db.trash=local.trash}
    else if(redraw){Object.assign(db,local);if(!local.title)delete db.title;if(!local.cover)delete db.cover;updateDocumentIdentity()}
    adoptSyncMetadata(remote);
    dirty=false;syncNeeded=false;version++;
    if(redraw){undoStack=[];redoStack=[];panes.forEach(p=>{if(!p.history&&p.id&&p.id!==DOCUMENT_ROOT&&(!find(p.id)||deletedAnnotation(p.id)))p.id=null});reindex();renderNav();if(preserveEditor){refreshObjectLabels();refreshObjectAnnotations();refreshFreeNotes();refreshAnnotationLists()}else{renderPanes();restoreSyncCaret(caret)}}
    if(!redraw&&view==='blocks')refreshAnnotationLists();
    if(redraw&&preserveEditor)refreshHistoryDiff();if(redraw)reviewDocumentChanged('remote');persistDraft();syncStatus();
}
function followServer(remote){
    if(editorComposing){syncNeeded=true;return}
    const next=snapshotContent(remote),local=editableSnapshot();
    // An upload may advance the revision before the figure save.
    // Retry pending edits when the server still has our editable base.
    if(dirty&&(remote.restoreEpoch??null)===(db.restoreEpoch??null)&&syncEqual(syncBase,next)){
        adoptSyncMetadata(remote);syncNeeded=false;persistDraft();syncStatus();return
    }
    if(dirty&&!syncEqual(local,next))keepLostDraft(browserDraft(local));
    if((remote.restoreEpoch??null)!==(db.restoreEpoch??null))applyRestoredState(remote);
    else applySynced(remote,next,syncCanPreserve(local,next));
}
function downloadSyncDraft(name,data){const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'})),a=el('a');a.href=url;a.download=name+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),60000)}
function conflictVersionText(value){return typeof value==='string'?value:JSON.stringify(value,null,2)??'（不存在）'}
function conflictDiff(c,source=false){
    const local=conflictVersionText(c.local),remote=conflictVersionText(c.remote);
    const textOnly=typeof c.local==='string'&&typeof c.remote==='string';
    // Compare server -> local. Character-level changes are useful for Chinese
    // prose and TeX; structured values and large conflicts use line changes.
    let changes=null;
    try{if(Math.max(local.length,remote.length)<=200000){
        const compare=textOnly&&Math.max(local.length,remote.length)<=12000?window.Diff?.diffChars:window.Diff?.diffLines;
        changes=compare?.(remote,local,{timeout:200})
    }}catch{}
    const grid=el('div','conflictDiffGrid'),views={};
    for(const [side,title] of source?[['local','服务端内存版本'],['remote','磁盘 TeX 版本']]:[['local','本地版本'],['remote','服务器版本']]){
        const panel=el('div','conflictDiffPanel'),pre=el('pre','conflictDiffText');
        pre.setAttribute('aria-label',title+'内容');pre.tabIndex=0;
        panel.append(el('h4','',title),pre);views[side]={panel,pre};grid.append(panel);
    }
    if(changes){
        for(const part of changes){
            if(!part.removed)views.local.pre.append(el('span',part.added?'conflictAdded':'',part.value));
            if(!part.added)views.remote.pre.append(el('span',part.removed?'conflictRemoved':'',part.value))
        }
    }else{views.local.pre.textContent=local;views.remote.pre.textContent=remote}
    for(const [side,value] of [['local',local],['remote',remote]])if(value==='')views[side].pre.append(el('span','conflictEmpty','（空内容）'));
    return {grid,views,highlighted:!!changes}
}
async function saveNativeMemorySnapshot(button,result){
    if(!currentWorkspace?.native||button.disabled)return;
    button.disabled=true;
    result.textContent='正在保存服务端内存快照…';
    try{
        const saved=await api('/api/native-memory-snapshot',{});
        const url=URL.createObjectURL(new Blob([saved.snapshotJson],{type:'application/json'}));
        const a=el('a');a.href=url;a.download=saved.filename;a.click();
        setTimeout(()=>URL.revokeObjectURL(url),60000);
        if(saved.backupError){
            result.textContent='已发起 JSON 下载；服务器本地备份失败：'+saved.backupError;
        }else{
            result.textContent='已发起 JSON 下载；服务器备份：'+saved.path;
        }
        showToast('请查看浏览器下载进度');
    }catch(e){result.textContent=e.message}
    finally{button.disabled=false}
}
function nativeMemoryBackupControl(){
    const box=el('div',''),result=el('p','small');
    const button=btn('下载内存快照 (JSON)',()=>saveNativeMemorySnapshot(button,result));
    box.append(button,result);
    return box;
}
async function showNativeSourceReview(){
    if(!currentWorkspace?.native||!await flushDocument())return;
    const workspace=currentWorkspace.id,at=version;
    const d=showDialog('处理 TeX 落盘异常');
    d.append(el('p','small','服务端内存与磁盘源码均已保留。逐项选择冲突内容，其他不冲突的修改会自动合并。'));
    const fields=el('div'),choices={};let token=null,generation=0;
    const done=btn('确认合并并落盘',async()=>{
        if(done.disabled||workspace!==currentWorkspace?.id||at!==version||dirty||saving){showToast('文档已变化，请重新打开冲突处理');return}
        done.disabled=true;
        try{
            await api('/api/native-source-review',{token,choices,apply:true});
            if(!fields.isConnected)return;
            dialog.close();await syncNow(true);
        }catch(e){fields.replaceChildren(el('p','muted',e.message),btn('重新检查',()=>showNativeSourceReview()))}
    });
    d.append(nativeMemoryBackupControl(),fields,done);
    async function draw(){
        const request=++generation;done.disabled=true;
        fields.replaceChildren(el('p','small','检查磁盘与内存版本…'));
        let plan;
        try{plan=await api('/api/native-source-review',{token,choices})}
        catch(e){if(fields.isConnected)fields.replaceChildren(el('p','muted',e.message),btn('重新检查',()=>showNativeSourceReview()));return}
        if(request!==generation||!fields.isConnected||workspace!==currentWorkspace?.id)return;
        token=plan.token;fields.replaceChildren();
        for(const c of plan.conflicts){
            const row=el('section','conflictItem');row.append(el('h3','',c.label));
            const {grid,views}=conflictDiff(c,true);
            for(const [side,title] of [['local','内存版本'],['remote','磁盘版本']])views[side].panel.append(btn('采用'+title,()=>{choices[c.key]=side;draw()}));
            row.append(grid);fields.append(row);
        }
        if(!plan.conflicts.length)fields.append(el('p','',plan.pending?'已无未解决冲突，确认后落盘。':'当前没有待落盘修改。'));
        done.disabled=!plan.pending||!!plan.conflicts.length;
    }
    draw();
}
function captureSyncCaret(){
    const focus=document.activeElement,area=focus?.closest('.richText'),doc=focus?.closest('.visualDocument'),pane=focus?.closest('.pane'),card=focus?.closest('.visualCard');
    if(!doc||!pane||!card)return null;
    const index=[...doc.querySelectorAll('.visualCard')].indexOf(card),paragraph=card.dataset.paragraphIndex;
    const info={owner:doc._owner,pane:[...paneBox.children].indexOf(pane),index,raw:card._part?.raw,id:card.dataset.object,paragraphId:db.paragraphs?.[doc._owner]?.[paragraph]?.id};
    if(focus.matches('math-field'))return {...info,math:true,selection:focus.selection};
    const s=getSelection();if(!area||!s?.rangeCount||!s.isCollapsed||!area.contains(s.anchorNode))return null;
    const r=document.createRange();r.selectNodeContents(area);r.setEnd(s.anchorNode,s.anchorOffset);
    return {...info,offset:r.toString().length,areaIndex:[...card.querySelectorAll('.richText')].indexOf(area)};
}
function restoreSyncCaret(info){
    if(!info)return;
    const doc=ensureChapterOwner(paneBox.children[info.pane],info.owner);
    if(!doc)return;
    const cards=[...doc.querySelectorAll('.visualCard')];let card;
    if(info.id)card=cards.find(c=>c.dataset.object===info.id);
    else if(info.paragraphId){const i=db.paragraphs?.[info.owner]?.findIndex(p=>p.id===info.paragraphId);if(i>=0)card=cards.find(c=>c.dataset.paragraphIndex===String(i))}
    else{const matching=cards.filter(c=>c._part?.raw===info.raw);card=matching.length===1?matching[0]:cards[info.index]?._part?.raw===info.raw?cards[info.index]:null}
    if(!card)return;
    if(info.math){const field=card.querySelector('math-field');if(field){activateFormulaEditor(field);focusEditorControl(field,{preventScroll:true});try{field.selection=info.selection}catch{}}return}
    const area=card.querySelectorAll('.richText')[info.areaIndex];if(!area||!canEditControl(area))return;
    const walker=document.createTreeWalker(area,NodeFilter.SHOW_TEXT);let n,left=info.offset,r=document.createRange();
    while(n=walker.nextNode()){if(left<=n.length){r.setStart(n,left);r.collapse(true);break}left-=n.length}
    if(!n){r.selectNodeContents(area);r.collapse(false)}
    focusEditorControl(area,{preventScroll:true});const s=getSelection();s.removeAllRanges();s.addRange(r);
}
function syncCanPreserve(local,merged){
    if(syncEqual(local,merged))return true;
    if(dialog.open||dragging||!$('menu').hidden||touchRangeDragging())return false;
    // Keep the live editor DOM and node references intact for changes in
    // unrelated, non-rendered chapters.
    if(local.title!==merged.title||!syncEqual(local.cover,merged.cover)||!syncEqual(local.blocks,merged.blocks)||!syncEqual(local.trash,merged.trash))return false;
    const visible=new Set([...paneBox.querySelectorAll('.visualDocument')].map(d=>d._owner));
    for(const p of panes){if(!p.history&&p.id){if(p.id===DOCUMENT_ROOT){for(const n of db.thesis)visible.add(n.id)}else{visible.add(p.id);for(const n of descendants(spaceOf(p.id),p.id))visible.add(n.id)}}}
    if(local.thesis.length!==merged.thesis.length)return false;
    return local.thesis.every((n,i)=>{const next=merged.thesis[i];return n.id===next.id&&n.parent===next.parent&&n.order===next.order&&n.level===next.level&&(!visible.has(n.id)||syncEqual(n,next))});
}
function scheduleSyncRetry(delay=0){clearTimeout(syncRetryTimer);syncRetryTimer=setTimeout(()=>{if(syncNeeded||syncSignalPending)syncNow()},delay)}
function signalSync(){syncSignalPending=true;syncNow()}
async function syncNow(force=false){
    if(!db&&retryProjection&&!document.hidden&&!syncLoading){await load();return}
    if(!navigator.onLine){waitForReconnect();return}
    if(!db||!syncBase||syncLoading||syncBusy||saving||workspaceChanged||document.hidden&&!force)return;
    syncBusy=true;syncSignalPending=false;const workspace=currentWorkspace?.id;
    try{
        const r=await api('/api/state?since='+encodeURIComponent(db.revision)+'&workspace='+encodeURIComponent(workspace||'directory')+'&restoreEpoch='+encodeURIComponent(db.restoreEpoch||''),undefined,AbortSignal.timeout(5000));
        if(syncLoading||workspace!==currentWorkspace?.id)return;
        if(r.workspace?.id!==workspace){workspaceChanged=true;persistDraft();syncStatus();return}
        if(!navigator.onLine){waitForReconnect();return}
        setDisconnected(false);
        refreshNativeImages(r.assetVersion);
        if(r.unchanged||(r.revision===db.revision&&(r.restoreEpoch??null)===(db.restoreEpoch??null))){db.historyPending=r.historyPending||null;db.sourcePending=!!r.sourcePending;db.sourceError=r.sourceError||null;db.projectionError=r.projectionError||null;db.syncStatus=r.syncStatus||null;syncNeeded=false;syncStatus();if(!dirty)await adoptReview(r.reviewState);if(reviewWritePending&&!dirty)flushReviewWrite();return}
        followServer(r);
        if(!dirty&&db.revision===r.revision)await adoptReview(r.reviewState);
    }catch(e){
        if(e.temporary){waitForReconnect();return}
        if(e.detail?.projectionError){reportProjectionError(e.detail.projectionError);return}
        if(e.status>=500)status('文档异常 · 草稿保留');if(force)showToast(e.message);else console.warn(e)}
    finally{syncBusy=false;if(syncSignalPending&&!workspaceChanged)scheduleSyncRetry(0);else if(dirty&&!workspaceChanged&&!syncNeeded){clearTimeout(timer);timer=setTimeout(save,100)}}
}
function acceptSaveResult(r,snapshot,v){
    acceptAssetPaths(r.assetPaths);
    db.historyPending=r.historyPending||null;db.sourcePending=!!r.sourcePending;db.sourceError=r.sourceError||null;db.projectionError=r.projectionError||null;db.syncStatus=r.syncStatus||db.syncStatus||null;
    db.revision=r.revision;db.restoreEpoch=r.restoreEpoch??snapshot.restoreEpoch??null;
    const paragraphs=r.paragraphs;
    if(paragraphs)db.paragraphs=paragraphs;
    if(r.annotationAuthors)db.annotationAuthors=r.annotationAuthors;
    syncBase=snapshotContent(snapshot);
    if(view==='blocks'||r.annotationAuthors)refreshAnnotationLists();
    dirty=v!==version;
    noteSuccessfulEdit();
    persistDraft();
    if(!currentWorkspace?.native&&!dirty&&!syncNeeded)status('\u5df2\u4fdd\u5b58');else syncStatus();
}
async function save(){
    clearTimeout(timer);timer=null;
    if(!dirty||saving||reconnecting||workspaceChanged||syncLoading||syncBusy)return;
    if(syncNeeded){await syncNow();return}
    saving=true;const v=version, snapshot=captureSubmission(draftContent());
    status(currentWorkspace?.native?'发送中':'保存中');
    try{
        const r=await api('/api/save',snapshot,AbortSignal.timeout(5000));
        acceptSaveResult(r,snapshot,v);
    }catch(e){
        if(e.temporary)waitForReconnect();
        else if(e.detail?.projectionError)reportProjectionError(e.detail.projectionError);
        else if(e.status===409){syncNeeded=true;status('正在同步');persistDraft()}
        else{status('保存失败 · 草稿保留');showToast(e.message);console.warn(e)}
    }
    finally{saving=false;if(!dirty&&reviewWritePending)flushReviewWrite();if(reconnecting)return;if(syncNeeded||syncSignalPending)syncNow();else if(dirty&&v!==version){clearTimeout(timer);timer=setTimeout(save,currentWorkspace?.native?150:850)}}
}
